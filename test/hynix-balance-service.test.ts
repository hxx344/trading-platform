// SK hynix H2 service side (docs/hynix.md 7.4): the per-venue balance reading, the settings store, the page endpoints and the
// Feishu balance alert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ContractError } from '../src/contracts.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS, createSimulatedVenues } from '../src/simulation.ts';
import { createHynixMarket, RULES_READ_MS, type BalanceRow, type CrossVenuePeerSnapshot } from '../src/hynix/market.ts';
import { pushedBooks, type CollectorBook } from '../src/dual-leg/pushed-books.ts';
import { DEFAULT_BALANCE_SETTINGS } from '../src/hynix/balance.ts';
import { createBalanceStore, HYNIX_DATABASE } from '../src/hynix/balance-store.ts';
import { BALANCE_ALERT_DELAY_MS, BALANCE_ALERT_REPEAT_MS, BALANCE_FAILURE_LOG_MS, createBalanceAlerts, describeBalance, fixed2 } from '../src/hynix/balance-alert.ts';
import { executorHynixPeers, hynixBalanceCheck, hynixBusy, hynixViews, nativePortfolioHynixPeers, oilLoops, openHynixBalance, type OilRuntime } from '../src/service/oil.ts';
import type { VenueConnector } from '../src/connector.ts';
import { createExecutor } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { openStore } from '../src/store.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

const code = (expected: string, status?: number) => (error: unknown) => error instanceof ContractError && error.code === expected && (status === undefined || error.status === status);
const START = Date.UTC(2026, 10, 16, 1, 0, 0);
const WIDE = { ...DEFAULT_BALANCE_SETTINGS, hardPercent: '20' };

function venues() {
  const clock = { now: START };
  const { binance, bybit } = createSimulatedVenues(() => clock.now);
  const market = createHynixMarket({ connectors: [binance, bybit], accounts: SIM_BINDINGS, now: () => clock.now });
  return { clock, binance, bybit, market, read: async () => { await market.refreshQuotes(); await market.refreshPositions(); } };
}
const row = (rows: BalanceRow[], venue: string) => rows.find(item => item.venue === venue)!;
const reason = (item: BalanceRow) => item.status === 'unavailable' ? item.reason : `(${item.status})`;

test('读数：成对给名义、净敞口、占比、级别与两个建议；不成对写原因与各腿；无持仓为正常；金额不取整', async () => {
  const v = venues();
  // ADR short 10 at mid 41.22 = 412.2; ordinary long 0.9 at mid 400.2 = 360.18: the short leg is 52.02 larger.
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'short', '1');
  await v.read();
  const rows = v.market.balanceView(WIDE);
  assert.deepEqual(rows.map(item => item.venue), ['binance', 'bybit']);
  const paired = row(rows, 'binance');
  assert.equal(paired.status, 'paired', reason(paired));
  if (paired.status !== 'paired') return;
  assert.deepEqual([paired.long.symbol, paired.long.quantity, paired.long.notional, paired.short.symbol, paired.short.notional], ['SKHYNIXUSDT', '0.9', '360.18', 'SKHYUSDT', '412.2']);
  assert.equal(paired.gap, '52.02');
  assert.equal(paired.netSide, 'short');
  assert.equal(Number(paired.percent).toFixed(6), (52.02 / 412.2 * 100).toFixed(6));
  assert.equal(paired.level, 'rebalance');
  assert.equal(paired.positionsAt, START);
  assert.equal(paired.quotesAt, START);
  // Reduce: 52.02 ÷ 41.22 = 1.262… floored to 0.01; add: 52.02 ÷ 400.2 = 0.1299… floored to 0.001.
  assert.deepEqual(paired.suggest, { reduce: { symbol: 'SKHYUSDT', side: 'short', action: 'close', quantity: '1.26' }, add: { symbol: 'SKHYNIXUSDT', side: 'long', action: 'open', quantity: '0.129' } });
  assert.equal((row(v.market.balanceView(DEFAULT_BALANCE_SETTINGS), 'binance') as { level?: string }).level, 'hard', '默认硬上限 5%');

  const unpaired = row(rows, 'bybit');
  assert.equal(unpaired.status, 'unpaired');
  if (unpaired.status !== 'unpaired') return;
  assert.equal(unpaired.reason, '只有单腿持仓，另一腿为空');
  assert.deepEqual(unpaired.legs.map(item => [item.symbol, item.side, item.quantity, item.notional]), [['SKHYUSDT', 'short', '1', '41.24']]);
  assert.equal(unpaired.level, 'hard');
  assert.equal('suggest' in unpaired, false);

  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'short', '0');
  await v.read();
  const flat = row(v.market.balanceView(WIDE), 'bybit');
  assert.deepEqual([flat.status, (flat as { level?: string }).level], ['none', 'ok']);
});

test('读数不可用：持仓未读到、读取失败或过期，盘口缺失、失败或过期，合约规则未读到；不可用时不给读数与建议', async () => {
  const v = venues();
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
  const binance = () => row(v.market.balanceView(WIDE), 'binance');
  assert.match(reason(binance()), /^持仓尚未读到$/);
  await v.market.refreshPositions();
  assert.match(reason(binance()), /SKHYUSDT 盘口未取得/);
  await v.market.refreshQuotes();
  assert.equal(binance().status, 'paired');
  assert.deepEqual(Object.keys(binance()).filter(key => key === 'suggest' || key === 'reason'), ['suggest']);

  v.binance.inject({ operation: 'account', mode: 'read-fail' });
  await v.market.refreshPositions();
  const failed = binance();
  assert.equal(failed.status, 'unavailable');
  assert.match(reason(failed), /持仓最近一次读取失败：模拟account读取失败/);
  assert.deepEqual(Object.keys(failed).sort(), ['positionsAt', 'quotesAt', 'reason', 'status', 'venue']);
  await v.market.refreshPositions();
  assert.equal(binance().status, 'paired');

  v.binance.inject({ operation: 'quote', mode: 'read-fail' });
  await v.market.refreshQuotes();
  assert.match(reason(binance()), /盘口最近一次读取失败/);
  await v.market.refreshQuotes();
  assert.equal(binance().status, 'paired');

  // The ordinary-share book stops advancing; after 2 × 3 s + 3 s the balance expires.
  v.clock.now += 9_001;
  v.binance.setBook('SKHYNIXUSDT', { ageMs: 9_001 });
  await v.market.refreshQuotes();
  assert.match(reason(binance()), /^SKHYNIXUSDT 盘口已过期$/);
  v.binance.setBook('SKHYNIXUSDT', { ageMs: 0 });
  await v.market.refreshQuotes();
  assert.equal(binance().status, 'paired');

  // Positions older than 2 × 15 s + 10 s; the books kept fresh meanwhile.
  v.clock.now += 40_001;
  await v.market.refreshQuotes();
  assert.match(reason(binance()), /^持仓读数已过期$/);
  await v.market.refreshPositions();
  assert.equal(binance().status, 'paired');
});

test('读数（独立行情服务）：两轮读取之间推送盘口过了 3 秒，读数照常给出；采集器不再持有该腿盘口才不可用', async () => {
  const clock = { now: START };
  const { binance, bybit } = createSimulatedVenues(() => clock.now);
  const books: Record<string, CollectorBook> = {
    'binance:SKHYUSDT': { bid: 41.2, ask: 41.24, at: START - 2_500, multiplier: 1 },
    'bybit:SKHYNIXUSDT': { bid: 400.1, ask: 400.3, at: START - 2_500, multiplier: 1 },
  };
  const market = createHynixMarket({ connectors: [binance, bybit], accounts: SIM_BINDINGS, now: () => clock.now, marketEpoch: () => 'a/1',
    pushed: pushedBooks(() => ({ book: (exchange, symbol) => books[`${exchange}:${symbol}`] ?? null }), () => clock.now) });
  binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
  binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
  await market.refreshQuotes(); await market.refreshPositions();
  assert.deepEqual(market.view().books.filter(item => item.source === 'pushed').map(item => `${item.venue}:${item.symbol}`), ['binance:SKHYUSDT', 'bybit:SKHYNIXUSDT']);
  clock.now += 1_000;
  const rows = market.balanceView(WIDE);
  assert.deepEqual([row(rows, 'binance').status, row(rows, 'bybit').status], ['paired', 'none'], `${reason(row(rows, 'binance'))} / ${reason(row(rows, 'bybit'))}`);
  delete books['bybit:SKHYNIXUSDT'];
  const after = market.balanceView(WIDE);
  assert.equal(row(after, 'binance').status, 'paired');
  assert.equal(reason(row(after, 'bybit')), 'SKHYNIXUSDT 盘口最近一次读取失败：原盘口来源已失效，等待新盘口');
});

