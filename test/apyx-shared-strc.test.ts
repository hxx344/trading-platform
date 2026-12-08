import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { APYX_CONTRACTS, APYX_HEDGE_SYMBOL } from '../src/apyx/contracts.ts';
import { packCowOrderUid } from '../src/apyx/cow-eip712.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { hedgeAccountKey } from '../src/apyx/exec-types.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import type { OrderReport, OrderRequest } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
import { add, cmp, sub } from '../src/decimal.ts';
import {
  createFakeBinanceConnector, makeExecSnapshot, numericBlockHash, withTempDir,
  type FakeBinanceConnectorState,
} from './helpers/apyx-fixtures.ts';

const binding: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: '700131', accountMode: 'standard', credentialVersion: 1 };
const accountKey = hedgeAccountKey(binding)!;
const cowVault = '0x' + '31'.repeat(20);
const loopVault = '0x' + '42'.repeat(20);
const signal = new AbortController().signal;

// 两个引擎重启时保留交易所账本，远端持仓只按原单累计成交的增量变化。
function sharedBinance() {
  let time = 1_800_000_000_000;
  const now = () => time;
  const sleep = async (ms: number) => { time += ms; };
  const reports = new Map<string, OrderReport>();
  const unindexed = new Set<string>();
  const queries: Array<{ client: string; remote: string | null; accountId: string }> = [];
  const state: FakeBinanceConnectorState = { now, accountId: binding.accountId, bid: '100', ask: '100.01', shortQty: '0' };
  const { connector, placed } = createFakeBinanceConnector(state, {
    shortQtyUpdateMode: 'decimal', openOrderMode: 'raw', nativePositionShape: 'flash-loop', includeAccountBalance: true,
  });

  function fill(req: OrderRequest, cumulative: string, terminal: boolean, average = req.side === 'sell' ? state.bid! : state.ask!): OrderReport {
    const previous = reports.get(req.clientOrderId);
    assert.ok(!previous?.terminal);
    const delta = sub(cumulative, previous?.filledQuantity ?? '0');
    assert.ok(cmp(delta, '0') >= 0 && cmp(cumulative, req.quantity) <= 0);
    state.shortQty = req.side === 'sell' ? add(state.shortQty!, delta) : sub(state.shortQty!, delta);
    assert.ok(cmp(state.shortQty, '0') >= 0);
    const status = cmp(cumulative, req.quantity) === 0 ? 'filled' : 'expired';
    const report: OrderReport = {
      clientOrderId: req.clientOrderId, symbol: req.symbol, side: req.side, quantity: req.quantity,
      remoteId: previous?.remoteId ?? String(reports.size + 100), filledQuantity: cumulative,
      averagePrice: average, status: terminal ? status : 'partially-filled', terminal, updatedAt: now(),
    };
    reports.set(req.clientOrderId, report);
    state.openOrders = [...reports.values()].filter(r => !r.terminal)
      .map(({ symbol, clientOrderId, remoteId }) => ({ symbol, clientOrderId, remoteId }));
    return report;
  }

  let partialClose: string | null = null;
  state.placeHook = req => {
    assert.equal(req.symbol, APYX_HEDGE_SYMBOL);
    assert.equal(req.positionSide, 'short');
    assert.equal(req.reduceOnly, req.side === 'buy');
    assert.ok(!reports.has(req.clientOrderId));
    if (req.reduceOnly && partialClose !== null) {
      fill(req, partialClose, false);
      partialClose = null;
      return 'uncertain'; // 交易所已部分成交，客户端没有收到受理应答。
    }
    return fill(req, req.quantity, true);
  };
  let firstQuery: ((req: OrderRequest) => Promise<void>) | undefined;
  connector.query = async (account, req, opts) => {
    queries.push({ client: req.clientOrderId, remote: opts.remoteId ?? null, accountId: account.accountId });
    const wait = firstQuery;
    firstQuery = undefined;
    if (wait) await wait(req);
    return unindexed.has(req.clientOrderId) ? null : reports.get(req.clientOrderId) ?? null;
  };
  return {
    state, now, sleep, reports, unindexed, placed, queries, connector, fill,
    interruptNextClose(qty: string) {
      partialClose = qty;
      let entered!: (req: OrderRequest) => void;
      let release!: () => void;
      const queried = new Promise<OrderRequest>(resolve => { entered = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      firstQuery = async req => { entered(req); await released; };
      return { queried, release };
    },
  };
}

type Exchange = ReturnType<typeof sharedBinance>;
function openEngines(dir: string, exchange: Exchange) {
  const common = {
    dataDir: dir, binance: exchange.connector, binanceBinding: binding, now: exchange.now, sleep: exchange.sleep,
    l205Coordinator: createApyxL205Coordinator(), getMonitorSnapshot: () => makeExecSnapshot({ now: exchange.now() }),
    fetchImpl: async () => { throw new Error('离线 STRC 核账用例收到意外的 HTTP 请求'); }, log: () => {},
  };
  const cow = new ApyxExecEngine(common);
  const loop = new ApyxFlashLoopEngine(common);
  return { cow, loop, coordinator: common.l205Coordinator, close() { cow.close(); loop.close(); } };
}
type Engines = ReturnType<typeof openEngines>;

function recordCowFill(cow: ApyxExecEngine, side: 'buy_apx' | 'sell_apx', now: number, apxAmount = 1000n) {
  const buying = side === 'buy_apx';
  const validTo = Math.floor(now / 1000);
  const orderUid = packCowOrderUid(Buffer.alloc(32, buying ? 1 : 2), cowVault, validTo);
  const apx = (apxAmount * 10n ** 18n).toString();
  const usdc = (apxAmount * 900_000n).toString();
  const sellAmountRaw = buying ? usdc : apx;
  const buyAmountRaw = buying ? apx : usdc;
  assert.ok(cow.store.insertCowOrder({
    orderUid, owner: cowVault, mode: 'live', walletMode: 'vault', vaultAddress: cowVault, binanceAccountKey: accountKey,
    side, tierIndex: buying ? 0 : null, positionId: buying ? null : 'cow', status: 'open', validTo,
    sellToken: buying ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd, buyToken: buying ? APYX_CONTRACTS.apxUsd : APYX_CONTRACTS.usdc,
    sellAmountRaw, buyAmountRaw, executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
    limitPriceUsd: 0.9, anchorCrAtCreate: 1, discountPct: buying ? 10 : null, createdAt: now - 10_000, updatedAt: now, cancelRequestedAt: null, error: null,
  }));
  const claim = {
    orderUid, executedSellRaw: sellAmountRaw, executedBuyRaw: buyAmountRaw, updatedAt: now,
    finalized: { hash: numericBlockHash(100), anchorHash: numericBlockHash(105) },
  };
  if (buying) assert.ok(cow.store.claimBuyFillAndOpenPosition({ ...claim, positionId: 'cow', hedgeRatio: 0.8 }));
  else assert.ok(cow.store.claimSellFillAndRecordExit(claim));
}

function recordLoopOpen(loop: ApyxFlashLoopEngine, now: number) {
  loop.store.insertPosition({
    id: 'loop', mode: 'live', status: 'hedging', vaultAddress: loopVault, binanceAccountKey: accountKey,
    equityUsdc: 250, debtUsdc: 250, collateralApy: 500, equityUsdcRaw: '250000000', debtUsdcRaw: '250000000',
    collateralApyRaw: (500n * 10n ** 18n).toString(), borrowSharesRaw: '250000000', closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0',
    entryPriceUsdc: 1, entryAnchorCr: 1, entryVaultRate: 1, routerUsed: 'paraswap', openTxHash: null, closeTxHash: null,
    hedgeSymbol: APYX_HEDGE_SYMBOL, hedgeRatio: 0.8, targetHedgeQty: '0', hedgeQty: '0', unwoundHedgeQty: '0',
    hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null, createdAt: now, updatedAt: now, closedAt: null,
  });
}

async function openBoth({ cow, loop }: Engines, exchange: Exchange) {
  recordCowFill(cow, 'buy_apx', exchange.now());
  recordLoopOpen(loop, exchange.now());
  // 在第一个卖单交给交易所前让出一轮，使两个服务的冷启动确实交错。
  const originalPlace = exchange.connector.place;
  let sending = 0, maxSending = 0;
  exchange.connector.place = async (...args) => {
    sending++;
    maxSending = Math.max(maxSending, sending);
    try {
      await setImmediate();
      return await originalPlace(...args);
    } finally { sending--; }
  };
  try {
    await Promise.all([cow.recoverOnBoot(signal), loop.recoverOnBoot(signal)]);
  } finally { exchange.connector.place = originalPlace; }
  assert.equal(maxSending, 1);
  assert.equal(cow.store.getPosition('cow')!.status, 'hedged', cow.store.getPosition('cow')!.attentionReason ?? 'CoW');
  assert.equal(loop.store.getPosition('loop')!.status, 'hedged', loop.store.getPosition('loop')!.attentionReason ?? 'Morpho');
  assert.deepEqual(exchange.placed.map(req => [req.side, req.quantity]).sort(), [['sell', '4'], ['sell', '8']]);
  assert.equal(exchange.state.shortQty, '12');
}

function recordLoopSale(loop: ApyxFlashLoopEngine) {
  // 从卖出抵押物、归还债务后已落盘的仓位开始，重启入口会补平相应 STRC。
  const pos = loop.store.getPosition('loop')!;
  loop.store.updatePosition({
    ...pos, status: 'unwinding', closedCollateralApyRaw: pos.collateralApyRaw,
    repaidDebtUsdcRaw: pos.debtUsdcRaw, borrowSharesRaw: '0',
  });
}

const manualCowClose = (cow: ApyxExecEngine) =>
  cow.unwindPosition({ requestId: randomUUID(), positionId: 'cow', forceCloseShortOnly: true }, 'shared-strc-test');

function checkFills({ cow, loop }: Engines, exchange: Exchange, cowClosed: string, loopClosed: string) {
  const cowPos = cow.store.getPosition('cow')!, loopPos = loop.store.getPosition('loop')!;
  assert.deepEqual([cowPos.hedgedStrcQty, cowPos.unwoundStrcQty, loopPos.hedgeQty, loopPos.unwoundHedgeQty], ['8', cowClosed, '4', loopClosed]);
  const cowOrders = cow.store.listHedgesByPosition('cow'), loopOrders = loop.store.listHedgesByPosition('loop');
  const positions = [[cowOrders, '8', cowClosed, cowPos.hedgeFeeUsd], [loopOrders, '4', loopClosed, loopPos.hedgeFeeUsdc]] as const;
  for (const [orders, opened, closed, fee] of positions) {
    const sum = (role: 'hedge' | 'unwind') => orders.filter(h => h.role === role).reduce((qty, h) => add(qty, h.filledQty), '0');
    assert.deepEqual([sum('hedge'), sum('unwind')], [opened, closed]);
    assert.equal(Math.round(fee * 10_000), orders.reduce((total, h) => total + Math.round((h.feeUsd ?? 0) * 10_000), 0));
  }
  const orders = [...cowOrders, ...loopOrders];
  assert.deepEqual(orders.map(h => h.clientOrderId).sort(), exchange.placed.map(req => req.clientOrderId).sort());
  for (const h of orders) {
    const remote = exchange.reports.get(h.clientOrderId)!;
    assert.deepEqual([h.binanceAccountKey, h.remoteId, h.side, h.qty, h.filledQty, h.avgPrice],
      [accountKey, remote.remoteId, remote.side, remote.quantity, remote.filledQuantity, remote.averagePrice]);
  }
}

test('Morpho 平空部分成交且应答丢失时拦截 CoW 手动平空，两次重启按原单累计成交核清', async () => {
  await withTempDir('apyx-shared-strc-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      recordLoopSale(engines.loop);
      const gate = exchange.interruptNextClose('1');
      const auto = engines.loop.recoverOnBoot(signal);
      const pending = await Promise.race([gate.queried, auto.then(() => { throw new Error('Morpho 未复查部分成交原单'); })]);
      const manual = manualCowClose(engines.cow);
      try {
        await setImmediate();
        assert.deepEqual(exchange.placed.filter(req => req.reduceOnly), [pending]);
      } finally { gate.release(); }
      await Promise.all([auto, manual]);
      const id = pending.clientOrderId;
      assert.deepEqual(engines.loop.store.listUnsettledHedges().map(h => [h.clientOrderId, h.filledQty]), [[id, '1']]);
      assert.equal(engines.cow.store.getHedge(id), null);
      assert.equal(exchange.state.shortQty, '11');
      checkFills(engines, exchange, '0', '1');

      for (const [cumulative, average, terminal] of [['2', '100.02', false], ['4', '100.03', true]] as const) {
        engines.close();
        exchange.fill(pending, cumulative, terminal, average);
        const readsBefore = exchange.queries.length;
        engines = openEngines(dir, exchange);
        await Promise.all([engines.cow.recoverOnBoot(signal), engines.loop.recoverOnBoot(signal)]);
        const queries = exchange.queries.slice(readsBefore);
        assert.ok(queries.length > 0);
        for (const q of queries) assert.deepEqual(q, { client: id, remote: exchange.reports.get(id)!.remoteId, accountId: binding.accountId });
        assert.deepEqual(engines.loop.store.listUnsettledHedges().map(h => h.clientOrderId), terminal ? [] : [id]);
        assert.equal(engines.loop.store.getHedge(id)!.status === 'filled', terminal);
        assert.equal(engines.loop.store.getPosition('loop')!.unwindAvgPrice, average);
        if (!terminal) await manualCowClose(engines.cow);
        assert.equal(exchange.placed.length, 3);
        assert.equal(exchange.state.shortQty, sub('12', cumulative));
        checkFills(engines, exchange, '0', cumulative);
      }

      await manualCowClose(engines.cow);
      assert.deepEqual(exchange.placed.filter(req => req.reduceOnly).map(req => req.quantity), ['4', '8']);
      assert.equal(exchange.state.shortQty, '0');
      checkFills(engines, exchange, '8', '4');
    } finally { engines.close(); }
  });
});

