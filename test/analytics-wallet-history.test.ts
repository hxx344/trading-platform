import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventTopic } from '../src/mev/codec.ts';
import { MORPHO_APY_USDC_MARKET_ID } from '../src/apyx/contracts.ts';
import { formatAnalyticsExport } from '../src/service/analytics/export.ts';
import { buildExternalArbReport } from '../src/service/analytics/external-arb/attribution.ts';
import { classifyAndBuildOnchainTxs, ETH_ARB_CONTRACTS as ETH, type EthereumSyncOptions } from '../src/service/analytics/external-arb/ethereum-sync.ts';
import { DEBT_TOPICS, morphoInterest, readDebtEvent } from '../src/service/analytics/external-arb/morpho-interest.ts';
import { addressHash, ExternalArbStore } from '../src/service/analytics/external-arb/store.ts';
import { syncWalletHistory } from '../src/service/analytics/external-arb/wallet-history.ts';
import { bridgePairs } from '../src/service/analytics/external-arb/wallet-ledger.ts';
import { emptyWalletRow } from '../src/service/analytics/external-arb/wallet-page.ts';
import { resolvePosition } from '../src/service/analytics/external-arb/wallet-receipts.ts';
import { BSC_TOKENS } from '../src/service/analytics/external-arb/bsc-history.ts';
import type { MorphoEvent, OnchainTxRow } from '../src/service/analytics/external-arb/types.ts';

const NOW = Date.parse('2026-12-26T08:00:00Z'), DAY = 86400000;
const wallet = '0x' + '1'.repeat(40), other = '0x' + '2'.repeat(40), zero = '0x' + '0'.repeat(40);
const word = (n: number | bigint) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const id = (n: number) => '0x' + word(n);
const topic = (addr: string) => '0x' + addr.slice(2).padStart(64, '0');
const owner = addressHash(wallet), main = 'eth:wallet:' + owner, debt = 'eth:debt:' + owner, bsc = 'bsc:wallet:' + owner;
const dedupKeys = { walletAddresses: new Set<string>(), txHashes: new Set<string>(), binanceOrderIds: new Set<string>() };
const seconds = (days: number) => (NOW - days * DAY) / 1000;
const options = (store: ExternalArbStore, fetcher: typeof fetch): EthereumSyncOptions =>
  ({ store, fetcher, address: wallet, dedupKeys, now: () => NOW, spacingMs: 0 });
const report = (store: ExternalArbStore, range: 'all' | '7d' = 'all') => buildExternalArbReport({
  store, range, nowMs: NOW, storeError: null, inProgress: false, lastRunAt: NOW,
  globalCooldownUntil: 0, discoveredSources: [], dedupKeys,
  activeScopeHashes: { evm: new Set([owner]), hyperliquid: new Set(), lighter: new Set() },
}).report;
const ok = (result: unknown) => Response.json({ status: '1', result });

function log(kind: MorphoEvent['kind'], block: number, days: number, assets: number, shares: bigint) {
  const data = word(assets) + word(shares);
  return {
    transactionHash: id(block), blockNumber: '0x' + block.toString(16), timeStamp: seconds(days),
    transactionIndex: '0x1', logIndex: '0x2', address: ETH.morphoBlue,
    topics: [DEBT_TOPICS[kind], MORPHO_APY_USDC_MARKET_ID, ...(kind === 'borrow' ? [topic(wallet), topic(other)] : [topic(other), topic(wallet)])],
    data: kind === 'borrow' ? topic(other) + data : '0x' + data + (kind === 'liquidate' ? word(0).repeat(3) : ''),
  };
}

