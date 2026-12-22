import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClient } from '../src/crossex/client.ts';
import { openLedger, type ExecutionRecord } from '../src/crossex/ledger.ts';
import { calibratePositionPnl, type CalibratePositionPnlInput } from '../src/crossex/pnl-calibration.ts';
import { legacyKoruSymbol } from '../src/crossex/pair.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import { koreaView, KORU, EWY } from '../src/crossex/korea.ts';
import type { Account, Order, PairConfig } from '../src/crossex/types.ts';
import Decimal from '../src/vendor/decimal.mjs';

const D = Decimal.clone({ precision: 64 });
const GATE_SYM = legacyKoruSymbol('GATE');
const BN_SYM = legacyKoruSymbol('BINANCE');
const OKX_SYM = legacyKoruSymbol('OKX');

const UUID1 = 'ed6f2e0f-8b31-4aa7-b9d8-98e4e9acf4a1';
const UUID2 = 'ec2267fa-74a6-4c99-b10b-65742a409443';
const UUID3 = '670fe153-2196-4dc6-a484-6dec3dad553b';
const UUID4 = '35531ce9-b494-43bb-a4b0-813db159a3f0';
const UUID5 = '90a49b51-cba8-4d2c-9a80-528a91e74298';
const UUID6 = '13b462b3-09cd-4445-bea6-498c7220b171';

function makeOrder(overrides: Partial<Order> & Pick<Order, 'venue' | 'side' | 'qty' | 'filled' | 'average' | 'reduceOnly' | 'text'>): Order {
  return {
    id: 'ord-' + overrides.text,
    price: overrides.average ?? '6.5',
    status: 'FILLED',
    terminal: true,
    at: 1_760_000_000_000,
    ...overrides,
  };
}

function rec(rowid: number, order: Order, jobId = 'job-1'): ExecutionRecord {
  return { rowid, jobId, order };
}

function makeAccount(
  positions: { GATE?: string; BINANCE?: string; OKX?: string; extra?: Record<string, string> },
  details: Record<string, { qty: string; entryPrice?: string; markPrice?: string; unrealizedPnl?: string }>,
): Account {
  const posLegacy = {
    GATE: positions.GATE ?? '0',
    BINANCE: positions.BINANCE ?? '0',
    OKX: positions.OKX ?? '0',
  };
  const positionsBySymbol: Record<string, string> = {
    [GATE_SYM]: posLegacy.GATE,
    [BN_SYM]: posLegacy.BINANCE,
    [OKX_SYM]: posLegacy.OKX,
    ...(positions.extra ?? {}),
  };
  const positionDetails: Account['positionDetails'] = {};
  if (details[GATE_SYM]) positionDetails.GATE = details[GATE_SYM];
  if (details[BN_SYM]) positionDetails.BINANCE = details[BN_SYM];
  if (details[OKX_SYM]) positionDetails.OKX = details[OKX_SYM];
  return {
    uid: '31415',
    at: 1_760_000_100_000,
    equity: '40826.18',
    initialMargin: '3266.68',
    maintenanceMargin: '1124.9',
    available: '37559.5',
    leverage: { GATE: '25', BINANCE: '20', OKX: '5' },
    positions: posLegacy,
    positionsBySymbol,
    positionDetails,
    positionDetailsBySymbol: details,
    openOrders: [],
    risks: {},
    openBlocked: null,
  };
}

function mwaEntry(fills: { qty: string; price: string; isOpen: boolean }[]): { qty: string; entry: string } {
  let q = new D(0), e = new D(0);
  for (const f of fills) {
    const qty = new D(f.qty), px = new D(f.price);
    if (f.isOpen) {
      const next = q.plus(qty);
      e = q.isZero() ? px : q.mul(e).plus(qty.mul(px)).div(next);
      q = next;
    } else {
      q = q.minus(qty);
    }
  }
  return { qty: q.toFixed(), entry: e.toFixed() };
}

