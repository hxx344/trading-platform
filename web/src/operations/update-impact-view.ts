import type { UpdateAction, UpdateImpact, UpdateService } from '../../../src/service/update-types.ts';
import type { GlobalRiskOverview } from '../overview/overview-model.ts';
import { parseUpdateView, updating } from './update-view.ts';

export type Review = { from: string; version: string };
export const serviceLabels = { executor: '交易执行', market: '公开行情', dex: 'DEX 价差', control: '页面控制' } as const;
export const services = Object.keys(serviceLabels) as UpdateService[];
export const actionLabels: Record<UpdateAction, string> = {
  restart: '预计重启', keep: '继续运行', reload: '仅重载页面', unlinked: '未发现独立部署', unknown: '待核实',
};
export const reasons = {
  unavailable: '无法读取发布附件', unsupported: '该版本未提供服务清单', unverified: '发布清单或附件未通过校验',
  installer: '安装器有变化，无法确定其他服务是否重启', local: '本机组件信息不完整或不一致',
};
export const unavailable: UpdateImpact = {
  services: { executor: 'unknown', market: 'unknown', dex: 'unknown', control: 'unknown' }, reason: 'unavailable',
};

export function parseImpact(raw: unknown, review: Review): UpdateImpact | 'changed' {
  const view = parseUpdateView(raw);
  if (view.current.version !== review.from || view.latest?.version !== review.version || !view.current.packaged ||
      !view.enabled || !view.available || view.error || view.checking || view.jobError || updating(view)) return 'changed';
  const impact = (raw as { impact?: UpdateImpact }).impact;
  if (!impact) return { ...unavailable, reason: 'unsupported' };
  if (impact.reason !== undefined && (typeof impact.reason !== 'string' || !Object.hasOwn(reasons, impact.reason))) return unavailable;
  for (const name of services) {
    const action = impact.services?.[name];
    if (action !== 'unknown' && action !== 'restart' && action !== (name === 'control' ? 'reload' : 'keep') &&
        !(name === 'dex' && action === 'unlinked')) return unavailable;
  }
  return impact;
}

export function impactText(impact: UpdateImpact): string {
  const { executor, market, dex, control } = impact.services;
  const text = [];
  if (executor === 'restart') text.push('交易执行重启期间，相关策略会暂停下单、撤单和对冲，部分策略可能需要手动恢复。');
  if (market === 'restart') text.push('行情重连期间，依赖新盘口的策略可能暂缓下单。');
  if (dex === 'restart') text.push('DEX 价差策略会短暂停顿，恢复后需核对挂单和对冲进度。');
  if (impact.reason || Object.values(impact.services).includes('unknown')) {
    text.push(`${reasons[impact.reason ?? 'local']}，无法排除策略中断。`);
  } else if (!text.length) text.push(dex === 'keep' ? '后台策略预计继续运行。' : '交易执行服务中的策略预计继续运行。');
  if (dex === 'unlinked') text.push('独立 DEX 服务是否启用，以安装时检查为准。');
  if (control === 'restart') text.push('页面连接会短暂断开。');
  return text.join('');
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** Overview counts modules, not individual orders. Preserve paused modules with outstanding work. */
export function strategyImpact(data: GlobalRiskOverview | null, impact: UpdateImpact, now: number) {
  if (!data || !Number.isFinite(data.generatedAt) || Math.abs(now - data.generatedAt) > 15_000 ||
      !Array.isArray(data.strategies) || !data.strategySummary) return null;
  const rows = data.strategies;
  if (!rows.every(row => row && typeof row.label === 'string' && row.label.trim() && typeof row.key === 'string' &&
      typeof row.enabled === 'boolean' && (row.simulated === undefined || typeof row.simulated === 'boolean') &&
      ['running', 'idle', 'paused', 'stopped', 'error', 'attention'].includes(row.state) &&
      count(row.activeCount) && count(row.pendingCount) && count(row.attentionCount))) return null;
  const live = rows.filter(row => !row.simulated);
  const { running, pendingTotal, attentionTotal, totalEnabled } = data.strategySummary;
  if (live.length !== totalEnabled || live.filter(row => row.state === 'running').length !== running ||
      live.reduce((n, row) => n + row.pendingCount, 0) !== pendingTotal ||
      live.reduce((n, row) => n + row.attentionCount, 0) !== attentionTotal) return null;

  // The overview combines local and remote MEV. A remote Worker can keep trading during an executor restart.
  const affected = live.filter(row => row.key !== 'mev' && (row.state === 'running' || row.activeCount || row.pendingCount || row.attentionCount) &&
    impact.services[row.key === 'dex' ? 'dex' : 'executor'] === 'restart');
  return {
    generatedAt: data.generatedAt,
    checkMev: impact.services.executor !== 'keep' && live.some(row => row.key === 'mev'),
    checkDexOrders: live.some(row => row.key === 'dex') && impact.services.dex !== 'keep',
    running: live.filter(row => row.state === 'running').map(row => row.label),
    affected: affected.map(row => row.label),
    issues: live.filter(row => row.pendingCount || row.attentionCount || row.state === 'attention' || row.state === 'error').map(row => row.label),
    pendingTotal, attentionTotal,
    partial: data.risk?.dataQuality?.partial !== false || live.some(row => row.state === 'error'),
  };
}
