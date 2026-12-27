import assert from 'node:assert/strict';
import test from 'node:test';

import { readHyperliquidAbsentEvidence, readLighterAbsentEvidence } from '../src/varlighter/double-maker-evidence.ts';
import {
  createDoubleMakerEngine,
  doubleMakerAlerts,
  type DoubleMakerFreshAccountEvidence,
  type DoubleMakerOrderIntent,
  type DoubleMakerPairSpec,
  type DoubleMakerPersistedState,
} from '../src/varlighter/double-maker.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import { cloidOf, LIGHTER_POST_ONLY_EXPIRY_MS, ORDER_EXPIRY_MS, type AloPlaceOutcome, type VenueOrder, type VenueTrader } from '../src/varlighter/orders.ts';

const START = 1_800_000_000_000;
const market = (id: number, coin?: string) => ({
  id, symbol: 'NEAR', ...(coin ? { coin } : {}), sizeDecimals: 2, priceDecimals: 3, minBase: 0.01, minQuote: 10,
}) as unknown as MarketSpec;
const PAIR: DoubleMakerPairSpec = {
  pairKey: 'xyz:NEAR|lighter:NEAR', symbol: 'NEAR', hlVenue: 'xyz', lighterVenue: 'lighter',
  hlMarket: market(1, 'xyz:NEAR'), lighterMarket: market(2),
};

type Book = Map<number, { order: VenueOrder; status: 'open' | 'filled' | 'canceled'; filled: number }>;

function harness(saved: DoubleMakerPersistedState | null = null) {
  const h = {
    clock: START,
    state: saved,
    hl: new Map() as Book,
    lt: new Map() as Book,
    /** 发送守卫执行前经过的时间，模拟签名与排队。 */
    signDelay: { hl: 0, lt: 0 },
    /** 首腿受理后到回包经过的时间。 */
    ackDelay: { hl: 0, lt: 0 },
    saveDelay: 0,
    hlFillOnPlace: 0,
    loseReply: { hl: false, lt: false },
    absent: { hl: false, lt: false },
    rejectLt: false,
    cancelNotSent: false,
    cancelUnknown: false,
    /** 撤单到达前首腿先成交的数量。 */
    fillBeforeCancel: 0,
    evidence: null as null | ((order: DoubleMakerOrderIntent) => DoubleMakerFreshAccountEvidence | null),
  };
  const trader = (key: 'hl' | 'lt'): VenueTrader => ({
    ...(key === 'lt' ? { postOnlyExpiryMs: LIGHTER_POST_ONLY_EXPIRY_MS } : {}),
    async placeAlo(order): Promise<AloPlaceOutcome> {
      h.clock += h.signDelay[key];
      try { order.beforeSend?.(); }
      catch (error) { return { kind: 'rejected', notSent: true, note: `没有发出：${(error as Error).message}` }; }
      if (key === 'lt' && h.rejectLt) return { kind: 'rejected', notSent: true, note: '分片额度已满' };
      const filled = key === 'hl' ? h.hlFillOnPlace : 0;
      h[key].set(order.clientId, { order, status: filled >= order.qty ? 'filled' : 'open', filled });
      const sendAt = h.clock;
      h.clock += h.ackDelay[key];
      if (h.loseReply[key]) return { kind: 'unknown', reason: '请求没有应答', sendAt };
      if (filled > 0) return { kind: 'filled', filledQty: filled, avgPrice: order.limit, oid: order.clientId, note: '成交', sendAt };
      return { kind: 'resting', oid: order.clientId, note: '已挂入簿', sendAt };
    },
    async cancelByCloid(order) {
      if (h.cancelNotSent) return { kind: 'rejected', notSent: true, note: '撤单没有发出' };
      if (h.cancelUnknown) return { kind: 'unknown', reason: '撤单没有应答' };
      const row = h[key].get(order.clientId);
      if (row?.status === 'open') {
        row.filled = h.fillBeforeCancel;
        row.status = row.filled >= row.order.qty ? 'filled' : 'canceled';
      }
      return { kind: 'canceled', note: '已撤单' };
    },
    async queryOrderStatus(order) {
      const row = h[key].get(order.clientId);
      if (!row || h.absent[key]) return { kind: 'absent', reason: '交易所查无此单' };
      return {
        kind: 'order', status: row.status, working: row.status === 'open', terminalCanceled: row.status === 'canceled',
        filledQty: row.filled, origQty: row.order.qty, oid: order.clientId, placeChainAt: null, statusChainAt: null, note: row.status,
      };
    },
    async place(order) {
      h[key].set(order.clientId, { order, status: 'filled', filled: order.qty });
      return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '已成交' };
    },
    async resolve() { return { kind: 'absent', reason: '未使用' }; },
  });
  const start = (lighter: Partial<VenueTrader> = {}) => createDoubleMakerEngine({
    config: { minEdgeBps: 2, clipNotionalUsd: 100, maxQuoteAgeMs: 5_000, maxUnhedgedSec: 15 },
    hlTrader: trader('hl'),
    lighterTrader: { ...trader('lt'), ...lighter },
    persistence: { load: () => h.state, save: state => { h.state = structuredClone(state); h.clock += h.saveDelay; } },
    readFreshAccountAfterQuery: async (_leg, order) => h.evidence?.(order) ?? null,
    now: () => h.clock,
  });
  const ctx = (age = 0) => ({
    equityUsd: 20_000,
    quotes: { [PAIR.pairKey]: { hl: { bid: 5.01, ask: 5.015, at: h.clock - age }, lighter: { bid: 4.985, ask: 4.995, at: h.clock } } },
  });
  return { h, start, ctx };
}

