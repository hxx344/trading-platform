// 领先测速独立工作线程：把 9 条公开参考/DEX WebSocket 流、1 秒攒批落盘与 lead.sqlite 清理彻底移出 DEX 实盘主事件循环。
// 遵守 L211：仅透传白名单代理环境变量，严禁把主线程完整环境块或凭据传入 Worker。
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createLeadTester } from './lead-streams.ts';
import { LeadError } from './lead.ts';
import { adaptNativeWebSocket } from './low-latency-ws.ts';
import { proxyEnvOnly } from './proxy-env.ts';
import { ParamsError } from './strategy.ts';
import type { MarketSpec } from './model.ts';
import type { LeadAnalyzeView, LeadVenue, LeadView } from './views.ts';

type DexMarketsSnapshot = Record<LeadVenue, readonly MarketSpec[]>;

interface WorkerInitData {
  leadStoreFile: string;
  initialMarkets: DexMarketsSnapshot;
  analyzeTimeoutMs?: number;
}

type RpcMethod = 'view' | 'addWatcher' | 'toggleWatcher' | 'removeWatcher' | 'analyze' | 'clearData' | 'refreshCatalog' | 'close';

type ParentMessage =
  | { type: 'markets'; markets: DexMarketsSnapshot }
  | { type: 'rpc'; id: number; method: RpcMethod; args: unknown[] };

type WorkerMessage =
  | { type: 'log'; line: string }
  | { type: 'rpc'; id: number; ok: true; result: unknown }
  | { type: 'rpc'; id: number; ok: false; error: { kind?: 'lead' | 'params'; status?: number; code?: string; message: string } };

export { proxyEnvOnly };

if (!isMainThread && parentPort && workerData && typeof (workerData as WorkerInitData).leadStoreFile === 'string' && !('file' in (workerData as object))) {
  const init = workerData as WorkerInitData;
  let markets: DexMarketsSnapshot = init.initialMarkets ?? { lighter: [], rh: [], entropy: [] };
  const tester = createLeadTester({
    leadStoreFile: init.leadStoreFile,
    fetchImpl: fetch,
    connect: url => adaptNativeWebSocket(new WebSocket(url)),
    now: Date.now,
    monoNow: () => performance.now(),
    log: line => parentPort!.postMessage({ type: 'log', line } satisfies WorkerMessage),
    dexMarkets: () => markets,
    ...(init.analyzeTimeoutMs !== undefined && { analyzeTimeoutMs: init.analyzeTimeoutMs }),
  });

  parentPort.on('message', async (msg: ParentMessage) => {
    if (msg.type === 'markets') {
      markets = msg.markets;
      tester.tickMaintenance();
      return;
    }
    if (msg.type === 'rpc') {
      try {
        const fn = tester[msg.method] as (...args: unknown[]) => unknown;
        const result = await fn(...msg.args);
        parentPort!.postMessage({ type: 'rpc', id: msg.id, ok: true, result } satisfies WorkerMessage);
        if (msg.method === 'close') {
          parentPort!.close();
          process.exit(0);
        }
      } catch (error) {
        const payload: WorkerMessage = error instanceof LeadError
          ? { type: 'rpc', id: msg.id, ok: false, error: { kind: 'lead', status: error.status, code: error.code, message: error.message } }
          : error instanceof ParamsError
            ? { type: 'rpc', id: msg.id, ok: false, error: { kind: 'params', message: error.message } }
            : { type: 'rpc', id: msg.id, ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
        parentPort!.postMessage(payload);
        if (msg.method === 'close') {
          parentPort!.close();
          process.exit(0);
        }
      }
    }
  });
}

export interface LeadTesterProxyOptions {
  leadStoreFile: string;
  log: (line: string) => void;
  dexMarkets: () => DexMarketsSnapshot;
  analyzeTimeoutMs?: number;
}

export function hasEnabledLeadWatcher(file: string): boolean {
  if (file === ':memory:' || !existsSync(file)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=500; PRAGMA query_only=ON; PRAGMA cache_size=-128');
    const row = db.prepare('SELECT 1 AS hit FROM lead_watchers WHERE enabled = 1 LIMIT 1').get() as { hit?: number } | undefined;
    return row?.hit === 1;
  } catch (error) {
    // 明确缺表时可视为无启用监视项；WAL 需恢复、锁冲突或只读打开异常均 fail-open，交由读写 Worker 启动恢复或显式上报错误。
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) return false;
    return true;
  } finally {
    try { db?.close(); } catch { /* 忽略关闭错误 */ }
  }
}

