import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { APYX_CONTRACTS, APYX_HEDGE_SYMBOL } from '../src/apyx/contracts.ts';
import { packCowOrderUid } from '../src/apyx/cow-eip712.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { DEFAULT_APYX_EXEC_CONFIG, hedgeAccountKey } from '../src/apyx/exec-types.ts';
import { ApyxFlashLoopEngine, FlashLoopStrcHedger } from '../src/apyx/flash-loop-engine.ts';
import { DEFAULT_FLASH_LOOP_CONFIG } from '../src/apyx/flash-loop-types.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { apyxTradeRequests } from '../src/apyx/http.ts';
import { settleArchivedHedge } from '../src/apyx/settle-archived-hedge.ts';
import { OrderOwnerConflict, VenueError, verifyZeroFillCancellation, type OrderReport, type OrderRequest } from '../src/connector.ts';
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

for (const evidence of ['兄弟引擎读到受理号', '首笔成交入账', '无新证据'] as const) {
  test(`循环贷校时重试前${evidence}，只允许未受理的同一意图更新发送时间`, async () => {
    await withTempDir('apyx-retry-clock-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        recordLoopOpen(engines.loop, exchange.now());
        const place = exchange.connector.place, store = engines.loop.store;
        let client = '', remote: string | null = null, firstSent = 0;
        exchange.connector.place = async (acc, req, opts) => {
          opts.beforeSend();
          client = req.clientOrderId;
          const initial = store.getHedge(client)!;
          firstSent = initial.sentAt;
          if (evidence === '兄弟引擎读到受理号') {
            remote = exchange.fill(req, '0', false).remoteId;
            await engines.coordinator.verifyAccount({ engineId: 'cow', binance: exchange.connector, binding, signal });
            exchange.unindexed.add(client);
          } else if (evidence === '首笔成交入账') {
            store.saveHedgeAndAccruePosition({ ...initial, filledQty: '1', avgPrice: '100' }, exchange.now());
            exchange.state.shortQty = '1';
          }
          await exchange.sleep(500);
          return place(acc, req, opts); // 校时后再次触发 beforeSend
        };
        const result = await loopHedger(engines).hedgePosition('loop', DEFAULT_FLASH_LOOP_CONFIG, signal);
        const saved = store.getHedge(client)!;
        assert.ok(firstSent > 0);
        const retry = evidence === '无新证据';
        assert.equal(exchange.placed.length, retry ? 1 : 0);
        assert.equal(result.ok, retry);
        assert.equal(saved.sentAt, firstSent + (retry ? 500 : 0));
        if (!retry) {
          assert.equal(saved.remoteId, remote);
          assert.equal(saved.filledQty, evidence === '首笔成交入账' ? '1' : '0');
          assert.equal(saved.status, 'unknown');
          assert.ok(exchange.queries.length > 0 && exchange.queries.every(q => q.remote === remote));
        }
      } finally { engines.close(); }
    });
  });
}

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

function loopHedger(engines: Engines): FlashLoopStrcHedger {
  return (engines.loop as unknown as { hedger: FlashLoopStrcHedger }).hedger;
}

function oldFrozenUnwind(engines: Engines, exchange: Exchange, owner: 'cow' | 'loop', filled: string) {
  const clientOrderId = 'legacy-' + owner;
  const request: OrderRequest = { clientOrderId, quantity: owner === 'cow' ? '8' : '4', symbol: APYX_HEDGE_SYMBOL, side: 'buy',
    positionSide: 'short', reduceOnly: true, limitPrice: '101', type: 'limit', timeInForce: 'gtx' };
  const remote = exchange.fill(request, filled, true, '100');
  exchange.placed.push(request); // 升级前已发送的历史请求，同样纳入逐单对照。
  const error = `STRC 原单冻结，${clientOrderId} 受理或成交证据读写失败，已见累计下限 1，时标 ${exchange.now()}，禁止自动查撤和重发，须人工核对原单归属`;
  // 旧版独立冻结只有原行写入成功，元数据写入失败。
  engines[owner].store.insertHedge({ ...request, binanceAccountKey: accountKey, positionId: owner, mode: 'live', role: 'unwind',
    attempt: 1, orderType: 'LIMIT_GTX', qty: request.quantity, filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown',
    positionSide: 'short', remoteId: remote.remoteId, sentAt: exchange.now(), ackAt: null, error });
  return remote;
}

test('STRC 人工复核按两份原单分账，双冻结可分步核实，审计失败回滚，重启不重记', async () => {
  await withTempDir('apyx-manual-books-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      const cow = oldFrozenUnwind(engines, exchange, 'cow', '3');
      const loop = oldFrozenUnwind(engines, exchange, 'loop', '2');
      const sends = exchange.placed.length;
      const review = (owner: 'cow' | 'loop') => engines[owner].reviewStrc({
        ...engines[owner].stateView().frozenStrc![0]!, requestId: randomUUID(),
      }, 'audit');
      const prior = engines.cow.store.getPosition('cow')!;
      engines.cow.store.updatePosition({ ...prior, status: 'attention', attentionReason: 'STRC 原单冻结' });
      await assert.rejects(engines.cow.dismissPosition({ positionId: 'cow', requestId: randomUUID(), force: true, note: '已核对' }, 'audit'),
        { code: 'strc_frozen' });
      assert.match((await review('cow')).message, /先复核/);
      engines.close();
      engines = openEngines(dir, exchange);
      assert.equal((await review('loop')).settled, true);
      assert.equal(engines.loop.store.getHedge(loop.clientOrderId)?.filledQty, '2');
      assert.equal(engines.cow.store.getHedge(cow.clientOrderId)?.filledQty, '0');
      const store = engines.cow.store, set = store.setMeta.bind(store);
      store.setMeta = (key, value) => {
        if (key.startsWith('strc_review_audit:')) throw new Error('模拟审计落盘失败');
        set(key, value);
      };
      assert.match((await review('cow')).message, /落库失败/);
      assert.equal(store.getHedge(cow.clientOrderId)?.status, 'unknown');
      assert.equal(store.getPosition('cow')?.unwoundStrcQty, '0');
      store.setMeta = set;
      assert.equal((await review('cow')).settled, true);
      checkFills(engines, exchange, '3', '2');
      engines.close();
      engines = openEngines(dir, exchange);
      await Promise.all([engines.cow.recoverOnBoot(signal), engines.loop.recoverOnBoot(signal)]);
      checkFills(engines, exchange, '3', '2');
      assert.equal(exchange.placed.length, sends);
    } finally { engines.close(); }
  });
});

test('STRC 已归档旧仓不能绕过冻结，核清同号零余量后仍保留原归档', async () => {
  await withTempDir('apyx-manual-archived-', async dir => {
    const exchange = sharedBinance(), engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      const remote = oldFrozenUnwind(engines, exchange, 'cow', '8');
      const store = engines.cow.store;
      store.updatePosition({ ...store.getPosition('cow')!, status: 'closed', attentionReason: '人工核实归档：旧仓', closedAt: exchange.now() });
      assert.throws(() => settleArchivedHedge(store, Buffer.from(JSON.stringify({
        uid: binding.accountId, environment: 'mainnet', accountMode: 'standard', order: remote,
      }))), /冻结 STRC 原单/);
      const result = await engines.cow.reviewStrc({ ...engines.cow.stateView().frozenStrc![0]!, requestId: randomUUID() }, 'audit');
      assert.equal(result.settled, true, result.message);
      assert.equal(store.getPosition('cow')!.status, 'closed');
      assert.equal(store.getPosition('cow')!.attentionReason, '人工核实归档：旧仓');
      assert.equal(store.getPosition('cow')!.unwoundStrcQty, '8');
    } finally { engines.close(); }
  });
});

test('STRC 人工复核留存首读的新下限，遇到新旧异主反证时重启不放行', async () => {
  await withTempDir('apyx-manual-floor-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      const remote = oldFrozenUnwind(engines, exchange, 'cow', '3');
      const review = () => engines.cow.reviewStrc({ ...engines.cow.stateView().frozenStrc![0]!, requestId: randomUUID() }, 'audit');
      const store = engines.cow.store, set = store.setMeta.bind(store);
      store.setMeta = (key, value) => {
        if (key.startsWith('strc_review_read:')) {
          store.setMeta = set;
          throw new Error('一次留证写入失败');
        }
        set(key, value);
      };
      assert.match((await review()).message, /另行保存下限/);
      engines.close();
      engines = openEngines(dir, exchange);
      assert.equal(engines.cow.stateView().frozenStrc![0]!.floor, '3');
      exchange.connector.query = async () => ({ ...remote, filledQuantity: '2' });
      assert.match((await review()).message, /低于已见下限/);
      exchange.connector.query = async () => ({ ...remote, clientOrderId: 'other' });
      assert.match((await review()).message, /归属冲突/);
      engines.close();
      engines = openEngines(dir, exchange);
      exchange.connector.query = async () => { assert.fail('已确认冲突禁止继续核销'); };
      assert.match((await review()).message, /冲突/);
      assert.equal(engines.cow.store.getHedge(remote.clientOrderId)!.status, 'unknown');
      assert.equal(engines.cow.store.getPosition('cow')!.unwoundStrcQty, '0');
    } finally { engines.close(); }
  });
});

