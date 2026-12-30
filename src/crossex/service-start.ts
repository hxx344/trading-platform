import { randomUUID } from 'node:crypto';
import { disarmAdl } from './adl.ts';
import { grantAutoResume } from './auto-resume.ts';
import type { Runtime } from './execution.ts';
import { estimatePairBatchUsd } from './generic-exec.ts';
import { hasAsterLeg } from './aster-rules.ts';
import { D, matched, matchedPairPositions, requireTradingPair } from './guards.ts';
import { requireExitOwnership } from './conditional-exit.ts';
import { conflict, type Ledger } from './ledger.ts';
import type { Market } from './market.ts';
import {
  accountPosFor, continuousRepriceScope, fxRateForCoin, hasNonLegacyOwned, isLegacyExecution, canRestoreClose,
  ownedQtyFor, ownedSymbolMap, pairKey, quoteCoinOf, resolvePair,
} from './pair.ts';
import { emptyRebalanceState } from './rebalance.ts';
import type { Job, PairConfig, Preview } from './types.ts';
import type { Accept, ExecutionConfirmation } from './service-command.ts';
import type { GuardL205 } from './service-access.ts';

// 连续部分平仓只保留同一组的普通开仓参数，不复制执行授权、账户读数或历史任务链。
function previousOpening(job: Job | null, pair: PairConfig): Job['previousOpen'] {
  if (!job || job.plan.dividendMandate || pairKey(resolvePair(job.plan)) !== pairKey(pair)) return;
  if (job.plan.action === 'close') return job.previousOpen;
  const { mode, makerLeg, hedgeOrderType, qty, slice, intervalSec, spreadBps, slippageBps, feeBps, dividend, korea } = job.plan;
  return { qty, slice, intervalSec, spreadBps, slippageBps, feeBps, dividend,
    ...(mode && { mode }), ...(makerLeg && { makerLeg }), ...(hedgeOrderType === 'market' && { hedgeOrderType }), ...(korea && { korea }) };
}

export function resumePolicy(autoResume: boolean) {
  const allowAutoResume = (draft: Ledger, { restoreClose, continuousReprice }: Record<string, unknown> = {}) => {
    const job = draft.job!;
    delete job.singleCloseRepriceUntil;
    grantAutoResume(job, autoResume);
    if (continuousReprice !== undefined) {
      const scope = continuousReprice === true && autoResume && continuousRepriceScope(job.plan);
      if (scope === 'singleClose' && !job.autoResume) job.singleCloseRepriceUntil = job.validUntil;
      else if (scope === 'split' && job.autoResume?.generic) job.autoResume.continuousRepriceUntil = job.validUntil;
      else throw conflict('请重新确认持续追价条件');
    }
    if (restoreClose === undefined) return;
    if (restoreClose !== true || !canRestoreClose(job.plan) || !matched(draft.owned, job.plan.short) ||
        !draft.binding || draft.dividendPosition || job.pending || job.ioc || job.pendingHedge) {
      throw conflict('请重新确认执行模式');
    }
    if (job.autoResume) job.autoResume.restoreClose = {
      binding: draft.bindingVersion, until: job.validUntil,
      base: new D(draft.owned.GATE).plus(job.done).toFixed(), done: job.done, sent: 0,
    };
  };
  return allowAutoResume;
}

export type ResumePolicy = ReturnType<typeof resumePolicy>;

type StartItem = { subject: string; revision: number; view: Preview; asterMarket?: Market };

interface StartOptions {
  runtime: Pick<Runtime, 'book' | 'now'>;
  previews: Map<string, StartItem>;
  dividendPosition(s: Ledger): Job['plan'] | undefined;
  checkDividend(plan: Job['plan']): void;
  connected(): void;
  guardL205Open: GuardL205;
  allowAutoResume: ResumePolicy;
}

function checkOpeningCapacity(s: Ledger, item: StartItem, pair: PairConfig, isLegacy: boolean, guardL205Open: GuardL205) {
  if (isLegacy) {
    if (hasNonLegacyOwned(s) || !matched(s.owned, item.view.plan.short) || !new D(s.owned.GATE).eq(item.view.account.positions.GATE)) {
      throw conflict('持仓状态已变化，请重新预览');
    }
  } else {
    const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
    if (!matchedPairPositions(ownedMap, pair) ||
        !new D(ownedQtyFor(s, pair.legA.symbol)).eq(accountPosFor(item.view.account, pair.legA.symbol))) {
      throw conflict('持仓状态已变化，请重新预览');
    }
  }
  const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), item.view.account.assetPrices);
  const fxB = fxRateForCoin(quoteCoinOf(pair.legB.symbol), item.view.account.assetPrices);
  const est = isLegacy
    ? (item.view.pricing.gateLimit && fxA
      ? Number(new D(item.view.plan.slice).times(item.view.pricing.gateLimit).times(fxA).toFixed(2))
      : null)
    : estimatePairBatchUsd(pair, item.view.plan.slice,
      item.view.pricing.gateLimit ?? item.view.pricing.shortEstimate,
      item.view.pricing.shortLimit ?? item.view.pricing.shortEstimate, fxA, fxB);
  guardL205Open(item.view.plan.short, est !== null && Number.isFinite(est) && est > 0 ? est : null, false, pair);
}

