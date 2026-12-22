// 跨所保证金率自动减仓 Guardian 单测（docs/dexspread.md 第 67.2 节）：
// 覆盖 usagePct 计算与限幅、xyz/entropy 同址去重与独立分离、>= triggerPct 拦新开仓 + 选最大名义 open 切片 reduceOnly 减仓、
// L091 减仓前强制重读快照与过期/失败 fail-closed 不盲平仓、<= recoverPct 滞回恢复、L084 独立于 revertMinNetBps、L206 定时器清理及 engine 端到端。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { addressOf } from '../src/aster/eip712.ts';
import { READ_TOKEN_MAX_BYTES, readTokenAllows } from '../src/read-token.ts';
import { DEFAULT_ARB_CONFIG, readArbConfig } from '../src/varlighter/arb-adaptive.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_EXEC_KEY, LIVE_SETTINGS_KEY, type LivePosition } from '../src/varlighter/live.ts';
import { createLiveKeysStore, accountHashOf, type LiveKeys } from '../src/varlighter/livekeys.ts';
import {
  computeMarginUsagePct,
  createMarginGuardian,
  pickGuardianUnwindClip,
  resolveGuardianPools,
  startMarginGuardianTimer,
} from '../src/varlighter/margin-guardian.ts';
import { hyperliquidCoinOf, isHyperliquidVenue, pairKey, type LiveVenue, type MarketSpec } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { ARB_CONFIG_KEY } from '../src/varlighter/arb-adaptive.ts';
import { agentResponse } from './fixtures/dex-agent.ts';

const T0 = Date.parse('2026-12-01T15:00:00Z');
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';
const XYZ_ADDR = '0x3333333333333333333333333333333333333333';
const AGENT_PK = '0x' + '22'.repeat(32);

