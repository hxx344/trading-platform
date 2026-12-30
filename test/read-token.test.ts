// The read-only API token (docs/mcp.md): the token branch in front of the routes, the masking of its answers, the
// limits, expiry and its reminders, and the page-only management.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createExecutorServer, type ServiceViews } from './executor-http-fixture.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir, withTempDir } from './helpers/temp-dir.ts';
import { CONTROL_HEADER, EXECUTION_HEADER, LEGACY_UPDATE_HEADER } from '../src/http-public.ts';
import { LoginThrottle } from '../src/login-password.ts';
import { READ_SCOPES, READ_TOKEN_BULK_PER_MINUTE, READ_TOKEN_BULK_ROUTES, READ_TOKEN_CONCURRENT, READ_TOKEN_FILE, READ_TOKEN_MAX, READ_TOKEN_PER_MINUTE, READ_TOKEN_ROUTES, READ_TOKEN_TOTAL_CONCURRENT, READ_TOKEN_TTL_MS, createReadTokens, readTokenAllows, readTokenApyxExecView, readTokenApyxFlashLoopView, readTokenAssetPositionsView, readTokenCapYtView, readTokenCrossExLocalHistoryView, readTokenCrossExStateView, readTokenCrowdSecView, readTokenExDivStateView, readTokenFundingArbBackfillView, readTokenFundingArbDetailView, readTokenFundingArbStateView, readTokenHostView, readTokenScope, readTokenSystemStatus, readTokenTokenRegimeAlphaControlView, readTokenTokenRegimeDetailView, readTokenTokenRegimeStateView, type ReadScope } from '../src/read-token.ts';
import { DEFAULT_REBALANCE_CONFIG } from '../src/crossex/pair.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { tokenRegimeHttp } from '../src/token-regime/http.ts';
import { ASSET_DB_FILE, openAssetDb } from '../src/asset/db.ts';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { createAssetStore } from '../src/asset/store.ts';
import { importLedger } from '../src/asset/import.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { position as makeAssetPosition } from '../src/asset/positions-values.ts';
import { createRedactor, identifierField } from '../src/read-redact.ts';
import { redactDiagnostic } from '../src/redact-diagnostic.ts';
import type { UpdateView } from '../src/service/update-types.ts';
import { localDexForward, openVarLighter, varLighterViews } from '../src/dex/host.ts';
import { openTickStore, TICK_SEQ } from '../src/varlighter/tick-store.ts';
import { bindAccounts, createHarness } from './harness.ts';

const TOKEN = 'read-token-access-0001';
const SESSION = 'read-token-session-0001';
const ADDRESS = `0x${'ab12'.repeat(10)}`;
const ADDRESS_UPPER = `0x${'AB12'.repeat(10)}`;
const HASH = `0x${'ab'.repeat(32)}`;
const SIGNATURE = `0x${'cd'.repeat(65)}`;
const HEX_RUN = /0x[0-9a-fA-F]{40,}/;

/** Views carrying identifiers in every way the masking must catch: by value, by field name, as a key, inside log text. */
function views(overrides: Partial<ServiceViews> = {}): ServiceViews {
  return {
    status: () => ({ feishu: { configured: true, recent: [{ text: '账户 ***9a7b 已暂停' }] }, streams: [{ account: '***9a7b' }], wallet: ADDRESS, nested: { subAccountId: 123456, signer: ADDRESS_UPPER, note: `tx ${HASH}` }, [ADDRESS]: { balance: '1.5' },
      health: { startedAt: 1, loops: [{ name: 'jobs', lastOkAt: 2, failures: 1, lastError: 'LOOP-ERROR-TEXT 持仓 3 手', lastErrorAt: 3 }] },
      dependencies: { level: 'ok', incidents: [] },
      monitor: { available: true, error: null, oil: { summary: 'MONITOR-SUMMARY-TEXT' }, perpetual: { summary: 'PERP-SUMMARY-TEXT' } } }),
    logs: (_filter, _before, limit) => ({ items: [{ id: '1', at: 1, level: 'info', text: `划转完成 ${HASH} 签名 ${SIGNATURE} 账户 ${ADDRESS}` }, { id: '2', at: 2, level: 'problem', text: 'Binance 密钥属于 UID 88776655，与配置的账户 ***6655 不一致' }].slice(0, limit), next: null }),
    oil: { market: () => ({}), state: () => ({ accounts: [{ label: 'oil-a', accountId: 'gate-998877', uid: 4455, user: ADDRESS }] }), pnl: () => ({ rows: [] }) },
    update: { status: () => ({ current: 'v0.69.0' }), check: async () => ({}), apply: () => ({}) },
    ...overrides,
  };
}

async function start({ now = () => clock.now, extra = {} as Partial<ServiceViews>, readTokens = true, dataDir = undefined as string | undefined } = {}) {
  const dir = dataDir ?? makeTempDir('tp-read-token-');
  const h = createHarness();
  bindAccounts(h.ex);
  const lines: string[] = [];
  const tokens = readTokens ? createReadTokens({ dir, now, log: line => lines.push(line) }) : undefined;
  const server = createExecutorServer({ executor: h.ex, accessToken: TOKEN, session: SESSION, views: views(extra), log: line => lines.push(line),
    ...(tokens ? { readTokens: tokens } : {}), tokenThrottle: () => new LoginThrottle(now) });
  const { base } = await listenServer(server);
  const cookie = await loginCookie(base, TOKEN);
  const sessionPost = (path: string, body: unknown = {}) => fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify(body) });
  const generate = async (scopes: readonly ReadScope[] = READ_SCOPES, name = 'test') => {
    const response = await sessionPost('/api/read-token/generate', { name, scopes });
    assert.equal(response.status, 200);
    return (await response.json() as { token: string }).token;
  };
  const read = (token: string, path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers as Record<string, string> } });
  return {
    dir, base, cookie, lines, tokens, sessionPost, generate, read,
    async close() { await closeServer(server); h.dispose(); if (!dataDir) removeTempDir(dir); },
  };
}
const clock = { now: Date.UTC(2026, 10, 19) };
const ALL = { name: 'MCP', scopes: [...READ_SCOPES] };

test('在途数仅供页面会话读取，令牌即使拥有全部范围也不触发任务计数', async () => {
  let calls = 0;
  const s = await start({ extra: { inFlightJobs: () => { calls++; return 3; } } });
  try {
    for (const scopes of [READ_SCOPES, ['system'] as const]) {
      const token = await s.generate(scopes, scopes.join('-'));
      const response = await s.read(token, '/api/status');
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /inFlightJobs/);
    }
    assert.equal(calls, 0);
    const session = await fetch(s.base + '/api/status', { headers: { cookie: s.cookie } });
    assert.equal((await session.json() as { inFlightJobs: number }).inFlightJobs, 3);
    assert.equal(calls, 1);
  } finally { await s.close(); }
});

test('只读令牌：没有令牌文件、令牌错误一律 401；连续错误后锁定为 429；未配置令牌功能时同样 401', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    assert.equal((await s.read(`tpr_${'A'.repeat(43)}`, '/api/status')).status, 401, '尚未生成');
    const token = await s.generate();
    assert.equal((await s.read(token, '/api/status')).status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    const used = s.tokens!.view().tokens[0]!;
    clock.now += 1_000;
    assert.equal((await s.read(`${token}x`, '/api/status')).status, 401);
    const mixed = await s.read(token, '/api/status', { headers: { cookie: s.cookie } });
    assert.equal(mixed.status, 403);
    assert.equal((await fetch(`${s.base}/api/status`, { headers: { authorization: token } })).status, 401, '缺少 Bearer');
    let locked = false;
    for (let i = 0; i < 12 && !locked; i += 1) locked = (await s.read(`tpr_${'B'.repeat(43)}`, '/api/status')).status === 429;
    assert.ok(locked, '连续错误后锁定');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual([s.tokens!.view().tokens[0]!.lastUsedAt, s.tokens!.view().tokens[0]!.requests24h], [used.lastUsedAt, used.requests24h], '被拒的请求不算使用');
    const logged = s.lines.length;
    for (let i = 0; i < 5; i += 1) assert.equal((await s.read(`tpr_${'B'.repeat(43)}`, '/api/status')).status, 429);
    assert.equal(s.lines.length, logged, '锁定期间的请求不写日志');
    assert.equal((await s.read(token, '/api/status')).status, 429, '同一来源锁定期间正确令牌也要等');
    clock.now += 10 * 60_000;
    assert.equal((await s.read(token, '/api/status')).status, 200, '锁定结束后恢复');
    assert.ok(s.lines.every(line => !line.includes(token) && !line.includes('B'.repeat(43))), '日志不含令牌');
  } finally { await s.close(); }
  const without = await start({ readTokens: false });
  try { assert.equal((await without.read(`tpr_${'A'.repeat(43)}`, '/api/status')).status, 401); }
  finally { await without.close(); }
});

