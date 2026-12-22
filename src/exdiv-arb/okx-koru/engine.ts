// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利主引擎（R3 · 二期多账户 40× 甜点档凭据池 + 全局单令牌轮转调度）。
// 100% 保留一期全部 R3 核清不变量（B-P0-1/2/3、B-P1-1..5、RB2-P0-1/2、RF2-P1-1）与单账户回归兼容，
// 并按真实 OKX UID 物理隔离持仓/挂单/L234 屏障/持仓模式/余额/未对冲尾差，全池共享唯一执行令牌串行轮转。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ContractError, isObject } from '../../contracts.ts';
import { add, cmp, decimal, fromUnits, isZero, min as decMin, mul, sub, units } from '../../decimal.ts';
import { maskOkx, OKX_USER_ID } from '../../live/okx-account.ts';
import { validTradeRequestId, type TradeRequestRejectionCode } from '../../trade-request.ts';
import { computeNyCutoffUtcMs } from '../calendar.ts';
import { sanitizeErrorText } from '../types.ts';
import {
  createOkxKoruAccounts,
  type OkxKoruAccounts,
  type ResolvedOkxAccount,
} from './okx-accounts.ts';
import {
  createOkxKoruClient,
  OkxKoruClientError,
  type OkxKoruClient,
  type OkxRemoteOrderDetail,
  type OkxRemotePosition,
} from './okx-client.ts';
import { createOkxKoruMarket, type OkxKoruMarket } from './okx-market.ts';
import {
  createOrderRunner,
  extractRemoteLegQuantities,
  maskJobForView,
  maskPositionForView,
  withPhaseSignal,
} from './order-runner.ts';
import {
  buildRebalanceAllocationRow,
  compareCloseRemainingDesc,
  compareOpenWaterLevel,
  computeAccountOpenHeadroomEwy,
  computeBoundedSliceQty,
  computeSharedMainUidGroups,
  effectiveMaxEwyShares,
  effectiveMaxKoruShares,
  evaluateTier950ForAddRebalance,
  MAX_PLANNED_SLICES,
  orderRebalancePlansForSmp,
  planPoolClose,
  planPoolOpen,
  sumDecimalStrings,
  type PoolCloseCandidateInput,
  type PoolOpenCandidateInput,
} from './pool-scheduler.ts';
import {
  classifyEwyTierStatus,
  computeIocLimitPx,
  computeKoruHedgeQty,
  computeMarginBufferPct,
  computeOkxKoruMetrics,
  computeRebalanceAdvice,
  computeRemainingShareCap,
  divFloorToStep,
  evaluateMarketFreshness,
  floorToStep,
  numberToDecimal,
} from './pricing.ts';
import {
  defaultOkxKoruAccountPositionRecord,
  openOkxKoruStore,
  type OkxKoruStore,
} from './store.ts';
import {
  MAX_POOL_DEDICATED_ACCOUNTS,
  OKX_EWY_INST_ID,
  OKX_EWY_SYMBOL,
  OKX_EWY_TIER2_CROSSOVER_SHARES,
  OKX_KORU_EX_DATE,
  OKX_KORU_INST_ID,
  OKX_KORU_SYMBOL,
  OKX_KORU_VERIFIED_SPECS,
  type OkxKoruAccountPositionRecord,
  type OkxKoruAccountSource,
  type OkxKoruAccountView,
  type OkxKoruBalanceSummary,
  type OkxKoruClosePreview,
  type OkxKoruConfig,
  type OkxKoruEngine,
  type OkxKoruEngineOptions,
  type OkxKoruHandoffResult,
  type OkxKoruInstId,
  type OkxKoruJob,
  type OkxKoruL205AccountClaim,
  type OkxKoruL205ClaimSnapshot,
  type OkxKoruLegQuote,
  type OkxKoruOpenPreview,
  type OkxKoruOrderRecord,
  type OkxKoruPoolAccountKind,
  type OkxKoruPoolAccountRecord,
  type OkxKoruPoolAccountRow,
  type OkxKoruPoolAccountStatus,
  type OkxKoruPoolMutationResult,
  type OkxKoruPoolRemoveResult,
  type OkxKoruPoolSummary,
  type OkxKoruPoolTokenState,
  type OkxKoruPoolView,
  type OkxKoruPosition,
  type OkxKoruRebalanceOutcome,
  type OkxKoruRebalancePreview,
  type OkxKoruReconcileResult,
  type OkxKoruRepairMode,
  type OkxKoruRepairPreview,
  type OkxKoruStateView,
  type OkxKoruTierCrossAccount,
  type OkxKoruTradeRequestRecord,
  type OkxPosMode,
} from './types.ts';

const PREVIEW_TTL_MS = 30_000;
const MAX_PREVIEWS = 64;
const MAX_HEDGE_RETRIES = 3;
const MAX_INDEX_REFRESH_RETRIES = 3;
const DEFAULT_RECONCILE_GRACE_MS = 160_000;
const DEFAULT_RECONCILE_MIN_GAP_MS = 10_000;
const DEFAULT_HANDOFF_READ_GAP_MS = 3_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 60_000;
const DEFAULT_PENDING_LAG_RETRY_DELAY_MS = 300;
const VERIFY_PLATFORM_TIMEOUT_MS = 20_000;
const MAX_REFRESH_CONCURRENCY = 2;
const AUTO_REBALANCE_MAX_FAILURES_PER_DAY = 3;
const AUTO_REBALANCE_RETRY_COOLDOWN_MS = 90_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_DEDICATED_ID = 'dedicated';
const SLOT_NATIVE_ID = 'slot-native';
const SLOT_OIL_ID = 'slot-oil';

const ALLOWED_CONFIG_KEYS = new Set([
  'revision',
  'updatedAt',
  'accountSource',
  'makerFeeBp',
  'takerFeeBp',
  'defaultTotalNotionalUsd',
  'defaultSliceEwyNotionalUsd',
  'maxTotalNotionalUsd',
  'slippageBp',
  'maxQuoteAgeMs',
  'maxPairSkewMs',
  'maxChaseTicks',
  'maxRepostsPerSlice',
  'makerOrderTimeoutMs',
  'sliceIntervalSec',
  'autoRebalanceEnabled',
  'rebalanceWindowStartBeforeCloseMin',
  'rebalanceWindowEndBeforeCloseMin',
  'rebalanceMinDriftPct',
  'rebalanceMinDeltaUsd',
  'rebalanceForceDeltaUsd',
  'rebalanceMaxOrderNotionalUsd',
  'rebalanceMaxSlicesPerRound',
  'rebalanceMaxEwyNotionalUsd',
  'rebalanceMaxEwyMultiplierOfBase',
  'rebalanceMinAvailableMarginUsd',
  'rebalancePauseAddAboveDiscountRealizedPct',
  'rebalancePauseAddAboveDailyFundingBp',
  'rebalanceMismatchTolerancePct',
  'poolFaultPolicy',
  'defaultMaxEwySharesPerAccount',
  'defaultMaxKoruSharesPerAccount',
  'rebalanceBlockAboveTierLine',
  'minAccountAvailMarginUsd',
  'minMarginRatioAlarm',
  'maxEntryBasisKoruBp',
  'maxDailyFundingKoruBp',
]);

const ALLOWED_ADD_POOL_ACCOUNT_KEYS = new Set([
  'kind',
  'label',
  'enabled',
  'maxEwySharesOverride',
  'maxKoruSharesOverride',
  'apiKey',
  'apiSecret',
  'passphrase',
]);

const ALLOWED_ADD_PLATFORM_POOL_ACCOUNT_KEYS = new Set([
  'kind',
  'label',
  'enabled',
  'maxEwySharesOverride',
  'maxKoruSharesOverride',
]);

const ALLOWED_ROTATE_POOL_CREDENTIAL_KEYS = new Set([
  'accountId',
  'apiKey',
  'apiSecret',
  'passphrase',
]);

const ALLOWED_UPDATE_POOL_ACCOUNT_KEYS = new Set([
  'requestId',
  'accountId',
  'expectedPoolRevision',
  'label',
  'enabled',
  'maxEwySharesOverride',
  'maxKoruSharesOverride',
]);

const ALLOWED_REMOVE_POOL_ACCOUNT_KEYS = new Set([
  'requestId',
  'accountId',
  'expectedPoolRevision',
]);

function assertAllowedBodyKeys(
  body: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
  echoKey = true,
): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new ContractError(
        400,
        'invalid_body',
        echoKey ? `${context}包含不支持的字段：${key.slice(0, 40)}` : `${context}包含不支持的字段`,
      );
    }
  }
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

function defaultLabelForKind(kind: OkxKoruPoolAccountKind): string {
  if (kind === 'native') return '复用交易账户（native OKX）';
  if (kind === 'oil') return '复用托管全仓（oil OKX）';
  return '专用全仓账户';
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function hashPayload(operation: string, body: unknown): string {
  const cleaned = isObject(body)
    ? Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'requestId'))
    : body;
  return createHash('sha256').update(canonicalJson({ operation, body: cleaned })).digest('hex');
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function validatePoolLabel(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ContractError(400, 'okx_account', '账户标签须为 1–32 个可见字符，不含控制字符');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new ContractError(400, 'okx_account', '账户标签不能包含换行或控制字符');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) {
    throw new ContractError(400, 'okx_account', '账户标签须为 1–32 个可见字符，不含控制字符');
  }
  return trimmed;
}

function parseOptionalShareCap(
  raw: unknown,
  minVal: number,
  maxVal: number,
  fieldLabel: string,
): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num < minVal || num > maxVal) {
    throw new ContractError(400, 'invalid_config', `${fieldLabel} 须在 ${minVal}–${maxVal} 之间或留空`);
  }
  return num;
}

interface EffectivePoolEntry {
  record: OkxKoruPoolAccountRecord;
  isVirtual: boolean;
}

interface CachedParticipantRef {
  accountId: string;
  uid: string;
  kind: OkxKoruAccountSource;
  label: string;
  positionRevision: number;
  effectiveMaxEwy: number;
  effectiveMaxKoru: number;
  plannedEwyQty: string;
  plannedKoruEstQty: string;
}

interface CachedOpenPreview {
  kind: 'open';
  preview: OkxKoruOpenPreview;
  poolRevision: number;
  legacySingleMode: boolean;
  participants: CachedParticipantRef[];
  ewySpecLotSz: string;
  ewySpecMinSz: string;
  ewySpecTickSz: string;
  ewySpecMaxLmtAmt: string;
  koruSpecLotSz: string;
  koruSpecMinSz: string;
  koruSpecTickSz: string;
}

interface CachedClosePreview {
  kind: 'close';
  preview: OkxKoruClosePreview;
  poolRevision: number;
  legacySingleMode: boolean;
  targetAccountId: string | null;
  participants: CachedParticipantRef[];
  ewySpecLotSz: string;
  ewySpecMinSz: string;
  ewySpecTickSz: string;
  koruSpecLotSz: string;
  koruSpecMinSz: string;
  koruSpecTickSz: string;
}

interface CachedRebalancePreview {
  kind: 'rebalance';
  preview: OkxKoruRebalancePreview;
  poolRevision: number;
  legacySingleMode: boolean;
  accountSource: OkxKoruAccountSource;
  targetAccountId: string | null;
  ordType: 'ioc' | 'post_only';
  participants: CachedParticipantRef[];
  ewySpecLotSz: string;
  ewySpecMinSz: string;
  ewySpecTickSz: string;
}

interface CachedRepairPreview {
  kind: 'repair';
  preview: OkxKoruRepairPreview;
  accountId: string;
  accountLabel: string;
  uid: string;
  accountSource: OkxKoruAccountSource;
  targetPositionRevision: number;
  specLotSz: string;
  specMinSz: string;
  specTickSz: string;
}

type CachedPreview = CachedOpenPreview | CachedClosePreview | CachedRebalancePreview | CachedRepairPreview;

interface InFlightRequest {
  subject: string;
  operation: string;
  payloadHash: string;
  promise: Promise<unknown>;
}

interface AccountRebalanceEvalOk {
  ok: true;
  accountId: string;
  label: string;
  uid: string;
  mainUid: string | null;
  uidMasked: string;
  kind: OkxKoruAccountSource;
  resolved: ResolvedOkxAccount;
  expectedPositionRevision: number;
  nyDate: string;
  direction: 'add_long_ewy' | 'reduce_long_ewy';
  posMode: OkxPosMode;
  ewyIndexPx: string;
  koruIndexPx: string;
  currentEwyQty: string;
  effectiveMaxEwyShares: number;
  targetEwyIndexNotionalUsd: number;
  currentEwyIndexNotionalUsd: number;
  deltaEwyUsd: number;
  deltaEwyQty: string;
  plannedSlices: number;
  limitPx: string;
  cappedByGuard: boolean;
  cappedByTier950: boolean;
  tierCrossBlocked: boolean;
  tierCrossRequiresConfirm: boolean;
  tierCrossAccount: OkxKoruTierCrossAccount | null;
  emitTier950FaultAlert: boolean;
  guardNotes: string[];
  warnings: string[];
  ewySpecLotSz: string;
  ewySpecMinSz: string;
  ewySpecTickSz: string;
}

interface AccountRebalanceEvalFail {
  ok: false;
  accountId: string;
  label: string;
  uid: string;
  uidMasked: string;
  outcome: OkxKoruRebalanceOutcome;
  status: number;
  code: string;
  message: string;
  markAttention?: boolean;
  emitTier950FaultAlert?: boolean;
  tierCrossAccount?: OkxKoruTierCrossAccount;
  currentEwyQty?: string;
  effectiveMaxEwyShares?: number;
  direction?: 'add_long_ewy' | 'reduce_long_ewy';
}

type AccountRebalanceEvalResult = AccountRebalanceEvalOk | AccountRebalanceEvalFail;

interface TokenRuntimeState {
  holderAccountId: string | null;
  holderLabel: string | null;
  holderUidMasked: string | null;
  rotationOrder: string[];
  currentStepIndex: number;
  totalPlannedSteps: number;
  cooldownUntilMs: number | null;
}

export function createOkxKoruEngine(
  options: OkxKoruEngineOptions & { store?: OkxKoruStore },
): OkxKoruEngine {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const sleep = options.sleep ?? defaultSleep;
  const reconcileGraceMs = options.reconcileOrderGraceMs ?? DEFAULT_RECONCILE_GRACE_MS;
  const reconcileMinGapMs = options.reconcileNotFoundMinGapMs ?? DEFAULT_RECONCILE_MIN_GAP_MS;
  const handoffReadGapMs = options.handoffReadGapMs ?? DEFAULT_HANDOFF_READ_GAP_MS;
  const settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const pendingLagRetryDelayMs = options.pendingLagRetryDelayMs ?? DEFAULT_PENDING_LAG_RETRY_DELAY_MS;

  const store: OkxKoruStore = options.store ?? openOkxKoruStore(options.dataDir, now, options.assertWriter);
  const ownsStore = options.store === undefined;

  const client: OkxKoruClient = createOkxKoruClient({
    baseUrl: options.okxBaseUrl,
    fetchImpl: options.fetchImpl,
    now,
  });
  const market: OkxKoruMarket = createOkxKoruMarket({
    baseUrl: options.okxBaseUrl,
    fetchImpl: options.fetchImpl,
    now,
  });

  let latestEwy: OkxKoruLegQuote = market.emptyLegQuote(OKX_EWY_INST_ID);
  let latestKoru: OkxKoruLegQuote = market.emptyLegQuote(OKX_KORU_INST_ID);

  // 按真实 UID 严格隔离的运行态缓存（彻底消除跨号串模/串余额/串尾差）
  const posModeByUid = new Map<string, OkxPosMode>();
  const mainUidByUid = new Map<string, string>();
  const balanceByUid = new Map<string, OkxKoruBalanceSummary>();
  const inflightEwyByUid = new Map<string, string>();

  let activeJob: OkxKoruJob | null = null;
  let activeStopController: AbortController | null = null;
  let stopRequested = false;
  let engineStopping = false;
  let memoryLedgerBlocked = false;
  let memoryLedgerBlockReason: string | null = null;
  const memoryLedgerBlockedUids = new Set<string>();

  const tokenRuntime: TokenRuntimeState = {
    holderAccountId: null,
    holderLabel: null,
    holderUidMasked: null,
    rotationOrder: [],
    currentStepIndex: 0,
    totalPlannedSteps: 0,
    cooldownUntilMs: null,
  };

  const runningTasks = new Set<Promise<unknown>>();
  const previewCache = new Map<string, CachedPreview>();
  const inFlightRequests = new Map<string, InFlightRequest>();

  function resetTokenRuntime(): void {
    tokenRuntime.holderAccountId = null;
    tokenRuntime.holderLabel = null;
    tokenRuntime.holderUidMasked = null;
    tokenRuntime.rotationOrder = [];
    tokenRuntime.currentStepIndex = 0;
    tokenRuntime.totalPlannedSteps = 0;
    tokenRuntime.cooldownUntilMs = null;
  }

  function hasActivePositionOrJob(): boolean {
    if (activeJob !== null || memoryLedgerBlocked) return true;
    const ledger = store.getLedgerState();
    if (ledger.ledgerBlocked || ledger.position.status !== 'flat') return true;
    for (const ap of store.listAccountPositions()) {
      if (ap.position.status !== 'flat' || !isZero(ap.position.ewyQty) || !isZero(ap.position.koruQty)) {
        return true;
      }
    }
    if (store.listUnresolvedOrders().length > 0) return true;
    return false;
  }

  const accounts: OkxKoruAccounts = createOkxKoruAccounts({
    dataDir: options.dataDir,
    client,
    now,
    log,
    assertWriter: options.assertWriter,
    activePositionOrJob: hasActivePositionOrJob,
    nativeOkxAccount: options.nativeOkxAccount,
    oilOkxBinding: options.oilOkxBinding,
    oilOkxCredentials: options.oilOkxCredentials,
    acquireUidLock: options.acquireUidLock,
    acquireUidLocks: options.acquireUidLocks,
  });

  function isLedgerBlocked(): { blocked: boolean; reason: string | null } {
    if (memoryLedgerBlocked) {
      return { blocked: true, reason: memoryLedgerBlockReason ?? '发单后状态库写盘失败，已阻断所有后续发单' };
    }
    const ledger = store.getLedgerState();
    return { blocked: ledger.ledgerBlocked, reason: ledger.ledgerBlockReason };
  }

  function deliverAlertDirect(
    deliveryKey: string,
    category: 'exdiv-arb-fault' | 'exdiv-arb-progress',
    text: string,
  ): boolean {
    try {
      if (options.notifyOnce) {
        const res = options.notifyOnce(deliveryKey, category, text);
        return res !== false;
      }
      if (options.notify) {
        options.notify(category, text);
        return true;
      }
      return true;
    } catch {
      return false;
    }
  }

  function flushPendingAlerts(): void {
    let pending;
    try {
      pending = store.listPendingAlerts();
    } catch {
      return;
    }
    for (const item of pending) {
      if (deliverAlertDirect(item.deliveryKey, item.category, item.text)) {
        try {
          store.markPendingAlertDelivered(item.deliveryKey, now());
          store.markAlertSent(item.dedupKey, now());
        } catch {
          // 留待下轮重试，deliveryKey 保持幂等
        }
      }
    }
  }

  function emitAlert(
    deliveryKey: string,
    category: 'exdiv-arb-fault' | 'exdiv-arb-progress',
    dedupKey: string,
    text: string,
    cooldownMs = 0,
  ): void {
    try {
      if (cooldownMs > 0 && store.wasAlertSentRecently(dedupKey, cooldownMs, now())) {
        return;
      }
      store.enqueuePendingAlert({
        deliveryKey,
        category,
        dedupKey,
        text,
        createdAt: now(),
      });
      if (deliverAlertDirect(deliveryKey, category, text)) {
        store.markPendingAlertDelivered(deliveryKey, now());
        store.markAlertSent(dedupKey, now());
      }
    } catch {
      deliverAlertDirect(deliveryKey, category, text);
    }
  }

  /**
   * 读取按 UID 隔离的账户持仓记录；兼容一期测试直接修改 ledger_state（如 RF2-P1-1）的无损投影。
   */
  function getEffectiveAccountPosition(uid: string): OkxKoruAccountPositionRecord | null {
    const stored = store.getAccountPosition(uid);
    if (stored) {
      if (stored.position.status !== 'flat' || !isZero(stored.position.ewyQty) || !isZero(stored.position.koruQty)) {
        return stored;
      }
    }
    const allStored = store.listAccountPositions();
    const anyActiveStored = allStored.some(
      r => r.position.status !== 'flat' || !isZero(r.position.ewyQty) || !isZero(r.position.koruQty),
    );
    if (!anyActiveStored) {
      const ledger = store.getLedgerState();
      if (
        ledger.position.bindingUid === uid
        && (ledger.position.status !== 'flat' || !isZero(ledger.position.ewyQty) || !isZero(ledger.position.koruQty))
      ) {
        const poolRec = store.getPoolAccountByUid(uid);
        const source: OkxKoruAccountSource = poolRec?.kind ?? ledger.position.accountSource ?? 'dedicated';
        const accountId = poolRec?.accountId
          ?? (source === 'native' ? SLOT_NATIVE_ID : source === 'oil' ? SLOT_OIL_ID : DEFAULT_DEDICATED_ID);
        return {
          uid,
          accountId,
          accountSource: source,
          position: { ...ledger.position },
          rebalanceState: { ...ledger.rebalanceState },
          settledOrderBarriers: { ...ledger.settledOrderBarriers },
          updatedAt: ledger.updatedAt,
        };
      }
    }
    return stored;
  }

  function accountSourceFromSlotId(accountId: string): OkxKoruAccountSource | null {
    if (accountId === SLOT_NATIVE_ID) return 'native';
    if (accountId === SLOT_OIL_ID) return 'oil';
    return null;
  }

  function resolveAccountMetaForUid(
    uid: string,
    preferredAccountId?: string,
  ): { accountId: string; accountSource: OkxKoruAccountSource } {
    const cleanUid = typeof uid === 'string' ? uid.trim() : '';
    const cleanPreferred = typeof preferredAccountId === 'string' && preferredAccountId.trim().length > 0
      ? preferredAccountId.trim()
      : undefined;

    if (cleanUid) {
      try {
        const poolRec = store.getPoolAccountByUid(cleanUid);
        if (poolRec) {
          return { accountId: poolRec.accountId, accountSource: poolRec.kind };
        }
      } catch {
        // 数据库故障时继续后续降级解析
      }

      try {
        const existingAp = store.getAccountPosition(cleanUid);
        if (existingAp && existingAp.accountId && existingAp.accountSource) {
          return { accountId: existingAp.accountId, accountSource: existingAp.accountSource };
        }
      } catch {
        // ignore
      }

      // 优先检查关联订单与任务的 accountId / targetAccountId（防一期 native/oil 首单失写或崩溃错标 dedicated）
      const explicitFromPreferred = cleanPreferred ? accountSourceFromSlotId(cleanPreferred) : null;
      if (cleanPreferred && explicitFromPreferred) {
        return { accountId: cleanPreferred, accountSource: explicitFromPreferred };
      }

      const inspectOrderOrJobAccountId = (): string | null => {
        if (activeJob) {
          const matchedOrder = activeJob.orders.find(o => o.bindingUid === cleanUid && o.accountId);
          if (matchedOrder?.accountId) return matchedOrder.accountId;
          if (activeJob.activeTokenUid === cleanUid && activeJob.currentAccountId) {
            return activeJob.currentAccountId;
          }
          if (activeJob.bindingUid === cleanUid && activeJob.targetAccountId) {
            return activeJob.targetAccountId;
          }
        }
        try {
          for (const order of store.listUnresolvedOrdersByUid(cleanUid)) {
            if (order.accountId) return order.accountId;
          }
        } catch {
          // ignore
        }
        try {
          for (const job of store.listActiveJobs()) {
            const matchedOrder = job.orders.find(o => o.bindingUid === cleanUid && o.accountId);
            if (matchedOrder?.accountId) return matchedOrder.accountId;
            if (job.activeTokenUid === cleanUid && job.currentAccountId) return job.currentAccountId;
            if (job.bindingUid === cleanUid && job.targetAccountId) return job.targetAccountId;
          }
        } catch {
          // ignore
        }
        try {
          for (const job of store.listJobs(20)) {
            const matchedOrder = job.orders.find(o => o.bindingUid === cleanUid && o.accountId);
            if (matchedOrder?.accountId) return matchedOrder.accountId;
            if (job.bindingUid === cleanUid && job.targetAccountId) return job.targetAccountId;
          }
        } catch {
          // ignore
        }
        return null;
      };

      const linkedAccountId = inspectOrderOrJobAccountId();
      if (linkedAccountId) {
        const linkedSlotSource = accountSourceFromSlotId(linkedAccountId);
        if (linkedSlotSource) {
          return { accountId: linkedAccountId, accountSource: linkedSlotSource };
        }
        if (linkedAccountId !== DEFAULT_DEDICATED_ID) {
          return { accountId: linkedAccountId, accountSource: 'dedicated' };
        }
      }

      if (cleanPreferred && cleanPreferred !== DEFAULT_DEDICATED_ID) {
        return { accountId: cleanPreferred, accountSource: 'dedicated' };
      }

      try {
        const config = store.getConfig();
        const { entries } = listEffectivePoolAccounts(config);
        const matched = entries.find(e => e.record.uid === cleanUid);
        if (matched) {
          return { accountId: matched.record.accountId, accountSource: matched.record.kind };
        }
        if (store.listPoolAccounts().length === 0 && (config.accountSource === 'native' || config.accountSource === 'oil')) {
          return {
            accountId: config.accountSource === 'native' ? SLOT_NATIVE_ID : SLOT_OIL_ID,
            accountSource: config.accountSource,
          };
        }
      } catch {
        // ignore
      }

      try {
        const ledger = store.getLedgerState();
        if (ledger.position.bindingUid === cleanUid && ledger.position.accountSource) {
          const src = ledger.position.accountSource;
          return {
            accountId: src === 'native' ? SLOT_NATIVE_ID : src === 'oil' ? SLOT_OIL_ID : DEFAULT_DEDICATED_ID,
            accountSource: src,
          };
        }
      } catch {
        // ignore
      }
    }

    const fallbackSlotSource = cleanPreferred ? accountSourceFromSlotId(cleanPreferred) : null;
    if (cleanPreferred && fallbackSlotSource) {
      return { accountId: cleanPreferred, accountSource: fallbackSlotSource };
    }
    return {
      accountId: cleanPreferred || DEFAULT_DEDICATED_ID,
      accountSource: 'dedicated',
    };
  }

  function hasAnyAttentionAccountInPool(): boolean {
    const effectivePositions = listEffectiveAccountPositions();
    if (effectivePositions.some(ap => ap.position.status === 'attention')) return true;
    if (store.listUnresolvedOrders().length > 0) return true;
    const ledger = store.getLedgerState();
    if (ledger.position.status === 'attention') return true;
    return false;
  }

  function collectBlockedScopeUids(): string[] {
    const uids = new Set<string>();
    if (activeJob) {
      if (activeJob.activeTokenUid) uids.add(activeJob.activeTokenUid);
      for (const u of activeJob.participantUids ?? []) {
        if (u) uids.add(u);
      }
      if (activeJob.bindingUid) uids.add(activeJob.bindingUid);
    }
    try {
      for (const ap of listEffectiveAccountPositions()) {
        if (
          ap.position.status !== 'flat'
          || !isZero(ap.position.ewyQty)
          || !isZero(ap.position.koruQty)
          || Object.keys(ap.settledOrderBarriers).length > 0
        ) {
          uids.add(ap.uid);
        }
      }
    } catch {
      // ignore
    }
    try {
      for (const u of store.listUnresolvedOrderUids()) {
        if (u) uids.add(u);
      }
    } catch {
      // ignore
    }
    try {
      const ledger = store.getLedgerState();
      if (
        ledger.position.bindingUid
        && (
          ledger.position.status !== 'flat'
          || !isZero(ledger.position.ewyQty)
          || !isZero(ledger.position.koruQty)
        )
      ) {
        uids.add(ledger.position.bindingUid);
      }
    } catch {
      // ignore
    }
    return uids.size > 0 ? [...uids] : ['*'];
  }

  function getOrCreateAccountPosition(
    uid: string,
    accountId: string,
    accountSource: OkxKoruAccountSource,
  ): OkxKoruAccountPositionRecord {
    const existing = getEffectiveAccountPosition(uid);
    if (existing) {
      const resolvedMeta = existing.accountId && existing.accountSource
        ? { accountId: existing.accountId, accountSource: existing.accountSource }
        : resolveAccountMetaForUid(uid, accountId);
      return {
        ...existing,
        accountId: existing.accountId || resolvedMeta.accountId,
        accountSource: existing.accountSource || resolvedMeta.accountSource,
        position: { ...existing.position },
        rebalanceState: { ...existing.rebalanceState },
        settledOrderBarriers: { ...existing.settledOrderBarriers },
      };
    }
    const resolvedMeta = resolveAccountMetaForUid(uid, accountId);
    const effectiveSource: OkxKoruAccountSource =
      accountSource === 'native' || accountSource === 'oil'
        ? accountSource
        : resolvedMeta.accountSource;
    const effectiveAccountId =
      effectiveSource !== resolvedMeta.accountSource && accountId
        ? accountId
        : resolvedMeta.accountId;
    return defaultOkxKoruAccountPositionRecord(uid, effectiveAccountId, effectiveSource, now());
  }

  function listEffectiveAccountPositions(): OkxKoruAccountPositionRecord[] {
    const stored = store.listAccountPositions();
    const byUid = new Map<string, OkxKoruAccountPositionRecord>();
    for (const rec of stored) {
      byUid.set(rec.uid, rec);
    }
    const anyActiveStored = stored.some(
      r => r.position.status !== 'flat' || !isZero(r.position.ewyQty) || !isZero(r.position.koruQty),
    );
    if (!anyActiveStored) {
      const ledger = store.getLedgerState();
      if (
        ledger.position.bindingUid
        && (ledger.position.status !== 'flat' || !isZero(ledger.position.ewyQty) || !isZero(ledger.position.koruQty))
      ) {
        const uid = ledger.position.bindingUid;
        const projected = getEffectiveAccountPosition(uid);
        if (projected) byUid.set(uid, projected);
      }
    }
    return [...byUid.values()];
  }

  function listUnresolvedOrdersForUid(uid: string): OkxKoruOrderRecord[] {
    const byUid = store.listUnresolvedOrdersByUid(uid);
    const seen = new Set(byUid.map(o => o.clOrdId));
    // 兼容历史订单 uid 列为空时按 job.bindingUid 回退匹配
    for (const order of store.listUnresolvedOrders()) {
      if (seen.has(order.clOrdId)) continue;
      if (order.bindingUid && order.bindingUid !== uid) continue;
      const job = store.getJob(order.jobId);
      if (job && job.bindingUid === uid) {
        byUid.push({ ...order, bindingUid: uid });
        seen.add(order.clOrdId);
      }
    }
    return byUid;
  }

  function hasAccountPositionOrPending(uid: string): boolean {
    const ap = getEffectiveAccountPosition(uid);
    if (ap && (ap.position.status !== 'flat' || !isZero(ap.position.ewyQty) || !isZero(ap.position.koruQty))) {
      return true;
    }
    if (listUnresolvedOrdersForUid(uid).length > 0) return true;
    if (store.getAccountSettledBarriers(uid).length > 0) return true;
    return false;
  }

  /**
   * 有效池账户投影（100% 兼容一期单账户行为）：
   * - 若 pool_accounts 非空且未处于一期单户切源投影态，直接返回 pool_accounts；
   * - 若 pool_accounts 为空（或仅含空闲的旧 'dedicated' 槽位且 config.accountSource 已切至 native/oil），
   *   自动投影磁盘 v1 专户或平台 native/oil 来源，无缝衔接一期单测与二期多账户视图。
   */
  function listEffectivePoolAccounts(config: OkxKoruConfig): {
    entries: EffectivePoolEntry[];
    legacySingleMode: boolean;
  } {
    const persisted = store.listPoolAccounts();
    const ts = now();

    const makePlatformVirtual = (kind: 'native' | 'oil'): EffectivePoolEntry[] => {
      const inspected = accounts.inspectPlatformSources()[kind];
      if (!inspected.configured || !inspected.uid) return [];
      return [{
        isVirtual: true,
        record: {
          accountId: kind === 'native' ? SLOT_NATIVE_ID : SLOT_OIL_ID,
          kind,
          uid: inspected.uid,
          mainUid: mainUidByUid.get(inspected.uid) ?? null,
          label: defaultLabelForKind(kind),
          enabled: true,
          maxEwySharesOverride: null,
          maxKoruSharesOverride: null,
          posMode: posModeByUid.get(inspected.uid) ?? null,
          createdAt: ts,
          updatedAt: ts,
        },
      }];
    };

    if (persisted.length === 0) {
      if (config.accountSource === 'dedicated') {
        const diskEntries = accounts.listDedicatedEntries();
        return {
          legacySingleMode: true,
          entries: diskEntries.map(entry => ({
            isVirtual: true,
            record: {
              accountId: entry.accountId,
              kind: 'dedicated',
              uid: entry.uid,
              mainUid: entry.mainUid ?? mainUidByUid.get(entry.uid) ?? null,
              label: entry.label,
              enabled: true,
              maxEwySharesOverride: null,
              maxKoruSharesOverride: null,
              posMode: posModeByUid.get(entry.uid) ?? entry.posMode,
              createdAt: Date.parse(entry.savedAt) || ts,
              updatedAt: Date.parse(entry.savedAt) || ts,
            },
          })),
        };
      }
      return {
        legacySingleMode: true,
        entries: makePlatformVirtual(config.accountSource),
      };
    }

    if (
      persisted.length === 1
      && persisted[0]!.accountId === DEFAULT_DEDICATED_ID
      && config.accountSource !== 'dedicated'
      && !hasAccountPositionOrPending(persisted[0]!.uid)
    ) {
      const virtualPlatform = makePlatformVirtual(config.accountSource);
      return {
        legacySingleMode: true,
        entries: virtualPlatform,
      };
    }

    return {
      legacySingleMode: persisted.length === 1 && persisted[0]!.accountId === DEFAULT_DEDICATED_ID,
      entries: persisted.map(rec => ({
        isVirtual: false,
        record: {
          ...rec,
          mainUid: rec.mainUid ?? mainUidByUid.get(rec.uid) ?? null,
          posMode: posModeByUid.get(rec.uid) ?? rec.posMode,
        },
      })),
    };
  }

  function triggerLedgerBlocked(err: unknown, context: string, uidOrUids?: string | readonly string[]): void {
    const reason = `${context}：${sanitizeErrorText(err)}`;
    memoryLedgerBlocked = true;
    memoryLedgerBlockReason = reason;
    const explicitUids = typeof uidOrUids === 'string'
      ? (uidOrUids.trim().length > 0 ? [uidOrUids.trim()] : [])
      : Array.isArray(uidOrUids)
        ? [...new Set(uidOrUids.map(u => (typeof u === 'string' ? u.trim() : '')).filter(Boolean))]
        : [];
    const scopedUids = explicitUids.length > 0 ? explicitUids : collectBlockedScopeUids();
    for (const u of scopedUids) {
      memoryLedgerBlockedUids.add(u);
    }
    log(`除息 OKX 原生 [CRITICAL] ledgerBlocked：${reason}`);
    const ts = now();
    if (explicitUids.length === 1) {
      const cleanUid = explicitUids[0]!;
      try {
        const meta = resolveAccountMetaForUid(cleanUid);
        const ap = getOrCreateAccountPosition(cleanUid, meta.accountId, meta.accountSource);
        ap.position.status = 'attention';
        ap.position.bindingUid = cleanUid;
        ap.position.accountSource = ap.position.accountSource ?? meta.accountSource;
        ap.position.attentionReason = reason;
        ap.position.updatedAt = ts;
        ap.updatedAt = ts;
        store.saveAccountPosition(ap);
      } catch {
        // 持续故障由 memoryLedgerBlocked fail-closed 兜底
      }
    }
    try {
      const ledger = store.getLedgerState();
      const mergedBlockedUids = new Set<string>([...(ledger.ledgerBlockedUids ?? []), ...memoryLedgerBlockedUids]);
      ledger.ledgerBlocked = true;
      ledger.ledgerBlockReason = reason;
      ledger.ledgerBlockedUids = [...mergedBlockedUids];
      ledger.position.status = 'attention';
      ledger.position.attentionReason = reason;
      ledger.position.revision++;
      ledger.position.updatedAt = ts;
      ledger.updatedAt = ts;
      store.saveLedgerState(ledger);
    } catch {
      // 数据库持续故障时依赖 memoryLedgerBlocked fail-closed
    }
    emitAlert(
      `okx-koru-ledger-blocked:${ts}:${randomUUID().slice(0, 8)}`,
      'exdiv-arb-fault',
      `okx-koru:ledger-blocked:${context}`,
      `【除息 OKX 原生故障】发单后状态库写盘失败，已触发 ledgerBlocked 锁死全池所有新单：${reason}`,
    );
  }

  const runner = createOrderRunner({
    store,
    client,
    now,
    sleep,
    settleTimeoutMs,
    pendingLagRetryDelayMs,
    assertWriter: options.assertWriter,
    isStopRequested: () => stopRequested,
    isEngineStopping: () => engineStopping,
    isMemoryLedgerBlocked: () => memoryLedgerBlocked,
    getMemoryLedgerBlockReason: () => memoryLedgerBlockReason,
    triggerLedgerBlocked,
    onPosModeObserved: (uid, posMode, mainUid) => {
      posModeByUid.set(uid, posMode);
      if (mainUid) mainUidByUid.set(uid, mainUid);
    },
    getOrCreateAccountPosition,
  });

  /**
   * 进程重启按 UID 隔离恢复：
   * - prepared -> not_sent；
   * - 任何在途/未决订单或活跃任务绝不自动发单/撤单；
   * - 精准按 orders.uid ∪ job.activeTokenUid（多号任务缺失 activeTokenUid 时 fail-closed 标全 participantUids）
   *   仅将受影响 UID 的 account_positions 置 attention，其余已齐平健康账户保持 open/flat。
   */
  function recoverInFlight(): void {
    const ts = now();
    const unresolvedOrders = store.listUnresolvedOrders();
    const activeJobs = store.listActiveJobs();

    let needsAttention = false;
    const touchedJobs = new Set<string>();
    const affectedUids = new Set<string>();
    const reasonsByUid = new Map<string, string[]>();
    const hintAccountIdByUid = new Map<string, string>();
    const allReasons: string[] = [];

    const addReasonForUid = (uid: string, text: string, accountIdHint?: string | null): void => {
      if (!uid) return;
      affectedUids.add(uid);
      if (accountIdHint && accountIdHint.trim().length > 0 && !hintAccountIdByUid.has(uid)) {
        hintAccountIdByUid.set(uid, accountIdHint.trim());
      }
      const list = reasonsByUid.get(uid) ?? [];
      list.push(text);
      reasonsByUid.set(uid, list);
    };

    if (unresolvedOrders.length > 0 || activeJobs.length > 0) {
      store.transaction(() => {
        for (const order of unresolvedOrders) {
          const parentJob = store.getJob(order.jobId);
          const orderUid = order.bindingUid || parentJob?.bindingUid || '';
          const orderAccountHint = order.accountId
            || (parentJob?.activeTokenUid === orderUid ? parentJob.currentAccountId : undefined)
            || (parentJob?.bindingUid === orderUid ? parentJob.targetAccountId : undefined);
          if (order.status === 'prepared') {
            order.status = 'not_sent';
            order.errorMessage = '进程重启恢复：发单前中止，确认未发送';
            order.updatedAt = ts;
            store.recordOrderProgress(order);
            touchedJobs.add(order.jobId);
          } else {
            needsAttention = true;
            if (order.status === 'sending' || order.status === 'canceling') {
              order.status = 'uncertain';
            }
            order.errorMessage = order.errorMessage ?? '进程重启检测到在途或未决订单，已禁止自动发单/撤单，请原号核单';
            order.updatedAt = ts;
            store.recordOrderProgress(order);
            touchedJobs.add(order.jobId);
            const reasonText = `未决订单 ${order.clOrdId}(${order.status})`;
            allReasons.push(reasonText);
            addReasonForUid(orderUid, reasonText, orderAccountHint);
          }
        }

        for (const job of activeJobs) {
          needsAttention = true;
          const jobReason = `在途任务 ${job.id}(${job.action})`;
          allReasons.push(jobReason);
          if (job.activeTokenUid && job.activeTokenUid.trim().length > 0) {
            addReasonForUid(
              job.activeTokenUid.trim(),
              jobReason,
              job.currentAccountId ?? (job.bindingUid === job.activeTokenUid.trim() ? job.targetAccountId : undefined),
            );
          } else if (job.participantUids && job.participantUids.length > 0) {
            // 多号任务缺失 activeTokenUid：fail-closed 标全参与号，防止漏标真实在途账户
            for (const pUid of job.participantUids) {
              if (pUid && pUid.trim().length > 0) {
                const trimmed = pUid.trim();
                const hint = job.orders.find(o => o.bindingUid === trimmed && o.accountId)?.accountId
                  ?? (job.participantUids.length === 1 ? job.targetAccountId : undefined);
                addReasonForUid(trimmed, jobReason, hint);
              }
            }
          } else if (job.bindingUid && job.bindingUid.trim().length > 0) {
            addReasonForUid(job.bindingUid.trim(), jobReason, job.targetAccountId ?? job.currentAccountId);
          }

          job.status = 'attention';
          job.activeTokenUid = null;
          job.currentAccountId = null;
          job.currentAccountLabel = null;
          job.errorMessage = job.errorMessage ?? '进程重启检测到未结束任务，已暂停自动续跑，请核单确认';
          job.finishedAt = ts;
          job.updatedAt = ts;
          store.upsertJob({ ...job, orders: [] });
          touchedJobs.delete(job.id);
        }

        for (const jobId of touchedJobs) {
          const job = store.getJob(jobId);
          if (job && (job.status === 'running' || job.status === 'stopping')) {
            job.status = 'attention';
            job.activeTokenUid = null;
            job.currentAccountId = null;
            job.currentAccountLabel = null;
            job.errorMessage = '进程重启恢复转待核对';
            job.finishedAt = ts;
            job.updatedAt = ts;
            store.upsertJob({ ...job, orders: [] });
          }
        }

        if (needsAttention) {
          if (affectedUids.size > 0) {
            for (const uid of affectedUids) {
              const meta = resolveAccountMetaForUid(uid, hintAccountIdByUid.get(uid));
              const ap = getOrCreateAccountPosition(uid, meta.accountId, meta.accountSource);
              const uidReasons = reasonsByUid.get(uid) ?? allReasons;
              ap.position.status = 'attention';
              ap.position.bindingUid = uid;
              ap.position.accountSource = ap.position.accountSource ?? meta.accountSource;
              ap.position.attentionReason = `进程重启恢复发现未决状态（${uidReasons.slice(0, 4).join('、')}），请执行原号核单`;
              ap.position.updatedAt = ts;
              ap.updatedAt = ts;
              store.saveAccountPosition(ap);
            }
          } else {
            const ledger = store.getLedgerState();
            ledger.position.status = 'attention';
            ledger.position.attentionReason = `进程重启恢复发现未决状态（${allReasons.slice(0, 4).join('、')}），请执行原号核单`;
            ledger.position.revision++;
            ledger.position.updatedAt = ts;
            ledger.updatedAt = ts;
            store.saveLedgerState(ledger);
          }
        }
      });

      if (needsAttention) {
        const affectedLabels = [...affectedUids].map(uid => {
          const rec = store.getPoolAccountByUid(uid);
          return rec ? `${rec.label}(${maskOkx(uid) ?? '***'})` : (maskOkx(uid) ?? '***');
        });
        const scopeHint = affectedLabels.length > 0 ? `受影响账户：${affectedLabels.slice(0, 4).join('、')}；` : '';
        const msg = `【除息 OKX 原生重启告警】${scopeHint}检测到在途任务或未决订单（${allReasons.slice(0, 4).join('、')}），已精准锁定受影响账户转 attention，绝不自动发单/撤单，请按账户执行原号核单。`;
        emitAlert(
          `okx-koru-recovery:${allReasons.sort().join('|').slice(0, 96)}`,
          'exdiv-arb-fault',
          `okx-koru:recovery:${allReasons.sort().join('|').slice(0, 96)}`,
          msg,
        );
      }
    }

    const ledger = store.getLedgerState();
    if (ledger.ledgerBlocked) {
      memoryLedgerBlocked = true;
      memoryLedgerBlockReason = ledger.ledgerBlockReason;
      const persistedBlocked = (ledger.ledgerBlockedUids ?? []).filter(u => u && u !== '*');
      if (persistedBlocked.length > 0) {
        for (const u of persistedBlocked) memoryLedgerBlockedUids.add(u);
      } else {
        for (const u of collectBlockedScopeUids()) memoryLedgerBlockedUids.add(u);
      }
    }
    flushPendingAlerts();
  }

  recoverInFlight();

  function putPreview(entry: CachedPreview): void {
    const t = now();
    for (const [id, item] of previewCache) {
      if (item.preview.expiresAt <= t) previewCache.delete(id);
    }
    if (previewCache.size >= MAX_PREVIEWS) {
      const oldest = previewCache.keys().next().value;
      if (oldest !== undefined) previewCache.delete(oldest);
    }
    previewCache.set(entry.preview.previewId, entry);
  }

  function consumePreview<T extends CachedPreview['kind']>(
    previewId: unknown,
    expectedKind: T,
    config: OkxKoruConfig,
    aggregatePosition: OkxKoruPosition,
  ): Extract<CachedPreview, { kind: T }> {
    if (typeof previewId !== 'string' || !previewId.trim()) {
      throw new ContractError(400, 'invalid_preview_id', '缺少有效的 previewId');
    }
    const entry = previewCache.get(previewId);
    if (!entry || entry.kind !== expectedKind) {
      throw new ContractError(409, 'preview_expired', '预览不存在或已使用，请重新预演');
    }
    if (now() > entry.preview.expiresAt) {
      previewCache.delete(previewId);
      throw new ContractError(409, 'preview_expired', '预览已过期（超过 30 秒），请重新预演');
    }
    if ('configRevision' in entry.preview && entry.preview.configRevision !== config.revision) {
      previewCache.delete(previewId);
      throw new ContractError(409, 'preview_stale', '配置已变更，旧预览失效，请重新预演');
    }
    if (entry.kind === 'repair') {
      const curAp = getEffectiveAccountPosition(entry.uid);
      const curRev = curAp?.position.revision ?? aggregatePosition.revision;
      if (curRev !== entry.targetPositionRevision) {
        previewCache.delete(previewId);
        throw new ContractError(409, 'preview_stale', '目标账户持仓状态已变更，旧预览失效，请重新预演');
      }
    } else {
      if (entry.poolRevision !== store.getPoolRevision()) {
        previewCache.delete(previewId);
        throw new ContractError(409, 'preview_stale', '账户池配置已变更，旧预览失效，请重新预演');
      }
      if (entry.preview.positionRevision !== aggregatePosition.revision) {
        previewCache.delete(previewId);
        throw new ContractError(409, 'preview_stale', '持仓状态已变更，旧预览失效，请重新预演');
      }
      for (const p of entry.participants) {
        const curAp = getEffectiveAccountPosition(p.uid);
        const curRev = curAp?.position.revision ?? 0;
        if (curRev !== p.positionRevision) {
          previewCache.delete(previewId);
          throw new ContractError(409, 'preview_stale', `账户「${p.label}」持仓状态已变更，旧预览失效，请重新预演`);
        }
      }
      if (entry.legacySingleMode) {
        const previewSource = 'accountSource' in entry.preview
          ? entry.preview.accountSource
          : 'accountSource' in entry
            ? entry.accountSource
            : config.accountSource;
        if (previewSource !== config.accountSource) {
          previewCache.delete(previewId);
          throw new ContractError(409, 'preview_stale', 'OKX 账户来源已切换，旧预览失效，请重新预演');
        }
      }
    }
    previewCache.delete(previewId);
    return entry as Extract<CachedPreview, { kind: T }>;
  }

  function checkStoredTradeRequest<T>(
    requestId: string,
    subject: string,
    operation: string,
    payloadHash: string,
  ): { hit: true; value: T } | { hit: false } {
    if (!validTradeRequestId(requestId)) {
      throw new ContractError(400, 'invalid_request_id', '缺少有效的 requestId');
    }
    const existing = store.getTradeRequestAnySubject(requestId);
    if (!existing) return { hit: false };
    if (
      existing.subject !== subject
      || existing.operation !== operation
      || (existing.payloadHash !== null && existing.payloadHash !== payloadHash)
    ) {
      throw new ContractError(409, 'request_id_conflict', 'requestId 已被用于不同的参数、操作或会话');
    }
    if (existing.state === 'rejected') {
      const parsed = (() => {
        try { return JSON.parse(existing.responseJson) as { message?: string }; } catch { return null; }
      })();
      throw new ContractError(409, existing.rejectionCode ?? 'precondition_failed', parsed?.message ?? '该 requestId 此前已被拒绝');
    }
    return { hit: true, value: JSON.parse(existing.responseJson) as T };
  }

  function recordRejected(
    requestId: string,
    subject: string,
    operation: string,
    code: TradeRequestRejectionCode,
    message: string,
    payloadHash: string | null = null,
  ): void {
    try {
      store.saveTradeRequest({
        requestId,
        subject,
        operation,
        state: 'rejected',
        rejectionCode: code,
        referenceKind: 'rejected',
        referenceId: requestId,
        payloadHash,
        responseJson: JSON.stringify({ code, message }),
        acceptedAt: now(),
      });
    } catch {
      // 拒绝落盘失败不覆盖原业务错误
    }
  }

  function mapRejectionCode(err: ContractError): TradeRequestRejectionCode {
    if (err.status === 400) return 'invalid_request';
    if (err.status === 403) return 'not_permitted';
    return 'precondition_failed';
  }

  function recordIfDeterministicContractError(
    requestId: string,
    subject: string,
    operation: string,
    payloadHash: string | null,
    err: unknown,
  ): void {
    if (
      err instanceof ContractError
      && err.status >= 400
      && err.status < 500
      && err.status !== 429
      && err.status !== 499
      && err.code !== 'request_id_conflict'
      && err.code !== 'request_reused'
      && err.code !== 'invalid_request_id'
    ) {
      if (store.getTradeRequestAnySubject(requestId) === null) {
        recordRejected(requestId, subject, operation, mapRejectionCode(err), err.message, payloadHash);
      }
    }
  }

  function commitOrBlockLedger<T>(fn: () => T, context: string, uidOrUids?: string | readonly string[]): T {
    try {
      return fn();
    } catch (err) {
      triggerLedgerBlocked(err, context, uidOrUids);
      throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? `${context}：${sanitizeErrorText(err)}`);
    }
  }

  async function runIdempotent<T>(
    requestId: string,
    subject: string,
    operation: string,
    body: unknown,
    work: (payloadHash: string) => Promise<T>,
  ): Promise<T> {
    const payloadHash = hashPayload(operation, body);
    const stored = checkStoredTradeRequest<T>(requestId, subject, operation, payloadHash);
    if (stored.hit) return stored.value;

    const inflight = inFlightRequests.get(requestId);
    if (inflight) {
      if (inflight.subject !== subject || inflight.operation !== operation || inflight.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_id_conflict', '相同 requestId 正在以不同参数执行');
      }
      return (await inflight.promise) as T;
    }

    const promise = (async () => {
      try {
        return await work(payloadHash);
      } catch (err) {
        recordIfDeterministicContractError(requestId, subject, operation, payloadHash, err);
        throw err;
      } finally {
        inFlightRequests.delete(requestId);
      }
    })();
    inFlightRequests.set(requestId, { subject, operation, payloadHash, promise });
    return await promise;
  }

  function trackTask<T>(promise: Promise<T>): Promise<T> {
    runningTasks.add(promise);
    promise.finally(() => runningTasks.delete(promise)).catch(() => undefined);
    return promise;
  }

  function markSingleAccountAttention(params: {
    uid: string;
    accountId: string;
    accountLabel: string;
    accountSource: OkxKoruAccountSource;
    reason: string;
    alertKey: string;
    alertText: string;
    lockRebalanceNyDate?: string;
    jobId?: string;
  }): OkxKoruPosition {
    const ts = now();
    try {
      const ap = getOrCreateAccountPosition(params.uid, params.accountId, params.accountSource);
      ap.position.status = 'attention';
      ap.position.bindingUid = params.uid;
      ap.position.accountSource = ap.position.accountSource ?? params.accountSource;
      ap.position.attentionReason = params.reason;
      ap.position.updatedAt = ts;
      if (params.lockRebalanceNyDate) {
        ap.rebalanceState = {
          lastAutoNyDate: params.lockRebalanceNyDate,
          lastRunAt: ts,
          lastOutcome: 'attention',
          lastMessage: params.reason,
          lastJobId: params.jobId ?? ap.rebalanceState.lastJobId,
        };
      }
      ap.updatedAt = ts;
      store.saveAccountPosition(ap);
    } catch (err) {
      triggerLedgerBlocked(err, `写入账户「${params.accountLabel}」attention 状态失败（原故障：${params.reason}）`, params.uid);
    }
    emitAlert(
      params.alertKey,
      'exdiv-arb-fault',
      params.alertKey,
      params.alertText,
    );
    return store.getLedgerState().position;
  }

  function markJobAndAccountAttention(params: {
    job: OkxKoruJob;
    uid: string;
    accountId: string;
    accountLabel: string;
    accountSource: OkxKoruAccountSource;
    reason: string;
    alertKeySuffix: string;
    lockRebalanceNyDate?: string;
  }): OkxKoruPosition {
    const ts = now();
    params.job.status = 'attention';
    params.job.activeTokenUid = null;
    params.job.currentAccountId = null;
    params.job.currentAccountLabel = null;
    params.job.errorMessage = params.reason;
    params.job.summary = params.reason;
    params.job.finishedAt = ts;
    params.job.updatedAt = ts;

    try {
      store.transaction(() => {
        store.upsertJob(params.job);
        const ap = getOrCreateAccountPosition(params.uid, params.accountId, params.accountSource);
        ap.position.status = 'attention';
        ap.position.bindingUid = params.uid;
        ap.position.accountSource = ap.position.accountSource ?? params.accountSource;
        ap.position.attentionReason = params.reason;
        ap.position.updatedAt = ts;
        if (params.lockRebalanceNyDate) {
          ap.rebalanceState = {
            lastAutoNyDate: params.lockRebalanceNyDate,
            lastRunAt: ts,
            lastOutcome: 'attention',
            lastMessage: params.reason,
            lastJobId: params.job.id,
          };
        }
        ap.updatedAt = ts;
        store.saveAccountPosition(ap);
      });
    } catch (err) {
      triggerLedgerBlocked(err, `写入 attention 状态失败（原故障：${params.reason}）`, params.uid);
    }

    emitAlert(
      `okx-koru-attn:${params.job.id}:${params.alertKeySuffix}`,
      'exdiv-arb-fault',
      `okx-koru:attn:${params.job.id}:${params.alertKeySuffix}`,
      `【除息 OKX 原生故障】任务 ${params.job.id}（${params.job.action}，账户「${params.accountLabel}」）已停止续批并转 attention：${params.reason}`,
    );
    return store.getLedgerState().position;
  }

  function currentL205BusySymbolsForUid(uid: string, ap: OkxKoruAccountPositionRecord | null, blockBlocked: boolean): string[] {
    const busy = new Set<string>();
    const hasOwn = Boolean(
      blockBlocked
      || (ap && (ap.position.status !== 'flat' || !isZero(ap.position.ewyQty) || !isZero(ap.position.koruQty)))
      || (activeJob !== null && (activeJob.bindingUid === uid || (activeJob.participantUids?.includes(uid) ?? false)))
      || listUnresolvedOrdersForUid(uid).length > 0,
    );
    if (hasOwn) {
      busy.add(OKX_EWY_SYMBOL);
      busy.add(OKX_KORU_SYMBOL);
    }
    if (uid && options.checkOkxL205Conflict) {
      try {
        for (const sym of options.checkOkxL205Conflict(uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'open')) {
          busy.add(sym);
        }
      } catch {
        // 状态视图只读读取不抛异常
      }
    }
    return [...busy];
  }

  function buildAccountView(config: OkxKoruConfig): OkxKoruAccountView {
    const ledger = store.getLedgerState();
    const resolved = accounts.tryResolve(config.accountSource);
    const primaryUid = resolved?.uid ?? ledger.position.bindingUid ?? accounts.peekUid(config.accountSource);
    const posMode = (primaryUid ? posModeByUid.get(primaryUid) : undefined) ?? ledger.position.posMode;
    const balance = primaryUid ? (balanceByUid.get(primaryUid) ?? null) : null;
    return accounts.view(config.accountSource, { posMode, balance });
  }

  function buildPoolView(config: OkxKoruConfig, nowMs: number): OkxKoruPoolView {
    const block = isLedgerBlocked();
    const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, nowMs);
    const pastCutoff = nowMs >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE);
    const ewyLotSz = latestEwy.spec?.lotSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].lotSz;
    const koruLotSz = latestKoru.spec?.lotSz ?? OKX_KORU_VERIFIED_SPECS[OKX_KORU_INST_ID].lotSz;

    const { entries: effectiveEntries } = listEffectivePoolAccounts(config);
    const effectivePositions = listEffectiveAccountPositions();
    const posByUid = new Map<string, OkxKoruAccountPositionRecord>();
    for (const ap of effectivePositions) {
      posByUid.set(ap.uid, ap);
    }

    const dedicatedMetaById = new Map(accounts.listDedicatedEntries().map(m => [m.accountId, m]));
    const platformSourcesRaw = accounts.inspectPlatformSources();
    const persistedRows = store.listPoolAccounts();

    // 合并有效池账户与外部删档/退池后仍非空的孤儿持仓账户，确保 L205/attention 永不失明
    interface PoolViewEntry extends EffectivePoolEntry {
      isOrphan: boolean;
    }
    const mergedEntries: PoolViewEntry[] = effectiveEntries.map(e => ({ ...e, isOrphan: false }));
    const seenUids = new Set(effectiveEntries.map(e => e.record.uid));
    for (const ap of effectivePositions) {
      if (seenUids.has(ap.uid)) continue;
      if (ap.position.status === 'flat' && isZero(ap.position.ewyQty) && isZero(ap.position.koruQty)) continue;
      seenUids.add(ap.uid);
      mergedEntries.push({
        isVirtual: true,
        isOrphan: true,
        record: {
          accountId: ap.accountId || `orphan-${ap.uid.slice(-4)}`,
          kind: ap.accountSource,
          uid: ap.uid,
          mainUid: mainUidByUid.get(ap.uid) ?? null,
          label: `${defaultLabelForKind(ap.accountSource)}（未在池）`,
          enabled: false,
          maxEwySharesOverride: null,
          maxKoruSharesOverride: null,
          posMode: posModeByUid.get(ap.uid) ?? ap.position.posMode,
          createdAt: ap.updatedAt,
          updatedAt: ap.updatedAt,
        },
      });
    }

    const { groupByAccountId, hasSharedMainUid } = computeSharedMainUidGroups(
      mergedEntries.map(e => ({
        accountId: e.record.accountId,
        uid: e.record.uid,
        mainUid: e.record.mainUid ?? mainUidByUid.get(e.record.uid) ?? null,
      })),
    );

    const ewyPriceRef = Number(latestEwy.indexPrice ?? latestEwy.bestBid ?? latestEwy.mid ?? 0);
    const koruPriceRef = Number(latestKoru.indexPrice ?? latestKoru.bestBid ?? latestKoru.mid ?? 0);

    let enabledAccountCount = 0;
    let readyAccountCount = 0;
    let cappedAccountCount = 0;
    let attentionAccountCount = 0;

    let totalEwyCapShares = 0;
    let remainingEwyCapShares = 0;
    let totalKoruCapShares = 0;
    let remainingKoruCapShares = 0;

    let equitySum = 0;
    let equityCount = 0;
    let availSum = 0;
    let availCount = 0;
    let imSum = 0;
    let imCount = 0;
    let mmSum = 0;
    let mmCount = 0;
    let minMarginBufferPct: number | null = null;

    const ewyQtys: string[] = [];
    const koruQtys: string[] = [];

    const rows: OkxKoruPoolAccountRow[] = mergedEntries.map(({ record: rec, isVirtual, isOrphan }) => {
      const ap = posByUid.get(rec.uid) ?? null;
      const pos = ap?.position ?? defaultOkxKoruAccountPositionRecord(rec.uid, rec.accountId, rec.kind, nowMs).position;
      const unresolvedCount = listUnresolvedOrdersForUid(rec.uid).length;
      const barriersCount = store.getAccountSettledBarriers(rec.uid).length;
      const hasUncertainOrder = unresolvedCount > 0;

      let resolved: ResolvedOkxAccount | null = null;
      let resolveError: string | null = null;
      try {
        resolved = accounts.resolveEntry({
          accountId: rec.accountId,
          kind: rec.kind,
          expectedUid: rec.uid,
        });
      } catch (err) {
        resolveError = sanitizeErrorText(err);
      }

      const dedicatedMeta = rec.kind === 'dedicated' ? dedicatedMetaById.get(rec.accountId) : undefined;
      const platformMeta = rec.kind === 'native'
        ? platformSourcesRaw.native
        : rec.kind === 'oil'
          ? platformSourcesRaw.oil
          : null;

      const effectiveMaxEwy = effectiveMaxEwyShares(rec, config);
      const effectiveMaxKoru = effectiveMaxKoruShares(rec, config);
      const ewyInflightQty = inflightEwyByUid.get(rec.uid) ?? '0';
      const ewyRemainingCap = computeRemainingShareCap(pos.ewyQty, ewyInflightQty, effectiveMaxEwy, ewyLotSz);
      const koruRemainingCap = computeRemainingShareCap(pos.koruQty, '0', effectiveMaxKoru, koruLotSz);
      const ewyTierStatus = classifyEwyTierStatus(pos.ewyQty, effectiveMaxEwy);

      const bal = balanceByUid.get(rec.uid) ?? null;
      const marginBufferPct = bal?.marginBufferPct ?? computeMarginBufferPct(bal?.equityUsd, bal?.mmUsd);
      const holdingToken = activeJob !== null && activeJob.activeTokenUid === rec.uid;

      let status: OkxKoruPoolAccountStatus;
      if (holdingToken) {
        status = 'active_token';
      } else if (pos.status === 'attention' || hasUncertainOrder) {
        status = 'attention';
      } else if (resolved === null) {
        status = 'unavailable';
      } else if (!rec.enabled) {
        status = 'disabled';
      } else if (isZero(ewyRemainingCap) || isZero(koruRemainingCap)) {
        status = 'capped';
      } else {
        status = 'healthy';
      }

      if (rec.enabled) {
        enabledAccountCount++;
        if (resolved !== null && status !== 'attention') {
          totalEwyCapShares += effectiveMaxEwy;
          remainingEwyCapShares += Number(ewyRemainingCap);
          totalKoruCapShares += effectiveMaxKoru;
          remainingKoruCapShares += Number(koruRemainingCap);
        }
      }
      if (status === 'healthy' || status === 'active_token') {
        readyAccountCount++;
      }
      if (status === 'capped') {
        cappedAccountCount++;
      }
      if (status === 'attention') {
        attentionAccountCount++;
      }

      ewyQtys.push(pos.ewyQty);
      koruQtys.push(pos.koruQty);

      if (bal?.equityUsd !== null && bal?.equityUsd !== undefined && Number.isFinite(Number(bal.equityUsd))) {
        equitySum += Number(bal.equityUsd);
        equityCount++;
      }
      if (bal?.availUsdt !== null && bal?.availUsdt !== undefined && Number.isFinite(Number(bal.availUsdt))) {
        availSum += Number(bal.availUsdt);
        availCount++;
      }
      if (bal?.imUsd !== null && bal?.imUsd !== undefined && Number.isFinite(Number(bal.imUsd))) {
        imSum += Number(bal.imUsd);
        imCount++;
      }
      if (bal?.mmUsd !== null && bal?.mmUsd !== undefined && Number.isFinite(Number(bal.mmUsd))) {
        mmSum += Number(bal.mmUsd);
        mmCount++;
      }
      if (marginBufferPct !== null) {
        minMarginBufferPct = minMarginBufferPct === null
          ? marginBufferPct
          : Math.min(minMarginBufferPct, marginBufferPct);
      }

      const advice = computeRebalanceAdvice({
        config,
        ewy: latestEwy,
        koru: latestKoru,
        position: pos,
        indexFresh: freshness.indexFresh,
        pastCutoff,
      });

      let canRemove = true;
      let removeBlockedReason: string | null = null;
      if (isVirtual) {
        canRemove = false;
        removeBlockedReason = '当前为单账户自动投影视图，尚未作为池成员落库';
      } else if (activeJob !== null) {
        canRemove = false;
        removeBlockedReason = '存在正在运行的任务，禁止移除账户';
      } else if (block.blocked) {
        canRemove = false;
        removeBlockedReason = '账本已锁定（ledgerBlocked），请先核单恢复';
      } else if (pos.status !== 'flat' || !isZero(pos.ewyQty) || !isZero(pos.koruQty)) {
        canRemove = false;
        removeBlockedReason = pos.status === 'attention'
          ? '该账户处于待人工核对（attention）状态，请先核单或交接后再移除'
          : '该账户仍有活跃持仓，请先只减平清后再移除';
      } else if (hasUncertainOrder || barriersCount > 0) {
        canRemove = false;
        removeBlockedReason = '该账户仍有未结清委托或 L234 屏障记录，请先原号核单';
      }

      const accountMode: 'cross' | 'isolated' | null = rec.kind === 'dedicated'
        ? (resolved ? 'cross' : null)
        : (platformMeta?.accountMode ?? null);

      const canEdit = !isOrphan && !rec.accountId.startsWith('orphan-');
      const editBlockedReason = canEdit
        ? null
        : '该账户凭据已失效或被外部移出，仅支持核单/人工交接，不可编辑配置';

      return {
        accountId: rec.accountId,
        label: rec.label,
        kind: rec.kind,
        enabled: rec.enabled,
        status,
        holdingToken,
        uidMasked: maskOkx(rec.uid) ?? '***',
        apiKeyMasked: dedicatedMeta?.apiKeyMasked ?? platformMeta?.apiKeyMasked ?? resolved?.apiKeyMasked ?? null,
        sharedMainUidGroup: groupByAccountId.get(rec.accountId) ?? null,
        accountMode,
        posMode: posModeByUid.get(rec.uid) ?? rec.posMode ?? pos.posMode ?? resolved?.posMode ?? null,
        savedAt: dedicatedMeta?.savedAt ?? platformMeta?.savedAt ?? resolved?.savedAt ?? null,
        maxEwySharesOverride: rec.maxEwySharesOverride,
        maxKoruSharesOverride: rec.maxKoruSharesOverride,
        effectiveMaxEwyShares: effectiveMaxEwy,
        effectiveMaxKoruShares: effectiveMaxKoru,
        ewyInflightQty,
        ewyRemainingCapShares: ewyRemainingCap,
        ewyTierStatus,
        koruRemainingCapShares: koruRemainingCap,
        positionRevision: pos.revision,
        positionStatus: pos.status,
        ewyQty: pos.ewyQty,
        ewyAvgPx: pos.ewyAvgPx,
        koruQty: pos.koruQty,
        koruAvgPx: pos.koruAvgPx,
        driftPct: advice.driftPct,
        deltaEwyShares: advice.deltaEwyShares,
        equityUsd: bal?.equityUsd ?? null,
        availUsdt: bal?.availUsdt ?? null,
        imUsd: bal?.imUsd ?? null,
        mmUsd: bal?.mmUsd ?? null,
        marginBufferPct,
        mgnRatio: bal?.mgnRatio ?? null,
        ewyLeverage: bal?.ewyLeverage ?? null,
        koruLeverage: bal?.koruLeverage ?? null,
        l205BusySymbols: currentL205BusySymbolsForUid(rec.uid, ap, block.blocked),
        hasUncertainOrder,
        attentionReason: pos.attentionReason,
        error: resolveError ?? (rec.kind !== 'dedicated' ? (platformMeta?.error ?? null) : null),
        canEdit,
        editBlockedReason,
        canRemove,
        removeBlockedReason,
      };
    });

    const totalEwyQty = sumDecimalStrings(ewyQtys);
    const totalKoruQty = sumDecimalStrings(koruQtys);
    const totalEwyNotionalUsd = ewyPriceRef > 0 ? round2(Number(totalEwyQty) * ewyPriceRef) : 0;
    const totalKoruNotionalUsd = koruPriceRef > 0 ? round2(Number(totalKoruQty) * koruPriceRef) : 0;
    const totalNotionalUsd = round2(totalEwyNotionalUsd + totalKoruNotionalUsd);

    const totalEquityUsd = equityCount > 0 ? round2(equitySum) : null;
    const totalAvailUsdt = availCount > 0 ? round2(availSum) : null;
    const totalImUsd = imCount > 0 ? round2(imSum) : null;
    const totalMmUsd = mmCount > 0 ? round2(mmSum) : null;
    const effectiveLeverage = totalEquityUsd !== null && totalEquityUsd > 0
      ? round2(totalNotionalUsd / totalEquityUsd)
      : null;

    const ledgerPos = store.getLedgerState().position;
    const poolAdvice = computeRebalanceAdvice({
      config,
      ewy: latestEwy,
      koru: latestKoru,
      position: ledgerPos,
      indexFresh: freshness.indexFresh,
      pastCutoff,
    });

    const pausedByFault = config.poolFaultPolicy === 'pause_all' && attentionAccountCount > 0;
    const pauseReason = pausedByFault
      ? `策略为「任一号异常暂停全池」，当前存在 ${attentionAccountCount} 个待人工核对（attention）账户，已冻结全池新开仓与续批`
      : null;

    const summary: OkxKoruPoolSummary = {
      poolRevision: store.getPoolRevision(),
      totalAccountCount: rows.length,
      enabledAccountCount,
      readyAccountCount,
      cappedAccountCount,
      attentionAccountCount,
      totalEwyQty,
      totalKoruQty,
      totalEwyNotionalUsd,
      totalKoruNotionalUsd,
      totalNotionalUsd,
      totalEwyCapShares: round2(totalEwyCapShares),
      remainingEwyCapShares: round2(remainingEwyCapShares),
      totalKoruCapShares: round2(totalKoruCapShares),
      remainingKoruCapShares: round2(remainingKoruCapShares),
      totalEquityUsd,
      totalAvailUsdt,
      totalImUsd,
      totalMmUsd,
      effectiveLeverage,
      minMarginBufferPct,
      poolDriftPct: poolAdvice.driftPct,
      realizedPnlUsd: ledgerPos.realizedPnlUsd,
      feesUsd: ledgerPos.feesUsd,
      hasSharedMainUid,
    };

    const token: OkxKoruPoolTokenState = {
      holderAccountId: activeJob ? tokenRuntime.holderAccountId : null,
      holderLabel: activeJob ? tokenRuntime.holderLabel : null,
      holderUidMasked: activeJob ? tokenRuntime.holderUidMasked : null,
      jobId: activeJob?.id ?? null,
      action: activeJob?.action ?? null,
      rotationOrder: activeJob ? [...tokenRuntime.rotationOrder] : [],
      currentStepIndex: activeJob ? tokenRuntime.currentStepIndex : 0,
      totalPlannedSteps: activeJob ? tokenRuntime.totalPlannedSteps : 0,
      cooldownUntilMs: activeJob ? tokenRuntime.cooldownUntilMs : null,
      pausedByFault,
      pauseReason,
    };

    // 脱敏剥离 platformSources.native / oil 的原始明文 uid
    const { uid: nativeUid, ...nativePublic } = platformSourcesRaw.native;
    const { uid: oilUid, ...oilPublic } = platformSourcesRaw.oil;

    return {
      faultPolicy: config.poolFaultPolicy,
      summary,
      token,
      accounts: rows,
      platformSources: {
        native: {
          ...nativePublic,
          alreadyInPool: persistedRows.some(r => r.kind === 'native' || (nativeUid !== null && r.uid === nativeUid)),
        },
        oil: {
          ...oilPublic,
          alreadyInPool: persistedRows.some(r => r.kind === 'oil' || (oilUid !== null && r.uid === oilUid)),
        },
      },
    };
  }

  function buildStateView(): OkxKoruStateView {
    const t = now();
    const config = store.getConfig();
    const ledger = store.getLedgerState();
    const block = isLedgerBlocked();
    const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
    const metrics = computeOkxKoruMetrics({
      config,
      ewy: latestEwy,
      koru: latestKoru,
      position: ledger.position,
      now: t,
    });
    const account = buildAccountView(config);
    const pool = buildPoolView(config, t);
    const recentJobs = store.listJobs(30);

    const busySet = new Set<string>();
    for (const row of pool.accounts) {
      for (const sym of row.l205BusySymbols) busySet.add(sym);
    }
    if (ledger.position.status !== 'flat' || activeJob !== null || block.blocked) {
      busySet.add(OKX_EWY_SYMBOL);
      busySet.add(OKX_KORU_SYMBOL);
    }

    return {
      now: t,
      degradedReason: null,
      ledgerBlocked: block.blocked,
      ledgerBlockReason: block.reason,
      config,
      account,
      pool,
      market: {
        ewy: latestEwy,
        koru: latestKoru,
        fresh: freshness.fresh,
        indexFresh: freshness.indexFresh,
        staleReason: freshness.staleReason,
        metrics,
      },
      position: maskPositionForView(ledger.position),
      activeJob: activeJob ? maskJobForView(activeJob) : null,
      recentJobs: recentJobs.map(maskJobForView),
      rebalanceState: ledger.rebalanceState,
      l205BusySymbols: [...busySet],
    };
  }

  async function refreshMarketInternal(signal: AbortSignal): Promise<{ ewy: OkxKoruLegQuote; koru: OkxKoruLegQuote }> {
    const res = await market.fetchAll(signal);
    latestEwy = res.ewy;
    latestKoru = res.koru;
    return res;
  }

  async function refreshSingleAccountSummaryBestEffort(resolved: ResolvedOkxAccount, signal: AbortSignal): Promise<void> {
    try {
      const [cfg, bal, lev] = await Promise.all([
        client.readAccountConfig(resolved.credentials, signal),
        client.readBalance(resolved.credentials, signal),
        client.readLeverageInfo(resolved.credentials, signal),
      ]);
      posModeByUid.set(cfg.uid, cfg.posMode);
      if (cfg.mainUid) mainUidByUid.set(cfg.uid, cfg.mainUid);
      balanceByUid.set(cfg.uid, {
        equityUsd: bal.equityUsd,
        availUsdt: bal.availUsdt,
        imUsd: bal.imUsd,
        mmUsd: bal.mmUsd,
        mgnRatio: bal.mgnRatio,
        marginBufferPct: computeMarginBufferPct(bal.equityUsd, bal.mmUsd),
        ewyLeverage: lev.ewyLeverage,
        koruLeverage: lev.koruLeverage,
        fetchedAt: now(),
      });
    } catch {
      // 公开行情刷新不被单户私有余额拉取失败阻断
    }
  }

  async function fetchFreshIndexForHedge(
    config: OkxKoruConfig,
    signal: AbortSignal,
  ): Promise<{ ewyIdx: string; koruIdx: string; koruBestBid: string } | null> {
    for (let attempt = 0; attempt < MAX_INDEX_REFRESH_RETRIES; attempt++) {
      await refreshMarketInternal(signal);
      const fresh = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
      if (
        fresh.fresh
        && fresh.indexFresh
        && latestEwy.indexPrice
        && latestKoru.indexPrice
        && latestKoru.bestBid
      ) {
        return {
          ewyIdx: latestEwy.indexPrice,
          koruIdx: latestKoru.indexPrice,
          koruBestBid: latestKoru.bestBid,
        };
      }
      if (attempt + 1 < MAX_INDEX_REFRESH_RETRIES) {
        await sleep(Math.min(250, pendingLagRetryDelayMs), signal);
      }
    }
    return null;
  }

  function validateConfigUpdate(current: OkxKoruConfig, rawPatch: unknown): OkxKoruConfig {
    if (!isObject(rawPatch)) {
      throw new ContractError(400, 'invalid_config', 'config 必须为对象');
    }
    for (const key of Object.keys(rawPatch)) {
      if (!ALLOWED_CONFIG_KEYS.has(key)) {
        throw new ContractError(400, 'unknown_field', `不支持的配置字段：${key.slice(0, 40)}`);
      }
    }
    const next: OkxKoruConfig = { ...current };

    if (rawPatch.accountSource !== undefined) {
      if (rawPatch.accountSource !== 'dedicated' && rawPatch.accountSource !== 'native' && rawPatch.accountSource !== 'oil') {
        throw new ContractError(400, 'invalid_config', 'accountSource 须为 dedicated、native 或 oil');
      }
      if (rawPatch.accountSource !== current.accountSource && hasActivePositionOrJob()) {
        throw new ContractError(409, 'account_busy', '存在活跃持仓或未结束任务，禁止切换 OKX 账户来源');
      }
      next.accountSource = rawPatch.accountSource;
    }

    if (rawPatch.poolFaultPolicy !== undefined) {
      if (rawPatch.poolFaultPolicy !== 'pause_all' && rawPatch.poolFaultPolicy !== 'isolate_faulty') {
        throw new ContractError(400, 'invalid_config', 'poolFaultPolicy 须为 pause_all 或 isolate_faulty');
      }
      next.poolFaultPolicy = rawPatch.poolFaultPolicy;
    }

    if (rawPatch.rebalanceBlockAboveTierLine !== undefined) {
      if (typeof rawPatch.rebalanceBlockAboveTierLine !== 'boolean') {
        throw new ContractError(400, 'invalid_config', 'rebalanceBlockAboveTierLine 须为布尔值');
      }
      next.rebalanceBlockAboveTierLine = rawPatch.rebalanceBlockAboveTierLine;
    }

    type OkxKoruNumericConfigKey = {
      [K in keyof OkxKoruConfig]: OkxKoruConfig[K] extends number ? K : never;
    }[keyof OkxKoruConfig];

    const numField = (key: OkxKoruNumericConfigKey, min: number, max: number, integer = false): void => {
      const val = rawPatch[key];
      if (val === undefined) return;
      if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max || (integer && !Number.isInteger(val))) {
        throw new ContractError(400, 'invalid_config', `${String(key)} 须在 ${min}–${max} 之间${integer ? '的整数' : ''}`);
      }
      next[key] = val;
    };

    const nullableNumField = (
      key: 'maxEntryBasisKoruBp' | 'maxDailyFundingKoruBp',
      min: number,
      max: number,
    ): void => {
      const val = rawPatch[key];
      if (val === undefined) return;
      if (val === null) {
        next[key] = null;
        return;
      }
      if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
        throw new ContractError(400, 'invalid_config', `${String(key)} 须为 null 或在 ${min}–${max} 之间`);
      }
      next[key] = val;
    };

    numField('makerFeeBp', -5, 50);
    numField('takerFeeBp', 0, 100);
    numField('defaultTotalNotionalUsd', 100, 10_000_000);
    numField('defaultSliceEwyNotionalUsd', 50, 5_000_000);
    numField('maxTotalNotionalUsd', 100, 20_000_000);
    numField('slippageBp', 1, 500);
    numField('maxQuoteAgeMs', 1_000, 120_000, true);
    numField('maxPairSkewMs', 500, 60_000, true);
    numField('maxChaseTicks', 0, 50, true);
    numField('maxRepostsPerSlice', 0, 50, true);
    numField('makerOrderTimeoutMs', 500, 120_000, true);
    numField('sliceIntervalSec', 0, 300);
    if (rawPatch.autoRebalanceEnabled !== undefined) {
      if (typeof rawPatch.autoRebalanceEnabled !== 'boolean') {
        throw new ContractError(400, 'invalid_config', 'autoRebalanceEnabled 须为布尔值');
      }
      next.autoRebalanceEnabled = rawPatch.autoRebalanceEnabled;
    }
    numField('rebalanceWindowStartBeforeCloseMin', 2, 180, true);
    numField('rebalanceWindowEndBeforeCloseMin', 0, 60, true);
    numField('rebalanceMinDriftPct', 0.1, 20);
    numField('rebalanceMinDeltaUsd', 10, 100_000);
    numField('rebalanceForceDeltaUsd', 50, 500_000);
    numField('rebalanceMaxOrderNotionalUsd', 50, 500_000);
    numField('rebalanceMaxSlicesPerRound', 1, 50, true);
    numField('rebalanceMaxEwyNotionalUsd', 0, 20_000_000);
    numField('rebalanceMaxEwyMultiplierOfBase', 1.0, 5.0);
    numField('rebalanceMinAvailableMarginUsd', 0, 10_000_000);
    numField('rebalancePauseAddAboveDiscountRealizedPct', 0, 100);
    numField('rebalancePauseAddAboveDailyFundingBp', 0, 1_000);
    numField('rebalanceMismatchTolerancePct', 0.1, 20);
    numField('defaultMaxEwySharesPerAccount', 1, 50_000);
    numField('defaultMaxKoruSharesPerAccount', 1, 500_000);
    numField('minAccountAvailMarginUsd', 0, 10_000_000);
    numField('minMarginRatioAlarm', 0, 1_000);
    nullableNumField('maxEntryBasisKoruBp', -10_000, 10_000);
    nullableNumField('maxDailyFundingKoruBp', -10_000, 10_000);

    if (next.defaultTotalNotionalUsd > next.maxTotalNotionalUsd) {
      throw new ContractError(400, 'invalid_config', '默认总名义额不能超过最大总名义额上限');
    }
    if (next.rebalanceWindowStartBeforeCloseMin <= next.rebalanceWindowEndBeforeCloseMin) {
      throw new ContractError(400, 'invalid_config', '收盘调仓开启时间必须早于关闭时间（start > end）');
    }
    if (next.rebalanceForceDeltaUsd < next.rebalanceMinDeltaUsd) {
      throw new ContractError(400, 'invalid_config', '强触发金额阈值不能小于死区最小金额');
    }

    next.revision = current.revision + 1;
    next.updatedAt = now();
    return next;
  }

  /**
   * 为单账户修复/核单/交接解析目标账户：
   * - 传入 accountId 时严格匹配（查无抛 409 account_not_found）；
   * - 省略时若仅有 1 个账户或仅有唯一 attention 账户自动定位，多号歧义抛 400 account_id_required。
   */
  function resolveSingleTargetAccount(
    rawAccountId: unknown,
    config: OkxKoruConfig,
  ): { accountId: string; label: string; kind: OkxKoruAccountSource; uid: string } {
    const requestedId = typeof rawAccountId === 'string' && rawAccountId.trim().length > 0
      ? rawAccountId.trim()
      : null;
    if (rawAccountId !== undefined && rawAccountId !== null && typeof rawAccountId !== 'string') {
      throw new ContractError(400, 'invalid_body', 'accountId 须为字符串');
    }

    const { entries } = listEffectivePoolAccounts(config);
    const positions = listEffectiveAccountPositions();
    const candidates = new Map<string, { accountId: string; label: string; kind: OkxKoruAccountSource; uid: string }>();

    for (const { record: rec } of entries) {
      candidates.set(rec.uid, {
        accountId: rec.accountId,
        label: rec.label,
        kind: rec.kind,
        uid: rec.uid,
      });
    }
    for (const ap of positions) {
      if (candidates.has(ap.uid)) continue;
      if (ap.position.status === 'flat' && isZero(ap.position.ewyQty) && isZero(ap.position.koruQty)) continue;
      candidates.set(ap.uid, {
        accountId: ap.accountId,
        label: defaultLabelForKind(ap.accountSource),
        kind: ap.accountSource,
        uid: ap.uid,
      });
    }

    if (requestedId !== null) {
      for (const c of candidates.values()) {
        if (c.accountId === requestedId) return c;
      }
      const persisted = store.getPoolAccount(requestedId);
      if (persisted) {
        return {
          accountId: persisted.accountId,
          label: persisted.label,
          kind: persisted.kind,
          uid: persisted.uid,
        };
      }
      throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${requestedId}`);
    }

    const list = [...candidates.values()];
    // 若仅有 1 个账户，直接定位（100% 兼容一期单账户行为）
    if (list.length === 1) {
      return list[0]!;
    }
    if (list.length > 1) {
      const attentionList = list.filter(c => {
        const ap = getEffectiveAccountPosition(c.uid);
        return ap?.position.status === 'attention' || listUnresolvedOrdersForUid(c.uid).length > 0;
      });
      if (attentionList.length === 1) {
        return attentionList[0]!;
      }
      throw new ContractError(
        400,
        'account_id_required',
        '多账户池模式下存在多个账户，请明确指定目标 accountId 后再执行核单/修复/交接',
      );
    }

    // 空池兼容回退：按一期 config.accountSource 解析
    const resolved = accounts.resolve(config.accountSource);
    return {
      accountId: resolved.accountId ?? (config.accountSource === 'native' ? SLOT_NATIVE_ID : config.accountSource === 'oil' ? SLOT_OIL_ID : DEFAULT_DEDICATED_ID),
      label: resolved.label ?? defaultLabelForKind(config.accountSource),
      kind: resolved.source,
      uid: resolved.uid,
    };
  }

  /** 为单账户解析并核验实盘凭据（B-P1-5：跨 UID 一律映射为 409 uid_mismatch）。 */
  function resolveTargetCredentialsStrictUid(target: {
    accountId: string;
    label: string;
    kind: OkxKoruAccountSource;
    uid: string;
  }): ResolvedOkxAccount {
    let resolved: ResolvedOkxAccount;
    try {
      resolved = accounts.resolveEntry({
        accountId: target.accountId,
        kind: target.kind,
      });
    } catch (err) {
      if (err instanceof ContractError && err.code === 'okx_account_changed') {
        throw new ContractError(409, 'uid_mismatch', `账户「${target.label}」凭据对应的真实 UID 已变更，拒绝跨账户操作`);
      }
      throw err;
    }
    if (resolved.uid !== target.uid) {
      throw new ContractError(409, 'uid_mismatch', `账户「${target.label}」当前凭据 UID 与持仓归属 UID 不一致，拒绝跨账户核单/交接`);
    }
    return resolved;
  }

  /** 评估单账户美股收盘 1:3 调仓计划（含远端实仓容差核对、非对称 L084 护栏与 950 股第 2 档红线保护）。 */
  async function evaluateAccountRebalancePlan(params: {
    config: OkxKoruConfig;
    account: OkxKoruPoolAccountRecord;
    resolved: ResolvedOkxAccount;
    signal: AbortSignal;
    auto: boolean;
  }): Promise<AccountRebalanceEvalResult> {
    const { config, account, resolved, signal, auto } = params;
    const ap = getEffectiveAccountPosition(account.uid);
    const pos = ap?.position ?? defaultOkxKoruAccountPositionRecord(account.uid, account.accountId, account.kind, now()).position;
    const effMaxEwy = effectiveMaxEwyShares(account, config);
    const uidMasked = maskOkx(account.uid) ?? '***';

    if (pos.status !== 'open' || isZero(pos.koruQty)) {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_hold',
        status: 409,
        code: 'no_open_position',
        message: `账户「${account.label}」当前无活跃 KORU/EWY 持仓，无法调仓`,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
      };
    }

    const t = now();
    const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
    const metrics = computeOkxKoruMetrics({ config, ewy: latestEwy, koru: latestKoru, position: pos, now: t });
    const nyDate = metrics.nyClose.nyDate;

    if (!freshness.indexFresh || !latestEwy.indexPrice || !latestKoru.indexPrice || !latestEwy.bestBid || !latestEwy.bestAsk) {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_index',
        status: 409,
        code: 'index_stale',
        message: freshness.staleReason ?? '双腿新鲜指数价或盘口不可用，拒绝调仓',
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
      };
    }

    if (auto && metrics.pastCutoff) {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_cutoff',
        status: 409,
        code: 'past_cutoff',
        message: '已过 2026-12-29 09:00 UTC+8 除息切价时刻，自动调仓已门控关闭',
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
      };
    }

    const advice = metrics.rebalanceAdvice;
    if (advice.action === 'hold' || advice.action === 'no_position') {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_hold',
        status: 409,
        code: 'rebalance_hold',
        message: advice.reason,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
      };
    }
    if (advice.action === 'past_cutoff') {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_cutoff',
        status: 409,
        code: 'past_cutoff',
        message: advice.reason,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
      };
    }
    if (advice.action === 'index_unavailable') {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_index',
        status: 409,
        code: 'index_stale',
        message: advice.reason,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
      };
    }

    const direction = advice.action;
    // 停用账户禁止加多调仓，仍允许 L084 只减调仓
    if (!account.enabled && direction === 'add_long_ewy') {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_hold',
        status: 409,
        code: 'account_disabled',
        message: `账户「${account.label}」已停用，禁止加多调仓（减多只减不受影响）`,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
        direction,
      };
    }

    const ewyIdx = latestEwy.indexPrice;
    const koruIdx = latestKoru.indexPrice;
    const ewyLotSz = latestEwy.spec?.lotSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].lotSz;
    const ewyMinSz = latestEwy.spec?.minSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].minSz;
    const ewyTickSz = latestEwy.spec?.tickSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].tickSz;

    let remote;
    try {
      remote = await runner.preflightRemoteState(resolved, signal, {
        allowRemotePosition: true,
        expectedUid: pos.bindingUid ?? account.uid,
      });
    } catch (err) {
      const code = err instanceof ContractError ? err.code : 'remote_read_failed';
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: code === 'foreign_open_order' ? 'attention' : 'failed',
        status: err instanceof ContractError ? err.status : 502,
        code,
        message: sanitizeErrorText(err),
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
        direction,
      };
    }

    const localEwyNum = Number(pos.ewyQty);
    const remoteEwyNum = Number(remote.remoteEwyLong);
    const localKoruNum = Number(pos.koruQty);
    const remoteKoruNum = Number(remote.remoteKoruShort);
    const ewyDiffPct = Math.max(localEwyNum, remoteEwyNum) > 0
      ? (Math.abs(localEwyNum - remoteEwyNum) / Math.max(localEwyNum, remoteEwyNum)) * 100
      : 0;
    const koruDiffPct = Math.max(localKoruNum, remoteKoruNum) > 0
      ? (Math.abs(localKoruNum - remoteKoruNum) / Math.max(localKoruNum, remoteKoruNum)) * 100
      : 0;

    if (ewyDiffPct > config.rebalanceMismatchTolerancePct || koruDiffPct > config.rebalanceMismatchTolerancePct) {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'blocked_mismatch',
        status: 409,
        code: 'position_mismatch',
        message: `账户「${account.label}」远端实仓与本地台账差异超限（EWY 偏离 ${round2(ewyDiffPct)}%，KORU 偏离 ${round2(koruDiffPct)}%，容差 ${config.rebalanceMismatchTolerancePct}%），已转待核对不自动下单`,
        markAttention: true,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
        direction,
      };
    }

    const targetUsd = advice.targetEwyIndexNotionalUsd!;
    const currentUsd = advice.currentEwyIndexNotionalUsd!;
    let plannedAbsUsd = Math.abs(advice.deltaEwyUsd!);
    let cappedByGuard = false;
    const guardNotes: string[] = [];
    const warnings: string[] = [];

    if (direction === 'add_long_ewy') {
      if (metrics.pastCutoff) {
        return {
          ok: false,
          accountId: account.accountId,
          label: account.label,
          uid: account.uid,
          uidMasked,
          outcome: 'skipped_cutoff',
          status: 409,
          code: 'past_cutoff',
          message: '已过 2026-12-29 09:00 UTC+8 切价时刻，禁止加多调仓',
          currentEwyQty: pos.ewyQty,
          effectiveMaxEwyShares: effMaxEwy,
          direction,
        };
      }
      const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL], 'rebalance') ?? [];
      if (conflicts.length > 0) {
        return {
          ok: false,
          accountId: account.accountId,
          label: account.label,
          uid: account.uid,
          uidMasked,
          outcome: 'blocked_l205',
          status: 409,
          code: 'l205_conflict',
          message: `账户「${account.label}」L205 跨模块冲突阻断 EWY 加多调仓：${conflicts.join('、')}`,
          currentEwyQty: pos.ewyQty,
          effectiveMaxEwyShares: effMaxEwy,
          direction,
        };
      }
      const absCap = config.rebalanceMaxEwyNotionalUsd > 0 ? config.rebalanceMaxEwyNotionalUsd : Infinity;
      const multCap = pos.initialEwyNotionalUsd > 0
        ? pos.initialEwyNotionalUsd * config.rebalanceMaxEwyMultiplierOfBase
        : Infinity;
      const effectiveCap = Math.min(absCap, multCap);
      if (Number.isFinite(effectiveCap)) {
        const headroom = effectiveCap - currentUsd;
        if (headroom <= 0) {
          return {
            ok: false,
            accountId: account.accountId,
            label: account.label,
            uid: account.uid,
            uidMasked,
            outcome: 'blocked_cap',
            status: 409,
            code: 'rebalance_blocked_cap',
            message: `账户「${account.label}」当前 EWY 名义额 $${round2(currentUsd)} 已达加多封顶 $${round2(effectiveCap)}`,
            currentEwyQty: pos.ewyQty,
            effectiveMaxEwyShares: effMaxEwy,
            direction,
          };
        }
        if (plannedAbsUsd > headroom) {
          plannedAbsUsd = headroom;
          cappedByGuard = true;
          guardNotes.push(`受 EWY 上限 $${round2(effectiveCap)} 限制，本轮裁剪至 $${round2(plannedAbsUsd)}`);
        }
      }

      const bal = await client.readBalance(resolved.credentials, signal);
      const prevBal = balanceByUid.get(resolved.uid);
      balanceByUid.set(resolved.uid, {
        equityUsd: bal.equityUsd,
        availUsdt: bal.availUsdt,
        imUsd: bal.imUsd,
        mmUsd: bal.mmUsd,
        mgnRatio: bal.mgnRatio,
        marginBufferPct: computeMarginBufferPct(bal.equityUsd, bal.mmUsd),
        ewyLeverage: prevBal?.ewyLeverage ?? null,
        koruLeverage: prevBal?.koruLeverage ?? null,
        fetchedAt: now(),
      });
      const availNum = bal.availUsdt !== null ? Number(bal.availUsdt) : null;
      if (availNum === null || !Number.isFinite(availNum) || availNum < config.rebalanceMinAvailableMarginUsd) {
        return {
          ok: false,
          accountId: account.accountId,
          label: account.label,
          uid: account.uid,
          uidMasked,
          outcome: 'blocked_margin',
          status: 409,
          code: 'rebalance_blocked_margin',
          message: `账户「${account.label}」OKX 全仓可用 USDT（${bal.availUsdt ?? '未知'}）低于底线 $${config.rebalanceMinAvailableMarginUsd}，暂停加多调仓`,
          currentEwyQty: pos.ewyQty,
          effectiveMaxEwyShares: effMaxEwy,
          direction,
        };
      }

      if (
        config.rebalancePauseAddAboveDailyFundingBp > 0
        && metrics.dailyNetFundingKoruBp !== null
        && metrics.dailyNetFundingKoruBp >= config.rebalancePauseAddAboveDailyFundingBp
      ) {
        const msg = `组合日化净资金费 ${metrics.dailyNetFundingKoruBp} bp 已达阈值 ${config.rebalancePauseAddAboveDailyFundingBp} bp，暂停加多调仓`;
        if (auto) {
          return {
            ok: false,
            accountId: account.accountId,
            label: account.label,
            uid: account.uid,
            uidMasked,
            outcome: 'blocked_funding',
            status: 409,
            code: 'rebalance_blocked_funding',
            message: msg,
            currentEwyQty: pos.ewyQty,
            effectiveMaxEwyShares: effMaxEwy,
            direction,
          };
        }
        warnings.push(msg);
      }

      if (config.rebalancePauseAddAboveDiscountRealizedPct > 0 && options.getDiscountRealizedPct) {
        const discountPct = options.getDiscountRealizedPct();
        if (
          discountPct !== null
          && Number.isFinite(discountPct)
          && discountPct >= config.rebalancePauseAddAboveDiscountRealizedPct
        ) {
          const msg = `KORU 贴水兑现进度 ${round2(discountPct)}% 已达阈值 ${config.rebalancePauseAddAboveDiscountRealizedPct}%，暂停加多调仓`;
          if (auto) {
            return {
              ok: false,
              accountId: account.accountId,
              label: account.label,
              uid: account.uid,
              uidMasked,
              outcome: 'blocked_discount',
              status: 409,
              code: 'rebalance_blocked_discount',
              message: msg,
              currentEwyQty: pos.ewyQty,
              effectiveMaxEwyShares: effMaxEwy,
              direction,
            };
          }
          warnings.push(msg);
        }
      }
    } else {
      guardNotes.push('减多方向按 L084 豁免名义上限、贴水、资金费与切价门控');
      if (metrics.pastCutoff) {
        warnings.push('已过 2026-12-29 09:00 UTC+8 切价时刻，仅放行只减仓调仓（L084）');
      }
    }

    const roundCapUsd = config.rebalanceMaxOrderNotionalUsd * config.rebalanceMaxSlicesPerRound;
    if (plannedAbsUsd > roundCapUsd) {
      plannedAbsUsd = roundCapUsd;
      cappedByGuard = true;
      guardNotes.push(`受单轮拆单上限 $${round2(roundCapUsd)} 限制，分轮执行`);
    }

    let deltaQty = divFloorToStep(numberToDecimal(plannedAbsUsd), ewyIdx, ewyLotSz);
    if (direction === 'reduce_long_ewy') {
      const maxReducible = decMin(pos.ewyQty, remote.remoteEwyLong);
      if (cmp(deltaQty, maxReducible) > 0) {
        deltaQty = floorToStep(maxReducible, ewyLotSz);
        cappedByGuard = true;
      }
    }

    if (cmp(deltaQty, ewyMinSz) < 0) {
      return {
        ok: false,
        accountId: account.accountId,
        label: account.label,
        uid: account.uid,
        uidMasked,
        outcome: 'skipped_hold',
        status: 409,
        code: 'rebalance_qty_too_small',
        message: `账户「${account.label}」折算待调 EWY 股数 ${deltaQty} 小于最小下单量 ${ewyMinSz}`,
        currentEwyQty: pos.ewyQty,
        effectiveMaxEwyShares: effMaxEwy,
        direction,
      };
    }

    // 950 股第 2 档 40× 跨档红线精确护栏（仅作用于加多方向）
    let cappedByTier950 = false;
    let tierCrossBlocked = false;
    let tierCrossRequiresConfirm = false;
    let tierCrossAccount: OkxKoruTierCrossAccount | null = null;
    let emitTier950FaultAlert = false;

    if (direction === 'add_long_ewy') {
      const tierCheck = evaluateTier950ForAddRebalance({
        accountId: account.accountId,
        label: account.label,
        currentEwyQty: pos.ewyQty,
        proposedDeltaEwyQty: deltaQty,
        ewyLotSz,
        ewyMinSz,
        auto,
        blockAboveTierLine: config.rebalanceBlockAboveTierLine,
      });
      if (tierCheck.kind === 'blocked') {
        return {
          ok: false,
          accountId: account.accountId,
          label: account.label,
          uid: account.uid,
          uidMasked,
          outcome: 'blocked_cap',
          status: 409,
          code: 'tier_950_cross_blocked',
          message: tierCheck.message,
          emitTier950FaultAlert: true,
          tierCrossAccount: tierCheck.tierCrossAccount,
          currentEwyQty: pos.ewyQty,
          effectiveMaxEwyShares: effMaxEwy,
          direction,
        };
      }
      if (tierCheck.kind === 'capped') {
        deltaQty = tierCheck.finalDeltaEwyQty;
        cappedByTier950 = true;
        cappedByGuard = true;
        tierCrossBlocked = true;
        tierCrossAccount = tierCheck.tierCrossAccount;
        emitTier950FaultAlert = true;
        guardNotes.push(tierCheck.note);
        warnings.push(tierCheck.note);
      } else if (tierCheck.kind === 'requires_confirm') {
        tierCrossRequiresConfirm = true;
        tierCrossAccount = tierCheck.tierCrossAccount;
        warnings.push(tierCheck.warning);
      }
    }

    const finalAbsUsd = round2(Number(deltaQty) * Number(ewyIdx));
    const plannedSlices = Math.min(
      config.rebalanceMaxSlicesPerRound,
      Math.max(1, Math.ceil(finalAbsUsd / config.rebalanceMaxOrderNotionalUsd)),
    );
    const side: 'buy' | 'sell' = direction === 'add_long_ewy' ? 'buy' : 'sell';
    const refPx = side === 'buy' ? latestEwy.bestAsk : latestEwy.bestBid;
    const limitPx = computeIocLimitPx(side, refPx, config.slippageBp, ewyTickSz);

    return {
      ok: true,
      accountId: account.accountId,
      label: account.label,
      uid: account.uid,
      mainUid: remote.mainUid ?? account.mainUid ?? resolved.mainUid ?? mainUidByUid.get(account.uid) ?? null,
      uidMasked,
      kind: account.kind,
      resolved,
      expectedPositionRevision: pos.revision,
      nyDate,
      direction,
      posMode: remote.posMode,
      ewyIndexPx: ewyIdx,
      koruIndexPx: koruIdx,
      currentEwyQty: pos.ewyQty,
      effectiveMaxEwyShares: effMaxEwy,
      targetEwyIndexNotionalUsd: targetUsd,
      currentEwyIndexNotionalUsd: currentUsd,
      deltaEwyUsd: direction === 'add_long_ewy' ? finalAbsUsd : -finalAbsUsd,
      deltaEwyQty: deltaQty,
      plannedSlices,
      limitPx,
      cappedByGuard,
      cappedByTier950,
      tierCrossBlocked,
      tierCrossRequiresConfirm,
      tierCrossAccount,
      emitTier950FaultAlert,
      guardNotes,
      warnings,
      ewySpecLotSz: ewyLotSz,
      ewySpecMinSz: ewyMinSz,
      ewySpecTickSz: ewyTickSz,
    };
  }

  /**
   * 串行执行池级或单号美股收盘 EWY 单腿调仓（强制先全量减多并 L234 零挂单核清，再全量加多，防跨子账户 SMP）。
   */
  async function runPoolRebalanceExecution(params: {
    requestId: string;
    subject: string;
    payloadHash: string | null;
    auto: boolean;
    nyDate: string;
    plans: readonly AccountRebalanceEvalOk[];
    ordType: 'ioc' | 'post_only';
    config: OkxKoruConfig;
    expectedConfigRevision?: number;
    expectedPoolRevision?: number;
    scope: 'pool' | 'account';
    targetAccountId: string | null;
    targetAccountLabel: string | null;
    recordTradeRequest: boolean;
  }): Promise<{ job: OkxKoruJob; position: OkxKoruPosition; outcome: OkxKoruRebalanceOutcome } | null> {
    const {
      requestId,
      subject,
      payloadHash,
      auto,
      nyDate,
      ordType,
      config,
      expectedConfigRevision,
      expectedPoolRevision,
      scope,
      targetAccountId,
      targetAccountLabel,
      recordTradeRequest,
    } = params;

    // SMP 防护：严格排序「减多在前、加多在后」
    const orderedPlans = orderRebalancePlansForSmp(params.plans);
    const uids = orderedPlans.map(p => p.uid);
    const uidLock = await accounts.acquireUidLocks(uids);
    const quotaReleases: (() => void)[] = [];
    let jobActivated = false;

    try {
      // B-P1-2：拿锁后立即在 try/finally 内复核配置、池版本、全局 ledgerBlocked 与每号持仓 revision
      if (engineStopping) {
        if (auto) return null;
        throw new ContractError(409, 'engine_stopping', '引擎正在停机，中止调仓');
      }
      if (activeJob !== null) {
        if (auto) return null;
        throw new ContractError(409, 'job_in_progress', '已有在途任务执行中，中止调仓');
      }

      const latestConfig = store.getConfig();
      const initialLedger = store.getLedgerState();
      if (memoryLedgerBlocked || initialLedger.ledgerBlocked) {
        if (auto) return null;
        throw new ContractError(
          409,
          'ledger_blocked',
          `账本已锁定禁止调仓：${memoryLedgerBlockReason ?? initialLedger.ledgerBlockReason ?? ''}`,
        );
      }
      if (expectedPoolRevision !== undefined && store.getPoolRevision() !== expectedPoolRevision) {
        if (auto) return null;
        throw new ContractError(409, 'preview_stale', '调仓规划期间账户池已变更，中止调仓且零发单');
      }
      if (auto) {
        if (!latestConfig.autoRebalanceEnabled || latestConfig.revision !== config.revision) {
          return null;
        }
      } else if (expectedConfigRevision !== undefined && latestConfig.revision !== expectedConfigRevision) {
        throw new ContractError(409, 'preview_stale', '调仓规划期间配置已变更，请重新预演');
      }

      // 逐号复核持仓版本、open 状态、pause_all 故障策略、自动调仓同日去重与 L205 冲突
      const pauseAddByFault = latestConfig.poolFaultPolicy === 'pause_all' && hasAnyAttentionAccountInPool();
      const validPlans: AccountRebalanceEvalOk[] = [];
      for (const plan of orderedPlans) {
        if (pauseAddByFault && plan.direction === 'add_long_ewy') {
          if (auto) continue;
          throw new ContractError(
            409,
            'pool_paused_by_fault',
            '账户池存在待人工核对（attention）账户且故障策略为 pause_all，已拦截加多调仓（仅放行 L084 只减调仓）',
          );
        }
        const curAp = getEffectiveAccountPosition(plan.uid);
        if (!curAp || curAp.position.status !== 'open' || isZero(curAp.position.koruQty)) {
          if (auto) continue;
          throw new ContractError(409, 'no_open_position', `账户「${plan.label}」持仓已平仓或进入非 open 状态，中止调仓且零发单`);
        }
        if (curAp.position.revision !== plan.expectedPositionRevision) {
          if (auto) continue;
          throw new ContractError(409, 'preview_stale', `账户「${plan.label}」持仓版本已变更，中止调仓且零发单`);
        }
        if (curAp.position.bindingUid && curAp.position.bindingUid !== plan.uid) {
          if (auto) continue;
          throw new ContractError(409, 'uid_mismatch', `账户「${plan.label}」UID 与持仓归属不一致，中止调仓`);
        }
        if (auto && curAp.rebalanceState.lastAutoNyDate === nyDate) {
          continue;
        }

        const l205Action = plan.direction === 'add_long_ewy' ? 'rebalance' : 'close';
        const l205Conflicts = options.checkOkxL205Conflict?.(plan.uid, [OKX_EWY_SYMBOL], l205Action) ?? [];
        if (l205Conflicts.length > 0) {
          const msg = `账户「${plan.label}」L205 跨模块冲突阻断 EWY 调仓：${l205Conflicts.join('、')}`;
          if (auto) {
            curAp.rebalanceState = {
              ...curAp.rebalanceState,
              lastRunAt: now(),
              lastOutcome: 'blocked_l205',
              lastMessage: msg,
            };
            curAp.updatedAt = now();
            try { store.saveAccountPosition(curAp); } catch { /* ignore */ }
            continue;
          }
          throw new ContractError(409, 'l205_conflict', msg);
        }

        if (plan.direction === 'add_long_ewy' && options.checkL205Quota) {
          const rel = options.checkL205Quota({
            venue: 'okx',
            accountKey: `okx:${plan.uid}`,
            symbol: OKX_EWY_SYMBOL,
            action: 'rebalance_add',
            additionalNotionalUsd: round2(Number(plan.deltaEwyQty) * Number(plan.ewyIndexPx)),
          });
          if (typeof rel === 'function') quotaReleases.push(rel);
        }
        validPlans.push(plan);
      }

      if (validPlans.length === 0) {
        return null;
      }

      const jobHex14 = randomBytes(7).toString('hex');
      const jobId = `okj-${jobHex14}`;
      const startTs = now();
      const totalTargetDeltaEwy = sumDecimalStrings(validPlans.map(p => p.deltaEwyQty));
      const totalPlannedSlices = validPlans.reduce((acc, p) => acc + p.plannedSlices, 0);
      const firstPlan = validPlans[0]!;
      const firstAp = getEffectiveAccountPosition(firstPlan.uid);

      const job: OkxKoruJob = {
        id: jobId,
        requestId,
        action: 'rebalance',
        status: 'running',
        bindingUid: firstPlan.uid,
        scope,
        targetAccountId,
        targetAccountLabel,
        participatingAccountCount: validPlans.length,
        participantUids: validPlans.map(p => p.uid),
        activeTokenUid: null,
        currentAccountId: null,
        currentAccountLabel: null,
        totalTargetEwyQty: totalTargetDeltaEwy,
        completedEwyQty: '0',
        completedKoruQty: '0',
        plannedSlices: totalPlannedSlices,
        completedSlices: 0,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: `${auto ? '自动' : '手动'} EWY 单腿调仓（共 ${validPlans.length} 户，目标 ${totalTargetDeltaEwy} 股）`,
        rebalanceStart: {
          nyDate,
          direction: firstPlan.direction,
          startEwyQty: firstAp?.position.ewyQty ?? firstPlan.currentEwyQty,
          startEwyAvgPx: firstAp?.position.ewyAvgPx ?? null,
          startKoruQty: firstAp?.position.koruQty ?? '0',
          targetDeltaEwyQty: totalTargetDeltaEwy,
          ewyIndexPx: firstPlan.ewyIndexPx,
          koruIndexPx: firstPlan.koruIndexPx,
          auto,
        },
        orders: [],
        createdAt: startTs,
        updatedAt: startTs,
        finishedAt: null,
      };

      const stopController = new AbortController();

      store.transaction(() => {
        store.upsertJob(job);
        if (auto) {
          for (const plan of validPlans) {
            const ap = getOrCreateAccountPosition(plan.uid, plan.accountId, plan.kind);
            ap.rebalanceState.lastRunAt = startTs;
            ap.rebalanceState.lastJobId = job.id;
            ap.updatedAt = startTs;
            store.saveAccountPosition(ap);
          }
        }
        if (recordTradeRequest) {
          store.saveTradeRequest({
            requestId,
            subject,
            operation: 'okx-rebalance',
            state: 'accepted',
            rejectionCode: null,
            referenceKind: 'job',
            referenceId: job.id,
            payloadHash,
            responseJson: JSON.stringify({ job: maskJobForView(job), position: maskPositionForView(store.getLedgerState().position) }),
            acceptedAt: startTs,
          });
        }
      });

      activeJob = job;
      activeStopController = stopController;
      stopRequested = false;
      jobActivated = true;
      tokenRuntime.rotationOrder = validPlans.map(p => p.accountId);
      tokenRuntime.totalPlannedSteps = totalPlannedSlices;
      tokenRuntime.currentStepIndex = 0;
      tokenRuntime.cooldownUntilMs = null;

      // 触及 950 股硬顶裁剪的账户触发 exdiv-arb-fault 告警
      for (const plan of validPlans) {
        if (plan.emitTier950FaultAlert && plan.cappedByTier950) {
          emitAlert(
            `okx-koru-tier950-cap:${job.id}:${plan.accountId}`,
            'exdiv-arb-fault',
            `okx-koru:tier950:${nyDate}:${plan.accountId}`,
            `【除息 OKX 原生 950 股红线告警】账户「${plan.label}」（${plan.uidMasked}）收盘加多调仓触碰 ${OKX_EWY_TIER2_CROSSOVER_SHARES} 股 40× 跨档红线，已硬顶裁剪至 ${plan.deltaEwyQty} 股（投后 ≤ ${OKX_EWY_TIER2_CROSSOVER_SHARES} 股）。`,
          );
        }
      }

      let globalSliceIdx = 0;
      let overallOutcome: OkxKoruRebalanceOutcome = validPlans.some(p => p.cappedByGuard)
        ? 'partial_capped'
        : 'completed';
      let hasReduceExecuted = false;
      const attemptedReducePlans: AccountRebalanceEvalOk[] = [];
      const attemptedReducePlanIds = new Set<string>();
      const smpVerifiedReduceUids = new Set<string>();
      const reduceFaultedUids = new Set<string>();
      const reduceFaultedMainUids = new Set<string>();
      let reduceFaultedUnknownMainUid = false;
      let anyFaultIsolated = false;

      const recordReduceFault = (faultPlan: AccountRebalanceEvalOk): void => {
        reduceFaultedUids.add(faultPlan.uid);
        if (faultPlan.mainUid && faultPlan.mainUid.trim().length > 0) {
          reduceFaultedMainUids.add(faultPlan.mainUid.trim());
        } else {
          reduceFaultedUnknownMainUid = true;
        }
      };

      const isAddBlockedByReduceFault = (addPlan: AccountRebalanceEvalOk): boolean => {
        if (reduceFaultedUids.size === 0) return false;
        if (reduceFaultedUnknownMainUid) return true;
        if (!addPlan.mainUid || addPlan.mainUid.trim().length === 0) return true;
        return reduceFaultedMainUids.has(addPlan.mainUid.trim());
      };

      const blockAddPlanForSmp = (addPlan: AccountRebalanceEvalOk): void => {
        const unknownMaster = reduceFaultedUnknownMainUid || !addPlan.mainUid || addPlan.mainUid.trim().length === 0;
        const reason = unknownMaster
          ? `SMP 防护拦截：前置减多账户进入 attention 且主账户（mainUid）未知，按 fail-closed 阻断账户「${addPlan.label}」加多调仓以防触发 OKX 自成交保护`
          : `SMP 防护拦截：同主号前置减多账户进入 attention（存在未决单或 L234 未归零），按 fail-closed 阻断账户「${addPlan.label}」加多调仓以防触发 OKX 自成交保护`;
        anyFaultIsolated = true;
        if (overallOutcome === 'completed' || overallOutcome === 'partial_capped') {
          overallOutcome = 'partial_stopped';
        }
        job.stopReason = job.stopReason ?? reason;
        const tsBlk = now();
        const ap = getOrCreateAccountPosition(addPlan.uid, addPlan.accountId, addPlan.kind);
        ap.rebalanceState = {
          ...ap.rebalanceState,
          // 自动调仓触发 SMP 阻断时必须推进 lastAutoNyDate，防止 4 秒调度循环在减多账户转 attention 后脱离 SMP 校验再次自动加多
          lastAutoNyDate: auto ? nyDate : ap.rebalanceState.lastAutoNyDate,
          lastRunAt: tsBlk,
          lastOutcome: 'partial_stopped',
          lastMessage: reason,
          lastJobId: job.id,
        };
        ap.updatedAt = tsBlk;
        commitOrBlockLedger(() => store.saveAccountPosition(ap), `保存账户「${addPlan.label}」SMP 阻断态失败`, addPlan.uid);
        emitAlert(
          `okx-koru-rb-smp-blk:${job.id}:${addPlan.accountId}`,
          'exdiv-arb-fault',
          `okx-koru:rb-smp-blk:${nyDate}:${addPlan.accountId}`,
          `【除息 OKX 原生 SMP 防护阻断】${reason}`,
        );
      };

      for (const plan of validPlans) {
        if (stopRequested || engineStopping) {
          overallOutcome = 'partial_stopped';
          break;
        }
        if (memoryLedgerBlocked) {
          throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? '账本已锁定禁止续发调仓单');
        }

        // SMP 方向切换屏障：
        // 1. 若同 mainUid（或任一方 mainUid 未知）前置减多账户已进入 attention，即使 isolate_faulty 也必须 fail-closed 阻断反向加多；
        // 2. 全部健康已发单减多账户切入加多前仍严格执行 L234 零挂单屏障。
        if (plan.direction === 'add_long_ewy') {
          if (isAddBlockedByReduceFault(plan)) {
            blockAddPlanForSmp(plan);
            continue;
          }
          if (hasReduceExecuted) {
            for (const prevPlan of attemptedReducePlans) {
              if (reduceFaultedUids.has(prevPlan.uid) || smpVerifiedReduceUids.has(prevPlan.uid)) continue;
              let pendingCheck;
              try {
                pendingCheck = await withPhaseSignal(settleTimeoutMs, sig =>
                  client.readPendingOrders(prevPlan.resolved.credentials, sig),
                );
              } catch (err) {
                const reason = `SMP 方向切换前核查账户「${prevPlan.label}」挂单失败：${sanitizeErrorText(err)}`;
                if (latestConfig.poolFaultPolicy === 'pause_all' || validPlans.length === 1) {
                  const pos = markJobAndAccountAttention({
                    job,
                    uid: prevPlan.uid,
                    accountId: prevPlan.accountId,
                    accountLabel: prevPlan.label,
                    accountSource: prevPlan.kind,
                    reason,
                    alertKeySuffix: 'rebalance-smp-check',
                    lockRebalanceNyDate: nyDate,
                  });
                  const maskedJob = maskJobForView(job);
                  const maskedPos = maskPositionForView(pos);
                  if (recordTradeRequest) {
                    try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                  }
                  return { job: maskedJob, position: maskedPos, outcome: 'attention' };
                }
                anyFaultIsolated = true;
                recordReduceFault(prevPlan);
                markSingleAccountAttention({
                  uid: prevPlan.uid,
                  accountId: prevPlan.accountId,
                  accountLabel: prevPlan.label,
                  accountSource: prevPlan.kind,
                  reason,
                  alertKey: `okx-koru-attn:${job.id}:rb-smp-check:${prevPlan.accountId}`,
                  alertText: `【除息 OKX 原生故障】${reason}`,
                  lockRebalanceNyDate: nyDate,
                  jobId: job.id,
                });
                continue;
              }
              if (pendingCheck.orders.length > 0 || pendingCheck.algos.length > 0) {
                const reason = `SMP 防护拦截：减多账户「${prevPlan.label}」仍有 ${pendingCheck.orders.length} 笔活动挂单/${pendingCheck.algos.length} 笔条件单未归零，禁止切入加多阶段`;
                if (latestConfig.poolFaultPolicy === 'pause_all' || validPlans.length === 1) {
                  const pos = markJobAndAccountAttention({
                    job,
                    uid: prevPlan.uid,
                    accountId: prevPlan.accountId,
                    accountLabel: prevPlan.label,
                    accountSource: prevPlan.kind,
                    reason,
                    alertKeySuffix: 'rebalance-smp-pending',
                    lockRebalanceNyDate: nyDate,
                  });
                  const maskedJob = maskJobForView(job);
                  const maskedPos = maskPositionForView(pos);
                  if (recordTradeRequest) {
                    try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                  }
                  return { job: maskedJob, position: maskedPos, outcome: 'attention' };
                }
                anyFaultIsolated = true;
                recordReduceFault(prevPlan);
                markSingleAccountAttention({
                  uid: prevPlan.uid,
                  accountId: prevPlan.accountId,
                  accountLabel: prevPlan.label,
                  accountSource: prevPlan.kind,
                  reason,
                  alertKey: `okx-koru-attn:${job.id}:rb-smp-pending:${prevPlan.accountId}`,
                  alertText: `【除息 OKX 原生故障】${reason}`,
                  lockRebalanceNyDate: nyDate,
                  jobId: job.id,
                });
                continue;
              }
              smpVerifiedReduceUids.add(prevPlan.uid);
            }
            if (isAddBlockedByReduceFault(plan)) {
              blockAddPlanForSmp(plan);
              continue;
            }
          }
        }

        const side: 'buy' | 'sell' = plan.direction === 'add_long_ewy' ? 'buy' : 'sell';
        const reduceOnly = plan.direction === 'reduce_long_ewy';
        let remaining = plan.deltaEwyQty;
        let accountOutcome: OkxKoruRebalanceOutcome = plan.cappedByGuard ? 'partial_capped' : 'completed';
        let accountCompletedEwy = '0';
        let accountAttention = false;

        for (let localSlice = 0; localSlice < plan.plannedSlices; localSlice++) {
          if (cmp(remaining, plan.ewySpecMinSz) < 0) break;
          if (stopRequested || engineStopping) {
            accountOutcome = 'partial_stopped';
            overallOutcome = 'partial_stopped';
            break;
          }
          if (globalSliceIdx > 0 && config.sliceIntervalSec > 0) {
            tokenRuntime.cooldownUntilMs = now() + config.sliceIntervalSec * 1_000;
            await sleep(config.sliceIntervalSec * 1_000, stopController.signal);
            tokenRuntime.cooldownUntilMs = null;
            if (stopRequested || engineStopping) {
              accountOutcome = 'partial_stopped';
              overallOutcome = 'partial_stopped';
              break;
            }
          }
          if (plan.direction === 'add_long_ewy' && now() >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE)) {
            accountOutcome = isZero(accountCompletedEwy) ? 'skipped_cutoff' : 'partial_stopped';
            if (overallOutcome === 'completed' || overallOutcome === 'partial_capped') {
              overallOutcome = isZero(job.completedEwyQty) ? 'skipped_cutoff' : 'partial_stopped';
            }
            job.stopReason = '调仓途中到达 2026-12-29 09:00 UTC+8 除息切价时刻，停止继续加多调仓';
            break;
          }

          try {
            await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
          } catch (err) {
            if (stopRequested || engineStopping) {
              accountOutcome = 'partial_stopped';
              overallOutcome = 'partial_stopped';
            } else {
              accountOutcome = 'failed';
              overallOutcome = 'failed';
              job.errorMessage = `调仓途中行情刷新失败：${sanitizeErrorText(err)}`;
            }
            break;
          }
          const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
          const refPx = side === 'buy' ? latestEwy.bestAsk : latestEwy.bestBid;
          const makerPxCandidate = side === 'buy' ? latestEwy.bestBid : latestEwy.bestAsk;
          const marketReady = plan.direction === 'add_long_ewy'
            ? (f.fresh && f.indexFresh && Boolean(refPx) && (ordType !== 'post_only' || Boolean(makerPxCandidate)))
            : (f.bookFresh && Boolean(refPx) && (ordType !== 'post_only' || Boolean(makerPxCandidate)));
          if (!marketReady || !refPx) {
            accountOutcome = 'failed';
            overallOutcome = 'failed';
            job.errorMessage = f.staleReason ?? '调仓途中盘口或指数价不新鲜，停止剩余分片';
            break;
          }
          const maxSliceQty = divFloorToStep(
            numberToDecimal(config.rebalanceMaxOrderNotionalUsd),
            refPx,
            plan.ewySpecLotSz,
          );
          const sliceQty = computeBoundedSliceQty(remaining, maxSliceQty, plan.ewySpecMinSz, plan.ewySpecLotSz);
          if (cmp(sliceQty, plan.ewySpecMinSz) < 0) break;

          // 发单前落盘当前全局单令牌持有者，并在减多账户发单前即登记 SMP 屏障追踪
          job.activeTokenUid = plan.uid;
          job.currentAccountId = plan.accountId;
          job.currentAccountLabel = plan.label;
          job.updatedAt = now();
          tokenRuntime.holderAccountId = plan.accountId;
          tokenRuntime.holderLabel = plan.label;
          tokenRuntime.holderUidMasked = plan.uidMasked;
          tokenRuntime.currentStepIndex = globalSliceIdx;
          commitOrBlockLedger(() => store.upsertJob(job), '调仓落盘令牌持有账户失败', plan.uid);

          if (plan.direction === 'reduce_long_ewy') {
            hasReduceExecuted = true;
            if (!attemptedReducePlanIds.has(plan.accountId)) {
              attemptedReducePlanIds.add(plan.accountId);
              attemptedReducePlans.push(plan);
            }
          }

          const batchIdx = globalSliceIdx;
          globalSliceIdx++;

          let sliceOutcome:
            | { ok: true; filledSz: string }
            | { ok: false; kind: 'attention'; reason: string }
            | { ok: false; kind: 'stopped'; message: string };

          if (ordType === 'post_only') {
            const anchorMakerPx = makerPxCandidate!;
            let currentMakerPx = anchorMakerPx;
            let sliceRem = sliceQty;
            let sliceFilled = '0';
            let reposts = 0;
            let attempt = 0;
            sliceOutcome = { ok: true, filledSz: '0' };

            while (cmp(sliceRem, plan.ewySpecMinSz) >= 0 && attempt <= 99) {
              if (stopRequested || engineStopping) break;
              if (attempt > 0 && plan.direction === 'add_long_ewy' && now() >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE)) {
                sliceOutcome = { ok: false, kind: 'stopped', message: '调仓重挂途中到达除息切价时刻，停止继续加多' };
                break;
              }
              const ticksMoved = side === 'buy'
                ? (units(currentMakerPx) - units(anchorMakerPx)) / units(plan.ewySpecTickSz)
                : (units(anchorMakerPx) - units(currentMakerPx)) / units(plan.ewySpecTickSz);
              if (ticksMoved > BigInt(config.maxChaseTicks)) {
                sliceOutcome = { ok: false, kind: 'stopped', message: `调仓 Post-Only 追价超过 ${config.maxChaseTicks} ticks 上限，停止本批` };
                break;
              }

              const res = await runner.runSinglePostOnlyOrder({
                resolved: plan.resolved,
                accountId: plan.accountId,
                accountLabel: plan.label,
                job,
                jobHex14,
                batchIndex: batchIdx,
                role: 'rb',
                attempt: attempt++,
                side,
                posMode: plan.posMode,
                reduceOnly,
                px: currentMakerPx,
                sz: sliceRem,
                makerOrderTimeoutMs: config.makerOrderTimeoutMs,
                stopSignal: stopController.signal,
                onInflightChange: qty => {
                  if (isZero(qty)) inflightEwyByUid.delete(plan.uid);
                  else inflightEwyByUid.set(plan.uid, qty);
                },
              });
              if (res.outcome === 'attention') {
                sliceOutcome = { ok: false, kind: 'attention', reason: res.reason };
                break;
              }
              if (res.outcome === 'not_sent') {
                sliceOutcome = { ok: false, kind: 'stopped', message: res.message };
                break;
              }
              if (res.outcome === 'rejected') {
                if (res.postOnlyRejected) {
                  if (reposts >= config.maxRepostsPerSlice) {
                    sliceOutcome = { ok: false, kind: 'stopped', message: `调仓 Post-Only 重挂次数达上限 ${config.maxRepostsPerSlice}` };
                    break;
                  }
                  reposts++;
                  job.repostCount++;
                  commitOrBlockLedger(() => store.upsertJob(job), '调仓重挂计数写盘失败', plan.uid);
                  try {
                    await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                  } catch (err) {
                    sliceOutcome = { ok: false, kind: 'stopped', message: `调仓重挂前行情刷新失败：${sanitizeErrorText(err)}` };
                    break;
                  }
                  const rf = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                  const nextMaker = side === 'buy' ? latestEwy.bestBid : latestEwy.bestAsk;
                  const rfOk = plan.direction === 'add_long_ewy'
                    ? (rf.fresh && rf.indexFresh && Boolean(nextMaker))
                    : (rf.bookFresh && Boolean(nextMaker));
                  if (!rfOk || !nextMaker) {
                    sliceOutcome = { ok: false, kind: 'stopped', message: rf.staleReason ?? '调仓重挂前盘口或指数价不新鲜，安全停批' };
                    break;
                  }
                  currentMakerPx = nextMaker;
                  continue;
                }
                sliceOutcome = { ok: false, kind: 'stopped', message: res.message };
                break;
              }

              // res.outcome === 'settled'
              if (!isZero(res.filledSz)) {
                sliceFilled = add(sliceFilled, res.filledSz);
                sliceRem = cmp(sliceRem, res.filledSz) > 0 ? sub(sliceRem, res.filledSz) : '0';
                sliceOutcome = { ok: true, filledSz: sliceFilled };
                break;
              }
              if (res.postOnlyCanceled || res.timedOut) {
                if (res.stopped || stopRequested || engineStopping) {
                  sliceOutcome = { ok: true, filledSz: sliceFilled };
                  break;
                }
                if (reposts >= config.maxRepostsPerSlice) {
                  sliceOutcome = { ok: false, kind: 'stopped', message: `调仓 Post-Only 被拒/超时重挂达上限 ${config.maxRepostsPerSlice}` };
                  break;
                }
                reposts++;
                job.repostCount++;
                commitOrBlockLedger(() => store.upsertJob(job), '调仓超时重挂计数写盘失败', plan.uid);
                try {
                  await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                } catch (err) {
                  sliceOutcome = { ok: false, kind: 'stopped', message: `调仓重挂前行情刷新失败：${sanitizeErrorText(err)}` };
                  break;
                }
                const rf = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                const nextMaker = side === 'buy' ? latestEwy.bestBid : latestEwy.bestAsk;
                const rfOk = plan.direction === 'add_long_ewy'
                  ? (rf.fresh && rf.indexFresh && Boolean(nextMaker))
                  : (rf.bookFresh && Boolean(nextMaker));
                if (!rfOk || !nextMaker) {
                  sliceOutcome = { ok: false, kind: 'stopped', message: rf.staleReason ?? '调仓重挂前盘口或指数价不新鲜，安全停批' };
                  break;
                }
                currentMakerPx = nextMaker;
                continue;
              }
              sliceOutcome = { ok: true, filledSz: sliceFilled };
              break;
            }
          } else {
            const iocPx = computeIocLimitPx(side, refPx, config.slippageBp, plan.ewySpecTickSz);
            const res = await runner.runSingleIocOrder({
              resolved: plan.resolved,
              accountId: plan.accountId,
              accountLabel: plan.label,
              job,
              jobHex14,
              batchIndex: batchIdx,
              role: 'rb',
              attempt: 0,
              instId: OKX_EWY_INST_ID,
              side,
              posMode: plan.posMode,
              reduceOnly,
              px: iocPx,
              sz: sliceQty,
            });
            if (res.outcome === 'attention') {
              sliceOutcome = { ok: false, kind: 'attention', reason: res.reason };
            } else if (res.outcome === 'settled') {
              sliceOutcome = { ok: true, filledSz: res.filledSz };
            } else {
              sliceOutcome = { ok: false, kind: 'stopped', message: res.message };
            }
          }

          // 释放令牌
          job.activeTokenUid = null;
          job.currentAccountId = null;
          job.currentAccountLabel = null;
          tokenRuntime.holderAccountId = null;
          tokenRuntime.holderLabel = null;
          tokenRuntime.holderUidMasked = null;

          if (!sliceOutcome.ok && sliceOutcome.kind === 'attention') {
            if (memoryLedgerBlocked) {
              throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? sliceOutcome.reason);
            }
            accountAttention = true;
            accountOutcome = 'attention';
            if (plan.direction === 'reduce_long_ewy') {
              recordReduceFault(plan);
            }
            if (latestConfig.poolFaultPolicy === 'pause_all' || validPlans.length === 1) {
              const pos = markJobAndAccountAttention({
                job,
                uid: plan.uid,
                accountId: plan.accountId,
                accountLabel: plan.label,
                accountSource: plan.kind,
                reason: sliceOutcome.reason,
                alertKeySuffix: 'rebalance',
                lockRebalanceNyDate: nyDate,
              });
              const maskedJob = maskJobForView(job);
              const maskedPos = maskPositionForView(pos);
              if (recordTradeRequest) {
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
              }
              return { job: maskedJob, position: maskedPos, outcome: 'attention' };
            }
            // isolate_faulty：隔离故障账户，其余非同主号健康账户继续串行调仓（同主号/未知主号加多将被 SMP 屏障 fail-closed 阻断）
            anyFaultIsolated = true;
            markSingleAccountAttention({
              uid: plan.uid,
              accountId: plan.accountId,
              accountLabel: plan.label,
              accountSource: plan.kind,
              reason: sliceOutcome.reason,
              alertKey: `okx-koru-attn:${job.id}:rb:${plan.accountId}`,
              alertText: `【除息 OKX 原生故障】调仓任务 ${job.id} 账户「${plan.label}」异常已隔离转 attention：${sliceOutcome.reason}`,
              lockRebalanceNyDate: nyDate,
              jobId: job.id,
            });
            break;
          }

          if (!sliceOutcome.ok) {
            accountOutcome = isZero(accountCompletedEwy) ? 'failed' : 'partial_stopped';
            if (overallOutcome === 'completed' || overallOutcome === 'partial_capped') {
              overallOutcome = isZero(job.completedEwyQty) ? 'failed' : 'partial_stopped';
            }
            job.errorMessage = sliceOutcome.message;
            break;
          }

          remaining = cmp(remaining, sliceOutcome.filledSz) > 0 ? sub(remaining, sliceOutcome.filledSz) : '0';
          accountCompletedEwy = add(accountCompletedEwy, sliceOutcome.filledSz);
          if (!isZero(sliceOutcome.filledSz)) {
            job.completedSlices++;
          }
          job.updatedAt = now();
          commitOrBlockLedger(() => store.upsertJob(job), '调仓批次进度写盘失败', plan.uid);
        }

        if (!accountAttention) {
          if (cmp(remaining, plan.ewySpecMinSz) >= 0) {
            if (isZero(accountCompletedEwy)) {
              if (accountOutcome === 'completed' || accountOutcome === 'partial_capped') {
                accountOutcome = stopRequested || engineStopping ? 'partial_stopped' : 'failed';
              }
              if (overallOutcome === 'completed' || overallOutcome === 'partial_capped') {
                overallOutcome = isZero(job.completedEwyQty) ? accountOutcome : 'partial_stopped';
              }
              if (accountOutcome === 'failed' && !job.errorMessage) {
                job.errorMessage = `账户「${plan.label}」调仓未成交（剩余 ${remaining} 股）`;
              }
            } else {
              if (accountOutcome === 'completed' || accountOutcome === 'partial_capped') {
                accountOutcome = 'partial_stopped';
              }
              if (overallOutcome === 'completed' || overallOutcome === 'partial_capped') {
                overallOutcome = 'partial_stopped';
              }
              job.stopReason = job.stopReason ?? `账户「${plan.label}」分片耗尽仍有 ${remaining} 股未成交`;
            }
          }
          const tsAcc = now();
          const ap = getOrCreateAccountPosition(plan.uid, plan.accountId, plan.kind);
          const prevFailCount = ap.rebalanceState.autoFailNyDate === nyDate
            ? (ap.rebalanceState.autoFailCount ?? 0)
            : 0;
          let nextLastAutoNyDate = ap.rebalanceState.lastAutoNyDate;
          let nextAutoFailNyDate = ap.rebalanceState.autoFailNyDate ?? null;
          let nextAutoFailCount = prevFailCount;
          let hitDailyFailCap = false;
          if (auto) {
            if (!isZero(accountCompletedEwy)) {
              nextLastAutoNyDate = nyDate;
              nextAutoFailNyDate = null;
              nextAutoFailCount = 0;
            } else {
              nextAutoFailNyDate = nyDate;
              nextAutoFailCount = prevFailCount + 1;
              if (nextAutoFailCount >= AUTO_REBALANCE_MAX_FAILURES_PER_DAY) {
                nextLastAutoNyDate = nyDate;
                hitDailyFailCap = true;
              }
            }
          }
          const capSuffix = hitDailyFailCap
            ? `（当日自动调仓连续 0 成交/失败已达上限 ${AUTO_REBALANCE_MAX_FAILURES_PER_DAY} 次，已停止自动重试，请人工核查后手动调仓）`
            : '';
          ap.rebalanceState = {
            lastAutoNyDate: nextLastAutoNyDate,
            autoFailNyDate: nextAutoFailNyDate,
            autoFailCount: nextAutoFailCount,
            lastRunAt: tsAcc,
            lastOutcome: accountOutcome,
            lastMessage: `账户「${plan.label}」${auto ? '自动' : '手动'}调仓结束（${accountOutcome}），EWY ${accountCompletedEwy}/${plan.deltaEwyQty} 股${capSuffix}`,
            lastJobId: job.id,
          };
          ap.updatedAt = tsAcc;
          commitOrBlockLedger(() => store.saveAccountPosition(ap), `保存账户「${plan.label}」调仓态失败`, plan.uid);
          if (hitDailyFailCap) {
            emitAlert(
              `okx-koru-rb-auto-cap:${nyDate}:${plan.accountId}`,
              'exdiv-arb-fault',
              `okx-koru:rb-auto-cap:${nyDate}:${plan.accountId}`,
              `【除息 OKX 原生自动调仓达失败上限】账户「${plan.label}」（${plan.uidMasked}）当日自动调仓连续 ${nextAutoFailCount} 次未成交/失败（最新结果 ${accountOutcome}），已停止自动重试，请人工核查盘口后手动调仓。`,
            );
          }
        }
      }

      const endTs = now();
      if (job.status === 'running' || job.status === 'stopping') {
        if (stopRequested || engineStopping) {
          job.status = 'stopped';
        } else if (overallOutcome === 'failed' || (overallOutcome === 'partial_stopped' && isZero(job.completedEwyQty))) {
          job.status = 'failed';
        } else if (overallOutcome === 'partial_stopped' || overallOutcome === 'skipped_cutoff') {
          job.status = 'stopped';
        } else {
          job.status = 'completed';
        }
        job.activeTokenUid = null;
        job.currentAccountId = null;
        job.currentAccountLabel = null;
        job.finishedAt = endTs;
        job.updatedAt = endTs;
        const isoNote = anyFaultIsolated ? '（部分故障账户已隔离转 attention）' : '';
        job.summary = `${auto ? '自动' : '手动'}调仓结束（${overallOutcome}），已完成 EWY ${job.completedEwyQty}/${totalTargetDeltaEwy} 股${isoNote}`;
      }

      const finalPos = store.getLedgerState().position;
      const maskedJob = maskJobForView(job);
      const maskedPos = maskPositionForView(finalPos);
      commitOrBlockLedger(() => {
        store.transaction(() => {
          store.upsertJob(job);
          if (recordTradeRequest) {
            store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
          }
        });
      }, '调仓完成终态写盘失败', job.participantUids);

      if (!isZero(job.completedEwyQty)) {
        emitAlert(
          `okx-koru-rb:${job.id}`,
          'exdiv-arb-progress',
          `okx-koru:rb:${job.id}`,
          `【除息 OKX 原生调仓】${job.summary}`,
        );
      }

      return { job: maskedJob, position: maskedPos, outcome: overallOutcome };
    } finally {
      if (jobActivated) {
        activeJob = null;
        activeStopController = null;
        stopRequested = false;
        resetTokenRuntime();
        inflightEwyByUid.clear();
      }
      for (const rel of quotaReleases) {
        try { rel(); } catch { /* ignore */ }
      }
      uidLock.release();
    }
  }

  /** 校验当前是否允许变更池凭据/元数据。 */
  function assertCanMutatePool(ledgerBlockedStatus: 409 | 500 = 500): void {
    options.assertWriter?.();
    if (engineStopping) {
      throw new ContractError(409, 'engine_stopping', '引擎正在停机，禁止修改账户池');
    }
    const block = isLedgerBlocked();
    if (block.blocked) {
      throw new ContractError(ledgerBlockedStatus, 'ledger_blocked', `账本已锁定禁止修改账户池：${block.reason ?? ''}`);
    }
    if (activeJob !== null) {
      throw new ContractError(409, 'job_in_progress', '存在正在运行的任务，禁止修改账户池');
    }
  }

  function materializeLegacyPoolEntriesIfNeeded(targetVirtualAccountId?: string): void {
    const persisted = store.listPoolAccounts();
    const ts = now();
    const config = store.getConfig();

    if (persisted.length === 0) {
      const seenUids = new Set<string>();
      const diskEntries = accounts.listDedicatedEntries();
      for (const entry of diskEntries) {
        if (seenUids.has(entry.uid)) continue;
        seenUids.add(entry.uid);
        store.upsertPoolAccount(
          {
            accountId: entry.accountId,
            kind: 'dedicated',
            uid: entry.uid,
            mainUid: entry.mainUid,
            label: entry.label,
            enabled: true,
            maxEwySharesOverride: null,
            maxKoruSharesOverride: null,
            posMode: posModeByUid.get(entry.uid) ?? entry.posMode,
            createdAt: Date.parse(entry.savedAt) || ts,
            updatedAt: Date.parse(entry.savedAt) || ts,
          },
          { bumpRevision: false },
        );
      }

      // 若当前一期来源为 native/oil 或存在活跃 native/oil 持仓，一并无损物化虚拟平台槽位，防新增专户覆盖或丢失来源
      const platformSources = accounts.inspectPlatformSources();
      const virtualPlatformKinds = new Set<'native' | 'oil'>();
      if (config.accountSource === 'native' || config.accountSource === 'oil') {
        virtualPlatformKinds.add(config.accountSource);
      }
      if (targetVirtualAccountId === SLOT_NATIVE_ID) virtualPlatformKinds.add('native');
      if (targetVirtualAccountId === SLOT_OIL_ID) virtualPlatformKinds.add('oil');
      for (const ap of listEffectiveAccountPositions()) {
        if (
          (ap.accountSource === 'native' || ap.accountSource === 'oil')
          && (
            ap.position.status !== 'flat'
            || !isZero(ap.position.ewyQty)
            || !isZero(ap.position.koruQty)
            || listUnresolvedOrdersForUid(ap.uid).length > 0
            || store.getAccountSettledBarriers(ap.uid).length > 0
          )
        ) {
          virtualPlatformKinds.add(ap.accountSource);
        }
      }
      for (const kind of virtualPlatformKinds) {
        const inspected = platformSources[kind];
        if (!inspected.configured || !inspected.uid || seenUids.has(inspected.uid)) continue;
        seenUids.add(inspected.uid);
        const slotId = kind === 'native' ? SLOT_NATIVE_ID : SLOT_OIL_ID;
        store.upsertPoolAccount(
          {
            accountId: slotId,
            kind,
            uid: inspected.uid,
            mainUid: mainUidByUid.get(inspected.uid) ?? null,
            label: defaultLabelForKind(kind),
            enabled: true,
            maxEwySharesOverride: null,
            maxKoruSharesOverride: null,
            posMode: posModeByUid.get(inspected.uid) ?? null,
            createdAt: ts,
            updatedAt: ts,
          },
          { bumpRevision: false },
        );
      }
      return;
    }

    if (
      (targetVirtualAccountId === SLOT_NATIVE_ID || targetVirtualAccountId === SLOT_OIL_ID)
      && !store.getPoolAccount(targetVirtualAccountId)
    ) {
      const virtualEntry = listEffectivePoolAccounts(config).entries.find(
        e => e.isVirtual && e.record.accountId === targetVirtualAccountId,
      );
      if (virtualEntry && !store.getPoolAccountByUid(virtualEntry.record.uid)) {
        store.upsertPoolAccount(virtualEntry.record, { bumpRevision: false });
      }
    }
  }

  function assertPoolCapacityAvailable(kind: OkxKoruPoolAccountKind): void {
    if (kind !== 'dedicated') return;
    const dedicatedCount = store.listPoolAccounts().filter(row => row.kind === 'dedicated').length;
    if (dedicatedCount >= MAX_POOL_DEDICATED_ACCOUNTS) {
      throw new ContractError(
        409,
        'pool_full',
        `OKX 多账户池专用账户已达上限 ${MAX_POOL_DEDICATED_ACCOUNTS} 个，请先移除闲置专户后再添加`,
      );
    }
  }

  function assertUniquePoolLabel(label: string, excludeAccountId?: string): void {
    const lower = label.toLowerCase();
    for (const row of store.listPoolAccounts()) {
      if (excludeAccountId && row.accountId === excludeAccountId) continue;
      if (row.label.trim().toLowerCase() === lower) {
        throw new ContractError(409, 'account_label_duplicate', `账户标签「${label}」与现有账户重名，请更换标签`);
      }
    }
  }

  function collectAllExistingPoolUids(): Set<string> {
    const uids = new Set<string>();
    for (const row of store.listPoolAccounts()) {
      uids.add(row.uid);
    }
    for (const entry of accounts.listDedicatedEntries()) {
      uids.add(entry.uid);
    }
    const config = store.getConfig();
    for (const { record } of listEffectivePoolAccounts(config).entries) {
      if (record.uid) uids.add(record.uid);
    }
    for (const ap of listEffectiveAccountPositions()) {
      if (
        ap.position.status !== 'flat'
        || !isZero(ap.position.ewyQty)
        || !isZero(ap.position.koruQty)
        || listUnresolvedOrdersForUid(ap.uid).length > 0
        || store.getAccountSettledBarriers(ap.uid).length > 0
      ) {
        uids.add(ap.uid);
      }
    }
    return uids;
  }

  return {
    degradedReason: null,

    stateView() {
      return buildStateView();
    },

    async refreshMarket(signal: AbortSignal): Promise<OkxKoruStateView> {
      flushPendingAlerts();
      await refreshMarketInternal(signal);
      const config = store.getConfig();
      const { entries } = listEffectivePoolAccounts(config);
      const seenUids = new Set<string>();
      const targets: ResolvedOkxAccount[] = [];
      for (const { record } of entries) {
        if (seenUids.has(record.uid)) continue;
        const resolved = accounts.tryResolveEntry({
          accountId: record.accountId,
          kind: record.kind,
          expectedUid: record.uid,
        });
        if (resolved) {
          seenUids.add(resolved.uid);
          targets.push(resolved);
        }
      }
      if (targets.length === 0) {
        const fallback = accounts.tryResolve(config.accountSource);
        if (fallback) targets.push(fallback);
      }
      await mapWithConcurrency(targets, MAX_REFRESH_CONCURRENCY, resolved =>
        refreshSingleAccountSummaryBestEffort(resolved, signal),
      );
      return buildStateView();
    },

    async evaluateAutoRebalance(signal: AbortSignal): Promise<void> {
      flushPendingAlerts();
      const config = store.getConfig();
      if (!config.autoRebalanceEnabled) return;
      if (isLedgerBlocked().blocked || activeJob !== null || engineStopping) return;

      const t = now();
      const cutoffUtcMs = computeNyCutoffUtcMs(OKX_KORU_EX_DATE);
      const effectivePositions = listEffectiveAccountPositions();
      const openPositions = effectivePositions.filter(
        ap => ap.position.status === 'open' && !isZero(ap.position.koruQty),
      );
      if (openPositions.length === 0) return;

      if (t >= cutoffUtcMs) {
        for (const ap of openPositions) {
          if (ap.rebalanceState.lastOutcome !== 'skipped_cutoff') {
            ap.rebalanceState = {
              ...ap.rebalanceState,
              lastRunAt: t,
              lastOutcome: 'skipped_cutoff',
              lastMessage: '已过 2026-12-29 09:00 UTC+8 切价时刻，自动调仓跳过',
            };
            ap.updatedAt = t;
            store.saveAccountPosition(ap);
          }
        }
        return;
      }

      const preMetrics = computeOkxKoruMetrics({
        config,
        ewy: latestEwy,
        koru: latestKoru,
        position: openPositions[0]!.position,
        now: t,
      });
      const nyDate = preMetrics.nyClose.nyDate;
      if (!preMetrics.nyClose.inRebalanceWindow) return;

      const { entries } = listEffectivePoolAccounts(config);
      const entryByUid = new Map(entries.map(e => [e.record.uid, e.record]));

      const dueAccounts: { account: OkxKoruPoolAccountRecord; ap: OkxKoruAccountPositionRecord; resolved: ResolvedOkxAccount }[] = [];
      for (const ap of openPositions) {
        if (ap.rebalanceState.lastAutoNyDate === nyDate) continue;
        const sameDayFailCount = ap.rebalanceState.autoFailNyDate === nyDate
          ? (ap.rebalanceState.autoFailCount ?? 0)
          : 0;
        if (sameDayFailCount >= AUTO_REBALANCE_MAX_FAILURES_PER_DAY) continue;
        if (
          sameDayFailCount > 0
          && ap.rebalanceState.lastRunAt !== null
          && (t - ap.rebalanceState.lastRunAt) < AUTO_REBALANCE_RETRY_COOLDOWN_MS
        ) {
          continue;
        }
        const poolRec: OkxKoruPoolAccountRecord = entryByUid.get(ap.uid) ?? {
          accountId: ap.accountId,
          kind: ap.accountSource,
          uid: ap.uid,
          mainUid: mainUidByUid.get(ap.uid) ?? null,
          label: defaultLabelForKind(ap.accountSource),
          enabled: true,
          maxEwySharesOverride: null,
          maxKoruSharesOverride: null,
          posMode: posModeByUid.get(ap.uid) ?? ap.position.posMode,
          createdAt: ap.updatedAt,
          updatedAt: ap.updatedAt,
        };
        const resolved = accounts.tryResolveEntry({
          accountId: poolRec.accountId,
          kind: poolRec.kind,
          expectedUid: poolRec.uid,
        });
        if (!resolved) continue;
        dueAccounts.push({ account: poolRec, ap, resolved });
      }
      if (dueAccounts.length === 0) return;

      await refreshMarketInternal(signal);

      const executablePlans: AccountRebalanceEvalOk[] = [];
      for (const item of dueAccounts) {
        const expectedRev = item.ap.position.revision;
        const plan = await evaluateAccountRebalancePlan({
          config,
          account: item.account,
          resolved: item.resolved,
          signal,
          auto: true,
        });

        if (!plan.ok) {
          const curAp = getEffectiveAccountPosition(item.account.uid);
          if (!curAp || curAp.position.revision !== expectedRev || curAp.position.status !== 'open') {
            continue;
          }
          curAp.rebalanceState = {
            ...curAp.rebalanceState,
            lastRunAt: now(),
            lastOutcome: plan.outcome,
            lastMessage: plan.message,
          };
          if (plan.markAttention) {
            curAp.position.status = 'attention';
            curAp.position.attentionReason = plan.message;
            curAp.position.updatedAt = now();
            curAp.rebalanceState.lastAutoNyDate = nyDate;
          }
          curAp.updatedAt = now();
          store.saveAccountPosition(curAp);
          if (plan.markAttention) {
            emitAlert(
              `okx-koru-rb-mismatch:${nyDate}:${item.account.accountId}`,
              'exdiv-arb-fault',
              `okx-koru:rb-mismatch:${nyDate}:${item.account.accountId}`,
              `【除息 OKX 原生故障】自动收盘调仓前核对账户「${item.account.label}」实仓失配，已转 attention 停止下单：${plan.message}`,
            );
          } else if (plan.emitTier950FaultAlert) {
            emitAlert(
              `okx-koru-tier950-blk:${nyDate}:${item.account.accountId}`,
              'exdiv-arb-fault',
              `okx-koru:tier950-blk:${nyDate}:${item.account.accountId}`,
              `【除息 OKX 原生 950 股红线告警】${plan.message}`,
            );
          }
          continue;
        }

        executablePlans.push(plan);
      }

      // pause_all 策略下须在全部 dueAccounts 评估完成后统一复核 attention，杜绝先健康后失配的顺序竞态（保留 L084 减多）
      const finalPlans = config.poolFaultPolicy === 'pause_all' && hasAnyAttentionAccountInPool()
        ? executablePlans.filter(plan => plan.direction === 'reduce_long_ewy')
        : executablePlans;
      if (finalPlans.length === 0) return;

      const autoReqId = `auto-rb-${nyDate}-${randomUUID().slice(0, 8)}`;
      await trackTask(
        runPoolRebalanceExecution({
          requestId: autoReqId,
          subject: 'auto-rebalance',
          payloadHash: null,
          auto: true,
          nyDate,
          plans: finalPlans,
          ordType: 'ioc',
          config,
          scope: finalPlans.length > 1 ? 'pool' : 'account',
          targetAccountId: finalPlans.length === 1 ? finalPlans[0]!.accountId : null,
          targetAccountLabel: finalPlans.length === 1 ? finalPlans[0]!.label : null,
          recordTradeRequest: false,
        }),
      );
    },

    saveConfig(input: { expectedRevision: unknown; config: unknown }, requestId: string, subject: string): OkxKoruConfig {
      const payloadHash = hashPayload('okx-config', input);
      const stored = checkStoredTradeRequest<OkxKoruConfig>(requestId, subject, 'okx-config', payloadHash);
      if (stored.hit) return stored.value;

      try {
        const current = store.getConfig();
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== current.revision) {
          throw new ContractError(
            409,
            'config_revision_conflict',
            `配置版本冲突（期望 ${String(input.expectedRevision)}，当前 ${current.revision}），请刷新后重试`,
          );
        }
        const next = validateConfigUpdate(current, input.config);
        return store.transaction(() => {
          store.saveConfig(next);
          store.saveTradeRequest({
            requestId,
            subject,
            operation: 'okx-config',
            state: 'accepted',
            rejectionCode: null,
            referenceKind: 'config',
            referenceId: String(next.revision),
            payloadHash,
            responseJson: JSON.stringify(next),
            acceptedAt: now(),
          });
          return next;
        });
      } catch (err) {
        recordIfDeterministicContractError(requestId, subject, 'okx-config', payloadHash, err);
        throw err;
      }
    },

    async saveDedicatedAccount(body: unknown, signal: AbortSignal): Promise<OkxKoruAccountView> {
      const canMutateDedicated = (): void => {
        options.assertWriter?.();
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，禁止修改 OKX 专户');
        }
      };
      canMutateDedicated();
      const existingUids = collectAllExistingPoolUids();
      const curDedicated = store.getPoolAccount(DEFAULT_DEDICATED_ID)
        ?? accounts.listDedicatedEntries().find(e => e.accountId === DEFAULT_DEDICATED_ID)
        ?? null;
      if (curDedicated) {
        existingUids.delete(curDedicated.uid);
      }

      await accounts.saveDedicated(body, signal, {
        existingUids,
        canMutate: canMutateDedicated,
        onCommitted: entry => {
          store.transaction(() => {
            canMutateDedicated();
            const existing = store.getPoolAccount(DEFAULT_DEDICATED_ID);
            const ts = now();
            store.upsertPoolAccount(
              {
                accountId: DEFAULT_DEDICATED_ID,
                kind: 'dedicated',
                uid: entry.uid,
                mainUid: entry.mainUid,
                label: existing?.label ?? entry.label,
                enabled: existing?.enabled ?? true,
                maxEwySharesOverride: existing?.maxEwySharesOverride ?? null,
                maxKoruSharesOverride: existing?.maxKoruSharesOverride ?? null,
                posMode: entry.posMode,
                createdAt: existing?.createdAt ?? ts,
                updatedAt: ts,
              },
              { bumpRevision: true },
            );
          });
          posModeByUid.set(entry.uid, entry.posMode);
          if (entry.mainUid) mainUidByUid.set(entry.uid, entry.mainUid);
        },
      });
      const config = store.getConfig();
      return buildAccountView(config);
    },

    resetDedicatedAccount(): OkxKoruAccountView {
      const canResetDedicated = (): void => {
        options.assertWriter?.();
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，禁止移除 OKX 专户');
        }
      };
      canResetDedicated();
      const config = store.getConfig();
      const dedicatedRows = store.listPoolAccounts().filter(r => r.kind === 'dedicated');
      const view = accounts.resetDedicated(config.accountSource, { canMutate: canResetDedicated });
      for (const row of dedicatedRows) {
        if (!hasAccountPositionOrPending(row.uid)) {
          store.deletePoolAccount(row.accountId);
          posModeByUid.delete(row.uid);
          balanceByUid.delete(row.uid);
          mainUidByUid.delete(row.uid);
        }
      }
      return view;
    },

    async addPoolAccount(body: unknown, signal: AbortSignal): Promise<OkxKoruPoolMutationResult> {
      assertCanMutatePool(500);
      if (!isObject(body)) {
        throw new ContractError(400, 'invalid_body', '新增池账户请求体须为对象');
      }
      const kind = body.kind;
      if (kind !== 'dedicated' && kind !== 'native' && kind !== 'oil') {
        throw new ContractError(400, 'invalid_body', '账户类型 kind 须为 dedicated、native 或 oil');
      }
      assertAllowedBodyKeys(
        body,
        kind === 'dedicated' ? ALLOWED_ADD_POOL_ACCOUNT_KEYS : ALLOWED_ADD_PLATFORM_POOL_ACCOUNT_KEYS,
        '新增池账户请求体',
        false,
      );
      const label = validatePoolLabel(body.label);
      const maxEwySharesOverride = parseOptionalShareCap(body.maxEwySharesOverride, 1, 50_000, '单账户 EWY 硬帽覆写');
      const maxKoruSharesOverride = parseOptionalShareCap(body.maxKoruSharesOverride, 1, 500_000, '单账户 KORU 硬帽覆写');
      const enabled = body.enabled === undefined ? true : body.enabled;
      if (typeof enabled !== 'boolean') {
        throw new ContractError(400, 'invalid_body', 'enabled 须为布尔值');
      }

      // 若之前仅有磁盘 v1 专户或活跃虚拟 native/oil 槽位尚未入库 pool_accounts，先无损物化，防迁移后丢失来源与重名冲突
      materializeLegacyPoolEntriesIfNeeded();
      assertPoolCapacityAvailable(kind);
      assertUniquePoolLabel(label);
      const existingUids = collectAllExistingPoolUids();

      const canMutate = (): void => {
        assertCanMutatePool(500);
        assertPoolCapacityAvailable(kind);
      };

      let savedAccountId: string;
      let savedUid: string;
      let savedMainUid: string | null;
      let savedPosMode: OkxPosMode;

      if (kind === 'dedicated') {
        const accountId = `acc-${randomUUID().slice(0, 8)}`;
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
        const apiSecret = typeof body.apiSecret === 'string' ? body.apiSecret : '';
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';

        const added = await accounts.addDedicatedEntry(
          {
            accountId,
            label,
            apiKey,
            apiSecret,
            passphrase,
            existingUids,
            canMutate,
          },
          signal,
        );

        try {
          canMutate();
          assertUniquePoolLabel(added.label);
          const ts = now();
          store.upsertPoolAccount(
            {
              accountId: added.accountId,
              kind: 'dedicated',
              uid: added.uid,
              mainUid: added.mainUid,
              label: added.label,
              enabled,
              maxEwySharesOverride,
              maxKoruSharesOverride,
              posMode: added.posMode,
              createdAt: ts,
              updatedAt: ts,
            },
            { bumpRevision: true },
          );
        } catch (err) {
          await accounts.removeDedicatedEntry(added.accountId).catch(() => undefined);
          throw err;
        }

        savedAccountId = added.accountId;
        savedUid = added.uid;
        savedMainUid = added.mainUid;
        savedPosMode = added.posMode;
      } else {
        const slotId = kind === 'native' ? SLOT_NATIVE_ID : SLOT_OIL_ID;
        if (store.getPoolAccount(slotId)) {
          throw new ContractError(409, 'duplicate_uid', `${defaultLabelForKind(kind)} 已接入账户池，无需重复添加`);
        }
        const resolved = accounts.resolve(kind);
        if (existingUids.has(resolved.uid)) {
          throw new ContractError(
            409,
            'duplicate_uid',
            `OKX 账户 ${maskOkx(resolved.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
          );
        }

        let verified;
        try {
          verified = await withPhaseSignal(
            VERIFY_PLATFORM_TIMEOUT_MS,
            verifySignal => client.readAccountConfig(resolved.credentials, verifySignal),
            [signal],
          );
        } catch (err) {
          if (err instanceof ContractError) throw err;
          if (err instanceof OkxKoruClientError) {
            if (err.code === 'read_only_key_rejected') {
              throw new ContractError(400, 'read_only_key_rejected', err.message);
            }
            if (/权限|IP|模式|账户级别/.test(err.message)) {
              throw new ContractError(400, 'okx_denied', err.message);
            }
            throw new ContractError(503, 'okx_unavailable', err.message);
          }
          throw new ContractError(503, 'okx_unavailable', `暂时无法向 OKX 核验平台账户配置：${sanitizeErrorText(err)}`);
        }

        if (!OKX_USER_ID.test(verified.uid)) {
          throw new ContractError(503, 'okx_unavailable', '暂时无法向 OKX 核实平台账户 UID，请稍后重试');
        }
        if (verified.uid !== resolved.uid) {
          throw new ContractError(409, 'uid_mismatch', 'OKX 实盘返回 UID 与平台配置账户不一致，拒绝接入');
        }

        canMutate();
        assertUniquePoolLabel(label);
        const freshExistingUids = collectAllExistingPoolUids();
        if (freshExistingUids.has(verified.uid) || store.getPoolAccount(slotId)) {
          throw new ContractError(
            409,
            'duplicate_uid',
            `OKX 账户 ${maskOkx(verified.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
          );
        }

        const ts = now();
        store.upsertPoolAccount(
          {
            accountId: slotId,
            kind,
            uid: verified.uid,
            mainUid: verified.mainUid,
            label,
            enabled,
            maxEwySharesOverride,
            maxKoruSharesOverride,
            posMode: verified.posMode,
            createdAt: ts,
            updatedAt: ts,
          },
          { bumpRevision: true },
        );

        savedAccountId = slotId;
        savedUid = verified.uid;
        savedMainUid = verified.mainUid;
        savedPosMode = verified.posMode;
      }

      posModeByUid.set(savedUid, savedPosMode);
      if (savedMainUid) mainUidByUid.set(savedUid, savedMainUid);

      const config = store.getConfig();
      const pool = buildPoolView(config, now());
      const account = pool.accounts.find(a => a.accountId === savedAccountId)!;
      const accountView = buildAccountView(config);
      return { account, pool, accountView };
    },

    async rotatePoolAccountCredentials(body: unknown, signal: AbortSignal): Promise<OkxKoruPoolMutationResult> {
      assertCanMutatePool(500);
      if (!isObject(body)) {
        throw new ContractError(400, 'invalid_body', '轮换凭据请求体须为对象');
      }
      assertAllowedBodyKeys(body, ALLOWED_ROTATE_POOL_CREDENTIAL_KEYS, '轮换凭据请求体', false);
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
      if (!accountId) {
        throw new ContractError(400, 'invalid_body', '缺少有效的 accountId');
      }

      materializeLegacyPoolEntriesIfNeeded();
      const rec = store.getPoolAccount(accountId);
      if (!rec) {
        throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${accountId}`);
      }
      if (rec.kind !== 'dedicated') {
        throw new ContractError(400, 'okx_account', '仅独立专户支持凭据轮换，平台复用账户请到原账户管理页更新');
      }

      const rotated = await accounts.rotateDedicatedEntry(
        {
          accountId: rec.accountId,
          apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
          apiSecret: typeof body.apiSecret === 'string' ? body.apiSecret : '',
          passphrase: typeof body.passphrase === 'string' ? body.passphrase : '',
          expectedUid: rec.uid,
          canMutate: () => assertCanMutatePool(500),
        },
        signal,
      );

      store.upsertPoolAccount(
        {
          ...rec,
          mainUid: rotated.mainUid,
          posMode: rotated.posMode,
          updatedAt: now(),
        },
        { bumpRevision: true },
      );

      posModeByUid.set(rec.uid, rotated.posMode);
      if (rotated.mainUid) mainUidByUid.set(rec.uid, rotated.mainUid);

      const config = store.getConfig();
      const pool = buildPoolView(config, now());
      const account = pool.accounts.find(a => a.accountId === rec!.accountId)!;
      const accountView = buildAccountView(config);
      return { account, pool, accountView };
    },

    async updatePoolAccount(body: unknown, requestId: string, subject: string): Promise<OkxKoruPoolMutationResult> {
      return runIdempotent(requestId, subject, 'okx-account-update', body, async payloadHash => {
        assertCanMutatePool(409);
        if (!isObject(body)) {
          throw new ContractError(400, 'invalid_body', '更新池账户请求体须为对象');
        }
        assertAllowedBodyKeys(body, ALLOWED_UPDATE_POOL_ACCOUNT_KEYS, '更新池账户请求体');
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
        if (!accountId) {
          throw new ContractError(400, 'invalid_body', '缺少有效的 accountId');
        }
        let expectedPoolRevision: number | undefined;
        if (body.expectedPoolRevision !== undefined) {
          if (!Number.isSafeInteger(body.expectedPoolRevision)) {
            throw new ContractError(409, 'pool_revision_conflict', `账户池版本无效（期望 ${String(body.expectedPoolRevision)}）`);
          }
          expectedPoolRevision = Number(body.expectedPoolRevision);
          const curRev = store.getPoolRevision();
          if (expectedPoolRevision !== curRev) {
            throw new ContractError(
              409,
              'pool_revision_conflict',
              `账户池版本冲突（期望 ${expectedPoolRevision}，当前 ${curRev}），请刷新后重试`,
            );
          }
        }

        // 先定位已有池记录或有效虚拟投影槽位（slot-native / slot-oil / 磁盘 v1 专户），全部校验通过后再无损物化落库
        const curConfigForLookup = store.getConfig();
        const existingPersisted = store.getPoolAccount(accountId);
        const virtualMatch = !existingPersisted
          ? listEffectivePoolAccounts(curConfigForLookup).entries.find(
            e => e.isVirtual && e.record.accountId === accountId,
          )?.record ?? null
          : null;
        const rec = existingPersisted ?? virtualMatch;
        if (!rec) {
          throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${accountId}`);
        }

        const nextLabel = body.label !== undefined ? validatePoolLabel(body.label) : rec.label;
        if (nextLabel !== rec.label) {
          assertUniquePoolLabel(nextLabel, rec.accountId);
        }

        let nextEnabled = rec.enabled;
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') {
            throw new ContractError(400, 'invalid_body', 'enabled 须为布尔值');
          }
          nextEnabled = body.enabled;
        }

        const nextMaxEwy = body.maxEwySharesOverride !== undefined
          ? parseOptionalShareCap(body.maxEwySharesOverride, 1, 50_000, '单账户 EWY 硬帽覆写')
          : rec.maxEwySharesOverride;
        const nextMaxKoru = body.maxKoruSharesOverride !== undefined
          ? parseOptionalShareCap(body.maxKoruSharesOverride, 1, 500_000, '单账户 KORU 硬帽覆写')
          : rec.maxKoruSharesOverride;

        const prevLabel = rec.label;
        let diskLabelUpdated = false;
        if (rec.kind === 'dedicated' && nextLabel !== prevLabel) {
          await accounts.updateDedicatedEntryLabel(rec.accountId, nextLabel, () => {
            assertCanMutatePool(409);
            if (expectedPoolRevision !== undefined && store.getPoolRevision() !== expectedPoolRevision) {
              throw new ContractError(409, 'pool_revision_conflict', '账户池版本已变更，请刷新后重试');
            }
          });
          diskLabelUpdated = true;
        }

        const nextRec: OkxKoruPoolAccountRecord = {
          ...rec,
          label: nextLabel,
          enabled: nextEnabled,
          maxEwySharesOverride: nextMaxEwy,
          maxKoruSharesOverride: nextMaxKoru,
          updatedAt: now(),
        };

        try {
          return store.transaction(() => {
            assertCanMutatePool(409);
            materializeLegacyPoolEntriesIfNeeded(accountId);
            assertUniquePoolLabel(nextRec.label, nextRec.accountId);
            store.upsertPoolAccount(nextRec, {
              bumpRevision: true,
              ...(expectedPoolRevision !== undefined ? { expectedPoolRevision } : {}),
            });
            const config = store.getConfig();
            const pool = buildPoolView(config, now());
            const account = pool.accounts.find(a => a.accountId === nextRec.accountId)!;
            const accountView = buildAccountView(config);
            const result: OkxKoruPoolMutationResult = { account, pool, accountView };
            store.saveTradeRequest({
              requestId,
              subject,
              operation: 'okx-account-update',
              state: 'accepted',
              rejectionCode: null,
              referenceKind: 'pool_account',
              referenceId: nextRec.accountId,
              payloadHash,
              responseJson: JSON.stringify(result),
              acceptedAt: now(),
            });
            return result;
          });
        } catch (err) {
          if (diskLabelUpdated) {
            await accounts.updateDedicatedEntryLabel(rec.accountId, prevLabel).catch(() => undefined);
          }
          throw err;
        }
      });
    },

    async removePoolAccount(body: unknown, requestId: string, subject: string): Promise<OkxKoruPoolRemoveResult> {
      return runIdempotent(requestId, subject, 'okx-account-remove', body, async payloadHash => {
        options.assertWriter?.();
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，禁止移除账户');
        }
        if (activeJob !== null) {
          throw new ContractError(409, 'job_in_progress', '存在正在运行的任务，禁止移除池账户');
        }
        const block = isLedgerBlocked();
        if (block.blocked) {
          throw new ContractError(409, 'account_has_position', `账本已锁定（ledgerBlocked），禁止移除池账户：${block.reason ?? ''}`);
        }
        if (!isObject(body)) {
          throw new ContractError(400, 'invalid_body', '移除池账户请求体须为对象');
        }
        assertAllowedBodyKeys(body, ALLOWED_REMOVE_POOL_ACCOUNT_KEYS, '移除池账户请求体');
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
        if (!accountId) {
          throw new ContractError(400, 'invalid_body', '缺少有效的 accountId');
        }

        let expectedPoolRevision: number | undefined;
        if (body.expectedPoolRevision !== undefined) {
          if (!Number.isSafeInteger(body.expectedPoolRevision)) {
            throw new ContractError(409, 'pool_revision_conflict', `账户池版本无效（期望 ${String(body.expectedPoolRevision)}）`);
          }
          expectedPoolRevision = Number(body.expectedPoolRevision);
          const curRev = store.getPoolRevision();
          if (expectedPoolRevision !== curRev) {
            throw new ContractError(
              409,
              'pool_revision_conflict',
              `账户池版本冲突（期望 ${expectedPoolRevision}，当前 ${curRev}），请刷新后重试`,
            );
          }
        }

        materializeLegacyPoolEntriesIfNeeded();
        const rec = store.getPoolAccount(accountId);
        if (!rec) {
          throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${accountId}`);
        }

        const assertRemovable = (): void => {
          options.assertWriter?.();
          if (activeJob !== null) {
            throw new ContractError(409, 'job_in_progress', '存在正在运行的任务，禁止移除池账户');
          }
          if (isLedgerBlocked().blocked) {
            throw new ContractError(409, 'account_has_position', '账本已锁定（ledgerBlocked），禁止移除池账户');
          }
          if (expectedPoolRevision !== undefined && store.getPoolRevision() !== expectedPoolRevision) {
            throw new ContractError(409, 'pool_revision_conflict', '账户池版本已变更，请刷新后重试');
          }
          const ap = getEffectiveAccountPosition(rec.uid);
          if (ap && (ap.position.status !== 'flat' || !isZero(ap.position.ewyQty) || !isZero(ap.position.koruQty))) {
            throw new ContractError(
              409,
              'account_has_position',
              `账户「${rec.label}」仍持有未平仓位或处于 attention 状态（status=${ap.position.status}，EWY=${ap.position.ewyQty}，KORU=${ap.position.koruQty}），禁止移除`,
            );
          }
          if (listUnresolvedOrdersForUid(rec.uid).length > 0) {
            throw new ContractError(
              409,
              'account_has_position',
              `账户「${rec.label}」仍有未结清委托，请先执行原号核单后再移除`,
            );
          }
          if (store.getAccountSettledBarriers(rec.uid).length > 0) {
            throw new ContractError(
              409,
              'account_has_position',
              `账户「${rec.label}」仍有未清理的 L234 已结清屏障，请先核单确认零挂单后再移除`,
            );
          }
        };

        assertRemovable();

        if (rec.kind === 'dedicated') {
          await accounts.removeDedicatedEntry(rec.accountId, assertRemovable);
        }

        const result = store.transaction(() => {
          assertRemovable();
          store.deletePoolAccount(
            rec.accountId,
            expectedPoolRevision !== undefined ? { expectedPoolRevision } : undefined,
          );
          posModeByUid.delete(rec.uid);
          balanceByUid.delete(rec.uid);
          mainUidByUid.delete(rec.uid);
          inflightEwyByUid.delete(rec.uid);

          const config = store.getConfig();
          const pool = buildPoolView(config, now());
          const accountView = buildAccountView(config);
          const out: OkxKoruPoolRemoveResult = {
            removedAccountId: rec.accountId,
            pool,
            accountView,
          };
          store.saveTradeRequest({
            requestId,
            subject,
            operation: 'okx-account-remove',
            state: 'accepted',
            rejectionCode: null,
            referenceKind: 'pool_account',
            referenceId: rec.accountId,
            payloadHash,
            responseJson: JSON.stringify(out),
            acceptedAt: now(),
          });
          return out;
        });

        return result;
      });
    },

    async previewOpen(body: unknown, signal: AbortSignal): Promise<OkxKoruOpenPreview> {
      const block = isLedgerBlocked();
      if (block.blocked) {
        throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止开仓：${block.reason ?? ''}`);
      }
      if (activeJob !== null) {
        throw new ContractError(409, 'job_in_progress', '已有在途任务执行中，请等待当前任务结束');
      }
      const config = store.getConfig();
      const ledger = store.getLedgerState();
      const effectivePositions = listEffectiveAccountPositions();
      const anyAttention = effectivePositions.some(ap => ap.position.status === 'attention')
        || ledger.position.status === 'attention';
      if (config.poolFaultPolicy === 'pause_all' && anyAttention) {
        throw new ContractError(
          409,
          'pool_paused_by_fault',
          `账户池存在待人工核对（attention）账户且故障策略为 pause_all，已禁止新开仓：${ledger.position.attentionReason ?? ''}`,
        );
      }

      const raw = body == null ? {} : body;
      if (!isObject(raw)) throw new ContractError(400, 'invalid_body', '开仓预览参数须为对象');

      const totalNotionalUsd = raw.totalNotionalUsd === undefined ? config.defaultTotalNotionalUsd : Number(raw.totalNotionalUsd);
      const sliceEwyNotionalUsd = raw.sliceEwyNotionalUsd === undefined ? config.defaultSliceEwyNotionalUsd : Number(raw.sliceEwyNotionalUsd);
      const slippageBp = raw.slippageBp === undefined ? config.slippageBp : Number(raw.slippageBp);
      const maxChaseTicks = raw.maxChaseTicks === undefined ? config.maxChaseTicks : Number(raw.maxChaseTicks);
      const maxRepostsPerSlice = raw.maxRepostsPerSlice === undefined ? config.maxRepostsPerSlice : Number(raw.maxRepostsPerSlice);
      const sliceIntervalSec = raw.sliceIntervalSec === undefined ? config.sliceIntervalSec : Number(raw.sliceIntervalSec);

      if (!Number.isFinite(totalNotionalUsd) || totalNotionalUsd <= 0 || totalNotionalUsd > config.maxTotalNotionalUsd) {
        throw new ContractError(400, 'invalid_notional', `总名义额须在 (0, ${config.maxTotalNotionalUsd}] USD 之间`);
      }
      if (!Number.isFinite(sliceEwyNotionalUsd) || sliceEwyNotionalUsd <= 0) {
        throw new ContractError(400, 'invalid_slice', '单批 EWY 名义上限须为正数');
      }
      if (!Number.isFinite(slippageBp) || slippageBp < 1 || slippageBp > 500) {
        throw new ContractError(400, 'invalid_slippage', '滑点保护须在 1–500 bp 之间');
      }
      if (!Number.isInteger(maxChaseTicks) || maxChaseTicks < 0 || maxChaseTicks > 50) {
        throw new ContractError(400, 'invalid_chase', '追价 tick 上限须为 0–50 的整数');
      }
      if (!Number.isInteger(maxRepostsPerSlice) || maxRepostsPerSlice < 0 || maxRepostsPerSlice > 50) {
        throw new ContractError(400, 'invalid_reposts', '单批重挂上限须为 0–50 的整数');
      }
      if (!Number.isFinite(sliceIntervalSec) || sliceIntervalSec < 0 || sliceIntervalSec > 300) {
        throw new ContractError(400, 'invalid_interval', '批间间隔须在 0–300 秒之间');
      }

      let requestedAccountIds: string[] | null = null;
      if (raw.accountIds !== undefined) {
        if (!Array.isArray(raw.accountIds) || raw.accountIds.length === 0) {
          throw new ContractError(400, 'invalid_body', 'accountIds 须为非空账户编号数组');
        }
        const dedup = new Set<string>();
        for (const item of raw.accountIds) {
          if (typeof item !== 'string' || !item.trim()) {
            throw new ContractError(400, 'invalid_body', 'accountIds 中的每一项须为非空字符串');
          }
          dedup.add(item.trim());
        }
        requestedAccountIds = [...dedup];
      }

      const cutoffUtcMs = computeNyCutoffUtcMs(OKX_KORU_EX_DATE);
      if (now() >= cutoffUtcMs) {
        throw new ContractError(409, 'past_cutoff', '已过 2026-12-29 09:00 UTC+8 除息切价时刻，禁止新开仓');
      }

      await refreshMarketInternal(signal);
      const t = now();
      const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
      if (!freshness.fresh || !freshness.indexFresh || !latestEwy.spec || !latestKoru.spec || !latestEwy.bestBid || !latestKoru.bestBid || !latestEwy.indexPrice || !latestKoru.indexPrice) {
        throw new ContractError(409, 'index_stale', freshness.staleReason ?? '双腿盘口或指数价不新鲜，拒绝预览开仓');
      }

      const { entries: poolEntries, legacySingleMode } = listEffectivePoolAccounts(config);
      if (poolEntries.length === 0) {
        // 一期兼容：若单账户来源是 native/oil 且存在逐仓/未配置，抛出精确原因
        if (legacySingleMode && config.accountSource !== 'dedicated') {
          accounts.resolve(config.accountSource);
        }
        throw new ContractError(409, 'pool_empty', 'OKX 多账户凭据池为空，请先录入专户或接入平台全仓账户');
      }

      let selectedRecords: OkxKoruPoolAccountRecord[];
      if (requestedAccountIds !== null) {
        const byId = new Map(poolEntries.map(e => [e.record.accountId, e.record]));
        selectedRecords = [];
        for (const id of requestedAccountIds) {
          const rec = byId.get(id);
          if (!rec) {
            throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${id}`);
          }
          if (!rec.enabled) {
            throw new ContractError(409, 'account_disabled', `账户「${rec.label}」已停用，禁止参与新开仓`);
          }
          selectedRecords.push(rec);
        }
      } else {
        selectedRecords = poolEntries.filter(e => e.record.enabled).map(e => e.record);
        if (selectedRecords.length === 0) {
          throw new ContractError(409, 'no_enabled_accounts', '账户池中没有已启用的全仓账户，无法分配开仓令牌');
        }
      }

      interface InspectedOpenAccount {
        record: OkxKoruPoolAccountRecord;
        ap: OkxKoruAccountPositionRecord;
        resolved: ResolvedOkxAccount | null;
        posMode: OkxPosMode;
        availUsdt: string | null;
        mgnRatio: string | null;
        ewyLeverage: string | null;
        koruLeverage: string | null;
        skippedReason: string | null;
      }

      const inspected = await mapWithConcurrency(selectedRecords, MAX_REFRESH_CONCURRENCY, async (rec): Promise<InspectedOpenAccount> => {
        const ap = getOrCreateAccountPosition(rec.uid, rec.accountId, rec.kind);
        if (ap.position.status === 'attention' || listUnresolvedOrdersForUid(rec.uid).length > 0) {
          if (requestedAccountIds !== null) {
            throw new ContractError(409, 'position_attention', `账户「${rec.label}」处于 attention 待核对状态，禁止新开仓`);
          }
          return {
            record: rec,
            ap,
            resolved: null,
            posMode: posModeByUid.get(rec.uid) ?? rec.posMode ?? 'one-way',
            availUsdt: balanceByUid.get(rec.uid)?.availUsdt ?? null,
            mgnRatio: balanceByUid.get(rec.uid)?.mgnRatio ?? null,
            ewyLeverage: balanceByUid.get(rec.uid)?.ewyLeverage ?? null,
            koruLeverage: balanceByUid.get(rec.uid)?.koruLeverage ?? null,
            skippedReason: '账户处于待人工核对（attention）状态，已按 isolate_faulty 隔离跳过',
          };
        }

        let resolved: ResolvedOkxAccount;
        try {
          resolved = accounts.resolveEntry({
            accountId: rec.accountId,
            kind: rec.kind,
            expectedUid: rec.uid,
          });
        } catch (err) {
          if (selectedRecords.length === 1 || requestedAccountIds !== null || (err instanceof ContractError && err.code === 'okx_account_revoked')) {
            throw err;
          }
          return {
            record: rec,
            ap,
            resolved: null,
            posMode: posModeByUid.get(rec.uid) ?? rec.posMode ?? 'one-way',
            availUsdt: null,
            mgnRatio: null,
            ewyLeverage: null,
            koruLeverage: null,
            skippedReason: sanitizeErrorText(err),
          };
        }

        const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'open') ?? [];
        if (conflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `账户「${rec.label}」同 OKX UID 存在跨模块合约占用冲突：${conflicts.join('、')}`);
        }

        const [acctCfg, bal, lev] = await Promise.all([
          client.readAccountConfig(resolved.credentials, signal),
          client.readBalance(resolved.credentials, signal),
          client.readLeverageInfo(resolved.credentials, signal),
        ]);
        if (acctCfg.uid !== resolved.uid) {
          throw new ContractError(409, 'uid_mismatch', `账户「${rec.label}」OKX 实盘返回 UID 与已配置账户不一致`);
        }
        posModeByUid.set(acctCfg.uid, acctCfg.posMode);
        if (acctCfg.mainUid) mainUidByUid.set(acctCfg.uid, acctCfg.mainUid);
        balanceByUid.set(acctCfg.uid, {
          equityUsd: bal.equityUsd,
          availUsdt: bal.availUsdt,
          imUsd: bal.imUsd,
          mmUsd: bal.mmUsd,
          mgnRatio: bal.mgnRatio,
          marginBufferPct: computeMarginBufferPct(bal.equityUsd, bal.mmUsd),
          ewyLeverage: lev.ewyLeverage,
          koruLeverage: lev.koruLeverage,
          fetchedAt: now(),
        });

        let skippedReason: string | null = null;
        if (
          config.minMarginRatioAlarm > 0
          && bal.mgnRatio !== null
          && Number.isFinite(Number(bal.mgnRatio))
          && Number(bal.mgnRatio) < config.minMarginRatioAlarm
        ) {
          skippedReason = `保证金率（${bal.mgnRatio}）低于告警阈值 ${config.minMarginRatioAlarm}`;
        } else if (
          config.minAccountAvailMarginUsd > 0
          && (bal.availUsdt === null || !Number.isFinite(Number(bal.availUsdt)) || Number(bal.availUsdt) < config.minAccountAvailMarginUsd)
        ) {
          skippedReason = `可用保证金（${bal.availUsdt ?? '未知'}）低于单号最低门控 $${config.minAccountAvailMarginUsd}`;
        }

        return {
          record: rec,
          ap,
          resolved,
          posMode: acctCfg.posMode,
          availUsdt: bal.availUsdt,
          mgnRatio: bal.mgnRatio,
          ewyLeverage: lev.ewyLeverage,
          koruLeverage: lev.koruLeverage,
          skippedReason,
        };
      });

      const healthyInspected = inspected.filter(i => i.resolved !== null && i.skippedReason === null);
      if (healthyInspected.length === 0) {
        if (inspected.every(i => i.ap.position.status === 'attention')) {
          throw new ContractError(409, 'position_attention', '所有候选账户均处于 attention 待核对状态，禁止新开仓');
        }
        throw new ContractError(
          409,
          'no_enabled_accounts',
          inspected.map(i => `${i.record.label}：${i.skippedReason ?? '不可用'}`).join('；'),
        );
      }

      const ewyTargetNotionalUsd = round2(totalNotionalUsd * 0.75);
      const koruTargetNotionalUsd = round2(totalNotionalUsd * 0.25);

      if (ewyTargetNotionalUsd > Number(latestEwy.spec.maxLmtAmt) || koruTargetNotionalUsd > Number(latestKoru.spec.maxLmtAmt)) {
        throw new ContractError(400, 'exceeds_max_lmt_amt', '目标名义额超过 OKX 单笔限价名义上限 maxLmtAmt');
      }

      const rawTargetEwyQty = divFloorToStep(numberToDecimal(ewyTargetNotionalUsd), latestEwy.bestBid, latestEwy.spec.lotSz);
      if (cmp(rawTargetEwyQty, latestEwy.spec.minSz) < 0) {
        throw new ContractError(400, 'qty_below_min', `折算 EWY 目标股数 ${rawTargetEwyQty} 小于最小下单量 ${latestEwy.spec.minSz}`);
      }
      const rawEstKoruQty = computeKoruHedgeQty(rawTargetEwyQty, latestEwy.indexPrice, latestKoru.indexPrice, latestKoru.spec.lotSz);
      if (cmp(rawEstKoruQty, latestKoru.spec.minSz) < 0) {
        throw new ContractError(400, 'qty_below_min', `折算 KORU 对冲张数 ${rawEstKoruQty} 小于最小下单量 ${latestKoru.spec.minSz}`);
      }

      const candidateInputs: PoolOpenCandidateInput[] = inspected.map(item => ({
        accountId: item.record.accountId,
        label: item.record.label,
        uidMasked: maskOkx(item.record.uid) ?? '***',
        posMode: item.posMode,
        currentEwyQty: item.ap.position.ewyQty,
        currentKoruQty: item.ap.position.koruQty,
        effectiveMaxEwyShares: effectiveMaxEwyShares(item.record, config),
        effectiveMaxKoruShares: effectiveMaxKoruShares(item.record, config),
        availUsdt: item.availUsdt,
        ewyLeverage: item.ewyLeverage,
        koruLeverage: item.koruLeverage,
        skippedReason: item.skippedReason,
      }));

      const plan = planPoolOpen({
        candidates: candidateInputs,
        targetTotalEwyQty: rawTargetEwyQty,
        sliceEwyNotionalUsd,
        ewyBestBid: latestEwy.bestBid,
        ewyIndexPx: latestEwy.indexPrice,
        koruIndexPx: latestKoru.indexPrice,
        ewyLotSz: latestEwy.spec.lotSz,
        ewyMinSz: latestEwy.spec.minSz,
        ewyMaxLmtAmt: latestEwy.spec.maxLmtAmt,
        koruLotSz: latestKoru.spec.lotSz,
        koruMinSz: latestKoru.spec.minSz,
      });

      if (plan.tooManySlices) {
        throw new ContractError(
          400,
          'too_many_slices',
          `预计分批数超过上限 ${MAX_PLANNED_SLICES}，请调大单批 EWY 名义上限`,
        );
      }
      if (plan.allCapped || isZero(plan.allocatedEwyQty)) {
        throw new ContractError(
          409,
          'pool_all_capped',
          '所有已启用健康账户均已达到 EWY（默认 935 股 40× 甜点档）或 KORU 硬帽上限，无法继续分摊新开仓',
        );
      }

      const ewyMakerBidPx = latestEwy.bestBid;
      const koruEstIocLimitPx = computeIocLimitPx('sell', latestKoru.bestBid, slippageBp, latestKoru.spec.tickSz);
      const metrics = computeOkxKoruMetrics({
        config,
        ewy: latestEwy,
        koru: latestKoru,
        position: ledger.position,
        now: t,
      });

      const actualEwyNotional = round2(Number(plan.allocatedEwyQty) * Number(latestEwy.bestBid));
      const actualKoruNotional = round2(Number(plan.estTotalKoruQty) * Number(latestKoru.indexPrice));
      const actualTotalNotional = round2(actualEwyNotional + actualKoruNotional);
      const estRoundTripFeeUsd = round2(
        (isZero(plan.unallocatedEwyQty) ? totalNotionalUsd : actualTotalNotional) * (metrics.roundTripFeeTotalBp / 10_000),
      );

      let totalAvailNum = 0;
      let hasAvail = false;
      let totalReqMargin = 0;
      let hasReqMargin = false;
      for (const alloc of plan.allocations) {
        if (isZero(alloc.plannedEwyQty)) continue;
        if (alloc.availUsdt !== null && Number.isFinite(Number(alloc.availUsdt))) {
          totalAvailNum += Number(alloc.availUsdt);
          hasAvail = true;
        }
        if (alloc.estRequiredMarginUsd !== null) {
          totalReqMargin += alloc.estRequiredMarginUsd;
          hasReqMargin = true;
        }
      }
      const estRequiredMarginUsd = hasReqMargin ? round2(totalReqMargin) : null;
      const availUsdtSummary = hasAvail ? round2(totalAvailNum).toFixed(2) : null;

      const warnings: string[] = [];
      if (!isZero(plan.unallocatedEwyQty)) {
        warnings.push(`受各账户 EWY/KORU 硬帽限制，仍有 ${plan.unallocatedEwyQty} 股 EWY 未分摊；本次将按全池剩余容量 ${plan.allocatedEwyQty} 股轮转建仓`);
      }
      for (const alloc of plan.allocations) {
        if (isZero(alloc.plannedEwyQty)) continue;
        if (alloc.availUsdt !== null && alloc.estRequiredMarginUsd !== null && Number(alloc.availUsdt) < alloc.estRequiredMarginUsd) {
          warnings.push(`账户「${alloc.label}」全仓可用 USDT（$${alloc.availUsdt}）低于估算所需保证金（$${alloc.estRequiredMarginUsd}）`);
        }
      }
      if (cmp(plan.allocatedEwyQty, latestEwy.spec.maxMktSz) > 0) {
        warnings.push(`EWY 总股数（${plan.allocatedEwyQty}）高于单笔市价上限 ${latestEwy.spec.maxMktSz}，本策略首腿采用 Post-Only 限价分批执行`);
      }
      if (metrics.koruEntryBasisBp !== null && metrics.koruEntryBasisBp > 120) {
        warnings.push(`KORU 当前贴水较大（${metrics.koruEntryBasisBp} bp），请核对除息安全边际`);
      }

      const activeParticipants: CachedParticipantRef[] = [];
      for (const item of inspected) {
        const alloc = plan.allocations.find(a => a.accountId === item.record.accountId);
        if (!alloc || isZero(alloc.plannedEwyQty)) continue;
        activeParticipants.push({
          accountId: item.record.accountId,
          uid: item.record.uid,
          kind: item.record.kind,
          label: item.record.label,
          positionRevision: item.ap.position.revision,
          effectiveMaxEwy: effectiveMaxEwyShares(item.record, config),
          effectiveMaxKoru: effectiveMaxKoruShares(item.record, config),
          plannedEwyQty: alloc.plannedEwyQty,
          plannedKoruEstQty: alloc.plannedKoruEstQty,
        });
      }

      const lead = healthyInspected[0]!;
      const poolRevision = store.getPoolRevision();
      const preview: OkxKoruOpenPreview = {
        previewId: `okp-open-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        configRevision: config.revision,
        positionRevision: ledger.position.revision,
        accountSource: activeParticipants.length === 1 ? activeParticipants[0]!.kind : config.accountSource,
        uidMasked: activeParticipants.length === 1 ? (maskOkx(activeParticipants[0]!.uid) ?? '***') : `池内 ${activeParticipants.length} 户`,
        posMode: lead.posMode,
        totalNotionalUsd,
        ewyTargetNotionalUsd,
        koruTargetNotionalUsd,
        ewyTotalQty: plan.allocatedEwyQty,
        koruEstTotalQty: plan.estTotalKoruQty,
        sliceEwyNotionalUsd,
        plannedSlices: plan.plannedSlices,
        ewyMakerBidPx,
        ewyIndexPx: latestEwy.indexPrice,
        koruIndexPx: latestKoru.indexPrice,
        koruEstIocLimitPx,
        slippageBp,
        maxChaseTicks,
        maxRepostsPerSlice,
        sliceIntervalSec,
        estRoundTripFeeUsd,
        roundTripFeeKoruBp: metrics.roundTripFeeKoruBp,
        koruEntryBasisBp: metrics.koruEntryBasisBp,
        dailyNetFundingKoruBp: metrics.dailyNetFundingKoruBp,
        estRequiredMarginUsd,
        availUsdt: activeParticipants.length === 1 ? lead.availUsdt : availUsdtSummary,
        ewyLeverage: lead.ewyLeverage,
        koruLeverage: lead.koruLeverage,
        poolRevision,
        unallocatedEwyQty: plan.unallocatedEwyQty,
        allocations: plan.allocations,
        warnings,
      };

      putPreview({
        kind: 'open',
        preview,
        poolRevision,
        legacySingleMode,
        participants: activeParticipants,
        ewySpecLotSz: latestEwy.spec.lotSz,
        ewySpecMinSz: latestEwy.spec.minSz,
        ewySpecTickSz: latestEwy.spec.tickSz,
        ewySpecMaxLmtAmt: latestEwy.spec.maxLmtAmt,
        koruSpecLotSz: latestKoru.spec.lotSz,
        koruSpecMinSz: latestKoru.spec.minSz,
        koruSpecTickSz: latestKoru.spec.tickSz,
      });

      return preview;
    },

    async executeOpen(
      body: unknown,
      requestId: string,
      subject: string,
      signal: AbortSignal,
    ): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> {
      return runIdempotent(requestId, subject, 'okx-open', body, async payloadHash => {
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，拒绝新开仓');
        }
        const block = isLedgerBlocked();
        if (block.blocked) {
          throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止开仓：${block.reason ?? ''}`);
        }
        if (activeJob !== null) {
          throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
        }
        if (!isObject(body)) throw new ContractError(400, 'invalid_body', '开仓请求体须为对象');
        const config = store.getConfig();
        const ledger = store.getLedgerState();
        const anyAttention = listEffectiveAccountPositions().some(ap => ap.position.status === 'attention')
          || ledger.position.status === 'attention';
        if (config.poolFaultPolicy === 'pause_all' && anyAttention) {
          throw new ContractError(409, 'pool_paused_by_fault', '账户池存在 attention 待核对账户且策略为 pause_all，禁止新开仓');
        }
        if (now() >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE)) {
          throw new ContractError(409, 'past_cutoff', '已过 2026-12-29 09:00 UTC+8 除息切价时刻，禁止新开仓');
        }

        const cached = consumePreview(body.previewId, 'open', config, ledger.position);
        const pv = cached.preview;

        interface OpenParticipantRuntime {
          accountId: string;
          uid: string;
          uidMasked: string;
          kind: OkxKoruAccountSource;
          label: string;
          resolved: ResolvedOkxAccount;
          posMode: OkxPosMode;
          effectiveMaxEwy: number;
          effectiveMaxKoru: number;
          plannedEwyQty: string;
          plannedKoruEstQty: string;
          reservedEwyNotionalUsd: number;
          reservedKoruNotionalUsd: number;
          reservedNotionalUsd: number;
          usedEwyNotionalUsd: number;
          usedKoruNotionalUsd: number;
          usedNotionalUsd: number;
          lastTokenAt: number;
          faulted: boolean;
          capped: boolean;
          marginSkipped: boolean;
          quotaCapped: boolean;
        }

        const resolvedParticipants: { ref: CachedParticipantRef; resolved: ResolvedOkxAccount }[] = [];
        for (const ref of cached.participants) {
          const resolved = resolveTargetCredentialsStrictUid({
            accountId: ref.accountId,
            label: ref.label,
            kind: ref.kind,
            uid: ref.uid,
          });
          const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'open') ?? [];
          if (conflicts.length > 0) {
            throw new ContractError(409, 'l205_conflict', `账户「${ref.label}」L205 跨模块冲突阻断开仓：${conflicts.join('、')}`);
          }
          resolvedParticipants.push({ ref, resolved });
        }

        const uidLock = await accounts.acquireUidLocks(resolvedParticipants.map(p => p.resolved.uid));
        const quotaReleases: (() => void)[] = [];

        const run = async (): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> => {
          const stopController = new AbortController();
          let jobActivated = false;
          const unhedgedEwyByUid = new Map<string, string>();

          try {
            if (engineStopping) {
              throw new ContractError(409, 'engine_stopping', '引擎正在停机，中止开仓');
            }
            if (activeJob !== null) {
              throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
            }

            // 按参与 UID 逐户预留 L205 配额，任一失败 finally 统一回滚释放
            const initialReservedByUid = new Map<string, { ewy: number; koru: number }>();
            for (const { ref, resolved } of resolvedParticipants) {
              const ewyNotional = round2(Number(ref.plannedEwyQty) * Number(pv.ewyMakerBidPx));
              const koruNotional = round2(Number(ref.plannedKoruEstQty) * Number(pv.koruIndexPx));
              const ewyReserve = ewyNotional > 0 ? ewyNotional : pv.ewyTargetNotionalUsd;
              const koruReserve = koruNotional > 0 ? koruNotional : pv.koruTargetNotionalUsd;
              if (options.checkL205Quota) {
                const r1 = options.checkL205Quota({
                  venue: 'okx',
                  accountKey: `okx:${resolved.uid}`,
                  symbol: OKX_EWY_SYMBOL,
                  action: 'open',
                  additionalNotionalUsd: ewyReserve,
                });
                if (typeof r1 === 'function') quotaReleases.push(r1);
                const r2 = options.checkL205Quota({
                  venue: 'okx',
                  accountKey: `okx:${resolved.uid}`,
                  symbol: OKX_KORU_SYMBOL,
                  action: 'open',
                  additionalNotionalUsd: koruReserve,
                });
                if (typeof r2 === 'function') quotaReleases.push(r2);
              }
              initialReservedByUid.set(resolved.uid, { ewy: ewyReserve, koru: koruReserve });
            }

            // 逐户发单前远端挂单/条件单/逐仓/未归属仓核查
            const runtimes: OpenParticipantRuntime[] = [];
            for (const { ref, resolved } of resolvedParticipants) {
              const ap = getEffectiveAccountPosition(resolved.uid);
              const remote = await runner.preflightRemoteState(resolved, signal, {
                allowRemotePosition: ap?.position.status === 'open',
                expectedUid: ap?.position.bindingUid ?? resolved.uid,
              });
              const initRes = initialReservedByUid.get(resolved.uid) ?? { ewy: 0, koru: 0 };
              runtimes.push({
                accountId: ref.accountId,
                uid: resolved.uid,
                uidMasked: resolved.uidMasked,
                kind: ref.kind,
                label: ref.label,
                resolved,
                posMode: remote.posMode,
                effectiveMaxEwy: ref.effectiveMaxEwy,
                effectiveMaxKoru: ref.effectiveMaxKoru,
                plannedEwyQty: ref.plannedEwyQty,
                plannedKoruEstQty: ref.plannedKoruEstQty,
                reservedEwyNotionalUsd: initRes.ewy,
                reservedKoruNotionalUsd: initRes.koru,
                reservedNotionalUsd: round2(initRes.ewy + initRes.koru),
                usedEwyNotionalUsd: 0,
                usedKoruNotionalUsd: 0,
                usedNotionalUsd: 0,
                lastTokenAt: 0,
                faulted: false,
                capped: false,
                marginSkipped: false,
                quotaCapped: false,
              });
            }

            await refreshMarketInternal(signal);
            const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
            if (!freshness.fresh || !freshness.indexFresh || !latestEwy.bestBid || !latestKoru.bestBid || !latestEwy.indexPrice || !latestKoru.indexPrice) {
              throw new ContractError(409, 'index_stale', freshness.staleReason ?? '开仓前行情或指数价不新鲜，零发单');
            }

            const jobHex14 = randomBytes(7).toString('hex');
            const startTs = now();
            const isPoolScope = runtimes.length > 1;
            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'open',
              status: 'running',
              bindingUid: runtimes[0]!.uid,
              scope: isPoolScope ? 'pool' : 'account',
              targetAccountId: isPoolScope ? null : runtimes[0]!.accountId,
              targetAccountLabel: isPoolScope ? null : runtimes[0]!.label,
              participatingAccountCount: runtimes.length,
              participantUids: runtimes.map(r => r.uid),
              activeTokenUid: null,
              currentAccountId: null,
              currentAccountLabel: null,
              totalTargetEwyQty: pv.ewyTotalQty,
              completedEwyQty: '0',
              completedKoruQty: '0',
              plannedSlices: pv.plannedSlices,
              completedSlices: 0,
              repostCount: 0,
              hedgeRetryCount: 0,
              stopRequested: false,
              stopReason: null,
              errorMessage: null,
              summary: isPoolScope
                ? `全局单令牌轮转开仓（${runtimes.length} 户）：目标 EWY ${pv.ewyTotalQty} 股 / 预估 KORU ${pv.koruEstTotalQty} 张（${pv.plannedSlices} 批）`
                : `分批开仓：目标 EWY ${pv.ewyTotalQty} 股 / 预估 KORU ${pv.koruEstTotalQty} 张（${pv.plannedSlices} 批）`,
              orders: [],
              createdAt: startTs,
              updatedAt: startTs,
              finishedAt: null,
            };

            store.transaction(() => {
              store.upsertJob(job);
              store.saveTradeRequest({
                requestId,
                subject,
                operation: 'okx-open',
                state: 'accepted',
                rejectionCode: null,
                referenceKind: 'job',
                referenceId: job.id,
                payloadHash,
                responseJson: JSON.stringify({ job: maskJobForView(job), position: maskPositionForView(store.getLedgerState().position) }),
                acceptedAt: startTs,
              });
            });

            activeJob = job;
            activeStopController = stopController;
            stopRequested = false;
            jobActivated = true;
            tokenRuntime.rotationOrder = runtimes.map(r => r.accountId);
            tokenRuntime.totalPlannedSteps = pv.plannedSlices;
            tokenRuntime.currentStepIndex = 0;
            tokenRuntime.cooldownUntilMs = null;

            const handleOpenFault = (
              acct: OpenParticipantRuntime,
              reason: string,
              alertSuffix: string,
            ): { haltJob: true; result: { job: OkxKoruJob; position: OkxKoruPosition } } | { haltJob: false } => {
              if (memoryLedgerBlocked) {
                throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? reason);
              }
              acct.faulted = true;
              job.activeTokenUid = null;
              job.currentAccountId = null;
              job.currentAccountLabel = null;
              tokenRuntime.holderAccountId = null;
              tokenRuntime.holderLabel = null;
              tokenRuntime.holderUidMasked = null;

              const curConfig = store.getConfig();
              if (curConfig.poolFaultPolicy === 'pause_all' || runtimes.length === 1) {
                const pos = markJobAndAccountAttention({
                  job,
                  uid: acct.uid,
                  accountId: acct.accountId,
                  accountLabel: acct.label,
                  accountSource: acct.kind,
                  reason,
                  alertKeySuffix: alertSuffix,
                });
                const maskedJob = maskJobForView(job);
                const maskedPos = maskPositionForView(pos);
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                return { haltJob: true, result: { job: maskedJob, position: maskedPos } };
              }

              // isolate_faulty：仅标该号 attention 并告警，其余健康账户继续轮转
              markSingleAccountAttention({
                uid: acct.uid,
                accountId: acct.accountId,
                accountLabel: acct.label,
                accountSource: acct.kind,
                reason,
                alertKey: `okx-koru-attn:${job.id}:${alertSuffix}:${acct.accountId}`,
                alertText: `【除息 OKX 原生故障】开仓任务 ${job.id} 账户「${acct.label}」（${acct.uidMasked}）已隔离转 attention，其余健康账户按 isolate_faulty 继续轮转：${reason}`,
                jobId: job.id,
              });
              commitOrBlockLedger(() => store.upsertJob(job), '隔离故障账户后写盘任务失败', acct.uid);
              return { haltJob: false };
            };

            let tokenSeq = 0;
            let batchIndexCounter = 0;
            let executedSlices = 0;
            let haltedZeroExposure = false;
            let fatalRejected = false;
            let isolatedCount = 0;

            while (executedSlices < pv.plannedSlices && batchIndexCounter < MAX_PLANNED_SLICES) {
              if (stopRequested || engineStopping) break;
              if (memoryLedgerBlocked) {
                throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? '账本已锁定禁止续发新单');
              }
              if (now() >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE)) {
                job.stopReason = '到达除息切价时刻，停止续批';
                break;
              }
              if (batchIndexCounter > 0 && pv.sliceIntervalSec > 0) {
                tokenRuntime.cooldownUntilMs = now() + pv.sliceIntervalSec * 1_000;
                await sleep(pv.sliceIntervalSec * 1_000, stopController.signal);
                tokenRuntime.cooldownUntilMs = null;
                if (stopRequested || engineStopping) break;
              }

              if (batchIndexCounter > 0) {
                try {
                  await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                } catch (err) {
                  if (!stopRequested && !engineStopping) {
                    job.stopReason = `续批前行情刷新失败，安全停批：${sanitizeErrorText(err)}`;
                  }
                  break;
                }
                const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                if (!f.fresh || !f.indexFresh || !latestEwy.bestBid || !latestEwy.indexPrice || !latestKoru.indexPrice) {
                  job.stopReason = f.staleReason ?? '续批前行情或指数价过期，安全停批';
                  break;
                }
                // 可选批间进场贴水与日化净资金费门控复核（指标缺失按 fail-closed 停发剩余批次）
                const curCfg = store.getConfig();
                const stepMetrics = computeOkxKoruMetrics({
                  config: curCfg,
                  ewy: latestEwy,
                  koru: latestKoru,
                  position: store.getLedgerState().position,
                  now: now(),
                });
                if (curCfg.maxEntryBasisKoruBp !== null) {
                  if (stepMetrics.netEntryBasisKoruBp === null) {
                    job.stopReason = `批间进场综合贴水门控已开启（上限 ${curCfg.maxEntryBasisKoruBp} bp），但当前贴水指标不可用，按 fail-closed 安全停批`;
                    break;
                  }
                  if (stepMetrics.netEntryBasisKoruBp > curCfg.maxEntryBasisKoruBp) {
                    job.stopReason = `批间进场综合贴水 ${stepMetrics.netEntryBasisKoruBp} bp 超过上限 ${curCfg.maxEntryBasisKoruBp} bp，安全停批`;
                    break;
                  }
                }
                if (curCfg.maxDailyFundingKoruBp !== null) {
                  if (stepMetrics.dailyNetFundingKoruBp === null) {
                    job.stopReason = `批间日化净资金费门控已开启（上限 ${curCfg.maxDailyFundingKoruBp} bp），但当前资金费率指标不可用，按 fail-closed 安全停批`;
                    break;
                  }
                  if (stepMetrics.dailyNetFundingKoruBp > curCfg.maxDailyFundingKoruBp) {
                    job.stopReason = `批间日化净资金费 ${stepMetrics.dailyNetFundingKoruBp} bp 超过上限 ${curCfg.maxDailyFundingKoruBp} bp，安全停批`;
                    break;
                  }
                }
              }

              const remTargetEwy = cmp(pv.ewyTotalQty, job.completedEwyQty) > 0
                ? sub(pv.ewyTotalQty, job.completedEwyQty)
                : '0';
              if (cmp(remTargetEwy, cached.ewySpecMinSz) < 0) break;

              // 选取下一个水位最低且健康、未满帽、保证金与 L205 配额充足的账户接管全局唯一令牌
              const curConfig = store.getConfig();
              const sliceNotionalCap = Math.min(pv.sliceEwyNotionalUsd, Number(cached.ewySpecMaxLmtAmt));
              const maxSliceEwy = divFloorToStep(numberToDecimal(sliceNotionalCap), latestEwy.bestBid!, cached.ewySpecLotSz);
              const hardMaxLmtEwy = divFloorToStep(cached.ewySpecMaxLmtAmt, latestEwy.bestBid!, cached.ewySpecLotSz);
              let picked: { acct: OpenParticipantRuntime; headroomEwy: string; sliceTargetEwy: string } | null = null;
              let pauseJobResult: { job: OkxKoruJob; position: OkxKoruPosition } | null = null;
              let lastQuotaSkipReason: string | null = null;

              for (;;) {
                const eligible: { acct: OpenParticipantRuntime; ewyQty: string; headroomEwy: string }[] = [];
                for (const rt of runtimes) {
                  if (rt.faulted || rt.capped || rt.marginSkipped || rt.quotaCapped) continue;
                  const ap = getOrCreateAccountPosition(rt.uid, rt.accountId, rt.kind);
                  if (ap.position.status === 'attention') {
                    rt.faulted = true;
                    continue;
                  }
                  const { headroomEwy } = computeAccountOpenHeadroomEwy({
                    currentEwyQty: ap.position.ewyQty,
                    inflightEwyQty: inflightEwyByUid.get(rt.uid) ?? '0',
                    currentKoruQty: ap.position.koruQty,
                    effectiveMaxEwy: rt.effectiveMaxEwy,
                    effectiveMaxKoru: rt.effectiveMaxKoru,
                    ewyIndexPx: latestEwy.indexPrice!,
                    koruIndexPx: latestKoru.indexPrice!,
                    ewyLotSz: cached.ewySpecLotSz,
                    koruLotSz: cached.koruSpecLotSz,
                  });
                  if (cmp(headroomEwy, cached.ewySpecMinSz) < 0) {
                    rt.capped = true;
                    continue;
                  }
                  eligible.push({ acct: rt, ewyQty: ap.position.ewyQty, headroomEwy });
                }
                if (eligible.length === 0) break;

                eligible.sort((a, b) => compareOpenWaterLevel(
                  {
                    accountId: a.acct.accountId,
                    ewyQty: a.ewyQty,
                    effectiveMaxEwy: a.acct.effectiveMaxEwy,
                    lastTokenAt: a.acct.lastTokenAt,
                  },
                  {
                    accountId: b.acct.accountId,
                    ewyQty: b.ewyQty,
                    effectiveMaxEwy: b.acct.effectiveMaxEwy,
                    lastTokenAt: b.acct.lastTokenAt,
                  },
                ));

                const candidate = eligible[0]!;
                // 核对保证金率告警与单号最低可用保证金（仅当启用门控时拉取新鲜余额）
                if (curConfig.minMarginRatioAlarm > 0 || curConfig.minAccountAvailMarginUsd > 0) {
                  let bal;
                  try {
                    bal = await withPhaseSignal(settleTimeoutMs, sig =>
                      client.readBalance(candidate.acct.resolved.credentials, sig),
                    );
                  } catch (err) {
                    const faultRes = handleOpenFault(
                      candidate.acct,
                      `账户「${candidate.acct.label}」批前余额核验失败：${sanitizeErrorText(err)}`,
                      'open-margin-read',
                    );
                    if (faultRes.haltJob) {
                      pauseJobResult = faultRes.result;
                      break;
                    }
                    isolatedCount++;
                    continue;
                  }
                  const prevBal = balanceByUid.get(candidate.acct.uid);
                  balanceByUid.set(candidate.acct.uid, {
                    equityUsd: bal.equityUsd,
                    availUsdt: bal.availUsdt,
                    imUsd: bal.imUsd,
                    mmUsd: bal.mmUsd,
                    mgnRatio: bal.mgnRatio,
                    marginBufferPct: computeMarginBufferPct(bal.equityUsd, bal.mmUsd),
                    ewyLeverage: prevBal?.ewyLeverage ?? null,
                    koruLeverage: prevBal?.koruLeverage ?? null,
                    fetchedAt: now(),
                  });
                  if (
                    curConfig.minMarginRatioAlarm > 0
                    && bal.mgnRatio !== null
                    && Number.isFinite(Number(bal.mgnRatio))
                    && Number(bal.mgnRatio) < curConfig.minMarginRatioAlarm
                  ) {
                    const faultRes = handleOpenFault(
                      candidate.acct,
                      `账户「${candidate.acct.label}」保证金率（${bal.mgnRatio}）低于告警线 ${curConfig.minMarginRatioAlarm}，触发保证金告警`,
                      'open-margin-alarm',
                    );
                    if (faultRes.haltJob) {
                      pauseJobResult = faultRes.result;
                      break;
                    }
                    isolatedCount++;
                    continue;
                  }
                  if (
                    curConfig.minAccountAvailMarginUsd > 0
                    && (bal.availUsdt === null || !Number.isFinite(Number(bal.availUsdt)) || Number(bal.availUsdt) < curConfig.minAccountAvailMarginUsd)
                  ) {
                    candidate.acct.marginSkipped = true;
                    continue;
                  }
                }

                const hardMaxEwy = decMin(hardMaxLmtEwy, candidate.headroomEwy);
                const candidateSliceEwy = computeBoundedSliceQty(
                  remTargetEwy,
                  maxSliceEwy,
                  cached.ewySpecMinSz,
                  cached.ewySpecLotSz,
                  hardMaxEwy,
                );
                if (cmp(candidateSliceEwy, cached.ewySpecMinSz) < 0) {
                  candidate.acct.capped = true;
                  continue;
                }

                // BE-P1-2：故障隔离/跳过承接剩余批次时追加单账户 L205 配额增量校验与预留，防止突破单号配额上限
                if (options.checkL205Quota) {
                  const sliceEwyNotional = round2(Number(candidateSliceEwy) * Number(latestEwy.bestBid!));
                  const sliceKoruEstQty = computeKoruHedgeQty(
                    candidateSliceEwy,
                    latestEwy.indexPrice!,
                    latestKoru.indexPrice!,
                    cached.koruSpecLotSz,
                  );
                  const sliceKoruNotional = round2(Number(sliceKoruEstQty) * Number(latestKoru.indexPrice!));
                  const sliceTotalNotional = round2(sliceEwyNotional + sliceKoruNotional);
                  if (candidate.acct.usedNotionalUsd + sliceTotalNotional > candidate.acct.reservedNotionalUsd + 0.01) {
                    const deltaEwy = round2(
                      Math.max(0, candidate.acct.usedEwyNotionalUsd + sliceEwyNotional - candidate.acct.reservedEwyNotionalUsd),
                    );
                    const deltaKoru = round2(
                      Math.max(0, candidate.acct.usedKoruNotionalUsd + sliceKoruNotional - candidate.acct.reservedKoruNotionalUsd),
                    );
                    const stepReleases: (() => void)[] = [];
                    try {
                      if (deltaEwy > 0) {
                        const r1 = options.checkL205Quota({
                          venue: 'okx',
                          accountKey: `okx:${candidate.acct.uid}`,
                          symbol: OKX_EWY_SYMBOL,
                          action: 'open',
                          additionalNotionalUsd: deltaEwy,
                        });
                        if (typeof r1 === 'function') stepReleases.push(r1);
                      }
                      if (deltaKoru > 0) {
                        const r2 = options.checkL205Quota({
                          venue: 'okx',
                          accountKey: `okx:${candidate.acct.uid}`,
                          symbol: OKX_KORU_SYMBOL,
                          action: 'open',
                          additionalNotionalUsd: deltaKoru,
                        });
                        if (typeof r2 === 'function') stepReleases.push(r2);
                      }
                      for (const rel of stepReleases) quotaReleases.push(rel);
                      candidate.acct.reservedEwyNotionalUsd = round2(candidate.acct.reservedEwyNotionalUsd + deltaEwy);
                      candidate.acct.reservedKoruNotionalUsd = round2(candidate.acct.reservedKoruNotionalUsd + deltaKoru);
                      candidate.acct.reservedNotionalUsd = round2(
                        candidate.acct.reservedEwyNotionalUsd + candidate.acct.reservedKoruNotionalUsd,
                      );
                    } catch (err) {
                      for (const rel of stepReleases) {
                        try { rel(); } catch { /* ignore */ }
                      }
                      if (
                        err instanceof ContractError
                        && err.code !== 'l205_store_unavailable'
                        && (err.status === 409 || err.code === 'l205_quota_exceeded')
                      ) {
                        candidate.acct.quotaCapped = true;
                        lastQuotaSkipReason = err.message;
                        continue;
                      }
                      const abortTs = now();
                      const abortMsg = sanitizeErrorText(err);
                      job.status = isZero(job.completedEwyQty) ? 'failed' : 'stopped';
                      job.activeTokenUid = null;
                      job.currentAccountId = null;
                      job.currentAccountLabel = null;
                      job.errorMessage = abortMsg;
                      job.stopReason = abortMsg;
                      job.finishedAt = abortTs;
                      job.updatedAt = abortTs;
                      const isoNote = isolatedCount > 0 ? `（隔离故障账户 ${isolatedCount} 户）` : '';
                      job.summary = `开仓因 L205 校验异常中止（${job.status}）：EWY 成交 ${job.completedEwyQty} 股，KORU 对冲 ${job.completedKoruQty} 张（${job.completedSlices}/${job.plannedSlices} 批）${isoNote}`;
                      const abortPos = store.getLedgerState().position;
                      const maskedAbortJob = maskJobForView(job);
                      const maskedAbortPos = maskPositionForView(abortPos);
                      commitOrBlockLedger(() => {
                        store.transaction(() => {
                          store.upsertJob(job);
                          store.updateTradeRequestResponse(
                            requestId,
                            JSON.stringify({ job: maskedAbortJob, position: maskedAbortPos }),
                          );
                        });
                      }, '开仓增量 L205 异常中止终态写盘失败', job.participantUids);
                      throw err;
                    }
                  }
                }

                picked = {
                  acct: candidate.acct,
                  headroomEwy: candidate.headroomEwy,
                  sliceTargetEwy: candidateSliceEwy,
                };
                break;
              }

              if (pauseJobResult) return pauseJobResult;
              if (!picked) {
                if (runtimes.every(r => r.faulted)) {
                  job.status = 'attention';
                  job.stopReason = '所有参与账户均已触发故障隔离，任务转待人工核对';
                } else if (runtimes.every(r => r.capped || r.faulted || r.marginSkipped || r.quotaCapped)) {
                  job.stopReason = lastQuotaSkipReason
                    ? `所有剩余健康账户均已达硬帽、L205 配额或可用保证金下限（${lastQuotaSkipReason}），停止续批`
                    : '所有剩余健康账户均已达硬帽或可用保证金下限，停止续批';
                }
                break;
              }

              const acct = picked.acct;
              const sliceTargetEwy = picked.sliceTargetEwy;

              // 授予全局唯一令牌并在发单前落盘（供崩溃恢复精准定位受影响 UID）
              acct.lastTokenAt = ++tokenSeq;
              const batchIdx = batchIndexCounter++;
              job.activeTokenUid = acct.uid;
              job.currentAccountId = acct.accountId;
              job.currentAccountLabel = acct.label;
              job.updatedAt = now();
              tokenRuntime.holderAccountId = acct.accountId;
              tokenRuntime.holderLabel = acct.label;
              tokenRuntime.holderUidMasked = acct.uidMasked;
              tokenRuntime.currentStepIndex = executedSlices;
              commitOrBlockLedger(() => store.upsertJob(job), '开仓落盘持令牌账户失败', acct.uid);

              // 首腿：EWY Post-Only 限价买单（有界追价与 Post-Only 被拒重挂）
              const anchorBidPx = latestEwy.bestBid!;
              let currentBidPx = anchorBidPx;
              let sliceRemainingEwy = sliceTargetEwy;
              let sliceFilledEwy = '0';
              let reposts = 0;
              let attempt = 0;
              let sliceFaultIsolated = false;

              while (cmp(sliceRemainingEwy, cached.ewySpecMinSz) >= 0 && attempt <= 99) {
                if (stopRequested || engineStopping) break;

                const ticksMoved = (units(currentBidPx) - units(anchorBidPx)) / units(cached.ewySpecTickSz);
                if (ticksMoved > BigInt(pv.maxChaseTicks)) {
                  job.stopReason = `EWY 买一追价超过 ${pv.maxChaseTicks} ticks 上限，停止本批`;
                  haltedZeroExposure = isZero(sliceFilledEwy);
                  break;
                }

                const res = await runner.runSinglePostOnlyOrder({
                  resolved: acct.resolved,
                  accountId: acct.accountId,
                  accountLabel: acct.label,
                  job,
                  jobHex14,
                  batchIndex: batchIdx,
                  role: 'mo',
                  attempt: attempt++,
                  side: 'buy',
                  posMode: acct.posMode,
                  reduceOnly: false,
                  px: currentBidPx,
                  sz: sliceRemainingEwy,
                  makerOrderTimeoutMs: config.makerOrderTimeoutMs,
                  stopSignal: stopController.signal,
                  ewyIndexPxForInitial: latestEwy.indexPrice ?? undefined,
                  onInflightChange: qty => {
                    if (isZero(qty)) inflightEwyByUid.delete(acct.uid);
                    else inflightEwyByUid.set(acct.uid, qty);
                  },
                });

                if (res.outcome === 'attention') {
                  const faultRes = handleOpenFault(acct, res.reason, 'open-maker');
                  if (faultRes.haltJob) return faultRes.result;
                  isolatedCount++;
                  sliceFaultIsolated = true;
                  break;
                }

                if (res.outcome === 'not_sent') {
                  job.errorMessage = res.message;
                  fatalRejected = true;
                  break;
                }

                if (res.outcome === 'rejected') {
                  if (res.postOnlyRejected) {
                    if (reposts >= pv.maxRepostsPerSlice) {
                      job.stopReason = `单批 Post-Only 重挂次数超过上限 ${pv.maxRepostsPerSlice}`;
                      haltedZeroExposure = isZero(sliceFilledEwy);
                      break;
                    }
                    reposts++;
                    job.repostCount++;
                    commitOrBlockLedger(() => store.upsertJob(job), '开仓重挂计数写盘失败', acct.uid);
                    try {
                      await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                    } catch (err) {
                      if (!stopRequested && !engineStopping) {
                        job.stopReason = `重挂前行情刷新失败：${sanitizeErrorText(err)}`;
                      }
                      haltedZeroExposure = isZero(sliceFilledEwy);
                      break;
                    }
                    const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                    if (!f.fresh || !f.indexFresh || !latestEwy.bestBid || !latestEwy.indexPrice) {
                      job.stopReason = f.staleReason ?? '重挂前行情或指数价过期，安全停批';
                      haltedZeroExposure = isZero(sliceFilledEwy);
                      break;
                    }
                    currentBidPx = latestEwy.bestBid;
                    continue;
                  }
                  job.errorMessage = res.message;
                  fatalRejected = true;
                  break;
                }

                // res.outcome === 'settled'
                if (!isZero(res.filledSz)) {
                  sliceFilledEwy = add(sliceFilledEwy, res.filledSz);
                  sliceRemainingEwy = cmp(sliceRemainingEwy, res.filledSz) > 0
                    ? sub(sliceRemainingEwy, res.filledSz)
                    : '0';
                  break;
                }

                if (res.postOnlyCanceled || res.timedOut) {
                  if (res.stopped || stopRequested || engineStopping) break;
                  if (reposts >= pv.maxRepostsPerSlice) {
                    job.stopReason = `单批 Post-Only 被拒/超时重挂达上限 ${pv.maxRepostsPerSlice}`;
                    haltedZeroExposure = isZero(sliceFilledEwy);
                    break;
                  }
                  reposts++;
                  job.repostCount++;
                  commitOrBlockLedger(() => store.upsertJob(job), '开仓超时重挂计数写盘失败', acct.uid);
                  try {
                    await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                  } catch (err) {
                    if (!stopRequested && !engineStopping) {
                      job.stopReason = `重挂前行情刷新失败：${sanitizeErrorText(err)}`;
                    }
                    haltedZeroExposure = isZero(sliceFilledEwy);
                    break;
                  }
                  const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                  if (!f.fresh || !f.indexFresh || !latestEwy.bestBid || !latestEwy.indexPrice) {
                    job.stopReason = f.staleReason ?? '重挂前行情或指数价过期，安全停批';
                    haltedZeroExposure = isZero(sliceFilledEwy);
                    break;
                  }
                  currentBidPx = latestEwy.bestBid;
                  continue;
                }

                break;
              }

              if (sliceFaultIsolated) {
                continue;
              }

              // 对冲腿：首腿有新增成交 -> 同一账户独立阶段有界信号（B-P0-3）秒级对冲 1/3 KORU IOC 空单
              if (!isZero(sliceFilledEwy)) {
                const prevUnhedged = unhedgedEwyByUid.get(acct.uid) ?? '0';
                let acctUnhedgedEwy = add(prevUnhedged, sliceFilledEwy);
                unhedgedEwyByUid.set(acct.uid, acctUnhedgedEwy);

                let freshIndex: { ewyIdx: string; koruIdx: string; koruBestBid: string } | null = null;
                try {
                  freshIndex = await withPhaseSignal(settleTimeoutMs, sig => fetchFreshIndexForHedge(config, sig));
                } catch {
                  freshIndex = null;
                }
                if (!freshIndex) {
                  const faultRes = handleOpenFault(
                    acct,
                    `账户「${acct.label}」首腿 EWY 已成交 ${sliceFilledEwy} 股，但双腿新鲜指数价不可用，拒绝回退 mid/markPrice 对冲`,
                    'open-index-missing',
                  );
                  if (faultRes.haltJob) return faultRes.result;
                  isolatedCount++;
                  continue;
                }

                const targetKoruQty = computeKoruHedgeQty(
                  acctUnhedgedEwy,
                  freshIndex.ewyIdx,
                  freshIndex.koruIdx,
                  cached.koruSpecLotSz,
                );

                let hedgeFaulted = false;
                let sliceFilledKoru = '0';
                if (cmp(targetKoruQty, cached.koruSpecMinSz) >= 0) {
                  let remKoruQty = targetKoruQty;
                  let curKoruBid = freshIndex.koruBestBid;

                  for (let hAttempt = 0; hAttempt < MAX_HEDGE_RETRIES; hAttempt++) {
                    if (cmp(remKoruQty, cached.koruSpecMinSz) < 0) break;
                    if (hAttempt > 0) {
                      job.hedgeRetryCount++;
                      commitOrBlockLedger(() => store.upsertJob(job), '开仓对冲重试计数写盘失败', acct.uid);
                      try {
                        await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
                      } catch (err) {
                        const faultRes = handleOpenFault(
                          acct,
                          `账户「${acct.label}」KORU 对冲重试（第 ${hAttempt + 1} 次）行情刷新失败，剩余 ${remKoruQty} 张未对冲：${sanitizeErrorText(err)}`,
                          'open-hedge-book',
                        );
                        if (faultRes.haltJob) return faultRes.result;
                        isolatedCount++;
                        hedgeFaulted = true;
                        break;
                      }
                      const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                      if (!f.fresh || !f.indexFresh || !latestKoru.bestBid) {
                        const faultRes = handleOpenFault(
                          acct,
                          `账户「${acct.label}」KORU 对冲重试（第 ${hAttempt + 1} 次）行情或指数价不新鲜，剩余 ${remKoruQty} 张未对冲：${f.staleReason ?? ''}`,
                          'open-hedge-book',
                        );
                        if (faultRes.haltJob) return faultRes.result;
                        isolatedCount++;
                        hedgeFaulted = true;
                        break;
                      }
                      curKoruBid = latestKoru.bestBid;
                    }

                    const iocPx = computeIocLimitPx('sell', curKoruBid, pv.slippageBp, cached.koruSpecTickSz);
                    const hRes = await runner.runSingleIocOrder({
                      resolved: acct.resolved,
                      accountId: acct.accountId,
                      accountLabel: acct.label,
                      job,
                      jobHex14,
                      batchIndex: batchIdx,
                      role: 'ho',
                      attempt: hAttempt,
                      instId: OKX_KORU_INST_ID,
                      side: 'sell',
                      posMode: acct.posMode,
                      reduceOnly: false,
                      px: iocPx,
                      sz: remKoruQty,
                      hedgedEwySz: acctUnhedgedEwy,
                    });

                    if (hRes.outcome === 'attention') {
                      const faultRes = handleOpenFault(acct, hRes.reason, 'open-hedge');
                      if (faultRes.haltJob) return faultRes.result;
                      isolatedCount++;
                      hedgeFaulted = true;
                      break;
                    }
                    if (hRes.outcome === 'rejected' || hRes.outcome === 'not_sent') {
                      const faultRes = handleOpenFault(
                        acct,
                        `账户「${acct.label}」首腿 EWY 已成交但 KORU 对冲单被拒/未发出（${hRes.message}），剩余 ${remKoruQty} 张未对冲`,
                        'open-hedge-rejected',
                      );
                      if (faultRes.haltJob) return faultRes.result;
                      isolatedCount++;
                      hedgeFaulted = true;
                      break;
                    }

                    if (!isZero(hRes.filledSz)) {
                      sliceFilledKoru = add(sliceFilledKoru, hRes.filledSz);
                      remKoruQty = cmp(remKoruQty, hRes.filledSz) > 0 ? sub(remKoruQty, hRes.filledSz) : '0';
                    }
                  }

                  if (hedgeFaulted) continue;

                  if (cmp(remKoruQty, cached.koruSpecMinSz) >= 0) {
                    const faultRes = handleOpenFault(
                      acct,
                      `账户「${acct.label}」KORU 限价 IOC 对冲重试 ${MAX_HEDGE_RETRIES} 次耗尽，仍有 ${remKoruQty} 张未对冲，已停发续批`,
                      'open-hedge-exhausted',
                    );
                    if (faultRes.haltJob) return faultRes.result;
                    isolatedCount++;
                    continue;
                  }

                  // 按 UID 独立精确扣除已对冲等效 EWY 股数（严禁跨账号串尾差）
                  const ewyHedgedEq = fromUnits(
                    (3n * units(targetKoruQty) * units(freshIndex.koruIdx)) / units(freshIndex.ewyIdx),
                  );
                  acctUnhedgedEwy = cmp(acctUnhedgedEwy, ewyHedgedEq) > 0
                    ? sub(acctUnhedgedEwy, ewyHedgedEq)
                    : '0';
                  unhedgedEwyByUid.set(acct.uid, acctUnhedgedEwy);
                }

                // 累计本账户实际消耗名义额，供后续承接剩余批次时精确核算 L205 配额增量
                const filledEwyNotional = round2(
                  Number(sliceFilledEwy) * Number(latestEwy.bestBid ?? latestEwy.indexPrice ?? pv.ewyMakerBidPx),
                );
                const filledKoruNotional = round2(
                  Number(sliceFilledKoru) * Number(latestKoru.indexPrice ?? pv.koruIndexPx),
                );
                acct.usedEwyNotionalUsd = round2(acct.usedEwyNotionalUsd + filledEwyNotional);
                acct.usedKoruNotionalUsd = round2(acct.usedKoruNotionalUsd + filledKoruNotional);
                acct.usedNotionalUsd = round2(acct.usedEwyNotionalUsd + acct.usedKoruNotionalUsd);

                // 本批完结，释放全局唯一令牌
                job.activeTokenUid = null;
                job.currentAccountId = null;
                job.currentAccountLabel = null;
                tokenRuntime.holderAccountId = null;
                tokenRuntime.holderLabel = null;
                tokenRuntime.holderUidMasked = null;
                job.completedSlices++;
                executedSlices++;
                job.updatedAt = now();
                commitOrBlockLedger(() => store.upsertJob(job), '开仓批次完成写盘失败', acct.uid);
              } else {
                job.activeTokenUid = null;
                job.currentAccountId = null;
                job.currentAccountLabel = null;
                tokenRuntime.holderAccountId = null;
                tokenRuntime.holderLabel = null;
                tokenRuntime.holderUidMasked = null;
                executedSlices++;
                if (fatalRejected || haltedZeroExposure || stopRequested || engineStopping) {
                  break;
                }
              }

              if (fatalRejected || haltedZeroExposure || stopRequested || engineStopping) break;
            }

            const endTs = now();
            if (job.status === 'running' || job.status === 'stopping') {
              job.status = stopRequested || engineStopping || haltedZeroExposure
                ? 'stopped'
                : job.errorMessage && isZero(job.completedEwyQty)
                  ? 'failed'
                  : 'completed';
              job.activeTokenUid = null;
              job.currentAccountId = null;
              job.currentAccountLabel = null;
              job.finishedAt = endTs;
              job.updatedAt = endTs;
              const isoNote = isolatedCount > 0 ? `（隔离故障账户 ${isolatedCount} 户）` : '';
              job.summary = `开仓${job.status === 'completed' ? '完成' : job.status === 'stopped' ? '已停止' : '失败'}：EWY 成交 ${job.completedEwyQty} 股，KORU 对冲 ${job.completedKoruQty} 张（${job.completedSlices}/${job.plannedSlices} 批）${isoNote}`;
            }

            const finalPos = store.getLedgerState().position;
            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(finalPos);
            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.upsertJob(job);
                store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
              });
            }, '开仓任务终态写盘失败', job.participantUids);

            if (!isZero(job.completedEwyQty)) {
              emitAlert(
                `okx-koru-open:${job.id}`,
                'exdiv-arb-progress',
                `okx-koru:open:${job.id}`,
                `【除息 OKX 原生开仓】${job.summary}`,
              );
            }

            return { job: maskedJob, position: maskedPos };
          } finally {
            if (jobActivated) {
              activeJob = null;
              activeStopController = null;
              stopRequested = false;
              resetTokenRuntime();
              inflightEwyByUid.clear();
            }
            for (const rel of quotaReleases) {
              try { rel(); } catch { /* ignore */ }
            }
            uidLock.release();
          }
        };

        return await trackTask(run());
      });
    },

    async previewClose(body: unknown, signal: AbortSignal): Promise<OkxKoruClosePreview> {
      const block = isLedgerBlocked();
      if (block.blocked) {
        throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止平仓：${block.reason ?? ''}`);
      }
      if (activeJob !== null) {
        throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
      }
      const raw = body == null ? {} : body;
      if (!isObject(raw)) throw new ContractError(400, 'invalid_body', '平仓预览参数须为对象');
      if (raw.accountId !== undefined && raw.accountId !== null && typeof raw.accountId !== 'string') {
        throw new ContractError(400, 'invalid_body', 'accountId 须为字符串');
      }
      const targetAccountId = typeof raw.accountId === 'string' && raw.accountId.trim().length > 0
        ? raw.accountId.trim()
        : null;

      const config = store.getConfig();
      const ledger = store.getLedgerState();
      const { entries: poolEntries, legacySingleMode } = listEffectivePoolAccounts(config);
      const entryByUid = new Map(poolEntries.map(e => [e.record.uid, e.record]));
      const entryById = new Map(poolEntries.map(e => [e.record.accountId, e.record]));
      const allPositions = listEffectiveAccountPositions();

      interface CloseTargetRec {
        accountId: string;
        label: string;
        kind: OkxKoruAccountSource;
        uid: string;
        effectiveMaxEwyShares: number;
        ap: OkxKoruAccountPositionRecord;
      }

      let targetList: CloseTargetRec[] = [];
      let targetAccountLabel: string | null = null;
      if (targetAccountId !== null) {
        const poolRec = entryById.get(targetAccountId) ?? store.getPoolAccount(targetAccountId);
        const posFallback = allPositions.find(p => p.accountId === targetAccountId);
        if (!poolRec && !posFallback) {
          throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${targetAccountId}`);
        }
        const uid = poolRec?.uid ?? posFallback!.uid;
        const kind = poolRec?.kind ?? posFallback!.accountSource;
        const label = poolRec?.label ?? defaultLabelForKind(kind);
        const effMaxEwy = poolRec ? effectiveMaxEwyShares(poolRec, config) : config.defaultMaxEwySharesPerAccount;
        const ap = getEffectiveAccountPosition(uid);
        if (!ap || ap.position.status !== 'open' || (isZero(ap.position.ewyQty) && isZero(ap.position.koruQty))) {
          throw new ContractError(
            409,
            ap?.position.status === 'attention' ? 'position_attention' : 'no_open_position',
            ap?.position.status === 'attention'
              ? `账户「${label}」处于 attention 状态，请先核单或使用残腿修复`
              : `账户「${label}」当前无活跃持仓可平仓`,
          );
        }
        targetAccountLabel = label;
        targetList = [{ accountId: targetAccountId, label, kind, uid, effectiveMaxEwyShares: effMaxEwy, ap }];
      } else {
        for (const ap of allPositions) {
          if (ap.position.status === 'flat' && isZero(ap.position.ewyQty) && isZero(ap.position.koruQty)) continue;
          const poolRec = entryByUid.get(ap.uid) ?? store.getPoolAccountByUid(ap.uid);
          targetList.push({
            accountId: poolRec?.accountId ?? ap.accountId,
            label: poolRec?.label ?? defaultLabelForKind(ap.accountSource),
            kind: poolRec?.kind ?? ap.accountSource,
            uid: ap.uid,
            effectiveMaxEwyShares: poolRec ? effectiveMaxEwyShares(poolRec, config) : config.defaultMaxEwySharesPerAccount,
            ap,
          });
        }
        const openOnes = targetList.filter(item => item.ap.position.status === 'open');
        if (openOnes.length === 0) {
          const hasAttn = targetList.some(item => item.ap.position.status === 'attention') || ledger.position.status === 'attention';
          throw new ContractError(
            409,
            'no_open_position',
            hasAttn ? '持仓处于 attention 状态，请先核单或使用残腿修复' : '当前无活跃持仓可平仓',
          );
        }
      }

      // L084：平仓豁免切价门控与开仓配额，仅要求双腿盘口新鲜
      await refreshMarketInternal(signal);
      const t = now();
      const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
      if (!freshness.bookFresh || !latestEwy.spec || !latestKoru.spec || !latestEwy.bestAsk || !latestKoru.bestAsk) {
        throw new ContractError(409, 'quote_stale', freshness.staleReason ?? '双腿盘口不新鲜，无法预览平仓');
      }

      const sliceEwyNotionalUsd = raw.sliceEwyNotionalUsd === undefined ? config.defaultSliceEwyNotionalUsd : Number(raw.sliceEwyNotionalUsd);
      const slippageBp = raw.slippageBp === undefined ? config.slippageBp : Number(raw.slippageBp);
      const maxChaseTicks = raw.maxChaseTicks === undefined ? config.maxChaseTicks : Number(raw.maxChaseTicks);
      const maxRepostsPerSlice = raw.maxRepostsPerSlice === undefined ? config.maxRepostsPerSlice : Number(raw.maxRepostsPerSlice);
      const sliceIntervalSec = raw.sliceIntervalSec === undefined ? config.sliceIntervalSec : Number(raw.sliceIntervalSec);

      if (!Number.isFinite(sliceEwyNotionalUsd) || sliceEwyNotionalUsd <= 0) {
        throw new ContractError(400, 'invalid_slice', '单批 EWY 名义上限须为正数');
      }
      if (!Number.isFinite(slippageBp) || slippageBp < 1 || slippageBp > 500) {
        throw new ContractError(400, 'invalid_slippage', '滑点保护须在 1–500 bp 之间');
      }
      if (!Number.isInteger(maxChaseTicks) || maxChaseTicks < 0 || maxChaseTicks > 50) {
        throw new ContractError(400, 'invalid_chase', '追价 tick 上限须为 0–50 的整数');
      }
      if (!Number.isInteger(maxRepostsPerSlice) || maxRepostsPerSlice < 0 || maxRepostsPerSlice > 50) {
        throw new ContractError(400, 'invalid_reposts', '单批重挂上限须为 0–50 的整数');
      }
      if (!Number.isFinite(sliceIntervalSec) || sliceIntervalSec < 0 || sliceIntervalSec > 300) {
        throw new ContractError(400, 'invalid_interval', '批间间隔须在 0–300 秒之间');
      }

      const inspectedClose = await mapWithConcurrency(targetList, MAX_REFRESH_CONCURRENCY, async item => {
        if (item.ap.position.status !== 'open') {
          return {
            item,
            resolved: null as ResolvedOkxAccount | null,
            posMode: posModeByUid.get(item.uid) ?? item.ap.position.posMode ?? ('one-way' as OkxPosMode),
            skippedReason: '该账户处于 attention 待核对状态，已跳过（请先单号修复）',
          };
        }
        const resolved = resolveTargetCredentialsStrictUid({
          accountId: item.accountId,
          label: item.label,
          kind: item.kind,
          uid: item.uid,
        });
        const acctCfg = await client.readAccountConfig(resolved.credentials, signal);
        if (acctCfg.uid !== resolved.uid) {
          throw new ContractError(409, 'uid_mismatch', `账户「${item.label}」OKX 实盘返回 UID 不一致`);
        }
        posModeByUid.set(acctCfg.uid, acctCfg.posMode);
        if (acctCfg.mainUid) mainUidByUid.set(acctCfg.uid, acctCfg.mainUid);
        return { item, resolved, posMode: acctCfg.posMode, skippedReason: null as string | null };
      });

      const activeCloseList = inspectedClose.filter(x => x.skippedReason === null);
      const totalOpenEwy = sumDecimalStrings(activeCloseList.map(x => x.item.ap.position.ewyQty));

      let fullClose = raw.fullClose === true;
      let closeRatio: number | undefined;
      let ewyCloseQtyInput: string | undefined;

      if (!fullClose) {
        if (raw.ewyCloseQty !== undefined && raw.ewyCloseQty !== '') {
          const parsed = decimal(String(raw.ewyCloseQty), 'positive');
          if (cmp(parsed, totalOpenEwy) > 0) {
            throw new ContractError(400, 'invalid_close_qty', `平仓 EWY 数量 ${parsed} 超过当前可平持仓 ${totalOpenEwy}`);
          }
          ewyCloseQtyInput = parsed;
        } else if (raw.closeRatio !== undefined) {
          const ratio = Number(raw.closeRatio);
          if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
            throw new ContractError(400, 'invalid_close_ratio', '平仓比例须在 (0, 1] 之间');
          }
          closeRatio = ratio;
        } else {
          fullClose = true;
        }
      }

      const closeCandidates: PoolCloseCandidateInput[] = inspectedClose.map(x => ({
        accountId: x.item.accountId,
        label: x.item.label,
        uidMasked: maskOkx(x.item.uid) ?? '***',
        posMode: x.posMode,
        currentEwyQty: x.item.ap.position.ewyQty,
        currentKoruQty: x.item.ap.position.koruQty,
        effectiveMaxEwyShares: x.item.effectiveMaxEwyShares,
        skippedReason: x.skippedReason,
      }));

      const plan = planPoolClose({
        candidates: closeCandidates,
        fullClose,
        closeRatio,
        ewyCloseQty: ewyCloseQtyInput,
        sliceEwyNotionalUsd,
        ewyBestAsk: latestEwy.bestAsk,
        ewyLotSz: latestEwy.spec.lotSz,
        ewyMinSz: latestEwy.spec.minSz,
        koruLotSz: latestKoru.spec.lotSz,
        koruMinSz: latestKoru.spec.minSz,
      });

      if (isZero(plan.totalCloseEwyQty) && isZero(plan.totalEstCloseKoruQty)) {
        throw new ContractError(400, 'invalid_close_qty', '平仓数量不能为零');
      }
      if (plan.tooManySlices) {
        throw new ContractError(
          400,
          'too_many_slices',
          `预计平仓分批数 ${plan.plannedSlices} 超过上限 ${MAX_PLANNED_SLICES}，请调大单批 EWY 名义上限`,
        );
      }

      const ewyMakerAskPx = latestEwy.bestAsk;
      const koruEstIocBuyPx = computeIocLimitPx('buy', latestKoru.bestAsk, slippageBp, latestKoru.spec.tickSz);
      const warnings: string[] = [];
      if (!freshness.indexFresh) {
        warnings.push('当前指数价暂不可用，按 L084 平仓豁免改用持仓等比例换算 KORU 平空张数');
      }
      const skippedAttention = inspectedClose.filter(x => x.skippedReason !== null);
      if (skippedAttention.length > 0) {
        warnings.push(`池内有 ${skippedAttention.length} 个 attention 账户已跳过，请平仓后对其单号修复`);
      }

      const activeParticipants: CachedParticipantRef[] = [];
      for (const x of activeCloseList) {
        const alloc = plan.allocations.find(a => a.accountId === x.item.accountId);
        if (!alloc || alloc.plannedSlices === 0) continue;
        activeParticipants.push({
          accountId: x.item.accountId,
          uid: x.item.uid,
          kind: x.item.kind,
          label: x.item.label,
          positionRevision: x.item.ap.position.revision,
          effectiveMaxEwy: x.item.effectiveMaxEwyShares,
          effectiveMaxKoru: config.defaultMaxKoruSharesPerAccount,
          plannedEwyQty: alloc.closeEwyQty,
          plannedKoruEstQty: alloc.estCloseKoruQty,
        });
      }

      const lead = activeCloseList[0]!;
      const poolRevision = store.getPoolRevision();
      const scope: 'pool' | 'account' = targetAccountId !== null
        ? 'account'
        : (activeParticipants.length > 1 || poolEntries.length > 1 ? 'pool' : 'account');

      const preview: OkxKoruClosePreview = {
        previewId: `okp-close-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        configRevision: config.revision,
        positionRevision: ledger.position.revision,
        accountSource: activeParticipants.length === 1 ? activeParticipants[0]!.kind : config.accountSource,
        uidMasked: activeParticipants.length === 1 ? (maskOkx(activeParticipants[0]!.uid) ?? '***') : `池内 ${activeParticipants.length} 户`,
        posMode: lead.posMode,
        closeRatio: round6(plan.closeRatio),
        ewyCloseQty: plan.totalCloseEwyQty,
        koruEstCloseQty: plan.totalEstCloseKoruQty,
        fullClose: plan.fullClose,
        sliceEwyNotionalUsd,
        plannedSlices: plan.plannedSlices,
        ewyMakerAskPx,
        koruEstIocBuyPx,
        slippageBp,
        maxChaseTicks,
        maxRepostsPerSlice,
        sliceIntervalSec,
        poolRevision,
        scope,
        targetAccountId,
        targetAccountLabel,
        allocations: plan.allocations,
        warnings,
      };

      putPreview({
        kind: 'close',
        preview,
        poolRevision,
        legacySingleMode,
        targetAccountId,
        participants: activeParticipants,
        ewySpecLotSz: latestEwy.spec.lotSz,
        ewySpecMinSz: latestEwy.spec.minSz,
        ewySpecTickSz: latestEwy.spec.tickSz,
        koruSpecLotSz: latestKoru.spec.lotSz,
        koruSpecMinSz: latestKoru.spec.minSz,
        koruSpecTickSz: latestKoru.spec.tickSz,
      });

      return preview;
    },

    async executeClose(
      body: unknown,
      requestId: string,
      subject: string,
      signal: AbortSignal,
    ): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> {
      return runIdempotent(requestId, subject, 'okx-close', body, async payloadHash => {
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，拒绝发起新平仓');
        }
        const block = isLedgerBlocked();
        if (block.blocked) {
          throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止平仓：${block.reason ?? ''}`);
        }
        if (activeJob !== null) {
          throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
        }
        if (!isObject(body)) throw new ContractError(400, 'invalid_body', '平仓请求体须为对象');
        const config = store.getConfig();
        const ledger = store.getLedgerState();
        const cached = consumePreview(body.previewId, 'close', config, ledger.position);
        const pv = cached.preview;

        const resolvedParticipants: { ref: CachedParticipantRef; resolved: ResolvedOkxAccount }[] = [];
        for (const ref of cached.participants) {
          const ap = getEffectiveAccountPosition(ref.uid);
          if (!ap || ap.position.status !== 'open') {
            throw new ContractError(409, 'no_open_position', `账户「${ref.label}」当前无活跃持仓可平仓`);
          }
          const resolved = resolveTargetCredentialsStrictUid({
            accountId: ref.accountId,
            label: ref.label,
            kind: ref.kind,
            uid: ref.uid,
          });
          // L084：平仓不阻断于切价或开仓 L205 配额，仅传 action='close' 给冲突查询
          const closeConflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'close') ?? [];
          if (closeConflicts.length > 0) {
            throw new ContractError(409, 'l205_conflict', `账户「${ref.label}」L205 冲突阻断平仓：${closeConflicts.join('、')}`);
          }
          resolvedParticipants.push({ ref, resolved });
        }

        const uidLock = await accounts.acquireUidLocks(resolvedParticipants.map(p => p.resolved.uid));
        const run = async (): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> => {
          const stopController = new AbortController();
          let jobActivated = false;

          interface CloseParticipantRuntime {
            accountId: string;
            uid: string;
            uidMasked: string;
            kind: OkxKoruAccountSource;
            label: string;
            resolved: ResolvedOkxAccount;
            posMode: OkxPosMode;
            startEwyQty: string;
            startKoruQty: string;
            targetEwyClose: string;
            estCloseKoruQty: string;
            remainingRemoteKoru: string;
            completedEwyQty: string;
            completedKoruQty: string;
            unhedgedClosedEwy: string;
            lastTokenAt: number;
            faulted: boolean;
          }

          try {
            if (engineStopping) {
              throw new ContractError(409, 'engine_stopping', '引擎正在停机，中止平仓');
            }
            if (activeJob !== null) {
              throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
            }

            const runtimes: CloseParticipantRuntime[] = [];
            for (const { ref, resolved } of resolvedParticipants) {
              const ap = getEffectiveAccountPosition(resolved.uid)!;
              const remote = await runner.preflightRemoteState(resolved, signal, {
                allowRemotePosition: true,
                expectedUid: ap.position.bindingUid ?? resolved.uid,
              });
              const targetEwyClose = decMin(ref.plannedEwyQty, remote.remoteEwyLong);
              runtimes.push({
                accountId: ref.accountId,
                uid: resolved.uid,
                uidMasked: resolved.uidMasked,
                kind: ref.kind,
                label: ref.label,
                resolved,
                posMode: remote.posMode,
                startEwyQty: ap.position.ewyQty,
                startKoruQty: ap.position.koruQty,
                targetEwyClose,
                estCloseKoruQty: ref.plannedKoruEstQty,
                remainingRemoteKoru: remote.remoteKoruShort,
                completedEwyQty: '0',
                completedKoruQty: '0',
                unhedgedClosedEwy: '0',
                lastTokenAt: 0,
                faulted: false,
              });
            }

            await refreshMarketInternal(signal);
            const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
            if (!freshness.bookFresh || !latestEwy.bestAsk || !latestKoru.bestAsk) {
              throw new ContractError(409, 'quote_stale', freshness.staleReason ?? '平仓前盘口不新鲜');
            }

            const totalTargetEwyClose = sumDecimalStrings(runtimes.map(r => r.targetEwyClose));
            const jobHex14 = randomBytes(7).toString('hex');
            const startTs = now();
            const isPoolScope = pv.scope === 'pool' || runtimes.length > 1;
            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'close',
              status: 'running',
              bindingUid: runtimes[0]!.uid,
              scope: isPoolScope ? 'pool' : 'account',
              targetAccountId: pv.targetAccountId ?? (runtimes.length === 1 ? runtimes[0]!.accountId : null),
              targetAccountLabel: pv.targetAccountLabel ?? (runtimes.length === 1 ? runtimes[0]!.label : null),
              participatingAccountCount: runtimes.length,
              participantUids: runtimes.map(r => r.uid),
              activeTokenUid: null,
              currentAccountId: null,
              currentAccountLabel: null,
              totalTargetEwyQty: totalTargetEwyClose,
              completedEwyQty: '0',
              completedKoruQty: '0',
              plannedSlices: pv.plannedSlices,
              completedSlices: 0,
              repostCount: 0,
              hedgeRetryCount: 0,
              stopRequested: false,
              stopReason: null,
              errorMessage: null,
              summary: `只减平仓（${pv.fullClose ? '一键全平' : `${round2(pv.closeRatio * 100)}%`}，共 ${runtimes.length} 户）：目标 EWY ${totalTargetEwyClose} 股`,
              orders: [],
              createdAt: startTs,
              updatedAt: startTs,
              finishedAt: null,
            };

            store.transaction(() => {
              store.upsertJob(job);
              store.saveTradeRequest({
                requestId,
                subject,
                operation: 'okx-close',
                state: 'accepted',
                rejectionCode: null,
                referenceKind: 'job',
                referenceId: job.id,
                payloadHash,
                responseJson: JSON.stringify({ job: maskJobForView(job), position: maskPositionForView(store.getLedgerState().position) }),
                acceptedAt: startTs,
              });
            });

            activeJob = job;
            activeStopController = stopController;
            stopRequested = false;
            jobActivated = true;
            tokenRuntime.rotationOrder = runtimes.map(r => r.accountId);
            tokenRuntime.totalPlannedSteps = pv.plannedSlices;
            tokenRuntime.currentStepIndex = 0;
            tokenRuntime.cooldownUntilMs = null;

            const handleCloseFault = (
              acct: CloseParticipantRuntime,
              reason: string,
              alertSuffix: string,
            ): { haltJob: true; result: { job: OkxKoruJob; position: OkxKoruPosition } } | { haltJob: false } => {
              if (memoryLedgerBlocked) {
                throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? reason);
              }
              acct.faulted = true;
              job.activeTokenUid = null;
              job.currentAccountId = null;
              job.currentAccountLabel = null;
              tokenRuntime.holderAccountId = null;
              tokenRuntime.holderLabel = null;
              tokenRuntime.holderUidMasked = null;

              const curConfig = store.getConfig();
              if (curConfig.poolFaultPolicy === 'pause_all' || runtimes.length === 1) {
                const pos = markJobAndAccountAttention({
                  job,
                  uid: acct.uid,
                  accountId: acct.accountId,
                  accountLabel: acct.label,
                  accountSource: acct.kind,
                  reason,
                  alertKeySuffix: alertSuffix,
                });
                const maskedJob = maskJobForView(job);
                const maskedPos = maskPositionForView(pos);
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                return { haltJob: true, result: { job: maskedJob, position: maskedPos } };
              }

              markSingleAccountAttention({
                uid: acct.uid,
                accountId: acct.accountId,
                accountLabel: acct.label,
                accountSource: acct.kind,
                reason,
                alertKey: `okx-koru-attn:${job.id}:${alertSuffix}:${acct.accountId}`,
                alertText: `【除息 OKX 原生故障】平仓任务 ${job.id} 账户「${acct.label}」（${acct.uidMasked}）已隔离转 attention，余号继续只减平仓：${reason}`,
                jobId: job.id,
              });
              commitOrBlockLedger(() => store.upsertJob(job), '平仓隔离故障账户后写盘任务失败', acct.uid);
              return { haltJob: false };
            };

            let tokenSeq = 0;
            let batchIndexCounter = 0;
            let executedSlices = 0;
            let haltedZero = false;
            let fatalRejected = false;
            let isolatedCount = 0;

            while (executedSlices < pv.plannedSlices && batchIndexCounter < MAX_PLANNED_SLICES) {
              if (stopRequested || engineStopping) break;
              if (memoryLedgerBlocked) {
                throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? '账本已锁定禁止平仓');
              }

              // 选出待平 EWY 剩余量最高的健康账户（均衡降险）
              const eligible: { acct: CloseParticipantRuntime; remEwy: string }[] = [];
              for (const rt of runtimes) {
                if (rt.faulted) continue;
                const rem = cmp(rt.targetEwyClose, rt.completedEwyQty) > 0
                  ? sub(rt.targetEwyClose, rt.completedEwyQty)
                  : '0';
                if (cmp(rem, cached.ewySpecMinSz) >= 0) {
                  eligible.push({ acct: rt, remEwy: rem });
                }
              }
              if (eligible.length === 0) break;

              eligible.sort((a, b) => compareCloseRemainingDesc(
                { accountId: a.acct.accountId, remainingEwyQty: a.remEwy, lastTokenAt: a.acct.lastTokenAt },
                { accountId: b.acct.accountId, remainingEwyQty: b.remEwy, lastTokenAt: b.acct.lastTokenAt },
              ));
              const picked = eligible[0]!;
              const acct = picked.acct;

              if (batchIndexCounter > 0 && pv.sliceIntervalSec > 0) {
                tokenRuntime.cooldownUntilMs = now() + pv.sliceIntervalSec * 1_000;
                await sleep(pv.sliceIntervalSec * 1_000, stopController.signal);
                tokenRuntime.cooldownUntilMs = null;
                if (stopRequested || engineStopping) break;
              }
              if (batchIndexCounter > 0) {
                try {
                  await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                } catch (err) {
                  if (!stopRequested && !engineStopping) {
                    job.stopReason = `续批平仓前行情刷新失败，安全停批：${sanitizeErrorText(err)}`;
                  }
                  break;
                }
                const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                if (!f.bookFresh || !latestEwy.bestAsk || !latestKoru.bestAsk) {
                  job.stopReason = f.staleReason ?? '续批平仓前盘口不新鲜，安全停批';
                  break;
                }
              }

              const maxSliceEwy = divFloorToStep(numberToDecimal(pv.sliceEwyNotionalUsd), latestEwy.bestAsk!, cached.ewySpecLotSz);
              const sliceTargetEwy = computeBoundedSliceQty(
                picked.remEwy,
                maxSliceEwy,
                cached.ewySpecMinSz,
                cached.ewySpecLotSz,
              );
              if (cmp(sliceTargetEwy, cached.ewySpecMinSz) < 0) break;

              // 授予全局单令牌并落盘
              acct.lastTokenAt = ++tokenSeq;
              const batchIdx = batchIndexCounter++;
              job.activeTokenUid = acct.uid;
              job.currentAccountId = acct.accountId;
              job.currentAccountLabel = acct.label;
              job.updatedAt = now();
              tokenRuntime.holderAccountId = acct.accountId;
              tokenRuntime.holderLabel = acct.label;
              tokenRuntime.holderUidMasked = acct.uidMasked;
              tokenRuntime.currentStepIndex = batchIdx;
              commitOrBlockLedger(() => store.upsertJob(job), '平仓落盘持令牌账户失败', acct.uid);

              // 首腿：EWY Post-Only 只减卖单
              const anchorAskPx = latestEwy.bestAsk!;
              let currentAskPx = anchorAskPx;
              let sliceRemainingEwy = sliceTargetEwy;
              let sliceFilledEwy = '0';
              let reposts = 0;
              let attempt = 0;
              let sliceFaultIsolated = false;

              while (cmp(sliceRemainingEwy, cached.ewySpecMinSz) >= 0 && attempt <= 99) {
                if (stopRequested || engineStopping) break;
                const ticksMoved = (units(anchorAskPx) - units(currentAskPx)) / units(cached.ewySpecTickSz);
                if (ticksMoved > BigInt(pv.maxChaseTicks)) {
                  job.stopReason = `EWY 卖一追价超过 ${pv.maxChaseTicks} ticks 上限`;
                  haltedZero = isZero(sliceFilledEwy);
                  break;
                }

                const res = await runner.runSinglePostOnlyOrder({
                  resolved: acct.resolved,
                  accountId: acct.accountId,
                  accountLabel: acct.label,
                  job,
                  jobHex14,
                  batchIndex: batchIdx,
                  role: 'mc',
                  attempt: attempt++,
                  side: 'sell',
                  posMode: acct.posMode,
                  reduceOnly: true,
                  px: currentAskPx,
                  sz: sliceRemainingEwy,
                  makerOrderTimeoutMs: config.makerOrderTimeoutMs,
                  stopSignal: stopController.signal,
                  onInflightChange: qty => {
                    if (isZero(qty)) inflightEwyByUid.delete(acct.uid);
                    else inflightEwyByUid.set(acct.uid, qty);
                  },
                });

                if (res.outcome === 'attention') {
                  const faultRes = handleCloseFault(acct, res.reason, 'close-maker');
                  if (faultRes.haltJob) return faultRes.result;
                  isolatedCount++;
                  sliceFaultIsolated = true;
                  break;
                }
                if (res.outcome === 'not_sent') {
                  job.errorMessage = res.message;
                  fatalRejected = true;
                  break;
                }
                if (res.outcome === 'rejected') {
                  if (res.postOnlyRejected) {
                    if (reposts >= pv.maxRepostsPerSlice) {
                      haltedZero = isZero(sliceFilledEwy);
                      break;
                    }
                    reposts++;
                    job.repostCount++;
                    commitOrBlockLedger(() => store.upsertJob(job), '平仓重挂计数写盘失败', acct.uid);
                    try {
                      await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                    } catch (err) {
                      if (!stopRequested && !engineStopping) {
                        job.stopReason = `平仓重挂前行情刷新失败：${sanitizeErrorText(err)}`;
                      }
                      haltedZero = isZero(sliceFilledEwy);
                      break;
                    }
                    const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                    if (!f.bookFresh || !latestEwy.bestAsk) {
                      job.stopReason = f.staleReason ?? '平仓重挂前盘口不新鲜，安全停批';
                      haltedZero = isZero(sliceFilledEwy);
                      break;
                    }
                    currentAskPx = latestEwy.bestAsk;
                    continue;
                  }
                  job.errorMessage = res.message;
                  fatalRejected = true;
                  break;
                }

                if (!isZero(res.filledSz)) {
                  sliceFilledEwy = add(sliceFilledEwy, res.filledSz);
                  acct.completedEwyQty = add(acct.completedEwyQty, res.filledSz);
                  sliceRemainingEwy = cmp(sliceRemainingEwy, res.filledSz) > 0
                    ? sub(sliceRemainingEwy, res.filledSz)
                    : '0';
                  break;
                }

                if (res.postOnlyCanceled || res.timedOut) {
                  if (res.stopped || stopRequested || engineStopping) break;
                  if (reposts >= pv.maxRepostsPerSlice) {
                    haltedZero = isZero(sliceFilledEwy);
                    break;
                  }
                  reposts++;
                  job.repostCount++;
                  commitOrBlockLedger(() => store.upsertJob(job), '平仓超时重挂计数写盘失败', acct.uid);
                  try {
                    await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                  } catch (err) {
                    if (!stopRequested && !engineStopping) {
                      job.stopReason = `平仓重挂前行情刷新失败：${sanitizeErrorText(err)}`;
                    }
                    haltedZero = isZero(sliceFilledEwy);
                    break;
                  }
                  const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                  if (!f.bookFresh || !latestEwy.bestAsk) {
                    job.stopReason = f.staleReason ?? '平仓重挂前盘口不新鲜，安全停批';
                    haltedZero = isZero(sliceFilledEwy);
                    break;
                  }
                  currentAskPx = latestEwy.bestAsk;
                  continue;
                }
                break;
              }

              if (sliceFaultIsolated) continue;

              // 对冲腿：同一账户 KORU 限价 IOC 只减买单（平空）
              if (!isZero(sliceFilledEwy)) {
                acct.unhedgedClosedEwy = add(acct.unhedgedClosedEwy, sliceFilledEwy);
                const curPos = getOrCreateAccountPosition(acct.uid, acct.accountId, acct.kind).position;
                const maxCloseableKoru = decMin(curPos.koruQty, acct.remainingRemoteKoru);

                let targetKoruClose: string;
                if (pv.fullClose && isZero(curPos.ewyQty)) {
                  targetKoruClose = floorToStep(maxCloseableKoru, cached.koruSpecLotSz);
                } else {
                  const cumulativeTargetKoru = !isZero(acct.startEwyQty)
                    ? divFloorToStep(mul(acct.startKoruQty, acct.completedEwyQty), acct.startEwyQty, cached.koruSpecLotSz)
                    : '0';
                  const deltaKoruNeeded = cmp(cumulativeTargetKoru, acct.completedKoruQty) > 0
                    ? sub(cumulativeTargetKoru, acct.completedKoruQty)
                    : '0';
                  targetKoruClose = decMin(deltaKoruNeeded, floorToStep(maxCloseableKoru, cached.koruSpecLotSz));
                }

                let hedgeFaulted = false;
                if (cmp(targetKoruClose, cached.koruSpecMinSz) >= 0) {
                  let remKoru = targetKoruClose;
                  for (let hAttempt = 0; hAttempt < MAX_HEDGE_RETRIES; hAttempt++) {
                    if (cmp(remKoru, cached.koruSpecMinSz) < 0) break;
                    if (hAttempt > 0) {
                      job.hedgeRetryCount++;
                      commitOrBlockLedger(() => store.upsertJob(job), '平仓对冲重试计数写盘失败', acct.uid);
                    }
                    try {
                      await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
                    } catch (err) {
                      const faultRes = handleCloseFault(acct, `账户「${acct.label}」KORU 平空对冲盘口刷新失败（剩余 ${remKoru} 张）：${sanitizeErrorText(err)}`, 'close-hedge-book');
                      if (faultRes.haltJob) return faultRes.result;
                      isolatedCount++;
                      hedgeFaulted = true;
                      break;
                    }
                    const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                    if (!f.bookFresh || !latestKoru.bestAsk) {
                      const faultRes = handleCloseFault(acct, `账户「${acct.label}」KORU 平空对冲盘口不新鲜或缺失（剩余 ${remKoru} 张）：${f.staleReason ?? ''}`, 'close-hedge-book');
                      if (faultRes.haltJob) return faultRes.result;
                      isolatedCount++;
                      hedgeFaulted = true;
                      break;
                    }
                    const iocPx = computeIocLimitPx('buy', latestKoru.bestAsk, pv.slippageBp, cached.koruSpecTickSz);
                    const hRes = await runner.runSingleIocOrder({
                      resolved: acct.resolved,
                      accountId: acct.accountId,
                      accountLabel: acct.label,
                      job,
                      jobHex14,
                      batchIndex: batchIdx,
                      role: 'hc',
                      attempt: hAttempt,
                      instId: OKX_KORU_INST_ID,
                      side: 'buy',
                      posMode: acct.posMode,
                      reduceOnly: true,
                      px: iocPx,
                      sz: remKoru,
                      hedgedEwySz: acct.unhedgedClosedEwy,
                    });

                    if (hRes.outcome === 'attention') {
                      const faultRes = handleCloseFault(acct, hRes.reason, 'close-hedge');
                      if (faultRes.haltJob) return faultRes.result;
                      isolatedCount++;
                      hedgeFaulted = true;
                      break;
                    }
                    if (hRes.outcome === 'rejected' || hRes.outcome === 'not_sent') {
                      const faultRes = handleCloseFault(acct, `账户「${acct.label}」KORU 平空 IOC 被拒/未发（${hRes.message}），剩余 ${remKoru} 张`, 'close-hedge-rejected');
                      if (faultRes.haltJob) return faultRes.result;
                      isolatedCount++;
                      hedgeFaulted = true;
                      break;
                    }
                    if (!isZero(hRes.filledSz)) {
                      remKoru = cmp(remKoru, hRes.filledSz) > 0 ? sub(remKoru, hRes.filledSz) : '0';
                      acct.completedKoruQty = add(acct.completedKoruQty, hRes.filledSz);
                      acct.remainingRemoteKoru = cmp(acct.remainingRemoteKoru, hRes.filledSz) > 0
                        ? sub(acct.remainingRemoteKoru, hRes.filledSz)
                        : '0';
                    }
                  }

                  if (hedgeFaulted) continue;

                  if (cmp(remKoru, cached.koruSpecMinSz) >= 0) {
                    const faultRes = handleCloseFault(
                      acct,
                      `账户「${acct.label}」KORU 平空 IOC 重试 ${MAX_HEDGE_RETRIES} 次耗尽，仍有 ${remKoru} 张未平`,
                      'close-hedge-exhausted',
                    );
                    if (faultRes.haltJob) return faultRes.result;
                    isolatedCount++;
                    continue;
                  }
                  acct.unhedgedClosedEwy = '0';
                }

                job.activeTokenUid = null;
                job.currentAccountId = null;
                job.currentAccountLabel = null;
                tokenRuntime.holderAccountId = null;
                tokenRuntime.holderLabel = null;
                tokenRuntime.holderUidMasked = null;
                job.completedSlices++;
                executedSlices++;
                job.updatedAt = now();
                commitOrBlockLedger(() => store.upsertJob(job), '平仓批次进度写盘失败', acct.uid);
              } else {
                job.activeTokenUid = null;
                job.currentAccountId = null;
                job.currentAccountLabel = null;
                tokenRuntime.holderAccountId = null;
                tokenRuntime.holderLabel = null;
                tokenRuntime.holderUidMasked = null;
                executedSlices++;
                if (fatalRejected || haltedZero || stopRequested || engineStopping) {
                  break;
                }
              }
              if (fatalRejected || haltedZero || stopRequested || engineStopping) break;
            }

            // B-P1-3 / RF2-P1-1：按账户串行兜底单腿 KORU 尾单只减平空（全平零头或单腿 KORU 按比例退出）
            if (!stopRequested && !engineStopping && !memoryLedgerBlocked) {
              for (const acct of runtimes) {
                if (acct.faulted || stopRequested || engineStopping) continue;
                if (!pv.fullClose && !isZero(acct.targetEwyClose)) continue;

                const curPos = getOrCreateAccountPosition(acct.uid, acct.accountId, acct.kind).position;
                if (!isZero(curPos.ewyQty) || isZero(curPos.koruQty)) continue;

                const tailLabel = pv.fullClose ? '全平尾单' : '单腿 KORU 平空尾单';
                const desiredTail = pv.fullClose
                  ? decMin(curPos.koruQty, acct.remainingRemoteKoru)
                  : decMin(acct.estCloseKoruQty, decMin(curPos.koruQty, acct.remainingRemoteKoru));
                let remClose = floorToStep(desiredTail, cached.koruSpecLotSz);
                if (cmp(remClose, cached.koruSpecMinSz) < 0) continue;

                if (batchIndexCounter > 0 && pv.sliceIntervalSec > 0) {
                  tokenRuntime.cooldownUntilMs = now() + pv.sliceIntervalSec * 1_000;
                  await sleep(pv.sliceIntervalSec * 1_000, stopController.signal);
                  tokenRuntime.cooldownUntilMs = null;
                  if (stopRequested || engineStopping) break;
                }

                const tailBatchIdx = batchIndexCounter++;
                job.activeTokenUid = acct.uid;
                job.currentAccountId = acct.accountId;
                job.currentAccountLabel = acct.label;
                job.updatedAt = now();
                tokenRuntime.holderAccountId = acct.accountId;
                tokenRuntime.holderLabel = acct.label;
                tokenRuntime.holderUidMasked = acct.uidMasked;
                commitOrBlockLedger(() => store.upsertJob(job), `${tailLabel}落盘令牌持有账户失败`, acct.uid);

                let tailFaulted = false;
                for (let hAttempt = 0; hAttempt < MAX_HEDGE_RETRIES; hAttempt++) {
                  if (cmp(remClose, cached.koruSpecMinSz) < 0) break;
                  if (memoryLedgerBlocked) {
                    throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? '账本已锁定禁止平仓');
                  }
                  if (hAttempt > 0) {
                    job.hedgeRetryCount++;
                    commitOrBlockLedger(() => store.upsertJob(job), `${tailLabel}重试计数写盘失败`, acct.uid);
                  }
                  try {
                    await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
                  } catch (err) {
                    const faultRes = handleCloseFault(acct, `账户「${acct.label}」${tailLabel} KORU 盘口刷新失败（剩余 ${remClose} 张）：${sanitizeErrorText(err)}`, 'close-tail-book');
                    if (faultRes.haltJob) return faultRes.result;
                    isolatedCount++;
                    tailFaulted = true;
                    break;
                  }
                  const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                  if (!f.bookFresh || !latestKoru.bestAsk) {
                    const faultRes = handleCloseFault(acct, `账户「${acct.label}」${tailLabel} KORU 盘口不新鲜或缺失（剩余 ${remClose} 张）：${f.staleReason ?? ''}`, 'close-tail-book');
                    if (faultRes.haltJob) return faultRes.result;
                    isolatedCount++;
                    tailFaulted = true;
                    break;
                  }
                  const iocPx = computeIocLimitPx('buy', latestKoru.bestAsk, pv.slippageBp, cached.koruSpecTickSz);
                  const hRes = await runner.runSingleIocOrder({
                    resolved: acct.resolved,
                    accountId: acct.accountId,
                    accountLabel: acct.label,
                    job,
                    jobHex14,
                    batchIndex: tailBatchIdx,
                    role: 'hc',
                    attempt: hAttempt,
                    instId: OKX_KORU_INST_ID,
                    side: 'buy',
                    posMode: acct.posMode,
                    reduceOnly: true,
                    px: iocPx,
                    sz: remClose,
                  });
                  if (hRes.outcome === 'attention') {
                    const faultRes = handleCloseFault(acct, `账户「${acct.label}」${tailLabel} KORU 平空异常：${hRes.reason}`, 'close-tail');
                    if (faultRes.haltJob) return faultRes.result;
                    isolatedCount++;
                    tailFaulted = true;
                    break;
                  }
                  if (hRes.outcome === 'rejected' || hRes.outcome === 'not_sent') {
                    const faultRes = handleCloseFault(acct, `账户「${acct.label}」${tailLabel} KORU 平空被拒/未发（${hRes.message}），剩余 ${remClose} 张`, 'close-tail-rejected');
                    if (faultRes.haltJob) return faultRes.result;
                    isolatedCount++;
                    tailFaulted = true;
                    break;
                  }
                  if (!isZero(hRes.filledSz)) {
                    remClose = cmp(remClose, hRes.filledSz) > 0 ? sub(remClose, hRes.filledSz) : '0';
                    acct.completedKoruQty = add(acct.completedKoruQty, hRes.filledSz);
                    acct.remainingRemoteKoru = cmp(acct.remainingRemoteKoru, hRes.filledSz) > 0
                      ? sub(acct.remainingRemoteKoru, hRes.filledSz)
                      : '0';
                  }
                }

                if (tailFaulted) continue;

                if (cmp(remClose, cached.koruSpecMinSz) >= 0) {
                  const faultRes = handleCloseFault(
                    acct,
                    `账户「${acct.label}」${tailLabel} KORU 平空 IOC 重试 ${MAX_HEDGE_RETRIES} 次耗尽，仍有 ${remClose} 张空仓未平，已转 attention`,
                    'close-tail-exhausted',
                  );
                  if (faultRes.haltJob) return faultRes.result;
                  isolatedCount++;
                  continue;
                }

                job.activeTokenUid = null;
                job.currentAccountId = null;
                job.currentAccountLabel = null;
                tokenRuntime.holderAccountId = null;
                tokenRuntime.holderLabel = null;
                tokenRuntime.holderUidMasked = null;
                if (isZero(acct.targetEwyClose)) {
                  job.completedSlices++;
                  job.updatedAt = now();
                  commitOrBlockLedger(() => store.upsertJob(job), `${tailLabel}批次进度写盘失败`, acct.uid);
                }
              }
            }

            const endTs = now();
            if (job.status === 'running' || job.status === 'stopping') {
              job.status = stopRequested || engineStopping || haltedZero ? 'stopped' : 'completed';
              job.activeTokenUid = null;
              job.currentAccountId = null;
              job.currentAccountLabel = null;
              job.finishedAt = endTs;
              job.updatedAt = endTs;
              const isoNote = isolatedCount > 0 ? `（隔离故障账户 ${isolatedCount} 户）` : '';
              job.summary = `只减平仓${job.status === 'completed' ? '完成' : '已停止'}：EWY 平多 ${job.completedEwyQty} 股，KORU 平空 ${job.completedKoruQty} 张${isoNote}`;
            }

            const finalPos = store.getLedgerState().position;
            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(finalPos);
            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.upsertJob(job);
                store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
              });
            }, '平仓任务终态写盘失败', job.participantUids);

            if (!isZero(job.completedEwyQty) || !isZero(job.completedKoruQty)) {
              emitAlert(
                `okx-koru-close:${job.id}`,
                'exdiv-arb-progress',
                `okx-koru:close:${job.id}`,
                `【除息 OKX 原生平仓】${job.summary}`,
              );
            }

            return { job: maskedJob, position: maskedPos };
          } finally {
            if (jobActivated) {
              activeJob = null;
              activeStopController = null;
              stopRequested = false;
              resetTokenRuntime();
              inflightEwyByUid.clear();
            }
            uidLock.release();
          }
        };

        return await trackTask(run());
      });
    },

    async stopJob(
      body: unknown,
      requestId: string,
      subject: string,
    ): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> {
      return runIdempotent(requestId, subject, 'okx-stop', body ?? {}, async payloadHash => {
        if (!activeJob) {
          throw new ContractError(409, 'no_active_job', '当前没有正在运行的 OKX 任务');
        }
        const reason = isObject(body) && typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 120)
          : '人工请求停止续批（当前对冲收敛即停）';
        stopRequested = true;
        activeJob.stopRequested = true;
        activeJob.stopReason = reason;
        activeJob.status = 'stopping';
        activeJob.updatedAt = now();
        activeStopController?.abort();

        const position = store.getLedgerState().position;
        const maskedJob = maskJobForView(activeJob);
        const maskedPos = maskPositionForView(position);
        store.transaction(() => {
          store.upsertJob(activeJob!);
          store.saveTradeRequest({
            requestId,
            subject,
            operation: 'okx-stop',
            state: 'accepted',
            rejectionCode: null,
            referenceKind: 'job',
            referenceId: activeJob!.id,
            payloadHash,
            responseJson: JSON.stringify({ job: maskedJob, position: maskedPos }),
            acceptedAt: now(),
          });
        });

        return { job: maskedJob, position: maskedPos };
      });
    },

    async previewRebalance(body: unknown, signal: AbortSignal): Promise<OkxKoruRebalancePreview> {
      const block = isLedgerBlocked();
      if (block.blocked) {
        throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止调仓：${block.reason ?? ''}`);
      }
      if (activeJob !== null) {
        throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
      }
      const raw = body == null ? {} : body;
      if (!isObject(raw)) throw new ContractError(400, 'invalid_body', '调仓预览参数须为对象');
      const ordType: 'ioc' | 'post_only' = raw.ordType === 'post_only' ? 'post_only' : 'ioc';
      if (raw.accountId !== undefined && raw.accountId !== null && typeof raw.accountId !== 'string') {
        throw new ContractError(400, 'invalid_body', 'accountId 须为字符串');
      }
      const targetAccountId = typeof raw.accountId === 'string' && raw.accountId.trim().length > 0
        ? raw.accountId.trim()
        : null;

      const config = store.getConfig();
      if (
        config.rebalanceBlockAboveTierLine
        && (raw.allowCrossTier950 === true || raw.confirmCrossTier950 === true)
      ) {
        throw new ContractError(
          409,
          'tier_950_cross_blocked',
          '当前已开启 950 股跨档硬顶拦截（rebalanceBlockAboveTierLine=true），禁止请求跨过 950 股红线',
        );
      }

      const ledger = store.getLedgerState();
      const { entries: poolEntries, legacySingleMode } = listEffectivePoolAccounts(config);
      const entryByUid = new Map(poolEntries.map(e => [e.record.uid, e.record]));
      const entryById = new Map(poolEntries.map(e => [e.record.accountId, e.record]));
      const allPositions = listEffectiveAccountPositions();

      let targetAccounts: OkxKoruPoolAccountRecord[] = [];
      let targetAccountLabel: string | null = null;
      if (targetAccountId !== null) {
        const rec = entryById.get(targetAccountId) ?? store.getPoolAccount(targetAccountId);
        if (!rec) {
          throw new ContractError(409, 'account_not_found', `账户池中未找到账户 ${targetAccountId}`);
        }
        targetAccounts = [rec];
        targetAccountLabel = rec.label;
      } else {
        const seen = new Set<string>();
        for (const ap of allPositions) {
          if (ap.position.status !== 'open' || isZero(ap.position.koruQty)) continue;
          seen.add(ap.uid);
          const rec = entryByUid.get(ap.uid) ?? store.getPoolAccountByUid(ap.uid) ?? {
            accountId: ap.accountId,
            kind: ap.accountSource,
            uid: ap.uid,
            mainUid: mainUidByUid.get(ap.uid) ?? null,
            label: defaultLabelForKind(ap.accountSource),
            enabled: true,
            maxEwySharesOverride: null,
            maxKoruSharesOverride: null,
            posMode: posModeByUid.get(ap.uid) ?? ap.position.posMode,
            createdAt: ap.updatedAt,
            updatedAt: ap.updatedAt,
          };
          targetAccounts.push(rec);
        }
        if (targetAccounts.length === 0) {
          throw new ContractError(409, 'no_open_position', '当前无活跃 KORU/EWY 持仓，无法调仓');
        }
      }

      await refreshMarketInternal(signal);

      const evalResults: AccountRebalanceEvalResult[] = [];
      for (const acct of targetAccounts) {
        const resolved = resolveTargetCredentialsStrictUid({
          accountId: acct.accountId,
          label: acct.label,
          kind: acct.kind,
          uid: acct.uid,
        });
        const res = await evaluateAccountRebalancePlan({
          config,
          account: acct,
          resolved,
          signal,
          auto: false,
        });
        if (!res.ok && res.markAttention) {
          const curAp = getOrCreateAccountPosition(acct.uid, acct.accountId, acct.kind);
          curAp.position.status = 'attention';
          curAp.position.attentionReason = res.message;
          curAp.position.updatedAt = now();
          curAp.rebalanceState = {
            ...curAp.rebalanceState,
            lastRunAt: now(),
            lastOutcome: res.outcome,
            lastMessage: res.message,
          };
          curAp.updatedAt = now();
          store.saveAccountPosition(curAp);
          emitAlert(
            `okx-koru-rb-preview-mismatch:${now()}:${acct.accountId}`,
            'exdiv-arb-fault',
            `okx-koru:rb-mismatch:${acct.accountId}:${curAp.position.revision}`,
            `【除息 OKX 原生故障】手动调仓预览发现账户「${acct.label}」远端持仓失配，已转 attention：${res.message}`,
          );
        }
        evalResults.push(res);
      }

      let okPlans = orderRebalancePlansForSmp(
        evalResults.filter((r): r is AccountRebalanceEvalOk => r.ok),
      );
      const failedPlans = evalResults.filter((r): r is AccountRebalanceEvalFail => !r.ok);

      // BE-P1-3：pause_all 且池内存在任意 attention 账户时，拦截加多调仓（仅放行 L084 只减调仓）
      if (config.poolFaultPolicy === 'pause_all' && hasAnyAttentionAccountInPool()) {
        const kept: AccountRebalanceEvalOk[] = [];
        for (const p of okPlans) {
          if (p.direction === 'add_long_ewy') {
            failedPlans.push({
              ok: false,
              accountId: p.accountId,
              label: p.label,
              uid: p.uid,
              uidMasked: p.uidMasked,
              outcome: 'skipped_hold',
              status: 409,
              code: 'pool_paused_by_fault',
              message: `账户池存在待人工核对（attention）账户且策略为 pause_all，已拦截账户「${p.label}」加多调仓（仅放行 L084 只减调仓）`,
              currentEwyQty: p.currentEwyQty,
              effectiveMaxEwyShares: p.effectiveMaxEwyShares,
              direction: p.direction,
            });
          } else {
            kept.push(p);
          }
        }
        okPlans = kept;
      }

      if (okPlans.length === 0) {
        const pausedFail = failedPlans.find(f => f.code === 'pool_paused_by_fault');
        if (pausedFail) {
          throw new ContractError(409, 'pool_paused_by_fault', pausedFail.message);
        }
        const tierBlocked = failedPlans.find(f => f.code === 'tier_950_cross_blocked');
        if (tierBlocked) {
          throw new ContractError(409, 'tier_950_cross_blocked', tierBlocked.message);
        }
        const firstFail = failedPlans[0]!;
        throw new ContractError(firstFail.status, firstFail.code, firstFail.message);
      }

      // 组装 950 股跨档汇总（包含被截断账户、被硬阻断账户及需显式确认账户）
      const tierCrossAccounts: OkxKoruTierCrossAccount[] = [];
      for (const p of okPlans) {
        if (p.tierCrossAccount) tierCrossAccounts.push(p.tierCrossAccount);
      }
      for (const f of failedPlans) {
        if (f.tierCrossAccount) tierCrossAccounts.push(f.tierCrossAccount);
      }

      const tierCrossBlocked = config.rebalanceBlockAboveTierLine && tierCrossAccounts.length > 0;
      const tierCrossRequiresConfirm = !config.rebalanceBlockAboveTierLine && okPlans.some(p => p.tierCrossRequiresConfirm);

      const allocations = [
        ...okPlans.map(p => buildRebalanceAllocationRow({
          accountId: p.accountId,
          label: p.label,
          uidMasked: p.uidMasked,
          direction: p.direction,
          currentEwyQty: p.currentEwyQty,
          deltaEwyQty: p.deltaEwyQty,
          effectiveMaxEwyShares: p.effectiveMaxEwyShares,
          plannedSlices: p.plannedSlices,
          cappedByTier950: p.cappedByTier950,
          cappedByGuard: p.cappedByGuard,
          guardNotes: p.guardNotes,
          skippedReason: null,
        })),
        ...failedPlans.map(f => buildRebalanceAllocationRow({
          accountId: f.accountId,
          label: f.label,
          uidMasked: f.uidMasked,
          direction: f.direction ?? 'add_long_ewy',
          currentEwyQty: f.currentEwyQty ?? '0',
          deltaEwyQty: '0',
          effectiveMaxEwyShares: f.effectiveMaxEwyShares ?? config.defaultMaxEwySharesPerAccount,
          plannedSlices: 0,
          cappedByTier950: f.code === 'tier_950_cross_blocked',
          cappedByGuard: f.code === 'tier_950_cross_blocked' || f.outcome === 'blocked_cap',
          guardNotes: [],
          skippedReason: f.message,
        })),
      ];

      const totalTargetUsd = round2(okPlans.reduce((acc, p) => acc + p.targetEwyIndexNotionalUsd, 0));
      const totalCurrentUsd = round2(okPlans.reduce((acc, p) => acc + p.currentEwyIndexNotionalUsd, 0));
      const totalDeltaUsd = round2(okPlans.reduce((acc, p) => acc + p.deltaEwyUsd, 0));
      const totalDeltaQty = sumDecimalStrings(okPlans.map(p => p.deltaEwyQty));
      const totalPlannedSlices = okPlans.reduce((acc, p) => acc + p.plannedSlices, 0);
      const hasReduce = okPlans.some(p => p.direction === 'reduce_long_ewy');
      const hasAdd = okPlans.some(p => p.direction === 'add_long_ewy');
      const aggregateDirection: 'add_long_ewy' | 'reduce_long_ewy' = hasReduce && !hasAdd
        ? 'reduce_long_ewy'
        : hasAdd && !hasReduce
          ? 'add_long_ewy'
          : (totalDeltaUsd >= 0 ? 'add_long_ewy' : 'reduce_long_ewy');

      const guardNotes = [...new Set(okPlans.flatMap(p => p.guardNotes))];
      const warnings = [...new Set(okPlans.flatMap(p => p.warnings))];
      if (hasReduce && hasAdd) {
        guardNotes.unshift('混合方向调仓已启用 SMP 防护：严格先串行完成全部减多账户并核清零挂单，再串行执行加多账户');
      }
      for (const f of failedPlans) {
        if (f.code === 'tier_950_cross_blocked') {
          warnings.push(f.message);
        }
      }

      const lead = okPlans[0]!;
      const poolRevision = store.getPoolRevision();
      const finalPositionRevision = store.getLedgerState().position.revision;
      const scope: 'pool' | 'account' = targetAccountId !== null
        ? 'account'
        : (targetAccounts.length > 1 || poolEntries.length > 1 ? 'pool' : 'account');

      const preview: OkxKoruRebalancePreview = {
        previewId: `okp-rb-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        configRevision: config.revision,
        positionRevision: finalPositionRevision,
        nyDate: lead.nyDate,
        direction: aggregateDirection,
        ewyIndexPx: lead.ewyIndexPx,
        koruIndexPx: lead.koruIndexPx,
        targetEwyIndexNotionalUsd: totalTargetUsd,
        currentEwyIndexNotionalUsd: totalCurrentUsd,
        deltaEwyUsd: totalDeltaUsd,
        deltaEwyQty: totalDeltaQty,
        plannedSlices: totalPlannedSlices,
        limitPx: lead.limitPx,
        slippageBp: config.slippageBp,
        cappedByGuard: okPlans.some(p => p.cappedByGuard),
        guardNotes,
        poolRevision,
        scope,
        targetAccountId,
        targetAccountLabel,
        tierCrossBlocked,
        tierCrossRequiresConfirm,
        tierCrossAccounts,
        allocations,
        warnings,
      };

      putPreview({
        kind: 'rebalance',
        preview,
        poolRevision,
        legacySingleMode,
        accountSource: okPlans.length === 1 ? okPlans[0]!.kind : config.accountSource,
        targetAccountId,
        ordType,
        participants: okPlans.map(p => ({
          accountId: p.accountId,
          uid: p.uid,
          kind: p.kind,
          label: p.label,
          positionRevision: p.expectedPositionRevision,
          effectiveMaxEwy: p.effectiveMaxEwyShares,
          effectiveMaxKoru: config.defaultMaxKoruSharesPerAccount,
          plannedEwyQty: p.deltaEwyQty,
          plannedKoruEstQty: '0',
        })),
        ewySpecLotSz: lead.ewySpecLotSz,
        ewySpecMinSz: lead.ewySpecMinSz,
        ewySpecTickSz: lead.ewySpecTickSz,
      });

      return preview;
    },

    async executeRebalance(
      body: unknown,
      requestId: string,
      subject: string,
      signal: AbortSignal,
    ): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> {
      // confirmCrossTier950 随完整 body 纳入 hashPayload，确保未确认与已确认请求绝不混用同一 requestId
      return runIdempotent(requestId, subject, 'okx-rebalance', body, async payloadHash => {
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，拒绝发起调仓');
        }
        const block = isLedgerBlocked();
        if (block.blocked) {
          throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止调仓：${block.reason ?? ''}`);
        }
        if (activeJob !== null) {
          throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
        }
        if (!isObject(body)) throw new ContractError(400, 'invalid_body', '调仓请求体须为对象');
        const config = store.getConfig();
        if (
          config.rebalanceBlockAboveTierLine
          && (body.allowCrossTier950 === true || body.confirmCrossTier950 === true)
        ) {
          throw new ContractError(
            409,
            'tier_950_cross_blocked',
            '当前已开启 950 股跨档硬顶拦截（rebalanceBlockAboveTierLine=true），禁止提交跨档确认',
          );
        }

        const ledger = store.getLedgerState();
        const confirmCrossTier950 = body.confirmCrossTier950 === true;
        // BE-P1-3：pause_all 且池内存在 attention 账户时，对含 add_long_ewy 的调仓预览直接抛 409 pool_paused_by_fault（放行 L084 减多）
        if (typeof body.previewId === 'string' && body.previewId.trim()) {
          const peeked = previewCache.get(body.previewId);
          if (peeked && peeked.kind === 'rebalance' && now() <= peeked.preview.expiresAt) {
            const peekedHasAdd = peeked.preview.allocations
              ? peeked.preview.allocations.some(a => a.plannedSlices > 0 && a.direction === 'add_long_ewy')
              : peeked.preview.direction === 'add_long_ewy';
            if (config.poolFaultPolicy === 'pause_all' && hasAnyAttentionAccountInPool() && peekedHasAdd) {
              throw new ContractError(
                409,
                'pool_paused_by_fault',
                '账户池存在待人工核对（attention）账户且故障策略为 pause_all，已拦截加多调仓（仅放行 L084 只减调仓）',
              );
            }
            if (peeked.preview.tierCrossRequiresConfirm && !confirmCrossTier950) {
              throw new ContractError(
                409,
                'tier_950_confirm_required',
                '本次调仓将越过 950 股 40× 跨档红线，须显式传入 confirmCrossTier950=true 确认执行',
              );
            }
          }
        }
        const cached = consumePreview(body.previewId, 'rebalance', config, ledger.position);

        if (cached.preview.tierCrossRequiresConfirm && !confirmCrossTier950) {
          throw new ContractError(
            409,
            'tier_950_confirm_required',
            '本次调仓将越过 950 股 40× 跨档红线，须显式传入 confirmCrossTier950=true 确认执行',
          );
        }

        const expectedConfigRevision = config.revision;
        const expectedPoolRevision = cached.poolRevision;
        const { entries: poolEntries } = listEffectivePoolAccounts(config);
        const entryByUid = new Map(poolEntries.map(e => [e.record.uid, e.record]));

        await refreshMarketInternal(signal);

        const freshPlans: AccountRebalanceEvalOk[] = [];
        const failedPlans: AccountRebalanceEvalFail[] = [];

        for (const ref of cached.participants) {
          const acctRec: OkxKoruPoolAccountRecord = entryByUid.get(ref.uid) ?? store.getPoolAccountByUid(ref.uid) ?? {
            accountId: ref.accountId,
            kind: ref.kind,
            uid: ref.uid,
            mainUid: mainUidByUid.get(ref.uid) ?? null,
            label: ref.label,
            enabled: true,
            maxEwySharesOverride: null,
            maxKoruSharesOverride: null,
            posMode: posModeByUid.get(ref.uid) ?? null,
            createdAt: now(),
            updatedAt: now(),
          };
          const resolved = resolveTargetCredentialsStrictUid({
            accountId: acctRec.accountId,
            label: acctRec.label,
            kind: acctRec.kind,
            uid: acctRec.uid,
          });
          const plan = await evaluateAccountRebalancePlan({
            config,
            account: acctRec,
            resolved,
            signal,
            auto: false,
          });
          if (!plan.ok) {
            if (plan.markAttention) {
              const curAp = getEffectiveAccountPosition(ref.uid);
              if (curAp && curAp.position.revision === ref.positionRevision && curAp.position.status === 'open') {
                curAp.position.status = 'attention';
                curAp.position.attentionReason = plan.message;
                curAp.position.updatedAt = now();
                curAp.rebalanceState = {
                  ...curAp.rebalanceState,
                  lastRunAt: now(),
                  lastOutcome: plan.outcome,
                  lastMessage: plan.message,
                };
                curAp.updatedAt = now();
                store.saveAccountPosition(curAp);
              }
            }
            failedPlans.push(plan);
          } else {
            freshPlans.push(plan);
          }
        }

        if (freshPlans.length === 0) {
          const tierBlk = failedPlans.find(f => f.code === 'tier_950_cross_blocked');
          if (tierBlk) throw new ContractError(409, 'tier_950_cross_blocked', tierBlk.message);
          const first = failedPlans[0]!;
          throw new ContractError(first.status, first.code, first.message);
        }

        // BE-P1-3：执行前重算若触发 pause_all + attention，拦截任何 add_long_ewy 方向（放行 L084 减多）
        if (
          config.poolFaultPolicy === 'pause_all'
          && hasAnyAttentionAccountInPool()
          && freshPlans.some(p => p.direction === 'add_long_ewy')
        ) {
          throw new ContractError(
            409,
            'pool_paused_by_fault',
            '账户池存在待人工核对（attention）账户且故障策略为 pause_all，已拦截加多调仓（仅放行 L084 只减调仓）',
          );
        }

        // BE-P1-5：执行前逐账户防绕过校验（禁止借另一账户布尔标志静默跨 950 股，或扩大已披露投后股数）
        const previewTierCrossById = new Map(
          (cached.preview.tierCrossAccounts ?? []).map(a => [a.accountId, a]),
        );
        for (const p of freshPlans) {
          if (!p.tierCrossRequiresConfirm) continue;
          const freshProjected = p.tierCrossAccount?.projectedEwyQty ?? add(p.currentEwyQty, p.deltaEwyQty);
          const disclosed = previewTierCrossById.get(p.accountId);
          if (!cached.preview.tierCrossRequiresConfirm || !disclosed) {
            throw new ContractError(
              409,
              'preview_stale',
              `盘口指数变动导致账户「${p.label}」新触碰 950 股跨档红线（预计投后 ${freshProjected} 股），旧预览未披露该账户跨档，请重新预演确认`,
            );
          }
          if (cmp(freshProjected, disclosed.projectedEwyQty) > 0) {
            throw new ContractError(
              409,
              'preview_stale',
              `盘口指数变动导致账户「${p.label}」跨档投后股数由预览披露的 ${disclosed.projectedEwyQty} 股扩大至 ${freshProjected} 股，请重新预演确认`,
            );
          }
        }
        const freshRequiresConfirm = freshPlans.some(p => p.tierCrossRequiresConfirm);
        if (freshRequiresConfirm && !confirmCrossTier950) {
          throw new ContractError(
            409,
            'tier_950_confirm_required',
            '本次调仓将越过 950 股 40× 跨档红线，须显式确认后方可执行',
          );
        }
        if (freshPlans.length === 1 && cached.participants.length === 1 && freshPlans[0]!.direction !== cached.preview.direction) {
          throw new ContractError(409, 'preview_stale', '盘口指数变动导致调仓方向反转，请重新预演');
        }

        const res = await trackTask(
          runPoolRebalanceExecution({
            requestId,
            subject,
            payloadHash,
            auto: false,
            nyDate: freshPlans[0]!.nyDate,
            plans: freshPlans,
            ordType: cached.ordType,
            config,
            expectedConfigRevision,
            expectedPoolRevision,
            scope: cached.preview.scope ?? (freshPlans.length > 1 ? 'pool' : 'account'),
            targetAccountId: cached.targetAccountId,
            targetAccountLabel: cached.preview.targetAccountLabel ?? null,
            recordTradeRequest: true,
          }),
        );
        if (!res) {
          throw new ContractError(409, 'preview_stale', '调仓前持仓或状态已变更，请重新预演');
        }
        return { job: res.job, position: res.position };
      });
    },

    async reconcile(
      requestId: string,
      subject: string,
      signal: AbortSignal,
      body?: unknown,
    ): Promise<OkxKoruReconcileResult> {
      const accountIdArg = isObject(body) && typeof body.accountId === 'string' && body.accountId.trim().length > 0
        ? body.accountId.trim()
        : undefined;
      const hashBody = accountIdArg !== undefined ? { accountId: accountIdArg } : {};

      return await trackTask(
        runIdempotent(requestId, subject, 'okx-reconcile', hashBody, async payloadHash => {
          if (activeJob !== null) {
            throw new ContractError(409, 'job_in_progress', '存在正在运行的任务，请等待停止后再核单');
          }
          const config = store.getConfig();
          const target = resolveSingleTargetAccount(accountIdArg, config);
          const resolved = resolveTargetCredentialsStrictUid(target);
          const uidLock = await accounts.acquireUidLock(target.uid);

          try {
            const acctCfg = await client.readAccountConfig(resolved.credentials, signal);
            if (acctCfg.uid !== resolved.uid || acctCfg.uid !== target.uid) {
              throw new ContractError(409, 'uid_mismatch', `账户「${target.label}」OKX 返回 UID 与目标归属 UID 不一致`);
            }
            posModeByUid.set(acctCfg.uid, acctCfg.posMode);
            if (acctCfg.mainUid) mainUidByUid.set(acctCfg.uid, acctCfg.mainUid);

            // 仅查目标 UID 归属的未决订单，严禁跨号核单混账
            const unresolved = listUnresolvedOrdersForUid(target.uid);
            const notes: string[] = [];
            let stillUnresolvedCount = 0;
            const notFoundCandidates: OkxKoruOrderRecord[] = [];

            for (const order of unresolved) {
              if (order.status === 'prepared') {
                order.status = 'not_sent';
                order.updatedAt = now();
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单标记未发单 ${order.clOrdId} 写盘失败`, target.uid);
                continue;
              }

              let detail: OkxRemoteOrderDetail | null;
              try {
                detail = await client.queryOrder(
                  resolved.credentials,
                  { instId: order.instId, ordId: order.remoteOrdId, clOrdId: order.clOrdId },
                  signal,
                );
              } catch (err) {
                // B-P2-2：查单异常必须重置连续查无计数（L093）
                order.notFoundChecks = 0;
                order.firstNotFoundAt = null;
                order.lastNotFoundAt = null;
                order.updatedAt = now();
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单异常重置 ${order.clOrdId} 写盘失败`, target.uid);
                stillUnresolvedCount++;
                notes.push(`订单 ${order.clOrdId} 查单失败（${sanitizeErrorText(err)}），保留未决`);
                continue;
              }

              if (detail !== null) {
                order.notFoundChecks = 0;
                order.firstNotFoundAt = null;
                order.lastNotFoundAt = null;
                try {
                  await runner.syncOrderDetailAndFills(resolved, order, detail, signal);
                } catch (err) {
                  order.status = 'uncertain';
                  order.errorMessage = sanitizeErrorText(err);
                  order.updatedAt = now();
                  commitOrBlockLedger(() => store.recordOrderProgress(order), `核单同步成交失败写盘（${order.clOrdId}）`, target.uid);
                  stillUnresolvedCount++;
                  notes.push(`订单 ${order.clOrdId} 成交明细核对失败（${sanitizeErrorText(err)}），保留未决`);
                  continue;
                }

                // B-P0-1：按 bookedFilledSz/bookedFee 同事务入账到目标 UID 独立账本
                commitOrBlockLedger(
                  () =>
                    runner.bookOrderFillDeltaInTx({
                      order,
                      bindingUid: target.uid,
                      accountId: target.accountId,
                      accountSource: target.kind,
                      posMode: acctCfg.posMode,
                    }),
                  `核单入账 ${order.clOrdId} 写盘失败`,
                  target.uid,
                );

                if (!detail.terminal) {
                  stillUnresolvedCount++;
                  notes.push(`订单 ${order.clOrdId} 仍在挂单（state=${detail.state}）`);
                } else {
                  notes.push(`订单 ${order.clOrdId} 核实终态 ${order.status}（成交 ${order.filledSz}）`);
                }
                continue;
              }

              // detail === null (51603)：延后至 L091 重读新鲜挂单与持仓后再判定未建单与反证（B-P0-2）
              notFoundCandidates.push(order);
            }

            // B-P0-2 (L091)：全部 queryOrder 与 readOrderFills 完成后统一拉取目标账户新鲜挂单与持仓
            const pending = await client.readPendingOrders(resolved.credentials, signal);
            const remotePositions = await client.readPositions(resolved.credentials, acctCfg.posMode, signal);
            const extracted = extractRemoteLegQuantities(remotePositions);
            const pendingByClOrdId = new Set(pending.orders.map(o => o.clOrdId).filter(Boolean));
            const pendingByOrdId = new Set(pending.orders.map(o => o.ordId).filter(Boolean));
            const freshApForEvidence = getOrCreateAccountPosition(target.uid, target.accountId, target.kind);

            for (const order of notFoundCandidates) {
              const tCheck = now();
              if (order.remoteOrdId !== null) {
                order.status = 'uncertain';
                order.updatedAt = tCheck;
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单保留已受理未决单 ${order.clOrdId} 写盘失败`, target.uid);
                stillUnresolvedCount++;
                notes.push(`订单 ${order.clOrdId}（已受理 ordId=${order.remoteOrdId}）查无记录，禁止判为未建单，请核实远端状态后走人工交接（handoff）`);
                continue;
              }

              const inPending = pendingByClOrdId.has(order.clOrdId)
                || (order.remoteOrdId !== null && pendingByOrdId.has(order.remoteOrdId));
              if (inPending) {
                order.notFoundChecks = 0;
                order.firstNotFoundAt = null;
                order.lastNotFoundAt = null;
              } else {
                const canCountCheck = order.lastNotFoundAt === null || (tCheck - order.lastNotFoundAt) >= reconcileMinGapMs;
                if (canCountCheck) {
                  order.notFoundChecks += 1;
                  if (order.firstNotFoundAt === null) order.firstNotFoundAt = tCheck;
                  order.lastNotFoundAt = tCheck;
                }
              }

              const sentAt = order.sentAt ?? order.createdAt;
              const elapsedSinceSend = tCheck - sentAt;
              const gracePassed = elapsedSinceSend >= reconcileGraceMs;
              const spanMs = order.firstNotFoundAt !== null && order.lastNotFoundAt !== null
                ? order.lastNotFoundAt - order.firstNotFoundAt
                : 0;
              const spanOk = spanMs >= 2 * reconcileMinGapMs;
              const hasFillEvidence =
                !isZero(order.filledSz)
                || !isZero(order.bookedFilledSz ?? '0')
                || Object.keys(order.fillsByTradeId).length > 0;
              const hasPositionCounterEvidence =
                (order.instId === OKX_EWY_INST_ID && order.side === 'buy' && cmp(extracted.ewyLong, freshApForEvidence.position.ewyQty) > 0)
                || (order.instId === OKX_EWY_INST_ID && order.side === 'sell' && cmp(extracted.ewyLong, freshApForEvidence.position.ewyQty) < 0)
                || (order.instId === OKX_KORU_INST_ID && order.side === 'sell' && cmp(extracted.koruShort, freshApForEvidence.position.koruQty) > 0)
                || (order.instId === OKX_KORU_INST_ID && order.side === 'buy' && cmp(extracted.koruShort, freshApForEvidence.position.koruQty) < 0);

              if (
                gracePassed
                && order.notFoundChecks >= 3
                && spanOk
                && !hasFillEvidence
                && !inPending
                && !hasPositionCounterEvidence
              ) {
                order.status = 'not_created';
                order.errorMessage = '满足满观察窗、连续 3 次间隔查无且无成交/持仓反证，确认为未建单';
                order.updatedAt = tCheck;
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单标记未建单 ${order.clOrdId} 写盘失败`, target.uid);
                notes.push(`订单 ${order.clOrdId} 确认为未建单（not_created）`);
              } else {
                order.status = 'uncertain';
                order.updatedAt = tCheck;
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单保留未决 ${order.clOrdId} 写盘失败`, target.uid);
                stillUnresolvedCount++;
                const remSec = Math.max(0, Math.ceil((reconcileGraceMs - elapsedSinceSend) / 1_000));
                const reasons: string[] = [];
                if (!gracePassed) reasons.push(`观察窗剩余 ${remSec}s`);
                if (order.notFoundChecks < 3) reasons.push(`间隔查无 ${order.notFoundChecks}/3 次`);
                if (hasFillEvidence || hasPositionCounterEvidence) reasons.push('存在成交或远端持仓反证');
                if (inPending) reasons.push('仍在挂单列表');
                notes.push(`订单 ${order.clOrdId} 保持未决（${reasons.join('、') || '间隔不足'}）`);
              }
            }

            // 仅清理目标 UID 已不在新鲜挂单列表中的 L234 屏障
            for (const barrier of store.getAccountSettledBarriers(target.uid)) {
              if (!pendingByClOrdId.has(barrier.clOrdId) && !pendingByOrdId.has(barrier.remoteOrdId)) {
                commitOrBlockLedger(
                  () => store.deleteAccountSettledBarrier(target.uid, barrier.clOrdId),
                  '核单清理 L234 屏障写盘失败',
                  target.uid,
                );
              }
            }

            // 同步最新公开行情以核验 3:1 平衡及推荐修复方向（B-P1-4：缺新鲜指数价 fail-closed）
            let marketRefreshFailed = false;
            try {
              await refreshMarketInternal(signal);
            } catch {
              marketRefreshFailed = true;
            }
            const t = now();
            const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);

            let recommendedRepair: OkxKoruRepairMode | null = null;
            let balanced = true;
            const ewyZero = isZero(extracted.ewyLong);
            const koruZero = isZero(extracted.koruShort);

            if (!ewyZero || !koruZero) {
              if (!ewyZero && koruZero) {
                balanced = false;
                recommendedRepair = 'hedge_fill';
              } else if (ewyZero && !koruZero) {
                balanced = false;
                recommendedRepair = 'reduce_residual';
              } else if (marketRefreshFailed || !freshness.indexFresh || !latestEwy.indexPrice || !latestKoru.indexPrice) {
                // B-P1-4：双腿非零且缺新鲜双腿指数价时 fail-closed，绝不误判平衡并解除 attention
                balanced = false;
                notes.push(`缺新鲜双腿指数价（${freshness.staleReason ?? '行情读取失败'}），无法核验 3:1 平衡，保留 attention`);
              } else {
                const koruLotSz = latestKoru.spec?.lotSz ?? OKX_KORU_VERIFIED_SPECS[OKX_KORU_INST_ID].lotSz;
                const koruMinSz = latestKoru.spec?.minSz ?? OKX_KORU_VERIFIED_SPECS[OKX_KORU_INST_ID].minSz;
                const expectedKoru = computeKoruHedgeQty(extracted.ewyLong, latestEwy.indexPrice, latestKoru.indexPrice, koruLotSz);
                const diffKoru = cmp(expectedKoru, extracted.koruShort) >= 0
                  ? sub(expectedKoru, extracted.koruShort)
                  : sub(extracted.koruShort, expectedKoru);
                const driftRatio = Number(expectedKoru) > 0 ? Number(diffKoru) / Number(expectedKoru) : 0;
                if (cmp(diffKoru, koruMinSz) >= 0 && driftRatio > 0.02) {
                  balanced = false;
                  recommendedRepair = cmp(expectedKoru, extracted.koruShort) > 0 ? 'hedge_fill' : 'reduce_residual';
                }
              }
            }

            const targetAp = getOrCreateAccountPosition(target.uid, target.accountId, target.kind);
            const block = isLedgerBlocked();
            const localMatchesRemote =
              cmp(targetAp.position.ewyQty, extracted.ewyLong) === 0
              && cmp(targetAp.position.koruQty, extracted.koruShort) === 0;

            let resolvedClean = false;
            if (
              stillUnresolvedCount === 0
              && pending.orders.length === 0
              && pending.algos.length === 0
              && !extracted.hasIsolated
              && isZero(extracted.ewyShort)
              && isZero(extracted.koruLong)
              && !block.blocked
            ) {
              if (ewyZero && koruZero && localMatchesRemote) {
                // B-P0-2：归零转 flat 必须同时满足 localMatchesRemote，本地非零绝不静默抹零
                targetAp.position.status = 'flat';
                targetAp.position.ewyQty = '0';
                targetAp.position.ewyAvgPx = null;
                targetAp.position.koruQty = '0';
                targetAp.position.koruAvgPx = null;
                targetAp.position.initialEwyNotionalUsd = 0;
                targetAp.position.bindingUid = null;
                targetAp.position.accountSource = null;
                targetAp.position.posMode = null;
                targetAp.position.attentionReason = null;
                targetAp.position.closedAt = t;
                targetAp.position.updatedAt = t;
                resolvedClean = true;
              } else if (!ewyZero && !koruZero && balanced && localMatchesRemote) {
                targetAp.position.status = 'open';
                targetAp.position.bindingUid = target.uid;
                targetAp.position.accountSource = target.kind;
                targetAp.position.posMode = acctCfg.posMode;
                targetAp.position.attentionReason = null;
                targetAp.position.updatedAt = t;
                resolvedClean = true;
              } else if (ewyZero && koruZero && !localMatchesRemote) {
                notes.push('本地台账持仓非零而远端持仓为 0，账实不符，禁止单次核单静默归零，请核实后执行 L233 人工交接（handoff flat_confirm）');
              }
            }

            const jobHex14 = randomBytes(7).toString('hex');
            const message = notes.length > 0
              ? notes.join('；')
              : resolvedClean
                ? `账户「${target.label}」核单通过：无未决订单与活动挂单，台账与远端实仓一致`
                : `账户「${target.label}」核单完成：远端 EWY 多=${extracted.ewyLong}、KORU 空=${extracted.koruShort}，活动挂单=${pending.orders.length}、条件单=${pending.algos.length}`;

            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'reconcile',
              status: 'completed',
              bindingUid: target.uid,
              scope: 'account',
              targetAccountId: target.accountId,
              targetAccountLabel: target.label,
              participatingAccountCount: 1,
              participantUids: [target.uid],
              activeTokenUid: null,
              currentAccountId: null,
              currentAccountLabel: null,
              totalTargetEwyQty: '0',
              completedEwyQty: '0',
              completedKoruQty: '0',
              plannedSlices: 0,
              completedSlices: 0,
              repostCount: 0,
              hedgeRetryCount: 0,
              stopRequested: false,
              stopReason: null,
              errorMessage: null,
              summary: message,
              orders: [],
              createdAt: t,
              updatedAt: t,
              finishedAt: t,
            };

            let savedTargetPos = targetAp.position;
            const resultBase = (): OkxKoruReconcileResult => ({
              job: maskJobForView(job),
              position: maskPositionForView(savedTargetPos),
              accountId: target.accountId,
              accountLabel: target.label,
              uidMasked: resolved.uidMasked,
              resolved: resolvedClean,
              remoteEwyLong: extracted.ewyLong,
              remoteKoruShort: extracted.koruShort,
              pendingOrderCount: pending.orders.length,
              pendingAlgoCount: pending.algos.length,
              recommendedRepair,
              message,
            });

            commitOrBlockLedger(() => {
              store.transaction(() => {
                targetAp.updatedAt = t;
                const saved = store.saveAccountPosition(targetAp);
                savedTargetPos = saved.position;
                store.upsertJob(job);
                store.saveTradeRequest({
                  requestId,
                  subject,
                  operation: 'okx-reconcile',
                  state: 'accepted',
                  rejectionCode: null,
                  referenceKind: 'job',
                  referenceId: job.id,
                  payloadHash,
                  responseJson: JSON.stringify(resultBase()),
                  acceptedAt: t,
                });
              });
            }, '核单结果终态写盘失败', target.uid);

            return resultBase();
          } finally {
            uidLock.release();
          }
        }),
      );
    },

    async previewRepair(body: unknown, signal: AbortSignal): Promise<OkxKoruRepairPreview> {
      const block = isLedgerBlocked();
      if (block.blocked) {
        throw new ContractError(409, 'ledger_blocked', `账本已锁定，请先核单确认并通过 L233 人工交接恢复：${block.reason ?? ''}`);
      }
      if (activeJob !== null) {
        throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
      }
      if (!isObject(body) || (body.mode !== 'hedge_fill' && body.mode !== 'reduce_residual')) {
        throw new ContractError(400, 'invalid_repair_mode', 'mode 须为 hedge_fill 或 reduce_residual');
      }
      const mode: OkxKoruRepairMode = body.mode;

      const config = store.getConfig();
      const target = resolveSingleTargetAccount(body.accountId, config);

      if (listUnresolvedOrdersForUid(target.uid).length > 0) {
        throw new ContractError(409, 'unresolved_orders_exist', `账户「${target.label}」仍有未终态或 uncertain 订单，请先执行原号核单（reconcile）`);
      }

      const targetAp = getOrCreateAccountPosition(target.uid, target.accountId, target.kind);
      const resolved = resolveTargetCredentialsStrictUid(target);
      const remote = await runner.preflightRemoteState(resolved, signal, {
        allowRemotePosition: true,
        expectedUid: targetAp.position.bindingUid ?? target.uid,
      });

      await refreshMarketInternal(signal);
      const t = now();
      const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
      if (!freshness.bookFresh || !latestEwy.spec || !latestKoru.spec || !latestEwy.bestBid || !latestEwy.bestAsk || !latestKoru.bestBid || !latestKoru.bestAsk) {
        throw new ContractError(409, 'quote_stale', freshness.staleReason ?? '双腿盘口不新鲜，无法预览残腿修复');
      }

      const slippageBp = body.slippageBp === undefined ? config.slippageBp : Number(body.slippageBp);
      if (!Number.isFinite(slippageBp) || slippageBp < 1 || slippageBp > 500) {
        throw new ContractError(400, 'invalid_slippage', '滑点保护须在 1–500 bp 之间');
      }

      const remoteEwy = remote.remoteEwyLong;
      const remoteKoru = remote.remoteKoruShort;
      const ewyLotSz = latestEwy.spec.lotSz;
      const ewyMinSz = latestEwy.spec.minSz;
      const ewyTickSz = latestEwy.spec.tickSz;
      const koruLotSz = latestKoru.spec.lotSz;
      const koruMinSz = latestKoru.spec.minSz;
      const koruTickSz = latestKoru.spec.tickSz;

      let instId: OkxKoruInstId;
      let side: 'buy' | 'sell';
      let reduceOnly: boolean;
      let qty: string;
      let limitPx: string;
      let residualDescription: string;
      const warnings: string[] = [];

      if (mode === 'hedge_fill') {
        if (!freshness.indexFresh || !latestEwy.indexPrice || !latestKoru.indexPrice) {
          throw new ContractError(409, 'index_stale', '限价补齐（hedge_fill）必须具备双腿新鲜指数价，拒绝降级 mid/markPrice');
        }
        const expectedKoru = computeKoruHedgeQty(remoteEwy, latestEwy.indexPrice, latestKoru.indexPrice, koruLotSz);
        const expectedEwy = divFloorToStep(mul('3', mul(remoteKoru, latestKoru.indexPrice)), latestEwy.indexPrice, ewyLotSz);

        if (cmp(expectedKoru, remoteKoru) > 0 && cmp(sub(expectedKoru, remoteKoru), koruMinSz) >= 0) {
          instId = OKX_KORU_INST_ID;
          side = 'sell';
          reduceOnly = false;
          qty = floorToStep(sub(expectedKoru, remoteKoru), koruLotSz);
          limitPx = computeIocLimitPx('sell', latestKoru.bestBid, slippageBp, koruTickSz);
          residualDescription = `账户「${target.label}」EWY 多头 ${remoteEwy} 对应目标 KORU 空头 ${expectedKoru}，当前缺口 ${qty} 张，补空对冲`;
        } else if (cmp(expectedEwy, remoteEwy) > 0 && cmp(sub(expectedEwy, remoteEwy), ewyMinSz) >= 0) {
          instId = OKX_EWY_INST_ID;
          side = 'buy';
          reduceOnly = false;
          qty = floorToStep(sub(expectedEwy, remoteEwy), ewyLotSz);
          limitPx = computeIocLimitPx('buy', latestEwy.bestAsk, slippageBp, ewyTickSz);
          residualDescription = `账户「${target.label}」KORU 空头 ${remoteKoru} 对应目标 EWY 多头 ${expectedEwy}，当前缺口 ${qty} 股，补多对冲`;
        } else {
          throw new ContractError(409, 'no_residual_to_repair', `账户「${target.label}」双腿实仓敞口已平衡，无需限价补齐`);
        }

        const sym = instId === OKX_EWY_INST_ID ? OKX_EWY_SYMBOL : OKX_KORU_SYMBOL;
        const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [sym], 'repair') ?? [];
        if (conflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `账户「${target.label}」L205 跨模块冲突阻断补齐：${conflicts.join('、')}`);
        }
      } else {
        // reduce_residual：只减多余残腿（L084 放行，即使账户已停用亦放行）
        if (isZero(remoteKoru) && !isZero(remoteEwy)) {
          instId = OKX_EWY_INST_ID;
          side = 'sell';
          reduceOnly = true;
          qty = floorToStep(remoteEwy, ewyLotSz);
          limitPx = computeIocLimitPx('sell', latestEwy.bestBid, slippageBp, ewyTickSz);
          residualDescription = `账户「${target.label}」远端仅有单边 EWY 多头残腿 ${remoteEwy} 股，只减卖出平清`;
        } else if (isZero(remoteEwy) && !isZero(remoteKoru)) {
          instId = OKX_KORU_INST_ID;
          side = 'buy';
          reduceOnly = true;
          qty = floorToStep(remoteKoru, koruLotSz);
          limitPx = computeIocLimitPx('buy', latestKoru.bestAsk, slippageBp, koruTickSz);
          residualDescription = `账户「${target.label}」远端仅有单边 KORU 空头残腿 ${remoteKoru} 张，只减买入平清`;
        } else if (!isZero(remoteEwy) && !isZero(remoteKoru)) {
          if (!freshness.indexFresh || !latestEwy.indexPrice || !latestKoru.indexPrice) {
            throw new ContractError(409, 'index_stale', '双腿均有持仓时需新鲜指数价核算多余残腿');
          }
          const expectedEwy = divFloorToStep(mul('3', mul(remoteKoru, latestKoru.indexPrice)), latestEwy.indexPrice, ewyLotSz);
          const expectedKoru = computeKoruHedgeQty(remoteEwy, latestEwy.indexPrice, latestKoru.indexPrice, koruLotSz);
          if (cmp(remoteEwy, expectedEwy) > 0 && cmp(sub(remoteEwy, expectedEwy), ewyMinSz) >= 0) {
            instId = OKX_EWY_INST_ID;
            side = 'sell';
            reduceOnly = true;
            qty = floorToStep(sub(remoteEwy, expectedEwy), ewyLotSz);
            limitPx = computeIocLimitPx('sell', latestEwy.bestBid, slippageBp, ewyTickSz);
            residualDescription = `账户「${target.label}」EWY 多头超出 3:1 目标 ${qty} 股，只减卖出回归平衡`;
          } else if (cmp(remoteKoru, expectedKoru) > 0 && cmp(sub(remoteKoru, expectedKoru), koruMinSz) >= 0) {
            instId = OKX_KORU_INST_ID;
            side = 'buy';
            reduceOnly = true;
            qty = floorToStep(sub(remoteKoru, expectedKoru), koruLotSz);
            limitPx = computeIocLimitPx('buy', latestKoru.bestAsk, slippageBp, koruTickSz);
            residualDescription = `账户「${target.label}」KORU 空头超出 3:1 目标 ${qty} 张，只减买入回归平衡`;
          } else {
            throw new ContractError(409, 'no_residual_to_repair', `账户「${target.label}」未发现需只减清理的多余残腿`);
          }
        } else {
          throw new ContractError(409, 'no_residual_to_repair', `账户「${target.label}」远端双腿持仓均为 0，无需残腿修复`);
        }
      }

      const preview: OkxKoruRepairPreview = {
        previewId: `okp-rep-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        positionRevision: targetAp.position.revision,
        mode,
        instId,
        side,
        reduceOnly,
        qty,
        limitPx,
        ewyIndexPx: latestEwy.indexPrice,
        koruIndexPx: latestKoru.indexPrice,
        remoteEwyLong: remoteEwy,
        remoteKoruShort: remoteKoru,
        residualDescription,
        slippageBp,
        accountId: target.accountId,
        accountLabel: target.label,
        uidMasked: resolved.uidMasked,
        warnings,
      };

      putPreview({
        kind: 'repair',
        preview,
        accountId: target.accountId,
        accountLabel: target.label,
        uid: resolved.uid,
        accountSource: target.kind,
        targetPositionRevision: targetAp.position.revision,
        specLotSz: instId === OKX_EWY_INST_ID ? ewyLotSz : koruLotSz,
        specMinSz: instId === OKX_EWY_INST_ID ? ewyMinSz : koruMinSz,
        specTickSz: instId === OKX_EWY_INST_ID ? ewyTickSz : koruTickSz,
      });

      return preview;
    },

    async executeRepair(
      body: unknown,
      requestId: string,
      subject: string,
      signal: AbortSignal,
    ): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> {
      return runIdempotent(requestId, subject, 'okx-repair', body, async payloadHash => {
        if (engineStopping) {
          throw new ContractError(409, 'engine_stopping', '引擎正在停机，拒绝发起残腿修复');
        }
        const block = isLedgerBlocked();
        if (block.blocked) {
          throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止修复下单：${block.reason ?? ''}`);
        }
        if (activeJob !== null) {
          throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
        }
        if (!isObject(body)) throw new ContractError(400, 'invalid_body', '残腿修复请求体须为对象');
        const config = store.getConfig();
        const ledger = store.getLedgerState();
        const cached = consumePreview(body.previewId, 'repair', config, ledger.position);
        const pv = cached.preview;

        const resolved = resolveTargetCredentialsStrictUid({
          accountId: cached.accountId,
          label: cached.accountLabel,
          kind: cached.accountSource,
          uid: cached.uid,
        });

        const uidLock = await accounts.acquireUidLock(resolved.uid);
        const run = async (): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> => {
          let jobActivated = false;
          try {
            if (engineStopping) {
              throw new ContractError(409, 'engine_stopping', '引擎正在停机，中止残腿修复');
            }
            if (activeJob !== null) {
              throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
            }
            if (isLedgerBlocked().blocked) {
              throw new ContractError(409, 'ledger_blocked', `账本已锁定禁止修复下单：${isLedgerBlocked().reason ?? ''}`);
            }

            const repairSym = pv.instId === OKX_EWY_INST_ID ? OKX_EWY_SYMBOL : OKX_KORU_SYMBOL;
            const repairAction = pv.mode === 'hedge_fill' ? 'repair' : 'close';
            const repairConflicts = options.checkOkxL205Conflict?.(resolved.uid, [repairSym], repairAction) ?? [];
            if (repairConflicts.length > 0) {
              throw new ContractError(409, 'l205_conflict', `账户「${cached.accountLabel}」L205 跨模块冲突阻断残腿修复：${repairConflicts.join('、')}`);
            }

            const targetAp = getOrCreateAccountPosition(cached.uid, cached.accountId, cached.accountSource);
            const remote = await runner.preflightRemoteState(resolved, signal, {
              allowRemotePosition: true,
              expectedUid: targetAp.position.bindingUid ?? cached.uid,
            });
            const posMode = remote.posMode;

            const jobHex14 = randomBytes(7).toString('hex');
            const startTs = now();
            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: pv.mode === 'hedge_fill' ? 'repair_hedge' : 'repair_reduce',
              status: 'running',
              bindingUid: resolved.uid,
              scope: 'account',
              targetAccountId: cached.accountId,
              targetAccountLabel: cached.accountLabel,
              participatingAccountCount: 1,
              participantUids: [resolved.uid],
              activeTokenUid: resolved.uid,
              currentAccountId: cached.accountId,
              currentAccountLabel: cached.accountLabel,
              totalTargetEwyQty: pv.instId === OKX_EWY_INST_ID ? pv.qty : '0',
              completedEwyQty: '0',
              completedKoruQty: '0',
              plannedSlices: 1,
              completedSlices: 0,
              repostCount: 0,
              hedgeRetryCount: 0,
              stopRequested: false,
              stopReason: null,
              errorMessage: null,
              summary: `残腿修复（${cached.accountLabel} · ${pv.mode}）：${pv.instId} ${pv.side} ${pv.qty}`,
              orders: [],
              createdAt: startTs,
              updatedAt: startTs,
              finishedAt: null,
            };

            store.transaction(() => {
              store.upsertJob(job);
              store.saveTradeRequest({
                requestId,
                subject,
                operation: 'okx-repair',
                state: 'accepted',
                rejectionCode: null,
                referenceKind: 'job',
                referenceId: job.id,
                payloadHash,
                responseJson: JSON.stringify({ job: maskJobForView(job), position: maskPositionForView(targetAp.position) }),
                acceptedAt: startTs,
              });
            });

            activeJob = job;
            jobActivated = true;
            tokenRuntime.holderAccountId = cached.accountId;
            tokenRuntime.holderLabel = cached.accountLabel;
            tokenRuntime.holderUidMasked = resolved.uidMasked;
            tokenRuntime.rotationOrder = [cached.accountId];
            tokenRuntime.totalPlannedSteps = 1;
            tokenRuntime.currentStepIndex = 0;

            let remQty = pv.qty;
            const role: 'rh' | 'rr' = pv.mode === 'hedge_fill' ? 'rh' : 'rr';

            const failRepair = (reason: string, suffix: string): { job: OkxKoruJob; position: OkxKoruPosition } => {
              markJobAndAccountAttention({
                job,
                uid: cached.uid,
                accountId: cached.accountId,
                accountLabel: cached.accountLabel,
                accountSource: cached.accountSource,
                reason,
                alertKeySuffix: suffix,
              });
              const updatedTargetPos = getOrCreateAccountPosition(cached.uid, cached.accountId, cached.accountSource).position;
              const maskedJob = maskJobForView(job);
              const maskedPos = maskPositionForView(updatedTargetPos);
              try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
              return { job: maskedJob, position: maskedPos };
            };

            for (let attempt = 0; attempt < MAX_HEDGE_RETRIES; attempt++) {
              if (cmp(remQty, cached.specMinSz) < 0) break;
              if (attempt > 0) {
                job.hedgeRetryCount++;
                commitOrBlockLedger(() => store.upsertJob(job), '残腿修复重试计数写盘失败', cached.uid);
              }
              try {
                await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
              } catch (err) {
                return failRepair(`账户「${cached.accountLabel}」残腿修复 ${pv.instId} 盘口刷新失败：${sanitizeErrorText(err)}`, 'repair-book');
              }
              const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
              const leg = pv.instId === OKX_EWY_INST_ID ? latestEwy : latestKoru;
              const refPx = pv.side === 'buy' ? leg.bestAsk : leg.bestBid;
              if (!f.bookFresh || !refPx) {
                return failRepair(`账户「${cached.accountLabel}」残腿修复 ${pv.instId} 盘口不新鲜或缺失：${f.staleReason ?? ''}`, 'repair-book');
              }
              const iocPx = computeIocLimitPx(pv.side, refPx, pv.slippageBp, cached.specTickSz);
              const res = await runner.runSingleIocOrder({
                resolved,
                accountId: cached.accountId,
                accountLabel: cached.accountLabel,
                job,
                jobHex14,
                batchIndex: 0,
                role,
                attempt,
                instId: pv.instId,
                side: pv.side,
                posMode,
                reduceOnly: pv.reduceOnly,
                px: iocPx,
                sz: remQty,
              });
              if (res.outcome === 'attention') {
                if (memoryLedgerBlocked) {
                  throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? res.reason);
                }
                return failRepair(res.reason, 'repair');
              }
              if (res.outcome === 'rejected' || res.outcome === 'not_sent') {
                return failRepair(`账户「${cached.accountLabel}」残腿修复单被拒/未发出：${res.message}`, 'repair-rejected');
              }
              if (!isZero(res.filledSz)) {
                remQty = cmp(remQty, res.filledSz) > 0 ? sub(remQty, res.filledSz) : '0';
              }
            }

            if (cmp(remQty, cached.specMinSz) >= 0) {
              return failRepair(`账户「${cached.accountLabel}」残腿修复重试 ${MAX_HEDGE_RETRIES} 次后仍有 ${remQty} 未成交`, 'repair-exhausted');
            }

            // B-P2-1：修复后重读远端实仓加 try/catch 并校验无逐仓/反向仓
            let afterPosList: OkxRemotePosition[];
            try {
              afterPosList = await withPhaseSignal(settleTimeoutMs, sig =>
                client.readPositions(resolved.credentials, posMode, sig),
              );
            } catch (err) {
              return failRepair(`账户「${cached.accountLabel}」残腿修复成交后重读远端持仓失败：${sanitizeErrorText(err)}`, 'repair-read-pos');
            }
            const after = extractRemoteLegQuantities(afterPosList);
            if (after.hasIsolated || !isZero(after.ewyShort) || !isZero(after.koruLong)) {
              const issue = after.hasIsolated ? '存在逐仓（isolated）持仓' : '存在反向持仓（EWY 空或 KORU 多）';
              return failRepair(`账户「${cached.accountLabel}」残腿修复成交后远端仓位异常（${issue}），转人工核对`, 'repair-pos-invalid');
            }

            const curAp = getOrCreateAccountPosition(cached.uid, cached.accountId, cached.accountSource);
            const endTs = now();
            curAp.position.ewyQty = after.ewyLong;
            curAp.position.koruQty = after.koruShort;
            if (after.ewyLongPos?.avgPx) curAp.position.ewyAvgPx = after.ewyLongPos.avgPx;
            if (after.koruShortPos?.avgPx) curAp.position.koruAvgPx = after.koruShortPos.avgPx;

            if (isZero(after.ewyLong) && isZero(after.koruShort)) {
              curAp.position.status = 'flat';
              curAp.position.ewyAvgPx = null;
              curAp.position.koruAvgPx = null;
              curAp.position.initialEwyNotionalUsd = 0;
              curAp.position.bindingUid = null;
              curAp.position.accountSource = null;
              curAp.position.posMode = null;
              curAp.position.attentionReason = null;
              curAp.position.closedAt = endTs;
            } else {
              curAp.position.status = 'open';
              curAp.position.bindingUid = resolved.uid;
              curAp.position.accountSource = cached.accountSource;
              curAp.position.posMode = posMode;
              curAp.position.attentionReason = null;
              curAp.position.openedAt = curAp.position.openedAt ?? endTs;
              if (curAp.position.initialEwyNotionalUsd <= 0 && latestEwy.indexPrice) {
                curAp.position.initialEwyNotionalUsd = round2(Number(after.ewyLong) * Number(latestEwy.indexPrice));
              }
            }
            curAp.position.updatedAt = endTs;
            curAp.updatedAt = endTs;

            job.completedSlices = 1;
            job.status = 'completed';
            job.activeTokenUid = null;
            job.currentAccountId = null;
            job.currentAccountLabel = null;
            job.finishedAt = endTs;
            job.updatedAt = endTs;
            job.summary = `账户「${cached.accountLabel}」残腿修复完成：远端 EWY 多=${after.ewyLong}，KORU 空=${after.koruShort}，状态恢复为 ${curAp.position.status}`;

            let savedPos = curAp.position;
            const maskedJob = maskJobForView(job);
            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.upsertJob(job);
                savedPos = store.saveAccountPosition(curAp).position;
                store.updateTradeRequestResponse(
                  requestId,
                  JSON.stringify({ job: maskedJob, position: maskPositionForView(savedPos) }),
                );
              });
            }, '残腿修复完成终态写盘失败', cached.uid);

            emitAlert(
              `okx-koru-repair:${job.id}`,
              'exdiv-arb-progress',
              `okx-koru:repair:${job.id}`,
              `【除息 OKX 原生残腿修复】${job.summary}`,
            );

            return { job: maskedJob, position: maskPositionForView(savedPos) };
          } finally {
            if (jobActivated) {
              activeJob = null;
              resetTokenRuntime();
            }
            uidLock.release();
          }
        };

        return await trackTask(run());
      });
    },

    async handoff(
      body: unknown,
      requestId: string,
      subject: string,
      signal: AbortSignal,
    ): Promise<OkxKoruHandoffResult> {
      return await trackTask(
        runIdempotent(requestId, subject, 'okx-handoff', body, async payloadHash => {
          if (activeJob !== null) {
            throw new ContractError(409, 'job_in_progress', '存在正在运行的任务，无法执行人工交接');
          }
          if (!isObject(body) || (body.mode !== 'flat_confirm' && body.mode !== 'sync_remote')) {
            throw new ContractError(400, 'invalid_handoff_mode', 'mode 须为 flat_confirm 或 sync_remote');
          }
          if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
            throw new ContractError(400, 'invalid_body', 'note 须为字符串');
          }
          const mode: 'flat_confirm' | 'sync_remote' = body.mode;
          const cleanNote = typeof body.note === 'string'
            ? body.note.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
            : '';
          const noteSuffix = cleanNote ? `；备注：${cleanNote}` : '';

          const config = store.getConfig();
          const target = resolveSingleTargetAccount(body.accountId, config);
          const resolved = resolveTargetCredentialsStrictUid(target);
          const uidLock = await accounts.acquireUidLock(target.uid);

          try {
            const acctCfg = await client.readAccountConfig(resolved.credentials, signal);
            if (acctCfg.uid !== resolved.uid || acctCfg.uid !== target.uid) {
              throw new ContractError(409, 'uid_mismatch', `账户「${target.label}」OKX 返回 UID 与目标归属 UID 不一致`);
            }
            posModeByUid.set(acctCfg.uid, acctCfg.posMode);
            if (acctCfg.mainUid) mainUidByUid.set(acctCfg.uid, acctCfg.mainUid);

            // L233：第 1 次独立远端核查（0 活动挂单 + 0 条件单）
            const pending1 = await client.readPendingOrders(resolved.credentials, signal);
            if (pending1.orders.length > 0 || pending1.algos.length > 0) {
              throw new ContractError(
                409,
                'handoff_open_orders',
                `账户「${target.label}」L233 第 1 次独立核查发现远端仍有活动挂单（${pending1.orders.length}）或条件单（${pending1.algos.length}），拒绝人工交接`,
              );
            }
            const pos1 = extractRemoteLegQuantities(await client.readPositions(resolved.credentials, acctCfg.posMode, signal));
            if (pos1.hasIsolated) {
              throw new ContractError(409, 'isolated_position_exists', '第 1 次核查发现逐仓持仓，拒绝交接');
            }
            if (!isZero(pos1.ewyShort) || !isZero(pos1.koruLong)) {
              throw new ContractError(409, 'remote_position_mismatch', '第 1 次核查发现反向持仓（EWY 空或 KORU 多），拒绝交接');
            }
            if (mode === 'flat_confirm' && (!isZero(pos1.ewyLong) || !isZero(pos1.koruShort))) {
              throw new ContractError(
                409,
                'handoff_position_not_flat',
                `账户「${target.label}」L233 第 1 次独立核查发现远端仍有持仓（EWY 多=${pos1.ewyLong}，KORU 空=${pos1.koruShort}），禁止全平交接`,
              );
            }

            await sleep(handoffReadGapMs, signal);
            if (signal.aborted) {
              throw new ContractError(499, 'aborted', '人工交接等待期间请求已取消');
            }

            // L233：第 2 次独立远端核查
            const pending2 = await client.readPendingOrders(resolved.credentials, signal);
            if (pending2.orders.length > 0 || pending2.algos.length > 0) {
              throw new ContractError(
                409,
                'handoff_open_orders',
                `账户「${target.label}」L233 第 2 次独立核查发现远端仍有活动挂单（${pending2.orders.length}）或条件单（${pending2.algos.length}），拒绝人工交接`,
              );
            }
            const pos2 = extractRemoteLegQuantities(await client.readPositions(resolved.credentials, acctCfg.posMode, signal));
            if (pos2.hasIsolated) {
              throw new ContractError(409, 'isolated_position_exists', '第 2 次核查发现逐仓持仓，拒绝交接');
            }
            if (!isZero(pos2.ewyShort) || !isZero(pos2.koruLong)) {
              throw new ContractError(409, 'remote_position_mismatch', '第 2 次核查发现反向持仓，拒绝交接');
            }
            if (cmp(pos1.ewyLong, pos2.ewyLong) !== 0 || cmp(pos1.koruShort, pos2.koruShort) !== 0) {
              throw new ContractError(
                409,
                'handoff_position_changed',
                'L233 两次独立核查期间远端持仓发生变化，拒绝交接，请稍后重试',
              );
            }
            if (mode === 'flat_confirm' && (!isZero(pos2.ewyLong) || !isZero(pos2.koruShort))) {
              throw new ContractError(
                409,
                'handoff_position_not_flat',
                `账户「${target.label}」L233 第 2 次独立核查发现远端仍有持仓（EWY 多=${pos2.ewyLong}，KORU 空=${pos2.koruShort}），禁止全平交接`,
              );
            }

            const t = now();
            const jobHex14 = randomBytes(7).toString('hex');
            const baseMessage = mode === 'flat_confirm'
              ? `账户「${target.label}」L233 两次独立核查均确认 0 挂单 0 条件单且双腿归零，已完成全平人工交接`
              : `账户「${target.label}」L233 两次独立核查均确认 0 挂单 0 条件单，已将本地台账同步为远端实仓（EWY 多=${pos2.ewyLong}，KORU 空=${pos2.koruShort}）`;
            const message = `${baseMessage}${noteSuffix}`;

            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'handoff',
              status: 'completed',
              bindingUid: target.uid,
              scope: 'account',
              targetAccountId: target.accountId,
              targetAccountLabel: target.label,
              participatingAccountCount: 1,
              participantUids: [target.uid],
              activeTokenUid: null,
              currentAccountId: null,
              currentAccountLabel: null,
              totalTargetEwyQty: '0',
              completedEwyQty: '0',
              completedKoruQty: '0',
              plannedSlices: 0,
              completedSlices: 0,
              repostCount: 0,
              hedgeRetryCount: 0,
              stopRequested: false,
              stopReason: null,
              errorMessage: null,
              summary: message,
              orders: [],
              createdAt: t,
              updatedAt: t,
              finishedAt: t,
            };

            const targetAp = getOrCreateAccountPosition(target.uid, target.accountId, target.kind);
            targetAp.settledOrderBarriers = {};

            if (mode === 'flat_confirm' || (isZero(pos2.ewyLong) && isZero(pos2.koruShort))) {
              targetAp.position.status = 'flat';
              targetAp.position.ewyQty = '0';
              targetAp.position.ewyAvgPx = null;
              targetAp.position.koruQty = '0';
              targetAp.position.koruAvgPx = null;
              targetAp.position.initialEwyNotionalUsd = 0;
              targetAp.position.bindingUid = null;
              targetAp.position.accountSource = null;
              targetAp.position.posMode = null;
              targetAp.position.attentionReason = null;
              targetAp.position.closedAt = t;
            } else {
              targetAp.position.status = 'open';
              targetAp.position.ewyQty = pos2.ewyLong;
              targetAp.position.ewyAvgPx = pos2.ewyLongPos?.avgPx ?? targetAp.position.ewyAvgPx;
              targetAp.position.koruQty = pos2.koruShort;
              targetAp.position.koruAvgPx = pos2.koruShortPos?.avgPx ?? targetAp.position.koruAvgPx;
              targetAp.position.bindingUid = target.uid;
              targetAp.position.accountSource = target.kind;
              targetAp.position.posMode = acctCfg.posMode;
              targetAp.position.attentionReason = null;
              targetAp.position.openedAt = targetAp.position.openedAt ?? t;
              targetAp.position.closedAt = null;
              if (targetAp.position.initialEwyNotionalUsd <= 0) {
                const refPx = latestEwy.indexPrice ?? pos2.ewyLongPos?.avgPx ?? pos2.ewyLongPos?.markPx;
                if (refPx) {
                  targetAp.position.initialEwyNotionalUsd = round2(Number(pos2.ewyLong) * Number(refPx));
                }
              }
            }
            targetAp.position.updatedAt = t;
            targetAp.updatedAt = t;

            // 仅结清目标 UID 归属的未决订单，严禁跨号清除其他账户未决订单；仅当全池受阻 UID/未决/attention/屏障全部归零才解封 ledgerBlocked
            const unresolvedOrders = listUnresolvedOrdersForUid(target.uid);
            let savedPos = targetAp.position;
            let canClearLedgerBlocked = false;
            let nextRemainingBlockedUids: string[] = [];

            const buildResult = (): OkxKoruHandoffResult => ({
              job: maskJobForView(job),
              position: maskPositionForView(savedPos),
              accountId: target.accountId,
              accountLabel: target.label,
              uidMasked: resolved.uidMasked,
              mode,
              message,
            });

            store.transaction(() => {
              for (const o of unresolvedOrders) {
                o.status = o.status === 'prepared' ? 'not_sent' : 'canceled';
                o.errorMessage = `L233 人工双读交接结清（${mode}）`;
                o.updatedAt = t;
                store.recordOrderProgress(o);
              }
              savedPos = store.saveAccountPosition(targetAp).position;

              const otherUnresolvedExist = store.listUnresolvedOrders().length > 0;
              const allApsAfter = store.listAccountPositions();
              const otherAttentionExist = allApsAfter.some(
                ap => ap.uid !== target.uid && ap.position.status === 'attention',
              );
              const otherBarriersExist = store.listAllSettledBarriers().length > 0;

              const ledger = store.getLedgerState();
              const remainingBlocked = new Set<string>([
                ...(ledger.ledgerBlockedUids ?? []),
                ...memoryLedgerBlockedUids,
              ]);
              if (remainingBlocked.has('*')) {
                remainingBlocked.delete('*');
                for (const u of store.listUnresolvedOrderUids()) {
                  if (u) remainingBlocked.add(u);
                }
                for (const ap of allApsAfter) {
                  if (
                    ap.position.status !== 'flat'
                    || !isZero(ap.position.ewyQty)
                    || !isZero(ap.position.koruQty)
                    || Object.keys(ap.settledOrderBarriers).length > 0
                  ) {
                    remainingBlocked.add(ap.uid);
                  }
                }
              }
              remainingBlocked.delete(target.uid);

              canClearLedgerBlocked =
                !otherUnresolvedExist
                && !otherAttentionExist
                && !otherBarriersExist
                && remainingBlocked.size === 0;
              nextRemainingBlockedUids = [...remainingBlocked];

              if (ledger.ledgerBlocked || memoryLedgerBlocked) {
                if (canClearLedgerBlocked) {
                  ledger.ledgerBlocked = false;
                  ledger.ledgerBlockReason = null;
                  ledger.ledgerBlockedUids = [];
                  ledger.updatedAt = t;
                  store.saveLedgerState(ledger);
                } else {
                  ledger.ledgerBlocked = true;
                  ledger.ledgerBlockReason = ledger.ledgerBlockReason ?? memoryLedgerBlockReason;
                  ledger.ledgerBlockedUids = nextRemainingBlockedUids;
                  ledger.updatedAt = t;
                  store.saveLedgerState(ledger);
                }
              }

              store.upsertJob(job);
              store.saveTradeRequest({
                requestId,
                subject,
                operation: 'okx-handoff',
                state: 'accepted',
                rejectionCode: null,
                referenceKind: 'job',
                referenceId: job.id,
                payloadHash,
                responseJson: JSON.stringify(buildResult()),
                acceptedAt: t,
              });
            });

            if (canClearLedgerBlocked) {
              memoryLedgerBlocked = false;
              memoryLedgerBlockReason = null;
              memoryLedgerBlockedUids.clear();
            } else if (memoryLedgerBlocked) {
              memoryLedgerBlockedUids.clear();
              for (const u of nextRemainingBlockedUids) {
                memoryLedgerBlockedUids.add(u);
              }
            }

            emitAlert(
              `okx-koru-handoff:${job.id}`,
              'exdiv-arb-progress',
              `okx-koru:handoff:${job.id}`,
              `【除息 OKX 原生人工交接】${message}`,
            );

            return buildResult();
          } finally {
            uidLock.release();
          }
        }),
      );
    },

    tradeRequest(requestId: string, subject: string): OkxKoruTradeRequestRecord | null {
      return store.getTradeRequest(requestId, subject);
    },

    l205Claims(): OkxKoruL205ClaimSnapshot {
      const config = store.getConfig();
      const ledger = store.getLedgerState();
      const block = isLedgerBlocked();
      const { entries: effectivePool } = listEffectivePoolAccounts(config);
      const allPositions = listEffectiveAccountPositions();
      const unresolvedOrders = store.listUnresolvedOrders();

      const unresolvedUids = new Set<string>(store.listUnresolvedOrderUids());
      for (const order of unresolvedOrders) {
        if (order.bindingUid) {
          unresolvedUids.add(order.bindingUid);
        } else {
          const job = store.getJob(order.jobId);
          if (job?.bindingUid) unresolvedUids.add(job.bindingUid);
        }
      }

      const activeJobUids = new Set<string>();
      if (activeJob) {
        if (activeJob.bindingUid) activeJobUids.add(activeJob.bindingUid);
        for (const u of activeJob.participantUids ?? []) {
          if (u) activeJobUids.add(u);
        }
        if (activeJob.activeTokenUid) activeJobUids.add(activeJob.activeTokenUid);
      }

      const poolByUid = new Map<string, OkxKoruPoolAccountRecord>();
      for (const rec of store.listPoolAccounts()) {
        poolByUid.set(rec.uid, rec);
      }
      for (const { record } of effectivePool) {
        if (!poolByUid.has(record.uid)) poolByUid.set(record.uid, record);
      }
      const posByUid = new Map<string, OkxKoruAccountPositionRecord>();
      for (const ap of allPositions) {
        posByUid.set(ap.uid, ap);
      }

      // 汇总：pool_accounts ∪ 非 flat account_positions ∪ unresolvedOrders UID ∪ activeJob.participantUids ∪ ledger.bindingUid
      const allUids = new Set<string>();
      for (const uid of poolByUid.keys()) allUids.add(uid);
      for (const ap of allPositions) {
        if (ap.position.status !== 'flat' || !isZero(ap.position.ewyQty) || !isZero(ap.position.koruQty)) {
          allUids.add(ap.uid);
        }
      }
      for (const uid of unresolvedUids) allUids.add(uid);
      for (const uid of activeJobUids) allUids.add(uid);
      if (ledger.position.bindingUid) allUids.add(ledger.position.bindingUid);

      // 仅内部 l205Claims 保留完整真实 UID 供跨模块匹配
      const accountClaims: OkxKoruL205AccountClaim[] = [];
      for (const uid of allUids) {
        if (!uid) continue;
        const poolRec = poolByUid.get(uid);
        const ap = posByUid.get(uid);
        const accountSource: OkxKoruAccountSource = poolRec?.kind
          ?? ap?.accountSource
          ?? (ledger.position.bindingUid === uid ? (ledger.position.accountSource ?? config.accountSource) : 'dedicated');
        const accountId = poolRec?.accountId
          ?? ap?.accountId
          ?? (accountSource === 'native' ? SLOT_NATIVE_ID : accountSource === 'oil' ? SLOT_OIL_ID : DEFAULT_DEDICATED_ID);
        const attention = Boolean(block.blocked || ap?.position.status === 'attention');
        const hasActiveForUid = Boolean(
          block.blocked
          || (ap && (ap.position.status !== 'flat' || !isZero(ap.position.ewyQty) || !isZero(ap.position.koruQty)))
          || unresolvedUids.has(uid)
          || activeJobUids.has(uid),
        );
        accountClaims.push({
          accountId,
          uid,
          accountSource,
          busySymbols: hasActiveForUid ? [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL] : [],
          hasActivePositionOrJob: hasActiveForUid,
          attention,
        });
      }

      const hasAnyActive = accountClaims.some(c => c.hasActivePositionOrJob) || hasActivePositionOrJob();
      const soleUid = accountClaims.length === 1 ? accountClaims[0]!.uid : null;
      const soleSource = accountClaims.length === 1 ? accountClaims[0]!.accountSource : null;
      const uid = ledger.position.bindingUid ?? activeJob?.bindingUid ?? soleUid ?? accounts.peekUid(config.accountSource);
      const accountSource = ledger.position.accountSource ?? soleSource ?? config.accountSource;

      return {
        degradedReason: null,
        uid,
        accountSource,
        busySymbols: hasAnyActive ? [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL] : [],
        hasActivePositionOrJob: hasAnyActive,
        usesNativeOkxAccount: accountClaims.some(c => c.accountSource === 'native')
          || config.accountSource === 'native'
          || ledger.position.accountSource === 'native',
        usesOilOkxAccount: accountClaims.some(c => c.accountSource === 'oil')
          || config.accountSource === 'oil'
          || ledger.position.accountSource === 'oil',
        accountClaims,
      };
    },

    beginStop(): void {
      engineStopping = true;
      stopRequested = true;
      if (activeJob && activeJob.status === 'running') {
        activeJob.stopRequested = true;
        activeJob.status = 'stopping';
        activeJob.stopReason = activeJob.stopReason ?? '服务停机排空，当前对冲收敛后停批';
      }
      activeStopController?.abort();
    },

    async settled(): Promise<void> {
      if (runningTasks.size === 0) return;
      await Promise.allSettled([...runningTasks]);
    },

    close(): void {
      engineStopping = true;
      stopRequested = true;
      activeStopController?.abort();
      if (ownsStore) {
        store.close();
      }
    },
  };
}
