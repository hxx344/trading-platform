import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { createReadTokens } from '../src/read-token.ts';
import { createRollbackPreviewView, evaluateRollback, readLiveKeysShape, readRollbackFacts, scalpTrailShape } from '../src/service/rollback-preview.ts';
import { compareVersions } from '../src/service/update-handoff.ts';
import { CONFIG_KEY_SINCE, DEX_EXTERNAL_IN, EXDIV_ARB_IN, EXDIV_BITGET_KORU_IN, EXDIV_OKX_KORU_IN, PAIRS_RETIRED_IN, ROLLBACK_DATA_FILES, ROLLBACK_KNOWN_RELEASES, ROLLBACK_KNOWN_RELEASES_THROUGH, ROLLBACK_RULES, ROLLBACK_RULES_REVIEWED_THROUGH, ROLLBACK_UNPUBLISHED_TAGS, SECURITY_HARDENING_IN, type RollbackFacts } from '../src/service/rollback-rules.ts';
import { operationsHttp } from '../src/http-operations.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import type { RollbackPreviewReport } from '../src/service/rollback-preview-types.ts';

const emptyFiles = () => Object.fromEntries(ROLLBACK_DATA_FILES.map(name => [name, false]));
const facts = (extra: Partial<RollbackFacts> = {}): RollbackFacts => ({
  config: {}, secretKeys: [], dataFiles: emptyFiles(), liveKeys: 'absent', scalp: { trailPairs: 0, trailPositions: 0 }, nativeConfigured: false, ...extra,
});
const report = (current: string, target: string, state = facts()): RollbackPreviewReport => {
  const answer = evaluateRollback({ current, target, facts: state, now: 123 });
  assert.equal(answer.supported, true);
  return answer as RollbackPreviewReport;
};
const item = (answer: RollbackPreviewReport, id: string) => {
  const found = answer.items.find(row => row.id === id);
  assert.ok(found, id);
  return found;
};

const PRIVATE_KEY = `0x${'11'.repeat(32)}`;
const ADDRESS = `0x${'ab'.repeat(20)}`;
const TOKEN = `tpr_${'Z'.repeat(43)}`;
const WEBHOOK_SECRET = `whk_${'7'.repeat(32)}`;
const SENSITIVE = [PRIVATE_KEY, ADDRESS, TOKEN, WEBHOOK_SECRET];

function writeJson(path: string, value: unknown): void { writeFileSync(path, JSON.stringify(value, null, 2)); }
function fixtureFiles() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-rollback-preview-'));
  const configPath = join(dir, 'config.json'), secretsPath = join(dir, 'secrets.json'), liveKeysFile = join(dir, 'live-keys.json');
  writeJson(configPath, {
    secretsFile: secretsPath, pairs: [{ main: PRIVATE_KEY, long: ADDRESS, note: TOKEN }],
    asterWick: { enabled: true }, disabledModules: ['asset'], news: {}, monitor: { goldoil: {} }, oil: {},
  });
  writeJson(secretsPath, { asterWickBinance: PRIVATE_KEY, okx: { apiKey: TOKEN }, feishu: { webhook: WEBHOOK_SECRET } });
  writeJson(liveKeysFile, { entropy_scalp: { address: ADDRESS, privateKey: PRIVATE_KEY, master: ADDRESS }, other: { token: TOKEN } });
  writeFileSync(join(dir, 'executor.sqlite'), Buffer.from([0, 1, 2, 3, 254, 255]));
  return { dir, configPath, secretsPath, liveKeysFile, database: join(dir, 'executor.sqlite') };
}
function bytes(paths: readonly string[]): Buffer[] { return paths.map(path => readFileSync(path)); }
function assertNoSecrets(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const secret of SENSITIVE) assert.equal(serialized.includes(secret), false, `应答泄露了夹具秘密：${secret.slice(0, 12)}…`);
}

test('回退预览：有 master 判阻塞，无 master 判兼容，读不到或结构异常判未知', () => {
  const withMaster = report('v0.165.0', 'v0.164.0', facts({ liveKeys: { scalp: true, scalpMaster: true } }));
  assert.equal(withMaster.items.length, 1);
  assert.equal(item(withMaster, 'scalp-subaccount-master').verdict, 'blocking');
  assert.match(item(withMaster, 'scalp-subaccount-master').steps.join('\n'), /移除整项 Entropy 剥头皮凭据/);
  assert.equal(withMaster.overall, 'blocking');
  for (const liveKeys of [{ scalp: true, scalpMaster: false }, { scalp: false, scalpMaster: false }, 'absent'] as const) {
    const answer = report('v0.165.0', 'v0.164.0', facts({ liveKeys }));
    assert.equal(item(answer, 'scalp-subaccount-master').verdict, 'compatible');
    assert.equal(answer.overall, 'compatible');
  }
  const unknown = report('v0.165.0', 'v0.164.0', facts({ liveKeys: null }));
  assert.equal(item(unknown, 'scalp-subaccount-master').verdict, 'unknown');
  assert.match(item(unknown, 'scalp-subaccount-master').steps.join('\n'), /人工核对/);
});

test('回退预览：trail 配对或在途持仓判阻塞，未使用判兼容，DEX 视图不可读判未知', () => {
  for (const scalp of [{ trailPairs: 1, trailPositions: 0 }, { trailPairs: 0, trailPositions: 2 }]) {
    const answer = report('v0.175.0', 'v0.173.0', facts({ scalp }));
    assert.equal(answer.items.length, 1);
    assert.equal(item(answer, 'trail-exit').verdict, 'blocking');
  }
  const clean = report('v0.175.0', 'v0.173.0');
  assert.equal(item(clean, 'trail-exit').verdict, 'compatible');
  const unknown = report('v0.175.0', 'v0.173.0', facts({ scalp: null }));
  assert.equal(item(unknown, 'trail-exit').verdict, 'unknown');
  const disabled = report('v0.175.0', 'v0.173.0', facts({ config: { varLighter: false }, scalp: null, liveKeys: null }));
  assert.equal(item(disabled, 'trail-exit').verdict, 'compatible');
});

test('回退预览：单级与跨级都覆盖每条跨过的约束，无迁移相邻边界报兼容', () => {
  const adjacent = report('v0.73.0', 'v0.72.1');
  assert.equal(adjacent.overall, 'compatible');
  assert.deepEqual(adjacent.items, []);
  assert.equal(adjacent.counts.compatible, 0);

  const crossed = report('v0.75.0', 'v0.71.0', facts({ config: { news: {}, monitor: { goldoil: {} }, oil: {} } }));
  assert.deepEqual(crossed.items.map(row => row.id), ['sessions-format', 'goldoil-config', 'goldoil-jobs', 'news-config']);
  assert.equal(item(crossed, 'sessions-format').verdict, 'manual');
  assert.equal(item(crossed, 'goldoil-config').verdict, 'blocking');
  assert.equal(item(crossed, 'goldoil-jobs').verdict, 'unknown');
  assert.equal(item(crossed, 'news-config').verdict, 'blocking');
  assert.equal(crossed.overall, 'blocking');

  const compatible = report('v0.62.0', 'v0.60.0');
  assert.deepEqual(compatible.items.map(row => [row.id, row.verdict]), [['ondo-ws', 'compatible']]);
  assert.equal(compatible.overall, 'compatible');
});

test('回退预览：非法、相同、更新、过早与未发布版本明确不支持，未核对的新当前版本判未知', () => {
  for (const target of ['garbage', 'v0.202.0', 'v0.203.0', 'v0.2.0', 'v0.201.99']) {
    const answer = evaluateRollback({ current: 'v0.202.0', target, facts: facts() });
    assert.equal(answer.supported, false, target);
    assert.ok(!answer.supported && answer.reason.length > 0);
  }
  assert.equal(evaluateRollback({ current: '', target: 'v0.164.0', facts: facts() }).supported, false);
  const unreviewed = report('v0.211.0', 'v0.210.0');
  assert.equal(unreviewed.items.length, 1);
  assert.equal(item(unreviewed, 'unreviewed-range').verdict, 'unknown');
  assert.equal(unreviewed.overall, 'unknown');
});

