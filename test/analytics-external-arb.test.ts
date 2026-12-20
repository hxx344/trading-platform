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
import { ExternalArbStore, addressHash } from '../src/service/analytics/external-arb/store.ts';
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
  assert.ok(openDebtReport.report.warnings.some(w => w.includes('未闭合借贷负债')));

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
          code: 200,
          accounts: [{
            account_index: 54321,
            positions: [{ symbol: 'STRC', position: '12', realized_pnl: '40.00', unrealized_pnl: '5.00' }],
          }],
        });
      }
      // 第 2 轮平仓归零且查无账号 -> 旧 rh-lighter 快照必须被清除
      return jsonResp({ code: 21100, message: 'account not found' });
    }
    if (phase === 1) {
      return jsonResp({
        code: 200,
        accounts: [{
          account_index: 12345,
          positions: [{ symbol: 'STRC', position: '0', realized_pnl: '0.00', unrealized_pnl: '0.00' }],
        }],
      });
    }
    if (phase === 2) return jsonResp({ code: 200, accounts: [{ account_index: 12345, positions: [] }] });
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
        }]);
      }
      return jsonResp({ code: -1121, msg: 'Invalid symbol.' }, 400);
    }
    if (u.pathname === '/fapi/v1/income') {
      const sym = u.searchParams.get('symbol');
      if (sym === 'STRCUSDT') {
        return jsonResp([{
          tranId: 5001, symbol: 'STRCUSDT', incomeType: 'FUNDING_FEE',
          income: '12.5', asset: 'USDT', time: NOW_MS - 2 * DAY_MS,
        }]);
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
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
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
  // - 总毛利 = 140 + 50 + 10 + 100 = 300；Morpho 跨窗口结清利息 = $45（非 $10,045）-> 净盈亏 = 255
  assert.equal(apyx.summary.grossPnlUsd, 300);
  assert.equal(apyx.morphoStatus.closedInterestCostUsd, 45);
  assert.equal(apyx.summary.feesUsd, 45);
  assert.equal(apyx.summary.netPnlUsd, 255);
  assert.equal(apyx.unmatchedSellCount, 1);
  assert.ok(built.report.warnings.some(w => w.includes('LP 撤出/领费缺少对应建仓本金')));
  assert.ok(built.report.warnings.some(w => w.includes('缺少前置借款基数')));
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
