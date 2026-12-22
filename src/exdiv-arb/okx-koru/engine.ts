// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利主引擎（R3）。
// 实现 4 套状态机：分批开仓、只减平仓、美股收盘 EWY 单腿调仓、残腿修复与 L233 双读人工交接。
// 严格遵循 L039 / L084 / L093 / L100 / L205 / L206 / L207 / L208 / L212 / L233 / L234。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { anySignal } from '../../any-signal.mjs';
import { ContractError, isObject } from '../../contracts.ts';
import { add, cmp, decimal, fromUnits, isZero, min as decMin, mul, sub, units } from '../../decimal.ts';
import { maskOkx } from '../../live/okx-account.ts';
import { validTradeRequestId, type TradeRequestRejectionCode } from '../../trade-request.ts';
import { computeNyCutoffUtcMs } from '../calendar.ts';
import { sanitizeErrorText } from '../types.ts';
import { createOkxKoruAccounts, type OkxKoruAccounts, type ResolvedOkxAccount } from './okx-accounts.ts';
import {
  createOkxKoruClient,
  type OkxKoruClient,
  type OkxRemoteOrderDetail,
  type OkxRemotePosition,
} from './okx-client.ts';
import { createOkxKoruMarket, type OkxKoruMarket } from './okx-market.ts';
import {
  computeIocLimitPx,
  computeKoruHedgeQty,
  computeOkxKoruMetrics,
  divFloorToStep,
  evaluateMarketFreshness,
  floorToStep,
  numberToDecimal,
} from './pricing.ts';
import {
  openOkxKoruStore,
  type OkxKoruLedgerState,
  type OkxKoruStore,
} from './store.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_SYMBOL,
  OKX_KORU_EX_DATE,
  OKX_KORU_INST_ID,
  OKX_KORU_SYMBOL,
  OKX_KORU_VERIFIED_SPECS,
  formatOkxKoruClOrdId,
  isOkxKoruClOrdId,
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
  type OkxKoruL205ClaimSnapshot,
  type OkxKoruLegQuote,
  type OkxKoruOpenPreview,
  type OkxKoruOrderRecord,
  type OkxKoruOrderRole,
  type OkxKoruPosition,
  type OkxKoruRebalanceOutcome,
  type OkxKoruRebalancePreview,
  type OkxKoruReconcileResult,
  type OkxKoruRepairMode,
  type OkxKoruRepairPreview,
  type OkxKoruSettledBarrier,
  type OkxKoruStateView,
  type OkxKoruTradeRequestRecord,
  type OkxOrderFillEvidence,
  type OkxPosMode,
} from './types.ts';

const SCALE = 10n ** 18n;
const PREVIEW_TTL_MS = 30_000;
const MAX_PREVIEWS = 64;
const L234_MAX_PENDING_CHECKS = 5;
const L234_BARRIER_WINDOW_MS = 10_000;
const MAX_PLANNED_SLICES = 200;
const MAX_HEDGE_RETRIES = 3;
const MAX_INDEX_REFRESH_RETRIES = 3;
const DEFAULT_RECONCILE_GRACE_MS = 160_000;
const DEFAULT_RECONCILE_MIN_GAP_MS = 10_000;
const DEFAULT_HANDOFF_READ_GAP_MS = 3_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 60_000;
const DEFAULT_PENDING_LAG_RETRY_DELAY_MS = 300;
const MAX_CANCEL_POLL_ATTEMPTS = 10;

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
]);

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

function maskPositionForView(pos: OkxKoruPosition): OkxKoruPosition {
  return {
    ...pos,
    bindingUid: pos.bindingUid ? (maskOkx(pos.bindingUid) ?? '***') : null,
  };
}

function maskJobForView(job: OkxKoruJob): OkxKoruJob {
  return {
    ...job,
    bindingUid: job.bindingUid ? (maskOkx(job.bindingUid) ?? '***') : '',
    orders: job.orders.map(o => ({ ...o })),
  };
}

/** 单批下单上限裁剪：末批仍严格遵守单批上限，仅合并严格小于 minSz 的极小尾差（B-P2-3）。 */
function computeBoundedSliceQty(
  remaining: string,
  maxSliceQty: string,
  minSz: string,
  lotSz: string,
  hardMaxQty?: string,
): string {
  const cappedRem = hardMaxQty !== undefined && cmp(hardMaxQty, '0') > 0
    ? decMin(remaining, hardMaxQty)
    : remaining;
  const effectiveCap = cmp(maxSliceQty, minSz) >= 0 ? maxSliceQty : cappedRem;
  let qty = decMin(cappedRem, effectiveCap);
  if (cmp(cappedRem, qty) > 0) {
    const tail = sub(cappedRem, qty);
    if (cmp(tail, minSz) < 0) {
      qty = cappedRem;
    }
  }
  return floorToStep(qty, lotSz);
}

