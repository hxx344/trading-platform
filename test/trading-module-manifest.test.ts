import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asterLedgerModule, asterUnwindModule } from '../src/aster/module.ts';
import { crossexModule } from '../src/crossex/module.ts';
import { declareExecutorModule, type RunContext } from '../src/executor-module.ts';
import { createGoldOilMarket } from '../src/goldoil/market.ts';
import { goldoilModule } from '../src/goldoil/module.ts';
import { createHynixMarket } from '../src/hynix/market.ts';
import { hynixModule } from '../src/hynix/module.ts';
import { nativeSpreadModule, variationalSessionModule } from '../src/native-spread/module.ts';
import { createOilMarket } from '../src/oil/market.ts';
import { oilModule } from '../src/oil/module.ts';
import { ondoModule } from '../src/ondo/module.ts';
import { optionsModule } from '../src/options/module.ts';
import { crossexSwitchBlockers } from '../src/service/crossex.ts';
import { assembleExecutorModules } from '../src/service/executor-modules.ts';
import { oilSwitchBlockers, oilViews, openOilRules } from '../src/service/oil.ts';
import { optionsSwitchBlockers } from '../src/service/options.ts';
import { SIM_BINDINGS } from '../src/simulation.ts';
import { createHarness } from './harness.ts';

const context: RunContext = { stopped: () => false, pause: async () => {}, notReady: () => null };
const empty = () => ({});
const emptyAsync = async () => ({});
const unexpected = () => assert.fail('调用了测试未安排的业务动作');
const silentNotifier = { notify: () => null, notifyOnce: () => false };
const oilDeclaration = { http: 'oil', configKey: 'oil', switchKey: 'oil', shell: 'oil' } as const;
const optionsDeclaration = { http: 'options', configKey: 'options', switchKey: 'options', shell: 'options' } as const;
const crossexDeclaration = { http: 'crossex', configKey: 'crossex', switchKey: 'crossex', shell: 'crossex' } as const;
const ondoDeclaration = { http: 'ondo', configKey: 'ondo', switchKey: 'ondo', shell: 'ondo' } as const;
const lifecycle = { run: 'required', beginStop: 'required' } as const;
const supervised = { ...lifecycle, busy: 'required' } as const;

test('原油组只登记一个停用开关，探测器读同一执行账本的原生规则', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const market = { connectors: [h.binance, h.bybit], accounts: SIM_BINDINGS, now: () => h.clock.now };
  const markets = { market: createOilMarket(market), hynix: createHynixMarket(market), goldoil: createGoldOilMarket(market) };
  const oil = {
    config: { accounts: [...SIM_BINDINGS] }, connectors: market.connectors, locks: { release: unexpected },
    ...markets,
  };
  const rules = openOilRules(oil, h.dir, { log: unexpected });
  try {
    const modules = assembleExecutorModules({
      oil: declareExecutorModule('executor', { ...oilDeclaration, run: 'required', busy: 'required' }, oilModule({
        markets, views: oilViews(oil, h.ex, rules), rules: { tick: rules.tick, notices: rules.notices, noticeSent: rules.noticeSent },
        busy: () => oilSwitchBlockers(h.ex, h.store.db, rules), notifyRuleBlocked: unexpected, log: unexpected,
      })),
      hynix: declareExecutorModule('executor', { http: 'hynix' }, hynixModule({ market: empty, state: empty })),
      goldoil: declareExecutorModule('executor', { http: 'goldoil' }, goldoilModule({ market: empty, state: empty })),
    });
    assert.deepEqual(modules.shell(), { modules: { oil: true }, monitor: null });
    assert.deepEqual(Object.keys(modules.probes), ['oil']);
    assert.deepEqual(modules.probes.oil?.(), []);
    h.store.db.exec('CREATE TABLE native_spread_rules(ended INTEGER NOT NULL); INSERT INTO native_spread_rules VALUES (0)');
    assert.match(modules.probes.oil?.().join(' ') ?? '', /1 条原生跨所套利规则未结束/);
    h.store.db.exec('UPDATE native_spread_rules SET ended=1');
    assert.deepEqual(modules.probes.oil?.(), []);
    const loops = modules.run({ ...context, stopped: () => true });
    assert.equal(loops.length, 6);
    await Promise.all(loops);
  } finally { rules.close(); }
});

