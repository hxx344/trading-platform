// 外部与链上套利分析（ANT 跨场所 + Apyx 链上/LP + STRC 对冲）单测与 R3 失败路径验收。
// 所有测试钱包与凭据均为合成数据，严禁包含任何真实地址或私钥。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { ASSET_DB_FILE } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import { position, PositionsPermissionError } from '../src/asset/positions-values.ts';
import { createAssetStore } from '../src/asset/store.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { formatAnalyticsExport } from '../src/service/analytics/export.ts';
import { buildExternalArbReport } from '../src/service/analytics/external-arb/attribution.ts';
import { syncBinanceExternalArb } from '../src/service/analytics/external-arb/binance-sync.ts';
import { classifyAndBuildOnchainTxs, ETH_ARB_CONTRACTS, syncEthereumAddress } from '../src/service/analytics/external-arb/ethereum-sync.ts';
import { syncHyperliquidAddress } from '../src/service/analytics/external-arb/hyperliquid-sync.ts';
import { syncLighterAddress } from '../src/service/analytics/external-arb/lighter-sync.ts';
import { ExternalArbStore, addressHash } from '../src/service/analytics/external-arb/store.ts';
import { createExternalArbCoordinator } from '../src/service/analytics/external-arb/sync.ts';
import { EXTERNAL_ARB_DB_FILE, type ExternalArbDedupKeys, type OnchainTxRow } from '../src/service/analytics/external-arb/types.ts';
import { openAnalytics } from '../src/service/analytics/wiring.ts';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-20T12:00:00Z');
const SYNTH_WALLET_A = '0x1111111111111111111111111111111111111111';
const SYNTH_WALLET_B = '0x2222222222222222222222222222222222222222';
const SYNTH_AUTO_WALLET = '0x3333333333333333333333333333333333333333';

// 测试专用。显式提供原始债务份额，旧净收付记录本身不能作为借还证据。
function withDebtEvidence(store: ExternalArbStore, events: [string, 'borrow' | 'repay', number, number][], address = SYNTH_WALLET_A) {
  const walletHash = addressHash(address);
  const rows = store.queryOnchainTxsUpTo(NOW_MS).filter(r => r.walletHash === walletHash);
  const cursor = {
    walletHash, accountRef: 'fixture', strategy: 'apyx-onchain-arb' as const, venue: 'ethereum',
    walletFirstMs: rows[0]!.tsMs, cursorBlock: 5000, cursorMs: NOW_MS, lastAttemptAt: NOW_MS, lastSuccessAt: NOW_MS,
    cooldownUntil: 0, status: 'ok' as const, truncated: false, recordCount: 0, errorSummary: null,
  };
  store.saveWalletPage({ ...cursor, streamKey: 'eth:wallet:' + walletHash }, 0, rows);
  store.saveWalletPage({ ...cursor, streamKey: 'eth:debt:' + walletHash }, 0, events.map(([hash, kind, assets, shares]) => ({
    ...rows.find(r => r.txHash === hash)!,
    debtEvents: [{ kind, assets: String(assets * 1e6), shares: String(shares), logIndex: 1 }],
  })));
}

const EMPTY_DEDUP: ExternalArbDedupKeys = {
  walletAddresses: new Set(),
  txHashes: new Set(),
  binanceOrderIds: new Set(),
};

function makeTmpDir(prefix = 'tp-ext-arb-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function wei(amount: number, decimals: number): string {
  return (BigInt(Math.round(amount * 1_000_000)) * 10n ** BigInt(decimals - 6)).toString();
}

test('Hyperliquid 同步：合并常规成交与 TWAP 切片并按 tid 去重、拉取资金费与 portfolio 快照，支持 429 冷却', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let rateLimited = false;
  const fetcher: typeof fetch = async (_url, init) => {
    if (rateLimited) return new Response('Too Many Requests', { status: 429 });
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
    if (body.type === 'userFillsByTime') {
      return jsonResp([
        {
          tid: 1001, oid: 5001, coin: 'io:ANTH', side: 'B', px: '1600.0', sz: '10',
          closedPnl: '0', fee: '2.0', feeToken: 'USDC', time: NOW_MS - 3 * DAY_MS, hash: '0xhl1',
        },
        {
          tid: 1002, oid: 5002, coin: 'io:ANTH', side: 'A', px: '1550.0', sz: '10',
          closedPnl: '-500.0', fee: '1.5', feeToken: 'USDC', time: NOW_MS - 2 * DAY_MS, hash: '0xhl2',
        },
        {
          tid: 2001, oid: 6001, coin: 'xyz:STRC', side: 'A', px: '88.0', sz: '100',
          closedPnl: '0', fee: '4.0', feeToken: 'USDC', time: NOW_MS - 5 * DAY_MS, hash: '0xhl3',
        },
        {
          tid: 2002, oid: 6002, coin: 'xyz:STRC', side: 'B', px: '90.0', sz: '50',
          closedPnl: '-100.0', fee: '2.0', feeToken: 'USDC', time: NOW_MS - 4 * DAY_MS, hash: '0xhl4',
        },
      ]);
    }
    if (body.type === 'userTwapSliceFills') {
      return jsonResp([
        // 与 tid=2002 重复的切片必须按 tid 去重，避免重复记账
        {
          twapId: 77,
          fill: {
            tid: 2002, oid: 6002, coin: 'xyz:STRC', side: 'B', px: '90.0', sz: '50',
            closedPnl: '-100.0', fee: '2.0', feeToken: 'USDC', time: NOW_MS - 4 * DAY_MS, hash: '0xhl4',
          },
        },
        // 真正的 TWAP 切片（userFillsByTime 遗漏的平仓腿）
        {
          twapId: 78,
          fill: {
            tid: 2003, oid: 6003, coin: 'xyz:STRC', side: 'B', px: '91.0', sz: '50',
            closedPnl: '-150.0', fee: '2.5', feeToken: 'USDC', time: NOW_MS - 3 * DAY_MS, hash: '0xhl5',
          },
        },
      ]);
    }
    if (body.type === 'userFunding') {
      return jsonResp([
        { time: NOW_MS - 2 * DAY_MS, hash: '0xf1', delta: { type: 'funding', coin: 'io:ANTH', usdc: '1.25' } },
        { time: NOW_MS - 3 * DAY_MS, hash: '0xf2', delta: { type: 'funding', coin: 'xyz:STRC', usdc: '18.50' } },
      ]);
    }
    if (body.type === 'portfolio') {
      return jsonResp([
        ['allTime', { pnlHistory: [[NOW_MS - DAY_MS, '-740.0']] }],
      ]);
    }
    return jsonResp([]);
  };

  await syncHyperliquidAddress({
    store,
    address: SYNTH_WALLET_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });

  const built = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });

  // ANT: gross=-500, fees=3.5, funding=+1.25 -> net = -500 + 1.25 - 3.5 = -502.25
  assert.equal(built.report.antArb.summary.grossPnlUsd, -500);
  assert.equal(built.report.antArb.summary.feesUsd, 3.5);
  assert.equal(built.report.antArb.summary.fundingUsd, 1.25);
  assert.equal(built.report.antArb.summary.netPnlUsd, -502.25);
  assert.equal(built.report.antArb.summary.tradeCount, 2);

  // STRC: regular(2001,2002) + 1 unique TWAP slice(2003); 2002 deduped!
  // gross = -100 + -150 = -250; fees = 4 + 2 + 2.5 = 8.5; funding = +18.5; net = -250 + 18.5 - 8.5 = -240
  const hlStrc = built.report.apyxOnchainArb.hedgeVenues.find(v => v.venue === 'hyperliquid' && v.symbol === 'xyz:STRC');
  assert.ok(hlStrc, '应包含 Hyperliquid xyz:STRC 对冲腿');
  assert.equal(hlStrc.regularFillCount, 2);
  assert.equal(hlStrc.twapFillCount, 1);
  assert.equal(hlStrc.grossPnlUsd, -250);
  assert.equal(hlStrc.feesUsd, 8.5);
  assert.equal(hlStrc.fundingUsd, 18.5);
  assert.equal(hlStrc.netPnlUsd, -240);

  // 触发 429 冷却，原有缓存不丢失且标记 rate_limited
  rateLimited = true;
  await syncHyperliquidAddress({
    store,
    address: SYNTH_WALLET_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 10_000,
    fetcher,
    spacingMs: 0,
  });
  const cursors = store.listCursors();
  assert.ok(cursors.some(c => c.status === 'rate_limited' && c.cooldownUntil > NOW_MS + 10_000));
  const totalFills = store.queryVenueFills('ant-arb', null, NOW_MS).length
    + store.queryVenueFills('apyx-onchain-arb', null, NOW_MS).length;
  assert.equal(totalFills, 5, '429 后不应清空既有成交缓存');
});

test('以太坊主网同步与归因：单边 USDC UniV4 LP NFT 串联、加权成本法、Morpho 已平利息/在途保护、CCIP 隔离与未配对卖出保护', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const sec = (daysAgo: number) => String(Math.floor((NOW_MS - daysAgo * DAY_MS) / 1_000));
  const autoTxHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  const tokenTransfers = [
    // 1. 单边 USDC Uniswap V4 LP 存入（仅 USDC 转出，靠 NFT tokenId=9001 识别为 UniV4 LP！）
    {
      hash: '0xtx_lp_in', blockNumber: '100', timeStamp: sec(10),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.uniV4PoolManager,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(1000, 6),
    },
    // 2. 同 NFT tokenId=9001 撤出：拿回 1,000 apxUSD + 20 USDC 收益（成本=980 USDC => 0.98/apxUSD）
    {
      hash: '0xtx_lp_out', blockNumber: '101', timeStamp: sec(9),
      from: ETH_ARB_CONTRACTS.uniV4PoolManager, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(1000, 18),
    },
    {
      hash: '0xtx_lp_out', blockNumber: '101', timeStamp: sec(9),
      from: ETH_ARB_CONTRACTS.uniV4PoolManager, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(20, 6),
    },
    // 3. Pendle 折价买入 1,000 apxUSD，付出 820 USDC（平均成本拉低至 (980+820)/2000 = 0.90）
    {
      hash: '0xtx_pendle', blockNumber: '102', timeStamp: sec(8),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.pendleRouterV4,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(820, 6),
    },
    {
      hash: '0xtx_pendle', blockNumber: '102', timeStamp: sec(8),
      from: ETH_ARB_CONTRACTS.pendleRouterV4, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(1000, 18),
    },
    // 4. CoW Swap 卖出 1,500 apxUSD 换回 1,500 USDC（成本=1500*0.90=1350 -> 实盈 +150 USDC）
    {
      hash: '0xtx_cow_sell', blockNumber: '103', timeStamp: sec(7),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.cowSettlement,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(1500, 18),
    },
    {
      hash: '0xtx_cow_sell', blockNumber: '103', timeStamp: sec(7),
      from: ETH_ARB_CONTRACTS.cowSettlement, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(1500, 6),
    },
    // 5. Merkl 激励领取 50 apxUSD（计为奖励 +50 USD）
    {
      hash: '0xtx_merkl', blockNumber: '104', timeStamp: sec(6),
      from: ETH_ARB_CONTRACTS.merklDistributor, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(50, 18),
    },
    // 6. Morpho 借入 10,000 USDC 并全额偿还 10,045 USDC（已平清借贷利息 = 45 USD）
    {
      hash: '0xtx_morpho_borrow', blockNumber: '105', timeStamp: sec(5),
      from: ETH_ARB_CONTRACTS.morphoBlue, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(10000, 6),
    },
    {
      hash: '0xtx_morpho_repay', blockNumber: '106', timeStamp: sec(4),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.morphoBlue,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(10045, 6),
    },
    // 7. CCIP 跨链转出 500 apxUSD（必须被隔离，绝不计为已实现收益或亏损）
    {
      hash: '0xtx_ccip', blockNumber: '107', timeStamp: sec(3),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.ccipApxPool,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(500, 18),
    },
    // 8. 无成本基数的卖出（剩余库存仅 50 apxUSD，却卖出 250 apxUSD -> 200 apxUSD 未配对，绝不按 0 成本虚增利润）
    {
      hash: '0xtx_unmatched', blockNumber: '108', timeStamp: sec(2),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.cowSettlement,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(250, 18),
    },
    {
      hash: '0xtx_unmatched', blockNumber: '108', timeStamp: sec(2),
      from: ETH_ARB_CONTRACTS.cowSettlement, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(250, 6),
    },
    // 9. 属于平台自动执行器的 txHash（必须按 txHash 剔除，避免与 apyx-exec 重复记账）
    {
      hash: autoTxHash, blockNumber: '109', timeStamp: sec(1),
      from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.cowSettlement,
      contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18',
      value: wei(100, 18),
    },
    {
      hash: autoTxHash, blockNumber: '109', timeStamp: sec(1),
      from: ETH_ARB_CONTRACTS.cowSettlement, to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6',
      value: wei(120, 6),
    },
  ];

  const nftTransfers = [
    {
      hash: '0xtx_lp_in', blockNumber: '100', timeStamp: sec(10),
      from: '0x0000000000000000000000000000000000000000', to: SYNTH_WALLET_A,
      contractAddress: ETH_ARB_CONTRACTS.uniV4PosManager, tokenID: '9001',
    },
    {
      hash: '0xtx_lp_out', blockNumber: '101', timeStamp: sec(9),
      from: SYNTH_WALLET_A, to: '0x0000000000000000000000000000000000000000',
      contractAddress: ETH_ARB_CONTRACTS.uniV4PosManager, tokenID: '9001',
    },
  ];

  // gasUsed=100,000, gasPrice=100 gwei => 0.01 ETH * $3,000 = $30（仅钱包作为 from 时记 Gas）
  const normalTxs = [
    { hash: '0xtx_lp_in', blockNumber: '100', timeStamp: sec(10), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.uniV4PosManager, gasUsed: '100000', gasPrice: '100000000000', isError: '0' },
    { hash: '0xtx_lp_out', blockNumber: '101', timeStamp: sec(9), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.uniV4PosManager, gasUsed: '100000', gasPrice: '100000000000', isError: '0' },
    { hash: '0xtx_pendle', blockNumber: '102', timeStamp: sec(8), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.pendleRouterV4, gasUsed: '100000', gasPrice: '100000000000', isError: '0' },
    // CoW 由 solver 代发（from !== wallet），不向用户重复计 ETH Gas
    { hash: '0xtx_cow_sell', blockNumber: '103', timeStamp: sec(7), from: '0x9999999999999999999999999999999999999999', to: ETH_ARB_CONTRACTS.cowSettlement, gasUsed: '200000', gasPrice: '100000000000', isError: '0' },
    { hash: '0xtx_merkl', blockNumber: '104', timeStamp: sec(6), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.merklDistributor, gasUsed: '0', gasPrice: '0', isError: '0' },
    { hash: '0xtx_morpho_borrow', blockNumber: '105', timeStamp: sec(5), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.morphoBlue, gasUsed: '0', gasPrice: '0', isError: '0' },
    { hash: '0xtx_morpho_repay', blockNumber: '106', timeStamp: sec(4), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.morphoBlue, gasUsed: '0', gasPrice: '0', isError: '0' },
    { hash: '0xtx_ccip', blockNumber: '107', timeStamp: sec(3), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.ccipRouter, gasUsed: '0', gasPrice: '0', isError: '0' },
    { hash: '0xtx_unmatched', blockNumber: '108', timeStamp: sec(2), from: '0x9999999999999999999999999999999999999999', to: ETH_ARB_CONTRACTS.cowSettlement, gasUsed: '0', gasPrice: '0', isError: '0' },
  ];

  const fetcher: typeof fetch = async url => {
    const parsed = new URL(String(url));
    const action = parsed.searchParams.get('action');
    const page = Number(parsed.searchParams.get('page') ?? '1');
    if (page > 1) return jsonResp({ status: '0', message: 'No transactions found', result: [] });
    if (action === 'tokentx') return jsonResp({ status: '1', message: 'OK', result: tokenTransfers });
    if (action === 'tokennfttx') return jsonResp({ status: '1', message: 'OK', result: nftTransfers });
    if (action === 'txlist') return jsonResp({ status: '1', message: 'OK', result: normalTxs });
    return jsonResp({ status: '0', message: 'No transactions found', result: [] });
  };

  await syncEthereumAddress({
    store,
    address: SYNTH_WALLET_A,
    dedupKeys: {
      walletAddresses: new Set(),
      txHashes: new Set([autoTxHash]),
      binanceOrderIds: new Set(),
    },
    getEthPriceUsd: () => 3_000,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });
  const cycle: Parameters<typeof withDebtEvidence>[1] = [
    ['0xtx_morpho_borrow', 'borrow', 10000, 9999], ['0xtx_morpho_repay', 'repay', 10045, 9999],
  ];
  withDebtEvidence(store, cycle);

  const built = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: {
      walletAddresses: new Set(),
      txHashes: new Set([autoTxHash]),
      binanceOrderIds: new Set(),
    },
  });

  const apyx = built.report.apyxOnchainArb;
  // UniV4 单边 USDC 存入必须成功串联进来（2 笔交易，USDC 净流 = -1000 + 20 = -980）
  const uniV4 = apyx.onchainProtocols.find(p => p.protocol === 'uniswap_v4');
  assert.ok(uniV4, '单边 USDC UniV4 LP 存入应被 NFT tokenId 串联归类');
  assert.equal(uniV4.txCount, 2);
  assert.equal(uniV4.usdcNet, -980);

  // CCIP 隔离行存在且不计入已实现盈亏
  const ccipRow = apyx.onchainProtocols.find(p => p.protocol === 'ccip_bridge');
  assert.ok(ccipRow && ccipRow.isolated === true);
  assert.equal(ccipRow.matchedRealizedUsd, null);
  assert.equal(apyx.ccipIsolation.txCount, 1);
  assert.equal(apyx.ccipIsolation.netApxUsd, -500);

  // Morpho 已平清借贷利息 = $45，无在途债务
  assert.equal(apyx.morphoStatus.openDebtUsdc, 0);
  assert.equal(apyx.morphoStatus.closedInterestCostUsd, 45);

  // 自动执行器 txHash 已剔除
  assert.equal(apyx.excludedAutomatedTxCount, 1);

  // 未配对卖出被诚实计数并报警，绝不按 0 成本虚增 200 USD 利润
  assert.equal(apyx.unmatchedSellCount, 1);
  assert.ok(built.report.warnings.some(w => w.includes('未按 0 成本虚计利润')));
  assert.ok(built.report.warnings.some(w => w.includes('CCIP')));

  // ETH Gas 仅计 3 笔用户自发 tx (0.03 ETH * 3000 = $90)，不计 solver 代发的 CoW tx
  assert.equal(apyx.totalGasEth, 0.03);
  assert.equal(apyx.totalGasUsd, 90);

  // 精确核对已实现配对盈亏与费用（绝不包含 200 apxUSD 未配对部分的 200 USD 虚增利润）：
  // - CoW 卖出 1500 apxUSD @ 1.00 vs 成本 0.90 => +150.00
  // - Merkl 激励 +50 apxUSD 按 0 成本入池 => 池为 550 apxUSD / $450（均价 450/550）
  // - CCIP 转出 500 apxUSD 按比例移出成本 => 余 50 apxUSD / $40.9091
  // - 未配对卖出 250 apxUSD @ 1.00 仅配对 50 apxUSD => +9.0909；总毛利 = +159.09
  // - 费用 = Morpho 已结清利息 $45 + ETH Gas $90 = $135；净盈亏 = 159.09 - 135 = +24.09
  assert.equal(apyx.summary.grossPnlUsd, 159.09);
  assert.equal(apyx.summary.feesUsd, 135);
  assert.equal(apyx.summary.fundingUsd, 0);
  assert.equal(apyx.summary.netPnlUsd, 24.09);
  assert.equal(apyx.summary.dataQuality, 'partial');

  // 额外验证 Morpho 再开新在途借款周期时：第 1 轮已结清利息 $45 仍保留，但新开在途负债 $5000 触发告警
  store.upsertOnchainTxs([{
    walletHash: store.queryOnchainTxsUpTo(NOW_MS)[0]!.walletHash,
    txHash: '0xtx_morpho_open',
    walletRef: '0x1111…1111',
    blockNumber: 110,
    tsMs: NOW_MS - DAY_MS,
    protocol: 'morpho_blue',
    action: 'morpho_borrow',
    methodId: null,
    toAddress: ETH_ARB_CONTRACTS.morphoBlue,
    usdcDelta: 5000,
    apxDelta: 0,
    apyDelta: 0,
    otherTokenFlowsJson: '{}',
    ethGasEth: 0,
    ethPriceUsd: 3000,
    gasUsd: 0,
    ccipFlagged: false,
    automatedSource: null,
    txStatus: 1,
  }]);
  withDebtEvidence(store, [...cycle, ['0xtx_morpho_open', 'borrow', 5000, 3800]]);
  const openDebtReport = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });
  assert.equal(openDebtReport.report.apyxOnchainArb.morphoStatus.closedInterestCostUsd, 45);
  assert.equal(openDebtReport.report.apyxOnchainArb.morphoStatus.openDebtUsdc, 5000);
  assert.match(openDebtReport.report.warnings.join(''), /尚未结清.*\$5000\.00.*未核验实时负债/);
  assert.deepEqual(openDebtReport.report.warningsByStrategy['ant-arb'], []);

  // 仅有未结清借款周期（无任何已平清轮次）时：closedInterestCostUsd 必须严格为 null
  const openOnlyDir = makeTmpDir('tp-ext-morpho-open-');
  const openOnlyStore = new ExternalArbStore(join(openOnlyDir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { openOnlyStore.close(); rmSync(openOnlyDir, { recursive: true, force: true }); });
  openOnlyStore.upsertOnchainTxs([
    {
      walletHash: addressHash(SYNTH_WALLET_B),
      txHash: '0xtx_only_borrow',
      walletRef: '0x2222…2222',
      blockNumber: 200,
      tsMs: NOW_MS - 2 * DAY_MS,
      protocol: 'morpho_blue',
      action: 'morpho_borrow',
      methodId: null,
      toAddress: ETH_ARB_CONTRACTS.morphoBlue,
      usdcDelta: 5000,
      apxDelta: 0,
      apyDelta: 0,
      otherTokenFlowsJson: '{}',
      ethGasEth: 0,
      ethPriceUsd: 3000,
      gasUsd: 0,
      ccipFlagged: false,
      automatedSource: null,
      txStatus: 1,
    },
    {
      walletHash: addressHash(SYNTH_WALLET_B),
      txHash: '0xtx_partial_repay',
      walletRef: '0x2222…2222',
      blockNumber: 201,
      tsMs: NOW_MS - DAY_MS,
      protocol: 'morpho_blue',
      action: 'morpho_repay',
      methodId: null,
      toAddress: ETH_ARB_CONTRACTS.morphoBlue,
      usdcDelta: -2000,
      apxDelta: 0,
      apyDelta: 0,
      otherTokenFlowsJson: '{}',
      ethGasEth: 0,
      ethPriceUsd: 3000,
      gasUsd: 0,
      ccipFlagged: false,
      automatedSource: null,
      txStatus: 1,
    },
  ]);
  withDebtEvidence(openOnlyStore, [
    [openOnlyStore.queryOnchainTxsUpTo(NOW_MS)[0]!.txHash, 'borrow', 5000, 3800], ['0xtx_partial_repay', 'repay', 2000, 1500],
  ], SYNTH_WALLET_B);
  const openOnlyRep = buildExternalArbReport({
    store: openOnlyStore,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });
  assert.equal(openOnlyRep.report.apyxOnchainArb.morphoStatus.closedInterestCostUsd, null);
  assert.equal(openOnlyRep.report.apyxOnchainArb.morphoStatus.openDebtUsdc, 3000);
});

