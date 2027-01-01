// 独立「交易账户」模块（#/native-accounts）与精简后的「原生跨所套利」页（#/native-spread）真实无头 Chrome 验收。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hash, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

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

async function mountMockApi(page, { okxManaged = false, unmatched = [], rules = [], jobs = [], adl, manualPosts = null, complete = true } = {}) {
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
  let unmatchedRows = unmatched;
  const portfolioSummary = () => ({
    configuredAccounts: boundVenues().length, complete, balanceComplete: true, byPositionCurrency: [], pairCount: 0, legCount: 0,
    unmatchedCount: unmatchedRows.filter(u => !u.manual).length, manualCount: unmatchedRows.filter(u => u.manual).length, byCurrency: [],
  });
  await page.route('**/api/native-spread/manual-position', route => {
    const body = route.request().postDataJSON();
    manualPosts?.push({ body, headers: route.request().headers() });
    unmatchedRows = unmatchedRows.map(u => u.venueSymbol === body.venueSymbol && u.side === body.side ? { ...u, manual: body.manual, manualStale: false } : u);
    return json(route, { ok: true });
  });
  await page.route('**/api/native-spread/state', route => json(route, {
    venues: boundVenues(),
    transport: 'live',
    error: null,
    rules,
    jobs,
    adl,
    portfolio: {
      now: Date.now(), readAt: Date.now(), readEveryMs: 15_000, timeoutMs: 10_000,
      accounts: unmatchedRows.length ? [{
        venue: 'binance', accountId: 'bn12…7890', accountMode: 'standard',
        balance: { data: null, receivedAt: Date.now(), failedAt: null, error: null },
        positions: { data: [], receivedAt: Date.now(), failedAt: null, error: null },
      }] : [],
      pairs: [], legs: [], unmatched: unmatchedRows,
      summary: portfolioSummary(),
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
  await page.route('**/api/native-spread/var-session', route => json(route, { available: true, configured: false, status: 'missing', revision: 0, updatedAt: null, addressMasked: null, expiresAt: null, error: '' }));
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

function attentionFixture() {
  const now = Date.now();
  const makeJob = (id, extra) => ({
    id,
    endCode: null,
    market: 'native',
    preset: 'cross-exchange',
    rebalance: null,
    group: null,
    peerHalt: null,
    leadSkipped: null,
    leadDeviation: null,
    action: 'open',
    status: 'attention',
    reason: '两腿成交不平衡：Binance 39，Bybit 30，未对冲 9 BTW；敞口保留，需人工处理',
    stopRequested: false,
    createdAt: now - 120_000,
    deadlineAt: now - 60_000,
    holdNewSends: false,
    locked: false,
    acknowledgedAt: now - 90_000,
    strategyPending: false,
    batches: null,
    legs: [
      {
        venue: 'binance', symbol: 'BTWUSDT', side: 'long', orderSide: 'buy', orderType: 'market',
        plannedQuantity: '50', accountId: 'bn12…7890', priceBound: '2.2878', limitPrice: null,
        contractSize: '1', quantityStep: '1', skippedQuantity: '0', plannedBarrels: '50', filledBarrels: '39',
        averagePrice: '2.2875', previewQuote: { bid: '2.2874', ask: '2.2878' }, attempts: 1, filledQuantity: '39', operation: null,
      },
      {
        venue: 'bybit', symbol: 'BTWUSDT', side: 'short', orderSide: 'sell', orderType: 'market',
        plannedQuantity: '50', accountId: 'by12…7890', priceBound: '2.2935', limitPrice: null,
        contractSize: '1', quantityStep: '10', skippedQuantity: '0', plannedBarrels: '50', filledBarrels: '30',
        averagePrice: '2.2942', previewQuote: { bid: '2.2935', ask: '2.2951' }, attempts: 1, filledQuantity: '30', operation: null,
      },
    ],
    events: [],
    ...extra,
  });
  const manualLeg = {
    venue: 'binance', accountId: 'bn12…7890', accountMode: 'standard', symbol: 'BTCUSDT', venueSymbol: 'BTCUSDT', base: 'BTC',
    assetClass: 'crypto', tradableNative: true, side: 'short', quantity: '1', totalQuantity: '1', entryPrice: '44500', markPrice: '44500',
    notional: '44500', unrealizedPnl: '0', leverage: '5', liquidationPrice: null, updatedAt: now, quoteCurrency: 'USDT',
    marginMode: 'cross', ruleId: null, manual: true, manualStale: false,
  };
  const incident = {
    id: '33428f3b-c7f8-4dd8-8ecc-b6ae21239266', symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit',
    previousShortQuantity: '3', confirmedShortQuantity: '2', targetReduceQuantity: '1', reducedQuantity: '0',
    remainingQuantity: '1', sendAttempts: 3, maxSendAttempts: 3, status: 'manual_review', acknowledgedAt: null,
    attempts: [], updatedAt: now, reason: '减仓待人工处理',
  };
  return { makeJob, manualLeg, incident };
}

// 每种操作都在独立登录上下文触发真实 API 客户端的 403 → 校验 → 原号重放路径。
async function delayedVerification(t, action, change) {
  const site = await serve(t);
  const page = await openPage(t, browser, site, viewport);
  const { makeJob, manualLeg, incident } = attentionFixture();
  const job = makeJob('11428f3b-c7f8-4dd8-8ecc-b6ae21239266', {
    locked: true, acknowledgedAt: null,
    ...(action === 'stop' ? { status: 'running', deadlineAt: Date.now() + 60_000, reason: null }
      : { nativeManualOnly: true, nativeReview: 'review-v1' }),
  });
  const position = { ...manualLeg, manual: false };
  await mountMockApi(page, {
    jobs: ['stop', 'acknowledge'].includes(action) ? [job] : [],
    unmatched: action === 'manual' ? [position] : [],
    adl: action === 'adl' ? { enabled: true, pendingReviewCount: 1, incidents: [incident] } : undefined,
  });
  const path = action === 'manual' ? '/api/native-spread/manual-position' : action === 'adl'
    ? '/api/native-spread/adl/acknowledge' : '/api/trade-requests/v1/write/jobs/' + job.id + '/' + action;
  const attempts = [];
  const scope = action === 'stop' ? 'trade' : 'standard';
  await page.route('**' + path, route => {
    const request = route.request();
    attempts.push({ body: request.postDataJSON(), token: request.headers()['x-pa-stepup-token'] });
    if (attempts.length === 1) return json(route, { code: 'step_up_required', scope, methods: ['password'] }, 403);
    return json(route, { id: job.id });
  });
  const verify = await nextRequest(page, '**/api/security/step-up');
  await page.goto(site.origin + '/#/native-spread');
  const label = { acknowledge: '已人工处理，释放合约', stop: '停止并撤销余单', manual: '标记为手动', adl: '确认已人工核对' }[action];
  await page.getByRole('button', { name: label, exact: true }).click();
  if (action === 'acknowledge') await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click();
  const modal = page.locator('[data-stepup-modal]');
  if (action === 'stop') await modal.locator('[data-trading-mode]').uncheck();
  await modal.locator('[data-stepup-modal-input]').fill('fixture');
  await modal.locator('[data-stepup-modal-submit]').click();
  const reply = await verify.taken;
  assert.equal(attempts.length, 1);
  const { body, token } = attempts[0];
  assert.equal(token, undefined);
  if (action !== 'manual') assert.match(body.requestId, /^exec-v1-/);
  if (action === 'acknowledge') assert.equal(body.nativeReview, 'review-v1');
  if (action === 'adl') assert.equal(body.id, incident.id);
  if (action === 'manual') assert.deepEqual(body, {
    venue: 'binance', accountId: 'bn12…7890', venueSymbol: 'BTCUSDT', side: 'short', marginMode: 'cross', manual: true,
  });
  if (change === 'leave') {
    await hash(page, '#/crossex');
    await page.locator('.ns-desk').waitFor({ state: 'detached' });
  } else if (change === 'denied') {
    await page.route('**/api/native-spread/state', route => json(route, { message: '原生状态已拒读' }, 403));
    await page.locator('.ns-desk').waitFor({ state: 'detached' });
  } else if (change === 'stopping') {
    job.stopRequested = true;
    await page.locator('#native-jobs').getByText('已请求停止').waitFor();
  } else if (change === 'reduced') {
    position.quantity = position.totalQuantity = '0.573';
    await page.locator('#native-single-0').getByText(/0\.573/).first().waitFor();
  } else if (change === 'incident') {
    incident.remainingQuantity = '0.75';
    await page.locator('#native-adl').getByText(/剩余 0\.75/).waitFor();
  } else if (change === 'review' || change === 'pending') {
    if (change === 'review') job.nativeReview = 'review-v2';
    else job.nativeOrderPending = true;
    job.reason = '交接依据已更新';
    await page.locator('#native-jobs').getByText(job.reason).waitFor();
  }
  // The page may already be network-idle before a shared browser delivers the step-up reply.
  const replay = change === 'unchanged' ? page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST') : null;
  await json(reply, { token: 'fixture-approved', method: 'password', ttlMs: 300000, expiresAt: Date.now() + 300000 });
  if (replay) assert.equal((await replay).status(), 200);
  await modal.waitFor({ state: 'hidden' });
  await page.waitForLoadState('networkidle');
  assert.deepEqual(attempts, change === 'unchanged'
    ? [{ body, token: undefined }, { body, token: 'fixture-approved' }]
    : [{ body, token: undefined }]);
}

test('P0-1 原生任务交接在二次验证期间离页，验证成功不重发', t => delayedVerification(t, 'acknowledge', 'leave'));
test('P0-1 原生任务停发在二次验证期间离页，验证成功不重发', t => delayedVerification(t, 'stop', 'leave'));
test('P0-1 原生手动持仓标记在二次验证期间离页，验证成功不重发', t => delayedVerification(t, 'manual', 'leave'));
test('P0-1 原生 ADL 确认在二次验证期间离页，验证成功不重发', t => delayedVerification(t, 'adl', 'leave'));
test('P0-1 原生任务交接在二次验证期间 nativeReview 改变，验证成功不重发', t => delayedVerification(t, 'acknowledge', 'review'));
test('P0-1 原生任务交接在二次验证期间 nativeOrderPending 转为待核，验证成功不重发', t => delayedVerification(t, 'acknowledge', 'pending'));
test('P0-1 原生任务交接在二次验证期间失去状态读取权限，验证成功不重发', t => delayedVerification(t, 'acknowledge', 'denied'));
test('P0-1 原生任务在二次验证期间已停发，验证成功不重复停止', t => delayedVerification(t, 'stop', 'stopping'));
test('P0-1 原生手动标记在二次验证期间仓位数量变化，验证成功不重发', t => delayedVerification(t, 'manual', 'reduced'));
test('P0-1 原生 ADL 在二次验证期间剩余量变化，验证成功不重发', t => delayedVerification(t, 'adl', 'incident'));
test('P0-1 原生任务交接在原页验证成功，仅重放相同请求一次', t => delayedVerification(t, 'acknowledge', 'unchanged'));
test('P0-1 原生任务停发在原页验证成功，仅重放相同请求一次', t => delayedVerification(t, 'stop', 'unchanged'));
test('P0-1 原生手动持仓标记在原页验证成功，仅重放相同请求一次', t => delayedVerification(t, 'manual', 'unchanged'));
test('P0-1 原生 ADL 确认在原页验证成功，仅重放相同请求一次', t => delayedVerification(t, 'adl', 'unchanged'));

test('P2-UI5 仅启用合约价差监控时，原生手动持仓标记与 ADL 确认提示只读并禁止写入', async t => {
  const site = await serve(t);
  const page = await openPage(t, browser, site, viewport);
  const { manualLeg, incident } = attentionFixture();
  await mountMockApi(page, {
    unmatched: [
      manualLeg,
      { ...manualLeg, symbol: 'ETHUSDT', venueSymbol: 'ETHUSDT', base: 'ETH', manual: false },
      { ...manualLeg, symbol: 'CAPUSDT', venueSymbol: 'CAPUSDT', base: 'CAP', manual: false, manualStale: true },
    ],
    adl: { enabled: true, pendingReviewCount: 1, incidents: [incident] },
  });
  await page.route('**/api/shell', route => json(route, {
    ...SHELL, modules: { nativeSpread: false }, monitor: { perpetual: { enabled: true, revision: 1 } },
  }));
  const writes = [];
  await page.route('**/api/**', route => {
    const req = route.request();
    if (req.method() === 'GET') return route.fallback();
    writes.push(new URL(req.url()).pathname);
    return json(route, {}, 403);
  });
  await page.goto(site.origin + '/#/native-spread');
  const positions = page.getByRole('table', { name: '未配平单腿敞口' });
  const controls = [
    positions.getByRole('button', { name: '标记为手动', exact: true }),
    positions.getByRole('button', { name: '按当前数量重新确认' }),
    positions.getByRole('row').filter({ hasText: 'BTCUSDT' }).getByRole('button', { name: '取消标记' }),
    positions.getByRole('row').filter({ hasText: 'CAPUSDT' }).getByRole('button', { name: '取消标记' }),
    page.locator('#native-adl').getByRole('button', { name: '确认已人工核对' }),
  ];
  for (const button of controls) {
    await button.waitFor();
    assert.ok(await button.isDisabled(), await button.innerText());
    await button.evaluate(node => node.click());
  }
  await page.locator('#native-positions').getByText(/原生交易.*只读/).waitFor();
  await page.locator('#native-adl').getByText(/原生交易.*只读/).waitFor();
  await page.waitForLoadState('networkidle');
  assert.deepEqual(writes, []);
});

describe('standalone native accounts module & streamlined native spread page', { concurrency: 2 }, () => {
  for (const venue of ['okx', 'variational']) {
    test(`账户保存回执未到就切回原生标签，不能恢复旧参数 · ${venue}`, async t => {
      const site = await serve(t);
      const page = await openPage(t, browser, site, viewport);
      await mountMockApi(page);
      await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/' + venue);
      const quantity = page.getByLabel('每腿数量');
      const tab = page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true });
      await quantity.fill('0.075');
      await hash(page, '#/native-accounts/' + venue);
      const isVar = venue === 'variational';
      const submit = page.getByRole('button', { name: isVar ? '保存 token' : '核实并保存' });
      await submit.waitFor();
      await tab.click();
      assert.equal(await quantity.inputValue(), '0.075', '查看交易账户没有发起写入，草稿保留');
      await page.locator('.open-pages').getByRole('link', { name: '交易账户' }).click();
      if (isVar) {
        await page.getByLabel('新的 vr-token').fill('fixture-session');
      } else {
        await page.getByLabel('API Key').fill('fixture_key_1234');
        await page.getByLabel('API Secret').fill('fixture_secret_5678');
        await page.getByLabel('口令（Passphrase）').fill('fixture-passphrase');
      }
      const write = await nextRequest(page, '**/api/native-spread/' + (isVar ? 'var-session' : 'okx-account'));
      await submit.click();
      const held = await write.taken;
      assert.equal(held.request().method(), 'POST');
      try {
        await tab.click();
        assert.equal(await quantity.inputValue(), '', '未收到回执且显示的账户信息不变也要丢弃草稿');
      } finally {
        await held.abort();
      }
    });

    test(`取消移除保留草稿，确认移除后不等回执就丢弃 · ${venue}`, async t => {
      const site = await serve(t);
      const page = await openPage(t, browser, site, viewport);
      await mountMockApi(page);
      const isVar = venue === 'variational';
      const endpoint = '**/api/native-spread/' + (isVar ? 'var-session' : 'okx-account');
      await page.route(endpoint, route => json(route, {
        available: true, configured: true, status: 'ready', revision: 1, updatedAt: null, expiresAt: null,
        accountMode: 'cross', managed: false, warnings: [], error: '',
      }));
      await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/' + venue);
      const quantity = page.getByLabel('每腿数量');
      const tab = page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true });
      const remove = page.getByRole('button', { name: isVar ? '移除 token' : '移除账户', exact: true });
      await quantity.fill('0.082');
      await hash(page, '#/native-accounts/' + venue);
      await remove.click();
      await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
      await tab.click();
      assert.equal(await quantity.inputValue(), '0.082');
      await page.locator('.open-pages').getByRole('link', { name: '交易账户' }).click();
      await remove.click();
      const write = await nextRequest(page, endpoint + '/remove');
      await page.getByRole('button', { name: '确认移除' }).click();
      const held = await write.taken;
      try {
        assert.equal(held.request().method(), 'POST');
        await tab.click();
        assert.equal(await quantity.inputValue(), '');
      } finally {
        await held.abort();
      }
    });
  }

  test('交易账户页读取原生状态失权后，恢复访问也不带回旧草稿', async t => {
    const site = await serve(t);
    const page = await openPage(t, browser, site, viewport);
    await mountMockApi(page);
    await page.goto(site.origin + '/#/native-spread');
    const quantity = page.getByLabel('每腿数量');
    await quantity.fill('0.031');
    await page.getByRole('link', { name: '管理交易账户' }).click();
    await page.getByText(/已绑定 Binance，再绑定/).waitFor();
    const denied = await nextRequest(page, '**/api/native-spread/state');
    await page.getByRole('button', { name: '刷新全部状态' }).click();
    await json(await denied.taken, { message: '原生状态权限已撤销' }, 403);
    await page.getByText(/尚未绑定可用执行账户/).waitFor();
    await page.getByRole('link', { name: '前往原生跨所套利' }).click();
    assert.equal(await quantity.inputValue(), '');
  });

  for (const size of [viewport, mobile]) {
    test(`Bitget 统一账户核实保存和刷新 ${size.width}`, async t => {
      const site = await serve(t);
      const page = await openPage(t, browser, site, size);
      await mountMockApi(page);
      let view = emptyVenueView(), sent;
      await page.route('**/api/native-spread/bitget-account', route => {
        if (route.request().method() === 'POST') {
          sent = route.request().postDataJSON();
          view = { ...view, configured: true, status: 'ready', userIdMasked: '1234…5678', apiKeyMasked: 'bg_a…test', accountMode: 'uta' };
        }
        return json(route, view);
      });
      await page.goto(site.origin + '/#/native-accounts/bitget');
      await page.getByText(/保存时自动识别 Bitget/).waitFor();
      const saveBtn = page.getByRole('button', { name: '核实并保存' });
      await page.waitForFunction(() => document.querySelector('#native-spread-bitget-account button[type="submit"]')?.getAttribute('title')?.includes('API Key'));
      assert.equal(await saveBtn.isDisabled(), true);
      assert.match(await saveBtn.getAttribute('title'), /请先填写必填项：API Key、Secret Key、口令/);
      await page.getByLabel('API Key', { exact: true }).fill('bg_a_key_test');
      await page.getByLabel('Secret Key', { exact: true }).fill('test-secret-bitget');
      assert.equal(await saveBtn.isDisabled(), true);
      assert.match(await saveBtn.getAttribute('title'), /请先填写必填项：口令/);
      await page.getByLabel('口令（Passphrase）').fill('test-passphrase');
      assert.equal(await saveBtn.isDisabled(), false);
      assert.equal(await saveBtn.getAttribute('title'), null);
      await saveBtn.click();
      await page.getByText('已保存 Bitget 账户', { exact: false }).waitFor();
      assert.deepEqual(sent, { apiKey: 'bg_a_key_test', apiSecret: 'test-secret-bitget', passphrase: 'test-passphrase' });
      assert.equal(await page.getByLabel('Secret Key', { exact: true }).inputValue(), '');
      await page.getByRole('button', { name: '刷新状态', exact: true }).click();
      await page.getByText('统一账户（UTA）', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await page.screenshot({ fullPage: true });
    });
  }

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
    await page.getByLabel('每腿数量').fill('0.099');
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
    await page.locator('.open-pages').getByRole('link', { name: '跨所套利', exact: true }).click();
    assert.equal(await page.getByLabel('每腿数量').inputValue(), '', '保存或移除交易账户后不恢复旧草稿');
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

  for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
    test(`${label}：未配平单腿可标记为手动持仓，规则占用的不可标记`, async t => {
      const site = await serve(t);
      const page = await openPage(t, browser, site, size);
      const leg = (venueSymbol, extra) => ({
        venue: 'binance', accountId: 'bn12…7890', accountMode: 'standard', symbol: venueSymbol, venueSymbol, base: venueSymbol.replace(/USDT$/, ''),
        assetClass: 'crypto', tradableNative: true, side: 'short', quantity: '1', totalQuantity: '1', entryPrice: '44500', markPrice: '44500',
        notional: '44500', unrealizedPnl: '0', leverage: '5', liquidationPrice: null, updatedAt: Date.now(), quoteCurrency: 'USDT',
        marginMode: 'cross', ruleId: null, manual: false, manualStale: false, ...extra,
      });
      const manualPosts = [];
      await mountMockApi(page, {
        unmatched: [leg('BTCUSDT'), leg('CAPUSDT', { manual: true }), leg('ETHUSDT', { ruleId: 'rule-1' }), leg('GRVTUSDT', { manualStale: true })],
        manualPosts,
      });
      const errors = [];
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

      await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/okx');
      const table = page.getByRole('table', { name: '未配平单腿敞口' });
      await table.waitFor();
      await page.getByText('3 条待核 · 1 条已标记手动').waitFor();
      await table.getByText('手动持仓').waitFor();
      await table.getByText('加仓后需重新确认').waitFor();
      await table.getByRole('button', { name: '按当前数量重新确认' }).waitFor();
      const ethRow = table.locator('tr', { hasText: 'ETHUSDT' });
      assert.equal(await ethRow.getByRole('button', { name: '标记为手动' }).isDisabled(), true, '规则占用的单腿不能标记');

      const grvtRow = table.locator('tr', { hasText: 'GRVTUSDT' });
      await grvtRow.getByRole('button', { name: '按当前数量重新确认' }).waitFor();
      await grvtRow.getByRole('button', { name: '取消标记' }).click();
      assert.equal(manualPosts.length, 1);
      assert.deepEqual(manualPosts[0].body, { venue: 'binance', accountId: 'bn12…7890', venueSymbol: 'GRVTUSDT', side: 'short', marginMode: 'cross', manual: false });
      await grvtRow.getByRole('button', { name: '标记为手动' }).waitFor();

      await table.locator('tr', { hasText: 'BTCUSDT' }).getByRole('button', { name: '标记为手动' }).click();
      await page.getByText('2 条待核 · 2 条已标记手动').waitFor();
      assert.equal(manualPosts.length, 2);
      assert.deepEqual(manualPosts[1].body, { venue: 'binance', accountId: 'bn12…7890', venueSymbol: 'BTCUSDT', side: 'short', marginMode: 'cross', manual: true });
      assert.equal(manualPosts[1].headers['x-pa-executor'], '1');
      await table.locator('tr', { hasText: 'BTCUSDT' }).getByRole('button', { name: '取消标记' }).waitFor();

      if (process.env.TP_NATIVE_MANUAL_SHOT) {
        await table.scrollIntoViewIfNeeded();
        await page.screenshot({ path: process.env.TP_NATIVE_MANUAL_SHOT.replace('.png', `-${label}.png`) });
      }
      const layout = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        inlineStyles: document.querySelectorAll('[style]').length,
      }));
      assert.equal(layout.overflow, 0, `${label} 下原生跨所页不应横向溢出`);
      assert.deepEqual(errors.filter(e => /Content Security Policy/i.test(e)), []);
    });
  }

  test('desktop-1280：快照不完整时禁用标记为手动但允许取消标记', async t => {
    const site = await serve(t);
    const page = await openPage(t, browser, site, viewport);
    const leg = (venueSymbol, extra) => ({
      venue: 'binance', accountId: 'bn12…7890', accountMode: 'standard', symbol: venueSymbol, venueSymbol, base: venueSymbol.replace(/USDT$/, ''),
      assetClass: 'crypto', tradableNative: true, side: 'short', quantity: '1', totalQuantity: '1', entryPrice: '44500', markPrice: '44500',
      notional: '44500', unrealizedPnl: '0', leverage: '5', liquidationPrice: null, updatedAt: Date.now(), quoteCurrency: 'USDT',
      marginMode: 'cross', ruleId: null, manual: false, manualStale: false, ...extra,
    });
    await mountMockApi(page, {
      complete: false,
      unmatched: [leg('BTCUSDT'), leg('CAPUSDT', { manual: true })],
    });
    await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/okx');
    const table = page.getByRole('table', { name: '未配平单腿敞口' });
    await table.waitFor();
    assert.equal(await table.locator('tr', { hasText: 'BTCUSDT' }).getByRole('button', { name: '标记为手动' }).isDisabled(), true, '快照不完整时应禁用新标');
    assert.equal(await table.locator('tr', { hasText: 'CAPUSDT' }).getByRole('button', { name: '取消标记' }).isDisabled(), false, '快照不完整时仍允许取消标记');
  });

  for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
    test(`${label}：已确认历史 attention 任务不显示待人工提醒；存在待核规则/任务时顶部展示定位入口`, async t => {
      const site = await serve(t);
      const page = await openPage(t, browser, site, size);
      const { makeJob, manualLeg } = attentionFixture();
      const errors = [];
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

      // 场景 1：仅手动仓位 + 已确认的 attention 历史任务 -> 顶部不渲染待人工提醒
      await mountMockApi(page, {
        unmatched: [manualLeg],
        jobs: [makeJob('11428f3b-c7f8-4dd8-8ecc-b6ae21239266')],
      });
      await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/okx');
      await page.getByRole('heading', { name: '原生跨所套利' }).waitFor();
      await page.getByText('已结束的任务（最近 1 个）').waitFor();
      assert.equal(await page.getByRole('region', { name: '待人工处理提醒' }).count(), 0, '已确认任务与手动仓位不应触发顶部待人工提醒');

      // 场景 2：存在未配平单腿 + 待核规则 + 未确认（含已解锁异常态）attention 任务 -> 顶部提醒列出明细并可直接定位
      const page2 = await openPage(t, browser, site, size);
      page2.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      const pendingUnmatchedLeg = {
        ...manualLeg,
        symbol: 'ETHUSDT', venueSymbol: 'ETHUSDT', base: 'ETH', side: 'long', quantity: '2', totalQuantity: '2',
        entryPrice: '2500', markPrice: '2500', notional: '5000', manual: false,
      };
      await mountMockApi(page2, {
        unmatched: [manualLeg, pendingUnmatchedLeg],
        rules: [{
          id: 'rule-review-1',
          phase: 'review',
          note: '两腿成交不平衡，需人工核对',
          completed: 0,
          held: '0',
          positionVerified: false,
          stopping: false,
          jobId: null,
          ticket: {
            symbol: 'ETHUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '1', slippageBps: 10,
            automation: { openPercent: '0.5', closePercent: '0.1', rounds: 1, maxLegUsdt: '1000' },
          },
        }],
        jobs: [
          makeJob('11428f3b-c7f8-4dd8-8ecc-b6ae21239266'),
          makeJob('22428f3b-c7f8-4dd8-8ecc-b6ae21239266', { locked: true, acknowledgedAt: null }),
          makeJob('33428f3b-c7f8-4dd8-8ecc-b6ae21239266', { locked: false, acknowledgedAt: null }),
        ],
      });
      await page2.goto(site.origin + '/#/native-spread/BTCUSDT/binance/okx');
      const bar = page2.getByRole('region', { name: '待人工处理提醒' });
      await bar.waitFor();
      await bar.getByText('待人工处理（4）').waitFor();
      await bar.getByText('未配平单腿 1 条 · 待核自动规则 1 条 · 待核执行任务 2 笔').waitFor();
      await bar.getByRole('button', { name: '查看未配平单腿' }).click();
      await page2.locator('#native-unmatched').waitFor();
      await bar.getByRole('button', { name: '查看待核规则' }).click();
      await bar.getByRole('button', { name: '查看待核任务' }).click();
      assert.equal(await page2.getByRole('button', { name: '已人工处理，释放合约' }).count(), 2, '持锁与已解锁但未确认的 attention 任务均须在活动区显示确认按钮');

      const layout = await page2.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        inlineStyles: document.querySelectorAll('[style]').length,
      }));
      assert.equal(layout.overflow, 0, `${label} 下带待人工提醒的原生跨所页不应横向溢出`);
      assert.equal(layout.inlineStyles, 0, `${label} 下不应引入内联样式`);
      assert.deepEqual(errors.filter(e => /Content Security Policy/i.test(e)), []);
    });
  }
});