test('复现用户实盘案例（存量 5684.9 股部分历史）：单腿买 200 @ 6.286 后只减卖 200 @ 6.274 再新开 200', () => {
  // Gate 原始仓位 5484.9 + 单腿 200@6.286 - br 200@6.274 + 新开 200@6.273 = 5684.9
  const gateEntry = '6.66007822';
  const gateMark = '6.276';
  const gateRawUpnl = new D('5684.9').mul(new D(gateMark).minus(gateEntry)).toDecimalPlaces(4).toFixed();
  const bnEntry = '6.671653';
  const bnMark = '6.276693';
  const bnRawUpnl = new D('-5684.9').mul(new D(bnMark).minus(bnEntry)).toDecimalPlaces(4).toFixed();
  assert.equal(gateRawUpnl, '-2183.4463');
  assert.equal(bnRawUpnl, '2245.3081');

  const account = makeAccount(
    { GATE: '5684.9', BINANCE: '-5684.9' },
    {
      [GATE_SYM]: { qty: '5684.9', entryPrice: gateEntry, markPrice: gateMark, unrealizedPnl: '-2183.4463' },
      [BN_SYM]: { qty: '-5684.9', entryPrice: bnEntry, markPrice: bnMark, unrealizedPnl: '2245.3077' },
    },
  );
  const executions: ExecutionRecord[] = [
    rec(10, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.286', reduceOnly: false, tif: 'POC', text: `koru-m-${UUID1}`, at: 1_760_000_010_000 })),
    rec(11, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.274', reduceOnly: true, tif: 'FOK', text: `koru-br-${UUID3}`, at: 1_760_000_018_000 })),
    rec(12, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.273', reduceOnly: false, tif: 'POC', text: `koru-m-${UUID2}`, at: 1_760_000_050_000 })),
    rec(13, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '200', filled: '200', average: '6.272', reduceOnly: false, orderType: 'MARKET', tif: 'IOC', text: `koru-i-${UUID2}-bec35ab76f49e4af`, at: 1_760_000_050_000 })),
  ];

  const cals = calibratePositionPnl({
    account,
    owned: { GATE: '5684.9', BINANCE: '-5684.9', OKX: '0' },
    executions,
  });
  assert.ok(cals);
  assert.equal(cals[BN_SYM], undefined);
  const gate = cals[GATE_SYM]!;
  assert.equal(gate.status, 'adjusted');
  assert.equal(gate.mode, 'reverse');
  assert.equal(gate.repairCount, 1);
  assert.equal(gate.cancelledQty, '200');
  assert.equal(gate.repairRealizedPnl, '-2.4');
  // 校准偏移精确为 -77.64 USDT 左右
  assert.ok(new D(gate.pnlDelta!).minus('-77.6385').abs().lt('0.01'), `unexpected delta ${gate.pnlDelta}`);
  // 校准后 Gate 浮盈 ≈ -2261.0848，三腿合计 ≈ -15.7771（消除 +61.86 意外浮盈）
  const combined = new D(gate.unrealizedPnl!).plus('2245.3077');
  assert.ok(combined.minus('-15.777').abs().lt('0.01'), `unexpected combined ${combined.toFixed()}`);
});

test('完整历史模式（full）：精确复算与外部单均价不符时 fail-closed', () => {
  const raw = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '200', price: '6.2', isOpen: true },
    { qty: '200', price: '6.18', isOpen: false },
    { qty: '300', price: '6.3', isOpen: true },
  ]);
  const trueStats = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '300', price: '6.3', isOpen: true },
  ]);
  const mark = '6.25';
  const rawUpnl = new D('1300').mul(new D(mark).minus(raw.entry)).toFixed(8);
  const trueUpnl = new D('1300').mul(new D(mark).minus(trueStats.entry)).toFixed(8);

  const account = makeAccount(
    { GATE: '1300', BINANCE: '-1300' },
    {
      [GATE_SYM]: { qty: '1300', entryPrice: raw.entry, markPrice: mark, unrealizedPnl: rawUpnl },
      [BN_SYM]: { qty: '-1300', entryPrice: '6.84', markPrice: mark, unrealizedPnl: new D('-1300').mul(new D(mark).minus('6.84')).toFixed(8) },
    },
  );
  const executions: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', side: 'BUY', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-m-${UUID1}` })),
    rec(2, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '1000', filled: '1000', average: '7.01', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001` })),
    rec(3, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID2}` })),
    rec(4, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.18', reduceOnly: true, text: `koru-br-${UUID3}` })),
    rec(5, makeOrder({ venue: 'GATE', side: 'BUY', qty: '300', filled: '300', average: '6.3', reduceOnly: false, text: `koru-m-${UUID4}` })),
    rec(6, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '300', filled: '300', average: '6.3', reduceOnly: false, text: `koru-i-${UUID4}-0000000000000002` })),
  ];

  const cals = calibratePositionPnl({ account, owned: { GATE: '1300', BINANCE: '-1300', OKX: '0' }, executions });
  assert.equal(cals?.[GATE_SYM]?.status, 'adjusted');
  assert.equal(cals?.[GATE_SYM]?.mode, 'full');
  assert.ok(new D(cals![GATE_SYM]!.entryPrice!).minus(trueStats.entry).abs().lt('1e-8'));
  assert.ok(new D(cals![GATE_SYM]!.unrealizedPnl!).minus(trueUpnl).abs().lt('1e-6'));
  assert.equal(cals?.[GATE_SYM]?.repairRealizedPnl, '-4');

  // 若交易所均价被外部成交改偏，full 模式交叉复核失败 -> fail-closed
  const tampered = makeAccount(
    { GATE: '1300', BINANCE: '-1300' },
    {
      [GATE_SYM]: { qty: '1300', entryPrice: '6.99', markPrice: mark, unrealizedPnl: new D('1300').mul(new D(mark).minus('6.99')).toFixed(8) },
      [BN_SYM]: { qty: '-1300', entryPrice: '6.84', markPrice: mark, unrealizedPnl: '767' },
    },
  );
  const bad = calibratePositionPnl({ account: tampered, owned: { GATE: '1300', BINANCE: '-1300', OKX: '0' }, executions });
  assert.equal(bad?.[GATE_SYM]?.status, 'unavailable');
  assert.match(bad![GATE_SYM]!.reason!, /外部成交/);
});

test('部分对冲 + 跨腿 rowid 乱序（koru-i 先于 koru-m 落库）+ 残腿 koru-br-：只抵消未对冲残腿 120 股', () => {
  const raw = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '200', price: '6.2', isOpen: true },
    { qty: '120', price: '6.19', isOpen: false },
  ]);
  const expected = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '80', price: '6.2', isOpen: true },
  ]);
  const mark = '6.2';
  const account = makeAccount(
    { GATE: '1080', BINANCE: '-1080' },
    {
      [GATE_SYM]: { qty: '1080', entryPrice: raw.entry, markPrice: mark, unrealizedPnl: new D('1080').mul(new D(mark).minus(raw.entry)).toFixed(8) },
      [BN_SYM]: { qty: '-1080', entryPrice: '6.94', markPrice: mark, unrealizedPnl: new D('-1080').mul(new D(mark).minus('6.94')).toFixed(8) },
    },
  );
  const executions: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', side: 'BUY', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-m-${UUID1}` })),
    rec(2, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001` })),
    // Binance 对冲单 rowid=3 早于 Gate Maker 终态 rowid=4
    rec(3, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '80', filled: '80', average: '6.2', reduceOnly: false, text: `koru-i-${UUID2}-0000000000000002` })),
    rec(4, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID2}` })),
    rec(5, makeOrder({ venue: 'GATE', side: 'SELL', qty: '120', filled: '120', average: '6.19', reduceOnly: true, text: `koru-br-${UUID3}` })),
  ];
  const cals = calibratePositionPnl({ account, owned: { GATE: '1080', BINANCE: '-1080', OKX: '0' }, executions });
  assert.equal(cals?.[GATE_SYM]?.status, 'adjusted');
  assert.equal(cals?.[GATE_SYM]?.cancelledQty, '120');
  assert.equal(cals?.[GATE_SYM]?.repairRealizedPnl, '-1.2');
  assert.ok(new D(cals![GATE_SYM]!.entryPrice!).minus(expected.entry).abs().lt('1e-8'));
  assert.equal(cals?.[BN_SYM], undefined);
});

