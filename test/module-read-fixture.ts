import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createReadTokens, type ReadScope } from '../src/read-token.ts';
import { handle, OUTPUT_MAX_BYTES, platformGet } from '../tools/mcp/readonly.ts';
import { createExecutorServer, type ServiceViews } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

export async function mcpRead<T>(base: string, token: string, name: string, args: object): Promise<T> {
  const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    platformGet({ base: new URL(base), token })) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = reply.result.content[0]!.text;
  assert.ok(!reply.result.isError, text);
  assert.ok(Buffer.byteLength(text) <= OUTPUT_MAX_BYTES);
  return JSON.parse(text) as T;
}

/** Supply production service views backed by fixture storage and clients. Every read uses the executor HTTP router. */
export async function moduleReader(t: TestContext, views: ServiceViews, scopes: ReadScope[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-module-read-'));
  const h = createHarness(), tokens = createReadTokens({ dir, log() {} });
  const { token } = tokens.generate({ name: 'fixture', scopes });
  const server = createExecutorServer({ executor: h.ex, views, accessToken: 'fixture-page-access', session: 'fixture-page-session', readTokens: tokens, log() {} });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(base + '/login?token=fixture-page-access', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  return {
    base, token,
    page: (path: string) => fetch(base + path, { headers: { cookie } }),
    read: (path: string) => fetch(base + path, { headers: { authorization: `Bearer ${token}` } }),
    tool: <T>(name: string, args: object) => mcpRead<T>(base, token, name, args),
  };
}
