// 期权模块 Deribit IV 监控页（docs/options.md）的本地预览：离线替身 Deribit 公开行情（BTC 低波正斜率、ETH 高波倒挂），
// 不联网、不用密钥；默认无 Bybit 期权配置（验证独立 IV 模式），加 --with-desk 同时挂载 6 页签联合视图。
//   pnpm build:web; node scripts/dev-options-iv.ts [--port 4742] [--with-desk]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { optionsIvHttp } from '../src/options/iv-http.ts';
import { optionsHttp } from '../src/options/module-http.ts';
import { runExecutor } from '../src/runtime.ts';
import { createOptionsIvService } from '../src/service/options-iv.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4742' },
    'with-desk': { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

function makeOfflineDeribitFetch() {
  return async (url: string): Promise<Response> => {
    const u = new URL(url);
    const now = Date.now();
    const dayFloor = Math.floor(now / DAY_MS) * DAY_MS;
    const currency = u.searchParams.get('currency') || 'BTC';
    const isEth = currency === 'ETH';

    if (u.pathname.endsWith('/get_volatility_index_data')) {
      const res = u.searchParams.get('resolution');
      if (res === '1D') {
        const data = Array.from({ length: 365 }, (_, i) => {
          const base = isEth ? 68 + 18 * Math.sin(i / 22) + (i > 360 ? (i - 360) * 11 : 0)
            : 58 + 14 * Math.sin(i / 25) - (i > 340 ? (i - 340) * 0.65 : 0);
          const v = Math.max(30, Math.round(base * 100) / 100);
          return [dayFloor - (364 - i) * DAY_MS, v, v + 2.5, Math.max(28, v - 2.2), v];
        });
        const last = data.at(-1)!;
        last[4] = isEth ? 104.5 : 43.2;
        last[2] = Math.max(last[2]!, last[4]);
        last[3] = Math.min(last[3]!, last[4]);
        return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: { data, continuation: null } });
      }
      const data = Array.from({ length: 24 * 30 }, (_, i) => {
        const t = now - (24 * 30 - 1 - i) * HOUR_MS;
        const val = isEth
          ? (i > 24 * 29 ? 88 + (i - 24 * 29) * 0.72 : 76 + 4 * Math.sin(i / 18))
          : 44.5 - (i / (24 * 30)) * 1.3 + 0.8 * Math.sin(i / 20);
        const v = Math.round(val * 100) / 100;
        return [t, v, v + 0.6, v - 0.5, v];
      });
      return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: { data, continuation: null } });
    }

    if (u.pathname.endsWith('/get_historical_volatility')) {
      const result = Array.from({ length: 24 * 15 }, (_, i) => {
        const t = now - (24 * 15 - 1 - i) * HOUR_MS;
        const v = isEth ? 82 + 6 * Math.sin(i / 30) : 39.5 + 2.5 * Math.sin(i / 24);
        return [t, Math.round(v * 100) / 100];
      });
      return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result });
    }

    const spot = isEth ? 3_250 : 96_000;
    const tenors = [
      { dte: 7, atmIv: isEth ? 116 : 40.5 },
      { dte: 14, atmIv: isEth ? 109 : 42.0 },
      { dte: 30, atmIv: isEth ? 98 : 44.5 },
      { dte: 75, atmIv: isEth ? 84 : 47.2 },
      { dte: 120, atmIv: isEth ? 79 : 48.6 },
      { dte: 185, atmIv: isEth ? 76 : 49.4 },
    ];
    const multipliers = [0.72, 0.82, 0.90, 1.0, 1.12, 1.25, 1.40, 1.60];
    const instruments: Record<string, unknown>[] = [];
    const books: Record<string, unknown>[] = [];
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

    for (const tenor of tenors) {
      const exp = Math.floor((now + tenor.dte * DAY_MS) / DAY_MS) * DAY_MS + 8 * HOUR_MS;
      const dt = new Date(exp);
      const tag = `${dt.getUTCDate()}${months[dt.getUTCMonth()]}${String(dt.getUTCFullYear()).slice(-2)}`;
      const forward = Math.round(spot * (1 + (tenor.dte / 365) * 0.06));
      for (const mult of multipliers) {
        const step = isEth ? 50 : 1000;
        const strike = Math.round((forward * mult) / step) * step;
        for (const optionType of ['call', 'put'] as const) {
          const code = optionType === 'call' ? 'C' : 'P';
          const name = `${currency}-${tag}-${strike}-${code}`;
          const moneyness = (strike - forward) / forward;
          const smile = Math.abs(moneyness) * 14 + (optionType === 'put' && moneyness < 0 ? 3.2 : 0.8);
          const markIv = Math.round((tenor.atmIv + smile) * 100) / 100;
          const timeVal = Math.max(0.002, (markIv / 100) * Math.sqrt(tenor.dte / 365) * 0.38 * Math.exp(-Math.abs(moneyness) * 2.5));
          const intrinsic = optionType === 'call' ? Math.max(0, (forward - strike) / forward) : Math.max(0, (strike - forward) / forward);
          const mark = Math.round((intrinsic + timeVal) * 10_000) / 10_000;
          const spreadHalf = Math.max(0.0005, mark * (Math.abs(moneyness) > 0.35 ? 0.08 : 0.025));
          const bid = mult === 1.6 && optionType === 'call' ? null : Math.max(0.0005, Math.round((mark - spreadHalf) * 10_000) / 10_000);
          const ask = Math.round((mark + spreadHalf) * 10_000) / 10_000;
          instruments.push({
            instrument_name: name, strike, option_type: optionType, expiration_timestamp: exp,
            is_active: true, tick_size: 0.0005, min_trade_amount: 0.1,
          });
          books.push({
            instrument_name: name, mark_iv: markIv, bid_price: bid, ask_price: ask,
            mid_price: bid !== null ? (bid + ask) / 2 : null, mark_price: mark,
            underlying_price: forward, underlying_index: `SYN.${currency}-${tag}`,
            open_interest: Math.round(120 + (1 - Math.abs(moneyness)) * 680),
            volume: Math.round(15 + (1 - Math.abs(moneyness)) * 90),
            volume_usd: Math.round((15 + (1 - Math.abs(moneyness)) * 90) * mark * forward),
            creation_timestamp: now,
          });
        }
      }
    }
    if (u.pathname.endsWith('/get_instruments')) return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: instruments });
    if (u.pathname.endsWith('/get_book_summary_by_currency')) return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: books });
    return jsonResponse({ error: { message: 'unknown' } });
  };
}

