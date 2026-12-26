import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventTopic } from '../src/mev/codec.ts';
import { MORPHO_APY_USDC_MARKET_ID } from '../src/apyx/contracts.ts';
import { formatAnalyticsExport } from '../src/service/analytics/export.ts';
import { buildExternalArbReport } from '../src/service/analytics/external-arb/attribution.ts';
import { ETH_ARB_CONTRACTS as ETH, type EthereumSyncOptions } from '../src/service/analytics/external-arb/ethereum-sync.ts';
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
    if (phase >= 2) return ok([]);
    return ok(Array.from({ length: 1000 }, (_, i) => {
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
  assert.equal(store.getCursor(main)?.status, 'ok');
  assert.equal(store.getCursor(main)?.recordCount, 1998);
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
  assert.equal(bridgePairs(rows.map(r => r.chain === 'bsc' ? { ...r, walletHash: addressHash(other) } : r)).size, 0);
  bad = true;
  await syncWalletHistory(opts);
  assert.equal(report(store).apyxOnchainArb.unmatchedSellCount, 1);
  assert.equal(report(store).apyxOnchainArb.ccipIsolation.carriedCount, 1);
  store.deleteWatchWallet(w.id);
  for (const key of [main, debt, bsc]) {
    assert.equal(store.getCursor(key), null);
    assert.deepEqual(store.walletEvents(key), []);
  }
});