test('合约规则：随持仓读取读一次，10 分钟内不重读；没读到时不可用；重读失败保留上次的值，下一轮再读', async () => {
  const v = venues();
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
  v.binance.inject({ operation: 'instrument', mode: 'read-fail', times: 2 });
  await v.read();
  assert.match(reason(row(v.market.balanceView(WIDE), 'binance')), /^Binance SKHYUSDT 合约规则未读到（模拟instrument读取失败）$/);
  assert.equal(row(v.market.balanceView(WIDE), 'bybit').status, 'none', '另一所的规则照常读到');
  assert.equal(v.binance.calls.instrument, 2);
  // A failed read is tried again on the next round.
  await v.read();
  assert.equal(v.binance.calls.instrument, 4);
  assert.equal(row(v.market.balanceView(WIDE), 'binance').status, 'paired');
  await v.market.refreshQuotes();
  for (let i = 0; i < 3; i++) await v.read();
  assert.equal(v.binance.calls.instrument, 4, '盘口循环与 10 分钟内的持仓轮都不读规则');
  assert.equal(v.bybit.calls.instrument, 2);

  v.clock.now += RULES_READ_MS;
  v.binance.inject({ operation: 'instrument', mode: 'read-fail', times: 2 });
  await v.read();
  assert.equal(v.binance.calls.instrument, 6);
  assert.equal(row(v.market.balanceView(WIDE), 'binance').status, 'paired', '重读失败保留上次的规则');
  await v.read();
  assert.equal(v.binance.calls.instrument, 8);
  await v.read();
  assert.equal(v.binance.calls.instrument, 8);
});

test('设置库：保存后重开读回；文件打不开或表结构不对时降级为默认值、写明原因、保存拒绝 503', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-hynix-balance-'));
  try {
    const file = join(dir, HYNIX_DATABASE);
    const store = createBalanceStore(file);
    assert.deepEqual(store.settings(), DEFAULT_BALANCE_SETTINGS);
    assert.throws(() => store.save({ rebalancePercent: '5', hardPercent: '5', minGapUsdt: '0' }), code('invalid_value', 400));
    assert.throws(() => store.save({ rebalancePercent: '1', hardPercent: '5' }), code('missing_field', 400));
    assert.deepEqual(store.save({ rebalancePercent: '1.50', hardPercent: '10', minGapUsdt: '0' }), { rebalancePercent: '1.5', hardPercent: '10', minGapUsdt: '0', alertEnabled: true });
    assert.deepEqual(store.save({ alertEnabled: false }), { rebalancePercent: '1.5', hardPercent: '10', minGapUsdt: '0', alertEnabled: false });
    store.close();
    // Verify rollback safety: `balance` row keeps strictly the 3 legacy threshold keys while `balance-alert` holds the switch.
    const rawDb = new DatabaseSync(file, { readOnly: true });
    try {
      const balanceRow = rawDb.prepare('SELECT json FROM settings WHERE key = ?').get('balance') as { json: string };
      const alertRow = rawDb.prepare('SELECT json FROM settings WHERE key = ?').get('balance-alert') as { json: string };
      assert.deepEqual(Object.keys(JSON.parse(balanceRow.json)).sort(), ['hardPercent', 'minGapUsdt', 'rebalancePercent']);
      assert.deepEqual(JSON.parse(alertRow.json), { enabled: false });
    } finally { rawDb.close(); }
    const againLogs: string[] = [];
    const again = openHynixBalance(dir, { log: line => againLogs.push(line) });
    try {
      assert.equal(again.available, true);
      assert.deepEqual(againLogs, [], '正常打开不应记录失败');
      assert.deepEqual(again.settings(), { rebalancePercent: '1.5', hardPercent: '10', minGapUsdt: '0', alertEnabled: false });
      assert.deepEqual(again.save({ rebalancePercent: '2.5', hardPercent: '12', minGapUsdt: '25' }), { rebalancePercent: '2.5', hardPercent: '12', minGapUsdt: '25', alertEnabled: false });
      assert.equal(againLogs.length, 1);
    } finally { again.close(); }

    const logs: string[] = [];
    const missing = openHynixBalance(join(dir, 'missing', 'deeper'), { log: line => logs.push(line) });
    assert.equal(missing.available, false);
    assert.deepEqual(missing.settings(), DEFAULT_BALANCE_SETTINGS);
    assert.match(missing.error ?? '', /^海力士设置库无法打开/);
    assert.throws(() => missing.save(DEFAULT_BALANCE_SETTINGS), code('settings_unavailable', 503));
    assert.equal(logs.length, 1);

    const otherDir = join(dir, 'other');
    mkdirSync(otherDir);
    const foreign = new DatabaseSync(join(otherDir, HYNIX_DATABASE));
    foreign.exec('CREATE TABLE settings (name TEXT, value TEXT)');
    foreign.close();
    const wrongTable = openHynixBalance(otherDir, { log: line => logs.push(line) });
    assert.equal(wrongTable.available, false);
    assert.match(wrongTable.error ?? '', /settings 表结构不符/);
    assert.throws(() => wrongTable.save(DEFAULT_BALANCE_SETTINGS), code('settings_unavailable', 503));
    assert.equal(logs.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('设置库：已保存的内容无效时按默认值、可用并写明原因，重新保存覆盖这一行；打开与保存各记一行日志', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-hynix-balance-'));
  try {
    const file = join(dir, HYNIX_DATABASE);
    createBalanceStore(file).close();
    const db = new DatabaseSync(file);
    db.prepare('INSERT INTO settings (key, json) VALUES (?, ?)').run('balance', '{"rebalancePercent":"9","hardPercent":"3","minGapUsdt":"0"}');
    db.close();
    const logs: string[] = [];
    const balance = openHynixBalance(dir, { log: line => logs.push(line) });
    try {
      assert.equal(balance.available, true);
      assert.deepEqual(balance.settings(), DEFAULT_BALANCE_SETTINGS);
      assert.equal(balance.error, '已保存的设置无效，暂按默认值；重新保存即可覆盖（调平线须低于硬上限）');
      assert.equal(logs.length, 1);
      assert.match(logs[0]!, /已保存的设置无效/);
      assert.deepEqual(balance.save({ rebalancePercent: '3', hardPercent: '8', minGapUsdt: '10' }), { rebalancePercent: '3', hardPercent: '8', minGapUsdt: '10', alertEnabled: true });
      assert.equal(balance.error, null);
      assert.equal(logs[1], '海力士两腿平衡设置已修改：失衡告警 开启 / 调平线 2% / 硬上限 5% / 最小差额 50 USDT → 失衡告警 开启 / 调平线 3% / 硬上限 8% / 最小差额 10 USDT');
      // Idempotent save with identical values and no invalid row does not spam logs.
      assert.deepEqual(balance.save({ alertEnabled: true }), { rebalancePercent: '3', hardPercent: '8', minGapUsdt: '10', alertEnabled: true });
      assert.equal(logs.length, 2);
      assert.deepEqual(balance.save({ alertEnabled: false }), { rebalancePercent: '3', hardPercent: '8', minGapUsdt: '10', alertEnabled: false });
      assert.equal(logs[2], '海力士两腿平衡设置已修改：失衡告警 开启 / 调平线 3% / 硬上限 8% / 最小差额 10 USDT → 失衡告警 关闭 / 调平线 3% / 硬上限 8% / 最小差额 10 USDT');
    } finally { balance.close(); }
    const again = openHynixBalance(dir, { log: line => logs.push(line) });
    try {
      assert.deepEqual([again.available, again.error, again.settings()], [true, null, { rebalancePercent: '3', hardPercent: '8', minGapUsdt: '10', alertEnabled: false }]);
      assert.equal(logs.length, 3);
    } finally { again.close(); }

    // Corrupted balance-alert falls back fail-safe to enabled=true, survives threshold save, and clears when switch is re-saved.
    const corrupt = new DatabaseSync(file);
    corrupt.prepare('INSERT INTO settings (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json').run('balance-alert', '{"enabled":"no"}');
    corrupt.close();
    const recovered = openHynixBalance(dir, { log: line => logs.push(line) });
    try {
      assert.equal(recovered.available, true);
      assert.equal(recovered.settings().alertEnabled, true);
      assert.match(recovered.error ?? '', /失衡告警开关无效/);
      recovered.save({ rebalancePercent: '4', hardPercent: '9', minGapUsdt: '20' });
      assert.match(recovered.error ?? '', /失衡告警开关无效/);
      recovered.save({ alertEnabled: true });
      assert.equal(recovered.error, null);
    } finally { recovered.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('接口：state 带 balance；保存设置须登录与页面标记、未配置 404、校验失败 400、库不可用 503、保存后 state 更新', async () => {
  const h = createHarness();
  const dir = mkdtempSync(join(tmpdir(), 'tp-hynix-http-'));
  const balance = openHynixBalance(dir), broken = openHynixBalance(join(dir, 'missing', 'deeper'), { log: () => undefined });
  const market = createHynixMarket({ connectors: [h.binance, h.bybit], accounts: SIM_BINDINGS, now: () => h.clock.now });
  const oil = { hynix: market } as unknown as OilRuntime;
  const servers = [hynixViews(oil, h.ex, balance), hynixViews(oil, h.ex, broken), undefined].map(hynix => createExecutorServer({ executor: h.ex, accessToken: 'hynix-token-0001', session: 'hynix-session-0001', views: hynix ? { hynix } : {}, log: () => undefined }));
  try {
    const [main, unavailable, bare] = await Promise.all(servers.map(async server => {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cookie = ((await fetch(`${base}/login?token=hynix-token-0001`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
      return {
        base,
        get: async (path: string) => { const response = await fetch(base + path, { headers: { cookie } }); return { status: response.status, body: await response.json() as Record<string, any> }; },
        post: async (path: string, body: string, extra: Record<string, string> = headers) => { const response = await fetch(base + path, { method: 'POST', headers: extra, body }); return { status: response.status, body: await response.json() as Record<string, any> }; },
        headers,
      };
    }));
    await market.refreshQuotes();
    await market.refreshPositions();
    const state = await main!.get('/api/hynix/state');
    assert.equal(state.status, 200);
    assert.deepEqual(state.body.balance.settings, DEFAULT_BALANCE_SETTINGS);
    assert.equal(state.body.balance.settingsAvailable, true);
    assert.equal(state.body.balance.settingsError, null);
    assert.deepEqual(state.body.balance.venues.map((item: { venue: string; status: string }) => [item.venue, item.status]), [['binance', 'none'], ['bybit', 'none']]);
    assert.doesNotMatch(JSON.stringify(state.body.balance), new RegExp(`${SIM_ACCOUNTS.binance}|${SIM_ACCOUNTS.bybit}`));

    const path = '/api/hynix/balance/settings', good = JSON.stringify({ rebalancePercent: '3', hardPercent: '8.5', minGapUsdt: '100' });
    assert.equal((await fetch(main!.base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: good })).status, 401);
    assert.equal((await main!.post(path, good, { cookie: main!.headers.cookie, 'content-type': 'application/json' })).status, 403);
    assert.deepEqual(await bare!.post(path, good), { status: 404, body: { code: 'not_found', message: '本服务没有配置海力士执行（与原油共用执行账户）' } });
    assert.deepEqual(await main!.post(path, '{'), { status: 400, body: { code: 'invalid_json', message: '请求体不是有效 JSON' } });
    assert.deepEqual((await main!.post(path, JSON.stringify({ rebalancePercent: '3', hardPercent: '60', minGapUsdt: '0' }))).body, { code: 'invalid_value', message: '硬上限不能高于 50%' });
    assert.equal((await main!.post(path, JSON.stringify({ rebalancePercent: 3, hardPercent: '8', minGapUsdt: '0' }))).status, 400);
    assert.equal((await main!.post(path, JSON.stringify({ rebalancePercent: '3', hardPercent: '8', minGapUsdt: '0', extra: 1 }))).body.code, 'unknown_field');
    assert.equal((await main!.post(path, 'x'.repeat(16 * 1024 + 1))).status, 413);
    const refused = await unavailable!.post(path, good);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.code, 'settings_unavailable');
    assert.equal((await unavailable!.get('/api/hynix/state')).body.balance.settingsAvailable, false);

    assert.equal((await main!.post(path, JSON.stringify({}))).body.code, 'missing_field');
    assert.equal((await main!.post(path, JSON.stringify({ alertEnabled: 'no' }))).body.code, 'invalid_value');
    assert.equal((await main!.post(path, JSON.stringify({ rebalancePercent: '3', alertEnabled: false }))).body.code, 'missing_field');
    assert.equal((await unavailable!.post(path, JSON.stringify({ alertEnabled: false }))).status, 503);

    const saved = await main!.post(path, good);
    assert.deepEqual(saved, { status: 200, body: { rebalancePercent: '3', hardPercent: '8.5', minGapUsdt: '100', alertEnabled: true } });
    assert.deepEqual((await main!.get('/api/hynix/state')).body.balance.settings, saved.body);
    const muted = await main!.post(path, JSON.stringify({ alertEnabled: false }));
    assert.deepEqual(muted, { status: 200, body: { rebalancePercent: '3', hardPercent: '8.5', minGapUsdt: '100', alertEnabled: false } });
    assert.deepEqual((await main!.get('/api/hynix/state')).body.balance.settings, muted.body);
    const reopened = await main!.post(path, JSON.stringify({ rebalancePercent: '2', hardPercent: '6', minGapUsdt: '50' }));
    assert.deepEqual(reopened, { status: 200, body: { rebalancePercent: '2', hardPercent: '6', minGapUsdt: '50', alertEnabled: false } });
    const full = await main!.post(path, JSON.stringify({ rebalancePercent: '2.5', hardPercent: '7.5', minGapUsdt: '80', alertEnabled: true }));
    assert.deepEqual(full, { status: 200, body: { rebalancePercent: '2.5', hardPercent: '7.5', minGapUsdt: '80', alertEnabled: true } });
    assert.deepEqual((await main!.get('/api/hynix/state')).body.balance.settings, full.body);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    balance.close();
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Rows as the market gives them, built by hand so the alert's timing is all that varies.
const leg = (symbol: string, side: 'long' | 'short', quantity: string, notional: string) => ({ symbol, side, quantity, price: '1', notional });
const pairedRow = (level: 'ok' | 'rebalance' | 'hard', venue: 'binance' | 'bybit' = 'binance'): BalanceRow => ({
  venue, positionsAt: 0, quotesAt: 0, status: 'paired', level, long: leg('SKHYNIXUSDT', 'long', '0.9', '360.18'), short: leg('SKHYUSDT', 'short', '10', '412.2'),
  gap: '52.02', netSide: 'short', percent: '12.620087336244541484', suggest: { reduce: { symbol: 'SKHYUSDT', side: 'short', action: 'close', quantity: '1.26' }, add: { error: '两腿名义差额 52.02 USDT 不足 SKHYNIXUSDT 最小下单量 1' } },
});
const unavailableRow = (venue: 'binance' | 'bybit' = 'binance'): BalanceRow => ({ venue, positionsAt: null, quotesAt: null, status: 'unavailable', reason: '持仓读数已过期' });
const noneRow = (venue: 'binance' | 'bybit' = 'binance'): BalanceRow => ({ venue, positionsAt: 0, quotesAt: 0, status: 'none', level: 'ok' });

function alerts({ failing = false } = {}) {
  const clock = { now: START }, sent: string[] = [], logs: string[] = [], busy = new Set<string>();
  let fail = failing;
  const alert = createBalanceAlerts({ notify: text => { if (fail) throw new Error('出站队列写入失败'); sent.push(text); }, busy: venue => busy.has(venue), now: () => clock.now, log: line => logs.push(line) });
  return { clock, sent, logs, busy, judge: (...rows: BalanceRow[]) => alert.judge(rows, WIDE), heal: () => { fail = false; } };
}

test('告警：满 60 秒才发，30 分钟重复，升到尽快处理立即再发，正常满 60 秒才通知恢复且只一次；文案写清两腿、净敞口、占比、阈值与建议', () => {
  const a = alerts();
  a.judge(pairedRow('rebalance'));
  a.clock.now += BALANCE_ALERT_DELAY_MS - 1;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 0, '不足 60 秒不发');
  a.clock.now += 1;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0], '【海力士两腿失衡·建议调平】Binance 多头腿 SKHYNIXUSDT 0.9（名义 360.18 USDT），空头腿 SKHYUSDT 10（名义 412.20 USDT）；净敞口 52.02 USDT（空头腿较大，净空），占较大一腿 12.62%；'
    + '调平线 2%、硬上限 20%、最小差额 50 USDT；建议：减仓调平 平空 SKHYUSDT 1.26；加仓调平 不提供（两腿名义差额 52.02 USDT 不足 SKHYNIXUSDT 最小下单量 1）');
  a.clock.now += BALANCE_ALERT_REPEAT_MS - 1;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 1);
  a.clock.now += 1;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 2);
  assert.match(a.sent[1]!, /^【海力士两腿失衡·建议调平】.*（持续 31 分钟未恢复）$/);
  a.clock.now += 15_000;
  a.judge(pairedRow('hard'));
  assert.equal(a.sent.length, 3, '升到尽快处理立即再发');
  assert.match(a.sent[2]!, /^【海力士两腿失衡升级·尽快处理】Binance /);
  a.clock.now += 15_000;
  a.judge(pairedRow('hard'));
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 3);
  a.judge(pairedRow('ok'));
  a.clock.now += BALANCE_ALERT_DELAY_MS - 1;
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 3, '正常不足 60 秒不发恢复');
  a.judge(pairedRow('rebalance'));
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 3, '中间又失衡过：恢复重新计时，也不重发告警');
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 4);
  assert.match(a.sent[3]!, /^【海力士两腿已恢复平衡】Binance 多头腿/);
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 4, '恢复只通知一次');
  // Flat counts as recovered too.
  a.judge(pairedRow('hard'));
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  a.judge(pairedRow('hard'));
  assert.match(a.sent[4]!, /^【海力士两腿失衡·尽快处理】/);
  a.judge(noneRow());
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  a.judge(noneRow());
  assert.equal(a.sent[5], '【海力士两腿已恢复平衡】Binance 海力士持仓已全部平掉');
  assert.doesNotMatch(a.sent.join('\n'), new RegExp(`${SIM_ACCOUNTS.binance}|\\*\\*\\*`));
});

