// 公开资金费率排行前端查询构造与本地偏好记忆（默认「精选：高FDV强流动」，支持一键切换「全市场」）。
import { CURATED_DEFAULTS, CURATED_EXCLUDED_VENUES } from '../../../src/vendor/perpetual-curated.ts';

export const FUNDING_RANKING_BASE_PATH = '/api/monitor/perpetual/funding-ranking';
export const FUNDING_RANKING_PREFS_KEY = 'tp.fundingRanking.query.v1';

export interface FundingRankingQuery {
  mode: 'curated' | 'all';
  allowUnsupportedOiByVolume: boolean;
  excludeKraken: boolean;
}

export const CURATED_FUNDING_RANKING_QUERY: FundingRankingQuery = {
  mode: 'curated',
  allowUnsupportedOiByVolume: CURATED_DEFAULTS.allowUnsupportedOiByVolume,
  excludeKraken: (CURATED_EXCLUDED_VENUES as readonly string[]).includes('kraken'),
};

export const ALL_FUNDING_RANKING_QUERY: FundingRankingQuery = {
  mode: 'all',
  allowUnsupportedOiByVolume: true,
  excludeKraken: false,
};

export function buildFundingRankingPath(query: FundingRankingQuery): string {
  if (query.mode === 'all') return FUNDING_RANKING_BASE_PATH;
  const params = new URLSearchParams();
  params.set('preset', 'curated');
  if (!query.allowUnsupportedOiByVolume) params.set('allowUnsupportedOiByVolume', '0');
  if (!query.excludeKraken) params.set('excludeVenues', '');
  return `${FUNDING_RANKING_BASE_PATH}?${params.toString()}`;
}

function prefsStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

export function parseFundingRankingPrefs(raw: unknown): FundingRankingQuery {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...CURATED_FUNDING_RANKING_QUERY };
  const v = raw as Record<string, unknown>;
  const mode = v.mode === 'all' ? 'all' : 'curated';
  return {
    mode,
    allowUnsupportedOiByVolume: typeof v.allowUnsupportedOiByVolume === 'boolean'
      ? v.allowUnsupportedOiByVolume
      : CURATED_FUNDING_RANKING_QUERY.allowUnsupportedOiByVolume,
    excludeKraken: typeof v.excludeKraken === 'boolean'
      ? v.excludeKraken
      : CURATED_FUNDING_RANKING_QUERY.excludeKraken,
  };
}

export function loadFundingRankingPrefs(storage: Storage | null = prefsStorage()): FundingRankingQuery {
  try {
    const text = storage?.getItem(FUNDING_RANKING_PREFS_KEY);
    return text ? parseFundingRankingPrefs(JSON.parse(text)) : { ...CURATED_FUNDING_RANKING_QUERY };
  } catch {
    return { ...CURATED_FUNDING_RANKING_QUERY };
  }
}

export function saveFundingRankingPrefs(query: FundingRankingQuery, storage: Storage | null = prefsStorage()): void {
  try { storage?.setItem(FUNDING_RANKING_PREFS_KEY, JSON.stringify(query)); }
  catch { /* 忽略受限存储 */ }
}

export function formatRankingCompactUsd(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd) || usd <= 0) return '—';
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(2)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}