test('Case 2（对侧 koru-bh- 补开）与 Case 3（对侧 koru-br- 补平）均不误校准', () => {
  const account = makeAccount(
    { GATE: '1000', BINANCE: '-1000' },
    {
      [GATE_SYM]: { qty: '1000', entryPrice: '6.8', markPrice: '6.5', unrealizedPnl: '-300' },
      [BN_SYM]: { qty: '-1000', entryPrice: '6.81', markPrice: '6.5', unrealizedPnl: '310' },
    },
  );
  // Case 2: Gate 单腿买 200，Binance 用 koru-bh- 卖 200 补齐；随后 Gate 单腿卖 200，Binance 用 koru-br- 买 200 补齐（Case 3）
  const executions: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', side: 'BUY', qty: '1000', filled: '1000', average: '6.8', reduceOnly: false, text: `koru-m-${UUID1}` })),
    rec(2, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '1000', filled: '1000', average: '6.81', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001` })),
    rec(3, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.4', reduceOnly: false, text: `koru-m-${UUID2}` })),
    rec(4, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '200', filled: '200', average: '6.4', reduceOnly: false, text: `koru-bh-${UUID3}` })),
    rec(5, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.3', reduceOnly: true, text: `koru-m-${UUID4}` })),
    rec(6, makeOrder({ venue: 'BINANCE', side: 'BUY', qty: '200', filled: '200', average: '6.3', reduceOnly: true, text: `koru-br-${UUID5}` })),
  ];
  const cals = calibratePositionPnl({ account, owned: { GATE: '1000', BINANCE: '-1000', OKX: '0' }, executions });
  assert.equal(cals, undefined);
});

test('Case 4（平仓期单腿卖 + 同腿 koru-bh- 买回）：精准恢复旧均价；全仓平零后重开则 fail-closed', () => {
  const raw = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '200', price: '6.2', isOpen: false },
    { qty: '200', price: '6.18', isOpen: true },
  ]);
  const mark = '6.25';
  const account = makeAccount(
    { GATE: '1000', BINANCE: '-1000' },
    {
      [GATE_SYM]: { qty: '1000', entryPrice: raw.entry, markPrice: mark, unrealizedPnl: new D('1000').mul(new D(mark).minus(raw.entry)).toFixed(8) },
      [BN_SYM]: { qty: '-1000', entryPrice: '7', markPrice: mark, unrealizedPnl: '750' },
    },
  );
  // 部分历史（起仓 1000 不在窗口内）
  const partialExecs: ExecutionRecord[] = [
    rec(10, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.2', reduceOnly: true, text: `koru-m-${UUID1}` })),
    rec(11, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.18', reduceOnly: false, text: `koru-bh-${UUID2}` })),
  ];
  const cals = calibratePositionPnl({ account, owned: { GATE: '1000', BINANCE: '-1000', OKX: '0' }, executions: partialExecs });
  assert.equal(cals?.[GATE_SYM]?.status, 'adjusted');
  assert.equal(cals?.[GATE_SYM]?.mode, 'reverse');
  assert.ok(new D(cals![GATE_SYM]!.entryPrice!).minus('7').abs().lt('1e-8'));
  assert.ok(new D(cals![GATE_SYM]!.unrealizedPnl!).minus('-750').abs().lt('1e-6'));
  assert.equal(cals?.[GATE_SYM]?.repairRealizedPnl, '4');

  // 极端边界：总仓位仅 200，卖 200 归零后再 koru-bh- 买 200 重开 -> 零仓截断 -> fail-closed
  const resetAcc = makeAccount(
    { GATE: '200', BINANCE: '-200' },
    {
      [GATE_SYM]: { qty: '200', entryPrice: '6.18', markPrice: mark, unrealizedPnl: '14' },
      [BN_SYM]: { qty: '-200', entryPrice: '7', markPrice: mark, unrealizedPnl: '150' },
    },
  );
  const resetCal = calibratePositionPnl({ account: resetAcc, owned: { GATE: '200', BINANCE: '-200', OKX: '0' }, executions: partialExecs });
  assert.equal(resetCal?.[GATE_SYM]?.status, 'unavailable');
});

test('跨任务多次单腿平衡 + 后续普通部分平仓（偏移按剩余比例收缩）+ 存在新残腿时仍精准', () => {
  // 存量 1000@7.00 -> 单腿1(200@6.20, br 200@6.18) -> 单腿2(100@6.10, br 100@6.09) -> 普通平仓 400 -> 新残腿买 50@6.00
  const raw = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '200', price: '6.2', isOpen: true },
    { qty: '200', price: '6.18', isOpen: false },
    { qty: '100', price: '6.1', isOpen: true },
    { qty: '100', price: '6.09', isOpen: false },
    { qty: '400', price: '6.3', isOpen: false },
    { qty: '50', price: '6', isOpen: true },
  ]);
  const expected = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '400', price: '6.3', isOpen: false },
    { qty: '50', price: '6', isOpen: true },
  ]);
  const mark = '6.05';
  const account = makeAccount(
    { GATE: '650', BINANCE: '-600' },
    {
      [GATE_SYM]: { qty: '650', entryPrice: raw.entry, markPrice: mark, unrealizedPnl: new D('650').mul(new D(mark).minus(raw.entry)).toFixed(8) },
      [BN_SYM]: { qty: '-600', entryPrice: '7', markPrice: mark, unrealizedPnl: '570' },
    },
  );
  const executions: ExecutionRecord[] = [
    rec(10, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID1}` }), 'job-1'),
    rec(11, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.18', reduceOnly: true, text: `koru-br-${UUID2}` }), 'job-1'),
    rec(12, makeOrder({ venue: 'GATE', side: 'BUY', qty: '100', filled: '100', average: '6.1', reduceOnly: false, text: `koru-m-${UUID3}` }), 'job-2'),
    rec(13, makeOrder({ venue: 'GATE', side: 'SELL', qty: '100', filled: '100', average: '6.09', reduceOnly: true, text: `koru-br-${UUID4}` }), 'job-2'),
    rec(14, makeOrder({ venue: 'GATE', side: 'SELL', qty: '400', filled: '400', average: '6.3', reduceOnly: true, text: `koru-m-${UUID5}` }), 'job-3'),
    rec(15, makeOrder({ venue: 'BINANCE', side: 'BUY', qty: '400', filled: '400', average: '6.3', reduceOnly: true, text: `koru-i-${UUID5}-0000000000000005` }), 'job-3'),
    rec(16, makeOrder({ venue: 'GATE', side: 'BUY', qty: '50', filled: '50', average: '6', reduceOnly: false, text: `koru-m-${UUID6}` }), 'job-4'),
  ];
  const cals = calibratePositionPnl({ account, owned: { GATE: '650', BINANCE: '-600', OKX: '0' }, executions });
  assert.equal(cals?.[GATE_SYM]?.status, 'adjusted');
  assert.equal(cals?.[GATE_SYM]?.repairCount, 2);
  assert.equal(cals?.[GATE_SYM]?.cancelledQty, '300');
  assert.equal(cals?.[GATE_SYM]?.repairRealizedPnl, '-5'); // -4 + -1
  assert.ok(new D(cals![GATE_SYM]!.entryPrice!).minus(expected.entry).abs().lt('1e-8'));
});