test('告警：没告警过就恢复不通知；不可用与任务期间保活已告警态但断流后须重新连续 60 秒新鲜证据（L228）；不成对按尽快处理；各所分开计时', () => {
  const a = alerts();
  a.judge(pairedRow('rebalance'));
  a.clock.now += 30_000;
  a.judge(pairedRow('ok'));
  a.clock.now += 60_000;
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 0, '没告警过的恢复不通知');

  // 断流前失衡 30s，经历 unavailable/busy 后恢复新鲜数据：首轮不得立即触发告警，须再持续 60s 新鲜证据（P2-2 / L228）
  a.judge(pairedRow('rebalance'));
  a.clock.now += 30_000;
  a.judge(unavailableRow());
  a.busy.add('binance');
  a.judge(pairedRow('ok'));
  a.busy.delete('binance');
  a.clock.now += 30_000;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 0, '不可用断流后首轮新鲜读数不得直接触发告警');
  a.clock.now += BALANCE_ALERT_DELAY_MS - 1;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 0, '断流后未满 60 秒新鲜证据不触发');
  a.clock.now += 1;
  a.judge(pairedRow('rebalance'));
  assert.equal(a.sent.length, 1, '断流后连续满 60 秒新鲜失衡才触发');

  // Alerted, then unreadable or busy for a long while: no recovery, no repeat; recovery also needs fresh 60s after unavailable.
  a.clock.now += BALANCE_ALERT_REPEAT_MS;
  a.judge(unavailableRow());
  a.busy.add('binance');
  a.judge(pairedRow('ok'));
  a.judge(pairedRow('hard'));
  assert.equal(a.sent.length, 1);
  a.busy.delete('binance');
  a.judge(pairedRow('ok'));
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  a.judge(unavailableRow());
  assert.equal(a.sent.length, 1, '不可用时不发恢复');
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 1, '长期不可用后首轮新鲜 ok 不得立即发恢复通知（P2-2）');
  a.clock.now += BALANCE_ALERT_DELAY_MS - 1;
  a.judge(pairedRow('ok'));
  assert.equal(a.sent.length, 1);
  a.clock.now += 1;
  a.judge(pairedRow('ok'));
  assert.match(a.sent[1]!, /^【海力士两腿已恢复平衡】/);

  const unpaired: BalanceRow = { venue: 'bybit', positionsAt: 0, quotesAt: 0, status: 'unpaired', level: 'hard', reason: '只有单腿持仓，另一腿为空', legs: [leg('SKHYUSDT', 'long', '1', '41.24')] };
  a.judge(unpaired, pairedRow('ok'));
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  a.judge(unpaired, pairedRow('ok'));
  assert.equal(a.sent[2], '【海力士两腿失衡·尽快处理】Bybit 两腿不成对：只有单腿持仓，另一腿为空；持仓 多 SKHYUSDT 1（名义 41.24 USDT）；不提供调平建议，请先人工处理（调平线 2%、硬上限 20%、最小差额 50 USDT）');
  assert.equal(a.sent.length, 3);
});

test('告警：通知抛错只记日志、不当作已发，下一轮再发；循环里告警判断失败只记日志，持仓读取继续', async () => {
  const a = alerts({ failing: true });
  a.judge(pairedRow('hard'));
  a.clock.now += BALANCE_ALERT_DELAY_MS;
  assert.doesNotThrow(() => a.judge(pairedRow('hard')));
  assert.equal(a.sent.length, 0);
  assert.match(a.logs[0]!, /^海力士两腿平衡告警发送失败（Binance）：出站队列写入失败$/);
  a.heal();
  a.clock.now += 15_000;
  a.judge(pairedRow('hard'));
  assert.equal(a.sent.length, 1);

  const logs: string[] = [];
  let positions = 0, checks = 0;
  const oil = { market: { refreshQuotes: async () => {}, refreshPositions: async () => {} }, hynix: { refreshQuotes: async () => {}, refreshPositions: async () => { positions++; } }, goldoil: { refreshQuotes: async () => {}, refreshPositions: async () => {} } } as unknown as OilRuntime;
  let rounds = 0;
  const context = { stopped: () => checks >= 2 || rounds >= 100, pause: async () => { rounds++; } };
  await Promise.all(oilLoops(oil, context, line => logs.push(line), undefined, undefined, () => { checks++; throw new Error('坏了'); }));
  assert.ok(checks >= 2 && positions >= checks, '判断在每轮持仓读取之后，失败后继续下一轮');
  assert.ok(logs.includes('海力士两腿平衡告警判断失败：坏了'));
  assert.equal(logs.filter(line => line.startsWith('海力士持仓读取失败')).length, 0);
});

