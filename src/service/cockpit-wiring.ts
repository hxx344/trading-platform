// 全平台总览驾驶舱与一键全局急停的执行服务接线层（docs/global-risk.md）：
// - 集中封装所有策略模块的只读快照采集器与急停执行目标，使 src/service/main.ts 仅需极简数行调用
// - 遵守四进程隔离：仅经 DexForward IPC 访问 DEX 价差，严禁导入 src/varlighter/**
import { setTimeout as delay } from 'node:timers/promises';
import { DexOutcomeUnknown } from '../dex/ipc.ts';
import type { ExecutorModule } from '../executor-module.ts';
import type { CredentialReuseManager } from './credential-reuse.ts';
import type { DexForward } from './dex.ts';
import type { CrossExLiveAccountSnapshot, GateMarginCache } from './gate-margin-cache.ts';
import { cockpitHttp, type CockpitHttpViews } from './cockpit-http.ts';
import type { LossBreaker } from './loss-breaker.ts';
import { collectGlobalRiskOverview, type GlobalRiskCollectors, type GlobalRiskOverview } from './global-risk.ts';
import {
  createKillSwitchController,
  KillSwitchUnknownError,
  type KillSwitchAlertHook,
  type KillSwitchController,
  type KillSwitchModuleContext,
  type KillSwitchModuleOutcome,
  type KillSwitchTarget,
} from './kill-switch.ts';

type JsonObj = Record<string, unknown>;
const isObj = (v: unknown): v is JsonObj => v !== null && typeof v === 'object' && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function extractApyxActiveOrders(view: unknown): {
  cowOrders: JsonObj[];
  kyberOrders: JsonObj[];
  liveCowOrders: JsonObj[];
  liveKyberOrders: JsonObj[];
} {
  if (!isObj(view)) return { cowOrders: [], kyberOrders: [], liveCowOrders: [], liveKyberOrders: [] };
  const topMode = strOrNull(view.mode);
  const cowOrders = Array.isArray(view.activeOrders) ? view.activeOrders.filter(isObj) : [];
  // Align with global-risk.ts: production stateView() nests Kyber orders under kyber.activeOrders,
  // while overview/legacy snapshots expose top-level activeKyberOrders. Merge & deduplicate both.
  const kyberRaw = [
    ...(Array.isArray(view.activeKyberOrders) ? view.activeKyberOrders : []),
    ...(isObj(view.kyber) && Array.isArray(view.kyber.activeOrders) ? view.kyber.activeOrders : []),
  ].filter(isObj);
  const seenKyber = new Set<string>();
  const kyberOrders = kyberRaw.filter(o => {
    const id = strOrNull(o.orderHash) ?? strOrNull(o.orderUid) ?? strOrNull(o.id);
    if (!id) return true;
    if (seenKyber.has(id)) return false;
    seenKyber.add(id);
    return true;
  });
  // Fail-closed: only orders explicitly marked observe/shadow (or inheriting observe/shadow) are non-live.
  const isLiveOrder = (o: JsonObj): boolean => {
    const m = strOrNull(o.mode) ?? topMode;
    return m !== 'observe' && m !== 'shadow';
  };
  return {
    cowOrders,
    kyberOrders,
    liveCowOrders: cowOrders.filter(isLiveOrder),
    liveKyberOrders: kyberOrders.filter(isLiveOrder),
  };
}

export interface CockpitWiringInput {
  dir: string;
  now?: () => number;
  log?: (line: string) => void;
  moduleTimeoutMs?: number;
  alert?: KillSwitchAlertHook;
  asset?: GlobalRiskCollectors['asset'];
  executor?: {
    unfinished(): string[];
    confirmedJobStops(ids: readonly string[]): number | null;
    handoffs?(): { items: unknown[]; next: number | null };
    requestStop(jobId: string, requestId: string, session: string): unknown;
    nativeConfigured(): boolean;
    nativeState(): unknown;
    nativeOverviewState?(): unknown;
    stopNative(id: string, request: { requestId: string; session: string }): unknown;
  } | null;
  oilState?: () => unknown;
  oilRules?: {
    view(): unknown;
    overviewView?(): unknown;
    act(id: string, action: string, body: unknown, session?: string): unknown;
  } | null;
  hynixState?: () => unknown;
  goldoilState?: () => unknown;
  apyx?: {
    view?(): unknown;
    exec?: {
      stateView(options?: { touch?: boolean }): unknown;
      overviewState?(): unknown;
      emergencyCancel(input: { requestId: string; expectedSessionId?: unknown }, subject: string): Promise<unknown>;
    };
    execError?: () => string | null;
    flashLoop?: {
      stateView(): unknown;
      overviewState?(): unknown;
      stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<unknown>;
      cancelAutoResume(): Promise<unknown>;
      busy?(): string[];
      preemptInFlightLiveTestOpens?(): {
        preempted: boolean;
        inFlightLiveTestOpens: number;
        pendingLiveTxs: number;
        unsettledLiveHedges: number;
      };
    };
    flashLoopError?: () => string | null;
  } | null;
  perpetualQuotes?: GlobalRiskCollectors['perpetualQuotes'];
  crossEx?: () => {
    readonlyState(): unknown;
    latestAccount?(): CrossExLiveAccountSnapshot | null;
    haltPortfolio?(requestId: string, subject: string): number;
    command(operation: 'control', body: unknown, subject: string): Promise<unknown>;
    preemptInFlight?(): {
      preempted: boolean;
      commanding: boolean;
      working: boolean;
    };
  } | undefined;
  fourLeg?: {
    engine: Pick<import('../exdiv-arb/bitget-koru/types.ts').BitgetKoruEngine, 'overview' | 'stopJob'> | undefined;
    degraded(): boolean;
  } | null;
  exdivArb?: {
    degradedReason(): string | null;
    engine?: {
      stateView(options?: { readonly?: boolean }): unknown;
      overviewState?(): unknown;
      saveAutoRule(raw: unknown, requestId: string, subject: string): unknown;
      saveKoruRebalanceConfig(raw: unknown, requestId: string, subject: string): unknown;
    };
  } | null;
  options?: {
    running(): boolean;
    views: {
      state(): unknown;
      rfq(): unknown;
      autoOpen(body: unknown, subject?: string): unknown;
      stop(taskId: string, body: unknown, subject?: string): unknown;
      rfqCancel(body: unknown, subject?: string): Promise<unknown>;
    };
  } | null;
  mev?: {
    state(): unknown;
    overviewStatus?(): unknown;
    stop(body?: unknown, subject?: string): unknown | Promise<unknown>;
  } | null;
  fundingbookState?: () => unknown;
  dexForward?: DexForward | null;
  monitorStatus?: () => unknown;
  capYtView?: () => unknown;
  fundingArbState?: () => unknown;
  tokenRegimeState?: () => unknown;
  alerts?: GlobalRiskCollectors['alerts'];
  credentialReuse?: CredentialReuseManager | null;
  deskRisk?: Pick<ReturnType<typeof import('./desk-risk.ts').createDeskRisk>, 'run' | 'stop'>;
  gateMarginCache?: GateMarginCache | null;
  nativeGateUidHash?: () => string | null;
  readL205?: (() => unknown) | null;
  lossBreaker?: LossBreaker;
}

export interface CockpitRuntime {
  controller: KillSwitchController;
  views: CockpitHttpViews;
  module: ExecutorModule;
  invalidateOverview(options?: { includeDex?: boolean }): void;
  close(): void;
}

const OVERVIEW_COALESCE_MS = 1_000;
const DEX_CACHE_TTL_MS = 3_000;
const DEX_CACHE_MAX_STALE_MS = 15_000;
const DEX_CACHE_ACTIVE_WINDOW_MS = 30_000;
const DEX_IPC_TIMEOUT_MS = 1_200;
const DEX_COLD_WAIT_MS = 500;

function waitBounded(promise: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, timeoutMs));
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
    void promise.then(done, done);
  });
}

// Only read after issuing all stop commands. The module's existing timeout also bounds slow IPC reads.
async function confirmStopCount(signal: AbortSignal, read: () => number | null | Promise<number | null>): Promise<number | null> {
  // Options waits for its 3 s sampler before finishing. Leave time for readback within the default 8 s.
  for (const ms of [0, 50, 100, 200, 400, 800, 1600, 1600, 1600]) {
    if (ms) await delay(ms, undefined, { signal });
    signal.throwIfAborted();
    try {
      const result = await read();
      if (result !== null) return result;
    } catch (error) {
      throw new KillSwitchUnknownError(`停机后核对失败：${errMessage(error)}`);
    }
  }
  return null;
}

const OPTIONS_ACTIVE_TASK_STATUSES = new Set(['accepted', 'running', 'stopping', 'recovering', 'recovery_needed']);
const OPTIONS_TERMINAL_TASK_STATUSES = new Set(['completed', 'partial', 'stopped', 'failed']);
const OPTIONS_TERMINAL_RFQ_STATUSES = new Set(['filled', 'canceled', 'cancelled', 'expired', 'failed']);

function extractOptionsTaskList(state: unknown): JsonObj[] {
  if (!isObj(state)) return [];
  if (Array.isArray(state.tasks)) return state.tasks.filter(isObj);
  if (isObj(state.tasks)) return Object.values(state.tasks).filter(isObj);
  return [];
}

function optionsRfq(view: unknown): JsonObj | null {
  if (!isObj(view)) return null;
  return [view.rfq, view.active, view.current].find(isObj) ?? null;
}

function confirmedOptionStops(state: unknown, rfqView: unknown, taskIds: string[], rfqId: string | null): number | null {
  // History is bounded. busy and pendingOrders cover the entire task set and journal, including admissions.
  if (!isObj(state) || state.busy !== false || state.rfqActive === true || !isObj(state.schedule) || state.schedule.enabled !== false || state.schedule.stopPending
    || !isObj(state.reconciliation) || state.reconciliation.pendingOrders !== 0
    || (Array.isArray(state.orders) && state.orders.some(o => !isObj(o) || o.terminal !== true))
    || !isObj(rfqView) || rfqView.finished !== true) return null;
  const tasks = extractOptionsTaskList(state);
  if ((!Array.isArray(state.tasks) && !isObj(state.tasks)) || tasks.length !== Object.keys(state.tasks).length
    || tasks.some(t => !strOrNull(t.id) || typeof t.status !== 'string' || !OPTIONS_TERMINAL_TASK_STATUSES.has(t.status))) return null;
  const byId = new Map(tasks.map(t => [t.id, t.status]));
  if (byId.size !== tasks.length || taskIds.some(id => !byId.has(id))) return null;
  const rfq = optionsRfq(rfqView);
  const status = String(rfq?.status ?? '').toLowerCase();
  if ((rfq && !OPTIONS_TERMINAL_RFQ_STATUSES.has(status)) || (rfqId && rfq?.rfqId !== rfqId)) return null;
  // A fill that raced cancellation may also be terminal. Never report it as cancelled.
  return taskIds.filter(id => byId.get(id) === 'stopped').length + Number(!!rfqId && (status === 'canceled' || status === 'cancelled'));
}