export function createLeadTesterWorkerProxy(options: LeadTesterProxyOptions) {
  const { leadStoreFile, log, dexMarkets, analyzeTimeoutMs } = options;
  let worker: Worker | null = null;
  let closed = false;
  let rpcSeq = 0;
  let closingPromise: Promise<void> | null = null;
  const inflight = new Map<number, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();

  function rejectAll(error: Error): void {
    for (const entry of inflight.values()) entry.reject(error);
    inflight.clear();
  }

  function spawn(): Worker {
    if (worker) return worker;
    const data: WorkerInitData = {
      leadStoreFile,
      initialMarkets: dexMarkets(),
      ...(analyzeTimeoutMs !== undefined && { analyzeTimeoutMs }),
    };
    const w = new Worker(new URL('./lead-runtime-worker.ts', import.meta.url), {
      workerData: data,
      env: proxyEnvOnly(),
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    worker = w;
    w.on('message', (msg: WorkerMessage) => {
      if (msg.type === 'log') {
        log(msg.line);
        return;
      }
      if (msg.type === 'rpc') {
        const entry = inflight.get(msg.id);
        if (!entry) return;
        inflight.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else if (msg.error.kind === 'lead') {
          entry.reject(new LeadError(msg.error.status ?? 400, msg.error.code ?? 'lead_error', msg.error.message));
        } else if (msg.error.kind === 'params') {
          entry.reject(new ParamsError(msg.error.message));
        } else {
          entry.reject(new Error(msg.error.message));
        }
      }
    });
    w.on('error', err => {
      log(`varlighter: 领先测速工作线程出错：${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    });
    w.on('exit', code => {
      if (worker === w) worker = null;
      if (inflight.size) {
        rejectAll(closed
          ? new LeadError(503, 'unavailable', '测速服务已停止')
          : new LeadError(500, 'lead_worker_exited', `领先测速线程退出（code ${code}），请重试`));
      }
    });
    return w;
  }

  // 仅当 lead.sqlite 中存在已启用的测速监视项时才在启动期拉起常驻 Worker，全部暂停时按需启动。
  if (hasEnabledLeadWatcher(leadStoreFile)) {
    spawn();
  }

  function call<T>(method: RpcMethod, ...args: unknown[]): Promise<T> {
    if (closed) return Promise.reject(new LeadError(503, 'unavailable', '测速服务已停止'));
    const w = spawn();
    const id = ++rpcSeq;
    return new Promise<T>((resolve, reject) => {
      inflight.set(id, { resolve: resolve as (val: unknown) => void, reject });
      try {
        w.postMessage({ type: 'rpc', id, method, args } satisfies ParentMessage);
      } catch (error) {
        inflight.delete(id);
        reject(error);
      }
    });
  }

  function updateMarkets(markets: DexMarketsSnapshot): void {
    if (closed || !worker) return;
    worker.postMessage({ type: 'markets', markets } satisfies ParentMessage);
  }

  function close(): void {
    if (closed) return;
    closed = true;
    const w = worker;
    if (!w) {
      closingPromise = Promise.resolve();
      return;
    }
    const id = ++rpcSeq;
    closingPromise = new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceTimer);
        if (worker === w) worker = null;
        resolve();
      };
      const forceTimer = setTimeout(() => {
        void w.terminate().then(done, done);
      }, 1_500);
      forceTimer.unref?.();
      w.once('exit', done);
      try {
        w.postMessage({ type: 'rpc', id, method: 'close', args: [] } satisfies ParentMessage);
      } catch {
        void w.terminate().then(done, done);
      }
    });
  }

  return {
    view: (opts?: { compact?: boolean; fetchCatalog?: boolean }) => call<LeadView>('view', opts),
    addWatcher: (body: unknown) => call<LeadView>('addWatcher', body),
    toggleWatcher: (body: unknown) => call<LeadView>('toggleWatcher', body),
    removeWatcher: (body: unknown) => call<LeadView>('removeWatcher', body),
    analyze: (body: unknown) => call<LeadAnalyzeView>('analyze', body),
    clearData: (body: unknown) => call<LeadView>('clearData', body),
    refreshCatalog: () => call<LeadView>('refreshCatalog'),
    updateMarkets,
    close,
    idle: () => closingPromise ?? Promise.resolve(),
  };
}
