// Pure DOM-free helpers, formatting, and validation for CEX 接针（Gate + Bitget -> Binance）.
import type { CexWickThreadView } from '../../../src/cex-wick/http.ts';
import type { CexWickSetupView, UnsettledDbReport } from '../../../src/cex-wick/setup.ts';
import type { WickStateView, VenueStateView } from '../../../src/cex-wick/engine.ts';
import type {
  CatchVenueId,
  UniverseSymbolEntry,
  VenueSourceKind,
  VenueWickConfig,
  WickConfig,
  WickDirection,
  WickEngineStatus,
  WickMode,
  WickPositionRecord,
  WickPositionStatus,
  WickRecordingExportResult,
  WickRecordingExportTable,
  WickSymbolBudgetState,
  WickTierProfile,
} from '../../../src/cex-wick/types.ts';

export type CexWickTab = 'overview' | 'universe' | 'settings' | 'history';

export type CexWickStatePayload =
  | (WickStateView & CexWickThreadView & { setup: CexWickSetupView })
  | { setup: CexWickSetupView; legacyAsterNotice?: UnsettledDbReport | null };

export const hasActiveWickEngine = (
  payload: CexWickStatePayload | null | undefined,
): payload is WickStateView & CexWickThreadView & { setup: CexWickSetupView } =>
  Boolean(payload && typeof payload === 'object' && 'config' in payload && 'venues' in payload);

export const cexWickHref = (tab: CexWickTab): string =>
  tab === 'overview' ? '#/cex-wick' : `#/cex-wick/${tab}`;

export const CATCH_VENUE_LABELS: Record<CatchVenueId, string> = {
  gate: 'Gate',
  bitget: 'Bitget',
};

export const catchVenueLabel = (venue: CatchVenueId | 'binance'): string =>
  venue === 'binance' ? 'Binance' : CATCH_VENUE_LABELS[venue];

export const SOURCE_KIND_LABELS: Record<VenueSourceKind, string> = {
  dedicated: '独立密钥',
  platform: '复用平台账户',
};

export const WICK_STATUS_LABELS: Record<WickEngineStatus, string> = {
  stopped: '已停止',
  shadow: '模拟运行中',
  running: '实盘运行中',
  pausing: '正在暂停',
  paused: '已暂停',
  draining: '退场停机中',
  halted: '熔断停机',
};

export const STATUS_TONES: Record<WickEngineStatus, 'ok' | 'warn' | 'err' | 'info' | 'muted'> = {
  stopped: 'muted',
  shadow: 'info',
  running: 'ok',
  pausing: 'warn',
  paused: 'warn',
  draining: 'warn',
  halted: 'err',
};

export const DIRECTION_LABELS: Record<WickDirection, string> = {
  long_catch: '接多（多接针 / 空BN）',
  short_catch: '接空（空接针 / 多BN）',
};

export const POSITION_STATUS_LABELS: Record<WickPositionStatus, string> = {
  hedging: '对冲中',
  hedged: '已对冲持仓',
  unwinding: '平仓中',
  closed: '已平仓',
  attention: '待人工核对',
};

export const POSITION_STATUS_TONES: Record<WickPositionStatus, 'ok' | 'warn' | 'err' | 'info' | 'muted'> = {
  hedging: 'warn',
  hedged: 'info',
  unwinding: 'warn',
  closed: 'muted',
  attention: 'err',
};

export const BUDGET_STATE_LABELS: Record<WickSymbolBudgetState, string> = {
  quoting: '正常挂单',
  budget_skipped: '预算跳过',
  budget_trimmed: '预算裁减',
  leverage_pending: '待设杠杆',
};

export const RECORDING_TABLE_LABELS: Record<WickRecordingExportTable, string> = {
  events: '关键事件',
  scans: '选币扫描',
  books: '盘口快照',
  trades: '成交逐笔',
};

export const RECORDING_EVENT_LABELS: Record<string, string> = {
  wick_spike: '插针触发',
  momentum_cancel: '急涨急跌撤单',
  quote_place: '挂单',
  quote_cancel: '撤单',
  quote_gtx_reject: 'GTX 拒单',
  quote_budget_skip: '预算跳过',
  shadow_fill: '模拟成交',
  shadow_hedge: '模拟对冲',
  shadow_unwind_trigger: '模拟平仓触发',
  shadow_close: '模拟平仓完成',
  ws_outage: 'WS 断连',
  feed_gap: '行情缺口',
};

export const fmtUsd = (value: string | number | null | undefined, digits = 2): string => {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return '—';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

export const fmtSignedUsd = (value: string | number | null | undefined, digits = 2): string => {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${n > 0 ? '+' : n < 0 ? '-' : ''}$${abs}`;
};

export const fmtNum = (value: string | number | null | undefined, digits = 4): string => {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
};

export const fmtBps = (value: number | null | undefined, digits = 1): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)} bps`;
};

export const fmtPct = (value: number | null | undefined, digits = 2): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}%`;
};

export const fmtFeeRatePct = (rate: string | number | null | undefined): string => {
  if (rate === null || rate === undefined || rate === '') return '—';
  const n = typeof rate === 'number' ? rate : Number(rate);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(4).replace(/\.?0+$/, '')}%`;
};

