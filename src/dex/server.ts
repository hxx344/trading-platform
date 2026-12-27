import { createRuntimeCounters } from '../core/runtime-metrics.ts';
// DEX 价差服务的本机套接字（docs/dexspread.md 第 11.2 节）：status、page（页面接口转发）、var-token（执行面推送 token）。
// 读完整个请求体才处理、才应答；不认识会话与只读令牌，鉴权都在执行面。
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { orderBenchStartUnconfirmed } from './order-bench-receipt.ts';
import { DEX_INPUT_LIMIT, DEX_INSTANCE_HEADER, DEX_OUTPUT_LIMIT, DEX_PAGE_PATH, DEX_PATH, DEX_PROTOCOL, DEX_TRADE_IPC, DexError,
  type DexAccountsState, type DexCrashView, type DexPageAnswer, type DexPageRequest, type DexStatus, type DexTokenPush } from './protocol.ts';
import type { ProcessLogEntry } from '../core/log-ring.ts';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { isTradeSubject } from './trade-commands.ts';
import { parseLossGatePush, type LossGatePush, type LossGateView } from '../shared/loss-gate-lease.ts';

export const DEX_SHUTDOWN_DRAIN_MS = 2_500;

function scrubDexError(text: string): string {
  return redactClientAddresses(redactDiagnostic(text))
    .replace(/0x[0-9a-fA-F]{8,}/g, '0x…')
    .replace(/[0-9a-fA-F]{24,}/g, '…')
    .replace(/\d{5,}/g, '…')
    .slice(0, 200);
}

export interface DexHandlers {
  page(request: DexPageRequest): Promise<DexPageAnswer>;
  trade?(request: DexPageRequest): Promise<DexPageAnswer>;
  /** 收下推送；比已收到的旧时返回假（不生效）。 */
  token(push: DexTokenPush): boolean;
  /** 当前生效的 token 的摘要（租约过期或没收到时为 null）。 */
  tokenDigest(): string | null;
  crash(): DexCrashView | null;
  /** 实盘告警，由执行服务代发飞书。 */
  alerts?(): { key: string; text: string }[];
  lossGate?(push: LossGatePush): { accepted: boolean; persisted: boolean; view: LossGateView };
  lossGateView?(): LossGateView;
  /** 只读场所账户标识（不含私钥与 API 密钥编号），供资产账本同步去重。 */
  accounts?(): DexAccountsState;
  /** 只读近期日志环形缓冲，供执行面跨进程日志聚合。 */
  logs?(options: { since: number; limit: number }): readonly ProcessLogEntry[];
}

async function readInput(req: IncomingMessage): Promise<unknown> {
  const pieces: Buffer[] = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > DEX_INPUT_LIMIT) throw new DexError('DEX 请求过大', 413);
    pieces.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(pieces, bytes).toString('utf8')); } catch { throw new DexError('DEX 请求格式无效', 400); }
}