function makePos(id: string, symbol: string, aVenue: LiveVenue, bVenue: LiveVenue, notionalUsd: number, openedAt = T0, state: LivePosition['state'] = 'open'): LivePosition {
  const [rawA, rawB] = symbol.split('|');
  const aSym = rawA?.split(':')[1] ?? 'NVDA';
  const bSym = rawB?.split(':')[1] ?? aSym;
  return {
    id,
    symbol,
    direction: 'a_rich',
    ratio: 1,
    state,
    step: 'settle',
    openedAt,
    updatedAt: openedAt,
    closedAt: null,
    a: { venue: aVenue, accountHash: 'ah', symbol: aSym, side: 'sell', qty: notionalUsd / 100, entryQuote: notionalUsd, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
    b: { venue: bVenue, accountHash: 'bh', symbol: bSym, side: 'buy', qty: notionalUsd / 100, entryQuote: notionalUsd, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
    plan: { qty: notionalUsd / 100, limit: 100 },
    pending: null,
    tries: 0,
    retryAt: 0,
    closeReason: null,
    singleLeg: false,
    netUsd: null,
    note: '',
    strategy: { settingsRevision: 1, entrySpread: 15, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.2, bFeeBps: 0.2, estimated: false, arb: true, notionalUsd },
  };
}

test('Margin Guardian 纯函数：使用率口径、unified/separate 池划分、poolKey 脱敏与最大名义切片/温和单升级', () => {
  // 1) 防御修复：统一取 Math.max(equity - available, finiteMargin)；缺省回退 equity - available；equity <= 0 返回 null；夹紧 [0, 100]
  assert.equal(computeMarginUsagePct({ equity: 1000, collateral: 1000, available: 300, marginUsed: 750 }).usagePct, 75);
  assert.equal(computeMarginUsagePct({ equity: 1000, collateral: 1000, available: 200, marginUsed: 750 }).usagePct, 80);
  assert.equal(computeMarginUsagePct({ equity: 1000, collateral: 1000, available: 150, marginUsed: 0 }).usagePct, 85);
  assert.equal(computeMarginUsagePct({ equity: 1000, collateral: 1000, available: 220, marginUsed: null }).usagePct, 78);
  assert.equal(computeMarginUsagePct({ equity: 0, collateral: 0, available: 0, marginUsed: 0 }).usagePct, null);
  assert.equal(computeMarginUsagePct({ equity: 100, collateral: 100, available: -50, marginUsed: 150 }).usagePct, 100);
  // 2) unifiedAccount 模式（P0-1）：即使单盘 entropy 的 marginUsed=0，也要按全账户 equity-available=800 算得 80%，绝不漏报
  assert.equal(
    computeMarginUsagePct({ equity: 1000, collateral: 1000, available: 200, marginUsed: 0, accountMode: 'unifiedAccount' }).usagePct,
    80,
    'unifiedAccount 单盘空仓时必须按共享现货冻结额反映跨盘占用',
  );

  // 3) unifiedAccount 同址合并去重，且 poolKey 严禁包含明文 0x 地址（P1-3）
  const sharedPools = resolveGuardianPools(
    { lighter: { accountIndex: 1 }, entropy: { address: MAIN_ADDR } },
    ['lighter', 'entropy', 'xyz'],
    { entropy: 'unifiedAccount', xyz: 'unifiedAccount' },
  );
  assert.equal(sharedPools.length, 2);
  const hlPool = sharedPools.find(p => p.venues.includes('entropy'))!;
  assert.deepEqual(hlPool.venues, ['entropy', 'xyz']);
  assert.equal(hlPool.poolKey.toLowerCase().includes(MAIN_ADDR.toLowerCase()), false, 'poolKey 不得暴露明文地址');

  // 4) separate 模式（disabled/default）同地址必须分池独立评估（P0-1）
  const sameAddrSeparate = resolveGuardianPools(
    { entropy: { address: MAIN_ADDR } },
    ['entropy', 'xyz'],
    { entropy: 'disabled', xyz: 'disabled' },
  );
  assert.equal(sameAddrSeparate.length, 2);
  assert.deepEqual(sameAddrSeparate.map(p => p.venues), [['entropy'], ['xyz']]);
  assert.equal(sameAddrSeparate.some(p => p.poolKey.toLowerCase().includes(MAIN_ADDR.toLowerCase())), false);

  // 5) 独立 xyz 地址始终分池
  const separatePools = resolveGuardianPools(
    { entropy: { address: MAIN_ADDR }, xyz: { address: XYZ_ADDR } },
    ['entropy', 'xyz'],
    { entropy: 'unifiedAccount', xyz: 'unifiedAccount' },
  );
  assert.equal(separatePools.length, 2);
  assert.deepEqual(separatePools.map(p => p.venues), [['entropy'], ['xyz']]);

  // 6) 选片优先级：open 优先；无 open 时升级 closing(revert | rolling_unwind)（P1-4）
  const pSmall = makePos('p1', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 300, T0);
  const pClosingRevert: LivePosition = { ...makePos('p2', 'lighter:AAPL|entropy:AAPL', 'lighter', 'entropy', 1200, T0, 'closing'), closeReason: 'revert' };
  const pClosingRolling: LivePosition = { ...makePos('p4', 'lighter:META|entropy:META', 'lighter', 'entropy', 900, T0, 'closing'), closeReason: 'rolling_unwind' };
  const pClosingStop: LivePosition = { ...makePos('p5', 'lighter:AMD|entropy:AMD', 'lighter', 'entropy', 2000, T0, 'closing'), closeReason: 'stop' };
  const pLarge = makePos('p3', 'lighter:TSLA|entropy:TSLA', 'lighter', 'entropy', 800, T0 + 1000);
  assert.equal(pickGuardianUnwindClip([pSmall, pClosingRevert, pLarge], ['entropy', 'xyz'])?.id, 'p3', '存在 open 切片时优先选最大 open');
  assert.equal(pickGuardianUnwindClip([pClosingStop, pClosingRolling, pClosingRevert], ['entropy', 'xyz'])?.id, 'p2', '无 open 时升级最大名义额 revert/rolling_unwind');
  assert.equal(pickGuardianUnwindClip([pClosingStop, pClosingRolling], ['entropy', 'xyz'])?.id, 'p4', '支持升级 rolling_unwind 切片');
  assert.equal(pickGuardianUnwindClip([pClosingStop], ['entropy', 'xyz']), null, '不重复挑已处于 stop/margin_guardian 的切片');
});

test('Margin Guardian 状态机：L091 强制先刷新再减仓、过期/失败不盲平仓、滞回恢复与 L206 定时器清理', async () => {
  let clock = T0;
  let refreshCount = 0;
  let refreshMode: 'ok' | 'throw' | 'stale_ts' = 'ok';
  let entSnap = { collateral: 1000, available: 200, equity: 1000, marginUsed: 0, accountMode: 'unifiedAccount', positions: [] as never[] };
  let entReadAt = T0;
  let positions: LivePosition[] = [
    makePos('c1', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 400, T0),
    makePos('c2', 'lighter:TSLA|xyz:TSLA', 'lighter', 'xyz', 900, T0 + 100),
  ];
  const closedCalls: { id: string; reason: string; at: number }[] = [];

  const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
  const guardian = createMarginGuardian({
    now: () => clock,
    maxAgeMs: 180_000,
    activeVenues: () => ['lighter', 'entropy', 'xyz'],
    accounts: () => ({ lighter: { accountIndex: 1 }, entropy: { address: MAIN_ADDR } }),
    readAccount: venue => venue === 'lighter'
      ? { at: clock, snapshot: { collateral: 1000, available: 800, equity: 1000, marginUsed: 200, positions: [] }, error: null }
      : { at: entReadAt, snapshot: entSnap, error: null },
    refreshAccounts: async () => {
      refreshCount++;
      if (refreshMode === 'throw') throw new Error('network error');
      if (refreshMode === 'ok') entReadAt = clock;
    },
    openPositions: () => positions,
    requestClosePosition: (id, reason, at) => {
      closedCalls.push({ id, reason, at });
      positions = positions.filter(p => p.id !== id);
      return true;
    },
  });

  // 1) L091：快照过期未更新且 refresh 未刷新出新鲜快照 -> stale，拦截新开仓但不盲平仓
  refreshMode = 'stale_ts';
  entReadAt = T0 - 200_000;
  const staleView = await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(refreshCount, 1);
  assert.equal(closedCalls.length, 0, '快照过期不得盲平仓');
  assert.match(guardian.blockReason(cfg, 'entropy') ?? '', /过期/);
  assert.match(guardian.blockReason(cfg, 'xyz') ?? '', /同池|过期/);
  assert.equal(staleView.activeVenues.find(v => v.venue === 'entropy')?.status, 'stale');

  // 2) refresh 抛出异常 -> fail-closed 拦新开仓但不平仓
  clock += 30_000;
  refreshMode = 'throw';
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(refreshCount, 2);
  assert.equal(closedCalls.length, 0, '拉取失败不得盲平仓');
  assert.ok(guardian.blockReason(cfg, 'entropy'));

  // 3) 恢复刷新且使用率 80% >= 75% -> 触发并选最大名义额 c2 (900 USD) 发起 reduceOnly 平仓
  clock += 30_000;
  refreshMode = 'ok';
  const triggeredView = await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(refreshCount, 3);
  assert.deepEqual(closedCalls, [{ id: 'c2', reason: 'margin_guardian', at: clock }]);
  assert.ok(triggeredView.blockedVenues.includes('entropy') && triggeredView.blockedVenues.includes('xyz'));

  // 4) 使用率降至 70%（介于 recover 65% 与 trigger 75% 之间）-> 滞回期间仍维持拦截且继续减剩余 c1
  clock += 30_000;
  entSnap = { collateral: 1000, available: 300, equity: 1000, marginUsed: 0, accountMode: 'unifiedAccount', positions: [] };
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(closedCalls.length, 2);
  assert.equal(closedCalls[1]!.id, 'c1');
  assert.ok(guardian.blockReason(cfg, 'entropy'), '70% > recoverPct 65% 仍维持拦截');

  // 5) 使用率降至 64% (<= 65%) -> 解除拦截并记录恢复审计事件
  clock += 30_000;
  entSnap = { collateral: 1000, available: 360, equity: 1000, marginUsed: 0, accountMode: 'unifiedAccount', positions: [] };
  const recView = await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(guardian.blockReason(cfg, 'entropy'), null);
  assert.equal(guardian.blockReason(cfg, 'xyz'), null);
  assert.ok(recView.recentEvents.some(e => e.kind === 'recovered'));

  // 6) L206 定时器在 stopSignal 中止时立即停止，无泄漏回调
  const ctrl = new AbortController();
  let ticks = 0;
  startMarginGuardianTimer({
    signal: ctrl.signal,
    intervalMs: () => 20,
    onTick: () => { ticks++; },
  });
  ctrl.abort();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(ticks, 0);
});

test('Margin Guardian：同址账户模式矛盾时不解除保护也不盲减，等两盘一致后恢复评估', async () => {
  const config = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65 });
  let clock = T0, split = false, entropyPct = 80, xyzPct = 80;
  const calls: string[] = [];
  const guardian = createMarginGuardian({
    now: () => clock, maxAgeMs: 180_000,
    activeVenues: () => ['entropy', 'xyz'], accounts: () => ({ entropy: { address: MAIN_ADDR } }),
    readAccount: venue => {
      const marginUsed = (venue === 'entropy' ? entropyPct : xyzPct) * 10;
      return { at: clock, error: null, snapshot: {
        accountMode: split && venue === 'entropy' ? 'disabled' : 'unifiedAccount', positions: [], marginUsed,
        equity: 1000, collateral: 1000, available: 1000 - marginUsed,
      } };
    },
    refreshAccounts: async () => {},
    openPositions: () => [makePos('ent', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 500)],
    requestClosePosition: id => { calls.push(id); return true; },
  });
  const tick = () => { clock += 30_000; return guardian.runCycle(config, new AbortController().signal); };
  await tick();
  assert.equal(calls.length, 1);
  split = true;
  for (const [ent, xyz] of [[80, 60], [60, 80]]) {
    entropyPct = ent;
    xyzPct = xyz;
    const view = await tick();
    assert.deepEqual(view.blockedVenues, ['entropy', 'xyz']);
    assert.ok(view.activeVenues.every(v => v.status === 'stale'));
    assert.ok(guardian.blockReason(config, 'entropy'));
    assert.ok(guardian.blockReason(config, 'xyz'));
    assert.equal(calls.length, 1);
  }
  split = false;
  entropyPct = xyzPct = 70;
  assert.deepEqual((await tick()).blockedVenues, ['entropy', 'xyz']);
  assert.equal(calls.length, 2);
  entropyPct = xyzPct = 65;
  assert.deepEqual((await tick()).blockedVenues, []);
});

