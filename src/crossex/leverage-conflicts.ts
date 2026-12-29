import Decimal from '../vendor/decimal.mjs';
import type { Ledger } from './ledger.ts';
import { activeOwnedSymbols, isLegacyVenue, isTradingSymbol, legacyKoruSymbol, parseSymbolInfo,
  resolvePair, VENUE_NAME } from './pair.ts';
import type { LegSpec, PairConfig, Venue } from './types.ts';

export const pendingPeerLeverage = '其他组合杠杆调整待核实，请到对应组合处理';

export function leverageSymbol({ venue, symbol }: { venue: Venue; symbol?: string }) {
  if (symbol !== undefined) return isTradingSymbol(venue, symbol) ? symbol : undefined;
  return isLegacyVenue(venue) ? legacyKoruSymbol(venue) : undefined;
}

const reasons = {
  leverage: '杠杆变更待核实', rebalance: '调仓委托未结清', adl: 'ADL 减仓待核实',
  order: '委托未结清', hedge: '对冲尚未完成', batch: '批次执行中',
  opening: '开仓任务执行中', closing: '平仓任务执行中', paused: '任务已暂停', review: '任务待核对',
  owned: '持有该合约仓位', unknown: '合约归属待核实',
  margin: '未决操作的保证金占用待核实', writing: '正在提交账户操作，请稍后重试',
  reserved: '已预留保证金，本组可用保证金不足以降低杠杆',
} as const;
type Reason = keyof typeof reasons;

function contract(symbol: string) {
  const info = parseSymbolInfo(symbol);
  if (!info || !isTradingSymbol(info.venue, symbol) || info.base.length > 64) return;
  return VENUE_NAME[info.venue] + ' ' + info.base + '/' + info.quote;
}

function group(pair?: PairConfig) {
  const leg = (l: LegSpec) => contract(l.symbol) + (l.side === 'LONG' ? ' 多' : ' 空');
  if (!pair || !contract(pair.legA.symbol) || !contract(pair.legB.symbol) ||
      !/^\d{1,4}(?:\.\d{1,8})?$/.test(pair.ratio)) return '原账户组合';
  const mode = pair.ratioMode === 'qty' ? '数量' : '名义';
  return '组合「' + leg(pair.legA) + ' + ' + leg(pair.legB) + ' · ' + mode + ' 1:' + pair.ratio + '」';
}

// Only generated contract identities and fixed reasons may pass through a rejected receipt.
// Never use a user-supplied label, job message, request number or exchange error here.
const name = '(?:' + Object.values(VENUE_NAME).join('|') + ') [A-Z0-9]{1,64}/USD[TC]';
const leg = name + ' [多空]';
const label = '组合「' + leg + ' \\+ ' + leg + ' · (?:数量|名义) 1:\\d{1,4}(?:\\.\\d{1,8})?」';
const message = new RegExp('^(?:' + name + '|目标合约) 暂不能调杠杆，(?:' + label + '|原账户组合)' +
  '(?:' + Object.values(reasons).join('|') + ')$');
export const isLeverageConflict = (text: string) => message.test(text);

export function leverageConflictMessage(symbol: string, pair: PairConfig | undefined, reason: Reason) {
  return (contract(symbol) ?? '目标合约') + ' 暂不能调杠杆，' + group(pair) + reasons[reason];
}

export function leverageReserveConflict(symbol: string, shortage: Decimal,
  peers: readonly { pair?: PairConfig; reservedUsd: string }[]) {
  const reserved = peers.filter(row => new Decimal(row.reservedUsd).gt(0));
  // A low balance alone does not establish that another group caused the shortfall.
  if (!shortage.gt(0) || reserved.reduce((sum, row) => sum.plus(row.reservedUsd), new Decimal(0)).lt(shortage)) return;
  const messages = reserved.map(row => leverageConflictMessage(symbol, row.pair, 'reserved'));
  return conflictSummary(messages);
}

export function conflictSummary(messages: string[]) {
  const details = messages.join('；');
  return messages.length <= 12 && details.length <= 512 ? details : messages[0];
}

/** One actionable reason per peer and contract, with pending evidence ahead of job status and holdings. */
export function leverageConflicts(peers: readonly Ledger[]) {
  const result: Record<string, string[]> = {};
  for (const s of peers) {
    const { job, leverage } = s;
    const plan = job ? resolvePair(job.plan) : undefined;
    const pair = s.activePair ?? plan;
    const used = new Map<string, Reason>();
    function add(symbol: string | undefined, reason: Reason) {
      if (!symbol || !contract(symbol)) used.set('*', 'unknown');
      else if (!used.has(symbol)) used.set(symbol, reason);
    }
    function both(p: PairConfig | undefined, reason: Reason) {
      add(p?.legA.symbol, reason);
      add(p?.legB.symbol, reason);
    }
    if (leverage) add(leverageSymbol(leverage), 'leverage');
    const incident = s.adl?.incident;
    if (incident?.status === 'checking' || incident?.status === 'pending') {
      add(incident.symbol, 'adl');
      if (incident.target) add(incident.target, 'adl');
      both(pair, 'adl');
    }
    const rebalance = s.rebalance?.pending;
    if (rebalance) {
      add(leverageSymbol(rebalance.intent), 'rebalance');
      both(rebalance.pair, 'rebalance');
    }
    if (job?.pending || job?.ioc) {
      for (const order of [job.pending, job.ioc]) if (order) add(leverageSymbol(order), 'order');
      both(plan, 'order');
    }
    if (job?.pendingHedge) both(plan, 'hedge');
    if (s.inBatch) both(pair, 'batch');
    if (job?.status === 'running') both(plan, job.plan.action === 'open' ? 'opening' : 'closing');
    if (job?.status === 'paused' || job?.status === 'review') both(plan, job.status);
    for (const symbol of activeOwnedSymbols(s)) add(symbol, 'owned');
    for (const [symbol, reason] of used) {
      (result[symbol] ??= []).push(leverageConflictMessage(symbol, pair, reason));
    }
  }
  return result;
}