test('同一账户发生 ADL 后 CoW 自动平空仅用本仓余额，重试不动 Morpho 剩余空仓', async () => {
  await withTempDir('apyx-shared-strc-adl-', async dir => {
    const exchange = sharedBinance();
    const engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      exchange.state.shortQty = sub(exchange.state.shortQty!, '3');
      recordCowFill(engines.cow, 'sell_apx', exchange.now());
      await engines.cow.recoverOnBoot(signal);
      await manualCowClose(engines.cow);
      assert.deepEqual(exchange.placed.filter(req => req.reduceOnly).map(req => req.quantity), ['5']);
      assert.equal(exchange.state.shortQty, '4');
      assert.notEqual(engines.cow.store.getPosition('cow')!.status, 'closed');
      assert.equal(engines.loop.store.getPosition('loop')!.status, 'hedged');
      checkFills(engines, exchange, '5', '0');
    } finally { engines.close(); }
  });
});

test('CoW 手动平空的 IOC 终态留下小于最小下单量的零头，重启后仍与 Morpho 净仓分别归属', async () => {
  await withTempDir('apyx-shared-strc-dust-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      const normal = exchange.state.placeHook!;
      exchange.state.placeHook = req => {
        exchange.state.placeHook = normal;
        return exchange.fill(req, '7.95', true); // 本用例 Binance 的 minQty 为 0.1，qtyStep 为 0.01。
      };
      await manualCowClose(engines.cow);
      assert.equal(exchange.state.shortQty, '4.05');
      engines.close();
      engines = openEngines(dir, exchange);
      await Promise.all([engines.cow.recoverOnBoot(signal), engines.loop.recoverOnBoot(signal)]);
      assert.equal(engines.cow.hedger.readLocalSubLedger(accountKey).ownNetShort, '0.05');
      assert.notEqual(engines.cow.store.getPosition('cow')!.status, 'closed');
      recordLoopSale(engines.loop);
      await engines.loop.recoverOnBoot(signal);
      assert.deepEqual(exchange.placed.filter(req => req.reduceOnly).map(req => req.quantity), ['8', '4']);
      assert.equal(exchange.state.shortQty, '0.05');
      checkFills(engines, exchange, '7.95', '4');
    } finally { engines.close(); }
  });
});