test('告警：同一交易所同一失败原因 10 分钟内只记一次日志；原因变了或发送成功后再失败立即记', () => {
  const clock = { now: START }, logs: string[] = [];
  let failure: string | null = '出站队列写入失败';
  const alert = createBalanceAlerts({ notify: () => { if (failure) throw new Error(failure); }, busy: () => false, now: () => clock.now, log: line => logs.push(line) });
  const judge = () => alert.judge([pairedRow('hard'), pairedRow('hard', 'bybit')], WIDE);
  judge();
  clock.now += BALANCE_ALERT_DELAY_MS;
  for (let i = 0; i < 39; i++) { judge(); clock.now += 15_000; }
  assert.deepEqual(logs, ['海力士两腿平衡告警发送失败（Binance）：出站队列写入失败', '海力士两腿平衡告警发送失败（Bybit）：出站队列写入失败'], '9 分 45 秒内每所只记一次');
  clock.now = START + BALANCE_ALERT_DELAY_MS + BALANCE_FAILURE_LOG_MS;
  judge();
  assert.equal(logs.length, 4, '满 10 分钟再记一次');
  failure = '磁盘已满';
  judge();
  assert.equal(logs.length, 6, '原因变了立即记');
  assert.match(logs[5]!, /（Bybit）：磁盘已满$/);
  failure = null;
  judge();
  failure = '磁盘已满';
  clock.now += 15_000;
  alert.judge([pairedRow('ok')], WIDE);
  assert.equal(logs.length, 6, '正常不足 60 秒不发恢复');
  clock.now += BALANCE_ALERT_DELAY_MS;
  alert.judge([pairedRow('ok')], WIDE);
  assert.equal(logs.length, 7, '发送成功后再失败立即记');
});

test('有未结束任务：只看海力士任务及其腿所在交易所，单腿调平任务不取第二条腿', () => {
  const jobs: Record<string, { market: string; legs: { venue: string }[] }> = {
    a: { market: 'oil', legs: [{ venue: 'bybit' }, { venue: 'bybit' }] },
    b: { market: 'hynix', legs: [{ venue: 'binance' }] },
  };
  const busy = hynixBusy({ unfinished: () => Object.keys(jobs), jobView: (id: string) => jobs[id] } as never);
  assert.equal(busy('binance'), true);
  assert.equal(busy('bybit'), false, '原油任务不算');
  jobs.c = { market: 'hynix', legs: [{ venue: 'binance' }, { venue: 'bybit' }] };
  assert.equal(busy('bybit'), true, '跨所海力士任务两所都算');
});

test('金额显示：两位小数四舍五入', () => {
  assert.deepEqual(['412.2', '0.005', '0.004999', '-1.235', '0', '12.620087336244541484'].map(fixed2), ['412.20', '0.01', '0.00', '-1.24', '0.00', '12.62']);
});