test('Binance 只读同步（L209）：orderId 去重、-1121 跳过与权限拒绝后立即清空该凭据缓存', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let mode: 'ok' | 'permission_denied' = 'ok';
  const deniedEvents: string[] = [];

  const fetcher: typeof fetch = async url => {
    const u = new URL(String(url));
    if (u.pathname === '/sapi/v1/account/apiRestrictions') {
      if (mode === 'permission_denied') {
        // 含写权限的密钥必须触发 L209 PositionsPermissionError 并拒读
        return jsonResp({
          enableReading: true,
          enableSpotAndMarginTrading: true,
          enableFutures: true,
          enableWithdrawals: false,
        });
      }
      return jsonResp({
        enableReading: true,
        enableSpotAndMarginTrading: false,
        enableFutures: false,
        enableWithdrawals: false,
        enableInternalTransfer: false,
        enableVanillaOptions: false,
        enableMargin: false,
        permitsUniversalTransfer: false,
        enablePortfolioMarginTrading: false,
      });
    }
    if (u.pathname === '/fapi/v1/userTrades') {
      const sym = u.searchParams.get('symbol');
      if (sym === 'ANTUSDT') {
        return jsonResp([
          {
            id: 901, orderId: 88001, symbol: 'ANTUSDT', side: 'SELL',
            price: '1600', qty: '10', realizedPnl: '950.0', commission: '4.0',
            commissionAsset: 'USDT', time: NOW_MS - 2 * DAY_MS,
          },
        ]);
      }
      if (sym === 'STRCUSDT') {
        return jsonResp([
          // 与 apyx-exec 重复的 orderId -> 归因层必须剔除
          {
            id: 902, orderId: 77777, symbol: 'STRCUSDT', side: 'SELL',
            price: '90', qty: '100', realizedPnl: '200.0', commission: '3.0',
            commissionAsset: 'USDT', time: NOW_MS - 2 * DAY_MS,
          },
          // 手动对冲的 orderId -> 保留
          {
            id: 903, orderId: 77778, symbol: 'STRCUSDT', side: 'BUY',
            price: '91', qty: '50', realizedPnl: '-50.0', commission: '1.5',
            commissionAsset: 'USDT', time: NOW_MS - DAY_MS,
          },
        ].filter(row => row.time >= Number(u.searchParams.get('startTime')) && row.time <= Number(u.searchParams.get('endTime'))));
      }
      return jsonResp({ code: -1121, msg: 'Invalid symbol.' }, 400);
    }
    if (u.pathname === '/fapi/v1/income') {
      const sym = u.searchParams.get('symbol');
      if (sym === 'ANTUSDT') {
        return jsonResp([{ tranId: 3001, symbol: 'ANTUSDT', incomeType: 'FUNDING_FEE', income: '5.5', asset: 'USDT', time: NOW_MS - 2 * DAY_MS }]);
      }
      return jsonResp([]);
    }
    if (u.pathname.startsWith('/papi/v1/')) {
      return jsonResp({ code: -2015, msg: 'not portfolio margin' }, 400);
    }
    return jsonResp([]);
  };

  await syncBinanceExternalArb({
    store,
    credential: { apiKey: 'test-key-ro', apiSecret: 'test-secret-ro' },
    credentialRev: 'rev-1',
    strategies: new Set(['ant-arb', 'apyx-onchain-arb']),
    lookbackStartMs: Date.parse('2026-11-20T00:00:00+08:00'),
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
    onPermissionDenied: rev => deniedEvents.push(rev),
  });

  const built = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: {
      walletAddresses: new Set(),
      txHashes: new Set(),
      binanceOrderIds: new Set(['77777']),
    },
  });

  // ANT: gross=950, fees=4, funding=5.5 -> net=951.5
  assert.equal(built.report.antArb.summary.netPnlUsd, 951.5);
  // STRC: orderId=77777 被剔除，仅计 orderId=77778 (gross=-50, fee=1.5 -> net=-51.5)
  const bnStrc = built.report.apyxOnchainArb.hedgeVenues.find(v => v.venue === 'binance' && v.symbol === 'STRCUSDT');
  assert.ok(bnStrc);
  assert.equal(bnStrc.excludedAutomatedFillCount, 1);
  assert.equal(bnStrc.regularFillCount, 1);
  assert.equal(bnStrc.netPnlUsd, -51.5);

  // 切换为权限拒绝：必须立刻终止、通知回调并清空 rev-1 历史缓存
  mode = 'permission_denied';
  await syncBinanceExternalArb({
    store,
    credential: { apiKey: 'test-key-ro', apiSecret: 'test-secret-ro' },
    credentialRev: 'rev-1',
    strategies: new Set(['ant-arb', 'apyx-onchain-arb']),
    lookbackStartMs: Date.parse('2026-11-20T00:00:00+08:00'),
    now: () => NOW_MS + 60_000,
    fetcher,
    spacingMs: 0,
    onPermissionDenied: rev => deniedEvents.push(rev),
  });

  assert.deepEqual(deniedEvents, ['rev-1']);
  const bnRemaining = [
    ...store.queryVenueFills('ant-arb', null, NOW_MS),
    ...store.queryVenueFills('apyx-onchain-arb', null, NOW_MS),
  ].filter(f => f.venue === 'binance');
  assert.equal(bnRemaining.length, 0, 'L209 读权拒绝后必须清空该凭据缓存');
  assert.ok(store.listCursors().some(c => c.streamKey === 'bn:permissions:asset' && c.status === 'permission_denied'));
});

test('Lighter 主网与 RH 公共只读快照：解析 STRC 持仓但不并入已实现合计、覆盖清理过期快照、处理 21100 与 23000 限流', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let phase = 1;
  const fetcher: typeof fetch = async url => {
    const u = String(url);
    if (u.includes('api.rh.lighter.xyz')) {
      if (phase === 1) {
        return jsonResp({
          code: 200, total: 1,
          accounts: [{
            account_index: 54321, l1_address: SYNTH_WALLET_A,
            positions: [{ market_id: 5, symbol: 'STRC', sign: 1, position: '12', realized_pnl: '40.00', unrealized_pnl: '5.00' }],
          }],
        });
      }
      // 第 2 轮平仓归零且查无账号 -> 旧 rh-lighter 快照必须被清除
      return jsonResp({ code: 21100, message: 'account not found' });
    }
    if (phase === 1) {
      return jsonResp({
        code: 200, total: 1,
        accounts: [{
          account_index: 12345, l1_address: SYNTH_WALLET_A,
          positions: [{ market_id: 7, symbol: 'STRC', position: '0', realized_pnl: '0.00', unrealized_pnl: '0.00' }],
        }],
      });
    }
    if (phase === 2) return jsonResp({ code: 200, total: 1, accounts: [{ account_index: 12345, l1_address: SYNTH_WALLET_A, positions: [] }] });
    return jsonResp({ code: 23000, message: 'Too Many Requests' }, 429);
  };

  await syncLighterAddress({ store, address: SYNTH_WALLET_A, venues: ['lighter', 'rh-lighter'], now: () => NOW_MS, fetcher });
  const snaps = store.queryAccountSnapshots();
  assert.equal(snaps.length, 2);
  assert.ok(snaps.some(s => s.venue === 'lighter' && s.symbol === 'STRC'));
  assert.ok(snaps.some(s => s.venue === 'rh-lighter' && s.symbol === 'STRC' && s.positionQty === '12'));

  // 纯只读快照不得将策略误标为 enabled=true 或伪造 0 盈利
  const snapOnlyReport = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });
  assert.equal(snapOnlyReport.report.apyxOnchainArb.summary.enabled, false);
  assert.equal(snapOnlyReport.report.apyxOnchainArb.summary.dataQuality, 'unavailable');
  assert.equal(snapOnlyReport.report.apyxOnchainArb.summary.netPnlUsd, null);
  assert.equal(snapOnlyReport.report.apyxOnchainArb.snapshots.length, 2);

  // 第 2 轮返回空持仓与 21100：必须原子清除该钱包的过期快照
  phase = 2;
  await syncLighterAddress({ store, address: SYNTH_WALLET_A, venues: ['lighter', 'rh-lighter'], now: () => NOW_MS + 1_000, fetcher });
  assert.equal(store.queryAccountSnapshots().length, 0, '平仓/21100 后必须清除过期快照');
  assert.ok(store.listCursors().some(c => c.status === 'ok' && c.venue === 'rh-lighter'));

  // 第 3 轮主网 23000 限流
  phase = 3;
  await syncLighterAddress({ store, address: SYNTH_WALLET_A, venues: ['lighter'], now: () => NOW_MS + 2_000, fetcher });
  assert.ok(store.listCursors().some(c => c.status === 'rate_limited' && c.venue === 'lighter'));
});