test('回退预览：配置或密钥状态读不到时不能猜兼容，条件异常也判未知', () => {
  const answer = report('v0.180.0', 'v0.179.0', facts({ config: null, secretKeys: null }));
  assert.equal(answer.items.length, 1);
  assert.equal(item(answer, 'aster-wick-config').verdict, 'unknown');
  assert.equal(answer.overall, 'unknown');
  const thrown = evaluateRollback({ current: 'v0.180.0', target: 'v0.179.0', facts: facts(), rules: [{
    id: 'broken', before: 'v0.180.0', title: '坏条件', detail: '测试', verdict: 'blocking', steps: [],
    when: () => { throw new Error(PRIVATE_KEY); }, sources: [],
  }] });
  assert.ok(thrown.supported);
  assert.equal(thrown.supported && thrown.items[0]?.verdict, 'unknown');
  assertNoSecrets(thrown);
});

test('回退预览：只读取字段名和存在性，配置、密钥、凭据与数据库字节不变且应答不泄密', async () => {
  const f = fixtureFiles();
  try {
    const paths = [f.configPath, f.secretsPath, f.liveKeysFile, f.database], before = bytes(paths);
    assert.deepEqual(readLiveKeysShape(f.liveKeysFile), { scalp: true, scalpMaster: true });
    const state = await readRollbackFacts({ configPath: f.configPath, dataDir: f.dir, liveKeysFile: f.liveKeysFile,
      scalpView: async () => ({ config: { pairs: { one: { exit: 'trail' } } }, positions: [{ plan: { exit: 'trail' } }] }) });
    assert.deepEqual(state.scalp, { trailPairs: 1, trailPositions: 1 });
    assert.deepEqual(state.secretKeys, ['asterWickBinance', 'okx', 'feishu']);
    const answer = evaluateRollback({ current: 'v0.180.0', target: 'v0.164.0', facts: state });
    assert.equal(answer.supported, true);
    assertNoSecrets(answer);
    assert.deepEqual(bytes(paths), before);
    assert.equal(scalpTrailShape({ config: { pairs: {} }, positions: [], secret: PRIVATE_KEY }) && true, true);
    assert.equal(scalpTrailShape({ secret: PRIVATE_KEY }), null);
    assert.equal(scalpTrailShape({ config: { pairs: {} }, positions: [{ id: 1 }] }), null);
    assert.equal(scalpTrailShape({ config: { pairs: { one: { enabled: true } } }, positions: [] }), null);
    assert.equal(scalpTrailShape({ config: { pairs: [] }, positions: [] }), null);
    assert.deepEqual(scalpTrailShape({ config: { pairs: { one: { exit: 'flip' } } }, positions: [{ plan: { exit: 'hold' } }] }), { trailPairs: 0, trailPositions: 0 });
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('回退预览：补充模块文档边界，配置可判定时出结论，业务库状态不猜兼容', () => {
  const m50 = report('v0.99.0', 'v0.98.0', facts({ config: { options: { strategyMode: 'trend_m50' } } }));
  assert.equal(item(m50, 'options-m50').verdict, 'blocking');
  // Earlier M50 positions live in the options database, so another strategy mode does not prove there are none.
  const notM50 = report('v0.99.0', 'v0.98.0', facts({ config: { options: { strategyMode: 'iron_condor' } } }));
  assert.equal(item(notM50, 'options-m50').verdict, 'unknown');
  assert.equal(item(report('v0.99.0', 'v0.98.0'), 'options-m50').verdict, 'compatible');

  const dexUnknown = report('v0.135.0', 'v0.134.0');
  assert.equal(item(dexUnknown, 'dex-order-ledger').verdict, 'unknown');
  const dexDisabled = report('v0.135.0', 'v0.134.0', facts({ config: { varLighter: false } }));
  assert.equal(item(dexDisabled, 'dex-order-ledger').verdict, 'compatible');

  const unwindFiles = emptyFiles();
  unwindFiles['aster-unwind.sqlite'] = true;
  const unwind = report('v0.132.0', 'v0.131.0', facts({ dataFiles: unwindFiles }));
  assert.equal(item(unwind, 'aster-unwind-hidden').verdict, 'unknown');

  const native = report('v0.166.0', 'v0.165.0', facts({ nativeConfigured: true }));
  assert.equal(item(native, 'native-sustained-rules').verdict, 'unknown');
  const noNative = report('v0.166.0', 'v0.165.0');
  assert.equal(item(noNative, 'native-sustained-rules').verdict, 'compatible');
  assert.equal(item(report('v0.271.0', 'v0.270.0', facts({ nativeConfigured: true })), 'native-amount-ladder').verdict, 'unknown');
  assert.equal(item(report('v0.271.0', 'v0.269.2'), 'native-amount-ladder').verdict, 'compatible');

  const ant = report('v0.80.3', 'v0.80.2', facts({ config: { monitor: { anthropic: {} } } }));
  assert.equal(item(ant, 'monitor-ant-binance-symbol').verdict, 'manual');
  const oil = report('v0.82.1', 'v0.82.0', facts({ config: { oil: {} } }));
  assert.equal(item(oil, 'oil-unsent-asset-quote').verdict, 'unknown');
});

test('回退预览 HTTP：登录会话可读，未登录 401、只读令牌 403，参数受控且调用不改文件', async () => {
  const f = fixtureFiles(), h = createHarness();
  bindAccounts(h.ex);
  const tokens = createReadTokens({ dir: f.dir, now: () => 1_800_000_000_000 });
  const view = createRollbackPreviewView({ root: f.dir, configPath: f.configPath, dataDir: f.dir, liveKeysFile: f.liveKeysFile,
    scalpView: async () => ({ config: { pairs: { one: { exit: 'trail' } } }, positions: [] }) });
  writeJson(join(f.dir, 'package.json'), { version: '0.202.0' });
  const server = createExecutorServer({ executor: h.ex, accessToken: 'rollback-access-token', session: 'rollback-session', views: { rollbackPreview: view }, readTokens: tokens });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const login = await fetch(`${base}/login?token=rollback-access-token`, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const generated = await fetch(`${base}/api/read-token/generate`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ name: 'test', scopes: ['public', 'system', 'portfolio'] }) });
    assert.equal(generated.status, 200);
    const readToken = (await generated.json() as { token: string }).token;
    const paths = [f.configPath, f.secretsPath, f.liveKeysFile, f.database, h.file], before = bytes(paths);

    assert.equal((await fetch(`${base}/api/update/rollback-preview?target=v0.164.0`)).status, 401);
    const forbidden = await fetch(`${base}/api/update/rollback-preview?target=v0.164.0`, { headers: { authorization: `Bearer ${readToken}` } });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json() as { code: string }).code, 'read_only');
    const bad = await fetch(`${base}/api/update/rollback-preview?target=v0.164.0&extra=1`, { headers: { cookie } });
    assert.equal(bad.status, 400);

    const response = await fetch(`${base}/api/update/rollback-preview?target=v0.164.0`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = await response.json() as RollbackPreviewReport;
    assert.equal(body.supported, true);
    assert.equal(body.current, 'v0.202.0');
    assert.equal(item(body, 'scalp-subaccount-master').verdict, 'blocking');
    assert.equal(item(body, 'trail-exit').verdict, 'blocking');
    assertNoSecrets(body);
    assert.deepEqual(bytes(paths), before);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    h.dispose(); rmSync(f.dir, { recursive: true, force: true });
  }
});

