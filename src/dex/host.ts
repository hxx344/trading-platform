// DEX 价差引擎的宿主（docs/varlighter.md、docs/dexspread.md 第 11 节）：在 DEX 价差服务（src/dex/main.ts）里运行，执行服务不导入本文件。
// 模块只读公开行情与（有 Var token 时）登录后的询价、只写自己的 varlighter.sqlite，打不开库或采集出错都不影响别的服务。
import { join } from 'node:path';
import { createVarLighterEngine, VarLighterError, type VarLighterEngine } from '../varlighter/engine.ts';
import { DoubleMakerConfigError } from '../varlighter/double-maker.ts';
import type { Connect, FetchLike } from '../varlighter/feeds.ts';
import { LeadError } from '../varlighter/lead.ts';
import { OrderBenchError } from '../varlighter/order-bench.ts';
import { scrub } from '../varlighter/orders.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../varlighter/store.ts';
import { ParamsError } from '../varlighter/strategy.ts';
import { createVarQuoter, tokenFileSource, type TokenSource } from '../varlighter/varquote.ts';
import type { LeadAnalyzeView, LeadSeriesPoint } from '../varlighter/views.ts';
import type { DexAccountsSource } from './keys.ts';
import { dexTradeStatus, type createDexCommandStore } from './command-store.ts';
import type { DexCommandWrite } from './command-write.ts';
import { DEX_COMMANDS, DEX_COMMAND_STATUS, dexCommandOperation, isDexCommandId, isDexOperation, isTradeSubject, type DexOperation } from './trade-commands.ts';
import { createLiveKeysStore } from '../varlighter/livekeys.ts';
import type { DexPageAnswer, DexPageRequest } from './protocol.ts';
import { createVariationalFetch } from '../monitor/variational-transport.ts';
import type { VariationalFetcher } from '../vendor/variational-market.mjs';
import type { LossGateOpenGate } from '../shared/loss-gate-lease.ts';

/**
 * `variationalFetch`：Var token 询价的传输（默认经 python3 传输脚本），测试里换成替身。`tokenSource`：Var token 的来源；
 * DEX 服务里是执行面推来的内存值，不给就读 `dir` 里的 token 文件（本机测试）。
 */
export interface VarLighterOptions { liveKeys?: import('../varlighter/livekeys.ts').LiveKeysStore; traders?: import('../varlighter/engine.ts').EngineOptions['traders']; signerProblem?: () => string | null; lighterAuth?: import('../varlighter/engine.ts').EngineOptions['lighterAuth']; leadStoreFile?: string; /** 逐笔录制库路径；正式运行不给（同目录 ticks.sqlite），本地预览给。 */ tickStoreFile?: string; /** 进程内同步写时启用的参考腿（预览与测试用）。 */ tickBinance?: boolean; tickArcus?: boolean; fetchImpl?: FetchLike; connect?: Connect; now?: () => number; monoNow?: () => number; variationalFetch?: VariationalFetcher; tokenSource?: () => TokenSource; /** 实盘场所账户；不给就是没有配置。 */ accounts?: DexAccountsSource; openGate?: LossGateOpenGate }
export interface VarLighterHolder { engine: VarLighterEngine | null; error: string | null }