const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-options-iv-'));
const ivService = createOptionsIvService({
  dir,
  options: { fetchImpl: makeOfflineDeribitFetch(), pollMs: 30_000 },
  robotName: '模拟飞书机器人',
  notify: text => { process.stderr.write(`[demo-alert] ${text}\n`); return true; },
  sendTest: async text => { process.stderr.write(`[demo-test] ${text}\n`); },
  log: line => process.stderr.write(`${line}\n`),
});
await ivService.monitor.refreshOnce();

const modules = [optionsIvHttp(ivService.views)];
const flags: Record<string, boolean> = { optionsIv: true };
if (values['with-desk']) {
  flags.options = true;
  modules.push(optionsHttp({
    state: () => ({
      settings: { maxRiskUsd: 500, maxMarginUsd: 1000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutSeconds: 600, feeRate: 0.0003, marginBufferPct: 0.1, marginMode: 'REGULAR_MARGIN' },
      account: 'Bybit ***demo', busy: false, tasks: [], orders: [], tracked: { groupId: null, legs: [], mode: null },
      positions: { rows: [], at: Date.now() }, positionsError: null,
      greeks: { status: 'empty', positionCount: 0, positionsAvailable: true, marketAt: Date.now(), stale: false, totals: { delta: null, gamma: null, vega: null, theta: null }, missing: { delta: [], gamma: [], vega: [], theta: [] } },
      health: { available: false, message: '预览模式未连接实盘账户', updatedAt: Date.now() },
      reconciliation: { error: null, lastSuccessAt: Date.now(), pendingOrders: 0 }, executions: [],
      market: { at: Date.now(), stale: false, error: null },
    }),
    market: () => ({ at: Date.now(), stale: false, index: 96000, error: null, expiries: [], expiry: null, rows: [] }),
    preview: () => ({ preview: null, riskProblem: '预览模式' }),
    performance: () => ({ account: 'demo', sampleSeconds: 60, unassignedCloses: 0, groups: [], series: [], ledger: { count: 0, firstAt: null }, positionsAt: null, error: null }),
    plan: async () => { throw new Error('预览模式不下单'); },
    start: async () => { throw new Error('预览模式不下单'); },
    stop: () => { throw new Error('预览模式不下单'); },
    autoOpen: () => { throw new Error('预览模式不切换'); },
    rfq: () => ({ rfq: null, statusName: null, finished: true, readError: null, quotes: [], quotesAt: null, blocked: '预览模式', settings: { legQty: '0.1', strategyMode: 'iron_condor', maxRiskUsd: 500, maxMarginUsd: 1000 }, market: { at: Date.now(), stale: false }, now: Date.now() }),
    rfqCreate: async () => { throw new Error('预览模式不下单'); },
    rfqExecute: async () => { throw new Error('预览模式不下单'); },
    rfqCancel: async () => { throw new Error('预览模式不下单'); },
  }));
}

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const service = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!service.acquire()) throw new Error('写入租约被占用');
const run = runExecutor({
  executor: service, store, dir, port, app, passes: [],
  ...demoHttp(service, { modules, flags }),
  startedMessage: `期权 IV 监控预览（离线替身）已启动，数据目录 ${dir}`,
  background: context => [ivService.loop(context)],
  onStopped: () => { ivService.close(); },
});
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/options/iv\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });
