import assert from 'node:assert/strict';
import test from 'node:test';
import { spreadPercent, type NativeBooks } from '../src/native-spread/model.ts';
import { decideNativeOpen } from '../src/native-spread/strategy.ts';

/** The replay clock and the two book subscriptions provide the metadata around a native price decision. */
interface Observation {
  at: number;
  validUntil: number;
  longGeneration: number;
  shortGeneration: number;
  books: NativeBooks;
}

type Decision = (frame: Observation) => ReturnType<typeof decideNativeOpen>;

function sustained(decide: Decision, holdMs: number): Decision {
  let previous: Observation | undefined;
  let since: number | null = null;
  return frame => {
    if (previous && (frame.at < previous.at || frame.at >= previous.validUntil ||
      frame.longGeneration !== previous.longGeneration || frame.shortGeneration !== previous.shortGeneration)) since = null;
    previous = frame;
    const intent = decide(frame);
    if (!intent) {
      since = null;
      return null;
    }
    since ??= frame.at;
    return frame.at - since >= holdMs ? intent : null;
  };
}

function firstTrigger(frames: readonly Observation[], decide: Decision) {
  for (const frame of frames) {
    const intent = decide(frame);
    if (intent) return { at: frame.at, intent };
  }
  return null;
}

const qualifying: NativeBooks = [{ bid: '99.9', ask: '100' }, { bid: '101', ask: '101.1' }];
const below: NativeBooks = [qualifying[0], { bid: '100.999999', ask: '101.1' }];
const open: Decision = frame => frame.at < frame.validUntil ? decideNativeOpen(frame.books, '1') : null;

test('原生价差离线回放：即时与持续 30 秒两个策略共享同一段双腿行情', () => {
  const intent = { action: 'open', reason: 'open_threshold', bounds: ['100', '101'] };
  const cases = [
    ['continuous', 30], ['below', 56], ['stale', 56],
    ['long reconnect', 55], ['short reconnect', 55], ['missing frames', 58],
  ] as const;
  for (const [scenario, expected] of cases) {
    const frames: Observation[] = [];
    for (let second = 0; second <= 60; second++) {
      if (scenario === 'missing frames' && second >= 25 && second < 28) continue;
      const at = second * 1_000;
      frames.push({
        at,
        validUntil: scenario === 'stale' && second === 25 ? at : at + 1_500,
        longGeneration: scenario === 'long reconnect' && second >= 25 ? 2 : 1,
        shortGeneration: scenario === 'short reconnect' && second >= 25 ? 2 : 1,
        books: scenario === 'below' && second === 25 ? below : qualifying,
      });
    }
    assert.deepEqual(firstTrigger(frames, open), { at: 0, intent }, scenario);
    assert.deepEqual(firstTrigger(frames, sustained(open, 30_000)), { at: expected * 1_000, intent }, scenario);
  }
});

test('即时开仓用原始盘口精度比较负阈值，恰好达到时触发', () => {
  const long = { bid: '199', ask: '200' };
  const almost: NativeBooks = [long, { bid: '197.999999999999999999', ask: '198.1' }];
  assert.equal(spreadPercent('open', almost), '-1');
  assert.equal(decideNativeOpen(almost, '-1'), null);
  assert.deepEqual(decideNativeOpen([long, { bid: '198', ask: '198.1' }], '-1'), {
    action: 'open', reason: 'open_threshold', bounds: ['200', '198'],
  });
});
