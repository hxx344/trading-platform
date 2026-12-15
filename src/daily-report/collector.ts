// Read-only platform-wide data collector for daily AI reports (docs/daily-report.md).
// Strictly reads in-memory views, local SQLite snapshots, and local IPC (noFetch: true) with bounded timeouts
// (3s per source, 8s overall), whitelist field projection, createRedactor() masking, and pre-send secret leak guard.
import { randomBytes } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { createRedactor } from '../read-redact.ts';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import {
  chinaDateOf,
  type DailyNetWorthFact,
  type DailyNetWorthSourceFact,
  type DailyNetWorthTrendPoint,
  type DailyReportFacts,
  type DailyReportSourceStatus,
} from './schema.ts';

const SOURCE_TIMEOUT_MS = 3_000;
const POSITIONS_TIMEOUT_MS = 5_500;
const DEX_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 8_000;
const DAY_MS = 86_400_000;

/** Fault keywords that must never be suppressed from problemLogs even if a line starts with a lifecycle banner. */
const PROBLEM_LOG_FAULT_GUARD = /异常|崩溃|失败|出错|错误|超时|熔断|断开|断连|阻止|超限|租约|未恢复|未知|降级|缺失|过期|回滚|无效|警告|告警已/;
const GRACEFUL_STOP_RE = /^(?:告警：)?【服务停止】收到停止信号，正常退出/;
const SERVICE_START_RE = /^(?:告警：)?【服务启动】/;
const POST_START_RESUME_RE = /^(?:告警：)?【(?:期权已启动|Apyx 脱锚执行已启动|CEX 接针已启动|CEX 接针已自动恢复|Aster 接针已启动|Aster 接针已自动恢复|ETH MEV 开始实盘|MEV 套利开始实盘)】/;
const POST_START_SUBSERVICE_RESTART_RE = /^(?:告警：)?【(?:DEX 价差服务已重启|行情服务已重启)】/;
const POST_START_QUOTE_STALE_RE = /^(?:原油|金油比|海力士)告警：(?:实时报价已过期|尚未取得实时报价)/;
const GRACEFUL_RESTART_PAIR_WINDOW_MS = 10 * 60_000;
const POST_START_SUBSERVICE_WINDOW_MS = 120_000;
const POST_START_QUOTE_GRACE_MS = 30_000;

export interface DailyReportCollectors {
  asset?: {
    state: () => Promise<unknown>;
    ledger: () => Promise<unknown>;
    dailyChanges: () => Promise<unknown>;
    positions?: (signal: AbortSignal) => Promise<unknown>;
  };
  system?: {
    host?: () => Promise<unknown>;
    status?: () => unknown;
    problemLogs?: () => unknown;
    dependencyHistory?: () => unknown;
  };
  dualLeg?: () => unknown;
  options?: () => unknown;
  cexWick?: () => unknown;
  dex?: (signal: AbortSignal) => Promise<unknown>;
  mev?: () => unknown;
  apyx?: () => unknown;
  fundingbook?: () => unknown;
  market?: (signal: AbortSignal) => Promise<unknown>;
  news?: () => Promise<unknown> | unknown;
}

export interface DailyReportCollectedPayload {
  system: Record<string, unknown> | null;
  assetPositions: Record<string, unknown> | null;
  strategies: Record<string, Record<string, unknown>>;
  marketOpportunities: Record<string, unknown> | null;
  problemLogs: { timeIso: string; count: number; text: string }[];
  newsItems: { timeIso: string; source: string; text: string }[];
}

export interface CollectedDailyContext {
  facts: DailyReportFacts;
  payload: DailyReportCollectedPayload;
}

