import { VENUES, type Venue } from '../contracts.ts';

interface ClaimDb {
  prepare(sql: string): { all(): unknown[]; get(): unknown };
}

const cache = new WeakMap<ClaimDb, { exists: ReturnType<ClaimDb['prepare']>; rows?: ReturnType<ClaimDb['prepare']> }>();

/** 以发单时的完整账户为准，不能改用该交易所后来绑定的 UID。兼容尚未建 ADL 表的旧库。 */
export function nativeAdlClaims(db: ClaimDb) {
  let stmts = cache.get(db);
  if (!stmts) {
    stmts = { exists: db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_adl_incidents'") };
    cache.set(db, stmts);
  }
  if (!stmts.rows && !stmts.exists.get()) return [];
  stmts.rows ??= db.prepare("SELECT status, json FROM native_adl_incidents WHERE status IN ('reducing','awaiting_reconcile','manual_review')");
  const claims: { venue: Venue; accountKey: string; symbol: string }[] = [];
  for (const row of stmts.rows.all() as { status: string; json: string }[]) {
    const item = JSON.parse(row.json) as Record<string, unknown>;
    if (row.status === 'manual_review' && Number.isSafeInteger(item.acknowledgedAt)) continue;
    const symbol = item.symbol;
    if (typeof symbol !== 'string' || !symbol.trim()) throw new Error('ADL 事件缺少合约，暂停共享账户交易');
    for (const side of ['long', 'short']) {
      const venue = item[side + 'Venue'] as Venue, key = item[side + 'AccountKey'];
      if (!VENUES.includes(venue) || typeof key !== 'string' || !key.startsWith(venue + ':') || !key.split(':')[2]) {
        throw new Error('ADL 事件账户归属异常，暂停共享账户交易');
      }
      claims.push({ venue, accountKey: key, symbol });
    }
  }
  return claims;
}
