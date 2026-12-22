// What an upgraded server keeps of the retired ASTER pairs (docs/pair-removal.md 第 2、7 节): config.json's `pairs` block
// and `budget.adlReserve` are silently accepted and ignored (kept for a rollback), the pair accounts' keys stay in
// secrets.json, and a config without any module starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../src/contracts.ts';
import { IP_CEILING } from '../src/aster/client.ts';
import { DEFAULT_ASTER_LIMIT_PER_MINUTE, activeConfig, formatConfigSummary, loadServiceConfig, loadServiceSecrets, parseServiceConfig, parseServiceSecrets } from '../src/service/config.ts';
import { ALERT_CATEGORIES, openAlertSettings, type AlertGroup } from '../src/service/feishu-alerts.ts';
import { LONG, MAIN, OTHER_WALLETS, SHORT } from './aster-fake.ts';
import { KEY, SECRET } from './live-fake-binance.ts';

const secretsFile = '/etc/tp/secrets.json';
const PAIRS = [
  { id: 'p1', main: 'main', long: 'a', short: 'b', transfer: { threshold: '1000', checkIntervalMs: 5_000 }, adl: { autoReduce: true } },
  { id: 'p2', main: 'main', long: 'c', short: 'd' },
];
const OIL = { notionalLimits: { perJob: '200', openPer24h: '1000' }, accounts: [{ venue: 'binance', accountId: '123456789', accountMode: 'standard', credentialVersion: 1 }] };
const pairSecrets = { main: MAIN, a: LONG, b: SHORT };
const binance = { apiKey: KEY, apiSecret: SECRET };
const reads = (secrets: unknown) => () => JSON.stringify(secrets);

test('旧版完整配置照常解析：pairs 与 budget.adlReserve 静默忽略，其余模块不受影响', () => {
  const legacy = {
    secretsFile, port: 4720, budget: { limitPerMinute: 1500, adlReserve: 200 }, summary: { intervalMinutes: 60 },
    pairs: PAIRS, oil: OIL, monitor: { anthropic: {} }, asset: {},
  };
  const config = parseServiceConfig(legacy);
  assert.deepEqual(config.budget, { limitPerMinute: 1500 }, 'limitPerMinute 照常生效，adlReserve 不进入额度');
  assert.equal(Object.hasOwn(config, 'pairs'), false, '解析结果里没有 pairs');
  assert.equal(Object.hasOwn(config, 'retiredPairs'), false);
  assert.equal(Object.hasOwn(config, 'retiredAdlReserve'), false);
  assert.equal(config.oil!.accounts[0]!.venue, 'binance');
  assert.ok(config.monitor?.anthropic);
  assert.deepEqual(config.asset, {});
  assert.deepEqual(config.summary, { intervalMinutes: 60 });
  assert.deepEqual(parseServiceConfig({ secretsFile, budget: { adlReserve: 200 } }).budget, { limitPerMinute: DEFAULT_ASTER_LIMIT_PER_MINUTE });
  // The retired `pairs` block is no longer validated (a rollback target does that).
  assert.deepEqual(Object.keys(parseServiceConfig({ secretsFile, pairs: [{ id: 'x', main: 'bad name', long: 'ok', short: 5 }, null, 'text', []] })).sort(), ['budget', 'host', 'port', 'secretsFile']);
  assert.deepEqual(Object.keys(parseServiceConfig({ secretsFile, pairs: {} })).sort(), ['budget', 'host', 'port', 'secretsFile']);
  // The other keys keep their checks.
  assert.throws(() => parseServiceConfig({ ...legacy, extra: 1 }), /不支持的字段/);
  assert.throws(() => parseServiceConfig({ ...legacy, budget: { limitPerMinute: 1500, adlReserve: 200, idle: 1 } }), /不支持的字段/);
});

