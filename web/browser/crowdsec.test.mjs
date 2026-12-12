import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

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
  if (process.env.TP_CROWDSEC_SHOTS) await page.screenshot({ path: join(process.env.TP_CROWDSEC_SHOTS, size.width + '.png'), fullPage: true });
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
