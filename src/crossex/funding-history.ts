import { ContractError } from '../contracts.ts';
import { makerBase, optionalDecimal, ReadFailure } from './client.ts';
import type { ExecutionRecord, Ledger } from './ledger.ts';
import { accountPosFor, intentSymbol, openOrderSide, ownedQtyFor, pairKey } from './pair.ts';
import { D } from './pair-pricing.ts';
import type { Account, CrossExClient, PairConfig } from './types.ts';

type Row = Record<string, unknown>;
type Money = Record<string, string>;
export interface FundingPeriod {
  at: number; settlement: boolean; recordedAt: number; verified: boolean;
  a: Money; b: Money; net: Money;
}
export interface FundingHistory {
  key: string; bindingVersion: string; from: number; to: number; complete: boolean;
  periods: FundingPeriod[]; total: Money; unassigned: number; unmapped: number;
  positionsIncomplete?: boolean; ownershipPending?: boolean; conflicts?: number;
}
interface Source {
  currentSettlementsOnly?: boolean;
  ownershipPending?: () => boolean;
  canReadMore?: () => boolean;
  api: CrossExClient; pair: PairConfig; ledger: Ledger; scope: string; account: Account | null;
  executions: Map<string, ExecutionRecord[]>; from: number; to: number; observedAt: number; check: () => void;
}
interface Position { symbol: string; from: number; end?: number; closed?: string; side?: string }
const valid = (x: unknown): x is string => typeof x === 'string' && /^[1-9]\d{0,39}$/.test(x);
// 流水号只作不透明的去重键，持仓编号仍须单独核对。
const billId = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/.test(x);
const invalid = (message: string) => new ContractError(502, 'funding_history_invalid', message);
const limited = () => new ContractError(429, 'funding_rate_limited', '资金费账单查询已限频，请稍后刷新账单');
function ms(value: unknown) {
  return valid(value) && value.length === 13 ? Number(value) : 0;
}
function add(values: Money, coin: string, value: string) {
  values[coin] = new D(values[coin] ?? 0).plus(value).toFixed();
}

// 根组空仓后可换配对。只接受当前绑定下、两腿成交能对应到同一任务的仓位生命周期。
// 同一持仓编号曾由多组共用时，历史实收不能按今天的数量比例分摊。
type Holdings = Pick<Source, 'pair' | 'ledger' | 'scope' | 'account' | 'executions'>;
export function verifiedCurrentHoldings(s: Holdings) {
  const identities = s.account && makerBase(s.account)?.positionsBySymbol;
  if (!identities || identities[s.pair.legA.symbol]?.[0] === identities[s.pair.legB.symbol]?.[0]) return false;
  const owns = ownership(s);
  return [s.pair.legA, s.pair.legB].every(({ symbol }) => {
    const entry = identities[symbol];
    return entry && valid(entry[0]) && ms(entry[1]) > 0 && ms(entry[1]) <= s.account!.at &&
      owns({ symbol, from: ms(entry[1]) });
  });
}
function ownership(s: Holdings) {
  const floor = s.ledger.bindingExecFloor;
  const fills = new Map<string, { scope: string; rec: ExecutionRecord }[]>();
  const jobs = new Map<string, Set<string>>();
  const legs = [s.pair.legA, s.pair.legB];
  for (const [scope, records] of s.executions) {
    for (const rec of records) {
      if (floor === undefined || rec.rowid <= floor || !new D(rec.order.filled).gt(0)) continue;
      const symbol = intentSymbol(rec.order);
      const leg = legs.find(l => l.symbol === symbol);
      if (scope === s.scope && rec.jobId) {
        const symbols = jobs.get(rec.jobId) ?? new Set<string>();
        symbols.add(leg && rec.order.terminal && rec.order.reduceOnly === (rec.order.side !== openOrderSide(leg.side)) ? symbol : 'mismatch');
        jobs.set(rec.jobId, symbols);
      }
      if (leg) {
        const list = fills.get(symbol) ?? [];
        list.push({ scope, rec });
        fills.set(symbol, list);
      }
    }
  }
  for (const list of fills.values()) list.sort((a, b) => a.rec.order.at - b.rec.order.at);
  return (p: Position) => {
    const leg = legs.find(l => l.symbol === p.symbol);
    if (!leg || (p.side && p.side !== leg.side)) return false;
    const open = openOrderSide(leg.side);
    let entered = new D(0), exited = new D(0);
    // 只查该合约的持仓时间段，避免大账户的每个旧仓位都扫描整份执行账本。
    const list = fills.get(p.symbol) ?? [];
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.rec.order.at < p.from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < list.length; i++) {
      const { scope, rec } = list[i]!;
      const o = rec.order;
      if (p.end && o.at > p.end) break;
      if (scope !== s.scope || !o.terminal || o.reduceOnly !== (o.side !== open)) return false;
      const syms = rec.jobId && jobs.get(rec.jobId);
      if (!syms || syms.size !== 2 || !legs.every(l => syms.has(l.symbol))) return false;
      if (o.reduceOnly) {
        exited = exited.plus(o.filled);
        if (exited.gt(entered)) return false;
      } else {
        if (entered.gt(0) && exited.eq(entered)) return false;
        entered = entered.plus(o.filled);
      }
    }
    if (!entered.gt(0)) return false;
    if (p.end) return !!p.closed && entered.eq(exited) && exited.eq(p.closed);
    const owned = new D(ownedQtyFor(s.ledger, p.symbol));
    return !!s.account && !s.ledger.sharedSymbols?.includes(p.symbol) && owned.eq(accountPosFor(s.account, p.symbol))
      && owned.times(open === 'BUY' ? 1 : -1).gt(0) && entered.minus(exited).eq(owned.abs());
  };
}

