import { createInterestCache } from '../../src/cap-yt/interest-cache.ts';
import { createCapYtStore } from '../../src/cap-yt/store.ts';
import { CAP_CASH_LOADING } from '../../src/cap-yt/cash.ts';
import { InterestUnavailable } from '../../src/cap-yt/interest.ts';
// Cap Pendle YT-stcUSD 监控页真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP，5 分区子路由）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CAP_YT_CAMPAIGN, CAP_YT_CONTRACTS, CAP_YT_MORPHO_CORE_MARKET } from '../../src/cap-yt/contracts.ts';
import { CAP_DUMP_TRACKED_WALLETS, CAP_DUMP_UPBIT_DEPOSITS } from '../../src/cap-yt/dump-registry.ts';
import { createCapYtFeed } from '../../src/cap-yt/feed.ts';
import { capYtHttp } from '../../src/cap-yt/http.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { hidden, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

const W1_ID = '11111111-1111-4111-8111-111111111111';
const W2_ID = '22222222-2222-4222-8222-222222222222';
const W1_ADDR = '0x1111111111111111111111111111111111111a2b';
const W2_ADDR = '0x2222222222222222222222222222222222223c4d';

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => { await browser?.close().catch(() => {}); });

async function assertCleanLayout(page, label) {
  const layout = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const inlineStyles = [...document.querySelectorAll('.capyt-page [style]')].filter(el => !el.closest('.svg-plot')).length;
    const text = document.body.innerText;
    return { overflow, inlineStyles, text };
  });
  assert.ok(layout.overflow <= 1, `${label} 水平溢出 ${layout.overflow}px`);
  assert.equal(layout.inlineStyles, 0, `${label} 不允许在业务组件写内联 style`);
  assert.equal(layout.text.includes(W1_ADDR), false, `${label} 页面文本绝不含用户完整 EVM 地址`);
  assert.equal(layout.text.includes(W2_ADDR), false, `${label} 页面文本绝不含用户完整 EVM 地址`);
  const lowerText = layout.text.toLowerCase();
  for (const w of CAP_DUMP_TRACKED_WALLETS) {
    assert.equal(lowerText.includes(w.address), false, `${label} 页面文本绝不含服务端追踪地址 ${w.key}`);
  }
  for (const dep of CAP_DUMP_UPBIT_DEPOSITS) {
    assert.equal(lowerText.includes(dep.address), false, `${label} 页面文本绝不含 Upbit 通道完整地址 ${dep.key}`);
  }
}

async function startCapYtPage(t, size, { empty = false, initialClock = Date.UTC(2026, 11, 21, 8, 0, 0), installClock = false, seedExit = false, seedCosts = false, useImpliedQuote = false } = {}) {
  let clock = initialClock;
  let sourceMode = 'live';
  const allocationAt = () => (sourceMode === 'delayed' ? initialClock : clock) - 600_000;
  let binanceOiUsd = 18_500_000;
  let block = 22_000_100;
  let alertsPollCount = 0;
  let historyPollCount = 0;
  let activeFeed;
  const sentTests = [];
  const site = await serve(t, async h => {
    const store = createCapYtStore({ dir: h.dir });
    const history = createInterestCache(store);
    for (const addr of [W1_ADDR, W2_ADDR]) {
      history.advance(addr, { number: block - 60, at: clock - 720_000, hash: '0x' + 'b'.repeat(64),
        indexed: true, amount: String((addr === W1_ADDR ? 500n : 0n) * 10n ** 18n) }, true);
    }
    const feed = createCapYtFeed({
      store, dir: h.dir,
      now: () => clock,
      alertRobotName: '测试飞书机器人',
      alertNotify: () => true,
      alertSendTest: async text => { sentTests.push(text); },
      clients: {
        async fetchInterest(addresses, head, at) {
          if (sourceMode === 'historyMissing') throw new InterestUnavailable('历史汇率待核');
          if (sourceMode === 'walletPending') {
            return { head, through: head - 4060, finalizedBlock: head - 60, finalizedAt: at - 720_000, amounts: null };
          }
          return { source: sourceMode.startsWith('wallet') ? 'blocks' : 'pendle',
            head, through: head - 60, finalizedBlock: head - 60, finalizedAt: at - 720_000,
            amounts: new Map(addresses.map(a => [a, a === W1_ADDR ? 500 : 0])) };
        },
        async fetchOnchainYt(addresses) {
          const balances = new Map();
          for (const a of addresses) {
            balances.set(a, a === W1_ADDR ? 1_000_000 : a === W2_ADDR && !sourceMode.startsWith('wallet') ? 150_000 : 0);
          }
          return {
            endpointLabel: 'mock-rpc',
            totalSupply: 18_420_000,
            balances,
            blockNumber: ++block,
            blockHash: sourceMode === 'walletAnchor' ? null : '0x' + block.toString(16).padStart(64, '0'),
            blockTimestamp: clock,
            dumpWallets: [
              { key: 'safe_6b00', capBalance: 62_600_000, ethBalance: 0.012 },
              { key: 'burner_6c40', capBalance: 5_000_000, ethBalance: 0.05 },
              { key: 'burner_27e8', capBalance: 160_000, ethBalance: 0.0498 },
              { key: 'res_0de2', capBalance: 510_000, ethBalance: 0 },
              { key: 'res_3c4b', capBalance: 420_000, ethBalance: 0 },
              { key: 'res_1f53', capBalance: 250_000, ethBalance: 0 },
              { key: 'res_ff7d', capBalance: 220_000, ethBalance: 0 },
              { key: 'res_434d', capBalance: 210_000, ethBalance: 0 },
              { key: 'bithumb_01f9', capBalance: 5_050_000, ethBalance: 0.12 },
              { key: 'upbit_hot', capBalance: 95_200_000, ethBalance: 4.5 },
              { key: 'watch_7a84', capBalance: 14_170_000, ethBalance: 0.0001 },
            ],
            morphoCore: {
              marketId: CAP_YT_MORPHO_CORE_MARKET.marketId,
              label: CAP_YT_MORPHO_CORE_MARKET.label,
              isCore: true,
              listed: true,
              source: 'onchain',
              collateralSymbol: 'PT-stcUSD',
              loanSymbol: 'USDC',
              lltv: 0.86,
              supplyAssets: 10,
              borrowAssets: 0,
              liquidityAssets: 10,
              supplyUsd: 10,
              borrowUsd: 0,
              liquidityUsd: 10,
              utilization: 0,
              supplyApy: null,
              borrowApy: null,
              oracle: CAP_YT_CONTRACTS.morphoPtUsdcOracle,
            },
          };
        },
        async fetchCapCampaign() {
          return {
            asOf: new Date(allocationAt()).toISOString(),
            startMs: CAP_YT_CAMPAIGN.startMs,
            maturityMs: CAP_YT_CAMPAIGN.maturityMs,
            capTotal: 15_000_000,
            ytTotal: 15_970_000,
            holders: 482,
            cumulativeCapAllocated: 1_965_000,
          };
        },
        async fetchCapAccount(addr, _signal, snapshotMs) {
          if (addr === W1_ADDR) {
            return {
              asOf: new Date(allocationAt()).toISOString(),
              ytBalance: 1_000_000,
              ytTotal: 15_970_000,
              allocatedShare: 1_000_000 / 15_970_000,
              cumulativeCapAllocated: 148_250,
            };
          }
          const cached = sourceMode.startsWith('wallet') && snapshotMs !== allocationAt();
          return {
            asOf: new Date(allocationAt() - (cached ? 3_600_000 : 0)).toISOString(),
            ytBalance: 0,
            ytTotal: 15_970_000,
            allocatedShare: 0,
            cumulativeCapAllocated: 0,
          };
        },
        async fetchCapTimeseries(range) {
          const count = range === '7d' ? 14 : 20;
          return Array.from({ length: count }, (_, i) => ({
            at: clock - (count - 1 - i) * 86_400_000,
            ytTotal: 10_000_000 + i * 320_000,
            holders: 240 + i * 12,
            cumulativeCapAllocated: 400_000 + i * 80_000,
            ytPriceUsd: null,
            capPriceUsd: null,
            myEffectiveYt: null,
            myAccruedCap: null,
          }));
        },
        async fetchPendleMarket() {
          const pt = useImpliedQuote ? 1.1252 ** ((clock - CAP_YT_CAMPAIGN.maturityMs) / (365 * 86_400_000)) : .9555;
          return {
            ytPriceUsd: useImpliedQuote ? 1 - pt : .0445,
            ptPriceUsd: pt,
            syPriceUsd: 1.001,
            impliedApy: 0.1252,
            underlyingApy: 0.0725,
            liquidityUsd: 4_820_000,
            volume24hUsd: 695_000,
            totalTvlUsd: 18_200_000,
          };
        },
        async fetchCapPriceAndFunding() {
          const price = sourceMode === 'rateOnly' ? null : seedExit && clock < initialClock
            ? 0.028 + 0.013 * Math.cos((clock - initialClock) / 1_500_000) : 0.0392;
          return {
            capPriceUsd: price,
            capPriceSource: 'Gate',
            capPriceAt: price === null ? null : clock,
            funding: [
              { venue: 'Binance', symbol: 'CAPUSDT', markPriceUsd: price === null ? null : 0.03922, fundingRatePeriod: 0.000359, intervalHours: 4, fundingAnnualizedPct: 78.62, openInterestUsd: binanceOiUsd, source: 'platform', updatedAt: clock, openInterestAt: clock },
              { venue: 'Bybit', symbol: 'CAPUSDT', markPriceUsd: price === null ? null : 0.03921, fundingRatePeriod: 0.00005, intervalHours: 4, fundingAnnualizedPct: 10.95, openInterestUsd: 5_620_000, source: 'platform', updatedAt: clock, openInterestAt: clock },
              { venue: 'Gate', symbol: 'CAP_USDT', markPriceUsd: price, fundingRatePeriod: -0.000065, intervalHours: 4, fundingAnnualizedPct: -14.235, openInterestUsd: 1_940_000, source: 'public', updatedAt: clock, openInterestAt: clock },
              { venue: 'Lighter', symbol: 'CAP-PERP', markPriceUsd: price === null ? null : 0.03915, fundingRatePeriod: -0.000022, intervalHours: 8, fundingAnnualizedPct: -2.409, openInterestUsd: 880_000, source: 'public', updatedAt: clock, openInterestAt: clock },
              { venue: 'Aster', symbol: 'CAPUSDT', markPriceUsd: price === null ? null : 0.03925, fundingRatePeriod: 0.000361, intervalHours: 4, fundingAnnualizedPct: 79.06, openInterestUsd: null, source: 'platform', updatedAt: clock, openInterestAt: null },
            ],
            errors: [],
          };
        },
        async fetchPtTransfers() { throw new Error('测试扫描中断'); },
        async fetchUpbitCapMarket() {
          const bids = Array.from({ length: 30 }, (_, i) => ({
            priceKrw: Number((58.0 - i * 0.15).toFixed(2)),
            sizeCap: 420_000 + i * 30_000,
          }));
          const asks = Array.from({ length: 30 }, (_, i) => ({
            priceKrw: Number((58.1 + i * 0.15).toFixed(2)),
            sizeCap: 450_000 + i * 30_000,
          }));
          return {
            fetchedAt: clock,
            exchangeTimestamp: clock,
            tickerAt: clock - 181_000,
            fxAt: clock,
            krwUsdt: 1475,
            priceKrw: 58.05,
            change24hPct: -1.85,
            volume24hCap: 28_500_000,
            volume24hKrw: 1_654_425_000,
            bestBidKrw: bids[0].priceKrw,
            bestAskKrw: asks[0].priceKrw,
            levels: 30,
            bids,
            asks,
          };
        },
        async fetchCapTransfers(fromBlock, toBlock) {
          return {
            events: [],
            scannedFromBlock: fromBlock,
            scannedToBlock: toBlock,
            truncated: false,
            droppedBlocks: 0,
            endpointLabel: 'mock-rpc',
          };
        },
        async fetchMorphoMarkets() {
          return {
            ok: true,
            discoveryComplete: true,
            markets: [{
              marketId: CAP_YT_MORPHO_CORE_MARKET.marketId,
              label: CAP_YT_MORPHO_CORE_MARKET.label,
              isCore: true,
              listed: true,
              source: 'onchain_rest',
              collateralSymbol: 'PT-stcUSD',
              loanSymbol: 'USDC',
              lltv: 0.86,
              supplyAssets: 10,
              borrowAssets: 0,
              liquidityAssets: 10,
              supplyUsd: 10,
              borrowUsd: 0,
              liquidityUsd: 10,
              utilization: 0,
              supplyApy: 0,
              borrowApy: 0,
              oracle: CAP_YT_CONTRACTS.morphoPtUsdcOracle,
            }],
            detail: 'mock',
            error: null,
          };
        },
      },
      readEvmWallets: async () => empty
        ? { imported: true, wallets: [] }
        : {
            imported: true,
            wallets: [
              { id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false },
              { id: W2_ID, name: '新增仓位', label: '3c4d', address: W2_ADDR, unreadable: false },
            ],
          },
      readAssetPositions: async () => ({
        capCash: () => sourceMode === 'cashChecking' ? { cash: null, issue: CAP_CASH_LOADING } : sourceMode === 'cashMissing' ? { cash: null, issue: '等待 Binance 流水' } : {
          cash: { at: clock, from: CAP_YT_CAMPAIGN.startMs, fundingUsd: 17, feesUsd: -5, realizedUsd: 48,
            netUsd: 60, trades: 19, fundingEvents: 22, bnbEstimated: false }, issue: null },
        schemaVersion: 1,
        generatedAt: new Date(clock).toISOString(),
        exchanges: [{
          id: 'bybit', name: 'Bybit', accounts: [{ configured: true, scopes: [
            { id: 'inverse', status: 'error', error: 'offline', positions: [] },
          ] }],
        }, {
          id: 'binance',
          name: 'Binance',
          accounts: [{
            id: 'binance-1',
            name: 'Binance 主户',
            configured: sourceMode !== 'unconfigured',
            revision: '1',
            scopes: [{
              id: 'um',
              label: '合约',
              status: sourceMode === 'stale' ? 'stale' : 'live',
              refreshing: false,
              fetchedAt: new Date(clock).toISOString(),
              error: null,
              positions: [{
                id: 'pos-cap-1',
                symbol: 'CAPUSDT',
                instrumentId: 'CAPUSDT',
                side: 'short',
                quantity: sourceMode === 'partial' ? '150000' : '380000',
                quantityUnit: 'CAP',
                contractSize: '1',
                entryPrice: '0.0428',
                markPrice: '0.0392',
                notional: '14896',
                unrealizedPnl: '1368',
                leverage: '2',
                liquidationPrice: null,
                priceCurrency: 'USDT',
                notionalCurrency: 'USDT',
                pnlCurrency: 'USDT',
                marginMode: 'cross',
                sourceUpdatedAt: new Date(clock).toISOString(),
              }],
            }],
          }],
        }],
      }),
    });
    if (seedCosts) {
      feed.saveCostBasis(W1_ID, 5000);
      feed.saveCostBasis(W2_ID, 1000);
    }
    if (seedExit) {
      sourceMode = 'partial';
      clock = initialClock - 2 * 86_400_000;
      await feed.pollOnce();
      for (let i = 24; i > 0; i--) {
        clock = initialClock - i * 300_000;
        await feed.pollOnce();
      }
      sourceMode = 'live';
      clock = initialClock;
    }
    await feed.refreshNow();
    activeFeed = feed;
    t.after(() => feed.close());
    return {
      moduleHttp: registerModuleHttp([capYtHttp({
        view: opts => feed.view(opts),
        history: (range, sig) => {
          historyPollCount += 1;
          return feed.history(range, sig);
        },
        refresh: sig => feed.refreshNow(sig),
        saveCostBasis: feed.saveCostBasis,
        saveManualHedge: input => feed.saveManualHedge(input),
        deleteManualHedge: id => feed.deleteManualHedge(id),
        alertsView: () => {
          alertsPollCount += 1;
          return feed.alertsView();
        },
        saveAlerts: body => feed.saveAlerts(body),
        testAlert: () => feed.testAlert(),
      })]),
    };
  });

  const page = await openPage(t, browser, site, size);
  if (installClock) await page.clock.install({ time: initialClock });
  const consoleErrors = [];
  const failedUrls = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('response', res => { if (res.status() >= 400) failedUrls.push(`${res.status()} ${new URL(res.url()).pathname}`); });
  await page.goto(site.origin + '/#/cap-yt');
  await page.getByRole('heading', { name: 'Cap Pendle YT-stcUSD' }).waitFor();
  return {
    page, site, consoleErrors, failedUrls, sentTests,
    getAlertsPollCount: () => alertsPollCount,
    getHistoryPollCount: () => historyPollCount,
    async advanceServerAndPoll(nextClock, nextBinanceOiUsd) {
      clock = nextClock;
      if (nextBinanceOiUsd !== undefined) binanceOiUsd = nextBinanceOiUsd;
      await activeFeed.pollOnce();
    },
    bumpAlertsOnServer(impliedApyHighPct) {
      const current = activeFeed.alertsView();
      return activeFeed.saveAlerts({
        expectedRevision: current.revision,
        config: { ...current.config, impliedApyHighPct },
      });
    },
    completeCash() { sourceMode = 'live'; },
    async refreshWith(mode, elapsed = 30_000) {
      sourceMode = mode;
      clock += elapsed;
      await page.getByRole('button', { name: '立即刷新' }).click();
    },
  };
}