test('Margin Guardian：触发后遇异常、过期或无效权益，70% 仍限开并按池减一笔，达到恢复线只解除一次', async () => {
  const config = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65 });
  for (const shared of [true, false]) for (const failure of ['throw', 'expired', 'zero', 'missing']) {
    let clock = T0, usage = 80, broken = false;
    const calls: string[] = [];
    const positions = [
      makePos('ent', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 500),
      makePos('xyz', 'lighter:AAPL|xyz:AAPL', 'lighter', 'xyz', 900),
    ];
    const guardian = createMarginGuardian({
      now: () => clock, maxAgeMs: 180_000,
      activeVenues: () => ['entropy', 'xyz'],
      accounts: () => ({ entropy: { address: MAIN_ADDR } }),
      readAccount: venue => {
        if (broken && failure === 'missing') return null;
        const marginUsed = !shared && venue === 'xyz' ? 100 : usage * 10;
        return {
          at: broken && failure === 'expired' ? clock - 181_000 : clock, error: null,
          snapshot: {
            accountMode: shared ? 'unifiedAccount' : 'disabled', positions: [], marginUsed,
            equity: broken && failure === 'zero' ? 0 : 1000, collateral: 1000, available: 1000 - marginUsed,
          },
        };
      },
      refreshAccounts: async () => { if (broken && failure === 'throw') throw new Error('unavailable'); },
      openPositions: () => positions,
      requestClosePosition: id => { calls.push(id); return true; },
    });
    const tick = () => { clock += 30_000; return guardian.runCycle(config, new AbortController().signal); };
    const target = shared ? 'xyz' : 'ent';
    await tick();
    assert.deepEqual(calls, [target]);
    broken = true;
    usage = 10;
    await tick();
    await tick();
    assert.match(guardian.blockReason(config, 'entropy') ?? '', /过期/);
    assert.deepEqual(calls, [target]);
    broken = false;
    usage = 70;
    const stillHigh = await tick();
    assert.deepEqual(stillHigh.blockedVenues, shared ? ['entropy', 'xyz'] : ['entropy'], failure);
    assert.match(guardian.blockReason(config, 'entropy') ?? '', /70\.0%/);
    assert.deepEqual(calls, [target, target]);
    usage = shared ? 65 : 64;
    await tick();
    const recovered = await tick();
    assert.deepEqual(recovered.blockedVenues, []);
    assert.equal(guardian.blockReason(config, 'entropy'), null);
    assert.deepEqual(calls, [target, target]);
    assert.deepEqual(recovered.recentEvents.filter(e => e.venue === 'entropy').map(e => e.kind).reverse(),
      ['triggered', 'unwind', 'stale', 'unwind', 'recovered']);
  }
});

test('Margin Guardian：重启后保护随账户恢复，不向其他 Lighter / HL 账户继承；明确停用清除', async t => {
  const dir = makeTempDir('dex-guardian-restart-'), file = path.join(dir, 'vl.sqlite');
  let store = openVarLighterStore(file), clock = T0, missing = false, account = 1, usage = 80;
  t.after(() => { store.close(); removeTempDir(dir); });
  const config = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65 });
  const events: string[] = [];
  let failWrites = 2;
  const boot = () => createMarginGuardian({
    store: {
      state: store.state,
      saveLiveState(key, value, at) {
        if (failWrites-- > 0) throw new Error('disk busy');
        store.saveLiveState(key, value, at);
      },
    },
    now: () => clock, maxAgeMs: 180_000,
    activeVenues: () => ['lighter', 'entropy', 'xyz'],
    accounts: () => ({ lighter: { accountIndex: account }, entropy: { address: account === 1 ? MAIN_ADDR : XYZ_ADDR } }),
    readAccount: venue => missing ? null : {
      at: clock, error: null,
      snapshot: {
        accountMode: venue === 'lighter' ? undefined : 'unifiedAccount', positions: [],
        equity: 1000, collateral: 1000, marginUsed: usage * 10, available: 1000 - usage * 10,
      },
    },
    refreshAccounts: async () => {}, openPositions: () => [],
    requestClosePosition: () => assert.fail('没有待减仓位'), onAuditEvent: e => { events.push(e.kind); },
  });
  let guardian = boot();
  const tick = () => { clock += 30_000; return guardian.runCycle(config, new AbortController().signal); };
  await tick();
  assert.deepEqual(events, ['triggered', 'triggered']);
  assert.equal(store.state('guardianTriggeredPools'), null);
  assert.ok(guardian.blockReason(config, 'lighter'), '落库异常期间保留本进程保护');
  missing = true;
  await tick();
  assert.equal(store.state<string[]>('guardianTriggeredPools')?.length, 2, '后续轮次即使快照失效也补写触发记录');
  store.close();
  store = openVarLighterStore(file);
  guardian = boot();
  for (const venue of ['lighter', 'entropy', 'xyz'] as const) assert.ok(guardian.blockReason(config, venue));
  assert.equal(guardian.alerts(config).length, 2, '未取得账户模式时也保留原共享池');
  missing = false;
  usage = 70;
  account = 2;
  assert.deepEqual((await tick()).blockedVenues, [], '新账户尚未达到触发线');
  account = 1;
  assert.deepEqual((await tick()).blockedVenues, ['lighter', 'entropy', 'xyz']);
  assert.equal(events.filter(e => e === 'triggered').length, 2);
  guardian.syncConfig({ ...config, guardianEnabled: false });
  guardian = boot();
  assert.deepEqual((await tick()).blockedVenues, []);
});

