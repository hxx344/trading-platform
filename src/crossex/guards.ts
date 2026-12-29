import { parseExit } from './exit-conditions.ts';
import { pepeOpeningIssue } from './pepe.ts';
import { koreaPair } from './pair.ts';
import { parseKoreaRules } from './korea.ts';
import { exactKeys } from '../contracts.ts';
import Decimal from '../vendor/decimal.mjs';
import { conflict, makerCloseReview, venues, type Ledger } from './ledger.ts';
import {
  accountLevFor,
  accountPosFor,
  activeOwnedSymbols,
  fxRateForCoin,
  hasNonLegacyOwned,
  makerSpreadNeedsFx,
  MISSING_SPREAD_FX,
  isLegacyKoruPair,
  isLegacyVenue,
  legacyKoruPair,
  pairModeIssue,
  legacyKoruSymbol,
  ownedQtyFor,
  ownedSymbolMap,
  parsePairConfig,
  isTradingPair,
  READ_ONLY_MARKET,
  quoteCoinOf,
  residualInfoForPair,
  resolvePair,
  signedFactor,
} from './pair.ts';
import { isFokMode, isMakerMode, type Account, type BalanceStrategy, type LegacyVenue, type PairConfig, type Plan, type ShortVenue, type Venue } from './types.ts';

export const D = Decimal.clone({ precision: 64 });
export const active = (s: Ledger) =>
  s.inBatch || !!s.job?.pending || !!s.rebalance?.pending || ['running', 'review', 'paused'].includes(s.job?.status ?? '');
export const isFlat = (positions: Readonly<Record<LegacyVenue, string>>, bySymbol?: Readonly<Record<string, string>>) => {
  if (bySymbol) {
    const merged = ownedSymbolMap(positions, bySymbol);
    return Object.values(merged).every(q => new D(q).isZero());
  }
  return venues.every(venue => new D(positions[venue]).isZero());
};
export const matched = (positions: Readonly<Record<LegacyVenue, string>>, short: ShortVenue) =>
  new D(positions.GATE).gte(0) && new D(positions.GATE).neg().eq(positions[short])
  && new D(positions[short === 'OKX' ? 'BINANCE' : 'OKX']).isZero();

/** 检查通用双腿持仓归属：非目标合约全为 0，且目标两腿方向符合 pair 定义（同量模式下精确满足 ratio）。 */
export function matchedPairPositions(
  ownedMap: Readonly<Record<string, string>>,
  pair: PairConfig,
  opts?: { allowRatioDrift?: boolean },
): boolean {
  const { legA, legB } = pair;
  for (const [sym, raw] of Object.entries(ownedMap)) {
    if (sym === legA.symbol || sym === legB.symbol) continue;
    if (!new D(raw).isZero()) return false;
  }
  const a = new D(ownedMap[legA.symbol] ?? '0');
  const b = new D(ownedMap[legB.symbol] ?? '0');
  if (a.isZero() && b.isZero()) return true;
  if (a.isZero() || b.isZero()) return false;
  const signA = signedFactor(legA.side);
  const signB = signedFactor(legB.side);
  if (signA > 0 ? a.lte(0) : a.gte(0)) return false;
  if (signB > 0 ? b.lte(0) : b.gte(0)) return false;
  if (pair.ratioMode === 'qty' && !opts?.allowRatioDrift) {
    return a.abs().times(pair.ratio).eq(b.abs());
  }
  // 异标的名义配比受价格波动影响，允许存在偏离（由自动/手动调仓对齐）
  return true;
}

export function requireJobWindow(job: { validUntil: number }, now: number) {
  if (!Number.isSafeInteger(job.validUntil) || now >= job.validUntil || now < job.validUntil - 86_400_000) {
    throw conflict('本次确认已满 24 小时或时钟异常，已暂停。继续执行须重新确认');
  }
}

