import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Interface } from 'ethers/abi';
import { getAddress, getCreateAddress } from 'ethers/address';
import { keccak256 } from 'ethers/crypto';
import { APYX_CONTRACTS, APYX_REFERENCE } from '../src/apyx/contracts.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { apyxHttp } from '../src/apyx/http.ts';
import { APYX_MAX_HISTORY_POINTS, APYX_SAMPLE_STEP_MS, createApyxStore } from '../src/apyx/store.ts';
import type { ApyxHistoryView, ApyxSnapshotView } from '../src/apyx/model.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { READ_CACHE, READ_VERSION } from '../src/read-view.ts';
import { DEFAULT_APYX_EXEC_CONFIG, validateApyxExecConfig } from '../src/apyx/exec-types.ts';
import type { ApyxExecStateView } from '../src/apyx/exec-engine.ts';
import { buildVaultOwnerCalldata } from '../src/apyx/wallet.ts';
import { deploymentMatches, mayBindInspectedVault, vaultIntentBlocker } from '../web/src/apyx-vault-binding.ts';
import { normalizedApyxAddress, sameApyxAddress } from '../web/src/apyx-address.ts';
import { browserDeploymentNonce, browserDeploymentTarget, deploymentDigest, encodeVaultIntent, guardIntentSummary, inspectUnscopedDeployment, operatorAddressFromKey, verifyVaultIntent, verifyWalletVault } from '../web/src/apyx-vault-intent.ts';
import { VAULT_ABI, VAULT_RUNTIME_CODE } from '../src/apyx/vault-artifact.ts';
import {
  buildOwnerCalldataRequest,
  buildQuickApproveRequest,
  buildQuickDepositRequest,
  buildQuickWithdrawRequest,
  buildSafeTxBuilderJson,
  configToDraft,
  DEFAULT_VAULT_GUARD_DRAFT,
  filterActiveVaultOrders,
  formatOwnerCalldataPayloadJson,
  generateRandomEthPrivateKey,
  guardDraftFromVaultState,
  insecurePage,
  liveStartBlocker,
  liveStartConfirmText,
  validateConfigDraft,
  validateVaultGuardDraft,
  validateVaultStageDraft,
  validateWalletSetupDraft,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS,
  vaultDeployBlocker,
  vaultDeployConfirmText,
  vaultReadyChecklist,
  vaultSetupGuardSummary,
  ZERO_ETH_ADDRESS,
  type VaultOwnerCalldataDraft,
} from '../web/src/apyx-exec-form.ts';
import { parseRoute } from '../web/src/route-parse.ts';
import {
  clearPendingBrowserTx,
  canDiscardBrowserDeployment,
  fetchBrowserTxReceiptOnce,
  readPendingBrowserTx,
  readReleasedBrowserDeployment,
  readArchivedDeployments,
  replacePendingDeployment,
  recordWalletDeploymentHash,
  sameBrowserDeployment,
  trackedDeploymentHash,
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
    protocol: { apxTotalSupply: 1, apyTotalSupply: 1, apyTotalAssetsInApx: 1, apyVaultRate: 1.47, stakedSharePct: 80, cappedCr: 0.89, cappedCrRoundId: '1', cappedCrUpdatedAt: 1, cappedCrOffHours: false, cappedCrAtCap: false, strcOracleUsd: 87, strcOracleUpdatedAt: 1, apyOfficialNavUsd: 1.3, estimatedLiveCr: 0.89, estimatedLiveBeta: 0.8 },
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

test('Vault 前端表单：Setup 校验、GuardConfig 往返与 Calldata 生成前后端对齐', () => {
  const vaultAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ownerAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
  const dummyPk = '11'.repeat(32);
  assert.equal(operatorAddressFromKey('0x' + dummyPk), opAddr);
  assert.throws(() => operatorAddressFromKey('0x' + 'ff'.repeat(32)), { message: 'Operator 代理热私钥不在有效范围内' });

  // 1) Wallet setup 校验
  const okVaultSetup = validateWalletSetupDraft({
    mode: 'vault',
    vaultAddress: vaultAddr,
    operatorPrivateKey: dummyPk,
    expectedOwner: ownerAddr,
    creationTxHash: '0x' + '33'.repeat(32),
    privateKey: '',
    rpcUrl: 'https://eth.example.com',
  });
  assert.equal(okVaultSetup.ok, true);
  if (okVaultSetup.ok && okVaultSetup.payload.mode === 'vault') {
    assert.equal(okVaultSetup.payload.operatorPrivateKey, `0x${dummyPk}`);
    assert.equal(okVaultSetup.payload.expectedOwner, ownerAddr);
  }
  const existing = { mode: 'vault' as const, vaultAddress: vaultAddr, operatorPrivateKey: dummyPk, expectedOwner: ownerAddr, privateKey: '', rpcUrl: '' };
  assert.equal(validateWalletSetupDraft(existing).ok, false);
  assert.equal(validateWalletSetupDraft({ ...existing, expectedOwner: '', legacyRecovery: true }).ok, false);
  assert.equal(validateWalletSetupDraft({ ...existing, legacyRecovery: true }).ok, true);
  assert.equal(validateWalletSetupDraft({
    mode: 'vault', vaultAddress: ZERO_ETH_ADDRESS, operatorPrivateKey: dummyPk, expectedOwner: '', privateKey: '', rpcUrl: '',
  }).ok, false);
  assert.equal(validateWalletSetupDraft({
    mode: 'vault', vaultAddress: vaultAddr, operatorPrivateKey: dummyPk, expectedOwner: vaultAddr, privateKey: '', rpcUrl: '',
  }).ok, false);
  assert.equal(validateWalletSetupDraft({
    mode: 'eoa', vaultAddress: '', operatorPrivateKey: '', expectedOwner: '', privateKey: 'bad', rpcUrl: '',
  }).ok, false);

  // 2) GuardDraft 校验、8 位精度保留与跨边护栏隔离
  const guardFromState = guardDraftFromVaultState({
    vaultAddress: vaultAddr,
    codeVerified: true,
    creationVerified: true, creationHeight: 1, legacy: false,
    codeHashMismatch: false,
    owner: ownerAddr,
    pendingOwner: ZERO_ETH_ADDRESS,
    operator: opAddr,
    operatorMatches: true,
    ownerSeparationOk: true,
    paused: false,
    orderEpoch: '2',
    minOracleCrRaw: '80123456',
    maxOracleCrRaw: '100000000',
    maxOracleStaleSec: 604800,
    ownerMaxBuyPriceRaw: '91255005',
    minBuyDiscountBps: 850,
    maxOrderDuration: 300,
    allowSellOrders: true,
    ownerMinSellPriceRaw: '94000001',
    minSellCrRatioBps: 9600,
    oracleCrRaw: '98000000',
    oracleUpdatedAtSec: 1_775_386_000,
    oracleValid: true,
    vaultEthWei: '0',
    checkedAt: 1_775_386_000_000,
    error: null,
  });
  assert.equal(guardFromState.minOracleCr, '0.80123456');
  assert.equal(guardFromState.ownerMaxBuyPrice, '0.91255005');
  assert.equal(guardFromState.ownerMinSellPrice, '0.94000001');
  assert.equal(guardFromState.allowSellOrders, true);
  assert.equal(validateVaultGuardDraft(guardFromState).ok, true);
  assert.equal(validateVaultGuardDraft({ ...DEFAULT_VAULT_GUARD_DRAFT, minOracleCr: '1.01', maxOracleCr: '1.00' }).ok, false);

  // 默认模板与开启卖单跨边隔离（ownerMinSellPrice > ownerMaxBuyPrice 且 minSellCrRatioBps > 10000 - minBuyDiscountBps）
  assert.equal(Number(DEFAULT_VAULT_GUARD_DRAFT.ownerMinSellPrice) > Number(DEFAULT_VAULT_GUARD_DRAFT.ownerMaxBuyPrice), true);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    allowSellOrders: true,
  }).ok, true);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    allowSellOrders: true,
    ownerMaxBuyPrice: '0.92',
    ownerMinSellPrice: '0.92',
  }).ok, false);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    allowSellOrders: true,
    minBuyDiscountBps: '800',
    minSellCrRatioBps: '9200',
  }).ok, false);
  assert.equal(validateVaultGuardDraft({
    ...DEFAULT_VAULT_GUARD_DRAFT,
    allowSellOrders: true,
    minSellCrRatioBps: '0',
  }).ok, true);

  // 开启卖单时的前端 GuardConfig 与后端 buildVaultOwnerCalldata 跨边校验同步一致
  const sellEnabledReq = buildOwnerCalldataRequest({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    owner: ownerAddr,
    operator: opAddr,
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
    assert.ok(reply.data.startsWith('0x'));
  }

  // 3) 全套 Owner Calldata 构造直连后端 buildVaultOwnerCalldata 验证逐字段兼容
  const baseDraft: VaultOwnerCalldataDraft = {
    action: 'deploy',
    vaultAddress: vaultAddr,
    owner: ownerAddr,
    operator: opAddr,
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
    'deploy', 'approveRelayer', 'revokeRelayerApprovals', 'setGuardConfig',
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
      assert.equal(copied.to, action === 'deploy' ? null : vaultAddr);
      assert.equal(copied.value, '0');
      assert.equal(copied.data, reply.data);
      assert.equal(copied.summary, reply.description);
    }
  }
});

