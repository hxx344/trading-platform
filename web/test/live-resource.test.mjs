// The shared read layer's hidden-page rules (web/src/live-resource.ts): reads pause in a hidden tab unless a subscriber
// asks for background reads, as the 系统更新 button does while it follows an update (docs/update.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createResourceStore } from '../src/live-resource.ts';
import {
  FUNDINGBOOK_STALE_MS,
  MOVES_STALE_MS,
  attachCoarseClock,
  fundingBookRetention,
  isApyxKey,
  isFundingArbKey,
  isFundingBookKey,
  isNewsKey,
  isOptionsIvKey,
  isVarScreenerKey,
  movesRetention,
  newsRetention,
} from '../src/use-live-resource.ts';
import { foregroundReadsAllowed } from '../src/shared/read-activity.ts';
import { invalidateReadViews, readDisplayView } from '../src/shared/read-view-client.ts';
import { READ_BASE, READ_VERSION, readVersion } from '../../src/read-view.ts';

function fakeEnvironment() {
  let now = 0, hidden = false, online = true, nextId = 0;
  const timers = new Map();
  let wake = () => {};
  const env = {
    now: () => now,
    hidden: () => hidden,
    online: () => online,
    setTimer: (callback, ms) => { const id = ++nextId; timers.set(id, { at: now + ms, callback }); return id; },
    clearTimer: timer => { timers.delete(timer); },
    listen: listener => { wake = listener; return () => { wake = () => {}; }; },
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    env,
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
        await settle();
      }
      now = until;
    },
    async setHidden(value) { hidden = value; wake(); await settle(); },
    async setOnline(value) { online = value; wake(); await settle(); },
    settle,
  };
}

function setup() {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  let reads = 0;
  const read = async () => ++reads;
  const snapshots = [];
  return { fake, store, read, reads: () => reads, snapshots, last: () => snapshots.at(-1) };
}

