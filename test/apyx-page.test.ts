import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Interface } from 'ethers/abi';
import { getAddress } from 'ethers/address';
import { keccak256 } from 'ethers/crypto';
import { TypedDataEncoder } from 'ethers/hash';
import { APYX_ALERT_KINDS, DEFAULT_APYX_ALERT_CONFIG, parseApyxAlertConfig } from '../src/apyx/alerts.ts';
import { APYX_CONTRACTS, APYX_REFERENCE, COW_CONTRACTS, COW_MAINNET_DOMAIN_SEPARATOR_HEX } from '../src/apyx/contracts.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { createApyxMorphoClient } from '../src/apyx/morpho.ts';
import { apyxHttp } from '../src/apyx/http.ts';
import { APYX_MAX_HISTORY_POINTS, APYX_SAMPLE_STEP_MS, createApyxStore } from '../src/apyx/store.ts';
import type { ApyxHistoryView, ApyxSnapshotView } from '../src/apyx/model.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { READ_CACHE, READ_VERSION } from '../src/read-view.ts';
import { DEFAULT_APYX_EXEC_CONFIG, buildCowOrderEvidenceView, validateApyxExecConfig, type ApyxCowOrderRecord } from '../src/apyx/exec-types.ts';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import type { ApyxExecStateView } from '../src/apyx/exec-engine.ts';
import { buildVaultOwnerCalldata } from '../src/apyx/wallet.ts';
import {
  bindingMatchesWallet,
  boundVaultFundingBlocker,
  buildVaultRejectAddresses,
  clearVaultBinding,
  normalizeOfflineExecState,
  readVaultBinding,
  resolveTradeLiveStartState,
  sameVaultBinding,
  saveVaultBinding,
  subscribeVaultBinding,
  VAULT_BINDING_STORAGE_KEY,
  vaultBackendConflictReason,
  vaultIntentBlocker,
  vaultPendingOwnerConflictReason,
  type VaultBinding,
} from '../web/src/apyx-vault-binding.ts';
import { normalizedApyxAddress, sameApyxAddress } from '../web/src/apyx-address.ts';
import {
  assertStrictAbiWords,
  encodeVaultIntent,
  guardIntentSummary,
  operatorAddressFromKey,
  VaultIntentMismatchError,
  verifyVaultIntent,
  verifyWalletVault,
} from '../web/src/apyx-vault-intent.ts';
import {
  apyxAlertConfigToDraft,
  apyxAlertDraftDirty,
  apyxAlertDraftToConfig,
  apyxAlertKindLabel,
} from '../web/src/apyx-alerts-form.ts';
import {
  APYX_EXEC_ADVANCED_DRAFT_FIELDS,
  buildOwnerCalldataRequest,
  buildQuickApproveRequest,
  buildQuickDepositRequest,
  buildQuickWithdrawRequest,
  buildSafeTxBuilderJson,
  configToDraft,
  DEFAULT_VAULT_GUARD_DRAFT,
  EMPTY_BYTECODE_HASH,
  filterActiveVaultOrders,
  formatOwnerCalldataPayloadJson,
  guardDraftFromVaultState,
  insecurePage,
  liveStartBlocker,
  liveStartConfirmText,
  parseVaultProfileJson,
  validateConfigDraft,
  validateVaultGuardDraft,
  validateWalletSetupDraft,
  vaultReadyChecklist,
  ZERO_BYTES32,
  ZERO_ETH_ADDRESS,
  type VaultOwnerCalldataDraft,
} from '../web/src/apyx-exec-form.ts';
import { parseRoute } from '../web/src/route-parse.ts';
import {
  clearPendingBrowserTx,
  createReadOnlyJsonRpcProvider,
  fetchBrowserTxReceiptOnce,
  isValidReadOnlyRpcUrl,
  readOnchainEthBalanceWei,
  readPendingBrowserTx,
  savePendingBrowserTx,
  sendBrowserTx,
  waitForBrowserTxReceipt,
  type Eip1193Provider,
} from '../web/src/eth-browser-wallet.ts';
import {
  APYX_HISTORY_STALE_MS,
  apyxHistoryRetention,
  apyxRetention,
  apyxStaleAfterMs,
  buildMorphoPlotData,
  buildPricePlotData,
  buildRatioPlotData,
  fmtAge,
  fmtCompactUsd,
  fmtRatio,
  fmtSignedPct,
  parseApyxHistory,
  parseApyxSnapshot,
  sampleGapThresholdMs,
  zoneMeta,
} from '../web/src/apyx-form.ts';
import { createResourceStore } from '../web/src/live-resource.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

function sampleHistory(now: number): ApyxHistoryView {
  return {
    range: '7d',
    from: now - 7 * 86_400_000,
    to: now,
    generatedAt: now,
    storage: {
      persisted: true, degraded: false, error: null,
      oracleRounds: 3, sampleCount: 3, backfillState: 'done',
      oldestOracleAt: now - 3 * 86_400_000, latestOracleAt: now - 3_600_000,
      oldestSampleAt: now - 2 * 3_600_000, latestSampleAt: now,
    },
    reference: APYX_REFERENCE,
    oracleRounds: [
      { roundId: '1', at: now - 3 * 86_400_000, cr: 1.0 },
      { roundId: '2', at: now - 86_400_000, cr: 0.945 },
      { roundId: '3', at: now - 3_600_000, cr: 0.8884 },
    ],
    samples: [
      {
        at: now - 2 * 3_600_000, cappedCr: 0.8884, apxUsd: 0.862, apyInApx: 1.45, apyVaultRate: 1.4696,
        apyImpliedUsd: 1.2499, strcUsd: 87.5, apxToCr: 0.9703, apyToVault: 0.9867, apyToNav: 0.9574,
        curveUsdcBal: 1_900_000, morphoUsdcUtil: 0.96, morphoUsdcBorrowApy: 0.28, morphoApxUtil: 0.78, morphoApxBorrowApy: 0.11,
      },
      // 中间间隔 1.5 小时 (> 30m)，须在图表中插入断线空行
      {
        at: now - 30 * 60_000, cappedCr: 0.8884, apxUsd: 0.831, apyInApx: 1.44, apyVaultRate: 1.4696,
        apyImpliedUsd: 1.1966, strcUsd: 86.2, apxToCr: 0.9354, apyToVault: 0.9799, apyToNav: 0.9165,
        curveUsdcBal: 1_550_000, morphoUsdcUtil: 0.992, morphoUsdcBorrowApy: 0.41, morphoApxUtil: 0.82, morphoApxBorrowApy: 0.14,
      },
      {
        at: now, cappedCr: 0.8884, apxUsd: 0.8495, apyInApx: 1.449, apyVaultRate: 1.4696,
        apyImpliedUsd: 1.2309, strcUsd: 87.1, apxToCr: 0.9562, apyToVault: 0.986, apyToNav: 0.9428,
        curveUsdcBal: 1_800_000, morphoUsdcUtil: 0.988, morphoUsdcBorrowApy: 0.34, morphoApxUtil: 0.8, morphoApxBorrowApy: 0.12,
      },
    ],
  };
}

test('apyx-form：解析校验、格式化与区间文案', () => {
  assert.throws(() => parseApyxSnapshot(null), /格式无效/);
  assert.throws(() => parseApyxSnapshot({ generatedAt: 1 }), /缺少必要字段/);
  assert.throws(() => parseApyxHistory({ samples: [] }), /缺少序列字段/);

  assert.equal(fmtRatio(0.95624), '0.9562');
  assert.equal(fmtRatio(null), '—');
  assert.equal(fmtSignedPct(-4.38), '-4.38%');
  assert.equal(fmtSignedPct(1.2), '+1.20%');
  assert.equal(fmtCompactUsd(27_800_000), '$27.80M');
  assert.equal(fmtAge(1_000_000 - 120_000, 1_000_000), '2 分钟前');
  assert.equal(zoneMeta('extreme_dip').tone, 'err');
  assert.equal(zoneMeta('dip_watch').label, '脱锚关注区');
  assert.equal(zoneMeta('normal').tone, 'ok');
  assert.equal(insecurePage({ protocol: 'http:', hostname: '100.88.1.2' }), false);
  assert.equal(insecurePage({ protocol: 'http:', hostname: '[fd7a:115c:a1e0::1]' }), false);
  assert.equal(insecurePage({ protocol: 'http:', hostname: 'srv.tail1234.ts.net' }), false);
  assert.equal(insecurePage({ protocol: 'http:', hostname: '203.0.113.7' }), true);
});

test('apyx-form：三组历史图构造、动态断线、价格图严格有序无折返、横轴钳制与冷启动', () => {
  const now = 1_775_386_000_000;
  // 24h 窗口（gapThreshold = 30m），且故意放入一条窗口前 3 天的预言机参考轮次和窗口内中间预言机轮次
  const h24 = parseApyxHistory({
    ...sampleHistory(now),
    range: '24h',
    from: now - 24 * 3_600_000,
    to: now,
    oracleRounds: [
      { roundId: '1', at: now - 3 * 86_400_000, cr: 1.0 },
      { roundId: '2', at: now - 15 * 60_000, cr: 0.885 },
    ],
  });

  const ratios = buildRatioPlotData(h24);
  assert.equal(ratios.hasData, true);
  assert.equal(ratios.hoverRows.length, 3);
  assert.equal(ratios.rows.length, 4, '24h 下 90m 缺口应插入 1 个断线空行');
  assert.equal(ratios.rows[1]!.apxToCr, undefined);

  const prices = buildPricePlotData(h24);
  assert.equal(prices.hasData, true);
  // 横轴左边界严守 history.from，不被 3 天前的休市参考轮次拉宽到 72 小时
  assert.equal(prices.xDomain[0], h24.from);
  // rows 严格按 time 升序，绝无向过去折返
  for (let i = 1; i < prices.rows.length; i++) {
    assert.ok(prices.rows[i]!.time > prices.rows[i - 1]!.time, `rows[${i}] 必须严格升序`);
  }
  // 落在连续非缺口段（now-30m 与 now 之间）的预言机更新（now-15m）不应打断 apxUsd 折线
  const midOracleRow = prices.rows.find(r => r.time === now - 15 * 60_000);
  assert.ok(midOracleRow && typeof midOracleRow.apxUsd === 'number', '中间预言机点应插值保持价格线连续');
  // 真实 90m 采样缺口处保留断线空行且不打断 oracleCr
  assert.ok(prices.rows.some(r => r.apxUsd === null && r.oracleCr !== null), '缺口行只断采样不断预言机阶梯');

  // P1-4：30d 抽稀后（相邻点间隔 90 分钟）为连续走势，动态阈值不得将其误切成散点
  const h30d: ApyxHistoryView = {
    ...sampleHistory(now),
    range: '30d',
    from: now - 30 * 86_400_000,
    to: now,
    samples: Array.from({ length: 10 }, (_, i) => ({
      at: now - (10 - i) * 90 * 60_000,
      cappedCr: 0.95, apxUsd: 0.93, apyInApx: 1.45, apyVaultRate: 1.4696, apyImpliedUsd: 1.3485,
      strcUsd: 92, apxToCr: 0.9789, apyToVault: 0.9867, apyToNav: 0.9659,
      curveUsdcBal: 2_000_000, morphoUsdcUtil: 0.9, morphoUsdcBorrowApy: 0.2, morphoApxUtil: 0.8, morphoApxBorrowApy: 0.1,
    })),
  };
  assert.ok(sampleGapThresholdMs(h30d) > 90 * 60_000);
  const r30 = buildRatioPlotData(h30d);
  assert.equal(r30.rows.length, 10, '30d 连续抽稀点不得误插断线');

  const morpho = buildMorphoPlotData(h24);
  assert.equal(morpho.hasData, true);
  assert.equal(morpho.yDomain[0], 0);
  assert.ok(morpho.yDomain[1] >= 100);

  // 刚部署尚无 5m 采样但已有预言机回填轮次时，CR 与价格图立即可画
  const cold = { ...h24, samples: [] };
  assert.equal(buildRatioPlotData(cold).hasData, false);
  assert.equal(buildPricePlotData(cold).hasData, true);
});

test('apyxHttp：路由校验、range 非法/重复 400、只读令牌 touch=false', async () => {
  const touches: boolean[] = [];
  const ranges: string[] = [];
  let refreshed = 0;
  const mockSnap = {
    generatedAt: 1, blockNumber: 1, blockTimestamp: 1, staleAfterMs: 180_000, stale: false,
    pollIntervalMs: 30_000, activeViewer: true,
    sources: { rpc: { ok: true, at: 1, error: null, detail: null }, morpho: { ok: true, at: 1, error: null, detail: null }, strc: { ok: true, at: 1, error: null, detail: null } },
    storage: { persisted: false, degraded: false, error: null, oracleRounds: 0, sampleCount: 0, backfillState: 'idle', oldestOracleAt: null, latestOracleAt: null, oldestSampleAt: null, latestSampleAt: null },
    protocol: {}, ratios: {}, reference: APYX_REFERENCE, curves: {}, morpho: {}, strc: {},
  } as unknown as ApyxSnapshotView;

  const mod = apyxHttp({
    view(opts) { touches.push(opts?.touch !== false); return mockSnap; },
    history(range) { ranges.push(range); return sampleHistory(1_775_386_000_000); },
    async refresh() { refreshed++; return { refreshed: true, cooldownRemainingMs: 0, snapshot: mockSnap }; },
  });

  const getMain = mod.routes.find(r => r.method === 'GET' && r.path === '/api/apyx')!;
  const getHist = mod.routes.find(r => r.method === 'GET' && r.path === '/api/apyx/history')!;
  const postRef = mod.routes.find(r => r.method === 'POST' && r.path === '/api/apyx/refresh')!;

  const mkReq = (url: string, access: 'session' | 'read-token') => ({
    url: new URL(url, 'http://127.0.0.1'),
    method: 'GET',
    params: [],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply() {},
    ...(access === 'session' ? { access: 'session' as const, sessionId: 's1' } : { access: 'read-token' as const }),
  });

  await getMain.handle(mkReq('/api/apyx', 'session'));
  await getMain.handle(mkReq('/api/apyx', 'read-token'));
  assert.deepEqual(touches, [true, false]);

  const hOk = await getHist.handle(mkReq('/api/apyx/history?range=30d', 'session'));
  assert.equal('status' in hOk && hOk.status, 200);
  assert.deepEqual(ranges, ['30d']);

  const hBad = await getHist.handle(mkReq('/api/apyx/history?range=1y', 'session'));
  assert.equal('status' in hBad && hBad.status, 400);

  const hDup = await getHist.handle(mkReq('/api/apyx/history?range=7d&range=30d', 'session'));
  assert.equal('status' in hDup && hDup.status, 400);

  const pRef = await postRef.handle({ ...mkReq('/api/apyx/refresh', 'session'), method: 'POST' });
  assert.equal('status' in pRef && pRef.status, 200);
  assert.equal(refreshed, 1);

  // 中止/超时返回 504 而非 500
  const ac = new AbortController();
  ac.abort(new DOMException('timeout', 'TimeoutError'));
  const abortMod = apyxHttp({
    view: () => mockSnap,
    history: () => sampleHistory(1_775_386_000_000),
    async refresh(sig) { throw sig?.reason ?? new Error('aborted'); },
  });
  const abortPost = abortMod.routes.find(r => r.method === 'POST' && r.path === '/api/apyx/refresh')!;
  const pTimeout = await abortPost.handle({ ...mkReq('/api/apyx/refresh', 'session'), method: 'POST', signal: ac.signal });
  assert.equal('status' in pTimeout && pTimeout.status, 504);
});