test('Engine 端到端 Margin Guardian：>=75% 拦截新开仓 + 选最大切片宽滑点减仓（跳过 revertMinNetBps）+ 只读视图兼容', async t => {
  const dir = makeTempDir('dex-guardian-e2e-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const keys = createLiveKeysStore(dir);

  const allKeys: LiveKeys = {
    lighter: { accountIndex: 101, apiKeyIndex: 4, privateKey: 'aa'.repeat(40) },
    entropy: { address: MAIN_ADDR, privateKey: AGENT_PK },
  };
  keys.set('lighter', allKeys.lighter);
  keys.set('entropy', allKeys.entropy);

  let clock = T0;
  let entMarginUsed = 1000;
  let forceEntFail = false;
  let openShouldFail = false;
  const placedOrders: { venue: LiveVenue; symbol: string; reduceOnly: boolean; limit: number }[] = [];

  const mkSpec = (venue: LiveVenue, symbol: string, id: number): MarketSpec => ({
    venue, symbol, name: symbol, id, mark: 100, index: 100, fundingHourly: 0,
    sizeDecimals: 2, priceDecimals: 2, minBase: 0.01, minQuote: 10, takerFeeBps: venue === 'lighter' ? 0 : 0.9,
    ...(isHyperliquidVenue(venue) && { coin: hyperliquidCoinOf(venue, symbol), growthMode: 'enabled', deployerFeeScale: 1 }),
  });

  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: true,
    pairs: ['lighter:NVDA|entropy:NVDA', 'lighter:AAPL|entropy:AAPL', 'lighter:MSFT|entropy:MSFT'],
    limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, maxOpen: 10, slippageBps: 40 },
  }, clock);
  // 设很高的保利阈值，证明 Guardian 平仓（closeReason: margin_guardian）遵守 L084 不被 revertMinNetBps 拦住
  store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, revertMinNetBps: 50 }, clock);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: ['lighter:NVDA|entropy:NVDA', 'lighter:AAPL|entropy:AAPL', 'lighter:MSFT|entropy:MSFT'],
    guardianEnabled: true,
    guardianTriggerPct: 75,
    guardianRecoverPct: 65,
    guardianIntervalSec: 30,
  }, clock);

  const posSmall = makePos('pos-small', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 200, T0);
  posSmall.a.accountHash = accountHashOf('lighter', keys.accounts())!;
  posSmall.b.accountHash = accountHashOf('entropy', keys.accounts())!;
  const posLarge = makePos('pos-large', 'lighter:AAPL|entropy:AAPL', 'lighter', 'entropy', 700, T0 + 1000);
  posLarge.a.accountHash = accountHashOf('lighter', keys.accounts())!;
  posLarge.b.accountHash = accountHashOf('entropy', keys.accounts())!;
  store.saveLive(posSmall);
  store.saveLive(posLarge);

  const sockets = new Map<string, SocketLike>();
  const silent = (): SocketLike => {
    const s: SocketLike = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } };
    return s;
  };
  const connectMock = (url: string) => {
    const sock = silent();
    if (url.includes('zklighter')) sockets.set('lighter', sock);
    else if (url.includes('hyperliquid')) sockets.set('entropy', sock);
    queueMicrotask(() => sock.onopen?.(undefined as unknown as Event));
    return sock;
  };

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    if (url.includes('zklighter') && url.includes('orderBook')) {
      return Response.json({ code: 200, order_book_details: [{ symbol: 'NVDA', market_id: 1, supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', market_type: 'perp', status: 'active' }, { symbol: 'AAPL', market_id: 2, supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', market_type: 'perp', status: 'active' }, { symbol: 'MSFT', market_id: 9, supported_size_decimals: 2, supported_price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10', market_type: 'perp', status: 'active' }] });
    }
    if (url.includes('zklighter') && url.includes('/account')) {
      return Response.json({ code: 200, total: 1, accounts: [{ code: 0, account_index: 101, index: 101, l1_address: '0x1', available_balance: '8000', collateral: '10000', positions: [{ market_id: 1, symbol: 'NVDA', sign: -1, position: '2', position_value: '200' }, { market_id: 2, symbol: 'AAPL', sign: -1, position: '7', position_value: '700' }] }] });
    }
    if (body?.type === 'metaAndAssetCtxs') {
      return Response.json([{ universe: [{ name: 'io:NVDA', szDecimals: 2, growthMode: 'enabled' }, { name: 'io:AAPL', szDecimals: 2, growthMode: 'enabled' }, { name: 'io:MSFT', szDecimals: 2, growthMode: 'enabled' }], collateralToken: 0 }, [{ markPx: '100', oraclePx: '100', funding: '0' }, { markPx: '100', oraclePx: '100', funding: '0' }, { markPx: '100', oraclePx: '100', funding: '0' }]]);
    }
    if (body?.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body?.type === 'spotClearinghouseState') {
      if (forceEntFail) throw new Error('hl rpc down');
      return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '10000', hold: String(entMarginUsed) }] });
    }
    if (body?.type === 'clearinghouseState') {
      if (forceEntFail) throw new Error('hl rpc down');
      return Response.json({
        marginSummary: { accountValue: '10000', totalMarginUsed: String(entMarginUsed) },
        withdrawable: String(10000 - entMarginUsed),
        assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '2', positionValue: '200' } }, { type: 'oneWay', position: { coin: 'io:AAPL', szi: '7', positionValue: '700' } }],
      });
    }
    return agentResponse(body?.type, MAIN_ADDR, addressOf(AGENT_PK)) ?? Response.json({});
  }) as unknown as typeof fetch;

  const engine = createVarLighterEngine({
    store,
    liveKeys: keys,
    now: () => clock,
    fetchImpl,
    connect: connectMock,
    signerProblem: () => null,
    traders: venue => ({
      async place(order) {
        placedOrders.push({ venue, symbol: order.market.symbol, reduceOnly: order.reduceOnly, limit: order.limit });
        if (!order.reduceOnly && openShouldFail) return { kind: 'done', filledQty: 0, avgPrice: null, note: 'mock fail' };
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'filled' };
      },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
  });
  t.after(() => { engine.close(); removeTempDir(dir); });

  await engine.refreshCatalog(new AbortController().signal, 'lighter');
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));

  const pushBook = (venue: 'lighter' | 'entropy', marketId: number, symbol: string, bid: number, ask: number) => {
    const s = sockets.get(venue);
    if (!s?.onmessage) return;
    if (venue === 'lighter') {
      s.onmessage({ data: JSON.stringify({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: { [String(marketId)]: { market_id: marketId, best_bid_price: String(bid), best_ask_price: String(ask), mark_price: '100', index_price: '100', current_funding_rate: '0' } } }) });
      s.onmessage({ data: JSON.stringify({ type: 'subscribed/order_book', channel: `order_book:${marketId}`, order_book: { bids: [{ price: String(bid), size: '50' }], asks: [{ price: String(ask), size: '50' }] } }) });
    } else {
      s.onmessage({ data: JSON.stringify({ channel: 'l2Book', data: { coin: `io:${symbol}`, levels: [[{ px: String(bid), sz: '50' }], [{ px: String(ask), sz: '50' }]], time: clock } }) });
    }
  };
  pushBook('lighter', 1, 'NVDA', 99.9, 100.1);
  pushBook('lighter', 2, 'AAPL', 99.9, 100.1);
  pushBook('entropy', 1, 'NVDA', 99.9, 100.1);
  pushBook('entropy', 2, 'AAPL', 99.9, 100.1);

  // #161 首次触发时 closing 保存失败，真实状态机必须回滚仓位，风险锁存独立生效。
  entMarginUsed = 8000;
  const failClose = t.mock.method(store, 'saveLive', () => { throw new Error('SQLITE_BUSY'); });
  await assert.rejects(engine.guardianTick(), /SQLITE_BUSY/);
  failClose.mock.restore();
  assert.equal(store.state<string[]>('guardianTriggeredPools')?.length, 1);
  assert.equal(placedOrders.length, 0);
  assert.deepEqual(engine.live()!.active().map(p => p.state), ['open', 'open']);
  entMarginUsed = 7000;
  clock += 1_000;
  pushBook('lighter', 2, 'AAPL', 99.9, 100.1);
  pushBook('entropy', 2, 'AAPL', 99.9, 100.1);
  const gView = await engine.guardianTick();
  assert.ok(gView.blockedVenues.includes('entropy'));
  assert.ok(engine.liveAlerts().some(a => a.key.startsWith('guardian:triggered:')));

  await engine.live()!.idle();
  // pos-large (700) 应已被减仓平掉，pos-small (200) 仍在；且只发出了 reduceOnly 单
  const remainingIds = engine.live()!.active().map(p => p.id);
  assert.deepEqual(remainingIds, ['pos-small'], `remaining=${JSON.stringify(engine.live()!.active().map(p => ({ id: p.id, state: p.state, note: p.note })))}`);
  assert.ok(placedOrders.some(o => o.symbol === 'AAPL' && o.reduceOnly), 'pos-large 已发起 reduceOnly 减仓');
  assert.equal(store.liveClosed(5)[0]?.closeReason, 'margin_guardian');

  // 新开仓检查应被 Guardian 拦截（fail-closed）
  const ms = mkSpec('lighter', 'MSFT', 9);
  const block = () => engine.live()!.blocker(
    { key: pairKey({ venue: 'lighter', symbol: 'MSFT' }, { venue: 'entropy', symbol: 'MSFT' }), a: { venue: 'lighter', symbol: 'MSFT', market: ms }, b: { venue: 'entropy', symbol: 'MSFT', market: mkSpec('entropy', 'MSFT', 9) }, ratio: 1, symbol: 'MSFT', name: 'MSFT', kind: 'equity', identity: 'verified', gapBps: 0, custom: false, note: '' },
    200,
  );
  assert.match(block()?.reason ?? '', /保证金守卫触发/);

  // 强制造假拉取失败：转入 stale，仍拦截新开仓但不再平 pos-small
  clock += 30_000;
  forceEntFail = true;
  const staleRes = await engine.guardianTick();
  await engine.live()!.idle();
  assert.equal(staleRes.activeVenues.find(v => v.venue === 'entropy')?.status, 'stale');
  assert.equal(store.state<string[]>('guardianTriggeredPools')?.length, 1);
  assert.deepEqual(engine.live()!.active().map(p => p.id), ['pos-small'], '快照失败不得盲平 pos-small');

  // 验证 GET /api/varlighter/arb 只读载荷与 read-token 兼容，且绝不泄露明文地址（P1-3）
  const arbPayload = engine.views.arb();
  assert.ok(arbPayload.guardian && arbPayload.guardian.enabled === true);
  assert.equal(JSON.stringify(arbPayload.guardian).toLowerCase().includes(MAIN_ADDR.toLowerCase()), false, 'arbView.guardian 不得暴露明文地址');
  assert.equal(JSON.stringify(engine.liveAlerts()).toLowerCase().includes(MAIN_ADDR.toLowerCase()), false, 'liveAlerts 不得暴露明文地址');
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/arb')), true);
  assert.ok(Buffer.byteLength(JSON.stringify(arbPayload), 'utf8') < READ_TOKEN_MAX_BYTES * 0.5);

  // 恢复到 70% 仍经实盘 externalBlock 拦截，继续按原预算减剩下的一笔。
  forceEntFail = false;
  entMarginUsed = 7000;
  clock += 30_000;
  pushBook('lighter', 1, 'NVDA', 99.9, 100.1);
  pushBook('entropy', 1, 'NVDA', 99.9, 100.1);
  const stillHigh = await engine.guardianTick();
  await engine.live()!.idle();
  assert.match(block()?.reason ?? '', /保证金守卫触发/);
  assert.equal(stillHigh.recentEvents.filter(e => e.kind === 'triggered').length, 1);
  assert.deepEqual(engine.live()!.active(), []);
  assert.equal(store.liveClosed(5).filter(p => p.closeReason === 'margin_guardian').length, 2);
  assert.ok(placedOrders.every(order => order.reduceOnly));

  // 验证并发 refreshAccountsNow 与 guardianTick 协调单飞，不因 readSeq 互相丢弃误报 stale（P1-2）
  entMarginUsed = 6500;
  clock += 30_000;
  const manual = engine.views.accountsRefresh();
  assert.equal(manual.triggered, true);
  const afterConcurrent = await engine.guardianTick();
  assert.equal(afterConcurrent.activeVenues.find(v => v.venue === 'entropy')?.status, 'normal', '并发手动刷新与 Guardian 不得互相废除 readSeq 导致误判 stale');
  assert.equal(afterConcurrent.recentEvents.filter(e => e.kind === 'recovered').length, 1);
  assert.deepEqual(store.state('guardianTriggeredPools'), []);
  assert.doesNotMatch(block()?.reason ?? '', /保证金守卫/);
});