test('CoW 开空和 Morpho 平空两笔未知单的真实成交相抵，净仓相符仍逐个等待原单历史', async () => {
  await withTempDir('apyx-shared-strc-offset-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      recordLoopOpen(engines.loop, exchange.now());
      await engines.loop.recoverOnBoot(signal);
      assert.equal(exchange.state.shortQty, '4');
      recordCowFill(engines.cow, 'buy_apx', exchange.now(), 500n);
      recordLoopSale(engines.loop);

      // 还原升级前已发出的两笔未知单。两侧按原流程在 beforeSend 各写自己的库，然后交易所全成、应答丢失。
      const openId = 'apx-h1-0000000001', closeId = 'fl-u1-0000000002';
      const originalPlace = exchange.state.placeHook!;
      exchange.state.placeHook = req => { exchange.fill(req, req.quantity, true); return 'uncertain'; };
      for (const [clientOrderId, side] of [[openId, 'sell'], [closeId, 'buy']] as const) {
        const closing = side === 'buy';
        const req: OrderRequest = {
          clientOrderId, side, symbol: APYX_HEDGE_SYMBOL, positionSide: 'short', quantity: '4', type: 'limit',
          limitPrice: closing ? '100.25' : '99.75', reduceOnly: closing, timeInForce: 'ioc',
        };
        const store = closing ? engines.loop.store : engines.cow.store;
        await assert.rejects(exchange.connector.place(binding, req, {
          signal, beforeSend: () => store.upsertHedgeInflight({
            clientOrderId, binanceAccountKey: accountKey, positionId: closing ? 'loop' : 'cow', mode: 'live',
            role: closing ? 'unwind' : 'hedge', attempt: 1, symbol: req.symbol, side, positionSide: 'short', reduceOnly: closing,
            orderType: 'LIMIT_IOC', limitPrice: req.limitPrice, qty: req.quantity, filledQty: '0', avgPrice: null, feeUsd: null,
            status: 'inflight', remoteId: null, sentAt: exchange.now(), ackAt: null, error: null,
          }),
        }), { kind: 'uncertain' });
        exchange.unindexed.add(clientOrderId);
      }
      exchange.state.placeHook = originalPlace;
      assert.deepEqual(exchange.state.openOrders, []);
      assert.equal(exchange.state.shortQty, '4');
      await exchange.sleep(20_000); // 已超过 Binance 请求有效期；按客户号连续查无会启动后置账户核对。
      engines.close();
      engines = openEngines(dir, exchange);
      await Promise.all([engines.cow.recoverOnBoot(signal), engines.loop.recoverOnBoot(signal)]);
      for (const [store, id] of [[engines.cow.store, openId], [engines.loop.store, closeId]] as const) {
        assert.deepEqual(store.listUnsettledHedges().map(h => [h.clientOrderId, h.filledQty, h.remoteId]), [[id, '0', null]]);
        assert.ok(exchange.queries.filter(q => q.client === id && q.accountId === binding.accountId).length >= 2);
      }
      assert.equal(engines.cow.store.getPosition('cow')!.hedgedStrcQty, '0');
      assert.equal(engines.loop.store.getPosition('loop')!.unwoundHedgeQty, '0');

      exchange.unindexed.delete(openId);
      await engines.cow.recoverOnBoot(signal);
      await engines.loop.recoverOnBoot(signal);
      assert.equal(engines.cow.store.getHedge(openId)!.status, 'filled');
      assert.equal(engines.cow.store.getPosition('cow')!.hedgedStrcQty, '4');
      assert.deepEqual(engines.loop.store.listUnsettledHedges().map(h => h.clientOrderId), [closeId]);
      assert.equal(engines.loop.store.getPosition('loop')!.unwoundHedgeQty, '0');

      exchange.unindexed.delete(closeId);
      await engines.loop.recoverOnBoot(signal);
      assert.equal(engines.loop.store.getHedge(closeId)!.status, 'filled');
      assert.equal(engines.loop.store.getPosition('loop')!.unwoundHedgeQty, '4');
      assert.equal(engines.cow.store.getHedge(closeId), null);
      assert.equal(engines.loop.store.getHedge(openId), null);
      assert.equal(engines.cow.store.listUnsettledHedges().length + engines.loop.store.listUnsettledHedges().length, 0);
      assert.equal(exchange.placed.length, 3);
      await manualCowClose(engines.cow);
      assert.equal(engines.cow.store.getPosition('cow')!.unwoundStrcQty, '4');
      assert.equal(exchange.placed.length, 4);
      assert.equal(exchange.state.shortQty, '0');
    } finally { engines.close(); }
  });
});