// Historical unknown/fill flags survive manual review. The separate ledger tracks what still needs review.
function orderBenchClear(view: unknown): view is JsonObj {
  return isObj(view) && view.active === null && Array.isArray(view.pending) && view.pending.length === 0
    && !view.legacy && !view.ledgerUnavailable;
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

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildKillSwitchTargets(input: CockpitWiringInput): KillSwitchTarget[] {
  const targets: KillSwitchTarget[] = [];

  // 1. 原油 / 海力士自动规则
  targets.push({
    module: 'oil-rules',
    label: '原油/海力士自动规则',
    enabled: () => Boolean(input.oilRules),
    async execute(ctx: KillSwitchModuleContext): Promise<KillSwitchModuleOutcome> {
      const rules = input.oilRules!;
      const view = rules.view();
      if (!isObj(view) || view.available === false) {
        return {
          status: 'failed',
          message: '原油/海力士自动规则库不可用，无法确认停用',
          error: isObj(view) ? (strOrNull(view.error) ?? 'rules_unavailable') : 'rules_unavailable',
        };
      }
      const list = Array.isArray(view.rules) ? view.rules.filter(isObj) : [];
      let paused = 0;
      const errors: string[] = [];
      for (const r of list) {
        const id = strOrNull(r.id);
        const revision = numOrNull(r.revision);
        if (!id || revision === null) continue;
        const live = isObj(r.live) ? r.live : null;
        try {
          if (r.mode === 'live' && live?.enabled === true) {
            rules.act(id, 'disable', { revision, requestId: ctx.deriveExecutionRequestId(`oil-rule:${id}`) }, ctx.sessionId);
            paused += 1;
          } else if (r.mode === 'observe' && r.observing === true) {
            rules.act(id, 'stop', { revision }, ctx.sessionId);
            paused += 1;
          }
        } catch (error) {
          errors.push(`${id.slice(0, 8)}: ${errMessage(error)}`);
        }
      }
      if (errors.length > 0) {
        return { status: 'failed', pausedCount: paused, message: `部分规则停用失败（已停 ${paused}，失败 ${errors.length}）`, error: errors.join('；') };
      }
      return paused > 0
        ? { status: 'paused', pausedCount: paused, message: `已停用 ${paused} 条自动规则` }
        : { status: 'idle', message: '无运行中的原油/海力士自动规则' };
    },
  });

  // 2. 原生跨所套利自动规则
  targets.push({
    module: 'native-spread',
    label: '原生跨所自动规则',
    enabled: () => Boolean(input.executor && input.executor.nativeConfigured()),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const exec = input.executor!;
      const state = exec.nativeState();
      const rules = isObj(state) && Array.isArray(state.rules) ? state.rules.filter(isObj) : [];
      const active = rules.filter(r => typeof r.id === 'string' && typeof r.phase === 'string' && r.phase !== 'ended');
      if (active.length === 0) return { status: 'idle', message: '无运行中的原生跨所规则' };
      let paused = 0;
      const errors: string[] = [];
      for (const r of active) {
        const id = r.id as string;
        try {
          exec.stopNative(id, { requestId: ctx.deriveExecutionRequestId(`native:${id}`), session: ctx.sessionId });
          paused += 1;
        } catch (error) {
          errors.push(`${id.slice(0, 8)}: ${errMessage(error)}`);
        }
      }
      if (errors.length > 0) {
        return { status: 'failed', pausedCount: paused, message: `部分原生规则停止失败（已停 ${paused}，失败 ${errors.length}）`, error: errors.join('；') };
      }
      return { status: 'paused', pausedCount: paused, message: `已停止 ${paused} 条原生跨所规则` };
    },
  });

  // 3. 双腿执行器在途任务
  targets.push({
    module: 'executor-jobs',
    label: '双腿执行在途任务',
    enabled: () => Boolean(input.executor),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const exec = input.executor!;
      const unfinished = exec.unfinished();
      const errors: string[] = [];
      for (const jobId of unfinished) {
        try {
          exec.requestStop(jobId, ctx.deriveExecutionRequestId(`job:${jobId}`), ctx.sessionId);
        } catch (error) {
          errors.push(`${jobId.slice(0, 8)}: ${errMessage(error)}`);
        }
      }
      if (errors.length > 0) {
        return { status: 'failed', message: `在途任务停止请求失败 ${errors.length} 项，请核对并重试`, error: errors.join('；') };
      }
      const cancelled = await confirmStopCount(ctx.signal, () => exec.confirmedJobStops(unfinished));
      if (cancelled === null) {
        const history = exec.handoffs?.();
        const pending = history?.items.length ? `另有 ${history.items.length}${history.next ? '+' : ''} 笔历史接管委托未核清，请查看历史待核`
          : '仍有在途任务、合约锁或未结委托，请核对后重试';
        return { status: 'unknown', message: `本轮已提交 ${unfinished.length} 个任务的停发请求。${pending}`, error: '尚未确认全部停止' };
      }
      return cancelled > 0
        ? { status: 'cancelled', cancelledCount: cancelled, message: `已核实 ${cancelled} 个双腿任务停止，无未结委托` }
        : { status: 'idle', message: '无未结束的执行任务和待核委托' };
    },
  });

  // 4. Apyx 脱锚执行（冻结新开仓 + 紧急撤销在途 CoW 买单 + 中止自动恢复）
  targets.push({
    module: 'apyx-exec',
    label: 'Apyx 脱锚执行',
    enabled: () => Boolean(input.apyx && (input.apyx.exec || input.apyx.execError?.())),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const exec = input.apyx?.exec;
      if (!exec) {
        return {
          status: 'failed',
          message: 'Apyx CoW 执行引擎不可用，无法确认链上买单状态',
          error: input.apyx?.execError?.() ?? 'exec_unavailable',
        };
      }
      const before = exec.stateView({ touch: false });
      const status = isObj(before) ? strOrNull(before.status) : null;
      const beforeOrders = extractApyxActiveOrders(before);
      const beforeCowOrders = beforeOrders.cowOrders.length;
      const beforeKyberOrders = beforeOrders.kyberOrders.length;
      const beforeTotalOrders = beforeCowOrders + beforeKyberOrders;
      const autoResume = isObj(before) && isObj(before.autoResume) ? strOrNull(before.autoResume.state) : null;
      const autoPending = autoResume === 'pending' || autoResume === 'retrying';
      if (status !== 'running' && status !== 'paused' && beforeTotalOrders === 0 && !autoPending) {
        return { status: 'idle', message: `脱锚执行处于 ${status ?? 'stopped'} 且无在途 CoW/Kyber 买单` };
      }
      await exec.emergencyCancel({ requestId: ctx.deriveUuid('emergency') }, ctx.sessionId);
      const after = exec.stateView({ touch: false });
      const afterStatus = isObj(after) ? strOrNull(after.status) : null;
      const afterOrders = extractApyxActiveOrders(after);
      const afterCowOrders = afterOrders.cowOrders.length;
      const afterKyberOrders = afterOrders.kyberOrders.length;
      const afterLiveCowOrders = afterOrders.liveCowOrders.length;
      const afterLiveKyberOrders = afterOrders.liveKyberOrders.length;
      const afterTotalOrders = afterCowOrders + afterKyberOrders;
      const afterLiveTotalOrders = afterLiveCowOrders + afterLiveKyberOrders;
      if (afterStatus !== 'halted') {
        return { status: 'failed', message: `急停后状态仍为 ${afterStatus ?? 'unknown'}，请人工核对`, error: 'not_halted' };
      }
      if (afterLiveTotalOrders > 0 || afterTotalOrders > 0) {
        const liveDetail = afterLiveTotalOrders > 0
          ? `实盘在途买单未撤清（CoW 实盘 ${afterLiveCowOrders}/${afterCowOrders} / Kyber 实盘 ${afterLiveKyberOrders}/${afterKyberOrders}）`
          : `在途买单未撤清（CoW ${afterCowOrders} / Kyber ${afterKyberOrders}）`;
        return {
          status: 'failed',
          pausedCount: 1,
          cancelledCount: Math.max(0, beforeTotalOrders - afterTotalOrders),
          message: `已熔断新开仓，但仍有${liveDetail}，请立即核对`,
          error: `remaining_cow=${afterCowOrders},remaining_kyber=${afterKyberOrders},remaining_live_cow=${afterLiveCowOrders},remaining_live_kyber=${afterLiveKyberOrders}`,
        };
      }
      return {
        status: beforeTotalOrders > 0 ? 'cancelled' : 'paused',
        pausedCount: 1,
        cancelledCount: beforeTotalOrders,
        message: beforeTotalOrders > 0
          ? `已熔断并撤销在途买单（CoW ${beforeCowOrders} / Kyber ${beforeKyberOrders}）`
          : '已熔断 Apyx 脱锚执行并中止自动恢复',
      };
    },
  });

  // 6. Apyx 循环贷（停止会话 + 关闭区块监听 + 中止自动恢复）
  targets.push({
    module: 'apyx-flash-loop',
    label: 'Apyx 循环贷',
    enabled: () => Boolean(input.apyx && (input.apyx.flashLoop || input.apyx.flashLoopError?.())),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const fl = input.apyx?.flashLoop;
      if (!fl) {
        return {
          status: 'failed',
          message: 'Apyx 循环贷引擎不可用，无法确认已停止',
          error: input.apyx?.flashLoopError?.() ?? 'flash_loop_unavailable',
        };
      }
      // P0-1：无论循环贷处于何种状态（含 stopped + observe），急停先同步抢占中止任何在途主网实盘试单
      const preemptBefore = fl.preemptInFlightLiveTestOpens?.();
      const before = fl.stateView();
      const status = isObj(before) ? strOrNull(before.status) : null;
      const sessionId = isObj(before) ? strOrNull(before.sessionId) : null;
      const autoResume = isObj(before) && isObj(before.autoResume) ? strOrNull(before.autoResume.state) : null;
      const autoPending = autoResume === 'pending' || autoResume === 'retrying';
      let acted = false;
      let actedMessage = '';
      if (status === 'running' || status === 'paused') {
        if (!sessionId) {
          return { status: 'failed', message: '循环贷处于活动态但缺少会话编号，无法确认停止', error: 'missing_session_id' };
        }
        await fl.stop({ requestId: ctx.deriveUuid('stop'), expectedSessionId: sessionId }, ctx.sessionId);
        acted = true;
        actedMessage = '已停止 Apyx 循环贷会话并关闭链上监听';
      } else if (autoPending) {
        await fl.cancelAutoResume();
        acted = true;
        actedMessage = '已中止 Apyx 循环贷自动恢复';
      }
      const preemptAfter = acted ? fl.preemptInFlightLiveTestOpens?.() : preemptBefore;
      const preempted = Boolean(preemptBefore?.preempted || preemptAfter?.preempted);
      const after = fl.stateView();
      const pendingLiveTxs = preemptAfter?.pendingLiveTxs ?? (
        isObj(after) && Array.isArray(after.recentTxs)
          ? after.recentTxs.filter(t => isObj(t) && t.mode === 'live' && (t.status === 'inflight' || t.status === 'prepared')).length
          : 0
      );
      const unsettledLiveHedges = preemptAfter?.unsettledLiveHedges ?? (
        isObj(after) && Array.isArray(after.activePositions)
          ? after.activePositions.filter(p => isObj(p) && p.mode === 'live' && p.status === 'hedging').length
          : 0
      );
      if (pendingLiveTxs > 0 || unsettledLiveHedges > 0) {
        const prefix = acted
          ? `${actedMessage}${preempted ? '并抢占中止在途实盘试单' : ''}`
          : (preempted ? '已抢占中止在途 Apyx 循环贷实盘试单' : `Apyx 循环贷处于 ${status ?? 'stopped'}`);
        const detail = [
          pendingLiveTxs > 0 ? `${pendingLiveTxs} 笔在途链上交易` : '',
          unsettledLiveHedges > 0 ? `${unsettledLiveHedges} 笔未结清实盘 STRC 对冲` : '',
        ].filter(Boolean).join('、');
        return {
          status: 'unknown',
          ...(acted || preempted ? { pausedCount: 1 } : {}),
          message: `${prefix}，但仍有 ${detail} 尚未落定，请立即人工核对`,
          error: pendingLiveTxs > 0 ? 'in_flight_tx' : 'unsettled_hedge',
        };
      }
      if (acted) {
        return {
          status: 'paused',
          pausedCount: 1,
          message: preempted ? `${actedMessage}并抢占中止在途实盘试单` : actedMessage,
        };
      }
      if (preempted) {
        return { status: 'paused', pausedCount: 1, message: '已抢占中止在途 Apyx 循环贷实盘试单' };
      }
      return { status: 'idle', message: `循环贷已处于 ${status ?? 'stopped'}` };
    },
  });

  // 7. CrossEx 跨所全仓
  targets.push({
    module: 'crossex',
    label: 'CrossEx 跨所全仓',
    enabled: () => Boolean(input.crossEx?.()),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const svc = input.crossEx!()!;
      if (svc.haltPortfolio) {
        const count = svc.haltPortfolio(ctx.deriveUuid('stop'), ctx.sessionId);
        const after = svc.readonlyState();
        if (!isObj(after) || after.ledgerBlocked) return { status: 'failed', message: 'CrossEx 账本阻塞，无法确认停止', error: 'ledger_blocked' };
        if (after.working || after.commanding || after.inBatch || after.pendingLeverage || after.pendingConflict || after.iocConflict ||
            (isObj(after.portfolio) && Array.isArray(after.portfolio.pairs) && after.portfolio.pairs.some(row =>
              row.pending || row.adl || row.rebalance || row.job?.status === 'running' || row.job?.status === 'paused'))) {
          return { status: 'unknown', pausedCount: count, message: '已抢占全部 CrossEx 组合，仍有在途或待核操作', error: 'in_flight_batch' };
        }
        return count ? { status: 'cancelled', pausedCount: count, cancelledCount: count, message: '已停止全部 CrossEx 计划' } :
          { status: 'idle', message: '无运行中的 CrossEx 执行计划' };
      }
      const preemptRes = svc.preemptInFlight?.();
      const preempted = preemptRes?.preempted === true;
      const raw = svc.readonlyState();
      if (!isObj(raw)) return { status: 'failed', message: '无法读取 CrossEx 状态', error: 'invalid_state' };
      if (raw.ledgerBlocked === true) {
        return { status: 'failed', message: 'CrossEx 账本阻塞，无法确认停止', error: 'ledger_blocked' };
      }
      const job = isObj(raw.job) ? raw.job : null;
      const jobId = job ? strOrNull(job.id) : null;
      const jobStatus = job ? strOrNull(job.status) : null;
      const hasInFlight = (s: JsonObj): boolean => {
        const j = isObj(s.job) ? s.job : null;
        return (
          s.working === true ||
          s.commanding === true ||
          s.inBatch === true ||
          Boolean(strOrNull(s.pendingId)) ||
          Boolean(strOrNull(s.iocId)) ||
          s.pendingConflict === true ||
          s.iocConflict === true ||
          Boolean(s.pendingLeverage) ||
          Boolean(j && (isObj(j.pending) || isObj(j.ioc)))
        );
      };
      if (!jobId || (jobStatus !== 'running' && jobStatus !== 'paused')) {
        if (hasInFlight(raw)) {
          return {
            status: 'unknown',
            ...(preempted ? { pausedCount: 1 } : {}),
            message: preempted
              ? '已抢占中止在途 CrossEx 命令/挂单，但存在在途批次、在途命令或待核委托/杠杆尚未落定，请立即人工核对'
              : 'CrossEx 无运行中计划但存在在途批次、在途命令或待核委托/杠杆，请立即人工核对',
            error: 'in_flight_batch',
          };
        }
        return { status: 'idle', message: '无运行中的 CrossEx 执行计划' };
      }
      await svc.command('control', { requestId: ctx.deriveUuid('stop'), confirm: true, jobId, action: 'stop' }, ctx.sessionId);
      const after = svc.readonlyState();
      if (!isObj(after) || hasInFlight(after)) {
        return {
          status: 'unknown',
          pausedCount: 1,
          cancelledCount: 1,
          message: '已停止 CrossEx 计划并中止 RPI 挂单，但存在在途批次/在途命令/待核操作尚未落定，请立即人工核对',
          error: 'in_flight_batch',
        };
      }
      return { status: 'cancelled', pausedCount: 1, cancelledCount: 1, message: '已停止 CrossEx 计划并中止 RPI 挂单' };
    },
  });

  // 8. 除息套利（关闭全部自动规则与 KORU 自动调仓）
  targets.push({
    module: 'exdiv-arb',
    label: '除息套利',
    enabled: () => Boolean(input.exdivArb),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const exdiv = input.exdivArb!;
      const degraded = exdiv.degradedReason();
      if (degraded || !exdiv.engine) {
        return { status: 'failed', message: '除息套利引擎降级不可用', error: degraded ?? 'engine_unavailable' };
      }
      const raw = exdiv.engine.stateView({ readonly: true });
      if (!isObj(raw)) return { status: 'failed', message: '无法读取除息套利状态', error: 'invalid_state' };
      const autoRules = extractExDivAutoRules(raw);
      const enabledRules = autoRules.filter(r => r.enabled === true);
      const rebCfg = isObj(raw.koruRebalance) && isObj(raw.koruRebalance.config) ? raw.koruRebalance.config : null;
      const rebEnabled = rebCfg?.enabled === true;
      const recentJobs = Array.isArray(raw.recentJobs) ? raw.recentJobs.filter(isObj) : [];
      const inFlightJobs = recentJobs.filter(j => j.status === 'running' || j.status === 'pending').length;
      const positions = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
      const closingPositions = positions.filter(p => p.status === 'closing').length;

      let paused = 0;
      const errors: string[] = [];
      for (const rule of enabledRules) {
        const eventId = strOrNull(rule.eventId) ?? 'rule';
        try {
          exdiv.engine.saveAutoRule({ ...rule, enabled: false }, ctx.deriveUuid(`rule:${eventId}`), ctx.sessionId);
          paused += 1;
        } catch (error) {
          errors.push(`规则 ${eventId}: ${errMessage(error)}`);
        }
      }
      if (rebEnabled && rebCfg) {
        try {
          exdiv.engine.saveKoruRebalanceConfig(
            { expectedRevision: rebCfg.revision, config: { enabled: false } },
            ctx.deriveUuid('koru-reb'),
            ctx.sessionId,
          );
          paused += 1;
        } catch (error) {
          errors.push(`KORU自动调仓: ${errMessage(error)}`);
        }
      }
      if (errors.length > 0) {
        return { status: 'failed', pausedCount: paused, message: `除息套利部分关闭失败（已关 ${paused}，失败 ${errors.length}）`, error: errors.join('；') };
      }
      if (inFlightJobs > 0 || closingPositions > 0) {
        return {
          status: 'unknown',
          pausedCount: paused,
          message: `已关闭 ${paused} 项自动规则，但存在 ${inFlightJobs} 个在途任务 / ${closingPositions} 笔在途平仓无法同步撤单，请核对除息持仓`,
          error: `in_flight_jobs=${inFlightJobs},closing_positions=${closingPositions}`,
        };
      }
      return paused > 0
        ? { status: 'paused', pausedCount: paused, message: `已关闭 ${paused} 项除息自动规则/调仓` }
        : { status: 'idle', message: '无运行中的除息自动规则' };
    },
  });

  // 独立任务与主除息规则使用不同的账本。即使尚无 activeJobId，也要推进 stopEpoch 拦下受理中的请求。
  if (input.fourLeg) targets.push({
    module: 'exdiv-bitget-koru',
    label: 'Bitget 除息四腿',
    enabled: () => true,
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const { engine, degraded } = input.fourLeg!;
      if (!engine) return { status: 'failed', message: '四腿引擎不可用，无法确认停止' };
      const requestId = ctx.deriveUuid('stop');
      const { job } = await engine.stopJob({ requestId }, { sessionId: ctx.sessionId, requestId });
      const clean = await confirmStopCount(ctx.signal, () => {
        if (degraded()) return 0;
        const state = engine.overview();
        if (state.busy) return null;
        return state.busy === false && state.blocked === false && state.pendingOrders === 0 && state.attention === 0 ? 1 : 0;
      });
      if (clean !== 1 || (job && !['completed', 'stopped', 'failed'].includes(job.status))) {
        return { status: 'unknown', message: '四腿已请求停止续批，任务、原单或账户仍待核，请到四腿页核对' };
      }
      return job ? { status: 'paused', pausedCount: 1, message: '四腿已停止续批，原单已结清，持仓请单独核对' }
        : { status: 'idle', message: '四腿没有在途任务或待核委托' };
    },
  });

  // 9. Bybit 期权（关闭定时自动开仓 + 停止活动任务 + 撤销活动 RFQ）
  targets.push({
    module: 'options',
    label: 'Bybit 期权',
    enabled: () => Boolean(input.options),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const opt = input.options!;
      if (!opt.running()) {
        return { status: 'failed', message: '期权引擎未启动（后台重试中），无法确认停止', error: 'options_not_running' };
      }
      const errors: string[] = [];
      let state: unknown, rfqView: unknown;
      try { state = opt.views.state(); } catch (error) { errors.push(`读取任务失败: ${errMessage(error)}`); }
      try { rfqView = opt.views.rfq(); } catch (error) { errors.push(`读取询价失败: ${errMessage(error)}`); }
      let paused = 0;
      const taskIds: string[] = [];

      if (isObj(state) && isObj(state.schedule) && (state.schedule.enabled === true || state.schedule.stopPending === true)) {
        try {
          await Promise.resolve(opt.views.autoOpen({ enabled: false, requestId: ctx.deriveUuid('auto-open') }, ctx.sessionId));
          paused += 1;
        } catch (error) {
          errors.push(`关闭定时开仓失败: ${errMessage(error)}`);
        }
      }
      const tasks = extractOptionsTaskList(state);
      for (const task of tasks) {
        const taskId = strOrNull(task.id);
        const st = strOrNull(task.status);
        if (!taskId || !st || !OPTIONS_ACTIVE_TASK_STATUSES.has(st)) continue;
        try {
          await Promise.resolve(opt.views.stop(taskId, { requestId: ctx.deriveUuid(`task:${taskId}`) }, ctx.sessionId));
          taskIds.push(taskId);
        } catch (error) {
          errors.push(`停单 ${taskId}: ${errMessage(error)}`);
        }
      }
      let rfqUnknownError: string | null = null;
      const rfqObj = optionsRfq(rfqView);
      let requestedRfqId: string | null = null;
      const rfqStatusLower = rfqObj ? String(rfqObj.status ?? '').toLowerCase() : '';
      const rfqIsFinished = isObj(rfqView) && typeof rfqView.finished === 'boolean'
        ? rfqView.finished
        : (!rfqObj || OPTIONS_TERMINAL_RFQ_STATUSES.has(rfqStatusLower));
      if (!rfqIsFinished && rfqObj) {
        const rfqId = strOrNull(rfqObj.rfqId);
        if (rfqId) {
          try {
            const reply = await opt.views.rfqCancel({ rfqId, requestId: ctx.deriveUuid(`rfq:${rfqId}`) }, ctx.sessionId);
            if (isObj(reply) && reply.rfqId === rfqId && reply.status === 'Active') {
              errors.push('期权询价撤销被拒绝，请核对原询价后重试');
            } else {
              requestedRfqId = rfqId;
            }
          } catch (error) {
            errors.push(`撤 RFQ ${rfqId}: ${errMessage(error)}`);
          }
        } else {
          rfqUnknownError = `活动 RFQ 尚无 rfqId（状态 ${strOrNull(rfqObj.status) ?? 'unknown'}），无法自动撤销，请人工核对`;
        }
      }
      if (errors.length > 0) {
        return {
          status: 'failed',
          pausedCount: paused,
          message: '期权急停存在失败项',
          error: [...errors, ...(rfqUnknownError ? [rfqUnknownError] : [])].join('；'),
        };
      }
      if (rfqUnknownError) {
        return {
          status: 'unknown',
          pausedCount: paused,
          message: '存在未获得交易所编号的在途期权 RFQ，无法确认已撤销，请立即人工核对',
          error: rfqUnknownError,
        };
      }
      const cancelled = await confirmStopCount(ctx.signal, () => opt.running()
        ? confirmedOptionStops(opt.views.state(), opt.views.rfq(), taskIds, requestedRfqId)
        : null);
      if (cancelled === null) {
        return { status: 'unknown', message: '期权急停尚未核清，请核对任务、定时开仓和询价后重试', error: '期权任务、委托或询价尚未确认结束' };
      }
      if (cancelled > 0) return { status: 'cancelled', pausedCount: paused, cancelledCount: cancelled, message: `已停止 ${cancelled} 项活动期权任务/询价${paused ? '并关闭自动开仓' : ''}` };
      if (paused > 0) return { status: 'paused', pausedCount: paused, message: '已关闭期权定时自动开仓' };
      return { status: 'idle', message: '无运行中的期权任务与定时开仓' };
    },
  });

  // 10. MEV 套利
  targets.push({
    module: 'mev',
    label: 'MEV 套利',
    enabled: () => Boolean(input.mev),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const mev = input.mev!;
      const raw = mev.state();
      if (!isObj(raw)) {
        return { status: 'failed', message: '无法读取 MEV 状态，无法确认是否已停机', error: 'invalid_state' };
      }
      const setup = isObj(raw.setup) ? raw.setup : null;
      const worker = isObj(raw.worker) ? raw.worker : null;
      const isRemote = setup?.remote === true || worker?.mode === 'remote';
      const workerStatus = worker ? strOrNull(worker.status) : null;
      const workerUnhealthy = Boolean(
        worker && (worker.stale === true || (workerStatus !== null && workerStatus !== 'online')),
      );
      if (workerUnhealthy) {
        return {
          status: 'unknown',
          message: 'MEV 远端 Worker 离线、降级或心跳陈旧，无法确认节点是否仍在实盘发单，请立即核对远端节点',
          error: strOrNull(worker?.error) ?? strOrNull(setup?.error) ?? `worker=${workerStatus ?? 'stale'}`,
        };
      }
      if (typeof raw.mode !== 'string') {
        const localUnconfigured = !isRemote && !worker && (!setup || (setup.stage === 'none' && !strOrNull(setup.error)));
        if (localUnconfigured) {
          return { status: 'idle', message: 'MEV 未配置' };
        }
        return {
          status: 'failed',
          message: 'MEV 本地库损坏或远端状态缺失，无法确认是否仍在运行，请立即核对',
          error: strOrNull(setup?.error) ?? `stage=${strOrNull(setup?.stage) ?? 'unknown'}`,
        };
      }
      if (raw.mode !== 'live') {
        return { status: 'idle', message: 'MEV 当前已处于观察模式' };
      }
      try {
        const liveSession = strOrNull(raw.liveSession);
        await Promise.resolve(mev.stop(
          liveSession ? { requestId: ctx.deriveUuid('stop'), liveSession } : undefined,
          ctx.sessionId,
        ));
        return { status: 'paused', pausedCount: 1, message: 'MEV 已从实盘切回观察模式' };
      } catch (error) {
        if (error instanceof Error && error.name === 'MevWorkerOutcomeUnknown') {
          throw new KillSwitchUnknownError(`MEV 远端节点停机应答丢失：${error.message}`);
        }
        return { status: 'failed', message: 'MEV 停止实盘失败，请核对 MEV 状态', error: errMessage(error) };
      }
    },
  });

  // 11. DEX 价差（IPC 转发，若启用）
  targets.push({
    module: 'dex',
    label: 'DEX 价差',
    enabled: () => Boolean(input.dexForward),
    async execute(ctx): Promise<KillSwitchModuleOutcome> {
      const forward = input.dexForward!;
      let paused = 0;
      let cancelled = 0;
      const errors: string[] = [];
      let hadUnknown = false;

      const callDex = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
        try {
          return await forward.page({
            method,
            path,
            query: [],
            ...(body !== undefined ? { body } : {}),
            ...(method === 'GET' ? { noFetch: true } : {}),
          }, ctx.signal);
        } catch (error) {
          if (error instanceof DexOutcomeUnknown || ctx.signal.aborted) {
            hadUnknown = true;
            errors.push(`${path}: 应答丢失或超时`);
            return null;
          }
          errors.push(`${path}: ${errMessage(error)}`);
          return null;
        }
      };

      const countDoubleMakerActiveOrders = (raw: unknown): number => {
        if (!isObj(raw) || !isObj(raw.state) || !isObj(raw.state.pairs)) return 0;
        let count = 0;
        for (const st of Object.values(raw.state.pairs)) {
          if (!isObj(st) || !Array.isArray(st.orders)) continue;
          for (const ord of st.orders) {
            if (!isObj(ord)) continue;
            if (ord.status === 'sending' || ord.status === 'resting' || ord.status === 'canceling' || ord.status === 'unknown') {
              count++;
            }
          }
        }
        return count;
      };
      const doubleMakerClear = (raw: unknown): boolean => {
        if (!isObj(raw)) return false;
        if (isObj(raw.config) && raw.config.enabled === true) return false;
        return countDoubleMakerActiveOrders(raw) === 0;
      };
      const makerLiveClear = (raw: unknown): boolean => {
        if (!isObj(raw)) return false;
        if (isObj(raw.config) && raw.config.on === true) return false;
        if (Array.isArray(raw.activeOrders) && raw.activeOrders.length > 0) return false;
        if (isObj(raw.liveStatus) && Array.isArray(raw.liveStatus.pendingReconcilePairs) && raw.liveStatus.pendingReconcilePairs.length > 0) {
          return false;
        }
        return true;
      };

      const [summaryRes, makerRes, doubleMakerRes, orderBenchRes] = await Promise.all([
        callDex('GET', 'report-summary'),
        callDex('GET', 'maker'),
        callDex('GET', 'double-maker'),
        callDex('GET', 'order-bench'),
      ]);
      if (summaryRes && summaryRes.status !== 200) {
        errors.push(`report-summary HTTP ${summaryRes.status}`);
      }
      if (makerRes && makerRes.status !== 200) {
        errors.push(`maker HTTP ${makerRes.status}`);
      }
      if (doubleMakerRes && doubleMakerRes.status !== 200) {
        errors.push(`double-maker HTTP ${doubleMakerRes.status}`);
      }
      if (orderBenchRes && orderBenchRes.status !== 200) {
        errors.push(`order-bench HTTP ${orderBenchRes.status}`);
      }

      const summaryBody = summaryRes?.status === 200 && isObj(summaryRes.body) ? summaryRes.body : null;
      const liveBody = summaryBody && isObj(summaryBody.live) ? summaryBody.live : null;
      const scalpBody = summaryBody && isObj(summaryBody.scalp) ? summaryBody.scalp : null;
      const arbBody = summaryBody && isObj(summaryBody.arb) ? summaryBody.arb : null;
      const makerBody = makerRes?.status === 200 && isObj(makerRes.body) ? makerRes.body : null;
      const doubleMakerBody = doubleMakerRes?.status === 200 && isObj(doubleMakerRes.body) ? doubleMakerRes.body : null;
      const orderBenchBody = orderBenchRes?.status === 200 && isObj(orderBenchRes.body) ? orderBenchRes.body : null;
      const orderBenchActive = orderBenchBody && isObj(orderBenchBody.active) ? orderBenchBody.active : null;
      const orderBenchRunId = orderBenchActive ? strOrNull(orderBenchActive.id) : null;

      // 如果连只读状态都读不到，尝试直接发减险关停指令（fail-closed：不猜它是空闲）；
      // 若 report-summary 返回 200 且 live/scalp 为 null，表示对应子引擎未配置，不得误发写请求。
      const summaryMissing = !summaryBody;
      const liveOn = summaryMissing || Boolean(liveBody && isObj(liveBody.settings) && liveBody.settings.on === true);
      const scalpOn = summaryMissing || Boolean(scalpBody && isObj(scalpBody.config) && scalpBody.config.on === true);
      const arbOn = summaryMissing || Boolean(
        arbBody && ((isObj(arbBody.config) && (arbBody.config.enabled === true || arbBody.config.on === true)) || arbBody.liveOn === true),
      );
      const makerMissing = !makerBody;
      const makerOn = Boolean(makerBody && isObj(makerBody.config) && makerBody.config.on === true);
      const makerHasLiveOrders = Boolean(
        makerBody && (
          (Array.isArray(makerBody.activeOrders) && makerBody.activeOrders.length > 0)
          || (isObj(makerBody.liveStatus) && Array.isArray(makerBody.liveStatus.pendingReconcilePairs) && makerBody.liveStatus.pendingReconcilePairs.length > 0)
        ),
      );
      const makerSupportsLivePoll = Boolean(
        makerMissing || (makerBody && (Array.isArray(makerBody.activeOrders) || isObj(makerBody.liveStatus))),
      );
      const makerSessionId = makerBody ? strOrNull(makerBody.sessionId) : null;
      const makerMode = makerBody ? (strOrNull(makerBody.mode) ?? (isObj(makerBody.config) ? strOrNull(makerBody.config.mode) : null)) : null;

      const doubleMakerMissing = !doubleMakerBody;
      const doubleMakerOn = Boolean(doubleMakerBody && isObj(doubleMakerBody.config) && doubleMakerBody.config.enabled === true);
      const doubleMakerActiveOrders = countDoubleMakerActiveOrders(doubleMakerBody);

      let makerStopRequested = false;
      let doubleMakerStopRequested = false;
      const ops: Promise<void>[] = [];
      if (liveOn) {
        ops.push((async () => {
          const r = await callDex('POST', 'live/settings', { on: false });
          if (r && r.status === 200) paused += 1;
          else if (r) errors.push(`live/settings HTTP ${r.status}`);
        })());
      }
      if (scalpOn) {
        ops.push((async () => {
          const r = await callDex('POST', 'scalp/config', { on: false });
          if (r && r.status === 200) paused += 1;
          else if (r) errors.push(`scalp/config HTTP ${r.status}`);
        })());
      }
      if (arbOn) {
        ops.push((async () => {
          const r = await callDex('POST', 'arb/config', { enabled: false });
          if (r && r.status === 200) paused += 1;
          else if (r) errors.push(`arb/config HTTP ${r.status}`);
        })());
      }
      if (makerOn && makerSessionId && makerMode) {
        ops.push((async () => {
          const r = await callDex('POST', 'maker/stop', { sessionId: makerSessionId, mode: makerMode });
          if (r && r.status === 200) {
            makerStopRequested = true;
            if (!makerSupportsLivePoll) cancelled += 1;
          } else if (r) {
            errors.push(`maker/stop HTTP ${r.status}`);
          }
        })());
      } else if (makerOn || makerMissing || makerHasLiveOrders) {
        ops.push((async () => {
          const r = await callDex('POST', 'maker/stop', { emergency: true });
          if (r && r.status === 200) {
            makerStopRequested = true;
            if (!makerSupportsLivePoll) cancelled += 1;
          } else if (r) {
            errors.push(`maker/stop HTTP ${r.status}`);
          }
        })());
      }
      if (doubleMakerMissing || doubleMakerOn || doubleMakerActiveOrders > 0) {
        ops.push((async () => {
          const r = await callDex('POST', 'double-maker/config', { enabled: false });
          if (r && r.status === 200) {
            paused += 1;
            doubleMakerStopRequested = true;
          } else if (r) {
            errors.push(`double-maker/config HTTP ${r.status}`);
          }
        })());
      }
      let benchStopRequested = false;
      if (orderBenchRunId) {
        ops.push((async () => {
          const r = await callDex('POST', 'order-bench/stop', { runId: orderBenchRunId });
          if (r?.status === 200) benchStopRequested = true;
          else if (r) errors.push(`order-bench/stop HTTP ${r.status}`);
        })());
      } else if (orderBenchRes?.status === 200 && !orderBenchClear(orderBenchBody)) {
        hadUnknown = true;
        errors.push('order-bench 存在待核探针、活动编号缺失或账本不可用，请核对后重试');
      }

      if (ops.length === 0 && errors.length === 0) {
        return { status: 'idle', message: 'DEX 价差各策略均未开启实盘' };
      }
      await Promise.all(ops);

      if (makerStopRequested && makerSupportsLivePoll) {
        const stopped = await confirmStopCount(ctx.signal, async () => {
          const after = await callDex('GET', 'maker');
          if (after?.status !== 200) throw new Error(`maker 停止后读取失败（${after?.status ?? '无应答'}）`);
          return makerLiveClear(after.body) ? 1 : null;
        });
        if (stopped === null) {
          hadUnknown = true;
          errors.push('maker 实盘挂单或待核状态尚未确认撤清');
        } else {
          cancelled += stopped;
        }
      }
      if (doubleMakerStopRequested) {
        const dmStopped = await confirmStopCount(ctx.signal, async () => {
          const after = await callDex('GET', 'double-maker');
          if (after?.status !== 200) throw new Error(`double-maker 停止后读取失败（${after?.status ?? '无应答'}）`);
          return doubleMakerClear(after.body) ? (doubleMakerActiveOrders > 0 ? 1 : 0) : null;
        });
        if (dmStopped === null) {
          hadUnknown = true;
          errors.push('double-maker 在途挂单尚未确认撤清');
        } else {
          cancelled += dmStopped;
        }
      }

      // stop() aborts the run and returns immediately, before the in-flight probe writes its final outcome.
      if (benchStopRequested) {
        const stopped = await confirmStopCount(ctx.signal, async () => {
          const after = await callDex('GET', 'order-bench');
          if (after?.status !== 200) throw new Error(`order-bench 停止后读取失败（${after?.status ?? '无应答'}）`);
          if (!orderBenchClear(after.body) || !Array.isArray(after.body.history)) return null;
          const run = after.body.history.find(item => isObj(item) && item.id === orderBenchRunId);
          if (!isObj(run) || run.unknownOutcome || run.unexpectedFill) return null;
          if (run.status === 'stopped') return 1;
          return run.status === 'completed' ? 0 : null;
        });
        if (stopped === null) {
          hadUnknown = true;
          errors.push('order-bench 原测速任务或探针未核清');
        } else {
          cancelled += stopped;
        }
      }
      if (hadUnknown) {
        return { status: 'unknown', pausedCount: paused, message: 'DEX 急停尚未确认，请核对策略和测速单后重试', error: errors.join('；') };
      }
      if (errors.length > 0) {
        return { status: 'failed', pausedCount: paused, cancelledCount: cancelled, message: 'DEX 价差部分策略关停失败', error: errors.join('；') };
      }
      if (paused === 0 && cancelled === 0) return { status: 'idle', message: 'DEX 测速已结束，无在途测速单' };
      return cancelled > 0
        ? { status: 'cancelled', pausedCount: paused, cancelledCount: cancelled, message: `已关停 DEX 策略 ${paused} 项并停止挂单/测速会话 ${cancelled} 项` }
        : { status: 'paused', pausedCount: paused, message: `已关停 DEX 价差 ${paused} 项实盘/自动策略` };
    },
  });

  return targets;
}