test('Margin Guardian P0/P1 边界：separate 同址分池隔离、arbConfig.enabled=false 清态与在途改阈值失效', async () => {
  let clock = T0;
  let refreshDelayRelease: (() => void) | null = null;
  let entSnap = { collateral: 1000, available: 900, equity: 1000, marginUsed: 100, accountMode: 'disabled', positions: [] as never[] };
  let xyzSnap = { collateral: 1000, available: 150, equity: 1000, marginUsed: 850, accountMode: 'disabled', positions: [] as never[] };
  const positions: LivePosition[] = [
    makePos('p-ent', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 1000, T0),
    makePos('p-xyz', 'lighter:TSLA|xyz:TSLA', 'lighter', 'xyz', 500, T0 + 100),
  ];
  const closedCalls: string[] = [];

  const cfgOn = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
  const guardian = createMarginGuardian({
    now: () => clock,
    maxAgeMs: 180_000,
    activeVenues: () => ['entropy', 'xyz'],
    accounts: () => ({ entropy: { address: MAIN_ADDR } }),
    readAccount: venue => venue === 'xyz'
      ? { at: clock, snapshot: xyzSnap, error: null }
      : { at: clock, snapshot: entSnap, error: null },
    refreshAccounts: async () => {
      if (refreshDelayRelease) {
        await new Promise<void>(resolve => {
          const prev = refreshDelayRelease!;
          refreshDelayRelease = () => { prev(); resolve(); };
        });
      }
    },
    openPositions: () => positions,
    requestClosePosition: id => { closedCalls.push(id); return true; },
  });

  // 1) separate 模式同地址：xyz 85% 触发且只减 p-xyz，entropy 10% 保持 normal 不受波及（P0-1）
  const sepView = await guardian.runCycle(cfgOn, new AbortController().signal);
  assert.equal(sepView.activeVenues.find(v => v.venue === 'xyz')?.status, 'triggered');
  assert.equal(sepView.activeVenues.find(v => v.venue === 'entropy')?.status, 'normal');
  assert.equal(guardian.blockReason(cfgOn, 'entropy'), null, 'separate 模式下 entropy 不应被 xyz 触发连带封锁');
  assert.ok(guardian.blockReason(cfgOn, 'xyz'));
  assert.deepEqual(closedCalls, ['p-xyz'], '只能平 xyz 池仓位，绝不误平更大的 entropy 仓位');

  // 2) arbConfig.enabled 切为 false（即使 guardianEnabled 仍为 true）立即清态、解除拦截与告警（P1-1）
  const cfgArbOff = readArbConfig({ enabled: false, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
  guardian.syncConfig(cfgArbOff);
  assert.equal(guardian.blockReason(cfgArbOff, 'xyz'), null);
  assert.deepEqual(guardian.alerts(cfgArbOff), []);
  assert.equal(guardian.view(cfgArbOff).enabled, false);
  assert.deepEqual(guardian.view(cfgArbOff).blockedVenues, []);

  // 3) 在途 refresh 期间调高触发阈值（75% -> 90%）：configEpoch 递增，旧周期结果不得写入 poolState（P1-1）
  guardian.syncConfig(cfgOn);
  let release!: () => void;
  refreshDelayRelease = () => {};
  const waitGate = new Promise<void>(resolve => { release = resolve; });
  refreshDelayRelease = () => release();
  clock += 30_000;
  const inflight = guardian.runCycle(cfgOn, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  const cfgRaised = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 90, guardianRecoverPct: 80, guardianIntervalSec: 30 });
  guardian.syncConfig(cfgRaised);
  refreshDelayRelease();
  await waitGate;
  await inflight;
  refreshDelayRelease = null;
  // P0-2 fail-closed：cfgArbOff 清态且旧周期被 configEpoch 作废后，在完成 cfgRaised 首轮新鲜评估前不得放行开仓，但旧 75% 未写入触发态且未触发减仓。
  assert.deepEqual(closedCalls, ['p-xyz'], '旧周期作废后不得按旧 75% 追加减仓');
  assert.match(guardian.blockReason(cfgRaised, 'xyz') ?? '', /快照过期或拉取失败|未完成有效评估/);
  await guardian.runCycle(cfgRaised, new AbortController().signal);
  assert.equal(guardian.blockReason(cfgRaised, 'xyz'), null, '按新阈值 90% 完成新鲜评估后，85% 直接正常放行（证明旧 75% 未留触发态）');
});

test('Margin Guardian P0-2：未首轮评估、快照超龄（interval>180s）、读错与单所挂起均 fail-closed，且单所挂起不中断同轮健康所减仓', async () => {
  let clock = T0;
  let lighterRead: { at: number; snapshot: { collateral: number; available: number; equity: number; marginUsed: number | null; positions: never[] } | null; error: string | null } = {
    at: T0,
    snapshot: { collateral: 1000, available: 150, equity: 1000, marginUsed: 850, positions: [] },
    error: null,
  };
  let entRead: { at: number; snapshot: { collateral: number; available: number; equity: number; marginUsed: number | null; accountMode?: string; positions: never[] } | null; error: string | null } = {
    at: T0,
    snapshot: { collateral: 1000, available: 800, equity: 1000, marginUsed: 200, accountMode: 'disabled', positions: [] },
    error: null,
  };
  const positions: LivePosition[] = [
    makePos('p-l1', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 800, T0),
  ];
  const closedCalls: string[] = [];
  let hangEntropy = false;

  const cfgLongInterval = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 150 });
  const guardian = createMarginGuardian({
    now: () => clock,
    maxAgeMs: 180_000,
    refreshTimeoutMs: 40,
    activeVenues: () => ['lighter', 'entropy'],
    accounts: () => ({ lighter: { accountIndex: 1 }, entropy: { address: MAIN_ADDR } }),
    readAccount: venue => venue === 'lighter' ? lighterRead : entRead,
    refreshAccounts: async signal => {
      // 模拟 engine.ts refreshAccounts 的逐所隔离：健康所立刻完成，挂起所等内部 refreshTimeoutMs 中止并记错误。
      if (hangEntropy) {
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return; }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        entRead = { at: clock, snapshot: entRead.snapshot, error: '刷新超时' };
      }
      lighterRead = { at: clock, snapshot: lighterRead.snapshot, error: null };
    },
    openPositions: () => positions,
    requestClosePosition: id => { closedCalls.push(id); return true; },
  });

  // 1) 首轮评估前 fail-closed（即使 poolState 为空也不得放行新开仓）
  assert.match(guardian.blockReason(cfgLongInterval, 'lighter') ?? '', /快照过期或拉取失败|未完成有效评估/);
  assert.equal(guardian.view(cfgLongInterval).blockedVenues.includes('lighter'), true);

  // 2) 首轮健康评估：两个场所都在 50% -> normal
  lighterRead = { at: clock, snapshot: { collateral: 1000, available: 500, equity: 1000, marginUsed: 500, positions: [] }, error: null };
  await guardian.runCycle(cfgLongInterval, new AbortController().signal);
  assert.equal(guardian.blockReason(cfgLongInterval, 'lighter'), null);
  assert.equal(guardian.blockReason(cfgLongInterval, 'entropy'), null);

  // 3) 时钟推进 200s（> maxAgeMs=180s，且 guardianIntervalSec=300 尚未触发下一轮）：必须立即 fail-closed 拦开仓并在 view() 体现 stale
  clock += 200_000;
  assert.match(guardian.blockReason(cfgLongInterval, 'lighter') ?? '', /快照过期或拉取失败/);
  assert.equal(guardian.view(cfgLongInterval).activeVenues.find(v => v.venue === 'lighter')?.status, 'stale');
  assert.equal(guardian.view(cfgLongInterval).blockedVenues.includes('lighter'), true);

  // 4) 快照新鲜但 read.error !== null：即使此前 runtime 是 normal，blockReason() 与 view() 也必须 fail-closed
  lighterRead = { at: clock, snapshot: lighterRead.snapshot, error: 'HTTP 503' };
  assert.match(guardian.blockReason(cfgLongInterval, 'lighter') ?? '', /快照过期或拉取失败/);
  assert.equal(guardian.view(cfgLongInterval).activeVenues.find(v => v.venue === 'lighter')?.status, 'stale');

  // 5) 单所挂起超过 refreshTimeoutMs（parentSignal 仅绑定停服信号未中止）：
  //    runCycle 不早退，挂起所标记 stale + 告警，同时同轮健康所 Lighter 85% 照常触发并执行减仓！
  hangEntropy = true;
  lighterRead = { at: clock, snapshot: { collateral: 1000, available: 150, equity: 1000, marginUsed: 850, positions: [] }, error: null };
  const stopAc = new AbortController();
  const viewAfterHang = await guardian.runCycle(cfgLongInterval, stopAc.signal);
  assert.equal(viewAfterHang.activeVenues.find(v => v.venue === 'entropy')?.status, 'stale', '挂起所必须标 stale');
  assert.equal(viewAfterHang.activeVenues.find(v => v.venue === 'lighter')?.status, 'triggered', '同轮健康所仍须触发');
  assert.deepEqual(closedCalls, ['p-l1'], '同轮健康所超阈值减仓不得被另一所挂起跳过');
  assert.ok(guardian.alerts(cfgLongInterval).some(a => a.text.includes('刷新超时') || a.text.includes('过期')));
  assert.ok(guardian.alerts(cfgLongInterval).some(a => a.text.includes('Lighter')));
});

