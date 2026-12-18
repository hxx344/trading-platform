// Switching modules on and off from the settings page (docs/module-switch.md): the config form, the plan, the page
// request, the root helper's write / check / restart / put-back, and the service's refusal while a module is busy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { activeConfig, formatConfigSummary, isDefaultModuleDisabled, parseServiceConfig } from '../src/service/config.ts';
import { submitImportRequest } from '../src/service/import-channel.ts';
import { parseImportBody, readImportResult } from '../src/service/import-handoff.ts';
import { runImportHelper } from '../src/service/import-helper.ts';
import { fileText } from '../src/service/import-workbench.ts';
import { heldAttentionJobs } from '../src/service/oil.ts';
import { guardModuleSwitch } from '../src/service/module-guard.ts';
import { changesText, moduleStates, parseModuleSwitches, planModuleSwitch } from '../src/service/module-switch.ts';
import { SWITCH_EFFECTS, switchBody, switchConfirm, type ModuleState } from '../web/src/settings/module-switch-form.ts';

const base = { secretsFile: '/etc/tp/secrets.json' };
const stateOf = (config: Record<string, unknown>) => Object.fromEntries(moduleStates(config).map(item => [item.key, item.state]));

test('配置：disabledModules 里的模块照常校验，但服务启动用的配置不含它们', () => {
  const config = parseServiceConfig({ ...base, monitor: { anthropic: {} }, asset: {}, disabledModules: ['monitor'] });
  assert.ok(config.monitor, '关闭的模块仍被解析，重新开启时不会因旧配置失败');
  assert.deepEqual(config.disabledModules, ['monitor']);
  const active = activeConfig(config);
  assert.equal(active.monitor, undefined);
  assert.ok(active.asset);
  assert.equal(active.disabledModules, undefined);
  assert.ok(config.monitor, 'activeConfig 不改动原对象');
  assert.equal(parseServiceConfig({ ...base, asset: {} }).disabledModules, undefined);
  // A switched-off block still has to be valid; switching off the only module leaves a config the service starts on.
  assert.throws(() => parseServiceConfig({ ...base, monitor: { nope: 1 }, disabledModules: ['monitor'] }));
  const parked = parseServiceConfig({ secretsFile: base.secretsFile, asset: {}, disabledModules: ['asset'] });
  assert.deepEqual([parked.disabledModules, activeConfig(parked).asset], [['asset'], undefined]);
  assert.throws(() => parseServiceConfig({ ...base, asset: {}, disabledModules: ['oil'] }), /oil 没有对应的配置块/);
  assert.throws(() => parseServiceConfig({ ...base, asset: {}, disabledModules: ['asset', 'asset'] }), /重复/);
  assert.throws(() => parseServiceConfig({ ...base, asset: {}, disabledModules: ['mev'] }), /disabledModules 须为列表/);
  assert.throws(() => parseServiceConfig({ ...base, asset: {}, disabledModules: ['cexWick'] }), /disabledModules 须为列表/);
  assert.equal(parseServiceConfig({ ...base, asset: {}, disabledModules: ['asterWick', 'aster-wick'] }).disabledModules, undefined);
  assert.throws(() => parseServiceConfig({ ...base, asset: {}, disabledModules: 'asset' }), /disabledModules 须为列表/);

  // Newly switchable default-on modules stored via disabledModules (no config block required, backward compatible).
  const defaultOff = parseServiceConfig({ ...base, asset: {}, disabledModules: ['asset', 'fundingArb', 'dailyReport', 'replay'] });
  assert.deepEqual(defaultOff.disabledModules, ['asset', 'fundingArb', 'dailyReport', 'replay']);
  assert.equal(isDefaultModuleDisabled(defaultOff, 'fundingArb'), true);
  assert.equal(isDefaultModuleDisabled(defaultOff, 'analytics'), false);
  const activeDefaultOff = activeConfig(defaultOff);
  assert.equal(activeDefaultOff.asset, undefined);
  assert.equal(activeDefaultOff.disabledModules, undefined);
  assert.deepEqual(activeDefaultOff.disabledDefaults, ['fundingArb', 'dailyReport', 'replay']);
  assert.equal(isDefaultModuleDisabled(activeDefaultOff, 'fundingArb'), true);
  assert.equal(isDefaultModuleDisabled(activeDefaultOff, 'dailyReport'), true);
  assert.equal(isDefaultModuleDisabled(activeDefaultOff, 'replay'), true);
  assert.equal(isDefaultModuleDisabled(activeDefaultOff, 'tokenRegime'), false);
  // activeConfig must be idempotent when called repeatedly on already-filtered configs.
  const activeTwice = activeConfig(activeDefaultOff);
  assert.deepEqual(activeTwice.disabledDefaults, ['fundingArb', 'dailyReport', 'replay']);
  assert.equal(isDefaultModuleDisabled(activeTwice, 'fundingArb'), true);
  assert.equal(isDefaultModuleDisabled(activeTwice, 'dailyReport'), true);
  assert.equal(isDefaultModuleDisabled(activeTwice, 'replay'), true);
  assert.equal(isDefaultModuleDisabled(activeTwice, 'tokenRegime'), false);
  const summary = formatConfigSummary(defaultOff, { accountCount: 0, feishu: false, password: false, assetCount: 10 });
  assert.match(summary, /已关闭：资产账本、资金费套利、AI 日报、历史回放/);
});