const clean = (h: { clock: number }, positionSize = 0): DoubleMakerFreshAccountEvidence =>
  ({ fetchedAt: h.clock, hasOpenOrderForClientId: false, hasFillForClientId: false, positionSize });

const incomplete = { kind: 'unknown', reason: '原号所在页未完整', conflict: true, observedFilledQty: 0.4 } as const;
for (const via of ['回报', '回调'] as const) {
  test(`双 Maker 待核下界：IOC ${via} 0.4，重启回报 0 保持在途，0.4 仅结一次`, async () => {
    const { h, start, ctx } = harness();
    h.hlFillOnPlace = 5;
    h.ackDelay.hl = 300;
    let savedAtCallback: number | undefined;
    const intent = () => h.state!.pairs[PAIR.pairKey]!.orders.find(o => o.purpose === 'ioc_fallback')!;
    const engine = start({ async place(order) {
      h.lt.set(order.clientId, { order, status: 'canceled', filled: 0 });
      if (via === '回报') return incomplete;
      order.onUnconfirmed?.(incomplete);
      savedAtCallback = intent().observedFilledQty;
      return { kind: 'done', filledQty: 0, avgPrice: null, note: '迟到的已撤' };
    } });
    await engine.stepPair(PAIR, ctx(4_900));
    h.clock += 16_000;
    await engine.stepPair(PAIR, ctx());
    const id = intent().clientId;
    const restarted = start();
    h.clock += 3_000;
    await restarted.stepPair(PAIR, ctx());
    assert.deepEqual([intent()?.status, intent()?.filledQty, intent()?.observedFilledQty, h.lt.size], ['unknown', 0, 0.4, 1]);
    if (via === '回调') assert.equal(savedAtCallback, 0.4);
    h.lt.get(id)!.filled = 0.4;
    for (let i = 0; i < 2; i++) { h.clock += 3_000; await restarted.stepPair(PAIR, ctx()); }
    assert.deepEqual([intent().clientId, intent().status, intent().filledQty, h.lt.size], [id, 'canceled', 0.4, 1]);
  });
}

