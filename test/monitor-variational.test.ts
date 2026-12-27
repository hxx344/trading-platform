// Monitor M-3d: the Variational row of the oil comparison and the saved session token. The vendored parsers
// (src/vendor/variational-market.mjs), the token file (src/monitor/variational-session.ts), the Python transport
// (src/monitor/variational-transport.ts with scripts/variational-request.py), the reader's choice between authenticated and
// public marks, and the endpoints. Every venue is the stand-in in monitor-fake.ts; nothing reaches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import fs, { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ContractError } from '../src/contracts.ts';
import { calculateExchangeSpread, validateExchangeQuote } from '../src/vendor/exchange-comparison.mjs';
import { createBinanceGate } from '../src/vendor/anthropic-market.mjs';
import {
  buildVariationalRefreshCookie, extractVariationalAddress, isVariationalPath, parseVariationalFunding, parseVariationalMark,
  parseVariationalOilQuote, parseVariationalSetCookies, readVariationalAuthenticatedMarks, refreshVariationalToken,
  requestVariational, validateVariationalLlToken, variationalTokenExpiry,
} from '../src/vendor/variational-market.mjs';
import { createExchangeReader } from '../src/monitor/exchanges.ts';
import { createMonitorStore } from '../src/monitor/store.ts';
import {
  VARIATIONAL_SESSION_FILE, createVariationalSession, readVariationalSessionFile, writeVariationalSessionFile, type VariationalSession,
} from '../src/monitor/variational-session.ts';
import { VARIATIONAL_HELPER, createVariationalFetch, type SpawnImpl } from '../src/monitor/variational-transport.ts';
import { readTokenPush } from '../src/service/dex.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { monitorViews, openMonitor, stopMonitor } from '../src/service/monitor.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';
import { VARIATIONAL_AUTH_SHIFT, fakeAnthropicVenues, fakeVariationalToken, venuePrice } from './monitor-fake.ts';

const T0 = Date.UTC(2026, 10, 14, 9, 0, 7), DAY = 86_400_000;
const close = (actual: number, expected: number, label = '') => assert.ok(Math.abs(actual - expected) < 1e-12, `${label} ${actual} ≈ ${expected}`);
const temp = () => mkdtempSync(join(tmpdir(), 'tp-variational-'));