export function prepareStart(
  { runtime: { book, now }, previews, dividendPosition, checkDividend, connected, guardL205Open, allowAutoResume }: StartOptions,
  s: Ledger, body: Record<string, unknown>, subject: string,
  { confirmMode, confirmMakerLeg, confirmHedgeOrderType }: ExecutionConfirmation,
) {
  const item = typeof body.previewId === 'string' && previews.get(body.previewId);
  if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
    throw conflict('预览失效，请重新核对账户和计划');
  }
  if (s.leverage && item.view.plan.action !== 'close') throw conflict('杠杆变更结果待核对，暂不能开仓');
  const { exitUntil } = item.view;
  const exit = item.view.plan.exit;
  if (exitUntil !== body.exitUntil || (exit && (!exitUntil || exitUntil <= now() || !item.view.account.positionVersion ||
      body.restoreClose !== undefined || body.continuousReprice !== undefined))) {
    throw conflict('请重新确认条件退出期限及只减授权');
  }
  const mandate = item.view.plan.dividendMandate;
  const owner = dividendPosition(s)?.dividendMandate;
  if (owner && item.view.plan.action === 'open' && (!mandate?.token || owner.token !== mandate.token))
    throw conflict('除息实仓不能与普通任务混合开仓');
  if (mandate && (s.job?.id ?? null) !== mandate.parentId) throw conflict('除息任务归属已变化');
  checkDividend(item.view.plan);
  confirmMode(item.view.plan.mode);
  confirmMakerLeg(item.view.plan);
  confirmHedgeOrderType(item.view.plan);
  connected();
  const pair = resolvePair(item.view.plan);
  requireTradingPair(pair);
  const isLegacy = isLegacyExecution(item.view.plan);
  const aster = hasAsterLeg(pair);

  const needsPositionRead = () => !mandate && item.view.account.positionVersion && !new D(ownedQtyFor(s, pair.legA.symbol)).isZero();

  const commit = (accept: Accept, legIdentities?: ReturnType<typeof requireExitOwnership>) => {
    const jobId = randomUUID(), at = now();
    return accept({ message: '已受理，将在每批发送前重新核对', jobId }, draft => {
      if (draft.rebalance?.config.enabled && draft.rebalance.authorization !== pairKey(pair)) {
        draft.rebalance.config.enabled = false;
        draft.notice = '已切换组合，自动调仓需重新确认';
      }
      if (item.view.plan.action === 'open') {
        if (mandate) draft.dividendPosition = structuredClone(item.view.plan);
        else delete draft.dividendPosition;
      }
      if (mandate || draft.job?.plan.dividendMandate || owner) {
        const reb = draft.rebalance ?? emptyRebalanceState();
        const continuing = mandate?.token && mandate.token === draft.job?.plan.dividendMandate?.token;
        if (!continuing || item.view.plan.action === 'close') {
          const enable = !!mandate?.balance && !!pair.navQtyRatio && item.view.plan.action === 'open';
          reb.config = { ...emptyRebalanceState().config, enabled: enable, minDriftPct: 0.5,
            minDeltaUsd: 10, slippageBps: Number(item.view.plan.slippageBps) };
          reb.authorization = enable ? pairKey(pair) : undefined;
          if (enable) reb.lastAutoNyDate = null;
          draft.rebalance = reb;
        }
      }
      draft.activePair = pair;
      if (!exit) disarmAdl(draft, '任务已更换，请人工核查 ADL');
      const baseOwned = isLegacy ? draft.owned.GATE : new D(ownedQtyFor(draft, pair.legA.symbol)).abs().toFixed();
      const startOwned = item.view.plan.action === 'open' && !new D(baseOwned).isZero()
        ? baseOwned : undefined;
      const previousOpen = item.view.plan.action === 'close' && !owner && !mandate && previousOpening(draft.job, pair);
      draft.job = {
        ...(previousOpen && { previousOpen }),
        id: jobId, plan: item.view.plan, status: 'running', message: '等待首批检查',
        done: '0', ...(startOwned ? { startOwned } : {}), batches: 0, nextAt: at, createdAt: at, validUntil: at + 86_400_000, updatedAt: at, pending: null, lastOrders: [],
      };
      if (exit && exitUntil) {
        if (!legIdentities) throw conflict('条件退出需要当前组合独占、身份完整且已核实的双腿持仓');
        draft.job.validUntil = exitUntil;
        draft.job.conditionalExit = { binding: draft.bindingVersion, pair: pairKey(pair), until: exitUntil,
          positionVersion: item.view.account.positionVersion!, legIdentities, baseA: baseOwned,
          baseB: new D(ownedQtyFor(draft, pair.legB.symbol)).abs().toFixed() };
        draft.job.message = '等待条件退出，未授权开仓或回补';
      } else allowAutoResume(draft, body);
    });
  };
  return {
    item, pair, aster, exit, needsPositionRead, commit,
    checkOpening() {
      if (item.view.plan.action === 'open') checkOpeningCapacity(s, item, pair, isLegacy, guardL205Open);
    },
  };
}