for (const via of ['在簿', '挂单截断', '查询截断'] as const) {
  test(`双 Maker 待核下界：${via} 0.4 不能被空仓、0.3 成交覆盖，原号 0.4 与仓一致可恢复`, async () => {
    const { h, start, ctx } = harness();
    const engine = start(via === '查询截断' ? { async queryOrderStatus() { return incomplete; } } : {
      async placeAlo(order) {
        h.lt.set(order.clientId, { order, status: 'open', filled: 0.4 });
        return via === '在簿' ? { kind: 'resting', oid: 8, note: '在簿', observedFilledQty: 0.4 } : incomplete;
      },
    });
    await engine.stepPair(PAIR, ctx());
    if (via === '查询截断') { h.clock += 3_000; await engine.stepPair(PAIR, ctx()); }
    const intent = () => h.state!.pairs[PAIR.pairKey]!.orders.find(o => o.leg === 'lighter')!;
    const id = intent().clientId;
    const restarted = start();
    h.absent.lt = true;
    h.clock += LIGHTER_POST_ONLY_EXPIRY_MS + ORDER_EXPIRY_MS.lighter;
    for (const qty of [0, 0.3, 0.4]) {
      h.evidence = () => qty ? { ...clean(h, qty), hasFillForClientId: true, ownFill: { qty, avgPrice: 5 } } : clean(h);
      for (let i = 0; i < 3; i++) { h.clock += 61_000; await restarted.stepPair(PAIR, ctx()); }
      assert.deepEqual([intent()?.clientId, intent()?.status, intent()?.filledQty, h.lt.size],
        [id, qty === 0.4 ? 'canceled' : 'unknown', qty === 0.4 ? qty : 0, 1]);
    }
  });
}

test('首腿回包、落盘或签名跨过盘口期限时不发过期开仓单，并撤掉已上簿的首腿', async () => {
  const cases: Array<[string, (h: ReturnType<typeof harness>['h']) => void, number]> = [
    ['首腿回包', h => { h.ackDelay.hl = 300; }, 1],
    ['第二腿签名', h => { h.signDelay.lt = 300; }, 1],
    ['首腿签名', h => { h.signDelay.hl = 300; }, 0],
    ['落盘', h => { h.saveDelay = 150; }, 0],
  ];
  for (const [name, setup, hlSent] of cases) {
    const { h, start, ctx } = harness();
    setup(h);
    const state = await start().stepPair(PAIR, ctx(4_900));
    assert.equal(h.hl.size, hlSent, name);
    assert.equal(h.lt.size, 0, `${name}：第二腿零发送`);
    assert.ok([...h.hl.values()].every(row => row.status === 'canceled'), `${name}：首腿已撤`);
    assert.equal(state.phase, 'idle', name);
  }
});

test('期限内双腿照常挂出', async () => {
  const { h, start, ctx } = harness();
  h.ackDelay.hl = 50;
  const state = await start().stepPair(PAIR, ctx(4_900));
  assert.deepEqual([h.hl.size, h.lt.size, state.phase], [1, 1, 'quoting_dual']);
});

test('第二腿过期时，首腿已成交部分仍进入减险，减险单不受盘口期限限制', async () => {
  const { h, start, ctx } = harness();
  h.ackDelay.hl = 300;
  h.hlFillOnPlace = 5;
  const engine = start();
  const first = await engine.stepPair(PAIR, ctx(4_900));
  assert.deepEqual([h.lt.size, first.phase], [0, 'passive_rebalance']);
  h.signDelay.lt = 60_000;
  await engine.stepPair(PAIR, ctx(60_000));
  assert.deepEqual([...h.lt.values()].map(row => [row.order.side, row.order.qty]), [['buy', 5]]);
});

test('首腿撤单未发出时，下一轮继续撤，不留单边开仓挂单', async () => {
  const { h, start, ctx } = harness();
  h.ackDelay.hl = 300;
  h.cancelNotSent = true;
  const engine = start();
  await engine.stepPair(PAIR, ctx(4_900));
  assert.equal([...h.hl.values()][0]?.status, 'open');
  h.cancelNotSent = false;
  h.ackDelay.hl = 0;
  await engine.stepPair(PAIR, ctx());
  assert.equal([...h.hl.values()][0]?.status, 'canceled');
  assert.equal(h.lt.size, 0);
});

test('只平仓的双边挂单不受盘口期限限制', async () => {
  const { h, start, ctx } = harness();
  h.ackDelay.hl = 300;
  await start().stepPair({ ...PAIR, closeOnly: true, existingHlPositionSize: -10, existingLighterPositionSize: 10 }, ctx(60_000));
  assert.deepEqual([h.hl.size, h.lt.size], [1, 1]);
});