test('协调器、三层防重、单飞/冷却、零外网 GET、高版本 fail-soft、Step-Up 与 CSV 公式注入/脱敏', async t => {
  const dir = makeTmpDir();

  let nowMs = NOW_MS;
  const releaseSlot: { fn: (() => void) | null } = { fn: null };
  let fetchCalls = 0;
  const blockingFetcher: typeof fetch = async (_url, init) => {
    fetchCalls += 1;
    await new Promise<void>((resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(init.signal.reason ?? new Error('aborted'));
        return;
      }
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
      releaseSlot.fn = resolve;
    });
    return jsonResp([]);
  };

  const coord = createExternalArbCoordinator({
    dataDir: dir,
    now: () => nowMs,
    fetcher: blockingFetcher,
    spacingMs: 0,
    readAutomatedDedupKeys: () => ({
      walletAddresses: new Set([SYNTH_AUTO_WALLET]),
      txHashes: new Set(),
      binanceOrderIds: new Set(),
    }),
  });
  let dummyRuntime: ReturnType<typeof openAnalytics> | null = null;
  t.after(() => {
    dummyRuntime?.close();
    coord.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. 纯本地 GET 不触发任何外网请求
  const initial = await coord.readReport('30d');
  assert.equal(fetchCalls, 0);
  assert.equal(initial.report.excludedAutomatedWalletCount, 1);

  // 2. 拒绝把自动化执行钱包加入手动观察地址（400 automated_wallet_conflict）
  assert.throws(
    () => coord.addWatchWallet({ address: SYNTH_AUTO_WALLET, label: '平台热钱包', scopes: ['evm'] }),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'automated_wallet_conflict',
  );

  // 3. 添加合法观察地址（混合大小写十六进制 + 潜在 CSV 公式注入字符备注），校验脱敏短地址
  const mixedAddr = `0x${SYNTH_WALLET_A.slice(2).toUpperCase()}`;
  const added = coord.addWatchWallet({
    address: mixedAddr,
    label: '=SUM(A1:A2)',
    scopes: ['hyperliquid'],
  });
  assert.equal(added.maskedAddress, '0x1111…1111');
  assert.ok(!JSON.stringify(added).includes(SYNTH_WALLET_A), '对外视图不得泄露完整地址');

  // 4. 单飞互斥（409）与 15s 冷却（429）
  const started = await coord.triggerSync({ scope: 'ant-arb', lookbackDays: 30 });
  assert.equal(started.started, true);
  assert.equal(coord.isRunning(), true);

  await assert.rejects(
    () => coord.triggerSync({ scope: 'all', lookbackDays: 30 }),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'sync_in_progress',
  );

  // 放行在途请求，同步结束后立即重触发应 429
  for (let i = 0; i < 20 && coord.isRunning(); i++) {
    releaseSlot.fn?.();
    await new Promise(r => setTimeout(r, 15));
  }
  await coord.waitForIdle?.();
  assert.equal(coord.isRunning(), false);

  await assert.rejects(
    () => coord.triggerSync({ scope: 'all', lookbackDays: 30 }),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'sync_cooldown',
  );

  // 5. 更新与删除观察地址
  const updated = coord.updateWatchWallet({ id: added.id, enabled: false });
  assert.equal(updated.enabled, false);
  const deleted = await coord.deleteWatchWallet({ id: added.id });
  assert.equal(deleted.deleted, true);

  // 6. Step-Up 边界校验：观察地址 CRUD 必须进 wallet_credential；POST /sync 不触发 Step-Up
  assert.equal(classifyHighRiskWrite('POST', '/api/analytics/external-arb/wallets')?.category, 'wallet_credential');
  assert.equal(classifyHighRiskWrite('POST', '/api/analytics/external-arb/wallets/update')?.category, 'wallet_credential');
  assert.equal(classifyHighRiskWrite('POST', '/api/analytics/external-arb/wallets/delete')?.category, 'wallet_credential');
  assert.equal(classifyHighRiskWrite('POST', '/api/analytics/external-arb/sync'), null);

  // 7. 导出安全：CSV 公式注入中和且无完整地址泄露
  const reAdded = coord.addWatchWallet({ address: SYNTH_WALLET_A, label: '=cmd|calc', scopes: ['evm'] });
  assert.ok(reAdded.id);
  const reportSnap = (await coord.readReport('30d')).report;
  dummyRuntime = openAnalytics({ dataDir: dir, now: () => NOW_MS });
  const ovForExport = await dummyRuntime.views.overview('30d', new AbortController().signal);
  const csvExport = formatAnalyticsExport(ovForExport, 'external-arb', 'csv', { externalArb: reportSnap });
  assert.ok(!csvExport.body.includes(SYNTH_WALLET_A), 'CSV 导出不得泄露完整地址');
  assert.ok(!csvExport.body.includes(',=cmd'), 'CSV 公式注入字符必须前置单引号中和');

  // 8. 高版本 SQLite fail-soft：不影响原有 14 个模块与 /overview
  const hiDir = makeTmpDir('tp-ext-arb-v99-');
  const hiPath = join(hiDir, EXTERNAL_ARB_DB_FILE);
  const rawDb = new DatabaseSync(hiPath);
  rawDb.exec('PRAGMA user_version = 99;');
  rawDb.close();

  const runtime = openAnalytics({
    dataDir: hiDir,
    now: () => NOW_MS,
    oilEnabled: true,
    oilPnl: { read: () => ({ currency: 'USDT', range: '30d', status: 'ready', totals: { realized: '100', funding: '0', fee: '0' } }) },
  });
  t.after(() => { runtime.close(); rmSync(hiDir, { recursive: true, force: true }); });
  const ov = await runtime.views.overview('30d', new AbortController().signal);
  assert.equal(ov.attribution.modules.find(m => m.module === 'oil')?.netPnlUsd, 100);
  const extFail = await runtime.views.externalArb!('30d', new AbortController().signal);
  assert.equal(extFail.syncState.available, false);
  assert.ok(extFail.warnings.some(w => w.includes('隔离库')));

  // 9. 损坏 SQLite 文件同样 fail-soft 不崩溃
  const badDir = makeTmpDir('tp-ext-arb-corrupt-');
  writeFileSync(join(badDir, EXTERNAL_ARB_DB_FILE), 'not-a-valid-sqlite-database', 'utf8');
  const badRuntime = openAnalytics({ dataDir: badDir, now: () => NOW_MS });
  t.after(() => { badRuntime.close(); rmSync(badDir, { recursive: true, force: true }); });
  const badExt = await badRuntime.views.externalArb!('30d', new AbortController().signal);
  assert.equal(badExt.syncState.available, false);
});

test('R3 回归：Binance 凭据轮换/解绑清理、Date/Age 拒绝回放防护、增量游标推进与共享账户资金费隔离', async t => {
  const dir = makeTmpDir('tp-ext-bn-reg-');
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const tradeWindows: Array<{ start: number; end: number }> = [];
  let staleHeaders = false;
  const roRestrictions = {
    enableReading: true,
    enableSpotAndMarginTrading: false,
    enableFutures: false,
    enableWithdrawals: false,
    enableInternalTransfer: false,
    enableVanillaOptions: false,
    enableMargin: false,
    permitsUniversalTransfer: false,
    enablePortfolioMarginTrading: false,
  };

  const fetcher: typeof fetch = async url => {
    const u = new URL(String(url));
    if (u.pathname === '/sapi/v1/account/apiRestrictions') {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (staleHeaders) {
        headers.date = new Date(NOW_MS - 120_000).toUTCString();
        headers.age = '120';
      } else {
        headers.date = new Date(NOW_MS + 10_000).toUTCString();
      }
      return new Response(JSON.stringify(roRestrictions), { status: 200, headers });
    }
    if (u.pathname === '/fapi/v1/userTrades') {
      const sym = u.searchParams.get('symbol');
      const start = Number(u.searchParams.get('startTime') ?? 0);
      const end = Number(u.searchParams.get('endTime') ?? 0);
      if (sym === 'ANTUSDT') {
        tradeWindows.push({ start, end });
        return jsonResp([{
          id: 1001, orderId: 91001, symbol: 'ANTUSDT', side: 'SELL',
          price: '1600', qty: '1', realizedPnl: '120', commission: '1',
          commissionAsset: 'USDT', time: NOW_MS - 2 * DAY_MS,
        }]);
      }
      if (sym === 'STRCUSDT') {
        return jsonResp([{
          id: 1002, orderId: 99999, symbol: 'STRCUSDT', side: 'SELL',
          price: '90', qty: '10', realizedPnl: '50', commission: '1',
          commissionAsset: 'USDT', time: NOW_MS - 2 * DAY_MS,
        }].filter(row => row.time >= start && row.time <= end));
      }
      return jsonResp({ code: -1121, msg: 'Invalid symbol.' }, 400);
    }
    if (u.pathname === '/fapi/v1/income') {
      const sym = u.searchParams.get('symbol');
      if (sym === 'STRCUSDT') {
        return jsonResp([{
          tranId: 5001, symbol: 'STRCUSDT', incomeType: 'FUNDING_FEE',
          income: '12.5', asset: 'USDT', time: NOW_MS - 2 * DAY_MS,
        }].filter(row => row.time >= Number(u.searchParams.get('startTime')) && row.time <= Number(u.searchParams.get('endTime'))));
      }
      return jsonResp([]);
    }
    if (u.pathname.startsWith('/papi/v1/')) {
      return jsonResp({ code: -2015, msg: 'not portfolio margin' }, 400);
    }
    return jsonResp([]);
  };

  // 1. rev-1 首次同步（30d）
  await syncBinanceExternalArb({
    store,
    credential: { apiKey: 'k1', apiSecret: 's1' },
    credentialRev: 'rev-1',
    strategies: new Set(['ant-arb', 'apyx-onchain-arb']),
    lookbackStartMs: Date.parse('2026-11-20T00:00:00+08:00'),
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });
  const firstRunCount = tradeWindows.length;
  assert.ok(firstRunCount >= 1);

  // 共享账户 STRCUSDT 全被 automated orderId=99999 剔除时，资金费不得泄漏，apyx-onchain-arb 保持 unavailable
  const sharedRep = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: { walletAddresses: new Set(), txHashes: new Set(), binanceOrderIds: new Set(['99999']) },
    activeBinanceRev: 'rev-1',
  });
  assert.equal(sharedRep.report.apyxOnchainArb.summary.enabled, false);
  assert.equal(sharedRep.report.apyxOnchainArb.summary.dataQuality, 'unavailable');
  assert.equal(sharedRep.report.apyxOnchainArb.summary.fundingUsd, null);

  // 2. rev-1 增量推进：仅拉取新时间段（起点接近 cursorMs，不再重扫 30 天）
  tradeWindows.length = 0;
  await syncBinanceExternalArb({
    store,
    credential: { apiKey: 'k1', apiSecret: 's1' },
    credentialRev: 'rev-1',
    strategies: new Set(['ant-arb']),
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 60_000,
    fetcher,
    spacingMs: 0,
  });
  assert.ok(tradeWindows.length === 1 && tradeWindows[0]!.start >= NOW_MS - 3 * DAY_MS, '增量同步应从游标附近前进，不重扫全窗口');

  // 3. 凭据轮换至 rev-2：自动清理 rev-1 历史行与游标
  await syncBinanceExternalArb({
    store,
    credential: { apiKey: 'k2', apiSecret: 's2' },
    credentialRev: 'rev-2',
    strategies: new Set(['ant-arb']),
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 120_000,
    fetcher,
    spacingMs: 0,
  });
  const allFillsAfterRotate = [
    ...store.queryVenueFills('ant-arb', null, NOW_MS + 200_000),
    ...store.queryVenueFills('apyx-onchain-arb', null, NOW_MS + 200_000),
  ];
  assert.ok(allFillsAfterRotate.every(f => f.credentialRev === 'rev-2'), '凭据轮换后不得残留 rev-1 数据');
  assert.ok(store.listCursors().every(c => c.credentialRev === 'rev-2'), '凭据轮换后不得残留 rev-1 游标');

  // 4. Date/Age 晚于 deniedAt 校验：过期缓存响应必须触发 L209 拒绝并清空 rev-2
  staleHeaders = true;
  const deniedRevs: string[] = [];
  await syncBinanceExternalArb({
    store,
    credential: { apiKey: 'k2', apiSecret: 's2' },
    credentialRev: 'rev-2',
    strategies: new Set(['ant-arb']),
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 180_000,
    fetcher,
    spacingMs: 0,
    deniedAt: () => NOW_MS,
    onPermissionDenied: rev => deniedRevs.push(rev),
  });
  assert.deepEqual(deniedRevs, ['rev-2']);
  assert.equal(store.queryVenueFills('ant-arb', null, NOW_MS + 200_000).length, 0);
});

test('R3 回归：Hyperliquid 同毫秒满页防丢单与截断、增量推进及策略级截断隔离（Eth 截断不降级 ANT）', async t => {
  const dir = makeTmpDir('tp-ext-hl-reg-');
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const sameTs = NOW_MS - 2 * DAY_MS;
  const fullSameMsPage = Array.from({ length: 2_000 }, (_, i) => ({
    tid: 10_000 + i,
    oid: 20_000 + i,
    coin: 'io:ANTH',
    side: 'B',
    px: '1600',
    sz: '0.01',
    closedPnl: '0',
    fee: '0.01',
    feeToken: 'USDC',
    time: sameTs,
    hash: `0xhl_same_${i}`,
  }));

  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
    if (body.type === 'userFillsByTime') return jsonResp(fullSameMsPage);
    if (body.type === 'userTwapSliceFills') return jsonResp([]);
    if (body.type === 'userFunding') return jsonResp([]);
    if (body.type === 'portfolio') return jsonResp([]);
    return jsonResp([]);
  };

  await syncHyperliquidAddress({
    store,
    address: SYNTH_WALLET_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });

  const fills = store.queryVenueFills('ant-arb', NOW_MS - 30 * DAY_MS, NOW_MS);
  assert.equal(fills.length, 2_000, '同毫秒满页成交必须全部入库');
  const hlCursor = store.getCursor(`hl:fills:${addressHash(SYNTH_WALLET_A)}`);
  assert.ok(hlCursor && hlCursor.truncated === true && hlCursor.status === 'partial', '同毫秒卡死满页必须显式标 truncated');

  // 验证策略级截断隔离：仅 Ethereum 截断时，ant-arb 仍保持 complete
  const isoDir = makeTmpDir('tp-ext-iso-');
  const isoStore = new ExternalArbStore(join(isoDir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { isoStore.close(); rmSync(isoDir, { recursive: true, force: true }); });
  const wHash = addressHash(SYNTH_WALLET_A);
  isoStore.upsertVenueFills([{
    fillKey: 'hl:fill:only-ant',
    strategy: 'ant-arb',
    venue: 'hyperliquid',
    accountRef: '0x1111…1111',
    walletHash: wHash,
    symbol: 'io:ANTH',
    side: 'sell',
    qty: '1',
    price: '1600',
    realizedPnlUsd: 50,
    feeUsd: 1,
    feeAsset: 'USDC',
    orderId: '1',
    txHash: null,
    sourceKind: 'fill',
    tsMs: NOW_MS - DAY_MS,
    credentialRev: null,
  }]);
  isoStore.upsertCursor({
    streamKey: `eth:txs:${wHash}`,
    strategy: 'apyx-onchain-arb',
    venue: 'ethereum',
    accountRef: '0x1111…1111',
    walletHash: wHash,
    cursorMs: NOW_MS,
    coveredFromMs: 0,
    cursorBlock: 100,
    lastAttemptAt: NOW_MS,
    lastSuccessAt: NOW_MS,
    cooldownUntil: 0,
    status: 'partial',
    truncated: true,
    recordCount: 10,
    errorSummary: 'truncated',
    credentialRev: null,
  });
  const isoRep = buildExternalArbReport({
    store: isoStore,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });
  assert.equal(isoRep.report.antArb.summary.dataQuality, 'complete', 'Ethereum 截断不得降级 ant-arb');
  assert.deepEqual(isoRep.report.warningsByStrategy['ant-arb'], []);
  assert.match(isoRep.report.warningsByStrategy['apyx-onchain-arb'].join(''), /以太坊主网.*未读完/);
});

test('存量 CCIP 按成功代币流动计数，保留小额与稳定币，区分净抵消、路由调用和失败 Gas', t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const row: OnchainTxRow = {
    walletHash: addressHash(SYNTH_WALLET_A), walletRef: '0x1111…1111', txHash: '0xcall', blockNumber: 1,
    tsMs: NOW_MS - DAY_MS, protocol: 'ccip_bridge', action: 'bridge_in', methodId: null,
    toAddress: ETH_ARB_CONTRACTS.ccipRouter, usdcDelta: 0, apxDelta: 0, apyDelta: 0,
    otherTokenFlowsJson: '{}', ethGasEth: 0.001, ethPriceUsd: 3000, gasUsd: 3,
    ccipFlagged: true, automatedSource: null, txStatus: 1,
  };
  const read = () => buildExternalArbReport({
    store, storeError: null, range: '30d', nowMs: NOW_MS, inProgress: false, lastRunAt: NOW_MS,
    globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP,
  }).report;
  store.upsertOnchainTxs([row, { ...row, txHash: '0xfailed', txStatus: 0, apxDelta: 10 }]);
  const calls = read();
  assert.equal(calls.apyxOnchainArb.ccipIsolation.txCount, 0);
  assert.equal(calls.apyxOnchainArb.summary.netPnlUsd, -6);
  assert.match(calls.apyxOnchainArb.onchainProtocols[0]!.note!, /2 笔调用未见跟踪币种/);
  assert.deepEqual(calls.warnings, []);
  store.upsertOnchainTxs([{ ...row, txHash: '0xtiny', apxDelta: -0.000000123, otherTokenFlowsJson: '{"sUSDat":0.00002}' }]);
  const tiny = read();
  assert.match(tiny.warnings.join(''), /apxUSD -0\.000000123，sUSDat \+0\.00002/);
  assert.equal(tiny.apyxOnchainArb.onchainProtocols[0]!.apxNet, -0.000000123);
  assert.equal(tiny.apyxOnchainArb.ccipIsolation.netSusdat, 0.00002);
  store.upsertOnchainTxs([{ ...row, txHash: '0xback', apxDelta: 0.000000123, otherTokenFlowsJson: '{"sUSDat":-0.00002}' }]);
  assert.match(read().warnings.join(''), /2 笔.*流入与流出相抵/);
  store.upsertOnchainTxs([{ ...row, txHash: '0xstable', usdcDelta: -123 }]);
  const stable = read();
  assert.match(stable.warnings.join(''), /USDC\/USDT -123\.00/);
  assert.doesNotMatch(stable.warnings.join(''), /apxUSD 0/);
  assert.equal(stable.apyxOnchainArb.ccipIsolation.netStable, -123);
  assert.equal(stable.apyxOnchainArb.summary.netPnlUsd, -15);
  assert.deepEqual(stable.warningsByStrategy['ant-arb'], []);
  assert.deepEqual(stable.warningsByStrategy['apyx-onchain-arb'], stable.warnings);
});

test('CCIP 浏览器流水中无转账的成功调用计 Gas，同笔与跨笔十进制抵消均不产生虚假净额', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const common = { blockNumber: '10', timeStamp: String((NOW_MS - DAY_MS) / 1000) };
  const transfers = [0.1, 0.2, -0.3].map((amount, i) => ({
    ...common, hash: '0xone', logIndex: i, contractAddress: ETH_ARB_CONTRACTS.apxUsd,
    from: amount < 0 ? SYNTH_WALLET_A : ETH_ARB_CONTRACTS.ccipApxPool,
    to: amount < 0 ? ETH_ARB_CONTRACTS.ccipApxPool : SYNTH_WALLET_A,
    value: wei(Math.abs(amount), 18), tokenDecimal: '18',
  }));
  let batch = 0;
  const sync = () => syncEthereumAddress({
    store, address: SYNTH_WALLET_A, dedupKeys: EMPTY_DEDUP, now: () => NOW_MS, spacingMs: 0,
    getEthPriceUsd: () => 3000,
    fetcher: async url => {
      const action = new URL(String(url)).searchParams.get('action');
      const txs = batch === 1 ? [{
        ...common, hash: '0xgas', from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.ccipRouter,
        gasPrice: '10000000000', gasUsed: '100000', isError: '0',
      }] : [];
      const tokens = batch === 0 ? transfers : batch === 1 ? []
        : transfers.map((row, i) => ({ ...row, hash: '0xpart' + i }));
      return jsonResp({ status: '1', result: action === 'txlist' ? txs : action === 'tokentx' ? tokens : [] });
    },
  });
  const read = () => buildExternalArbReport({
    store, storeError: null, range: '30d', nowMs: NOW_MS, inProgress: false, lastRunAt: NOW_MS,
    globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP,
  }).report;
  await sync();
  assert.equal(read().apyxOnchainArb.ccipIsolation.txCount, 0);
  assert.equal(read().apyxOnchainArb.onchainProtocols[0]!.apxNet, 0);
  batch = 1;
  await sync();
  const gas = read();
  assert.equal(gas.apyxOnchainArb.totalGasEth, 0.001);
  assert.equal(gas.apyxOnchainArb.summary.netPnlUsd, -3);
  assert.deepEqual(gas.warnings, []);
  batch = 2;
  await sync();
  const net = read();
  assert.equal(net.apyxOnchainArb.ccipIsolation.txCount, 3);
  assert.equal(net.apyxOnchainArb.ccipIsolation.netApxUsd, 0);
  assert.match(net.warnings.join(''), /流入与流出相抵/);
  // 这三笔逐笔转为 double 再求和会产生 1e-17 的假净流。重叠重读时金额和扩展字段一起更新。
  transfers[0]!.value = transfers[1]!.value = '123456789012345678';
  transfers[2]!.value = '246913578024691356';
  await sync();
  assert.equal(read().apyxOnchainArb.ccipIsolation.netApxUsd, 0);
  transfers[2]!.value = '246913578024691357';
  await sync();
  assert.equal(read().apyxOnchainArb.ccipIsolation.netApxUsd, -1e-18);
  assert.match(read().warnings.join(''), /apxUSD -0\.000000000000000001/);
});

test('Morpho 直接提取 8 万存款和存入稳定币均不进借还周期，旧缓存与新增调用口径一致', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const morpho = ETH_ARB_CONTRACTS.morphoBlue;
  const old: OnchainTxRow = {
    walletHash: addressHash(SYNTH_WALLET_A), walletRef: '0x1111…1111', txHash: '0xold', blockNumber: 1,
    tsMs: NOW_MS - 5 * DAY_MS, protocol: 'morpho_blue', action: 'borrow', methodId: '0x5C2BEA49',
    toAddress: morpho, usdcDelta: 80000, apxDelta: 0, apyDelta: 0, otherTokenFlowsJson: '{}',
    ethGasEth: 0, ethPriceUsd: 3000, gasUsd: 0, ccipFlagged: false, automatedSource: null, txStatus: 1,
  };
  store.upsertOnchainTxs([old]);
  const read = () => buildExternalArbReport({
    store, storeError: null, range: '30d', nowMs: NOW_MS, inProgress: false, lastRunAt: NOW_MS,
    globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP,
  }).report;
  assert.deepEqual(read().warnings, []);
  const data = [
    { input: '0x50d8cd4b00', delta: 5000 }, { input: '0xa99aad8900', delta: -80000 },
    { input: '0x5c2bea4900', delta: 80000 }, { input: '0x20b76e8100', delta: -5015 },
  ];
  await syncEthereumAddress({
    store, address: SYNTH_WALLET_A, dedupKeys: EMPTY_DEDUP, now: () => NOW_MS, spacingMs: 0,
    fetcher: async url => {
      const action = new URL(String(url)).searchParams.get('action');
      const result = action === 'tokennfttx' ? [] : data.map(({ input, delta }, i) => ({
        hash: '0xnew' + i, blockNumber: String(i + 2), timeStamp: String((NOW_MS - (4 - i) * DAY_MS) / 1000),
        input, from: SYNTH_WALLET_A, to: morpho, ...(action === 'tokentx' ? {
          from: delta > 0 ? morpho : SYNTH_WALLET_A, to: delta > 0 ? SYNTH_WALLET_A : morpho,
          contractAddress: ETH_ARB_CONTRACTS.usdc, tokenDecimal: '6', value: wei(Math.abs(delta), 6),
        } : {}),
      }));
      return jsonResp({ status: '1', result });
    },
  });
  const before = read().apyxOnchainArb;
  assert.equal(before.morphoStatus.closedInterestCostUsd, null);
  assert.equal(before.morphoStatus.pendingCount, 2);
  assert.equal(before.summary.netPnlUsd, null);
  withDebtEvidence(store, [['0xnew0', 'borrow', 5000, 4289], ['0xnew3', 'repay', 5015, 4289]]);
  const report = read();
  const { cycles, ...totals } = report.apyxOnchainArb.morphoStatus;
  assert.equal(cycles?.[0]?.interest, 15);
  assert.deepEqual(totals,
    { borrowedUsdc: 5000, repaidUsdc: 5015, openDebtUsdc: 0, closedInterestCostUsd: 15, openCycles: 0, closedCycles: 1, pendingCount: 0 });
  assert.equal(report.apyxOnchainArb.summary.netPnlUsd, -15);
  assert.match(report.apyxOnchainArb.onchainProtocols[0]!.note!, /3 笔非借还操作/);
  assert.deepEqual(report.warnings, []);
});

