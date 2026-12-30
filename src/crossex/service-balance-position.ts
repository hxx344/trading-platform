import { makerBase } from './client.ts';
import { D } from './guards.ts';
import { conflict, digest, type Ledger } from './ledger.ts';
import { accountPosFor, legacyKoruSymbol } from './pair.ts';
import type { Account, LegacyVenue, ShortVenue } from './types.ts';

const changed = () => conflict('持仓身份缺失或已变化，请重新预览一键平衡');

function identity(account: Account, venue: LegacyVenue) {
  const symbol = legacyKoruSymbol(venue);
  const qty = new D(account.positions[venue]);
  if (!qty.eq(accountPosFor(account, symbol))) throw changed();
  if (qty.isZero()) return null;
  const row = makerBase(account)?.positionsBySymbol[symbol];
  if (!row || typeof row[0] !== 'string' || typeof row[1] !== 'string' ||
      !/^[1-9]\d{0,39}$/.test(row[0]) || !/^[1-9]\d{12}$/.test(row[1]) ||
      Number(row[1]) > account.at + 1000) throw changed();
  return row;
}

// positionVersion 可能只覆盖部分腿。先从私有原始证据生成不可变摘要，不能从预览副本恢复或补授。
// latest 是全户快照。排队期间有新读数时，仅核对这两份合约，保留其他组合已经核实的份额。
export function legacyBalancePosition(s: Ledger, account: Account, short: ShortVenue, latest: Account | undefined,
  positionEpoch: ((symbol: string) => number) | undefined) {
  if (!positionEpoch || !s.binding?.uid || s.binding.uid !== account.uid || !s.bindingVersion || !s.job ||
      !/^[a-f0-9]{64}$/.test(account.positionVersion ?? '') || !latest || latest.uid !== account.uid ||
      !/^[a-f0-9]{64}$/.test(latest.positionVersion ?? '') || latest.at < account.at ||
      (!account.peerPositionsBySymbol && latest.positionVersion !== account.positionVersion)) throw changed();
  const legs = (['GATE', short] as const).map(venue => {
    const symbol = legacyKoruSymbol(venue);
    const qty = new D(account.positions[venue]);
    const total = qty.plus(account.peerPositionsBySymbol?.[symbol] ?? '0');
    const own = identity(account, venue);
    const raw = identity(latest, venue);
    if (!total.eq(latest.positions[venue]) || (own && (own[0] !== raw?.[0] || own[1] !== raw?.[1]))) throw changed();
    return [symbol, qty.toFixed(), total.toFixed(), raw, positionEpoch(symbol)];
  });
  return digest(JSON.stringify([s.bindingVersion, account.uid, s.job.id, s.job.batches, s.job.pendingHedge?.batchId,
    account.positionVersion, legs]));
}