test('旧缓存的 161743.25 残差不产生利息，升级后从第一笔借款重放，代还和大整数份额结清只扣一次', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const share = 9007199254740993000n;
  const logs = [log('borrow', 10, 500, 10000e6, share), log('repay', 20, 2, 9000e6, share - 1n),
    log('repay', 21, 1, 1003e6, 1n)];
  const starts: number[] = [];
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(100);
    if (q.get('action') === 'getLogs') {
      assert.equal(q.get('topic1'), MORPHO_APY_USDC_MARKET_ID);
      assert.equal(q.get(q.get('topic0') === DEBT_TOPICS.borrow ? 'topic2' : 'topic3'), topic(wallet));
      return ok(logs.filter(l => l.topics[0] === q.get('topic0') && Number(l.blockNumber) >= Number(q.get('fromBlock'))));
    }
    starts.push(Number(q.get('startblock')));
    if (q.get('action') === 'txlist' && q.get('startblock') === '0') return ok([{
      from: wallet, to: other, timeStamp: seconds(600), blockNumber: '1', hash: id(1), transactionIndex: '0',
    }]);
    return ok([]);
  });
  store.upsertOnchainTxs([1513947.29, -1595690.54, 80000].map((amt, i) => ({
    ...emptyWalletRow(opts, id(30 + i), 30 + i, NOW - (4 - i) * DAY),
    usdcDelta: amt, action: amt > 0 ? 'borrow' : 'repay',
  })));
  const old = report(store).apyxOnchainArb;
  assert.equal(old.morphoStatus.closedInterestCostUsd, null);
  assert.equal(old.morphoStatus.pendingCount, 3);
  assert.equal(old.summary.netPnlUsd, null);
  assert.equal(old.summary.feesUsd, null);
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(main)?.walletFirstMs, NOW - 600 * DAY);
  assert.deepEqual(starts, [0, 0, 0]);
  assert.equal(store.getCursor(debt)?.recordCount, 3);
  assert.equal(report(store).warnings.length, 0);
  const result = report(store, '7d');
  assert.equal(result.apyxOnchainArb.morphoStatus.borrowedUsdc, 0);
  assert.equal(result.apyxOnchainArb.morphoStatus.repaidUsdc, 10003);
  assert.equal(result.apyxOnchainArb.morphoStatus.closedInterestCostUsd, 3);
  assert.equal(result.apyxOnchainArb.summary.netPnlUsd, -3);
  const exported = JSON.parse(formatAnalyticsExport(result, 'external-arb', 'json').body).rows;
  assert.equal(exported[0].fees_or_gas_usd, 3);
  assert.equal(exported[0].net_pnl_usd, -3);
  assert.ok(!JSON.stringify(result).includes(wallet));
  await syncWalletHistory(opts);
  assert.deepEqual(starts.slice(3), [80, 80, 80]);
  assert.equal(report(store).apyxOnchainArb.summary.netPnlUsd, -3);
});

test('Morpho 拒绝错市场、错借款人、撤销、清算和超额份额，净流出不延续已结束周期', t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const opts = options(store, async () => { throw new Error('unexpected'); });
  const original = log('borrow', 1, 10, 100e6, 1001n);
  for (const patch of [{ address: other }, { removed: true }, { topics: [DEBT_TOPICS.borrow, id(3), topic(wallet), topic(wallet)] },
    { topics: [DEBT_TOPICS.borrow, MORPHO_APY_USDC_MARKET_ID, topic(other), topic(wallet)] }, { data: '0x' }]) {
    assert.throws(() => readDebtEvent({ ...original, ...patch }, 'borrow', wallet));
  }
  const event = (kind: MorphoEvent['kind'], n: number, amount: number, shares: bigint) => ({
    ...emptyWalletRow(opts, id(n), n, NOW - (10 - n) * DAY),
    debtEvents: [readDebtEvent(log(kind, n, 10 - n, amount * 1e6, shares), kind, wallet).event],
  });
  const borrow = event('borrow', 1, 100, 1001n), partial = event('repay', 2, 101, 1000n);
  const closed = event('repay', 3, 1, 1n);
  const calc = (...rows: OnchainTxRow[]) => morphoInterest(rows, null, new Set());
  assert.equal(calc(borrow, partial).closedInterestCostUsd, null);
  assert.equal(calc(borrow, partial).openCycles, 1);
  const gap = { ...emptyWalletRow(opts, id(8), 8, NOW), methodId: '0x50d8cd4b', usdcDelta: 50, action: 'borrow' };
  assert.equal(calc(borrow, gap, partial, closed).closedCycles, 0);
  assert.equal(calc(borrow, gap, partial, closed).closedInterestCostUsd, null);
  assert.equal(calc(borrow, partial, closed, { ...emptyWalletRow(opts, id(4), 4, NOW), usdcDelta: -80000 }).closedInterestCostUsd, 2);
  assert.equal(calc(borrow, event('repay', 4, 101, 1002n)).closedInterestCostUsd, null);
  assert.equal(calc(borrow, event('liquidate', 2, 1, 1n), partial, closed).closedInterestCostUsd, null);
  assert.equal(calc(borrow, { ...partial, walletHash: addressHash(other) }, closed).closedInterestCostUsd, null);
  assert.equal(morphoInterest([borrow, partial, closed], null, new Set([id(1)])).closedInterestCostUsd, null);
});