test('开关计划：有配置块的模块进出 disabledModules，默认开启的功能写 false 或删掉键；没变化不算改动', () => {
  const config = { ...base, monitor: { anthropic: {} }, asset: {}, varLighter: false };
  const crossExOff = planModuleSwitch(config, { crossExKoru: false });
  assert.equal(parseServiceConfig(crossExOff.config).crossExKoru, false);
  assert.deepEqual(planModuleSwitch(crossExOff.config, { crossExKoru: true }).config, config);
  const defaultToggleStates = {
    optionsIv: 'on', fundingArb: 'on', tokenRegime: 'on', capYt: 'on', dailyReport: 'on', replay: 'on', analytics: 'on',
  };
  assert.deepEqual(stateOf(config), { oil: 'absent', options: 'absent', monitor: 'on', asset: 'on', news: 'on', varScreener: 'on', crossExKoru: 'on', ...defaultToggleStates });
  const off = planModuleSwitch(config, { asset: false, monitor: false, news: false });
  assert.deepEqual(off.config, { ...config, news: false, disabledModules: ['monitor', 'asset'] }, '按模块固定顺序写，其余键原样保留');
  assert.equal(changesText(off.changes), '关闭行情监控、资产账本、快讯与异动行情');
  assert.deepEqual(stateOf(off.config), { oil: 'absent', options: 'absent', monitor: 'off', asset: 'off', news: 'off', varScreener: 'on', crossExKoru: 'on', ...defaultToggleStates });
  assert.ok(parseServiceConfig(off.config), '写出的配置通过服务的解析');
  const back = planModuleSwitch(off.config, { monitor: true, asset: true, news: true, varScreener: false });
  assert.deepEqual(back.config, { ...config, varScreener: false });
  assert.equal(changesText(back.changes), '开启行情监控、资产账本、快讯与异动行情，关闭Var 标的筛选');
  assert.deepEqual(config, { ...base, monitor: { anthropic: {} }, asset: {}, varLighter: false }, '不改动传入的配置');
  const same = planModuleSwitch(config, { monitor: true, news: true });
  assert.deepEqual([same.changes, same.config], [[], config]);
  assert.throws(() => planModuleSwitch(config, { oil: false }), /尚未配置.*从工作台导入/);
  assert.throws(() => planModuleSwitch(config, { options: true }), /尚未配置/);

  // Switching new default-on toggleable modules off writes them into disabledModules in deterministic order and cleans the key when re-enabled.
  const toggleOff = planModuleSwitch(config, { analytics: false, fundingArb: false, dailyReport: false });
  assert.deepEqual(toggleOff.config, { ...config, disabledModules: ['fundingArb', 'dailyReport', 'analytics'] });
  assert.ok(parseServiceConfig(toggleOff.config));
  assert.equal(stateOf(toggleOff.config).fundingArb, 'off');
  assert.equal(stateOf(toggleOff.config).dailyReport, 'off');
  assert.equal(stateOf(toggleOff.config).analytics, 'off');
  assert.equal(stateOf(toggleOff.config).replay, 'on');
  const toggleBack = planModuleSwitch(toggleOff.config, { fundingArb: true, dailyReport: true, analytics: true });
  assert.deepEqual(toggleBack.config, config);

  // Legacy Ondo block + disabledModules containing 'ondo': toggling other modules yields valid config and accurate moduleStates.
  const legacy = { ...base, asset: {}, ondo: { initial: { mode: 'observe' } }, disabledModules: ['ondo', 'asset'] };
  assert.deepEqual(stateOf(legacy), { oil: 'absent', options: 'absent', monitor: 'absent', asset: 'off', news: 'on', varScreener: 'on', crossExKoru: 'on', ...defaultToggleStates });
  const toggledAsset = planModuleSwitch(legacy, { asset: true });
  assert.deepEqual(toggledAsset.config, { ...base, asset: {}, ondo: { initial: { mode: 'observe' } } });
  assert.ok(parseServiceConfig(toggledAsset.config));
  assert.deepEqual(stateOf(toggledAsset.config), { oil: 'absent', options: 'absent', monitor: 'absent', asset: 'on', news: 'on', varScreener: 'on', crossExKoru: 'on', ...defaultToggleStates });

  const legacyOnlyOndo = { ...base, ondo: {}, disabledModules: ['ondo'] };
  const toggledNews = planModuleSwitch(legacyOnlyOndo, { news: false });
  assert.deepEqual(toggledNews.config, { ...base, ondo: {}, news: false });
  assert.ok(parseServiceConfig(toggledNews.config));
  assert.deepEqual(stateOf(toggledNews.config), { oil: 'absent', options: 'absent', monitor: 'absent', asset: 'absent', news: 'off', varScreener: 'on', crossExKoru: 'on', ...defaultToggleStates });
});