test('未配置交易模块保留路由，不启动后台任务或停用探测', () => {
  const modules = assembleExecutorModules({
    oil: declareExecutorModule('executor', oilDeclaration, oilModule(undefined)),
    hynix: declareExecutorModule('executor', { http: 'hynix' }, hynixModule(undefined)),
    goldoil: declareExecutorModule('executor', { http: 'goldoil' }, goldoilModule(undefined)),
    options: declareExecutorModule('executor', optionsDeclaration, optionsModule(undefined, silentNotifier)),
    crossex: declareExecutorModule('executor', crossexDeclaration, crossexModule(undefined, silentNotifier, unexpected)),
    ondo: declareExecutorModule('executor', ondoDeclaration, ondoModule(undefined)),
  });
  assert.deepEqual(modules.shell(), { modules: { oil: false, options: false, crossex: false, ondo: false }, monitor: null });
  assert.deepEqual(modules.probes, {});
  assert.deepEqual(modules.run(context), []);
  modules.beginStop();
  for (const [method, path] of [['GET', '/api/oil/rules'], ['GET', '/api/hynix/state'], ['GET', '/api/goldoil/state'],
    ['POST', '/api/options/rfq/cancel'], ['PUT', '/api/crossex/settings'], ['POST', '/api/ondo/stop']]) {
    assert.ok(modules.http.match(method!, path!), `${method} ${path}`);
  }
});

test('原生规则能力与 Variational 续期单独登记，断开会话后同步资产状态', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const events: string[] = [];
  let configured = false;
  const { nativeRequestStatus, nativeState, refreshNativePortfolio, nativePreview, startNative, stopNative } = h.ex;
  const execution = {
    nativeRequestStatus, nativeState, refreshNativePortfolio, nativePreview, startNative, stopNative,
    nativeConfigured: () => configured, async nativeLoop() { events.push('native'); },
  };
  const body = { version: 1 };
  const modules = assembleExecutorModules({
    native: declareExecutorModule('executor', { http: 'nativeSpread', shell: 'nativeSpread', run: 'required' }, nativeSpreadModule(execution, {
      details: unexpected,
      variational: {
        tradingView: empty, update: unexpected, refreshNow: unexpected,
        async remove(input) {
          assert.deepEqual(input, body);
          events.push('remove');
          return { removed: true };
        },
      },
      async markSessionDisconnected() { events.push('asset'); throw new Error('read model unavailable'); },
    })),
    variational: declareExecutorModule('executor', lifecycle, variationalSessionModule({
      async loop() { events.push('refresh'); },
      stop() { events.push('stop-refresh'); },
    }, unexpected)),
  });
  assert.deepEqual(modules.shell().modules, {});
  await Promise.all(modules.run(context));
  assert.deepEqual(events, ['refresh']);
  configured = true;
  assert.deepEqual(modules.shell().modules, { nativeSpread: true });
  await Promise.all(modules.run(context));
  const route = modules.http.match('POST', '/api/native-spread/var-session/remove');
  assert.ok(route);
  assert.deepEqual(await route.handle({
    access: 'session', sessionId: 'digest', params: route.params, signal: new AbortController().signal,
    method: 'POST', url: new URL('http://localhost/api/native-spread/var-session/remove'),
    readJson: async () => body, guardReply: unexpected,
  }), { status: 200, body: { removed: true } });
  modules.beginStop();
  assert.deepEqual(events, ['refresh', 'native', 'refresh', 'remove', 'asset', 'stop-refresh']);
});

