// 零依赖低延迟 WebSocket 客户端（RFC 6455，基于 Node 内置 net/tls/crypto/dns）：
// - 握手不协商 Sec-WebSocket-Extensions（彻底禁用 permessage-deflate 解压抖动）并拒绝服务端返回压缩扩展；
// - 强制开启 TCP_NODELAY 与 TCP Keep-Alive，支持绑定预解析 IP 直连（保留原域名 SNI 与证书校验）；
// - 检测到 NODE_USE_ENV_PROXY=1 且命中代理配置时自动回退原生 WebSocket。
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

export type LowLatencyWsEventType = 'open' | 'message' | 'error' | 'close';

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

export interface LowLatencyWsCloseEvent {
  code?: number;
  reason?: string;
  wasClean?: boolean;
  message?: string;
}

export interface LowLatencyEventSocket extends LowLatencySocket {
  binaryType: string;
  addEventListener(
    type: 'open' | 'error',
    listener: (event: { message?: string }) => void,
    options?: boolean | { once?: boolean },
  ): void;
  addEventListener(
    type: 'close',
    listener: (event: LowLatencyWsCloseEvent) => void,
    options?: boolean | { once?: boolean },
  ): void;
  addEventListener(
    type: 'message',
    listener: (event: { data: unknown }) => void,
    options?: boolean | { once?: boolean },
  ): void;
  addEventListener(
    type: LowLatencyWsEventType,
    listener: (event: { data?: unknown; message?: string; code?: number; reason?: string; wasClean?: boolean }) => void,
    options?: boolean | { once?: boolean },
  ): void;
  removeEventListener(
    type: LowLatencyWsEventType,
    listener:
      | ((event: { data?: unknown; message?: string; code?: number; reason?: string; wasClean?: boolean }) => void)
      | ((event: LowLatencyWsCloseEvent) => void)
      | ((event: { data: unknown }) => void)
      | ((event: { message?: string }) => void)
      | (() => void),
  ): void;
}

export interface LowLatencyWsOptions {
  ip?: string;
  headers?: Readonly<Record<string, string>>;
  noDelay?: boolean;
  keepAliveMs?: number;
  connectTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fallback?: (url: string, headers?: Readonly<Record<string, string>>) => SocketLike;
  /** 仅用于测试自定义 CA 信任根（始终保持 rejectUnauthorized: true）。 */
  ca?: string | Buffer | readonly (string | Buffer)[];
}

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RESERVED_WS_HEADERS = new Set([
  'host',
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
]);

function buildExtraHeaderLines(headers?: Readonly<Record<string, string>>): string[] {
  if (!headers) return [];
  const lines: string[] = [];
  for (const [rawName, rawVal] of Object.entries(headers)) {
    const name = rawName.trim();
    if (!name || !HTTP_HEADER_NAME_RE.test(name)) {
      throw new Error(`非法 WebSocket 握手请求头名称: ${rawName.slice(0, 40)}`);
    }
    if (RESERVED_WS_HEADERS.has(name.toLowerCase())) {
      throw new Error(`禁止覆盖 WebSocket 保留握手头: ${name}`);
    }
    if (typeof rawVal !== 'string' || /[\r\n\0]/.test(rawVal)) {
      throw new Error(`非法 WebSocket 握手请求头值: ${name}`);
    }
    lines.push(`${name}: ${rawVal}`);
  }
  return lines;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_HANDSHAKE_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_FRAG_FRAMES = 4096;
const MAX_EMPTY_CONTINUATIONS = 32;
const CLOSE_DRAIN_MS = 300;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

function isValidWireCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
    || (code >= 3000 && code <= 4999);
}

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

const MASK_POOL_BYTES = 1024;
let maskPool = Buffer.alloc(0);
let maskPoolOffset = MASK_POOL_BYTES;

function nextMaskOffset(): number {
  if (maskPoolOffset + 4 > maskPool.length) {
    maskPool = randomBytes(MASK_POOL_BYTES);
    maskPoolOffset = 0;
  }
  const off = maskPoolOffset;
  maskPoolOffset += 4;
  return off;
}

