import { createRuntimeCounters } from '../core/runtime-metrics.ts';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { FRAME_LIMIT, HEARTBEAT_MS, INPUT_LIMIT, INSTANCE_HEADER, MARKET_PATH, MarketError, OPERATION_NAME, OUTPUT_LIMIT, RPC_TIMEOUT_MS, type MarketOperations } from './protocol.ts';
import { anySignal } from '../any-signal.mjs';
import type { ProcessLogEntry } from '../core/log-ring.ts';

async function readInput(req: IncomingMessage): Promise<unknown> {
  const pieces: Buffer[] = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > INPUT_LIMIT) throw new MarketError('行情请求过大', 413);
    pieces.push(chunk);
  }
  const raw = pieces.length === 1 ? pieces[0]!.toString('utf8') : Buffer.concat(pieces, bytes).toString('utf8');
  try { return JSON.parse(raw); } catch { throw new MarketError('行情请求格式无效', 400); }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return;
  const bytes = Buffer.from(JSON.stringify(value ?? null));
  if (bytes.length > OUTPUT_LIMIT) throw new MarketError('行情结果过大');
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length });
  res.end(bytes);
}

export interface MarketServerOptions {
  callTimeoutMs?: number;
  maxCalls?: number;
  logs?: (options: { since: number; limit: number }) => readonly ProcessLogEntry[];
}

export function createMarketServer(groups: Readonly<Record<string, MarketOperations>>, build: string, { callTimeoutMs = RPC_TIMEOUT_MS, maxCalls = 128, logs }: MarketServerOptions = {}) {
  const instance = randomUUID();
  const stopped = new AbortController();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const runtime = createRuntimeCounters();
  let loopReset = Date.now(), lastLoopMs: number | null = null;
  const processStatus = () => {
    if (Date.now() - loopReset >= 60_000) { lastLoopMs = loop.count ? loop.percentile(99) / 1e6 : null; loop.reset(); loopReset = Date.now(); }
    const memory = process.memoryUsage();
    return { rss: memory.rss, heapUsed: memory.heapUsed, loopDelayMs: lastLoopMs ?? (loop.count ? loop.percentile(99) / 1e6 : null) };
  };
  let calls = 0, streams = 0;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader(INSTANCE_HEADER, instance);
    if (req.method === 'GET' && req.url === MARKET_PATH + 'status') return json(res, 200, { build, instance, protocol: 1, process: processStatus(), runtime: runtime.read() });
    if (req.method === 'GET' && (req.url === MARKET_PATH + 'logs' || req.url?.startsWith(MARKET_PATH + 'logs?'))) {
      const parsed = URL.parse(req.url, 'http://market.local');
      const rawLimit = Number(parsed?.searchParams.get('limit') ?? 200);
      const rawSince = Number(parsed?.searchParams.get('since') ?? 0);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 200;
      const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.trunc(rawSince) : 0;
      return json(res, 200, { source: 'market', instance, items: logs ? logs({ since, limit }) : [] });
    }
    const match = /^\/market\/v1\/(call|stream)\/([^/?]+)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match || !OPERATION_NAME.test(match[2])) return json(res, 404, { message: '未知行情操作' });
    if (req.headers['content-type'] !== 'application/json') return json(res, 415, { message: '行情请求需要 JSON' });
    if (Number(req.headers['content-length']) > INPUT_LIMIT) return json(res, 413, { message: '行情请求过大' });
    const streaming = match[1] === 'stream', op = match[2];
    const prefix = op.split('.', 1)[0];
    const group = Object.hasOwn(groups, prefix) ? groups[prefix] : undefined;
    if (!group && !(streaming && op === 'system.epoch')) return json(res, 404, { message: '未知行情操作' });
    if (streaming ? streams >= 128 : calls >= maxCalls) return json(res, 429, { message: '行情任务已满，请稍后再试' });
    const lifetime = new AbortController();
    const signal = anySignal([stopped.signal, lifetime.signal], streaming ? undefined : callTimeoutMs);
    const finish = () => lifetime.abort();
    res.once('close', finish);
    if (streaming) streams++; else calls++;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      const input = await readInput(req);
      if (signal.aborted) return;
      if (!streaming) {
        // The socket lifetime is bounded even if an adapter is still unwinding an upstream request.
        let abort!: () => void;
        const disconnected = new Promise<never>((_, reject) => {
          abort = () => reject(new MarketError('行情读取已中止'));
          signal.addEventListener('abort', abort, { once: true });
        });
        try { json(res, 200, await Promise.race([group!.call(op, input, signal), disconnected])); }
        finally { signal.removeEventListener('abort', abort); }
        return;
      }
      if (group && !group.stream) throw new MarketError('未知公开行情订阅', 404);
      let sequence = 0, opened = false;
      const write = (bytes: string) => {
        if (signal.aborted) return;
        const buf = Buffer.from(bytes, 'utf8');
        if (buf.length > FRAME_LIMIT + 1 || res.writableLength + buf.length > OUTPUT_LIMIT) { res.destroy(); finish(); return; }
        res.write(buf);
      };
      const openStream = () => {
        if (opened || signal.aborted) return;
        opened = true;
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
        res.flushHeaders();
        heartbeat = setInterval(() => write('\n'), HEARTBEAT_MS);
        heartbeat.unref();
      };
      // The owner may subscribe synchronously and register its cleanup on signal, or run an asynchronous feed.
      if (group?.stream) {
        const pending = group.stream(op, input, value => {
          if (signal.aborted) return;
          let frame: string;
          try { frame = JSON.stringify([++sequence, value]) + '\n'; }
          catch { res.destroy(); finish(); return; }
          openStream();
          write(frame);
        }, signal);
        if (pending && typeof pending.then === 'function') {
          let settled = false;
          pending.then(() => { settled = true; }, () => { settled = true; });
          await Promise.resolve();
          if (!settled) openStream();
          await pending;
        }
      }
      openStream();
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    } finally {
      clearInterval(heartbeat); finish(); res.off('close', finish);
      if (streaming) streams--; else calls--;
    }
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      const status = error?.status;
      const known = Number.isInteger(status) && status >= 400 && status <= 599;
      json(res, known ? status : 503, { message: known ? String(error.message).slice(0, 240) : '公开行情暂不可用' });
    });
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  let closing: Promise<void> | null = null;
  return {
    server,
    close() {
      if (closing) return closing;
      runtime.close();
      loop.disable();
      const serverClosed = server.listening ? once(server, 'close').then(() => undefined) : Promise.resolve();
      stopped.abort(); server.close(); server.closeAllConnections();
      const pending: Promise<unknown>[] = [serverClosed];
      for (const group of new Set(Object.values(groups))) {
        try {
          const result = group.close?.();
          if (result && typeof (result as Promise<unknown>).then === 'function') pending.push(result);
        } catch { /* 单个模块同步清理出错不阻断其余模块关闭 */ }
      }
      closing = Promise.allSettled(pending).then(() => undefined);
      return closing;
    },
  };
}