test('Margin Guardian P1-6：HL unified <-> separate 切换模式协同迁移触发态，防绕迟滞与幽灵键残留', async () => {
  let clock = T0;
  let entSnap = { collateral: 1000, available: 180, equity: 1000, marginUsed: 820, accountMode: 'unifiedAccount', positions: [] as never[] };
  let xyzSnap = { collateral: 1000, available: 180, equity: 1000, marginUsed: 820, accountMode: 'unifiedAccount', positions: [] as never[] };
  let persistedKeys: string[] = [];
  const stateMap = new Map<string, unknown>();
  const memStore = {
    state<T>(key: string): T | null { return (stateMap.get(key) as T | undefined) ?? null; },
    saveLiveState(key: string, value: unknown): void {
      stateMap.set(key, value);
      if (key === 'guardianTriggeredPools' && Array.isArray(value)) persistedKeys = [...value as string[]];
    },
  };

  const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
  const guardian = createMarginGuardian({
    now: () => clock,
    maxAgeMs: 180_000,
    store: memStore,
    activeVenues: () => ['entropy', 'xyz'],
    accounts: () => ({ entropy: { address: MAIN_ADDR } }),
    readAccount: venue => venue === 'xyz'
      ? { at: clock, snapshot: xyzSnap, error: null }
      : { at: clock, snapshot: entSnap, error: null },
    refreshAccounts: async () => {},
    openPositions: () => [],
    requestClosePosition: () => false,
  });

  // 1) unifiedAccount 82% 触发 -> 持久化共享键 hl:<hash>
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(persistedKeys.length, 1);
  const sharedKey = persistedKeys[0]!;
  assert.equal(sharedKey.endsWith(':entropy'), false);
  assert.ok(guardian.blockReason(cfg, 'entropy'));
  assert.ok(guardian.blockReason(cfg, 'xyz'));

  // 2) 使用率回落到 70%（介于 recover=65% 与 trigger=75% 之间）同时切为 separate（disabled）：
  //    严禁绕过迟滞解除保护，且将共享键迁移为分池键，不得遗留幽灵共享键。
  clock += 30_000;
  entSnap = { collateral: 1000, available: 300, equity: 1000, marginUsed: 700, accountMode: 'disabled', positions: [] };
  xyzSnap = { collateral: 1000, available: 300, equity: 1000, marginUsed: 700, accountMode: 'disabled', positions: [] };
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.ok(guardian.blockReason(cfg, 'entropy'), 'unified->separate 70% 必须维持迟滞拦截');
  assert.ok(guardian.blockReason(cfg, 'xyz'), 'unified->separate 70% 必须维持迟滞拦截');
  assert.equal(persistedKeys.includes(sharedKey), false, '迁移后旧共享键不得残留');
  assert.equal(persistedKeys.length, 2, '应迁移为 entropy/xyz 两个分池键');

  // 3) 仅 entropy 降到 60%（<=65%），xyz 仍在 70%：entropy 解除，xyz 仍拦截，且共享键不复活
  clock += 30_000;
  entSnap = { collateral: 1000, available: 400, equity: 1000, marginUsed: 600, accountMode: 'disabled', positions: [] };
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(guardian.blockReason(cfg, 'entropy'), null);
  assert.ok(guardian.blockReason(cfg, 'xyz'));
  assert.equal(persistedKeys.length, 1);
  assert.ok(persistedKeys[0]!.endsWith(':xyz'));

  // 4) separate（仅 xyz 触发）切回 unifiedAccount 且使用率 70%：仍维持迟滞拦截并迁移回共享键
  clock += 30_000;
  entSnap = { collateral: 1000, available: 300, equity: 1000, marginUsed: 700, accountMode: 'unifiedAccount', positions: [] };
  xyzSnap = { collateral: 1000, available: 300, equity: 1000, marginUsed: 700, accountMode: 'unifiedAccount', positions: [] };
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.ok(guardian.blockReason(cfg, 'entropy'), 'separate->unified 70% 必须继承触发态并拦截');
  assert.ok(guardian.blockReason(cfg, 'xyz'));
  assert.deepEqual(persistedKeys, [sharedKey], '应收敛为唯一共享键并清除旧分池键');

  // 5) unifiedAccount 降到 60%（<=65%）：全部关联键清零
  clock += 30_000;
  entSnap = { collateral: 1000, available: 400, equity: 1000, marginUsed: 600, accountMode: 'unifiedAccount', positions: [] };
  xyzSnap = { collateral: 1000, available: 400, equity: 1000, marginUsed: 600, accountMode: 'unifiedAccount', positions: [] };
  await guardian.runCycle(cfg, new AbortController().signal);
  assert.equal(guardian.blockReason(cfg, 'entropy'), null);
  assert.equal(guardian.blockReason(cfg, 'xyz'), null);
  assert.deepEqual(persistedKeys, []);
});

