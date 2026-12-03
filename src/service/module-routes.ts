import type { ModuleFallback, ModuleHandler, ModuleHttp, ModuleRoute } from '../module-routes.ts';

// The existing observers and fixtures can keep this import while their routes migrate.
export type { ModuleHttp, ModuleReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';

interface MatchedRoute {
  handle: ModuleHandler;
  params: readonly (string | undefined)[];
  timeoutMs?: number;
}

export interface RegisteredModuleHttp {
  match(method: string, path: string): MatchedRoute | undefined;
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
        patterns.set(key, { ...route, path: route.path });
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

      let matched: MatchedRoute | undefined;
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