test('STRC 连续留证失败后跨重启保留新下限和异主反证，净仓吻合仍不能核销', async t => {
  for (const scenario of ['新下限', '异主', '备用也失败'] as const) {
    await t.test(scenario, () => withTempDir('apyx-review-guard-', async dir => {
      const owner = scenario === '异主' ? 'loop' : 'cow';
      const exchange = sharedBinance();
      let engines = openEngines(dir, exchange);
      try {
        await openBoth(engines, exchange);
        const remote = oldFrozenUnwind(engines, exchange, owner, '3');
        const engine = () => engines[owner];
        const row = () => engine().stateView().frozenStrc![0]!;
        const input = () => ({ ...row(), requestId: randomUUID() });
        const review = (body = input()) => engine().reviewStrc(body, 'review-session');
        const guard = 'strc_review_guard:' + remote.clientOrderId;
        const proof = 'strc_review_read:' + remote.clientOrderId;
        const store = engine().store, set = store.setMeta.bind(store);
        let reads = 0, failures = 0, guardBlocked = true;
        exchange.connector.query = async () => {
          reads++;
          assert.equal(JSON.parse(store.getMeta(guard)!).phase, 'reading');
          if (scenario === '异主') throw new OrderOwnerConflict('read-failed', '客户号冲突');
          return remote;
        };
        store.setMeta = (key, value) => {
          if (key === guard && guardBlocked) throw new Error('读取标记写入失败');
          if (key === proof) { failures++; throw new Error('连续留证失败'); }
          if (key === guard && scenario === '备用也失败' && reads > 0) throw new Error('备用写入失败');
          set(key, value);
        };
        assert.equal(row().floor, '1');
        assert.equal((await review()).settled, false);
        assert.equal(reads, 0, '未落盘读取标记不得查原单');
        guardBlocked = false;
        const original = input(), result = await review(original);
        assert.equal(result.settled, false);
        assert.equal(reads, 1);
        assert.equal(failures, 2, '首读后常规保存和独立重试均失败');
        assert.equal(store.getMeta(proof), null);
        assert.equal(JSON.parse(store.getMeta(guard)!).phase, scenario === '备用也失败' ? 'reading' : 'retained');
        engines.close();
        engines = openEngines(dir, exchange);
        exchange.state.shortQty = '10'; // 外部增了一股，恰好吻合错误的两股平空回报。
        exchange.connector.query = async () => { reads++; return { ...remote, filledQuantity: '2' }; };
        assert.deepEqual(await review(original), result);
        assert.equal(reads, 1);
        const lower = await review();
        assert.equal(lower.settled, false);
        assert.match(lower.message, scenario === '新下限' ? /低于已见下限/ : scenario === '异主' ? /冲突/ : /中断/);
        assert.equal(engine().store.getHedge(remote.clientOrderId)?.status, 'unknown');
        assert.equal(engine().store.getHedge(remote.clientOrderId)?.filledQty, '0');
        assert.equal(engines.cow.store.getPosition('cow')!.unwoundStrcQty, '0');
        assert.equal(engines.loop.store.getPosition('loop')!.unwoundHedgeQty, '0');
        if (scenario === '新下限') {
          assert.equal(row().floor, '3');
          exchange.state.shortQty = '9';
          exchange.connector.query = async () => remote;
          assert.equal((await review()).settled, true);
          assert.equal(engines.cow.store.getPosition('cow')!.unwoundStrcQty, '3');
          assert.equal(engine().store.getMeta(guard), null);
        } else {
          assert.equal(reads, 1, '冲突或读取中断不得再按旧证据查单解冻');
          assert.match(row().issue!, /冲突|中断/);
        }
        assert.equal(exchange.placed.length, 3);
      } finally { engines.close(); }
    }));
  }
});

test('STRC 复核中断和异主跨重启可确认人工接管，同证据仅登记一次且两账本仍阻断', async () => {
  await withTempDir('apyx-review-handoff-', async dir => {
    const exchange = sharedBinance();
    let engines = openEngines(dir, exchange);
    try {
      await openBoth(engines, exchange);
      const cow = oldFrozenUnwind(engines, exchange, 'cow', '3');
      const loop = oldFrozenUnwind(engines, exchange, 'loop', '2');
      const row = (owner: 'cow' | 'loop') => engines[owner].stateView().frozenStrc![0]!;
      const stale = row('cow');
      const guardKey = 'strc_review_guard:' + cow.clientOrderId;
      // 模拟查询前标记落盘、结果尚未写回就停机，另一引擎已记录明确异主。
      const guard = JSON.stringify({ phase: 'reading', requestId: randomUUID() });
      engines.cow.store.setMeta(guardKey, guard);
      exchange.connector.query = async () => ({ ...loop, clientOrderId: 'foreign-client' });
      const previous = { ...row('loop'), requestId: randomUUID() };
      const rejected = await engines.loop.reviewStrc(previous, 'manual');
      assert.match(rejected.message, /归属冲突/);
      engines.close();
      engines = openEngines(dir, exchange);
      let network = 0;
      const unexpected = async (): Promise<never> => { network++; throw new Error('接管不得调用交易所'); };
      exchange.connector.query = exchange.connector.place = exchange.connector.cancel = exchange.connector.account = unexpected;
      const mismatch = await engines.cow.reviewStrc({ ...stale, handoff: true, requestId: randomUUID() }, 'manual');
      assert.match(mismatch.message, /已变化/);
      assert.equal(row('cow').handedOffAt, undefined);
      assert.deepEqual(await engines.loop.reviewStrc(previous, 'manual'), rejected);
      await assert.rejects(engines.loop.reviewStrc({ ...previous, handoff: true }, 'manual'), { code: 'request_reused' });
      for (const owner of ['cow', 'loop'] as const) {
        const engine = () => engines[owner], frozen = row(owner);
        assert.match(frozen.issue!, owner === 'cow' ? /中断/ : /冲突/);
        const input = { ...frozen, handoff: true as const, requestId: randomUUID() };
        const auditKey = 'strc_review_handoff:' + frozen.expectedEvidence;
        const review = (requestId = input.requestId) => engine().reviewStrc({ ...input, requestId }, 'manual');
        const before = engine().store.getHedge(input.clientOrderId);
        const wrong = await engine().reviewStrc({ ...input, requestId: randomUUID(), positionId: 'other' }, 'manual');
        assert.match(wrong.message, /已变化/);
        assert.equal(engine().store.getMeta(auditKey), null);
        const [first, repeat, concurrent] = await Promise.all([review(), review(), review(randomUUID())]);
        assert.equal(first.settled, false);
        assert.equal(first.handoff, true);
        assert.match(first.message, /已登记人工接管/);
        assert.deepEqual(repeat, first);
        assert.match(concurrent.message, /本次证据已登记/);
        const audit = engine().store.getMeta(auditKey)!;
        const record = JSON.parse(audit);
        assert.equal(record.requestId, input.requestId);
        assert.equal(record.subject, 'manual');
        assert.equal(record.expectedEvidence, frozen.expectedEvidence);
        assert.deepEqual(record.order, before);
        assert.equal(engine().command(input.requestId, 'manual')?.referenceKind, 'apyx-strc-handoff');
        assert.equal(engine().command(input.requestId, 'different'), null);
        engines.close();
        engines = openEngines(dir, exchange);
        assert.deepEqual(await review(), first);
        assert.equal(row(owner).handedOffAt, record.at);
        assert.equal(row(owner).issue, frozen.issue);
        assert.equal(engine().store.getMeta(auditKey), audit);
        assert.equal(engine().store.getMeta('strc_review_audit:' + input.clientOrderId), null);
        assert.deepEqual(engine().store.getHedge(input.clientOrderId), before);
        assert.equal(engines.cow.store.getMeta(guardKey), guard);
      }
      for (const engineId of ['cow', 'flash_loop'] as const) {
        const check = engines.coordinator.evaluateAccountSnapshot({
          engineId, accountKey, snapshot: { venue: 'binance', accountId: binding.accountId, positionModes: { STRCUSDT: 'one-way' },
            openOrders: [], positions: [{ symbol: APYX_HEDGE_SYMBOL, side: 'short', quantity: '12' }], receivedAt: exchange.now() },
        });
        assert.equal(check.driftKind, 'peer_unsettled');
      }
      assert.equal(engines.cow.store.getPosition('cow')!.unwoundStrcQty, '0');
      assert.equal(engines.loop.store.getPosition('loop')!.unwoundHedgeQty, '0');
      assert.equal(network, 0);
    } finally { engines.close(); }
  });
});