export function requireCurrent(account: Account, now: number) {
  if (!Number.isSafeInteger(account.at) || now - account.at < 0 || now - account.at >= 6000) throw conflict('账户现场已过期，请重新核对');
  if (account.openOrders.length) {
    const allLegacy = account.openOrders.every(o => !o.symbol || (isLegacyVenue(o.venue) && o.symbol === legacyKoruSymbol(o.venue)));
    throw conflict(allLegacy ? 'KORU 仍有挂单，请先核对' : 'CrossEx 仍有挂单，请先核对');
  }
}
export function requireOwned(state: Ledger, account: Account, now: number) {
  requireCurrent(account, now);
  if (!state.binding || state.binding.uid !== account.uid) throw conflict('账户身份已变化');
  if (venues.some(v => !new D(account.positions[v]).eq(state.owned[v]))) {
    throw conflict('实际持仓与本模块成交不符，禁止操作外部仓位');
  }
  const expectedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const allSyms = new Set([...Object.keys(expectedMap), ...Object.keys(account.positionsBySymbol ?? {})]);
  for (const sym of allSyms) {
    if (!new D(accountPosFor(account, sym)).eq(expectedMap[sym] ?? '0')) {
      throw conflict(`实际持仓（${sym}）与本模块成交不符，禁止操作外部仓位`);
    }
  }
}

// 调整与核实都须看到专户的完整配对或空仓。只减平仓可改变配对数量，不能沿用调整前的数量。
export function requireLeverageReady(state: Ledger, account: Account, now: number) {
  if (state.inBatch || state.job?.pending || state.rebalance?.pending) throw conflict('请先核清在途批次、未决委托和残腿');
  if (active(state)) throw conflict('请先完成或停止当前任务，待核对任务须先核实');
  requireOwned(state, account, now);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  if (isFlat(state.owned, ownedMap)) return;
  const pair = state.job ? resolvePair(state.job.plan) : state.activePair;
  if (!pair || !matchedPairPositions(ownedMap, pair)) {
    throw conflict('两腿持仓不匹配，请先处理残腿');
  }
}

export function requireTradingPair(pair: PairConfig) {
  if (!isTradingPair(pair)) throw conflict(READ_ONLY_MARKET);
}
export function requirePlan(state: Ledger, account: Account, plan: Plan, now: number, done = '0', base?: string) {
  requireOwned(state, account, now);
  const pair = resolvePair(plan);
  requireTradingPair(pair);
  const modeIssue = pairModeIssue(pair, plan.mode, plan.makerLeg, plan.dividendMandate, plan.hedgeOrderType);
  if (modeIssue) throw conflict(modeIssue);
  const legacy = isLegacyKoruPair(pair);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  if (legacy) {
    if (hasNonLegacyOwned(state) || !matched(state.owned, plan.short)) throw conflict('两腿持仓不匹配，请核对空腿场所及残腿');
  } else {
    if (!matchedPairPositions(ownedMap, pair)) {
      throw conflict('当前持仓与目标组合不匹配，请先平仓或切换回原组合');
    }
  }
  const legAOwned = new D(ownedQtyFor(state, pair.legA.symbol)).abs();
  const legALev = plan.legALeverage ?? plan.gateLeverage;
  const legBLev = plan.legBLeverage ?? plan.shortLeverage;
  if (plan.action === 'open') {
    if (base !== undefined) {
      const prior = new D(base);
      if (!prior.isFinite() || prior.lt(0) || !legAOwned.eq(prior.plus(done))) {
        throw conflict('实际持仓与本次开仓进度不一致');
      }
    }
    if (state.leverage) throw conflict('杠杆变更结果待核对');
    if (account.openBlocked) throw conflict(account.openBlocked);
    const liveLevA = accountLevFor(account, pair.legA.symbol);
    const liveLevB = accountLevFor(account, pair.legB.symbol);
    if (!liveLevA || !liveLevB) throw conflict('未能读取组合两腿实时杠杆，请刷新核对');
    if (!new D(legALev).eq(liveLevA) || !new D(legBLev).eq(liveLevB)) {
      throw conflict('实际杠杆已变化，请重新预览');
    }
    for (const leg of [pair.legA, pair.legB]) {
      const coin = quoteCoinOf(leg.symbol) ?? '计价币';
      if (!fxRateForCoin(coin, account.assetPrices)) throw conflict(`缺少 ${coin} 折 USD 实时估值，暂不支持开仓`);
    }
  } else if (isMakerMode(plan.mode) && makerSpreadNeedsFx(pair) && [pair.legA, pair.legB].some(leg =>
    !fxRateForCoin(quoteCoinOf(leg.symbol), account.assetPrices))) {
    throw conflict(MISSING_SPREAD_FX);
  } else if (new D(plan.qty).minus(done).gt(legAOwned)) {
    throw conflict('超出本模块可平股数');
  }
}