test('只读令牌：白名单外的 GET、所有 POST、页面、静态资源、登录与令牌管理一律 403；多余查询参数 403；同时带 cookie 403', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const token = await s.generate();
    // Every /api path literal the routes know, and the dynamic ones by example: each is either on the list or refused.
    const sources = [
      '../src/http.ts', '../src/http-execution.ts', '../src/http-operations.ts', '../src/http-settings.ts',
      ...['goldoil', 'hynix', 'native-spread', 'oil', 'options'].map(module => `../src/${module}/module-http.ts`),
      '../src/options/iv-http.ts',
      '../src/crossex/module.ts',
      ...['apyx', 'asset', 'cap-yt', 'dex', 'exdiv-arb', 'funding-arb', 'fundingbook', 'mev', 'monitor', 'onchain-discount', 'token-regime'].map(module => `../src/${module}/http.ts`),
      '../src/service/funding-ranking.ts', '../src/service/news.ts', '../src/service/var-screener.ts', '../src/service/observer-http.ts',
      '../src/daily-report/http.ts',
      '../src/replay/http.ts',
      '../src/security/http.ts',
      '../src/service/analytics/http.ts',
      '../src/service/cockpit-http.ts',
    ];
    const source = sources.map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
    const literals = [...new Set([...source.matchAll(/'(\/api\/[a-z0-9/_-]+)'/g)].map(match => match[1]!))];
    const dynamic = ['/api/transfer-pairs/xau/balances', '/api/jobs/00000000-0000-4000-8000-000000000000', '/api/monitor/oil/exchanges/gate', '/api/monitor/oil/exchanges/gate/funding-history',
      '/api/monitor/oil/funding', '/api/monitor/perpetual/quote', '/api/monitor/perpetual/summary', '/api/monitor/perpetual/stream', '/api/monitor/perpetual/screen-meta', '/api/monitor/perpetual/depth', '/api/monitor/perpetual/fx',
      '/api/monitor/perpetual/chain-arb', '/api/monitor/perpetual/chain-arb-scan',
      '/api/options/market', '/api/options/preview', '/api/options/rfq', '/api/options/ai',
      '/api/options/iv', '/api/options/iv/alerts', '/api/options/iv/alerts/test',
      '/api/native-spread/details', '/api/native-spread/var-session', '/api/native-spread/hl-account', '/api/native-spread/aster-account', '/api/native-spread/bitget-account', '/api/native-spread/gate-account', '/api/native-spread/lighter-account', '/api/native-spread/rh-lighter-account', '/api/native-spread/hl-xyz-account', '/api/asset/state', '/api/asset/ledger',
      '/api/asset/positions', '/api/asset/fills', '/api/observe', '/api/import', '/api/read-token', '/', '/assets/index.js', '/login', '/api/ready', '/api/unknown',
      '/api/varlighter/backtest', '/api/varlighter/settings', '/api/varlighter/paper', '/api/varlighter/live/close', '/api/monitor/oil/alerts/x', '/api/monitor/variational/quote',
      '/api/cex-wick/state', '/api/cex-wick/universe', '/api/cex-wick/history', '/api/cex-wick/telemetry',
      '/api/apyx/exec/state', '/api/apyx/exec/history', '/api/apyx/flash-loop/state', '/api/apyx/flash-loop/history',
      '/api/crossex/state', '/api/crossex/books',
      '/api/exdiv-arb/state', '/api/exdiv-arb/events',
      '/api/cap-yt', '/api/cap-yt/history', '/api/cap-yt/alerts',
      '/api/funding-arb/state', '/api/funding-arb/detail', '/api/funding-arb/backfill', '/api/funding-arb/alerts',
      '/api/token-regime/state', '/api/token-regime/detail', '/api/token-regime/alpha-control', '/api/token-regime/alpha-control/refresh', '/api/token-regime/search', '/api/token-regime/alerts',
      '/api/onchain-discount/state', '/api/onchain-discount/detail', '/api/onchain-discount/alerts', '/api/onchain-discount/refresh',
      '/api/crowdsec',
      '/api/daily-report', '/api/daily-report/reports/0123456789abcdef',
      '/api/replay/datasets', '/api/replay/run', '/api/replay/runs', '/api/replay/runs/0123456789abcdef', '/api/replay/runs/0123456789abcdef/export',
      '/api/analytics/overview', '/api/analytics/attribution', '/api/analytics/execution', '/api/analytics/external-arb',
      '/api/analytics/export?kind=attribution&range=30d&format=csv', '/api/analytics/export?kind=external-arb&range=30d&format=csv'];
    assert.ok(literals.length > 30, `路由里的路径字面量：${literals.length}`);
    for (const path of [...literals, ...dynamic]) {
      if (path === '/api/read-token/self') continue;   // the token's own route, below
      const allowed = readTokenAllows(new URL(path, 'http://x'));
      const response = await s.read(token, path);
      if (allowed) assert.notEqual(response.status, 403, path);
      else {
        assert.equal(response.status, 403, path);
        assert.equal((await response.json() as { code: string }).code, 'read_only', path);
      }
    }
    for (const path of ['/api/status', '/api/read-token/generate', '/api/read-token/revoke', '/api/read-token/lookup', '/api/summary/send', '/api/confirm', '/api/update/check', '/api/apyx/refresh', '/api/token-regime/alpha-control/refresh', '/api/varlighter/live/settings', '/api/varlighter/entropy-cost/sync', '/api/varlighter/accounts/refresh', '/api/cex-wick/setup', '/api/cex-wick/setup/reset', '/api/options/ai/refresh', '/api/options/ai/cancel', '/api/options/ai/settings', '/api/options/ai/proposals/0123456789abcdef/ignore', '/api/daily-report/run', '/api/daily-report/cancel', '/api/daily-report/settings', '/api/daily-report/robot', '/api/daily-report/robot/test', '/api/daily-report/robot/remove', '/api/daily-report/reports/0123456789abcdef/resend', '/api/analytics/external-arb/sync', '/api/analytics/external-arb/wallets', '/api/analytics/external-arb/wallets/update', '/api/analytics/external-arb/wallets/delete', '/api/credential-reuse', '/api/risk/kill-switch', '/api/risk/loss-breaker/config', '/api/risk/loss-breaker/release']) {
      const response = await s.read(token, path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' });
      assert.equal(response.status, 403, path);
    }
    assert.equal((await s.read(token, '/api/status', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);
    assert.equal((await s.read(token, '/api/logs?limit=5&filter=all')).status, 403, '不在表里的查询参数');
    assert.equal((await s.read(token, '/api/logs?limit=5')).status, 200);
    const both = await s.read(token, '/api/status', { headers: { cookie: s.cookie } });
    assert.equal(both.status, 403);
    assert.equal((await both.json() as { code: string }).code, 'token_cookie');
    const page = await s.read(token, '/');
    assert.equal(page.headers.get('set-cookie'), null, '令牌换不到 cookie');
    // The list itself: only pure local GET reads (plus /api/asset/positions, docs/mcp.md 9); never other asset, import, observe, exchange/RPC fetch, SSE, credential or write routes.
    for (const { path } of READ_TOKEN_ROUTES) {
      if (path === '/api/asset/positions') continue;
      assert.doesNotMatch(String(path), /asset|import|observe|exchanges|stream|rewards\/book|options\/preview|native-spread\/(?:details|var-session|hl-account|aster-account|bitget-account|gate-account|lighter-account|rh-lighter-account|hl-xyz-account)|perpetual\/(?:fx|chain-arb$|chain-arb-scan)|session|read-token|check|apply/);
    }
    assert.equal(readTokenScope(new URL('/api/asset/positions', 'http://x')), 'portfolio');
    assert.equal(readTokenScope(new URL('/api/asset/positions?exchange=binance&wait=1&schemaVersion=1', 'http://x')), 'portfolio');
    assert.equal(readTokenAllows(new URL('/api/asset/positions?owner=x', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/asset/positions?foo=1', 'http://x')), false);
    // These session-only views return raw venue order ids.
    for (const orderEvidence of ['/api/aster/unwind/t1/orders', '/api/cex-wick/positions/p1/orders?leg=gate']) assert.equal(readTokenAllows(new URL(orderEvidence, 'http://x')), false, orderEvidence);
    for (const blockedAsset of ['/api/asset/state', '/api/asset/ledger', '/api/asset/history', '/api/asset/daily-changes', '/api/asset/withdrawals', '/api/asset/cash-flows', '/api/asset/period?id=p1', '/api/asset/fills?market=oil', '/api/asset/variational/session']) {
      assert.equal(readTokenAllows(new URL(blockedAsset, 'http://x')), false, blockedAsset);
      assert.equal((await s.read(token, blockedAsset)).status, 403, blockedAsset);
    }
    for (const blockedAssetPost of ['/api/asset/sync', '/api/asset/connections', '/api/asset/assets/edit', '/api/asset/fx', '/api/asset/withdrawals/add', '/api/asset/cash-flows', '/api/asset/import']) {
      const response = await s.read(token, blockedAssetPost, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' });
      assert.equal(response.status, 403, blockedAssetPost);
    }
    assert.equal(readTokenAllows(new URL('/api/goldoil/state', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/goldoil/market', 'http://x')), true);
    assert.equal(readTokenScope(new URL('/api/shell', 'http://x')), 'system');
    assert.equal(readTokenScope(new URL('/api/feishu-alerts', 'http://x')), 'system');
    assert.equal(readTokenScope(new URL('/api/monitor/perpetual/diagnostics', 'http://x')), 'system');
    assert.equal(readTokenScope(new URL('/api/monitor/perpetual/summary', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/monitor/perpetual/screen-meta', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/monitor/perpetual/funding-ranking?preset=curated&minFdvUsd=1000000000&maxRank=100&minVolume24h=5000000&minOi=5000000&allowUnsupportedOiByVolume=1&excludeVenues=kraken', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/monitor/perpetual/funding-ranking?unknownParam=1', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/options/iv', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/options/iv?currency=BTC&window=90d', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/options/iv?currency=BTC&extra=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/options/iv/alerts', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/options/ai', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/monitor/perpetual/quote?base=BTC', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/monitor/perpetual/opportunities-v2?quotes=0&limit=20', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/var-screener?symbol=BTC', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/var-screener/screen?sort=paybackAsc&limit=20&window=24h', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/var-screener/funding-stats?symbol=BTC&grade=medium_plus&limit=20', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/apyx', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/apyx/history?range=7d', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/apyx?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/apyx/history?range=7d&foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/apyx/refresh', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/native-spread/state', 'http://x')), 'portfolio');
    assert.equal(readTokenScope(new URL('/api/fundingbook/round?id=1', 'http://x')), 'portfolio');
    assert.equal(readTokenScope(new URL('/api/mev/state', 'http://x')), 'portfolio');
    // The retired ASTER pairs' reads (docs/pair-removal.md) are off the list.
    for (const retired of ['/api/aster/unwind/state?pairId=xau', '/api/transfer-pairs/xau/balances?range=24h', '/api/transfer-pairs/xau/history?limit=5', '/api/adl/pairs/xau/incidents?limit=5']) {
      assert.equal(readTokenAllows(new URL(retired, 'http://x')), false, retired);
    }
    assert.equal(readTokenAllows(new URL('/api/native-spread/details', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/monitor/perpetual/stream', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/monitor/perpetual/fx', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/monitor/perpetual/chain-arb', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/asset/state', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/crossex/state?opportunities=0&history=0', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/crossex/state', 'http://x')), 'portfolio');
    assert.equal(readTokenAllows(new URL('/api/crossex/books', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/crossex/price-history?minutes=60&pair=koru', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/exdiv-arb/state', 'http://x')), 'portfolio');
    assert.equal(readTokenAllows(new URL('/api/exdiv-arb/state?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/exdiv-arb/bitget-koru/state', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/cap-yt', 'http://x')), 'portfolio');
    assert.equal(readTokenScope(new URL('/api/cap-yt/history?range=30d', 'http://x')), 'portfolio');
    assert.equal(readTokenAllows(new URL('/api/cap-yt/alerts', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/funding-arb/state?window=7d&page=1&pageSize=20', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/funding-arb/detail?assetKey=crypto:BTC&longVenue=binance&shortVenue=bybit', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/funding-arb/backfill', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/funding-arb/alerts', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/token-regime/state', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/token-regime/detail?id=tok1&range=7d&interval=1h', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/token-regime/alpha-control', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/token-regime/alpha-control?minAgeDays=45&maxAgeDays=90&verdict=candidate', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/token-regime/alpha-control?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/token-regime/alpha-control/refresh', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/token-regime/detail?tokenId=tok1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/token-regime/search?q=BTC', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/token-regime/alerts', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/onchain-discount/state', 'http://x')), 'public');
    assert.equal(readTokenScope(new URL('/api/onchain-discount/detail?id=curated:1:wtao&range=24h', 'http://x')), 'public');
    assert.equal(readTokenAllows(new URL('/api/onchain-discount/detail?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/onchain-discount/alerts', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/onchain-discount/refresh', 'http://x')), false);
    assert.equal(readTokenScope(new URL('/api/crowdsec', 'http://x')), 'system');
    assert.equal(readTokenScope(new URL('/api/apyx/exec/state', 'http://x')), 'portfolio');
    assert.equal(readTokenScope(new URL('/api/apyx/flash-loop/state', 'http://x')), 'portfolio');
    assert.equal(readTokenAllows(new URL('/api/apyx/exec/history', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/apyx/flash-loop/history', 'http://x')), false);
    // Retired cex-wick endpoints are permanently off the read-token whitelist.
    for (const retiredWick of ['/api/cex-wick/state', '/api/cex-wick/universe', '/api/cex-wick/history', '/api/cex-wick/telemetry']) {
      assert.equal(readTokenAllows(new URL(retiredWick, 'http://x')), false, retiredWick);
    }
    assert.equal(readTokenAllows(new URL('/api/daily-report', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/daily-report/reports/0123456789abcdef', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/monitor/perpetual/crossex-settings', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/live', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/telemetry?hours=24&limit=40', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/telemetry?hours=168&symbol=binance:NVDAUSDT|entropy:NVDA', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/telemetry?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/profit?hours=168&points=300', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/profit?hours=0&points=0&symbol=binance:NVDAUSDT|entropy:NVDA', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/profit?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/scalp/config', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/arb', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/arb?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/arb/history?symbol=xyz:SKHX|entropy:SKHX&hours=24&points=0', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/arb/config', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/entropy-cost?from=0&limit=10&account=entropy_scalp', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/entropy-cost?from=0&limit=10', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/symbol?symbol=var:AAPL|rh:AAPL&hours=24&points=0', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/lead?compact=1', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/lead?compact=1&foo=2', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/lead/analyze?symbol=NVDA&hours=6&events=30&series=0', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/order-bench', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/order-bench/start', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/order-bench?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/accounts', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/accounts?trades=10&funding=5&points=0&live=0', 'http://x')), true);
    assert.equal(readTokenAllows(new URL('/api/varlighter/accounts?foo=1', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/accounts/refresh', 'http://x')), false);
    assert.equal(readTokenAllows(new URL('/api/varlighter/recording', 'http://x')), false);
  } finally { await s.close(); }
});

test('只读令牌：应答按值与按字段打码，原值不出现；同一原值在不同接口别名一致；会话访问不打码', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const token = await s.generate();
    const status = await (await s.read(token, '/api/status')).text();
    const unmasked = await fetch(s.base + '/api/logs', { headers: { cookie: s.cookie, 'x-pa-read-cache': '1' } });
    const pageVersion = unmasked.headers.get('x-pa-read-version');
    assert.ok(pageVersion);
    const maskedLogs = await s.read(token, '/api/logs', { headers: { 'x-pa-read-cache': pageVersion } });
    assert.equal(maskedLogs.status, 200);
    assert.equal(maskedLogs.headers.get('x-pa-read-version'), null);
    const logs = await maskedLogs.text();
    const oil = await (await s.read(token, '/api/oil/state')).text();
    for (const body of [status, logs, oil]) {
      assert.doesNotMatch(body, HEX_RUN, body);
      assert.doesNotMatch(body, /:123456\b|gate-998877|"uid":4455|\*\*\*|UID 8877665/, body);
    }
    const addr = /addr-[0-9a-f]{8}/.exec(status)![0];
    const masked = JSON.parse(status) as { streams: { account: string }[]; feishu: { recent: { text: string }[] } };
    assert.equal(masked.feishu.recent[0]!.text, `账户 ${masked.streams[0]!.account} 已暂停`, '***后四位按值打码，与字段里的同一别名');
    assert.match(logs, /UID acct-[0-9a-f]{8}，与配置的账户 acct-[0-9a-f]{8} 不一致/);
    assert.ok(logs.includes(addr) && oil.includes(addr), '同一地址在三个接口里别名相同');
    assert.equal(status.split(addr).length - 1, 3, '值、大小写不同的同一地址和对象键都打码为同一别名');
    assert.match(logs, /tx-[0-9a-f]{8}.*tx-[0-9a-f]{8}/, '哈希与签名');
    const parsed = JSON.parse(oil) as { accounts: { label: string; accountId: string; uid: string }[] };
    assert.equal(parsed.accounts[0]!.label, 'oil-a', '标签不打码');
    assert.match(parsed.accounts[0]!.accountId, /^acct-[0-9a-f]{8}$/);
    assert.match(parsed.accounts[0]!.uid, /^acct-[0-9a-f]{8}$/);
    const plain = await (await fetch(`${s.base}/api/status`, { headers: { cookie: s.cookie } })).text();
    assert.ok(plain.includes(ADDRESS), '会话应答不变');
    // The page's lookup, session only; a new token gives new aliases and forgets the old ones.
    const lookup = await s.sessionPost('/api/read-token/lookup', { alias: addr });
    assert.deepEqual(await lookup.json(), { alias: addr, original: ADDRESS });
    const acct = parsed.accounts[0]!.accountId;
    assert.equal((await (await s.sessionPost('/api/read-token/lookup', { alias: acct })).json() as { original: string }).original, 'gate-998877');
    assert.equal((await s.sessionPost('/api/read-token/lookup', { alias: 'nope' })).status, 400);
    assert.equal((await s.read(token, '/api/read-token/lookup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ alias: addr }) })).status, 403);
    // A second token: the first keeps working and both read the same aliases (one key, docs/mcp.md 8.4).
    const second = await s.generate(READ_SCOPES, '第二个');
    assert.equal((await s.read(token, '/api/status')).status, 200, '多个令牌并存');
    assert.ok((await (await s.read(second, '/api/status')).text()).includes(addr), '各令牌别名一致');
    // All revoked: the aliases and the key go, the next token reads new aliases.
    assert.equal((await s.sessionPost('/api/read-token/revoke', { all: true })).status, 200);
    assert.equal((await s.read(token, '/api/status')).status, 401);
    assert.equal((await (await s.sessionPost('/api/read-token/lookup', { alias: addr })).json() as { original: unknown }).original, null);
    const next = await s.generate();
    assert.ok(!(await (await s.read(next, '/api/status')).text()).includes(addr), '全部吊销后再生成，别名改变');
  } finally { await s.close(); }
});

test('只读令牌：期权收益超限返回 413 时保留已有账户别名，缩小后才记录成交编号', async () => {
  const fills = Array.from({ length: 3500 }, (_, i) => ({
    symbol: 'BTC-15NOV26-84000-P', side: 'Buy', orderId: `order-${i}`, orderLinkId: `link-${i}`, execId: `fill-${i}`,
    execPrice: 240, execQty: 1, execFee: 0.5, feeCurrency: 'USDC', execTime: 1794564000000 + i,
  }));
  let limit = fills.length;
  const unused = (): never => { throw new Error('unexpected options call'); };
  const s = await start({ extra: { options: {
    performance: () => ({ groups: [{ fills: fills.slice(0, limit) }] }),
    state: unused, market: unused, preview: unused, customPreview: unused, plan: unused, start: unused, stop: unused,
    autoOpen: unused, rfq: unused, rfqCreate: unused, rfqExecute: unused, rfqCancel: unused,
  } } });
  try {
    const token = await s.generate(['portfolio']);
    const account = (await (await s.read(token, '/api/oil/state')).json() as { accounts: { accountId: string }[] }).accounts[0]!.accountId;
    const lookup = async (alias: string) => (await (await s.sessionPost('/api/read-token/lookup', { alias })).json() as { original: string | null }).original;
    assert.equal(await lookup(account), 'gate-998877');
    const large = await s.read(token, '/api/options/performance', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(large.status, 413);
    assert.equal((await large.json() as { code: string }).code, 'too_large');
    assert.equal(await lookup(account), 'gate-998877');
    s.tokens!.flush();
    const { aliases } = JSON.parse(readFileSync(join(s.dir, READ_TOKEN_FILE), 'utf8')) as { aliases: [string, string][] };
    assert.ok(!aliases.some(([, original]) => /^(order|link|fill)-/.test(original)));
    limit = 1;
    const small = await s.read(token, '/api/options/performance');
    assert.equal(small.status, 200);
    const fill = (await small.json() as { groups: { fills: typeof fills }[] }).groups[0]!.fills[0]!;
    assert.equal(await lookup(fill.execId), 'fill-0');
    assert.equal(await lookup(fill.orderLinkId), 'link-0');
    assert.equal(await lookup(fill.orderId), 'order-0');
  } finally { await s.close(); }
});

test('只读令牌：直接打码仍可立即反查，吊销和换密钥后未提交的旧应答不写入别名表', t => {
  const tokens = createReadTokens({ dir: makeTempDir('tp-read-token-', t), log() {} });
  const first = tokens.generate(ALL), second = tokens.generate(ALL);
  const direct = tokens.redactor()!;
  const { account } = direct({ account: 'fixture-account' }) as { account: string };
  assert.equal(tokens.lookup(account), 'fixture-account');
  const pending = tokens.replyRedactor(first.id, '/api/options/state')!({ orderId: 'fixture-order' });
  const { orderId } = pending.value as { orderId: string };
  assert.equal(tokens.lookup(orderId), null);
  tokens.revoke(first.id);
  pending.commit();
  assert.equal(tokens.lookup(orderId), null);
  assert.equal(tokens.lookup(account), 'fixture-account');
  const old = tokens.replyRedactor(second.id, '/api/options/state')!;
  tokens.revoke();
  tokens.generate(ALL);
  old({ orderId: 'fixture-order' }).commit();
  direct({ account: 'fixture-account' });
  assert.equal(tokens.lookup(orderId), null);
  assert.equal(tokens.lookup(account), null);
});

test('只读令牌：每分钟 120 次之后 429，下一分钟恢复；应答超过 512 KiB 返回 413 不截断', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const big = 'x'.repeat(600 * 1024);
  const s = await start({ extra: { oil: { market: () => ({}), state: () => ({ big }), pnl: () => ({}) } } });
  try {
    const token = await s.generate();
    const large = await s.read(token, '/api/oil/state');
    assert.equal(large.status, 413);
    assert.equal((await large.json() as { code: string }).code, 'too_large');
    for (let i = 1; i < READ_TOKEN_PER_MINUTE; i += 1) assert.equal((await s.read(token, '/api/status')).status, 200, String(i));
    const limited = await s.read(token, '/api/status');
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as { code: string }).code, 'token_rate');
    clock.now += 60_000;
    assert.equal((await s.read(token, '/api/status')).status, 200);
    // One audit line per request, without the token; the page's count includes the refused ones.
    const audit = s.lines.filter(line => line.startsWith('只读令牌 '));
    assert.equal(audit.length, READ_TOKEN_PER_MINUTE + 2);
    assert.ok(audit.every(line => !line.includes(token)));
    assert.match(audit[0]!, /GET \/api\/oil\/state → 413/);
    assert.equal(s.tokens!.view().tokens[0]!.requests24h, READ_TOKEN_PER_MINUTE + 2);
  } finally { await s.close(); }
});

test('只读令牌：每个令牌同时最多 4 个请求在处理，全部令牌合计最多 8 个；每分钟 120 次按令牌分别计', t => {
  const tokens = createReadTokens({ dir: makeTempDir('tp-read-token-', t), now: () => 0, log: () => {} });
  const aSlots = Array.from({ length: READ_TOKEN_CONCURRENT }, () => tokens.admit('a'));
  assert.ok(aSlots.every(Boolean));
  assert.equal(tokens.admit('a'), null);
  aSlots[0]!();
  aSlots[0]!();
  const reacquired = tokens.admit('a');
  assert.ok(reacquired, '释放后可再进，重复释放不多算');
  const bSlots = Array.from({ length: READ_TOKEN_TOTAL_CONCURRENT - READ_TOKEN_CONCURRENT }, () => tokens.admit('b'));
  assert.ok(bSlots.every(Boolean), '另一个令牌有自己的额度');
  assert.equal(tokens.admit('c'), null, '合计达到全局并发上限');
  bSlots[0]!();
  const c1 = tokens.admit('c');
  assert.ok(c1);
  for (const rel of [...aSlots.slice(1), reacquired, ...bSlots.slice(1), c1]) rel!();
  for (let i = 0; i < READ_TOKEN_PER_MINUTE - (READ_TOKEN_CONCURRENT + 1); i += 1) tokens.admit('a')!();
  assert.equal(tokens.admit('a'), null, '令牌 a 这一分钟已用满');
  assert.ok(tokens.admit('d'), '令牌 d 不受影响');
});

test('只读令牌：文件只存摘要且为 600；吊销后立即 401；到期后 401；到期前 7 天与 1 天各提醒一次，重启不重复', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const token = await s.generate();
    const file = join(s.dir, READ_TOKEN_FILE);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(!readFileSync(file, 'utf8').includes(token.slice(4)), '文件里没有令牌明文');
    const view = (await (await fetch(`${s.base}/api/read-token`, { headers: { cookie: s.cookie } })).json() as { tokens: { state: string; expiresAt: number; warn: boolean }[] }).tokens[0]!;
    assert.equal(view.state, 'active');
    assert.equal(view.expiresAt, clock.now + READ_TOKEN_TTL_MS);
    assert.equal(view.warn, false);
    assert.deepEqual(s.tokens!.dueReminders(), []);
    clock.now = view.expiresAt - 7 * 86_400_000 + 1000;
    assert.equal(s.tokens!.view().tokens[0]!.warn, true);
    assert.equal(s.tokens!.dueReminders().length, 1);
    assert.deepEqual(s.tokens!.dueReminders(), []);
    // A restart reads the reminders already sent from the file.
    const restarted = createReadTokens({ dir: s.dir, now: () => clock.now, log: () => {} });
    assert.deepEqual(restarted.dueReminders(), []);
    clock.now = view.expiresAt - 86_400_000 + 1000;
    const last = restarted.dueReminders();
    assert.equal(last.length, 1);
    assert.match(last[0]!, /1 天内到期/);
    assert.deepEqual(createReadTokens({ dir: s.dir, now: () => clock.now, log: () => {} }).dueReminders(), []);
    clock.now = view.expiresAt;
    const expired = await s.read(token, '/api/status');
    assert.equal(expired.status, 401);
    assert.match((await expired.json() as { message: string }).message, /到期/);
    clock.now = Date.UTC(2026, 10, 19);
    const fresh = await s.generate();
    assert.equal((await s.read(fresh, '/api/status')).status, 200);
    assert.equal((await s.sessionPost('/api/read-token/revoke', { all: true })).status, 200);
    assert.equal((await s.read(fresh, '/api/status')).status, 401, '吊销立即生效');
    assert.throws(() => statSync(file), /ENOENT/);
  } finally { await s.close(); }
});

test('只读令牌：到期提醒交给通知后才标记已发，通知抛错时下次仍提醒（#71 同类路径）', () => withTempDir('tp-read-token-', dir => {
  const at = { now: Date.UTC(2026, 10, 19) };
  const open = () => createReadTokens({ dir, now: () => at.now, log: () => {} });
    open().generate(ALL);
    at.now += READ_TOKEN_TTL_MS - 7 * 86_400_000 + 1000;
    assert.throws(() => open().dueReminders(() => { throw new Error('database is locked'); }), /database is locked/);
    const sent: string[] = [];
    assert.equal(open().dueReminders(text => sent.push(text)).length, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /7 天内到期/);
    assert.deepEqual(open().dueReminders(text => sent.push(text)), []);
    assert.equal(sent.length, 1);
}));

test('只读令牌：生成与吊销只接受会话与请求标记；令牌文件损坏时不接受任何令牌并在页面说明', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    assert.equal((await fetch(`${s.base}/api/read-token/generate`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${s.base}/api/read-token/generate`, { method: 'POST', headers: { cookie: s.cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const token = await s.generate();
    writeFileSync(join(s.dir, READ_TOKEN_FILE), '{"version":1}');
    const broken = createReadTokens({ dir: s.dir, now: () => clock.now, log: () => {} });
    assert.deepEqual(broken.check(token), { ok: false, reason: 'none' });
    assert.match(broken.view().error ?? '', /格式无效/);
  } finally { await s.close(); }
});

test('打码：DEX 自编号在字段、待核对事件和服务日志使用同一别名，保留运行序号与金额', () => {
  const seen = new Map<string, string>(), redact = createRedactor(Buffer.alloc(32, 7), (alias, original) => seen.set(alias, original));
  const id = 2 ** 46 + 5, hex = '0X' + id.toString(16).toUpperCase().padStart(32, '0'), hash = 'ada0fa67cb648000';
  const probe = redact({ clientId: id, cloid: hex, client_order_indexes: [id], seq: 5, marketId: 11, quantity: 1.25, accountHash: hash },
    '/api/varlighter/order-bench') as { clientId: string; accountHash: string };
  assert.match(probe.clientId, /^acct-[0-9a-f]{8}$/);
  assert.equal(seen.get(probe.clientId), String(id));
  assert.deepEqual(probe, { clientId: probe.clientId, cloid: probe.clientId, client_order_indexes: [probe.clientId], seq: 5, marketId: 11, quantity: 1.25, accountHash: probe.accountHash });
  const diagnostic = `第 5 笔 seq=5 clientId=${id} ${hex}，遗留未决单 #${id}，订单 ${id}，原账户指纹 ${hash}`;
  assert.deepEqual(redact({ text: diagnostic }, '/api/logs'),
    { text: `第 5 笔 seq=5 clientId=${probe.clientId} ${probe.clientId}，遗留未决单 #${probe.clientId}，订单 ${probe.clientId}，原账户指纹 ${probe.accountHash}` });
  assert.deepEqual(redact({ key: 'orderbench:pending:' + id, reasons: ['待核对起号 ' + id] }, '/api/varlighter/state'),
    { key: 'orderbench:pending:' + probe.clientId, reasons: ['待核对起号 ' + probe.clientId] });
  const direct = redact({ fills: [{ oid: id, cloid: null }, { oid: id + 1, cloid: hex }] }, '/api/varlighter/entropy-cost') as
    { fills: { oid: string; cloid: string | null }[] };
  assert.deepEqual(direct.fills[0], { oid: probe.clientId, cloid: null });
  const linked = direct.fills[1]!;
  assert.equal(linked.cloid, probe.clientId);
  assert.equal(seen.get(linked.oid), String(id + 1));
  const article = { link: 'https://news.invalid/item/' + hex + '?clientId=15', marketId: 23, seq: 15 };
  assert.deepEqual(redact(article, '/api/news'), article);
});

test('打码：字段名不分大小写与下划线；地址类字段里的地址与别处同一别名；数组逐项处理，对象按普通对象处理', () => {
  const seen = new Map<string, string>();
  const redact = createRedactor(Buffer.alloc(32, 7), (alias, original) => seen.set(alias, original));
  const out = redact({ Sub_Account_ID: 7, wallet: ADDRESS, addresses: [ADDRESS, 'abc'], text: `see ${ADDRESS}`, signers: { a: 1 }, at: new Date(0), price: '1.25', label: 'xau' }) as Record<string, unknown>;
  assert.match(String(out.Sub_Account_ID), /^acct-/);
  assert.equal(out.wallet, (out.addresses as string[])[0]);
  assert.equal(out.text, `see ${out.wallet}`);
  assert.match((out.addresses as string[])[1]!, /^acct-/);
  assert.equal((out.signers as Record<string, unknown>).a, 1, '标识字段下的对象按普通对象处理');
  assert.equal(out.at, '1970-01-01T00:00:00.000Z');
  assert.equal(out.price, '1.25');
  assert.equal(out.label, 'xau');
  const article = 'https://eqn.news/main/1234';
  const details = redact({ text: '失败 https://example.test/private 来自 192.0.2.7、2001:db8::8 vr-token=example vr-ll-token=ll_secret vr-ll-token-0x440d2cff632c3211000000000000000000000001=ll_addr', link: article });
  assert.deepEqual(details, { text: '失败 [URL] 来自 [IP]、[IP] vr-token=[隐藏] vr-ll-token=[隐藏] vr-ll-token=[隐藏]', link: article });
  const words = redact({ text: '子账户 50000 USDT 已划转；UID 88776655 已暂停；账户 1234567 的余额 12.5%', users: 3, user: 123456 }) as Record<string, unknown>;
  assert.match(String(words.text), /^子账户 50000 USDT 已划转；UID acct-[0-9a-f]{8} 已暂停；账户 acct-[0-9a-f]{8} 的余额/, '数字后跟单位是金额，不打码');
  assert.equal(words.users, 3, '计数字段的数字不打码');
  for (const text of ['UID 88776655, not configured', 'account 12345678.', 'uid=12345678.', 'Binance account 12345678 USDT-M', 'UID 1234567 U本位', '子账户 12345678 个人', 'account 12345678 BTCUSDT', 'UID 12345678 次日'])
    assert.ok(!(redact({ text }) as { text: string }).text.includes(/\d{5,}/.exec(text)![0]), text);
  assert.equal((redact({ text: '账户 12345678.5 USDT，UID 1,234,567 元' }) as { text: string }).text, '账户 12345678.5 USDT，UID 1,234,567 元', '小数与千分位是金额');
  const idx = redact({ accountIndex: 998877, account_index: '998877', marketIndex: 7, market_index: 8, apiKeyIndex: 5, api_key_index: 6 }) as Record<string, unknown>;
  assert.match(String(idx.accountIndex), /^acct-/);
  assert.equal(idx.account_index, idx.accountIndex);
  assert.deepEqual([idx.marketIndex, idx.market_index, idx.apiKeyIndex, idx.api_key_index], [7, 8, 5, 6]);
  assert.match(String(words.user), /^acct-/);
  assert.equal(seen.get(String(out.wallet)), ADDRESS);
  assert.ok(identifierField('walletAddress') && identifierField('sub-account-id') && identifierField('accountIndex') && !identifierField('pairId'));
});

// Identifier-named fields known to hold a count, not an id; any other number under an identifier field counts as an original.
const COUNT_FIELDS = new Set(['users', 'signers', 'addresses']);
/** Every original a masked answer must not carry: values under identifier fields and 0x runs, from the session's answer. */
function originals(value: unknown, field = '', out = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    for (const run of value.match(/0x[0-9a-fA-F]{40,}/g) ?? []) out.add(run);
    if (identifierField(field) && value.length >= 4) out.add(value);
  } else if (typeof value === 'number' && identifierField(field) && !COUNT_FIELDS.has(field) && String(value).length >= 4) out.add(String(value));
  else if (Array.isArray(value)) for (const item of value) originals(item, field, out);
  else if (value !== null && typeof value === 'object') for (const [name, item] of Object.entries(value)) { originals(name, '', out); originals(item, name, out); }
  return out;
}

const UPDATE: UpdateView = {
  current: { version: '0.69.0', commit: 'abc1234', packaged: true },
  latest: { version: '0.69.1', name: 'v0.69.1', notes: '更新说明：发布说明正文', publishedAt: '2026-11-19T00:00:00Z', url: 'https://github.com/example/releases/v0.69.1' },
  checkedAt: 1, checking: false, error: null, retryAt: null, manualAt: 0, available: true, enabled: true,
  pending: { id: 'req-1', version: '0.69.1', at: 2, stale: false },
  job: { id: 'job-1', version: '0.69.1', from: '0.69.0', startedAt: 3, at: 4, phase: 'running', step: 'install', message: '正在安装 /home/svc-trader', output: ['/home/svc-trader/trading-platform/data 已备份'] },
};

test('只读令牌：执行器状态、划转、ADL 用真实视图读取，应答里没有会话应答中的任何标识原值；在线更新只给投影', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start({ extra: { update: { status: () => structuredClone(UPDATE), check: async () => ({}), apply: () => ({}) } } });
  const realFetch = globalThis.fetch;
  try {
    const token = await s.generate();
    // The executor's own state (accounts, jobs) and the modules wired here, through the real views.
    const checked = new Set<string>();
    for (const path of ['/api/state', '/api/status', '/api/logs', '/api/oil/state']) {
      const session = await realFetch(s.base + path, { headers: { cookie: s.cookie } });
      const masked = await s.read(token, path);
      assert.equal(masked.status, session.status, path);
      const plain = await session.text(), text = await masked.text();
      if (session.headers.get('content-type')?.includes('json')) for (const original of originals(JSON.parse(plain))) { checked.add(`${path} ${original}`); assert.ok(!text.includes(original), `${path} 含原值 ${original}`); }
      assert.doesNotMatch(text, HEX_RUN, path);
    }
    assert.ok([...checked].some(item => item.startsWith('/api/state ')), `执行器状态里的账户标识也核对过：${[...checked].join('；')}`);
    // The update status: versions, state and times only; no install output, message, notes or links.
    const update = await (await s.read(token, '/api/update')).json() as Record<string, unknown>;
    assert.deepEqual(update, {
      current: { version: '0.69.0', commit: 'abc1234', packaged: true }, latest: { version: '0.69.1', publishedAt: '2026-11-19T00:00:00Z' },
      checkedAt: 1, checking: false, checkFailed: false, available: true, enabled: true, pending: { version: '0.69.1', at: 2, stale: false },
      job: { version: '0.69.1', from: '0.69.0', startedAt: 3, at: 4, phase: 'running', step: 'install', installed: null, stale: false },
    });
    assert.match(await (await realFetch(`${s.base}/api/update`, { headers: { cookie: s.cookie } })).text(), /svc-trader/, '会话仍看到完整内容');
  } finally {
    await s.close();
  }
});


test('只读令牌范围：范围外的接口 403 token_scope 并写明范围；/api/read-token/self 只答令牌本身，会话 404', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const system = await s.generate(['system'], '只看系统');
    assert.equal((await s.read(system, '/api/status')).status, 200);
    for (const [path, scope] of [['/api/state', 'portfolio'], ['/api/news', 'public'], ['/api/oil/state', 'portfolio'], ['/api/asset/positions', 'portfolio']] as const) {
      const refused = await s.read(system, path);
      assert.equal(refused.status, 403, path);
      const body = await refused.json() as { code: string; scope: string; message: string };
      assert.deepEqual([body.code, body.scope], ['token_scope', scope], path);
      assert.match(body.message, new RegExp(scope));
      assert.equal(readTokenScope(new URL(path, 'http://x')), scope);
    }
    const asset = await s.read(system, '/api/asset/state');
    assert.equal(asset.status, 403, '资产账本不在任何范围');
    assert.equal((await asset.json() as { code: string }).code, 'read_only');
    const self = await s.read(system, '/api/read-token/self');
    assert.equal(self.status, 200);
    const body = await self.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['expiresAt', 'id', 'limits', 'name', 'scopes']);
    assert.deepEqual([body.name, body.scopes, body.expiresAt], ['只看系统', ['system'], clock.now + READ_TOKEN_TTL_MS]);
    assert.equal((await s.read(system, '/api/read-token/self?x=1')).status, 403, '带查询参数不放行');
    assert.equal((await fetch(`${s.base}/api/read-token/self`, { headers: { cookie: s.cookie } })).status, 404, '会话没有这个接口');
    assert.equal((await fetch(`${s.base}/api/read-token/self`)).status, 401);
    assert.equal((await s.read(`tpr_${'Q'.repeat(43)}`, '/api/read-token/self')).status, 401);
    assert.equal(readTokenScope(new URL('/api/asset/state', 'http://x')), null);
    assert.ok(READ_TOKEN_ROUTES.every(route => READ_SCOPES.includes(route.scope)));
  } finally { await s.close(); }
});

test('只读令牌：最多 8 个，第 9 个 409；名称与范围逐项校验 400；吊销单个只影响它，未知编号 404', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    assert.equal((await s.sessionPost('/api/read-token/generate', {})).status, 400);
    for (const body of [{ name: '', scopes: ['public'] }, { name: 'x'.repeat(41), scopes: ['public'] }, { name: 'a\nb', scopes: ['public'] }, { name: 'a', scopes: [] }, { name: 'a', scopes: ['asset'] }, { name: 'a', scopes: 'public' }]) {
      const response = await s.sessionPost('/api/read-token/generate', body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal((await response.json() as { code: string }).code, 'token_input');
    }
    const tokens: string[] = [];
    for (let i = 0; i < READ_TOKEN_MAX; i += 1) tokens.push(await s.generate(['public'], `客户端 ${i}`));
    const ninth = await s.sessionPost('/api/read-token/generate', { name: '第九个', scopes: ['public'] });
    assert.equal(ninth.status, 409);
    assert.equal((await ninth.json() as { code: string }).code, 'token_limit');
    const listed = s.tokens!.view().tokens;
    assert.equal(listed.length, READ_TOKEN_MAX);
    assert.equal(new Set(listed.map(token => token.id)).size, READ_TOKEN_MAX);
    assert.equal((await s.sessionPost('/api/read-token/revoke', { id: listed[2]!.id })).status, 200);
    assert.equal((await s.read(tokens[2]!, '/api/read-token/self')).status, 401, '吊销的立即失效');
    assert.equal((await s.read(tokens[3]!, '/api/read-token/self')).status, 200, '其余不受影响');
    assert.equal(s.tokens!.view().tokens.length, READ_TOKEN_MAX - 1);
    assert.equal((await s.sessionPost('/api/read-token/revoke', { id: listed[2]!.id })).status, 404);
    assert.equal((await s.sessionPost('/api/read-token/revoke', { id: '../x' })).status, 400);
    assert.equal((await s.sessionPost('/api/read-token/generate', { name: '补上', scopes: ['public'] })).status, 200, '吊销一个后可再生成');
    assert.ok(s.lines.some(line => line.includes(`编号 ${listed[2]!.id}（客户端 2）`)));
  } finally { await s.close(); }
});

test('只读令牌：版本 1 的文件读作一个名为 MCP、三个范围都有的令牌，编号、日期、密钥与别名不变，下次写入改为版本 2', () => withTempDir('tp-read-token-', dir => {
  const at = { now: Date.UTC(2026, 10, 19) };
  const open = () => createReadTokens({ dir, now: () => at.now, log: () => {} });
    const { token } = open().generate({ name: '临时', scopes: ['public'] });
    const file = join(dir, READ_TOKEN_FILE);
    const v2 = JSON.parse(readFileSync(file, 'utf8')) as { redactKey: string; tokens: Record<string, unknown>[] };
    const { name: _name, scopes: _scopes, ...single } = v2.tokens[0]!;
    writeFileSync(file, JSON.stringify({ version: 1, redactKey: v2.redactKey, aliases: [['addr-00000001', ADDRESS]], ...single }), { mode: 0o600 });
    const tokens = open();
    assert.deepEqual(tokens.check(token), { ok: true, id: single.id, name: 'MCP', scopes: [...READ_SCOPES] });
    assert.equal(tokens.lookup('addr-00000001'), ADDRESS);
    assert.deepEqual(tokens.view().tokens.map(item => [item.id, item.createdAt, item.expiresAt]), [[single.id, single.createdAt, single.expiresAt]]);
    tokens.generate({ name: '第二个', scopes: ['system'] });
    const written = JSON.parse(readFileSync(file, 'utf8')) as { version: number; redactKey: string; tokens: { name: string }[] };
    assert.equal(written.version, 2);
    assert.equal(written.redactKey, v2.redactKey, '密钥不变，别名一致');
    assert.deepEqual(written.tokens.map(item => item.name), ['MCP', '第二个']);
    writeFileSync(file, JSON.stringify({ version: 3, redactKey: v2.redactKey, aliases: [], tokens: [] }), { mode: 0o600 });
    assert.match(open().view().error ?? '', /格式无效/);
}));

test('只读令牌：全部吊销后别名与密钥一起换掉；令牌文件被外部删除后下一次请求就 401，统计不写回文件', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const file = join(s.dir, READ_TOKEN_FILE);
    const keyOf = () => (JSON.parse(readFileSync(file, 'utf8')) as { redactKey: string }).redactKey;
    const first = await s.generate(['system'], '甲');
    const key = keyOf();
    await s.generate(['public'], '乙');
    assert.equal(keyOf(), key, '再生成不换密钥');
    assert.equal((await s.sessionPost('/api/read-token/revoke', { all: true })).status, 200);
    assert.deepEqual(s.tokens!.view().tokens, []);
    const third = await s.generate(['system'], '丙');
    assert.notEqual(keyOf(), key, '全部吊销后再生成换密钥');
    assert.equal((await s.read(first, '/api/status')).status, 401);
    assert.equal((await s.read(third, '/api/status')).status, 200);
    rmSync(file);
    assert.equal((await s.read(third, '/api/status')).status, 401, '删除文件即全部吊销');
    s.tokens!.flush();
    assert.throws(() => statSync(file), /ENOENT/, '不写回');
    assert.deepEqual(s.tokens!.view().tokens, []);
    assert.ok(s.lines.some(line => line.includes('文件已被删除')));
  } finally { await s.close(); }
});

test('密码更新清理后重启，旧只读令牌持续返回 401，统计刷新保留空状态', async t => {
  const dir = makeTempDir('tp-revocation-', t);
  const file = join(dir, READ_TOKEN_FILE);
  const old = await start({ dataDir: dir });
  let token: string;
  try {
    token = await old.generate(['system']);
    const response = await old.read(token, '/api/status');
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    old.tokens!.flush();
  } finally { await old.close(); }
  // After the installer confirms activation it removes the file. The new writer may already have loaded it.
  const restarted = await start({ dataDir: dir });
  try {
    rmSync(file);
    const response = await restarted.read(token, '/api/status');
    assert.equal(response.status, 401);
    assert.equal((await response.json() as { code: string }).code, 'token');
    restarted.tokens!.flush();
    assert.deepEqual(restarted.tokens!.view().tokens, []);
    assert.equal(existsSync(file), false);
  } finally { await restarted.close(); }
});

test('只读令牌：到期提醒按令牌分别发，文字写明名称与编号', () => withTempDir('tp-read-token-', dir => {
  const start0 = Date.UTC(2026, 10, 19);
  const at = { now: start0 };
  const open = () => createReadTokens({ dir, now: () => at.now, log: () => {} });
    const a = open().generate({ name: '甲', scopes: ['public'] });
    at.now += 10 * 86_400_000;
    const b = open().generate({ name: '乙', scopes: ['system'] });
    at.now = start0 + READ_TOKEN_TTL_MS - 7 * 86_400_000 + 1000;
    const firstRound = open().dueReminders();
    assert.equal(firstRound.length, 1);
    assert.match(firstRound[0]!, new RegExp(`「甲」（编号 ${a.id}）将在 7 天内到期`));
    at.now += 10 * 86_400_000;
    const second = open().dueReminders();
    assert.equal(second.length, 1, '甲已到期不再提醒，乙到了 7 天');
    assert.match(second[0]!, new RegExp(`「乙」（编号 ${b.id}）`));
    assert.deepEqual(open().dueReminders(), []);
}));

test('只读令牌：文件被外部删除后，不经令牌请求直接生成、逐个吊销或看列表，都不把旧令牌写回；到期提醒不再发', () => withTempDir('tp-read-token-', dir => {
  const at = { now: Date.UTC(2026, 10, 19) };
  const lines: string[] = [];
  const tokens = createReadTokens({ dir, now: () => at.now, log: line => lines.push(line) });
    const file = join(dir, READ_TOKEN_FILE);
    const old = tokens.generate({ name: '旧', scopes: ['system'] });
    const oldKey = (JSON.parse(readFileSync(file, 'utf8')) as { redactKey: string }).redactKey;
    rmSync(file);
    assert.deepEqual(tokens.view().tokens, [], '列表随之清空');
    const fresh = tokens.generate({ name: '新', scopes: ['system'] });
    const written = JSON.parse(readFileSync(file, 'utf8')) as { redactKey: string; tokens: { id: string }[] };
    assert.deepEqual(written.tokens.map(token => token.id), [fresh.id], '文件里只有新令牌');
    assert.notEqual(written.redactKey, oldKey, '新密钥');
    assert.deepEqual(tokens.check(old.token), { ok: false, reason: 'invalid' });
    assert.equal(tokens.check(fresh.token).ok, true);
    rmSync(file);
    assert.throws(() => tokens.revoke(fresh.id), /没有编号/, '删除后逐个吊销不写回');
    assert.throws(() => statSync(file), /ENOENT/);
    const again = createReadTokens({ dir, now: () => at.now, log: () => {} });
    again.generate({ name: '甲', scopes: ['public'] });
    rmSync(file);
    at.now += READ_TOKEN_TTL_MS - 86_400_000 + 1000;
    assert.deepEqual(again.dueReminders(() => assert.fail('已吊销的令牌不提醒')), []);
    assert.throws(() => statSync(file), /ENOENT/);
    assert.ok(lines.some(line => line.includes('文件已被删除')));
}));

test('改密码的清理待确认时旧进程和重新打开的 HTTP 服务均进入吊销状态，重试后可重新签发', async t => {
  const dir = makeTempDir('tp-password-generation-');
  const old = await start({ dataDir: dir });
  const token = await old.generate(['system']);
  assert.equal((await old.read(token, '/api/read-token/self')).status, 200);
  const witness = join(dir, '.read-token-start-pending');
  writeFileSync(witness, '');
  const cold = await start({ dataDir: dir });
  t.after(async () => { await cold.close(); await old.close(); removeTempDir(dir); });
  for (const service of [old, cold]) {
    assert.equal((await service.read(token, '/api/read-token/self')).status, 401);
    assert.equal((await service.sessionPost('/api/read-token/generate', ALL)).status, 409);
    assert.deepEqual(service.tokens!.view().tokens, []);
  }
  rmSync(join(dir, READ_TOKEN_FILE)); rmSync(witness);
  const fresh = await cold.generate(['system']);
  assert.equal((await cold.read(fresh, '/api/read-token/self')).status, 200);
  assert.equal((await old.read(token, '/api/read-token/self')).status, 401);
});

test('只读令牌：没有 portfolio 的令牌读 /api/status 只得到运行状态，不含飞书消息原文与账户行情流；日志属于 portfolio', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const system = await s.generate(['system'], '运维');
    const full = await s.generate(READ_SCOPES, '分析');
    const narrow = await (await s.read(system, '/api/status')).json() as Record<string, unknown>;
    const wide = await (await s.read(full, '/api/status')).text();
    assert.match(wide, /已暂停/, '有 portfolio 时照旧');
    const text = JSON.stringify(narrow);
    assert.doesNotMatch(text, /已暂停|streams|wallet|nested|recent|LOOP-ERROR-TEXT|MONITOR-SUMMARY-TEXT|PERP-SUMMARY-TEXT/);
    for (const marker of ['LOOP-ERROR-TEXT', 'MONITOR-SUMMARY-TEXT', 'PERP-SUMMARY-TEXT']) assert.match(wide, new RegExp(marker));
    assert.deepEqual(Object.keys(narrow).sort(), ['dependencies', 'feishu', 'health', 'monitor', 'omitted']);
    assert.deepEqual(narrow.health, { startedAt: 1, loops: [{ name: 'jobs', lastOkAt: 2, failures: 1, lastErrorAt: 3 }] });
    assert.deepEqual(narrow.dependencies, { level: 'ok', incidents: [] });
    assert.deepEqual(narrow.monitor, { available: true, error: null });
    assert.deepEqual(narrow.feishu, { configured: true });
    for (const path of ['/api/logs', '/api/logs/problems']) {
      const refused = await s.read(system, path);
      assert.equal(refused.status, 403, path);
      assert.equal((await refused.json() as { scope: string }).scope, 'portfolio');
      assert.equal((await s.read(full, path)).status, 200, path);
    }
  } finally { await s.close(); }
});

test('只读令牌：/api/read-token/self 返回 limits 且受每分钟 120 次限额；吊销全部要显式 all，空的请求体 400', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start();
  try {
    const token = await s.generate(['public'], '甲');
    const first = await s.read(token, '/api/read-token/self');
    assert.equal(first.status, 200);
    const selfBody = await first.json() as { limits: { perMinute: number; bulkPerMinute: number; concurrent: number } };
    assert.deepEqual(selfBody.limits, { perMinute: READ_TOKEN_PER_MINUTE, bulkPerMinute: READ_TOKEN_BULK_PER_MINUTE, concurrent: READ_TOKEN_CONCURRENT });
    for (let i = 1; i < READ_TOKEN_PER_MINUTE; i += 1) assert.equal((await s.read(token, '/api/read-token/self')).status, 200);
    assert.equal((await s.read(token, '/api/read-token/self')).status, 429);
    for (const body of [{}, { all: false }, { all: true, id: s.tokens!.view().tokens[0]!.id }, { all: 'yes' }]) {
      assert.equal((await s.sessionPost('/api/read-token/revoke', body)).status, 400, JSON.stringify(body));
    }
    assert.equal(s.tokens!.view().tokens.length, 1, '都没有吊销');
    assert.equal((await s.sessionPost('/api/read-token/revoke', { all: true })).status, 200);
    assert.deepEqual(s.tokens!.view().tokens, []);
  } finally { await s.close(); }
});

test('只读令牌：system 状态投影对各种 health 形状都不带出循环报错原文，不认识的顶层字段不给', () => {
  for (const health of [undefined, null, 'x', { loops: { jobs: { lastError: 'SECRET' } } }, { loops: [null, 1, { name: 'jobs', lastError: 'SECRET', failures: 2 }] }]) {
    const view = readTokenSystemStatus({ health, extra: 'SECRET', feishu: { configured: true, recent: [{ text: 'SECRET' }] } });
    assert.doesNotMatch(JSON.stringify(view), /SECRET/, JSON.stringify(health));
  }
  assert.deepEqual(readTokenSystemStatus({ health: { loops: [null, 1, { name: 'jobs', lastError: 'x', failures: 2 }] } }).health, { loops: [null, 1, { name: 'jobs', failures: 2 }] });
  assert.equal(readTokenSystemStatus({}).health, null);
});

test('只读令牌：打码覆盖 problem 与 note；system 范围从 /api/status 与 /api/host 剥离账户行情流', async () => {
  const redact = createRedactor(Buffer.alloc(32, 9));
  const masked = redact({
    text: `主路径 ${ADDRESS}`,
    problem: `异常 ${ADDRESS}`,
    note: `备注 ${ADDRESS_UPPER}`,
    reasons: [`阻断 https://e.local/r 10.0.0.6 ${ADDRESS}`, '正常统计'],
  }) as { text: string; problem: string; note: string; reasons: string[] };
  assert.match(masked.problem, /addr-/);
  assert.equal(masked.problem.replace('异常 ', ''), masked.text.replace('主路径 ', ''));
  assert.equal(masked.note.replace('备注 ', ''), masked.text.replace('主路径 ', ''));
  assert.doesNotMatch(masked.reasons[0]!, /https?:\/\/|10\.0\.0\.6/);
  assert.match(masked.reasons[0]!, /addr-/);
  assert.equal(masked.reasons[1], '正常统计');

  const filteredStatus = readTokenSystemStatus({
    dependencies: {
      level: 'degraded',
      incidents: [
        { key: 'stream:aster-1', summary: 'ACCOUNT-SECRET' },
        { key: 'market:binance', summary: '行情断线' },
      ],
    },
  });
  assert.deepEqual(filteredStatus.dependencies, {
    level: 'degraded',
    incidents: [{ key: 'market:binance', summary: '行情断线' }],
  });

  assert.deepEqual(
    readTokenHostView({
      host: 'srv1',
      connections: [{ id: 'streams', label: 'SECRET-STREAM' }, { id: 'market', label: 'ok' }],
    }),
    { host: 'srv1', connections: [{ id: 'market', label: 'ok' }] },
  );

  clock.now = Date.UTC(2026, 10, 19);
  const s = await start({
    extra: {
      host: async () => ({
        cpu: 0.2,
        connections: [{ id: 'streams', detail: 'ACC-STREAM-SECRET' }, { id: 'okx', detail: 'ok' }],
      }),
    },
  });
  try {
    const system = await s.generate(['system'], '运维');
    const full = await s.generate(READ_SCOPES, '分析');
    const sysHost = await (await s.read(system, '/api/host')).json() as { connections: { id: string }[] };
    const fullHost = await (await s.read(full, '/api/host')).json() as { connections: { id: string }[] };
    assert.deepEqual(sysHost.connections.map(row => row.id), ['okx']);
    assert.deepEqual(fullHost.connections.map(row => row.id), ['streams', 'okx']);
  } finally { await s.close(); }

  // varlighter 只读路由与 portfolio 范围、脱敏及零外网请求的端到端校验：
  const vl = await start({
    extra: {
      varlighter: {
        page: async req => req.path === 'live'
          ? { status: 200, body: { settings: { on: true }, accountIndex: 123456, wallet: ADDRESS, positions: [{ id: 'l-1', symbol: 'lighter:NVDA|entropy:NVDA', orders: [{ role: 'openA', confirmSource: 'ws' }] }] } }
          : req.path === 'entropy-cost'
            ? {
                status: 200,
                body: {
                  configured: true,
                  account: 'entropy_scalp',
                  accounts: { entropy: true, entropy_scalp: true },
                  wallet: ADDRESS,
                  accountIndex: 123456,
                  byAccount: {
                    entropy: { configured: true, summary: { fills: 1 } },
                    entropy_scalp: { configured: true, summary: { fills: 2 } },
                  },
                  fills: [{ account: 'entropy_scalp', tid: 1, cloid: HASH, coin: 'io:NVDA', note: ADDRESS }],
                },
              }
            : req.path === 'accounts'
              ? {
                  status: 200,
                  body: {
                    keysProblem: '读取 https://api.example.com/secret?k=1 失败 10.0.0.8',
                    signerProblem: '主机 192.168.1.9 无签名器',
                    accountIndex: 123456,
                    wallet: ADDRESS,
                    venues: [{ venue: 'entropy', tradesError: 'http://10.0.0.2:9000/err', fundingError: 'http://10.0.0.3/f', pnlError: '10.0.0.4:80' }],
                    trades: [{ id: `entropy:${HASH}:1:buy:1`, venue: 'entropy', symbol: 'NVDA' }],
                    funding: [{ id: `entropy-f:${HASH}:io:NVDA:2`, venue: 'entropy', symbol: 'NVDA' }],
                    liveTrades: [{ id: 'p-1', status: 'closed', blocker: 'http://10.0.0.6/b', orders: [{ role: 'openA', status: '拒单 https://proxy.internal/x 10.0.0.7' }] }],
                    halt: 'http://10.0.0.9/halt',
                  },
                }
              : req.path === 'lead'
                ? { status: 200, body: { watchers: [{ symbol: 'NVDA' }], note: ADDRESS, status: 'ok' } }
                : req.path === 'lead/analyze'
                  ? { status: 200, body: { symbol: 'NVDA', eventCount: 1, wallet: ADDRESS } }
                  : req.path === 'order-bench'
                    ? { status: 200, body: { history: [{ status: 'completed', probes: [{ status: '异常 https://e.local/p 10.0.0.5' }] }], active: null, wallet: ADDRESS, accountIndex: 123456, keysProblem: 'http://10.0.0.5/k', venues: [{ venue: 'entropy', venueProblem: 'ws://192.168.0.1/ws' }] } }
                    : req.path === 'scalp'
                      ? {
                        status: 200,
                        body: {
                          config: { on: false },
                          presets: [],
                          wallet: ADDRESS,
                          accountHash: HASH,
                          accountIndex: 123456,
                          positions: [{ id: 'p1', accountHash: HASH, note: '异常 https://e.local/p 10.0.0.5' }],
                          trades: [{ id: 't1', pairKey: 'lighter:SNDK|entropy:SNDK', orders: [{ clientId: 1, status: 'ws://192.168.0.1/ws' }] }],
                          events: [{ id: 1, message: `账户 ${ADDRESS} 触发 http://10.0.0.5/k` }],
                          candidates: [],
                        },
                      }
                      : req.path === 'scalp/telemetry'
                        ? {
                          status: 200,
                          body: {
                            now: 1_000,
                            hours: 24,
                            from: 0,
                            to: 1_000,
                            retentionDays: 14,
                            symbol: null,
                            telemetrySince: 0,
                            earliestOrderAt: 500,
                            ordersShown: 1,
                            ordersTotal: 1,
                            summary: { sent: 1, filled: 0, iocMiss: 0, otherZero: 1 },
                            link: {},
                            orders: [{ clientId: 1, pairKey: 'binance:NVDAUSDT|entropy:NVDA', status: `拒单 https://e.local/err 10.0.0.8 ${ADDRESS}` }],
                          },
                        }
                      : req.path === 'scalp/profit'
                        ? {
                          status: 200,
                          body: {
                            now: 1_000,
                            hours: 168,
                            from: 0,
                            to: 1_000,
                            retentionDays: 90,
                            symbol: null,
                            tradesSince: 0,
                            earliestTradeAt: 500,
                            tradesTotal: 1,
                            pointsShown: 1,
                            downsampled: false,
                            availablePairs: ['binance:NVDAUSDT|entropy:NVDA'],
                            summary: { trades: 1, wins: 1, netUsd: 1.0 },
                            points: [{ t: 500, cumTrades: 1, count: 1, cumNetUsd: 1.0, cumNetBeforeRebateUsd: 0.9, drawdownNetUsd: 0, drawdownBeforeRebateUsd: 0 }],
                          },
                        }
                      : req.path === 'arb'
                        ? {
                          status: 200,
                          body: {
                            config: { enabled: true, pairs: ['xyz:SKHX|entropy:SKHX'] },
                            liveHalt: `停机 https://e.local/halt 10.0.0.5 ${ADDRESS}`,
                            wallet: ADDRESS,
                            accountIndex: 123456,
                            candidates: [{ key: 'xyz:SKHX|entropy:SKHX', closeReason: 'revert', adaptive: { blockedReason: '阻断 https://e.local/r 10.0.0.6', reasons: ['阻断 https://e.local/r 10.0.0.6', '正常统计'] }, gate: { blocker: `账号 ${HASH}` } }],
                          },
                        }
                        : req.path === 'arb/history'
                          ? {
                            status: 200,
                            body: {
                              symbol: 'xyz:SKHX|entropy:SKHX',
                              note: `因果回放 https://e.local/h 10.0.0.5 ${ADDRESS}`,
                              wallet: ADDRESS,
                              points: [],
                            },
                          }
                          : { status: 404, body: { code: 'not_found' } },
      },
    },
  });
  try {
    const sysToken = await vl.generate(['system'], '系统');
    const portToken = await vl.generate(['portfolio'], '组合');
    for (const p of [
      '/api/varlighter/live',
      '/api/varlighter/scalp',
      '/api/varlighter/scalp/telemetry?hours=24&limit=40',
      '/api/varlighter/scalp/profit?hours=168&points=300',
      '/api/varlighter/arb',
      '/api/varlighter/arb/history?symbol=xyz%3ASKHX%7Centropy%3ASKHX&hours=24&points=0',
      '/api/varlighter/accounts?trades=5&points=0&live=1',
      '/api/varlighter/accounts?venue=entropy&trades=1&funding=1',
      '/api/varlighter/entropy-cost?from=0&limit=10',
      '/api/varlighter/lead?compact=1',
      '/api/varlighter/lead/analyze?symbol=NVDA&hours=6&events=30&series=0',
      '/api/varlighter/order-bench',
    ]) {
      const denied = await vl.read(sysToken, p);
      assert.equal(denied.status, 403, p);
      assert.equal((await denied.json() as { code: string }).code, 'token_scope');
      const ok = await vl.read(portToken, p);
      assert.equal(ok.status, 200, p);
      const bodyText = await ok.text();
      assert.ok(!bodyText.includes('123456') && !bodyText.includes(ADDRESS) && !bodyText.includes(HASH), `${p} 应答已脱敏`);
      assert.doesNotMatch(bodyText, /https?:\/\/|wss?:\/\/|10\.0\.0\.|192\.168\./, `${p} 诊断 URL/IP 已脱敏`);
      if (p.includes('lead?')) assert.equal((JSON.parse(bodyText) as { status: string }).status, 'ok', '正常枚举 status 保留');
      if (p === '/api/varlighter/arb') assert.equal((JSON.parse(bodyText) as { candidates: { closeReason: string }[] }).candidates[0]!.closeReason, 'revert', '正常枚举 closeReason 保留');
      if (p.includes('entropy-cost')) {
        const parsedCost = JSON.parse(bodyText) as { account: string; fills: { account: string }[] };
        assert.equal(parsedCost.account, 'entropy_scalp', '槽位枚举 account 保留原文不被脱敏成 acct-*');
        assert.equal(parsedCost.fills[0]?.account, 'entropy_scalp', 'fills[].account 保留原文');
      }
    }
    assert.equal((await vl.read(portToken, '/api/varlighter/accounts/refresh', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);
    assert.equal((await vl.read(portToken, '/api/varlighter/order-bench/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);
    for (const p of ['/api/varlighter/scalp/config', '/api/varlighter/scalp/close', '/api/varlighter/scalp/dismiss', '/api/varlighter/scalp/resume', '/api/varlighter/arb/config', '/api/varlighter/arb/backtest', '/api/varlighter/recording']) {
      assert.equal((await vl.read(portToken, p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403, p);
    }
  } finally { await vl.close(); }

  // 真实引擎挂载下：只读令牌读 GET /api/varlighter/lead（含无参数或 compact=0）、accounts?live=1 与 samples 均绝不触发外网请求；页面会话读 lead 则触发。
  await withTempDir('tp-read-token-lead-', async leadDir => {
    let fetchCalls = 0;
    let holder: ReturnType<typeof openVarLighter> | undefined;
    try {
      holder = openVarLighter(leadDir, {
      now: () => 50_000,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ symbols: [], code: '0', data: [], retCode: 0, result: { list: [] } }), { status: 200 });
      }) as unknown as typeof fetch,
    }, () => {});
    const forward = localDexForward(varLighterViews(holder), () => {});
    const leadSrv = await start({ extra: { varlighter: forward } });
    try {
      const portToken = await leadSrv.generate(['portfolio'], '组合');
      for (const path of [
        '/api/varlighter/lead',
        '/api/varlighter/lead?compact=0',
        '/api/varlighter/lead?compact=1',
        '/api/varlighter/arb',
        '/api/varlighter/live',
        '/api/varlighter/scalp',
        '/api/varlighter/scalp/telemetry?hours=24&limit=40',
        '/api/varlighter/scalp/profit?hours=168&points=0',
        '/api/varlighter/entropy-cost?from=0&limit=10',
        '/api/varlighter/accounts?trades=10&funding=10&points=0&live=1',
        '/api/varlighter/samples?symbol=lighter:NVDA|entropy:NVDA&after=0&limit=10',
        '/api/varlighter/ticks?symbol=lighter:NVDA|entropy:NVDA&leg=b&after=0&limit=10',
        '/api/varlighter/signals?after=0&limit=10',
      ]) {
        const tokenRes = await leadSrv.read(portToken, path);
        assert.equal(tokenRes.status, 200, path);
      }
      assert.equal((await leadSrv.read(portToken, '/api/varlighter/arb/history?symbol=xyz:NVDA|entropy:NVDA&hours=24&points=0')).status, 400, '未配置目录时 arb/history 返回 400 且不触发外网请求');
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(fetchCalls, 0, '只读令牌读 lead / accounts / samples 均不得触发外部目录或交易所请求');

      const sessionRes = await fetch(`${leadSrv.base}/api/varlighter/lead`, { headers: { cookie: leadSrv.cookie } });
      assert.equal(sessionRes.status, 200);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(fetchCalls >= 1, '页面会话读 GET /api/varlighter/lead 照常按需拉取参考目录');

      // POST /api/varlighter/recording：只读令牌被拒绝，缺 CSRF 头被拒绝，带合法会话与 CSRF 头进入控制器（未配录制库答 409）。
      const recToken = await leadSrv.read(portToken, '/api/varlighter/recording', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{"enabled":false}' });
      assert.equal(recToken.status, 403);
      assert.equal((await recToken.json() as { code: string }).code, 'read_only');
      const recNoCsrf = await fetch(`${leadSrv.base}/api/varlighter/recording`, { method: 'POST', headers: { cookie: leadSrv.cookie, 'content-type': 'application/json' }, body: '{"enabled":false}' });
      assert.equal(recNoCsrf.status, 403);
      assert.equal((await recNoCsrf.json() as { code: string }).code, 'csrf');
      const recSession = await fetch(`${leadSrv.base}/api/varlighter/recording`, { method: 'POST', headers: { cookie: leadSrv.cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{"enabled":false}' });
      assert.equal(recSession.status, 409);
      assert.equal((await recSession.json() as { code: string }).code, 'recording_unavailable');
    } finally { await leadSrv.close(); }
    } finally {
      try { holder?.engine?.close(); } catch { /* ignore */ }
    }
  });

  // 真实 HTTP + 只读令牌对 GET /api/varlighter/ticks?leg=arcus 的鉴权、200 读出与 404 arcus_unmapped。
  await withTempDir('tp-read-token-arcus-', async arcusDir => {
    const arcusTickFile = join(arcusDir, 'ticks.sqlite');
    let arcusHolder: ReturnType<typeof openVarLighter> | undefined;
    try {
    const tickDb = openTickStore(arcusTickFile);
    try {
      tickDb.saveSourceRefs('arcus', [{ pair: 'lighter:NVDA|entropy:NVDA', leg: 'arcus:NVDA-USD' }], 1_000);
      tickDb.appendTicks([['arcus:NVDA-USD', 1_000 * TICK_SEQ, 150.1, 150.2]]);
    } finally { tickDb.close(); }
    arcusHolder = openVarLighter(arcusDir, { now: () => 50_000, tickStoreFile: arcusTickFile }, () => {});
    const arcusForward = localDexForward(varLighterViews(arcusHolder), () => {});
    const arcusSrv = await start({ extra: { varlighter: arcusForward } });
    try {
      const sysToken = await arcusSrv.generate(['system'], '系统');
      const portToken = await arcusSrv.generate(['portfolio'], '组合');
      const mappedPath = '/api/varlighter/ticks?symbol=lighter:NVDA|entropy:NVDA&leg=arcus&after=0&limit=10';
      assert.equal((await arcusSrv.read(sysToken, mappedPath)).status, 403);
      const okRes = await arcusSrv.read(portToken, mappedPath);
      assert.equal(okRes.status, 200);
      const body = await okRes.json() as { leg: string; rows: unknown[] };
      assert.equal(body.leg, 'arcus:NVDA-USD');
      assert.deepEqual(body.rows, [[1_000, 150.1, 150.2]]);
      const unmappedRes = await arcusSrv.read(portToken, '/api/varlighter/ticks?symbol=lighter:SOL|entropy:SOL&leg=arcus&after=0&limit=10');
      assert.equal(unmappedRes.status, 404);
      assert.equal((await unmappedRes.json() as { code: string }).code, 'arcus_unmapped');
    } finally { await arcusSrv.close(); }
    } finally {
      try { arcusHolder?.engine?.close(); } catch { /* ignore */ }
    }
  });
});

test('只读令牌：样本、逐笔、信号的分页导出另计每分钟 120 次，不占其余接口的 120 次；并发上限共用', (t) => {
  const dir = makeTempDir('tp-read-token-', t);
  const tokens = createReadTokens({ dir, now: () => 0, log: () => {} });
  assert.equal(READ_TOKEN_BULK_PER_MINUTE, 120);
  for (const path of READ_TOKEN_BULK_ROUTES) assert.ok(READ_TOKEN_ROUTES.some(route => route.path === path), `${path} 在白名单里`);
  for (let i = 0; i < READ_TOKEN_BULK_PER_MINUTE; i += 1) tokens.admit('a', true)!();
  assert.equal(tokens.admit('a', true), null, '导出这一分钟已用满');
  const plain = tokens.admit('a');
  assert.ok(plain, '其余接口的额度不受影响');
  plain();
  for (let i = 0; i < READ_TOKEN_PER_MINUTE - 1; i += 1) tokens.admit('a')!();
  assert.equal(tokens.admit('a'), null);
  const bSlots = Array.from({ length: READ_TOKEN_CONCURRENT }, () => tokens.admit('b', true));
  assert.ok(bSlots.every(Boolean));
  assert.equal(tokens.admit('b', true), null, '并发上限对导出同样有效');
  for (const rel of bSlots) rel!();
});

const bulkPages = ['samples', 'ticks', 'signals'].map(path =>
  `/api/varlighter/${path}?symbol=rh%3ABTC%7Clighter%3ABTC&limit=1${path === 'ticks' ? '&leg=a' : ''}`);
const plainPage = '/api/varlighter/state';

test('只读 HTTP：三个导出入口共享 120 次，普通读取另计 120 次，两令牌分开滚动恢复', async () => {
  let at = Date.UTC(2026, 11, 6);
  const seen = new Set<string>();
  const s = await start({ now: () => at, extra: { varlighter: { page: async request => {
    assert.equal(request.method, 'GET');
    assert.equal(request.noFetch, true);
    seen.add(request.path);
    return { status: 200, body: { items: [{ price: 37, wallet: ADDRESS }], next: null } };
  } } } });
  try {
    const a = await s.generate(['portfolio'], 'A'), b = await s.generate(['portfolio'], 'B');
    const check = async (token: string, path: string, expected: number) => {
      const res = await s.read(token, path);
      assert.equal(res.status, expected, path);
      if (expected === 429) {
        assert.equal((await res.json() as { code: string }).code, 'token_rate');
      } else {
        const value = await res.json() as { items: { price: number; wallet: string }[] };
        assert.equal(value.items[0]?.price, 37);
        assert.notEqual(value.items[0]?.wallet, ADDRESS);
      }
    };
    const fill = async (bulk: string, plain: string) => {
      for (let i = 0; i < 120; i++) {
        await check(bulk, bulkPages[i % 3]!, 200);
        await check(plain, plainPage, 200);
      }
      for (const path of bulkPages) await check(bulk, path, 429);
      await check(plain, plainPage, 429);
    };
    await fill(a, b);
    at += 30_000;
    await fill(b, a);
    at += 30_001;
    await check(a, bulkPages[0]!, 200); await check(a, plainPage, 429);
    await check(b, plainPage, 200); await check(b, bulkPages[2]!, 429);
    at += 30_000;
    await check(a, plainPage, 200); await check(b, bulkPages[1]!, 200);
    assert.deepEqual(seen, new Set(['samples', 'ticks', 'signals', 'state']));
  } finally { await s.close(); }
});

test('只读 HTTP：普通与批量共用每令牌 4 个及全局 8 个槽，完成、中断和 413 逐一释放', { timeout: 15_000 }, async () => {
  type Reply = { status: number; body: unknown };
  let onEnter: ((finish: (value: Reply) => void) => void) | undefined;
  const ok = { status: 200, body: { items: [1] } };
  const held: ((value: Reply) => void)[] = [];
  const s = await start({ extra: { varlighter: { page: async () => {
    const enter = onEnter; onEnter = undefined;
    if (!enter) return ok;
    return new Promise<Reply>(finish => { held.push(finish); enter(finish); });
  } } } });
  try {
    const a = await s.generate(['portfolio'], 'A'), b = await s.generate(['portfolio'], 'B'), c = await s.generate(['portfolio'], 'C');
    const hold = async (token: string, path: string) => {
      const entered = new Promise<(value: Reply) => void>(resolve => { onEnter = resolve; });
      const client = new AbortController();
      const result = s.read(token, path, { signal: client.signal }).then(async res => ({ status: res.status, body: await res.json() }));
      const finish = await Promise.race([entered, result.then(res => assert.fail(`应进入视图，收到 ${res.status}`))]);
      return { client, result, finish };
    };
    const check = async (token: string, path: string, status: number) => {
      const res = await s.read(token, path);
      assert.equal(res.status, status);
      if (status === 429) assert.equal((await res.json() as { code: string }).code, 'token_rate');
      else await res.arrayBuffer();
    };
    const slots = [];
    for (const token of [a, b]) {
      for (const path of [plainPage, ...bulkPages]) slots.push(await hold(token, path));
      await check(token, plainPage, 429);
    }
    await check(c, bulkPages[0]!, 429);
    slots[0]!.finish(ok);
    assert.equal((await slots[0]!.result).status, 200);
    slots[0] = await hold(c, bulkPages[0]!);
    await check(a, plainPage, 429);
    slots[1]!.finish({ status: 200, body: { payload: 'x'.repeat(513 * 1024) } });
    const oversized = await slots[1]!.result;
    assert.equal((oversized.body as { code: string }).code, 'too_large');
    assert.equal(oversized.status, 413);
    slots[1] = await hold(a, plainPage);
    await check(c, plainPage, 429);
    slots[2]!.client.abort();
    await assert.rejects(slots[2]!.result, { name: 'AbortError' });
    const deadline = performance.now() + 2_000;
    while (!s.lines.some(line => line.includes('连接中断')) && performance.now() < deadline) await new Promise(r => setTimeout(r, 5));
    assert.ok(s.lines.some(line => line.includes('连接中断')));
    await check(b, plainPage, 429); // B still has all four of its own requests in flight.
    await check(a, plainPage, 200);
  } finally {
    for (const finish of held) finish(ok);
    await s.close();
  }
});

test('只读令牌：接受 gzip 且应答不小于 4 KiB 时压缩发出，413 仍按压缩前字节；小应答、不接受 gzip 时原样', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  let size = 6 * 1024;
  const s = await start({ extra: { oil: { market: () => ({}), state: () => ({ big: 'x'.repeat(size) }), pnl: () => ({}) } } });
  try {
    const token = await s.generate();
    const zipped = await s.read(token, '/api/oil/state', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.equal(zipped.headers.get('vary'), 'Accept-Encoding');
    assert.equal((await zipped.json() as { big: string }).big.length, size, 'fetch 自动解压，内容完整');
    const plain = await s.read(token, '/api/oil/state', { headers: { 'accept-encoding': 'identity' } });
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal((await plain.json() as { big: string }).big.length, size);
    const small = await s.read(token, '/api/status', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(small.headers.get('content-encoding'), null, '小于 4 KiB 不压缩');
    await small.arrayBuffer();
    size = 600 * 1024;
    const large = await s.read(token, '/api/oil/state', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(large.status, 413, '压缩后虽小，按压缩前字节仍超 512 KiB');
    assert.equal((await large.json() as { code: string }).code, 'too_large');
    const audit = s.lines.filter(line => line.startsWith('只读令牌 ') && line.includes('/api/oil/state'));
    assert.match(audit[0]!, /→ 200，\d+ 字节（gzip \d+）/);
    assert.ok(!audit[1]!.includes('gzip'));
  } finally { await s.close(); }
});

test('只读令牌：/api/asset/positions 真实持仓投影剔除 revision/name/positions.id/cycle.evidence，打码账户并支持单所冷刷等待', () => withTempDir('tp-read-token-asset-', async workDir => {
  clock.now = Date.UTC(2026, 10, 19);
  const wbFile = join(workDir, 'workbench.sqlite');
  const dataDir = join(workDir, 'data');
  const assetFile = join(dataDir, ASSET_DB_FILE);
  const ASTER_UUID = '550e8400-e29b-41d4-a716-446655440000';
  const ASTER_NAME = '张三私密大号-alice@example.com';
  const ASTER_PK = '0x' + '11'.repeat(32);
  const BN_KEY = 'bn-readonly-key-secret-0001';
  const BN_SEC = 'bn-readonly-sec-secret-0002';
  const EVIDENCE_ID = 'trade-secret-99887766';
  const calls: string[] = [];
  let resolveCycleDone!: () => void;
  const cycleDone = new Promise<void>(resolve => { resolveCycleDone = resolve; });
  let store: ReturnType<typeof createAssetStore> | undefined;
  let s: Awaited<ReturnType<typeof start>> | undefined;
  try {
    writeWorkbenchLedger(wbFile, { now: clock.now });
    importLedger({ from: wbFile, owner: OWNER, dataDir, now: () => clock.now });
    writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
    const seedDb = openAssetDb(assetFile, { mode: 'service' });
    try { seedDb.prepare("UPDATE settings SET value = '[]' WHERE key = 'aster-accounts'").run(); } finally { seedDb.close(); }
    const bigEvidenceRows = Array.from({ length: 400 }, (_, i) => ({
      id: `${EVIDENCE_ID}-${i}`, time: new Date(clock.now - i * 1000).toISOString(), kind: 'fill' as const, status: 'included' as const,
      quantity: '1', price: '51000', fraction: '1', side: 'sell' as const, closingQuantity: null,
      realizedPnl: '0', fee: '-1', feeCurrency: 'USDT', amount: null, currency: 'USDT', reason: 'padding-'.repeat(40),
    }));
    store = createAssetStore(assetFile, {
      now: () => clock.now,
      sources: {
        quotes: async () => ({}),
        yuanQuote: async () => ({ rate: 7.25, status: { source: 'Frankfurter', fetchedAt: new Date(clock.now).toISOString(), rateDate: null, error: null } }),
        syncBinance: async () => ({ total: 50000, details: [] }),
        syncAster: async () => ({ total: 10000, details: [] }),
        validateAsterWallet: () => ({ address: ADDRESS }),
      },
      positions: {
        permission: async () => {},
        read: async (c, id) => {
          calls.push(`${c.exchange}:${id}`);
          if (c.exchange === 'binance' && id === 'pm-um') {
            return [{ ...makeAssetPosition('BTCUSDT', 'short', '1.85', 'BTC'), entryPrice: '51818.63', markPrice: '51004', unrealizedPnl: '1507', pnlCurrency: 'USDT' }];
          }
          if (c.exchange === 'binance' && id === 'options') {
            return [{ ...makeAssetPosition('BTC-261211-52000-C', 'short', '1', 'BTC'), entryPrice: '1230', markPrice: '1244', unrealizedPnl: '-14', pnlCurrency: 'USDT' }];
          }
          if (c.exchange === 'binance' && (id === 'um' || id === 'cm')) throw new Error('classic unavailable');
          if (c.exchange === 'aster') {
            return [{ ...makeAssetPosition('XAUUSDT', 'long', '5', 'XAU'), entryPrice: '4000', markPrice: '4010', unrealizedPnl: '50', pnlCurrency: 'USDT' }];
          }
          return [];
        },
        cycle: async (_c, _scope, req) => {
          resolveCycleDone();
          return {
            status: 'complete', since: new Date(clock.now - 3600_000).toISOString(), closedQuantity: '0', closePrice: null,
            realizedPnl: '120', fees: '-5', funding: '3', net: '118', currency: 'USDT',
            note: `调试 https://internal.local/api 10.0.0.8 ${ADDRESS} ${req.position.symbol}`,
            updatedAt: new Date(clock.now).toISOString(),
            evidence: { version: 1, coverageStart: new Date(clock.now - 3600_000).toISOString(), coverageEnd: new Date(clock.now).toISOString(), openingFound: true, totalRows: bigEvidenceRows.length, truncated: false, rows: bigEvidenceRows },
          };
        },
      },
    });
    await store.connect({ exchange: 'binance', apiKey: BN_KEY, apiSecret: BN_SEC });
    await store.saveAsterAccount({ id: ASTER_UUID, name: ASTER_NAME, walletAddress: ADDRESS, privateKey: ASTER_PK }, false);

    s = await start({ extra: { asset: store } });
    const portToken = await s.generate(['portfolio'], '持仓');
    const pubToken = await s.generate(['public'], '行情');
    const pubRes = await s.read(pubToken, '/api/asset/positions');
    assert.equal(pubRes.status, 403);
    await pubRes.text();

    // 1. 单所冷刷（exchange=binance）：默认 wait=1 直接返回 live，不触碰 aster
    const binRes = await s.read(portToken, '/api/asset/positions?exchange=binance');
    assert.equal(binRes.status, 200);
    const binText = await binRes.text();
    assert.ok(!binText.includes(BN_KEY) && !binText.includes(BN_SEC));
    assert.ok(!binText.includes(EVIDENCE_ID) && !binText.includes('evidence'));
    assert.ok(!binText.includes('revision'));
    assert.equal(calls.some(c => c.startsWith('aster:')), false, '单所查询 binance 不应触发 aster');
    const binJson = JSON.parse(binText) as { exchanges: { id: string; accounts: { accountId: string; scopes: { id: string; status: string; positions: Record<string, unknown>[] }[] }[] }[] };
    assert.deepEqual(binJson.exchanges.map(e => e.id), ['binance']);
    const bnAcct = binJson.exchanges[0]!.accounts[0]!;
    assert.match(bnAcct.accountId, /^acct-[0-9a-f]{8}$/);
    const pmUm = bnAcct.scopes.find(sc => sc.id === 'pm-um')!;
    const opt = bnAcct.scopes.find(sc => sc.id === 'options')!;
    assert.equal(pmUm.status, 'live');
    assert.equal(pmUm.positions[0]!.symbol, 'BTCUSDT');
    assert.equal('id' in pmUm.positions[0]!, false, 'positions[].id 须剔除');
    assert.equal(opt.status, 'live');
    assert.equal(opt.positions[0]!.symbol, 'BTC-261211-52000-C');

    // 2. 令牌 HTTP 参数校验：白名单外参数 403 read_only，非法/重复参数 400
    for (const extra of ['?exchange=binance&extra=1', '?waitMs=1000']) {
      const res = await s.read(portToken, '/api/asset/positions' + extra);
      assert.equal(res.status, 403, extra);
      await res.text();
    }
    for (const bad of ['?exchange=gate', '?wait=2', '?schemaVersion=2', '?exchange=binance&exchange=okx', '?wait=0&wait=1']) {
      const res = await s.read(portToken, '/api/asset/positions' + bad);
      assert.equal(res.status, 400, bad);
      await res.text();
    }

    // 3. 全所查询（含 Aster 自定义敏感名、UUID 与大体积 cycle.evidence）：确定性等待 cycle 落槽，不触发 413、彻底脱敏且会话可反查别名
    await store.positions({ exchange: 'aster', wait: true });
    await cycleDone;
    type AllPositionsResp = { exchanges: { id: string; accounts: { accountId: string; scopes: { id: string; positions: { symbol: string; cycle?: { status?: string; note?: string; net?: string } }[] }[] }[] }[] };
    let allJson!: AllPositionsResp;
    let allText = '';
    for (let i = 0; i < 40; i++) {
      const resp: Response = await s.read(portToken, '/api/asset/positions');
      assert.equal(resp.status, 200, '剔除大体积 cycle.evidence 后不应 413');
      allText = await resp.text();
      allJson = JSON.parse(allText) as AllPositionsResp;
      const pmCycle = allJson.exchanges.find(e => e.id === 'binance')!.accounts[0]!.scopes.find(sc => sc.id === 'pm-um')!.positions[0]?.cycle;
      if (pmCycle?.status === 'complete') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const pmCycle = allJson.exchanges.find(e => e.id === 'binance')!.accounts[0]!.scopes.find(sc => sc.id === 'pm-um')!.positions[0]?.cycle;
    assert.equal(pmCycle?.status, 'complete', 'cycle 须已落槽以便验证脱敏与大体积 evidence 剔除');
    assert.equal(pmCycle?.net, '118');
    assert.match(pmCycle?.note ?? '', /\[URL\]/);
    assert.match(pmCycle?.note ?? '', /\[IP\]/);
    assert.match(pmCycle?.note ?? '', /addr-[0-9a-f]{8}/);
    for (const leak of [ASTER_UUID, ASTER_NAME, ADDRESS, BN_KEY, BN_SEC, EVIDENCE_ID, 'https://internal.local', '10.0.0.8', '"revision"', '"evidence"']) {
      assert.equal(allText.includes(leak), false, `令牌应答不得包含 ${leak}`);
    }
    const asterAcct = allJson.exchanges.find(e => e.id === 'aster')!.accounts.find(a => a.scopes.some(sc => sc.positions.length > 0))!;
    assert.match(asterAcct.accountId, /^acct-[0-9a-f]{8}$/);
    // 会话端可反查别名回 aster:<UUID>
    const lookupRes = await fetch(`${s.base}/api/read-token/lookup`, {
      method: 'POST',
      headers: { cookie: s.cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ alias: asterAcct.accountId }),
    });
    assert.equal(lookupRes.status, 200);
    assert.equal((await lookupRes.json() as { original: string }).original, `aster:${ASTER_UUID}`);

    // 4. 会话读取仍拿到完整未脱敏结构（含 id、name、revision、positions[].id、cycle.evidence）
    const sessAsterRes = await fetch(`${s.base}/api/asset/positions?exchange=aster`, { headers: { cookie: s.cookie } });
    assert.equal(sessAsterRes.status, 200);
    const sessAsterText = await sessAsterRes.text();
    assert.ok(sessAsterText.includes(ASTER_UUID) && sessAsterText.includes(ASTER_NAME) && sessAsterText.includes('"revision"'));
    const sessBinRes = await fetch(`${s.base}/api/asset/positions?exchange=binance`, { headers: { cookie: s.cookie } });
    assert.equal(sessBinRes.status, 200);
    const sessBinText = await sessBinRes.text();
    assert.ok(sessBinText.includes('"evidence"') && sessBinText.includes(EVIDENCE_ID), '会话读 binance 仍保留大体积 cycle.evidence');

    // 5. 直接单测 readTokenAssetPositionsView 不会透传任何未来新增的未知字段
    const projected = readTokenAssetPositionsView({
      schemaVersion: 1, generatedAt: '2026-12-05T00:00:00.000Z',
      exchanges: [{ id: 'binance', name: 'Binance', accounts: [{ id: 'default', name: '敏感名', configured: true, revision: 'a'.repeat(64), extraAcct: 'LEAK', scopes: [{ id: 'um', label: 'UM', status: 'live', refreshing: false, fetchedAt: null, error: null, positions: [{ ...makeAssetPosition('BTCUSDT', 'long', '1', 'BTC'), extraPos: 'LEAK' } as never] }] } as never] }],
    });
    assert.equal(JSON.stringify(projected).includes('LEAK'), false);
    assert.equal(JSON.stringify(projected).includes('敏感名'), false);
    assert.equal(JSON.stringify(projected).includes('a'.repeat(64)), false);
  } finally {
    await s?.close();
    store?.close();
  }
}));

test('只读令牌：HTTP 客户端断连中断 /api/asset/positions?wait=1 立即释放并发槽、记录连接中断且后台刷新照常完成', () => withTempDir('tp-read-token-disc-', async workDir => {
  clock.now = Date.UTC(2026, 10, 19);
  const wbFile = join(workDir, 'workbench.sqlite');
  const dataDir = join(workDir, 'data');
  const assetFile = join(dataDir, ASSET_DB_FILE);
  let resolveEntered!: () => void;
  const entered = new Promise<void>(resolve => { resolveEntered = resolve; });
  let releaseRead!: () => void;
  const holdRead = new Promise<void>(resolve => { releaseRead = resolve; });
  let readAborted = false;
  let store: ReturnType<typeof createAssetStore> | undefined;
  let s: Awaited<ReturnType<typeof start>> | undefined;
  try {
    writeWorkbenchLedger(wbFile, { now: clock.now });
    importLedger({ from: wbFile, owner: OWNER, dataDir, now: () => clock.now });
    writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '2'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
    const seedDb = openAssetDb(assetFile, { mode: 'service' });
    try { seedDb.prepare("UPDATE settings SET value = '[]' WHERE key = 'aster-accounts'").run(); } finally { seedDb.close(); }
    store = createAssetStore(assetFile, {
      now: () => clock.now,
      sources: {
        quotes: async () => ({}),
        yuanQuote: async () => ({ rate: 7.25, status: { source: 'Frankfurter', fetchedAt: new Date(clock.now).toISOString(), rateDate: null, error: null } }),
        syncBinance: async () => ({ total: 50000, details: [] }),
        syncAster: async () => ({ total: 0, details: [] }),
      },
      positions: {
        permission: async () => {},
        cycle: null,
        read: async (_c, id, signal) => {
          if (id === 'pm-um') {
            signal.addEventListener('abort', () => { readAborted = true; });
            resolveEntered();
            await holdRead;
            return [makeAssetPosition('BTCUSDT', 'short', '2.45', 'BTC')];
          }
          if (id === 'um' || id === 'cm') throw new Error('classic unavailable');
          return [];
        },
      },
    });
    await store.connect({ exchange: 'binance', apiKey: 'disc-key-0001', apiSecret: 'disc-sec-0002' });
    s = await start({ extra: { asset: store } });
    const token = await s.generate(['portfolio'], '断连测试');

    // 占满单令牌 READ_TOKEN_CONCURRENT 并发槽并确认下一路触发 429，再全部从客户端断连
    const controllers = Array.from({ length: READ_TOKEN_CONCURRENT }, () => new AbortController());
    const reqs: Promise<Response | null>[] = [
      s.read(token, '/api/asset/positions?exchange=binance&wait=1', { signal: controllers[0]!.signal }).catch(() => null),
    ];
    await entered;
    for (let i = 1; i < controllers.length; i += 1) {
      reqs.push(s.read(token, '/api/asset/positions?exchange=binance&wait=1', { signal: controllers[i]!.signal }).catch(() => null));
    }
    let saw429 = false;
    for (let i = 0; i < 40; i++) {
      const probe = await s.read(token, '/api/asset/positions?exchange=binance&wait=0');
      await probe.text();
      if (probe.status === 429) { saw429 = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(saw429, true, `多路 wait=1 应已占满单令牌 ${READ_TOKEN_CONCURRENT} 并发槽`);
    for (const ac of controllers) ac.abort();
    await Promise.all(reqs);

    // 等待服务端 close 事件记录连接中断并释放全部并发槽，随后请求不应 429
    for (let i = 0; i < 40; i++) {
      if (s.lines.filter(line => line.includes('/api/asset/positions') && line.includes('连接中断')).length >= READ_TOKEN_CONCURRENT) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(s.lines.filter(line => line.includes('/api/asset/positions') && line.includes('连接中断')).length >= READ_TOKEN_CONCURRENT, `审计日志须记录 ${READ_TOKEN_CONCURRENT} 次连接中断`);
    const quick = await s.read(token, '/api/asset/positions?exchange=binance&wait=0');
    assert.equal(quick.status, 200, '断连后并发槽须已释放，不应 429');
    await quick.text();
    assert.equal(readAborted, false, '客户端断连不得中止后台共享刷新');

    // 放行后台刷新后，再次读 wait=1 直接拿到已落槽的实时持仓
    releaseRead();
    const after = await s.read(token, '/api/asset/positions?exchange=binance&wait=1');
    assert.equal(after.status, 200);
    const body = await after.json() as { exchanges: { accounts: { scopes: { id: string; status: string; positions: { symbol: string }[] }[] }[] }[] };
    const pmUm = body.exchanges[0]!.accounts[0]!.scopes.find(sc => sc.id === 'pm-um')!;
    assert.equal(pmUm.status, 'live');
    assert.equal(pmUm.positions[0]?.symbol, 'BTCUSDT');
  } finally {
    releaseRead();
    await s?.close();
    store?.close();
  }
}));

test('只读令牌：弱 ETag 与 If-None-Match 命中返回 304（0 字节）；内容变动、不同范围或吊销换密钥均重新返回 200', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  let seq = 1;
  const s = await start({
    extra: {
      status: () => ({ seq, wallet: ADDRESS, feishu: { configured: true, recent: [{ text: 'SECRET-TEXT' }] }, health: { startedAt: 1, loops: [] } }),
    },
  });
  try {
    const full = await s.generate(READ_SCOPES, 'full');
    const sysOnly = await s.generate(['system'], 'sys');
    const r1 = await s.read(full, '/api/status');
    assert.equal(r1.status, 200);
    const etag1 = r1.headers.get('etag');
    assert.ok(etag1 && etag1.startsWith('W/"tp-'), `应返回弱 ETag：${etag1}`);
    const body1 = await r1.text();
    assert.ok(!body1.includes(ADDRESS));

    // 命中 304
    const r2 = await s.read(full, '/api/status', { headers: { 'if-none-match': etag1 } });
    assert.equal(r2.status, 304);
    assert.equal(r2.headers.get('etag'), etag1);
    assert.equal(await r2.text(), '');
    assert.ok(s.lines.some(line => line.includes('GET /api/status → 304，0 字节')));

    // 不同 scope（system 投影）不能命中 full 的 ETag
    const rSys = await s.read(sysOnly, '/api/status', { headers: { 'if-none-match': etag1 } });
    assert.equal(rSys.status, 200);
    const etagSys = rSys.headers.get('etag');
    assert.notEqual(etagSys, etag1, '不同范围投影须生成不同 ETag');

    // 内容变化后旧 ETag 失效
    seq = 2;
    const r3 = await s.read(full, '/api/status', { headers: { 'if-none-match': etag1 } });
    assert.equal(r3.status, 200);
    const etag2 = r3.headers.get('etag');
    assert.notEqual(etag2, etag1);

    // 全部吊销换打码密钥后别名改变，即使底层数据不变也绝不命中旧 ETag
    assert.equal((await s.sessionPost('/api/read-token/revoke', { all: true })).status, 200);
    const rotated = await s.generate(READ_SCOPES, 'rotated');
    const r4 = await s.read(rotated, '/api/status', { headers: { 'if-none-match': etag2! } });
    assert.equal(r4.status, 200);
    assert.notEqual(r4.headers.get('etag'), etag2, '换密钥后别名改变，ETag 须变化');
  } finally { await s.close(); }
});

test('只读令牌：MEV 的 rpcHost/executor/owner/operator/fault/hash 全部打码，同时不误伤告警规则的 operator=gte', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start({
    extra: {
      mev: {
        state: () => ({
          executor: ADDRESS,
          owner: ADDRESS_UPPER,
          operator: ADDRESS,
          fault: `RPC 失败 https://private-rpc.internal/key 10.2.3.4 ${ADDRESS}`,
          setup: { stage: 'ready', managed: true, operator: ADDRESS, owner: ADDRESS_UPPER, rpcHost: 'base-private.rpc.internal', defaultRpc: false },
          transactions: [{ hash: HASH, status: 'confirmed' }],
        }),
        settings: async () => ({}), start: async () => ({}), stop: async () => ({}), tokens: async () => ({}),
        setup: async () => ({}), deploy: async () => ({}), reset: async () => ({}), rpc: async () => ({}),
        failure: () => ({ status: 500, body: { code: 'err', message: 'err' }, internal: false }),
      },
      monitor: {
        state: () => ({ markets: ['oil'] }),
        quote: () => null,
        candles: () => null,
        alerts: () => ({ view: () => ({ rules: [{ id: 'r1', metric: 'spread', operator: 'gte', threshold: 3 }] }), update: () => ({}), test: async () => ({}) }),
      },
    },
  });
  try {
    const token = await s.generate();
    const mevRes = await s.read(token, '/api/mev/state');
    assert.equal(mevRes.status, 200);
    const mevText = await mevRes.text();
    assert.doesNotMatch(mevText, HEX_RUN);
    assert.doesNotMatch(mevText, /base-private\.rpc\.internal|https?:\/\/|10\.2\.3\.4/);
    const mevJson = JSON.parse(mevText) as { executor: string; owner: string; operator: string; setup: { rpcHost: string }; transactions: { hash: string }[] };
    assert.match(mevJson.executor, /^addr-[0-9a-f]{8}$/);
    assert.equal(mevJson.owner, mevJson.executor);
    assert.equal(mevJson.operator, mevJson.executor);
    assert.match(mevJson.setup.rpcHost, /^acct-[0-9a-f]{8}$/);
    assert.match(mevJson.transactions[0]!.hash, /^tx-[0-9a-f]{8}$/);

    // 告警规则里的 operator: 'gte' 不能被当成账号打码
    const alertsRes = await s.read(token, '/api/monitor/oil/alerts');
    assert.equal(alertsRes.status, 200);
    const alertsJson = await alertsRes.json() as { rules: { operator: string }[] };
    assert.equal(alertsJson.rules[0]!.operator, 'gte');
  } finally { await s.close(); }
});

test('只读令牌：/api/monitor/perpetual/quote?base= 服务端裁剪与 400 校验', async () => {
  clock.now = Date.UTC(2026, 10, 19);
  const s = await start({
    extra: {
      monitor: {
        state: () => ({ markets: ['perpetual'] }),
        quote: () => null,
        candles: () => null,
        perpetual: () => ({
          snapshot: () => ({
            status: 'live',
            quotes: [
              { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', bid: 90000, ask: 90001 },
              { exchange: 'bybit', symbol: 'ETHUSDT', base: 'ETH', bid: 3000, ask: 3001 },
            ],
          }),
          summary: () => ({ status: 'live', baseCount: 2, quoteCount: 2 }),
        }),
      },
    },
  });
  try {
    const pub = await s.generate(['public'], 'pub');
    const byBase = await s.read(pub, '/api/monitor/perpetual/quote?base=btc');
    assert.equal(byBase.status, 200);
    const baseBody = await byBase.json() as { base: string; totalQuotes: number; quotes: { base: string }[] };
    assert.equal(baseBody.base, 'BTC');
    assert.equal(baseBody.totalQuotes, 2);
    assert.deepEqual(baseBody.quotes.map(q => q.base), ['BTC']);
    assert.equal((await s.read(pub, '/api/monitor/perpetual/quote?base=bad/sym')).status, 400);
  } finally { await s.close(); }
});

test('只读令牌：拆分模式旧更新交接（CONTROL_HEADER=1）即使 >=4 KiB 且带 gzip/If-None-Match 也原样明文回传控制面', () => withTempDir('tp-read-token-split-', async dir => {
  clock.now = Date.UTC(2026, 10, 19);
  const h = createHarness();
  bindAccounts(h.ex);
  const tokens = createReadTokens({ dir, now: () => clock.now, log: () => {} });
  const bigOutput = ['L'.repeat(8 * 1024)];
  const server = createExecutorServer({
    executor: h.ex, accessToken: TOKEN, session: SESSION, readTokens: tokens,
    browserPort: 8787, executionBuild: 'test-build', log: () => {},
    imports: {
      submit: () => ({ id: '1', at: 1 }),
      latest: () => null,
      legacyUpdate: () => ({ id: 'j1', version: 'v0.177.0', from: 'v0.176.0', startedAt: 1, at: 2, phase: 'done', message: '', output: bigOutput } satisfies UpdateView['job']),
    },
  });
  const { base } = await listenServer(server);
  try {
    const { token } = tokens.generate({ name: 'sys', scopes: ['system'] });
    const headers = {
      authorization: `Bearer ${token}`,
      [EXECUTION_HEADER]: 'test-build',
      [LEGACY_UPDATE_HEADER]: '1',
      'accept-encoding': 'gzip',
      'if-none-match': 'W/"tp-any"',
    };
    const res = await fetch(`${base}/api/update`, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(CONTROL_HEADER), '1');
    assert.equal(res.headers.get('content-encoding'), null, '控制面内部交接绝不压缩');
    assert.equal(res.headers.get('etag'), null, '控制面内部交接绝不返回 ETag/304');
    const body = await res.json() as { job: { output: string[] } };
    assert.equal(body.job.output[0]!.length, bigOutput[0]!.length);
  } finally {
    await closeServer(server);
    h.dispose();
  }
}));

test('只读令牌：全模块新增白名单投影（CrowdSec/CrossEx/ExDiv/CapYT/FundingArb/TokenRegime/Apyx）彻底剥离未知字段、敏感原值、确认令牌与私有引用', () => {
  const redactor = createRedactor(Buffer.alloc(32, 0x5a));
  const PRIVATE_SECRET = 'SECRET-UNEXPECTED-TOKEN-XYZ';
  const CHECK = (name: string, projected: unknown, forbidden: readonly string[]) => {
    const masked = JSON.stringify(redactor(projected));
    assert.doesNotMatch(masked, HEX_RUN, `${name}: 不得残留 40+ 位十六进制地址或哈希`);
    assert.equal(masked.includes(PRIVATE_SECRET), false, `${name}: 未知敏感字段不得透传`);
    for (const raw of forbidden) {
      assert.equal(masked.includes(raw), false, `${name}: 原值 ${raw} 不得泄露`);
    }
  };

  // 1) CrowdSec: raw attacker IPs masked; unknown field dropped
  CHECK('crowdsec', readTokenCrowdSecView({
    now: 1_700_000_000_000,
    state: 'ok',
    snapshot: {
      version: 1,
      sampledAt: 1_700_000_000_000,
      sshAlerts: 2,
      lastAlert: 1_699_999_000_000,
      firewalls: [{
        id: 1, lastPull: 1_699_999_990_000, firstReport: 1_699_900_000_000, lastReport: 1_700_000_000_000, reports: 1,
        processed: { packets: 10, bytes: 100 }, sources: [{ origin: 'CAPI', active: 5, packets: 2, bytes: 20 }],
        hours: Array.from({ length: 24 }, () => ({ packets: 1, bytes: 10 })),
      }],
      activity: {
        moreBans: false, moreAlerts: false,
        bans: [{
          decisionId: 1, alertId: 2, address: '198.51.100.77', origin: 'crowdsec',
          country: 'US', asn: 64500, network: 'Net', scenario: 'crowdsecurity/ssh-bf',
          events: 4, at: 1_699_999_000_000, until: 1_700_010_000_000, start: null, end: null,
        }],
        alerts: [{
          alertId: 2, address: '2001:db8::99/64', country: 'US', asn: 64500, network: 'Net',
          scenario: 'crowdsecurity/ssh-bf', events: 4, at: 1_699_999_000_000, start: null, end: null, banUntil: null,
        }],
      },
      extra: PRIVATE_SECRET,
    } as never,
  }), ['198.51.100.77', '2001:db8::99/64']);

  // 2) CrossEx: UID & pendingId & iocId & client order refs masked; fingerprint dropped; MARKET/mode/ioc fields preserved
  const crossexProjected = readTokenCrossExStateView({
    now: 1, revision: 2, configured: true, bindingVersion: 'v1', accountUid: 'uid-998877',
    ledgerBlocked: false, working: false, commanding: false, inBatch: true, leverageBlocked: null,
    pendingLeverage: null, absentAfter: null, conflictHandoffAfter: 123456, pendingId: 'gate-ord-555', pendingFill: '2',
    pendingPositive: true, pendingConflict: false, pendingTrades: ['trade-9911'],
    iocId: 'bn-ord-8899', iocFill: '2', iocPositive: true, iocConflict: false,
    owned: { GATE: '2', BINANCE: '0', OKX: '0' },
    job: {
      id: 'j1', status: 'review', message: null, done: '0', startOwned: '151.8', batches: 1,
      pendingHedge: {
        batchId: 'batch-secret-9988', gateFilled: '1', gateAvgPrice: '6.237', hedgedQty: '0',
        startedAt: 1, attempts: 2, consecutiveRejects: 1, lastKind: 'spread', lastReason: '等待价差达标',
      },
      plan: { action: 'open', short: 'BINANCE', mode: 'maker', qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '10', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0' },
      pending: { text: 't-clord-7788', tif: 'POC', venue: 'GATE', side: 'BUY', qty: '10', price: '50', reduceOnly: false, orderId: 'ex-ord-7788' },
      ioc: { text: 'koru-i-secret-8899', orderType: 'MARKET', tif: 'IOC', venue: 'BINANCE', side: 'SELL', qty: '2', price: '', reduceOnly: false },
      lastOrders: [
        { id: 'ex-ord-1122', text: 't-clord-1122', tif: 'POC', venue: 'GATE', side: 'BUY', qty: '10', price: '50', reduceOnly: false, filled: '10', average: '50', status: 'FILLED', terminal: true, at: 1, rejection: 'FOK 未能全额成交，已自动撤单', rejectionCode: 'ORDER_POC_IMMEDIATE' },
        { id: 'ex-ord-3344', text: 'koru-i-secret-3344', orderType: 'MARKET', tif: 'IOC', venue: 'BINANCE', side: 'SELL', qty: '2', price: '', reduceOnly: false, filled: '2', average: '50.1', status: 'FILLED', terminal: true, at: 2 },
      ],
    } as never,
    notice: null,
    fingerprint: PRIVATE_SECRET,
  } as never);
  CHECK('crossex', crossexProjected, [
    'uid-998877', 'gate-ord-555', 'trade-9911', 'bn-ord-8899', 't-clord-7788', 'ex-ord-7788',
    'koru-i-secret-8899', 'ex-ord-1122', 't-clord-1122', 'ex-ord-3344', 'koru-i-secret-3344', 'batch-secret-9988',
  ]);
  const crossexOut = redactor(crossexProjected, '/api/crossex/state') as {
    iocId: string; iocFill: string; iocPositive: boolean; iocConflict: boolean; conflictHandoffAfter?: number | null;
    job: {
      plan: { mode?: string };
      pending: { tif?: string };
      ioc: { orderType?: string; tif?: string; price: string; clientOrderId: string };
      lastOrders: Array<{ orderType?: string; tif?: string; rejectionCode?: string }>;
    };
  };
  assert.equal(crossexOut.conflictHandoffAfter, 123456);
  assert.equal(crossexOut.job.plan.mode, 'maker');
  assert.equal(crossexOut.job.pending.tif, 'POC');
  assert.equal(crossexOut.job.ioc.orderType, 'MARKET');
  assert.equal(crossexOut.job.ioc.tif, 'IOC');
  assert.equal(crossexOut.job.ioc.price, '');
  assert.match(crossexOut.iocId, /^acct-[0-9a-f]{8}$/);
  assert.match(crossexOut.job.ioc.clientOrderId, /^acct-[0-9a-f]{8}$/);
  assert.equal(crossexOut.iocFill, '2');
  assert.equal(crossexOut.iocPositive, true);
  assert.equal(crossexOut.iocConflict, false);
  assert.equal(crossexOut.job.lastOrders[0].rejectionCode, 'ORDER_POC_IMMEDIATE');
  assert.equal(crossexOut.job.lastOrders[1].orderType, 'MARKET');
  assert.equal(crossexOut.job.lastOrders[1].tif, 'IOC');

  // 3) ExDiv: raw labels/masks dropped, order IDs masked
  CHECK('exdiv', readTokenExDivStateView({
    now: 1,
    settings: {
      mode: 'live', binanceSource: 'dedicated', defaultNotionalUsd: 500, maxSingleNotionalUsd: 2000,
      maxSlippageBp: 30, maxQuoteAgeMs: 10000, binanceTakerFeeBp: 4, hlTakerFeeBp: 4.5,
      alertMinNetYieldBp: 40, alertOpportunityEnabled: false, defaultExitHoldMinutes: 15,
      exemptSymbols: ['KORUUSDT'], revision: 1, updatedAt: 1,
    },
    accounts: {
      binanceSource: 'dedicated', oilBinanceAvailable: true, oilBinanceLabel: 'SECRET-OIL-LABEL',
      dedicatedBinance: { configured: true, status: 'ready', sourceLabel: 'SECRET-BN-LABEL', maskedId: '***7788', extraMasked: '***9900', validUntil: null, updatedAt: null, error: null },
      hyperliquidXyz: { configured: true, status: 'ready', sourceLabel: 'SECRET-HL-LABEL', maskedId: ADDRESS, extraMasked: null, validUntil: null, updatedAt: null, error: null },
      activeBinanceReady: true, activeHlReady: true,
    },
    events: [],
    positions: [],
    recentJobs: [{
      id: 'ej1', requestId: 'req1', eventId: 'ev1', positionId: null, action: 'open', mode: 'live', source: 'manual',
      status: 'completed', notionalLeg1Usd: 500, message: null, createdAt: 1, updatedAt: 1,
      legs: [{
        id: 'l1', jobId: 'ej1', legIndex: 1, venue: 'binance', symbol: 'KORUUSDT', side: 'short', reduceOnly: false,
        clientOrderId: 'exdiv-cl-4455', remoteOrderId: 'bn-ord-8899', requestedQty: '10', filledQty: '10',
        limitPrice: '50', avgPrice: '50', feeUsd: 0.2, status: 'filled', error: null, updatedAt: 1,
      }],
    }],
    busySymbols: [], attentionCount: 0, lastRefreshAt: 1, lastRefreshError: null,
    extra: PRIVATE_SECRET,
  } as never), ['SECRET-OIL-LABEL', 'SECRET-BN-LABEL', 'SECRET-HL-LABEL', '***7788', '***9900', 'exdiv-cl-4455', 'bn-ord-8899']);

  // 4) Cap YT: wallet names/labels/addresses & hedge accountName masked/dropped
  CHECK('cap-yt', readTokenCapYtView({
    generatedAt: 1, stale: false, staleAfterMs: 60000,
    assetStatus: { enabled: true, imported: true, evmWalletCount: 1, positionsStatus: 'ok', positionsError: null },
    campaign: { asOf: '2026-12-08', startAt: 1, maturityAt: 2, daysElapsed: 1, daysLeft: 10, totalDays: 11, basePoolCap: 1000, expandedPoolCap: 2000, expansionThresholdYt: 100, currentPoolCap: 1000, ytTotal: 50, onchainTotalSupply: 50, ytEligibleRatioPct: 100, holders: 10, cumulativeCapAllocated: 100, remainingCapPool: 900, dailyEmissionCap: 10, progressToExpansionPct: 50, capPerMillionYtPerDay: 1 },
    market: { ytPriceUsd: 0.1, ptPriceUsd: 0.9, syPriceUsd: 1, impliedApyPct: 10, underlyingApyPct: 5, liquidityUsd: 1000, volume24hUsd: 500, totalTvlUsd: 2000, capPriceUsd: 0.5, capPriceSource: 'binance' },
    position: { totalOnchainYt: 10, totalEligibleYt: 10, totalEffectiveYt: 10, totalCostUsd: 1, basisUsd: 1, basisMode: 'cost', currentValueUsd: 1, expectedYieldUsd: 0.2, netBurnUsd: 0.8, accruedCap: 5, expectedRemainingCap: 5, expectedTotalCap: 10, expectedCapValueUsd: 5, netPnlUsd: 4, roiPct: 400, breakevenCapPriceUsd: 0.1, dailyAccrualCapNow: 1, dailyAccrualUsdNow: 0.5, liveAccrualCapPerDay: 1 },
    hedge: {
      autoShortCap: 5, manualShortCap: 0, totalHedgedCap: 5, weightedEntryPriceUsd: 0.5, hedgedNotionalUsd: 2.5,
      hedgedUnrealizedPnlUsd: 0, coverageAccruedPct: 100, coverageExpectedPct: 50, netUnhedgedCap: 5, lockedCapValueUsd: 2.5,
      positions: [{ id: 'h1', source: 'asset', venue: 'binance', accountName: 'MY-PRIVATE-BN-NAME', symbol: 'CAPUSDT', qty: 5, entryPriceUsd: 0.5, markPriceUsd: 0.5, notionalUsd: 2.5, unrealizedPnlUsd: 0, note: 'MY-PRIVATE-NOTE', updatedAt: 1 }],
    },
    wallets: [{
      walletId: ADDRESS, name: 'MY-COLD-WALLET', label: '0xab12…ab12', unreadable: false,
      onchainYt: 10, eligibleYt: 10, effectiveYt: 10, pendingEligibility: false, accruedCap: 5, allocatedSharePct: 1,
      asOf: '2026-12-08', costUsd: 1, currentValueUsd: 1, expectedYieldUsd: 0.2, expectedRemainingCap: 5, expectedTotalCap: 10, error: null,
    }],
    scenarios: [], funding: [], morpho: { marketCount: 0, activeMarketCount: 0, totalSupplyUsd: null, totalBorrowUsd: null, markets: [] },
    alertsSummary: { enabled: false, robotAvailable: false, activeRuleCount: 0, scanOk: true, lastAlertAt: null },
    sources: { rpc: { ok: true, at: 1, error: null }, cap: { ok: true, at: 1, error: null }, pendle: { ok: true, at: 1, error: null }, price: { ok: true, at: 1, error: null }, funding: { ok: true, at: 1, error: null }, positions: { ok: true, at: 1, error: null }, asset: { ok: true, at: 1, error: null }, morpho: { ok: true, at: 1, error: null } },
    storage: { degraded: false, error: null },
    contracts: {} as never,
    extra: PRIVATE_SECRET,
  } as never), ['MY-PRIVATE-BN-NAME', 'MY-PRIVATE-NOTE', 'MY-COLD-WALLET']);

  // 5) Funding-arb backfill: retry mutation token stripped
  CHECK('funding-arb-backfill', readTokenFundingArbBackfillView({
    at: 1, total: 1, page: 1, pages: 1,
    items: [{
      venue: 'binance', symbol: 'BTCUSDT', base: 'BTC', listedAt: null, from: 1, to: 2, limited: false,
      failures: [{ stage: 'fetch', reason: 'timeout', count: 2, nextAt: 10, queued: false, token: 'RETRY-MUTATION-TOKEN-999' }],
      gaps: [], gapTotal: 0, gapPage: 1, gapPages: 1, active: true,
    }],
    extra: PRIVATE_SECRET,
  } as never), ['RETRY-MUTATION-TOKEN-999']);

  // 5b) Funding-arb state & detail: public-only omits all watchlist presence/counts/IDs & watch-group tracking
  const publicFundingState = readTokenFundingArbStateView({
    generatedAt: 1, capturedAt: 1, monitorSource: 'live', varSource: 'live',
    venues: [], historyMeta: null,
    kpi: { activePairs: 1, highStabilityPairs: 1, watchlistCount: 3, watchlistAlertCount: 2 },
    query: {}, totalFiltered: 1, totalPages: 1,
    rows: [{ assetKey: 'BTC', symbol: 'BTCUSDT', watchedId: 'w-secret-1' }],
    backfill: null,
    tracking: { stats: [{ group: 'top10', count: 5 }, { group: 'watch', count: 3 }] },
    watchlist: [{ record: { id: 'w-secret-1', assetKey: 'BTC', longVenue: 'binance', shortVenue: 'bybit', alertEnabled: true, minGapAnnPct: 10, openSpreadTargetBps: null, closeSpreadTargetBps: null, note: 'SECRET-FA-NOTE', createdAt: 1, updatedAt: 1 }, status: 'ok', statusNote: null, opportunity: null, betterLeg: null }],
    storageAvailable: true, storageError: null,
    extra: PRIVATE_SECRET,
  } as never, false);
  CHECK('funding-arb-state-public', publicFundingState, ['w-secret-1', 'SECRET-FA-NOTE', 'watchlistCount', 'watchlistAlertCount', 'watchedId', '"group":"watch"']);

  const portfolioFundingState = readTokenFundingArbStateView({
    generatedAt: 1, capturedAt: 1, monitorSource: 'live', varSource: 'live',
    venues: [], historyMeta: null,
    kpi: { activePairs: 1, highStabilityPairs: 1, watchlistCount: 1, watchlistAlertCount: 1 },
    query: {}, totalFiltered: 1, totalPages: 1,
    rows: [{ assetKey: 'BTC', symbol: 'BTCUSDT', watchedId: 'w-1' }],
    backfill: null,
    tracking: { stats: [{ group: 'watch', count: 1 }] },
    watchlist: [{ record: { id: 'w-1', assetKey: 'BTC', longVenue: 'binance', shortVenue: 'bybit', alertEnabled: true, minGapAnnPct: 10, openSpreadTargetBps: null, closeSpreadTargetBps: null, note: 'SECRET-FA-NOTE', createdAt: 1, updatedAt: 1 }, status: 'ok', statusNote: null, opportunity: null, betterLeg: null }],
    storageAvailable: true, storageError: null,
    extra: PRIVATE_SECRET,
  } as never, true);
  CHECK('funding-arb-state-portfolio', portfolioFundingState, ['SECRET-FA-NOTE']);
  assert.equal((portfolioFundingState as { watchlistCount?: number }).watchlistCount, 1);

  const publicFundingDetail = readTokenFundingArbDetailView({
    generatedAt: 1, capturedAt: 1, assetKey: 'BTC', symbol: 'BTCUSDT', category: 'major',
    hours: 24, window: '24h', execMode: 'taker', varTier: 'default', paybackBasis: 'open',
    legs: [], selectedPair: { assetKey: 'BTC', watchedId: 'w-secret-2' }, betterLeg: null,
    pausedVenues: [{ venue: 'lighter', contractSymbol: 'BTC', quoteCurrency: 'USDC', position: 0, reason: '资金费已过期', extra: PRIVATE_SECRET }],
    history: null, settled: null, depth: null, tracking: null,
    watchlistMatches: [{ id: 'w-secret-2', assetKey: 'BTC', longVenue: 'binance', shortVenue: 'bybit', alertEnabled: true, minGapAnnPct: 10, note: 'SECRET-DETAIL-NOTE' }],
    extra: PRIVATE_SECRET,
  } as never, false);
  CHECK('funding-arb-detail-public', publicFundingDetail, ['w-secret-2', 'SECRET-DETAIL-NOTE', 'watchedId', 'watchlistMatchCount', 'watchlistMatches']);
  assert.deepEqual((publicFundingDetail as { pausedVenues: unknown[] }).pausedVenues,
    [{ venue: 'lighter', contractSymbol: 'BTC', quoteCurrency: 'USDC', position: 0, reason: '资金费已过期' }]);

  // 6) Token-regime detail: custom endpointLabel & holder labels/addresses redacted; dex/valuation whitelisted; 0 public alias pollution
  const tokenRegimeDetailInput = {
    generatedAt: 1,
    token: { tokenId: 't1', symbol: 'TOK', name: 'Tok', enabled: true, chains: [{ chainId: 'eth', tokenAddress: ADDRESS, decimals: 18, source: 'manual' }], regime: 'neutral', candidateRegime: 'neutral', pendingCount: 0, regimeSince: null, primaryEvidence: '', evidences: [], price: 1, change24hPct: 0, fundingRate8h: 0, fundingAnnualizedPct: 0, oiCoinTotal: 0, oiSharedVenues: [], oiChange24hPct: 0, flowCoverage: 'none', cexNetInflow1hUsd: 0, cexInflow1hUsd: 0, cexOutflow1hUsd: 0, internalRebalanceCount24h: 0, cexNetInflow24hUsd: 0, cexInflow24hUsd: 0, cexOutflow24hUsd: 0, dexSellShareH1: null, dexBuySellRatioH1: null, tvlUsd: null, fdvUsd: null, tvlFdvRatio: null, upcomingRealUnlock7dTokens: 0, upcomingRealUnlock7dPct: null, updatedAt: 1 },
    range: '7d', interval: '1h', series: [], oiVenues: [], regimeHistory: [], perpQuotes: [], perpVenueCoverage: [],
    onchain: {
      holders: [{ tokenId: 't1', chainId: 'eth', capturedAt: 1, sourceMode: 'blockscout_v2', top10Pct: 50, top20Pct: 70, totalSupply: 1000, holders: [{ address: ADDRESS, shortAddress: '0xab12..ab12', balanceTokens: 100, sharePct: 10, tagType: 'whale', label: 'PRIVATE-WHALE-TAG', exchangeName: null, tagSource: 'manual' }] }],
      transfers: [{ chainId: 'eth', tokenId: 't1', tokenAddress: ADDRESS, txHash: HASH, logIndex: 0, blockNumber: 10, timestamp: 1, fromAddress: ADDRESS, toAddress: ADDRESS_UPPER, amountTokens: 10, usdValue: 10, flowType: 'peer_transfer', fromTagType: null, fromLabel: 'PRIVATE-FROM', toTagType: null, toLabel: 'PRIVATE-TO', exchangeName: null }],
      internalRebalanceCount24h: 0, cexInflow1hUsd: 0, cexOutflow1hUsd: 0, cexNetInflow1hUsd: 0, cexNetInflow24hUsd: 0,
      tags: [{ chainId: 'eth', address: ADDRESS, tokenId: 't1', tagType: 'whale', label: 'PRIVATE-MANUAL-TAG', exchangeName: null, source: 'manual', updatedAt: 1 }],
      cursors: [{ chainId: 'eth', tokenAddress: ADDRESS, lastBlock: 10, coveredFrom: 1, coveredTo: 10, truncated: false, endpointLabel: 'https://private-rpc.local/secret-key', lastScanAt: 1, lastError: null }],
    },
    dex: {
      bucketAt: 1, sampledAt: 1, liquidityUsd: 100000, volumeM5: 100, volumeH1: 500, volumeH6: 1000, volumeH24: 5000,
      buysM5: 1, sellsM5: 1, buysH1: 5, sellsH1: 4, buysH24: 50, sellsH24: 40,
      sellShareH1: 0.44, buySellRatioH1: 1.25, turnoverToLiqH1: 0.005,
      pools: [{ dexId: 'uniswap', chainId: 'eth', pairAddress: ADDRESS, tokenAddress: ADDRESS_UPPER, quoteSymbol: 'USDC', priceUsd: 1, liquidityUsd: 100000, volumeH1: 500, volumeH24: 5000, fdvUsd: 1000000, extra: PRIVATE_SECRET }],
      extra: PRIVATE_SECRET,
    },
    valuation: {
      latest: {
        bucketAt: 1, sampledAt: 1, tvlUsd: 200000, fdvUsd: 1000000, mcapUsd: 500000, tvlFdvRatio: 0.2, source: 'defillama',
        fdvPool: { chainId: 'eth', tokenAddress: ADDRESS, pairAddress: ADDRESS_UPPER, sampledAt: 1, extra: PRIVATE_SECRET },
        extra: PRIVATE_SECRET,
      },
      unlocks: [{ id: 'u1', tokenId: 't1', unlockAt: 2, amountTokens: 10, pctCirculating: 1, category: 'team', pressureClass: 'real', recipientAddress: ADDRESS, note: 'PRIVATE-UNLOCK-NOTE', updatedAt: 1 }],
      realUnlock7dTokens: 0, realUnlock30dTokens: 0, realUnlock7dPct: null, realUnlock30dPct: null, nominalUnlock7dTokens: 0, nominalUnlock30dTokens: 0,
    },
    extra: PRIVATE_SECRET,
  };
  CHECK('token-regime-detail', readTokenTokenRegimeDetailView(tokenRegimeDetailInput as never), ['PRIVATE-WHALE-TAG', 'PRIVATE-FROM', 'PRIVATE-TO', 'PRIVATE-MANUAL-TAG', 'https://private-rpc.local/secret-key', 'PRIVATE-UNLOCK-NOTE']);
  // Verify public on-chain entities (holders/transfers/chains/cursors/dex pools/fdvPool) record 0 aliases in read-token.json
  const publicAliases: Array<[string, string]> = [];
  const publicAliasRedactor = createRedactor(Buffer.alloc(32, 0x5a), (alias, orig) => { publicAliases.push([alias, orig]); });
  const publicProjectedDetail = readTokenTokenRegimeDetailView({
    ...tokenRegimeDetailInput,
    valuation: { ...tokenRegimeDetailInput.valuation, unlocks: [] },
  } as never);
  const publicMaskedDetail = JSON.stringify(publicAliasRedactor(publicProjectedDetail));
  assert.doesNotMatch(publicMaskedDetail, HEX_RUN, 'token-regime-detail 公开链上实体不得残留完整 40+ hex');
  assert.equal(publicAliases.length, 0, `token-regime-detail 公开链上实体不得写入全局别名表，实际写入: ${JSON.stringify(publicAliases)}`);
  assert.equal(publicMaskedDetail.includes('0xab12…ab12'), true, '应保留可读短哈希/短地址');

  // 6b) Token-regime state & alpha-control: explicit whitelist, shortHex contract/holders, 0 shared alias table pollution
  const projectedTrState = readTokenTokenRegimeStateView({
    generatedAt: 1, samplingEnabled: true, storageAvailable: true, storageError: null, perpSourceMode: 'monitor_perpetual',
    sources: [], kpis: { radarCandidateCount: 2, watchedCount: 1, watchedLimit: 20, highRiskOrSqueezeCount: 0, alerts24hCount: 0, alphaCandidate45_90Count: 3, extra: PRIVATE_SECRET },
    radar: [], watchlist: [], alerts: { enabled: true, robotAvailable: true, robotName: 'PRIVATE-ROBOT', activeRuleCount: 1, recent24hCount: 0 },
    extra: PRIVATE_SECRET,
  } as never) as { kpis: { alphaCandidate45_90Count?: number } };
  CHECK('token-regime-state', projectedTrState, ['PRIVATE-ROBOT']);
  assert.equal(projectedTrState.kpis.alphaCandidate45_90Count, 3);

  const alphaControlInput = {
    generatedAt: 1,
    samplingEnabled: true,
    storageAvailable: true,
    storageError: null,
    defaultWindow: { minAgeDays: 45, maxAgeDays: 90 },
    meta: {
      lastDiscoveryAt: 1, lastDeepScanAt: 1, universeTotal: 20, inWindow45_90Count: 5,
      sources: [{ key: 'evm_rpc', label: 'EVM RPC', ok: true, degraded: false, at: 1, cooldownUntil: null, detail: `ok https://private-rpc.local/secret ${ADDRESS}`, error: null }],
      updatedAt: 1, trackedCount: 1, deepScannedCount: 1, pendingDeepScanCount: 0, extra: PRIVATE_SECRET,
    },
    sources: [{ key: 'evm_rpc', label: 'EVM RPC', ok: true, degraded: false, at: 1, cooldownUntil: null, detail: `ok https://private-rpc.local/secret ${ADDRESS}`, error: null }],
    counts: { total: 1, inDefaultWindow: 1, candidate: 1, candidateInDefaultWindow: 1, watch: 0, rejected: 0 },
    items: [{
      alphaKey: `bsc:${ADDRESS}`,
      alphaId: 'ALPHA_778',
      symbol: 'BTW',
      name: 'Bitway',
      chainNorm: 'bsc',
      chainIdRaw: '56',
      evmChainId: 56,
      contractAddress: ADDRESS,
      contractShort: '0xab12…ab12',
      decimals: 18,
      listingTime: 1,
      ageDays: 62,
      inDefaultWindow: true,
      onlineTge: true,
      onlineAirdrop: true,
      alphaStatus: 'ACTIVE',
      listingCex: false,
      cexCoinName: null,
      hasPriceMatchedBnSpot: false,
      bnTags: [],
      priceUsd: 0.012,
      marketCapUsd: 24_000_000,
      fdvUsd: 120_000_000,
      circulatingSupply: 2_000_000_000,
      totalSupply: 10_000_000_000,
      alphaLiquidityUsd: 400_000,
      alphaVolume24hUsd: 800_000,
      dexLiquidityUsd: 150_000,
      dexVolume24hUsd: 200_000,
      dexTurnoverToLiq24h: 1.33,
      totalSpotVol24hUsd: 1_000_000,
      totalVol24hUsd: 25_000_000,
      holdersCount: 44_000,
      verdict: 'candidate',
      tier: 'btw_micro',
      windowStage: 'window_b',
      penetrationStatus: 'full',
      vetoCodes: [],
      failedGates: [],
      effectiveControlMinPct: 97.5,
      effectiveControlMaxPct: 98.1,
      trueFloatMinUsd: 2_200_000,
      trueFloatMaxUsd: 3_000_000,
      buckets: {
        penetrationStatus: 'full', source: 'okx_web3_rpc', holderCount: 44_000, rowsAnalyzed: 50, rpcVerifiedCount: 15,
        burnPct: 0, dataAnomalous: false, top10LivePct: 98, top20LivePct: 99, top50LivePct: 99.5, top100LivePct: 99.8,
        hardLockContractPct: 92, controlledEoaPct: 5.5, zeroNonceEoaPct: 2.1, syncRoundZeroNonceClusterPct: 1.5, syncRoundZeroNonceClusterCount: 5,
        koreanCexPct: 0, bridgeSuspectedPct: 0, globalCexCustodyPct: 1.5, retailGlobalCexPct: 0, nonRetailGlobalCexPct: 1.5,
        dexLpPct: 0.1, tailOutsideTop50Pct: 0.5, retailOnchainAndDexPct: 0.6, unclassifiedTop50Pct: 0,
        effectiveControlMinPct: 97.5, effectiveControlMaxPct: 98.1, trueFloatMinPct: 1.9, trueFloatMaxPct: 2.5,
        trueFloatMinUsd: 2_200_000, trueFloatMaxUsd: 3_000_000, hiddenKoreanColdWalletSuspected: false, t2BareEoaRisk: false,
      },
      security: {
        verdict: 'CLEAN', supported: true, source: 'goplus_evm', isMintable: false, isHoneypot: false,
        canTakeBackOwnership: false, transferPausable: false, isBlacklisted: false, selfdestruct: false,
        slippageModifiable: false, isProxy: false, isOpenSource: true, buyTaxPct: 0, sellTaxPct: 0, transferTaxPct: 0,
        holderCount: 44_000, criticalReasons: [], cautionReasons: [], checkedAt: 1,
      },
      perp: {
        windowStage: 'window_b', hasBinancePerp: true, perpVenues: ['Binance'], totalOiUsd: 8_000_000, totalPerpVol24hUsd: 24_000_000,
        oiToMcPct: 33, oiToFdvPct: 6.7, minFunding8h: -0.0008, maxFunding8h: -0.0002, compressed1hVenues: [],
        perpCollisionIgnored: false, gateInDelisting: false, venueQuotes: [],
      },
      krw: { krwSpotVol24hUsd: 0, krwSpotSharePct: 0, krwTotalVolSharePct: 0, krwPremiumPct: null, upbitWarning: false, krwCollisionIgnored: false, venues: [] },
      cycle: null,
      unlockLinkage: { watchedTokenId: null, externalReal30dPct: null, externalReal90dPct: null, externalReal90dTokens: 0, nominal90dTokens: 0, nextRealUnlockAt: null },
      topHoldersPreview: [{
        address: ADDRESS_UPPER,
        shortAddress: '0xAB12…AB12',
        pct: 80,
        rawPct: 80,
        bucket: 'hard_lock_contract',
        isContract: true,
        nonce: 1,
        label: `Vesting ${ADDRESS}`,
        fundingSource: ADDRESS_UPPER,
        isSyncRoundZeroNonceCluster: false,
        extra: PRIVATE_SECRET,
      }],
      primaryEvidence: `控盘极高 ${ADDRESS}`,
      evidences: [{ id: 'e1', dimension: 'control', stance: 'supporting', summary: `硬锁仓 ${ADDRESS}`, measuredAt: 1 }],
      watchedTokenId: null,
      discoveredAt: 1,
      deepScannedAt: 1,
      updatedAt: 1,
      extra: PRIVATE_SECRET,
    }],
    extra: PRIVATE_SECRET,
  };
  const alphaProjected = readTokenTokenRegimeAlphaControlView({
    ...alphaControlInput,
    meta: { ...alphaControlInput.meta, oldWashoutTrackedCount: 2 },
    counts: { ...alphaControlInput.counts, oldWashoutTotal: 2, oldWashoutCandidate: 1, candidateInOldWashout: 1 },
    items: alphaControlInput.items.map(it => ({
      ...it,
      trackPool: 'old_washout',
      nonEvmManualReview: true,
      buckets: {
        ...it.buckets,
        top100CoverageComplete: true,
        estimatedExternalFloatMaxPct: 6.8,
        estimatedExternalFloatMaxUsd: 6_800_000,
      },
    })),
  } as never) as {
    meta: { oldWashoutTrackedCount?: number };
    counts: { oldWashoutTotal?: number; candidateInOldWashout?: number };
    items: Array<{
      trackPool?: string;
      nonEvmManualReview?: boolean;
      buckets: { estimatedExternalFloatMaxUsd?: number; top100CoverageComplete?: boolean };
      contractShort: string;
      contractAddress?: unknown;
      topHoldersPreview: Array<{ holderShort: string; address?: unknown }>;
    }>;
  };
  CHECK('token-regime-alpha-control', alphaProjected, ['https://private-rpc.local/secret', 'contractAddress']);
  assert.equal('contractAddress' in alphaProjected.items[0]!, false);
  assert.equal(alphaProjected.items[0]!.contractShort, '0xab12…ab12');
  assert.equal(alphaProjected.items[0]!.trackPool, 'old_washout');
  assert.equal(alphaProjected.items[0]!.nonEvmManualReview, true);
  assert.equal(alphaProjected.items[0]!.buckets.top100CoverageComplete, true);
  assert.equal(alphaProjected.items[0]!.buckets.estimatedExternalFloatMaxUsd, 6_800_000);
  assert.equal(alphaProjected.meta.oldWashoutTrackedCount, 2);
  assert.equal(alphaProjected.counts.candidateInOldWashout, 1);
  assert.equal('address' in alphaProjected.items[0]!.topHoldersPreview[0]!, false);
  assert.equal(alphaProjected.items[0]!.topHoldersPreview[0]!.holderShort, '0xAB12…AB12');
  const alphaAliases: Array<[string, string]> = [];
  const alphaAliasRedactor = createRedactor(Buffer.alloc(32, 0x5a), (alias, orig) => { alphaAliases.push([alias, orig]); });
  const alphaMasked = JSON.stringify(alphaAliasRedactor(alphaProjected, '/api/token-regime/alpha-control'));
  assert.doesNotMatch(alphaMasked, HEX_RUN, 'token-regime-alpha-control 公开链上实体不得残留完整 40+ hex');
  assert.equal(alphaAliases.length, 0, `token-regime-alpha-control 不得污染共享别名表，实际写入: ${JSON.stringify(alphaAliases)}`);

  // 7) Apyx exec & flash-loop: custom rpcUrls/builderEndpoints stripped, addresses/orderUid/txHash/rpcHost masked
  CHECK('apyx-exec', readTokenApyxExecView({
    available: true, mode: 'live', status: 'running', bootRecovered: true, bootRecoveryError: null, haltReason: null, blockReason: null,
    configRevision: 1, configUpdatedAt: 1,
    config: { maxTotalUsdc: 3000, hedgeRatio: 0.8, exitTargetRatio: 0.975, maxDailyLossUsd: 500, kyberEnabled: false, kyberSharePct: 0, apyUsdEnabled: false, tiers: [], apyUsdTiers: [] },
    anchor: { ok: true, anchorCr: 1, cappedCr: 1, liveEstimatedCr: 1, strcAdjusted: false, reason: null },
    summary: { openPositionCount: 0, attentionPositionCount: 0, todayRealizedPnlUsd: 0 },
    liveReady: true, liveBlockers: [],
    wallet: { configured: true, mode: 'vault', address: ADDRESS, tradingAddress: ADDRESS, operatorAddress: ADDRESS_UPPER, vaultAddress: ADDRESS, expectedOwner: ADDRESS_UPPER, approveSupported: false, rpcHost: 'eth-private.rpc.internal', customRpc: true, error: null, onchainError: null, onchain: null, vault: null, pendingApproves: [], pendingVaultTxs: [] },
    binance: { configured: true, accountId: 'bn-acc-999', accountMode: 'hedge', symbol: 'STRCUSDT', book: null, l205BlockedReason: null },
    activeOrders: [{ orderUid: '0x' + 'ef'.repeat(56), mode: 'live', side: 'buy_apx', status: 'open', sellAmountRaw: '100', buyAmountRaw: '100', executedSellRaw: '0', executedBuyRaw: '0', limitPriceUsd: 0.9, discountPct: 10, validTo: 100, createdAt: 1, updatedAt: 1, error: null }],
    activePositions: [],
    updatedAt: 1,
    extra: PRIVATE_SECRET,
  } as never), ['eth-private.rpc.internal', 'bn-acc-999']);

  CHECK('apyx-flash-loop', readTokenApyxFlashLoopView({
    status: 'running', mode: 'live', revision: 1, haltReason: null, lastError: null, lastBlockNumber: 100, lastTickAt: 1, updatedAt: 1,
    config: { enabled: true, marketKey: 'apyusd-usdc', minDiscountPct: 2, maxDiscountPct: 20, targetExitCrRatioPct: 98, equityPerTradeUsdc: 500, maxTotalDebtUsdc: 5000, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 60, emergencyDeLoopLtvPct: 80, submitMode: 'bundle', enableBinanceHedge: true, hedgeRatio: 0.8, mevShareEnabled: false, rpcUrls: ['https://secret-eth-rpc.internal/v2/mykey'], builderEndpoints: ['https://secret-builder.internal/relay'] },
    watcher: { state: 'ws_connected', wsConfigured: true, wsConnected: true, fallbackPolling: false, lastBlockNumber: 100, lastBlockAt: 1, lastSource: 'ws', reconnectAttempts: 0, lastError: null },
    wallet: {
      configured: true, vaultAddress: ADDRESS, operatorAddress: ADDRESS_UPPER, expectedOwner: ADDRESS, marketId: HASH,
      rpcHost: 'eth-private.rpc.internal', wsRpcHost: 'ws-private.rpc.internal', flashbotsIdentityAddress: ADDRESS,
      onchain: {
        chainId: 1, blockNumber: 100, blockTimestamp: 1, baseFeePerGasWei: '1000', operatorAddress: ADDRESS_UPPER, operatorNonce: 5, operatorEthWei: '100',
        vaultAddress: ADDRESS, expectedCodeHash: HASH, codeHashActual: HASH, codeVerified: true, codeHashMismatch: false, codeMissing: false,
        stateReadUnauthorized: false, marketMatches: true, marketKey: 'apyusd-usdc', operatorMatches: true, ownerSeparationOk: true,
        paraswapAllowed: true, pendleAllowed: true, curveNgAllowed: true, adapterAllowed: true, adapterAddress: ADDRESS,
        vaultEthWei: '0', apxBalance: '0', vaultRate18: '1000000000000000000', cappedCr1e8: '100000000', cappedCrUpdatedAtMs: 1, inlineBorrowApyPct: 5,
        vaultState: { owner: ADDRESS, pendingOwner: ADDRESS_UPPER, operator: ADDRESS_UPPER, morpho: ADDRESS, marketId: HASH, loanToken: ADDRESS, collateralToken: ADDRESS, paused: false, loanDecimals: 6, collateralDecimals: 18, lltv: '860000000000000000', remainingEquityBudget: '1000', extra: PRIVATE_SECRET },
        positionState: { collateral: '100', borrowShares: '50', debt: '50', oraclePrice: '1', ltvBps: 5000, healthFactor1e4: 17200, loanBalance: '0', collateralBalance: '0', morphoAvailableLoan: '1000', extra: PRIVATE_SECRET },
        checkedAt: 1, error: null, extra: PRIVATE_SECRET,
      },
      pendingFinalityTxCount: 0, lastError: null,
    },
    binance: { configured: true, account: 'bn-fl-888', symbol: 'STRCUSDT', externalConflict: null },
    morpho: null, anchor: null, stats: {}, blockers: [], activePositions: [],
    recentTxs: [{ txHash: HASH, kind: 'open', status: 'confirmed', blockNumber: 100, error: null, createdAt: 1, updatedAt: 1 }],
    unlocks: [],
    extra: PRIVATE_SECRET,
  } as never), ['secret-eth-rpc.internal', 'secret-builder.internal', 'eth-private.rpc.internal', 'ws-private.rpc.internal', 'bn-fl-888', 'expectedCodeHash', 'codeHashActual', 'adapterAddress', 'pendingOwner']);
});

test('审计回归[#51 P1-7]：CrossEx 诊断消息/提示中 koru-* 原单号与杠杆请求 UUID 脱敏并保持跨记录同别名（L215）', () => {
  const redact = createRedactor(Buffer.alloc(32, 0x3c));
  const makerCid = 'koru-m-12345678-1234-4123-8123-123456789abc';
  const iocCid = 'koru-i-abcdef1234567890-deadbeef12345678';
  const hedgeCid = 'koru-bh-99887766-aaaa-4bbb-8ccc-112233445566';
  const legacyCid = 'koru-12345678-1234-4123-8123-abcdef012345';
  const levUuid = '87654321-4321-4321-8321-cba987654321';

  const masked = redact({
    clientOrderId: makerCid,
    iocId: iocCid,
    pendingId: hedgeCid,
    notice: `对冲单 ${hedgeCid} 与旧单 ${legacyCid} 待核；杠杆请求 ${levUuid} 超时；合约 KORU-USDT-SWAP 与 koru-rebalance 保留`,
    job: {
      message: `挂单 ${makerCid} 冲突 ${iocCid}，参考杠杆请求 ${levUuid}，文件 crossex-koru-credentials.json`,
      rejection: `拒单 ${makerCid}`,
    },
    lastReason: `撤单超时 ${iocCid}`,
  }) as {
    clientOrderId: string;
    iocId: string;
    pendingId: string;
    notice: string;
    job: { message: string; rejection: string };
    lastReason: string;
  };

  assert.match(masked.clientOrderId, /^acct-[0-9a-f]{8}$/);
  assert.match(masked.iocId, /^acct-[0-9a-f]{8}$/);
  assert.match(masked.pendingId, /^acct-[0-9a-f]{8}$/);
  const serialized = JSON.stringify(masked);
  for (const raw of [makerCid, iocCid, hedgeCid, legacyCid, levUuid]) {
    assert.equal(serialized.includes(raw), false, `不得泄露原标识：${raw}`);
  }
  assert.ok(masked.job.message.includes(masked.clientOrderId), 'job.message 内 koru-* 须与 clientOrderId 使用同一别名（L215）');
  assert.ok(masked.job.message.includes(masked.iocId), 'job.message 内 koru-i-* 须与 iocId 使用同一别名');
  assert.ok(masked.notice.includes(masked.pendingId), 'notice 内 koru-bh-* 须与 pendingId 使用同一别名');
  assert.ok(masked.job.rejection.includes(masked.clientOrderId), 'job.rejection 内 koru-* 须脱敏为同一别名');
  assert.ok(masked.lastReason.includes(masked.iocId), 'lastReason 内 koru-* 须脱敏');
  const levInNotice = /杠杆请求 (acct-[0-9a-f]{8})/.exec(masked.notice)?.[1];
  const levInMsg = /杠杆请求 (acct-[0-9a-f]{8})/.exec(masked.job.message)?.[1];
  assert.ok(levInNotice && levInNotice === levInMsg, '不同字段中的杠杆请求 UUID 须映射为同一别名');
  assert.ok(masked.notice.includes('KORU-USDT-SWAP'), '合约名 KORU-USDT-SWAP 不得误打码');
  assert.ok(masked.notice.includes('koru-rebalance'), '模块/路径名 koru-rebalance 不得误打码');
  assert.ok(masked.job.message.includes('crossex-koru-credentials.json'), '文件名不含 koru-* 订单号不应误打码');
});

test('P1-A3 & P2-3: 只读令牌 GET /api/mev/state 脱敏远端 worker.urlHost/workerId，且 statusNote 与 redactDiagnostic 脱敏平台令牌', async () => {
  // 1. Direct redactor + redactDiagnostic verification (urlHost, workerId, statusNote, Bearer/tpr_/tps_/otpauth://).
  assert.equal(identifierField('urlHost'), true);
  assert.equal(identifierField('workerId'), true);

  const secretReadTok = `tpr_${'A'.repeat(43)}`;
  const secretStepUp = `tps_${'B'.repeat(43)}`;
  const secretBearer = 'eyJhbGciOiJIUzI1NiJ9.supersecret';
  const secretOtpauth = 'otpauth://totp/TradingPlatform:op?secret=JBSWY3DPEHPK3PXP&issuer=TP';

  const cleanedDiag = redactDiagnostic(
    `auth Bearer ${secretBearer}; tok=${secretReadTok}; step=${secretStepUp}; uri=${secretOtpauth}; url=https://100.64.9.88:4735/worker`,
  );
  for (const leak of [secretReadTok, secretStepUp, secretBearer, 'JBSWY3DPEHPK3PXP', '100.64.9.88']) {
    assert.equal(cleanedDiag.includes(leak), false, `redactDiagnostic 不得残留敏感值：${leak}`);
  }
  assert.ok(cleanedDiag.includes('Bearer [隐藏]'));
  assert.ok(cleanedDiag.includes('[OTPAUTH]'));
  assert.ok(cleanedDiag.includes('[URL]'));

  const redact = createRedactor(Buffer.alloc(32, 0x42));
  const maskedObj = redact({
    worker: { mode: 'remote', urlHost: '100.64.9.88:4735', workerId: 'hetzner-node-01' },
    watchlist: [{
      status: 'ok',
      statusNote: `上游 10.20.30.40 认证失败 Bearer ${secretBearer} ${secretReadTok} ${secretStepUp} ${secretOtpauth}`,
    }],
  }) as {
    worker: { mode: string; urlHost: string; workerId: string };
    watchlist: { status: string; statusNote: string }[];
  };
  assert.match(maskedObj.worker.urlHost, /^acct-[0-9a-f]{8}$/, 'worker.urlHost 须打码为别名');
  assert.match(maskedObj.worker.workerId, /^acct-[0-9a-f]{8}$/, 'worker.workerId 须打码为别名');
  const serializedObj = JSON.stringify(maskedObj);
  for (const leak of ['100.64.9.88', 'hetzner-node-01', '10.20.30.40', secretBearer, secretReadTok, secretStepUp, 'JBSWY3DPEHPK3PXP']) {
    assert.equal(serializedObj.includes(leak), false, `脱敏结果不得残留：${leak}`);
  }

  // 2. End-to-end HTTP test: portfolio read-only token calling GET /api/mev/state MUST mask worker.urlHost & workerId.
  const s = await start({
    extra: {
      mev: {
        state: () => ({
          mode: 'observe',
          setup: { stage: 'ready', remote: true, rpcHost: '100.64.9.88:4735', owner: ADDRESS },
          worker: { mode: 'remote', status: 'online', urlHost: '100.64.9.88:4735', workerId: 'hetzner-eth-01', stale: false },
          trades: [],
        }),
      } as never,
    },
  });
  try {
    const token = await s.generate(['portfolio'], 'mev-portfolio');
    const res = await s.read(token, '/api/mev/state');
    assert.equal(res.status, 200);
    const body = await res.json() as { worker: { urlHost: string; workerId: string } };
    const text = JSON.stringify(body);
    assert.equal(text.includes('100.64.9.88'), false, 'GET /api/mev/state 严禁泄露远端 Worker IP');
    assert.equal(text.includes('hetzner-eth-01'), false, 'GET /api/mev/state 严禁泄露远端 workerId');
    assert.match(body.worker.urlHost, /^acct-[0-9a-f]{8}$/);
    assert.match(body.worker.workerId, /^acct-[0-9a-f]{8}$/);
  } finally {
    await s.close();
  }
});

test('只读令牌：/api/exdiv-arb/bitget-koru/* 全部读写路由一律返回 403，且 /api/exdiv-arb/state 不泄露任何 Bitget 四腿字段', async () => {
  const s = await start();
  try {
    const token = await s.generate([...READ_SCOPES], 'exdiv-bitget-readonly-check');

    // GET /api/exdiv-arb/bitget-koru/state 禁止只读令牌访问
    assert.equal(readTokenAllows(new URL('/api/exdiv-arb/bitget-koru/state', 'http://x')), false);
    const stateRes = await s.read(token, '/api/exdiv-arb/bitget-koru/state');
    assert.equal(stateRes.status, 403, '只读令牌访问 GET /api/exdiv-arb/bitget-koru/state 须返回 403');
    assert.equal((await stateRes.json() as { code: string }).code, 'read_only');

    // 全部 19 条 Bitget 50× 四腿 POST 路由一律返回 403（加上 GET state 共 20 条）
    const bitgetKoruPostPaths = [
      '/api/exdiv-arb/bitget-koru/refresh',
      '/api/exdiv-arb/bitget-koru/config',
      '/api/exdiv-arb/bitget-koru/accounts/bitget',
      '/api/exdiv-arb/bitget-koru/accounts/binance',
      '/api/exdiv-arb/bitget-koru/accounts/okx/add',
      '/api/exdiv-arb/bitget-koru/accounts/okx/credentials',
      '/api/exdiv-arb/bitget-koru/accounts/okx/update',
      '/api/exdiv-arb/bitget-koru/accounts/okx/remove',
      '/api/exdiv-arb/bitget-koru/preview/plan',
      '/api/exdiv-arb/bitget-koru/preview/open',
      '/api/exdiv-arb/bitget-koru/open',
      '/api/exdiv-arb/bitget-koru/preview/close',
      '/api/exdiv-arb/bitget-koru/close',
      '/api/exdiv-arb/bitget-koru/stop',
      '/api/exdiv-arb/bitget-koru/preview/rebalance',
      '/api/exdiv-arb/bitget-koru/rebalance',
      '/api/exdiv-arb/bitget-koru/reconcile',
      '/api/exdiv-arb/bitget-koru/preview/repair',
      '/api/exdiv-arb/bitget-koru/repair',
      '/api/exdiv-arb/bitget-koru/handoff',
    ];
    for (const path of bitgetKoruPostPaths) {
      assert.equal(readTokenAllows(new URL(path, 'http://x')), false, path);
      const res = await s.read(token, path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: '{}',
      });
      assert.equal(res.status, 403, `只读令牌访问 POST ${path} 须返回 403`);
    }

    // readTokenExDivStateView 白名单投影严禁透出任何 Bitget/OKX 子模块字段或密钥
    const projected = readTokenExDivStateView({
      now: 1,
      settings: {
        mode: 'live', binanceSource: 'dedicated', defaultNotionalUsd: 500, maxSingleNotionalUsd: 2000,
        maxSlippageBp: 30, maxQuoteAgeMs: 10000, binanceTakerFeeBp: 4, hlTakerFeeBp: 4.5,
        alertMinNetYieldBp: 40, alertOpportunityEnabled: false, defaultExitHoldMinutes: 15,
        exemptSymbols: ['KORUUSDT'], revision: 1, updatedAt: 1,
      },
      accounts: {
        binanceSource: 'dedicated', oilBinanceAvailable: false,
        dedicatedBinance: { configured: false, status: 'missing', sourceLabel: null, maskedId: null, extraMasked: null, validUntil: null, updatedAt: null, error: null },
        hyperliquidXyz: { configured: false, status: 'missing', sourceLabel: null, maskedId: null, extraMasked: null, validUntil: null, updatedAt: null, error: null },
        activeBinanceReady: false, activeHlReady: false,
        bitgetAccount: { uidMasked: '7700…1122', apiKeyMasked: 'bg-…key', apiSecret: 'BG-LEAK-SECRET' },
        okxAccount: { uidMasked: '8800…2233', apiKeyMasked: 'okx-…key', apiSecret: 'OKX-LEAK-SECRET' },
      },
      events: [],
      positions: [],
      recentJobs: [],
      busySymbols: [],
      attentionCount: 0,
      lastRefreshAt: 1,
      lastRefreshError: null,
      bitgetKoru: {
        accounts: {
          bitget: { uidMasked: '7700…1122', apiKeyMasked: 'bg-…key', activeSource: 'dedicated' },
          binance: { uidMasked: '6600…3344', apiKeyMasked: 'bn-…key', activeSource: 'dedicated' },
          okx: [{ uidMasked: '8800…2233', apiKeyMasked: 'okx-…key', activeSource: 'dedicated' }],
        },
        exposure: { koruBitgetLongShares: '1000', bindingUid: '7700112233' },
      },
      bitgetKoruDegradedReason: 'SECRET-BITGET-KORU-DEGRADED',
    } as never);
    const serialized = JSON.stringify(projected);
    for (const forbidden of [
      'bitgetKoru', 'bitgetKoruDegradedReason', 'bitgetAccount', 'okxAccount',
      'BG-LEAK-SECRET', 'OKX-LEAK-SECRET', '7700112233', '7700…1122', '6600…3344', '8800…2233', 'SECRET-BITGET-KORU-DEGRADED',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `readTokenExDivStateView 不得泄露子模块字段：${forbidden}`);
    }
  } finally {
    await s.close();
  }
});

test('#153 readTokenApyxExecView 只读令牌白名单绝不放宽：不暴露 recentOrders 或最终性/预对冲证据字段', () => {
  const proofBlockHash = `0x${'9a'.repeat(32)}`;
  const proofAnchorHash = `0x${'8b'.repeat(32)}`;
  const provBlockHash = `0x${'7c'.repeat(32)}`;
  const recentOrderUid = `0x${'6d'.repeat(56)}`;
  const activeOrderUid = `0x${'5e'.repeat(56)}`;
  const projected = readTokenApyxExecView({
    available: true, mode: 'live', status: 'running', bootRecovered: true, bootRecoveryError: null, haltReason: null, blockReason: null,
    configRevision: 1, configUpdatedAt: 1,
    config: { maxTotalUsdc: 3000, hedgeRatio: 0.8, exitTargetRatio: 0.975, maxDailyLossUsd: 500, kyberEnabled: false, kyberSharePct: 0, apyUsdEnabled: false, tiers: [], apyUsdTiers: [] },
    anchor: { ok: true, anchorCr: 1, cappedCr: 1, liveEstimatedCr: 1, strcAdjusted: false, reason: null },
    summary: { openPositionCount: 0, attentionPositionCount: 0, todayRealizedPnlUsd: 0 },
    liveReady: true, liveBlockers: [],
    wallet: { configured: false, mode: 'vault', address: null, tradingAddress: null, operatorAddress: null, vaultAddress: null, expectedOwner: null, approveSupported: false, rpcHost: null, customRpc: false, error: null, onchainError: null, onchain: null, vault: null, pendingApproves: [], pendingVaultTxs: [] },
    binance: { configured: false, accountId: null, accountMode: null, symbol: 'STRCUSDT', book: null, l205BlockedReason: null },
    activeOrders: [{
      orderUid: activeOrderUid, mode: 'live', side: 'buy_apx', baseAsset: 'apxUSD', status: 'open',
      sellAmountRaw: '500000000', buyAmountRaw: '600000000000000000000', executedSellRaw: '0', executedBuyRaw: '0',
      accountedApxRaw: '123456789000000000000', limitPriceUsd: 0.83, discountPct: 8, validTo: 1_775_386_180,
      createdAt: 1, updatedAt: 1, error: null, positionId: 'pos-secret-active-1', rolloverState: 'natural_expired',
      provisionalState: 'provisional_hedged', provisionalBlockNumber: 24_811_595, provisionalBlockHash: provBlockHash,
      provisionalSellRaw: '500000000', provisionalBuyRaw: '605000000000000000000',
      finalizedProofVersion: 1, finalizedBlockHash: proofBlockHash, finalizedAnchorHash: proofAnchorHash,
    }],
    recentOrders: [{
      orderUid: recentOrderUid, mode: 'live', side: 'buy_apx', baseAsset: 'apxUSD', status: 'filled',
      sellAmountRaw: '500000000', buyAmountRaw: '600000000000000000000', executedSellRaw: '500000000', executedBuyRaw: '610000000000000000000',
      accountedApxRaw: '610000000000000000000', limitPriceUsd: 0.83, discountPct: 8, validTo: 1_775_386_180,
      createdAt: 1, updatedAt: 1, error: null, positionId: 'pos-secret-recent-1', rolloverState: 'eoa_rollover_canceled',
      provisionalState: 'finalized', provisionalBlockNumber: 24_811_590, provisionalBlockHash: provBlockHash,
      provisionalSellRaw: '500000000', provisionalBuyRaw: '610000000000000000000',
      finalizedProofVersion: 1, finalizedBlockHash: proofBlockHash, finalizedAnchorHash: proofAnchorHash,
    }],
    activePositions: [],
    updatedAt: 1,
  } as never) as Record<string, unknown>;

  assert.equal('recentOrders' in projected, false, 'readTokenApyxExecView 不得新增 recentOrders 字段');
  const serialized = JSON.stringify(projected);
  for (const forbidden of [
    'recentOrders',
    'finalizedProofVersion',
    'finalizedBlockHash',
    'finalizedAnchorHash',
    'provisionalState',
    'provisionalBlockNumber',
    'provisionalBlockHash',
    'provisionalSellRaw',
    'provisionalBuyRaw',
    'accountedApxRaw',
    'rolloverState',
    'positionId',
    proofBlockHash,
    proofAnchorHash,
    provBlockHash,
    recentOrderUid,
    'pos-secret-active-1',
    'pos-secret-recent-1',
    '123456789000000000000',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `readTokenApyxExecView 不得放宽白名单透出：${forbidden}`);
  }
});

test('只读令牌 HTTP：GET /api/token-regime/alpha-control 允许 public 零别名污染读取，POST /refresh 返回 403 read_only', async () => {
  clock.now = Date.UTC(2026, 11, 29, 10, 0, 0);
  let touchObserved: boolean | undefined;
  let refreshCalls = 0;
  const s = await start({
    extra: {
      moduleHttp: registerModuleHttp([tokenRegimeHttp({
        state: () => ({} as never),
        detail: () => ({} as never),
        alphaControl: (_query, opts) => {
          touchObserved = opts?.touch;
          return {
            generatedAt: clock.now,
            samplingEnabled: true,
            storageAvailable: true,
            storageError: null,
            defaultWindow: { minAgeDays: 45, maxAgeDays: 90 },
            meta: { lastDiscoveryAt: clock.now, lastDeepScanAt: clock.now, universeTotal: 1, inWindow45_90Count: 1, sources: [], updatedAt: clock.now },
            sources: [],
            counts: { total: 1, inDefaultWindow: 1, candidate: 1, candidateInDefaultWindow: 1, watch: 0, rejected: 0 },
            items: [{
              alphaKey: `bsc:${ADDRESS}`,
              alphaId: 'ALPHA_778',
              symbol: 'BTW',
              name: 'Bitway',
              chainNorm: 'bsc',
              chainIdRaw: '56',
              evmChainId: 56,
              contractAddress: ADDRESS,
              contractShort: '0xab12…ab12',
              decimals: 18,
              listingTime: clock.now - 60 * 86_400_000,
              ageDays: 60,
              inDefaultWindow: true,
              onlineTge: true,
              onlineAirdrop: false,
              alphaStatus: 'ACTIVE',
              listingCex: false,
              cexCoinName: null,
              hasPriceMatchedBnSpot: false,
              bnTags: [],
              priceUsd: 0.012,
              marketCapUsd: 24_000_000,
              fdvUsd: 120_000_000,
              circulatingSupply: 2_000_000_000,
              totalSupply: 10_000_000_000,
              alphaLiquidityUsd: 400_000,
              alphaVolume24hUsd: 800_000,
              dexLiquidityUsd: 150_000,
              dexVolume24hUsd: 200_000,
              dexTurnoverToLiq24h: 1.33,
              totalSpotVol24hUsd: 1_000_000,
              totalVol24hUsd: 25_000_000,
              holdersCount: 44_000,
              verdict: 'candidate',
              tier: 'btw_micro',
              windowStage: 'window_b',
              penetrationStatus: 'full',
              vetoCodes: [],
              failedGates: [],
              effectiveControlMinPct: 97.5,
              effectiveControlMaxPct: 98.1,
              trueFloatMinUsd: 2_200_000,
              trueFloatMaxUsd: 3_000_000,
              buckets: {
                penetrationStatus: 'full', source: 'okx_web3_rpc', holderCount: 44_000, rowsAnalyzed: 10, rpcVerifiedCount: 5,
                burnPct: 0, dataAnomalous: false, top10LivePct: 98, top20LivePct: 99, top50LivePct: 99.5, top100LivePct: 99.8,
                hardLockContractPct: 92, controlledEoaPct: 5.5, zeroNonceEoaPct: 2.1, syncRoundZeroNonceClusterPct: 1.5, syncRoundZeroNonceClusterCount: 5,
                koreanCexPct: 0, bridgeSuspectedPct: 0, globalCexCustodyPct: 1.5, retailGlobalCexPct: 0, nonRetailGlobalCexPct: 1.5,
                dexLpPct: 0.1, tailOutsideTop50Pct: 0.5, retailOnchainAndDexPct: 0.6, unclassifiedTop50Pct: 0,
                effectiveControlMinPct: 97.5, effectiveControlMaxPct: 98.1, trueFloatMinPct: 1.9, trueFloatMaxPct: 2.5,
                trueFloatMinUsd: 2_200_000, trueFloatMaxUsd: 3_000_000, hiddenKoreanColdWalletSuspected: false, t2BareEoaRisk: false,
              },
              security: {
                verdict: 'CLEAN', supported: true, source: 'goplus_evm', isMintable: false, isHoneypot: false,
                canTakeBackOwnership: false, transferPausable: false, isBlacklisted: false, selfdestruct: false,
                slippageModifiable: false, isProxy: false, isOpenSource: true, buyTaxPct: 0, sellTaxPct: 0, transferTaxPct: 0,
                holderCount: 44_000, criticalReasons: [], cautionReasons: [], checkedAt: clock.now,
              },
              perp: {
                windowStage: 'window_b', hasBinancePerp: true, perpVenues: ['Binance'], totalOiUsd: 8_000_000, totalPerpVol24hUsd: 24_000_000,
                oiToMcPct: 33, oiToFdvPct: 6.7, minFunding8h: -0.0008, maxFunding8h: -0.0002, compressed1hVenues: [],
                perpCollisionIgnored: false, gateInDelisting: false, venueQuotes: [],
              },
              krw: { krwSpotVol24hUsd: 0, krwSpotSharePct: 0, krwTotalVolSharePct: 0, krwPremiumPct: null, upbitWarning: false, krwCollisionIgnored: false, venues: [] },
              cycle: null,
              unlockLinkage: { watchedTokenId: null, externalReal30dPct: null, externalReal90dPct: null, externalReal90dTokens: 0, nominal90dTokens: 0, nextRealUnlockAt: null },
              topHoldersPreview: [{ address: ADDRESS_UPPER, shortAddress: '0xAB12…AB12', pct: 80, rawPct: 80, bucket: 'hard_lock_contract', isContract: true, nonce: 1, label: 'Vault', fundingSource: null }],
              primaryEvidence: '高控盘候选',
              evidences: [],
              watchedTokenId: null,
              discoveredAt: clock.now,
              deepScannedAt: clock.now,
              updatedAt: clock.now,
            }],
          };
        },
        refreshAlphaControl: async () => {
          refreshCalls += 1;
          return { refreshed: true, cooldownRemainingMs: 0, targetAlphaKey: null, state: {} as never };
        },
        search: async () => ({ query: '', contracts: [], protocols: [], errors: [] }),
        refresh: async () => ({ refreshed: false, cooldownRemainingMs: 0, state: {} as never }),
        saveWatchedToken: () => ({} as never),
        deleteWatchedToken: () => ({} as never),
        saveAddressTag: () => ({} as never),
        deleteAddressTag: () => ({} as never),
        saveUnlockEvent: () => ({} as never),
        deleteUnlockEvent: () => ({} as never),
        alertsView: () => ({} as never),
        saveAlerts: () => ({} as never),
        testAlert: async () => ({ ok: true, robot: 'r', sentAt: clock.now }),
      })]),
    },
  });
  try {
    const pub = await s.generate(['public'], 'alpha-pub');
    const getRes = await s.read(pub, '/api/token-regime/alpha-control?minAgeDays=45&maxAgeDays=90&verdict=candidate');
    assert.equal(getRes.status, 200);
    assert.equal(touchObserved, false, '只读令牌访问必须 touch: false');
    const text = await getRes.text();
    assert.doesNotMatch(text, HEX_RUN, 'HTTP 响应不得残留 40+ hex');
    assert.equal(text.includes('0xab12…ab12'), true);
    assert.equal(text.includes('0xAB12…AB12'), true);

    // 确认未向 read-token.json 写入任何地址别名
    s.tokens!.flush();
    const stored = JSON.parse(readFileSync(join(s.dir, READ_TOKEN_FILE), 'utf8')) as { aliases: unknown[] };
    assert.equal(stored.aliases.length, 0, '公开 Alpha 视图读取不得写入共享别名表');

    // 只读令牌调用 POST /api/token-regime/alpha-control/refresh 必须返回 403 read_only 且不触发刷新
    const postRes = await s.read(pub, '/api/token-regime/alpha-control/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ alphaKey: 'bsc:0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa' }),
    });
    assert.equal(postRes.status, 403);
    assert.equal((await postRes.json() as { code: string }).code, 'read_only');
    assert.equal(refreshCalls, 0);
  } finally {
    await s.close();
  }
});

test('R2: CrossEx cx-* 脱敏、/api/crossex/state?pair 与 /api/crossex/local-history 白名单及 L215 一致别名', () => {
  const pairKey = 'BYBIT_FUTURE_MAGMA_USDT:LONG|BINANCE_FUTURE_MAGMA_USDT:SHORT|qty:1';
  assert.equal(readTokenAllows(new URL(`/api/crossex/state?pair=${encodeURIComponent(pairKey)}`, 'http://x')), true);
  assert.equal(readTokenAllows(new URL(`/api/crossex/local-history?pair=${encodeURIComponent(pairKey)}&view=failures&status=REJECT&limit=20&page=1`, 'http://x')), true);
  assert.equal(readTokenAllows(new URL('/api/crossex/local-history?refresh=1', 'http://x')), false);
  assert.equal(readTokenAllows(new URL('/api/crossex/history', 'http://x')), false);

  const redact = createRedactor(Buffer.alloc(32, 0x5a));
  const cxMaker = 'cx-m-12345678-1234-4123-8123-123456789abc';
  const cxIoc = 'cx-i-12345678-1234-4123-8123-123456789abc-deadbeef01234567';
  const cxBr = 'cx-br-87654321-4321-4321-8321-cba987654321';
  const cxRebAdl = 'cx-reb-adl-abcdef01-2345-4678-9abc-def012345678';
  const cxAdl = 'cx-adl-fedcba98-7654-4321-89ab-0123456789ab';
  const snap: Parameters<typeof readTokenCrossExStateView>[0] = {
    now: 1000, revision: 2, configured: true, bindingVersion: 'bv-1', accountUid: '99887766',
    ledgerBlocked: false, working: false, commanding: false, inBatch: false, leverageBlocked: null,
    pendingLeverage: null, absentAfter: null, pendingId: 'ext-1', pendingFill: '0', pendingPositive: false,
    pendingConflict: false, pendingTrades: [], owned: { GATE: '0', BINANCE: '0', OKX: '0' },
    ownedBySymbol: { BYBIT_FUTURE_MAGMA_USDT: '10', BINANCE_FUTURE_MAGMA_USDT: '0' },
    activePair: {
      id: 'magma', legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' }, ratioMode: 'qty', ratio: '1',
    },
    residualOwned: true,
    job: {
      id: 'job-1', status: 'review', message: `补差 ${cxIoc} 与回退 ${cxBr} 与 ADL ${cxAdl}，文件 crossex-koru-credentials.json`,
      done: '10', batches: 0, nextAt: null, createdAt: 1, validUntil: 99999, updatedAt: 1000,
      pushChecks: [
        { at: 990, reason: '自动修复保护价内深度不足', count: 7, result: '继续自动复查',
          depth: { symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SELL', bookAt: 989, limit: '1.5', best: '1.4', requested: '10', fillable: '0', minimum: '1' } },
        { at: 980, reason: '已核清委托 2249486671820135，原号 ' + cxMaker, result: '订单号 2249486671820135，核对 ' + cxIoc + ' https://secret.test/path?secret=not-public' },
        ...Array.from({length: 20}, (_, i) => ({ at: 970 - i, reason: '旧记录', result: '继续复核' })),
      ],
      plan: { action: 'open', short: 'BINANCE', mode: 'maker', hedgeOrderType: 'market', qty: '10', slice: '10', intervalSec: 10, spreadBps: '0', slippageBps: '200', capital: '100', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' },
      pending: null,
      genericRepair: {
        batch: '12345678-1234-4123-8123-123456789abc', binding: 'bv-1', until: 99999, pair: pairKey,
        beforeA: '0', beforeB: '0', beforeDone: '0', maxA: '10', maxB: '10',
        first: { id: 'first-raw-id', text: cxMaker, venue: 'BYBIT', side: 'BUY', qty: '10', price: '1', reduceOnly: false, status: 'FILLED', terminal: true, filled: '10', average: '1', at: 900 },
        hedged: '0', reduced: '0', reductions: 0, priorReductions: 0, slices: 1,
      },
      autoResume: { attempts: 3, until: 99999, tries: 2, reduces: 0, generic: true },
      lastOrders: [{
        id: 'ext-ord-77', text: cxIoc, venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT',
        side: 'SELL', qty: '10', price: '0.98', reduceOnly: false, status: 'CANCELLED', terminal: true,
        filled: '0', average: null, at: 950, rejectionCode: 'INSUFFICIENT_DEPTH', rejectionReason: `拒单 ${cxRebAdl}`,
      }],
    },
    rebalance: {
      config: DEFAULT_REBALANCE_CONFIG, lastAutoAt: null, lastAutoNyDate: null, pending: null, metrics: null,
      lastResult: { at: 980, status: 'failed', orderId: '2249486671820135', message: '调仓委托 2249486671820135 未成交' },
    },
    notice: '自动调仓委托 2249486671820135 被拒绝',
  };
  Object.assign(snap.job!, { makerStats: { since: 100, settled: 3, withFill: 1, zeroCancelled: 2, samePrice: 1,
    zeroReasons: { asset: 2, order: -1, [cxIoc]: 1, chase: cxMaker }, privateId: cxMaker,
    assetChecks: { echo: 4, refreshed: 1, failed: 0, usdt: -3, other: cxMaker, [cxIoc]: 2 } } });
  Object.assign(snap.job!.lastOrders[0]!, { makerCancel: cxMaker });
  const stateProj = readTokenCrossExStateView(snap);
  const histProj = readTokenCrossExLocalHistoryView({
    now: 1000, source: 'local_ledger', complete: false, note: 'local', pairKey, view: 'failures',
    status: null, truncated: false, page: 1, limit: 30, total: 1,
    summary: { totalOrders: 1, pairedCount: 0, unmatchedCount: 1, byStatus: { CANCELLED: 1 }, byRejectionCode: { INSUFFICIENT_DEPTH: 1 } },
    orders: [{
      id: 'ext-ord-77', text: cxIoc, venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT',
      makerCancel: 'priceGuard',
      side: 'SELL', qty: '10', price: '0.98', reduceOnly: false, status: 'CANCELLED', terminal: true,
      filled: '0', average: null, at: 950, rejectionCode: 'INSUFFICIENT_DEPTH', rejectionReason: `拒单 ${cxRebAdl}`,
    }],
  });
  const sOut = redact(stateProj, '/api/crossex/state') as Record<string, any>;
  const hOut = redact(histProj, '/api/crossex/local-history') as Record<string, any>;
  const dump = JSON.stringify({ sOut, hOut });
  for (const raw of [cxMaker, cxIoc, cxBr, cxRebAdl, cxAdl, 'ext-ord-77', 'first-raw-id', '99887766', '12345678-1234-4123-8123-123456789abc']) {
    assert.equal(dump.includes(raw), false, `不得泄露原文: ${raw}`);
  }
  assert.equal(sOut.job.plan.hedgeOrderType, 'market');
  assert.deepEqual(sOut.job.makerStats, { since: 100, settled: 3, withFill: 1, zeroCancelled: 2, samePrice: 1,
    zeroReasons: { asset: 2 }, assetChecks: { echo: 4, refreshed: 1 } });
  assert.equal(sOut.job.lastOrders[0].makerCancel, undefined);
  assert.equal(hOut.orders[0].makerCancel, 'priceGuard');
  const checks = sOut.job.pushChecks;
  assert.equal(checks.length, 20);
  assert.equal(checks[0].count, 7);
  assert.equal(checks[0].depth.limit, '1.5');
  assert.equal(checks[0].depth.fillable, '0');
  assert.equal(checks[1].count, 1);
  assert.ok(checks[1].resultMessage.includes(sOut.job.lastOrders[0].clientOrderId));
  assert.doesNotMatch(dump, /2249486671820135|not-public/);
  assert.ok(sOut.job.message.includes('crossex-koru-credentials.json'));
  assert.equal(sOut.selectedPairKey, pairKey);
  assert.equal(sOut.job.genericRepair.hasFirst, true);
  assert.ok(!('pendingChecks' in sOut.job.genericRepair) && !('residualChecks' in sOut.job.genericRepair));
  Object.assign(snap.job!.genericRepair!, { pendingChecks: 9, residualChecks: 2 });
  const fresh = readTokenCrossExStateView(snap) as typeof sOut;
  assert.equal(fresh.job.genericRepair.pendingChecks, 9);
  assert.equal(fresh.job.genericRepair.residualChecks, 2);
  const { orderId, message } = sOut.rebalance.lastResult;
  assert.match(orderId, /^acct-[0-9a-f]{8}$/);
  assert.equal(message, '调仓委托 ' + orderId + ' 未成交');
  assert.equal(sOut.notice, '自动调仓委托 ' + orderId + ' 被拒绝');
  assert.ok(checks[1].reason.includes(orderId) && checks[1].resultMessage.includes(orderId));
  assert.equal(sOut.job.genericRepair.batch, undefined);
  assert.equal(sOut.job.autoResume.tries, 2);
  assert.equal(sOut.job.lastOrders[0].orderId, hOut.orders[0].orderId, 'state 与 local-history 须共享订单别名');
  assert.equal(sOut.job.lastOrders[0].clientOrderId, hOut.orders[0].clientOrderId, 'state 与 local-history 须共享客户端单号别名');
  assert.match(sOut.job.lastOrders[0].rejectionReason, /^拒单 acct-[0-9a-f]{8}$/);
  assert.match(hOut.orders[0].rejectionReason, /^拒单 acct-[0-9a-f]{8}$/);
});