test('live-resource：页面隐藏后普通订阅暂停轮询，回到前台立即重读', async () => {
  const { fake, store, read, reads, snapshots, last } = setup();
  store.subscribe('/a', { read, intervalMs: 1_000 }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  assert.equal(reads(), 1);
  await fake.setHidden(true);
  assert.equal(last().status, 'paused');
  await fake.advance(10_000);
  assert.equal(reads(), 1);
  await fake.setHidden(false);
  assert.equal(reads(), 2);
  assert.equal(last().status, 'ready');
});

test('live-resource：要求后台读取的订阅在页面隐藏时照常轮询，离线时仍暂停', async () => {
  const { fake, store, read, reads, snapshots, last } = setup();
  store.subscribe('/a', { read, intervalMs: 1_000, background: true }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  await fake.setHidden(true);
  assert.equal(last().status, 'ready');
  await fake.advance(3_000);
  assert.equal(reads(), 4);
  assert.equal(last().data, 4);
  await fake.setOnline(false);
  assert.equal(last().status, 'offline');
  await fake.advance(3_000);
  assert.equal(reads(), 4);
  await fake.setOnline(true);
  assert.equal(reads(), 5);
});

test('live-resource：隐藏时打开后台读取立即恢复轮询，关闭后再次暂停', async () => {
  const { fake, store, read, reads, snapshots, last } = setup();
  const subscription = store.subscribe('/a', { read, intervalMs: 1_000 }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  await fake.setHidden(true);
  await fake.advance(5_000);
  assert.equal(reads(), 1);
  subscription.setBackground(true);
  await fake.settle();
  assert.equal(reads(), 2, '暂停期间已到期，打开后台读取即补读');
  await fake.advance(2_000);
  assert.equal(reads(), 4);
  subscription.setBackground(false);
  await fake.settle();
  assert.equal(last().status, 'paused');
  await fake.advance(5_000);
  assert.equal(reads(), 4);
});

test('live-resource：共享条目中要求后台读取的订阅者离开后，隐藏页面的读取暂停', async () => {
  const { fake, store, read, reads, snapshots, last } = setup();
  store.subscribe('/a', { read, intervalMs: 1_000 }, snapshot => snapshots.push(snapshot));
  const leave = store.subscribe('/a', { read, intervalMs: 1_000, background: true }, () => {});
  await fake.settle();
  await fake.setHidden(true);
  await fake.advance(2_000);
  assert.equal(reads(), 3);
  leave();
  await fake.settle();
  assert.equal(last().status, 'paused');
  await fake.advance(5_000);
  assert.equal(reads(), 3);
});

// A read that stays in flight until the test settles it; aborts are recorded.
function pendingReads() {
  const calls = [];
  const read = signal => new Promise((resolve, reject) => {
    const call = { resolve, reject, aborted: false };
    signal.addEventListener('abort', () => { call.aborted = true; reject(new Error('aborted')); });
    calls.push(call);
  });
  return { calls, read };
}

test('live-resource：重复切回只复核一次，保留同一份数据与时间，收到新响应前不标就绪', async () => {
  const { fake, store, snapshots, last } = setup();
  const { calls, read } = pendingReads();
  const leave = store.subscribe('/a', { read, intervalMs: 1000 }, snap => snapshots.push(snap));
  const original = { value: 42 };
  calls[0].resolve(original);
  await fake.settle();
  const at = last().receivedAt;
  await fake.setHidden(true);
  await fake.advance(60_000);
  assert.equal(last().status, 'paused');
  assert.equal(last().resuming, true);
  assert.equal(last().data, original);
  await fake.setHidden(false);
  await fake.setHidden(false);
  await fake.setOnline(true);
  assert.equal(calls.length, 2);
  assert.equal(last().status, 'loading');
  assert.equal(last().resuming, true);
  assert.equal(last().data, original);
  assert.equal(last().receivedAt, at);
  await fake.setHidden(true);
  assert.ok(calls[1].aborted);
  await fake.setHidden(false);
  assert.equal(last().resuming, true);
  calls[2].resolve({ value: 43 });
  await fake.settle();
  assert.equal(last().status, 'ready');
  assert.ok(!last().resuming);
  assert.equal(last().data.value, 43);
  assert.equal(last().receivedAt, 60_000);
  leave();
});

test('live-resource：显式读取、离线、失败重试与拒权不能伪装为静默恢复', async () => {
  const { fake, store, snapshots, last } = setup();
  const { calls, read } = pendingReads();
  store.subscribe('/a', { read, intervalMs: 1000 }, snap => snapshots.push(snap));
  await fake.setHidden(true);
  await fake.setHidden(false);
  assert.ok(!last().resuming);
  calls.at(-1).resolve(1);
  await fake.settle();
  await fake.setHidden(true);
  await fake.setHidden(false);
  assert.equal(last().resuming, true);
  calls.at(-1).reject(Object.assign(new Error('busy'), { status: 503 }));
  await fake.settle();
  assert.equal(last().status, 'error');
  assert.equal(last().data, 1);
  assert.ok(!last().resuming);
  await fake.setHidden(true);
  await fake.setHidden(false);
  assert.ok(!last().resuming);
  assert.equal(last().error.message, 'busy');
  store.commit('/a', 2);
  await fake.setHidden(true);
  await store.refresh('/a');
  await fake.setHidden(false);
  assert.ok(!last().resuming);
  store.commit('/a', 3);
  await fake.setHidden(true);
  await fake.setOnline(false);
  await fake.setHidden(false);
  await fake.setOnline(true);
  assert.ok(!last().resuming);
  store.commit('/a', 4);
  await fake.setHidden(true);
  await fake.setHidden(false);
  assert.equal(last().resuming, true);
  calls.at(-1).reject(Object.assign(new Error('denied'), { status: 403 }));
  await fake.settle();
  assert.equal(last().data, null);
  assert.equal(last().receivedAt, null);
  assert.ok(!last().resuming);
});

test('live-resource：后台读取时页面切到隐藏，在途读取不被中止、也不多发', async () => {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  const { calls, read } = pendingReads();
  const snapshots = [];
  store.subscribe('/a', { read, intervalMs: 1_000, background: true }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  assert.equal(calls.length, 1);
  await fake.setHidden(true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].aborted, false);
  calls[0].resolve(7);
  await fake.settle();
  assert.equal(snapshots.at(-1).data, 7);
  assert.equal(snapshots.at(-1).status, 'ready');
});

test('live-resource：读取在途时关闭后台读取会中止它，回到前台重读', async () => {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  const { calls, read } = pendingReads();
  const snapshots = [];
  const subscription = store.subscribe('/a', { read, intervalMs: 1_000, background: true }, snapshot => snapshots.push(snapshot));
  await fake.setHidden(true);
  await fake.settle();
  assert.equal(calls.length, 1);
  subscription.setBackground(false);
  await fake.settle();
  assert.equal(calls[0].aborted, true);
  assert.equal(snapshots.at(-1).status, 'paused');
  await fake.advance(5_000);
  assert.equal(calls.length, 1);
  await fake.setHidden(false);
  assert.equal(calls.length, 2);
});

test('live-resource：后台读取遇到 401 后不自动重试，隐藏与恢复都只显示失败', async () => {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  let reads = 0;
  const read = async () => { reads++; throw Object.assign(new Error('expired'), { status: 401 }); };
  const snapshots = [];
  const subscription = store.subscribe('/a', { read, intervalMs: 1_000, background: true }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  assert.equal(reads, 1);
  await fake.setHidden(true);
  await fake.advance(5_000);
  subscription.setBackground(false);
  subscription.setBackground(true);
  await fake.setHidden(false);
  await fake.advance(5_000);
  assert.equal(reads, 1);
  assert.equal(snapshots.at(-1).status, 'error');
});

test('live-resource：隐藏时带后台读取的订阅者加入已暂停的共享条目，立即恢复读取', async () => {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  let reads = 0;
  const read = async () => ++reads;
  const snapshots = [];
  store.subscribe('/a', { read, intervalMs: 60_000 }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  await fake.setHidden(true);
  assert.equal(snapshots.at(-1).status, 'paused');
  store.subscribe('/a', { read, intervalMs: 60_000, background: true }, () => {});
  await fake.settle();
  assert.equal(reads, 2);
  assert.equal(snapshots.at(-1).status, 'ready');
});

test('live-resource：读取失败后因隐藏暂停时保留错误，读成功才清空（系统更新据此判断连续读不到）', async () => {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  let fail = true;
  const read = async () => { if (fail) throw new Error('down'); return 1; };
  const snapshots = [];
  store.subscribe('/a', { read, intervalMs: 1_000 }, snapshot => snapshots.push(snapshot));
  await fake.settle();
  await fake.setHidden(true);
  assert.equal(snapshots.at(-1).status, 'paused');
  assert.equal(snapshots.at(-1).error?.message, 'down');
  fail = false;
  await fake.setHidden(false);
  assert.equal(snapshots.at(-1).status, 'ready');
  assert.equal(snapshots.at(-1).error, null);
});

test('live-resource 与系统更新的后台读取条件串联：连续读不到满 10 分钟后停读，不因暂停状态反复重开', async () => {
  const { readsInBackground, BACKGROUND_SILENCE_MS } = await import('../src/operations/update-view.ts');
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  let reads = 0, down = true;
  const read = async () => { reads++; if (down) throw new Error('502'); return 1; };
  let snapshot = null;
  // 照 UpdateStatus：每次快照后按保留的错误与上次成功时间算 silentMs，下一拍调整后台开关。
  const subscription = store.subscribe('/api/update', { read, intervalMs: 2_000, background: true }, next => { snapshot = next; });
  const drive = () => {
    const silentMs = snapshot.error ? fake.env.now() - (snapshot.receivedAt ?? 0) : 0;
    const offline = snapshot.status === 'error' || snapshot.status === 'offline';
    subscription.setBackground(readsInBackground({ view: null, offline, busy: null, watched: 'job-1', loaded: 'v0.70.1' }, silentMs));
  };
  await fake.settle();
  await fake.setHidden(true);
  for (let i = 0; i < 400; i++) { drive(); await fake.advance(2_000); }
  assert.ok(fake.env.now() > BACKGROUND_SILENCE_MS);
  const stopped = reads;
  for (let i = 0; i < 200; i++) { drive(); await fake.settle(); }
  await fake.advance(60_000);
  drive(); await fake.settle();
  assert.equal(reads, stopped, '停读后不再发读取');
  assert.equal(snapshot.status, 'paused');
  assert.ok(stopped >= BACKGROUND_SILENCE_MS / 2_000 && stopped <= BACKGROUND_SILENCE_MS / 2_000 + 3, `停读前读了 ${stopped} 次（应在后台按 2 秒间隔读满 10 分钟）`);
  // 服务恢复后回到前台：读到结果清空错误，再隐藏时照常按间隔后台读取。
  down = false;
  await fake.setHidden(false);
  assert.equal(snapshot.error, null);
  drive(); await fake.settle();
  await fake.setHidden(true);
  const resumed = reads;
  for (let i = 0; i < 5; i++) { drive(); await fake.advance(2_000); }
  assert.equal(reads - resumed, 5);
});

test('例行轮询保留就绪状态，未完成的读取不延长上次快照的复用时间', async () => {
  const { fake, store, snapshots, last } = setup();
  let attempts = 0, complete;
  const source = { intervalMs: 1000, retain: { fresh: () => true },
    read: () => ++attempts === 1 ? Promise.resolve(1) : new Promise(resolve => { complete = resolve; }) };
  const leave = store.subscribe('/a', source, value => snapshots.push(value));
  await fake.settle();
  const count = snapshots.length;
  await fake.advance(1000);
  assert.equal(attempts, 2);
  assert.equal(snapshots.length, count);
  assert.equal(last().status, 'ready');
  leave();
  complete(2);
  store.subscribe('/a', source, value => snapshots.push(value));
  assert.equal(last().status, 'loading');
  assert.equal(last().data, null);
});

test('失效谓词覆盖全部公开/纸面复用路径，且不误伤告警或写操作接口', () => {
  assert.equal(isVarScreenerKey('/api/var-screener'), true);
  assert.equal(isVarScreenerKey('/api/var-screener/funding-stats?window=24h'), true);
  assert.equal(isVarScreenerKey('/api/var-screener-other'), false);

  assert.equal(isApyxKey('/api/apyx'), true);
  assert.equal(isApyxKey('/api/apyx/history'), true);
  assert.equal(isApyxKey('/api/apyx/history?range=7d'), true);
  assert.equal(isApyxKey('/api/apyx/refresh'), false);

  assert.equal(isOptionsIvKey('/api/options/iv'), true);
  assert.equal(isOptionsIvKey('/api/options/iv?currency=BTC&window=90d'), true);
  assert.equal(isOptionsIvKey('/api/options/iv/alerts'), false, '告警配置不纳入 IV 展示缓存失效');

  assert.equal(isNewsKey('/api/news'), true);
  assert.equal(isNewsKey('/api/news/moves'), true);
  assert.equal(isNewsKey('/api/monitor/state'), false);

  assert.equal(isFundingBookKey('/api/fundingbook/state'), true);
  assert.equal(isFundingBookKey('/api/fundingbook/round?id=2'), false);

  assert.equal(isFundingArbKey('/api/funding-arb/state'), true);
  assert.equal(isFundingArbKey('/api/funding-arb/detail?symbol=BTC'), true);
  assert.equal(isFundingArbKey('/api/funding-arb/multi-leg'), true);
  assert.equal(isFundingArbKey('/api/funding-arb/multi-leg?legs=4'), true);
  assert.equal(isFundingArbKey('/api/funding-arb/alerts'), false);
});

test('5 处 retain 与失效守卫：有效期内秒开复用、超期后台刷新、停用/401/403/423 清除保留', async () => {
  const fake = fakeEnvironment();
  await fake.advance(10_000);
  const store = createResourceStore(fake.env);
  let ivCalls = 0, alertCalls = 0, newsCalls = 0, movesCalls = 0;

  const ivSource = {
    intervalMs: 30_000,
    retain: { history: true, fresh: (v, now) => v.at <= now && now < v.at + 180_000 },
    read: async () => ({ at: fake.env.now(), seq: ++ivCalls }),
  };
  const alertsSource = {
    intervalMs: 60_000,
    read: async () => ({ rev: ++alertCalls }),
  };

  let lastIv = null, lastAlert = null;
  const leaveIv = store.subscribe('/api/options/iv?currency=BTC&window=90d', ivSource, s => { lastIv = s; });
  const leaveAlerts = store.subscribe('/api/options/iv/alerts', alertsSource, s => { lastAlert = s; });
  await fake.settle();
  assert.equal(lastIv.status, 'ready');
  assert.equal(lastAlert.status, 'ready');
  leaveIv();
  leaveAlerts();

  // 10s 内切回 IV 秒开免重复请求；告警无 retain 必须重新请求。
  await fake.advance(10_000);
  const leaveIv2 = store.subscribe('/api/options/iv?currency=BTC&window=90d', ivSource, s => { lastIv = s; });
  const leaveAlerts2 = store.subscribe('/api/options/iv/alerts', alertsSource, s => { lastAlert = s; });
  assert.equal(ivCalls, 1);
  assert.equal(lastIv.cached, true);
  assert.equal(lastIv.status, 'ready');
  assert.equal(lastAlert.data, null, '告警配置严禁跨切页缓存复用');
  await fake.settle();
  assert.equal(alertCalls, 2);
  leaveIv2();
  leaveAlerts2();

  // 423 / 模块关闭仅作废 IV 展示缓存，不影响非 retain 或 /alerts 在留存上的独立性；
  // 再验证 news / moves 保留与 404/403/401 失效。
  store.invalidate(isOptionsIvKey, Object.assign(new Error('模块关闭'), { status: 404 }));
  const leaveIv3 = store.subscribe('/api/options/iv?currency=BTC&window=90d', ivSource, s => { lastIv = s; });
  assert.equal(lastIv.data, null, '停用失效后切回不展示旧 IV 快照');
  await fake.settle();
  leaveIv3();

  const newsSource = {
    intervalMs: 2_000,
    retain: newsRetention,
    read: async () => ({
      connection: { state: 'open', since: fake.env.now() - 5_000, lastPushAt: fake.env.now(), closeCode: null, reconnects: 0 },
      rest: { at: fake.env.now(), error: null },
      items: [{ no: ++newsCalls }],
    }),
  };
  const movesSource = {
    intervalMs: 5_000,
    retain: movesRetention,
    read: async () => ({
      channels: [{ key: 'oi', name: 'OI', at: fake.env.now(), error: null }],
      loading: false,
      items: [{ no: ++movesCalls }],
    }),
  };

  let lastNews = null, lastMoves = null;
  const lNews = store.subscribe('/api/news', newsSource, s => { lastNews = s; });
  const lMoves = store.subscribe('/api/news/moves', movesSource, s => { lastMoves = s; });
  await fake.settle();
  lNews();
  lMoves();

  // 超过各自轮询间隔后切回：立即显示旧快照同时后台重读
  await fake.advance(6_000);
  const newsHistory = [], movesHistory = [];
  const lNews2 = store.subscribe('/api/news', newsSource, s => newsHistory.push(s));
  const lMoves2 = store.subscribe('/api/news/moves', movesSource, s => movesHistory.push(s));
  assert.equal(newsHistory[0].cached, true);
  assert.equal(newsHistory[0].status, 'loading');
  assert.equal(newsHistory[0].data.items[0].no, 1);
  assert.equal(movesHistory[0].cached, true);
  assert.equal(movesHistory[0].status, 'loading');
  assert.equal(movesHistory[0].data.items[0].no, 1);
  await fake.settle();
  assert.equal(newsHistory.at(-1).status, 'ready');
  assert.equal(newsHistory.at(-1).data.items[0].no, 2);
  assert.equal(movesHistory.at(-1).status, 'ready');
  assert.equal(movesHistory.at(-1).data.items[0].no, 2);
  lNews2();
  lMoves2();

  // 423 失效同时清空 /api/news 与 /api/news/moves 保留快照
  store.invalidate(isNewsKey, Object.assign(new Error('已停用'), { status: 423 }));
  let clearedNews = null, clearedMoves = null;
  const lNews3 = store.subscribe('/api/news', newsSource, s => { clearedNews = s; });
  const lMoves3 = store.subscribe('/api/news/moves', movesSource, s => { clearedMoves = s; });
  assert.equal(clearedNews.data, null);
  assert.equal(clearedMoves.data, null);
  await fake.settle();
  lNews3();
  lMoves3();
});

test('FundingBook 写入后提交与写途中卸载失效：切回绝不回显写前旧规划', async () => {
  const fake = fakeEnvironment();
  await fake.advance(10_000);
  const store = createResourceStore(fake.env);
  let serverVersion = 1;
  const makeState = (ver, extra = {}) => ({
    running: true,
    settings: { enabled: ver > 1 },
    venues: [],
    collect: { done: 0, total: 0, errors: [] },
    roundError: null,
    recovery: { settings: null, book: null },
    solving: false,
    lastRoundAt: null,
    nextRoundAt: null,
    legs: [],
    risk: null,
    round: ver === 1 ? { id: 1 } : { id: ver },
    rounds: [],
    book: null,
    checkedAt: fake.env.now(),
    ...extra,
  });
  const source = {
    intervalMs: 5_000,
    retain: fundingBookRetention,
    read: async () => makeState(serverVersion),
  };

  let snap = null;
  const leave1 = store.subscribe('/api/fundingbook/state', source, s => { snap = s; });
  await fake.settle();
  assert.equal(snap.data.round.id, 1);

  // 1) 在途写入期间执行 commit：直接成为当前值且作废旧读；切走再回拿到新值
  serverVersion = 2;
  store.commit('/api/fundingbook/state', makeState(2));
  assert.equal(snap.data.round.id, 2);
  leave1();
  await fake.advance(1_000);
  const leave2 = store.subscribe('/api/fundingbook/state', source, s => { snap = s; });
  assert.equal(snap.cached, true);
  assert.equal(snap.data.round.id, 2, 'commit 后的新规划留在缓存中');

  // 2) 写操作发起后用户立刻切走（先触发 leave1 记入旧快照，随后卸载清理调用 invalidate）
  leave2();
  store.invalidate(isFundingBookKey, null, true);
  await fake.advance(1_000);
  serverVersion = 3;
  let revisited = null;
  const leave3 = store.subscribe('/api/fundingbook/state', source, s => { revisited = s; });
  assert.equal(revisited.data, null, '写途中卸载必须作废旧保留，不回闪写前快照');
  await fake.settle();
  assert.equal(revisited.data.round.id, 3);
  leave3();

  // 时钟保护与 solving 边界
  const now = fake.env.now();
  assert.equal(fundingBookRetention.fresh(makeState(3, { checkedAt: now }), now), true);
  assert.equal(fundingBookRetention.fresh(makeState(3, { solving: true, checkedAt: now }), now), false);
  assert.equal(fundingBookRetention.fresh(makeState(3, { checkedAt: now + 1 }), now), false);
  assert.equal(fundingBookRetention.fresh(makeState(3, { checkedAt: now - FUNDINGBOOK_STALE_MS }), now), false);
  assert.equal(MOVES_STALE_MS, 90_000);
});

test('newsRetention 与 movesRetention：WS 断开、REST 异常、频道加载与时钟保护边界', () => {
  const T0 = 1_775_386_000_000;
  const flash = (connection = {}, rest = { at: T0, error: null }) => ({
    connection: { state: 'open', since: T0 - 5_000, lastPushAt: T0, closeCode: null, reconnects: 0, ...connection },
    rest,
    items: [],
  });
  assert.equal(newsRetention.history, true);
  assert.equal(newsRetention.fresh(flash(), T0 + 1_000), true);
  assert.equal(newsRetention.fresh(flash(), T0 - 1), false, '本机时钟落后于 REST 时间时过期');
  assert.equal(newsRetention.fresh(flash({ state: 'retrying' }), T0 + 1_000), false);
  assert.equal(newsRetention.fresh(flash({}, { at: null, error: null }), T0 + 1_000), false);
  assert.equal(newsRetention.fresh(flash({}, { at: T0, error: '503' }), T0 + 1_000), false);
  assert.equal(newsRetention.fresh(flash({ lastPushAt: T0 + 5_000 }), T0 + 1_000), false);

  const moves = (extra = {}) => ({
    channels: [{ key: 'oi', name: 'OI价格异动', at: T0, error: null }],
    loading: false,
    items: [],
    ...extra,
  });
  assert.equal(movesRetention.history, true);
  assert.equal(movesRetention.fresh(moves(), T0 + 10_000), true);
  assert.equal(movesRetention.fresh(moves(), T0 + MOVES_STALE_MS), false);
  assert.equal(movesRetention.fresh(moves(), T0 - 1), false);
  assert.equal(movesRetention.fresh(moves({ loading: true }), T0 + 1_000), false);
  assert.equal(movesRetention.fresh(moves({ channels: [] }), T0 + 1_000), false);
  assert.equal(movesRetention.fresh(moves({ channels: [{ key: 'oi', name: 'OI', at: T0, error: 'timeout' }] }), T0 + 1_000), false);
});

test('attachCoarseClock：隐藏标签页停止定时器，切回前台立即同步并重装周期，卸载完整清理', () => {
  let now = 1_000, hidden = false, nextId = 0, unlistenCount = 0;
  const timers = new Map();
  let onVis = () => {}, onPage = () => {};
  const ticks = [];
  const detach = attachCoarseClock(10_000, v => ticks.push(v), {
    now: () => now,
    hidden: () => hidden,
    setTimer: (cb, ms) => { const id = ++nextId; timers.set(id, { cb, ms }); return id; },
    clearTimer: id => { timers.delete(id); },
    listen: (v, p) => { onVis = v; onPage = p; return () => { unlistenCount++; }; },
  });

  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 10_000);
  now += 10_000;
  [...timers.values()][0].cb();
  assert.deepEqual(ticks, [11_000]);

  // 切到后台标签页：必须立即清除定时器，不再后台空转
  hidden = true;
  onVis();
  assert.equal(timers.size, 0, 'document.hidden=true 时必须清除 interval');

  // 回到前台：立刻同步时钟并重新挂载 interval
  now += 25_000;
  hidden = false;
  onVis();
  assert.deepEqual(ticks, [11_000, 36_000]);
  assert.equal(timers.size, 1);

  // pageshow（非隐藏）也同步并重置间隔
  now += 5_000;
  onPage();
  assert.deepEqual(ticks, [11_000, 36_000, 41_000]);
  assert.equal(timers.size, 1);

  // 卸载清理定时器与全部监听器
  detach();
  assert.equal(timers.size, 0);
  assert.equal(unlistenCount, 1);
});

test('useLiveResource 返回值在快照未变时经 useMemo 保持稳定引用（源码契约）', () => {
  const src = readFileSync(join(import.meta.dirname, '../src/use-live-resource.ts'), 'utf8');
  assert.match(src, /const INITIAL_LOADING:/);
  assert.match(src, /const INITIAL_PAUSED:/);
  assert.match(src, /return useMemo\(\(\) => \{\s*const status = [^;]+;\s*return \{ \.\.\.snapshot, status, refresh, commit \};\s*\}, \[snapshot, refresh, commit\]\);/);
});

test('页面层 memo 与红线边界：只对非交易台包 memo，实盘/持仓/盘口严禁加 retain', () => {
  const srcDir = join(import.meta.dirname, '../src');
  const app = readFileSync(join(srcDir, 'App.tsx'), 'utf8');
  // OverviewPage 为默认首页静态直连入口，用 memo(OverviewPageBase) 包裹；其余非交易台页经 lazy + memo(m.<Page>) 包裹。
  assert.match(app, /const OverviewPage = memo\(OverviewPageBase\)/, 'App.tsx 须用 memo 包裹静态入口 OverviewPage');
  for (const page of ['AnalyticsPage', 'StatusPage', 'AssetPositions', 'ApyxPage', 'FeishuAlertsPage', 'SettingsPage', 'NewsPage', 'FundingBookPage', 'ReplayPage']) {
    assert.match(app, new RegExp(`memo\\(m\\.${page}\\)`), `App.tsx 须用 memo 包裹 ${page}`);
  }
  for (const desk of ['OilPage', 'HynixPage', 'GoldOilPage', 'NativeSpreadPage', 'OptionsPage', 'MonitorPage', 'AssetPage', 'ChainArbPage']) {
    assert.doesNotMatch(app, new RegExp(`memo\\([^)]*${desk}`), `交易台/实时页 ${desk} 严禁裸加 memo`);
  }
  const ap = readFileSync(join(srcDir, 'asset/AssetPositions.tsx'), 'utf8');
  assert.equal(/\bretain\b/.test(ap), false, '实盘持仓页严禁启用 retain');
  assert.equal(/\bDate\.now\(\)/.test(ap), false, 'AssetPositions 不得在渲染期调 Date.now()');
  const rt = readFileSync(join(srcDir, 'settings/ReadTokenSettings.tsx'), 'utf8');
  assert.equal(/\bDate\.now\(\)/.test(rt), false, 'ReadTokenSettings 不得在渲染期调 Date.now()');
  const nd = readFileSync(join(srcDir, 'native-spread/NativeSpreadDetails.tsx'), 'utf8');
  assert.equal(/\bretain\b/.test(nd), false, '双边盘口详情严禁启用 retain');
  assert.match(nd, /export const NativeSpreadDetails = memo\(/);
  const iv = readFileSync(join(srcDir, 'options/OptionsIv.tsx'), 'utf8');
  assert.match(iv, /useLiveResource<IvAlertsView>\(IV_ALERTS_PATH,\s*\{[^}]*\}\)/);
  assert.doesNotMatch(iv, /IV_ALERTS_PATH[^}]*retain/);
});

test('live-resource：prefetch 孤儿条目切后台立刻回收、前台唤醒不重复拉取且 5s 无订阅自动清理', async () => {
  const fake = fakeEnvironment();
  const store = createResourceStore(fake.env);
  let reads = 0;
  let releasePending = null;
  let lastSignal = null;
  const read = async signal => {
    reads += 1;
    lastSignal = signal;
    return await new Promise(resolve => { releasePending = () => resolve({ v: reads }); });
  };

  // 1. 预取进行中切后台：立刻取消并回收孤儿条目，切回前台不会复活空条目
  store.prefetch('/api/risk/overview', { read });
  assert.equal(reads, 1);
  await fake.setHidden(true);
  assert.equal(lastSignal.aborted, true, '无订阅者的预取条目切后台必须立即中止');
  await fake.setHidden(false);
  assert.equal(reads, 1, '孤儿条目回收后切回前台不得触发重复拉取');

  // 2. 预取完成但无人订阅：前台再次唤醒（focus/online）不重复拉取，5s 后自动清理
  store.prefetch('/api/risk/overview', { read });
  assert.equal(reads, 2);
  releasePending();
  await fake.settle();
  assert.deepEqual(store.peek('/api/risk/overview')?.data, { v: 2 });
  await fake.setOnline(true);
  assert.equal(reads, 2, '未订阅的预取条目在前台唤醒时不得重新拉取');
  await fake.advance(5_000);
  assert.equal(store.peek('/api/risk/overview'), null, '5s 无人订阅后必须自动清理预取孤儿条目');
});

test('审计回归[#77 §七 P1-1, P1-2, P1-21]：!entry 时 refresh/commit 清理或更新 retained；AuditLogPage 分页共享代次/中止；PerpetualAlerts 四舍五入', async () => {
  const fake = fakeEnvironment();
  await fake.advance(10_000);
  const store = createResourceStore(fake.env);
  let version = 1;
  const historySource = {
    intervalMs: 30_000,
    retain: { history: true, fresh: () => true },
    read: async () => ({ v: version }),
  };
  const freshOnlySource = {
    intervalMs: 30_000,
    retain: { fresh: () => true },
    read: async () => ({ v: version }),
  };

  // 1. history:true 离开后进入 retained；无人订阅时调 refresh() 必须删除 retained，重进不复活写前旧快照
  let snap = null;
  const leave1 = store.subscribe('/api/retained-h', historySource, s => { snap = s; });
  await fake.settle();
  assert.equal(snap.data.v, 1);
  leave1();
  assert.equal(store.peek('/api/retained-h', historySource.retain)?.data?.v, 1);

  version = 2;
  await store.refresh('/api/retained-h');
  assert.equal(store.peek('/api/retained-h', historySource.retain), null, '!entry 时 refresh 必须清空 retained');
  const leave2 = store.subscribe('/api/retained-h', historySource, s => { snap = s; });
  assert.equal(snap.data, null, '重进时不得回显已作废的写前快照');
  await fake.settle();
  assert.equal(snap.data.v, 2);
  leave2();

  // 2. history:true 无人订阅时调 commit(newData)：更新 retained 为新数据且不抑制重进后的后台重拉
  version = 3;
  store.commit('/api/retained-h', { v: 25 });
  assert.equal(store.peek('/api/retained-h', historySource.retain)?.data?.v, 25);
  const seen = [];
  const leave3 = store.subscribe('/api/retained-h', historySource, s => { seen.push(s); });
  assert.equal(seen[0].data.v, 25, '重进首帧显示 commit 写入的新值而非旧值');
  assert.equal(seen[0].status, 'loading', 'nextReadAt 置零/负无穷，不得抑制后台重读');
  await fake.settle();
  assert.equal(seen.at(-1).data.v, 3);
  assert.equal(seen.at(-1).status, 'ready');
  leave3();

  // 3. history:false 无人订阅时调 commit()：直接删除 retained，重进必须重新读取
  let fSnap = null;
  const fLeave1 = store.subscribe('/api/retained-f', freshOnlySource, s => { fSnap = s; });
  await fake.settle();
  assert.equal(fSnap.data.v, 3);
  fLeave1();
  version = 4;
  store.commit('/api/retained-f', { v: 35 });
  assert.equal(store.peek('/api/retained-f', freshOnlySource.retain), null);
  const fLeave2 = store.subscribe('/api/retained-f', freshOnlySource, s => { fSnap = s; });
  assert.equal(fSnap.data, null);
  await fake.settle();
  assert.equal(fSnap.data.v, 4);
  fLeave2();

  // 4. AuditLogPage.tsx：loadFirstPage 与 loadOlder 共用 reqSeq + AbortController + signal（#77 §七 P1-2）
  const auditSrc = readFileSync(join(import.meta.dirname, '../src/settings/AuditLogPage.tsx'), 'utf8');
  assert.match(auditSrc, /const abortRef = useRef<AbortController \| null>\(null\)/);
  assert.match(auditSrc, /loadOlder = async \(\) => \{[\s\S]*?abortRef\.current\?\.abort\(\)[\s\S]*?const id = \+\+reqSeq\.current[\s\S]*?api<AuditQueryResult>\(url, \{ signal: controller\.signal \}\)[\s\S]*?if \(id !== reqSeq\.current \|\| controller\.signal\.aborted\) return/);

  // 5. PerpetualAlerts.tsx：minHitRatio 百分比展示用 Math.round 消除 29/57/58 浮点 stepMismatch（#77 §七 P1-21）
  const alertSrc = readFileSync(join(import.meta.dirname, '../src/monitor-perpetual/PerpetualAlerts.tsx'), 'utf8');
  assert.match(alertSrc, /value=\{numberValue\(Math\.round\(rule\.minHitRatio \* 100\)\)\}/);
  for (const pct of [29, 57, 58]) {
    assert.equal(Math.round((pct / 100) * 100), pct);
  }
});

test('Perf #6：readDisplayView 在 HTTP 204 时零 JSON.parse 返回原对象引用，增量补丁与失效后分配新引用；foregroundReadsAllowed 在隐藏页返回 false', async () => {
  invalidateReadViews();
  const { createHash } = await import('node:crypto');
  const versionOf = text => readVersion(createHash('sha256').update(text).digest('hex'), text.length);

  const text1 = JSON.stringify({ items: [{ symbol: 'BTC', spreadBps: 12.5 }], generatedAt: 1000 });
  const ver1 = versionOf(text1);
  const text2 = JSON.stringify({ items: [{ symbol: 'BTC', spreadBps: 14.0 }], generatedAt: 2000 });
  const ver2 = versionOf(text2);
  const prefixLen = text1.indexOf('12.5');
  const suffixStart = prefixLen + '12.5'.length;
  const delta12 = JSON.stringify([[0, prefixLen], text2.slice(prefixLen), []].slice(0, 2));

  let parseCalls = 0;
  const origParse = JSON.parse;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return origParse(...args);
  };
  try {
    const signal = new AbortController().signal;
    const first = await readDisplayView('/api/var-screener', async known => {
      assert.equal(known, '1');
      return new Response(text1, { status: 200, headers: { [READ_VERSION]: ver1 } });
    }, signal);
    assert.ok(parseCalls >= 1);
    const parsesAfterFirst = parseCalls;

    // HTTP 204 with unchanged version: 0 JSON.parse calls and exact same object reference (===)!
    const second = await readDisplayView('/api/var-screener', async known => {
      assert.equal(known, ver1);
      return new Response(null, { status: 204, headers: { [READ_VERSION]: ver1 } });
    }, signal);
    assert.equal(parseCalls, parsesAfterFirst, 'HTTP 204 版本未变时不得再次执行 JSON.parse');
    assert.equal(second, first, 'HTTP 204 必须原引用返回以保持下游 useMemo([data]) 100% 命中');

    // Delta patch 200: parses new view and updates cached reference for subsequent 204s.
    const third = await readDisplayView('/api/var-screener', async known => {
      assert.equal(known, ver1);
      return new Response(delta12, { status: 200, headers: { [READ_BASE]: ver1, [READ_VERSION]: ver2 } });
    }, signal);
    assert.notEqual(third, first);
    assert.equal(third.items[0].spreadBps, 14.0);
    const parsesAfterDelta = parseCalls;

    const fourth = await readDisplayView('/api/var-screener', async known => {
      assert.equal(known, ver2);
      return new Response(null, { status: 204, headers: { [READ_VERSION]: ver2 } });
    }, signal);
    assert.equal(parseCalls, parsesAfterDelta, '增量更新后的 204 同样零 JSON.parse 复用新引用');
    assert.equal(fourth, third);

    // After invalidation, known resets to '1' and a fresh object reference is parsed.
    invalidateReadViews('/api/var-screener');
    const fifth = await readDisplayView('/api/var-screener', async known => {
      assert.equal(known, '1');
      return new Response(text2, { status: 200, headers: { [READ_VERSION]: ver2 } });
    }, signal);
    assert.notEqual(fifth, third);
  } finally {
    JSON.parse = origParse;
    invalidateReadViews();
  }

  assert.equal(foregroundReadsAllowed(true, false), true);
  assert.equal(foregroundReadsAllowed(true, true), false, '隐藏标签页必须暂停后台深度核验请求');
  assert.equal(foregroundReadsAllowed(false, false), false);
});