test('全历史分批重启安全续读，单块满页、NFT 失败、旧库误报全覆盖、错误回补和停服不推进', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-replay-'));
  let store = new ExternalArbStore(join(dir, 'test.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let phase = 0;
  const starts: number[] = [];
  const opts = () => options(store, async url => {
    const q = new URL(String(url)).searchParams;
    const action = q.get('action');
    if (action === 'getblocknobytime') return ok(4100);
    if (action === 'tokennfttx' && phase === 2) return Response.json({}, { status: 503 });
    if (action !== 'tokentx') return ok([]);
    const start = Number(q.get('startblock'));
    starts.push(start);
    if (phase === 2 || phase === 3) return ok([]);
    return ok(Array.from({ length: phase === 4 ? 1 : 1000 }, (_, i) => {
      const n = Math.max(start, 1) + (phase ? i : 0);
      return { hash: id(n), from: other, to: wallet, contractAddress: ETH.apxUsd, tokenDecimal: 18, value: '1000000000000000000',
        timeStamp: seconds(600) + n, transactionIndex: '1', blockNumber: n };
    }));
  });
  store.upsertCursor({ streamKey: 'eth:mainnet:' + owner, strategy: 'apyx-onchain-arb', venue: 'ethereum', accountRef: 'fixture',
    walletHash: owner, cursorMs: NOW, cursorBlock: 4050, coveredFromMs: 0, lastSuccessAt: NOW, lastAttemptAt: NOW,
    status: 'ok', cooldownUntil: 0, truncated: false, recordCount: 0, errorSummary: null });
  await syncWalletHistory(opts());
  assert.equal(store.getCursor(main)?.status, 'error');
  assert.equal(store.getCursor(main)?.cursorBlock, 0);
  phase++;
  await syncWalletHistory(opts());
  assert.equal(store.getCursor(main)?.cursorBlock, 1998);
  assert.equal(store.getCursor(main)?.status, 'partial');
  assert.equal(store.getCursor(main)?.cursorMs, 0);
  assert.equal(report(store).apyxOnchainArb.summary.netPnlUsd, null);
  store.close();
  store = new ExternalArbStore(join(dir, 'test.sqlite'));
  phase++;
  await syncWalletHistory(opts());
  assert.equal(store.getCursor(main)?.status, 'error');
  assert.equal(store.getCursor(main)?.cursorBlock, 1998);
  phase++;
  await syncWalletHistory({ ...opts(), signal: AbortSignal.abort() });
  assert.equal(store.getCursor(main)?.cursorMs, 0);
  await syncWalletHistory(opts());
  assert.equal(store.getCursor(main)?.status, 'error', '第 1999 块已有证据，跨轮空读不能宣称完整');
  assert.equal(store.getCursor(main)?.cursorBlock, 1998);
  phase++;
  await syncWalletHistory(opts());
  assert.equal(store.getCursor(main)?.status, 'ok');
  assert.equal(store.getCursor(main)?.recordCount, 1999);
  assert.equal(starts.at(-1), 1999);
});

const transfer = (contract: string, from: string, to: string, n: number, amount: number, days = 10 - n) => ({
  hash: id(n), blockNumber: n, timeStamp: seconds(days), contractAddress: contract,
  tokenDecimal: contract === ETH.usdc ? 6 : 18, transactionIndex: 1, from, to,
  value: (BigInt(amount) * 10n ** (contract === ETH.usdc ? 6n : 18n)).toString(),
});
const v4 = eventTopic('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)');
const v4Change = (delta: number, tokenId: number) => ({
  address: ETH.uniV4PoolManager, topics: [v4, id(9), topic(ETH.uniV4PosManager)],
  data: '0x' + word(0) + word(100) + word(delta) + word(tokenId),
});
function rpc(body: unknown, logs: Record<string, { address: string; topics: string[]; data: string }[]>) {
  return Response.json(JSON.parse(String(body)).map((q: { id: number; params: string[] }) => {
    const hash = q.params[0]!;
    const base = { transactionHash: hash, blockHash: id(8888), blockNumber: Number(hash), transactionIndex: 1 };
    return { id: q.id, result: { ...base, status: '0x1', logs: logs[hash]!.map((l, i) => ({ ...l, ...base, logIndex: i })) } };
  }).reverse());
}

test('V4 以 salt 复原没有 NFT 转移的追加、部分撤回和退出，同钱包第二个仓位不被串用', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const flows = [
    transfer(ETH.usdc, wallet, ETH.uniV4PoolManager, 1, 1000),
    transfer(ETH.usdc, wallet, ETH.uniV4PoolManager, 2, 5000),
    transfer(ETH.usdc, wallet, ETH.uniV4PoolManager, 3, 200),
    transfer(ETH.apxUsd, ETH.uniV4PoolManager, wallet, 4, 300),
    transfer(ETH.apxUsd, wallet, ETH.cowSettlement, 5, 300),
    transfer(ETH.usdc, ETH.cowSettlement, wallet, 5, 330),
    transfer(ETH.usdc, ETH.uniV4PoolManager, wallet, 6, 880),
  ];
  const opts = options(store, async (url, init) => {
    if (init?.method === 'POST') return rpc(init.body, {
      [id(1)]: [v4Change(100, 1)], [id(2)]: [v4Change(500, 2)], [id(3)]: [v4Change(20, 1)],
      [id(4)]: [v4Change(-30, 1)], [id(6)]: [v4Change(-90, 1)],
    });
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(80);
    if (q.get('action') === 'tokentx') return ok(flows);
    if (q.get('action') === 'tokennfttx') return ok([1, 2].map(n => ({
      ...flows[n - 1], from: zero, to: wallet, contractAddress: ETH.uniV4PosManager, tokenID: String(n),
    })));
    return ok([]);
  });
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(main)?.status, 'ok');
  const apyx = report(store).apyxOnchainArb;
  assert.equal(apyx.unmatchedSellCount, 0);
  assert.equal(apyx.onchainProtocols.find(p => p.protocol === 'uniswap_v4')?.matchedRealizedUsd, -20);
  assert.equal(apyx.summary.netPnlUsd, 10);
  const row: OnchainTxRow = { ...emptyWalletRow(opts, id(8), 8, NOW), protocol: 'uniswap_v4', action: 'lp_modify' };
  resolvePosition(row, { block: 8, txIndex: 1, logs: [v4Change(-5, 1), v4Change(-1, 2)] });
  assert.equal(row.action, 'lp_ambiguous');
  for (const [manager, protocol] of [[ETH.uniV3PosManager, 'uniswap_v3'], [ETH.pancakeV3PosManager, 'pancake_v3']] as const) {
    const v3row: OnchainTxRow = { ...row, action: 'lp_modify', protocol };
    resolvePosition(v3row, { block: 8, txIndex: 1, logs: [{ address: manager,
      topics: [eventTopic('IncreaseLiquidity(uint256,uint128,uint256,uint256)'), id(55)],
      data: '0x' + word(11) + word(5) + word(0) }] });
    assert.equal(v3row.lpPositionKey, manager + ':55');
    assert.equal(v3row.lpLiquidityDelta, '11');
  }
});

