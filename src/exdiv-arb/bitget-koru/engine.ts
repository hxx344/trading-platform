import { dispatchAlerts, tradingEvents } from './monitor.ts';
import { tradable } from './economics.ts';
import { portfolio, statement } from './portfolio.ts';
import type { DeskView, Statement, VenueEvent } from './desk-model.ts';
import { stressPlan, type StressAccount } from './stress.ts';
// Bitget 50× 跨所四腿 + 海力士保证金护盾 核心执行引擎（docs/exdiv-arb.md 2026-12-24 节）。
// 严格落实：
// - 方向双层硬护卫（严禁 Bitget 开空 KORU / 对手所开多 KORU）；
// - 派息队列与条款强门禁（条款变更自动递增 termsRevision 并清零 confirmed；L084 只减豁免）；
// - 除息瞬时 -5% 滞后防爆仓护栏（计入外部仓位与分档 IM/MM）；
// - 甜点档硬帽 + 海力士 50/50 拆分 + 1:1 股数匹配；
// - L205 共用账户保护（external = remote - owned，只减绝不误平外部仓）；
// - L039/L093/L207/L212/L233/L234 完整状态机与优雅停机；
// - 全部 14 项写操作幂等 requestId 回执。
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { add, cmp, floorToStep, fromUnits, isZero, min as decMin, mul, sub } from '../../decimal.ts';
import { anySignal } from '../../any-signal.mjs';
import { singleFlight } from '../../legs/single-flight.ts';
import { createBitgetUtaPositionLookup } from '../../live/bitget.ts';
import { sanitizeErrorText } from '../types.ts';
import { createBitgetKoruAccounts, maskUid, sameDedicatedBinding, type ResolvedAccountCredentials, type SavedDedicatedAccount } from './accounts.ts';
import {
  createBinanceClient,
  createBitgetClient,
  createOkxClient,
  readPositionSnapshot,
  type RemoteBalanceInfo,
  type RemotePendingOrderInfo,
  type RemotePositionInfo,
  type VenuePrivateClient,
} from './clients.ts';
import { budgetOf, checkSendQuote, depthBudget, marginDelta, openingBudgetPrice, orderPrice, planSlices, proportionalShares, sharedStep } from './execution.ts';
import { deviationRisk, pairMinimum, pairsFor, progressFor, scaleLeg } from './parallel.ts';
import { executePairs } from './paired-runner.ts';
import { createBitgetKoruMarket } from './market.ts';
import {
  L039_DEFAULT_MISS_WINDOW_MS,
  L234_DEFAULT_WINDOW_MS,
  computeSharedMainUidGroups,
  ensureAccountPosition,
  executeSingleOrder,
  maskJobForView,
  matchesTaskOrder,
  matchesBinding,
  observeTaskPending,
  observeUtaIdentity,
  orderReduceBeforeAdd,
  reconcileUncertainOrder,
  reviewRotatedOrder,
  selectNextOkxPoolCandidate,
  sleepAbortable,
  withPhaseSignal,
  type OrderRunnerDeps,
} from './order-runner.ts';
import {
  executionRule,
  pairOrderType,
  positionRestriction,
  assertAllowedDirection,
  commonCoarserStep,
  computeCapitalPlan,
  computeDividendTermsHash,
  computeExposureView,
  computeExternalSignedQty,
  computeRiskView,
  decAbs,
  decMax,
  detectFundingTrap,
  divFloorToStep,
  evaluateDividendTermsGate,
  findLegQuote,
  getActiveHynixSymbols,
  getTiersFor,
  isInReduceOnlyWindow,
  numberToDecimal,
  parseUtc8TimestampMs,
  planAlignedFourLegShares,
  planRepairOrders,
  referencePriceOfLeg,
  sumDecimals,
  validateOrderAgainstSpec,
} from './pricing.ts';
import {
  defaultAccountPositionRecord,
  emptyQtyBySymbol,
  hasAnyOwnedQty,
  openBitgetKoruStore,
  type BitgetKoruAccountPositionRecord,
  type BitgetKoruPoolAccountRecord,
  type BitgetKoruStore,
} from './store.ts';
import {
  ALL_SYMBOLS,
  BitgetKoruError,
  KORU_SYMBOL,
  MIN_BITGET_LAG_BUFFER_FLOOR_PCT,
  MIN_LAG_DROP_PCT_FLOOR,
  SKHYNIX_SYMBOL,
  SKHY_SYMBOL,
  defaultBitgetKoruConfig,
  type BinanceAccountMode,
  type ClassicLimits,
  type BitgetKoruAccountSource,
  type BitgetKoruAccountView,
  type BitgetKoruConfig,
  type BitgetKoruEngine,
  type BitgetKoruEngineOptions,
  type BitgetKoruJob,
  type BitgetKoruL205Claim,
  type BitgetKoruMarketView,
  type BitgetKoruOpName,
  type BitgetKoruOrderRecord,
  type BitgetKoruOrderRole,
  type BitgetKoruPreview,
  type BitgetKoruPreviewLeg,
  type BitgetKoruStateView,
  type BitgetKoruSymbol,
  type BitgetKoruTradeRequestRecord,
  type BitgetKoruVenue,
  type BitgetKoruWriteContext,
  type CounterVenue,
  type DividendBasis,
  type ExternalPositionInfo,
  type HandoffMode,
  type HynixSplitMode,
  type PoolFaultPolicy,
  type RepairMode,
  type TradingAccountOption,
} from './types.ts';

const DEFAULT_SETTLE_TIMEOUT_MS = 10_000;
const DEFAULT_HANDOFF_MIN_GAP_MS = 3_000;
const MARKET_CACHE_MAX_AGE_MS = 15_000;
const PREVIEW_TTL_MS = 5 * 60_000;
const MAX_PREVIEW_SNAPSHOTS = 64;

const SECRET_FIELD_NAMES = new Set(['apiKey', 'apiSecret', 'passphrase']);

function stripSecretsForHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretsForHash);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD_NAMES.has(k) && typeof v === 'string') {
        out[k] = `sha256:${createHash('sha256').update(v).digest('hex').slice(0, 12)}`;
      } else {
        out[k] = stripSecretsForHash(v);
      }
    }
    return out;
  }
  return value;
}

function hashPayload(op: string, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify({ op, payload: stripSecretsForHash(payload) })).digest('hex');
}

function parseRequestId(input: Record<string, unknown>, context?: BitgetKoruWriteContext): string {
  const raw = context?.requestId ?? input.requestId;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  throw new BitgetKoruError(400, 'invalid_request_id', '缺少有效的 requestId');
}

function roleForLeg(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol, kind: 'open' | 'close' | 'rebalance' | 'repair'): BitgetKoruOrderRole {
  if (kind === 'rebalance') {
    if (symbol === KORU_SYMBOL) return 'rk';
    return symbol === SKHYNIX_SYMBOL ? 'rs' : 'ra';
  }
  if (kind === 'repair') {
    if (symbol === KORU_SYMBOL) return 'qk';
    return symbol === SKHYNIX_SYMBOL ? 'qs' : 'qa';
  }
  if (venue === 'bitget') {
    if (kind === 'open') return symbol === KORU_SYMBOL ? 'bk' : symbol === SKHYNIX_SYMBOL ? 'bs' : 'ba';
    return symbol === KORU_SYMBOL ? 'ck' : symbol === SKHYNIX_SYMBOL ? 'cs' : 'ca';
  }
  if (kind === 'open') return symbol === KORU_SYMBOL ? 'ok' : symbol === SKHYNIX_SYMBOL ? 'os' : 'oa';
  return symbol === KORU_SYMBOL ? 'xk' : symbol === SKHYNIX_SYMBOL ? 'xs' : 'xa';
}

interface RemoteAccountCache {
  binding?: string | null;
  confirmPositions?: () => void;
  classicLimits?: ClassicLimits;
  ownedBeforeRead?: Record<BitgetKoruSymbol, string>;
  utaLeverage?: Record<string, number>;
  balance: RemoteBalanceInfo | null;
  positions: RemotePositionInfo[];
  pendingOrders: RemotePendingOrderInfo[];
  pendingAlgos: RemotePendingOrderInfo[];
  error: string | null;
  updatedAt: number;
}

