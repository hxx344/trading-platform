// 主平台远端 MEV Worker 观察与策略调度管理器（docs/mev.md）：
// 主平台零私钥，仅经 HMAC-SHA256 + Nonce 防重放协议向远端 Reth 节点机上的 mev-worker 拉取快照、转发策略/启停调度、代发飞书告警，
// 并按 L204 语义把发送后断连的写操作转为 MevWorkerOutcomeUnknown（保留原 requestId 供页面查证）。
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { createKeepAliveFetch, createKeepAlivePool, type EthFetchImpl, type KeepAliveHttpPool } from '../eth/http-pool.ts';
import { sanitizeEndpointLabel, sanitizeEthError } from '../eth/endpoints.ts';
import { buildWorkerAuthHeaders } from '../mev-worker/auth.ts';
import {
  MEV_WORKER_HEADERS,
  MEV_WORKER_PROTOCOL_VERSION,
  MevWorkerOutcomeUnknown,
  type MevWorkerStatusPayload,
} from '../mev-worker/protocol.ts';
import { MevError } from '../mev/engine.ts';
import { parseSettings, SettingsError } from '../mev/risk.ts';
import type { MevSetupView, MevStateView } from '../mev/views.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import type { MevRemoteConfig, MevRemoteSecrets } from './mev-config.ts';
import type { MevManager, MevViews } from './mev.ts';
import type { LossGateLinkStatus } from './loss-breaker.ts';
import type { LossGatePush, LossGateView } from '../shared/loss-gate-lease.ts';

const STATUS_POLL_MS = 5_000;
const STALE_AFTER_MS = 15_000;
const OFFLINE_ALERT_MS = 30_000;
const READ_TIMEOUT_MS = 6_000;
const WRITE_TIMEOUT_MS = 15_000;
const DEPLOY_TIMEOUT_MS = 45_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function validEngineSnapshot(state: Record<string, unknown> | null, instanceId: string): boolean {
  const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  const rows = (v: unknown, key: string) => Array.isArray(v) && v.every(row => obj(row) && typeof row[key] === 'string');
  if (state?.mode !== 'live' && state?.mode !== 'observe') return false;
  try { parseSettings(state.settings); } catch { return false; }
  const w = state.worker, head = state.head;
  return obj(w) && (w.status === 'online' || w.status === 'degraded') && w.stale === false && w.instanceId === instanceId
    && obj(state.verification) && typeof state.verification.ok === 'boolean'
    && (head === null || (obj(head) && [head.number, head.ageSec, head.baseFeeGwei].every(Number.isFinite)))
    && obj(state.today) && rows(state.today.profits, 'symbol') && obj(state.today.observed)
    && [state.directory, state.counters, state.totals, w.mevShare, w.mempool, w.discovery].every(obj)
    && rows(state.transactions, 'hash') && rows(state.builders, 'endpoint') && rows(state.tokens, 'address')
    && rows(state.pools, 'id') && rows(state.opportunities, 'path');
}

export interface RemoteMevOptions {
  config: MevRemoteConfig;
  secrets: MevRemoteSecrets;
  fetchImpl?: EthFetchImpl;
  now?: () => number;
  pollMs?: number;
  gateSnapshot?: () => LossGatePush;
  onGateChange?: (listener: (push: LossGatePush) => void) => void;
  log: (line: string) => void;
  notify: (key: string, text: string) => unknown;
}

