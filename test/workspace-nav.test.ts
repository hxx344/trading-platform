// The side navigation's grouping (web/src/workspace-nav.ts): every address lands on one entry, the groups follow the
// unified platform plan's order and leave out workspaces with no entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { legacyPerpetualRedirect, parseRoute } from '../web/src/route-parse.ts';
import { buildCommandItems, filterCommandItems } from '../web/src/command-palette-model.ts';
import { breadcrumbOf, entryOf, navEntries, tabHref, workspaceGroups, type NavEntry } from '../web/src/workspace-nav.ts';

test('every address keeps its entry and gets the workspace of the plan', () => {
  const cases: [string, NavEntry, string][] = [
    // 默认首页为全平台总览驾驶舱 (#/overview)：#/, 空地址与未知地址（含已下线的 ASTER 配对与 aster-wick）均落于此。
    ['', 'overview', '总览与资产'], ['#/', 'overview', '总览与资产'], ['#/overview', 'overview', '总览与资产'], ['#/analytics', 'analytics', '总览与资产'], ['#/analytics/', 'analytics', '总览与资产'], ['#/pair/xau', 'overview', '总览与资产'], ['#/pair/', 'overview', '总览与资产'],
    ['#/asset', 'asset', '总览与资产'], ['#/positions', 'positions', '总览与资产'], ['#/daily-report', 'daily-report', '总览与资产'], ['#/monitor', 'monitor', '市场与机会'], ['#/perpetual', 'perpetual', '市场与机会'], ['#/perpetual/', 'perpetual', '市场与机会'], ['#/perpetual/x', 'overview', '总览与资产'], ['#/token-regime', 'token-regime', '市场与机会'], ['#/token-regime/ondo', 'token-regime', '市场与机会'], ['#/oil', 'oil', '交易中心'], ['#/hynix', 'hynix', '交易中心'], ['#/goldoil', 'goldoil', '交易中心'],
    ['#/native-spread', 'native-spread', '交易中心'], ['#/native-spread/BTCUSDT/binance/okx', 'native-spread', '交易中心'], ['#/native-spread/BTCUSDT/binance/rh-lighter', 'native-spread', '交易中心'], ['#/native-spread/KAITOUSDT/binance/variational', 'native-spread', '交易中心'],
    ['#/native-accounts', 'native-accounts', '交易中心'], ['#/native-accounts/okx', 'native-accounts', '交易中心'], ['#/native-accounts/rh-lighter', 'native-accounts', '交易中心'], ['#/native-accounts/unknown', 'overview', '总览与资产'],
    ['#/varlighter', 'varlighter', '交易中心'], ['#/varlighter/detail/var:AAPL|rh:AAPL', 'varlighter', '交易中心'], ['#/varlighter/paper', 'varlighter', '交易中心'], ['#/varlighter/ready', 'varlighter', '交易中心'],
    // 已下线的 #/cex-wick 与 #/aster-wick 均回落到总览驾驶舱。
    ['#/cex-wick', 'overview', '总览与资产'], ['#/cex-wick/universe', 'overview', '总览与资产'], ['#/cex-wick/settings', 'overview', '总览与资产'], ['#/cex-wick/history', 'overview', '总览与资产'], ['#/cex-wick/unknown', 'overview', '总览与资产'],
    ['#/aster-wick', 'overview', '总览与资产'], ['#/aster-wick/settings', 'overview', '总览与资产'],
    ['#/crossex', 'native-spread', '交易中心'], ['#/exdiv-arb', 'exdiv-arb', '交易中心'], ['#/exdiv-arb/desk', 'exdiv-arb', '交易中心'], ['#/exdiv-arb/positions', 'exdiv-arb', '交易中心'], ['#/exdiv-arb/settings', 'exdiv-arb', '交易中心'], ['#/exdiv-arb/bitget-koru', 'exdiv-arb', '交易中心'], ['#/exdiv-arb/okx-koru', 'overview', '总览与资产'], ['#/exdiv-arb/unknown', 'overview', '总览与资产'],
    ['#/mev', 'mev', '链上'], ['#/mev/opportunities', 'mev', '链上'], ['#/mev/transactions', 'mev', '链上'], ['#/mev/pools', 'mev', '链上'], ['#/mev/settings', 'mev', '链上'], ['#/mev/deploy', 'mev', '链上'], ['#/mev/unknown', 'overview', '总览与资产'],
    ['#/chain-arb', 'chain-arb', '链上'],
    ['#/onchain-discount', 'onchain-discount', '链上'],
    ['#/onchain-discount/', 'onchain-discount', '链上'],
    ['#/onchain-discount/curated:1:wtao', 'onchain-discount', '链上'],
    ['#/apyx', 'apyx', '链上'],
    ['#/cap-yt', 'cap-yt', '链上'], ['#/cap-yt/', 'cap-yt', '链上'], ['#/cap-yt/hedge', 'cap-yt', '链上'], ['#/cap-yt/market', 'cap-yt', '链上'], ['#/cap-yt/dump', 'cap-yt', '链上'], ['#/cap-yt/alerts', 'cap-yt', '链上'], ['#/cap-yt/unknown', 'overview', '总览与资产'],
    ['#/fundingbook', 'fundingbook', '策略与风险'], ['#/fundingbook/plan', 'fundingbook', '策略与风险'], ['#/fundingbook/paper', 'fundingbook', '策略与风险'], ['#/fundingbook/settings', 'fundingbook', '策略与风险'], ['#/fundingbook/unknown', 'overview', '总览与资产'],
    ['#/funding-arb', 'funding-arb', '策略与风险'], ['#/funding-arb/crypto/CAP', 'funding-arb', '策略与风险'], ['#/funding-arb/equity/AAPL', 'funding-arb', '策略与风险'], ['#/funding-arb/invalid/CAP', 'overview', '总览与资产'],
    ['#/options', 'options', '期权'], ['#/options/rfq', 'options', '期权'], ['#/options/performance', 'options', '期权'], ['#/options/iv', 'options', '期权'],
    ['#/xyz-lab', 'overview', '总览与资产'], ['#/replay', 'replay', '研究室'], ['#/replay/', 'replay', '研究室'],
    ['#/status', 'status', '系统'], ['#/logs', 'logs', '系统'], ['#/crowdsec', 'crowdsec', '系统'], ['#/audit', 'audit', '系统'], ['#/feishu-alerts', 'feishu-alerts', '系统'], ['#/settings', 'settings', '系统'], ['#/unknown', 'overview', '总览与资产'],
  ];
  for (const [hash, entry, workspace] of cases) {
    const route = parseRoute(hash);
    assert.equal(entryOf(route), entry, hash);
    assert.deepEqual(breadcrumbOf(route), { workspace, page: navEntries[entry].text }, hash);
  }
});

