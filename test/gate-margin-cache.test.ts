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

test('BE-P1-1：gate-crossex 遭遇 L209 权限拒绝后，旧 CrossEx 实时快照不得覆盖清零态，仅严格更新的快照可恢复', async () => {
  let clock = Date.UTC(2026, 11, 18, 16, 0, 0);
  let liveSnap: CrossExLiveAccountSnapshot = {
    bindingFingerprint: 'fp-deny',
    updatedAt: clock - 2_000,
    account: {
      uid: '77665544',
      at: clock - 2_000,
      equity: '25000',
      available: '20000',
      initialMargin: '5000',
      maintenanceMargin: '1250',
      initialMarginRate: '5',
      maintenanceMarginRate: '20',
      leverage: { GATE: '1', BINANCE: '1', OKX: '1' },
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      openOrders: [],
      risks: {},
      openBlocked: null,
    },
  };
  let httpCalls = 0;

  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id => (id === 'overview:gate-crossex' ? [cxCandidate('crossex:fp-deny', '77665544')] : []),
    crossExLiveAccount: () => liveSnap,
    fetchImpl: async () => {
      httpCalls += 1;
      return jsonRes({ label: 'FORBIDDEN' }, 403);
    },
  });

  // 1. 先强制 HTTP 刷新拿到 403 权限拒绝（slot.updatedAt = clock）
  await cache.refreshOnce(undefined, true);
  assert.equal(httpCalls, 1);
  const denied1 = cache.snapshot().items[0]!;
  assert.equal(denied1.permissionDenied, true, '旧 liveSnap（updatedAt < 拒绝时间）绝不得覆盖 L209 清零态');
  assert.equal(denied1.equityUsd, null);
  assert.equal(denied1.maintMarginRatePct, null);

  // 2. 即使把 liveSnap.updatedAt 拉到与 slot.updatedAt 相等，也仍不允许覆写拒绝态
  liveSnap = { ...liveSnap, updatedAt: clock };
  assert.equal(cache.snapshot().items[0]!.permissionDenied, true);
  assert.equal(cache.snapshot().items[0]!.equityUsd, null);

  // 3. 只有 CrossEx 在拒绝之后（updatedAt > slot.updatedAt）重新成功拉回新快照时，才允许恢复数值
  clock += 5_000;
  liveSnap = { ...liveSnap, updatedAt: clock - 1_000 };
  const recovered = cache.snapshot().items[0]!;
  assert.equal(recovered.permissionDenied, false);
  assert.equal(recovered.equityUsd, 25_000);
});

test('BE-P1-2：auto 主候选 403 且回退候选 429 瞬态故障时，绝不得保留原主候选旧数值', async () => {
  let clock = Date.UTC(2026, 11, 18, 17, 0, 0);
  let phase: 'ok' | 'primary_denied_fallback_429' = 'ok';

  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id =>
      id === 'overview:gate' ? [cxCandidate('crossex:p1'), assetCandidate('asset:gate:f1')] : [],
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const key = (init.headers as Record<string, string>).KEY;
      if (phase === 'primary_denied_fallback_429') {
        if (key === 'cx-key') return jsonRes({ label: 'INVALID_KEY' }, 401);
        return jsonRes({ label: 'TOO_MANY_REQUESTS' }, 429);
      }
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'multi_currency' });
      return jsonRes({
        user_id: 33445566,
        total_margin_balance: '14000',
        total_available_margin: '10000',
        total_initial_margin: '2800',
        total_maintenance_margin: '700',
      });
    },
  });

  await cache.refreshOnce(undefined, true);
  assert.equal(cache.snapshot().items[0]!.equityUsd, 14_000);
  assert.equal(cache.snapshot().items[0]!.reuseSource, 'crossex');

  phase = 'primary_denied_fallback_429';
  clock += 31_000;
  await cache.refreshOnce(undefined, true);
  const item = cache.snapshot().items[0]!;
  assert.equal(item.permissionDenied, true);
  assert.equal(item.equityUsd, null, '已被吊销的主候选旧数值 14000 绝不得借回退候选的 429 残留');
  assert.equal(item.availableUsd, null);
  assert.equal(item.marginUsagePct, null);
  assert.equal(item.maintMarginRatePct, null);
  assert.ok(item.error?.includes('凭据无效') && item.error?.includes('限流'));
});