test('R3 回归：以太坊增量纯 USDC 交易保留、自转账净 0、tokennfttx 失败不标 ok 与 429 跨节点故障切换', async t => {
  const dir = makeTmpDir('tp-ext-eth-reg-');
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const sec = (daysAgo: number) => String(Math.floor((NOW_MS - daysAgo * DAY_MS) / 1_000));
  let batch = 1;
  let nftShouldFail = false;
  let routescanCalls = 0;

  const fetcher: typeof fetch = async url => {
    const u = new URL(String(url));
    const action = u.searchParams.get('action');
    const startblock = Number(u.searchParams.get('startblock') ?? '0');

    if (action === 'tokennfttx' && nftShouldFail) {
      return new Response('Server Error', { status: 500 });
    }
    // 第 1 个提供商（Routescan）在 batch=2 返回 429，测试故障切换到备用提供商（Blockscout）
    if (batch === 2 && u.hostname.includes('routescan')) {
      routescanCalls += 1;
      return new Response('Rate Limited', { status: 429 });
    }

    if (batch === 1) {
      if (action === 'tokentx') {
        return jsonResp({
          status: '1', message: 'OK', result: [
            // 种子核心代币交易（确认钱包已涉足 apxUSD 生态）
            {
              hash: '0xb1_seed', blockNumber: '99', timeStamp: sec(11),
              from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.pendleRouterV4,
              contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6', value: wei(90, 6),
            },
            {
              hash: '0xb1_seed', blockNumber: '99', timeStamp: sec(11),
              from: ETH_ARB_CONTRACTS.pendleRouterV4, to: SYNTH_WALLET_A,
              contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18', value: wei(100, 18),
            },
            {
              hash: '0xb1_open', blockNumber: '100', timeStamp: sec(10),
              from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.uniV4PoolManager,
              contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6', value: wei(1000, 6),
            },
            // 自转账（from === to === wallet）必须被净额忽略
            {
              hash: '0xb1_self', blockNumber: '101', timeStamp: sec(9),
              from: SYNTH_WALLET_A, to: SYNTH_WALLET_A,
              contractAddress: ETH_ARB_CONTRACTS.apxUsd, tokenSymbol: 'apxUSD', tokenDecimal: '18', value: wei(500, 18),
            },
          ],
        });
      }
      if (action === 'tokennfttx') {
        return jsonResp({
          status: '1', message: 'OK', result: [{
            hash: '0xb1_open', blockNumber: '100', timeStamp: sec(10),
            from: '0x0000000000000000000000000000000000000000', to: SYNTH_WALLET_A,
            contractAddress: ETH_ARB_CONTRACTS.uniV4PosManager, tokenID: '8008',
          }],
        });
      }
      if (action === 'txlist') {
        return jsonResp({
          status: '1', message: 'OK', result: [
            { hash: '0xb1_open', blockNumber: '100', timeStamp: sec(10), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.uniV4PosManager, gasUsed: '50000', gasPrice: '10000000000', isError: '0' },
          ],
        });
      }
    }

    if (batch === 2 && startblock > 0) {
      // 第 2 批完全不含 apxUSD/apyUSD 转账，仅含纯 USDC 的 Morpho 借款与 UniV4 领费
      if (action === 'tokentx') {
        return jsonResp({
          status: '1', message: 'OK', result: [
            {
              hash: '0xb2_morpho', blockNumber: '150', timeStamp: sec(5),
              from: ETH_ARB_CONTRACTS.morphoBlue, to: SYNTH_WALLET_A,
              contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6', value: wei(2000, 6),
            },
            {
              hash: '0xb2_v4fee', blockNumber: '151', timeStamp: sec(4),
              from: ETH_ARB_CONTRACTS.uniV4PoolManager, to: SYNTH_WALLET_A,
              contractAddress: ETH_ARB_CONTRACTS.usdc, tokenSymbol: 'USDC', tokenDecimal: '6', value: wei(15, 6),
            },
          ],
        });
      }
      if (action === 'tokennfttx') return jsonResp({ status: '0', message: 'No transactions found', result: [] });
      if (action === 'txlist') {
        return jsonResp({
          status: '1', message: 'OK', result: [
            { hash: '0xb2_morpho', blockNumber: '150', timeStamp: sec(5), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.morphoBlue, gasUsed: '0', gasPrice: '0', isError: '0' },
            { hash: '0xb2_v4fee', blockNumber: '151', timeStamp: sec(4), from: SYNTH_WALLET_A, to: ETH_ARB_CONTRACTS.uniV4PosManager, gasUsed: '0', gasPrice: '0', isError: '0' },
          ],
        });
      }
    }
    return jsonResp({ status: '0', message: 'No transactions found', result: [] });
  };

  // Batch 1：建立历史与 NFT 8008 索引
  await syncEthereumAddress({
    store, address: SYNTH_WALLET_A, dedupKeys: EMPTY_DEDUP,
    getEthPriceUsd: () => 3000, now: () => NOW_MS - 8 * DAY_MS, fetcher, spacingMs: 0,
  });
  const wHash = addressHash(SYNTH_WALLET_A);
  assert.ok(store.listWalletLpNftKeys(wHash).has(`${ETH_ARB_CONTRACTS.uniV4PosManager}:8008`));
  assert.ok(!store.queryOnchainTxsUpTo(NOW_MS).some(tx => tx.txHash === '0xb1_self'), '自转账净 0 不得产生虚假流');

  // Batch 2 先模拟 tokennfttx 失败：不得标 ok 或推进游标
  batch = 2;
  nftShouldFail = true;
  await syncEthereumAddress({
    store, address: SYNTH_WALLET_A, dedupKeys: EMPTY_DEDUP,
    getEthPriceUsd: () => 3000, now: () => NOW_MS - 2 * DAY_MS, fetcher, spacingMs: 0,
  });
  const errCursor = store.getCursor(`eth:mainnet:${wHash}`);
  assert.ok(
    errCursor && errCursor.status === 'partial' && errCursor.truncated === true && errCursor.cursorBlock <= 101,
    'tokennfttx 失败不得标 ok 或推进 cursorBlock',
  );

  // Batch 2 恢复 tokennfttx（且 Blockscout 429 切换至 Routescan）：纯 USDC 的 Morpho 与 UniV4 交易均被保留
  nftShouldFail = false;
  await syncEthereumAddress({
    store, address: SYNTH_WALLET_A, dedupKeys: EMPTY_DEDUP,
    getEthPriceUsd: () => 3000, now: () => NOW_MS, fetcher, spacingMs: 0,
  });
  assert.ok(routescanCalls > 0, '应先命中主节点并因 429 自动故障切换至备用节点');
  const txs = store.queryOnchainTxsUpTo(NOW_MS);
  assert.ok(txs.some(tx => tx.txHash === '0xb2_morpho' && tx.protocol === 'morpho_blue'));
  assert.ok(txs.some(tx => tx.txHash === '0xb2_v4fee' && tx.protocol === 'uniswap_v4'));
});

test('R3 回归：Curve 直接卖出、多 NFT LP 仓位隔离、无本金 LP 撤出、Morpho 跨窗口与异步 Unlock FIFO', async t => {
  const dir = makeTmpDir('tp-ext-attr-edge-');
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const wA = addressHash(SYNTH_WALLET_A);
  const wB = addressHash(SYNTH_WALLET_B);
  const baseRow = (overrides: Record<string, unknown>) => ({
    walletHash: wA,
    txHash: '0x0',
    walletRef: '0x1111…1111',
    blockNumber: 1,
    tsMs: NOW_MS - 5 * DAY_MS,
    protocol: 'aggregator_swap' as const,
    action: 'swap',
    methodId: null,
    toAddress: null,
    usdcDelta: 0,
    apxDelta: 0,
    apyDelta: 0,
    otherTokenFlowsJson: '{}',
    ethGasEth: 0,
    ethPriceUsd: 3000,
    gasUsd: 0,
    ccipFlagged: false,
    automatedSource: null,
    txStatus: 1,
    lpPositionKey: null,
    ...overrides,
  });

  store.upsertOnchainTxs([
    // 1. Curve 直接卖出（先在 Pendle 买入 1000 apxUSD @ 0.85，再在 Curve swap 卖出换 990 USDC => +140）
    baseRow({ txHash: '0xe1', blockNumber: 10, tsMs: NOW_MS - 10 * DAY_MS, protocol: 'pendle_v4', action: 'pendle_trade', usdcDelta: -850, apxDelta: 1000 }),
    baseRow({ txHash: '0xe2', blockNumber: 11, tsMs: NOW_MS - 9 * DAY_MS, protocol: 'curve_apx', action: 'swap', usdcDelta: 990, apxDelta: -1000 }),

    // 2. 多 NFT LP 隔离 + 部分领费不清空其他仓位 + 无建仓本金 LP 撤出不按 100% 利润虚计
    baseRow({ txHash: '0xe3', blockNumber: 12, tsMs: NOW_MS - 8 * DAY_MS, protocol: 'uniswap_v4', action: 'lp_open', lpPositionKey: 'nft:1', usdcDelta: -1000 }),
    baseRow({ txHash: '0xe4', blockNumber: 13, tsMs: NOW_MS - 8 * DAY_MS, protocol: 'uniswap_v4', action: 'lp_open', lpPositionKey: 'nft:2', usdcDelta: -2000 }),
    baseRow({ txHash: '0xe5', blockNumber: 14, tsMs: NOW_MS - 7 * DAY_MS, protocol: 'uniswap_v4', action: 'lp_modify', lpPositionKey: 'nft:1', usdcDelta: 20 }),
    baseRow({ txHash: '0xe6', blockNumber: 15, tsMs: NOW_MS - 6 * DAY_MS, protocol: 'uniswap_v4', action: 'lp_close_burn', lpPositionKey: 'nft:2', usdcDelta: 2050 }),
    // 无建仓记录的 nft:9999 撤出 500 USDC -> 严禁算作 +500 盈利
    baseRow({ txHash: '0xe7', blockNumber: 16, tsMs: NOW_MS - 5 * DAY_MS, protocol: 'uniswap_v4', action: 'lp_close_burn', lpPositionKey: 'nft:9999', usdcDelta: 500 }),

    // 3. Morpho 跨窗口借款（60 天前借 10,000，2 天前还 10,045 -> 30d 窗口利息仅 $45）+ 钱包 B 独立负债与无借流出
    baseRow({ txHash: '0xe8', blockNumber: 1, tsMs: NOW_MS - 60 * DAY_MS, protocol: 'morpho_blue', action: 'morpho_borrow', usdcDelta: 10000 }),
    baseRow({ txHash: '0xe9', blockNumber: 17, tsMs: NOW_MS - 2 * DAY_MS, protocol: 'morpho_blue', action: 'morpho_repay', usdcDelta: -10045 }),
    baseRow({ walletHash: wB, walletRef: '0x2222…2222', txHash: '0xe10', blockNumber: 18, tsMs: NOW_MS - 2 * DAY_MS, protocol: 'morpho_blue', action: 'morpho_repay', usdcDelta: -300 }),

    // 4. 异步 Unlock FIFO：已有 100 apxUSD（成本 $90），又有 500 有本金 apyUSD（成本 $500）+ 500 无本金 apyUSD
    // 先发 unlock_request(-1000 apyUSD)，期间卖出 100 apxUSD @ $100（盈利 +$10，不被未领 unlock 稀释），
    // 再 unlock_claim(+1200 apxUSD) -> 仅 50%（600 apxUSD，成本 $500）入池，再卖出 1200 apxUSD @ $1200 -> 仅配对 600（盈利 +$100，600 未配对）
    baseRow({ txHash: '0xe11', blockNumber: 19, tsMs: NOW_MS - 4 * DAY_MS, protocol: 'aggregator_swap', action: 'swap', usdcDelta: -90, apxDelta: 100 }),
    baseRow({ txHash: '0xe12', blockNumber: 20, tsMs: NOW_MS - 4 * DAY_MS, protocol: 'aggregator_swap', action: 'swap', usdcDelta: -500, apyDelta: 500 }),
    baseRow({ txHash: '0xe13', blockNumber: 21, tsMs: NOW_MS - 4 * DAY_MS, protocol: 'unlock_receipt', action: 'unlock_request', apyDelta: -1000 }),
    baseRow({ txHash: '0xe14', blockNumber: 22, tsMs: NOW_MS - 3 * DAY_MS, protocol: 'aggregator_swap', action: 'swap', usdcDelta: 100, apxDelta: -100 }),
    baseRow({ txHash: '0xe15', blockNumber: 23, tsMs: NOW_MS - 3 * DAY_MS, protocol: 'unlock_receipt', action: 'unlock_claim', apxDelta: 1200 }),
    baseRow({ txHash: '0xe16', blockNumber: 24, tsMs: NOW_MS - 2 * DAY_MS, protocol: 'aggregator_swap', action: 'swap', usdcDelta: 1200, apxDelta: -1200 }),
  ]);

  withDebtEvidence(store, [['0xe8', 'borrow', 10000, 8000], ['0xe9', 'repay', 10045, 8000]]);
  const built = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });
  const apyx = built.report.apyxOnchainArb;

  // 精确核对：
  // - Curve 卖出 +140
  // - UniV4 nft:2 平仓 +50（nft:1 仍有 $980 成本在仓，nft:9999 无本金未计利）
  // - 已有 100 apxUSD 卖出 +10；unlock_claim 仅 50% 有本金（600 apxUSD / $500）卖出 @ 1.00 => +100
  // - A 钱包跨窗口结清利息 $45，B 钱包流水缺少债务事件，费用和净额留空。
  assert.equal(apyx.summary.grossPnlUsd, 300);
  assert.equal(apyx.morphoStatus.closedInterestCostUsd, 45);
  assert.equal(apyx.summary.feesUsd, null);
  assert.equal(apyx.summary.netPnlUsd, null);
  assert.equal(apyx.unmatchedSellCount, 1);
  assert.ok(built.report.warnings.some(w => w.includes('LP 撤出/领费缺少对应建仓本金')));
  assert.ok(built.report.warnings.some(w => w.includes('缺少完整借还事件')));
});