type Json = Record<string, unknown>;
const isObj = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const num = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
/** Parses either a finite number or a numeric decimal string (e.g. Position.notional / unrealizedPnl). */
const parseNum = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
const round = (value: number | null, digits = 2): number | null => value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
const cleanLine = (text: string, maxLen = 200): string => {
  const cleaned = redactClientAddresses(redactDiagnostic(text))
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F`<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
};

const SECRET_LEAK_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: 'feishu_webhook', re: /https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[0-9A-Za-z_-]{6,}/gi },
  { name: 'read_token', re: /\btpr_[A-Za-z0-9_-]{16,}\b/g },
  { name: 'pem_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'hex_private_key', re: /\b0x[0-9a-fA-F]{64}\b/g },
];

/** Throws if any raw secret pattern somehow survives projection and redaction. */
export function assertNoSecretLeak(text: string): string {
  for (const { name, re } of SECRET_LEAK_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) {
      throw new Error(`日报脱敏校验拦截到敏感凭据片段（${name}）`);
    }
  }
  return text;
}

async function runBounded<T>(
  fn: (signal: AbortSignal) => Promise<T> | T,
  parentSignal: AbortSignal,
  timeoutMs = SOURCE_TIMEOUT_MS,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  if (parentSignal.aborted) return { ok: false, error: '采集已中止' };
  const signal = anySignal([parentSignal], timeoutMs);
  let onAbort: (() => void) | null = null;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => fn(signal)),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error(parentSignal.aborted ? '采集已中止' : `读取超过 ${Math.round(timeoutMs / 1000)} 秒超时`));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    return { ok: true, value };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: cleanLine(msg || '读取失败', 140) };
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function emptyNetWorth(todayDate: string, status: DailyNetWorthFact['status'], error: string | null = null): DailyNetWorthFact {
  return {
    status,
    error,
    todayDate,
    snapshotDate: null,
    previousDate: null,
    gapDays: null,
    noSnapshot: true,
    staleSnapshot: false,
    partial: false,
    heldUsd: null,
    withdrawnUsd: null,
    adjustedUsd: null,
    liveHeldUsd: null,
    liveWithdrawnUsd: null,
    liveAdjustedUsd: null,
    previousAdjustedUsd: null,
    dailyChangeUsd: null,
    dailyChangePct: null,
    heldChangeUsd: null,
    withdrawnChangeUsd: null,
    knownCashFlowUsd: null,
    knownPositionChangeUsd: null,
    unexplainedUsd: null,
    topSources: [],
    recentTrend: [],
  };
}

function buildNetWorthFact(
  todayDate: string,
  stateRaw: unknown,
  ledgerRaw: unknown,
  changesRaw: unknown,
): DailyNetWorthFact {
  const state = isObj(stateRaw) ? stateRaw : null;
  const ledger = isObj(ledgerRaw) ? ledgerRaw : null;
  const changes = isObj(changesRaw) ? changesRaw : null;

  if (!state || state.imported !== true || !ledger || ledger.imported !== true) {
    return emptyNetWorth(todayDate, 'not_imported', null);
  }

  const snapshots = isObj(state.snapshots) ? state.snapshots : null;
  const snapshotLast = typeof snapshots?.last === 'string' && snapshots.last ? snapshots.last : null;
  const summary = isObj(ledger.summary) ? ledger.summary : null;
  const measures = isObj(summary?.measures) ? summary.measures : null;
  const valuation = isObj(summary?.valuation) ? summary.valuation : null;

  const liveHeldUsd = round(num(measures?.held), 2);
  const liveWithdrawnUsd = round(num(measures?.withdrawn), 2);
  const liveAdjustedUsd = round(num(measures?.adjusted), 2);

  const days = Array.isArray(changes?.days) ? changes.days.filter(isObj) : [];
  const latest = days[0] ?? null;

  const latestDate = typeof latest?.date === 'string' ? latest.date : snapshotLast;
  const noSnapshot = latestDate === null;
  const previousDate = typeof latest?.previousDate === 'string' ? latest.previousDate : null;
  const gapDays = num(latest?.gapDays);
  const previousAdjustedUsd = round(num(latest?.previousAdjusted), 2);
  const latestAdjusted = round(num(latest?.adjusted), 2);
  const dailyChangeUsd = round(num(latest?.change), 2);
  const dailyChangePct = dailyChangeUsd !== null && previousAdjustedUsd !== null && previousAdjustedUsd > 0
    ? round((dailyChangeUsd / previousAdjustedUsd) * 100, 2)
    : null;
  const heldChangeUsd = round(num(latest?.heldChange), 2);
  const withdrawnChangeUsd = round(num(latest?.withdrawnChange), 2);

  const attribution = isObj(latest?.attribution) ? latest.attribution : null;
  const cashFlows = isObj(attribution?.cashFlows) ? attribution.cashFlows : null;
  const knownCashFlowUsd = round(num(cashFlows?.knownNetUsd), 2);
  const cashFlowPending = num(cashFlows?.pending) ?? 0;
  const cashFlowMissingRate = num(cashFlows?.missingRate) ?? 0;
  const cashFlowRows = Array.isArray(cashFlows?.rows) ? cashFlows.rows : null;
  const cashFlowStatus: DailyNetWorthFact['cashFlowStatus'] = knownCashFlowUsd !== null
    ? 'known'
    : !cashFlows
      ? 'missing'
      : (cashFlowPending > 0 || cashFlowMissingRate > 0)
        ? 'incomplete'
        : ((cashFlowRows !== null && cashFlowRows.length === 0) || (num(cashFlows.pending) === 0 && num(cashFlows.missingRate) === 0))
          ? 'none'
          : 'missing';
  const knownPositionChangeUsd = round(num(attribution?.knownPositionChange), 2);
  const unexplainedUsd = round(num(attribution?.unexplained), 2);

  const topSources: DailyNetWorthSourceFact[] = [];
  if (Array.isArray(latest?.sources)) {
    for (const rawSource of latest.sources.slice(0, 6)) {
      if (!isObj(rawSource)) continue;
      const changeUsd = round(num(rawSource.change), 2);
      if (changeUsd === null) continue;
      topSources.push({
        project: typeof rawSource.project === 'string' ? cleanLine(rawSource.project, 40) : '未命名项目',
        kind: typeof rawSource.kind === 'string' ? cleanLine(rawSource.kind, 32) : '',
        changeUsd,
        currentUsd: round(num(rawSource.current), 2),
      });
    }
  }

  const recentTrend: DailyNetWorthTrendPoint[] = [];
  for (const day of days.slice(0, 7)) {
    const date = typeof day.date === 'string' ? day.date : null;
    const adj = round(num(day.adjusted), 2);
    const chg = round(num(day.change), 2);
    if (!date || adj === null || chg === null) continue;
    recentTrend.push({ date, adjustedUsd: adj, changeUsd: chg, partial: day.partial === true });
  }

  // Keep adjustedUsd strictly aligned with dailyChangeUsd's snapshot basis (D1).
  // When live ledger differs from the latest snapshot (or today has no snapshot yet), expose live* separately.
  const hasSnapshotChange = latest !== null && latestAdjusted !== null;
  const adjustedUsd = hasSnapshotChange ? latestAdjusted : liveAdjustedUsd;
  const matchesLive = adjustedUsd !== null && liveAdjustedUsd !== null && Math.abs(adjustedUsd - liveAdjustedUsd) < 0.01;
  const heldUsd = (!hasSnapshotChange || matchesLive) ? liveHeldUsd : null;
  const withdrawnUsd = (!hasSnapshotChange || matchesLive) ? liveWithdrawnUsd : null;
  const partial = valuation?.partial === true || latest?.partial === true;
  const staleSnapshot = latestDate !== null && latestDate !== todayDate;

  return {
    status: 'ok',
    error: null,
    todayDate,
    snapshotDate: latestDate,
    previousDate,
    gapDays,
    noSnapshot,
    staleSnapshot,
    partial,
    heldUsd,
    withdrawnUsd,
    adjustedUsd,
    liveHeldUsd,
    liveWithdrawnUsd,
    liveAdjustedUsd,
    previousAdjustedUsd,
    dailyChangeUsd,
    dailyChangePct,
    heldChangeUsd,
    withdrawnChangeUsd,
    knownCashFlowUsd,
    cashFlowStatus,
    ...(cashFlowPending > 0 ? { cashFlowPending } : {}),
    ...(cashFlowMissingRate > 0 ? { cashFlowMissingRate } : {}),
    knownPositionChangeUsd,
    unexplainedUsd,
    topSources,
    recentTrend,
  };
}

const OPTION_SYMBOL_RE = /-(?:\d{6}|\d{1,2}[A-Z]{3}\d{2})-\d+(?:\.\d+)?-[CP](?:-[A-Z]+)?$/i;
const LINEAR_QUOTE_SUFFIX_RE = /(?:[-_/]?(?:USDT|USDC|USD1|FDUSD|BUSD|USD|PERP))+$/i;
const NON_LINEAR_SCOPE_RE = /(?:option|inverse|(?:^|[-_])cm$)/i;

function isOptionPosition(pos: Json, scopeId: string): boolean {
  if (/option/i.test(scopeId)) return true;
  const unit = typeof pos.quantityUnit === 'string' ? pos.quantityUnit.trim().toLowerCase() : '';
  if (unit === 'contracts' || unit === 'contract') return true;
  const sym = typeof pos.symbol === 'string' ? pos.symbol.trim() : '';
  return OPTION_SYMBOL_RE.test(sym);
}

/** Only coin-denominated 1x linear contracts qualify for cross-venue quantity netting (excludes options, COIN-M contracts, inverse USD-face-value contracts, and non-1x multipliers). */
function isLinearCoinPosition(pos: Json, scopeId: string): boolean {
  if (isOptionPosition(pos, scopeId)) return false;
  if (NON_LINEAR_SCOPE_RE.test(scopeId)) return false;
  const unit = typeof pos.quantityUnit === 'string' ? pos.quantityUnit.trim() : '';
  if (unit && (/^张/.test(unit) || /contracts?/i.test(unit) || /^(?:usdt|usdc|usd|usd1)$/i.test(unit))) return false;
  const contractSize = parseNum(pos.contractSize);
  if (contractSize !== null && Math.abs(contractSize - 1) > 1e-9) return false;
  return true;
}

function normalizeLinearAsset(pos: Json): string | null {
  const unit = typeof pos.quantityUnit === 'string' ? pos.quantityUnit.trim() : '';
  if (unit && /^[A-Za-z0-9._-]{1,24}$/.test(unit) && !/^(?:contracts?|usdt|usdc|usd|usd1)$/i.test(unit)) {
    return unit.toUpperCase();
  }
  const sym = typeof pos.symbol === 'string' ? pos.symbol.trim() : '';
  if (!sym) return null;
  const base = sym.replace(LINEAR_QUOTE_SUFFIX_RE, '').replace(/[^A-Za-z0-9._-]/g, '').toUpperCase();
  return base || sym.toUpperCase();
}

function summarizeAssetPositions(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw) || !Array.isArray(raw.exchanges)) return null;
  const exchanges: Record<string, unknown>[] = [];
  let totalPositions = 0;
  let staleOrErrorScopes = 0;
  let loadingScopes = 0;
  let unsupportedScopes = 0;

  interface LinearLeg {
    exchange: string;
    scopeId: string;
    symbol: string;
    side: 'long' | 'short';
    qty: number;
    notional: number | null;
    unrealizedPnl: number | null;
  }
  const linearByAsset = new Map<string, LinearLeg[]>();
  const exchangeEntries: {
    exchange: string;
    scopes: {
      scope: string;
      scopeId: string;
      status: string;
      error?: string;
      positions: Json[];
    }[];
  }[] = [];

  for (const ex of raw.exchanges) {
    if (!isObj(ex) || !Array.isArray(ex.accounts)) continue;
    const exName = String(ex.name ?? ex.id ?? '?');
    const scopesOut: (typeof exchangeEntries)[number]['scopes'] = [];
    for (const acct of ex.accounts) {
      if (!isObj(acct) || acct.configured !== true || !Array.isArray(acct.scopes)) continue;
      for (const scope of acct.scopes) {
        if (!isObj(scope)) continue;
        const status = typeof scope.status === 'string' ? scope.status : 'unknown';
        if (status === 'unsupported') {
          unsupportedScopes += 1;
          continue;
        }
        if (status === 'unconfigured') continue;
        if (status === 'loading') loadingScopes += 1;
        else if (status !== 'live') staleOrErrorScopes += 1;
        const scopeId = String(scope.id ?? '');
        const positions = Array.isArray(scope.positions) ? scope.positions.filter(isObj) : [];
        totalPositions += positions.length;

        for (const pos of positions) {
          if (!isLinearCoinPosition(pos, scopeId)) continue;
          const side = pos.side === 'long' || pos.side === 'short' ? pos.side : null;
          const qty = parseNum(pos.quantity);
          const asset = normalizeLinearAsset(pos);
          if (!side || qty === null || !(Math.abs(qty) > 0) || !asset) continue;
          const list = linearByAsset.get(asset) ?? [];
          list.push({
            exchange: exName,
            scopeId,
            symbol: String(pos.symbol ?? pos.instrumentId ?? asset),
            side,
            qty: Math.abs(qty),
            notional: parseNum(pos.notional ?? pos.notionalUsd),
            unrealizedPnl: parseNum(pos.unrealizedPnl ?? pos.unrealizedPnlUsd),
          });
          linearByAsset.set(asset, list);
        }

        if (positions.length > 0 || status !== 'live') {
          scopesOut.push({
            scope: typeof scope.label === 'string' ? scope.label : scopeId,
            scopeId,
            status,
            ...(scope.error ? { error: cleanLine(String(scope.error), 100) } : {}),
            positions,
          });
        }
      }
    }
    if (scopesOut.length > 0) {
      exchangeEntries.push({ exchange: exName, scopes: scopesOut });
    }
  }

  // Identify fully hedged cross-venue / dual-leg linear positions across all active scopes before any top-N truncation.
  const hedgedAssets = new Set<string>();
  const crossVenueHedged: Record<string, unknown>[] = [];
  for (const [asset, legs] of linearByAsset) {
    let longQty = 0;
    let shortQty = 0;
    let longNotional = 0;
    let shortNotional = 0;
    let allHaveNotional = true;
    let netPnl = 0;
    let pnlCount = 0;
    for (const leg of legs) {
      if (leg.notional === null || !(Math.abs(leg.notional) > 0)) allHaveNotional = false;
      if (leg.side === 'long') {
        longQty += leg.qty;
        longNotional += Math.abs(leg.notional ?? 0);
      } else {
        shortQty += leg.qty;
        shortNotional += Math.abs(leg.notional ?? 0);
      }
      if (leg.unrealizedPnl !== null) {
        netPnl += leg.unrealizedPnl;
        pnlCount += 1;
      }
    }
    const maxSide = Math.max(longQty, shortQty);
    if (!(longQty > 0 && shortQty > 0 && maxSide > 0)) continue;
    const netQty = longQty - shortQty;
    const maxNotional = Math.max(longNotional, shortNotional);
    // Require valid positive notional on every leg so missing notionals never bypass multiplier/unit safety checks.
    const notionalAligned = allHaveNotional && longNotional > 0 && shortNotional > 0 && maxNotional > 0
      && Math.abs(longNotional - shortNotional) <= maxNotional * 0.15;
    if (Math.abs(netQty) <= maxSide * 0.02 && notionalAligned) {
      hedgedAssets.add(asset);
      const fmtPnl = (v: number | null) => v === null ? '?' : `${v > 0 ? '+' : ''}${round(v, 2)}`;
      crossVenueHedged.push({
        asset,
        netQty: round(netQty, 6),
        notionalUsd: round(maxNotional, 2),
        netPnlUsd: pnlCount > 0 ? round(netPnl, 2) : null,
        legs: legs.map(leg => `${leg.exchange} ${leg.side} ${round(leg.qty, 6)} (${fmtPnl(leg.unrealizedPnl)})`).join(' / '),
      });
    }
  }
  crossVenueHedged.sort((a, b) => Math.abs(Number(b.notionalUsd ?? 0)) - Math.abs(Number(a.notionalUsd ?? 0)));

  const positionSortWeight = (pos: Json, scopeId: string): number => {
    const notional = Math.abs(parseNum(pos.notional ?? pos.notionalUsd) ?? 0);
    const pnl = Math.abs(parseNum(pos.unrealizedPnl ?? pos.unrealizedPnlUsd) ?? 0);
    const linear = isLinearCoinPosition(pos, scopeId);
    const asset = linear ? normalizeLinearAsset(pos) : null;
    const unhedgedBonus = !asset || !hedgedAssets.has(asset) ? 1_000_000_000 : 0;
    return unhedgedBonus + Math.max(notional, pnl * 5);
  };

  const buildExchanges = (topLimit: number, dropHedgedLegs: boolean): Record<string, unknown>[] =>
    exchangeEntries.map(exEntry => ({
      exchange: exEntry.exchange,
      scopes: exEntry.scopes.map(scope => {
        const sorted = [...scope.positions].sort((a, b) => positionSortWeight(b, scope.scopeId) - positionSortWeight(a, scope.scopeId));
        const filtered = dropHedgedLegs
          ? sorted.filter(pos => {
              const asset = isLinearCoinPosition(pos, scope.scopeId) ? normalizeLinearAsset(pos) : null;
              return !(asset && hedgedAssets.has(asset));
            })
          : sorted;
        return {
          scope: scope.scope,
          status: scope.status,
          ...(scope.error ? { error: scope.error } : {}),
          positionCount: scope.positions.length,
          ...(dropHedgedLegs && filtered.length < scope.positions.length ? { hedgedLegsOmitted: scope.positions.length - filtered.length } : {}),
          topPositions: filtered.slice(0, topLimit).map(pos => {
            const asset = isLinearCoinPosition(pos, scope.scopeId) ? normalizeLinearAsset(pos) : null;
            const qty = parseNum(pos.quantity);
            return {
              symbol: pos.symbol ?? pos.instrumentId ?? '?',
              side: pos.side ?? '?',
              ...(qty !== null ? { quantity: round(qty, 6) } : {}),
              ...(typeof pos.quantityUnit === 'string' && pos.quantityUnit ? { quantityUnit: pos.quantityUnit } : {}),
              notional: round(parseNum(pos.notional ?? pos.notionalUsd), 2),
              ...(typeof pos.notionalCurrency === 'string' && pos.notionalCurrency ? { notionalCurrency: pos.notionalCurrency } : {}),
              unrealizedPnl: round(parseNum(pos.unrealizedPnl ?? pos.unrealizedPnlUsd), 2),
              ...(typeof pos.pnlCurrency === 'string' && pos.pnlCurrency ? { pnlCurrency: pos.pnlCurrency } : {}),
              ...(asset && hedgedAssets.has(asset) ? { hedgedCrossVenue: true } : {}),
            };
          }),
        };
      }),
    }));

  // Fit within 7,500 bytes by progressively trimming redundant hedged single-leg rows before ever letting boundJson drop `exchanges`.
  const maxBytes = 7_500;
  const attempts: readonly [number, boolean, number][] = [
    [8, false, 16],
    [8, true, 16],
    [5, true, 12],
    [3, true, 8],
    [2, true, 4],
    [1, true, 0],
    [0, true, 0],
  ];
  for (const [topLimit, dropHedgedLegs, hedgedLimit] of attempts) {
    const candidate: Record<string, unknown> = {
      totalPositions,
      staleOrErrorScopes,
      ...(loadingScopes > 0 ? { loadingScopes } : {}),
      ...(unsupportedScopes > 0 ? { unsupportedScopes } : {}),
      exchanges: buildExchanges(topLimit, dropHedgedLegs),
      ...(crossVenueHedged.length > 0 ? { crossVenueHedged: crossVenueHedged.slice(0, hedgedLimit) } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      return candidate;
    }
  }
  return boundJson({
    totalPositions,
    staleOrErrorScopes,
    ...(loadingScopes > 0 ? { loadingScopes } : {}),
    ...(unsupportedScopes > 0 ? { unsupportedScopes } : {}),
    exchanges: buildExchanges(3, true),
    ...(crossVenueHedged.length > 0 ? { crossVenueHedged: crossVenueHedged.slice(0, 6) } : {}),
  }, maxBytes);
}

type LifecycleKind = 'stop' | 'start' | 'resume' | 'post_start_restart' | 'post_start_quote' | null;

function classifyLifecycleLog(cleaned: string): LifecycleKind {
  // Post-start transient quote-stale & sub-service upgrade restart notices are only suppressed
  // when matched inside a tight window after a paired graceful stop -> start.
  if (POST_START_SUBSERVICE_RESTART_RE.test(cleaned)) return 'post_start_restart';
  if (POST_START_QUOTE_STALE_RE.test(cleaned)) return 'post_start_quote';
  if (PROBLEM_LOG_FAULT_GUARD.test(cleaned)) return null;
  if (GRACEFUL_STOP_RE.test(cleaned)) return 'stop';
  if (SERVICE_START_RE.test(cleaned)) return 'start';
  if (POST_START_RESUME_RE.test(cleaned)) return 'resume';
  return null;
}

function summarizeProblemLogs(raw: unknown, now: number): { total24h: number; suppressedLifecycleCount: number; clusters: { timeIso: string; count: number; text: string }[] } {
  const items = isObj(raw) && Array.isArray(raw.items) ? raw.items : Array.isArray(raw) ? raw : [];
  const cutoff = now - DAY_MS;
  const pairCutoff = cutoff - GRACEFUL_RESTART_PAIR_WINDOW_MS;
  const parsed: { idx: number; at: number | null; cleaned: string; inWindow: boolean; kind: LifecycleKind }[] = [];
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    if (!isObj(entry)) continue;
    const at = num(entry.at ?? entry.time);
    if (at !== null && at < pairCutoff) continue;
    const textRaw = typeof entry.text === 'string' ? entry.text : typeof entry.line === 'string' ? entry.line : '';
    const cleaned = cleanLine(textRaw, 180);
    if (!cleaned) continue;
    const inWindow = at === null || at >= cutoff;
    const kind = classifyLifecycleLog(cleaned);
    // Keep pre-cutoff graceful stops/starts only as pairing context across the 24h boundary
    // so a completed pre-cutoff stop+start consumes its stop and never swallows a post-cutoff crash start.
    if (!inWindow && kind !== 'stop' && kind !== 'start') continue;
    parsed.push({ idx: i, at, cleaned, inWindow, kind });
  }

  // Pair graceful stops -> starts -> post-start auto-resumes & tight post-start upgrade side-effects chronologically.
  // Unpaired 【服务启动】 entries (e.g. OOM / SIGKILL crash loops) and standalone DEX/market restarts or stale quotes are strictly retained.
  const kindOrder = (k: LifecycleKind): number => (
    k === 'stop' ? 0
      : k === 'start' ? 1
        : k === 'resume' ? 2
          : k === 'post_start_quote' ? 3
            : k === 'post_start_restart' ? 4
              : 5
  );
  const chronological = parsed
    .filter(p => p.at !== null && p.kind !== null)
    .sort((a, b) => (a.at! - b.at!) || (kindOrder(a.kind) - kindOrder(b.kind)) || (a.idx - b.idx));
  const suppressedIdx = new Set<number>();
  const availableStopTimes: number[] = [];
  const pairedStartTimes: number[] = [];
  const hasRecentPairedStart = (ts: number, windowMs: number): boolean => {
    for (let i = pairedStartTimes.length - 1; i >= 0; i--) {
      const delta = ts - pairedStartTimes[i]!;
      if (delta < 0) continue;
      if (delta <= windowMs) return true;
      break;
    }
    return false;
  };
  for (const item of chronological) {
    const ts = item.at!;
    if (item.kind === 'stop') {
      availableStopTimes.push(ts);
      if (item.inWindow) suppressedIdx.add(item.idx);
    } else if (item.kind === 'start') {
      while (availableStopTimes.length > 0 && ts - availableStopTimes[0]! > GRACEFUL_RESTART_PAIR_WINDOW_MS) {
        availableStopTimes.shift();
      }
      if (availableStopTimes.length > 0) {
        availableStopTimes.shift();
        pairedStartTimes.push(ts);
        if (item.inWindow) suppressedIdx.add(item.idx);
      }
    } else if (item.kind === 'resume') {
      if (item.inWindow && hasRecentPairedStart(ts, GRACEFUL_RESTART_PAIR_WINDOW_MS)) {
        suppressedIdx.add(item.idx);
      }
    } else if (item.kind === 'post_start_quote') {
      if (item.inWindow && hasRecentPairedStart(ts, POST_START_QUOTE_GRACE_MS)) {
        suppressedIdx.add(item.idx);
      }
    } else if (item.kind === 'post_start_restart') {
      if (item.inWindow && hasRecentPairedStart(ts, POST_START_SUBSERVICE_WINDOW_MS)) {
        suppressedIdx.add(item.idx);
      }
    }
  }

  const buckets = new Map<string, { time: number; count: number; text: string }>();
  let total24h = 0;
  let suppressedLifecycleCount = 0;
  for (const item of parsed) {
    if (!item.inWindow) continue;
    if (suppressedIdx.has(item.idx)) {
      suppressedLifecycleCount += 1;
      continue;
    }
    total24h += 1;
    const key = item.cleaned.replace(/\d+(?:\.\d+)?/g, '#').slice(0, 90);
    const prev = buckets.get(key);
    const ts = item.at ?? now;
    if (prev) {
      prev.count += 1;
      if (ts > prev.time) { prev.time = ts; prev.text = item.cleaned; }
    } else {
      buckets.set(key, { time: ts, count: 1, text: item.cleaned });
    }
  }
  const clusters = [...buckets.values()]
    .sort((a, b) => b.count - a.count || b.time - a.time)
    .slice(0, 15)
    .map(item => ({
      timeIso: new Date(item.time + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '),
      count: item.count,
      text: item.text,
    }));
  return { total24h, suppressedLifecycleCount, clusters };
}

function summarizeNews(raw: unknown, now: number): { timeIso: string; source: string; text: string }[] {
  const items = isObj(raw) && Array.isArray(raw.items) ? raw.items : [];
  const cutoff = now - DAY_MS;
  const out: { timeIso: string; source: string; text: string }[] = [];
  for (const item of items) {
    if (!isObj(item)) continue;
    const at = num(item.time);
    if (at === null || at < cutoff || at > now + 5 * 60_000) continue;
    const text = cleanLine(String(item.zh || item.en || ''), 160);
    if (!text) continue;
    const source = cleanLine(String(item.source || 'EQN'), 24) || 'EQN';
    out.push({
      timeIso: new Date(at + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '),
      source,
      text,
    });
    if (out.length >= 18) break;
  }
  return out;
}

function summarizeDependencyHistory(depHistRaw: unknown): Record<string, unknown> | null {
  if (!isObj(depHistRaw)) return null;
  if (depHistRaw.available === false) {
    return { available: false, error: typeof depHistRaw.error === 'string' ? cleanLine(depHistRaw.error, 120) : '不可用' };
  }
  if (!Array.isArray(depHistRaw.items)) return null;
  const items = depHistRaw.items.filter(isObj);
  const isOpen = (item: Json) => (
    typeof item.state === 'string'
      ? item.state === 'open'
      : (item.recoveredAt === null || item.recoveredAt === undefined)
  );
  const isRecovered = (item: Json) => (
    typeof item.state === 'string'
      ? (item.state === 'recovered' || item.state === 'recovered-pending')
      : (item.recoveredAt !== null && item.recoveredAt !== undefined)
  );
  const ongoing = items.filter(isOpen).length;
  const alertedItems = items.filter(item => item.alerted === true);
  const transientRecovered = items.filter(item => isRecovered(item) && item.alerted === false).length;
  const highlighted = items.filter(item => isOpen(item) || item.alerted === true || (!isRecovered(item) && item.state !== 'unwatched'));
  return {
    events24h: items.length,
    ...(depHistRaw.next != null || items.length !== depHistRaw.items.length ? { incomplete: true } : {}),
    ongoing,
    alerted24h: alertedItems.length,
    ...(transientRecovered > 0 ? { transientRecovered24h: transientRecovered } : {}),
    recentTitles: (highlighted.length > 0 ? highlighted : items.filter(item => !(isRecovered(item) && item.alerted === false)))
      .slice(0, 5)
      .map(item => cleanLine(String(item.title ?? item.subject ?? item.key ?? '依赖异常'), 80)),
  };
}

function compactSystemView(hostRaw: unknown, statusRaw: unknown, depHistRaw: unknown): {
  summary: Record<string, unknown>;
  openIncidents: number;
  degraded: boolean;
  note: string | null;
} {
  const host = isObj(hostRaw) ? hostRaw : null;
  const status = isObj(statusRaw) ? statusRaw : null;
  const deps = isObj(status?.dependencies) ? status.dependencies : null;
  const incidents = Array.isArray(deps?.incidents) ? deps.incidents : [];
  const openIncidents = incidents.length;
  const health = isObj(status?.health) ? status.health : null;
  const loops = Array.isArray(health?.loops) ? health.loops.filter(isObj) : [];
  const failingLoops = loops
    .filter(loop => (num(loop.failures) ?? 0) > 0)
    .map(loop => ({ name: loop.name, failures: loop.failures, lastOkAt: loop.lastOkAt }));
  // Initial zero counters and a probe still connecting do not prove recovery.
  const loopsOk = Array.isArray(health?.loops) && health.loops.length > 0
    && health.loops.every(loop => isObj(loop) && num(loop.failures) === 0 && num(loop.lastOkAt) !== null);
  const connections = Array.isArray(host?.connections) ? host.connections.filter(isObj) : [];
  const badConnections = connections
    .filter(conn => conn.state === 'down' || conn.state === 'warn')
    .map(conn => ({ id: conn.id, state: conn.state, detail: conn.detail ? cleanLine(String(conn.detail), 100) : null }));
  const connectionsOk = Array.isArray(host?.connections) && host.connections.length > 0
    && host.connections.every(conn => isObj(conn) && conn.state === 'ok');
  const cpu = isObj(host?.cpu) ? host.cpu : null;
  const mem = isObj(host?.memory) ? host.memory : null;
  const disks = Array.isArray(host?.disks) ? host.disks.filter(isObj).map(d => ({ id: d.id, usedPercent: round(num(d.usedPercent), 1) })) : [];
  const proc = isObj(host?.process) ? host.process : null;
  const feishu = isObj(status?.feishu) ? status.feishu : null;
  const feishuRetrying = num(feishu?.retrying ?? feishu?.failed) ?? 0;
  const feishuLastError = isObj(feishu?.lastError)
    ? (typeof feishu.lastError.error === 'string' ? cleanLine(feishu.lastError.error, 120) : null)
    : (typeof feishu?.lastError === 'string' ? cleanLine(feishu.lastError, 120) : null);

  const degraded = openIncidents > 0 || failingLoops.length > 0 || badConnections.length > 0 || feishuRetrying > 0 || health?.retired === true;
  const notes: string[] = [];
  if (health?.retired === true) notes.push('执行器已失去写入权');
  if (openIncidents > 0) notes.push(`未恢复依赖告警 ${openIncidents} 项`);
  if (failingLoops.length > 0) notes.push(`异常循环 ${failingLoops.length} 个`);
  if (badConnections.length > 0) notes.push(`连线异常 ${badConnections.length} 项`);
  if (feishuRetrying > 0) notes.push(`飞书重试中 ${feishuRetrying} 条`);

  const startedAt = num(health?.startedAt);
  const processStartedAtIso = startedAt !== null
    ? new Date(startedAt + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ')
    : null;

  return {
    openIncidents,
    degraded,
    note: notes.length ? notes.join('；') : null,
    summary: {
      ...(processStartedAtIso ? { processStartedAtIso } : {}),
      cpuUsagePct: round(num(cpu?.usagePercent), 1),
      load1m: Array.isArray(cpu?.loadAverage) ? round(num(cpu.loadAverage[0]), 2) : null,
      memoryUsedPct: round(num(mem?.usedPercent), 1),
      disks,
      processRssMb: proc && num(proc.rssBytes) !== null ? round(num(proc.rssBytes)! / (1024 * 1024), 1) : null,
      loopDelayP99Ms: isObj(proc?.loopDelayMs) ? round(num(proc.loopDelayMs.p99), 1) : null,
      retired: typeof health?.retired === 'boolean' ? health.retired : null,
      walMb: health && num(health.walBytes) !== null ? round(num(health.walBytes)! / (1024 * 1024), 2) : null,
      failingLoops: failingLoops.length || loopsOk ? failingLoops : null,
      badConnections: badConnections.length || connectionsOk ? badConnections : null,
      openDependencyIncidents: Array.isArray(deps?.incidents) ? openIncidents : null,
      dependencyEvents24h: summarizeDependencyHistory(depHistRaw),
      feishuOutbox: feishu ? { pending: num(feishu.pending), retrying: num(feishu.retrying ?? feishu.failed), lastError: feishuLastError } : null,
    },
  };
}

/** Trim arbitrarily large module snapshots to bounded JSON before redaction. */
function boundJson(value: unknown, maxBytes = 6_000): Record<string, unknown> | null {
  if (!isObj(value)) return null;
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return value;
  const trimmed: Record<string, unknown> = {};
  let bytes = 2;
  for (const [key, item] of Object.entries(value)) {
    const serialized = JSON.stringify({ [key]: item });
    const size = Buffer.byteLength(serialized, 'utf8');
    if (bytes + size <= maxBytes) {
      trimmed[key] = item;
      bytes += size;
    } else if (Array.isArray(item)) {
      const sliced = item.slice(0, 5);
      const smaller = Buffer.byteLength(JSON.stringify({ [key]: sliced }), 'utf8');
      if (bytes + smaller <= maxBytes) {
        trimmed[key] = sliced;
        trimmed[`${key}Total`] = item.length;
        bytes += smaller;
      }
    }
  }
  trimmed._truncated = true;
  return trimmed;
}

/** Collects read-only platform snapshots across all enabled modules and applies double redaction. */
export async function collectDailyReportContext(
  collectors: DailyReportCollectors,
  options: { includeNews: boolean; includeOpportunities: boolean; now?: number; signal: AbortSignal },
): Promise<CollectedDailyContext> {
  const now = options.now ?? Date.now();
  const reportDate = chinaDateOf(now);
  const totalSignal = anySignal([options.signal], TOTAL_TIMEOUT_MS);
  const redactor = createRedactor(randomBytes(32));

  const sources: DailyReportSourceStatus[] = [];
  const strategies: Record<string, Record<string, unknown>> = {};

  const recordSource = (id: string, label: string, status: DailyReportSourceStatus['status'], note: string | null = null) => {
    sources.push({ id, label, status, note });
  };

  // Run independent read-only probes concurrently under the overall 8s wall-clock budget.
  const [
    assetResult,
    positionsResult,
    systemResult,
    dualLegResult,
    optionsResult,
    cexWickResult,
    dexResult,
    mevResult,
    apyxResult,
    fundingbookResult,
    marketResult,
    newsResult,
  ] = await Promise.all([
    collectors.asset
      ? runBounded(async () => {
          const [state, ledger, dailyChanges] = await Promise.all([
            collectors.asset!.state(),
            collectors.asset!.ledger(),
            collectors.asset!.dailyChanges(),
          ]);
          return { state, ledger, dailyChanges };
        }, totalSignal)
      : Promise.resolve(null),
    collectors.asset?.positions
      ? runBounded(sig => collectors.asset!.positions!(sig), totalSignal, POSITIONS_TIMEOUT_MS)
      : Promise.resolve(null),
    collectors.system
      ? runBounded(async () => {
          const [host, status, problemLogs, dependencyHistory] = await Promise.all([
            collectors.system!.host ? collectors.system!.host() : Promise.resolve(null),
            collectors.system!.status ? collectors.system!.status() : null,
            collectors.system!.problemLogs ? collectors.system!.problemLogs() : null,
            collectors.system!.dependencyHistory ? collectors.system!.dependencyHistory() : null,
          ]);
          return { host, status, problemLogs, dependencyHistory };
        }, totalSignal)
      : Promise.resolve(null),
    collectors.dualLeg ? runBounded(() => collectors.dualLeg!(), totalSignal) : Promise.resolve(null),
    collectors.options ? runBounded(() => collectors.options!(), totalSignal) : Promise.resolve(null),
    collectors.cexWick ? runBounded(() => collectors.cexWick!(), totalSignal) : Promise.resolve(null),
    collectors.dex ? runBounded(sig => collectors.dex!(sig), totalSignal, DEX_TIMEOUT_MS) : Promise.resolve(null),
    collectors.mev ? runBounded(() => collectors.mev!(), totalSignal) : Promise.resolve(null),
    collectors.apyx ? runBounded(() => collectors.apyx!(), totalSignal) : Promise.resolve(null),
    collectors.fundingbook ? runBounded(() => collectors.fundingbook!(), totalSignal) : Promise.resolve(null),
    options.includeOpportunities && collectors.market ? runBounded(sig => collectors.market!(sig), totalSignal) : Promise.resolve(null),
    options.includeNews && collectors.news ? runBounded(() => collectors.news!(), totalSignal) : Promise.resolve(null),
  ]);

  // 1. Asset net worth & daily change
  let netWorth: DailyNetWorthFact;
  if (!collectors.asset) {
    netWorth = emptyNetWorth(reportDate, 'disabled');
    recordSource('asset', '资产账本与净值日变动', 'disabled', '未配置资产账本');
  } else if (!assetResult || !assetResult.ok) {
    const err = assetResult ? assetResult.error : '读取失败';
    netWorth = emptyNetWorth(reportDate, 'unavailable', err);
    recordSource('asset', '资产账本与净值日变动', 'unavailable', err);
  } else {
    netWorth = buildNetWorthFact(reportDate, assetResult.value.state, assetResult.value.ledger, assetResult.value.dailyChanges);
    if (netWorth.status === 'not_imported') {
      recordSource('asset', '资产账本与净值日变动', 'degraded', '资产账本尚未导入');
    } else if (netWorth.noSnapshot) {
      recordSource('asset', '资产账本与净值日变动', 'degraded', '尚无历史日快照，仅展示当前实时账本净值');
    } else if (netWorth.dailyChangeUsd === null) {
      recordSource('asset', '资产账本与净值日变动', 'degraded', `仅有单日快照（${netWorth.snapshotDate}），尚无前日对比基线，当前展示实时账本净值`);
    } else if (netWorth.staleSnapshot || netWorth.partial) {
      const notes: string[] = [];
      if (netWorth.staleSnapshot) notes.push(`最新快照日为 ${netWorth.snapshotDate}（非今日）`);
      if (netWorth.partial) notes.push('含缺失估值项');
      recordSource('asset', '资产账本与净值日变动', 'degraded', notes.join('；'));
    } else {
      recordSource('asset', '资产账本与净值日变动', 'ok', netWorth.snapshotDate ? `快照日 ${netWorth.snapshotDate}` : null);
    }
  }

  let assetPositions: Record<string, unknown> | null = null;
  if (positionsResult && positionsResult.ok) {
    const projected = summarizeAssetPositions(positionsResult.value);
    assetPositions = projected ? (redactor(projected) as Record<string, unknown>) : null;
  }

  // 2. System health & problem logs
  let systemSummary: Record<string, unknown> | null = null;
  let problemLogs: { timeIso: string; count: number; text: string }[] = [];
  let problemLogCount24h = 0;
  let dependencyIncidentsOpen = 0;

  if (!collectors.system) {
    recordSource('system', '系统与健康状态', 'disabled');
  } else if (!systemResult || !systemResult.ok) {
    recordSource('system', '系统与健康状态', 'unavailable', systemResult?.error ?? '读取失败');
  } else {
    const compact = compactSystemView(systemResult.value.host, systemResult.value.status, systemResult.value.dependencyHistory);
    dependencyIncidentsOpen = compact.openIncidents;
    const logs = summarizeProblemLogs(systemResult.value.problemLogs, now);
    problemLogCount24h = logs.total24h;
    // Pass '/api/varlighter/logs' so createRedactor enables full DEX cloid / numeric clientId / fingerprint masking.
    problemLogs = redactor(logs.clusters, '/api/varlighter/logs') as { timeIso: string; count: number; text: string }[];
    const sysPayload = logs.suppressedLifecycleCount > 0
      ? { ...compact.summary, suppressedLifecycleLogs24h: logs.suppressedLifecycleCount }
      : compact.summary;
    systemSummary = redactor(sysPayload, '/api/varlighter/system') as Record<string, unknown>;
    recordSource('system', '系统与健康状态', compact.degraded ? 'degraded' : 'ok', compact.note);
  }

  // 3. Strategy modules
  const strategyEntries: readonly [string, string, typeof dualLegResult, string?][] = [
    ['dualLeg', '双腿与原生跨所（原油/海力士/金油）', dualLegResult],
    ['options', '期权与 IV 监控', optionsResult],
    ['cexWick', 'CEX 接针', cexWickResult],
    ['dex', 'DEX 价差（实盘/剥头皮/套利）', dexResult, '/api/varlighter/state'],
    ['mev', 'MEV 套利', mevResult],
    ['apyx', 'Apyx 监控与执行', apyxResult],
    ['fundingbook', '资金费组合', fundingbookResult],
  ];

  for (const [key, label, result, redactPath] of strategyEntries) {
    if (result === null) {
      recordSource(key, label, 'disabled');
      continue;
    }
    if (!result.ok) {
      recordSource(key, label, 'unavailable', result.error);
      continue;
    }
    if (result.value === null || result.value === undefined) {
      recordSource(key, label, 'disabled');
      continue;
    }
    const bounded = boundJson(result.value, key === 'dex' ? 9_000 : 5_500);
    if (!bounded) {
      recordSource(key, label, 'degraded', '返回内容为空');
      continue;
    }
    const masked = redactor(bounded, redactPath ?? '') as Record<string, unknown>;
    strategies[key] = masked;
    const degradedFlag = masked._degraded === true || (typeof masked.error === 'string' && masked.error.length > 0);
    recordSource(key, label, degradedFlag ? 'degraded' : 'ok', typeof masked.note === 'string' ? cleanLine(masked.note, 80) : null);
  }

  // 4. Market & opportunities
  let marketOpportunities: Record<string, unknown> | null = null;
  if (!options.includeOpportunities || !collectors.market) {
    recordSource('market', '行情监控与套利机会', 'disabled', options.includeOpportunities ? null : '设置已关闭');
  } else if (!marketResult || !marketResult.ok) {
    recordSource('market', '行情监控与套利机会', 'unavailable', marketResult?.error ?? '读取失败');
  } else {
    const bounded = boundJson(marketResult.value, 6_500);
    marketOpportunities = bounded ? (redactor(bounded) as Record<string, unknown>) : null;
    recordSource('market', '行情监控与套利机会', marketOpportunities ? 'ok' : 'degraded');
  }

  // 5. News
  let newsItems: { timeIso: string; source: string; text: string }[] = [];
  if (!options.includeNews || !collectors.news) {
    recordSource('news', 'EQN 快讯', 'disabled', options.includeNews ? null : '设置已关闭');
  } else if (!newsResult || !newsResult.ok) {
    recordSource('news', 'EQN 快讯', 'unavailable', newsResult?.error ?? '读取失败');
  } else {
    newsItems = redactor(summarizeNews(newsResult.value, now)) as { timeIso: string; source: string; text: string }[];
    recordSource('news', 'EQN 快讯', 'ok', newsItems.length ? `${newsItems.length} 条近 24h 快讯` : '近 24h 无新快讯');
  }

  // Redact all source notes too so raw addresses, UIDs, or 64-hex hashes in error messages never leak or trip assertNoSecretLeak.
  const maskedSources = redactor(sources, '/api/varlighter/sources') as DailyReportSourceStatus[];
  const enabledSources = maskedSources.filter(s => s.status !== 'disabled');
  const facts: DailyReportFacts = {
    collectedAt: now,
    reportDate,
    netWorth: redactor(netWorth, '/api/varlighter/asset') as DailyNetWorthFact,
    moduleCounts: {
      enabled: enabledSources.length,
      ok: enabledSources.filter(s => s.status === 'ok').length,
      degraded: enabledSources.filter(s => s.status === 'degraded').length,
      unavailable: enabledSources.filter(s => s.status === 'unavailable').length,
    },
    problemLogCount24h,
    dependencyIncidentsOpen,
    sources: maskedSources,
  };

  return {
    facts,
    payload: {
      system: systemSummary,
      assetPositions,
      strategies,
      marketOpportunities,
      problemLogs,
      newsItems,
    },
  };
}
