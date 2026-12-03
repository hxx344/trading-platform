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
    for (const name of ['monitor', 'news', 'varScreener']) {
      assert.deepEqual(Object.keys(modules[name]!).sort(), ['call', 'close', 'stream']);
    }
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

test('公开行情的真实 Var 和 EQN 工厂只接收公开读能力', async () => {
  const { createMarketModules: assemble } = await withBindingOverride<typeof import('../src/market/modules.ts')>(
    '../src/market/modules.ts', './observer-data.ts', undefined,
    `import assert from 'node:assert/strict';
    function checked(group, name) {
      return { ...group, async call(...args) { return { checked: name, reply: await group.call(...args) }; } };
    }
    export function createNewsOperations(...args) {
      assert.deepEqual(args, [undefined]);
      return checked(actual.createNewsOperations(...args), 'news');
    }
    export function createVarScreenerOperations(...args) {
      assert.equal(args.length, 2);
      assert.equal(args[0], undefined);
      assert.deepEqual(Reflect.ownKeys(args[1]), ['externalFunding']);
      const funding = args[1].externalFunding();
      assert.deepEqual(Reflect.ownKeys(funding).sort(), ['quotes', 'running']);
      assert.equal(typeof funding.quotes, 'function');
      assert.equal(typeof funding.running, 'function');
      return checked(actual.createVarScreenerOperations(...args), 'varScreener');
    }`,
  );
  const groups = assemble(undefined);
  const signal = new AbortController().signal;
  try {
    assert.deepEqual(await groups.news!.call('news.capability', null, signal), { checked: 'news', reply: { protocol: 1 } });
    assert.deepEqual(await groups.varScreener!.call('varScreener.capability', null, signal), {
      checked: 'varScreener', reply: { protocol: 1, active: false },
    });
  } finally {
    for (const group of new Set(Object.values(groups))) group.close?.();
  }
});

test('行情宿主拒绝盘口工厂返回的错型回调或多余能力', async t => {
  const cases = [
    { field: "call: 'invalid'", error: /market.books 能力绑定无效：call/ },
    { field: 'stream() {}', error: /market.books 绑定了未声明的能力：stream/ },
    { field: 'credentials() {}', error: /market.books 绑定了未知能力：credentials/ },
  ];
  for (const { field, error } of cases) {
    await t.test(field, async () => {
      const { createMarketModules: assemble } = await withBindingOverride<typeof import('../src/market/modules.ts')>(
        '../src/market/modules.ts', './books.ts', undefined,
        `export function createBookOperations() { return { ...actual.createBookOperations(), ${field} }; }`,
      );
      assert.throws(() => assemble(undefined), error);
    });
  }
});

test('行情宿主拒绝归属 executor 的观察操作组', async () => {
  const { createMarketModules: assemble } = await withBindingOverride<typeof import('../src/market/modules.ts')>(
    '../src/market/modules.ts', './module-capabilities.ts', undefined,
    `export function bindMarketOperations(name, declaration, operations) {
      const owner = name === 'news' ? 'executor' : declaration.owner;
      return actual.bindMarketOperations(name, { ...declaration, owner }, operations);
    }`,
  );
  assert.throws(() => assemble(undefined), /market.news 归属 executor，不能装配到 market/);
});

test('DEX 启动在打开数据库前拒绝归属错误或缺失的令牌摘要能力', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dex-capabilities-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { startDex } = await withBindingOverride<typeof import('../src/dex/main.ts')>(
    '../src/dex/main.ts', './modules.ts', '../module-capabilities.ts',
    `let attempt = 0;
    export function bindOwnedModuleCapabilities(host, name, checks, declaration, bindings) {
      if (++attempt === 1) return actual.bindOwnedModuleCapabilities(host, name, checks, { ...declaration, owner: 'executor' }, bindings);
      const { tokenDigest, ...withoutTokenDigest } = bindings;
      return actual.bindOwnedModuleCapabilities(host, name, checks, declaration, withoutTokenDigest);
    }`,
  );
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\dex-capabilities-${randomUUID()}` : join(dir, 'dex.sock');
  let started: ReturnType<typeof startDex> | undefined;
  try {
    for (const expected of [/dex\.varLighter 归属 executor，不能装配到 dex/, /dex\.varLighter 缺少必需能力：tokenDigest/]) {
      assert.throws(() => { started = startDex({ socket, stateDir: dir, build: 'test', log() {} }); }, expected);
      assert.equal(existsSync(join(dir, VARLIGHTER_FILE)), false);
    }
  } finally {
    if (started) {
      await started.ready.catch(() => undefined);
      await started.stop();
    }
  }
});

/** Run the normal entry and domain factory while supplying one invalid binding to the real validator. */
async function withBindingOverride<Entry>(entryPath: string, factorySpecifier: string, contractSpecifier: string | undefined, replacement: string): Promise<Entry> {
  const entry = new URL(entryPath, import.meta.url);
  const parent = contractSpecifier ? new URL(factorySpecifier, entry) : entry;
  const targetSpecifier = contractSpecifier ?? factorySpecifier;
  const contract = new URL(targetSpecifier, parent);
  const nonce = randomUUID();
  entry.searchParams.set('binding-test', nonce);
  parent.searchParams.set('binding-test', nonce);
  const source = `export * from ${JSON.stringify(contract.href)};\nimport * as actual from ${JSON.stringify(contract.href)};\n${replacement}`;
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (contractSpecifier && context.parentURL === entry.href && specifier === factorySpecifier) return { url: parent.href, shortCircuit: true };
    if (context.parentURL === parent.href && specifier === targetSpecifier) {
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  try { return await import(entry.href) as Entry; }
  finally { hooks.deregister(); }
}
