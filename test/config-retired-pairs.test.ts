// What an upgraded server keeps of the retired ASTER pairs (docs/pair-removal.md 第 2、7 节): config.json's `pairs` block
// and `budget.adlReserve` are accepted and ignored (kept for a rollback), the pair accounts' keys stay in secrets.json,
// a config without any module starts, and Aster 接针 may not take a pair account or share its signer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../src/contracts.ts';
import { IP_CEILING } from '../src/aster/client.ts';
import { DEFAULT_ASTER_LIMIT_PER_MINUTE, activeConfig, assertDistinctSigners, loadServiceSecrets, parseServiceConfig, parseServiceSecrets, retiredNotes } from '../src/service/config.ts';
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

test('旧版完整配置照常解析：pairs 与 budget.adlReserve 被忽略并记下配对个数与账户，其余模块不受影响', () => {
  const legacy = {
    secretsFile, port: 4720, budget: { limitPerMinute: 1500, adlReserve: 200 }, summary: { intervalMinutes: 60 },
    pairs: PAIRS, oil: OIL, monitor: { anthropic: {} }, asset: {},
  };
  const config = parseServiceConfig(legacy);
  assert.deepEqual(config.budget, { limitPerMinute: 1500 }, 'limitPerMinute 照常生效，adlReserve 不进入额度');
  assert.deepEqual(config.retiredPairs, { count: 2, accounts: ['main', 'a', 'b', 'c', 'd'] });
  assert.equal(config.retiredAdlReserve, true);
  assert.equal(Object.hasOwn(config, 'pairs'), false, '解析结果里没有 pairs');
  assert.equal(config.oil!.accounts[0]!.venue, 'binance');
  assert.ok(config.monitor?.anthropic);
  assert.deepEqual(config.asset, {});
  assert.deepEqual(config.summary, { intervalMinutes: 60 });
  assert.deepEqual(retiredNotes(config), [
    'ASTER 配对已下线，config.json 的 pairs（2 个）不再生效，保留供回退到旧版本',
    'ASTER 配对已下线，budget.adlReserve 已不起作用',
  ]);
  // Each note on its own: only the one that applies.
  assert.deepEqual(retiredNotes(parseServiceConfig({ secretsFile, pairs: [] })), ['ASTER 配对已下线，config.json 的 pairs（0 个）不再生效，保留供回退到旧版本']);
  assert.deepEqual(retiredNotes(parseServiceConfig({ secretsFile, budget: { adlReserve: 200 } })), ['ASTER 配对已下线，budget.adlReserve 已不起作用']);
  assert.deepEqual(parseServiceConfig({ secretsFile, budget: { adlReserve: 200 } }).budget, { limitPerMinute: DEFAULT_ASTER_LIMIT_PER_MINUTE });
  // The block is no longer validated (a rollback target does that): only well-formed account names are kept, once each.
  const loose = parseServiceConfig({ secretsFile, pairs: [{ id: 'x', main: 'bad name', long: 'ok', short: 5 }, null, 'text', [], { main: 'ok', long: 'a', short: 'a' }] });
  assert.deepEqual(loose.retiredPairs, { count: 5, accounts: ['ok', 'a'] });
  assert.deepEqual(parseServiceConfig({ secretsFile, pairs: {} }).retiredPairs, { count: 0, accounts: [] });
  // The other keys keep their checks.
  assert.throws(() => parseServiceConfig({ ...legacy, extra: 1 }), /不支持的字段/);
  assert.throws(() => parseServiceConfig({ ...legacy, budget: { limitPerMinute: 1500, adlReserve: 200, idle: 1 } }), /不支持的字段/);
});