function setup({ session = true }: { session?: boolean } = {}) {
  let t = T0;
  const now = () => t, logs: string[] = [];
  const venues = fakeAnthropicVenues({ now });
  const dir = temp();
  const variational = session ? createVariationalSession({ dir, fetcher: venues.variationalFetch, now, log: line => logs.push(line) }) : undefined;
  const reader = createExchangeReader({
    gate: createBinanceGate(), now, log: line => logs.push(line), fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket,
    oilQuote: () => null, hynixQuote: () => null, variationalFetch: venues.variationalFetch, ...(variational ? { variationalSession: variational } : {}),
  });
  return { venues, dir, logs, reader, variational: variational!, now, advance: (ms: number) => { t += ms; }, dispose: () => { reader.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test('解析：预测资金费按 年化 × 周期 ÷ 一年秒数 折成每期；标记价只认 qty 1 与原合约，30 秒以上为过期；公开目录缺合约或重复时报错', () => {
  const next = new Date(T0 + 3 * 3_600_000).toISOString();
  // 0.1095 × 28 800 ÷ 31 536 000 = 0.0001 per 8 h.
  const funding = parseVariationalFunding({ predicted_funding_rate: '0.1095', funding_interval_s: 28_800, next_funding_time: next }, T0);
  close(funding.fundingRate, 0.0001);
  assert.deepEqual([funding.fundingIntervalHours, funding.nextFundingAt], [8, next]);
  assert.throws(() => parseVariationalFunding({ predicted_funding_rate: '0.1', funding_interval_s: 5_400, next_funding_time: next }, T0), /资金费周期/);
  assert.throws(() => parseVariationalFunding({ predicted_funding_rate: '0.1', funding_interval_s: 28_800, next_funding_time: new Date(T0 - 1).toISOString() }, T0), /下次结算/);
  const instrument = (underlying: string) => ({ underlying, instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' });
  const mark = (extra: Record<string, unknown> = {}) => ({ instrument: instrument('BZ'), qty: '1', mark_price: '74.5', bid: '74.4', ask: '74.6', timestamp: new Date(T0 - 1000).toISOString(), ...extra });
  assert.deepEqual(parseVariationalMark(mark(), 'BZ', T0), { price: 74.5, sourceTime: T0 - 1000 });
  assert.throws(() => parseVariationalMark(mark(), 'CL', T0), /合约或报价数量不匹配/);
  assert.throws(() => parseVariationalMark(mark({ qty: '2' }), 'BZ', T0), /合约或报价数量不匹配/);
  assert.throws(() => parseVariationalMark(mark({ timestamp: new Date(T0 - 31_000).toISOString() }), 'BZ', T0), /已过期/);
  assert.throws(() => parseVariationalMark(mark({ ask: '74.3' }), 'BZ', T0), /报价无效/);
  const row = (ticker: string, price = '70') => ({ ticker, mark_price: price, funding_interval_s: 28_800 });
  const quote = parseVariationalOilQuote({ listings: [row('BZ', '74'), row('CL', '70')] }, T0);
  assert.deepEqual([quote.left.price, quote.right.price, quote.left.fundingIntervalHours, quote.left.fundingRate, quote.timestampBasis], [74, 70, 8, null, 'received']);
  assert.throws(() => parseVariationalOilQuote({ listings: [row('BZ'), row('BZ'), row('CL')] }, T0), /Var 原油合约 BZ 缺失或重复/);
  assert.throws(() => parseVariationalOilQuote({ listings: [row('BZ', '0'), row('CL')] }, T0), /Var BZ 标记价格不可用/);
});

test('token：只认单个 vr-token 值并读出声明的到期时间；整段 Cookie、两段式与无 exp 都拒绝', () => {
  const token = fakeVariationalToken(T0 + DAY);
  assert.equal(variationalTokenExpiry(token), Math.floor((T0 + DAY) / 1000) * 1000);
  for (const bad of [`vr-token=${token}`, 'abc.def', `${token.split('.')[0]}.${Buffer.from('{}').toString('base64url')}.sig`, '', null, 'a'.repeat(9000)]) {
    assert.throws(() => variationalTokenExpiry(bad), /Var token 格式无效/, String(bad).slice(0, 40));
  }
});

test('认证请求：只有 401 且 x-omni-auth: r 才算 token 被拒；Cloudflare 拦截、403 与网络失败不算；公开接口不能带 token、认证接口不能不带', async () => {
  const token = fakeVariationalToken(T0 + DAY);
  const answer = (status: number, headers: Record<string, string> = {}) => async () => new Response('{}', { status, headers: { 'content-type': 'application/json', ...headers } });
  const reason = async (fetcher: () => Promise<Response>) => {
    try { await requestVariational('/me', token, { fetcher }); return null; } catch (error) { return error as { message: string; rejected: boolean; blocked: boolean }; }
  };
  assert.deepEqual(await reason(answer(401, { 'x-omni-auth': 'r' })).then(e => [e?.rejected, e?.message]), [true, 'Variational 未通过会话认证，请更新 token。']);
  assert.deepEqual(await reason(answer(401)).then(e => [e?.rejected, e?.blocked]), [false, false]);
  assert.deepEqual(await reason(answer(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' })).then(e => [e?.rejected, e?.blocked, e?.message]), [false, true, '服务器访问 Variational 被拦截，请稍后重试；这不代表 token 已过期。']);
  assert.deepEqual(await reason(async () => { throw Object.assign(new Error('x'), { code: 'VARIATIONAL_PYTHON_MISSING' }); }).then(e => e?.message), 'Variational 请求需要 Python 3，请重新运行一键部署或安装 Python 3。');
  assert.deepEqual(await reason(async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }).then(e => e?.message), 'Variational 请求超时，请稍后重试。');
  await assert.rejects(requestVariational('/me', null, { fetcher: answer(200) }), /需要有效会话/);
  await assert.rejects(requestVariational('/portfolio' as never, token, { fetcher: answer(200) }), /不支持的 Variational 数据接口/);
  // A leg's own reason survives the pair (the workbench folds it into one text).
  const venues = fakeAnthropicVenues({ now: () => T0 });
  venues.variationalMode = 'challenge';
  await assert.rejects(readVariationalAuthenticatedMarks(token, { fetcher: venues.variationalFetch, clock: () => T0 }), /被拦截/);
});

test('读取器：没有 token 时用公开标记价与公开预测资金费，年化按手算一致；公开资金费请求不带 token', async () => {
  const s = setup({ session: false });
  try {
    const quote = await s.reader.quote('oil', 'variational');
    const left = venuePrice('variational', 'BZ', T0), right = venuePrice('variational', 'CL', T0);
    assert.deepEqual([quote.left.price, quote.right.price, quote.timestampBasis, quote.fundingError], [left, right, 'received', '']);
    close(quote.left.fundingRate!, 0.0001); close(quote.right.fundingRate!, -0.00004);
    // Both legs settle every 8 h: (L × 0.0001 − R × −0.00004) ÷ 8 ÷ (L + R) × 8760.
    close(calculateExchangeSpread(quote).shortAnnualized!, (left * 0.0001 + right * 0.00004) / 8 / (left + right) * 8760);
    assert.deepEqual(validateExchangeQuote(JSON.parse(JSON.stringify(quote)), 'variational', 'oil'), quote);
    assert.deepEqual([s.venues.requests.get('variational:indicative'), s.venues.variationalTokens], [undefined, []]);
    s.venues.variationalFundingDown = true; s.advance(6_000);
    const missing = await s.reader.quote('oil', 'variational');
    assert.deepEqual([missing.left.fundingRate, missing.fundingError, calculateExchangeSpread(missing).shortAnnualized], [null, 'Var 公开资金费暂不可用（Variational 暂不可用），后台将自动重试；无需更新 token。', null]);
    s.venues.exchangeDown.add('variational'); s.advance(6_000);
    await assert.rejects(s.reader.quote('oil', 'variational'), /接口返回 HTTP 500/);
  } finally { s.dispose(); }
});

test('读取器：保存了有效 token 时用认证标记价并标“已配置”；被拒后退回公开价格、不再带 token；被拦截只标暂不可用', async () => {
  const s = setup();
  try {
    const token = fakeVariationalToken(T0 + DAY);
    await s.variational.update({ token, revision: 0 });
    const quote = await s.reader.quote('oil', 'variational');
    close(quote.left.price, Math.round((venuePrice('variational', 'BZ', T0) + VARIATIONAL_AUTH_SHIFT) * 1000) / 1000, 'auth left');
    assert.deepEqual([quote.timestampBasis, quote.fetchedAt, s.variational.view().status], ['source', new Date(T0 - 1000).toISOString(), 'ready']);
    assert.ok(quote.left.fundingRate !== null, '公开资金费照样接上');

    s.venues.variationalMode = 'challenge'; s.advance(6_000);
    const blocked = await s.reader.quote('oil', 'variational').catch(error => error as Error);
    // Challenged: the funding is blocked too, the public marks still answer; the token is not called invalid.
    assert.ok(!(blocked instanceof Error), String(blocked));
    assert.deepEqual([blocked.left.price, s.variational.view().status], [venuePrice('variational', 'BZ', T0 + 6_000), 'unavailable']);
    assert.match(s.variational.view().error, /认证行情暂不可用/);

    s.venues.variationalMode = 'reject'; s.advance(6_000);
    const rejected = await s.reader.quote('oil', 'variational');
    assert.deepEqual([rejected.left.price, s.variational.view().status, s.variational.current().token], [venuePrice('variational', 'BZ', T0 + 12_000), 'rejected', null]);
    const sent = s.venues.variationalTokens.length;
    s.advance(6_000);
    await s.reader.quote('oil', 'variational');
    assert.equal(s.venues.variationalTokens.length, sent, '被拒的 token 不再发出');
    assert.ok(!s.logs.some(line => line.includes(token)), '日志不带 token');
  } finally { s.dispose(); }
});

test('读取器：本机没有 python3 时公开价格照常，资金费与认证行情的空缺都带原因，日志按原因只记一次、恢复记一次', async () => {
  let t = T0;
  const venues = fakeAnthropicVenues({ now: () => t }), dir = temp(), logs: string[] = [];
  let missing = true;
  const fetcher = async (url: string, init: RequestInit) => {
    if (missing) throw Object.assign(new Error('x'), { code: 'VARIATIONAL_PYTHON_MISSING' });
    return venues.variationalFetch(url, init);
  };
  const session = createVariationalSession({ dir, fetcher: venues.variationalFetch, now: () => t, log: () => undefined });
  const reader = createExchangeReader({ gate: createBinanceGate(), now: () => t, log: line => logs.push(line), fetchImpl: venues.fetch, oilQuote: () => null, hynixQuote: () => null, variationalSession: session, variationalFetch: fetcher });
  try {
    await session.update({ token: fakeVariationalToken(T0 + DAY), revision: 0 });
    const quote = await reader.quote('oil', 'variational');
    assert.deepEqual([quote.timestampBasis, quote.left.fundingRate], ['received', null]);
    assert.equal(quote.fundingError, 'Var 公开资金费暂不可用（Variational 请求需要 Python 3，请重新运行一键部署或安装 Python 3），后台将自动重试；无需更新 token。');
    assert.deepEqual([session.view().status, session.view().error], ['unavailable', '认证行情暂不可用（Variational 请求需要 Python 3，请重新运行一键部署或安装 Python 3），后台将自动重试；公开行情不受影响。']);
    t += 6_000; await reader.quote('oil', 'variational');
    assert.equal(logs.filter(line => line.includes('读取失败')).length, 2, '认证与资金费各记一次');
    missing = false; t += 6_000;
    const back = await reader.quote('oil', 'variational');
    assert.deepEqual([back.timestampBasis, back.fundingError, session.view().status, session.view().error], ['source', '', 'ready', '']);
    assert.equal(logs.filter(line => line.endsWith('已恢复')).length, 2);
  } finally { reader.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('读取器：认证读取途中 token 被换掉时丢弃旧结果重读，旧 token 的拒绝不会落到新 token 上', async () => {
  const venues = fakeAnthropicVenues({ now: () => T0 });
  const tokens = [fakeVariationalToken(T0 + DAY, 'old'), fakeVariationalToken(T0 + DAY, 'new')];
  let revision = 1;
  const reports: [number, string][] = [];
  const session = {
    current: () => ({ token: tokens[revision - 1]!, revision, status: 'ready' as const }),
    report: (rev: number, next: string) => { reports.push([rev, next]); },
  } as unknown as VariationalSession;
  // The old token is rejected, and while its answer is on the way the page saves the new one.
  const fetcher = async (url: string, init: RequestInit) => {
    const carried = new Headers(init.headers).get('cookie') ?? '';
    if (carried.includes(tokens[0]!)) { revision = 2; return new Response('{}', { status: 401, headers: { 'x-omni-auth': 'r' } }); }
    return venues.variationalFetch(url, init);
  };
  const store = createMonitorStore({ file: ':memory:', now: () => T0 });
  const reader = createExchangeReader({ gate: createBinanceGate(), quoteStore: store, now: () => T0, log: () => undefined, fetchImpl: venues.fetch, oilQuote: () => null, hynixQuote: () => null, variationalSession: session, variationalFetch: fetcher });
  try {
    const quote = await reader.quote('oil', 'variational');
    assert.equal(quote.timestampBasis, 'source', '用新 token 的认证价格');
    assert.deepEqual(reports, [[2, 'ready']]);
    assert.equal(store.readState('comparison.v1.oil.variational'), null);
  } finally { reader.stop(); store.close(); }
});

test('token 文件：保存前先经 /me 确认，写成 600；版本冲突 409、过期 400、3 秒内重复 429、/me 被拒或被拦截时原配置不变', async () => {
  const s = setup();
  try {
    const file = join(s.dir, VARIATIONAL_SESSION_FILE);
    assert.deepEqual(s.variational.view(), {
      available: true, configured: false, revision: 0, expiresAt: null, updatedAt: null, status: 'missing', error: '',
      autoRefresh: { configured: false, status: 'disabled', updatedAt: null, expiresAt: null, lastRefreshedAt: null, error: '' },
    });
    const code = (operation: Promise<unknown>) => operation.then(() => 'ok', (error: { status: number; code: string }) => `${error.status} ${error.code}`);
    const token = fakeVariationalToken(T0 + DAY);
    assert.equal(await code(s.variational.update({ token, revision: 0, extra: 1 })), '400 invalid_session');
    assert.equal(await code(s.variational.update({ token: `vr-token=${token}`, revision: 0 })), '400 invalid_session');
    assert.equal(await code(s.variational.update({ token: fakeVariationalToken(T0 + 20_000), revision: 0 })), '400 invalid_session');
    assert.equal(await code(s.variational.update({ token, revision: 3 })), '409 session_conflict');
    s.venues.variationalMode = 'reject';
    assert.equal(await code(s.variational.update({ token, revision: 0 })), '400 session_rejected');
    assert.equal(await code(s.variational.update({ token, revision: 0 })), '429 session_rate_limited');
    s.advance(3_000); s.venues.variationalMode = 'challenge';
    const blocked = await s.variational.update({ token, revision: 0 }).catch(error => error as Error & { status: number });
    assert.deepEqual([(blocked as { status: number }).status, (blocked as Error).message], [502, '服务器访问 Variational 被拦截，请稍后重试；这不代表 token 已过期。 原配置未修改。']);
    assert.throws(() => statSync(file), /ENOENT/);

    s.advance(3_000); s.venues.variationalMode = 'accept';
    const saved = await s.variational.update({ token: `  ${token}\n`, revision: 0 });
    assert.deepEqual([saved.configured, saved.revision, saved.status, saved.expiresAt, saved.updatedAt], [true, 1, 'ready', new Date(variationalTokenExpiry(token)).toISOString(), new Date(T0 + 6_000).toISOString()]);
    assert.ok(!JSON.stringify(saved).includes(token), '状态不带 token');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, revision: 1, token, updatedAt: new Date(T0 + 6_000).toISOString() });
    assert.equal(s.logs.at(-1), `行情监控：已更新 Var token（版本 1，声明到期 ${new Date(variationalTokenExpiry(token)).toISOString()}）`);
    // Restarted: the saved token is used again; once its expiry is near it is not.
    const again = createVariationalSession({ dir: s.dir, fetcher: s.venues.variationalFetch, now: s.now, log: () => undefined });
    assert.deepEqual([again.view().revision, again.current().token], [1, token]);
    s.advance(DAY - 6_000 - 25_000);
    assert.deepEqual([again.view().status, again.current().token], ['expired', null]);
  } finally { s.dispose(); }
});

test('token 文件：写入失败 503 原配置保留；文件权限不是 600 或内容坏了时忽略并说明，页面保存一次即覆盖', async () => {
  const dir = temp();
  try {
    const venues = fakeAnthropicVenues({ now: () => T0 });
    const missing = createVariationalSession({ dir: join(dir, 'gone'), fetcher: venues.variationalFetch, now: () => T0, log: () => undefined });
    await assert.rejects(missing.update({ token: fakeVariationalToken(T0 + DAY), revision: 0 }), (error: { status: number; code: string }) => error.status === 503 && error.code === 'session_unsaved');
    assert.equal(missing.view().configured, false);

    const file = join(dir, VARIATIONAL_SESSION_FILE), token = fakeVariationalToken(T0 + DAY);
    writeFileSync(file, JSON.stringify({ version: 1, revision: 4, token, updatedAt: new Date(T0).toISOString() }), { mode: 0o644 });
    chmodSync(file, 0o644);
    const logs: string[] = [];
    const loose = createVariationalSession({ dir, fetcher: venues.variationalFetch, now: () => T0, log: line => logs.push(line) });
    assert.deepEqual([loose.view().configured, loose.view().status, loose.view().error, loose.current().token], [false, 'missing', '保存的 Var token 文件权限不是 600，已忽略；请重新保存 token。', null]);
    assert.ok(logs.length === 1 && !logs[0]!.includes(token));
    const saved = await loose.update({ token, revision: 0 });
    assert.deepEqual([saved.revision, saved.error, statSync(file).mode & 0o777], [1, '', 0o600]);

    writeFileSync(file, '{not json', { mode: 0o600 });
    const broken = createVariationalSession({ dir, fetcher: venues.variationalFetch, now: () => T0, log: () => undefined });
    assert.equal(broken.view().error, '保存的 Var token 文件无法读取或内容无效，已忽略；请重新保存 token。');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A child process stand-in: records what reached stdin, answers as told. */
function fakeSpawn(behave: (child: EventEmitter & { stdout: PassThrough; stderr: PassThrough }, input: string) => void) {
  const calls: { command: string; args: string[]; input: string; env: NodeJS.ProcessEnv | undefined }[] = [];
  const spawnImpl = ((command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill() { this.killed = true; setImmediate(() => child.emit('close', null)); return true; } });
    const call = { command, args, input: '', env: options.env };
    calls.push(call);
    child.stdin.on('data', chunk => { call.input += String(chunk); });
    child.stdin.on('finish', () => behave(child, call.input));
    return child;
  }) as unknown as SpawnImpl;
  return { calls, spawnImpl };
}

test('传输：白名单外的地址、请求头与请求体不启动子进程；token 只经标准输入传入；退出码非 0、超时、中止与缺 Python 都给固定原因', async () => {
  const token = fakeVariationalToken(T0 + DAY);
  const answer = (body: unknown, status = 200) => JSON.stringify({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)).toString('base64') });
  const ok = fakeSpawn((child, input) => { child.stdout.end(answer({ echo: JSON.parse(input).url })); child.emit('close', 0); });
  const fetcher = createVariationalFetch({ spawnImpl: ok.spawnImpl, helper: '/helper.py' });
  const me = { method: 'GET', headers: { Accept: 'application/json', Cookie: `vr-token=${token}` }, redirect: 'error' as const };
  const response = await fetcher('https://omni.variational.io/api/me', me);
  assert.deepEqual(await response.json(), { echo: 'https://omni.variational.io/api/me' });
  assert.deepEqual([ok.calls[0]!.command, ok.calls[0]!.args], ['python3', ['-I', '-B', '/helper.py']]);
  assert.deepEqual(Object.keys(ok.calls[0]!.env ?? {}), process.env.PATH ? ['PATH'] : [], '子进程只拿到 PATH');
  assert.ok(ok.calls[0]!.input.includes(token) && !ok.calls[0]!.args.join(' ').includes(token), 'token 只在标准输入');
  const invalid = [
    ['https://omni.variational.io/api/portfolio', me],
    ['https://omni.variational.io/api/portfolio?compute_margin=false', me],
    ['https://omni.variational.io/api/portfolio?compute_margin=true&extra=1', me],
    ['https://omni.variational.io/api/portfolio?compute_margin=true', { ...me, method: 'POST', body: '{}' }],
    ['https://evil.example/api/me', me],
    ['https://omni.variational.io/api/me', { ...me, headers: { ...me.headers, 'X-Extra': '1' } }],
    ['https://omni.variational.io/api/me', { ...me, redirect: 'follow' as const }],
    ['https://omni.variational.io/api/me', { method: 'GET', headers: {} }],
    ['https://omni.variational.io/api/funding/v2?underlying=BZ&instrument_type=perpetual_rwa_future', me],
  ] as const;
  for (const [url, init] of invalid) await assert.rejects(fetcher(url, init as RequestInit), /不支持的 Variational 数据请求/, url);
  // 询价的请求体：只认三种合约写法（商品、股票、加密永续）与正的十进制数量，多一个字段、换一个取值都不发。
  const quoteUrl = 'https://omni.variational.io/api/quotes/indicative';
  const post = (instrument: unknown, qty: unknown) => fetcher(quoteUrl, { method: 'POST', headers: me.headers, body: JSON.stringify({ instrument, qty }), redirect: 'error' });
  const rwa = (underlying: string, kind: string) => ({ underlying, instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind });
  const perp = (underlying: string, interval: unknown = 3600) => ({ underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: interval });
  const refused: [unknown, unknown][] = [
    [rwa('CL', 'fx'), '1'], [rwa('SPX', 'index'), '1'], [rwa('btc', 'commodity'), '1'], [rwa('BTC/USD', 'equity'), '1'], [rwa('A'.repeat(17), 'equity'), '1'],
    [{ ...rwa('CL', 'commodity'), extra: 1 }, '1'], [{ ...rwa('CL', 'commodity'), settlement_asset: 'USDT' }, '1'], [{ ...rwa('CL', 'commodity'), instrument_type: 'spot' }, '1'],
    [perp('BTC', 28800), '1'], [perp('BTC', '3600'), '1'], [{ ...perp('BTC'), kind: 'equity' }, '1'], [{ ...rwa('AAPL', 'equity'), funding_interval_s: 3600 }, '1'],
    [rwa('CL', 'commodity'), '0'], [rwa('CL', 'commodity'), '0.0'], [rwa('CL', 'commodity'), '-1'], [rwa('CL', 'commodity'), '1e3'], [rwa('CL', 'commodity'), 1],
    [rwa('CL', 'commodity'), '1.123456789'], [rwa('CL', 'commodity'), '1234567890123'], [rwa('CL', 'commodity'), '01'], [rwa('CL', 'commodity'), ' 1'], [null, '1'],
  ];
  for (const [instrument, qty] of refused) await assert.rejects(post(instrument, qty), /不支持的 Variational 数据请求/, JSON.stringify([instrument, qty]));
  assert.equal(ok.calls.length, 1, '无效请求不启动子进程');
  const accepted: [Record<string, unknown>, string][] = [[rwa('CL', 'commodity'), '1'], [rwa('AAPL', 'equity'), '5.25'], [rwa('QQQ', 'etf'), '2.5'], [perp('BTC'), '0.01538'], [perp('1000PEPE'), '8100000']];
  for (const [index, [instrument, qty]] of accepted.entries()) {
    await post(instrument, qty);
    const sent = JSON.parse(ok.calls[index + 1]!.input);
    assert.deepEqual([sent.url, sent.method, sent.body], [quoteUrl, 'POST', { instrument, qty }]);
  }
  const portfolioUrl = 'https://omni.variational.io/api/portfolio?compute_margin=true';
  const portfolioRes = await fetcher(portfolioUrl, me);
  assert.deepEqual(await portfolioRes.json(), { echo: portfolioUrl });

  const exit = createVariationalFetch({ spawnImpl: fakeSpawn(child => { child.stderr.end(`Traceback ${token}`); child.emit('close', 2); }).spawnImpl });
  await assert.rejects(exit('https://omni.variational.io/api/me', me), (error: Error) => error.message === 'Variational 标准行情传输暂不可用，请稍后重试。');
  const silent = fakeSpawn(() => undefined);
  await assert.rejects(createVariationalFetch({ spawnImpl: silent.spawnImpl, timeoutMs: 20 })('https://omni.variational.io/api/me', me), /超时/);
  const aborted = new AbortController();
  const pending = createVariationalFetch({ spawnImpl: fakeSpawn(() => undefined).spawnImpl })('https://omni.variational.io/api/me', { ...me, signal: aborted.signal });
  aborted.abort();
  await assert.rejects(pending, /已取消/);
  const noPython = (() => { const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true }); setImmediate(() => child.emit('error', Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }))); return child; }) as unknown as SpawnImpl;
  await assert.rejects(createVariationalFetch({ spawnImpl: noPython })('https://omni.variational.io/api/me', me), /需要 Python 3/);
});

const testPython = process.platform === 'win32' ? 'python' : 'python3';
test('Variational 委托分页的大偏移在 JS、传输和 Python 三层都只接受安全十进制整数', {
  skip: spawnSync(testPython, ['--version']).status !== 0 && '本机没有 Python 3',
}, async () => {
  const cases = [['100000', true], ['999999999999999', true], ['1000000000000000', false], ['-1', false], ['1e6', false], ['01', false]] as const;
  const origin = 'https://omni.variational.io/api';
  const spawn = fakeSpawn(child => { child.stdout.end(JSON.stringify({ status: 200, headers: {}, body: '' })); child.emit('close', 0); });
  const fetcher = createVariationalFetch({ spawnImpl: spawn.spawnImpl });
  const headers = { Accept: 'application/json', Cookie: `vr-token=${fakeVariationalToken(T0 + DAY)}` };
  const urls: string[] = [];
  for (const [offset, allowed] of cases) {
    const path = `/orders/v2?underlying=BTC&order_by=created_at&order=asc&limit=50&offset=${offset}`;
    assert.equal(isVariationalPath(path), allowed);
    urls.push(origin + path);
    const response = fetcher(origin + path, { method: 'GET', headers, redirect: 'error' });
    if (allowed) assert.equal((await response).status, 200);
    else await assert.rejects(response, /不支持的 Variational 数据请求/);
  }
  const script = `
import json, runpy, sys
check = runpy.run_path(sys.argv[1], run_name="helper")["resolve_allowed_url"]
valid = []
for url in json.load(sys.stdin):
    try:
        valid.append(check(url) == ("GET", False))
    except ValueError:
        valid.append(False)
print(json.dumps(valid))
`;
  const run = spawnSync(testPython, ['-I', '-B', '-c', script, VARIATIONAL_HELPER], { input: JSON.stringify(urls), encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), cases.map(([, allowed]) => allowed));
});

test('传输脚本：真实子进程把直接和 urllib 包装的套接字超时映射为专用退出码，普通故障仍保留原分类', {
  skip: spawnSync(testPython, ['--version']).status !== 0 && '本机没有 Python 3',
}, async () => {
  // The shipped helper validates stdin and sets its own exit status; an idle local socket pair produces the actual timeout.
  const fixture = `
import runpy, socket, sys, urllib.error, urllib.request
mode = sys.argv[2]
def opened(self, request, timeout):
    if mode == "refused":
        raise urllib.error.URLError(ConnectionRefusedError("private upstream detail"))
    left, right = socket.socketpair()
    with left, right:
        left.settimeout(0.01)
        try:
            left.recv(1)
        except socket.timeout as error:
            if mode == "wrapped":
                raise urllib.error.URLError(error) from None
            raise
urllib.request.OpenerDirector.open = opened
runpy.run_path(sys.argv[1], run_name="__main__")
`;
  for (const [mode, expectedExit, name, expectedCode] of [['direct', 3, 'TimeoutError', 'VARIATIONAL_TIMEOUT'], ['wrapped', 3, 'TimeoutError', 'VARIATIONAL_TIMEOUT'], ['refused', 2, 'Error', 'VARIATIONAL_TRANSPORT_FAILURE']] as const) {
    const output: Buffer[] = [];
    let exit: number | null = null;
    const fetcher = createVariationalFetch({ spawnImpl: (_command, args, options) => {
      const child = spawn(testPython, [...args.slice(0, -1), '-c', fixture, args.at(-1)!, mode], { ...options, stdio: 'pipe' });
      child.stdout.on('data', chunk => output.push(chunk)); child.stderr.on('data', chunk => output.push(chunk));
      child.once('exit', code => { exit = code; });
      return child;
    } });
    const publicUrl = 'https://omni.variational.io/api/funding/v2?underlying=BZ&instrument_type=perpetual_rwa_future';
    await assert.rejects(fetcher(publicUrl, {}), (error: Error & { code?: string }) => {
      assert.equal(error.name, name); assert.equal(error.code, expectedCode); assert.ok(!error.message.includes('private upstream detail')); return true;
    });
    assert.deepEqual([exit, Buffer.concat(output).length], [expectedExit, 0], mode);
  }
});

test('传输脚本：真实 python3 收到白名单外或格式不对的输入时只以退出码 2 结束，不打印输入', { skip: spawnSync('python3', ['--version']).status !== 0 && '本机没有 python3' }, () => {
  const token = fakeVariationalToken(T0 + DAY);
  for (const input of ['not json', JSON.stringify({ url: 'https://evil.example/api/me', method: 'GET', headers: { Cookie: `vr-token=${token}` }, body: null }), JSON.stringify({ url: 'https://omni.variational.io/api/me', method: 'GET', headers: { Cookie: `vr-token=${token}` }, body: null, extra: 1 })]) {
    const run = spawnSync('python3', ['-I', '-B', VARIATIONAL_HELPER], { input, encoding: 'utf8', timeout: 10_000 });
    assert.deepEqual([run.status, run.stdout, run.stderr], [2, '', ''], input.slice(0, 40));
  }
});

test('传输脚本：真实 Python 对询价请求体的判断与 TS 一侧一致，接受的三种合约写法逐字段重建', { skip: spawnSync(testPython, ['--version']).status !== 0 && '本机没有 Python 3' }, async () => {
  const token = fakeVariationalToken(T0 + DAY);
  // 先让 TS 一侧生成它会交给脚本的输入，再改动其中的请求体交给脚本自己的检查函数。
  const captured = fakeSpawn(child => { child.stdout.end(JSON.stringify({ status: 200, headers: {}, body: '' })); child.emit('close', 0); });
  await createVariationalFetch({ spawnImpl: captured.spawnImpl })('https://omni.variational.io/api/quotes/indicative', { method: 'POST', redirect: 'error',
    headers: { Accept: 'application/json', Cookie: `vr-token=${token}` }, body: JSON.stringify({ instrument: { underlying: 'CL', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' }, qty: '1' }) });
  const base = JSON.parse(captured.calls[0]!.input);
  const rwa = (underlying: string, kind: string) => ({ underlying, instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind });
  const perp = (underlying: string, interval: unknown = 3600) => ({ underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: interval });
  const cases: { body: unknown; ok: boolean }[] = [
    { body: { instrument: rwa('CL', 'commodity'), qty: '1' }, ok: true }, { body: { instrument: rwa('AAPL', 'equity'), qty: '5.25' }, ok: true },
    { body: { instrument: rwa('QQQ', 'etf'), qty: '2.5' }, ok: true },
    { body: { instrument: perp('BTC'), qty: '0.01538' }, ok: true }, { body: { instrument: perp('1000PEPE'), qty: '8100000' }, ok: true },
    ...[
      { instrument: rwa('CL', 'fx'), qty: '1' }, { instrument: rwa('SPX', 'index'), qty: '1' }, { instrument: rwa('btc', 'commodity'), qty: '1' }, { instrument: rwa('BTC/USD', 'equity'), qty: '1' },
      { instrument: { ...rwa('CL', 'commodity'), extra: 1 }, qty: '1' }, { instrument: { ...rwa('CL', 'commodity'), settlement_asset: 'USDT' }, qty: '1' },
      { instrument: perp('BTC', 28800), qty: '1' }, { instrument: perp('BTC', '3600'), qty: '1' }, { instrument: perp('BTC', true), qty: '1' }, { instrument: perp('BTC', 3600.5), qty: '1' },
      { instrument: { ...perp('BTC'), kind: 'equity' }, qty: '1' }, { instrument: rwa('CL', 'commodity'), qty: '0' }, { instrument: rwa('CL', 'commodity'), qty: '0.0' },
      { instrument: rwa('CL', 'commodity'), qty: '-1' }, { instrument: rwa('CL', 'commodity'), qty: '1e3' }, { instrument: rwa('CL', 'commodity'), qty: 1 },
      { instrument: rwa('CL', 'commodity'), qty: '1.123456789' }, { instrument: rwa('CL', 'commodity'), qty: '1234567890123' }, { instrument: rwa('CL', 'commodity'), qty: '1\n' },
      { instrument: rwa('CL', 'commodity'), qty: '1', extra: 1 }, { instrument: null, qty: '1' },
    ].map(body => ({ body, ok: false })),
  ];
  const script = `
import json, runpy, sys
check = runpy.run_path(sys.argv[1], run_name="helper")["request_definition"]
out = []
for value in json.load(sys.stdin):
    try:
        out.append(json.loads(check(value).data))
    except ValueError:
        out.append(None)
print(json.dumps(out))
`;
  const run = spawnSync(testPython, ['-I', '-B', '-c', script, VARIATIONAL_HELPER], { input: JSON.stringify(cases.map(item => ({ ...base, body: item.body }))), encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), cases.map(item => item.ok ? item.body : null));
});

test('传输脚本：真实 Python 对 /api/portfolio?compute_margin=true 的白名单限制与 TS 一致', { skip: spawnSync(testPython, ['--version']).status !== 0 && '本机没有 Python 3' }, async () => {
  const token = fakeVariationalToken(T0 + DAY);
  const captured = fakeSpawn(child => { child.stdout.end(JSON.stringify({ status: 200, headers: {}, body: '' })); child.emit('close', 0); });
  await createVariationalFetch({ spawnImpl: captured.spawnImpl })('https://omni.variational.io/api/portfolio?compute_margin=true', {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json', Cookie: `vr-token=${token}` },
  });
  const base = JSON.parse(captured.calls[0]!.input);
  const cases = [
    { url: 'https://omni.variational.io/api/portfolio?compute_margin=true', method: 'GET', ok: true },
    { url: 'https://omni.variational.io/api/portfolio', method: 'GET', ok: false },
    { url: 'https://omni.variational.io/api/portfolio?compute_margin=false', method: 'GET', ok: false },
    { url: 'https://omni.variational.io/api/portfolio?compute_margin=true&extra=1', method: 'GET', ok: false },
    { url: 'https://omni.variational.io/api/portfolio?compute_margin=true', method: 'POST', ok: false },
  ];
  const script = `
import json, runpy, sys
check = runpy.run_path(sys.argv[1], run_name="helper")["request_definition"]
out = []
for item in json.load(sys.stdin):
    try:
        req = check(item)
        out.append([req.get_method(), req.full_url])
    except ValueError:
        out.append(None)
print(json.dumps(out))
`;
  const run = spawnSync(testPython, ['-I', '-B', '-c', script, VARIATIONAL_HELPER], {
    input: JSON.stringify(cases.map(item => ({
      ...base,
      url: item.url,
      method: item.method,
      body: item.method === 'POST' ? {} : null,
    }))),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), cases.map(item => item.ok ? ['GET', item.url] : null));
});

test('接口：状态与保存在登录之后，保存须带页面请求标记；状态不带 token；原油关闭时 423；只有海力士时 404；Var 没有结算历史', async () => {
  const dir = temp();
  const t = T0;
  const venues = fakeAnthropicVenues({ now: () => t });
  const config = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { oil: {}, hynix: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket, variationalFetch: venues.variationalFetch, now: () => t, log: () => undefined });
  const h = createHarness();
  const views = { monitor: monitorViews(runtime) };
  const server = createExecutorServer({ executor: h.ex, accessToken: 'monitor-token-0011', views });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = ((await fetch(`${url}/login?token=monitor-token-0011`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const call = async (path: string, body?: unknown, headers: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) => {
      const response = await fetch(url + path, body === undefined ? { headers: { cookie } } : { method: 'POST', headers: { cookie, ...headers }, body: JSON.stringify(body) });
      return { status: response.status, text: await response.text() };
    };
    const path = '/api/monitor/oil/exchanges/variational/session', token = fakeVariationalToken(T0 + DAY);
    assert.equal((await fetch(url + path)).status, 401);
    assert.equal((await fetch(url + path, { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await call(path, { token, revision: 0 }, { 'content-type': 'application/json' })).status, 403);
    assert.deepEqual(JSON.parse((await call(path)).text).status, 'missing');
    const saved = await call(path, { token, revision: 0 });
    assert.equal(saved.status, 200);
    assert.ok(!saved.text.includes(token) && !(await call(path)).text.includes(token), '应答不带 token');
    assert.equal(JSON.parse((await call(path, { token, revision: 0 })).text).code, 'session_conflict');
    const row = await call('/api/monitor/oil/exchanges/variational');
    assert.equal(row.status, 200);
    assert.equal(validateExchangeQuote(JSON.parse(row.text), 'variational', 'oil').timestampBasis, 'source');
    assert.equal((await call('/api/monitor/oil/exchanges/variational/funding-history')).status, 404);
    assert.equal((await call('/api/monitor/hynix/exchanges/variational')).status, 404);
    await call('/api/monitor/oil/control', { enabled: false, revision: 0 });
    assert.deepEqual([(await call(path)).status, (await call(path, { token, revision: 1 })).status, (await call('/api/monitor/oil/exchanges/variational')).status], [423, 423, 423]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose(); stopMonitor(runtime); runtime.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const hynixOnly = temp();
  const other = openMonitor(parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { hynix: {} } }).monitor!, hynixOnly, { fetchImpl: venues.fetch, log: () => undefined });
  const server2 = createExecutorServer({ executor: createHarness().ex, accessToken: 'monitor-token-0012', views: { monitor: monitorViews(other) } });
  try {
    assert.equal(other.variational, null);
    await new Promise<void>(resolve => server2.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
    const cookie = ((await fetch(`${url}/login?token=monitor-token-0012`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.equal((await fetch(`${url}/api/monitor/oil/exchanges/variational/session`, { headers: { cookie } })).status, 404);
  } finally {
    await new Promise(resolve => server2.close(resolve));
    stopMonitor(other); other.store.close();
    rmSync(hynixOnly, { recursive: true, force: true });
  }

});

test('页面：Var token 表单只认完整的状态应答；到期时间已过的“已配置”显示为已过期；409 要求先刷新，无应答时结果未知', async () => {
  const {
    parseSessionView, parseRefreshReply, buildSessionSaveBody, shownStatus, saveFailure, NATIVE_VAR_SESSION_ENDPOINTS,
  } = await import('../web/src/monitor/monitor-variational.ts');
  const { ApiError } = await import('../web/src/api.ts');
  const disabledAuto = { configured: false, status: 'disabled', updatedAt: null, expiresAt: null, lastRefreshedAt: null, error: '' };
  const legacyView = { available: true, configured: true, revision: 2, expiresAt: new Date(T0 + 60_000).toISOString(), updatedAt: new Date(T0).toISOString(), status: 'ready', error: '' };
  assert.deepEqual(parseSessionView(legacyView), { ...legacyView, autoRefresh: disabledAuto });
  const withAuto = {
    ...legacyView,
    addressMasked: '0x440d…0001',
    canRemove: true,
    autoRefresh: { configured: true, status: 'ready', updatedAt: new Date(T0).toISOString(), expiresAt: new Date(T0 + 7 * DAY).toISOString(), lastRefreshedAt: new Date(T0 + 10_000).toISOString(), error: '' },
  };
  assert.deepEqual(parseSessionView(withAuto), withAuto);
  assert.deepEqual(NATIVE_VAR_SESSION_ENDPOINTS, {
    session: '/api/native-spread/var-session',
    refresh: '/api/native-spread/var-session/refresh',
    remove: '/api/native-spread/var-session/remove',
  });
  assert.deepEqual(parseRefreshReply({ ...withAuto, rotated: true }), { view: withAuto, rotated: true });
  assert.throws(() => parseRefreshReply(withAuto), /续期返回格式不正确/);
  assert.deepEqual(buildSessionSaveBody(' tok ', '  ', 3), { token: 'tok', revision: 3 });
  assert.deepEqual(buildSessionSaveBody(' tok ', ' ll_tok ', 3), { token: 'tok', llToken: 'll_tok', revision: 3 });
  for (const bad of [null, [], { ...legacyView, status: 'ok' }, { ...legacyView, revision: -1 }, { ...legacyView, expiresAt: 'soon' }, { ...legacyView, error: undefined }, { ...legacyView, autoRefresh: { ...disabledAuto, status: 'ok' } }]) {
    assert.throws(() => parseSessionView(bad), /配置返回格式不正确/);
  }
  const extraIgnored = parseSessionView({ ...legacyView, addressMasked: 123, canRemove: 'yes' });
  assert.equal(extraIgnored.addressMasked, undefined);
  assert.equal(extraIgnored.canRemove, undefined);
  const parsed = parseSessionView(legacyView);
  assert.deepEqual([shownStatus(parsed, T0), shownStatus(parsed, T0 + 60_000), shownStatus({ ...parsed, status: 'rejected' }, T0 + 60_000)], ['ready', 'expired', 'rejected']);
  assert.deepEqual(saveFailure(new ApiError('x', 409, 'session_conflict')), { message: '配置已被其他页面更新，请先刷新配置，再确认后保存。', reload: true });
  assert.deepEqual(saveFailure(new ApiError('账户存在任务', 409, 'account_busy')), { message: '账户存在任务', reload: false });
  assert.deepEqual(saveFailure(new ApiError('Variational 未通过会话认证，请更新 token。 原配置未修改。', 400, 'session_rejected')), { message: 'Variational 未通过会话认证，请更新 token。 原配置未修改。', reload: false });
  assert.deepEqual(saveFailure(new ApiError('请求失败（HTTP 502）', 502)), { message: '保存结果未确认，请刷新配置后再重试。', reload: true });
  assert.deepEqual(saveFailure(new DOMException('请求超时', 'TimeoutError')), { message: '保存结果未确认，请刷新配置后再重试。', reload: true });
});

test('续期协议：vr-ll-token 校验、地址提取、Cookie 组装与 Set-Cookie 解析', async () => {
  const addr = '0x440d2cff632c3211000000000000000000000001';
  const ll = 'feguKj1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ==';
  assert.equal(validateVariationalLlToken(ll), ll);
  for (const bad of ['', 'short', `vr-ll-token=${ll}`, `${ll} extra`, `${ll}\n`, 'a'.repeat(4097)]) {
    assert.throws(() => validateVariationalLlToken(bad), /vr-ll-token/, String(bad).slice(0, 30));
  }
  const tok = fakeVariationalToken(T0 + 3_600_000, 'addr', addr);
  assert.equal(extractVariationalAddress({ address: 'bad' }, tok), addr);
  assert.equal(extractVariationalAddress({ address: addr }, fakeVariationalToken(T0 + 3_600_000, 'noaddr')), addr);
  const cookie = buildVariationalRefreshCookie({ token: tok, llToken: ll, address: addr });
  assert.equal(cookie, `vr-token=${tok}; vr-ll-token=${ll}; vr-ll-token-${addr.toLowerCase()}=${ll}; vr-connected-address=${addr}`);

  const newerTok = fakeVariationalToken(T0 + 7_200_000, 'newer', addr);
  const headers = new Headers();
  headers.append('set-cookie', `vr-token=${newerTok}; Path=/; HttpOnly`);
  headers.append('set-cookie', `vr-ll-token=nextLlTokenValue_1234567890; Max-Age=604800; Path=/; HttpOnly`);
  headers.append('set-cookie', `vr-ll-token-${addr.toLowerCase()}=ignored_when_primary_set; Max-Age=0; Path=/`);
  const parsed = parseVariationalSetCookies(headers, T0);
  assert.deepEqual(parsed, { token: newerTok, llToken: 'nextLlTokenValue_1234567890', llExpiresAt: new Date(T0 + 604_800_000).toISOString() });

  // Past Expires (even non-epoch 1970-01-01 00:00:01) must be skipped; valid Expires & address-only cookie accepted.
  const pastAndAddr = new Headers();
  pastAndAddr.append('set-cookie', 'vr-ll-token=revokedPastCookieValue_123456; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Path=/');
  assert.deepEqual(parseVariationalSetCookies(pastAndAddr, T0), { token: null, llToken: null, llExpiresAt: null });
  const addrOnly = new Headers();
  const futureExpiry = new Date(T0 + 86_400_000).toUTCString();
  addrOnly.append('set-cookie', `vr-ll-token-${addr.toLowerCase()}=addrOnlyLlValue_1234567890; Expires=${futureExpiry}; Path=/`);
  assert.deepEqual(parseVariationalSetCookies(addrOnly, T0), {
    token: null, llToken: 'addrOnlyLlValue_1234567890', llExpiresAt: new Date(Date.parse(futureExpiry)).toISOString(),
  });

  // refreshVariationalToken classifies challenge vs 401 vs missing token.
  const callRefresh = (fetcher: (u: string, i: RequestInit) => Promise<Response>) => refreshVariationalToken({ token: tok, llToken: ll, address: addr }, { fetcher, now: () => T0 });
  await assert.rejects(callRefresh(async () => new Response('<html></html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } })), (e: { blocked?: boolean; rejected?: boolean }) => e.blocked === true && e.rejected === false);
  await assert.rejects(callRefresh(async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } })), (e: { blocked?: boolean; rejected?: boolean }) => e.rejected === true && e.blocked === false);
  await assert.rejects(callRefresh(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })), /未返回有效的新 token/);
});

test('续期传输：TS 与真实 Python 白名单对 /api/auth/refresh 完全对等且只回传允许的 Set-Cookie', {
  skip: spawnSync(testPython, ['--version']).status !== 0 && '本机没有 Python 3',
}, async () => {
  const addr = '0x440d2cff632c3211000000000000000000000001';
  const tok = fakeVariationalToken(T0 + 3_600_000, 'tr', addr);
  const ll = 'feguKj1234567890abcdefghijklmnopqrstuvwxyz123456';
  const refreshUrl = 'https://omni.variational.io/api/auth/refresh';
  const goodCookie = buildVariationalRefreshCookie({ token: tok, llToken: ll, address: addr });
  const captured = fakeSpawn(child => {
    child.stdout.end(JSON.stringify({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ token: tok })).toString('base64'),
      set_cookies: [`vr-token=${tok}; Path=/; HttpOnly`, `vr-ll-token=${ll}; Max-Age=604800; Path=/`],
    }));
    child.emit('close', 0);
  });
  const fetcher = createVariationalFetch({ spawnImpl: captured.spawnImpl, helper: VARIATIONAL_HELPER });
  const res = await fetcher(refreshUrl, {
    method: 'POST',
    redirect: 'error',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', 'Vr-Connected-Address': addr, Cookie: goodCookie },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.getSetCookie().length, 2);
  const sentPayload = JSON.parse(captured.calls[0]!.input);
  assert.equal(sentPayload.headers.Origin, 'https://omni.variational.io');
  assert.equal(sentPayload.headers['Vr-Connected-Address'], addr);
  assert.equal(sentPayload.body, null);

  // Non-refresh path must reject Origin, Vr-Connected-Address, and set_cookies.
  const meFetcher = createVariationalFetch({ spawnImpl: fakeSpawn(child => {
    child.stdout.end(JSON.stringify({ status: 200, headers: { 'content-type': 'application/json' }, body: '', set_cookies: ['vr-token=abc'] }));
    child.emit('close', 0);
  }).spawnImpl });
  await assert.rejects(meFetcher('https://omni.variational.io/api/me', { method: 'GET', headers: { Cookie: `vr-token=${tok}` } }), /传输暂不可用/);
  await assert.rejects(fetcher('https://omni.variational.io/api/me', { method: 'GET', headers: { Origin: 'https://omni.variational.io', Cookie: `vr-token=${tok}` } }), /不支持的 Variational 数据请求/);

  // Parity check against Python request_definition.
  const otherAddr = '0x1111111111111111111111111111111111111111';
  const cases: { init: RequestInit; ok: boolean }[] = [
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', 'Vr-Connected-Address': addr, Cookie: goodCookie } }, ok: true },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', Cookie: `vr-ll-token=${ll}` } }, ok: true },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', Cookie: `vr-token=${tok}` } }, ok: false },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', Cookie: `vr-ll-token=${ll}; vr-ll-token=${ll}` } }, ok: false },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', Cookie: `vr-ll-token=${ll}; evil=1` } }, ok: false },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', 'Vr-Connected-Address': addr, Cookie: `vr-ll-token=${ll}; vr-connected-address=${otherAddr}` } }, ok: false },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', 'Vr-Connected-Address': addr, Cookie: `vr-ll-token=${ll}; vr-ll-token-${otherAddr}=${ll}` } }, ok: false },
    { init: { method: 'POST', redirect: 'error', headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: 'https://omni.variational.io', Cookie: `vr-ll-token=${ll}` }, body: '{}' }, ok: false },
  ];
  const pyPayloads: unknown[] = [];
  for (const item of cases) {
    const hdrs = new Headers(item.init.headers);
    if (item.ok) await fetcher(refreshUrl, item.init);
    else await assert.rejects(fetcher(refreshUrl, item.init), /不支持的 Variational 数据请求/);
    pyPayloads.push({
      url: refreshUrl,
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36',
        'Cache-Control': 'no-cache',
        Referer: 'https://omni.variational.io/',
        'Content-Type': 'application/json',
        Origin: 'https://omni.variational.io',
        ...(hdrs.has('vr-connected-address') ? { 'Vr-Connected-Address': hdrs.get('vr-connected-address') } : {}),
        ...(hdrs.has('cookie') ? { Cookie: hdrs.get('cookie') } : {}),
      },
      body: item.init.body ?? null,
    });
  }
  const pyScript = `
import json, runpy, sys
check = runpy.run_path(sys.argv[1], run_name="helper")["request_definition"]
out = []
for v in json.load(sys.stdin):
    try:
        req = check(v)
        out.append(req.data == b"")
    except ValueError:
        out.append(False)
print(json.dumps(out))
`;
  const pyRun = spawnSync(testPython, ['-I', '-B', '-c', pyScript, VARIATIONAL_HELPER], { input: JSON.stringify(pyPayloads), encoding: 'utf8', timeout: 10_000 });
  assert.equal(pyRun.status, 0, pyRun.stderr);
  assert.deepEqual(JSON.parse(pyRun.stdout), cases.map(c => c.ok));
});

test('自动续期：保存与清空 vr-ll-token、定时续期换发并保留 600、窗口外相同 token 等待、过期回退、被拦截退避、失效停试与并发写覆盖保护', async () => {
  let t = T0;
  const now = () => t, logs: string[] = [];
  const addr = '0x440d2cff632c3211000000000000000000000001';
  const ll1 = 'feguKj1234567890abcdefghijklmnopqrstuvwxyz111111';
  const ll2 = 'feguKj1234567890abcdefghijklmnopqrstuvwxyz222222';
  const venues = fakeAnthropicVenues({ now });
  venues.variationalAddress = addr;
  venues.variationalRotateLlToken = null;
  const dir = temp();
  const refreshTimes: number[] = [];
  const session = createVariationalSession({
    dir,
    fetcher: (u, i) => {
      if (u.endsWith('/api/auth/refresh')) refreshTimes.push(t);
      return venues.variationalFetch(u, i);
    },
    now,
    log: line => logs.push(line),
    timing: { leadMs: 120_000, windowMs: 28_000, sameRetryMs: 5_000, blockedMs: 300_000, backoffMs: [30_000, 60_000], rejectedCooldownMs: 15_000, pollMs: 15_000 },
  });
  try {
    const initial = fakeVariationalToken(t + 180_000, 'init', addr);
    const saved = await session.update({ token: initial, llToken: ll1, revision: 0 });
    assert.deepEqual([saved.revision, saved.autoRefresh.configured, saved.autoRefresh.status], [1, true, 'ready']);
    const file = join(dir, VARIATIONAL_SESSION_FILE);
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([disk.llToken, disk.address], [ll1, addr]);
    // DEX push must carry only token, never llToken (POSIX 0600 enforced on non-Windows).
    const dexPush = readTokenPush(dir, 1);
    if (process.platform !== 'win32') assert.equal(dexPush.token, initial);
    assert.equal(Object.hasOwn(dexPush, 'llToken'), false);

    // Start loop; advance into lead window while server rotates vr-ll-token alongside same vr-token (120s..28s: no tight spin),
    // then keep returning same vr-token + new vr-ll-token inside 28s window (no false expiry), then rotate vr-token.
    let stopped = false;
    const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    const ctx = { stopped: () => stopped, pause: async (ms: number) => { t += ms; await new Promise<void>(r => setImmediate(r)); } };
    venues.variationalRefreshMode = 'same';
    venues.variationalRotateLlToken = ll2;
    const loopDone = session.loop(ctx);
    const waitFor = async (cond: () => boolean, label: string) => {
      const deadline = Date.now() + 3_000;
      while (!cond() && Date.now() < deadline) await new Promise<void>(r => setImmediate(r));
      assert.ok(cond(), label);
    };
    await waitFor(() => venues.variationalRefreshCalls.length >= 1, '进入提前窗口先试探');
    const firstCalls = venues.variationalRefreshCalls.length;
    await waitFor(() => session.view().revision >= 2, '同 vr-token 下轮换 vr-ll-token 也同步落盘');
    await waitFor(() => t >= T0 + 145_000, '窗口外不重复重问直到临近 28 秒窗');
    assert.equal(venues.variationalRefreshCalls.length, firstCalls, '仅轮换 vr-ll-token 后仍等待进 28 秒窗，不紧循环');
    // Inside the 28s window (remaining < 30s margin), rotate vr-ll-token again while vr-token stays same -> must NOT fail expiry check.
    const ll3 = 'feguKj1234567890abcdefghijklmnopqrstuvwxyz333333';
    venues.variationalRotateLlToken = ll3;
    await waitFor(() => venues.variationalRefreshCalls.length >= firstCalls + 2, '进入 28 秒窗内按 5 秒重试且不误报不可用');
    assert.deepEqual([session.view().autoRefresh.status, session.view().revision], ['ready', 3]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).llToken, ll3);
    venues.variationalRefreshMode = 'rotate';
    venues.variationalRotateLlToken = ll2;
    await waitFor(() => session.view().revision >= 4, '自动续期换发成功');
    // report(revision, 'rejected') wakes loop immediately even far from expiry.
    const revBeforeReject = session.view().revision;
    session.report(revBeforeReject, 'rejected');
    await waitFor(() => session.view().revision >= revBeforeReject + 1, '被拒反馈立刻唤醒自动续期');
    // Metadata-only refresh under rejected observation keeps observation='rejected' and obeys rejectedCooldownMs.
    venues.variationalRefreshMode = 'same';
    venues.variationalRotateLlToken = ll1;
    const rejectedMetaBefore = session.view().revision;
    const rejectedCallIndex = refreshTimes.length;
    session.report(rejectedMetaBefore, 'rejected');
    await waitFor(() => session.view().revision >= rejectedMetaBefore + 1, 'rejected 下仅轮换 vr-ll-token 正常落盘');
    assert.deepEqual([session.view().status, session.current().token], ['rejected', null], '同 vr-token 仅换发 llToken 不清除 rejected 状态');
    venues.variationalRefreshMode = 'rotate';
    venues.variationalRotateLlToken = ll2;
    await waitFor(() => session.view().status === 'ready', '冷却过后换发新 vr-token 并恢复 ready');
    assert.ok(refreshTimes.length >= rejectedCallIndex + 2);
    assert.ok(refreshTimes[rejectedCallIndex + 1]! - refreshTimes[rejectedCallIndex]! >= 15_000, 'rejected + !rotatedToken 按 rejectedCooldownMs 等待，不紧循环');
    stopped = true;
    await loopDone;

    // Startup with an already-expired vr-token + valid llToken recovers automatically on the first loop tick.
    const expiredDir = temp();
    try {
      let et = T0;
      const expiredVenues = fakeAnthropicVenues({ now: () => et });
      expiredVenues.variationalAddress = addr;
      const expiredTok = fakeVariationalToken(et - 60_000, 'expired_start', addr);
      await writeVariationalSessionFile(join(expiredDir, VARIATIONAL_SESSION_FILE), {
        version: 1, revision: 1, token: expiredTok, updatedAt: new Date(et - 3_600_000).toISOString(), llToken: ll1, address: addr,
      });
      const expiredSession = createVariationalSession({ dir: expiredDir, fetcher: expiredVenues.variationalFetch, now: () => et, log: () => undefined });
      if (process.platform !== 'win32') assert.equal(expiredSession.view().status, 'expired');
      // On Windows statSync mode check ignores 0o666 disk files at boot; simulate in-memory expired token via reject-with-token recovery too.
      let estop = false;
      const eLoop = expiredSession.loop({ stopped: () => estop, pause: async (ms: number) => { et += ms; await new Promise<void>(r => setImmediate(r)); } });
      if (process.platform !== 'win32') {
        const d = Date.now() + 2_000;
        while (expiredSession.view().status !== 'ready' && Date.now() < d) await new Promise<void>(r => setImmediate(r));
        assert.equal(expiredSession.view().status, 'ready');
      }
      estop = true;
      expiredSession.stop();
      await eLoop;
    } finally {
      rmSync(expiredDir, { recursive: true, force: true });
    }

    const afterAuto = session.view();
    assert.equal(afterAuto.status, 'ready');
    assert.ok(afterAuto.autoRefresh.lastRefreshedAt !== null);
    assert.ok(afterAuto.autoRefresh.expiresAt !== null);
    const diskAfter = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(diskAfter.llToken, ll2, 'Set-Cookie 轮换的 vr-ll-token 落盘');
    assert.ok(!JSON.stringify(afterAuto).includes(ll2) && !logs.some(line => line.includes(ll1) || line.includes(ll2)), '视图与日志不带密钥');

    // Saving without llToken clears auto-refresh.
    t += 4_000;
    const noLl = fakeVariationalToken(t + 3_600_000, 'noll', addr);
    const disabled = await session.update({ token: noLl, revision: afterAuto.revision });
    assert.deepEqual([disabled.autoRefresh.configured, disabled.autoRefresh.status], [false, 'disabled']);
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')), 'llToken'), false);

    // Challenge does not reject llToken (and expiring past llExpiresAt overrides unavailable to rejected); reject marks llToken rejected.
    t += 4_000;
    const shortTok = fakeVariationalToken(t + 3_600_000, 'short', addr);
    venues.variationalRotateLlToken = ll2;
    venues.variationalRotateLlMaxAge = 30_000;
    const s2 = await session.update({ token: shortTok, llToken: ll1, revision: disabled.revision });
    venues.variationalRefreshMode = 'same';
    const llWithExpiry = await session.refreshNow({ revision: s2.revision });
    assert.ok(llWithExpiry.autoRefresh.expiresAt !== null);
    t += 4_000;
    venues.variationalRefreshMode = 'challenge';
    await assert.rejects(session.refreshNow({ revision: llWithExpiry.revision }), (e: { status: number; code: string; message: string }) => e.status === 502 && e.code === 'refresh_unavailable' && /被拦截/.test(e.message));
    assert.deepEqual([session.view().autoRefresh.status, session.view().autoRefresh.configured], ['unavailable', true]);
    t += 40_000;
    assert.equal(session.view().autoRefresh.status, 'rejected', '跨越 llExpiresAt 后不再保留 unavailable 而转为 rejected');
    // Confirm loop() also stops attempting refreshes once llExpiresAt has passed.
    let expStop = false, expTicks = 0;
    const callsBeforeExpLoop = venues.variationalRefreshCalls.length;
    const expLoop = session.loop({ stopped: () => expStop, pause: async (ms: number) => { t += ms; expTicks++; await new Promise<void>(r => setImmediate(r)); } });
    await waitFor(() => expTicks >= 3, 'llExpiresAt 过期后 loop 仅空转等待');
    expStop = true;
    await expLoop;
    assert.equal(venues.variationalRefreshCalls.length, callsBeforeExpLoop, 'vr-ll-token 过期后不再触发续期请求');

    t += 4_000;
    const s3 = await session.update({ token: fakeVariationalToken(t + 3_600_000, 'short3', addr), llToken: ll1, revision: llWithExpiry.revision });
    venues.variationalRefreshMode = 'reject-with-token';
    venues.variationalRotateLlToken = null;
    const recovered = await session.refreshNow({ revision: s3.revision });
    assert.deepEqual([recovered.rotated, recovered.autoRefresh.status], [true, 'ready']);

    t += 4_000;
    venues.variationalRefreshMode = 'reject';
    await assert.rejects(session.refreshNow({ revision: recovered.revision }), (e: { status: number; code: string }) => e.status === 400 && e.code === 'refresh_rejected');
    assert.equal(session.view().autoRefresh.status, 'rejected');

    // L089 race: user saves new session while auto-refresh is in flight -> stale refresh result is discarded,
    // and new revision's refreshNow does NOT reuse the stale revision's in-flight rejection.
    let gateRelease!: () => void;
    const gate = new Promise<void>(r => { gateRelease = r; });
    const raceDir = temp();
    let rt = T0, raceRefreshCount = 0;
    const raceVenues = fakeAnthropicVenues({ now: () => rt });
    raceVenues.variationalAddress = addr;
    const raceSession = createVariationalSession({
      dir: raceDir,
      fetcher: async (u, i) => {
        if (u.endsWith('/api/auth/refresh') && raceRefreshCount++ === 0) await gate;
        return raceVenues.variationalFetch(u, i);
      },
      now: () => rt,
      log: () => undefined,
      timing: { leadMs: 120_000, pollMs: 1_000 },
    });
    try {
      const oldTok = fakeVariationalToken(rt + 60_000, 'old', addr);
      await raceSession.update({ token: oldTok, llToken: ll1, revision: 0 });
      const userTok = fakeVariationalToken(rt + 7_200_000, 'user', addr);
      const pendingManual = raceSession.refreshNow({ revision: 1 });
      await sleep(10);
      rt += 4_000;
      await raceSession.update({ token: userTok, llToken: ll2, revision: 1 });
      // New revision's refreshNow must start its own request rather than blocking on / reusing revision 1's in-flight promise.
      const freshWhileOldInFlight = await raceSession.refreshNow({ revision: 2 });
      assert.equal(freshWhileOldInFlight.rotated, true);
      const userTokAfterRefresh = raceSession.current().token!;
      gateRelease();
      await assert.rejects(pendingManual, (e: { status: number; code: string }) => e.status === 409 && e.code === 'session_conflict');
      assert.equal(raceSession.current().token, userTokAfterRefresh, '页面更新的新 token 不被迟到的续期覆盖');
      assert.equal(JSON.parse(readFileSync(join(raceDir, VARIATIONAL_SESSION_FILE), 'utf8')).llToken, ll2);

      // L207: deleting session file while refresh is in flight or idle must NEVER resurrect file on subsequent loop ticks.
      let delRelease!: () => void;
      const delGate = new Promise<void>(r => { delRelease = r; });
      const delDir = temp();
      let dt = T0;
      const delSession = createVariationalSession({
        dir: delDir,
        fetcher: async (u, i) => {
          if (u.endsWith('/api/auth/refresh')) await delGate;
          return venues.variationalFetch(u, i);
        },
        now: () => dt,
        log: () => undefined,
        timing: { leadMs: 120_000, backoffMs: [10_000], pollMs: 5_000 },
      });
      venues.variationalRefreshMode = 'rotate';
      await delSession.update({ token: fakeVariationalToken(dt + 60_000, 'del', addr), llToken: ll1, revision: 0 });
      const delRefresh = delSession.refreshNow({ revision: 1 });
      await sleep(10);
      rmSync(join(delDir, VARIATIONAL_SESSION_FILE));
      delRelease();
      await assert.rejects(delRefresh, /已被删除或无效/);
      let dstop = false;
      let dTicks = 0;
      const dLoop = delSession.loop({ stopped: () => dstop, pause: async (ms: number) => { dt += ms; dTicks++; await new Promise<void>(r => setImmediate(r)); } });
      await waitFor(() => dTicks >= 5, '删文件后经历多轮周期也不复活');
      dstop = true;
      await dLoop;
      assert.throws(() => statSync(join(delDir, VARIATIONAL_SESSION_FILE)), /ENOENT/);
      assert.equal(delSession.view().autoRefresh.status, 'unavailable', '磁盘文件缺失时页面显式提示自动续期暂停');
      await assert.rejects(delSession.refreshNow({ revision: 1 }), /已被删除或无效/);
      assert.throws(() => statSync(join(delDir, VARIATIONAL_SESSION_FILE)), /ENOENT/);
      // Corrupting a session file must not be overwritten by loop/refreshNow, and update() restores diskReady.
      const badJson = '{broken-json';
      writeFileSync(join(delDir, VARIATIONAL_SESSION_FILE), badJson, { mode: 0o600 });
      dt += 4_000;
      await assert.rejects(delSession.refreshNow({ revision: 1 }), /已被删除或无效/);
      assert.equal(readFileSync(join(delDir, VARIATIONAL_SESSION_FILE), 'utf8'), badJson, '损坏的文件不被自动续期覆盖');
      await delSession.update({ token: fakeVariationalToken(dt + 3_600_000, 'restored', addr), llToken: ll1, revision: 1 });
      dt += 4_000;
      const afterRestore = await delSession.refreshNow({ revision: 2 });
      assert.equal(afterRestore.rotated, true);
      delSession.stop();
      rmSync(delDir, { recursive: true, force: true });
    } finally {
      raceSession.stop();
      rmSync(raceDir, { recursive: true, force: true });
    }
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('手动续期接口：登录与请求头保护、原油关闭时 423、未配置 400、版本冲突 409、限流 429 与正常返回', async () => {
  const dir = temp();
  let t = T0;
  const venues = fakeAnthropicVenues({ now: () => t });
  const addr = '0x440d2cff632c3211000000000000000000000001';
  const ll = 'feguKj1234567890abcdefghijklmnopqrstuvwxyz123456';
  venues.variationalAddress = addr;
  const config = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { oil: {}, hynix: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket, variationalFetch: venues.variationalFetch, now: () => t, log: () => undefined });
  const h = createHarness();
  const server = createExecutorServer({ executor: h.ex, accessToken: 'monitor-refresh-001', views: { monitor: monitorViews(runtime) } });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = ((await fetch(`${url}/login?token=monitor-refresh-001`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const call = async (path: string, body?: unknown, headers: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) => {
      const response = await fetch(url + path, { method: 'POST', headers: { cookie, ...headers }, body: JSON.stringify(body) });
      return { status: response.status, text: await response.text() };
    };
    const refreshPath = '/api/monitor/oil/exchanges/variational/session/refresh';
    const sessionPath = '/api/monitor/oil/exchanges/variational/session';
    assert.equal((await fetch(url + refreshPath, { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await call(refreshPath, { revision: 0 }, { 'content-type': 'application/json' })).status, 403);

    const token = fakeVariationalToken(t + 3_600_000, 'http', addr);
    assert.equal((await call(sessionPath, { token, revision: 0 })).status, 200);
    assert.equal(JSON.parse((await call(refreshPath, { revision: 1 })).text).code, 'refresh_not_configured');

    t += 4_000;
    assert.equal((await call(sessionPath, { token, llToken: ll, revision: 1 })).status, 200);
    assert.equal(JSON.parse((await call(refreshPath, { revision: 1 })).text).code, 'session_conflict');
    const okReply = await call(refreshPath, { revision: 2 });
    assert.equal(okReply.status, 200);
    const parsedReply = JSON.parse(okReply.text);
    assert.deepEqual([parsedReply.rotated, parsedReply.revision, parsedReply.autoRefresh.status], [true, 3, 'ready']);
    assert.ok(!okReply.text.includes(ll) && !okReply.text.includes(parsedReply.expiresAt + ll), '应答不泄露凭据');
    assert.equal(JSON.parse((await call(refreshPath, { revision: 3 })).text).code, 'session_rate_limited');

    await call('/api/monitor/oil/control', { enabled: false, revision: 0 });
    assert.equal((await call(refreshPath, { revision: 3 })).status, 423);
  } finally {
    await new Promise(resolve => server.close(resolve));
    h.dispose(); stopMonitor(runtime); runtime.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('Var 执行账户重试有界，同钱包重新保存可清除已结束的重试状态', async t => {
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = T0, failed = true;
  const calls: number[] = [], logs: string[] = [];
  const address = '0x1000000000000000000000000000000000000001';
  const token = fakeVariationalToken(T0 + DAY, 'retry-fixture', address);
  const venues = fakeAnthropicVenues({ now: () => time });
  venues.variationalAddress = address;
  const session = createVariationalSession({
    dir, fetcher: venues.variationalFetch, now: () => time, log: line => logs.push(line),
    onChange: target => {
      assert.equal(target.action, 'register');
      calls.push(time - T0);
      if (failed) throw new Error(`${token} ${address}`);
    },
  });
  t.after(() => session.stop());
  const saved = await session.update({ token, revision: 0 });
  const initialVersion = session.tradingView().credentialVersion;
  assert.equal(saved.accountSync, 'retrying');
  assert.equal(session.tradingView().accountSync, 'retrying');
  assert.deepEqual(calls, [0]);
  let pauses = 0;
  await session.loop({ stopped: () => pauses === 6, pause: async ms => { assert.ok(ms > 0); time += ms; pauses++; } });
  assert.deepEqual(calls, [0, 1_000, 6_000, 21_000]);
  const exhausted = session.tradingView();
  assert.deepEqual([exhausted.status, exhausted.accountSync], ['ready', 'failed']);
  assert.match(exhausted.error, /自动重试已结束/);
  assert.equal(logs.filter(line => line.includes('执行账户同步失败')).length, 2);
  const diagnostics = [...logs, JSON.stringify(exhausted)].join('\n');
  assert.equal(diagnostics.includes(token), false);
  assert.equal(diagnostics.includes(address), false);

  failed = false;
  const retried = await session.update({ token, revision: saved.revision });
  assert.equal(calls.length, 5);
  assert.deepEqual([retried.accountSync, retried.error, session.tradingView().credentialVersion], [undefined, '', initialVersion]);
});

test('Var 登记回调重读期间发现撤销，循环只同步最新状态且不会递归', async t => {
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let time = T0;
  const address = '0x1000000000000000000000000000000000000001';
  const venues = fakeAnthropicVenues({ now: () => time });
  venues.variationalAddress = address;
  const targets: string[] = [];
  const session = createVariationalSession({
    dir, fetcher: venues.variationalFetch, now: () => time, log: () => {},
    onChange: target => {
      targets.push(target.action);
      if (target.action === 'register') {
        rmSync(join(dir, VARIATIONAL_SESSION_FILE));
        assert.equal(session.tradingCredentials(), null);
        assert.deepEqual(targets, ['register']);
      }
    },
  });
  t.after(() => session.stop());
  await session.update({ token: fakeVariationalToken(T0 + DAY, 'reentrant-fixture', address), revision: 0 });
  assert.deepEqual(targets, ['register']);
  assert.equal(session.tradingView().accountSync, 'retrying');
  let pauses = 0;
  await session.loop({ stopped: () => pauses === 2, pause: async ms => { assert.ok(ms > 0); time += ms; pauses++; } });
  assert.deepEqual(targets, ['register', 'unregister']);
  assert.equal(session.tradingCredentials(), null);
  assert.equal(session.tradingView().accountSync, undefined);
});

test('Var 会话真实文件操作失败保留原状态，不派发账户同步', async t => {
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, VARIATIONAL_SESSION_FILE);
  let time = T0, callbacks = 0;
  const venues = fakeAnthropicVenues({ now: () => time });
  const address = '0x1000000000000000000000000000000000000001';
  venues.variationalAddress = address;
  const session = createVariationalSession({
    dir, fetcher: venues.variationalFetch, now: () => time, log: () => {},
    onChange: () => { callbacks++; },
  });
  t.after(() => session.stop());
  const token = fakeVariationalToken(T0 + DAY, 'original-file', address);
  const saved = await session.update({ token, revision: 0 });
  const bytes = readFileSync(file);
  const original = session.tradingCredentials();

  const { rename, unlink } = fsPromises;
  const renameMock = t.mock.method(fsPromises, 'rename', async (from: string, to: string) => {
    if (to === file) throw Object.assign(new Error('synthetic rename failure'), { code: 'EACCES' });
    return rename(from, to);
  });
  const unlinkMock = t.mock.method(fsPromises, 'unlink', async (path: string) => {
    if (path === file) throw Object.assign(new Error('synthetic unlink failure'), { code: 'EACCES' });
    return unlink(path);
  });
  syncBuiltinESMExports();
  try {
    time += 4_000;
    await assert.rejects(session.update({
      token: fakeVariationalToken(T0 + DAY, 'different-file', address), revision: saved.revision,
    }), { status: 503, code: 'session_unsaved' });
    await assert.rejects(session.remove({ revision: saved.revision }), { status: 503, code: 'session_unsaved' });
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(session.tradingCredentials(), original);
    assert.equal(session.tradingView().accountSync, undefined);
    assert.equal(callbacks, 1);
  } finally {
    renameMock.mock.restore();
    unlinkMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Var 交易会话：beforeSave 拦截更换冲突不覆盖原文件，remove 立即删除文件并注销交易凭据 (L207)', async () => {
  const dir = temp();
  let t = T0;
  const addr1 = '0x1000000000000000000000000000000000000001';
  const addr2 = '0x2000000000000000000000000000000000000002';
  const venues = fakeAnthropicVenues({ now: () => t });
  venues.variationalAddress = addr1;
  let blockSave = false;
  const session = createVariationalSession({
    dir,
    fetcher: venues.variationalFetch,
    now: () => t,
    log: () => undefined,
    beforeSave: next => {
      if (blockSave && next === addr2) throw new Error('账户存在未完结任务');
    },
  });
  try {
    const tok1 = fakeVariationalToken(t + 3_600_000, 's1', addr1);
    const tok2 = fakeVariationalToken(t + 3_600_000, 's2', addr2);
    await session.update({ token: tok1, revision: 0 });
    assert.equal(session.tradingCredentials()?.address, addr1);
    assert.match(session.tradingView().addressMasked ?? '', /^0x1000.*0001$/i);

    blockSave = true;
    t += 4_000;
    venues.variationalAddress = addr2;
    await assert.rejects(session.update({ token: tok2, revision: 1 }), /未完结任务/);
    assert.equal(session.tradingCredentials()?.token, tok1, 'beforeSave 拦截时保留原会话');

    await assert.rejects(session.remove({ revision: 0 }), /已被另一页面更新/);
    const cleared = await session.remove({ revision: 1 });
    assert.equal(cleared.configured, false);
    assert.equal(cleared.status, 'missing');
    assert.equal(session.tradingCredentials(), null, 'remove 立即清空内存与磁盘凭据');
    assert.throws(() => statSync(join(dir, VARIATIONAL_SESSION_FILE)), /ENOENT/);
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Var 交易会话：移除尚在提交时，凭据读取已尊重磁盘撤销', async t => {
  const s = setup();
  try {
    const token = fakeVariationalToken(T0 + DAY, 'removal-in-progress');
    const saved = await s.variational.update({ token, revision: 0 });
    const file = join(s.dir, VARIATIONAL_SESSION_FILE);
    const { unlink } = fsPromises;
    const hasCredentials: boolean[] = [];
    const unlinkMock = t.mock.method(fsPromises, 'unlink', async (path: string) => {
      if (path !== file) return unlink(path);
      hasCredentials.push(s.variational.tradingCredentials()?.token === token);
      await unlink(path);
      hasCredentials.push(s.variational.tradingCredentials() !== null);
    });
    syncBuiltinESMExports();
    try {
      await s.variational.remove({ revision: saved.revision });
    } finally {
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(hasCredentials, [true, false]);
  } finally { s.dispose(); }
});

test('Var 交易会话：换钱包在临时文件写好之后再次核对任务锁', async t => {
  const dir = temp();
  const file = join(dir, VARIATIONAL_SESSION_FILE);
  const first = '0x1000000000000000000000000000000000000001';
  const second = '0x2000000000000000000000000000000000000002';
  let now = T0, locked = false;
  const venues = fakeAnthropicVenues({ now: () => now });
  const session = createVariationalSession({
    dir, fetcher: venues.variationalFetch, now: () => now, log: () => {},
    beforeSave(address) {
      if (address === second && locked) throw new ContractError(409, 'account_busy', '原钱包仍有任务');
    },
  });
  try {
    venues.variationalAddress = first;
    const token = fakeVariationalToken(T0 + DAY, 'wallet-a', first);
    const saved = await session.update({ token, revision: 0 });
    const existing = readFileSync(file);
    const version = session.tradingCredentials()!.credentialVersion;
    assert.equal(session.matchesTradingBinding(first, version), true);

    now += 4_000;
    venues.variationalAddress = second;
    const { open } = fsPromises;
    const inProgress: boolean[] = [];
    const staged = t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof open>) => {
      if (typeof args[0] === 'string' && args[0].startsWith(`${file}.`)) {
        inProgress.push(session.matchesTradingBinding(first, version), session.tradingCredentials()?.address === first);
        locked = true;
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(session.update({ token: fakeVariationalToken(T0 + DAY, 'wallet-b', second), revision: saved.revision }), {
        status: 409, code: 'account_busy',
      });
    } finally {
      staged.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(inProgress, [false, true], '暂停新任务确认，原钱包交易凭据仍可供原任务使用');
    assert.deepEqual(readFileSync(file), existing);
    assert.equal(session.matchesTradingBinding(first, version), true);
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Var 交易会话：同一修订的迟到响应不能清除明确拒绝，验证新会话后可恢复', async () => {
  const s = setup();
  try {
    const token = fakeVariationalToken(T0 + DAY, 'rejected-revision');
    const { revision } = await s.variational.update({ token, revision: 0 });
    s.variational.report(revision, 'unavailable', '暂时不可用');
    s.variational.report(revision, 'ready');
    assert.equal(s.variational.current().status, 'ready');

    s.variational.report(revision, 'rejected');
    s.variational.report(revision, 'ready');
    s.variational.report(revision, 'unavailable', '暂时不可用');
    assert.equal(s.variational.current().status, 'rejected');
    assert.equal(s.variational.tradingCredentials(), null);

    const replacement = fakeVariationalToken(T0 + DAY, 'verified-revision');
    s.advance(4_000);
    await s.variational.update({ token: replacement, revision });
    s.variational.report(revision, 'rejected');
    assert.equal(s.variational.tradingCredentials()?.token, replacement);
  } finally { s.dispose(); }
});

test('Var 交易会话：同钱包更新保留 credentialVersion 不触发锁冲突，后台 refresh 同步失败不退出续期循环', async () => {
  const dir = temp();
  let t = T0;
  const addr1 = '0x1000000000000000000000000000000000000001';
  const addr2 = '0x2000000000000000000000000000000000000002';
  const venues = fakeAnthropicVenues({ now: () => t });
  venues.variationalAddress = addr1;
  let locked = false;
  let onChangeCalls = 0;
  let throwOnChange = false;
  const session = createVariationalSession({
    dir,
    fetcher: venues.variationalFetch,
    now: () => t,
    log: () => undefined,
    beforeSave: (next, willChangeBinding) => {
      if (locked && (willChangeBinding || next !== addr1)) throw new Error('账户存在未完结任务');
    },
    onChange: () => {
      onChangeCalls++;
      if (throwOnChange) throw new Error('registerAccount rejected');
    },
  });
  try {
    const tok1 = fakeVariationalToken(t + 3_600_000, 's1', addr1);
    const tok1Next = fakeVariationalToken(t + 7_200_000, 's1b', addr1);
    const tok2 = fakeVariationalToken(t + 3_600_000, 's2', addr2);
    await session.update({ token: tok1, revision: 0 });
    const initialVer = session.tradingCredentials()!.credentialVersion;
    assert.equal(onChangeCalls, 1);

    // Same wallet update while locked succeeds without bumping credentialEpoch or invoking onChange
    locked = true;
    t += 4_000;
    await session.update({ token: tok1Next, revision: 1 });
    assert.equal(session.tradingCredentials()?.token, tok1Next);
    assert.equal(session.tradingCredentials()?.credentialVersion, initialVer);
    assert.equal(onChangeCalls, 1);

    // Different wallet while locked rejected before writing disk
    venues.variationalAddress = addr2;
    t += 4_000;
    await assert.rejects(session.update({ token: tok2, revision: 2 }), /未完结任务/);
    assert.equal(session.tradingCredentials()?.token, tok1Next);

    // External disk replacement changing address when onChange throws does not crash loop()
    throwOnChange = true;
    writeFileSync(join(dir, VARIATIONAL_SESSION_FILE), JSON.stringify({ version: 1, revision: 9, token: tok2, updatedAt: new Date(t).toISOString(), address: addr2 }), { mode: 0o600 });
    let ticks = 0;
    let stop = false;
    const loopTask = session.loop({ stopped: () => stop, pause: async (ms: number) => { t += ms; if (++ticks >= 2) stop = true; } });
    await loopTask;
    assert.ok(onChangeCalls >= 2);
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Var 交易会话：未配置 vr-ll-token 时也持久化 /me 核验地址以支持无绑定重启恢复，且运行期磁盘异常在 view 与 tradingView 透出原因', async ctx => {
  const dir = temp();
  const file = join(dir, VARIATIONAL_SESSION_FILE);
  if (process.platform === 'win32') {
    const { statSync: stat, fstatSync: fstat } = fs;
    const useOwnerMode = (info: fs.Stats | fs.BigIntStats | undefined) => {
      if (!info?.isFile()) return;
      if (typeof info.mode === 'bigint') {
        if (info.mode & 0o200n) (info as fs.BigIntStats).mode &= ~0o077n;
      } else if (info.mode & 0o200) (info as fs.Stats).mode &= ~0o077;
    };
    const mock = ctx.mock.method(fs, 'statSync', (path: fs.PathLike, options?: fs.StatOptions) => {
      const info = Reflect.apply(stat, fs, [path, options]) as fs.Stats | fs.BigIntStats | undefined;
      if (path === file) useOwnerMode(info);
      return info;
    });
    const descriptorMock = ctx.mock.method(fs, 'fstatSync', (descriptor: number, options?: fs.StatOptions) => {
      const info = Reflect.apply(fstat, fs, [descriptor, options]) as fs.Stats | fs.BigIntStats;
      const current = stat(file, { bigint: true, throwIfNoEntry: false });
      if (current && BigInt(info.ino) === current.ino && BigInt(info.dev) === current.dev) useOwnerMode(info);
      return info;
    });
    syncBuiltinESMExports();
    ctx.after(() => { descriptorMock.mock.restore(); mock.mock.restore(); syncBuiltinESMExports(); });
  }
  let t = T0;
  const addr = '0x440d2cff632c3211000000000000000000000001';
  const venues = fakeAnthropicVenues({ now: () => t });
  venues.variationalAddress = addr;
  const session = createVariationalSession({
    dir,
    fetcher: venues.variationalFetch,
    now: () => t,
    log: () => undefined,
  });
  let restarted: ReturnType<typeof createVariationalSession> | null = null;
  try {
    // JWT 本身不携带 address claim，且不配置 vr-ll-token，仅靠 /me 返回 verifiedAddress
    const tokNoAddrClaim = fakeVariationalToken(t + 3_600_000, 'no-addr-claim');
    await session.update({ token: tokNoAddrClaim, revision: 0 });
    const savedDisk = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(savedDisk.address, addr, '无 llToken 时也须把 /me 已核验地址写入磁盘');
    assert.equal(Object.hasOwn(savedDisk, 'llToken'), false);
    session.stop();

    // 模拟无既有 executor.sqlite 绑定下的重启：不请求 /me 即可从磁盘恢复地址与自动 register 目标
    restarted = createVariationalSession({
      dir,
      fetcher: async () => assert.fail('重启恢复不应重新请求 Variational'),
      now: () => t,
      log: () => undefined,
    });
    assert.equal(restarted.tradingCredentials()?.address, addr.toLowerCase());
    assert.equal(restarted.tradingView().addressMasked, '0x440d…0001');
    assert.deepEqual(restarted.accountTarget(), { action: 'register', address: addr.toLowerCase(), credentialVersion: 1 });

    // 运行期磁盘权限放宽（无 llToken）：view() 与 tradingView() 均透出权限修复提示
    chmodSync(file, process.platform === 'win32' ? 0o444 : 0o644);
    assert.equal(restarted.tradingCredentials(), null);
    assert.match(restarted.view().error, /权限不是 600/);
    assert.match(restarted.tradingView().error, /权限不是 600/);
    chmodSync(file, 0o600);

    // 运行期磁盘文件损坏（无 llToken）：view() 与 tradingView() 均须透出具体修复提示，不能静默显示空 error
    writeFileSync(file, '{corrupt-json', { mode: 0o600 });
    assert.equal(restarted.tradingCredentials(), null);
    const brokenTrading = restarted.tradingView();
    const brokenMonitor = restarted.view();
    assert.deepEqual([brokenTrading.configured, brokenTrading.status], [false, 'missing']);
    assert.match(brokenMonitor.error, /无法读取或内容无效/);
    assert.match(brokenTrading.error, /无法读取或内容无效/);

    // 运行期磁盘文件被删除（无 llToken）：view() 与 tradingView() 分别透出非空原因
    rmSync(file);
    assert.match(restarted.view().error, /已被删除/);
    assert.match(restarted.tradingView().error, /已被删除.*交易凭据已停用/);

    // 重新保存合法 token 后错误提示清空
    t += 4_000;
    const recovering = createVariationalSession({ dir, fetcher: venues.variationalFetch, now: () => t, log: () => undefined });
    try {
      await recovering.update({ token: fakeVariationalToken(t + 3_600_000, 'recovered'), revision: 0 });
    } finally {
      recovering.stop();
    }
    assert.equal(restarted.view().error, '');
    assert.equal(restarted.tradingView().error, '');
  } finally {
    restarted?.stop();
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
