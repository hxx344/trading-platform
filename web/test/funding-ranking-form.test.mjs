import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ALL_FUNDING_RANKING_QUERY,
  buildFundingRankingPath,
  CURATED_FUNDING_RANKING_QUERY,
  formatRankingCompactUsd,
  FUNDING_RANKING_BASE_PATH,
  FUNDING_RANKING_PREFS_KEY,
  loadFundingRankingPrefs,
  parseFundingRankingPrefs,
  saveFundingRankingPrefs,
} from '../src/monitor/funding-ranking-form.ts';

test('资金费率排行默认精选构造 URL，全市场返回零参数原路径', () => {
  assert.equal(CURATED_FUNDING_RANKING_QUERY.mode, 'curated');
  assert.equal(CURATED_FUNDING_RANKING_QUERY.excludeKraken, true);
  assert.equal(CURATED_FUNDING_RANKING_QUERY.allowUnsupportedOiByVolume, true);

  assert.equal(buildFundingRankingPath(ALL_FUNDING_RANKING_QUERY), FUNDING_RANKING_BASE_PATH);
  assert.equal(buildFundingRankingPath(CURATED_FUNDING_RANKING_QUERY), `${FUNDING_RANKING_BASE_PATH}?preset=curated`);
  assert.equal(
    buildFundingRankingPath({ mode: 'curated', allowUnsupportedOiByVolume: false, excludeKraken: false }),
    `${FUNDING_RANKING_BASE_PATH}?preset=curated&allowUnsupportedOiByVolume=0&excludeVenues=`,
  );
});

test('资金费率排行本机偏好记忆与异常存储安全回退精选', () => {
  const map = new Map();
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
  assert.deepEqual(loadFundingRankingPrefs(storage), CURATED_FUNDING_RANKING_QUERY);

  const custom = { mode: 'all', allowUnsupportedOiByVolume: false, excludeKraken: false };
  saveFundingRankingPrefs(custom, storage);
  assert.deepEqual(loadFundingRankingPrefs(storage), custom);

  assert.deepEqual(parseFundingRankingPrefs(null), CURATED_FUNDING_RANKING_QUERY);
  assert.deepEqual(parseFundingRankingPrefs([1]), CURATED_FUNDING_RANKING_QUERY);
  assert.deepEqual(parseFundingRankingPrefs({ mode: 'invalid', excludeKraken: 'yes' }), CURATED_FUNDING_RANKING_QUERY);

  map.set(FUNDING_RANKING_PREFS_KEY, '{bad');
  assert.deepEqual(loadFundingRankingPrefs(storage), CURATED_FUNDING_RANKING_QUERY);
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('quota'); } };
  assert.deepEqual(loadFundingRankingPrefs(broken), CURATED_FUNDING_RANKING_QUERY);
  assert.doesNotThrow(() => saveFundingRankingPrefs(custom, broken));
});

test('资金费率排行紧凑美元格式化边界', () => {
  assert.equal(formatRankingCompactUsd(null), '—');
  assert.equal(formatRankingCompactUsd(0), '—');
  assert.equal(formatRankingCompactUsd(2_500_000_000), '$2.50B');
  assert.equal(formatRankingCompactUsd(12_340_000), '$12.34M');
  assert.equal(formatRankingCompactUsd(45_600), '$45.6K');
  assert.equal(formatRankingCompactUsd(880), '$880');
});