test('Vault liveStartBlocker 与 liveStartConfirmText 预检与二次确认文案', () => {
  const vaultAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ownerAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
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
        codeVerified: true,
        creationVerified: true, creationHeight: 1, legacy: false,
        codeHashMismatch: false,
        owner: ownerAddr,
        pendingOwner: ZERO_ETH_ADDRESS,
        operator: opAddr,
        operatorMatches: true,
        ownerSeparationOk: true,
        paused: false,
        orderEpoch: '1',
        minOracleCrRaw: '80000000',
        maxOracleCrRaw: '100000000',
        maxOracleStaleSec: 604800,
        ownerMaxBuyPriceRaw: '82000000',
        minBuyDiscountBps: 800,
        maxOrderDuration: 600,
        allowSellOrders: false,
        ownerMinSellPriceRaw: '90000000',
        minSellCrRatioBps: 9500,
        oracleCrRaw: '90000000',
        oracleUpdatedAtSec: 1_800_000_000,
        oracleValid: true,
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
  const bound = { owner: ownerAddr, operator: opAddr, vaultAddress: vaultAddr };
  const deposit = { action: 'depositUsdc' as const, vaultAddress: vaultAddr, amount: '50.000001' };
  const full = okView.wallet;
  const revoke = { action: 'revokeRelayerApprovals' as const, vaultAddress: vaultAddr };
  assert.equal(vaultIntentBlocker(full, bound, deposit, null), null);
  assert.ok(vaultIntentBlocker(full, null, deposit, null));
  assert.ok(vaultIntentBlocker(full, bound, { ...deposit, vaultAddress: ownerAddr }, null));
  assert.ok(vaultIntentBlocker(full, bound, deposit, '状态读取失败'));
  for (const bad of [{ pendingOwner: null }, { pendingOwner: opAddr }, { operatorMatches: false },
    { creationVerified: false }, { legacy: true, codeVerified: false }, { ownerSeparationOk: false }]) {
    const degraded = { ...full, vault: { ...full.vault!, ...bad } };
    assert.ok(vaultIntentBlocker(degraded, bound, deposit, null));
    assert.ok(liveStartBlocker({ ...okView, wallet: degraded }, null));
    assert.equal(vaultIntentBlocker(degraded, bound, revoke, null), null);
  }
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
  assert.throws(() => verifyVaultIntent(localDeposit, buildVaultOwnerCalldata({ ...deposit, vaultAddress: opAddr })), /载荷/);
  assert.throws(() => verifyVaultIntent(localDeposit, buildVaultOwnerCalldata({ ...deposit, amount: '50' })), /载荷/);

  // 确认文案完整包含金库、Owner、Operator、Binance 账户与护栏摘要
  const confirm = liveStartConfirmText(okView);
  assert.match(confirm, /Vault 金库地址：0xaaaaaaaa/);
  assert.match(confirm, /冷钱包 Owner：0xbbbbbbbb/);
  assert.match(confirm, /代理 Operator：0x19e7e376/);
  assert.match(confirm, /Binance #bn-1/);
  assert.match(confirm, /链上护栏摘要：买价≤\$0\.82/);

  // 阻断条件逐项验证
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, paused: true } } }, null) ?? '', /锁定/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, codeVerified: false } } }, null) ?? '', /合约代码/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, operatorMatches: false } } }, null) ?? '', /operator/i);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, oracleValid: false } } }, null) ?? '', /预言机/);
  assert.match(liveStartBlocker({ ...okView, wallet: { ...okView.wallet, vault: { ...okView.wallet.vault!, oracleValid: null } } }, null) ?? '', /预言机/);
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

