import { VENUE_NAMES } from '../../../src/contracts.ts';
import { sub } from '../../../src/decimal.ts';
import { nativeMakerLeadIsShort, type NativeTicket } from '../../../src/native-contracts.ts';

export interface RuleControlView {
  id: string; revision?: number; paused?: 'open' | 'all'; phase: string;
  held: string; completed: number; positionVerified: boolean; ticket: NativeTicket;
  stopping: boolean; closeOnly?: boolean;
}
export interface RulePreview {
  previewId: string; id: string; revision: number; action: 'edit' | 'resume'; ticket: NativeTicket;
  held: string; completed: number;
}
export const ruleRef = ({ id, revision }: RuleControlView) => ({ id, revision });
export const canPauseRule = (rule: RuleControlView) => Number.isSafeInteger(rule.revision) &&
  !rule.stopping && rule.phase !== 'review' && rule.phase !== 'ended' && rule.paused !== 'all';
export const canPauseOpening = (rule: RuleControlView) => canPauseRule(rule) && !rule.paused && !rule.closeOnly && rule.ticket.action === 'open';
export const ruleLabel = ({ ticket }: RuleControlView) =>
  `${ticket.symbol} · ${VENUE_NAMES[ticket.longVenue]} 多 / ${VENUE_NAMES[ticket.shortVenue]} 空`;

export function canReplayPauseTargets(
  latestRules: readonly RuleControlView[],
  targetRefs: readonly { id: string; revision?: number }[],
  batch?: boolean,
): boolean {
  if (!targetRefs.length) return false;
  return targetRefs.every(ref => {
    const current = latestRules.find(item => item.id === ref.id);
    return !!current && current.revision === ref.revision
      && (batch ? canPauseOpening(current) : canPauseRule(current));
  });
}

export function canReplayRuleMaintenance(
  current: RuleControlView | null | undefined,
  action: RulePreview['action'],
  expected: { id: string; revision?: number; held: string; completed: number },
): boolean {
  return !!current && current.id === expected.id && !!current.paused
    && (action !== 'edit' || current.paused === 'all')
    && !current.stopping && !!current.positionVerified
    && current.phase !== 'working' && current.phase !== 'review' && current.phase !== 'ended'
    && current.revision === expected.revision
    && current.held === expected.held && current.completed === expected.completed;
}

export function editFields(ticket: NativeTicket) {
  const { timed, ladder, funding, openPercent, closePercent, maxLegUsdt } = ticket.automation!;
  const fields: { key: string; label: string; value: string }[] = [];
  const field = (key: string, label: string, value: string | number) => fields.push({ key, label, value: String(value) });
  if (timed) {
    field('spreadPercent', ticket.action === 'open' ? '开仓价差 ≥ %' : '平仓价差 ≤ %', timed.spreadPercent);
    field('maxQuantity', '每批数量上限', timed.maxQuantity);
    field('intervalSec', '最短间隔（秒）', timed.intervalSec);
    if (timed.maxLegUsdt) field('maxLegUsdt', '每腿开仓额度（U）', timed.maxLegUsdt);
  } else if (ladder) {
    ladder.levels.forEach((level, index) => {
      const name = '第' + (index + 1) + '档';
      field('open' + index, name + '开仓 ≥ %', level.openPercent);
      field('close' + index, name + '减仓 ≤ %', level.closePercent);
      field('target' + index, name + '累计额度（U）', level.targetUsdt);
    });
    field('maxOrderUsdt', '单笔上限（U）', ladder.maxOrderUsdt);
  } else {
    field('openPercent', '开仓价差 ≥ %', openPercent);
    field('closePercent', '平仓价差 ≤ %', closePercent);
    field('quantity', '每腿开仓数量', ticket.quantity);
    field('maxLegUsdt', '每腿开仓额度（U）', maxLegUsdt);
    if (funding) {
      field('openAnnPct', '开仓净年化费差 ≥ %', funding.openAnnPct);
      field('closeAnnPct', '退出净年化费差 ≤ %', funding.closeAnnPct);
      field('exitSpreadCapPercent', '退出价差上限（%）', funding.exitSpreadCapPercent);
      if (funding.negativeExitPeriods !== undefined) field('negativeExitPeriods', '连续采样次数', funding.negativeExitPeriods);
      if (funding.maxPaybackHours !== undefined) field('maxPaybackHours', '回本上限（小时）', funding.maxPaybackHours);
      if (funding.roundTripFeeBps !== undefined) field('roundTripFeeBps', '往返费用（bp）', funding.roundTripFeeBps);
    }
  }
  field('slippageBps', '价格保护（bp）', ticket.slippageBps);
  return fields;
}

