// 已核成交按账户、原生合约、方向及策略重放。原始账户键仅存在于内存分组中，不能写进返回对象。
import { fromUnits, units } from '../../decimal.ts';
import type { LegsMarketModule, LegsWindowSnapshot } from './legs-reader.ts';
import {
  finiteNum, isObj, round2,
  type OilAccountSettlement, type SharedHolding, type StrategyAttributionRow, type StrategyLegBalance,
} from './types.ts';

const ONE = units('1');
type Side = 'long' | 'short';
type Entry = {
  account: string; venue: string; symbol: string; side: Side;
  qty: bigint; cost: bigint; factor: bigint; gross: bigint; traded: bigint;
  closed: boolean; uncertain: boolean; seen: boolean; references: string[];
};
export type Booking = {
  account: string; venue: string; symbol: string; side: Side;
  qty: string; price: string | null; close: boolean; time: number | null;
  factor?: string; uncertain?: boolean; prior?: string; reference?: string;
};
const key = (a: string, symbol: string, side: Side) => JSON.stringify([a, symbol, side]);
const usd = (n: bigint) => round2(Number(fromUnits(n)));
export function positionLedger(start: number | null, end: number, truncated: boolean) {
  const lots = new Map<string, Entry>();
  let invalid = truncated;
  let count = 0;
  function add(b: Booking) {
    const id = key(b.account, b.symbol, b.side);
    const entry: Entry = lots.get(id) ?? {
      account: b.account, venue: b.venue, side: b.side, symbol: b.symbol,
      qty: 0n, cost: 0n, factor: 0n, traded: 0n, gross: 0n,
      closed: false, uncertain: truncated, seen: false, references: [],
    };
    lots.set(id, entry);
    if (b.reference && !entry.references.includes(b.reference)) {
      entry.references.push(b.reference);
      if (entry.references.length > 5) entry.references.shift();
    }
    try {
      const qty = units(b.qty);
      const factor = units(b.factor ?? '1');
      if (qty < 0n || factor <= 0n || !b.time || !Number.isSafeInteger(b.time) || b.time > end ||
          (entry.factor && entry.factor !== factor) || b.uncertain ||
          (b.prior !== undefined && units(b.prior) !== entry.qty)) entry.uncertain = true;
      if (qty <= 0n) return;
      entry.factor = factor;
      const price = b.price === null ? 0n : units(b.price);
      if (price <= 0n) entry.uncertain = true;
      const inRange = b.time !== null && b.time <= end && (start === null || b.time >= start);
      const amount = price * qty * factor; // 保持三次定点精度，最后才取美元
      if (inRange) {
        entry.seen = true;
        entry.traded += amount;
        count++;
      }
      if (!b.close) {
        entry.qty += qty;
        entry.cost += amount;
      } else if (entry.qty < qty) {
        entry.qty = entry.cost = 0n;
        entry.uncertain = true;
      } else {
        const released = entry.cost * qty / entry.qty;
        entry.cost -= released;
        entry.qty -= qty;
        if (inRange) {
          entry.gross += b.side === 'long' ? amount - released : released - amount;
          entry.closed = true;
        }
      }
    } catch { entry.uncertain = true; }
  }
  function apply(row: StrategyAttributionRow, alias: (id: string, venue: string) => string) {
    const entries = [...lots.values()].filter(e => e.qty > 0n || e.seen || e.uncertain);
    const incomplete = invalid || entries.some(e => e.uncertain);
    const balances: StrategyLegBalance[] = entries.slice(0, 250).map(e => ({
      account: alias(e.account, e.venue), contract: e.symbol, side: e.side,
      references: e.references, held: fromUnits(e.qty), uncertain: e.uncertain || invalid,
      cost: invalid || e.uncertain || !e.qty ? null : Number(fromUnits(e.cost / (e.qty * e.factor))),
      grossUsd: invalid || e.uncertain || !e.closed ? null : usd(e.gross / (ONE * ONE)),
      turnoverUsd: invalid || e.uncertain || !e.seen ? null : usd(e.traded / (ONE * ONE)),
    }));
    if (balances.length) row.balances = balances;
    if (entries.length > 250) row.notes.push('归属明细限前 250 行，合计按全部可用明细计算');
    if (incomplete && (row.enabled || entries.length)) row.notes.push('存在未核成交、期初缺口或账本截断，不能确认本策略成交损益');
    if (count && !incomplete) {
      row.turnoverUsd = usd(entries.reduce((sum, e) => sum + e.traded, 0n) / (ONE * ONE));
      if (entries.some(e => e.closed)) {
        row.grossPnlUsd = usd(entries.reduce((sum, e) => sum + e.gross, 0n) / (ONE * ONE));
      }
    }
    if (count || (incomplete && row.enabled) || balances.length) row.dataQuality = 'partial';
  }
  return { lots, add, apply, get invalid() { return invalid; }, invalidate() { invalid = true; }, get count() { return count; } };
}