test('Ethereum → BSC 兑换 → Ethereum，CCIP 跨两条消息原价结转，重读不重复，删除清理证据', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const w = store.addWatchWallet({ address: wallet, label: '测试', scopes: ['evm'], nowMs: NOW });
  const tokens = [
    transfer(ETH.usdc, wallet, ETH.cowSettlement, 1, 90),
    transfer(ETH.apxUsd, ETH.cowSettlement, wallet, 1, 100),
    transfer(ETH.apxUsd, wallet, ETH.ccipApxPool, 2, 100),
    transfer(ETH.apyUsd, ETH.ccipApyPool, wallet, 6, 80),
    transfer(ETH.apyUsd, wallet, ETH.cowSettlement, 7, 80),
    transfer(ETH.usdc, ETH.cowSettlement, wallet, 7, 98),
  ];
  const ev = (token: string, from: string, to: string, amount: number) => ({
    address: token, topics: [eventTopic('Transfer(address,address,uint256)'), topic(from), topic(to)],
    data: '0x' + word(BigInt(amount) * 10n ** 18n),
  });
  let bad = false;
  const opts = options(store, async (url, init) => {
    if (init?.method === 'POST') return rpc(init.body, {
      [id(3)]: [ev(BSC_TOKENS.apxUSD, zero, wallet, 100)],
      [id(4)]: [ev(BSC_TOKENS.apxUSD, wallet, other, 100), ev(BSC_TOKENS.apyUSD, other, wallet, 80)],
      [id(5)]: [ev(BSC_TOKENS.apyUSD, wallet, zero, 80)],
    });
    const u = new URL(String(url));
    if (u.hostname === 'api.binplorer.com') return Response.json({ operations: [5, 4, 3].map(n => ({
      transactionHash: id(n), timestamp: seconds(10 - n), tokenInfo: { address: n === 3 ? BSC_TOKENS.apxUSD : BSC_TOKENS.apyUSD },
    })) });
    if (u.hostname === 'api.ccip.chain.link') {
      if (!u.searchParams.has('cursor')) return Response.json({ data: [], pagination: { hasNextPage: true, cursor: 'next' } });
      const eth = { chainSelector: '5009297550715157269' }, bnb = { chainSelector: '11344663589394136015' };
      return Response.json({ data: [true, false].map(send => ({
        sender: wallet, receiver: wallet, status: 'SUCCESS', messageId: send ? id(30) : id(40),
        sourceNetworkInfo: send ? eth : bnb, destNetworkInfo: send ? bnb : eth,
        sendTransactionHash: send ? id(2) : id(5), receiptTransactionHash: send ? id(3) : id(6),
        sourceTokenAmount: { tokenAddress: send ? ETH.apxUsd : BSC_TOKENS.apyUSD,
          tokenAmount: String((send ? 100n : 80n) * 10n ** 18n + (bad && !send ? 1n : 0n)) },
      })), pagination: { hasNextPage: false } });
    }
    if (u.searchParams.get('action') === 'getblocknobytime') return ok(12);
    return ok(u.searchParams.get('action') === 'tokentx' ? tokens : []);
  });
  for (let i = 0; i < 2; i++) {
    await syncWalletHistory(opts);
    assert.equal(store.getCursor(bsc)?.status, 'ok');
    const apyx = report(store).apyxOnchainArb;
    assert.equal(apyx.ccipIsolation.carriedCount, 2);
    assert.equal(apyx.ccipIsolation.carriedUsd, 180);
    assert.equal(apyx.unmatchedSellCount, 0);
    assert.equal(apyx.summary.grossPnlUsd, 8);
    assert.equal(apyx.summary.netPnlUsd, 8);
  }
  const rows = [...store.walletEvents(main), ...store.walletEvents(bsc)];
  assert.equal(bridgePairs([...rows, ...store.walletEvents(bsc)]).size, 0);
  const send = rows.find(r => r.txHash === id(2))!;
  for (const extra of [
    [{ contractAddress: other, tokenSymbol: 'DAI', from: other, to: wallet, value: 10000 }],
    [{ contractAddress: ETH.usdc, tokenSymbol: 'USDC', from: wallet, to: other, value: 10 },
      { contractAddress: ETH.usdt, tokenSymbol: 'USDT', from: other, to: wallet, value: 10 }],
  ]) {
    const mixed = classifyAndBuildOnchainTxs({ walletAddress: wallet, priorHasHistory: true, dedupKeys,
      ethPriceUsd: null, nftTransfers: [], normalTxs: [], tokenTransfers: [
        { contractAddress: ETH.apxUsd, tokenSymbol: 'apxUSD', from: wallet, to: ETH.ccipApxPool, value: 100 }, ...extra,
      ].map(r => ({ ...r, hash: id(2), blockNumber: 2, timeStamp: send.tsMs / 1000, tokenDecimal: 18 })) })[0]!;
    assert.equal(mixed.action, 'ambiguous');
    assert.equal(bridgePairs([mixed, ...store.walletEvents(bsc)]).size, 0);
  }
  const bscSale = store.walletEvents(bsc).find(r => r.txHash === id(4))!;
  const bscCursor = store.getCursor(bsc)!;
  const sell = { ...bscSale, txHash: id(44), blockNumber: 9, tsMs: NOW - DAY, apxDelta: -1, apyDelta: 0, usdcDelta: 1 };
  store.saveWalletPage({ ...bscCursor, cursorBlock: 9 }, 9, [sell]);
  assert.equal(report(store, '7d').apyxOnchainArb.summary.dataQuality, 'partial');
  assert.ok(report(store, '7d').warnings.some(s => s.includes('BNB Gas')));
  assert.equal(bridgePairs(rows.map(r => r.chain === 'bsc' ? { ...r, walletHash: addressHash(other) } : r)).size, 0);
  bad = true;
  await syncWalletHistory(opts);
  assert.equal(report(store).apyxOnchainArb.unmatchedSellCount, 1);
  assert.equal(store.getCursor(bsc)?.status, 'error', '两次消息数量相差 1 wei 时保留旧证据并隔离');
  assert.equal(report(store).apyxOnchainArb.ccipIsolation.carriedCount, 0);
  store.deleteWatchWallet(w.id);
  for (const key of [main, debt, bsc]) {
    assert.equal(store.getCursor(key), null);
    assert.deepEqual(store.walletEvents(key), []);
  }
});

