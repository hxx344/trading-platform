// Bitget 50× 跨所四腿 + 海力士保证金护盾 核心执行引擎（docs/exdiv-arb.md 2026-12-24 节）。
// 严格落实：
// - 方向双层硬护卫（严禁 Bitget 开空 KORU / 对手所开多 KORU）；
// - 派息队列与条款强门禁（条款变更自动递增 termsRevision 并清零 confirmed；L084 只减豁免）；
// - 除息瞬时 -5% 滞后防爆仓护栏（计入外部仓位与分档 IM/MM）；
// - 甜点档硬帽 + 海力士 50/50 拆分 + 1:1 股数匹配；
// - L205 共用账户保护（external = remote - owned，只减绝不误平外部仓）；
// - L039/L093/L207/L212/L233/L234 完整状态机与优雅停机；
// - 全部 14 项写操作幂等 requestId 回执。
import { createHash, randomUUID } from 'node:crypto';
import { add, cmp, floorToStep, isZero, min as decMin, sub } from '../../decimal.ts';
import { singleFlight } from '../../legs/single-flight.ts';
import { sanitizeErrorText } from '../types.ts';
import { createBitgetKoruAccounts, maskUid, type ResolvedAccountCredentials } from './accounts.ts';
import {
  createBinanceClient,
  createBitgetClient,
  createOkxClient,
  type RemoteBalanceInfo,
  type RemotePendingOrderInfo,
  type RemotePositionInfo,
  type VenuePrivateClient,
} from './clients.ts';
import { createBitgetKoruMarket } from './market.ts';
import {
  L039_DEFAULT_MISS_WINDOW_MS,
  L234_DEFAULT_WINDOW_MS,
  computeSharedMainUidGroups,
  ensureAccountPosition,
  executeSingleOrder,
  maskJobForView,
  orderReduceBeforeAdd,
  reconcileUncertainOrder,
  selectNextOkxPoolCandidate,
  sleepAbortable,
  withPhaseSignal,
  type OrderRunnerDeps,
} from './order-runner.ts';
import {
  assertAllowedDirection,
  commonCoarserStep,
  computeCapitalPlan,
  computeDividendTermsHash,
  computeExposureView,
  computeExternalSignedQty,
  computeRiskView,
  decAbs,
  detectFundingTrap,
  divFloorToStep,
  evaluateDividendTermsGate,
  findLegQuote,
  getActiveHynixSymbols,
  getTiersFor,
  numberToDecimal,
  planAlignedFourLegShares,
  planRepairOrders,
  referencePriceOfLeg,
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
  type BitgetKoruAccountSource,
  type BitgetKoruAccountView,
  type BitgetKoruConfig,
  type BitgetKoruEngine,
  type BitgetKoruEngineOptions,
  type BitgetKoruJob,
  type BitgetKoruL205Claim,
  type BitgetKoruMarketView,
  type BitgetKoruOpName,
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
} from './types.ts';