describe('cap-yt browser', { concurrency: 2 }, () => {
  test('旧版钱包局部失败但仍有小计时不报整仓奖励与覆盖率', async t => {
    const { page } = await startCapYtPage(t, viewport, { seedCosts: true });
    await page.route('**/api/cap-yt', async route => {
      const response = await route.fetch();
      const data = await response.json();
      assert.equal(data.sources.cap.ok && data.sources.asset.ok, true);
      delete data.position.accruedCapComplete;
      data.wallets[1].error = '单户读取失败';
      data.wallets[1].accruedCap = null;
      data.position.accruedCap = 100;
      data.hedge.coverageAccruedPct = 100;
      await route.fulfill({ json: data });
    });
    await page.reload();
    const reward = page.locator('.capyt-kpi').filter({ hasText: '已累计 $CAP 奖励' });
    await reward.waitFor({ timeout: 5000 });
    assert.match(await reward.innerText(), /等待钱包核对/);
    assert.doesNotMatch(await page.locator('body').innerText(), /覆盖已累计\s+100(?:\.0+)?%/);
  });

  test('官方整点延迟时标注快照时间，保留卖出与覆盖率测算，恢复后自动撤下提示', async t => {
    const initialClock = Date.UTC(2026, 11, 24, 16, 10);
    const { page, consoleErrors, refreshWith } = await startCapYtPage(t, viewport, { initialClock, seedCosts: true });
    const immediate = page.getByRole('region', { name: '当前锁定盈亏与 CAP 成本' });
    const sale = page.getByRole('region', { name: 'YT 持有临界条件' });
    const coverage = page.getByRole('region', { name: 'YT 退出评估' });
    const grid = sale.getByRole('table');
    await grid.waitFor();
    assert.equal(await sale.locator('svg').count(), 0);
    await sale.getByText('CAP 持平价 · 全网 YT 不变').waitFor();
    await sale.getByText('全网 YT 临界规模 · CAP 现价').waitFor();
    assert.equal(await grid.locator('tbody tr').count(), 6);
    assert.equal(await page.getByText(/更新延迟/).count(), 0);
    await refreshWith('delayed', 76 * 60_000);
    const stamp = await page.evaluate(() => {
      const d = new Date('2026-12-24T16:00:00Z');
      return d.toLocaleDateString('sv-SE') + ' ' + d.toTimeString().slice(0, 5);
    });
    for (const panel of [immediate, sale, coverage]) {
      await panel.getByText(`沿用 ${stamp} 官方快照 · 更新延迟 26 分钟`, { exact: true }).waitFor();
    }
    await immediate.getByText('$51,175.00', { exact: true }).waitFor();
    await immediate.getByText('+$52,080.10', { exact: true }).waitFor();
    await grid.waitFor();
    await sale.getByRole('button', { name: '展开逐日卖出情景' }).click();
    await sale.getByText('净收益测算').waitFor();
    await sale.locator('svg').waitFor();
    await sale.getByRole('button', { name: '收起逐日卖出情景' }).click();
    await coverage.locator('dl').waitFor();
    await coverage.getByRole('button', { name: '展开动态曲线与假设' }).click();
    await coverage.getByText(/曲线仅显示历史采样/).waitFor();
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await assertCleanLayout(page, '官方延迟 ' + size.width);
      const mobileView = size.width === mobile.width;
      assert.equal(await grid.getByRole('columnheader').count(), mobileView ? 3 : 6);
      if (mobileView) {
        assert.ok(await grid.evaluate(el => el.offsetWidth <= el.parentElement.clientWidth + 1), '手机一屏显示三列');
        const selected = grid.locator('tbody tr').first().locator('td:visible').last();
        const previous = await selected.innerText();
        await sale.getByRole('button', { name: '跌 60%' }).click();
        await grid.getByRole('columnheader', { name: /CAP 跌 60%/ }).waitFor();
        assert.notEqual(await selected.innerText(), previous);
        const fees = sale.getByRole('button', { name: '套保与费用假设' });
        await fees.click();
        const carry = sale.getByLabel('空单年净成本');
        await carry.fill('');
        assert.equal(await grid.count(), 0);
        await carry.fill('0');
        await grid.waitFor();
        assert.equal(await sale.getByRole('button', { name: '跌 60%' }).getAttribute('aria-pressed'), 'true');
        await fees.click();
      }
      if (process.env.CAP_YT_SCREENSHOT_DIR) {
        await page.setViewportSize({ width: size.width, height: 1400 });
        for (const [name, panel] of [['now', immediate], ['sale', sale], ['coverage', coverage]]) {
          await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
          await panel.screenshot({ caret: 'initial', path: `${process.env.CAP_YT_SCREENSHOT_DIR}/lag-${name}-${size.width}.png` });
        }
        await page.setViewportSize(size);
      }
    }
    await refreshWith('live');
    await immediate.getByText(/更新延迟/).waitFor({ state: 'detached' });
    await grid.waitFor();
    await grid.getByRole('columnheader', { name: /CAP 跌 60%/ }).waitFor();
    await sale.getByRole('button', { name: '展开逐日卖出情景' }).click();
    await sale.locator('svg').waitFor();
    await coverage.locator('dl').waitFor();
    assert.equal(await page.getByText(/更新延迟|曲线仅显示历史采样/).count(), 0);
    assert.deepEqual(consoleErrors.filter(s => !s.includes('404')), []);
  });

  test('退出评估按空单刷新，展开后才加载曲线，缺价与旧持仓撤下判断', async t => {
    const initialClock = Date.UTC(2026, 11, 22, 6);
    const { page, consoleErrors, getHistoryPollCount, refreshWith, advanceServerAndPoll } =
      await startCapYtPage(t, viewport, { initialClock, seedExit: true });
    const panel = page.getByRole('region', { name: 'YT 退出评估' });
    const sale = page.getByRole('region', { name: 'YT 持有临界条件' });
    await panel.getByText('不加空可覆盖净衰减').waitFor();
    await sale.getByRole('button', { name: '展开逐日卖出情景' }).click();
    await sale.getByText('仅比较差额').waitFor();
    const grid = sale.getByRole('table');
    const before = await grid.innerText();
    await sale.getByText(/至今的涨跌幅线性变化一次/).waitFor();
    await sale.getByText(/现有空单 380,000 CAP/).waitFor();
    assert.equal(getHistoryPollCount(), 0);
    await advanceServerAndPoll(initialClock + 300_000);
    await refreshWith('partial');
    await panel.getByText('补空情景可覆盖净衰减').waitFor();
    await sale.getByText(/现有空单 150,000 CAP/).waitFor();
    assert.notEqual(await grid.innerText(), before);
    const current = await grid.innerText();
    await sale.getByRole('button', { name: '维持现值' }).click();
    await sale.getByText(/价格与规模保持不变/).waitFor();
    await sale.getByRole('button', { name: '自定义到期值' }).click();
    const endPrice = sale.getByRole('spinbutton', { name: '到期 CAP 价格（USD）' });
    await endPrice.fill('0');
    await sale.getByText(/价格须为正/).waitFor();
    assert.equal(await sale.locator('svg').count(), 0);
    await endPrice.fill('0.02');
    await sale.getByLabel('到期全网合格 YT').fill('70');
    assert.equal(await sale.getByText(/达到扩容门槛/).count(), 0, '只调整全网 YT 不能扩容');
    assert.equal(await grid.innerText(), current, '逐日情景的终点不改变临界点基准');
    await sale.getByRole('button', { name: '套保与费用假设' }).click();
    await sale.getByLabel('到期 Total TVL').fill('100');
    await sale.getByText(/Total TVL 达到扩容门槛/).waitFor();
    assert.notEqual(await grid.innerText(), current, '独立 TVL 假设应同时改变持有临界测算');
    await sale.getByLabel('到期 Total TVL').fill('');
    await sale.getByLabel('逐日补空比例').fill('50');
    await sale.getByText(/每日补空未覆盖新增的 50/).waitFor();
    assert.notEqual(await grid.innerText(), current);
    await sale.getByRole('button', { name: '恢复默认情景' }).click();
    await sale.getByRole('button', { name: '套保与费用假设' }).click();
    assert.equal(getHistoryPollCount(), 0, '前瞻不订阅历史');
    await panel.getByRole('button', { name: '展开动态曲线与假设' }).click();
    await panel.locator('svg').waitFor();
    await panel.getByText(/补空情景最近于.*回到 1×/).waitFor();
    await panel.locator('svg').press('Home');
    await panel.getByText('全网合格 YT', { exact: true }).waitFor();
    await panel.locator('svg').press('Escape');
    await panel.getByRole('button', { name: '7 天' }).click();
    assert.ok(getHistoryPollCount() > 0);
    const share = panel.getByLabel('新增奖励未覆盖部分再套保');
    await share.fill('0');
    await panel.getByText('当前情景未覆盖净衰减').waitFor();
    await share.fill('101');
    await panel.getByText('请修正套保假设').waitFor();
    await share.fill('100');
    const cost = panel.getByLabel('套保至领取的综合净成本');
    await cost.fill('90');
    await panel.getByText('全额套保仍不足，关注退出').waitFor();
    await cost.fill('0');
    await panel.getByRole('button', { name: '24 小时' }).click();
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await panel.getByText('补空情景可覆盖净衰减').waitFor();
      await assertCleanLayout(page, '退出评估 ' + size.width);
      assert.ok((await panel.locator('svg').boundingBox()).height >= 180);
      if (process.env.CAP_YT_SCREENSHOT_DIR) {
        await page.setViewportSize({ width: size.width, height: 1250 });
        await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await panel.screenshot({ caret: 'initial', path: process.env.CAP_YT_SCREENSHOT_DIR + '/exit-' + size.width + '.png' });
        await page.setViewportSize(size);
      }
    }
    await refreshWith('rateOnly');
    await panel.getByText('等待有效的 CAP 价格').waitFor();
    assert.equal(await sale.locator('svg').count(), 0);
    assert.equal(await grid.count(), 0);
    assert.equal(await panel.locator('dl').count(), 0);
    await refreshWith('stale');
    await panel.getByText('等待完整的固定数量空单记录').waitFor();
    assert.equal(await sale.locator('svg').count(), 0);
    assert.equal(await grid.count(), 0);
    await refreshWith('live');
    await panel.getByText('不加空可覆盖净衰减').waitFor();
    await panel.getByRole('button', { name: '收起曲线与假设' }).click();
    assert.equal(await panel.locator('svg').count(), 0);
    assert.deepEqual(consoleErrors.filter(s => !s.includes('404')), []);
  });

  test('空钱包跨整点复查后主钱包恢复预测，底息区分缺块、进度和核实后的零值', async t => {
    const { page, consoleErrors, refreshWith } = await startCapYtPage(t, viewport, { initialClock: Date.UTC(2026, 11, 22) });
    const panel = page.locator('#capyt-wallets');
    const rows = panel.locator('tbody tr');
    const claim = rows.first().locator('td').nth(6);
    await refreshWith('walletAnchor');
    await claim.getByText('余额区块待核').waitFor();
    assert.equal(await panel.getByText('正常', { exact: true }).count(), 2);
    assert.match(await rows.first().locator('td').nth(4).innerText(), /[1-9]/);
    assert.equal(await rows.last().locator('td').nth(4).innerText(), '0');
    await refreshWith('walletPending');
    await claim.getByText('待扫 4,000 块').waitFor();
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await claim.scrollIntoViewIfNeeded();
      await assertCleanLayout(page, '钱包回溯 ' + size.width);
      if (process.env.CAP_YT_SCREENSHOT_DIR) {
        await panel.screenshot({ caret: 'initial', path: process.env.CAP_YT_SCREENSHOT_DIR + '/wallet-' + size.width + '.png' });
      }
    }
    await page.setViewportSize(viewport);
    await refreshWith('walletDone');
    await claim.getByText('链上折算').waitFor();
    assert.match(await claim.innerText(), /\$500\.00/);
    assert.match(await rows.last().locator('td').nth(6).innerText(), /\$0\.00/);
    assert.deepEqual(consoleErrors.filter(s => !s.includes('404')), []);
  });

  test('已领底息自动回溯、累计覆盖与清空，配对锁价独立于现价，持仓过期撤下', async t => {
    const { page, consoleErrors, refreshWith, completeCash } = await startCapYtPage(t, viewport, {
      initialClock: Date.UTC(2026, 11, 22), useImpliedQuote: true,
    });
    const panel = page.getByRole('region', { name: '当前锁定盈亏与 CAP 成本' });
    await panel.getByText(/底息链上已确认至/).waitFor();
    await panel.getByText(/累计已领 YT 底息 · Pendle 回执/).waitFor();
    const nowPanel = panel.locator('dl').first();
    await nowPanel.getByText('CAP 净成本价', { exact: true }).waitFor();
    assert.equal(await nowPanel.locator('dd').nth(1).innerText(), '—');
    await panel.getByText('2 个钱包缺少原始投入', { exact: false }).waitFor();
    await panel.getByRole('button', { name: '填写投入与底息' }).click();
    const inputs = page.locator('.capyt-inline-edit');
    const save = async i => {
      const button = inputs.nth(i).getByRole('button');
      await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/cap-yt/cost-basis')), button.click()]);
      await button.filter({ hasText: /^保存$/ }).waitFor();
    };
    await page.getByLabel('主力钱包 投入成本 USDC').fill('5000');
    await save(0);
    await page.getByLabel('新增仓位 投入成本 USDC').fill('1000');
    await save(1);
    // 148250 × 0.0428 − 6000 + 500 + 60 = 905.10，余下空单不计入。
    await panel.getByText('+$905.10', { exact: true }).waitFor();
    for (const text of ['+$17.00', '-$5.00', '+$48.00', '+$60.00']) await panel.getByText(text, { exact: true }).waitFor();
    const sale = page.getByRole('region', { name: 'YT 持有临界条件' });
    await sale.getByRole('table').waitFor();
    if (process.env.CAP_YT_SCREENSHOT_DIR) {
      for (const size of [viewport, mobile]) {
        await page.setViewportSize({ width: size.width, height: 1350 });
        await sale.screenshot({ caret: 'initial', path: process.env.CAP_YT_SCREENSHOT_DIR + '/thresholds-' + size.width + '.png' });
      }
      await page.setViewportSize(viewport);
    }
    await sale.getByRole('button', { name: '展开逐日卖出情景' }).click();
    await sale.getByText('净收益测算').waitFor();
    await sale.getByText(/Binance 空单历史净收支 \+\$60.00/).waitFor();
    await nowPanel.getByText('+$32,427.54', { exact: true }).waitFor();
    await sale.getByRole('button', { name: '套保与费用假设' }).click();
    await sale.getByLabel('YT 卖出手续费与滑点').fill('1');
    await nowPanel.getByText('+$32,112.32', { exact: true }).waitFor();
    await sale.getByText(/YT 卖出损耗 1.00%/).waitFor();
    await panel.getByText('+$905.10', { exact: true }).waitFor();
    await sale.getByLabel('YT 卖出手续费与滑点').fill('100');
    await panel.getByText(/请在套保与费用假设中/).waitFor();
    assert.equal(await sale.getByRole('table').count(), 0);
    assert.equal(await nowPanel.locator('dd').nth(1).innerText(), '—');
    await sale.getByRole('button', { name: '恢复默认情景' }).click();
    await nowPanel.getByText('+$32,427.54', { exact: true }).waitFor();
    await sale.getByRole('button', { name: '套保与费用假设' }).click();
    await sale.getByRole('button', { name: '自定义到期值' }).click();
    await sale.getByRole('spinbutton', { name: '到期 CAP 价格（USD）' }).fill('0.016');
    await sale.getByLabel('到期全网合格 YT').fill('32');
    await sale.getByText(/情景最高点 · 持有 \d+ 天/).waitFor();
    const chart = sale.locator('svg');
    await chart.press('Home');
    await sale.locator('.capyt-tip-time').filter({ hasText: /2026-12-22/ }).waitFor();
    await chart.press('ArrowRight');
    await sale.locator('.capyt-tip-time').filter({ hasText: /2026-12-23/ }).waitFor();
    await chart.press('End');
    await sale.locator('.capyt-tip-time').filter({ hasText: /2027-03-18/ }).waitFor();
    await chart.press('Escape');
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await assertCleanLayout(page, '逐日卖出 ' + size.width);
      assert.equal(await sale.locator('.capyt-sale-peak circle').count(), 1);
      await chart.click({ position: { x: 110, y: 140 } });
      await sale.getByText('累计 CAP 估值', { exact: true }).waitFor();
      await chart.press('Escape');
      await page.mouse.move(1, 1);
      if (process.env.CAP_YT_SCREENSHOT_DIR) {
        await page.setViewportSize({ width: size.width, height: 1350 });
        await chart.evaluate(el => el.blur());
        await sale.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await sale.screenshot({ caret: 'initial', path: process.env.CAP_YT_SCREENSHOT_DIR + '/sale-' + size.width + '.png' });
        await page.setViewportSize(size);
      }
    }
    await page.setViewportSize(viewport);
    await panel.getByText(/现在卖出将有 231,750 CAP 超额空单/).waitFor();
    const held = panel.locator('dl[aria-label="持有 YT 至到期"]');
    const holdValue = label => held.locator('div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd').innerText();
    const qty = async label => Number((await holdValue(label)).replaceAll(',', ''));
    const total = await qty('预计到期 CAP 总量');
    assert.equal(await qty('官方已分配 CAP'), 148250);
    assert.ok(total > 380000);
    assert.ok(Math.abs(total - 148250 - await qty('快照后至到期预计新增 CAP')) < .02);
    assert.match(await holdValue('预计配对 CAP / 配对金额'), /^380,000 \//);
    assert.notEqual(await holdValue('预计 CAP 净成本价'), '$0.036695');
    assert.notEqual(await holdValue('预计 CAP 净成本价'), '—');
    const override = page.getByLabel('主力钱包 补录已领底息 USD');
    await override.fill('0');
    await save(0);
    await panel.getByText('+$405.10', { exact: true }).waitFor();
    await override.fill('250');
    await save(0);
    await panel.getByText('+$655.10', { exact: true }).waitFor();
    await override.fill('');
    await save(0);
    await panel.getByText('+$905.10', { exact: true }).waitFor();
    await refreshWith('rateOnly');
    await page.getByText('$CAP 现价 —', { exact: true }).waitFor();
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await panel.getByText('+$905.10', { exact: true }).waitFor();
      await assertCleanLayout(page, '锁定盈亏 ' + size.width);
      if (process.env.CAP_YT_SCREENSHOT_DIR) {
        await page.setViewportSize({ width: size.width, height: 1300 });
        await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await panel.screenshot({ caret: 'initial', path: process.env.CAP_YT_SCREENSHOT_DIR + '/lock-' + size.width + '.png' });
        await page.setViewportSize(size);
      }
    }
    await page.setViewportSize(viewport);
    await refreshWith('historyMissing');
    await panel.getByText(/历史汇率待核/).waitFor();
    await panel.getByText('累计已领 YT 底息 · 待更新').waitFor();
    assert.equal(await holdValue('累计已领 YT 底息 · 待更新'), '$500.00');
    for (const size of [viewport, mobile]) {
      await page.setViewportSize(size);
      await assertCleanLayout(page, '上次核实底息 ' + size.width);
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '底息核实时间和待更新原因必须换行可见');
      if (process.env.CAP_YT_SCREENSHOT_DIR) {
        await panel.screenshot({ caret: 'initial', path: process.env.CAP_YT_SCREENSHOT_DIR + '/last-verified-' + size.width + '.png' });
      }
    }
    await page.setViewportSize(viewport);
    assert.equal(await nowPanel.locator('dd').nth(1).innerText(), '—');
    await sale.getByText('仅比较差额').waitFor();
    assert.equal(await panel.getByText('+$905.10', { exact: true }).count(), 0);
    await panel.getByText('+$60.00', { exact: true }).waitFor();
    await refreshWith('cashChecking');
    await panel.getByText(CAP_CASH_LOADING, { exact: false }).waitFor();
    completeCash();
    await panel.getByText('+$905.10', { exact: true }).waitFor({ timeout: 5000 });
    await refreshWith('cashMissing');
    await panel.getByText(/等待 Binance 流水/).waitFor();
    assert.equal(await nowPanel.locator('dd').first().innerText(), '—');
    await sale.getByText(/缺少 Binance 空单历史流水/).waitFor();
    await sale.getByRole('table').waitFor();
    assert.equal(await sale.getByText('最高净收益', { exact: true }).count(), 0);
    await panel.getByText('$500.00', { exact: true }).waitFor();
    assert.equal(await panel.getByText('+$905.10', { exact: true }).count(), 0);
    await refreshWith('stale');
    await panel.getByText(/等待空单持仓更新/).waitFor();
    assert.equal(await panel.getByText('+$905.10', { exact: true }).count(), 0);
    assert.deepEqual(consoleErrors.filter(s => !s.includes('404')), []);
  });
  test('桌面 1280×800：4 分区路由、双进度条、健康抽屉、成本编辑、对冲方案与空单、告警 L089 与 R3 时效保护', async t => {
    const { page, site, consoleErrors, failedUrls, sentTests, getAlertsPollCount, getHistoryPollCount, bumpAlertsOnServer, refreshWith, advanceServerAndPoll } = await startCapYtPage(t, viewport, {
      initialClock: Date.UTC(2026, 10, 21, 8),
    });

    // 1) 首屏「仓位与收益」持久框架 + 市场速览 + 情景矩阵 + 钱包仓位
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(bodyText.includes('我的 YT-stcUSD 仓位'));
    assert.ok(bodyText.includes('已累计 $CAP 奖励'));
    assert.ok(bodyText.includes('预期净盈亏（当前规模）'));
    assert.ok(bodyText.includes('已对冲 CAP 永续空单（Binance + 手动）'));
    assert.ok(bodyText.includes('主力钱包 (…1a2b)'));
    assert.ok(bodyText.includes('链上待下小时计入'));
    assert.equal(getHistoryPollCount(), 0, '首屏 overview 不轮询 /api/cap-yt/history');
    assert.equal(getAlertsPollCount(), 0, '首屏 overview 不轮询 /api/cap-yt/alerts');

    // 校验单行双进度条（YT 到期进度 + $65M 扩容门槛）
    const maturityRegion = page.getByRole('region', { name: 'YT 到期进度' });
    await maturityRegion.getByText('活动未开始').waitFor();
    await maturityRegion.getByText(/距到期还剩 116 天 1[56] 小时/).waitFor();
    await maturityRegion.getByText('起息 2026-11-26 09:00 UTC').waitFor();
    await maturityRegion.getByText('到期 2027-03-18 00:00 UTC').waitFor();
    assert.equal(Number(await maturityRegion.locator('progress').getAttribute('value')), 0);

    const expansionRegion = page.getByRole('region', { name: '全网扩容门槛进度' });
    await expansionRegion.getByText(/\$18\.20M \/ \$65\.00M/).waitFor();
    const expVal = Number(await expansionRegion.locator('progress').getAttribute('value'));
    assert.ok(expVal === 28, `扩容门槛进度异常: ${expVal}`);

    // 页头数据源健康按钮：默认收起，点击展开与收起
    const healthBtn = page.getByRole('button', { name: /数据源 .* 正常/ });
    assert.equal(await healthBtn.getAttribute('aria-expanded'), 'false');
    await healthBtn.click();
    assert.equal(await healthBtn.getAttribute('aria-expanded'), 'true');
    const healthDrawer = page.getByRole('region', { name: '数据源健康详情' });
    await healthDrawer.getByText('mock-rpc').waitFor();
    await healthDrawer.getByText('Binance 自动持仓', { exact: true }).waitFor();
    await assertCleanLayout(page, '桌面 overview + 健康抽屉');
    if (process.env.CAP_YT_SCREENSHOT_DIR) await page.screenshot({ path: process.env.CAP_YT_SCREENSHOT_DIR + '/binance-1280.png' });
    await page.keyboard.press('Escape');
    await healthDrawer.waitFor({ state: 'hidden' });

    // 立即刷新 -> 触发 10 秒冷却提示
    await page.getByRole('button', { name: '立即刷新' }).click();
    await page.getByText(/冷却中/).waitFor();
    // 进入活动期，后续情景有有效的官方累计快照。
    await advanceServerAndPoll(Date.UTC(2026, 11, 21, 8));
    await page.getByRole('button', { name: '立即刷新' }).click();
    await maturityRegion.getByText(/已过/).first().waitFor();

    // 钱包成本编辑并持久化（W1 录入 $42,500 + W2 150k YT 回退现值 $6,675 = 混合基准 $49,175）
    const costInput = page.locator('.capyt-inline-edit input').first();
    await costInput.fill('42500');
    await page.locator('.capyt-inline-edit button', { hasText: '保存' }).first().click();
    await page.getByText('已录入 + 现值折算 $49,175.00').waitFor();

    // 2) 切换到「对冲方案与空单」（#/cap-yt/hedge）
    const subNav = page.getByRole('navigation', { name: 'Cap YT 分区导航' });
    await subNav.getByRole('link', { name: /对冲方案与空单/ }).click();
    assert.equal(await page.evaluate(() => location.hash), '#/cap-yt/hedge');

    // 验证外壳 .open-pages 只保留 1 个 Cap YT 标签且记住子路由
    const capYtTabsCount = await page.locator('.open-pages .page-tab', { hasText: 'Cap YT' }).count();
    assert.equal(capYtTabsCount, 1, '同一模块跨子页签只能有 1 个顶部标签');

    const planPanel = page.getByRole('region', { name: '建议对冲与暴涨容错' });
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=1/ }).waitFor();
    await planPanel.getByText('个人累计进度 s（已累计 / 预期总计）').waitFor();
    const scheduleTable = planPanel.getByRole('table', { name: '日期对冲节奏表' });
    await scheduleTable.locator('tr.capyt-row-highlight', { hasText: '现在' }).waitFor();
    await scheduleTable.locator('tr', { hasText: '2027-03-18' }).waitFor();
    const checkResume = async table => {
      const chip = subNav.getByRole('link', { name: /对冲方案与空单/ }).locator('.capyt-tab-chip');
      const kpi = page.locator('.capyt-kpi-action');
      const waiting = planPanel.locator('.capyt-verdict-hero').getByText(/CAP → 待核对/);
      await chip.waitFor();
      await kpi.waitFor();
      const node = await table.elementHandle();
      await hidden(page, true);
      const resume = await nextRequest(page, '**/api/cap-yt');
      await hidden(page, false);
      const heldSnapshot = await resume.taken;
      await planPanel.getByText('上次快照').waitFor();
      await waiting.waitFor();
      assert.ok(await node.evaluate(el => el.isConnected));
      assert.equal(await kpi.count(), 0);
      assert.equal(await chip.count(), 0);
      await heldSnapshot.fallback();
      await planPanel.getByText('上次快照').waitFor({ state: 'detached' });
      await chip.waitFor();
      await kpi.waitFor();
      assert.equal(await waiting.count(), 0);
      assert.ok(await node.evaluate(el => el.isConnected));
    };
    await checkResume(scheduleTable);

    await planPanel.getByRole('button', { name: '偏早锁利 (γ=0.5)' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=0\.5/ }).waitFor();
    await planPanel.getByRole('button', { name: '满空已累计 (γ=0)' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=0/ }).waitFor();
    await planPanel.getByRole('button', { name: '均衡 (γ=1)' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=1/ }).waitFor();

    // 固定目标全网 YT 稀释情景：预设 50M / 65M 扩容、自定义校验与持久化、恢复当前规模
    const dilutionSelect = planPanel.getByLabel('全网 YT 稀释情景');
    assert.equal(await dilutionSelect.inputValue(), 'current');
    const heroVal = planPanel.locator('.capyt-verdict-val');
    const baselineHeroQty = Number((await heroVal.innerText()).replace(/[^0-9.]/g, ''));
    assert.ok(baselineHeroQty > 0, '当前规模下应有正建议空单');

    await dilutionSelect.selectOption('50m');
    const dilutionBar = planPanel.locator('.capyt-dilution-bar');
    await dilutionBar.getByText(/假设全网 50M YT（15M 池）/).waitFor();
    await planPanel.locator('.capyt-verdict-hero .capyt-tag.warn', { hasText: '假设 50M' }).waitFor();
    await page.locator('.capyt-kpi-action', { hasText: '· 50M' }).waitFor();
    await planPanel.getByText(/未来各日已累计按假设全网规模 50M YT（15M 池）与现价线性外推/).waitFor();
    const dilutedHeroQty = Number((await heroVal.innerText()).replace(/[^0-9.]/g, ''));
    assert.ok(dilutedHeroQty > baselineHeroQty, `50M 稀释后进度抬升，建议空单应高于当前规模（${dilutedHeroQty} > ${baselineHeroQty}）`);

    await dilutionSelect.selectOption('65m');
    await dilutionBar.getByText(/假设全网 65M YT（15M 池）/).waitFor();
    await dilutionSelect.selectOption('65m_25m');
    await dilutionBar.getByText(/假设全网 65M YT（25M 池）/).waitFor();
    await planPanel.locator('.capyt-verdict-hero .capyt-tag.warn', { hasText: '假设 65M 扩容' }).waitFor();
    await page.locator('.capyt-kpi-action', { hasText: '· 65M 扩容' }).waitFor();

    await dilutionSelect.selectOption('custom');
    const customYtInput = planPanel.getByLabel('目标全网 YT (M)');
    await customYtInput.waitFor();
    assert.equal(await customYtInput.inputValue(), '65', '首次切自定义应预填上一预设规模');
    await customYtInput.fill('1');
    await planPanel.getByText(/目标全网 YT（1M）小于当前本组持仓（1\.15M）/).waitFor();
    assert.equal(await planPanel.locator('.capyt-verdict').count(), 0, '目标小于本组持仓时应撤下方案');
    assert.equal(await page.locator('.capyt-kpi-action').count(), 0, '目标小于本组持仓时 KPI #4 应撤下建议动作');
    assert.equal(await subNav.getByRole('link', { name: /对冲方案与空单/ }).locator('.capyt-tab-chip').count(), 0, '目标小于本组持仓时对冲 Tab 应撤下建议徽标');
    await customYtInput.fill('50000000');
    await planPanel.getByText(/单位：百万 YT/).waitFor();
    await customYtInput.fill('40');
    await dilutionBar.getByText(/假设全网 40M YT（15M 池）/).waitFor();
    await page.locator('.capyt-kpi-action', { hasText: '· 40M' }).waitFor();

    // 刷新页面后自定义稀释情景应从 localStorage 持久化恢复
    await page.reload();
    await page.getByRole('heading', { name: 'Cap Pendle YT-stcUSD' }).waitFor();
    assert.equal(await dilutionSelect.inputValue(), 'custom', '刷新后应保留自定义稀释档');
    assert.equal(await customYtInput.inputValue(), '40', '刷新后应保留自定义目标规模 40M');
    await dilutionBar.getByText(/假设全网 40M YT（15M 池）/).waitFor();

    await dilutionBar.getByRole('button', { name: '恢复当前规模' }).click();
    assert.equal(await dilutionSelect.inputValue(), 'current');
    assert.equal(await dilutionBar.count(), 0);
    assert.equal(await page.locator('.capyt-kpi-action', { hasText: '· 40M' }).count(), 0);

    // 原地切换到「币价压力表」再切回「日期对冲节奏表」
    await planPanel.getByRole('tab', { name: /币价压力表/ }).click();
    const stressTable = planPanel.getByRole('table', { name: '币价压力表' });
    await stressTable.locator('tr.capyt-row-highlight').waitFor();
    await checkResume(stressTable);
    await planPanel.getByRole('tab', { name: '日期对冲节奏表' }).click();
    await scheduleTable.waitFor();

    // 预算受限与绝对价格上限
    await planPanel.getByLabel(/空单保证金预算/).fill('100');
    await planPanel.getByText('（受保证金预算限制）').waitFor();
    await scheduleTable.locator('.capyt-tag.warn', { hasText: '受限' }).first().waitFor();
    await planPanel.getByRole('button', { name: '绝对价格上限' }).click();
    const anchorInput = planPanel.getByLabel(/锚定价 USD/);
    await anchorInput.waitFor();
    assert.ok(Number(await anchorInput.inputValue()) > 0, '首次切到绝对上限应以现价填入锚定价');
    await planPanel.getByText(/价格上限 [$][0-9]/).first().waitFor();
    await anchorInput.fill('0.000001');
    await planPanel.getByText(/现价已到或超过价格上限/).waitFor();
    await scheduleTable.locator('.capyt-tag.err', { hasText: '超上限' }).first().waitFor();
    await anchorInput.fill('');
    await planPanel.getByText(/绝对上限须填写/).waitFor();
    await planPanel.getByRole('button', { name: '相对现价' }).click();
    await planPanel.getByLabel(/空单保证金预算/).fill('');

    // 切至「暴涨容错」模式：主表自动切为时间×价格表，可原地切换币价压力表
    await planPanel.getByRole('button', { name: '暴涨容错' }).click();
    await planPanel.getByRole('heading', { name: /90 天容错 10×/ }).waitFor();
    const planGrid = planPanel.getByRole('table', { name: '时间与价格双维度对冲表' });
    await planGrid.locator('tr.capyt-row-highlight', { hasText: '现在' }).waitFor();
    await planPanel.getByLabel(/容错倍数/).fill('8');
    await planPanel.getByRole('heading', { name: /90 天容错 8×/ }).waitFor();
    await planPanel.getByLabel(/空单保证金预算/).fill('100');
    await planPanel.getByText('（受保证金预算限制）').waitFor();
    await planGrid.locator('td.num', { hasText: '%' }).first().waitFor();
    await planPanel.getByRole('tab', { name: /币价压力表/ }).click();
    await planPanel.getByRole('table', { name: '币价压力表' }).locator('tr.capyt-row-highlight').waitFor();
    await planPanel.getByLabel(/容错倍数/).fill('1');
    await planPanel.getByText(/容错倍数须在/).waitFor();
    await planPanel.getByLabel(/容错倍数/).fill('10');
    await planPanel.getByLabel(/空单保证金预算/).fill('');
    await planPanel.getByRole('button', { name: '临到期渐进' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=1/ }).waitFor();

    // 已对冲空单合计行 + 手动对冲折叠表单 CRUD
    const hedgeSection = page.getByRole('region', { name: 'CAP 空单对冲明细' });
    await hedgeSection.getByText(/仅自动同步 Binance USDⓈ-M 的 CAP 永续空单/).waitFor();
    await hedgeSection.locator('tfoot').getByText('合计').waitFor();
    await hedgeSection.locator('tfoot').getByText('1 笔').waitFor();
    assert.equal(await hedgeSection.locator('.capyt-hedge-form').count(), 0, '手动对冲表单默认收起');

    await hedgeSection.getByRole('button', { name: '登记手动对冲' }).click();
    const hedgeForm = hedgeSection.locator('.capyt-hedge-form');
    await hedgeForm.waitFor();
    await hedgeForm.getByLabel('交易所').fill('Variational');
    await hedgeForm.getByLabel('做空 CAP 数量').fill('120000');
    await hedgeForm.getByLabel('开仓均价 USD（选填）').fill('0.0415');
    await hedgeForm.getByLabel('备注（选填）').fill('浏览器验收补仓');
    await hedgeForm.getByRole('button', { name: '保存手动对冲' }).click();
    await hedgeSection.getByText('Variational').first().waitFor();
    await hedgeSection.getByText('浏览器验收补仓').waitFor();
    await hedgeSection.locator('tfoot').getByText('2 笔').waitFor();
    assert.equal(await hedgeSection.locator('.capyt-hedge-form').count(), 0, '保存后表单自动收起');

    // 点击「编辑」自动展开表单
    await hedgeSection.getByRole('button', { name: '编辑' }).first().click();
    await hedgeForm.waitFor();
    await hedgeForm.getByLabel('备注（选填）').fill('浏览器验收已更新');
    await hedgeForm.getByRole('button', { name: '更新手动对冲' }).click();
    await hedgeSection.getByText('浏览器验收已更新').waitFor();

    await hedgeSection.getByRole('button', { name: '删除' }).first().click();
    await page.waitForFunction(() => !document.body.innerText.includes('浏览器验收已更新'));
    await hedgeSection.locator('tfoot').getByText('1 笔').waitFor();

    // 多所资金费率表的单边未平仓量与覆盖合计行
    const fundingRegion = page.getByRole('region', { name: '多所 CAP 永续资金费率' });
    await fundingRegion.getByText(/未平仓量按单边 USD/).waitFor();
    await fundingRegion.locator('tbody').getByText('$18.50M').waitFor();
    await fundingRegion.locator('tbody').getByText('$5.62M').waitFor();
    await fundingRegion.locator('tbody').getByText('$1.94M').waitFor();
    await fundingRegion.locator('tbody').getByText('$880.0k').waitFor();
    const fundingFooter = fundingRegion.locator('tfoot');
    await fundingFooter.getByText('合计').waitFor();
    await fundingFooter.getByText('4/5 所').waitFor();
    await fundingFooter.getByText('$26.94M').waitFor();
    await assertCleanLayout(page, '桌面 hedge');

    // 3) 切换到「全网与市场」（#/cap-yt/market）：图表切换与 Morpho 借贷池
    await subNav.getByRole('link', { name: /全网与市场/ }).click();
    assert.equal(await page.evaluate(() => location.hash), '#/cap-yt/market');
    await page.locator('.capyt-chart-box svg').waitFor();
    assert.ok(getHistoryPollCount() >= 1, '切入 market 后拉取历史曲线');
    await page.getByRole('tab', { name: '全网累计已发 $CAP' }).click();
    await page.getByRole('button', { name: '30天' }).click();
    await page.locator('.capyt-chart-box svg').waitFor();
    const morphoRegion = page.getByRole('region', { name: 'Morpho PT-stcUSD 借贷池状态' });
    await morphoRegion.getByText('PT-stcUSD / USDC').waitFor();
    await morphoRegion.getByText('待放量 / 冒烟').waitFor();
    await assertCleanLayout(page, '桌面 market');

    // 3.5) 切换到「主力与盘面」（#/cap-yt/dump）：校验充币进度、待充拆解、Upbit 盘口与历史对比
    await subNav.getByRole('link', { name: /主力与盘面/ }).click();
    assert.equal(await page.evaluate(() => location.hash), '#/cap-yt/dump');
    const dumpProgress = page.getByRole('region', { name: '本轮向 Upbit 充币进度' });
    await dumpProgress.getByText(/本轮已充 Upbit：9\.84M CAP/).waitFor();
    await dumpProgress.getByText(/15\.1%/).waitFor();
    const dumpInventory = page.getByRole('region', { name: '待充值筹码拆解' });
    await dumpInventory.getByText('Bybit 滞留待提估算').waitFor();
    await dumpInventory.getByText('估算', { exact: true }).waitFor();
    const upbitPanel = page.getByRole('region', { name: 'Upbit KRW-CAP 盘口微结构' });
    await upbitPanel.getByText(/按 Upbit KRW-USDT 折算/).waitFor();
    await upbitPanel.getByText('-2% 买盘承接').waitFor();
    await upbitPanel.getByText(/成交行情已过期或缺失/).waitFor();
    if (process.env.TP_RISK_SCREENSHOT_DIR) {
      await upbitPanel.screenshot({ caret: 'initial', path: process.env.TP_RISK_SCREENSHOT_DIR + '/upbit-1280.png' });
    }
    const walletPanel = page.getByRole('region', { name: '追踪钱包实时库存' });
    await walletPanel.getByText('主力 Safe 多签').waitFor();
    await walletPanel.getByText('交易所路由与同期观察区（3 仓 · 不计入核心待充合计）').waitFor();
    await page.getByRole('region', { name: '历史暴跌波段对比' }).getByText('第 5 轮 · 上次暴跌 -44%').waitFor();
    await assertCleanLayout(page, '桌面 dump');

    // 4) 切换到「告警与配置」（#/cap-yt/alerts）：默认直接展开，验证保存、测试通知与 L089 跨页签草稿保留
    await subNav.getByRole('link', { name: /告警与配置/ }).click();
    assert.equal(await page.evaluate(() => location.hash), '#/cap-yt/alerts');
    const alertsPanel = page.locator('.capyt-alerts-panel');
    await alertsPanel.getByText('充币进度告警').waitFor();
    await alertsPanel.getByText('开砸前兆告警').waitFor();
    await alertsPanel.getByText('盘面异动告警').waitFor();
    await alertsPanel.getByLabel(/休眠分仓转入 ETH Gas 时提醒/).waitFor();
    await alertsPanel.getByLabel(/启用飞书告警/).check();
    await alertsPanel.getByLabel(/Implied APY 上限/).fill('17.5');
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertsPanel.getByText(/已保存并启用飞书告警/).waitFor();
    await alertsPanel.getByText(/已开启 · 15 项/).waitFor();

    await alertsPanel.getByRole('button', { name: '发送测试通知' }).click();
    await alertsPanel.getByText(/已发送测试卡片到「测试飞书机器人」/).waitFor();
    assert.equal(sentTests.length, 1);

    // 验证 L089：修改未保存草稿 -> 切离 alerts -> 切回仍保留草稿
    await alertsPanel.getByLabel(/Implied APY 上限/).fill('18.8');
    await subNav.getByRole('link', { name: '仓位与收益' }).click();
    assert.equal(await page.evaluate(() => location.hash), '#/cap-yt');
    await subNav.getByRole('link', { name: /告警与配置/ }).click();
    assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).inputValue(), '18.8', '切走切回不得丢失未保存告警草稿');
    await alertsPanel.getByRole('button', { name: '撤销修改' }).click();
    assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).inputValue(), '17.5');

    // 验证 L089 失败路径 A/B：POST 在途切离再切回仍保持保存锁定，且迟到旧版 GET（revision=1）不得回滚新保存的 revision=2
    const alertsPostHeld = Promise.withResolvers();
    const alertsPostRelease = Promise.withResolvers();
    const staleGetHeld = Promise.withResolvers();
    const staleGetRelease = Promise.withResolvers();
    const staleGetDone = Promise.withResolvers();
    await page.route('**/api/cap-yt/alerts/config', async route => {
      const response = await route.fetch();
      alertsPostHeld.resolve();
      await alertsPostRelease.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await alertsPanel.getByLabel(/Implied APY 上限/).fill('18.2');
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    try {
      await alertsPostHeld.promise;
      await subNav.getByRole('link', { name: '仓位与收益' }).click();
      assert.equal(await page.evaluate(() => location.hash), '#/cap-yt');
      await page.route('**/api/cap-yt/alerts', async route => {
        try {
          const response = await route.fetch();
          const body = await response.json();
          staleGetHeld.resolve();
          await staleGetRelease.promise;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...body,
              revision: 1,
              config: { ...body.config, enabled: false, impliedApyHighPct: 17.5 },
            }),
          });
        } catch {
          // 若 POST 成功后 commit 中止了在途 GET，route.fulfill 抛错属预期中止
        } finally {
          staleGetDone.resolve();
        }
      }, { times: 1 });
      await subNav.getByRole('link', { name: /告警与配置/ }).click();
      await staleGetHeld.promise;
      // 切离再切回期间，保存锁仍生效：输入框禁用、按钮保持「保存中…」
      assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).isDisabled(), true, 'POST 在途切回后输入框必须保持禁用');
      await alertsPanel.getByRole('button', { name: '保存中…' }).waitFor();
    } finally {
      alertsPostRelease.resolve();
    }
    try {
      await alertsPanel.getByText(/已保存并启用飞书告警/).waitFor();
      // 在旧 GET 仍被挂起时，commit(updated) 必须已立即回填 alertsRes.data（不再停留在加载占位）
      await alertsPanel.getByText('暂无触发记录').waitFor();
    } finally {
      staleGetRelease.resolve();
    }
    await staleGetDone.promise;
    assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).inputValue(), '18.2', '在途旧 GET 被中止后表单必须停在 revision=2');
    assert.equal(await alertsPanel.getByRole('button', { name: '保存告警设置' }).isDisabled(), true);
    await alertsPanel.getByText(/已开启 · 15 项/).waitFor();

    // 额外验证单调版本保护：即便离页重进拿到迟到低版本 GET（revision=1 < baseRevision=2），也绝不回滚表单或顶部状态胶囊，且不误报冲突
    await subNav.getByRole('link', { name: '仓位与收益' }).click();
    let staleGetServed = false;
    await page.route('**/api/cap-yt/alerts', async route => {
      const response = await route.fetch();
      const body = await response.json();
      staleGetServed = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...body,
          revision: 1,
          config: { ...body.config, enabled: false, impliedApyHighPct: 17.5 },
        }),
      });
    }, { times: 1 });
    await subNav.getByRole('link', { name: /告警与配置/ }).click();
    await alertsPanel.getByText('暂无触发记录').waitFor();
    assert.equal(staleGetServed, true);
    assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).inputValue(), '18.2', '低版本 GET 不得回滚已保存的高版本配置');
    await alertsPanel.getByText(/已开启 · 15 项/).waitFor();
    assert.equal(await alertsPanel.getByText(/告警配置已在别处更新/).count(), 0, '低版本 GET 不得误报远端已更新');

    // 验证 409 乐观锁冲突跨页签保留 + 载入最新设置恢复
    bumpAlertsOnServer(16.5);
    await alertsPanel.getByLabel(/Implied APY 上限/).fill('19.1');
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertsPanel.getByText(/告警配置已在别处更新，请先载入最新设置再保存/).waitFor();
    await subNav.getByRole('link', { name: '仓位与收益' }).click();
    await subNav.getByRole('link', { name: /告警与配置/ }).click();
    await alertsPanel.getByText(/告警配置已在别处更新，请先载入最新设置再保存/).waitFor();
    assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).inputValue(), '19.1', '409 冲突切走切回仍应保留未保存草稿');
    await alertsPanel.getByRole('button', { name: '载入最新设置' }).click();
    await alertsPanel.getByText('已载入最新告警设置。').waitFor();
    assert.equal(await alertsPanel.getByLabel(/Implied APY 上限/).inputValue(), '16.5');
    assert.equal(await alertsPanel.getByText(/告警配置已在别处更新/).count(), 0);

    await page.getByRole('region', { name: '主网合约与活动口径说明' }).getByText(CAP_YT_CONTRACTS.market).waitFor();
    await assertCleanLayout(page, '桌面 alerts');

    // 5) R3 回归：即使选定了固定稀释情景（50M），成本保存迟到响应晚于本轮价格失效到达，放行后仍不得恢复旧方案、KPI #4 与 Tab 严禁展示建议动作
    await subNav.getByRole('link', { name: /对冲方案与空单/ }).click();
    await planPanel.getByLabel('全网 YT 稀释情景').selectOption('50m');
    await planPanel.locator('.capyt-dilution-bar').waitFor();
    await subNav.getByRole('link', { name: '仓位与收益' }).click();
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/cap-yt/cost-basis', async route => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await costInput.fill('42501');
    await page.locator('.capyt-inline-edit button', { hasText: '保存' }).first().click();
    try {
      await held.promise;
      await refreshWith('rateOnly');
      // 价格失效时顶部数据源按钮必须标红异常，且 KPI #4 与对冲 Tab 严禁展示加空/减空/已到位
      await page.getByRole('button', { name: /数据源 .*异常/ }).waitFor();
      assert.equal(await page.locator('.capyt-kpi-action').count(), 0, '价格失效时 KPI #4 严禁展示建议动作');
      assert.equal(await subNav.getByRole('link', { name: /对冲方案与空单/ }).locator('.capyt-tab-chip').count(), 0, '价格失效时对冲 Tab 严禁展示建议徽标');
    } finally {
      release.resolve();
    }
    await page.locator('.capyt-inline-edit button', { hasText: '保存中' }).waitFor({ state: 'hidden' });

    // 切入 hedge 验证迟到 POST 放行后仍停在「等待有效的 CAP 价格」且无任何建议文案与稀释提示条
    await subNav.getByRole('link', { name: /对冲方案与空单/ }).click();
    await planPanel.getByText('等待有效的 CAP 价格').waitFor();
    assert.doesNotMatch(await planPanel.innerText(), /当前空单 → 调整|加空|减空|建议空单/);
    assert.equal(await planPanel.locator('.capyt-dilution-bar').count(), 0, '价格失效时即便选了 50M 也严禁渲染稀释提示条');
    await fundingRegion.getByText('-0.0065%').waitFor();

    // 自动持仓过期（stale）：方案、稀释提示条与空单合计行均撤下
    await refreshWith('stale');
    await planPanel.getByText(/等待自动持仓更新/).waitFor();
    await hedgeSection.getByText(/Binance USDⓈ-M 持仓未就绪或已过期/).waitFor();
    assert.doesNotMatch(await planPanel.innerText(), /当前空单 → 调整|加空|减空|建议空单/);
    assert.equal(await planPanel.locator('.capyt-dilution-bar').count(), 0, '自动持仓过期时即便选了 50M 也严禁渲染稀释提示条');
    assert.equal(await page.locator('.capyt-kpi-action').count(), 0, '自动持仓过期时 KPI #4 严禁展示建议动作');
    assert.equal(await hedgeSection.locator('tfoot').count(), 0, '自动持仓过期时不得拼出空单合计行');

    // 恢复 live：方案、KPI #4 与空单合计行均正常恢复，且启用告警后 PT 扫描异常状态正常透出
    await refreshWith('live');
    await planPanel.getByText('当前空单 → 调整').waitFor();
    await planPanel.locator('.capyt-dilution-bar').waitFor();
    await planPanel.getByLabel('全网 YT 稀释情景').selectOption('custom');
    await planPanel.getByLabel('目标全网 YT (M)').fill('40');
    await planPanel.locator('.capyt-dilution-bar').getByText(/40M YT/).waitFor();
    await hedgeSection.locator('tfoot').getByText('1 笔').waitFor();
    await subNav.getByRole('link', { name: /告警与配置/ }).click();
    await alertsPanel.getByText('近 5 分钟净买暂不可用').waitFor();
    await alertsPanel.getByText(/PT 买入扫描.*测试扫描中断/).waitFor();

    // 6) 窄屏 390×844 逐页签抽检零水平溢出、零内联 style（每页签均等待实际异步内容就绪后再检测）
    await page.setViewportSize(mobile);
    for (const [hash, label, ready] of [
      ['#/cap-yt', '390px overview', () => page.locator('.capyt-pulse-strip').waitFor()],
      ['#/cap-yt/hedge', '390px hedge', () => page.getByRole('table', { name: '日期对冲节奏表' }).waitFor()],
      ['#/cap-yt/market', '390px market', () => page.locator('.capyt-chart-box svg').waitFor()],
      ['#/cap-yt/dump', '390px dump', () => page.getByRole('region', { name: 'Upbit KRW-CAP 盘口微结构' }).waitFor()],
      ['#/cap-yt/alerts', '390px alerts', async () => {
        await page.locator('.capyt-alert-groups').waitFor();
        await alertsPanel.getByText('暂无触发记录').waitFor();
      }],
    ]) {
      await page.goto(site.origin + '/' + hash);
      await page.getByRole('heading', { name: 'Cap Pendle YT-stcUSD' }).waitFor();
      await ready();
      if (hash === '#/cap-yt/dump' && process.env.TP_RISK_SCREENSHOT_DIR) {
        await upbitPanel.screenshot({ caret: 'initial', path: process.env.TP_RISK_SCREENSHOT_DIR + '/upbit-390.png' });
      }
      await assertCleanLayout(page, label);
    }

    // 离开 Cap YT 前核验：未挂载外壳接口与预期 409 外零 4xx/5xx（也不得误发 /api/risk/overview）
    const expected409s = failedUrls.filter(u => u === '409 /api/cap-yt/alerts/config');
    assert.equal(expected409s.length, 1, `应恰好触发 1 次预期 409 乐观锁冲突（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(
      failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u) && u !== '409 /api/cap-yt/alerts/config'),
      [],
      `非预期 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`,
    );

    // 未知子路由安全回落到总览驾驶舱（OverviewPage 静态直连会立刻发起 /api/risk/overview，本 mock 未挂载驾驶舱接口故预期 404）
    await page.goto(site.origin + '/#/cap-yt/unknown');
    await page.waitForFunction(() => !document.querySelector('.capyt-page'));

    assert.deepEqual(
      failedUrls.filter(u => !/^404 \/api\/(update|host|read-token|risk\/overview)$/.test(u) && u !== '409 /api/cap-yt/alerts/config'),
      [],
      `回落总览后非预期 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`,
    );
    assert.deepEqual(
      consoleErrors.filter(m => !m.includes('status of 404') && !m.includes('status of 409')),
      [],
      `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`,
    );
  });

  test('移动端 390×844 与空地址引导态：无水平溢出且空钱包不展示对冲建议', async t => {
    const { page, consoleErrors, failedUrls, refreshWith } = await startCapYtPage(t, mobile, {
      empty: true,
      initialClock: Date.UTC(2026, 11, 17, 12, 30, 0),
    });
    await page.getByText('资产模块尚未添加 EVM 钱包地址').waitFor();
    const mobileMaturity = page.getByRole('region', { name: 'YT 到期进度' });
    await mobileMaturity.getByText('距到期还剩 90 天 11 小时').waitFor();
    await mobileMaturity.getByText('已过 18.9% · 剩 81.1%').waitFor();
    const mobileProgress = Number(await mobileMaturity.locator('progress').getAttribute('value'));
    assert.ok(mobileProgress > 18.8 && mobileProgress < 19.1, `移动端 YT 进度值异常: ${mobileProgress}`);
    assert.equal(await page.locator('.capyt-kpi-action').count(), 0, '空钱包态 KPI #4 严禁展示建议动作');
    await assertCleanLayout(page, '移动端空钱包 overview');

    // 切入 hedge：验证空钱包等待态与资金费率表合计行
    const subNav = page.getByRole('navigation', { name: 'Cap YT 分区导航' });
    await subNav.getByRole('link', { name: /对冲方案与空单/ }).click();
    const mobileFundingFooter = page.getByRole('region', { name: '多所 CAP 永续资金费率' }).locator('tfoot');
    await mobileFundingFooter.getByText('4/5 所').waitFor();
    await mobileFundingFooter.getByText('$26.94M').waitFor();
    const planPanel = page.getByRole('region', { name: '建议对冲与暴涨容错' });
    await planPanel.getByText('等待导入资产并配置 EVM 钱包').waitFor();
    assert.doesNotMatch(await planPanel.innerText(), /当前空单 → 调整|加空|减空|建议空单/);
    // 空钱包态即便切到固定 50M 稀释档也必须维持等待态，不渲染方案、提示条或 KPI #4 动作
    await planPanel.getByLabel('全网 YT 稀释情景').selectOption('50m');
    await planPanel.getByText('等待导入资产并配置 EVM 钱包').waitFor();
    assert.equal(await planPanel.locator('.capyt-dilution-bar').count(), 0, '空钱包选 50M 仍不得渲染稀释提示条');
    assert.equal(await planPanel.locator('.capyt-verdict').count(), 0, '空钱包选 50M 仍不得渲染建议结论');
    assert.equal(await page.locator('.capyt-kpi-action').count(), 0, '空钱包选 50M 时 KPI #4 仍严禁展示建议动作');
    await planPanel.getByLabel('全网 YT 稀释情景').selectOption('current');
    await page.getByRole('region', { name: 'CAP 空单对冲明细' }).getByText('资产自动', { exact: true }).waitFor();
    await page.getByText(/仅自动同步 Binance USDⓈ-M 的 CAP 永续空单/).waitFor();
    await assertCleanLayout(page, '移动端空钱包 hedge');
    const shorts = page.getByRole('region', { name: 'CAP 空单对冲明细' });
    if (process.env.CAP_YT_SCREENSHOT_DIR) await shorts.screenshot({ path: process.env.CAP_YT_SCREENSHOT_DIR + '/binance-390.png' });
    await refreshWith('unconfigured');
    await shorts.getByText(/Binance 未配置/).waitFor();
    assert.equal(await shorts.getByText('资产自动', { exact: true }).count(), 0);

    // 切入 alerts：直展无需点击 summary
    await subNav.getByRole('link', { name: /告警与配置/ }).click();
    await page.locator('.capyt-alerts-panel').getByRole('button', { name: '发送测试通知' }).waitFor();
    await assertCleanLayout(page, '移动端空钱包 alerts');

    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `非外壳可选接口零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });

  test('Cap YT 快照刷新失败 503（#235）：保留旧快照显式告警、超 300s 清除旧未平仓量与合计行，恢复 200 后正常刷新', async t => {
    const t0 = Date.UTC(2026, 11, 21, 8, 0, 0);
    const { page, consoleErrors, failedUrls, advanceServerAndPoll } = await startCapYtPage(t, viewport, {
      initialClock: t0,
      installClock: true,
    });

    // 1) 进入 hedge 页签，初始 200 展示完整 4/5 所覆盖与 $26.94M 合计
    const subNav = page.getByRole('navigation', { name: 'Cap YT 分区导航' });
    await subNav.getByRole('link', { name: /对冲方案与空单/ }).click();
    const fundingRegion = page.getByRole('region', { name: '多所 CAP 永续资金费率' });
    await fundingRegion.locator('tfoot').getByText('4/5 所').waitFor();
    await fundingRegion.locator('tfoot').getByText('$26.94M').waitFor();

    // 2) 仅让 /api/cap-yt 返回 HTTP 503（/api/shell 保持 200），推进轮询触发刷新失败
    let failCapYt = true;
    await page.route('**/api/cap-yt', async route => {
      if (failCapYt && route.request().method() === 'GET') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'unavailable', message: 'cap-yt 上游暂不可用' }),
        });
        return;
      }
      await route.continue();
    });

    await page.clock.fastForward(16_000);
    const staleAlert = page.locator('.callout.error', { hasText: 'Cap YT 快照刷新失败，当前保留上次快照' });
    await staleAlert.waitFor();
    await staleAlert.getByText(/cap-yt 上游暂不可用/).waitFor();
    await page.getByRole('button', { name: /数据源 .*刷新异常|数据源 .*异常/ }).waitFor();
    assert.ok(failedUrls.includes('503 /api/cap-yt'), '应已观测到 /api/cap-yt 503 失败');
    assert.equal(failedUrls.some(u => u.includes('/api/shell')), false, '/api/shell 必须保持健康不参与失败注入');
    // 503 降级态下 currentYtTotal 须随 hedgeReady 门控置空：下拉首项不暴露旧规模，切自定义不预填陈旧值
    const degradedPlanPanel = page.getByRole('region', { name: '建议对冲与暴涨容错' });
    const degradedSelect = degradedPlanPanel.getByLabel('全网 YT 稀释情景');
    assert.equal((await degradedSelect.locator('option[value="current"]').textContent())?.trim(), '当前规模', '503 降级态下拉首项不得暴露陈旧规模');
    await degradedSelect.selectOption('custom');
    assert.equal(await degradedPlanPanel.getByLabel('目标全网 YT (M)').inputValue(), '', '503 降级态切自定义不得把陈旧规模写入草稿');
    await degradedSelect.selectOption('current');

    // 3) 时钟推进超过 300s（仍处于 503 保留旧快照态）：旧未平仓量、4/5 所覆盖与 $26.94M 合计必须全部撤下，且显式告警不闪烁
    await page.clock.pauseAt(t0 + 305_000);
    await page.clock.runFor(1_500);
    await staleAlert.waitFor();
    await fundingRegion.getByText(/有 4 个场所的未平仓量已过期或缺少独立采样时间，已从当前有效覆盖与合计中剔除/).waitFor();
    assert.equal(await fundingRegion.locator('tfoot').count(), 0, '超 300s 后旧未平仓量合计行与 4/5 覆盖必须撤下');
    const expiredBody = await fundingRegion.locator('tbody').innerText();
    for (const staleOi of ['$18.50M', '$5.62M', '$1.94M', '$880.0k']) {
      assert.equal(expiredBody.includes(staleOi), false, `超 300s 后表内不得残留旧未平仓量 ${staleOi}`);
    }
    await assertCleanLayout(page, '桌面 503 过期 OI 降级态');

    // 4) 恢复 /api/cap-yt 200 并更新服务端快照（Binance OI 变为 $20.00M，合计变为 $28.44M）-> 告警消除且新合计恢复
    failCapYt = false;
    await advanceServerAndPoll(t0 + 306_500, 20_000_000);
    await staleAlert.getByRole('button', { name: '立即重试' }).click();
    await staleAlert.waitFor({ state: 'hidden' });
    await fundingRegion.locator('tfoot').getByText('4/5 所').waitFor();
    await fundingRegion.locator('tfoot').getByText('$28.44M').waitFor();
    await fundingRegion.locator('tbody').getByText('$20.00M').waitFor();
    assert.equal(await fundingRegion.getByText(/已从当前有效覆盖与合计中剔除/).count(), 0);
    await assertCleanLayout(page, '桌面 200 恢复态');

    assert.deepEqual(
      failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u) && u !== '503 /api/cap-yt'),
      [],
      `除预期 503 与外壳可选 404 外零其他失败请求（failedUrls=${JSON.stringify(failedUrls)}）`,
    );
    assert.deepEqual(
      consoleErrors.filter(m => !m.includes('status of 404') && !m.includes('status of 503')),
      [],
      `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`,
    );
  });

  test('Cap YT 写操作同步 useRef 防重入（L089）：同帧双击保存成本、新增/删除手动对冲均只发 1 次请求不重复建单', async t => {
    const { page, consoleErrors, failedUrls } = await startCapYtPage(t, viewport, {
      initialClock: Date.UTC(2026, 10, 21, 8, 0, 0),
    });

    let costPosts = 0;
    let hedgeSavePosts = 0;
    let hedgeDeletePosts = 0;
    let releaseCost;
    let releaseSave;
    let releaseDelete;
    const costGate = new Promise(resolve => { releaseCost = resolve; });
    const saveGate = new Promise(resolve => { releaseSave = resolve; });
    const deleteGate = new Promise(resolve => { releaseDelete = resolve; });

    await page.route('**/api/cap-yt/cost-basis', async route => {
      costPosts += 1;
      await costGate;
      await route.continue();
    });
    await page.route('**/api/cap-yt/hedges/save', async route => {
      hedgeSavePosts += 1;
      await saveGate;
      await route.continue();
    });
    await page.route('**/api/cap-yt/hedges/delete', async route => {
      hedgeDeletePosts += 1;
      await deleteGate;
      await route.continue();
    });

    // 1) 同帧双击保存投入成本 -> 仅发 1 次 POST
    const costInput = page.locator('.capyt-inline-edit input').first();
    await costInput.fill('43000');
    await page.evaluate(() => {
      const btn = document.querySelector('.capyt-inline-edit button');
      btn?.click();
      btn?.click();
    });
    await page.waitForTimeout(80);
    assert.equal(costPosts, 1, '同帧双击保存投入成本只能发出 1 次 POST');
    releaseCost();
    await page.getByText('已录入 + 现值折算 $49,675.00').waitFor();

    // 2) 切入 hedge，同帧双次提交新建手动对冲 -> 仅发 1 次 POST，不重复建两条空单
    await page.getByRole('navigation', { name: 'Cap YT 分区导航' }).getByRole('link', { name: /对冲方案与空单/ }).click();
    const hedgeSection = page.getByRole('region', { name: 'CAP 空单对冲明细' });
    await hedgeSection.getByRole('button', { name: '登记手动对冲' }).click();
    const hedgeForm = hedgeSection.locator('.capyt-hedge-form');
    await hedgeForm.waitFor();
    await hedgeForm.getByLabel('交易所').fill('Gate');
    await hedgeForm.getByLabel('做空 CAP 数量').fill('50000');
    await hedgeForm.getByLabel('开仓均价 USD（选填）').fill('0.045');
    await hedgeForm.getByLabel('备注（选填）').fill('防重入测试单');
    await page.evaluate(() => {
      const form = document.querySelector('#capyt-hedge-form');
      const btn = form?.querySelector('button[type="submit"]');
      btn?.click();
      btn?.click();
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(80);
    assert.equal(hedgeSavePosts, 1, '同帧多次提交新建手动对冲只能发出 1 次 POST');
    releaseSave();
    await hedgeSection.getByText('防重入测试单').waitFor();
    await hedgeSection.locator('tfoot').getByText('2 笔').waitFor();

    // 3) 同帧双击删除手动对冲 -> 仅发 1 次 POST
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.capyt-hedge-ops button')].filter(b => b.textContent?.trim() === '删除');
      btns[0]?.click();
      btns[0]?.click();
    });
    await page.waitForTimeout(80);
    assert.equal(hedgeDeletePosts, 1, '同帧双击删除手动对冲只能发出 1 次 POST');
    releaseDelete();
    await page.waitForFunction(() => !document.body.innerText.includes('防重入测试单'));
    await hedgeSection.locator('tfoot').getByText('1 笔').waitFor();

    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `零非预期失败请求（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });
});