/** 双腿挂出但 Lighter 回包丢失，之后一直查无。 */
async function lostLighter() {
  const kit = harness();
  kit.h.loseReply.lt = true;
  kit.h.absent.lt = true;
  const engine = kit.start();
  await engine.stepPair(PAIR, kit.ctx());
  assert.deepEqual([...kit.h.hl.values()].map(row => row.status), ['canceled'], '第二腿未核清时首腿立即撤掉');
  const ltOrder = () => kit.h.state!.pairs[PAIR.pairKey]!.orders.find(order => order.leg === 'lighter');
  const step = async (ms: number) => { kit.h.clock += ms; return engine.stepPair(PAIR, kit.ctx()); };
  return { ...kit, engine, ltOrder, step };
}

test('Lighter 被动单在 24 小时签名期限内查无，净仓不变也不归档、不再开仓，并提醒人工一次', async () => {
  const { h, engine, ltOrder, step } = await lostLighter();
  h.evidence = () => clean(h);
  for (let i = 0; i < 3; i++) await step(2_000);
  assert.equal(ltOrder()?.liveUntil, START + LIGHTER_POST_ONLY_EXPIRY_MS + ORDER_EXPIRY_MS.lighter);
  const alerted = await step(12 * 60_000);
  assert.deepEqual([alerted.phase, ltOrder()?.status], ['attention', 'unknown']);
  engine.acknowledgeAttention(PAIR.pairKey);
  assert.equal((await step(60_000)).phase, 'pending_reconcile', '确认后不重复提醒');
  assert.deepEqual([h.hl.size, h.lt.size], [1, 1]);
  await step(LIGHTER_POST_ONLY_EXPIRY_MS + ORDER_EXPIRY_MS.lighter);
  assert.notEqual(ltOrder()?.status, 'unknown', '期限过后且账户干净才归档');
});

test('期限过后，整一步成交、挂单仍在、成交仍在或证据没读到都不归档', async () => {
  const reject: Array<[string, (h: { clock: number }) => DoubleMakerFreshAccountEvidence | null, string]> = [
    ['差一整步', h => clean(h, 0.01), 'attention'],
    ['挂单仍在', h => ({ ...clean(h), hasOpenOrderForClientId: true }), 'attention'],
    ['成交仍在', h => ({ ...clean(h), hasFillForClientId: true }), 'attention'],
    ['没读到', () => null, 'pending_reconcile'],
    ['读取抛错', () => { throw new Error('HTTP 500'); }, 'pending_reconcile'],
    ['证据早于查单', h => ({ ...clean(h), fetchedAt: h.clock - 1 }), 'pending_reconcile'],
    ['分片实仓不符', h => ({ ...clean(h, 0.01), accountIndex: 7 }), 'attention'],
  ];
  for (const [name, evidence, phase] of reject) {
    const { h, engine, ltOrder, step } = await lostLighter();
    for (let i = 0; i < 3; i++) await step(2_000);
    await step(12 * 60_000);
    engine.acknowledgeAttention(PAIR.pairKey);
    h.evidence = () => evidence(h);
    const state = await step(25 * 3_600_000);
    assert.deepEqual([state.phase, ltOrder()?.status, h.lt.size], [phase, 'unknown', 1], name);
  }
});

test('迟到的权威终态只入账一次', async () => {
  const { h, step } = await lostLighter();
  for (let i = 0; i < 3; i++) await step(2_000);
  h.absent.lt = false;
  const lt = [...h.lt.values()][0]!;
  Object.assign(lt, { status: 'filled', filled: lt.order.qty });
  const hedging = await step(2_000);
  assert.equal(hedging.phase, 'passive_rebalance');
  const hedge = [...h.hl.values()][1]!;
  assert.deepEqual([hedge.order.side, hedge.order.qty], ['sell', lt.order.qty]);
  Object.assign(hedge, { status: 'filled', filled: hedge.order.qty });
  await step(2_000);
  const settled = await step(2_000);
  assert.deepEqual([settled.settledLtBase, settled.settledHlBase], [lt.order.qty, -lt.order.qty]);
});

