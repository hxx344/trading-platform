import { validIdentity, validManualIdentity } from '../vendor/crossex/model.mjs';

export const fields = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error('公开行情字段无效');
  return value as Record<string, unknown>;
};
export function timestamp(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }

const identityKeys = ['exchange', 'symbol', 'base', 'rawBase', 'quoteCurrency', 'counterCurrency', 'settlementCurrency',
  'collateralCurrency', 'contractKind', 'crossexSymbol', 'multiplier', 'assetClass', 'identityVerified', 'identitySource',
  'identityScope', 'nativeUnit', 'comparable', 'marketId'] as const;
/** Public instrument identity only. Monitor quotes can also contain prices, account-independent annotations and other data. */
export function publicIdentity(quote: Record<string, unknown>) {
  return Object.fromEntries(identityKeys.filter(key => quote[key] !== undefined).map(key => [key, quote[key]]));
}
export function checkIdentity(input: unknown, scope: 'manual' | 'comparable' | 'either') {
  const q = fields(input, identityKeys);
  if (Object.values(q).some(value => !['string', 'number', 'boolean'].includes(typeof value) || String(value).length > 128)
    || q.marketId !== undefined && (!Number.isSafeInteger(q.marketId) || Number(q.marketId) < 0 || Number(q.marketId) > 99_999_999)
    || !(scope !== 'comparable' && validManualIdentity(q) || scope !== 'manual' && validIdentity(q))) throw new Error('CrossEx 公开合约身份无效');
  return q;
}