test('R3 P1-13 & P1-14 & P2-12：单所挂起不拖死健康高危所、HL 切分账旧错缓存不卡死 modeConflict、剩余名义选片与旧 300s 配置兼容收敛', async t => {
  // 1) P1-14：HL 同址从 unifiedAccount 切回 default，xyz 持续失败留旧 unifiedAccount 缓存，entropy 90% 照常触发减仓不卡 modeConflict
  {
    let clock = T0;
    const closed: string[] = [];
    const entRead = {
      at: clock,
      error: null as string | null,
      snapshot: { collateral: 1000, available: 100, equity: 1000, marginUsed: 900, accountMode: 'default', positions: [] },
    };
    const xyzRead = {
      at: clock - 30_000,
      error: 'HTTP 503' as string | null,
      snapshot: { collateral: 1000, available: 500, equity: 1000, marginUsed: 500, accountMode: 'unifiedAccount', positions: [] },
    };
    const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
    const guardian = createMarginGuardian({
      now: () => clock,
      maxAgeMs: 180_000,
      activeVenues: () => ['entropy', 'xyz'],
      accounts: () => ({ entropy: { address: MAIN_ADDR }, xyz: { address: MAIN_ADDR } }),
      readAccount: v => v === 'entropy' ? entRead : xyzRead,
      refreshAccounts: async () => { entRead.at = clock; },
      openPositions: () => [makePos('ent-high', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 500, T0)],
      requestClosePosition: id => { closed.push(id); return true; },
    });
    const view = await guardian.runCycle(cfg, new AbortController().signal);
    assert.equal(view.activeVenues.find(v => v.venue === 'entropy')?.status, 'triggered', 'P1-14：失败的 xyz 旧 unifiedAccount 缓存不得将健康分账 entropy 拖入 modeConflict');
    assert.deepEqual(closed, ['ent-high'], 'entropy 90% 必须照常触发自动减仓');
  }

  // 2) P2-12：pickGuardianUnwindClip 按剩余名义而非开仓名义选片；guardianIntervalSec > 150 拒绝
  {
    assert.throws(() => readArbConfig({ guardianIntervalSec: 180 }), /guardianIntervalSec/);
    assert.equal(readArbConfig({ guardianIntervalSec: 150 }).guardianIntervalSec, 150);
    const bigOrigSmallRem = makePos('p-partial', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 1000, T0);
    bigOrigSmallRem.a.qty = 10; bigOrigSmallRem.a.entryQuote = 1000; bigOrigSmallRem.a.exitQty = 9; // 仅剩 $100
    bigOrigSmallRem.b.qty = 10; bigOrigSmallRem.b.entryQuote = 1000; bigOrigSmallRem.b.exitQty = 9;
    const medFull = makePos('p-full', 'lighter:AAPL|entropy:AAPL', 'lighter', 'entropy', 400, T0 + 1000);
    medFull.a.qty = 4; medFull.a.entryQuote = 400; medFull.a.exitQty = 0; // 剩余 $400
    medFull.b.qty = 4; medFull.b.entryQuote = 400; medFull.b.exitQty = 0;
    const picked = pickGuardianUnwindClip([bigOrigSmallRem, medFull], ['entropy']);
    assert.equal(picked?.id, 'p-full', 'P2-12：应优先减剩余名义 $400 的切片，而非开仓名义 $1000 但已平剩 $100 的切片');
  }

  // 3) P1-13 & v0.330.0 兼容：引擎端到端 — 旧库 guardianIntervalSec=300 收敛至 150；后台账户轮询挂起 Lighter 时 Guardian 同轮立刻刷新健康 HL 85% 减仓且不写错 HL entry.error
  {
    const dir = makeTempDir('dex-p1-13-');
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    keys.set('lighter', { accountIndex: 1001, apiKeyIndex: 5, privateKey: 'ab'.repeat(40) });
    let clock = T0;
    // 写入 v0.330.0 遗留 guardianIntervalSec=300
    store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 300 }, clock);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: ['lighter:NVDA|entropy:NVDA'] }, clock);
    const openPos = makePos('hl-pos-1', 'lighter:NVDA|entropy:NVDA', 'lighter', 'entropy', 500, clock - 5_000);
    openPos.a.accountHash = accountHashOf('lighter', keys.read().keys)!;
    openPos.b.accountHash = accountHashOf('entropy', keys.read().keys)!;
    store.saveLive(openPos);

    let releaseLighter!: () => void;
    let lighterEntered!: () => void;
    const lighterEnteredP = new Promise<void>(resolve => { lighterEntered = resolve; });
    const lighterGate = new Promise<void>(resolve => { releaseLighter = resolve; });
    let lighterCalls = 0;
    let hlCalls = 0;
    let hlSecondDone!: () => void;
    const hlSecondDoneP = new Promise<void>(resolve => { hlSecondDone = resolve; });
    let hlUsagePct = 85;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/api/v1/account')) {
        lighterCalls++;
        if (lighterCalls === 1) {
          lighterEntered();
          // 模拟后台协调轮询挂起 Lighter，直到信号中止或手动释放
          await Promise.race([
            lighterGate,
            new Promise<void>(resolve => { init?.signal?.addEventListener('abort', () => resolve(), { once: true }); }),
          ]);
          return new Response('lighter upstream timeout', { status: 504 });
        }
        return Response.json({ code: 200, accounts: [{ account_index: 1001, collateral: '1000', available_balance: '500', total_asset_value: '1000', assets: [], positions: [] }] });
      }
      if (url.includes('/api/v1/')) return Response.json({ code: 200, trades: [], position_fundings: [], pnl: [] });
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { type?: string } : {};
      if (body.type === 'userAbstraction') return Response.json('unifiedAccount');
      if (body.type === 'spotClearinghouseState') {
        const hold = String(hlUsagePct * 10);
        return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '1000', hold }] });
      }
      if (body.type === 'clearinghouseState') {
        hlCalls++;
        if (hlCalls >= 2) hlSecondDone();
        return Response.json({ marginSummary: { accountValue: '1000', totalMarginUsed: String(hlUsagePct * 10) }, withdrawable: String(1000 - hlUsagePct * 10), assetPositions: [] });
      }
      if (body.type === 'userFillsByTime' || body.type === 'userFunding') return Response.json([]);
      return agentResponse(body.type, MAIN_ADDR, addressOf(AGENT_PK)) ?? Response.json({});
    }) as typeof fetch;

    const engine = createVarLighterEngine({
      store,
      fetchImpl,
      now: () => clock,
      liveKeys: keys,
      signerProblem: () => null,
      connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} } as SocketLike),
      traders: () => ({
        async place(o) { return { kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }; },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
    });
    t.after(() => { engine.close(); removeTempDir(dir); });

    // 确认 v0.330.0 guardianIntervalSec=300 兼容加载并收敛至 150
    assert.equal(engine.views.arb().config.guardianIntervalSec, 150, 'v0.330.0 guardianIntervalSec=300 应兼容加载并收敛到 150');

    // 启动协调账户刷新（与后台轮询共用 refreshAccountsCoordinated）：Lighter 挂起，HL 立刻完成
    const bgTrig = engine.views.accountsRefresh();
    assert.equal(bgTrig.triggered, true);
    await lighterEnteredP;

    // 1s 后触发 Guardian：在 Lighter 仍挂起于旧轮询期间（未释放 lighterGate），健康 HL 须按场所单飞立即发起第 2 次刷新而不排队等 Lighter！
    clock += 1_000;
    const guardP = engine.guardianTick();
    await hlSecondDoneP;
    assert.ok(hlCalls >= 2, 'P1-13：Lighter 仍在旧协调轮询挂起期间，健康 HL 须立刻完成独立刷新');
    // 释放挂起的旧 Lighter 轮询（返回 504），校验 Guardian 同轮对高危 HL 触发减仓且不污染 HL entry.error
    releaseLighter();
    const gView = await guardP;

    const entStatus = gView.activeVenues.find(v => v.venue === 'entropy');
    assert.equal(entStatus?.status, 'triggered', 'P1-13：Lighter 挂起期间健康高危 HL 85% 必须在同轮触发');
    const entAcct = engine.views.accounts().venues.find(v => v.venue === 'entropy');
    assert.equal(entAcct?.error, null, 'P1-13：健康 HL 的 entry.error 不得被他所挂起污染');
    const posAfter = engine.live()!.active().find(p => p.id === 'hl-pos-1');
    assert.ok(!posAfter || posAfter.state === 'closing', 'HL 85% 已在同轮下发 margin_guardian 减仓信号');
  }
});

