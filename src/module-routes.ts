/** Transport shared by the HTTP host and statically mounted modules. */
export type ModuleMethod = 'GET' | 'POST' | 'PUT';

export type ModuleRequest = {
  readonly url: URL;
  readonly method: string;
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

export function registerModuleHttp(modules: readonly ModuleHttp[]): RegisteredModuleHttp {
  const byKey = new Map<string, ModuleHttp>();
  const exactRoutes = new Map<string, ModuleRoute>();
  const patterns = new Map<string, ModuleRoute & { path: RegExp }>();
  const fallbacks = new Map<string, ModuleFallback>();

  for (const module of modules) {
    if (byKey.has(module.key)) throw new Error(`重复的 HTTP 模块：${module.key}`);
    byKey.set(module.key, module);
    for (const route of module.routes) {
      const key = `${route.method} ${route.path}`;
      if (typeof route.path === 'string') {
        if (exactRoutes.has(key)) throw new Error(`重复的模块路由：${key}`);
        exactRoutes.set(key, route);
      } else {
        if (route.path.global || route.path.sticky) throw new Error(`模块路由不能使用 g 或 y：${key}`);
        if (patterns.has(key)) throw new Error(`重复的模块路由：${key}`);
        const fullPath = new RegExp(`^(?:${route.path.source})$(?![\\s\\S])`, route.path.flags);
        patterns.set(key, { ...route, path: fullPath });
      }
    }
    for (const fallback of module.fallbacks ?? []) {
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
