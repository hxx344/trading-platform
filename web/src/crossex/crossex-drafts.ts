import { parseExit } from '../../../src/crossex/exit-conditions.ts';
import { parseKoreaRules } from '../../../src/crossex/korea.ts';
import type { Account, Job, MakerLeg, PairConfig, Plan, PortfolioRow, Preview, ShortVenue, State,
} from '../../../src/crossex/types.ts';
import type { Quote } from '../../../src/crossex/market.ts';
import { isMakerMode, usesMarketHedge } from '../../../src/crossex/types.ts';
import { computeLegBTargetQty, D, estimatePairBatchUsd, pairStep, qtyForPairAmount,
} from '../../../src/crossex/pair-pricing.ts';
import { accountLevFor, accountPosFor, baseCoinOf, canUseGenericMarketHedge, fxRateForCoin, isLegacyExecution,
  isLegacyKoruPair, hasLimitOnlyLeg, pairKey, pairModeIssue, koreaPair, isTradingPair, legacyKoruPair,
  legacyKoruSymbol, ownedSymbolMap, quoteCoinOf, READ_ONLY_MARKET, resolveMakerLeg, resolvePair, samePair,
  signedFactor, usesGenericMarketHedge } from '../../../src/crossex/pair.ts';
import { qtyForAmount, type Pricing } from '../../../src/crossex/pricing.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { ownershipError, availableToClose, availableToCloseForPair } from './crossex-ownership.ts';
import { resumeScope, confirmMode } from './crossex-recovery.ts';
import { spreadTerms } from './crossex-summary.ts';
import { quantityLabel, shareUnit, sizeLabel } from './crossex-format.ts';

export type Draft = Omit<Plan, 'dividendMandate' | 'intervalSec' | 'mode' | 'makerLeg' | 'korea' | 'exit'> & {
  exit?: { days: 1 | 3 | 7; closeSpreadBps?: string; netProfitUsd?: string; negativePeriods?: string };
  closeBasis?: { pct: 25 | 50 | 100; fingerprint: string; positionVersion?: string | null };
  addition?: Pick<PortfolioRow, 'key' | 'revision' | 'ownedA' | 'ownedB'> & {
    uid: string; jobId?: string; restored: boolean;
    // 跨组时先等目标组快照。null 表示首次快照就没有交易所持仓标识。
    positionVersion?: string | null; invalidated?: boolean;
  };
  conditions?: Partial<Record<keyof NonNullable<Plan['korea']>, string>>;
  mode: NonNullable<Plan['mode']>;
  makerLeg: MakerLeg;
  unit: 'quantity' | 'amount';
  amount: string;
  sliceAmount: string;
  timed: boolean;
  intervalSec: string;
  pair?: PairConfig;
};

export const DEFAULT_DRAFT: Draft = {
  action: 'open', short: 'BINANCE', mode: 'fok', makerLeg: 'A', unit: 'amount', amount: '500000', sliceAmount: '5000', qty: '',
  timed: true, slice: '1000', intervalSec: '60', spreadBps: '0', slippageBps: '10',
  capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
};

export function entryDraft(pair?: PairConfig): Draft {
  if (!pair) return DEFAULT_DRAFT;
  const short = pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE';
  return { ...DEFAULT_DRAFT, pair, short, mode: hasLimitOnlyLeg(pair) ? 'maker' : DEFAULT_DRAFT.mode, shortLeverage: short === 'OKX' ? '12' : '20', amount: '' };
}

export function activePairOfDraft(draft: Pick<Draft, 'pair' | 'short'>): PairConfig {
  return draft.pair && !isLegacyKoruPair(draft.pair) ? draft.pair : legacyKoruPair(draft.short);
}