export const fmtDateTime = (ts: number | null | undefined): string => {
  if (ts === null || ts === undefined || !Number.isFinite(ts) || ts <= 0) return '—';
  const d = new Date(ts);
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

export const fmtAge = (ageMs: number | null | undefined): string => {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(ageMs)) return '—';
  if (ageMs < 1_000) return `${Math.max(0, Math.round(ageMs))}ms`;
  if (ageMs < 60_000) return `${(ageMs / 1_000).toFixed(1)}s`;
  return `${Math.floor(ageMs / 60_000)}m${Math.floor((ageMs % 60_000) / 1_000)}s`;
};

export const fmtRemaining = (untilMs: number | null | undefined, nowMs = Date.now()): string | null => {
  if (untilMs === null || untilMs === undefined || !Number.isFinite(untilMs)) return null;
  const rem = Math.max(0, Math.ceil((untilMs - nowMs) / 1_000));
  if (rem === 0) return null;
  const min = Math.floor(rem / 60);
  const sec = rem % 60;
  return min > 0 ? `${min}分${sec}秒` : `${sec}秒`;
};

export function canOperateWick(state: Pick<WickStateView, 'status'> & CexWickThreadView): { ok: boolean; reason: string | null } {
  if (state.thread) {
    if (!state.thread.running) return { ok: false, reason: '策略工作线程未运行' };
    if (state.thread.restarting) return { ok: false, reason: '策略工作线程正在自动重启恢复中，请稍候' };
    if (!state.thread.ready) return { ok: false, reason: state.thread.degradedReason ?? '策略工作线程尚未就绪' };
  }
  if (state.status === 'halted') return { ok: false, reason: '引擎处于熔断停机状态，请先核查原因后再尝试清零启动' };
  return { ok: true, reason: null };
}

export function canStartLive(
  state: Pick<WickStateView, 'observeOnly'> & { setup?: Pick<CexWickSetupView, 'liveReady'> },
): boolean {
  if (state.observeOnly) return false;
  if (state.setup && !state.setup.liveReady) return false;
  return true;
}

export function venueHealthTone(
  v: VenueStateView,
  mode?: WickMode,
  status?: WickEngineStatus,
  venueError?: string | null,
): 'ok' | 'warn' | 'err' | 'muted' {
  if (!v.configured) return 'muted';
  if (!v.enabled) return 'muted';
  if (status === 'stopped') return 'muted';
  if (venueError) return 'err';
  if (v.wsOutageGuarded || v.marginGuarded || v.pausedReason) return 'warn';
  if (v.liveReady === false || mode === 'shadow') {
    return v.publicFeedHealth.connected ? 'ok' : 'warn';
  }
  if (!v.publicFeedHealth.connected && v.publicFeedHealth.subscribedCount === 0) return 'warn';
  if (!v.streamHealthy || !v.privateStreamHealth.connected) return 'warn';
  return 'ok';
}

export function venueHealthLabel(
  v: VenueStateView,
  mode?: WickMode,
  status?: WickEngineStatus,
  venueError?: string | null,
): string {
  if (!v.configured) return '未配置';
  if (!v.enabled) return '已开关关闭';
  if (status === 'stopped') return v.liveReady === false ? '观察待启动' : '待启动';
  if (venueError) return '选币异常';
  if (v.wsOutageGuarded) return 'WS 断连保护中';
  if (v.marginGuarded) return '低余保证金暂停';
  if (v.pausedReason) return `暂停：${v.pausedReason}`;
  if (v.liveReady === false || mode === 'shadow') {
    if (v.publicFeedHealth.connected) return '公开行情正常';
    if (v.publicFeedHealth.subscribedCount === 0) return '无候选标的';
    return '公开流重连中';
  }
  if (!v.publicFeedHealth.connected && v.publicFeedHealth.subscribedCount === 0) return '无候选标的';
  if (!v.streamHealthy) return '行情未就绪';
  if (!v.privateStreamHealth.connected) return '私有推流未连接';
  return '运行正常';
}

export function liveStartConfirmText(state: WickStateView): string {
  const activeVenues: string[] = [];
  if (state.venues.gate.configured && state.config.venues.gate.enabled) activeVenues.push('Gate');
  if (state.venues.bitget.configured && state.config.venues.bitget.enabled) activeVenues.push('Bitget');
  const venueSummary = activeVenues.length ? activeVenues.join(' + ') : '无已启用的接针所（仅空跑对账）';
  const bnSource = state.account.binanceSource === 'oil'
    ? '复用 oil Binance'
    : `独立 Binance (${state.account.binanceAccountIdMasked ?? '—'})`;
  return [
    '确认以「实盘模式」启动 CEX 接针？将向真实交易所挂单并对冲！',
    '',
    `• 启用的接针场所：${venueSummary}`,
    `• Binance 对冲账户：${bnSource}`,
    `• 全局总持仓名义上限：$${state.config.maxTotalNotionalUsd.toLocaleString('en-US')}（最多 ${state.config.maxActiveSymbols} 币种）`,
    `• 单日最大亏损熔断：$${state.config.dailyLossLimitUsd}，连续亏损 ${state.config.maxConsecutiveLosses} 笔触发冷静`,
  ].join('\n');
}