test('回退规则表：README 行与规则双向对应，id 唯一、版本已发布、依据文件存在', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const section = readme.split('## 回退到旧版本')[1]?.split('\n## ')[0] ?? '';
  const rows = [...section.matchAll(/^\| (v\d+\.\d+\.\d+) \|/gm)].map(match => match[1]!);
  assert.ok(rows.length >= 40);
  assert.equal(new Set(rows).size, rows.length);
  const readmeRules = ROLLBACK_RULES.filter(rule => rule.sources.some(source => source.file === 'README.md'));
  // One README row can need several rules (for example goldoil config and unfinished jobs).
  assert.deepEqual(new Set(readmeRules.map(rule => rule.before)), new Set(rows));
  for (const row of rows) {
    const rule = readmeRules.find(candidate => candidate.before === row);
    assert.ok(rule, `README ${row} 没有规则`);
    assert.ok(rule?.sources.some(source => source.file === 'README.md' && source.section.includes(row)), row);
  }
  assert.equal(new Set(ROLLBACK_RULES.map(rule => rule.id)).size, ROLLBACK_RULES.length);
  for (const rule of ROLLBACK_RULES) {
    assert.ok(ROLLBACK_KNOWN_RELEASES.includes(rule.before), `${rule.id} 的边界未发布：${rule.before}`);
    assert.ok(rule.sources.length > 0, rule.id);
    for (const source of rule.sources) {
      assert.ok(source.section.length > 0, rule.id);
      const url = new URL(`../${source.file}`, import.meta.url);
      assert.equal(existsSync(url), true, `${rule.id}: ${source.file}`);
      // The cited phrase must occur verbatim, so a renamed section or reworded constraint fails here.
      const row = source.file === 'README.md' ? /^回退到旧版本 · (v\d+\.\d+\.\d+) 行$/.exec(source.section) : null;
      if (row) assert.ok(section.includes(`| ${row[1]} |`), `${rule.id}: README 没有 ${row[1]} 行`);
      else assert.ok(readFileSync(url, 'utf8').includes(source.section), `${rule.id}: ${source.file} 找不到「${source.section}」`);
    }
  }
  assert.ok(ROLLBACK_KNOWN_RELEASES.includes(ROLLBACK_RULES_REVIEWED_THROUGH));
  assert.equal(ROLLBACK_KNOWN_RELEASES.at(-1), ROLLBACK_KNOWN_RELEASES_THROUGH);
  const newer = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }) > 0;
  assert.ok(ROLLBACK_RULES.every(rule => !newer(rule.before, ROLLBACK_KNOWN_RELEASES_THROUGH)));
  // Rules past the review mark are only the ones registered ahead with their own change (the ASTER pairs' removal); the
  // range between stays an unreviewed item until it is reviewed one by one.
  assert.deepEqual(ROLLBACK_RULES.filter(rule => newer(rule.before, ROLLBACK_RULES_REVIEWED_THROUGH)).map(rule => rule.id), ['native-rule-maintenance', 'crossex-conditional-exit', 'exdiv-bitget-koru', 'funding-history-blocks', 'crossex-aster', 'crossex-lighter', 'crossex-portfolio', 'exdiv-okx-koru', 'crossex-korea-orders', 'crossex-maker-leg-b', 'crossex-multi-pair-rebalance', 'crossex-maker-jobs', 'disabled-default-modules', 'security-totp-2fa', 'security-audit-db', 'l205-arbiter-quotas', 'risk-control-kill-switch', 'crossex-rpi-jobs', 'dex-external-config', 'native-amount-ladder', 'native-okx-account', 'native-gate', 'native-lighter', 'native-rh-lighter', 'native-hl-xyz', 'crossex-koru-config', 'crossex-koru-page', 'cex-wick-config', 'cex-wick-page', 'exdiv-arb-page', 'retired-pairs-accounts', 'retired-pairs-empty-config']);
});

test('回退到第三批之前按模块提醒核清原单，未发布的标签不可选', () => {
  assert.equal(ROLLBACK_KNOWN_RELEASES_THROUGH, 'v0.421.0');
  const state = facts({ nativeConfigured: true, dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } });
  for (const target of ['v0.420.1', 'v0.419.0', 'v0.418.0', 'v0.417.2', 'v0.417.1', 'v0.416.1']) {
    const answer = report('v0.421.0', target, state);
    for (const id of ['native-rule-maintenance', 'crossex-conditional-exit']) {
      const warning = item(answer, id);
      assert.equal(warning.verdict, 'unknown');
      assert.match(warning.steps.join(' '), /原号.*对冲/);
      assert.equal(item(report('v0.421.0', target), id).verdict, 'compatible');
    }
  }
  for (const target of ['v0.417.0', 'v0.420.0']) {
    assert.equal(evaluateRollback({ current: 'v0.421.0', target, facts: state, now: 123 }).supported, false);
  }
  assert.equal(report('v0.420.1', 'v0.419.0', state).items.some(row => ['native-rule-maintenance', 'crossex-conditional-exit'].includes(row.id)), false);
  assert.equal(report('v0.418.0', 'v0.417.2', state).items.some(row => row.id === 'native-rule-maintenance'), false);
});

test('CrossEx 回退至 Aster 只读版本须核清原号和空仓收藏，未发布的标签仍不可选', () => {
  const known = facts({ dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } });
  const warning = item(report('v0.416.0', 'v0.415.0', known), 'crossex-aster');
  assert.equal(warning.verdict, 'unknown');
  assert.match(warning.steps.join(' '), /原号.*空仓.*收藏/);
  assert.equal(item(report('v0.416.0', 'v0.413.1'), 'crossex-aster').verdict, 'compatible');
  assert.equal(evaluateRollback({ current: 'v0.416.0', target: 'v0.414.0', facts: facts(), now: 123 }).supported, false);
});

test('CrossEx 回退至 Lighter 只读版本时核对交易与空仓收藏，不接受未发布的标签', () => {
  for (const target of ['v0.394.0', 'v0.393.0']) {
    assert.equal(evaluateRollback({ current: 'v0.394.1', target, facts: facts(), now: 123 }).supported, false);
  }
  const known = facts({ dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } });
  const warning = item(report('v0.394.1', 'v0.393.1', known), 'crossex-lighter');
  assert.equal(warning.verdict, 'unknown');
  assert.match(warning.steps.join(' '), /原号.*空仓.*收藏/);
  assert.equal(item(report('v0.394.1', 'v0.392.2'), 'crossex-lighter').verdict, 'compatible');
});

test('旧版无法接管多组账本，回退须人工核实并移除连接', () => {
  assert.equal(evaluateRollback({current:'v0.392.1',target:'v0.392.0',facts:facts(),now:123}).supported,false);
  const p = report('v0.392.1', 'v0.391.3', facts({dataFiles:{...emptyFiles(),'crossex-koru.sqlite':true}}));
  assert.equal(item(p, 'crossex-portfolio').verdict,'unknown');
  assert.match(item(p, 'crossex-portfolio').steps.join(' '), /空仓/);
  assert.match(item(p, 'crossex-portfolio').steps.join(' '), /下一个纽约交易日/);
  assert.equal(item(report('v0.392.1','v0.391.0'),'crossex-portfolio').verdict,'compatible');
});

test('回退到不支持压缩历史的版本前，按两库存在性要求人工核实', () => {
  for (const name of ['funding-arb.sqlite', 'funding-settlements.sqlite']) {
    const preview = report('v0.367.0', 'v0.366.0', facts({ dataFiles: { ...emptyFiles(), [name]: true } }));
    const history = item(preview, 'funding-history-blocks');
    assert.equal(history.verdict, 'unknown');
    assert.match(history.steps.join(' '), /--unpack/);
  }
  assert.equal(item(report('v0.367.0', 'v0.366.0'), 'funding-history-blocks').verdict, 'compatible');
});

test('回退到 v0.302.1 前识别 CrossEx 新开关与专用连接，不接管历史 CrossEx', () => {
  const preview = report('v0.303.0', 'v0.302.1', facts({
    config: { crossExKoru: false }, dataFiles: { ...emptyFiles(), 'crossex-koru-credentials.json': true },
  }));
  assert.equal(item(preview, 'crossex-koru-config').verdict, 'blocking');
  assert.equal(item(preview, 'crossex-koru-page').verdict, 'unknown', '有凭据不能证明已经平仓');
  assert.match(item(preview, 'crossex-koru-page').steps.join(' '), /CrossEx/);
  const revoked = report('v0.303.0', 'v0.302.1', facts({ dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } }));
  assert.equal(item(revoked, 'crossex-koru-page').verdict, 'unknown');
  assert.match(item(revoked, 'crossex-koru-page').steps.join(' '), /交接/);
  const old = report('v0.303.0', 'v0.302.1', facts({ dataFiles: { ...emptyFiles(), 'crossex.sqlite': true } }));
  assert.equal(item(old, 'crossex-koru-page').verdict, 'compatible');
  assert.ok(ROLLBACK_KNOWN_RELEASES.includes('v0.303.1'));
  assert.ok(ROLLBACK_KNOWN_RELEASES.includes('v0.304.0'));
  assert.ok(ROLLBACK_KNOWN_RELEASES.includes('v0.344.1'));
  assert.equal(ROLLBACK_KNOWN_RELEASES.includes('v0.344.0'), false);
  for (const prior of ['v0.342.0', 'v0.342.1', 'v0.343.0']) {
    const korea = report('v0.344.1', prior, facts({ dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } }));
    assert.match(item(korea, 'crossex-korea-orders').steps.join(' '), /禁止恢复/);
  }
  const patchBack = report('v0.304.1', 'v0.304.0', facts({ config: { crossExKoru: false }, dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } }));
  assert.equal(patchBack.items.some(row => row.id.startsWith('crossex-koru-')), false);
  const back303 = report('v0.304.1', 'v0.303.1', facts({ config: { crossExKoru: false }, dataFiles: { ...emptyFiles(), 'crossex-koru.sqlite': true } }));
  assert.equal(back303.items.some(row => row.id.startsWith('crossex-koru-')), false);
});

