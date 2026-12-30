import type { ReadScope } from './read-token.ts';

/** Transport shared by the HTTP host and statically mounted modules. */
const methods = ['GET', 'POST', 'PUT'] as const;
export type ModuleMethod = typeof methods[number];

/** 仅由 HTTP 宿主为会话专属安全路由注入。浏览器证明不能由 JSON 参数提供。 */
export interface StepUpBrowser {
  readonly userAgent: string;
  readonly proof?: string;
  isCurrent(): boolean;
  setProof(value: string, maxAgeSeconds?: number): void;
  setUpdateProof?(value: string, maxAgeSeconds: number): void;
}

export type ModuleRequest = {
  readonly url: URL;
  readonly method: string;
  /** Set by the HTTP host after matching a registered v1 numbered POST alias. */
  readonly numberedTradeWrite?: true;
  /** Positional captures from the original URL pathname, without extra decoding. */
  readonly params: readonly (string | undefined)[];
  readonly signal: AbortSignal;
  readonly stepUpBrowser?: StepUpBrowser;
  readJson(options?: { maxBytes?: number; tooLarge?: string }): Promise<unknown>;
  /** Recheck live state before the host sends the response. Return a refusal if it changed. */
  guardReply(check: () => ModuleJsonReply | undefined): void;
} & (
  | { readonly access: 'session'; readonly sessionId: string; readonly scopes?: never }
  | { readonly access: 'read-token'; readonly sessionId?: never; readonly scopes?: readonly ReadScope[] }
);

export interface ModuleJsonReply {
  kind?: 'json';
  status: number;
  body: unknown;
}

export interface ModuleTextReply {
  kind: 'text';
  status: number;
  contentType: string;
  body: string;
  headers?: Record<string, string>;
}

export type ModuleReply = ModuleJsonReply | ModuleTextReply |
  { kind: 'disconnect' } |
  { kind: 'sse'; start(stream: ModuleSse): void | Promise<void> };

export interface ModuleSse {
  readonly signal: AbortSignal;
  readonly closed: boolean;
  readonly pendingBytes: number;
  readonly needsDrain: boolean;
  write(frame: string): boolean;
  end(): void;
  destroy(): void;
}

export type ModuleHandler = (request: ModuleRequest) => ModuleReply | Promise<ModuleReply>;

export interface ModuleRoute {
  method: ModuleMethod;
  /** Patterns match the whole pathname. Global and sticky flags are rejected at startup. */
  path: `/api/${string}` | RegExp;
  /** Abort the handler's signal after this limit, as well as on connection close. */
  timeoutMs?: number;
  handle: ModuleHandler;
}

export interface ModuleFallback {
  /** Handle unclaimed paths below this prefix, including unmatched methods. */
  prefix: `/api/${string}/`;
  handle: ModuleHandler;
}

export interface ModuleHttp {
  key: string;
  /** Visible module state. The handler owns any route-specific unconfigured response. */
  enabled(): boolean;
  routes: readonly ModuleRoute[];
  fallbacks?: readonly ModuleFallback[];
}

/** The registrar compares these identities with the actual bound routes. */
export interface ModuleHttpContract {
  readonly key: string;
  readonly routeIdentities: readonly string[];
  readonly fallbackPrefixes: readonly ModuleFallback['prefix'][];
}

export function moduleRouteIdentity(method: ModuleMethod, path: `/api/${string}` | Pick<RegExp, 'source' | 'flags'>): string {
  return typeof path === 'string' ? `${method} ${path}` : `${method} RegExp /${path.source}/${path.flags}`;
}

export interface RegisteredModuleRoute {
  handle: ModuleHandler;
  params: readonly (string | undefined)[];
  timeoutMs?: number;
}

export interface RegisteredModuleHttp {
  match(method: string, path: string): RegisteredModuleRoute | undefined;
  enabled(key: string): boolean;
}

function isApiPath(path: unknown): path is `/api/${string}` {
  return typeof path === 'string' && path.startsWith('/api/') && path.length > '/api/'.length
    && URL.parse('http://module.invalid' + path)?.pathname === path;
}