export function buildHistoryPath(params: {
  mode: WickMode | 'all';
  venue: CatchVenueId | 'all';
  limit?: number;
  before?: string | null;
}): string {
  const qs = new URLSearchParams();
  qs.set('mode', params.mode);
  qs.set('venue', params.venue);
  qs.set('limit', String(params.limit ?? 30));
  if (params.before) qs.set('before', params.before);
  return `/api/cex-wick/history?${qs.toString()}`;
}

export interface RecordingSampleFilter {
  table: WickRecordingExportTable;
  venue: CatchVenueId | 'binance' | 'all';
  symbol: string;
}

export function buildRecordingSamplePath({ table, venue, symbol }: RecordingSampleFilter):
  { ok: true; path: string } | { ok: false; error: string } {
  const contract = symbol.trim().toUpperCase();
  if (venue !== 'all' && venue !== 'gate' && venue !== 'bitget' && !(table === 'books' && venue === 'binance')) {
    return { ok: false, error: `${RECORDING_TABLE_LABELS[table]}不支持该场所，请重新选择` };
  }
  if ((table === 'books' || table === 'trades') && (venue === 'all' || !contract)) {
    return { ok: false, error: `查询${RECORDING_TABLE_LABELS[table]}须选择场所并填写合约` };
  }
  if (contract && !/^[A-Z0-9]{1,24}$/.test(contract)) {
    return { ok: false, error: '合约须为 1–24 位英文字母或数字' };
  }
  const qs = new URLSearchParams({ table, latest: '1', limit: '50' });
  if (venue !== 'all') qs.set('venue', venue);
  if (contract) qs.set('symbol', contract);
  return { ok: true, path: `/api/cex-wick/recording/export?${qs}` };
}

export function parseRecordingSample(raw: unknown, table: WickRecordingExportTable): WickRecordingExportResult {
  const result = raw as WickRecordingExportResult;
  if (result?.latest !== true || result.nextAfter !== null) {
    throw new Error('服务未返回倒序样本，请刷新页面后重试');
  }
  if (result.table !== table || !Array.isArray(result.items) || result.items.length > 50 ||
      result.items.some(item => !item || typeof item !== 'object')) {
    throw new Error('录制样本格式异常，请重新查询');
  }
  return result;
}

export function filterUniverseEntries(
  entries: readonly UniverseSymbolEntry[],
  venueFilter: CatchVenueId | 'all',
  query: string,
): UniverseSymbolEntry[] {
  const q = query.trim().toUpperCase();
  return entries.filter(item => {
    if (venueFilter !== 'all' && item.venue !== venueFilter) return false;
    if (!q) return true;
    return item.symbol.includes(q) || item.baseAsset.includes(q);
  });
}

// ---- Strategy config draft & validation (mirrors src/cex-wick/types.ts normalizeWickConfig 1:1) ----------

export interface WickVenueDraft {
  enabled: boolean;
  maxSymbols: string;
  minVol24hUsd: string;
  minDepth50BpsUsd: string;
  maxSpreadBps: string;
  minTrades24h: string;
  tierAMinDepth50BpsUsd: string;
  tierAMaxSlip5kBps: string;
  tierBMinDepth50BpsUsd: string;
  tierBMaxSlip2kBps: string;
  tierCMinDepth50BpsUsd: string;
  tierCMaxSlip500Bps: string;
  tierABps: string;
  tierANotionalUsd: string;
  tierAMaxSymbolSideUsd: string;
  tierBBps: string;
  tierBNotionalUsd: string;
  tierBMaxSymbolSideUsd: string;
  tierCBps: string;
  tierCNotionalUsd: string;
  tierCMaxSymbolSideUsd: string;
  leverage: string;
  maxTotalNotionalUsd: string;
  maxActiveSymbols: string;
  minFreeMarginRatio: string;
  makerFeeRatePct: string;
  takerFeeRatePct: string;
}

export interface WickConfigDraft {
  scanIntervalSec: string;
  excludeTopCaps: boolean;
  allowMultiplier: boolean;
  minBinanceVol24hUsd: string;
  maxPriceDivergencePct: string;
  maxLiveBasisBps: string;
  maxAbsFundingRatePct: string;
  fundingFreezeMin: string;
  shrinkTriggerBps: string;
  expandTriggerBps: string;
  minRestMs: string;
  maxRestRefreshPerMin: string;
  momentum1sBps: string;
  momentum5sBps: string;
  momentumCooldownSec: string;
  btc1mCrashBps: string;
  btcCrashExtraBps: string;
  bookFreshnessMs: string;
  symbolBookFreshnessMs: string;
  hedgeSlip1Bps: string;
  hedgeSlip2Bps: string;
  hedgeMarketFallback: boolean;
  hedgeMaxSpreadBps: string;
  shadowHedgeDelayMs: string;
  shadowHedgeSlipBps: string;
  unwindMode: WickConfig['unwindMode'];
  exitTargetBps: string;
  exitCaptureRatio: string;
  maxHoldMinutes: string;
  makerUnwindTimeoutSec: string;
  preFundingCloseMin: string;
  maxTotalNotionalUsd: string;
  maxActiveSymbols: string;
  dailyLossLimitUsd: string;
  maxConsecutiveLosses: string;
  lossPauseMinutes: string;
  maxNakedExposureUsd: string;
  maxNakedDurationSec: string;
  allowlistText: string;
  denylistText: string;
  shadowRecordingEnabled: boolean;
  shadowRecordingRetentionDays: string;
  venues: Record<CatchVenueId, WickVenueDraft>;
}