export function canAddToPair(row: PortfolioRow): boolean {
  const { pair, job } = row;
  if (!isTradingPair(pair) || pairKey(pair) !== row.key || row.pending || row.residual || row.pendingLeverage ||
      row.dividendOwned || (job && (job.plan.dividendMandate || !samePair(resolvePair(job.plan), pair) ||
        (job.status !== 'completed' && job.status !== 'stopped') || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck))) return false;
  const a = new D(row.ownedA).times(signedFactor(pair.legA.side));
  const b = new D(row.ownedB).times(signedFactor(pair.legB.side));
  return a.gt(0) && b.gt(0) && (pair.ratioMode !== 'qty' || a.times(pair.ratio).eq(b));
}

// 从已受理的数量计划重建表单。旧金额已经折算，不能按今天的价格反推或复用上一组的输入。
export function additionDraft(row: PortfolioRow, uid: string, positionVersion?: string | null): Draft | null {
  if (!canAddToPair(row)) return null;
  const { job, pair, key, revision, ownedA, ownedB } = row;
  const source = job?.plan.action === 'open' ? job.plan : job?.previousOpen;
  const draft: Draft = {
    ...entryDraft(pair), unit: 'quantity', timed: false, sliceAmount: '',
    addition: { uid, key, revision, ownedA, ownedB, jobId: job?.id, restored: !!source, positionVersion },
  };
  if (!source) return draft;
  const { qty, slice, intervalSec, mode, hedgeOrderType, spreadBps, slippageBps, feeBps, dividend, korea } = source;
  const resolvedMakerLeg = resolveMakerLeg(source);
  return {
    ...draft, mode: mode ?? 'fok', makerLeg: resolvedMakerLeg, qty, slice,
    ...(hedgeOrderType === 'market' && canUseGenericMarketHedge(pair, mode, resolvedMakerLeg) ? { hedgeOrderType: 'market' as const } : {}),
    timed: new D(qty).gt(slice) || intervalSec > 1, intervalSec: String(intervalSec),
    spreadBps, slippageBps, feeBps, dividend,
    ...(korea && koreaPair(pair) && { conditions: Object.fromEntries(Object.entries(korea).map(([k, v]) => [k, String(v)])) }),
  };
}

export function matchesAddition(draft: Draft, state: State, account: Account): boolean {
  const base = draft.addition;
  if (!base) return true;
  const pair = activePairOfDraft(draft);
  const row = state.portfolio?.pairs.find(r => r.key === base.key);
  return !base.invalidated && base.positionVersion === (account.positionVersion ?? null) &&
    draft.action === 'open' && account.uid === base.uid && pairKey(pair) === base.key &&
    !!state.activePair && samePair(state.activePair, pair) && (!state.ownedPair || samePair(state.ownedPair, pair)) &&
    !!row && canAddToPair(row) && row.revision === base.revision && row.job?.id === base.jobId &&
    state.revision === base.revision && state.job?.id === base.jobId && !state.rebalance?.pending &&
    !state.pendingLeverage && !state.pendingConflict && !state.iocConflict && !state.autoRecovering &&
    row.ownedA === base.ownedA && row.ownedB === base.ownedB &&
    new D(accountPosFor(account, pair.legA.symbol)).eq(base.ownedA) &&
    new D(accountPosFor(account, pair.legB.symbol)).eq(base.ownedB);
}

/**
 * 与后端 P1-14 同口径的本批名义 USD 估算：
 * 同标的同计价币 1:1 双向组合（含 legacy makerLeg='A'/'B'）按单边计一次，避免双扣 2×；
 * 异标的或非 1:1 比例组合按两腿折算 USD 合计。
 */
export function estimateDraftBatchUsd(
  pair: PairConfig,
  legAQty: string | null | undefined,
  market: State['market'],
  account: Account | null,
): number | null {
  if (!legAQty) return null;
  const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
  const fxB = fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
  return estimatePairBatchUsd(pair, legAQty, market.gate.mark, market.short.mark, fxA, fxB);
}