export interface OilSnapshot { body: unknown; keys: string[] }
export function applyLegBalances(rows: StrategyAttributionRow[], history: LegsWindowSnapshot, oil: OilSnapshot | null,
    start: number | null, end: number, statements: OilAccountSettlement[]): SharedHolding[] {
  const ledgers = new Map<LegsMarketModule, ReturnType<typeof positionLedger>>();
  const aliases = new Map<string, string>();
  const lastFill = new Map<string, number>();
  const alias = (id: string, venue: string) => {
    if (!aliases.has(id)) aliases.set(id, venue + ' · ' + (aliases.size + 1));
    return aliases.get(id)!;
  };
  for (const module of ['oil','goldoil','hynix','native-spread'] as const) {
    const ledger = positionLedger(start, end, history.truncated || !!history.malformed);
    ledgers.set(module, ledger);
    const jobs = new Map(history.jobsByModule[module].map(j => [j.id, j]));
    const seen = new Set<string>();
    for (const op of history.opsByModule[module]) {
      if (op.filledQty === 0 && !op.uncertain && op.quantityText && /^0(?:\.0+)?$/.test(op.quantityText)) continue;
      const job = jobs.get(op.jobId);
      const leg = job?.legs.find(l => l.index === op.leg);
      if (!leg?.account || !leg.symbol || !leg.venue || !leg.account.startsWith(leg.venue + ':mainnet:') ||
          !job || (leg.side !== 'long' && leg.side !== 'short') || !['open','close'].includes(job.action ?? '')) {
        ledger.invalidate();
        continue;
      }
      const close = job.action === 'close';
      const first = !seen.has(job.id + '/' + leg.index);
      seen.add(job.id + '/' + leg.index);
      const shared = leg.symbol === 'CLUSDT' || leg.symbol === 'BZUSDT';
      if (shared) lastFill.set(leg.account, Math.max(lastFill.get(leg.account) ?? 0, op.lastCheckedAt ?? Infinity));
      ledger.add({
        account: leg.account, venue: leg.venue, symbol: leg.symbol, side: leg.side, close,
        reference: /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(job.id) ? job.id.slice(0, 8) + ' / ' + (leg.index + 1) : undefined,
        qty: op.quantityText ?? '0', price: op.priceText ?? null, time: op.lastCheckedAt,
        factor: leg.factor ?? '0',
        prior: first && !shared ? leg.baseline ?? 'unknown' : undefined,
        uncertain: op.uncertain || job.manual || !op.quantityText || !['USDC','USDT','USD','USDG'].includes(leg.settle ?? '') ||
          leg.orderSide !== ((leg.side === 'long') !== close ? 'buy' : 'sell'),
      });
    }
    const row = rows.find(r => r.module === module)!;
    if (module !== 'oil') {
      if (ledger.count) {
        row.tradeCount = ledger.count;
        row.enabled = true;
        row.notes = ['按执行库已核委托笔数统计，成本按同账户、同合约、同方向移动加权'];
      }
      ledger.apply(row, alias);
      if (row.balances) row.notes.push('按确认时点与成交均价计算已平毛额，未扣手续费与资金费');
    }
  }

  const a = ledgers.get('oil')!, b = ledgers.get('goldoil')!;
  const actual = new Map<string, Map<string, bigint>>();
  const sampled = new Map<string, number>();
  const observed = new Map<string, Pick<Entry, 'account' | 'venue' | 'symbol' | 'side'>>();
  const accounts = oil && isObj(oil.body) && Array.isArray(oil.body.accounts) ? oil.body.accounts : [];
  for (const [i, raw] of accounts.entries()) {
    const account = oil?.keys[i];
    if (!account || !isObj(raw) || typeof raw.venue !== 'string' || !account.startsWith(raw.venue + ':mainnet:')) continue;
    if (oil && isObj(oil.body) && Array.isArray(raw.symbols)) {
      const from = finiteNum(oil.body.start);
      const sync = isObj(raw.ledger) ? raw.ledger : null;
      const through = finiteNum(sync?.coveredUntil), updated = finiteNum(sync?.syncedAt), since = finiteNum(sync?.start);
      // 连接器只保证 [from, coveredUntil)，显示和导出最后已证实的毫秒。
      const ready = from !== null && since !== null && since <= from && through !== null && through > from &&
        through > (lastFill.get(account) ?? 0) && through <= end && end - through <= 600_000 &&
        updated !== null && updated >= through && updated <= end && !sync?.error && !sync?.failedAt;
      for (const item of raw.symbols) {
        if (!isObj(item) || (item.symbol !== 'CLUSDT' && item.symbol !== 'BZUSDT')) continue;
        const line: OilAccountSettlement = { account: alias(account, raw.venue), contract: item.symbol, start: from,
          through: through !== null && through > 0 ? through - 1 : null, realized: null, feeCost: null, funding: null, unassigned: null, note: '账单缺失、过期或尚未覆盖成交' };
        if (ready && typeof item.realized === 'string' && typeof item.fee === 'string' && typeof item.funding === 'string') {
          try {
            const realized = units(item.realized), fee = units(item.fee), funding = units(item.funding);
            line.unassigned = fromUnits(realized + fee + funding);
            line.realized = fromUnits(realized);
            line.feeCost = fromUnits(-fee);
            line.funding = fromUnits(funding);
            line.note = start === null || from > start ? '部分区间，待分配' : '待分配';
          } catch { line.note = '账单金额无效'; }
        }
        statements.push(line);
      }
    }
    if (!isObj(raw.positions)) continue;
    const at = finiteNum(raw.positions.receivedAt);
    const positions = raw.positions.rows;
    if (!at || at < (lastFill.get(account) ?? 0) || at > end || end - at > 120000 || raw.positions.error || !Array.isArray(positions)) continue;
    const quantities = new Map<string, bigint>();
    try {
      for (const p of positions) {
        if (!isObj(p) || typeof p.symbol !== 'string' || (p.side !== 'long' && p.side !== 'short') ||
            typeof p.quantity !== 'string' || units(p.quantity) < 0n) throw new Error();
        const id = key(account, p.symbol, p.side);
        quantities.set(id, (quantities.get(id) ?? 0n) + units(p.quantity));
        observed.set(id, { account, venue: raw.venue, symbol: p.symbol, side: p.side });
      }
      actual.set(account, quantities);
      sampled.set(account, at);
    } catch { /* 整户缺证 */ }
  }
  for (const ledger of [a, b]) for (const [id, line] of ledger.lots) {
    if (line.symbol === 'CLUSDT' || line.symbol === 'BZUSDT') observed.set(id, line);
  }
  const result: SharedHolding[] = [];
  let mixed = !!oil;
  // 期末仓位相符也不能排除期间外部往返。生产账户账单无策略编号，只列独立委托毛额。
  for (const [id, line] of observed) {
    const oilLeg = a.lots.get(id), goldLeg = b.lots.get(id);
    const oilQty = oilLeg?.qty ?? 0n, goldQty = goldLeg?.qty ?? 0n;
    const remote = actual.get(line.account);
    const qty = remote ? remote.get(id) ?? 0n : null;
    const uncertain = a.invalid || b.invalid || !!oilLeg?.uncertain || !!goldLeg?.uncertain ||
      qty === null || qty < oilQty + goldQty;
    if (uncertain && (goldLeg || oilLeg)) mixed = true;
    if (goldLeg && (goldLeg.seen || goldQty || goldLeg.uncertain)) mixed = true;
    if (qty !== null && qty !== oilQty + goldQty) mixed = true;
    if (!oilQty && !goldQty && !qty && !oilLeg?.seen && !goldLeg?.seen && !oilLeg?.uncertain && !goldLeg?.uncertain) continue;
    result.push({
      account: alias(line.account, line.venue), contract: line.symbol, side: line.side, sampledAt: sampled.get(line.account) ?? null,
      oil: fromUnits(oilQty), goldoil: fromUnits(goldQty), actual: qty === null ? null : fromUnits(qty),
      external: uncertain || qty === null ? null : fromUnits(qty - oilQty - goldQty), uncertain,
    });
  }
  const oilRow = rows.find(r => r.module === 'oil')!;
  if (mixed && (oilRow.enabled || a.count)) {
    oilRow.notes = ['账户账单无法逐笔区分策略，按原单列示已平毛额。账户资金费及净额见原油页'];
    oilRow.grossPnlUsd = oilRow.netPnlUsd = oilRow.fundingUsd = oilRow.feesUsd = null;
    oilRow.dataQuality = 'partial';
    oilRow.enabled = true;
    oilRow.tradeCount = a.count || null;
    a.apply(oilRow, alias);
  } else {
    const snapshot = { ...oilRow };
    a.apply(snapshot, alias);
    oilRow.balances = snapshot.balances;
    oilRow.turnoverUsd = snapshot.turnoverUsd;
  }
  return result;
}