const pctString = (rate: number): string => String(Number((rate * 100).toFixed(4)));

export function draftFromVenueConfig(v: VenueWickConfig): WickVenueDraft {
  return {
    enabled: v.enabled,
    maxSymbols: String(v.maxSymbols),
    minVol24hUsd: String(v.minVol24hUsd),
    minDepth50BpsUsd: String(v.minDepth50BpsUsd),
    maxSpreadBps: String(v.maxSpreadBps),
    minTrades24h: String(v.minTrades24h),
    tierAMinDepth50BpsUsd: String(v.tierAMinDepth50BpsUsd),
    tierAMaxSlip5kBps: String(v.tierAMaxSlip5kBps),
    tierBMinDepth50BpsUsd: String(v.tierBMinDepth50BpsUsd),
    tierBMaxSlip2kBps: String(v.tierBMaxSlip2kBps),
    tierCMinDepth50BpsUsd: String(v.tierCMinDepth50BpsUsd),
    tierCMaxSlip500Bps: String(v.tierCMaxSlip500Bps),
    tierABps: String(v.tierA.bps),
    tierANotionalUsd: String(v.tierA.notionalUsd),
    tierAMaxSymbolSideUsd: String(v.tierA.maxSymbolSideUsd),
    tierBBps: String(v.tierB.bps),
    tierBNotionalUsd: String(v.tierB.notionalUsd),
    tierBMaxSymbolSideUsd: String(v.tierB.maxSymbolSideUsd),
    tierCBps: String(v.tierC.bps),
    tierCNotionalUsd: String(v.tierC.notionalUsd),
    tierCMaxSymbolSideUsd: String(v.tierC.maxSymbolSideUsd),
    leverage: String(v.leverage),
    maxTotalNotionalUsd: String(v.maxTotalNotionalUsd),
    maxActiveSymbols: String(v.maxActiveSymbols),
    minFreeMarginRatio: String(v.minFreeMarginRatio),
    makerFeeRatePct: pctString(v.makerFeeRate),
    takerFeeRatePct: pctString(v.takerFeeRate),
  };
}

export function draftFromConfig(cfg: WickConfig): WickConfigDraft {
  return {
    scanIntervalSec: String(cfg.scanIntervalSec),
    excludeTopCaps: cfg.excludeTopCaps,
    allowMultiplier: cfg.allowMultiplier,
    minBinanceVol24hUsd: String(cfg.minBinanceVol24hUsd),
    maxPriceDivergencePct: String(cfg.maxPriceDivergencePct),
    maxLiveBasisBps: String(cfg.maxLiveBasisBps),
    maxAbsFundingRatePct: String(cfg.maxAbsFundingRatePct),
    fundingFreezeMin: String(cfg.fundingFreezeMin),
    shrinkTriggerBps: String(cfg.shrinkTriggerBps),
    expandTriggerBps: String(cfg.expandTriggerBps),
    minRestMs: String(cfg.minRestMs),
    maxRestRefreshPerMin: String(cfg.maxRestRefreshPerMin),
    momentum1sBps: String(cfg.momentum1sBps),
    momentum5sBps: String(cfg.momentum5sBps),
    momentumCooldownSec: String(cfg.momentumCooldownSec),
    btc1mCrashBps: String(cfg.btc1mCrashBps),
    btcCrashExtraBps: String(cfg.btcCrashExtraBps),
    bookFreshnessMs: String(cfg.bookFreshnessMs),
    symbolBookFreshnessMs: String(cfg.symbolBookFreshnessMs),
    hedgeSlip1Bps: String(cfg.hedgeSlip1Bps),
    hedgeSlip2Bps: String(cfg.hedgeSlip2Bps),
    hedgeMarketFallback: cfg.hedgeMarketFallback,
    hedgeMaxSpreadBps: String(cfg.hedgeMaxSpreadBps),
    shadowHedgeDelayMs: String(cfg.shadowHedgeDelayMs),
    shadowHedgeSlipBps: String(cfg.shadowHedgeSlipBps),
    unwindMode: cfg.unwindMode,
    exitTargetBps: String(cfg.exitTargetBps),
    exitCaptureRatio: String(cfg.exitCaptureRatio),
    maxHoldMinutes: String(cfg.maxHoldMinutes),
    makerUnwindTimeoutSec: String(cfg.makerUnwindTimeoutSec),
    preFundingCloseMin: String(cfg.preFundingCloseMin),
    maxTotalNotionalUsd: String(cfg.maxTotalNotionalUsd),
    maxActiveSymbols: String(cfg.maxActiveSymbols),
    dailyLossLimitUsd: String(cfg.dailyLossLimitUsd),
    maxConsecutiveLosses: String(cfg.maxConsecutiveLosses),
    lossPauseMinutes: String(cfg.lossPauseMinutes),
    maxNakedExposureUsd: String(cfg.maxNakedExposureUsd),
    maxNakedDurationSec: String(cfg.maxNakedDurationSec),
    allowlistText: cfg.allowlist.join(', '),
    denylistText: cfg.denylist.join(', '),
    shadowRecordingEnabled: cfg.shadowRecordingEnabled,
    shadowRecordingRetentionDays: String(cfg.shadowRecordingRetentionDays),
    venues: {
      gate: draftFromVenueConfig(cfg.venues.gate),
      bitget: draftFromVenueConfig(cfg.venues.bitget),
    },
  };
}