test('只有 pairs、没有任何模块的旧配置可以启动；密钥文件里的配对账户照常载入、原样保留', () => {
  const config = parseServiceConfig({ secretsFile, pairs: PAIRS.slice(0, 1) });
  assert.deepEqual([config.oil, config.options, config.monitor, config.asset, config.mev], [undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(activeConfig(config), config);
  const secrets = loadServiceSecrets(config, reads({ accounts: pairSecrets, feishu: null }));
  assert.deepEqual([...secrets.accounts.keys()], ['main', 'a', 'b']);
  assert.equal(secrets.accounts.get('a')!.user, LONG.user);
  // No pair account is required any more: a key file without them loads too.
  assert.equal(loadServiceSecrets(config, reads({ accounts: {} })).accounts.size, 0);
  // With oil next to the retired pairs, the pair accounts and the exchange keys load together.
  const withOil = parseServiceConfig({ secretsFile, pairs: PAIRS, oil: OIL });
  const both = loadServiceSecrets(withOil, reads({ accounts: pairSecrets, binance }));
  assert.deepEqual([both.accounts.size, both.exchanges?.get('binance')], [3, binance]);
});

test('空配置（只有 secretsFile）可以启动：没有模块，也没有多余字段', () => {
  const config = parseServiceConfig({ secretsFile });
  assert.equal(config.port, 4720);
  assert.deepEqual(config.budget, { limitPerMinute: 1200 });
  assert.deepEqual(Object.keys(config).sort(), ['budget', 'host', 'port', 'secretsFile']);
  assert.equal(loadServiceSecrets(config, reads({ accounts: {} })).accounts.size, 0);
  assert.throws(() => parseServiceConfig({}), /secretsFile/);
  assert.throws(() => parseServiceConfig({ secretsFile: 'relative.json' }), /绝对路径/);
});

test('budget.limitPerMinute 默认 1200，须为 100 至 IP 上限的整数', () => {
  assert.equal(DEFAULT_ASTER_LIMIT_PER_MINUTE, 1200);
  assert.deepEqual(parseServiceConfig({ secretsFile, budget: {} }).budget, { limitPerMinute: 1200 });
  for (const limitPerMinute of [100, 1200, IP_CEILING]) assert.deepEqual(parseServiceConfig({ secretsFile, budget: { limitPerMinute } }).budget, { limitPerMinute });
  for (const limitPerMinute of [99, IP_CEILING + 1, 0, -1, 1200.5, '1200', null]) {
    assert.throws(() => parseServiceConfig({ secretsFile, budget: { limitPerMinute } }), /每分钟请求权重上限须为 100 至 \d+ 的整数/, String(limitPerMinute));
  }
  assert.throws(() => parseServiceConfig({ secretsFile, budget: { limitPerMinute: 99, adlReserve: 0 } }), /每分钟请求权重上限/, '旧字段不放宽上限的检查');
});

test('旧版 asterWick、cexWick、disabledModules 与对应旧密钥宽容接受并忽略，不影响新服务启动', () => {
  const legacyWick = parseServiceConfig({
    secretsFile,
    oil: OIL,
    asterWick: { asterAccount: 'wick', binanceSource: 'dedicated', anythingElse: true },
    cexWick: { gate: { source: 'dedicated', accountId: 'g-1' }, bitget: { source: 'platform' }, binanceSource: 'oil', extraLegacyField: 123 },
    disabledModules: ['asterWick', 'aster-wick', 'cexWick', 'cex-wick'],
  });
  assert.equal(legacyWick.disabledModules, undefined);
  assert.equal(Object.hasOwn(legacyWick, 'asterWick'), false);
  assert.equal(Object.hasOwn(legacyWick, 'cexWick'), false);
  assert.equal(Object.hasOwn(legacyWick, 'retiredAsterWick'), false);

  const secretsWithLegacy = loadServiceSecrets(legacyWick, reads({
    accounts: { main: MAIN },
    binance,
    asterWickBinance: { apiKey: KEY, apiSecret: SECRET },
    cexWickBinance: { apiKey: KEY, apiSecret: SECRET },
    cexWickGate: { apiKey: KEY, apiSecret: SECRET },
    cexWickBitget: { apiKey: KEY, apiSecret: SECRET, passphrase: 'p' },
  }));
  assert.equal(secretsWithLegacy.accounts.size, 1);
  assert.deepEqual(secretsWithLegacy.exchanges?.get('binance'), binance);

  // 即使只有旧 cexWick 配置块且没有任何有效模块，旧服务器升级后仍可正常启动
  const onlyLegacyCex = parseServiceConfig({
    secretsFile,
    cexWick: { gate: { source: 'dedicated' }, badNested: [null, 'ignored'] },
  });
  assert.deepEqual(Object.keys(onlyLegacyCex).sort(), ['budget', 'host', 'port', 'secretsFile']);
});

test('旧版 notify.sqlite 里已下线配对告警类别的开关行：读时忽略、原样保留，不能再保存', () => {
  const retired = ['transfer-fault', 'transfer-audit', 'margin', 'adl-fault', 'adl-done', 'unwind-fault', 'unwind-progress'];
  assert.deepEqual(ALERT_CATEGORIES.filter(item => retired.includes(item.id)), [], '这些类别已不在清单里');
  const dir = mkdtempSync(join(tmpdir(), 'tp-retired-alerts-'));
  const file = join(dir, 'notify.sqlite');
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE alert_switches (category TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
      const insert = db.prepare('INSERT INTO alert_switches (category, enabled, updated_at) VALUES (?, 0, 1)');
      for (const category of [...retired, 'service-lifecycle']) insert.run(category);
    } finally { db.close(); }
    const lines: string[] = [];
    const settings = openAlertSettings(file, { robot: true, groups: () => new Set<AlertGroup>(['system']), log: line => lines.push(line) });
    try {
      const view = settings.view();
      assert.deepEqual([view.available, view.error, lines], [true, null, []]);
      assert.deepEqual(view.groups.map(group => group.id), ['system']);
      assert.ok(!view.groups.some(group => group.categories.some(item => retired.includes(item.id))));
      assert.equal(settings.enabled('service-lifecycle'), false, '仍认识的类别照常读出');
      assert.equal(settings.enabled('service-fault'), true);
      assert.throws(() => settings.save({ category: 'margin', enabled: true }), (error: unknown) => error instanceof ContractError && error.code === 'alert_category');
    } finally { settings.close(); }
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      const kept = (after.prepare('SELECT category FROM alert_switches ORDER BY category').all() as { category: string }[]).map(row => row.category);
      assert.deepEqual(kept, [...retired, 'service-lifecycle'].sort(), '旧行保留，供回退到旧版本');
    } finally { after.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('formatConfigSummary：精简单行摘要，不含模块细项与已下线提示，全开也远低于 300 字截断线', () => {
  const empty = parseServiceConfig({ secretsFile });
  assert.equal(
    formatConfigSummary(empty, { accountCount: 0, feishu: false, password: false, assetCount: 144 }),
    '配置有效：0 个账户，端口 4720，飞书未配置，监听 127.0.0.1，登录密码未设置，页面 144 个文件',
  );

  const full = parseServiceConfig({
    secretsFile,
    host: '2001:db8::1',
    pairs: PAIRS,
    budget: { limitPerMinute: 1200, adlReserve: 200 },
    asterWick: { asterAccount: 'wick' },
    oil: OIL,
    options: { accountId: '12345678', limits: { maxRiskUsd: 25_000, maxMarginUsd: 25_000 } },
    monitor: { anthropic: {}, oil: {}, goldoil: {}, hynix: {}, perpetual: {} },
    asset: {},
    cexWick: { gate: { source: 'dedicated', accountId: 'g-1' }, binanceSource: 'oil' },
    mev: { mode: 'remote', url: 'https://100.64.0.9:4735', workerId: 'node-1' },
    watch: { url: 'http://203.0.113.9:8792/heartbeat' },
    varLighter: 'external',
    disabledModules: ['monitor', 'asset'],
  });
  assert.equal(full.varLighter, false);
  const line = formatConfigSummary(full, { accountCount: 3, feishu: true, password: true, assetCount: 144 });
  assert.equal(
    line,
    '配置有效：3 个账户，端口 4720，飞书已配置，监听 127.0.0.1 与 [2001:db8::1]，登录密码已设置，页面 144 个文件，模块：原油、期权、MEV、巡检心跳，DEX 已关闭，已关闭：行情监控、资产账本',
  );
  assert.ok(line.length < 200, `摘要长度 ${line.length} 应远低于 update-helper 300 字符上限`);
  assert.doesNotMatch(line, /ASTER 配对已下线|流通股|凭据版本|最大亏损上限/);

  const dexOff = parseServiceConfig({ secretsFile, varLighter: false });
  assert.match(formatConfigSummary(dexOff, { accountCount: 0, feishu: false, password: false, assetCount: 10 }), /，DEX 已关闭$/);
});

test('loadServiceConfig：仅放行 install.sh --set-password 预检目录 .password-check.*/config.json -> ../config.json 软链，其余软链保持 O_NOFOLLOW 拒绝', { skip: process.platform !== 'linux' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-password-check-cfg-'));
  try {
    const realConfig = join(dir, 'config.json');
    const otherConfig = join(dir, 'other.json');
    const payload = JSON.stringify({ secretsFile, port: 4721 });
    writeFileSync(realConfig, payload, { mode: 0o600 });
    chmodSync(realConfig, 0o600);
    writeFileSync(otherConfig, JSON.stringify({ secretsFile, port: 4722 }), { mode: 0o600 });
    chmodSync(otherConfig, 0o600);

    // 1) 合法预检目录 <confDir>/.password-check.<id>/config.json -> ../config.json：解析至父目录真实文件并走 readPrivateFile (O_NOFOLLOW)
    const stageOk = join(dir, '.password-check.Ab12Cd34');
    mkdirSync(stageOk, { mode: 0o750 });
    const stageOkConfig = join(stageOk, 'config.json');
    symlinkSync('../config.json', stageOkConfig);
    const loaded = loadServiceConfig(stageOkConfig);
    assert.equal(loaded.port, 4721);
    assert.equal(loaded.secretsFile, secretsFile);

    // 2) 目标不是精确 '../config.json'（例如 '../other.json' 或绝对路径）：保持原路径并被 O_NOFOLLOW 拒绝 (ELOOP)
    const stageOther = join(dir, '.password-check.Other001');
    mkdirSync(stageOther, { mode: 0o750 });
    const stageOtherConfig = join(stageOther, 'config.json');
    symlinkSync('../other.json', stageOtherConfig);
    assert.throws(() => loadServiceConfig(stageOtherConfig), /服务配置文件无法打开：ELOOP/);

    const stageAbs = join(dir, '.password-check.Abs00001');
    mkdirSync(stageAbs, { mode: 0o750 });
    const stageAbsConfig = join(stageAbs, 'config.json');
    symlinkSync(realConfig, stageAbsConfig);
    assert.throws(() => loadServiceConfig(stageAbsConfig), /服务配置文件无法打开：ELOOP/);

    // 3) 非 .password-check.* 目录下的 ../config.json 软链：拒绝 (ELOOP)
    const nonStage = join(dir, 'custom-stage');
    mkdirSync(nonStage, { mode: 0o750 });
    const nonStageConfig = join(nonStage, 'config.json');
    symlinkSync('../config.json', nonStageConfig);
    assert.throws(() => loadServiceConfig(nonStageConfig), /服务配置文件无法打开：ELOOP/);

    // 4) .password-check.* 目录本身是符号链接：拒绝 (ELOOP)
    const stageSymDir = join(dir, '.password-check.SymDir01');
    symlinkSync(stageOk, stageSymDir);
    assert.throws(() => loadServiceConfig(join(stageSymDir, 'config.json')), /服务配置文件无法打开：ELOOP/);

    // 5) 父目录 config.json 本身也是符号链接：解析一层后仍被 readPrivateFile 的 O_NOFOLLOW 拒绝 (ELOOP)
    const nested = join(dir, 'nested');
    mkdirSync(nested, { mode: 0o750 });
    symlinkSync(realConfig, join(nested, 'config.json'));
    const nestedStage = join(nested, '.password-check.Chain001');
    mkdirSync(nestedStage, { mode: 0o750 });
    const nestedStageConfig = join(nestedStage, 'config.json');
    symlinkSync('../config.json', nestedStageConfig);
    assert.throws(() => loadServiceConfig(nestedStageConfig), /服务配置文件无法打开：ELOOP/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
