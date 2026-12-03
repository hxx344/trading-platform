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