const SYMBOL_TOKEN = /^[A-Z0-9]{1,24}$/;

export function parseSymbolListText(raw: string, label: string): string[] {
  const items = raw
    .split(/[\s,，;；]+/)
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);
  if (items.length > 200) throw new Error(`${label}不能超过 200 项`);
  const out = new Set<string>();
  for (const token of items) {
    if (!SYMBOL_TOKEN.test(token)) throw new Error(`${label}含有无效代码：${token}`);
    const full = token.endsWith('USDT') ? token : `${token}USDT`;
    if (full.length > 24) throw new Error(`${label}合约代码过长：${full}`);
    out.add(full);
  }
  return [...out];
}

function parseNum(raw: string, label: string, min: number, max: number, integer = false): number {
  const clean = raw.trim();
  if (!clean) throw new Error(`${label}不能为空`);
  const n = Number(clean);
  if (!Number.isFinite(n)) throw new Error(`${label}须为有效数字`);
  if (integer && !Number.isSafeInteger(n)) throw new Error(`${label}须为整数`);
  if (n < min || n > max) throw new Error(`${label}须在 [${min}, ${max}] 范围内`);
  return n;
}

function parseTier(
  bpsRaw: string,
  notionalRaw: string,
  maxSideRaw: string,
  label: string,
  allowDisable: boolean,
): WickTierProfile {
  const bps = parseNum(bpsRaw, `${label}偏离 bps`, 20, 900);
  const notionalClean = notionalRaw.trim();
  if (!notionalClean) throw new Error(`${label}挂单金额不能为空`);
  const notionalUsd = Number(notionalClean);
  if (!Number.isFinite(notionalUsd)) throw new Error(`${label}挂单金额须为有效数字`);
  if (!(allowDisable && notionalUsd === 0) && (notionalUsd < 20 || notionalUsd > 50_000)) {
    throw new Error(
      allowDisable
        ? `${label}挂单金额须为 0（禁用）或在 [20, 50000] 之间`
        : `${label}挂单金额须在 [20, 50000] 之间`,
    );
  }
  const maxSymbolSideUsd = parseNum(maxSideRaw, `${label}单币单侧上限`, 50, 100_000);
  if (maxSymbolSideUsd < notionalUsd) {
    throw new Error(`${label}单币单侧上限不能小于单档挂单金额`);
  }
  return { bps, notionalUsd, maxSymbolSideUsd };
}

function parsePctToRate(raw: string, label: string, minRate: number, maxRate: number): number {
  const pct = parseNum(raw, label, minRate * 100, maxRate * 100);
  return Math.round(pct * 1e6) / 1e8;
}