test('真实 HTTP 宿主集成：ReadViewCache 204 协商、会话/CSRF 鉴权与只读令牌 public 边界', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-http-'));
  const harness = createHarness();
  const readTokens = createReadTokens({ dir });
  const { token } = readTokens.generate({ name: 'apyx-public', scopes: ['public'] });
  const touches: boolean[] = [];
  const snap: ApyxSnapshotView = {
    generatedAt: 1_775_386_000_000, blockNumber: 24_811_595, blockTimestamp: 1_775_386_000_000,
    staleAfterMs: 180_000, stale: false, pollIntervalMs: 30_000, activeViewer: true,
    sources: { rpc: { ok: true, at: 1_775_386_000_000, error: null, detail: 'mock' }, morpho: { ok: true, at: 1_775_386_000_000, error: null, detail: 'mock' }, strc: { ok: true, at: 1_775_386_000_000, error: null, detail: 'mock' } },
    storage: { persisted: false, degraded: false, error: null, oracleRounds: 1, sampleCount: 1, backfillState: 'done', oldestOracleAt: 1, latestOracleAt: 1, oldestSampleAt: 1, latestSampleAt: 1 },
    protocol: { apxTotalSupply: 1, apyTotalSupply: 1, apyTotalAssetsInApx: 1, apyVaultRate: 1.47, stakedSharePct: 80, cappedCr: 0.89, cappedCrRoundId: '1', cappedCrUpdatedAt: 1, cappedCrOffHours: false, cappedCrAtCap: false, strcOracleUsd: 87, strcOracleUpdatedAt: 1, strcRefUsd: 87, strcRefAt: 1, strcRefSource: 'chainlink', strcVsRefPct: null, apyOfficialNavUsd: 1.3, estimatedLiveCr: 0.89, estimatedLiveBeta: 0.8 },
    ratios: { apxToCr: 0.95, apxToCrDiscountPct: -5, zone: 'stress', apxToEstimatedCr: null, apxToEstimatedCrDiscountPct: null, apyToVault: 0.98, apyToVaultDiscountPct: -2, apyImpliedUsd: 1.23, apyToOfficialNav: 0.94, apyToOfficialNavDiscountPct: -6, apxToStrc100: 0.97, apxToStrc100DiscountPct: -3, reversionToMedianPct: 3.8 },
    reference: APYX_REFERENCE,
    curves: {
      apxUsdc: { id: 'apx_usdc', name: 'a', address: '0x1', baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.84, spotMidPrice: 0.845, spotSpreadBps: 10, tiers: [] },
      apyApx: { id: 'apy_apx', name: 'b', address: '0x2', baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.44, spotMidPrice: 1.445, spotSpreadBps: 10, tiers: [] },
    },
    morpho: { flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1, apyUsdValueUsd: 1 }, markets: [] },
    strc: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: 87, perpVsOraclePct: null, venues: [] },
  };

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-test-login',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view(opts) { touches.push(opts?.touch !== false); return snap; },
      history: range => ({ ...sampleHistory(1_775_386_000_000), range }),
      refresh: async () => ({ refreshed: true, cooldownRemainingMs: 0, snapshot: snap }),
    })]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // 未登录 401
  assert.equal((await fetch(`${base}/api/apyx`)).status, 401);
  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);

  // 登录会话：GET 200 + ReadViewCache 204 协商
  const login = await fetch(`${base}/login?token=apyx-test-login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const r1 = await fetch(`${base}/api/apyx`, { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(r1.status, 200);
  const ver = r1.headers.get(READ_VERSION);
  assert.ok(ver);
  const r2 = await fetch(`${base}/api/apyx`, { headers: { cookie, [READ_CACHE]: ver! } });
  assert.equal(r2.status, 204);

  // POST /api/apyx/refresh 缺 x-pa-executor 返回 403 CSRF；带头返回 200
  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 200);

  // 只读令牌（public）：允许 GET /api/apyx（touch=false）与 /api/apyx/history?range=7d，拒绝 POST /api/apyx/refresh 与多余参数
  const rt1 = await fetch(`${base}/api/apyx`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(rt1.status, 200);
  assert.equal(touches.at(-1), false);
  assert.equal((await fetch(`${base}/api/apyx/history?range=7d`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await fetch(`${base}/api/apyx/history?range=7d&extra=1`, { headers: { authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await fetch(`${base}/api/apyx/refresh`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 403);
});

test('Apyx 四页签路由解析与前后端配置表单校验一致性', () => {
  assert.deepEqual(parseRoute('#/apyx'), { page: 'apyx', tab: 'monitor' });
  assert.deepEqual(parseRoute('#/apyx/trade'), { page: 'apyx', tab: 'trade' });
  assert.deepEqual(parseRoute('#/apyx/wallet'), { page: 'apyx', tab: 'wallet' });
  assert.deepEqual(parseRoute('#/apyx/history'), { page: 'apyx', tab: 'history' });

  const draft = configToDraft(DEFAULT_APYX_EXEC_CONFIG);
  const parsed = validateConfigDraft(draft);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(validateApyxExecConfig(parsed.config), DEFAULT_APYX_EXEC_CONFIG);
  }
  const badDraft = { ...draft, tiers: [{ discountPct: '7.9', amountUsdc: '500', enabled: true }] };
  assert.equal(validateConfigDraft(badDraft).ok, false);

  // minEthGas = 0（零 Gas 纯短有效期模式）前后端均须放行，负数或超上限拒绝
  const zeroGasDraft = { ...draft, minEthGas: '0' };
  const zeroGasParsed = validateConfigDraft(zeroGasDraft);
  assert.equal(zeroGasParsed.ok, true);
  if (zeroGasParsed.ok) {
    assert.equal(validateApyxExecConfig(zeroGasParsed.config).minEthGas, 0);
  }
  assert.equal(validateConfigDraft({ ...draft, minEthGas: '-0.001' }).ok, false);
  assert.equal(validateConfigDraft({ ...draft, minEthGas: '1.01' }).ok, false);
});

test('CoW 参数草稿：页面不显示的 STRC 急跌三键原样带回，高级区字段校验失败时标出字段', () => {
  // 旧版本保存的非默认急跌值：保存其他参数时必须原样提交，不能被页面改写成默认值
  const legacy = validateApyxExecConfig({ ...DEFAULT_APYX_EXEC_CONFIG, strcDrop1mPct: 2.5, strcDrop5mPct: 5, strcCooldownSec: 180 });
  const draft = configToDraft(legacy);
  const edited = validateConfigDraft({ ...draft, maxTotalUsdc: '4000' });
  assert.equal(edited.ok, true);
  if (edited.ok) {
    assert.equal(edited.config.maxTotalUsdc, 4000);
    assert.equal(edited.config.strcDrop1mPct, 2.5);
    assert.equal(edited.config.strcDrop5mPct, 5);
    assert.equal(edited.config.strcCooldownSec, 180);
    assert.deepEqual(validateApyxExecConfig(edited.config), { ...legacy, maxTotalUsdc: 4000 });
  }

  const ttl = validateConfigDraft({ ...draft, orderTtlSec: '90' });
  assert.equal(ttl.ok, false);
  if (!ttl.ok) {
    assert.equal(ttl.field, 'orderTtlSec');
    assert.ok(APYX_EXEC_ADVANCED_DRAFT_FIELDS.has(ttl.field!));
  }
  const slip = validateConfigDraft({ ...draft, hedgeSlip1Bps: '100', hedgeSlip2Bps: '60' });
  assert.ok(!slip.ok && slip.field === 'hedgeSlip2Bps' && APYX_EXEC_ADVANCED_DRAFT_FIELDS.has(slip.field));
  const dust = validateConfigDraft({ ...draft, maxUnhedgedDustUsd: '0' });
  assert.ok(!dust.ok && dust.field === 'maxUnhedgedDustUsd' && APYX_EXEC_ADVANCED_DRAFT_FIELDS.has(dust.field));
  // 主区字段报错不应展开高级区
  const hedge = validateConfigDraft({ ...draft, hedgeRatio: '0.4' });
  assert.ok(!hedge.ok && hedge.field === 'hedgeRatio' && !APYX_EXEC_ADVANCED_DRAFT_FIELDS.has(hedge.field));
  const tiers = validateConfigDraft({ ...draft, tiers: [{ discountPct: '7.9', amountUsdc: '500', enabled: true }] });
  assert.ok(!tiers.ok && tiers.field === 'tiers' && !APYX_EXEC_ADVANCED_DRAFT_FIELDS.has(tiers.field));
  for (const key of ['strcDrop1mPct', 'strcDrop5mPct', 'strcCooldownSec'] as const) {
    assert.equal(APYX_EXEC_ADVANCED_DRAFT_FIELDS.has(key), false, `${key} 不在任何可见区域`);
  }
});

test('Vault 前端表单：Setup 校验、profile.json 安全解析、静态 GuardConfig 往返与 Calldata 前后端对齐', () => {
  const vaultAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ownerAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  const dummyPk = '11'.repeat(32);
  const sampleCode = '0x600160005260206000f3';
  const codeHash = keccak256(sampleCode).toLowerCase();
  const domainName = 'VaultCore';
  const domainVersion = '1';
  assert.equal(operatorAddressFromKey('0x' + dummyPk), opAddr);
  assert.throws(() => operatorAddressFromKey('0x' + 'ff'.repeat(32)), { message: 'Operator 代理热私钥不在有效范围内' });

  // 1) Wallet setup 校验（强制 expectedOwner、expectedCodeHash、domainName、domainVersion）
  const baseSetupDraft = {
    vaultAddress: vaultAddr,
    operatorPrivateKey: dummyPk,
    expectedCodeHash: codeHash,
    domainName,
    domainVersion,
    expectedOwner: ownerAddr,
    rpcUrl: 'https://eth.example.com',
  };
  const okVaultSetup = validateWalletSetupDraft(baseSetupDraft);
  assert.equal(okVaultSetup.ok, true);
  if (okVaultSetup.ok) {
    assert.equal(okVaultSetup.payload.mode, 'vault');
    assert.equal('privateKey' in okVaultSetup.payload, false);
    assert.equal(okVaultSetup.payload.operatorPrivateKey, `0x${dummyPk}`);
    assert.equal(okVaultSetup.payload.expectedOwner, ownerAddr);
    assert.equal(okVaultSetup.payload.expectedCodeHash, codeHash);
    assert.equal(okVaultSetup.payload.domainName, domainName);
    assert.equal(okVaultSetup.payload.domainVersion, domainVersion);
  }
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, expectedOwner: '' }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, expectedCodeHash: ZERO_BYTES32 }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, expectedCodeHash: EMPTY_BYTECODE_HASH }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, domainName: '' }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, domainVersion: '' }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, vaultAddress: ZERO_ETH_ADDRESS }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, expectedOwner: vaultAddr }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...baseSetupDraft, operatorPrivateKey: 'bad' }).ok, false);

  // 1b) profile.json 解析与安全拦截（体积/深度/敏感键/非空代码指纹）
  const baseProfile = {
    schemaVersion: 1,
    contractType: 'CowSignerVault',
    chainId: 1,
    vaultAddress: vaultAddr,
    owner: ownerAddr,
    operator: opAddr,
    expectedCodeHash: codeHash,
    domainName,
    domainVersion,
    quoteToken: APYX_CONTRACTS.usdc,
    baseToken: APYX_CONTRACTS.apxUsd,
  };
  const validProfileJson = JSON.stringify(baseProfile);
  const parsedProfile = parseVaultProfileJson(validProfileJson);
  assert.equal(parsedProfile.ok, true);
  if (parsedProfile.ok) {
    assert.equal(parsedProfile.profile.vaultAddress, vaultAddr);
    assert.equal(parsedProfile.profile.owner, ownerAddr);
    assert.equal(parsedProfile.profile.expectedCodeHash, codeHash);
    assert.equal(parsedProfile.profile.domainName, domainName);
    assert.equal(parsedProfile.profile.domainVersion, domainVersion);
  }
  assert.equal(parseVaultProfileJson(JSON.stringify({ ...baseProfile, schemaVersion: 2 })).ok, false);
  assert.equal(parseVaultProfileJson(JSON.stringify({ ...baseProfile, contractType: 'Other' })).ok, false);
  assert.equal(parseVaultProfileJson(JSON.stringify({ ...baseProfile, chainId: 8453 })).ok, false);
  assert.equal(parseVaultProfileJson(JSON.stringify({ ...baseProfile, quoteToken: ownerAddr })).ok, false);
  for (const sensitiveKey of ['privateKey', 'operatorPrivateKey', 'mnemonic', 'seedPhrase', 'secretKey', 'ciphertext']) {
    const rejected = parseVaultProfileJson(JSON.stringify({
      ...baseProfile,
      [sensitiveKey]: '0x1234',
    }));
    assert.equal(rejected.ok, false, `含敏感键 ${sensitiveKey} 应被拒绝`);
  }
  const nestedSensitive = parseVaultProfileJson(JSON.stringify({
    ...baseProfile,
    meta: { privateKey: '0x1234' },
  }));
  assert.equal(nestedSensitive.ok, false);
  assert.equal(parseVaultProfileJson(' '.repeat(70_000)).ok, false);
  let deep: unknown = { x: 1 };
  for (let i = 0; i < 20; i++) deep = { nested: deep };
  assert.equal(parseVaultProfileJson(JSON.stringify({
    ...baseProfile, deep,
  })).ok, false);
  assert.equal(parseVaultProfileJson(JSON.stringify({
    ...baseProfile, expectedCodeHash: EMPTY_BYTECODE_HASH,
  })).ok, false);

  // 2) 4 项静态 GuardDraft 校验、8 位精度保留与跨边护栏隔离
  const guardFromState = guardDraftFromVaultState({
    vaultAddress: vaultAddr,
    expectedCodeHash: codeHash,
    codeHashActual: codeHash,
    codeVerified: true,
    codeHashMismatch: false,
    codeMissing: false,
    stateReadUnauthorized: false,
    owner: ownerAddr,
    pendingOwner: ZERO_ETH_ADDRESS,
    operator: opAddr,
    operatorMatches: true,
    ownerSeparationOk: true,
    paused: false,
    orderEpoch: '2',
    settlement: COW_CONTRACTS.settlement.toLowerCase(),
    vaultRelayer: COW_CONTRACTS.vaultRelayer.toLowerCase(),
    quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
    baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    protocolMatches: true,
    pairMatches: true,
    domainMatches: true,
    maxBuyPriceRaw: '91255005',
    minSellPriceRaw: '94000001',
    maxOrderDuration: 300,
    allowSellOrders: true,
    vaultEthWei: '0',
    checkedAt: 1_775_386_000_000,
    error: null,
  });
  assert.equal(guardFromState.maxBuyPrice, '0.91255005');
  assert.equal(guardFromState.minSellPrice, '0.94000001');
  assert.equal(guardFromState.maxOrderDuration, '300');
  assert.equal(guardFromState.allowSellOrders, true);
  assert.equal(validateVaultGuardDraft(guardFromState).ok, true);

  assert.equal(Number(DEFAULT_VAULT_GUARD_DRAFT.minSellPrice) > Number(DEFAULT_VAULT_GUARD_DRAFT.maxBuyPrice), true);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    allowSellOrders: true,
  }).ok, true);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    allowSellOrders: true,
    maxBuyPrice: '0.92',
    minSellPrice: '0.92',
  }).ok, false);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    maxOrderDuration: '30',
  }).ok, false);

  // 开启卖单时的前端 GuardConfig 与后端 buildVaultOwnerCalldata 跨边校验同步一致
  const sellEnabledReq = buildOwnerCalldataRequest({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    newOperator: ZERO_ETH_ADDRESS,
    newOwner: ownerAddr,
    token: 'USDC',
    approveAmount: '5000',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    guard: { ...DEFAULT_VAULT_GUARD_DRAFT, allowSellOrders: true },
  });
  assert.equal(sellEnabledReq.ok, true);
  if (sellEnabledReq.ok) {
    const reply = buildVaultOwnerCalldata(sellEnabledReq.body, { vaultAddress: vaultAddr, operatorAddress: opAddr });
    assert.equal(reply.to, vaultAddr);
    assert.equal(reply.method, 'setGuardConfig((uint256,uint256,uint16,bool))');
    assert.ok(reply.data.startsWith('0x'));
  }

  // 3) 全部 13 项通用 Owner Calldata 构造直连后端 buildVaultOwnerCalldata 验证逐字节兼容（无 deploy）
  const baseDraft: VaultOwnerCalldataDraft = {
    action: 'approveRelayer',
    vaultAddress: vaultAddr,
    newOperator: ZERO_ETH_ADDRESS,
    newOwner: '0xcccccccccccccccccccccccccccccccccccccccc',
    token: 'USDC',
    approveAmount: '5000',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    guard: DEFAULT_VAULT_GUARD_DRAFT,
  };
  const actions: VaultOwnerCalldataDraft['action'][] = [
    'approveRelayer', 'revokeRelayerApprovals', 'setGuardConfig',
    'setOperator', 'pause', 'unpause', 'bumpOrderEpoch',
    'withdrawToken', 'rescueERC20', 'transferOwnership', 'acceptOwnership',
    'cancelOwnershipTransfer', 'withdrawETH',
  ];
  for (const action of actions) {
    const req = buildOwnerCalldataRequest({ ...baseDraft, action }, '501000123');
    assert.equal(req.ok, true, `action=${action} 应校验通过`);
    if (req.ok) {
      const reply = buildVaultOwnerCalldata(req.body, { vaultAddress: vaultAddr, operatorAddress: opAddr });
      const local = encodeVaultIntent(req.body);
      assert.equal(verifyVaultIntent(local, { ...reply, method: '过时的方法名', description: '旧摘要', warnings: ['外部文案'] }), local);
      for (const altered of [{ to: opAddr }, { value: '1' }, { data: reply.data + '00' }, { action: 'unrecognized' }]) {
        assert.throws(() => verifyVaultIntent(local, { ...reply, ...altered }), /载荷与本地确认/);
      }
      assert.ok(reply.data.startsWith('0x') && reply.data.length >= 10);
      const copied = JSON.parse(formatOwnerCalldataPayloadJson(reply)) as { to: string | null; value: string; data: string; summary: string };
      assert.equal(copied.to, vaultAddr);
      assert.equal(copied.value, '0');
      assert.equal(copied.data, reply.data);
      assert.equal(copied.summary, reply.description);
    }
  }
});

test('Vault liveStartBlocker、6 元组 VaultBinding 身份固定与 liveStartConfirmText 预检', () => {
  const vaultAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ownerAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  const codeHash = keccak256('0x600160005260206000f3').toLowerCase();
  const domainName = 'VaultCore';
  const domainVersion = '1';
  const baseVaultState = (): ApyxExecStateView => ({
    available: true,
    mode: 'observe',
    status: 'stopped',
    sessionId: null,
    bootRecovered: true,
    bootRecoveryError: null,
    haltReason: null,
    cooldownUntil: null,
    cooldownReason: null,
    blockReason: null,
    config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    configRevision: 3,
    configUpdatedAt: 1,
    anchor: {
      ok: true,
      anchorCr: 0.9,
      cappedCr: 0.9,
      liveEstimatedCr: 0.9,
      strcAdjusted: false,
      reason: null,
      strcRefPrice: 90,
      strcSource: 'binance_connector',
      strcDrop1mPct: 0,
      strcDrop5mPct: 0,
      curveApxSpotSell: 0.88,
    },
    tierPreviews: [
      {
        tierIndex: 0, discountPct: 8, amountUsdc: 500, enabled: true, limitPriceUsd: 0.828,
        estApxQty: 603.86, estStrcQty: '5.3', estStrcNotionalUsd: 480, hedgeable: true, hedgeBlockReason: null,
        vaultAllowed: false, vaultBlockReason: '买单限价 $0.8280 高于 Vault 链上上限 $0.8200',
        activeOrderUid: null, activeOrderStatus: null, rolloverOrderUid: null, rolloverOrderStatus: null,
      },
      {
        tierIndex: 1, discountPct: 10, amountUsdc: 1000, enabled: true, limitPriceUsd: 0.81,
        estApxQty: 1234.56, estStrcQty: '10.8', estStrcNotionalUsd: 970, hedgeable: true, hedgeBlockReason: null,
        vaultAllowed: true, vaultBlockReason: null,
        activeOrderUid: null, activeOrderStatus: null, rolloverOrderUid: null, rolloverOrderStatus: null,
      },
    ],
    wallet: {
      configured: true,
      mode: 'vault',
      address: vaultAddr,
      tradingAddress: vaultAddr,
      operatorAddress: opAddr,
      vaultAddress: vaultAddr,
      expectedCodeHash: codeHash,
      domainName,
      domainVersion,
      expectedOwner: ownerAddr,
      approveSupported: false,
      rpcHost: 'eth.example.com',
      customRpc: true,
      error: null,
      onchain: {
        address: vaultAddr,
        chainId: 1,
        blockNumber: 25_000_000,
        blockTimestamp: 1_800_000_000_000,
        nonce: 2,
        ethWei: '0',
        usdcBalanceRaw: '2000000000',
        apxBalanceRaw: '0',
        usdcAllowanceRaw: '2000000000',
        apxAllowanceRaw: '0',
        checkedAt: 1,
      },
      vault: {
        vaultAddress: vaultAddr,
        expectedCodeHash: codeHash,
        codeHashActual: codeHash,
        codeVerified: true,
        codeHashMismatch: false,
        codeMissing: false,
        stateReadUnauthorized: false,
        owner: ownerAddr,
        pendingOwner: ZERO_ETH_ADDRESS,
        operator: opAddr,
        operatorMatches: true,
        ownerSeparationOk: true,
        paused: false,
        orderEpoch: '1',
        settlement: COW_CONTRACTS.settlement.toLowerCase(),
        vaultRelayer: COW_CONTRACTS.vaultRelayer.toLowerCase(),
        quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
        baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        protocolMatches: true,
        pairMatches: true,
        domainMatches: true,
        maxBuyPriceRaw: '82000000',
        minSellPriceRaw: '90000000',
        maxOrderDuration: 600,
        allowSellOrders: false,
        vaultEthWei: '0',
        checkedAt: 1,
        error: null,
      },
      onchainError: null,
      pendingApproves: [],
      recentApproves: [],
      pendingVaultTxs: [],
      recentVaultTxs: [],
    },
    binance: {
      configured: true,
      accountId: 'bn-1',
      accountMode: 'standard',
      symbol: 'STRCUSDT',
      rules: null,
      book: null,
      l205BlockedReason: null,
    },
    summary: {
      activeOrderCount: 0, activeBuyNotionalUsdc: 0, grossBuyNotionalUsdc: 0, rolloverOrderCount: 0,
      openPositionCount: 0, attentionPositionCount: 0,
      heldApxUsd: 0, heldCostUsdc: 0, netShortStrcQty: '0', todayRealizedPnlUsd: 0, remainingBudgetUsdc: 3000,
    },
    liveReady: true,
    liveBlockers: [],
    activeOrders: [],
    recentOrders: [],
    activePositions: [],
    recentHedges: [],
    updatedAt: 1,
  });

  // 至少 1 档满足护栏且 minEthGas=0，允许启动
  const okView = baseVaultState();
  assert.equal(liveStartBlocker(okView, null), null);
  const bound: VaultBinding = {
    owner: ownerAddr,
    operator: opAddr,
    vaultAddress: vaultAddr,
    expectedCodeHash: codeHash,
    domainName,
    domainVersion,
  };
  const deposit = { action: 'depositUsdc' as const, vaultAddress: vaultAddr, amount: '50.000001' };
  const full = okView.wallet;
  const revoke = { action: 'revokeRelayerApprovals' as const, vaultAddress: vaultAddr };
  assert.equal(bindingMatchesWallet(bound, full), true);
  assert.equal(bindingMatchesWallet({ ...bound, domainName: 'Other' }, full), false);
  assert.equal(bindingMatchesWallet({ ...bound, expectedCodeHash: keccak256('0x6002') }, full), false);
  assert.equal(boundVaultFundingBlocker(full, bound), null);
  assert.ok(boundVaultFundingBlocker(full, { ...bound, domainVersion: '2' }));
  assert.equal(vaultIntentBlocker(full, bound, deposit, null), null);
  assert.ok(vaultIntentBlocker(full, null, deposit, null));
  assert.ok(vaultIntentBlocker(full, bound, { ...deposit, vaultAddress: ownerAddr }, null));
  assert.ok(vaultIntentBlocker(full, bound, deposit, '状态读取失败'));

  // localStorage 6 元组 VaultBinding 持久化、非法代码指纹拒收与清除
  const mem = new Map<string, string>();
  const origLocal = (globalThis as { localStorage?: unknown }).localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
  });
  try {
    saveVaultBinding(bound);
    assert.deepEqual(readVaultBinding(), bound);
    clearVaultBinding();
    assert.equal(readVaultBinding(), null);
    mem.set('tp:apyx:vault-binding:v2', JSON.stringify({ ...bound, expectedCodeHash: ZERO_BYTES32 }));
    assert.equal(readVaultBinding(), null);
  } finally {
    if (origLocal === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocal });
  }

  for (const bad of [{ pendingOwner: null }, { pendingOwner: opAddr }, { operatorMatches: false }, { ownerSeparationOk: false }]) {
    const degraded = { ...full, vault: { ...full.vault!, ...bad } };
    assert.ok(vaultIntentBlocker(degraded, bound, deposit, null));
    assert.ok(liveStartBlocker({ ...okView, wallet: degraded }, null));
    assert.equal(vaultIntentBlocker(degraded, bound, revoke, null), null);
  }
  // 代码指纹不符阻断包括恢复在内的一切操作
  const badCodeWallet = { ...full, vault: { ...full.vault!, codeVerified: false, codeHashMismatch: true } };
  assert.ok(vaultIntentBlocker(badCodeWallet, bound, deposit, null));
  assert.ok(vaultIntentBlocker(badCodeWallet, bound, revoke, null));
  // Operator 被撤权（stateReadUnauthorized）但 codeVerified=true：阻断入金/实盘，仍开放恢复与 acceptOwnership（浏览器以 Owner 独立核验）
  const revokedOpWallet = {
    ...full,
    vault: {
      ...full.vault!,
      stateReadUnauthorized: true,
      owner: null,
      pendingOwner: null,
      operator: null,
      operatorMatches: false,
      protocolMatches: false,
      pairMatches: false,
      domainMatches: false,
    },
  };
  assert.ok(vaultIntentBlocker(revokedOpWallet, bound, deposit, null));
  assert.ok(liveStartBlocker({ ...okView, wallet: revokedOpWallet }, null));
  assert.equal(vaultIntentBlocker(revokedOpWallet, bound, revoke, null), null);
  assert.equal(vaultIntentBlocker(revokedOpWallet, bound, { action: 'acceptOwnership', vaultAddress: vaultAddr }, null), null);

  const changedOperator = { ...full, operatorAddress: ownerAddr, vault: { ...full.vault!, operator: ownerAddr } };
  assert.ok(vaultIntentBlocker(changedOperator, bound, deposit, null));
  assert.ok(vaultIntentBlocker({ ...full, expectedOwner: opAddr }, bound, deposit, null));
  const pausedWallet = { ...full, vault: { ...full.vault!, paused: true } };
  assert.ok(vaultIntentBlocker(pausedWallet, bound, deposit, null));
  assert.equal(vaultIntentBlocker(pausedWallet, bound, { action: 'unpause', vaultAddress: vaultAddr }, null), null);
  const localDeposit = encodeVaultIntent(deposit);
  const remoteDeposit = buildVaultOwnerCalldata(deposit);
  assert.equal(verifyVaultIntent(localDeposit, remoteDeposit), localDeposit);
  const safe = buildSafeTxBuilderJson(localDeposit);
  assert.ok(safe.ok && JSON.parse(safe.json).transactions[0].data === localDeposit.data);
  assert.ok(!safe.ok || !safe.json.includes('ApyxCowVault'), 'Safe JSON 不得泄露 ApyxCowVault 名称');
  assert.throws(() => verifyVaultIntent(localDeposit, buildVaultOwnerCalldata({ ...deposit, vaultAddress: opAddr })), /载荷/);
  assert.throws(() => verifyVaultIntent(localDeposit, buildVaultOwnerCalldata({ ...deposit, amount: '50' })), /载荷/);

  // 确认文案完整包含金库、Owner、Operator、Binance 账户与静态护栏摘要
  const confirm = liveStartConfirmText(okView);
  assert.match(confirm, /Vault 金库地址：0xaaaaaaaa/);
  assert.match(confirm, /冷钱包 Owner：0xbbbbbbbb/);
  assert.match(confirm, /代理 Operator：0x19e7e376/);
  assert.match(confirm, /Binance #bn-1/);
  assert.match(confirm, /链上护栏摘要：静态买价≤\$0\.82/);
  assert.doesNotMatch(confirm, /STRC 1m\/5m/, 'STRC 急跌熔断已取消，确认文案不再列出');

  // 阻断条件逐项验证
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, paused: true } } }, null) ?? '', /锁定/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, codeHashMismatch: true, codeVerified: false } } }, null) ?? '', /代码指纹/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, codeMissing: true, codeVerified: false } } }, null) ?? '', /合约代码/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, stateReadUnauthorized: true } } }, null) ?? '', /getState/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, domainMatches: false } } }, null) ?? '', /EIP-712/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, operatorMatches: false } } }, null) ?? '', /operator/i);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, onchain: { ...okView.wallet.onchain!, usdcAllowanceRaw: '100000000' } } }, null) ?? '', /授权不足/);
  assert.match(liveStartBlocker({ ...okView, config: { ...okView.config, minEthGas: 0.008 } }, null) ?? '', /ETH/);
  assert.match(liveStartBlocker({
    ...okView,
    tierPreviews: okView.tierPreviews.map(t => ({ ...t, vaultAllowed: false, vaultBlockReason: '买单高于护栏上限' })),
  }, null) ?? '', /买单高于护栏上限/);

  // 活动 Vault 挂单过滤：严格排除观察模式、非当前金库、EOA 与已终态订单
  const mkOrder = (overrides: Partial<ApyxExecStateView['activeOrders'][number]>): ApyxExecStateView['activeOrders'][number] => ({
    orderUid: '0x' + 'aa'.repeat(56),
    mode: 'live',
    walletMode: 'vault',
    vaultAddress: vaultAddr,
    signingScheme: 'eip1271',
    operatorAddress: opAddr,
    vaultEpoch: '1',
    side: 'buy_apx',
    tierIndex: 0,
    positionId: null,
    owner: vaultAddr,
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
    buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmountRaw: '500000000',
    buyAmountRaw: '600000000000000000000',
    executedSellRaw: '0',
    executedBuyRaw: '0',
    accountedApxRaw: '0',
    limitPriceUsd: 0.8,
    anchorCrAtCreate: 0.9,
    discountPct: 10,
    validTo: 1_800_000_180,
    status: 'open',
    createdAt: 1,
    updatedAt: 1,
    cancelRequestedAt: null,
    error: null,
    ...overrides,
  });
  const filtered = filterActiveVaultOrders({
    ...okView,
    activeOrders: [
      mkOrder({ orderUid: '0x' + '11'.repeat(56) }),
      mkOrder({ orderUid: 'obs-buy-1', mode: 'observe' }),
      mkOrder({ orderUid: '0x' + '22'.repeat(56), vaultAddress: '0x9999999999999999999999999999999999999999', owner: '0x9999999999999999999999999999999999999999' }),
      mkOrder({ orderUid: '0x' + '33'.repeat(56), walletMode: 'eoa', vaultAddress: null }),
      mkOrder({ orderUid: '0x' + '44'.repeat(56), status: 'canceled' }),
    ],
  });
  assert.deepEqual(filtered.map(o => o.orderUid), ['0x' + '11'.repeat(56)]);
});

test('apyxRetention 与 apyxHistoryRetention：时钟保护、过期判定与切页/换代失效', async () => {
  const T0 = 1_775_386_000_000;
  const makeSnap = (overrides: Partial<ApyxSnapshotView> = {}): ApyxSnapshotView => ({
    generatedAt: T0,
    blockNumber: 1,
    blockTimestamp: T0,
    staleAfterMs: 180_000,
    stale: false,
    pollIntervalMs: 15_000,
    activeViewer: true,
    sources: {
      rpc: { ok: true, at: T0, error: null, detail: null },
      morpho: { ok: true, at: T0, error: null, detail: null },
      strc: { ok: true, at: T0, error: null, detail: null },
    },
    storage: {
      persisted: true, degraded: false, error: null, oracleRounds: 1, sampleCount: 1,
      backfillState: 'done', oldestOracleAt: T0, latestOracleAt: T0, oldestSampleAt: T0, latestSampleAt: T0,
    },
    protocol: {} as ApyxSnapshotView['protocol'],
    ratios: {} as ApyxSnapshotView['ratios'],
    reference: APYX_REFERENCE,
    curves: {} as ApyxSnapshotView['curves'],
    morpho: { flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1, apyUsdValueUsd: 1 }, markets: [] },
    strc: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] },
    ...overrides,
  });

  const baseSnap = makeSnap();
  assert.equal(apyxStaleAfterMs(baseSnap), 180_000);
  assert.equal(apyxStaleAfterMs({ staleAfterMs: 0 }), 180_000);
  assert.equal(apyxStaleAfterMs({ staleAfterMs: Number.NaN }), 180_000);
  assert.equal(apyxRetention.history, true);
  assert.equal(apyxRetention.fresh(baseSnap, T0 + 10_000), true);
  assert.equal(apyxRetention.fresh(baseSnap, T0 + 180_000), false, '到达 staleAfterMs 即视为过期');
  assert.equal(apyxRetention.fresh(baseSnap, T0 - 1), false, '本机时钟落后于 rpc.at 时不免检复用');
  assert.equal(apyxRetention.fresh(makeSnap({ stale: true }), T0 + 1_000), false);
  assert.equal(apyxRetention.fresh(makeSnap({
    sources: { ...baseSnap.sources, rpc: { ok: false, at: T0, error: 'rpc down', detail: null } },
  }), T0 + 1_000), false);
  assert.equal(apyxRetention.fresh(makeSnap({
    sources: { ...baseSnap.sources, rpc: { ok: true, at: null, error: null, detail: null } },
  }), T0 + 1_000), false);

  const hist = sampleHistory(T0);
  assert.equal(apyxHistoryRetention.history, true);
  assert.equal(apyxHistoryRetention.fresh(hist, T0 + 30_000), true);
  assert.equal(apyxHistoryRetention.fresh(hist, T0 - 1), false, '本机时钟落后于 history.generatedAt 时过期');
  assert.equal(apyxHistoryRetention.fresh(hist, T0 + APYX_HISTORY_STALE_MS), false);
  assert.equal(apyxHistoryRetention.fresh({ ...hist, storage: { ...hist.storage, degraded: true } }, T0 + 1_000), false);
  assert.equal(apyxHistoryRetention.fresh({ ...hist, storage: { ...hist.storage, error: 'sqlite err' } }, T0 + 1_000), false);

  let now = T0;
  let snapReads = 0, histReads = 0;
  const store = createResourceStore({
    now: () => now,
    hidden: () => false,
    online: () => true,
    setTimer: cb => setTimeout(cb, 1_000_000),
    clearTimer: id => clearTimeout(id as ReturnType<typeof setTimeout>),
    listen: () => () => {},
  });

  const snapSource = {
    intervalMs: 15_000,
    retain: apyxRetention,
    read: async () => makeSnap({ blockNumber: ++snapReads, sources: { ...baseSnap.sources, rpc: { ok: true, at: now, error: null, detail: null } } }),
  };
  const histSource7d = {
    intervalMs: 60_000,
    retain: apyxHistoryRetention,
    read: async () => ({ ...sampleHistory(now), range: '7d' as const, generatedAt: now + (++histReads) * 0 }),
  };

  let sSnap: { data: ApyxSnapshotView | null; status: string; cached?: boolean } | null = null;
  let hSnap: { data: ApyxHistoryView | null; status: string; cached?: boolean } | null = null;
  const leaveS1 = store.subscribe('/api/apyx', snapSource, s => { sSnap = s; });
  const leaveH1 = store.subscribe('/api/apyx/history?range=7d', histSource7d, s => { hSnap = s; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(snapReads, 1);
  assert.equal(histReads, 1);
  leaveS1();
  leaveH1();

  // 5s 内切回免重读，秒开复用
  now += 5_000;
  const leaveS2 = store.subscribe('/api/apyx', snapSource, s => { sSnap = s; });
  const leaveH2 = store.subscribe('/api/apyx/history?range=7d', histSource7d, s => { hSnap = s; });
  assert.equal(snapReads, 1);
  assert.equal(histReads, 1);
  assert.equal(sSnap!.cached, true);
  assert.equal(hSnap!.cached, true);
  leaveS2();
  leaveH2();

  // 20s 后切回：主快照（15s 周期）立即渲染旧值并后台重读，历史图（60s 周期）仍直接命中复用
  now += 20_000;
  const sUpdates: { status: string; cached?: boolean; block: number | null }[] = [];
  const leaveS3 = store.subscribe('/api/apyx', snapSource, s => { sUpdates.push({ status: s.status, cached: s.cached, block: s.data?.blockNumber ?? null }); });
  const leaveH3 = store.subscribe('/api/apyx/history?range=7d', histSource7d, s => { hSnap = s; });
  assert.equal(sUpdates[0]?.cached, true);
  assert.equal(sUpdates[0]?.status, 'loading');
  assert.equal(sUpdates[0]?.block, 1);
  assert.equal(histReads, 1);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(snapReads, 2);
  assert.equal(sUpdates.at(-1)?.block, 2);
  leaveS3();
  leaveH3();

  // 停用模块（与 isApyxKey 同谓词）同时清除主快照与各区间历史缓存
  const matchApyx = (k: string) => k === '/api/apyx' || k === '/api/apyx/history' || k.startsWith('/api/apyx/history?');
  store.invalidate(matchApyx, new Error('本服务未启用 Apyx 监控模块'));
  const leaveS4 = store.subscribe('/api/apyx', snapSource, s => { sSnap = s; });
  const leaveH4 = store.subscribe('/api/apyx/history?range=7d', histSource7d, s => { hSnap = s; });
  assert.equal(sSnap!.data, null);
  assert.equal(hSnap!.data, null);
  leaveS4();
  leaveH4();
});

test('Apyx 快照分别报告 Morpho 市场可用与发现完整，采集恢复或失败后清除旧状态', async t => {
  const marketId = `0x${'a'.repeat(64)}`;
  const marketRow = {
    chain_id: 1,
    market_id: marketId,
    collateral_token: APYX_CONTRACTS.apyUsd,
    loan_token: APYX_CONTRACTS.usdc,
    oracle_address: APYX_CONTRACTS.morphoApyUsdcOracle,
    irm_address: APYX_CONTRACTS.adaptiveCurveIrm,
    lltv_wad: '860000000000000000',
  };
  let includeLoan = false;
  let fail = false;
  const client = createApyxMorphoClient({
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('loan_token')) {
          return includeLoan ? Response.json({ data: [], cursor: null }) : Response.json({ data: null });
        }
        return Response.json({ data: [marketRow], cursor: null });
      }
      if (u.pathname === `/v0/blue/markets/1:${marketId}/state`) {
        return Response.json({
          data: {
            chain_id: 1,
            market_id: marketId,
            last_accrual_timestamp: 1_775_386_000,
            total_supply_assets: '1000000000',
            total_supply_shares: '1000000000',
            total_borrow_assets: '500000000',
            total_borrow_shares: '500000000',
            fee_wad: '0',
            rate_at_target_per_second_wad: '2000000000',
          },
        });
      }
      if (u.pathname.endsWith('/price')) return Response.json({ data: { price: 1 } });
      throw new Error(`unexpected: ${url}`);
    },
  });
  const feed = createApyxFeed({
    enableBackfill: false, log() {},
    fetchImpl: async () => { throw new Error('离线测试'); },
    morpho: { async fetchMarkets(...args) {
      if (fail) throw new Error('Morpho 采集中断');
      return client.fetchMarkets(...args);
    } },
  });
  t.after(() => feed.close());

  const partial = await feed.pollOnce();
  assert.equal(partial.sources.morpho.ok, true);
  assert.equal(partial.sources.morpho.discoveryComplete, false);
  assert.match(partial.sources.morpho.detail!, /缺少市场列表/);
  assert.deepEqual(partial.morpho.markets.map(m => m.marketId), [marketId]);

  includeLoan = true;
  const complete = await feed.pollOnce();
  assert.equal(complete.sources.morpho.ok, true);
  assert.equal(complete.sources.morpho.discoveryComplete, true);
  assert.equal(complete.sources.morpho.error, null);

  fail = true;
  const failed = await feed.pollOnce();
  assert.equal(failed.sources.morpho.ok, false);
  assert.equal(failed.sources.morpho.discoveryComplete, false);
  assert.equal(failed.sources.morpho.error, 'Morpho 采集中断');
  assert.equal(failed.sources.morpho.at, complete.sources.morpho.at);
});

test('真实 HTTP 集成 ApyxFeed：GET /api/apyx/history 在轮询间隙稳定命中 204，新轮询后返回 200', async t => {
  let clock = 1_775_386_000_000;
  let spotMid = 0.85;
  const harness = createHarness();
  const readTokens = createReadTokens({ dir: harness.dir, log() {} });
  const { token } = readTokens.generate({ name: 'fixture-apyx', scopes: ['public'] });
  const samples = createApyxStore({ dir: harness.dir, now: () => clock });
  try {
    for (let i = 800; i > 0; i--) {
      const price = 0.85 + Math.sin(i) / 100;
      samples.recordSample({ cappedCr: 0.9, apxUsd: price, apyInApx: 1.47, apyVaultRate: 1.47, apyImpliedUsd: price * 1.47,
        strcUsd: null, apxToCr: price / 0.9, apyToVault: 1, apyToNav: null, curveUsdcBal: 1,
        morphoUsdcUtil: null, morphoUsdcBorrowApy: null, morphoApxUtil: null, morphoApxBorrowApy: null }, clock - i * APYX_SAMPLE_STEP_MS);
    }
  } finally { samples.close(); }
  const calls = { rpc: 0, rounds: 0, morpho: 0, strc: 0 };
  const feed = createApyxFeed({
    dir: harness.dir,
    now: () => clock,
    log: () => {},
    enableBackfill: true,
    maxBackfillBatches: 1, backfillPauseMs: 0,
    rpc: {
      async fetchOnchainSnapshot() {
        calls.rpc++;
        return {
          endpointLabel: 'mock', blockNumber: 100, blockTimestamp: clock,
          apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: 1.47, stakedSharePct: null,
          cappedCr: 0.9, cappedCrRoundId: ((1n << 64n) | 3n).toString(), cappedCrUpdatedAt: clock,
          strcOracleUsd: null, strcOracleUpdatedAt: null,
          flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: spotMid, spotSellPrice: spotMid, spotMidPrice: spotMid, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.45, spotMidPrice: 1.45, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { calls.rounds++; return []; },
    },
    morpho: { async fetchMarkets() { calls.morpho++; return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison() { calls.strc++; return { ok: false, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] }, error: 'STRC unavailable', detail: 'none' }; } },
  });
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'apyx-feed-http-token',
    readTokens,
    moduleHttp: registerModuleHttp([apyxHttp({
      view: opts => feed.view(opts),
      history: range => feed.history(range),
      refresh: signal => feed.refreshNow(signal),
    })]),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  let loop: Promise<void> | undefined;
  t.after(async () => {
    feed.shutdown();
    await loop;
    feed.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    harness.dispose();
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/login?token=apyx-feed-http-token`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;

  await feed.pollOnce();
  const r1 = await fetch(`${base}/api/apyx/history?range=7d`, { headers: { cookie, [READ_CACHE]: '1' } });
  assert.equal(r1.status, 200);
  const v1 = r1.headers.get(READ_VERSION)!;
  assert.ok(v1);

  clock += 10_000;
  const r2 = await fetch(`${base}/api/apyx/history?range=7d`, { headers: { cookie, [READ_CACHE]: v1 } });
  assert.equal(r2.status, 204, '两次轮询之间时间推进仍应命中 204');

  clock += 300_000;
  spotMid = 0.84;
  await feed.pollOnce();
  const r3 = await fetch(`${base}/api/apyx/history?range=7d`, { headers: { cookie, [READ_CACHE]: v1 } });
  assert.equal(r3.status, 200);
  const v3 = r3.headers.get(READ_VERSION)!;
  clock += 5_000;
  const r4 = await fetch(`${base}/api/apyx/history?range=7d`, { headers: { cookie, [READ_CACHE]: v3 } });
  assert.equal(r4.status, 204);
  // Let the owner observe missing earlier rounds, then compare the cached views while it sleeps.
  loop = feed.loop({ stopped: () => false, pause: async () => {} });
  const until = Date.now() + 3_000;
  while (feed.history('7d').storage.backfillState !== 'partial' && Date.now() < until) await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.rounds > 0);
  const before = { ...calls };
  const headers = { authorization: `Bearer ${token}` };
  const raw = await (await fetch(`${base}/api/apyx`, { headers: { cookie } })).json() as ApyxSnapshotView;
  assert.equal(raw.curves.apxUsdc.address, APYX_CONTRACTS.curveApxUsdc);
  const snapshot = await fetch(`${base}/api/apyx`, { headers });
  const text = await snapshot.text();
  assert.equal(snapshot.status, 200);
  assert.ok(!text.toLowerCase().includes(raw.curves.apxUsdc.address.toLowerCase()));
  const projected = JSON.parse(text) as ApyxSnapshotView;
  assert.equal(projected.curves.apxUsdc.spotMidPrice, 0.84);
  assert.equal(projected.sources.strc.ok, false);
  assert.equal(projected.sources.rpc.ok, true);
  const exportRes = await fetch(`${base}/api/apyx/history?range=7d`, { headers: { ...headers, 'accept-encoding': 'gzip' } });
  assert.equal(exportRes.status, 200);
  assert.equal(exportRes.headers.get('content-encoding'), 'gzip');
  const exported = await exportRes.text();
  assert.ok(Buffer.byteLength(exported) > 100 * 1024 && Buffer.byteLength(exported) <= 512 * 1024);
  const history = JSON.parse(exported) as ApyxHistoryView;
  assert.equal(history.storage.persisted, true);
  assert.ok(history.storage.sampleCount >= 800 && history.samples.length <= APYX_MAX_HISTORY_POINTS);
  assert.ok(history.samples.some(sample => sample.apxUsd === 0.84));
  assert.equal(history.storage.backfillState, raw.storage.backfillState);
  assert.equal(history.storage.backfillState, 'partial');
  assert.deepEqual(calls, before);
});

