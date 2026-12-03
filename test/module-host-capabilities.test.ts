import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { createMarketModules } from '../src/market/modules.ts';
import { MARKET_PATH } from '../src/market/protocol.ts';
import { createMarketServer } from '../src/market/server.ts';

test('正常行情装配为各组登记真实读能力及共享的关停能力', async () => {
  const modules = createMarketModules(undefined);
  const worker = createMarketServer(modules, 'market-capabilities');
  try {
    for (const key of ['books', 'options', 'fundingRanking']) {
      assert.equal(typeof modules[key]!.call, 'function', key);
      assert.equal(modules[key]!.stream, undefined, key);
    }
    assert.equal(typeof modules.fundingRanking!.close, 'function');
    assert.equal(typeof modules.monitor!.stream, 'function');
    assert.equal(typeof modules.monitor!.close, 'function');
    assert.equal(modules.ondo, modules.crossex);
    assert.equal(typeof modules.crossex!.stream, 'function');
    assert.equal(typeof modules.ondo!.close, 'function');

    worker.server.listen(0, '127.0.0.1');
    await once(worker.server, 'listening');
    const { port } = worker.server.address() as AddressInfo;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port, method: 'POST', path: MARKET_PATH + 'call/books.unknown',
        headers: { 'content-type': 'application/json' },
      }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
        response.on('error', reject);
      });
      req.on('error', reject);
      req.end('null');
    });
    assert.equal(status, 404);
  } finally {
    worker.close();
  }
});

test('行情启动装配拒绝为盘口增加未声明的订阅能力', async () => {
  const { createMarketModules: assemble } = await withBindingOverride<typeof import('../src/market/modules.ts')>(
    '../src/market/modules.ts', './books.ts', './module-capabilities.ts',
    `export function bindMarketOperations(name, declaration, operations) {
      return actual.bindMarketOperations(name, declaration, { ...operations, stream() {} });
    }`,
  );
  assert.throws(() => assemble(undefined), /market.books 绑定了未声明的能力：stream/);
});

test('DEX 启动在打开数据库前拒绝缺失的令牌摘要能力', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dex-capabilities-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { startDex } = await withBindingOverride<typeof import('../src/dex/main.ts')>(
    '../src/dex/main.ts', './modules.ts', '../module-capabilities.ts',
    `export function bindModuleCapabilities(name, checks, declaration, bindings) {
      const { tokenDigest, ...withoutTokenDigest } = bindings;
      return actual.bindModuleCapabilities(name, checks, declaration, withoutTokenDigest);
    }`,
  );
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\dex-capabilities-${randomUUID()}` : join(dir, 'dex.sock');
  let started: ReturnType<typeof startDex> | undefined;
  try {
    assert.throws(() => { started = startDex({ socket, stateDir: dir, build: 'test', log() {} }); },
      /dex.varLighter 缺少必需能力：tokenDigest/);
    assert.equal(existsSync(join(dir, VARLIGHTER_FILE)), false);
  } finally {
    if (started) {
      await started.ready.catch(() => undefined);
      await started.stop();
    }
  }
});

/** Run the normal entry and domain factory while supplying one invalid binding to the real validator. */
async function withBindingOverride<Entry>(entryPath: string, factorySpecifier: string, contractSpecifier: string, replacement: string): Promise<Entry> {
  const entry = new URL(entryPath, import.meta.url);
  const factory = new URL(factorySpecifier, entry);
  const contract = new URL(contractSpecifier, factory);
  entry.searchParams.set('binding-test', '1');
  factory.searchParams.set('binding-test', '1');
  const source = `export * from ${JSON.stringify(contract.href)};\nimport * as actual from ${JSON.stringify(contract.href)};\n${replacement}`;
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL === entry.href && specifier === factorySpecifier) return { url: factory.href, shortCircuit: true };
    if (context.parentURL === factory.href && specifier === contractSpecifier) {
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  try { return await import(entry.href) as Entry; }
  finally { hooks.deregister(); }
}