export type ResidualState =
  | { kind: 'matched'; pairedQty: string; shortVenue: ShortVenue | null }
  | { kind: 'abnormal'; reason: string }
  | {
    kind: 'residual';
    pairedQty: string;
    residualQty: string;
    residualSide: 'long' | 'short';
    excessVenue: LegacyVenue;
    excessSymbol?: string;
    missingVenue: LegacyVenue;
    missingSymbol?: string;
    shortVenue: ShortVenue;
    reduceOrder: { venue: LegacyVenue; symbol?: string; side: 'BUY' | 'SELL'; reduceOnly: true };
    hedgeOrder: { venue: LegacyVenue; symbol?: string; side: 'BUY' | 'SELL'; reduceOnly: false };
  };

export function residualInfo(positions: Record<LegacyVenue, string>, fallbackShort?: ShortVenue): ResidualState {
  const gate = new D(positions.GATE);
  const bn = new D(positions.BINANCE);
  const okx = new D(positions.OKX);
  if (gate.lt(0) || bn.gt(0) || okx.gt(0)) {
    return { kind: 'abnormal', reason: '持仓方向异常，请到 CrossEx 人工核查' };
  }
  if (!bn.isZero() && !okx.isZero()) {
    return { kind: 'abnormal', reason: 'Binance 与 OKX 同时持有空仓，请到 CrossEx 人工核查' };
  }
  const shortVenue: ShortVenue | null = !bn.isZero() ? 'BINANCE' : !okx.isZero() ? 'OKX' : (fallbackShort ?? null);
  if (!shortVenue) {
    if (gate.isZero()) return { kind: 'matched', pairedQty: '0', shortVenue: null };
    return { kind: 'abnormal', reason: '缺少目标空腿场所，请先核对计划' };
  }
  const shortAbs = new D(positions[shortVenue]).neg();
  const diff = gate.minus(shortAbs);
  if (diff.isZero()) {
    return { kind: 'matched', pairedQty: gate.toFixed(), shortVenue: gate.gt(0) ? shortVenue : null };
  }
  if (diff.gt(0)) {
    return {
      kind: 'residual',
      pairedQty: shortAbs.toFixed(),
      residualQty: diff.toFixed(),
      residualSide: 'long',
      excessVenue: 'GATE',
      missingVenue: shortVenue,
      shortVenue,
      reduceOrder: { venue: 'GATE', side: 'SELL', reduceOnly: true },
      hedgeOrder: { venue: shortVenue, side: 'SELL', reduceOnly: false },
    };
  }
  return {
    kind: 'residual',
    pairedQty: gate.toFixed(),
    residualQty: diff.neg().toFixed(),
    residualSide: 'short',
    excessVenue: shortVenue,
    missingVenue: 'GATE',
    shortVenue,
    reduceOrder: { venue: shortVenue, side: 'BUY', reduceOnly: true },
    hedgeOrder: { venue: 'GATE', side: 'BUY', reduceOnly: false },
  };
}