test('Apyx 极简 Owner 表单纯函数：EIP-55 校验、三参 approveRelayer 快捷操作、Safe JSON 与 3 步检查清单', () => {
  const ownerAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const vaultAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0xcccccccccccccccccccccccccccccccccccccccc';
  const codeHash = keccak256('0x600160005260206000f3').toLowerCase();

  // 1) EIP-55 校验和防护与静态护栏摘要
  const checksummed = getAddress(opAddr);
  const invalidCase = checksummed.slice(0, 2) + checksummed.slice(2).replace(/[A-F]/, letter => letter.toLowerCase());
  assert.notEqual(checksummed, invalidCase);
  assert.equal(normalizedApyxAddress(invalidCase), null);
  assert.equal(sameApyxAddress(invalidCase, opAddr), false);
  assert.equal(sameApyxAddress(checksummed, opAddr), true);
  assert.equal(buildQuickWithdrawRequest({ vaultAddress: ownerAddr, to: invalidCase, asset: 'ETH', amount: '1', withdrawAll: false }).ok, false);
  assert.throws(() => encodeVaultIntent({ action: 'withdrawETH', vaultAddress: ownerAddr, to: invalidCase, amountWei: '1' }), /EIP-55/);
  const summary = guardIntentSummary({ maxBuyPrice: '92000000', minSellPrice: '94000000', maxOrderDuration: 600, allowSellOrders: false });
  for (const text of ['$0.92', '$0.94', '600 秒', '禁止卖单']) assert.ok(summary.includes(text), text);

  // 2) 快捷 Owner 表单输出须与后端 buildVaultOwnerCalldata 100% 对齐，并校验 Safe Transaction Builder JSON
  const depReq = buildQuickDepositRequest(vaultAddr, '3000');
  assert.equal(depReq.ok, true);
  if (depReq.ok) {
    const depReply = buildVaultOwnerCalldata(depReq.body);
    assert.equal(depReply.to, APYX_CONTRACTS.usdc.toLowerCase());
    const safeJson = buildSafeTxBuilderJson(depReply, { createdAt: 1_800_000_000_000 });
    assert.equal(safeJson.ok, true);
    if (safeJson.ok) {
      const parsed = JSON.parse(safeJson.json) as { chainId: string; meta: { name: string }; transactions: { to: string; data: string }[] };
      assert.equal(parsed.chainId, '1');
      assert.ok(parsed.meta.name.startsWith('Vault'));
      assert.ok(!safeJson.json.includes('ApyxCowVault'));
      assert.equal(parsed.transactions[0]!.to, depReply.to);
      assert.equal(parsed.transactions[0]!.data, depReply.data);
    }
  }
  assert.equal(buildQuickApproveRequest(vaultAddr, 'USDC', '3000', null).ok, false);
  const appReq = buildQuickApproveRequest(vaultAddr, 'USDC', '3000', '500000123');
  assert.equal(appReq.ok, true);
  if (appReq.ok) {
    const appReply = buildVaultOwnerCalldata(appReq.body);
    assert.equal(appReply.to, vaultAddr);
    assert.equal(appReply.method, 'approveRelayer(address,uint256,uint256)');
    const local = encodeVaultIntent(appReq.body);
    assert.equal(verifyVaultIntent(local, appReply), local);
    assert.match(local.description, /500\.000123/);
    assert.throws(() => verifyVaultIntent(local, buildVaultOwnerCalldata({ ...appReq.body, expectedAllowanceRaw: '0' })), /载荷/);
  }
  const zero = buildQuickApproveRequest(vaultAddr, 'apxUSD', '0.00', null);
  assert.ok(zero.ok);
  assert.equal(
    verifyVaultIntent(encodeVaultIntent(zero.body), buildVaultOwnerCalldata(zero.body)).method,
    'approveRelayer(address,uint256,uint256)',
  );
  const wAllReq = buildQuickWithdrawRequest({ vaultAddress: vaultAddr, asset: 'USDC', withdrawAll: true, amount: '', to: ownerAddr });
  assert.equal(wAllReq.ok, true);
  if (wAllReq.ok) {
    assert.equal(wAllReq.body.action, 'rescueERC20');
    assert.equal(buildVaultOwnerCalldata(wAllReq.body).method, 'rescueERC20(address,address)');
  }
  const wPartReq = buildQuickWithdrawRequest({ vaultAddress: vaultAddr, asset: 'apxUSD', withdrawAll: false, amount: '12.5', to: ownerAddr });
  assert.equal(wPartReq.ok, true);
  if (wPartReq.ok) {
    assert.equal(buildVaultOwnerCalldata(wPartReq.body).method, 'withdrawToken(address,address,uint256)');
  }
  const wEthReq = buildQuickWithdrawRequest({ vaultAddress: vaultAddr, asset: 'ETH', withdrawAll: false, amount: '0.05', to: ownerAddr });
  assert.equal(wEthReq.ok, true);
  if (wEthReq.ok) {
    assert.equal(buildVaultOwnerCalldata(wEthReq.body).method, 'withdrawETH(address,uint256)');
  }
  // Safe Transaction Builder 禁止导入 to === null 的交易
  assert.equal(buildSafeTxBuilderJson({ action: 'invalid', to: null, value: '0', data: '0x1234', method: 'x', description: 'x', warnings: [] }).ok, false);

  // 3) 3 步开跑前检查清单
  const checklistPartial = vaultReadyChecklist({
    available: true, mode: 'observe', status: 'stopped', sessionId: null, bootRecovered: true, bootRecoveryError: null,
    haltReason: null, cooldownUntil: null, cooldownReason: null, blockReason: null,
    config: DEFAULT_APYX_EXEC_CONFIG, configRevision: 1, configUpdatedAt: 1,
    anchor: { ok: true, anchorCr: 0.9, cappedCr: 0.9, liveEstimatedCr: 0.9, strcAdjusted: false, reason: null, strcRefPrice: 90, strcSource: 'monitor', strcDrop1mPct: 0, strcDrop5mPct: 0, curveApxSpotSell: 0.88 },
    tierPreviews: [],
    wallet: {
      configured: true, mode: 'vault', address: vaultAddr, tradingAddress: vaultAddr, operatorAddress: opAddr, vaultAddress: vaultAddr,
      expectedCodeHash: codeHash, domainName: 'VaultCore', domainVersion: '1', expectedOwner: ownerAddr,
      approveSupported: false, rpcHost: 'eth.example.com', customRpc: true, error: null,
      onchain: { address: vaultAddr, chainId: 1, blockNumber: 1, blockTimestamp: 1, nonce: 1, ethWei: '10000000000000000', usdcBalanceRaw: '1000000000', apxBalanceRaw: '0', usdcAllowanceRaw: '0', apxAllowanceRaw: '0', checkedAt: 1 },
      vault: {
        vaultAddress: vaultAddr, expectedCodeHash: codeHash, codeHashActual: codeHash, codeVerified: true, codeHashMismatch: false, codeMissing: false, stateReadUnauthorized: false,
        owner: ownerAddr, pendingOwner: ZERO_ETH_ADDRESS, operator: opAddr,
        operatorMatches: true, ownerSeparationOk: true, paused: false, orderEpoch: '1',
        settlement: COW_CONTRACTS.settlement.toLowerCase(), vaultRelayer: COW_CONTRACTS.vaultRelayer.toLowerCase(),
        quoteToken: APYX_CONTRACTS.usdc.toLowerCase(), baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        protocolMatches: true, pairMatches: true, domainMatches: true,
        maxBuyPriceRaw: '92000000', minSellPriceRaw: '94000000', maxOrderDuration: 600, allowSellOrders: false,
        vaultEthWei: '0', checkedAt: 1, error: null,
      },
      onchainError: null, pendingApproves: [], recentApproves: [], pendingVaultTxs: [], recentVaultTxs: [],
    },
    binance: { configured: true, accountId: '1', accountMode: 'standard', symbol: 'STRCUSDT', rules: null, book: null, l205BlockedReason: null },
    summary: { activeOrderCount: 0, activeBuyNotionalUsdc: 0, grossBuyNotionalUsdc: 0, rolloverOrderCount: 0, openPositionCount: 0, attentionPositionCount: 0, heldApxUsd: 0, heldCostUsdc: 0, netShortStrcQty: '0', todayRealizedPnlUsd: 0, remainingBudgetUsdc: 3000 },
    liveReady: false, liveBlockers: [], activeOrders: [], recentOrders: [], activePositions: [], recentHedges: [], updatedAt: 1,
  });
  assert.equal(checklistPartial.allDone, false);
  assert.equal(checklistPartial.steps[0]!.done, true);
  assert.equal(checklistPartial.steps[1]!.done, true);
  assert.equal(checklistPartial.steps[2]!.done, false);
});