for (const owner of ['cow', 'loop'] as const) {
  test(`${owner} 首个终态成交事务回滚，查无、旧正量和更低累计都不得清账`, async () => {
    await withTempDir('apyx-shared-rollback-', async dir => {
      const exchange = sharedBinance();
      let engines = openEngines(dir, exchange);
      const store = () => engines[owner].store;
      const recover = () => (owner === 'cow' ? engines.cow.hedger : loopHedger(engines)).recoverUnsettledHedges(signal);
      const quantity = () => owner === 'cow' ? engines.cow.store.getPosition(owner)!.hedgedStrcQty : engines.loop.store.getPosition(owner)!.hedgeQty;
      try {
        if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now(), 500n);
        else recordLoopOpen(engines.loop, exchange.now());
        const [table, field] = owner === 'cow' ? ['apyx_positions', 'hedged_strc_qty'] : ['fl_positions', 'hedge_qty'];
        store().db.exec(`CREATE TEMP TRIGGER simulate_failure BEFORE UPDATE OF ${field} ON ${table}
          WHEN NEW.${field} <> OLD.${field} BEGIN SELECT RAISE(ABORT, '模拟仓位写入失败'); END`);
        const failed = owner === 'cow'
          ? await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
          : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
        assert.equal(failed.ok, false);
        assert.match(failed.attentionReason ?? '', /模拟仓位写入失败/);
        assert.equal(exchange.placed.length, 1);
        const { clientOrderId } = exchange.placed[0]!;
        const report = exchange.reports.get(clientOrderId)!;
        assert.equal(report.filledQuantity, '4'); // 500 × 0.8 ÷ 100
        assert.equal(quantity(), '0');
        exchange.unindexed.add(clientOrderId);
        exchange.state.shortQty = '0';
        await exchange.sleep(60_000);
        engines.close();
        engines = openEngines(dir, exchange);
        assert.equal((await recover()).settled, 0, '原单已受理，连续查无与净仓吻合不能推翻受理证据');
        assert.equal(store().listUnsettledHedges()[0]?.remoteId, report.remoteId);
        assert.ok(exchange.queries.length >= 2);
        assert.ok(exchange.queries.every(q => q.client === clientOrderId && q.remote === report.remoteId));
        exchange.unindexed.delete(clientOrderId);
        for (const [delta, qty] of [[-1, '4'], [1, '0'], [2, '2']] as const) {
          exchange.reports.set(clientOrderId, { ...report, updatedAt: report.updatedAt + delta, filledQuantity: qty,
            averagePrice: qty === '0' ? null : report.averagePrice, status: qty === '4' ? 'filled' : 'canceled' });
          assert.equal((await recover()).settled, 0);
          assert.equal(quantity(), '0');
        }
        engines.close();
        engines = openEngines(dir, exchange);
        exchange.reports.set(clientOrderId, { ...report, updatedAt: exchange.now() });
        exchange.state.shortQty = '4';
        assert.equal((await recover()).settled, 1);
        assert.equal((await recover()).checked, 0);
        assert.equal(quantity(), '4');
        assert.equal(exchange.placed.length, 1);
        assert.equal(store().getMeta('strc_evidence:' + clientOrderId), null);
      } finally { engines.close(); }
    });
  });

  for (const phase of ['中止撤单', '原号查询', '首次终态'] as const) {
    for (const fault of ['getHedge', 'getMeta', 'setMeta'] as const) {
      test(`${owner} ${phase}取得首号后 ${fault} 故障，独立冻结且重启不查撤不重发`, async () => {
        await withTempDir('apyx-first-proof-fault-', async dir => {
          const exchange = sharedBinance();
          let engines = openEngines(dir, exchange);
          try {
            const cancel = phase === '中止撤单';
            if (cancel) {
              await openBoth(engines, exchange);
              if (owner === 'cow') recordCowFill(engines.cow, 'sell_apx', exchange.now());
              else recordLoopSale(engines.loop);
              exchange.state.ask = '100.05';
              Object.assign(exchange.connector.capabilities, { postOnly: true, cancelable: true });
            } else if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now(), 500n);
            else recordLoopOpen(engines.loop, exchange.now());
            const stop = new AbortController();
            let failed = false, inTransaction = false, rollbackRemote: string | null | undefined;
            let report!: OrderReport, sends = 0, queries = 0, cancels = 0;
            const store = () => engines[owner].store;
            const failOnce = () => {
              const ledger = store(), original = ledger[fault].bind(ledger);
              const key = 'strc_evidence:' + report.clientOrderId;
              Object.defineProperty(ledger, fault, { configurable: true, value: (id: string, value: string | null) => {
                if (!failed && id === (fault === 'getHedge' ? report.clientOrderId : key)) {
                  failed = true;
                  inTransaction = ledger.db.isTransaction;
                  throw new Error('模拟证据读写故障');
                }
                if (fault === 'setMeta' && id === key && rollbackRemote === undefined) {
                  rollbackRemote = ledger.getHedge(report.clientOrderId)?.remoteId;
                }
                return original(id, value);
              } });
            };
            exchange.connector.place = async (_binding, req, opts) => {
              opts.beforeSend();
              sends++;
              const before = exchange.state.shortQty;
              report = exchange.fill(req, cancel ? '0' : req.quantity, true);
              if (cancel) report = { ...report, status: 'canceled', averagePrice: null };
              exchange.state.shortQty = before; // 持仓接口暂未反映成交
              if (phase === '首次终态') { failOnce(); return report; }
              if (cancel) stop.abort();
              throw new VenueError('uncertain', '创建回报丢失');
            };
            exchange.connector.cancel = async (_binding, _req, opts) => {
              cancels++;
              opts.beforeSend();
              failOnce();
              opts.onCancelEvidence?.(report);
              return { ...report, status: 'acknowledged', terminal: false };
            };
            exchange.connector.query = async () => {
              queries++;
              if (phase === '原号查询' && queries === 1) { failOnce(); return report; }
              return null;
            };
            const result = owner === 'cow'
              ? cancel ? await engines.cow.hedger.unwindShort(owner, DEFAULT_APYX_EXEC_CONFIG, stop.signal, { preferMaker: true })
                : await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
              : cancel ? await loopHedger(engines).unwindTo(owner, '4', DEFAULT_FLASH_LOOP_CONFIG, stop.signal, undefined, false)
                : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
            assert.equal(result.ok, false);
            assert.ok(failed);
            assert.equal(store().getHedge(report.clientOrderId)?.remoteId, report.remoteId);
            assert.equal(store().getHedge(report.clientOrderId)?.filledQty, '0');
            assert.match(store().getHedge(report.clientOrderId)?.error ?? '', /冻结/);
            if (fault === 'setMeta') {
              assert.equal(inTransaction, true);
              assert.equal(rollbackRemote, null, '元数据失败后首号必须与下限一起回滚，再单独写冻结');
            }
            await exchange.sleep(60_000);
            engines.close();
            engines = openEngines(dir, exchange);
            const hedger = owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
            assert.equal((await hedger.recoverUnsettledHedges(signal)).settled, 0);
            const stored = store().getHedge(report.clientOrderId)!;
            assert.equal(stored.status, 'unknown');
            assert.equal(stored.remoteId, report.remoteId);
            const meta = JSON.parse(store().getMeta('strc_evidence:' + report.clientOrderId)!);
            assert.equal(meta.floor.filledQuantity, report.filledQuantity);
            assert.equal(meta.floor.updatedAt, report.updatedAt);
            assert.deepEqual([sends, queries, cancels], [1, phase === '原号查询' ? 1 : 0, cancel ? 1 : 0]);
          } finally { engines.close(); }
        });
      });
    }
  }

  for (const fault of ['首次短事务', '首次读原单', '查询读元数据', '查询写元数据', '查询异主', '首次异号', '撤单临发冻结变化'] as const) {
    test(`${owner} 活动 GTX 留证失败（${fault}），仅本轮同号同主可尽责撤一次且保留冻结`, async () => {
      await withTempDir('apyx-active-gtx-', async dir => {
        const exchange = sharedBinance();
        let engines = openEngines(dir, exchange);
        try {
          await openBoth(engines, exchange);
          if (owner === 'cow') recordCowFill(engines.cow, 'sell_apx', exchange.now());
          else recordLoopSale(engines.loop);
          exchange.state.ask = '100.05';
          Object.assign(exchange.connector.capabilities, { postOnly: true, cancelable: true });
          const store = () => engines[owner].store;
          const query = fault.startsWith('查询');
          const conflict = fault === '查询异主' || fault === '首次异号';
          const guarded = !conflict && fault !== '撤单临发冻结变化';
          let client = '', sends = 0, queries = 0, attempts = 0, failed = false;
          let working!: OrderReport;
          const canceled: Array<[string, string, string | null | undefined, boolean]> = [];
          const key = () => 'strc_evidence:' + client;
          function injectFailure() {
            const ledger = store();
            const method = fault === '首次读原单' ? 'getHedge' : fault === '查询读元数据' ? 'getMeta'
              : fault === '查询写元数据' ? 'setMeta' : 'tx';
            const original = ledger[method].bind(ledger);
            Object.defineProperty(ledger, method, { configurable: true, value: (...args: unknown[]) => {
              if (!failed && (method === 'tx' || args[0] === (method === 'getHedge' ? client : key()))) {
                failed = true;
                throw new Error('模拟活动单留证失败');
              }
              return Reflect.apply(original, ledger, args);
            } });
          }
          exchange.connector.place = async (_binding, req, opts) => {
            opts.beforeSend();
            sends++;
            client = req.clientOrderId;
            working = { clientOrderId: client, symbol: req.symbol, side: req.side, quantity: req.quantity,
              remoteId: '508', filledQuantity: '1', averagePrice: '100', status: 'partially-filled', terminal: false, updatedAt: exchange.now() };
            if (query || fault === '首次异号') {
              const id = query ? '508' : '507';
              if (owner === 'cow') engines.cow.store.rememberHedgeRemoteId(client, accountKey, id);
              else engines.loop.store.rememberHedgeRemoteId(accountKey, client, id);
            }
            if (query) throw new VenueError('uncertain', '未收到创建回报');
            injectFailure();
            return working;
          };
          exchange.connector.query = async () => {
            queries++;
            if (queries !== 1) return null;
            if (fault === '查询异主') return { ...working, clientOrderId: 'someone-else' };
            injectFailure();
            return working;
          };
          exchange.connector.cancel = async (account, req, opts) => {
            attempts++;
            if (fault === '撤单临发冻结变化') {
              const meta = JSON.parse(store().getMeta(key())!);
              store().setMeta(key(), JSON.stringify({ ...meta, blocked: '另一引擎发现原号异主' }));
            }
            opts.beforeSend();
            canceled.push([account.accountId, req.clientOrderId, opts.remoteId, opts.signal !== signal && !opts.signal.aborted]);
            const receipt: OrderReport = { ...working, status: 'canceled', terminal: true, filledQuantity: '0',
              averagePrice: null, updatedAt: working.updatedAt + 2 };
            return verifyZeroFillCancellation(receipt, async () => ({ ...working, filledQuantity: '2', updatedAt: working.updatedAt + 1 }), opts.onCancelEvidence);
          };
          const result = owner === 'cow'
            ? await engines.cow.hedger.unwindShort(owner, DEFAULT_APYX_EXEC_CONFIG, signal, { preferMaker: true })
            : await loopHedger(engines).unwindTo(owner, '4', DEFAULT_FLASH_LOOP_CONFIG, signal, undefined, false);
          assert.equal(result.ok, false);
          assert.equal(failed, fault !== '查询异主');
          assert.equal(attempts, conflict ? 0 : 1);
          assert.deepEqual(canceled, guarded ? [[binding.accountId, client, '508', true]] : []);
          await exchange.sleep(60_000);
          engines.close();
          engines = openEngines(dir, exchange);
          const hedger = owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
          assert.equal((await hedger.recoverUnsettledHedges(signal, owner)).settled, 0);
          assert.deepEqual([sends, queries, attempts], [1, query ? 1 : 0, conflict ? 0 : 1]);
          const saved = store().getHedge(client)!;
          assert.equal(saved.remoteId, fault === '首次异号' ? '507' : '508');
          assert.equal(saved.status, 'unknown');
          assert.equal(saved.filledQty, '0');
          assert.match(saved.error ?? '', /冻结/);
          const evidence = JSON.parse(store().getMeta(key())!);
          assert.equal(evidence.remoteId, saved.remoteId);
          if (guarded) {
            assert.equal(evidence.floor.updatedAt, working.updatedAt + 2);
            assert.equal(evidence.floor.filledQuantity, '2');
          } else if (conflict) assert.equal(evidence.floor, undefined);
          else assert.match(evidence.blocked, /异主/);
        } finally { engines.close(); }
      });
    });
  }

  test(`${owner} 首次终态与已知首号冲突时保留第一编号，重启不再自动查询或计账`, async () => {
    await withTempDir('apyx-early-original-', async dir => {
      const exchange = sharedBinance();
      let engines = openEngines(dir, exchange);
      try {
        if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now(), 500n);
        else recordLoopOpen(engines.loop, exchange.now());
        let client = '', attempts = 0;
        exchange.connector.place = async (_binding, req, opts) => {
          opts.beforeSend();
          attempts++;
          client = req.clientOrderId;
          if (owner === 'cow') engines.cow.store.rememberHedgeRemoteId(client, accountKey, '507');
          else engines.loop.store.rememberHedgeRemoteId(accountKey, client, '507');
          return { ...exchange.fill(req, req.quantity, true), remoteId: '508' };
        };
        const result = owner === 'cow'
          ? await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
          : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
        assert.equal(result.ok, false);
        await exchange.sleep(60_000);
        engines.close();
        engines = openEngines(dir, exchange);
        const hedger = owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
        assert.equal((await hedger.recoverUnsettledHedges(signal)).settled, 0);
        const saved = engines[owner].store.getHedge(client)!;
        assert.equal(saved.remoteId, '507');
        assert.equal(saved.filledQty, '0');
        assert.match(saved.error ?? '', /冻结/);
        assert.deepEqual([attempts, exchange.queries.length], [1, 0]);
      } finally { engines.close(); }
    });
  });

  test(`${owner} IOC 首次非终态的时标也阻止较旧的成交和较低的清零终态`, async () => {
    await withTempDir('apyx-ioc-earlier-', async dir => {
      const exchange = sharedBinance();
      let engines = openEngines(dir, exchange);
      try {
        if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now());
        else recordLoopOpen(engines.loop, exchange.now());
        let request!: OrderRequest, latest!: OrderReport, sends = 0;
        const store = () => engines[owner].store;
        const recover = () => (owner === 'cow' ? engines.cow.hedger : loopHedger(engines)).recoverUnsettledHedges(signal, owner);
        exchange.connector.place = async (_binding, req, opts) => {
          opts.beforeSend();
          sends++;
          request = req;
          const live = exchange.fill(req, '0', false);
          exchange.state.openOrders = [];
          latest = { ...live, terminal: true, status: 'filled', filledQuantity: req.quantity, updatedAt: live.updatedAt - 1 };
          return { ...live, status: 'new', averagePrice: null };
        };
        exchange.connector.query = async () => latest;
        const result = owner === 'cow'
          ? await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
          : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
        assert.equal(request.timeInForce, 'ioc');
        assert.equal(result.ok, false);
        assert.equal(store().getHedge(request.clientOrderId)!.filledQty, '0');
        engines.close();
        engines = openEngines(dir, exchange);
        latest = { ...latest, terminal: true, status: 'canceled', filledQuantity: '0', averagePrice: null, updatedAt: exchange.now() };
        assert.equal((await recover()).settled, 0);
        assert.equal(store().getHedge(request.clientOrderId)!.filledQty, '0');
        latest = exchange.fill(request, request.quantity, true);
        assert.equal((await recover()).settled, 1);
        assert.equal(store().getHedge(request.clientOrderId)!.filledQty, request.quantity);
        assert.equal(sends, 1);
      } finally { engines.close(); }
    });
  });

  for (const phase of ['中止撤单', '普通撤单', '恢复撤单', '直接查单'] as const) {
    test(`${owner} GTX ${phase}遇到原号异主，首号和冻结跨重启保留`, async () => {
      await withTempDir('apyx-owner-conflict-', async dir => {
        const exchange = sharedBinance();
        let engines = openEngines(dir, exchange);
        try {
          await openBoth(engines, exchange);
          if (owner === 'cow') recordCowFill(engines.cow, 'sell_apx', exchange.now());
          else recordLoopSale(engines.loop);
          exchange.state.ask = '100.05';
          Object.assign(exchange.connector.capabilities, { postOnly: true, cancelable: true });
          const stop = new AbortController();
          let client = '', firstId = '', sends = 0, queries = 0, cancels = 0;
          let beforeGet: string | null = null;
          const store = () => engines[owner].store;
          const hedger = () => owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
          const recover = () => hedger().recoverUnsettledHedges(signal, owner);
          exchange.connector.place = async (_binding, req, opts) => {
            opts.beforeSend();
            sends++;
            client = req.clientOrderId;
            const live = exchange.fill(req, '0', false);
            firstId = live.remoteId;
            exchange.state.openOrders = [];
            if (phase === '中止撤单' || phase === '直接查单') {
              if (phase === '中止撤单') stop.abort();
              throw new VenueError('uncertain', '未收到创建回报');
            }
            return { ...live, status: 'new', averagePrice: null };
          };
          exchange.connector.query = async (_binding, req) => {
            queries++;
            if (phase === '直接查单' && queries === 1) throw new OrderOwnerConflict('read-failed', '异主');
            if (phase === '恢复撤单' && queries === 1) return exchange.reports.get(req.clientOrderId)!;
            return null;
          };
          exchange.connector.cancel = async (_binding, req, opts) => {
            cancels++;
            if (phase === '恢复撤单' && cancels === 1) {
              stop.abort();
              throw new VenueError('uncertain', '中断');
            }
            const receipt: OrderReport = { ...exchange.reports.get(client)!, averagePrice: null, status: 'canceled', terminal: true, updatedAt: exchange.now() };
            return verifyZeroFillCancellation(receipt, async () => {
              beforeGet = store().getHedge(req.clientOrderId)!.remoteId;
              if (phase === '普通撤单') {
                // 已收到 DELETE 证据，同号异主抛出时不能依赖第二次读库才能冻结。
                const ledger = store(), read = ledger.getMeta.bind(ledger);
                ledger.getMeta = key => {
                  if (key === 'strc_evidence:' + client) throw new Error('模拟读取元数据失败');
                  return read(key);
                };
              }
              throw new OrderOwnerConflict('read-failed', '异主');
            }, opts.onCancelEvidence);
          };
          const result = owner === 'cow'
            ? await engines.cow.hedger.unwindShort(owner, DEFAULT_APYX_EXEC_CONFIG, stop.signal, { preferMaker: true })
            : await loopHedger(engines).unwindTo(owner, '4', DEFAULT_FLASH_LOOP_CONFIG, stop.signal, undefined, false);
          assert.equal(result.ok, false);
          if (phase === '恢复撤单') assert.equal((await recover()).settled, 0);
          if (phase !== '直接查单') assert.equal(beforeGet, firstId);
          assert.equal(queries, phase === '恢复撤单' || phase === '直接查单' ? 1 : 0);
          assert.equal(cancels, phase === '恢复撤单' ? 2 : phase === '直接查单' ? 0 : 1);
          assert.equal(sends, 1);
          const counts = [queries, cancels, sends];
          for (let i = 0; i < 2; i++) {
            await exchange.sleep(60_000);
            engines.close();
            engines = openEngines(dir, exchange);
            assert.equal((await recover()).settled, 0);
            assert.deepEqual([queries, cancels, sends], counts);
            const saved = store().getHedge(client)!;
            assert.equal(saved.status, 'unknown');
            assert.equal(saved.remoteId, phase === '直接查单' ? null : firstId);
            assert.match(saved.error ?? '', /冻结/);
            assert.equal(store().rejectUncreatedHedge({ ...saved, binanceAccountKey: accountKey, remoteId: null, status: 'rejected' }), false);
            assert.throws(() => store().saveHedgeAndAccruePosition({ ...saved, binanceAccountKey: accountKey, status: 'canceled' }, exchange.now()), /冻结/);
          }
        } finally { engines.close(); }
      });
    });
  }

  for (const writeFails of [false, true]) {
    test(`${owner} GTX 旧正量只抬高下限，${writeFails ? '回调写库失败仍冻结' : '低累计、旧终态、零量和 ACK 都不能清账'}`, async () => {
      await withTempDir('apyx-stale-limit-', async dir => {
        const exchange = sharedBinance();
        let engines = openEngines(dir, exchange);
        try {
          await openBoth(engines, exchange);
          if (owner === 'cow') recordCowFill(engines.cow, 'sell_apx', exchange.now());
          else recordLoopSale(engines.loop);
          exchange.state.ask = '100.05';
          Object.assign(exchange.connector.capabilities, { postOnly: true, cancelable: true });
          const stop = new AbortController();
          let issued!: OrderRequest, receipt!: OrderReport, sends = 0, cancels = 0, reads = 0, failed = false;
          const store = () => engines[owner].store;
          const closed = () => owner === 'cow' ? engines.cow.store.getPosition(owner)!.unwoundStrcQty : engines.loop.store.getPosition(owner)!.unwoundHedgeQty;
          const recover = () => (owner === 'cow' ? engines.cow.hedger : loopHedger(engines)).recoverUnsettledHedges(signal, owner);
          exchange.connector.place = async (_binding, req, opts) => {
            opts.beforeSend();
            sends++;
            issued = req;
            receipt = { ...exchange.fill(req, '0', false), averagePrice: null, status: 'canceled', terminal: true };
            exchange.state.openOrders = [];
            stop.abort();
            throw new VenueError('uncertain', '未收到创建回报');
          };
          exchange.connector.cancel = async (_binding, _req, opts) => {
            cancels++;
            return verifyZeroFillCancellation(receipt, async () => {
              if (writeFails) {
                const ledger = store(), setMeta = ledger.setMeta.bind(ledger);
                ledger.setMeta = (key, value) => {
                  if (!failed && key.startsWith('strc_evidence:')) {
                    failed = true;
                    throw new Error('模拟证据落库中断');
                  }
                  setMeta(key, value);
                };
              }
              return { ...receipt, filledQuantity: '2', averagePrice: '100', updatedAt: receipt.updatedAt - 1 };
            }, opts.onCancelEvidence);
          };
          if (owner === 'cow') await engines.cow.hedger.unwindShort(owner, DEFAULT_APYX_EXEC_CONFIG, stop.signal, { preferMaker: true });
          else await loopHedger(engines).unwindTo(owner, '4', DEFAULT_FLASH_LOOP_CONFIG, stop.signal, undefined, false);
          assert.equal(failed, writeFails);
          const key = 'strc_evidence:' + issued.clientOrderId;
          const saved = store().getHedge(issued.clientOrderId)!;
          assert.equal(saved.remoteId, receipt.remoteId);
          assert.equal(saved.status, 'unknown');
          assert.equal(closed(), '0');
          assert.match(store().getMeta(key) ?? '', /"filledQuantity":"2"/);
          assert.throws(() => store().saveHedgeAndAccruePosition({
            ...saved, binanceAccountKey: accountKey, status: 'canceled', filledQty: '0', error: null,
          }, exchange.now()), /冻结|证据下限/);
          let reply = receipt;
          exchange.connector.query = async (_binding, _req, opts) => {
            reads++;
            assert.equal(opts.remoteId, receipt.remoteId);
            return reply;
          };
          await exchange.sleep(60_000);
          engines.close();
          engines = openEngines(dir, exchange);
          if (writeFails) {
            assert.equal((await recover()).settled, 0);
            assert.equal(reads, 0);
            assert.match(store().getHedge(issued.clientOrderId)!.error ?? '', /冻结/);
            const review = () => engines[owner].stateView().frozenStrc![0]!;
            const input = () => ({ ...review(), requestId: randomUUID() });
            const check = (i = input()) => engines[owner].reviewStrc(i, 'manual-session');
            assert.equal(review().floor, '2');
            assert.equal(review().issue, null);
            const stale = input();
            assert.match((await check(stale)).message, /低于已见下限/);
            assert.equal(closed(), '0');
            const id = exchange.state.accountId;
            exchange.state.accountId = 'wrong-user';
            const beforeReads = reads;
            assert.match((await check()).message, /账户/);
            assert.equal(reads, beforeReads);
            exchange.state.accountId = id;
            reply = exchange.fill(issued, '3', true, issued.limitPrice!);
            exchange.state.shortQty = '12';
            assert.match((await check()).message, /明细合计/);
            assert.equal(review().floor, '3');
            assert.equal(closed(), '0');
            assert.match(store().getHedge(issued.clientOrderId)!.error ?? '', /冻结/);
            engines.close();
            engines = openEngines(dir, exchange);
            assert.equal(review().floor, '3');
            exchange.state.shortQty = '9';
            const first = input(), second = input();
            const results = await Promise.all([check(first), check(first), check(second)]);
            assert.equal(results[0].settled, true, results[0].message);
            assert.deepEqual(results[0], results[1]);
            assert.equal(results[2].settled, false);
            assert.equal(closed(), '3');
            assert.equal(store().getMeta(key), null);
            assert.match(store().getMeta('strc_review_audit:' + issued.clientOrderId)!, /已见累计下限 2/);
            const projection = apyxTradeRequests(engines.cow, engines.loop);
            const query = { operation: owner === 'cow' ? 'review-strc' : 'fl-review-strc', requestId: first.requestId, domain: 'apyx' as const };
            assert.equal((await projection.read(query, { subject: 'other-session', signal })).state, 'unknown');
            assert.equal((await projection.read(query, { subject: 'manual-session', signal })).state, 'accepted');
            const after = reads;
            engines.close();
            engines = openEngines(dir, exchange);
            assert.deepEqual(await check(first), results[0]);
            assert.equal((await recover()).checked, 0);
            assert.equal(reads, after);
            assert.deepEqual(engines[owner].stateView().frozenStrc, []);
            assert.equal(closed(), '3');
            assert.equal(sends, 1);
            assert.equal(cancels, 1);
            return;
          }
          for (const [offset, qty] of [[10, '0'], [20, '1'], [19, '2'], [19, '3'], [21, '2']] as const) {
            reply = { ...receipt, updatedAt: receipt.updatedAt + offset, filledQuantity: qty, averagePrice: qty === '0' ? null : '100' };
            assert.equal((await recover()).settled, 0);
            assert.equal(closed(), '0');
          }
          engines.close();
          engines = openEngines(dir, exchange);
          reply = exchange.fill(issued, '3', true);
          assert.equal((await recover()).settled, 1);
          assert.equal((await recover()).checked, 0);
          assert.equal(closed(), '3');
          assert.equal(store().getMeta(key), null);
          assert.equal(sends, 1);
          assert.equal(cancels, 1);
        } finally { engines.close(); }
      });
    });
  }

  for (const step of ['中止发单', '静置后中止'] as const) {
    test(`${owner} GTX ${step}，撤单后原号仍未终结，重启按受理编号补记一次迟到成交`, async () => {
      await withTempDir('apyx-shared-cancel-', async dir => {
        const exchange = sharedBinance();
        let engines = openEngines(dir, exchange);
        try {
          await openBoth(engines, exchange);
          if (owner === 'cow') recordCowFill(engines.cow, 'sell_apx', exchange.now());
          else recordLoopSale(engines.loop);
          exchange.state.ask = '100.05';
          Object.assign(exchange.connector.capabilities, { postOnly: true, cancelable: true });
          const stop = new AbortController();
          const sent: OrderRequest[] = [];
          let canceled = 0;
          exchange.connector.place = async (_binding, req, opts) => {
            opts.beforeSend();
            sent.push(req);
            const accepted = exchange.fill(req, '0', false);
            if (step === '中止发单') {
              stop.abort();
              throw new VenueError('uncertain', '发单应答丢失');
            }
            return { ...accepted, status: 'new', averagePrice: null };
          };
          exchange.connector.cancel = async (_binding, req, opts) => {
            if (!opts.signal.aborted) canceled++;
            stop.abort();
            if (step === '静置后中止') return exchange.fill(req, '1', false);
            return { ...exchange.reports.get(req.clientOrderId)!, status: 'acknowledged', averagePrice: null };
          };
          const result = owner === 'cow'
            ? await engines.cow.hedger.unwindShort(owner, DEFAULT_APYX_EXEC_CONFIG, stop.signal, { preferMaker: true })
            : await loopHedger(engines).unwindTo(owner, '4', DEFAULT_FLASH_LOOP_CONFIG, stop.signal, undefined, false);
          assert.equal(result.ok, false);
          assert.deepEqual(sent.map(req => req.timeInForce), ['gtx']);
          assert.equal(canceled, 1);
          const request = sent[0]!;
          const { clientOrderId } = request;
          const { remoteId } = exchange.reports.get(clientOrderId)!;
          exchange.unindexed.add(clientOrderId);
          exchange.state.openOrders = [];
          await exchange.sleep(30_000);
          engines.close();
          engines = openEngines(dir, exchange);
          const hedger = owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
          const store = engines[owner].store;
          const closed = () => owner === 'cow' ? engines.cow.store.getPosition(owner)!.unwoundStrcQty
            : engines.loop.store.getPosition(owner)!.unwoundHedgeQty;
          assert.equal((await hedger.recoverUnsettledHedges(signal, owner)).settled, 0);
          assert.deepEqual(store.listUnsettledHedges().map(h => [h.clientOrderId, h.remoteId, h.status]), [[clientOrderId, remoteId, 'unknown']]);
          assert.equal(closed(), step === '静置后中止' ? '1' : '0');
          assert.ok(exchange.queries.length >= 2 && exchange.queries.every(q => q.remote === remoteId));
          // 重启后原委托短暂可见，补撤回传新的累计成交，随后原号索引再次消失。
          exchange.unindexed.delete(clientOrderId);
          exchange.connector.cancel = async (_binding, req) => {
            exchange.unindexed.add(req.clientOrderId);
            const progress = exchange.fill(req, '1.5', false);
            exchange.state.openOrders = [];
            return progress;
          };
          assert.equal((await hedger.recoverUnsettledHedges(signal, owner)).settled, 0);
          assert.equal(closed(), '1.5');
          assert.equal(store.getHedge(clientOrderId)!.status, 'unknown');
          exchange.unindexed.delete(clientOrderId);
          exchange.fill(request, '2', true);
          assert.equal((await hedger.recoverUnsettledHedges(signal, owner)).settled, 1);
          assert.equal((await hedger.recoverUnsettledHedges(signal, owner)).checked, 0);
          assert.equal(closed(), '2');
          assert.equal(exchange.state.shortQty, '10'); // 两仓 8 + 4，共计只平 2
          assert.equal(sent.length, 1);
        } finally { engines.close(); }
      });
    });
  }

  for (const [age, delay, allowed] of [[20_001, 0, false], [19_000, 2_000, false], [19_000, 1_000, true]] as const) {
    test(`${owner} STRC 来源已延迟 ${age}ms，本机接收后再等 ${delay}ms，按较早时刻计龄`, async () => {
      await withTempDir('apyx-shared-source-time-', async dir => {
        const exchange = sharedBinance();
        const engines = openEngines(dir, exchange);
        try {
          if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now());
          else recordLoopOpen(engines.loop, exchange.now());
          const quote = exchange.connector.quote, place = exchange.connector.place;
          exchange.connector.quote = async (...args) => {
            const value = await quote(...args);
            return { ...value, sourceTime: value.receivedAt - age };
          };
          let attempts = 0;
          exchange.connector.place = async (...args) => {
            attempts++;
            await exchange.sleep(delay);
            return place(...args);
          };
          const result = owner === 'cow'
            ? await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
            : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
          assert.equal(attempts, age > 20_000 ? 0 : 1);
          assert.equal(exchange.placed.length, allowed ? 1 : 0);
          assert.equal(engines[owner].store.listHedgesByPosition(owner).length, allowed ? 1 : 0);
          assert.equal(result.ok, allowed);
          if (!allowed && age > 20_000) {
            const hedger = owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
            await assert.rejects(hedger.readBook(signal, 20_000), /过期/);
          } else if (!allowed) {
            assert.match(result.attentionReason ?? '', /过期/);
          }
        } finally { engines.close(); }
      });
    });
  }

  test(`${owner} 校时后账户已过期、盘口仍新，单独阻断旧账户发单`, async () => {
    await withTempDir('apyx-shared-account-expiry-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now());
        else recordLoopOpen(engines.loop, exchange.now());
        const account = exchange.connector.account, place = exchange.connector.place;
        exchange.connector.account = async (...args) => {
          const snap = await account(...args);
          return { ...snap, receivedAt: exchange.now() - 19_000 };
        };
        let attempts = 0;
        exchange.connector.place = async (...args) => {
          attempts++;
          await exchange.sleep(2_000);
          return place(...args);
        };
        const result = owner === 'cow'
          ? await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
          : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
        assert.equal(attempts, 1);
        assert.equal(exchange.placed.length, 0);
        assert.match(result.attentionReason ?? '', /账户快照已过期/);
        assert.equal(engines[owner].store.listHedgesByPosition(owner).length, 0);
      } finally { engines.close(); }
    });
  });

  test(`${owner} 等待校时超过 STRC 有效期时，禁止使用旧盘口发单`, async () => {
    await withTempDir('apyx-shared-expiry-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now());
        else recordLoopOpen(engines.loop, exchange.now());
        const place = exchange.connector.place;
        let attempted = false;
        exchange.connector.place = async (...args) => {
          attempted = true;
          await exchange.sleep(20_001);
          return place(...args);
        };
        const result = owner === 'cow'
          ? await engines.cow.hedger.hedgePosition(owner, DEFAULT_APYX_EXEC_CONFIG, signal)
          : await loopHedger(engines).hedgePosition(owner, DEFAULT_FLASH_LOOP_CONFIG, signal);
        assert.ok(attempted);
        assert.equal(exchange.placed.length, 0);
        assert.match(result.attentionReason ?? '', /过期/);
        assert.equal(engines[owner].store.listHedgesByPosition(owner).length, 0);
      } finally { engines.close(); }
    });
  });

  test(`${owner} 连续查无后收到发单前缓存的空账户快照，保留原单待核`, async () => {
    await withTempDir('apyx-shared-snapshot-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        if (owner === 'cow') recordCowFill(engines.cow, 'buy_apx', exchange.now());
        else recordLoopOpen(engines.loop, exchange.now());
        const sentAt = exchange.now();
        const clientOrderId = 'pending-' + owner;
        const store = engines[owner].store;
        store.upsertHedgeInflight({
          clientOrderId, binanceAccountKey: accountKey, positionId: owner, mode: 'live', role: 'hedge', attempt: 1,
          symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC',
          limitPrice: '99.75', qty: '4', filledQty: '0', avgPrice: null, feeUsd: null,
          status: 'inflight', remoteId: null, sentAt, ackAt: null, error: null,
        });
        await exchange.sleep(10_001);
        const account = exchange.connector.account;
        exchange.connector.account = async (...args) => {
          const snap = await account(...args);
          return exchange.queries.length >= 2 ? { ...snap, receivedAt: sentAt - 1 } : snap;
        };
        const hedger = owner === 'cow' ? engines.cow.hedger : loopHedger(engines);
        const result = await hedger.recoverUnsettledHedges(signal);
        assert.ok(exchange.queries.length >= 2);
        assert.equal(result.settled, 0);
        assert.deepEqual(store.listUnsettledHedges().map(h => h.clientOrderId), [clientOrderId]);
        assert.equal(exchange.placed.length, 0);
        exchange.connector.account = account;
        assert.equal((await hedger.recoverUnsettledHedges(signal)).settled, 1);
        assert.equal(store.getHedge(clientOrderId)!.status, 'rejected');
      } finally { engines.close(); }
    });
  });
}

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

