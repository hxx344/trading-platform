// Shared HTTP test server, login cookie, and authenticated JSON request helpers.
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createExecutorServer, type ServiceViews } from '../executor-http-fixture.ts';
import { bindAccounts, createHarness } from '../harness.ts';

export async function listenServer(server: Server): Promise<{ port: number; base: string }> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, base: `http://127.0.0.1:${port}` };
}

export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

export async function loginCookie(base: string, token: string, assertRedirect = false): Promise<string> {
  const response = await fetch(`${base}/login?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  if (assertRedirect) assert.equal(response.status, 303);
  return (response.headers.get('set-cookie') ?? '').split(';')[0]!;
}

export interface AuthServerContext {
  base: string;
  port: number;
  cookie: string;
  server: Server;
  h: ReturnType<typeof createHarness>;
  get(path: string, withCookie?: boolean): Promise<Response>;
  call(method: string, path: string, body?: unknown, extra?: { cookie?: boolean; marker?: boolean; headers?: Record<string, string> }): Promise<Response>;
  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
}

export interface AuthServerOptions {
  views?: ServiceViews;
  accessToken?: string;
  session?: string;
  bind?: boolean;
  harness?: Parameters<typeof createHarness>[0];
  assertLoginRedirect?: boolean;
}

export async function withAuthServer(
  options: AuthServerOptions,
  run: (ctx: AuthServerContext) => Promise<void>,
): Promise<void> {
  const { views, accessToken = 'test-access-token-0001', session = 'test-session-value-0001', bind = true, harness, assertLoginRedirect = false } = options;
  const h = createHarness(harness);
  if (bind) bindAccounts(h.ex);
  const server = createExecutorServer({ executor: h.ex, accessToken, session, ...(views ? { views } : {}) });
  const { port, base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, accessToken, assertLoginRedirect);
    const get = (path: string, withCookie = true) => fetch(base + path, withCookie ? { headers: { cookie } } : {});
    const call: AuthServerContext['call'] = (method, path, body, { cookie: withCookie = true, marker = true, headers } = {}) => fetch(base + path, {
      method,
      headers: { ...(withCookie ? { cookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(marker ? { 'x-pa-executor': '1' } : {}), ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const post: AuthServerContext['post'] = (path, body, headers = { 'x-pa-executor': '1', 'content-type': 'application/json' }) =>
      fetch(base + path, { method: 'POST', headers: { cookie, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    await run({ base, port, cookie, server, h, get, call, post });
  } finally {
    await closeServer(server);
    h.dispose();
  }
}
