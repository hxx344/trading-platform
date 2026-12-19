// Entropy 下单复用授权核对的缓存（src/varlighter/agent-proof.ts，docs/dexspread.md 第 34 节）：
// 命中不再核对、过期重核、补核在途不拦单、失败与换凭据立即拦下已准备的单、有效期仍在发送时检查、在途核对去重。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentProofCache } from '../src/varlighter/agent-proof.ts';

interface Key { id: string }

function setup() {
  const state = { key: { id: 'a' } as Key | undefined, revision: 1 as number | undefined, failed: false, stopped: false, t: 1_000 };
  const cache = createAgentProofCache<Key>({
    same: (left, right) => left?.id === right.id,
    current: () => state.key,
    revision: () => state.revision,
    failed: () => state.failed,
    stopped: () => state.stopped,
    now: () => state.t,
  }, { freshMs: 60_000, refreshMs: 30_000 });
  let starts = 0, refreshes = 0;
  const pending: Array<(guard: () => void) => void> = [];
  const start = () => { starts++; return new Promise<() => void>(resolve => pending.push(resolve)); };
  const refresh = () => { refreshes++; };
  return { state, cache, start, refresh, pending, counts: () => ({ starts, refreshes }) };
}

const valid = () => {};

test('记住的核对在 60 秒内直接给守卫，不再核对；30 秒起顺带补核一次', async () => {
  const s = setup(), key = s.state.key!;
  s.cache.record(key, 1, s.state.t, 1, valid);
  s.state.t += 10_000;
  const guard = await s.cache.acquire(key, s.start, s.refresh);
  guard();
  assert.deepEqual(s.counts(), { starts: 0, refreshes: 0 });
  s.state.t += 25_000;
  (await s.cache.acquire(key, s.start, s.refresh))();
  assert.deepEqual(s.counts(), { starts: 0, refreshes: 1 });
});

test('满 60 秒后重新核对，已准备的守卫也不再放行', async () => {
  const s = setup(), key = s.state.key!;
  s.cache.record(key, 1, s.state.t, 1, valid);
  const old = await s.cache.acquire(key, s.start, s.refresh);
  s.state.t += 60_000;
  assert.throws(old, /失效或过期/);
  const next = s.cache.acquire(key, s.start, s.refresh);
  assert.equal(s.counts().starts, 1);
  s.pending[0]!(s.cache.guard(key));
  s.cache.record(key, 1, s.state.t, 1, valid);
  (await next)();
});

test('补核在途时已准备的守卫照常放行；补核失败（clear）后立即拦下', async () => {
  const s = setup(), key = s.state.key!;
  s.cache.record(key, 1, s.state.t, 1, valid);
  const guard = await s.cache.acquire(key, s.start, s.refresh);
  s.cache.track(key, new Promise(() => {}));
  guard();
  assert.equal(s.cache.needsRefresh(key), false, '在途时不再补核');
  s.cache.clear();
  assert.throws(guard, /失效或过期/);
});

test('有未恢复的失败、换凭据、代次变化或停止时，守卫都拦下', async () => {
  for (const change of [
    (st: ReturnType<typeof setup>['state']) => { st.failed = true; },
    (st: ReturnType<typeof setup>['state']) => { st.key = { id: 'b' }; },
    (st: ReturnType<typeof setup>['state']) => { st.revision = 2; },
    (st: ReturnType<typeof setup>['state']) => { st.stopped = true; },
  ]) {
    const s = setup(), key = s.state.key!;
    s.cache.record(key, 1, s.state.t, 1, valid);
    const guard = await s.cache.acquire(key, s.start, s.refresh);
    change(s.state);
    assert.throws(guard, /失效或过期/);
    assert.equal(s.cache.usable(key), false);
  }
});

test('授权有效期在缓存期内到期：发送时仍被拦下', async () => {
  const s = setup(), key = s.state.key!;
  let expired = false;
  s.cache.record(key, 1, s.state.t, 1, () => { if (expired) throw new Error('Entropy API 钱包授权已到期'); });
  const guard = await s.cache.acquire(key, s.start, s.refresh);
  guard();
  expired = true;
  assert.throws(guard, /已到期/);
});

