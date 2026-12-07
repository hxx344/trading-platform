// 以太坊主网共享 60s HTTP Keep-Alive 连接池（零外部运行时依赖）。
// 基于 Node 24 内置 undici Agent 创建 60s keepAliveTimeout / keepAliveMaxTimeout 连接池，
// 跨越以太坊 12s 出块间隔避免每块冷建 TCP+TLS 握手；调用方注入自定义测试 fetchImpl 时原样透传不附加 dispatcher。

export const ETH_KEEP_ALIVE_TIMEOUT_MS = 60_000;
export const ETH_KEEP_ALIVE_MAX_TIMEOUT_MS = 60_000;
export const ETH_KEEP_ALIVE_CONNECTIONS = 32;
export const ETH_KEEP_ALIVE_CONNECT_TIMEOUT_MS = 10_000;

export type EthFetchImpl = (url: string, init: RequestInit) => Promise<Response>;

export interface KeepAlivePoolOptions {
  /** 空闲连接保活超时（毫秒，默认 60,000，跨越 12s 以太坊出块间隔）。 */
  keepAliveTimeoutMs?: number;
  /** 连接最大保活上限（毫秒，默认 60,000）。 */
  keepAliveMaxTimeoutMs?: number;
  /** 单源站最大并发连接数（默认 32）。 */
  connections?: number;
  /** 可选 HTTP/1.1 pipelining 深度（不传则沿用 undici 默认值 1）。 */
  pipelining?: number;
  /** TCP/TLS 建连超时（毫秒，默认 10,000）。 */
  connectTimeoutMs?: number;
}

export interface KeepAliveDispatcherLike {
  close?: () => Promise<void> | void;
  destroy?: () => Promise<void> | void;
}

export interface KeepAliveHttpPool {
  readonly dispatcher: KeepAliveDispatcherLike | null;
  readonly keepAliveTimeoutMs: number;
  readonly keepAliveMaxTimeoutMs: number;
  fetch: EthFetchImpl;
  close(): Promise<void>;
}

type UndiciAgentConstructor = new (options: {
  keepAliveTimeout: number;
  keepAliveMaxTimeout: number;
  connections: number;
  pipelining?: number;
  connect?: { timeout: number };
}) => KeepAliveDispatcherLike;

const UNDICI_GLOBAL_DISPATCHER_KEYS = [
  Symbol.for('undici.globalDispatcher.1'),
  Symbol.for('undici.globalDispatcher.2'),
] as const;

function readGlobalDispatcher(): { constructor?: unknown } | null {
  const g = globalThis as Record<symbol, unknown>;
  for (const sym of UNDICI_GLOBAL_DISPATCHER_KEYS) {
    const candidate = g[sym];
    if (candidate && typeof candidate === 'object') {
      return candidate as { constructor?: unknown };
    }
  }
  return null;
}

function resolveUndiciAgentConstructor(): UndiciAgentConstructor | null {
  let base = readGlobalDispatcher();
  if (!base && typeof Request === 'function') {
    try {
      void new Request('http://localhost');
      base = readGlobalDispatcher();
    } catch {
      return null;
    }
  }
  if (!base || typeof base.constructor !== 'function') return null;
  return base.constructor as UndiciAgentConstructor;
}

