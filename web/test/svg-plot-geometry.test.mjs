import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bandPath, clampedBandY, inPlotDomain, linePath } from '../src/svg-plot-geometry.ts';

const identity = value => value;
const smoothLine = rows => linePath(rows, 'value', identity, identity, false, 'monotone');
const smoothArea = rows => bandPath(rows, 'value', 0, identity, identity, false, 'monotone');

test('monotone segments stay between their own samples and flatten at turns', () => {
  const rows = [[0, 1], [1, 100], [120, 101], [123, -5], [125, -5], [140, 4]]
    .map(([time, value]) => ({ time, value }));
  const line = smoothLine(rows);
  assert.ok(smoothArea(rows).startsWith(line + 'L'));
  const segments = line.split('C').slice(1).map(segment => segment.split(/[ ,]/).map(Number));
  assert.equal(segments.length, rows.length - 1);
  for (const [i, [x1, y1, x2, y2, x, y]] of segments.entries()) {
    const a = rows[i], b = rows[i + 1];
    assert.deepEqual([x, y], [b.time, b.value]);
    assert.ok(a.time <= x1 && x1 <= x2 && x2 <= b.time);
    for (const control of [y1, y2]) {
      assert.ok(control >= Math.min(a.value, b.value) && control <= Math.max(a.value, b.value));
    }
  }
  assert.ok(segments[1][1] > 100);
  assert.equal(segments[1][3], 101);
  assert.equal(segments[2][1], 101);
});

test('paired curves coincide up to the first withdrawal and stay parallel between withdrawals', () => {
  const rows = [[100, 0], [200, 0], [190, 110], [210, 110], [195, 120]]
    .map(([held, withdrawn], time) => ({ time, held, withdrawn, total: held + withdrawn }));
  const curve = { monotoneBy: 'withdrawn' };
  const total = linePath(rows, 'total', identity, identity, false, curve);
  const held = linePath(rows, 'held', identity, identity, false, curve);
  assert.equal(total.split('C')[1], held.split('C')[1]);
  const offsets = path => path.split('C')[3].split(' ').map(p => Number(p.split(',')[1]));
  const values = offsets(held);
  assert.deepEqual(offsets(total).map((n, i) => n - values[i]), [110, 110, 110]);
  assert.ok(bandPath(rows, 'total', 0, identity, identity, false, curve).startsWith(total + 'L'));
});

test('monotone lines and fills break at gaps, preserving isolated values and duplicate times', () => {
  const rows = [null, 2, NaN, 3, 4, Infinity, 7].map((value, time) => ({ time, value }));
  rows[4].time = rows[3].time;
  assert.equal(smoothLine([]), '');
  assert.equal(smoothLine(rows), 'M1.0,2.0L1.0,2.0M3.0,3.0L3.0,4.0M6.0,7.0L6.0,7.0');
  const area = smoothArea(rows);
  assert.equal(area.split('Z').length - 1, 3);
  assert.doesNotMatch(area, /NaN|Infinity/);
});

test('linear and stepped paths retain their original geometry with step taking precedence', () => {
  const rows = [{ time: 0, value: 3 }, { time: 1, value: 7 }];
  assert.equal(linePath(rows, 'value', identity, identity), 'M0.0,3.0L0.0,3.0L1.0,7.0');
  assert.equal(bandPath(rows, 'value', 0, identity, identity), 'M0.0,3.0L1.0,7.0L1.0,0.0L0.0,0.0Z');
  for (const curve of [undefined, 'monotone']) {
    assert.equal(linePath(rows, 'value', identity, identity, true, curve), 'M0.0,3.0L0.0,3.0H1.0V7.0');
    assert.equal(bandPath(rows, 'value', 0, identity, identity, true, curve), 'M0.0,3.0H1.0V7.0L1.0,0.0V0.0H0.0Z');
  }
});

test('inPlotDomain respects domain bounds regardless of order', () => {
  assert.equal(inPlotDomain(10, [-20, 20]), true);
  assert.equal(inPlotDomain(-20, [-20, 20]), true);
  assert.equal(inPlotDomain(20, [-20, 20]), true);
  assert.equal(inPlotDomain(20.1, [-20, 20]), false);
  assert.equal(inPlotDomain(-20.1, [-20, 20]), false);
  assert.equal(inPlotDomain(0, [10, -10]), true);
});

test('clampedBandY clamps zones to the plot rectangle', () => {
  const y = value => 200 - (value + 10) * 10;
  assert.deepEqual(clampedBandY(-5, 5, y, 20, 220), { y: 50, height: 100 });
  assert.deepEqual(clampedBandY(-20, 20, y, 20, 220), { y: 20, height: 200 });
  assert.deepEqual(clampedBandY(50, 60, y, 20, 220), { y: 20, height: 0 });
  assert.deepEqual(clampedBandY(-50, -40, y, 20, 220), { y: 220, height: 0 });
  assert.deepEqual(clampedBandY(5, -5, y, 20, 220), { y: 50, height: 100 });
  const invertedY = value => 20 + (value + 10) * 10;
  assert.deepEqual(clampedBandY(-5, 5, invertedY, 20, 220), { y: 70, height: 100 });
  assert.deepEqual(clampedBandY(5, -5, invertedY, 20, 220), { y: 70, height: 100 });
});

test('SvgPlot renders overlays outside clipPath without inline style attributes', () => {
  const source = readFileSync(join(import.meta.dirname, '../src/svg-plot.tsx'), 'utf8');
  assert.equal(/\sstyle=/.test(source), false, 'SvgPlot 不得写 JSX style= 属性');
  const clipStart = source.indexOf('<g clipPath={`url(#${clip})`}');
  assert.ok(clipStart >= 0);
  const clipTagRe = /<g(?:\s|>)|<\/g>/g;
  clipTagRe.lastIndex = clipStart;
  let depth = 0;
  let clipClose = -1;
  for (let match = clipTagRe.exec(source); match; match = clipTagRe.exec(source)) {
    depth += match[0] === '</g>' ? -1 : 1;
    if (depth === 0) {
      clipClose = match.index;
      break;
    }
  }
  const overlayIndex = source.indexOf('{overlay?.(');
  assert.ok(clipClose > clipStart && overlayIndex > clipClose, 'overlay 须位于绘图区 clipPath 之外');
});

test('长阶梯保留列内全部变化时刻、空缺与平台末端', () => {
  const rows = Array.from({ length: 1440 }, (_, time) => ({ time, v: time === 1 || time === 2 ? 99 : time === 6 ? null : 98 }));
  const path = linePath(rows, 'v', t => t / 2, v => 100 - v, true);
  assert.equal(path, 'M0.0,2.0L0.0,2.0H0.5V1.0H1.5V2.0H2.5M3.5,2.0L3.5,2.0H719.5');
});