test('浏览器签名前从钱包节点以 from=owner 复核代码指纹、自定义 EIP-712 域、币对、角色、暂停状态与旧额度', async () => {
  const sampleCode = '0x600160005260206000f3';
  const pin: VaultBinding = {
    vaultAddress: '0x' + 'aa'.repeat(20),
    owner: '0x' + 'bb'.repeat(20),
    operator: '0x' + 'cc'.repeat(20),
    expectedCodeHash: keccak256(sampleCode).toLowerCase(),
    domainName: 'VaultCore',
    domainVersion: '1',
  };
  const expectedDomainSep = TypedDataEncoder.hashDomain({
    name: pin.domainName,
    version: pin.domainVersion,
    chainId: 1,
    verifyingContract: pin.vaultAddress,
  }).toLowerCase();
  const abi = new Interface([
    'function getState() view returns (address,address,address,bool,uint256,address,address,address,address,uint8,uint8,uint256,uint256,uint16,bool,bytes32,bytes32)',
  ]);
  const approve = buildQuickApproveRequest(pin.vaultAddress, 'USDC', '100', '120000001');
  assert.ok(approve.ok);
  const deposit = { action: 'depositUsdc' as const, vaultAddress: pin.vaultAddress, amount: '10' };
  let pendingOwner = ZERO_ETH_ADDRESS;
  let paused = false, allowance = 120000001n, code: string = sampleCode, operator = pin.operator;
  let domainSep = expectedDomainSep, cowDomainSep: string = COW_MAINNET_DOMAIN_SEPARATOR_HEX;
  let headTime = Math.floor(Date.now() / 1000);
  let chain = '0x1';
  let sawOwnerFrom = false;
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      if (method === 'eth_chainId') return chain;
      if (method === 'eth_getBlockByNumber') return { number: '0x64', timestamp: '0x' + headTime.toString(16) };
      if (method === 'eth_getCode') return code;
      assert.equal(method, 'eth_call');
      const callObj = params![0] as { from?: string; to: string };
      if (callObj.to.toLowerCase() === pin.vaultAddress) {
        assert.equal(callObj.from?.toLowerCase(), pin.owner.toLowerCase(), 'getState() 必须以冷钱包 pin.owner 身份调用');
        sawOwnerFrom = true;
        return abi.encodeFunctionResult('getState', [
          pin.owner, pendingOwner, operator, paused, 2n,
          COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
          92_000_000n, 94_000_000n, 600, false, domainSep, cowDomainSep,
        ]);
      }
      return '0x' + allowance.toString(16).padStart(64, '0');
    },
  };
  await verifyWalletVault(provider, pin, approve.body, null);
  assert.equal(sawOwnerFrom, true);
  headTime -= 130;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /过旧/);
  headTime += 180;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /超前/);
  headTime -= 50;
  chain = '0x2';
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /主网/);
  chain = '0x1';
  allowance--;
  await assert.rejects(verifyWalletVault(provider, pin, approve.body, null), /额度/);
  await verifyWalletVault(provider, pin, deposit, null);
  paused = true;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /锁定/);
  paused = false;
  pendingOwner = pin.operator;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /移交|Operator/);
  await verifyWalletVault(provider, pin, { action: 'cancelOwnershipTransfer', vaultAddress: pin.vaultAddress }, null);
  pendingOwner = ZERO_ETH_ADDRESS;
  operator = ZERO_ETH_ADDRESS;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /Operator/);
  await verifyWalletVault(provider, pin, { action: 'revokeRelayerApprovals', vaultAddress: pin.vaultAddress }, null);
  const nextOwner = '0xcccccccccccccccccccccccccccccccccccccccc';
  pendingOwner = nextOwner;
  const verifiedAccept = await verifyWalletVault(provider, pin, { action: 'acceptOwnership', vaultAddress: pin.vaultAddress }, null);
  assert.equal(verifiedAccept.onchainPendingOwner, nextOwner, 'P2 #1：stateReadUnauthorized 恢复通道下由钱包节点返回真实 onchainPendingOwner');
  await assert.rejects(
    verifyWalletVault(provider, pin, { action: 'acceptOwnership', vaultAddress: pin.vaultAddress }, '0xdddddddddddddddddddddddddddddddddddddddd'),
    /待接收的新 Owner/,
  );
  pendingOwner = ZERO_ETH_ADDRESS;
  operator = pin.operator;
  domainSep = '0x' + '99'.repeat(32);
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /EIP-712/);
  domainSep = expectedDomainSep;
  cowDomainSep = '0x' + '88'.repeat(32);
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /协议地址|EIP-712/);
  cowDomainSep = COW_MAINNET_DOMAIN_SEPARATOR_HEX;
  code = '0x';
  await assert.rejects(verifyWalletVault(provider, pin, deposit, null), /expectedCodeHash/);
});

