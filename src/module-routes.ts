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
  { kind: 'sse'; start(stream: ModuleSse): void };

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