test('entries keep the addresses the pages had before the regrouping', () => {
  for (const [entry, { href }] of Object.entries(navEntries)) assert.equal(parseRoute(href).page, entry, href);
});

test('groups follow the plan order and leave out workspaces without an entry', () => {
  const all = workspaceGroups(new Set(Object.keys(navEntries) as NavEntry[]));
  assert.deepEqual(all.map(group => group.label), ['总览与资产', '市场与机会', '交易中心', '策略与风险', '期权', '链上', '研究室', '系统']);
  assert.deepEqual(all.find(group => group.id === 'research')!.entries, ['replay']);
  assert.deepEqual(all.find(group => group.id === 'onchain')!.entries, ['mev', 'chain-arb', 'onchain-discount', 'apyx', 'cap-yt']);
  assert.deepEqual(all.find(group => group.id === 'strategy')!.entries, ['fundingbook', 'funding-arb'], '策略与风险包含资金费组合与跨所资金费套利监控');
  assert.deepEqual(all[0]!.entries, ['overview', 'analytics', 'asset', 'positions', 'daily-report'], '总览驾驶舱在总览与资产首位，随后依次为绩效归因、资产、持仓与 AI 每日汇报');
  assert.deepEqual(all.find(group => group.id === 'market')!.entries, ['monitor', 'perpetual', 'news', 'var-screener', 'token-regime'], '市场与机会下合约价差紧随行情监控');
  assert.deepEqual(all.at(-1)!.entries, ['status', 'logs', 'crowdsec', 'audit', 'feishu-alerts', 'settings']);
  assert.deepEqual(all.find(group => group.id === 'trading')!.entries, ['oil', 'hynix', 'goldoil', 'native-spread', 'native-accounts', 'varlighter', 'exdiv-arb'], '海力士在原油之后，金油之后是跨所套利与交易账户，随后是 DEX 价差与除息套利');
  assert.deepEqual(all.map(group => group.id), ['overview', 'market', 'trading', 'strategy', 'options', 'onchain', 'research', 'system']);
  // A service with no module configured (an empty config.json is valid since the pairs were retired).
  const bare = workspaceGroups(new Set<NavEntry>(['status', 'logs', 'settings']));
  assert.deepEqual(bare.map(group => [group.label, group.entries]), [['系统', ['status', 'logs', 'settings']]]);
});

