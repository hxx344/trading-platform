// Private to the already authorized asset history. The campaign start is the single key for this
// derived record. It never contributes coverage to either exchange endpoint.
import { createHash } from 'node:crypto';
import { CAP_YT_CAMPAIGN } from '../cap-yt/contracts.ts';
import type { CapCash } from '../cap-yt/cash.ts';
import { CAP_CASH_SOURCE, HISTORY_OVERLAP, type AccountHistory } from './history-cache.ts';
import { MAX_FILLS } from './positions-history.ts';

const START = CAP_YT_CAMPAIGN.startMs;
const stream = { instrument: 'CAPUSDT', source: CAP_CASH_SOURCE };
export type CashAccumulator = {
  short: string; long: string; average: string; mode: 'net' | 'hedge' | null;
  fees: string; realized: string; funding: string;
  trades: number; fundingEvents: number; bnbEstimated: boolean;
};
export type CashCheckpoint = {
  through: number; scope: string; stamp: string; signature: string; cash: CapCash;
  state: CashAccumulator; ids: string[]; keys: string[]; recent: string[];
};

export function cashBoundary(at: number) {
  return Math.max(START - 1, at - HISTORY_OVERLAP - 1);
}

// Reuse the replay only while both ledgers still contain the same underlying data. Compare raw
// segments without parsing / replaying each historical fill. Gaps are never certified by a summary.
export function cashStamp(history: AccountHistory, other: AccountHistory, scope: string, through: number) {
  if (through < START - 1) return null;
  const hash = createHash('sha256');
  for (const ledger of [history, other]) {
    const classic = ledger === history ? scope === 'um' : scope !== 'um';
    for (const kind of ['userTrades', 'income']) {
      const source = (classic ? '/fapi/v1/' : '/papi/v1/um/') + kind;
      hash.update(source);
      let next = START;
      for (const row of ledger.load({ instrument: 'CAPUSDT', source }, START, through)) {
        if (ledger === history && row.start > next) return null;
        next = row.end + 1;
        hash.update(row.start + '/' + row.end + '/' + row.data.length + '/').update(row.data);
      }
      if (ledger === history && next <= through) return null;
    }
  }
  return hash.digest('hex');
}

export function saveCashCheckpoint(history: AccountHistory, point: CashCheckpoint) {
  const payload = JSON.stringify(point);
  const digest = createHash('sha256').update(payload).digest('hex');
  history.save(stream, START, START, [{ payload, digest }], () => START, point.cash.at);
}

export function loadCashCheckpoint(history: AccountHistory, scope: string, at: number): CashCheckpoint | null {
  const rows = history.load(stream, START, START);
  if (rows.length !== 1) return null;
  try {
    const [{ payload, digest }] = JSON.parse(rows[0]!.data);
    if (typeof payload !== 'string' || createHash('sha256').update(payload).digest('hex') !== digest) return null;
    const point = JSON.parse(payload) as CashCheckpoint;
    const { state, cash, ids, keys, recent, through } = point;
    if (point.scope !== scope || cash.from !== START || !Number.isSafeInteger(cash.at) || cash.at < START || cash.at > at
      || through !== cashBoundary(cash.at) || through < START - 1 || typeof point.signature !== 'string'
      || ![cash.feesUsd, cash.fundingUsd, cash.realizedUsd, cash.netUsd].every(Number.isFinite)
      || Math.abs(cash.netUsd - (cash.feesUsd + cash.fundingUsd + cash.realizedUsd)) > 1e-6
      || ![cash.trades, cash.fundingEvents, state.trades, state.fundingEvents].every(n => Number.isSafeInteger(n) && n >= 0)
      || ![state.short, state.long, state.average, state.fees, state.funding, state.realized].every(v => typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v))
      || !['net', 'hedge', null].includes(state.mode) || typeof state.bnbEstimated !== 'boolean' || typeof cash.bnbEstimated !== 'boolean'
      || ![ids, keys, recent].every(a => Array.isArray(a) && a.every(v => typeof v === 'string'))
      || ids.length !== keys.length || keys.length + recent.length > MAX_FILLS) return null;
    // Only expose the public cash projection, even if a stored row contains additional fields.
    const { from, at: sampledAt, realizedUsd, fundingUsd, feesUsd, netUsd, trades, fundingEvents, bnbEstimated } = cash;
    point.cash = { from, at: sampledAt, realizedUsd, fundingUsd, feesUsd, netUsd, trades, fundingEvents, bnbEstimated };
    return point;
  } catch { return null; }
}