test('#161 各池先锁存，单池减仓失败不会跳过其他池，重启后 70% 仍拦截', async t => {
  const dir = makeTempDir('dex-guardian-close-');
  const store = openVarLighterStore(path.join(dir, 'vl.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });
  const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65 });
  let usage = 80, fail = true;
  const calls: string[] = [];
  const boot = () => createMarginGuardian({
    store, now: () => T0, maxAgeMs: 180_000,
    activeVenues: () => ['lighter', 'entropy', 'xyz'],
    accounts: () => ({ lighter: { accountIndex: 1 }, entropy: { address: MAIN_ADDR } }),
    readAccount: venue => ({ at: T0, error: null, snapshot: {
      accountMode: venue === 'lighter' ? undefined : 'unifiedAccount', positions: [],
      equity: 1000, collateral: 1000, marginUsed: usage * 10, available: 1000 - usage * 10,
    } }),
    refreshAccounts: async () => {},
    openPositions: () => [makePos('one', 'lighter:A|entropy:A', 'lighter', 'entropy', 1200),
      makePos('two', 'rh:B|xyz:B', 'rh', 'xyz', 900)],
    requestClosePosition(id) {
      calls.push(id);
      if (fail && calls.length === 1) throw new Error('busy');
      return true;
    },
  });
  const signal = new AbortController().signal;
  await assert.rejects(boot().runCycle(cfg, signal), /busy/);
  assert.deepEqual(calls.sort(), ['one', 'two']);
  assert.equal(store.state<string[]>('guardianTriggeredPools')?.length, 2);
  fail = false;
  usage = 70;
  const next = boot();
  assert.deepEqual((await next.runCycle(cfg, signal)).blockedVenues, ['lighter', 'entropy', 'xyz']);
  assert.equal(calls.length, 3, '共享切片已成功申请时，另一池不能再平一笔');
  usage = 65;
  assert.deepEqual((await next.runCycle(cfg, signal)).blockedVenues, []);
  assert.equal(calls.length, 3);
});
