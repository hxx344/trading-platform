import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { digest, ledgerStore, openLedger, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, pairKey } from '../src/crossex/pair.ts';
import type { Job, ShortVenue } from '../src/crossex/types.ts';

const now = () => 1_923_456_789_000;
function start(s: Ledger, short: ShortVenue) {
  const pair = { ...legacyKoruPair(short), label: 'private-alias' };
  s.activePair = pair;
  s.job = {
    id: 'private-job-' + short, status: 'running', done: '0', batches: 0, nextAt: now(),
    createdAt: now(), updatedAt: now(), validUntil: now() + 86400000, pending: null, lastOrders: [],
    message: 'private-error', plan: { action: 'close', pair, short, qty: '20', slice: '10', intervalSec: 12,
      spreadBps: '0', slippageBps: '5', capital: '100000', gateLeverage: '10', shortLeverage: '10', feeBps: '7', dividend: '0' },
  };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-task-notice-'));
  const store = ledgerStore();
  const alerts: { key: string; text: string; category?: string; statuses: (Job['status'] | undefined)[] }[] = [];
  const flags = { fail: false, reject: false };
  const main = openLedger(dir, () => {}, undefined, now, (key, text, category) => {
    alerts.push({ key, text, category, statuses: [...store.rows.values()].map(row => row.state.job?.status) });
    if (flags.fail) { flags.fail = false; throw new Error('offline'); }
    if (flags.reject) return Promise.reject(new Error('delivery unavailable'));
  }, store);
  main.update(s => { s.binding = { uid: 'private-uid', fingerprint: 'private-key' }; });
  const other = legacyKoruPair('OKX');
  const peer = openLedger(dir, () => {}, undefined, now, undefined, store, digest(pairKey(other)), other);
  t.after(() => { peer.close(); main.close(); rmSync(dir, { recursive: true, force: true }); });
  return { main, peer, alerts, flags };
}

const command = (operation: string, requestId: string) => ({
  operation, requestId, hash: 'private-hash', subject: 'private-subject',
  at: now(), receipt: { message: 'private-receipt' }, rejection: null,
});

test('CrossEx 飞书只发已提交的状态转换，回滚、原号重放、批间等待和重复核查均静默', t => {
  const { main, alerts, flags } = fixture(t);
  const cmd = command('start', 'private-request');
  main.update(s => start(s, 'BINANCE'), cmd);
  assert.deepEqual(main.replay(cmd), cmd.receipt);
  assert.throws(() => main.update(s => { s.job!.status = 'stopped'; }, cmd), /UNIQUE/);
  assert.equal(main.state.job?.status, 'running');
  main.update(s => { s.job!.message = 'private-retry'; s.job!.done = '10'; });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.text, /只减平仓.*已确认/);
  flags.fail = true;
  main.update(s => { s.job!.status = 'paused'; });
  assert.equal(main.state.job?.status, 'paused');
  flags.reject = true;
  main.update(s => { s.job!.status = 'running'; }, command('control', 'continue'));
  main.update(s => { s.job!.status = 'review'; s.inBatch = true; });
  main.update(s => { s.job!.message = 'still checking'; });
  main.update(s => { s.job!.status = 'stopped'; s.job!.stopRequested = true; }, command('control', 'stop'));
  main.update(s => { s.inBatch = false; });
  assert.deepEqual(alerts.map(a => a.category), [
    'crossex-progress', 'crossex-fault', 'crossex-progress', 'crossex-fault', 'crossex-fault', 'crossex-progress',
  ]);
  assert.match(alerts[4]!.text, /已停止，仍有未决/);
  assert.match(alerts[5]!.text, /主腿进度 10 \/ 20/);
  assert.doesNotMatch(JSON.stringify(alerts), /private-/);
  assert.equal(new Set(alerts.map(a => a.key)).size, alerts.length);
});

test('CrossEx 全户暂停逐组发送，各组同号 ADL 接管、核实完成与任务独立，单次通知失败不漏其余组', t => {
  const { main, peer, alerts, flags } = fixture(t);
  main.update(s => start(s, 'BINANCE'));
  peer.update(s => start(s, 'OKX'));
  const both = (change: (s: Ledger) => void) => (groups: Record<string, Ledger>) => Object.values(groups).forEach(change);
  main.updateAll(both(s => {
    const symbol = s.activePair!.legA.symbol;
    s.adl = { seen: [], event: { id: '700', symbol, side: 'SELL', filled: '2', at: now(), created: now() },
      incident: { status: 'checking', symbol, message: '处理中', at: now(), qty: '2' } };
  }));
  flags.fail = true;
  main.updateAll(both(s => {
    s.job!.status = 'paused';
    s.adl!.incident!.status = s.job!.plan.short === 'BINANCE' ? 'done' : 'review';
  }), command('portfolio', 'pause'));
  main.updateAll(both(s => { s.job!.updatedAt++; }), undefined, true);
  assert.equal(alerts.length, 6);
  assert.equal(new Set(alerts.map(a => a.key)).size, alerts.length);
  for (const alert of alerts.slice(2)) assert.deepEqual(alert.statuses, ['paused', 'paused']);
  assert.equal(alerts.filter(a => a.text.includes('已暂停') && a.category === 'crossex-progress').length, 2);
  assert.ok(alerts.some(a => a.text.includes('BINANCE_FUTURE_KORU_USDT') && a.text.includes('核实完成') && a.category === 'crossex-progress'));
  assert.ok(alerts.some(a => a.text.includes('OKX_FUTURE_KORU_USDT') && a.text.includes('需人工接管') && a.category === 'crossex-fault'));
});
