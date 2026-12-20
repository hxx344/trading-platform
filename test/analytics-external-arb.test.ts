// 外部与链上套利分析（ANT 跨场所 + Apyx 链上/LP + STRC 对冲）单测与 R3 失败路径验收。
// 所有测试钱包与凭据均为合成数据，严禁包含任何真实地址或私钥。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { formatAnalyticsExport } from '../src/service/analytics/export.ts';
import { buildExternalArbReport } from '../src/service/analytics/external-arb/attribution.ts';
import { syncBinanceExternalArb } from '../src/service/analytics/external-arb/binance-sync.ts';
import { ETH_ARB_CONTRACTS, syncEthereumAddress } from '../src/service/analytics/external-arb/ethereum-sync.ts';
import { syncHyperliquidAddress } from '../src/service/analytics/external-arb/hyperliquid-sync.ts';
import { syncLighterAddress } from '../src/service/analytics/external-arb/lighter-sync.ts';
import { ExternalArbStore } from '../src/service/analytics/external-arb/store.ts';
import { createExternalArbCoordinator } from '../src/service/analytics/external-arb/sync.ts';
import { EXTERNAL_ARB_DB_FILE, type ExternalArbDedupKeys } from '../src/service/analytics/external-arb/types.ts';
import { openAnalytics } from '../src/service/analytics/wiring.ts';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-20T12:00:00Z');
const SYNTH_WALLET_A = '0x1111111111111111111111111111111111111111';
const SYNTH_WALLET_B = '0x2222222222222222222222222222222222222222';
const SYNTH_AUTO_WALLET = '0x3333333333333333333333333333333333333333';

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

  // 已实现匹配毛盈亏：
  // - CoW 卖出 1500 apxUSD @ 1.00 vs 成本 0.90 => +150
  // - Merkl 激励 +50 apxUSD => +50（并进入库存 @ 成本 $1/apxUSD 或 0，若库存成本=0 且卖出 50 @ $1 则不重复记双份）
  // - 关键断言：绝不包含 200 apxUSD 未配对部分的 200 USD 虚增利润，且扣除了 $45 Morpho 利息 + $90 Gas
  assert.ok(apyx.summary.grossPnlUsd !== null && apyx.summary.grossPnlUsd < 260, `未配对卖出不得虚增利润，实际 gross=${apyx.summary.grossPnlUsd}`);
  assert.equal(apyx.summary.dataQuality, 'partial');

  // 额外验证 Morpho 存在在途借款时：closedInterestCostUsd 必须严格为 null 且输出告警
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
  assert.equal(openDebtReport.report.apyxOnchainArb.morphoStatus.closedInterestCostUsd, null);
  assert.ok(openDebtReport.report.apyxOnchainArb.morphoStatus.openDebtUsdc >= 4900);
  assert.ok(openDebtReport.report.warnings.some(w => w.includes('未闭合借贷负债')));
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
        ]);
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
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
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
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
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

test('Lighter 公共只读快照：解析 STRC 持仓但不并入已实现合计，正确处理 21100 查无与 23000 限流', async t => {
  const dir = makeTmpDir();
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let step = 0;
  const fetcher: typeof fetch = async () => {
    step += 1;
    if (step === 1) {
      return jsonResp({
        code: 200,
        accounts: [{
          account_index: 12345,
          positions: [{ symbol: 'STRC', position: '0', realized_pnl: '0.00', unrealized_pnl: '0.00' }],
        }],
      });
    }
    if (step === 2) return jsonResp({ code: 21100, message: 'account not found' });
    return jsonResp({ code: 23000, message: 'Too Many Requests' }, 429);
  };

  await syncLighterAddress({ store, address: SYNTH_WALLET_A, now: () => NOW_MS, fetcher });
  const snaps = store.queryAccountSnapshots();
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0]!.symbol, 'STRC');

  await syncLighterAddress({ store, address: SYNTH_WALLET_B, now: () => NOW_MS + 1_000, fetcher });
  assert.ok(store.listCursors().some(c => c.status === 'ok' && c.venue === 'lighter'));

  await syncLighterAddress({ store, address: SYNTH_WALLET_A, now: () => NOW_MS + 2_000, fetcher });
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