test('R3 回归：作用域过滤、同步中 409 拦截、按作用域保留自动发现缓存、导出防重、drainClose 与 HTTP 路由集成', async t => {
  const dir = makeTmpDir('tp-ext-coord-reg-');
  let nowMs = NOW_MS;
  let assetSourcesShouldThrow = false;
  const releaseFetch: { fn: (() => void) | null } = { fn: null };

  const fetcher: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('hyperliquid')) {
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason ?? new Error('aborted'));
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
        releaseFetch.fn = resolve;
      });
    }
    return jsonResp([]);
  };

  const runtime = openAnalytics({
    dataDir: dir,
    now: () => nowMs,
    externalArbFetcher: fetcher,
    externalArbSpacingMs: 0,
    asset: {
      history: async () => ({ imported: false, dataKind: 'empty', today: '2026-12-20', trend: [] }),
      readExternalArbSources: async () => {
        if (assetSourcesShouldThrow) throw new Error('asset_db_locked');
        return {
          // 仅 EVM 作用域属于自动发现源，hyperliquid/lighter 不属于自动发现源
          evmWallets: [{ label: '资产 EVM\n=evil', address: SYNTH_WALLET_A }],
          hyperliquidAddresses: [],
          lighterAddresses: [],
          binance: null,
        };
      },
    },
  });
  t.after(async () => {
    await runtime.drainClose();
    rmSync(dir, { recursive: true, force: true });
  });

  const coord = runtime.externalArb!;
  const added = coord.addWatchWallet({
    address: SYNTH_WALLET_A,
    label: '全作用域观察钱包',
    scopes: ['evm', 'hyperliquid', 'lighter'],
  });

  // 写入三类缓存（eth + hl + lighter + shared 快照）用于验证作用域过滤、删除边界与导出防重
  const seedStore = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  const wHash = addressHash(SYNTH_WALLET_A);
  seedStore.upsertVenueFills([{
    fillKey: 'hl:fill:scope-test',
    strategy: 'ant-arb',
    venue: 'hyperliquid',
    accountRef: '0x1111…1111',
    walletHash: wHash,
    symbol: 'io:ANTH',
    side: 'sell',
    qty: '1',
    price: '1600',
    realizedPnlUsd: 80,
    feeUsd: 2,
    feeAsset: 'USDC',
    orderId: '1',
    txHash: null,
    sourceKind: 'fill',
    tsMs: NOW_MS - DAY_MS,
    credentialRev: null,
  }]);
  seedStore.upsertAccountSnapshots([
    {
      snapshotKey: `hl:portfolio:${wHash}`,
      strategy: 'shared',
      venue: 'hyperliquid',
      accountRef: '0x1111…1111',
      walletHash: wHash,
      symbol: 'ALL_TIME',
      positionQty: null,
      realizedPnlUsd: 80,
      unrealizedPnlUsd: null,
      note: 'shared snap',
      observedAt: NOW_MS,
    },
    {
      snapshotKey: `lighter:${wHash}:STRC`,
      strategy: 'apyx-onchain-arb',
      venue: 'lighter',
      accountRef: '0x1111…1111',
      walletHash: wHash,
      symbol: 'STRC',
      positionQty: '0',
      realizedPnlUsd: 0,
      unrealizedPnlUsd: 0,
      note: 'lighter snap',
      observedAt: NOW_MS,
    },
  ]);
  seedStore.upsertOnchainTxs([{
    walletHash: wHash,
    txHash: '0xscope_eth_1',
    walletRef: '0x1111…1111',
    blockNumber: 100,
    tsMs: NOW_MS - DAY_MS,
    protocol: 'pendle_v4',
    action: 'pendle_trade',
    methodId: null,
    toAddress: null,
    usdcDelta: -850,
    apxDelta: 1000,
    apyDelta: 0,
    otherTokenFlowsJson: '{}',
    ethGasEth: 0.01,
    ethPriceUsd: 3000,
    gasUsd: 30,
    ccipFlagged: false,
    automatedSource: null,
    txStatus: 1,
  }]);
  seedStore.close();

  // 1. 导出防重：shared 快照只出现一次，且不含重复汇总的 eth_gas 行
  const beforeDisable = await coord.readReport('30d');
  assert.ok(!beforeDisable.report.discoveredSources[0]!.label.includes('\n'), '自动发现标签必须清洗换行');
  const ov = await runtime.views.overview('30d', new AbortController().signal);
  const expCsv = formatAnalyticsExport(ov, 'external-arb', 'csv', { externalArb: beforeDisable.report });
  const allTimeMatches = expCsv.body.match(/ALL_TIME/g) ?? [];
  assert.equal(allTimeMatches.length, 1, 'shared 快照导出不得重复出现两次');
  assert.ok(!expCsv.body.includes(',eth_gas,'), '导出不得重复输出汇总 eth_gas 行导致 Gas 双计');

  // 2. 停用观察钱包立即将仅由该手动钱包覆盖的 hyperliquid 排除出报表（保留自动发现的 evm）
  coord.updateWatchWallet({ id: added.id, enabled: false });
  const afterDisable = await coord.readReport('30d');
  assert.equal(afterDisable.report.antArb.summary.enabled, false);
  assert.equal(afterDisable.report.apyxOnchainArb.onchainProtocols.some(p => p.protocol === 'pendle_v4'), true);
  coord.updateWatchWallet({ id: added.id, enabled: true });

  // 3. 同步进行中拒绝删除、停用或缩减作用域（409 sync_in_progress）
  await coord.triggerSync({ scope: 'ant-arb', lookbackDays: 30 });
  assert.throws(
    () => coord.updateWatchWallet({ id: added.id, enabled: false }),
    (err: unknown) => (err as { status?: number; code?: string })?.status === 409 && (err as { code?: string })?.code === 'sync_in_progress',
  );
  assert.throws(
    () => coord.updateWatchWallet({ id: added.id, scopes: ['evm'] }),
    (err: unknown) => (err as { status?: number; code?: string })?.status === 409 && (err as { code?: string })?.code === 'sync_in_progress',
  );
  await assert.rejects(
    () => coord.deleteWatchWallet({ id: added.id }),
    (err: unknown) => (err as { status?: number; code?: string })?.status === 409 && (err as { code?: string })?.code === 'sync_in_progress',
  );

  // 放行在途同步
  for (let i = 0; i < 20 && coord.isRunning(); i++) {
    releaseFetch.fn?.();
    await new Promise(r => setTimeout(r, 10));
  }
  await coord.waitForIdle?.();

  // 4. 自动发现源读取异常时 deleteWatchWallet 必须 503，绝不误删共享缓存
  assetSourcesShouldThrow = true;
  await assert.rejects(
    () => coord.deleteWatchWallet({ id: added.id }),
    (err: unknown) => (err as { status?: number; code?: string })?.status === 503 && (err as { code?: string })?.code === 'asset_sources_unavailable',
  );
  assetSourcesShouldThrow = false;

  // 5. 按作用域删除：仅保留自动发现源覆盖的 evm 链上记录，级联清理 hyperliquid 与 lighter 专属缓存
  await coord.deleteWatchWallet({ id: added.id });
  const checkStore = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  assert.equal(checkStore.queryOnchainTxsUpTo(NOW_MS).length, 1, '自动发现源覆盖的 evm 链上记录必须保留');
  assert.equal(checkStore.queryVenueFills('ant-arb', null, NOW_MS).length, 0, '未由自动发现源覆盖的 hyperliquid 成交必须清除');
  assert.equal(checkStore.queryAccountSnapshots().length, 0, '未由自动发现源覆盖的快照必须清除');
  checkStore.close();

  // 6. HTTP 路由集成：只读令牌 403、会话可调用 GET/POST /wallets /sync /export
  const routes = runtime.module.http!.routes;
  const findRoute = (method: string, path: string) =>
    routes.find(r => r.method === method && r.path === path)!;
  const makeReq = (access: 'session' | 'read-token', url: string, body?: unknown) => ({
    access,
    url: new URL(`http://127.0.0.1${url}`),
    signal: new AbortController().signal,
    readJson: async () => body,
  });

  const getExt = findRoute('GET', '/api/analytics/external-arb');
  await assert.rejects(
    async () => { await getExt.handle(makeReq('read-token', '/api/analytics/external-arb?range=30d') as never); },
    (err: unknown) => (err as { status?: number })?.status === 403,
  );
  const extResp = await getExt.handle(makeReq('session', '/api/analytics/external-arb?range=30d') as never);
  assert.ok('status' in extResp && extResp.status === 200);
  for (const days of [180, 365]) {
    const range = days + 'd';
    const result = await getExt.handle(makeReq('session', '/api/analytics/external-arb?range=' + range) as never);
    assert.ok('body' in result);
    const body = result.body as { range: string; windowStartMs: number; windowEndMs: number };
    assert.equal(body.range, range);
    assert.equal(body.windowEndMs - body.windowStartMs, days * DAY_MS);
    const csv = await findRoute('GET', '/api/analytics/export').handle(
      makeReq('session', '/api/analytics/export?kind=external-arb&range=' + range) as never);
    assert.ok('headers' in csv && csv.headers?.['content-disposition']?.includes('external-arb-' + range + '.csv'));
  }
  for (const url of ['external-arb?range=1y', 'external-arb?range=365d&range=7d', 'overview?range=365d',
    'export?kind=attribution&range=365d', 'export?kind=external-arb&range=360d']) {
    const path = '/api/analytics/' + url;
    await assert.rejects(async () => findRoute('GET', path.split('?')[0]!).handle(makeReq('session', path) as never),
      (err: unknown) => (err as { status?: number })?.status === 400);
  }

  const postWallet = findRoute('POST', '/api/analytics/external-arb/wallets');
  const createdResp = await postWallet.handle(makeReq('session', '/api/analytics/external-arb/wallets', {
    address: SYNTH_WALLET_B, label: 'HTTP路由测试', scopes: ['hyperliquid'],
  }) as never);
  assert.ok('status' in createdResp && createdResp.status === 201);

  const postSync = findRoute('POST', '/api/analytics/external-arb/sync');
  nowMs += 30_000; // 跳过前一次冷却
  const syncResp = await postSync.handle(makeReq('session', '/api/analytics/external-arb/sync', {
    scope: 'ant-arb', lookbackDays: 30,
  }) as never);
  assert.ok('status' in syncResp && syncResp.status === 202);

  // 7. drainClose 在途停服中止：优雅等待退出，且绝不把被取消的流写为 error
  await runtime.drainClose();
  const afterCloseStore = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    const errStreams = afterCloseStore.listCursors().filter(c => c.status === 'error');
    assert.equal(errStreams.length, 0, '停服中止不得把正常在途同步标为 error');
  } finally {
    afterCloseStore.close();
  }
});