test('eth-browser-wallet：主网/发件人/冷热冲突/calldata 拦截、回执单次超时中止与作用域 pending 存储', async () => {
  const ownerAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  const vaultAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const zeroAddr = '0x0000000000000000000000000000000000000000';
  const txHash = `0x${'cd'.repeat(32)}`;

  let chainHex = '0x2105';
  let activeAccount = ownerAddr;
  const sentTxs: Record<string, string>[] = [];
  let receiptCalls = 0;
  let receiptBehavior: 'confirmed' | 'reverted' | 'pending' | 'hang' = 'confirmed';
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      if (method === 'eth_chainId') return chainHex;
      if (method === 'eth_accounts') return [activeAccount];
      if (method === 'eth_sendTransaction') {
        const txObj = params?.[0] as Record<string, string> | undefined;
        if (txObj) sentTxs.push(txObj);
        return txHash;
      }
      if (method === 'eth_getTransactionReceipt') {
        receiptCalls += 1;
        if (receiptBehavior === 'hang') return new Promise(() => {});
        if (receiptBehavior === 'pending') return null;
        return {
          status: receiptBehavior === 'confirmed' ? '0x1' : '0x0',
          blockNumber: '0x1234',
          contractAddress: vaultAddr,
        };
      }
      return null;
    },
  };

  // 1) 非主网拒签
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: ownerAddr, to: vaultAddr, data: '0x12345678' }),
    /以太坊主网/,
  );

  // 2) expectedFrom 不匹配拒签
  chainHex = '0x1';
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: vaultAddr, to: vaultAddr, data: '0x12345678' }),
    /不一致/,
  );

  // 3) rejectFrom 拦截冷热地址重合（支持单字符串、数组及首尾空格）
  activeAccount = opAddr;
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: opAddr, rejectFrom: opAddr, to: vaultAddr, data: '0x12345678' }),
    /冷热分权拦截/,
  );
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: opAddr, rejectFrom: [vaultAddr, `  ${opAddr}  `], to: vaultAddr, data: '0x12345678' }),
    /冷热分权拦截/,
  );

  // 4) 零地址目标与奇数长度 calldata 拒绝
  activeAccount = ownerAddr;
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: ownerAddr, to: zeroAddr, data: '0x12345678' }),
    /目标合约地址/,
  );
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: ownerAddr, to: vaultAddr, data: '0x123' }),
    /calldata/,
  );

  // 5) 合法 Owner 调用通过
  const callSent = await sendBrowserTx(provider, { expectedFrom: ownerAddr, rejectFrom: opAddr, to: vaultAddr, data: '0x8456cb59' });
  assert.equal(callSent.txHash, txHash);
  const lastSentTx = sentTxs.at(-1);
  assert.equal(lastSentTx?.from, ownerAddr);
  assert.equal(lastSentTx?.to, vaultAddr);

  // 6) 回执确认、回滚、单次挂起超时、中止与总超时
  receiptBehavior = 'confirmed';
  const okRec = await waitForBrowserTxReceipt(provider, txHash, { timeoutMs: 500, intervalMs: 20 });
  assert.equal(okRec.status, 'confirmed');
  assert.equal(okRec.blockNumber, 0x1234);
  assert.equal(okRec.contractAddress, vaultAddr);

  receiptBehavior = 'reverted';
  const revRec = await waitForBrowserTxReceipt(provider, txHash, { timeoutMs: 500, intervalMs: 20 });
  assert.equal(revRec.status, 'reverted');

  receiptBehavior = 'hang';
  await assert.rejects(
    fetchBrowserTxReceiptOnce(provider, txHash, { timeoutMs: 60 }),
    /超时/,
  );
  await assert.rejects(
    waitForBrowserTxReceipt(provider, txHash, { timeoutMs: 120, intervalMs: 20, requestTimeoutMs: 50 }),
    /超时/,
  );
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 30);
  await assert.rejects(
    waitForBrowserTxReceipt(provider, txHash, { timeoutMs: 5_000, intervalMs: 20, requestTimeoutMs: 2_000, signal: ctrl.signal }),
    /已取消/,
  );
  const preAborted = new AbortController();
  preAborted.abort();
  const callsBefore = receiptCalls;
  await assert.rejects(fetchBrowserTxReceiptOnce(provider, txHash, { signal: preAborted.signal }), /已取消/);
  assert.equal(receiptCalls, callsBefore, '已中止信号不得继续发 RPC 请求');
  chainHex = '0x2105';
  await assert.rejects(fetchBrowserTxReceiptOnce(provider, txHash), /切换至以太坊主网/);
  chainHex = '0x1';

  // 7) pendingBrowserTx 作用域隔离（按 vaultAddress）与 30 分钟过期
  const mem = new Map<string, string>();
  const origStorage = (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
  });
  try {
    savePendingBrowserTx({
      txHash,
      kind: 'owner_action',
      label: '授权 USDC',
      from: ownerAddr,
      startedAt: Date.now(),
      vaultAddress: vaultAddr,
    });
    const matched = readPendingBrowserTx({ kind: 'owner_action', vaultAddress: vaultAddr });
    assert.equal(matched?.txHash, txHash);
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: ownerAddr }), null, '不同金库不得串显示');

    savePendingBrowserTx({
      txHash,
      kind: 'owner_action',
      label: '授权 USDC',
      from: ownerAddr,
      startedAt: Date.now() - 31 * 60_000,
      vaultAddress: vaultAddr,
    });
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: vaultAddr }), null, '超过 30 分钟须自动失效');
    clearPendingBrowserTx();
  } finally {
    if (origStorage === undefined) {
      delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: origStorage });
    }
  }
});

test('refreshLeadSec 10–120s 接力提前量边界：前后端校验完全一致', () => {
  const baseDraft = configToDraft({ ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180 });
  for (const [val, expectOk] of [['9', false], ['10', true], ['15', true], ['120', true], ['121', false], ['150', false]] as const) {
    const front = validateConfigDraft({ ...baseDraft, refreshLeadSec: val });
    assert.equal(front.ok, expectOk, `前端 refreshLeadSec=${val} 应为 ${expectOk}`);
    let backOk = true;
    try {
      validateApyxExecConfig({ ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 180, refreshLeadSec: Number(val) });
    } catch {
      backOk = false;
    }
    assert.equal(backOk, expectOk, `后端 refreshLeadSec=${val} 应为 ${expectOk}`);
  }
  const shortTtlDraft = configToDraft({ ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120 });
  assert.equal(validateConfigDraft({ ...shortTtlDraft, refreshLeadSec: '89' }).ok, true);
  assert.equal(validateConfigDraft({ ...shortTtlDraft, refreshLeadSec: '90' }).ok, false);
  assert.doesNotThrow(() => validateApyxExecConfig({ ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120, refreshLeadSec: 89 }));
  assert.throws(() => validateApyxExecConfig({ ...DEFAULT_APYX_EXEC_CONFIG, orderTtlSec: 120, refreshLeadSec: 90 }));
});

test('Phase 0 冷钱包安全升级（P1-4 / P2-7 / P2-8 / P3-5 / P3-6）：只读 RPC 核验、离线自救、严格 ABI 词级校验、中性 Safe JSON 与跨标签同步', async () => {
  const sampleCode = '0x600160005260206000f3';
  const pin: VaultBinding = {
    vaultAddress: '0x' + 'aa'.repeat(20),
    owner: '0x' + 'bb'.repeat(20),
    operator: '0x' + 'cc'.repeat(20),
    expectedCodeHash: keccak256(sampleCode).toLowerCase(),
    domainName: 'VaultCore',
    domainVersion: '1',
  };
  const expectedDomainSep = TypedDataEncoder.hashDomain({
    name: pin.domainName,
    version: pin.domainVersion,
    chainId: 1,
    verifyingContract: pin.vaultAddress,
  }).toLowerCase();

  // P2-8: sendBrowserTx 必须显式透传 chainId: '0x1'
  const sentPayloads: Record<string, string>[] = [];
  const txProvider: Eip1193Provider = {
    async request({ method, params }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_accounts') return [pin.owner];
      if (method === 'eth_sendTransaction') {
        sentPayloads.push(params?.[0] as Record<string, string>);
        return '0x' + 'ee'.repeat(32);
      }
      return null;
    },
  };
  await sendBrowserTx(txProvider, {
    expectedFrom: pin.owner,
    rejectFrom: [pin.operator],
    to: pin.vaultAddress,
    data: '0x8456cb59',
  });
  assert.equal(sentPayloads[0]?.chainId, '0x1', 'P2-8：eth_sendTransaction 必须显式携带 chainId=0x1');

  // P3-5: assertStrictAbiWords 严拒尾部多余字节、非规范 bool 及高位污染 address/uint8/uint16/uint128
  const goodAddr = '000000000000000000000000' + 'aa'.repeat(20);
  const dirtyAddr = '000000000000000000000001' + 'aa'.repeat(20);
  const badBool = '0'.repeat(62) + '02';
  const dirtyUint16 = '0'.repeat(59) + '10001';
  assert.equal(assertStrictAbiWords('0x' + goodAddr, ['address'], 'test'), '0x' + goodAddr);
  assert.throws(() => assertStrictAbiWords('0x' + goodAddr + '0'.repeat(64), ['address'], 'test'), /长度异常/);
  assert.throws(() => assertStrictAbiWords('0x' + dirtyAddr, ['address'], 'test'), /address 高位/);
  assert.throws(() => assertStrictAbiWords('0x' + badBool, ['bool'], 'test'), /bool 非规范/);
  assert.throws(() => assertStrictAbiWords('0x' + dirtyUint16, ['uint16'], 'test'), /uint16 高位/);

  // P1-4 + P1 #1 (方案 A): 仅放行页面 CSP 精确白名单 4 个只读主网 RPC 源站，拒绝任意外域/http/凭据/fragment
  assert.equal(isValidReadOnlyRpcUrl('https://ethereum-rpc.publicnode.com'), true);
  assert.equal(isValidReadOnlyRpcUrl('https://eth.llamarpc.com'), true);
  assert.equal(isValidReadOnlyRpcUrl('https://1rpc.io/eth'), true);
  assert.equal(isValidReadOnlyRpcUrl('https://eth.drpc.org'), true);
  assert.equal(isValidReadOnlyRpcUrl('http://127.0.0.1:8545'), false);
  assert.equal(isValidReadOnlyRpcUrl('https://custom-rpc.example.com'), false);
  assert.equal(isValidReadOnlyRpcUrl('http://public-rpc.example.com'), false);
  assert.equal(isValidReadOnlyRpcUrl('https://user:pass@ethereum-rpc.publicnode.com'), false);
  assert.equal(isValidReadOnlyRpcUrl('https://ethereum-rpc.publicnode.com#frag'), false);

  // P1 #2: verifyVaultIntent 篡改报错必须抛出显式 VaultIntentMismatchError（恢复降级严禁吞掉）
  const localPauseCheck = encodeVaultIntent({ action: 'pause', vaultAddress: pin.vaultAddress });
  assert.throws(
    () => verifyVaultIntent(localPauseCheck, { ...localPauseCheck, data: '0xdeadbeef' }),
    err => err instanceof VaultIntentMismatchError,
  );

  const abi = new Interface([
    'function getState() view returns (address,address,address,bool,uint256,address,address,address,address,uint8,uint8,uint256,uint256,uint16,bool,bytes32,bytes32)',
  ]);
  const headTimeHex = '0x' + Math.floor(Date.now() / 1000).toString(16);
  const roProvider = createReadOnlyJsonRpcProvider('https://ethereum-rpc.publicnode.com', {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: unknown[] };
      let result: unknown = null;
      if (body.method === 'eth_chainId') result = '0x1';
      else if (body.method === 'eth_getBlockByNumber') result = { number: '0x100', timestamp: headTimeHex };
      else if (body.method === 'eth_getCode') result = sampleCode;
      else if (body.method === 'eth_getBalance') result = '0xde0b6b3a7640000'; // 1 ETH
      else if (body.method === 'eth_call') {
        result = abi.encodeFunctionResult('getState', [
          pin.owner, ZERO_ETH_ADDRESS, pin.operator, false, 3n,
          COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
          92_000_000n, 94_000_000n, 600, false, expectedDomainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
        ]);
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await assert.rejects(roProvider.request({ method: 'eth_sendTransaction', params: [{}] }), /拒绝非只读方法/);
  const verifiedRo = await verifyWalletVault(roProvider, pin, { action: 'depositUsdc', vaultAddress: pin.vaultAddress, amount: '50' }, null);
  assert.equal(verifiedRo.onchainOwner, pin.owner);
  assert.equal(verifiedRo.onchainGuard.maxBuyPrice, '92000000');
  assert.equal(await readOnchainEthBalanceWei(roProvider, pin.vaultAddress), '1000000000000000000');

  const failingRo = createReadOnlyJsonRpcProvider('https://ethereum-rpc.publicnode.com', {
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
  });
  await assert.rejects(failingRo.request({ method: 'eth_chainId' }), /CSP|CORS|浏览器钱包/);

  // P2-7 & P3-5: 离线应急模式仅放行恢复操作，正向操作严禁放行；acceptOwnership 校验域一致性
  const offlineWallet = {
    configured: false, mode: null, address: null, tradingAddress: null, operatorAddress: null,
    vaultAddress: null, expectedCodeHash: null, domainName: null, domainVersion: null, expectedOwner: null,
    approveSupported: false, rpcHost: 'offline', customRpc: false, error: 'down', onchain: null, vault: null,
    onchainError: 'down', pendingApproves: [], recentApproves: [], pendingVaultTxs: [], recentVaultTxs: [],
  } as ApyxExecStateView['wallet'];
  assert.equal(
    vaultIntentBlocker(offlineWallet, pin, { action: 'pause', vaultAddress: pin.vaultAddress }, '502 Bad Gateway', { offlineEmergency: true }),
    null,
    'P2-7：后端宕机时应急 pause 须仅凭本机身份放行',
  );
  assert.equal(
    vaultIntentBlocker(offlineWallet, pin, { action: 'revokeRelayerApprovals', vaultAddress: pin.vaultAddress }, '502 Bad Gateway'),
    null,
  );
  assert.ok(
    vaultIntentBlocker(offlineWallet, pin, { action: 'depositUsdc', vaultAddress: pin.vaultAddress, amount: '100' }, '502 Bad Gateway', { offlineEmergency: true }),
    'P2-7：离线应急模式下仍严禁正向入金',
  );

  const badDomainAcceptWallet = {
    ...offlineWallet,
    configured: true,
    mode: 'vault' as const,
    vaultAddress: pin.vaultAddress,
    expectedCodeHash: pin.expectedCodeHash,
    domainName: pin.domainName,
    domainVersion: pin.domainVersion,
    vault: {
      vaultAddress: pin.vaultAddress, expectedCodeHash: pin.expectedCodeHash, codeHashActual: pin.expectedCodeHash,
      codeVerified: true, codeHashMismatch: false, codeMissing: false, stateReadUnauthorized: false,
      owner: pin.owner, pendingOwner: '0x' + 'dd'.repeat(20), operator: pin.operator,
      operatorMatches: true, ownerSeparationOk: true, paused: false, orderEpoch: '1',
      settlement: COW_CONTRACTS.settlement, vaultRelayer: COW_CONTRACTS.vaultRelayer,
      quoteToken: APYX_CONTRACTS.usdc, baseToken: APYX_CONTRACTS.apxUsd,
      protocolMatches: true, pairMatches: true, domainMatches: false,
      maxBuyPriceRaw: '92000000', minSellPriceRaw: '94000000', maxOrderDuration: 600, allowSellOrders: false,
      vaultEthWei: '0', checkedAt: 1, error: null,
    },
  } as ApyxExecStateView['wallet'];
  assert.match(
    vaultIntentBlocker(badDomainAcceptWallet, pin, { action: 'acceptOwnership', vaultAddress: pin.vaultAddress }, null) ?? '',
    /协议|币对|EIP-712/,
    'P3-5：acceptOwnership 须校核协议/币对/EIP-712 域一致',
  );

  // P3-6: Safe JSON meta.name & meta.description 严格中性（零中文、零策略或业务词）
  const localPause = encodeVaultIntent({ action: 'pause', vaultAddress: pin.vaultAddress });
  const safeJson = buildSafeTxBuilderJson(localPause);
  assert.equal(safeJson.ok, true);
  if (safeJson.ok) {
    const parsedSafe = JSON.parse(safeJson.json) as { meta: { name: string; description: string } };
    assert.equal(/[\u4e00-\u9fff]/.test(parsedSafe.meta.name + parsedSafe.meta.description), false, 'P3-6：Safe JSON meta 严禁含中文');
    assert.equal(/apyx|cow|apxusd|apyusd/i.test(parsedSafe.meta.name + parsedSafe.meta.description), false, 'P3-6：Safe JSON meta 严禁泄露策略/协议名');
  }

  // P2-8: subscribeVaultBinding 跨标签 storage 事件同步
  const mem = new Map<string, string>();
  const listeners: ((e: { key?: string | null }) => void)[] = [];
  const origLocal = (globalThis as { localStorage?: unknown }).localStorage;
  const origWin = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (_type: string, fn: (e: { key?: string | null }) => void) => { listeners.push(fn); },
      removeEventListener: (_type: string, fn: (e: { key?: string | null }) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    },
  });
  try {
    const seen: (VaultBinding | null)[] = [];
    const unsub = subscribeVaultBinding(next => seen.push(next));
    saveVaultBinding(pin);
    for (const fn of listeners) fn({ key: VAULT_BINDING_STORAGE_KEY });
    clearVaultBinding();
    for (const fn of listeners) fn({ key: VAULT_BINDING_STORAGE_KEY });
    unsub();
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0], pin);
    assert.equal(seen[1], null);
  } finally {
    if (origLocal === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocal });
    if (origWin === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWin });
  }

  // 6 类新增前兆告警前端表单与后端 parseApyxAlertConfig 1:1 往返 + 全部 17 项中文标签
  const alertDraft = apyxAlertConfigToDraft(DEFAULT_APYX_ALERT_CONFIG);
  assert.equal(apyxAlertDraftDirty(alertDraft, DEFAULT_APYX_ALERT_CONFIG), false);
  const parsedAlerts = apyxAlertDraftToConfig({
    ...alertDraft,
    subSourceStaleEnabled: false,
    morphoBorrowApyMaxPct: '65',
    morphoOracleDevMaxPct: '3.5',
    strcNegFundingMaxPct: '50',
    apyVaultRateDrawdownBps: '2.5',
    apxSupplySpikePct: '15',
  });
  assert.ok('config' in parsedAlerts);
  if ('config' in parsedAlerts) {
    assert.deepEqual(parseApyxAlertConfig(parsedAlerts.config), parsedAlerts.config);
    assert.equal(apyxAlertDraftDirty({ ...alertDraft, morphoBorrowApyMaxPct: '65' }, DEFAULT_APYX_ALERT_CONFIG), true);
  }
  assert.ok('error' in apyxAlertDraftToConfig({ ...alertDraft, morphoBorrowApyMaxPct: '4' }));
  assert.ok('error' in apyxAlertDraftToConfig({ ...alertDraft, apyVaultRateDrawdownBps: '0.1' }));
  for (const kind of APYX_ALERT_KINDS) {
    assert.ok(apyxAlertKindLabel(kind).length > 0, `告警类型 ${kind} 须有中文标签`);
  }

  // CSP 与隐私静态门禁覆盖全部 CoW / 监控 / 告警页面文件
  for (const rel of [
    'web/src/ApyxVaultOwnerPanel.tsx',
    'web/src/ApyxWalletTab.tsx',
    'web/src/ApyxTradeTab.tsx',
    'web/src/ApyxAlertsPanel.tsx',
    'web/src/ApyxPage.tsx',
    'web/src/apyx-vault-intent.ts',
    'web/src/apyx-vault-binding.ts',
    'web/src/apyx-exec-form.ts',
    'web/src/eth-browser-wallet.ts',
    'web/src/ApyxVaultDeployPanel.tsx',
    'web/src/apyx-vault-deploy.ts',
  ]) {
    const raw = readFileSync(join(process.cwd(), rel), 'utf8');
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/\bstyle\s*=/.test(code), false, `${rel} 禁止内联 style=`);
    assert.equal(/<script\b/i.test(code), false, `${rel} 禁止 <script>`);
    assert.equal(/<img\b/i.test(code), false, `${rel} 禁止 <img>`);
    assert.equal(raw.includes('ApyxCowVault'), false, `${rel} 严禁残留 ApyxCowVault`);
    assert.equal(raw.includes('ApyxFlashLoopVault'), false, `${rel} 严禁残留 ApyxFlashLoopVault`);
  }

  // ApyxTradeTab 接入基本面守卫基线重置入口（受确认弹窗与会话保护）
  const tradeTabRaw = readFileSync(join(process.cwd(), 'web/src/ApyxTradeTab.tsx'), 'utf8');
  assert.ok(tradeTabRaw.includes('/reset-supply-baseline'), 'ApyxTradeTab 应接入 apxUSD 供应量基线重置接口');
  assert.ok(tradeTabRaw.includes('/api/apyx/reset-vault-rate-peak'), 'ApyxTradeTab 应接入 apyUSD 净值峰值重置接口');
});