function validateVenueDraft(venue: CatchVenueId, d: WickVenueDraft, shrinkTriggerBps: number): VenueWickConfig {
  const prefix = CATCH_VENUE_LABELS[venue];
  const tierA = parseTier(d.tierABps, d.tierANotionalUsd, d.tierAMaxSymbolSideUsd, `${prefix} A 档`, false);
  const tierB = parseTier(d.tierBBps, d.tierBNotionalUsd, d.tierBMaxSymbolSideUsd, `${prefix} B 档`, false);
  const tierC = parseTier(d.tierCBps, d.tierCNotionalUsd, d.tierCMaxSymbolSideUsd, `${prefix} C 档`, true);
  if (shrinkTriggerBps >= tierA.bps || shrinkTriggerBps >= tierB.bps || shrinkTriggerBps >= tierC.bps) {
    throw new Error(`${prefix} 逆向逼近撤单阈值 (${shrinkTriggerBps} bps) 必须小于 A/B/C 档偏离`);
  }
  return {
    enabled: d.enabled,
    maxSymbols: parseNum(d.maxSymbols, `${prefix} 最多选币数`, 1, 80, true),
    minVol24hUsd: parseNum(d.minVol24hUsd, `${prefix} 最小 24h 成交额`, 5_000, 100_000_000),
    minDepth50BpsUsd: parseNum(d.minDepth50BpsUsd, `${prefix} 最小 ±50bps 深度`, 200, 500_000),
    maxSpreadBps: parseNum(d.maxSpreadBps, `${prefix} 最大盘口点差`, 5, 300),
    minTrades24h: parseNum(d.minTrades24h, `${prefix} 最小 24h 成交笔数`, 0, 100_000, true),
    tierAMinDepth50BpsUsd: parseNum(d.tierAMinDepth50BpsUsd, `${prefix} A 档深度门槛`, 5_000, 5_000_000),
    tierAMaxSlip5kBps: parseNum(d.tierAMaxSlip5kBps, `${prefix} A 档 5k 滑点上限`, 1, 100),
    tierBMinDepth50BpsUsd: parseNum(d.tierBMinDepth50BpsUsd, `${prefix} B 档深度门槛`, 2_000, 5_000_000),
    tierBMaxSlip2kBps: parseNum(d.tierBMaxSlip2kBps, `${prefix} B 档 2k 滑点上限`, 1, 150),
    tierCMinDepth50BpsUsd: parseNum(d.tierCMinDepth50BpsUsd, `${prefix} C 档深度门槛`, 1_000, 5_000_000),
    tierCMaxSlip500Bps: parseNum(d.tierCMaxSlip500Bps, `${prefix} C 档 500 滑点上限`, 1, 150),
    tierA,
    tierB,
    tierC,
    leverage: parseNum(d.leverage, `${prefix} 杠杆`, 1, 20, true),
    maxTotalNotionalUsd: parseNum(d.maxTotalNotionalUsd, `${prefix} 场所总持仓上限`, 200, 500_000),
    maxActiveSymbols: parseNum(d.maxActiveSymbols, `${prefix} 同时持有最多币种`, 1, 30, true),
    minFreeMarginRatio: parseNum(d.minFreeMarginRatio, `${prefix} 最低保留可用比例`, 0.1, 0.9),
    makerFeeRate: parsePctToRate(d.makerFeeRatePct, `${prefix} Maker 费率(%)`, -0.001, 0.01),
    takerFeeRate: parsePctToRate(d.takerFeeRatePct, `${prefix} Taker 费率(%)`, 0, 0.02),
  };
}