test('回退预览：v0.205.0 回到 v0.204.0 时仍有 Hyperliquid 账户文件即阻断', () => {
  const kept = item(report('v0.205.0', 'v0.204.0', facts({ dataFiles: { ...emptyFiles(), 'hyperliquid-account.json': true } })), 'native-hyperliquid');
  assert.equal(kept.verdict, 'blocking');
  assert.ok(kept.steps.some(step => step.includes('移除 Hyperliquid 账户')));
  assert.equal(item(report('v0.205.0', 'v0.204.0'), 'native-hyperliquid').verdict, 'compatible');
  // 文件被直接删掉（吊销）时库里可能还留着账户行与任务：原生跨所启用就交人工核对，不报兼容。
  assert.equal(item(report('v0.205.0', 'v0.204.0', facts({ nativeConfigured: true })), 'native-hyperliquid').verdict, 'unknown');
  const unreadable = item(report('v0.205.0', 'v0.204.0', facts({ nativeConfigured: null })), 'native-hyperliquid');
  assert.equal(unreadable.verdict, 'unknown');
  assert.equal(JSON.stringify(unreadable).includes('原生跨所已启用'), false, '读不到时不说已启用');
  // 能读执行器库时按账户行判定：有行即阻断（即使启动时未启用原生跨所），无行即兼容。
  assert.equal(item(report('v0.205.0', 'v0.204.0', facts({ hyperliquidRegistered: true })), 'native-hyperliquid').verdict, 'blocking');
  assert.equal(item(report('v0.205.0', 'v0.204.0', facts({ dataFiles: null, hyperliquidRegistered: true })), 'native-hyperliquid').verdict, 'blocking');
  // 读库失败（null）时即使未启用原生跨所也不报兼容。
  assert.equal(item(report('v0.205.0', 'v0.204.0', facts({ hyperliquidRegistered: null })), 'native-hyperliquid').verdict, 'unknown');
  assert.equal(item(report('v0.205.0', 'v0.204.0', facts({ nativeConfigured: true, hyperliquidRegistered: false })), 'native-hyperliquid').verdict, 'compatible');
  assert.equal(item(report('v0.205.0', 'v0.204.0', facts({ dataFiles: null })), 'native-hyperliquid').verdict, 'unknown');
  // 没有跨过 v0.205.0 这条边界时不出现。
  assert.equal(report('v0.204.0', 'v0.203.0').items.some(row => row.id === 'native-hyperliquid'), false);
});

test('回退预览：v0.207.0 回到 v0.206.0 时仍有 Aster / Bitget 账户文件或账户行即阻断', () => {
  for (const [id, file, key, name] of [['native-aster', 'aster-account.json', 'asterRegistered', 'Aster'], ['native-bitget', 'bitget-account.json', 'bitgetRegistered', 'Bitget']] as const) {
    const kept = item(report('v0.207.0', 'v0.206.0', facts({ dataFiles: { ...emptyFiles(), [file]: true } })), id);
    assert.equal(kept.verdict, 'blocking');
    assert.ok(kept.steps.some(step => step.includes(`移除 ${name} 账户`)));
    assert.equal(item(report('v0.207.0', 'v0.206.0'), id).verdict, 'compatible');
    // 文件被直接删掉时库里可能还留着账户行：有行即阻断，读库失败交人工核对，无行才兼容。
    assert.equal(item(report('v0.207.0', 'v0.206.0', facts({ [key]: true })), id).verdict, 'blocking');
    assert.equal(item(report('v0.207.0', 'v0.206.0', facts({ dataFiles: null, [key]: true })), id).verdict, 'blocking');
    assert.equal(item(report('v0.207.0', 'v0.206.0', facts({ [key]: null })), id).verdict, 'unknown');
    assert.equal(item(report('v0.207.0', 'v0.206.0', facts({ nativeConfigured: true })), id).verdict, 'unknown');
    assert.equal(item(report('v0.207.0', 'v0.206.0', facts({ nativeConfigured: true, [key]: false })), id).verdict, 'compatible');
    assert.equal(item(report('v0.207.0', 'v0.206.0', facts({ dataFiles: null })), id).verdict, 'unknown');
    assert.equal(report('v0.206.0', 'v0.205.0').items.some(row => row.id === id), false);
  }
  // 一个场所的账户不牵连另一个场所的结论。
  const onlyAster = report('v0.207.0', 'v0.206.0', facts({ asterRegistered: true, bitgetRegistered: false }));
  assert.equal(item(onlyAster, 'native-aster').verdict, 'blocking');
  assert.equal(item(onlyAster, 'native-bitget').verdict, 'compatible');
});

test('回退预览：v0.268.0 回到 v0.267.1 时仍有 Gate / Lighter / Lighter RH / Hyperliquid XYZ 账户文件或账户行即阻断', () => {
  const cases = [
    ['native-gate', 'gate-account.json', 'gateRegistered', 'Gate'],
    ['native-lighter', 'lighter-account.json', 'lighterRegistered', 'Lighter'],
    ['native-rh-lighter', 'rh-lighter-account.json', 'rhLighterRegistered', 'Lighter RH'],
    ['native-hl-xyz', 'hl-xyz-account.json', 'hlXyzRegistered', 'Hyperliquid XYZ'],
  ] as const;
  for (const [id, file, key, name] of cases) {
    const kept = item(report('v0.268.0', 'v0.267.1', facts({ dataFiles: { ...emptyFiles(), [file]: true } })), id);
    assert.equal(kept.verdict, 'blocking');
    assert.ok(kept.steps.some(step => step.includes(`移除 ${name} 账户`)));
    assert.equal(item(report('v0.268.0', 'v0.267.1'), id).verdict, 'compatible');
    assert.equal(item(report('v0.268.0', 'v0.267.1', facts({ [key]: true })), id).verdict, 'blocking');
    assert.equal(item(report('v0.268.0', 'v0.267.1', facts({ dataFiles: null, [key]: true })), id).verdict, 'blocking');
    assert.equal(item(report('v0.268.0', 'v0.267.1', facts({ [key]: null })), id).verdict, 'unknown');
    assert.equal(item(report('v0.268.0', 'v0.267.1', facts({ nativeConfigured: true })), id).verdict, 'unknown');
    assert.equal(item(report('v0.268.0', 'v0.267.1', facts({ nativeConfigured: true, [key]: false })), id).verdict, 'compatible');
    assert.equal(item(report('v0.268.0', 'v0.267.1', facts({ dataFiles: null })), id).verdict, 'unknown');
    assert.equal(report('v0.267.1', 'v0.267.0').items.some(row => row.id === id), false);
  }
  const onlyGate = report('v0.268.0', 'v0.267.1', facts({ gateRegistered: true, lighterRegistered: false, rhLighterRegistered: false, hlXyzRegistered: false }));
  assert.equal(item(onlyGate, 'native-gate').verdict, 'blocking');
  assert.equal(item(onlyGate, 'native-lighter').verdict, 'compatible');
  assert.equal(item(onlyGate, 'native-rh-lighter').verdict, 'compatible');
  assert.equal(item(onlyGate, 'native-hl-xyz').verdict, 'compatible');
});

