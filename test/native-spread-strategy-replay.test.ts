import assert from 'node:assert/strict';
import test from 'node:test';
import { spreadPercent, type NativeBooks } from '../src/native-contracts.ts';
import { decideNativeOpen, nativeOpenStrategy, type NativeOpenObservation } from '../src/native-spread/strategy.ts';

function firstTrigger(frames: readonly NativeOpenObservation[], decide: (frame: NativeOpenObservation) => ReturnType<typeof decideNativeOpen>) {
  for (const frame of frames) {
    const intent = decide(frame);
    if (intent) return { at: frame.at, intent };
  }
  return null;
}

const qualifying: NativeBooks = [{ bid: '99.9', ask: '100' }, { bid: '101', ask: '101.1' }];
const below: NativeBooks = [qualifying[0], { bid: '100.999999', ask: '101.1' }];

test('原生价差离线回放：即时与持续 30 秒两个策略共享同一段双腿行情', () => {
  const intent = { action: 'open', reason: 'open_threshold', bounds: ['100', '101'] };
  const cases = [
    ['continuous', 30], ['below', 56], ['stale', 56],
    ['long reconnect', 55], ['short reconnect', 55], ['missing frames', 58],
  ] as const;
  for (const [scenario, expected] of cases) {
    const frames: NativeOpenObservation[] = [];
    for (let second = 0; second <= 60; second++) {
      if (scenario === 'missing frames' && second >= 25 && second < 28) continue;
      const at = second * 1_000;
      frames.push({
        at,
        validUntil: scenario === 'stale' && second === 25 ? at : at + 1_500,
        generations: [scenario === 'long reconnect' && second >= 25 ? 2 : 1, scenario === 'short reconnect' && second >= 25 ? 2 : 1],
        books: scenario === 'below' && second === 25 ? below : qualifying,
      });
    }
    assert.deepEqual(firstTrigger(frames, nativeOpenStrategy().create('1')), { at: 0, intent }, scenario);
    assert.deepEqual(firstTrigger(frames, nativeOpenStrategy('sustained-30s').create('1')), { at: expected * 1_000, intent }, scenario);
  }
});

test('持续策略在时钟回拨后重新开始计算 30 秒', () => {
  const frame = (at: number): NativeOpenObservation => ({ at, books: qualifying, validUntil: at + 10_001, generations: [1, 2] });
  const frames = [0, 10_000, 20_000, 15_000, 25_000, 35_000, 44_999, 45_000].map(frame);
  assert.equal(firstTrigger(frames, nativeOpenStrategy('sustained-30s').create('1'))?.at, 45_000);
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
