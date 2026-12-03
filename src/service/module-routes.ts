/** Exact executor routes. The HTTP server authenticates the caller and sends the reply through the normal response path. */
export interface ModuleRoute {
  method: 'GET' | 'POST';
  path: `/api/${string}`;
  handle(request: ModuleRequest): ModuleReply | Promise<ModuleReply>;
}

interface ModuleRequest {
  url: URL;
  access: 'session' | 'read-token';
  readJson(): Promise<unknown>;
  signal: AbortSignal;
}

export interface ModuleHttp {
  key: string;
  enabled(): boolean;
  routes: readonly ModuleRoute[];
}

export interface ModuleReply { status: number; body: unknown }

export interface RegisteredModuleHttp {
  match(method: string | undefined, path: string): ModuleRoute | undefined;
  enabled(key: string): boolean;
}

export function registerModuleHttp(modules: readonly ModuleHttp[]): RegisteredModuleHttp {
  const byKey = new Map<string, ModuleHttp>();
  const routes = new Map<string, ModuleRoute>();
  for (const module of modules) {
    if (byKey.has(module.key)) throw new Error(`重复的 HTTP 模块：${module.key}`);
    byKey.set(module.key, module);
    for (const route of module.routes) {
      const key = `${route.method} ${route.path}`;
      if (routes.has(key)) throw new Error(`重复的模块路由：${key}`);
      routes.set(key, route);
    }
  }
  return {
    match: (method, path) => routes.get(`${method} ${path}`),
    enabled: key => byKey.get(key)?.enabled() ?? false,
  };
}
