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
  type DailyReportExecutionReviewItem,
  type DailyReportFacts,
  type DailyReportSourceStatus,
  type DailyReportStrategyOverviewItem,
  type DailyReportStrategyPnlItem,
} from './schema.ts';

const SOURCE_TIMEOUT_MS = 3_000;
const POSITIONS_TIMEOUT_MS = 5_500;
const DEX_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 8_000;
const ASSET_CONSISTENCY_MAX_ATTEMPTS = 3;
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
    dailyReportSnapshot?: () => Promise<{ state: unknown; ledger: unknown; dailyChanges: unknown }>;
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
  crossEx?: () => unknown;
  exdivArb?: () => unknown;
  capYt?: () => unknown;
  fundingArb?: () => unknown;
  tokenRegime?: () => unknown;
  crowdsec?: () => Promise<unknown> | unknown;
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

type AssetIdentityCheck =
  | { ok: true; imported: false }
  | { ok: true; imported: true; generation: string; importedAt: string }
  | { ok: false; reason: string };

/** Verifies state/ledger/dailyChanges share an identical committed ledger generation and import timestamp (#210). */
function verifyAssetSnapshotIdentity(
  stateRaw: unknown,
  ledgerRaw: unknown,
  changesRaw: unknown,
): AssetIdentityCheck {
  if (!isObj(stateRaw) || !isObj(ledgerRaw) || !isObj(changesRaw)) {
    return { ok: false, reason: '资产账本读取返回格式无效' };
  }
  const flags = [stateRaw.imported, ledgerRaw.imported, changesRaw.imported];
  if (!flags.every((v): v is boolean => typeof v === 'boolean')) {
    return { ok: false, reason: '资产账本导入状态缺失或无效' };
  }
  const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (flags.every(v => v === false)) {
    if (nonEmpty(stateRaw.generation) || nonEmpty(ledgerRaw.generation) || nonEmpty(changesRaw.generation)) {
      return { ok: false, reason: '未导入状态携带异常代际标识' };
    }
    return { ok: true, imported: false };
  }
  if (!flags.every(v => v === true)) {
    return { ok: false, reason: '资产账本在读取期间导入状态不一致，拒绝混用' };
  }
  const gState = nonEmpty(stateRaw.generation);
  const gLedger = nonEmpty(ledgerRaw.generation);
  const gChanges = nonEmpty(changesRaw.generation);
  if (!gState || !gLedger || !gChanges) {
    return { ok: false, reason: '资产账本缺少来源代际标识（generation），拒绝混用' };
  }
  if (gState !== gLedger || gState !== gChanges) {
    return { ok: false, reason: '资产账本在读取期间发生换代，来源代际不一致' };
  }
  const iState = nonEmpty(stateRaw.importedAt);
  const iLedger = nonEmpty(ledgerRaw.importedAt);
  const iChanges = nonEmpty(changesRaw.importedAt);
  if (!iState || !iLedger || !iChanges) {
    return { ok: false, reason: '资产账本缺少导入时刻（importedAt），拒绝混用' };
  }
  if (iState !== iLedger || iState !== iChanges) {
    return { ok: false, reason: '资产账本在读取期间发生重导入，导入时刻不一致' };
  }
  return { ok: true, imported: true, generation: gState, importedAt: iState };
}

function buildNetWorthFact(
  todayDate: string,
  stateRaw: unknown,
  ledgerRaw: unknown,
  changesRaw: unknown,
): DailyNetWorthFact {
  const identity = verifyAssetSnapshotIdentity(stateRaw, ledgerRaw, changesRaw);
  if (!identity.ok) {
    return emptyNetWorth(todayDate, 'unavailable', identity.reason);
  }
  if (!identity.imported) {
    return emptyNetWorth(todayDate, 'not_imported', null);
  }
  const state = stateRaw as Json;
  const ledger = ledgerRaw as Json;
  const changes = changesRaw as Json;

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
const LINEAR_QUOTE_SUFFIX_RE = /(?:[-_/]?(?:USDT0|USDT|USDC|USDG|USDH|USD1|FDUSD|BUSD|USD|PERP))+$/i;
const NON_LINEAR_SCOPE_RE = /(?:option|inverse|(?:^|[-_])cm$)/i;
const DEX_PREFIX_RE = /^[a-z0-9_-]+:/i;
const USD_STABLE_CURRENCIES = new Set(['USD', 'USDT', 'USDC', 'USDG', 'USDH', 'USD1', 'USDT0', 'FDUSD', 'BUSD', 'USDE', 'DAI']);

function isUsdStableCurrency(raw: unknown, allowAbsent: boolean): boolean {
  if (raw === null || raw === undefined || raw === '') return allowAbsent;
  return typeof raw === 'string' && USD_STABLE_CURRENCIES.has(raw.trim().toUpperCase());
}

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
  if (unit && (/^张/.test(unit) || /contracts?/i.test(unit) || USD_STABLE_CURRENCIES.has(unit.toUpperCase()))) return false;
  const contractSize = parseNum(pos.contractSize);
  if (contractSize !== null && Math.abs(contractSize - 1) > 1e-9) return false;
  return true;
}

