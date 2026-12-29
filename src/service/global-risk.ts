// 全平台总览驾驶舱与跨策略风控聚合（只读，0 阻塞外网请求，docs/global-risk.md）：
// - 全读本地内存快照、SQLite 账本与只读缓存（asset.ledger / dailyChanges / cachedPositions / 各策略 stateView）
// - 任一子源缺失或报错独立隔离并如实标记 dataQuality.partial / missingSources，绝不把缺失数据当成零风险（L228）
// - 严禁返回凭据、原始账户 UID、私钥或未脱敏敏感路径
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { computeGateRiskPct, type GateMarginCacheItem } from './gate-margin-cache.ts';
import { fxRateForCoin, isLegacyVenue, legacyKoruPair, legacyKoruSymbol, parsePairConfig, parseSymbolInfo } from '../crossex/pair.ts';
import { crossExContract, entryIdentity } from '../crossex/entry-identity.ts';
import type { Account } from '../crossex/types.ts';
import { PERPETUAL_STALE_MS, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { matchedPairPositions } from '../crossex/guards.ts';
import type { KillSwitchEvent } from './kill-switch.ts';

export type RiskLevel = 'normal' | 'warn' | 'danger';
export type StrategyRunState = 'running' | 'paused' | 'stopped' | 'error' | 'attention' | 'idle';

export interface AssetOverviewSummary {
  available: boolean;
  imported: boolean;
  dataKind: 'personal' | 'example' | null;
  totalUsd: number | null;
  adjustedUsd: number | null;
  dailyChangeUsd: number | null;
  dailyChangePct: number | null;
  dailyChangeDate: string | null;
  stale: boolean;
  missingValues: number;
  partial: boolean;
  lastSyncAt: string | null;
  staleReason: string | null;
  error: string | null;
}

export interface StrategyHealthItem {
  key: string;
  label: string;
  href: string;
  enabled: boolean;
  state: StrategyRunState;
  level: RiskLevel;
  activeCount: number;
  attentionCount: number;
  pendingCount: number;
  summary: string;
  canKillSwitch: boolean;
  /** simulated: shadow/observe/paper with no live leftovers; kept in the list but out of every count and level. */
  simulated?: boolean;
}

export interface StrategyHealthSummary {
  totalEnabled: number;
  running: number;
  paused: number;
  stopped: number;
  error: number;
  attention: number;
  idle: number;
  attentionTotal: number;
  pendingTotal: number;
  /** Modules in shadow/observe/paper mode, shown greyed and left out of the counts above. */
  simulated: number;
}

export interface SymbolExposureItem {
  symbol: string;
  longNotionalUsd: number;
  shortNotionalUsd: number;
  netDeltaUsd: number;
  grossNotionalUsd: number;
  hedgeRatioPct: number | null;
  sources: string[];
  level: RiskLevel;
  /** Net of legs the user marked as manual: counted in netDeltaUsd, left out of level. */
  manualNetUsd: number;
  partial?: boolean;
}

export interface VenueMarginItem {
  venue: string;
  source: string;
  equityUsd: number | null;
  availableUsd: number | null;
  initialMarginUsd: number | null;
  maintMarginUsd: number | null;
  marginUsagePct: number | null;
  maintMarginRatePct: number | null;
  marginGuarded: boolean;
  level: RiskLevel;
  stale: boolean;
  error: string | null;
  accountMode?: string | null;
  reuseSource?: string | null;
  uidMasked?: string | null;
  permissionDenied?: boolean;
}

export interface DefiHealthItem {
  protocol: string;
  market: string;
  collateralUsd: number | null;
  debtUsd: number | null;
  currentLtvPct: number | null;
  projectedLtvPct: number | null;
  lltvPct: number | null;
  healthFactor: number | null;
  oracleSkew: boolean;
  level: RiskLevel;
  stale: boolean;
  note: string | null;
}

export interface CrossStrategyRiskSummary {
  level: RiskLevel;
  totalGrossNotionalUsd: number;
  totalNetDeltaUsd: number;
  symbolExposures: SymbolExposureItem[];
  venueMargins: VenueMarginItem[];
  defiHealth: DefiHealthItem[];
  dataQuality: {
    partial: boolean;
    missingSources: string[];
    note: string | null;
  };
}

export interface UnackedAlertOverviewItem {
  id: number;
  createdAt: number;
  severity: 'P0' | 'P1' | 'P2';
  category: string | null;
  title: string;
  text: string;
}

export interface AlertsOverviewSummary {
  available: boolean;
  unackedCounts: { total: number; p0: number; p1: number };
  recentUnacked: UnackedAlertOverviewItem[];
  quietActive: boolean;
  quietUntil: number | null;
}

export interface L205ConflictItem {
  kind: 'overlap' | 'provider_fault' | 'quota_exceeded' | 'other';
  venue: string;
  accountMasked: string | null;
  symbol: string;
  modules: string[];
  reason: string;
}

export interface L205OverviewSummary {
  available: boolean;
  updatedAt: number | null;
  failClosed: boolean;
  degradedProviderCount: number;
  providerCount: number;
  claimCount: number;
  conflictCount: number;
  quotaCount: number;
  activeReservationCount: number;
  conflicts: L205ConflictItem[];
}

export interface KillSwitchOverviewSummary {
  available: boolean;
  inProgress: boolean;
  lastEvent: KillSwitchEvent | null;
  recentEvents: KillSwitchEvent[];
  storeError: string | null;
}

export interface GlobalRiskOverview {
  generatedAt: number;
  overallLevel: RiskLevel;
  asset: AssetOverviewSummary;
  strategySummary: StrategyHealthSummary;
  strategies: StrategyHealthItem[];
  risk: CrossStrategyRiskSummary;
  alerts: AlertsOverviewSummary;
  l205: L205OverviewSummary;
  killSwitch: KillSwitchOverviewSummary;
}

export interface GlobalRiskCollectors {
  now?: () => number;
  asset?: {
    ledger(): Promise<unknown>;
    dailyChanges(): Promise<unknown>;
    cachedPositions?(): Promise<unknown>;
    overviewSnapshot?(): Promise<{ ledger: unknown; dailyChanges: unknown }>;
    cachedOverviewPositions?(): Promise<unknown>;
  } | null;
  oilState?: () => unknown;
  oilRules?: () => unknown;
  hynixState?: () => unknown;
  goldoilState?: () => unknown;
  nativeState?: () => unknown;
  apyx?: {
    view?(): unknown;
    execState?: () => unknown;
    execError?: () => string | null;
    flashLoopState?: () => unknown;
    flashLoopError?: () => string | null;
  } | null;
  crossExState?: () => unknown;
  crossExAccount?: () => Account | null;
  perpetualQuotes?: () => readonly PerpetualQuote[];
  fourLeg?: () => import('../exdiv-arb/bitget-koru/types.ts').FourLegOverview | null;
  exdivArb?: {
    state(): unknown;
    degradedReason?: () => string | null;
  } | null;
  options?: {
    running(): boolean;
    state(): unknown;
  } | null;
  mevState?: () => unknown;
  fundingbookState?: () => unknown;
  dexRead?: ((signal: AbortSignal) => Promise<unknown>) | null;
  monitorStatus?: () => unknown;
  capYtView?: () => unknown;
  fundingArbState?: () => unknown;
  tokenRegimeState?: () => unknown;
  alerts?: {
    unacked(limit: number): unknown;
    policyView(): unknown;
  } | null;
  gateMargins?: () => { items: GateMarginCacheItem[] };
  nativeGateUidHash?: () => string | null;
  readL205?: (() => unknown) | null;
  killSwitchSnapshot?: (limit: number) => KillSwitchOverviewSummary;
}

type JsonObj = Record<string, unknown>;
const isObj = (v: unknown): v is JsonObj => v !== null && typeof v === 'object' && !Array.isArray(v);
const numOrNull = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
};
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const boolOrNull = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

function scaleRawBigInt(raw: unknown, decimals: number): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const val = BigInt(trimmed);
    const scale = 10n ** BigInt(decimals);
    const whole = Number(val / scale);
    const frac = Number(val % scale) / Number(scale);
    const out = whole + frac;
    return Number.isFinite(out) ? out : null;
  } catch {
    return null;
  }
}

function extractExDivAutoRules(raw: unknown): JsonObj[] {
  if (!isObj(raw)) return [];
  const rules: JsonObj[] = [];
  const seen = new Set<string>();
  const pushRule = (r: JsonObj) => {
    const id = strOrNull(r.eventId);
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    rules.push(r);
  };
  if (Array.isArray(raw.events)) {
    for (const row of raw.events) {
      if (isObj(row) && isObj(row.autoRule)) pushRule(row.autoRule);
    }
  }
  if (Array.isArray(raw.autoRules)) {
    for (const r of raw.autoRules) {
      if (isObj(r)) pushRule(r);
    }
  }
  return rules;
}

function remainingDexLiveLegNotional(leg: JsonObj): number | null {
  const qty = numOrNull(leg.qty);
  const entryQuote = numOrNull(leg.entryQuote);
  if (qty !== null && qty > 0 && entryQuote !== null && entryQuote > 0) {
    const exitQty = Math.max(0, numOrNull(leg.exitQty) ?? 0);
    const remRatio = Math.max(0, qty - exitQty) / qty;
    return Math.abs(entryQuote) * remRatio;
  }
  return null;
}

