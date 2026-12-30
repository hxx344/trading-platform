import { VENUE_NAMES, type Venue } from '../../../src/contracts.ts';
import { sub } from '../../../src/decimal.ts';
import { baseCoinOf, isLegacyExecution, pairKey, parsePairConfig, resolvePair } from '../../../src/crossex/pair.ts';
import type { Job, PairConfig, State } from '../../../src/crossex/types.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativePair, NativeTicket } from '../../../src/native-contracts.ts';
import { currentTaskAccount, TASK_STATUS } from '../crossex/crossex-display.ts';
import { positionRows } from '../crossex/crossex-positions.ts';
import { portfolioItem, portfolioTitle, settledTask } from '../crossex/portfolio-form.ts';
import { nativeEmptyBatch, type OilJob } from '../dual-leg/oil-types.ts';
import { nativePair } from '../native-pair-route.ts';
import { nativeLegLive } from '../native-spread/native-spread-form.ts';
import type { Selection } from './selection.ts';

export const sections = { positions: '持仓', tasks: '任务', history: '历史记录' };
export type Section = keyof typeof sections;
export interface OverviewRow {
  id: string;
  title: string;
  status: string;
  detail: string;
  attention?: boolean;
  at?: number;
  selection?: Selection;
}

const phases = { waiting: '等待开仓', holding: '持仓中', working: '执行中', review: '待核对', ended: '已结束' };
const jobStates: Record<string, string> = {
  accepted: '已受理', running: '执行中', completed: '已完成', failed: '失败', stopped: '已停止', attention: '待核对',
};
export interface NativeSnapshot {
  portfolio?: NativePortfolioView;
  error: string | null;
  venues: Venue[];
  rules: {
    id: string; ticket: NativeTicket; phase: keyof typeof phases; paused?: 'all' | 'open';
    held: string; stopping: boolean; positionVerified: boolean;
  }[];
  jobs: OilJob[];
}

const nativeTitle = (pair: NativePair) =>
  `${pair.symbol} · ${VENUE_NAMES[pair.longVenue]} 多 / ${VENUE_NAMES[pair.shortVenue]} 空`;

function nativeSelection({ symbol, longVenue, shortVenue }: NativePair): Selection | undefined {
  // Never pass a ticket, rule or position object through navigation.
  const pair = nativePair(symbol, longVenue, shortVenue);
  if (pair) return { channel: 'native-spread', pair };
}

function positions(portfolio?: NativePortfolioView): OverviewRow[] {
  if (!portfolio) return [];
  const rows: OverviewRow[] = [];
  for (const p of portfolio.pairs) {
    const live = nativeLegLive(portfolio, p.long, false) && nativeLegLive(portfolio, p.short, false);
    const issue = !live ? '持仓待核' : p.adlStatus === 'pending' ? 'ADL 处理中' : p.rulePhase === 'review' ? '规则待核'
      : p.manualConflict ? '归属待核' : p.netQuantity !== '0' ? '两腿不等量' : '';
    rows.push({
      id: p.id, title: nativeTitle(p), status: issue || (p.ruleId ? '规则持仓' : '配对持仓'), attention: !!issue,
      detail: `配对量 ${p.matchedQuantity} ${p.base}${p.crossSettlement ? ' · 跨币结算' : ''}`,
      selection: live && p.tradableNative ? nativeSelection(p) : undefined,
    });
  }
  for (const [i, leg] of portfolio.unmatched.entries()) {
    const live = nativeLegLive(portfolio, leg, false);
    rows.push({
      id: 'single-' + i, title: `${leg.venueSymbol} · ${VENUE_NAMES[leg.venue]} ${leg.side === 'long' ? '多' : '空'}`,
      status: !live ? '持仓待核' : leg.manual ? '手动持仓' : '单腿待核', attention: !live || !leg.manual,
      detail: `未配对 ${leg.quantity} ${leg.base}`,
    });
  }
  return rows;
}

