import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before, describe, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMarketClient, MarketError } from '../src/market/ipc.ts';
import { createMarketModules } from '../src/market/modules.ts';
import { bindObserverCapabilities, observerDescriptors } from '../src/market/observer-capabilities.ts';
import { createMarketServer } from '../src/market/server.ts';
import { createMonitorData } from '../src/market/monitor-data.ts';
import type { MarketOperations } from '../src/market/protocol.ts';
import type { NativeSpreadDetails } from '../src/native-spread/details.ts';
import type { FlashView } from '../src/news/feed.ts';
import { activeConfig, parseServiceConfig } from '../src/service/config.ts';
import { createVarScreenerDirectory } from '../src/service/var-screener-directory.ts';
import type { StartOptions } from '../src/service/main.ts';
import type { VarListingDetail } from '../src/var-screener/feed.ts';
import { VAR_WS_MARKET_STATUS_URL, VAR_WS_PRICES_URL, type VarScreenerView } from '../src/var-screener/model.ts';
import { parseVarStatsWithQuotes, VAR_STATS_V2_URL } from '../src/vendor/variational-stats.ts';
import { fakeNews } from './news-fake.ts';
import { fakeVarScreener, seedFakeFundingHistory } from './var-screener-fake.ts';

const COOLDOWN_FILE = 'var-screener-retry-at';
const outside = async () => { throw new Error('测试只使用公开行情替身'); };

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, message: string): Promise<T> {
  const until = performance.now() + 8_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await pause(30);
  } while (performance.now() < until);
  throw new Error(message);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function state(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tp-observers-'));
  const executorDir = join(root, 'executor'), marketDir = join(root, 'market');
  mkdirSync(executorDir);
  mkdirSync(marketDir);
  writeFileSync(join(executorDir, 'environment'), 'mainnet\n');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\observers-' + randomUUID() : join(root, 'market.sock');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { executorDir, marketDir, socket };
}

async function listen(socket: string, groups: Readonly<Record<string, MarketOperations>>) {
  const service = createMarketServer(groups, 'observer-test');
  service.server.listen(socket);
  await once(service.server, 'listening');
  return async () => {
    const closed = once(service.server, 'close');
    service.close();
    await closed;
  };
}

let startServiceLoader: Promise<typeof import('../src/service/main.ts')['startService']> | undefined;
function loadStartService() {
  startServiceLoader ??= (async () => {
    // The production entry uses Linux kernel account locks. On Windows the test mounts no accounts.
    const entry = new URL('../src/service/main.ts', import.meta.url).href;
    const liveSetup = new URL('../src/live/setup.ts', import.meta.url).href;
    const emptyLocks = 'export * from ' + JSON.stringify(liveSetup) + ';'
      + 'export async function holdAccountLocks(accounts) { if (accounts.length) throw Error("测试不得装配交易账户"); return { release() {} }; }';
    const hooks = process.platform === 'linux' ? undefined : registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === entry && specifier === '../live/setup.ts') {
          return { url: 'data:text/javascript,' + encodeURIComponent(emptyLocks), shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
    const mod = await import(entry).finally(() => hooks?.deregister()) as typeof import('../src/service/main.ts');
    return mod.startService;
  })();
  return startServiceLoader;
}

async function executor(dir: string, socket: string, options: Partial<StartOptions>, disabled = false) {
  const startService = await loadStartService();
  const config = activeConfig(parseServiceConfig({ secretsFile: join(dir, 'unused.json'), pairs: [],
    ...(disabled ? { news: false, varScreener: false } : {}) }));
  const access = join(dir, 'access-url');
  rmSync(access, { force: true });
  const run = await startService({
    config, dir, port: 0, marketSocketPath: socket, secrets: { accounts: new Map(), feishu: null },
    fetchImpl: outside, monitorFetch: outside, variationalFetch: outside, updateFetch: outside, mevOptions: { fetchImpl: outside },
    ...options,
  });
  try {
    const link = await waitFor(() => existsSync(access) ? readFileSync(access, 'utf8').trim().split('\n').at(-1) : undefined, '执行服务未监听');
    const login = await fetch(link, { redirect: 'manual' });
    const cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
    const page = (path: string, init: RequestInit = {}) => fetch(new URL(path, link), { ...init, headers: { cookie, ...init.headers } });
    const watch = (symbols: string[], csrf = true) => page('/api/var-screener/watch', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(csrf ? { 'x-pa-executor': '1' } : {}) },
      body: JSON.stringify({ symbols }),
    });
    const readToken = async () => {
      const response = await page('/api/read-token/generate', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({ name: 'observers', scopes: ['public'] }),
      });
      assert.equal(response.status, 200);
      const { token } = await response.json() as { token: string };
      return (path: string, init: RequestInit = {}) => fetch(new URL(path, link), { ...init, headers: { authorization: 'Bearer ' + token, ...init.headers } });
    };
    return { stop: run.shutdown, page, watch, readToken, open: (path: string) => fetch(new URL(path, link)) };
  } catch (error) {
    await run.shutdown();
    throw error;
  }
}

