// Gate 双池保证金后台缓存单测：倒数口径换算、统一/经典/CrossEx 独立槽位、CrossEx 实时复用、
// auto 403 回退、L209 权限拒绝清零与退避、未开通静默隐藏、429/5xx 保留旧值与 L207 凭据吊销即时清空。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GateMarginCandidate } from '../src/service/credential-reuse.ts';
import {
  computeGateRiskPct,
  createGateMarginCache,
  parseGateNum,
  type CrossExLiveAccountSnapshot,
} from '../src/service/gate-margin-cache.ts';

const cxCandidate = (revision = 'crossex:r1', uidHint: string | null = '10088'): GateMarginCandidate => ({
  sourceId: 'crossex',
  sourceLabel: 'CrossEx 专用 Gate API',
  apiKey: 'cx-key',
  apiSecret: 'cx-secret',
  uidHint,
  uidMasked: uidHint ? '1008…0088' : null,
  revision,
});

const assetCandidate = (revision = 'asset:gate:a1', uidHint: string | null = '10088'): GateMarginCandidate => ({
  sourceId: 'asset:gate',
  sourceLabel: '资产账本 · Gate 只读 API',
  apiKey: 'ro-key',
  apiSecret: 'ro-secret',
  uidHint,
  uidMasked: uidHint ? '1008…0088' : null,
  revision,
});

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('computeGateRiskPct 与 parseGateNum：空仓防误报、倒数换算、保守取大与上限封顶', () => {
  assert.equal(parseGateNum('123.45'), 123.45);
  assert.equal(parseGateNum(''), null);
  assert.equal(parseGateNum('NaN'), null);

  // 空仓占位值（marginUsd <= 0，哪怕 reciprocalRate 是 0 或 9999.99 或 null）必须返回 0%
  assert.equal(computeGateRiskPct(0, 10_000, 0), 0);
  assert.equal(computeGateRiskPct(0, 10_000, 9999.99), 0);
  assert.equal(computeGateRiskPct(0, 0, null), 0);
  assert.equal(computeGateRiskPct(-1, 5_000, 0), 0);

  // 有仓位但权益 <= 0 -> 100%
  assert.equal(computeGateRiskPct(500, 0, 0), 100);
  assert.equal(computeGateRiskPct(500, -20, null), 100);

  // 正常倒数换算：100 / 2.5 = 40%，直接比值 3000/10000 = 30%，保守取 max = 40%
  assert.equal(computeGateRiskPct(3_000, 10_000, 2.5), 40);
  // 直接比值更高时取直接比值：5000/10000 = 50% vs 100/2.5 = 40%
  assert.equal(computeGateRiskPct(5_000, 10_000, 2.5), 50);
  // 极端倒数 <= 0 时取 100%
  assert.equal(computeGateRiskPct(100, 10_000, 0), 100);
  // 上限封顶 999.99%
  assert.equal(computeGateRiskPct(50_000, 100, 0.001), 999.99);
  assert.equal(computeGateRiskPct(null, 10_000, 2.5), null);
});

