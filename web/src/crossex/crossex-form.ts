import type { LegacyVenue, PairConfig, ShortVenue } from '../../../src/crossex/types.ts';
import { LEGACY_VENUES } from '../../../src/crossex/types.ts';
import { isLegacyKoruPair, legacyKoruPair, PAIR_PRESETS, samePair } from '../../../src/crossex/pair.ts';

export { estimatePairBatchUsd } from '../../../src/crossex/pair-pricing.ts';
export { VENUE_NAME as VENUE } from '../../../src/crossex/pair.ts';
export const LEGACY_VENUE_LIST: readonly LegacyVenue[] = LEGACY_VENUES;
export const STATE_PATH = (short: ShortVenue, history = true, pair?: PairConfig, explicitPair = false) => {
  const qs = new URLSearchParams({ short });
  if (!history) qs.set('history', '0');
  if (pair) {
    const active = isLegacyKoruPair(pair) ? legacyKoruPair(short) : pair;
    const preset = PAIR_PRESETS.find(p => samePair(p, active));
    qs.set('pair', preset && !explicitPair ? preset.id : JSON.stringify(active));
  }
  return '/api/crossex/state?' + qs.toString();
};

const CREDENTIAL_PATTERN = /^[\x21-\x7e]{1,256}$/;

export function credentialsInputError(key: string, secret: string): string | null {
  const k = key.trim(), s = secret.trim();
  if (!k || !s) return '请填写 Gate API Key 和 Secret';
  if (!CREDENTIAL_PATTERN.test(k) || !CREDENTIAL_PATTERN.test(s)) return 'CrossEx API 密钥仅支持可见 ASCII 字符，长度 1 至 256';
  return null;
}

// 保持既有页面和测试的公共入口。各实现只直接依赖所需模块。
export * from './crossex-refusals.ts';
export * from './crossex-drafts.ts';
export * from './crossex-rebalance.ts';
export * from './crossex-ownership.ts';
export * from './crossex-leverage.ts';
export * from './crossex-recovery.ts';
export * from './crossex-risk.ts';
export * from './crossex-funding.ts';
export * from './crossex-positions.ts';
export { shareUnit, sizeLabel, num, formatDecimal, formatFee, formatFeeSummary, spreadTone } from './crossex-format.ts';
export * from './crossex-history.ts';
export * from './crossex-summary.ts';