test('Apyx 一键部署向导与极简 Owner 表单纯函数：随机私钥、暂存校验、部署阻断器、快捷操作对齐后端与 Safe JSON', () => {
  // 1) 随机私钥生成：跳过全 0 与 >= secp256k1.n 的非法值，返回有效 64 位 0x 私钥
  let calls = 0;
  const pk = generateRandomEthPrivateKey(arr => {
    calls++;
    if (calls === 1) { arr.fill(0); return arr; }
    if (calls === 2) { arr.fill(0xff); return arr; }
    arr.fill(0x2a);
    return arr;
  });
  assert.equal(calls, 3);
  assert.equal(pk, `0x${'2a'.repeat(32)}`);

  // 2) 第 1 步一键部署暂存校验
  const ownerAddr = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const vaultAddr = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const opAddr = '0xcccccccccccccccccccccccccccccccccccccccc';
  assert.equal(validateVaultStageDraft({
    expectedOwner: ZERO_ETH_ADDRESS,
    operatorPrivateKey: pk,
    rpcUrl: '',
    guard: DEFAULT_VAULT_GUARD_DRAFT,
  }).ok, false);
  const validStage = validateVaultStageDraft({
    expectedOwner: ownerAddr,
    operatorPrivateKey: pk.slice(2),
    rpcUrl: 'https://eth.example.com',
    guard: DEFAULT_VAULT_GUARD_DRAFT,
  });
  assert.equal(validStage.ok, true);
  if (validStage.ok) {
    assert.equal(validStage.payload.operatorPrivateKey, pk);
    assert.equal(validStage.payload.rpcUrl, 'https://eth.example.com');
  }

  // 3) 第 2/3 步部署阻断器与确认文案
  const baseSetup = {
    setupId: '88888888-8888-4888-8888-888888888888',
    stage: 'staged' as const,
    operatorAddress: opAddr,
    expectedOwner: ownerAddr,
    guardConfig: {
      minOracleCr: '80000000', maxOracleCr: '100000000', maxOracleStaleSec: 604800,
      ownerMaxBuyPrice: '92000000', minBuyDiscountBps: 800, maxOrderDuration: 600,
      allowSellOrders: false, ownerMinSellPrice: '94000000', minSellCrRatioBps: 9500,
    },
    rpcHost: 'eth.example.com',
    customRpc: true,
    ethWei: '0',
    nonce: 0,
    estDeployGas: '4200000',
    estDeployFeeWei: '10000000000000000',
    gasEstimated: true,
    deploy: null,
    deployError: null,
    reuseConflict: false,
    rpcError: null,
    checkedAt: 1_000_000,
  };
  assert.ok(vaultDeployBlocker(baseSetup, 1_000_000, null)?.includes('0 ETH'));
  assert.equal(vaultDeployBlocker({ ...baseSetup, ethWei: '20000000000000000' }, 1_000_000, null), null);
  assert.ok(vaultDeployConfirmText({ ...baseSetup, ethWei: '20000000000000000' }).includes(ownerAddr));
  assert.ok(vaultSetupGuardSummary(baseSetup.guardConfig).includes('$0.92'));
  const deployment = { owner: ownerAddr, operator: opAddr, guardConfig: baseSetup.guardConfig };
  const digest = deploymentDigest(deployment);
  const checksummed = getAddress(opAddr);
  const invalidCase = checksummed.slice(0, 2) + checksummed.slice(2).replace(/[A-F]/, letter => letter.toLowerCase());
  assert.notEqual(checksummed, invalidCase);
  assert.equal(normalizedApyxAddress(invalidCase), null);
  assert.equal(sameApyxAddress(invalidCase, opAddr), false);
  assert.equal(sameApyxAddress(checksummed, opAddr), true);
  assert.equal(buildQuickWithdrawRequest({ vaultAddress: ownerAddr, to: invalidCase, asset: 'ETH', amount: '1', withdrawAll: false }).ok, false);
  assert.throws(() => encodeVaultIntent({ action: 'withdrawETH', vaultAddress: ownerAddr, to: invalidCase, amountWei: '1' }), /EIP-55/);
  assert.throws(() => deploymentDigest({ ...deployment, operator: invalidCase }), /EIP-55/);
  const confirmText = vaultDeployConfirmText(baseSetup, guardIntentSummary(deployment.guardConfig));
  for (const text of ['0.8', '1.0', '604800 秒', '$0.92', '800 bps', '600 秒', '禁止卖单', '$0.94', '9500 bps']) assert.ok(confirmText.includes(text), text);
  assert.equal(digest, keccak256(buildVaultOwnerCalldata({ action: 'deploy', ...deployment }).data));
  assert.notEqual(digest, deploymentDigest({ ...deployment, owner: opAddr }));
  assert.notEqual(digest, deploymentDigest({ ...deployment, operator: ownerAddr }));
  for (const [key, value] of Object.entries(deployment.guardConfig)) {
    const changed = typeof value === 'boolean' ? !value : typeof value === 'string' ? String(BigInt(value) + 1n) : value + 1;
    assert.notEqual(digest, deploymentDigest({ ...deployment, guardConfig: { ...deployment.guardConfig, [key]: changed } }), key);
  }
  assert.equal(deploymentMatches(deployment, baseSetup), true);
  assert.equal(deploymentMatches(null, baseSetup), false);
  assert.equal(deploymentMatches(deployment, { ...baseSetup, expectedOwner: opAddr }), false);
  assert.equal(deploymentMatches(deployment, { ...baseSetup, guardConfig: { ...baseSetup.guardConfig, maxOracleStaleSec: 3600 } }), false);

  const deployingSetup = {
    ...baseSetup,
    stage: 'deploying' as const,
    ethWei: '20000000000000000',
    deploy: {
      hash: `0x${'ab'.repeat(32)}`,
      nonce: 0,
      expectedVaultAddress: vaultAddr,
      gasLimit: '4200000',
      maxFeePerGas: '3000000000',
      maxPriorityFeePerGas: '1000000000',
      at: 1_000_000,
    },
  };
  assert.ok(vaultDeployBlocker(deployingSetup, 1_060_000, null)?.includes('等待主网确认'));
  assert.equal(vaultDeployBlocker(deployingSetup, 1_000_000 + VAULT_DEPLOY_REDEPLOY_AFTER_MS + 1, null), null);
  assert.ok(vaultDeployConfirmText(deployingSetup).includes('加价 25%'));

  // 4) 快捷 Owner 表单输出须与后端 buildVaultOwnerCalldata 100% 对齐，并校验 Safe Transaction Builder JSON
  const depReq = buildQuickDepositRequest(vaultAddr, '3000');
  assert.equal(depReq.ok, true);
  if (depReq.ok) {
    const depReply = buildVaultOwnerCalldata(depReq.body);
    assert.equal(depReply.to, APYX_CONTRACTS.usdc.toLowerCase());
    const safeJson = buildSafeTxBuilderJson(depReply, { createdAt: 1_800_000_000_000 });
    assert.equal(safeJson.ok, true);
    if (safeJson.ok) {
      const parsed = JSON.parse(safeJson.json) as { chainId: string; transactions: { to: string; data: string }[] };
      assert.equal(parsed.chainId, '1');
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
    const local = encodeVaultIntent(appReq.body);
    assert.equal(verifyVaultIntent(local, appReply), local);
    assert.match(local.description, /500\.000123/);
    assert.throws(() => verifyVaultIntent(local, buildVaultOwnerCalldata({ ...appReq.body, expectedAllowanceRaw: '0' })), /载荷/);
    assert.throws(() => encodeVaultIntent(appReq.body, true), /旧版/);
  }
  const zero = buildQuickApproveRequest(vaultAddr, 'apxUSD', '0.00', null);
  assert.ok(zero.ok);
  assert.equal(verifyVaultIntent(encodeVaultIntent(zero.body, true), buildVaultOwnerCalldata(zero.body, { legacy: true })).method, 'approveRelayer(address,uint256)');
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
  // Safe Transaction Builder 禁止导入 to === null 的部署交易
  const deployCall = buildVaultOwnerCalldata({ action: 'deploy', owner: ownerAddr, operator: opAddr });
  assert.equal(buildSafeTxBuilderJson(deployCall).ok, false);

  // 5) 3 步开跑前检查清单
  const checklistPartial = vaultReadyChecklist({
    available: true, mode: 'observe', status: 'stopped', sessionId: null, bootRecovered: true, bootRecoveryError: null,
    haltReason: null, cooldownUntil: null, cooldownReason: null, blockReason: null,
    config: DEFAULT_APYX_EXEC_CONFIG, configRevision: 1, configUpdatedAt: 1,
    anchor: { ok: true, anchorCr: 0.9, cappedCr: 0.9, liveEstimatedCr: 0.9, strcAdjusted: false, reason: null, strcRefPrice: 90, strcSource: 'monitor', strcDrop1mPct: 0, strcDrop5mPct: 0, curveApxSpotSell: 0.88 },
    tierPreviews: [],
    wallet: {
      configured: true, mode: 'vault', address: vaultAddr, tradingAddress: vaultAddr, operatorAddress: opAddr, vaultAddress: vaultAddr, expectedOwner: ownerAddr,
      approveSupported: false, rpcHost: 'eth.example.com', customRpc: true, error: null,
      onchain: { address: vaultAddr, chainId: 1, blockNumber: 1, blockTimestamp: 1, nonce: 1, ethWei: '10000000000000000', usdcBalanceRaw: '1000000000', apxBalanceRaw: '0', usdcAllowanceRaw: '0', apxAllowanceRaw: '0', checkedAt: 1 },
      vault: {
        vaultAddress: vaultAddr, codeVerified: true, creationVerified: true, creationHeight: 1, legacy: false, codeHashMismatch: false, owner: ownerAddr, pendingOwner: ZERO_ETH_ADDRESS, operator: opAddr,
        operatorMatches: true, ownerSeparationOk: true, paused: false, orderEpoch: '1',
        minOracleCrRaw: '80000000', maxOracleCrRaw: '100000000', maxOracleStaleSec: 604800,
        ownerMaxBuyPriceRaw: '92000000', minBuyDiscountBps: 800, maxOrderDuration: 600,
        allowSellOrders: false, ownerMinSellPriceRaw: '94000000', minSellCrRatioBps: 9500,
        oracleCrRaw: '90000000', oracleUpdatedAtSec: 1, oracleValid: true, vaultEthWei: '0', checkedAt: 1, error: null,
      },
      onchainError: null, pendingApproves: [], recentApproves: [], pendingVaultTxs: [], recentVaultTxs: [], vaultSetup: null,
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

test('浏览器签名前从钱包节点复核代码、角色、暂停状态与用户确认的旧额度', async () => {
  const pin = { vaultAddress: '0x' + 'aa'.repeat(20), owner: '0x' + 'bb'.repeat(20), operator: '0x' + 'cc'.repeat(20) };
  const abi = new Interface(VAULT_ABI);
  const approve = buildQuickApproveRequest(pin.vaultAddress, 'USDC', '100', '120000001');
  assert.ok(approve.ok);
  const deposit = { action: 'depositUsdc' as const, vaultAddress: pin.vaultAddress, amount: '10' };
  let pendingOwner = ZERO_ETH_ADDRESS;
  let paused = false, allowance = 120000001n, code: string = VAULT_RUNTIME_CODE, operator = pin.operator;
  let headTime = Math.floor(Date.now() / 1000);
  let chain = '0x1';
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      if (method === 'eth_chainId') return chain;
      if (method === 'eth_getBlockByNumber') return { number: '0x64', timestamp: '0x' + headTime.toString(16) };
      if (method === 'eth_getCode') return code;
      assert.equal(method, 'eth_call');
      if ((params![0] as { to: string }).to === pin.vaultAddress) {
        return abi.encodeFunctionResult('getVaultState', [[pin.owner, pendingOwner, operator, paused, '2', '80000000',
          '100000000', '604800', '92000000', '800', '600', false, '94000000', '9500']]);
      }
      return '0x' + allowance.toString(16).padStart(64, '0');
    },
  };
  await verifyWalletVault(provider, pin, approve.body, false, null, 90);
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 101), /创建区块/);
  headTime -= 130;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /过旧/);
  headTime += 180;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /超前/);
  headTime -= 50;
  chain = '0x2';
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /主网/);
  chain = '0x1';
  allowance--;
  await assert.rejects(verifyWalletVault(provider, pin, approve.body, false, null, 90), /额度/);
  await verifyWalletVault(provider, pin, deposit, false, null, 90);
  paused = true;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /锁定/);
  paused = false;
  pendingOwner = pin.operator;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /移交/);
  await verifyWalletVault(provider, pin, { action: 'cancelOwnershipTransfer', vaultAddress: pin.vaultAddress }, false, null, null);
  pendingOwner = ZERO_ETH_ADDRESS;
  operator = ZERO_ETH_ADDRESS;
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /Operator/);
  code = '0x';
  await assert.rejects(verifyWalletVault(provider, pin, deposit, false, null, 90), /运行代码/);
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
    sendBrowserTx(provider, { expectedFrom: opAddr, rejectFrom: opAddr, to: null, data: '0x60806040' }),
    /冷热分权拦截/,
  );
  await assert.rejects(
    sendBrowserTx(provider, { expectedFrom: opAddr, rejectFrom: [vaultAddr, `  ${opAddr}  `], to: null, data: '0x60806040' }),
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

  // 5) 合法部署（to = null）与合法调用通过
  const deploySent = await sendBrowserTx(provider, { expectedFrom: ownerAddr, rejectFrom: opAddr, to: null, data: '0x60806040' });
  assert.equal(deploySent.txHash, txHash);
  const lastSentTx = sentTxs.at(-1);
  assert.equal(lastSentTx?.from, ownerAddr);
  assert.equal('to' in (lastSentTx ?? {}), false);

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
  // 预中止 signal 早退不触发 provider.request；非主网查回执显式提示切链
  const preAborted = new AbortController();
  preAborted.abort();
  const callsBefore = receiptCalls;
  await assert.rejects(fetchBrowserTxReceiptOnce(provider, txHash, { signal: preAborted.signal }), /已取消/);
  assert.equal(receiptCalls, callsBefore, '已中止信号不得继续发 RPC 请求');
  chainHex = '0x2105';
  await assert.rejects(fetchBrowserTxReceiptOnce(provider, txHash), /切换至以太坊主网/);
  chainHex = '0x1';

  // 7) pendingBrowserTx 作用域隔离（按 operatorAddress / vaultAddress）与 30 分钟过期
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
      kind: 'deploy',
      label: '部署金库',
      from: ownerAddr,
      startedAt: Date.now(),
      operatorAddress: opAddr,
      contractAddress: vaultAddr,
      deploymentDigest: '0x' + 'dc'.repeat(32),
      retryAt: 1_900_000_000_000,
    });
    const matched = readPendingBrowserTx({ kind: 'deploy', operatorAddress: opAddr });
    assert.equal(matched?.contractAddress, vaultAddr);
    assert.equal(matched?.deploymentDigest, '0x' + 'dc'.repeat(32));
    assert.equal(matched?.retryAt, 1_900_000_000_000);
    assert.equal(readPendingBrowserTx({ kind: 'deploy', operatorAddress: ownerAddr }), null, '不同 Operator 不得串显示');
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: vaultAddr }), null, '不同类型不得串显示');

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