test('期权、CrossEx 与 ASTER 按登记顺序停新动作，Ondo 由循环完成撤单', async t => {
  const h = createHarness();
  t.after(() => h.dispose());
  const { transferHistory, setTransferEnabled, setTransferConfig, adlHistory, setAdlConfig, restartAdl } = h.ex;
  const events: string[] = [];
  let optionsInspections = 0, crossexInspections = 0;
  const optionsStatus = { running() { optionsInspections++; return undefined; } };
  const crossexStatus = { runtime() { crossexInspections++; return undefined; } };
  const notifier = {
    notify(_text: string, category?: string) { events.push(category!); return null; },
    notifyOnce(_key: string, _text: string, category?: string) { events.push(category!); return true; },
  };
  const modules = assembleExecutorModules({
    options: declareExecutorModule('executor', { ...optionsDeclaration, ...supervised }, optionsModule({
      views: {
        market: empty, preview: empty, state: empty, performance: empty, plan: emptyAsync, start: emptyAsync,
        stop: empty, autoOpen: empty, rfq: empty, rfqCreate: emptyAsync, rfqExecute: emptyAsync, rfqCancel: emptyAsync,
      },
      busy: () => optionsSwitchBlockers(optionsStatus),
      async loop(_context, { notify }) { notify('【期权已启动】'); },
      abort() { events.push('options-abort'); },
    }, notifier)),
    crossex: declareExecutorModule('executor', { ...crossexDeclaration, ...supervised }, crossexModule({
      views: {
        state: empty, bootstrap: empty, settings: empty, refresh: emptyAsync, instruments: emptyAsync, market: emptyAsync,
        preview: emptyAsync, openCapacity: emptyAsync, confirm: emptyAsync, cancel: emptyAsync, request: emptyAsync, failure: unexpected,
      },
      busy: () => crossexSwitchBlockers(crossexStatus),
      async loop(_context, { notifyOnce }) { notifyOnce('previous-request', '【CrossEx 已启动】'); },
      abort() { events.push('crossex-abort'); },
    }, notifier, unexpected)),
    ondo: declareExecutorModule('executor', { ...ondoDeclaration, run: 'required', busy: 'required' }, ondoModule({
      views: { state: empty, save: empty, start: emptyAsync, stop: emptyAsync, cleanup: emptyAsync, discardRecovery: empty,
        rewards: empty, saveRewards: empty, book: emptyAsync, failure: unexpected },
      async loop(ctx) { await ctx.pause(10); events.push('ondo-drain'); },
      switchBlockers: () => ['有活动挂单'],
    })),
    ledger: declareExecutorModule('executor', { http: 'asterLedger' },
      asterLedgerModule({ transferHistory, setTransferEnabled, setTransferConfig, adlHistory, setAdlConfig, restartAdl }, undefined)),
    unwind: declareExecutorModule('executor', { http: 'asterUnwind', ...lifecycle }, asterUnwindModule({
      views: { state: unexpected, taskOrders: unexpected, preview: unexpected, start: unexpected, pause: unexpected, resume: unexpected, cancel: unexpected, failure: unexpected },
      async loop() { events.push('unwind-run'); },
      beginStop() { events.push('unwind-stop'); },
    })),
  });
  assert.deepEqual(modules.shell().modules, { options: true, crossex: true, ondo: true });
  for (let check = 1; check <= 2; check++) {
    assert.match(modules.probes.options?.().join(' ') ?? '', /期权还没有启动成功/);
    assert.match(modules.probes.crossex?.().join(' ') ?? '', /CrossEx 还没有启动成功/);
    assert.equal(optionsInspections, check);
    assert.equal(crossexInspections, check);
  }
  assert.deepEqual(modules.probes.ondo?.(), ['有活动挂单']);
  let endDrain!: () => void;
  const drain = new Promise<void>(resolve => { endDrain = resolve; });
  const runs = modules.run({ ...context, pause: () => drain });
  modules.beginStop();
  assert.deepEqual(events, ['options-progress', 'crossex-progress', 'unwind-run', 'options-abort', 'crossex-abort', 'unwind-stop']);
  endDrain();
  await Promise.all(runs);
  assert.equal(events.at(-1), 'ondo-drain');
});
