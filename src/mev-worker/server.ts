// 独立 MEV Worker HTTP 控制服务（运行在未来 Reth+Lighthouse 节点机，零私钥出机，全写操作带 HMAC+防重放鉴权与 L204 原号回执）。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdirSync } from 'node:fs';
import { ContractError } from '../contracts.ts';
import { sanitizeEthError } from '../eth/endpoints.ts';
import { closeSharedKeepAlivePool } from '../eth/http-pool.ts';
import { openMev, type MevManager, type MevOptions } from '../service/mev.ts';
import { createWorkerAuthVerifier } from './auth.ts';
import { createLossGateLease, parseLossGatePush } from '../shared/loss-gate-lease.ts';
import type { MevWorkerConfig, MevWorkerSecrets } from './config.ts';
import {
  MEV_WORKER_HEADERS,
  MEV_WORKER_PROTOCOL_VERSION,
  type MevWorkerAlert,
  type MevWorkerStatusPayload,
} from './protocol.ts';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_QUEUED_ALERTS = 64;
const MAX_SEEN_ALERT_KEYS = 256;

export interface MevWorkerServerOptions {
  config: MevWorkerConfig;
  secrets: MevWorkerSecrets;
  mevOptions?: MevOptions;
  now?: () => number;
  monoNow?: () => number;
  log?: (line: string) => void;
}