export function closeFingerprint(state: State, pair: PairConfig, row?: PortfolioRow) {
  if (row) return JSON.stringify([pairKey(pair), state.account?.uid, state.bindingVersion, row.revision, row.job?.id, row.ownedA, row.ownedB]);
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  return JSON.stringify([pairKey(pair), state.account?.uid, state.bindingVersion, state.revision, state.job?.id,
    owned[pair.legA.symbol], owned[pair.legB.symbol]]);
}

// A row is a draft source, never a substitute for the selected pair's live position and rules.
export function rowCloseDraft(state: State, row: PortfolioRow): Draft | null {
  if (!state.portfolio?.pairs.includes(row) || !state.account?.uid || !canAddToPair(row)) return null;
  const qty = new D(row.ownedA).abs().toFixed();
  return { ...entryDraft(row.pair), action: 'close', unit: 'quantity', qty, slice: qty, timed: false,
    closeBasis: { pct: 100, fingerprint: closeFingerprint(state, row.pair, row),
      positionVersion: state.activePair && samePair(state.activePair, row.pair) ? state.account.positionVersion ?? null : undefined } };
}

// 快捷比例只填主腿计划。名义组合平仓按两腿实际归属比例折回对冲腿，不能用当前标记价反算。
export function closeQuickAmounts(state: State, pair: PairConfig, now: number) {
  const { account, job, market: { gate, short } } = state;
  if (!account?.uid || state.accountError || !Number.isSafeInteger(account.at) || !(account.at <= now && now < account.at + 6000) ||
      !Array.isArray(account.openOrders) || account.openOrders.length || state.pendingLeverage || state.rebalance?.pending || state.autoRecovering ||
      state.pendingConflict || state.iocConflict || !isTradingPair(pair) ||
      (state.ownedPair && !samePair(state.ownedPair, pair)) || (state.activePair && !samePair(state.activePair, pair)) ||
      (job && (job.plan.dividendMandate || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck ||
        (job.status !== 'completed' && job.status !== 'stopped')))) return null;
  const legacy = isLegacyKoruPair(pair);
  const current = (q: Quote, leg: PairConfig['legA']) => q.venue === leg.venue &&
    (q.symbol === leg.symbol || (legacy && !q.symbol)) && Number.isSafeInteger(q.ruleAt) && q.ruleAt <= now && now < q.ruleAt + 30_000;
  if (!gate.rule || !short.rule || !current(gate, pair.legA) || !current(short, pair.legB)) return null;
  try {
    const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
    const a = new D(owned[pair.legA.symbol] ?? '0').times(signedFactor(pair.legA.side));
    const b = new D(owned[pair.legB.symbol] ?? '0').times(signedFactor(pair.legB.side));
    const minA = new D(gate.rule.min), minB = new D(short.rule.min);
    const stepA = new D(gate.rule.step), stepB = new D(short.rule.step);
    if (![a, b, minA, minB, stepA, stepB, new D(pair.ratio)].every(n => n.isFinite() && n.gt(0)) ||
        !a.mod(stepA).isZero() || !b.mod(stepB).isZero() || (pair.ratioMode === 'qty' && !a.times(pair.ratio).eq(b))) return null;
    if (ownershipError(state, { action: 'close', pair, short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', qty: a.toFixed() })) return null;
    if (state.portfolio) {
      const row = state.portfolio.pairs.find(r => r.key === pairKey(pair));
      if (!row || !samePair(row.pair, pair) || row.revision !== state.revision || row.job?.id !== job?.id ||
          row.residual || row.pending || row.pendingLeverage || row.dividendOwned ||
          !new D(row.ownedA).eq(owned[pair.legA.symbol]!) || !new D(row.ownedB).eq(owned[pair.legB.symbol]!)) return null;
    }
    const step = pairStep(pair, gate.rule.step, short.rule.step);
    const amount = (pct: number) => {
      const qa = a.times(pct).div(100).div(step).floor().times(step);
      const qb = qa.eq(a) ? b : b.times(qa).div(a).div(stepB).floor().times(stepB);
      if (qa.gt(1e12) || qa.dp() > 24 || qa.lt(minA) || qb.lt(minB) ||
          (qa.lt(a) && (a.minus(qa).lt(minA) || b.minus(qb).lt(minB)))) return '';
      return qa.toFixed();
    };
    return { 25: amount(25), 50: amount(50), 100: amount(100) };
  } catch { return null; }
}

export function pausedDraft({ plan }: Job) {
  const { qty, slice, spreadBps, slippageBps, intervalSec } = plan;
  return { qty, slice, intervalSec: String(intervalSec), spreadBps, slippageBps };
}
export type PausedDraft = ReturnType<typeof pausedDraft>;

export function editScope(state: State, now: number) {
  const job = state.job;
  if (!job || job.stopRequested || job.pendingHedge || job.hedgeCheck || state.rebalance?.pending ||
      state.pendingLeverage || state.pendingConflict || state.iocConflict) return null;
  const scope = resumeScope(state, now);
  return scope && { ...scope, jobId: job.id, bindingVersion: state.bindingVersion };
}

export function pausedChanges(job: Job, draft: PausedDraft) {
  const spread = spreadTerms(job.plan);
  const qty = field(draft.qty, '总量', 0, 1e12);
  const slice = field(draft.slice, '每批上限', 0, 1e12);
  const remaining = new Decimal(qty).minus(job.done);
  if (!remaining.gt(0)) throw new Error('新总量须大于已完成数量，如需结束请停止任务');
  if (!new Decimal(slice).gt(0) || new Decimal(slice).gt(qty)) throw new Error('每批上限须大于零且不超过总量');
  const fields = {
    qty, slice, intervalSec: Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)),
    spreadBps: spread ? field(draft.spreadBps, spread.label, -10000, 10000) : job.plan.spreadBps,
    slippageBps: field(draft.slippageBps, '滑点上限', 0, 500),
  };
  if (Object.entries(fields).every(([key, v]) => new Decimal(v).eq(job.plan[key as keyof PausedDraft]))) {
    throw new Error('请先修改任务参数');
  }
  return { fields, remaining: remaining.toFixed() };
}

export function toClose(state: Pick<State, 'owned'>, short: ShortVenue): Partial<Draft> {
  return { action: 'close', unit: 'quantity', qty: availableToClose(state, short) };
}

function field(text: string, title: string, low: number, high?: number, integer = false) {
  const value = text.trim();
  if (!(integer ? /^\d{1,12}$/ : /^-?\d{1,12}(\.\d{1,8})?$/).test(value)) throw new Error('请填写有效的' + title);
  if (new Decimal(value).lt(low) || (high !== undefined && new Decimal(value).gt(high))) {
    throw new Error(title + (high === undefined ? '不能小于 ' + low : '须在 ' + low + ' 至 ' + high + ' 之间'));
  }
  return value;
}

// 归属持仓和金额折算后的数量可能超过普通手填框的位数。加仓和平仓沿用 parsePlan 数量范围。
function quantityField(draft: Draft, key: 'qty' | 'slice', title: string) {
  if (!draft.addition && draft.action !== 'close') return field(draft[key], title, 0);
  const value = draft[key].trim();
  if (!/^\d{1,18}(?:\.\d{1,24})?$/.test(value) || new D(value).gt(1e12)) throw new Error('请填写有效的' + title);
  return value;
}

function marketMatchesDraft(
  draft: Pick<Draft, 'short' | 'pair' | 'mode' | 'makerLeg' | 'hedgeOrderType'>,
  market: State['market'],
): { pair: PairConfig; isLegacy: boolean; error: string | null } {
  const pair = activePairOfDraft(draft);
  const isLegacy = isLegacyExecution({ pair, short: draft.short, mode: draft.mode, makerLeg: draft.makerLeg });
  if (!isTradingPair(pair)) return { pair, isLegacy, error: READ_ONLY_MARKET };
  const modeIssue = pairModeIssue(pair, draft.mode, draft.makerLeg, undefined, isLegacy ? undefined : draft.hedgeOrderType);
  if (modeIssue) return { pair, isLegacy, error: modeIssue };
  if (isLegacy) {
    if (market.short.venue !== draft.short || market.gate.venue !== 'GATE' ||
        (market.gate.symbol && market.gate.symbol !== legacyKoruSymbol('GATE')) ||
        (market.short.symbol && market.short.symbol !== legacyKoruSymbol(draft.short))) {
      return { pair, isLegacy, error: '等待当前组合的盘口' };
    }
    return { pair, isLegacy, error: null };
  }
  if ((market.gate.symbol ? market.gate.symbol !== pair.legA.symbol : market.gate.venue !== pair.legA.venue) ||
      (market.short.symbol ? market.short.symbol !== pair.legB.symbol : market.short.venue !== pair.legB.venue)) {
    return { pair, isLegacy, error: '等待所选组合的最新盘口' };
  }
  return { pair, isLegacy, error: null };
}

export function tryConvertAmountToShares(
  draft: Pick<Draft, 'short' | 'pair' | 'mode' | 'makerLeg'>,
  market: State['market'],
  account: Account | null,
  rawAmount: string | undefined,
): string | null {
  const value = (rawAmount ?? '').trim();
  if (!/^\d{1,12}(\.\d{1,8})?$/.test(value)) return null;
  if (!new Decimal(value).gt(0)) return null;
  const { pair, isLegacy, error } = marketMatchesDraft(draft, market);
  if (error) return null;
  const qty = isLegacy
    ? qtyForAmount(market, value)
    : qtyForPairAmount(market, pair, value, account?.assetPrices);
  return qty && new Decimal(qty).gt(0) ? qty : null;
}

export function switchToQuantityPatch(
  draft: Draft,
  market: State['market'],
  account: Account | null,
  preview?: Preview | null,
): Partial<Draft> {
  const qty = preview?.plan.qty ?? tryConvertAmountToShares(draft, market, account, draft.amount) ?? '';
  const slice = (preview && draft.timed ? preview.plan.slice : null)
    ?? tryConvertAmountToShares(draft, market, account, draft.sliceAmount)
    ?? draft.slice;
  return { unit: 'quantity', qty, slice };
}

export function closeSwitchPatch(
  state: Pick<State, 'owned' | 'ownedBySymbol' | 'market' | 'account'>,
  draft: Draft,
  pair: PairConfig,
  pairedShort?: ShortVenue | null,
): Partial<Draft> {
  const isTargetLegacy = pairedShort ? true : isLegacyKoruPair(pair);
  const targetShort = pairedShort ?? draft.short;
  const targetPair = pairedShort ? legacyKoruPair(pairedShort) : pair;
  const base: Partial<Draft> = isTargetLegacy
    ? { ...toClose(state, targetShort), ...(pairedShort ? { pair: undefined, short: pairedShort } : {}) }
    : { action: 'close', unit: 'quantity', qty: availableToCloseForPair(state, pair) };
  if (draft.action === 'open' && draft.unit === 'amount') {
    const sameTarget = samePair(activePairOfDraft(draft), targetPair) && (!pairedShort || draft.short === pairedShort);
    if (sameTarget) {
      const convertedSlice = tryConvertAmountToShares(
        { ...draft, pair: targetPair, short: targetShort }, state.market, state.account, draft.sliceAmount,
      );
      if (convertedSlice) return { ...base, slice: convertedSlice };
    }
  }
  return base;
}

export interface AmountDisplay {
  totalLead: string;
  totalQty: string;
  totalUnit: string;
  totalSuffix: string;
  batchLead: string;
  batchQty: string;
  batchUnit: string;
  batchSuffix: string;
}

function positiveQtyText(value: string | null | undefined): string | null {
  if (value == null || value === '' || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const d = new Decimal(value);
  return d.isFinite() && d.gt(0) ? value : null;
}

export function estimateAmountDisplay(input: {
  draft: Draft;
  pair: PairConfig;
  market: State['market'];
  account: Account | null;
  preview: Preview | null;
  plan: Plan | null | undefined;
  pricing: Pricing | null | undefined;
}): AmountDisplay {
  const { draft, pair, market, account, preview, plan, pricing } = input;
  const locked = Boolean(preview);
  const activePlan = preview?.plan ?? plan ?? null;
  const activePricing = preview?.pricing ?? pricing ?? null;
  const effectiveMode = activePlan?.mode ?? draft.mode;
  const maker = isMakerMode(effectiveMode);
  const makerLeg: MakerLeg = maker ? (activePlan ? resolveMakerLeg(activePlan) : draft.makerLeg) : 'A';
  const effectiveShort = activePlan?.short ?? draft.short;
  const scopedDraft = { ...draft, pair, short: effectiveShort, mode: effectiveMode, makerLeg };
  const isLegacyExec = isLegacyExecution({ pair, short: effectiveShort, mode: effectiveMode, makerLeg });
  const notionalPair = !isLegacyExec && pair.ratioMode === 'notional';
  const legBRole = maker && makerLeg === 'B' ? '挂单腿' : '对冲腿';
  const baseA = baseCoinOf(pair.legA.symbol) ?? 'KORU';
  const baseB = baseCoinOf(pair.legB.symbol) ?? pair.legB.symbol;
  const legALabel = isLegacyExec ? '每腿' : '主腿';
  const totalLead = `${locked ? '预览锁定' : '当前'}总计${legALabel}`;
  const totalQty = activePlan?.qty ?? '—';
  const totalUnit = quantityLabel(baseA);
  const batchLead = locked ? `预览锁定每批上限${legALabel}` : `当前每批上限折算${legALabel}`;
  const batchQty = activePlan?.slice ?? '—';
  const batchUnit = totalUnit;

  if (!activePlan) {
    return {
      totalLead, totalQty, totalUnit, totalSuffix: '。实际金额随成交价变化。',
      batchLead, batchQty, batchUnit, batchSuffix: '。',
    };
  }

  const nextA = positiveQtyText(activePricing?.next);
  const nextB = positiveQtyText(activePricing?.nextB);
  let totalSuffix = '。实际金额随成交价变化。';
  if (!isLegacyExec) {
    const ratioLabel = notionalPair ? `按 1:${pair.ratio} 名义` : `按 1:${pair.ratio} ${shareUnit(baseA) ? '等股' : '数量'}`;
    const singleBatchExact = Boolean(nextA && nextB && new Decimal(nextA).eq(activePlan.qty));
    if (singleBatchExact) {
      totalSuffix = locked
        ? `（${legBRole} ${nextB} ${quantityLabel(baseB)}，${ratioLabel}）。实际金额随成交价变化。`
        : `（${legBRole}总计${notionalPair ? '约 ' : ' '}${nextB} ${quantityLabel(baseB)}，${ratioLabel}）。实际金额随成交价变化。`;
    } else if (locked) {
      totalSuffix = `（${legBRole}${ratioLabel}逐批配算）。实际金额随成交价变化。`;
    } else {
      let totalB: string | null = null;
      const { error } = marketMatchesDraft(scopedDraft, market);
      const stepB = market.short.rule?.step;
      if (!error && stepB) {
        try {
          if (pair.ratioMode === 'qty') {
            const b = computeLegBTargetQty(pair, new Decimal(activePlan.qty), new Decimal(1), new Decimal(1), new Decimal(1), new Decimal(1), stepB);
            if (b.isFinite() && b.gt(0)) totalB = b.toFixed();
          } else {
            const markA = positiveQtyText(market.gate.mark);
            const markB = positiveQtyText(market.short.mark);
            const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
            const fxB = fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
            if (markA && markB && fxA && fxB) {
              const b = computeLegBTargetQty(
                pair, new Decimal(activePlan.qty), new Decimal(markA), new Decimal(markB),
                new Decimal(fxA), new Decimal(fxB), stepB,
              );
              if (b.isFinite() && b.gt(0)) totalB = b.toFixed();
            }
          }
        } catch {
          totalB = null;
        }
      }
      totalSuffix = totalB
        ? `（${legBRole}总计${notionalPair ? '约 ' : ' '}${totalB} ${quantityLabel(baseB)}，${ratioLabel}）。实际金额随成交价变化。`
        : `（${legBRole}${ratioLabel}自动配算）。实际金额随成交价变化。`;
    }
  }

  let capNote = '';
  if (locked) {
    if (new Decimal(activePlan.slice).gte(activePlan.qty)) capNote = '（等效单次）';
  } else {
    const rawSlice = tryConvertAmountToShares(scopedDraft, market, account, draft.sliceAmount);
    if (rawSlice && new Decimal(rawSlice).gt(activePlan.qty)) capNote = '（已按总量封顶，等效单次）';
    else if (new Decimal(activePlan.slice).gte(activePlan.qty)) capNote = '（等效单次）';
  }

  const firstBatchAdjusted = Boolean(nextA && !new Decimal(nextA).eq(activePlan.slice));
  let batchSuffix: string;
  if (isLegacyExec) {
    batchSuffix = firstBatchAdjusted ? `（首批 ${nextA} 股）${capNote}。` : `${capNote}。`;
  } else if (firstBatchAdjusted) {
    batchSuffix = `（首批主腿 ${nextA} ${sizeLabel(baseA)}${nextB ? `，${legBRole} ${nextB} ${quantityLabel(baseB)}` : ''}）${capNote}。`;
  } else if (nextB) {
    batchSuffix = `，${locked ? '首批' : '单批'}${legBRole} ${nextB} ${quantityLabel(baseB)}${capNote}。`;
  } else {
    batchSuffix = `${capNote}。`;
  }

  return { totalLead, totalQty, totalUnit, totalSuffix, batchLead, batchQty, batchUnit, batchSuffix };
}

function resolveSlice(
  draft: Draft,
  market: State['market'],
  pair: PairConfig,
  isLegacy: boolean,
  account: Account | null,
  amountMode: boolean,
  qty: string,
): string {
  if (!draft.timed) return qty;
  if (amountMode) {
    const sliceAmt = field(draft.sliceAmount ?? '', '每批上限金额', 0);
    if (!new Decimal(sliceAmt).gt(0)) throw new Error('每批上限金额必须大于 0');
    const converted = isLegacy
      ? qtyForAmount(market, sliceAmt)
      : qtyForPairAmount(market, pair, sliceAmt, account?.assetPrices);
    if (!converted || !new Decimal(converted).gt(0)) {
      throw new Error('每批上限金额过小，无法折算有效股数，请适当提高每批上限金额');
    }
    return Decimal.min(converted, qty).toFixed();
  }
  const slice = quantityField(draft, 'slice', '每批上限');
  if (!new Decimal(slice).gt(0)) throw new Error('每批股数必须大于 0');
  return Decimal.min(slice, qty).toFixed();
}

export function toPlan(draft: Draft, market: State['market'], account: Account | null, explicitPair = false): Plan {
  const { action, short } = draft;
  const { pair, isLegacy, error } = marketMatchesDraft(draft, market);
  if (error) throw new Error(error);
  const amountMode = action === 'open' && draft.unit === 'amount';
  if (draft.exit && (action !== 'close' || isLegacy)) throw new Error('条件退出只适用于普通配对的只减平仓');
  if (isLegacy) {
    const qty = amountMode
      ? qtyForAmount(market, field(draft.amount, '每腿参考金额', 0))
      : quantityField(draft, 'qty', '每腿股数');
    if (!qty || !new Decimal(qty).gt(0)) throw new Error(amountMode ? '无法折算股数，请核对标记价、步长和金额' : '每腿股数必须大于 0');
    const slice = resolveSlice(draft, market, pair, true, account, amountMode, qty);
    const intervalSec = draft.timed ? Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)) : 1;
    return {
      action, short, ...(explicitPair ? { pair } : {}), ...confirmMode({ mode: draft.mode, makerLeg: draft.makerLeg }), qty, slice, intervalSec,
      spreadBps: field(draft.spreadBps, '最低价差', -10000, 10000),
      slippageBps: field(draft.slippageBps, usesMarketHedge(draft) ? '挂单前对冲滑点上限' : isMakerMode(draft.mode) ? '对冲滑点上限' : '单腿滑点上限', 0, 500),
      capital: account ? DEFAULT_DRAFT.capital : field(draft.capital, '模拟本金', 0.00000001),
      gateLeverage: account?.leverage.GATE ?? field(draft.gateLeverage, 'Gate 模拟杠杆', 1, undefined, true),
      shortLeverage: account?.leverage[short] ?? field(draft.shortLeverage, '空腿模拟杠杆', 1, undefined, true),
      feeBps: field(draft.feeBps, '手续费率', 0, 10000),
      dividend: field(draft.dividend, '每股股息差', 0),
    };
  }
  const qty = amountMode
    ? qtyForPairAmount(market, pair, field(draft.amount, '主腿参考金额', 0), account?.assetPrices)
    : quantityField(draft, 'qty', '主腿股数');
  if (!qty || !new Decimal(qty).gt(0)) {
    throw new Error(amountMode ? '无法折算股数，请核对标记价、步长与计价币汇率' : '主腿股数必须大于 0');
  }
  const slice = resolveSlice(draft, market, pair, false, account, amountMode, qty);
  const spread = spreadTerms({ ...draft, pair });
  const intervalSec = draft.timed ? Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)) : 1;
  const exit = draft.exit && parseExit({
    days: draft.exit.days,
    ...(draft.exit.closeSpreadBps && { closeSpreadBps: draft.exit.closeSpreadBps }),
    ...(draft.exit.netProfitUsd && { netProfitUsd: draft.exit.netProfitUsd }),
    ...(draft.exit.negativePeriods && { negativePeriods: /^[2-7]$/.test(draft.exit.negativePeriods) ? Number(draft.exit.negativePeriods) : NaN }),
  }, pair);
  const rules = koreaPair(pair) && draft.conditions ? parseKoreaRules(Object.fromEntries(
    Object.entries(draft.conditions).filter(([, value]) => value.trim() !== '').map(([key, value]) => {
      if (!/^\d{1,11}(?:\.\d{1,6})?$/.test(value)) throw new Error('组合条件请填写有效非负数字');
      return [key, Number(value)];
    })), action) : undefined;
  const levA = (account ? accountLevFor(account, pair.legA.symbol) : undefined) ?? field(draft.gateLeverage, '主腿杠杆', 1, undefined, true);
  const levB = (account ? accountLevFor(account, pair.legB.symbol) : undefined) ?? field(draft.shortLeverage, '对冲腿杠杆', 1, undefined, true);
  const marketHedge = usesGenericMarketHedge({ ...draft, pair });
  return {
    action,
    short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
    pair,
    ...(rules && Object.keys(rules).length ? { korea: rules } : {}),
    ...(exit && { exit }),
    ...confirmMode({ mode: draft.mode, makerLeg: draft.makerLeg, ...(marketHedge ? { hedgeOrderType: 'market' as const } : {}) }),
    qty,
    slice,
    intervalSec,
    spreadBps: spread ? field(draft.spreadBps, spread.label, -10000, 10000) : '0',
    slippageBps: field(draft.slippageBps, marketHedge ? '挂单前对冲滑点上限' : isMakerMode(draft.mode) ? '对冲滑点上限' : '单腿滑点上限', 0, 500),
    capital: account ? DEFAULT_DRAFT.capital : field(draft.capital, '模拟本金', 0.00000001),
    gateLeverage: levA,
    shortLeverage: levB,
    legALeverage: levA,
    legBLeverage: levB,
    feeBps: field(draft.feeBps, '手续费率', 0, 10000),
    dividend: field(draft.dividend, '每股股息差', 0),
  };
}