test('只有 pairs、没有任何模块的旧配置可以启动；密钥文件里的配对账户照常载入、原样保留', () => {
  const config = parseServiceConfig({ secretsFile, pairs: PAIRS.slice(0, 1) });
  assert.deepEqual([config.oil, config.options, config.monitor, config.asset, config.asterWick, config.mev], [undefined, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual(config.retiredPairs, { count: 1, accounts: ['main', 'a', 'b'] });
  assert.deepEqual(activeConfig(config).retiredPairs, config.retiredPairs);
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

test('空配置（只有 secretsFile）可以启动：没有模块、没有已下线的配对，也没有提示', () => {
  const config = parseServiceConfig({ secretsFile });
  assert.equal(config.port, 4720);
  assert.deepEqual(config.budget, { limitPerMinute: 1200 });
  assert.equal(config.retiredPairs, undefined);
  assert.equal(config.retiredAdlReserve, undefined);
  assert.deepEqual(retiredNotes(config), []);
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

test('Aster 接针不能用已下线配对的账户；配对不在配置里时同名账户可用', () => {
  const wick = (asterAccount: string, extra: Record<string, unknown> = {}) => ({ secretsFile, oil: OIL, asterWick: { asterAccount }, ...extra });
  for (const name of ['main', 'a', 'b', 'd']) {
    assert.throws(() => parseServiceConfig(wick(name, { pairs: PAIRS })), new RegExp(`asterWick\\.asterAccount（${name}）是已下线 ASTER 配对的账户`), name);
  }
  assert.equal(parseServiceConfig(wick('wick', { pairs: PAIRS })).asterWick?.asterAccount, 'wick');
  assert.equal(parseServiceConfig(wick('a')).asterWick?.asterAccount, 'a', '没有 pairs 块时不保留这些名字');
  // A name the retired block could not use is not reserved either.
  assert.equal(parseServiceConfig(wick('ok', { pairs: [{ main: 'bad name', long: 'x', short: 'y' }] })).asterWick?.asterAccount, 'ok');
});

test('Aster 接针的 signer 不能与已下线配对账户的 signer 相同；密钥文件里没有的配对账户跳过', () => {
  const config = parseServiceConfig({ secretsFile, pairs: PAIRS, oil: OIL, asterWick: { asterAccount: 'wick' } });
  const own = OTHER_WALLETS.main;
  const shared = { user: own.user, signer: LONG.signer, privateKey: LONG.privateKey };
  // A dedicated API wallet: loads with the pair accounts still in the file.
  const loaded = loadServiceSecrets(config, reads({ accounts: { ...pairSecrets, wick: own }, binance }));
  assert.deepEqual([...loaded.accounts.keys()].sort(), ['a', 'b', 'main', 'wick']);
  // The wick's API wallet also signs for pair account a: refused, naming both accounts and no key.
  assert.throws(() => loadServiceSecrets(config, reads({ accounts: { ...pairSecrets, wick: shared }, binance })),
    (error: unknown) => error instanceof Error && /^密钥文件无效：Aster 接针专用账户 wick 与已下线配对的账户 a 使用同一个 signer/.test(error.message) && !error.message.includes(LONG.privateKey.slice(2, 12)));
  const parsed = parseServiceSecrets({ accounts: { ...pairSecrets, wick: shared } }, ['wick']);
  assert.throws(() => assertDistinctSigners(config, parsed), /wick 与已下线配对的账户 a 使用同一个 signer/);
  // Pair accounts without keys are skipped; so is the check without a retired block or without the wick.
  assertDistinctSigners(config, parseServiceSecrets({ accounts: { wick: shared } }, ['wick']));
  assertDistinctSigners(parseServiceConfig({ secretsFile, oil: OIL, asterWick: { asterAccount: 'wick' } }), parsed);
  assertDistinctSigners(parseServiceConfig({ secretsFile, pairs: PAIRS }), parsed);
  assert.equal(loadServiceSecrets(config, reads({ accounts: { wick: shared }, binance })).accounts.size, 1);
  // The wick's own account is the only Aster one required.
  assert.throws(() => loadServiceSecrets(config, reads({ accounts: pairSecrets, binance })), /缺少账户 wick 的密钥/);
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