const alertKinds = (h: { clock: number; state: DoubleMakerPersistedState | null }) =>
  doubleMakerAlerts(h.state, h.clock).map(alert => alert.key.split(':')[1]);

test('第二腿未核清且首腿撤单未发出或没有应答时，每轮继续撤，待人工和重启后也不停', async () => {
  for (const mode of ['cancelNotSent', 'cancelUnknown'] as const) {
    const { h, start, ctx } = harness();
    h.loseReply.lt = h.absent.lt = true;
    h[mode] = true;
    let engine = start();
    await engine.stepPair(PAIR, ctx());
    const first = [...h.hl.values()][0]!;
    assert.equal(first.status, 'open', mode);
    for (let i = 0; i < 3; i++) { h.clock += 2_000; await engine.stepPair(PAIR, ctx()); }
    h.clock += 12 * 60_000;
    assert.equal((await engine.stepPair(PAIR, ctx())).phase, 'attention', mode);
    assert.equal(first.status, 'open', mode);
    engine = start();
    h[mode] = false;
    h.clock += 2_000;
    await engine.stepPair(PAIR, ctx());
    h.clock += 2_000;
    assert.equal((await engine.stepPair(PAIR, ctx())).phase, 'attention', `${mode}：撤单不解除待人工`);
    assert.equal(first.status, 'canceled', mode);
    assert.deepEqual([h.hl.size, h.lt.size], [1, 1], mode);
  }
});

test('首腿撤单前已成交时入账并告警，对侧核清前不补对冲', async () => {
  const { h, start, ctx } = harness();
  h.loseReply.lt = h.absent.lt = true;
  h.fillBeforeCancel = 5;
  const engine = start();
  const state = await engine.stepPair(PAIR, ctx());
  assert.deepEqual([state.phase, state.orders[0]?.filledQty], ['pending_reconcile', 5]);
  assert.deepEqual(alertKinds(h), ['exposed']);
  h.clock += 2_000;
  await engine.stepPair(PAIR, ctx());
  assert.deepEqual([h.hl.size, h.lt.size], [1, 1]);
  h.absent.lt = false;
  [...h.lt.values()][0]!.status = 'canceled';
  h.clock += 2_000;
  await engine.stepPair(PAIR, ctx());
  assert.deepEqual([...h.lt.values()].map(row => [row.order.side, row.order.qty])[1], ['buy', 5], '核清后才对冲');
});

test('待人工期间首腿成交仍会入账', async () => {
  const { h, start, ctx } = harness();
  h.loseReply.lt = h.absent.lt = h.cancelNotSent = true;
  const engine = start();
  await engine.stepPair(PAIR, ctx());
  for (let i = 0; i < 3; i++) { h.clock += 2_000; await engine.stepPair(PAIR, ctx()); }
  h.clock += 12 * 60_000;
  await engine.stepPair(PAIR, ctx());
  const first = [...h.hl.values()][0]!;
  Object.assign(first, { status: 'filled', filled: first.order.qty });
  h.clock += 2_000;
  const state = await engine.stepPair(PAIR, ctx());
  assert.deepEqual([state.phase, state.orders[0]?.status], ['attention', 'filled']);
  assert.deepEqual(alertKinds(h).sort(), ['attention', 'exposed', 'unresolved']);
});

test('长时间未核清会告警且 key 稳定，双腿正常在簿不告警', async () => {
  const healthy = harness();
  await healthy.start().stepPair(PAIR, healthy.ctx());
  healthy.h.clock += 3_600_000;
  assert.deepEqual(alertKinds(healthy.h), []);
  const { h, step } = await lostLighter();
  assert.deepEqual(alertKinds(h), []);
  await step(61_000);
  const before = doubleMakerAlerts(h.state, h.clock).map(alert => alert.key);
  assert.deepEqual(alertKinds(h), ['unresolved']);
  await step(2_000);
  assert.deepEqual(doubleMakerAlerts(h.state, h.clock).map(alert => alert.key), before);
  assert.ok(before.every(key => key.length <= 80));
});