test('页面请求：modules 只接受已知模块的布尔值，不能和导入内容混用', () => {
  assert.deepEqual(parseImportBody({ action: 'modules', modules: { news: false, oil: true } }), { action: 'modules', modules: { oil: true, news: false } });
  for (const modules of [undefined, {}, [], { news: 'off' }, { news: 1 }, { varLighter: false }, { mev: false }, { cexWick: false }, { crossex: false }, { nope: true }]) {
    assert.throws(() => parseImportBody({ action: 'modules', modules }), (error: unknown) => error instanceof ContractError && error.status === 400 && error.code === 'import_modules', JSON.stringify(modules));
  }
  assert.throws(() => parseImportBody({ action: 'modules', modules: { news: false }, oil: true }), /不能和导入内容一起提交/);
  assert.throws(() => parseImportBody({ action: 'modules', modules: { news: false }, monitor: true }), /不能和导入内容一起提交/);
  assert.throws(() => parseImportBody({ action: 'import', oil: true, modules: { news: false } }), /只能用于模块开关/);
  assert.throws(() => parseImportBody({ action: 'preview', modules: { news: false } }), /只能用于模块开关/);
  assert.throws(() => parseModuleSwitches(null), /modules 须为对象/);
});

test('导入助手：模块开关只改 config.json，检查后重启；检查或启动失败时原样恢复', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-module-switch-'));
  const conf = join(root, 'conf'), dir = join(root, 'import'), data = join(root, 'svc');
  for (const path of [conf, dir, data]) mkdirSync(path);
  const configFile = join(conf, 'config.json'), secretsFile = join(conf, 'secrets.json');
  const original = { secretsFile, monitor: { anthropic: {} }, asset: {} };
  writeFileSync(secretsFile, fileText({ accounts: {}, feishu: null }), { mode: 0o600 });
  writeFileSync(configFile, fileText(original), { mode: 0o600 });
  const secretsText = readFileSync(secretsFile, 'utf8');
  let healthy = true;
  const restarts: string[] = [], checks: string[] = [];
  const options = {
    // A workbench that is not there: a module switch reads nothing of it.
    dir, configFile, dataDir: data, workbenchEnv: join(root, 'no-workbench.env'), log: () => undefined,
    checkConfig: (file: string) => { checks.push(readFileSync(file, 'utf8')); return 'ok'; },
    restart: async () => { restarts.push(readFileSync(configFile, 'utf8')); return restarts.length > 1 || healthy; },
  };
  const config = () => JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  const undo = join(conf, '.import-undo.json');
  try {
    const off = submitImportRequest(dir, { action: 'modules', modules: { monitor: false, news: false } });
    assert.equal(await runImportHelper(options), 1);
    let result = readImportResult(dir)!;
    assert.deepEqual([result.id, result.action, result.phase], [off.id, 'modules', 'done']);
    assert.match(result.message, /已关闭行情监控、快讯与异动行情，服务已重启/);
    assert.deepEqual(config(), { ...original, news: false, disabledModules: ['monitor'] });
    assert.deepEqual(result.modules!.filter(item => item.state === 'off').map(item => item.key), ['monitor', 'news']);
    assert.equal(restarts.length, 1);
    assert.equal(checks[0], restarts[0], '检查与重启用的都是写好的配置');
    assert.equal(readFileSync(secretsFile, 'utf8'), secretsText, '密钥文件不动');
    assert.ok(!existsSync(undo), '结束后不留撤销记录');

    // Already as asked: nothing written, no restart.
    submitImportRequest(dir, { action: 'modules', modules: { monitor: false } });
    await runImportHelper(options);
    result = readImportResult(dir)!;
    assert.deepEqual([result.phase, restarts.length], ['done', 1]);
    assert.match(result.message, /已是目标状态，配置未改动，未重启服务/);

    // A module that was never set up: refused before anything is written.
    submitImportRequest(dir, { action: 'modules', modules: { oil: true, monitor: true } });
    await runImportHelper(options);
    result = readImportResult(dir)!;
    assert.equal(result.phase, 'failed');
    assert.match(result.message, /尚未配置.*配置未改动/);
    assert.deepEqual(config().disabledModules, ['monitor']);

    // The service does not come up with the module back on: the file goes back byte for byte and the service restarts on it.
    const before = readFileSync(configFile, 'utf8');
    healthy = false; restarts.length = 0;
    submitImportRequest(dir, { action: 'modules', modules: { monitor: true } });
    await runImportHelper(options);
    result = readImportResult(dir)!;
    assert.equal(result.phase, 'failed');
    assert.match(result.message, /没有正常启动，已恢复原配置并确认服务运行正常/);
    assert.equal(restarts.length, 2);
    assert.ok(!restarts[0]!.includes('disabledModules'), '第一次重启时模块已开启');
    assert.equal(readFileSync(configFile, 'utf8'), before, '原样恢复');
    assert.deepEqual(result.modules!.find(item => item.key === 'monitor')!.state, 'off');
    assert.ok(!existsSync(undo));

    // A config the service would refuse is put back without a restart.
    healthy = true; restarts.length = 0;
    submitImportRequest(dir, { action: 'modules', modules: { asset: false } });
    await runImportHelper({ ...options, checkConfig: () => { throw new Error('测试：检查失败'); } });
    result = readImportResult(dir)!;
    assert.match(result.message, /未通过服务检查（测试：检查失败），已恢复原配置/);
    assert.deepEqual([readFileSync(configFile, 'utf8'), restarts.length, existsSync(undo)], [before, 0, false]);
    assert.equal(readFileSync(secretsFile, 'utf8'), secretsText);

    // Stopped between the write and the answer (the restart never returns): the record the helper itself wrote puts
    // the config back on the next start, the key file stays, and the answer speaks of the switch, not of an import.
    const cut = submitImportRequest(dir, { action: 'modules', modules: { asset: false } });
    let left = '';
    await runImportHelper({ ...options, restart: async () => { left = readFileSync(undo, 'utf8'); throw new Error('测试：助手被中断'); } }).catch(() => undefined);
    const record = JSON.parse(left) as { kind: string; text: { config: string; secrets: string } };
    assert.deepEqual([record.kind, record.text.config, record.text.secrets], ['modules', before, secretsText], '记录里是两个文件的原文');
    assert.ok(existsSync(undo), '中断后撤销记录还在');
    assert.deepEqual(config().disabledModules, ['monitor', 'asset'], '中断时配置已写入');
    restarts.length = 0;
    await runImportHelper(options);
    assert.deepEqual([readFileSync(configFile, 'utf8'), readFileSync(secretsFile, 'utf8'), existsSync(undo), restarts.length], [before, secretsText, false, 1]);
    result = readImportResult(dir)!;
    assert.deepEqual([result.id, result.action, result.phase], [cut.id, 'modules', 'failed']);
    assert.match(result.message, /上一次模块开关修改被中断，已恢复修改前的配置/);
    assert.doesNotMatch(result.message, /资产账本|导入/);
  } finally { rmSync(root, { recursive: true, force: true }); }});

