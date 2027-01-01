import type { EngineHooks } from './portfolio.ts';
import { disarmAdl } from './adl.ts';
import type { Runtime } from './execution.ts';
import { hasAsterLeg } from './aster-rules.ts';
import { active, isFlat, requireTradingPair } from './guards.ts';
import { conflict, type Ledger, type Book } from './ledger.ts';
import { koreaPair, pairKey, parsePairConfig } from './pair.ts';
import { emptyRebalanceState, executeRebalance, parseRebalanceConfig } from './rebalance.ts';
import type { Job, PairConfig, RebalancePreview, RebalanceConfig } from './types.ts';
import type { GuardL205, ServiceClient } from './service-access.ts';
import type { Operation, Accept } from './service-command.ts';

export function automationRules(
  operation: Operation, body: Record<string, unknown>, s: Ledger, adlConfig: Record<string, unknown> | undefined,
  dividendPosition: (s: Ledger) => Job['plan'] | undefined,
) {
  // 只解析一次。省略 enabled 的局部更新也可能保留增仓授权。
  const rules = operation === 'rebalance-config' && !adlConfig;
  const protectedNav = rules && (dividendPosition(s)?.dividendMandate?.navQtyRatio ||
    (active(s) && s.job?.plan.dividendMandate?.navQtyRatio));
  const nextConfig = !rules ? undefined : protectedNav && (body.config as { enabled?: unknown })?.enabled === false
    ? { ...emptyRebalanceState().config, enabled: false }
    : parseRebalanceConfig(body.config, s.rebalance?.config);
  const authorizesAutomation = adlConfig?.adl === true || nextConfig?.enabled === true;
  return { protectedNav: Boolean(protectedNav), nextConfig, authorizesAutomation };
}

export function prepareRebalanceConfig(
  { book, hooks, currentActivePair }: { book: Book; hooks: Pick<EngineHooks, 'id'>; currentActivePair(): PairConfig },
  s: Ledger, body: Record<string, unknown>, nextConfig: RebalanceConfig, protectedNav: boolean,
) {
  let nextPair: PairConfig | undefined;
  if (body.activePair !== undefined) {
    try { nextPair = parsePairConfig(body.activePair); }
    catch (err) { throw conflict((err as Error).message); }
    if (active(s) || (!isFlat(s.owned, s.ownedBySymbol) && (!s.activePair || pairKey(nextPair) !== pairKey(s.activePair)))) {
      throw conflict('运行中或持仓非空时不能切换默认调仓组合');
    }
  }
  if (protectedNav) {
    if (nextConfig.enabled || nextPair && pairKey(nextPair) !== pairKey(currentActivePair())) throw conflict('净值配平仅能由除息计划授权');
    nextPair = undefined;
  }
  const chosen = nextPair ?? currentActivePair();
  if (nextPair || nextConfig.enabled) requireTradingPair(chosen);
  const versioned = hasAsterLeg(chosen) || hooks.id !== 'primary' || body.portfolioKey !== undefined || !!s.portfolioStopEpoch ||
    body.revision !== undefined || body.bindingVersion !== undefined;
  if (nextConfig.enabled && (!s.binding?.uid || !s.bindingVersion)) throw conflict('请先绑定调仓账户');
  if (nextConfig.enabled && (versioned || s.adl || koreaPair(chosen)) &&
      (!nextPair || s.rebalance?.pending || body.bindingVersion !== s.bindingVersion || body.revision !== book.revision)) {
    throw conflict('调仓账户或状态已变化，请重新确认组合与规则');
  }
  function apply(accept: Accept) {
    const indexChanged = !!s.adl?.arm && koreaPair(currentActivePair()) && s.adl.arm.index !== !!nextConfig.indexTarget;
    const msg = (nextConfig.enabled
      ? `已开启自动调仓（${nextConfig.mode === 'close' ? '美股收盘前窗口' : `每 ${nextConfig.intervalMin} 分钟`}，超档保护：${nextConfig.tierGuard === 'trim_anchor' ? '减锚腿对齐' : '安全封顶'}）`
      : '已关闭自动调仓') + (indexChanged ? '，计价方式已变化，请重新开启 ADL 自动只减' : '');
    return accept({ message: msg }, draft => {
      if (indexChanged) disarmAdl(draft, '计价方式已变化，暂停 ADL 自动只减');
      const reb = draft.rebalance ?? emptyRebalanceState();
      const key = pairKey(nextPair ?? currentActivePair());
      if (reb.authorization !== key) { reb.lastAutoNyDate = null; reb.lastAutoAt = null; }
      reb.authorization = nextConfig.enabled ? key : undefined;
      reb.config = nextConfig;
      reb.consecutiveZeroFills = 0;
      reb.cooldownUntil = null;
      draft.rebalance = reb;
      if (nextPair) draft.activePair = nextPair;
    });
  }
  return { chosen, apply };
}