test('稳定币部分退出按已撤份额释放本金，同一 NFT 分两次结清的损益归入实际时段', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const pool = ETH.uniV4PoolManager;
  const flows = [transfer(ETH.usdc, wallet, other, 1, 100, 20), transfer(ETH.apxUsd, other, wallet, 1, 100, 20),
    transfer(ETH.apxUsd, wallet, pool, 2, 100, 15), transfer(ETH.usdc, pool, wallet, 3, 60, 12),
    transfer(ETH.usdc, pool, wallet, 4, 40, 1)];
  const opts = options(store, async (url, init) => {
    if (init?.method === 'POST') return rpc(init.body, {
      [id(2)]: [v4Change(100, 1)], [id(3)]: [v4Change(-50, 1)], [id(4)]: [v4Change(-50, 1)],
    });
    const action = new URL(String(url)).searchParams.get('action');
    if (action === 'getblocknobytime') return ok(12);
    if (action === 'tokennfttx') return ok([{ ...flows[2], contractAddress: ETH.uniV4PosManager,
      tokenID: '1', from: zero, to: wallet }]);
    return ok(action === 'tokentx' ? flows : []);
  });
  await syncWalletHistory(opts);
  assert.equal(report(store).apyxOnchainArb.summary.netPnlUsd, 0);
  assert.equal(report(store, '7d').apyxOnchainArb.summary.netPnlUsd, -10);
});

test('直接 apx 换 apy 保留成本，借还落在相同兑换哈希仍有独立费用行，限流与空读不抹除旧利息', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  let phase = 0;
  const logs = [log('borrow', 1, 9, 100e6, 10n), log('repay', 5, 5, 103e6, 10n)];
  const swaps = [transfer(ETH.usdc, wallet, other, 2, 100), transfer(ETH.apxUsd, other, wallet, 2, 100),
    transfer(ETH.apxUsd, wallet, ETH.apyUsd, 3, 100), transfer(ETH.apyUsd, zero, wallet, 3, 90),
    transfer(ETH.apyUsd, wallet, other, 5, 90), transfer(ETH.usdc, other, wallet, 5, 110)];
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(12 + phase);
    if (q.get('action') === 'getLogs') {
      if (phase === 2) return Response.json({}, { status: 429 });
      return ok(phase ? [] : logs.filter(l => l.topics[0] === q.get('topic0')));
    }
    return ok(q.get('action') === 'tokentx' ? swaps : []);
  });
  await syncWalletHistory(opts);
  const view = report(store, '7d');
  assert.equal(view.apyxOnchainArb.summary.netPnlUsd, 7);
  const exported = JSON.parse(formatAnalyticsExport(view, 'external-arb', 'json').body).rows;
  assert.equal(exported.find((r: { venue_or_protocol: string }) => r.venue_or_protocol === 'morpho_blue').net_pnl_usd, -3);
  for (phase = 1; phase <= 2; phase++) {
    await syncWalletHistory(opts);
    const partial = report(store).apyxOnchainArb;
    assert.equal(partial.morphoStatus.closedInterestCostUsd, 3);
    assert.equal(partial.morphoStatus.pendingWallets, 1);
    assert.equal(store.walletEvents(debt).length, 2);
    assert.equal(partial.summary.netPnlUsd, null);
    assert.equal(partial.summary.feesUsd, null);
  }
});