export function requireBalanceReady(
  state: Ledger,
  account: Account,
  now: number,
  strategy: BalanceStrategy,
  fallbackShort?: ShortVenue,
) {
  if (!state.job) throw conflict('未找到对应任务记录，请刷新核对');
  if (!isLegacyKoruPair(resolvePair(state.job.plan)) || hasNonLegacyOwned(state)) {
    throw conflict('非 legacy 合约委托不能写入 legacy 归属；当前持仓与目标组合不匹配，请先平仓或切换回原组合');
  }
  if (state.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
  if (state.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
  if (state.job.pending || state.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
  if (strategy === 'hedge' && state.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
  requireOwned(state, account, now);
  const info = residualInfo(state.owned, state.job.plan.short ?? fallbackShort);
  if (info.kind === 'abnormal') throw conflict(info.reason);
  if (info.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
  return info;
}

export function requireBalanceDirection(state: Ledger, reduceOnly: boolean) {
  if (makerCloseReview(state.closeReview)) throw conflict('平仓原号冲突，请先核对原单及持仓并停止或交接');
  if (!reduceOnly && (state.job?.plan.exit || state.job?.conditionalExit)) throw conflict('条件退出残腿仅允许只减，请核对原仓');
}

export function requirePairBalanceReady(
  state: Ledger,
  account: Account,
  now: number,
  strategy: BalanceStrategy,
  pair: PairConfig,
) {
  requireBalanceDirection(state, strategy === 'reduce');
  if (!state.job) throw conflict('未找到对应任务记录，请刷新核对');
  if (!isTradingPair(pair)) throw conflict('当前组合仅限查看，不支持一键平衡');
  if (pair.ratioMode !== 'qty') throw conflict('名义配比组合请使用调仓卡片对齐');
  if (state.dividendPosition) throw conflict('除息持仓请走除息流程处理');
  if (state.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
  if (state.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
  if (state.job.pending || state.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
  if (strategy === 'hedge' && state.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
  if (strategy === 'hedge' && pepeOpeningIssue(pair)) throw conflict('PEPE 组合当前仅支持只减平仓，暂不能开仓补齐');
  requireOwned(state, account, now);
  const info = residualInfoForPair(ownedSymbolMap(state.owned, state.ownedBySymbol), pair);
  if (info.kind === 'abnormal') throw conflict(info.reason);
  if (info.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
  return info;
}

export function parseBalanceStrategy(raw: unknown): BalanceStrategy {
  if (raw !== 'reduce' && raw !== 'hedge') throw conflict('平衡模式仅支持只减平仓（reduce）或补齐缺失腿（hedge）');
  return raw;
}

export function parseSlippageBps(raw: unknown): string {
  if (typeof raw !== 'string' || !/^\d{1,4}(?:\.\d{1,8})?$/.test(raw) || new D(raw).lt(0) || new D(raw).gt(500)) {
    throw conflict('滑点上限须为 0 至 500 bp 的有效数值');
  }
  return new D(raw).toFixed();
}

export function parseShort(raw: unknown): ShortVenue {
  if (raw !== 'BINANCE' && raw !== 'OKX') throw conflict('空腿仅支持 Binance 或 OKX');
  return raw;
}
export function parsePlan(raw: unknown, mandate?: Plan['dividendMandate']): Plan {
  const p = exactKeys(raw, ['action', 'short', 'qty', 'slice', 'intervalSec', 'slippageBps', 'spreadBps',
    'capital', 'gateLeverage', 'shortLeverage', 'feeBps', 'dividend'], ['mode', 'makerLeg', 'hedgeOrderType', 'pair', 'legALeverage', 'legBLeverage', 'korea', 'exit']);
  if (!isFokMode(p.mode) && !isMakerMode(p.mode)) throw conflict('执行模式仅支持双 FOK、普通 Maker 或 RPI');
  if (p.makerLeg !== undefined && p.makerLeg !== 'A' && p.makerLeg !== 'B') throw conflict('挂单腿仅支持主腿（A）或对冲腿（B）');
  if (p.makerLeg === 'B' && !isMakerMode(p.mode)) throw conflict('仅 Maker 或 RPI 模式支持切换挂单腿');
  if (p.hedgeOrderType !== undefined && p.hedgeOrderType !== 'ioc' && p.hedgeOrderType !== 'market') {
    throw conflict('对冲方式仅支持限价 IOC 或市价');
  }
  if (p.action !== 'open' && p.action !== 'close') throw conflict('须指定开仓或平仓');
  if (typeof p.intervalSec !== 'number' || !Number.isInteger(p.intervalSec) || p.intervalSec < 1 || p.intervalSec > 86400) {
    throw conflict('间隔须为 1 至 86400 秒的整数');
  }
  function numeric(key: string, min: number, max: number) {
    const text = p[key];
    if (typeof text !== 'string' || !/^-?\d{1,18}(?:\.\d{1,24})?$/.test(text)
      || new D(text).lt(min) || new D(text).gt(max)) throw conflict('请核对参数范围和小数格式（' + key + '）');
    return new D(text).toFixed();
  }
  const qty = numeric('qty', 0, 1e12), slice = numeric('slice', 0, 1e12);
  if (!new D(qty).gt(0) || !new D(slice).gt(0) || new D(slice).gt(qty)) throw conflict('总股数和每批股数须大于零且每批不超总量');
  let pair: PairConfig | undefined;
  if (p.pair !== undefined) {
    try { pair = parsePairConfig(p.pair); }
    catch (err) { throw conflict((err as Error).message); }
  }
  const short = parseShort(p.short);
  const resolvedPair = pair ?? legacyKoruPair(short);
  requireTradingPair(resolvedPair);
  const issue = p.action === 'open' && pepeOpeningIssue(resolvedPair);
  if (issue) throw conflict(issue);
  const modeIssue = pairModeIssue(resolvedPair, p.mode, p.makerLeg, mandate, p.hedgeOrderType);
  if (modeIssue) throw conflict(modeIssue);
  let exit: Plan['exit'];
  if (p.exit !== undefined) {
    if (p.action !== 'close' || !pair || p.korea || mandate) throw conflict('条件退出只适用于普通配对的只减平仓');
    try { exit = parseExit(p.exit, pair); }
    catch (err) { throw conflict((err as Error).message); }
  }
  let korea: Plan['korea'];
  if (p.korea !== undefined) {
    if (!koreaPair(resolvedPair)) throw conflict('条件仅限 Binance KORU 空与 Gate EWY 多 1:3');
    try { korea = parseKoreaRules(p.korea, p.action); }
    catch (err) { throw conflict((err as Error).message); }
  }
  const gateLeverage = numeric('gateLeverage', 1, 1000);
  const shortLeverage = numeric('shortLeverage', 1, 1000);
  const legALeverage = p.legALeverage !== undefined ? numeric('legALeverage', 1, 1000) : undefined;
  const legBLeverage = p.legBLeverage !== undefined ? numeric('legBLeverage', 1, 1000) : undefined;
  return {
    ...(p.mode === undefined ? {} : { mode: p.mode }),
    ...(p.makerLeg === 'B' ? { makerLeg: 'B' as const } : {}),
    ...(p.hedgeOrderType === 'market' ? { hedgeOrderType: 'market' as const } : {}),
    action: p.action,
    short: isLegacyKoruPair(resolvedPair) ? (resolvedPair.legB.venue as ShortVenue) : short,
    ...(pair ? { pair } : {}),
    ...(korea ? { korea } : {}),
    ...(exit ? { exit } : {}),
    qty, slice, intervalSec: p.intervalSec,
    spreadBps: numeric('spreadBps', -10000, 10000), slippageBps: numeric('slippageBps', 0, 500),
    capital: numeric('capital', -1e18, 1e18),
    gateLeverage,
    shortLeverage,
    ...(legALeverage !== undefined ? { legALeverage } : {}),
    ...(legBLeverage !== undefined ? { legBLeverage } : {}),
    feeBps: numeric('feeBps', 0, 10000),
    dividend: numeric('dividend', 0, 1e12),
  };
}
export { activeOwnedSymbols };