test('R3 二轮回归：Hyperliquid 回填满 25 页不跳过增量（P1-1）、Binance 同步中途拒权联动共享游标（P1-4）与以太坊同页无 logIndex 拆单保真（P2-2）', async t => {
  const dir = makeTmpDir('tp-ext-r2-');
  const storesToClose: ExternalArbStore[] = [];
  const openTempStore = (file: string) => {
    const s = new ExternalArbStore(join(dir, file));
    storesToClose.push(s);
    return s;
  };
  const store = openTempStore(EXTERNAL_ARB_DB_FILE);
  t.after(() => {
    for (const s of storesToClose) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. P1-1: Hyperliquid 回填窗口恰好在第 25 页自然结束，剩余页预算为 0，增量窗口不得被静默跳过且游标不得推进到 runNow
  const wHash = addressHash(SYNTH_WALLET_A);
  const prevCoveredFrom = NOW_MS - 30 * DAY_MS;
  const prevCursorMs = NOW_MS - 2 * DAY_MS;
  const expandedLookback = NOW_MS - 90 * DAY_MS;

  store.upsertCursor({
    streamKey: `hl:fills:${wHash}`,
    strategy: 'shared',
    venue: 'hyperliquid',
    accountRef: 'hl:r2-backfill',
    walletHash: wHash,
    cursorMs: prevCursorMs,
    coveredFromMs: prevCoveredFrom,
    cursorBlock: 0,
    lastAttemptAt: prevCursorMs,
    lastSuccessAt: prevCursorMs,
    cooldownUntil: 0,
    status: 'ok',
    truncated: false,
    recordCount: 1,
    errorSummary: null,
    credentialRev: null,
  });
  store.upsertCursor({
    streamKey: `hl:funding:${wHash}`,
    strategy: 'shared',
    venue: 'hyperliquid',
    accountRef: 'hl:r2-backfill',
    walletHash: wHash,
    cursorMs: prevCursorMs,
    coveredFromMs: prevCoveredFrom,
    cursorBlock: 0,
    lastAttemptAt: prevCursorMs,
    lastSuccessAt: prevCursorMs,
    cooldownUntil: 0,
    status: 'ok',
    truncated: false,
    recordCount: 1,
    errorSummary: null,
    credentialRev: null,
  });

  let fillPages = 0;
  let fundPages = 0;
  const hlFetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type: string; startTime?: number; endTime?: number };
    if (body.type === 'userFillsByTime') {
      fillPages += 1;
      const baseTs = expandedLookback + fillPages * 100_000;
      if (fillPages < 25) {
        // 前 24 页满页（2000 条），时间严格递增
        const rows = Array.from({ length: 2000 }, (_, idx) => ({
          coin: 'io:ANTH',
          px: '100',
          sz: '0.01',
          side: 'B',
          time: baseTs + Math.floor(idx / 50),
          closedPnl: '0',
          fee: '0',
          tid: fillPages * 10_000 + idx,
        }));
        return jsonResp(rows);
      }
      // 第 25 页未满（1 条），回填自然结束，但 25 页预算已耗尽，增量窗口尚未开始
      return jsonResp([
        { coin: 'io:ANTH', px: '100', sz: '0.01', side: 'B', time: baseTs + 1000, closedPnl: '0', fee: '0', tid: 999_001 },
      ]);
    }
    if (body.type === 'userFunding') {
      fundPages += 1;
      const baseTs = expandedLookback + fundPages * 100_000;
      if (fundPages < 25) {
        const rows = Array.from({ length: 500 }, (_, idx) => ({
          time: baseTs + idx,
          delta: { coin: 'io:ANTH', usdc: '0.01', type: 'funding' },
        }));
        return jsonResp(rows);
      }
      return jsonResp([
        { time: baseTs + 1000, delta: { coin: 'io:ANTH', usdc: '0.01', type: 'funding' } },
      ]);
    }
    if (body.type === 'userTwapSliceFills') return jsonResp([]);
    if (body.type === 'portfolio') return jsonResp([]);
    throw new Error(`unexpected HL request: ${body.type}`);
  };

  await syncHyperliquidAddress({
    store,
    address: SYNTH_WALLET_A,
    lookbackStartMs: expandedLookback,
    now: () => NOW_MS,
    fetcher: hlFetcher,
    spacingMs: 0,
  });

  assert.equal(fillPages, 25, 'fills 回填恰好消耗 25 页后应立即停止');
  assert.equal(fundPages, 25, 'funding 回填恰好消耗 25 页后应立即停止');
  const fillsCur = store.getCursor(`hl:fills:${wHash}`);
  assert.ok(fillsCur);
  assert.equal(fillsCur.truncated, true, '增量窗口因页预算耗尽被跳过时必须标 truncated=true');
  assert.equal(fillsCur.status, 'partial', '增量窗口未执行时不得标 status=ok');
  assert.equal(fillsCur.cursorMs, prevCursorMs, '增量窗口未执行时 cursorMs 不得推进到 runNow');
  assert.equal(fillsCur.coveredFromMs, expandedLookback, '已完成的回填边界应持久化以避免重复回填');

  const fundCur = store.getCursor(`hl:funding:${wHash}`);
  assert.ok(fundCur);
  assert.equal(fundCur.truncated, true, 'funding 增量窗口被跳过时必须标 truncated=true');
  assert.equal(fundCur.status, 'partial', 'funding 增量窗口未执行时不得标 status=ok');
  assert.equal(fundCur.cursorMs, prevCursorMs, 'funding cursorMs 不得推进到 runNow');
  assert.equal(fundCur.coveredFromMs, expandedLookback);

  // 2. P1-4: Binance 前置权限检查通过，但同步中途 userTrades 触发 PositionsPermissionError -> 必须同步更新共享主游标 bn:permissions:asset
  const bnStore = openTempStore('bn-mid-deny.sqlite');

  // 写入一条 HL xyz:STRC 正常成交，确认 apyx-onchain-arb 在共享 Binance 权限被拒时会降级为 partial
  bnStore.upsertVenueFills([{
    fillKey: 'hl:fill:strc-r2-1',
    strategy: 'apyx-onchain-arb',
    venue: 'hyperliquid',
    accountRef: 'hl:r2',
    walletHash: wHash,
    symbol: 'xyz:STRC',
    side: 'sell',
    qty: '10',
    price: '90',
    realizedPnlUsd: 50,
    feeUsd: 1,
    feeAsset: 'USDC',
    orderId: 'o-strc-1',
    txHash: null,
    sourceKind: 'fill',
    tsMs: NOW_MS - DAY_MS,
    credentialRev: null,
  }]);

  let denyEvents = 0;
  let permCalls = 0;
  const bnMidDenyFetcher: typeof fetch = async (input) => {
    const u = new URL(String(input));
    const dateHeader = new Date(NOW_MS).toUTCString();
    if (u.pathname === '/sapi/v1/account/apiRestrictions') {
      permCalls += 1;
      // 第 1 次前置检查通过（纯只读）；第 2 次（userTrades 401 复核）检测到权限已被改为可交易，触发 PositionsPermissionError
      return new Response(JSON.stringify({
        enableReading: true,
        enableWithdrawals: false,
        enableInternalTransfer: false,
        enableMargin: false,
        enableFutures: permCalls > 1,
        permitsUniversalTransfer: false,
        enableVanillaOptions: false,
        enableSpotAndMarginTrading: false,
      }), { status: 200, headers: { 'content-type': 'application/json', date: dateHeader } });
    }
    if (u.pathname.includes('userTrades')) {
      return new Response(JSON.stringify({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action' }), {
        status: 401,
        headers: { 'content-type': 'application/json', date: dateHeader },
      });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json', date: dateHeader } });
  };

  await syncBinanceExternalArb({
    store: bnStore,
    credential: { apiKey: 'synth-key', apiSecret: 'synth-secret' },
    credentialRev: 'rev-mid-deny',
    strategies: new Set(['ant-arb', 'apyx-onchain-arb']),
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher: bnMidDenyFetcher,
    spacingMs: 0,
    onPermissionDenied: () => { denyEvents += 1; },
  });

  assert.equal(denyEvents, 1, 'userTrades 中途权限拒绝必须回调 onPermissionDenied');
  const permCur = bnStore.getCursor('bn:permissions:asset');
  assert.ok(permCur, '必须保留共享权限主游标 bn:permissions:asset');
  assert.equal(permCur.strategy, 'shared');
  assert.equal(permCur.status, 'permission_denied', 'userTrades 中途拒权必须同步把共享权限主游标标为 permission_denied');

  const midDenyReport = buildExternalArbReport({
    store: bnStore,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });
  assert.equal(midDenyReport.apyxOnchainRow.dataQuality, 'partial', '共享 Binance 拒权必须将 apyx-onchain-arb 降级为 partial');
  assert.ok(
    midDenyReport.report.warnings.some(w => w.includes('Binance') && w.includes('L209')),
    '全局告警中必须透出 Binance 只读权限未通过（L209）提示',
  );
  assert.ok(
    midDenyReport.apyxOnchainRow.notes.some(n => n.includes('Binance') && n.includes('权限')),
    'apyx-onchain-arb 归因行说明中必须透出 Binance 只读权限受阻提示',
  );

  // 同理验证 income（资金费率）中途拒权也会同步更新共享主游标 bn:permissions:asset
  const bnIncStore = openTempStore('bn-income-deny.sqlite');
  let incPermCalls = 0;
  let incDenyEvents = 0;
  const bnIncomeDenyFetcher: typeof fetch = async (input) => {
    const u = new URL(String(input));
    const dateHeader = new Date(NOW_MS).toUTCString();
    if (u.pathname === '/sapi/v1/account/apiRestrictions') {
      incPermCalls += 1;
      return new Response(JSON.stringify({
        enableReading: true,
        enableWithdrawals: false,
        enableInternalTransfer: false,
        enableMargin: false,
        enableFutures: incPermCalls > 1,
        permitsUniversalTransfer: false,
        enableVanillaOptions: false,
        enableSpotAndMarginTrading: false,
      }), { status: 200, headers: { 'content-type': 'application/json', date: dateHeader } });
    }
    if (u.pathname.includes('income')) {
      return new Response(JSON.stringify({ code: -2015, msg: 'Invalid API-key, IP, or permissions for action' }), {
        status: 401,
        headers: { 'content-type': 'application/json', date: dateHeader },
      });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json', date: dateHeader } });
  };
  await syncBinanceExternalArb({
    store: bnIncStore,
    credential: { apiKey: 'synth-key', apiSecret: 'synth-secret' },
    credentialRev: 'rev-inc-deny',
    strategies: new Set(['ant-arb', 'apyx-onchain-arb']),
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher: bnIncomeDenyFetcher,
    spacingMs: 0,
    onPermissionDenied: () => { incDenyEvents += 1; },
  });
  assert.equal(incDenyEvents, 1, 'income 中途权限拒绝必须回调 onPermissionDenied');
  const incPermCur = bnIncStore.getCursor('bn:permissions:asset');
  assert.ok(incPermCur && incPermCur.strategy === 'shared' && incPermCur.status === 'permission_denied', 'income 中途拒权也必须同步更新共享权限主游标');

  // 3. P2-2: 以太坊同一交易同页内两条完全相同且缺少 logIndex 的 ERC-20 拆单转账必须全部保留，同时跨页边界块重复行按多重集频次准确去重
  const ethStore = openTempStore('eth-multiset.sqlite');
  const txSplitHash = '0x' + 'aa'.repeat(32);
  const txBoundaryHash = '0x' + 'bb'.repeat(32);
  const cowSettlement = '0x9008d19f58aabd9ed0d60971565aa8510560ab41';
  const fillerOther = '0x9999999999999999999999999999999999999999';
  const tsSec = String(Math.floor((NOW_MS - 5 * DAY_MS) / 1000));

  const splitRow = {
    blockNumber: '20000100',
    timeStamp: tsSec,
    hash: txSplitHash,
    from: cowSettlement,
    to: SYNTH_WALLET_A,
    contractAddress: ETH_ARB_CONTRACTS.apxUsd,
    tokenSymbol: 'apxUSD',
    tokenDecimal: '18',
    value: wei(100, 18),
    // 刻意不提供 logIndex，验证同页同额拆单不被误去重
  };
  const splitPayUsdc = {
    blockNumber: '20000100',
    timeStamp: tsSec,
    hash: txSplitHash,
    from: SYNTH_WALLET_A,
    to: cowSettlement,
    contractAddress: ETH_ARB_CONTRACTS.usdc,
    tokenSymbol: 'USDC',
    tokenDecimal: '6',
    value: wei(180, 6),
  };
  const boundaryRow = {
    blockNumber: '20000500',
    timeStamp: tsSec,
    hash: txBoundaryHash,
    from: cowSettlement,
    to: SYNTH_WALLET_A,
    contractAddress: ETH_ARB_CONTRACTS.apxUsd,
    tokenSymbol: 'apxUSD',
    tokenDecimal: '18',
    value: wei(50, 18),
  };
  const boundaryPayUsdc = {
    blockNumber: '20000500',
    timeStamp: tsSec,
    hash: txBoundaryHash,
    from: SYNTH_WALLET_A,
    to: cowSettlement,
    contractAddress: ETH_ARB_CONTRACTS.usdc,
    tokenSymbol: 'USDC',
    tokenDecimal: '6',
    value: wei(135, 6),
  };

  let tokenTxCalls = 0;
  const ethFetcher: typeof fetch = async (input) => {
    const u = new URL(String(input));
    const action = u.searchParams.get('action');
    const sb = Number(u.searchParams.get('startblock') ?? '0');
    if (action === 'tokentx') {
      tokenTxCalls += 1;
      if (sb === 0) {
        // 第 1 页满 1000 条：含 2 条完全相同的拆单（无 logIndex）+ 995 条无关块填充 + 边界块 20000500 的 2 条同额转账与 1 条 USDC
        const page0: unknown[] = [splitRow, { ...splitRow }, splitPayUsdc];
        for (let i = 0; i < 994; i++) {
          page0.push({
            blockNumber: String(20000101 + Math.floor(i / 4)),
            timeStamp: tsSec,
            hash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
            from: fillerOther,
            to: SYNTH_WALLET_A,
            contractAddress: '0x000000000000000000000000000000000000dead',
            tokenSymbol: 'DUST',
            tokenDecimal: '18',
            value: '1',
          });
        }
        page0.push(boundaryRow, { ...boundaryRow }, boundaryPayUsdc);
        assert.equal(page0.length, 1000);
        return jsonResp({ status: '1', message: 'OK', result: page0 });
      }
      // 第 2 页从边界块 20000500 开始：重放前页边界块全部 3 条 + 同块新增的第 3 条相同转账（50 apxUSD）
      assert.equal(sb, 20000500);
      return jsonResp({
        status: '1',
        message: 'OK',
        result: [
          { ...boundaryRow },
          { ...boundaryRow },
          { ...boundaryPayUsdc },
          { ...boundaryRow }, // 新增第 3 条同额拆单
        ],
      });
    }
    if (action === 'txlist') {
      return jsonResp({
        status: '1',
        message: 'OK',
        result: [
          { blockNumber: '20000100', timeStamp: tsSec, hash: txSplitHash, from: SYNTH_WALLET_A, to: cowSettlement, gasUsed: '100000', gasPrice: '1000000000', isError: '0' },
          { blockNumber: '20000500', timeStamp: tsSec, hash: txBoundaryHash, from: SYNTH_WALLET_A, to: cowSettlement, gasUsed: '100000', gasPrice: '1000000000', isError: '0' },
        ],
      });
    }
    return jsonResp({ status: '0', message: 'No transactions found', result: [] });
  };

  await syncEthereumAddress({
    store: ethStore,
    address: SYNTH_WALLET_A,
    dedupKeys: EMPTY_DEDUP,
    getEthPriceUsd: () => 2500,
    now: () => NOW_MS,
    fetcher: ethFetcher,
    spacingMs: 0,
  });

  assert.equal(tokenTxCalls, 2, 'tokentx 应翻到第 2 页并结束');
  const ethTxs = ethStore.queryOnchainTxsUpTo(NOW_MS);
  const splitTx = ethTxs.find(tx => tx.txHash === txSplitHash);
  const boundaryTx = ethTxs.find(tx => tx.txHash === txBoundaryHash);
  assert.ok(splitTx && boundaryTx);
  assert.ok(
    Math.abs(splitTx.apxDelta - 200) < 1e-6,
    `同页 2 条无 logIndex 的 100 apxUSD 拆单应合计 200，实际 ${splitTx.apxDelta}`,
  );
  assert.ok(
    Math.abs(boundaryTx.apxDelta - 150) < 1e-6,
    `跨页边界块前 2 条重放应去重、新增第 3 条应保留（合计 150），实际 ${boundaryTx.apxDelta}`,
  );
  assert.ok(
    Math.abs(boundaryTx.usdcDelta - (-135)) < 1e-6,
    `边界块 USDC 重放应去重（净值 -135），实际 ${boundaryTx.usdcDelta}`,
  );
});

test('R3 二轮回归：真实 AssetStore 错误传播与凭据轮换保护（P1-2/P1-3）、删除观察地址跨 await 竞态 409（P2-1）', async t => {
  const root = makeTmpDir('tp-ext-asset-r2-');
  const from = join(root, 'ledger.sqlite');
  const dataDir = join(root, 'data');
  const assetFile = join(dataDir, ASSET_DB_FILE);
  let clock = NOW_MS;

  // 1. P1-2: 未导入 AssetStore 正常返回空对象，不抛错
  const emptyAsset = createAssetStore(assetFile, { now: () => clock });
  assert.ok(emptyAsset.readExternalArbSources, 'createAssetStore 应暴露 readExternalArbSources');
  const emptySources = await emptyAsset.readExternalArbSources();
  assert.deepEqual(emptySources, { evmWallets: [], hyperliquidAddresses: [], lighterAddresses: [], binance: null });
  emptyAsset.close();

  // 导入账本并写入主密钥，使用真实 createAssetStore 绑定 Binance 凭据 R1
  writeWorkbenchLedger(from, { now: clock });
  importLedger({ from, owner: OWNER, dataDir, now: () => clock });
  // 工作台导入替身的 Aster 账号标识不是本地持仓接口支持的格式。
  const fixture = new DatabaseSync(assetFile);
  try { fixture.prepare("UPDATE settings SET value = '[]' WHERE key = 'aster-accounts'").run(); }
  finally { fixture.close(); }
  const keyPath = join(dataDir, CREDENTIAL_KEY_FILE);
  const validKeyHex = '1'.repeat(64);
  writeFileSync(keyPath, validKeyHex, { flag: 'wx', mode: 0o600 });

  const assetStore = createAssetStore(assetFile, {
    now: () => clock,
    fetch: async () => { throw new Error('no network in asset store test'); },
    sources: {
      syncBinance: async () => ({ total: 0, details: [], updatedAt: new Date(clock).toISOString() }),
      quotes: async () => ({ VIRTUAL: { at: new Date(clock).toISOString(), price: 1, source: 'fixture' } }),
      yuanQuote: async () => ({ rate: 7, status: { source: 'Frankfurter', fetchedAt: new Date(clock).toISOString(), rateDate: null, error: null } }),
    },
    positions: { cycle: null, permission: async () => {},
      read: async (_, scope) => scope === 'pm-um' ? [position('STRCUSDT', 'short', '3', 'STRC')] : [] },
  });
  const readAssetSourcesReal = () => assetStore.readExternalArbSources!();

  const extDir = makeTmpDir('tp-ext-asset-db-');
  const extDbPath = join(extDir, EXTERNAL_ARB_DB_FILE);
  const seedStore = new ExternalArbStore(extDbPath);
  seedStore.upsertVenueFills([{
    fillKey: 'bn:um:ANTUSDT:keep-on-err',
    strategy: 'ant-arb',
    venue: 'binance',
    accountRef: 'asset:binance(um)',
    walletHash: null,
    symbol: 'ANTUSDT',
    side: 'sell',
    qty: '1',
    price: '1600',
    realizedPnlUsd: 80,
    feeUsd: 0.5,
    feeAsset: 'USDT',
    orderId: 'bn-keep-1',
    txHash: null,
    sourceKind: 'fill',
    tsMs: NOW_MS - DAY_MS,
    credentialRev: 'existing-rev',
  }]);
  seedStore.close();

  const coord = createExternalArbCoordinator({
    dataDir: extDir,
    readAssetSources: readAssetSourcesReal,
    readAutomatedDedupKeys: () => EMPTY_DEDUP,
    now: () => clock,
    fetcher: async () => jsonResp([]),
    spacingMs: 0,
  });

  t.after(async () => {
    await coord.drainClose();
    assetStore.close();
    rmSync(extDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  await assetStore.connect({ exchange: 'binance', apiKey: 'synth-bn-k1', apiSecret: 'synth-bn-s1' });
  const srcR1 = await readAssetSourcesReal();
  assert.ok(srcR1.binance, '绑定 Binance R1 后应能读取只读凭据');
  const sampleR1 = srcR1.binance.readStrcZeroSnapshots!;
  assert.deepEqual(sampleR1(), [], '资产侧尚未核准权限和完成采样时无零仓证据');
  await assetStore.positions({ exchange: 'binance', wait: true });
  assert.deepEqual(sampleR1(), [{ revision: srcR1.binance.revision, scope: 'um', startedAt: clock, completedAt: clock }],
    '只提取已核实的完整空仓样本，不得借用 PM-UM 的仓位或输出持仓明细');
  const sampleDb = new DatabaseSync(assetFile);
  try {
    sampleDb.prepare("UPDATE asset_position_snapshots SET data = '[{}]' WHERE account = 'binance' AND scope = 'um'").run();
    assert.deepEqual(sampleR1(), [], '损坏的账户样本不能证明零仓');
  } finally { sampleDb.close(); }
  const wRow = coord.addWatchWallet({ address: SYNTH_WALLET_A, label: '故障测试', scopes: ['evm'] });

  // 2. P1-2: 密钥文件缺失/无法解密时 readExternalArbSources 必须抛错，deleteWatchWallet 返回 503 且同步不误清既有 Binance 缓存
  unlinkSync(keyPath);
  await assert.rejects(() => readAssetSourcesReal(), '密钥文件缺失时 readExternalArbSources 必须抛错');
  await assert.rejects(
    () => coord.deleteWatchWallet({ id: wRow.id }),
    (err: unknown) => (err as { status?: number; code?: string })?.status === 503 && (err as { code?: string })?.code === 'asset_sources_unavailable',
  );

  // 触发同步：资产源读取抛错时，不得误判为“Binance 已解绑”而清空已有缓存
  await coord.triggerSync({ scope: 'ant-arb', lookbackDays: 30 });
  await coord.waitForIdle?.();
  const checkAfterErr = new ExternalArbStore(extDbPath);
  try {
    assert.equal(checkAfterErr.queryVenueFills('ant-arb', null, NOW_MS).length, 1, '资产源异常时绝不可误删已有 Binance 缓存');
  } finally {
    checkAfterErr.close();
  }

  // 2b. P2-1 (三轮补充): 仅绑定 EVM 钱包且未绑定任何交易所时，若密钥缺失导致 EVM 地址无法解封，readExternalArbSources 同样必须抛错（fail-closed）
  const evmOnlyRoot = makeTmpDir('tp-ext-evm-only-');
  const evmOnlyFrom = join(evmOnlyRoot, 'ledger.sqlite');
  const evmOnlyDataDir = join(evmOnlyRoot, 'data');
  const evmOnlyFile = join(evmOnlyDataDir, ASSET_DB_FILE);
  writeWorkbenchLedger(evmOnlyFrom, { now: clock });
  importLedger({ from: evmOnlyFrom, owner: OWNER, dataDir: evmOnlyDataDir, now: () => clock });
  const evmOnlyDb = new DatabaseSync(evmOnlyFile);
  evmOnlyDb.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run(
    'evm-wallets',
    JSON.stringify({ version: 1, wallets: [{ id: '11111111-1111-4111-8111-111111111111', name: '主钱包', label: '主钱包', addedAt: new Date(clock).toISOString() }] }),
  );
  evmOnlyDb.close();
  const evmOnlyAsset = createAssetStore(evmOnlyFile, { now: () => clock });
  try {
    await assert.rejects(
      () => evmOnlyAsset.readExternalArbSources!(),
      /无法解密/,
      '仅含不可读 EVM 钱包时 readExternalArbSources 必须 fail-closed 抛错',
    );
  } finally {
    evmOnlyAsset.close();
    rmSync(evmOnlyRoot, { recursive: true, force: true });
  }

  // 3. P1-3: 恢复密钥文件并轮换到 R2 后，旧 R1 闭包调用 deniedAt/deny 绝不得污染 R2 的 historyGeneration 或重置 deniedAt
  writeFileSync(keyPath, validKeyHex, { mode: 0o600 });
  await assetStore.connect({ exchange: 'binance', apiKey: 'synth-bn-k2', apiSecret: 'synth-bn-s2' });
  const srcR2 = await readAssetSourcesReal();
  assert.ok(srcR2.binance && srcR2.binance.revision !== srcR1.binance.revision, '轮换后 R2 修订号必须不同于 R1');
  await assetStore.positions({ exchange: 'binance', wait: true });
  assert.deepEqual(sampleR1(), [], '旧句柄不能使用新账户样本');
  assert.equal(srcR2.binance.readStrcZeroSnapshots!()[0]?.revision, srcR2.binance.revision);

  clock += 60_000;
  const r2DeniedTs = clock;
  srcR2.binance.deny?.(new PositionsPermissionError('r2 permission denied'));
  assert.equal(srcR2.binance.deniedAt?.(), r2DeniedTs, 'R2 拒权后 deniedAt 应记录当前时间');
  assert.deepEqual(srcR2.binance.readStrcZeroSnapshots!(), [], '拒权后同一修订下的样本也作废');

  // 旧 R1 句柄尝试探测与拒权
  assert.equal(srcR1.binance.deniedAt?.(), Number.MAX_SAFE_INTEGER, '过期的 R1 句柄 deniedAt 应返回 MAX_SAFE_INTEGER');
  clock += 10_000;
  srcR1.binance.deny?.(new PositionsPermissionError('stale r1 denied'));
  assert.equal(srcR2.binance.deniedAt?.(), r2DeniedTs, '旧 R1 deny() 绝不可覆写 R2 的 historyGeneration 或清零 R2 deniedAt');

  // 4. P2-1: deleteWatchWallet 在 await readAssetSourcesStrict() 期间并发启动 sync，恢复后必须以 409 拒绝且保留观察地址
  const raceDir = makeTmpDir('tp-ext-race-r2-');
  let holdDeleteRead = false;
  const deleteGate: { release: (() => void) | null } = { release: null };
  let deleteReadEntered: (() => void) | null = null;
  const deleteReadEnteredP = new Promise<void>(r => { deleteReadEntered = r; });

  const syncGate: { release: (() => void) | null } = { release: null };
  let syncFetchEntered: (() => void) | null = null;
  const syncFetchEnteredP = new Promise<void>(r => { syncFetchEntered = r; });

  const raceCoord = createExternalArbCoordinator({
    dataDir: raceDir,
    readAssetSources: async () => {
      if (holdDeleteRead) {
        holdDeleteRead = false;
        deleteReadEntered?.();
        await new Promise<void>(r => { deleteGate.release = r; });
      }
      return { evmWallets: [], hyperliquidAddresses: [], lighterAddresses: [], binance: null };
    },
    readAutomatedDedupKeys: () => EMPTY_DEDUP,
    now: () => clock,
    fetcher: async () => {
      syncFetchEntered?.();
      await new Promise<void>(r => { syncGate.release = r; });
      return jsonResp([]);
    },
    spacingMs: 0,
  });

  try {
    const raceWallet = raceCoord.addWatchWallet({ address: SYNTH_WALLET_B, label: '竞态观察地址', scopes: ['hyperliquid'] });
    holdDeleteRead = true;
    const delPromise = raceCoord.deleteWatchWallet({ id: raceWallet.id });
    await deleteReadEnteredP;

    // 趁 deleteWatchWallet 停在 await readAssetSourcesStrict()，并发启动同步任务
    const syncStarted = await raceCoord.triggerSync({ scope: 'ant-arb', lookbackDays: 30 });
    assert.equal(syncStarted.started, true);
    await syncFetchEnteredP;

    // 放行 deleteWatchWallet 的 readAssetSourcesStrict()，跨 await 复检必须返回 409 sync_in_progress
    deleteGate.release?.();
    await assert.rejects(
      () => delPromise,
      (err: unknown) => (err as { status?: number; code?: string })?.status === 409 && (err as { code?: string })?.code === 'sync_in_progress',
    );
    const raceReport = await raceCoord.readReport('30d');
    assert.equal(raceReport.report.watchWallets.length, 1, '被 409 拦截的观察地址不得被删除');
  } finally {
    for (let i = 0; i < 10 && raceCoord.isRunning(); i++) {
      syncGate.release?.();
      await new Promise(r => setTimeout(r, 10));
    }
    await raceCoord.drainClose();
    rmSync(raceDir, { recursive: true, force: true });
  }
});

test('#270 STRC 资金费以发生时的账户持仓判定，跨窗口、部分平仓及换钥不串账', t => {
  const dir = makeTmpDir(), store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = { strategy: 'apyx-onchain-arb', venue: 'binance', symbol: 'STRCUSDT', accountRef: 'asset:binance(um)',
    credentialRev: 'rev1', walletHash: null, strcVerified: true, positionSide: 'BOTH' } as const;
  const fill = (orderId: string, days: number, side: 'buy' | 'sell', qty: string) => ({
    ...base, orderId, tsMs: NOW_MS - days * DAY_MS, fillKey: orderId, qty, side, price: '100', realizedPnlUsd: 0,
    feeUsd: 0, feeAsset: 'USDT', txHash: null, sourceKind: 'fill' as const,
  });
  const funding = { ...base, tsMs: NOW_MS - DAY_MS, fundingKey: 'funding', asset: 'USDT', amountUsd: 7 };
  const report = (range: '7d' | '30d' | '90d', missingOrderEvidence = false) => buildExternalArbReport({
    store, storeError: null, range, nowMs: NOW_MS, inProgress: false, lastRunAt: NOW_MS, globalCooldownUntil: 0,
    discoveredSources: [], activeBinanceRev: 'rev1',
    dedupKeys: { ...EMPTY_DEDUP, missingOrderEvidence, binanceOrderIds: new Set(['auto', 'partial', 'close']) },
  }).report.apyxOnchainArb;
  store.upsertVenueFills([fill('auto', 45, 'sell', '10'), fill('partial', 8, 'buy', '4'),
    { ...fill('other', 5, 'sell', '5'), credentialRev: 'rev0' }]);
  store.upsertVenueFunding([funding]);
  const stream = { ...base, streamKey: 'bn:um:trades:STRCUSDT', cursorMs: NOW_MS, coveredFromMs: NOW_MS - 80 * DAY_MS,
    cursorBlock: 0, lastAttemptAt: NOW_MS, lastSuccessAt: NOW_MS, cooldownUntil: 0, status: 'ok' as const,
    truncated: false, recordCount: 4, errorSummary: null };
  store.upsertCursor(stream);
  store.upsertCursor({ ...stream, streamKey: 'bn:um:funding:STRCUSDT', coveredFromMs: NOW_MS - 100 * DAY_MS });
  store.saveStrcZeroAnchor({ revision: 'rev1', scope: 'um', startedAt: NOW_MS - 60 * DAY_MS,
    completedAt: NOW_MS - 60 * DAY_MS + 200 });
  const sameTime = { ...funding, fundingKey: 'simultaneous', tsMs: NOW_MS - 45 * DAY_MS };
  store.upsertVenueFunding([sameTime]);
  const simultaneous = report('90d').hedgeVenues[0]!;
  assert.equal(simultaneous.fundingCount, null);
  assert.match(simultaneous.note ?? '', /待核/);
  store.upsertVenueFunding([{ ...sameTime, credentialRev: 'rev0', strcVerified: false }]);
  for (const range of ['7d', '30d', '90d'] as const) {
    assert.equal(report(range).summary.enabled, false);
    assert.match(report(range).hedgeVenues[0]?.note ?? '', /跳过 1 笔资金费/);
  }
  store.upsertVenueFills([fill('manual', 4, 'sell', '5')]);
  assert.equal(report('7d').summary.netPnlUsd, null);
  assert.match(report('7d').hedgeVenues[0]?.note ?? '', /待核/);
  store.upsertVenueFills([fill('close', 2, 'buy', '6')]);
  assert.equal(report('7d').summary.netPnlUsd, 7);
  const missing = report('30d', true);
  assert.equal(missing.summary.netPnlUsd, null);
  assert.equal(missing.hedgeVenues[0]!.excludedAutomatedFillCount, 2);
  assert.equal(missing.hedgeVenues[0]!.regularFillCount, null);
  assert.equal(missing.hedgeVenues[0]!.grossPnlUsd, null);
  assert.equal(missing.hedgeVenues[0]!.feesUsd, null);
  assert.equal(missing.hedgeVenues[0]!.fundingUsd, null);
  assert.match(missing.hedgeVenues[0]!.note ?? '', /待核/);
  assert.ok(missing.summary.notes.some(note => note.includes('待核')));
  store.upsertCursor({ ...stream, truncated: true });
  assert.equal(report('7d').summary.netPnlUsd, null);
  store.upsertCursor(stream);
  store.upsertVenueFunding([{ ...funding, accountRef: 'asset:binance(pm-um)', fundingKey: 'missing' }]);
  assert.equal(report('90d').summary.netPnlUsd, null);
});

for (const newer of ['auto', 'manual'] as const) {
  test(`#270 采集左界后仅有${newer === 'auto' ? '自动' : '手动'}部分平仓，扩窗、补锚与混合持仓均须核实`, t => {
    const store = new ExternalArbStore(':memory:');
    t.after(() => store.close());
    const base = { strategy: 'apyx-onchain-arb', venue: 'binance', symbol: 'STRCUSDT', accountRef: 'asset:binance(um)',
      credentialRev: 'active', walletHash: null, strcVerified: true, positionSide: 'BOTH' } as const;
    const fill = (id: string, days: number, side: 'buy' | 'sell', qty: string) => ({
      ...base, orderId: id, tsMs: NOW_MS - days * DAY_MS, fillKey: id, qty, side, price: '100', realizedPnlUsd: 0,
      feeUsd: 0, feeAsset: 'USDT', txHash: null, sourceKind: 'fill' as const,
    });
    const opening = fill('new', 5, 'sell', '3');
    const funding = { ...base, tsMs: NOW_MS - DAY_MS, fundingKey: 'fund', asset: 'USDT', amountUsd: 4 };
    const stream = { ...base, streamKey: 'bn:um:trades:STRCUSDT', cursorMs: NOW_MS, coveredFromMs: NOW_MS - 30 * DAY_MS,
      cursorBlock: 0, lastAttemptAt: NOW_MS, lastSuccessAt: NOW_MS, cooldownUntil: 0, status: 'ok' as const,
      truncated: false, recordCount: 2, errorSummary: null };
    const report = (range: '7d' | '30d' | '90d' | '365d') => buildExternalArbReport({
      store, storeError: null, range, nowMs: NOW_MS, inProgress: false, lastRunAt: NOW_MS, globalCooldownUntil: 0,
      discoveredSources: [], activeBinanceRev: 'active',
      dedupKeys: { ...EMPTY_DEDUP, binanceOrderIds: new Set(newer === 'auto' ? ['new', 'partial'] : ['prior', 'exit']) },
    }).report.apyxOnchainArb;
    const pending = () => {
      for (const range of ['7d', '30d', '90d', '365d'] as const) {
        const result = report(range);
        assert.equal(result.summary.netPnlUsd, null);
        assert.equal(result.summary.fundingUsd, null);
        assert.equal(result.hedgeVenues[0]!.fundingCount, null);
        assert.match(result.hedgeVenues[0]!.note ?? '', /待核/);
        assert.doesNotMatch(result.hedgeVenues[0]!.note ?? '', /跳过/);
      }
    };
    store.upsertVenueFunding([funding]);
    store.upsertVenueFills([opening]);
    store.upsertCursor(stream);
    store.upsertCursor({ ...stream, streamKey: 'bn:um:funding:STRCUSDT', coveredFromMs: NOW_MS - 365 * DAY_MS });
    pending(); // 仅见后来的单一来源，另一来源的期初余额未知。
    store.upsertVenueFills([fill('partial', 4, 'buy', '1')]);
    const sample = { scope: 'um' as const, revision: 'active', startedAt: NOW_MS - 100 * DAY_MS,
      completedAt: NOW_MS - 100 * DAY_MS + 200 };
    const recent = { ...sample, startedAt: NOW_MS - 6 * DAY_MS, completedAt: NOW_MS - 6 * DAY_MS + 100 };
    for (const invalid of [
      { ...recent, revision: 'previous' }, { ...recent, scope: 'pm-um' as const },
      { ...recent, completedAt: opening.tsMs }, { ...recent, startedAt: opening.tsMs, completedAt: opening.tsMs + 1 },
      { ...recent, startedAt: funding.tsMs, completedAt: funding.tsMs + 1 },
    ]) store.saveStrcZeroAnchor(invalid);
    pending();
    const expanded = { ...stream, coveredFromMs: NOW_MS - 180 * DAY_MS };
    store.upsertCursor(expanded);
    pending(); // 扩窗完成不能替代真零仓。
    store.upsertCursor(stream);
    store.saveStrcZeroAnchor(sample);
    pending(); // 有锚但到采集左界之间仍有缺口。
    store.upsertVenueFills([fill('prior', 60, 'sell', '2')]);
    store.upsertCursor(expanded);
    pending(); // 两种来源都还在，不能归给任何一方。
    store.upsertVenueFills([fill('exit', 50, 'buy', '2')]);
    for (const range of ['7d', '30d', '90d', '365d'] as const) {
      const leg = report(range).hedgeVenues[0]!;
      if (newer === 'auto') assert.match(leg.note ?? '', /跳过 1 笔资金费/);
      else assert.equal(leg.fundingUsd, 4);
    }
    for (const change of [{ status: 'partial' as const }, { lastSuccessAt: null }, { coveredFromMs: 0 },
      { cursorMs: funding.tsMs - 1 }, { credentialRev: 'old' }, { accountRef: 'asset:binance(pm-um)' }]) {
      store.upsertCursor({ ...expanded, ...change });
      pending();
    }
    store.upsertCursor(expanded);
    store.upsertVenueFills([fill('late', 100, 'sell', '1')]);
    pending(); // 迟到成交命中采样起点，先前样本自动失效。
    store.saveStrcZeroAnchor(recent);
    assert.equal(report('7d').hedgeVenues[0]!.fundingCount, newer === 'auto' ? 0 : 1);
  });
}

const strcOpening = { id: 1, orderId: 1, symbol: 'STRCUSDT', side: 'SELL', positionSide: 'SHORT', qty: '3',
  price: '90', realizedPnl: '0', commission: '1', commissionAsset: 'USDT', time: NOW_MS - 3 * DAY_MS };
const strcCharge = { tranId: 2, symbol: 'STRCUSDT', incomeType: 'FUNDING_FEE', income: '8', asset: 'USDT', time: NOW_MS - DAY_MS };
const strcStart = NOW_MS - 8 * DAY_MS;
const strcTradeKey = 'bn:um:trades:STRCUSDT', strcFundingKey = 'bn:um:funding:STRCUSDT';

function strcFixture(store: ExternalArbStore, revision = 'current',
  page?: (trades: boolean, from: number, through: number) => unknown[] | undefined) {
  const calls: number[] = [];
  const report = (...automated: string[]) => buildExternalArbReport({
    store, storeError: null, range: '7d', nowMs: NOW_MS, inProgress: false, lastRunAt: NOW_MS, globalCooldownUntil: 0,
    discoveredSources: [], activeBinanceRev: revision, dedupKeys: { ...EMPTY_DEDUP, binanceOrderIds: new Set(automated) },
  }).report.apyxOnchainArb;
  const sync = (fills: Array<Record<string, unknown>> = [strcOpening], charge: unknown = strcCharge,
    snapshots = [{ revision, scope: 'um' as const, startedAt: NOW_MS - 6 * DAY_MS, completedAt: NOW_MS - 6 * DAY_MS + 1 }]) =>
    syncBinanceExternalArb({
      store, credential: { apiKey: 'synthetic', apiSecret: 'synthetic' }, credentialRev: revision, spacingMs: 0,
      lookbackStartMs: strcStart, strategies: new Set(['apyx-onchain-arb']), now: () => NOW_MS,
      readStrcZeroSnapshots: () => snapshots,
      fetcher: async url => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/apiRestrictions')) return jsonResp({
          enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false,
          enableWithdrawals: false, enableInternalTransfer: false, enableVanillaOptions: false,
          enableMargin: false, permitsUniversalTransfer: false, enablePortfolioMarginTrading: false,
        });
        if (u.hostname === 'papi.binance.com') return jsonResp([]);
        const from = Number(u.searchParams.get('startTime')), through = Number(u.searchParams.get('endTime'));
        const inRange = (ms: number) => ms >= from && ms <= through;
        const override = page?.(u.pathname.endsWith('/userTrades'), from, through);
        if (override) return jsonResp(override);
        if (u.pathname.endsWith('/userTrades')) {
          calls.push(from);
          return jsonResp(fills.filter(f => inRange(Number(f.time))));
        }
        if (!inRange(strcCharge.time) || charge === null) return jsonResp([]);
        return charge instanceof Response ? charge : jsonResp([charge]);
      },
    });
  return { report, sync, calls };
}

test('#270 资金费错标的、坏金额、非整数毫秒、跨窗、无效标的或缺页均不得按零结算', async () => {
  for (const charge of [{ ...strcCharge, symbol: 'OTHER' }, { ...strcCharge, income: 'bad' },
    { ...strcCharge, income: '0x8' }, { ...strcCharge, asset: 'BNB' }, { ...strcCharge, time: strcCharge.time + 0.5 },
    { ...strcCharge, time: strcCharge.time - 1 }, jsonResp({ code: -1121 }, 400), jsonResp({}, 503)]) {
    const store = new ExternalArbStore(':memory:');
    try {
      const { sync, report } = strcFixture(store);
      await sync([strcOpening], charge);
      assert.equal(store.getCursor(strcTradeKey)?.status, 'ok');
      assert.equal(store.getCursor(strcFundingKey)?.status, 'error');
      assert.equal(store.queryVenueFunding('apyx-onchain-arb', null, NOW_MS).length, 0);
      const view = report(), leg = view.hedgeVenues[0]!;
      assert.equal(leg.feesUsd, 1);
      assert.equal(leg.fundingCount, null);
      assert.equal(leg.fundingUsd, null);
      assert.equal(leg.netPnlUsd, null);
      assert.equal(view.summary.fundingUsd, null);
      assert.equal(view.summary.netPnlUsd, null);
      assert.match(leg.note ?? '', /待核/);
      await sync();
      assert.equal(report().summary.netPnlUsd, 7);
    } finally { store.close(); }
  }
});

test('#270 缺失资金费流水与已完整核验的空流水分别处理', async t => {
  const source = new ExternalArbStore(':memory:'), store = new ExternalArbStore(':memory:');
  t.after(() => { source.close(); store.close(); });
  await strcFixture(source).sync([strcOpening], null);
  const { report } = strcFixture(store);
  store.upsertVenueFills(source.queryVenueFills('apyx-onchain-arb', null, NOW_MS));
  store.upsertCursor(source.getCursor(strcTradeKey)!);
  assert.equal(report().summary.fundingUsd, null);
  assert.equal(report().summary.netPnlUsd, null);
  const income = source.getCursor(strcFundingKey)!;
  store.upsertCursor({ ...income, cursorMs: NOW_MS - 1 });
  assert.equal(report().summary.netPnlUsd, null);
  store.upsertCursor(income);
  assert.equal(report().summary.fundingUsd, 0);
  assert.equal(report().summary.netPnlUsd, -1);
  store.upsertCursor({ ...source.getCursor(strcTradeKey)!, strcVerified: undefined });
  assert.equal(report().summary.netPnlUsd, null, '旧成交游标仍待重新核验');
});

test('#270 双向仓按 LONG、SHORT 分开归属，同量手动多空不得互抵后归给自动仓', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const { report, sync } = strcFixture(store);
  const long = { ...strcOpening, id: 2, orderId: 2, qty: '2', positionSide: 'LONG', side: 'BUY', time: NOW_MS - 2 * DAY_MS };
  const short = { ...long, id: 3, orderId: 3, positionSide: 'SHORT', side: 'SELL', time: long.time + 1 };
  await sync([strcOpening, long, short]);
  assert.deepEqual(store.queryVenueFills('apyx-onchain-arb', null, NOW_MS).map(f => f.positionSide), ['SHORT', 'LONG', 'SHORT']);
  const mixed = report('1'), leg = mixed.hedgeVenues[0]!;
  assert.equal(leg.regularFillCount, 2);
  assert.equal(leg.fundingCount, null);
  assert.equal(mixed.summary.netPnlUsd, null);
  assert.match(leg.note ?? '', /待核/);
  assert.doesNotMatch(leg.note ?? '', /跳过/);
  assert.equal(report('2', '3').summary.netPnlUsd, null, '两笔自动仓同样不得轧差后归给手动仓');
  assert.equal(report().summary.netPnlUsd, 5, '全部手动时可以归属');
});

test('#270 无持仓方向或订单号的成交不能证明资金费归属，无号成交本身也不能归给手动仓', async () => {
  for (const missing of [{ positionSide: null }, { orderId: null }]) {
    const store = new ExternalArbStore(':memory:');
    try {
      const { report, sync } = strcFixture(store);
      await sync([{ ...strcOpening, ...missing }]);
      const view = report();
      assert.equal(view.summary.netPnlUsd, null);
      assert.equal(view.hedgeVenues[0]!.fundingUsd, null);
      if ('orderId' in missing) {
        assert.equal(view.hedgeVenues[0]!.regularFillCount, null);
        assert.equal(view.hedgeVenues[0]!.feesUsd, null);
      }
    } finally { store.close(); }
  }
});

test('#270 旧 ok 游标和续页不能替代严格复核，升级重读曾被跳过的手动开仓', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const { report, calls, sync } = strcFixture(store);
  await sync();
  const legacyTrade = { ...store.getCursor(strcTradeKey)!, strcVerified: undefined };
  const legacyFunding = { ...store.getCursor(strcFundingKey)!, strcVerified: undefined };
  for (const old of [legacyTrade, legacyFunding]) {
    store.upsertCursor(old);
    assert.equal(store.getCursor(old.streamKey)?.status, 'partial');
    assert.equal(store.getCursor(old.streamKey)?.coveredFromMs, 0);
  }
  assert.equal(report().summary.netPnlUsd, null);
  const manual = { ...strcOpening, id: 4, orderId: 4, qty: '1', time: NOW_MS - 4 * DAY_MS };
  calls.length = 0;
  store.saveHistoryResume(strcTradeKey, { fromMs: strcStart, untilMs: NOW_MS, frontier: manual.time + 1, page: 'old' });
  await sync([{ ...manual, side: undefined }, strcOpening]);
  assert.equal(store.historyResume(strcTradeKey), undefined);
  assert.equal(calls[0], strcStart);
  assert.equal(store.getCursor(strcTradeKey)?.status, 'error');
  assert.equal(report('1').hedgeVenues[0]!.fundingCount, null);
  await sync([manual, strcOpening]);
  assert.equal(store.getCursor(strcTradeKey)?.status, 'ok');
  assert.equal(report('1').summary.netPnlUsd, null, '复核后两者均有仓');
  assert.equal(report().summary.netPnlUsd, 6);
  const cached = store.queryVenueFunding('apyx-onchain-arb', null, NOW_MS)[0]!;
  store.upsertVenueFunding([{ ...cached, strcVerified: undefined }]);
  assert.equal(report().summary.netPnlUsd, null, '不能让新游标担保旧版曾误贴标的的资金费');
});

test('#270 旧成交重读为空、同号冲突或不在核验覆盖内时，不得结算或据此剔除自动仓', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const { sync, report } = strcFixture(store);
  await sync([strcOpening], null);
  const original = store.queryVenueFills('apyx-onchain-arb', null, NOW_MS)[0]!;
  const legacyCursor = { ...store.getCursor(strcTradeKey)!, strcVerified: undefined };
  store.upsertVenueFills([{ ...original, positionSide: null, strcVerified: undefined }]);
  store.upsertCursor(legacyCursor);
  await sync([], null);
  assert.equal(store.getCursor(strcTradeKey)?.status, 'ok');
  for (const result of [report(), report('1')]) {
    const leg = result.hedgeVenues[0]!;
    assert.equal(leg.regularFillCount, null);
    assert.equal(leg.excludedAutomatedFillCount, 0);
    assert.equal(leg.grossPnlUsd, null);
    assert.equal(leg.feesUsd, null);
    assert.equal(result.summary.netPnlUsd, null);
    assert.match(leg.note ?? '', /待核/);
  }
  store.upsertCursor(legacyCursor);
  await sync([{ ...strcOpening, qty: '99' }], null);
  assert.equal(store.getCursor(strcTradeKey)?.status, 'error');
  assert.equal(store.queryVenueFills('apyx-onchain-arb', null, NOW_MS)[0]!.strcVerified, false);
  assert.equal(report().summary.netPnlUsd, null);
  await sync([strcOpening], null);
  assert.equal(report().summary.netPnlUsd, -1, '同号同明细重读后恢复');
  store.upsertCursor({ ...store.getCursor(strcTradeKey)!, coveredFromMs: original.tsMs + 1 });
  assert.equal(report().summary.netPnlUsd, null);
});

