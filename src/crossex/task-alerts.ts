import type { Ledger } from './ledger.ts';
import { isTradingPair, resolvePair } from './pair.ts';
import type { PairConfig } from './types.ts';

export type CrossExNotify = (key: string, text: string, category?: 'crossex-progress' | 'crossex-fault') => void;

// 不转发任务原文、别名、原单号或客户端错误，组合按完整合约、方向和比例区分。
const number = (value: string) => /^\d{1,30}(?:\.\d{1,36})?$/.test(value) ? value : '待核';
export function alertPair(pair: PairConfig | undefined) {
  if (!pair || !isTradingPair(pair)) return '组合待核';
  const leg = ({ symbol, side }: PairConfig['legA']) => symbol + (side === 'LONG' ? ' 多' : ' 空');
  return leg(pair.legA) + ' / ' + leg(pair.legB) + (pair.ratioMode === 'qty' ? ' 数量' : ' 名义') + ' 1:' + number(pair.ratio);
}

function pendingJob(s: Ledger) {
  return Boolean(s.inBatch || s.closeReview || s.job?.pending || s.job?.ioc || s.job?.pendingHedge || s.job?.hedgeCheck ||
    s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict);
}

export function reportTaskTransition(before: Ledger, state: Ledger, operation: string | undefined, key: string, notify: CrossExNotify) {
  const job = state.job;
  if (!job) return;
  const old = before.job?.id === job.id ? before.job : null;
  const controlled = operation === 'control' || operation === 'portfolio';
  const unsettled = pendingJob(state) || !!state.rebalance?.pending || !!state.leverage ||
    state.adl?.incident?.status === 'checking' || state.adl?.incident?.status === 'pending';
  // 报状态切换，不报普通挂单、核单轮询或等待下一批。暂停/停止时仍有在途的，结清后再通知。
  const manualPause = controlled && old?.autoResume && !job.autoResume && (job.status === 'paused' || job.status === 'review');
  const cleared = old?.status === job.status && (job.status === 'paused' || job.status === 'stopped') &&
    pendingJob(before) && !unsettled;
  if (old?.status === job.status && !manualPause && !cleared) return;
  const status = job.status === 'running' ? old ? '已恢复' : '已确认'
    : job.status === 'review' ? '待核对' : job.status === 'paused' ? '已暂停'
      : job.status === 'stopped' ? '已停止' : '已完成';
  const fault = unsettled || job.status === 'review' ||
    (!controlled && !cleared && (job.status === 'paused' || (job.status === 'stopped' && !job.stopRequested)));
  const action = job.plan.action === 'close' ? '只减平仓' : job.startOwned ? '加仓' : '开仓';
  const detail = fault ? '，请核对原单与两腿持仓' : '';
  const progress = '主腿进度 ' + number(job.done) + ' / ' + number(job.plan.qty);
  notify(key, '【CrossEx ' + action + '】' + status + (unsettled ? '，仍有未决' : '') + detail +
    '\n' + alertPair(resolvePair(job.plan)) + '\n' + progress, fault ? 'crossex-fault' : 'crossex-progress');
}