test('双池独立采集：统一账户多币种（含 unified_mode 10 分钟缓存）与 CrossEx 独立池同时返回', async () => {
  let clock = Date.UTC(2026, 11, 18, 10, 0, 0);
  const paths: string[] = [];
  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: () => [cxCandidate()],
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/api/v4/unified/unified_mode') {
        return jsonRes({ mode: 'multi_currency' });
      }
      if (path === '/api/v4/unified/accounts') {
        return jsonRes({
          user_id: 22334455,
          total_margin_balance: '10000',
          total_available_margin: '6000',
          total_initial_margin: '2500',
          total_maintenance_margin: '800',
          total_initial_margin_rate: '4',      // 100/4 = 25%
          total_maintenance_margin_rate: '10', // 100/10 = 10% (vs direct 8% -> max 10%)
        });
      }
      if (path === '/api/v4/crossex/accounts') {
        return jsonRes({
          user_id: 22334455,
          margin_balance: '20000',
          available_margin: '15000',
          initial_margin: '4000',
          maintenance_margin: '1000',
          initial_margin_rate: '5',     // 20%
          maintenance_margin_rate: '20', // 5%
        });
      }
      return jsonRes({}, 404);
    },
  });

  await cache.refreshOnce(undefined, true);
  const snap = cache.snapshot();
  assert.equal(snap.items.length, 2);

  const regular = snap.items.find(i => i.venue === 'gate')!;
  const cx = snap.items.find(i => i.venue === 'gate-crossex')!;
  assert.equal(regular.accountMode, 'unified-multi');
  assert.equal(regular.reuseSource, 'crossex');
  assert.equal(regular.equityUsd, 10_000);
  assert.equal(regular.availableUsd, 6_000);
  assert.equal(regular.marginUsagePct, 25);
  assert.equal(regular.maintMarginRatePct, 10);
  assert.equal(regular.uidMasked, '***4455');
  assert.ok(regular.uidHash && regular.uidHash.length === 64);
  assert.equal(regular.stale, false);
  assert.equal(regular.permissionDenied, false);

  assert.equal(cx.accountMode, 'crossex');
  assert.equal(cx.equityUsd, 20_000);
  assert.equal(cx.availableUsd, 15_000);
  assert.equal(cx.marginUsagePct, 20);
  assert.equal(cx.maintMarginRatePct, 5);
  assert.equal(cx.uidHash, regular.uidHash);

  // 31 秒后再刷新：unified_mode 命中 10 分钟缓存，不再重复探测
  clock += 31_000;
  paths.length = 0;
  await cache.refreshOnce();
  assert.deepEqual(paths.sort(), ['/api/v4/crossex/accounts', '/api/v4/unified/accounts']);
});

test('经典账户与单币种回退：classic 读 futures/usdt/accounts，single_currency 合约 404 时回退 unified/accounts', async () => {
  let modeReply = 'classic';
  const cache = createGateMarginCache({
    resolveCandidates: id => (id === 'overview:gate' ? [assetCandidate(`asset:gate:${modeReply}`)] : []),
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: modeReply });
      if (path === '/api/v4/futures/usdt/accounts') {
        if (modeReply === 'classic') {
          return jsonRes({
            user: 778899,
            total: '5000',
            unrealised_pnl: '200',
            available: '4000',
            position_margin: '1000',
            order_margin: '200',
            cross_maintenance_margin: '260',
          });
        }
        return jsonRes({ label: 'USER_NOT_FOUND' }, 400);
      }
      if (path === '/api/v4/unified/accounts') {
        return jsonRes({
          user_id: 778899,
          total_margin_balance: '3000',
          total_available_margin: '3000',
          total_initial_margin: '0',
          total_maintenance_margin: '0',
        });
      }
      return jsonRes({}, 404);
    },
  });

  await cache.refreshOnce(undefined, true);
  const classic = cache.snapshot().items[0]!;
  assert.equal(classic.accountMode, 'classic');
  assert.equal(classic.source, 'asset-readonly');
  assert.equal(classic.equityUsd, 5_200);
  assert.equal(classic.initialMarginUsd, 1_200);
  assert.equal(classic.maintMarginRatePct, 5);

  // 切为 single_currency 新修订 -> 合约 USER_NOT_FOUND 时回退 unified/accounts
  modeReply = 'single_currency';
  await cache.refreshOnce(undefined, true);
  const single = cache.snapshot().items[0]!;
  assert.equal(single.accountMode, 'unified-single');
  assert.equal(single.equityUsd, 3_000);
  assert.equal(single.marginUsagePct, 0);
});

