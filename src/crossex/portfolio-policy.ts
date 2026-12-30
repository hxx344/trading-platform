import type { PortfolioLimits } from './types.ts';

export const defaultLimits: PortfolioLimits = { concurrency: 3, maxPairUsd: '0', maxTotalUsd: '0' };
export const portfolioErrors = {
  changed: '组合、持仓或账户已变化，请刷新后重试',
  shared: '共享合约存在反向持仓、未决或其他任务，请先核对',
  reserve: '全户可用保证金不足，其他组合已有预留',
  quota: '本批将超过组合或账户名义限额，已停止增仓',
  unknown: '全户风险或持仓归属尚未核实，暂停增仓',
  occupied: '组合仍有持仓、任务或待核操作，请先处理',
  busy: '其他组合正在执行，请稍后核对',
  busyUndispatched: '其他操作正在处理中，本次未派发',
  repairing: '同户组合正在处理残腿，本次未派发。请等修复完成或先停用自动修复',
  limit: '请核对并发数与美元限额',
  full: '在线组合数量已达上限，请移除空闲组合',
  exclusive: '除息授权期间须独占账户，请先核清所有组合',
} as const;
