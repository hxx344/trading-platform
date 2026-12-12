// 独立「交易账户」模块（#/native-accounts）与精简后的「原生跨所套利」页（#/native-spread）真实无头 Chrome 验收。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const SHELL = {
  generation: 1,
  retired: false,
  transport: 'live',
  modules: { nativeSpread: true, varScreener: true },
  monitor: null,
};

function emptyVenueView() {
  return { available: true, configured: false, status: 'missing', savedAt: null, credentialVersion: 0, warnings: [], error: '' };
}

async function mountMockApi(page, { okxManaged = false } = {}) {
  let okxState = okxManaged
    ? {
        available: true, configured: true, status: 'ready', managed: true, managedBy: 'oil', oilDisabled: false,
        apiKeyMasked: null, userIdMasked: '2026…8888', accountMode: 'cross', savedAt: null, credentialVersion: 0, warnings: [], versionUnsaved: false, error: '',
      }
    : {
        available: true, configured: false, status: 'missing', managed: false,
        apiKeyMasked: null, userIdMasked: null, accountMode: null, savedAt: null, credentialVersion: 0, warnings: [], versionUnsaved: false, error: '',
      };

  const boundVenues = () => (okxState.configured ? ['binance', 'okx'] : ['binance']);

  await page.route('**/api/shell', route => json(route, SHELL));
  await page.route('**/api/read-token', route => json(route, { tokens: [], max: 5, error: null }));
  await page.route('**/api/update', route => json(route, {
    available: false, attention: false, checkedAt: '2026-12-12T08:00:00Z',
    current: { version: '0.269.0' }, latest: { version: '0.269.0' }, job: null,
  }));
  await page.route('**/api/native-spread/state', route => json(route, {
    venues: boundVenues(),
    transport: 'live',
    error: null,
    rules: [],
    jobs: [],
    portfolio: {
      now: Date.now(), readAt: Date.now(), readEveryMs: 15_000, timeoutMs: 10_000,
      accounts: [], pairs: [], legs: [], unmatched: [],
      summary: { configuredAccounts: boundVenues().length, complete: true, balanceComplete: true, byPositionCurrency: [], pairCount: 0, legCount: 0, unmatchedCount: 0, byCurrency: [] },
    },
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: ['BTCUSDT', 'ETHUSDT'], core: ['BTCUSDT', 'ETHUSDT'], source: 'static' }));
  await page.route('**/api/native-spread/details*', route => json(route, { code: 'not_ready', message: '预览详情占位' }, 503));
  await page.route('**/api/native-spread/refresh', route => json(route, { ok: true }));
  await page.route('**/api/native-spread/cex-accounts', route => json(route, {
    binance: { venue: 'binance', managedByOil: true, oilDisabled: false, active: true, accountIdMasked: 'bn12…7890', accountMode: 'standard' },
    bybit: { venue: 'bybit', managedByOil: false, oilDisabled: false, active: false, accountIdMasked: null, accountMode: null },
    okx: { venue: 'okx', managedByOil: okxManaged, oilDisabled: false, active: okxManaged, accountIdMasked: okxManaged ? okxState.userIdMasked : null, accountMode: okxManaged ? okxState.accountMode : null },
  }));
  await page.route('**/api/native-spread/var-session', route => json(route, { available: true, configured: false, status: 'missing', addressMasked: null, expiresAt: null, error: '' }));
  await page.route('**/api/native-spread/hl-account', route => json(route, { available: true, configured: false, status: 'missing', addressMasked: null, masterMasked: null, agentMasked: null, validUntil: null, updatedAt: null, credentialVersion: 0, error: '' }));
  for (const venue of ['aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz']) {
    await page.route(`**/api/native-spread/${venue}-account`, route => json(route, emptyVenueView()));
  }
  await page.route('**/api/native-spread/okx-account', async route => {
    if (route.request().method() === 'POST') {
      if (okxManaged) {
        return json(route, { code: 'okx_managed_by_oil', message: 'OKX 账户已由执行账户配置托管' }, 409);
      }
      const body = route.request().postDataJSON();
      okxState = {
        available: true, configured: true, status: 'ready', managed: false,
        apiKeyMasked: 'okx_…9999', userIdMasked: '2026…8888',
        accountMode: body.accountMode === 'isolated' ? 'isolated' : 'cross',
        savedAt: '2026-12-12T08:00:00.000Z', credentialVersion: (okxState.credentialVersion || 0) + 1,
        warnings: [], versionUnsaved: false, error: '',
      };
      return json(route, okxState);
    }
    return json(route, okxState);
  });
  await page.route('**/api/native-spread/okx-account/remove', route => {
    okxState = {
      available: true, configured: false, status: 'missing', managed: false,
      apiKeyMasked: null, userIdMasked: null, accountMode: null, savedAt: null,
      credentialVersion: okxState.credentialVersion, warnings: [], versionUnsaved: false, error: '',
    };
    return json(route, okxState);
  });
}