test('原单仅在另一引擎的已认证快照出现过，重启后继续按交易所原号等终态', async () => {
  for (const owner of ['cow', 'loop'] as const) {
    await withTempDir('apyx-shared-strc-seen-', async dir => {
      const exchange = sharedBinance();
      let engines = openEngines(dir, exchange);
      try {
        await openBoth(engines, exchange);
        const id = owner === 'cow' ? 'apx-u1-acklost' : 'fl-u1-acklost';
        const req: OrderRequest = { clientOrderId: id, symbol: APYX_HEDGE_SYMBOL, side: 'buy',
          positionSide: 'short', reduceOnly: true, quantity: '1', type: 'limit', limitPrice: '100', timeInForce: 'ioc' };
        engines[owner].store.upsertHedgeInflight({ clientOrderId: id, positionId: owner, binanceAccountKey: accountKey,
          mode: 'live', role: 'unwind', attempt: 1, symbol: req.symbol, side: req.side, positionSide: 'short',
          reduceOnly: true, orderType: 'LIMIT_IOC', limitPrice: '100', qty: '1', filledQty: '0', avgPrice: null,
          feeUsd: null, status: 'inflight', remoteId: null, sentAt: exchange.now(), ackAt: null, error: null });
        const remoteId = exchange.fill(req, '0', false).remoteId;
        assert.ok(remoteId);
        const peer = owner === 'cow' ? 'loop' : 'cow';
        await engines.coordinator.verifyAccount({ engineId: peer === 'cow' ? 'cow' : 'flash_loop',
          binance: exchange.connector, binding, signal });
        assert.equal(engines[owner].store.getHedge(id)?.remoteId, remoteId);
        assert.equal(engines[peer].store.getHedge(id), null);

        exchange.fill(req, '0', true);
        exchange.unindexed.add(id);
        await exchange.sleep(20_000);
        engines.close();
        engines = openEngines(dir, exchange);
        await engines[owner].recoverOnBoot(signal);
        assert.deepEqual(engines[owner].store.listUnsettledHedges().map(h => h.clientOrderId), [id]);
        const reads = exchange.queries.filter(q => q.client === id);
        assert.ok(reads.length >= 2 && reads.every(q => q.remote === remoteId));
        exchange.unindexed.delete(id);
        await engines[owner].recoverOnBoot(signal);
        assert.equal(engines[owner].store.listUnsettledHedges().length, 0);
        assert.equal(exchange.placed.length, 2);
        assert.equal(exchange.state.shortQty, '12');
      } finally { engines.close(); }
    });
  }
});

