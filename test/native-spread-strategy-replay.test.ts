import assert from 'node:assert/strict';
import test from 'node:test';
import { spreadPercent, type NativeBooks } from '../src/native-contracts.ts';
import type { Quote } from '../src/contracts.ts';
import { checkOpenSource, decideNativeOpen, nativeOpenStrategy, type NativeOpenObservation } from '../src/native-spread/strategy.ts';

function firstTrigger(frames: readonly NativeOpenObservation[], decide: (frame: NativeOpenObservation) => ReturnType<typeof decideNativeOpen>) {
  for (const frame of frames) {
    const intent = decide(frame);
    if (intent) return { at: frame.monotonicAt, intent };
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
        wallAt: at,
        wallValidUntil: scenario === 'stale' && second === 25 ? at : at + 1_500,
        monotonicAt: at,
        monotonicValidUntil: at + 1_500,
        advanced: true,
        generations: [scenario === 'long reconnect' && second >= 25 ? 2 : 1, scenario === 'short reconnect' && second >= 25 ? 2 : 1],
        books: scenario === 'below' && second === 25 ? below : qualifying,
      });
    }
    assert.deepEqual(firstTrigger(frames, nativeOpenStrategy().create('1')), { at: 0, intent }, scenario);
    assert.deepEqual(firstTrigger(frames, nativeOpenStrategy('sustained-30s').create('1')), { at: expected * 1_000, intent }, scenario);
  }
});

test('持续回放要求单调和墙钟均接续原报价窗口', () => {
  const frame = (monotonicAt: number, wallAt: number): NativeOpenObservation => ({
    wallAt, wallValidUntil: wallAt + 10_001, monotonicAt, monotonicValidUntil: monotonicAt + 10_001,
    advanced: true, books: qualifying, generations: [1, 2],
  });
  const cases = [
    [25_000, 15_000], // 墙钟回拨
    [15_000, 25_000], // 单调时钟反向
    [31_000, 25_000], // 墙钟尚未报告的真实断档
    [25_000, 31_000], // 墙钟窗已过期
  ] as const;
  for (const [mono, wall] of cases) {
    const frames = [frame(0, 0), frame(10_000, 10_000), frame(20_000, 20_000), frame(mono, wall),
      ...[10_000, 20_000, 29_999, 30_000].map(delta => frame(mono + delta, wall + delta))];
    assert.equal(firstTrigger(frames, nativeOpenStrategy('sustained-30s').create('1'))?.at, mono + 30_000);
  }
});

test('可信序列回退失效，同源时间的良好序列可前进，重复沿用最早收包时间', () => {
  const quote: Quote = { venue: 'binance', symbol: 'BTCUSDT', ...qualifying[0], sourceTime: 100, receivedAt: 101, connectionGeneration: 2, sequence: 8, complete: true };
  const first = checkOpenSource(quote)!.book;
  assert.equal(checkOpenSource({ ...quote, sourceTime: 101, sequence: 7 }, first), null);
  assert.equal(checkOpenSource({ ...quote, ask: '100.1' }, first), null);
  assert.equal(checkOpenSource({ ...quote, sequence: 9 }, first)?.advanced, true);
  const duplicate = checkOpenSource({ ...quote, receivedAt: 110 }, first);
  assert.equal(duplicate?.advanced, false);
  assert.equal(duplicate?.book.receivedAt, 101);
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