test('空头腿（OKX）单腿开空 + koru-br- 买平、通用等量双腿与非等量组合 fail-closed', () => {
  // OKX 空头 -1000@7.00 -> 单腿卖 200@6.20 -> koru-br- 买·只减 200@6.18
  const raw = mwaEntry([
    { qty: '1000', price: '7', isOpen: true },
    { qty: '200', price: '6.2', isOpen: true },
    { qty: '200', price: '6.18', isOpen: false },
  ]);
  const mark = '6.25';
  const okxAcc = makeAccount(
    { GATE: '1000', OKX: '-1000' },
    {
      [GATE_SYM]: { qty: '1000', entryPrice: '7', markPrice: mark, unrealizedPnl: '-750' },
      [OKX_SYM]: { qty: '-1000', entryPrice: raw.entry, markPrice: mark, unrealizedPnl: new D('-1000').mul(new D(mark).minus(raw.entry)).toFixed(8) },
    },
  );
  const okxExecs: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', side: 'BUY', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-m-${UUID1}` })),
    rec(2, makeOrder({ venue: 'OKX', side: 'SELL', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001` })),
    rec(3, makeOrder({ venue: 'OKX', side: 'SELL', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID2}` })),
    rec(4, makeOrder({ venue: 'OKX', side: 'BUY', qty: '200', filled: '200', average: '6.18', reduceOnly: true, text: `koru-br-${UUID3}` })),
  ];
  const okxCals = calibratePositionPnl({ account: okxAcc, owned: { GATE: '1000', BINANCE: '0', OKX: '-1000' }, executions: okxExecs });
  assert.equal(okxCals?.[OKX_SYM]?.status, 'adjusted');
  assert.ok(new D(okxCals![OKX_SYM]!.entryPrice!).minus('7').abs().lt('1e-8'));
  assert.ok(new D(okxCals![OKX_SYM]!.unrealizedPnl!).minus('750').abs().lt('1e-6'));
  assert.equal(okxCals?.[OKX_SYM]?.repairRealizedPnl, '4'); // 空头卖 6.20 买 6.18 -> +4

  // 通用等量双腿
  const symA = 'GATE_FUTURE_ETH_USDT', symB = 'BINANCE_FUTURE_ETH_USDT';
  const ethPair: PairConfig = {
    id: 'eth-gate-bn',
    legA: { venue: 'GATE', symbol: symA, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: symB, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const ethRaw = mwaEntry([{ qty: '10', price: '3000', isOpen: true }, { qty: '2', price: '2800', isOpen: true }, { qty: '2', price: '2790', isOpen: false }]);
  const ethAcc = makeAccount(
    { extra: { [symA]: '10', [symB]: '-10' } },
    {
      [symA]: { qty: '10', entryPrice: ethRaw.entry, markPrice: '2800', unrealizedPnl: new D('10').mul(new D('2800').minus(ethRaw.entry)).toFixed(8) },
      [symB]: { qty: '-10', entryPrice: '3000', markPrice: '2800', unrealizedPnl: '2000' },
    },
  );
  const ethExecs: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', symbol: symA, side: 'BUY', qty: '10', filled: '10', average: '3000', reduceOnly: false, text: `cx-m-${UUID1}` })),
    rec(2, makeOrder({ venue: 'BINANCE', symbol: symB, side: 'SELL', qty: '10', filled: '10', average: '3000', reduceOnly: false, text: `cx-i-${UUID1}-0000000000000001` })),
    rec(3, makeOrder({ venue: 'GATE', symbol: symA, side: 'BUY', qty: '2', filled: '2', average: '2800', executedAmount: '5600.2', reduceOnly: false, text: `cx-m-${UUID2}` })),
    rec(4, makeOrder({ venue: 'GATE', symbol: symA, side: 'SELL', qty: '2', filled: '2', average: '2790', reduceOnly: true, text: `cx-br-${UUID3}` })),
  ];
  const ethCals = calibratePositionPnl({
    account: ethAcc,
    owned: { GATE: '0', BINANCE: '0', OKX: '0' },
    ownedBySymbol: { [symA]: '10', [symB]: '-10' },
    activePair: ethPair,
    executions: ethExecs,
  });
  assert.equal(ethCals?.[symA]?.status, 'adjusted');
  assert.ok(new D(ethCals![symA]!.entryPrice!).minus('3000').abs().lt('1e-8'));
  // executedAmount 优先：5600.2/2 = 2800.1 -> 2*(2790 - 2800.1) = -20.2
  assert.equal(ethCals?.[symA]?.repairRealizedPnl, '-20.2');

  // 非等量组合（KORU/EWY）自动 fail-closed
  const krPair: PairConfig = {
    id: 'korea-koru-ewy',
    legA: { venue: 'BINANCE', symbol: KORU, side: 'SHORT' },
    legB: { venue: 'GATE', symbol: EWY, side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  };
  const krAcc = makeAccount(
    { extra: { [KORU]: '-100', [EWY]: '20' } },
    {
      [KORU]: { qty: '-100', entryPrice: '6.5', markPrice: '6.2', unrealizedPnl: '30' },
      [EWY]: { qty: '20', entryPrice: '100', markPrice: '98', unrealizedPnl: '-40' },
    },
  );
  const krExecs: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', symbol: EWY, side: 'BUY', qty: '20', filled: '20', average: '100', reduceOnly: false, text: `cx-m-${UUID1}` })),
    rec(2, makeOrder({ venue: 'GATE', symbol: EWY, side: 'SELL', qty: '5', filled: '5', average: '99', reduceOnly: true, text: `cx-br-${UUID2}` })),
  ];
  const krCals = calibratePositionPnl({
    account: krAcc,
    owned: { GATE: '0', BINANCE: '0', OKX: '0' },
    ownedBySymbol: { [KORU]: '-100', [EWY]: '20' },
    activePair: krPair,
    executions: krExecs,
  });
  assert.equal(krCals?.[EWY]?.status, 'unavailable');
  assert.match(krCals![EWY]!.reason!, /非等量/);
});