test('停止开仓时撤掉在簿开仓单并把已有敞口配平，不再新开', async () => {
  const { h, start, ctx } = harness();
  const engine = start();
  await engine.stepPair(PAIR, ctx());
  h.clock += 2_000;
  for (let i = 0; i < 3; i++) await engine.stepPair(PAIR, { ...ctx(), haltOpens: true });
  assert.ok([...h.hl.values(), ...h.lt.values()].every(row => row.status === 'canceled'));
  assert.deepEqual([h.hl.size, h.lt.size, engine.pairState(PAIR.pairKey)?.phase], [1, 1, 'idle']);

  const exposed = harness();
  exposed.h.hlFillOnPlace = 5;
  exposed.h.ackDelay.hl = 300;
  const second = exposed.start();
  await second.stepPair(PAIR, exposed.ctx(4_900));
  await second.stepPair(PAIR, { ...exposed.ctx(), haltOpens: true });
  assert.deepEqual([...exposed.h.lt.values()].map(row => [row.order.side, row.order.qty]), [['buy', 5]]);
});

test('第二腿连续挂不上时按次数冷却并告警一次，减险不受冷却限制，挂上后恢复', async () => {
  const { h, start, ctx } = harness();
  h.rejectLt = true;
  let engine = start();
  const run = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) { await engine.stepPair(PAIR, ctx()); h.clock += 1_000; }
  };
  await run(5);
  assert.equal(h.hl.size, 1, '冷却 5 秒内不再挂首腿');
  await run(300);
  assert.equal(h.hl.size, 8, '5、10、20、40 秒后每 60 秒重试一次');
  assert.ok([...h.hl.values()].every(row => row.status === 'canceled'));
  const keys = doubleMakerAlerts(h.state, h.clock).map(alert => alert.key);
  assert.deepEqual(keys, [`dm:second-leg:${START}:${PAIR.pairKey}`]);
  engine = start();
  await run(1);
  assert.equal(h.hl.size, 8, '重启后冷却仍在');

  h.clock += 60_000;
  h.fillBeforeCancel = 5;
  await engine.stepPair(PAIR, ctx());
  h.rejectLt = false;
  await engine.stepPair(PAIR, ctx());
  assert.deepEqual([...h.lt.values()].map(row => [row.order.side, row.order.qty]), [['buy', 5]], '冷却期内照常补对冲');
  Object.assign([...h.lt.values()][0]!, { status: 'filled', filled: 5 });
  h.clock += 60_000;
  for (let i = 0; i < 3; i++) await engine.stepPair(PAIR, ctx());
  assert.deepEqual([h.state!.pairs[PAIR.pairKey]!.secondLegFailure, alertKinds(h)], [undefined, []]);
});

test('双边平仓的一腿未核清时撤掉另一腿，只够抵减已确认敞口的平仓单保留', async () => {
  const pair = { ...PAIR, closeOnly: true, existingHlPositionSize: -10, existingLighterPositionSize: 10 };
  const { h, start, ctx } = harness();
  h.loseReply.lt = h.absent.lt = true;
  await start().stepPair(pair, ctx());
  assert.deepEqual([...h.hl.values()].map(row => row.status), ['canceled']);

  const reducing = harness();
  const engine = reducing.start();
  await engine.stepPair(pair, reducing.ctx());
  const hl = reducing.h.state!.pairs[pair.pairKey]!.orders.find(o => o.leg === 'hl')!;
  const lt = reducing.h.state!.pairs[pair.pairKey]!.orders.find(o => o.leg === 'lighter')!;
  Object.assign(lt, { status: 'unknown', filledQty: lt.qty });
  reducing.h.absent.lt = true;
  assert.equal(hl.status, 'resting');
  await reducing.start().stepPair(pair, reducing.ctx());
  assert.deepEqual([...reducing.h.hl.values()].map(row => row.status), ['open']);
});