export function nativeRows(snapshot: NativeSnapshot, section: Section): OverviewRow[] {
  if (section === 'positions') return positions(snapshot.portfolio);
  const history = section === 'history';
  const rows: OverviewRow[] = [];
  for (const rule of snapshot.rules) {
    if (history !== (rule.phase === 'ended')) continue;
    const { ticket } = rule;
    const timed = ticket.automation?.timed;
    const action = ticket.increase ? '加仓' : ticket.action === 'open' ? '开仓' : '平仓';
    // A timed increase tracks just the new quantity. A timed close tracks the remainder.
    const detail = timed ? `分时${action} · 已成交 ${ticket.action === 'open' ? rule.held : sub(timed.totalQuantity, rule.held)}/${timed.totalQuantity}`
      : `${ticket.automation?.ladder ? '梯度' : '自动'}规则 · 记录持仓 ${rule.held}`;
    const paused = rule.paused === 'all' ? '已暂停' : rule.paused === 'open' ? '开仓已暂停' : null;
    rows.push({
      id: 'rule-' + rule.id, title: nativeTitle(ticket), selection: nativeSelection(ticket),
      status: history ? phases.ended : rule.phase === 'review' ? '待核对' : rule.stopping ? '停止中' : paused ?? phases[rule.phase] ?? '状态待核',
      attention: rule.phase === 'review' || !rule.positionVerified,
      detail: `${detail} ${ticket.symbol.slice(0, -4)}${rule.positionVerified ? '' : ' · 待核仓'}`,
    });
  }
  for (const job of snapshot.jobs) {
    const acknowledged = job.status === 'attention' && Number.isFinite(job.acknowledgedAt) && Number(job.acknowledgedAt) > 0
      && job.locked === false && job.strategyPending === false;
    const pending = job.nativeOrderPending || job.strategyPending || job.locked || job.nativeManualOnly;
    const settled = !pending && (acknowledged || ['completed', 'failed', 'stopped'].includes(job.status));
    if (settled !== history) continue;
    if (!Array.isArray(job.legs) || !job.legs.length) {
      rows.push({ id: job.id, title: '原生任务', status: '待核对', detail: '缺少交易腿信息', attention: true });
      continue;
    }
    const long = job.legs.find(leg => leg.side === 'long'), short = job.legs.find(leg => leg.side === 'short');
    const pair = job.market === 'native' && job.legs.length === 2 && long && short && long.symbol === short.symbol
      ? nativePair(long.symbol, long.venue, short.venue) : null;
    const active = job.status === 'running' || job.status === 'accepted';
    const status = nativeEmptyBatch(job) ?? (settled && acknowledged ? '已人工确认' : jobStates[job.status] ?? '待核对');
    rows.push({
      id: job.id, at: job.createdAt,
      title: pair ? nativeTitle(pair) : job.legs.map(leg => `${leg.venue} ${leg.symbol}`).join(' / ') || '原生任务',
      selection: pair ? nativeSelection(pair) : undefined,
      status: !settled && !active ? '待核对' : status, attention: !settled && !active,
      detail: (job.action === 'open' ? '开仓' : '平仓') + ' · 各腿成交 ' + job.legs.map(leg =>
        pair && leg.filledBarrels && leg.plannedBarrels
          ? `${leg.venue} ${leg.filledBarrels}/${leg.plannedBarrels} ${pair.symbol.slice(0, -4)}`
          : `${leg.venue} ${leg.filledQuantity ?? '—'}/${leg.plannedQuantity ?? '—'} 委托单位`).join(' · '),
    });
  }
  return rows;
}

function target(pair: PairConfig): Selection | undefined {
  if (pair.navQtyRatio == null && pair.indexQtyRatio == null) return { channel: 'crossex', pair };
}

function task(job: Job, section: Section, issue: string, key?: string): OverviewRow[] {
  if (section === 'positions' || (section === 'history') !== settledTask(job)) return [];
  if (!job.plan?.pair && job.plan?.short !== 'OKX' && job.plan?.short !== 'BINANCE') {
    return [{ id: job.id, title: 'CrossEx 任务', status: '组合待核', detail: '缺少任务合约', attention: true }];
  }
  const pair = resolvePair(job.plan);
  const mismatched = key != null && key !== pairKey(pair);
  const pending = issue || (!settledTask(job) && (job.status === 'stopped' || job.status === 'completed') ? '未决' : '');
  const progress = isLegacyExecution(job.plan) ? '已配对' : '主腿已成交';
  return [{
    id: job.id, title: portfolioTitle(pair), at: job.updatedAt,
    status: mismatched ? '任务组合待核' : pending || TASK_STATUS[job.status] || '状态待核',
    attention: mismatched || !!pending || job.status === 'review',
    detail: `${job.plan.action === 'open' ? '开仓' : '平仓'} · ${progress} ${job.done}/${job.plan.qty} ${baseCoinOf(pair.legA.symbol)}`,
    selection: mismatched || job.plan.dividendMandate ? undefined : target(pair),
  }];
}

export function crossRows(state: State, section: Section, now: number, routineKey?: string): OverviewRow[] {
  if (!state.configured) return [];
  if (!state.portfolio) {
    // Older servers provide account positions, but no allocation to a particular pair.
    if (section !== 'positions') return state.job ? task(state.job, section, '') : [];
    const { held, unconfirmed } = positionRows({ ...state, account: currentTaskAccount(state, now) });
    return [
      ...held.map(({ symbol, posQty }) => ({ id: symbol, title: symbol, status: '账户实仓', detail: '净数量 ' + posQty })),
      ...unconfirmed.map(({ symbol, ownedQty }) => ({ id: symbol, title: symbol, status: '实仓待核', attention: true, detail: '账本数量 ' + ownedQty })),
    ];
  }
  const rows: OverviewRow[] = [];
  for (const row of state.portfolio.pairs) {
    try {
      if (row.key !== pairKey(parsePairConfig(row.pair))) throw new Error('组合身份不符');
      const item = portfolioItem(row, routineKey === row.key ? row : undefined);
      const selection = row.dividendOwned ? undefined : target(row.pair);
      if (section === 'positions' && item.held) {
        rows.push({
          id: row.key, title: portfolioTitle(row.pair), status: item.issue || '组合归属', attention: item.attention, selection,
          detail: `A ${row.ownedA} ${baseCoinOf(row.pair.legA.symbol)} · B ${row.ownedB} ${baseCoinOf(row.pair.legB.symbol)}`,
        });
      } else if (section === 'tasks' && item.issue && (!row.job || settledTask(row.job))) {
        rows.push({ id: row.key, title: portfolioTitle(row.pair), status: item.issue, attention: true, detail: '请回原组合核查', selection });
      }
      if (row.job) rows.push(...task(row.job, section, settledTask(row.job) ? '' : item.issue, row.key));
    } catch {
      rows.push({ id: row.key, title: '组合资料不完整', status: '待核对', detail: '请在 CrossEx 重新读取', attention: true });
    }
  }
  return rows;
}