test('BSC 密集 101 笔跨轮续读，翻页缺重叠拒收，后续增量不重抓已核回执', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const operations = Array.from({ length: 101 }, (_, i) => ({ transactionHash: id(101 - i),
    timestamp: seconds(0) - 100 - i, tokenInfo: { address: BSC_TOKENS.apxUSD } }));
  let phase = 0;
  let n = 0;
  const opts = options(store, async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === 'api.binplorer.com') {
      if (phase === 0 || Number(u.searchParams.get('timestamp')) > operations[0]!.timestamp)
        return Response.json({ operations: operations.slice(0, 100) });
      if (phase === 1) return Response.json({ operations: operations.slice(100) });
      return Response.json({ operations: operations.slice(99) });
    }
    if (u.hostname === 'api.ccip.chain.link') return Response.json({ data: [], pagination: { hasNextPage: false } });
    if (init?.method === 'POST') return Response.json(JSON.parse(String(init.body)).map((q: { id: number; params: string[] }) => {
      n++;
      const hash = q.params[0]!;
      const base = { transactionHash: hash, blockHash: id(555), blockNumber: Math.ceil(Number(hash) / 3), transactionIndex: Number(hash) % 3 };
      return { id: q.id, result: { ...base, status: '0x1', logs: [{ ...base, logIndex: 0, address: BSC_TOKENS.apxUSD,
        topics: [eventTopic('Transfer(address,address,uint256)'), topic(other), topic(wallet)], data: id(5) }] } };
    }));
    const action = u.searchParams.get('action');
    if (action === 'getblocknobytime') return ok(12);
    return ok(action === 'tokentx' ? [transfer(ETH.apxUsd, wallet, ETH.ccipApxPool, 1, 1)] : []);
  });
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(bsc)?.status, 'error');
  phase++;
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(bsc)?.status, 'error', '缺少重叠秒，不得跳页');
  phase++;
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(bsc)?.status, 'partial');
  assert.equal(n, 80);
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(bsc)?.status, 'ok');
  assert.equal(n, 101);
  assert.equal(store.getCursor(bsc)?.recordCount, 101);
  for (let i = 1; i <= 2; i++) {
    await syncWalletHistory({ ...opts, now: () => NOW + i * 60_000 });
    assert.equal(store.getCursor(bsc)?.status, 'ok');
    assert.equal(store.getCursor(bsc)?.cursorMs, NOW + (i - 1) * 60_000);
    assert.equal(store.getCursor(bsc)?.recordCount, 101);
    assert.equal(n, 101);
  }
});

test('拒绝同页有编号的重复转账、跨源区块冲突，保留无编号同额拆单和重叠区间的旧证据', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const base = transfer(ETH.apxUsd, other, wallet, 1, 50);
  const buy = transfer(ETH.usdc, wallet, other, 1, 100);
  const sale = [transfer(ETH.apxUsd, wallet, other, 2, 100), transfer(ETH.usdc, other, wallet, 2, 110)];
  let phase = 0;
  const opts = options(store, async url => {
    const action = new URL(String(url)).searchParams.get('action');
    if (action === 'getblocknobytime') return ok(12);
    if (action === 'txlist' && phase === 1) return ok([{ ...base, blockNumber: 2 }]);
    if (action !== 'tokentx') return ok([]);
    const item = phase === 0 ? { ...base, logIndex: 18 } : base;
    return ok([buy, item, item, ...phase === 3 ? [] : sale]);
  });
  for (phase = 0; phase < 2; phase++) {
    await syncWalletHistory(opts);
    assert.equal(store.getCursor(main)?.status, 'error');
    assert.equal(store.getCursor(main)?.cursorMs, 0);
  }
  await syncWalletHistory(opts);
  assert.equal(report(store).apyxOnchainArb.summary.netPnlUsd, 10);
  phase++;
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(main)?.status, 'error');
  assert.equal(store.walletEvents(main).length, 2);
  assert.equal(report(store).apyxOnchainArb.summary.dataQuality, 'partial');
});