test('撤单超过 1 分钟仍未完成会告警，撤成后消失', async () => {
  const { h, start, ctx } = harness();
  h.rejectLt = h.cancelNotSent = true;
  const engine = start();
  await engine.stepPair(PAIR, ctx());
  assert.deepEqual(alertKinds(h), []);
  h.clock += 61_000;
  await engine.stepPair(PAIR, ctx());
  assert.deepEqual(alertKinds(h), ['cancel']);
  h.cancelNotSent = false;
  await engine.stepPair(PAIR, ctx());
  assert.deepEqual(alertKinds(h), []);
});

test('配平单改价撤单没有发出、随后价格回到原位时，保留委托且不误报撤单未完成', async () => {
  const { h, start, ctx } = harness();
  h.ackDelay.hl = 300;
  h.hlFillOnPlace = 5;
  const engine = start();
  await engine.stepPair(PAIR, ctx(4_900));
  await engine.stepPair(PAIR, ctx());
  const pending = () => h.state!.pairs[PAIR.pairKey]!.orders.find(order => order.purpose === 'passive_rebalance')!;
  assert.equal(pending().status, 'resting');
  h.cancelNotSent = true;
  const drifted = ctx();
  drifted.quotes[PAIR.pairKey]!.lighter = { bid: 4.5, ask: 4.51, at: h.clock };
  await engine.stepPair(PAIR, drifted);
  assert.notEqual(pending().cancelPendingAt, undefined);
  await engine.stepPair(PAIR, ctx());
  assert.equal(pending().cancelPendingAt, undefined);
  assert.equal(h.lt.size, 1);
});

test('不同委托的身份冲突各告警一次', () => {
  const keyOf = (reason: string) => doubleMakerAlerts({
    nextClientId: 1,
    pairs: { [PAIR.pairKey]: { phase: 'attention', attentionReason: reason, unhedgedSinceAt: null, orders: [] } },
  } as unknown as DoubleMakerPersistedState, START)[0]!.key;
  assert.notEqual(keyOf('原号对账身份冲突（#101）：方向不符'), keyOf('原号对账身份冲突（#102）：方向不符'));
});

test('待人工期间实仓继续变化，告警 key 不变', async () => {
  const { h, engine, step } = await lostLighter();
  for (let i = 0; i < 3; i++) await step(2_000);
  await step(12 * 60_000);
  engine.acknowledgeAttention(PAIR.pairKey);
  let position = 3;
  h.evidence = () => clean(h, position);
  const attentionKey = async () => {
    await step(25 * 3_600_000);
    return doubleMakerAlerts(h.state, h.clock).find(alert => alert.key.startsWith('dm:attention'));
  };
  const first = await attentionKey();
  position = 7;
  const second = await attentionKey();
  assert.ok(first && second);
  assert.notEqual(first.text, second.text);
  assert.equal(first.key, second.key);
});

test('Hyperliquid 原号查无但成交记录齐全时按原号入账；数量或实仓对不上仍转人工', async () => {
  for (const [name, qty, position, phase] of [
    ['一致', 5, -5, 'passive_rebalance'], ['实仓不符', 5, -4, 'attention'], ['超过原单', 1_000, -1_000, 'attention'],
  ] as const) {
    const { h, start, ctx } = harness();
    h.loseReply.hl = h.absent.hl = true;
    const engine = start();
    await engine.stepPair(PAIR, ctx());
    h.evidence = () => ({ fetchedAt: h.clock, hasOpenOrderForClientId: false, hasFillForClientId: true, positionSize: position, ownFill: { qty, avgPrice: 5.02 } });
    let state = engine.pairState(PAIR.pairKey)!;
    for (let i = 0; i < 4 && state.phase === 'pending_reconcile'; i++) { h.clock += 31_000; state = await engine.stepPair(PAIR, ctx()); }
    assert.equal(state.phase, phase, name);
    assert.equal(state.orders[0]?.filledQty, name === '一致' ? 5 : 0, name);
    assert.deepEqual([...h.lt.values()].map(row => row.order.qty), name === '一致' ? [5] : [], name);
  }
});

