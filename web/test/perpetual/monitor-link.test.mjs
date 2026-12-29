// M-5c: the workbench's chart URL next to this page's hash route (web/src/monitor-link.ts and perpetual-chart-state.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedMonitorTab, perpetualChartLink, perpetualWorkspaceLink, withoutMonitorLink } from '../../src/monitor/monitor-link.ts';
import { perpetualChartUrl, readPerpetualChartSelection } from '../../src/monitor-perpetual/perpetual-chart-state.ts';

const selected = { base: 'ETH', longKey: 'binance:ETHUSDT', shortKey: 'bybit:ETHUSDT', days: 7 };

test('图表地址：查询参数放在 #/monitor 之前，hash 与其它参数保留，读回同一组合', () => {
  const href = perpetualChartUrl('https://tp.local/?lang=zh#/monitor', selected);
  const url = new URL(href);
  assert.equal(url.hash, '#/monitor');
  assert.equal(url.searchParams.get('lang'), 'zh');
  assert.equal(linkedMonitorTab(href), 'perpetual');
  assert.deepEqual(readPerpetualChartSelection(url.searchParams), selected);
  const swapped = new URL(perpetualChartUrl(href, { ...selected, longKey: selected.shortKey, shortKey: selected.longKey, days: 30 }));
  assert.equal(swapped.hash, '#/monitor');
  assert.deepEqual(readPerpetualChartSelection(swapped.searchParams), { ...selected, longKey: selected.shortKey, shortKey: selected.longKey, days: 30 });
});

test('离开图表或切换市场：去掉 monitor 与全部图表参数，hash 与其它参数保留', () => {
  const href = perpetualChartUrl('https://tp.local/?lang=zh#/monitor', selected);
  const left = withoutMonitorLink(href);
  assert.equal(left, 'https://tp.local/?lang=zh#/monitor');
  assert.equal(linkedMonitorTab(left), null);
  assert.equal(withoutMonitorLink('https://tp.local/#/options'), 'https://tp.local/#/options', '没有图表参数时不变');
});

test('无效链接：窗口或合约不合规时读不出组合（页面显示空态）', () => {
  for (const query of ['monitor=perpetual&perpView=chart', 'monitor=perpetual&perpView=chart&chartBase=ETH&chartLong=binance%3AETHUSDT&chartShort=bybit%3AETHUSDT&chartDays=5',
    'monitor=perpetual&perpView=chart&chartBase=ETH&chartLong=binance%3AETHUSDT&chartShort=binance%3AETHUSDT&chartDays=7']) {
    const url = new URL(`https://tp.local/?${query}#/monitor`);
    assert.equal(linkedMonitorTab(url.href), 'perpetual');
    assert.equal(readPerpetualChartSelection(url.searchParams), null, query);
  }
  assert.equal(linkedMonitorTab('not a url'), null);
});

test('独立合约价差页图表链接：去掉 monitor 参数并保留图表参数与 #/perpetual hash', () => {
  const href = perpetualChartLink('https://tp.local/?lang=zh&monitor=perpetual#/perpetual', selected);
  const url = new URL(href);
  assert.equal(url.hash, '#/perpetual');
  assert.equal(url.searchParams.get('lang'), 'zh');
  assert.equal(url.searchParams.get('monitor'), null);
  assert.deepEqual(readPerpetualChartSelection(url.searchParams), selected);
  assert.equal(perpetualChartLink(href, null), 'https://tp.local/?lang=zh#/perpetual');
});

test('M-5e1 持仓跟踪与资金费排行：在 #/perpetual 上只保留 perpView、不写 monitor=perpetual；回到发现机会全部去掉', () => {
  const chart = perpetualChartUrl('https://tp.local/?lang=zh#/perpetual', selected);
  const positions = new URL(perpetualWorkspaceLink(chart, 'positions'));
  assert.equal(positions.searchParams.get('monitor'), null);
  assert.equal(positions.searchParams.get('perpView'), 'positions');
  assert.equal(readPerpetualChartSelection(positions.searchParams), null);
  assert.equal(positions.hash, '#/perpetual');
  assert.equal(linkedMonitorTab(positions.href), null);
  const ranking = new URL(perpetualWorkspaceLink(positions.href, 'funding-ranking'));
  assert.equal(ranking.searchParams.get('monitor'), null);
  assert.equal(ranking.searchParams.get('perpView'), 'funding-ranking');
  assert.equal(perpetualWorkspaceLink(ranking.href, 'opportunities'), 'https://tp.local/?lang=zh#/perpetual');
});

test('#104 P2 & P3: createPerpetualDisplay.takePending 取消隐藏期待发定时器并保留缓存帧；粘性列阴影令牌与 Apyx 部署局部 LazyBoundary 对齐', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { createPerpetualDisplay } = await import('../../src/monitor-perpetual/perpetual-display.ts');

  let clock = 1_000;
  const scheduled = [];
  const cancelled = [];
  const published = [];
  const display = createPerpetualDisplay({
    onData: snap => published.push(snap),
    now: () => clock,
    schedule: (cb, ms) => { const id = { cb, ms }; scheduled.push(id); return id; },
    cancel: id => cancelled.push(id),
  });

  const snap1 = { generatedAt: 1, streamId: 's1', quotes: [] };
  const snap2 = { generatedAt: 2, streamId: 's1', quotes: [] };
  display.accept(snap1); // 首次立即发布
  assert.equal(published.length, 1);
  clock += 50; // < 200ms 节流期
  display.accept(snap2);
  assert.equal(scheduled.length, 1, '第 2 帧进入 200ms 节流定时器');
  assert.equal(published.length, 1);

  // 切后台时 takePending 立即取消定时器并取出未发布帧，防止隐藏期间触发 React 提交
  const taken = display.takePending();
  assert.strictEqual(taken, snap2);
  assert.equal(cancelled.length, 1);
  assert.equal(display.takePending(), null);

  const feedSrc = readFileSync(fileURLToPath(new URL('../../src/monitor-perpetual/use-perpetual-feed.ts', import.meta.url)), 'utf8');
  assert.match(feedSrc, /hiddenConnection/);
  assert.match(feedSrc, /hiddenError/);
  assert.match(feedSrc, /publisher\.takePending\(\)/);

  const walletTabSrc = readFileSync(fileURLToPath(new URL('../../src/ApyxWalletTab.tsx', import.meta.url)), 'utf8');
  const loopBindSrc = readFileSync(fileURLToPath(new URL('../../src/apyx-loop/FlashLoopBindSection.tsx', import.meta.url)), 'utf8');
  assert.match(walletTabSrc, /<LazyBoundary what="金库一键部署面板"/);
  assert.match(loopBindSrc, /<LazyBoundary what="金库一键部署面板"/);

  const tokensCss = readFileSync(fileURLToPath(new URL('../../src/tokens.css', import.meta.url)), 'utf8');
  const spreadCss = readFileSync(fileURLToPath(new URL('../../src/monitor-perpetual/spread-monitor.css', import.meta.url)), 'utf8');
  assert.match(tokensCss, /--shadow-sticky-left:/);
  assert.match(spreadCss, /var\(--shadow-sticky-left\)/);
  assert.doesNotMatch(spreadCss, /rgba\(0,\s*0,\s*0,\s*\.55\)/);
});