test('服务受理前：关闭正忙的模块被拒绝并说明原因；开启、已关闭的模块和其他请求不查', () => {
  const states = moduleStates({ ...base, oil: {}, options: {}, asset: {}, disabledModules: ['options'] });
  const calls: string[] = [];
  const probes = {
    oil: () => { calls.push('oil'); return ['有 2 个未结束的执行任务', '有 1 条原生跨所套利规则未结束']; },
    options: () => { calls.push('options'); return ['不该被问到']; },
  };
  const refused = (body: unknown, code: string, pattern: RegExp, customProbes: Parameters<typeof guardModuleSwitch>[2] = probes) => assert.throws(() => guardModuleSwitch(body, states, customProbes), (error: unknown) => error instanceof ContractError && error.status === 409 && error.code === code && pattern.test(error.message));
  refused({ action: 'modules', modules: { oil: false } }, 'module_busy', /执行账户.*有 2 个未结束的执行任务；有 1 条原生跨所套利规则未结束/);
  // A probe that cannot read is not taken for idle.
  refused({ action: 'modules', modules: { asset: false } }, 'module_busy', /资产账本：无法确认是否有在途操作（读不到）/, {
    ...probes,
    asset: () => { calls.push('asset'); throw new Error('读不到'); },
  });
  refused({ action: 'modules', modules: { monitor: true } }, 'module_absent', /行情监控尚未配置/);
  calls.length = 0;
  // Switching on, switching off what is already off, and modules without a probe pass.
  guardModuleSwitch({ action: 'modules', modules: { oil: true, options: false, asset: false, news: false } }, states, probes);
  guardModuleSwitch({ action: 'preview' }, states, probes);
  guardModuleSwitch({ action: 'import', oil: true }, states, probes);
  assert.deepEqual(calls, []);
  guardModuleSwitch({ action: 'modules', modules: { oil: false } }, states, { oil: () => [] });
  assert.throws(() => guardModuleSwitch({ action: 'modules', modules: { nope: false } }, states, probes), (error: unknown) => error instanceof ContractError && error.status === 400);
});

