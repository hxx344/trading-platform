// The asset overview's cultivation realm (web/src/asset-cultivation.ts): floors, progress, the top and the edges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REALMS, cnyShort, cultivation } from '../web/src/asset/asset-cultivation.ts';

test('修为境界：门槛递增，从凝气一层到踏天', () => {
  assert.equal(REALMS[0].name, '凝气一层');
  assert.equal(REALMS[0].floor, 0);
  assert.equal(REALMS[14].name, '凝气十五层');
  assert.equal(REALMS.at(-1)?.name, '踏天');
  for (let i = 1; i < REALMS.length; i++) assert.ok(REALMS[i].floor > REALMS[i - 1].floor, REALMS[i].name);
});

test('修为境界：达到门槛即入该境，进度按两境门槛之间线性计算', () => {
  assert.deepEqual(cultivation(0), { realm: '凝气一层', step: '第一步', next: '凝气二层', remaining: 2000, progress: 0 });
  assert.equal(cultivation(99_999)?.realm, '凝气十五层');
  assert.equal(cultivation(100_000)?.realm, '筑基');
  const jindan = cultivation(1_250_000)!;
  assert.equal(jindan.realm, '结丹');
  assert.equal(jindan.next, '元婴');
  assert.equal(jindan.remaining, 750_000);
  assert.equal(jindan.progress, 0.5);
  assert.equal(cultivation(300_000_000)?.step, '第二步');
  assert.equal(cultivation(30_000_000_000)?.step, '第三步');
});

test('修为境界：踏天为顶；负数为凡人；非有限值不显示', () => {
  assert.deepEqual(cultivation(5e12), { realm: '踏天', step: '第三步', next: null, remaining: null, progress: 1 });
  assert.deepEqual(cultivation(-500), { realm: '凡人', step: '尚未入道', next: '凝气一层', remaining: 500, progress: 0 });
  assert.equal(cultivation(Number.NaN), null);
  assert.equal(cultivation(Number.POSITIVE_INFINITY), null);
});

test('修为境界：金额按万、亿显示', () => {
  assert.equal(cnyShort(8_500), '8,500');
  assert.equal(cnyShort(750_000), '75 万');
  assert.equal(cnyShort(123_456), '12.35 万');
  assert.equal(cnyShort(250_000_000), '2.5 亿');
  assert.equal(cnyShort(-20_000), '-2 万');
});