test('BE-P1-3：single_currency 合约 400 USER_NOT_FOUND 后回退 /unified/accounts 遇 403 须触发 L209 并允许 auto 回退', async () => {
  const clock = Date.UTC(2026, 11, 18, 18, 0, 0);
  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id =>
      id === 'overview:gate' ? [cxCandidate('crossex:sc1'), assetCandidate('asset:gate:sc2')] : [],
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const key = (init.headers as Record<string, string>).KEY;
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'single_currency' });
      if (path === '/api/v4/futures/usdt/accounts') return jsonRes({ label: 'USER_NOT_FOUND' }, 400);
      if (path === '/api/v4/unified/accounts') {
        if (key === 'cx-key') return jsonRes({ label: 'FORBIDDEN' }, 403);
        return jsonRes({
          user_id: 66778899,
          total_margin_balance: '4200',
          total_available_margin: '4200',
          total_initial_margin: '0',
          total_maintenance_margin: '0',
        });
      }
      return jsonRes({}, 404);
    },
  });

  await cache.refreshOnce(undefined, true);
  const item = cache.snapshot().items[0]!;
  assert.equal(item.reuseSource, 'asset:gate', '主候选回退 /unified/accounts 遇 403 须触发 GateAccessDeniedError 并自动切至次候选');
  assert.equal(item.equityUsd, 4_200);
  assert.equal(item.permissionDenied, false);
});

test('BE-P1-4：scheduleRefresh 切至新有效凭据时中断旧单飞并递增 epoch，旧慢请求返回或失败绝不覆盖新槽位与退避', async () => {
  let clock = Date.UTC(2026, 11, 18, 19, 0, 0);
  let candidates: GateMarginCandidate[] = [cxCandidate('crossex:epoch-A', '11112222')];
  let releaseOld!: () => void;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  let oldAborted = false;
  let bCalls = 0;

  const cache = createGateMarginCache({
    now: () => clock,
    resolveCandidates: id => (id === 'overview:gate' ? candidates : []),
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const key = (init.headers as Record<string, string>).KEY;
      if (key === 'cx-key') {
        init.signal?.addEventListener('abort', () => { oldAborted = true; }, { once: true });
        await oldGate;
        // 即使旧请求最终抛 500 瞬态错误，也不得污染新 epoch 的槽位与退避计时
        return jsonRes({ label: 'SERVER_ERROR' }, 500);
      }
      bCalls += 1;
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'multi_currency' });
      return jsonRes({
        user_id: 88990011,
        total_margin_balance: String(33_000 + bCalls * 100),
        total_available_margin: '28000',
        total_initial_margin: '6600',
        total_maintenance_margin: '1650',
      });
    },
  });

  const slowOld = cache.refreshOnce(undefined, true);
  // 切换至另一个有效凭据（asset:gate）并调用 scheduleRefresh()
  candidates = [assetCandidate('asset:gate:epoch-B', '88990011')];
  cache.scheduleRefresh();
  assert.equal(oldAborted, true, 'scheduleRefresh 应中止旧在途请求');

  // 新刷新不得被旧单飞锁阻塞，立刻采集到 B 的数值
  await cache.refreshOnce(undefined, true);
  const callsAfterFirstB = bCalls;
  const afterNew = cache.snapshot().items[0]!;
  assert.equal(afterNew.reuseSource, 'asset:gate');
  assert.equal(afterNew.equityUsd, 33_000 + callsAfterFirstB * 100);
  assert.equal(afterNew.error, null);

  // 释放旧请求使其返回 500：新槽位数据与错误状态必须纹丝不动
  releaseOld();
  await slowOld;
  const finalItem = cache.snapshot().items[0]!;
  assert.equal(finalItem.reuseSource, 'asset:gate');
  assert.equal(finalItem.equityUsd, 33_000 + callsAfterFirstB * 100);
  assert.equal(finalItem.error, null);

  // 且旧失败未将 nextDueAt 推到 60s 退避：31s 后正常非 force 刷新必须真实发起新请求并刷新时间戳与数值
  clock += 31_000;
  await cache.refreshOnce();
  assert.ok(bCalls > callsAfterFirstB, '旧失败不得把 B 的 nextDueAt 推到 60s 退避，31s 后必须再次请求');
  const refreshedItem = cache.snapshot().items[0]!;
  assert.equal(refreshedItem.updatedAt, clock);
  assert.equal(refreshedItem.equityUsd, 33_000 + bCalls * 100);
});

