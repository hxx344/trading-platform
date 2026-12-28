import { VENUES, type Venue } from '../contracts.ts';

interface ClaimDb {
  prepare(sql: string): { all(): unknown[]; get(): unknown };
}

type Statement = ReturnType<ClaimDb['prepare']>;
const cache = new WeakMap<ClaimDb, { exists: Statement; rows?: Statement; startup?: Statement }>();
const recovered = new WeakSet<ClaimDb>();

/** 唯一写者已把旧版遗留的未决原单改回待核。之后走状态索引，不在每次互斥检查重扫已完成历史。 */
export function nativeAdlRecoveryFinished(db: ClaimDb) { recovered.add(db); }

export function openNativeAdlRows(db: ClaimDb) {
  let stmts = cache.get(db);
  if (!stmts) {
    stmts = { exists: db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_adl_incidents'") };
    cache.set(db, stmts);
  }
  if (!stmts.rows && !stmts.startup && !stmts.exists.get()) return [];
  const open = "SELECT status, json FROM native_adl_incidents WHERE status IN ('reducing','awaiting_reconcile','manual_review')";
  const order = ' ORDER BY updated_at DESC, rowid DESC';
  const statement = recovered.has(db) ? stmts.rows ??= db.prepare(open + order)
    : stmts.startup ??= db.prepare(open + ` OR (status='completed' AND json_valid(json) AND EXISTS (
        SELECT 1 FROM json_each(native_adl_incidents.json, '$.attempts') a
        WHERE json_extract(a.value, '$.state') IN ('sending','unknown')
      ))` + order);
  return statement.all() as { status: string; json: string }[];
}

/** 以发单时的完整账户为准，不能改用该交易所后来绑定的 UID。兼容尚未建 ADL 表的旧库。 */
export function nativeAdlClaims(db: ClaimDb) {
  const claims: { venue: Venue; accountKey: string; symbol: string }[] = [];
  for (const row of openNativeAdlRows(db)) {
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
