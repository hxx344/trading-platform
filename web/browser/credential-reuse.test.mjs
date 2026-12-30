// 总览 Gate 双池保证金展示、设置页「跨模块兼容 API 复用」与资产页 Bitget 一键复用双视口（1280×800 / 390×844）浏览器验收。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { CREDENTIAL_KEY_FILE } from '../../src/asset/credentials.ts';
import { ASSET_DB_FILE } from '../../src/asset/db.ts';
import { importLedger } from '../../src/asset/import.ts';
import { createAssetStore } from '../../src/asset/store.ts';
import { ContractError } from '../../src/contracts.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { cockpitHttp } from '../../src/service/cockpit-http.ts';
import { CREDENTIAL_REUSE_FILE, createCredentialReuseManager } from '../../src/service/credential-reuse.ts';
import { collectGlobalRiskOverview } from '../../src/service/global-risk.ts';
import { createKillSwitchController } from '../../src/service/kill-switch.ts';
import { OWNER, writeWorkbenchLedger } from '../../test/asset-fixture.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

async function assertCleanLayout(page, label) {
  const metrics = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: document.querySelectorAll('[style]').length,
  }));
  assert.equal(metrics.overflowX, 0, `${label} 不应出现横向溢出（overflowX=${metrics.overflowX}）`);
  assert.equal(metrics.inlineStyles, 0, `${label} 不应包含内联 style= 属性（inlineStyles=${metrics.inlineStyles}）`);
}