const DEFAULT_SETTLE_TIMEOUT_MS = 10_000;
const DEFAULT_HANDOFF_MIN_GAP_MS = 3_000;
const MARKET_CACHE_MAX_AGE_MS = 15_000;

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

  const bitgetClient = createBitgetClient({ fetchImpl: options.fetch, now, timeoutMs: settleTimeoutMs });
  const binanceClient = createBinanceClient({ fetchImpl: options.fetch, now, timeoutMs: settleTimeoutMs });
  const okxClient = createOkxClient({ fetchImpl: options.fetch, now, timeoutMs: settleTimeoutMs });
  const clientOf = (venue: BitgetKoruVenue): VenuePrivateClient =>
    venue === 'bitget' ? bitgetClient : venue === 'binance' ? binanceClient : okxClient;

  // 内存运行态
  let memoryLedgerBlocked = store.getLedgerState().ledgerBlocked;
  let memoryLedgerBlockedReason = store.getLedgerState().ledgerBlockedReason;
  let stopped = false;
  let stopController = new AbortController();
  let activeJobId: string | null = null;
  let activeRunPromise: Promise<void> | null = null;
  let activeTokenUid: string | null = store.getLedgerState().tokenHolderUid;
  const isolatedOkxUids = new Set<string>();

  const remoteCache = new Map<string, RemoteAccountCache>();
  const cacheKey = (venue: BitgetKoruVenue, uid: string): string => `${venue}:${uid}`;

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
      onLedgerBlocked: markLedgerBlocked,
      settleTimeoutMs,
      l234WindowMs,
      l039MissWindowMs,
      chaseWaitMs: options.chaseWaitMs ?? cfg.chaseWaitMs,
      maxChaseAttempts: options.maxChaseAttempts ?? cfg.maxChaseAttempts,
    };
  };

  // 启动接管：不盲目发单或撤单，仅将未决订单涉及的账户与任务标为 attention，保留 L205 占仓锁
  const startupUnresolved = store.listUnresolvedOrders();
  if (startupUnresolved.length > 0) {
    const touched = new Set<string>();
    const jobIds = new Set<string>();
    for (const ord of startupUnresolved) {
      const uid = ord.uid ?? ord.accountId;
      const key = `${ord.venue}:${uid}`;
      jobIds.add(ord.jobId);
      if (touched.has(key)) continue;
      touched.add(key);
      const pos = store.getAccountPosition(ord.venue, uid)
        ?? defaultAccountPositionRecord(ord.venue, uid, ord.accountId, 'dedicated', now());
      pos.status = 'attention';
      pos.attentionReason = `重启发现未决委托 ${ord.clOrdId}（status=${ord.status}），须人工 reconcile 核清`;
      pos.revision += 1;
      pos.updatedAt = now();
      store.saveAccountPosition(pos);
    }
    for (const jid of jobIds) {
      const j = store.getJob(jid);
      if (j && j.status === 'running') {
        j.status = 'attention';
        j.message = '进程重启后发现未决委托，已冻结等待人工核单（reconcile）';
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

  function resolvePoolRecord(rec: BitgetKoruPoolAccountRecord | null): ResolvedAccountCredentials | null {
    if (!rec) return null;
    if (rec.venue === 'bitget') return accounts.resolveBitget(rec.kind);
    if (rec.venue === 'binance') return accounts.resolveBinance(rec.kind);
    return accounts.resolveOkxByAccountId(rec.accountId, rec.kind);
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
    else if (pos.status === 'attention' || isolatedOkxUids.has(`${rec.venue}:${rec.uid}`)) status = 'attention';
    else if (activeTokenUid === rec.uid && venue === 'okx') status = 'active_token';
    else if (Number.isFinite(maxKoruCap) && totalKoru >= maxKoruCap) status = 'capped';

    return {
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
    capitalPlan: BitgetKoruStateView['capitalPlan'];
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
    const counterViews = cfg.counterVenue === 'binance' ? [bnView] : okxViews.filter(v => v.enabled || hasAnyOwnedView(v));
    function hasAnyOwnedView(v: BitgetKoruAccountView): boolean {
      return ALL_SYMBOLS.some(s => !isZero(v.ownedQtyBySymbol[s] ?? '0'));
    }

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

    const accumulateRecord = (rec: BitgetKoruPoolAccountRecord, isBitget: boolean): void => {
      const pos = store.getAccountPosition(rec.venue, rec.uid)
        ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, t);
      const { externalBySymbol, detected } = computeExternalMapForAccount(rec, pos);
      externalPositionsDetected.push(...detected);
      for (const sym of ALL_SYMBOLS) {
        const totalQty = Number(add(pos.ownedQtyBySymbol[sym], externalBySymbol[sym]));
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
    if (cfg.counterVenue === 'binance') {
      if (bnRec) accumulateRecord(bnRec, false);
    } else {
      for (const r of okxRecs) {
        if (r.enabled || hasAnyOwnedQty(store.getAccountPosition(r.venue, r.uid) ?? defaultAccountPositionRecord(r.venue, r.uid, r.accountId, r.kind, t))) {
          accumulateRecord(r, false);
        }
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
      bitgetEquityUsd: bgEquity,
      counterEquityUsd: ctEquity,
      bitgetTotalNotionalBySymbol: bgTotalNotional,
      bitgetTotalSharesBySymbol: bgTotalShares,
      counterTotalNotionalBySymbol: ctTotalNotional,
      counterTotalSharesBySymbol: ctTotalShares,
      externalPositionsDetected,
      extraGateBlockers,
    });

    const capitalPlan = computeCapitalPlan({
      config: cfg,
      market: marketState,
      okxPoolAccountsCount: Math.max(1, okxRecs.filter(r => r.enabled).length),
      existingBitgetNotionalBySymbol: bgTotalNotional,
      existingCounterNotionalBySymbol: ctTotalNotional,
      existingCounterKoruShares: ctTotalShares[KORU_SYMBOL] ?? 0,
    });

    const attentionAccounts: string[] = [];
    for (const pos of store.listAccountPositions()) {
      if (pos.status === 'attention') {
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

    return { exposure, risk, capitalPlan, okxViews, bgView, bnView, attentionAccounts, blockedUids };
  }

  function stateView(): BitgetKoruStateView {
    accounts.checkIdentity();
    const cfg = store.getConfig();
    const t = now();
    const stale = marketState.refreshedAt === null || t - marketState.refreshedAt > cfg.maxBookAgeMs;
    const fundingTrap = detectFundingTrap(
      marketState.legs,
      cfg.counterVenue,
      cfg.hynixRatio,
      cfg.hynixSplitMode,
      cfg.fundingTrapThresholdBps,
      t,
    );
    const koruDiscount = options.readKoruDiscountPct?.() ?? marketState.koruDiscountRealizedPct;
    marketState = {
      ...marketState,
      stale,
      koruDiscountRealizedPct: koruDiscount,
      fundingTrap,
    };
    const agg = computeAggregateState();
    const activeRaw = activeJobId ? store.getJob(activeJobId) : null;
    const recentRaw = store.listJobs(25);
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
      },
      risk: agg.risk,
      exposure: agg.exposure,
      capitalPlan: agg.capitalPlan,
      activeJob: activeRaw ? maskJobForView(activeRaw) : null,
      recentJobs: recentRaw.map(maskJobForView),
      ledgerBlocked: memoryLedgerBlocked,
      ledgerBlockedReason: memoryLedgerBlockedReason,
      blockedUids: agg.blockedUids,
      attentionAccounts: agg.attentionAccounts,
      tokenHolderUid: activeTokenUid ? (maskUid('okx', activeTokenUid) ?? '***') : null,
    };
  }

  async function refreshAccountRemote(rec: BitgetKoruPoolAccountRecord, signal: AbortSignal): Promise<void> {
    const resolved = resolvePoolRecord(rec);
    if (!resolved) {
      remoteCache.set(cacheKey(rec.venue, rec.uid), {
        balance: null,
        positions: [],
        pendingOrders: [],
        pendingAlgos: [],
        error: accounts.revokedReason() ?? '凭据不可用',
        updatedAt: now(),
      });
      return;
    }
    const client = clientOf(rec.venue);
    const mode: BinanceAccountMode | undefined = rec.venue === 'binance'
      ? (rec.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
      : undefined;
    try {
      const [balance, positions, pending] = await Promise.all([
        withPhaseSignal(settleTimeoutMs, s => client.readBalance(resolved.credentials, s, mode), [signal]),
        withPhaseSignal(settleTimeoutMs, s => client.readPositions(resolved.credentials, resolved.posMode, s, mode), [signal]),
        withPhaseSignal(settleTimeoutMs, s => client.readPendingOrders(resolved.credentials, s, mode), [signal]),
      ]);
      remoteCache.set(cacheKey(rec.venue, rec.uid), {
        balance,
        positions,
        pendingOrders: pending.orders,
        pendingAlgos: pending.algos,
        error: null,
        updatedAt: now(),
      });
    } catch (err) {
      const prev = remoteCache.get(cacheKey(rec.venue, rec.uid));
      remoteCache.set(cacheKey(rec.venue, rec.uid), {
        balance: prev?.balance ?? null,
        positions: prev?.positions ?? [],
        pendingOrders: prev?.pendingOrders ?? [],
        pendingAlgos: prev?.pendingAlgos ?? [],
        error: sanitizeErrorText(err),
        updatedAt: now(),
      });
    }
  }

  const doRefresh = singleFlight(async () => {
    const t = now();
    const signal = stopController.signal;
    const fetched = await marketReader.fetchAll(signal);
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
      koruDiscountRealizedPct: options.readKoruDiscountPct?.() ?? marketState.koruDiscountRealizedPct,
      fundingTrap,
      legs: fetched.legs,
      errors: fetched.errors,
    };

    const recs = store.listPoolAccounts().filter(r => r.enabled);
    await Promise.all(recs.map(r => refreshAccountRemote(r, signal)));

    // 若已配置 Bitget/Binance 凭据，尝试补拉私有杠杆档位
    const bgRec = getBitgetPoolRecord();
    const bgRes = resolvePoolRecord(bgRec);
    const bnRec = getBinancePoolRecord();
    const bnRes = resolvePoolRecord(bnRec);
    const tierUpdates: Promise<void>[] = [];
    for (const sym of ALL_SYMBOLS) {
      if (bgRes) {
        tierUpdates.push(
          bitgetClient.readTiers(bgRes.credentials, sym, signal).then(res => {
            const leg = marketState.legs.find(l => l.venue === 'bitget' && l.symbol === sym);
            if (leg && res.source === 'venue') { leg.tiers = res.tiers; leg.tierSource = 'venue'; }
          }).catch(() => undefined),
        );
      }
      if (bnRes) {
        tierUpdates.push(
          binanceClient.readTiers(bnRes.credentials, sym, signal).then(res => {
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
    const age = marketState.refreshedAt !== null ? now() - marketState.refreshedAt : Infinity;
    if (opts?.force || age >= MARKET_CACHE_MAX_AGE_MS || marketState.legs.length === 0) {
      await doRefresh();
    }
    return stateView();
  }

  /** 幂等执行包装：所有 14 项写操作强制 requestId。 */
  async function runIdempotent<T>(
    op: BitgetKoruOpName,
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    fn: (requestId: string) => Promise<T>,
  ): Promise<T> {
    const requestId = parseRequestId(input, context);
    const subject = context?.sessionId ?? '';
    const digest = hashPayload(op, input);
    const existing = store.getTradeRequest(requestId);
    if (existing) {
      if (existing.operation !== op || existing.payloadHash !== digest) {
        throw new BitgetKoruError(409, 'request_id_conflict', '请求编号 requestId 已被用于其他操作或参数');
      }
      if (existing.responseJson) {
        return JSON.parse(existing.responseJson) as T;
      }
    }
    const result = await fn(requestId);
    const refId = (result as { job?: { id?: string } })?.job?.id ?? requestId;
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
  }

  async function saveConfig(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-config', input, context, async () => {
      const cur = store.getConfig();
      const next: BitgetKoruConfig = {
        ...cur,
        fees: { ...cur.fees },
        caps: { ...cur.caps },
        dividendTerms: { ...cur.dividendTerms },
      };

      if (input.counterVenue === 'binance' || input.counterVenue === 'okx') next.counterVenue = input.counterVenue;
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
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
          next[numField] = val;
        }
      }
      if (input.fees && typeof input.fees === 'object') {
        const f = input.fees as Record<string, unknown>;
        for (const k of ['bitgetMakerBps', 'bitgetTakerBps', 'binanceMakerBps', 'binanceTakerBps', 'okxMakerBps', 'okxTakerBps'] as const) {
          if (typeof f[k] === 'number' && Number.isFinite(f[k]) && (f[k] as number) >= 0) next.fees[k] = f[k] as number;
        }
      }
      if (input.caps && typeof input.caps === 'object') {
        const c = input.caps as Record<string, unknown>;
        for (const k of ['bitgetPerContractUsd', 'binanceHynixPerContractUsd', 'binanceKoruUsd', 'okxHynixPerContractUsd', 'okxKoruMaxShares'] as const) {
          if (typeof c[k] === 'number' && Number.isFinite(c[k]) && (c[k] as number) > 0) next.caps[k] = c[k] as number;
        }
      }

      // 派息队列条款强门禁：任一关键字段变更递增 termsRevision 并自动清零确认
      if (input.dividendTerms && typeof input.dividendTerms === 'object') {
        const dt = input.dividendTerms as Record<string, unknown>;
        const prevHash = computeDividendTermsHash(cur.dividendTerms);
        if (typeof dt.inSettlementQueue === 'boolean') next.dividendTerms.inSettlementQueue = dt.inSettlementQueue;
        if (typeof dt.snapshotTimeUtc8 === 'string') next.dividendTerms.snapshotTimeUtc8 = dt.snapshotTimeUtc8.trim();
        if (dt.basis === 'estimated' || dt.basis === 'announced') next.dividendTerms.basis = dt.basis as DividendBasis;
        if (typeof dt.expectedDividendPct === 'number' && Number.isFinite(dt.expectedDividendPct) && dt.expectedDividendPct >= 0) {
          next.dividendTerms.expectedDividendPct = dt.expectedDividendPct;
        }
        if (typeof dt.reduceOnlyWindowStartUtc8 === 'string') next.dividendTerms.reduceOnlyWindowStartUtc8 = dt.reduceOnlyWindowStartUtc8.trim();
        if (typeof dt.reduceOnlyWindowEndUtc8 === 'string') next.dividendTerms.reduceOnlyWindowEndUtc8 = dt.reduceOnlyWindowEndUtc8.trim();

        const nextHash = computeDividendTermsHash(next.dividendTerms);
        const termsChanged = nextHash !== prevHash;
        if (termsChanged) {
          next.dividendTerms.termsRevision = cur.dividendTerms.termsRevision + 1;
        }

        const explicitConfirm = dt.confirmed === true || input.confirmDividendTerms === true;
        if (termsChanged && !explicitConfirm) {
          // 关键规则：条款变动且未在同请求显式重新确认时，自动清零确认！
          next.dividendTerms.confirmed = false;
          next.dividendTerms.confirmedAt = null;
          next.dividendTerms.confirmedTermsHash = null;
        } else if (explicitConfirm) {
          if (!next.dividendTerms.inSettlementQueue || !next.dividendTerms.snapshotTimeUtc8.trim()) {
            throw new BitgetKoruError(400, 'dividend_terms_incomplete', '确认派息条款须勾选「处于现金股息结算队列」并填写快照时间（UTC+8）');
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

  async function configureBitgetAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-account-bitget', input, context, async () => {
      assertNoActiveJob();
      const source = (input.source === 'native' ? 'native' : 'dedicated') as BitgetKoruAccountSource;
      const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 60) : (source === 'native' ? '复用 native Bitget' : 'Bitget 专用全仓账户');
      const existing = getBitgetPoolRecord();
      const signal = context?.signal ?? stopController.signal;

      if (source === 'native') {
        const loaded = options.nativeBitget?.load?.();
        if (!loaded) throw new BitgetKoruError(400, 'native_account_missing', '平台尚未配置 native Bitget 账户');
        accounts.assertNotReadOnlyAssetKey('bitget', loaded.apiKey);
        const verified = await bitgetClient.verifyCredentials({ apiKey: loaded.apiKey, apiSecret: loaded.apiSecret, passphrase: loaded.passphrase }, signal);
        if (existing) store.deletePoolAccount(existing.accountId);
        const t = now();
        store.upsertPoolAccount({
          accountId: 'bitget-native',
          venue: 'bitget',
          kind: 'native',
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
        await accounts.saveDedicatedSingle('bitget', null);
        return stateView();
      }

      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
      const passphrase = typeof input.passphrase === 'string' ? input.passphrase.trim() : '';
      if (!apiKey || !apiSecret || !passphrase) {
        throw new BitgetKoruError(400, 'invalid_credentials', 'Bitget API Key、Secret、Passphrase 均不能为空');
      }
      accounts.assertNotReadOnlyAssetKey('bitget', apiKey);
      const verified = await bitgetClient.verifyCredentials({ apiKey, apiSecret, passphrase }, signal);
      const t = now();
      if (existing && existing.uid !== verified.uid) {
        const pos = store.getAccountPosition('bitget', existing.uid);
        if ((pos && hasAnyOwnedQty(pos)) || store.listUnresolvedOrdersByVenueUid('bitget', existing.uid).length > 0) {
          throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '原 Bitget 账户仍有持仓或未决单，禁止直接替换为其他 UID');
        }
        store.deletePoolAccount(existing.accountId);
      }
      await accounts.saveDedicatedSingle('bitget', {
        accountId: 'bitget-dedicated',
        venue: 'bitget',
        label,
        uid: verified.uid,
        mainUid: null,
        apiKey,
        apiSecret,
        passphrase,
        accountMode: 'cross',
        posMode: 'one-way',
        credentialVersion: 1,
        savedAt: new Date(t).toISOString(),
        warnings: verified.warnings,
      });
      store.upsertPoolAccount({
        accountId: 'bitget-dedicated',
        venue: 'bitget',
        kind: 'dedicated',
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
      return stateView();
    });
  }

  async function configureBinanceAccount(
    input: Record<string, unknown>,
    context?: BitgetKoruWriteContext,
  ): Promise<BitgetKoruStateView> {
    return runIdempotent('bg-account-binance', input, context, async () => {
      assertNoActiveJob();
      const source = (input.source === 'native' || input.source === 'oil' ? input.source : 'dedicated') as BitgetKoruAccountSource;
      const accountMode: BinanceAccountMode = input.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard';
      const label = typeof input.label === 'string' && input.label.trim()
        ? input.label.trim().slice(0, 60)
        : source === 'oil' ? '复用 oil Binance' : source === 'native' ? '复用 native Binance' : 'Binance 专用账户';
      const existing = getBinancePoolRecord();
      const signal = context?.signal ?? stopController.signal;

      if (source === 'native' || source === 'oil') {
        const loaded = source === 'oil' ? options.oilBinance?.load?.() : options.nativeBinance?.load?.();
        if (!loaded) throw new BitgetKoruError(400, 'platform_account_missing', `平台尚未配置 ${source} Binance 账户`);
        accounts.assertNotReadOnlyAssetKey('binance', loaded.apiKey);
        const effMode = loaded.accountType ?? accountMode;
        const verified = await binanceClient.verifyCredentials({ apiKey: loaded.apiKey, apiSecret: loaded.apiSecret }, signal, effMode);
        if (existing) store.deletePoolAccount(existing.accountId);
        const t = now();
        store.upsertPoolAccount({
          accountId: `binance-${source}`,
          venue: 'binance',
          kind: source,
          uid: verified.uid,
          mainUid: null,
          label,
          enabled: true,
          accountMode: effMode,
          posMode: verified.posMode,
          maxKoruSharesOverride: null,
          maxHynixUsdOverride: null,
          warnings: verified.warnings,
          createdAt: t,
          updatedAt: t,
        });
        await accounts.saveDedicatedSingle('binance', null);
        return stateView();
      }

      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const apiSecret = typeof input.apiSecret === 'string' ? input.apiSecret.trim() : '';
      if (!apiKey || !apiSecret) throw new BitgetKoruError(400, 'invalid_credentials', 'Binance API Key 与 Secret 不能为空');
      accounts.assertNotReadOnlyAssetKey('binance', apiKey);
      const verified = await binanceClient.verifyCredentials({ apiKey, apiSecret }, signal, accountMode);
      const t = now();
      if (existing && existing.uid !== verified.uid) {
        const pos = store.getAccountPosition('binance', existing.uid);
        if ((pos && hasAnyOwnedQty(pos)) || store.listUnresolvedOrdersByVenueUid('binance', existing.uid).length > 0) {
          throw new BitgetKoruError(409, 'account_has_position_or_unresolved', '原 Binance 账户仍有持仓或未决单，禁止直接替换');
        }
        store.deletePoolAccount(existing.accountId);
      }
      await accounts.saveDedicatedSingle('binance', {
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
      });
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
      await accounts.upsertDedicatedOkx({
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
      }, true);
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
      if ((pos && hasAnyOwnedQty(pos)) || store.listUnresolvedOrdersByVenueUid('okx', rec.uid).length > 0) {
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

  function buildOpenOrRebalancePreview(
    action: 'open' | 'rebalance',
    input: unknown,
  ): BitgetKoruPreview {
    validateDirectionOverride(input);
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const cfg = store.getConfig();
    const t = now();
    const blockers: string[] = [];
    const warnings: string[] = [];

    if (memoryLedgerBlocked) blockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);

    const termsGate = evaluateDividendTermsGate(cfg.dividendTerms, t);
    blockers.push(...termsGate.blockers);

    const stale = marketState.refreshedAt === null || t - marketState.refreshedAt > cfg.maxBookAgeMs;
    if (stale) blockers.push('行情已陈旧，请先刷新三所实时盘口');
    if (marketState.fundingTrap.active && marketState.fundingTrap.severity === 'critical' && marketState.fundingTrap.reason) {
      blockers.push(marketState.fundingTrap.reason);
    }

    const bgRec = getBitgetPoolRecord();
    const bgRes = resolvePoolRecord(bgRec);
    if (!bgRec || !bgRes) blockers.push('Bitget 主账户尚未配置或凭据失效');

    const counterVenue: CounterVenue = cfg.counterVenue;
    const ctRec = counterVenue === 'binance'
      ? getBinancePoolRecord()
      : (listOkxPoolRecords().find(r => r.enabled && resolvePoolRecord(r) !== null) ?? null);
    const ctRes = resolvePoolRecord(ctRec);
    if (!ctRec || !ctRes) blockers.push(`对手所 ${counterVenue.toUpperCase()} 账户尚未配置或凭据失效`);

    const targetKoruUsd = typeof raw.targetKoruUsd === 'number' && Number.isFinite(raw.targetKoruUsd) && raw.targetKoruUsd > 0
      ? raw.targetKoruUsd
      : typeof raw.koruNotionalUsd === 'number' && Number.isFinite(raw.koruNotionalUsd) && raw.koruNotionalUsd > 0
        ? raw.koruNotionalUsd
        : computeCapitalPlan({ config: cfg, market: marketState, okxPoolAccountsCount: Math.max(1, listOkxPoolRecords().filter(r => r.enabled).length) }).safeMaxKoruUsd;

    const aligned = planAlignedFourLegShares({
      targetKoruUsd,
      counterVenue,
      hynixRatio: cfg.hynixRatio,
      hynixSplitMode: cfg.hynixSplitMode,
      market: marketState,
    });

    const legs: BitgetKoruPreviewLeg[] = [];
    if (!aligned) {
      blockers.push('缺少必要合约实时盘口，无法计算 1:1 对齐四腿股数');
    } else {
      const makeLeg = (venue: BitgetKoruVenue, rec: BitgetKoruPoolAccountRecord | null, symbol: BitgetKoruSymbol, side: 'buy' | 'sell', shares: string): BitgetKoruPreviewLeg => {
        const q = findLegQuote(marketState, venue, symbol);
        const px = side === 'buy' ? (q?.bestBid ?? q?.mid ?? '0') : (q?.bestAsk ?? q?.mid ?? '0');
        const notionalUsd = Math.round(Number(shares) * Number(px) * 100) / 100;
        const feeBps = venue === 'bitget' ? cfg.fees.bitgetMakerBps : venue === 'binance' ? cfg.fees.binanceMakerBps : cfg.fees.okxMakerBps;
        assertAllowedDirection(venue, symbol, side, false);
        return {
          venue,
          accountId: rec?.accountId ?? `${venue}-unconfigured`,
          uidMasked: rec ? maskUid(venue, rec.uid) : null,
          symbol,
          side,
          reduceOnly: false,
          orderType: 'post_only',
          shares,
          limitPrice: px,
          notionalUsd,
          estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
          role: roleForLeg(venue, symbol, action),
        };
      };
      legs.push(makeLeg('bitget', bgRec, KORU_SYMBOL, 'buy', aligned.koruShares));
      legs.push(makeLeg(counterVenue, ctRec, KORU_SYMBOL, 'sell', aligned.koruShares));
      for (const hl of aligned.hynixLegs) {
        if (isZero(hl.shares)) continue;
        legs.push(makeLeg('bitget', bgRec, hl.symbol, 'sell', hl.shares));
        legs.push(makeLeg(counterVenue, ctRec, hl.symbol, 'buy', hl.shares));
      }
    }

    // 投影开仓后风险（计入外部仓位！）
    const agg = computeAggregateState();
    const bgNotionalProj: Partial<Record<BitgetKoruSymbol, number>> = {};
    const bgSharesProj: Partial<Record<BitgetKoruSymbol, number>> = {};
    const ctNotionalProj: Partial<Record<BitgetKoruSymbol, number>> = {};
    const ctSharesProj: Partial<Record<BitgetKoruSymbol, number>> = {};

    const addExisting = (rec: BitgetKoruPoolAccountRecord | null, isBg: boolean): void => {
      if (!rec) return;
      const pos = store.getAccountPosition(rec.venue, rec.uid) ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, t);
      const { externalBySymbol } = computeExternalMapForAccount(rec, pos);
      for (const sym of ALL_SYMBOLS) {
        const qty = Number(add(pos.ownedQtyBySymbol[sym], externalBySymbol[sym]));
        const px = referencePriceOfLeg(findLegQuote(marketState, rec.venue, sym)) ?? 0;
        if (isBg) {
          bgNotionalProj[sym] = (bgNotionalProj[sym] ?? 0) + qty * px;
          bgSharesProj[sym] = (bgSharesProj[sym] ?? 0) + qty;
        } else {
          ctNotionalProj[sym] = (ctNotionalProj[sym] ?? 0) + qty * px;
          ctSharesProj[sym] = (ctSharesProj[sym] ?? 0) + qty;
        }
      }
    };
    addExisting(bgRec, true);
    if (counterVenue === 'binance') addExisting(ctRec, false);
    else for (const r of listOkxPoolRecords()) if (r.enabled) addExisting(r, false);

    for (const leg of legs) {
      const sh = Number(leg.shares);
      if (leg.venue === 'bitget') {
        bgNotionalProj[leg.symbol] = (bgNotionalProj[leg.symbol] ?? 0) + leg.notionalUsd;
        bgSharesProj[leg.symbol] = (bgSharesProj[leg.symbol] ?? 0) + sh;
      } else {
        ctNotionalProj[leg.symbol] = (ctNotionalProj[leg.symbol] ?? 0) + leg.notionalUsd;
        ctSharesProj[leg.symbol] = (ctSharesProj[leg.symbol] ?? 0) + sh;
      }
    }

    // 甜点档硬帽检查
    for (const sym of ALL_SYMBOLS) {
      if ((bgNotionalProj[sym] ?? 0) > cfg.caps.bitgetPerContractUsd) {
        blockers.push(`Bitget ${sym} 预计总名义 $${Math.round(bgNotionalProj[sym]!)} 超过甜点档硬帽 $${cfg.caps.bitgetPerContractUsd}`);
      }
      if (counterVenue === 'binance') {
        const cap = sym === KORU_SYMBOL ? cfg.caps.binanceKoruUsd : cfg.caps.binanceHynixPerContractUsd;
        if ((ctNotionalProj[sym] ?? 0) > cap) {
          blockers.push(`Binance ${sym} 预计总名义 $${Math.round(ctNotionalProj[sym]!)} 超过甜点档硬帽 $${cap}`);
        }
      } else {
        if (sym === KORU_SYMBOL) {
          const poolCount = Math.max(1, listOkxPoolRecords().filter(r => r.enabled).length);
          const capShares = cfg.caps.okxKoruMaxShares * poolCount;
          if ((ctSharesProj[sym] ?? 0) > capShares) {
            blockers.push(`OKX ${sym} 预计总股数超过池甜点档硬帽 ${capShares} 股`);
          }
        } else {
          const poolCount = Math.max(1, listOkxPoolRecords().filter(r => r.enabled).length);
          const cap = cfg.caps.okxHynixPerContractUsd * poolCount;
          if ((ctNotionalProj[sym] ?? 0) > cap) {
            blockers.push(`OKX ${sym} 预计总名义 $${Math.round(ctNotionalProj[sym]!)} 超过甜点档硬帽 $${cap}`);
          }
        }
      }
    }

    const projectedRisk = computeRiskView({
      config: cfg,
      market: marketState,
      bitgetEquityUsd: agg.risk.bitgetEquityUsd,
      counterEquityUsd: agg.risk.counterEquityUsd,
      bitgetTotalNotionalBySymbol: bgNotionalProj,
      bitgetTotalSharesBySymbol: bgSharesProj,
      counterTotalNotionalBySymbol: ctNotionalProj,
      counterTotalSharesBySymbol: ctSharesProj,
      externalPositionsDetected: agg.risk.externalPositionsDetected,
    });
    if (projectedRisk.lagGuardStatus === 'blocked' && projectedRisk.lagGuardReason) {
      blockers.push(projectedRisk.lagGuardReason);
    } else if (projectedRisk.lagGuardStatus === 'warn' && projectedRisk.lagGuardReason) {
      warnings.push(projectedRisk.lagGuardReason);
    }

    const spreadHit = legs.some(l => (findLegQuote(marketState, l.venue, l.symbol)?.spreadBps ?? 0) > cfg.maxSpreadBps);
    if (spreadHit) blockers.push(`存在腿盘口价差超过阈值 ${cfg.maxSpreadBps} bp`);

    const totalEstimatedFee = Math.round(legs.reduce((s, l) => s + l.estimatedFeeUsd, 0) * 100) / 100;
    const totalKoruUsd = legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL)?.notionalUsd ?? 0;
    const totalKoruShares = legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL)?.shares ?? '0';
    const totalHynixUsd = Math.round(legs.filter(l => l.venue === 'bitget' && l.symbol !== KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0) * 100) / 100;

    const digest = hashPayload(`preview-${action}`, { legs, termsHash: termsGate.expectedHash });
    return {
      ok: blockers.length === 0,
      action,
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
      generatedAt: t,
    };
  }

  /** L084 豁免：reduceOnly 平仓不受派息条款、-5% 护栏、资金费陷阱、硬帽、陈旧开仓盘口阻断。 */
  function buildClosePreview(input: unknown): BitgetKoruPreview {
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const cfg = store.getConfig();
    const t = now();
    const ratio = typeof raw.ratio === 'number' && Number.isFinite(raw.ratio) && raw.ratio > 0 && raw.ratio <= 1 ? raw.ratio : 1;
    const blockers: string[] = [];
    const warnings: string[] = ['L084 只减豁免：不受派息条款、-5% 护栏、资金费陷阱、甜点档硬帽与陈旧开仓盘口阻断'];
    if (memoryLedgerBlocked) blockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);

    const legs: BitgetKoruPreviewLeg[] = [];
    const activeRecs = store.listPoolAccounts().filter(r => r.enabled || store.getAccountPosition(r.venue, r.uid)?.status !== 'flat');
    for (const rec of activeRecs) {
      const pos = store.getAccountPosition(rec.venue, rec.uid);
      if (!pos) continue;
      const cache = remoteCache.get(cacheKey(rec.venue, rec.uid));
      for (const sym of ALL_SYMBOLS) {
        const ownedQty = pos.ownedQtyBySymbol[sym] ?? '0';
        if (isZero(ownedQty)) continue;
        // 严格封顶于 min(moduleOwnedQty, 同侧远端实仓)，绝不误平外部仓位！
        const expectedSide: 'long' | 'short' = rec.venue === 'bitget'
          ? (sym === KORU_SYMBOL ? 'long' : 'short')
          : (sym === KORU_SYMBOL ? 'short' : 'long');
        let capQty = ownedQty;
        if (cache) {
          const sameSideRemote = cache.positions
            .filter(p => p.symbol === sym && p.side === expectedSide)
            .reduce((acc, p) => add(acc, p.qty), '0');
          capQty = decMin(ownedQty, sameSideRemote);
          if (cmp(sameSideRemote, ownedQty) < 0) {
            warnings.push(`${rec.venue}:${sym} 同侧远端实仓(${sameSideRemote}) 小于账本归属(${ownedQty})，已封顶只减`);
          }
        }
        const q = findLegQuote(marketState, rec.venue, sym);
        const step = q?.spec?.quantityStep ?? '0.01';
        const scaledQty = ratio < 1 ? floorToStep(numberToDecimal(Number(capQty) * ratio), step) : floorToStep(capQty, step);
        if (isZero(scaledQty)) continue;
        const side: 'buy' | 'sell' = expectedSide === 'long' ? 'sell' : 'buy';
        assertAllowedDirection(rec.venue, sym, side, true);
        const px = side === 'buy' ? (q?.bestAsk ?? q?.mid ?? '1') : (q?.bestBid ?? q?.mid ?? '1');
        const notionalUsd = Math.round(Number(scaledQty) * Number(px) * 100) / 100;
        const feeBps = rec.venue === 'bitget' ? cfg.fees.bitgetMakerBps : rec.venue === 'binance' ? cfg.fees.binanceMakerBps : cfg.fees.okxMakerBps;
        legs.push({
          venue: rec.venue,
          accountId: rec.accountId,
          uidMasked: maskUid(rec.venue, rec.uid),
          symbol: sym,
          side,
          reduceOnly: true,
          orderType: raw.orderType === 'ioc' ? 'ioc' : 'post_only',
          shares: scaledQty,
          limitPrice: px,
          notionalUsd,
          estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
          role: roleForLeg(rec.venue, sym, 'close'),
        });
      }
    }

    if (legs.length === 0) blockers.push('当前没有可只减平仓的本模块归属持仓');
    const agg = computeAggregateState();
    const koruLeg = legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL) ?? legs.find(l => l.symbol === KORU_SYMBOL);
    return {
      ok: blockers.length === 0,
      action: 'close',
      requestDigest: hashPayload('preview-close', { legs, ratio }),
      legs,
      totalKoruUsd: koruLeg?.notionalUsd ?? 0,
      totalKoruShares: koruLeg?.shares ?? '0',
      totalHynixUsd: Math.round(legs.filter(l => l.symbol !== KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0) * 100) / 100,
      estimatedFeeUsd: Math.round(legs.reduce((s, l) => s + l.estimatedFeeUsd, 0) * 100) / 100,
      projectedRisk: agg.risk,
      warnings,
      blockers,
      l084Exempt: true,
      requiresTermsHash: null,
      generatedAt: t,
    };
  }

  function buildRepairPreview(input: unknown): BitgetKoruPreview {
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const mode: RepairMode = raw.mode === 'hedge_missing' ? 'hedge_missing' : 'reduce_residual';
    const l084Exempt = mode === 'reduce_residual';
    const cfg = store.getConfig();
    const t = now();
    const agg = computeAggregateState();
    const blockers: string[] = [];
    const warnings: string[] = l084Exempt ? ['L084 只减豁免：reduce_residual 减险修复不受派息条款、-5% 护栏与开仓盘口门控阻断'] : [];

    if (memoryLedgerBlocked) blockers.push(`账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);
    if (!l084Exempt) {
      const termsGate = evaluateDividendTermsGate(cfg.dividendTerms, t);
      blockers.push(...termsGate.blockers);
      if (agg.risk.lagGuardStatus === 'blocked' && agg.risk.lagGuardReason) blockers.push(agg.risk.lagGuardReason);
    }

    const plan = planRepairOrders(
      agg.exposure,
      cfg.counterVenue,
      mode,
      (venue, sym) => findLegQuote(marketState, venue, sym)?.spec?.quantityStep ?? '0.01',
    );
    const legs: BitgetKoruPreviewLeg[] = [];
    for (const item of orderReduceBeforeAdd(plan)) {
      const rec = item.venue === 'bitget'
        ? getBitgetPoolRecord()
        : item.venue === 'binance'
          ? getBinancePoolRecord()
          : (listOkxPoolRecords().find(r => r.enabled) ?? listOkxPoolRecords()[0] ?? null);
      if (!rec) {
        blockers.push(`${item.venue} 账户未配置，无法修复 ${item.symbol}`);
        continue;
      }
      let shares = item.shares;
      if (item.reduceOnly) {
        const pos = store.getAccountPosition(rec.venue, rec.uid);
        const owned = pos?.ownedQtyBySymbol[item.symbol] ?? '0';
        shares = decMin(shares, owned);
        if (isZero(shares)) continue;
      }
      const q = findLegQuote(marketState, item.venue, item.symbol);
      const px = item.side === 'buy' ? (q?.bestAsk ?? q?.mid ?? '1') : (q?.bestBid ?? q?.mid ?? '1');
      const notionalUsd = Math.round(Number(shares) * Number(px) * 100) / 100;
      const feeBps = item.venue === 'bitget' ? cfg.fees.bitgetMakerBps : item.venue === 'binance' ? cfg.fees.binanceMakerBps : cfg.fees.okxMakerBps;
      legs.push({
        venue: item.venue,
        accountId: rec.accountId,
        uidMasked: maskUid(rec.venue, rec.uid),
        symbol: item.symbol,
        side: item.side,
        reduceOnly: item.reduceOnly,
        orderType: 'ioc',
        shares,
        limitPrice: px,
        notionalUsd,
        estimatedFeeUsd: Math.round(notionalUsd * (feeBps / 10_000) * 100) / 100,
        role: roleForLeg(item.venue, item.symbol, 'repair'),
      });
    }
    if (legs.length === 0) blockers.push('当前四腿净敞口已平衡，无需残腿修复');
    return {
      ok: blockers.length === 0,
      action: 'repair',
      requestDigest: hashPayload('preview-repair', { mode, legs }),
      legs,
      totalKoruUsd: legs.filter(l => l.symbol === KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0),
      totalKoruShares: legs.find(l => l.symbol === KORU_SYMBOL)?.shares ?? '0',
      totalHynixUsd: legs.filter(l => l.symbol !== KORU_SYMBOL).reduce((s, l) => s + l.notionalUsd, 0),
      estimatedFeeUsd: Math.round(legs.reduce((s, l) => s + l.estimatedFeeUsd, 0) * 100) / 100,
      projectedRisk: agg.risk,
      warnings,
      blockers,
      l084Exempt,
      requiresTermsHash: l084Exempt ? null : computeDividendTermsHash(cfg.dividendTerms),
      generatedAt: t,
    };
  }

  async function previewOpen(input: unknown): Promise<BitgetKoruPreview> {
    return buildOpenOrRebalancePreview('open', input);
  }
  async function previewClose(input: unknown): Promise<BitgetKoruPreview> {
    return buildClosePreview(input);
  }
  async function previewRebalance(input: unknown): Promise<BitgetKoruPreview> {
    return buildOpenOrRebalancePreview('rebalance', input);
  }
  async function previewRepair(input: unknown): Promise<BitgetKoruPreview> {
    return buildRepairPreview(input);
  }

  async function runPreviewLegsJob(
    op: BitgetKoruOpName,
    action: 'open' | 'close' | 'rebalance' | 'repair',
    input: Record<string, unknown>,
    context: BitgetKoruWriteContext | undefined,
    buildPreview: () => BitgetKoruPreview,
  ): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }> {
    return runIdempotent(op, input, context, async requestId => {
      if (stopped) throw new BitgetKoruError(503, 'engine_stopping', '引擎正在停机，拒绝新任务');
      if (activeJobId !== null) throw new BitgetKoruError(409, 'job_in_progress', '已有任务在执行中，请等待完成或先停止');
      if (memoryLedgerBlocked) throw new BitgetKoruError(409, 'ledger_blocked', `账本已锁停：${memoryLedgerBlockedReason ?? '写盘失败'}`);

      const preview = buildPreview();
      if (!preview.ok) {
        const hasDirectionError = preview.blockers.some(b => b.includes('严禁'));
        throw new BitgetKoruError(
          hasDirectionError ? 400 : 409,
          action === 'open' || action === 'rebalance' ? 'gate_blocked' : 'precondition_failed',
          preview.blockers.join('；'),
          { blockers: preview.blockers },
        );
      }

      const cfg = store.getConfig();
      const targetRecs: BitgetKoruPoolAccountRecord[] = [];
      const seenAcc = new Set<string>();
      for (const leg of preview.legs) {
        const rec = store.getPoolAccount(leg.accountId);
        if (rec && !seenAcc.has(rec.accountId)) {
          seenAcc.add(rec.accountId);
          targetRecs.push(rec);
        }
      }

      // L205 跨模块冲突与配额核验（L084 只减豁免）
      if (!preview.l084Exempt) {
        for (const rec of targetRecs) {
          const symbols = preview.legs.filter(l => l.accountId === rec.accountId).map(l => l.symbol);
          if (options.checkL205Conflict) {
            const conflict = await options.checkL205Conflict({ venue: rec.venue, uid: rec.uid, symbols: [...new Set(symbols)] });
            if (conflict.blocked) {
              throw new BitgetKoruError(409, 'l205_conflict', conflict.reason ?? `账户 ${rec.venue} 存在 L205 跨模块冲突`);
            }
          }
          if (options.checkL205Quota) {
            for (const leg of preview.legs.filter(l => l.accountId === rec.accountId)) {
              const quota = await options.checkL205Quota({
                venue: rec.venue,
                uid: rec.uid,
                symbol: leg.symbol,
                notionalUsd: String(leg.notionalUsd),
              });
              if (quota.blocked) {
                throw new BitgetKoruError(409, 'l205_quota_exceeded', quota.reason ?? `账户 ${rec.venue}:${leg.symbol} 超出 L205 配额`);
              }
            }
          }
        }
      }

      // 字典序获取全部参与账户的 UID 锁
      const lockHandle = await accounts.acquireUidLocks(targetRecs.map(r => ({ venue: r.venue, uid: r.uid })));
      const jobHex12 = randomUUID().replace(/-/g, '').slice(0, 12);
      const jobId = `bgj-${jobHex12}`;
      const t = now();
      const job: BitgetKoruJob = {
        id: jobId,
        requestId,
        action,
        status: 'running',
        message: null,
        targetKoruUsd: preview.totalKoruUsd,
        targetKoruShares: preview.totalKoruShares,
        counterVenue: cfg.counterVenue,
        l084Exempt: preview.l084Exempt,
        stopRequested: false,
        orders: [],
        createdAt: t,
        updatedAt: t,
      };
      store.upsertJob(job);
      activeJobId = jobId;

      const execSignal = stopController.signal;
      let seq = 0;

      const runTask = async (): Promise<void> => {
        try {
          const orderedLegs = action === 'rebalance' || action === 'repair'
            ? orderReduceBeforeAdd(preview.legs)
            : preview.legs;

          for (let i = 0; i < orderedLegs.length; i++) {
            const leg = orderedLegs[i]!;
            if (job.stopRequested || execSignal.aborted) {
              job.status = 'stopped';
              job.message = '已响应停止请求，中止后续发单';
              break;
            }
            let rec = store.getPoolAccount(leg.accountId);
            // OKX 多号池单令牌轮转调度（open 场景下按水位最低优先选健康未满帽账号）
            if (leg.venue === 'okx' && action === 'open') {
              const candidates = listOkxPoolRecords().map(r => {
                const p = store.getAccountPosition('okx', r.uid) ?? defaultAccountPositionRecord('okx', r.uid, r.accountId, r.kind, now());
                const { externalBySymbol } = computeExternalMapForAccount(r, p);
                return {
                  record: r,
                  position: p,
                  externalKoruShares: externalBySymbol[KORU_SYMBOL],
                  maxKoruShares: r.maxKoruSharesOverride ?? cfg.caps.okxKoruMaxShares,
                  blocked: isolatedOkxUids.has(`okx:${r.uid}`),
                };
              });
              const chosen = selectNextOkxPoolCandidate(candidates);
              if (chosen) rec = chosen.record;
            }

            const resolved = resolvePoolRecord(rec);
            if (!rec || !resolved) {
              job.status = 'attention';
              job.message = `账户 ${leg.accountId} 凭据不可用或已被 L207 吊销`;
              break;
            }

            if (rec.venue === 'okx') {
              activeTokenUid = rec.uid;
              const ledger = store.getLedgerState();
              ledger.tokenHolderUid = rec.uid;
              ledger.updatedAt = now();
              store.saveLedgerState(ledger);
              const p = ensureAccountPosition(store, resolved, now());
              p.lastTokenAt = now();
              store.saveAccountPosition(p);
            }

            // Post-Only 有界追价（最多 maxChaseAttempts 次）
            let attempt = 0;
            let currentSeq = seq++;
            let settledOk = false;
            const maxAttempts = leg.orderType === 'post_only' ? Math.max(1, options.maxChaseAttempts ?? cfg.maxChaseAttempts) : 1;

            while (attempt < maxAttempts) {
              const res = await executeSingleOrder(runnerDeps(), {
                job,
                jobHex12,
                role: leg.role,
                seq: currentSeq,
                attempt,
                account: resolved,
                symbol: leg.symbol,
                side: leg.side,
                orderType: leg.orderType,
                price: leg.limitPrice,
                qty: leg.shares,
                reduceOnly: leg.reduceOnly,
                signal: execSignal,
                waitMsBeforeCancel: Math.min(options.chaseWaitMs ?? cfg.chaseWaitMs, 200),
                checkLedgerBlocked: () => memoryLedgerBlocked,
              });

              if (res.status === 'settled') {
                settledOk = true;
                break;
              }
              if (res.status === 'rejected' && res.postOnlyRejected && attempt + 1 < maxAttempts) {
                attempt += 1;
                await sleepAbortable(Math.min(50, options.chaseWaitMs ?? cfg.chaseWaitMs), execSignal);
                continue;
              }

              // 故障隔离策略（pause_all vs isolate_faulty）
              if (res.status === 'uncertain' || res.status === 'attention') {
                const pos = ensureAccountPosition(store, resolved, now());
                pos.status = 'attention';
                pos.attentionReason = res.message ?? `委托 ${res.order.clOrdId} 状态为 ${res.status}`;
                pos.revision += 1;
                pos.updatedAt = now();
                store.saveAccountPosition(pos);
                if (rec.venue === 'okx' && cfg.poolFaultPolicy === 'isolate_faulty') {
                  isolatedOkxUids.add(`okx:${rec.uid}`);
                  notify('exdiv-arb-fault', `【Bitget 50× 四腿】OKX 故障隔离（isolate_faulty）：已隔离 ${resolved.uidMasked}，原因：${pos.attentionReason}`);
                  settledOk = true; // isolate faulty account and continue remaining legs
                  break;
                }
                job.status = 'attention';
                job.message = pos.attentionReason;
                notify('exdiv-arb-fault', `【Bitget 50× 四腿】任务转 attention（pause_all）：${pos.attentionReason}`);
                break;
              }

              job.status = 'failed';
              job.message = res.message ?? `下单失败（${res.status}）`;
              break;
            }

            if (!settledOk) {
              if (job.status === 'running') {
                job.status = 'failed';
                job.message = `${leg.venue}:${leg.symbol} 超过追价上限未成交`;
              }
              break;
            }
          }

          if (job.status === 'running') {
            job.status = 'completed';
            job.message = `${action} 全部 ${job.orders.length} 笔委托核清完成`;
          }
        } catch (err) {
          job.status = memoryLedgerBlocked ? 'attention' : 'failed';
          job.message = sanitizeErrorText(err);
        } finally {
          job.updatedAt = now();
          try { store.upsertJob(job); } catch { /* if ledger blocked, memory state already latched */ }
          activeTokenUid = null;
          try {
            const ledger = store.getLedgerState();
            ledger.tokenHolderUid = null;
            ledger.updatedAt = now();
            store.saveLedgerState(ledger);
          } catch { /* ignore */ }
          activeJobId = null;
          lockHandle.release();
          if (!stopped && !memoryLedgerBlocked) {
            await Promise.all(targetRecs.map(r => refreshAccountRemote(r, stopController.signal).catch(() => undefined)));
          }
        }
      };

      activeRunPromise = runTask();
      await activeRunPromise;
      activeRunPromise = null;
      return { job: maskJobForView(store.getJob(jobId) ?? job), state: stateView() };
    });
  }

  async function executeOpen(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob('bg-open', 'open', input, context, () => buildOpenOrRebalancePreview('open', input));
  }
  async function executeClose(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob('bg-close', 'close', input, context, () => buildClosePreview(input));
  }
  async function executeRebalance(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob('bg-rebalance', 'rebalance', input, context, () => buildOpenOrRebalancePreview('rebalance', input));
  }
  async function executeRepair(input: Record<string, unknown>, context?: BitgetKoruWriteContext) {
    return runPreviewLegsJob('bg-repair', 'repair', input, context, () => buildRepairPreview(input));
  }

  async function stopJob(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob | null; state: BitgetKoruStateView }> {
    return runIdempotent('bg-stop', input, context, async () => {
      if (!activeJobId) {
        return { job: null, state: stateView() };
      }
      const j = store.getJob(activeJobId);
      if (j) {
        j.stopRequested = true;
        j.updatedAt = now();
        store.upsertJob(j);
      }
      stopController.abort();
      if (activeRunPromise) await activeRunPromise.catch(() => undefined);
      stopController = new AbortController();
      const finalJob = j ? store.getJob(j.id) : null;
      return { job: finalJob ? maskJobForView(finalJob) : null, state: stateView() };
    });
  }

  async function reconcile(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }> {
    return runIdempotent('bg-reconcile', input, context, async requestId => {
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

      const unresolved = store.listUnresolvedOrders();
      let stillPending = 0;
      const messages: string[] = [];
      for (const ord of unresolved) {
        const rec = store.getPoolAccount(ord.accountId);
        const resolved = resolvePoolRecord(rec);
        if (!rec || !resolved) {
          stillPending += 1;
          messages.push(`无法核单 ${ord.clOrdId}：凭据不可用`);
          continue;
        }
        const origJob = store.getJob(ord.jobId) ?? job;
        const res = await reconcileUncertainOrder(runnerDeps(), origJob, ord, resolved, context?.signal ?? stopController.signal);
        messages.push(`${ord.clOrdId}: ${res.message}`);
        if (res.status === 'still_working' || res.status === 'error') {
          stillPending += 1;
        }
      }

      // 若对应账户已无未决单，清除 attention 标记（由外部决定是否需 handoff）
      for (const pos of store.listAccountPositions()) {
        if (pos.status === 'attention') {
          const left = store.listUnresolvedOrdersByVenueUid(pos.venue, pos.uid);
          if (left.length === 0) {
            pos.status = hasAnyOwnedQty(pos) ? 'open' : 'flat';
            pos.attentionReason = null;
            pos.revision += 1;
            pos.updatedAt = now();
            store.saveAccountPosition(pos);
          }
        }
      }

      job.status = stillPending === 0 ? 'completed' : 'attention';
      job.message = messages.length > 0 ? messages.join('；') : '无未决委托，账本已核对一致';
      job.updatedAt = now();
      store.upsertJob(job);
      return { job: maskJobForView(job), state: stateView() };
    });
  }

  /**
   * L233 人工交接：
   * 强制间隔 >= handoffMinGapMs（默认 3000ms）连续两次独立读取远端仓位 + 挂单 + 条件/计划单，
   * 两次均确认 0 挂单且 0 条件单后才允许 flat_confirm 或 sync_remote！
   */
  async function handoff(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }> {
    return runIdempotent('bg-handoff', input, context, async requestId => {
      const mode: HandoffMode = input.mode === 'sync_remote' ? 'sync_remote' : 'flat_confirm';
      const venue = (input.venue === 'bitget' || input.venue === 'binance' || input.venue === 'okx' ? input.venue : null) as BitgetKoruVenue | null;
      const accountId = typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : null;
      const targets = accountId
        ? [store.getPoolAccount(accountId)].filter((x): x is BitgetKoruPoolAccountRecord => x !== null)
        : store.listPoolAccounts(venue ?? undefined);

      if (targets.length === 0) {
        throw new BitgetKoruError(404, 'account_not_found', '未找到待交接账户');
      }

      const signal = context?.signal ?? stopController.signal;
      for (const rec of targets) {
        const unresolved = store.listUnresolvedOrdersByVenueUid(rec.venue, rec.uid);
        if (unresolved.length > 0) {
          throw new BitgetKoruError(409, 'unresolved_orders_exist', `${rec.venue} 存在 ${unresolved.length} 笔未决委托，须先 reconcile 核清后再交接`);
        }
        const resolved = resolvePoolRecord(rec);
        if (!resolved) throw new BitgetKoruError(409, 'account_credentials_revoked', `${rec.venue} 凭据不可用，无法执行 L233 双读核验`);
        const client = clientOf(rec.venue);
        const bm: BinanceAccountMode | undefined = rec.venue === 'binance'
          ? (rec.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
          : undefined;

        // 第一次独立读取（使用单调时钟 performance.now() 度量 L233 真实间隔，防 NTP 跳变或冻结时钟误拒）
        const r1Mono = performance.now();
        const [p1, ord1] = await Promise.all([
          withPhaseSignal(settleTimeoutMs, s => client.readPositions(resolved.credentials, resolved.posMode, s, bm), [signal]),
          withPhaseSignal(settleTimeoutMs, s => client.readPendingOrders(resolved.credentials, s, bm), [signal]),
        ]);
        if (ord1.orders.length > 0 || ord1.algos.length > 0) {
          throw new BitgetKoruError(409, 'pending_orders_detected', `L233 首读发现 ${ord1.orders.length} 笔挂单 / ${ord1.algos.length} 笔条件单，拒绝交接`);
        }

        // 强制间隔 >= handoffMinGapMs（默认 3000ms）
        const waitMs = Math.max(0, handoffMinGapMs - (performance.now() - r1Mono));
        if (waitMs > 0) await sleepAbortable(waitMs, signal);
        if (performance.now() - r1Mono < handoffMinGapMs - 1) {
          throw new BitgetKoruError(409, 'handoff_gap_not_met', `L233 双读间隔不足 ${handoffMinGapMs}ms，拒绝交接`);
        }

        // 第二次独立读取
        const [p2, ord2] = await Promise.all([
          withPhaseSignal(settleTimeoutMs, s => client.readPositions(resolved.credentials, resolved.posMode, s, bm), [signal]),
          withPhaseSignal(settleTimeoutMs, s => client.readPendingOrders(resolved.credentials, s, bm), [signal]),
        ]);
        if (ord2.orders.length > 0 || ord2.algos.length > 0) {
          throw new BitgetKoruError(409, 'pending_orders_detected', `L233 复读发现 ${ord2.orders.length} 笔挂单 / ${ord2.algos.length} 笔条件单，拒绝交接`);
        }

        // 核对两次实仓一致
        const posSig = (list: RemotePositionInfo[]): string =>
          list.map(x => `${x.symbol}:${x.signedQty}`).sort().join('|');
        if (posSig(p1) !== posSig(p2)) {
          throw new BitgetKoruError(409, 'positions_changed_during_handoff', 'L233 双读期间远端持仓发生变化，请重试');
        }

        const pos = store.getAccountPosition(rec.venue, rec.uid)
          ?? defaultAccountPositionRecord(rec.venue, rec.uid, rec.accountId, rec.kind, now());
        if (mode === 'flat_confirm') {
          if (p2.length > 0 && input.allowExternalResidual !== true) {
            throw new BitgetKoruError(409, 'remote_not_flat', `远端仍有未平持仓（${p2.map(x => `${x.symbol}:${x.qty}`).join(', ')}），请平清或改用 sync_remote`);
          }
          pos.ownedQtyBySymbol = emptyQtyBySymbol();
          pos.avgPxBySymbol = { KORUUSDT: null, SKHYNIXUSDT: null, SKHYUSDT: null };
          pos.status = 'flat';
          pos.attentionReason = null;
          pos.closedAt = now();
        } else {
          // sync_remote：同步远端实仓归属（支持 caller 指定排除外部仓位数量，绝不误认领外部仓）
          const keepExternal = (input.externalQtyBySymbol && typeof input.externalQtyBySymbol === 'object'
            ? input.externalQtyBySymbol
            : {}) as Record<string, string>;
          const nextOwned = emptyQtyBySymbol();
          for (const sym of ALL_SYMBOLS) {
            const remoteAbs = p2.filter(x => x.symbol === sym).reduce((acc, x) => add(acc, x.qty), '0');
            const extAbs = typeof keepExternal[sym] === 'string' && keepExternal[sym] ? keepExternal[sym]! : '0';
            nextOwned[sym] = cmp(remoteAbs, extAbs) > 0 ? sub(remoteAbs, extAbs) : '0';
          }
          pos.ownedQtyBySymbol = nextOwned;
          pos.status = hasAnyOwnedQty(pos) ? 'open' : 'flat';
          pos.attentionReason = null;
        }
        pos.revision += 1;
        pos.updatedAt = now();
        store.saveAccountPosition(pos);
        isolatedOkxUids.delete(`${rec.venue}:${rec.uid}`);
      }

      const t = now();
      const job: BitgetKoruJob = {
        id: `bgj-ho-${randomUUID().slice(0, 8)}`,
        requestId,
        action: 'handoff',
        status: 'completed',
        message: `L233 双读人工交接完成（mode=${mode}，账户数 ${targets.length}）`,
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
      return { job: maskJobForView(job), state: stateView() };
    });
  }

  async function tickAuto(): Promise<void> {
    if (stopped || activeJobId !== null || memoryLedgerBlocked) return;
    // 定期轻量刷新公开行情与活跃账户快照（不在自动循环里未经确认盲目下单）
    const cfg = store.getConfig();
    const age = marketState.refreshedAt !== null ? now() - marketState.refreshedAt : Infinity;
    if (age >= Math.max(4_000, cfg.maxBookAgeMs / 2)) {
      await doRefresh().catch(() => undefined);
    }
  }

  async function tradeRequest(
    op: string,
    requestId: string,
    subject?: string,
  ): Promise<BitgetKoruTradeRequestRecord | null> {
    return store.getTradeRequest(requestId, op || undefined, subject);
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
      const inFlight = activeJobId !== null || activeOrderKeys.has(key);
      const attention = pos?.status === 'attention' || isolatedOkxUids.has(key) || memoryLedgerBlocked;
      const symbols = ALL_SYMBOLS.filter(s => !isZero(qtyBySymbol[s]) || inFlight || attention);
      claims.push({
        venue: rec.venue,
        uid: rec.uid,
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
      const attention = pos.status === 'attention';
      const inFlight = activeOrderKeys.has(key);
      if (!owning && !attention && !inFlight) continue;
      claims.push({
        venue: pos.venue,
        uid: pos.uid,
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
    if (activeRunPromise) {
      await activeRunPromise.catch(() => undefined);
    }
  }

  function close(): void {
    beginStop();
    if (ownsStore) {
      store.close();
    }
  }

  return {
    stateView,
    refreshMarket,
    tickAuto,
    saveConfig,
    configureBitgetAccount,
    configureBinanceAccount,
    addOkxAccount,
    rotateOkxAccountCredentials,
    updateOkxAccount,
    removeOkxAccount,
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
