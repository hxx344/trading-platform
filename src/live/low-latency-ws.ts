// 零依赖低延迟 WebSocket 客户端（RFC 6455，基于 Node 内置 net/tls/crypto/dns）：
// - 握手不协商 Sec-WebSocket-Extensions（彻底禁用 permessage-deflate 解压抖动）并拒绝服务端返回压缩扩展；
// - 强制开启 TCP_NODELAY 与 TCP Keep-Alive，支持绑定预解析 IP 直连（保留原域名 SNI 与证书校验）；
// - 检测到 NODE_USE_ENV_PROXY=1 且命中代理配置时自动回退原生 WebSocket。
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

export interface SocketLike {
  readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface LowLatencySocket extends SocketLike {
  readonly lowLatency?: boolean;
}

export interface LowLatencyWsOptions {
  ip?: string;
  noDelay?: boolean;
  keepAliveMs?: number;
  connectTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fallback?: (url: string) => SocketLike;
  /** 仅用于测试自定义 CA 信任根（始终保持 rejectUnauthorized: true）。 */
  ca?: string | Buffer | readonly (string | Buffer)[];
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_HANDSHAKE_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const CLOSE_DRAIN_MS = 300;

const nonEmptyEnv = (env: NodeJS.ProcessEnv, keys: readonly string[]): boolean =>
  keys.some(k => typeof env[k] === 'string' && env[k]!.trim() !== '');

const stripHostBrackets = (host: string): string => host.replace(/^\[|\]$/g, '');

function stripPortFromNoProxyToken(token: string): string {
  const trimmed = token.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end > 0) return trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(':');
  // 只有单冒号（host:port）才去端口；裸 IPv6 不拆
  if (colon > 0 && trimmed.indexOf(':') === colon) return trimmed.slice(0, colon);
  return trimmed;
}

function matchesNoProxy(hostname: string, noProxyRaw: string): boolean {
  const host = stripHostBrackets(hostname).toLowerCase();
  if (!host) return false;
  for (const part of noProxyRaw.split(',')) {
    let pattern = stripPortFromNoProxyToken(part);
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) pattern = pattern.slice(2);
    else if (pattern.startsWith('.')) pattern = pattern.slice(1);
    if (!pattern) continue;
    if (host === pattern || host.endsWith(`.${pattern}`)) return true;
  }
  return false;
}

/** 仅在 NODE_USE_ENV_PROXY=1 且对应协议存在有效代理且未被 NO_PROXY 排除时返回 true。 */
export function envHasProxyFor(url: URL, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_USE_ENV_PROXY !== '1') return false;
  const proto = url.protocol.toLowerCase();
  const hasProxy = proto === 'wss:'
    ? nonEmptyEnv(env, ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'])
    : proto === 'ws:'
      ? nonEmptyEnv(env, ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'])
      : false;
  if (!hasProxy) return false;
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? '';
  if (noProxy && matchesNoProxy(url.hostname, noProxy)) return false;
  return true;
}

/** 异步解析主机名全部 IPv4 地址并去重；失败或无结果返回空数组。 */
export async function resolveHostIps(host: string): Promise<string[]> {
  const clean = stripHostBrackets(host.trim());
  if (!clean) return [];
  if (net.isIPv4(clean)) return [clean];
  try {
    const records = await lookup(clean, { family: 4, all: true });
    return [...new Set(records.map(r => r.address).filter(ip => net.isIPv4(ip)))];
  } catch {
    return [];
  }
}

function parseHeaderLines(rawHeaderBlock: string): { statusCode: number; headers: Map<string, string> } | null {
  const lines = rawHeaderBlock.split('\r\n');
  const statusLine = lines[0] ?? '';
  const match = /^HTTP\/1\.1\s+(\d{3})(?:\s|$)/i.exec(statusLine);
  if (!match) return null;
  const statusCode = Number(match[1]);
  const headers = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    const prev = headers.get(name);
    headers.set(name, prev !== undefined ? `${prev}, ${val}` : val);
  }
  return { statusCode, headers };
}

function buildClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    const hi = Math.floor(len / 0x1_0000_0000);
    const lo = len >>> 0;
    frame.writeUInt32BE(hi, 2);
    frame.writeUInt32BE(lo, 6);
    offset = 10;
  }
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

export function createLowLatencyWs(url: string, options?: LowLatencyWsOptions): LowLatencySocket {
  const fallbackConnect = (targetUrl: string): LowLatencySocket => {
    const fb = options?.fallback ?? (u => new WebSocket(u) as unknown as SocketLike);
    return fb(targetUrl);
  };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fallbackConnect(url);
  }

  const proto = parsed.protocol.toLowerCase();
  if ((proto !== 'wss:' && proto !== 'ws:') || envHasProxyFor(parsed, options?.env)) {
    return fallbackConnect(url);
  }

  const isTls = proto === 'wss:';
  const port = parsed.port ? Number(parsed.port) : (isTls ? 443 : 80);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return fallbackConnect(url);
  }

  const noDelay = options?.noDelay ?? true;
  const keepAliveMs = options?.keepAliveMs ?? 15_000;
  const cleanHostname = stripHostBrackets(parsed.hostname);
  const targetHost = options?.ip && options.ip.trim() !== '' ? stripHostBrackets(options.ip.trim()) : cleanHostname;

  let state = 0; // 0 CONNECTING, 1 OPEN, 2 CLOSING, 3 CLOSED
  let closedByCaller = false;
  let errorEmitted = false;
  let closeEmitted = false;
  let handshakeDone = false;
  let handshakeSent = false;
  let handshakeBuf: Buffer = Buffer.alloc(0);
  let rxBuf: Buffer = Buffer.alloc(0);
  let fragOpcode: number | null = null;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let closeDrainTimer: ReturnType<typeof setTimeout> | null = null;

  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

  const clearTimers = () => {
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    if (closeDrainTimer) { clearTimeout(closeDrainTimer); closeDrainTimer = null; }
  };

  const wrapper: LowLatencySocket = {
    lowLatency: true,
    get readyState() { return state; },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      if (state !== 1 || closedByCaller || stream.destroyed || !stream.writable) {
        throw new Error('WebSocket 未处于已连接状态');
      }
      const payload = Buffer.from(String(data), 'utf8');
      stream.write(buildClientFrame(0x1, payload));
    },
    close() {
      if (state === 3 || closedByCaller) return;
      closedByCaller = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (state === 0) {
        state = 2;
        destroyAll();
        return;
      }
      if (state === 1) {
        state = 2;
        try {
          if (!stream.destroyed && stream.writable) {
            stream.write(buildClientFrame(0x8, Buffer.alloc(0)));
          }
          stream.end();
        } catch {
          destroyAll();
          return;
        }
        if (!closeDrainTimer) {
          closeDrainTimer = setTimeout(() => { destroyAll(); }, CLOSE_DRAIN_MS);
          closeDrainTimer.unref?.();
        }
      }
    },
  };

  const stream: net.Socket | tls.TLSSocket = isTls
    ? tls.connect({
        host: targetHost,
        port,
        ...(net.isIP(cleanHostname) ? {} : { servername: cleanHostname }),
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(cleanHostname, cert),
        ...(options?.ca !== undefined ? { ca: options.ca as string | Buffer | Array<string | Buffer> } : {}),
        ALPNProtocols: ['http/1.1'],
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
      })
    : net.connect({
        host: targetHost,
        port,
        autoSelectFamily: false,
      });
  stream.setNoDelay(noDelay);
  if (keepAliveMs > 0) stream.setKeepAlive(true, keepAliveMs);

  function destroyAll(): void {
    clearTimers();
    if (!stream.destroyed) stream.destroy();
  }

  function emitErrorOnce(err: unknown): void {
    if (closedByCaller || errorEmitted || state >= 2) return;
    errorEmitted = true;
    const message = err instanceof Error ? err.message : String(err);
    try { wrapper.onerror?.({ message }); } catch { /* 隔离回调异常 */ }
  }

  function failAndClose(err: unknown): void {
    emitErrorOnce(err);
    if (state < 2) state = 2;
    destroyAll();
  }

  function emitCloseOnce(): void {
    if (closeEmitted) return;
    closeEmitted = true;
    clearTimers();
    handshakeBuf = Buffer.alloc(0);
    rxBuf = Buffer.alloc(0);
    fragOpcode = null;
    fragChunks = [];
    fragBytes = 0;
    state = 3;
    try { wrapper.onclose?.({}); } catch { /* 隔离回调异常 */ }
  }

  function sendUpgradeRequest(): void {
    if (handshakeSent || closedByCaller || state !== 0) return;
    handshakeSent = true;
    const reqPath = `${parsed.pathname || '/'}${parsed.search}`;
    const req = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${parsed.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n');
    try {
      stream.write(req);
    } catch (err) {
      failAndClose(err);
    }
  }

  function writeControlFrame(opcode: number, payload: Buffer): void {
    if (stream.destroyed || !stream.writable) return;
    try {
      stream.write(buildClientFrame(opcode, payload));
    } catch {
      /* 底层关闭时忽略控制帧写出失败 */
    }
  }

  function processFrames(chunk: Buffer): void {
    if (!chunk.length || closedByCaller || state !== 1) return;
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
    let offset = 0;

    while (state === 1 && !closedByCaller && rxBuf.length - offset >= 2) {
      const b0 = rxBuf[offset]!;
      const b1 = rxBuf[offset + 1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      if (rsv !== 0) {
        failAndClose(new Error('收到非零 RSV 位（不允许压缩或未协商扩展）'));
        return;
      }
      if ((b1 & 0x80) !== 0) {
        failAndClose(new Error('服务端发送了掩码帧'));
        return;
      }

      const len7 = b1 & 0x7f;
      let headerSize = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (rxBuf.length - offset < 4) break;
        payloadLen = rxBuf.readUInt16BE(offset + 2);
        headerSize = 4;
      } else if (len7 === 127) {
        if (rxBuf.length - offset < 10) break;
        const hi = rxBuf.readUInt32BE(offset + 2);
        const lo = rxBuf.readUInt32BE(offset + 6);
        payloadLen = hi * 0x1_0000_0000 + lo;
        headerSize = 10;
      }

      if (!Number.isSafeInteger(payloadLen) || payloadLen > MAX_FRAME_BYTES) {
        failAndClose(new Error('WebSocket 帧体积超限'));
        return;
      }

      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLen > 125)) {
        failAndClose(new Error('WebSocket 控制帧格式非法'));
        return;
      }

      if (rxBuf.length - offset < headerSize + payloadLen) break;
      const payload = rxBuf.subarray(offset + headerSize, offset + headerSize + payloadLen);
      offset += headerSize + payloadLen;

      if (opcode === 0x9) {
        writeControlFrame(0xA, Buffer.from(payload));
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }
      if (opcode === 0x8) {
        state = 2;
        const closePayload = payload.length >= 2 ? Buffer.from(payload.subarray(0, 2)) : Buffer.alloc(0);
        writeControlFrame(0x8, closePayload);
        try { stream.end(); } catch { /* ignore */ }
        if (!closeDrainTimer) {
          closeDrainTimer = setTimeout(() => { destroyAll(); }, CLOSE_DRAIN_MS);
          closeDrainTimer.unref?.();
        }
        break;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode !== null) {
          failAndClose(new Error('分片未结束前收到新的数据帧'));
          return;
        }
        if (fin) {
          if (opcode === 0x1 && !closedByCaller && state === 1) {
            try { wrapper.onmessage?.({ data: payload.toString('utf8') }); } catch { /* 隔离回调异常 */ }
          }
        } else {
          fragOpcode = opcode;
          fragChunks = [Buffer.from(payload)];
          fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (fragOpcode === null) {
          failAndClose(new Error('收到未启动分片的续传帧'));
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_FRAME_BYTES) {
          failAndClose(new Error('WebSocket 分片消息体积超限'));
          return;
        }
        fragChunks.push(Buffer.from(payload));
        if (fin) {
          const full = Buffer.concat(fragChunks, fragBytes);
          const kind = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          if (kind === 0x1 && !closedByCaller && state === 1) {
            try { wrapper.onmessage?.({ data: full.toString('utf8') }); } catch { /* 隔离回调异常 */ }
          }
        }
        continue;
      }

      failAndClose(new Error(`未知 WebSocket opcode: ${opcode}`));
      return;
    }

    rxBuf = offset >= rxBuf.length ? Buffer.alloc(0) : Buffer.from(rxBuf.subarray(offset));
  }

  function handleData(chunk: Buffer): void {
    if (closedByCaller || state >= 2) return;
    if (!handshakeDone) {
      handshakeBuf = handshakeBuf.length > 0 ? Buffer.concat([handshakeBuf, chunk]) : chunk;
      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (handshakeBuf.length > MAX_HANDSHAKE_BYTES) {
          failAndClose(new Error('WebSocket 握手响应头超限'));
        }
        return;
      }
      if (headerEnd > MAX_HANDSHAKE_BYTES) {
        failAndClose(new Error('WebSocket 握手响应头超限'));
        return;
      }

      const rawHeaders = handshakeBuf.subarray(0, headerEnd).toString('latin1');
      const parsedResp = parseHeaderLines(rawHeaders);
      if (!parsedResp || parsedResp.statusCode !== 101) {
        failAndClose(new Error(`WebSocket 握手失败：HTTP ${parsedResp?.statusCode ?? '未知'}`));
        return;
      }

      const upgradeVal = parsedResp.headers.get('upgrade')?.toLowerCase() ?? '';
      const connTokens = (parsedResp.headers.get('connection') ?? '').toLowerCase().split(',').map(s => s.trim());
      const acceptVal = parsedResp.headers.get('sec-websocket-accept') ?? '';
      const extVal = parsedResp.headers.get('sec-websocket-extensions')?.toLowerCase() ?? '';

      if (!upgradeVal.split(',').map(s => s.trim()).includes('websocket') || !connTokens.includes('upgrade')) {
        failAndClose(new Error('WebSocket 握手响应缺少 Upgrade 头'));
        return;
      }
      if (acceptVal !== expectedAccept) {
        failAndClose(new Error('WebSocket Sec-WebSocket-Accept 校验不通过'));
        return;
      }
      if (extVal.includes('permessage-deflate') || extVal.trim() !== '') {
        failAndClose(new Error('WebSocket 服务端意外协商了扩展'));
        return;
      }

      const trailing = handshakeBuf.subarray(headerEnd + 4);
      handshakeBuf = Buffer.alloc(0);
      handshakeDone = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      state = 1;
      try {
        wrapper.onopen?.({});
      } catch (err) {
        failAndClose(err);
        return;
      }
      if (state === 1 && !closedByCaller && trailing.length > 0) {
        processFrames(Buffer.from(trailing));
      }
      return;
    }

    processFrames(chunk);
  }

  if (options?.connectTimeoutMs !== undefined && options.connectTimeoutMs > 0) {
    connectTimer = setTimeout(() => {
      if (!handshakeDone && state === 0) {
        failAndClose(new Error('WebSocket 建连超时'));
      }
    }, options.connectTimeoutMs);
    connectTimer.unref?.();
  }

  if (isTls) {
    const tlsStream = stream as tls.TLSSocket;
    tlsStream.on('secureConnect', () => {
      if (!tlsStream.authorized) {
        failAndClose(tlsStream.authorizationError ?? new Error('TLS 证书校验失败'));
        return;
      }
      tlsStream.setNoDelay(noDelay);
      if (keepAliveMs > 0) tlsStream.setKeepAlive(true, keepAliveMs);
      sendUpgradeRequest();
    });
  } else {
    stream.on('connect', () => {
      stream.setNoDelay(noDelay);
      if (keepAliveMs > 0) stream.setKeepAlive(true, keepAliveMs);
      sendUpgradeRequest();
    });
  }

  stream.on('data', handleData);
  stream.on('error', err => failAndClose(err));
  stream.on('close', emitCloseOnce);

  return wrapper;
}