export function openRemoteMev(options: RemoteMevOptions): MevManager {
  const { config, secrets } = options;
  const baseUrl = config.url.replace(/\/+$/, '');
  const urlHost = sanitizeEndpointLabel(baseUrl);
  const now = options.now ?? Date.now;
  const ownPool: KeepAliveHttpPool | null = options.fetchImpl && options.fetchImpl !== fetch ? null : createKeepAlivePool();
  const fetchImpl = ownPool ? ownPool.fetch : createKeepAliveFetch(options.fetchImpl);
  const pollIntervalMs = options.pollMs ?? STATUS_POLL_MS;
  const say = async (key: string, text: string): Promise<boolean> => {
    try {
      await options.notify(key, text);
      return true; // 已有相同的持久化回执也算成功。
    } catch {
      options.log('mev-remote: 节点状态告警入队失败，下轮重试');
      return false;
    }
  };

  let shut = false;
  let abort = new AbortController();
  let pollEpoch = 0;
  let pollAbort: AbortController | null = null;
  let lastState: Record<string, unknown> | null = null;
  let lastOperator: string | null = null;
  let lastOwner: string | null = null;
  let lastInstanceId: string | null = null;
  let lastHeartbeatAt: number | null = null;
  let lastStateAt: number | null = null;
  let stateFailureSince: number | null = null;
  let stateAlerted = false;
  let stateError: string | null = null;
  const receivedIds = new Set<string>();
  let offlineSince: number | null = null;
  let offlineAlerted = false;
  let incompatible = false;
  let lastError: string | null = null;
  let gateStatus: LossGateLinkStatus = options.gateSnapshot ? 'disconnected' : 'disabled';
  let gateFailing = false;
  const applyGateView = (view: LossGateView) => { gateStatus = !view.received ? 'uncontrolled' : view.expired ? 'expired' : 'controlled'; };

  async function requestWorker<T>(params: {
    method: 'GET' | 'POST';
    path: string;
    body?: unknown;
    tradeSubject?: string;
    timeoutMs: number;
    operation?: string;
    requestId?: string;
    extraSignal?: AbortSignal;
  }): Promise<T> {
    if (shut) throw new MevError(503, 'stopping', '服务正在停止');
    if (incompatible && params.method === 'POST') {
      throw new MevError(503, 'mev_worker_incompatible', '远端 MEV Worker 协议版本不兼容，已停止转发写操作');
    }
    const bodyText = params.method === 'POST' ? JSON.stringify(params.body ?? {}) : '';
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(params.method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...buildWorkerAuthHeaders({
        method: params.method,
        path: params.path,
        body: bodyText,
        token: secrets.controlToken,
        nonce: randomUUID(),
        timestampMs: now(),
        tradeSubject: params.tradeSubject,
      }),
    };
    const signals = params.extraSignal ? [abort.signal, params.extraSignal] : [abort.signal];
    const signal = anySignal(signals, params.timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${params.path}`, {
        method: params.method,
        headers,
        ...(params.method === 'POST' ? { body: bodyText } : {}),
        signal,
        redirect: 'error',
      });
    } catch (err) {
      const msg = sanitizeEthError(err);
      if (params.method === 'POST') {
        // L204：除明确的本机建连拒绝（ECONNREFUSED / ENOTFOUND）外，一律视为发送后结果未知
        const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code ?? (err as { code?: string })?.code ?? '';
        if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_NONAME') {
          throw new MevError(503, 'mev_worker_unavailable', `远端 MEV Worker 无法连接（${urlHost}）`);
        }
        throw new MevWorkerOutcomeUnknown(`远端 MEV Worker 应答丢失或超时（${msg}）`, {
          operation: params.operation,
          requestId: params.requestId,
        });
      }
      throw new MevError(503, 'mev_worker_unavailable', `远端 MEV Worker 不可达（${urlHost}）：${msg}`);
    }

    params.extraSignal?.throwIfAborted();
    const protoHeader = res.headers.get(MEV_WORKER_HEADERS.protocol);
    if (protoHeader !== null && protoHeader.trim() !== String(MEV_WORKER_PROTOCOL_VERSION)) {
      incompatible = true;
      await res.body?.cancel().catch(() => undefined);
      throw new MevError(503, 'mev_worker_incompatible', `远端 MEV Worker 协议版本为 v${protoHeader.trim()}，主平台需要 v${MEV_WORKER_PROTOCOL_VERSION}`);
    }
    if (params.method === 'POST' && protoHeader === null) {
      // 缺少 Worker 协议头（常见于反代/网关返回 502/504 JSON 或错误页）：无法证明 Worker 未落盘，按 L204 保留原号查证
      await res.body?.cancel().catch(() => undefined);
      throw new MevWorkerOutcomeUnknown(`远端链路返回 HTTP ${res.status}（缺少 Worker 协议头，结果未知）`, {
        operation: params.operation,
        requestId: params.requestId,
      });
    }
    if (protoHeader !== null) incompatible = false;

    let parsed: unknown;
    try {
      parsed = await readJsonResponse(res, { maxBytes: MAX_RESPONSE_BYTES, signal });
    } catch (err) {
      if (params.method === 'POST') {
        throw new MevWorkerOutcomeUnknown(`远端 MEV Worker 应答解析失败：${sanitizeEthError(err)}`, {
          operation: params.operation,
          requestId: params.requestId,
        });
      }
      throw new MevError(502, 'mev_worker_bad_response', '远端 MEV Worker 应答不是有效的 JSON');
    }

    if (!res.ok) {
      const rec = parsed && typeof parsed === 'object' ? parsed as { code?: unknown; message?: unknown } : {};
      const hasWorkerCode = typeof rec.code === 'string' && rec.code.trim().length > 0;
      // 带 x-mev-protocol 且有权威 Worker 错误码的 502（如节点 RPC 读代币失败）原样透传；无权威错误码的网关 502/504 按 L204 转未知
      if (params.method === 'POST' && (res.status === 502 || res.status === 504) && !hasWorkerCode) {
        throw new MevWorkerOutcomeUnknown(`远端网关返回 HTTP ${res.status}，请按原请求号核对`, {
          operation: params.operation,
          requestId: params.requestId,
        });
      }
      const code = hasWorkerCode ? (rec.code as string) : 'worker_error';
      const message = typeof rec.message === 'string' ? rec.message : `远端 Worker 返回 HTTP ${res.status}`;
      throw new MevError(res.status, code, message);
    }

    return parsed as T;
  }

  async function pushGate(signal?: AbortSignal): Promise<void> {
    if (!options.gateSnapshot || shut) return;
    try {
      const answer = await requestWorker<{ accepted: boolean; persisted: boolean; view: LossGateView }>({
        method: 'POST', path: '/worker/v1/loss-breaker', body: options.gateSnapshot(), timeoutMs: READ_TIMEOUT_MS, extraSignal: signal,
      });
      applyGateView(answer.view);
      if (gateFailing) options.log('mev-remote: 当日亏损熔断状态已推送到 Worker');
      gateFailing = false;
    } catch (error) {
      gateStatus = error instanceof MevError && error.status === 404 ? 'uncontrolled' : 'disconnected';
      if (!gateFailing) options.log(`mev-remote: 熔断推送失败，下轮重试：${sanitizeEthError(error)}`);
      gateFailing = true;
    }
  }
  options.onGateChange?.(() => { void pushGate(abort.signal); });

  async function receiveAlerts(status: MevWorkerStatusPayload, signal: AbortSignal): Promise<string[]> {
    const ids: string[] = [];
    for (const alert of status.alerts) {
      if (signal.aborted) break;
      try {
        // notifyOnce commits its receipt and outbox row together. A duplicate receipt is also safe to acknowledge.
        if (!alert.id || !receivedIds.has(alert.id)) await options.notify(alert.key, alert.text);
        if (alert.id) {
          ids.push(alert.id);
          receivedIds.add(alert.id);
          if (receivedIds.size > 128) receivedIds.delete(receivedIds.values().next().value!);
        }
      } catch {
        options.log('mev-remote: Worker 告警入队失败，未确认接收');
      }
    }
    if (!signal.aborted && (status.droppedAlerts ?? 0) > 0) {
      await say(`mev:worker-alert-overflow:${status.instanceId}:${status.droppedAlerts}`,
        `【ETH MEV 告警积压】远端节点已淘汰 ${status.droppedAlerts} 条未确认告警，请核对节点日志`);
    }
    return ids;
  }

  function invalidatePolls(): void {
    pollEpoch += 1;
    pollAbort?.abort();
    pollAbort = null;
  }

  async function pollOnce(): Promise<void> {
    const epoch = ++pollEpoch;
    pollAbort?.abort();
    const localAbort = new AbortController();
    pollAbort = localAbort;
    const at = now();
    let heartbeatOk = false;
    let receipt: { instanceId: string; ids: string[] } | null = null;
    await pushGate(localAbort.signal);
    if (epoch !== pollEpoch || shut) return;
    try {
      const status = await requestWorker<MevWorkerStatusPayload>({
        method: 'GET', path: '/worker/v1/status', timeoutMs: READ_TIMEOUT_MS, extraSignal: localAbort.signal,
      });
      if (epoch !== pollEpoch || shut) return;
      if (typeof status?.instanceId !== 'string' || !status.instanceId || !Array.isArray(status.alerts)) throw new Error('远端心跳数据无效');
      if (status.lossGate && gateStatus !== 'uncontrolled') applyGateView(status.lossGate);
      heartbeatOk = true;
      lastHeartbeatAt = now();
      if (lastInstanceId !== status.instanceId) {
        lastState = null;
        lastStateAt = null;
        lastOperator = lastOwner = null;
      }
      lastInstanceId = status.instanceId;
      lastError = null;
      offlineSince = null;
      if (offlineAlerted) {
        const delivered = await say(`mev:worker-online:${lastHeartbeatAt}`, `【ETH MEV 远端节点已恢复】${config.workerId ?? urlHost} 重新连通主平台`);
        if (epoch !== pollEpoch || shut) return;
        if (delivered) offlineAlerted = false;
      }
      if (status.operator) lastOperator = status.operator;
      if (status.owner) lastOwner = status.owner;
      const ids = await receiveAlerts(status, localAbort.signal);
      if (epoch !== pollEpoch || shut) return;
      if (ids.length) receipt = { instanceId: status.instanceId, ids };
      const state = await requestWorker<Record<string, unknown>>({
        method: 'GET', path: '/worker/v1/state', timeoutMs: READ_TIMEOUT_MS, extraSignal: localAbort.signal,
      });
      if (epoch !== pollEpoch || shut) return;
      const stage = (state?.setup as Partial<MevSetupView> | undefined)?.stage;
      const setupOnly = state?.mode === undefined && (stage === 'none' || stage === 'wallet' || stage === 'deploying');
      if (!setupOnly && !validEngineSnapshot(state, status.instanceId)) {
        throw new Error('远端完整状态缺失或无效');
      }
      lastState = state;
      lastStateAt = now();
      stateError = null;
      stateFailureSince = null;
      if (typeof state.operator === 'string') lastOperator = state.operator;
      if (typeof state.owner === 'string') lastOwner = state.owner;
      if (stateAlerted && await say(`mev:state-online:${lastStateAt}`, `【ETH MEV 完整状态已恢复】${config.workerId ?? urlHost} 已取得最新快照`)
        && epoch === pollEpoch && !shut) stateAlerted = false;
    } catch (err) {
      // L089：被更新的写操作或新一轮轮询淘汰的迟到失败不得污染最新在线状态
      if (epoch !== pollEpoch || shut) return;
      if (heartbeatOk) {
        stateError = `完整状态读取失败：${sanitizeEthError(err)}`;
        stateFailureSince ??= at;
        if (!stateAlerted && now() - stateFailureSince >= OFFLINE_ALERT_MS) {
          options.log(`mev-remote: ${urlHost} ${stateError}`);
          if (await say(`mev:state-failed:${stateFailureSince}`, `【ETH MEV 完整状态读取失败】${config.workerId ?? urlHost} 心跳正常，已超过 30 秒未能取得完整快照`)
            && epoch === pollEpoch && !shut) stateAlerted = true;
        }
        return;
      }
      lastError = sanitizeEthError(err);
      if (offlineSince === null) offlineSince = at;
      if (!offlineAlerted && at - offlineSince >= OFFLINE_ALERT_MS) {
        options.log(`mev-remote: 远端节点 ${urlHost} 已失联超过 30 秒：${lastError}`);
        if (await say(`mev:worker-offline:${offlineSince}`, `【ETH MEV 远端节点失联】${config.workerId ?? urlHost} 已无法连接（${lastError}），请检查节点机与网络`)
          && epoch === pollEpoch && !shut) offlineAlerted = true;
      }
    } finally {
      if (receipt && epoch === pollEpoch && !shut) {
        try {
          await requestWorker({ method: 'POST', path: '/worker/v1/alerts/ack', body: receipt, timeoutMs: READ_TIMEOUT_MS, extraSignal: localAbort.signal });
        } catch {
          if (!localAbort.signal.aborted) options.log('mev-remote: 告警确认未完成，等待 Worker 重放');
        }
      }
      if (pollAbort === localAbort) pollAbort = null;
    }
  }

  function freshness(at: number) {
    return {
      stale: lastStateAt === null || at - lastStateAt > STALE_AFTER_MS,
      disconnected: lastHeartbeatAt === null || at - lastHeartbeatAt > STALE_AFTER_MS,
    };
  }

  function decoratedState(): unknown {
    const at = now();
    const { stale, disconnected } = freshness(at);
    const workerStatus = incompatible ? 'incompatible' : disconnected ? 'offline' : stateError || stale ? 'degraded' : 'online';
    const error = lastError ?? stateError;
    const setupFallback: MevSetupView = {
      stage: lastState && 'mode' in lastState ? 'ready' : 'none',
      managed: true,
      remote: true,
      workerId: config.workerId ?? null,
      operator: lastOperator,
      owner: lastOwner,
      rpcHost: urlHost,
      defaultRpc: false,
      wallet: null,
      rpcError: error,
      deploy: null,
      error: incompatible ? '远端 Worker 协议版本不兼容' : error ?? (stale ? `正在连接远端节点 ${urlHost}` : null),
      checkedAt: at,
    };

    if (!lastState) {
      return {
        setup: setupFallback,
        worker: {
          mode: 'remote',
          workerId: config.workerId ?? null,
          status: workerStatus,
          urlHost,
          protocolVersion: MEV_WORKER_PROTOCOL_VERSION,
          instanceId: lastInstanceId,
          transport: 'http',
          wsConnected: false,
          logsSubscribed: false,
          pendingTxSubscribed: false,
          mevShare: { enabled: false, connected: false, hintsMatched: 0, backrunsSubmitted: 0, lastError: null },
          mempool: { enabled: false, active: false, seenTxs: 0, simulated: 0, submitted: 0 },
          discovery: { enabled: false, discoveredPools: 0, rejectedHoneypots: 0 },
          lastHeartbeatAt,
          stale: true,
          error,
        },
      };
    }

    const base = lastState as Partial<MevStateView> & { setup?: MevSetupView };
    const existingWorker = base.worker;
    return {
      ...base,
      setup: {
        ...(base.setup ?? setupFallback), managed: true, remote: true, workerId: config.workerId ?? null,
        ...(!existingWorker && (error || stale || incompatible) ? { error: setupFallback.error } : {}),
      },
      ...(existingWorker ? {
        worker: {
          ...existingWorker,
          mode: 'remote',
          workerId: config.workerId ?? existingWorker.workerId ?? null,
          status: workerStatus === 'online' ? existingWorker.status : workerStatus,
          urlHost,
          lastHeartbeatAt,
          stale,
          error: error ?? (stale ? '远端完整状态已过期' : existingWorker.error),
        },
      } : {}),
    };
  }

  const rejectRemoteManaged = () => {
    throw new MevError(409, 'remote_managed', 'MEV 由远端以太坊节点 Worker 托管，私钥与节点仅在节点机本地配置，不可在主平台录入或修改');
  };

  const extractReqId = (body: unknown): string | undefined => {
    const id = (body && typeof body === 'object' && !Array.isArray(body)) ? (body as { requestId?: unknown }).requestId : undefined;
    return typeof id === 'string' && id ? id : undefined;
  };

  const views: MevViews = {
    state: () => decoratedState(),
    overviewStatus: () => decoratedState(),
    async settings(body) {
      invalidatePolls();
      const res = await requestWorker<unknown>({ method: 'POST', path: '/worker/v1/settings', body, timeoutMs: WRITE_TIMEOUT_MS });
      await pollOnce().catch(() => undefined);
      return res;
    },
    async start(body, subject) {
      if (incompatible) throw new MevError(503, 'mev_worker_incompatible', '远端 MEV Worker 协议版本不兼容，已停止转发写操作');
      const { stale, disconnected } = freshness(now());
      if (!lastState?.mode || offlineSince !== null || stateFailureSince !== null || disconnected || stale) {
        throw new MevError(503, 'mev_worker_offline', `远端 MEV Worker 离线或状态已过期（${urlHost}），恢复在线前不允许开始实盘`);
      }
      invalidatePolls();
      const res = await requestWorker<unknown>({
        method: 'POST', path: '/worker/v1/live/start', body, tradeSubject: subject,
        timeoutMs: WRITE_TIMEOUT_MS, operation: 'live-start', requestId: extractReqId(body),
      });
      await pollOnce().catch(() => undefined);
      return res;
    },
    async stop(body, subject) {
      invalidatePolls();
      const res = await requestWorker<unknown>({
        method: 'POST', path: '/worker/v1/live/stop', body, tradeSubject: subject,
        timeoutMs: WRITE_TIMEOUT_MS, operation: 'live-stop', requestId: extractReqId(body),
      });
      await pollOnce().catch(() => undefined);
      return res;
    },
    async tokens(body) {
      invalidatePolls();
      const res = await requestWorker<unknown>({ method: 'POST', path: '/worker/v1/tokens', body, timeoutMs: WRITE_TIMEOUT_MS });
      await pollOnce().catch(() => undefined);
      return res;
    },
    setup: () => { rejectRemoteManaged(); return Promise.resolve(); },
    async deploy(body, subject) {
      invalidatePolls();
      const res = await requestWorker<unknown>({
        method: 'POST', path: '/worker/v1/setup/deploy', body, tradeSubject: subject,
        timeoutMs: DEPLOY_TIMEOUT_MS, operation: 'deploy', requestId: extractReqId(body),
      });
      await pollOnce().catch(() => undefined);
      return res;
    },
    reset: () => { rejectRemoteManaged(); },
    rpc: () => { rejectRemoteManaged(); },
    async tradeRequestStatus(operation, requestId, subject): Promise<TradeRequestResolution> {
      try {
        return await requestWorker<TradeRequestResolution>({
          method: 'GET',
          path: `/worker/v1/trade-requests/${encodeURIComponent(operation)}/${encodeURIComponent(requestId)}`,
          tradeSubject: subject,
          timeoutMs: READ_TIMEOUT_MS,
        });
      } catch {
        return { state: 'unavailable' };
      }
    },
    failure(cause) {
      if (cause instanceof MevError) return { status: cause.status, body: { code: cause.code, message: cause.message }, internal: false };
      if (cause instanceof SettingsError) return { status: 400, body: { code: 'invalid_settings', message: cause.message }, internal: false };
      return { status: 500, body: { code: 'internal', message: 'MEV 远端调度模块内部错误' }, internal: true };
    },
  };

  return {
    views,
    engine: () => null,
    operatorAddress: () => lastOperator,
    gateStatus: () => gateStatus,
    shutdown() {
      shut = true;
      invalidatePolls();
      abort.abort();
      abort = new AbortController();
      if (ownPool) void ownPool.close();
    },
    async loop(context) {
      while (!context.stopped() && !shut) {
        await pollOnce();
        await context.pause(pollIntervalMs);
      }
    },
  };
}