describe('Gate dual-pool margins & cross-module credential reuse', { concurrency: 1 }, () => {
  for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
    test(`${label}：总览同时展示 Gate 常规与 CrossEx 双池，设置页完成复用配置与交易密钥二次确认`, async t => {
      const now = Date.UTC(2026, 11, 18, 15, 0, 0);
      const postedBodies = [];
      let denyRegular = false;
      let failNextUpdate = false;
      let dataDir = '';

      const site = await serve(t, h => {
        dataDir = h.dir;
        const ks = createKillSwitchController({ dir: h.dir, now: () => now, targets: [], log() {} });
        let assetRef = null;
        let clock = now;
        const reuse = createCredentialReuseManager({
          dir: h.dir,
          now: () => clock,
          providers: {
            crossex: () => ({
              apiKey: 'cx-browser-key',
              apiSecret: 'cx-browser-sec',
              uid: '22334455',
              revision: 'cx-r1',
            }),
            assetGate: () => ({
              apiKey: 'ro-browser-key',
              apiSecret: 'ro-browser-sec',
              uid: '22334455',
              revision: 'ag-r1',
            }),
            nativeHyperliquid: () => ({
              walletAddress: '0x1234567890abcdef1234567890abcdef12345678',
              revision: 'hl-r1',
            }),
            nativeBitget: () => ({
              apiKey: 'bg-native-key-8899',
              apiSecret: 'bg-native-sec-7766',
              passphrase: 'bg-native-pass-5544',
              accountMode: 'uta',
              uid: '6677889900',
              revision: 'uta:6677889900:1',
              accountModeHint: '统一账户（UTA）',
            }),
            assetOwnConfigured: () => assetRef?.ownConnectionFlags?.() ?? { gate: false, hyperliquid: false, bitget: false },
          },
          onChange: () => { assetRef?.onCredentialReuseChange?.(); },
        });
        const from = join(h.dir, 'workbench-ledger.sqlite');
        writeWorkbenchLedger(from, { now: clock });
        importLedger({ from, owner: OWNER, dataDir: h.dir, now: () => clock });
        writeFileSync(join(h.dir, CREDENTIAL_KEY_FILE), '1'.repeat(64), { flag: 'wx', mode: 0o600 });
        const asset = createAssetStore(join(h.dir, ASSET_DB_FILE), {
          now: () => clock,
          credentialFallback: reuse.assetFallback(),
          sources: {
            quotes: async () => {
              const at = new Date(clock).toISOString();
              return { VIRTUAL: { price: 1, at, source: 'fixture' }, USDT: { price: 1, at, source: 'fixture' }, USDC: { price: 1, at, source: 'fixture' } };
            },
            yuanQuote: async () => ({ rate: 7.2, status: { source: 'Coinbase', fetchedAt: new Date(clock).toISOString(), rateDate: null, error: null } }),
            syncBitget: async () => ({
              total: 10_011.74,
              details: [{ coin: 'USDT', account: '统一账户（净权益）', quantity: 10_011.74, price: 1, value: 10_011.74 }],
              updatedAt: new Date(clock).toISOString(),
              verifiedAt: clock,
            }),
          },
        });
        assetRef = asset;
        t.after(() => { asset.close(); ks.close(); });

        return {
          views: {
            asset: {
              state: asset.state,
              ledger: asset.ledger,
              history: asset.history,
              dailyChanges: asset.dailyChanges,
              withdrawals: asset.withdrawals,
              cashFlows: asset.cashFlows,
              period: asset.period,
              positions: asset.positions,
              fills: asset.fills,
              spotShield: asset.spotShield,
              editAsset: asset.editAsset,
              editFx: asset.editFx,
              saveWithdrawal: asset.saveWithdrawal,
              deleteWithdrawal: asset.deleteWithdrawal,
              saveCashFlow: asset.saveCashFlow,
              importSource: asset.importSource,
              sync: async (body, opts) => { clock += 1_000; return asset.sync(body, opts); },
              connect: asset.connect,
              disconnect: asset.disconnect,
              saveAsterAccount: asset.saveAsterAccount,
              deleteAsterAccount: asset.deleteAsterAccount,
              saveEvmKey: asset.saveEvmKey,
              deleteEvmKey: asset.deleteEvmKey,
              addEvmWallet: asset.addEvmWallet,
              editEvmWallet: asset.editEvmWallet,
              deleteEvmWallet: asset.deleteEvmWallet,
              refreshEvmWallets: asset.refreshEvmWallets,
            },
          },
          moduleHttp: registerModuleHttp([cockpitHttp({
            overview: async () => collectGlobalRiskOverview({
              now: () => now,
              killSwitchSnapshot: limit => ks.snapshot(limit),
              gateMargins: () => ({
                items: [
                  denyRegular
                    ? {
                        venue: 'gate',
                        source: 'asset-readonly',
                        equityUsd: null,
                        availableUsd: null,
                        initialMarginUsd: null,
                        maintMarginUsd: null,
                        marginUsagePct: null,
                        maintMarginRatePct: null,
                        accountMode: null,
                        reuseSource: 'asset:gate',
                        uidMasked: '2233…4455',
                        uidHash: 'hash-same',
                        stale: false,
                        error: '资产只读 Gate API 缺少统一账户权限（FORBIDDEN）',
                        permissionDenied: true,
                        updatedAt: now - 2_000,
                      }
                    : {
                        venue: 'gate',
                        source: 'crossex',
                        equityUsd: 18_500,
                        availableUsd: 12_400,
                        initialMarginUsd: 3_700,
                        maintMarginUsd: 925,
                        marginUsagePct: 20,
                        maintMarginRatePct: 5,
                        accountMode: 'unified-multi',
                        reuseSource: 'crossex',
                        uidMasked: '2233…4455',
                        uidHash: 'hash-same',
                        stale: false,
                        error: null,
                        permissionDenied: false,
                        updatedAt: now - 3_000,
                      },
                  {
                    venue: 'gate-crossex',
                    source: 'crossex',
                    equityUsd: 32_000,
                    availableUsd: 24_000,
                    initialMarginUsd: 6_400,
                    maintMarginUsd: 1_600,
                    marginUsagePct: 20,
                    maintMarginRatePct: 5,
                    accountMode: 'crossex',
                    reuseSource: 'crossex',
                    uidMasked: '2233…4455',
                    uidHash: 'hash-same',
                    stale: false,
                    error: null,
                    permissionDenied: false,
                    updatedAt: now - 3_000,
                  },
                ],
              }),
            }),
            killSwitch: (input, sessionId) => ks.trigger(input, sessionId),
            killSwitchHistory: limit => ks.history(limit),
            credentialReuseView: () => reuse.view(),
            credentialReuseUpdate: raw => {
              if (failNextUpdate) {
                failNextUpdate = false;
                throw new ContractError(500, 'save_failed', '模拟保存失败');
              }
              postedBodies.push(raw);
              return reuse.update(raw);
            },
          })]),
        };
      });

      const page = await openPage(t, browser, site, size);

      // 1. 总览页：同时渲染 Gate 常规（统一多币种 + 复用 CrossEx + UID）与 Gate CrossEx（独立池）+ 口径脚注
      await page.goto(site.origin + '/#/overview');
      const marginPanel = page.locator('[data-overview-margins]');
      await marginPanel.waitFor();
      const gateRow = marginPanel.locator('[data-margin-venue="gate"]');
      const cxRow = marginPanel.locator('[data-margin-venue="gate-crossex"]');
      await gateRow.waitFor();
      await cxRow.waitFor();
      await gateRow.getByText('统一多币种').waitFor();
      await gateRow.getByText('复用 CrossEx').waitFor();
      await gateRow.getByText('UID 2233…4455').waitFor();
      await gateRow.getByText('$18,500').waitFor();
      await cxRow.getByText('CrossEx 独立池').waitFor();
      await cxRow.getByText('$32,000').waitFor();
      await marginPanel.getByText(/Gate 常规账户与 CrossEx 属于独立清算池/).waitFor();
      await assertCleanLayout(page, `${label}-overview-dual-gate`);

      // 2. 切换为权限不足状态，刷新总览核验「权限不足」标签、「调整复用」跳转与顶部 KPI 摘要分离（FE-P1-3）
      denyRegular = true;
      await page.reload();
      await marginPanel.locator('[data-margin-venue="gate"]').getByText('权限不足').waitFor();
      await marginPanel.locator('[data-margin-venue="gate"]').getByRole('link', { name: '调整复用' }).waitFor();
      const kpiGrid = page.locator('[data-overview-kpis]');
      await kpiGrid.getByText(/最高保证金 gate-crossex 5\.0%/).waitFor();
      await kpiGrid.getByText(/1 个保证金权限不足\/异常/).waitFor();

      // 3. 点击「跨模块复用」跳转至设置页，验证跨模块 API 复用面板
      await marginPanel.getByRole('link', { name: '跨模块复用' }).click();
      const reusePanel = page.locator('[data-credential-reuse]');
      await reusePanel.waitFor();
      await reusePanel.locator('[data-reuse-provider="crossex"]').getByText('可用').waitFor();
      await reusePanel.locator('[data-reuse-provider="native-spread:hyperliquid"]').getByText('0x1234…5678').waitFor();
      await assertCleanLayout(page, `${label}-settings-reuse`);

      // 4. 选择资产账本 Gate 复用 CrossEx -> 触发二次确认弹窗；先取消不发请求，再确认保存
      await reusePanel.locator('[data-reuse-select="asset:gate"]').selectOption('crossex');
      await reusePanel.locator('[data-reuse-select="asset:hyperliquid"]').selectOption('native-spread:hyperliquid');
      await reusePanel.locator('[data-reuse-save]').click();

      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      await dialog.getByRole('button', { name: '取消' }).click();
      assert.equal(postedBodies.length, 0, '取消二次确认弹窗后不得发送写请求');

      await reusePanel.locator('[data-reuse-save]').click();
      await dialog.waitFor();
      await dialog.getByRole('button', { name: '确认只读复用' }).click();

      await reusePanel.locator('[data-reuse-message]').getByText(/已保存跨模块 API 复用配置/).waitFor();
      assert.equal(postedBodies.length, 1);
      assert.deepEqual(postedBodies[0], {
        bindings: {
          'asset:gate': 'crossex',
          'asset:hyperliquid': 'native-spread:hyperliquid',
        },
        confirmTradeKeyRead: true,
      });

      await reusePanel.locator('[data-reuse-consumer="asset:gate"]').getByText('已互通：CrossEx 专用 Gate API').waitFor();
      await reusePanel.locator('[data-reuse-consumer="asset:hyperliquid"]').getByText('已互通：原生跨所 · Hyperliquid 交易地址').waitFor();

      // 5. 保存失败保留草稿与错误提示
      failNextUpdate = true;
      await reusePanel.locator('[data-reuse-select="overview:gate"]').selectOption('off');
      await reusePanel.locator('[data-reuse-save]').click();
      await reusePanel.locator('[data-reuse-message]').getByText('模拟保存失败').waitFor();
      assert.equal(await reusePanel.locator('[data-reuse-select="overview:gate"]').inputValue(), 'off', 'POST 失败应保留用户草稿');
      await reusePanel.locator('[data-reuse-reset]').click();

      // 6. FE-P1-1：配置文件损坏降级态下，空草稿也可点击「按当前配置恢复保存」全量以 off 重写恢复
      writeFileSync(join(dataDir, CREDENTIAL_REUSE_FILE), '{ corrupt json', { mode: 0o600 });
      await page.reload();
      await reusePanel.waitFor();
      await reusePanel.getByText(/复用配置文件异常/).waitFor();
      const saveBtn = reusePanel.locator('[data-reuse-save]');
      await saveBtn.getByText('按当前配置恢复保存').waitFor();
      assert.equal(await saveBtn.isDisabled(), false, 'configError 降级态下空草稿必须可点击恢复保存');
      await saveBtn.click();
      await reusePanel.locator('[data-reuse-message]').getByText(/已保存跨模块 API 复用配置/).waitFor();
      assert.deepEqual(postedBodies.at(-1), {
        bindings: {
          'overview:gate': 'off',
          'overview:gate-crossex': 'off',
          'asset:gate': 'off',
          'asset:hyperliquid': 'off',
          'asset:bitget': 'off',
        },
      });

      // 7. 展开内置共享链路说明并再次确认无横向溢出与内联样式
      await reusePanel.locator('.cr-static-details summary').click();
      await reusePanel.getByText('策略间下单交易密钥强制隔离').waitFor();
      await assertCleanLayout(page, `${label}-settings-reuse-expanded`);

      // 8. 资产页 Bitget 卡片一键复用原生跨所账户（取消不发请求 → 失败留错重试 → 确认后在 30 秒内跳过节流即时入账 $10,011.74）
      const postsBeforeBitget = postedBodies.length;
      await page.goto(site.origin + '/#/asset/connections');
      const bitgetCard = page.locator('[data-connection-card="bitget"]');
      await bitgetCard.waitFor();
      await bitgetCard.getByText('未连接').waitFor();
      await bitgetCard.getByText(/统一账户（UTA）/).waitFor();
      const quickBtn = bitgetCard.locator('[data-bitget-quick-reuse]');
      await quickBtn.waitFor();
      await assertCleanLayout(page, `${label}-asset-bitget-before-reuse`);

      await quickBtn.click();
      const bgDialog = page.getByRole('dialog');
      await bgDialog.waitFor();
      await bgDialog.getByRole('heading', { name: /Bitget/ }).waitFor();
      await bgDialog.getByRole('button', { name: '取消' }).click();
      assert.equal(postedBodies.length, postsBeforeBitget, '取消 Bitget 二次确认后不得发送写请求');

      // 首次保存失败显示内联错误，重试后成功切已互通并即时同步（无 35s 假时钟垫片）
      failNextUpdate = true;
      await quickBtn.click();
      await bgDialog.waitFor();
      await bgDialog.getByRole('button', { name: '确认只读复用' }).click();
      await bitgetCard.locator('[data-bitget-reuse-message]').getByText('模拟保存失败').waitFor();

      await quickBtn.click();
      await bgDialog.waitFor();
      await bgDialog.getByRole('button', { name: '确认只读复用' }).click();

      await bitgetCard.getByText('已互通').waitFor();
      await bitgetCard.getByText(/正只读复用「原生跨所 · Bitget 交易 API」/).waitFor();
      assert.equal(await bitgetCard.locator('[data-bitget-quick-reuse]').count(), 0);
      assert.deepEqual(postedBodies.at(-1), {
        bindings: { 'asset:bitget': 'native-spread:bitget' },
        confirmTradeKeyRead: true,
      });
      await assertCleanLayout(page, `${label}-asset-bitget-reused`);

      // 切回资产总览验证 Bitget 余额已在连续时钟下即时同步进资产明细并可展开明细核对
      await page.getByRole('button', { name: '资产总览' }).click();
      const holdings = page.locator('.holdings');
      await holdings.waitFor();
      const bitgetRow = holdings.locator('tr', { hasText: 'Bitget' });
      await bitgetRow.waitFor();
      await bitgetRow.getByText(/10,011\.74/).waitFor();
      await bitgetRow.getByRole('button', { name: /查看/ }).click();
      await holdings.getByText(/统一账户（净权益）/).waitFor();
      await assertCleanLayout(page, `${label}-asset-overview-bitget-synced`);
    });
  }
});