test('没有目标资产的钱包不能把无关 Merkl 奖励或 USDT 借款归到 Apyx', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const opts = options(store, async url => {
    const action = new URL(String(url)).searchParams.get('action');
    if (action === 'getblocknobytime') return ok(120);
    if (action === 'txlist') return ok([{ from: wallet, to: ETH.morphoBlue, blockNumber: 2, hash: id(2), timeStamp: seconds(8), methodId: '0x50d8cd4b' }]);
    return ok(action === 'tokentx' ? [transfer(ETH.usdc, ETH.merklDistributor, wallet, 1, 19500),
      { ...transfer(ETH.usdt, ETH.morphoBlue, wallet, 2, 50), tokenDecimal: 6 }] : []);
  });
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(main)?.status, 'ok');
  assert.equal(report(store).apyxOnchainArb.summary.enabled, false);
  assert.equal(report(store).apyxOnchainArb.morphoStatus.pendingCount, 0);
});

test('已有 apxUSD 活动的钱包另借 USDT，仍可核实随后发生的 USDC 结清周期', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const logs = [log('borrow', 3, 7, 100e6, 10n), log('repay', 4, 6, 101e6, 10n)];
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams, action = q.get('action');
    if (action === 'getblocknobytime') return ok(120);
    if (action === 'getLogs') return ok(logs.filter(e => e.topics[0] === q.get('topic0')));
    if (action === 'txlist') return ok([{ from: wallet, to: ETH.morphoBlue, blockNumber: 2, hash: id(2),
      timeStamp: seconds(8), methodId: '0x50d8cd4b', gasUsed: 100000, gasPrice: 1e10 }]);
    return ok(action === 'tokentx' ? [transfer(ETH.apxUsd, other, wallet, 1, 1),
      { ...transfer(ETH.usdt, ETH.morphoBlue, wallet, 2, 50), tokenDecimal: 6, value: '50000000' }] : []);
  });
  await syncWalletHistory({ ...opts, getEthPriceUsd: () => 3000 });
  const a = report(store).apyxOnchainArb;
  assert.equal(store.getCursor(main)?.status, 'ok');
  assert.equal(a.morphoStatus.pendingCount, 0);
  assert.equal(a.morphoStatus.closedInterestCostUsd, 1);
  assert.equal(a.morphoStatus.borrowedUsdc, 100);
  assert.equal(a.summary.feesUsd, 1, '无关借款的 Gas 也不归入目标');
});

test('普通交易重读缺失或方法和顺序变化时保留 Gas 和原证据', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const tx = { ...transfer(ETH.apxUsd, wallet, other, 1, 100), gasUsed: 100000, gasPrice: 1e10, methodId: '0x12345678' };
  let phase = 0;
  const opts = options(store, async url => {
    const action = new URL(String(url)).searchParams.get('action');
    if (action === 'getblocknobytime') return ok(12 + phase);
    const transactionIndex = phase === 3 ? 2 : 1;
    if (action === 'txlist') return ok(phase === 1 ? [] : [{ ...tx, transactionIndex,
      methodId: phase === 2 ? '0x87654321' : tx.methodId, gasPrice: phase === 4 ? 0 : tx.gasPrice }]);
    return ok(action === 'tokentx' ? [{ ...tx, transactionIndex }] : []);
  });
  for (; phase <= 5; phase++) {
    await syncWalletHistory({ ...opts, getEthPriceUsd: () => 3000 });
    assert.equal(store.getCursor(main)?.status, phase && phase < 5 ? 'error' : 'ok');
    const saved = store.walletEvents(main)[0]!;
    assert.equal(saved.ethGasEth, 0.001);
    assert.equal(saved.gasUsd, 3);
    assert.equal(saved.txIndex, 1);
    assert.equal(saved.methodId, tx.methodId);
  }
});

test('还款先满页，另一来源已读到的更远借款不能被空读冲掉', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const first = log('borrow', 1, 12, 1000e6, 1000n), last = log('borrow', 1002, 1, 100e6, 100n);
  const repayments = Array.from({ length: 1000 }, (_, i) => ({ ...log('repay', 2 + i, 10, 1e6, 1n), timeStamp: seconds(10) + i }));
  let phase = 0;
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(1100);
    if (q.get('topic0') === DEBT_TOPICS.borrow) return ok(phase === 0 ? [first, last] : phase === 1 ? [] : [last]);
    if (q.get('topic0') === DEBT_TOPICS.repay) return ok(repayments.filter(e => Number(e.blockNumber) >= Number(q.get('fromBlock'))));
    return ok([]);
  });
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(debt)?.cursorBlock, 1000);
  phase++;
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(debt)?.status, 'error');
  assert.equal(store.getCursor(debt)?.cursorBlock, 1000);
  assert.equal(store.historyResume(debt)?.boundaryKeys?.length, 2);
  phase++;
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(debt)?.status, 'ok');
  assert.equal(store.getCursor(debt)?.recordCount, 1002);
  assert.equal(report(store).apyxOnchainArb.morphoStatus.openDebtUsdc, 100);
});

