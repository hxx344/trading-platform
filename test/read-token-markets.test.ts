import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGoldOilMarket } from '../src/goldoil/market.ts';
import { createHynixMarket } from '../src/hynix/market.ts';
import { createOilMarket } from '../src/oil/market.ts';
import { goldoilViews, hynixViews, oilViews, openHynixBalance, openOilPnl, openOilRules } from '../src/service/oil.ts';
import { createMonitorStore, MONITOR_FILE } from '../src/monitor/store.ts';
import { closeMonitor, monitorViews, openMonitor, stopMonitor } from '../src/service/monitor.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../src/simulation.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { assertMasked, moduleReader } from './module-read-fixture.ts';

const markets = ['oil', 'hynix', 'goldoil'] as const;
const host = 'fixture.market.example.invalid', ip = '192.0.2.63';
test('原油、海力士与金油使用已采集盘口、持仓和本地任务，读取不调用连接器', async t => {
  const h = createHarness();
  bindAccounts(h.ex);
  const opts = { accounts: SIM_BINDINGS, connectors: [h.binance, h.bybit], now: () => h.clock.now };
  const oil = { config: { accounts: [...SIM_BINDINGS] }, locks: { release() {} }, connectors: opts.connectors,
    market: createOilMarket(opts), hynix: createHynixMarket(opts), goldoil: createGoldOilMarket(opts) };
  const balance = openHynixBalance(h.dir), rules = openOilRules(oil, h.dir), pnl = openOilPnl(oil, h.dir);
  t.after(() => { pnl.close(); rules.close(); balance.close(); h.dispose(); });
  const symbols = { oil: ['CLUSDT', 'BZUSDT'], hynix: ['SKHYUSDT', 'SKHYNIXUSDT'], goldoil: ['XAUUSDT', 'CLUSDT'] };
  for (const market of markets) {
    const symbolsForJob = symbols[market];
    const legs = symbolsForJob.map((symbol, index) => ({
      index, symbol, venue: 'binance', side: index ? 'short' : 'long', orderSide: index ? 'sell' : 'buy', quantity: '3', orderType: 'market',
      accountId: SIM_ACCOUNTS.binance, accountKey: 'binance:simulated:' + SIM_ACCOUNTS.binance,
      instrument: h.binance.instruments.get(symbol), quote: { bid: '60', ask: '61' },
    }));
    const job = { id: 'fixture-' + market, legs, status: 'stopped', action: 'open', reason: '读取失败 https://' + host + '/position ' + ip,
      createdAt: h.clock.now, deadlineAt: h.clock.now, acknowledgedAt: null, holdNewSends: true };
    h.store.db.prepare('INSERT INTO jobs(id,status,final,version,created_at,updated_at,json) VALUES (?,?,1,1,?,?,?)')
      .run(job.id, job.status, job.createdAt, job.createdAt, JSON.stringify(job));
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbolsForJob[0]!, 'long', '3');
  }
  // An unresolved operation on a stopped job populates the gold/oil uncertainty flag on restart.
  const op = { id: 'op-gold', jobId: 'fixture-goldoil', leg: 0, filledQuantity: '0', state: 'unknown', clientOrderId: 'fixture-order', request: { quantity: '3' } };
  h.store.db.prepare('INSERT INTO operations VALUES (?,?,?,?,?,?,0,1,?)').run(op.id, op.jobId, 0, 'binance', op.clientOrderId, op.state, JSON.stringify(op));
  for (const market of [oil.market, oil.hynix, oil.goldoil]) { await market.refreshQuotes(); await market.refreshPositions(); }
  const views = { oil: oilViews(oil, h.ex, rules, pnl), hynix: hynixViews(oil, h.ex, balance), goldoil: goldoilViews(oil, h.ex) };
  const r = await moduleReader(t, views, ['portfolio']);
  const count = () => [h.binance.calls, h.bybit.calls].map(value => ({ ...value }));
  const before = count(), changes = () => h.store.db.prepare('SELECT total_changes() AS n').get()!.n, writes = changes();
  assert.ok(before.every(client => client.account > 0 && client.quote > 0 && client.place === 0));
  type State = { positions: { accounts: { long: Record<string, string> }[] }; jobs: { id: string; legs: { plannedQuantity: string }[] }[];
    goldoilHeld?: { uncertain: { long: string[] } }[] };
  const states = await r.tool<Record<typeof markets[number], State>>('oil_hynix', { view: 'state' });
  for (const market of markets) {
    const page = await (await r.page('/api/' + market + '/state')).json();
    assertMasked(page, states[market], ['***1001', '***2002', host, ip]);
    assert.equal(states[market].positions.accounts[0]!.long[symbols[market][0]!], '3');
    assert.equal(states[market].jobs[0]!.id, 'fixture-' + market);
    assert.equal(states[market].jobs[0]!.legs[0]!.plannedQuantity, '3');
  }
  assert.deepEqual(states.goldoil.goldoilHeld![0]!.uncertain.long, ['XAUUSDT']);
  const books = await r.tool<Record<string, { books: { bid: string }[] }>>('oil_hynix', { view: 'market' });
  for (const market of markets) assert.ok(books[market]!.books.some(book => Number(book.bid) > 0));
  for (const path of ['/api/oil/rules', '/api/oil/pnl?range=7d&page=0']) assert.equal((await r.read(path)).status, 200);
  assert.deepEqual(count(), before);
  assert.equal(changes(), writes);
});