test('浏览器在钱包接单前锁定唯一 CREATE 地址，无哈希或早期回执不能解除同源部署预留', async () => {
  const sender = '0x' + 'ba'.repeat(20), operator = '0x' + 'ac'.repeat(20);
  const hash = '0x' + 'de'.repeat(32), input = '0x60806040', digest = keccak256(input);
  let nonce = '0x1a', chain = '0x1', receipt = { status: '0x0', contractAddress: null };
  let tx: Record<string, unknown> | null = { hash, from: sender, nonce, input, value: '0x0', to: null };
  const sent: unknown[] = [], calls: string[] = [];
  const provider: Eip1193Provider = { async request({ method, params }) {
    calls.push(method);
    if (method === 'eth_chainId') return chain;
    if (method === 'eth_accounts') return [sender];
    if (method === 'eth_getTransactionCount') { assert.deepEqual(params, [sender, 'pending']); return nonce; }
    if (method === 'eth_getTransactionByHash') return tx;
    if (method === 'eth_getTransactionReceipt') return receipt;
    if (method === 'eth_sendTransaction') { sent.push(params?.[0]); return hash; }
    throw new Error(method);
  } };
  const signal = new AbortController().signal;
  const target = await browserDeploymentNonce(provider, sender, signal);
  assert.deepEqual(target, { expectedNonce: nonce, contractAddress: getCreateAddress({ from: sender, nonce }).toLowerCase() });
  const submit = () => sendBrowserTx(provider, { expectedFrom: sender, expectedNonce: target.expectedNonce, to: null, data: input });
  nonce = '0x1b';
  await assert.rejects(submit(), /nonce 已变更/);
  assert.deepEqual(sent, []);
  nonce = '0x1a';
  await submit();
  assert.deepEqual(sent, [{ from: sender, nonce, data: input, chainId: '0x1', value: '0x0' }]);

  // 旧记录从已知原始哈希推导地址，只把最终成功/回滚交给同一条 finalized 核验入口。
  for (const status of ['0x0', '0x1']) {
    receipt = { status, contractAddress: null };
    assert.equal(await browserDeploymentTarget(provider, hash, sender, digest, signal), target.contractAddress);
  }
  assert.ok(!calls.includes('eth_getTransactionReceipt'));
  assert.equal(await browserDeploymentTarget(provider, hash, operator, digest, signal), null);
  assert.equal(await browserDeploymentTarget(provider, hash, sender, keccak256('0x00'), signal), null);
  tx = null;
  assert.equal(await browserDeploymentTarget(provider, hash, sender, digest, signal), null);
  chain = '0x2';
  await assert.rejects(browserDeploymentTarget(provider, hash, sender, digest, signal), /主网/);
  await assert.rejects(browserDeploymentNonce(provider, sender, signal), /主网/);

  const map = new Map<string, string>(), session = new Map<string, string>();
  const storage = (m: Map<string, string>) => ({ get length() { return m.size; }, key: (i: number) => [...m.keys()][i] ?? null, getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k) });
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage(map) });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage(session) });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (_key: string, use: () => void) => use() } } });
  try {
    const marker = { kind: 'deploy' as const, operatorAddress: operator, from: sender, txHash: null, label: '部署金库',
      startedAt: 1000, setupId: 'original-stage', deploymentDigest: digest, revision: 'r1', ...target };
    const scope = { kind: marker.kind, operatorAddress: operator };
    const lock = async (_key: string, write: () => void) => write();
    const reserve = () => replacePendingDeployment(operator, null, marker, lock);
    const reservations = await Promise.all([reserve(), reserve()]);
    assert.deepEqual(reservations, [true, false]);
    assert.deepEqual(readPendingBrowserTx(scope), marker);
    assert.equal(canDiscardBrowserDeployment(marker), false);
    assert.equal(canDiscardBrowserDeployment({ ...marker, txHash: hash, conflict: '待核对交易' }), false);
    assert.equal(canDiscardBrowserDeployment({ ...marker, txHash: hash, conflict: '主网最终回滚', finalizedRevert: true }), true);
    for (const attr of ['from', 'expectedNonce', 'contractAddress', 'deploymentDigest', 'operatorAddress', 'setupId'] as const) {
      assert.equal(sameBrowserDeployment(marker, { ...marker, [attr]: 'different' }), false, attr);
    }
    const retried = { ...marker, revision: 'r2' };
    assert.equal(sameBrowserDeployment(marker, retried), true);
    assert.ok(await replacePendingDeployment(operator, marker, retried, lock));
    assert.equal(await replacePendingDeployment(operator, marker, null, lock), false, '迟到的原请求不能清除后续相同 nonce 的请求');
    const original = { ...retried, candidateHash: '0x' + '31'.repeat(32), revision: 'r3', conflict: '核对中的候选' };
    assert.ok(await replacePendingDeployment(operator, retried, original, lock));
    const candidate = await recordWalletDeploymentHash(marker, hash, 'r4', lock);
    assert.ok(candidate);
    assert.equal(candidate.conflict, original.conflict);
    assert.equal(candidate.candidateHash, original.candidateHash);
    const h2 = '0x' + '45'.repeat(32), h3 = '0x' + '46'.repeat(32);
    assert.equal(await recordWalletDeploymentHash(marker, h2, 'r5', lock), null);
    assert.equal(trackedDeploymentHash(readPendingBrowserTx(scope)), candidate.candidateHash);
    assert.equal(readPendingBrowserTx(scope)?.contractAddress, target.contractAddress);
    assert.equal(readPendingBrowserTx(scope)?.txHash, hash);
    assert.equal(await reserve(), false);
    assert.equal(await replacePendingDeployment(operator, null, { ...marker, operation: 'operator' }, lock), false);
    assert.equal(await replacePendingDeployment(operator, null, { ...marker, operation: 'reset' }, lock), false);
    assert.equal(await replacePendingDeployment(operator, original, null, lock), false);
    const dispatch2 = { ...candidate, walletRequestId: 'wallet2', revision: 'r4-dispatch' };
    assert.ok(await replacePendingDeployment(operator, candidate, dispatch2, lock));
    const polled = { ...dispatch2, retryAt: 200_000, revision: 'r4-poll' };
    assert.ok(await replacePendingDeployment(operator, dispatch2, polled, lock));
    const firstRetry = await recordWalletDeploymentHash(marker, h2, 'r5', lock, 'wallet2');
    assert.equal(firstRetry?.txHash, hash);
    assert.equal(firstRetry?.candidateHash, h2);
    const manual = { ...firstRetry!, walletRequestId: undefined, revision: 'r5-manual' };
    assert.ok(await replacePendingDeployment(operator, firstRetry, manual, lock));
    assert.equal(await recordWalletDeploymentHash(marker, h3, 'late', lock, 'wallet2'), null);
    assert.equal(readPendingBrowserTx(scope)?.candidateHash, h2);
    const dispatch3 = { ...manual, walletRequestId: 'wallet3', revision: 'r5-dispatch' };
    assert.ok(await replacePendingDeployment(operator, manual, dispatch3, lock));
    const secondRetry = await recordWalletDeploymentHash(marker, h3, 'r6', lock, 'wallet3');
    assert.ok(secondRetry);
    assert.equal(secondRetry.txHash, hash);
    assert.equal(secondRetry.candidateHash, h3);
    savePendingBrowserTx(secondRetry); // 模拟较早的会话副本，另一标签页完成后不能再次恢复。
    assert.ok(await replacePendingDeployment(operator, secondRetry, null, lock));
    assert.equal(await recordWalletDeploymentHash(marker, hash, 'late', lock), null);
    assert.equal(readPendingBrowserTx(scope), null);
    const legacy = { kind: 'deploy' as const, from: sender, label: '部署金库', startedAt: 1000, operatorAddress: operator, txHash: hash };
    const legacySession = JSON.stringify(legacy), sessionKey = 'tp:apyx:pending-browser-tx:v1';
    session.set(sessionKey, legacySession);
    const enriched = { ...legacy, revision: 'checked-old', releasedLegacy: true as const, creationOwner: sender,
      contractAddress: target.contractAddress, expectedNonce: nonce, deploymentDigest: digest };
    assert.ok(await replacePendingDeployment(operator, legacy, enriched, lock));
    assert.deepEqual(readReleasedBrowserDeployment(), enriched, '无暂存重开时按旧 session 内的 Operator 重新读取已升级的共享记录');
    assert.ok(await replacePendingDeployment(operator, enriched, null, lock, true));
    session.set(sessionKey, legacySession);
    assert.equal(readPendingBrowserTx(scope), null, '离线标签持有无 digest 的旧 session 也不能复活已归档哈希');
    assert.equal(readArchivedDeployments()[0]?.txHash, hash);
    assert.ok(await reserve(), '历史不会占据同一 Operator 的 V2 交易槽位');
  } finally {
    for (const key of ['localStorage', 'sessionStorage', 'navigator'] as const) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

function releasedVaultDeploymentFixture() {
  const runtime = readFileSync(new URL('./fixtures/apyx-vault-v0.196.0-runtime.hex', import.meta.url), 'utf8').trim();
  const init = readFileSync(new URL('./fixtures/apyx-vault-v0.196.2-init-prefix.hex', import.meta.url), 'utf8').trim() + runtime.slice(2);
  const sender = '0x' + 'ab'.repeat(20), operator = '0x' + 'bc'.repeat(20), owner = '0x' + 'cd'.repeat(20);
  const input = init + new Interface(VAULT_ABI).encodeDeploy([owner, operator,
    ['80000000', '100000000', 604800, '92000000', 800, 600, false, '94000000', 9500]]).slice(2);
  return { runtime, sender, operator, owner, input };
}

test('正式 V1 的丢池交易、最终回滚与单独选取的不同 nonce 创建分别核验', async () => {
  const { runtime, sender, operator, owner, input } = releasedVaultDeploymentFixture();
  const h1 = '0x' + '21'.repeat(32), h2 = '0x' + '22'.repeat(32), blockHash = '0x' + 'ab'.repeat(32);
  let found = false, canonical = true, code = runtime;
  const provider: Eip1193Provider = { async request({ method, params }) {
    const hash = String(params?.[0]), failed = hash === h1;
    const nonce = failed ? '0x0' : '0x1', index = failed ? '0x0' : '0x1';
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionByHash') return failed && !found ? null : { hash, input, from: sender, nonce, to: null, value: '0x0',
      blockNumber: '0x10', blockHash, transactionIndex: index };
    if (method === 'eth_getTransactionReceipt') return { transactionHash: hash, from: sender, to: null, blockHash, blockNumber: '0x10',
      transactionIndex: index, status: failed ? '0x0' : '0x1', contractAddress: failed ? null : getCreateAddress({ from: sender, nonce }) };
    if (method === 'eth_getBlockByNumber') return hash === 'finalized' ? { number: '0x11', hash: '0x' + 'cd'.repeat(32), parentHash: blockHash, timestamp: '0x11' }
      : { number: '0x10', hash: blockHash, timestamp: '0x10', transactions: canonical ? [h1, h2] : [h2, h1] };
    if (method === 'eth_getCode') return code;
    throw new Error(method);
  } };
  const inspect = (hash: string) => inspectUnscopedDeployment(provider, hash, sender, new AbortController().signal);
  await assert.rejects(inspect(h1), /尚未找到/);
  found = true;
  assert.equal((await inspect(h1)).reverted, true);
  const source = await inspect(h2);
  assert.equal(source.legacy, true);
  assert.equal(source.reverted, false);
  assert.equal(source.expectedNonce, '0x1');
  assert.equal(source.contractAddress, getCreateAddress({ from: sender, nonce: 1 }).toLowerCase());
  assert.equal(source.deploymentDigest, keccak256(input));
  assert.equal(source.owner, owner);
  assert.equal(source.operator, operator);
  assert.equal(mayBindInspectedVault(null), true);
  assert.equal(mayBindInspectedVault({ operatorAddress: getAddress(operator) }), false);
  assert.equal(mayBindInspectedVault({ operatorAddress: sender }), false);
  canonical = false;
  await assert.rejects(inspect(h1), /交易位置/);
  await assert.rejects(inspect(h2), /交易位置/);
  canonical = true; code = '0x';
  await assert.rejects(inspect(h2), /运行代码/);
});