function json(res: ServerResponse, status: number, value: unknown, closeAfter = false): void {
  if (res.destroyed) return;
  const bytes = Buffer.from(JSON.stringify(value ?? null));
  if (bytes.length > DEX_OUTPUT_LIMIT) throw new DexError('DEX 应答过大');
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': bytes.length,
    ...(closeAfter ? { connection: 'close' } : {}),
  });
  res.end(bytes);
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function parsePageRequest(input: unknown): DexPageRequest {
  const value = record(input);
  const { method, path, query, noFetch, reportAt } = value;
  if ((method !== 'GET' && method !== 'POST') || typeof path !== 'string' || !DEX_PAGE_PATH.test(path) || path.includes('//')) throw new DexError('DEX 页面请求无效', 400);
  if (!Array.isArray(query) || query.length > 32 || !query.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string')) throw new DexError('DEX 页面请求的参数无效', 400);
  if (noFetch !== undefined && typeof noFetch !== 'boolean') throw new DexError('DEX 页面请求无效', 400);
  if (reportAt !== undefined && (typeof reportAt !== 'number' || !Number.isSafeInteger(reportAt) || reportAt <= 0 ||
      method !== 'GET' || noFetch !== true || !['scalp/telemetry', 'scalp/profit'].includes(path))) throw new DexError('DEX 页面请求无效', 400);
  return { method, path, ...(typeof reportAt === 'number' ? { reportAt } : {}), query: query as [string, string][], ...(method === 'POST' ? { body: value.body ?? null } : {}), ...(noFetch === true ? { noFetch: true } : {}) };
}

export function parseTokenPush(input: unknown): DexTokenPush {
  const { seq, token, problem } = record(input);
  if (!Number.isSafeInteger(seq) || (seq as number) < 0 || typeof token !== 'string' || token.length > 16 * 1024 || typeof problem !== 'string' || problem.length > 300) throw new DexError('token 推送格式无效', 400);
  return { seq: seq as number, token, problem };
}

export function createDexServer(handlers: DexHandlers, build: string) {
  const instance = randomUUID();
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const inflight = new Set<Promise<void>>();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const runtime = createRuntimeCounters();
  let loopReset = performance.now(), lastLoopMs: number | null = null;
  const processStatus = () => {
    // 一分钟一个窗口；读的是上一个完整窗口的 p99（刚启动时是当前窗口）。
    const monoNow = performance.now();
    if (monoNow - loopReset >= 60_000 || monoNow < loopReset) { lastLoopMs = loop.count ? loop.percentile(99) / 1e6 : null; loop.reset(); loopReset = monoNow; }
    const memory = process.memoryUsage();
    return { rss: memory.rss, heapUsed: memory.heapUsed, loopDelayMs: lastLoopMs ?? (loop.count ? loop.percentile(99) / 1e6 : null) };
  };
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (closed) { res.destroy(); return; }
    res.setHeader(DEX_INSTANCE_HEADER, instance);
    if (req.method === 'GET' && req.url === DEX_PATH + 'status') {
      const status: DexStatus = { build, instance, protocol: DEX_PROTOCOL, process: processStatus(), runtime: runtime.read(), crash: handlers.crash(), token: handlers.tokenDigest(), alerts: handlers.alerts?.() ?? [], ...(handlers.lossGateView ? { lossGate: handlers.lossGateView() } : {}) };
      return json(res, 200, status);
    }
    if (req.method === 'GET' && req.url === DEX_PATH + 'accounts') {
      return json(res, 200, handlers.accounts?.() ?? { accounts: {}, problem: null });
    }
    if (req.method === 'GET' && (req.url === DEX_PATH + 'logs' || req.url?.startsWith(DEX_PATH + 'logs?'))) {
      const parsed = URL.parse(req.url, 'http://dex.local');
      const rawLimit = Number(parsed?.searchParams.get('limit') ?? 200);
      const rawSince = Number(parsed?.searchParams.get('since') ?? 0);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 200;
      const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.trunc(rawSince) : 0;
      return json(res, 200, { source: 'dex', instance, items: handlers.logs ? handlers.logs({ since, limit }) : [] });
    }
    const op = req.method === 'POST' && req.url?.startsWith(DEX_PATH) ? req.url.slice(DEX_PATH.length) : '';
    if (op !== 'page' && op !== 'var-token' && op !== 'loss-breaker' && (op !== DEX_TRADE_IPC || !handlers.trade)) return json(res, 404, { message: '未知 DEX 操作' });
    if (req.headers['content-type'] !== 'application/json') return json(res, 415, { message: 'DEX 请求需要 JSON' });
    if (Number(req.headers['content-length']) > DEX_INPUT_LIMIT) return json(res, 413, { message: 'DEX 请求过大' });
    const input = await readInput(req);
    if (closed) { res.destroy(); return; }
    if (op === 'var-token') {
      const push = parseTokenPush(input);
      const accepted = handlers.token(push);
      return json(res, 200, { accepted, token: handlers.tokenDigest() });
    }
    if (op === 'loss-breaker') {
      if (!handlers.lossGate) return json(res, 404, { message: '未知 DEX 操作' });
      let push: LossGatePush;
      try { push = parseLossGatePush(input); } catch (error) { throw new DexError(error instanceof Error ? error.message : '熔断推送格式无效', 400); }
      return json(res, 200, handlers.lossGate(push));
    }
    const page = parsePageRequest(input);
    if (op === DEX_TRADE_IPC && handlers.trade) {
      const { tradeSubject } = record(input);
      if (!isTradeSubject(tradeSubject) || page.noFetch) return json(res, 400, { message: 'DEX 交易请求缺少可信会话' });
      try { return json(res, 200, await handlers.trade({ ...page, tradeSubject }), closed); }
      catch { res.destroy(); return; }
    }
    if (page.method === 'GET') return json(res, 200, await handlers.page(page), closed);
    try {
      const answer = await handlers.page(page);
      if (answer.status === 500 || orderBenchStartUnconfirmed(page, answer)) { res.destroy(); return; }
      return json(res, 200, answer, closed);
    } catch {
      // Once dispatched, a failed write or reply cannot prove rejection to an older executor either.
      res.destroy();
    }
  }
  const server = createServer((req, res) => {
    const finished = new Promise<void>(resolve => {
      if (res.writableFinished || res.destroyed) { resolve(); return; }
      const done = () => { res.off('finish', done); res.off('close', done); resolve(); };
      res.once('finish', done);
      res.once('close', done);
    });
    const task = handle(req, res).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      const status = error?.status;
      const known = error instanceof DexError && Number.isInteger(status) && status >= 400 && status <= 599;
      if (!known) process.stderr.write(`DEX 请求处理失败：${scrubDexError(error instanceof Error ? error.message : '未知错误')}\n`);
      json(res, known ? status : 500, { message: known ? String(error.message).slice(0, 240) : 'DEX 价差服务内部错误' }, closed);
    }).then(() => finished).finally(() => { inflight.delete(task); });
    inflight.add(task);
  });
  // 回测最长约 2 分钟（执行面读超时 120 秒）。
  server.requestTimeout = 150_000;
  server.headersTimeout = 10_000;
  return {
    server,
    instance,
    inflightCount: () => inflight.size,
    close(drainMs = DEX_SHUTDOWN_DRAIN_MS): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      runtime.close();
      loop.disable();
      if (server.listening) server.close();
      server.closeIdleConnections();
      if (inflight.size === 0) {
        server.closeAllConnections();
        closePromise = Promise.resolve();
        return closePromise;
      }
      const budget = Math.max(0, Math.trunc(drainMs));
      closePromise = (async () => {
        if (budget > 0 && inflight.size > 0) {
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              Promise.allSettled([...inflight]),
              new Promise<void>(resolve => {
                timer = setTimeout(resolve, budget);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        server.closeAllConnections();
      })();
      return closePromise;
    },
  };
}