function buildClientFrame(opcode: number, payload: Buffer): Buffer {
  const mOff = nextMaskOffset();
  const m0 = maskPool[mOff]!;
  const m1 = maskPool[mOff + 1]!;
  const m2 = maskPool[mOff + 2]!;
  const m3 = maskPool[mOff + 3]!;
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
  frame[offset] = m0;
  frame[offset + 1] = m1;
  frame[offset + 2] = m2;
  frame[offset + 3] = m3;
  const maskBase = offset;
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payload[i]! ^ frame[maskBase + (i & 3)]!;
  }
  return frame;
}

function isCustomGlobalWebSocket(): boolean {
  const ws = globalThis.WebSocket;
  return typeof ws === 'function' && (ws.name !== 'WebSocket' || Object.getPrototypeOf(ws) !== EventTarget);
}

type LowLatencyListenerFn = (event: { data?: unknown; message?: string }) => void;

/** 将 Node 原生 WebSocket 包装为 LowLatencyEventSocket，消除调用方跨事件类型强转。 */
export function adaptNativeWebSocket(ws: WebSocket): LowLatencyEventSocket {
  let onopenHandler: ((event: unknown) => void) | null = null;
  let onmessageHandler: ((event: { data: unknown }) => void) | null = null;
  let oncloseHandler: ((event: unknown) => void) | null = null;
  let onerrorHandler: ((event: unknown) => void) | null = null;
  const wrappedByType: Record<LowLatencyWsEventType, WeakMap<object, (event: Event) => void>> = {
    open: new WeakMap(),
    message: new WeakMap(),
    error: new WeakMap(),
    close: new WeakMap(),
  };

  const getWrapped = (type: LowLatencyWsEventType, fn: LowLatencyListenerFn): ((event: Event) => void) => {
    const map = wrappedByType[type];
    let wrapped = map.get(fn);
    if (!wrapped) {
      wrapped = (ev: Event) => {
        if (type === 'message') {
          fn('data' in ev ? { data: ev.data } : {});
        } else if (type === 'error') {
          fn('message' in ev && typeof ev.message === 'string' ? { message: ev.message } : {});
        } else if (type === 'close') {
          const payload: { data?: unknown; message?: string; code?: number; reason?: string } = {};
          if ('code' in ev && typeof ev.code === 'number') payload.code = ev.code;
          if ('reason' in ev && typeof ev.reason === 'string') payload.reason = ev.reason;
          fn(payload);
        } else {
          fn({});
        }
      };
      map.set(fn, wrapped);
    }
    return wrapped;
  };

  return {
    get readyState() { return ws.readyState; },
    get binaryType() { return ws.binaryType; },
    set binaryType(val: string) {
      if (val === 'blob' || val === 'arraybuffer') ws.binaryType = val;
    },
    get onopen() { return onopenHandler; },
    set onopen(fn) {
      onopenHandler = fn;
      ws.onopen = fn ? ev => { fn(ev); } : null;
    },
    get onmessage() { return onmessageHandler; },
    set onmessage(fn) {
      onmessageHandler = fn;
      ws.onmessage = fn ? ev => { fn(ev); } : null;
    },
    get onclose() { return oncloseHandler; },
    set onclose(fn) {
      oncloseHandler = fn;
      ws.onclose = fn ? ev => { fn(ev); } : null;
    },
    get onerror() { return onerrorHandler; },
    set onerror(fn) {
      onerrorHandler = fn;
      ws.onerror = fn ? ev => { fn(ev); } : null;
    },
    addEventListener(
      type: LowLatencyWsEventType,
      listener:
        | ((event: { data?: unknown; message?: string }) => void)
        | ((event: { data: unknown }) => void)
        | ((event: { message?: string }) => void),
      listenerOptions?: boolean | { once?: boolean },
    ) {
      ws.addEventListener(type, getWrapped(type, listener as LowLatencyListenerFn), listenerOptions);
    },
    removeEventListener(
      type: LowLatencyWsEventType,
      listener:
        | ((event: { data?: unknown; message?: string }) => void)
        | ((event: { data: unknown }) => void)
        | ((event: { message?: string }) => void)
        | (() => void),
    ) {
      const wrapped = wrappedByType[type].get(listener);
      if (wrapped) ws.removeEventListener(type, wrapped);
    },
    send(data: string) { ws.send(data); },
    close() { ws.close(); },
  };
}