export function editChanges(ticket: NativeTicket, values: Record<string, string>) {
  const { timed, ladder, funding } = ticket.automation!;
  const v = (key: string) => {
    const value = values[key]?.trim();
    if (!value || !/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error('请用十进制数填写所有参数');
    return value;
  };
  const slippageBps = Number(v('slippageBps'));
  if (timed) return {
    slippageBps, intervalSec: Number(v('intervalSec')), maxQuantity: v('maxQuantity'), spreadPercent: v('spreadPercent'),
    ...(timed.maxLegUsdt && { maxLegUsdt: v('maxLegUsdt') }),
  };
  if (ladder) return {
    slippageBps, maxOrderUsdt: v('maxOrderUsdt'),
    levels: ladder.levels.map((_, i) => ({ openPercent: v('open' + i), closePercent: v('close' + i), targetUsdt: v('target' + i) })),
  };
  return {
    slippageBps, quantity: v('quantity'), openPercent: v('openPercent'), closePercent: v('closePercent'), maxLegUsdt: v('maxLegUsdt'),
    ...(funding && { funding: {
      openAnnPct: Number(v('openAnnPct')), closeAnnPct: Number(v('closeAnnPct')), exitSpreadCapPercent: v('exitSpreadCapPercent'),
      ...(funding.negativeExitPeriods !== undefined && { negativeExitPeriods: Number(v('negativeExitPeriods')) }),
      ...(funding.maxPaybackHours !== undefined && { maxPaybackHours: Number(v('maxPaybackHours')) }),
      ...(funding.roundTripFeeBps !== undefined && { roundTripFeeBps: Number(v('roundTripFeeBps')) }),
    } }),
  };
}

export function previewMessage(rule: RuleControlView, action: RulePreview['action'], preview: RulePreview, base: string) {
  const { ticket, held, completed } = preview;
  const original = rule.ticket;
  if (!preview.previewId || preview.id !== rule.id || preview.action !== action || preview.revision !== rule.revision ||
    held !== rule.held || completed !== rule.completed || ticket.symbol !== original.symbol || ticket.longVenue !== original.longVenue ||
    ticket.shortVenue !== original.shortVenue || ticket.action !== original.action || ticket.firstLegMaker !== original.firstLegMaker ||
    ticket.makerLeadSide !== original.makerLeadSide || ticket.increase?.baselineId !== original.increase?.baselineId ||
    ticket.automation?.timed?.totalQuantity !== original.automation?.timed?.totalQuantity || !ticket.automation) {
    throw new Error('预览与所选规则或进度不一致，请刷新核对');
  }
  const spec = ticket.automation;
  const before = new Map(editFields(original).map(f => [f.key, f.value]));
  const fields = editFields(ticket).map(({ key, label, value }) =>
    `${label}  ${before.get(key) === value ? value : before.get(key) + ' → ' + value}`);
  const progress = spec.timed
    ? `已成交 ${completed} 批，剩余每腿${ticket.action === 'open' ? '开' : '平'} ${ticket.action === 'open' ? sub(spec.timed.totalQuantity, held) : held} ${base}`
    : `每腿持有 ${held} ${base}，已完成 ${completed} 轮${spec.ladder?.repeat ? '，持续循环' : '，最多 ' + spec.rounds + ' 轮'}`;
  return [ruleLabel(rule), progress,
    ...(ticket.increase ? [`每腿原有 ${ticket.increase.held} ${base}，只调整剩余加仓。`] : []),
    ...(ticket.firstLegMaker ? [`首腿挂单 ${VENUE_NAMES[nativeMakerLeadIsShort(ticket) ? ticket.shortVenue : ticket.longVenue]}`] : []),
    ...(spec.openStrategy === 'sustained-30s' ? ['开仓须重新连续达标 30 秒。'] : []),
    ...(spec.funding?.settlementFreeze ? ['保留每小时整点后的主动平仓冻结。'] : []),
    ...fields,
    ...(rule.closeOnly ? ['保持只平不开。'] : []),
    action === 'edit' ? '只更新后续参数，保存后仍暂停。' : '继续后将重新核验触发条件，满足条件可自动发单。',
  ].join('\n');
}
