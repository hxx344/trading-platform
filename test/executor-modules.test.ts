import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { runExecutor } from '../src/runtime.ts';
import { assembleExecutorModules, prepareObserverModules } from '../src/service/executor-modules.ts';
import { crossexSwitchBlockers } from '../src/service/crossex.ts';
import { guardModuleSwitch } from '../src/service/module-guard.ts';
import { moduleStates } from '../src/service/module-switch.ts';
import { optionsSwitchBlockers } from '../src/service/options.ts';
import { ContractError } from '../src/contracts.ts';
import type { ShellView } from '../src/shell-view.ts';
import { createHarness } from './harness.ts';
import { fakeVarScreener } from './var-screener-fake.ts';

test('执行服务模块装配：期权或 CrossEx 启动失败时仍阻止关闭', () => {
  const modules = assembleExecutorModules({
    options: { busy: () => optionsSwitchBlockers({ running: () => undefined }) },
    crossex: { busy: () => crossexSwitchBlockers({ runtime: () => undefined }) },
  });
  const states = moduleStates({ options: {}, crossex: {} });
  assert.throws(() => guardModuleSwitch({ action: 'modules', modules: { options: false, crossex: false } }, states, modules.probes),
    error => error instanceof ContractError && error.status === 409 && error.code === 'module_busy'
      && /期权还没有启动成功.*CrossEx.*还没有启动成功/.test(error.message));
});

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await pause(20);
  }
  throw new Error('等待测试服务超时');
}

for (const enabled of [true, false]) {
  test(`执行服务模块装配：${enabled ? '默认启用与正常停止' : '停用时保留鉴权且不连接上游'}`, async () => {
    const harness = createHarness();
    const varFake = fakeVarScreener();
    const opened: string[] = [], closed: string[] = [];
    const { externalFunding, ...varOptions } = varFake;
    const observers = prepareObserverModules({
      config: enabled ? {} : { varScreener: false, news: false },
      dir: harness.dir,
      externalFunding: () => externalFunding?.() ?? null,
      varScreener: {
        ...varOptions,
        connect: url => {
          opened.push(url);
          const socket = varFake.connect!(url);
          return { ...socket, close: () => { closed.push(url); socket.close(); } };
        },
      },
      news: {
        fetchImpl: async () => new Response('{"items":[]}'),
        connect: url => {
          opened.push(url);
          return { addEventListener() {}, send() {}, close() { closed.push(url); } };
        },
      },
    });
    const modules = assembleExecutorModules(observers.modules);
    const run = runExecutor({
      executor: harness.ex, store: harness.store, dir: harness.dir, port: 0, passes: [],
      views: modules.views, background: modules.run, onStopping: modules.beginStop, startedMessage: '模块测试已启动',
    });
    try {
      const link = await waitFor(() => {
        try { return readFileSync(join(harness.dir, 'access-url'), 'utf8').trim(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      });
      const login = await fetch(link, { redirect: 'manual' });
      const cookie = login.headers.getSetCookie()[0]!.split(';', 1)[0]!;
      const get = (path: string, authenticated = true) => fetch(new URL(path, link), { headers: authenticated ? { cookie } : {} });
      const shell = await (await get('/api/shell')).json() as ShellView;
      assert.equal(shell.modules.varScreener, enabled ? true : undefined);
      assert.equal(shell.modules.news, enabled);
      for (const path of ['/api/news', '/api/news/moves', '/api/var-screener']) {
        assert.equal((await get(path, false)).status, 401);
        assert.equal((await get(path)).status, enabled ? 200 : 404);
      }
      assert.equal((await get('/api/var-screener/watch')).status, 404);
      assert.equal((await get('/api/state')).status, 200);
      if (enabled) {
        const directory = observers.varDirectory!;
        const detail = await waitFor(() => directory.listingDetail('MCD') ?? undefined);
        assert.equal(detail.listing.symbol, 'MCD');
        assert.ok(directory.nativeBases()?.includes('BTC'));
        assert.ok(opened.length >= 2, '快讯和 Var 都启动连接');
      } else {
        assert.equal(observers.varDirectory, undefined);
        assert.deepEqual(opened, []);
      }
    } finally {
      await run.shutdown();
      harness.dispose();
    }
    assert.deepEqual(closed.sort(), opened.sort(), '停服关闭所有已启动的公开连接');
    assert.equal(observers.varDirectory?.listingDetail('MCD') ?? null, null);
  });
}
