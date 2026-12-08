// A local preview of the monitor page (and the EQN news page, test/news-fake.ts) on the stand-in venues of test/monitor-fake.ts: a simulated executor, the built
// page and the Anthropic, oil, gold/oil, Hynix and perpetual-spread collectors in a throwaway data directory, removed on exit. Nothing goes to the network. Unlike the
// service it takes no account locks and writes no environment marker, so it also runs on Windows.
//   pnpm build:web; node scripts/dev-monitor.ts [--port 4731]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { createSimulatedVenues, SIM_ACCOUNTS, SIM_BINDINGS } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { parseMonitorConfig } from '../src/service/monitor-config.ts';
import { closeMonitor, monitorLoops, monitorStatus, monitorViews, openMonitor, settleMonitor, stopMonitor } from '../src/service/monitor.ts';
import { fakeAnthropicVenues } from '../test/monitor-fake.ts';
import { fakePerpetualVenues } from '../test/perpetual-fake.ts';
import { chainArbFixture, testGateLedger } from '../test/chain-arb-fake.ts';
import { fakeNews } from '../test/news-fake.ts';
import { newsHttp, newsLoop, newsViews } from '../src/service/news.ts';
import { monitorHttp } from '../src/monitor/http.ts';
import { monitorScopes } from '../src/shell-view.ts';
import { demoHttp } from './demo-http.ts';
import { ALERT_GROUPS, openAlertSettings, type AlertGroup } from '../src/service/feishu-alerts.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { createNativeSpreadFunding } from '../src/native-spread/funding.ts';
import { nativeSpreadHttp } from '../src/native-spread/module-http.ts';
import { nativeSpreadExecution } from '../src/service/executor-capabilities.ts';
import { createVarScreenerModule, varScreenerHttp } from '../src/service/var-screener.ts';
import { fakeVarScreener, seedFakeFundingHistory } from '../test/var-screener-fake.ts';
import { FUNDING_HISTORY_STEP_MS, bucketFloor, openVarFundingStore } from '../src/var-screener/funding-store.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4731' }, 'seed-native': { type: 'boolean', default: false }, 'with-var-screener': { type: 'boolean', default: false } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-monitor-'));
// Hynix listed as on the real venues (first settlement 2026-07-10 15:00), so the settled funding backfills in 60-day segments.
const venues = fakeAnthropicVenues({ listedAt: { skhy: Date.UTC(2026, 6, 10, 14), skhx: Date.UTC(2026, 6, 10, 14) } });
// A stand-in Feishu robot for the alert panel (M-3a): queued alerts and test messages print here, an alert counts as sent 2 s
// after it was queued.
const outbox: { text: string; at: number }[] = [];
const lastAlert = new Map<string, number>();
const alertHooks = {
  notify: (text: string) => { outbox.push({ text, at: Date.now() }); process.stdout.write(`[替身飞书·入队] ${text}\n`); return outbox.length; },
  notifyRepeating: (key: string, text: string) => {
    if (Date.now() - (lastAlert.get(key) ?? 0) < 30 * 60_000) return;
    alertHooks.notify(text); lastAlert.set(key, Date.now());
  },
  delivery: (ids: readonly number[]) => new Map(ids.flatMap(id => { const item = outbox[id - 1]; return item ? [[id, { sentAt: Date.now() - item.at >= 2_000 ? item.at + 2_000 : null, attempts: 0, lastError: null, nextAt: item.at }] as const] : []; })),
  robot: () => 'feishuMonitor' as const,
  sendOpportunity: async (text: string, beforeSend: () => void) => {
    beforeSend();
    process.stdout.write(`[替身飞书·渠道确认] ${text}\n`);
  },
  test: async (text: string) => { process.stdout.write(`[替身飞书·测试] ${text}\n`); },
};
const monitor = openMonitor(parseMonitorConfig({ anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} }), dir, { fetchImpl: venues.fetch, WebSocketImpl: venues.WebSocket, variationalFetch: venues.variationalFetch, alertHooks, perpetualOptions: fakePerpetualVenues(), chainArbFetch: chainArbFixture(), gateLedger: testGateLedger() });
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
// Also register a non-top-12 perpetual (ARBUSDT) so browser preview can exercise dynamic native spread import.
const arbRules = { symbol: 'ARBUSDT', kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.0001', quantityStep: '1', minQuantity: '1', maxQuantity: '100000', maxMarketQuantity: '10000', minNotional: '5', catalogVersion: 'sim-1' };
binance.listInstrument(arbRules, { bid: '0.7080', ask: '0.7090' });
bybit.listInstrument(arbRules, { bid: '0.7150', ask: '0.7160' });
binance.setPositionMode(SIM_ACCOUNTS.binance, 'ARBUSDT', 'one-way');
bybit.setPositionMode(SIM_ACCOUNTS.bybit, 'ARBUSDT', 'one-way');
const variational = new SimulatedVenue('variational', Date.now);
const connectors = values['seed-native'] ? [binance, bybit, variational] : [binance, bybit];
const executor = createExecutor({ store, nativeRules: createNativeRules, connectors, transfers: aster, adl: asterTrading, positions: asterTrading });
if (!executor.acquire()) throw new Error('写入租约被占用');

for (const binding of SIM_BINDINGS) executor.registerAccount(binding);
if (values['seed-native']) {
  const varAddr = '0x111122223333444455556666777788889999aaaa';
  const rulesUsdt = { kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.01', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'sim-1' };
  const kaitoUsdt = { symbol: 'KAITOUSDT', kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.001', quantityStep: '1', minQuantity: '1', maxQuantity: '100000', maxMarketQuantity: '10000', minNotional: '5', catalogVersion: 'sim-1' };
  binance.listInstrument({ ...rulesUsdt, symbol: 'ETHUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '3400.00', ask: '3400.50' });
  bybit.listInstrument({ ...rulesUsdt, symbol: 'ETHUSDT', quantityStep: '0.001', minQuantity: '0.001' }, { bid: '3410.00', ask: '3410.50' });
  binance.listInstrument(kaitoUsdt, { bid: '2.020', ask: '2.025' });
  variational.listInstrument({ ...kaitoUsdt, settleAsset: 'USDC' }, { bid: '2.000', ask: '2.005' });
  binance.setPositionMode(SIM_ACCOUNTS.binance, 'ETHUSDT', 'one-way');
  bybit.setPositionMode(SIM_ACCOUNTS.bybit, 'ETHUSDT', 'one-way');
  binance.setPositionMode(SIM_ACCOUNTS.binance, 'KAITOUSDT', 'one-way');
  variational.openAccount(varAddr, { KAITOUSDT: 'one-way' }, '15000');
  executor.registerAccount({ venue: 'variational', environment: 'simulated', accountId: varAddr, accountMode: 'one-way', credentialVersion: 1 });
  binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.05', '98000');
  bybit.setPosition(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short', '0.05', '99100');
  variational.setPosition(varAddr, 'KAITOUSDT', 'long', '200', '1.95');
  binance.setPosition(SIM_ACCOUNTS.binance, 'KAITOUSDT', 'short', '200', '2.04');
  binance.setPosition(SIM_ACCOUNTS.binance, 'ETHUSDT', 'long', '0.5', '3350');
}

// EQN 快讯与异动行情（docs/news.md）也用替身。
const news = { feed: null };
// The Feishu alert switches (docs/feishu-alerts.md) with every group listed; a change only prints here.
const alertSettings = openAlertSettings(join(dir, 'notify.sqlite'), {
  robot: true, groups: () => new Set(Object.keys(ALERT_GROUPS) as AlertGroup[]),
  onChange: text => { process.stdout.write(`[替身飞书·入队] ${text}\n`); },
});
// Stand-in funding rates for the native positions panel: fixed per venue, so the pair nets are visible offline.
const fundingJson = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const nativeFunding = createNativeSpreadFunding({
  fetchImpl: (async (url: string) => {
    const u = new URL(url), symbol = u.searchParams.get('symbol') ?? '';
    const nextFundingTime = (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000;
    if (u.pathname === '/fapi/v1/premiumIndex') return fundingJson({ symbol, lastFundingRate: symbol === 'KAITOUSDT' ? '0.00032' : '0.0001', nextFundingTime });
    if (u.pathname === '/fapi/v1/fundingInfo') return fundingJson([{ symbol: 'KAITOUSDT', fundingIntervalHours: 4 }]);
    if (u.pathname === '/v5/market/tickers') return fundingJson({ retCode: 0, result: { list: [{ symbol, fundingRate: '0.00004', fundingIntervalHour: '8', nextFundingTime: String(nextFundingTime) }] } });
    return new Response('{}', { status: 404 });
  }) as never,
  variationalFetch: (async () => fundingJson({ predicted_funding_rate: 0.1752, funding_interval_s: 3600 })) as never,
});
const monitorPage = monitorViews(monitor);
const screener = values['with-var-screener'] ? (() => {
  seedFakeFundingHistory(dir);
  // 补充 ETH 历史桶（与替身合约价差重叠），方便在「合约价差 → 资金费套利 → 含 Variational」直接验收高稳/较稳/反向与曲线。
  const fundingStore = openVarFundingStore({ dir, now: Date.now, log: () => {} });
  try {
    const latest = bucketFloor(Date.now()) - FUNDING_HISTORY_STEP_MS;
    const totalBuckets = 96 * 4;
    for (let i = totalBuckets - 1; i >= 0; i--) {
      const at = latest - i * FUNDING_HISTORY_STEP_MS;
      const step = totalBuckets - 1 - i;
      fundingStore.record([
        {
          symbol: 'ETH',
          venue: 'binance',
          varAnn: 0.085 + Math.sin(step / 12) * 0.008,
          extAnn: 0.24 + Math.cos(step / 10) * 0.012,
          varSpreadBaseBps: 1.4,
          varSpread1kBps: 1.8,
          varSpread100kBps: 5.5,
          extSpreadBps: 0.6,
          extTakerFeeBps: 5,
        },
        {
          symbol: 'ETH',
          venue: 'bybit',
          varAnn: 0.085 + Math.sin(step / 7) * 0.015,
          extAnn: step === 320 ? 0.05 : 0.19 + Math.cos(step / 8) * 0.02,
          varSpreadBaseBps: 1.4,
          varSpread1kBps: 1.8,
          varSpread100kBps: 5.5,
          extSpreadBps: 0.8,
          extTakerFeeBps: 5.5,
        },
      ], at);
    }
  } finally {
    fundingStore.close();
  }
  return createVarScreenerModule(fakeVarScreener(), dir);
})() : null;
const run = runExecutor({
  executor, store, dir, port, app, passes: ['jobs'],
  ...demoHttp(executor, {
    modules: [
      monitorHttp(monitorPage),
      newsHttp(() => newsViews(news)),
      nativeSpreadHttp(nativeSpreadExecution(executor), { funding: nativeFunding }),
      ...(screener ? [varScreenerHttp(() => screener.views)] : []),
    ],
    flags: { news: true, ...(screener ? { varScreener: true } : {}) },
    monitor: () => monitorScopes(monitorPage.state()),
    views: {
      feishuAlerts: { view: () => alertSettings.view(), save: body => alertSettings.save(body) },
      status: () => ({ monitor: { available: true, error: null, ...monitorStatus(monitor) } }),
    },
  }),
  startedMessage: `行情监控预览（替身行情${screener ? ' + Variational 标的筛选' : ''}）已启动，数据目录 ${dir}`,
  background: context => [
    executor.nativeLoop(context),
    ...monitorLoops(monitor, context),
    newsLoop(news, fakeNews(), context),
    ...(screener ? [screener.run(context)] : []),
  ],
  onStopping: () => stopMonitor(monitor),
  onStopped: async () => { await settleMonitor(monitor); closeMonitor(monitor); alertSettings.close(); },
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/monitor\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });
