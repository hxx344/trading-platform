import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import type { ApyxPositionRecord } from '../src/apyx/exec-types.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import type { FlashLoopPositionRecord } from '../src/apyx/flash-loop-store.ts';
import type { FlashLoopEngineHost } from '../src/apyx/flash-loop/context.ts';
import { applyArchivedDebtRepay } from '../src/apyx/flash-loop/settlement.ts';
import { makeExecSnapshot, makeFlashLoopSnapshot, withTempDir } from './helpers/apyx-fixtures.ts';

const HOUR = 3_600_000;
// 北京时间 2026-12-10 00:00，即 UTC 12-09 16:00。
const from = Date.parse('2026-12-09T16:00:00Z'), until = from + 24 * HOUR, noon = from + 12 * HOUR;

const execPosition = (id: string, extra: Partial<ApyxPositionRecord> = {}): ApyxPositionRecord => ({
  id, mode: 'live', walletMode: 'eoa', vaultAddress: null, tradingAddress: null, venue: 'cow', baseAsset: 'apxUSD', entryVaultRate: null,
  kyberOrderHash: null, sourceFillTxHash: null, sourceFillLogIndex: null, binanceAccountKey: null,
  status: 'closed', apxQtyRaw: '1000000000000000000000', apxSoldRaw: '1000000000000000000000', entryUsdcRaw: '900000000', exitUsdcRaw: '950000000',
  entryAvgPriceUsd: 0.9, exitAvgPriceUsd: 0.95, anchorCrAtEntry: 1, hedgeRatio: 1, targetStrcQty: '10', hedgedStrcQty: '10', unwoundStrcQty: '10',
  hedgeAvgPrice: '99', unwindAvgPrice: '99', hedgeFeeUsd: 1, realizedPnlUsd: 0, openedAt: from - 48 * HOUR, closedAt: noon, updatedAt: noon,
  attentionReason: null, ...extra,
});
const openExec: Partial<ApyxPositionRecord> = {
  status: 'hedged', apxSoldRaw: '0', exitUsdcRaw: '0', exitAvgPriceUsd: null, unwoundStrcQty: '0', unwindAvgPrice: null, realizedPnlUsd: null, closedAt: null,
};

const loopPosition = (id: string, extra: Partial<FlashLoopPositionRecord> = {}): FlashLoopPositionRecord => ({
  id, mode: 'live', status: 'closed', vaultAddress: '0x' + '55'.repeat(20), equityUsdc: 1000, debtUsdc: 2000, collateralApy: 2500,
  equityUsdcRaw: '1000000000', debtUsdcRaw: '2000000000', collateralApyRaw: '2500', borrowSharesRaw: '0', closedCollateralApyRaw: '2500',
  repaidDebtUsdcRaw: '2000000000', entryPriceUsdc: 1.2, entryAnchorCr: 1, entryVaultRate: 1.2, entryVaultRate18: '1200000000000000000',
  routerUsed: 'auto' as FlashLoopPositionRecord['routerUsed'], openTxHash: null, closeTxHash: null, hedgeSymbol: 'STRCUSDT', hedgeRatio: 0,
  targetHedgeQty: '0', hedgeQty: '0', unwoundHedgeQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsdc: 0, realizedPnlUsdc: 0,
  attentionReason: null, binanceAccountKey: null, marketKey: null, marketId: null,
  createdAt: from - 48 * HOUR, updatedAt: noon, closedAt: noon, ...extra,
});
const openLoop: Partial<FlashLoopPositionRecord> = {
  status: 'hedged', borrowSharesRaw: '1000', closedCollateralApyRaw: '0', repaidDebtUsdcRaw: '0', realizedPnlUsdc: null, closedAt: null,
};

const execEngine = (dataDir: string) => new ApyxExecEngine({ dataDir, getMonitorSnapshot: () => makeExecSnapshot({ now: noon }), now: () => noon, log: () => undefined });
const loopEngine = (dataDir: string) => new ApyxFlashLoopEngine({ dataDir, getMonitorSnapshot: () => makeFlashLoopSnapshot({ now: noon }), now: () => noon, log: () => undefined });

/** 两个引擎的仓位字段不同，共用口径用同一组用例核对。 */
const venues = [
  {
    name: 'CoW/Kyber', open: execEngine,
    add: (engine: ApyxExecEngine | ApyxFlashLoopEngine, id: string, state: { net?: number | null; closedAt?: number; mode?: 'live' | 'observe'; status?: 'closed' | 'attention' } | 'open' | 'exiting') =>
      (engine as ApyxExecEngine).store.insertPosition(execPosition(id, state === 'open' ? openExec
        : state === 'exiting' ? { ...openExec, status: 'unwinding', apxSoldRaw: '400000000000000000000', exitUsdcRaw: '300000000', unwoundStrcQty: '4' }
        : { mode: state.mode ?? 'live', status: state.status ?? 'closed', realizedPnlUsd: state.net === undefined ? 0 : state.net, closedAt: state.closedAt ?? noon })),
  },
  {
    name: '循环贷', open: loopEngine,
    add: (engine: ApyxExecEngine | ApyxFlashLoopEngine, id: string, state: { net?: number | null; closedAt?: number; mode?: 'live' | 'observe'; status?: 'closed' | 'attention' } | 'open' | 'exiting') =>
      (engine as ApyxFlashLoopEngine).store.insertPosition(loopPosition(id, state === 'open' ? openLoop
        : state === 'exiting' ? { ...openLoop, status: 'unwinding', closedCollateralApyRaw: '1000', repaidDebtUsdcRaw: '900000000', realizedPnlUsdc: -900 }
        : { mode: state.mode ?? 'live', status: state.status ?? 'closed', realizedPnlUsdc: state.net === undefined ? 0 : state.net, closedAt: state.closedAt ?? noon })),
  },
] as const;

