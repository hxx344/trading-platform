// The side navigation's grouping (web/src/workspace-nav.ts): every address lands on one entry, the groups follow the
// unified platform plan's order and leave out workspaces with no entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute } from '../web/src/route-parse.ts';
import { breadcrumbOf, entryOf, navEntries, workspaceGroups, type NavEntry } from '../web/src/workspace-nav.ts';

test('every address keeps its entry and gets the workspace of the plan', () => {
  const cases: [string, NavEntry, string][] = [
    ['', 'pairs', '策略与风险'], ['#/', 'pairs', '策略与风险'], ['#/pair/xau', 'pairs', '策略与风险'], ['#/pair/', 'pairs', '策略与风险'],
    ['#/asset', 'asset', '总览与资产'], ['#/positions', 'positions', '总览与资产'], ['#/daily-report', 'daily-report', '总览与资产'], ['#/monitor', 'monitor', '市场与机会'], ['#/oil', 'oil', '交易中心'], ['#/hynix', 'hynix', '交易中心'], ['#/goldoil', 'goldoil', '交易中心'],
    ['#/native-spread', 'native-spread', '交易中心'], ['#/native-spread/BTCUSDT/binance/okx', 'native-spread', '交易中心'], ['#/native-spread/KAITOUSDT/binance/variational', 'native-spread', '交易中心'],
    ['#/crossex', 'crossex', '交易中心'], ['#/crossex/trade', 'crossex', '交易中心'], ['#/crossex/hedge', 'crossex', '交易中心'],
    ['#/crossex/orders', 'crossex', '交易中心'], ['#/crossex/settings', 'crossex', '交易中心'],
    ['#/varlighter', 'varlighter', '交易中心'], ['#/varlighter/detail/var:AAPL|rh:AAPL', 'varlighter', '交易中心'], ['#/varlighter/paper', 'varlighter', '交易中心'], ['#/varlighter/ready', 'varlighter', '交易中心'],
    ['#/aster-wick', 'aster-wick', '交易中心'], ['#/aster-wick/universe', 'aster-wick', '交易中心'], ['#/aster-wick/settings', 'aster-wick', '交易中心'], ['#/aster-wick/history', 'aster-wick', '交易中心'], ['#/aster-wick/unknown', 'pairs', '策略与风险'],
    ['#/mev', 'mev', '链上'], ['#/mev/opportunities', 'mev', '链上'], ['#/mev/transactions', 'mev', '链上'], ['#/mev/pools', 'mev', '链上'], ['#/mev/settings', 'mev', '链上'], ['#/mev/deploy', 'mev', '链上'], ['#/mev/unknown', 'pairs', '策略与风险'],
    ['#/chain-arb', 'chain-arb', '链上'],
    ['#/apyx', 'apyx', '链上'],
    ['#/fundingbook', 'fundingbook', '策略与风险'], ['#/fundingbook/plan', 'fundingbook', '策略与风险'], ['#/fundingbook/paper', 'fundingbook', '策略与风险'], ['#/fundingbook/settings', 'fundingbook', '策略与风险'], ['#/fundingbook/unknown', 'pairs', '策略与风险'],
    ['#/options', 'options', '期权'], ['#/options/rfq', 'options', '期权'], ['#/options/performance', 'options', '期权'], ['#/options/iv', 'options', '期权'],
    ['#/status', 'status', '系统'], ['#/logs', 'logs', '系统'], ['#/feishu-alerts', 'feishu-alerts', '系统'], ['#/settings', 'settings', '系统'], ['#/unknown', 'pairs', '策略与风险'],
  ];
  for (const [hash, entry, workspace] of cases) {
    const route = parseRoute(hash);
    assert.equal(entryOf(route), entry, hash);
    assert.deepEqual(breadcrumbOf(route), { workspace, page: navEntries[entry].text }, hash);
  }
});

test('entries keep the addresses the pages had before the regrouping', () => {
  for (const [entry, { href }] of Object.entries(navEntries)) assert.equal(entryOf(parseRoute(href)), entry, href);
});

test('groups follow the plan order and leave out workspaces without an entry', () => {
  const all = workspaceGroups(new Set(Object.keys(navEntries) as NavEntry[]));
  assert.deepEqual(all.map(group => group.label), ['总览与资产', '市场与机会', '交易中心', '策略与风险', '期权', '链上', '系统']);
  assert.deepEqual(all.find(group => group.id === 'onchain')!.entries, ['mev', 'chain-arb', 'apyx']);
  assert.deepEqual(all.find(group => group.id === 'strategy')!.entries, ['pairs', 'fundingbook'], '资金费组合在配对组之后');
  assert.deepEqual(all[0]!.entries, ['asset', 'positions', 'daily-report'], '持仓在资产之后，AI 每日汇报在持仓之后');
  assert.deepEqual(all.at(-1)!.entries, ['status', 'logs', 'feishu-alerts', 'settings']);
  assert.deepEqual(all.find(group => group.id === 'trading')!.entries, ['oil', 'hynix', 'goldoil', 'native-spread', 'crossex', 'ondo', 'varlighter', 'aster-wick'], '海力士在原油之后，金油之后依次是原生跨所与 CrossEx，Ondo 之后是 DEX 价差与 Aster 接针');
  assert.deepEqual(all.map(group => group.id), ['overview', 'market', 'trading', 'strategy', 'options', 'onchain', 'system']);
  // A service with only the ASTER pairs (no oil, options, monitor, asset or CrossEx configured).
  const bare = workspaceGroups(new Set<NavEntry>(['pairs', 'status', 'logs', 'settings']));
  assert.deepEqual(bare.map(group => [group.label, group.entries]), [['策略与风险', ['pairs']], ['系统', ['status', 'logs', 'settings']]]);
});