test('#270 旧资金费重读为空或同号金额冲突不得交由新游标担保', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const { sync, report } = strcFixture(store);
  await sync();
  const amount = store.queryVenueFunding('apyx-onchain-arb', null, NOW_MS)[0]!;
  const legacyCursor = { ...store.getCursor(strcFundingKey)!, strcVerified: undefined };
  store.upsertVenueFunding([{ ...amount, strcVerified: undefined }]);
  store.upsertCursor(legacyCursor);
  await sync([strcOpening], null);
  assert.equal(report().summary.fundingUsd, null);
  assert.equal(report().summary.netPnlUsd, null);
  store.upsertCursor(legacyCursor);
  await sync([strcOpening], { ...strcCharge, income: '20' });
  assert.equal(store.getCursor(strcFundingKey)?.status, 'error');
  assert.equal(report().summary.netPnlUsd, null);
  await sync();
  assert.equal(report().summary.netPnlUsd, 7);
});

test('#270 成交与资金费满千条拆窗，子页缺失父页编号或时间时不得确认完整', async () => {
  for (const trades of [true, false]) {
    const rows = Array.from({ length: 1000 }, (_, i) => {
      const time = strcStart + (i < 500 ? 3 : 5) * DAY_MS + i;
      return trades ? { ...strcOpening, id: i + 1, time } : { ...strcCharge, tranId: i + 1, time };
    });
    for (const mode of ['empty', 'changed-id', 'changed-time', 'complete']) {
      const store = new ExternalArbStore(':memory:');
      try {
        const { sync, report } = strcFixture(store, 'current', (isTrade, from, through) => {
          if (isTrade !== trades || from >= strcCharge.time) return undefined;
          if (from === strcStart && through === strcCharge.time - 1) return rows;
          if (mode === 'empty') return [];
          return rows.filter(r => r.time >= from && r.time <= through).map((r, i) => {
            if (i !== 0) return r;
            if (mode === 'changed-id') return { ...r, id: 5000 + from, tranId: 5000 + from };
            if (mode === 'changed-time') return { ...r, time: r.time - 1 };
            return r;
          });
        });
        await sync([strcOpening], null);
        const stream = store.getCursor(trades ? strcTradeKey : strcFundingKey)!;
        if (mode === 'complete') {
          assert.equal(stream.status, 'ok');
          assert.equal(stream.recordCount, 1000);
        } else {
          assert.equal(stream.status, 'error');
          assert.equal(stream.coveredFromMs, 0);
          assert.equal(stream.recordCount, 0);
          assert.equal(report().summary.netPnlUsd, null);
        }
      } finally { store.close(); }
    }
  }
});