const SECRET_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}|(["']?(?:api[_-]?key|secret(?:Base32)?|token|passphrase|password)["']?\s*[=:]\s*["']?)[^\s,;'"&}]+/gi;

function cleanText(value: unknown, maxLen = 140): string | null {
  const s = value instanceof Error ? value.message : strOrNull(value);
  if (!s) return null;
  const scrubbed = s.replace(SECRET_RE, (_m, bearer: string | undefined, kv: string | undefined) => (
    bearer ? `${bearer}[REDACTED]` : `${kv ?? ''}[REDACTED]`
  ));
  const redacted = redactClientAddresses(redactDiagnostic(scrubbed)).replace(/\s+/g, ' ').trim();
  if (!redacted) return null;
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1)}…` : redacted;
}

const LEVEL_RANK: Record<RiskLevel, number> = { normal: 0, warn: 1, danger: 2 };
export function worstLevel(...levels: readonly RiskLevel[]): RiskLevel {
  let best: RiskLevel = 'normal';
  for (const lv of levels) {
    if (LEVEL_RANK[lv] > LEVEL_RANK[best]) best = lv;
  }
  return best;
}

export function normalizeSymbolBase(raw: string): string {
  let s = raw.trim().toUpperCase();
  if (!s) return 'UNKNOWN';
  if (s.includes(':')) s = s.slice(s.indexOf(':') + 1);
  // 期权合约如 BTC-27MAR26-90000-C -> BTC
  const optMatch = /^([A-Z0-9]+)-\d{1,2}[A-Z]{3}\d{2}-\d+-[CP]$/i.exec(s);
  if (optMatch) return optMatch[1]!.toUpperCase();
  s = s.replace(/[-_/](?:USDT|USDC|USDG|USD1|FDUSD|USD|PERP|SWAP).*$/i, '');
  s = s.replace(/^([A-Z0-9]{2,16})[-_/](?:BTC|ETH|EUR|GBP|JPY|KRW|AUD|CAD|CHF|SGD|HKD)(?:[-_/].*)?$/i, '$1');
  s = s.replace(/(?:USDT|USDC|USDG|USD1|FDUSD|PERP)$/i, '');
  if (s.endsWith('USD') && s.length > 3 && !/^(?:APX|APY|CRV|FD|PY|RL|LIS|GHO|MK|DE|US|SUS|[A-Z])USD$/i.test(s)) {
    s = s.slice(0, -3);
  }
  return s || raw.trim().toUpperCase();
}

const USD_EQUIVALENT_CURRENCIES = new Set(['USD', 'USDT', 'USDC', 'USDG', 'USD1', 'FDUSD', 'PYUSD', 'BUSD', 'DAI']);
const isUsdEquivalentCurrency = (ccy: string | null): boolean =>
  ccy !== null && USD_EQUIVALENT_CURRENCIES.has(ccy.trim().toUpperCase());

function resolveAssetPositionUsdNotional(
  position: JsonObj,
  sym: string,
): { ok: true; usd: number } | { ok: false } | null {
  const notional = numOrNull(position.notional);
  const notionalCcy = strOrNull(position.notionalCurrency);
  const qty = numOrNull(position.quantity) ?? numOrNull(position.qty) ?? numOrNull(position.size);
  const qtyUnit = strOrNull(position.quantityUnit);
  const contractSizeRaw = numOrNull(position.contractSize);
  const contractSize = contractSizeRaw !== null && Number.isFinite(contractSizeRaw) && contractSizeRaw > 0 ? contractSizeRaw : 1;
  const markPrice = numOrNull(position.markPrice);
  const priceCcy = strOrNull(position.priceCurrency);

  if (notionalCcy === null || isUsdEquivalentCurrency(notionalCcy)) {
    if (notional !== null && Number.isFinite(notional)) {
      return { ok: true, usd: Math.abs(notional) };
    }
    if (qty !== null && Number.isFinite(qty)) {
      if (qtyUnit !== null && isUsdEquivalentCurrency(qtyUnit)) {
        return { ok: true, usd: Math.abs(qty) * contractSize };
      }
      if (markPrice !== null && Number.isFinite(markPrice) && markPrice > 0 && (priceCcy === null || isUsdEquivalentCurrency(priceCcy))) {
        return { ok: true, usd: Math.abs(qty) * contractSize * markPrice };
      }
      if (Math.abs(qty) > 0) return { ok: false };
    }
    return null;
  }

  // 非 USD 名义币种（如 Bybit inverse 反向合约 notionalCurrency='BTC'/'XRP'）：
  // 1) 若 quantityUnit 为 USD（Bybit inverse quantity 存 USD 面值张数），按 |quantity| * contractSize 取 USD 名义额；
  // 2) 否则若具备 USD 计价 markPrice，按币本位数量 × USD markPrice 折算；
  // 3) 无法折算时返回 { ok: false } 由调用方执行 exposure.markMissing(sym)（L228）。
  if (qty !== null && Number.isFinite(qty) && qtyUnit !== null && isUsdEquivalentCurrency(qtyUnit)) {
    return { ok: true, usd: Math.abs(qty) * contractSize };
  }
  const hasUsdMark = markPrice !== null && Number.isFinite(markPrice) && markPrice > 0 && (priceCcy === null || isUsdEquivalentCurrency(priceCcy));
  if (hasUsdMark) {
    if (notional !== null && Number.isFinite(notional) && (qtyUnit === null || notionalCcy.toUpperCase() === normalizeSymbolBase(sym))) {
      return { ok: true, usd: Math.abs(notional) * markPrice! };
    }
    if (qty !== null && Number.isFinite(qty) && qtyUnit !== null && qtyUnit.toUpperCase() === notionalCcy.toUpperCase()) {
      return { ok: true, usd: Math.abs(qty) * contractSize * markPrice! };
    }
  }
  if ((notional !== null && Math.abs(notional) > 0) || (qty !== null && Math.abs(qty) > 0)) {
    return { ok: false };
  }
  return null;
}

const ASSET_STALE_MS = 2 * 3_600_000;
const PORTFOLIO_STALE_MS = 90_000;
const CROSSEX_PRICE_FRESH_MS = 30 * 60_000;
const DEX_OVERVIEW_TIMEOUT_MS = 1_500;
const UNHEDGED_WARN_USD = 25_000;
const UNHEDGED_DANGER_USD = 100_000;

function isFreshTimestamp(ts: number | null, now: number, maxAgeMs: number): boolean {
  return ts !== null && ts <= now && now - ts <= maxAgeMs;
}

interface AssetPositionRow {
  exchange: string;
  scope: string | null;
  position: JsonObj;
  liveAt: number | null;
}

function assetPositionRows(raw: unknown, now: number, missing: string[]): AssetPositionRow[] {
  if (!isObj(raw) || !Array.isArray(raw.exchanges)) return [];
  const rows = new Map<string, AssetPositionRow>();
  for (const ex of raw.exchanges.filter(isObj)) {
    const exchange = strOrNull(ex.id) ?? 'exchange';
    const accounts = Array.isArray(ex.accounts) ? ex.accounts.filter(isObj) : [];
    for (const [index, acc] of accounts.entries()) {
      if (acc.configured !== true) continue;
      const scopes = Array.isArray(acc.scopes) ? acc.scopes.filter(isObj) : [];
      for (const [scopeIndex, sc] of scopes.entries()) {
        if (sc.status === 'unsupported' || sc.status === 'unconfigured') continue;
        if (sc.status !== 'live' && sc.status !== 'stale') {
          missing.push(sc.status === 'loading' ? '资产持仓未采集' : '资产持仓读取失败');
          continue;
        }
        const fetchedAt = Date.parse(strOrNull(sc.fetchedAt) ?? '');
        const live = sc.status === 'live' && fetchedAt <= now && now - fetchedAt < PORTFOLIO_STALE_MS;
        if (!live) {
          const time = Number.isFinite(fetchedAt) ? new Date(fetchedAt).toISOString() : '来源时间未知';
          missing.push(`资产持仓陈旧（${time}）`);
        }
        const scope = strOrNull(sc.id);
        const positions = Array.isArray(sc.positions) ? sc.positions.filter(isObj) : [];
        for (const position of positions) {
          const contract = strOrNull(position.instrumentId) ?? strOrNull(position.symbol);
          if (!contract) continue;
          // Only the local key includes the account. Never send it in source tags or diagnostics.
          const key = JSON.stringify([exchange, strOrNull(acc.id) ?? index, scope ?? scopeIndex, contract, position.side]);
          if (!rows.has(key) || live && rows.get(key)?.liveAt === null) {
            rows.set(key, { exchange, scope, position, liveAt: live ? fetchedAt : null });
          }
        }
      }
    }
  }
  return [...rows.values()];
}

function crossExOwned(raw: JsonObj) {
  const quantities: Record<string, string> = {};
  const bySymbol = isObj(raw.ownedBySymbol) ? raw.ownedBySymbol : {};
  for (const [symbol, value] of Object.entries(bySymbol)) {
    if (parseSymbolInfo(symbol) && numOrNull(value) !== null) quantities[symbol] = String(value);
  }
  if (isObj(raw.owned)) {
    for (const [venue, value] of Object.entries(raw.owned)) {
      if (isLegacyVenue(venue) && numOrNull(value) !== null) quantities[legacyKoruSymbol(venue)] = String(value);
    }
  }
  const legs = Object.entries(quantities).flatMap(([symbol, value]) => {
    const qty = Number(value);
    return qty === 0 ? [] : [{ ...parseSymbolInfo(symbol)!, qty }];
  });
  if (!legs.length) return { legs, residual: false };
  // The service also checks fills for incomplete notional hedges. Older snapshots carry only quantities.
  if (typeof raw.residualOwned === 'boolean') return { legs, residual: raw.residualOwned };
  try {
    const pair = raw.activePair ? parsePairConfig(raw.activePair)
      : legacyKoruPair(legs.some(leg => leg.venue === 'OKX') ? 'OKX' : 'BINANCE');
    return { legs, residual: !matchedPairPositions(quantities, pair) };
  } catch {
    return { legs, residual: true };
  }
}

function resolveCrossExPrices(
  raw: JsonObj, job: JsonObj | null, assets: AssetPositionRow[], now: number,
  legs: ReturnType<typeof crossExOwned>['legs'], collectors: GlobalRiskCollectors,
) {
  const prices = new Map<string, { price: number; at: number }>();
  // latestAccount verifies the current binding on disk. Never attach the account to the public snapshot.
  const live = safeSync(collectors.crossExAccount);
  const account = live && live.uid === raw.accountUid && isFreshTimestamp(live.at, now, PORTFOLIO_STALE_MS)
    ? live : isObj(raw.account) ? raw.account : null;
  const rates = isObj(raw.quoteRates) ? raw.quoteRates : account;
  const ratesAt = numOrNull(rates?.at);
  const assetPrices = isObj(rates?.assetPrices) && isFreshTimestamp(ratesAt, now, CROSSEX_PRICE_FRESH_MS)
    ? rates.assetPrices as Record<string, string> : undefined;
  const record = (venue: unknown, symbol: unknown, px: unknown, time: unknown) => {
    const v = strOrNull(venue)?.toUpperCase();
    const info = parseSymbolInfo(symbol ?? (isLegacyVenue(v) ? legacyKoruSymbol(v) : null));
    const at = numOrNull(time);
    const price = numOrNull(px);
    if (!info || v !== info.venue || price === null || price <= 0 || at === null
      || !isFreshTimestamp(at, now, CROSSEX_PRICE_FRESH_MS) || (prices.get(info.symbol)?.at ?? -Infinity) >= at) return;
    const rate = numOrNull(fxRateForCoin(info.quote, assetPrices));
    if (rate !== null && rate > 0) prices.set(info.symbol, { price: price * rate, at });
  };
  const positionPrice = (pos: JsonObj) => {
    const mark = numOrNull(pos.markPrice);
    if (mark !== null && mark > 0) return mark;
    const qty = numOrNull(pos.qty) ?? numOrNull(pos.quantity) ?? numOrNull(pos.size);
    const amount = numOrNull(pos.notional);
    return qty && amount ? Math.abs(amount / qty) : null;
  };

  // Extract only a price, never the whole shared account's position amount (L205).
  if (account) {
    if (isObj(account.positionDetailsBySymbol)) {
      for (const [symbol, pos] of Object.entries(account.positionDetailsBySymbol)) {
        if (isObj(pos)) record(parseSymbolInfo(symbol)?.venue, symbol, positionPrice(pos), account.at);
      }
    }
    if (isObj(account.positionDetails)) {
      for (const [venue, pos] of Object.entries(account.positionDetails)) {
        if (isObj(pos)) record(venue, pos.symbol, positionPrice(pos), account.at);
      }
    }
  }
  // liveQuotes already drops disconnected shards. Match the native contract just as the spread page does.
  const quotes = safeSync(collectors.perpetualQuotes) ?? [];
  for (const leg of legs) {
    const exchange = leg.venue.toLowerCase();
    for (const q of quotes) {
      if (q.exchange !== exchange || (q.base !== leg.base && q.base !== 'EQUITY:' + leg.base)
        || q.multiplier !== 1 || q.contractKind === 'quanto' || q.comparable === false || !q.identitySource?.trim()
        || q.delisting || (q.delistingAt ?? 0) > 0 || crossExContract(q, leg.base, leg.venue) !== leg.symbol) continue;
      const evidence = q.equityEvidence;
      if (!evidence?.mark?.ambiguous && q.mark !== null && Number.isFinite(q.mark) && q.mark > 0 && isFreshTimestamp(q.markAt ?? null, now, PERPETUAL_STALE_MS)) {
        record(leg.venue, leg.symbol, q.mark, q.markAt);
      } else if (!evidence?.bid?.ambiguous && !evidence?.ask?.ambiguous
        && q.bid !== null && q.ask !== null && q.bid > 0 && q.ask >= q.bid
        && isFreshTimestamp(q.bidAskAt ?? null, now, PERPETUAL_STALE_MS)) {
        record(leg.venue, leg.symbol, (q.bid + q.ask) / 2, q.bidAskAt);
      }
    }
  }
  if (isObj(raw.market)) {
    for (const q of [raw.market.gate, raw.market.short]) {
      if (!isObj(q)) continue;
      record(q.venue, q.symbol, q.mark, q.markAt ?? q.at);
      const bid = numOrNull(q.bid), ask = numOrNull(q.ask);
      if (bid && bid > 0 && ask && ask > 0) record(q.venue, q.symbol, (bid + ask) / 2, q.at);
    }
  }
  if (job) {
    if (Array.isArray(job.lastOrders)) {
      for (const o of job.lastOrders.filter(isObj)) record(o.venue, o.symbol, o.average ?? o.price, o.at);
    }
    // pendingHedge.startedAt 是恢复补对冲的时间。原成交均价仅沿用 lastOrders 的原始时间。
    for (const o of [job.pending, job.ioc]) {
      if (isObj(o)) record(o.venue, o.symbol, o.price, o.at);
    }
  }

  // An external account may supply a matching live contract's price, never a different venue or quote.
  for (const { exchange, position: p, liveAt } of assets) {
    if (liveAt === null) continue;
    const contract = strOrNull(p.instrumentId) ?? strOrNull(p.symbol);
    for (const leg of legs) {
      // A normalized base/quote loses the product (e.g. OKX USDC SWAP vs X-Perps).
      if (leg.venue !== exchange.toUpperCase() || leg.venue === 'HYPERLIQUID'
        || entryIdentity(leg.venue, leg.base, leg.quote)?.native !== contract) continue;
      if (p.priceCurrency && p.priceCurrency !== leg.quote) continue;
      const size = numOrNull(p.contractSize);
      if ((numOrNull(p.markPrice) ?? 0) <= 0 && (p.notionalCurrency && p.notionalCurrency !== leg.quote
        || size !== null && size !== 1)) continue;
      record(leg.venue, leg.symbol, positionPrice(p), liveAt);
    }
  }
  return { prices, assetPrices };
}

function safeSync<T>(fn: (() => T) | undefined, onError?: (err: string) => void): T | null {
  if (!fn) return null;
  try { return fn(); } catch (error) {
    onError?.(cleanText(error, 120) ?? '读取失败');
    return null;
  }
}

async function boundedDexRead(
  dexRead: (signal: AbortSignal) => Promise<unknown>,
  parentSignal?: AbortSignal,
): Promise<{ data: unknown; error: string | null }> {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal?.aborted) return { data: null, error: '请求已取消' };
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ data: null; error: string }>(resolve => {
    timer = setTimeout(() => {
      ctrl.abort();
      resolve({ data: null, error: 'DEX 状态读取超时' });
    }, DEX_OVERVIEW_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const run = Promise.resolve()
      .then(() => dexRead(ctrl.signal))
      .then(data => ({ data, error: null as string | null }))
      .catch(error => ({ data: null, error: cleanText(error, 120) ?? 'DEX 状态不可用' }));
    return await Promise.race([run, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

interface ExposureBucket {
  symbol: string;
  longUsd: number;
  shortUsd: number;
  manualLongUsd: number;
  manualShortUsd: number;
  sources: Set<string>;
}

function createExposureAccumulator() {
  const buckets = new Map<string, ExposureBucket>();
  const seenVenueSide = new Set<string>();
  // Keep known amounts visible. A missing mark is not evidence that a matched hedge disappeared.
  const missing = new Map<string, number>();
  const markMissing = (symbol: string, matchedNet = 0) => missing.set(normalizeSymbolBase(symbol), matchedNet);

  const addLeg = (
    rawSymbol: string | null,
    side: 'long' | 'short',
    notionalUsd: number | null,
    sourceTag: string,
    venueKey?: string,
    manual = false,
  ): void => {
    if (!rawSymbol || notionalUsd === null || !Number.isFinite(notionalUsd) || Math.abs(notionalUsd) < 0.01) return;
    const base = normalizeSymbolBase(rawSymbol);
    const absVal = Math.abs(notionalUsd);
    let bucket = buckets.get(base);
    if (!bucket) {
      bucket = { symbol: base, longUsd: 0, shortUsd: 0, manualLongUsd: 0, manualShortUsd: 0, sources: new Set<string>() };
      buckets.set(base, bucket);
    }
    if (side === 'long') bucket.longUsd += absVal;
    else bucket.shortUsd += absVal;
    if (manual && side === 'long') bucket.manualLongUsd += absVal;
    else if (manual) bucket.manualShortUsd += absVal;
    bucket.sources.add(sourceTag);
    if (venueKey) seenVenueSide.add(`${venueKey.toLowerCase()}:${base}:${side}`);
  };

  const hasVenueSide = (venueKey: string, rawSymbol: string, side: 'long' | 'short'): boolean => {
    const base = normalizeSymbolBase(rawSymbol);
    return seenVenueSide.has(`${venueKey.toLowerCase()}:${base}:${side}`);
  };

  const finalize = (): {
    totalGrossNotionalUsd: number;
    totalNetDeltaUsd: number;
    symbolExposures: SymbolExposureItem[];
    level: RiskLevel;
  } => {
    let totalGross = 0;
    let totalNet = 0;
    let exposureLevel: RiskLevel = 'normal';
    const items: SymbolExposureItem[] = [];
    for (const b of buckets.values()) {
      const longUsd = round2(b.longUsd);
      const shortUsd = round2(b.shortUsd);
      const gross = round2(longUsd + shortUsd);
      const net = round2(longUsd - shortUsd);
      totalGross += gross;
      totalNet += net;
      const maxSide = Math.max(longUsd, shortUsd);
      const minSide = Math.min(longUsd, shortUsd);
      const hedgeRatioPct = maxSide > 0 && minSide > 0 ? round2((minSide / maxSide) * 100) : null;
      // Manual legs stay in the net figure but do not raise the level: the level is for strategy residue.
      const manualNet = round2(b.manualLongUsd - b.manualShortUsd);
      const partial = missing.has(b.symbol);
      const strategyNet = Math.abs(round2(net - manualNet - (missing.get(b.symbol) ?? 0)));
      let level: RiskLevel = partial ? 'warn' : 'normal';
      if (strategyNet >= UNHEDGED_DANGER_USD) level = 'danger';
      else if (strategyNet >= UNHEDGED_WARN_USD) level = 'warn';
      exposureLevel = worstLevel(exposureLevel, level);
      items.push({
        symbol: b.symbol,
        longNotionalUsd: longUsd,
        shortNotionalUsd: shortUsd,
        netDeltaUsd: net,
        grossNotionalUsd: gross,
        hedgeRatioPct: partial ? null : hedgeRatioPct,
        ...(partial ? { partial } : {}),
        sources: [...b.sources].sort().slice(0, 8),
        level,
        manualNetUsd: manualNet,
      });
    }
    items.sort((a, b) => Math.abs(b.netDeltaUsd) - Math.abs(a.netDeltaUsd) || b.grossNotionalUsd - a.grossNotionalUsd);
    return {
      totalGrossNotionalUsd: round2(totalGross),
      totalNetDeltaUsd: round2(totalNet),
      symbolExposures: items.slice(0, 30),
      level: exposureLevel,
    };
  };

  return { addLeg, hasVenueSide, markMissing, finalize };
}

function classifyMarginLevel(
  marginUsagePct: number | null,
  maintMarginRatePct: number | null,
  marginGuarded: boolean,
  stale: boolean,
  error: string | null,
): RiskLevel {
  if (marginGuarded || error) return 'danger';
  if ((maintMarginRatePct !== null && maintMarginRatePct >= 75) || (marginUsagePct !== null && marginUsagePct >= 85)) {
    return 'danger';
  }
  if (stale || (maintMarginRatePct !== null && maintMarginRatePct >= 55) || (marginUsagePct !== null && marginUsagePct >= 70)) {
    return 'warn';
  }
  return 'normal';
}

function gatePoolSnapshot(native: VenueMarginItem, cache: VenueMarginItem): VenueMarginItem {
  // Keep one coherent balance and its ratios. A stale poll cannot override a healthy fresh sample.
  if (!native.error && !cache.error && !cache.permissionDenied && native.stale !== cache.stale) {
    const fresh = native.stale ? cache : native;
    if (fresh.marginUsagePct !== null || fresh.maintMarginRatePct !== null) return fresh;
  }
  if (native.level !== cache.level) return LEVEL_RANK[native.level] > LEVEL_RANK[cache.level] ? native : cache;
  const peak = (item: VenueMarginItem) => Math.max(item.marginUsagePct ?? -1, item.maintMarginRatePct ?? -1);
  if (peak(cache) !== peak(native)) return peak(cache) > peak(native) ? cache : native;
  return (cache.maintMarginRatePct ?? -1) > (native.maintMarginRatePct ?? -1) ? cache : native;
}

function parseHealthFactor1e4(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw < 1e9) {
    return round4(raw / 10_000);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const digits = raw.trim();
    // 极大值（如无借款时的 uint256.max）视作无借款风险，避免展示天文数字
    if (digits.length > 9) return null;
    const n = Number(digits);
    if (Number.isFinite(n) && n > 0 && n < 1e9) return round4(n / 10_000);
  }
  return null;
}

function isAcknowledgedAttentionJob(job: JsonObj): boolean {
  return typeof job.acknowledgedAt === 'number'
    && Number.isFinite(job.acknowledgedAt)
    && job.acknowledgedAt > 0
    && job.locked === false
    && job.strategyPending === false;
}

function countJobs(rawJobs: unknown): { active: number; attention: number; failed: number } {
  const jobs = Array.isArray(rawJobs) ? rawJobs.filter(isObj) : [];
  let active = 0;
  let attention = 0;
  let failed = 0;
  for (const job of jobs) {
    const st = String(job.status ?? '').toLowerCase();
    if (st === 'attention') {
      if (!isAcknowledgedAttentionJob(job)) attention += 1;
    }
    else if (st === 'failed') failed += 1;
    else if (st === 'accepted' || st === 'running' || st === 'stopping' || st === 'recovering') active += 1;
  }
  return { active, attention, failed };
}

export function normalizeL205View(raw: unknown): L205OverviewSummary {
  const hasContract = isObj(raw) && (
    Array.isArray(raw.conflicts)
    || Array.isArray(raw.claims)
    || Array.isArray(raw.providers)
    || typeof raw.failClosed === 'boolean'
  );
  if (!hasContract) {
    return {
      available: false,
      updatedAt: null,
      failClosed: false,
      degradedProviderCount: 0,
      providerCount: 0,
      claimCount: 0,
      conflictCount: 0,
      quotaCount: 0,
      activeReservationCount: 0,
      conflicts: [],
    };
  }
  const providers = Array.isArray(raw.providers) ? raw.providers.filter(isObj) : [];
  const degradedProviderCount = providers.filter(p => p.status !== 'ok').length;
  const claims = Array.isArray(raw.claims) ? raw.claims : [];
  const quotas = Array.isArray(raw.quotas) ? raw.quotas : [];
  const rawConflicts = Array.isArray(raw.conflicts) ? raw.conflicts.filter(isObj) : [];
  const conflicts: L205ConflictItem[] = rawConflicts.slice(0, 12).map(c => {
    const rawKind = strOrNull(c.kind);
    const kind: L205ConflictItem['kind'] = (
      rawKind === 'overlap' || rawKind === 'provider_fault' || rawKind === 'quota_exceeded'
    ) ? rawKind : 'other';
    return {
      kind,
      venue: strOrNull(c.venue) ?? 'unknown',
      accountMasked: strOrNull(c.accountMasked),
      symbol: strOrNull(c.symbol) ?? 'UNKNOWN',
      modules: Array.isArray(c.modules)
        ? c.modules.filter((m): m is string => typeof m === 'string').slice(0, 6)
        : [strOrNull(c.ownerModule), strOrNull(c.requesterModule)].filter((v): v is string => v !== null),
      reason: cleanText(c.reason, 120) ?? '存在同账户标的占用冲突',
    };
  });
  return {
    available: true,
    updatedAt: numOrNull(raw.updatedAt),
    failClosed: raw.failClosed === true,
    degradedProviderCount,
    providerCount: providers.length,
    claimCount: claims.length,
    conflictCount: rawConflicts.length,
    quotaCount: quotas.length,
    activeReservationCount: numOrNull(raw.activeReservationCount) ?? 0,
    conflicts,
  };
}

export async function collectGlobalRiskOverview(
  collectors: GlobalRiskCollectors,
  signal?: AbortSignal,
): Promise<GlobalRiskOverview> {
  const now = (collectors.now ?? Date.now)();
  const missingSources: string[] = [];
  const missingPrices: string[] = [];
  const strategies: StrategyHealthItem[] = [];
  const venueMargins: VenueMarginItem[] = [];
  const defiHealth: DefiHealthItem[] = [];
  const exposure = createExposureAccumulator();
  // 与资产本地快照并行发起有界 DEX IPC 读取，消除串行等待。
  const dexPromise = collectors.dexRead ? boundedDexRead(collectors.dexRead, signal) : null;

  // ---- 1. 资产净值与日变动（全读本地 SQLite 快照，0 外网请求） ----
  let assetSummary: AssetOverviewSummary = {
    available: false,
    imported: false,
    dataKind: null,
    totalUsd: null,
    adjustedUsd: null,
    dailyChangeUsd: null,
    dailyChangePct: null,
    dailyChangeDate: null,
    stale: false,
    missingValues: 0,
    partial: false,
    lastSyncAt: null,
    staleReason: null,
    error: null,
  };
  let cachedAssetPositions: AssetPositionRow[] = [];
  if (collectors.asset) {
    const asset = collectors.asset;
    const posCall = Promise.resolve().then(() =>
      asset.cachedOverviewPositions ? asset.cachedOverviewPositions() : asset.cachedPositions?.() ?? null);
    let ledgerRes: PromiseSettledResult<unknown>;
    let dailyRes: PromiseSettledResult<unknown>;
    let posRes: PromiseSettledResult<unknown>;
    if (collectors.asset.overviewSnapshot) {
      const [snapRes, pRes] = await Promise.allSettled([
        collectors.asset.overviewSnapshot(),
        posCall,
      ]);
      posRes = pRes;
      if (snapRes.status === 'fulfilled') {
        ledgerRes = { status: 'fulfilled', value: snapRes.value.ledger };
        dailyRes = { status: 'fulfilled', value: snapRes.value.dailyChanges };
      } else {
        ledgerRes = snapRes;
        dailyRes = snapRes;
      }
    } else {
      [ledgerRes, dailyRes, posRes] = await Promise.allSettled([
        collectors.asset.ledger(),
        collectors.asset.dailyChanges(),
        posCall,
      ]);
    }
    if (posRes.status === 'fulfilled') cachedAssetPositions = assetPositionRows(posRes.value, now, missingSources);
    else missingSources.push('资产持仓缓存');

    if (ledgerRes.status === 'rejected') {
      const err = cleanText(ledgerRes.reason, 140) ?? '资产账本读取失败';
      assetSummary = { ...assetSummary, available: false, stale: true, staleReason: err, error: err };
      missingSources.push('资产账本');
    } else if (isObj(ledgerRes.value)) {
      const lv = ledgerRes.value;
      const imported = lv.imported === true;
      const ledgerObj = isObj(lv.ledger) ? lv.ledger : null;
      const summaryObj = isObj(lv.summary) ? lv.summary : null;
      const valuation = summaryObj && isObj(summaryObj.valuation) ? summaryObj.valuation : null;
      const measures = summaryObj && isObj(summaryObj.measures) ? summaryObj.measures : null;
      const totalUsd = measures ? numOrNull(measures.held) : valuation ? numOrNull(valuation.total) : null;
      const adjustedUsd = measures ? numOrNull(measures.adjusted) : totalUsd;
      const missingValues = valuation ? (numOrNull(valuation.missingValues) ?? 0) : 0;
      const partial = valuation ? valuation.partial === true : false;
      const rawKind = ledgerObj ? strOrNull(ledgerObj.dataKind) : null;
      const dataKind: 'personal' | 'example' | null = rawKind === 'personal' || rawKind === 'example' ? rawKind : null;

      let latestSyncMs: number | null = null;
      let connErrors = 0;
      const connections = ledgerObj && isObj(ledgerObj.connections) ? ledgerObj.connections : null;
      if (connections) {
        for (const conn of Object.values(connections)) {
          if (!isObj(conn) || conn.configured !== true) continue;
          if (strOrNull(conn.error)) connErrors += 1;
          const tsStr = strOrNull(conn.lastSync);
          if (tsStr) {
            const parsed = Date.parse(tsStr);
            if (Number.isFinite(parsed) && (latestSyncMs === null || parsed > latestSyncMs)) latestSyncMs = parsed;
          }
        }
      }
      const lastSyncAt = latestSyncMs !== null ? new Date(latestSyncMs).toISOString() : strOrNull(lv.importedAt);
      const staleReasons: string[] = [];
      if (!imported) staleReasons.push('尚未导入资产账本');
      if (partial || missingValues > 0) staleReasons.push(`存在 ${missingValues || '部分'} 项估值缺失`);
      if (connErrors > 0) staleReasons.push(`${connErrors} 个资产连接同步异常`);
      if (latestSyncMs !== null && now - latestSyncMs > ASSET_STALE_MS) staleReasons.push('同步时间超过 2 小时');

      let dailyChangeUsd: number | null = null;
      let dailyChangePct: number | null = null;
      let dailyChangeDate: string | null = null;
      if (dailyRes.status === 'fulfilled' && isObj(dailyRes.value) && Array.isArray(dailyRes.value.days)) {
        const days = dailyRes.value.days.filter(isObj);
        let latest: JsonObj | null = null;
        for (const item of days) {
          const d = strOrNull(item.date);
          const best = latest ? strOrNull(latest.date) : null;
          if (!latest || (d !== null && (best === null || d > best))) {
            latest = item;
          }
        }
        if (latest) {
          dailyChangeUsd = numOrNull(latest.change);
          dailyChangeDate = strOrNull(latest.date);
          const prevAdj = numOrNull(latest.previousAdjusted);
          if (dailyChangeUsd !== null && prevAdj !== null && Math.abs(prevAdj) > 1e-6) {
            dailyChangePct = round2((dailyChangeUsd / prevAdj) * 100);
          }
        }
      }

      assetSummary = {
        available: true,
        imported,
        dataKind,
        totalUsd: totalUsd !== null ? round2(totalUsd) : null,
        adjustedUsd: adjustedUsd !== null ? round2(adjustedUsd) : null,
        dailyChangeUsd: dailyChangeUsd !== null ? round2(dailyChangeUsd) : null,
        dailyChangePct,
        dailyChangeDate,
        stale: staleReasons.length > 0,
        missingValues,
        partial,
        lastSyncAt,
        staleReason: staleReasons.length > 0 ? staleReasons.join('；') : null,
        error: null,
      };
      if (partial || connErrors > 0) missingSources.push('部分资产账户估值');
    }
  }

  // ---- 2. 原油 / 海力士 / 金油（双腿执行 + 自动规则） ----
  if (collectors.oilState || collectors.oilRules) {
    let oilErr: string | null = null;
    const oilRaw = safeSync(collectors.oilState, e => { oilErr = e; });
    const rulesRaw = safeSync(collectors.oilRules, e => { oilErr = oilErr ?? e; });
    const jobs = countJobs(isObj(oilRaw) ? oilRaw.jobs : null);
    const rulesArr = isObj(rulesRaw) && Array.isArray(rulesRaw.rules) ? rulesRaw.rules.filter(isObj) : [];
    const rulesAvailable = !isObj(rulesRaw) || rulesRaw.available !== false;
    let liveRules = 0;
    let reviewRules = 0;
    let blockedRules = 0;
    for (const r of rulesArr) {
      const live = isObj(r.live) ? r.live : null;
      if (r.mode === 'live' && live?.enabled === true) liveRules += 1;
      if (live?.phase === 'review') reviewRules += 1;
      if (live && isObj(live.blocked)) blockedRules += 1;
    }
    const attention = jobs.attention + reviewRules;
    const state: StrategyRunState = oilErr || !rulesAvailable ? 'error'
      : attention > 0 ? 'attention'
        : liveRules > 0 || jobs.active > 0 ? 'running'
          : blockedRules > 0 ? 'paused'
            : 'idle';
    strategies.push({
      key: 'oil',
      label: '原油双腿与规则',
      href: '#/oil',
      enabled: true,
      state,
      level: state === 'error' || state === 'attention' ? 'danger' : (jobs.active > 0 || blockedRules > 0 ? 'warn' : 'normal'),
      activeCount: liveRules,
      attentionCount: attention,
      pendingCount: jobs.active,
      summary: oilErr
        ? `读取失败：${oilErr}`
        : !rulesAvailable
          ? '自动规则库不可用'
          : `实盘规则 ${liveRules} 条，待核对 ${attention}，在途任务 ${jobs.active}`,
      canKillSwitch: true,
    });
    if (oilErr || !rulesAvailable) missingSources.push('原油规则');
  }

  if (collectors.hynixState) {
    let err: string | null = null;
    const raw = safeSync(collectors.hynixState, e => { err = e; });
    const jobs = countJobs(isObj(raw) ? raw.jobs : null);
    const balance = isObj(raw) && isObj(raw.balance) ? raw.balance : null;
    const venues = balance && Array.isArray(balance.venues) ? balance.venues.filter(isObj) : [];
    const unpaired = venues.filter(v => v.status === 'unpaired').length;
    const attention = jobs.attention + unpaired;
    const state: StrategyRunState = err ? 'error' : attention > 0 ? 'attention' : jobs.active > 0 ? 'running' : 'idle';
    strategies.push({
      key: 'hynix',
      label: '海力士双腿',
      href: '#/hynix',
      enabled: true,
      state,
      level: state === 'error' || state === 'attention' ? 'danger' : jobs.active > 0 ? 'warn' : 'normal',
      activeCount: jobs.active,
      attentionCount: attention,
      pendingCount: jobs.active,
      summary: err ? `读取失败：${err}` : `在途任务 ${jobs.active}，待人工/失衡 ${attention}`,
      canKillSwitch: true,
    });
  }

  if (collectors.goldoilState) {
    let err: string | null = null;
    const raw = safeSync(collectors.goldoilState, e => { err = e; });
    const jobs = countJobs(isObj(raw) ? raw.jobs : null);
    const state: StrategyRunState = err ? 'error' : jobs.attention > 0 ? 'attention' : jobs.active > 0 ? 'running' : 'idle';
    strategies.push({
      key: 'goldoil',
      label: '金油双腿',
      href: '#/goldoil',
      enabled: true,
      state,
      level: state === 'error' || state === 'attention' ? 'danger' : jobs.active > 0 ? 'warn' : 'normal',
      activeCount: jobs.active,
      attentionCount: jobs.attention,
      pendingCount: jobs.active,
      summary: err ? `读取失败：${err}` : `在途任务 ${jobs.active}，待核对 ${jobs.attention}`,
      canKillSwitch: true,
    });
  }

  // ---- 3. 原生跨所套利（规则、组合敞口、各所保证金水位） ----
  if (collectors.nativeState) {
    let err: string | null = null;
    const raw = safeSync(collectors.nativeState, e => { err = e; });
    const topErr = isObj(raw) ? cleanText(raw.error, 120) : null;
    const rules = isObj(raw) && Array.isArray(raw.rules) ? raw.rules.filter(isObj) : [];
    const activeRules = rules.filter(r => typeof r.phase === 'string' && r.phase !== 'ended');
    const reviewRules = rules.filter(r => r.phase === 'review');
    const jobs = countJobs(isObj(raw) ? raw.jobs : null);
    const portfolio = isObj(raw) && isObj(raw.portfolio) ? raw.portfolio : null;
    const summary = portfolio && isObj(portfolio.summary) ? portfolio.summary : null;
    const pairs = portfolio && Array.isArray(portfolio.pairs) ? portfolio.pairs.filter(isObj) : [];
    const unmatched = portfolio && Array.isArray(portfolio.unmatched) ? portfolio.unmatched.filter(isObj) : [];
    const accounts = portfolio && Array.isArray(portfolio.accounts) ? portfolio.accounts.filter(isObj) : [];

    for (const pair of pairs) {
      const sym = strOrNull(pair.symbol) ?? strOrNull(pair.base);
      const longLeg = isObj(pair.long) ? pair.long : null;
      const shortLeg = isObj(pair.short) ? pair.short : null;
      const longVenue = strOrNull(pair.longVenue) ?? (longLeg ? strOrNull(longLeg.venue) : null) ?? 'venue';
      const shortVenue = strOrNull(pair.shortVenue) ?? (shortLeg ? strOrNull(shortLeg.venue) : null) ?? 'venue';
      const pairNotional = numOrNull(pair.notional);
      const longNotional = (longLeg ? numOrNull(longLeg.matchedNotional) ?? numOrNull(longLeg.notional) : null) ?? pairNotional;
      const shortNotional = (shortLeg ? numOrNull(shortLeg.matchedNotional) ?? numOrNull(shortLeg.notional) : null) ?? pairNotional;
      exposure.addLeg(sym, 'long', longNotional, `native:${longVenue}`, longVenue);
      exposure.addLeg(sym, 'short', shortNotional, `native:${shortVenue}`, shortVenue);
    }
    for (const u of unmatched) {
      const sym = strOrNull(u.symbol) ?? strOrNull(u.base);
      const venue = strOrNull(u.venue) ?? 'venue';
      const side = u.side === 'short' ? 'short' : 'long';
      const manual = u.manual === true;
      exposure.addLeg(sym, side, numOrNull(u.notional), `${manual ? 'native-manual' : 'native-unmatched'}:${venue}`, venue, manual);
    }
    const manualLegs = unmatched.filter(u => u.manual === true).length;
    const residualLegs = unmatched.length - manualLegs;

    let accountErrCount = 0;
    for (const acc of accounts) {
      const venue = strOrNull(acc.venue) ?? 'unknown';
      const balSlot = isObj(acc.balance) ? acc.balance : null;
      const balData = balSlot && isObj(balSlot.data) ? balSlot.data : null;
      const balErr = balSlot ? cleanText(balSlot.error, 100) : null;
      const posErr = isObj(acc.positions) ? cleanText(acc.positions.error, 100) : null;
      const receivedAt = balSlot ? numOrNull(balSlot.receivedAt) : null;
      const stale = receivedAt === null || now - receivedAt > PORTFOLIO_STALE_MS;
      const combinedErr = balErr ?? posErr;
      if (combinedErr) accountErrCount += 1;

      const equityUsd = balData ? numOrNull(balData.equity) : null;
      const availableUsd = balData ? numOrNull(balData.available) : null;
      const initialMarginUsd = balData ? numOrNull(balData.initialMargin) : null;
      const maintMarginUsd = balData ? numOrNull(balData.maintMargin) : null;
      let marginUsagePct: number | null = null;
      if (venue === 'gate' && initialMarginUsd !== null) {
        marginUsagePct = computeGateRiskPct(initialMarginUsd, equityUsd, null);
      } else if (equityUsd !== null && equityUsd > 0) {
        if (initialMarginUsd !== null) marginUsagePct = round2((initialMarginUsd / equityUsd) * 100);
        else if (availableUsd !== null) marginUsagePct = round2(Math.max(0, ((equityUsd - availableUsd) / equityUsd) * 100));
      }
      const maintMarginRatePct = venue === 'gate' ? computeGateRiskPct(maintMarginUsd, equityUsd, null)
        : (equityUsd !== null && equityUsd > 0 && maintMarginUsd !== null)
        ? round2((maintMarginUsd / equityUsd) * 100)
        : null;

      venueMargins.push({
        venue,
        source: 'native-spread',
        equityUsd: equityUsd !== null ? round2(equityUsd) : null,
        availableUsd: availableUsd !== null ? round2(availableUsd) : null,
        initialMarginUsd: initialMarginUsd !== null ? round2(initialMarginUsd) : null,
        maintMarginUsd: maintMarginUsd !== null ? round2(maintMarginUsd) : null,
        marginUsagePct,
        maintMarginRatePct,
        marginGuarded: false,
        level: classifyMarginLevel(marginUsagePct, maintMarginRatePct, false, stale, combinedErr),
        stale,
        error: combinedErr,
      });
    }
    if (summary && (summary.complete === false || summary.balanceComplete === false)) {
      missingSources.push('原生跨所部分账户快照');
    }

    const attention = reviewRules.length + jobs.attention + residualLegs;
    const attentionParts: string[] = [];
    if (residualLegs > 0) attentionParts.push(`单腿 ${residualLegs}`);
    if (reviewRules.length > 0) attentionParts.push(`规则 ${reviewRules.length}`);
    if (jobs.attention > 0) attentionParts.push(`任务 ${jobs.attention}`);
    const attentionDetail = attentionParts.length > 0 ? `（${attentionParts.join('、')}）` : '';
    const state: StrategyRunState = (err || topErr) ? 'error'
      : attention > 0 ? 'attention'
        : activeRules.length > 0 || pairs.length > 0 || jobs.active > 0 ? 'running'
          : accountErrCount > 0 ? 'error'
            : 'idle';
    if (err || topErr || accountErrCount || !isObj(raw)) missingSources.push('原生跨所持仓');
    strategies.push({
      key: 'native-spread',
      label: '原生跨所套利',
      href: '#/native-spread',
      enabled: true,
      state,
      level: state === 'error' || state === 'attention' ? 'danger' : (jobs.active > 0 || accountErrCount > 0 ? 'warn' : 'normal'),
      activeCount: activeRules.length + pairs.length,
      attentionCount: attention,
      pendingCount: jobs.active,
      summary: err ?? topErr ?? `活跃规则 ${activeRules.length}，配对持仓 ${pairs.length}，未配对/待核 ${attention}${attentionDetail}${manualLegs ? `，手动仓位 ${manualLegs}（不计入待核）` : ''}`,
      canKillSwitch: true,
    });
  }

  // ---- 4. Apyx 脱锚执行 & 循环贷（含 Morpho LTV / Health Factor） ----
  if (collectors.apyx) {
    let execErr = safeSync(collectors.apyx.execError) ?? null;
    const execRaw = safeSync(collectors.apyx.execState, e => { execErr = execErr ?? e; });
    if (execRaw || execErr) {
      const status = isObj(execRaw) ? (strOrNull(execRaw.status) ?? 'stopped') : 'error';
      const activePositions = isObj(execRaw) && Array.isArray(execRaw.activePositions) ? execRaw.activePositions.filter(isObj) : [];
      const activeCowOrders = isObj(execRaw) && Array.isArray(execRaw.activeOrders) ? execRaw.activeOrders.filter(isObj) : [];
      // The production view nests Kyber orders under kyber.activeOrders; older views and tests use activeKyberOrders.
      const kyberRaw = isObj(execRaw) ? [
        ...(Array.isArray(execRaw.activeKyberOrders) ? execRaw.activeKyberOrders : []),
        ...(isObj(execRaw.kyber) && Array.isArray(execRaw.kyber.activeOrders) ? execRaw.kyber.activeOrders : []),
      ].filter(isObj) : [];
      const seenKyber = new Set<string>();
      const activeKyberOrders = kyberRaw.filter(o => {
        const id = strOrNull(o.orderHash) ?? strOrNull(o.orderUid) ?? strOrNull(o.id);
        if (!id) return true;
        if (seenKyber.has(id)) return false;
        seenKyber.add(id);
        return true;
      });
      const execTopMode = strOrNull(isObj(execRaw) ? execRaw.mode : null);
      // Observe-mode orders and positions are paper: only live ones count.
      const isLiveApyx = (o: JsonObj) => (strOrNull(o.mode) ?? execTopMode) === 'live';
      const activeOrderCount = activeCowOrders.filter(isLiveApyx).length + activeKyberOrders.filter(isLiveApyx).length;
      const liveApyxPositions = activePositions.filter(p => isLiveApyx(p) && p.status !== 'closed');
      const attentionCount = liveApyxPositions.filter(p => p.status === 'attention' || p.needsAttention === true).length;
      const execWallet = isObj(execRaw) && isObj(execRaw.wallet) ? execRaw.wallet : null;
      const pendingApproveCount = execWallet && Array.isArray(execWallet.pendingApproves) ? execWallet.pendingApproves.length : 0;
      const pendingVaultTxCount = execWallet && Array.isArray(execWallet.pendingVaultTxs) ? execWallet.pendingVaultTxs.length : 0;
      const pendingOnchainCount = pendingApproveCount + pendingVaultTxCount;
      const observing = execTopMode !== 'live';
      const halted = status === 'halted';
      // Halted or in-flight on-chain vault/approve txs are real risk even while the loop is in observe mode.
      const simulated = observing && !halted && liveApyxPositions.length === 0 && activeOrderCount === 0 && pendingOnchainCount === 0 && !execErr;
      for (const pos of activePositions) {
        const posMode = strOrNull(pos.mode) ?? execTopMode;
        if (posMode === 'observe' || posMode === 'shadow' || pos.status === 'closed') continue;
        const baseAsset = (strOrNull(pos.baseAsset) ?? 'APXUSD').toUpperCase();
        const apxQty = scaleRawBigInt(pos.apxQtyRaw, 18);
        const apxSold = scaleRawBigInt(pos.apxSoldRaw, 18) ?? 0;
        const entryUsdc = scaleRawBigInt(pos.entryUsdcRaw, 6);
        const exitUsdc = scaleRawBigInt(pos.exitUsdcRaw, 6) ?? 0;
        const entryAvg = numOrNull(pos.entryAvgPriceUsd);
        let apxNotional: number | null = null;
        if (apxQty !== null) {
          const remApx = Math.max(0, apxQty - apxSold);
          if (remApx > 0) {
            if (entryAvg !== null && entryAvg > 0) apxNotional = remApx * entryAvg;
            else if (entryUsdc !== null && apxQty > 0) apxNotional = entryUsdc * (remApx / apxQty);
          }
        } else if (entryUsdc !== null) {
          apxNotional = Math.max(0, entryUsdc - exitUsdc);
        } else {
          apxNotional = numOrNull(pos.buyNotionalUsd) ?? numOrNull(pos.notionalUsd) ?? numOrNull(pos.filledUsdc);
        }

        const hedgedStrc = numOrNull(pos.hedgedStrcQty);
        let hedgeNotional: number | null = null;
        if (hedgedStrc !== null) {
          const remStrc = Math.max(0, hedgedStrc - Math.max(0, numOrNull(pos.unwoundStrcQty) ?? 0));
          const hedgePx = numOrNull(pos.hedgeAvgPrice);
          if (remStrc > 0 && hedgePx !== null && hedgePx > 0) {
            hedgeNotional = remStrc * hedgePx;
          }
        } else {
          hedgeNotional = numOrNull(pos.hedgedNotionalUsd) ?? numOrNull(pos.shortNotionalUsd);
        }
        if (apxNotional !== null && apxNotional > 0) {
          exposure.addLeg(baseAsset, 'long', apxNotional, 'apyx-exec:ethereum');
        }
        if (hedgeNotional !== null && hedgeNotional > 0) {
          exposure.addLeg('STRC', 'short', hedgeNotional, 'apyx-exec:binance', 'binance');
        }
      }
      const state: StrategyRunState = execErr || halted ? 'error'
        : attentionCount > 0 ? 'attention'
          : observing ? 'idle'
            : status === 'running' ? 'running'
              : status === 'paused' ? 'paused'
                : 'stopped';
      strategies.push({
        key: 'apyx-exec',
        label: 'Apyx 脱锚执行',
        href: '#/apyx/trade',
        enabled: true,
        state,
        level: state === 'error' || state === 'attention' ? 'danger' : state === 'paused' || pendingOnchainCount > 0 ? 'warn' : 'normal',
        activeCount: !observing && status === 'running' ? Math.max(1, liveApyxPositions.length) : liveApyxPositions.length,
        attentionCount,
        pendingCount: activeOrderCount + pendingOnchainCount,
        summary: execErr
          ? `不可用：${cleanText(execErr, 100)}`
          : `${execTopMode === 'live' ? '实盘' : '观察'} ${status} · 挂单 ${activeOrderCount} · 持仓 ${liveApyxPositions.length}${pendingOnchainCount ? ` · 链上在途 ${pendingOnchainCount}` : ''}${simulated ? '（观察，不计入）' : ''}`,
        canKillSwitch: true,
        ...(simulated ? { simulated: true } : {}),
      });
      if (execErr) missingSources.push('Apyx 脱锚执行');
    }

    let flErr = safeSync(collectors.apyx.flashLoopError) ?? null;
    const flRaw = safeSync(collectors.apyx.flashLoopState, e => { flErr = flErr ?? e; });
    if (flRaw || flErr) {
      const status = isObj(flRaw) ? (strOrNull(flRaw.status) ?? 'stopped') : 'error';
      const activePositions = isObj(flRaw) && Array.isArray(flRaw.activePositions) ? flRaw.activePositions.filter(isObj) : [];
      const flModeTop = strOrNull(isObj(flRaw) ? flRaw.mode : null);
      const liveLoopPositions = activePositions.filter(p => (strOrNull(p.mode) ?? flModeTop) === 'live' && p.status !== 'closed');
      const attentionCount = liveLoopPositions.filter(p => p.status === 'attention' || p.needsAttention === true).length;
      const loopObserving = flModeTop !== 'live';
      const anchor = isObj(flRaw) && isObj(flRaw.anchor) ? flRaw.anchor : null;
      const wallet = isObj(flRaw) && isObj(flRaw.wallet) ? flRaw.wallet : null;
      const onchain = wallet && isObj(wallet.onchain) ? wallet.onchain : null;
      const posState = onchain && isObj(onchain.positionState) ? onchain.positionState : null;
      const vaultState = onchain && isObj(onchain.vaultState) ? onchain.vaultState : null;
      const cfg = isObj(flRaw) && isObj(flRaw.config) ? flRaw.config : null;

      let totalCollateralUsd = 0;
      let totalDebtUsd = 0;
      const flTopMode = strOrNull(isObj(flRaw) ? flRaw.mode : null);
      for (const pos of activePositions) {
        const posMode = strOrNull(pos.mode) ?? flTopMode;
        if (posMode === 'observe' || posMode === 'shadow' || pos.status === 'closed') continue;
        const collApy = numOrNull(pos.collateralApy);
        const closedApy = scaleRawBigInt(pos.closedCollateralApyRaw, 18) ?? 0;
        const entryPx = numOrNull(pos.entryPriceUsdc);
        const eqUsdc = numOrNull(pos.equityUsdc);
        const rawDebtUsdc = numOrNull(pos.debtUsdc);
        const repaidDebt = scaleRawBigInt(pos.repaidDebtUsdcRaw, 6) ?? 0;

        let coll: number | null = null;
        if (collApy !== null && entryPx !== null && entryPx > 0) {
          coll = Math.max(0, collApy - closedApy) * entryPx;
        } else if (eqUsdc !== null && rawDebtUsdc !== null) {
          coll = Math.max(0, eqUsdc + Math.max(0, rawDebtUsdc - repaidDebt));
        } else {
          coll = numOrNull(pos.collateralNotionalUsd) ?? numOrNull(pos.collateralUsd);
        }

        const debt = rawDebtUsdc !== null
          ? Math.max(0, rawDebtUsdc - repaidDebt)
          : (numOrNull(pos.debtUsd) ?? numOrNull(pos.borrowUsd));

        const hedgeQty = numOrNull(pos.hedgeQty);
        let hedge: number | null = null;
        if (hedgeQty !== null) {
          const remHedge = Math.max(0, hedgeQty - Math.max(0, numOrNull(pos.unwoundHedgeQty) ?? 0));
          const hedgePx = numOrNull(pos.hedgeAvgPrice);
          if (remHedge > 0 && hedgePx !== null && hedgePx > 0) hedge = remHedge * hedgePx;
        } else {
          hedge = numOrNull(pos.hedgedNotionalUsd) ?? numOrNull(pos.shortNotionalUsd);
        }

        if (coll !== null && coll > 0) {
          totalCollateralUsd += coll;
          exposure.addLeg('APYUSD', 'long', coll, 'apyx-loop:morpho');
        }
        if (debt !== null && debt > 0) totalDebtUsd += debt;
        if (hedge !== null && hedge > 0) {
          const hedgeSym = strOrNull(pos.hedgeSymbol) ?? 'STRC';
          exposure.addLeg(hedgeSym, 'short', hedge, 'apyx-loop:binance', 'binance');
        }
      }

      const ltvBps = posState ? numOrNull(posState.ltvBps) : null;
      const currentLtvPct = ltvBps !== null ? round2(ltvBps / 100) : (anchor ? numOrNull(anchor.currentLtvPct) : null);
      const projectedLtvPct = anchor ? numOrNull(anchor.projectedLtvPct) : currentLtvPct;
      const lltvRaw = vaultState ? strOrNull(vaultState.lltv) : null;
      const lltvPct = lltvRaw && /^\d+$/.test(lltvRaw)
        ? round2(Number(BigInt(lltvRaw) / 10_000_000_000_000_000n))
        : 86;
      const hf = posState ? parseHealthFactor1e4(posState.healthFactor1e4)
        : (currentLtvPct !== null && currentLtvPct > 0 ? round4(lltvPct / currentLtvPct) : null);
      const oracleSkew = anchor ? anchor.oracleSkewDetected === true : false;
      const emergencyLtv = cfg ? numOrNull(cfg.emergencyDeLoopLtvPct) : 80;
      const targetLtv = cfg ? numOrNull(cfg.targetSafeLtvPct) : 70;
      const effLtv = projectedLtvPct ?? currentLtvPct;

      let defiLevel: RiskLevel = 'normal';
      if ((hf !== null && hf <= 1.15)
        || (effLtv !== null && emergencyLtv !== null && effLtv >= emergencyLtv)
        || (effLtv !== null && effLtv >= lltvPct - 6)) {
        defiLevel = 'danger';
      } else if ((hf !== null && hf <= 1.30)
        || (effLtv !== null && targetLtv !== null && effLtv >= targetLtv)
        || oracleSkew) {
        defiLevel = 'warn';
      }

      const pendingFinalityTxCount = wallet ? Math.max(0, Math.floor(numOrNull(wallet.pendingFinalityTxCount) ?? 0)) : 0;
      const recentTxs = isObj(flRaw) && Array.isArray(flRaw.recentTxs) ? flRaw.recentTxs.filter(isObj) : [];
      const pendingExecTxCount = recentTxs.filter(tx => {
        if ((strOrNull(tx.mode) ?? flModeTop) !== 'live') return false;
        const st = strOrNull(tx.status);
        return st === 'prepared' || st === 'inflight';
      }).length;
      const pendingTxCount = pendingFinalityTxCount + pendingExecTxCount;
      // RPC / wallet faults surface in wallet.lastError when onchain is null or still holds the prior good snapshot.
      const onchainError = cleanText(onchain?.error ?? wallet?.lastError, 90);
      const checkedAt = onchain ? numOrNull(onchain.checkedAt) : null;
      const hasDefiSnapshot = Boolean(posState || activePositions.length > 0 || effLtv !== null);
      const defiStale = hasDefiSnapshot && checkedAt !== null && now - checkedAt > 120_000;
      const defiEffectiveLevel: RiskLevel = defiStale ? worstLevel(defiLevel, 'warn') : defiLevel;
      if (hasDefiSnapshot) {
        defiHealth.push({
          protocol: 'Apyx Morpho 循环贷',
          market: strOrNull(cfg?.marketKey) ?? 'apyUSD/USDC',
          collateralUsd: totalCollateralUsd > 0 ? round2(totalCollateralUsd) : null,
          debtUsd: totalDebtUsd > 0 ? round2(totalDebtUsd) : null,
          currentLtvPct,
          projectedLtvPct,
          lltvPct,
          healthFactor: hf,
          oracleSkew,
          level: defiEffectiveLevel,
          stale: defiStale,
          note: oracleSkew ? '检测到周末/休市预言机偏斜' : onchainError,
        });
      }

      const loopHalted = status === 'halted';
      const state: StrategyRunState = flErr || loopHalted ? 'error'
        : attentionCount > 0 ? 'attention'
          : loopObserving ? 'idle'
            : status === 'running' ? 'running'
              : status === 'paused' ? 'paused'
                : 'stopped';
      // On-chain Morpho health, halted state, pending live txs (prepared/inflight/tip_confirmed), and on-chain/wallet errors stay counted even in observe mode.
      const loopSimulated = loopObserving && !loopHalted && liveLoopPositions.length === 0
        && pendingTxCount === 0 && !flErr && !onchainError && !defiStale && defiLevel === 'normal';
      strategies.push({
        key: 'apyx-flash-loop',
        label: 'Apyx 循环贷',
        href: '#/apyx/flash-loop',
        enabled: true,
        state,
        level: worstLevel(
          state === 'error' || state === 'attention' ? 'danger'
            : state === 'paused' || pendingTxCount > 0 || Boolean(onchainError) ? 'warn' : 'normal',
          defiEffectiveLevel,
        ),
        activeCount: !loopObserving && status === 'running' ? Math.max(1, liveLoopPositions.length) : liveLoopPositions.length,
        attentionCount,
        pendingCount: pendingTxCount,
        ...(loopSimulated ? { simulated: true } : {}),
        summary: flErr
          ? `不可用：${cleanText(flErr, 100)}`
          : `${flModeTop === 'live' ? '实盘' : '观察'} ${status} · 仓位 ${liveLoopPositions.length}${pendingTxCount ? ` · 链上在途 ${pendingTxCount}` : ''}${effLtv !== null ? ` · LTV ${effLtv.toFixed(1)}%` : ''}${hf !== null ? ` · HF ${hf.toFixed(2)}` : ''}${onchainError ? ' · 链上异常' : ''}${loopSimulated ? '（观察，不计入）' : ''}`,
        canKillSwitch: true,
      });
      if (flErr) missingSources.push('Apyx 循环贷');
    }
  }

  // ---- 6. CrossEx 跨所全仓 ----
  if (collectors.crossExState) {
    let err: string | null = null;
    const raw = safeSync(collectors.crossExState, e => { err = e; });
    if (err || isObj(raw)) {
      const job = isObj(raw) && isObj(raw.job) ? raw.job : null;
      const jobStatus = job ? (strOrNull(job.status) ?? 'idle') : 'idle';
      const ledgerBlocked = isObj(raw) && raw.ledgerBlocked === true;
      const pendingConflict = isObj(raw) && raw.pendingConflict === true;
      const iocConflict = isObj(raw) && raw.iocConflict === true;
      const leverageBlocked = isObj(raw) && Boolean(strOrNull(raw.leverageBlocked));
      const jobInReview = jobStatus === 'review';

      const owned = crossExOwned(isObj(raw) ? raw : {});
      const hasAnyOwned = owned.legs.length > 0;
      const nonRunningResidual = jobStatus !== 'running' && owned.residual;

      const rebObj = isObj(raw) && isObj(raw.rebalance) ? raw.rebalance : null;
      const rebPendingConflict = Boolean(rebObj && isObj(rebObj.pending) && rebObj.pending.conflict === true);
      const attention = (pendingConflict ? 1 : 0)
        + (iocConflict ? 1 : 0)
        + (rebPendingConflict ? 1 : 0)
        + (leverageBlocked ? 1 : 0)
        + (jobInReview ? 1 : 0)
        + (nonRunningResidual ? 1 : 0);

      const hasJobPending = Boolean(job && isObj(job.pending));
      const hasJobIoc = Boolean(job && isObj(job.ioc));
      const hasPendingHedge = Boolean(job && isObj(job.pendingHedge));
      const hasPendingId = isObj(raw) && Boolean(strOrNull(raw.pendingId));
      const hasIocId = isObj(raw) && Boolean(strOrNull(raw.iocId));
      const hasPendingLeverage = isObj(raw) && isObj(raw.pendingLeverage);
      const isWorking = isObj(raw) && (raw.working === true || raw.inBatch === true || raw.commanding === true);
      const inFlightItems = (hasJobPending || hasPendingId ? 1 : 0)
        + (hasJobIoc || hasIocId ? 1 : 0)
        + (hasPendingHedge ? 1 : 0)
        + (hasPendingLeverage ? 1 : 0);
      const pending = inFlightItems > 0
        ? inFlightItems
        : (jobStatus === 'running' || jobStatus === 'paused' || isWorking ? 1 : 0);

      if (err || ledgerBlocked) {
        missingSources.push('CrossEx 跨所全仓');
      }
      if (isObj(raw) && hasAnyOwned) {
        const { prices, assetPrices } = resolveCrossExPrices(raw, job, cachedAssetPositions, now, owned.legs, collectors);
        const [a, b] = owned.legs;
        const matched = !owned.residual && owned.legs.length === 2 && a && b && a.base === b.base && a.qty === -b.qty;
        let knownNet = 0;
        for (const leg of owned.legs) {
          const unitPx = prices.get(leg.symbol)?.price;
          const notionalUsd = unitPx ? Math.abs(leg.qty) * unitPx : null;
          if (notionalUsd === null || !Number.isFinite(notionalUsd)) {
            const reason = fxRateForCoin(leg.quote, assetPrices) === null ? leg.quote + ' 换算价缺失' : '无有效报价';
            missingPrices.push(leg.symbol + '（' + reason + '）');
            exposure.markMissing(leg.base);
            continue;
          }
          // The CrossEx clearing pool is independent from users' direct exchange accounts.
          const venue = leg.venue.toLowerCase();
          exposure.addLeg(leg.base, leg.qty > 0 ? 'long' : 'short', notionalUsd, `crossex:${venue}`, `gate-crossex:${venue}`);
          knownNet += leg.qty > 0 ? notionalUsd : -notionalUsd;
        }
        if (missingPrices.length) {
          missingSources.push('CrossEx 持仓参考价');
          if (matched && a) exposure.markMissing(a.base, round2(knownNet));
        }
      }

      const state: StrategyRunState = err || ledgerBlocked ? 'error'
        : attention > 0 ? 'attention'
          : jobStatus === 'running' ? 'running'
            : jobStatus === 'paused' ? 'paused'
              : 'idle';
      const attentionParts = [
        jobInReview ? '任务待人工核对' : null,
        pendingConflict ? '挂单冲突' : null,
        iocConflict ? '对冲冲突' : null,
        leverageBlocked ? '杠杆待核' : null,
        nonRunningResidual ? '存在残腿敞口' : null,
      ].filter(Boolean);
      strategies.push({
        key: 'crossex',
        label: 'CrossEx 跨所全仓',
        href: '#/crossex',
        enabled: true,
        state,
        level: state === 'error' || state === 'attention' ? 'danger'
          : (state === 'paused' || (state !== 'running' && pending > 0) ? 'warn' : 'normal'),
        activeCount: jobStatus === 'running' || hasAnyOwned ? 1 : 0,
        attentionCount: attention,
        pendingCount: pending,
        summary: err
          ? `读取失败：${err}`
          : ledgerBlocked
            ? '账本阻塞，暂不可操作'
            : attentionParts.length > 0
              ? attentionParts.join(' · ')
              : job
                ? `任务 ${jobStatus}（${numOrNull(job.done) ?? 0} 股）`
                : pending > 0
                  ? '存在在途操作'
                  : hasAnyOwned
                    ? `已配对持仓（${owned.legs.length} 腿）`
                    : '空闲待命',
        canKillSwitch: true,
      });
    }
  }

  // ---- 7. 除息套利 ----
  if (collectors.exdivArb) {
    let err: string | null = safeSync(collectors.exdivArb.degradedReason) ?? null;
    const raw = safeSync(() => collectors.exdivArb!.state(), e => { err = err ?? e; });
    const positions = isObj(raw) && Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
    // Shadow positions, rules and jobs are paper: only live ones count.
    const isLiveExdiv = (x: JsonObj) => x.mode !== 'shadow';
    const activePos = positions.filter(p => isLiveExdiv(p) && (p.status === 'open' || p.status === 'attention' || p.status === 'closing'));
    const closingCount = activePos.filter(p => p.status === 'closing').length;
    const attentionCount = isObj(raw)
      ? (Array.isArray(raw.positions) ? activePos.filter(p => p.status === 'attention').length : numOrNull(raw.attentionCount) ?? 0)
      : 0;
    const autoRules = extractExDivAutoRules(raw);
    const enabledAuto = autoRules.filter(r => r.enabled === true && r.mode !== 'shadow').length;
    const reb = isObj(raw) && isObj(raw.koruRebalance) && isObj(raw.koruRebalance.config) ? raw.koruRebalance.config : null;
    const rebEnabled = reb?.enabled === true;
    const recentJobs = isObj(raw) && Array.isArray(raw.recentJobs) ? raw.recentJobs.filter(isObj).filter(isLiveExdiv) : [];
    const pendingJobs = recentJobs.filter(j => j.status === 'running' || j.status === 'pending').length + closingCount;

    for (const p of activePos) {
      if (p.mode === 'shadow') continue;
      const leg1Sym = strOrNull(p.leg1Symbol);
      const leg2Sym = strOrNull(p.leg2Symbol);
      const leg1Side = p.leg1Side === 'short' ? 'short' : 'long';
      const leg2Side = p.leg2Side === 'short' ? 'short' : 'long';
      const leg1Venue = strOrNull(p.leg1Venue) ?? undefined;
      const leg2Venue = strOrNull(p.leg2Venue) ?? undefined;
      const leg1Qty = numOrNull(p.leg1Qty);
      const leg1Px = numOrNull(p.leg1EntryPrice);
      const leg2Qty = numOrNull(p.leg2Qty);
      const leg2Px = numOrNull(p.leg2EntryPrice);
      const n1 = numOrNull(p.notionalLeg1Usd)
        ?? (leg1Qty !== null && leg1Px !== null && leg1Px > 0 ? Math.abs(leg1Qty) * leg1Px : null)
        ?? numOrNull(p.leg1NotionalUsd)
        ?? numOrNull(p.notionalUsd);
      const n2 = numOrNull(p.initialLeg2NotionalUsd)
        ?? (leg2Qty !== null && leg2Px !== null && leg2Px > 0 ? Math.abs(leg2Qty) * leg2Px : null)
        ?? numOrNull(p.leg2NotionalUsd)
        ?? numOrNull(p.notionalUsd);
      exposure.addLeg(leg1Sym, leg1Side, n1, leg1Venue ? `exdiv:${leg1Venue}` : 'exdiv-arb', leg1Venue);
      exposure.addLeg(leg2Sym, leg2Side, n2, leg2Venue ? `exdiv:${leg2Venue}` : 'exdiv-arb', leg2Venue);
    }

    const state: StrategyRunState = err ? 'error'
      : attentionCount > 0 ? 'attention'
        : enabledAuto > 0 || rebEnabled || activePos.length > 0 ? 'running'
          : 'idle';
    strategies.push({
      key: 'exdiv-arb',
      label: '除息套利',
      href: '#/exdiv-arb',
      enabled: true,
      state,
      level: state === 'error' || state === 'attention' ? 'danger' : pendingJobs > 0 ? 'warn' : 'normal',
      activeCount: activePos.length + enabledAuto + (rebEnabled ? 1 : 0),
      attentionCount,
      pendingCount: pendingJobs,
      summary: err ? `降级：${cleanText(err, 100)}` : `自动规则 ${enabledAuto}${rebEnabled ? ' + KORU调仓' : ''} · 持仓 ${activePos.length} · 待核 ${attentionCount}`,
      canKillSwitch: true,
    });
  }

  if (collectors.fourLeg) {
    const status = safeSync(collectors.fourLeg);
    const unavailable = !status || status.blocked;
    const attentionCount = status?.attention ?? 0;
    const pendingCount = (status?.busy ? 1 : 0) + (status?.pendingOrders ?? 0);
    const activeCount = status?.ownedAccounts ?? 0;
    const state: StrategyRunState = unavailable ? 'error' : attentionCount || (!status.busy && pendingCount)
      ? 'attention' : pendingCount || activeCount ? 'running' : 'idle';
    strategies.push({
      key: 'exdiv-bitget-koru', label: 'Bitget 除息四腿', href: '#/exdiv-arb/bitget-koru', enabled: true,
      activeCount, attentionCount, pendingCount, state, canKillSwitch: true,
      level: unavailable || state === 'attention' ? 'danger' : pendingCount ? 'warn' : 'normal',
      summary: unavailable ? '四腿账本不可用或已锁停，请核对原单'
        : `持仓账户 ${activeCount} · 在途任务 ${status.busy ? 1 : 0} · 未决单 ${status.pendingOrders} · 待核账户 ${attentionCount}`,
    });
  }

  // ---- 8. 期权 ----
  if (collectors.options) {
    const running = safeSync(() => collectors.options!.running()) === true;
    if (!running) {
      strategies.push({
        key: 'options', label: 'Bybit 期权', href: '#/options', enabled: true, state: 'error', level: 'danger',
        activeCount: 0, attentionCount: 0, pendingCount: 0, summary: '未启动（后台重试中）', canKillSwitch: true,
      });
      missingSources.push('期权引擎');
    } else {
      let err: string | null = null;
      const raw = safeSync(() => collectors.options!.state(), e => { err = e; });
      const health = isObj(raw) && isObj(raw.health) ? raw.health : null;
      const recon = isObj(raw) && isObj(raw.reconciliation) ? raw.reconciliation : null;
      const schedule = isObj(raw) && isObj(raw.schedule) ? raw.schedule : null;
      const taskList = isObj(raw)
        ? (Array.isArray(raw.tasks) ? raw.tasks.filter(isObj) : isObj(raw.tasks) ? Object.values(raw.tasks).filter(isObj) : [])
        : [];
      const activeTasks = taskList.filter(t => ['accepted', 'running', 'stopping', 'recovering', 'recovery_needed'].includes(String(t.status ?? '')));
      const recoveryNeeded = taskList.filter(t => t.status === 'recovery_needed').length;
      const pendingOrders = recon ? (numOrNull(recon.pendingOrders) ?? 0) : 0;

      if (health && health.available !== false) {
        const eq = numOrNull(health.totalEquityUsd);
        const avail = numOrNull(health.availableBalanceUsd);
        const imRaw = numOrNull(health.initialMarginRate);
        const mmRaw = numOrNull(health.maintenanceMarginRate);
        // Bybit UTA accountIMRate / accountMMRate 恒为小数比（如 2.05 = 205%），无条件乘 100 并封顶 999.99%（L228）
        const imPct = imRaw !== null ? round2(Math.min(999.99, Math.max(0, imRaw * 100))) : null;
        const mmPct = mmRaw !== null ? round2(Math.min(999.99, Math.max(0, mmRaw * 100))) : null;
        venueMargins.push({
          venue: 'bybit',
          source: 'options',
          equityUsd: eq !== null ? round2(eq) : null,
          availableUsd: avail !== null ? round2(avail) : null,
          initialMarginUsd: null,
          maintMarginUsd: null,
          marginUsagePct: imPct,
          maintMarginRatePct: mmPct,
          marginGuarded: false,
          level: classifyMarginLevel(imPct, mmPct, false, false, null),
          stale: false,
          error: null,
        });
      }
      const posObj = isObj(raw) && isObj(raw.positions) ? raw.positions : null;
      const posRows = posObj && Array.isArray(posObj.rows) ? posObj.rows.filter(isObj) : [];
      for (const row of posRows) {
        const sym = strOrNull(row.symbol);
        const sideRaw = String(row.side ?? '').toLowerCase();
        const side: 'long' | 'short' = sideRaw === 'sell' || sideRaw === 'short' ? 'short' : 'long';
        const sizeNum = numOrNull(row.size);
        const markPx = numOrNull(row.markPrice);
        const avgPx = numOrNull(row.avgPrice);
        const px = (markPx !== null && markPx > 0) ? markPx : (avgPx !== null && avgPx > 0 ? avgPx : null);
        const val = numOrNull(row.positionValue)
          ?? numOrNull(row.notionalUsd)
          ?? (sizeNum !== null && px !== null ? Math.abs(sizeNum) * px : null);
        exposure.addLeg(sym, side, val, 'options:bybit', 'bybit');
      }

      const reconErr = recon ? cleanText(recon.error, 100) : null;
      if (err || reconErr || !isObj(raw)) missingSources.push('期权持仓');
      const autoOn = schedule?.enabled === true;
      const state: StrategyRunState = err || reconErr ? 'error'
        : recoveryNeeded > 0 ? 'attention'
          : autoOn || activeTasks.length > 0 || posRows.length > 0 ? 'running'
            : 'idle';
      strategies.push({
        key: 'options',
        label: 'Bybit 期权',
        href: '#/options',
        enabled: true,
        state,
        level: state === 'error' || state === 'attention' ? 'danger' : pendingOrders > 0 ? 'warn' : 'normal',
        activeCount: posRows.length + (autoOn ? 1 : 0),
        attentionCount: recoveryNeeded,
        pendingCount: activeTasks.length + pendingOrders,
        summary: err ?? reconErr ?? `自动开仓 ${autoOn ? '开启' : '关闭'} · 持仓 ${posRows.length} · 活动任务 ${activeTasks.length}`,
        canKillSwitch: true,
      });
    }
  }

  // ---- 8b. Gate 双池保证金（常规统一/经典池 + CrossEx 独立清算池，全读内存快照，0 外网请求） ----
  if (collectors.gateMargins) {
    const snap = safeSync(collectors.gateMargins);
    const items = snap && Array.isArray(snap.items) ? snap.items : [];
    if (items.length > 0) {
      const nativeGateIndex = venueMargins.findIndex(m => m.venue === 'gate' && m.source === 'native-spread');
      const nativeGateUidHash = nativeGateIndex >= 0 ? safeSync(collectors.nativeGateUidHash) : null;
      for (const item of items) {
        const err = cleanText(item.error, 140);
        const hasValidData = item.equityUsd !== null || item.marginUsagePct !== null || item.maintMarginRatePct !== null;
        const level = classifyMarginLevel(
          item.marginUsagePct,
          item.maintMarginRatePct,
          item.permissionDenied,
          item.stale || (Boolean(err) && hasValidData),
          item.permissionDenied || !hasValidData ? err : null,
        );
        const row: VenueMarginItem = {
          venue: item.venue,
          source: item.source,
          equityUsd: item.equityUsd !== null ? round2(item.equityUsd) : null,
          availableUsd: item.availableUsd !== null ? round2(item.availableUsd) : null,
          initialMarginUsd: item.initialMarginUsd !== null ? round2(item.initialMarginUsd) : null,
          maintMarginUsd: item.maintMarginUsd !== null ? round2(item.maintMarginUsd) : null,
          marginUsagePct: item.marginUsagePct !== null ? round2(item.marginUsagePct) : null,
          maintMarginRatePct: item.maintMarginRatePct !== null ? round2(item.maintMarginRatePct) : null,
          marginGuarded: false,
          level,
          stale: item.stale,
          error: err,
          accountMode: item.accountMode,
          reuseSource: item.reuseSource,
          uidMasked: item.uidMasked,
          permissionDenied: item.permissionDenied,
        };
        if (item.venue === 'gate' && nativeGateUidHash && item.uidHash === nativeGateUidHash) {
          venueMargins[nativeGateIndex] = gatePoolSnapshot(venueMargins[nativeGateIndex]!, row);
        } else {
          venueMargins.push(row);
        }
        if (err || item.permissionDenied) {
          missingSources.push(item.venue === 'gate-crossex' ? 'Gate CrossEx 保证金' : 'Gate 保证金');
        }
      }
    }
  }

  // ---- 9. MEV 套利 ----
  if (collectors.mevState) {
    let err: string | null = null;
    const raw = safeSync(collectors.mevState, e => { err = e; });
    if (err) {
      strategies.push({
        key: 'mev', label: 'MEV 套利', href: '#/mev', enabled: true, state: 'error', level: 'danger',
        activeCount: 0, attentionCount: 0, pendingCount: 0, summary: `读取失败：${err}`, canKillSwitch: true,
      });
      missingSources.push('MEV 套利');
    } else if (isObj(raw)) {
      const setup = isObj(raw.setup) ? raw.setup : null;
      const worker = isObj(raw.worker) ? raw.worker : null;
      const isRemote = setup?.remote === true || worker?.mode === 'remote';
      const workerStatus = worker ? strOrNull(worker.status) : null;
      const workerUnhealthy = Boolean(
        worker && (worker.stale === true || (workerStatus !== null && workerStatus !== 'online')),
      );
      const halt = cleanText(raw.haltReason, 100);
      const fault = cleanText(raw.fault, 100);
      // In mev/engine.ts, halt(reason) always drops mode to 'observe'; only an explicit '用户停止' is a normal manual stop.
      const abnormalHalt = halt !== null && halt !== '用户停止';
      const txs = Array.isArray(raw.transactions) ? raw.transactions.filter(isObj) : [];
      const openTxCount = txs.filter(tx => {
        const st = strOrNull(tx.status);
        return st === 'recorded' || st === 'sent' || st === 'unknown' || st === 'expired';
      }).length;
      const todayObj = isObj(raw.today) ? raw.today : null;
      const reservedEth = todayObj ? (numOrNull(todayObj.reservedEth) ?? 0) : 0;
      const hasLiveFaultOrPending = Boolean(fault || abnormalHalt || openTxCount > 0 || reservedEth > 0);
      if (workerUnhealthy || (typeof raw.mode !== 'string' && (isRemote || Boolean(worker) || (setup && setup.stage !== 'none')))) {
        const reason = cleanText(worker?.error ?? setup?.error, 100)
          ?? (workerUnhealthy ? `远端节点异常（${workerStatus ?? '心跳陈旧'}）` : '本地库或远端状态不可用');
        // A worker fault while purely observing (no live halt/fault or unsettled live tx) risks no money.
        const observingWorker = raw.mode === 'observe' && !hasLiveFaultOrPending;
        strategies.push({
          key: 'mev',
          label: 'MEV 套利',
          href: '#/mev',
          enabled: true,
          state: observingWorker ? 'idle' : 'error',
          level: observingWorker ? 'warn' : 'danger',
          activeCount: 0,
          attentionCount: observingWorker ? 0 : 1,
          pendingCount: observingWorker ? 0 : openTxCount,
          summary: observingWorker ? `${reason}（观察模式，不计入）` : reason,
          canKillSwitch: true,
          ...(observingWorker ? { simulated: true } : {}),
        });
        if (!observingWorker) missingSources.push('MEV 套利');
      } else if (typeof raw.mode === 'string') {
        const rpcErr = cleanText(raw.rpcError, 100);
        const live = raw.mode === 'live';
        const hasFaultOrHalt = Boolean(fault || abnormalHalt);
        const simulated = !live && !hasLiveFaultOrPending;
        const state: StrategyRunState = hasFaultOrHalt ? 'error' : live ? 'running' : 'idle';
        strategies.push({
          key: 'mev',
          label: 'MEV 套利',
          href: '#/mev',
          enabled: true,
          state,
          level: hasFaultOrHalt ? 'danger' : (openTxCount > 0 || reservedEth > 0 || rpcErr || raw.lagging === true ? 'warn' : 'normal'),
          activeCount: live ? 1 : 0,
          attentionCount: hasFaultOrHalt ? 1 : 0,
          pendingCount: openTxCount,
          summary: fault ?? (abnormalHalt ? halt : null) ?? (live ? '实盘运行中' : openTxCount > 0 ? `观察模式（有 ${openTxCount} 笔未结清交易）` : reservedEth > 0 ? '观察模式（仍有预留 Gas 未释放）' : halt === '用户停止' ? '观察模式（已手动停止）' : '观察模式'),
          canKillSwitch: true,
          ...(simulated ? { simulated: true } : {}),
        });
      }
    }
  }

  // ---- 10. 资金费组合 ----
  if (collectors.fundingbookState) {
    let err: string | null = null;
    const raw = safeSync(collectors.fundingbookState, e => { err = e; });
    const settings = isObj(raw) && isObj(raw.settings) ? raw.settings : null;
    if (err || (isObj(raw) && settings?.enabled !== false)) {
      const roundErr = isObj(raw) ? cleanText(raw.roundError, 100) : null;
      const running = isObj(raw) && raw.running === true;
      const problem = err ?? roundErr;
      strategies.push({
        key: 'fundingbook',
        label: '资金费组合',
        href: '#/fundingbook',
        enabled: true,
        // Simulated modules never display red error badges; surface any read problem at warn level in summary.
        state: problem ? 'idle' : running ? 'running' : 'idle',
        level: problem ? 'warn' : 'normal',
        activeCount: running ? 1 : 0,
        attentionCount: 0,
        pendingCount: isObj(raw) && raw.solving === true ? 1 : 0,
        summary: problem ? `${problem}（模拟组合，不计入）` : running ? '模拟组合运行中（不计入）' : '空闲',
        canKillSwitch: false,
        // Paper portfolio only (fundingbook/model.ts): never money at risk.
        simulated: true,
      });
    }
  }

  // ---- 11. DEX 价差（有界本地 IPC，不导入 src/varlighter/） ----
  if (dexPromise) {
    const dexRes = await dexPromise;
    if (dexRes.error || !isObj(dexRes.data)) {
      const msg = dexRes.error ?? 'DEX 服务暂不可达';
      strategies.push({
        key: 'dex', label: 'DEX 价差', href: '#/varlighter', enabled: true, state: 'error', level: 'danger',
        activeCount: 0, attentionCount: 0, pendingCount: 0, summary: msg, canKillSwitch: true,
      });
      missingSources.push('DEX 价差');
    } else {
      const body = dexRes.data;
      const live = isObj(body.live) ? body.live : null;
      const scalp = isObj(body.scalp) ? body.scalp : null;
      const arb = isObj(body.arb) ? body.arb : null;
      const maker = isObj(body.maker) ? body.maker : null;
      const doubleMaker = isObj(body.doubleMaker) ? body.doubleMaker : null;
      const orderBench = isObj(body.orderBench) ? body.orderBench : null;
      const liveSettings = live && isObj(live.settings) ? live.settings : null;
      const scalpCfg = scalp && isObj(scalp.config) ? scalp.config : null;
      const makerIsLive = Boolean(maker && (maker.mode === 'live' || maker.liveActive === true));
      const makerOn = makerIsLive && (maker?.on === true || maker?.liveActive === true);
      const makerHalt = makerIsLive
        ? cleanText(maker?.halt ?? (maker?.dbPaused === true ? '预测挂单数据库写暂停' : null), 100)
        : null;
      const makerPositions = makerIsLive && Array.isArray(maker?.positions) ? maker!.positions.filter(isObj) : [];
      const makerActiveOrders = makerIsLive ? (numOrNull(maker?.activeOrderCount) ?? 0) : 0;
      const makerPending = makerIsLive ? (numOrNull(maker?.pendingReconcileCount) ?? 0) : 0;
      const makerAttention = makerIsLive
        ? (numOrNull(maker?.attentionCount) ?? 0) + (numOrNull(maker?.adlUnresolvedCount) ?? 0)
        : 0;

      const dmCfg = doubleMaker && isObj(doubleMaker.config) ? doubleMaker.config : null;
      const dmPositions = doubleMaker && Array.isArray(doubleMaker.positions) ? doubleMaker.positions.filter(isObj) : [];
      const dmActiveOrders = numOrNull(doubleMaker?.activeOrderCount) ?? 0;
      const dmPending = numOrNull(doubleMaker?.pendingCount) ?? 0;
      const dmUnhedgedLegs = dmPositions.filter(p => p.unhedged === true).length;
      const dmAttention = Math.max(numOrNull(doubleMaker?.attentionCount) ?? 0, dmUnhedgedLegs);
      const dmOn = dmCfg?.enabled === true || dmActiveOrders > 0 || dmPositions.length > 0;

      const benchRunning = Boolean(strOrNull(orderBench?.activeRunId));
      const benchPending = numOrNull(orderBench?.pendingCount) ?? 0;
      const benchStorageErr = cleanText(orderBench?.storageError, 80);

      const liveOn = liveSettings?.on === true || scalpCfg?.on === true || arb?.liveOn === true || makerOn || dmOn || benchRunning;
      const halt = cleanText(live?.halt ?? scalp?.halt ?? arb?.liveHalt ?? makerHalt ?? benchStorageErr, 100);
      const livePositions = live && Array.isArray(live.positions) ? live.positions.filter(isObj) : [];
      const scalpPositions = scalp && Array.isArray(scalp.positions) ? scalp.positions.filter(isObj) : [];
      const allDexPos = [...livePositions, ...scalpPositions].filter(p => p.state !== 'closed');
      const singleLegs = allDexPos.filter(p => p.singleLeg === true || p.state === 'stuck' || p.state === 'attention').length;

      // 11a. DEX 双腿套利持仓（LivePosition）：按真实 a/b 两腿剩余成交额独立入账，不遗漏单腿敞口。
      for (const p of livePositions) {
        if (p.state === 'closed') continue;
        const sym = strOrNull(p.symbol);
        const legA = isObj(p.a) ? p.a : null;
        const legB = isObj(p.b) ? p.b : null;
        const strat = isObj(p.strategy) ? p.strategy : null;
        if (legA || legB) {
          let added = false;
          for (const leg of [legA, legB]) {
            if (!leg) continue;
            const legNotional = remainingDexLiveLegNotional(leg);
            if (legNotional === null || legNotional <= 0) continue;
            const legSym = strOrNull(leg.symbol) ?? sym;
            const legVenue = strOrNull(leg.venue) ?? 'dex';
            const legSide: 'long' | 'short' = leg.side === 'sell' ? 'short' : 'long';
            exposure.addLeg(legSym, legSide, legNotional, `dex:${legVenue}`, legVenue);
            added = true;
          }
          if (!added) {
            const planned = strat ? numOrNull(strat.notionalUsd) : null;
            if (planned !== null && planned > 0) {
              if (p.singleLeg === true) {
                exposure.addLeg(sym, p.direction === 'short_a' ? 'short' : 'long', planned, 'dex:single-leg');
              } else {
                exposure.addLeg(sym, 'long', planned, 'dex:long');
                exposure.addLeg(sym, 'short', planned, 'dex:short');
              }
            }
          }
        } else {
          const n = (strat ? numOrNull(strat.notionalUsd) : null) ?? numOrNull(p.notionalUsd) ?? numOrNull(p.sizeUsd);
          if (p.singleLeg === true) {
            exposure.addLeg(sym, p.direction === 'short' || p.direction === 'short_a' ? 'short' : 'long', n, 'dex:single-leg');
          } else if (n !== null) {
            exposure.addLeg(sym, 'long', n, 'dex:long');
            exposure.addLeg(sym, 'short', n, 'dex:short');
          }
        }
      }

      // 11b. DEX 剥头皮持仓（ScalpLivePosition）：单边方向性持仓，严禁拆成对称多空把净 Delta 轧为 0。
      for (const p of scalpPositions) {
        if (p.state === 'closed') continue;
        const sym = strOrNull(p.entropySymbol) ?? strOrNull(p.symbol) ?? strOrNull(p.leadSymbol);
        const side: 'long' | 'short' = p.side === 'sell' || p.side === 'short' ? 'short' : 'long';
        const qty = numOrNull(p.qty);
        const entryQuote = numOrNull(p.entryQuote);
        let n: number | null = null;
        if (qty !== null && qty > 0 && entryQuote !== null && entryQuote > 0) {
          const exitQty = Math.max(0, numOrNull(p.exitQty) ?? 0);
          n = Math.abs(entryQuote) * (Math.max(0, qty - exitQty) / qty);
        } else {
          const planObj = isObj(p.plan) ? p.plan : null;
          n = (planObj ? numOrNull(planObj.notionalUsd) : null) ?? numOrNull(p.notionalUsd) ?? numOrNull(p.sizeUsd);
        }
        if (n !== null && n > 0) {
          exposure.addLeg(sym, side, n, 'dex-scalp:entropy', 'entropy');
        }
      }

      // 11c. DEX M2 预测挂单实盘持仓（仅实盘模式入账，观察盘严格隔离）：按慢腿 qty 与快腿 hedgedQty 独立入账。
      let makerUnhedgedPosCount = 0;
      for (const mp of makerPositions) {
        const sym = strOrNull(mp.symbol);
        const slowVenue = strOrNull(mp.slowVenue) ?? 'entropy';
        const slowSym = strOrNull(mp.slowSymbol) ?? sym;
        const hedgeVenue = strOrNull(mp.hedgeVenue) ?? 'lighter';
        const hedgeSym = strOrNull(mp.hedgeSymbol) ?? sym;
        const slowSide: 'long' | 'short' = mp.side === 'sell' ? 'short' : 'long';
        const hedgeSide: 'long' | 'short' = slowSide === 'long' ? 'short' : 'long';
        const qty = Math.max(0, numOrNull(mp.qty) ?? 0);
        const hedgedQty = Math.max(0, numOrNull(mp.hedgedQty) ?? qty);
        const pxE = numOrNull(mp.entryPriceE) ?? 0;
        const pxL = numOrNull(mp.entryPriceL) ?? pxE;
        const fallbackNotional = numOrNull(mp.notionalUsd) ?? 0;
        const slowNotional = qty > 0 ? (pxE > 0 ? qty * pxE : fallbackNotional) : 0;
        const hedgeNotional = hedgedQty > 0 ? (pxL > 0 ? hedgedQty * pxL : fallbackNotional) : 0;
        if (slowNotional > 0) {
          exposure.addLeg(slowSym, slowSide, slowNotional, `dex-maker:${slowVenue}`, slowVenue === 'hl' ? 'hyperliquid' : slowVenue);
        }
        if (hedgeNotional > 0) {
          exposure.addLeg(hedgeSym, hedgeSide, hedgeNotional, `dex-maker:${hedgeVenue}`, hedgeVenue);
        }
        if (Math.abs(qty - hedgedQty) > 1e-6 || mp.attention === true) {
          makerUnhedgedPosCount++;
        }
      }

      // 11d. DEX 双边被动挂单实盘持仓（DoubleMaker）：双腿各自按真实已成交持仓方向独立入账。
      for (const dp of dmPositions) {
        const sym = strOrNull(dp.symbol);
        const hlVenue = strOrNull(dp.hlVenue) ?? 'entropy';
        const ltVenue = strOrNull(dp.lighterVenue) ?? 'lighter';
        const hlQty = numOrNull(dp.hlQty) ?? 0;
        const ltQty = numOrNull(dp.lighterQty) ?? 0;
        const hlUsd = numOrNull(dp.hlNotionalUsd) ?? 0;
        const ltUsd = numOrNull(dp.lighterNotionalUsd) ?? 0;
        if (Math.abs(hlQty) > 1e-9 && hlUsd > 0) {
          exposure.addLeg(sym, hlQty < 0 ? 'short' : 'long', hlUsd, `dex-dm:${hlVenue}`, hlVenue);
        }
        if (Math.abs(ltQty) > 1e-9 && ltUsd > 0) {
          exposure.addLeg(sym, ltQty < 0 ? 'short' : 'long', ltUsd, `dex-dm:${ltVenue}`, ltVenue);
        }
      }

      const totalPosCount = allDexPos.length + makerPositions.length + dmPositions.length;
      const totalAttention = singleLegs + Math.max(makerAttention, makerUnhedgedPosCount) + dmAttention;
      const totalPending = makerPending + dmPending + benchPending;
      const state: StrategyRunState = halt
        ? 'error'
        : (totalAttention > 0 || totalPending > 0)
          ? 'attention'
          : liveOn
            ? 'running'
            : 'idle';
      const extraParts: string[] = [];
      if (totalAttention > 0) extraParts.push(`单腿/待核 ${totalAttention}`);
      if (totalPending > 0) extraParts.push(`在途未决 ${totalPending}`);
      if (makerActiveOrders + dmActiveOrders > 0) extraParts.push(`挂单 ${makerActiveOrders + dmActiveOrders}`);
      strategies.push({
        key: 'dex',
        label: 'DEX 价差',
        href: '#/varlighter',
        enabled: true,
        state,
        level: state === 'error' || state === 'attention' ? 'danger' : 'normal',
        activeCount: liveOn ? Math.max(1, totalPosCount) : totalPosCount,
        attentionCount: totalAttention,
        pendingCount: totalPending,
        summary: halt
          ? `已熔断：${halt}`
          : `${liveOn ? '实盘开启' : '实盘关闭'} · 持仓 ${totalPosCount}${extraParts.length ? ` · ${extraParts.join(' · ')}` : ''}`,
        canKillSwitch: true,
      });
    }
  }

  // ---- 12. 监控类模块（行情监控 / Cap YT / 资金费套利 / 币种阶段研判） ----
  if (collectors.monitorStatus) {
    let err: string | null = null;
    const raw = safeSync(collectors.monitorStatus, e => { err = e; });
    const perp = isObj(raw) && isObj(raw.perpetual) ? raw.perpetual : null;
    const running = perp?.running === true;
    const venues = perp && Array.isArray(perp.venues) ? perp.venues.filter(isObj) : [];
    const degraded = venues.filter(v => v.status !== 'live' && v.status !== 'disabled').length;
    strategies.push({
      key: 'monitor',
      label: '行情监控',
      href: perp ? '#/perpetual' : '#/monitor',
      enabled: true,
      state: err ? 'error' : running ? 'running' : 'stopped',
      level: err ? 'danger' : degraded > 0 ? 'warn' : 'normal',
      activeCount: venues.filter(v => v.status === 'live').length,
      attentionCount: 0,
      pendingCount: 0,
      summary: err ? `读取失败：${err}` : running ? `永续在线 ${venues.length - degraded}/${venues.length} 所` : '已停止',
      canKillSwitch: false,
    });
  }

  if (collectors.capYtView) {
    const raw = safeSync(collectors.capYtView);
    if (isObj(raw)) {
      const storage = isObj(raw.storage) ? raw.storage : null;
      const stale = raw.stale === true;
      const degraded = storage?.degraded === true;
      strategies.push({
        key: 'cap-yt',
        label: 'Cap YT 监控',
        href: '#/cap-yt',
        enabled: true,
        state: degraded ? 'error' : 'running',
        level: degraded ? 'danger' : stale ? 'warn' : 'normal',
        activeCount: Array.isArray(raw.wallets) ? raw.wallets.length : 0,
        attentionCount: 0,
        pendingCount: 0,
        summary: degraded ? '历史库降级' : stale ? '行情采样陈旧' : '正常监控中',
        canKillSwitch: false,
      });
    }
  }

  if (collectors.fundingArbState) {
    const raw = safeSync(collectors.fundingArbState);
    if (isObj(raw)) {
      const storageOk = raw.storageAvailable !== false;
      strategies.push({
        key: 'funding-arb',
        label: '资金费套利监控',
        href: '#/funding-arb',
        enabled: true,
        state: storageOk ? 'running' : 'error',
        level: storageOk ? 'normal' : 'warn',
        activeCount: isObj(raw.kpi) ? (numOrNull(raw.kpi.watchlistCount) ?? 0) : 0,
        attentionCount: 0,
        pendingCount: 0,
        summary: storageOk ? '全市场监控运行中' : '归档库异常',
        canKillSwitch: false,
      });
    }
  }

  if (collectors.tokenRegimeState) {
    const raw = safeSync(collectors.tokenRegimeState);
    if (isObj(raw)) {
      const storageOk = raw.storageAvailable !== false;
      strategies.push({
        key: 'token-regime',
        label: '币种阶段研判',
        href: '#/token-regime',
        enabled: true,
        state: !storageOk ? 'error' : raw.samplingEnabled === false ? 'paused' : 'running',
        level: storageOk ? 'normal' : 'warn',
        activeCount: isObj(raw.kpis) ? (numOrNull(raw.kpis.watchedCount) ?? 0) : 0,
        attentionCount: 0,
        pendingCount: 0,
        summary: !storageOk ? '研判库异常' : raw.samplingEnabled === false ? '采集已暂停' : '跟踪运行中',
        canKillSwitch: false,
      });
    }
  }

  // Asset rows already have account/scope/contract identity. Only strategies mark venue coverage.
  for (const { exchange, scope, position } of cachedAssetPositions) {
    const sym = strOrNull(position.symbol) ?? strOrNull(position.instrumentId);
    const side = position.side === 'short' ? 'short' : 'long';
    if (!sym) continue;
    const aliases = exchange === 'hyperliquid' && scope === 'xyz'
      ? ['hl-xyz', 'xyz']
      : exchange === 'hyperliquid' && scope === 'io'
        ? ['entropy', 'hyperliquid']
        : exchange === 'rh-lighter' ? ['rh-lighter', 'rh'] : [exchange];
    if (!aliases.some(v => exposure.hasVenueSide(v, sym, side))) {
      const resolved = resolveAssetPositionUsdNotional(position, sym);
      if (resolved === null) continue;
      if (!resolved.ok) {
        exposure.markMissing(sym);
        if (!missingSources.includes('资产非美元持仓折算价')) {
          missingSources.push('资产非美元持仓折算价');
        }
        continue;
      }
      exposure.addLeg(sym, side, resolved.usd, `asset:${aliases[0]}`);
    }
  }

  // ---- 14. 待确认告警、L205 冲突与近期急停记录 ----
  let alertsSummary: AlertsOverviewSummary = {
    available: false,
    unackedCounts: { total: 0, p0: 0, p1: 0 },
    recentUnacked: [],
    quietActive: false,
    quietUntil: null,
  };
  if (collectors.alerts) {
    const rawUnacked = safeSync(() => collectors.alerts!.unacked(10));
    const rawPolicy = safeSync(() => collectors.alerts!.policyView());
    if (isObj(rawUnacked)) {
      const counts = isObj(rawUnacked.counts) ? rawUnacked.counts : null;
      const items = Array.isArray(rawUnacked.items) ? rawUnacked.items.filter(isObj) : [];
      const quiet = isObj(rawPolicy) && isObj(rawPolicy.quiet) ? rawPolicy.quiet : null;
      alertsSummary = {
        available: true,
        unackedCounts: {
          total: counts ? (numOrNull(counts.total) ?? items.length) : items.length,
          p0: counts ? (numOrNull(counts.p0) ?? 0) : 0,
          p1: counts ? (numOrNull(counts.p1) ?? 0) : 0,
        },
        recentUnacked: items.slice(0, 10).map(item => ({
          id: numOrNull(item.id) ?? 0,
          createdAt: numOrNull(item.createdAt) ?? 0,
          severity: item.severity === 'P0' || item.severity === 'P1' ? item.severity : 'P2',
          category: strOrNull(item.category),
          title: cleanText(item.title, 80) ?? '未命名告警',
          text: cleanText(item.text, 160) ?? '',
        })),
        quietActive: quiet?.active === true,
        quietUntil: quiet ? numOrNull(quiet.until) : null,
      };
    }
  }

  const l205Raw = collectors.readL205 ? safeSync(collectors.readL205) : null;
  const l205Summary = normalizeL205View(l205Raw);

  const killSwitchSummary: KillSwitchOverviewSummary = collectors.killSwitchSnapshot
    ? collectors.killSwitchSnapshot(10)
    : { available: false, inProgress: false, lastEvent: null, recentEvents: [], storeError: null };

  // ---- 15. 汇总统计与统一风险分级 ----
  // Simulated items (shadow/observe/paper with nothing live) stay listed but out of every count and level.
  const countedStrategies = strategies.filter(st => st.simulated !== true);
  const strategySummary: StrategyHealthSummary = {
    totalEnabled: countedStrategies.length,
    running: 0,
    paused: 0,
    stopped: 0,
    error: 0,
    attention: 0,
    idle: 0,
    attentionTotal: 0,
    pendingTotal: 0,
    simulated: strategies.length - countedStrategies.length,
  };
  for (const st of countedStrategies) {
    strategySummary[st.state] += 1;
    strategySummary.attentionTotal += st.attentionCount;
    strategySummary.pendingTotal += st.pendingCount;
  }

  const finalizedExposure = exposure.finalize();
  const marginLevel = worstLevel(...venueMargins.map(m => m.level));
  const defiLevel = worstLevel(...defiHealth.map(d => d.level));
  const dataQualityPartial = missingSources.length > 0;
  const riskLevel = worstLevel(
    finalizedExposure.level,
    marginLevel,
    defiLevel,
    dataQualityPartial ? 'warn' : 'normal',
  );

  const assetLevel: RiskLevel = assetSummary.error ? 'danger' : assetSummary.stale ? 'warn' : 'normal';
  const strategyLevel = worstLevel(...countedStrategies.map(s => s.level));
  const alertLevel: RiskLevel = alertsSummary.unackedCounts.p0 > 0 ? 'danger'
    : alertsSummary.unackedCounts.p1 > 0 ? 'warn' : 'normal';
  const l205Level: RiskLevel = l205Summary.conflictCount > 0 || l205Summary.failClosed
    ? 'danger'
    : l205Summary.degradedProviderCount > 0 ? 'warn' : 'normal';
  const ksLevel: RiskLevel = killSwitchSummary.lastEvent && !killSwitchSummary.lastEvent.allConfirmedStopped
    ? 'danger' : 'normal';

  const overallLevel = worstLevel(assetLevel, strategyLevel, riskLevel, alertLevel, l205Level, ksLevel);

  return {
    generatedAt: now,
    overallLevel,
    asset: assetSummary,
    strategySummary,
    strategies,
    risk: {
      level: riskLevel,
      totalGrossNotionalUsd: finalizedExposure.totalGrossNotionalUsd,
      totalNetDeltaUsd: finalizedExposure.totalNetDeltaUsd,
      symbolExposures: finalizedExposure.symbolExposures,
      venueMargins,
      defiHealth,
      dataQuality: {
        partial: dataQualityPartial,
        missingSources: [...new Set(missingSources)],
        note: dataQualityPartial ? `部分数据源缺失或异常（${[...new Set(missingSources)].join('、')}），聚合敞口可能不完整`
          + (missingPrices.length ? '。仅计入已估价金额，缺价合约为 ' + missingPrices.join('、') : '') : null,
      },
    },
    alerts: alertsSummary,
    l205: l205Summary,
    killSwitch: killSwitchSummary,
  };
}
