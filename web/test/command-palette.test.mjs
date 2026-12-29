// UX-3 全局快捷命令面板（command-palette-model）与 UX-4 总览风险置顶排序（overview-model）纯单测。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCommandItems, filterCommandItems, isEditableTarget } from '../src/command-palette-model.ts';
import { isAbnormalStrategy, sortStrategiesByRisk, strategyRiskRank } from '../src/overview/overview-model.ts';

test('UX-3：命令面板构建仅包含可用模块与急停动作，支持中英文别名多词搜索与排序', () => {
  const available = new Set(['overview', 'monitor', 'perpetual', 'crossex', 'oil', 'apyx', 'logs', 'audit']);
  const items = buildCommandItems(available, { hasKillSwitch: true, currentPage: 'overview' });
  assert.equal(items.length, 9);
  assert.equal(items.find(it => it.page === 'overview')?.badge, '当前');
  assert.equal(items.find(it => it.action === 'kill-switch')?.badge, '高危');
  assert.equal(items.find(it => it.page === 'mev'), undefined, '未启用的模块不应出现在命令面板');

  assert.equal(filterCommandItems(items, '合约价差')[0]?.page, 'perpetual');
  assert.equal(filterCommandItems(items, 'perpetual')[0]?.page, 'perpetual');
  assert.equal(filterCommandItems(items, '行情监控')[0]?.page, 'monitor');

  assert.equal(filterCommandItems(items, 'crossex')[0]?.page, 'crossex');
  assert.equal(filterCommandItems(items, 'koru')[0]?.page, 'crossex');
  assert.equal(filterCommandItems(items, '原油')[0]?.page, 'oil');
  assert.equal(filterCommandItems(items, 'bz cl')[0]?.page, 'oil');
  assert.equal(filterCommandItems(items, 'morpho')[0]?.page, 'apyx');
  assert.equal(filterCommandItems(items, '急停')[0]?.action, 'kill-switch');
  assert.equal(filterCommandItems(items, 'kill')[0]?.action, 'kill-switch');
  assert.deepEqual(filterCommandItems(items, 'no-such-module-xyz'), []);

  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON', isContentEditable: false }), false);
  assert.equal(isEditableTarget(null), false);
});

test('UX-4：总览策略卡按风险水位置顶（danger > warn/attention/degraded > running > idle/stopped）与异常判定', () => {
  const mk = (key, state, level, attentionCount = 0) => ({
    key,
    label: key,
    href: '#/' + key,
    enabled: true,
    state,
    level,
    activeCount: 1,
    attentionCount,
    pendingCount: 0,
    summary: '',
    canKillSwitch: true,
  });
  const idle = mk('idle', 'stopped', 'normal');
  const runningOk = mk('ok', 'running', 'normal');
  const warnCard = mk('warn', 'running', 'warn');
  const attentionCard = mk('attn', 'attention', 'normal', 1);
  const dangerRunning = mk('apyx-loop', 'running', 'danger');
  const dangerAttention = mk('cx-danger', 'attention', 'danger', 1);

  assert.equal(isAbnormalStrategy(idle), false);
  assert.equal(isAbnormalStrategy(runningOk), false);
  assert.equal(isAbnormalStrategy(warnCard), true);
  assert.equal(isAbnormalStrategy(attentionCard), true);
  assert.equal(isAbnormalStrategy(dangerRunning), true);

  assert.ok(strategyRiskRank(dangerRunning) < strategyRiskRank(warnCard));
  assert.ok(strategyRiskRank(warnCard) < strategyRiskRank(runningOk));
  assert.ok(strategyRiskRank(runningOk) < strategyRiskRank(idle));

  const sorted = sortStrategiesByRisk([idle, runningOk, warnCard, attentionCard, dangerRunning, dangerAttention]);
  assert.deepEqual(sorted.map(s => s.key), ['cx-danger', 'apyx-loop', 'attn', 'warn', 'ok', 'idle']);
});