test('页面：每行的请求被服务端照单接受，确认文案写明影响与重启；未配置的模块没有请求', () => {
  const rows: ModuleState[] = moduleStates({ ...base, oil: {}, asset: {}, disabledModules: ['asset'], news: false });
  assert.deepEqual(Object.keys(SWITCH_EFFECTS).sort(), rows.map(item => item.key).sort(), '页面与服务端的模块清单一致');
  const oil = rows.find(item => item.key === 'oil')!, asset = rows.find(item => item.key === 'asset')!, optionsRow = rows.find(item => item.key === 'options')!;
  assert.deepEqual(parseImportBody(switchBody(oil)), { action: 'modules', modules: { oil: false } });
  assert.deepEqual(parseImportBody(switchBody(asset)), { action: 'modules', modules: { asset: true } });
  assert.equal(switchBody(optionsRow), null);
  const off = switchConfirm(oil), on = switchConfirm(asset);
  assert.equal(off.danger, true);
  assert.match(off.text, /持仓与挂单不会被平掉或撤销.*配置与密钥保留.*重启/);
  assert.equal(on.danger, false);
  assert.match(on.text, /沿用关闭前保留的配置与密钥.*启动失败时自动恢复为关闭/);
});

test('执行账户探测：待人工处理且仍占着合约锁的任务算未结束，确认后不算', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY, status TEXT NOT NULL); CREATE TABLE locks(resource TEXT PRIMARY KEY, job_id TEXT NOT NULL)");
  db.exec("INSERT INTO jobs VALUES ('a', 'attention'), ('b', 'attention'), ('c', 'completed'), ('d', 'running')");
  assert.equal(heldAttentionJobs(db), 0);
  // Two locks of one job count once; a running job's locks are the unfinished count's business.
  db.exec("INSERT INTO locks VALUES ('binance:CL', 'a'), ('binance:BZ', 'a'), ('bybit:CL', 'd')");
  assert.equal(heldAttentionJobs(db), 1);
  db.exec("INSERT INTO locks VALUES ('okx:CL', 'b')");
  assert.equal(heldAttentionJobs(db), 2);
  db.exec("DELETE FROM locks WHERE job_id = 'a'");
  assert.equal(heldAttentionJobs(db), 1);
  db.close();
});