test('CrossEx 活跃内存快照共享：25 秒内跳过 HTTP 轮询，过期或 fingerprint 不一致时回退 HTTP', async () => {
  let clock = Date.UTC(2026, 11, 18, 11, 0, 0);
  let cxHttpCalls = 0;
  let liveSnap: CrossExLiveAccountSnapshot = {
    bindingFingerprint: 'fp-1',
    updatedAt: clock - 5_000,
    account: {
      uid: '90001234',
      at: clock - 5_000,
      equity: '18000',
      available: '12000',
      initialMargin: '3600',
      maintenanceMargin: '900',
      initialMarginRate: '5',
      maintenanceMarginRate: '20',
      leverage: { GATE: '1', BINANCE: '1', OKX: '1' },
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      openOrders: [],
      risks: {},
      openBlocked: null,
    },
  };

  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id => (id === 'overview:gate-crossex' ? [cxCandidate('crossex:fp-1', '90001234')] : []),
    crossExLiveAccount: () => liveSnap,
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path === '/api/v4/crossex/accounts') {
        cxHttpCalls += 1;
        return jsonRes({
          user_id: 90001234,
          margin_balance: '17500',
          available_margin: '11500',
          initial_margin: '3500',
          maintenance_margin: '875',
        });
      }
      return jsonRes({}, 404);
    },
  });

  // 1. 活跃快照新鲜 -> refreshOnce 跳过 HTTP，snapshot() 直接复用 liveAccount
  await cache.refreshOnce();
  assert.equal(cxHttpCalls, 0);
  const snap1 = cache.snapshot().items[0]!;
  assert.equal(snap1.venue, 'gate-crossex');
  assert.equal(snap1.equityUsd, 18_000);
  assert.equal(snap1.marginUsagePct, 20);
  assert.equal(snap1.stale, false);

  // 2. bindingFingerprint 不匹配（L207 凭据变更）-> 不复用旧 liveAccount，走 HTTP
  liveSnap = { ...liveSnap, bindingFingerprint: 'fp-old' };
  clock += 35_000;
  await cache.refreshOnce(undefined, true);
  assert.equal(cxHttpCalls, 1);
  const snap2 = cache.snapshot().items[0]!;
  assert.equal(snap2.equityUsd, 17_500);
});

test('auto 403 自动回退、L209 权限拒绝清零与退避、未开通 CrossEx 静默隐藏', async () => {
  let clock = Date.UTC(2026, 11, 18, 12, 0, 0);
  let failAll = false;
  let httpCalls = 0;

  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id =>
      id === 'overview:gate'
        ? [cxCandidate('crossex:c1'), assetCandidate('asset:gate:a1')]
        : [cxCandidate('crossex:c1')],
    fetchImpl: async (url, init) => {
      httpCalls += 1;
      const path = new URL(url).pathname;
      const headers = init.headers as Record<string, string>;
      const isCrossKey = headers.KEY === 'cx-key';
      if (path === '/api/v4/crossex/accounts') {
        return jsonRes({ label: 'CROSSEX_ACCOUNT_NOT_EXIST' }, 400);
      }
      if (failAll) {
        return jsonRes({ label: 'FORBIDDEN' }, 403);
      }
      if (isCrossKey) {
        return jsonRes({ label: 'INVALID_KEY' }, 401);
      }
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'portfolio' });
      if (path === '/api/v4/unified/accounts') {
        return jsonRes({
          user_id: 55667788,
          total_margin_balance: '9000',
          total_available_margin: '7000',
          total_initial_margin: '1800',
          total_maintenance_margin: '450',
        });
      }
      return jsonRes({}, 404);
    },
  });

  // 1. gate 主候选 401 -> 自动回退至 asset:gate 成功；gate-crossex 未开通 -> 静默隐藏
  await cache.refreshOnce(undefined, true);
  const snap1 = cache.snapshot();
  assert.equal(snap1.items.length, 1);
  assert.equal(snap1.items[0]!.venue, 'gate');
  assert.equal(snap1.items[0]!.reuseSource, 'asset:gate');
  assert.equal(snap1.items[0]!.accountMode, 'unified-portfolio');
  assert.equal(snap1.items[0]!.equityUsd, 9_000);

  // 2. 全部候选变为 403（L209）-> 立即清零所有数值字段，绝不残留 9000 旧读数，并退避 120s
  failAll = true;
  clock += 31_000;
  await cache.refreshOnce(undefined, true);
  const denied = cache.snapshot().items[0]!;
  assert.equal(denied.permissionDenied, true);
  assert.equal(denied.stale, false);
  assert.equal(denied.equityUsd, null);
  assert.equal(denied.availableUsd, null);
  assert.equal(denied.initialMarginUsd, null);
  assert.equal(denied.maintMarginUsd, null);
  assert.equal(denied.marginUsagePct, null);
  assert.equal(denied.maintMarginRatePct, null);
  assert.ok(denied.error && denied.error.includes('权限'));

  // 60 秒内退避，不再触发非 force 刷新
  const callsBefore = httpCalls;
  clock += 60_000;
  await cache.refreshOnce();
  assert.equal(httpCalls, callsBefore);
});