test('回退预览：v0.269.0 回到 v0.268.0 时仅页面 OKX 账户阻断，oil 静态托管 OKX 放行兼容', () => {
  const kept = item(report('v0.269.0', 'v0.268.0', facts({ dataFiles: { ...emptyFiles(), 'okx-account.json': true } })), 'native-okx-account');
  assert.equal(kept.verdict, 'blocking');
  assert.ok(kept.steps.some(step => step.includes('移除页面配置的 OKX 账户')));
  assert.equal(item(report('v0.269.0', 'v0.268.0'), 'native-okx-account').verdict, 'compatible');
  assert.equal(item(report('v0.269.0', 'v0.268.0', facts({ okxPageRegistered: true })), 'native-okx-account').verdict, 'blocking');
  assert.equal(item(report('v0.269.0', 'v0.268.0', facts({ dataFiles: null, okxPageRegistered: true })), 'native-okx-account').verdict, 'blocking');
  assert.equal(item(report('v0.269.0', 'v0.268.0', facts({ okxPageRegistered: null })), 'native-okx-account').verdict, 'unknown');
  assert.equal(item(report('v0.269.0', 'v0.268.0', facts({ nativeConfigured: true, okxPageRegistered: false })), 'native-okx-account').verdict, 'compatible');
  // oil 已静态托管 OKX 且无 okx-account.json 时不误拦；即使磁盘留有已忽略的 okx-account.json 也不误阻断。
  assert.equal(item(report('v0.269.0', 'v0.268.0', facts({ nativeConfigured: true, config: { oil: { accounts: [{ venue: 'okx' }] } } })), 'native-okx-account').verdict, 'compatible');
  assert.equal(item(report('v0.269.0', 'v0.268.0', facts({
    nativeConfigured: true,
    okxPageRegistered: false,
    dataFiles: { ...emptyFiles(), 'okx-account.json': true },
    config: { oil: { accounts: [{ venue: 'okx' }] } },
  })), 'native-okx-account').verdict, 'compatible');
  assert.equal(report('v0.268.0', 'v0.267.1').items.some(row => row.id === 'native-okx-account'), false);
});

test('回退预览：v0.209.0 回到 v0.208.0 时仍有 MEV 配置或页面热钱包即阻断', () => {
  assert.equal(item(report('v0.209.0', 'v0.208.0'), 'mev-eth-v2').verdict, 'compatible');
  assert.equal(item(report('v0.209.0', 'v0.208.0', facts({ config: { mev: { mode: 'remote', url: 'https://100.64.0.9:4735' } } })), 'mev-eth-v2').verdict, 'blocking');
  assert.equal(item(report('v0.209.0', 'v0.208.0', facts({ secretKeys: ['mev'] })), 'mev-eth-v2').verdict, 'blocking');
  assert.equal(item(report('v0.209.0', 'v0.208.0', facts({ dataFiles: { ...emptyFiles(), 'mev-wallet.json': true } })), 'mev-eth-v2').verdict, 'blocking');
  assert.equal(item(report('v0.209.0', 'v0.208.0', facts({ config: null, secretKeys: null })), 'mev-eth-v2').verdict, 'unknown');
  assert.equal(item(report('v0.209.0', 'v0.208.0', facts({ dataFiles: null })), 'mev-eth-v2').verdict, 'unknown');
  assert.equal(report('v0.208.0', 'v0.207.0').items.some(row => row.id === 'mev-eth-v2'), false);
});
const withFiles = (...names: string[]) => {
  const files = emptyFiles();
  for (const name of names) files[name] = true;
  return files;
};

test('回退预览：v0.206.1 是合法目标，Apyx Phase 0–2 使用新版离线清理步骤', () => {
  assert.equal(report('v0.207.0', 'v0.206.1').overall, 'compatible');
  const kept = item(report('v0.206.1', 'v0.205.0', facts({ dataFiles: withFiles('apyx-flash-loop.sqlite') })), 'apyx-phase02-bindings');
  assert.equal(kept.verdict, 'unknown');
  const steps = kept.steps.join('\n');
  assert.match(steps, /核清在途 CoW 买单/);
  assert.match(steps, /apyx-rollback-config\.ts --data-dir \/var\/lib\/trading-platform --dry-run/);
  assert.match(steps, /去掉 --dry-run 执行离线清理/);
  assert.match(steps, /归档 apyx-wallet\.json/);
  assert.doesNotMatch(steps, /改回 v0\.205\.0 兼容项/);
  assert.equal(item(report('v0.206.1', 'v0.205.0'), 'apyx-phase02-bindings').verdict, 'compatible');
});

test('回退预览：v0.202.0 回到近期版本时模块配置存在或状态读不到不判兼容', () => {
  const configured = facts({ config: { oil: {}, options: {} }, dataFiles: withFiles('apyx-exec.sqlite', 'apyx-flash-loop-wallet.json'), nativeConfigured: true });
  const unreadable = facts({ config: null, secretKeys: null, dataFiles: null, nativeConfigured: null, scalp: null, liveKeys: null });
  for (const target of ['v0.201.1', 'v0.195.0', 'v0.193.0', 'v0.186.0']) {
    for (const state of [configured, unreadable]) {
      const answer = report('v0.202.0', target, state);
      assert.notEqual(answer.overall, 'compatible', target);
      assert.ok(answer.items.some(row => row.verdict === 'blocking' || row.verdict === 'unknown'), target);
    }
  }
  assert.equal(item(report('v0.202.0', 'v0.201.1', configured), 'apyx-flash-loop-wallet-v5').verdict, 'blocking');
  assert.equal(item(report('v0.202.0', 'v0.201.0', configured), 'variational-auto-rules').verdict, 'unknown');
  assert.equal(report('v0.202.0', 'v0.201.1').overall, 'compatible');
});

test('回退预览：DEX 混合负载回退保留检查点、WAL 与未决订单', () => {
  const enabled = item(report('v0.196.2', 'v0.195.0'), 'dex-mixed-load-checkpoint');
  assert.equal(enabled.verdict, 'unknown');
  assert.match(enabled.steps.join('\n'), /重启 DEX 重建缓存/);
  assert.match(enabled.steps.join('\n'), /保留原 SQLite 数据库、WAL 和未决订单/);
  const disabled = item(report('v0.196.2', 'v0.195.0', facts({ config: { varLighter: false } })), 'dex-mixed-load-checkpoint');
  assert.equal(disabled.verdict, 'compatible');
});

test('回退预览：Apyx 在 v0.185.0 与 v0.194.0 的边界按目标版本区分', () => {
  const apyx = facts({ dataFiles: withFiles('apyx-exec.sqlite', 'apyx-wallet.json') });
  // Orders and hedges live in apyx-exec.sqlite and on chain: present files are unknown, never compatible.
  const before = report('v0.186.0', 'v0.184.1', apyx);
  assert.equal(item(before, 'apyx-exec-v1').verdict, 'unknown');
  assert.equal(item(report('v0.186.0', 'v0.184.1'), 'apyx-exec-v1').verdict, 'compatible');
  const at = report('v0.186.0', 'v0.185.0', apyx);
  assert.equal(at.items.some(row => row.id === 'apyx-exec-v1'), false);

  const old = report('v0.202.0', 'v0.184.1', apyx);
  assert.equal(item(old, 'apyx-cow-vault-v2').verdict, 'compatible');
  assert.equal(item(old, 'apyx-exec-v1').verdict, 'unknown');
  assert.equal(item(report('v0.202.0', 'v0.190.0', apyx), 'apyx-cow-vault-v2').verdict, 'blocking');
  assert.equal(item(report('v0.202.0', 'v0.190.0'), 'apyx-cow-vault-v2').verdict, 'compatible');

  // CEX 接针：v0.259.0 回退到 v0.258.2 时存在 cexWick 配置/密钥块判阻断，页面凭据文件判未知需人工核对
  const cexCfg = item(report('v0.259.0', 'v0.258.2', facts({ config: { cexWick: { binanceSource: 'oil' } }, secretKeys: ['cexWickGate'] })), 'cex-wick-config');
  assert.equal(cexCfg.verdict, 'blocking');
  const cexPage = item(report('v0.259.0', 'v0.258.2', facts({ dataFiles: withFiles('cex-wick-credentials.json') })), 'cex-wick-page');
  assert.equal(cexPage.verdict, 'unknown');
  assert.equal(item(report('v0.259.0', 'v0.258.2'), 'cex-wick-config').verdict, 'compatible');
  assert.equal(item(report('v0.259.0', 'v0.258.2'), 'cex-wick-page').verdict, 'compatible');

  // DEX off and no Aster wick: the Apyx rule is still crossed and stays unknown when the data directory is unreadable.
  const dexOff = report('v0.185.0', 'v0.184.1', facts({ config: { varLighter: false }, dataFiles: null }));
  assert.equal(item(dexOff, 'apyx-exec-v1').verdict, 'unknown');
  assert.notEqual(dexOff.overall, 'compatible');
});