test('跨所套利只有一个导航项和命令，保留两套开关、带参地址和搜索别名', () => {
  const deep = '#/crossex/BYBIT_FUTURE_BTC_USDT/BINANCE_FUTURE_BTC_USDT';
  assert.equal(tabHref(parseRoute(deep)), deep);
  assert.equal(entryOf(parseRoute(deep)), entryOf(parseRoute('#/native-spread')));
  assert.equal(breadcrumbOf(parseRoute(deep)).page, '跨所套利');
  for (const keys of [['native-spread'], ['crossex'], ['native-spread', 'crossex']] as const) {
    const enabled = new Set<NavEntry>(keys);
    assert.deepEqual(workspaceGroups(enabled).flatMap(group => group.entries), [keys[0]]);
    const items = buildCommandItems(enabled, { currentPage: keys[0] === 'crossex' || keys.length > 1 ? 'crossex' : 'native-spread' });
    assert.deepEqual(items.map(item => [item.title, item.badge]), [['跨所套利', '当前']]);
    for (const key of ['crossex', 'native-spread'] as const) {
      const result = filterCommandItems(items, key === 'crossex' ? 'CrossEx' : '原生跨所');
      assert.deepEqual(result.map(item => item.href), enabled.has(key) ? ['#/' + key] : []);
    }
  }
});

test('P2-UI2 跨所套利速搜按旧全名、路由与前缀直达启用的通道，不混用两侧关键词', () => {
  const searches = {
    'native-spread': ['原生跨所套利', '#/native-spread', 'nativ', '原生 跨所套利'],
    crossex: ['#/crossex', '#/cross', 'cross', 'CrossE', 'cx', '跨所套利 koru', '统一保证'],
  };
  for (const keys of [[], ['native-spread'], ['crossex'], ['native-spread', 'crossex']] as const) {
    const enabled = new Set<NavEntry>(keys);
    const items = buildCommandItems(enabled, { currentPage: keys[0] });
    for (const channel of ['native-spread', 'crossex'] as const) {
      const href = navEntries[channel].href;
      for (const query of searches[channel]) {
        const matches = filterCommandItems(items, query);
        assert.deepEqual(matches.map(item => [item.page, item.href, item.subtitle, item.badge]),
          enabled.has(channel) ? [[channel, href, '交易中心 · ' + href, '当前']] : [], query);
      }
    }
    assert.deepEqual(filterCommandItems(items, '原生 cross'), []);
    assert.deepEqual(filterCommandItems(items, '跨所套利').map(item => item.page), keys.slice(0, 1));
  }
});

test('已打开页面保留已解析的子路由，不复制查询参数或未知路径', () => {
  for (const hash of [
    '#/native-spread/BTCUSDT/binance/rh-lighter', '#/native-accounts/okx', '#/token-regime/ondo', '#/onchain-discount/curated:1:wtao',
    '#/funding-arb', '#/funding-arb/crypto/CAP',
    '#/cap-yt', '#/cap-yt/hedge', '#/cap-yt/market', '#/cap-yt/dump', '#/cap-yt/alerts',
    '#/options/iv', '#/varlighter/arb', '#/varlighter?tab=maker&unused=omit', '#/perpetual', '#/replay', '#/settings', '#/unknown',
  ]) {
    const route = parseRoute(hash), href = tabHref(route);
    assert.deepEqual(parseRoute(href), route);
    assert.ok(!href.includes('?') && !href.includes('unknown'));
  }
});

test('旧合约价差深链（?monitor=perpetual#/monitor 及 #/monitor?monitor=perpetual）规范化至 #/perpetual 并保留查询参数', () => {
  assert.equal(legacyPerpetualRedirect('https://tp.local/?monitor=perpetual#/monitor'), 'https://tp.local/#/perpetual');
  assert.equal(legacyPerpetualRedirect('https://tp.local/?monitor=perpetual#/monitor/'), 'https://tp.local/#/perpetual');
  assert.equal(
    legacyPerpetualRedirect('https://tp.local/?lang=zh&monitor=perpetual&perpView=chart&chartBase=BTC&chartLong=binance%3ABTCUSDT&chartShort=bybit%3ABTCUSDT&chartDays=7#/monitor'),
    'https://tp.local/?lang=zh&perpView=chart&chartBase=BTC&chartLong=binance%3ABTCUSDT&chartShort=bybit%3ABTCUSDT&chartDays=7#/perpetual',
  );
  assert.equal(
    legacyPerpetualRedirect('https://tp.local/?monitor=perpetual&perpView=positions&symbol=ETH#/monitor'),
    'https://tp.local/?perpView=positions&symbol=ETH#/perpetual',
  );
  assert.equal(
    legacyPerpetualRedirect('https://tp.local/#/monitor?monitor=perpetual&perpView=funding-ranking'),
    'https://tp.local/?perpView=funding-ranking#/perpetual',
  );
  assert.equal(
    legacyPerpetualRedirect('https://tp.local/?monitor=perpetual&perpView=positions#/perpetual'),
    'https://tp.local/?perpView=positions#/perpetual',
  );
  for (const unchanged of [
    'https://tp.local/#/monitor',
    'https://tp.local/?monitor=oil#/monitor',
    'https://tp.local/?perpView=chart#/monitor',
    'https://tp.local/?perpView=positions#/perpetual',
    'https://tp.local/#/monitor?monitor=oil',
    'not-a-valid-url',
  ]) {
    assert.equal(legacyPerpetualRedirect(unchanged), null, unchanged);
  }
});