for (const { name, open, add } of venues) {
  test(`${name} 当日净额只计实盘已结清仓，待核对仓的亏损计入，500 笔以上观察仓不影响结果`, () => withTempDir('apyx-daily-', dir => {
    const engine = open(dir);
    try {
      assert.deepEqual(engine.dailyRealized(from, until), { netUsd: 0, coverage: 'complete', note: null });
      add(engine, 'live-loss', { net: -120.5, closedAt: from + HOUR });
      add(engine, 'live-attention', { net: -30.25, status: 'attention', closedAt: from + 2 * HOUR });
      add(engine, 'untouched', 'open');
      engine.store.tx(() => { for (let i = 0; i < 520; i++) add(engine, `observe-${i}`, { net: 1000, mode: 'observe', closedAt: noon + i }); });
      assert.deepEqual(engine.dailyRealized(from, until), { netUsd: -150.75, coverage: 'complete', note: null });
      engine.store.tx(() => { for (let i = 0; i < 501; i++) add(engine, `live-${i}`, { net: -1 }); });
      assert.equal(engine.dailyRealized(from, until).netUsd, -651.75);
    } finally { engine.close(); }
  }));

  test(`${name} 当日净额按北京日起点计入、终点排除`, () => withTempDir('apyx-daily-', dir => {
    const engine = open(dir);
    try {
      add(engine, 'yesterday', { net: -1000, closedAt: from - 1 });
      add(engine, 'first', { net: -1, closedAt: from });
      add(engine, 'last', { net: -2, closedAt: until - 1 });
      add(engine, 'tomorrow', { net: -2000, closedAt: until });
      assert.deepEqual(engine.dailyRealized(from, until), { netUsd: -3, coverage: 'complete', note: null });
      assert.equal(engine.dailyRealized(from - 24 * HOUR, from).netUsd, -1000);
      assert.equal(engine.dailyRealized(until, until + 24 * HOUR).netUsd, -2000);
    } finally { engine.close(); }
  }));

  test(`${name} 部分退出标 partial，已结清仓缺净额标 missing`, () => withTempDir('apyx-daily-', dir => {
    const engine = open(dir);
    try {
      add(engine, 'exiting', 'exiting');
      const only = engine.dailyRealized(from, until);
      assert.deepEqual([only.netUsd, only.coverage], [null, 'partial']);
      add(engine, 'settled', { net: -40 });
      const mixed = engine.dailyRealized(from, until);
      assert.deepEqual([mixed.netUsd, mixed.coverage], [-40, 'partial']);
      assert.match(mixed.note!, /1 笔仓位已部分退出/);
      add(engine, 'old-null', { net: null, closedAt: from - 1 });
      assert.equal(engine.dailyRealized(from, until).coverage, 'partial', '往日缺净额的仓不影响当日');
      add(engine, 'null', { net: null, status: 'attention' });
      const missing = engine.dailyRealized(from, until);
      assert.deepEqual([missing.netUsd, missing.coverage], [null, 'missing']);
      assert.match(missing.note!, /缺少净额/);
    } finally { engine.close(); }
  }));

  test(`${name} 区间无效或读库失败时不给出零亏损`, () => withTempDir('apyx-daily-', dir => {
    const engine = open(dir);
    for (const [a, b] of [[NaN, until], [until, from], [from, from]] as const) assert.equal(engine.dailyRealized(a, b).coverage, 'missing');
    engine.close();
    const closed = engine.dailyRealized(from, until);
    assert.deepEqual([closed.netUsd, closed.coverage], [null, 'missing']);
    assert.match(closed.note!, /读取失败/);
  }));
}

function repayArchived(engine: ApyxFlashLoopEngine, id: string, burned: bigint, paid: bigint) {
  const pos = engine.store.getPosition(id)!;
  applyArchivedDebtRepay(engine as unknown as FlashLoopEngineHost, pos, {
    positionId: id, prevStatus: pos.status, prevClosedCollateralApyRaw: pos.closedCollateralApyRaw, prevRepaidDebtUsdcRaw: pos.repaidDebtUsdcRaw,
    prevBorrowSharesRaw: pos.borrowSharesRaw, prevCloseTxHash: null, prevRealizedPnlUsdc: pos.realizedPnlUsdc, prevClosedAt: pos.closedAt, prevAttentionReason: null,
  }, paid, burned, 6, noon);
}