export function createKeepAlivePool(options: KeepAlivePoolOptions = {}): KeepAliveHttpPool {
  const keepAliveTimeoutMs = Math.max(1_000, Math.trunc(options.keepAliveTimeoutMs ?? ETH_KEEP_ALIVE_TIMEOUT_MS));
  const keepAliveMaxTimeoutMs = Math.max(
    keepAliveTimeoutMs,
    Math.trunc(options.keepAliveMaxTimeoutMs ?? ETH_KEEP_ALIVE_MAX_TIMEOUT_MS),
  );
  const connections = Math.max(1, Math.trunc(options.connections ?? ETH_KEEP_ALIVE_CONNECTIONS));
  const connectTimeoutMs = Math.max(500, Math.trunc(options.connectTimeoutMs ?? ETH_KEEP_ALIVE_CONNECT_TIMEOUT_MS));
  const pipelining = options.pipelining !== undefined ? Math.max(1, Math.trunc(options.pipelining)) : undefined;

  let activeDispatcher: KeepAliveDispatcherLike | null = null;
  let poolClosePromise: Promise<void> | null = null;
  const AgentCtor = resolveUndiciAgentConstructor();
  if (AgentCtor) {
    try {
      activeDispatcher = new AgentCtor({
        keepAliveTimeout: keepAliveTimeoutMs,
        keepAliveMaxTimeout: keepAliveMaxTimeoutMs,
        connections,
        ...(pipelining !== undefined ? { pipelining } : {}),
        connect: { timeout: connectTimeoutMs },
      });
    } catch {
      activeDispatcher = null;
    }
  }

  return {
    get dispatcher(): KeepAliveDispatcherLike | null {
      return activeDispatcher;
    },
    keepAliveTimeoutMs,
    keepAliveMaxTimeoutMs,
    fetch(url: string, init: RequestInit = {}): Promise<Response> {
      if (!activeDispatcher) return fetch(url, init);
      const reqInit = { ...init, dispatcher: activeDispatcher } as RequestInit;
      return fetch(url, reqInit);
    },
    close(): Promise<void> {
      if (poolClosePromise) return poolClosePromise;
      const target = activeDispatcher;
      activeDispatcher = null;
      if (!target) return Promise.resolve();
      poolClosePromise = (async () => {
        try {
          if (typeof target.destroy === 'function') {
            await target.destroy();
          } else if (typeof target.close === 'function') {
            await target.close();
          }
        } catch {
          try {
            await target.close?.();
          } catch { /* ignore */ }
        }
      })();
      return poolClosePromise;
    },
  };
}

let sharedPool: KeepAliveHttpPool | null = null;
let closingPromise: Promise<void> | null = null;

/** 获取共享的 60s Keep-Alive HTTP 连接池（懒初始化，零外部依赖）。 */
export function getSharedKeepAlivePool(): KeepAliveHttpPool {
  if (!sharedPool) {
    sharedPool = createKeepAlivePool();
  }
  return sharedPool;
}

/** 优雅停机或测试清理时关闭并释放共享 Keep-Alive 连接池；并发调用共用在途 closingPromise 确保 drain() 真正等待完成。 */
export async function closeSharedKeepAlivePool(): Promise<void> {
  const target = sharedPool;
  sharedPool = null;
  const prev = closingPromise;
  if (!target) {
    if (prev) await prev;
    return;
  }
  const next = (async () => {
    if (prev) await prev.catch(() => undefined);
    await target.close();
  })();
  closingPromise = next;
  try {
    await next;
  } finally {
    if (closingPromise === next) closingPromise = null;
  }
}

/** 带 60s Keep-Alive 复用连接的 fetch 封装；自定义测试 fetchImpl 原样透传。 */
export function fetchWithKeepAlive(
  url: string,
  init: RequestInit = {},
  fetchImpl?: EthFetchImpl,
  pool?: KeepAliveHttpPool,
): Promise<Response> {
  if (fetchImpl && fetchImpl !== fetch) {
    return fetchImpl(url, init);
  }
  return (pool ?? getSharedKeepAlivePool()).fetch(url, init);
}

/** 将可选自定义 fetchImpl 规范化为默认带 60s Keep-Alive 连接池的 EthFetchImpl。 */
export function createKeepAliveFetch(
  fetchImpl?: EthFetchImpl,
  pool?: KeepAliveHttpPool,
): EthFetchImpl {
  if (fetchImpl && fetchImpl !== fetch) return fetchImpl;
  return (url: string, init: RequestInit = {}) => (pool ?? getSharedKeepAlivePool()).fetch(url, init);
}