export function createBitgetKoruEngine(options: BitgetKoruEngineOptions): BitgetKoruEngine {
  const now = options.now ?? Date.now;
  const ownsStore = !options.store;
  const store: BitgetKoruStore = options.store ?? openBitgetKoruStore(options.dataDir, now, options.assertWriter);
  const settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const handoffMinGapMs = options.handoffMinGapMs ?? DEFAULT_HANDOFF_MIN_GAP_MS;
  const l039MissWindowMs = options.l039MissWindowMs ?? L039_DEFAULT_MISS_WINDOW_MS;
  const l234WindowMs = options.l234WindowMs ?? L234_DEFAULT_WINDOW_MS;

  const notify = (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string): void => {
    try { options.notify?.(category, sanitizeErrorText(text, 600)); } catch { /* isolate notifier errors */ }
  };

  const accounts = createBitgetKoruAccounts({
    dataDir: options.dataDir,
    now,
    nativeBitget: options.nativeBitget,
    nativeBinance: options.nativeBinance,
    oilBinance: options.oilBinance,
    nativeOkx: options.nativeOkx,
    oilOkx: options.oilOkx,
    readAssetReadOnlyKeys: options.readAssetReadOnlyKeys,
  });

  const marketReader = createBitgetKoruMarket({
    fetchImpl: options.fetch,
    now,
    timeoutMs: settleTimeoutMs,
  });

  const utaPositions = createBitgetUtaPositionLookup({ fetchImpl: options.fetch, now, monotonic: options.monotonic, timeoutMs: settleTimeoutMs });
  const bitgetClient = createBitgetClient({ fetchImpl: options.fetch, now, timeoutMs: settleTimeoutMs,
    async readUtaPositions(account, signal) {
      const creds = account.credentials;
      const stamp = bindingStamp(account);
      if (account.venue !== 'bitget' || !stamp || account.uid !== creds.bitgetUtaUid || !creds.passphrase) {
        throw new Error('Bitget 统一账户持仓读取时账户已变化');
      }
      return utaPositions({ ...creds, passphrase: creds.passphrase }, stamp, signal, positionGuard(account.accountId, stamp));
    },
    currentMarketRule: symbol => findLegQuote(marketState, 'bitget', symbol)?.spec ?? null });
  const binanceClient = createBinanceClient({ fetchImpl: options.fetch, now, timeoutMs: settleTimeoutMs,
    currentMarketRule: symbol => findLegQuote(marketState, 'binance', symbol)?.spec ?? null });
  const okxClient = createOkxClient({
    fetchImpl: options.fetch, now, timeoutMs: settleTimeoutMs,
    currentSpec: symbol => findLegQuote(marketState, 'okx', symbol)?.spec ?? null,
  });
  const clientOf = (venue: BitgetKoruVenue): VenuePrivateClient =>
    venue === 'bitget' ? bitgetClient : venue === 'binance' ? binanceClient : okxClient;

  // 内存运行态
  let memoryLedgerBlocked = store.getLedgerState().ledgerBlocked;
  let memoryLedgerBlockedReason = store.getLedgerState().ledgerBlockedReason;
  let stopped = false;
  let stopController = new AbortController();
  let mutationPending = false;
  let refreshEpoch = 0;
  let stopEpoch = 0;
  let activeJob: BitgetKoruJob | null = null;
  let activeJobId: string | null = null;
  let activeRunPromise: Promise<void> | null = null;
  let checkWaitingAccounts: (() => Promise<void>) | null = null;
  let activeTokenUid: string | null = store.getLedgerState().tokenHolderUid;
  const activeJobUids = new Set<string>();
  const isolatedOkxUids = new Set<string>();
  const knownPeerOwned = new Map<string, Record<BitgetKoruSymbol, string>>();
  for (const pos of store.listAccountPositions()) {
    if (pos.knownPeerOwnedBySymbol) {
      knownPeerOwned.set(`${pos.venue}:${pos.uid}`, { ...emptyQtyBySymbol(), ...pos.knownPeerOwnedBySymbol });
    }
  }
  const inFlightRequests = new Map<string, { subject: string; op: BitgetKoruOpName; digest: string; promise: Promise<unknown> }>();
  const previewSnapshots = new Map<string, {
    preview: BitgetKoruPreview;
    paramsDigest: string;
    positionStamp: string;
    configRevision: number;
    termsRevision: number;
    termsHash: string | null;
    accountId: string | null;
    mode: RepairMode | null;
  }>();

  const remoteCache = new Map<string, RemoteAccountCache>();
  const cacheKey = (venue: BitgetKoruVenue, uid: string): string => `${venue}:${uid}`;

  function expectedSideOf(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol): 'long' | 'short' {
    if (venue === 'bitget') return symbol === KORU_SYMBOL ? 'long' : 'short';
    return symbol === KORU_SYMBOL ? 'short' : 'long';
  }

  function isMarketStaleForVenue(counterVenue: CounterVenue, maxBookAgeMs: number, nowMs: number): boolean {
    let minEffective = Infinity;
    for (const venue of ['bitget', counterVenue] as const) {
      const cfg = store.getConfig();
      const required = new Set<BitgetKoruSymbol>([KORU_SYMBOL]);
      if (cfg.hynixRatio > 0) for (const h of getActiveHynixSymbols(cfg.hynixSplitMode)) required.add(h.symbol);
      for (const r of store.listPoolAccounts(venue)) {
        const pos = store.getAccountPosition(venue, r.uid);
        for (const sym of ALL_SYMBOLS) if (!isZero(pos?.ownedQtyBySymbol[sym] ?? '0')) required.add(sym);
        for (const p of remoteCache.get(cacheKey(venue, r.uid))?.positions ?? []) required.add(p.symbol);
      }
      for (const sym of required) {
        const leg = findLegQuote(marketState, venue, sym);
        if (!leg || leg.error !== null || leg.effectiveBookAt === null) return true;
        if (leg.effectiveBookAt < minEffective) minEffective = leg.effectiveBookAt;
      }
    }
    return !Number.isFinite(minEffective) || nowMs - minEffective > maxBookAgeMs;
  }

  function needsClassicLimits(rec: BitgetKoruPoolAccountRecord): boolean {
    return (rec.venue === 'bitget' && !rec.uta) || (rec.venue === 'binance' && rec.accountMode === 'standard');
  }

  function classicLimitsFor(rec: BitgetKoruPoolAccountRecord | null): ClassicLimits | undefined {
    if (!rec || !needsClassicLimits(rec)) return undefined;
    return remoteCache.get(cacheKey(rec.venue, rec.uid))?.classicLimits ?? {};
  }

  function isAccountCacheFresh(rec: BitgetKoruPoolAccountRecord, maxBookAgeMs: number, nowMs: number): boolean {
    const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
    try { cache?.confirmPositions?.(); } catch { return false; }
    return Boolean(
      cache
      && cache.balance !== null
      && cache.error === null
      && cache.updatedAt > 0 && nowMs >= cache.updatedAt
      && nowMs - cache.updatedAt <= maxBookAgeMs
      && cache.binding && cache.binding === bindingStamp(resolvePoolRecord(rec)),
    );
  }

  function sameSideRemoteQty(positions: readonly RemotePositionInfo[], venue: BitgetKoruVenue, symbol: BitgetKoruSymbol): string {
    const side = expectedSideOf(venue, symbol);
    return positions
      .filter(p => p.symbol === symbol && p.side === side)
      .reduce((acc, p) => add(acc, p.qty), '0');
  }

  function updateKnownPeerOwnedFromSnapshot(
    rec: BitgetKoruPoolAccountRecord,
    positions: readonly RemotePositionInfo[],
  ): void {
    const key = cacheKey(rec.venue, rec.uid);
    const prev = knownPeerOwned.get(key) ?? emptyQtyBySymbol();
    const pos = store.getAccountPosition(rec.venue, rec.uid);
    // 未核清的自身成交不可随刷新变成外仓。跨重启沿用发单前冻结的值。
    if (pos?.status === 'attention' || pos?.reductionPending || store.listUnresolvedOrdersByVenueUid(rec.venue, rec.uid).length) return;
    const next = { ...prev };
    for (const sym of ALL_SYMBOLS) {
      const owned = pos?.ownedQtyBySymbol[sym] ?? '0';
      const sameSide = sameSideRemoteQty(positions, rec.venue, sym);
      const observedPeer = cmp(sameSide, owned) > 0 ? sub(sameSide, owned) : '0';
      // 仅当模块当前归属为 0 时允许随远端下降收缩 knownPeer；持有归属仓时保守不缩减以防 ADL 误平他方仓位（L205）
      next[sym] = isZero(owned) ? observedPeer : decMax(prev[sym] ?? '0', observedPeer);
    }
    if (pos) {
      const changed = ALL_SYMBOLS.some(sym => (pos.knownPeerOwnedBySymbol?.[sym] ?? '0') !== next[sym]);
      if (changed) {
        pos.knownPeerOwnedBySymbol = { ...next };
        pos.updatedAt = now();
        pos.revision++;
        store.saveAccountPosition(pos);
      }
    }
    knownPeerOwned.set(key, next);
  }

  // 锁内只允许提高已知外仓下限。即便本次随后拒单，也不能丢失 ADL 前观察到的超额。
  type LockedEvidence = {
    reductions: Map<string, string>;
    // 读取开始时的归属与在途委托。只允许这些合约的已知变化，不松动其它合约。
    concurrent?: { before: Record<BitgetKoruSymbol, string>; orders: BitgetKoruOrderRecord[] };
  };
  function recordLockedPositions(
    rec: BitgetKoruPoolAccountRecord,
    positions: readonly RemotePositionInfo[],
    evidence: LockedEvidence,
  ): boolean {
    const pos = store.getAccountPosition(rec.venue, rec.uid);
    if (!pos || (!evidence.concurrent && store.listUnresolvedOrdersByVenueUid(rec.venue, rec.uid).length)) return false;
    const key = cacheKey(rec.venue, rec.uid);
    if (pos.reductionPending && !ALL_SYMBOLS.some(sym => evidence.reductions.has(`${key}:${sym}`))) return true;
    const next = { ...emptyQtyBySymbol(), ...pos.knownPeerOwnedBySymbol, ...knownPeerOwned.get(key) };
    let changed = false;
    for (const sym of ALL_SYMBOLS) {
      const own = pos.ownedQtyBySymbol[sym];
      const actual = sameSideRemoteQty(positions, rec.venue, sym);
      const live = evidence.concurrent?.orders.filter(o => o.venue === rec.venue && o.uid === rec.uid && o.symbol === sym
        && !o.reduceOnly && ['intent', 'working', 'partially_filled', 'uncertain'].includes(o.status)) ?? [];
      const unbooked = add(...live.map(o => sub(o.qty, o.bookedFilledQty)));
      const ceiling = decMax(evidence.concurrent?.before[sym] ?? '0', add(own, unbooked));
      if (cmp(actual, add(ceiling, next[sym])) <= 0) continue;
      const reduced = evidence.reductions.get(`${key}:${sym}`) ?? '0';
      if (!isZero(reduced)) {
        // 减前读数能解释的部分不能归为外仓。暂停本户，等待独立双读收敛。
        pos.reductionPending = true;
        pos.status = 'attention';
        pos.attentionReason = '只减后实仓未收敛，请先按原号核对';
      }
      const maxOwn = decMax(ceiling, add(own, reduced));
      if (cmp(actual, add(maxOwn, next[sym])) > 0) next[sym] = sub(actual, maxOwn);
      changed = true;
    }
    if (changed) {
      try {
        store.saveAccountPosition({ ...pos, knownPeerOwnedBySymbol: next, revision: pos.revision + 1, updatedAt: now() });
        knownPeerOwned.set(key, next);
      } catch (err) {
        markLedgerBlocked(key, '锁内外仓下限写盘失败，禁止继续交易');
        throw err;
      }
    }
    return changed;
  }

  function computeL205SafeReduceCap(
    rec: BitgetKoruPoolAccountRecord,
    pos: BitgetKoruAccountPositionRecord,
    sym: BitgetKoruSymbol,
    positions: readonly RemotePositionInfo[],
  ): string {
    const owned = pos.ownedQtyBySymbol[sym] ?? '0';
    const sameSideRemote = sameSideRemoteQty(positions, rec.venue, sym);
    const peerOwned = knownPeerOwned.get(cacheKey(rec.venue, rec.uid))?.[sym] ?? '0';
    const available = cmp(sameSideRemote, peerOwned) > 0 ? sub(sameSideRemote, peerOwned) : '0';
    return decMin(owned, available);
  }

  function positionStamp(): string {
    return hashPayload('positions', {
      accounts: store.listPoolAccounts().map(r => [r.venue, r.uid, r.accountId, r.enabled, r.updatedAt, r.accountMode, r.posMode, r.uta,
        bindingStamp(resolvePoolRecord(r))]),
      positions: store.listAccountPositions().map(p => [p.venue, p.uid, p.status, p.revision, p.ownedQtyBySymbol, p.knownPeerOwnedBySymbol]),
      unresolved: store.listUnresolvedOrders().map(o => o.clOrdId),
    });
  }

  function storePreviewSnapshot(
    preview: BitgetKoruPreview,
    paramsDigest: string,
    termsRevision: number,
    termsHash: string | null,
    accountId: string | null = null,
    mode: RepairMode | null = null,
  ): BitgetKoruPreview {
    const t = now();
    for (const [k, snap] of previewSnapshots) {
      if (t > snap.preview.expiresAt) previewSnapshots.delete(k);
    }
    while (previewSnapshots.size >= MAX_PREVIEW_SNAPSHOTS) {
      const oldest = previewSnapshots.keys().next().value;
      if (oldest === undefined) break;
      previewSnapshots.delete(oldest);
    }
    previewSnapshots.set(preview.previewId, {
      preview: structuredClone(preview),
      paramsDigest,
      positionStamp: positionStamp(),
      configRevision: store.getConfig().revision,
      termsRevision,
      termsHash,
      accountId,
      mode,
    });
    return preview;
  }

  function assertPreviewMatchesExecution(
    action: 'open' | 'close' | 'rebalance' | 'repair',
    input: Record<string, unknown>,
    paramsDigest: string,
  ): {
    preview: BitgetKoruPreview;
    accountId: string | null;
    mode: RepairMode | null;
  } {
    const previewId = typeof input.previewId === 'string' ? input.previewId.trim() : '';
    const snap = previewId ? previewSnapshots.get(previewId) : undefined;
    const t = now();
    if (!snap || t > snap.preview.expiresAt || snap.preview.action !== action) {
      throw new BitgetKoruError(409, 'preview_stale', '预览已过期、已使用或不存在，请重新预览确认');
    }
    if (typeof input.requestDigest !== 'string' || input.requestDigest !== snap.preview.requestDigest) {
      throw new BitgetKoruError(409, 'preview_stale', '预览摘要 requestDigest 不匹配，请重新预览确认');
    }
    if (snap.paramsDigest !== paramsDigest) {
      throw new BitgetKoruError(409, 'preview_stale', '执行参数与预览快照不一致，请重新预览确认');
    }
    const cfg = store.getConfig();
    if (!snap.preview.l084Exempt) {
      const curHash = computeDividendTermsHash(cfg.dividendTerms);
      if (
        cfg.dividendTerms.termsRevision !== snap.termsRevision
        || curHash !== snap.termsHash
        || (input.expectedTermsRevision !== undefined && input.expectedTermsRevision !== cfg.dividendTerms.termsRevision)
        || (input.expectedTermsHash !== undefined && input.expectedTermsHash !== curHash)
      ) {
        throw new BitgetKoruError(409, 'dividend_terms_changed', '派息条款已变更，预览已失效，请重新核实并预览');
      }
      if (cfg.revision !== snap.configRevision) {
        throw new BitgetKoruError(409, 'preview_stale', '配置已变更（revision 不匹配），旧预览已失效，请重新预览确认');
      }
    }
    if (snap.positionStamp !== positionStamp() || cfg.revision !== snap.configRevision) {
      throw new BitgetKoruError(409, 'preview_stale', '账户、持仓或策略已变更，请重新预览');
    }
    return { preview: snap.preview, accountId: snap.accountId, mode: snap.mode };
  }

  async function runL233DualReadZeroPending(
    rec: BitgetKoruPoolAccountRecord,
    resolved: ResolvedAccountCredentials,
    signal: AbortSignal,
  ): Promise<{ p1: RemotePositionInfo[]; p2: RemotePositionInfo[]; confirm(): void }> {
    const client = clientOf(rec.venue);
    const bm: BinanceAccountMode | undefined = rec.venue === 'binance'
      ? (rec.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
      : undefined;
    const [p1, ord1] = await Promise.all([
      withPhaseSignal(settleTimeoutMs, s => readPositionSnapshot(client, resolved, s, bm), [signal]),
      withPhaseSignal(settleTimeoutMs, s => client.readPendingOrders(resolved.credentials, s, bm), [signal]),
    ]);
    signal.throwIfAborted();
    assertOriginalAccount(resolved);
    p1.confirm?.();
    if (ord1.orders.length > 0 || ord1.algos.length > 0) {
      throw new BitgetKoruError(409, 'pending_orders_detected', `L233 首读发现 ${ord1.orders.length} 笔挂单 / ${ord1.algos.length} 笔条件单，拒绝放行`);
    }
    const r1Mono = performance.now();
    const waitMs = handoffMinGapMs;
    if (waitMs > 0) await sleepAbortable(waitMs, signal);
    if (performance.now() - r1Mono < handoffMinGapMs - 1) {
      throw new BitgetKoruError(409, 'handoff_gap_not_met', `L233 双读间隔不足 ${handoffMinGapMs}ms，拒绝放行`);
    }
    const [p2, ord2] = await Promise.all([
      withPhaseSignal(settleTimeoutMs, s => readPositionSnapshot(client, resolved, s, bm), [signal]),
      withPhaseSignal(settleTimeoutMs, s => client.readPendingOrders(resolved.credentials, s, bm), [signal]),
    ]);
    if (ord2.orders.length > 0 || ord2.algos.length > 0) {
      throw new BitgetKoruError(409, 'pending_orders_detected', `L233 复读发现 ${ord2.orders.length} 笔挂单 / ${ord2.algos.length} 笔条件单，拒绝放行`);
    }
    const confirm = () => {
      signal.throwIfAborted();
      stopController.signal.throwIfAborted();
      options.assertWriter?.();
      assertOriginalAccount(resolved);
      p1.confirm?.();
      p2.confirm?.();
    };
    confirm();
    return { p1: p1.positions, p2: p2.positions, confirm };
  }

  let marketState: BitgetKoruMarketView = {
    refreshedAt: null,
    stale: true,
    koruDiscountRealizedPct: options.readKoruDiscountPct?.() ?? null,
    fundingTrap: {
      active: false,
      severity: 'none',
      reason: null,
      nextSettlementUtc8: null,
      netCycleBps: null,
      netDailyBps: null,
      trappedSymbols: [],
    },
    legs: [],
    errors: [],
  };

  const markLedgerBlocked = (uidKey: string, reason: string): void => {
    memoryLedgerBlocked = true;
    memoryLedgerBlockedReason = reason;
    try {
      const ledger = store.getLedgerState();
      ledger.ledgerBlocked = true;
      ledger.ledgerBlockedReason = reason;
      if (!ledger.ledgerBlockedUids.includes(uidKey)) ledger.ledgerBlockedUids.push(uidKey);
      ledger.revision += 1;
      ledger.updatedAt = now();
      store.saveLedgerState(ledger);
    } catch {
      // memoryLedgerBlocked already latched
    }
    notify('exdiv-arb-fault', `【Bitget 50× 四腿 严重告警】账本锁停：${reason}`);
  };

  const runnerDeps = (): OrderRunnerDeps => {
    const cfg = store.getConfig();
    return {
      store,
      now,
      getClient: clientOf,
      assertWriter: () => options.assertWriter?.(),
      beforeCancel: assertOriginalAccount,
      beforePlace: assertOriginalAccount,
      onLedgerBlocked: markLedgerBlocked,
      settleTimeoutMs,
      l234WindowMs,
      l039MissWindowMs,
      chaseWaitMs: options.chaseWaitMs ?? cfg.chaseWaitMs,
      maxChaseAttempts: options.maxChaseAttempts ?? cfg.maxChaseAttempts,
    };
  };

  // 启动接管：不盲目发单或撤单，将未决订单及所有遗留 running 任务涉及账户标为 attention，保留 L205 占仓锁
  const startupUnresolved = store.listUnresolvedOrders();
  const startupRunningJobs = store.listActiveJobs().filter(j => j.status === 'running');
  if (startupUnresolved.length > 0 || startupRunningJobs.length > 0) {
    const touched = new Set<string>();
    const markPosAttention = (venue: BitgetKoruVenue, uid: string, accountId: string, source: BitgetKoruAccountSource, reason: string): void => {
      const key = `${venue}:${uid}`;
      if (touched.has(key)) return;
      touched.add(key);
      const pos = store.getAccountPosition(venue, uid)
        ?? defaultAccountPositionRecord(venue, uid, accountId, source, now());
      pos.status = 'attention';
      pos.attentionReason = reason;
      pos.revision += 1;
      pos.updatedAt = now();
      store.saveAccountPosition(pos);
    };

    const jobIds = new Set<string>();
    for (const ord of startupUnresolved) {
      const uid = ord.uid ?? ord.accountId;
      jobIds.add(ord.jobId);
      const rec = store.getPoolAccountByVenueUid(ord.venue, uid);
      markPosAttention(
        ord.venue,
        uid,
        rec?.accountId ?? ord.accountId,
        rec?.kind ?? 'dedicated',
        `重启发现未决委托 ${ord.clOrdId}（status=${ord.status}），须人工 reconcile 核清`,
      );
    }
    for (const j of startupRunningJobs) {
      jobIds.add(j.id);
      for (const ord of j.orders) {
        const uid = ord.uid ?? ord.accountId;
        const rec = store.getPoolAccountByVenueUid(ord.venue, uid);
        markPosAttention(
          ord.venue,
          uid,
          rec?.accountId ?? ord.accountId,
          rec?.kind ?? 'dedicated',
          `进程重启前任务 ${j.id} 处于 running，已冻结等待人工核单与交接`,
        );
      }
      // 若崩溃在两腿之间或首个意图落盘前，保守将 tokenHolderUid 与所有启用账户标 attention
      const holderUid = store.getLedgerState().tokenHolderUid;
      if (holderUid) {
        const holderRec = store.getPoolAccountByVenueUid('okx', holderUid);
        if (holderRec) {
          markPosAttention('okx', holderUid, holderRec.accountId, holderRec.kind, `进程重启前任务 ${j.id} 处于 running（持令牌账户）`);
        }
      }
      for (const rec of store.listPoolAccounts().filter(r => r.enabled)) {
        markPosAttention(rec.venue, rec.uid, rec.accountId, rec.kind, `进程重启前任务 ${j.id} 处于 running，请核实实仓后交接`);
      }
    }
    for (const jid of jobIds) {
      const j = store.getJob(jid);
      if (j && j.status === 'running') {
        j.status = 'attention';
        if (j.schedule) j.schedule.nextAt = null;
        if (j.parallel) j.parallel.koru.nextAt = j.parallel.hynix.nextAt = null;
        j.message = '进程重启后发现未完成任务或未决委托，已冻结等待人工核单（reconcile）';
        j.updatedAt = now();
        store.upsertJob(j);
      }
    }
  }

  /** 解析指定交易所当前启用的账户记录（含专户池与 native/oil 复用槽位）。 */
  function getBitgetPoolRecord(): BitgetKoruPoolAccountRecord | null {
    const rows = store.listPoolAccounts('bitget');
    return rows.find(r => r.enabled) ?? rows[0] ?? null;
  }

  function getBinancePoolRecord(): BitgetKoruPoolAccountRecord | null {
    const rows = store.listPoolAccounts('binance');
    return rows.find(r => r.enabled) ?? rows[0] ?? null;
  }

  function listOkxPoolRecords(): BitgetKoruPoolAccountRecord[] {
    return store.listPoolAccounts('okx');
  }

  // 导入标识绑定来源和将要被替换的槽位。只有本进程能生成，切换账户或重启后须重新选择。
  const importKey = randomUUID();
  // 绑定摘要只存于本进程。原生账户即便 UID 不变，凭据版本、模式或任一密钥字段变化也须重新预览。
  function bindingStamp(account: ResolvedAccountCredentials | null): string | null {
    if (!account) return null;
    return createHmac('sha256', importKey).update(JSON.stringify([
      account.venue, account.accountId, account.uid, account.mainUid, account.source, account.accountMode, account.posMode,
      account.credentialVersion, account.credentials,
    ])).digest('base64url');
  }
  function assertOriginalAccount(account: ResolvedAccountCredentials) {
    const current = resolvePoolRecord(store.getPoolAccount(account.accountId));
    if (!current || bindingStamp(current) !== bindingStamp(account)) {
      throw new Error('L207 原账户身份或凭据版本已变化，禁止发单或撤单');
    }
  }
  // 可随快照保留的复核只捕获槽位与绑定摘要，不能把账户凭据放进缓存。
  function positionGuard(accountId: string, stamp: string) {
    return () => {
      if (bindingStamp(resolvePoolRecord(store.getPoolAccount(accountId))) !== stamp) {
        throw new Error('Bitget 统一账户持仓读取时账户已变化');
      }
    };
  }
  function tradingAccount(
    venue: TradingAccountOption['venue'],
    source: TradingAccountOption['source'],
    records: BitgetKoruPoolAccountRecord[],
  ): { option: TradingAccountOption; account: ResolvedAccountCredentials } | null {
    const account = venue === 'bitget' ? (source === 'native' ? accounts.resolveBitget(source) : null)
      : accounts.resolveBinance(source);
    if (!account) return null;
    const { accountId, uid, uidMasked, credentials, accountMode } = account;
    const slot = records.find(r => r.venue === venue && r.enabled) ?? records.find(r => r.venue === venue);
    const bound = slot?.accountId === accountId && slot.uid === uid && slot.accountMode === accountMode
      && (venue !== 'bitget' || !!slot.uta === !!credentials.bitgetUtaUid);
    const cleanupPending = bound && !!accounts.getDedicated(venue);
    const importId = createHmac('sha256', importKey)
      .update(JSON.stringify([accountId, uid, credentials, account.credentialVersion, accountMode, slot])).digest('base64url');
    return { option: { venue, source, uidMasked, accountMode, importId, bound, cleanupPending }, account };
  }

  function tradingOptions(records: BitgetKoruPoolAccountRecord[]): TradingAccountOption[] {
    const options: TradingAccountOption[] = [];
    for (const [venue, source] of [['bitget', 'native'], ['binance', 'oil'], ['binance', 'native']] as const) {
      try {
        const candidate = tradingAccount(venue, source, records);
        if (candidate) options.push(candidate.option);
      } catch {
        // 可选来源暂时不可读时不提供该项，不能影响其他已绑定账户的状态与回执。
      }
    }
    return options;
  }

  function resolvePoolRecord(rec: BitgetKoruPoolAccountRecord | null): ResolvedAccountCredentials | null {
    if (!rec) return null;
    const resolved = rec.venue === 'bitget' ? accounts.resolveBitget(rec.kind)
      : rec.venue === 'binance' ? accounts.resolveBinance(rec.kind) : accounts.resolveOkxByAccountId(rec.accountId, rec.kind);
    if (!resolved || resolved.accountId !== rec.accountId || resolved.uid !== rec.uid || resolved.venue !== rec.venue) return null;
    if (rec.kind === 'dedicated' && rec.mainUid !== resolved.mainUid) return null;
    if (rec.venue === 'bitget' && !!rec.uta !== !!resolved.credentials.bitgetUtaUid) return null;
    if (rec.accountMode !== resolved.accountMode || (rec.kind === 'dedicated' && rec.posMode && rec.posMode !== resolved.posMode)) return null;
    return { ...resolved, posMode: rec.posMode ?? resolved.posMode };
  }

  function computeExternalMapForAccount(
    rec: BitgetKoruPoolAccountRecord,
    pos: BitgetKoruAccountPositionRecord,
  ): { externalBySymbol: Record<BitgetKoruSymbol, string>; detected: ExternalPositionInfo[] } {
    const externalBySymbol = emptyQtyBySymbol();
    const detected: ExternalPositionInfo[] = [];
    const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
    if (!cache) return { externalBySymbol, detected };

    for (const sym of ALL_SYMBOLS) {
      const remotePos = cache.positions.filter(p => p.symbol === sym);
      if (remotePos.length === 0) continue;
      let remoteSigned = '0';
      for (const rp of remotePos) remoteSigned = add(remoteSigned, rp.signedQty);
      const ownedAbs = pos.ownedQtyBySymbol[sym] ?? '0';
      // 策略固定方向：Bitget 多 KORU / 空 Hynix；对手所 空 KORU / 多 Hynix
      const expectedSign: 1 | -1 = rec.venue === 'bitget'
        ? (sym === KORU_SYMBOL ? 1 : -1)
        : (sym === KORU_SYMBOL ? -1 : 1);
      const ownedSigned = isZero(ownedAbs) ? '0' : (expectedSign > 0 ? ownedAbs : sub('0', ownedAbs));
      const extSigned = computeExternalSignedQty(remoteSigned, ownedSigned);
      if (!isZero(extSigned)) {
        const extAbs = decAbs(extSigned);
        externalBySymbol[sym] = extAbs;
        const px = referencePriceOfLeg(findLegQuote(marketState, rec.venue, sym)) ?? Number(remotePos[0]!.markPx ?? 0);
        detected.push({
          venue: rec.venue,
          uidMasked: maskUid(rec.venue, rec.uid) ?? '***',
          symbol: sym,
          side: cmp(extSigned, '0') > 0 ? 'long' : 'short',
          remoteQty: decAbs(remoteSigned),
          moduleOwnedQty: ownedAbs,
          externalQty: extAbs,
          notionalUsd: Math.round(Number(extAbs) * (Number.isFinite(px) ? px : 0) * 100) / 100,
          note: 'L205 外部存量仓位：计入分档、IM/MM 与硬帽，但只减绝不误平',
        });
      }
    }
    return { externalBySymbol, detected };
  }

  function buildAccountView(
    venue: BitgetKoruVenue,
    rec: BitgetKoruPoolAccountRecord | null,
    sharedGroup?: string | null,
  ): BitgetKoruAccountView {
    if (!rec) {
      return {
        accountId: `${venue}-unconfigured`,
        venue,
        source: 'dedicated',
        label: `未配置 ${venue.toUpperCase()} 账户`,
        enabled: false,
        configured: false,
        uidMasked: null,
        apiKeyMasked: null,
        accountMode: null,
        posMode: null,
        status: 'missing',
        attentionReason: null,
        equityUsd: null,
        availableUsd: null,
        imUsd: null,
        mmUsd: null,
        maxKoruSharesOverride: null,
        maxHynixUsdOverride: null,
        ownedQtyBySymbol: emptyQtyBySymbol(),
        externalQtyBySymbol: emptyQtyBySymbol(),
        sharedMainUidGroup: null,
        warnings: [],
        error: accounts.revokedReason(),
        updatedAt: null,
      };
    }
    const resolved = resolvePoolRecord(rec);
    const pos = store.getAccountPosition(rec.venue, rec.uid)
      ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, now());
    const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
    const { externalBySymbol } = computeExternalMapForAccount(rec, pos);

    const cfg = store.getConfig();
    const maxKoruCap = rec.maxKoruSharesOverride ?? (venue === 'okx' ? cfg.caps.okxKoruMaxShares : Number.POSITIVE_INFINITY);
    const totalKoru = Number(add(pos.ownedQtyBySymbol[KORU_SYMBOL], externalBySymbol[KORU_SYMBOL]));

    let status: BitgetKoruAccountView['status'] = 'ready';
    if (!rec.enabled) status = 'disabled';
    else if (!resolved) status = 'unavailable';
    else if (pos.status === 'attention' || (pos.reductionPending && !activeJob) || isolatedOkxUids.has(`${rec.venue}:${rec.uid}`)) status = 'attention';
    else if (activeTokenUid === rec.uid && venue === 'okx') status = 'active_token';
    else if (Number.isFinite(maxKoruCap) && totalKoru >= maxKoruCap) status = 'capped';

    const pendingReviewId = rotationScope(rec, resolved);
    const conflictReview = pendingReviewId && conflictScope(rec, resolved);
    return {
      ...(pendingReviewId ? { pendingReviewId } : {}),
      ...(conflictReview ? { conflictReview } : {}),
      accountId: rec.accountId,
      venue,
      source: rec.kind,
      label: rec.label,
      enabled: rec.enabled,
      configured: resolved !== null,
      uidMasked: maskUid(venue, rec.uid),
      apiKeyMasked: resolved?.apiKeyMasked ?? null,
      accountMode: rec.accountMode,
      posMode: rec.posMode,
      status,
      attentionReason: pos.attentionReason,
      equityUsd: cache?.balance?.equityUsd ?? null,
      availableUsd: cache?.balance?.availableUsd ?? null,
      imUsd: cache?.balance?.imUsd ?? null,
      mmUsd: cache?.balance?.mmUsd ?? null,
      maxKoruSharesOverride: rec.maxKoruSharesOverride,
      maxHynixUsdOverride: rec.maxHynixUsdOverride,
      ownedQtyBySymbol: { ...pos.ownedQtyBySymbol },
      externalQtyBySymbol: externalBySymbol,
      sharedMainUidGroup: sharedGroup ?? null,
      warnings: [...rec.warnings],
      error: cache?.error ?? (!resolved ? (accounts.revokedReason() ?? '凭据不可用或已吊销') : null),
      updatedAt: cache?.updatedAt ?? rec.updatedAt,
    };
  }

  function computeAggregateState(): {
    exposure: BitgetKoruStateView['exposure'];
    risk: BitgetKoruStateView['risk'];
    okxViews: BitgetKoruAccountView[];
    bgView: BitgetKoruAccountView;
    bnView: BitgetKoruAccountView;
    attentionAccounts: string[];
    blockedUids: string[];
  } {
    const cfg = store.getConfig();
    const t = now();
    const bgRec = getBitgetPoolRecord();
    const bnRec = getBinancePoolRecord();
    const okxRecs = listOkxPoolRecords();
    const sharedGroups = computeSharedMainUidGroups(okxRecs.map(r => ({ accountId: r.accountId, uid: r.uid, mainUid: r.mainUid })));

    const bgView = buildAccountView('bitget', bgRec);
    const bnView = buildAccountView('binance', bnRec);
    const okxViews = okxRecs.map(r => buildAccountView('okx', r, sharedGroups.get(r.accountId) ?? null));

    const sumQty = (views: readonly BitgetKoruAccountView[], sym: BitgetKoruSymbol): string => {
      let acc = '0';
      for (const v of views) acc = add(acc, v.ownedQtyBySymbol[sym] ?? '0');
      return acc;
    };
    function hasAnyOwnedView(v: BitgetKoruAccountView): boolean {
      return ALL_SYMBOLS.some(s => !isZero(v.ownedQtyBySymbol[s] ?? '0'));
    }
    // 切换 counterVenue 后，旧对手所仍持有本模块归属仓或处于 attention 的账户必须继续计入 exposure 与 risk
    const allCounterViews = [bnView, ...okxViews];
    const counterViews = allCounterViews.filter(v =>
      (cfg.counterVenue === 'binance' && v.venue === 'binance')
      || (cfg.counterVenue === 'okx' && v.venue === 'okx' && v.enabled)
      || hasAnyOwnedView(v)
      || v.status === 'attention',
    );

    const exposure = computeExposureView({
      bitgetLongKoru: bgView.ownedQtyBySymbol[KORU_SYMBOL],
      counterShortKoru: sumQty(counterViews, KORU_SYMBOL),
      bitgetShortSkhynix: bgView.ownedQtyBySymbol[SKHYNIX_SYMBOL],
      counterLongSkhynix: sumQty(counterViews, SKHYNIX_SYMBOL),
      bitgetShortSkhy: bgView.ownedQtyBySymbol[SKHY_SYMBOL],
      counterLongSkhy: sumQty(counterViews, SKHY_SYMBOL),
      market: marketState,
      counterVenue: cfg.counterVenue,
    });

    const externalPositionsDetected: ExternalPositionInfo[] = [];
    const bgTotalNotional: Partial<Record<BitgetKoruSymbol, number>> = {};
    const bgTotalShares: Partial<Record<BitgetKoruSymbol, number>> = {};
    const ctTotalNotional: Partial<Record<BitgetKoruSymbol, number>> = {};
    const ctTotalShares: Partial<Record<BitgetKoruSymbol, number>> = {};
    let ctRemoteMmTotal = 0;
    let hasCtRemoteMm = false;

    const accumulateRecord = (rec: BitgetKoruPoolAccountRecord, isBitget: boolean): void => {
      const pos = store.getAccountPosition(rec.venue, rec.uid)
        ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, t);
      const { detected } = computeExternalMapForAccount(rec, pos);
      externalPositionsDetected.push(...detected);
      const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
      if (!isBitget && cache?.balance?.mmUsd !== null && cache?.balance?.mmUsd !== undefined && Number.isFinite(cache.balance.mmUsd)) {
        ctRemoteMmTotal += cache.balance.mmUsd;
        hasCtRemoteMm = true;
      }
      for (const sym of ALL_SYMBOLS) {
        const ownedQty = pos.ownedQtyBySymbol[sym] ?? '0';
        let totalQtyStr = ownedQty;
        if (cache) {
          const sameSide = sameSideRemoteQty(cache.positions, rec.venue, sym);
          const oppSide: 'long' | 'short' = expectedSideOf(rec.venue, sym) === 'long' ? 'short' : 'long';
          const oppRemote = cache.positions
            .filter(p => p.symbol === sym && p.side === oppSide)
            .reduce((acc, p) => add(acc, p.qty), '0');
          // 若远端减仓小于 owned，取 max(owned, sameSide) + 反向外仓，绝不将差额重复放大名义额
          totalQtyStr = add(decMax(ownedQty, sameSide), oppRemote);
        }
        const totalQty = Number(totalQtyStr);
        if (totalQty <= 0) continue;
        const px = referencePriceOfLeg(findLegQuote(marketState, rec.venue, sym)) ?? 0;
        const notional = totalQty * px;
        if (isBitget) {
          bgTotalNotional[sym] = (bgTotalNotional[sym] ?? 0) + notional;
          bgTotalShares[sym] = (bgTotalShares[sym] ?? 0) + totalQty;
        } else {
          ctTotalNotional[sym] = (ctTotalNotional[sym] ?? 0) + notional;
          ctTotalShares[sym] = (ctTotalShares[sym] ?? 0) + totalQty;
        }
      }
    };

    if (bgRec) accumulateRecord(bgRec, true);
    const seenCounterAcc = new Set<string>();
    const addCounterRec = (r: BitgetKoruPoolAccountRecord | null): void => {
      if (!r || seenCounterAcc.has(r.accountId)) return;
      seenCounterAcc.add(r.accountId);
      accumulateRecord(r, false);
    };
    if (bnRec && (cfg.counterVenue === 'binance' || hasAnyOwnedQty(store.getAccountPosition(bnRec.venue, bnRec.uid) ?? defaultAccountPositionRecord(bnRec.venue, bnRec.uid, bnRec.accountId, bnRec.kind, t)))) {
      addCounterRec(bnRec);
    }
    for (const r of okxRecs) {
      const p = store.getAccountPosition(r.venue, r.uid);
      if ((cfg.counterVenue === 'okx' && r.enabled) || (p && (hasAnyOwnedQty(p) || p.status === 'attention'))) {
        addCounterRec(r);
      }
    }

    const bgEquity = bgView.equityUsd ?? 0;
    const ctEquity = counterViews.reduce((s, v) => s + (v.equityUsd ?? 0), 0);

    const extraGateBlockers: string[] = [];
    if (memoryLedgerBlocked) extraGateBlockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '未知写盘异常'}`);
    const termsGate = evaluateDividendTermsGate(cfg.dividendTerms, t);
    extraGateBlockers.push(...termsGate.blockers);
    if (marketState.fundingTrap.active && marketState.fundingTrap.severity === 'critical' && marketState.fundingTrap.reason) {
      extraGateBlockers.push(marketState.fundingTrap.reason);
    }

    const risk = computeRiskView({
      config: cfg,
      market: marketState,
      utaLeverage: bgRec?.uta ? remoteCache.get(cacheKey(bgRec.venue, bgRec.uid))?.utaLeverage ?? {} : undefined,
      bitgetLimits: classicLimitsFor(bgRec),
      counterLimits: cfg.counterVenue === 'binance' ? classicLimitsFor(bnRec) : undefined,
      bitgetEquityUsd: bgEquity,
      counterEquityUsd: ctEquity,
      bitgetRemoteMmUsd: bgRec ? (remoteCache.get(cacheKey(bgRec.venue, bgRec.uid))?.balance?.mmUsd ?? null) : null,
      counterRemoteMmUsd: hasCtRemoteMm ? ctRemoteMmTotal : null,
      bitgetTotalNotionalBySymbol: bgTotalNotional,
      bitgetTotalSharesBySymbol: bgTotalShares,
      counterTotalNotionalBySymbol: ctTotalNotional,
      counterTotalSharesBySymbol: ctTotalShares,
      externalPositionsDetected,
      extraGateBlockers,
      reduceOnlyWindowActive: termsGate.inReduceOnlyWindow,
    });

    const attentionAccounts: string[] = [];
    for (const pos of store.listAccountPositions()) {
      if (pos.status === 'attention' || (pos.reductionPending && !activeJob)) {
        attentionAccounts.push(`${pos.venue}:${maskUid(pos.venue, pos.uid) ?? '***'}`);
      }
    }
    const ledger = store.getLedgerState();
    const blockedUids = ledger.ledgerBlockedUids.map(item => {
      const sep = item.indexOf(':');
      if (sep < 0) return '***';
      const venue = item.slice(0, sep) as BitgetKoruVenue;
      const uid = item.slice(sep + 1);
      return `${venue}:${maskUid(venue, uid) ?? '***'}`;
    });

    return { exposure, risk, okxViews, bgView, bnView, attentionAccounts, blockedUids };
  }

  function previewPlan(input: Record<string, unknown>) {
    accounts.checkIdentity();
    const cfg = store.getConfig();
    const { counterVenue, hynixSplitMode, hynixRatio, totalCapitalUsd, targetUsd, hours, makerVenue } = input;
    if (makerVenue !== undefined) {
      if (makerVenue !== 'binance' && makerVenue !== 'bitget') throw new BitgetKoruError(400, 'invalid_config', '挂单交易所无效');
      cfg.makerVenue = makerVenue;
    }
    if ((counterVenue !== undefined && counterVenue !== 'binance' && counterVenue !== 'okx')
      || (hynixSplitMode !== undefined && hynixSplitMode !== 'split_50_50' && hynixSplitMode !== 'skhy_only' && hynixSplitMode !== 'skhynix_only')
      || (hynixRatio !== undefined && !(typeof hynixRatio === 'number' && hynixRatio >= 0 && hynixRatio <= 5))
      || (totalCapitalUsd !== undefined && !(typeof totalCapitalUsd === 'number' && totalCapitalUsd > 0 && totalCapitalUsd <= 1e9))
      || (targetUsd !== undefined && !(typeof targetUsd === 'number' && targetUsd >= 1 && targetUsd <= 5e6))
      || (hours != null && !(typeof hours === 'number' && hours > 0 && hours <= 768))) {
      throw new BitgetKoruError(400, 'invalid_config', '试算本金、名义、持有时间或组合无效');
    }
    if (counterVenue) cfg.counterVenue = counterVenue;
    if (hynixSplitMode) cfg.hynixSplitMode = hynixSplitMode;
    if (typeof totalCapitalUsd === 'number') cfg.totalCapitalUsd = totalCapitalUsd;
    if (typeof hynixRatio === 'number') cfg.hynixRatio = hynixRatio;
    const t = now();
    const snapshot = (rec: BitgetKoruPoolAccountRecord | null): StressAccount | null => {
      if (!rec?.enabled || !resolvePoolRecord(rec) || !isAccountCacheFresh(rec, cfg.maxBookAgeMs, t)) return null;
      const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
      const pos = store.getAccountPosition(rec.venue, rec.uid);
      if (!cache || cache.balance?.mmUsd == null || cache.error || pos?.status === 'attention' || pos?.reductionPending
        || cache.pendingOrders.length || cache.pendingAlgos.length) return null;
      const qty = { KORUUSDT: 0, SKHYNIXUSDT: 0, SKHYUSDT: 0 };
      for (const sym of ALL_SYMBOLS) {
        const same = sameSideRemoteQty(cache.positions, rec.venue, sym);
        if (cmp(same, add(pos?.ownedQtyBySymbol[sym] ?? '0', knownPeerOwned.get(cacheKey(rec.venue, rec.uid))?.[sym] ?? '0')) < 0) return null;
        qty[sym] = cache.positions.filter(p => p.symbol === sym).reduce((sum, p) => sum + Number(p.qty), 0);
      }
      const h = rec.venue === 'bitget' ? cfg.caps.bitgetPerContractUsd : rec.venue === 'okx'
        ? rec.maxHynixUsdOverride ?? cfg.caps.okxHynixPerContractUsd : cfg.caps.binanceHynixPerContractUsd;
      const k = rec.venue === 'bitget' ? cfg.caps.bitgetPerContractUsd : rec.venue === 'okx'
        ? rec.maxKoruSharesOverride ?? cfg.caps.okxKoruMaxShares : cfg.caps.binanceKoruUsd;
      return { venue: rec.venue, label: rec.label, equity: cache.balance.equityUsd, available: cache.balance.availableUsd,
        utaLeverage: rec.uta ? cache.utaLeverage ?? {} : undefined,
        classicLimits: classicLimitsFor(rec),
        mm: cache.balance.mmUsd, at: cache.updatedAt, qty, cap: { KORUUSDT: k, SKHYNIXUSDT: h, SKHYUSDT: h } };
    };
    const bgRecord = getBitgetPoolRecord();
    const bg = snapshot(bgRecord);
    const ctRecord = cfg.counterVenue === 'binance' ? getBinancePoolRecord()
      : selectOkxPreviewAccount(cfg, typeof input.accountId === 'string' ? input.accountId : null);
    const ct = snapshot(ctRecord);
    const existing = (a: StressAccount | null) => a ? Object.fromEntries(ALL_SYMBOLS.map(sym =>
      [sym, a.qty[sym] * (referencePriceOfLeg(findLegQuote(marketState, a.venue, sym)) ?? 0)])) : {};
    const capitalPlan = computeCapitalPlan({ config: cfg, market: marketState,
      utaLeverage: bgRecord?.uta ? bg?.utaLeverage ?? {} : undefined,
      bitgetLimits: bgRecord && needsClassicLimits(bgRecord) ? bg?.classicLimits ?? {} : undefined,
      counterLimits: ctRecord && needsClassicLimits(ctRecord) ? ct?.classicLimits ?? {} : undefined,
      existingBitgetNotionalBySymbol: existing(bg), existingCounterNotionalBySymbol: existing(ct),
      existingCounterKoruShares: ct?.qty.KORUUSDT ?? 0 });
    const plan = stressPlan(cfg, marketState, t, typeof targetUsd === 'number' ? targetUsd : cfg.defaultSliceUsd,
      typeof hours === 'number' ? hours : null, capitalPlan.safeMaxKoruUsd, bg, ct);
    return { plan, capitalPlan };
  }

  let notices: VenueEvent[] = [];
  let lastNotices = -Infinity;
  let lastBills = -Infinity;
  let billScope = '';
  let latestStatement: Statement | null = null;
  let historyScope = '';
  const history: DeskView['history'] = [];
  const scopeKey = (cfg: BitgetKoruConfig) => hashPayload('monitor', [cfg.counterVenue, cfg.dividendTerms.termsRevision,
    cfg.dividendTerms.snapshotTimeUtc8, store.listPoolAccounts().map(a => [a.accountId, a.venue, a.uid, a.enabled])]);

  function stateView(): BitgetKoruStateView {
    accounts.checkIdentity();
    const cfg = store.getConfig();
    const t = now();
    const stale = isMarketStaleForVenue(cfg.counterVenue, cfg.maxBookAgeMs, t);
    const fundingTrap = detectFundingTrap(
      marketState.legs,
      cfg.counterVenue,
      cfg.hynixRatio,
      cfg.hynixSplitMode,
      cfg.fundingTrapThresholdBps,
      t,
    );
    const koruDiscount = cfg.counterVenue === 'binance' ? options.readKoruDiscountPct?.() ?? null : null;
    marketState = {
      ...marketState,
      stale,
      koruDiscountRealizedPct: koruDiscount,
      fundingTrap,
    };
    const agg = computeAggregateState();
    const activeRaw = activeJobId ? store.getJob(activeJobId) : null;
    const recentRaw = store.listJobs(25);
    const { plan, capitalPlan } = previewPlan({});
    const scope = scopeKey(cfg);
    const records = store.listPoolAccounts();
    const positions = store.listAccountPositions().filter(p => records.some(r => r.venue === p.venue && r.uid === p.uid));
    const unreliable = positions.some(p => hasAnyOwnedQty(p) && !records.some(r => p.venue === r.venue && p.uid === r.uid
      && isAccountCacheFresh(r, cfg.maxBookAgeMs, t) && resolvePoolRecord(r) && ALL_SYMBOLS.every(sym => cmp(
        computeL205SafeReduceCap(r, p, sym, remoteCache.get(cacheKey(r.venue, r.uid))!.positions), p.ownedQtyBySymbol[sym]) >= 0)));
    const accountExpiry = Math.min(t + cfg.maxBookAgeMs, ...positions.filter(hasAnyOwnedQty)
      .map(p => (remoteCache.get(cacheKey(p.venue, p.uid))?.updatedAt ?? 0) + cfg.maxBookAgeMs));
    const desk: DeskView = {
      plan, events: [...notices, ...tradingEvents(marketState, t, cfg)],
      portfolio: portfolio(cfg, marketState, positions, t, unreliable || !!activeRaw || memoryLedgerBlocked, accountExpiry),
      statement: scope === billScope && !accounts.revokedReason() ? latestStatement : null,
      history: scope + cfg.makerVenue === historyScope ? history.slice() : [],
    };
    return {
      version: 1,
      updatedAt: t,
      degradedReason: null,
      config: cfg,
      market: marketState,
      accounts: {
        bitget: agg.bgView,
        binance: agg.bnView,
        okx: agg.okxViews,
        trading: tradingOptions(records),
      },
      risk: agg.risk,
      exposure: agg.exposure,
      capitalPlan, desk,
      activeJob: activeRaw ? maskJobForView(activeRaw) : null,
      recentJobs: recentRaw.map(maskJobForView),
      ledgerBlocked: memoryLedgerBlocked,
      ledgerBlockedReason: memoryLedgerBlockedReason,
      blockedUids: agg.blockedUids,
      attentionAccounts: agg.attentionAccounts,
      tokenHolderUid: activeTokenUid ? (maskUid('okx', activeTokenUid) ?? '***') : null,
    };
  }

  async function refreshAccountRemote(
    rec: BitgetKoruPoolAccountRecord,
    signal: AbortSignal,
    purpose: 'idle' | 'display' | LockedEvidence,
    observe?: { deps: OrderRunnerDeps; job: BitgetKoruJob },
    reduceOnly = observe?.job.l084Exempt ?? false,
  ): Promise<'ok' | 'unavailable' | 'changed'> {
    const epoch = refreshEpoch;
    const started = now();
    const resolved = resolvePoolRecord(rec);
    const key = cacheKey(rec.venue, rec.uid);
    if (!resolved) {
      const prev = remoteCache.get(key);
      remoteCache.set(key, {
        balance: null,
        positions: prev?.positions ?? [],
        pendingOrders: prev?.pendingOrders ?? [],
        pendingAlgos: prev?.pendingAlgos ?? [],
        error: accounts.revokedReason() ?? '凭据不可用',
        updatedAt: 0,
      });
      return 'unavailable';
    }
    const client = clientOf(rec.venue);
    const mode: BinanceAccountMode | undefined = rec.venue === 'binance'
      ? (rec.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
      : undefined;
    const readLimits = async (s: AbortSignal) => {
      const [limits, brackets] = await Promise.all([
        client.readClassicLimits!(resolved.credentials, s),
        mode === 'standard' ? Promise.all(ALL_SYMBOLS.map(sym =>
          client.readTiers(resolved.credentials, sym, s, mode))) : undefined,
      ]);
      brackets?.forEach((result, i) => {
        const limit = limits[ALL_SYMBOLS[i]];
        if (limit && result.source === 'venue') limit.privateTiers = result.tiers;
      });
      return limits;
    };
    try {
      const binding = bindingStamp(resolved);
      const [limitsRead, balanceRead, positionRead, pendingRead] = await Promise.allSettled([
        // 单独读取，失败不得复用上一轮设置，也不能妨碍原号核单和只减。
        !reduceOnly && needsClassicLimits(rec) && client.readClassicLimits
          ? withPhaseSignal(settleTimeoutMs, readLimits, [signal])
          : undefined,
        withPhaseSignal(settleTimeoutMs, s => client.readBalance(resolved.credentials, s, mode), [signal]),
        withPhaseSignal(settleTimeoutMs, s => readPositionSnapshot(client, resolved, s, mode), [signal]),
        withPhaseSignal(settleTimeoutMs, async s => {
          const pending = await client.readPendingOrders(resolved.credentials, s, mode, observe
            ? row => observeUtaIdentity(observe.deps, resolved, observe.job, row) : undefined);
          // 挂单一返回就固化反证，不等待余额、仓位或另一组的核查。
          if (observe) {
            const conflict = observeTaskPending(observe.deps, resolved, observe.job, pending.orders);
            if (conflict) throw new Error(conflict);
          }
          return pending;
        }, [signal]),
      ]);
      if (epoch !== refreshEpoch) return 'unavailable';
      if (binding !== bindingStamp(resolvePoolRecord(rec))) return 'unavailable';
      if (positionRead.status === 'rejected') throw positionRead.reason;
      const { positions, confirm } = positionRead.value;
      signal.throwIfAborted();
      confirm?.();
      const changed = typeof purpose === 'object' && recordLockedPositions(rec, positions, purpose);
      if (balanceRead.status === 'rejected') throw balanceRead.reason;
      if (pendingRead.status === 'rejected') throw pendingRead.reason;
      const balance = balanceRead.value;
      const pending = pendingRead.value;
      const classicLimits = limitsRead.status === 'fulfilled' ? limitsRead.value : undefined;
      if (classicLimits) {
        for (const p of positions) if (p.marginMode !== 'cross') delete classicLimits[p.symbol];
      }
      remoteCache.set(key, {
        balance,
        positions,
        confirmPositions: confirm,
        pendingOrders: pending.orders,
        pendingAlgos: pending.algos,
        binding,
        classicLimits,
        ownedBeforeRead: typeof purpose === 'object' ? purpose.concurrent?.before : undefined,
        utaLeverage: pending.utaLeverage,
        error: null,
        updatedAt: started,
      });
      if (purpose === 'idle' && activeJobId === null && !mutationPending) {
        updateKnownPeerOwnedFromSnapshot(rec, positions);
      }
      return changed ? 'changed' : 'ok';
    } catch (err) {
      if (epoch !== refreshEpoch) return 'unavailable';
      const prev = remoteCache.get(key);
      remoteCache.set(key, {
        balance: prev?.balance ?? null,
        positions: prev?.positions ?? [],
        pendingOrders: prev?.pendingOrders ?? [],
        pendingAlgos: prev?.pendingAlgos ?? [],
        error: sanitizeErrorText(err),
        // 报错严禁覆写 updatedAt，避免陈旧缓存伪装新鲜
        updatedAt: prev?.updatedAt ?? 0,
      });
      return 'unavailable';
    }
  }

  const doRefresh = singleFlight(async () => {
    const t = now();
    const signal = stopController.signal;
    const epoch = refreshEpoch;
    const fetched = await marketReader.fetchAll(signal, !!getBitgetPoolRecord()?.uta);
    if (epoch !== refreshEpoch) return;
    const cfg = store.getConfig();
    const fundingTrap = detectFundingTrap(
      fetched.legs,
      cfg.counterVenue,
      cfg.hynixRatio,
      cfg.hynixSplitMode,
      cfg.fundingTrapThresholdBps,
      t,
    );
    marketState = {
      refreshedAt: fetched.refreshedAt,
      stale: false,
      koruDiscountRealizedPct: options.readKoruDiscountPct?.() ?? null,
      fundingTrap,
      legs: fetched.legs,
      errors: fetched.errors,
    };

    if (activeJobId) {
      // 等待中沿用持锁核仓，已见的超额不能被后来读数覆盖。
      await checkWaitingAccounts?.();
    } else {
      const recs = store.listPoolAccounts().filter(r => r.enabled);
      await Promise.all(recs.map(r => refreshAccountRemote(r, signal, 'idle')));
    }
    if (epoch !== refreshEpoch) return;

    // 若已配置 Bitget/Binance 凭据，尝试补拉私有杠杆档位
    const bgRec = getBitgetPoolRecord();
    const bgRes = resolvePoolRecord(bgRec);
    const bnRec = getBinancePoolRecord();
    const bnRes = resolvePoolRecord(bnRec);
    const tierUpdates: Promise<void>[] = [];
    for (const sym of ALL_SYMBOLS) {
      if (bgRes && !bgRes.credentials.bitgetUtaUid) {
        tierUpdates.push(
          bitgetClient.readTiers(bgRes.credentials, sym, signal).then(res => {
            if (epoch !== refreshEpoch) return;
            const leg = marketState.legs.find(l => l.venue === 'bitget' && l.symbol === sym);
            if (leg && res.source === 'venue') { leg.tiers = res.tiers; leg.tierSource = 'venue'; }
          }).catch(() => undefined),
        );
      }
      if (bnRec && bnRes?.accountMode === 'standard') {
        const tiers = classicLimitsFor(bnRec)?.[sym]?.privateTiers;
        const leg = marketState.legs.find(l => l.venue === 'binance' && l.symbol === sym);
        if (leg && tiers) { leg.tiers = tiers; leg.tierSource = 'venue'; }
      } else if (bnRes) {
        tierUpdates.push(
          binanceClient.readTiers(bnRes.credentials, sym, signal, bnRes.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard').then(res => {
            if (epoch !== refreshEpoch) return;
            const leg = marketState.legs.find(l => l.venue === 'binance' && l.symbol === sym);
            if (leg && res.source === 'venue') { leg.tiers = res.tiers; leg.tierSource = 'venue'; }
          }).catch(() => undefined),
        );
      }
    }
    await Promise.all(tierUpdates);
  });

  async function refreshMarket(opts?: { force?: boolean; signal?: AbortSignal }): Promise<BitgetKoruStateView> {
    if (stopped) return stateView();
    if (mutationPending || activeRunPromise) return stateView();
    const age = marketState.refreshedAt !== null ? now() - marketState.refreshedAt : Infinity;
    if (opts?.force || age >= MARKET_CACHE_MAX_AGE_MS || marketState.legs.length === 0) {
      await doRefresh();
    }
    return stateView();
  }

  /** 幂等执行包装：所有 14 项写操作强制 requestId + subject 隔离 + 并发互斥 + 确定性拒单落盘。 */
  async function runIdempotent<T>(
    op: BitgetKoruOpName,
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    fn: (requestId: string, markDispatched: () => void) => Promise<T>,
  ): Promise<T> {
    const requestId = parseRequestId(input, context);
    const subject = context?.sessionId?.trim() ?? '';
    const digest = hashPayload(op, input);

    const inflight = inFlightRequests.get(requestId);
    if (inflight) {
      if (inflight.subject !== subject || inflight.op !== op || inflight.digest !== digest) {
        throw new BitgetKoruError(409, 'request_id_conflict', '请求编号 requestId 已被用于其他操作、参数或会话');
      }
      return (await inflight.promise) as T;
    }

    const existing = store.getTradeRequest(requestId);
    if (existing) {
      if (existing.subject !== subject || existing.operation !== op || existing.payloadHash !== digest) {
        throw new BitgetKoruError(409, 'request_id_conflict', '请求编号 requestId 已被用于其他操作、参数或会话');
      }
      if (existing.state === 'rejected') {
        try {
          const parsed = JSON.parse(existing.responseJson) as { status?: number; code?: string; message?: string };
          throw new BitgetKoruError(
            parsed.status === 400 || parsed.status === 404 ? parsed.status : 409,
            parsed.code ?? 'request_id_rejected',
            parsed.message ?? '该请求编号已被权威拒单',
          );
        } catch (err) {
          if (err instanceof BitgetKoruError) throw err;
          throw new BitgetKoruError(existing.rejectionCode === 'invalid_request' ? 400 : 409, 'request_id_rejected', '该请求编号已被权威拒单');
        }
      }
      // 导入已提交，清理专户或补写视图前中断。按原号只回读，不得再按旧选择换号。
      if (existing.referenceKind === 'account' && !existing.responseJson) return stateView() as T;
      if (existing.responseJson) {
        const result = JSON.parse(existing.responseJson);
        if (existing.referenceKind === 'job' && (result?.job?.status === 'running' || (result?.job && !result.state))) {
          const job = store.getJob(existing.referenceId);
          if (job) return { job: maskJobForView(job), state: stateView() } as T;
        }
        return result as T;
      }
    }

    const writes = op !== 'bg-stop';
    const ownsMutation = writes && !mutationPending && !activeRunPromise;
    if (ownsMutation) { mutationPending = true; refreshEpoch++; }
    let dispatched = false;
    const markDispatched = (): void => { dispatched = true; };
    const promise = (async () => {
      try {
        if (writes && !ownsMutation) throw new BitgetKoruError(409, 'job_in_progress', '已有账户变更或任务正在处理');
        const result = await fn(requestId, markDispatched);
        const refId = (result as { job?: { id?: string } })?.job?.id ?? requestId;
        if (dispatched && store.getTradeRequest(requestId)) {
          store.updateTradeRequestResponse(requestId, JSON.stringify(result));
          return result;
        }
        store.saveTradeRequest({
          requestId,
          operation: op,
          subject,
          payloadHash: digest,
          state: 'accepted',
          rejectionCode: null,
          responseJson: JSON.stringify(result),
          referenceKind: op.startsWith('bg-account') || op.startsWith('bg-okx') ? 'account' : op === 'bg-config' ? 'config' : 'job',
          referenceId: refId,
          acceptedAt: now(),
        });
        return result;
      } catch (err) {
        if (
          !dispatched
          && err instanceof BitgetKoruError
          && (err.status === 400 || err.status === 404 || err.status === 409)
          && err.code !== 'request_id_conflict'
        ) {
          try {
            store.saveTradeRequest({
              requestId,
              operation: op,
              subject,
              payloadHash: digest,
              state: 'rejected',
              rejectionCode: err.status === 400 ? 'invalid_request' : 'precondition_failed',
              responseJson: JSON.stringify({ status: err.status, code: err.code, message: err.message }),
              referenceKind: op.startsWith('bg-account') || op.startsWith('bg-okx') ? 'account' : op === 'bg-config' ? 'config' : 'job',
              referenceId: requestId,
              acceptedAt: now(),
            });
          } catch {
            // do not mask original deterministic error
          }
        }
        throw err;
      }
    })();

    inFlightRequests.set(requestId, { subject, op, digest, promise });
    try {
      return await promise;
    } finally {
      if (ownsMutation) { mutationPending = false; if (!activeRunPromise) refreshEpoch++; }
      inFlightRequests.delete(requestId);
    }
  }

  async function saveConfig(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-config', input, context, async () => {
      const cur = store.getConfig();
      if (input.expectedRevision !== undefined) {
        if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== cur.revision) {
          throw new BitgetKoruError(409, 'config_revision_conflict', `配置版本已变更（当前 revision=${cur.revision}），请刷新后重试`);
        }
      }
      const next: BitgetKoruConfig = {
        ...cur,
        fees: { ...cur.fees },
        caps: { ...cur.caps },
        dividendTerms: { ...cur.dividendTerms },
      };

      if (input.counterVenue === 'binance' || input.counterVenue === 'okx') next.counterVenue = input.counterVenue;
      if (input.makerVenue !== undefined) {
        if (input.makerVenue !== 'binance' && input.makerVenue !== 'bitget') throw new BitgetKoruError(400, 'invalid_config', '挂单交易所无效');
        next.makerVenue = input.makerVenue;
      }
      for (const field of ['maxDeviationUsd', 'resumeDeviationUsd'] as const) {
        const value = input[field];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new BitgetKoruError(400, 'invalid_config', '偏离设置须为有限数值');
        next[field] = value;
      }
      if (!(next.resumeDeviationUsd >= 0 && next.resumeDeviationUsd < next.maxDeviationUsd)) {
        throw new BitgetKoruError(400, 'invalid_config', '偏离设置须满足 0 ≤ 恢复阈值 < 偏离上限');
      }
      if (input.hynixSplitMode === 'split_50_50' || input.hynixSplitMode === 'skhynix_only' || input.hynixSplitMode === 'skhy_only') {
        next.hynixSplitMode = input.hynixSplitMode;
      }
      if (input.poolFaultPolicy === 'pause_all' || input.poolFaultPolicy === 'isolate_faulty') {
        next.poolFaultPolicy = input.poolFaultPolicy;
      }
      if (typeof input.hynixRatio === 'number' && Number.isFinite(input.hynixRatio) && input.hynixRatio >= 0 && input.hynixRatio <= 5) {
        next.hynixRatio = input.hynixRatio;
      }
      if (typeof input.lagDropPct === 'number' && Number.isFinite(input.lagDropPct)) {
        if (input.lagDropPct < MIN_LAG_DROP_PCT_FLOOR) {
          throw new BitgetKoruError(400, 'invalid_lag_drop_pct', `滞后冲击跌幅不得低于下限 ${MIN_LAG_DROP_PCT_FLOOR}%`);
        }
        next.lagDropPct = input.lagDropPct;
      }
      if (typeof input.minBitgetLagBufferPct === 'number' && Number.isFinite(input.minBitgetLagBufferPct)) {
        if (input.minBitgetLagBufferPct < MIN_BITGET_LAG_BUFFER_FLOOR_PCT) {
          throw new BitgetKoruError(400, 'invalid_lag_buffer_pct', `Bitget 护栏阈值不得低于安全下限 ${MIN_BITGET_LAG_BUFFER_FLOOR_PCT}%`);
        }
        next.minBitgetLagBufferPct = input.minBitgetLagBufferPct;
      }
      for (const numField of [
        'totalCapitalUsd', 'defaultSliceUsd', 'maxSlippageBps', 'maxChaseAttempts',
        'chaseWaitMs', 'sliceIntervalSec', 'maxSpreadBps', 'maxBookAgeMs',
        'fundingTrapThresholdBps', 'warnCounterDivergencePct',
      ] as const) {
        const val = input[numField];
        if (numField === 'sliceIntervalSec' && val !== undefined) cadence({ intervalSec: val }, next);
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
          next[numField] = val;
        }
      }
      if (input.fees && typeof input.fees === 'object') {
        const f = input.fees as Record<string, unknown>;
        for (const k of ['bitgetMakerBps', 'binanceMakerBps', 'okxMakerBps'] as const) {
          if (f[k] === undefined) continue;
          const v = f[k];
          if (typeof v !== 'number' || !Number.isFinite(v) || v < -10 || v > 50) {
            throw new BitgetKoruError(400, 'invalid_config', `Maker 费率 ${k} 须在 [-10, 50] bps 范围内`);
          }
          next.fees[k] = v;
        }
        for (const k of ['bitgetTakerBps', 'binanceTakerBps', 'okxTakerBps'] as const) {
          if (f[k] === undefined) continue;
          const v = f[k];
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 50) {
            throw new BitgetKoruError(400, 'invalid_config', `Taker 费率 ${k} 须在 [0, 50] bps 范围内`);
          }
          next.fees[k] = v;
        }
      }
      if (input.caps && typeof input.caps === 'object') {
        const c = input.caps as Record<string, unknown>;
        for (const k of ['bitgetPerContractUsd', 'binanceHynixPerContractUsd', 'binanceKoruUsd', 'okxHynixPerContractUsd', 'okxKoruMaxShares'] as const) {
          if (typeof c[k] === 'number' && Number.isFinite(c[k]) && (c[k] as number) > 0) next.caps[k] = c[k] as number;
        }
      }

      // 派息队列条款强门禁：严校 UTC+8 格式与 start <= end；禁止同笔编辑并确认；任一字段变更递增 termsRevision 并清零确认
      if (input.dividendTerms && typeof input.dividendTerms === 'object') {
        const dt = input.dividendTerms as Record<string, unknown>;
        const prevHash = computeDividendTermsHash(cur.dividendTerms);
        if (typeof dt.inSettlementQueue === 'boolean') next.dividendTerms.inSettlementQueue = dt.inSettlementQueue;
        if (typeof dt.snapshotTimeUtc8 === 'string') {
          const snapText = dt.snapshotTimeUtc8.trim();
          if (snapText && parseUtc8TimestampMs(snapText) === null) {
            throw new BitgetKoruError(400, 'dividend_terms_incomplete', '派息快照时间格式无效（须为有效 UTC+8 日期时间）');
          }
          next.dividendTerms.snapshotTimeUtc8 = snapText;
        }
        if (dt.basis === 'estimated' || dt.basis === 'announced') next.dividendTerms.basis = dt.basis as DividendBasis;
        if (dt.perShareUsd !== undefined) {
          if (dt.perShareUsd !== null && (typeof dt.perShareUsd !== 'number' || !(dt.perShareUsd > 0 && dt.perShareUsd <= 10000))) {
            throw new BitgetKoruError(400, 'invalid_config', '每股派息金额无效');
          }
          next.dividendTerms.perShareUsd = dt.perShareUsd;
        }
        if (typeof dt.expectedDividendPct === 'number' && Number.isFinite(dt.expectedDividendPct) && dt.expectedDividendPct >= 0) {
          next.dividendTerms.expectedDividendPct = dt.expectedDividendPct;
        }
        if (typeof dt.reduceOnlyWindowStartUtc8 === 'string') {
          const startText = dt.reduceOnlyWindowStartUtc8.trim();
          if (startText && parseUtc8TimestampMs(startText) === null) {
            throw new BitgetKoruError(400, 'invalid_config', '只减窗口开始时间格式无效（须为有效 UTC+8 日期时间）');
          }
          next.dividendTerms.reduceOnlyWindowStartUtc8 = startText;
        }
        if (typeof dt.reduceOnlyWindowEndUtc8 === 'string') {
          const endText = dt.reduceOnlyWindowEndUtc8.trim();
          if (endText && parseUtc8TimestampMs(endText) === null) {
            throw new BitgetKoruError(400, 'invalid_config', '只减窗口结束时间格式无效（须为有效 UTC+8 日期时间）');
          }
          next.dividendTerms.reduceOnlyWindowEndUtc8 = endText;
        }
        if (next.dividendTerms.reduceOnlyWindowStartUtc8 && next.dividendTerms.reduceOnlyWindowEndUtc8) {
          const sMs = parseUtc8TimestampMs(next.dividendTerms.reduceOnlyWindowStartUtc8);
          const eMs = parseUtc8TimestampMs(next.dividendTerms.reduceOnlyWindowEndUtc8);
          if (sMs === null || eMs === null || sMs > eMs) {
            throw new BitgetKoruError(400, 'invalid_config', '只减窗口起止时间倒置或无效（须满足 start <= end）');
          }
        }

        const nextHash = computeDividendTermsHash(next.dividendTerms);
        const termsChanged = nextHash !== prevHash;
        const explicitConfirm = dt.confirmed === true || input.confirmDividendTerms === true;

        if (termsChanged && explicitConfirm) {
          throw new BitgetKoruError(
            400,
            'dividend_terms_incomplete',
            '编辑派息条款字段时禁止同笔确认；请先保存条款（confirmed:false），核实后再二次显式确认',
          );
        }

        if (termsChanged) {
          next.dividendTerms.termsRevision = cur.dividendTerms.termsRevision + 1;
          next.dividendTerms.confirmed = false;
          next.dividendTerms.confirmedAt = null;
          next.dividendTerms.confirmedTermsHash = null;
        } else if (explicitConfirm) {
          if (!next.dividendTerms.inSettlementQueue || !next.dividendTerms.snapshotTimeUtc8.trim()) {
            throw new BitgetKoruError(400, 'dividend_terms_incomplete', '确认派息条款须勾选「处于现金股息结算队列」并填写快照时间（UTC+8）');
          }
          if ((parseUtc8TimestampMs(next.dividendTerms.snapshotTimeUtc8) ?? 0) <= now()) {
            throw new BitgetKoruError(409, 'dividend_terms_changed', '派息快照已过期，须重新填写再确认');
          }
          if (dt.expectedTermsHash !== undefined && dt.expectedTermsHash !== nextHash) {
            throw new BitgetKoruError(409, 'dividend_terms_changed', '派息条款确认哈希不匹配，请刷新后重新确认');
          }
          next.dividendTerms.confirmed = true;
          next.dividendTerms.confirmedAt = now();
          next.dividendTerms.confirmedTermsHash = nextHash;
        } else if (dt.confirmed === false) {
          next.dividendTerms.confirmed = false;
          next.dividendTerms.confirmedAt = null;
          next.dividendTerms.confirmedTermsHash = null;
        }
      }

      next.revision = cur.revision + 1;
      next.updatedAt = now();
      store.saveConfig(next);
      return stateView();
    });
  }

  function assertNoActiveJob(): void {
    if (activeJobId !== null) {
      throw new BitgetKoruError(409, 'job_in_progress', '当前存在运行中任务，禁止修改账户凭据');
    }
  }

  function assertAccountFlat(venue: BitgetKoruVenue, uid: string): void {
    const pos = store.getAccountPosition(venue, uid);
    if ((pos && (pos.reductionPending || pos.status !== 'flat' || hasAnyOwnedQty(pos))) || store.listUnresolvedOrdersByVenueUid(venue, uid).length) {
      throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '账户仍有持仓、待核或未决委托，禁止替换');
    }
  }

  function rotationScope(rec: BitgetKoruPoolAccountRecord, account: ResolvedAccountCredentials | null) {
    if (rec.kind !== 'dedicated') return;
    const orders = store.listUnresolvedOrdersByVenueUid(rec.venue, rec.uid);
    if (!orders.length) return;
    return createHmac('sha256', importKey).update(JSON.stringify([
      rec.venue, rec.uid, rec.accountId, bindingStamp(account), orders.map(o => [o.clOrdId, o.binding]),
    ])).digest('base64url');
  }

  function conflictScope(rec: BitgetKoruPoolAccountRecord, account: ResolvedAccountCredentials | null) {
    if (rec.kind !== 'dedicated' || !account || !Number.isSafeInteger(account.credentialVersion)) return;
    const conflicts = store.listUnresolvedOrdersByVenueUid(rec.venue, rec.uid).filter(o =>
      o.accountId === rec.accountId && o.binding?.source === 'dedicated' && Number.isSafeInteger(o.binding.version)
      && o.binding.version! < account.credentialVersion! && (o.ownerConflict || o.receiptConflict) && !o.conflictHandoffId);
    if (!conflicts.length) return;
    const id = createHmac('sha256', importKey).update(JSON.stringify([
      'record_conflict', bindingStamp(account), conflicts.map(o => [o.jobId, o.clOrdId, o.remoteOrdId, o.binding,
        o.ownerConflict, o.receiptConflict, o.filledQty, o.bookedFilledQty]),
    ])).digest('base64url');
    return { id, orders: conflicts.map(o => o.clOrdId) };
  }

  // 有旧单时，只有明确核对过同一组原号的同户轮换才能写文件。即便旧文件已经移除，也不能复用旧版本。
  function checkRotation(rec: BitgetKoruPoolAccountRecord | null, next: SavedDedicatedAccount, scope: unknown): void {
    assertNoActiveJob();
    options.assertWriter?.();
    const pending = store.listUnresolvedOrders().filter(o => o.venue === next.venue
      && (o.uid === next.uid || o.accountId === next.accountId));
    if (!pending.length) return;
    if (!rec || rec.accountId !== next.accountId || rec.kind !== 'dedicated' || rec.uid !== next.uid
      || rec.mainUid !== next.mainUid || rec.accountMode !== next.accountMode || rec.posMode !== next.posMode
      || !!rec.uta !== !!next.uta || pending.some(o => o.accountId !== next.accountId || o.uid !== next.uid)) {
      throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '原单待核，须保留原专户 UID、账户类型和持仓模式');
    }
    const old = next.venue === 'okx' ? accounts.listDedicatedOkx().find(a => a.accountId === next.accountId)
      : accounts.getDedicated(next.venue);
    if (old && (old.accountId !== next.accountId || old.uid !== next.uid || old.mainUid !== next.mainUid)) {
      throw new BitgetKoruError(409, 'trading_account_changed', '磁盘专户与待核原账户不一致，请先核实原账户');
    }
    if (sameDedicatedBinding(old, next)) return;
    if (memoryLedgerBlocked || !scope || scope !== rotationScope(rec, resolvePoolRecord(rec))) {
      throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '原单待核，请刷新后确认同户换密钥，原委托仅可人工只读核单');
    }
    for (const order of pending) {
      const b = order.binding;
      if (!b || b.source !== 'dedicated' || b.mode !== next.accountMode || b.posMode !== next.posMode
        || b.uta !== !!next.uta || !Number.isSafeInteger(b.version) || b.version! < 1 || b.version! >= Number.MAX_SAFE_INTEGER) {
        throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '缺少原单专户版本或模式不一致，禁止换密钥');
      }
      next.credentialVersion = Math.max(next.credentialVersion, b.version! + 1);
    }
  }

  function assertAccountReplaceable(rec: BitgetKoruPoolAccountRecord | null, newUid: string, newId: string): void {
    const other = store.getPoolAccount(newId);
    if (other && (other.accountId !== rec?.accountId || other.venue !== rec.venue
      || (newId.startsWith('okx-') && other.kind === 'dedicated'))) {
      throw new BitgetKoruError(409, 'duplicate_account_id', '账户编号已被其他账户占用');
    }
    if (!rec || (rec.uid === newUid && rec.accountId === newId)) return;
    if (memoryLedgerBlocked) throw new BitgetKoruError(409, 'ledger_blocked', '账本已锁停，禁止替换账户');
    assertAccountFlat(rec.venue, rec.uid);
  }

  async function importTradingAccount(
    venue: TradingAccountOption['venue'],
    source: TradingAccountOption['source'],
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    requestId: string,
    markDispatched: () => void,
  ): Promise<BitgetKoruStateView> {
    if (memoryLedgerBlocked) throw new BitgetKoruError(409, 'ledger_blocked', '账本已锁停，禁止导入账户');
    const signal = context?.signal ?? stopController.signal;
    const candidate = tradingAccount(venue, source, store.listPoolAccounts());
    if (!candidate) throw new BitgetKoruError(400, 'platform_account_missing', '交易账户不可用，请检查配置和账户模式');
    const changed = () => new BitgetKoruError(409, 'trading_account_changed', '交易账户或四腿绑定已变化，请刷新后重新选择');
    if (input.importId !== candidate.option.importId) throw changed();
    const { uid, accountId, credentials, accountMode } = candidate.account;
    const verified = await clientOf(venue).verifyCredentials(credentials, signal, accountMode === 'cross' ? undefined : accountMode);
    if (stopped || signal.aborted) throw new BitgetKoruError(409, 'account_import_cancelled', '账户导入已取消');
    if (verified.uid !== uid || verified.accountMode !== accountMode
      || (venue === 'bitget' && !!verified.uta !== !!credentials.bitgetUtaUid)
      || tradingAccount(venue, source, store.listPoolAccounts())?.option.importId !== input.importId) throw changed();
    const existing = venue === 'bitget' ? getBitgetPoolRecord() : getBinancePoolRecord();
    assertAccountReplaceable(existing, uid, accountId);
    assertAccountFlat(venue, uid);
    const t = now();
    const operation = venue === 'bitget' ? 'bg-account-bitget' : 'bg-account-binance';
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 60) : candidate.account.label;
    store.acceptAccountImport({
      venue, accountId, kind: source, uid, mainUid: verified.mainUid, label, enabled: true,
      ...(venue === 'bitget' && verified.uta ? { uta: true } : {}),
      accountMode, posMode: verified.posMode, maxKoruSharesOverride: null, maxHynixUsdOverride: null,
      warnings: verified.warnings, createdAt: t, updatedAt: t,
    }, existing?.accountId, {
      requestId, operation, subject: context?.sessionId?.trim() ?? '', payloadHash: hashPayload(operation, input),
      state: 'accepted', rejectionCode: null, responseJson: '', referenceKind: 'account', referenceId: requestId, acceptedAt: t,
    });
    markDispatched();
    remoteCache.delete(cacheKey(venue, uid));
    if (accounts.getDedicated(venue)) {
      try {
        await accounts.saveDedicatedSingle(venue, null);
      } catch {
        // 换绑和回执已经提交。旧密钥不再参与签名，页面根据文件实际内容提示重新清理。
        notify('exdiv-arb-fault', `${venue} 交易账户已导入，原专用凭据清理失败，请检查文件权限后重新导入`);
      }
    }
    return stateView();
  }

  async function configureBitgetAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-account-bitget', input, context, async (requestId, markDispatched) => {
      assertNoActiveJob();
      const signal = context?.signal ?? stopController.signal;
      if (input.source === 'native') {
        return importTradingAccount('bitget', input.source, input, context, requestId, markDispatched);
      }
      const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 60) : 'Bitget 专用全仓账户';
      const existing = getBitgetPoolRecord();
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
      const passphrase = typeof input.passphrase === 'string' ? input.passphrase.trim() : '';
      if (!apiKey || !apiSecret || !passphrase) {
        throw new BitgetKoruError(400, 'invalid_credentials', 'Bitget API Key、Secret、Passphrase 均不能为空');
      }
      accounts.assertNotReadOnlyAssetKey('bitget', apiKey);
      const verified = await bitgetClient.verifyCredentials({ apiKey, apiSecret, passphrase }, signal);
      const t = now();
      assertNoActiveJob();
      assertAccountReplaceable(existing, verified.uid, 'bitget-dedicated');
      if (existing?.kind === 'dedicated' && !!existing.uta !== !!verified.uta) {
        if (memoryLedgerBlocked) throw new BitgetKoruError(409, 'ledger_blocked', '账本已锁停，禁止切换 Bitget 账户类型');
        assertAccountFlat('bitget', existing.uid);
      }
      const entry: SavedDedicatedAccount = {
        accountId: 'bitget-dedicated',
        venue: 'bitget',
        label,
        uid: verified.uid,
        mainUid: null,
        apiKey,
        apiSecret,
        passphrase,
        ...(verified.uta ? { uta: true } : {}),
        accountMode: 'cross',
        posMode: 'one-way',
        credentialVersion: 1,
        savedAt: new Date(t).toISOString(),
        warnings: verified.warnings,
      };
      checkRotation(existing, entry, input.pendingReviewId);
      if (existing && (existing.uid !== verified.uid || existing.accountId !== 'bitget-dedicated')) store.deletePoolAccount(existing.accountId);
      await accounts.saveDedicatedSingle('bitget', entry);
      store.upsertPoolAccount({
        accountId: 'bitget-dedicated',
        venue: 'bitget',
        kind: 'dedicated',
        ...(verified.uta ? { uta: true } : {}),
        uid: verified.uid,
        mainUid: null,
        label,
        enabled: true,
        accountMode: 'cross',
        posMode: 'one-way',
        maxKoruSharesOverride: null,
        maxHynixUsdOverride: null,
        warnings: verified.warnings,
        createdAt: t,
        updatedAt: t,
      });
      remoteCache.delete(cacheKey('bitget', verified.uid));
      return stateView();
    });
  }

  async function configureBinanceAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-account-binance', input, context, async (requestId, markDispatched) => {
      assertNoActiveJob();
      const signal = context?.signal ?? stopController.signal;
      if (input.source === 'native' || input.source === 'oil') {
        return importTradingAccount('binance', input.source, input, context, requestId, markDispatched);
      }
      const accountMode: BinanceAccountMode = input.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard';
      const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 60) : 'Binance 专用账户';
      const existing = getBinancePoolRecord();
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
      if (!apiKey || !apiSecret) throw new BitgetKoruError(400, 'invalid_credentials', 'Binance API Key 与 Secret 不能为空');
      accounts.assertNotReadOnlyAssetKey('binance', apiKey);
      const verified = await binanceClient.verifyCredentials({ apiKey, apiSecret }, signal, accountMode);
      const t = now();
      assertAccountReplaceable(existing, verified.uid, 'binance-dedicated');
      const entry: SavedDedicatedAccount = {
        accountId: 'binance-dedicated',
        venue: 'binance',
        label,
        uid: verified.uid,
        mainUid: null,
        apiKey,
        apiSecret,
        accountMode,
        posMode: verified.posMode,
        credentialVersion: 1,
        savedAt: new Date(t).toISOString(),
        warnings: verified.warnings,
      };
      checkRotation(existing, entry, input.pendingReviewId);
      if (existing && (existing.uid !== verified.uid || existing.accountId !== 'binance-dedicated')) store.deletePoolAccount(existing.accountId);
      await accounts.saveDedicatedSingle('binance', entry);
      remoteCache.delete(cacheKey('binance', verified.uid));
      store.upsertPoolAccount({
        accountId: 'binance-dedicated',
        venue: 'binance',
        kind: 'dedicated',
        uid: verified.uid,
        mainUid: null,
        label,
        enabled: true,
        accountMode,
        posMode: verified.posMode,
        maxKoruSharesOverride: null,
        maxHynixUsdOverride: null,
        warnings: verified.warnings,
        createdAt: t,
        updatedAt: t,
      });
      return stateView();
    });
  }

  async function addOkxAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-okx-add', input, context, async () => {
      assertNoActiveJob();
      const source = (input.source === 'native' || input.source === 'oil' ? input.source : 'dedicated') as BitgetKoruAccountSource;
      const signal = context?.signal ?? stopController.signal;
      const label = typeof input.label === 'string' && input.label.trim()
        ? input.label.trim().slice(0, 60)
        : source === 'oil' ? '复用 oil OKX' : source === 'native' ? '复用 native OKX' : `OKX 专户 ${listOkxPoolRecords().length + 1}`;
      const maxKoruOverride = typeof input.maxKoruSharesOverride === 'number' && input.maxKoruSharesOverride > 0
        ? input.maxKoruSharesOverride
        : null;
      const maxHynixOverride = typeof input.maxHynixUsdOverride === 'number' && input.maxHynixUsdOverride > 0
        ? input.maxHynixUsdOverride
        : null;

      if (source === 'native' || source === 'oil') {
        const loaded = source === 'oil' ? options.oilOkx?.load?.() : options.nativeOkx?.load?.();
        if (!loaded) throw new BitgetKoruError(400, 'platform_account_missing', `平台尚未配置 ${source} OKX 账户`);
        accounts.assertNotReadOnlyAssetKey('okx', loaded.apiKey);
        const verified = await okxClient.verifyCredentials({ apiKey: loaded.apiKey, apiSecret: loaded.apiSecret, passphrase: loaded.passphrase }, signal);
        if (store.getPoolAccountByVenueUid('okx', verified.uid)) {
          throw new BitgetKoruError(409, 'duplicate_uid', `该 OKX UID（${maskUid('okx', verified.uid)}）已在账户池中`);
        }
        assertAccountReplaceable(store.getPoolAccount(`okx-${source}`), verified.uid, `okx-${source}`);
        const t = now();
        store.upsertPoolAccount({
          accountId: `okx-${source}`,
          venue: 'okx',
          kind: source,
          uid: verified.uid,
          mainUid: verified.mainUid,
          label,
          enabled: true,
          accountMode: 'cross',
          posMode: verified.posMode,
          maxKoruSharesOverride: maxKoruOverride,
          maxHynixUsdOverride: maxHynixOverride,
          warnings: verified.warnings,
          createdAt: t,
          updatedAt: t,
        });
        return stateView();
      }

      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
      const passphrase = typeof input.passphrase === 'string' ? input.passphrase.trim() : '';
      if (!apiKey || !apiSecret || !passphrase) {
        throw new BitgetKoruError(400, 'invalid_credentials', 'OKX API Key、Secret、Passphrase 均不能为空');
      }
      accounts.assertNotReadOnlyAssetKey('okx', apiKey);
      const verified = await okxClient.verifyCredentials({ apiKey, apiSecret, passphrase }, signal);
      if (store.getPoolAccountByVenueUid('okx', verified.uid)) {
        throw new BitgetKoruError(409, 'duplicate_uid', `该 OKX UID（${maskUid('okx', verified.uid)}）已在账户池中`);
      }
      const accountId = typeof input.accountId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{1,40}$/.test(input.accountId.trim())
        ? input.accountId.trim()
        : `okx-${randomUUID().slice(0, 8)}`;
      if (store.getPoolAccount(accountId) || /^(?:bitget|binance|okx)-(?:native|oil|dedicated)$/.test(accountId)) {
        throw new BitgetKoruError(409, 'duplicate_account_id', 'OKX 专户不能使用已占用或平台保留的账户编号');
      }
      const t = now();
      await accounts.upsertDedicatedOkx({
        accountId,
        venue: 'okx',
        label,
        uid: verified.uid,
        mainUid: verified.mainUid,
        apiKey,
        apiSecret,
        passphrase,
        accountMode: 'cross',
        posMode: verified.posMode,
        credentialVersion: 1,
        savedAt: new Date(t).toISOString(),
        warnings: verified.warnings,
      }, false);
      store.upsertPoolAccount({
        accountId,
        venue: 'okx',
        kind: 'dedicated',
        uid: verified.uid,
        mainUid: verified.mainUid,
        label,
        enabled: true,
        accountMode: 'cross',
        posMode: verified.posMode,
        maxKoruSharesOverride: maxKoruOverride,
        maxHynixUsdOverride: maxHynixOverride,
        warnings: verified.warnings,
        createdAt: t,
        updatedAt: t,
      });
      return stateView();
    });
  }

  async function rotateOkxAccountCredentials(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-okx-cred', input, context, async () => {
      assertNoActiveJob();
      const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
      const rec = store.getPoolAccount(accountId);
      if (!rec || rec.venue !== 'okx' || rec.kind !== 'dedicated') {
        throw new BitgetKoruError(404, 'account_not_found', '未找到可轮换凭据的 OKX 专户');
      }
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
      const passphrase = typeof input.passphrase === 'string' ? input.passphrase.trim() : '';
      if (!apiKey || !apiSecret || !passphrase) {
        throw new BitgetKoruError(400, 'invalid_credentials', '新凭据不完整');
      }
      accounts.assertNotReadOnlyAssetKey('okx', apiKey);
      const verified = await okxClient.verifyCredentials({ apiKey, apiSecret, passphrase }, context?.signal ?? stopController.signal);
      if (verified.uid !== rec.uid) {
        throw new BitgetKoruError(409, 'uid_mismatch', '新凭据真实 UID 与原账户不一致，禁止轮换');
      }
      const t = now();
      const entry: SavedDedicatedAccount = {
        accountId: rec.accountId,
        venue: 'okx',
        label: rec.label,
        uid: rec.uid,
        mainUid: verified.mainUid,
        apiKey,
        apiSecret,
        passphrase,
        accountMode: 'cross',
        posMode: verified.posMode,
        credentialVersion: 1,
        savedAt: new Date(t).toISOString(),
        warnings: verified.warnings,
      };
      checkRotation(rec, entry, input.pendingReviewId);
      await accounts.upsertDedicatedOkx(entry, true);
      remoteCache.delete(cacheKey('okx', verified.uid));
      store.upsertPoolAccount({ ...rec, mainUid: verified.mainUid, posMode: verified.posMode, warnings: verified.warnings, updatedAt: t });
      return stateView();
    });
  }

  async function updateOkxAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-okx-update', input, context, async () => {
      const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
      const rec = store.getPoolAccount(accountId);
      if (!rec || rec.venue !== 'okx') throw new BitgetKoruError(404, 'account_not_found', '未找到 OKX 账户');
      const next: BitgetKoruPoolAccountRecord = {
        ...rec,
        label: typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 60) : rec.label,
        enabled: typeof input.enabled === 'boolean' ? input.enabled : rec.enabled,
        maxKoruSharesOverride: input.maxKoruSharesOverride === null
          ? null
          : typeof input.maxKoruSharesOverride === 'number' && input.maxKoruSharesOverride > 0
            ? input.maxKoruSharesOverride
            : rec.maxKoruSharesOverride,
        maxHynixUsdOverride: input.maxHynixUsdOverride === null
          ? null
          : typeof input.maxHynixUsdOverride === 'number' && input.maxHynixUsdOverride > 0
            ? input.maxHynixUsdOverride
            : rec.maxHynixUsdOverride,
        updatedAt: now(),
      };
      store.upsertPoolAccount(next);
      return stateView();
    });
  }

  async function removeOkxAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-okx-remove', input, context, async () => {
      assertNoActiveJob();
      const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
      const rec = store.getPoolAccount(accountId);
      if (!rec || rec.venue !== 'okx') throw new BitgetKoruError(404, 'account_not_found', '未找到 OKX 账户');
      const pos = store.getAccountPosition('okx', rec.uid);
      if ((pos && (pos.reductionPending || hasAnyOwnedQty(pos) || pos.status === 'attention')) || store.listUnresolvedOrdersByVenueUid('okx', rec.uid).length > 0) {
        throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '该 OKX 账户仍有本模块持仓或未决单，禁止移除');
      }
      if (rec.kind === 'dedicated') {
        await accounts.deleteDedicatedOkx(accountId);
      }
      store.deletePoolAccount(accountId);
      remoteCache.delete(cacheKey('okx', rec.uid));
      return stateView();
    });
  }

  function validateDirectionOverride(input: unknown): void {
    if (!input || typeof input !== 'object') return;
    const raw = input as Record<string, unknown>;
    if (raw.bitgetKoruSide === 'sell' || raw.bitgetKoruSide === 'short') {
      assertAllowedDirection('bitget', KORU_SYMBOL, 'sell', false);
    }
    if (raw.counterKoruSide === 'buy' || raw.counterKoruSide === 'long') {
      assertAllowedDirection(store.getConfig().counterVenue, KORU_SYMBOL, 'buy', false);
    }
    if (Array.isArray(raw.legs)) {
      for (const leg of raw.legs) {
        if (!leg || typeof leg !== 'object') continue;
        const l = leg as Record<string, unknown>;
        if (
          (l.venue === 'bitget' || l.venue === 'binance' || l.venue === 'okx')
          && (l.symbol === KORU_SYMBOL || l.symbol === SKHYNIX_SYMBOL || l.symbol === SKHY_SYMBOL)
          && (l.side === 'buy' || l.side === 'sell')
        ) {
          assertAllowedDirection(l.venue, l.symbol, l.side, Boolean(l.reduceOnly));
        }
      }
    }
  }

  function sliceAmount(raw: Record<string, unknown>, cfg: BitgetKoruConfig): number {
    const amount = raw.sliceUsd === undefined ? cfg.defaultSliceUsd : raw.sliceUsd;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 500_000) {
      throw new BitgetKoruError(400, 'invalid_config', '单批金额须为不超过 500000 USD 的正数');
    }
    return amount;
  }

  function cadence(raw: Record<string, unknown>, cfg: BitgetKoruConfig): number {
    const seconds = raw.intervalSec === undefined ? cfg.sliceIntervalSec : raw.intervalSec;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600 || (seconds > 0 && seconds < 0.1)) {
      throw new BitgetKoruError(400, 'invalid_config', '批间等待为 0 或 0.1 至 3600 秒');
    }
    return seconds;
  }

  function policyFor(parallel: BitgetKoruJob['parallel']) {
    if (!parallel) return null;
    const { makerVenue, maxDeviationUsd, resumeDeviationUsd } = parallel;
    const { hynixRatio, hynixSplitMode } = store.getConfig();
    return { makerVenue, maxDeviationUsd, resumeDeviationUsd, hynixRatio, hynixSplitMode };
  }

  function pairRisk(cfg: BitgetKoruConfig, legs: BitgetKoruPreviewLeg[], orders: BitgetKoruOrderRecord[]) {
    const account = (venue: 'bitget' | 'binance') => {
      const leg = legs.find(l => l.venue === venue);
      const rec = leg && store.getPoolAccount(leg.accountId);
      if (!rec || rec.venue !== venue) throw new Error('配对账户不可用');
      return {
        owned: store.getAccountPosition(venue, rec.uid)?.ownedQtyBySymbol ?? emptyQtyBySymbol(),
        available: remoteCache.get(cacheKey(venue, rec.uid))?.balance?.availableUsd ?? 0,
      };
    };
    const bg = account('bitget'), bn = account('binance');
    return deviationRisk(cfg, marketState, { bitget: bg.owned, binance: bn.owned },
      Math.min(bg.available, bn.available), orders, new Set(legs.map(l => l.symbol)), legs.every(l => l.reduceOnly));
  }

  function parallelPreview(cfg: BitgetKoruConfig, legs: BitgetKoruPreviewLeg[], slices: BitgetKoruPreviewLeg[][], blockers: string[], warnings: string[]) {
    if (!legs.some(l => l.orderType === 'market')) return;
    try {
      const risk = pairRisk(cfg, legs, []);
      const progress = progressFor(cfg, slices, risk);
      warnings.push('市价对冲按实时可成交深度复核，不保证最终成交价。两组分别计时，实际委托可依偏离额度缩量。');
      if (legs.some(l => !l.reduceOnly)) warnings.push('开仓按允许滑点内的最高档预留两腿金额，单批、硬帽、保证金和共享配额均按预留复核。');
      if (!slices.length) return progress;
      const pairs = pairsFor(legs);
      for (const pair of pairs) {
        const minimum = pairMinimum(marketState, pair);
        const unit = risk.unit(pair.maker.symbol);
        if (risk.effectiveLimitUsd !== null && Number(minimum) * unit > risk.effectiveLimitUsd + 1e-8) {
          blockers.push(`${pair.maker.symbol} 动态偏离上限不足共同最小下单量`);
        }
        for (const leg of [pair.maker, pair.hedge]) {
          const qty = slices.reduce((max, slice) => decMax(max, slice.find(l => l.symbol === leg.symbol && l.venue === leg.venue)?.shares ?? '0'), '0');
          const q = findLegQuote(marketState, leg.venue, leg.symbol);
          if (leg.reduceOnly && q?.effectiveBookAt && now() - q.effectiveBookAt > cfg.maxBookAgeMs) {
            if (!warnings.includes('平仓参考盘口已过期，实发前将重新核对')) warnings.push('平仓参考盘口已过期，实发前将重新核对');
          } else checkSendQuote(leg, qty, leg.limitPrice, q, now(), cfg.maxBookAgeMs, cfg.maxSpreadBps, cfg.maxSlippageBps, true);
        }
      }
      return progress;
    } catch (err) { blockers.push(sanitizeErrorText(err)); return; }
  }

  function validateSlices(legs: BitgetKoruPreviewLeg[], sliceUsd: number, blockers: string[]) {
    try { return planSlices(legs, sliceUsd, marketState); }
    catch (err) { blockers.push(sanitizeErrorText(err)); return []; }
  }

  function normalizeOpenParams(raw: Record<string, unknown>, cfg: BitgetKoruConfig): { targetKoruUsd: number | null; accountId: string | null; sliceUsd: number; intervalSec: number } {
    let targetKoruUsd: number | null = null;
    if (raw.targetKoruUsd !== undefined) {
      if (typeof raw.targetKoruUsd !== 'number' || !Number.isFinite(raw.targetKoruUsd) || raw.targetKoruUsd <= 0) {
        throw new BitgetKoruError(400, 'invalid_config', 'targetKoruUsd 须为正数');
      }
      targetKoruUsd = raw.targetKoruUsd;
    } else if (raw.koruNotionalUsd !== undefined) {
      if (typeof raw.koruNotionalUsd !== 'number' || !Number.isFinite(raw.koruNotionalUsd) || raw.koruNotionalUsd <= 0) {
        throw new BitgetKoruError(400, 'invalid_config', 'koruNotionalUsd 须为正数');
      }
      targetKoruUsd = raw.koruNotionalUsd;
    }
    const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null;
    for (const key of ['counterVenue', 'hynixRatio', 'hynixSplitMode', 'makerVenue', 'maxDeviationUsd', 'resumeDeviationUsd'] as const) {
      if (raw[key] !== undefined && raw[key] !== cfg[key]) throw new BitgetKoruError(409, 'preview_stale', '策略已变更，请刷新后重新预览');
    }
    return { targetKoruUsd, accountId, sliceUsd: sliceAmount(raw, cfg), intervalSec: cadence(raw, cfg) };
  }

  function normalizeCloseParams(raw: Record<string, unknown>): {
    sliceUsd: number;
    intervalSec: number;
    ratio: number | null;
    fullClose: boolean;
    closeKoruUsd: number | null;
    accountId: string | null;
    orderType: 'post_only' | 'ioc';
  } {
    const cfg = store.getConfig();
    for (const key of ['counterVenue', 'makerVenue', 'maxDeviationUsd', 'resumeDeviationUsd'] as const) {
      if (raw[key] !== undefined && raw[key] !== cfg[key]) throw new BitgetKoruError(409, 'preview_stale', '策略已变更，请刷新后重新预览');
    }
    const fullClose = raw.fullClose === true;
    let ratio: number | null = null;
    if (raw.ratio !== undefined) {
      if (typeof raw.ratio !== 'number' || !Number.isFinite(raw.ratio) || raw.ratio <= 0 || raw.ratio > 1) {
        throw new BitgetKoruError(400, 'invalid_close_params', '平仓 ratio 须在 (0, 1] 范围内');
      }
      ratio = raw.ratio;
    }
    let closeKoruUsd: number | null = null;
    if (raw.closeKoruUsd !== undefined) {
      if (typeof raw.closeKoruUsd !== 'number' || !Number.isFinite(raw.closeKoruUsd) || raw.closeKoruUsd <= 0) {
        throw new BitgetKoruError(400, 'invalid_close_params', '平仓 closeKoruUsd 须为正数');
      }
      closeKoruUsd = raw.closeKoruUsd;
    }
    if (!fullClose && ratio === null && closeKoruUsd === null) {
      throw new BitgetKoruError(400, 'invalid_close_params', '平仓须显式指定 fullClose:true、ratio(0-1] 或 closeKoruUsd(>0)，禁止默认全平');
    }
    const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null;
    if (accountId && !store.getPoolAccount(accountId)) {
      throw new BitgetKoruError(404, 'account_not_found', `未找到指定平仓账户 ${accountId}`);
    }
    return {
      sliceUsd: sliceAmount(raw, store.getConfig()),
      intervalSec: cadence(raw, store.getConfig()),
      ratio,
      fullClose,
      closeKoruUsd,
      accountId,
      orderType: raw.orderType === 'ioc' ? 'ioc' : 'post_only',
    };
  }

  function normalizeRepairParams(raw: Record<string, unknown>): { mode: RepairMode; accountId: string | null } {
    if (raw.mode !== 'reduce_residual' && raw.mode !== 'hedge_missing') {
      throw new BitgetKoruError(400, 'invalid_config', '残腿修复须显式指定 mode（reduce_residual 或 hedge_missing）');
    }
    const accountId = typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null;
    if (accountId && !store.getPoolAccount(accountId)) {
      throw new BitgetKoruError(404, 'account_not_found', `未找到指定修复账户 ${accountId}`);
    }
    return { mode: raw.mode, accountId };
  }

  function selectOkxPreviewAccount(cfg: BitgetKoruConfig, requestedAccountId?: string | null): BitgetKoruPoolAccountRecord | null {
    const t = now();
    const okxRecs = listOkxPoolRecords();
    if (requestedAccountId) {
      const target = okxRecs.find(r => r.accountId === requestedAccountId) ?? null;
      if (!target || !target.enabled || !resolvePoolRecord(target) || isolatedOkxUids.has(`okx:${target.uid}`)) return null;
      const p = store.getAccountPosition('okx', target.uid);
      if (p?.status === 'attention') return null;
      return target;
    }
    const candidates = okxRecs
      .filter(r => resolvePoolRecord(r) !== null && isAccountCacheFresh(r, cfg.maxBookAgeMs, t))
      .map(r => {
        const p = store.getAccountPosition('okx', r.uid) ?? defaultAccountPositionRecord('okx', r.uid, r.accountId, r.kind, t);
        const { externalBySymbol } = computeExternalMapForAccount(r, p);
        return {
          record: r,
          position: p,
          externalKoruShares: externalBySymbol[KORU_SYMBOL],
          maxKoruShares: r.maxKoruSharesOverride ?? cfg.caps.okxKoruMaxShares,
          blocked: isolatedOkxUids.has(`okx:${r.uid}`),
        };
      });
    return selectNextOkxPoolCandidate(candidates)?.record ?? null;
  }

  function checkEntryState(blockers: string[], allowResidual: boolean): void {
    if (store.listUnresolvedOrders().length || store.listAccountPositions().some(p => p.status === 'attention' || p.reductionPending) || isolatedOkxUids.size) {
      blockers.push('存在待核账户或未决委托，须先按原号核清');
    }
    if (!allowResidual && !computeAggregateState().exposure.balanced) blockers.push('存在未配平持仓，请先修复残腿');
  }

  type PairedBudget = {
    plan: readonly BitgetKoruPreviewLeg[];
    accounts: Map<string, {
      initial: RemoteAccountCache;
      ceiling: number;
      costPerShare: Map<BitgetKoruSymbol, number>;
    }>;
  };

  function projectAdditions(legs: BitgetKoruPreviewLeg[], blockers: string[], warnings: string[], pairedRun?: PairedBudget): BitgetKoruStateView['risk'] {
    const cfg = store.getConfig();
    const bg = getBitgetPoolRecord();
    const counter = legs.find(l => l.venue !== 'bitget');
    const ct = counter ? store.getPoolAccount(counter.accountId) : null;
    const agg = computeAggregateState();
    if (!bg || (!ct && counter)) { blockers.push('增仓账户不可用'); return agg.risk; }
    if (cfg.counterVenue === 'okx' && options.legacyOkxBlocker) blockers.push(options.legacyOkxBlocker);
    function assess(rec: BitgetKoruPoolAccountRecord) {
      const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
      const own = store.getAccountPosition(rec.venue, rec.uid);
      const qty = emptyQtyBySymbol();
      const additions = legs.filter(l => l.accountId === rec.accountId && !l.reduceOnly);
      if (!resolvePoolRecord(rec) || !isAccountCacheFresh(rec, cfg.maxBookAgeMs, now())) blockers.push(`${rec.accountId} 账户快照过期或不可用`);
      if (rec.venue === 'bitget' && cache?.balance?.mmUsd == null) blockers.push('缺少 Bitget 全仓维持保证金证据');
      if (!pairedRun && cache && [...cache.pendingOrders, ...cache.pendingAlgos].some(p => additions.some(l => p.symbol === l.symbol))) {
        blockers.push(`${rec.accountId} 存在冲突委托，请先核清`);
      }
      for (const leg of additions) {
        const rule = findLegQuote(marketState, leg.venue, leg.symbol)?.spec;
        const restriction = rule && positionRestriction(rule, leg.side);
        if (restriction && !blockers.includes(restriction)) blockers.push(restriction);
      }
      for (const sym of ALL_SYMBOLS) {
        const positions = cache?.positions ?? [];
        const same = sameSideRemoteQty(positions, rec.venue, sym);
        const opposite = positions.filter(p => p.symbol === sym && p.side !== expectedSideOf(rec.venue, sym));
        const peer = knownPeerOwned.get(cacheKey(rec.venue, rec.uid))?.[sym] ?? '0';
        const owned = own?.ownedQtyBySymbol[sym] ?? '0';
        if (!pairedRun && cmp(same, add(owned, peer)) < 0) blockers.push(`${rec.accountId}:${sym} 真实持仓低于归属总量，请先交接`);
        if (additions.some(l => l.symbol === sym) && opposite.length && rec.posMode !== 'hedge') {
          blockers.push(`${rec.accountId}:${sym} 单向账户存在反向外仓，禁止冲销`);
        }
        qty[sym] = add(pairedRun ? add(owned, peer) : decMax(owned, same), ...opposite.map(p => p.qty));
      }
      const account = pairedRun?.accounts.get(rec.accountId);
      const fee = (leg: BitgetKoruPreviewLeg) => {
        if (!leg.budgetPrice) return Math.max(0, leg.estimatedFeeUsd);
        const bps = leg.orderType === 'market'
          ? leg.venue === 'bitget' ? cfg.fees.bitgetTakerBps : cfg.fees.binanceTakerBps
          : leg.venue === 'bitget' ? cfg.fees.bitgetMakerBps : cfg.fees.binanceMakerBps;
        return Math.max(0, Number(mul(leg.shares, budgetOf(leg))) * bps / 10_000);
      };
      const checkBudget = (snapshot: RemoteAccountCache | undefined, cumulative: boolean) => {
        const base = { ...qty }, pending = [...additions];
        if (pairedRun && additions.length && snapshot?.ownedBeforeRead) {
          for (const sym of ALL_SYMBOLS) {
            const booked = sub(own?.ownedQtyBySymbol[sym] ?? '0', snapshot.ownedBeforeRead[sym]);
            if (cmp(booked, '0') <= 0) continue;
            const leg = pairedRun.plan.find(l => l.accountId === rec.accountId && l.symbol === sym && !l.reduceOnly);
            if (!leg) throw new Error(`${rec.accountId}:${sym} 读取期间出现计划外增仓`);
            // 只把基准时刻之后的成交移到新增量，外仓及原有归属始终留在存量中。
            base[sym] = sub(base[sym], booked);
            pending.push(scaleLeg(leg, booked));
          }
        }
        const delta = marginDelta(marketState, rec.venue, base, pending, rec.uta ? cache?.utaLeverage ?? {} : undefined,
          classicLimitsFor(rec));
        const fees = pending.reduce((n, leg) => n + fee(leg), 0);
        let required = delta.im + fees;
        let available = snapshot?.balance?.availableUsd ?? -Infinity;
        if (account && pairedRun && !cumulative && pending.length) {
          // 将每次可用额都换算到本任务起点。只加回读前已入账的占用，读中成交和在途余量仍在 pending。
          // 总额只降不升，已用成本按每个标的已授权的保守单价计，杠杆改善也不据此释放旧占用。
          const before = snapshot?.ownedBeforeRead, start = account.initial.ownedBeforeRead;
          if (!before || !start) throw new Error('缺少经典账户额度对应的归属记录');
          let spent = 0;
          for (const leg of pairedRun.plan) {
            if (leg.accountId !== rec.accountId || leg.reduceOnly) continue;
            const sym = leg.symbol;
            const booked = sub(before[sym], start[sym]);
            if (cmp(booked, '0') < 0) throw new Error('本任务增仓归属回退，请核对原单');
            if (isZero(booked) && !pending.some(l => l.symbol === sym)) continue;
            const leverage = cache?.classicLimits?.[sym]?.leverage;
            const px = referencePriceOfLeg(findLegQuote(marketState, rec.venue, sym));
            if (!leverage || !px) throw new Error('经典账户累计增仓成本无法核实');
            const unit = Math.max(px, Number(budgetOf(leg))) / leverage + fee(leg) / Number(leg.shares);
            const price = Math.max(account.costPerShare.get(sym) ?? 0, unit);
            account.costPerShare.set(sym, price);
            spent += Number(booked) * price;
          }
          account.ceiling = Math.min(account.ceiling, available + spent);
          available = Math.min(available, account.ceiling - spent);
          // 首笔可能仍在途，或恰在读余额时成交。所有待覆盖量都按已保留的成本下界核算。
          const reserved = pending.reduce((total, leg) =>
            total + Number(leg.shares) * (account.costPerShare.get(leg.symbol) ?? Infinity), 0);
          required = Math.max(required, reserved);
        }
        if (pending.length && !(available >= required)) {
          blockers.push(`${rec.accountId} ${cumulative ? '任务起始' : ''}可用保证金不足，新增 IM 约 $${delta.im.toFixed(2)}`);
        }
        return delta;
      };
      // 最新余额覆盖本次读取后新增及在途量。实仓和余额可能不同步，另按首轮余额约束本任务累计成本。
      const delta = checkBudget(cache, false);
      const initial = account?.initial;
      if (initial && initial !== cache && additions.length) checkBudget(initial, true);
      for (const sym of ALL_SYMBOLS) {
        if (!additions.some(l => l.symbol === sym)) continue;
        if (rec.venue === 'okx' && sym === KORU_SYMBOL) {
          if ((delta.shares[sym] ?? 0) > (rec.maxKoruSharesOverride ?? cfg.caps.okxKoruMaxShares)) blockers.push(`OKX ${rec.accountId} 超出 KORU 股数硬帽`);
        } else {
          const limit = rec.venue === 'bitget' ? cfg.caps.bitgetPerContractUsd
            : rec.venue === 'okx' ? (rec.maxHynixUsdOverride ?? cfg.caps.okxHynixPerContractUsd)
            : sym === KORU_SYMBOL ? cfg.caps.binanceKoruUsd : cfg.caps.binanceHynixPerContractUsd;
          if ((delta.notional[sym] ?? 0) > limit) blockers.push(`${rec.accountId}:${sym} 超出甜点档硬帽 $${limit}`);
        }
      }
      return { ...delta, balance: cache?.balance };
    }
    try {
      const b = assess(bg);
      const c = ct ? assess(ct) : null;
      const risk = computeRiskView({
        config: cfg, market: marketState,
        utaLeverage: bg.uta ? remoteCache.get(cacheKey(bg.venue, bg.uid))?.utaLeverage ?? {} : undefined,
        bitgetLimits: classicLimitsFor(bg), counterLimits: classicLimitsFor(ct),
        bitgetEquityUsd: b.balance?.equityUsd ?? 0, counterEquityUsd: c?.balance?.equityUsd ?? 0,
        bitgetRemoteMmUsd: b.balance?.mmUsd, counterRemoteMmUsd: c?.balance?.mmUsd,
        bitgetIncrementalMmUsd: b.mm, counterIncrementalMmUsd: c?.mm,
        bitgetTotalNotionalBySymbol: b.notional, bitgetTotalSharesBySymbol: b.shares,
        counterTotalNotionalBySymbol: c?.notional ?? {}, counterTotalSharesBySymbol: c?.shares ?? {},
        externalPositionsDetected: agg.risk.externalPositionsDetected,
        reduceOnlyWindowActive: agg.risk.reduceOnlyWindowActive,
      });
      if (risk.lagGuardReason) (risk.lagGuardStatus === 'blocked' ? blockers : warnings).push(risk.lagGuardReason);
      if (c && risk.counterEquityUsd <= risk.counterMmUsd) blockers.push('对手账户权益不足以覆盖预计维持保证金');
      return risk;
    } catch (err) {
      blockers.push(sanitizeErrorText(err));
      return agg.risk;
    }
  }

  function buildOpenPreview(
    action: 'open',
    input: unknown,
    opts?: { storeSnapshot?: boolean; fixedCounterAccountId?: string | null; fixedTargetKoruUsd?: number | null },
  ): BitgetKoruPreview {
    validateDirectionOverride(input);
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const cfg = store.getConfig();
    const normParams = normalizeOpenParams(raw, cfg);
    const t = now();
    const blockers: string[] = [];
    const warnings: string[] = [];

    if (memoryLedgerBlocked) blockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);

    checkEntryState(blockers, false);
    const termsGate = evaluateDividendTermsGate(cfg.dividendTerms, t);
    blockers.push(...termsGate.blockers);

    const counterVenue: CounterVenue = cfg.counterVenue;
    const stale = isMarketStaleForVenue(counterVenue, cfg.maxBookAgeMs, t);
    if (stale) blockers.push('行情已陈旧或存在缺失腿（按所用腿 min(effectiveBookAt)），请先刷新三所实时盘口');
    if (marketState.fundingTrap.active && marketState.fundingTrap.severity === 'critical' && marketState.fundingTrap.reason) {
      blockers.push(marketState.fundingTrap.reason);
    }

    const bgRec = getBitgetPoolRecord();
    const bgRes = resolvePoolRecord(bgRec);
    if (!bgRec || !bgRes) blockers.push('Bitget 主账户尚未配置或凭据失效');
    else if (!isAccountCacheFresh(bgRec, cfg.maxBookAgeMs, t)) {
      blockers.push('Bitget 主账户远端余额/持仓缓存陈旧或读取失败，请先刷新');
    }

    // OKX 多号池轮转前置到规划/预览阶段，固化唯一选中的 accountId（执行期严禁切换）
    const reqAccountId = opts?.fixedCounterAccountId ?? (typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null);
    const ctRec = counterVenue === 'binance'
      ? getBinancePoolRecord()
      : selectOkxPreviewAccount(cfg, reqAccountId);
    if (reqAccountId && ctRec?.accountId !== reqAccountId) blockers.push('指定账户与当前对手账户不一致，请重新选择');
    const ctRes = resolvePoolRecord(ctRec);
    if (!ctRec || !ctRes) blockers.push(`对手所 ${counterVenue.toUpperCase()} 可用健康账户尚未配置、已满帽、缓存陈旧或凭据失效`);
    else if (!isAccountCacheFresh(ctRec, cfg.maxBookAgeMs, t)) {
      blockers.push(`对手所 ${counterVenue.toUpperCase()}:${ctRec.accountId} 远端余额/持仓缓存陈旧或读取失败，请先刷新`);
    }

    const targetKoruUsd = opts?.fixedTargetKoruUsd
      ?? normParams.targetKoruUsd
      ?? previewPlan({ accountId: ctRec?.accountId }).plan.maximumInput ?? 0;

    const aligned = planAlignedFourLegShares({
      makerVenue: cfg.makerVenue,
      targetKoruUsd,
      counterVenue,
      hynixRatio: cfg.hynixRatio,
      hynixSplitMode: cfg.hynixSplitMode,
      market: marketState,
    });

    const legs: BitgetKoruPreviewLeg[] = [];
    if (!aligned) {
      blockers.push('缺少必要合约实时盘口或合约规格，无法计算 1:1 对齐四腿股数');
    } else {
      const makeLeg = (venue: BitgetKoruVenue, rec: BitgetKoruPoolAccountRecord | null, symbol: BitgetKoruSymbol, side: 'buy' | 'sell', shares: string): BitgetKoruPreviewLeg => {
        const q = findLegQuote(marketState, venue, symbol);
        const orderType = pairOrderType(cfg, venue) ?? 'post_only';
        const px = orderPrice(q, side, orderType) ?? '0';
        // 单笔数量与最小名义按实际分批校验，总量另受账户硬帽约束。
        const depth = orderType === 'market' ? depthBudget(q, side, shares, px, cfg.maxSlippageBps) : null;
        const notionalUsd = Math.round(Number(depth?.amount ?? mul(shares, px)) * 100) / 100;
        const feeBps = orderType === 'market'
          ? venue === 'bitget' ? cfg.fees.bitgetTakerBps : cfg.fees.binanceTakerBps
          : venue === 'bitget' ? cfg.fees.bitgetMakerBps : venue === 'binance' ? cfg.fees.binanceMakerBps : cfg.fees.okxMakerBps;
        assertAllowedDirection(venue, symbol, side, false);
        return {
          venue,
          accountId: rec?.accountId ?? `${venue}-unconfigured`,
          uidMasked: rec ? maskUid(venue, rec.uid) : null,
          symbol,
          side,
          reduceOnly: false,
          orderType,
          shares,
          limitPrice: px,
          ...(counterVenue === 'binance' && q?.spec && { budgetPrice: openingBudgetPrice(px, q.spec.tickSize, cfg.maxSlippageBps) }),
          notionalUsd,
          estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
          role: roleForLeg(venue, symbol, action),
        };
      };
      legs.push(makeLeg('bitget', bgRec, KORU_SYMBOL, 'buy', aligned.koruShares));
      legs.push(makeLeg(counterVenue, ctRec, KORU_SYMBOL, 'sell', aligned.koruShares));
      for (const hl of aligned.hynixLegs) {
        if (isZero(hl.shares)) { blockers.push(`${hl.symbol} 护盾分配低于共同步长`); continue; }
        legs.push(makeLeg('bitget', bgRec, hl.symbol, 'sell', hl.shares));
        legs.push(makeLeg(counterVenue, ctRec, hl.symbol, 'buy', hl.shares));
      }
    }

    if (counterVenue === 'binance') {
      if (store.listAccountPositions('okx').some(hasAnyOwnedQty)) blockers.push('旧 OKX 对手持仓须先核清，禁止混用 Binance 对手');
      legs.sort((a, b) => ALL_SYMBOLS.indexOf(a.symbol) - ALL_SYMBOLS.indexOf(b.symbol) || Number(a.venue !== cfg.makerVenue) - Number(b.venue !== cfg.makerVenue));
    }
    const projectedRisk = projectAdditions(legs, blockers, warnings);
    const slices = validateSlices(legs, normParams.sliceUsd, blockers);
    const parallel = parallelPreview(cfg, legs, slices, blockers, warnings);
    const sliceCount = slices.length;
    if (legs.some(l => !tradable(l.venue, findLegQuote(marketState, l.venue, l.symbol)?.tradingState))) blockers.push('存在交易状态异常的合约，禁止新增风险');
    const earliestEnd = t + Math.max(0, sliceCount - 1) * normParams.intervalSec * 1000;
    const stopAt = parseUtc8TimestampMs(cfg.dividendTerms.snapshotTimeUtc8);
    const cut = parseUtc8TimestampMs(cfg.dividendTerms.reduceOnlyWindowStartUtc8);
    if ((stopAt && earliestEnd >= stopAt) || (cut && cut > t && earliestEnd >= cut)) blockers.push('批间等待将跨越快照或只减窗口，请缩短计划');
    const spreadHit = legs.some(l => (findLegQuote(marketState, l.venue, l.symbol)?.spreadBps ?? Infinity) > cfg.maxSpreadBps);
    if (spreadHit) blockers.push(`存在腿盘口价差超过阈值 ${cfg.maxSpreadBps} bp 或缺失报价`);

    const totalEstimatedFee = Math.round(legs.reduce((s, l) => s + l.estimatedFeeUsd, 0) * 100) / 100;
    const totalKoruUsd = legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL)?.notionalUsd ?? 0;
    const totalKoruShares = legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL)?.shares ?? '0';
    const totalHynixUsd = Math.round(legs.filter(l => l.symbol !== KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0) * 100) / 100;

    const previewId = `bgp-${randomUUID().slice(0, 12)}`;
    const digest = hashPayload(`preview-${action}`, { legs, slices, normParams, parallel: policyFor(parallel), termsHash: termsGate.expectedHash, termsRevision: cfg.dividendTerms.termsRevision });
    const preview: BitgetKoruPreview = {
      previewId,
      ok: blockers.length === 0,
      action,
      ...(parallel && { parallel }),
      sliceUsd: normParams.sliceUsd,
      intervalSec: normParams.intervalSec,
      sliceCount,
      requestDigest: digest,
      legs,
      totalKoruUsd,
      totalKoruShares,
      totalHynixUsd,
      estimatedFeeUsd: totalEstimatedFee,
      projectedRisk,
      warnings,
      blockers,
      l084Exempt: false,
      requiresTermsHash: termsGate.expectedHash,
      expectedTermsRevision: cfg.dividendTerms.termsRevision,
      generatedAt: t,
      expiresAt: t + PREVIEW_TTL_MS,
    };
    if (opts?.storeSnapshot !== false) {
      storePreviewSnapshot(
        preview,
        hashPayload(`params-${action}`, normParams),
        cfg.dividendTerms.termsRevision,
        termsGate.expectedHash,
        ctRec?.accountId ?? null,
        null,
      );
    }
    return preview;
  }

  /** L084 豁免：reduceOnly 平仓不受派息条款、-5% 护栏、资金费陷阱、硬帽、陈旧开仓盘口阻断，但强制校验显式参数与新鲜实仓 L205 封顶。 */
  function buildClosePreview(input: unknown, opts?: { storeSnapshot?: boolean }): BitgetKoruPreview {
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const normParams = normalizeCloseParams(raw);
    const cfg = store.getConfig();
    const t = now();
    const blockers: string[] = [];
    const warnings: string[] = ['L084 只减豁免：不受派息条款、-5% 护栏、资金费陷阱、甜点档硬帽与陈旧开仓盘口阻断'];
    if (memoryLedgerBlocked) blockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);
    if (store.listUnresolvedOrders().length) blockers.push('须先核清原单再平仓');

    const allRecs = normParams.accountId
      ? [store.getPoolAccount(normParams.accountId)!]
      : store.listPoolAccounts().filter(r => {
        const pos = store.getAccountPosition(r.venue, r.uid);
        return r.enabled || Boolean(pos && (hasAnyOwnedQty(pos) || pos.status !== 'flat'));
      });

    // 若指定 closeKoruUsd，按选中账户 KORU 归属总名义折算比例
    let effectiveRatio = normParams.fullClose ? 1 : (normParams.ratio ?? 1);
    if (!normParams.fullClose && normParams.ratio === null && normParams.closeKoruUsd !== null) {
      let bgOwned = 0;
      let ctOwned = 0;
      for (const rec of allRecs) {
        const pos = store.getAccountPosition(rec.venue, rec.uid);
        if (!pos) continue;
        const ownedKoru = Number(pos.ownedQtyBySymbol[KORU_SYMBOL] ?? '0');
        if (ownedKoru <= 0) continue;
        const px = referencePriceOfLeg(findLegQuote(marketState, rec.venue, KORU_SYMBOL));
        if (px === null || px <= 0) {
          blockers.push(`缺少 ${rec.venue} KORU 价格，无法按 closeKoruUsd 折算平仓比例`);
          bgOwned = ctOwned = 0;
          break;
        }
        if (rec.venue === 'bitget') bgOwned += ownedKoru * px;
        else ctOwned += ownedKoru * px;
      }
      const totalOwnedKoruUsd = bgOwned || ctOwned;
      if (totalOwnedKoruUsd > 0) {
        effectiveRatio = Math.min(1, normParams.closeKoruUsd / totalOwnedKoruUsd);
      } else if (blockers.length === 0) {
        blockers.push('当前没有可只减平仓的本模块归属 KORU 持仓');
      }
    }

    const held = allRecs.filter(rec => {
      const pos = store.getAccountPosition(rec.venue, rec.uid);
      return !!pos && hasAnyOwnedQty(pos);
    });
    const [first, second] = held.map(r => store.getAccountPosition(r.venue, r.uid)!.ownedQtyBySymbol);
    const pairedBinance = cfg.counterVenue === 'binance' && !normParams.accountId && held.length === 2
      && held.some(r => r.venue === 'binance') && held.some(r => r.venue === 'bitget')
      && ALL_SYMBOLS.every(sym => cmp(first[sym], second[sym]) === 0);
    if (pairedBinance && raw.orderType !== undefined) {
      throw new BitgetKoruError(400, 'invalid_close_params', '配对平仓按已保存挂单所与市价对冲执行，请移除旧委托类型并重新预览');
    }
    if (!pairedBinance && held.length) warnings.push('单户、非配平或旧对手仓位按原账户逐腿只减，不使用 Binance 并行对冲');
    const closeType = (venue: BitgetKoruVenue) => pairedBinance ? pairOrderType(cfg, venue)! : normParams.orderType;
    const closeStep = (rec: BitgetKoruPoolAccountRecord, sym: BitgetKoruSymbol) => {
      const spec = findLegQuote(marketState, rec.venue, sym)?.spec;
      return spec && executionRule(spec, closeType(rec.venue)).quantityStep;
    };
    // 对已配平合约只取整一次，按各户安全上限分配，不能逐户取整后裸平一边。
    const paired = new Map<BitgetKoruSymbol, { bg: string; counter: string }>();
    if (!normParams.accountId) {
      for (const sym of ALL_SYMBOLS) {
        let bg = '0';
        let counter = '0';
        let step: string | undefined;
        for (const rec of allRecs) {
          const qty = store.getAccountPosition(rec.venue, rec.uid)?.ownedQtyBySymbol[sym] ?? '0';
          if (isZero(qty)) continue;
          if (rec.venue === 'bitget') bg = add(bg, qty);
          else counter = add(counter, qty);
          const local = closeStep(rec, sym);
          if (local) step = step ? commonCoarserStep(step, local) : local;
        }
        if (!step || isZero(bg) || cmp(bg, counter) !== 0) continue;
        const goal = floorToStep(effectiveRatio < 1 ? numberToDecimal(Number(bg) * effectiveRatio) : bg, step);
        if (isZero(goal) || (normParams.fullClose && cmp(goal, bg) !== 0)) blockers.push(`${sym} 无法按共同步长等量平仓`);
        paired.set(sym, { bg: goal, counter: goal });
      }
    }
    const legs: BitgetKoruPreviewLeg[] = [];
    for (const rec of allRecs) {
      const pos = store.getAccountPosition(rec.venue, rec.uid);
      if (!pos || !hasAnyOwnedQty(pos)) continue;
      if (pos.reductionPending) blockers.push(`${rec.accountId} 只减后实仓未收敛，须先核对`);
      const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
      // L205 fail-closed：缺失或读取失败时禁止生成只减发单计划，绝不跳过实仓封顶
      if (!cache || cache.error !== null) {
        blockers.push(`${rec.venue}:${rec.accountId} 远端实仓缓存缺失或报错，已 fail-closed 拒发平仓（L205）`);
        continue;
      }
      for (const sym of ALL_SYMBOLS) {
        const ownedQty = pos.ownedQtyBySymbol[sym] ?? '0';
        if (isZero(ownedQty)) continue;
        const expectedSide = expectedSideOf(rec.venue, sym);
        const capQty = computeL205SafeReduceCap(rec, pos, sym, cache.positions);
        if (cmp(capQty, ownedQty) < 0) {
          warnings.push(`${rec.venue}:${sym} 已按 L205 min(owned, max(0, sameSideRemote-knownPeer)) 封顶为 ${capQty}（账本 ${ownedQty}）`);
        }
        const q = findLegQuote(marketState, rec.venue, sym);
        const step = closeStep(rec, sym);
        if (!step) {
          blockers.push(`缺少 ${rec.venue}:${sym} 合约步长规格`);
          continue;
        }
        const allocation = paired.get(sym);
        const bucket = rec.venue === 'bitget' ? 'bg' : 'counter';
        const scaledQty = allocation
          ? floorToStep(decMin(capQty, allocation[bucket]), step)
          : floorToStep(effectiveRatio < 1 ? numberToDecimal(Number(capQty) * effectiveRatio) : capQty, step);
        if (allocation) allocation[bucket] = sub(allocation[bucket], scaledQty);
        if (isZero(scaledQty)) continue;
        const side: 'buy' | 'sell' = expectedSide === 'long' ? 'sell' : 'buy';
        assertAllowedDirection(rec.venue, sym, side, true);
        const orderType = closeType(rec.venue);
        const px = orderPrice(q, side, orderType);
        if (!px) { blockers.push(`${rec.venue}:${sym} 缺少平仓报价`); continue; }
        const depth = orderType === 'market' ? depthBudget(q, side, scaledQty, px, cfg.maxSlippageBps) : null;
        const notionalUsd = Math.round(Number(depth?.amount ?? mul(scaledQty, px)) * 100) / 100;
        const feeBps = orderType !== 'post_only'
          ? rec.venue === 'bitget' ? cfg.fees.bitgetTakerBps : rec.venue === 'binance' ? cfg.fees.binanceTakerBps : cfg.fees.okxTakerBps
          : rec.venue === 'bitget' ? cfg.fees.bitgetMakerBps : rec.venue === 'binance' ? cfg.fees.binanceMakerBps : cfg.fees.okxMakerBps;
        legs.push({
          venue: rec.venue,
          accountId: rec.accountId,
          uidMasked: maskUid(rec.venue, rec.uid),
          symbol: sym,
          side,
          reduceOnly: true,
          orderType,
          shares: scaledQty,
          limitPrice: px,
          ...(depth && { budgetPrice: depth.price }),
          notionalUsd,
          estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
          role: roleForLeg(rec.venue, sym, 'close'),
        });
      }
    }

    if (pairedBinance) legs.sort((a, b) => ALL_SYMBOLS.indexOf(a.symbol) - ALL_SYMBOLS.indexOf(b.symbol) || Number(a.venue !== cfg.makerVenue) - Number(b.venue !== cfg.makerVenue));
    for (const [sym, remaining] of paired) {
      if (!isZero(remaining.bg) || !isZero(remaining.counter)) blockers.push(`${sym} 账户可减量不足，无法等量平仓，请先交接`);
    }
    if (legs.length === 0 && blockers.length === 0) blockers.push('当前没有可只减平仓的本模块归属持仓');
    const agg = computeAggregateState();
    const slices = validateSlices(legs, normParams.sliceUsd, blockers);
    const parallel = parallelPreview(cfg, legs, slices, blockers, warnings);
    const sliceCount = slices.length;
    const koru = legs.filter(l => l.symbol === KORU_SYMBOL);
    const singleSide = koru.some(l => l.venue === 'bitget') ? koru.filter(l => l.venue === 'bitget') : koru;
    const previewId = `bgp-${randomUUID().slice(0, 12)}`;
    const preview: BitgetKoruPreview = {
      previewId,
      ok: blockers.length === 0,
      action: 'close',
      ...(parallel && { parallel }),
      sliceUsd: normParams.sliceUsd,
      intervalSec: normParams.intervalSec,
      sliceCount,
      requestDigest: hashPayload('preview-close', { legs, slices, normParams, parallel: policyFor(parallel) }),
      legs,
      totalKoruUsd: singleSide.reduce((n, l) => n + l.notionalUsd, 0),
      totalKoruShares: sumDecimals(singleSide.map(l => l.shares)),
      totalHynixUsd: Math.round(legs.filter(l => l.symbol !== KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0) * 100) / 100,
      estimatedFeeUsd: Math.round(legs.reduce((s, l) => s + l.estimatedFeeUsd, 0) * 100) / 100,
      projectedRisk: agg.risk,
      warnings,
      blockers,
      l084Exempt: true,
      requiresTermsHash: null,
      expectedTermsRevision: cfg.dividendTerms.termsRevision,
      generatedAt: t,
      expiresAt: t + PREVIEW_TTL_MS,
    };
    if (opts?.storeSnapshot !== false) {
      storePreviewSnapshot(preview, hashPayload('params-close', normParams), cfg.dividendTerms.termsRevision, null, normParams.accountId, null);
    }
    return preview;
  }

  function buildRepairPreview(input: unknown, opts?: { storeSnapshot?: boolean; rebalance?: boolean }): BitgetKoruPreview {
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const normParams = normalizeRepairParams(opts?.rebalance ? { ...raw, mode: 'reduce_residual' } : raw);
    const action = opts?.rebalance ? 'rebalance' : 'repair';
    const mode = normParams.mode;
    const l084Exempt = mode === 'reduce_residual';
    const cfg = store.getConfig();
    const t = now();
    const agg = computeAggregateState();
    const blockers: string[] = [];
    const warnings: string[] = l084Exempt ? ['L084 只减豁免：reduce_residual 减险修复不受派息条款、-5% 护栏与开仓盘口门控阻断'] : [];

    if (memoryLedgerBlocked) blockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);
    if (!l084Exempt) {
      checkEntryState(blockers, true);
      const termsGate = evaluateDividendTermsGate(cfg.dividendTerms, t);
      blockers.push(...termsGate.blockers);
      if (isMarketStaleForVenue(cfg.counterVenue, cfg.maxBookAgeMs, t)) {
        blockers.push('行情已陈旧或缺失腿，禁止 hedge_missing 加仓补腿');
      }
      if (marketState.fundingTrap.active && marketState.fundingTrap.severity === 'critical' && marketState.fundingTrap.reason) {
        blockers.push(marketState.fundingTrap.reason);
      }
    }

    if (store.listUnresolvedOrders().length) blockers.push('须先核清原单再修复');
    const plan = planRepairOrders(
      agg.exposure,
      cfg.counterVenue,
      mode,
      (venue, sym) => {
        // 只减差额先保留完整股数，再按实际持仓账户的场所步长分配。
        if (l084Exempt) return fromUnits(1n);
        const step = findLegQuote(marketState, venue, sym)?.spec?.quantityStep;
        if (!step) throw new BitgetKoruError(409, 'gate_blocked', `缺少 ${venue}:${sym} 合约步长规格`);
        return step;
      },
    );
    const legs: BitgetKoruPreviewLeg[] = [];
    for (const item of orderReduceBeforeAdd(plan)) {
      if (item.reduceOnly) {
        // reduce_residual：按实际持仓号拆分并逐户按 L205 封顶（支持 OKX 多号池与指定 accountId）
        const holders = store.listPoolAccounts().filter(r => {
          if ((r.venue === 'bitget') !== (item.venue === 'bitget')) return false;
          if (normParams.accountId && r.accountId !== normParams.accountId) return false;
          const p = store.getAccountPosition(r.venue, r.uid);
          return p && !isZero(p.ownedQtyBySymbol[item.symbol]);
        });
        let remaining = item.shares;
        for (const rec of holders) {
          if (isZero(remaining)) break;
          const pos = store.getAccountPosition(rec.venue, rec.uid);
          if (!pos) continue;
          if (pos.reductionPending) blockers.push(`${rec.accountId} 只减后实仓未收敛，须先核对`);
          const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
          if (!cache || cache.error !== null) {
            blockers.push(`${rec.venue}:${rec.accountId} 远端实仓缺失或报错，已 fail-closed 拒发减险修复（L205）`);
            continue;
          }
          const safeCap = computeL205SafeReduceCap(rec, pos, item.symbol, cache.positions);
          const q = findLegQuote(marketState, rec.venue, item.symbol);
          const step = q?.spec?.quantityStep;
          if (!step) {
            blockers.push(`缺少 ${rec.venue}:${item.symbol} 合约步长规格`);
            continue;
          }
          const shares = floorToStep(decMin(remaining, safeCap), step);
          if (isZero(shares)) continue;
          remaining = sub(remaining, shares);
          const px = orderPrice(q, item.side, 'ioc');
          if (!px) { blockers.push('缺少只减修复报价'); continue; }
          const notionalUsd = Math.round(Number(shares) * Number(px) * 100) / 100;
          const feeBps = rec.venue === 'bitget' ? cfg.fees.bitgetTakerBps : rec.venue === 'binance' ? cfg.fees.binanceTakerBps : cfg.fees.okxTakerBps;
          legs.push({
            venue: rec.venue,
            accountId: rec.accountId,
            uidMasked: maskUid(rec.venue, rec.uid),
            symbol: item.symbol,
            side: item.side,
            reduceOnly: true,
            orderType: 'ioc',
            shares,
            limitPrice: px,
            notionalUsd,
            estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
            role: roleForLeg(rec.venue, item.symbol, action),
          });
        }
        if (!isZero(remaining)) blockers.push(`${item.symbol} 指定范围内仍有 ${remaining} 股无法安全只减，请核对持仓户和步长`);
        continue;
      }

      // hedge_missing：复用开仓账户健康/甜点档/价差/投影 -5% 护栏
      const rec = item.venue === 'bitget'
        ? getBitgetPoolRecord()
        : item.venue === 'binance'
          ? getBinancePoolRecord()
          : selectOkxPreviewAccount(cfg, normParams.accountId);
      if (!rec || (normParams.accountId && normParams.accountId !== rec.accountId) || !resolvePoolRecord(rec)) {
        blockers.push(`${item.venue} 可用健康账户未配置或已满帽/隔离，无法补腿 ${item.symbol}`);
        continue;
      }
      if (!isAccountCacheFresh(rec, cfg.maxBookAgeMs, t)) {
        blockers.push(`${item.venue}:${rec.accountId} 远端状态陈旧或读取失败，禁止 hedge_missing`);
        continue;
      }
      const q = findLegQuote(marketState, item.venue, item.symbol);
      if ((q?.spreadBps ?? Infinity) > cfg.maxSpreadBps) {
        blockers.push(`${item.venue}:${item.symbol} 价差超过阈值 ${cfg.maxSpreadBps} bp`);
      }
      const px = orderPrice(q, item.side, 'ioc');
      if (!px) { blockers.push('缺少补腿报价'); continue; }
      const specErr = validateOrderAgainstSpec(item.shares, px, q?.spec ?? null);
      if (specErr) blockers.push(specErr);
      const notionalUsd = Math.round(Number(item.shares) * Number(px) * 100) / 100;
      const feeBps = item.venue === 'bitget' ? cfg.fees.bitgetTakerBps : item.venue === 'binance' ? cfg.fees.binanceTakerBps : cfg.fees.okxTakerBps;
      legs.push({
        venue: item.venue,
        accountId: rec.accountId,
        uidMasked: maskUid(item.venue, rec.uid),
        symbol: item.symbol,
        side: item.side,
        reduceOnly: false,
        orderType: 'ioc',
        shares: item.shares,
        limitPrice: px,
        notionalUsd,
        estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
        role: roleForLeg(item.venue, item.symbol, action),
      });
    }

    const projectedRisk = l084Exempt ? agg.risk : projectAdditions(legs, blockers, warnings);
    if (legs.length === 0 && blockers.length === 0) blockers.push(agg.exposure.balanced ? '当前四腿净敞口已平衡，无需残腿修复' : '净敞口低于可执行步长，请人工核对');
    const termsHash = l084Exempt ? null : computeDividendTermsHash(cfg.dividendTerms);
    const previewId = `bgp-${randomUUID().slice(0, 12)}`;
    const preview: BitgetKoruPreview = {
      previewId,
      ok: blockers.length === 0,
      action,
      requestDigest: hashPayload(`preview-${action}`, { mode, legs }),
      legs,
      totalKoruUsd: legs.filter(l => l.symbol === KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0),
      totalKoruShares: sumDecimals(legs.filter(l => l.symbol === KORU_SYMBOL).map(l => l.shares)),
      totalHynixUsd: legs.filter(l => l.symbol !== KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0),
      estimatedFeeUsd: Math.round(legs.reduce((s, l) => s + l.estimatedFeeUsd, 0) * 100) / 100,
      projectedRisk,
      warnings,
      blockers,
      l084Exempt,
      requiresTermsHash: termsHash,
      expectedTermsRevision: cfg.dividendTerms.termsRevision,
      generatedAt: t,
      expiresAt: t + PREVIEW_TTL_MS,
    };
    if (opts?.storeSnapshot !== false) {
      storePreviewSnapshot(preview, hashPayload(`params-${action}`, normParams), cfg.dividendTerms.termsRevision, termsHash, normParams.accountId, mode);
    }
    return preview;
  }

  async function previewOpen(input: unknown): Promise<BitgetKoruPreview> {
    return buildOpenPreview('open', input);
  }
  async function previewClose(input: unknown): Promise<BitgetKoruPreview> {
    return buildClosePreview(input);
  }
  async function previewRebalance(input: unknown): Promise<BitgetKoruPreview> {
    return buildRepairPreview(input, { rebalance: true });
  }
  async function previewRepair(input: unknown): Promise<BitgetKoruPreview> {
    return buildRepairPreview(input);
  }

  async function runPreviewLegsJob(
    op: BitgetKoruOpName,
    action: 'open' | 'close' | 'rebalance' | 'repair',
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    getParamsDigest: () => string,
    revalidatePreview: (snap: { preview: BitgetKoruPreview; accountId: string | null; mode: RepairMode | null }) => BitgetKoruPreview,
  ): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }> {
    return runIdempotent(op, input, context, async (requestId, markDispatched) => {
      if (stopped) throw new BitgetKoruError(503, 'engine_stopping', '引擎正在停机，拒绝新任务');
      if (activeJobId !== null) throw new BitgetKoruError(409, 'job_in_progress', '已有任务在执行中，请等待完成或先停止');
      if (memoryLedgerBlocked) throw new BitgetKoruError(409, 'ledger_blocked', `账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);

      const admissionEpoch = stopEpoch;
      const paramsDigest = getParamsDigest();
      const matched = assertPreviewMatchesExecution(action, input, paramsDigest);
      // 二次现算门禁：确保预览至执行间行情/条款/账户未恶化（且严守预览固化的 accountId，执行期禁换号）
      const revalidated = revalidatePreview(matched);
      if (!revalidated.ok) {
        const hasDirectionError = revalidated.blockers.some(b => b.includes('严禁'));
        throw new BitgetKoruError(
          hasDirectionError ? 400 : 409,
          action === 'open' || action === 'rebalance' ? 'gate_blocked' : 'precondition_failed',
          revalidated.blockers.join('；'),
          { blockers: revalidated.blockers },
        );
      }

      // 执行预览固化的精确腿清单（含固化 accountId），严禁执行期切换成未检未锁账号
      const preview = matched.preview;
      if (!preview.ok || preview.requestDigest !== revalidated.requestDigest) {
        throw new BitgetKoruError(409, 'preview_stale', '旧预览被阻断或实际执行方案已变化，请重新预览');
      }
      const cfg = store.getConfig();
      const targetRecs: BitgetKoruPoolAccountRecord[] = [];
      const seenAcc = new Set<string>();
      for (const leg of preview.legs) {
        const rec = store.getPoolAccount(leg.accountId);
        if (!rec) {
          throw new BitgetKoruError(409, 'account_not_found', `预览固化的账户 ${leg.accountId} 已不存在，请重新预览`);
        }
        if (!seenAcc.has(rec.accountId)) {
          seenAcc.add(rec.accountId);
          targetRecs.push(rec);
        }
      }

      // 修复缺口取决于两侧归属，核对时同时锁定有仓的来源账户。
      const lockedRecs = [...targetRecs];
      for (const r of store.listPoolAccounts()) {
        const pos = store.getAccountPosition(r.venue, r.uid);
        if (!seenAcc.has(r.accountId) && pos && hasAnyOwnedQty(pos) && action !== 'close') lockedRecs.push(r);
      }
      const uta = targetRecs.some(r => r.venue === 'bitget' && r.uta);
      const approved = new Map(targetRecs.map(r => [r.accountId, bindingStamp(resolvePoolRecord(r))]));
      const pinnedAccount = (rec: BitgetKoruPoolAccountRecord) => {
        const current = resolvePoolRecord(store.getPoolAccount(rec.accountId));
        return current && approved.get(rec.accountId) === bindingStamp(current) ? current : null;
      };
      const trimmingResidual = action === 'close' && !computeAggregateState().exposure.balanced;
      const confirmedSpecs = new Map(marketState.legs.map(l => [l.venue + ':' + l.symbol, l.spec]));
      const batches = preview.sliceUsd ? planSlices(preview.legs, preview.sliceUsd, marketState) : [preview.legs];
      const jobHex12 = randomUUID().replace(/-/g, '').slice(0, 12);
      const jobId = `bgj-${jobHex12}`;
      const reservedQuotaKeys: string[] = [];
      const releaseReservedQuotas = async (): Promise<void> => {
        if (!options.releaseL205Quota) return;
        for (const key of reservedQuotaKeys) {
          try { await options.releaseL205Quota({ key }); } catch { /* best-effort release */ }
        }
        reservedQuotaKeys.length = 0;
      };

      // L205 跨模块冲突与配额预留（优先单组原子预留避免 strategy 级双倍计额，任务 finally 必释放；L084 只减豁免）
      try {
        if (!preview.l084Exempt) {
          const purpose = action === 'open' ? 'new-risk' as const : 'hedge' as const;
          for (const rec of targetRecs) {
            const acctLegs = preview.legs.filter(l => l.accountId === rec.accountId);
            const symbols = [...new Set(acctLegs.map(l => l.symbol))];
            if (options.checkL205Conflict) {
              const conflict = await options.checkL205Conflict({ venue: rec.venue, uid: rec.uid, symbols });
              if (conflict.blocked) {
                throw new BitgetKoruError(409, 'l205_conflict', conflict.reason ?? `账户 ${rec.venue} 存在 L205 跨模块冲突`);
              }
            }
          }
          if (options.reserveL205QuotaGroup) {
            const key = `bk:${jobId}:group`;
            const groupLegs = targetRecs.map(rec => {
              const acctLegs = preview.legs.filter(l => l.accountId === rec.accountId);
              const symbols = [...new Set(acctLegs.map(l => l.symbol))];
              const quotaSymbol = symbols.includes(KORU_SYMBOL) ? KORU_SYMBOL : symbols[0]!;
              const totalNotionalUsd = sumDecimals(acctLegs.map(l => preview.parallel ? mul(l.shares, budgetOf(l)) : numberToDecimal(l.notionalUsd, 4)));
              return { venue: rec.venue, uid: rec.uid, symbol: quotaSymbol, notionalUsd: totalNotionalUsd };
            });
            const bitgetSide = groupLegs.filter(l => l.venue === 'bitget').reduce((acc, l) => add(acc, l.notionalUsd), '0');
            const counterSide = groupLegs.filter(l => l.venue !== 'bitget').reduce((acc, l) => add(acc, l.notionalUsd), '0');
            const moduleNotionalUsd = decMax(bitgetSide, counterSide);
            const quota = await options.reserveL205QuotaGroup({ key, purpose, moduleNotionalUsd, legs: groupLegs });
            if (quota.blocked) {
              throw new BitgetKoruError(409, 'l205_quota_exceeded', quota.reason ?? `总单边名义 $${moduleNotionalUsd} 超出 L205 配额`);
            }
            reservedQuotaKeys.push(key);
          } else {
            for (const rec of targetRecs) {
              const acctLegs = preview.legs.filter(l => l.accountId === rec.accountId);
              const symbols = [...new Set(acctLegs.map(l => l.symbol))];
              const totalNotionalUsd = sumDecimals(acctLegs.map(l => preview.parallel ? mul(l.shares, budgetOf(l)) : numberToDecimal(l.notionalUsd, 4)));
              const quotaSymbol = symbols.includes(KORU_SYMBOL) ? KORU_SYMBOL : symbols[0]!;
              if (options.reserveL205Quota) {
                const key = `bk:${jobId}:${rec.venue}:${rec.uid}`;
                const quota = await options.reserveL205Quota({
                  venue: rec.venue,
                  uid: rec.uid,
                  symbol: quotaSymbol,
                  notionalUsd: totalNotionalUsd,
                  key,
                  purpose,
                });
                if (quota.blocked) {
                  throw new BitgetKoruError(409, 'l205_quota_exceeded', quota.reason ?? `账户 ${rec.venue} 总名义 $${totalNotionalUsd} 超出 L205 配额`);
                }
                reservedQuotaKeys.push(key);
              } else if (options.checkL205Quota) {
                const quota = await options.checkL205Quota({
                  venue: rec.venue,
                  uid: rec.uid,
                  symbol: quotaSymbol,
                  notionalUsd: totalNotionalUsd,
                  purpose,
                });
                if (quota.blocked) {
                  throw new BitgetKoruError(409, 'l205_quota_exceeded', quota.reason ?? `账户 ${rec.venue} 总名义 $${totalNotionalUsd} 超出 L205 配额`);
                }
              }
            }
          }
        }
      } catch (err) {
        await releaseReservedQuotas();
        throw err;
      }

      // 字典序获取全部参与账户的 UID 锁
      let lockHandle: Awaited<ReturnType<typeof accounts.acquireUidLocks>>;
      try {
        lockHandle = await accounts.acquireUidLocks(lockedRecs.map(r => ({ venue: r.venue, uid: r.uid })));
      } catch (err) {
        await releaseReservedQuotas();
        throw err;
      }

      const evidence: LockedEvidence = { reductions: new Map() };
      // 等待 UID 锁期间可能发生停机、账户/仓位变化，锁内重新核验计划。
      try {
        if (stopped || stopController.signal.aborted) throw new BitgetKoruError(503, 'engine_stopping', '引擎已停止');
        const snapshots = await Promise.all(lockedRecs.map(r => refreshAccountRemote(r, stopController.signal, evidence, undefined, preview.l084Exempt)));
        if (snapshots.includes('changed')) throw new BitgetKoruError(409, 'preview_stale', '远端实仓增加或减仓待核，已保留外仓下限，请核对');
        if (snapshots.includes('unavailable')) throw new BitgetKoruError(409, 'precondition_failed', '锁内账户快照读取失败');
        if (admissionEpoch !== stopEpoch || stopped) throw new BitgetKoruError(409, 'precondition_failed', '任务在受理前已停止');
        assertPreviewMatchesExecution(action, input, paramsDigest);
        const latest = revalidatePreview(matched);
        if (!latest.ok || latest.requestDigest !== preview.requestDigest) {
          throw new BitgetKoruError(409, 'preview_stale', latest.blockers.join('；') || '锁内复核发现执行方案已变化');
        }
        {
          for (const rec of lockedRecs) {
            const pos = store.getAccountPosition(rec.venue, rec.uid);
            const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
            if (!cache || cache.error || !resolvePoolRecord(rec)) throw new BitgetKoruError(409, 'precondition_failed', '缺少锁内账户快照');
            cache.confirmPositions?.();
            for (const sym of ALL_SYMBOLS) {
              const peer = knownPeerOwned.get(cacheKey(rec.venue, rec.uid))?.[sym] ?? '0';
              const diff = cmp(sameSideRemoteQty(cache.positions, rec.venue, sym), add(pos?.ownedQtyBySymbol[sym] ?? '0', peer));
              if (diff > 0 || (diff < 0 && action !== 'close')) {
                throw new BitgetKoruError(409, 'preview_stale', '远端实仓与已知归属不一致，请刷新核对');
              }
            }
          }
        }
        // 配额预留后还要等 UID 锁和远端刷新，正式受理前必须再核对一次；受理后不再检查。
        if (action === 'open') {
          const block = options.openGate?.();
          if (block) throw new BitgetKoruError(409, 'l205_quota_exceeded', block.message);
        }
      } catch (err) {
        lockHandle.release();
        await releaseReservedQuotas();
        throw err;
      }
      previewSnapshots.delete(preview.previewId);

      let job: BitgetKoruJob;
      try {
        const t = now();
        job = {
          id: jobId,
          requestId,
          action,
          status: 'running',
          message: null,
          ...(preview.parallel && { parallel: structuredClone(preview.parallel) }),
          schedule: { total: batches.length, completed: 0, intervalSec: preview.intervalSec ?? 0, nextAt: null },
          targetKoruUsd: preview.totalKoruUsd,
          targetKoruShares: preview.totalKoruShares,
          counterVenue: cfg.counterVenue,
          l084Exempt: preview.l084Exempt,
          stopRequested: false,
          orders: [],
          createdAt: t,
          updatedAt: t,
        };
        const positions = lockedRecs.map(rec => {
          const pos = store.getAccountPosition(rec.venue, rec.uid)
            ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, t);
          pos.knownPeerOwnedBySymbol = { ...(knownPeerOwned.get(cacheKey(rec.venue, rec.uid)) ?? emptyQtyBySymbol()) };
          return pos;
        });
        store.acceptJob(job, {
          requestId, operation: op, subject: context?.sessionId?.trim() ?? '', payloadHash: hashPayload(op, input),
          state: 'accepted', rejectionCode: null, responseJson: JSON.stringify({ job, state: stateView() }),
          referenceKind: 'job', referenceId: jobId, acceptedAt: t,
        }, positions);
        markDispatched();
      } catch (err) {
        lockHandle.release();
        await releaseReservedQuotas();
        throw err;
      }
      activeJob = job;
      activeJobId = jobId;
      for (const rec of lockedRecs) activeJobUids.add(cacheKey(rec.venue, rec.uid));

      const execSignal = stopController.signal;
      let seq = 0;

      const runTask = async (): Promise<void> => {
        let anyLegFilled = false;
        const markInvolvedAttention = (reason: string): void => {
          for (const tr of targetRecs) {
            const tp = store.getAccountPosition(tr.venue, tr.uid)
              ?? defaultAccountPositionRecord(tr.venue, tr.uid, tr.accountId, tr.kind, now());
            tp.status = 'attention';
            tp.attentionReason = reason;
            tp.revision += 1;
            tp.updatedAt = now();
            try {
              store.saveAccountPosition(tp);
            } catch (err) {
              markLedgerBlocked(`${tr.venue}:${tr.uid}`, `发单后标 attention 写盘失败：${sanitizeErrorText(err)}`);
            }
          }
        };
        const assertContinue = (): void => {
          options.assertWriter?.();
          if (memoryLedgerBlocked) throw new Error('账本已锁停');
          if (targetRecs.some(r => !pinnedAccount(r))) {
            job.status = 'attention';
            throw new Error('L207 原账户身份或凭据版本已变化，停止续发');
          }
          if (job.stopRequested || execSignal.aborted || stopped) throw new Error('已停止续批，已受理委托按原号核清');
          if (!preview.l084Exempt) {
            const gate = evaluateDividendTermsGate(cfg.dividendTerms, now());
            if (!gate.ok) throw new Error(gate.blockers.join('；'));
            if (isMarketStaleForVenue(cfg.counterVenue, cfg.maxBookAgeMs, now())) throw new Error('执行时盘口过期，已停止新增风险');
            const trap = detectFundingTrap(marketState.legs, cfg.counterVenue, cfg.hynixRatio, cfg.hynixSplitMode, cfg.fundingTrapThresholdBps, now());
            if (trap.severity === 'critical') throw new Error(trap.reason ?? '资金费风险');
            for (const key of reservedQuotaKeys) {
              if (options.renewL205Quota && !options.renewL205Quota({ key })) throw new Error('L205 预留失效，禁止继续增仓');
            }
          }
        };

        let remainingLegs: BitgetKoruPreviewLeg[] = [];
        let batchQuotes: BitgetKoruPreviewLeg[] = [];
        const remainingQty = new Map<BitgetKoruPreviewLeg, string>();
        let quoteCheckedAt = 0;
        const refreshBatch = async (): Promise<void> => {
          quoteCheckedAt = now();
          const batch = batchQuotes;
          const unique = new Map(batch.map(l => [`${l.venue}:${l.symbol}`, l]));
          const fresh = await Promise.all([...unique.values()].map(l => marketReader.fetchLeg(l.venue, l.symbol, execSignal, uta)));
          for (const q of fresh) {
            const i = marketState.legs.findIndex(l => l.venue === q.venue && l.symbol === q.symbol);
            if (i < 0 || q.error) throw new Error(q.error ?? '缺少所选盘口');
            if (!preview.l084Exempt && !tradable(q.venue, q.tradingState)) throw new Error('合约交易状态异常，已停止新增风险');
            const prev = confirmedSpecs.get(q.venue + ':' + q.symbol);
            if (prev?.quantityStep !== q.spec?.quantityStep || prev?.contractMultiplier !== q.spec?.contractMultiplier) {
              throw new Error('合约规格已变更，请重新预览');
            }
            // PM 保留原分档模型。经典账户的增仓分档随账户快照重新读取。
            const prior = marketState.legs[i];
            if (q.venue === 'binance' && !targetRecs.some(r => r.venue === 'binance' && needsClassicLimits(r)) && prior.tierSource === 'venue') {
              q.tiers = prior.tiers;
              q.tierSource = prior.tierSource;
            }
            marketState.legs[i] = q;
          }
          assertContinue();
          const at = now();
          const repriced = remainingLegs.filter(l => !isZero(remainingQty.get(l) ?? l.shares)).map(leg => {
            const shares = remainingQty.get(leg) ?? leg.shares;
            const q = findLegQuote(marketState, leg.venue, leg.symbol);
            const px = orderPrice(q, leg.side, leg.orderType);
            if (!px) throw new Error('缺少可执行报价');
            checkSendQuote(leg, shares, px, q, at, cfg.maxBookAgeMs, cfg.maxSpreadBps, cfg.maxSlippageBps);
            const limitPrice = decMax(px, leg.limitPrice);
            const scale = Number(mul(shares, limitPrice)) / Number(mul(leg.shares, leg.limitPrice));
            return { ...leg, shares, limitPrice, estimatedFeeUsd: leg.estimatedFeeUsd * scale };
          });
          if (!preview.l084Exempt) {
            const blockers: string[] = [];
            projectAdditions(repriced, blockers, []);
            if (blockers.length) throw new Error(blockers.join('；'));
          }
        };

        const send = async (leg: BitgetKoruPreviewLeg, qty: string, firstOfPair = false): Promise<string> => {
          const rec = targetRecs.find(r => r.accountId === leg.accountId)!;
          const currentSeq = seq++;
          if (rec.venue === 'okx') {
            activeTokenUid = rec.uid;
            const ledger = store.getLedgerState();
            ledger.tokenHolderUid = rec.uid;
            ledger.updatedAt = now();
            store.saveLedgerState(ledger);
            const pos = store.getAccountPosition(rec.venue, rec.uid)!;
            pos.lastTokenAt = now();
            store.saveAccountPosition(pos);
          }
          const attempts = leg.orderType === 'post_only' ? Math.min(100, Math.max(1, options.maxChaseAttempts ?? cfg.maxChaseAttempts)) : 1;
          for (let attempt = 0; attempt < attempts; attempt++) {
            if (job.stopRequested || execSignal.aborted || stopped) throw new Error('已停止续批');
            accounts.checkIdentity();
            const account = pinnedAccount(rec);
            if (!account) {
              job.status = 'attention';
              throw new Error('L207 账户身份已变化，停止发单');
            }
            if (attempt > 0 || (firstOfPair && now() - quoteCheckedAt >= cfg.maxBookAgeMs / 3)) {
              if (!preview.l084Exempt) await verifyRemote();
              await refreshBatch();
            }
            assertContinue();
            if (leg.reduceOnly) {
              const mode = rec.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard';
              const { positions, confirm } = await withPhaseSignal(settleTimeoutMs, s =>
                readPositionSnapshot(clientOf(rec.venue), account, s, mode), [execSignal]);
              execSignal.throwIfAborted();
              confirm?.();
              const pos = ensureAccountPosition(store, account, now());
              if (recordLockedPositions(rec, positions, evidence)) throw new Error('只减前发现新外仓，已保护其数量，请重新预览');
              const cap = computeL205SafeReduceCap(rec, pos, leg.symbol, positions);
              if (cmp(qty, cap) > 0) throw new Error(`${leg.symbol} 可减量已降至 ${cap}，请重新核对`);
            }
            const q = findLegQuote(marketState, leg.venue, leg.symbol);
            const price = orderPrice(q, leg.side, leg.orderType);
            if (!price) throw new Error('下单前无有效限价');
            const beforeSendGuard = (): void => {
              assertContinue();
              assertOriginalAccount(account);
              checkSendQuote(leg, qty, price, q, now(), cfg.maxBookAgeMs, cfg.maxSpreadBps, cfg.maxSlippageBps);
              if (preview.sliceUsd && leg.symbol === KORU_SYMBOL && (leg.venue === 'bitget' || !preview.legs.some(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL))
                && cmp(mul(qty, price), numberToDecimal(preview.sliceUsd)) > 0) throw new Error('追价后单批金额超限');
            };
            beforeSendGuard();
            const result = await executeSingleOrder(runnerDeps(), {
              job, jobHex12, role: leg.role, seq: currentSeq, attempt, account,
              symbol: leg.symbol, side: leg.side, orderType: leg.orderType, price, qty,
              reduceOnly: leg.reduceOnly, signal: execSignal,
              waitMsBeforeCancel: Math.min(options.chaseWaitMs ?? cfg.chaseWaitMs, 30_000),
              beforeSendGuard, checkLedgerBlocked: () => memoryLedgerBlocked,
            });
            if (!isZero(result.filledQty)) anyLegFilled = true;
            if (result.status === 'settled') {
              if (leg.reduceOnly && !isZero(result.filledQty)) {
                const key = `${cacheKey(rec.venue, rec.uid)}:${leg.symbol}`;
                evidence.reductions.set(key, add(evidence.reductions.get(key) ?? '0', result.filledQty));
              }
              remainingLegs = remainingLegs.filter(l => l !== leg);
              return result.filledQty;
            }
            if (result.status === 'rejected' && result.postOnlyRejected && attempt + 1 < attempts) {
              await sleepAbortable(Math.min(500, options.chaseWaitMs ?? cfg.chaseWaitMs), execSignal);
              continue;
            }
            if (result.status === 'uncertain' || result.status === 'attention') {
              job.status = 'attention';
              if (rec.venue === 'okx' && cfg.poolFaultPolicy === 'isolate_faulty') isolatedOkxUids.add(cacheKey(rec.venue, rec.uid));
            }
            throw new Error(result.message ?? `委托异常 ${result.status}`);
          }
          throw new Error('超过追价上限');
        };

        const deps = runnerDeps();
        const verifyRemote = async (): Promise<void> => {
          const checks = await Promise.allSettled(lockedRecs.map(async rec => {
            const read = await refreshAccountRemote(rec, execSignal, evidence, { deps, job });
            if (read === 'changed') throw new Error(`${rec.venue} 实仓与归属不一致，已停止续发并保留核验记录`);
            if (read !== 'ok') throw new Error(`${rec.venue} 成交后未能核对实仓`);
            const key = cacheKey(rec.venue, rec.uid);
            const cache = remoteCache.get(key)!;
            const pos = store.getAccountPosition(rec.venue, rec.uid)!;
            for (const sym of ALL_SYMBOLS) {
              if (!preview.legs.some(l => l.symbol === sym) && isZero(pos.ownedQtyBySymbol[sym])) continue;
              const expected = add(pos.ownedQtyBySymbol[sym], knownPeerOwned.get(key)?.[sym] ?? '0');
              if (cmp(sameSideRemoteQty(cache.positions, rec.venue, sym), expected) !== 0
                || [...cache.pendingOrders, ...cache.pendingAlgos].some(o => o.symbol === sym)) {
                throw new Error(`${rec.venue}:${sym} 实仓或挂单与已核清账本不一致`);
              }
            }
          }));
          for (const check of checks) if (check.status === 'rejected') throw check.reason;
          for (const rec of lockedRecs) remoteCache.get(cacheKey(rec.venue, rec.uid))?.confirmPositions?.();
          if (evidence.reductions.size > 0) {
            // 同批全部实仓、挂单通过后才解除。失败或重启由 L233 双读接管。
            try {
              const verified = lockedRecs.map(r => store.getAccountPosition(r.venue, r.uid)!)
                .filter(pos => pos.reductionPending);
              store.confirmReductions(verified);
              evidence.reductions.clear();
            } catch (err) {
              markLedgerBlocked('global', '只减实仓核验结果落盘失败，禁止继续交易');
              throw err;
            }
          }
        };

        const runPaired = async (): Promise<void> => {
          const failure = new AbortController();
          const signal = anySignal([execSignal, failure.signal]);
          const progress = job.parallel!;
          const late = new Set<BitgetKoruOrderRecord>();
          deps.onLateOrder = order => late.add(order);
          const reads = new Map<string, { revision: number; promise: Promise<void> }>();
          let monitoringError: unknown;
          deps.onHedgeFailure = err => {
            if (!signal.aborted) {
              monitoringError ??= err;
              failure.abort();
            }
          };
          const readAccount = async (rec: BitgetKoruPoolAccountRecord) => {
            if (!pinnedAccount(rec)) {
              job.status = 'attention';
              throw new Error('L207 账户身份已变化，停止发单');
            }
            const previous = reads.get(rec.accountId);
            const pos = () => store.getAccountPosition(rec.venue, rec.uid)!;
            if (previous) {
              await previous.promise;
              if (previous.revision === pos().revision) return;
              return readAccount(rec);
            }
            const origin = pos();
            const start = job.orders.length;
            const inFlight = (o: BitgetKoruOrderRecord) => ['intent', 'working', 'partially_filled', 'uncertain'].includes(o.status);
            const possible = job.orders.filter(inFlight);
            const check = async () => {
              const state = await refreshAccountRemote(rec, signal, {
                reductions: evidence.reductions, concurrent: { before: origin.ownedQtyBySymbol, orders: job.orders },
              }, { deps, job });
              if (state === 'changed') throw new Error(`${rec.venue} 实仓与归属不一致，已停止续发并保留核验记录`);
              if (state !== 'ok') throw new Error(`${rec.venue} 未能核对实仓或挂单`);
              const key = cacheKey(rec.venue, rec.uid);
              const cache = remoteCache.get(key)!;
              const candidates = [...possible, ...job.orders.slice(start)].filter(o => o.venue === rec.venue && o.uid === rec.uid && o.jobId === job.id);
              const seen = new Set<string>();
              if (cache.pendingAlgos.length) throw new Error(`${rec.venue} 存在外部条件单`);
              for (const p of cache.pendingOrders) {
                const o = candidates.find(order => order.clOrdId === p.clOrdId);
                if (!o || seen.has(p.clOrdId) || !matchesTaskOrder(p, o, rec.posMode ?? '')) {
                  throw new Error(`${rec.venue}:${p.symbol} 存在陌生或身份不符的挂单`);
                }
                seen.add(p.clOrdId);
              }
              const current = pos();
              for (const sym of ALL_SYMBOLS) {
                const peer = knownPeerOwned.get(key)?.[sym] ?? '0';
                const qty = sameSideRemoteQty(cache.positions, rec.venue, sym);
                const before = origin.ownedQtyBySymbol[sym], owned = current.ownedQtyBySymbol[sym];
                const reducing = candidates.filter(o => o.symbol === sym && o.reduceOnly && inFlight(o))
                  .map(o => sub(o.qty, o.bookedFilledQty));
                const low = sub(decMin(before, owned), add(...reducing));
                if (cmp(qty, add(peer, low)) < 0) throw new Error(`${rec.venue}:${sym} 实仓与归属不一致，已停止续发`);
                if (!candidates.some(o => o.symbol === sym)) {
                  if (cmp(qty, add(peer, owned)) !== 0) throw new Error(`${rec.venue}:${sym} 实仓与归属不一致`);
                  // 本次读取在该合约减仓之后且没有新的减仓。未来读到的超额不能再用旧成交解释。
                  if (evidence.reductions.has(`${key}:${sym}`)) evidence.reductions.set(`${key}:${sym}`, '0');
                }
              }
            };
            const promise = check().finally(() => reads.delete(rec.accountId));
            reads.set(rec.accountId, { revision: origin.revision, promise });
            await promise;
          };
          const risk = () => {
            const value = pairRisk(cfg, preview.legs, job.orders);
            progress.deviationUsd = value.deviationUsd;
            progress.effectiveLimitUsd = value.effectiveLimitUsd;
            return value;
          };
          deps.onBooked = (o, qty) => {
            anyLegFilled = true;
            if (o.reduceOnly) {
              const key = `${cacheKey(o.venue, o.uid!)}:${o.symbol}`;
              evidence.reductions.set(key, add(evidence.reductions.get(key) ?? '0', qty));
            }
            risk();
          };
          const checkLease = () => {
            options.assertWriter?.();
            if (memoryLedgerBlocked || stopped || signal.aborted || job.stopRequested) throw new Error('已停止续批');
            if (!preview.l084Exempt) {
              const gate = evaluateDividendTermsGate(cfg.dividendTerms, now());
              if (!gate.ok) throw new Error(gate.blockers.join('；'));
              for (const key of reservedQuotaKeys) {
                if (options.renewL205Quota && !options.renewL205Quota({ key })) throw new Error('L205 预留失效，已停止续批');
              }
            }
          };
          const refresh = async (legs: BitgetKoruPreviewLeg[], stop: AbortSignal) => {
            stop.throwIfAborted();
            const needed = preview.legs.filter(l => {
              if (legs.some(chosen => chosen.venue === l.venue && chosen.symbol === l.symbol)) return true;
              const old = findLegQuote(marketState, l.venue, l.symbol);
              return !old?.effectiveBookAt || now() - old.effectiveBookAt >= cfg.maxBookAgeMs / 2;
            });
            const tasks = needed.map(async leg => {
              const q = await marketReader.fetchLeg(leg.venue, leg.symbol, stop, uta);
              const i = marketState.legs.findIndex(l => l.venue === q.venue && l.symbol === q.symbol);
              const spec = confirmedSpecs.get(q.venue + ':' + q.symbol);
              const restriction = q.spec && positionRestriction(q.spec, leg.side);
              if (!leg.reduceOnly && restriction) throw new Error(restriction);
              // 方向限仓随行情更新，单独按实际开平方向判断。其余规格必须与确认时一致。
              if (i < 0 || q.error || !q.spec || !spec
                || JSON.stringify({ ...q.spec, positionControlSide: undefined }) !== JSON.stringify({ ...spec, positionControlSide: undefined })) {
                throw new Error(q.error ?? '合约规格已变更，请重新预览');
              }
              if (!leg.reduceOnly && !tradable(q.venue, q.tradingState)) throw new Error('合约交易状态异常，已停止新增风险');
              const old = marketState.legs[i];
              if ((old.effectiveBookAt ?? 0) > (q.effectiveBookAt ?? 0)) throw new Error('盘口时间回退');
              if (q.venue === 'binance' && !targetRecs.some(r => r.venue === 'binance' && needsClassicLimits(r)) && old.tierSource === 'venue') {
                q.tierSource = old.tierSource;
                q.tiers = old.tiers;
              }
              marketState.legs[i] = q;
            });
            const targets = targetRecs.filter(rec => legs.some(l => l.accountId === rec.accountId));
            const results = await Promise.allSettled([...tasks, ...targets.map(readAccount)]);
            for (const r of results) if (r.status === 'rejected') throw r.reason;
            stop.throwIfAborted();
          };
          const account = (leg: BitgetKoruPreviewLeg, qty: string) => {
            const rec = targetRecs.find(r => r.accountId === leg.accountId)!;
            const resolved = pinnedAccount(rec);
            if (!resolved || resolved.uid !== rec.uid || resolved.venue !== leg.venue) {
              job.status = 'attention';
              throw new Error('L207 账户身份已变化，停止发单');
            }
            if (!isAccountCacheFresh(rec, cfg.maxBookAgeMs, now())) throw new Error('配对账户快照已过期');
            const cache = remoteCache.get(cacheKey(rec.venue, rec.uid))!;
            if (leg.reduceOnly) {
              const pos = ensureAccountPosition(store, resolved, now());
              const cap = computeL205SafeReduceCap(rec, pos, leg.symbol, cache.positions);
              if (cmp(qty, cap) > 0) throw new Error(`${leg.symbol} 可减量已降至 ${cap}，请重新核对`);
            }
            return resolved;
          };
          checkWaitingAccounts = async () => {
            const checks = await Promise.allSettled(targetRecs.map(readAccount));
            for (const c of checks) if (c.status === 'rejected') {
              monitoringError = new Error('批间核仓失败，' + sanitizeErrorText(c.reason));
              failure.abort();
            }
          };
          try {
            await refresh(preview.legs, signal);
            // 用刚核实的账户杠杆和分档重新检查整组，不能先让单个资金需求较小的组通过。
            const budget: PairedBudget = { plan: preview.legs, accounts: new Map() };
            if (!preview.l084Exempt) {
              for (const rec of targetRecs.filter(needsClassicLimits)) {
                const first = remoteCache.get(cacheKey(rec.venue, rec.uid));
                if (!first?.balance || !first.ownedBeforeRead) throw new Error('无法确认经典账户起始额度');
                budget.accounts.set(rec.accountId, { initial: first, ceiling: first.balance.availableUsd, costPerShare: new Map() });
              }
              const blockers: string[] = [];
              projectAdditions(preview.legs, blockers, [], budget);
              if (blockers.length) throw new Error(blockers.join('；'));
            }
            // 首轮在两组共同通过后才允许并发，不让任一组抢在另一组的首笔门禁之前发出。
            for (const leg of batches[0]!) {
              const q = findLegQuote(marketState, leg.venue, leg.symbol);
              checkSendQuote(leg, leg.shares, orderPrice(q, leg.side, leg.orderType) ?? '0', q, now(),
                cfg.maxBookAgeMs, cfg.maxSpreadBps, cfg.maxSlippageBps, true);
            }
            await executePairs({
              job, jobHex12, batches, cfg, deps, signal, sliceUsd: preview.sliceUsd!, risk, checkLease,
              checkContinue: assertContinue, account, read: refresh, market: () => marketState,
              blocked: () => memoryLedgerBlocked,
              verify: async () => {
                const verified = await Promise.allSettled(targetRecs.map(readAccount));
                for (const result of verified) if (result.status === 'rejected') throw result.reason;
              },
              project: legs => {
                const blockers: string[] = [];
                projectAdditions(legs, blockers, [], budget);
                if (blockers.length) throw new Error(blockers.join('；'));
              },
            });
            if (monitoringError) throw monitoringError;
            await verifyRemote();
          } catch (err) {
            throw monitoringError ?? err;
          } finally {
            checkWaitingAccounts = null;
            await Promise.allSettled([...reads.values()].map(r => r.promise));
            // 拒单先返回、同号活单后到时，原执行栈可能已退出。两组停增后仍持有 UID 锁，
            // 只接管已严格认领的原单，核查撤余与末笔。保留冲突，不授权补单或追价。
            await drainLateOrders(deps, job, late, order => {
              const rec = targetRecs.find(r => r.accountId === order.accountId);
              return rec && pinnedAccount(rec);
            });
          }
          if (monitoringError) throw monitoringError;
          risk();
          if (!computeAggregateState().exposure.balanced) throw new Error('存在未配平残腿，请核对后修复');
          job.status = 'completed';
          job.message = `两组共 ${job.orders.length} 笔委托及实仓核清完成`;
        };

        try {
          if (job.parallel) {
            await runPaired();
            return;
          }
          const filled = emptyQtyBySymbol();
          let partial = false;
          for (const [index, batch] of batches.entries()) {
            if (index && job.schedule) {
              let wait = Math.ceil(job.schedule.intervalSec * 1000);
              job.schedule.nextAt = now() + wait;
              job.updatedAt = now();
              store.upsertJob(job);
              const interrupt = new AbortController();
              const delaySignal = anySignal([execSignal, interrupt.signal]);
              let pending: Promise<void> | null = null;
              let fault: Error | null = null;
              checkWaitingAccounts = () => pending ??= verifyRemote().catch(err => {
                fault = new Error('批间核仓失败，' + sanitizeErrorText(err));
                interrupt.abort();
              }).finally(() => { pending = null; });
              try {
                while (wait > 0 && !delaySignal.aborted && !job.stopRequested) {
                  const part = Math.min(15_000, wait);
                  await sleepAbortable(part, delaySignal);
                  wait -= part;
                  if (delaySignal.aborted || job.stopRequested) break;
                  if (!preview.l084Exempt) {
                    const gate = evaluateDividendTermsGate(cfg.dividendTerms, now());
                    if (!gate.ok) throw new Error(gate.blockers.join('；'));
                    for (const key of reservedQuotaKeys) {
                      if (options.renewL205Quota && !options.renewL205Quota({ key })) throw new Error('等待期间预留失效，已停止续批');
                    }
                  }
                }
              } finally {
                checkWaitingAccounts = null;
                interrupt.abort();
                await pending;
              }
              if (fault) throw fault;
              refreshEpoch++; // 丢弃等待期未返回的监测快照，下一批重新核仓
              job.schedule.nextAt = null;
              if (wait === 0 && job.schedule.intervalSec > 0) store.upsertJob(job);
            }
            if (job.stopRequested || execSignal.aborted) { job.status = 'stopped'; job.message = '已停止续批'; break; }
            if (index) await verifyRemote();
            batchQuotes = batch;
            remainingLegs = [...batch];
            remainingQty.clear();
            await refreshBatch();
            for (const sym of ALL_SYMBOLS) {
              const group = batch.filter(l => l.symbol === sym);
              if (!group.length) continue;
              const first = group[0];
              const requested = remainingQty.get(first) ?? first.shares;
              if (isZero(requested)) throw new Error('首腿部成不足以建立护盾，停止并核对残腿');
              const firstQty = await send(first, requested, true);
              const shortFill = cmp(firstQty, requested) !== 0;
              if (shortFill) partial = true;
              if (isZero(firstQty)) {
                if (!anyLegFilled && action === 'open') {
                  job.status = 'stopped';
                  job.message = 'KORU 首腿零成交，未发送对冲和护盾';
                  break;
                }
                throw new Error(`${sym} 零成交，未完成配套委托`);
              }
              filled[sym] = add(filled[sym], firstQty);
              if (action === 'open' && sym === KORU_SYMBOL && shortFill) {
                // 在对手腿首次发送前同步护盾余量，追价与实发共享同一组股数。
                for (const goal of preview.legs.filter(l => l.venue === 'bitget' && l.symbol !== KORU_SYMBOL)) {
                  const shields = batch.filter(l => l.symbol === goal.symbol);
                  const cumulative = proportionalShares(goal.shares, filled[KORU_SYMBOL], preview.totalKoruShares, sharedStep(marketState, shields));
                  const due = sub(cumulative, filled[goal.symbol]);
                  for (const shield of shields) remainingQty.set(shield, due);
                }
              }
              const peers = group.slice(1);
              const paired = first.venue === 'bitget' && peers.length && cmp(add(...peers.map(l => l.shares)), first.shares) === 0;
              if (!paired && shortFill && peers.length) throw new Error(`${sym} 非配平首腿部成，已暂停后续委托`);
              let remaining = firstQty;
              if (paired) {
                let budget = firstQty;
                for (const leg of peers) {
                  const due = decMin(budget, leg.shares);
                  remainingQty.set(leg, due);
                  budget = sub(budget, due);
                }
              }
              for (const leg of peers) {
                const qty = remainingQty.get(leg) ?? leg.shares;
                if (isZero(qty)) continue;
                const actual = await send(leg, qty);
                if (cmp(actual, qty) !== 0) throw new Error(`${sym} 对冲成交不一致，已成交 ${actual}/${qty}`);
                if (paired) remaining = sub(remaining, actual);
              }
              if (paired && !isZero(remaining)) throw new Error(`${sym} 对冲仍有残量 ${remaining}`);
              if (shortFill && (action !== 'open' || sym !== KORU_SYMBOL)) throw new Error(`${sym} 部成，未完成目标`);
            }
            if (job.status !== 'running') break;
            await verifyRemote();
            if ((!trimmingResidual || index === batches.length - 1) && !computeAggregateState().exposure.balanced) throw new Error('存在未配平残腿，请核对后修复');
            if (job.schedule) job.schedule.completed = index + 1;
            if (partial) break;
          }
          if (job.status === 'running') {
            job.status = 'completed';
            job.message = partial ? 'KORU 部分成交，已按实际数量配平护盾并停止续批' : `${action} 全部 ${job.orders.length} 笔委托及实仓核清完成`;
          }
        } catch (err) {
          const msg = sanitizeErrorText(err);
          const pending = job.orders.some(o => ['intent', 'working', 'partially_filled', 'uncertain'].includes(o.status));
          const cleanPause = job.parallel && job.stopRequested && !pending && !memoryLedgerBlocked && job.status !== 'attention'
            && computeAggregateState().exposure.balanced && !store.listAccountPositions().some(p => p.reductionPending || p.status === 'attention');
          job.status = cleanPause || (!anyLegFilled && !pending && !memoryLedgerBlocked && msg.includes('挂单零成交')) ? 'stopped' : job.status === 'attention' || anyLegFilled || pending || memoryLedgerBlocked || action !== 'open'
            ? 'attention' : job.stopRequested ? 'stopped' : 'failed';
          job.message = msg;
          if (job.status === 'attention') {
            markInvolvedAttention(msg);
            notify('exdiv-arb-fault', `【Bitget 50× 四腿】任务异常转 attention：${msg}`);
          }
        } finally {
          job.updatedAt = now();
          refreshEpoch++;
          if (job.schedule) job.schedule.nextAt = null;
          try {
            store.upsertJob(job);
          } catch (err) {
            markLedgerBlocked('global', `任务收尾写盘失败：${sanitizeErrorText(err)}`);
          }
          activeTokenUid = null;
          try {
            const ledger = store.getLedgerState();
            ledger.tokenHolderUid = null;
            ledger.updatedAt = now();
            store.saveLedgerState(ledger);
          } catch { /* ignore */ }
          activeJob = null;
          activeJobId = null;
          activeJobUids.clear();
          lockHandle.release();
          await releaseReservedQuotas();
          if (!stopped && !memoryLedgerBlocked) {
            // 只减核查未读取增仓设置。包括一同持锁的对手户在内，收尾重新建立可预览的快照。
            await Promise.all(lockedRecs.map(r => refreshAccountRemote(r, stopController.signal, 'display').catch(() => undefined)));
          }
        }
      };

      activeRunPromise = runTask().finally(() => { activeRunPromise = null; });
      // 分时任务受理后立即返回已落盘的编号。后续跟踪沿用相同请求，不依赖浏览器长连接。
      if (batches.length > 1 && (preview.intervalSec ?? 0) > 0) {
        void activeRunPromise.catch(() => markLedgerBlocked('global', '分时任务收尾失败，请按原号核清'));
        return { job: maskJobForView(job), state: stateView() };
      }
      await activeRunPromise;
      return { job: maskJobForView(store.getJob(jobId) ?? job), state: stateView() };
    });
  }

  async function executeOpen(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob(
      'bg-open',
      'open',
      input,
      context,
      () => hashPayload('params-open', normalizeOpenParams(input, store.getConfig())),
      snap => buildOpenPreview('open', input, {
        storeSnapshot: false,
        fixedCounterAccountId: snap.accountId,

      }),
    );
  }
  async function executeClose(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob(
      'bg-close',
      'close',
      input,
      context,
      () => hashPayload('params-close', normalizeCloseParams(input)),
      () => buildClosePreview(input, { storeSnapshot: false }),
    );
  }
  async function executeRebalance(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob(
      'bg-rebalance',
      'rebalance',
      input,
      context,
      () => hashPayload('params-rebalance', normalizeRepairParams({ ...input, mode: 'reduce_residual' })),
      () => buildRepairPreview(input, { storeSnapshot: false, rebalance: true }),
    );
  }
  async function executeRepair(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob(
      'bg-repair',
      'repair',
      input,
      context,
      () => hashPayload('params-repair', normalizeRepairParams(input)),
      () => buildRepairPreview(input, { storeSnapshot: false }),
    );
  }

  async function stopJob(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob | null; state: BitgetKoruStateView }> {
    return runIdempotent('bg-stop', input, context, async () => {
      if (!activeJobId) {
        if (!input.jobId) stopEpoch++;
        return { job: null, state: stateView() };
      }
      const j = activeJob ?? store.getJob(activeJobId);
      if (input.jobId && input.jobId !== activeJobId) throw new BitgetKoruError(409, 'precondition_failed', '停止目标已变更，请刷新');
      if (j) {
        j.stopRequested = true;
        j.updatedAt = now();
        store.upsertJob(j);
      }
      if (activeJob) stopController.abort();
      if (activeRunPromise) await activeRunPromise.catch(() => undefined);
      if (!stopped) stopController = new AbortController();
      const finalJob = j ? store.getJob(j.id) : null;
      return { job: finalJob ? maskJobForView(finalJob) : null, state: stateView() };
    });
  }

  // 持原 UID 锁时收尾。收尾自身的 L234 也可能发现同任务另一合约的迟到原单。
  async function drainLateOrders(
    deps: OrderRunnerDeps, job: BitgetKoruJob, late: Set<BitgetKoruOrderRecord>,
    resolve: (order: BitgetKoruOrderRecord) => ResolvedAccountCredentials | null | undefined,
  ) {
    for (const order of late) {
      if (memoryLedgerBlocked || order.ownerConflict || order.status !== 'uncertain') continue;
      options.assertWriter?.();
      const account = resolve(order);
      if (account) await reconcileUncertainOrder(deps, job, order, account, new AbortController().signal, null);
    }
  }

  async function recoverOrder(
    job: BitgetKoruJob, order: BitgetKoruOrderRecord, account: ResolvedAccountCredentials,
    signal: AbortSignal, peerQty: string | null,
  ) {
    const deps = runnerDeps();
    // 同一轮收尾可能再次扫描原单。用同一个对象共享最新原号、成交下界和归属标记。
    const index = job.orders.findIndex(o => o.clOrdId === order.clOrdId);
    if (index >= 0) job.orders[index] = order;
    const late = new Set<BitgetKoruOrderRecord>();
    deps.onLateOrder = other => late.add(other);
    const result = await reconcileUncertainOrder(deps, job, order, account, signal, peerQty);
    await drainLateOrders(deps, job, late, other => other.accountId === account.accountId ? account : null);
    return result;
  }

  async function reconcile(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }> {
    return runIdempotent('bg-reconcile', input, context, async (requestId, markDispatched) => {
      if (activeJobId !== null) {
        throw new BitgetKoruError(409, 'job_in_progress', '当前存在运行中任务，禁止并发 reconcile');
      }
      const unresolved = store.listUnresolvedOrders();
      const targetKeyMap = new Map<string, { venue: BitgetKoruVenue; uid: string }>();
      for (const ord of unresolved) {
        const uid = ord.uid ?? ord.accountId;
        targetKeyMap.set(`${ord.venue}:${uid}`, { venue: ord.venue, uid });
      }
      for (const pos of store.listAccountPositions()) {
        if (pos.status === 'attention' || pos.reductionPending) targetKeyMap.set(`${pos.venue}:${pos.uid}`, { venue: pos.venue, uid: pos.uid });
      }
      for (const k of isolatedOkxUids) {
        const sep = k.indexOf(':');
        if (sep > 0) targetKeyMap.set(k, { venue: k.slice(0, sep) as BitgetKoruVenue, uid: k.slice(sep + 1) });
      }

      const lockHandle = await accounts.acquireUidLocks([...targetKeyMap.values()]);
      try {
        markDispatched();
        const t = now();
        const job: BitgetKoruJob = {
          id: `bgj-rec-${randomUUID().slice(0, 8)}`,
          requestId,
          action: 'reconcile',
          status: 'running',
          message: null,
          targetKoruUsd: null,
          targetKoruShares: null,
          counterVenue: store.getConfig().counterVenue,
          l084Exempt: true,
          stopRequested: false,
          orders: [],
          createdAt: t,
          updatedAt: t,
        };
        store.upsertJob(job);
        activeJobId = job.id;
        for (const k of targetKeyMap.keys()) activeJobUids.add(k);
        let stillPending = 0;
        const messages: string[] = [];
        for (const queued of unresolved) {
          // 前一笔核单的 L234 可能刚为本单记入更高成交下界或异主证据。旧快照不能覆盖。
          const ord = store.getOrder(queued.clOrdId);
          if (!ord || (ord.ownerConflict && !queued.ownerConflict)) {
            stillPending++;
            messages.push(`${queued.clOrdId} 原单记录或归属变化，须重新核对`);
            continue;
          }
          const rec = store.getPoolAccount(ord.accountId);
          const resolved = resolvePoolRecord(rec);
          if (!rec || !resolved || rec.uid !== ord.uid || rec.venue !== ord.venue) {
            stillPending += 1;
            messages.push(`无法核单 ${ord.clOrdId}：凭据不可用`);
            continue;
          }
          const origJob = store.getJob(ord.jobId) ?? job;
          const peerQty = knownPeerOwned.get(cacheKey(rec.venue, rec.uid))?.[ord.symbol] ?? '0';
          const readSignal = context?.signal ?? stopController.signal;
          const res = matchesBinding(ord, resolved)
            ? await recoverOrder(origJob, ord, resolved, readSignal, peerQty)
            : await reviewRotatedOrder(runnerDeps(), origJob, ord, resolved, readSignal, () => assertOriginalAccount(resolved));
          messages.push(`${ord.clOrdId}: ${res.message}`);
          if (res.status === 'still_working' || res.status === 'error') {
            stillPending += 1;
          }
        }

        // 无未决单时，仅经 L233 双读 0 挂单 0 条件单且 !ledgerBlocked 才允许清除 attention 与隔离标记
        const signal = context?.signal ?? stopController.signal;
        for (const pos of store.listAccountPositions()) {
          const key = cacheKey(pos.venue, pos.uid);
          if (pos.status !== 'attention' && !pos.reductionPending && !isolatedOkxUids.has(key)) continue;
          const left = store.listUnresolvedOrdersByVenueUid(pos.venue, pos.uid);
          if (left.length > 0) {
            stillPending += 1;
            continue;
          }
          if (memoryLedgerBlocked) {
            stillPending += 1;
            messages.push(`${pos.venue}: 账本仍处于 ledgerBlocked，拒绝解除 attention`);
            continue;
          }
          const rec = store.getPoolAccountByVenueUid(pos.venue, pos.uid);
          const resolved = resolvePoolRecord(rec);
          if (!rec || !resolved) {
            stillPending += 1;
            messages.push(`${pos.venue}: 凭据不可用，无法完成 L233 双读解除 attention`);
            continue;
          }
          try {
            const { p1, p2, confirm } = await runL233DualReadZeroPending(rec, resolved, signal);
            for (const sym of ALL_SYMBOLS) {
              const expected = add(pos.ownedQtyBySymbol[sym], knownPeerOwned.get(key)?.[sym] ?? '0');
              if ([p1, p2].some(ps => cmp(sameSideRemoteQty(ps, rec.venue, sym), expected) !== 0)) {
                throw new Error(`${sym} 远端与账本归属不一致，请人工交接`);
              }
            }
            confirm();
            pos.status = hasAnyOwnedQty(pos) ? 'open' : 'flat';
            delete pos.reductionPending;
            pos.attentionReason = null;
            pos.revision += 1;
            pos.updatedAt = now();
            store.saveAccountPosition(pos);
            isolatedOkxUids.delete(key);
          } catch (err) {
            stillPending += 1;
            messages.push(`${pos.venue}: L233 核验未通过，保留 attention（${sanitizeErrorText(err)}）`);
          }
        }

        job.status = stillPending === 0 ? 'completed' : 'attention';
        job.message = messages.length > 0 ? messages.join('；') : '无未决委托，账本已核对一致';
        job.updatedAt = now();
        store.upsertJob(job);
        return { job: maskJobForView(job), state: stateView() };
      } finally {
        activeJobId = null;
        activeJobUids.clear();
        lockHandle.release();
      }
    });
  }

  /**
   * L233 人工交接：
   * 校验无在途任务并持 UID 锁；强制间隔 >= handoffMinGapMs 连续两次独立读取远端仓位 + 挂单 + 条件/计划单，
   * 两次均确认 0 挂单且 0 条件单后才允许 flat_confirm 或 sync_remote（sync_remote 严校方向一致性）！
   */
  async function handoff(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }> {
    return runIdempotent('bg-handoff', input, context, async (requestId, markDispatched) => {
      if (activeJobId !== null) {
        throw new BitgetKoruError(409, 'job_in_progress', '当前存在运行中任务，禁止并发 handoff');
      }
      if (memoryLedgerBlocked) {
        throw new BitgetKoruError(409, 'ledger_blocked', `账本已锁停（${memoryLedgerBlockedReason ?? '写盘失败'}），禁止交接清态`);
      }
      if (input.mode !== 'sync_remote' && input.mode !== 'flat_confirm' && input.mode !== 'record_conflict') {
        throw new BitgetKoruError(400, 'invalid_config', '请选择交接方式');
      }
      const mode: HandoffMode = input.mode;
      const venue = (input.venue === 'bitget' || input.venue === 'binance' || input.venue === 'okx' ? input.venue : null) as BitgetKoruVenue | null;
      const accountId = typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : null;
      if (mode === 'sync_remote' && (!accountId || input.confirmed !== true)) {
        throw new BitgetKoruError(400, 'invalid_config', '同步仅允许确认指定账户的现有归属');
      }
      if (mode === 'record_conflict' && (!accountId || input.confirmed !== true || !input.conflictReviewId)) {
        throw new BitgetKoruError(400, 'invalid_config', '请选择专户并核对冲突原号后确认登记');
      }
      const targets = accountId
        ? [store.getPoolAccount(accountId)].filter((x): x is BitgetKoruPoolAccountRecord => x !== null)
        : store.listPoolAccounts(venue ?? undefined);

      if (targets.length === 0) {
        throw new BitgetKoruError(404, 'account_not_found', '未找到待交接账户');
      }
      const parsedExternalBySym = emptyQtyBySymbol();
      if (mode === 'sync_remote' && input.externalQtyBySymbol !== undefined) {
        if (!input.externalQtyBySymbol || typeof input.externalQtyBySymbol !== 'object') {
          throw new BitgetKoruError(400, 'invalid_config', 'externalQtyBySymbol 须为对象');
        }
        const rawMap = input.externalQtyBySymbol as Record<string, unknown>;
        for (const sym of ALL_SYMBOLS) {
          const rawExt = rawMap[sym];
          if (rawExt !== undefined && rawExt !== null && rawExt !== '') {
            if (typeof rawExt !== 'string' || !/^\d+(?:\.\d+)?$/.test(rawExt.trim())) {
              throw new BitgetKoruError(400, 'invalid_config', `externalQtyBySymbol.${sym} 须为非负十进制字符串`);
            }
            parsedExternalBySym[sym] = rawExt.trim();
          }
        }
      }

      const t = now();
      const job: BitgetKoruJob = {
        id: `bgj-ho-${randomUUID().slice(0, 8)}`,
        requestId,
        action: 'handoff',
        status: 'running',
        message: null,
        targetKoruUsd: null,
        targetKoruShares: null,
        counterVenue: store.getConfig().counterVenue,
        l084Exempt: true,
        stopRequested: false,
        orders: [],
        createdAt: t,
        updatedAt: t,
      };
      const lockHandle = await accounts.acquireUidLocks(targets.map(r => ({ venue: r.venue, uid: r.uid })));
      try {
        activeJobId = job.id;
        for (const rec of targets) activeJobUids.add(cacheKey(rec.venue, rec.uid));
        const signal = context?.signal ?? stopController.signal;
        if (mode === 'record_conflict') {
          // 只把指定原号交给人工核查。禁止进入下方清态、调仓、释放隔离的路径。
          signal.throwIfAborted();
          options.assertWriter?.();
          const rec = store.getPoolAccount(accountId!);
          const review = rec && rec.uid === targets[0]!.uid && rec.venue === targets[0]!.venue
            ? conflictScope(rec, resolvePoolRecord(rec)) : null;
          if (!review || review.id !== input.conflictReviewId) {
            throw new BitgetKoruError(409, 'precondition_failed', '待接管的专户或冲突原号已变化，请刷新后核对');
          }
          job.status = 'completed';
          job.message = `已登记人工接管，保留未决与隔离，未改变归属。原号 ${review.orders.join('、')}`;
          job.updatedAt = now();
          store.acceptJob(job, {
            requestId, operation: 'bg-handoff', subject: context?.sessionId?.trim() ?? '',
            payloadHash: hashPayload('bg-handoff', input), state: 'accepted', rejectionCode: null,
            responseJson: JSON.stringify({ job }), referenceKind: 'job', referenceId: job.id, acceptedAt: job.updatedAt,
          }, [], review.orders);
          markDispatched();
          return { job: maskJobForView(job), state: stateView() };
        }
        const updates: BitgetKoruAccountPositionRecord[] = [];
        const confirmations: (() => void)[] = [];
        for (const rec of targets) {
          const unresolved = store.listUnresolvedOrdersByVenueUid(rec.venue, rec.uid);
          if (unresolved.length > 0) {
            throw new BitgetKoruError(409, 'unresolved_orders_exist', `${rec.venue} 存在 ${unresolved.length} 笔未决委托，须先 reconcile 核清后再交接`);
          }
          const resolved = resolvePoolRecord(rec);
          if (!resolved) throw new BitgetKoruError(409, 'account_credentials_revoked', `${rec.venue} 凭据不可用，无法执行 L233 双读核验`);

          const { p1, p2, confirm } = await runL233DualReadZeroPending(rec, resolved, signal).catch(err => {
            if (err instanceof BitgetKoruError) throw err;
            // 到此仅做远端只读核验，尚未进入本地交接事务，可明确拒绝原号。
            throw new BitgetKoruError(409, 'precondition_failed', `${rec.venue} 交接核验未能完成，未变更归属，请恢复后重试`);
          });

          confirmations.push(confirm);
          // 核对两次实仓一致
          const posSig = (list: RemotePositionInfo[]): string =>
            list.map(x => `${x.symbol}:${x.side}:${x.signedQty}`).sort().join('|');
          if (posSig(p1) !== posSig(p2)) {
            throw new BitgetKoruError(409, 'positions_changed_during_handoff', 'L233 双读期间远端持仓发生变化，请重试');
          }

          const pos = store.getAccountPosition(rec.venue, rec.uid)
            ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, now());
          if (mode === 'flat_confirm') {
            if (p2.length > 0) {
              throw new BitgetKoruError(409, 'remote_not_flat', `远端仍有未平持仓（${p2.map(x => `${x.symbol}:${x.qty}`).join(', ')}），请平清或改用 sync_remote`);
            }
            pos.ownedQtyBySymbol = emptyQtyBySymbol();
            pos.avgPxBySymbol = { KORUUSDT: null, SKHYNIXUSDT: null, SKHYUSDT: null };
            pos.status = 'flat';
            pos.attentionReason = null;
            pos.closedAt = now();
            const peerNext = emptyQtyBySymbol();
            for (const sym of ALL_SYMBOLS) {
              peerNext[sym] = sameSideRemoteQty(p2, rec.venue, sym);
            }
            pos.knownPeerOwnedBySymbol = { ...peerNext };
          } else {
            // sync_remote：严校远端持仓方向与策略预期一致（反向拒收），支持排除已知外部仓位
            for (const rp of p2) {
              const expSide = expectedSideOf(rec.venue, rp.symbol);
              if (rp.side !== expSide) {
                throw new BitgetKoruError(
                  409,
                  'positions_changed_during_handoff',
                  `远端 ${rec.venue}:${rp.symbol} 持仓方向为 ${rp.side}，与策略预期方向 ${expSide} 相反，拒绝认领`,
                );
              }
            }
            const nextOwned = emptyQtyBySymbol();
            const nextPeer = emptyQtyBySymbol();
            for (const sym of ALL_SYMBOLS) {
              const remoteAbs = sameSideRemoteQty(p2, rec.venue, sym);
              const peerFloor = decMax(parsedExternalBySym[sym], knownPeerOwned.get(cacheKey(rec.venue, rec.uid))?.[sym] ?? '0');
              const remaining = cmp(remoteAbs, peerFloor) > 0 ? sub(remoteAbs, peerFloor) : '0';
              nextOwned[sym] = decMin(pos.ownedQtyBySymbol[sym], remaining);
              nextPeer[sym] = sub(remoteAbs, nextOwned[sym]);
              if (isZero(nextOwned[sym])) pos.avgPxBySymbol[sym] = null;
            }
            pos.knownPeerOwnedBySymbol = { ...nextPeer };
            pos.ownedQtyBySymbol = nextOwned;
            pos.status = hasAnyOwnedQty(pos) ? 'open' : 'flat';
            pos.attentionReason = null;
          }
          pos.revision += 1;
          pos.updatedAt = now();
          delete pos.reductionPending;
          updates.push(pos);
        }

        // 后续账户双读期间仍可能收到前一账户的实仓或换绑。整批写入前再核对一次。
        try { for (const confirm of confirmations) confirm(); }
        catch { throw new BitgetKoruError(409, 'precondition_failed', '交接核验失效，未变更归属，请重新核实'); }
        job.status = 'completed';
        job.message = `L233 双读人工交接完成（mode=${mode}，账户数 ${targets.length}）`;
        job.updatedAt = now();
        store.acceptJob(job, {
          requestId, operation: 'bg-handoff', subject: context?.sessionId?.trim() ?? '',
          payloadHash: hashPayload('bg-handoff', input), state: 'accepted', rejectionCode: null,
          responseJson: JSON.stringify({ job }), referenceKind: 'job', referenceId: job.id, acceptedAt: job.updatedAt,
        }, updates);
        markDispatched();
        for (const pos of updates) {
          const key = cacheKey(pos.venue, pos.uid);
          knownPeerOwned.set(key, pos.knownPeerOwnedBySymbol!);
          isolatedOkxUids.delete(key);
        }
        await Promise.all(targets.map(r => refreshAccountRemote(r, signal, 'display')));
        return { job: maskJobForView(job), state: stateView() };
      } catch (err) {
        job.status = 'failed';
        job.message = sanitizeErrorText(err);
        job.updatedAt = now();
        try { store.upsertJob(job); } catch { /* ignore */ }
        throw err;
      } finally {
        activeJobId = null;
        activeJobUids.clear();
        lockHandle.release();
      }
    });
  }

  // 慢速公告与账单不占用发单路径，跨写操作、换户或停止即丢弃在途结果。
  const observe = singleFlight(async () => {
    const epoch = refreshEpoch;
    const signal = stopController.signal;
    const t = now();
    const cfg = store.getConfig();
    const scope = scopeKey(cfg);
    const valid = () => !signal.aborted && !stopped && !mutationPending && epoch === refreshEpoch && scopeKey(store.getConfig()) === scope;
    const agg = computeAggregateState();
    const risk = agg.risk;
    if (scope + cfg.makerVenue !== historyScope) { historyScope = scope + cfg.makerVenue; history.length = 0; }
    const a = findLegQuote(marketState, 'bitget', KORU_SYMBOL);
    const b = findLegQuote(marketState, cfg.counterVenue, KORU_SYMBOL);
    const fresh = !isMarketStaleForVenue(cfg.counterVenue, cfg.maxBookAgeMs, t);
    const buy = pairOrderType(cfg, 'bitget') === 'post_only' ? a?.bestBid : a?.bestAsk;
    const sell = pairOrderType(cfg, cfg.counterVenue) === 'post_only' ? b?.bestAsk : b?.bestBid;
    const basis = fresh && buy && sell ? (Number(buy) / Number(sell) - 1) * 10000 : null;
    const ready = (v: BitgetKoruAccountView) => v.configured && !v.error && v.updatedAt && t - v.updatedAt < cfg.maxBookAgeMs && v.mmUsd != null;
    const selected = cfg.counterVenue === 'binance' ? [agg.bnView] : agg.okxViews.filter(v => v.enabled);
    if (t - (history.at(-1)?.t ?? 0) >= 3000) {
      history.push({ t, basis, bg: ready(agg.bgView) ? risk.bitgetEquityUsd - risk.bitgetMmUsd : null,
        ct: selected.length && selected.every(ready) ? Math.min(...selected.map(v => v.equityUsd! - v.mmUsd!)) : null });
      while (history.length > 180) history.shift();
    }
    const snap = parseUtc8TimestampMs(cfg.dividendTerms.snapshotTimeUtc8);
    const bg = getBitgetPoolRecord();
    const cache = bg && remoteCache.get(cacheKey(bg.venue, bg.uid));
    const pos = bg && store.getAccountPosition('bitget', bg.uid);
    const ref = 'snapshot-' + hashPayload('bitget-snapshot', [bg?.uid, snap]);
    const observed = cache?.updatedAt ?? 0;
    const clean = bg && pos && cache && resolvePoolRecord(bg) && isAccountCacheFresh(bg, cfg.maxBookAgeMs, t)
      && pos.status !== 'attention' && !pos.reductionPending && !store.listUnresolvedOrders().length
      && ![...cache.pendingOrders, ...cache.pendingAlgos].some(o => o.symbol === KORU_SYMBOL)
      && !cache.positions.some(p => p.symbol === KORU_SYMBOL && p.side !== 'long' && !isZero(p.qty))
      && cmp(sameSideRemoteQty(cache.positions, 'bitget', KORU_SYMBOL), pos.ownedQtyBySymbol.KORUUSDT) === 0
      && cmp(computeL205SafeReduceCap(bg, pos, KORU_SYMBOL, cache.positions), pos.ownedQtyBySymbol.KORUUSDT) === 0;
    if (bg && snap && t < snap && snap - t <= 30_000) {
      store.setMeta(ref, JSON.stringify({ at: observed, revision: pos?.revision, qty: clean ? Number(pos.ownedQtyBySymbol.KORUUSDT) : null }));
    }
    const frozen = store.getMeta(ref + '-verified');
    let qty: number | null = frozen ? JSON.parse(frozen).qty : null;
    const postRead = snap && observed >= snap && observed <= t && !cache?.error;
    if (bg && snap && !frozen && postRead && t < snap + 86_400_000) {
      const sample = JSON.parse(store.getMeta(ref) ?? 'null') as { at: number; qty: number | null; revision: number } | null;
      qty = clean && sample && sample.at < snap && snap - sample.at <= 30_000 && sample.revision === pos.revision ? sample.qty : null;
      store.setMeta(ref + '-verified', JSON.stringify({ qty }));
    }
    const billKey = 'statement-' + scope;
    if (scope !== billScope) {
      billScope = scope;
      latestStatement = JSON.parse(store.getMeta(billKey) ?? 'null') as Statement | null;
      lastBills = -Infinity;
    }
    if (t - lastNotices >= 300_000) {
      lastNotices = t;
      const next = await marketReader.announcements(signal);
      if (!valid()) { lastNotices = -Infinity; return; }
      notices = next;
    }
    if (!snap) return;
    if (bg && t >= snap - 86_400_000 && t < snap + 86_400_000) {
      const involved = store.listPoolAccounts().filter(r => {
        const holding = store.getAccountPosition(r.venue, r.uid);
        return r.venue === 'bitget' || (holding && (hasAnyOwnedQty(holding) || holding.openedAt != null));
      });
      // 凭据可在两次流水轮询之间失效。缺户时撤销旧账单，保留独立行情、快照和风险告警。
      const billsReady = () => involved.every(r => !r.enabled || !!resolvePoolRecord(r));
      const due = t - lastBills >= 60_000 || (t >= snap && lastBills < snap) || (!frozen && postRead);
      const reads = due && billsReady() ? await Promise.allSettled(involved.map(async rec => {
        const account = resolvePoolRecord(rec);
        const client = clientOf(rec.venue);
        if (!rec.enabled || !account || !client.readCash) throw new Error('流水账户未就绪');
        const rows = await withPhaseSignal(settleTimeoutMs, s => client.readCash!(account.credentials, snap - 86_400_000, t, s,
          rec.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard'), [signal]);
        return rows.map(r => ({ ...r, account: maskUid(rec.venue, rec.uid) ?? '***' }));
      })) : null;
      if (!valid()) return;
      accounts.checkIdentity();
      if (!billsReady()) {
        if (latestStatement) store.setMeta(billKey, 'null');
        latestStatement = null;
        lastBills = -Infinity;
      } else if (reads) {
        latestStatement = statement(snap, t, qty, cfg.dividendTerms.perShareUsd ?? null, reads);
        store.setMeta(billKey, JSON.stringify(latestStatement));
        lastBills = t;
      }
    }
    if (valid()) dispatchAlerts(store, options, cfg, marketState, risk, [...notices, ...tradingEvents(marketState, now(), cfg)], latestStatement, now());
  });

  // 接管前一进程已明确授权的并行任务。每个原号只自动核查一轮，绝不续发或自动解除待核。
  const startupPairs = startupUnresolved.filter(o => store.getJob(o.jobId)?.parallel);
  const drainStartupPairs = async () => {
    options.assertWriter?.();
    const recs = store.listPoolAccounts().filter(r => startupPairs.some(o =>
      o.accountId === r.accountId && o.venue === r.venue && o.uid === r.uid));
    const handle = await accounts.acquireUidLocks(recs.map(r => ({ venue: r.venue, uid: r.uid })));
    try {
      for (const order of [...startupPairs]) {
        if (stopped || memoryLedgerBlocked) return;
        options.assertWriter?.();
        const rec = recs.find(r => r.accountId === order.accountId && r.uid === order.uid && r.venue === order.venue);
        const account = rec && resolvePoolRecord(rec);
        const original = store.getJob(order.jobId);
        const current = store.getOrder(order.clOrdId);
        if (original?.parallel && current && !current.ownerConflict
          && ['intent', 'working', 'partially_filled', 'uncertain'].includes(current.status)) {
          if (!account || account.uid !== current.uid || account.venue !== current.venue || !matchesBinding(current, account)) continue;
          await recoverOrder(original, current, account, stopController.signal, null);
          options.assertWriter?.();
        }
        startupPairs.splice(startupPairs.indexOf(order), 1);
      }
    } finally { handle.release(); }
  };

  async function tickAuto(): Promise<void> {
    const waiting = () => !!checkWaitingAccounts && !!activeJob?.schedule?.nextAt && !activeJob.stopRequested;
    const canMonitor = (allowWaiting: boolean) => !stopped && !mutationPending && !memoryLedgerBlocked
      && ((!activeJobId && !activeRunPromise) || (allowWaiting && waiting()));
    if (!canMonitor(true)) return;
    if (startupPairs.length && !activeJobId && !activeRunPromise) {
      refreshEpoch++;
      activeRunPromise = drainStartupPairs().finally(() => { activeRunPromise = null; });
      await activeRunPromise;
      // 缺原凭据的委托仍留队重试。释放 UID 锁后重新核验权限和空闲状态，再继续本轮监测。
      if (!canMonitor(false)) return;
      options.assertWriter?.();
    }
    // 定期轻量刷新公开行情与活跃账户快照（不在自动循环里未经确认盲目下单）
    const cfg = store.getConfig();
    const age = marketState.refreshedAt !== null ? now() - marketState.refreshedAt : Infinity;
    if (age >= Math.max(4_000, cfg.maxBookAgeMs / 2)) {
      await doRefresh().catch(() => undefined);
    }
    if (canMonitor(true)) await observe();
  }

  async function tradeRequest(
    op: string,
    requestId: string,
    subject?: string,
  ): Promise<BitgetKoruTradeRequestRecord | null> {
    if (typeof subject !== 'string' || !subject.trim()) return null;
    const receipt = store.getTradeRequest(requestId, op || undefined, subject.trim());
    if (receipt?.state === 'accepted' && receipt.referenceKind === 'job' && receipt.responseJson) {
      const result = JSON.parse(receipt.responseJson);
      if ((result?.job?.status === 'running' || (result?.job && !result.state))) {
        const job = store.getJob(receipt.referenceId);
        if (job) return { ...receipt, responseJson: JSON.stringify({ job: maskJobForView(job), state: stateView() }) };
      }
    }
    return receipt;
  }

  function overview() {
    const positions = store.listAccountPositions();
    const attention = new Set(isolatedOkxUids);
    for (const p of positions) {
      if (p.status === 'attention' || (p.reductionPending && !activeJob)) attention.add(cacheKey(p.venue, p.uid));
    }
    return {
      // 包括持锁复核、受理前等待、执行以及人工核单中的任务。历史 attention 以仍未解除的账户状态为准。
      busy: Boolean(mutationPending || activeJobId || activeRunPromise || store.hasRunningJob()),
      pendingOrders: store.listUnresolvedOrders().length,
      attention: attention.size + (options.legacyOkxBlocker ? 1 : 0),
      ownedAccounts: positions.filter(hasAnyOwnedQty).length,
      blocked: memoryLedgerBlocked,
    };
  }

  function l205Claims(): BitgetKoruL205Claim[] {
    const claims: BitgetKoruL205Claim[] = [];
    const recs = store.listPoolAccounts();
    const unresolved = store.listUnresolvedOrders();
    const activeOrderKeys = new Set(unresolved.map(o => `${o.venue}:${o.uid ?? o.accountId}`));
    const seen = new Set<string>();

    for (const rec of recs) {
      const key = `${rec.venue}:${rec.uid}`;
      seen.add(key);
      const pos = store.getAccountPosition(rec.venue, rec.uid);
      const qtyBySymbol = pos ? { ...pos.ownedQtyBySymbol } : emptyQtyBySymbol();
      const owning = pos ? hasAnyOwnedQty(pos) : false;
      const inFlight = activeJobUids.has(key) || activeOrderKeys.has(key);
      const attention = pos?.status === 'attention' || !!pos?.reductionPending || isolatedOkxUids.has(key) || memoryLedgerBlocked;
      const symbols = ALL_SYMBOLS.filter(s => !isZero(qtyBySymbol[s]) || inFlight || attention);
      claims.push({
        venue: rec.venue,
        uid: rec.uid,
        environment: 'mainnet',
        accountSource: rec.kind,
        symbols: [...symbols],
        inFlight,
        attention,
        owning,
        qtyBySymbol,
      });
    }

    // 即使账户已从池中移除或 L207 吊销，只要仍有归属持仓或未决单仍保留 L205 声明！
    for (const pos of store.listAccountPositions()) {
      const key = `${pos.venue}:${pos.uid}`;
      if (seen.has(key)) continue;
      const owning = hasAnyOwnedQty(pos);
      const attention = pos.status === 'attention' || !!pos.reductionPending;
      const inFlight = activeJobUids.has(key) || activeOrderKeys.has(key);
      if (!owning && !attention && !inFlight) continue;
      claims.push({
        venue: pos.venue,
        uid: pos.uid,
        environment: 'mainnet',
        accountSource: pos.accountSource,
        symbols: [...ALL_SYMBOLS.filter(s => !isZero(pos.ownedQtyBySymbol[s]) || attention || inFlight)],
        inFlight,
        attention,
        owning,
        qtyBySymbol: { ...pos.ownedQtyBySymbol },
      });
    }
    return claims;
  }

  function usesOilBinance(): boolean {
    const rec = store.listPoolAccounts('binance').find(r => r.kind === 'oil');
    if (!rec) return false;
    const pos = store.getAccountPosition('binance', rec.uid);
    return rec.enabled || Boolean(pos && (hasAnyOwnedQty(pos) || pos.status === 'attention')) || store.listUnresolvedOrdersByVenueUid('binance', rec.uid).length > 0;
  }

  function usesOilOkx(): boolean {
    const recs = store.listPoolAccounts('okx').filter(r => r.kind === 'oil');
    return recs.some(rec => {
      const pos = store.getAccountPosition('okx', rec.uid);
      return rec.enabled || Boolean(pos && (hasAnyOwnedQty(pos) || pos.status === 'attention')) || store.listUnresolvedOrdersByVenueUid('okx', rec.uid).length > 0;
    });
  }

  function beginStop(): void {
    stopped = true;
    stopController.abort();
  }

  async function settled(): Promise<void> {
    await Promise.allSettled([...inFlightRequests.values()].map(r => r.promise));
    if (activeRunPromise) await Promise.allSettled([activeRunPromise]);
  }

  function close(): void {
    beginStop();
    if (ownsStore) {
      store.close();
    }
  }

  return {
    stateView,
    performanceOrders: () => store.performanceOrders(),
    overview,
    refreshMarket,
    tickAuto,
    saveConfig,
    configureBitgetAccount,
    configureBinanceAccount,
    addOkxAccount,
    rotateOkxAccountCredentials,
    updateOkxAccount,
    removeOkxAccount,
    previewPlan,
    previewOpen,
    previewClose,
    previewRebalance,
    previewRepair,
    executeOpen,
    executeClose,
    executeRebalance,
    executeRepair,
    stopJob,
    reconcile,
    handoff,
    tradeRequest,
    l205Claims,
    usesOilBinance,
    usesOilOkx,
    beginStop,
    settled,
    close,
  };
}