export async function readFundingHistory(s: Source, mode?: 'display'): Promise<FundingHistory> {
  const { api, pair, ledger, from, to, observedAt, account } = s;
  // 条件退出不能使用仅供页面展示的格式兼容、补读或部分结果，即使误传 display。
  const display = mode === 'display' && !s.currentSettlementsOnly;
  const result: FundingHistory = { key: pairKey(pair), bindingVersion: ledger.bindingVersion, from, to,
    complete: true, periods: [], total: {}, unassigned: 0, unmapped: 0 };
  const positions = new Map<string, Position>();
  const legs = [pair.legA, pair.legB];
  const strictOwns = display ? undefined : ownership(s);
  const known = new Map<string, boolean>();
  function remember(id: string, position: Position) {
    const prior = positions.get(id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(position)) throw invalid('历史持仓编号冲突，请核对交易所持仓记录');
    positions.set(id, position);
  }
  for (const { symbol } of legs) {
    const identity = account && makerBase(account)?.positionsBySymbol[symbol];
    if (identity && valid(identity[0]) && ms(identity[1])) remember(identity[0], { symbol, from: ms(identity[1]) });
  }

  // 主账单仅对未收到响应的连接故障补读一次，固定原页和区间。限频、鉴权或内容异常均不重试。
  let retried = false;
  const readPage = async (page: number, symbol: string | undefined, start: number) => {
    if (!display) {
      s.check();
      if (!api.fundingPage || api.readBackoff?.()) throw new Error('读取受限');
      return symbol ? api.fundingPage(start, observedAt, page, symbol) : api.fundingPage(from, to, page);
    }
    if (!api.fundingPage) throw invalid('当前连接不支持资金费账单查询');
    for (;;) {
      s.check();
      if ((symbol || page > 1) && s.canReadMore?.() === false) return null;
      if (api.readBackoff?.()) {
        if (symbol) return null;
        throw limited();
      }
      try {
        return await api.fundingPage(start, symbol ? observedAt : to, page, symbol, 'display');
      } catch (error) {
        if (!(error instanceof ReadFailure) || error.auth || !error.transient) throw error;
        if (symbol) return null;
        if (api.readBackoff?.()) throw limited();
        if (retried || error.reason !== 'network') throw error;
        retried = true;
      }
    }
  };
  // 固定查询终点，检查跨页总量和偏移。截断时只提供已读小计。
  const scan = async (accept: (row: Row) => boolean, symbol?: string, positionFrom = from) => {
    let received = 0, total: number | null = null;
    for (let page = 1; page <= 8; page++) {
      // 账单按所选入账区间读取。为核对已平仓持仓号，需覆盖结算早于入账、平仓晚于区间的情况。
      const reply = await readPage(page, symbol, positionFrom);
      s.check();
      if (!reply) {
        if (!display) throw new Error('读取受限');
        // 剩余时间不足一页时停止翻页或补查，只列已读部分。
        result.complete = false;
        if (symbol) result.positionsIncomplete = true;
        return;
      }
      const { rows, headers: h } = reply;
      const pageLimit = h.limit ?? 1000;
      const expectedTotal = total ?? h.total;
      if (h.headerInvalid || h.hasContentRange || (h.offset !== null && h.offset !== received) ||
          (h.limit !== null && (h.limit > 1000 || rows.length > h.limit)) ||
          (page > 1 && total !== h.total)) result.complete = false;
      if (page === 1) total = h.total;
      let added = 0;
      for (const r of rows) {
        if (display && symbol && r.user_id == null) {
          result.complete = false;
          result.positionsIncomplete = true;
          continue;
        }
        if (!ledger.binding || r.user_id !== ledger.binding.uid) throw invalid('资金费账单账户不符，请核对连接');
        if (accept(r)) added++;
      }
      received += rows.length;
      if (rows.length !== added || (expectedTotal !== null && (expectedTotal < received || (rows.length < pageLimit && expectedTotal > received)))) {
        result.complete = false;
      }
      if ((total !== null && total === received) || rows.length < pageLimit) return;
      if (!added) break;
    }
    result.complete = false;
  };
  const bills = new Map<string, { pid: string; settled: number; created: number; coin: string;
    symbol: string | null; venue: string; value: string }>();
  const isId = display ? billId : valid;
  const coin = display ? /^[A-Z0-9][A-Z0-9_-]{0,31}$/ : /^[A-Z0-9]{1,16}$/;
  const reference = display ? /^([1-9]\d{0,39})[_:](\d{10}|\d{13})$/ : /^([1-9]\d{0,39})_(\d{10}|\d{13})$/;
  await scan(row => {
    const created = ms(row.create_time);
    if (!isId(row.id) || row.statement_type !== 'FUNDING_FEE' || !created || created < from || created > to) {
      throw invalid('资金费流水编号、类型或入账时间异常，请核对交易所账单');
    }
    const value = display ? optionalDecimal(row.change)
      : typeof row.change === 'string' && /^-?\d+(\.\d+)?$/.test(row.change) ? row.change : undefined;
    if (typeof row.coin !== 'string' || !coin.test(row.coin) || value === undefined ||
        typeof row.exchange_type !== 'string' || (display && !row.exchange_type)) {
      throw invalid('资金费流水金额、币种或场所异常，请核对交易所账单');
    }
    const ref = typeof row.business_id === 'string' && reference.exec(row.business_id);
    const settled = ref ? Number(ref[2]) * (ref[2].length === 10 ? 1000 : 1) : 0;
    if (settled > created) throw invalid('资金费结算时间晚于入账时间，请核对交易所账单');
    const bill = { pid: ref ? ref[1] : valid(row.business_id) ? row.business_id : '', settled, created, coin: row.coin,
      symbol: typeof row.symbol === 'string' && row.symbol ? row.symbol : null, venue: row.exchange_type, value };
    const prior = bills.get(row.id);
    if (prior && JSON.stringify(prior) !== JSON.stringify(bill)) throw invalid('资金费流水编号冲突，请核对交易所账单');
    bills.set(row.id, bill);
    return !prior;
  });

  // 账户级标识没有指定交易场所。仅页面可按完整合约补查，不能用币名或合约倍率猜测。
  const matchesVenue = (venue: string, exchange: string) => venue === exchange || (display && exchange === 'CROSSEX');
  const conflicts = new Set<string>();
  for (const { symbol, venue } of legs) {
    if (s.currentSettlementsOnly) break;
    const missing = [...bills.values()].filter(b => b.pid && matchesVenue(venue, b.venue) &&
      (!b.symbol || b.symbol === symbol) && !positions.has(b.pid));
    if (!missing.length) continue;
    const positionFrom = missing.reduce((earliest, b) => Math.min(earliest, b.settled || b.created), from);
    await scan(row => {
      if (row.symbol !== symbol || !valid(row.position_id)) throw invalid('历史持仓合约或编号不符，请核对交易所持仓记录');
      if (display && row.exchange_type != null && row.exchange_type !== venue && row.exchange_type !== 'CROSSEX') {
        conflicts.add(row.position_id);
        return true;
      }
      if (row.closed_type === 'PARTIAL_CLOSED') return true;
      const start = ms(row.create_time), end = ms(row.update_time);
      // 单向模式若只回 NONE，仍须由同任务两腿开平终态、方向、完整平仓量共同证明。
      const single = row.position_mode === 'SINGLE' && row.position_side === 'NONE';
      if (row.closed_type !== 'COMPLETE_CLOSED' || !start || end < start || end > observedAt ||
          typeof row.closed_qty !== 'string' || !/^\d+(\.\d+)?$/.test(row.closed_qty) ||
          (!single && row.position_side !== 'LONG' && row.position_side !== 'SHORT')) {
        result.complete = false;
        return true;
      }
      const seen = positions.has(row.position_id);
      remember(row.position_id, { symbol, from: start, end, closed: row.closed_qty,
        side: single ? undefined : String(row.position_side) });
      return !seen;
    }, symbol, positionFrom);
  }
  // 补查缺失时，流水本身也可能指向两个合约。只收集与两腿相关的编号，且只用于排除，不补认归属。
  if (display) {
    const targets = new Map<string, PairConfig['legA']>();
    for (const { pid, symbol } of bills.values()) {
      if (!pid || targets.has(pid)) continue;
      const expected = positions.get(pid)?.symbol ?? symbol;
      const leg = legs.find(l => l.symbol === expected);
      if (leg) targets.set(pid, leg);
    }
    for (const { pid, symbol, venue } of bills.values()) {
      const leg = targets.get(pid);
      if (leg && ((symbol && symbol !== leg.symbol) || !matchesVenue(leg.venue, venue))) conflicts.add(pid);
    }
  }
  const contractError = () => invalid('资金费合约冲突，请核对持仓与流水');
  const groups = new Map<string, FundingPeriod>();
  const settled = new Set<string>();
  if (display && s.ownershipPending?.()) result.ownershipPending = true;
  const owns = strictOwns ?? (result.ownershipPending ? () => false : ownership(s));
  for (const bill of bills.values()) {
    const position = positions.get(bill.pid);
    const symbol = bill.symbol ?? position?.symbol;
    const leg = legs.find(l => l.symbol === symbol);
    if (conflicts.has(bill.pid) || (position && position.symbol !== symbol) || (leg && !matchesVenue(leg.venue, bill.venue))) {
      if (!display) throw contractError();
      result.conflicts = (result.conflicts ?? 0) + 1;
      continue;
    }
    if (!symbol) {
      if (legs.some(l => matchesVenue(l.venue, bill.venue))) result.unmapped++;
      continue;
    }
    if (!leg) continue;
    if (position && !known.has(bill.pid)) known.set(bill.pid, owns(position));
    const at = bill.settled || bill.created;
    // 旧流水可能只返回持仓号。精确命中独占的持仓周期时可以计入实收，但不能推断结算时点。
    const verified = !!position && (bill.venue === leg.venue || !!bill.symbol) &&
      at >= position.from && at <= (position.end ?? to) && !!known.get(bill.pid);
    if (s.currentSettlementsOnly) {
      const key = bill.pid + '/' + at;
      if (!verified || !bill.settled || settled.has(key)) result.complete = false;
      settled.add(key);
    }
    if (!verified) result.unassigned++;
    const key = [at, verified, !!bill.settled].join('/');
    const entry: FundingPeriod = groups.get(key) ?? { at, settlement: !!bill.settled, recordedAt: bill.created,
      verified, a: {}, b: {}, net: {} };
    entry.recordedAt = Math.max(entry.recordedAt, bill.created);
    add(leg === pair.legA ? entry.a : entry.b, bill.coin, bill.value);
    add(entry.net, bill.coin, bill.value);
    if (verified) add(result.total, bill.coin, bill.value);
    groups.set(key, entry);
  }
  if (result.conflicts) {
    if (!groups.size) throw contractError();
    result.complete = false;
  }
  result.periods = [...groups.values()].sort((a, b) => b.at - a.at);
  return result;
}