test('行情监控读取三种已持久化告警和失败诊断，保留档位数值且不读取交易所或发通知', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-monitor-read-'));
  const store = createMonitorStore({ file: join(dir, MONITOR_FILE) });
  const metric = { oil: 'spread', hynix: 'premium', goldoil: 'clRatio' }, at = '2026-12-01T00:00:00.000Z';
  for (const market of markets) {
    const rule = { id: 'rule-' + market, label: '档位 ***7210', metric: metric[market], operator: 'gte', enabled: true, threshold: 12.5, cooldownMinutes: 30, hysteresis: 0.2 };
    store.writeState('alerts.' + market, { version: 1, revision: 4, config: { enabled: true, rules: [rule] }, states: {},
      events: [{ id: 'test-' + market, time: at, kind: 'test', status: 'failed', error: '测试 https://' + host + '/hook ' + ip }] });
  }
  store.close();
  const calls: string[] = [];
  const offline = async () => { calls.push('venue'); throw new Error('fixture offline'); };
  const monitor = openMonitor({ oil: {}, hynix: {}, goldoil: {} }, dir, { env: {}, fetchImpl: offline, variationalFetch: offline, log() {},
    alertHooks: { robot: () => null, notify: () => { calls.push('notify'); return null; }, delivery: () => new Map(), test: offline } });
  t.after(() => { stopMonitor(monitor); closeMonitor(monitor); rmSync(dir, { recursive: true, force: true }); });
  const r = await moduleReader(t, { monitor: monitorViews(monitor) }, ['portfolio']);
  const saved = () => markets.map(market => monitor.store.readState('alerts.' + market)), before = saved();
  const tool = await r.tool<{ alerts: Record<string, { config: { rules: { operator: string; threshold: number }[] }; history: { status: string; time: string }[] }> }>('monitor', {});
  for (const market of markets) {
    const path = '/api/monitor/' + market + '/alerts', page = await (await r.page(path)).json(), masked = tool.alerts[market]!;
    assertMasked(page, masked, ['***7210', host, ip]);
    assert.equal(masked.config.rules[0]!.threshold, 12.5);
    assert.equal(masked.config.rules[0]!.operator, 'gte');
    assert.equal(masked.history[0]!.status, 'failed');
    assert.equal(masked.history[0]!.time, at);
  }
  assert.deepEqual(saved(), before);
  assert.deepEqual(calls, []);
});