export interface MevWorkerServer {
  server: Server;
  manager: MevManager;
  instanceId: string;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('请求体超过 64KB 上限');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function createMevWorkerServer(options: MevWorkerServerOptions): MevWorkerServer {
  const { config, secrets } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const instanceId = randomUUID();
  mkdirSync(config.dataDir, { recursive: true });
  const lossGate = createLossGateLease({ dir: config.dataDir, monoNow: options.monoNow, log });

  const verifier = createWorkerAuthVerifier({ token: secrets.controlToken, now });
  const alertQueue: MevWorkerAlert[] = [];
  const seenAlertKeys = new Set<string>();
  let droppedAlerts = 0;

  function pushAlert(key: string, text: string): void {
    if (seenAlertKeys.has(key) || alertQueue.some(a => a.key === key)) return;
    seenAlertKeys.add(key);
    if (seenAlertKeys.size > MAX_SEEN_ALERT_KEYS) seenAlertKeys.delete(seenAlertKeys.values().next().value!);
    alertQueue.push({ id: randomUUID(), key, text, at: now() });
    if (alertQueue.length > MAX_QUEUED_ALERTS) {
      const dropped = alertQueue.shift();
      if (dropped) seenAlertKeys.delete(dropped.key);
      droppedAlerts++;
      log(`mev-worker: 未确认告警超过 ${MAX_QUEUED_ALERTS} 条，累计淘汰 ${droppedAlerts} 条`);
    }
  }

  // L211：未预先部署合约时通过 workerPending 将 LoadCredential 私钥仅留在内存，绝不落盘到 dataDir/mev-wallet.json，
  // 节点配置（rpcUrl/sendRpcUrl/wsUrl/ipcPath）每次重启均权威读取 /etc/mev-worker/config.json。
  const managedSource = config.executor
    ? {
        config: { mode: 'local' as const, executor: config.executor, owner: config.owner, ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}), ...(config.ipcPath ? { ipcPath: config.ipcPath } : {}) },
        secrets: { rpcUrl: config.rpcUrl ?? 'http://127.0.0.1:8545', privateKey: secrets.privateKey, ...(config.sendRpcUrl ? { sendRpcUrl: config.sendRpcUrl } : {}) },
      }
    : {
        workerPending: {
          owner: config.owner,
          privateKey: secrets.privateKey,
          ...(config.rpcUrl ? { rpcUrl: config.rpcUrl } : {}),
          ...(config.sendRpcUrl ? { sendRpcUrl: config.sendRpcUrl } : {}),
          ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}),
          ...(config.ipcPath ? { ipcPath: config.ipcPath } : {}),
        },
      };

  const manager = openMev(
    managedSource,
    config.dataDir,
    {
      ...options.mevOptions,
      openGate: lossGate.openBlock,
      now,
      ...(config.pollMs !== undefined ? { pollMs: config.pollMs } : {}),
      workerMode: 'remote',
      workerId: config.workerId,
      instanceId,
      ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}),
      ...(config.ipcPath ? { ipcPath: config.ipcPath } : {}),
    },
    { log, notify: pushAlert },
  );

  function replyJson(res: ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      [MEV_WORKER_HEADERS.protocol]: String(MEV_WORKER_PROTOCOL_VERSION),
      [MEV_WORKER_HEADERS.instance]: instanceId,
    });
    res.end(json);
  }

  function buildStatusPayload(): MevWorkerStatusPayload {
    const eng = manager.engine();
    const state = eng?.views.state();
    return {
      protocolVersion: MEV_WORKER_PROTOCOL_VERSION,
      instanceId,
      workerId: config.workerId,
      checkedAt: now(),
      ready: Boolean(eng && state?.verification.ok),
      mode: state?.mode ?? 'observe',
      operator: manager.operatorAddress(),
      owner: config.owner,
      executor: state?.executor ?? config.executor ?? null,
      headBlock: state?.head?.number ?? null,
      rpcError: state?.rpcError ?? null,
      alerts: alertQueue.slice(),
      droppedAlerts,
      lossGate: lossGate.view(),
    };
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(err => {
      log(`mev-worker: 未捕获请求异常：${sanitizeEthError(err).slice(0, 200)}`);
      if (!res.headersSent) replyJson(res, 500, { code: 'internal', message: 'Worker 内部错误' });
      else res.end();
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
    catch { replyJson(res, 400, { code: 'bad_request', message: '请求路径无效' }); return; }
    const pathname = url.pathname;

    // 最小无敏感信息就绪探针，供本机 systemd 启动检验
    if (method === 'GET' && pathname === '/healthz') {
      replyJson(res, 200, { ok: true, protocolVersion: MEV_WORKER_PROTOCOL_VERSION, instanceId });
      return;
    }

    let rawBody: Buffer;
    try { rawBody = await readBody(req); }
    catch { replyJson(res, 413, { code: 'payload_too_large', message: '请求体过大' }); return; }

    const auth = verifier.verify({
      method,
      path: `${pathname}${url.search}`,
      headers: req.headers,
      body: rawBody,
    });
    if (!auth.ok) {
      replyJson(res, auth.status, { code: auth.code, message: auth.message });
      return;
    }

    // 收到已鉴权的控制面请求：刷新本地死手开关时钟
    manager.engine()?.touchControl(now());

    const subjectRaw = req.headers[MEV_WORKER_HEADERS.tradeSubject];
    const subjectText = Array.isArray(subjectRaw)
      ? String(subjectRaw[0] ?? '').trim()
      : typeof subjectRaw === 'string'
        ? subjectRaw.trim()
        : '';
    const subject = subjectText || undefined;
    let body: unknown;
    if (method === 'POST') {
      try { body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {}; }
      catch { replyJson(res, 400, { code: 'invalid_json', message: '请求体不是有效 JSON' }); return; }
    }

    try {
      if (method === 'GET' && pathname === '/worker/v1/status') {
        replyJson(res, 200, buildStatusPayload());
        return;
      }
      if (method === 'POST' && pathname === '/worker/v1/alerts/ack') {
        const ack = body as { instanceId?: unknown; ids?: unknown } | null;
        if (ack?.instanceId !== instanceId) {
          replyJson(res, 409, { code: 'worker_changed', message: 'Worker 实例已变更' });
          return;
        }
        if (!Array.isArray(ack.ids) || !ack.ids.length || ack.ids.length > MAX_QUEUED_ALERTS
          || !ack.ids.every(id => typeof id === 'string' && id.length === 36)) {
          replyJson(res, 400, { code: 'invalid_ack', message: '告警确认编号无效' });
          return;
        }
        const ids = new Set(ack.ids);
        for (let i = alertQueue.length - 1; i >= 0; i--) {
          if (ids.has(alertQueue[i]!.id)) alertQueue.splice(i, 1);
        }
        replyJson(res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && pathname === '/worker/v1/loss-breaker') {
        try { replyJson(res, 200, lossGate.receive(body)); }
        catch { replyJson(res, 400, { code: 'invalid_loss_breaker', message: '熔断推送格式无效' }); }
        return;
      }
      if (method === 'GET' && pathname === '/worker/v1/state') {
        replyJson(res, 200, manager.views.state());
        return;
      }
      if (method === 'POST' && pathname === '/worker/v1/settings') {
        replyJson(res, 200, await manager.views.settings(body));
        return;
      }
      const requireSubjectForRequestId = (): boolean => {
        const rec = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
        if (rec && rec.requestId !== undefined && !subject) {
          replyJson(res, 400, { code: 'invalid_request', message: '携带请求编号时须提供会话标识' });
          return false;
        }
        return true;
      };
      if (method === 'POST' && pathname === '/worker/v1/live/start') {
        if (!requireSubjectForRequestId()) return;
        replyJson(res, 200, await manager.views.start(body, subject));
        return;
      }
      if (method === 'POST' && pathname === '/worker/v1/live/stop') {
        if (!requireSubjectForRequestId()) return;
        replyJson(res, 200, await manager.views.stop(body, subject));
        return;
      }
      if (method === 'POST' && pathname === '/worker/v1/tokens') {
        replyJson(res, 200, await manager.views.tokens(body));
        return;
      }
      if (method === 'POST' && pathname === '/worker/v1/setup/deploy') {
        if (!requireSubjectForRequestId()) return;
        replyJson(res, 200, await manager.views.deploy(body, subject));
        return;
      }
      if (method === 'GET' && pathname.startsWith('/worker/v1/trade-requests/')) {
        const parts = pathname.slice('/worker/v1/trade-requests/'.length).split('/');
        if (parts.length === 2 && parts[0] && parts[1] && subject) {
          let op: string, reqId: string;
          try { op = decodeURIComponent(parts[0]); reqId = decodeURIComponent(parts[1]); }
          catch { replyJson(res, 400, { code: 'bad_request', message: '请求参数编码无效' }); return; }
          const resolution = await manager.views.tradeRequestStatus?.(op, reqId, subject)
            ?? { state: 'unavailable' };
          replyJson(res, 200, resolution);
          return;
        }
        replyJson(res, 400, { code: 'invalid_request', message: '缺少操作名、请求号或会话标识' });
        return;
      }
      replyJson(res, 404, { code: 'not_found', message: 'Worker 接口不存在' });
    } catch (error) {
      if (error instanceof ContractError) {
        replyJson(res, error.status, { code: error.code, message: error.message });
        return;
      }
      const failure = manager.views.failure(error);
      if (failure.internal) log(`mev-worker: 接口 ${pathname} 出错：${sanitizeEthError(error).slice(0, 200)}`);
      replyJson(res, failure.status, failure.body);
    }
  }

  let stopped = false;
  let loopPromise: Promise<void> | null = null;
  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let sleepResolve: (() => void) | null = null;

  const pause = (ms: number): Promise<void> => new Promise(resolve => {
    if (stopped) { resolve(); return; }
    sleepResolve = resolve;
    sleepTimer = setTimeout(() => { sleepTimer = null; sleepResolve = null; resolve(); }, ms);
    sleepTimer.unref?.();
  });

  return {
    server,
    manager,
    instanceId,
    async start() {
      stopped = false;
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.listenPort, config.listenHost, () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      loopPromise = manager.loop({ stopped: () => stopped, pause });
      const addr = server.address() as AddressInfo;
      return { host: addr.address, port: addr.port };
    },
    async stop() {
      stopped = true;
      if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null; }
      sleepResolve?.();
      sleepResolve = null;
      manager.shutdown();
      server.closeIdleConnections?.();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await loopPromise?.catch(() => undefined);
      await closeSharedKeepAlivePool().catch(() => undefined);
    },
  };
}
