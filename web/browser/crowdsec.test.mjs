import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { freeze, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const now = Date.UTC(2026, 11, 12, 11, 30);
const counts = [null, 0, 1, 12, 28, 15, 37, 23, 94, 45, 22, 48, 42, 26, 19, 37, 60, 113, 89, 29, 15, 42, 19, 57];
const packets = counts.reduce((total, n) => total + (n ?? 0), 0);
const firewall = {
  id: 1, lastPull: now - 4000, firstReport: now - 75_600_000, lastReport: now - 240_000, reports: 84,
  processed: { packets: 2130540, bytes: 3951100000 },
  hours: counts.map(n => ({ packets: n, bytes: n === null ? null : n * 96 })),
  sources: [
    { origin: 'CAPI', active: 11568, packets: packets - 237, bytes: (packets - 237) * 96 },
    { origin: 'crowdsec', active: 89, packets: 237, bytes: 237 * 96 },
    { origin: 'cscli', active: 2, packets: 0, bytes: 0 },
  ],
};
const snapshot = { version: 1, sampledAt: now, firewalls: [firewall], sshAlerts: 14, lastAlert: now - 48 * 60_000 };
for (const size of [viewport, mobile]) test('拦截统计，趋势切换、缺报、陈旧与断源恢复 ' + size.width, async t => {
  let view = { now, state: 'ok', snapshot };
  const site = await serve(t, () => ({ views: { crowdsec: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/crowdsec');
  const panel = page.locator('[data-crowdsec]');
  await panel.getByText('社区黑名单').waitFor();
  assert.deepEqual(await panel.locator('.cs-summary strong').allTextContents(), [String(packets), '81.84 KiB', '11,659', '14']);
  await page.waitForFunction(() => document.querySelector('.cs-chart svg')?.viewBox.baseVal.width < 1200);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  const bars = await panel.locator('.cs-chart svg > g > rect').evaluateAll(nodes => nodes.map(n => n.height.baseVal.value));
  assert.equal(bars.length, 24);
  assert.ok(bars[0] > bars[2] && bars[1] === 0 && bars[2] > 0);
  await panel.getByText('全库 SSH 告警').waitFor();
  await panel.getByText(/等待新版采集器生成明细快照/).waitFor();
  await panel.getByLabel('每小时丢弃数据包').press('Home');
  await panel.locator('.svg-plot-tooltip').getByText(/包数未上报/).waitFor();
  await panel.getByRole('button', { name: '流量', exact: true }).click();
  assert.match(await panel.locator('.cs-chart svg').textContent(), /KiB/);
  await panel.getByLabel('每小时丢弃流量').press('End');
  await panel.locator('.svg-plot-tooltip').getByText(/57 包/).waitFor();
  const refresh = panel.getByRole('button', { name: '刷新' });
  view = { ...view, now: now + 240_000, state: 'stale' };
  await refresh.click();
  await panel.getByText(/采集已超过/).waitFor();
  assert.equal(await panel.getByText('社区黑名单').count(), 1);
  view = { now, state: 'missing', snapshot: null };
  await refresh.click();
  await panel.getByText('等待 CrowdSec 统计快照').waitFor();
  assert.equal(await panel.locator('.cs-summary').count(), 0);
  view = { now, state: 'ok', snapshot: { ...snapshot, firewalls: [{ ...firewall, reports: 0, sources: [], lastReport: null,
    firstReport: null, hours: counts.map(() => ({ bytes: null, packets: null })), processed: { packets: null, bytes: null } }] } };
  await refresh.click();
  await panel.getByText(/暂无防火墙指标/).waitFor();
  assert.equal(await panel.locator('.cs-summary strong').first().textContent(), '—');
  const other = { ...firewall, id: 7 };
  for (const firewalls of [[other, firewall], [firewall, other]]) {
    view = { now, state: 'ok', snapshot: { ...snapshot, firewalls } };
    await refresh.click();
    await page.waitForFunction(id => document.querySelector('[data-crowdsec] select option')?.value === String(id), firewalls[0].id);
    assert.equal(await panel.getByLabel('防火墙组件').inputValue(), '1');
  }
  await panel.getByLabel('防火墙组件').selectOption('7');
  await page.reload();
  await panel.getByLabel('防火墙组件').locator('option[value="7"]').waitFor({ state: 'attached' });
  assert.equal(await panel.getByLabel('防火墙组件').inputValue(), '7');
  assert.equal(await panel.getByRole('button', { name: '流量', exact: true }).getAttribute('aria-pressed'), 'true');
  view = { now, state: 'ok', snapshot };
  await refresh.click();
  await panel.getByText(/#7 已不在列表中/).waitFor();
  assert.deepEqual(await panel.locator('.cs-summary strong').allTextContents(), ['14']);
  await panel.getByLabel('防火墙组件').selectOption('1');
  await panel.getByText('社区黑名单').waitFor();
  view = { now, state: 'ok', snapshot: { ...snapshot, firewalls: [] } };
  await refresh.click();
  await panel.getByText('未发现已注册的防火墙组件').waitFor();
  assert.deepEqual(await panel.locator('.cs-summary strong').allTextContents(), ['14']);
});

const base = { alertId: 14, address: '192.0.2.105', country: 'US', asn: 64500, network: 'Example Network',
  scenario: 'crowdsecurity/ssh-bf', events: 6, at: now-2_340_000, start: now-2_356_000, end: now-2_340_000 };
const ban = { ...base, origin: 'crowdsec', decisionId: 17, until: now+12_060_000 };
const activity = { moreBans: false, moreAlerts: false, bans: [ban,
  { ...ban, address: '198.51.100.63', country: 'DE', asn: 64501, scenario: 'crowdsecurity/http-probing', at: now-3_600_000,
    alertId: 13, decisionId: 16, events: 12, until: now+2_700_000 }],
  alerts: [{ ...base, banUntil: ban.until }, { ...base, alertId: 12, address: '2001:db8::1', country: null, asn: null,
    scenario: 'crowdsecurity/ssh-slow-bf', banUntil: now-30000 }, { ...base, alertId: 10, banUntil: null }] };

for (const size of [viewport, mobile]) test('封禁与告警明细，搜索、关联、过期、分页与独立降级 ' + size.width, async t => {
  let view = { now, state: 'ok', snapshot: { ...snapshot, activity } };
  const site = await serve(t, () => ({ views: { crowdsec: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/crowdsec');
  const panel = page.locator('[data-crowdsec]'), events = panel.locator('.cs-events');
  const refresh = panel.getByRole('button', { name: '刷新' });
  const search = events.getByRole('searchbox');
  await events.getByText('SSH 暴力破解', {exact: true}).waitFor();
  assert.equal(await events.locator('details').count(), 2);
  await events.getByText(base.address).click();
  await events.getByText('Example Network · US').waitFor();
  await events.getByText('#17 · 安全引擎').waitFor();
  await events.getByText('#14', { exact: true }).waitFor();
  await events.getByText(/剩余 3 小时/).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_CROWDSEC_SHOTS) {
    await events.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await events.screenshot({ path: join(process.env.TP_CROWDSEC_SHOTS, size.width + '.png') });
  }
  await search.fill('AS64501');
  await page.reload();
  assert.equal(await search.inputValue(), 'AS64501');
  assert.equal(await events.locator('details').count(), 1);
  await events.getByText('HTTP 路径探测').waitFor();
  await search.fill('不可匹配');
  await events.getByText(/没有匹配项/).waitFor();
  await search.fill('');
  await events.getByRole('button', {name:/24 小时告警/}).click();
  await events.getByText('已过到期时间').waitFor();
  await events.getByText('无关联封禁').waitFor();
  await events.getByText('有关联封禁').waitFor();
  await events.getByRole('button', {name:/封禁快照/}).click();
  view = { ...view, now:now + 190000, state:'stale' };
  await refresh.click();
  await events.locator('.cs-until').first().getByText('历史快照').waitFor();
  assert.equal(await events.getByText(/剩余/).count(),0);
  const many = Array.from({length:20},(_,i)=>({ ...ban, address:'2001:db8:1234:4567:890a:bcde:ffff:' + i, decisionId: i+1 }));
  view = { now, state:'ok', snapshot:{ ...snapshot, firewalls:[], activity:{...activity,bans:many,moreBans:true} } };
  await refresh.click();
  await events.getByText(/仅列出最近 20 条/).waitFor();
  await events.getByRole('button',{name:'下一页'}).click();
  await events.getByText(many[5].address,{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  view = { now, state:'ok', snapshot:{...snapshot,activity:{...activity,bans:[],alerts:[]}} };
  await refresh.click();
  await panel.getByText(/没有生效的引擎或手动封禁/).waitFor();
  view = {now,state:'ok',snapshot:{ ...snapshot,activity:null }};
  await refresh.click();
  await panel.getByText(/明细暂不可用/).waitFor();
  assert.equal(await panel.locator('.cs-summary strong').first().textContent(), String(packets));
});

test('封禁到期在下一次轮询前更新，读取失败保留快照并停止显示剩余时间', async t => {
  const activityAtDeadline = { ...activity, bans: [{...ban, until: now + 3500}, activity.bans[1]] };
  const view = {now, state:'ok', snapshot:{...snapshot,activity:activityAtDeadline}};
  const site = await serve(t, () => ({views:{crowdsec:async () => view}}));
  const page = await openPage(t, browser, site);
  await freeze(page);
  await page.goto(site.origin + '/#/crowdsec');
  const panel = page.locator('[data-crowdsec]');
  await panel.getByText('剩余不足 1 分钟').waitFor();
  await page.clock.fastForward(4000);
  await panel.getByText('已过到期时间').waitFor({timeout:2000});
  await page.route('**/api/crowdsec', route => route.fulfill({status:503,body:'{}'}));
  await panel.getByRole('button', {name:'刷新'}).click();
  await panel.getByText(/读取失败，保留上次快照/).waitFor();
  await panel.locator('.cs-until').last().getByText('历史快照').waitFor();
  assert.equal(await panel.getByText(/剩余/).count(),0);
});
