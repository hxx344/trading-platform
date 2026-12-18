// The import panel's choices as the page request and the question before it (web/src/import-form.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertsAvailable, assetAvailable, confirmText, defaultAssetOwner, importBody, monitorAvailable, restarts, variationalAvailable, type AssetItem, type ImportChoices, type MonitorAlertsItem, type MonitorItem } from '../web/src/settings/import-form.ts';
import { parseImportBody } from '../src/service/import-handoff.ts';

const NONE: ImportChoices = { oil: [], options: null, monitor: false, monitorAlerts: null, monitorVariational: null, assetOwner: null };
const owner = (name: string, importable = true) => ({ owner: name, assets: 1, snapshots: 1, lastDaily: null, importable, detail: '' });
const asset = (owners: ReturnType<typeof owner>[], enabled = false): AssetItem => ({ status: 'skipped', enabled, owner: null, ledger: '/wb/modules/asset/ledger.sqlite', owners, more: 0, last: null, lastProblem: null, detail: '' });

test('导入面板：勾选项转成页面请求，服务端校验照单接受；什么都没勾时不发', () => {
  assert.equal(importBody(NONE), null);
  const all: ImportChoices = { oil: ['Binance ***1234'], options: 'Bybit ***9999', monitor: true, monitorAlerts: { tiers: 2, robot: true, robotChanges: true }, monitorVariational: { replaces: false }, assetOwner: 'alice' };
  const body = importBody(all)!;
  assert.deepEqual(body, { action: 'import', oil: true, options: true, monitor: true, monitorAlerts: true, monitorVariational: true, asset: true, assetOwner: 'alice' });
  assert.deepEqual(parseImportBody(body), body);
  // ASTER 配对已下线（docs/pair-removal.md）：未刷新的旧页面带空 pairs 照收并丢掉，带配对的拒绝。
  assert.deepEqual(parseImportBody({ ...body, pairs: [] }), body);
  assert.throws(() => parseImportBody({ ...body, pairs: ['p1'] }), /ASTER 配对已下线/);
  for (const only of [{ monitor: true }, { assetOwner: 'bob' }, { monitorAlerts: { tiers: 1, robot: false, robotChanges: false } }, { monitorVariational: { replaces: true } }] as Partial<ImportChoices>[]) {
    const single = importBody({ ...NONE, ...only })!;
    assert.deepEqual(parseImportBody(single), single, JSON.stringify(only));
  }
});

test('导入面板：只有一个可导入的用户时默认选中；行情监控只在可启用时可勾选', () => {
  assert.equal(defaultAssetOwner(asset([owner('alice')])), 'alice');
  assert.equal(defaultAssetOwner(asset([owner('alice'), owner('bob', false)])), 'alice');
  assert.equal(defaultAssetOwner(asset([owner('alice'), owner('bob')])), null);
  assert.equal(defaultAssetOwner(undefined), null);
  assert.equal(assetAvailable(asset([owner('alice', false)])), false);
  assert.equal(assetAvailable(asset([owner('alice')])), true);
  assert.equal(monitorAvailable({ status: 'skipped', enabled: true, shares: { outstanding: 12.7, diluted: 16.7 }, workbench: false, detail: '' }), false);
});

test('导入面板：只重新导入已启用的资产账本时不重启，确认文字说明替换与失败行为', () => {
  const ledgerOnly = { ...NONE, assetOwner: 'alice' };
  assert.equal(restarts(ledgerOnly, true), false);
  assert.match(confirmText(ledgerOnly, true), /^重新导入资产账本（用户 alice）？整体替换.*不重启服务/);
  assert.equal(restarts(ledgerOnly, false), true);
  assert.match(confirmText(ledgerOnly, false), /^导入 资产账本（用户 alice） 并重启本服务？.*已写入的账本保留/);
  const mixed = confirmText({ ...NONE, oil: ['Binance ***1234'], monitor: true }, false);
  assert.match(mixed, /^导入 原油执行账户（Binance \*\*\*1234） 与 行情监控 并重启本服务？重启约半分钟，期间本服务暂时不可用。/);
  assert.match(mixed, /名义金额上限.*公开行情（不需要密钥）/);
  assert.doesNotMatch(mixed, /配对|划转|ADL/);
});

const monitorItem = (status: 'added' | 'skipped', enabled: boolean): MonitorItem => ({ status, enabled, shares: { outstanding: 12.7, diluted: 16.7 }, workbench: true, detail: '' });
const alertsItem = (status: 'added' | 'skipped'): MonitorAlertsItem => ({ status, markets: [], robot: { imported: true, problem: null, replaces: false, changes: true }, detail: '' });

test('导入面板：告警只在行情监控已启用或同时勾选启用时可勾，请求总带上 monitor', () => {
  assert.equal(alertsAvailable(alertsItem('added'), monitorItem('skipped', true), false), true, '已启用');
  assert.equal(alertsAvailable(alertsItem('added'), monitorItem('added', false), false), false, '未勾选启用');
  assert.equal(alertsAvailable(alertsItem('added'), monitorItem('added', false), true), true, '同时启用');
  assert.equal(alertsAvailable(alertsItem('added'), monitorItem('added', true), false), false, '已启用但这次会补上市场：须同时勾选，否则请求带 monitor 却说不重启');
  assert.equal(alertsAvailable(alertsItem('added'), monitorItem('added', true), true), true, '补上市场并同时勾选');
  assert.equal(alertsAvailable(alertsItem('skipped'), monitorItem('skipped', true), false), false, '没有可导入的');
  const body = importBody({ ...NONE, monitorAlerts: { tiers: 1, robot: true, robotChanges: false } })!;
  assert.deepEqual(body, { action: 'import', monitor: true, monitorAlerts: true });
  assert.throws(() => parseImportBody({ action: 'import', pairs: [], monitorAlerts: true }), /须和 monitor 一起使用/);
});