/** 单阶段独立有界信号（B-P0-3，严禁跨批共享外层 settleSignal，统一走 anySignal / L206）。 */
async function withPhaseSignal<T>(
  timeoutMs: number,
  fn: (phaseSignal: AbortSignal) => Promise<T>,
  extraSignals: readonly (AbortSignal | null | undefined)[] = [],
): Promise<T> {
  const phaseController = new AbortController();
  const phaseSignal = anySignal([phaseController.signal, ...extraSignals], timeoutMs);
  try {
    return await fn(phaseSignal);
  } finally {
    phaseController.abort();
  }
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

function weightedAvgPrice(oldQty: string, oldAvg: string | null, addQty: string, addAvg: string): string {
  const oq = units(oldQty);
  const aq = units(addQty);
  const total = oq + aq;
  if (total <= 0n) return addAvg;
  if (oq <= 0n || !oldAvg) return addAvg;
  const oa = units(oldAvg);
  const aa = units(addAvg);
  const numerator = oq * oa + aq * aa;
  return fromUnits(numerator / total);
}

function resolveOrderPosSide(
  posMode: OkxPosMode,
  intent: 'open_long' | 'close_long' | 'open_short' | 'close_short',
): { posSide: 'net' | 'long' | 'short'; side: 'buy' | 'sell'; reduceOnly: boolean } {
  switch (intent) {
    case 'open_long':
      return { posSide: posMode === 'one-way' ? 'net' : 'long', side: 'buy', reduceOnly: false };
    case 'close_long':
      return { posSide: posMode === 'one-way' ? 'net' : 'long', side: 'sell', reduceOnly: true };
    case 'open_short':
      return { posSide: posMode === 'one-way' ? 'net' : 'short', side: 'sell', reduceOnly: false };
    case 'close_short':
      return { posSide: posMode === 'one-way' ? 'net' : 'short', side: 'buy', reduceOnly: true };
  }
}

function extractRemoteLegQuantities(positions: readonly OkxRemotePosition[]): {
  ewyLong: string;
  ewyShort: string;
  koruLong: string;
  koruShort: string;
  ewyLongPos: OkxRemotePosition | null;
  koruShortPos: OkxRemotePosition | null;
  hasIsolated: boolean;
} {
  let ewyLong = '0';
  let ewyShort = '0';
  let koruLong = '0';
  let koruShort = '0';
  let ewyLongPos: OkxRemotePosition | null = null;
  let koruShortPos: OkxRemotePosition | null = null;
  let hasIsolated = false;

  for (const pos of positions) {
    if (pos.mgnMode !== 'cross') hasIsolated = true;
    if (pos.instId === OKX_EWY_INST_ID) {
      if (pos.side === 'long') {
        ewyLong = add(ewyLong, pos.qty);
        ewyLongPos = pos;
      } else {
        ewyShort = add(ewyShort, pos.qty);
      }
    } else if (pos.instId === OKX_KORU_INST_ID) {
      if (pos.side === 'short') {
        koruShort = add(koruShort, pos.qty);
        koruShortPos = pos;
      } else {
        koruLong = add(koruLong, pos.qty);
      }
    }
  }
  return { ewyLong, ewyShort, koruLong, koruShort, ewyLongPos, koruShortPos, hasIsolated };
}

function summarizeFills(fillsByTradeId: Record<string, OkxOrderFillEvidence>): {
  totalSz: string;
  avgPx: string | null;
  totalFee: string;
} {
  let totalQtyU = 0n;
  let weightedPxNum = 0n;
  let totalFeeU = 0n;
  for (const fill of Object.values(fillsByTradeId)) {
    const q = units(fill.fillSz);
    const p = units(fill.fillPx);
    const f = units(fill.fee);
    totalQtyU += q;
    weightedPxNum += q * p;
    totalFeeU += f;
  }
  return {
    totalSz: fromUnits(totalQtyU),
    avgPx: totalQtyU > 0n ? fromUnits(weightedPxNum / totalQtyU) : null,
    totalFee: fromUnits(totalFeeU),
  };
}

interface CachedOpenPreview {
  kind: 'open';
  preview: OkxKoruOpenPreview;
  uid: string;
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
  uid: string;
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
  uid: string;
  accountSource: OkxKoruAccountSource;
  ordType: 'ioc' | 'post_only';
  ewySpecLotSz: string;
  ewySpecMinSz: string;
  ewySpecTickSz: string;
}

interface CachedRepairPreview {
  kind: 'repair';
  preview: OkxKoruRepairPreview;
  uid: string;
  accountSource: OkxKoruAccountSource;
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
  let latestPosMode: OkxPosMode | null = null;
  let latestBalance: OkxKoruBalanceSummary | null = null;

  let activeJob: OkxKoruJob | null = null;
  let activeStopController: AbortController | null = null;
  let stopRequested = false;
  let engineStopping = false;
  let memoryLedgerBlocked = false;
  let memoryLedgerBlockReason: string | null = null;

  const runningTasks = new Set<Promise<unknown>>();
  const previewCache = new Map<string, CachedPreview>();
  const inFlightRequests = new Map<string, InFlightRequest>();

  function hasActivePositionOrJob(): boolean {
    if (activeJob !== null || memoryLedgerBlocked) return true;
    const ledger = store.getLedgerState();
    if (ledger.ledgerBlocked || ledger.position.status !== 'flat') return true;
    if (store.listUnresolvedOrders().length > 0) return true;
    return false;
  }

  const accounts: OkxKoruAccounts = createOkxKoruAccounts({
    dataDir: options.dataDir,
    client,
    now,
    log,
    activePositionOrJob: hasActivePositionOrJob,
    nativeOkxAccount: options.nativeOkxAccount,
    oilOkxBinding: options.oilOkxBinding,
    oilOkxCredentials: options.oilOkxCredentials,
    acquireUidLock: options.acquireUidLock,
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
      // DB 不可写时直接走内存直发，确保高优告警不丢
      deliverAlertDirect(deliveryKey, category, text);
    }
  }

  function triggerLedgerBlocked(err: unknown, context: string): void {
    const reason = `${context}：${sanitizeErrorText(err)}`;
    memoryLedgerBlocked = true;
    memoryLedgerBlockReason = reason;
    log(`除息 OKX 原生 [CRITICAL] ledgerBlocked：${reason}`);
    try {
      const ledger = store.getLedgerState();
      ledger.ledgerBlocked = true;
      ledger.ledgerBlockReason = reason;
      ledger.position.status = 'attention';
      ledger.position.attentionReason = reason;
      ledger.position.revision++;
      ledger.position.updatedAt = now();
      ledger.updatedAt = now();
      store.saveLedgerState(ledger);
    } catch {
      // 数据库持续故障时依赖 memoryLedgerBlocked fail-closed
    }
    emitAlert(
      `okx-koru-ledger-blocked:${now()}:${randomUUID().slice(0, 8)}`,
      'exdiv-arb-fault',
      `okx-koru:ledger-blocked:${context}`,
      `【除息 OKX 原生故障】发单后状态库写盘失败，已触发 ledgerBlocked 锁死所有新单：${reason}`,
    );
  }

  /** 启动恢复：prepared -> not_sent；任何在途/未决订单或活跃任务绝不自动发单或撤单，统一转 attention + 告警。 */
  function recoverInFlight(): void {
    const ts = now();
    const unresolvedOrders = store.listUnresolvedOrders();
    const activeJobs = store.listActiveJobs();

    let needsAttention = false;
    const touchedJobs = new Set<string>();
    const reasonParts: string[] = [];

    if (unresolvedOrders.length > 0 || activeJobs.length > 0) {
      store.transaction(() => {
        for (const order of unresolvedOrders) {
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
            reasonParts.push(`未决订单 ${order.clOrdId}(${order.status})`);
          }
        }

        for (const job of activeJobs) {
          needsAttention = true;
          job.status = 'attention';
          job.errorMessage = job.errorMessage ?? '进程重启检测到未结束任务，已暂停自动续跑，请核单确认';
          job.finishedAt = ts;
          job.updatedAt = ts;
          // 仅更新 jobs 表，避免 job.orders 旧快照覆写上面刚更新的 orders 表状态
          store.upsertJob({ ...job, orders: [] });
          touchedJobs.delete(job.id);
          reasonParts.push(`在途任务 ${job.id}(${job.action})`);
        }

        for (const jobId of touchedJobs) {
          const job = store.getJob(jobId);
          if (job && (job.status === 'running' || job.status === 'stopping')) {
            job.status = 'attention';
            job.errorMessage = '进程重启恢复转待核对';
            job.finishedAt = ts;
            job.updatedAt = ts;
            store.upsertJob({ ...job, orders: [] });
          }
        }

        if (needsAttention) {
          const ledger = store.getLedgerState();
          ledger.position.status = 'attention';
          ledger.position.attentionReason = `进程重启恢复发现未决状态（${reasonParts.slice(0, 4).join('、')}），请执行原号核单`;
          ledger.position.revision++;
          ledger.position.updatedAt = ts;
          ledger.updatedAt = ts;
          store.saveLedgerState(ledger);
        }
      });

      if (needsAttention) {
        const msg = `【除息 OKX 原生重启告警】检测到在途任务或未决订单（${reasonParts.slice(0, 4).join('、')}），已自动锁定转 attention，绝不自动发单/撤单，请前往核单处理。`;
        emitAlert(
          `okx-koru-recovery:${reasonParts.sort().join('|').slice(0, 96)}`,
          'exdiv-arb-fault',
          `okx-koru:recovery:${reasonParts.sort().join('|').slice(0, 96)}`,
          msg,
        );
      }
    }

    const ledger = store.getLedgerState();
    if (ledger.ledgerBlocked) {
      memoryLedgerBlocked = true;
      memoryLedgerBlockReason = ledger.ledgerBlockReason;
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
    position: OkxKoruPosition,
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
    if (entry.preview.positionRevision !== position.revision) {
      previewCache.delete(previewId);
      throw new ContractError(409, 'preview_stale', '持仓状态已变更，旧预览失效，请重新预演');
    }
    const previewSource = 'accountSource' in entry.preview
      ? entry.preview.accountSource
      : 'accountSource' in entry
        ? entry.accountSource
        : config.accountSource;
    if (previewSource !== config.accountSource) {
      previewCache.delete(previewId);
      throw new ContractError(409, 'preview_stale', 'OKX 账户来源已切换，旧预览失效，请重新预演');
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

  function commitOrBlockLedger<T>(fn: () => T, context: string): T {
    try {
      return fn();
    } catch (err) {
      triggerLedgerBlocked(err, context);
      throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? `${context}：${sanitizeErrorText(err)}`);
    }
  }

  function assertOwnershipMatchesUid(actualUid: string): void {
    const ledger = store.getLedgerState();
    if (ledger.position.bindingUid && ledger.position.bindingUid !== actualUid) {
      throw new ContractError(409, 'uid_mismatch', 'OKX 当前账户 UID 与本地持仓归属 UID 不一致，拒绝跨账户核单/交接');
    }
    const checkedJobs = new Set<string>();
    for (const order of store.listUnresolvedOrders()) {
      if (checkedJobs.has(order.jobId)) continue;
      checkedJobs.add(order.jobId);
      const job = store.getJob(order.jobId);
      if (job && job.bindingUid && job.bindingUid !== actualUid) {
        throw new ContractError(409, 'uid_mismatch', `OKX 当前账户 UID 与未决订单 ${order.clOrdId} 所属任务归属 UID 不一致，拒绝跨账户核单/交接`);
      }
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

  function currentL205BusySymbols(config: OkxKoruConfig, ledger: OkxKoruLedgerState): string[] {
    const uid = ledger.position.bindingUid ?? activeJob?.bindingUid ?? accounts.peekUid(config.accountSource);
    const busy = new Set<string>();
    if (ledger.position.status !== 'flat' || activeJob !== null || memoryLedgerBlocked || ledger.ledgerBlocked) {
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
    const account = accounts.view(config.accountSource, {
      posMode: latestPosMode ?? ledger.position.posMode,
      balance: latestBalance,
    });
    const recentJobs = store.listJobs(30);
    return {
      now: t,
      degradedReason: null,
      ledgerBlocked: block.blocked,
      ledgerBlockReason: block.reason,
      config,
      account,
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
      l205BusySymbols: currentL205BusySymbols(config, ledger),
    };
  }

  async function refreshMarketInternal(signal: AbortSignal): Promise<{ ewy: OkxKoruLegQuote; koru: OkxKoruLegQuote }> {
    const res = await market.fetchAll(signal);
    latestEwy = res.ewy;
    latestKoru = res.koru;
    return res;
  }

  async function refreshAccountSummaryBestEffort(resolved: ResolvedOkxAccount, signal: AbortSignal): Promise<void> {
    try {
      const [cfg, bal, lev] = await Promise.all([
        client.readAccountConfig(resolved.credentials, signal),
        client.readBalance(resolved.credentials, signal),
        client.readLeverageInfo(resolved.credentials, signal),
      ]);
      latestPosMode = cfg.posMode;
      latestBalance = {
        equityUsd: bal.equityUsd,
        availUsdt: bal.availUsdt,
        ewyLeverage: lev.ewyLeverage,
        koruLeverage: lev.koruLeverage,
        fetchedAt: now(),
      };
    } catch {
      // 公开行情刷新不被私有余额拉取失败阻断
    }
  }

  function mergeFillsIntoOrder(order: OkxKoruOrderRecord, fills: readonly OkxOrderFillEvidence[]): void {
    for (const fill of fills) {
      const prev = order.fillsByTradeId[fill.tradeId];
      if (prev) {
        if (prev.ordId !== fill.ordId || cmp(prev.fillSz, fill.fillSz) !== 0 || cmp(prev.fillPx, fill.fillPx) !== 0) {
          throw new Error(`订单 ${order.clOrdId} 的 tradeId=${fill.tradeId} 成交证据冲突`);
        }
      } else {
        order.fillsByTradeId[fill.tradeId] = { ...fill };
      }
    }
  }

  async function syncOrderDetailAndFills(
    resolved: ResolvedOkxAccount,
    order: OkxKoruOrderRecord,
    detail: OkxRemoteOrderDetail,
    signal: AbortSignal,
  ): Promise<void> {
    order.remoteOrdId = detail.ordId;
    order.status = detail.status;
    order.cancelSource = detail.cancelSource;
    order.exchangeUpdatedAt = detail.uTime;
    order.updatedAt = now();

    if (!isZero(detail.accFillSz)) {
      const fills = await client.readOrderFills(
        resolved.credentials,
        { instId: order.instId, ordId: detail.ordId },
        signal,
      );
      mergeFillsIntoOrder(order, fills);
      const summary = summarizeFills(order.fillsByTradeId);
      if (cmp(summary.totalSz, detail.accFillSz) >= 0 && !isZero(summary.totalSz)) {
        order.filledSz = summary.totalSz;
        order.avgPx = summary.avgPx ?? detail.avgPx;
        order.fee = summary.totalFee;
      } else {
        order.filledSz = detail.accFillSz;
        order.avgPx = detail.avgPx ?? summary.avgPx;
        order.fee = !isZero(detail.fee) ? detail.fee : summary.totalFee;
      }
    } else {
      order.filledSz = '0';
      order.avgPx = null;
      order.fee = detail.fee;
    }
  }

  /**
   * L234：刚结清本单写入 settledOrderBarriers 后，对 orders-pending 进行有界核清（最多 5 次，独立预算）。
   * - 发现外来挂单、条件单或本单回显字段与屏障矛盾 -> 0 重试立即失败；
   * - 全字段严格匹配刚结清本单 -> 有界重读最多 5 次；仍滞留则失败转 attention。
   */
  async function verifyOrderSettledWithL234Barrier(
    resolved: ResolvedOkxAccount,
    order: OkxKoruOrderRecord,
    posMode: OkxPosMode,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!order.remoteOrdId) {
      return { ok: false, reason: `已结清本单 ${order.clOrdId} 缺少交易所 remoteOrdId，无法建立 L234 屏障` };
    }
    const terminalStatus: OkxKoruSettledBarrier['status'] =
      order.status === 'filled' ? 'filled' : order.status === 'expired' ? 'expired' : 'canceled';
    const barrier: OkxKoruSettledBarrier = {
      clOrdId: order.clOrdId,
      remoteOrdId: order.remoteOrdId,
      instId: order.instId,
      side: order.side,
      posMode,
      posSide: order.posSide,
      tdMode: 'cross',
      reduceOnly: order.reduceOnly,
      ordType: order.ordType,
      requestedSz: order.requestedSz,
      requestedPx: order.requestedPx,
      filledSz: order.filledSz,
      status: terminalStatus,
      settledAt: now(),
      exchangeUpdatedAt: order.exchangeUpdatedAt,
    };

    try {
      store.putSettledBarrier(barrier);
    } catch (err) {
      triggerLedgerBlocked(err, '写入 L234 已结清屏障失败');
      return { ok: false, reason: `写入 L234 屏障失败：${sanitizeErrorText(err)}` };
    }

    for (let attempt = 0; attempt < L234_MAX_PENDING_CHECKS; attempt++) {
      let pending;
      try {
        pending = await client.readPendingOrders(resolved.credentials, signal);
      } catch (err) {
        return { ok: false, reason: `L234 挂单核清读取失败：${sanitizeErrorText(err)}` };
      }

      if (pending.algos.length > 0) {
        return { ok: false, reason: `检测到 ${pending.algos.length} 笔活动条件单/策略单，立即终止转人工核对` };
      }

      if (pending.orders.length === 0) {
        try {
          store.deleteSettledBarrier(barrier.clOrdId);
        } catch (err) {
          triggerLedgerBlocked(err, '清理 L234 屏障失败');
          return { ok: false, reason: `清理 L234 屏障失败：${sanitizeErrorText(err)}` };
        }
        return { ok: true };
      }

      for (const row of pending.orders) {
        if (row.clOrdId !== barrier.clOrdId) {
          return {
            ok: false,
            reason: `L234 挂单核清发现非本单活动挂单（ordId=${row.ordId}, clOrdId=${row.clOrdId || '空'}），0 重试转人工核对`,
          };
        }
        const barrierPosMode: OkxPosMode = barrier.posMode ?? (barrier.posSide === 'net' ? 'one-way' : 'hedge');
        const barrierPosSide = barrier.posSide ?? (barrierPosMode === 'one-way' ? 'net' : order.posSide);
        const barrierTdMode = barrier.tdMode ?? 'cross';
        const tdModeOk = !row.tdMode || row.tdMode === barrierTdMode;
        const windowOk = now() - barrier.settledAt <= L234_BARRIER_WINDOW_MS;
        const modeSideOk = barrierPosMode === 'one-way'
          ? (row.reduceOnly === barrier.reduceOnly && row.posSide === 'net')
          : (row.posSide === barrierPosSide);
        const exactMatch =
          windowOk
          && tdModeOk
          && modeSideOk
          && row.ordId === barrier.remoteOrdId
          && row.instId === barrier.instId
          && row.side === barrier.side
          && row.ordType === barrier.ordType
          && cmp(row.sz, barrier.requestedSz) === 0
          && cmp(row.px, barrier.requestedPx) === 0
          && cmp(row.accFillSz, barrier.filledSz) <= 0
          && (barrier.exchangeUpdatedAt === null || row.uTime <= barrier.exchangeUpdatedAt);
        if (!exactMatch) {
          return {
            ok: false,
            reason: `L234 挂单滞留回显字段与刚结清本单 ${barrier.clOrdId} 矛盾或超时窗，禁止静默过滤，转人工核对`,
          };
        }
      }

      if (attempt + 1 < L234_MAX_PENDING_CHECKS) {
        await sleep(pendingLagRetryDelayMs, signal);
      }
    }

    return {
      ok: false,
      reason: `撤单/结清后 orders-pending 连续 ${L234_MAX_PENDING_CHECKS} 次仍滞留本单 ${barrier.clOrdId}（L234），停止续批转人工核对`,
    };
  }

  function applyFillDeltaToPosition(
    ledger: OkxKoruLedgerState,
    params: {
      instId: OkxKoruInstId;
      side: 'buy' | 'sell';
      deltaQty: string;
      avgPx: string;
      feeDelta: string;
      bindingUid: string;
      accountSource: OkxKoruAccountSource;
      posMode: OkxPosMode;
      addInitialEwyNotionalUsd?: number;
    },
  ): void {
    const pos = ledger.position;
    if (isZero(params.deltaQty)) return;
    const t = now();
    pos.bindingUid = params.bindingUid;
    pos.accountSource = params.accountSource;
    pos.posMode = params.posMode;
    // OKX 手续费负数表示扣费、正数表示 VIP 返佣，故累加 -feeDelta 核算净手续费支出（B-P2-4）
    const feeNum = Number(params.feeDelta);
    if (Number.isFinite(feeNum)) {
      pos.feesUsd = round6(pos.feesUsd + (-feeNum));
    }

    if (params.instId === OKX_EWY_INST_ID && params.side === 'buy') {
      pos.ewyAvgPx = weightedAvgPrice(pos.ewyQty, pos.ewyAvgPx, params.deltaQty, params.avgPx);
      pos.ewyQty = add(pos.ewyQty, params.deltaQty);
      if (params.addInitialEwyNotionalUsd && params.addInitialEwyNotionalUsd > 0) {
        pos.initialEwyNotionalUsd = round2(pos.initialEwyNotionalUsd + params.addInitialEwyNotionalUsd);
      }
      if (pos.status === 'flat') {
        pos.status = 'open';
        pos.openedAt = pos.openedAt ?? t;
        pos.closedAt = null;
      }
    } else if (params.instId === OKX_KORU_INST_ID && params.side === 'sell') {
      pos.koruAvgPx = weightedAvgPrice(pos.koruQty, pos.koruAvgPx, params.deltaQty, params.avgPx);
      pos.koruQty = add(pos.koruQty, params.deltaQty);
      if (pos.status === 'flat') {
        pos.status = 'open';
        pos.openedAt = pos.openedAt ?? t;
        pos.closedAt = null;
      }
    } else if (params.instId === OKX_EWY_INST_ID && params.side === 'sell') {
      if (pos.ewyAvgPx) {
        const pnl = (Number(params.avgPx) - Number(pos.ewyAvgPx)) * Number(params.deltaQty);
        if (Number.isFinite(pnl)) pos.realizedPnlUsd = round6(pos.realizedPnlUsd + pnl);
      }
      pos.ewyQty = cmp(pos.ewyQty, params.deltaQty) > 0 ? sub(pos.ewyQty, params.deltaQty) : '0';
      if (isZero(pos.ewyQty)) pos.ewyAvgPx = null;
    } else if (params.instId === OKX_KORU_INST_ID && params.side === 'buy') {
      if (pos.koruAvgPx) {
        const pnl = (Number(pos.koruAvgPx) - Number(params.avgPx)) * Number(params.deltaQty);
        if (Number.isFinite(pnl)) pos.realizedPnlUsd = round6(pos.realizedPnlUsd + pnl);
      }
      pos.koruQty = cmp(pos.koruQty, params.deltaQty) > 0 ? sub(pos.koruQty, params.deltaQty) : '0';
      if (isZero(pos.koruQty)) pos.koruAvgPx = null;
    }

    if (isZero(pos.ewyQty) && isZero(pos.koruQty) && pos.status !== 'attention') {
      pos.status = 'flat';
      pos.ewyAvgPx = null;
      pos.koruAvgPx = null;
      pos.initialEwyNotionalUsd = 0;
      pos.bindingUid = null;
      pos.accountSource = null;
      pos.posMode = null;
      pos.attentionReason = null;
      pos.closedAt = t;
    }

    pos.revision++;
    pos.updatedAt = t;
    ledger.updatedAt = t;
  }

  /**
   * B-P0-1：bookedFilledSz / bookedFee 仅在与 applyFillDeltaToPosition 同一 SQLite 事务提交后推进，
   * 杜绝在途轮询更新 order.filledSz 后重启或撤单异常导致的永久丢账。
   */
  function bookOrderFillDeltaInTx(params: {
    order: OkxKoruOrderRecord;
    job?: OkxKoruJob;
    bindingUid: string;
    accountSource: OkxKoruAccountSource;
    posMode: OkxPosMode;
    initialEwyIndexPx?: string;
    updateJobCompletedQty?: boolean;
  }): { deltaFilled: string; deltaFee: string } {
    const prevBookedSz = params.order.bookedFilledSz ?? '0';
    const prevBookedFee = params.order.bookedFee ?? '0';
    const finalFilledSz = params.order.filledSz;
    const finalFee = params.order.fee;
    const deltaFilled = cmp(finalFilledSz, prevBookedSz) > 0 ? sub(finalFilledSz, prevBookedSz) : '0';
    const deltaFee = sub(finalFee, prevBookedFee);
    const hasDeltaFill = !isZero(deltaFilled) && params.order.avgPx !== null;
    const nextBookedSz = hasDeltaFill ? finalFilledSz : prevBookedSz;
    const nextBookedFee = hasDeltaFill ? finalFee : prevBookedFee;

    const prevCompletedEwy = params.job?.completedEwyQty;
    const prevCompletedKoru = params.job?.completedKoruQty;
    const prevJobUpdatedAt = params.job?.updatedAt;

    try {
      store.transaction(() => {
        let ledgerToSave: OkxKoruLedgerState | undefined;
        if (hasDeltaFill) {
          const ledger = store.getLedgerState();
          const addInitial = params.initialEwyIndexPx
            && params.order.instId === OKX_EWY_INST_ID
            && params.order.side === 'buy'
            ? Number(deltaFilled) * Number(params.initialEwyIndexPx)
            : undefined;
          applyFillDeltaToPosition(ledger, {
            instId: params.order.instId,
            side: params.order.side,
            deltaQty: deltaFilled,
            avgPx: params.order.avgPx!,
            feeDelta: deltaFee,
            bindingUid: params.bindingUid,
            accountSource: params.accountSource,
            posMode: params.posMode,
            addInitialEwyNotionalUsd: addInitial,
          });
          ledgerToSave = ledger;
          if (params.job && params.updateJobCompletedQty) {
            if (params.order.instId === OKX_KORU_INST_ID) {
              params.job.completedKoruQty = add(params.job.completedKoruQty, deltaFilled);
            } else {
              params.job.completedEwyQty = add(params.job.completedEwyQty, deltaFilled);
            }
            params.job.updatedAt = now();
          }
        }
        const orderToPersist: OkxKoruOrderRecord = {
          ...params.order,
          bookedFilledSz: nextBookedSz,
          bookedFee: nextBookedFee,
        };
        store.recordOrderProgress(orderToPersist, params.job, ledgerToSave);
      });
    } catch (err) {
      if (params.job && params.updateJobCompletedQty) {
        if (prevCompletedEwy !== undefined) params.job.completedEwyQty = prevCompletedEwy;
        if (prevCompletedKoru !== undefined) params.job.completedKoruQty = prevCompletedKoru;
        if (prevJobUpdatedAt !== undefined) params.job.updatedAt = prevJobUpdatedAt;
      }
      throw err;
    }

    params.order.bookedFilledSz = nextBookedSz;
    params.order.bookedFee = nextBookedFee;
    return { deltaFilled, deltaFee };
  }

  function markJobAndPositionAttention(
    job: OkxKoruJob,
    reason: string,
    alertKeySuffix: string,
  ): OkxKoruPosition {
    const ts = now();
    job.status = 'attention';
    job.errorMessage = reason;
    job.summary = reason;
    job.finishedAt = ts;
    job.updatedAt = ts;
    let position: OkxKoruPosition;
    try {
      const ledger = store.getLedgerState();
      ledger.position.status = 'attention';
      ledger.position.attentionReason = reason;
      ledger.position.revision++;
      ledger.position.updatedAt = ts;
      ledger.updatedAt = ts;
      store.transaction(() => {
        store.upsertJob(job);
        store.saveLedgerState(ledger);
      });
      position = ledger.position;
    } catch (err) {
      triggerLedgerBlocked(err, `写入 attention 状态失败（原故障：${reason}）`);
      position = store.getLedgerState().position;
    }
    emitAlert(
      `okx-koru-attn:${job.id}:${alertKeySuffix}`,
      'exdiv-arb-fault',
      `okx-koru:attn:${job.id}:${alertKeySuffix}`,
      `【除息 OKX 原生故障】任务 ${job.id}（${job.action}）已停止续批并转 attention：${reason}`,
    );
    return position;
  }

  /** 发单前全仓远端持仓与挂单/条件单核验。 */
  async function preflightRemoteState(
    resolved: ResolvedOkxAccount,
    signal: AbortSignal,
    opts: { allowRemotePosition: boolean; expectedUid: string | null },
  ): Promise<{
    posMode: OkxPosMode;
    remoteEwyLong: string;
    remoteKoruShort: string;
    remotePositions: OkxRemotePosition[];
  }> {
    const cfg = await client.readAccountConfig(resolved.credentials, signal);
    if (cfg.uid !== resolved.uid) {
      throw new ContractError(409, 'uid_mismatch', 'OKX 实盘返回 UID 与已解析账户不一致');
    }
    if (opts.expectedUid && opts.expectedUid !== cfg.uid) {
      throw new ContractError(409, 'uid_mismatch', 'OKX 当前账户 UID 与现有持仓归属 UID 不一致');
    }
    latestPosMode = cfg.posMode;

    // 先查挂单再查持仓（与 src/live/okx.ts 一致）
    const pending = await client.readPendingOrders(resolved.credentials, signal);
    if (pending.algos.length > 0) {
      throw new ContractError(
        409,
        'foreign_open_order',
        `远端 OKX 账户存在 ${pending.algos.length} 笔 EWY/KORU 条件单或策略委托，禁止执行`,
      );
    }
    const foreignOrder = pending.orders.find(o => !isOkxKoruClOrdId(o.clOrdId));
    if (foreignOrder) {
      throw new ContractError(
        409,
        'foreign_open_order',
        `远端 OKX 账户存在非本模块活动挂单（${foreignOrder.instId} ordId=${foreignOrder.ordId}），禁止执行`,
      );
    }
    if (pending.orders.length > 0) {
      throw new ContractError(
        409,
        'open_orders_exist',
        `远端 OKX 账户仍有 ${pending.orders.length} 笔未结清本模块挂单，请先执行核单`,
      );
    }

    const remotePositions = await client.readPositions(resolved.credentials, cfg.posMode, signal);
    const extracted = extractRemoteLegQuantities(remotePositions);
    if (extracted.hasIsolated) {
      throw new ContractError(409, 'isolated_position_exists', '远端 OKX 账户存在逐仓（isolated）EWY/KORU 持仓，本策略仅支持全仓');
    }
    if (!isZero(extracted.ewyShort) || !isZero(extracted.koruLong)) {
      throw new ContractError(409, 'remote_position_mismatch', '远端 OKX 账户存在反向持仓（EWY 空头或 KORU 多头），禁止执行');
    }
    if (!opts.allowRemotePosition && (!isZero(extracted.ewyLong) || !isZero(extracted.koruShort))) {
      throw new ContractError(
        409,
        'remote_position_exists',
        `远端 OKX 账户已存在未归属 EWY/KORU 持仓（EWY 多=${extracted.ewyLong}, KORU 空=${extracted.koruShort}），按 L205 禁止盲目新开仓`,
      );
    }

    return {
      posMode: cfg.posMode,
      remoteEwyLong: extracted.ewyLong,
      remoteKoruShort: extracted.koruShort,
      remotePositions,
    };
  }

  /**
   * 执行单笔 EWY Post-Only 挂单并等待成交/被拒/超时撤单/L234 核清。
   * 返回：
   * - `{ outcome: 'settled', order, filledSz, avgPx, fee, postOnlyCanceled, timedOut, stopped }`
   * - `{ outcome: 'rejected', order, postOnlyRejected, message }`
   * - `{ outcome: 'attention', reason }`
   */
  async function runSinglePostOnlyOrder(params: {
    resolved: ResolvedOkxAccount;
    job: OkxKoruJob;
    jobHex14: string;
    batchIndex: number;
    role: 'mo' | 'mc' | 'rb';
    attempt: number;
    side: 'buy' | 'sell';
    posMode: OkxPosMode;
    reduceOnly: boolean;
    px: string;
    sz: string;
    makerOrderTimeoutMs: number;
    stopSignal: AbortSignal;
    ewyIndexPxForInitial?: string;
  }): Promise<
    | {
        outcome: 'settled';
        order: OkxKoruOrderRecord;
        filledSz: string;
        avgPx: string | null;
        fee: string;
        postOnlyCanceled: boolean;
        timedOut: boolean;
        stopped: boolean;
      }
    | { outcome: 'rejected'; order: OkxKoruOrderRecord; postOnlyRejected: boolean; message: string }
    | { outcome: 'not_sent'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'attention'; reason: string }
  > {
    const {
      resolved,
      job,
      jobHex14,
      batchIndex,
      role,
      attempt,
      side,
      posMode,
      reduceOnly,
      px,
      sz,
      makerOrderTimeoutMs,
      stopSignal,
      ewyIndexPxForInitial,
    } = params;
    if (memoryLedgerBlocked) {
      return { outcome: 'attention', reason: memoryLedgerBlockReason ?? '账本已锁定禁止续发新单' };
    }
    const posMapping = resolveOrderPosSide(
      posMode,
      side === 'buy' ? 'open_long' : 'close_long',
    );
    const clOrdId = formatOkxKoruClOrdId(jobHex14, role, batchIndex, attempt);
    const ts = now();
    const order: OkxKoruOrderRecord = {
      clOrdId,
      jobId: job.id,
      batchIndex,
      role,
      instId: OKX_EWY_INST_ID,
      side,
      posSide: posMapping.posSide,
      ordType: 'post_only',
      reduceOnly,
      requestedPx: px,
      requestedSz: sz,
      remoteOrdId: null,
      status: 'prepared',
      filledSz: '0',
      bookedFilledSz: '0',
      bookedFee: '0',
      hedgedEwySz: '0',
      avgPx: null,
      fee: '0',
      cancelSource: null,
      errorCode: null,
      errorMessage: null,
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: null,
      exchangeUpdatedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };

    // 发单前原子落盘意图（BEGIN IMMEDIATE + synchronous=FULL + assertWriter）
    job.orders.push(order);
    job.updatedAt = ts;
    try {
      store.persistOrderIntent(job, order);
    } catch (err) {
      job.orders.pop();
      return { outcome: 'not_sent', order, message: `发单前落盘意图失败，零发单：${sanitizeErrorText(err)}` };
    }

    order.status = 'sending';
    order.sentAt = now();
    order.updatedAt = order.sentAt;
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      order.status = 'not_sent';
      order.sentAt = null;
      order.errorMessage = `发单前状态更新失败，零发单：${sanitizeErrorText(err)}`;
      order.updatedAt = now();
      return { outcome: 'not_sent', order, message: order.errorMessage };
    }

    const placeRes = await withPhaseSignal(settleTimeoutMs, placeSignal =>
      client.placeOrder(
        resolved.credentials,
        {
          instId: OKX_EWY_INST_ID,
          clOrdId,
          side,
          posMode,
          posSide: posMapping.posSide,
          ordType: 'post_only',
          px,
          sz,
          reduceOnly,
        },
        {
          signal: placeSignal,
          beforeSend: () => {
            resolved.assertStillValid();
            options.assertWriter?.();
          },
        },
      ),
    );

    if (placeRes.kind === 'not_sent') {
      order.status = 'not_sent';
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch { /* 未发出 */ }
      return { outcome: 'not_sent', order, message: placeRes.message };
    }

    if (placeRes.kind === 'rejected') {
      order.status = 'rejected';
      order.errorCode = placeRes.code;
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `记录被拒订单 ${clOrdId} 失败`);
        return { outcome: 'attention', reason: `记录被拒订单写盘失败：${sanitizeErrorText(err)}` };
      }
      return { outcome: 'rejected', order, postOnlyRejected: placeRes.postOnlyRejected, message: placeRes.message };
    }

    if (placeRes.kind === 'uncertain') {
      order.status = 'uncertain';
      order.errorCode = placeRes.code ?? null;
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `记录未决订单 ${clOrdId} 失败`);
      }
      return { outcome: 'attention', reason: `EWY Post-Only 下单回执不确定（${placeRes.message}），禁止重发，请按原 clOrdId=${clOrdId} 核单` };
    }

    // placeRes.kind === 'accepted'
    order.remoteOrdId = placeRes.ordId;
    order.status = 'working';
    order.updatedAt = now();
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      triggerLedgerBlocked(err, `EWY 挂单 ${clOrdId} 已受理但写盘失败`);
      return { outcome: 'attention', reason: `EWY 挂单已受理但本地状态库写盘失败：${sanitizeErrorText(err)}` };
    }

    const deadline = now() + makerOrderTimeoutMs;
    const pollIntervalMs = Math.min(250, Math.max(15, Math.floor(makerOrderTimeoutMs / 10)));
    let timedOut = false;
    let stopped = false;
    let prefetchedDetail: OkxRemoteOrderDetail | null = null;

    for (;;) {
      let detail: OkxRemoteOrderDetail | null = prefetchedDetail;
      prefetchedDetail = null;
      if (detail === null) {
        try {
          detail = await withPhaseSignal(settleTimeoutMs, querySignal =>
            client.queryOrder(
              resolved.credentials,
              { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
              querySignal,
            ),
          );
        } catch (err) {
          order.status = 'uncertain';
          order.errorMessage = sanitizeErrorText(err);
          order.updatedAt = now();
          try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '查询异常后写盘失败'); }
          return { outcome: 'attention', reason: `EWY 挂单 ${clOrdId} 查单异常（${sanitizeErrorText(err)}），转人工核单` };
        }
      }

      if (detail === null) {
        order.status = 'uncertain';
        order.errorMessage = '已受理挂单返回 51603 查无记录';
        order.updatedAt = now();
        try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '51603 后写盘失败'); }
        return { outcome: 'attention', reason: `EWY 挂单 ${clOrdId} 受理后查单返回 51603，转人工核单` };
      }

      if (detail.terminal) {
        try {
          await withPhaseSignal(settleTimeoutMs, fillsSignal =>
            syncOrderDetailAndFills(resolved, order, detail!, fillsSignal),
          );
        } catch (err) {
          order.status = 'uncertain';
          order.errorMessage = sanitizeErrorText(err);
          order.updatedAt = now();
          try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '同步成交失败后写盘失败'); }
          return { outcome: 'attention', reason: `EWY 挂单 ${clOrdId} 成交明细核对失败：${sanitizeErrorText(err)}` };
        }

        // 先同事务落盘成交增量、持仓与 bookedFilledSz/bookedFee（B-P0-1，防后续 L234 失败丢失实际成交账目）
        try {
          bookOrderFillDeltaInTx({
            order,
            job,
            bindingUid: resolved.uid,
            accountSource: resolved.source,
            posMode,
            initialEwyIndexPx: ewyIndexPxForInitial,
            updateJobCompletedQty: true,
          });
        } catch (err) {
          triggerLedgerBlocked(err, `EWY 挂单 ${clOrdId} 终态成交写盘失败`);
          return { outcome: 'attention', reason: `EWY 挂单终态写盘失败：${sanitizeErrorText(err)}` };
        }

        // L234 刚结清本单 orders-pending 独立预算有界核清（B-P0-3 / B-P1-1）
        const l234 = await withPhaseSignal(settleTimeoutMs, l234Signal =>
          verifyOrderSettledWithL234Barrier(resolved, order, posMode, l234Signal),
        );
        if (!l234.ok) {
          return { outcome: 'attention', reason: l234.reason };
        }
        if (memoryLedgerBlocked) {
          return { outcome: 'attention', reason: memoryLedgerBlockReason ?? '账本已锁定禁止续发新单' };
        }

        return {
          outcome: 'settled',
          order,
          filledSz: order.filledSz,
          avgPx: order.avgPx,
          fee: order.fee,
          postOnlyCanceled: detail.postOnlyCanceled,
          timedOut,
          stopped,
        };
      }

      // 仍在途：仅更新远端观测字段，绝不改动 bookedFilledSz / bookedFee（B-P0-1）
      order.status = detail.status;
      order.filledSz = detail.accFillSz;
      order.avgPx = detail.avgPx;
      order.fee = detail.fee;
      order.exchangeUpdatedAt = detail.uTime;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `更新挂单 ${clOrdId} 进度写盘失败`);
        return { outcome: 'attention', reason: `挂单进度写盘失败：${sanitizeErrorText(err)}` };
      }

      // 检查是否收到停止请求或超时 -> 使用独立撤单阶段有界信号发起撤单并等待终态（B-P0-3）
      if (stopRequested || engineStopping || now() >= deadline) {
        if (stopRequested || engineStopping) stopped = true;
        else timedOut = true;

        order.status = 'canceling';
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (dbErr) {
          // 写盘失败记 ledgerBlocked，但仍必须完成撤单避免活单遗留盘口
          triggerLedgerBlocked(dbErr, `撤单前写盘失败（${clOrdId}）`);
        }

        const cancelOutcome = await withPhaseSignal(settleTimeoutMs, async cancelSignal => {
          const cancelRes = await client.cancelOrder(
            resolved.credentials,
            { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
            {
              signal: cancelSignal,
              beforeSend: () => {
                resolved.assertStillValid();
              },
            },
          );

          if (cancelRes.kind === 'uncertain' || cancelRes.kind === 'rejected' || cancelRes.kind === 'not_sent') {
            try {
              const check = await client.queryOrder(
                resolved.credentials,
                { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
                cancelSignal,
              );
              if (check && check.terminal) {
                return { kind: 'terminal' as const, detail: check };
              }
            } catch {
              // ignore
            }
            return {
              kind: 'attention' as const,
              errorMessage: cancelRes.message,
              reason: `EWY 挂单 ${clOrdId} 撤单回执未决（${cancelRes.message}），转人工核单`,
            };
          }

          // 撤单已受理或已终态（51400）：有界轮询直到 terminal
          for (let poll = 0; poll < MAX_CANCEL_POLL_ATTEMPTS; poll++) {
            let check: OkxRemoteOrderDetail | null;
            try {
              check = await client.queryOrder(
                resolved.credentials,
                { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
                cancelSignal,
              );
            } catch (err) {
              return {
                kind: 'attention' as const,
                errorMessage: sanitizeErrorText(err),
                reason: `撤单后查单失败：${sanitizeErrorText(err)}`,
              };
            }
            if (check && check.terminal) {
              return { kind: 'terminal' as const, detail: check };
            }
            if (poll + 1 < MAX_CANCEL_POLL_ATTEMPTS) {
              await sleep(Math.min(200, pollIntervalMs), cancelSignal);
            }
          }
          return {
            kind: 'attention' as const,
            errorMessage: '撤单后多次轮询仍未达终态',
            reason: `EWY 挂单 ${clOrdId} 撤单后仍未达终态，转人工核单`,
          };
        });

        if (cancelOutcome.kind === 'attention') {
          order.status = 'uncertain';
          order.errorMessage = cancelOutcome.errorMessage;
          order.updatedAt = now();
          try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '撤单未收敛写盘失败'); }
          return { outcome: 'attention', reason: cancelOutcome.reason };
        }

        // 复用主循环终态处理逻辑（直接传递已核得的终态回报，避免额外查单）
        prefetchedDetail = cancelOutcome.detail;
        continue;
      }

      const waitMs = Math.min(pollIntervalMs, Math.max(1, deadline - now()));
      await sleep(waitMs, stopSignal);
    }
  }

  /**
   * 执行单笔限价 IOC 单（用于 KORU 对冲/平空、EWY 调仓或残腿修复），包含 non_ioc 防护与成交明细核清。
   */
  async function runSingleIocOrder(params: {
    resolved: ResolvedOkxAccount;
    job: OkxKoruJob;
    jobHex14: string;
    batchIndex: number;
    role: Exclude<OkxKoruOrderRole, 'mo' | 'mc'>;
    attempt: number;
    instId: OkxKoruInstId;
    side: 'buy' | 'sell';
    posMode: OkxPosMode;
    reduceOnly: boolean;
    px: string;
    sz: string;
    hedgedEwySz?: string;
    initialEwyIndexPx?: string;
  }): Promise<
    | { outcome: 'settled'; order: OkxKoruOrderRecord; filledSz: string; avgPx: string | null; fee: string }
    | { outcome: 'rejected'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'not_sent'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'attention'; reason: string }
  > {
    const {
      resolved,
      job,
      jobHex14,
      batchIndex,
      role,
      attempt,
      instId,
      side,
      posMode,
      reduceOnly,
      px,
      sz,
      hedgedEwySz = '0',
      initialEwyIndexPx,
    } = params;
    if (memoryLedgerBlocked) {
      return { outcome: 'attention', reason: memoryLedgerBlockReason ?? '账本已锁定禁止续发新单' };
    }
    const intent = instId === OKX_EWY_INST_ID
      ? (side === 'buy' ? 'open_long' : 'close_long')
      : (side === 'sell' ? 'open_short' : 'close_short');
    const posMapping = resolveOrderPosSide(posMode, intent);
    const clOrdId = formatOkxKoruClOrdId(jobHex14, role, batchIndex, attempt);
    const ts = now();
    const order: OkxKoruOrderRecord = {
      clOrdId,
      jobId: job.id,
      batchIndex,
      role,
      instId,
      side,
      posSide: posMapping.posSide,
      ordType: 'ioc',
      reduceOnly,
      requestedPx: px,
      requestedSz: sz,
      remoteOrdId: null,
      status: 'prepared',
      filledSz: '0',
      bookedFilledSz: '0',
      bookedFee: '0',
      hedgedEwySz,
      avgPx: null,
      fee: '0',
      cancelSource: null,
      errorCode: null,
      errorMessage: null,
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: null,
      exchangeUpdatedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };

    job.orders.push(order);
    job.updatedAt = ts;
    try {
      store.persistOrderIntent(job, order);
    } catch (err) {
      job.orders.pop();
      return { outcome: 'not_sent', order, message: `IOC 发单前落盘意图失败：${sanitizeErrorText(err)}` };
    }

    order.status = 'sending';
    order.sentAt = now();
    order.updatedAt = order.sentAt;
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      order.status = 'not_sent';
      order.sentAt = null;
      order.errorMessage = `IOC 发单前更新状态失败：${sanitizeErrorText(err)}`;
      order.updatedAt = now();
      return { outcome: 'not_sent', order, message: order.errorMessage };
    }

    const placeRes = await withPhaseSignal(settleTimeoutMs, placeSignal =>
      client.placeOrder(
        resolved.credentials,
        {
          instId,
          clOrdId,
          side,
          posMode,
          posSide: posMapping.posSide,
          ordType: 'ioc',
          px,
          sz,
          reduceOnly,
        },
        {
          signal: placeSignal,
          beforeSend: () => {
            resolved.assertStillValid();
            options.assertWriter?.();
          },
        },
      ),
    );

    if (placeRes.kind === 'not_sent') {
      order.status = 'not_sent';
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch { /* ignore */ }
      return { outcome: 'not_sent', order, message: placeRes.message };
    }

    if (placeRes.kind === 'rejected') {
      order.status = 'rejected';
      order.errorCode = placeRes.code;
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `记录被拒 IOC 订单 ${clOrdId} 失败`);
        return { outcome: 'attention', reason: `记录被拒 IOC 订单写盘失败：${sanitizeErrorText(err)}` };
      }
      return { outcome: 'rejected', order, message: placeRes.message };
    }

    if (placeRes.kind === 'uncertain') {
      order.status = 'uncertain';
      order.errorCode = placeRes.code ?? null;
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `记录未决 IOC 订单 ${clOrdId} 失败`);
      }
      return { outcome: 'attention', reason: `${instId} 限价 IOC 下单回执不确定（${placeRes.message}），禁止重发，请按 clOrdId=${clOrdId} 核单` };
    }

    order.remoteOrdId = placeRes.ordId;
    order.status = 'working';
    order.updatedAt = now();
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      triggerLedgerBlocked(err, `IOC 订单 ${clOrdId} 受理后写盘失败`);
      return { outcome: 'attention', reason: `IOC 订单受理后写盘失败：${sanitizeErrorText(err)}` };
    }

    // 查单核实 IOC 终态（若异常处于 live 非终态，立即撤单并按 non_ioc 转 attention）
    let detail: OkxRemoteOrderDetail | null = null;
    try {
      detail = await withPhaseSignal(settleTimeoutMs, querySignal =>
        client.queryOrder(
          resolved.credentials,
          { instId, ordId: placeRes.ordId, clOrdId },
          querySignal,
        ),
      );
    } catch (err) {
      order.status = 'uncertain';
      order.errorMessage = sanitizeErrorText(err);
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'IOC 查单异常写盘失败'); }
      return { outcome: 'attention', reason: `${instId} IOC 订单 ${clOrdId} 查单异常：${sanitizeErrorText(err)}` };
    }

    if (detail === null) {
      order.status = 'uncertain';
      order.errorMessage = 'IOC 受理后查单返回 51603';
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'IOC 51603 写盘失败'); }
      return { outcome: 'attention', reason: `${instId} IOC 订单 ${clOrdId} 受理后查无记录（51603），转人工核单` };
    }

    if (!detail.terminal) {
      // IOC 异常处于非终态（live / partially_filled）：独立预算撤单（含 L207 beforeSend）并按 non_ioc 转 attention
      await withPhaseSignal(settleTimeoutMs, cancelSignal =>
        client.cancelOrder(
          resolved.credentials,
          { instId, ordId: placeRes.ordId, clOrdId },
          {
            signal: cancelSignal,
            beforeSend: () => {
              resolved.assertStillValid();
            },
          },
        ),
      );
      let afterCancel: OkxRemoteOrderDetail | null = null;
      let synced = false;
      try {
        afterCancel = await withPhaseSignal(settleTimeoutMs, querySignal =>
          client.queryOrder(
            resolved.credentials,
            { instId, ordId: placeRes.ordId, clOrdId },
            querySignal,
          ),
        );
        if (afterCancel) {
          await withPhaseSignal(settleTimeoutMs, fillsSignal =>
            syncOrderDetailAndFills(resolved, order, afterCancel!, fillsSignal),
          );
          synced = true;
        }
      } catch (err) {
        // 查单或成交明细同步失败：重置为 uncertain 并落盘，禁止以空成交写入终态导致后续 reconcile 漏单（RB2-P0-1）
        order.status = 'uncertain';
        order.errorMessage = sanitizeErrorText(err);
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (dbErr) {
          triggerLedgerBlocked(dbErr, `IOC 异常撤单同步失败后写盘失败（${clOrdId}）`);
        }
      }
      if (synced) {
        try {
          bookOrderFillDeltaInTx({
            order,
            job,
            bindingUid: resolved.uid,
            accountSource: resolved.source,
            posMode,
            initialEwyIndexPx,
            updateJobCompletedQty: true,
          });
        } catch (dbErr) {
          triggerLedgerBlocked(dbErr, `IOC 异常撤单后成交写盘失败（${clOrdId}）`);
        }
      } else if (!afterCancel && order.status !== 'uncertain') {
        order.status = 'uncertain';
        order.errorMessage = 'IOC 异常撤单后查单返回 51603';
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (dbErr) {
          triggerLedgerBlocked(dbErr, `IOC 异常撤单后 51603 写盘失败（${clOrdId}）`);
        }
      }
      return {
        outcome: 'attention',
        reason: `${instId} IOC 订单 ${clOrdId} 异常返回非终态（state=${detail.state}，non_ioc），已尝试撤单并停发续批，转人工核单`,
      };
    }

    try {
      await withPhaseSignal(settleTimeoutMs, fillsSignal =>
        syncOrderDetailAndFills(resolved, order, detail!, fillsSignal),
      );
    } catch (err) {
      order.status = 'uncertain';
      order.errorMessage = sanitizeErrorText(err);
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'IOC 同步成交写盘失败'); }
      return { outcome: 'attention', reason: `${instId} IOC 订单 ${clOrdId} 成交明细核对失败：${sanitizeErrorText(err)}` };
    }

    if (detail.nonIocCanceled && isZero(order.filledSz)) {
      order.errorMessage = `非 IOC 原因撤单（cancelSource=${detail.cancelSource ?? detail.state}，non_ioc）`;
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'non_ioc 写盘失败'); }
      return {
        outcome: 'attention',
        reason: `${instId} IOC 订单 ${clOrdId} 因非 IOC 原因被撤（non_ioc，cancelSource=${detail.cancelSource ?? detail.state}），停发续批转人工核单`,
      };
    }

    try {
      bookOrderFillDeltaInTx({
        order,
        job,
        bindingUid: resolved.uid,
        accountSource: resolved.source,
        posMode,
        initialEwyIndexPx,
        updateJobCompletedQty: true,
      });
    } catch (err) {
      triggerLedgerBlocked(err, `IOC 订单 ${clOrdId} 成交写盘失败`);
      return { outcome: 'attention', reason: `IOC 成交写盘失败：${sanitizeErrorText(err)}` };
    }
    if (memoryLedgerBlocked) {
      return { outcome: 'attention', reason: memoryLedgerBlockReason ?? '账本已锁定禁止续发新单' };
    }

    return {
      outcome: 'settled',
      order,
      filledSz: order.filledSz,
      avgPx: order.avgPx,
      fee: order.fee,
    };
  }

  /** 对冲前获取双腿新鲜指数价与新鲜盘口（最多短重试 3 次，缺新鲜指数价 fail-closed，绝不降级 mid/markPrice）。 */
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

  /** 评估收盘调仓方向、偏离、远端核对与非对称 L084 护栏（供手动预览、手动执行与自动调仓共用）。 */
  async function evaluateRebalancePlan(params: {
    config: OkxKoruConfig;
    ledger: OkxKoruLedgerState;
    resolved: ResolvedOkxAccount;
    signal: AbortSignal;
    auto: boolean;
  }): Promise<
    | {
        ok: true;
        nyDate: string;
        direction: 'add_long_ewy' | 'reduce_long_ewy';
        posMode: OkxPosMode;
        ewyIndexPx: string;
        koruIndexPx: string;
        targetEwyIndexNotionalUsd: number;
        currentEwyIndexNotionalUsd: number;
        deltaEwyUsd: number;
        deltaEwyQty: string;
        plannedSlices: number;
        limitPx: string;
        cappedByGuard: boolean;
        guardNotes: string[];
        warnings: string[];
        ewySpecLotSz: string;
        ewySpecMinSz: string;
        ewySpecTickSz: string;
      }
    | {
        ok: false;
        outcome: OkxKoruRebalanceOutcome;
        status: number;
        code: string;
        message: string;
        markAttention?: boolean;
      }
  > {
    const { config, ledger, resolved, signal, auto } = params;
    const pos = ledger.position;
    if (pos.status !== 'open' || isZero(pos.koruQty)) {
      return { ok: false, outcome: 'skipped_hold', status: 409, code: 'no_open_position', message: '当前无活跃 KORU/EWY 持仓，无法调仓' };
    }

    await refreshMarketInternal(signal);
    const t = now();
    const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
    const metrics = computeOkxKoruMetrics({ config, ewy: latestEwy, koru: latestKoru, position: pos, now: t });
    const nyDate = metrics.nyClose.nyDate;

    if (!freshness.indexFresh || !latestEwy.indexPrice || !latestKoru.indexPrice || !latestEwy.bestBid || !latestEwy.bestAsk) {
      return {
        ok: false,
        outcome: 'skipped_index',
        status: 409,
        code: 'index_stale',
        message: freshness.staleReason ?? '双腿新鲜指数价或盘口不可用，拒绝调仓',
      };
    }

    if (auto && metrics.pastCutoff) {
      return {
        ok: false,
        outcome: 'skipped_cutoff',
        status: 409,
        code: 'past_cutoff',
        message: '已过 2026-12-29 09:00 UTC+8 除息切价时刻，自动调仓已门控关闭',
      };
    }

    const advice = metrics.rebalanceAdvice;
    if (advice.action === 'hold' || advice.action === 'no_position') {
      return { ok: false, outcome: 'skipped_hold', status: 409, code: 'rebalance_hold', message: advice.reason };
    }
    if (advice.action === 'past_cutoff') {
      return { ok: false, outcome: 'skipped_cutoff', status: 409, code: 'past_cutoff', message: advice.reason };
    }
    if (advice.action === 'index_unavailable') {
      return { ok: false, outcome: 'skipped_index', status: 409, code: 'index_stale', message: advice.reason };
    }

    const direction = advice.action; // 'add_long_ewy' | 'reduce_long_ewy'
    const ewyIdx = latestEwy.indexPrice;
    const koruIdx = latestKoru.indexPrice;
    const ewyLotSz = latestEwy.spec?.lotSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].lotSz;
    const ewyMinSz = latestEwy.spec?.minSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].minSz;
    const ewyTickSz = latestEwy.spec?.tickSz ?? OKX_KORU_VERIFIED_SPECS[OKX_EWY_INST_ID].tickSz;

    // 核对远端实仓与本地台账差异
    let remote;
    try {
      remote = await preflightRemoteState(resolved, signal, {
        allowRemotePosition: true,
        expectedUid: pos.bindingUid,
      });
    } catch (err) {
      const code = err instanceof ContractError ? err.code : 'remote_read_failed';
      return {
        ok: false,
        outcome: code === 'foreign_open_order' ? 'attention' : 'failed',
        status: err instanceof ContractError ? err.status : 502,
        code,
        message: sanitizeErrorText(err),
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
        outcome: 'blocked_mismatch',
        status: 409,
        code: 'position_mismatch',
        message: `远端实仓与本地台账差异超限（EWY 偏离 ${round2(ewyDiffPct)}%，KORU 偏离 ${round2(koruDiffPct)}%，容差 ${config.rebalanceMismatchTolerancePct}%），已转待核对不自动下单`,
        markAttention: true,
      };
    }

    const targetUsd = advice.targetEwyIndexNotionalUsd!;
    const currentUsd = advice.currentEwyIndexNotionalUsd!;
    let plannedAbsUsd = Math.abs(advice.deltaEwyUsd!);
    let cappedByGuard = false;
    const guardNotes: string[] = [];
    const warnings: string[] = [];

    if (direction === 'add_long_ewy') {
      // 加多受切价、名义上限、初始倍数、可用保证金、贴水兑现、日化资金费与 L205 全套护栏约束
      if (metrics.pastCutoff) {
        return { ok: false, outcome: 'skipped_cutoff', status: 409, code: 'past_cutoff', message: '已过 2026-12-29 09:00 UTC+8 切价时刻，禁止加多调仓' };
      }
      const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL], 'rebalance') ?? [];
      if (conflicts.length > 0) {
        return {
          ok: false,
          outcome: 'blocked_l205',
          status: 409,
          code: 'l205_conflict',
          message: `L205 跨模块冲突阻断 EWY 加多调仓：${conflicts.join('、')}`,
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
            outcome: 'blocked_cap',
            status: 409,
            code: 'rebalance_blocked_cap',
            message: `当前 EWY 名义额 $${round2(currentUsd)} 已达加多封顶 $${round2(effectiveCap)}`,
          };
        }
        if (plannedAbsUsd > headroom) {
          plannedAbsUsd = headroom;
          cappedByGuard = true;
          guardNotes.push(`受 EWY 上限 $${round2(effectiveCap)} 限制，本轮裁剪至 $${round2(plannedAbsUsd)}`);
        }
      }

      // 可用保证金底线
      const bal = await client.readBalance(resolved.credentials, signal);
      latestBalance = {
        equityUsd: bal.equityUsd,
        availUsdt: bal.availUsdt,
        ewyLeverage: latestBalance?.ewyLeverage ?? null,
        koruLeverage: latestBalance?.koruLeverage ?? null,
        fetchedAt: now(),
      };
      const availNum = bal.availUsdt !== null ? Number(bal.availUsdt) : null;
      if (availNum === null || !Number.isFinite(availNum) || availNum < config.rebalanceMinAvailableMarginUsd) {
        return {
          ok: false,
          outcome: 'blocked_margin',
          status: 409,
          code: 'rebalance_blocked_margin',
          message: `OKX 全仓可用 USDT（${bal.availUsdt ?? '未知'}）低于底线 $${config.rebalanceMinAvailableMarginUsd}，暂停加多调仓`,
        };
      }

      // 日化合成资金费护栏（与 exdiv-arb/executor.ts 一致：自动调仓硬拦，手动预览警示）
      if (
        config.rebalancePauseAddAboveDailyFundingBp > 0
        && metrics.dailyNetFundingKoruBp !== null
        && metrics.dailyNetFundingKoruBp >= config.rebalancePauseAddAboveDailyFundingBp
      ) {
        const msg = `组合日化净资金费 ${metrics.dailyNetFundingKoruBp} bp 已达阈值 ${config.rebalancePauseAddAboveDailyFundingBp} bp，暂停加多调仓`;
        if (auto) {
          return {
            ok: false,
            outcome: 'blocked_funding',
            status: 409,
            code: 'rebalance_blocked_funding',
            message: msg,
          };
        }
        warnings.push(msg);
      }

      // 贴水兑现进度护栏（仅在外部提供新鲜 KORU.csv 穿透估值时生效，避免无穿透估值时误拦）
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
              outcome: 'blocked_discount',
              status: 409,
              code: 'rebalance_blocked_discount',
              message: msg,
            };
          }
          warnings.push(msg);
        }
      }
    } else {
      // L084：减多豁免开仓上限/贴水/资金费/切价阻断
      guardNotes.push('减多方向按 L084 豁免名义上限、贴水、资金费与切价门控');
      if (metrics.pastCutoff) {
        warnings.push('已过 2026-12-29 09:00 UTC+8 切价时刻，仅放行只减仓调仓（L084）');
      }
    }

    // 单轮总金额封顶：maxOrderNotionalUsd * maxSlicesPerRound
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
        outcome: 'skipped_hold',
        status: 409,
        code: 'rebalance_qty_too_small',
        message: `折算待调 EWY 股数 ${deltaQty} 小于最小下单量 ${ewyMinSz}`,
      };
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
      nyDate,
      direction,
      posMode: remote.posMode,
      ewyIndexPx: ewyIdx,
      koruIndexPx: koruIdx,
      targetEwyIndexNotionalUsd: targetUsd,
      currentEwyIndexNotionalUsd: currentUsd,
      deltaEwyUsd: direction === 'add_long_ewy' ? finalAbsUsd : -finalAbsUsd,
      deltaEwyQty: deltaQty,
      plannedSlices,
      limitPx,
      cappedByGuard,
      guardNotes,
      warnings,
      ewySpecLotSz: ewyLotSz,
      ewySpecMinSz: ewyMinSz,
      ewySpecTickSz: ewyTickSz,
    };
  }

  /** 执行单腿 EWY 收盘调仓核心流程（供手动确认执行与自动调仓共用）。 */
  async function runRebalanceExecution(params: {
    requestId: string;
    subject: string;
    payloadHash: string | null;
    auto: boolean;
    nyDate: string;
    direction: 'add_long_ewy' | 'reduce_long_ewy';
    posMode: OkxPosMode;
    ewyIndexPx: string;
    koruIndexPx: string;
    deltaEwyQty: string;
    plannedSlices: number;
    cappedByGuard: boolean;
    ordType: 'ioc' | 'post_only';
    ewySpecLotSz: string;
    ewySpecMinSz: string;
    ewySpecTickSz: string;
    resolved: ResolvedOkxAccount;
    config: OkxKoruConfig;
    expectedPositionRevision: number;
    expectedConfigRevision?: number;
    recordTradeRequest: boolean;
  }): Promise<{ job: OkxKoruJob; position: OkxKoruPosition; outcome: OkxKoruRebalanceOutcome } | null> {
    const {
      requestId,
      subject,
      payloadHash,
      auto,
      nyDate,
      direction,
      posMode,
      ewyIndexPx,
      koruIndexPx,
      deltaEwyQty,
      plannedSlices,
      cappedByGuard,
      ordType,
      ewySpecLotSz,
      ewySpecMinSz,
      ewySpecTickSz,
      resolved,
      config,
      expectedPositionRevision,
      expectedConfigRevision,
      recordTradeRequest,
    } = params;

    const uidLock = await accounts.acquireUidLock(resolved.uid);
    const quotaReleases: (() => void)[] = [];
    let jobActivated = false;

    try {
      // B-P1-2：拿锁后立即在 try/finally 内复核全部状态、修订号、自动开关与 L205 冲突，任何变化立即中止且零发单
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
      if (initialLedger.position.status !== 'open' || isZero(initialLedger.position.koruQty)) {
        if (auto) return null;
        throw new ContractError(409, 'no_open_position', '调仓前持仓已平仓或进入非 open 状态，中止调仓且零发单');
      }
      if (initialLedger.position.revision !== expectedPositionRevision) {
        if (auto) return null;
        throw new ContractError(409, 'preview_stale', '调仓规划期间持仓版本已变更，中止调仓且零发单');
      }
      if (initialLedger.position.bindingUid && initialLedger.position.bindingUid !== resolved.uid) {
        if (auto) return null;
        throw new ContractError(409, 'uid_mismatch', '账户 UID 与持仓归属不一致，中止调仓');
      }
      if (latestConfig.accountSource !== resolved.source) {
        if (auto) return null;
        throw new ContractError(409, 'preview_stale', 'OKX 账户来源已切换，中止调仓');
      }
      if (auto) {
        if (!latestConfig.autoRebalanceEnabled || latestConfig.revision !== config.revision) {
          return null;
        }
        if (initialLedger.rebalanceState.lastAutoNyDate === nyDate) {
          return null;
        }
      } else if (expectedConfigRevision !== undefined && latestConfig.revision !== expectedConfigRevision) {
        throw new ContractError(409, 'preview_stale', '调仓规划期间配置已变更，请重新预演');
      }

      const l205Action = direction === 'add_long_ewy' ? 'rebalance' : 'close';
      const l205Conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL], l205Action) ?? [];
      if (l205Conflicts.length > 0) {
        const msg = `L205 跨模块冲突阻断 EWY 调仓：${l205Conflicts.join('、')}`;
        if (auto) {
          initialLedger.rebalanceState = {
            ...initialLedger.rebalanceState,
            lastRunAt: now(),
            lastOutcome: 'blocked_l205',
            lastMessage: msg,
          };
          initialLedger.updatedAt = now();
          try { store.saveLedgerState(initialLedger); } catch { /* ignore */ }
          return null;
        }
        throw new ContractError(409, 'l205_conflict', msg);
      }

      const jobHex14 = randomBytes(7).toString('hex');
      const jobId = `okj-${jobHex14}`;
      const startTs = now();

      const job: OkxKoruJob = {
        id: jobId,
        requestId,
        action: 'rebalance',
        status: 'running',
        bindingUid: resolved.uid,
        totalTargetEwyQty: deltaEwyQty,
        completedEwyQty: '0',
        completedKoruQty: '0',
        plannedSlices,
        completedSlices: 0,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: `${auto ? '自动' : '手动'} EWY 单腿调仓（${direction === 'add_long_ewy' ? '加多' : '减多'} ${deltaEwyQty} 股）`,
        rebalanceStart: {
          nyDate,
          direction,
          startEwyQty: initialLedger.position.ewyQty,
          startEwyAvgPx: initialLedger.position.ewyAvgPx,
          startKoruQty: initialLedger.position.koruQty,
          targetDeltaEwyQty: deltaEwyQty,
          ewyIndexPx,
          koruIndexPx,
          auto,
        },
        orders: [],
        createdAt: startTs,
        updatedAt: startTs,
        finishedAt: null,
      };

      const stopController = new AbortController();

      if (direction === 'add_long_ewy' && options.checkL205Quota) {
        const rel = options.checkL205Quota({
          venue: 'okx',
          accountKey: `okx:${resolved.uid}`,
          symbol: OKX_EWY_SYMBOL,
          action: 'rebalance_add',
          additionalNotionalUsd: round2(Number(deltaEwyQty) * Number(ewyIndexPx)),
        });
        if (typeof rel === 'function') quotaReleases.push(rel);
      }

      store.transaction(() => {
        store.upsertJob(job);
        const ledger = store.getLedgerState();
        if (auto) {
          ledger.rebalanceState.lastAutoNyDate = nyDate;
          ledger.rebalanceState.lastRunAt = startTs;
          ledger.rebalanceState.lastJobId = job.id;
          ledger.updatedAt = startTs;
          store.saveLedgerState(ledger);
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
            responseJson: JSON.stringify({ job: maskJobForView(job), position: maskPositionForView(ledger.position) }),
            acceptedAt: startTs,
          });
        }
      });

      activeJob = job;
      activeStopController = stopController;
      stopRequested = false;
      jobActivated = true;

      const side: 'buy' | 'sell' = direction === 'add_long_ewy' ? 'buy' : 'sell';
      const reduceOnly = direction === 'reduce_long_ewy';
      let remaining = deltaEwyQty;
      let outcome: OkxKoruRebalanceOutcome = cappedByGuard ? 'partial_capped' : 'completed';

      for (let slice = 0; slice < plannedSlices; slice++) {
        if (cmp(remaining, ewySpecMinSz) < 0) break;
        if (stopRequested || engineStopping) {
          outcome = 'partial_stopped';
          break;
        }
        if (slice > 0 && config.sliceIntervalSec > 0) {
          await sleep(config.sliceIntervalSec * 1_000, stopController.signal);
          if (stopRequested || engineStopping) {
            outcome = 'partial_stopped';
            break;
          }
        }

        try {
          await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
        } catch (err) {
          if (stopRequested || engineStopping) {
            outcome = 'partial_stopped';
          } else {
            outcome = 'failed';
            job.errorMessage = `调仓途中行情刷新失败：${sanitizeErrorText(err)}`;
          }
          break;
        }
        const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
        const refPx = side === 'buy' ? latestEwy.bestAsk : latestEwy.bestBid;
        const makerPxCandidate = side === 'buy' ? latestEwy.bestBid : latestEwy.bestAsk;
        const marketReady = direction === 'add_long_ewy'
          ? (f.fresh && f.indexFresh && Boolean(refPx) && (ordType !== 'post_only' || Boolean(makerPxCandidate)))
          : (f.bookFresh && Boolean(refPx) && (ordType !== 'post_only' || Boolean(makerPxCandidate)));
        if (!marketReady || !refPx) {
          outcome = 'failed';
          job.errorMessage = f.staleReason ?? '调仓途中盘口或指数价不新鲜，停止剩余分片';
          break;
        }
        const maxSliceQty = divFloorToStep(
          numberToDecimal(config.rebalanceMaxOrderNotionalUsd),
          refPx,
          ewySpecLotSz,
        );
        const sliceQty = computeBoundedSliceQty(remaining, maxSliceQty, ewySpecMinSz, ewySpecLotSz);
        if (cmp(sliceQty, ewySpecMinSz) < 0) break;

        if (ordType === 'post_only') {
          const makerPx = makerPxCandidate!;
          const res = await runSinglePostOnlyOrder({
            resolved,
            job,
            jobHex14,
            batchIndex: slice,
            role: 'rb',
            attempt: 0,
            side,
            posMode,
            reduceOnly,
            px: makerPx,
            sz: sliceQty,
            makerOrderTimeoutMs: config.makerOrderTimeoutMs,
            stopSignal: stopController.signal,
          });
          if (res.outcome === 'attention') {
            if (memoryLedgerBlocked) {
              throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? res.reason);
            }
            const pos = markJobAndPositionAttention(job, res.reason, 'rebalance');
            try {
              const ledger = store.getLedgerState();
              ledger.rebalanceState = {
                lastAutoNyDate: nyDate,
                lastRunAt: now(),
                lastOutcome: 'attention',
                lastMessage: res.reason,
                lastJobId: job.id,
              };
              store.saveLedgerState(ledger);
            } catch (dbErr) {
              triggerLedgerBlocked(dbErr, '调仓转 attention 后记录调仓态失败');
            }
            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(pos);
            if (recordTradeRequest) {
              try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
            }
            return { job: maskedJob, position: maskedPos, outcome: 'attention' };
          }
          if (res.outcome === 'settled') {
            remaining = cmp(remaining, res.filledSz) > 0 ? sub(remaining, res.filledSz) : '0';
          } else {
            outcome = 'partial_stopped';
            job.errorMessage = res.message;
            break;
          }
        } else {
          const iocPx = computeIocLimitPx(side, refPx, config.slippageBp, ewySpecTickSz);
          const res = await runSingleIocOrder({
            resolved,
            job,
            jobHex14,
            batchIndex: slice,
            role: 'rb',
            attempt: 0,
            instId: OKX_EWY_INST_ID,
            side,
            posMode,
            reduceOnly,
            px: iocPx,
            sz: sliceQty,
          });
          if (res.outcome === 'attention') {
            if (memoryLedgerBlocked) {
              throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? res.reason);
            }
            // 遇 uncertain / non_ioc：立即停发并锁定当日 nyDate
            const pos = markJobAndPositionAttention(job, res.reason, 'rebalance');
            try {
              const ledger = store.getLedgerState();
              ledger.rebalanceState = {
                lastAutoNyDate: nyDate,
                lastRunAt: now(),
                lastOutcome: 'attention',
                lastMessage: res.reason,
                lastJobId: job.id,
              };
              store.saveLedgerState(ledger);
            } catch (dbErr) {
              triggerLedgerBlocked(dbErr, '调仓转 attention 后记录调仓态失败');
            }
            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(pos);
            if (recordTradeRequest) {
              try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
            }
            return { job: maskedJob, position: maskedPos, outcome: 'attention' };
          }
          if (res.outcome === 'settled') {
            remaining = cmp(remaining, res.filledSz) > 0 ? sub(remaining, res.filledSz) : '0';
          } else {
            outcome = 'partial_stopped';
            job.errorMessage = res.message;
            break;
          }
        }

        job.completedSlices++;
        job.updatedAt = now();
        commitOrBlockLedger(() => store.upsertJob(job), '调仓批次进度写盘失败');
      }

      const endTs = now();
      if (job.status === 'running' || job.status === 'stopping') {
        job.status = stopRequested || engineStopping ? 'stopped' : outcome === 'failed' ? 'failed' : 'completed';
        job.finishedAt = endTs;
        job.updatedAt = endTs;
        job.summary = `${auto ? '自动' : '手动'}调仓结束（${outcome}），已完成 EWY ${job.completedEwyQty}/${deltaEwyQty} 股`;
      }

      const ledger = store.getLedgerState();
      ledger.rebalanceState = {
        lastAutoNyDate: auto ? nyDate : ledger.rebalanceState.lastAutoNyDate,
        lastRunAt: endTs,
        lastOutcome: outcome,
        lastMessage: job.summary,
        lastJobId: job.id,
      };
      ledger.updatedAt = endTs;
      const maskedJob = maskJobForView(job);
      const maskedPos = maskPositionForView(ledger.position);
      commitOrBlockLedger(() => {
        store.transaction(() => {
          store.upsertJob(job);
          store.saveLedgerState(ledger);
          if (recordTradeRequest) {
            store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
          }
        });
      }, '调仓完成终态写盘失败');

      if (!isZero(job.completedEwyQty)) {
        emitAlert(
          `okx-koru-rb:${job.id}`,
          'exdiv-arb-progress',
          `okx-koru:rb:${job.id}`,
          `【除息 OKX 原生调仓】${job.summary}`,
        );
      }

      return { job: maskedJob, position: maskedPos, outcome };
    } finally {
      if (jobActivated) {
        activeJob = null;
        activeStopController = null;
        stopRequested = false;
      }
      for (const rel of quotaReleases) {
        try { rel(); } catch { /* ignore */ }
      }
      uidLock.release();
    }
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
      const resolved = accounts.tryResolve(config.accountSource);
      if (resolved) {
        await refreshAccountSummaryBestEffort(resolved, signal);
      }
      return buildStateView();
    },

    async evaluateAutoRebalance(signal: AbortSignal): Promise<void> {
      flushPendingAlerts();
      const config = store.getConfig();
      if (!config.autoRebalanceEnabled) return;
      if (isLedgerBlocked().blocked || activeJob !== null || engineStopping) return;

      const ledger = store.getLedgerState();
      if (ledger.position.status !== 'open' || isZero(ledger.position.koruQty)) return;

      const t = now();
      const cutoffUtcMs = computeNyCutoffUtcMs(OKX_KORU_EX_DATE);
      if (t >= cutoffUtcMs) {
        if (ledger.rebalanceState.lastOutcome !== 'skipped_cutoff') {
          ledger.rebalanceState = {
            ...ledger.rebalanceState,
            lastRunAt: t,
            lastOutcome: 'skipped_cutoff',
            lastMessage: '已过 2026-12-29 09:00 UTC+8 切价时刻，自动调仓跳过',
          };
          ledger.updatedAt = t;
          store.saveLedgerState(ledger);
        }
        return;
      }

      const preMetrics = computeOkxKoruMetrics({
        config,
        ewy: latestEwy,
        koru: latestKoru,
        position: ledger.position,
        now: t,
      });
      const nyDate = preMetrics.nyClose.nyDate;
      if (!preMetrics.nyClose.inRebalanceWindow) return;
      if (ledger.rebalanceState.lastAutoNyDate === nyDate) return;

      const resolved = accounts.tryResolve(config.accountSource);
      if (!resolved) return;

      const expectedPositionRevision = ledger.position.revision;
      const plan = await evaluateRebalancePlan({
        config,
        ledger,
        resolved,
        signal,
        auto: true,
      });

      if (!plan.ok) {
        const curLedger = store.getLedgerState();
        // 仅当持仓未在异步规划期间发生变更（如已被手动平仓）时才落盘调仓结果/attention
        if (curLedger.position.revision !== expectedPositionRevision || curLedger.position.status !== 'open') {
          return;
        }
        curLedger.rebalanceState = {
          ...curLedger.rebalanceState,
          lastRunAt: now(),
          lastOutcome: plan.outcome,
          lastMessage: plan.message,
        };
        if (plan.markAttention) {
          curLedger.position.status = 'attention';
          curLedger.position.attentionReason = plan.message;
          curLedger.position.revision++;
          curLedger.position.updatedAt = now();
          curLedger.rebalanceState.lastAutoNyDate = nyDate;
        }
        curLedger.updatedAt = now();
        store.saveLedgerState(curLedger);
        if (plan.markAttention) {
          emitAlert(
            `okx-koru-rb-mismatch:${nyDate}`,
            'exdiv-arb-fault',
            `okx-koru:rb-mismatch:${nyDate}`,
            `【除息 OKX 原生故障】自动收盘调仓前核对实仓失配，已转 attention 停止下单：${plan.message}`,
          );
        }
        return;
      }

      const autoReqId = `auto-rb-${nyDate}-${randomUUID().slice(0, 8)}`;
      await trackTask(
        runRebalanceExecution({
          requestId: autoReqId,
          subject: 'auto-rebalance',
          payloadHash: null,
          auto: true,
          nyDate: plan.nyDate,
          direction: plan.direction,
          posMode: plan.posMode,
          ewyIndexPx: plan.ewyIndexPx,
          koruIndexPx: plan.koruIndexPx,
          deltaEwyQty: plan.deltaEwyQty,
          plannedSlices: plan.plannedSlices,
          cappedByGuard: plan.cappedByGuard,
          ordType: 'ioc',
          ewySpecLotSz: plan.ewySpecLotSz,
          ewySpecMinSz: plan.ewySpecMinSz,
          ewySpecTickSz: plan.ewySpecTickSz,
          resolved,
          config,
          expectedPositionRevision,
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
      const view = await accounts.saveDedicated(body, signal);
      latestPosMode = view.posMode;
      const config = store.getConfig();
      return accounts.view(config.accountSource, {
        posMode: config.accountSource === 'dedicated' ? view.posMode : latestPosMode,
        balance: latestBalance,
      });
    },

    resetDedicatedAccount(): OkxKoruAccountView {
      const config = store.getConfig();
      const view = accounts.resetDedicated(config.accountSource);
      if (config.accountSource === 'dedicated') {
        latestPosMode = null;
        latestBalance = null;
      }
      return view;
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
      if (ledger.position.status === 'attention') {
        throw new ContractError(409, 'position_attention', `当前持仓处于待核对（attention）状态，禁止新开仓：${ledger.position.attentionReason ?? ''}`);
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

      const resolved = accounts.resolve(config.accountSource);
      const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'open') ?? [];
      if (conflicts.length > 0) {
        throw new ContractError(409, 'l205_conflict', `同 OKX UID 存在跨模块合约占用冲突：${conflicts.join('、')}`);
      }

      const [acctCfg, bal, lev] = await Promise.all([
        client.readAccountConfig(resolved.credentials, signal),
        client.readBalance(resolved.credentials, signal),
        client.readLeverageInfo(resolved.credentials, signal),
      ]);
      if (acctCfg.uid !== resolved.uid) {
        throw new ContractError(409, 'uid_mismatch', 'OKX 实盘返回 UID 与已配置账户不一致');
      }
      latestPosMode = acctCfg.posMode;
      latestBalance = {
        equityUsd: bal.equityUsd,
        availUsdt: bal.availUsdt,
        ewyLeverage: lev.ewyLeverage,
        koruLeverage: lev.koruLeverage,
        fetchedAt: now(),
      };

      const ewyTargetNotionalUsd = round2(totalNotionalUsd * 0.75);
      const koruTargetNotionalUsd = round2(totalNotionalUsd * 0.25);

      if (ewyTargetNotionalUsd > Number(latestEwy.spec.maxLmtAmt) || koruTargetNotionalUsd > Number(latestKoru.spec.maxLmtAmt)) {
        throw new ContractError(400, 'exceeds_max_lmt_amt', '目标名义额超过 OKX 单笔限价名义上限 maxLmtAmt');
      }

      const ewyTotalQty = divFloorToStep(numberToDecimal(ewyTargetNotionalUsd), latestEwy.bestBid, latestEwy.spec.lotSz);
      if (cmp(ewyTotalQty, latestEwy.spec.minSz) < 0) {
        throw new ContractError(400, 'qty_below_min', `折算 EWY 目标股数 ${ewyTotalQty} 小于最小下单量 ${latestEwy.spec.minSz}`);
      }
      const koruEstTotalQty = computeKoruHedgeQty(ewyTotalQty, latestEwy.indexPrice, latestKoru.indexPrice, latestKoru.spec.lotSz);
      if (cmp(koruEstTotalQty, latestKoru.spec.minSz) < 0) {
        throw new ContractError(400, 'qty_below_min', `折算 KORU 对冲张数 ${koruEstTotalQty} 小于最小下单量 ${latestKoru.spec.minSz}`);
      }

      const plannedSlices = Math.max(1, Math.ceil(ewyTargetNotionalUsd / sliceEwyNotionalUsd));
      if (plannedSlices > MAX_PLANNED_SLICES) {
        throw new ContractError(
          400,
          'too_many_slices',
          `预计分批数 ${plannedSlices} 超过上限 ${MAX_PLANNED_SLICES}，请调大单批 EWY 名义上限`,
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

      const estRoundTripFeeUsd = round2(totalNotionalUsd * (metrics.roundTripFeeTotalBp / 10_000));
      const ewyLevNum = lev.ewyLeverage ? Number(lev.ewyLeverage) : null;
      const koruLevNum = lev.koruLeverage ? Number(lev.koruLeverage) : null;
      const estRequiredMarginUsd = ewyLevNum && ewyLevNum > 0 && koruLevNum && koruLevNum > 0
        ? round2(ewyTargetNotionalUsd / ewyLevNum + koruTargetNotionalUsd / koruLevNum)
        : null;

      const warnings: string[] = [];
      if (bal.availUsdt !== null && estRequiredMarginUsd !== null && Number(bal.availUsdt) < estRequiredMarginUsd) {
        warnings.push(`全仓可用 USDT（$${bal.availUsdt}）低于估算所需保证金（$${estRequiredMarginUsd}）`);
      }
      if (cmp(ewyTotalQty, latestEwy.spec.maxMktSz) > 0) {
        warnings.push(`EWY 总股数（${ewyTotalQty}）高于单笔市价上限 ${latestEwy.spec.maxMktSz}，本策略首腿采用 Post-Only 限价分批执行`);
      }
      if (metrics.koruEntryBasisBp !== null && metrics.koruEntryBasisBp > 120) {
        warnings.push(`KORU 当前贴水较大（${metrics.koruEntryBasisBp} bp），请核对除息安全边际`);
      }

      const preview: OkxKoruOpenPreview = {
        previewId: `okp-open-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        configRevision: config.revision,
        positionRevision: ledger.position.revision,
        accountSource: config.accountSource,
        uidMasked: resolved.uidMasked,
        posMode: acctCfg.posMode,
        totalNotionalUsd,
        ewyTargetNotionalUsd,
        koruTargetNotionalUsd,
        ewyTotalQty,
        koruEstTotalQty,
        sliceEwyNotionalUsd,
        plannedSlices,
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
        availUsdt: bal.availUsdt,
        ewyLeverage: lev.ewyLeverage,
        koruLeverage: lev.koruLeverage,
        warnings,
      };

      putPreview({
        kind: 'open',
        preview,
        uid: resolved.uid,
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
        if (ledger.position.status === 'attention') {
          throw new ContractError(409, 'position_attention', '当前持仓处于 attention 待核对状态，禁止新开仓');
        }
        if (now() >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE)) {
          throw new ContractError(409, 'past_cutoff', '已过 2026-12-29 09:00 UTC+8 除息切价时刻，禁止新开仓');
        }

        const cached = consumePreview(body.previewId, 'open', config, ledger.position);
        const pv = cached.preview;
        const resolved = accounts.resolve(config.accountSource);
        if (resolved.uid !== cached.uid) {
          throw new ContractError(409, 'uid_mismatch', '账户 UID 在预览后已变更，请重新预演');
        }

        const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'open') ?? [];
        if (conflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `L205 跨模块冲突阻断开仓：${conflicts.join('、')}`);
        }

        const uidLock = await accounts.acquireUidLock(resolved.uid);
        const quotaReleases: (() => void)[] = [];

        const run = async (): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> => {
          const stopController = new AbortController();
          let jobActivated = false;
          try {
            if (engineStopping) {
              throw new ContractError(409, 'engine_stopping', '引擎正在停机，中止开仓');
            }
            if (activeJob !== null) {
              throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
            }
            if (options.checkL205Quota) {
              const r1 = options.checkL205Quota({
                venue: 'okx',
                accountKey: `okx:${resolved.uid}`,
                symbol: OKX_EWY_SYMBOL,
                action: 'open',
                additionalNotionalUsd: pv.ewyTargetNotionalUsd,
              });
              if (typeof r1 === 'function') quotaReleases.push(r1);
              const r2 = options.checkL205Quota({
                venue: 'okx',
                accountKey: `okx:${resolved.uid}`,
                symbol: OKX_KORU_SYMBOL,
                action: 'open',
                additionalNotionalUsd: pv.koruTargetNotionalUsd,
              });
              if (typeof r2 === 'function') quotaReleases.push(r2);
            }

            const remote = await preflightRemoteState(resolved, signal, {
              allowRemotePosition: ledger.position.status === 'open',
              expectedUid: ledger.position.bindingUid,
            });
            const posMode = remote.posMode;

            await refreshMarketInternal(signal);
            const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
            if (!freshness.fresh || !freshness.indexFresh || !latestEwy.bestBid || !latestKoru.bestBid || !latestEwy.indexPrice || !latestKoru.indexPrice) {
              throw new ContractError(409, 'index_stale', freshness.staleReason ?? '开仓前行情或指数价不新鲜，零发单');
            }

            const jobHex14 = randomBytes(7).toString('hex');
            const startTs = now();
            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'open',
              status: 'running',
              bindingUid: resolved.uid,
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
              summary: `分批开仓：目标 EWY ${pv.ewyTotalQty} 股 / 预估 KORU ${pv.koruEstTotalQty} 张（${pv.plannedSlices} 批）`,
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

            let unhedgedEwyQty = '0';
            let haltedZeroExposure = false;

            for (let slice = 0; slice < pv.plannedSlices; slice++) {
              if (stopRequested || engineStopping) break;
              if (now() >= computeNyCutoffUtcMs(OKX_KORU_EX_DATE)) {
                job.stopReason = '到达除息切价时刻，停止续批';
                break;
              }
              if (slice > 0 && pv.sliceIntervalSec > 0) {
                await sleep(pv.sliceIntervalSec * 1_000, stopController.signal);
                if (stopRequested || engineStopping) break;
              }

              if (slice > 0) {
                try {
                  await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig), [stopController.signal]);
                } catch (err) {
                  if (!stopRequested && !engineStopping) {
                    job.stopReason = `续批前行情刷新失败，安全停批：${sanitizeErrorText(err)}`;
                  }
                  break;
                }
                const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                if (!f.fresh || !f.indexFresh || !latestEwy.bestBid || !latestEwy.indexPrice) {
                  job.stopReason = f.staleReason ?? '续批前行情或指数价过期，安全停批';
                  break;
                }
              }

              const remTargetEwy = cmp(pv.ewyTotalQty, job.completedEwyQty) > 0
                ? sub(pv.ewyTotalQty, job.completedEwyQty)
                : '0';
              if (cmp(remTargetEwy, cached.ewySpecMinSz) < 0) break;

              const sliceNotionalCap = Math.min(pv.sliceEwyNotionalUsd, Number(cached.ewySpecMaxLmtAmt));
              const maxSliceEwy = divFloorToStep(numberToDecimal(sliceNotionalCap), latestEwy.bestBid!, cached.ewySpecLotSz);
              const hardMaxEwy = divFloorToStep(cached.ewySpecMaxLmtAmt, latestEwy.bestBid!, cached.ewySpecLotSz);
              const sliceTargetEwy = computeBoundedSliceQty(
                remTargetEwy,
                maxSliceEwy,
                cached.ewySpecMinSz,
                cached.ewySpecLotSz,
                hardMaxEwy,
              );
              if (cmp(sliceTargetEwy, cached.ewySpecMinSz) < 0) break;

              // 首腿：EWY Post-Only 买单（有界追价与 Post-Only 被拒重挂）
              const anchorBidPx = latestEwy.bestBid!;
              let currentBidPx = anchorBidPx;
              let sliceRemainingEwy = sliceTargetEwy;
              let sliceFilledEwy = '0';
              let reposts = 0;
              let attempt = 0;
              let fatalRejected = false;

              while (cmp(sliceRemainingEwy, cached.ewySpecMinSz) >= 0 && attempt <= 99) {
                if (stopRequested || engineStopping) break;

                const ticksMoved = (units(currentBidPx) - units(anchorBidPx)) / units(cached.ewySpecTickSz);
                if (ticksMoved > BigInt(pv.maxChaseTicks)) {
                  job.stopReason = `EWY 买一追价超过 ${pv.maxChaseTicks} ticks 上限，停止本批`;
                  haltedZeroExposure = isZero(sliceFilledEwy);
                  break;
                }

                const res = await runSinglePostOnlyOrder({
                  resolved,
                  job,
                  jobHex14,
                  batchIndex: slice,
                  role: 'mo',
                  attempt: attempt++,
                  side: 'buy',
                  posMode,
                  reduceOnly: false,
                  px: currentBidPx,
                  sz: sliceRemainingEwy,
                  makerOrderTimeoutMs: config.makerOrderTimeoutMs,
                  stopSignal: stopController.signal,
                  ewyIndexPxForInitial: latestEwy.indexPrice ?? undefined,
                });

                if (res.outcome === 'attention') {
                  if (memoryLedgerBlocked) {
                    throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? res.reason);
                  }
                  const pos = markJobAndPositionAttention(job, res.reason, 'open-maker');
                  const maskedJob = maskJobForView(job);
                  const maskedPos = maskPositionForView(pos);
                  try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                  return { job: maskedJob, position: maskedPos };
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
                    commitOrBlockLedger(() => store.upsertJob(job), '开仓重挂计数写盘失败');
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
                  // 只要首腿有成交（含部分成交撤余），立即跳出本批首腿循环，进入秒级 KORU 对冲！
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
                  commitOrBlockLedger(() => store.upsertJob(job), '开仓超时重挂计数写盘失败');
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

              // 对冲腿：首腿有新增成交 -> 独立阶段有界信号（B-P0-3，不受外层总时长或普通 stopRequested 中断）秒级对冲 KORU 空单
              if (!isZero(sliceFilledEwy)) {
                unhedgedEwyQty = add(unhedgedEwyQty, sliceFilledEwy);
                let freshIndex: { ewyIdx: string; koruIdx: string; koruBestBid: string } | null = null;
                try {
                  freshIndex = await withPhaseSignal(settleTimeoutMs, sig => fetchFreshIndexForHedge(config, sig));
                } catch {
                  freshIndex = null;
                }
                if (!freshIndex) {
                  const pos = markJobAndPositionAttention(
                    job,
                    `首腿 EWY 已成交 ${sliceFilledEwy} 股，但双腿新鲜指数价不可用，拒绝回退 mid/markPrice 对冲，已停发续批`,
                    'open-index-missing',
                  );
                  const maskedJob = maskJobForView(job);
                  const maskedPos = maskPositionForView(pos);
                  try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                  return { job: maskedJob, position: maskedPos };
                }

                const targetKoruQty = computeKoruHedgeQty(
                  unhedgedEwyQty,
                  freshIndex.ewyIdx,
                  freshIndex.koruIdx,
                  cached.koruSpecLotSz,
                );

                if (cmp(targetKoruQty, cached.koruSpecMinSz) >= 0) {
                  let remKoruQty = targetKoruQty;
                  let curKoruBid = freshIndex.koruBestBid;

                  for (let hAttempt = 0; hAttempt < MAX_HEDGE_RETRIES; hAttempt++) {
                    if (cmp(remKoruQty, cached.koruSpecMinSz) < 0) break;
                    if (hAttempt > 0) {
                      job.hedgeRetryCount++;
                      commitOrBlockLedger(() => store.upsertJob(job), '开仓对冲重试计数写盘失败');
                      try {
                        await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
                      } catch (err) {
                        const pos = markJobAndPositionAttention(
                          job,
                          `KORU 对冲重试（第 ${hAttempt + 1} 次）行情刷新失败，剩余 ${remKoruQty} 张未对冲：${sanitizeErrorText(err)}`,
                          'open-hedge-book',
                        );
                        const maskedJob = maskJobForView(job);
                        const maskedPos = maskPositionForView(pos);
                        try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                        return { job: maskedJob, position: maskedPos };
                      }
                      const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                      if (!f.fresh || !f.indexFresh || !latestKoru.bestBid) {
                        const pos = markJobAndPositionAttention(
                          job,
                          `KORU 对冲重试（第 ${hAttempt + 1} 次）行情或指数价不新鲜，剩余 ${remKoruQty} 张未对冲：${f.staleReason ?? ''}`,
                          'open-hedge-book',
                        );
                        const maskedJob = maskJobForView(job);
                        const maskedPos = maskPositionForView(pos);
                        try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                        return { job: maskedJob, position: maskedPos };
                      }
                      curKoruBid = latestKoru.bestBid;
                    }

                    const iocPx = computeIocLimitPx('sell', curKoruBid, pv.slippageBp, cached.koruSpecTickSz);
                    const hRes = await runSingleIocOrder({
                      resolved,
                      job,
                      jobHex14,
                      batchIndex: slice,
                      role: 'ho',
                      attempt: hAttempt,
                      instId: OKX_KORU_INST_ID,
                      side: 'sell',
                      posMode,
                      reduceOnly: false,
                      px: iocPx,
                      sz: remKoruQty,
                      hedgedEwySz: unhedgedEwyQty,
                    });

                    if (hRes.outcome === 'attention') {
                      if (memoryLedgerBlocked) {
                        throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? hRes.reason);
                      }
                      const pos = markJobAndPositionAttention(job, hRes.reason, 'open-hedge');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    if (hRes.outcome === 'rejected' || hRes.outcome === 'not_sent') {
                      const pos = markJobAndPositionAttention(
                        job,
                        `首腿 EWY 已成交但 KORU 对冲单被拒/未发出（${hRes.message}），剩余 ${remKoruQty} 张未对冲`,
                        'open-hedge-rejected',
                      );
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }

                    if (!isZero(hRes.filledSz)) {
                      remKoruQty = cmp(remKoruQty, hRes.filledSz) > 0 ? sub(remKoruQty, hRes.filledSz) : '0';
                    }
                  }

                  if (cmp(remKoruQty, cached.koruSpecMinSz) >= 0) {
                    const pos = markJobAndPositionAttention(
                      job,
                      `KORU 限价 IOC 对冲重试 ${MAX_HEDGE_RETRIES} 次耗尽，仍有 ${remKoruQty} 张未对冲，已停发续批`,
                      'open-hedge-exhausted',
                    );
                    const maskedJob = maskJobForView(job);
                    const maskedPos = maskPositionForView(pos);
                    try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                    return { job: maskedJob, position: maskedPos };
                  }

                  // 扣除已对冲等效 EWY 股数（18 位定点精确扣除，防止跨批累计截断漂移）
                  const ewyHedgedEq = fromUnits(
                    (3n * units(targetKoruQty) * units(freshIndex.koruIdx)) / units(freshIndex.ewyIdx),
                  );
                  unhedgedEwyQty = cmp(unhedgedEwyQty, ewyHedgedEq) > 0
                    ? sub(unhedgedEwyQty, ewyHedgedEq)
                    : '0';
                }

                job.completedSlices++;
                job.updatedAt = now();
                commitOrBlockLedger(() => store.upsertJob(job), '开仓批次完成写盘失败');
              } else {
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
              job.finishedAt = endTs;
              job.updatedAt = endTs;
              job.summary = `开仓${job.status === 'completed' ? '完成' : job.status === 'stopped' ? '已停止' : '失败'}：EWY 成交 ${job.completedEwyQty} 股，KORU 对冲 ${job.completedKoruQty} 张（${job.completedSlices}/${job.plannedSlices} 批）`;
            }

            const finalPos = store.getLedgerState().position;
            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(finalPos);
            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.upsertJob(job);
                store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
              });
            }, '开仓任务终态写盘失败');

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
      const config = store.getConfig();
      const ledger = store.getLedgerState();
      const pos = ledger.position;
      if (pos.status !== 'open') {
        throw new ContractError(409, 'no_open_position', pos.status === 'attention' ? '持仓处于 attention 状态，请先核单或使用残腿修复' : '当前无活跃持仓可平仓');
      }

      const raw = body == null ? {} : body;
      if (!isObject(raw)) throw new ContractError(400, 'invalid_body', '平仓预览参数须为对象');

      // L084：平仓豁免切价门控与开仓配额，仅要求双腿盘口新鲜
      await refreshMarketInternal(signal);
      const t = now();
      const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, t);
      if (!freshness.bookFresh || !latestEwy.spec || !latestKoru.spec || !latestEwy.bestAsk || !latestKoru.bestAsk) {
        throw new ContractError(409, 'quote_stale', freshness.staleReason ?? '双腿盘口不新鲜，无法预览平仓');
      }

      const resolved = accounts.resolve(config.accountSource);
      const acctCfg = await client.readAccountConfig(resolved.credentials, signal);
      latestPosMode = acctCfg.posMode;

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

      let fullClose = raw.fullClose === true;
      let closeRatio = 1;
      let ewyCloseQty = pos.ewyQty;
      let koruEstCloseQty = pos.koruQty;

      if (!fullClose) {
        if (raw.ewyCloseQty !== undefined && raw.ewyCloseQty !== '') {
          const parsed = decimal(String(raw.ewyCloseQty), 'positive');
          if (cmp(parsed, pos.ewyQty) > 0) {
            throw new ContractError(400, 'invalid_close_qty', `平仓 EWY 数量 ${parsed} 超过当前持仓 ${pos.ewyQty}`);
          }
          ewyCloseQty = floorToStep(parsed, latestEwy.spec.lotSz);
          if (cmp(ewyCloseQty, pos.ewyQty) >= 0) {
            fullClose = true;
            ewyCloseQty = pos.ewyQty;
            koruEstCloseQty = pos.koruQty;
            closeRatio = 1;
          } else {
            closeRatio = Number(ewyCloseQty) / Number(pos.ewyQty);
            koruEstCloseQty = divFloorToStep(mul(pos.koruQty, ewyCloseQty), pos.ewyQty, latestKoru.spec.lotSz);
          }
        } else if (raw.closeRatio !== undefined) {
          const ratio = Number(raw.closeRatio);
          if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
            throw new ContractError(400, 'invalid_close_ratio', '平仓比例须在 (0, 1] 之间');
          }
          closeRatio = ratio;
          if (ratio >= 0.9999) {
            fullClose = true;
            closeRatio = 1;
            ewyCloseQty = pos.ewyQty;
            koruEstCloseQty = pos.koruQty;
          } else {
            ewyCloseQty = floorToStep(mul(pos.ewyQty, numberToDecimal(ratio, 6)), latestEwy.spec.lotSz);
            koruEstCloseQty = floorToStep(mul(pos.koruQty, numberToDecimal(ratio, 6)), latestKoru.spec.lotSz);
          }
        } else {
          fullClose = true;
        }
      }

      if (isZero(ewyCloseQty) && isZero(koruEstCloseQty)) {
        throw new ContractError(400, 'invalid_close_qty', '平仓数量不能为零');
      }

      const ewyNotional = Number(ewyCloseQty) * Number(latestEwy.bestAsk);
      const plannedSlices = Math.max(1, Math.ceil(Math.max(ewyNotional, 1) / sliceEwyNotionalUsd));
      if (plannedSlices > MAX_PLANNED_SLICES) {
        throw new ContractError(
          400,
          'too_many_slices',
          `预计平仓分批数 ${plannedSlices} 超过上限 ${MAX_PLANNED_SLICES}，请调大单批 EWY 名义上限`,
        );
      }
      const ewyMakerAskPx = latestEwy.bestAsk;
      const koruEstIocBuyPx = computeIocLimitPx('buy', latestKoru.bestAsk, slippageBp, latestKoru.spec.tickSz);

      const warnings: string[] = [];
      if (!freshness.indexFresh) {
        warnings.push('当前指数价暂不可用，按 L084 平仓豁免改用持仓等比例换算 KORU 平空张数');
      }

      const preview: OkxKoruClosePreview = {
        previewId: `okp-close-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        configRevision: config.revision,
        positionRevision: pos.revision,
        accountSource: config.accountSource,
        uidMasked: resolved.uidMasked,
        posMode: acctCfg.posMode,
        closeRatio: round6(closeRatio),
        ewyCloseQty,
        koruEstCloseQty,
        fullClose,
        sliceEwyNotionalUsd,
        plannedSlices,
        ewyMakerAskPx,
        koruEstIocBuyPx,
        slippageBp,
        maxChaseTicks,
        maxRepostsPerSlice,
        sliceIntervalSec,
        warnings,
      };

      putPreview({
        kind: 'close',
        preview,
        uid: resolved.uid,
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
        if (ledger.position.status !== 'open') {
          throw new ContractError(409, 'no_open_position', '当前无活跃持仓可平仓');
        }

        const cached = consumePreview(body.previewId, 'close', config, ledger.position);
        const pv = cached.preview;
        const resolved = accounts.resolve(config.accountSource);
        if (resolved.uid !== cached.uid) {
          throw new ContractError(409, 'uid_mismatch', '账户 UID 在预览后已变更');
        }

        // L084：平仓不阻断于切价或开仓 L205 配额，仅传 action='close' 给冲突查询
        const closeConflicts = options.checkOkxL205Conflict?.(resolved.uid, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'close') ?? [];
        if (closeConflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `L205 冲突阻断平仓：${closeConflicts.join('、')}`);
        }

        const uidLock = await accounts.acquireUidLock(resolved.uid);
        const run = async (): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> => {
          const stopController = new AbortController();
          let jobActivated = false;
          try {
            if (engineStopping) {
              throw new ContractError(409, 'engine_stopping', '引擎正在停机，中止平仓');
            }
            if (activeJob !== null) {
              throw new ContractError(409, 'job_in_progress', '已有在途任务执行中');
            }
            const remote = await preflightRemoteState(resolved, signal, {
              allowRemotePosition: true,
              expectedUid: ledger.position.bindingUid,
            });
            const posMode = remote.posMode;

            await refreshMarketInternal(signal);
            const freshness = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
            if (!freshness.bookFresh || !latestEwy.bestAsk || !latestKoru.bestAsk) {
              throw new ContractError(409, 'quote_stale', freshness.staleReason ?? '平仓前盘口不新鲜');
            }

            const startEwyQty = ledger.position.ewyQty;
            const startKoruQty = ledger.position.koruQty;
            const targetEwyClose = decMin(pv.ewyCloseQty, remote.remoteEwyLong);
            let remainingRemoteKoru = remote.remoteKoruShort;

            const jobHex14 = randomBytes(7).toString('hex');
            const startTs = now();
            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'close',
              status: 'running',
              bindingUid: resolved.uid,
              totalTargetEwyQty: targetEwyClose,
              completedEwyQty: '0',
              completedKoruQty: '0',
              plannedSlices: pv.plannedSlices,
              completedSlices: 0,
              repostCount: 0,
              hedgeRetryCount: 0,
              stopRequested: false,
              stopReason: null,
              errorMessage: null,
              summary: `只减平仓（${pv.fullClose ? '一键全平' : `${round2(pv.closeRatio * 100)}%`}）：目标 EWY ${targetEwyClose} 股`,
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

            let unhedgedClosedEwy = '0';
            let haltedZero = false;

            for (let slice = 0; slice < pv.plannedSlices; slice++) {
              if (stopRequested || engineStopping) break;
              if (slice > 0 && pv.sliceIntervalSec > 0) {
                await sleep(pv.sliceIntervalSec * 1_000, stopController.signal);
                if (stopRequested || engineStopping) break;
              }
              if (slice > 0) {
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

              const remEwyTarget = cmp(targetEwyClose, job.completedEwyQty) > 0
                ? sub(targetEwyClose, job.completedEwyQty)
                : '0';
              if (cmp(remEwyTarget, cached.ewySpecMinSz) < 0) break;

              const maxSliceEwy = divFloorToStep(numberToDecimal(pv.sliceEwyNotionalUsd), latestEwy.bestAsk!, cached.ewySpecLotSz);
              const sliceTargetEwy = computeBoundedSliceQty(
                remEwyTarget,
                maxSliceEwy,
                cached.ewySpecMinSz,
                cached.ewySpecLotSz,
              );
              if (cmp(sliceTargetEwy, cached.ewySpecMinSz) < 0) break;

              // 首腿：EWY Post-Only 只减卖单
              const anchorAskPx = latestEwy.bestAsk!;
              let currentAskPx = anchorAskPx;
              let sliceRemainingEwy = sliceTargetEwy;
              let sliceFilledEwy = '0';
              let reposts = 0;
              let attempt = 0;
              let fatalRejected = false;

              while (cmp(sliceRemainingEwy, cached.ewySpecMinSz) >= 0 && attempt <= 99) {
                if (stopRequested || engineStopping) break;
                const ticksMoved = (units(anchorAskPx) - units(currentAskPx)) / units(cached.ewySpecTickSz);
                if (ticksMoved > BigInt(pv.maxChaseTicks)) {
                  job.stopReason = `EWY 卖一追价超过 ${pv.maxChaseTicks} ticks 上限`;
                  haltedZero = isZero(sliceFilledEwy);
                  break;
                }

                const res = await runSinglePostOnlyOrder({
                  resolved,
                  job,
                  jobHex14,
                  batchIndex: slice,
                  role: 'mc',
                  attempt: attempt++,
                  side: 'sell',
                  posMode,
                  reduceOnly: true,
                  px: currentAskPx,
                  sz: sliceRemainingEwy,
                  makerOrderTimeoutMs: config.makerOrderTimeoutMs,
                  stopSignal: stopController.signal,
                });

                if (res.outcome === 'attention') {
                  if (memoryLedgerBlocked) {
                    throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? res.reason);
                  }
                  const pos = markJobAndPositionAttention(job, res.reason, 'close-maker');
                  const maskedJob = maskJobForView(job);
                  const maskedPos = maskPositionForView(pos);
                  try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                  return { job: maskedJob, position: maskedPos };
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
                    commitOrBlockLedger(() => store.upsertJob(job), '平仓重挂计数写盘失败');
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
                  commitOrBlockLedger(() => store.upsertJob(job), '平仓超时重挂计数写盘失败');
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

              // 对冲腿：KORU 限价 IOC 只减买单（平空）
              if (!isZero(sliceFilledEwy)) {
                unhedgedClosedEwy = add(unhedgedClosedEwy, sliceFilledEwy);
                const curPos = store.getLedgerState().position;
                const maxCloseableKoru = decMin(curPos.koruQty, remainingRemoteKoru);

                let targetKoruClose: string;
                if (pv.fullClose && isZero(curPos.ewyQty)) {
                  // 全平最后一批严格对准剩余空仓，不留零头
                  targetKoruClose = floorToStep(maxCloseableKoru, cached.koruSpecLotSz);
                } else {
                  // 按累计已平 EWY 股数计算累计目标 KORU 平空张数，消除多批分拆累计截断漂移
                  const cumulativeTargetKoru = !isZero(startEwyQty)
                    ? divFloorToStep(mul(startKoruQty, job.completedEwyQty), startEwyQty, cached.koruSpecLotSz)
                    : '0';
                  const deltaKoruNeeded = cmp(cumulativeTargetKoru, job.completedKoruQty) > 0
                    ? sub(cumulativeTargetKoru, job.completedKoruQty)
                    : '0';
                  targetKoruClose = decMin(deltaKoruNeeded, floorToStep(maxCloseableKoru, cached.koruSpecLotSz));
                }

                if (cmp(targetKoruClose, cached.koruSpecMinSz) >= 0) {
                  let remKoru = targetKoruClose;
                  for (let hAttempt = 0; hAttempt < MAX_HEDGE_RETRIES; hAttempt++) {
                    if (cmp(remKoru, cached.koruSpecMinSz) < 0) break;
                    if (hAttempt > 0) {
                      job.hedgeRetryCount++;
                      commitOrBlockLedger(() => store.upsertJob(job), '平仓对冲重试计数写盘失败');
                    }
                    try {
                      await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
                    } catch (err) {
                      const pos = markJobAndPositionAttention(job, `KORU 平空对冲盘口刷新失败（剩余 ${remKoru} 张）：${sanitizeErrorText(err)}`, 'close-hedge-book');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                    if (!f.bookFresh || !latestKoru.bestAsk) {
                      const pos = markJobAndPositionAttention(job, `KORU 平空对冲盘口不新鲜或缺失（剩余 ${remKoru} 张）：${f.staleReason ?? ''}`, 'close-hedge-book');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    const iocPx = computeIocLimitPx('buy', latestKoru.bestAsk, pv.slippageBp, cached.koruSpecTickSz);
                    const hRes = await runSingleIocOrder({
                      resolved,
                      job,
                      jobHex14,
                      batchIndex: slice,
                      role: 'hc',
                      attempt: hAttempt,
                      instId: OKX_KORU_INST_ID,
                      side: 'buy',
                      posMode,
                      reduceOnly: true,
                      px: iocPx,
                      sz: remKoru,
                      hedgedEwySz: unhedgedClosedEwy,
                    });

                    if (hRes.outcome === 'attention') {
                      if (memoryLedgerBlocked) {
                        throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? hRes.reason);
                      }
                      const pos = markJobAndPositionAttention(job, hRes.reason, 'close-hedge');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    if (hRes.outcome === 'rejected' || hRes.outcome === 'not_sent') {
                      const pos = markJobAndPositionAttention(job, `KORU 平空 IOC 被拒/未发（${hRes.message}），剩余 ${remKoru} 张`, 'close-hedge-rejected');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    if (!isZero(hRes.filledSz)) {
                      remKoru = cmp(remKoru, hRes.filledSz) > 0 ? sub(remKoru, hRes.filledSz) : '0';
                      remainingRemoteKoru = cmp(remainingRemoteKoru, hRes.filledSz) > 0
                        ? sub(remainingRemoteKoru, hRes.filledSz)
                        : '0';
                    }
                  }

                  if (cmp(remKoru, cached.koruSpecMinSz) >= 0) {
                    const pos = markJobAndPositionAttention(
                      job,
                      `KORU 平空 IOC 重试 ${MAX_HEDGE_RETRIES} 次耗尽，仍有 ${remKoru} 张未平`,
                      'close-hedge-exhausted',
                    );
                    const maskedJob = maskJobForView(job);
                    const maskedPos = maskPositionForView(pos);
                    try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                    return { job: maskedJob, position: maskedPos };
                  }
                  unhedgedClosedEwy = '0';
                }

                job.completedSlices++;
                job.updatedAt = now();
                commitOrBlockLedger(() => store.upsertJob(job), '平仓批次进度写盘失败');
              } else if (fatalRejected || haltedZero || stopRequested || engineStopping) {
                break;
              }
              if (fatalRejected || haltedZero || stopRequested || engineStopping) break;
            }

            // 特殊兜底：全平后 EWY 已归零仍有 KORU 残余空仓，或单腿 KORU 残仓按比例/全平退出（B-P1-3 / RF2-P1-1）
            if (!stopRequested && !engineStopping && (pv.fullClose || isZero(targetEwyClose))) {
              const curPos = store.getLedgerState().position;
              if (isZero(curPos.ewyQty) && !isZero(curPos.koruQty)) {
                const tailLabel = pv.fullClose ? '全平尾单' : '单腿 KORU 平空尾单';
                const desiredTail = pv.fullClose
                  ? decMin(curPos.koruQty, remainingRemoteKoru)
                  : decMin(pv.koruEstCloseQty, decMin(curPos.koruQty, remainingRemoteKoru));
                let remClose = floorToStep(desiredTail, cached.koruSpecLotSz);
                if (cmp(remClose, cached.koruSpecMinSz) >= 0) {
                  for (let hAttempt = 0; hAttempt < MAX_HEDGE_RETRIES; hAttempt++) {
                    if (cmp(remClose, cached.koruSpecMinSz) < 0) break;
                    if (memoryLedgerBlocked) {
                      throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? '账本已锁定禁止平仓');
                    }
                    if (hAttempt > 0) {
                      job.hedgeRetryCount++;
                      commitOrBlockLedger(() => store.upsertJob(job), `${tailLabel}重试计数写盘失败`);
                    }
                    try {
                      await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
                    } catch (err) {
                      const pos = markJobAndPositionAttention(job, `${tailLabel} KORU 盘口刷新失败（剩余 ${remClose} 张）：${sanitizeErrorText(err)}`, 'close-tail-book');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
                    if (!f.bookFresh || !latestKoru.bestAsk) {
                      const pos = markJobAndPositionAttention(job, `${tailLabel} KORU 盘口不新鲜或缺失（剩余 ${remClose} 张）：${f.staleReason ?? ''}`, 'close-tail-book');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    const iocPx = computeIocLimitPx('buy', latestKoru.bestAsk, pv.slippageBp, cached.koruSpecTickSz);
                    const hRes = await runSingleIocOrder({
                      resolved,
                      job,
                      jobHex14,
                      batchIndex: pv.plannedSlices,
                      role: 'hc',
                      attempt: hAttempt,
                      instId: OKX_KORU_INST_ID,
                      side: 'buy',
                      posMode,
                      reduceOnly: true,
                      px: iocPx,
                      sz: remClose,
                    });
                    if (hRes.outcome === 'attention') {
                      if (memoryLedgerBlocked) {
                        throw new ContractError(500, 'ledger_blocked', memoryLedgerBlockReason ?? hRes.reason);
                      }
                      const pos = markJobAndPositionAttention(job, `${tailLabel} KORU 平空异常：${hRes.reason}`, 'close-tail');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    if (hRes.outcome === 'rejected' || hRes.outcome === 'not_sent') {
                      const pos = markJobAndPositionAttention(job, `${tailLabel} KORU 平空被拒/未发（${hRes.message}），剩余 ${remClose} 张`, 'close-tail-rejected');
                      const maskedJob = maskJobForView(job);
                      const maskedPos = maskPositionForView(pos);
                      try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                      return { job: maskedJob, position: maskedPos };
                    }
                    if (!isZero(hRes.filledSz)) {
                      remClose = cmp(remClose, hRes.filledSz) > 0 ? sub(remClose, hRes.filledSz) : '0';
                      remainingRemoteKoru = cmp(remainingRemoteKoru, hRes.filledSz) > 0
                        ? sub(remainingRemoteKoru, hRes.filledSz)
                        : '0';
                    }
                  }
                  if (cmp(remClose, cached.koruSpecMinSz) >= 0) {
                    const pos = markJobAndPositionAttention(
                      job,
                      `${tailLabel} KORU 平空 IOC 重试 ${MAX_HEDGE_RETRIES} 次耗尽，仍有 ${remClose} 张空仓未平，已转 attention`,
                      'close-tail-exhausted',
                    );
                    const maskedJob = maskJobForView(job);
                    const maskedPos = maskPositionForView(pos);
                    try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                    return { job: maskedJob, position: maskedPos };
                  }
                  if (isZero(targetEwyClose)) {
                    job.completedSlices++;
                    job.updatedAt = now();
                    commitOrBlockLedger(() => store.upsertJob(job), `${tailLabel}批次进度写盘失败`);
                  }
                }
              }
            }

            const endTs = now();
            if (job.status === 'running' || job.status === 'stopping') {
              job.status = stopRequested || engineStopping || haltedZero ? 'stopped' : 'completed';
              job.finishedAt = endTs;
              job.updatedAt = endTs;
              job.summary = `只减平仓${job.status === 'completed' ? '完成' : '已停止'}：EWY 平多 ${job.completedEwyQty} 股，KORU 平空 ${job.completedKoruQty} 张`;
            }

            const finalPos = store.getLedgerState().position;
            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(finalPos);
            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.upsertJob(job);
                store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
              });
            }, '平仓任务终态写盘失败');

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

      const config = store.getConfig();
      const ledger = store.getLedgerState();
      const resolved = accounts.resolve(config.accountSource);

      const plan = await evaluateRebalancePlan({
        config,
        ledger,
        resolved,
        signal,
        auto: false,
      });

      if (!plan.ok) {
        if (plan.markAttention) {
          const curLedger = store.getLedgerState();
          curLedger.position.status = 'attention';
          curLedger.position.attentionReason = plan.message;
          curLedger.position.revision++;
          curLedger.position.updatedAt = now();
          curLedger.rebalanceState = {
            ...curLedger.rebalanceState,
            lastRunAt: now(),
            lastOutcome: plan.outcome,
            lastMessage: plan.message,
          };
          curLedger.updatedAt = now();
          store.saveLedgerState(curLedger);
          emitAlert(
            `okx-koru-rb-preview-mismatch:${now()}`,
            'exdiv-arb-fault',
            `okx-koru:rb-mismatch:${curLedger.position.revision}`,
            `【除息 OKX 原生故障】手动调仓预览发现远端持仓失配，已转 attention：${plan.message}`,
          );
        }
        throw new ContractError(plan.status, plan.code, plan.message);
      }

      const preview: OkxKoruRebalancePreview = {
        previewId: `okp-rb-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        configRevision: config.revision,
        positionRevision: ledger.position.revision,
        nyDate: plan.nyDate,
        direction: plan.direction,
        ewyIndexPx: plan.ewyIndexPx,
        koruIndexPx: plan.koruIndexPx,
        targetEwyIndexNotionalUsd: plan.targetEwyIndexNotionalUsd,
        currentEwyIndexNotionalUsd: plan.currentEwyIndexNotionalUsd,
        deltaEwyUsd: plan.deltaEwyUsd,
        deltaEwyQty: plan.deltaEwyQty,
        plannedSlices: plan.plannedSlices,
        limitPx: plan.limitPx,
        slippageBp: config.slippageBp,
        cappedByGuard: plan.cappedByGuard,
        guardNotes: plan.guardNotes,
        warnings: plan.warnings,
      };

      putPreview({
        kind: 'rebalance',
        preview,
        uid: resolved.uid,
        accountSource: config.accountSource,
        ordType,
        ewySpecLotSz: plan.ewySpecLotSz,
        ewySpecMinSz: plan.ewySpecMinSz,
        ewySpecTickSz: plan.ewySpecTickSz,
      });

      return preview;
    },

    async executeRebalance(
      body: unknown,
      requestId: string,
      subject: string,
      signal: AbortSignal,
    ): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }> {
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
        const ledger = store.getLedgerState();
        const cached = consumePreview(body.previewId, 'rebalance', config, ledger.position);
        const resolved = accounts.resolve(config.accountSource);
        if (resolved.uid !== cached.uid) {
          throw new ContractError(409, 'uid_mismatch', '账户 UID 在预览后已变更');
        }

        const expectedPositionRevision = ledger.position.revision;
        const expectedConfigRevision = config.revision;
        const plan = await evaluateRebalancePlan({
          config,
          ledger,
          resolved,
          signal,
          auto: false,
        });
        if (!plan.ok) {
          if (plan.markAttention) {
            const curLedger = store.getLedgerState();
            if (curLedger.position.revision === expectedPositionRevision && curLedger.position.status === 'open') {
              curLedger.position.status = 'attention';
              curLedger.position.attentionReason = plan.message;
              curLedger.position.revision++;
              curLedger.position.updatedAt = now();
              curLedger.rebalanceState = {
                ...curLedger.rebalanceState,
                lastRunAt: now(),
                lastOutcome: plan.outcome,
                lastMessage: plan.message,
              };
              curLedger.updatedAt = now();
              store.saveLedgerState(curLedger);
            }
          }
          throw new ContractError(plan.status, plan.code, plan.message);
        }
        if (plan.direction !== cached.preview.direction) {
          throw new ContractError(409, 'preview_stale', '盘口指数变动导致调仓方向反转，请重新预演');
        }

        const res = await trackTask(
          runRebalanceExecution({
            requestId,
            subject,
            payloadHash,
            auto: false,
            nyDate: plan.nyDate,
            direction: plan.direction,
            posMode: plan.posMode,
            ewyIndexPx: plan.ewyIndexPx,
            koruIndexPx: plan.koruIndexPx,
            deltaEwyQty: plan.deltaEwyQty,
            plannedSlices: plan.plannedSlices,
            cappedByGuard: plan.cappedByGuard,
            ordType: cached.ordType,
            ewySpecLotSz: plan.ewySpecLotSz,
            ewySpecMinSz: plan.ewySpecMinSz,
            ewySpecTickSz: plan.ewySpecTickSz,
            resolved,
            config,
            expectedPositionRevision,
            expectedConfigRevision,
            recordTradeRequest: true,
          }),
        );
        if (!res) {
          throw new ContractError(409, 'preview_stale', '调仓前持仓或状态已变更，请重新预演');
        }
        return { job: res.job, position: res.position };
      });
    },

    async reconcile(requestId: string, subject: string, signal: AbortSignal): Promise<OkxKoruReconcileResult> {
      return await trackTask(
        runIdempotent(requestId, subject, 'okx-reconcile', {}, async payloadHash => {
          if (activeJob !== null) {
            throw new ContractError(409, 'job_in_progress', '存在正在运行的任务，请等待停止后再核单');
          }
          const config = store.getConfig();
          const resolved = accounts.resolve(config.accountSource);
          const uidLock = await accounts.acquireUidLock(resolved.uid);

          try {
            const acctCfg = await client.readAccountConfig(resolved.credentials, signal);
            if (acctCfg.uid !== resolved.uid) {
              throw new ContractError(409, 'uid_mismatch', 'OKX 返回 UID 与当前配置账户不一致');
            }
            // B-P1-5：严格核对本地持仓与全部未决任务归属 UID，杜绝跨账户核销
            assertOwnershipMatchesUid(acctCfg.uid);
            latestPosMode = acctCfg.posMode;

            const unresolved = store.listUnresolvedOrders();
            const notes: string[] = [];
            let stillUnresolvedCount = 0;
            const notFoundCandidates: OkxKoruOrderRecord[] = [];

            for (const order of unresolved) {
              if (order.status === 'prepared') {
                order.status = 'not_sent';
                order.updatedAt = now();
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单标记未发单 ${order.clOrdId} 写盘失败`);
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
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单异常重置 ${order.clOrdId} 写盘失败`);
                stillUnresolvedCount++;
                notes.push(`订单 ${order.clOrdId} 查单失败（${sanitizeErrorText(err)}），保留未决`);
                continue;
              }

              if (detail !== null) {
                order.notFoundChecks = 0;
                order.firstNotFoundAt = null;
                order.lastNotFoundAt = null;
                try {
                  await syncOrderDetailAndFills(resolved, order, detail, signal);
                } catch (err) {
                  order.status = 'uncertain';
                  order.errorMessage = sanitizeErrorText(err);
                  order.updatedAt = now();
                  commitOrBlockLedger(() => store.recordOrderProgress(order), `核单同步成交失败写盘（${order.clOrdId}）`);
                  stillUnresolvedCount++;
                  notes.push(`订单 ${order.clOrdId} 成交明细核对失败（${sanitizeErrorText(err)}），保留未决`);
                  continue;
                }

                // B-P0-1：统一按 bookedFilledSz/bookedFee 计算待入账增量并同事务入账
                commitOrBlockLedger(
                  () =>
                    bookOrderFillDeltaInTx({
                      order,
                      bindingUid: resolved.uid,
                      accountSource: resolved.source,
                      posMode: acctCfg.posMode,
                    }),
                  `核单入账 ${order.clOrdId} 写盘失败`,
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

            // B-P0-2 / RB2-P2-1（L091）：全部 queryOrder 与 readOrderFills 完成后统一拉取新鲜挂单与持仓
            const pending = await client.readPendingOrders(resolved.credentials, signal);
            const remotePositions = await client.readPositions(resolved.credentials, acctCfg.posMode, signal);
            const extracted = extractRemoteLegQuantities(remotePositions);
            const pendingByClOrdId = new Set(pending.orders.map(o => o.clOrdId).filter(Boolean));
            const pendingByOrdId = new Set(pending.orders.map(o => o.ordId).filter(Boolean));
            const freshLedgerForEvidence = store.getLedgerState();

            for (const order of notFoundCandidates) {
              const tCheck = now();
              // B-P2-2：已受理过且存在 remoteOrdId 的订单禁止判为 not_created（可能已超 7 天归档）
              if (order.remoteOrdId !== null) {
                order.status = 'uncertain';
                order.updatedAt = tCheck;
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单保留已受理未决单 ${order.clOrdId} 写盘失败`);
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
                (order.instId === OKX_EWY_INST_ID && order.side === 'buy' && cmp(extracted.ewyLong, freshLedgerForEvidence.position.ewyQty) > 0)
                || (order.instId === OKX_EWY_INST_ID && order.side === 'sell' && cmp(extracted.ewyLong, freshLedgerForEvidence.position.ewyQty) < 0)
                || (order.instId === OKX_KORU_INST_ID && order.side === 'sell' && cmp(extracted.koruShort, freshLedgerForEvidence.position.koruQty) > 0)
                || (order.instId === OKX_KORU_INST_ID && order.side === 'buy' && cmp(extracted.koruShort, freshLedgerForEvidence.position.koruQty) < 0);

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
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单标记未建单 ${order.clOrdId} 写盘失败`);
                notes.push(`订单 ${order.clOrdId} 确认为未建单（not_created）`);
              } else {
                order.status = 'uncertain';
                order.updatedAt = tCheck;
                commitOrBlockLedger(() => store.recordOrderProgress(order), `核单保留未决 ${order.clOrdId} 写盘失败`);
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

            // 清理已不在新鲜挂单列表中的 L234 屏障
            for (const barrier of store.getSettledBarriers()) {
              if (!pendingByClOrdId.has(barrier.clOrdId) && !pendingByOrdId.has(barrier.remoteOrdId)) {
                commitOrBlockLedger(() => store.deleteSettledBarrier(barrier.clOrdId), '核单清理 L234 屏障写盘失败');
              }
            }

            // 同步最新公开行情以核验 3:1 平衡及推荐修复方向（缺新鲜指数价按 B-P1-4 fail-closed）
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

            const latestLedger = store.getLedgerState();
            const block = isLedgerBlocked();
            const localMatchesRemote =
              cmp(latestLedger.position.ewyQty, extracted.ewyLong) === 0
              && cmp(latestLedger.position.koruQty, extracted.koruShort) === 0;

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
                // B-P0-2：归零转 flat 必须同时满足 localMatchesRemote，本地非零绝不静默清零
                latestLedger.position.status = 'flat';
                latestLedger.position.ewyQty = '0';
                latestLedger.position.ewyAvgPx = null;
                latestLedger.position.koruQty = '0';
                latestLedger.position.koruAvgPx = null;
                latestLedger.position.initialEwyNotionalUsd = 0;
                latestLedger.position.bindingUid = null;
                latestLedger.position.accountSource = null;
                latestLedger.position.posMode = null;
                latestLedger.position.attentionReason = null;
                latestLedger.position.closedAt = t;
                latestLedger.position.revision++;
                latestLedger.position.updatedAt = t;
                resolvedClean = true;
              } else if (!ewyZero && !koruZero && balanced && localMatchesRemote) {
                latestLedger.position.status = 'open';
                latestLedger.position.attentionReason = null;
                latestLedger.position.revision++;
                latestLedger.position.updatedAt = t;
                resolvedClean = true;
              } else if (ewyZero && koruZero && !localMatchesRemote) {
                notes.push('本地台账持仓非零而远端持仓为 0，账实不符，禁止单次核单静默归零，请核实后执行 L233 人工交接（handoff flat_confirm）');
              }
            }

            const jobHex14 = randomBytes(7).toString('hex');
            const message = notes.length > 0
              ? notes.join('；')
              : resolvedClean
                ? '核单通过：无未决订单与活动挂单，台账与远端实仓一致'
                : `核单完成：远端 EWY 多=${extracted.ewyLong}、KORU 空=${extracted.koruShort}，活动挂单=${pending.orders.length}、条件单=${pending.algos.length}`;

            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'reconcile',
              status: 'completed',
              bindingUid: resolved.uid,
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

            const result: OkxKoruReconcileResult = {
              job: maskJobForView(job),
              position: maskPositionForView(latestLedger.position),
              resolved: resolvedClean,
              remoteEwyLong: extracted.ewyLong,
              remoteKoruShort: extracted.koruShort,
              pendingOrderCount: pending.orders.length,
              pendingAlgoCount: pending.algos.length,
              recommendedRepair,
              message,
            };

            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.saveLedgerState(latestLedger);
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
                  responseJson: JSON.stringify(result),
                  acceptedAt: t,
                });
              });
            }, '核单结果终态写盘失败');

            return result;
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

      if (store.listUnresolvedOrders().length > 0) {
        throw new ContractError(409, 'unresolved_orders_exist', '仍有未终态或 uncertain 订单，请先执行原号核单（reconcile）');
      }

      const config = store.getConfig();
      const ledger = store.getLedgerState();
      const resolved = accounts.resolve(config.accountSource);
      const remote = await preflightRemoteState(resolved, signal, {
        allowRemotePosition: true,
        expectedUid: ledger.position.bindingUid,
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
          residualDescription = `EWY 多头 ${remoteEwy} 对应目标 KORU 空头 ${expectedKoru}，当前缺口 ${qty} 张，补空对冲`;
        } else if (cmp(expectedEwy, remoteEwy) > 0 && cmp(sub(expectedEwy, remoteEwy), ewyMinSz) >= 0) {
          instId = OKX_EWY_INST_ID;
          side = 'buy';
          reduceOnly = false;
          qty = floorToStep(sub(expectedEwy, remoteEwy), ewyLotSz);
          limitPx = computeIocLimitPx('buy', latestEwy.bestAsk, slippageBp, ewyTickSz);
          residualDescription = `KORU 空头 ${remoteKoru} 对应目标 EWY 多头 ${expectedEwy}，当前缺口 ${qty} 股，补多对冲`;
        } else {
          throw new ContractError(409, 'no_residual_to_repair', '双腿实仓敞口已平衡，无需限价补齐');
        }

        const sym = instId === OKX_EWY_INST_ID ? OKX_EWY_SYMBOL : OKX_KORU_SYMBOL;
        const conflicts = options.checkOkxL205Conflict?.(resolved.uid, [sym], 'repair') ?? [];
        if (conflicts.length > 0) {
          throw new ContractError(409, 'l205_conflict', `L205 跨模块冲突阻断补齐：${conflicts.join('、')}`);
        }
      } else {
        // reduce_residual：只减多余残腿（L084 放行）
        if (isZero(remoteKoru) && !isZero(remoteEwy)) {
          instId = OKX_EWY_INST_ID;
          side = 'sell';
          reduceOnly = true;
          qty = floorToStep(remoteEwy, ewyLotSz);
          limitPx = computeIocLimitPx('sell', latestEwy.bestBid, slippageBp, ewyTickSz);
          residualDescription = `远端仅有单边 EWY 多头残腿 ${remoteEwy} 股，只减卖出平清`;
        } else if (isZero(remoteEwy) && !isZero(remoteKoru)) {
          instId = OKX_KORU_INST_ID;
          side = 'buy';
          reduceOnly = true;
          qty = floorToStep(remoteKoru, koruLotSz);
          limitPx = computeIocLimitPx('buy', latestKoru.bestAsk, slippageBp, koruTickSz);
          residualDescription = `远端仅有单边 KORU 空头残腿 ${remoteKoru} 张，只减买入平清`;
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
            residualDescription = `EWY 多头超出 3:1 目标 ${qty} 股，只减卖出回归平衡`;
          } else if (cmp(remoteKoru, expectedKoru) > 0 && cmp(sub(remoteKoru, expectedKoru), koruMinSz) >= 0) {
            instId = OKX_KORU_INST_ID;
            side = 'buy';
            reduceOnly = true;
            qty = floorToStep(sub(remoteKoru, expectedKoru), koruLotSz);
            limitPx = computeIocLimitPx('buy', latestKoru.bestAsk, slippageBp, koruTickSz);
            residualDescription = `KORU 空头超出 3:1 目标 ${qty} 张，只减买入回归平衡`;
          } else {
            throw new ContractError(409, 'no_residual_to_repair', '未发现需只减清理的多余残腿');
          }
        } else {
          throw new ContractError(409, 'no_residual_to_repair', '远端双腿持仓均为 0，无需残腿修复');
        }
      }

      const preview: OkxKoruRepairPreview = {
        previewId: `okp-rep-${randomUUID().slice(0, 12)}`,
        expiresAt: now() + PREVIEW_TTL_MS,
        positionRevision: ledger.position.revision,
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
        warnings,
      };

      putPreview({
        kind: 'repair',
        preview,
        uid: resolved.uid,
        accountSource: config.accountSource,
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
        const resolved = accounts.resolve(config.accountSource);
        if (resolved.uid !== cached.uid) {
          throw new ContractError(409, 'uid_mismatch', '账户 UID 在预览后已变更');
        }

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
            // B-P2-4：持锁后复核 L205 跨模块冲突（hedge_fill 按 repair，reduce_residual 按 close）
            const repairSym = pv.instId === OKX_EWY_INST_ID ? OKX_EWY_SYMBOL : OKX_KORU_SYMBOL;
            const repairAction = pv.mode === 'hedge_fill' ? 'repair' : 'close';
            const repairConflicts = options.checkOkxL205Conflict?.(resolved.uid, [repairSym], repairAction) ?? [];
            if (repairConflicts.length > 0) {
              throw new ContractError(409, 'l205_conflict', `L205 跨模块冲突阻断残腿修复：${repairConflicts.join('、')}`);
            }

            const remote = await preflightRemoteState(resolved, signal, {
              allowRemotePosition: true,
              expectedUid: ledger.position.bindingUid,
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
              summary: `残腿修复（${pv.mode}）：${pv.instId} ${pv.side} ${pv.qty}`,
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
                responseJson: JSON.stringify({ job: maskJobForView(job), position: maskPositionForView(store.getLedgerState().position) }),
                acceptedAt: startTs,
              });
            });

            activeJob = job;
            jobActivated = true;
            let remQty = pv.qty;
            const role: 'rh' | 'rr' = pv.mode === 'hedge_fill' ? 'rh' : 'rr';

            for (let attempt = 0; attempt < MAX_HEDGE_RETRIES; attempt++) {
              if (cmp(remQty, cached.specMinSz) < 0) break;
              if (attempt > 0) {
                job.hedgeRetryCount++;
                commitOrBlockLedger(() => store.upsertJob(job), '残腿修复重试计数写盘失败');
              }
              try {
                await withPhaseSignal(settleTimeoutMs, sig => refreshMarketInternal(sig));
              } catch (err) {
                const pos = markJobAndPositionAttention(job, `残腿修复 ${pv.instId} 盘口刷新失败：${sanitizeErrorText(err)}`, 'repair-book');
                const maskedJob = maskJobForView(job);
                const maskedPos = maskPositionForView(pos);
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                return { job: maskedJob, position: maskedPos };
              }
              const f = evaluateMarketFreshness(latestEwy, latestKoru, config, now());
              const leg = pv.instId === OKX_EWY_INST_ID ? latestEwy : latestKoru;
              const refPx = pv.side === 'buy' ? leg.bestAsk : leg.bestBid;
              if (!f.bookFresh || !refPx) {
                const pos = markJobAndPositionAttention(job, `残腿修复 ${pv.instId} 盘口不新鲜或缺失：${f.staleReason ?? ''}`, 'repair-book');
                const maskedJob = maskJobForView(job);
                const maskedPos = maskPositionForView(pos);
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                return { job: maskedJob, position: maskedPos };
              }
              const iocPx = computeIocLimitPx(pv.side, refPx, pv.slippageBp, cached.specTickSz);
              const res = await runSingleIocOrder({
                resolved,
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
                const pos = markJobAndPositionAttention(job, res.reason, 'repair');
                const maskedJob = maskJobForView(job);
                const maskedPos = maskPositionForView(pos);
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                return { job: maskedJob, position: maskedPos };
              }
              if (res.outcome === 'rejected' || res.outcome === 'not_sent') {
                const pos = markJobAndPositionAttention(job, `残腿修复单被拒/未发出：${res.message}`, 'repair-rejected');
                const maskedJob = maskJobForView(job);
                const maskedPos = maskPositionForView(pos);
                try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
                return { job: maskedJob, position: maskedPos };
              }
              if (!isZero(res.filledSz)) {
                remQty = cmp(remQty, res.filledSz) > 0 ? sub(remQty, res.filledSz) : '0';
              }
            }

            if (cmp(remQty, cached.specMinSz) >= 0) {
              const pos = markJobAndPositionAttention(
                job,
                `残腿修复重试 ${MAX_HEDGE_RETRIES} 次后仍有 ${remQty} 未成交`,
                'repair-exhausted',
              );
              const maskedJob = maskJobForView(job);
              const maskedPos = maskPositionForView(pos);
              try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
              return { job: maskedJob, position: maskedPos };
            }

            // B-P2-1：修复后重读远端实仓加 try/catch 并校验无逐仓/反向仓，异常或违规立即转 attention
            let afterPosList: OkxRemotePosition[];
            try {
              afterPosList = await withPhaseSignal(settleTimeoutMs, sig =>
                client.readPositions(resolved.credentials, posMode, sig),
              );
            } catch (err) {
              const pos = markJobAndPositionAttention(job, `残腿修复成交后重读远端持仓失败：${sanitizeErrorText(err)}`, 'repair-read-pos');
              const maskedJob = maskJobForView(job);
              const maskedPos = maskPositionForView(pos);
              try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
              return { job: maskedJob, position: maskedPos };
            }
            const after = extractRemoteLegQuantities(afterPosList);
            if (after.hasIsolated || !isZero(after.ewyShort) || !isZero(after.koruLong)) {
              const issue = after.hasIsolated ? '存在逐仓（isolated）持仓' : '存在反向持仓（EWY 空或 KORU 多）';
              const pos = markJobAndPositionAttention(job, `残腿修复成交后远端仓位异常（${issue}），转人工核对`, 'repair-pos-invalid');
              const maskedJob = maskJobForView(job);
              const maskedPos = maskPositionForView(pos);
              try { store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos })); } catch { /* ignore */ }
              return { job: maskedJob, position: maskedPos };
            }

            const curLedger = store.getLedgerState();
            const endTs = now();
            curLedger.position.ewyQty = after.ewyLong;
            curLedger.position.koruQty = after.koruShort;
            if (after.ewyLongPos?.avgPx) curLedger.position.ewyAvgPx = after.ewyLongPos.avgPx;
            if (after.koruShortPos?.avgPx) curLedger.position.koruAvgPx = after.koruShortPos.avgPx;

            if (isZero(after.ewyLong) && isZero(after.koruShort)) {
              curLedger.position.status = 'flat';
              curLedger.position.ewyAvgPx = null;
              curLedger.position.koruAvgPx = null;
              curLedger.position.initialEwyNotionalUsd = 0;
              curLedger.position.bindingUid = null;
              curLedger.position.accountSource = null;
              curLedger.position.posMode = null;
              curLedger.position.attentionReason = null;
              curLedger.position.closedAt = endTs;
            } else {
              curLedger.position.status = 'open';
              curLedger.position.bindingUid = resolved.uid;
              curLedger.position.accountSource = resolved.source;
              curLedger.position.posMode = posMode;
              curLedger.position.attentionReason = null;
              curLedger.position.openedAt = curLedger.position.openedAt ?? endTs;
              if (curLedger.position.initialEwyNotionalUsd <= 0 && latestEwy.indexPrice) {
                curLedger.position.initialEwyNotionalUsd = round2(Number(after.ewyLong) * Number(latestEwy.indexPrice));
              }
            }
            curLedger.position.revision++;
            curLedger.position.updatedAt = endTs;
            curLedger.updatedAt = endTs;

            job.completedSlices = 1;
            job.status = 'completed';
            job.finishedAt = endTs;
            job.updatedAt = endTs;
            job.summary = `残腿修复完成：远端 EWY 多=${after.ewyLong}，KORU 空=${after.koruShort}，状态恢复为 ${curLedger.position.status}`;

            const maskedJob = maskJobForView(job);
            const maskedPos = maskPositionForView(curLedger.position);
            commitOrBlockLedger(() => {
              store.transaction(() => {
                store.upsertJob(job);
                store.saveLedgerState(curLedger);
                store.updateTradeRequestResponse(requestId, JSON.stringify({ job: maskedJob, position: maskedPos }));
              });
            }, '残腿修复完成终态写盘失败');

            emitAlert(
              `okx-koru-repair:${job.id}`,
              'exdiv-arb-progress',
              `okx-koru:repair:${job.id}`,
              `【除息 OKX 原生残腿修复】${job.summary}`,
            );

            return { job: maskedJob, position: maskedPos };
          } finally {
            if (jobActivated) {
              activeJob = null;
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
          // F-P2-4：清洗可选交接审计备注（去控制字符、trim、限 200 字）
          const cleanNote = typeof body.note === 'string'
            ? body.note.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
            : '';
          const noteSuffix = cleanNote ? `；备注：${cleanNote}` : '';

          const config = store.getConfig();
          const resolved = accounts.resolve(config.accountSource);
          const uidLock = await accounts.acquireUidLock(resolved.uid);

          try {
            const acctCfg = await client.readAccountConfig(resolved.credentials, signal);
            if (acctCfg.uid !== resolved.uid) {
              throw new ContractError(409, 'uid_mismatch', 'OKX 返回 UID 与当前配置账户不一致');
            }
            // B-P1-5：严格核对本地持仓与未决任务归属 UID，禁止跨账户交接核销
            assertOwnershipMatchesUid(acctCfg.uid);
            latestPosMode = acctCfg.posMode;

            // L233：第 1 次独立远端核查（0 活动挂单 + 0 条件单）
            const pending1 = await client.readPendingOrders(resolved.credentials, signal);
            if (pending1.orders.length > 0 || pending1.algos.length > 0) {
              throw new ContractError(
                409,
                'handoff_open_orders',
                `L233 第 1 次独立核查发现远端仍有活动挂单（${pending1.orders.length}）或条件单（${pending1.algos.length}），拒绝人工交接`,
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
                `L233 第 1 次独立核查发现远端仍有持仓（EWY 多=${pos1.ewyLong}，KORU 空=${pos1.koruShort}），禁止全平交接`,
              );
            }

            // 强制等待 >= handoffReadGapMs（默认 3 秒）后再做第 2 次独立核查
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
                `L233 第 2 次独立核查发现远端仍有活动挂单（${pending2.orders.length}）或条件单（${pending2.algos.length}），拒绝人工交接`,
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
                `L233 第 2 次独立核查发现远端仍有持仓（EWY 多=${pos2.ewyLong}，KORU 空=${pos2.koruShort}），禁止全平交接`,
              );
            }

            const t = now();
            const jobHex14 = randomBytes(7).toString('hex');
            const baseMessage = mode === 'flat_confirm'
              ? 'L233 两次独立核查均确认 0 挂单 0 条件单且双腿归零，已完成全平人工交接'
              : `L233 两次独立核查均确认 0 挂单 0 条件单，已将本地台账同步为远端实仓（EWY 多=${pos2.ewyLong}，KORU 空=${pos2.koruShort}）`;
            const message = `${baseMessage}${noteSuffix}`;

            const job: OkxKoruJob = {
              id: `okj-${jobHex14}`,
              requestId,
              action: 'handoff',
              status: 'completed',
              bindingUid: resolved.uid,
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

            const ledger = store.getLedgerState();
            ledger.settledOrderBarriers = {};
            ledger.ledgerBlocked = false;
            ledger.ledgerBlockReason = null;

            if (mode === 'flat_confirm' || (isZero(pos2.ewyLong) && isZero(pos2.koruShort))) {
              ledger.position.status = 'flat';
              ledger.position.ewyQty = '0';
              ledger.position.ewyAvgPx = null;
              ledger.position.koruQty = '0';
              ledger.position.koruAvgPx = null;
              ledger.position.initialEwyNotionalUsd = 0;
              ledger.position.bindingUid = null;
              ledger.position.accountSource = null;
              ledger.position.posMode = null;
              ledger.position.attentionReason = null;
              ledger.position.closedAt = t;
            } else {
              ledger.position.status = 'open';
              ledger.position.ewyQty = pos2.ewyLong;
              ledger.position.ewyAvgPx = pos2.ewyLongPos?.avgPx ?? ledger.position.ewyAvgPx;
              ledger.position.koruQty = pos2.koruShort;
              ledger.position.koruAvgPx = pos2.koruShortPos?.avgPx ?? ledger.position.koruAvgPx;
              ledger.position.bindingUid = resolved.uid;
              ledger.position.accountSource = resolved.source;
              ledger.position.posMode = acctCfg.posMode;
              ledger.position.attentionReason = null;
              ledger.position.openedAt = ledger.position.openedAt ?? t;
              ledger.position.closedAt = null;
              if (ledger.position.initialEwyNotionalUsd <= 0) {
                const refPx = latestEwy.indexPrice ?? pos2.ewyLongPos?.avgPx ?? pos2.ewyLongPos?.markPx;
                if (refPx) {
                  ledger.position.initialEwyNotionalUsd = round2(Number(pos2.ewyLong) * Number(refPx));
                }
              }
            }
            ledger.position.revision++;
            ledger.position.updatedAt = t;
            ledger.updatedAt = t;

            const unresolvedOrders = store.listUnresolvedOrders();
            const result: OkxKoruHandoffResult = {
              job: maskJobForView(job),
              position: maskPositionForView(ledger.position),
              mode,
              message,
            };

            store.transaction(() => {
              for (const o of unresolvedOrders) {
                o.status = o.status === 'prepared' ? 'not_sent' : 'canceled';
                o.errorMessage = `L233 人工双读交接结清（${mode}）`;
                o.updatedAt = t;
                store.recordOrderProgress(o);
              }
              store.saveLedgerState(ledger);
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
                responseJson: JSON.stringify(result),
                acceptedAt: t,
              });
            });

            memoryLedgerBlocked = false;
            memoryLedgerBlockReason = null;

            emitAlert(
              `okx-koru-handoff:${job.id}`,
              'exdiv-arb-progress',
              `okx-koru:handoff:${job.id}`,
              `【除息 OKX 原生人工交接】${message}`,
            );

            return result;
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
      const hasActive = hasActivePositionOrJob();
      const uid = ledger.position.bindingUid ?? activeJob?.bindingUid ?? accounts.peekUid(config.accountSource);
      const accountSource = ledger.position.accountSource ?? config.accountSource;
      return {
        degradedReason: null,
        uid,
        accountSource,
        busySymbols: hasActive ? [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL] : [],
        hasActivePositionOrJob: hasActive,
        usesNativeOkxAccount: config.accountSource === 'native' || ledger.position.accountSource === 'native',
        usesOilOkxAccount: config.accountSource === 'oil' || ledger.position.accountSource === 'oil',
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