test('循环贷往日归档仓当日补还残债后，往日亏损不计作当日净额', () => withTempDir('apyx-daily-', dir => {
  let engine = loopEngine(dir);
  try {
    engine.store.insertPosition(loopPosition('today', { realizedPnlUsdc: -10 }));
    engine.store.insertPosition(loopPosition('legacy', { borrowSharesRaw: '100', realizedPnlUsdc: -500, closedAt: from - HOUR }));
    assert.equal(engine.dailyRealized(from, until).netUsd, -10);

    repayArchived(engine, 'legacy', 40n, 2_000_000n);
    assert.equal(engine.store.getPosition('legacy')!.status, 'unwinding');
    const reopened = engine.dailyRealized(from, until);
    assert.deepEqual([reopened.netUsd, reopened.coverage], [-10, 'partial']);

    // 重启后按当日时刻再次结清，仍须认出它在往日结清过。
    engine.close();
    engine = loopEngine(dir);
    const pos = engine.store.getPosition('legacy')!;
    engine.store.updatePosition({ ...pos, status: 'closed', borrowSharesRaw: '0', realizedPnlUsdc: -505, closedAt: noon, updatedAt: noon });
    const reclosed = engine.dailyRealized(from, until);
    assert.deepEqual([reclosed.netUsd, reclosed.coverage], [null, 'missing']);
    assert.match(reclosed.note!, /更早日期结清/);
  } finally { engine.close(); }
}));

test('循环贷往日归档仓一次还清残债时直接标 missing，当日首次结清的仓不受影响', () => withTempDir('apyx-daily-', dir => {
  const engine = loopEngine(dir);
  try {
    engine.store.insertPosition(loopPosition('same-day', { borrowSharesRaw: '100', realizedPnlUsdc: -20, closedAt: from + HOUR }));
    repayArchived(engine, 'same-day', 100n, 3_000_000n);
    assert.deepEqual(engine.dailyRealized(from, until), { netUsd: -23, coverage: 'complete', note: null });

    engine.store.insertPosition(loopPosition('legacy', { borrowSharesRaw: '100', realizedPnlUsdc: -500, closedAt: from - 1 }));
    repayArchived(engine, 'legacy', 100n, 3_000_000n);
    assert.equal(engine.store.getPosition('legacy')!.closedAt, noon);
    assert.deepEqual([engine.dailyRealized(from, until).netUsd, engine.dailyRealized(from, until).coverage], [null, 'missing']);
  } finally { engine.close(); }
}));

test('循环贷旧库升级后，首次结清时间不明的仓标 missing，确定未结清过的仓正常计入', () => withTempDir('apyx-daily-', dir => {
  let engine = loopEngine(dir);
  engine.store.insertPosition(loopPosition('closed-before-upgrade', { realizedPnlUsdc: -500 }));
  engine.store.insertPosition(loopPosition('reopened', { ...openLoop, status: 'unwinding', closedCollateralApyRaw: '2500' }));
  engine.store.insertPosition(loopPosition('holding', openLoop));
  engine.close();
  const db = new DatabaseSync(join(dir, 'apyx-flash-loop.sqlite'));
  db.exec('ALTER TABLE fl_positions DROP COLUMN first_closed_at');
  db.close();

  engine = loopEngine(dir);
  try {
    assert.equal(engine.dailyRealized(from, until).coverage, 'missing');
    const settle = (id: string, at: number) => {
      const pos = engine.store.getPosition(id)!;
      engine.store.updatePosition({ ...pos, status: 'closed', closedCollateralApyRaw: '2500', borrowSharesRaw: '0', realizedPnlUsdc: -7, closedAt: at });
    };
    settle('holding', until + HOUR);
    assert.deepEqual([engine.dailyRealized(until, until + 24 * HOUR).netUsd, engine.dailyRealized(until, until + 24 * HOUR).coverage], [-7, 'partial']);
    settle('reopened', until + HOUR);
    assert.equal(engine.dailyRealized(until, until + 24 * HOUR).coverage, 'missing');
  } finally { engine.close(); }
}));

test('循环贷当日结清后又被重开时标 missing，不用更小的部分值顶替已知亏损', () => withTempDir('apyx-daily-', dir => {
  const engine = loopEngine(dir);
  try {
    engine.store.insertPosition(loopPosition('reopened', { borrowSharesRaw: '100', realizedPnlUsdc: -500, closedAt: from + HOUR }));
    assert.equal(engine.dailyRealized(from, until).netUsd, -500);
    repayArchived(engine, 'reopened', 40n, 2_000_000n);
    assert.equal(engine.store.getPosition('reopened')!.closedAt, null);
    const view = engine.dailyRealized(from, until);
    assert.deepEqual([view.netUsd, view.coverage], [null, 'missing']);
    assert.match(view.note!, /重开/);
  } finally { engine.close(); }
}));