test('正式 V1 同一 sender/nonce 的两条分支只采信本次 finalized 的祖先与运行代码', async () => {
  const { sender, input, runtime } = releasedVaultDeploymentFixture();
  const nonce = '0x4', address = getCreateAddress({ from: sender, nonce });
  const a = '0x' + 'a1'.repeat(32), b = '0x' + 'b1'.repeat(32);
  type Branch = 'a' | 'b';
  const blockHash = (branch: Branch, height: number) => '0x' + (branch + height.toString(16).padStart(3, '0')).repeat(16);
  let finalized: Branch = 'a', candidate: Branch = 'b', finalHeight = 17;
  let hashReadsSupported = true, switchDuringCode = false, serveOldAncestors = false;
  const codeReads: unknown[] = [];
  const provider: Eip1193Provider = { async request({ method, params }) {
    const txHash = candidate === 'a' ? a : b, hash = blockHash(candidate, 16);
    if (method === 'eth_chainId') return '0x1';
    if (method === 'eth_getTransactionByHash') return { hash: txHash, input, from: sender, nonce, to: null, value: '0x0',
      blockNumber: '0x10', blockHash: hash, transactionIndex: '0x0' };
    if (method === 'eth_getTransactionReceipt') return { transactionHash: txHash, from: sender, to: null, blockHash: hash, blockNumber: '0x10',
      transactionIndex: '0x0', status: candidate === 'a' ? '0x1' : '0x0', contractAddress: candidate === 'a' ? address : null };
    if (method === 'eth_getBlockByNumber') {
      const height = params?.[0] === 'finalized' ? finalHeight : Number(params?.[0]);
      // 节点可返回查询交易所在的孤块及其完整交易列表；高度和列表本身不能证明最终性。
      const branch = height === 16 ? candidate : serveOldAncestors && height < 32 ? 'a' : finalized;
      return { number: '0x' + height.toString(16), hash: blockHash(branch, height), parentHash: blockHash(branch, height - 1), timestamp: '0x1', transactions: [txHash] };
    }
    if (method === 'eth_call') throw new Error('history storage unavailable');
    if (method === 'eth_getCode') {
      const tag = params?.[1];
      codeReads.push(tag);
      if (typeof tag === 'object' && !hashReadsSupported) throw Object.assign(new Error('invalid params'), { code: -32602 });
      if (typeof tag === 'string' && switchDuringCode) finalized = 'b';
      return runtime;
    }
    throw new Error(method);
  } };
  const inspect = (branch: Branch) => {
    candidate = branch;
    return inspectUnscopedDeployment(provider, branch === 'a' ? a : b, sender, new AbortController().signal);
  };
  for (const head of [17, 19]) {
    finalHeight = head;
    finalized = 'a';
    await assert.rejects(inspect('b'), /祖先哈希冲突|连续的最终父块/);
    const success = await inspect('a');
    assert.equal(success.reverted, false);
    assert.equal(success.contractAddress, address.toLowerCase());
    finalized = 'b';
    await assert.rejects(inspect('a'), /祖先哈希冲突|连续的最终父块/);
    assert.equal((await inspect('b')).reverted, true);
  }
  assert.deepEqual(codeReads, [17, 19].map(n => ({ blockHash: blockHash('a', n), requireCanonical: true })));
  finalized = 'a'; hashReadsSupported = false;
  assert.equal((await inspect('a')).reverted, false);
  assert.equal(codeReads.at(-1), '0x13', '不支持按哈希读取时使用原 finalized 的固定高度');
  switchDuringCode = true;
  await assert.rejects(inspect('a'), /最终区块哈希发生变化/);

  // 第一次核对在 A 高度 32 暂停。下次查询保留旧 A 的低位区块，却从 B 的 50 号最终头续证。
  finalized = 'a'; finalHeight = 48; hashReadsSupported = true; switchDuringCode = false;
  const readsBeforeFork = codeReads.length;
  await assert.rejects(inspect('a'), /分批核实/);
  finalized = 'b'; finalHeight = 50; serveOldAncestors = true;
  await assert.rejects(inspect('a'), /两次最终区块的祖先链冲突/);
  assert.equal(codeReads.length, readsBeforeFork, '旧锚的完整父链不能用来判定本次最终头下的原回执');
});
