// MEV 套利页（以太坊主网 V2 + 远端节点 Worker 双平面）真实无头 Chrome 浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { DEFAULT_MIDDLE_TOKENS, FACTORIES, KIND_V3, USDC, WETH } from '../../src/mev/chain.ts';
import { addressOf } from '../../src/mev/codec.ts';
import { createFakeChain } from '../../src/mev/fake-chain.ts';
import { mevHttp, mevTradeRequests } from '../../src/mev/http.ts';
import { MEV_FILE, openMevStore } from '../../src/mev/store.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { createMevWorkerServer } from '../../src/mev-worker/server.ts';
import { openRemoteMev } from '../../src/service/mev-remote.ts';
import { openMev } from '../../src/service/mev.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OPERATOR = addressOf(KEY);
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OWNER = '0x000000000000000000000000000000000000b0b0';
const TOKEN = 'browser_test_worker_token_0123456789abcdef';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function checkLayout(page, label) {
  const metrics = await page.evaluate(() => {
    const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const root = document.querySelector('[data-mev]');
    const styled = root ? root.querySelectorAll('[style]').length : 0;
    return { overflow, styled, hasRoot: Boolean(root) };
  });
  assert.equal(metrics.hasRoot, true, `${label}: 缺少 [data-mev] 容器`);
  assert.equal(metrics.styled, 0, `${label}: 严禁在 MEV 页出现内联 style=`);
  assert.equal(metrics.overflow, 0, `${label}: 出现横向溢出 ${metrics.overflow}px`);
}