test('导入面板：只导入档位（机器人不变）时不重启；机器人要改时重启并说明', () => {
  const tiersOnly = { ...NONE, monitorAlerts: { tiers: 2, robot: true, robotChanges: false } };
  assert.equal(restarts(tiersOnly, false), false);
  assert.match(confirmText(tiersOnly, false), /^重新导入行情告警？导入的告警档位替换本服务现有.*10 秒内换上.*配置不变，不重启服务。$/);
  const withLedger = confirmText({ ...tiersOnly, assetOwner: 'alice' }, true);
  assert.match(withLedger, /^重新导入资产账本（用户 alice） 与 行情告警？整体替换本服务现有的资产账本；导入的告警档位/);
  const robot = { ...NONE, monitorAlerts: { tiers: 0, robot: true, robotChanges: true } };
  assert.equal(restarts(robot, false), true);
  const text = confirmText(robot, false);
  assert.match(text, /^导入 行情告警与机器人 并重启本服务？/);
  assert.match(text, /改发工作台行情监控的机器人（secrets\.json 的 feishuMonitor）/);
  assert.doesNotMatch(text, /替换本服务现有的原油/, '没有档位时不提档位');
});

test('导入面板：Var token 须随行情监控一起发，只导入 token 时不重启服务', () => {
  const tokenOnly: ImportChoices = { ...NONE, monitorVariational: { replaces: true } };
  assert.deepEqual(importBody(tokenOnly), { action: 'import', monitor: true, monitorVariational: true });
  assert.equal(restarts(tokenOnly, false), false);
  assert.match(confirmText(tokenOnly, false), /^导入 Var token？工作台的 Var token 写入本服务，替换现有的，行情监控下一次读取即用它。配置不变，不重启服务。$/);
  assert.match(confirmText({ ...NONE, monitorVariational: { replaces: false } }, false), /^导入 Var token？工作台的 Var token 写入本服务，行情监控下一次读取即用它。配置不变，不重启服务。$/);
  assert.match(confirmText({ ...tokenOnly, assetOwner: 'alice' }, true), /^重新导入资产账本（用户 alice），并导入 Var token？整体替换/);
  // M-5e2: the records go with the monitor too and, alone or with the token, restart nothing.
  const recordsOnly: ImportChoices = { ...NONE, monitorPaper: { added: 3 } };
  assert.deepEqual(importBody(recordsOnly), { action: 'import', monitor: true, monitorPaper: true });
  assert.equal(restarts(recordsOnly, false), false);
  assert.equal(confirmText(recordsOnly, false), '导入 持仓记录？工作台的 3 条持仓记录写入待载入文件，行情监控下一次检查时载入（合约价差采集关闭时在下次开启时），本服务已有的记录保留。配置不变，不重启服务。');
  assert.match(confirmText({ ...recordsOnly, monitorVariational: { replaces: false } }, false), /^导入 Var token 与 持仓记录？工作台的 Var token 写入本服务[^]*工作台的 3 条持仓记录写入待载入文件/);
  assert.match(confirmText({ ...recordsOnly, monitor: true }, false), /^导入 行情监控 与 持仓记录 并重启本服务？[^]*工作台的 3 条持仓记录写入待载入文件，服务启动时载入，本服务已有的记录保留。/);
  const paperBound: import('../web/src/settings/import-form.ts').MonitorPaperItem = {} as import('../src/service/import-monitor-paper.ts').MonitorPaperItem;
  void paperBound;
  // The page's copy of the helper's item stays the same shape.
  const bound: import('../web/src/settings/import-form.ts').MonitorVariationalItem = {} as import('../src/service/import-monitor-variational.ts').MonitorVariationalItem;
  void bound;
  assert.match(confirmText({ ...tokenOnly, monitor: true }, false), /^导入 行情监控 与 Var token 并重启本服务？/);
  assert.throws(() => parseImportBody({ action: 'import', monitorVariational: true }), /须和 monitor 一起使用/);
  assert.throws(() => parseImportBody({ action: 'import', monitor: true, monitorVariational: false }), /只能是 true/);
  const item = { status: 'added' as const, workbenchExpiresAt: '2026-12-01T00:00:00.000Z', problem: null, current: null, replaces: false, detail: '' };
  const enabled = { status: 'skipped' as const, enabled: true, shares: { outstanding: 12.7, diluted: 16.7 }, workbench: true, detail: '' };
  const fresh = { ...enabled, status: 'added' as const, enabled: false };
  assert.equal(variationalAvailable(item, enabled, false), true);
  assert.equal(variationalAvailable(item, fresh, false), false);
  assert.equal(variationalAvailable(item, fresh, true), true);
  assert.equal(variationalAvailable({ ...item, status: 'skipped' }, enabled, true), false);
});