test('回退预览：原生跨所 v0.151.0/v0.153.0 与 DEX xyz v0.141.0 边界不猜兼容', () => {
  const native = facts({ nativeConfigured: true });
  assert.notEqual(item(report('v0.153.0', 'v0.152.1', native), 'native-equity').verdict, 'compatible');
  assert.notEqual(item(report('v0.151.0', 'v0.150.0', native), 'native-variational').verdict, 'compatible');
  assert.equal(report('v0.152.1', 'v0.151.2', native).items.some(row => row.id === 'native-equity'), false);
  assert.equal(item(report('v0.153.0', 'v0.152.1'), 'native-equity').verdict, 'compatible');

  const xyz = report('v0.141.0', 'v0.140.0');
  assert.equal(item(xyz, 'dex-xyz').verdict, 'unknown');
  assert.notEqual(xyz.overall, 'compatible');
  assert.equal(item(report('v0.141.0', 'v0.140.0', facts({ config: { varLighter: false } })), 'dex-xyz').verdict, 'compatible');
});

test('回退预览：未逐条核对区间按 (max(目标, 核对版本), 当前] 判未知', () => {
  const evaluate = (current: string, target: string) => evaluateRollback({ current, target, facts: facts(), reviewedThrough: 'v0.190.0', now: 1 }) as RollbackPreviewReport;
  const crossing = evaluate('v0.202.0', 'v0.186.0');
  assert.equal(item(crossing, 'unreviewed-range').verdict, 'unknown');
  assert.match(item(crossing, 'unreviewed-range').detail, /v0\.190\.0 之后到当前 v0\.202\.0/);
  assert.equal(crossing.reviewedThrough, 'v0.190.0');
  const above = evaluate('v0.202.0', 'v0.195.0');
  assert.match(item(above, 'unreviewed-range').detail, /v0\.195\.0 之后到当前 v0\.202\.0/);
  assert.equal(evaluate('v0.190.0', 'v0.186.0').items.some(row => row.id === 'unreviewed-range'), false);
  assert.equal(report('v0.202.0', 'v0.201.1').items.some(row => row.id === 'unreviewed-range'), false);
  // The release list and the review mark are independent: a listed target past the review is still supported.
  assert.equal(evaluate('v0.202.0', 'v0.201.1').supported, true);
});

test('回退预览：顶层配置键晚于目标版本时阻塞，规则表外的键判未知', () => {
  for (const [key, value, current, target, id] of [
    ['varScreener', false, 'v0.149.0', 'v0.148.0', 'var-screener-flag'],
    ['varLighter', false, 'v0.80.0', 'v0.79.1', 'var-lighter-module'],
  ] as const) {
    const answer = report(current, target, facts({ config: { [key]: value } }));
    assert.equal(item(answer, id).verdict, 'blocking', key);
    assert.equal(answer.overall, 'blocking', key);
    assert.equal(answer.items.some(row => row.id === 'config-key-unlisted'), false, key);
  }
  const unlisted = report('v0.73.0', 'v0.72.1', facts({ config: { futureModule: {}, 'bad key\n': 1 } }));
  assert.equal(item(unlisted, 'config-key-unlisted').verdict, 'unknown');
  assert.deepEqual(item(unlisted, 'config-key-unlisted').evidence, ['顶层键 futureModule，另有 1 个非常规键名']);
  assert.equal(unlisted.overall, 'unknown');
  assert.equal(report('v0.73.0', 'v0.72.1', facts({ config: null })).items.length, 0);
});

test('回退规则表：每个顶层配置键都有引入版本，且该版本有对应阻塞规则', () => {
  const moduleConfig = readFileSync(new URL('../src/service/module-config.ts', import.meta.url), 'utf8');
  const configSource = readFileSync(new URL('../src/service/config.ts', import.meta.url), 'utf8');
  const moduleKeys = [...moduleConfig.matchAll(/\{ key: '([A-Za-z]+)'/g)].map(match => match[1]!);
  const literal = configSource.match(/exactKeys\(raw, \[([^\]]*)\], \[([^\]]*)\]/);
  assert.ok(literal, 'config.ts 的顶层键检查写法变了，请同步 CONFIG_KEY_SINCE');
  const literalKeys = [literal[1], literal[2]].join(',').match(/'([A-Za-z]+)'/g)!.map(key => key.slice(1, -1));
  assert.deepEqual(new Set(Object.keys(CONFIG_KEY_SINCE)), new Set([...moduleKeys, ...literalKeys]));
  for (const [key, since] of Object.entries(CONFIG_KEY_SINCE)) {
    assert.ok(ROLLBACK_KNOWN_RELEASES.includes(since), key);
    if (since === 'v0.1.0') continue;
    const blocking = ROLLBACK_RULES.filter(rule => rule.before === since && rule.verdict === 'blocking' && rule.when)
      .some(rule => rule.when!(facts({ config: { [key]: {} } }), { target: 'v0.3.0' }).holds === true);
    assert.ok(blocking, `${key}（${since}）没有在该版本阻塞的规则`);
  }
});

test('回退预览：下线 ASTER 配对后回到之前的版本，pairs 引用的账户缺密钥或空配置没有 pairs 时阻断', () => {
  assert.equal(PAIRS_RETIRED_IN, 'v0.244.0');
  assert.ok(ROLLBACK_KNOWN_RELEASES.includes(PAIRS_RETIRED_IN));
  const pairs = [{ id: 'xau', main: 'main', long: 'long-1', short: 'short-1' }];
  const back = (state: RollbackFacts) => report(PAIRS_RETIRED_IN, 'v0.243.1', state);

  // The upgrade kept everything: compatible.
  const kept = back(facts({ config: { pairs }, secretAccounts: ['main', 'long-1', 'short-1', 'wick'] }));
  assert.equal(item(kept, 'retired-pairs-accounts').verdict, 'compatible');
  assert.equal(item(kept, 'retired-pairs-empty-config').verdict, 'compatible');
  // Keys removed by hand while pairs stayed: blocking, naming only the missing accounts.
  const removed = back(facts({ config: { pairs }, secretAccounts: ['main'] }));
  const missing = item(removed, 'retired-pairs-accounts');
  assert.equal(missing.verdict, 'blocking');
  assert.deepEqual(missing.evidence, ['密钥文件缺少 pairs 引用的账户：long-1、short-1']);
  assert.ok(missing.steps.some(step => step.includes('补回')) && missing.steps.some(step => step.includes('删掉 pairs')));
  assert.equal(removed.overall, 'blocking');
  // A secrets file whose accounts could not be read, or no config at all: not guessed compatible.
  assert.equal(item(back(facts({ config: { pairs }, secretAccounts: null })), 'retired-pairs-accounts').verdict, 'unknown');
  assert.equal(item(back(facts({ config: { pairs } })), 'retired-pairs-accounts').verdict, 'unknown');
  assert.equal(item(back(facts({ config: null })), 'retired-pairs-accounts').verdict, 'unknown');
  assert.equal(item(back(facts({ config: null })), 'retired-pairs-empty-config').verdict, 'unknown');
  // An entry the old version would not take blocks; an empty list needs no accounts.
  assert.equal(item(back(facts({ config: { pairs: [{ main: 'main' }] }, secretAccounts: ['main'] })), 'retired-pairs-accounts').verdict, 'blocking');
  assert.equal(item(back(facts({ config: { pairs: 'x' } })), 'retired-pairs-accounts').verdict, 'blocking');
  assert.equal(item(back(facts({ config: { pairs: [] }, secretAccounts: null })), 'retired-pairs-accounts').verdict, 'compatible');
  // Names that are not plain identifiers are counted, never echoed.
  const odd = back(facts({ config: { pairs: [{ main: PRIVATE_KEY, long: ADDRESS, short: 'short-1' }] }, secretAccounts: [] }));
  assert.deepEqual(item(odd, 'retired-pairs-accounts').evidence, ['密钥文件缺少 pairs 引用的账户：short-1，另有 2 个非常规账户名']);
  assertNoSecrets(odd);

  // A server set up after the removal: an empty config needs "pairs": [] before going back; any module, or pairs, is enough.
  const empty = item(back(facts({ config: { secretsFile: '/etc/trading-platform/secrets.json', port: 4720 } })), 'retired-pairs-empty-config');
  assert.equal(empty.verdict, 'blocking');
  assert.deepEqual(empty.steps, ['在 config.json 加 "pairs": []']);
  assert.equal(item(back(facts({ config: { oil: {} } })), 'retired-pairs-empty-config').verdict, 'compatible');
  assert.equal(item(back(facts({ config: { ondo: {} } })), 'retired-pairs-empty-config').verdict, 'compatible');
  assert.equal(item(back(facts({ config: { pairs: [] } })), 'retired-pairs-empty-config').verdict, 'compatible');
  assert.equal(item(back(facts({ config: {} })), 'retired-pairs-empty-config').verdict, 'blocking');

  // Not crossed by a rollback between two releases before the removal.
  const before = report('v0.241.0', 'v0.240.0', facts({ config: {}, secretAccounts: [] }));
  assert.equal(before.items.some(row => row.id.startsWith('retired-pairs-')), false);
});