export function registerModuleHttp(modules: readonly ModuleHttp[], contracts?: ReadonlyMap<string, ModuleHttpContract>): RegisteredModuleHttp {
  const byKey = new Map<string, ModuleHttp>();
  const exactRoutes = new Map<string, ModuleRoute>();
  const patterns = new Map<string, ModuleRoute & { path: RegExp }>();
  const fallbacks = new Map<string, ModuleFallback>();

  for (const module of modules) {
    if (byKey.has(module.key)) throw new Error(`重复的 HTTP 模块：${module.key}`);
    byKey.set(module.key, module);
    const contract = contracts?.get(module.key);
    const expectedRoutes = contract && new Set(contract.routeIdentities);
    const expectedFallbacks = contract && new Set(contract.fallbackPrefixes);
    const { routes, fallbacks: moduleFallbacks = [] } = module;
    if (!Array.isArray(routes) || !Array.isArray(moduleFallbacks) || (!routes.length && !moduleFallbacks.length)) {
      throw new Error(`HTTP 模块没有可用路由：${module.key}`);
    }
    for (const route of routes) {
      if (!route) throw new Error(`模块路由方法无效：${module.key}`);
      const { method, path: declaredPath, handle, timeoutMs }: ModuleRoute = route;
      if (!methods.includes(method)) throw new Error(`模块路由方法无效：${module.key}`);
      if (!(typeof declaredPath === 'string' ? isApiPath(declaredPath) : declaredPath instanceof RegExp)) {
        throw new Error(`模块路由路径无效：${module.key}`);
      }
      const path = typeof declaredPath === 'string' ? declaredPath : { source: declaredPath.source, flags: declaredPath.flags };
      const identity = moduleRouteIdentity(method, path);
      if (typeof handle !== 'function') throw new Error(`模块路由处理器无效：${module.key} ${identity}`);
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)) {
        throw new Error(`模块路由超时无效：${module.key} ${identity}`);
      }
      if (typeof path === 'string') {
        if (exactRoutes.has(identity)) throw new Error(`重复的模块路由：${identity}`);
        exactRoutes.set(identity, { method, path, handle, timeoutMs });
      } else {
        if (path.flags.includes('g') || path.flags.includes('y')) throw new Error(`模块路由不能使用 g 或 y：${identity}`);
        if (patterns.has(identity)) throw new Error(`重复的模块路由：${identity}`);
        const fullPath = new RegExp(`^(?:${path.source})$(?![\\s\\S])`, path.flags);
        patterns.set(identity, { method, path: fullPath, handle, timeoutMs });
      }
      if (expectedRoutes && !expectedRoutes.delete(identity)) throw new Error(`模块多出未声明的入口：${module.key} ${identity}`);
    }
    for (const fallback of moduleFallbacks) {
      const { prefix, handle }: Partial<ModuleFallback> = fallback ?? {};
      if (!isApiPath(prefix) || !prefix.endsWith('/')) throw new Error(`模块路由前缀无效：${module.key}`);
      if (typeof handle !== 'function') throw new Error(`模块回退处理器无效：${module.key} ${prefix}`);
      if (fallbacks.has(prefix)) throw new Error(`重复的模块路由前缀：${prefix}`);
      fallbacks.set(prefix, { prefix, handle });
      if (expectedFallbacks && !expectedFallbacks.delete(prefix)) throw new Error(`模块多出未声明的回退：${module.key} ${prefix}`);
    }
    const missingRoute = expectedRoutes?.values().next().value;
    if (missingRoute !== undefined) throw new Error(`模块缺少所需入口：${module.key} ${missingRoute}`);
    const missingFallback = expectedFallbacks?.values().next().value;
    if (missingFallback !== undefined) throw new Error(`模块缺少所需回退：${module.key} ${missingFallback}`);
  }
  const orderedFallbacks = [...fallbacks.values()].sort((a, b) => b.prefix.length - a.prefix.length);

  return {
    match(method, path) {
      const exact = exactRoutes.get(`${method} ${path}`);
      if (exact) return { handle: exact.handle, params: [], timeoutMs: exact.timeoutMs };

      let matched: RegisteredModuleRoute | undefined;
      for (const route of patterns.values()) {
        if (route.method !== method) continue;
        const result = route.path.exec(path);
        if (!result || result[0] !== path) continue;
        if (matched) throw new Error(`多个模块路由匹配：${method} ${path}`);
        matched = { handle: route.handle, params: result.slice(1), timeoutMs: route.timeoutMs };
      }
      if (matched) return matched;
      const fallback = orderedFallbacks.find(route => path.startsWith(route.prefix));
      return fallback && { handle: fallback.handle, params: [] };
    },
    enabled: key => byKey.get(key)?.enabled() ?? false,
  };
}
