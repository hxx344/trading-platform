/** Transport shared by the HTTP host and statically mounted modules. */
const methods = ['GET', 'POST', 'PUT'] as const;
export type ModuleMethod = typeof methods[number];

export type ModuleRequest = {
  readonly url: URL;
  readonly method: string;
  /** Set by the HTTP host after matching a registered v1 numbered POST alias. */
  readonly numberedTradeWrite?: true;
  /** Positional captures from the original URL pathname, without extra decoding. */
  readonly params: readonly (string | undefined)[];
  readonly signal: AbortSignal;
  readJson(options?: { maxBytes?: number; tooLarge?: string }): Promise<unknown>;
  /** Recheck live state before the host sends the response. Return a refusal if it changed. */
  guardReply(check: () => ModuleJsonReply | undefined): void;
} & (
  | { readonly access: 'session'; readonly sessionId: string }
  | { readonly access: 'read-token'; readonly sessionId?: never }
);

export interface ModuleJsonReply {
  kind?: 'json';
  status: number;
  body: unknown;
}

export type ModuleReply = ModuleJsonReply |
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

export function registerModuleHttp(modules: readonly ModuleHttp[]): RegisteredModuleHttp {
  const byKey = new Map<string, ModuleHttp>();
  const exactRoutes = new Map<string, ModuleRoute>();
  const patterns = new Map<string, ModuleRoute & { path: RegExp }>();
  const fallbacks = new Map<string, ModuleFallback>();

  for (const module of modules) {
    if (byKey.has(module.key)) throw new Error(`重复的 HTTP 模块：${module.key}`);
    byKey.set(module.key, module);
    const { fallbacks: moduleFallbacks = [] } = module;
    if (!Array.isArray(module.routes) || !Array.isArray(moduleFallbacks) || (!module.routes.length && !moduleFallbacks.length)) {
      throw new Error(`HTTP 模块没有可用路由：${module.key}`);
    }
    for (const route of module.routes) {
      if (!route || !methods.includes(route.method)) throw new Error(`模块路由方法无效：${module.key}`);
      const path = route.path;
      if (!(typeof path === 'string' ? isApiPath(path) : path instanceof RegExp)) {
        throw new Error(`模块路由路径无效：${module.key}`);
      }
      const key = `${route.method} ${path}`;
      if (typeof route.handle !== 'function') throw new Error(`模块路由处理器无效：${module.key} ${key}`);
      if (typeof path === 'string') {
        if (exactRoutes.has(key)) throw new Error(`重复的模块路由：${key}`);
        exactRoutes.set(key, route);
      } else {
        if (path.global || path.sticky) throw new Error(`模块路由不能使用 g 或 y：${key}`);
        if (patterns.has(key)) throw new Error(`重复的模块路由：${key}`);
        const fullPath = new RegExp(`^(?:${path.source})$(?![\\s\\S])`, path.flags);
        patterns.set(key, { ...route, path: fullPath });
      }
    }
    for (const fallback of moduleFallbacks) {
      if (!fallback || !isApiPath(fallback.prefix) || !fallback.prefix.endsWith('/')) {
        throw new Error(`模块路由前缀无效：${module.key}`);
      }
      if (typeof fallback.handle !== 'function') throw new Error(`模块回退处理器无效：${module.key} ${fallback.prefix}`);
      if (fallbacks.has(fallback.prefix)) throw new Error(`重复的模块路由前缀：${fallback.prefix}`);
      fallbacks.set(fallback.prefix, fallback);
    }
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
