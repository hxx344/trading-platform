import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { exportPreferences, importPreferences, previewPreferences, workbenchPreferenceScript, preferenceBackupLimit } from '../../src/monitor-perpetual/perpetual-preferences-transfer.ts';

const prefix = 'market-monitor:perpetual';
const json = JSON.stringify;
const saved = {
  [prefix + ':v1']: json({ version: 2, search: 'BTC', favoritesOnly: true, favorites: ['BTC'], favoritePairs: [json(['BTC', 'bybit:BTCUSDT', 'gate:BTCUSDT'])], blockedPairs: [json(['ETH', 'bybit:ETHUSDT', 'gate:ETHUSDT'])] }),
  [prefix + '-manual-pairs:v1']: json({ version: 1, pairs: [{ id: 'pair', first: 'bybit:1000PEPE', second: 'gate:PEPE', firstFactor: 1000, secondFactor: 1 }] }),
  [prefix + '-scanner:v1']: json({ version: 3, categories: ['crypto'], columns: ['pair'], groupByBase: false }),
  [prefix + '-scanner-ranges:v1']: json({ spread: { min: '0.20', max: '0.90' } }),
  [prefix + '-scanner-sort:v1']: 'null',
  [prefix + '-capital-assumptions:v1']: json({ longLeverage: 4, shortLeverage: 6, marginBufferPercent: 10, holdingHours: 12 }),
  [prefix + '-principal:v1']: json({ version: 1, principal: 22000 }),
  [prefix + '-quality-budget:v1']: json({ version: 2, takerOverrides: { bybit: 0.1 }, slippagePercent: 0 }),
};
function store(entries = {}) {
  const data = new Map(Object.entries(entries)), reads = [];
  return { data, reads, getItem(key) { reads.push(key); return data.get(key) ?? null; }, setItem(key, value) { data.set(key, value); }, removeItem(key) { data.delete(key); } };
}

test('旧工作台只读导出与本站导出兼容，八项偏好立即可按原有格式恢复', () => {
  const old = store({ ...saved, secret: 'outside' });
  let backup;
  runInNewContext(workbenchPreferenceScript, { localStorage: old, copy: text => { backup = text; } });
  assert.deepEqual(old.reads.sort(), Object.keys(saved).sort());
  assert.equal(backup, exportPreferences(old));
  assert.ok(!backup.includes('outside'));
  const target = store(), preview = previewPreferences(backup, target);
  assert.equal(preview.length, 8);
  assert.equal(importPreferences(preview, false, target).length, 8);
  const get = suffix => JSON.parse(target.data.get(prefix + suffix));
  assert.deepEqual(get(':v1').favoritePairs, JSON.parse(saved[prefix + ':v1']).favoritePairs);
  assert.deepEqual(get(':v1').blockedPairs, JSON.parse(saved[prefix + ':v1']).blockedPairs);
  assert.equal(get('-manual-pairs:v1').pairs[0].firstFactor, 1000);
  assert.equal(get('-scanner:v1').groupByBase, false); assert.equal(get('-scanner-ranges:v1').spread.min, '0.20');
  assert.equal(get('-capital-assumptions:v1').shortLeverage, 6); assert.equal(get('-principal:v1').principal, 22000);
  assert.equal(get('-quality-budget:v1').takerOverrides.bybit, 0.1);
  assert.equal(get('-scanner-sort:v1'), null);
  assert.ok(previewPreferences(backup, target).every(item => item.same));
});

test('保留本机偏好，明确覆盖、并发变更和部分写入失败均可区分', () => {
  const principal = prefix + '-principal:v1', sort = prefix + '-scanner-sort:v1';
  const target = store({ [principal]: json({ version: 1, principal: 17000 }) });
  const backup = exportPreferences(store({ [sort]: 'null', [principal]: saved[principal] }));
  const preview = previewPreferences(backup, target);
  assert.deepEqual(importPreferences(preview, false, target).map(x => x.key), [sort]);
  assert.equal(JSON.parse(target.data.get(principal)).principal, 17000);
  const conflict = previewPreferences(backup, target);
  target.setItem(principal, json({ version: 1, principal: 38000 }));
  assert.throws(() => importPreferences(conflict, true, target), /其他页面/);
  assert.equal(JSON.parse(target.data.get(principal)).principal, 38000);
  importPreferences(previewPreferences(backup, target), true, target);
  assert.equal(JSON.parse(target.data.get(principal)).principal, 22000);
  const full = store(), change = previewPreferences(backup, full), write = full.setItem;
  full.setItem = (k, v) => { if (k === principal) throw new Error('quota'); write(k, v); };
  assert.throws(() => importPreferences(change, true, full), /quota/);
  assert.equal(full.data.size, 0);
});

test('超限、未知键和损坏的规则集在写入前拒绝', () => {
  const dest = store();
  const pack = entries => json({ format: 'perpetual-browser-preferences/v1', entries });
  for (const text of ['{', pack({}), pack({ constructor: '{}' }), pack({ token: '"fake"' }), pack({ [prefix + ':v1']: '[]' }),
    pack({ [prefix + ':v1']: '{"version":4}' }), pack({ [prefix + '-manual-pairs:v1']: '{"version":1,"pairs":["bad"]}' }), 'x'.repeat(preferenceBackupLimit + 1)]) {
    assert.throws(() => previewPreferences(text, dest));
  }
  assert.equal(dest.data.size, 0);
});