function createNativeWebSocket(url: string, headers?: Readonly<Record<string, string>>): WebSocket {
  if (!headers || Object.keys(headers).length === 0) return new WebSocket(url);
  // Node.js Undici WebSocket supports `{ headers }` as second arg, while DOM lib types do not declare it.
  const raw: unknown = Reflect.construct(WebSocket, [url, { headers: { ...headers } }]);
  if (!(raw instanceof WebSocket)) throw new Error('WebSocket 构造返回非实例');
  return raw;
}

export function createLowLatencyWs(
  url: string,
  options: LowLatencyWsOptions & { fallback: NonNullable<LowLatencyWsOptions['fallback']> },
): LowLatencySocket;
export function createLowLatencyWs(url: string, options?: Omit<LowLatencyWsOptions, 'fallback'>): LowLatencyEventSocket;
export function createLowLatencyWs(url: string, options?: LowLatencyWsOptions): LowLatencySocket;
export function createLowLatencyWs(url: string, options?: LowLatencyWsOptions): LowLatencySocket {
  const fallbackConnect = (targetUrl: string): LowLatencySocket => {
    if (options?.fallback) return options.fallback(targetUrl, options.headers);
    return adaptNativeWebSocket(createNativeWebSocket(targetUrl, options?.headers));
  };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return fallbackConnect(url);
  }

  const proto = parsed.protocol.toLowerCase();
  if ((proto !== 'wss:' && proto !== 'ws:') || envHasProxyFor(parsed, options?.env) || (!options?.fallback && isCustomGlobalWebSocket())) {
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
  let closeCode = 1006;
  let closeReason = '';
  let closeWasClean = false;
  let handshakeDone = false;
  let handshakeSent = false;
  let handshakeBuf: Buffer = Buffer.alloc(0);
  let rxBuf: Buffer = Buffer.alloc(0);
  let rxStart = 0;
  let rxEnd = 0;
  let fragOpcode: number | null = null;
  let fragChunks: Buffer[] = [];
  let fragBytes = 0;
  let fragCount = 0;
  let emptyContinuations = 0;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let closeDrainTimer: ReturnType<typeof setTimeout> | null = null;

  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

  const clearTimers = () => {
    if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    if (closeDrainTimer) { clearTimeout(closeDrainTimer); closeDrainTimer = null; }
  };

  type ListenerEntry = {
    fn: (event: { data?: unknown; message?: string }) => void;
    once: boolean;
  };
  const listeners: Record<LowLatencyWsEventType, ListenerEntry[]> = {
    open: [],
    message: [],
    error: [],
    close: [],
  };

  const dispatchListeners = (
    type: LowLatencyWsEventType,
    event: { data?: unknown; message?: string },
    rethrowFirst = false,
  ): void => {
    const list = listeners[type];
    if (list.length === 0) return;
    const snapshot = list.slice();
    for (const entry of snapshot) {
      if (entry.once) {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
      }
      if (rethrowFirst) {
        entry.fn(event);
      } else {
        try { entry.fn(event); } catch { /* 隔离回调异常 */ }
      }
    }
  };

  let extraHeaderLines: string[] = [];
  let headerValidationError: Error | null = null;
  try {
    extraHeaderLines = buildExtraHeaderLines(options?.headers);
  } catch (err) {
    headerValidationError = err instanceof Error ? err : new Error(String(err));
  }

  let binaryType = 'arraybuffer';
  let stream: net.Socket | tls.TLSSocket | null = null;

  const wrapper: LowLatencyEventSocket = {
    lowLatency: true,
    get readyState() { return state; },
    get binaryType() { return binaryType; },
    set binaryType(val: string) { binaryType = String(val); },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    addEventListener(
      type: LowLatencyWsEventType,
      listener:
        | ((event: { data?: unknown; message?: string }) => void)
        | ((event: { data: unknown }) => void)
        | ((event: { message?: string }) => void),
      listenerOptions?: boolean | { once?: boolean },
    ) {
      if (typeof listener !== 'function' || !(type in listeners)) return;
      const once = typeof listenerOptions === 'object' && listenerOptions !== null ? Boolean(listenerOptions.once) : false;
      const list = listeners[type];
      const fn = listener as (event: { data?: unknown; message?: string }) => void;
      if (!list.some(item => item.fn === fn)) list.push({ fn, once });
    },
    removeEventListener(
      type: LowLatencyWsEventType,
      listener:
        | ((event: { data?: unknown; message?: string }) => void)
        | ((event: { data: unknown }) => void)
        | ((event: { message?: string }) => void)
        | (() => void),
    ) {
      if (!(type in listeners)) return;
      const list = listeners[type];
      const fn = listener as (event: { data?: unknown; message?: string }) => void;
      const idx = list.findIndex(item => item.fn === fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    send(data: string) {
      // 标准 WebSocket 语义：仅 CONNECTING (0) 态同步抛错；CLOSING/CLOSED (2/3) 静默丢弃；
      // OPEN (1) 态若底层 TCP 已进入半关闭/不可写窗口，则安全触发异步关闭并静默丢弃，避免击溃心跳定时器（P1-10）。
      if (state === 0) {
        throw new Error('WebSocket 尚未处于已连接状态');
      }
      if (state >= 2 || closedByCaller) {
        return;
      }
      if (!stream || stream.destroyed || !stream.writable) {
        failAndClose(new Error('WebSocket 底层写入流已关闭'));
        return;
      }
      const payload = Buffer.from(String(data), 'utf8');
      try {
        stream.write(buildClientFrame(0x1, payload));
      } catch (err) {
        failAndClose(err);
      }
    },
    close() {
      if (state === 3 || closedByCaller) return;
      closedByCaller = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (state === 0) {
        state = 2;
        destroyAll();
        if (!stream) emitCloseOnce();
        return;
      }
      if (state === 1) {
        state = 2;
        closeCode = 1000;
        closeReason = '';
        closeWasClean = true;
        try {
          if (stream && !stream.destroyed && stream.writable) {
            stream.write(buildClientFrame(0x8, Buffer.alloc(0)));
            stream.end();
          }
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

  function destroyAll(): void {
    clearTimers();
    if (stream && !stream.destroyed) stream.destroy();
  }

  function emitErrorOnce(err: unknown): void {
    if (closedByCaller || errorEmitted || state >= 2) return;
    errorEmitted = true;
    const message = err instanceof Error ? err.message : String(err);
    const ev = { message };
    try { wrapper.onerror?.(ev); } catch { /* 隔离回调异常 */ }
    dispatchListeners('error', ev);
  }

  function failAndClose(err: unknown): void {
    emitErrorOnce(err);
    if (state < 2) state = 2;
    destroyAll();
    if (!stream) emitCloseOnce();
  }

  function emitCloseOnce(): void {
    if (closeEmitted) return;
    closeEmitted = true;
    clearTimers();
    handshakeBuf = Buffer.alloc(0);
    rxBuf = Buffer.alloc(0);
    rxStart = 0;
    rxEnd = 0;
    fragOpcode = null;
    fragChunks = [];
    fragBytes = 0;
    fragCount = 0;
    emptyContinuations = 0;
    state = 3;
    const ev: LowLatencyWsCloseEvent = { code: closeCode, reason: closeReason, wasClean: closeWasClean };
    try { wrapper.onclose?.(ev); } catch { /* 隔离回调异常 */ }
    dispatchListeners('close', ev);
    listeners.open.length = 0;
    listeners.message.length = 0;
    listeners.error.length = 0;
    listeners.close.length = 0;
  }

  if (headerValidationError) {
    queueMicrotask(() => {
      if (!closedByCaller && state === 0) failAndClose(headerValidationError);
    });
    return wrapper;
  }

  stream = isTls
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
        ...(net.isIP(targetHost) ? { autoSelectFamily: false } : {}),
      });
  stream.setNoDelay(noDelay);
  if (keepAliveMs > 0) stream.setKeepAlive(true, keepAliveMs);

  function sendUpgradeRequest(): void {
    if (handshakeSent || closedByCaller || state !== 0 || !stream) return;
    handshakeSent = true;
    const reqPath = `${parsed.pathname || '/'}${parsed.search}`;
    const req = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${parsed.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`,
      'Sec-WebSocket-Version: 13',
      ...extraHeaderLines,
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
    if (!stream || stream.destroyed || !stream.writable) return;
    try {
      stream.write(buildClientFrame(opcode, payload));
    } catch {
      /* 底层关闭时忽略控制帧写出失败 */
    }
  }

  const RX_STEADY_CAP = 65_536;

  function appendRx(chunk: Buffer): void {
    const unread = rxEnd - rxStart;
    if (unread === 0) {
      rxStart = 0;
      if (rxBuf.length < chunk.length) {
        let cap = Math.max(4096, rxBuf.length * 2);
        while (cap < chunk.length) cap *= 2;
        rxBuf = Buffer.allocUnsafe(cap);
      }
      chunk.copy(rxBuf, 0);
      rxEnd = chunk.length;
      return;
    }
    if (rxEnd + chunk.length <= rxBuf.length) {
      chunk.copy(rxBuf, rxEnd);
      rxEnd += chunk.length;
      return;
    }
    const needed = unread + chunk.length;
    if (needed <= rxBuf.length) {
      rxBuf.copy(rxBuf, 0, rxStart, rxEnd);
      rxStart = 0;
      rxEnd = unread;
      chunk.copy(rxBuf, rxEnd);
      rxEnd += chunk.length;
      return;
    }
    let nextCap = Math.max(4096, rxBuf.length * 2);
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = Buffer.allocUnsafe(nextCap);
    rxBuf.copy(nextBuf, 0, rxStart, rxEnd);
    chunk.copy(nextBuf, unread);
    rxBuf = nextBuf;
    rxStart = 0;
    rxEnd = needed;
  }

  function processFrames(chunk: Buffer): void {
    if (!chunk.length || closedByCaller || state !== 1) return;
    appendRx(chunk);
    let offset = rxStart;

    while (state === 1 && !closedByCaller && rxEnd - offset >= 2) {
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
        if (rxEnd - offset < 4) break;
        payloadLen = rxBuf.readUInt16BE(offset + 2);
        headerSize = 4;
      } else if (len7 === 127) {
        if (rxEnd - offset < 10) break;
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

      if (rxEnd - offset < headerSize + payloadLen) break;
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
        if (payload.length === 1) {
          failAndClose(new Error('WebSocket Close 控制帧负载长度非法'));
          return;
        }
        let closePayload: Buffer = Buffer.alloc(0);
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          if (!isValidWireCloseCode(code)) {
            failAndClose(new Error(`WebSocket Close 状态码非法: ${code}`));
            return;
          }
          const reasonBuf = payload.subarray(2);
          const decodedReason = reasonBuf.toString('utf8');
          if (Buffer.byteLength(decodedReason, 'utf8') !== reasonBuf.length) {
            failAndClose(new Error('WebSocket Close 原因不是有效 UTF-8'));
            return;
          }
          closeCode = code;
          closeReason = decodedReason;
          closeWasClean = true;
          closePayload = Buffer.from(payload.subarray(0, 2));
        } else {
          closeCode = 1005;
          closeReason = '';
          closeWasClean = true;
        }
        state = 2;
        writeControlFrame(0x8, closePayload);
        try { stream?.end(); } catch { /* ignore */ }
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
          if (!closedByCaller && state === 1) {
            const data: unknown = opcode === 0x1 ? payload.toString('utf8') : Buffer.from(payload);
            const ev = { data };
            try { wrapper.onmessage?.(ev); } catch { /* 隔离回调异常 */ }
            dispatchListeners('message', ev);
          }
        } else {
          fragOpcode = opcode;
          fragChunks = payload.length > 0 ? [Buffer.from(payload)] : [];
          fragBytes = payload.length;
          fragCount = 1;
          emptyContinuations = 0;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (fragOpcode === null) {
          failAndClose(new Error('收到未启动分片的续传帧'));
          return;
        }
        fragCount++;
        if (payload.length === 0) {
          emptyContinuations++;
        } else {
          emptyContinuations = 0;
        }
        if (emptyContinuations > MAX_EMPTY_CONTINUATIONS) {
          failAndClose(new Error('WebSocket 连续空续传帧数超限'));
          return;
        }
        if (fragCount > MAX_FRAG_FRAMES) {
          failAndClose(new Error('WebSocket 分片帧数超限'));
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_FRAME_BYTES) {
          failAndClose(new Error('WebSocket 分片消息体积超限'));
          return;
        }
        if (payload.length > 0) {
          fragChunks.push(Buffer.from(payload));
        }
        if (fin) {
          const full = Buffer.concat(fragChunks, fragBytes);
          const kind = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          fragBytes = 0;
          fragCount = 0;
          emptyContinuations = 0;
          if (!closedByCaller && state === 1) {
            const data: unknown = kind === 0x1 ? full.toString('utf8') : full;
            const ev = { data };
            try { wrapper.onmessage?.(ev); } catch { /* 隔离回调异常 */ }
            dispatchListeners('message', ev);
          }
        }
        continue;
      }

      failAndClose(new Error(`未知 WebSocket opcode: ${opcode}`));
      return;
    }

    if (offset >= rxEnd) {
      rxStart = 0;
      rxEnd = 0;
      if (rxBuf.length > RX_STEADY_CAP) rxBuf = Buffer.alloc(0);
    } else {
      rxStart = offset;
    }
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
        const ev = {};
        wrapper.onopen?.(ev);
        dispatchListeners('open', ev, true);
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

  const connectTimeoutMs = options?.connectTimeoutMs === undefined
    ? DEFAULT_CONNECT_TIMEOUT_MS
    : options.connectTimeoutMs;
  if (Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0) {
    connectTimer = setTimeout(() => {
      if (!handshakeDone && state === 0) {
        failAndClose(new Error('WebSocket 建连超时'));
      }
    }, connectTimeoutMs);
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
  stream.on('end', () => {
    if (state < 2) state = 2;
    destroyAll();
  });
  stream.on('error', err => failAndClose(err));
  stream.on('close', emitCloseOnce);

  return wrapper;
}

/** 兼容 `new WebSocket(url, { headers })` 构造签名的低延迟无压缩客户端适配器。 */
export class LowLatencyWebSocket implements LowLatencyEventSocket {
  private readonly inner: LowLatencyEventSocket;
  readonly lowLatency?: boolean;

  constructor(url: string, init?: { headers?: Readonly<Record<string, string>> }) {
    this.inner = createLowLatencyWs(url, init?.headers ? { headers: init.headers } : undefined);
    this.lowLatency = this.inner.lowLatency;
  }

  get readyState(): number { return this.inner.readyState; }
  get binaryType(): string { return this.inner.binaryType; }
  set binaryType(val: string) { this.inner.binaryType = val; }
  get onopen() { return this.inner.onopen; }
  set onopen(fn) { this.inner.onopen = fn; }
  get onmessage() { return this.inner.onmessage; }
  set onmessage(fn) { this.inner.onmessage = fn; }
  get onclose() { return this.inner.onclose; }
  set onclose(fn) { this.inner.onclose = fn; }
  get onerror() { return this.inner.onerror; }
  set onerror(fn) { this.inner.onerror = fn; }

  addEventListener(
    type: 'open' | 'error' | 'close',
    listener: (event: { message?: string }) => void,
    options?: boolean | { once?: boolean },
  ): void;
  addEventListener(
    type: 'message',
    listener: (event: { data: unknown }) => void,
    options?: boolean | { once?: boolean },
  ): void;
  addEventListener(
    type: LowLatencyWsEventType,
    listener: (event: { data?: unknown; message?: string }) => void,
    options?: boolean | { once?: boolean },
  ): void;
  addEventListener(
    type: LowLatencyWsEventType,
    listener:
      | ((event: { data?: unknown; message?: string }) => void)
      | ((event: { data: unknown }) => void)
      | ((event: { message?: string }) => void),
    options?: boolean | { once?: boolean },
  ): void {
    this.inner.addEventListener(type, listener as LowLatencyListenerFn, options);
  }

  removeEventListener(
    type: LowLatencyWsEventType,
    listener:
      | ((event: { data?: unknown; message?: string }) => void)
      | ((event: { data: unknown }) => void)
      | ((event: { message?: string }) => void)
      | (() => void),
  ): void {
    this.inner.removeEventListener(type, listener);
  }

  send(data: string): void { this.inner.send(data); }
  close(): void { this.inner.close(); }
}