test('没有可用结果时等同一凭据在途的那次，不重复核对', async () => {
  const s = setup(), key = s.state.key!;
  let resolve!: (guard: () => void) => void;
  const flight = new Promise<() => void>(r => { resolve = r; });
  s.cache.track(key, flight);
  const a = s.cache.acquire(key, s.start, s.refresh), b = s.cache.acquire(key, s.start, s.refresh);
  assert.equal(s.counts().starts, 0);
  s.cache.record(key, 1, s.state.t, 1, valid);
  resolve(s.cache.guard(key));
  (await a)();
  (await b)();
  await flight;
  await Promise.resolve();
  assert.equal(s.cache.needsRefresh(key), false, '结束后撤下在途，新结果未满 30 秒');
  s.state.t += 30_000;
  assert.equal(s.cache.needsRefresh(key), true);
});

test('在途的是别的凭据时当场核对；记录时刻晚于此刻（时钟回拨）不算新鲜', async () => {
  const s = setup(), key = s.state.key!;
  s.cache.track({ id: 'other' }, new Promise(() => {}));
  void s.cache.acquire(key, s.start, s.refresh);
  assert.equal(s.counts().starts, 1);
  const t = setup();
  t.cache.record(t.state.key!, 1, t.state.t + 5_000, 1, valid);
  assert.equal(t.cache.usable(t.state.key!), false);
});

test('观测到拒绝之后，此刻已发出的核对成功不再记下；之后发出的照常记下，与墙钟无关', () => {
  const s = setup(), key = s.state.key!;
  s.cache.record(key, 1, s.state.t, 1, valid);
  assert.equal(s.cache.usable(key), true);
  s.cache.deny(3);
  assert.equal(s.cache.usable(key), false);
  s.cache.record(key, 1, s.state.t, 3, valid);
  assert.equal(s.cache.usable(key), false, '拒绝时已发出的成功不记下');
  s.state.t -= 500;
  s.cache.record(key, 1, s.state.t, 4, valid);
  assert.equal(s.cache.usable(key), true, '时钟回拨后新发出的核对照常记下');
});

test('R3 P2-14：clear()/deny() 必须同步清理在途 flight，且复用 flight 响应调用方 AbortSignal', async () => {
  // 1) clear() 后不再复用旧挂起 flight，而是重新发起核对
  const s1 = setup(), key1 = s1.state.key!;
  let resolveOld!: (fn: () => void) => void;
  const oldFlight = new Promise<() => void>(r => { resolveOld = r; });
  s1.cache.track(key1, oldFlight);
  s1.cache.clear();
  const nextGuard = s1.cache.acquire(key1, s1.start, s1.refresh);
  assert.equal(s1.counts().starts, 1, 'clear() 后应清掉旧 flight 并重新核对');
  s1.pending[0]!(valid);
  await nextGuard;
  resolveOld(valid);

  // 2) deny() 后同样清理在途 flight
  const s2 = setup(), key2 = s2.state.key!;
  s2.cache.track(key2, new Promise<() => void>(() => {}));
  s2.cache.deny(5);
  const afterDeny = s2.cache.acquire(key2, s2.start, s2.refresh);
  assert.equal(s2.counts().starts, 1, 'deny() 后应清掉旧 flight 并重新核对');
  s2.pending[0]!(valid);
  await afterDeny;

  // 3) 复用在途 flight 时调用方 AbortSignal 中止立即 reject（不卡死）
  const s3 = setup(), key3 = s3.state.key!;
  s3.cache.track(key3, new Promise<() => void>(() => {}));
  const ac = new AbortController();
  const reused = s3.cache.acquire(key3, s3.start, s3.refresh, ac.signal);
  assert.equal(s3.counts().starts, 0, '未中止前应复用现有 flight');
  ac.abort(new Error('caller cancelled'));
  await assert.rejects(() => reused, /caller cancelled|中止/);

  // 4) 已中止的 signal 立即 reject 且不发起核对
  const acAlready = new AbortController();
  acAlready.abort(new Error('already aborted'));
  await assert.rejects(() => s3.cache.acquire(key3, s3.start, s3.refresh, acAlready.signal), /already aborted|中止/);
  assert.equal(s3.counts().starts, 0);
});