test('回退预览：读取密钥文件 accounts 时只取账户名，不带出账户内容', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-rollback-accounts-'));
  try {
    const configPath = join(dir, 'config.json'), secretsPath = join(dir, 'secrets.json');
    writeJson(configPath, { secretsFile: secretsPath, pairs: [{ id: 'xau', main: 'main', long: 'long-1', short: 'short-1' }] });
    writeJson(secretsPath, { accounts: { main: { user: ADDRESS, signer: ADDRESS, privateKey: PRIVATE_KEY }, 'long-1': { user: ADDRESS, privateKey: PRIVATE_KEY } } });
    const before = bytes([configPath, secretsPath]);
    const state = await readRollbackFacts({ configPath, dataDir: dir });
    assert.deepEqual(state.secretAccounts, ['main', 'long-1']);
    assert.deepEqual(state.secretKeys, ['accounts']);
    assertNoSecrets(state.secretAccounts);
    const answer = evaluateRollback({ current: PAIRS_RETIRED_IN, target: 'v0.243.1', facts: state, now: 1 }) as RollbackPreviewReport;
    assert.deepEqual(item(answer, 'retired-pairs-accounts').evidence, ['密钥文件缺少 pairs 引用的账户：short-1']);
    assertNoSecrets(answer);
    assert.deepEqual(bytes([configPath, secretsPath]), before);
    // No accounts object (or an unreadable secrets file): the names stay unknown.
    writeJson(secretsPath, { accounts: [] });
    assert.equal((await readRollbackFacts({ configPath, dataDir: dir })).secretAccounts, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('回退预览 HTTP：路由超时中止读取并返回 504，不等不响应取消的视图', async () => {
  let seen: AbortSignal | undefined;
  const http = operationsHttp({ rollbackPreview: (_target, signal) => { seen = signal; return new Promise(() => undefined); } });
  const route = http.routes.find(candidate => candidate.path === '/api/update/rollback-preview')!;
  assert.equal(route.timeoutMs, 15_000);
  const controller = new AbortController();
  const pending = route.handle({ url: new URL('http://x/api/update/rollback-preview?target=v0.164.0'), method: 'GET', params: [], signal: controller.signal,
    access: 'session', readJson: async () => null, guardReply: () => undefined } as unknown as ModuleRequest);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen, controller.signal);
  controller.abort();
  const reply = await pending as { status: number; body: { code: string } };
  assert.equal(reply.status, 504);
  assert.equal(reply.body.code, 'timeout');
});

test('回退预览：varLighter 设为 external 时阻断回退到 v0.280.0 及更早版本，并将 DEX 业务规则视作外部接管停用', () => {
  assert.equal(DEX_EXTERNAL_IN, 'v0.281.0');
  const blocked = report('v0.281.0', 'v0.280.0', facts({ config: { secretsFile: '/etc/tp/secrets.json', varLighter: 'external' } }));
  const rule = item(blocked, 'dex-external-config');
  assert.equal(rule.verdict, 'blocking');
  assert.match(rule.steps[0]!, /varLighter 改为 false/);
  assert.equal(blocked.overall, 'blocking');

  const ok = report('v0.281.0', 'v0.280.0', facts({ config: { secretsFile: '/etc/tp/secrets.json', varLighter: false } }));
  assert.equal(item(ok, 'dex-external-config').verdict, 'compatible');
  assert.equal(report('v0.280.0', 'v0.279.0', facts({ config: { varLighter: 'external' } })).items.some(row => row.id === 'dex-external-config'), false);

  const deep = report('v0.281.0', 'v0.87.0', facts({ config: { secretsFile: '/etc/tp/secrets.json', varLighter: 'external' } }));
  assert.equal(item(deep, 'dex-two-leg-migration').verdict, 'compatible');
  assert.match(item(deep, 'dex-two-leg-migration').evidence[0]!, /external/);
  assert.equal(item(deep, 'dex-live').verdict, 'compatible');
});

test('审计回归[#51 P2-5]：v0.305.0..v0.326.1 已发布版本、disabledModules 默认关闭模块与 CrossEx Maker/RPI 边界', () => {
  assert.ok(ROLLBACK_KNOWN_RELEASES.includes('v0.326.1'));
  const recent = evaluateRollback({ current: 'v0.326.1', target: 'v0.325.0', facts: facts() });
  assert.equal(recent.supported, true);

  // v0.313.0 引入 DISABLED_DEFAULT_MODULES（如 analytics/l205/security）：回退至 v0.312.0 时若写入 disabledModules 则阻塞
  const blockedDisabled = report('v0.313.0', 'v0.312.0', facts({ config: { disabledModules: ['analytics', 'oil'] } }));
  assert.equal(item(blockedDisabled, 'disabled-default-modules').verdict, 'blocking');
  assert.equal(blockedDisabled.overall, 'blocking');
  assert.equal(item(report('v0.313.0', 'v0.312.0', facts({ config: { disabledModules: ['oil'] } })), 'disabled-default-modules').verdict, 'compatible');
  assert.equal(item(report('v0.313.0', 'v0.312.0', facts({ config: null })), 'disabled-default-modules').verdict, 'unknown');

  // v0.315.0（CrossEx Maker）与 v0.307.0（CrossEx RPI）：有 crossex-koru.sqlite 判 unknown，无库文件判 compatible
  const makerWithDb = report('v0.315.0', 'v0.314.0', facts({ dataFiles: withFiles('crossex-koru.sqlite') }));
  assert.equal(item(makerWithDb, 'crossex-maker-jobs').verdict, 'unknown');
  assert.equal(item(report('v0.315.0', 'v0.314.0'), 'crossex-maker-jobs').verdict, 'compatible');

  const rpiWithDb = report('v0.307.0', 'v0.306.0', facts({ dataFiles: withFiles('crossex-koru.sqlite') }));
  assert.equal(item(rpiWithDb, 'crossex-rpi-jobs').verdict, 'unknown');
  assert.equal(item(report('v0.307.0', 'v0.306.0'), 'crossex-rpi-jobs').verdict, 'compatible');
});

test('P2-7: 正式版标签清单与未发版标签互补门禁，仓库历史版本标签零漏收', () => {
  for (const list of [ROLLBACK_KNOWN_RELEASES, ROLLBACK_UNPUBLISHED_TAGS]) {
    assert.equal(new Set(list).size, list.length);
    for (let i = 0; i < list.length; i++) {
      assert.match(list[i]!, /^v\d+\.\d+\.\d+$/);
      if (i > 0) assert.ok(compareVersions(list[i - 1]!, list[i]!) < 0, `非严格递增：${list[i - 1]} -> ${list[i]}`);
    }
  }
  const knownSet = new Set(ROLLBACK_KNOWN_RELEASES);
  for (const unpublished of ROLLBACK_UNPUBLISHED_TAGS) {
    assert.equal(knownSet.has(unpublished), false, `${unpublished} 不应同时在正式版与未发版列表中`);
    assert.equal(evaluateRollback({ current: ROLLBACK_KNOWN_RELEASES_THROUGH, target: unpublished, facts: facts() }).supported, false);
  }
  const gitTags = spawnSync('git', ['tag', '-l', 'v*'], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' });
  if (gitTags.status === 0) {
    const repoTags = gitTags.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^v\d+\.\d+\.\d+$/.test(line));
    if (repoTags.includes('v0.1.0') && repoTags.includes(ROLLBACK_KNOWN_RELEASES_THROUGH)) {
      const repoSet = new Set(repoTags);
      const accounted = new Set([...ROLLBACK_KNOWN_RELEASES, ...ROLLBACK_UNPUBLISHED_TAGS]);
      for (const tag of accounted) assert.ok(repoSet.has(tag), `登记了仓库不存在的标签：${tag}`);
      const missing = repoTags.filter(tag => compareVersions(tag, ROLLBACK_KNOWN_RELEASES_THROUGH) <= 0 && !accounted.has(tag));
      assert.deepEqual(missing, [], `截至 ${ROLLBACK_KNOWN_RELEASES_THROUGH} 存在未登记的版本标签`);
      const trailing = repoTags.filter(tag => compareVersions(tag, ROLLBACK_KNOWN_RELEASES_THROUGH) > 0);
      assert.ok(trailing.length <= 5, `ROLLBACK_KNOWN_RELEASES_THROUGH 落后超过 5 个标签：${trailing.join(', ')}`);
    }
  }
});

test('P2-7: 近期 R3 状态文件规则（除息四腿/OKX/双腿、TOTP 2FA、安全审计库、L205 配额与急停库）及回退至 v0.391.2 兼容', () => {
  // v0.392.1 -> v0.391.2 正式版目标受支持
  assert.equal(evaluateRollback({ current: 'v0.392.1', target: 'v0.391.2', facts: facts() }).supported, true);

  // v0.368.0: Bitget 跨所四腿与旧 OKX 隔离账本
  assert.equal(EXDIV_BITGET_KORU_IN, 'v0.368.0');
  for (const file of ['exdiv-bitget-koru.sqlite', 'exdiv-bitget-koru-accounts.json', 'exdiv-okx-koru.sqlite']) {
    const hit = report('v0.368.0', 'v0.367.0', facts({ dataFiles: withFiles(file) }));
    assert.equal(item(hit, 'exdiv-bitget-koru').verdict, 'unknown', file);
    assert.match(item(hit, 'exdiv-bitget-koru').steps.join(' '), /bitget-koru/);
  }
  assert.equal(item(report('v0.368.0', 'v0.367.0'), 'exdiv-bitget-koru').verdict, 'compatible');
  assert.equal(report('v0.369.0', 'v0.368.0', facts({ dataFiles: withFiles('exdiv-bitget-koru.sqlite') })).items.some(r => r.id === 'exdiv-bitget-koru'), false);

  // v0.355.0: OKX 原生 1:3 双腿账本
  assert.equal(EXDIV_OKX_KORU_IN, 'v0.355.0');
  assert.equal(item(report('v0.355.0', 'v0.354.1', facts({ dataFiles: withFiles('exdiv-okx-koru.sqlite') })), 'exdiv-okx-koru').verdict, 'unknown');
  assert.equal(item(report('v0.355.0', 'v0.354.1'), 'exdiv-okx-koru').verdict, 'compatible');

  // v0.311.0: TOTP 2FA、安全审计库、L205 配额库与急停库
  assert.equal(SECURITY_HARDENING_IN, 'v0.311.0');
  const withTotp = report('v0.311.0', 'v0.310.0', facts({ dataFiles: withFiles('totp.json') }));
  assert.equal(item(withTotp, 'security-totp-2fa').verdict, 'manual');
  assert.match(item(withTotp, 'security-totp-2fa').steps.join(' '), /totp\.json/);
  assert.equal(item(report('v0.311.0', 'v0.310.0', facts({ dataFiles: null })), 'security-totp-2fa').verdict, 'unknown');
  assert.equal(item(report('v0.311.0', 'v0.310.0'), 'security-totp-2fa').verdict, 'compatible');
  for (const [id, file] of [
    ['security-audit-db', 'security-audit.sqlite'],
    ['l205-arbiter-quotas', 'l205-arbiter.sqlite'],
    ['risk-control-kill-switch', 'risk-control.sqlite'],
  ] as const) {
    assert.equal(item(report('v0.311.0', 'v0.310.0', facts({ dataFiles: withFiles(file) })), id).verdict, 'unknown', file);
    assert.equal(item(report('v0.311.0', 'v0.310.0'), id).verdict, 'compatible', file);
  }

  // v0.257.0: 除息套利双腿任务与专户凭据
  assert.equal(EXDIV_ARB_IN, 'v0.257.0');
  for (const file of ['exdiv-arb.sqlite', 'exdiv-binance-account.json', 'exdiv-hl-account.json']) {
    assert.equal(item(report('v0.257.0', 'v0.256.0', facts({ dataFiles: withFiles(file) })), 'exdiv-arb-page').verdict, 'unknown', file);
  }
  assert.equal(item(report('v0.257.0', 'v0.256.0'), 'exdiv-arb-page').verdict, 'compatible');
});

test('P2-7: readRollbackFacts 与 readLiveKeysShape 拒绝符号链接、目录伪装与超大文件且不泄密', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-rollback-nofollow-'));
  try {
    const targetDir = join(root, 'target-dir');
    const dataDir = join(root, 'data');
    mkdirSync(targetDir);
    mkdirSync(dataDir);
    const realSecrets = join(root, 'real-secrets.json');
    writeJson(realSecrets, { accounts: { a: { privateKey: PRIVATE_KEY } } });

    // 1) Junction / symlink at configPath & liveKeysFile must resolve to null (unknown), never 'absent'/compatible.
    const linkedConfig = join(root, 'config-link.json');
    const linkedLiveKeys = join(root, 'live-keys-link.json');
    symlinkSync(targetDir, linkedConfig, 'junction');
    symlinkSync(targetDir, linkedLiveKeys, 'junction');
    assert.equal(readLiveKeysShape(linkedLiveKeys), null, '符号链接/junction live-keys 不能误判为 absent');
    const symFacts = await readRollbackFacts({ configPath: linkedConfig, dataDir, liveKeysFile: linkedLiveKeys });
    assert.equal(symFacts.config, null);
    assert.equal(symFacts.liveKeys, null);

    // 2) Oversized (> 1 MiB) config or live-keys returns null via readBounded.
    const hugeJson = join(root, 'huge.json');
    writeFileSync(hugeJson, `{"pad":"${'x'.repeat(1024 * 1024 + 32)}","secret":"${PRIVATE_KEY}"}`);
    assert.equal(readLiveKeysShape(hugeJson), null);
    const hugeFacts = await readRollbackFacts({ configPath: hugeJson, dataDir, liveKeysFile: hugeJson });
    assert.equal(hugeFacts.config, null);
    assert.equal(hugeFacts.liveKeys, null);
    assertNoSecrets(hugeFacts);

    // 3) Non-regular entry (symlink/junction or directory) at a ROLLBACK_DATA_FILES slot in dataDir fails closed to dataFiles=null.
    symlinkSync(targetDir, join(dataDir, 'totp.json'), 'junction');
    const poisonedData = await readRollbackFacts({ dataDir });
    assert.equal(poisonedData.dataFiles, null, '数据目录状态文件被替换为链接或目录时须判未知而非不存在');
    const preview = report('v0.311.0', 'v0.310.0', poisonedData);
    assert.equal(item(preview, 'security-totp-2fa').verdict, 'unknown');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