export interface VarLighterViews {
  state(): unknown;
  reportSummary?(): unknown;
  overviewSummary?(): unknown;
  symbol(symbol: string | null, hours: string | null, points?: string | null): unknown;
  samples(symbol: string | null, after: string | null, limit: string | null): unknown;
  ticks(symbol: string | null, leg: string | null, after: string | null, limit: string | null): unknown;
  signals(symbol: string | null, after: string | null, limit: string | null): unknown;
  backtest(body: unknown): unknown;
  readiness(): unknown;
  accounts(options?: Partial<ReturnType<typeof parseAccountsQuery>>): unknown;
  accountsRefresh(): unknown;
  settings(body: unknown, command?: DexCommandWrite): unknown;
  pairMode(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  recording(body: unknown): Promise<unknown> | unknown;
  recordingPreview(body: unknown): unknown;
  live(): unknown;
  liveKeys(body: unknown): unknown;
  liveKeysRemove(body: unknown): unknown;
  liveSettings(body: unknown, command?: DexCommandWrite): unknown;
  liveClose(body: unknown, command?: DexCommandWrite): unknown;
  liveDismiss(body: unknown, command?: DexCommandWrite): unknown;
  liveResume(body?: unknown, command?: DexCommandWrite): unknown;
  scalp(options?: { touch?: boolean }): unknown;
  scalpTelemetry(hours: string | null, limit: string | null, symbol: string | null, reportAt?: number): unknown;
  scalpProfit(hours: string | null, points: string | null, symbol: string | null, reportAt?: number): unknown;
  scalpConfig(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  scalpClose(body: unknown, command?: DexCommandWrite): unknown;
  scalpDismiss(body: unknown, command?: DexCommandWrite): unknown;
  scalpResume(body?: unknown, command?: DexCommandWrite): unknown;
  maker(options?: { touch?: boolean }): unknown;
  makerTelemetry(hours: string | null, limit: string | null, symbol: string | null): unknown;
  makerConfig(body: unknown, command?: DexCommandWrite): unknown;
  makerStop(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  makerResetPaper(command?: DexCommandWrite): unknown;
  makerClose(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  makerClearAttention(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  doubleMaker(): unknown;
  doubleMakerConfig(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  doubleMakerAcknowledge(body: unknown, command?: DexCommandWrite): unknown;
  arb(): unknown;
  arbHistory(symbol: string | null, hours: string | null, points?: string | null): Promise<unknown> | unknown;
  arbConfig(body: unknown, command?: DexCommandWrite): Promise<unknown> | unknown;
  arbBacktest(body: unknown): Promise<unknown> | unknown;
  entropyCost(from: string | null, to: string | null, limit: string | null, account?: string | null): unknown;
  entropyCostSync(): unknown;
  rebateLedger(query: { account: string | null; hash: string | null; from: string | null; to: string | null; before: string | null }): unknown;
  rebatePeriod(body: unknown): unknown;
  rebateReceipt(body: unknown): unknown;
  rebateReceiptCorrect(body: unknown): unknown;
  rebateReceiptVoid(body: unknown): unknown;
  lead(options?: { compact?: boolean; fetchCatalog?: boolean }): unknown;
  leadAddWatcher(body: unknown): unknown;
  leadToggleWatcher(body: unknown): unknown;
  leadRemoveWatcher(body: unknown): unknown;
  leadAnalyze(body: unknown): unknown;
  leadClear(body: unknown): unknown;
  leadRefreshCatalog(): unknown;
  orderBench(): unknown;
  orderBenchStart(body: unknown, command?: DexCommandWrite): unknown;
  orderBenchRequestStatus(requestId: string | null): unknown;
  orderBenchStop(body: unknown, command?: DexCommandWrite): unknown;
  orderBenchReconcile(body: unknown, command?: DexCommandWrite): unknown;
  orderBenchSettle(body: unknown, command?: DexCommandWrite): unknown;
  orderBenchClear(): unknown;
  commands(): ReturnType<typeof createDexCommandStore>;
  commandResult(operation: DexOperation, reference: string): unknown;
  failure(error: unknown): { status: number; body: { code: string; message: string }; internal: boolean };
}

export function openVarLighter(dir: string, options: VarLighterOptions, log: (line: string) => void): VarLighterHolder {
  let store: ReturnType<typeof openVarLighterStore> | null = null;
  try {
    store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    const { variationalFetch, tokenSource, ...engineOptions } = options;
    // 没有 token 时询价不发任何请求。
    const quoter = createVarQuoter({ source: tokenSource ?? tokenFileSource(dir), fetcher: variationalFetch ?? createVariationalFetch(), ...(options.now ? { now: options.now } : {}) });
    // 页面录入的实盘凭据放在本服务自己的数据目录里（docs/dexspread.md 第 13 节）。
    return { engine: createVarLighterEngine({ liveKeys: createLiveKeysStore(dir), ...engineOptions, store, log, quoter }), error: null };
  } catch (error) {
    const message = scrub(error instanceof Error ? error.message : String(error));
    // 迁移失败（事务已回滚）等引擎建不起来时也关库，下次启动重试。
    try { store?.close(); } catch { /* 已关闭 */ }
    log(`varlighter: 打不开 ${VARLIGHTER_FILE}，模块停用：${message}`);
    return { engine: null, error: message };
  }
}

export function varLighterViews(holder: VarLighterHolder): VarLighterViews {
  const engine = (): VarLighterEngine => holder.engine ?? (() => { throw new VarLighterError(503, 'unavailable', `Var/Lighter 模块不可用：${holder.error ?? '未启动'}`); })();
  return {
    state: () => engine().views.state(),
    reportSummary: () => engine().views.reportSummary(),
    overviewSummary: () => engine().views.overviewSummary(),
    symbol: (symbol, hours, points) => engine().views.symbolAsync(symbol, hours === null ? undefined : hours, points === null || points === undefined ? undefined : points),
    samples: (symbol, after, limit) => engine().views.samples(symbol, after, limit),
    ticks: (symbol, leg, after, limit) => engine().views.ticks(symbol, leg, after, limit),
    signals: (symbol, after, limit) => engine().views.signals(symbol, after, limit),
    // 剥头皮回测走同一个接口，按 mode 分流（docs/dexspread.md 第 35 节）：执行面的超时与 504 提示照旧适用。
    backtest: body => body !== null && typeof body === 'object' && (body as { mode?: unknown }).mode === 'scalp' ? engine().views.scalpBacktest(body) : engine().views.backtest(body),
    readiness: () => engine().views.readiness(),
    accounts: options => engine().views.accounts(options),
    accountsRefresh: () => engine().views.accountsRefresh(),
    settings: (body, command) => engine().views.settings(body, command),
    pairMode: (body, command) => engine().views.pairMode(body, command),
    recording: body => engine().views.recording(body),
    recordingPreview: body => engine().views.recordingPreview(body),
    live: () => engine().views.live(),
    liveKeys: body => engine().views.liveKeys(body),
    liveKeysRemove: body => engine().views.liveKeysRemove(body),
    liveSettings: (body, command) => engine().views.liveSettings(body, command),
    liveClose: (body, command) => engine().views.liveClose(body, command),
    liveDismiss: (body, command) => engine().views.liveDismiss(body, command),
    liveResume: (body, command) => engine().views.liveResume(body, command),
    scalp: options => engine().views.scalp(options),
    scalpTelemetry: (hours, limit, symbol, reportAt) => engine().views.scalpTelemetry(hours, limit, symbol, reportAt),
    scalpProfit: (hours, points, symbol, reportAt) => engine().views.scalpProfit(hours, points, symbol, reportAt),
    scalpConfig: (body, command) => engine().views.scalpConfig(body, command),
    scalpClose: (body, command) => engine().views.scalpClose(body, command),
    scalpDismiss: (body, command) => engine().views.scalpDismiss(body, command),
    scalpResume: (body, command) => engine().views.scalpResume(body, command),
    maker: options => engine().views.maker(options),
    makerTelemetry: (hours, limit, symbol) => engine().views.makerTelemetry(hours, limit, symbol),
    makerConfig: (body, command) => engine().views.makerConfig(body, command),
    makerStop: (body, command) => engine().views.makerStop(body, command),
    makerResetPaper: command => engine().views.makerResetPaper(command),
    makerClose: (body, command) => engine().views.makerClose(body, command),
    makerClearAttention: (body, command) => engine().views.makerClearAttention(body, command),
    doubleMaker: () => engine().views.doubleMaker(),
    doubleMakerConfig: (body, command) => engine().views.doubleMakerConfig(body, command),
    doubleMakerAcknowledge: (body, command) => engine().views.doubleMakerAcknowledge(body, command),
    arb: () => engine().views.arb(),
    arbHistory: (symbol, hours, points) => engine().views.arbHistory(symbol, hours === null ? undefined : hours, points === null || points === undefined ? undefined : points),
    arbConfig: (body, command) => engine().views.arbConfig(body, command),
    arbBacktest: body => engine().views.arbBacktest(body),
    entropyCost: (from, to, limit, account) => engine().views.entropyCost(from, to, limit, account),
    entropyCostSync: () => engine().views.entropyCostSync(),
    rebateLedger: query => engine().views.rebateLedger(query),
    rebatePeriod: body => engine().views.rebatePeriod(body),
    rebateReceipt: body => engine().views.rebateReceipt(body),
    rebateReceiptCorrect: body => engine().views.rebateReceiptCorrect(body),
    rebateReceiptVoid: body => engine().views.rebateReceiptVoid(body),
    lead: options => engine().views.lead(options),
    leadAddWatcher: body => engine().views.leadAddWatcher(body),
    leadToggleWatcher: body => engine().views.leadToggleWatcher(body),
    leadRemoveWatcher: body => engine().views.leadRemoveWatcher(body),
    leadAnalyze: body => engine().views.leadAnalyze(body),
    leadClear: body => engine().views.leadClear(body),
    leadRefreshCatalog: () => engine().views.leadRefreshCatalog(),
    orderBench: () => engine().views.orderBench(),
    orderBenchStart: (body, command) => engine().views.orderBenchStart(body, command),
    orderBenchRequestStatus: requestId => engine().views.orderBenchRequestStatus(requestId),
    orderBenchStop: (body, command) => engine().views.orderBenchStop(body, command),
    orderBenchReconcile: (body, command) => engine().views.orderBenchReconcile(body, command),
    orderBenchSettle: (body, command) => engine().views.orderBenchSettle(body, command),
    orderBenchClear: () => engine().views.orderBenchClear(),
    commands: () => engine().commands,
    commandResult: (operation, reference) => engine().commandResult(operation, reference),
    failure(error) {
      if (error instanceof VarLighterError || error instanceof LeadError || error instanceof OrderBenchError) {
        return { status: error.status, body: { code: error.code, message: error.message }, internal: false };
      }
      if (error instanceof ParamsError || error instanceof DoubleMakerConfigError) return { status: 400, body: { code: 'invalid_params', message: error.message }, internal: false };
      return { status: 500, body: { code: 'internal', message: 'Var/Lighter 模块内部错误' }, internal: true };
    },
  };
}

export async function varLighterLoop(holder: VarLighterHolder, context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
  if (!holder.engine) return;
  const engine = holder.engine;
  // 启动时已在停服也要关库。
  try { if (!context.stopped()) await engine.loop(context); } finally { holder.engine = null; holder.error = '服务正在停止'; engine.close(); }
}

/**
 * 页面接口的路由表（原来在执行面 http.ts）：`path` 是 `/api/varlighter/` 之后的部分。出错按 `failure` 换成固定文案，
 * 原文只进本服务日志。
 */
function parseLeadCompact(query: URLSearchParams): boolean {
  for (const key of query.keys()) {
    if (key !== 'compact') throw new LeadError(400, 'invalid_param', `未知查询参数 ${key.slice(0, 40)}`);
  }
  const raw = query.get('compact');
  if (raw === null || raw === '0') return false;
  if (raw === '1') return true;
  throw new LeadError(400, 'invalid_param', 'compact 仅支持 0 或 1');
}

function parseAccountsQuery(query: URLSearchParams) {
  const allowed = new Set(['venue', 'trades', 'funding', 'points', 'live']);
  for (const key of query.keys()) {
    if (!allowed.has(key)) throw new VarLighterError(400, 'invalid_params', `账户查询包含未知参数 ${key.slice(0, 40)}`);
  }
  return { venue: query.get('venue'), trades: query.get('trades'), funding: query.get('funding'), points: query.get('points'), live: query.get('live') };
}

function parseArbHistoryQuery(query: URLSearchParams): { symbol: string | null; hours: string | null; points: string | null } {
  const allowed = new Set(['symbol', 'hours', 'points']);
  for (const key of query.keys()) {
    if (!allowed.has(key)) throw new VarLighterError(400, 'invalid_params', `自适应参数历史查询包含未知参数 ${key.slice(0, 40)}`);
  }
  return { symbol: query.get('symbol'), hours: query.get('hours'), points: query.get('points') };
}

function parseScalpTelemetryQuery(query: URLSearchParams): { hours: string | null; limit: string | null; symbol: string | null } {
  const allowed = new Set(['hours', 'limit', 'symbol']);
  for (const key of query.keys()) {
    if (!allowed.has(key)) throw new VarLighterError(400, 'invalid_params', `剥头皮遥测查询包含未知参数 ${key.slice(0, 40)}`);
  }
  return { hours: query.get('hours'), limit: query.get('limit'), symbol: query.get('symbol') };
}

function parseMakerTelemetryQuery(query: URLSearchParams): { hours: string | null; limit: string | null; symbol: string | null } {
  const allowed = new Set(['hours', 'limit', 'symbol']);
  for (const key of query.keys()) {
    if (!allowed.has(key)) throw new VarLighterError(400, 'invalid_params', `预测挂单遥测查询包含未知参数 ${key.slice(0, 40)}`);
  }
  return { hours: query.get('hours'), limit: query.get('limit'), symbol: query.get('symbol') };
}

function parseScalpProfitQuery(query: URLSearchParams): { hours: string | null; points: string | null; symbol: string | null } {
  const allowed = new Set(['hours', 'points', 'symbol']);
  for (const key of query.keys()) {
    if (!allowed.has(key)) throw new VarLighterError(400, 'invalid_params', `剥头皮盈利曲线查询包含未知参数 ${key.slice(0, 40)}`);
  }
  return { hours: query.get('hours'), points: query.get('points'), symbol: query.get('symbol') };
}

function parseLeadAnalyzeQuery(query: URLSearchParams): { body: Record<string, unknown>; events: number; series: number } {
  const allowed = new Set(['symbol', 'leadSource', 'hours', 'from', 'to', 'events', 'series']);
  for (const key of query.keys()) {
    if (!allowed.has(key)) throw new LeadError(400, 'invalid_param', `分析查询包含未知参数 ${key.slice(0, 40)}`);
  }
  const intParam = (name: string, min: number, max: number, fallback: number): number => {
    const raw = query.get(name);
    if (raw === null || raw === '') return fallback;
    if (!/^\d{1,12}$/.test(raw)) throw new LeadError(400, 'invalid_param', `${name} 须为 ${min} 到 ${max} 的整数`);
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new LeadError(400, 'invalid_param', `${name} 须为 ${min} 到 ${max} 的整数`);
    return parsed;
  };
  const numParam = (name: string): number | undefined => {
    const raw = query.get(name);
    if (raw === null || raw === '') return undefined;
    if (!/^-?\d+(?:\.\d+)?$/.test(raw)) throw new LeadError(400, 'invalid_param', `${name} 须为有效数字`);
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw new LeadError(400, 'invalid_param', `${name} 须为有效数字`);
    return parsed;
  };
  const body: Record<string, unknown> = { symbol: query.get('symbol') ?? '' };
  const leadSource = query.get('leadSource');
  if (leadSource !== null && leadSource !== '') body.leadSource = leadSource;
  const from = numParam('from'), to = numParam('to'), hours = numParam('hours');
  if (hours !== undefined && (from !== undefined || to !== undefined)) {
    throw new LeadError(400, 'invalid_param', 'hours 不能与 from/to 同时指定');
  }
  if (from !== undefined) body.from = from;
  if (to !== undefined) body.to = to;
  if (hours !== undefined) body.hours = hours;
  return { body, events: intParam('events', 0, 200, 50), series: intParam('series', 0, 500, 0) };
}

function downsampleLeadSeries(series: readonly LeadSeriesPoint[], limit: number): LeadSeriesPoint[] {
  if (limit <= 0) return [];
  if (series.length <= limit) return [...series];
  if (limit === 1) return [series[series.length - 1]!];
  const out: LeadSeriesPoint[] = [series[0]!];
  const step = (series.length - 1) / (limit - 1);
  for (let i = 1; i < limit - 1; i++) out.push(series[Math.round(i * step)]!);
  out.push(series[series.length - 1]!);
  return out;
}

/**
 * `routePage` 接受的全部写路径（`/api/varlighter/` 之后的相对路径，均为 POST）。
 * 供安全策略覆盖测试枚举与核对；与 `routePage` 内的 POST 分发分支保持一一对应。
 */
export const DEX_PAGE_WRITE_PATHS = [
  'accounts/refresh',
  'backtest',
  'settings',
  'pair-mode',
  'recording',
  'recording/retention-preview',
  'live/keys',
  'live/keys/remove',
  'live/settings',
  'live/close',
  'live/dismiss',
  'live/resume',
  'scalp/config',
  'scalp/close',
  'scalp/dismiss',
  'scalp/resume',
  'maker/config',
  'maker/stop',
  'maker/reset-paper',
  'maker/close',
  'maker/clear-attention',
  'double-maker/config',
  'double-maker/acknowledge',
  'arb/config',
  'arb/backtest',
  'entropy-cost/sync',
  'rebate-ledger/period',
  'rebate-ledger/receipt',
  'rebate-ledger/receipt/correct',
  'rebate-ledger/receipt/void',
  'lead/watchers/add',
  'lead/watchers/toggle',
  'lead/watchers/remove',
  'lead/analyze',
  'lead/clear',
  'lead/catalog',
  'order-bench/start',
  'order-bench/stop',
  'order-bench/reconcile',
  'order-bench/settle',
  'order-bench/clear',
] as const;

export async function routePage(views: VarLighterViews, request: DexPageRequest, log: (line: string) => void, command?: DexCommandWrite): Promise<DexPageAnswer> {
  const { method, path } = request, query = new URLSearchParams(request.query), body = request.body ?? null;
  try {
    if (method === 'GET' && path === 'state') return { status: 200, body: views.state() };
    if (method === 'GET' && path === 'report-summary') return views.reportSummary ? { status: 200, body: views.reportSummary() } : { status: 404, body: { code: 'not_found', message: '接口不存在' } };
    if (method === 'GET' && path === 'overview-summary') return views.overviewSummary ? { status: 200, body: views.overviewSummary() } : { status: 404, body: { code: 'not_found', message: '接口不存在' } };
    if (method === 'GET' && path === 'symbol') return { status: 200, body: await views.symbol(query.get('symbol'), query.get('hours'), query.get('points')) };
    if (method === 'GET' && path === 'samples') return { status: 200, body: views.samples(query.get('symbol'), query.get('after'), query.get('limit')) };
    if (method === 'GET' && path === 'ticks') return { status: 200, body: views.ticks(query.get('symbol'), query.get('leg'), query.get('after'), query.get('limit')) };
    if (method === 'GET' && path === 'signals') return { status: 200, body: views.signals(query.get('symbol'), query.get('after'), query.get('limit')) };
    if (method === 'GET' && path === 'readiness') return { status: 200, body: views.readiness() };
    if (method === 'GET' && path === 'accounts') return { status: 200, body: views.accounts(parseAccountsQuery(query)) };
    if (method === 'POST' && path === 'accounts/refresh') return { status: 200, body: views.accountsRefresh() };
    if (method === 'POST' && path === 'backtest') return { status: 200, body: await views.backtest(body) };
    if (method === 'POST' && path === 'settings') return { status: 200, body: views.settings(body, command) };
    if (method === 'POST' && path === 'pair-mode') return { status: 200, body: await views.pairMode(body, command) };
    if (method === 'POST' && path === 'recording') return { status: 200, body: await views.recording(body) };
    if (method === 'POST' && path === 'recording/retention-preview') return { status: 200, body: views.recordingPreview(body) };
    if (method === 'GET' && path === 'live') return { status: 200, body: views.live() };
    // 凭据的请求体带私钥：这里不记、不回显，出错时也只给固定文案。
    if (method === 'POST' && path === 'live/keys') return { status: 200, body: await views.liveKeys(body) };
    if (method === 'POST' && path === 'live/keys/remove') return { status: 200, body: views.liveKeysRemove(body) };
    if (method === 'POST' && path === 'live/settings') return { status: 200, body: await views.liveSettings(body, command) };
    if (method === 'POST' && path === 'live/close') return { status: 200, body: views.liveClose(body, command) };
    if (method === 'POST' && path === 'live/dismiss') return { status: 200, body: views.liveDismiss(body, command) };
    if (method === 'POST' && path === 'live/resume') return { status: 200, body: views.liveResume(body, command) };
    if (method === 'GET' && path === 'scalp') return { status: 200, body: views.scalp({ touch: request.noFetch !== true }) };
    if (method === 'GET' && path === 'scalp/telemetry') {
      const q = parseScalpTelemetryQuery(query);
      return { status: 200, body: views.scalpTelemetry(q.hours, q.limit, q.symbol, ...(request.reportAt ? [request.reportAt] : [])) };
    }
    if (method === 'GET' && path === 'scalp/profit') {
      const q = parseScalpProfitQuery(query);
      return { status: 200, body: views.scalpProfit(q.hours, q.points, q.symbol, ...(request.reportAt ? [request.reportAt] : [])) };
    }
    if (method === 'POST' && path === 'scalp/config') return { status: 200, body: await views.scalpConfig(body, command) };
    if (method === 'POST' && path === 'scalp/close') return { status: 200, body: views.scalpClose(body, command) };
    if (method === 'POST' && path === 'scalp/dismiss') return { status: 200, body: views.scalpDismiss(body, command) };
    if (method === 'POST' && path === 'scalp/resume') return { status: 200, body: views.scalpResume(body, command) };
    if (method === 'GET' && path === 'maker') return { status: 200, body: views.maker({ touch: request.noFetch !== true }) };
    if (method === 'GET' && path === 'maker/telemetry') {
      const q = parseMakerTelemetryQuery(query);
      return { status: 200, body: views.makerTelemetry(q.hours, q.limit, q.symbol) };
    }
    if (method === 'POST' && path === 'maker/config') return { status: 200, body: views.makerConfig(body, command) };
    if (method === 'POST' && path === 'maker/stop') return { status: 200, body: await views.makerStop(body, command) };
    if (method === 'POST' && path === 'maker/reset-paper') return { status: 200, body: views.makerResetPaper(command) };
    if (method === 'POST' && path === 'maker/close') return { status: 200, body: await views.makerClose(body, command) };
    if (method === 'POST' && path === 'maker/clear-attention') return { status: 200, body: await views.makerClearAttention(body, command) };
    if (method === 'GET' && path === 'double-maker') return { status: 200, body: views.doubleMaker() };
    if (method === 'POST' && path === 'double-maker/config') return { status: 200, body: await views.doubleMakerConfig(body, command) };
    if (method === 'POST' && path === 'double-maker/acknowledge') return { status: 200, body: views.doubleMakerAcknowledge(body, command) };
    if (method === 'GET' && path === 'arb') return { status: 200, body: views.arb() };
    if (method === 'GET' && path === 'arb/history') {
      const q = parseArbHistoryQuery(query);
      return { status: 200, body: await views.arbHistory(q.symbol, q.hours, q.points) };
    }
    if (method === 'POST' && path === 'arb/config') return { status: 200, body: await views.arbConfig(body, command) };
    if (method === 'POST' && path === 'arb/backtest') return { status: 200, body: await views.arbBacktest(body) };
    if (method === 'GET' && path === 'entropy-cost') return { status: 200, body: views.entropyCost(query.get('from'), query.get('to'), query.get('limit'), query.get('account')) };
    if (method === 'POST' && path === 'entropy-cost/sync') return { status: 200, body: await views.entropyCostSync() };
    // 返佣对账凭证（docs/varlighter.md 第 14 节）读写都只对网页会话开放，不进只读令牌。
    if (path === 'rebate-ledger' || path.startsWith('rebate-ledger/')) {
      if (request.noFetch) return { status: 403, body: { code: 'forbidden', message: '需要网页会话' } };
      if (method === 'GET' && path === 'rebate-ledger') return { status: 200, body: views.rebateLedger({ account: query.get('account'), hash: query.get('hash'), from: query.get('from'), to: query.get('to'), before: query.get('before') }) };
      if (method === 'POST' && path === 'rebate-ledger/period') return { status: 200, body: views.rebatePeriod(body) };
      if (method === 'POST' && path === 'rebate-ledger/receipt') return { status: 200, body: views.rebateReceipt(body) };
      if (method === 'POST' && path === 'rebate-ledger/receipt/correct') return { status: 200, body: views.rebateReceiptCorrect(body) };
      if (method === 'POST' && path === 'rebate-ledger/receipt/void') return { status: 200, body: views.rebateReceiptVoid(body) };
    }
    if (method === 'GET' && path === 'lead') return { status: 200, body: await views.lead({ compact: parseLeadCompact(query), fetchCatalog: request.noFetch !== true }) };
    if (method === 'GET' && path === 'lead/analyze') {
      const { body: reqBody, events, series } = parseLeadAnalyzeQuery(query);
      const result = await views.leadAnalyze(reqBody) as LeadAnalyzeView;
      return {
        status: 200,
        body: {
          ...result,
          events: events === 0 ? [] : result.events.slice(0, events),
          series: downsampleLeadSeries(result.series, series),
        },
      };
    }
    if (method === 'POST' && path === 'lead/watchers/add') return { status: 200, body: await views.leadAddWatcher(body) };
    if (method === 'POST' && path === 'lead/watchers/toggle') return { status: 200, body: await views.leadToggleWatcher(body) };
    if (method === 'POST' && path === 'lead/watchers/remove') return { status: 200, body: await views.leadRemoveWatcher(body) };
    if (method === 'POST' && path === 'lead/analyze') return { status: 200, body: await views.leadAnalyze(body) };
    if (method === 'POST' && path === 'lead/clear') return { status: 200, body: await views.leadClear(body) };
    if (method === 'POST' && path === 'lead/catalog') return { status: 200, body: await views.leadRefreshCatalog() };
    if (method === 'GET' && path === 'order-bench') return { status: 200, body: views.orderBench() };
    if (method === 'GET' && path === 'order-bench/request-status') {
      if (request.noFetch) return { status: 403, body: { code: 'forbidden', message: '需要网页会话' } };
      if (query.size !== 1 || !query.has('requestId')) throw new OrderBenchError(400, 'invalid_query', '只接受一个下单测速请求编号');
      return { status: 200, body: views.orderBenchRequestStatus(query.get('requestId')) };
    }
    if (method === 'POST' && path === 'order-bench/start') return { status: 200, body: views.orderBenchStart(body, command) };
    if (method === 'POST' && path === 'order-bench/stop') return { status: 200, body: views.orderBenchStop(body, command) };
    if (method === 'POST' && path === 'order-bench/reconcile') return { status: 200, body: await views.orderBenchReconcile(body, command) };
    if (method === 'POST' && path === 'order-bench/settle') return { status: 200, body: await views.orderBenchSettle(body, command) };
    if (method === 'POST' && path === 'order-bench/clear') return { status: 200, body: views.orderBenchClear() };
  } catch (error) {
    const failure = views.failure(error);
    if (failure.internal) {
      const detail = path === 'live/keys'
        ? '凭据保存发生内部错误（细节已脱敏）'
        : scrub(error instanceof Error ? error.message : '未知错误');
      log(`DEX 价差接口 ${path} 出错：${detail}`);
    }
    return { status: failure.status, body: failure.body };
  }
  return { status: 404, body: { code: 'not_found', message: '不存在' } };
}

export async function routeDexTrade(views: VarLighterViews, request: DexPageRequest, log: (line: string) => void): Promise<DexPageAnswer> {
  const subject = request.tradeSubject;
  if (request.noFetch || !isTradeSubject(subject)) return { status: 403, body: { code: 'read_only', message: '需要原网页会话' } };
  if (request.method === 'GET' && request.path === DEX_COMMAND_STATUS) {
    const query = new URLSearchParams(request.query);
    const operation = query.get('operation'), requestId = query.get('requestId');
    if (query.size !== 2 || !isDexOperation(operation) || !isDexCommandId(requestId, operation)) {
      return { status: 400, body: { code: 'trade_request_query', message: '须提供 DEX 交易请求操作和原编号' } };
    }
    try {
      const result = views.commands().read(operation, requestId, subject, views.commandResult);
      return { status: 200, body: dexTradeStatus(operation, requestId, result) };
    } catch {
      return { status: 503, body: dexTradeStatus(operation, requestId, { state: 'unavailable' }) };
    }
  }
  const operation = dexCommandOperation(request.path);
  if (request.method !== 'POST' || !operation || request.query.length) return { status: 404, body: { code: 'not_found', message: '不存在' } };
  return views.commands().submit(operation, request.body, subject, (body, commit) =>
    routePage(views, { method: 'POST', path: DEX_COMMANDS[operation].path, query: [], body }, log, commit), views.commandResult);
}

/** 同一进程里的转发（测试用）：和经套接字转发的行为一致，只是不经过 DEX 服务。 */
export function localDexForward(views: VarLighterViews, log: (line: string) => void = line => process.stderr.write(`${line}\n`)) {
  return { page: (request: DexPageRequest) => request.tradeSubject ? routeDexTrade(views, request, log) : routePage(views, request, log) };
}