function normalizeLinearAsset(pos: Json): string | null {
  const stripDexPrefix = (raw: string): string => raw.replace(DEX_PREFIX_RE, '');
  const unit = typeof pos.quantityUnit === 'string' ? stripDexPrefix(pos.quantityUnit.trim()) : '';
  if (unit && /^[A-Za-z0-9._-]{1,24}$/.test(unit) && !/^contracts?$/i.test(unit) && !USD_STABLE_CURRENCIES.has(unit.toUpperCase())) {
    return unit.toUpperCase();
  }
  const sym = typeof pos.symbol === 'string' ? stripDexPrefix(pos.symbol.trim()) : '';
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

        if (status === 'live') {
          for (const pos of positions) {
            if (!isLinearCoinPosition(pos, scopeId)) continue;
            const side = pos.side === 'long' || pos.side === 'short' ? pos.side : null;
            const qty = parseNum(pos.quantity);
            const asset = normalizeLinearAsset(pos);
            if (!side || qty === null || !(Math.abs(qty) > 0) || !asset) continue;
            const notionalUsdOk = isUsdStableCurrency(pos.notionalCurrency, pos.notionalUsd !== undefined);
            const pnlUsdOk = isUsdStableCurrency(pos.pnlCurrency, pos.unrealizedPnlUsd !== undefined);
            const list = linearByAsset.get(asset) ?? [];
            list.push({
              exchange: exName,
              scopeId,
              symbol: String(pos.symbol ?? pos.instrumentId ?? asset),
              side,
              qty: Math.abs(qty),
              notional: notionalUsdOk ? parseNum(pos.notional ?? pos.notionalUsd) : null,
              unrealizedPnl: pnlUsdOk ? parseNum(pos.unrealizedPnl ?? pos.unrealizedPnlUsd) : null,
            });
            linearByAsset.set(asset, list);
          }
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
        netPnlUsd: pnlCount === legs.length ? round(netPnl, 2) : null,
        legs: legs.map(leg => `${leg.exchange} ${leg.side} ${round(leg.qty, 6)} (${fmtPnl(leg.unrealizedPnl)})`).join(' / '),
      });
    }
  }
  crossVenueHedged.sort((a, b) => Math.abs(Number(b.notionalUsd ?? 0)) - Math.abs(Number(a.notionalUsd ?? 0)));

  const positionSortWeight = (pos: Json, scopeId: string, scopeStatus: string): number => {
    const notional = Math.abs(parseNum(pos.notional ?? pos.notionalUsd) ?? 0);
    const pnl = Math.abs(parseNum(pos.unrealizedPnl ?? pos.unrealizedPnlUsd) ?? 0);
    const linear = scopeStatus === 'live' && isLinearCoinPosition(pos, scopeId);
    const asset = linear ? normalizeLinearAsset(pos) : null;
    const unhedgedBonus = !asset || !hedgedAssets.has(asset) ? 1_000_000_000 : 0;
    return unhedgedBonus + Math.max(notional, pnl * 5);
  };

  const buildExchanges = (topLimit: number, dropHedgedLegs: boolean): Record<string, unknown>[] =>
    exchangeEntries.map(exEntry => ({
      exchange: exEntry.exchange,
      scopes: exEntry.scopes.map(scope => {
        const sorted = [...scope.positions].sort((a, b) => positionSortWeight(b, scope.scopeId, scope.status) - positionSortWeight(a, scope.scopeId, scope.status));
        const filtered = dropHedgedLegs
          ? sorted.filter(pos => {
              const asset = scope.status === 'live' && isLinearCoinPosition(pos, scope.scopeId) ? normalizeLinearAsset(pos) : null;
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
            const asset = scope.status === 'live' && isLinearCoinPosition(pos, scope.scopeId) ? normalizeLinearAsset(pos) : null;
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
  const baseMarkerBytes = Buffer.byteLength('{"_truncated":true}', 'utf8');
  if (maxBytes < baseMarkerBytes) return null;
  const trimmed: Record<string, unknown> = {};
  let bytes = baseMarkerBytes;
  for (const [key, item] of Object.entries(value)) {
    if (key === '_truncated') continue;
    const serialized = JSON.stringify({ [key]: item });
    if (!serialized) continue;
    const entryBytes = Buffer.byteLength(serialized, 'utf8') - 1;
    if (bytes + entryBytes <= maxBytes) {
      trimmed[key] = item;
      bytes += entryBytes;
    } else if (Array.isArray(item)) {
      const sliced = item.slice(0, 5);
      const totalKey = `${key}Total`;
      const pairSerialized = JSON.stringify({ [key]: sliced, [totalKey]: item.length });
      const pairBytes = Buffer.byteLength(pairSerialized, 'utf8') - 1;
      if (bytes + pairBytes <= maxBytes) {
        trimmed[key] = sliced;
        trimmed[totalKey] = item.length;
        bytes += pairBytes;
      }
    }
  }
  trimmed._truncated = true;
  return trimmed;
}

function sumNullable(values: readonly (number | null)[]): number | null {
  let hasAny = false;
  let total = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v)) {
      hasAny = true;
      total += v;
    }
  }
  return hasAny ? round(total, 2) : null;
}

/** Deterministically summarizes abnormal fills, elevated slippage, and residual/attention legs across all modules. */
function buildExecutionReview(strategies: Record<string, Record<string, unknown>>): DailyReportExecutionReviewItem[] {
  const items: DailyReportExecutionReviewItem[] = [];
  const push = (item: DailyReportExecutionReviewItem) => {
    if (items.length >= 16) return;
    items.push({ ...item, summary: cleanLine(item.summary, 140) });
  };

  // Dual-leg & native spread
  const dual = isObj(strategies.dualLeg) ? strategies.dualLeg : null;
  if (dual) {
    for (const [subKey, subLabel] of [['oil', '原油双腿'], ['hynix', '海力士双腿'], ['goldoil', '金油双腿']] as const) {
      const sub = isObj(dual[subKey]) ? dual[subKey] as Json : null;
      const jobs = sub && isObj(sub.jobs) ? sub.jobs : null;
      const attn = (parseNum(jobs?.attention) ?? 0) + (parseNum(jobs?.failed) ?? 0);
      if (attn > 0) {
        push({ module: subKey, label: subLabel, kind: 'abnormal_fill', severity: 'high', count: attn, summary: `近期任务含 ${parseNum(jobs?.attention) ?? 0} 笔待核对、${parseNum(jobs?.failed) ?? 0} 笔失败` });
      }
    }
    const hynix = isObj(dual.hynix) ? dual.hynix : null;
    const hynixBal = hynix && isObj(hynix.balance) ? hynix.balance : null;
    const unpaired = Array.isArray(hynixBal?.venues)
      ? hynixBal.venues.filter(v => isObj(v) && v.status === 'unpaired')
      : [];
    if (unpaired.length > 0) {
      push({ module: 'hynix', label: '海力士双腿', kind: 'residual_leg', severity: 'high', count: unpaired.length, summary: `${unpaired.length} 个场所存在未配对单腿持仓` });
    }
    const native = isObj(dual.native) ? dual.native : null;
    const nativePf = native && isObj(native.portfolio) ? native.portfolio : null;
    const unmatched = parseNum(nativePf?.unmatchedCount) ?? 0;
    if (unmatched > 0) {
      push({ module: 'native', label: '原生跨所', kind: 'residual_leg', severity: 'high', count: unmatched, summary: `存在 ${unmatched} 条未匹配单腿持仓` });
    }
    const reviewRules = parseNum(native?.reviewRuleCount) ?? 0;
    if (reviewRules > 0) {
      push({ module: 'native', label: '原生跨所', kind: 'attention', severity: 'high', count: reviewRules, summary: `${reviewRules} 条自动规则待人工核对` });
    }
  }

  // CrossEx KORU
  const cx = isObj(strategies.crossEx) ? strategies.crossEx : null;
  if (cx) {
    const job = isObj(cx.job) ? cx.job : null;
    const residual = parseNum(cx.residualShares) ?? 0;
    const hasConflict = cx.pendingConflict === true || cx.iocConflict === true;
    if (cx.status === 'review' || hasConflict) {
      const conflictSummary = cx.iocConflict === true && cx.pendingConflict === true
        ? '存在未决委托与对冲腿 IOC 双重冲突，请核对委托与残腿'
        : cx.iocConflict === true
          ? '存在对冲腿 IOC 未决委托冲突，请核对委托与残腿'
          : '存在未决委托证据冲突，请核对委托与残腿';
      push({
        module: 'crossEx',
        label: 'CrossEx KORU',
        kind: 'residual_leg',
        severity: 'high',
        count: 1,
        summary: hasConflict
          ? conflictSummary
          : `任务处于待核对（${typeof job?.message === 'string' && job.message ? job.message : '请核对委托与残腿'}）`,
      });
    } else if (Math.abs(residual) > 1e-6 && cx.inBatch === false) {
      push({
        module: 'crossEx',
        label: 'CrossEx KORU',
        kind: 'residual_leg',
        severity: 'medium',
        count: 1,
        summary: `当前本地记账存在净残腿 ${round(residual, 4)} 股`,
      });
    }
    const badOrders = (parseNum(job?.failedOrders) ?? 0) + (parseNum(job?.partialOrders) ?? 0);
    if (badOrders > 0) {
      push({
        module: 'crossEx',
        label: 'CrossEx KORU',
        kind: 'abnormal_fill',
        severity: 'medium',
        count: badOrders,
        summary: `最近批次含 ${parseNum(job?.failedOrders) ?? 0} 笔失败/拒单、${parseNum(job?.partialOrders) ?? 0} 笔部分成交`,
      });
    }
  }

  // ExDiv Arb
  const exdiv = isObj(strategies.exdivArb) ? strategies.exdivArb : null;
  if (exdiv) {
    const attn = parseNum(exdiv.attentionCount) ?? 0;
    if (attn > 0) {
      push({ module: 'exdivArb', label: '除息套利', kind: 'residual_leg', severity: 'high', count: attn, summary: `${attn} 笔仓位处于待人工核对（可能存在残腿或未结委托）` });
    }
    const badJobs = parseNum(exdiv.abnormalJobCount) ?? 0;
    if (badJobs > 0) {
      push({ module: 'exdivArb', label: '除息套利', kind: 'abnormal_fill', severity: 'medium', count: badJobs, summary: `近期双腿/调仓任务含 ${badJobs} 笔失败或异常` });
    }
  }

  // DEX spread
  const dex = isObj(strategies.dex) ? strategies.dex : null;
  if (dex) {
    const state = isObj(dex.state) ? dex.state : null;
    const live = isObj(dex.live) ? dex.live : null;
    const scalp = isObj(dex.scalp) ? dex.scalp : null;
    const livePositions = Array.isArray(live?.positions) ? live.positions.filter(isObj) : [];
    const singleLegs = livePositions.filter(p => p.singleLeg === true).length;
    if (singleLegs > 0) {
      push({ module: 'dex', label: 'DEX 价差', kind: 'residual_leg', severity: 'high', count: singleLegs, summary: `DEX 实盘存在 ${singleLegs} 笔单腿敞口` });
    }
    const orphans = parseNum(state?.orphanCount) ?? 0;
    if (orphans > 0) {
      push({ module: 'dex', label: 'DEX 价差', kind: 'residual_leg', severity: 'high', count: orphans, summary: `检测到 ${orphans} 笔孤儿仓位` });
    }
    const scalpStats = isObj(scalp?.stats) ? scalp.stats : null;
    const scalpSlip = parseNum(scalpStats?.slippageMeanBps);
    const fillRate = parseNum(scalpStats?.fillRate);
    const scalpOrders = parseNum(scalpStats?.ordersSent) ?? parseNum(scalpStats?.historyTrades) ?? 0;
    if ((scalpSlip !== null && scalpSlip >= 5) || (fillRate !== null && fillRate < 0.5 && scalpOrders >= 5)) {
      push({
        module: 'dex',
        label: 'DEX 剥头皮',
        kind: 'slippage',
        severity: 'medium',
        count: scalpOrders > 0 ? scalpOrders : 1,
        summary: `剥头皮平均滑点 ${scalpSlip !== null ? `${round(scalpSlip, 2)} bps` : '--'}，成交率 ${fillRate !== null ? `${round(fillRate * 100, 1)}%` : '--'}`,
      });
    }
  }

  // Apyx exec & flash-loop
  const apyx = isObj(strategies.apyx) ? strategies.apyx : null;
  if (apyx) {
    const exec = isObj(apyx.exec) ? apyx.exec : null;
    const execSummary = isObj(exec?.summary) ? exec.summary : null;
    const attn = parseNum(execSummary?.attentionPositionCount) ?? 0;
    if (attn > 0) {
      push({ module: 'apyx', label: 'Apyx CoW 执行', kind: 'residual_leg', severity: 'high', count: attn, summary: `${attn} 笔 Apyx 仓位待人工核对（请核查 STRC 对冲腿）` });
    }
    if (typeof exec?.haltReason === 'string' && exec.haltReason) {
      push({ module: 'apyx', label: 'Apyx CoW 执行', kind: 'halt', severity: 'high', count: 1, summary: `已停机：${exec.haltReason}` });
    }
    const fl = isObj(apyx.flashLoop) ? apyx.flashLoop : null;
    if (typeof fl?.haltReason === 'string' && fl.haltReason) {
      push({ module: 'apyx', label: 'Apyx 循环贷', kind: 'halt', severity: 'high', count: 1, summary: `已停机：${fl.haltReason}` });
    }
  }

  // MEV reverts
  const mev = isObj(strategies.mev) ? strategies.mev : null;
  if (mev) {
    const today = isObj(mev.today) ? mev.today : null;
    const rev = parseNum(today?.reverted) ?? 0;
    const consec = parseNum(mev.consecutiveReverts) ?? 0;
    if (consec >= 3 || rev >= 5) {
      push({ module: 'mev', label: 'MEV 套利', kind: 'revert', severity: consec >= 3 ? 'high' : 'medium', count: Math.max(rev, consec), summary: `今日回滚 ${rev} 次，连续回滚 ${consec} 次` });
    }
  }

  return items;
}

/** Deterministically collects per-strategy available PnL attribution without mixing timeframes or fabricating zeros. */
function buildPnlAttribution(strategies: Record<string, Record<string, unknown>>): DailyReportStrategyPnlItem[] {
  const rows: DailyReportStrategyPnlItem[] = [];

  const dual = isObj(strategies.dualLeg) ? strategies.dualLeg : null;
  if (dual) {
    const pnlObj = isObj(dual.pnl) && dual.pnl.available !== false ? dual.pnl : null;
    const oilPnl = pnlObj && isObj(pnlObj.totals) ? pnlObj.totals : null;
    if (oilPnl) {
      const realized = round(parseNum(oilPnl.realized), 2);
      const funding = round(parseNum(oilPnl.funding), 2);
      const fee = round(parseNum(oilPnl.fee), 2);
      const fallbackNet = realized !== null && funding !== null && fee !== null ? realized + funding + fee : null;
      const net = round(parseNum(oilPnl.net) ?? fallbackNet, 2);
      if (net !== null || realized !== null || funding !== null) {
        const range = typeof pnlObj!.range === 'string' && pnlObj!.range.trim() ? pnlObj!.range.trim() : '7d';
        const currency = typeof pnlObj!.currency === 'string' && pnlObj!.currency.trim() ? pnlObj!.currency.trim() : null;
        const unit = currency ?? 'USD';
        rows.push({
          module: 'oil',
          label: '原油双腿',
          window: `近 ${range} 滚动`,
          ...(currency ? { currency } : {}),
          realizedUsd: realized,
          unrealizedUsd: null,
          fundingUsd: funding,
          netUsd: net,
          note: fee !== null ? `含手续费 ${fee.toFixed(2)} ${unit}` : null,
        });
      }
    }
    const native = isObj(dual.native) ? dual.native : null;
    const nativePf = isObj(native?.portfolio) ? native.portfolio : null;
    const pairCount = parseNum(nativePf?.pairCount);
    const pairs = Array.isArray(nativePf?.pairs) ? nativePf.pairs.filter(isObj) : [];
    const nativeComplete = nativePf?.complete !== false;
    let nativeUnreal: number | null = null;
    if (nativePf && nativeComplete) {
      if (Object.hasOwn(nativePf, 'totalUnrealizedPnlUsd')) {
        nativeUnreal = round(parseNum(nativePf.totalUnrealizedPnlUsd), 2);
      } else if (pairs.length > 0 && (pairCount === null || pairs.length >= pairCount)) {
        const vals = pairs.map(p => parseNum(p.unrealizedPnl));
        if (vals.every((v): v is number => v !== null)) {
          nativeUnreal = round(vals.reduce((a, b) => a + b, 0), 2);
        }
      }
    }
    const displayPairCount = pairCount ?? pairs.length;
    if (nativeUnreal !== null && displayPairCount > 0) {
      rows.push({
        module: 'native',
        label: '原生跨所',
        window: '在持浮盈',
        realizedUsd: null,
        unrealizedUsd: nativeUnreal,
        fundingUsd: null,
        netUsd: nativeUnreal,
        note: `${displayPairCount} 个活跃配对`,
      });
    }
  }

  const exdiv = isObj(strategies.exdivArb) ? strategies.exdivArb : null;
  if (exdiv) {
    const realized = round(parseNum(exdiv.realizedPnlUsd), 2);
    const fees = round(parseNum(exdiv.feesUsd), 2);
    const net = fees !== null ? round(parseNum(exdiv.netPnlUsd), 2) : null;
    const partial = round(parseNum(exdiv.partialGrossUsd), 2);
    const shadow = round(parseNum(exdiv.shadowGrossUsd), 2);
    if (realized !== null) rows.push({
      module: 'exdivArb', label: '除息套利实盘', realizedBasis: 'gross', window: '可见已平仓累计',
      realizedUsd: realized, unrealizedUsd: null, fundingUsd: null, netUsd: net,
      note: net === null || fees === null ? '成交费用或收益记录不全，净额未知' : '已扣手续费 ' + fees.toFixed(2) + ' USD',
    });
    if (partial !== null) rows.push({
      module: 'exdivArb', label: '除息套利实盘在持', realizedBasis: 'gross', window: '在持仓已实现累计',
      realizedUsd: partial, unrealizedUsd: null, fundingUsd: null, netUsd: null, note: '未结清，费用未分摊',
    });
    if (shadow !== null) rows.push({
      module: 'exdivArbShadow', label: '除息套利模拟盘', realizedBasis: 'gross', window: '可见已平仓累计',
      realizedUsd: shadow, unrealizedUsd: null, fundingUsd: null, netUsd: null, note: '模拟结果，未扣费',
    });
  }

  const capYt = isObj(strategies.capYt) ? strategies.capYt : null;
  if (capYt) {
    const net = round(parseNum(capYt.netPnlUsd), 2);
    const hedgeUnreal = isObj(capYt.hedge) ? round(parseNum(capYt.hedge.hedgedUnrealizedPnlUsd), 2) : null;
    if (net !== null || hedgeUnreal !== null) {
      const roi = round(parseNum(capYt.roiPct), 2);
      rows.push({
        module: 'capYt',
        label: 'Cap YT-stcUSD',
        window: '到期估算/对冲浮盈',
        realizedUsd: null,
        unrealizedUsd: hedgeUnreal,
        fundingUsd: null,
        netUsd: net,
        note: roi !== null ? `估算 ROI ${roi}%` : null,
      });
    }
  }

  const dex = isObj(strategies.dex) ? strategies.dex : null;
  if (dex) {
    const live = isObj(dex.live) ? dex.live : null;
    const liveToday = round(parseNum(live?.todayNetUsd), 2);
    if (liveToday !== null) {
      rows.push({
        module: 'dex_live',
        label: 'DEX 价差实盘',
        window: '当日',
        realizedUsd: liveToday,
        unrealizedUsd: null,
        fundingUsd: null,
        netUsd: liveToday,
      });
    }
    const scalp = isObj(dex.scalp) ? dex.scalp : null;
    const scalpToday = round(parseNum(scalp?.todayNetUsd), 2);
    if (scalpToday !== null) {
      rows.push({
        module: 'dex_scalp',
        label: 'DEX 剥头皮',
        window: '当日',
        realizedUsd: scalpToday,
        unrealizedUsd: null,
        fundingUsd: null,
        netUsd: scalpToday,
      });
    }
  }

  const mev = isObj(strategies.mev) ? strategies.mev : null;
  if (mev) {
    const today = isObj(mev.today) ? mev.today : null;
    const profits = Array.isArray(today?.profits) ? today.profits.filter(isObj) : [];
    const profitUsd = profits.length > 0 ? sumNullable(profits.map(p => parseNum(p.usd))) : null;
    if (profitUsd !== null) {
      rows.push({
        module: 'mev',
        label: 'MEV 套利',
        window: '当日毛利',
        realizedUsd: profitUsd,
        unrealizedUsd: null,
        fundingUsd: null,
        netUsd: profitUsd,
        note: `成功 ${parseNum(today?.success) ?? 0} 笔`,
      });
    }
  }

  const apyx = isObj(strategies.apyx) ? strategies.apyx : null;
  if (apyx) {
    const execSum = isObj(apyx.exec) && isObj(apyx.exec.summary) ? apyx.exec.summary : null;
    const todayPnl = round(parseNum(execSum?.todayRealizedPnlUsd), 2);
    if (todayPnl !== null) {
      rows.push({
        module: 'apyx_exec',
        label: 'Apyx CoW 执行',
        window: '当日已实现',
        realizedUsd: todayPnl,
        unrealizedUsd: null,
        fundingUsd: null,
        netUsd: todayPnl,
      });
    }
  }

  const fb = isObj(strategies.fundingbook) ? strategies.fundingbook : null;
  if (fb && isObj(fb.book)) {
    const realized = round(parseNum(fb.book.realized), 2);
    const funding = round(parseNum(fb.book.funding), 2);
    const fees = round(parseNum(fb.book.fees), 2);
    const net = realized !== null && funding !== null && fees !== null
      ? round(realized + funding - fees, 2)
      : null;
    if (net !== null || realized !== null || funding !== null || fees !== null) {
      rows.push({
        module: 'fundingbook',
        label: '资金费组合（模拟盘）',
        window: '累计',
        realizedUsd: realized,
        unrealizedUsd: null,
        fundingUsd: funding,
        netUsd: net,
        note: fees !== null ? `已扣费用 ${fees.toFixed(2)} USD` : '费用缺失，净额未汇总',
      });
    }
  }

  return rows;
}

/** Deterministically builds a compact cross-strategy status overview across all enabled modules. */
function buildStrategyOverview(
  sources: readonly DailyReportSourceStatus[],
  strategies: Record<string, Record<string, unknown>>,
  review: readonly DailyReportExecutionReviewItem[],
): DailyReportStrategyOverviewItem[] {
  const reviewCountByModule = new Map<string, number>();
  for (const r of review) {
    const key = r.module === 'oil' || r.module === 'hynix' || r.module === 'goldoil' || r.module === 'native'
      ? 'dualLeg'
      : r.module;
    reviewCountByModule.set(key, (reviewCountByModule.get(key) ?? 0) + r.count);
  }

  const out: DailyReportStrategyOverviewItem[] = [];
  for (const src of sources) {
    if (src.status === 'disabled') continue;
    if (src.id === 'asset' || src.id === 'system' || src.id === 'news' || src.id === 'market') continue;
    const data = strategies[src.id];
    const attn = reviewCountByModule.get(src.id) ?? 0;
    if (src.status === 'unavailable' || src.status === 'degraded' || !data) {
      out.push({
        id: src.id,
        label: src.label,
        status: 'degraded',
        activeCount: null,
        attentionCount: attn,
        summary: src.note ?? (src.status === 'unavailable' ? '采集不可用' : '状态降级'),
      });
      continue;
    }

    let activeCount: number | null = null;
    let summary = '运行平稳';
    let hasWarning = attn > 0;

    if (src.id === 'dualLeg') {
      const oilHeld = parseNum((isObj(data.oil) && isObj(data.oil.positions) ? data.oil.positions.heldCount : null)) ?? 0;
      const hynixHeld = parseNum((isObj(data.hynix) && isObj(data.hynix.positions) ? data.hynix.positions.heldCount : null)) ?? 0;
      const goldHeld = parseNum((isObj(data.goldoil) && isObj(data.goldoil.positions) ? data.goldoil.positions.heldCount : null)) ?? 0;
      const nativePairs = parseNum((isObj(data.native) && isObj(data.native.portfolio) ? data.native.portfolio.pairCount : null)) ?? 0;
      activeCount = oilHeld + hynixHeld + goldHeld + nativePairs;
      summary = `原油 ${oilHeld} / 海力士 ${hynixHeld} / 金油 ${goldHeld} / 原生跨所 ${nativePairs}`;
    } else if (src.id === 'options') {
      const bybitState = isObj(data.bybit) && isObj(data.bybit.state) ? data.bybit.state : null;
      activeCount = parseNum(bybitState?.positionCount);
      summary = activeCount !== null ? `在持期权 ${activeCount} 条` : '仅 IV 监控运行';
      if (isObj(data.bybit) && data.bybit.running === false) { hasWarning = true; summary = '期权引擎未启动'; }
    } else if (src.id === 'crossEx') {
      const st = String(data.status ?? 'idle');
      const res = parseNum(data.residualShares) ?? 0;
      activeCount = st === 'running' || st === 'paused' || st === 'review' ? 1 : 0;
      summary = `状态 ${st}，本地残腿 ${round(res, 4)} 股`;
      if (
        st === 'review'
        || data.pendingConflict === true
        || data.iocConflict === true
        || data.hasPendingLeverage === true
        || (st !== 'running' && (data.hasPendingOrder === true || data.hasPendingHedge === true))
        || data.ledgerBlocked === true
        || data.leverageBlocked
      ) hasWarning = true;
    } else if (src.id === 'exdivArb') {
      activeCount = parseNum(data.activePositionCount) ?? 0;
      const exAttn = parseNum(data.attentionCount) ?? 0;
      summary = `在持 ${activeCount} 笔，待核对 ${exAttn} 笔`;
      if (exAttn > 0 || data.lastRefreshError) hasWarning = true;
    } else if (src.id === 'capYt') {
      activeCount = parseNum(data.walletCount) ?? 0;
      const cov = isObj(data.hedge) ? round(parseNum(data.hedge.coverageAccruedPct), 1) : null;
      summary = `${activeCount} 钱包，累计 CAP ${round(parseNum(data.accruedCap), 1) ?? '--'}，对冲覆盖 ${cov !== null ? `${cov}%` : '--'}`;
      if (data.stale === true || data.storageError) hasWarning = true;
    } else if (src.id === 'fundingArb') {
      activeCount = parseNum(data.strongGapPairs) ?? 0;
      const best = parseNum(data.bestNetAnn);
      summary = `${parseNum(data.onlineVenues) ?? '--'}/${parseNum(data.totalVenues) ?? '--'} 所在线，强费差 ${activeCount} 对${best !== null ? `，最优 ${(best * 100).toFixed(1)}%` : ''}`;
      if (data.storageError) hasWarning = true;
    } else if (src.id === 'tokenRegime') {
      activeCount = parseNum(data.watchedCount) ?? 0;
      const risk = parseNum(data.highRiskOrSqueezeCount) ?? 0;
      summary = `观察 ${activeCount} 币，派发/轧空预警 ${risk} 币，24h 告警 ${parseNum(data.alerts24hCount) ?? 0} 次`;
      if (data.storageError || data.samplingEnabled === false) hasWarning = true;
    } else if (src.id === 'crowdsec') {
      activeCount = parseNum(data.activeBans) ?? 0;
      summary = `状态 ${String(data.state ?? '--')}，封禁 ${activeCount}，24h SSH 告警 ${parseNum(data.sshAlerts24h) ?? 0}`;
      if (data.state !== 'ok') hasWarning = true;
    } else if (src.id === 'dex') {
      const livePos = parseNum(isObj(data.live) ? data.live.positionCount : null)
        ?? (isObj(data.live) && Array.isArray(data.live.positions) ? data.live.positions.length : 0);
      const scalpPos = parseNum(isObj(data.scalp) ? data.scalp.positionCount : null)
        ?? (isObj(data.scalp) && Array.isArray(data.scalp.positions) ? data.scalp.positions.length : 0);
      activeCount = livePos + scalpPos;
      summary = `实盘 ${livePos} 仓，剥头皮 ${scalpPos} 仓`;
      if ((isObj(data.live) && data.live.halt) || (isObj(data.scalp) && data.scalp.halt)) hasWarning = true;
    } else if (src.id === 'mev') {
      activeCount = parseNum(isObj(data.today) ? data.today.success : null) ?? 0;
      summary = `模式 ${String(data.mode ?? '--')}，今日成功 ${activeCount} 笔`;
      if (data.haltReason || data.fault || data.lagging === true) hasWarning = true;
    } else if (src.id === 'apyx') {
      const open = parseNum(isObj(data.exec) && isObj(data.exec.summary) ? data.exec.summary.openPositionCount : null) ?? 0;
      const flPos = parseNum(isObj(data.flashLoop) ? data.flashLoop.activePositionCount : null) ?? 0;
      activeCount = open + flPos;
      const disc = isObj(data.monitor) && isObj(data.monitor.ratios) ? round(parseNum(data.monitor.ratios.apxToCrDiscountPct), 2) : null;
      summary = `折价 ${disc !== null ? `${disc}%` : '--'}，CoW ${open} 仓 / 循环贷 ${flPos} 仓`;
      if ((isObj(data.exec) && data.exec.haltReason) || (isObj(data.flashLoop) && data.flashLoop.haltReason)) hasWarning = true;
    } else if (src.id === 'fundingbook') {
      activeCount = parseNum(isObj(data.book) ? data.book.positionCount : null) ?? 0;
      summary = `模拟盘 ${activeCount} 仓`;
      if (data.roundError) hasWarning = true;
    }

    out.push({
      id: src.id,
      label: src.label,
      status: hasWarning ? 'warning' : activeCount === 0 ? 'idle' : 'ok',
      activeCount,
      attentionCount: attn,
      summary: cleanLine(summary, 120),
    });
  }
  return out;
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
    crossExResult,
    exdivArbResult,
    capYtResult,
    fundingArbResult,
    tokenRegimeResult,
    crowdsecResult,
    dexResult,
    mevResult,
    apyxResult,
    fundingbookResult,
    marketResult,
    newsResult,
  ] = await Promise.all([
    collectors.asset
      ? runBounded(async sig => {
          let lastMismatch = '资产账本来源代际不一致';
          for (let attempt = 0; attempt < ASSET_CONSISTENCY_MAX_ATTEMPTS; attempt += 1) {
            if (sig.aborted) throw new Error('采集已中止');
            const triple = collectors.asset!.dailyReportSnapshot
              ? await collectors.asset!.dailyReportSnapshot()
              : await Promise.all([
                  collectors.asset!.state(),
                  collectors.asset!.ledger(),
                  collectors.asset!.dailyChanges(),
                ]).then(([state, ledger, dailyChanges]) => ({ state, ledger, dailyChanges }));
            const identity = verifyAssetSnapshotIdentity(triple.state, triple.ledger, triple.dailyChanges);
            if (identity.ok) return triple;
            lastMismatch = identity.reason;
          }
          throw new Error(`${lastMismatch}（已重读 ${ASSET_CONSISTENCY_MAX_ATTEMPTS} 次仍不一致）`);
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
    collectors.crossEx ? runBounded(() => collectors.crossEx!(), totalSignal) : Promise.resolve(null),
    collectors.exdivArb ? runBounded(() => collectors.exdivArb!(), totalSignal) : Promise.resolve(null),
    collectors.capYt ? runBounded(() => collectors.capYt!(), totalSignal) : Promise.resolve(null),
    collectors.fundingArb ? runBounded(() => collectors.fundingArb!(), totalSignal) : Promise.resolve(null),
    collectors.tokenRegime ? runBounded(() => collectors.tokenRegime!(), totalSignal) : Promise.resolve(null),
    collectors.crowdsec ? runBounded(() => collectors.crowdsec!(), totalSignal) : Promise.resolve(null),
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
    if (netWorth.status === 'unavailable') {
      recordSource('asset', '资产账本与净值日变动', 'unavailable', netWorth.error ?? '资产账本来源代际不一致');
    } else if (netWorth.status === 'not_imported') {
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

  // 3. Strategy & monitor modules
  const strategyEntries: readonly [string, string, typeof dualLegResult, string?][] = [
    ['dualLeg', '双腿与原生跨所（原油/海力士/金油）', dualLegResult],
    ['options', '期权与 IV 监控', optionsResult],
    ['crossEx', 'CrossEx KORU', crossExResult, '/api/crossex/state'],
    ['exdivArb', '除息套利', exdivArbResult],
    ['capYt', 'Cap Pendle YT-stcUSD', capYtResult],
    ['fundingArb', '跨所资金费套利', fundingArbResult],
    ['tokenRegime', '币种阶段研判', tokenRegimeResult],
    ['crowdsec', 'CrowdSec 拦截统计', crowdsecResult],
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
    // Keep privacy-safe oil recentEntries tuples ([time, amount]) outside boundJson's 5.5 KB budget
    // so delta.ts can compute exact inter-report ledger PnL without evicting rules/native (#229).
    let rawForBound: unknown = result.value;
    let savedOilRecentEntries: [number, number][] | null = null;
    if (key === 'dualLeg' && isObj(result.value) && isObj(result.value.pnl) && Array.isArray(result.value.pnl.recentEntries)) {
      const entriesRaw = result.value.pnl.recentEntries;
      const parsed: [number, number][] = [];
      let allValid = entriesRaw.length <= 50;
      if (allValid) {
        for (const item of entriesRaw) {
          if (!Array.isArray(item) || item.length !== 2) { allValid = false; break; }
          const t = num(item[0]);
          const a = num(item[1]);
          if (t === null || a === null) { allValid = false; break; }
          parsed.push([t, a]);
        }
      }
      if (allValid) savedOilRecentEntries = parsed;
      const { recentEntries: _omit, ...pnlRest } = result.value.pnl;
      rawForBound = { ...result.value, pnl: pnlRest };
    }
    const bounded = boundJson(rawForBound, key === 'dex' ? 9_000 : 5_500);
    if (!bounded) {
      recordSource(key, label, 'degraded', '返回内容为空');
      continue;
    }
    const masked = redactor(bounded, redactPath ?? '') as Record<string, unknown>;
    if (key === 'dualLeg' && savedOilRecentEntries !== null && isObj(masked.pnl)) {
      masked.pnl = { ...masked.pnl, recentEntries: savedOilRecentEntries };
    }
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
  const executionReview = redactor(buildExecutionReview(strategies), '/api/varlighter/review') as DailyReportExecutionReviewItem[];
  const pnlAttribution = redactor(buildPnlAttribution(strategies), '/api/varlighter/pnl') as DailyReportStrategyPnlItem[];
  const strategyOverview = redactor(buildStrategyOverview(maskedSources, strategies, executionReview), '/api/varlighter/overview') as DailyReportStrategyOverviewItem[];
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
    ...(strategyOverview.length > 0 ? { strategyOverview } : {}),
    ...(pnlAttribution.length > 0 ? { pnlAttribution } : {}),
    ...(executionReview.length > 0 ? { executionReview } : {}),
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