test('[P0-2] 共享 STRC 对冲发单期竞态写入 remoteId，遇 timeout / rejected / L091 后置变更均保真且零重复发单', async t => {
  await t.test('place 期间兄弟引擎 verifyAccount 写入 remoteId 后遇 uncertain 与 VenueError(rejected) 均保留原号不转 rejected', async () => {
    for (const failMode of ['uncertain', 'rejected'] as const) {
      await withTempDir(`apyx-shared-p02-${failMode}-`, async dir => {
        const exchange = sharedBinance();
        const engines = openEngines(dir, exchange);
        try {
          recordLoopOpen(engines.loop, exchange.now());
          let capturedClientId = '';
          let capturedRemoteId = '';
          const origPlace = exchange.connector.place.bind(exchange.connector);
          let hooked = false;
          exchange.connector.place = async (acc, req, opts) => {
            if (!hooked) {
              hooked = true;
              opts.beforeSend();
              capturedClientId = req.clientOrderId;
              // 交易所实际已受理挂单，同时 CoW 侧执行 verifyAccount 将 remoteId 写入循环贷 fl_hedges
              const liveReport = exchange.fill(req, '0', false);
              capturedRemoteId = liveReport.remoteId!;
              await engines.coordinator.verifyAccount({
                engineId: 'cow',
                binance: exchange.connector,
                binding,
                signal,
              });
              assert.equal(engines.loop.store.getHedge(capturedClientId)?.remoteId, capturedRemoteId);
              exchange.unindexed.add(capturedClientId);
              if (failMode === 'rejected') {
                throw new VenueError('rejected', 'simulated stale rejected race');
              }
              throw new VenueError('uncertain', 'simulated network timeout after accept');
            }
            return origPlace(acc, req, opts);
          };

          const loopHedger = (engines.loop as unknown as { hedger: FlashLoopStrcHedger }).hedger;
          const res = await loopHedger.hedgePosition('loop', DEFAULT_FLASH_LOOP_CONFIG, signal);
          assert.equal(res.ok, false);
          const stored = engines.loop.store.getHedge(capturedClientId)!;
          assert.ok(stored);
          assert.equal(stored.remoteId, capturedRemoteId, `${failMode}: 严禁以旧内存副本覆写已捕获的 remoteId`);
          assert.notEqual(stored.status, 'rejected', `${failMode}: 已有 remoteId 的原单绝不可翻转 rejected`);
          assert.equal(exchange.placed.length, 0, `${failMode}: 原单未核清前严禁二次发单`);
          const queries = exchange.queries.filter(q => q.client === capturedClientId);
          assert.ok(queries.length >= 1 && queries.every(q => q.remote === capturedRemoteId), '查单须沿用已持久化 remoteId');
        } finally { engines.close(); }
      });
    }
  });

  await t.test('L091: verifyZeroImpactOnAccount 异步读账户期间出现新 remoteId 或并发未结单时拒绝推定未创建', async () => {
    await withTempDir('apyx-shared-p02-l091-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        recordLoopOpen(engines.loop, exchange.now());
        const id = 'fl-h1-l091race';
        engines.loop.store.upsertHedgeInflight({
          clientOrderId: id,
          positionId: 'loop',
          binanceAccountKey: accountKey,
          mode: 'live',
          role: 'hedge',
          attempt: 1,
          symbol: APYX_HEDGE_SYMBOL,
          side: 'sell',
          positionSide: 'short',
          reduceOnly: false,
          orderType: 'LIMIT_IOC',
          limitPrice: '99.5',
          qty: '4',
          filledQty: '0',
          avgPrice: null,
          feeUsd: null,
          status: 'unknown',
          remoteId: null,
          sentAt: exchange.now() - 30_000,
          ackAt: null,
          error: 'network lost',
        });
        exchange.unindexed.add(id);

        // 在 verifyZeroImpactOnAccount 等待 binance.account() 期间，并发把 remoteId 写入 SQLite（模拟兄弟引擎快照发现原号）
        const origAccount = exchange.connector.account.bind(exchange.connector);
        let injected = false;
        exchange.connector.account = async (acc, syms, opts) => {
          const snap = await origAccount(acc, syms, opts);
          if (!injected) {
            injected = true;
            engines.loop.store.rememberHedgeRemoteId(accountKey, id, '888999');
          }
          return snap;
        };

        await engines.loop.recoverOnBoot(signal);
        const h = engines.loop.store.getHedge(id)!;
        assert.equal(h.remoteId, '888999', 'L091: 后置重读须看到异步读账户期间新落盘的 remoteId');
        assert.notEqual(h.status, 'rejected', 'L091: 出现 remoteId 后严禁标 rejected');
        assert.equal(exchange.placed.length, 0, 'L091: 绝不可补发重复单');
      } finally { engines.close(); }
    });
  });
});