test('全部 fail-closed 失败路径与 0 成交挂单不降级验证', () => {
  const raw = mwaEntry([{ qty: '1000', price: '7', isOpen: true }, { qty: '200', price: '6.2', isOpen: true }, { qty: '200', price: '6.18', isOpen: false }]);
  const mark = '6.25';
  const baseAccount = makeAccount(
    { GATE: '1000', BINANCE: '-1000' },
    {
      [GATE_SYM]: { qty: '1000', entryPrice: raw.entry, markPrice: mark, unrealizedPnl: new D('1000').mul(new D(mark).minus(raw.entry)).toFixed(8) },
      [BN_SYM]: { qty: '-1000', entryPrice: '7', markPrice: mark, unrealizedPnl: '750' },
    },
  );
  const baseExecs: ExecutionRecord[] = [
    rec(1, makeOrder({ venue: 'GATE', side: 'BUY', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-m-${UUID1}`, at: 1_760_000_005_000 })),
    rec(2, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001`, at: 1_760_000_005_000 })),
    rec(3, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID2}`, at: 1_760_000_010_000 })),
    rec(4, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.18', reduceOnly: true, text: `koru-br-${UUID3}`, at: 1_760_000_018_000 })),
  ];
  const baseInput = (): CalibratePositionPnlInput => ({
    account: structuredClone(baseAccount),
    owned: { GATE: '1000', BINANCE: '-1000', OKX: '0' },
    executions: baseExecs,
  });

  // 1. 0 成交挂单在盘口等待 -> 不降级，仍保持精准校准
  const resting = baseInput();
  resting.account!.openOrders = [makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '0', average: null, reduceOnly: false, status: 'OPEN', terminal: false, text: `koru-m-${UUID4}` })];
  resting.job = {
    id: 'j1', status: 'running', message: '', done: '1000', batches: 1, nextAt: 0, createdAt: 0, validUntil: 0, updatedAt: 0, lastOrders: [],
    plan: { action: 'open', short: 'BINANCE', qty: '2000', slice: '200', intervalSec: 5, spreadBps: '0', slippageBps: '10', capital: '10000', gateLeverage: '25', shortLeverage: '20', feeBps: '2', dividend: '0', mode: 'maker' },
    pending: { venue: 'GATE', side: 'BUY', qty: '200', price: '6.2', reduceOnly: false, tif: 'POC', text: `koru-m-${UUID4}` },
    makerFilled: '0',
  };
  assert.equal(calibratePositionPnl(resting)?.[GATE_SYM]?.status, 'adjusted');

  // 2. 在途 makerFilled > 0 -> fail-closed
  const partialFlight = structuredClone(resting);
  partialFlight.job!.makerFilled = '50';
  assert.equal(calibratePositionPnl(partialFlight)?.[GATE_SYM]?.status, 'unavailable');

  // 3. 实仓与本模块不符 -> fail-closed
  const mismatch = baseInput();
  mismatch.owned = { GATE: '900', BINANCE: '-1000', OKX: '0' };
  assert.equal(calibratePositionPnl(mismatch)?.[GATE_SYM]?.status, 'unavailable');

  // 4. book.blocked -> fail-closed
  const blocked = baseInput();
  blocked.blocked = true;
  assert.equal(calibratePositionPnl(blocked)?.[GATE_SYM]?.status, 'unavailable');

  // 5. 窗口内 ADL -> fail-closed
  const withAdl = baseInput();
  withAdl.adl = { seen: [{ id: 'a1', symbol: GATE_SYM, side: 'SELL', filled: '10', created: 1_760_000_020_000, at: 1_760_000_020_000 }] };
  assert.equal(calibratePositionPnl(withAdl)?.[GATE_SYM]?.status, 'unavailable');

  // 6. 窗口内非零 rebalance -> fail-closed
  const withReb = baseInput();
  withReb.rebalance = {
    config: { enabled: false, bandPct: '2', slippageBps: '10', cooldownSec: 60, maxOrderUsd: '1000', maxDailyUsd: '5000', tierGuard: 'cap', targetBps: '0' } as never,
    lastAutoNyDate: null, lastAutoAt: null, pending: null, cooldownUntil: null, consecutiveZeroFills: 0,
    lastResult: { at: 1_760_000_025_000, status: 'aligned', message: 'ok', symbol: GATE_SYM, filledQty: '10' },
  };
  assert.equal(calibratePositionPnl(withReb)?.[GATE_SYM]?.status, 'unavailable');

  // 7. 非法 create_time -> fail-closed
  const badCreated = baseInput();
  badCreated.positionIdentitiesBySymbol = { [GATE_SYM]: ['pos-1', '0'] };
  assert.equal(calibratePositionPnl(badCreated)?.[GATE_SYM]?.status, 'unavailable');

  // 8. 合法 create_time 截断旧仓位/旧 UID 的历史平衡单 -> 不误校准新仓
  const newCycle = baseInput();
  newCycle.account = makeAccount(
    { GATE: '500', BINANCE: '-500' },
    {
      [GATE_SYM]: { qty: '500', entryPrice: '6.3', markPrice: mark, unrealizedPnl: '-25' },
      [BN_SYM]: { qty: '-500', entryPrice: '6.3', markPrice: mark, unrealizedPnl: '25' },
    },
  );
  newCycle.owned = { GATE: '500', BINANCE: '-500', OKX: '0' };
  newCycle.executions = [
    ...baseExecs,
    rec(5, makeOrder({ venue: 'GATE', side: 'BUY', qty: '500', filled: '500', average: '6.3', reduceOnly: false, text: `koru-m-${UUID5}`, at: 1_760_000_500_000 })),
    rec(6, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '500', filled: '500', average: '6.3', reduceOnly: false, text: `koru-i-${UUID5}-0000000000000005`, at: 1_760_000_500_000 })),
  ];
  newCycle.positionIdentitiesBySymbol = { [GATE_SYM]: ['pos-new', '1760000499000'] };
  assert.equal(calibratePositionPnl(newCycle), undefined);

  // 9. 非线性合约 uPnL（例如 10x 合约乘数）-> fail-closed
  const nonLinear = baseInput();
  nonLinear.account!.positionDetails!.GATE!.unrealizedPnl = '-5000';
  nonLinear.account!.positionDetailsBySymbol![GATE_SYM]!.unrealizedPnl = '-5000';
  assert.equal(calibratePositionPnl(nonLinear)?.[GATE_SYM]?.status, 'unavailable');

  // 10. executions 剪枝导致 br 缺少前置单腿 -> 栈下溢 fail-closed
  const pruned = baseInput();
  pruned.executions = [baseExecs[3]!];
  assert.equal(calibratePositionPnl(pruned)?.[GATE_SYM]?.status, 'unavailable');

  // 11. 存量倒推放大系数超限 (>50)：总仓 100，随后加仓 9900 归属窗口 -> Q/Q_prev = 100 > 50 -> fail-closed
  const hugeAmp = baseInput();
  hugeAmp.account = makeAccount(
    { GATE: '10000', BINANCE: '-10000' },
    {
      [GATE_SYM]: { qty: '10000', entryPrice: '6.5', markPrice: '6.4', unrealizedPnl: '-1000' },
      [BN_SYM]: { qty: '-10000', entryPrice: '6.5', markPrice: '6.4', unrealizedPnl: '1000' },
    },
  );
  hugeAmp.owned = { GATE: '10000', BINANCE: '-10000', OKX: '0' };
  hugeAmp.executions = [
    rec(10, makeOrder({ venue: 'GATE', side: 'BUY', qty: '100', filled: '100', average: '6.2', reduceOnly: false, text: `koru-m-${UUID1}` })),
    rec(11, makeOrder({ venue: 'GATE', side: 'SELL', qty: '100', filled: '100', average: '6.18', reduceOnly: true, text: `koru-br-${UUID2}` })),
    rec(12, makeOrder({ venue: 'GATE', side: 'BUY', qty: '9900', filled: '9900', average: '6.5', reduceOnly: false, text: `koru-m-${UUID3}` })),
    rec(13, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '9900', filled: '9900', average: '6.5', reduceOnly: false, text: `koru-i-${UUID3}-0000000000000003` })),
  ];
  assert.equal(calibratePositionPnl(hugeAmp)?.[GATE_SYM]?.status, 'unavailable');
  assert.match(calibratePositionPnl(hugeAmp)![GATE_SYM]!.reason!, /放大/);

  // 12) 历史账本中混入空/残缺旧执行记录（如 pruneExecs 裁剪过渡或历史占位 `{}`）不崩溃且不影响校准
  const emptyBase = baseInput();
  const withEmptyRows = calibratePositionPnl({
    ...emptyBase,
    executions: [
      { rowid: 0, jobId: 'retired-job', order: {} as Order },
      ...emptyBase.executions,
    ],
  });
  assert.equal(withEmptyRows?.[GATE_SYM]?.status, 'adjusted');

  // 13) [R2 P1-1] executionsTruncated=true 严格 fail-closed
  const truncRes = calibratePositionPnl({ ...baseInput(), executionsTruncated: true });
  assert.equal(truncRes?.[GATE_SYM]?.status, 'unavailable');
  assert.match(truncRes![GATE_SYM]!.reason!, /截断/);

  // 14) [R2 P1-2] LEGACY_SYM_SET 成员处于 koreaPair / exdiv(navQtyRatio/indexQtyRatio) / 非 1:1 / 同向组合时全部 fail-closed
  const krOnKoruPair: PairConfig = {
    id: 'korea-koru-ewy',
    legA: { venue: 'BINANCE', symbol: KORU, side: 'SHORT' },
    legB: { venue: 'GATE', symbol: EWY, side: 'LONG' },
    ratioMode: 'notional',
    ratio: '3',
  };
  const krOnKoruAcc = makeAccount(
    { BINANCE: '-100', extra: { [KORU]: '-100', [EWY]: '20' } },
    {
      [KORU]: { qty: '-100', entryPrice: '6.5', markPrice: '6.2', unrealizedPnl: '30' },
      [EWY]: { qty: '20', entryPrice: '100', markPrice: '98', unrealizedPnl: '-40' },
    },
  );
  const krOnKoruRes = calibratePositionPnl({
    account: krOnKoruAcc,
    owned: { GATE: '0', BINANCE: '-100', OKX: '0' },
    ownedBySymbol: { [KORU]: '-100', [EWY]: '20' },
    activePair: krOnKoruPair,
    executions: [
      rec(1, makeOrder({ venue: 'BINANCE', symbol: KORU, side: 'SELL', qty: '100', filled: '100', average: '6.5', reduceOnly: false, text: `cx-m-${UUID1}` })),
      rec(2, makeOrder({ venue: 'BINANCE', symbol: KORU, side: 'SELL', qty: '20', filled: '20', average: '6.3', reduceOnly: false, text: `cx-m-${UUID2}` })),
      rec(3, makeOrder({ venue: 'BINANCE', symbol: KORU, side: 'BUY', qty: '20', filled: '20', average: '6.32', reduceOnly: true, text: `cx-br-${UUID3}` })),
    ],
  });
  assert.equal(krOnKoruRes?.[KORU]?.status, 'unavailable');
  assert.match(krOnKoruRes![KORU]!.reason!, /非等量/);

  const exdivPair: PairConfig = {
    id: 'exdiv-koru',
    legA: { venue: 'GATE', symbol: GATE_SYM, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: BN_SYM, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
    navQtyRatio: '1.05',
  };
  const exdivRes = calibratePositionPnl({ ...baseInput(), activePair: exdivPair });
  assert.equal(exdivRes?.[GATE_SYM]?.status, 'unavailable');
  assert.match(exdivRes![GATE_SYM]!.reason!, /非等量/);

  const ratio2Pair: PairConfig = {
    id: 'eth-1to2',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '2',
  };
  const r2Acc = makeAccount(
    { extra: { GATE_FUTURE_ETH_USDT: '10', BINANCE_FUTURE_ETH_USDT: '-20' } },
    {
      GATE_FUTURE_ETH_USDT: { qty: '10', entryPrice: '3000', markPrice: '2900', unrealizedPnl: '-1000' },
      BINANCE_FUTURE_ETH_USDT: { qty: '-20', entryPrice: '3000', markPrice: '2900', unrealizedPnl: '2000' },
    },
  );
  const r2Res = calibratePositionPnl({
    account: r2Acc,
    owned: { GATE: '0', BINANCE: '0', OKX: '0' },
    ownedBySymbol: { GATE_FUTURE_ETH_USDT: '10', BINANCE_FUTURE_ETH_USDT: '-20' },
    activePair: ratio2Pair,
    executions: [
      rec(1, makeOrder({ venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '10', filled: '10', average: '3000', reduceOnly: false, text: `cx-m-${UUID1}` })),
      rec(2, makeOrder({ venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SELL', qty: '20', filled: '20', average: '3000', reduceOnly: false, text: `cx-i-${UUID1}-0000000000000001` })),
      rec(3, makeOrder({ venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '2', filled: '2', average: '2900', reduceOnly: false, text: `cx-m-${UUID2}` })),
      rec(4, makeOrder({ venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', qty: '2', filled: '2', average: '2890', reduceOnly: true, text: `cx-br-${UUID3}` })),
    ],
  });
  assert.equal(r2Res?.GATE_FUTURE_ETH_USDT?.status, 'unavailable');
  assert.match(r2Res!.GATE_FUTURE_ETH_USDT!.reason!, /非等量/);

  // 15) [R2 P1-3] 对侧平零（partnerAccQty=0）或先平零再重开导致 partnerWindow 遗漏历史 Case 2 bh，严格 fail-closed
  const zeroPartnerRaw = mwaEntry([
    { qty: '200', price: '7', isOpen: true },
    { qty: '200', price: '6.2', isOpen: true },
    { qty: '200', price: '6.5', isOpen: false },
  ]);
  const zeroPartnerAcc = makeAccount(
    { GATE: '200', BINANCE: '0' },
    {
      [GATE_SYM]: { qty: '200', entryPrice: zeroPartnerRaw.entry, markPrice: '6.5', unrealizedPnl: new D('200').mul(new D('6.5').minus(zeroPartnerRaw.entry)).toFixed(6) },
    },
  );
  const zeroPartnerRes = calibratePositionPnl({
    account: zeroPartnerAcc,
    owned: { GATE: '200', BINANCE: '0', OKX: '0' },
    executions: [
      rec(1, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '7', reduceOnly: false, text: `koru-m-${UUID1}` })),
      rec(2, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '200', filled: '200', average: '7', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001` })),
      rec(3, makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID2}` })),
      rec(4, makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '200', filled: '200', average: '6.21', reduceOnly: false, text: `koru-bh-${UUID3}` })),
      rec(5, makeOrder({ venue: 'BINANCE', side: 'BUY', qty: '400', filled: '400', average: '6.5', reduceOnly: true, text: `cx-m-${UUID4}` })),
      rec(6, makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.5', reduceOnly: true, text: `koru-br-${UUID5}` })),
    ],
  });
  assert.equal(zeroPartnerRes?.[GATE_SYM]?.status, 'unavailable');
  assert.match(zeroPartnerRes![GATE_SYM]!.reason!, /对侧生命周期不完整/);

  // 16) [R2 P1-4] 窗口内调仓成交被后续 skipped/capped/failed 或 lastAutoAt 覆盖时仍严格 fail-closed
  const skippedReb = baseInput();
  skippedReb.rebalance = {
    config: { enabled: true, mode: 'interval', windowStartBeforeCloseMin: 15, windowEndBeforeCloseMin: 5, intervalMin: 10, minDriftPct: 1, minDeltaUsd: 50, forceDeltaUsd: 500, slippageBps: 10, tierGuard: 'cap' },
    lastAutoNyDate: null, lastAutoAt: null, pending: null, cooldownUntil: null, consecutiveZeroFills: 1,
    lastResult: { at: 1_760_000_005_000, status: 'skipped', message: 'IOC 0 成交', symbol: GATE_SYM, filledQty: '0' },
  };
  assert.equal(calibratePositionPnl(skippedReb)?.[GATE_SYM]?.status, 'unavailable');
  assert.match(calibratePositionPnl(skippedReb)![GATE_SYM]!.reason!, /调仓/);

  const autoAtReb = baseInput();
  autoAtReb.rebalance = {
    config: { enabled: true, mode: 'interval', windowStartBeforeCloseMin: 15, windowEndBeforeCloseMin: 5, intervalMin: 10, minDriftPct: 1, minDeltaUsd: 50, forceDeltaUsd: 500, slippageBps: 10, tierGuard: 'cap' },
    lastAutoNyDate: '2026-12-22', lastAutoAt: 1_760_000_005_000, pending: null, cooldownUntil: null, consecutiveZeroFills: 0,
    lastResult: null,
  };
  assert.equal(calibratePositionPnl(autoAtReb)?.[GATE_SYM]?.status, 'unavailable');

  // 17) [R2 P2-1] createdMs 为空时非有限 order.at 严格 fail-closed（防 windowFloorAt=NaN 绕过事件守卫）
  const badAt = baseInput();
  badAt.executions = badAt.executions.map((e, i) => i === 0 ? { ...e, order: { ...e.order, at: Number.NaN } } : e);
  assert.equal(calibratePositionPnl(badAt)?.[GATE_SYM]?.status, 'unavailable');
  assert.match(calibratePositionPnl(badAt)![GATE_SYM]!.reason!, /时间戳/);

  // 18) [R2 P2-2] 缺少 markPrice 时严格 fail-closed（不跳过线性合约口径核验）
  const noMark = baseInput();
  delete noMark.account!.positionDetails!.GATE!.markPrice;
  delete noMark.account!.positionDetailsBySymbol![GATE_SYM]!.markPrice;
  assert.equal(calibratePositionPnl(noMark)?.[GATE_SYM]?.status, 'unavailable');
  assert.match(calibratePositionPnl(noMark)![GATE_SYM]!.reason!, /标记价/);

  // 19) [R2 P3-1] 平衡单前缀与开平方向矛盾时严格 fail-closed
  const badBalPrefix = baseInput();
  badBalPrefix.executions = badBalPrefix.executions.map((e, i) =>
    i === 3 ? { ...e, order: { ...e.order, text: `koru-bh-${UUID4}` } } : e);
  assert.equal(calibratePositionPnl(badBalPrefix)?.[GATE_SYM]?.status, 'unavailable');
  assert.match(calibratePositionPnl(badBalPrefix)![GATE_SYM]!.reason!, /矛盾/);
});

test('服务集成：openCrossEx 在 history=0/1 下均输出校准、不污染 account/latestAccount/koreaView、不外泄 position_id', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crossex-pnl-cal-'));
  let service: ReturnType<typeof openCrossEx> | null = null;
  t.after(() => {
    service?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const now = Date.now();
  const createTime = now - 60_000;
  const raw = mwaEntry([{ qty: '1000', price: '7', isOpen: true }, { qty: '200', price: '6.2', isOpen: true }, { qty: '200', price: '6.18', isOpen: false }]);
  const rawEntry8 = new D(raw.entry).toFixed(8);
  const mark = '6.25';
  const rawGateUpnl = new D('1000').mul(new D(mark).minus(rawEntry8)).toFixed(4);
  const bnUpnl = '750.0000';
  const SECRET_POS_ID = 'SECRET-POS-ID-99887766';
  const SECRET_BN_ID = 'SECRET-BN-ID-55443322';

  let seeded = false;
  let historyCalls = 0;
  const mockFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname.slice('/api/v4/crossex/'.length);
    if (path === 'accounts') {
      return Response.json({
        user_id: '31415', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
        maintenance_margin: '1124.9', maintenance_margin_rate: '36.293', initial_margin: '3266.68',
        initial_margin_rate: '12.498', available_margin: '37559.5', margin_balance: '40826.18',
      });
    }
    if (path === 'positions') {
      if (!seeded) return Response.json([]);
      return Response.json([
        {
          user_id: '31415', position_id: SECRET_POS_ID, create_time: String(createTime), update_time: String(now - 5_000),
          symbol: GATE_SYM, position_side: 'NONE', position_qty: '1000', margin_mode: 'CROSS', leverage: '25',
          entry_price: rawEntry8, mark_price: mark, position_value: '6250', upnl: rawGateUpnl,
        },
        {
          user_id: '31415', position_id: SECRET_BN_ID, create_time: String(createTime), update_time: String(now - 5_000),
          symbol: BN_SYM, position_side: 'NONE', position_qty: '-1000', margin_mode: 'CROSS', leverage: '20',
          entry_price: '7', mark_price: mark, position_value: '6250', upnl: bnUpnl,
        },
      ]);
    }
    if (path === 'open_orders') return Response.json([]);
    if (path === 'positions/leverage') return Response.json({ [GATE_SYM]: '25', [BN_SYM]: '20', [OKX_SYM]: '5' });
    if (path === 'history_orders' || path === 'history_trades') {
      historyCalls++;
      return Response.json([]);
    }
    return Response.json([]);
  };

  const market = {
    read: async (short: 'BINANCE' | 'OKX') => ({
      gate: { venue: 'GATE' as const, at: Date.now(), bid: mark, ask: mark, mark, markAt: Date.now(), funding: '0', nextFunding: 0, bids: [[mark, '1000']] as [string, string][], asks: [[mark, '1000']] as [string, string][], ruleAt: Date.now(), capacity: null, capacityAt: Date.now(), error: null, capacityError: null, rule: null },
      short: { venue: short, at: Date.now(), bid: mark, ask: mark, mark, markAt: Date.now(), funding: '0', nextFunding: 0, bids: [[mark, '1000']] as [string, string][], asks: [[mark, '1000']] as [string, string][], ruleAt: Date.now(), capacity: null, capacityAt: Date.now(), error: null, capacityError: null, rule: null },
    }),
  };
  const makeClient = (credentials: { key: string; secret: string }, _f?: typeof fetch, beforeSubmit?: () => void, expectedUid?: string) =>
    createClient(credentials, mockFetch, beforeSubmit, expectedUid);

  // 1) 通过真实 setup 保存凭据并建立 binding
  const setupSvc = openCrossEx({
    dir, assertWriter() {}, holdLocks: async () => ({ release() {} }), market, clientFactory: makeClient,
  });
  const initState = await setupSvc.state('BINANCE');
  await setupSvc.command('setup', {
    requestId: 'seed-setup-pnl-cal', confirm: true,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: initState.bindingVersion,
  }, 'fixture');
  setupSvc.close();

  // 2) 通过真实 openLedger 写入当前生命周期 executions 及一条早于 create_time 的旧仓干扰记录（验证 create_time 过滤）
  const seed = openLedger(dir, () => {});
  const staleExec = makeOrder({ venue: 'GATE', side: 'BUY', qty: '500', filled: '500', average: '9.5', reduceOnly: false, text: `koru-m-${UUID5}`, at: createTime - 30_000 });
  const execs: Order[] = [
    staleExec,
    makeOrder({ venue: 'GATE', side: 'BUY', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-m-${UUID1}`, at: createTime + 5_000 }),
    makeOrder({ venue: 'BINANCE', side: 'SELL', qty: '1000', filled: '1000', average: '7', reduceOnly: false, text: `koru-i-${UUID1}-0000000000000001`, at: createTime + 5_000 }),
    makeOrder({ venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.2', reduceOnly: false, text: `koru-m-${UUID2}`, at: createTime + 20_000 }),
    makeOrder({ venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.18', reduceOnly: true, text: `koru-br-${UUID3}`, at: createTime + 30_000 }),
  ];
  seed.update(draft => {
    draft.owned = { GATE: '1000', BINANCE: '-1000', OKX: '0' };
    draft.ownedBySymbol = { [GATE_SYM]: '1000', [BN_SYM]: '-1000', [OKX_SYM]: '0' };
    draft.job = {
      id: 'job-seed', status: 'paused', message: 'paused', done: '1000', batches: 1,
      nextAt: now, createdAt: createTime, validUntil: now + 86_400_000, updatedAt: now - 5_000,
      pending: null, lastOrders: [...execs].reverse(),
      plan: { action: 'open', short: 'BINANCE', qty: '2000', slice: '200', intervalSec: 5, spreadBps: '0', slippageBps: '10', capital: '10000', gateLeverage: '25', shortLeverage: '20', feeBps: '2', dividend: '0', mode: 'maker' },
    };
  });
  for (const ord of execs) seed.update(() => {}, undefined, ord);
  const recent = seed.recentExecutions(100);
  assert.equal(recent.rows.length, 5);
  assert.equal(recent.truncated, false);
  assert.deepEqual(recent.rows.map(r => r.order.text), execs.map(e => e.text));
  seed.close();

  // 3) 冷启 openCrossEx，经真实 createClient 解析 positions -> makerBase(account)
  seeded = true;
  service = openCrossEx({
    dir, assertWriter() {}, holdLocks: async () => ({ release() {} }), market, clientFactory: makeClient,
  });

  // 即使 history=0（历史折叠）也精准校准，且不发额外 history 请求
  const s0 = await service.state('BINANCE', '', { history: false });
  assert.equal(historyCalls, 0);
  assert.equal(s0.pnlCalibrations?.[GATE_SYM]?.status, 'adjusted');
  assert.ok(new D(s0.pnlCalibrations![GATE_SYM]!.entryPrice!).minus('7').abs().lt('1e-8'));
  assert.ok(new D(s0.pnlCalibrations![GATE_SYM]!.unrealizedPnl!).minus('-750').abs().lt('1e-3'));
  // 原始 Account 与 latestAccount 保持交易所原值，不被污染
  assert.equal(s0.account?.positionDetails?.GATE?.entryPrice, rawEntry8);
  assert.equal(s0.account?.positionDetails?.GATE?.unrealizedPnl, rawGateUpnl);
  assert.equal(service.latestAccount()?.account.positionDetails?.GATE?.unrealizedPnl, rawGateUpnl);
  // 真实 makerBase 中的 position_id 绝不外泄
  const serialized = JSON.stringify(s0);
  assert.ok(!serialized.includes(SECRET_POS_ID));
  assert.ok(!serialized.includes(SECRET_BN_ID));

  // history=1 同样返回一致校准
  const s1 = await service.state('BINANCE', '', { history: true });
  assert.ok(historyCalls > 0);
  assert.deepEqual(s1.pnlCalibrations, s0.pnlCalibrations);

  // koreaView 仅读原始 Account.positionDetailsBySymbol，不受 pnlCalibrations 影响
  const krNow = s0.account!.at;
  const krMarket = {
    gate: { venue: 'BINANCE' as const, symbol: KORU, at: krNow, bid: '6.2', ask: '6.2', mark: '6.2', markAt: krNow, indexPrice: '6.2', funding: '0', nextFunding: 0, bids: [], asks: [], ruleAt: krNow, capacity: null, capacityAt: krNow, error: null, capacityError: null, rule: null },
    short: { venue: 'GATE' as const, symbol: EWY, at: krNow, bid: '98', ask: '98', mark: '98', markAt: krNow, indexPrice: '98', funding: '0', nextFunding: 0, bids: [], asks: [], ruleAt: krNow, capacity: null, capacityAt: krNow, error: null, capacityError: null, rule: null },
  };
  const krAcc: Account = {
    ...s0.account!,
    assetPrices: { USDT: '1' },
    positionsBySymbol: {
      [KORU]: '-100',
      [EWY]: '20',
    },
    positionDetailsBySymbol: {
      [KORU]: { qty: '-100', unrealizedPnl: '12', fundingFee: '1', tradingFee: '0.5' },
      [EWY]: { qty: '20', unrealizedPnl: '-5', fundingFee: '0', tradingFee: '0.5' },
    },
  };
  const kv = koreaView(krMarket, krNow, krAcc, '-100', '20');
  assert.equal(kv?.gross?.toFixed(), '7');
  assert.equal(kv?.net?.toFixed(), '7');
});