test('Morpho 原单暂未核清时 CoW 保留已确认的现货成交，重启后完成该仓应有的对冲', async t => {
  for (const side of ['sell_apx', 'buy_apx'] as const) await t.test(side, async () => {
    await withTempDir('apyx-shared-strc-wait-', async dir => {
      const exchange = sharedBinance();
      let engines = openEngines(dir, exchange);
      try {
        if (side === 'sell_apx') await openBoth(engines, exchange);
        else {
          recordLoopOpen(engines.loop, exchange.now());
          await engines.loop.recoverOnBoot(signal);
        }
        recordLoopSale(engines.loop);
        const gate = exchange.interruptNextClose('1');
        const issuing = engines.loop.recoverOnBoot(signal);
        const pending = await Promise.race([gate.queried, issuing.then(() => { throw new Error('缺少循环贷原单'); })]);
        gate.release();
        await issuing;
        recordCowFill(engines.cow, side, exchange.now());
        const before = exchange.placed.length;
        await engines.cow.recoverOnBoot(signal);
        assert.equal(exchange.placed.length, before);

        engines.close();
        exchange.fill(pending, pending.quantity, true);
        engines = openEngines(dir, exchange);
        await engines.loop.recoverOnBoot(signal);
        await engines.cow.recoverOnBoot(signal);
        const pos = engines.cow.store.getPosition('cow')!;
        assert.deepEqual(exchange.placed.slice(before).map(o => [o.side, o.quantity]), [[side === 'sell_apx' ? 'buy' : 'sell', '8']], pos.attentionReason ?? pos.status);
        assert.equal(exchange.state.shortQty, side === 'sell_apx' ? '0' : '8');
        assert.equal(pos.unwoundStrcQty, side === 'sell_apx' ? '8' : '0');
        assert.equal(engines.loop.store.getPosition('loop')!.unwoundHedgeQty, '4');
      } finally { engines.close(); }
    });
  });
});