export function validateDraft(draft: WickConfigDraft): { ok: true; config: WickConfig } | { ok: false; error: string } {
  try {
    const shrinkTriggerBps = parseNum(draft.shrinkTriggerBps, '逆向逼近撤单阈值', 5, 100);
    const hedgeSlip1Bps = parseNum(draft.hedgeSlip1Bps, '一轮对冲保护滑点', 5, 300);
    const hedgeSlip2Bps = parseNum(draft.hedgeSlip2Bps, '二轮对冲保护滑点', 10, 500);
    if (hedgeSlip2Bps < hedgeSlip1Bps) {
      throw new Error('二轮对冲保护滑点不能小于一轮滑点');
    }
    const config: WickConfig = {
      scanIntervalSec: parseNum(draft.scanIntervalSec, '选币扫描间隔(秒)', 60, 1_800, true),
      excludeTopCaps: draft.excludeTopCaps,
      allowMultiplier: draft.allowMultiplier,
      minBinanceVol24hUsd: parseNum(draft.minBinanceVol24hUsd, 'Binance 最小 24h 成交额', 100_000, 1_000_000_000),
      maxPriceDivergencePct: parseNum(draft.maxPriceDivergencePct, '最大开盘偏离(%)', 0.2, 5.0),
      maxLiveBasisBps: parseNum(draft.maxLiveBasisBps, '实时基差暂停阈值(bps)', 5, 150),
      maxAbsFundingRatePct: parseNum(draft.maxAbsFundingRatePct, '最大资金费率绝对值(%)', 0.02, 2.0),
      fundingFreezeMin: parseNum(draft.fundingFreezeMin, '结算前停挂分钟数', 1, 60, true),
      shrinkTriggerBps,
      expandTriggerBps: parseNum(draft.expandTriggerBps, '正向扩张重挂阈值(bps)', 5, 200),
      minRestMs: parseNum(draft.minRestMs, '最小挂单驻留(ms)', 1_000, 120_000, true),
      maxRestRefreshPerMin: parseNum(draft.maxRestRefreshPerMin, '每分钟 REST 改撤上限', 20, 800, true),
      momentum1sBps: parseNum(draft.momentum1sBps, '1 秒动量保护(bps)', 5, 300),
      momentum5sBps: parseNum(draft.momentum5sBps, '5 秒动量保护(bps)', 15, 500),
      momentumCooldownSec: parseNum(draft.momentumCooldownSec, '动量冷却(秒)', 3, 180, true),
      btc1mCrashBps: parseNum(draft.btc1mCrashBps, 'BTC 1m 急波动阈值(bps)', 30, 500),
      btcCrashExtraBps: parseNum(draft.btcCrashExtraBps, 'BTC 急跌额外加宽(bps)', 10, 200),
      bookFreshnessMs: parseNum(draft.bookFreshnessMs, 'Binance 盘口有效期(ms)', 500, 5_000, true),
      symbolBookFreshnessMs: parseNum(draft.symbolBookFreshnessMs, '币种盘口超期兜底(ms)', 5_000, 300_000, true),
      hedgeSlip1Bps,
      hedgeSlip2Bps,
      hedgeMarketFallback: draft.hedgeMarketFallback,
      hedgeMaxSpreadBps: parseNum(draft.hedgeMaxSpreadBps, '对冲允许最大盘口点差(bps)', 20, 500),
      shadowHedgeDelayMs: parseNum(draft.shadowHedgeDelayMs, '模拟对冲网络延时(ms)', 0, 1_000, true),
      shadowHedgeSlipBps: parseNum(draft.shadowHedgeSlipBps, '模拟对冲额外滑点(bps)', 0, 100),
      unwindMode: draft.unwindMode,
      exitTargetBps: parseNum(draft.exitTargetBps, '回归平仓目标价差(bps)', -20, 100),
      exitCaptureRatio: parseNum(draft.exitCaptureRatio, '最小收口捕捉比例', 0.2, 1.0),
      maxHoldMinutes: parseNum(draft.maxHoldMinutes, '最长持仓时间(分钟)', 1, 120, true),
      makerUnwindTimeoutSec: parseNum(draft.makerUnwindTimeoutSec, 'Maker 平仓单批超时(秒)', 15, 600, true),
      preFundingCloseMin: parseNum(draft.preFundingCloseMin, '结算前强平退出(分钟)', 1, 30, true),
      maxTotalNotionalUsd: parseNum(draft.maxTotalNotionalUsd, '全局双所合计持仓上限(USD)', 200, 1_000_000),
      maxActiveSymbols: parseNum(draft.maxActiveSymbols, '全局同时持有最多币种', 1, 60, true),
      dailyLossLimitUsd: parseNum(draft.dailyLossLimitUsd, '单日亏损熔断阈值(USD)', 10, 50_000),
      maxConsecutiveLosses: parseNum(draft.maxConsecutiveLosses, '连亏冷静阈值(笔)', 1, 20, true),
      lossPauseMinutes: parseNum(draft.lossPauseMinutes, '连亏冷静时长(分钟)', 1, 240, true),
      maxNakedExposureUsd: parseNum(draft.maxNakedExposureUsd, '单边裸露告警阈值(USD)', 50, 20_000),
      maxNakedDurationSec: parseNum(draft.maxNakedDurationSec, '裸露超时转人工(秒)', 2, 60, true),
      allowlist: parseSymbolListText(draft.allowlistText, '白名单'),
      denylist: parseSymbolListText(draft.denylistText, '黑名单'),
      shadowRecordingEnabled: draft.shadowRecordingEnabled,
      shadowRecordingRetentionDays: parseNum(draft.shadowRecordingRetentionDays, '录制数据保留天数', 1, 30, true),
      venues: {
        gate: validateVenueDraft('gate', draft.venues.gate, shrinkTriggerBps),
        bitget: validateVenueDraft('bitget', draft.venues.bitget, shrinkTriggerBps),
      },
    };
    return { ok: true, config };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ---- Multi-venue page setup form (Gate + Bitget + Binance) ----------------------------------------

export interface CexWickSetupForm {
  gateEnabled: boolean;
  gateAccountName: string;
  gateApiKey: string;
  gateApiSecret: string;
  bitgetEnabled: boolean;
  bitgetSource: VenueSourceKind;
  bitgetAccountName: string;
  bitgetApiKey: string;
  bitgetApiSecret: string;
  bitgetPassphrase: string;
  binanceSource: 'oil' | 'dedicated';
  binanceAccountId: string;
  binanceAccountMode: 'standard' | 'portfolio-margin';
  binanceApiKey: string;
  binanceApiSecret: string;
  confirm: string;
}

const ACCOUNT_NAME_RE = /^[0-9A-Za-z_-]{1,32}$/;
const UID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const GATE_SECRET_RE = /^[\x21-\x7e]{1,256}$/;
const HEADER_SECRET_RE = /^[\x21-\x7e]{1,512}$/;

export function initialSetupForm(setup: CexWickSetupView | null | undefined): CexWickSetupForm {
  const hasExisting = Boolean(setup && (setup.gate.configured || setup.bitget.configured));
  const gateConfigured = hasExisting ? Boolean(setup?.gate.configured) : true;
  const bitgetConfigured = hasExisting ? Boolean(setup?.bitget.configured) : true;
  return {
    gateEnabled: gateConfigured,
    gateAccountName: setup?.gate.accountName ?? 'gate-wick',
    gateApiKey: '',
    gateApiSecret: '',
    bitgetEnabled: bitgetConfigured,
    bitgetSource: setup?.bitget.source ?? (setup?.platformBitgetAvailable ? 'platform' : 'dedicated'),
    bitgetAccountName: setup?.bitget.accountName ?? 'bitget-wick',
    bitgetApiKey: '',
    bitgetApiSecret: '',
    bitgetPassphrase: '',
    binanceSource: setup?.binanceSource ?? (setup?.oilBinanceAvailable ? 'oil' : 'dedicated'),
    binanceAccountId: '',
    binanceAccountMode: (setup?.binanceAccountMode === 'standard' || setup?.binanceAccountMode === 'portfolio-margin')
      ? setup.binanceAccountMode
      : 'portfolio-margin',
    binanceApiKey: '',
    binanceApiSecret: '',
    confirm: setup?.confirmToken ?? '',
  };
}

export interface CexWickSetupSubmitPayload {
  gate: { source: 'dedicated'; accountName: string; apiKey: string; apiSecret: string } | null;
  bitget:
    | { source: 'platform'; accountName: string }
    | { source: 'dedicated'; accountName: string; apiKey: string; apiSecret: string; passphrase: string }
    | null;
  binanceSource: 'oil' | 'dedicated';
  binanceAccountId?: string;
  binanceAccountMode?: 'standard' | 'portfolio-margin';
  binanceApiKey?: string;
  binanceApiSecret?: string;
  confirm?: string;
}

export function validateSetupForm(
  form: CexWickSetupForm,
  setup: Pick<CexWickSetupView, 'gate' | 'bitget' | 'platformBitgetAvailable' | 'oilBinanceAvailable' | 'confirmToken'>,
): { ok: true; payload: CexWickSetupSubmitPayload } | { ok: false; error: string } {
  if (!form.gateEnabled && !form.bitgetEnabled) {
    return { ok: false, error: '请至少启用并配置 Gate 或 Bitget 其中一个接针账户' };
  }

  let gatePayload: CexWickSetupSubmitPayload['gate'] = null;
  if (form.gateEnabled) {
    const accountName = form.gateAccountName.trim() || 'gate-wick';
    const apiKey = form.gateApiKey.trim();
    const apiSecret = form.gateApiSecret.trim();
    if (!ACCOUNT_NAME_RE.test(accountName)) {
      return { ok: false, error: 'Gate 账户展示名须为 1–32 位字母、数字、_ 或 -' };
    }
    if (!GATE_SECRET_RE.test(apiKey) || !GATE_SECRET_RE.test(apiSecret)) {
      return { ok: false, error: '请填写有效的 Gate API Key 与 Secret（不含空格的 ASCII 字符）' };
    }
    gatePayload = { source: 'dedicated', accountName, apiKey, apiSecret };
  }

  let bitgetPayload: CexWickSetupSubmitPayload['bitget'] = null;
  if (form.bitgetEnabled) {
    const accountName = form.bitgetAccountName.trim() || 'bitget-wick';
    if (!ACCOUNT_NAME_RE.test(accountName)) {
      return { ok: false, error: 'Bitget 账户展示名须为 1–32 位字母、数字、_ 或 -' };
    }
    if (form.bitgetSource === 'platform') {
      if (!setup.platformBitgetAvailable) {
        return { ok: false, error: '平台尚未配置可复用的 Bitget 执行账户，请先配置或改选「独立 Bitget 密钥」' };
      }
      bitgetPayload = { source: 'platform', accountName };
    } else {
      const apiKey = form.bitgetApiKey.trim();
      const apiSecret = form.bitgetApiSecret.trim();
      const passphrase = form.bitgetPassphrase.trim();
      if (!HEADER_SECRET_RE.test(apiKey) || !HEADER_SECRET_RE.test(apiSecret) || !HEADER_SECRET_RE.test(passphrase)) {
        return { ok: false, error: '请填写完整的 Bitget API Key、Secret 与 Passphrase（不含空格）' };
      }
      bitgetPayload = { source: 'dedicated', accountName, apiKey, apiSecret, passphrase };
    }
  }

  if (form.binanceSource === 'oil' && !setup.oilBinanceAvailable) {
    return { ok: false, error: '当前服务未启用包含 Binance 的执行账户（oil），请改选「独立 Binance 账户」' };
  }

  let extraBn: Partial<CexWickSetupSubmitPayload> = {};
  if (form.binanceSource === 'dedicated') {
    const binanceAccountId = form.binanceAccountId.trim();
    const binanceApiKey = form.binanceApiKey.trim();
    const binanceApiSecret = form.binanceApiSecret.trim();
    if (!UID_RE.test(binanceAccountId)) {
      return { ok: false, error: '独立 Binance 账户 UID 格式无效（1–64 位字母、数字、_ 或 -）' };
    }
    if (!HEADER_SECRET_RE.test(binanceApiKey) || !HEADER_SECRET_RE.test(binanceApiSecret)) {
      return { ok: false, error: '请填写有效的独立 Binance API Key 与 Secret（不含空格）' };
    }
    extraBn = {
      binanceAccountId,
      binanceAccountMode: form.binanceAccountMode,
      binanceApiKey,
      binanceApiSecret,
    };
  }

  const hasExisting = setup.gate.configured || setup.bitget.configured;
  const confirm = (form.confirm || setup.confirmToken || '').trim();
  if (hasExisting && !confirm) {
    return { ok: false, error: '更换账户前缺少确认标识，请刷新页面后重试' };
  }

  return {
    ok: true,
    payload: {
      gate: gatePayload,
      bitget: bitgetPayload,
      binanceSource: form.binanceSource,
      ...extraBn,
      ...(hasExisting ? { confirm } : {}),
    },
  };
}