describe('standalone native accounts module & streamlined native spread page', { concurrency: 2 }, () => {
  test('桌面 1280×800：交易账户页 11 所展示、OKX 逐仓保存与移除、以及原生跨所页精简跳转', async t => {
    const site = await serve(t);
    const page = await openPage(t, browser, site, viewport);
    await mountMockApi(page, { okxManaged: false });

    // 1) 原生跨所页顶部精简为单条概览，未绑定 OKX 时引导直达 #/native-accounts/okx
    await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/okx');
    await page.getByRole('heading', { name: '原生跨所套利' }).waitFor();
    await page.getByRole('link', { name: '管理交易账户' }).waitFor();
    const spreadCardCount = await page.locator('.ns-var-panel').count();
    assert.equal(spreadCardCount, 1, '原生跨所页顶部应精简为 1 条账户概览，不再堆叠 8 张配置卡片');

    const okxLink = page.getByRole('link', { name: '去配置 OKX 账户' });
    await okxLink.waitFor();
    await okxLink.click();

    // 2) 进入 #/native-accounts/okx，自动展开 OKX 账户配置表单
    await page.getByRole('heading', { name: '交易账户' }).waitFor();
    await page.getByRole('heading', { name: '配置或移除 OKX 账户' }).waitFor();
    const totalCards = await page.locator('[id^="account-card-"]').count();
    assert.equal(totalCards, 11, '交易账户页应集中展示全部 11 个交易场所');

    await page.getByLabel('API Key').fill('okx_test_key_9999');
    await page.getByLabel('API Secret').fill('okx_test_secret_abcdef');
    await page.getByLabel('口令（Passphrase）').fill('My Okx Pass 2026');
    await page.getByLabel('保证金模式').selectOption('isolated');
    await page.getByRole('button', { name: '核实并保存' }).click();

    await page.getByText('已保存 OKX 账户').waitFor();
    await page.getByText('2026…8888').first().waitFor();
    await page.getByText('逐仓（isolated）').first().waitFor();

    // 收起再重新展开 OKX 卡片：保证金模式下拉框应保留当前已生效的 isolated（避免轮换密钥时误切回全仓）
    await page.getByRole('button', { name: '收起 OKX 账户', exact: true }).click();
    await page.getByRole('button', { name: '管理 OKX 账户' }).click();
    await page.getByRole('heading', { name: '配置或移除 OKX 账户' }).waitFor();
    await page.waitForFunction(() => document.querySelector('#native-spread-okx-account-accountMode')?.value === 'isolated');
    assert.equal(await page.getByLabel('保证金模式').inputValue(), 'isolated', '已配置逐仓的 OKX 重新展开时应回填 isolated');

    // 3) 移除 OKX 账户（二次确认框）
    await page.getByRole('button', { name: '移除账户' }).click();
    await page.getByRole('button', { name: '确认移除' }).click();
    await page.getByText('已移除 OKX 账户。').waitFor();

    const layout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('.oil-page [style]').length,
    }));
    assert.equal(layout.overflow, 0, '1280 视口下交易账户页不应横向溢出');
    assert.equal(layout.inlineStyles, 0, '交易账户页不应包含内联 style=');
  });

  test('移动端 390×844 与 OKX 静态托管只读态：无横向溢出且禁止覆盖', async t => {
    const site = await serve(t);
    const page = await openPage(t, browser, site, mobile);
    await mountMockApi(page, { okxManaged: true });

    await page.goto(site.origin + '/#/native-accounts/okx');
    await page.getByRole('heading', { name: 'OKX 账户（执行配置托管）' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '核实并保存' }).count(), 0, '托管只读态不应展示保存按钮');
    assert.equal(await page.getByRole('button', { name: '移除账户' }).count(), 0, '托管只读态不应展示移除按钮');
    await page.getByText('bn12…7890').waitFor();

    const layout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('.oil-page [style]').length,
    }));
    assert.equal(layout.overflow, 0, '390 视口下交易账户页不应横向溢出');
    assert.equal(layout.inlineStyles, 0, '390 视口下不应包含内联 style=');
  });
});