test('CoW 平空原单尚待终态时，已确认的循环贷开仓在核清后补上 STRC', async () => {
  await withTempDir('apyx-shared-strc-loop-wait-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      recordCowFill(engines.cow, 'buy_apx', exchange.now());
      await engines.cow.recoverOnBoot(signal);
      const gate = exchange.interruptNextClose('1');
      const closing = manualCowClose(engines.cow);
      const pending = await Promise.race([gate.queried, closing.then(() => { throw new Error('缺少 CoW 原平空单'); })]);
      gate.release();
      await closing;
      recordLoopOpen(engines.loop, exchange.now());
      const before = exchange.placed.length;
      await engines.loop.recoverOnBoot(signal);
      assert.equal(exchange.placed.length, before);
      engines.close();
      exchange.fill(pending, pending.quantity, true);
      engines = openEngines(dir, exchange);
      await engines.cow.recoverOnBoot(signal);
      await engines.loop.recoverOnBoot(signal);
      const pos = engines.loop.store.getPosition('loop')!;
      assert.deepEqual(exchange.placed.slice(before).map(o => [o.side, o.quantity]), [['sell', '4']], pos.attentionReason ?? pos.status);
      assert.equal(engines.cow.store.getPosition('cow')!.unwoundStrcQty, '8');
      assert.equal(pos.hedgeQty, '4');
      assert.equal(exchange.state.shortQty, '4');
    } finally { engines.close(); }
  });
});