describe('mev', { concurrency: 2 }, () => {
test('MEV 以太坊主网远端 Worker 双平面页：五页签渲染、PBS 参数保存与 1280/390 零溢出零 CSP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-web-mev-'));
  const workerDir = join(dir, 'worker');
  const now = Date.now();
  const [uniV3, sushiV3] = FACTORIES.filter(f => f.kind === KIND_V3);
  const [token0, token1] = WETH < USDC ? [WETH, USDC] : [USDC, WETH];
  const chain = createFakeChain({
    executor: EXECUTOR, owner: OWNER, operator: OPERATOR, now: () => Date.now(), profit: () => null,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }],
    pools: [
      { address: '0x00000000000000000000000000000000feed0001', factory: uniV3, token0, token1, tier: 500n, fee: 500n, price: token0 === WETH ? 3400e-12 : 1e12 / 3400, depth: 1e15 },
      { address: '0x00000000000000000000000000000000feed0002', factory: sushiV3, token0, token1, tier: 500n, fee: 500n, price: token0 === WETH ? 3412e-12 : 1e12 / 3412, depth: 1e15 },
    ],
  });
  const worker = createMevWorkerServer({
    config: { listenHost: '127.0.0.1', listenPort: 0, dataDir: workerDir, workerId: 'hetzner-reth-01', executor: EXECUTOR, owner: OWNER, rpcUrl: 'http://127.0.0.1:8545', pollMs: 50 },
    secrets: { controlToken: TOKEN, privateKey: KEY },
    mevOptions: { fetchImpl: chain.fetchImpl, pollMs: 50 },
    log() {},
  });
  // 预种一笔 PBS 成功交易与机会，验证各列渲染
  const seedStore = openMevStore(join(workerDir, MEV_FILE));
  seedStore.putToken({ address: WETH, symbol: 'WETH', decimals: 18 }, now);
  seedStore.putToken({ address: USDC, symbol: 'USDC', decimals: 6 }, now);
  seedStore.writeState('seeded', true, now);
  seedStore.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], now);
  const path = 'WETH → USDC → WETH（Uniswap v3、SushiSwap v3）';
  const oppId = seedStore.addOpportunity({
    at: now - 30_000, block: 22_000_000, cycleId: 'seed-1', path, start: WETH, edgeBps: 26.5,
    amountIn: 5n * 10n ** 18n, profit: 6n * 10n ** 15n, profitUsd: 20.4, bribeUsd: 14.0, costUsd: 0.4, netUsd: 6.0,
    outcome: 'sent', sourceKind: 'mev_share', reason: null,
  });
  const txHash = '0x' + randomBytes(32).toString('hex');
  seedStore.recordTx({
    hash: txHash, nonce: 0, raw: '0x02', createdAt: now - 30_000, deadlineBlock: 22_000_002,
    submitMode: 'bundle', bundleHash: '0x' + 'aa'.repeat(32), sourceKind: 'mev_share',
    maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n, worstCostWei: 400_000_000_000_000n,
    opportunityId: oppId, start: WETH, path, expectedProfit: 6n * 10n ** 15n,
  });
  seedStore.settleTx(txHash, 'success', now - 18_000, {
    block: 22_000_001, blockHash: '0x' + '11'.repeat(32),
    feeWei: 120_000_000_000_000n, bribeWei: 4_000_000_000_000_000n, profit: 2_000_000_000_000_000n,
  });
  const pendingHash = '0x' + randomBytes(32).toString('hex');
  seedStore.recordTx({
    hash: pendingHash, nonce: 1, raw: '0x02deadbeef', createdAt: now - 60_000, deadlineBlock: 1,
    submitMode: 'bundle', maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n, worstCostWei: 400_000_000_000_000n,
    opportunityId: null, start: WETH, path, expectedProfit: 6n * 10n ** 15n,
  });
  seedStore.expireTx(pendingHash, 'pending receipt');
  seedStore.close();

  const bound = await worker.start();
  for (let i = 0; i < 150; i++) {
    const st = worker.manager.views.state();
    if (st.verification?.ok && st.head) break;
    await pause(20);
  }
  const remote = openRemoteMev({
    config: { mode: 'remote', url: `http://127.0.0.1:${bound.port}`, workerId: 'hetzner-reth-01' },
    secrets: { controlToken: TOKEN },
    pollMs: 50,
    log() {},
    notify() {},
  });
  let loopStop = false;
  const loopDone = remote.loop({ stopped: () => loopStop, pause: ms => pause(Math.min(ms, 25)) });
  for (let i = 0; i < 150; i++) {
    if (remote.views.state().worker?.status === 'online') break;
    await pause(20);
  }

  const site = await serve(t, () => ({
    moduleHttp: registerModuleHttp([mevHttp(remote.views)]),
    tradeRequests: { mev: mevTradeRequests(remote.views) },
    shell: () => ({ modules: { mev: true }, monitor: null }),
  }));
  t.after(async () => {
    loopStop = true;
    remote.shutdown();
    await loopDone;
    await worker.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
    const page = await openPage(t, browser, site, size);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/shell', async route => { await gate; return route.continue(); }, { times: 1 });
    await page.goto(`${site.origin}/#/mev`);
    await page.getByText('正在核实交易登录…').waitFor();
    release();
    await page.getByText('远端 hetzner-reth-01 · 在线').first().waitFor();
    await page.getByText('今日 Builder 贿赂').first().waitFor();
    await page.getByText('PBS Builder 健康状态').first().waitFor();
    await checkLayout(page, `${label}:overview`);

    await page.goto(`${site.origin}/#/mev/opportunities`);
    await page.getByText('MEV-Share 反跑').first().waitFor();
    await checkLayout(page, `${label}:opportunities`);

    await page.goto(`${site.origin}/#/mev/transactions`);
    await page.getByText('PBS 私有 Bundle').first().waitFor();
    const review = page.getByRole('region', { name: '待核交易交接' });
    await review.getByLabel('待核原交易').selectOption(pendingHash);
    await review.getByText(pendingHash, { exact: true }).waitFor();
    await page.screenshot({ animations: 'disabled' });
    const [download, response] = await Promise.all([
      page.waitForEvent('download'), page.waitForResponse(res => res.url().endsWith('/review')),
      review.getByRole('button', { name: '下载待核交接记录' }).click(),
    ]);
    assert.equal(response.status(), 200);
    const target = join(dir, label + '-review.json');
    await download.saveAs(target);
    const raw = readFileSync(target, 'utf8'), report = JSON.parse(raw);
    assert.ok(response.url().endsWith(`/api/mev/transactions/${report.reviewId}/review`));
    assert.equal(report.hash, pendingHash);
    assert.equal(report.status, 'unresolved');
    assert.equal(report.operator, OPERATOR);
    assert.equal(report.candidates[0].hash, pendingHash);
    assert.equal(report.nonce, 1);
    assert.match(report.candidates[0].missing, /回执/);
    assert.doesNotMatch(raw, /deadbeef|privateKey|controlToken|rpcUrl/);
    await review.getByText(/未释放费用预留/).waitFor();
    assert.equal(chain.state.calls.includes('eth_sendRawTransaction'), false);
    await checkLayout(page, `${label}:transactions`);

    await page.goto(`${site.origin}/#/mev/pools`);
    await page.getByText('代币白名单').first().waitFor();
    await checkLayout(page, `${label}:pools`);

    await page.goto(`${site.origin}/#/mev/settings`);
    await page.getByText('远端以太坊节点 Worker 托管（主平台零私钥）').first().waitFor();
    assert.equal(await page.locator('[data-mev] input[type="password"]').count(), 0, '远端模式严禁展示私钥/密码输入框');
    await checkLayout(page, `${label}:settings`);

    await page.goto(`${site.origin}/#/mev/deploy`);
    await page.getByText('以太坊主网节点与独立 Worker 部署指南').first().waitFor();
    await page.getByText('install-mev-worker.sh').first().waitFor();
    assert.equal(await page.locator('[data-mev] input[type="password"]').count(), 0, '部署指南页严禁展示私钥/密码输入框');
    if (label === 'desktop-1280') {
      const hostInput = page.getByLabel('节点机 Tailscale IP 或域名');
      await hostInput.fill('100.88.1.9');
      await page.getByText('--mev-worker-url http://100.88.1.9:4735').first().waitFor();
      await page.getByLabel('Worker 控制端口').fill('5735');
      await page.getByText('--mev-worker-url http://100.88.1.9:5735').first().waitFor();
      await page.getByLabel('节点接入方式').selectOption('rpc');
      await page.getByText('https://<以太坊主网专用RPC地址>').first().waitFor();
    }
    await checkLayout(page, `${label}:deploy`);

    if (label === 'desktop-1280') {
      // 勾选可选 Builder（Quasar）与启用 MEV-Share 后保存并验证回传生效
      await page.goto(`${site.origin}/#/mev/settings`);
      const quasarBox = page.getByLabel('Quasar（可选）');
      await quasarBox.check();
      await page.getByRole('button', { name: '保存参数' }).click();
      await page.getByText('风控与 PBS 参数已保存').first().waitFor();
      assert.ok(worker.manager.views.state().settings.builderEndpoints.includes('https://rpc.quasar.win'));
    }
  }
});