export function openCockpit(input: CockpitWiringInput): CockpitRuntime {
  const nowFn = input.now ?? Date.now;
  const controller = createKillSwitchController({
    dir: input.dir,
    targets: buildKillSwitchTargets(input),
    moduleTimeoutMs: input.moduleTimeoutMs,
    now: input.now,
    alert: input.alert,
    log: input.log,
  });

  // ---- 非阻塞 DEX 只读快照缓存（严格遵守 L206 与 L228：无 AbortSignal.any，超过 15s 或刷新失败诚实报错不伪造陈旧健康态） ----
  let closed = false;
  let dexPreferOverview = true;
  let dexEpoch = 0;
  let dexSnapshot: { data: unknown; fetchedAt: number } | null = null;
  let dexLastError: { message: string; at: number } | null = null;
  let dexRefreshInFlight: Promise<void> | null = null;
  let dexRefreshAbort: AbortController | null = null;
  let dexTimer: ReturnType<typeof setInterval> | null = null;
  let lastOverviewAccessAt = -Infinity;
  const shutdownAbort = new AbortController();

  const triggerDexRefresh = (): Promise<void> => {
    const forward = input.dexForward;
    if (!forward || closed) return Promise.resolve();
    if (dexRefreshInFlight) return dexRefreshInFlight;
    const epoch = dexEpoch;
    dexLastError = null;
    const reqAbort = new AbortController();
    dexRefreshAbort = reqAbort;
    const timer = setTimeout(() => reqAbort.abort(), DEX_IPC_TIMEOUT_MS);
    timer.unref?.();
    let work: Promise<void> | null = null;
    work = (async () => {
      try {
        let startedAt = nowFn();
        let reply = await forward.page(
          { method: 'GET', path: dexPreferOverview ? 'overview-summary' : 'report-summary', query: [], noFetch: true },
          reqAbort.signal,
        );
        if (!closed && epoch === dexEpoch && dexPreferOverview && reply.status === 404) {
          dexPreferOverview = false;
          startedAt = nowFn();
          reply = await forward.page(
            { method: 'GET', path: 'report-summary', query: [], noFetch: true },
            reqAbort.signal,
          );
        }
        if (closed || epoch !== dexEpoch) return;
        if (reply.status === 200 && isObj(reply.body)) {
          dexSnapshot = { data: reply.body, fetchedAt: startedAt };
          dexLastError = null;
        } else {
          dexSnapshot = null;
          dexLastError = { message: `DEX 摘要返回 HTTP ${reply.status}`, at: nowFn() };
        }
      } catch (error) {
        if (closed || epoch !== dexEpoch) return;
        dexSnapshot = null;
        dexLastError = { message: errMessage(error), at: nowFn() };
      } finally {
        clearTimeout(timer);
        if (dexRefreshAbort === reqAbort) dexRefreshAbort = null;
        if (dexRefreshInFlight === work) dexRefreshInFlight = null;
      }
    })();
    dexRefreshInFlight = work;
    return work;
  };

  const ensureDexBackgroundTimer = () => {
    if (!input.dexForward || dexTimer || closed) return;
    dexTimer = setInterval(() => {
      if (closed) return;
      const at = nowFn();
      if (at - lastOverviewAccessAt > DEX_CACHE_ACTIVE_WINDOW_MS) {
        if (dexTimer) { clearInterval(dexTimer); dexTimer = null; }
        return;
      }
      if (!dexSnapshot || at - dexSnapshot.fetchedAt >= DEX_CACHE_TTL_MS) {
        void triggerDexRefresh();
      }
    }, DEX_CACHE_TTL_MS);
    dexTimer.unref?.();
  };

  const readCurrentDexSnapshot = () => dexSnapshot;
  const readDexLastError = () => dexLastError;

  const readCachedDex = async (signal: AbortSignal): Promise<unknown> => {
    const at = nowFn();
    lastOverviewAccessAt = at;
    ensureDexBackgroundTimer();
    const cached = readCurrentDexSnapshot();
    if (cached && at >= cached.fetchedAt && at - cached.fetchedAt <= DEX_CACHE_MAX_STALE_MS) {
      if (at - cached.fetchedAt >= DEX_CACHE_TTL_MS) {
        void triggerDexRefresh();
      }
      return cached.data;
    }
    // 严格遵守 L228：超期快照立即丢弃，绝不把陈旧数据伪装成新鲜数据
    dexSnapshot = null;
    await waitBounded(triggerDexRefresh(), DEX_COLD_WAIT_MS, signal);
    const after = nowFn();
    const fresh = readCurrentDexSnapshot();
    if (fresh && after >= fresh.fetchedAt && after - fresh.fetchedAt <= DEX_CACHE_MAX_STALE_MS) {
      return fresh.data;
    }
    throw new Error(readDexLastError()?.message ?? 'DEX 价差暂未就绪或读取超时');
  };

  const collectors: GlobalRiskCollectors = {
    now: input.now,
    asset: input.asset,
    oilState: input.oilState,
    oilRules: input.oilRules ? () => (input.oilRules!.overviewView ? input.oilRules!.overviewView() : input.oilRules!.view()) : undefined,
    hynixState: input.hynixState,
    goldoilState: input.goldoilState,
    nativeState: input.executor && input.executor.nativeConfigured()
      ? () => (input.executor!.nativeOverviewState ? input.executor!.nativeOverviewState() : input.executor!.nativeState())
      : undefined,
    apyx: input.apyx ? {
      ...(input.apyx.view ? { view: () => input.apyx!.view!() } : {}),
      ...(input.apyx.exec ? {
        execState: () => (input.apyx!.exec!.overviewState ? input.apyx!.exec!.overviewState() : input.apyx!.exec!.stateView({ touch: false })),
      } : {}),
      ...(input.apyx.execError ? { execError: input.apyx.execError } : {}),
      ...(input.apyx.flashLoop ? {
        flashLoopState: () => (input.apyx!.flashLoop!.overviewState ? input.apyx!.flashLoop!.overviewState() : input.apyx!.flashLoop!.stateView()),
      } : {}),
      ...(input.apyx.flashLoopError ? { flashLoopError: input.apyx.flashLoopError } : {}),
    } : null,
    crossExState: input.crossEx ? () => input.crossEx!()?.readonlyState() ?? null : undefined,
    crossExAccount: () => input.crossEx?.()?.latestAccount?.()?.account ?? null,
    perpetualQuotes: input.perpetualQuotes,
    fourLeg: input.fourLeg ? () => input.fourLeg!.degraded() ? null : input.fourLeg!.engine?.overview() ?? null : undefined,
    exdivArb: input.exdivArb ? {
      state: () => (input.exdivArb!.engine?.overviewState ? input.exdivArb!.engine.overviewState() : input.exdivArb!.engine?.stateView({ readonly: true }) ?? null),
      degradedReason: () => input.exdivArb!.degradedReason(),
    } : null,
    options: input.options ? {
      running: () => input.options!.running(),
      state: () => input.options!.views.state(),
    } : null,
    mevState: input.mev ? () => (input.mev!.overviewStatus ? input.mev!.overviewStatus() : input.mev!.state()) : undefined,
    fundingbookState: input.fundingbookState,
    dexRead: input.dexForward ? readCachedDex : null,
    monitorStatus: input.monitorStatus,
    capYtView: input.capYtView,
    fundingArbState: input.fundingArbState,
    tokenRegimeState: input.tokenRegimeState,
    alerts: input.alerts,
    ...(input.gateMarginCache ? { gateMargins: () => input.gateMarginCache!.snapshot() } : {}),
    ...(input.nativeGateUidHash ? { nativeGateUidHash: input.nativeGateUidHash } : {}),
    readL205: input.readL205,
    killSwitchSnapshot: limit => controller.snapshot(limit),
  };

  // ---- 总览单飞合并 + 1 秒微缓存（保留真实 generatedAt L049，急停前后立刻失效缓存与在途 DEX 读 L089） ----
  let overviewEpoch = 0;
  let overviewCache: { epoch: number; value: GlobalRiskOverview; sampledAt: number } | null = null;
  let overviewInFlight: { epoch: number; promise: Promise<GlobalRiskOverview> } | null = null;

  const invalidateOverview = (options?: { includeDex?: boolean }): void => {
    overviewEpoch += 1;
    overviewCache = null;
    overviewInFlight = null;
    if (options?.includeDex) {
      dexEpoch += 1;
      dexSnapshot = null;
      dexLastError = null;
      dexRefreshAbort?.abort();
      dexRefreshAbort = null;
      dexRefreshInFlight = null;
    }
  };

  const readOverview = (signal?: AbortSignal): Promise<GlobalRiskOverview> => {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('请求已取消'));
    }
    const at = nowFn();
    if (
      overviewCache
      && overviewCache.epoch === overviewEpoch
      && at >= overviewCache.sampledAt
      && at - overviewCache.sampledAt < OVERVIEW_COALESCE_MS
    ) {
      return Promise.resolve(overviewCache.value);
    }
    let flight = overviewInFlight && overviewInFlight.epoch === overviewEpoch ? overviewInFlight : null;
    if (!flight) {
      const epoch = overviewEpoch;
      const startedAt = at;
      const promise = collectGlobalRiskOverview(collectors, shutdownAbort.signal).then(value => {
        if (!closed && epoch === overviewEpoch) {
          overviewCache = { epoch, value, sampledAt: startedAt };
        }
        return value;
      }).finally(() => {
        if (overviewInFlight?.promise === promise) overviewInFlight = null;
      });
      flight = { epoch, promise };
      overviewInFlight = flight;
    }
    if (!signal) return flight.promise;
    return new Promise<GlobalRiskOverview>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error('请求已取消'));
      signal.addEventListener('abort', onAbort, { once: true });
      flight!.promise.then(
        val => { signal.removeEventListener('abort', onAbort); resolve(val); },
        err => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  };

  const views: CockpitHttpViews = {
    overview: readOverview,
    killSwitch: async (triggerInput, sessionId) => {
      invalidateOverview({ includeDex: true });
      try {
        return await controller.trigger(triggerInput, sessionId);
      } finally {
        invalidateOverview({ includeDex: true });
      }
    },
    killSwitchHistory: limit => controller.history(limit),
    ...(input.lossBreaker ? { lossBreaker: input.lossBreaker } : {}),
    ...(input.credentialReuse ? {
      credentialReuseView: () => input.credentialReuse!.view(),
      credentialReuseUpdate: body => {
        const next = input.credentialReuse!.update(body);
        invalidateOverview();
        return next;
      },
    } : {}),
  };

  return {
    controller,
    views,
    module: {
      http: cockpitHttp(views),
      run: async ctx => { await Promise.all([input.gateMarginCache?.run(ctx), input.deskRisk?.run(ctx)]); },
      beginStop: () => { input.deskRisk?.stop(); input.gateMarginCache?.beginStop(); },
    },
    invalidateOverview,
    close: () => {
      closed = true;
      invalidateOverview({ includeDex: true });
      if (dexTimer) { clearInterval(dexTimer); dexTimer = null; }
      dexRefreshAbort?.abort();
      shutdownAbort.abort();
      input.deskRisk?.stop();
      input.gateMarginCache?.close();
      controller.close();
    },
  };
}