test('轨道 D 安全回归（P1-18 / P1-21 / P2-3 / P2-5 / P3）：后端冲突应急恢复、CoW 单调块高水位、liveError 禁开与钱包防绕过', async () => {
  const sampleCode = '0x600160005260206000f3';
  const pin: VaultBinding = {
    vaultAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    owner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    operator: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
    expectedCodeHash: keccak256(sampleCode).toLowerCase(),
    domainName: 'VaultCore',
    domainVersion: '1',
  };
  const expectedDomainSep = TypedDataEncoder.hashDomain({
    name: pin.domainName,
    version: pin.domainVersion,
    chainId: 1,
    verifyingContract: pin.vaultAddress,
  }).toLowerCase();

  // ---- 1) P1-18：vaultBackendConflictReason 与 offlineEmergency 严格隔离正向操作 ----
  const healthyWallet: ApyxExecStateView['wallet'] = {
    configured: true,
    mode: 'vault',
    address: pin.operator,
    tradingAddress: pin.vaultAddress,
    operatorAddress: pin.operator,
    vaultAddress: pin.vaultAddress,
    expectedCodeHash: pin.expectedCodeHash,
    domainName: pin.domainName,
    domainVersion: pin.domainVersion,
    expectedOwner: pin.owner,
    approveSupported: false,
    rpcHost: 'rpc.example',
    customRpc: false,
    error: null,
    onchainError: null,
    onchain: {
      address: pin.vaultAddress,
      chainId: 1,
      blockNumber: 22_000_500,
      blockTimestamp: Math.floor(Date.now() / 1000),
      ethWei: '100000000000000000',
      usdcBalanceRaw: '1000000000',
      apxBalanceRaw: '0',
      usdcAllowanceRaw: '1000000000',
      apxAllowanceRaw: '0',
      nonce: 1,
      checkedAt: Date.now(),
    },
    vault: {
      vaultAddress: pin.vaultAddress,
      expectedCodeHash: pin.expectedCodeHash,
      codeHashActual: pin.expectedCodeHash,
      codeVerified: true,
      codeHashMismatch: false,
      codeMissing: false,
      stateReadUnauthorized: false,
      owner: pin.owner,
      pendingOwner: ZERO_ETH_ADDRESS,
      operator: pin.operator,
      operatorMatches: true,
      ownerSeparationOk: true,
      paused: false,
      orderEpoch: '1',
      settlement: COW_CONTRACTS.settlement,
      vaultRelayer: COW_CONTRACTS.vaultRelayer,
      quoteToken: APYX_CONTRACTS.usdc,
      baseToken: APYX_CONTRACTS.apxUsd,
      protocolMatches: true,
      pairMatches: true,
      domainMatches: true,
      maxBuyPriceRaw: '92000000',
      minSellPriceRaw: '94000000',
      maxOrderDuration: 600,
      allowSellOrders: false,
      vaultEthWei: '0',
      checkedAt: Date.now(),
      error: null,
    },
    pendingApproves: [],
    recentApproves: [],
    pendingVaultTxs: [],
    recentVaultTxs: [],
  };

  assert.equal(vaultBackendConflictReason(healthyWallet, pin), null);
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, configured: false }, pin));
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, mode: 'eoa' }, pin), '后端篡改为 EOA 须触发冲突');
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, vaultAddress: '0x9999999999999999999999999999999999999999' }, pin));
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, domainName: 'FakeDomain' }, pin));
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, vault: { ...healthyWallet.vault!, codeVerified: false } }, pin));
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, vault: { ...healthyWallet.vault!, protocolMatches: false } }, pin));
  assert.ok(vaultBackendConflictReason({ ...healthyWallet, vault: { ...healthyWallet.vault!, stateReadUnauthorized: true } }, pin));

  // 即使后端返回 HTTP 200 mode:'eoa'，切入 offlineEmergency 后所有恢复操作放行，所有正向操作严禁放行
  const tamperedEoa = { ...healthyWallet, mode: 'eoa' as const, vault: null };
  assert.equal(vaultIntentBlocker(tamperedEoa, pin, { action: 'pause', vaultAddress: pin.vaultAddress }, null, { offlineEmergency: true }), null);
  assert.equal(vaultIntentBlocker(tamperedEoa, pin, { action: 'acceptOwnership', vaultAddress: pin.vaultAddress }, null, { offlineEmergency: true }), null);
  assert.equal(vaultIntentBlocker(tamperedEoa, pin, { action: 'revokeRelayerApprovals', vaultAddress: pin.vaultAddress }, null, { offlineEmergency: true }), null);
  assert.ok(vaultIntentBlocker(healthyWallet, pin, { action: 'depositUsdc', vaultAddress: pin.vaultAddress, amount: '100' }, null, { offlineEmergency: true }), '纯本机应急恢复模式严禁开放正向入金');
  assert.ok(vaultIntentBlocker(healthyWallet, pin, { action: 'unpause', vaultAddress: pin.vaultAddress }, null, { offlineEmergency: true }), '纯本机应急恢复模式严禁开放正向解除暂停');

  // P3：sameVaultBinding 完整比对 6 元组
  assert.equal(sameVaultBinding(pin, { ...pin }), true);
  assert.equal(sameVaultBinding(pin, { ...pin, domainVersion: '2' }), false);
  assert.equal(sameVaultBinding(pin, { ...pin, expectedCodeHash: '0x' + '11'.repeat(32) }), false);
  assert.equal(sameVaultBinding(pin, { ...pin, operator: '' }), false);

  // ---- 2) P1-21：CoW verifyWalletVault 支持 minBlockNumber / requireCurrentHead 并单块锁死 ----
  const abi = new Interface([
    'function getState() view returns (address,address,address,bool,uint256,address,address,address,address,uint8,uint8,uint256,uint256,uint16,bool,bytes32,bytes32)',
  ]);
  let mockHeadNum = 22_000_500;
  let mockHeadTs = Math.floor(Date.now() / 1000);
  const seenCalls: { method: string; tag: unknown }[] = [];
  const headProvider: Eip1193Provider = {
    async request({ method, params = [] }) {
      const p = params as unknown[];
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        seenCalls.push({ method, tag: p[0] });
        return { number: `0x${mockHeadNum.toString(16)}`, timestamp: `0x${mockHeadTs.toString(16)}` };
      }
      if (method === 'eth_getCode') {
        seenCalls.push({ method, tag: p[1] });
        return sampleCode;
      }
      if (method === 'eth_call') {
        seenCalls.push({ method, tag: p[1] });
        return abi.encodeFunctionResult('getState', [
          pin.owner, ZERO_ETH_ADDRESS, pin.operator, false, 3n,
          COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
          92_000_000n, 94_000_000n, 600, false, expectedDomainSep, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
        ]);
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const verifiedPinned = await verifyWalletVault(
    headProvider,
    pin,
    { action: 'pause', vaultAddress: pin.vaultAddress },
    null,
    { minBlockNumber: 22_000_500, requireCurrentHead: true },
  );
  assert.equal(verifiedPinned.blockNumber, 22_000_500);
  const pinnedTag = `0x${(22_000_500).toString(16)}`;
  assert.ok(seenCalls.some(c => c.method === 'eth_getBlockByNumber' && c.tag === 'latest'));
  assert.ok(seenCalls.filter(c => c.method === 'eth_getCode' || c.method === 'eth_call').every(c => c.tag === pinnedTag));
  // 落后于 minBlockNumber 时拒绝
  mockHeadNum = 22_000_499;
  await assert.rejects(
    verifyWalletVault(headProvider, pin, { action: 'pause', vaultAddress: pin.vaultAddress }, null, { minBlockNumber: 22_000_500, requireCurrentHead: true }),
    /落后于交易确认区块 #22000500/,
  );
  // 区块时间戳过旧且 requireCurrentHead=true 时拒绝
  mockHeadNum = 22_000_500;
  mockHeadTs = Math.floor(Date.now() / 1000) - 3600;
  await assert.rejects(
    verifyWalletVault(headProvider, pin, { action: 'pause', vaultAddress: pin.vaultAddress }, null, { requireCurrentHead: true }),
    /最新区块过旧或超前/,
  );

  // ---- 3) P2-3：uint256.max 上界校验 ----
  const overUint256 = (1n << 256n).toString();
  const baseAdv: VaultOwnerCalldataDraft = {
    action: 'withdrawToken',
    vaultAddress: pin.vaultAddress,
    newOperator: '',
    newOwner: '',
    token: 'USDC',
    approveAmount: '100',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: pin.owner,
    amountRaw: overUint256,
    amountWei: overUint256,
    guard: DEFAULT_VAULT_GUARD_DRAFT,
  };
  assert.equal(buildOwnerCalldataRequest({ ...baseAdv, action: 'withdrawToken', amountRaw: overUint256 }).ok, false);
  assert.equal(buildOwnerCalldataRequest({ ...baseAdv, action: 'withdrawETH', amountWei: overUint256 }).ok, false);
  assert.equal(
    buildQuickWithdrawRequest({ vaultAddress: pin.vaultAddress, asset: 'ETH', withdrawAll: true, amount: '', to: pin.owner, vaultEthWei: overUint256 }).ok,
    false,
  );
  assert.equal(
    buildQuickWithdrawRequest({ vaultAddress: pin.vaultAddress, asset: 'USDC', withdrawAll: false, amount: '1' + '0'.repeat(80), to: pin.owner }).ok,
    false,
  );

  // ---- 4) P2-5：ApyxTradeTab resolveTradeLiveStartState 在 liveError 非空时禁开实盘且保留 clientBlocker ----
  const readyState = {
    liveReady: true,
    liveBlockers: [],
    wallet: healthyWallet,
    binance: { configured: true, l205BlockedReason: null },
    config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0.01, tiers: [{ enabled: true, amountUsdc: 100 }] },
    tierPreviews: [{ enabled: true, vaultAllowed: true, vaultBlockReason: null }],
  } as unknown as ApyxExecStateView;
  const okLive = resolveTradeLiveStartState(readyState, null, pin);
  assert.equal(okLive.canStartLive, true);
  assert.deepEqual(okLive.effectiveBlockers, []);
  const errLive = resolveTradeLiveStartState(readyState, '502 Bad Gateway', pin);
  assert.equal(errLive.canStartLive, false, 'liveError 非空时绝不能允许启动实盘');
  assert.ok(errLive.clientBlocker && errLive.effectiveBlockers.includes(errLive.clientBlocker), 'liveError 时须保留 clientBlocker 展示');

  // ---- 5) P3：eth-browser-wallet rejectFrom 坏 EIP-55 不绕过、valueHex 校验、waitForBrowserTxReceipt 不吞切链错误 ----
  const badChecksumOp = '0x19E7e376e7C213b7e7e7e46cc70a5dd086daff2A'; // 故意破坏 EIP-55 校验和
  assert.notEqual(badChecksumOp, getAddress(pin.operator));
  let curChain = '0x1';
  let curAcc = pin.operator;
  const walletProv: Eip1193Provider = {
    async request({ method }) {
      if (method === 'eth_chainId') return curChain;
      if (method === 'eth_accounts') return [curAcc];
      if (method === 'eth_sendTransaction') return '0x' + 'ab'.repeat(32);
      if (method === 'eth_getTransactionReceipt') return null;
      return null;
    },
  };
  await assert.rejects(
    sendBrowserTx(walletProv, { expectedFrom: pin.operator, rejectFrom: badChecksumOp, to: pin.vaultAddress, data: '0x8456cb59' }),
    /冷热分权拦截/,
  );
  curAcc = pin.owner;
  await assert.rejects(
    sendBrowserTx(walletProv, { expectedFrom: pin.owner, rejectFrom: pin.operator, to: pin.vaultAddress, data: '0x8456cb59', valueHex: '0xzz' }),
    /valueHex/,
  );
  await assert.rejects(
    sendBrowserTx(walletProv, { expectedFrom: pin.owner, rejectFrom: pin.operator, to: pin.vaultAddress, data: '0x8456cb59', valueHex: '100' }),
    /valueHex/,
  );
  // 切链非主网错误必须立即抛出而非吞错轮询至超时
  curChain = '0x2105';
  const t0 = Date.now();
  await assert.rejects(
    waitForBrowserTxReceipt(walletProv, '0x' + 'ab'.repeat(32), { timeoutMs: 3_000, intervalMs: 50 }),
    /切换至以太坊主网/,
  );
  assert.ok(Date.now() - t0 < 1_000, '切链非主网错误应立即终止轮询而非吞错等到超时');

  // ---- 6) P3：profile.json 敏感键过滤覆盖 __proto__/constructor/prototype 与连字符变体 ----
  const validProfile = {
    schemaVersion: 1,
    contractType: 'CowSignerVault',
    chainId: 1,
    vaultAddress: pin.vaultAddress,
    expectedCodeHash: pin.expectedCodeHash,
    domainName: pin.domainName,
    domainVersion: pin.domainVersion,
    owner: pin.owner,
  };
  for (const badJson of [
    `{"__proto__":{"polluted":true},"schemaVersion":1,"contractType":"CowSignerVault","chainId":1,"vaultAddress":"${pin.vaultAddress}","expectedCodeHash":"${pin.expectedCodeHash}","domainName":"VaultCore","domainVersion":"1"}`,
    JSON.stringify({ ...validProfile, constructor: { prototype: {} } }),
    JSON.stringify({ ...validProfile, meta: { prototype: 'x' } }),
    JSON.stringify({ ...validProfile, 'private-key': '0x1234' }),
    JSON.stringify({ ...validProfile, 'priv-key': '0x1234' }),
    JSON.stringify({ ...validProfile, 'secret-key': '0x1234' }),
    JSON.stringify({ ...validProfile, 'seed-phrase': 'word' }),
  ]) {
    const res = parseVaultProfileJson(badJson);
    assert.equal(res.ok, false, `敏感或原型污染键须被拦截：${badJson.slice(0, 60)}`);
  }

  // ---- 7) 静态核对 ApyxWalletTab / ApyxVaultOwnerPanel 关键防线 ----
  const walletTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxWalletTab.tsx'), 'utf8');
  const ownerPanelSrc = readFileSync(join(process.cwd(), 'web/src/ApyxVaultOwnerPanel.tsx'), 'utf8');
  assert.match(walletTabSrc, /切换至纯本机应急恢复模式/);
  assert.match(walletTabSrc, /以纯本机应急恢复模式保存绑定/);
  assert.match(walletTabSrc, /vaultBackendConflictReason/);
  assert.match(ownerPanelSrc, /切换至纯本机应急恢复模式/);
  assert.match(ownerPanelSrc, /minConfirmedBlockRef/);
  assert.match(ownerPanelSrc, /requireCurrentHead:\s*true/);
  assert.match(ownerPanelSrc, /sameVaultBinding/);
});