test('[P1-D4 / P1-D5 / P1-D6 / P2-33] -1021 重试预算去重、保证金缺字段拒单、GTX 中止尽责撤单与 L205/standalone/boot 边界', async t => {
  await t.test('P1-D4: -1021 重试连续两次调用 beforeSend(同 clientOrderId) 不重复记入 unwind_budget.orders', async () => {
    await withTempDir('apyx-shared-p1d4-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        recordLoopOpen(engines.loop, exchange.now());
        await engines.loop.recoverOnBoot(signal);
        recordLoopSale(engines.loop);

        const attemptsKey = 'sale_unwind_attempts:loop:test-p1d4';
        const origPlace = exchange.connector.place.bind(exchange.connector);
        let retriedOnce = false;
        let capturedId = '';
        let budgetAfterDoubleBeforeSend: { orders: string[]; lastAttempt: number } | undefined;
        exchange.connector.place = async (acc, req, opts) => {
          if (req.reduceOnly && !retriedOnce) {
            retriedOnce = true;
            capturedId = req.clientOrderId;
            // 模拟 Binance -1021 时间戳重试：同一 clientOrderId 触发两次 beforeSend
            opts.beforeSend();
            opts.beforeSend();
            const midRaw = engines.loop.store.getMeta(attemptsKey);
            assert.ok(midRaw, 'beforeSend 须落盘 sale.attemptsKey 预算');
            budgetAfterDoubleBeforeSend = JSON.parse(midRaw!) as { orders: string[]; lastAttempt: number };
            return exchange.fill(req, req.quantity, true);
          }
          return origPlace(acc, req, opts);
        };

        const loopHedger = (engines.loop as unknown as { hedger: FlashLoopStrcHedger }).hedger;
        const res = await loopHedger.unwindTo('loop', '4', DEFAULT_FLASH_LOOP_CONFIG, signal, undefined, true, false, {
          attemptsKey,
          verified: () => true,
        });
        assert.equal(res.ok, true, res.attentionReason ?? '平空应成功');
        assert.ok(budgetAfterDoubleBeforeSend);
        const parsedBudget = budgetAfterDoubleBeforeSend as { orders: string[]; lastAttempt: number };
        assert.deepEqual(parsedBudget.orders, [capturedId], '同 clientOrderId 多次 beforeSend 须去重，不可破坏 attemptsKey');
        assert.equal(parsedBudget.lastAttempt, 1);
      } finally { engines.close(); }
    });
  });

  await t.test('P1-D5: 开空保证金预检缺 available/maintMargin/equity 或空串严格 fail-closed，Portfolio Margin 采信 marginBalance', async () => {
    await withTempDir('apyx-shared-p1d5-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        let balanceOverride: Record<string, string | undefined> | null = null;
        exchange.connector.accountBalance = async (_acc, _opts) => {
          const b = balanceOverride ?? { available: '10000', equity: '10000', maintMargin: '100' };
          return {
            venue: 'binance',
            accountId: binding.accountId,
            available: b.available,
            ...(b.equity !== undefined ? { equity: b.equity } : {}),
            ...(b.marginBalance !== undefined ? { marginBalance: b.marginBalance } : {}),
            ...(b.maintMargin !== undefined ? { maintMargin: b.maintMargin } : {}),
          } as unknown as Awaited<ReturnType<NonNullable<typeof exchange.connector.accountBalance>>>;
        };

        const cases: Array<{ name: string; bal: Record<string, string | undefined>; expectOk: boolean }> = [
          { name: '空字符串 available 拒单', bal: { available: '  ', equity: '10000', maintMargin: '100' }, expectOk: false },
          { name: '缺少 maintMargin 拒单', bal: { available: '10000', equity: '10000' }, expectOk: false },
          { name: '同时缺少 equity 与 marginBalance 拒单', bal: { available: '10000', maintMargin: '100' }, expectOk: false },
          { name: 'Portfolio Margin 高 MMR 拒单', bal: { available: '10000', marginBalance: '1000', maintMargin: '750' }, expectOk: false },
          { name: 'Portfolio Margin 正常 marginBalance 放行', bal: { available: '10000', marginBalance: '10000', maintMargin: '100' }, expectOk: true },
        ];

        for (let i = 0; i < cases.length; i++) {
          const c = cases[i]!;
          const pid = `loop-p1d5-${i}`;
          engines.loop.store.insertPosition({
            id: pid, mode: 'live', status: 'hedging', vaultAddress: loopVault, binanceAccountKey: accountKey,
            equityUsdc: 250, debtUsdc: 250, collateralApy: 500, equityUsdcRaw: '250000000', debtUsdcRaw: '250000000',
            collateralApyRaw: (500n * 10n ** 18n).toString(), borrowSharesRaw: '250000000', closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0',
            entryPriceUsdc: 1, entryAnchorCr: 1, entryVaultRate: 1, routerUsed: 'paraswap', openTxHash: null, closeTxHash: null,
            hedgeSymbol: APYX_HEDGE_SYMBOL, hedgeRatio: 0.8, targetHedgeQty: '0', hedgeQty: '0', unwoundHedgeQty: '0',
            hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null,
            createdAt: exchange.now(), updatedAt: exchange.now(), closedAt: null,
          });
          balanceOverride = c.bal;
          const placedBefore = exchange.placed.length;
          const loopHedger = (engines.loop as unknown as { hedger: FlashLoopStrcHedger }).hedger;
          const res = await loopHedger.hedgePosition(pid, DEFAULT_FLASH_LOOP_CONFIG, signal);
          assert.equal(res.ok, c.expectOk, `${c.name}: actual=${res.ok}, reason=${res.attentionReason}`);
          assert.equal(exchange.placed.length, placedBefore + (c.expectOk ? 1 : 0), `${c.name}: placed count mismatch`);
        }
      } finally { engines.close(); }
    });
  });

  await t.test('P1-D6: 非紧急 LIMIT_GTX 平空发单落盘后遇 signal.aborted，用独立超时 AbortController 尽责撤单', async () => {
    await withTempDir('apyx-shared-p1d6-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        recordLoopOpen(engines.loop, exchange.now());
        await engines.loop.recoverOnBoot(signal);
        recordLoopSale(engines.loop);

        // 点差 >= 3 bps 且 postOnly=true 时非紧急平空首轮走 LIMIT_GTX
        exchange.state.bid = '100.00';
        exchange.state.ask = '100.05';
        (exchange.connector.capabilities as { postOnly: boolean; cancelable: boolean }).postOnly = true;
        (exchange.connector.capabilities as { postOnly: boolean; cancelable: boolean }).cancelable = true;

        const ctrl = new AbortController();
        let cancelCalled = false;
        let cancelSignalAborted: boolean | null = null;
        let gtxClientId = '';
        exchange.connector.place = async (_acc, req, opts) => {
          opts.beforeSend();
          gtxClientId = req.clientOrderId;
          assert.equal(req.timeInForce, 'gtx', '非紧急平空首轮应使用 LIMIT_GTX');
          exchange.fill(req, '0', false);
          ctrl.abort(new Error('engine stopping'));
          throw new Error('aborted during place');
        };
        exchange.connector.cancel = async (_acc, req, opts) => {
          cancelCalled = true;
          cancelSignalAborted = opts.signal.aborted;
          return exchange.fill(req, '0', true);
        };

        const loopHedger = (engines.loop as unknown as { hedger: FlashLoopStrcHedger }).hedger;
        const res = await loopHedger.unwindTo('loop', '4', DEFAULT_FLASH_LOOP_CONFIG, ctrl.signal, undefined, false);
        assert.equal(res.ok, false);
        assert.equal(cancelCalled, true, 'P1-D6: GTX 落盘后中止必须调用 binance.cancel 尽责撤单');
        assert.equal(cancelSignalAborted, false, 'P1-D6: 撤单须使用独立未中止的 AbortController');
        const h = engines.loop.store.getHedge(gtxClientId)!;
        assert.equal(h.status, 'canceled', '撤单终态回执须落盘结清为 canceled');
      } finally { engines.close(); }
    });
  });

  await t.test('P2-33: L205 allowExternalDriftForUnwind 不绕过未归属平空挂单、standalone 负净仓 fail-closed、冷启动补足 validityMs', async () => {
    await withTempDir('apyx-shared-p233-', async dir => {
      const exchange = sharedBinance();
      const engines = openEngines(dir, exchange);
      try {
        await openBoth(engines, exchange);
        // 1) L205: allowExternalDriftForUnwind=true & allowAdlForUnwind=false，存在他仓净空与未归属 reduceOnly 挂单时仍必须拦截
        const l205Res = engines.coordinator.evaluateAccountSnapshot({
          engineId: 'flash_loop',
          accountKey,
          snapshot: {
            venue: 'binance',
            accountId: binding.accountId,
            receivedAt: exchange.now(),
            positionModes: {},
            positions: [{ symbol: APYX_HEDGE_SYMBOL, side: 'short', quantity: '15' }],
            openOrders: [{ symbol: APYX_HEDGE_SYMBOL, clientOrderId: 'ext-unknown-close-1', remoteId: '999001' }],
          },
          allowOwnUnsettledOrders: false,
          blockOnPeerUnsettled: true,
          blockOnPeerAttention: true,
          allowAdlForUnwind: false,
          allowExternalDriftForUnwind: true,
          targetPositionNetShort: '4',
          selfLedgerFallback: {
            ownNetShort: '4',
            unsettledOrders: [],
            hasUnknownBinding: false,
            hasAttention: false,
            ledgerError: null,
            inFlightCount: 0,
            activeOnAccount: true,
          },
        });
        assert.equal(l205Res.status, 'blocked', 'allowExternalDriftForUnwind=true 时未归属平空挂单不得绕过保护他仓空单');
        assert.match(l205Res.reason ?? '', /无法归属/);

        // 2) standalone hedger（无 l205Coordinator）：负净仓位 fail-closed + isBootRecovery 补等超 10s validityMs
        const standaloneHedger = new FlashLoopStrcHedger({
          store: engines.loop.store,
          binance: exchange.connector,
          binanceBinding: binding,
          now: exchange.now,
          sleep: exchange.sleep,
        });
        // 制造一笔 unwoundHedgeQty > hedgeQty 的受损持仓
        engines.loop.store.insertPosition({
          id: 'loop-neg-net', mode: 'live', status: 'hedged', vaultAddress: loopVault, binanceAccountKey: accountKey,
          equityUsdc: 250, debtUsdc: 250, collateralApy: 500, equityUsdcRaw: '250000000', debtUsdcRaw: '250000000',
          collateralApyRaw: (500n * 10n ** 18n).toString(), borrowSharesRaw: '250000000', closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0',
          entryPriceUsdc: 1, entryAnchorCr: 1, entryVaultRate: 1, routerUsed: 'paraswap', openTxHash: null, closeTxHash: null,
          hedgeSymbol: APYX_HEDGE_SYMBOL, hedgeRatio: 0.8, targetHedgeQty: '4', hedgeQty: '2', unwoundHedgeQty: '5',
          hedgeAvgPrice: '100', unwindAvgPrice: '100', hedgeFeeUsdc: 0, realizedPnlUsdc: null, attentionReason: null,
          createdAt: exchange.now(), updatedAt: exchange.now(), closedAt: null,
        });
        const bootId = 'fl-h1-bootpad';
        const bootSentAt = exchange.now();
        engines.loop.store.upsertHedgeInflight({
          clientOrderId: bootId, positionId: 'loop', binanceAccountKey: accountKey, mode: 'live', role: 'hedge', attempt: 1,
          symbol: APYX_HEDGE_SYMBOL, side: 'sell', positionSide: 'short', reduceOnly: false, orderType: 'LIMIT_IOC',
          limitPrice: '99.5', qty: '1', filledQty: '0', avgPrice: null, feeUsd: null, status: 'unknown', remoteId: null,
          sentAt: bootSentAt, ackAt: null, error: 'boot lost',
        });
        exchange.unindexed.add(bootId);
        // 即使 bootDelays 原始总和仅 9.5s < 10s requestValidityMs，paddedValidity 须补足至 > 10s 触发 verifyZeroImpactOnAccount，
        // 且因存在负净仓（loop-neg-net），standalone 核对必须 fail-closed 拦截！
        await standaloneHedger.recoverUnsettledHedges(signal);
        assert.ok(exchange.now() - bootSentAt >= 10_000, 'P2-33: isBootRecovery 须补足等待覆盖 requestValidityMs (10s)');
        const afterBoot = engines.loop.store.getHedge(bootId)!;
        assert.notEqual(afterBoot.status, 'rejected', 'P2-33: standalone 发现负净仓位时必须 fail-closed 禁止标 rejected');
      } finally { engines.close(); }
    });
  });
});