test('MEV 远端未连通与本地启用向导页：零私钥泄漏、390px 零溢出零 CSP', async t => {
  // 1) 远端 Worker 离线未连通态：显示等待连通面板，严禁私钥输入
  const offlineRemote = openRemoteMev({
    config: { mode: 'remote', url: 'http://127.0.0.1:1', workerId: 'offline-node-1' },
    secrets: { controlToken: TOKEN },
    pollMs: 60_000,
    fetchImpl: async () => { throw new TypeError('connect ECONNREFUSED'); },
    log() {},
    notify() {},
  });
  const siteOffline = await serve(t, () => ({
    moduleHttp: registerModuleHttp([mevHttp(offlineRemote.views)]),
    shell: () => ({ modules: { mev: true }, monitor: null }),
  }));
  t.after(() => offlineRemote.shutdown());
  const pOffline = await openPage(t, browser, siteOffline, mobile);
  await pOffline.goto(`${siteOffline.origin}/#/mev`);
  await pOffline.getByText('等待远端以太坊节点 Worker 连通').first().waitFor();
  assert.equal(await pOffline.locator('[data-mev] input[type="password"]').count(), 0);
  await checkLayout(pOffline, 'mobile-390:remote-offline');

  // 2) 本地未配置启用向导：显示以太坊主网向导与推荐远端架构提示
  const dir = mkdtempSync(join(tmpdir(), 'tp-web-mev-setup-'));
  const localMev = openMev({}, dir, { fetchImpl: async () => { throw new TypeError('offline'); } }, { log() {}, notify() {} });
  const siteLocal = await serve(t, () => ({
    moduleHttp: registerModuleHttp([mevHttp(localMev.views)]),
    shell: () => ({ modules: { mev: true }, monitor: null }),
  }));
  t.after(() => { localMev.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const pSetup = await openPage(t, browser, siteLocal, mobile);
  await pSetup.goto(`${siteLocal.origin}/#/mev`);
  await pSetup.getByText('推荐生产架构：独立节点 Worker（主平台零私钥）').first().waitFor();
  await pSetup.getByText('展开完整节点与 Worker 部署指南').first().click();
  await pSetup.locator('pre').filter({ hasText: /bootstrap\.sh.*sha256sum.*-- install-mev-worker\.sh/ }).first().waitFor();
  await checkLayout(pSetup, 'mobile-390:local-setup');
});
});