test('R3 前端与冷钱包防盲签第 3 组回归（CoW 金库）：仅恢复绑定冲突、rejectList 隔离不可信后端、归一化应急态与 acceptOwnership 独立节点权威', () => {
  const sampleCode = '0x600160005260206000f3';
  const pin: VaultBinding = {
    vaultAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    owner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    operator: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
    expectedCodeHash: keccak256(sampleCode).toLowerCase(),
    domainName: 'VaultCore',
    domainVersion: '1',
  };
  const recoveryOnlyPin: VaultBinding = { ...pin, operator: '' };
  const newOwner = '0xcccccccccccccccccccccccccccccccccccccccc';
  const fakeAttacker = '0xdddddddddddddddddddddddddddddddddddddddd';

  const healthyWallet: ApyxExecStateView['wallet'] = {
    configured: true,
    mode: 'vault',
    address: pin.operator,
    tradingAddress: pin.vaultAddress,
    operatorAddress: pin.operator,
    vaultAddress: pin.vaultAddress,
    expectedCodeHash: pin.expectedCodeHash,
    domainName: pin.domainName,
    domainVersion: pin.domainVersion,
    expectedOwner: pin.owner,
    approveSupported: false,
    rpcHost: 'rpc.example',
    customRpc: false,
    error: null,
    onchainError: null,
    onchain: {
      address: pin.vaultAddress,
      chainId: 1,
      blockNumber: 22_000_500,
      blockTimestamp: Math.floor(Date.now() / 1000),
      ethWei: '100000000000000000',
      usdcBalanceRaw: '1000000000',
      apxBalanceRaw: '0',
      usdcAllowanceRaw: '1000000000',
      apxAllowanceRaw: '0',
      nonce: 1,
      checkedAt: Date.now(),
    },
    vault: {
      vaultAddress: pin.vaultAddress,
      expectedCodeHash: pin.expectedCodeHash,
      codeHashActual: pin.expectedCodeHash,
      codeVerified: true,
      codeHashMismatch: false,
      codeMissing: false,
      stateReadUnauthorized: false,
      owner: pin.owner,
      pendingOwner: ZERO_ETH_ADDRESS,
      operator: pin.operator,
      operatorMatches: true,
      ownerSeparationOk: true,
      paused: false,
      orderEpoch: '1',
      settlement: COW_CONTRACTS.settlement,
      vaultRelayer: COW_CONTRACTS.vaultRelayer,
      quoteToken: APYX_CONTRACTS.usdc,
      baseToken: APYX_CONTRACTS.apxUsd,
      protocolMatches: true,
      pairMatches: true,
      domainMatches: true,
      maxBuyPriceRaw: '92000000',
      minSellPriceRaw: '94000000',
      maxOrderDuration: 600,
      allowSellOrders: false,
      vaultEthWei: '123456789012345678',
      checkedAt: Date.now(),
      error: null,
    },
    pendingApproves: [],
    recentApproves: [],
    pendingVaultTxs: [],
    recentVaultTxs: [],
  };

  // 1) 仅恢复绑定（pin.operator === ''）时，后端 operatorAddress 与 pin.owner 或 pin.vaultAddress 重合须立即报冲突
  assert.equal(vaultBackendConflictReason(healthyWallet, recoveryOnlyPin), null);
  assert.match(
    vaultBackendConflictReason({ ...healthyWallet, operatorAddress: pin.owner }, recoveryOnlyPin) ?? '',
    /冷热分权冲突/,
  );
  assert.match(
    vaultBackendConflictReason({ ...healthyWallet, operatorAddress: pin.vaultAddress }, recoveryOnlyPin) ?? '',
    /冷热分权冲突/,
  );
  assert.match(
    vaultBackendConflictReason({ ...healthyWallet, vault: { ...healthyWallet.vault!, operator: pin.owner } }, recoveryOnlyPin) ?? '',
    /冷热分权冲突/,
  );

  // 2) buildVaultRejectAddresses：应急态 / liveError / 后端冲突时严禁纳入不可信后端 operatorAddress（防伪造 Owner 地址 DoS 冷钱包）
  const spoofedWallet = { ...healthyWallet, operatorAddress: pin.owner };
  const rejectOnOffline = buildVaultRejectAddresses({
    wallet: spoofedWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: true,
    onchainOperator: pin.operator,
  });
  assert.equal(rejectOnOffline.some(a => a.toLowerCase() === pin.owner.toLowerCase()), false, '应急态严禁把后端伪造的 Owner 纳入 rejectList');
  assert.deepEqual(rejectOnOffline, [pin.operator]);

  const rejectOnLiveError = buildVaultRejectAddresses({
    wallet: { ...healthyWallet, operatorAddress: fakeAttacker },
    pin,
    liveError: '502 Bad Gateway',
    offlineEmergency: false,
    onchainOperator: pin.operator,
  });
  assert.equal(rejectOnLiveError.includes(fakeAttacker), false, 'liveError 非空时严禁纳入后端 operatorAddress');
  assert.deepEqual(rejectOnLiveError, [pin.operator]);

  const rejectOnConflict = buildVaultRejectAddresses({
    wallet: spoofedWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: false,
    onchainOperator: pin.operator,
  });
  assert.equal(rejectOnConflict.some(a => a.toLowerCase() === pin.owner.toLowerCase()), false, '存在后端冲突时严禁纳入后端 operatorAddress');
  assert.deepEqual(rejectOnConflict, [pin.operator]);

  // 3) normalizeOfflineExecState：无论后端 configured=true/false，一律归一化为本机 binding 并清空 vault/onchain
  const rawState = {
    liveReady: true,
    wallet: spoofedWallet,
  } as unknown as ApyxExecStateView;
  const normalized = normalizeOfflineExecState(rawState, recoveryOnlyPin);
  assert.equal(normalized.liveReady, false);
  assert.equal(normalized.wallet.configured, true);
  assert.equal(normalized.wallet.mode, 'vault');
  assert.equal(normalized.wallet.vaultAddress, recoveryOnlyPin.vaultAddress);
  assert.equal(normalized.wallet.operatorAddress, null);
  assert.equal(normalized.wallet.expectedOwner, recoveryOnlyPin.owner);
  assert.equal(normalized.wallet.vault, null);
  assert.equal(normalized.wallet.onchain, null);

  // 4) acceptOwnership 属于恢复操作：有独立节点时后端回报 pendingOwner=0x0 或伪造地址不得阻断，且差异须标出冲突
  assert.ok(
    vaultIntentBlocker(healthyWallet, pin, { action: 'acceptOwnership', vaultAddress: pin.vaultAddress }, null),
    '无独立节点且非应急态时仍按后端状态阻断',
  );
  assert.equal(
    vaultIntentBlocker(healthyWallet, pin, { action: 'acceptOwnership', vaultAddress: pin.vaultAddress }, null, { hasIndependentProvider: true }),
    null,
    '连接浏览器钱包或独立只读 RPC 时，后端 pendingOwner=0x0 不得阻断 acceptOwnership',
  );
  assert.equal(
    vaultIntentBlocker(
      { ...healthyWallet, vault: { ...healthyWallet.vault!, pendingOwner: fakeAttacker } },
      pin,
      { action: 'acceptOwnership', vaultAddress: pin.vaultAddress },
      null,
      { hasIndependentProvider: true },
    ),
    null,
  );
  assert.match(
    vaultPendingOwnerConflictReason(healthyWallet, newOwner) ?? '',
    /后端状态冲突/,
    '独立节点实读 pendingOwner 非零而后端回报 0x0 须标出后端状态冲突',
  );
  assert.match(
    vaultPendingOwnerConflictReason({ ...healthyWallet, vault: { ...healthyWallet.vault!, pendingOwner: fakeAttacker } }, newOwner) ?? '',
    /后端状态冲突/,
    '独立节点实读 pendingOwner 与后端伪造地址不同须标出后端状态冲突',
  );
  assert.equal(vaultPendingOwnerConflictReason(healthyWallet, ZERO_ETH_ADDRESS), null);

  // 5) 静态防线核对：ApyxWalletTab 与 ApyxVaultOwnerPanel
  const walletTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxWalletTab.tsx'), 'utf8');
  const ownerPanelSrc = readFileSync(join(process.cwd(), 'web/src/ApyxVaultOwnerPanel.tsx'), 'utf8');
  assert.match(walletTabSrc, /normalizeOfflineExecState\(/);
  assert.match(walletTabSrc, /onOfflineEmergencyChange=\{setForceOfflineConsole\}/);
  assert.match(ownerPanelSrc, /buildVaultRejectAddresses\(/);
  assert.match(ownerPanelSrc, /vaultPendingOwnerConflictReason\(/);
  assert.match(ownerPanelSrc, /hasIndependentProvider:\s*Boolean\(providerRef\.current\)/);
  assert.match(ownerPanelSrc, /canToggleOffline\s*\?/);
  assert.match(ownerPanelSrc, /markSuggestOffline\(/);
  assert.match(ownerPanelSrc, /VaultIntentMismatchError/);
  assert.match(ownerPanelSrc, /vaultAddress:\s*bindingRef\.current\?\.vaultAddress\s*\?\?\s*undefined/);
  assert.equal(ownerPanelSrc.includes('latestW.vaultAddress'), false, 'savePendingBrowserTx 不得再读后端 vaultAddress');
  assert.equal(ownerPanelSrc.includes('let ethWeiForWithdraw = v?.vaultEthWei'), false, 'withdrawETH 全额不得回退到后端 vaultEthWei');
  assert.equal(ownerPanelSrc.includes('trustPending ? pendingSnap : null'), false, 'verifyWalletVault 不得传入不可信后端 pendingSnap');
});

test('R3 Round-2 前端与冷钱包安全复审回归（CoW 金库）：ownerSeparationOk/pendingOwner 冲突、独立 onchainOperator 屏蔽后端、TimeoutError 降级与 indepPendingOwner 失效', () => {
  const sampleCode = '0x600160005260206000f3';
  const pin: VaultBinding = {
    vaultAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    owner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    operator: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
    expectedCodeHash: keccak256(sampleCode).toLowerCase(),
    domainName: 'VaultCore',
    domainVersion: '1',
  };
  const recoveryOnlyPin: VaultBinding = { ...pin, operator: '' };
  const newOwner = '0xcccccccccccccccccccccccccccccccccccccccc';

  const healthyWallet: ApyxExecStateView['wallet'] = {
    configured: true,
    mode: 'vault',
    address: pin.operator,
    tradingAddress: pin.vaultAddress,
    operatorAddress: pin.operator,
    vaultAddress: pin.vaultAddress,
    expectedCodeHash: pin.expectedCodeHash,
    domainName: pin.domainName,
    domainVersion: pin.domainVersion,
    expectedOwner: pin.owner,
    approveSupported: false,
    rpcHost: 'rpc.example',
    customRpc: false,
    error: null,
    onchainError: null,
    onchain: null,
    vault: {
      vaultAddress: pin.vaultAddress,
      expectedCodeHash: pin.expectedCodeHash,
      codeHashActual: pin.expectedCodeHash,
      codeVerified: true,
      codeHashMismatch: false,
      codeMissing: false,
      stateReadUnauthorized: false,
      owner: pin.owner,
      pendingOwner: ZERO_ETH_ADDRESS,
      operator: pin.operator,
      operatorMatches: true,
      ownerSeparationOk: true,
      paused: false,
      orderEpoch: '1',
      settlement: COW_CONTRACTS.settlement,
      vaultRelayer: COW_CONTRACTS.vaultRelayer,
      quoteToken: APYX_CONTRACTS.usdc,
      baseToken: APYX_CONTRACTS.apxUsd,
      protocolMatches: true,
      pairMatches: true,
      domainMatches: true,
      maxBuyPriceRaw: '92000000',
      minSellPriceRaw: '94000000',
      maxOrderDuration: 600,
      allowSellOrders: false,
      vaultEthWei: '0',
      checkedAt: Date.now(),
      error: null,
    },
    pendingApproves: [],
    recentApproves: [],
    pendingVaultTxs: [],
    recentVaultTxs: [],
  };

  // 1) P2：vaultBackendConflictReason 须拦截 ownerSeparationOk===false 及 operator 与非零 pendingOwner 重合
  assert.equal(vaultBackendConflictReason(healthyWallet, recoveryOnlyPin), null);
  assert.match(
    vaultBackendConflictReason(
      { ...healthyWallet, vault: { ...healthyWallet.vault!, ownerSeparationOk: false } },
      recoveryOnlyPin,
    ) ?? '',
    /冷热分权冲突/,
    'v.ownerSeparationOk === false 须判冲突',
  );
  assert.match(
    vaultBackendConflictReason(
      {
        ...healthyWallet,
        operatorAddress: newOwner,
        vault: { ...healthyWallet.vault!, pendingOwner: newOwner },
      },
      recoveryOnlyPin,
    ) ?? '',
    /冷热分权冲突/,
    'wallet.operatorAddress 与非零 pendingOwner 重合须判冲突',
  );
  assert.match(
    vaultBackendConflictReason(
      {
        ...healthyWallet,
        vault: { ...healthyWallet.vault!, pendingOwner: newOwner, operator: newOwner },
      },
      recoveryOnlyPin,
    ) ?? '',
    /冷热分权冲突/,
    'v.operator 与非零 pendingOwner 重合须判冲突',
  );

  // 2) P2：buildVaultRejectAddresses 只要独立节点已核实 onchainOperator（含 0x0），即严禁纳入不可信后端 wallet.operatorAddress
  const spoofedPendingWallet: ApyxExecStateView['wallet'] = {
    ...healthyWallet,
    operatorAddress: newOwner,
    vault: { ...healthyWallet.vault!, pendingOwner: ZERO_ETH_ADDRESS },
  };
  assert.equal(
    vaultBackendConflictReason(spoofedPendingWallet, recoveryOnlyPin),
    null,
    '前提：后端谎报 pendingOwner=0x0 时静态冲突检测尚不可见',
  );
  const rejectWithOnchainOp = buildVaultRejectAddresses({
    wallet: spoofedPendingWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: false,
    onchainOperator: pin.operator,
  });
  assert.deepEqual(
    rejectWithOnchainOp,
    [pin.operator],
    '已传入独立核实的非零 onchainOperator 时必须屏蔽后端伪造的 wallet.operatorAddress',
  );
  const rejectWithZeroOnchainOp = buildVaultRejectAddresses({
    wallet: spoofedPendingWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: false,
    onchainOperator: ZERO_ETH_ADDRESS,
  });
  assert.deepEqual(
    rejectWithZeroOnchainOp,
    [],
    '已传入独立核实的零地址 onchainOperator（已撤权）时同样必须屏蔽后端伪造的 wallet.operatorAddress',
  );
  const rejectFallbackTrusted = buildVaultRejectAddresses({
    wallet: healthyWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: false,
    onchainOperator: null,
  });
  assert.deepEqual(
    rejectFallbackTrusted,
    [pin.operator],
    '未传 onchainOperator 且后端无冲突时保留 wallet.operatorAddress 兜底',
  );

  // 3) P1 / P2 静态防线核对：ApyxVaultOwnerPanel
  const ownerPanelSrc = readFileSync(join(process.cwd(), 'web/src/ApyxVaultOwnerPanel.tsx'), 'utf8');
  // P2：TimeoutError 恢复通道降级
  assert.match(ownerPanelSrc, /name === 'TimeoutError'/);
  assert.match(ownerPanelSrc, /isRecovery && \(err instanceof TypeError \|\| isTimeoutErr \|\| \(err instanceof ApiError && err\.status >= 500\)\)/);
  // P1：fetchCalldata 中 setIndepPendingOwner 必须位于 provider 与 binding 校验之后
  const fetchStart = ownerPanelSrc.indexOf('const fetchCalldata = async');
  const fetchEnd = ownerPanelSrc.indexOf('const exportPreview = async', fetchStart);
  assert.ok(fetchStart > 0 && fetchEnd > fetchStart);
  const fetchBody = ownerPanelSrc.slice(fetchStart, fetchEnd);
  const providerGuardIdx = fetchBody.indexOf('providerRef.current !== readProvider');
  const blockerGuardIdx = fetchBody.indexOf('const currentBlocker = blockerFor(body)');
  const setPendingIdx = fetchBody.indexOf('setIndepPendingOwner(');
  assert.ok(providerGuardIdx > 0 && blockerGuardIdx > 0 && setPendingIdx > 0);
  assert.ok(setPendingIdx > providerGuardIdx && setPendingIdx > blockerGuardIdx, 'fetchCalldata 须在 provider 与 blocker 复核之后再写 indepPendingOwner');
  // P1：写/失效边界全覆盖（发送后、回执后、清除只读核验、只读 RPC 切换/失败、切钱包/切号/切链、切离线态）
  const clearCount = (ownerPanelSrc.match(/setIndepPendingOwner\(null\)/g) ?? []).length;
  assert.ok(clearCount >= 10, `ApyxVaultOwnerPanel 应在全部写/失效边界调用 setIndepPendingOwner(null)，实得 ${clearCount} 处`);

  // 4) 审计 P3 同类项：CoW 金库信息展示页（ApyxWalletTab）同样优先展示本机核对绑定，外链仅绑定后指向 binding.vaultAddress，不匹配/未核对清晰提示
  const walletTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxWalletTab.tsx'), 'utf8');
  assert.match(walletTabSrc, /const displayVaultAddr = binding\?\.vaultAddress \?\? w\.vaultAddress \?\? ''/);
  assert.match(walletTabSrc, /const vaultAddrMismatch = Boolean\(binding && w\.vaultAddress && !sameAddress\(binding\.vaultAddress, w\.vaultAddress\)\)/);
  assert.match(walletTabSrc, /hasPinnedBinding && binding\?\.vaultAddress \? \(\s*<a href=\{etherscanAddressUrl\(binding\.vaultAddress\)\}/);
  assert.doesNotMatch(walletTabSrc, /etherscanAddressUrl\(\s*(?:w\.vaultAddress|displayVaultAddr)/);
  assert.match(walletTabSrc, /vaultAddrMismatch \? <span className="apyx-pill err">服务端不匹配<\/span> : !hasPinnedBinding \? <span className="apyx-pill warn">未核对<\/span> : null/);
  assert.match(walletTabSrc, /服务端回报：\{shortHex\(w\.vaultAddress, 10, 8\)\}（已拦截，以本机核对为准）/);
});

test('ApyxFeed.refreshNow 显式透传 bypassEmptyCache: true，常规 pollOnce 不穿透空池缓存', async t => {
  const captured: Array<{ bypassEmptyCache?: boolean } | undefined> = [];
  const feed = createApyxFeed({
    enableBackfill: false,
    log() {},
    fetchImpl: async () => { throw new Error('离线测试'); },
    morpho: {
      async fetchMarkets(_onchainCore, _spots, _signal, _onchainDetails, options) {
        captured.push(options);
        return { ok: true, markets: [], detail: 'Morpho API 0 池', error: null, discoveryComplete: true, discoveryError: null };
      },
    },
  });
  t.after(() => feed.close());

  await feed.pollOnce();
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.bypassEmptyCache, undefined);

  const refreshRes = await feed.refreshNow();
  assert.equal(refreshRes.refreshed, true);
  assert.equal(captured.length, 2);
  assert.equal(captured[1]?.bypassEmptyCache, true);
});

for (const cooldown of [undefined, 0]) test(cooldown === undefined
  ? '#265 默认冷却期内首次手动刷新穿透在途普通轮询，第二次明确返回未刷新'
  : '#265 关闭冷却时手动请求共享一次穿透，取消单个等待不丢已注资的非核心池', async t => {
  const marketId = '0x' + 'b'.repeat(64);
  const row = {
    chain_id: 1, market_id: marketId, collateral_token: APYX_CONTRACTS.apyUsd, loan_token: APYX_CONTRACTS.usdc,
    oracle_address: APYX_CONTRACTS.morphoApyUsdcOracle, irm_address: APYX_CONTRACTS.adaptiveCurveIrm,
    lltv_wad: '860000000000000000',
  };
  let stateReads = 0;
  const client = createApyxMorphoClient({
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/blue/markets')) {
        const all = !u.searchParams.has('listed') && !u.searchParams.has('loan_token');
        return Response.json({ data: all ? [row] : [], cursor: null });
      }
      if (u.pathname.endsWith('/state')) {
        const supply = ++stateReads === 1 ? '0' : '1000000000';
        return Response.json({ data: {
          chain_id: 1, market_id: marketId, last_accrual_timestamp: 1_775_386_000,
          total_supply_assets: supply, total_supply_shares: supply, total_borrow_assets: '0', total_borrow_shares: '0',
          fee_wad: '0', rate_at_target_per_second_wad: '2000000000',
        } });
      }
      if (u.pathname.endsWith('/price')) return Response.json({ data: { price: 1 } });
      throw new Error('unexpected path');
    },
  });
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const modes: boolean[] = [];
  const feed = createApyxFeed({
    enableBackfill: false, refreshCooldownMs: cooldown, log() {}, now: () => 1_775_386_000_000,
    fetchImpl: async () => { throw new Error('离线'); },
    morpho: { async fetchMarkets(...args) {
      modes.push(!!args[4]?.bypassEmptyCache);
      if (modes.length === 2) { start(); await resume; }
      return client.fetchMarkets(...args);
    } },
  });
  t.after(() => { release(); feed.close(); });
  assert.deepEqual((await feed.pollOnce()).morpho.markets, []);
  assert.equal(stateReads, 1);
  const ordinary = feed.pollOnce();
  await started;
  const manual = [feed.refreshNow()];
  if (cooldown === undefined) {
    const second = await feed.refreshNow();
    assert.equal(second.refreshed, false);
    assert.equal(second.cooldownRemainingMs, 10_000);
  } else {
    const stop = new AbortController();
    const cancelled = feed.refreshNow(stop.signal);
    manual.push(feed.refreshNow());
    stop.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
  }
  release();
  assert.deepEqual((await ordinary).morpho.markets, []);
  for (const refreshed of await Promise.all(manual)) {
    assert.equal(refreshed.refreshed, true);
    assert.deepEqual(refreshed.snapshot.morpho.markets.map(m => [m.marketId, m.supplyAssets]), [[marketId, 1000]]);
  }
  assert.deepEqual(modes, [false, false, true]);
  assert.equal(stateReads, 2);
});

test('#153 ApyxExecStore.mapCowOrder 只读回显最终性证明字段且不触发写库或 RPC', t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-cow-proof-'));
  const store = new ApyxExecStore(join(dir, 'apyx-exec.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const now = 1_775_386_000_000;
  const owner = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const baseOrder = (uidSuffix: string, extra: Partial<Parameters<ApyxExecStore['insertCowOrder']>[0]> = {}) => ({
    orderUid: `0x${uidSuffix.padEnd(112, '0')}`,
    binanceAccountKey: 'binance:mainnet:acct-1:standard',
    mode: 'live' as const,
    walletMode: 'vault' as const,
    vaultAddress: owner,
    signingScheme: 'eip1271' as const,
    operatorAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    vaultEpoch: '1',
    side: 'buy_apx' as const,
    baseAsset: 'apxUSD' as const,
    entryVaultRate: null,
    tierIndex: 0,
    positionId: null,
    owner,
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
    buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmountRaw: '500000000',
    buyAmountRaw: (600n * 10n ** 18n).toString(),
    executedSellRaw: '0',
    executedBuyRaw: '0',
    accountedApxRaw: '0',
    limitPriceUsd: 0.83333,
    anchorCrAtCreate: 0.91,
    discountPct: 8,
    validTo: Math.floor(now / 1000) + 180,
    status: 'open' as const,
    createdAt: now,
    updatedAt: now,
    cancelRequestedAt: null,
    error: null,
    ...extra,
  });

  // 1) 在途无证明订单
  const openUid = `0x${'11'.repeat(56)}`;
  assert.equal(store.insertCowOrder(baseOrder('11'.repeat(56), { orderUid: openUid, createdAt: now + 1 })), true);

  // 2) 2 确认预对冲但未 finalized
  const provUid = `0x${'22'.repeat(56)}`;
  const provBlockHash = `0x${'2a'.repeat(32)}`;
  assert.equal(store.insertCowOrder(baseOrder('22'.repeat(56), { orderUid: provUid, createdAt: now + 2 })), true);
  const provClaim = store.claimProvisionalBuyFill({
    orderUid: provUid,
    positionId: 'pos-prov-1',
    hedgeRatio: 0.8,
    executedSellRaw: '500000000',
    executedBuyRaw: (605n * 10n ** 18n).toString(),
    blockNumber: 24_811_595,
    blockHash: provBlockHash,
    updatedAt: now + 20,
  });
  assert.ok(provClaim);
  store.markProvisionalHedged(provUid, 'pos-prov-1', now + 30);

  // 3) 最终成交已认领
  const filledUid = `0x${'33'.repeat(56)}`;
  const filledBlockHash = `0x${'3b'.repeat(32)}`;
  const filledAnchorHash = `0x${'3c'.repeat(32)}`;
  assert.equal(store.insertCowOrder(baseOrder('33'.repeat(56), { orderUid: filledUid, createdAt: now + 3 })), true);
  const claimed = store.claimBuyFillAndOpenPosition({
    orderUid: filledUid,
    positionId: 'pos-final-1',
    hedgeRatio: 0.8,
    executedSellRaw: '500000000',
    executedBuyRaw: (610n * 10n ** 18n).toString(),
    updatedAt: now + 40,
    finalized: { hash: filledBlockHash, anchorHash: filledAnchorHash },
  });
  assert.ok(claimed);

  // 4) 最终链证实零成交归档
  const zeroUid = `0x${'44'.repeat(56)}`;
  const zeroBlockHash = `0x${'4b'.repeat(32)}`;
  const zeroAnchorHash = `0x${'4c'.repeat(32)}`;
  assert.equal(store.insertCowOrder(baseOrder('44'.repeat(56), { orderUid: zeroUid, createdAt: now + 4 })), true);
  assert.equal(store.confirmCowArchive(store.getCowOrder(zeroUid)!, 'expired', { hash: zeroBlockHash, anchorHash: zeroAnchorHash }, now + 50), true);

  // 5) 历史旧归档（无最终性证明）
  const legacyUid = `0x${'55'.repeat(56)}`;
  assert.equal(store.insertCowOrder(baseOrder('55'.repeat(56), { orderUid: legacyUid, status: 'expired', createdAt: now + 5 })), true);

  // 6) 预对冲遭链上深重组否定
  const reorgUid = `0x${'66'.repeat(56)}`;
  const reorgBlockHash = `0x${'6b'.repeat(32)}`;
  const reorgAnchorHash = `0x${'6c'.repeat(32)}`;
  assert.equal(store.insertCowOrder(baseOrder('66'.repeat(56), { orderUid: reorgUid, createdAt: now + 6 })), true);
  assert.ok(store.claimProvisionalBuyFill({
    orderUid: reorgUid,
    positionId: 'pos-reorg-1',
    hedgeRatio: 0.8,
    executedSellRaw: '500000000',
    executedBuyRaw: (602n * 10n ** 18n).toString(),
    blockNumber: 24_811_600,
    blockHash: `0x${'6a'.repeat(32)}`,
    updatedAt: now + 60,
  }));
  assert.ok(store.archiveFinalizedProvisionalNegation(
    store.getCowOrder(reorgUid)!,
    'expired',
    { hash: reorgBlockHash, anchorHash: reorgAnchorHash },
    '最终链证实该单零成交',
    now + 70,
  ));

  const read1 = store.listRecentCowOrders(20);
  const read2 = store.listRecentCowOrders(20);
  assert.deepEqual(read2, read1, '重复只读查询结果必须完全一致且不修改任何状态');
  assert.equal(read1.length, 6);

  const byUid = new Map(read1.map(o => [o.orderUid, o]));
  const oOpen = byUid.get(openUid)!;
  assert.equal(oOpen.finalizedProofVersion, null);
  assert.equal(oOpen.finalizedBlockHash, null);
  assert.equal(oOpen.finalizedAnchorHash, null);

  const oProv = byUid.get(provUid)!;
  assert.equal(oProv.provisionalState, 'provisional_hedged');
  assert.equal(oProv.provisionalBlockNumber, 24_811_595);
  assert.equal(oProv.provisionalBlockHash, provBlockHash);
  assert.equal(oProv.provisionalSellRaw, '500000000');
  assert.equal(oProv.provisionalBuyRaw, (605n * 10n ** 18n).toString());
  assert.equal(oProv.accountedApxRaw, '0');
  assert.equal(oProv.finalizedProofVersion, null);
  assert.equal(oProv.finalizedBlockHash, null);
  assert.equal(oProv.finalizedAnchorHash, null);

  const oFilled = byUid.get(filledUid)!;
  assert.equal(oFilled.finalizedProofVersion, 1);
  assert.equal(oFilled.finalizedBlockHash, filledBlockHash);
  assert.equal(oFilled.finalizedAnchorHash, filledAnchorHash);
  assert.equal(oFilled.accountedApxRaw, (610n * 10n ** 18n).toString());
  assert.equal(oFilled.positionId, 'pos-final-1');

  const oZero = byUid.get(zeroUid)!;
  assert.equal(oZero.finalizedProofVersion, 1);
  assert.equal(oZero.finalizedBlockHash, zeroBlockHash);
  assert.equal(oZero.finalizedAnchorHash, zeroAnchorHash);
  assert.equal(oZero.accountedApxRaw, '0');

  const oLegacy = byUid.get(legacyUid)!;
  assert.equal(oLegacy.finalizedProofVersion, null);
  assert.equal(oLegacy.finalizedBlockHash, null);
  assert.equal(oLegacy.finalizedAnchorHash, null);

  const oReorg = byUid.get(reorgUid)!;
  assert.equal(oReorg.provisionalState, 'reorg_reverted');
  assert.equal(oReorg.finalizedProofVersion, 1);
  assert.equal(oReorg.finalizedBlockHash, reorgBlockHash);
  assert.equal(oReorg.finalizedAnchorHash, reorgAnchorHash);
});

test('#153 buildCowOrderEvidenceView 严格区分预对冲、缺证明、最终零成交、证据冲突与最终已认领', () => {
  const mkOrder = (extra: Partial<ApyxCowOrderRecord> = {}): ApyxCowOrderRecord => ({
    orderUid: `0x${'ab'.repeat(56)}`,
    mode: 'live',
    walletMode: 'vault',
    vaultAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    signingScheme: 'eip1271',
    operatorAddress: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    vaultEpoch: '1',
    side: 'buy_apx',
    baseAsset: 'apxUSD',
    tierIndex: 0,
    positionId: null,
    owner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    sellToken: APYX_CONTRACTS.usdc.toLowerCase(),
    buyToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    sellAmountRaw: '500000000',
    buyAmountRaw: (600n * 10n ** 18n).toString(),
    executedSellRaw: '0',
    executedBuyRaw: '0',
    accountedApxRaw: '0',
    limitPriceUsd: 0.8333,
    anchorCrAtCreate: 0.91,
    discountPct: 8,
    validTo: 1_775_386_180,
    status: 'open',
    createdAt: 1_775_386_000_000,
    updatedAt: 1_775_386_000_000,
    cancelRequestedAt: null,
    rolloverState: null,
    provisionalState: null,
    provisionalBlockNumber: null,
    provisionalBlockHash: null,
    provisionalSellRaw: null,
    provisionalBuyRaw: null,
    finalizedProofVersion: null,
    finalizedBlockHash: null,
    finalizedAnchorHash: null,
    error: null,
    ...extra,
  });

  // 1) 缺证明旧归档 vs 最终链证实零成交（绝不混淆）
  const legacyExpired = buildCowOrderEvidenceView(mkOrder({ status: 'expired', rolloverState: 'natural_expired' }));
  assert.equal(legacyExpired.hasCompleteFinalizedProof, false);
  assert.equal(legacyExpired.stageTone, 'warn');
  assert.match(legacyExpired.stageLabel, /最终证明未留存/);
  assert.equal(legacyExpired.rolloverStateLabel, '临期自然到期接力');
  assert.equal(legacyExpired.finalizedProofVersion, null);
  assert.equal(legacyExpired.finalizedBlockHash, null);
  assert.equal(legacyExpired.finalizedAnchorHash, null);
  assert.equal(legacyExpired.positionId, null);

  const provedZero = buildCowOrderEvidenceView(mkOrder({
    status: 'expired',
    rolloverState: 'eoa_rollover_canceled',
    finalizedProofVersion: 1,
    finalizedBlockHash: `0x${'11'.repeat(32)}`,
    finalizedAnchorHash: `0x${'22'.repeat(32)}`,
  }));
  assert.equal(provedZero.hasCompleteFinalizedProof, true);
  assert.equal(provedZero.stageTone, 'muted');
  assert.match(provedZero.stageLabel, /最终链证实无成交/);
  assert.equal(provedZero.rolloverStateLabel, 'EOA 接力已撤旧单');
  assert.equal(provedZero.pendingClaimBaseRaw, '0');

  // 2) 2 确认预对冲（尚未最终化）：待认领差额为预对冲基础币量，且不得标为最终确认
  const provBuy = buildCowOrderEvidenceView(mkOrder({
    status: 'open',
    provisionalState: 'provisional_hedged',
    provisionalBlockNumber: 24_811_595,
    provisionalBlockHash: `0x${'aa'.repeat(32)}`,
    provisionalSellRaw: '500000000',
    provisionalBuyRaw: (605n * 10n ** 18n).toString(),
    accountedApxRaw: '0',
    positionId: 'pos-prov-buy',
  }));
  assert.equal(provBuy.hasCompleteFinalizedProof, false);
  assert.equal(provBuy.stageTone, 'warn');
  assert.match(provBuy.stageLabel, /待最终确认/);
  assert.equal(provBuy.accountedBaseRaw, '0');
  assert.equal(provBuy.pendingClaimBaseRaw, (605n * 10n ** 18n).toString());
  assert.equal(provBuy.pendingClaimSource, 'provisional');
  assert.equal(provBuy.positionId, 'pos-prov-buy');

  // 卖单预平空取 sell 侧基础币（apyUSD）
  const provSell = buildCowOrderEvidenceView(mkOrder({
    side: 'sell_apx',
    baseAsset: 'apyUSD',
    status: 'open',
    provisionalState: 'provisional_hedging',
    provisionalBlockNumber: 24_811_601,
    provisionalSellRaw: (400n * 10n ** 18n).toString(),
    provisionalBuyRaw: '560000000',
    accountedApxRaw: '0',
    positionId: 'pos-prov-sell',
  }));
  assert.equal(provSell.baseAsset, 'apyUSD');
  assert.equal(provSell.pendingClaimBaseRaw, (400n * 10n ** 18n).toString());
  assert.equal(provSell.pendingClaimSource, 'provisional');

  // 3) 证据冲突 / 待人工核对：即便含部分最终哈希也不得标为已确认
  const conflict = buildCowOrderEvidenceView(mkOrder({
    status: 'attention',
    executedSellRaw: '500000000',
    executedBuyRaw: (610n * 10n ** 18n).toString(),
    accountedApxRaw: '0',
    finalizedProofVersion: 1,
    finalizedBlockHash: `0x${'33'.repeat(32)}`,
    finalizedAnchorHash: `0x${'44'.repeat(32)}`,
    error: '链上互斥 Trade 日志',
  }));
  assert.equal(conflict.stageTone, 'err');
  assert.equal(conflict.stageLabel, '证据冲突或待人工核对');
  assert.equal(conflict.pendingClaimBaseRaw, (610n * 10n ** 18n).toString());
  assert.equal(conflict.pendingClaimSource, 'executed');

  // 账面超额认领冲突
  const overAccounted = buildCowOrderEvidenceView(mkOrder({
    status: 'filled',
    executedSellRaw: '500000000',
    executedBuyRaw: (600n * 10n ** 18n).toString(),
    accountedApxRaw: (650n * 10n ** 18n).toString(),
    finalizedProofVersion: 1,
    finalizedBlockHash: `0x${'33'.repeat(32)}`,
    finalizedAnchorHash: `0x${'44'.repeat(32)}`,
  }));
  assert.equal(overAccounted.stageTone, 'err');
  assert.equal(overAccounted.overAccountedBaseRaw, (50n * 10n ** 18n).toString());

  // 4) 重组否定（provisional_state=reorg_reverted）：待认领差额归零且明确标红
  const reorg = buildCowOrderEvidenceView(mkOrder({
    status: 'expired',
    provisionalState: 'reorg_reverted',
    provisionalBlockNumber: 24_811_600,
    provisionalSellRaw: '500000000',
    provisionalBuyRaw: (602n * 10n ** 18n).toString(),
    accountedApxRaw: '0',
    finalizedProofVersion: 1,
    finalizedBlockHash: `0x${'55'.repeat(32)}`,
    finalizedAnchorHash: `0x${'66'.repeat(32)}`,
    positionId: 'pos-reorg',
  }));
  assert.equal(reorg.stageTone, 'err');
  assert.match(reorg.stageLabel, /重组否定/);
  assert.equal(reorg.pendingClaimBaseRaw, '0');
  assert.equal(reorg.pendingClaimSource, 'none');

  // 5) 最终成交已认领
  const finalClaimed = buildCowOrderEvidenceView(mkOrder({
    status: 'filled',
    executedSellRaw: '500000000',
    executedBuyRaw: (610n * 10n ** 18n).toString(),
    accountedApxRaw: (610n * 10n ** 18n).toString(),
    provisionalState: 'finalized',
    finalizedProofVersion: 1,
    finalizedBlockHash: `0x${'77'.repeat(32)}`,
    finalizedAnchorHash: `0x${'88'.repeat(32)}`,
    positionId: 'pos-ok',
  }));
  assert.equal(finalClaimed.hasCompleteFinalizedProof, true);
  assert.equal(finalClaimed.stageTone, 'ok');
  assert.equal(finalClaimed.stageLabel, '最终成交已认领');
  assert.equal(finalClaimed.accountedBaseRaw, (610n * 10n ** 18n).toString());
  assert.equal(finalClaimed.pendingClaimBaseRaw, '0');
  assert.equal(finalClaimed.validToMs, 1_775_386_180_000);

  // 6) 缺 validTo 返回 null（UI 标「未留存」）
  assert.equal(buildCowOrderEvidenceView(mkOrder({ validTo: 0 })).validToMs, null);
});

test('#153 ApyxTradeTab 近期 CoW 订单行内展开：纯只读无写操作按钮且遵守零内联样式 CSP', () => {
  const src = readFileSync(join(process.cwd(), 'web/src/ApyxTradeTab.tsx'), 'utf8');
  const start = src.indexOf('aria-label="近期 CoW 订单流水"');
  assert.ok(start > 0, '应包含近期 CoW 订单流水区块');
  const section = src.slice(start);
  assert.match(section, /aria-expanded=\{open\}/);
  assert.match(section, /buildCowOrderEvidenceView\(o\)/);
  assert.match(section, /最终性与记账证据（只读）/);
  assert.match(section, /validTo/);
  assert.match(section, /rolloverState/);
  assert.match(section, /provisionalBlockNumber/);
  assert.match(section, /provisionalSellRaw/);
  assert.match(section, /provisionalBuyRaw/);
  assert.match(section, /finalizedProofVersion/);
  assert.match(section, /finalizedBlockHash/);
  assert.match(section, /finalizedAnchorHash/);
  assert.match(section, /accountedBaseRaw/);
  assert.match(section, /pendingClaimBaseRaw/);
  assert.match(section, /positionId/);
  assert.match(section, /未留存/);
  assert.doesNotMatch(section, /\bstyle=/, '近期 CoW 订单展开区严禁内联 style=');
  const subcardStart = section.indexOf('className="apyx-subcard"');
  assert.ok(subcardStart > 0);
  const subcard = section.slice(subcardStart);
  assert.doesNotMatch(subcard, /<button\b/, '最终性证据展开面板必须纯只读，不得含任何重试/放行/交易按钮');
});
