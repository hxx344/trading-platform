import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSafeChildEnv,
  createAiExecutionGate,
  withAiExecutionGate,
  type AiRunRequest,
} from '../src/ai/agy-runner.ts';

test('buildSafeChildEnv：只透传白名单环境变量并支持 TP_AI_HOME 优先回退', () => {
  const source = {
    PATH: '/usr/bin',
    HOME: '/home/default',
    TP_AI_HOME: '/var/lib/ai-shared',
    TP_OPTIONS_AI_HOME: '/var/lib/options-only',
    BINANCE_API_SECRET: 'super-secret',
    BYBIT_SECRET: 'never-leak',
  };
  const env = buildSafeChildEnv(source);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/var/lib/ai-shared');
  assert.equal('BINANCE_API_SECRET' in env, false);
  assert.equal('BYBIT_SECRET' in env, false);

  const fallback = buildSafeChildEnv({ PATH: '/usr/bin', TP_OPTIONS_AI_HOME: '/var/lib/options-only' });
  assert.equal(fallback.HOME, '/var/lib/options-only');
});

test('createAiExecutionGate + withAiExecutionGate：FIFO 串行互斥、排队取消与超时释放', async () => {
  const gate = createAiExecutionGate();
  const order: string[] = [];
  let releaseFirst!: () => void;
  let firstGateEntered!: () => void;
  const firstEnteredPromise = new Promise<void>(r => { firstGateEntered = r; });
  const runner = withAiExecutionGate({
    provider: 'stub',
    bin: 'stub',
    async run(req) {
      order.push(`start:${req.runId}`);
      if (req.runId === 'r1') {
        firstGateEntered();
        await new Promise<void>(done => { releaseFirst = done; });
      }
      order.push(`end:${req.runId}`);
      return { ok: true, output: { id: req.runId }, durationMs: 5 };
    },
  }, gate);

  const baseReq = (runId: string, signal: AbortSignal, timeoutMs = 5_000): AiRunRequest => ({
    runId,
    prompt: 'hello',
    schema: { type: 'object' },
    timeoutMs,
    signal,
  });

  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();

  const p1 = runner.run(baseReq('r1', c1.signal));
  await firstEnteredPromise;
  assert.equal(gate.busy, true);

  const p2 = runner.run(baseReq('r2', c2.signal));
  const p3 = runner.run(baseReq('r3', c3.signal));
  assert.equal(gate.queued, 2);

  // Cancel queued r2 while r1 is still active.
  c2.abort();
  const res2 = await p2;
  assert.equal(res2.ok, false);
  if (!res2.ok) assert.equal(res2.kind, 'cancelled');

  // Release r1; r3 should proceed immediately without r2 blocking.
  releaseFirst();
  const [res1, res3] = await Promise.all([p1, p3]);
  assert.equal(res1.ok, true);
  assert.equal(res3.ok, true);
  assert.deepEqual(order, ['start:r1', 'end:r1', 'start:r3', 'end:r3']);
  assert.equal(gate.busy, false);
  assert.equal(gate.queued, 0);
});

test('withAiExecutionGate：等待队列超时返回 timeout 且内层抛错后不死锁', async () => {
  const gate = createAiExecutionGate();
  let unblock!: () => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>(r => { entered = r; });

  const blocker = withAiExecutionGate({
    provider: 'stub',
    bin: 'stub',
    async run() {
      entered();
      await new Promise<void>(r => { unblock = r; });
      throw new Error('boom');
    },
  }, gate);

  const waiter = withAiExecutionGate({
    provider: 'stub',
    bin: 'stub',
    async run() {
      return { ok: true, output: {}, durationMs: 1 };
    },
  }, gate);

  const p1 = blocker.run({ runId: 'b1', prompt: 'p', schema: {}, timeoutMs: 5_000, signal: new AbortController().signal });
  await enteredPromise;

  const timedOut = await waiter.run({ runId: 'w1', prompt: 'p', schema: {}, timeoutMs: 30, signal: new AbortController().signal });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.kind, 'timeout');

  unblock();
  await assert.rejects(p1, /boom/);
  assert.equal(gate.busy, false);

  // Gate remains usable after inner throw.
  const ok = await waiter.run({ runId: 'w2', prompt: 'p', schema: {}, timeoutMs: 1_000, signal: new AbortController().signal });
  assert.equal(ok.ok, true);
});
