import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultEventDraft, filterAndSortEvents, formatBp, formatCountdown,
  formatCutoffUtc8, validateEventDraft,
} from '../src/exdiv-arb-form.ts';
import { parseRoute } from '../src/route-parse.ts';
import { breadcrumbOf, navEntries } from '../src/workspace-nav.ts';

test('除息套利前端路由与侧栏导航解析正确', () => {
  assert.deepEqual(parseRoute('#/exdiv-arb'), { page: 'exdiv-arb', tab: 'opportunities' });
  assert.deepEqual(parseRoute('#/exdiv-arb/desk'), { page: 'exdiv-arb', tab: 'desk' });
  assert.deepEqual(parseRoute('#/exdiv-arb/positions'), { page: 'exdiv-arb', tab: 'positions' });
  assert.deepEqual(parseRoute('#/exdiv-arb/settings'), { page: 'exdiv-arb', tab: 'settings' });
  assert.equal(navEntries['exdiv-arb'].workspace, 'trading');
  assert.deepEqual(breadcrumbOf({ page: 'exdiv-arb', tab: 'desk' }), { workspace: '交易中心', page: '除息套利' });
});

test('除息事件表单校验覆盖路径 A/B/C 与非法输入拦截', () => {
  const bad = validateEventDraft(defaultEventDraft('B'));
  assert.equal(bad.ok, false);

  const okC = validateEventDraft({
    path: 'C',
    name: 'URNM 跨所',
    issuer: 'Sprott',
    exDate: '2026-12-17',
    leg1Symbol: 'xyz:URNM',
    leg1DividendUsd: '2.3',
    leg2Symbol: 'URNMUSDT',
    leg2DividendUsd: '0',
    hedgeRatio: '1',
    notes: '年度分红',
    enabled: true,
  });
  assert.equal(okC.ok, true);
  if (okC.ok) {
    assert.equal(okC.payload.leg1DividendUsd, 2.3);
    assert.equal(okC.payload.leg2DividendUsd, 0);
  }
});

test('机会榜格式化与排序将未来高净收益机会排在前面', () => {
  assert.equal(formatBp(123.45), '+123.5 bp');
  assert.equal(formatCountdown(90 * 60_000), '距切价 1时 30分');
  assert.equal(formatCutoffUtc8(Date.UTC(2026, 11, 29, 1, 0, 0)), '2026-12-29 09:00 UTC+8');

  const row = (id, path, netYieldLeg1Bp, msToCutoff) => ({
    event: { id, path, enabled: true, cutoffUtcMs: 1000 },
    quote: null,
    pricing: { netYieldLeg1Bp, msToCutoff },
    autoRule: null,
    openPositionCount: 0,
    openNotionalLeg1Usd: 0,
  });
  const sorted = filterAndSortEvents([
    row('past', 'A', 500, -1000),
    row('low', 'B', 50, 3_600_000),
    row('high', 'C', 420, 3_600_000),
  ], 'ALL', true);
  assert.deepEqual(sorted.map(r => r.event.id), ['high', 'low', 'past']);
});
