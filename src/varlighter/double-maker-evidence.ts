// 双边被动挂单「查无」委托归档前的账户证据：在簿挂单、成交记录、原账户（分片）实仓。
// 任何一项没读全都返回 null，由状态机保持待核（L039/L091/L093）。
import { fetchPositions } from './accounts.ts';
import { normalizeRiskSymbol, type DoubleMakerFreshAccountEvidence, type DoubleMakerOrderIntent } from './double-maker.ts';
import type { FetchLike } from './feeds.ts';
import { fetchHyperliquidClearinghousePositions, fetchHyperliquidOpenOrders, fetchHyperliquidUserFillsWindow } from './hl-private.ts';
import { cloidOf } from './orders.ts';

const FILL_CLOCK_SKEW_MS = 60_000;

export async function readHyperliquidAbsentEvidence(opts: {
  fetchImpl: FetchLike;
  user: string;
  dex: 'io' | 'xyz';
  coin: string;
  order: Pick<DoubleMakerOrderIntent, 'clientId' | 'oid' | 'createdAt'>;
  now: () => number;
  signalFor: () => AbortSignal;
}): Promise<DoubleMakerFreshAccountEvidence | null> {
  const { fetchImpl, user, dex, order, now, signalFor } = opts;
  const fetchedAt = now();
  const cloid = cloidOf(order.clientId);
  const isOwn = (row: { cloid: string | null; oid: number | null }) =>
    row.cloid === cloid || (order.oid !== null && row.oid === order.oid);

  const open = await fetchHyperliquidOpenOrders({ fetchImpl, user, dexes: [dex], signal: signalFor() });
  if (!open.complete) return null;
  const fills = await fetchHyperliquidUserFillsWindow({
    fetchImpl, user, startTime: order.createdAt - FILL_CLOCK_SKEW_MS, endTime: now() + FILL_CLOCK_SKEW_MS, now: now(), signal: signalFor(),
  });
  if (!fills.complete) return null;
  // 实仓最后读：挂单在前两次读取之间成交时，仍会反映在仓位里。
  const own = fills.fills.filter(isOwn);
  const qty = Number(own.reduce((sum, row) => sum + row.sz, 0).toFixed(10));
  const positions = await fetchHyperliquidClearinghousePositions({ fetchImpl, user, dex, now, signal: signalFor() });
  if (!positions) return null;
  return {
    fetchedAt,
    hasOpenOrderForClientId: open.orders.some(isOwn),
    hasFillForClientId: own.length > 0,
    ...(qty > 0 ? { ownFill: { qty, avgPrice: own.reduce((sum, row) => sum + row.sz * row.px, 0) / qty } } : {}),
    positionSize: positions.byCoin.get(opts.coin) ?? 0,
  };
}

/** Lighter 只在签名期限过后调用，那时委托不可能仍在簿，只需核对原子账户的实仓。 */
export async function readLighterAbsentEvidence(opts: {
  fetchImpl: FetchLike;
  venue: 'lighter' | 'rh';
  accounts: Parameters<typeof fetchPositions>[3];
  multiShard: boolean;
  order: Pick<DoubleMakerOrderIntent, 'symbol' | 'accountIndex'>;
  now: () => number;
  signalFor: () => AbortSignal;
}): Promise<DoubleMakerFreshAccountEvidence | null> {
  const { fetchImpl, venue, accounts, multiShard, order, now, signalFor } = opts;
  if (multiShard && order.accountIndex === undefined) return null;
  const fetchedAt = now();
  const snap = await fetchPositions(fetchImpl, signalFor(), venue, accounts, multiShard ? { aggregateLighterShards: true, now } : undefined);
  const rows = multiShard ? snap.lighterShardPositions?.[order.accountIndex!] : snap.positions;
  if (!rows) return null;
  const norm = normalizeRiskSymbol(order.symbol);
  return {
    fetchedAt,
    hasOpenOrderForClientId: false,
    hasFillForClientId: false,
    positionSize: rows.filter(p => normalizeRiskSymbol(p.symbol) === norm).reduce((sum, p) => sum + p.size, 0),
    ...(multiShard ? { accountIndex: order.accountIndex } : {}),
  };
}