test('告警开关：关闭后静音且清空状态；重开不补发旧恢复、须重新计满 60 秒；两轮间快切关再开仍重置状态', async () => {
  // Direct judge() guard when alertEnabled is false.
  const directSent: string[] = [];
  const directClock = { now: START };
  const directAlert = createBalanceAlerts({ notify: text => directSent.push(text), busy: () => false, now: () => directClock.now });
  directAlert.judge([pairedRow('hard')], WIDE);
  directClock.now += BALANCE_ALERT_DELAY_MS;
  directAlert.judge([pairedRow('hard')], WIDE);
  assert.equal(directSent.length, 1);
  directAlert.judge([pairedRow('hard')], { ...WIDE, alertEnabled: false });
  directAlert.judge([pairedRow('ok')], WIDE);
  directClock.now += BALANCE_ALERT_DELAY_MS;
  directAlert.judge([pairedRow('ok')], WIDE);
  assert.equal(directSent.length, 1, 'judge 见到 alertEnabled=false 后清空状态，重开不再补发旧恢复');

  const dir = mkdtempSync(join(tmpdir(), 'tp-hynix-switch-'));
  const balance = openHynixBalance(dir, { log: () => undefined });
  try {
    const v = venues();
    v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
    await v.read();

    const sent: string[] = [];
    let viewCalls = 0;
    const oil = {
      hynix: {
        balanceView: (settings: typeof DEFAULT_BALANCE_SETTINGS) => { viewCalls++; return v.market.balanceView(settings); },
      },
    } as unknown as OilRuntime;
    const check = hynixBalanceCheck(oil, balance, { notify: text => sent.push(text), busy: () => false, now: () => v.clock.now });

    // Single-leg SKHYUSDT triggers after 60 s when enabled.
    check();
    v.clock.now += BALANCE_ALERT_DELAY_MS;
    await v.read();
    check();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^【海力士两腿失衡·尽快处理】Binance 两腿不成对/);

    // Switch off: neither repeat alerts nor balanceView calls happen, while the page balanceView stays live.
    balance.save({ alertEnabled: false });
    const callsAtOff = viewCalls;
    v.clock.now += BALANCE_ALERT_REPEAT_MS;
    await v.read();
    check();
    assert.equal(sent.length, 1);
    assert.equal(viewCalls, callsAtOff, '关闭期间后台巡检跳过 balanceView 计算');
    assert.equal(row(v.market.balanceView(balance.settings()), 'binance').status, 'unpaired', '页面读数仍正常展示单腿状态');

    // Re-open while still unpaired: must wait a fresh 60 s (no instant repeat or stale duration).
    balance.save({ alertEnabled: true });
    check();
    assert.equal(sent.length, 1);
    v.clock.now += BALANCE_ALERT_DELAY_MS - 1;
    await v.read();
    check();
    assert.equal(sent.length, 1);
    v.clock.now += 1;
    await v.read();
    check();
    assert.equal(sent.length, 2);
    assert.doesNotMatch(sent[1]!, /持续 .* 分钟未恢复/);

    // Quick off-then-on toggle between two ticks: epoch bump resets memory state so closing the leg does NOT emit a stale recovery.
    balance.save({ alertEnabled: false });
    balance.save({ alertEnabled: true });
    v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '0');
    await v.read();
    check();
    v.clock.now += BALANCE_ALERT_DELAY_MS;
    await v.read();
    check();
    assert.equal(sent.length, 2, '两轮间快切关再开后不再补发陈旧的已恢复平衡通知');
  } finally {
    balance.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('设置库写盘失败回滚与发送失败节流清零：双键事务失败回滚为 503 且不改内存/epoch；关再开清空失败节流', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-hynix-rollback-'));
  const file = join(dir, HYNIX_DATABASE);
  const logs: string[] = [];
  const balance = openHynixBalance(dir, { log: line => logs.push(line) });
  try {
    balance.save({ rebalancePercent: '2', hardPercent: '6', minGapUsdt: '50', alertEnabled: true });
    const epochBefore = balance.alertEpoch();
    const logCountBefore = logs.length;
    // Inject a write failure specifically on the second key (`balance-alert`) inside the same transaction.
    const admin = new DatabaseSync(file);
    try {
      admin.exec(`
        CREATE TRIGGER fail_alert_insert BEFORE INSERT ON settings WHEN NEW.key = 'balance-alert' BEGIN SELECT RAISE(ABORT, 'disk full'); END;
        CREATE TRIGGER fail_alert_update BEFORE UPDATE ON settings WHEN NEW.key = 'balance-alert' BEGIN SELECT RAISE(ABORT, 'disk full'); END;
      `);
      assert.throws(
        () => balance.save({ rebalancePercent: '4', hardPercent: '12', minGapUsdt: '120', alertEnabled: false }),
        code('settings_unavailable', 503),
      );
      assert.deepEqual(balance.settings(), { rebalancePercent: '2', hardPercent: '6', minGapUsdt: '50', alertEnabled: true }, '事务失败后内存态未变');
      assert.equal(balance.error, null);
      assert.equal(balance.alertEpoch(), epochBefore, '事务失败不得递增 alertEpoch');
      assert.equal(logs.length, logCountBefore, '事务失败不得写修改成功日志');
      const persistedBalance = JSON.parse((admin.prepare('SELECT json FROM settings WHERE key = ?').get('balance') as { json: string }).json);
      assert.deepEqual(persistedBalance, { rebalancePercent: '2', hardPercent: '6', minGapUsdt: '50' }, '第一键 balance 写入已随 ROLLBACK 回滚');

      admin.exec('DROP TRIGGER fail_alert_insert; DROP TRIGGER fail_alert_update;');
    } finally { admin.close(); }

    // Subsequent save succeeds cleanly, proving no dangling SQLite transaction.
    assert.deepEqual(
      balance.save({ rebalancePercent: '4', hardPercent: '12', minGapUsdt: '120', alertEnabled: false }),
      { rebalancePercent: '4', hardPercent: '12', minGapUsdt: '120', alertEnabled: false },
    );
    assert.equal(balance.alertEpoch(), epochBefore + 1);
  } finally {
    balance.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Closing and re-opening clears the 10-minute failure log throttle so a subsequent failure logs immediately.
  const clock = { now: START };
  const failLogs: string[] = [];
  const alert = createBalanceAlerts({
    notify: () => { throw new Error('出站队列写入失败'); },
    busy: () => false,
    now: () => clock.now,
    log: line => failLogs.push(line),
  });
  alert.judge([pairedRow('hard')], WIDE);
  clock.now += BALANCE_ALERT_DELAY_MS;
  alert.judge([pairedRow('hard')], WIDE);
  assert.equal(failLogs.length, 1);
  clock.now += 15_000;
  alert.judge([pairedRow('hard')], WIDE);
  assert.equal(failLogs.length, 1, '10 分钟节流期内不重复记失败日志');
  alert.judge([pairedRow('hard')], { ...WIDE, alertEnabled: false });
  clock.now += 15_000;
  alert.judge([pairedRow('hard')], WIDE);
  clock.now += BALANCE_ALERT_DELAY_MS;
  alert.judge([pairedRow('hard')], WIDE);
  assert.equal(failLogs.length, 2, '关再开清空 failures 后再次发送失败立即记日志');
});

test('跨所海力士持仓抵扣：CEX 互抵、nativePortfolio 非 oil 场所去重累加、部分抵扣留残余、混合持仓禁用建议、四腿同所保持建议', async () => {
  const v = venues();
  // 1) Pure CEX-CEX cross hedge: Binance long 150 ADR vs Bybit short 150 ADR -> both none/ok with crossOffsets.
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'short', '150');
  await v.read();
  const cexCross = v.market.balanceView(WIDE);
  const bnCex = row(cexCross, 'binance'), byCex = row(cexCross, 'bybit');
  assert.equal(bnCex.status, 'none');
  assert.equal(byCex.status, 'none');
  if (bnCex.status === 'none') assert.deepEqual(bnCex.crossOffsets, [{ symbol: 'SKHYUSDT', side: 'long', quantity: '150', counterparty: 'bybit' }]);
  if (byCex.status === 'none') assert.deepEqual(byCex.crossOffsets, [{ symbol: 'SKHYUSDT', side: 'short', quantity: '150', counterparty: 'binance' }]);

  // 2) Screenshot scenario via nativePortfolio: Binance long 150 ADR, Bybit flat, Variational short 150 ADR + OKX/Bitget multi-marginMode summing & oil dedup.
  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'short', '0');
  await v.read();
  const peers = nativePortfolioHynixPeers({
    readEveryMs: 15_000,
    timeoutMs: 10_000,
    accounts: [
      // Duplicate oil venue in nativePortfolio must be ignored so Binance is never double-counted.
      { venue: 'binance', accountId: '***1', accountMode: 'standard', balance: { data: null, receivedAt: null, failedAt: null, error: null }, positions: { data: [{ symbol: 'SKHYUSDT', side: 'short', quantity: '999' } as never], receivedAt: v.clock.now, failedAt: null, error: null } },
      { venue: 'variational', accountId: '***2', accountMode: 'standard', balance: { data: null, receivedAt: null, failedAt: null, error: null }, positions: { data: [{ symbol: 'SKHYUSDT', side: 'short', quantity: '100' } as never, { symbol: 'SKHYUSDT', side: 'short', quantity: '50' } as never], receivedAt: v.clock.now, failedAt: null, error: null } },
    ],
  }, new Set(['binance', 'bybit']), () => v.clock.now);
  assert.deepEqual(peers.map(p => [p.venue, p.ok, p.holdings?.SKHYUSDT]), [['variational', true, { long: '0', short: '150' }]]);
  const varCross = v.market.balanceView(WIDE, peers);
  const bnVar = row(varCross, 'binance');
  assert.equal(bnVar.status, 'none');
  if (bnVar.status === 'none') {
    assert.deepEqual(bnVar.crossOffsets, [{ symbol: 'SKHYUSDT', side: 'long', quantity: '150', counterparty: 'variational' }]);
    assert.match(describeBalance(bnVar, WIDE), /已跨所对冲，无单所敞口（已剔除跨所对冲：多 SKHYUSDT 150 对 Variational）/);
  }

  // 3) Partial cross hedge: Binance long 150 ADR vs Variational short 100 ADR -> residual long 50 ADR still unpaired/hard.
  const partialPeer: CrossVenuePeerSnapshot = { venue: 'variational', ok: true, neverRead: false, reason: null, holdings: { SKHYUSDT: { long: '0', short: '100' }, SKHYNIXUSDT: { long: '0', short: '0' } } };
  const partialRow = row(v.market.balanceView(WIDE, [partialPeer]), 'binance');
  assert.equal(partialRow.status, 'unpaired');
  if (partialRow.status === 'unpaired') {
    assert.equal(partialRow.level, 'hard');
    assert.deepEqual(partialRow.legs.map(l => [l.symbol, l.side, l.quantity]), [['SKHYUSDT', 'long', '50']]);
    assert.deepEqual(partialRow.crossOffsets, [{ symbol: 'SKHYUSDT', side: 'long', quantity: '100', counterparty: 'variational' }]);
  }

  // 4) Mixed holdings: Binance short 160 ADR / long 0.9 ordinary + Variational long 150 ADR -> residual short 10 / long 0.9, suggest blocked.
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '0');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '160');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
  await v.read();
  const varLongPeer: CrossVenuePeerSnapshot = { venue: 'variational', ok: true, neverRead: false, reason: null, holdings: { SKHYUSDT: { long: '150', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } };
  const mixedRow = row(v.market.balanceView(WIDE, [varLongPeer]), 'binance');
  assert.equal(mixedRow.status, 'paired');
  if (mixedRow.status === 'paired') {
    assert.deepEqual([mixedRow.short.quantity, mixedRow.long.quantity, mixedRow.gap], ['10', '0.9', '52.02']);
    assert.deepEqual(mixedRow.crossOffsets, [{ symbol: 'SKHYUSDT', side: 'short', quantity: '150', counterparty: 'variational' }]);
    assert.ok(mixedRow.suggest && 'error' in mixedRow.suggest.reduce && 'error' in mixedRow.suggest.add);
    assert.match(mixedRow.suggest.reduce.error, /存在跨所对冲仓位/);
  }

  // 5) Four-leg same-venue pairs: Binance short 10 ADR / long 0.9 ordinary, Bybit long 10 ADR / short 0.9 ordinary -> 0 crossOffsets, suggestions active.
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'long', '10');
  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYNIXUSDT', 'short', '0.9');
  await v.read();
  const fourLeg = v.market.balanceView(WIDE);
  for (const venue of ['binance', 'bybit'] as const) {
    const item = row(fourLeg, venue);
    assert.equal(item.status, 'paired');
    if (item.status === 'paired') {
      assert.equal(item.crossOffsets, undefined);
      assert.ok(item.suggest && !('error' in item.suggest.reduce) && !('error' in item.suggest.add));
    }
  }
});