test('v5/v6 显示列与 v2/v3 稳健精选偏好可完整导入导出与迁移，旧工作台脚本保持 8 键不变', () => {
  const truthKey = prefix + '-truth:v1';
  const scannerKey = prefix + '-scanner:v1';
  const v2Truth = json({
    version: 2,
    targetNotional: 50_000,
    activePreset: 'crossex-funding-20k',
    excludeDelisting: true,
    fundingStability: {
      enabled: true, minPositiveRatio30d: 85, minPositiveRatio7d: 75,
      maxLongestNegativeDays30d: 1, maxDrawdown30dPercent: 0.1,
      requirePositiveNet30d: true, requirePositiveNet7d: true, requirePositiveCurrent8h: true,
    },
  });
  const v5Scanner = json({ version: 5, categories: ['crypto'], columns: ['pair', 'fundingStability30d'], groupByBase: true });
  const src = store({ [truthKey]: v2Truth, [scannerKey]: v5Scanner });
  const backup = exportPreferences(src);
  const dst = store();
  const preview = previewPreferences(backup, dst);
  assert.equal(preview.length, 2);
  importPreferences(preview, false, dst);
  const importedTruth = JSON.parse(dst.data.get(truthKey));
  assert.equal(importedTruth.version, 3);
  assert.equal(importedTruth.fundingStability.enabled, true);
  assert.equal(importedTruth.fundingStability.minPositiveRatio30d, 85);
  assert.equal(importedTruth.fundingStability.maxDrawdown30dPercent, 0.1);
  assert.equal(importedTruth.minFdvUsd, null);
  const importedScanner = JSON.parse(dst.data.get(scannerKey));
  assert.equal(importedScanner.version, 6);
  assert.deepEqual(importedScanner.columns, ['pair', 'fundingStability30d', 'fdv']);
  assert.equal(workbenchPreferenceScript.includes(truthKey), false);

  const v3Truth = json({
    version: 3,
    targetNotional: 20_000,
    activePreset: 'curated-high-fdv-low-vol',
    excludeDelisting: true,
    minFdvUsd: 1_000_000_000,
    maxMarketCapRank: 100,
    minWeakVolume24hUsd: 5_000_000,
    minWeakOiUsd: 5_000_000,
    allowUnsupportedOiByVolume: true,
    fundingStability: {
      enabled: true, minPositiveRatio30d: 80, minPositiveRatio7d: 70,
      maxLongestNegativeDays30d: 2, maxDrawdown30dPercent: 0.15,
      maxStdAnnPercent: 10, allowVarSampled: true,
      requirePositiveNet30d: true, requirePositiveNet7d: true, requirePositiveCurrent8h: true,
    },
  });
  const opportunity = { entry: 'either', breakEvenDays: 'custom', customDays: '5.5', longExchange: 'binance', shortExchange: 'okx' };
  const v6Scanner = json({ version: 6, categories: ['crypto'], columns: ['pair', 'fdv', 'fundingStability30d'], groupByBase: true, opportunity });
  const dst2 = store();
  importPreferences(previewPreferences(exportPreferences(store({ [truthKey]: v3Truth, [scannerKey]: v6Scanner })), dst2), false, dst2);
  const rtTruth = JSON.parse(dst2.data.get(truthKey));
  assert.equal(rtTruth.version, 3);
  assert.equal(rtTruth.activePreset, 'curated-high-fdv-low-vol');
  assert.equal(rtTruth.minFdvUsd, 1_000_000_000);
  assert.equal(rtTruth.fundingStability.maxStdAnnPercent, 10);
  assert.equal(rtTruth.fundingStability.allowVarSampled, true);
  assert.equal(JSON.parse(dst2.data.get(scannerKey)).version, 6);
  assert.deepEqual(JSON.parse(dst2.data.get(scannerKey)).opportunity, opportunity);
});

test('恢复 CrossEx 预设只在四所或五所及跨币选项一致时保留标签，手选范围优先', () => {
  const core = ['binance', 'okx', 'bybit', 'gate'];
  const all = [...core, 'hyperliquid'];
  for (const activePreset of ['crossex-funding-20k', 'crossex-spread-20k']) {
    for (const [exchanges, crossCurrency, includeHyperliquidInCrossEx, matches] of [
      [core, false, false, true], [all, true, true, true], [all, true, false, false],
      [core, true, false, false], [['gate', 'hyperliquid'], true, true, false],
    ]) {
      const src = store({
        [prefix + ':v1']: json({ version: 2, exchanges, crossCurrency }),
        [prefix + '-truth:v1']: json({ version: 3, activePreset, includeHyperliquidInCrossEx }),
      });
      const dst = store();
      importPreferences(previewPreferences(exportPreferences(src), dst), false, dst);
      assert.equal(JSON.parse(dst.data.get(prefix + '-truth:v1')).activePreset, matches ? activePreset : null);
      assert.deepEqual(JSON.parse(dst.data.get(prefix + ':v1')).exchanges, exchanges);
    }
  }
});
