import { createServer, type Server, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream';
import { setImmediate as yieldToStream } from 'node:timers/promises';
import { SEGMENT, openSpool, segmentReader } from './reference-spool.ts';
import { startStream } from './reference-stream.ts';

export const PORT = 18743;
export const BATCH = { version: 1, maxFiles: 24, maxBytes: 8 * 1024 * 1024 } as const;
export const BATCH_PATH = '/v1/batch/';
const MAX_PATH = 3072;
export const tailAddress = (ip: string) => isIPv4(ip) && ip.startsWith('100.') && (Number(ip.split('.')[1]) & 192) === 64;
const localAddress = () => networkInterfaces().tailscale0?.find(n => n.family === 'IPv4' && tailAddress(n.address))?.address;

// 只允许有限层级的匿名数值统计，拒绝原始消息、字符串和地址。
export function validTelemetry(value: unknown): value is Record<string, unknown> {
  function numeric(v: unknown, depth: number): boolean {
    if (v === null || typeof v === 'number' && Number.isFinite(v)) return true;
    if (!depth || typeof v !== 'object') return false;
    return Object.entries(v).every(([key, entry]) =>
      /^[a-zA-Z0-9_:.|]{1,48}$/.test(key) && !key.includes('0x') && numeric(entry, depth - 1));
  }
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && numeric(value, 8) && Buffer.byteLength(JSON.stringify(value)) <= 32 * 1024;
}

type Reader = ReturnType<typeof segmentReader>;

function sendBatch(res: ServerResponse, path: string, reader: Reader) {
  const names = path.slice(BATCH_PATH.length).split(',');
  if (names.length > BATCH.maxFiles || names.some(name => !SEGMENT.test(name))) throw Error('批量请求无效');
  const index = reader.index();
  let cursor = 0, total = 0;
  const sizes = names.map(name => {
    const i = index.files.indexOf(name, cursor);
    if (i < 0) throw Error('分片缺失、重复或乱序');
    cursor = i + 1;
    total += 4 + name.length + index.sizes[i];
    if (total > BATCH.maxBytes) throw Error('批量请求超限');
    return index.sizes[i];
  });
  // v1 每帧依次为 4 字节大端压缩长度、固定长度 ASCII 文件名、原始 gzip。背压交给 pipeline。
  async function* frames() {
    for (const [i, name] of names.entries()) {
      if (res.destroyed) return;
      const data = reader.read(name);
      if (data.length !== sizes[i]) throw Error('分片已变更');
      const header = Buffer.alloc(4 + name.length);
      header.writeUInt32BE(data.length);
      header.write(name, 4, 'ascii');
      yield header;
      yield data;
      await yieldToStream();
    }
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', total);
  // 滚动清理、校验失败或取回端断开时中断响应，不能把半包写成成功。
  pipeline(frames(), res, () => {});
}

// 只接受指定设备直接发来的请求，不信任转发头。没有配置时不开端口。
export function exportServer(dir: string, version: number, host: string, peer: string,
  reader = segmentReader(dir), metrics?: () => Record<string, unknown> | undefined) {
  if (!tailAddress(host) || !tailAddress(peer) || host === peer) throw Error('专网地址无效');
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.socket.localAddress !== host || req.socket.remoteAddress !== peer || req.method !== 'GET'
      || req.headers.host !== host + ':' + PORT || req.headers.origin !== undefined || req.headers['x-xyz-lab'] !== '1') {
      res.writeHead(403).end(); return;
    }
    try {
      if (!req.url || req.url.length > MAX_PATH) { res.writeHead(404).end(); return; }
      if (req.url === '/v1/index') {
        const { spool, ...index } = reader.index();
        const telemetry = { spool, stream: metrics?.() ?? null };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version, at: Date.now(), ...index, batch: BATCH, telemetry: validTelemetry(telemetry) ? telemetry : { spool } }));
      } else if (req.url.startsWith(BATCH_PATH)) {
        sendBatch(res, req.url, reader);
      } else if (req.url.startsWith('/v1/segments/')) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(reader.read(req.url.slice('/v1/segments/'.length)));
      } else res.writeHead(404).end();
    } catch { res.writeHead(404).end(); }
  });
  server.maxConnections = 4;
  // 客户端每次取回独用一条连接，限制同一连接流水线堆积多个未发完的大包。
  server.maxRequestsPerSocket = 1;
  server.setTimeout(15_000);
  return server;
}

export function startCapture(dir: string, version: number, onSampleSealed?: () => void) {
  const reference = process.env.XYZ_REFERENCE;
  const peer = process.env.XYZ_PEER;
  if (!reference || !/^0x[a-fA-F0-9]{40}$/.test(reference) || (peer && !tailAddress(peer))) throw Error('采集参数错误');
  const spool = openSpool(dir, version, onSampleSealed);
  let server: Server | undefined;
  let latest: Record<string, unknown> | undefined;
  function shutdown() {
    const previous = server;
    server = undefined;
    previous?.closeAllConnections();
    previous?.close();
  }
  function refresh() {
    const host = localAddress();
    const bound = server?.address();
    if (server && (!host || (bound && typeof bound !== 'string' && bound.address !== host))) shutdown();
    if (!server && peer && host && host !== peer) {
      const next = exportServer(dir, version, host, peer, spool.reader, () => latest);
      server = next;
      next.on('error', () => {
        if (server === next) shutdown();
        console.error('研究分片暂不可取回，采集继续');
      });
      next.listen(PORT, host);
    }
  }
  function serve() {
    try { refresh(); } catch {
      shutdown();
      console.error('暂时无法读取专网接口，采集继续');
    }
  }
  let stop: () => void;
  try {
    stop = startStream(reference, row => spool.write(row), () => process.kill(process.pid, 'SIGTERM'),
      peer ? metrics => { latest = metrics; } : undefined);
  } catch (err) { spool.close(); throw err; }
  const timer = peer ? setInterval(serve, 30_000) : undefined;
  if (peer) serve();
  return () => {
    clearInterval(timer);
    shutdown();
    try { stop(); } finally { spool.close(); }
  };
}