test('跨所对家异常语义与告警恢复文案：单腿/未首读/反向对家断线标不可用并保持告警态，无关零仓对家断线不盲化真实告警，跨所补齐恢复写明已跨所对冲', async () => {
  const v = venues();
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
  await v.read();

  // Unread peer on startup marks unpaired single-leg venue unavailable so startup never false-alarms.
  const unreadPeer: CrossVenuePeerSnapshot = { venue: 'variational', ok: false, neverRead: true, reason: '持仓尚未读到', holdings: null };
  const unreadBn = row(v.market.balanceView(WIDE, [unreadPeer]), 'binance');
  assert.equal(unreadBn.status, 'unavailable');
  assert.match(reason(unreadBn), /跨所对家持仓不可用：Variational（持仓尚未读到）/);
  // Flat Bybit is unaffected by unreadable peers.
  assert.equal(row(v.market.balanceView(WIDE, [unreadPeer]), 'bybit').status, 'none');

  // Stale peer via nativePortfolioHynixPeers (> 2*readEveryMs + timeoutMs = 40s).
  const stalePeers = nativePortfolioHynixPeers({
    readEveryMs: 15_000,
    timeoutMs: 10_000,
    accounts: [{ venue: 'variational', accountId: '***2', accountMode: 'standard', balance: { data: null, receivedAt: null, failedAt: null, error: null }, positions: { data: [], receivedAt: v.clock.now - 40_001, failedAt: null, error: null } }],
  }, new Set(['binance', 'bybit']), () => v.clock.now);
  assert.deepEqual([stalePeers[0]!.ok, stalePeers[0]!.neverRead, stalePeers[0]!.reason], [false, false, '持仓读数已过期']);
  assert.equal(row(v.market.balanceView(WIDE, stalePeers), 'binance').status, 'unavailable');

  // Same-venue paired Binance: unrelated failed peer (last known 0 hynix) does NOT blind real imbalance; failed peer that held opposite leg DOES mark unavailable.
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '0');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '10');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0.9');
  await v.read();
  const unrelatedDown: CrossVenuePeerSnapshot = { venue: 'bitget', ok: false, neverRead: false, reason: '读取超时', holdings: { SKHYUSDT: { long: '0', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } };
  assert.equal(row(v.market.balanceView(WIDE, [unrelatedDown]), 'binance').status, 'paired', '无关零仓对家故障不得盲化同所失衡');
  const oppositeDown: CrossVenuePeerSnapshot = { venue: 'variational', ok: false, neverRead: false, reason: '会话失效', holdings: { SKHYUSDT: { long: '150', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } };
  const masked = row(v.market.balanceView(WIDE, [oppositeDown]), 'binance');
  assert.equal(masked.status, 'unavailable', '上次持有反向海力士仓位的对家断线时须标不可用防误报');
  assert.match(reason(masked), /Variational（会话失效）/);

  // Alert lifecycle: unpaired alert fires -> peer goes down (L110 holds state, no recovery) -> peer comes back with full cross hedge -> recovery says 已跨所对冲.
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'short', '0');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'long', '0');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
  await v.read();
  const sent: string[] = [];
  let peerList: CrossVenuePeerSnapshot[] = [{ venue: 'variational', ok: true, neverRead: false, reason: null, holdings: { SKHYUSDT: { long: '0', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } }];
  const check = hynixBalanceCheck(
    { hynix: v.market } as unknown as OilRuntime,
    { settings: () => WIDE },
    { notify: text => sent.push(text), busy: () => false, now: () => v.clock.now, readPeers: () => peerList },
  );
  check();
  v.clock.now += BALANCE_ALERT_DELAY_MS;
  await v.read();
  check();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /只有单腿持仓/);

  // Peer temporarily fails -> unavailable holds alert state (no spurious recovery).
  peerList = [unreadPeer];
  v.clock.now += BALANCE_ALERT_DELAY_MS;
  await v.read();
  check();
  assert.equal(sent.length, 1);

  // Peer recovers holding opposing 150 short ADR -> 60s later recovery message distinguishes cross-hedged from flat.
  peerList = [{ venue: 'variational', ok: true, neverRead: false, reason: null, holdings: { SKHYUSDT: { long: '0', short: '150' }, SKHYNIXUSDT: { long: '0', short: '0' } } }];
  await v.read();
  check();
  assert.equal(sent.length, 1);
  v.clock.now += BALANCE_ALERT_DELAY_MS;
  await v.read();
  check();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /^【海力士两腿已恢复平衡】Binance 海力士持仓已跨所对冲，无单所敞口（已剔除跨所对冲：多 SKHYUSDT 150 对 Variational）$/);
});