test('LP 64 笔预算跨多轮截断，丢掉更远区块的普通交易时不越过它', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const flows = Array.from({ length: 129 }, (_, i) => ({
    ...transfer(ETH.apxUsd, wallet, ETH.uniV4PoolManager, i + 1, 1, 10), timeStamp: seconds(10) + i,
  }));
  const changes = Object.fromEntries(flows.map(r => [r.hash, [v4Change(1, 1)]]));
  let phase = 0;
  const opts = options(store, async (url, init) => {
    if (init?.method === 'POST') return rpc(init.body, changes);
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(200);
    if (q.get('action') === 'tokentx') return ok(flows.filter(e => e.blockNumber >= Number(q.get('startblock'))));
    if (q.get('action') === 'txlist' && (phase === 0 || phase === 3)) return ok([{ ...flows.at(-1), gasUsed: 100000, gasPrice: 1e10 }]);
    return ok([]);
  });
  for (const [block, status] of [[64, 'partial'], [128, 'partial'], [128, 'error'], [200, 'ok']]) {
    await syncWalletHistory(opts);
    assert.equal(store.getCursor(main)?.cursorBlock, block);
    assert.equal(store.getCursor(main)?.status, status);
    phase++;
  }
  assert.equal(store.walletEvents(main).at(-1)?.ethGasEth, 0.001);
});

function fullPage(start: number, normal: boolean) {
  return Array.from({ length: 1000 }, (_, i) => {
    const n = Math.max(start, 1) + i;
    const base = { hash: id(n), from: other, to: wallet, blockNumber: n, timeStamp: seconds(20) + n };
    return normal ? base : { ...base, contractAddress: other, tokenDecimal: 18, value: '1' };
  });
}

test('普通交易稍后补出同块序号，先读到的无序号转账仍能续读，已知值和拆单数量不能改', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  let phase = 0;
  const a = { ...transfer(ETH.apxUsd, other, wallet, 2001, 1, 1), transactionIndex: '' };
  const b = { ...a, hash: id(2002), transactionIndex: '3' };
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams, action = q.get('action');
    if (action === 'getblocknobytime') return ok(2100);
    if (action === 'txlist') {
      if (!phase) return ok(fullPage(Number(q.get('startblock')), true));
      return ok([fullPage(1999, true)[0], { ...a, transactionIndex: 1 }, { ...b, transactionIndex: phase === 1 ? 4 : 3 }]);
    }
    return ok(action === 'tokentx' ? phase === 2 ? [a, b] : [a, a, b] : []);
  });
  for (const expected of ['partial', 'error', 'error', 'ok']) {
    await syncWalletHistory(opts);
    assert.equal(store.getCursor(main)?.status, expected);
    assert.equal(store.getCursor(main)?.cursorBlock, phase === 3 ? 2100 : 1998);
    phase++;
  }
  assert.deepEqual(store.walletEvents(main).map(r => [r.txIndex, r.apxDelta]), [[1, 2], [3, 1]]);
});

test('空 methodId 按 input 识别，跨轮方法冲突或同笔两种方法不得入账，大小写不同的相同方法可续读', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const flow = transfer(ETH.apxUsd, other, wallet, 2001, 1, 1);
  let phase = 0;
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(2100);
    if (q.get('action') === 'tokentx') return ok(phase ? [fullPage(1999, false)[0], flow] : fullPage(Number(q.get('startblock')), false));
    if (q.get('action') === 'txlist') return ok([{ ...flow, methodId: phase >= 2 ? '0xaabbccdd' : '',
      input: phase === 0 ? '0xAABBCCDD00' : phase === 3 ? '0x' : '0x22222222' }]);
    return ok([]);
  });
  for (const expected of ['partial', 'error', 'error', 'ok']) {
    await syncWalletHistory(opts);
    assert.equal(store.getCursor(main)?.status, expected);
    assert.equal(store.getCursor(main)?.cursorBlock, phase === 3 ? 2100 : 1998);
    phase++;
  }
  assert.equal(store.walletEvents(main)[0]?.methodId, '0xaabbccdd');
});

test('同轮重叠块复核方法，第二页可补属性，拒绝覆盖已知方法', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const tx = { hash: id(1000), blockNumber: 1000, timeStamp: seconds(20) + 1000, from: other, to: wallet, methodId: '' };
  let conflict = true;
  const opts = options(store, async url => {
    const q = new URL(String(url)).searchParams;
    if (q.get('action') === 'getblocknobytime') return ok(1100);
    if (q.get('action') === 'tokentx') return ok([{ ...tx, value: '1', tokenDecimal: 18, contractAddress: ETH.apxUsd }]);
    if (q.get('action') !== 'txlist') return ok([]);
    if (q.get('startblock') === '0') return ok([...fullPage(0, true).slice(0, 999), { ...tx, input: '0x11111111' }]);
    return ok([{ ...tx, input: conflict ? '0x22222222' : '0x11111111', transactionIndex: 2 }]);
  });
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(main)?.status, 'error');
  assert.equal(store.getCursor(main)?.cursorBlock, 0);
  conflict = false;
  await syncWalletHistory(opts);
  assert.equal(store.getCursor(main)?.status, 'ok');
  assert.equal(store.walletEvents(main)[0]?.txIndex, 2);
  assert.equal(store.walletEvents(main)[0]?.methodId, '0x11111111');
});