test('429/5xx 保留旧值与 stale 标记，L207 凭据移除/更换时同步清空旧槽位', async () => {
  let clock = Date.UTC(2026, 11, 18, 13, 0, 0);
  let candidates: GateMarginCandidate[] = [cxCandidate('crossex:v1')];
  let transientFail = false;
  let calls = 0;

  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id => (id === 'overview:gate' ? candidates : []),
    fetchImpl: async url => {
      calls += 1;
      const path = new URL(url).pathname;
      if (transientFail) return jsonRes({ label: 'TOO_MANY_REQUESTS' }, 429);
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'multi_currency' });
      if (path === '/api/v4/unified/accounts') {
        return jsonRes({
          user_id: 11223344,
          total_margin_balance: '12000',
          total_available_margin: '9000',
          total_initial_margin: '2400',
          total_maintenance_margin: '600',
        });
      }
      return jsonRes({}, 404);
    },
  });

  await cache.refreshOnce(undefined, true);
  assert.equal(cache.snapshot().items[0]?.equityUsd, 12_000);

  // 触发 429：保留上次同版本有效数值并附带错误，60s 内退避
  transientFail = true;
  clock += 31_000;
  await cache.refreshOnce();
  const after429 = cache.snapshot().items[0]!;
  assert.equal(after429.equityUsd, 12_000);
  assert.equal(after429.permissionDenied, false);
  assert.equal(after429.stale, false);
  assert.ok(after429.error?.includes('限流'));

  const callsAfter1stFail = calls;
  clock += 40_000; // 距失败 40s < 60s 退避
  await cache.refreshOnce();
  assert.equal(calls, callsAfter1stFail);

  // 距首次成功超过 90s -> 标 stale: true
  clock += 60_000;
  const staleItem = cache.snapshot().items[0]!;
  assert.equal(staleItem.stale, true);

  // L207：凭据切换为新修订号 -> snapshot() 同步清空旧槽位，绝不继续返回旧账号 12000
  candidates = [cxCandidate('crossex:v2')];
  cache.beginStop(); // 防止冷启动异步拉取干扰同步断言
  assert.deepEqual(cache.snapshot().items, []);

  // 凭据完全清空 -> 返回空数组
  candidates = [];
  assert.deepEqual(cache.snapshot().items, []);
});

test('L207 并发在途竞态与单飞去重：在途请求完成前若凭据被吊销，绝不写回旧凭据结果', async () => {
  let candidates: GateMarginCandidate[] = [cxCandidate('crossex:inflight-1')];
  let fetchCount = 0;
  let releaseFetch!: () => void;
  const gatePromise = new Promise<void>(resolve => { releaseFetch = resolve; });

  const cache = createGateMarginCache({
    resolveCandidates: id => (id === 'overview:gate' ? candidates : []),
    fetchImpl: async url => {
      fetchCount += 1;
      const path = new URL(url).pathname;
      if (path === '/api/v4/unified/unified_mode') {
        await gatePromise;
        return jsonRes({ mode: 'multi_currency' });
      }
      return jsonRes({
        user_id: 99990001,
        total_margin_balance: '8888',
        total_available_margin: '8888',
        total_initial_margin: '0',
        total_maintenance_margin: '0',
      });
    },
  });

  // 并发两次刷新应命中单飞锁
  const p1 = cache.refreshOnce(undefined, true);
  const p2 = cache.refreshOnce(undefined, true);
  // 在途期间撤销凭据
  candidates = [];
  releaseFetch();
  await Promise.all([p1, p2]);

  assert.equal(fetchCount, 2); // 1 次 unified_mode + 1 次 unified/accounts（单飞未发两套）
  assert.deepEqual(cache.snapshot().items, []);
});