test('R2-P1-1：L209 拒权三路加固（冷启动 403+429 阻断旧 liveSnap、连续两轮 401+429 保拒权、拒权后遇 500 不清拒权且 auto 尝试备选）', async () => {
  // 场景 1：gate-crossex 冷启动 auto [crossex, asset:gate]，已有旧 liveSnap(t0)，t0+26s 刷新时 crossex 403 + asset:gate 429
  let clock1 = Date.UTC(2026, 11, 18, 20, 0, 0);
  const oldLiveAt = clock1;
  const liveSnap: CrossExLiveAccountSnapshot = {
    bindingFingerprint: 'fp-cold',
    updatedAt: oldLiveAt,
    account: {
      uid: '55443322',
      at: oldLiveAt,
      equity: '45000',
      available: '40000',
      initialMargin: '5000',
      maintenanceMargin: '1250',
      initialMarginRate: '9',
      maintenanceMarginRate: '36',
      leverage: { GATE: '1', BINANCE: '1', OKX: '1' },
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      openOrders: [],
      risks: {},
      openBlocked: null,
    },
  };
  const cache1 = createGateMarginCache({
    now: () => clock1,
    resolveCandidates: id =>
      id === 'overview:gate-crossex' ? [cxCandidate('crossex:fp-cold', '55443322'), assetCandidate('asset:gate:cold-fb', '55443322')] : [],
    crossExLiveAccount: () => liveSnap,
    fetchImpl: async (_url, init) => {
      const key = (init.headers as Record<string, string>).KEY;
      if (key === 'cx-key') return jsonRes({ label: 'FORBIDDEN' }, 403);
      return jsonRes({ label: 'TOO_MANY_REQUESTS' }, 429);
    },
  });

  clock1 += 26_000; // >= CROSSEX_LIVE_SKIP_MS(25s) 且 <= staleMs(90s)
  await cache1.refreshOnce();
  const coldDenied = cache1.snapshot().items[0]!;
  assert.equal(coldDenied.permissionDenied, true, '冷启动 403+429 必须立即落为 permissionDenied 并阻断旧 liveSnap 覆写');
  assert.equal(coldDenied.equityUsd, null);
  assert.equal(coldDenied.updatedAt, clock1);
  assert.ok(coldDenied.error?.includes('权限') && coldDenied.error?.includes('限流'));

  // 场景 2：连续两轮 401 + 429 不得在第二轮清掉 permissionDenied 或抹掉 401 诊断
  let clock2 = Date.UTC(2026, 11, 18, 21, 0, 0);
  const cache2 = createGateMarginCache({
    now: () => clock2,
    resolveCandidates: id =>
      id === 'overview:gate' ? [cxCandidate('crossex:r2-a'), assetCandidate('asset:gate:r2-b')] : [],
    fetchImpl: async (_url, init) => {
      const key = (init.headers as Record<string, string>).KEY;
      if (key === 'cx-key') return jsonRes({ label: 'INVALID_KEY' }, 401);
      return jsonRes({ label: 'TOO_MANY_REQUESTS' }, 429);
    },
  });
  await cache2.refreshOnce(undefined, true);
  clock2 += 65_000;
  await cache2.refreshOnce();
  const round2 = cache2.snapshot().items[0]!;
  assert.equal(round2.permissionDenied, true, '连续两轮 401+429 后第二轮仍须维持 permissionDenied: true');
  assert.equal(round2.equityUsd, null);
  assert.ok(round2.error?.includes('凭据无效') && round2.error?.includes('限流'));

  // 场景 3：既有 permissionDenied 后主源遇 500 瞬态故障 -> 不清除 permissionDenied、不丢失原拒权时间戳，且 auto 会尝试备选源
  let clock3 = Date.UTC(2026, 11, 18, 22, 0, 0);
  let mode3: 'all_deny' | 'primary_500_fb_500' | 'primary_500_fb_ok' = 'all_deny';
  let fbTried = 0;
  const cache3 = createGateMarginCache({
    now: () => clock3,
    resolveCandidates: id =>
      id === 'overview:gate' ? [cxCandidate('crossex:r3-a'), assetCandidate('asset:gate:r3-b')] : [],
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const key = (init.headers as Record<string, string>).KEY;
      if (mode3 === 'all_deny') return jsonRes({ label: 'FORBIDDEN' }, 403);
      if (key === 'cx-key') return jsonRes({ label: 'SERVER_ERROR' }, 500);
      fbTried += 1;
      if (mode3 === 'primary_500_fb_500') return jsonRes({ label: 'SERVER_ERROR' }, 500);
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'multi_currency' });
      return jsonRes({
        user_id: 44556677,
        total_margin_balance: '19000',
        total_available_margin: '15000',
        total_initial_margin: '3800',
        total_maintenance_margin: '950',
      });
    },
  });
  await cache3.refreshOnce(undefined, true);
  const deniedAt = clock3;
  assert.equal(cache3.snapshot().items[0]!.permissionDenied, true);

  mode3 = 'primary_500_fb_500';
  clock3 += 125_000;
  await cache3.refreshOnce();
  assert.ok(fbTried >= 1, '拒权后遇 500 不可提前 break，auto 必须尝试备选源');
  const stillDenied = cache3.snapshot().items[0]!;
  assert.equal(stillDenied.permissionDenied, true, '既有拒权态遇 500 瞬态故障不得翻回 false');
  assert.equal(stillDenied.updatedAt, deniedAt, '既有拒权态遇瞬态故障须保留原拒权时间戳');
  assert.equal(stillDenied.equityUsd, null);
  assert.ok(stillDenied.error?.includes('权限') && stillDenied.error?.includes('重试暂遇异常'));

  // 备选源恢复 200 后可正常恢复有效保证金数值
  mode3 = 'primary_500_fb_ok';
  clock3 += 125_000;
  await cache3.refreshOnce();
  const healed = cache3.snapshot().items[0]!;
  assert.equal(healed.permissionDenied, false);
  assert.equal(healed.reuseSource, 'asset:gate');
  assert.equal(healed.equityUsd, 19_000);
});