interface ManualOptions {
  runtime: Runtime;
  client: ServiceClient;
  guardL205Open: GuardL205;
  rebalancePreviews: Map<string, { subject: string; revision: number; view: RebalancePreview; positionVersion?: string }>;
  connected(): void;
  dividendPosition(s: Ledger): Job['plan'] | undefined;
  assertNotPreempted(): void;
}

export function prepareManualRebalance(
  { runtime, client, guardL205Open, rebalancePreviews, connected, dividendPosition, assertNotPreempted }: ManualOptions,
  s: Ledger, body: Record<string, unknown>, subject: string,
) {
  const { book, now } = runtime;
  if (dividendPosition(s)?.dividendMandate?.navQtyRatio) throw conflict('净值配平仅能由除息计划授权');
  const item = typeof body.previewId === 'string' && rebalancePreviews.get(body.previewId);
  if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
    throw conflict('调仓预览已失效，请重新预览');
  }
  if (active(s)) throw conflict('存在在途任务或未决委托，暂不执行调仓');
  if (!item.view.metrics.reduceOnly && s.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓');
  connected();
  rebalancePreviews.delete(item.view.previewId);
  let dispatched = false;
  const dispatch = () => {
    const rebPair = item.view.metrics.pair;
    if (s.activePair && pairKey(rebPair) !== pairKey(s.activePair)) throw conflict('仅允许修复原组合归属');
    const rebRuntime: Runtime = {
      ...runtime,
      client: guard => client(guard, [rebPair.legA.symbol, rebPair.legB.symbol]),
    };
    return executeRebalance(rebRuntime, rebPair, {
      auto: false,
      preview: item.view.metrics,
      positionVersion: item.positionVersion,
      onDispatched: () => { dispatched = true; },
      assertCanSend: assertNotPreempted,
      checkL205: (n, reserve, p, singleMargin) => guardL205Open(p.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', n, reserve, p,
        singleMargin ?? (n !== null ? String(n) : undefined),
        item.view.metrics.repair === 'hedge' ? 'hedge' : 'new-risk'),
    });
  };
  return { dispatch, pending: () => dispatched || book.state.rebalance?.pending };
}

export function prepareAdl(
  { book, now }: Pick<Runtime, 'book' | 'now'>, s: Ledger, adlConfig: Record<string, unknown>, body: Record<string, unknown>,
  lastChecked: () => number | null | undefined, busy: () => boolean,
) {
  const { adl: enable, pair, positionVersion, restoreIdle } = adlConfig;
  if (!s.binding || !s.activePair || body.activePair !== undefined || body.bindingVersion !== s.bindingVersion ||
      body.revision !== book.revision || typeof enable !== 'boolean' || pair !== pairKey(s.activePair) ||
      (Object.hasOwn(adlConfig, 'restoreIdle') && (!enable || restoreIdle !== true)) ||
      Object.keys(adlConfig).some(k => !['adl', 'pair', 'positionVersion', 'restoreIdle'].includes(k))) {
    throw conflict('调仓账户或状态已变化，请重新确认组合与规则');
  }
  if (!enable) return;
  if (s.job?.plan?.exit && (s.job.status !== 'completed' || s.job.stopRequested)) {
    throw conflict('条件退出任务运行、暂停、停止或待核时，均不能开启 ADL 自动只减');
  }
  if (busy() || s.adl?.arm) throw conflict('请先等待当前批次完成');
  const requireMonitoring = () => {
    const checked = lastChecked();
    if (!checked || now() < checked || now() - checked >= 10_000) throw conflict('ADL 成交监测尚未就绪');
    return checked;
  };
  requireMonitoring();
  const aster = hasAsterLeg(s.activePair);
  return { pair: s.activePair, aster, requireMonitoring, positionVersion, restoreIdle };
}