function reportSocket(onClose: () => void, opens = false) {
  return {
    addEventListener(type: string, listener: (...args: never[]) => void) {
      if (type === 'open' && opens) queueMicrotask(listener);
    },
    send() {},
    close: onClose,
  };
}

describe('market-observers', { concurrency: 3 }, () => {
before(async () => { await loadStartService(); });
test('公开观察只绑定所属宿主上的公开能力', () => {
  const cb = () => {};
  const news = { open: cb, flash: cb, moves: cb };
  assert.throws(() => bindObserverCapabilities('executor', observerDescriptors.newsMarket, news), /不能装配到 executor/);
  assert.throws(() => bindObserverCapabilities('market', observerDescriptors.varMarket, { open: cb, view: cb, watch: cb }), /缺少必需能力：directory/);
  assert.throws(() => bindObserverCapabilities('market', observerDescriptors.newsMarket, { ...news, watch: cb }), /未声明的能力：watch/);
  assert.throws(() => bindObserverCapabilities('market', observerDescriptors.newsMarket, { ...news, credentials: cb }), /未知能力：credentials/);
  assert.deepEqual(bindObserverCapabilities('market', observerDescriptors.newsMarket, news), news);
});

test('Var 的他所费率只把执行面行情订阅算作监控运行', () => {
  const monitor = createMonitorData({ perpetual: { exchanges: [] } });
  const releaseRanking = monitor.fundingFeed.retain();
  const reader = new AbortController();
  try {
    assert.equal(monitor.screenerFunding.running(), false);
    monitor.stream('monitor.perpetual.quotes', null, () => {}, reader.signal);
    assert.equal(monitor.screenerFunding.running(), true);
    reader.abort();
    assert.equal(monitor.screenerFunding.running(), false);
  } finally { reader.abort(); releaseRanking(); monitor.close?.(); }
});

test('新 market 启用声明、私有 IPC 与执行面 HTTP 保留 Var/EQN 行为并按代替换 Native 目录', { timeout: 28_000 }, async t => {
  const { executorDir, marketDir, socket } = state(t);
  const news = fakeNews(), varFake = fakeVarScreener();
  const lastChannels: string[] = [], activeMarketSockets = new Set<string>();
  let oldStarts = 0, directStatsReads = 0;
  let holdRead: (() => Promise<void>) | undefined;
  const startMarket = () => {
    const groups = createMarketModules(marketDir, {
      news: {
        ...news, log() {},
        fetchImpl: (url, init) => {
          lastChannels.push(new URL(url).searchParams.get('channel') ?? '');
          return news.fetchImpl!(url, init);
        },
        connect: () => {
          activeMarketSockets.add('news');
          return reportSocket(() => activeMarketSockets.delete('news'), true);
        },
      },
      varScreener: {
        ...varFake, log() {}, externalFundingFallback: false,
        connect: url => {
          activeMarketSockets.add(url);
          const upstream = varFake.connect!(url);
          return { ...upstream, close() { activeMarketSockets.delete(url); upstream.close(); } };
        },
      },
    });
    return listen(socket, { ...groups, varScreener: { ...groups.varScreener, async call(op, input, signal) {
      const reply = await groups.varScreener.call(op, input, signal);
      if (op === 'varScreener.view') await holdRead?.();
      return reply;
    } } });
  };
  let stopMarket: (() => Promise<void>) | undefined = await startMarket();
  let running: Awaited<ReturnType<typeof executor>> | undefined;
  const probe = createMarketClient(socket);
  try {
    assert.deepEqual(await probe.call('news.capability', null), { protocol: 1 });
    assert.deepEqual(await probe.call('varScreener.capability', null), { protocol: 1, active: false });
    await assert.rejects(probe.call('news.flash', { owner: randomUUID() }), error => error instanceof MarketError && error.status === 503);
    await assert.rejects(probe.call('varScreener.view', { owner: randomUUID(), authorization: 'test' }), error => error instanceof MarketError && error.status === 400);
    assert.deepEqual([...activeMarketSockets], [], '新 market 在旧 executor 仍可运行时只响应探测');

    running = await executor(executorDir, socket, {
      news: { fetchImpl: outside, connect() { oldStarts++; return reportSocket(() => {}); } },
      varScreener: { fetchImpl: outside, connect() { oldStarts++; return reportSocket(() => {}); } },
      monitorFetch: (url, init) => {
        if (url === VAR_STATS_V2_URL) { directStatsReads++; return varFake.fetchImpl!(url, init); }
        return outside();
      },
    });
    const app = running;
    const tokenGet = await app.readToken();
    assert.equal((await app.open('/api/news')).status, 401);
    assert.equal((await app.open('/api/var-screener')).status, 401);
    const flash = await waitFor(async () => {
      const res = await app.page('/api/news');
      const body = await res.json() as FlashView;
      return res.ok && body.items.length ? body : undefined;
    }, '未补回 EQN 快讯');
    assert.ok(flash.items[0]?.url?.startsWith('https://'));
    const tokenFlash = await (await tokenGet('/api/news')).json() as { items: { url?: string; link: string }[] };
    assert.equal(tokenFlash.items[0]?.link, flash.items[0]?.url);
    assert.equal(tokenFlash.items[0]?.url, undefined);
    assert.deepEqual([...new Set(lastChannels)], ['main']);
    assert.equal((await tokenGet('/api/news/moves')).status, 200);
    await waitFor(() => lastChannels.includes('tfmoves') ? true : undefined, 'EQN 异动令牌读取没有续期');
    for (const channel of ['pricechange', 'oi', 'major', 'tfmoves']) assert.ok(lastChannels.includes(channel));

    const nativePath = '/api/native-spread/symbols';
    const readNative = async () => await (await app.page(nativePath)).json() as { source: string; bases: string[] };
    const projected = await waitFor(async () => {
      const installed = await readNative();
      return installed.source === 'var-screener' ? installed : undefined;
    }, 'Var 未在无页面读取时投影动态目录');
    assert.ok(projected.bases.includes('MCD'));
    assert.deepEqual(await probe.call('varScreener.capability', null), { protocol: 1, active: true });
    const compact = await (await tokenGet('/api/var-screener?compact=1&onlyOpen=1')).json() as VarScreenerView;
    assert.ok(compact.items.some(item => item.symbol === 'MCD' && item.name === ''));
    assert.ok(compact.items.every(item => item.marketStatus !== 'closed'));
    assert.ok(!activeMarketSockets.has(VAR_WS_PRICES_URL), 'Var 令牌不唤醒实时标记价');
    assert.equal((await tokenGet('/api/var-screener?extra=1')).status, 403);
    assert.equal((await tokenGet('/api/var-screener/watch', { method: 'POST' })).status, 403);
    assert.equal((await app.watch(['MCD'], false)).status, 403);
    assert.equal((await app.watch(['-PERP'])).status, 400);
    assert.equal((await app.page('/api/var-screener?onlyOpen=bad')).status, 400);
    const viewed = await app.page('/api/var-screener');
    assert.ok(viewed.ok);
    assert.ok(activeMarketSockets.has(VAR_WS_PRICES_URL), '页面读唤醒实时标记价');
    assert.deepEqual(await (await app.watch(['MCD'])).json(), { watching: ['MCD'], limit: 20 });
    const first = await app.page('/api/news', { headers: { 'x-pa-read-cache': '1' } });
    assert.ok(first.headers.has('x-pa-read-version'));
    assert.equal((await app.page('/api/news', { headers: { 'x-pa-read-cache': first.headers.get('x-pa-read-version')! } })).status, 204);
    assert.equal(oldStarts, 0);
    const details = () => app.page('/api/native-spread/details?symbol=MCDUSDT&longVenue=binance&shortVenue=variational&quantity=1');
    const detail = await (await details()).json() as NativeSpreadDetails;
    assert.equal(detail.short.assetClass, 'equity');
    assert.equal(detail.short.funding.intervalHours, 8);
    assert.equal(detail.short.indicative, null, '目录快照不充当认证执行盘口');
    assert.equal(detail.pair.execOpenSpreadPct, null);
    assert.equal(directStatsReads, 0, '详情读取同代投影，无需再请求统计');
    assert.equal((await app.page('/api/var-screener')).status, 200);

    const entered = deferred(), release = deferred();
    holdRead = () => { entered.resolve(); return release.promise; };
    const pending = app.page('/api/var-screener');
    await entered.promise;
    await stopMarket();
    stopMarket = undefined;
    release.resolve();
    holdRead = undefined;
    assert.equal((await pending).status, 503, '断链丢弃旧同行在途应答');
    assert.equal((await app.page('/api/news')).status, 503);
    await waitFor(async () => (await readNative()).source === 'static' ? true : undefined, '旧目录未清除');
    assert.equal(oldStarts, 0, '协议断开不启动本地采集');
    const fallback = await (await details()).json() as NativeSpreadDetails;
    assert.equal(fallback.short.assetClass, 'equity');
    assert.equal(directStatsReads, 1, '原生详情沿用按需公开直读回退');

    stopMarket = await startMarket();
    await waitFor(async () => (await readNative()).source === 'var-screener' ? true : undefined, '新 market 未重建目录');
    await running.stop();
    running = undefined;
    assert.equal(activeMarketSockets.size, 0, '停止 executor 即撤销 market 的全部采集声明');
    assert.deepEqual(await probe.call('varScreener.capability', null), { protocol: 1, active: false });
    const probePath = fileURLToPath(new URL('../src/market/probe.ts', import.meta.url));
    await promisify(execFile)(process.execPath, [probePath, '--socket', socket, '--var-idle']);
    running = await executor(executorDir, socket, { news: {}, varScreener: {} }, true);
    assert.equal((await running.page('/api/news')).status, 404);
    assert.equal((await running.page('/api/var-screener')).status, 404);
    assert.equal(activeMarketSockets.size, 0, '只有 executor 重启时停用的采集仍保持关闭');
  } finally {
    probe.close();
    await running?.stop();
    await stopMarket?.();
  }
});

test('旧 market 明确缺少操作才启动本地 Var，接管和回退交接两侧 429 截止', { timeout: 28_000 }, async t => {
  const { executorDir, marketDir, socket } = state(t);
  const stateFile = join(marketDir, COOLDOWN_FILE), oldFile = join(executorDir, COOLDOWN_FILE);
  const events: string[] = [];
  let localStarts = 0, localFetches = 0, marketFetches = 0;
  let now = Date.now();
  let stopMarket: (() => Promise<void>) | undefined;
  let running: Awaited<ReturnType<typeof executor>> | undefined;
  const oldDeadline = () => readFileSync(oldFile, 'utf8').trim();
  const startNew = (status: number) => listen(socket, createMarketModules(marketDir, { varScreener: {
    now: () => now, log() {},
    connect: url => {
      assert.equal(url, VAR_WS_MARKET_STATUS_URL);
      events.push('market start');
      return reportSocket(() => events.push('market stop'));
    },
    fetchImpl: async () => {
      marketFetches++;
      return new Response('{"listings":[]}', { status, headers: { 'retry-after': '95' } });
    },
  } }));
  try {
    stopMarket = await listen(socket, {});
    running = await executor(executorDir, socket, { varScreener: {
      now: () => now, log() {},
      connect: url => {
        localStarts++;
        assert.equal(url, VAR_WS_MARKET_STATUS_URL);
        events.push('legacy start');
        return reportSocket(() => events.push('legacy stop'));
      },
      fetchImpl: async () => {
        localFetches++;
        return new Response('', { status: 429, headers: { 'retry-after': '90' } });
      },
    } });
    await waitFor(() => existsSync(oldFile) ? true : undefined, '旧同行未启用本地限流采集');
    assert.deepEqual(events, ['legacy start']);
    assert.equal(localFetches, 1);
    assert.equal(oldDeadline(), String(now + 90_000));

    await stopMarket();
    stopMarket = await startNew(200);
    await waitFor(() => existsSync(stateFile) ? true : undefined, '新 market 没有接收旧限流期限');
    assert.equal(readFileSync(stateFile, 'utf8').trim(), oldDeadline());
    assert.equal(marketFetches, 0, '新 market 继承旧截止时间');
    assert.deepEqual(events.slice(0, 3), ['legacy start', 'legacy stop', 'market start']);

    await stopMarket();
    stopMarket = undefined;
    now += 100_000;
    stopMarket = await startNew(429);
    await waitFor(() => oldDeadline() === String(now + 95_000) ? true : undefined, '没有把新 429 截止同步到旧状态文件');
    assert.equal(readFileSync(stateFile, 'utf8').trim(), oldDeadline());
    assert.equal(marketFetches, 1);

    await stopMarket();
    stopMarket = undefined;
    assert.equal((await running.page('/api/var-screener')).status, 503);
    assert.equal(localStarts, 1, '连接失败不等同于旧同行');
    stopMarket = await listen(socket, {});
    await waitFor(() => localStarts === 2 ? true : undefined, '回退到旧同行后未恢复本地采集');
    assert.equal(localFetches, 1, '旧目录镜像保护回退后的限流期限');
    assert.equal(marketFetches, 1);
  } finally {
    await running?.stop();
    await stopMarket?.();
  }
});

test('Native 目录分批提交、拒绝跨快照更新并保留实际接收时间', () => {
  let now = Date.now();
  const fetchedAt = now;
  const { snapshot } = parseVarStatsWithQuotes({ listings: [{ ticker: 'MCD-PERP', name: "McDonald's", mark_price: 200 }] }, fetchedAt);
  const row: VarListingDetail = {
    listing: snapshot.listings[0]!, fetchedAt, quotes: null, marketStatus: 'open', confirmedRwaKind: null,
    livePrice: { state: 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null },
  };
  const directory = createVarScreenerDirectory(() => now);
  directory.apply({ type: 'directory', fetchedAt, first: true, last: false, bases: ['BTC', 'MCD'], rows: [row] });
  assert.equal(directory.nativeBases(), null, '未收齐的目录不对外发布');
  directory.apply({ type: 'directory', fetchedAt, first: false, last: true, rows: [] });
  assert.deepEqual(directory.nativeBases(), ['BTC', 'MCD']);
  directory.apply({ type: 'directory', fetchedAt, first: true, last: true, rows: [{ ...row, marketStatus: 'closed', confirmedRwaKind: 'equity' }] });
  assert.equal(directory.listingDetail('mcd')?.marketStatus, 'closed');
  assert.equal(directory.listingDetail('mcd')?.confirmedRwaKind, 'equity');
  assert.throws(() => directory.apply({ type: 'directory', fetchedAt: fetchedAt + 1, first: true, last: true, rows: [] }), /目录帧无效/);
  now += 10 * 60_000 + 1;
  assert.equal(directory.listingDetail('MCD'), null);
  assert.equal(directory.nativeBases(), null);
  directory.clear();
  now = fetchedAt;
  assert.equal(directory.listingDetail('MCD'), null);
});

test('跨进程 Var 历史资金费 IPC、只读令牌白名单与旧 market 404 优雅降级', { timeout: 28_000 }, async t => {
  const { executorDir, marketDir, socket } = state(t);
  seedFakeFundingHistory(marketDir);
  let stopMarket: (() => Promise<void>) | undefined;
  let running: Awaited<ReturnType<typeof executor>> | undefined;
  const activeSockets = new Set<string>();
  const startMarket = (blockHistoryOps = false) => {
    const news = fakeNews();
    const varFake = fakeVarScreener();
    const groups = createMarketModules(marketDir, {
      news: { ...news, log() {}, connect: () => reportSocket(() => {}, true) },
      varScreener: {
        ...varFake,
        log() {},
        connect: url => {
          activeSockets.add(url);
          const upstream = varFake.connect!(url);
          return { ...upstream, close() { activeSockets.delete(url); upstream.close(); } };
        },
      },
    });
    return listen(socket, {
      ...groups,
      varScreener: {
        ...groups.varScreener,
        async call(op, input, signal) {
          if (blockHistoryOps && (op === 'varScreener.fundingStats' || op === 'varScreener.history')) {
            throw new MarketError('未知公开采集操作', 404);
          }
          return groups.varScreener.call(op, input, signal);
        },
      },
    });
  };
  try {
    stopMarket = await startMarket(false);
    running = await executor(executorDir, socket, {
      news: { fetchImpl: outside, connect: () => reportSocket(() => {}) },
      varScreener: { fetchImpl: outside, connect: () => reportSocket(() => {}) },
    });
    const app = running;
    await waitFor(async () => {
      const res = await app.page('/api/var-screener/funding-stats?window=24h');
      return res.status === 200 ? await res.json() as { pairs: unknown[] } : undefined;
    }, 'Var 历史资金费统计未就绪');

    const statsRes = await app.page('/api/var-screener/funding-stats?window=7d');
    assert.equal(statsRes.status, 200);
    const statsBody = await statsRes.json() as { window: string; persisted: boolean; pairs: { symbol: string; venue: string; grade: string }[] };
    assert.equal(statsBody.window, '7d');
    assert.equal(statsBody.persisted, true);
    assert.ok(statsBody.pairs.some(p => p.symbol === 'ALT1' && p.venue === 'binance' && p.grade === 'high'));

    const histRes = await app.page('/api/var-screener/history?symbol=ALT1&venue=binance&hours=24');
    assert.equal(histRes.status, 200);
    const histBody = await histRes.json() as { symbol: string; venue: string; points: unknown[]; stats: { grade: string } | null };
    assert.equal(histBody.symbol, 'ALT1');
    assert.equal(histBody.venue, 'binance');
    assert.ok(histBody.points.length >= 16);
    assert.equal(histBody.stats?.grade, 'high');

    // 参数校验与未登录拦截
    assert.equal((await app.open('/api/var-screener/funding-stats?window=24h')).status, 401);
    assert.equal((await app.open('/api/var-screener/history?symbol=ALT1&venue=binance&hours=24')).status, 401);
    assert.equal((await app.page('/api/var-screener/funding-stats?window=99d')).status, 400);
    assert.equal((await app.page('/api/var-screener/history?symbol=ALT1&venue=unknown&hours=24')).status, 400);
    assert.equal((await app.page('/api/var-screener/history?symbol=ALT1&venue=binance&hours=99')).status, 400);

    // 只读令牌白名单：放行合法参数（含 venue/sufficient 裁切参数），拒绝多余参数，且不唤醒 WS /prices。
    const tokenGet = await app.readToken();
    assert.equal((await tokenGet('/api/var-screener/funding-stats?window=24h')).status, 200);
    const filteredStats = await tokenGet('/api/var-screener/funding-stats?window=24h&venue=binance&sufficient=1');
    assert.equal(filteredStats.status, 200);
    const filteredBody = await filteredStats.json() as { pairs: { venue: string; sufficient: boolean }[] };
    assert.ok(filteredBody.pairs.length > 0 && filteredBody.pairs.every(p => p.venue === 'binance' && p.sufficient));
    assert.equal((await tokenGet('/api/var-screener/funding-stats?window=24h&extra=1')).status, 403);
    assert.equal((await tokenGet('/api/var-screener/history?symbol=ALT1&venue=binance&hours=24')).status, 200);
    assert.equal((await tokenGet('/api/var-screener/history?symbol=ALT1&venue=binance&hours=24&extra=1')).status, 403);
    assert.ok(!activeSockets.has(VAR_WS_PRICES_URL), '只读令牌读取历史接口不唤醒 WS /prices');

    // market 正常断连停服期间应返回 503（不误判为旧版本 501）。
    await stopMarket();
    stopMarket = undefined;
    await waitFor(async () => (await app.page('/api/var-screener/funding-stats?window=24h')).status === 503 ? true : undefined, 'market 断连后未返回 503');
    assert.equal((await app.page('/api/var-screener/history?symbol=ALT1&venue=binance&hours=24')).status, 503);

    // 切换为模拟旧版 market（对新操作返回 404）：主视图保持 200，新接口优雅降级返回 501。
    stopMarket = await startMarket(true);
    await waitFor(async () => (await app.page('/api/var-screener')).status === 200 ? true : undefined, '旧版 market 重连后主视图未恢复');
    assert.equal((await app.page('/api/var-screener')).status, 200);
    const degradedStats = await app.page('/api/var-screener/funding-stats?window=24h');
    assert.equal(degradedStats.status, 501);
    assert.equal((await degradedStats.json() as { code: string }).code, 'unsupported');
    const degradedHist = await app.page('/api/var-screener/history?symbol=ALT1&venue=binance&hours=24');
    assert.equal(degradedHist.status, 501);
  } finally {
    await running?.stop();
    await stopMarket?.();
  }
});
});