test('#270 保存零仓锚失败时保留失败状态且继续同步成交和资金费，补锚后恢复', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const { sync, report } = strcFixture(store);
  const save = store.saveStrcZeroAnchor;
  store.saveStrcZeroAnchor = () => { throw new Error('fixture disk failure'); };
  await sync();
  const anchor = store.getCursor('bn:strc:zero-anchors');
  assert.equal(anchor?.status, 'error');
  assert.doesNotMatch(anchor?.errorSummary ?? '', /fixture/);
  assert.equal(store.getCursor(strcTradeKey)?.status, 'ok');
  assert.equal(store.getCursor(strcFundingKey)?.status, 'ok');
  assert.equal(store.queryVenueFunding('apyx-onchain-arb', null, NOW_MS).length, 1);
  assert.equal(report().summary.netPnlUsd, null);
  store.saveStrcZeroAnchor = save;
  await sync();
  assert.equal(store.getCursor('bn:strc:zero-anchors')?.status, 'ok');
  assert.equal(report().summary.netPnlUsd, 7);
});

for (const cleanup of ['正常清理', '清理回滚', '清理回滚且标记不可写']) {
  test(`#270 重启保留同修订连续授权内的空仓锚，拒权后未同步和重新采样均不得复用（${cleanup}）`, async t => {
    const root = makeTmpDir(), from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data');
    const file = join(dataDir, ASSET_DB_FILE), path = join(dataDir, EXTERNAL_ARB_DB_FILE);
    let clock = NOW_MS - 6 * DAY_MS;
    writeWorkbenchLedger(from, { now: clock });
    importLedger({ from, owner: OWNER, dataDir, now: () => clock });
    writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64), { mode: 0o600, flag: 'wx' });
    const db = new DatabaseSync(file);
    try { db.prepare("UPDATE settings SET value = '[]' WHERE key = 'aster-accounts'").run(); }
    finally { db.close(); }
    const open = () => createAssetStore(file, {
      now: () => clock, fetch: async () => { throw new Error('no network'); },
      sources: {
        syncBinance: async () => ({ total: 0, details: [], updatedAt: new Date(clock).toISOString() }),
        quotes: async () => ({}),
        yuanQuote: async () => ({ rate: 7, status: { source: 'Frankfurter', fetchedAt: new Date(clock).toISOString(), rateDate: null, error: null } }),
      },
      positions: { cycle: null, permission: async () => {},
        read: async (_, scope) => scope === 'um' && clock >= NOW_MS ? [position('STRCUSDT', 'short', '3', 'STRC')] : [] },
    });
    let asset = open();
    t.after(() => { asset.close(); rmSync(root, { recursive: true, force: true }); });
    const source = async () => (await asset.readExternalArbSources!()).binance!;
    const sample = () => asset.positions({ exchange: 'binance', wait: true });
    const coordinator = () => createExternalArbCoordinator({
      dataDir, readAssetSources: () => asset.readExternalArbSources!(), readAutomatedDedupKeys: () => EMPTY_DEDUP,
      now: () => clock, fetcher: async () => { throw new Error('no network'); },
    });
    const read = async () => {
      const coord = coordinator();
      try { return (await coord.readReport('7d')).report.apyxOnchainArb.summary; }
      finally { await coord.drainClose(); }
    };
    await asset.connect({ exchange: 'binance', apiKey: 'synthetic', apiSecret: 'synthetic' });
    await sample();
    const bn = await source(), anchor = bn.readStrcZeroSnapshots!().find(s => s.scope === 'um')!;
    assert.equal(anchor.startedAt, clock);
    const seed = new ExternalArbStore(path);
    try {
      seed.saveStrcZeroAnchor(anchor);
      await strcFixture(seed, bn.revision).sync([strcOpening], strcCharge, []);
    } finally { seed.close(); }
    clock = NOW_MS;
    await sample();
    assert.equal(bn.readStrcZeroSnapshots!().some(s => s.scope === 'um'), false, '最新持仓非零');
    assert.equal((await read()).netPnlUsd, 7);
    asset.close(); asset = open();
    assert.equal((await read()).netPnlUsd, 7, '未拒权重开，新快照不能抹去历史空仓');
    const marker = file + '.strc-invalidated-at';
    if (cleanup !== '正常清理') {
      const blocked = new DatabaseSync(file);
      try {
        blocked.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON asset_position_snapshots
          BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`);
      } finally { blocked.close(); }
    }
    const watching = cleanup === '清理回滚且标记不可写' ? coordinator() : null;
    try {
      if (watching) {
        await watching.readReport('7d');
        mkdirSync(marker);
        assert.deepEqual((await source()).readStrcAuthorization!(), {}, '标记异常时禁止使用旧授权');
      }
      (await source()).deny!(new PositionsPermissionError('fixture denial'));
    } finally { await watching?.drainClose(); }
    if (cleanup !== '正常清理') {
      const blocked = new DatabaseSync(file);
      try {
        assert.ok(blocked.prepare("SELECT 1 FROM asset_position_snapshots WHERE account='binance' AND scope='um'").get());
        blocked.exec('DROP TRIGGER reject_delete');
      } finally { blocked.close(); }
      if (watching) {
        rmdirSync(marker);
        const inspected = new ExternalArbStore(path);
        try {
          assert.equal(inspected.queryVenueFunding('apyx-onchain-arb', null, NOW_MS)[0]?.zeroStartMs, null,
            '隔离库收到拒权通知，资产清理和作废标记同时失败仍独立作废');
        } finally { inspected.close(); }
      } else assert.equal(readFileSync(marker, 'utf8'), String(clock), '只保存作废时间');
    }
    asset.close(); asset = open();
    const denied = await read();
    assert.equal(denied.netPnlUsd, null);
    assert.equal(denied.fundingUsd, null);
    clock += 60_000;
    await sample();
    assert.ok((await source()).readStrcAuthorization!().um! > NOW_MS);
    assert.equal((await read()).netPnlUsd, null, '新授权下的带仓采样不证明上代的空仓');
  });
}

test('#271 首次整批同步保留 NFT 持有期间的无仓号变动，过滤无关转账', async t => {
  const { uniV4PosManager: v4, uniV3PosManager: v3, pancakeV3PosManager: pancake, uniV4PoolManager: pool,
    usdc, apxUsd, cowSettlement, morphoBlue } = ETH_ARB_CONTRACTS;
  const wallet = SYNTH_WALLET_A, zero = '0x' + '0'.repeat(40);
  for (const [manager, change, depositApx, roundTrip] of [
    [v4, -200, true, null], [v4, 0, true, null], [v3, 200, true, null], [pancake, -200, false, null],
    [v4, -200, true, 'out-first'], [v4, -200, true, 'in-first'], [v4, -200, true, 'next-block'],
  ] as const) {
    const dir = makeTmpDir(), store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const tokentx: unknown[] = [], txlist: unknown[] = [], tokennfttx: unknown[] = [];
    const add = (hash: string, days: number, to: string, amount: number, apx = 0, tokenID?: string) => {
      const common = { hash, blockNumber: String(100 - days), timeStamp: String((NOW_MS - days * DAY_MS) / 1000) };
      txlist.push({ ...common, from: wallet, to, gasUsed: '0', gasPrice: '0', isError: '0' });
      for (const [contractAddress, tokenSymbol, decimals, qty] of [[usdc, 'USDC', 6, amount], [apxUsd, 'apxUSD', 18, apx]] as const) {
        if (!qty) continue;
        const counterparty = to === v4 ? pool : to;
        tokentx.push({ ...common, contractAddress, tokenSymbol, tokenDecimal: String(decimals), value: wei(Math.abs(qty), decimals),
          from: qty < 0 ? wallet : counterparty, to: qty < 0 ? counterparty : wallet });
      }
      if (tokenID) tokennfttx.push({ ...common, contractAddress: to, tokenID,
        from: amount < 0 ? zero : wallet, to: amount < 0 ? wallet : zero });
    };
    add('0xbefore', 20, manager, -100);
    add('0xbuy', 15, cowSettlement, -1, 1);
    add('0xmint', 14, manager, -1000, depositApx ? -1 : 0, '1');
    if (roundTrip) {
      // 同一 NFT 的授权转移没有钱包普通交易，API 排序不确定。往返后仍持仓。
      const nft = { contractAddress: manager, tokenID: '1', blockNumber: '89' };
      const sent = { ...nft, hash: '0xsend', from: wallet, to: SYNTH_WALLET_B };
      const received = { ...nft, hash: '0xreceive', from: SYNTH_WALLET_B, to: wallet,
        blockNumber: roundTrip === 'next-block' ? '90' : '89' };
      tokennfttx.push(...(roundTrip === 'in-first' ? [received, sent] : [sent, received]));
    }
    add('0xother', 10, manager === v4 ? v3 : v4, -100);
    if (change) add('0xchange', 9, manager, change);
    add('0xloan', 8, morphoBlue, 100);
    add('0xunrelated', 7, manager, -100, 0, '99');
    add('0xburn', 2, manager, 1100, 0, '1');
    add('0xafter', 1, manager, 100);
    const rows: Record<string, unknown[]> = { tokentx, txlist, tokennfttx };
    await syncEthereumAddress({
      store, address: wallet, dedupKeys: EMPTY_DEDUP, now: () => NOW_MS, spacingMs: 0,
      fetcher: async url => jsonResp({ status: '1', message: 'OK', result: rows[new URL(String(url)).searchParams.get('action')!] }),
    });
    const report = buildExternalArbReport({ store, storeError: null, range: '7d', nowMs: NOW_MS,
      inProgress: false, lastRunAt: NOW_MS, globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP }).report;
    const lp = report.apyxOnchainArb.onchainProtocols[0]!;
    assert.equal(lp.matchedRealizedUsd, change ? null : 99);
    assert.equal(report.apyxOnchainArb.summary.dataQuality, change ? 'partial' : 'complete');
    assert.equal(report.warnings.some(w => /LP.*成本待核/.test(w)), Boolean(change));
    assert.deepEqual(store.queryOnchainTxsUpTo(NOW_MS).map(tx => tx.txHash),
      ['0xbuy', '0xmint', ...(change ? ['0xchange'] : []), '0xburn']);
  }
});

test('#271 从链上转账重算 NFT 成本，混合代币退出和缺少仓号的窗口外追加、撤出均待核', t => {
  const dir = makeTmpDir(), store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const manager = ETH_ARB_CONTRACTS.uniV4PosManager, zero = '0x' + '0'.repeat(40);
  const tx = (hash: string, days: number, amount: number, tokenID: string | null, weth = 0) => {
    const common = { hash, blockNumber: 100 - days, timeStamp: (NOW_MS - days * DAY_MS) / 1000 };
    const transfer = (value: number, contractAddress: string, tokenSymbol: string) => ({
      ...common, contractAddress, tokenSymbol, tokenDecimal: tokenSymbol === 'USDC' ? 6 : 18,
      from: value < 0 ? SYNTH_WALLET_A : manager, to: value < 0 ? manager : SYNTH_WALLET_A, value: Math.abs(value),
    });
    const rows = classifyAndBuildOnchainTxs({
      walletAddress: SYNTH_WALLET_A, priorHasHistory: true, ethPriceUsd: null, dedupKeys: EMPTY_DEDUP,
      tokenTransfers: [transfer(amount, ETH_ARB_CONTRACTS.usdc, 'USDC'),
        ...(weth ? [transfer(weth, SYNTH_WALLET_B, 'WETH')] : [])],
      normalTxs: [{ ...common, from: SYNTH_WALLET_A, to: manager, methodId: null, functionName: '',
        gasUsed: 0, gasPrice: 0, isError: 0 }],
      nftTransfers: tokenID ? [{ ...common, contractAddress: manager, tokenID,
        from: amount < 0 ? zero : SYNTH_WALLET_A, to: amount < 0 ? SYNTH_WALLET_A : zero }] : [],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.lpPositionKey, tokenID ? `${manager}:${tokenID}` : null);
    return rows[0]!;
  };
  const report = () => buildExternalArbReport({ store, storeError: null, range: '7d', nowMs: NOW_MS,
    inProgress: false, lastRunAt: NOW_MS, globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP }).report;
  const pending = () => {
    const view = report();
    assert.equal(view.apyxOnchainArb.onchainProtocols[0]!.matchedRealizedUsd, null);
    assert.equal(view.apyxOnchainArb.summary.dataQuality, 'partial');
    assert.ok(view.warnings.some(w => /LP.*成本待核/.test(w)));
  };
  const mixed = tx('0x3', 3, 900, '1', 0.1);
  store.upsertOnchainTxs([tx('0x1', 12, -1000, '1'), mixed]);
  pending();
  // 旧分类器已落库为 lp_remove 的记录，重算时直接核对附加流水。
  store.upsertOnchainTxs([{ ...mixed, action: 'lp_remove' }]);
  pending();
  store.upsertOnchainTxs([tx('0x3', 3, 900, '1', 1e-12)]);
  pending();
  store.upsertOnchainTxs([tx('0x3', 3, 1100, '1')]);
  assert.equal(report().apyxOnchainArb.onchainProtocols[0]!.matchedRealizedUsd, 100);
  store.upsertOnchainTxs([tx('0x2', 9, -200, null)]);
  pending();
  store.upsertOnchainTxs([tx('0x2', 9, 200, null)]);
  pending();
  store.upsertOnchainTxs([tx('0x6', 11, -700, '3'), tx('0x7', 1, 730, '3')]);
  pending();
  // 之后才新开的 NFT 不受影响，先前待核仓也不能冲减其本金。
  store.upsertOnchainTxs([tx('0x4', 6, -500, '2'), tx('0x5', 2, 520, '2')]);
  assert.equal(report().apyxOnchainArb.onchainProtocols[0]!.matchedRealizedUsd, 20);
});

test('#271 #272 同一 NFT 全退出实现损益，净额在 CSV 和 JSON 只扣一次实际费用', t => {
  const dir = makeTmpDir(), store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const row = (id: string, days: number, amount: number, action: string, nft = 'nft:1', gas: number | null = 0): OnchainTxRow => ({
    walletHash: addressHash(SYNTH_WALLET_A), walletRef: 'fixture', txHash: id, blockNumber: 90 - days, tsMs: NOW_MS - days * DAY_MS,
    protocol: 'uniswap_v4', action, methodId: null, toAddress: null, usdcDelta: amount, apxDelta: 0, apyDelta: 0,
    otherTokenFlowsJson: '{}', ethGasEth: gas === 0 ? 0 : 0.001, ethPriceUsd: gas === null ? null : 3000,
    gasUsd: gas, ccipFlagged: false, automatedSource: null, txStatus: 1, lpPositionKey: nft,
  });
  const report = () => buildExternalArbReport({ store, storeError: null, range: '7d', nowMs: NOW_MS,
    inProgress: false, lastRunAt: NOW_MS, globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP }).report;
  const check = (gross: number | null, fees: number | null, net: number | null) => {
    const view = report();
    assert.equal(view.apyxOnchainArb.onchainProtocols[0]!.matchedRealizedUsd, gross);
    if (gross !== null) assert.equal(view.apyxOnchainArb.summary.netPnlUsd, net);
    const { rows } = JSON.parse(formatAnalyticsExport(view, 'external-arb', 'json').body);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].gross_or_matched_usd, rows[0].fees_or_gas_usd, rows[0].net_pnl_usd], [gross, fees, net]);
    const cells = formatAnalyticsExport(view, 'external-arb', 'csv').body.split('\n')[1]!.split(',');
    assert.deepEqual([cells[10], cells[11], cells[13]], [gross, fees, net].map(v => String(v ?? '')));
  };
  store.upsertOnchainTxs([row('0x1', 10, -1000, 'lp_add'), row('0x2', 9, -2000, 'lp_add', 'nft:2'),
    row('0x8', 5, 900, 'lp_modify', 'nft:2')]);
  check(null, 0, null);
  store.upsertOnchainTxs([row('0x3', 5, 1100, 'lp_remove', 'nft:1', null)]);
  check(100, null, null);
  store.upsertOnchainTxs([row('0x3', 5, 900, 'lp_remove', 'nft:1', 3)]);
  check(-100, 3, -103);
  store.upsertOnchainTxs([row('0x3', 5, 1100, 'lp_remove', 'nft:1', 3)]);
  check(100, 3, 97);
  store.upsertOnchainTxs([row('0x3', 5, 900, 'lp_remove'), row('0x4', 4, 1000, 'lp_remove', 'nft:2')]);
  check(-200, 0, -200);
  store.upsertOnchainTxs([row('0x5', 3, 50, 'lp_remove')]);
  assert.ok(report().warnings.some(w => w.includes('LP 撤出')));
  const morpho = (id: string, days: number, amount: number) => ({ ...row(id, days, amount, amount > 0 ? 'borrow' : 'repay', '', 3),
    protocol: 'morpho_blue' as const, lpPositionKey: null });
  store.upsertOnchainTxs([morpho('0x6', 2, 1000), morpho('0x7', 1, -1010)]);
  withDebtEvidence(store, [['0x6', 'borrow', 1000, 700], ['0x7', 'repay', 1010, 700]]);
  const view = report();
  const { rows } = JSON.parse(formatAnalyticsExport(view, 'external-arb', 'json').body);
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[1].gross_or_matched_usd, rows[1].fees_or_gas_usd, rows[1].net_pnl_usd], [0, 16, -16]);
  assert.equal(view.apyxOnchainArb.summary.netPnlUsd, rows[0].net_pnl_usd + rows[1].net_pnl_usd);
});