test('废弃 CEX 槽位不污染平衡，且外部对家凭据失效从 nativePortfolio 消失时仍 fail-safe 标不可用', async () => {
  const v = venues();
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
  await v.read();

  // Historical removed CEX (e.g. okx left in SQLite accounts with error) must be skipped and never poison Binance/Bybit.
  const withoutLegacyCex = nativePortfolioHynixPeers({
    readEveryMs: 15_000,
    timeoutMs: 10_000,
    accounts: [
      { venue: 'okx', accountId: '***9', accountMode: 'cross', balance: { data: null, receivedAt: null, failedAt: v.clock.now, error: 'OKX 连接器不支持读取账户余额' }, positions: { data: null, receivedAt: null, failedAt: v.clock.now, error: 'OKX 连接器不支持读取原生持仓' } },
      { venue: 'variational', accountId: '***2', accountMode: 'one-way', balance: { data: null, receivedAt: v.clock.now, failedAt: null, error: null }, positions: { data: [{ symbol: 'SKHYUSDT', side: 'short', quantity: '150' } as never], receivedAt: v.clock.now, failedAt: null, error: null } },
    ],
  }, new Set(['binance', 'bybit']), () => v.clock.now);
  assert.deepEqual(withoutLegacyCex.map(p => [p.venue, p.ok]), [['variational', true]]);
  assert.equal(row(v.market.balanceView(WIDE, withoutLegacyCex), 'binance').status, 'none');

  // Real executor + nativePortfolio: when external connector available() flips false (expired JWT), activeNativeBindings drops it,
  // yet executorHynixPeers MUST emit variational as ok: false / holdings: null so balanceView fails safe instead of false-alarming.
  const dir = mkdtempSync(join(tmpdir(), 'pa-hynix-peer-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  try {
    let varAvailable = true;
    const varConnector: VenueConnector = {
      venue: 'variational',
      capabilities: { ...v.binance.capabilities },
      available: () => varAvailable,
      accountBalance: async () => ({ venue: 'variational', accountId: '0xvar', currency: 'USDC', equity: '10000', available: '5000', walletBalance: '10000', unrealizedPnl: '0', initialMargin: '0', maintMargin: '0', usdt: null, receivedAt: v.clock.now }),
      nativePositions: async () => ({
        venue: 'variational', accountId: '0xvar', receivedAt: v.clock.now,
        positions: [{ symbol: 'SKHYUSDT', venueSymbol: 'SKHY', side: 'short', quantity: '150', contracts: '150', contractSize: '1', entryPrice: '41', markPrice: '41', notional: '6150', unrealizedPnl: '0', leverage: null, liquidationPrice: null, updatedAt: v.clock.now, quoteCurrency: 'USDC', marginMode: 'cross' }],
      }),
      instrument: async () => { throw new Error('unused'); },
      quote: async () => { throw new Error('unused'); },
      account: async () => { throw new Error('unused'); },
      place: async () => { throw new Error('unused'); },
      query: async () => { throw new Error('unused'); },
      cancel: async () => { throw new Error('unused'); },
    };
    const executor = createExecutor({ store, connectors: [v.binance, v.bybit, varConnector], nativeRules: createNativeRules, now: () => v.clock.now });
    assert.equal(executor.acquire(), true);
    for (const binding of SIM_BINDINGS) executor.registerAccount(binding);
    executor.registerAccount({ venue: 'variational', environment: 'simulated', accountId: '0xvar', accountMode: 'one-way', credentialVersion: 1 });
    await executor.refreshNativePortfolio();

    let configuredExternal: ('variational' | 'bitget')[] = ['variational'];
    const readPeers = executorHynixPeers({ config: { accounts: [...SIM_BINDINGS] } as OilRuntime['config'] }, executor, {
      now: () => v.clock.now,
      configuredExternalVenues: () => configuredExternal,
    });

    // Healthy external peer: Binance long 150 ADR vs Variational short 150 ADR -> none (cross-hedged).
    assert.equal(row(v.market.balanceView(WIDE, readPeers()), 'binance').status, 'none');

    // Credentials expire -> available() flips false -> slot disappears from nativePortfolioAccounts(), yet peer is still reported unavailable (holdings: null).
    varAvailable = false;
    assert.equal(executor.nativePortfolioAccounts().accounts.some(a => a.venue === 'variational'), false);
    const expiredPeers = readPeers();
    assert.deepEqual(expiredPeers.map(p => [p.venue, p.ok, p.holdings]), [['variational', false, null]]);
    const bnUnavail = row(v.market.balanceView(WIDE, expiredPeers), 'binance');
    assert.equal(bnUnavail.status, 'unavailable', '外部对家凭据失效时必须标不可用，不能退化成单腿误报');
    assert.match(reason(bnUnavail), /Variational（账户连接不可用或凭据已失效）/);

    // Even if an external venue was never registered (e.g. startup auth error) while configuredExternalVenues lists it -> still emitted unavailable.
    configuredExternal = ['variational', 'bitget'];
    const withUnregistered = readPeers();
    assert.deepEqual(withUnregistered.map(p => [p.venue, p.ok, p.holdings]), [['variational', false, null], ['bitget', false, null]]);

    // Once user intentionally clears both accounts (unregistered AND no longer configured), peers return empty cleanly.
    configuredExternal = [];
    assert.equal(executor.unregisterAccount('variational'), true);
    assert.deepEqual(readPeers(), []);
    executor.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-20 三所共存时同向对家 C 不可用导致 A 出现虚假跨所抵扣时，A 必须返回 unavailable 不得误报失衡或锁死调平', async () => {
  const v = venues();
  // A (Binance): 内部平衡（多 SKHYUSDT 10，空 SKHYNIXUSDT 1 -> 名义约等）
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '10');
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYNIXUSDT', 'short', '1');
  // B (Bybit): 空 SKHYUSDT 10（原本与 C 的多 SKHYUSDT 10 跨所对冲）
  v.bybit.setPosition(SIM_ACCOUNTS.bybit, 'SKHYUSDT', 'short', '10');
  await v.read();
  // C (Variational): 与 A 同向（多 SKHYUSDT 10），但此刻读取失败
  const peerCDown: CrossVenuePeerSnapshot = {
    venue: 'variational', ok: false, neverRead: false, reason: '读取超时',
    holdings: { SKHYUSDT: { long: '10', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } },
  };
  const rowA = row(v.market.balanceView(WIDE, [peerCDown]), 'binance');
  assert.equal(rowA.status, 'unavailable', '同向对家不可用使 B 错抵扣 A 时必须报 unavailable');
  assert.match(reason(rowA), /Variational（读取超时）/);
});

test('P1-2 动态 OKX 账户（okx-account.json）纳入海力士跨所抵扣、409 冲突拦截与断线 503 保护', async () => {
  const v = venues();
  v.binance.setPosition(SIM_ACCOUNTS.binance, 'SKHYUSDT', 'long', '150');
  await v.read();

  const dir = mkdtempSync(join(tmpdir(), 'pa-hynix-okx-p1-2-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  try {
    let okxAvailable = true;
    let okxPositionsError: Error | null = null;
    const okxConnector: VenueConnector = {
      venue: 'okx',
      capabilities: { ...v.binance.capabilities },
      available: () => okxAvailable,
      accountBalance: async () => ({ venue: 'okx', accountId: 'okx-dyn-1', currency: 'USDT', equity: '10000', available: '5000', walletBalance: '10000', unrealizedPnl: '0', initialMargin: '0', maintMargin: '0', usdt: null, receivedAt: v.clock.now }),
      nativePositions: async () => {
        if (okxPositionsError) throw okxPositionsError;
        return {
          venue: 'okx', accountId: 'okx-dyn-1', receivedAt: v.clock.now,
          positions: [{ symbol: 'SKHYUSDT', venueSymbol: 'SKHY-USDT-SWAP', side: 'short', quantity: '150', contracts: '150', contractSize: '1', entryPrice: '41', markPrice: '41', notional: '6150', unrealizedPnl: '0', leverage: null, liquidationPrice: null, updatedAt: v.clock.now, quoteCurrency: 'USDT', marginMode: 'cross' }],
        };
      },
      instrument: async () => { throw new Error('unused'); },
      quote: async () => { throw new Error('unused'); },
      account: async () => { throw new Error('unused'); },
      place: async () => { throw new Error('unused'); },
      query: async () => { throw new Error('unused'); },
      cancel: async () => { throw new Error('unused'); },
    };
    const executor = createExecutor({ store, connectors: [v.binance, v.bybit, okxConnector], nativeRules: createNativeRules, now: () => v.clock.now });
    assert.equal(executor.acquire(), true);
    for (const binding of SIM_BINDINGS) executor.registerAccount(binding);
    executor.registerAccount({ venue: 'okx', environment: 'simulated', accountId: 'okx-dyn-1', accountMode: 'cross', credentialVersion: 1 });
    await executor.refreshNativePortfolio();

    const readPeers = executorHynixPeers({ config: { accounts: [...SIM_BINDINGS] } as OilRuntime['config'] }, executor, {
      now: () => v.clock.now,
      configuredExternalVenues: () => ['okx'],
    });

    // 1) 动态 OKX 持有反向 150 空仓 -> Binance 多 150 被跨所抵扣（none），且 checkCrossRebalance 报 409 rebalance_cross_conflict
    const healthyPeers = readPeers();
    assert.deepEqual(healthyPeers.map(p => [p.venue, p.ok, p.holdings?.SKHYUSDT]), [['okx', true, { long: '0', short: '150' }]]);
    assert.equal(row(v.market.balanceView(WIDE, healthyPeers), 'binance').status, 'none');
    assert.throws(() => v.market.checkCrossRebalance('binance', undefined, healthyPeers), code('rebalance_cross_conflict', 409));

    // 2) 动态 OKX 读仓断线 -> balanceView 报 unavailable 且 checkCrossRebalance 报 503 rebalance_cross_unavailable
    okxPositionsError = new Error('OKX 网关超时');
    await executor.refreshNativePortfolio();
    const downPeers = readPeers();
    assert.equal(downPeers.find(p => p.venue === 'okx')?.ok, false);
    assert.equal(row(v.market.balanceView(WIDE, downPeers), 'binance').status, 'unavailable');
    assert.throws(() => v.market.checkCrossRebalance('binance', undefined, downPeers), code('rebalance_cross_unavailable', 503));

    // 3) 动态 OKX 凭据失效（available=false 从 nativePortfolio 消失）-> 仍作为 unavailable peer 上报并触发 503
    okxPositionsError = null;
    okxAvailable = false;
    const missingPeers = readPeers();
    assert.deepEqual(missingPeers.map(p => [p.venue, p.ok, p.holdings]), [['okx', false, null]]);
    assert.throws(() => v.market.checkCrossRebalance('binance', undefined, missingPeers), code('rebalance_cross_unavailable', 503));
    executor.close();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