test('旧版本查无归档的委托启动后重新核对', async () => {
  const first = await lostLighter();
  const saved = structuredClone(first.h.state!);
  const order = saved.pairs[PAIR.pairKey]!.orders.find(item => item.leg === 'lighter')!;
  Object.assign(order, { status: 'canceled', note: '已过订单有效期且多次查无，经查单后新鲜账户核验无痕归档' });
  delete order.liveUntil;
  const { h, start, ctx } = harness(saved);
  h.absent.hl = h.absent.lt = true;
  const state = await start().stepPair(PAIR, ctx());
  assert.equal(state.phase, 'pending_reconcile');
  assert.equal(state.orders.find(item => item.leg === 'lighter')?.status, 'unknown');
  assert.equal(h.hl.size + h.lt.size, 0);
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const signalFor = () => new AbortController().signal;

test('Hyperliquid 证据：挂单、成交、实仓逐项读取，缺一项就不给结论', async () => {
  const cloid = cloidOf(0xc000_0000_0001);
  const openRow = { coin: 'xyz:NEAR', side: 'B', limitPx: '5', sz: '1', origSz: '1', oid: 9, cloid, timestamp: START };
  const fillRow = { coin: 'xyz:NEAR', side: 'B', px: '5', sz: '0.01', time: START, oid: 9, tid: 3, cloid, fee: '0', feeToken: 'USDC', crossed: false, dir: 'Open Long', closedPnl: '0', startPosition: '0', hash: '0x0' };
  const read = (over: Record<string, () => Response>) => readHyperliquidAbsentEvidence({
    fetchImpl: async (_url, init) => {
      const { type } = JSON.parse(String(init?.body)) as { type: string };
      return over[type]?.() ?? json(type === 'clearinghouseState'
        ? { time: START, assetPositions: [{ position: { coin: 'xyz:NEAR', szi: '0.01' } }], marginSummary: { accountValue: '1' } } : []);
    },
    user: `0x${'1'.repeat(40)}`, dex: 'xyz', coin: 'xyz:NEAR',
    order: { clientId: 0xc000_0000_0001, oid: null, createdAt: START }, now: () => START, signalFor,
  });
  assert.deepEqual(await read({}), { fetchedAt: START, hasOpenOrderForClientId: false, hasFillForClientId: false, positionSize: 0.01 });
  assert.equal((await read({ frontendOpenOrders: () => json([openRow]) }))?.hasOpenOrderForClientId, true);
  assert.equal((await read({ userFillsByTime: () => json([fillRow]) }))?.hasFillForClientId, true);
  assert.deepEqual(
    (await read({ userFillsByTime: () => json([fillRow, { ...fillRow, tid: 4, px: '5', sz: '0.03' }, fillRow]) }))?.ownFill,
    { qty: 0.04, avgPrice: 5 }, '按成交编号去重汇总',
  );
  for (const type of ['frontendOpenOrders', 'userFillsByTime', 'clearinghouseState']) {
    assert.equal(await read({ [type]: () => json({}, 500) }), null, type);
  }
});

test('Lighter 证据只取原分片实仓，反向分片不能互相抵消', async () => {
  const sizes: Record<string, number> = { 1001: 0.01, 1002: -0.01 };
  const read = (accountIndex?: number) => readLighterAbsentEvidence({
    fetchImpl: async url => {
      const idx = new URL(url).searchParams.get('value') ?? '';
      const size = sizes[idx] ?? 0;
      return json({ code: 200, accounts: [{
        account_index: Number(idx), collateral: '500', available_balance: '400', assets: [],
        positions: [{ market_id: 2, symbol: 'NEAR', sign: Math.sign(size), position: String(Math.abs(size)), avg_entry_price: '5', position_value: '0.05', unrealized_pnl: '0', realized_pnl: '0', liquidation_price: '0' }],
      }] });
    },
    venue: 'lighter', accounts: { lighter: { accountIndex: 1001, accountIndices: [1001, 1002] } } as never, multiShard: true,
    order: { symbol: 'NEAR', ...(accountIndex !== undefined ? { accountIndex } : {}) }, now: () => START, signalFor,
  });
  assert.deepEqual([(await read(1001))?.positionSize, (await read(1002))?.positionSize], [0.01, -0.01]);
  assert.equal(await read(), null, '不知道原分片时不给结论');
  assert.equal(await read(1003), null);
});