test('审计回归[#51 P1-5, P2-3 & #77 P1-2]：主源403不被备源404吞成未开通、经典逐仓防零值遮蔽、startedAt锚定与live恢复复位', async () => {
  // 1. #51 P1-5：overview:gate-crossex 主源 crossex 返回 403，备源 asset:gate 返回 404/未开通 -> 必须暴露 permissionDenied，不得静默隐藏
  let clock1 = Date.UTC(2026, 11, 18, 23, 0, 0);
  const cache1 = createGateMarginCache({
    now: () => clock1,
    resolveCandidates: id =>
      id === 'overview:gate-crossex' ? [cxCandidate('crossex:p15-a'), assetCandidate('asset:gate:p15-b')] : [],
    fetchImpl: async (_url, init) => {
      const key = (init.headers as Record<string, string>).KEY;
      if (key === 'cx-key') return jsonRes({ label: 'FORBIDDEN' }, 403);
      return jsonRes({ label: 'CROSSEX_ACCOUNT_NOT_EXIST' }, 404);
    },
  });
  await cache1.refreshOnce(undefined, true);
  const items1 = cache1.snapshot().items;
  assert.equal(items1.length, 1, '主源 403 绝不得被备源 404 吞成未开通静默隐藏');
  assert.equal(items1[0]!.permissionDenied, true);
  assert.equal(items1[0]!.equityUsd, null);

  // 2. #77 P1-2：Gate 经典逐仓 cross_initial_margin:"0"/cross_maintenance_margin:"0" 不得遮蔽 position_margin，总权益优先 total+upnl
  let clock2 = Date.UTC(2026, 11, 18, 23, 10, 0);
  let includeIsoMaint = false;
  const cache2 = createGateMarginCache({
    now: () => clock2,
    resolveCandidates: id => (id === 'overview:gate' ? [assetCandidate('asset:gate:iso-1')] : []),
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      if (path === '/api/v4/unified/unified_mode') return jsonRes({ mode: 'classic' });
      if (path === '/api/v4/futures/usdt/accounts') {
        // 模拟慢网络请求（L049：updatedAt 必须锚定发起时刻而非完成时刻）
        clock2 += 6_000;
        return jsonRes({
          user: 123456,
          total: '1000',
          unrealised_pnl: '-50',
          available: '50',
          cross_margin_balance: '50',
          cross_initial_margin: '0',
          cross_maintenance_margin: '0',
          position_margin: '900',
          order_margin: '0',
          ...(includeIsoMaint ? { maintenance_margin: '450' } : {}),
        });
      }
      return jsonRes({}, 404);
    },
  });
  const startedAt = clock2;
  await cache2.refreshOnce(undefined, true);
  const iso1 = cache2.snapshot().items[0]!;
  assert.equal(iso1.accountMode, 'classic');
  assert.equal(iso1.equityUsd, 950, '经典逐仓总权益优先 total+unrealised_pnl，不被 cross_margin_balance=50 遮蔽');
  assert.equal(iso1.initialMarginUsd, 900, '占用取 Math.max(cross_initial_margin, position_margin+order_margin)');
  assert.equal(iso1.marginUsagePct, 94.74, '高占用逐仓不得误报 0%');
  assert.equal(iso1.maintMarginUsd, null, '纯逐仓且缺独立维持保证金字段时诚实为 null 而非 0%');
  assert.equal(iso1.maintMarginRatePct, null);
  assert.equal(iso1.updatedAt, startedAt, 'L049：慢请求 updatedAt 须锚定采样发起时刻');

  includeIsoMaint = true;
  clock2 += 35_000;
  await cache2.refreshOnce(undefined, true);
  const iso2 = cache2.snapshot().items[0]!;
  assert.equal(iso2.maintMarginUsd, 450);
  assert.equal(iso2.maintMarginRatePct, 47.37);

  // 3. #51 P2-3：gate-crossex 遭 403 后，严格更新的 liveItem 恢复须同步复位 slot.permissionDenied，随后 liveItem 消失时不回闪旧 403
  let clock3 = Date.UTC(2026, 11, 18, 23, 20, 0);
  let liveSnap: CrossExLiveAccountSnapshot | null = null;
  const cache3 = createGateMarginCache({
    now: () => clock3,
    resolveCandidates: id => (id === 'overview:gate-crossex' ? [cxCandidate('crossex:fp-heal', '66554433')] : []),
    crossExLiveAccount: () => liveSnap,
    fetchImpl: async () => jsonRes({ label: 'FORBIDDEN' }, 403),
  });
  await cache3.refreshOnce(undefined, true);
  assert.equal(cache3.snapshot().items[0]!.permissionDenied, true);

  clock3 += 5_000;
  liveSnap = {
    bindingFingerprint: 'fp-heal',
    updatedAt: clock3 - 1_000,
    account: {
      uid: '66554433',
      at: clock3 - 1_000,
      equity: '30000',
      available: '25000',
      initialMargin: '3000',
      maintenanceMargin: '600',
      initialMarginRate: '10',
      maintenanceMarginRate: '50',
      leverage: { GATE: '1', BINANCE: '1', OKX: '1' },
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      openOrders: [],
      risks: {},
      openBlocked: null,
    },
  };
  const healedSnap = cache3.snapshot().items[0]!;
  assert.equal(healedSnap.permissionDenied, false);
  assert.equal(healedSnap.equityUsd, 30_000);

  // liveSnap 随后切回 null（例如 CrossEx 停止实时轮询）时，不得回闪旧 permissionDenied: true
  liveSnap = null;
  cache3.beginStop();
  const afterLiveGone = cache3.snapshot().items[0]!;
  assert.equal(afterLiveGone.permissionDenied, false, 'liveItem 有效恢复后须已复位槽位旧拒权态');
  assert.equal(afterLiveGone.equityUsd, 30_000);
});