test('Bitget 一键复用撞上在途挂载自动同步：遇到 409 busy 自动重试并即时入账', async t => {
  const now = Date.UTC(2026, 11, 18, 16, 0, 0);
  let clock = now;
  let syncCalls = 0;
  let busyResponses = 0;
  let markFirstSyncStarted;
  const firstSyncStarted = new Promise(resolve => { markFirstSyncStarted = resolve; });
  let releaseFirstSync;
  const holdFirstSync = new Promise(resolve => { releaseFirstSync = resolve; });
  t.after(() => releaseFirstSync?.());

  const site = await serve(t, h => {
    let assetRef = null;
    const reuse = createCredentialReuseManager({
      dir: h.dir,
      now: () => clock,
      providers: {
        nativeBitget: () => ({
          apiKey: 'bg-race-key-8899',
          apiSecret: 'bg-race-sec-7766',
          passphrase: 'bg-race-pass-5544',
          accountMode: 'uta',
          uid: '6677889900',
          revision: 'hash-race:1',
          accountModeHint: '统一账户（UTA）',
        }),
        assetOwnConfigured: () => assetRef?.ownConnectionFlags?.() ?? { gate: false, hyperliquid: false, bitget: false },
      },
      onChange: () => { assetRef?.onCredentialReuseChange?.(); },
    });
    const from = join(h.dir, 'workbench-ledger.sqlite');
    writeWorkbenchLedger(from, { now: clock });
    importLedger({ from, owner: OWNER, dataDir: h.dir, now: () => clock });
    writeFileSync(join(h.dir, CREDENTIAL_KEY_FILE), '1'.repeat(64), { flag: 'wx', mode: 0o600 });
    const asset = createAssetStore(join(h.dir, ASSET_DB_FILE), {
      now: () => clock,
      credentialFallback: reuse.assetFallback(),
      sources: {
        quotes: async () => {
          if (syncCalls === 1) {
            markFirstSyncStarted?.();
            await holdFirstSync;
          }
          const at = new Date(clock).toISOString();
          return { VIRTUAL: { price: 1, at, source: 'fixture' }, USDT: { price: 1, at, source: 'fixture' }, USDC: { price: 1, at, source: 'fixture' } };
        },
        yuanQuote: async () => ({ rate: 7.2, status: { source: 'Coinbase', fetchedAt: new Date(clock).toISOString(), rateDate: null, error: null } }),
        syncBitget: async () => ({
          total: 10_011.74,
          details: [{ coin: 'USDT', account: '统一账户（净权益）', quantity: 10_011.74, price: 1, value: 10_011.74 }],
          updatedAt: new Date(clock).toISOString(),
          verifiedAt: clock,
        }),
      },
    });
    assetRef = asset;
    t.after(() => asset.close());

    return {
      views: {
        asset: {
          state: asset.state,
          ledger: asset.ledger,
          history: asset.history,
          dailyChanges: asset.dailyChanges,
          withdrawals: asset.withdrawals,
          cashFlows: asset.cashFlows,
          period: asset.period,
          positions: asset.positions,
          fills: asset.fills,
          spotShield: asset.spotShield,
          editAsset: asset.editAsset,
          editFx: asset.editFx,
          saveWithdrawal: asset.saveWithdrawal,
          deleteWithdrawal: asset.deleteWithdrawal,
          saveCashFlow: asset.saveCashFlow,
          importSource: asset.importSource,
          sync: async (body, opts) => {
            syncCalls += 1;
            clock += 1_000;
            try {
              return await asset.sync(body, opts);
            } catch (error) {
              if (error && typeof error === 'object' && 'code' in error && error.code === 'busy') {
                busyResponses += 1;
                releaseFirstSync?.();
              }
              throw error;
            }
          },
          connect: asset.connect,
          disconnect: asset.disconnect,
          saveAsterAccount: asset.saveAsterAccount,
          deleteAsterAccount: asset.deleteAsterAccount,
          saveEvmKey: asset.saveEvmKey,
          deleteEvmKey: asset.deleteEvmKey,
          addEvmWallet: asset.addEvmWallet,
          editEvmWallet: asset.editEvmWallet,
          deleteEvmWallet: asset.deleteEvmWallet,
          refreshEvmWallets: asset.refreshEvmWallets,
        },
      },
      moduleHttp: registerModuleHttp([cockpitHttp({
        overview: async () => ({ generatedAt: new Date(clock).toISOString(), killSwitch: { active: false, recent: [] }, margins: { items: [], warnings: [] } }),
        credentialReuseView: () => reuse.view(),
        credentialReuseUpdate: body => reuse.update(body),
      })]),
    };
  });

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/asset/connections');
  await firstSyncStarted;

  const bitgetCard = page.locator('[data-connection-card="bitget"]');
  const quickBtn = bitgetCard.locator('[data-bitget-quick-reuse]');
  await quickBtn.waitFor();
  await quickBtn.click();
  const bgDialog = page.getByRole('dialog');
  await bgDialog.waitFor();
  await bgDialog.getByRole('button', { name: '确认只读复用' }).click();
  await bitgetCard.getByText('已互通').waitFor();

  // 切回总览：即便首轮复用同步撞上在途挂载同步返回 409 busy，有界重试自动接管锁并跳过 30 秒节流即时入账
  await page.getByRole('button', { name: '资产总览' }).click();
  const holdings = page.locator('.holdings');
  await holdings.waitFor();
  const bitgetRow = holdings.locator('tr', { hasText: 'Bitget' });
  await bitgetRow.waitFor();
  await bitgetRow.getByText(/10,011\.74/).waitFor();
  assert.ok(busyResponses >= 1, `应真实触发并恢复至少 1 次 409 busy（实际 ${busyResponses}）`);
  assert.ok(syncCalls >= 3, `应经历挂载同步、409 撞锁与有界重试（实际 ${syncCalls}）`);
});
