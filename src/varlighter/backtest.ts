// 单标的回测（docs/varlighter.md 第 6 节）：用已采集的对齐样本按时间重放，与模拟盘同一套基线、开平仓与风控规则。
// 基线在每个样本判断之后才把该样本计入，不看未来；from 之前的样本只用来预热基线。
import { computeAdaptiveParams, evaluateArbPostSettlementTakerClose, summarizeSortedArbTelemetry, type AdaptiveSnapshot, type ArbConfig, type ArbTelemetryPosition } from './arb-adaptive.ts';
import { adaptivePointFromSnapshot, capArbHistory, type ArbHistoryPoint } from './arb-history.ts';
import { computeInvAddBps } from './l2-arb.ts';
import { REGIMES, bothLive, isHyperliquidVenue, parsePairKey, spreadOf, upgradeKey, type AssetKind, type MarketSpec, type PairInfo, type Regime, type Sample, type VarPriceSource, type VenueId } from './model.ts';
const ALL_REGIMES: Regime[] = [...REGIMES];
import { BaselineTracker, L2_BASELINE_WINDOW_HOURS, LIVE_BASELINE_GAP_MS, targetRegimeStats } from './stats.ts';
import { DEFAULT_SYMBOL, ParamsError, closePosition, closeSpread, confirmOpen, decide, fundingEstimate, markToMarket, openEconomics, openBlocker, openPosition, readGlobalParams, readSymbolParams, type ClosedTrade, type Direction, type GlobalParams, type LegFees, type Position, type SymbolParams } from './strategy.ts';

export interface BacktestSummary {
  trades: number; wins: number; winRate: number | null;
  netUsd: number; grossUsd: number; costUsd: number; fundingUsd: number;
  avgNetBps: number | null; avgHoldMinutes: number | null; maxDrawdownUsd: number;
  /** 期末仍未平仓的持仓按最后一个样本的可成交价估值（美元，已扣平仓成本）。 */ openMarkUsd: number | null;
  openMarkEstimated: boolean | null; openMarkVarSource: VarPriceSource | null;
  /** 回放期内可证实的旧采样数、其中估算开仓数、以及决策时间无法考证的样本数。 */
  alignedSamples: number; alignedOpens: number; unknownDecisionSamples: number;
  /** 有基线可判断的样本数与按原因统计的不开仓次数（只计偏离已达入场阈值的样本）。 */ evaluated: number; blocked: Record<string, number>;
  reasons: Record<string, number>;
}
export interface BacktestResult {
  symbol: string; from: number; to: number; samples: number;
  trades: ClosedTrade[]; open: Position | null;
  /** 每笔平仓后的累计净盈亏。 */ equity: { t: number; net: number }[];
  summary: BacktestSummary;
  /** 自适应回测模式下因果步进重算的参数演化轨迹（其余模式不返回）。 */
  adaptiveTrace?: ArbHistoryPoint[];
}

/** Send the whole equity period at display resolution, retaining both endpoints and chronological bucket extremes. */
export function chartEquity(points: BacktestResult['equity'], limit = 1000) {
  if (points.length <= limit) return points;
  const result = [points[0]], buckets = Math.max(1, Math.floor((limit - 2) / 2));
  const size = Math.ceil((points.length - 2) / buckets);
  for (let start = 1; start < points.length - 1; start += size) {
    let low = start, high = start;
    for (let i = start + 1; i < Math.min(start + size, points.length - 1); i++) {
      if (points[i].net < points[low].net) low = i;
      if (points[i].net > points[high].net) high = i;
    }
    result.push(points[Math.min(low, high)]);
    if (low !== high) result.push(points[Math.max(low, high)]);
  }
  result.push(points.at(-1)!);
  return result;
}

export interface AdaptiveBacktestMeta {
  aGrowthMode?: 'enabled' | 'disabled' | null;
  bGrowthMode?: 'enabled' | 'disabled' | null;
  aMinQuote?: number;
  bMinQuote?: number;
}

export function syntheticPair(symbol: string, kind: AssetKind, meta?: AdaptiveBacktestMeta): PairInfo {
  const parsed = parsePairKey(symbol);
  const spec = (venue: VenueId, sym: string, minQuote: number, growthMode?: 'enabled' | 'disabled' | null): MarketSpec => {
    const resolvedGrowth = growthMode !== undefined ? growthMode : (isHyperliquidVenue(venue) ? 'enabled' : undefined);
    return {
      venue, symbol: sym, name: sym, id: 0, mark: null, index: null, fundingHourly: null,
      sizeDecimals: 4, priceDecimals: 4, minBase: 0, minQuote, takerFeeBps: null,
      ...(resolvedGrowth !== undefined && { growthMode: resolvedGrowth }),
    };
  };
  const a = parsed?.a ?? { venue: 'lighter' as VenueId, symbol };
  const b = parsed?.b ?? { venue: 'entropy' as VenueId, symbol };
  return {
    key: symbol,
    a: { ...a, market: spec(a.venue, a.symbol, meta?.aMinQuote ?? 10, meta?.aGrowthMode) },
    b: { ...b, market: spec(b.venue, b.symbol, meta?.bMinQuote ?? 10, meta?.bGrowthMode) },
    ratio: parsed?.ratio ?? 1, symbol, name: symbol, kind, identity: 'verified', gapBps: 0, custom: false, note: '',
  };
}

function spacedWindow(samples: readonly Sample[], head: number, gapMs: number): Sample[] {
  if (gapMs <= 0) return samples.slice(head);
  const out: Sample[] = [];
  let last = -Infinity;
  for (let i = head; i < samples.length; i++) {
    const s = samples[i]!;
    if (s.t - last >= gapMs) { out.push(s); last = s.t; }
  }
  return out;
}

/** fees：两腿手续费（手动值或场所目录费率）；取不到时为 null，回测照常判断但每次开仓都记「手续费未知」。adaptive 给出时严格按时间向前做自适应参数重算。 */
export function runBacktest(symbol: string, kind: AssetKind, samples: Iterable<Sample>, from: number, to: number, params: SymbolParams, global: GlobalParams, fees: LegFees | null, adaptive?: ArbConfig, meta?: AdaptiveBacktestMeta): BacktestResult {
  const livePair = bothLive(symbol), gapMs = livePair ? LIVE_BASELINE_GAP_MS : 0;
  const tracker = new BaselineTracker(kind, global.windowHours * 3_600_000, global.minSamples, gapMs);
  const costs = { slippageBps: global.slippageBps, aFeeBps: fees?.aFeeBps ?? 0, bFeeBps: fees?.bFeeBps ?? 0 };
  const effective: SymbolParams = { ...params, enabled: true }, settings: GlobalParams = { ...global, paused: false };
  const trades: ClosedTrade[] = [], equity: { t: number; net: number }[] = [];
  const blocked: Record<string, number> = {};
  let position: Position | null = null, cooldownUntil = 0, evaluated = 0, counted = 0, cumulative = 0, peak = 0, maxDrawdown = 0;
  let day = -1, dayNet = 0, sequence = 0;
  let alignedSamples = 0, alignedOpens = 0, unknownDecisionSamples = 0;
  let last: Sample | null = null;

  // 自适应回测状态（只在 adaptive 传入时使用；保持纯因果，严格使用当前样本之前已到达的历史）。
  const pair = adaptive ? syntheticPair(symbol, kind, meta) : null;
  const historyWindow: Sample[] = [];
  let historyHead = 0;
  let historyDenseGaps = 0;
  const statsWindowMs = (adaptive?.profile === 'l2_band' ? L2_BASELINE_WINDOW_HOURS : Math.min(global.windowHours, 72)) * 3_600_000;
  const openClips: { pos: Position; exitBps: number; stopBps: number; maxHoldMinutes: number }[] = [];
  const telemetryRecords: ArbTelemetryPosition[] = [];
  let telemetryHead = 0;
  let cachedAdaptive: AdaptiveSnapshot | null = null;
  let lastAdaptiveAt = -Infinity;
  let lastRollingCloseAt = -Infinity;
  const adaptiveTrace: ArbHistoryPoint[] = [];

  for (const sample of samples) {
    if (sample.t > to) break;
    if (adaptive) {
      const cutoff = sample.t - statsWindowMs;
      while (historyHead < historyWindow.length && historyWindow[historyHead]!.t < cutoff) {
        if (gapMs > 0 && historyHead + 1 < historyWindow.length && historyWindow[historyHead + 1]!.t - historyWindow[historyHead]!.t < gapMs) {
          historyDenseGaps--;
        }
        historyHead++;
      }
      if (historyHead > 2048 && historyHead * 2 > historyWindow.length) {
        historyWindow.splice(0, historyHead);
        historyHead = 0;
      }
    }
    if (sample.t >= from) {
      counted++;
      if (sample.captureKind === 'aligned') alignedSamples++;
      else if (sample.decisionAt == null) unknownDecisionSamples++;
      const today = Math.floor(sample.t / 86_400_000);
      if (today !== day) { day = today; dayNet = 0; }
      const baseline = adaptive?.profile === 'l2_band'
        ? tracker.valueForL2(sample.t)
        : tracker.value(sample.regime, sample.t);
      if (baseline) evaluated++;

      if (adaptive && pair) {
        if (!cachedAdaptive || sample.t - lastAdaptiveAt >= adaptive.refreshSec * 1_000 || cachedAdaptive.regime !== sample.regime) {
          const bucket = adaptive.clipUsd <= 1_000 ? '1k' : '100k';
          const { regimeStats, allStats } = gapMs > 0 && historyDenseGaps > 0
            ? targetRegimeStats(kind, spacedWindow(historyWindow, historyHead, gapMs), effective.entryBps, bucket, sample.regime)
            : targetRegimeStats(kind, historyWindow, effective.entryBps, bucket, sample.regime, historyHead);
          const telCutoff = sample.t - 86_400_000;
          while (telemetryHead < telemetryRecords.length && (telemetryRecords[telemetryHead]!.closedAt ?? telemetryRecords[telemetryHead]!.updatedAt) < telCutoff) {
            telemetryHead++;
          }
          const telemetry = summarizeSortedArbTelemetry(telemetryRecords, telemetryHead, telemetryRecords.length, sample.t);
          const prevAdaptive = cachedAdaptive;
          cachedAdaptive = computeAdaptiveParams({
            config: adaptive, pair, regime: sample.regime, stats: regimeStats, allStats,
            minSamples: global.minSamples, fees, globalCosts: { slippageBps: global.slippageBps, minNetBps: global.minNetBps },
            liveLimitsSlippageBps: Math.max(adaptive.maxIocSlippageBps, global.slippageBps), livePerTradeUsd: adaptive.clipUsd,
            funding: { aHourly: sample.aFunding, bHourly: sample.bFunding },
            latestSample: historyHead < historyWindow.length ? historyWindow[historyWindow.length - 1]! : null,
            telemetry, previous: cachedAdaptive, now: sample.t,
          });
          lastAdaptiveAt = sample.t;
          const spread = spreadOf(sample, adaptive.clipUsd <= 1_000 ? '1k' : '100k');
          const traceL2 = adaptive.profile === 'l2_band';
          adaptiveTrace.push(adaptivePointFromSnapshot({
            snap: cachedAdaptive,
            medianBps: baseline?.median ?? null,
            richDeviation: baseline && spread ? Math.round((spread.sellA - baseline.median) * 100) / 100 : null,
            cheapDeviation: baseline && spread ? Math.round((baseline.median - spread.buyA) * 100) / 100 : null,
            smoothed: Boolean(
              prevAdaptive?.ready
              && cachedAdaptive.breakdown !== null
              && (traceL2
                ? prevAdaptive.breakdown?.profile === 'l2_band'
                : prevAdaptive.regime === sample.regime && prevAdaptive.fallback === cachedAdaptive.fallback && (prevAdaptive.breakdown?.profile ?? 'standard') === (adaptive.profile ?? 'standard')),
            ),
          }));
        }
        const l2Band = adaptive.profile === 'l2_band';
        const effectiveL2 = l2Band ? { ...effective, regimes: ALL_REGIMES } : effective;
        const rolling = (adaptive.inventoryMode ?? 'discrete') === 'rolling' || l2Band;
        let closedThisTick = false;
        let revertClosedThisTick = false;
        const recordAdaptiveClose = (idx: number, reason: ClosedTrade['reason'], spreadUsed: ReturnType<typeof closeSpread>) => {
          const clip = openClips[idx]!;
          const trade = closePosition(clip.pos, sample.t, spreadUsed!, reason, settings, fundingEstimate(clip.pos, sample.t, sample.aFunding, sample.bFunding));
          trades.push(trade);
          cumulative += trade.netUsd; dayNet += trade.netUsd;
          peak = Math.max(peak, cumulative); maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
          equity.push({ t: sample.t, net: cumulative });
          telemetryRecords.push({
            symbol, openedAt: trade.openedAt, updatedAt: sample.t, closedAt: sample.t, closeReason: trade.reason, singleLeg: false, netUsd: trade.netUsd,
            a: { qty: trade.qty, entryQuote: trade.qty * trade.aEntry, exitQty: trade.qty },
            b: { qty: trade.bQty ?? trade.qty * trade.ratio, exitQty: trade.bQty ?? trade.qty * trade.ratio },
            plan: { qty: trade.qty, limit: trade.aEntry },
            strategy: { notionalUsd: trade.notionalUsd },
          });
          openClips.splice(idx, 1);
          closedThisTick = true;
          if (reason === 'revert' || reason === 'rolling_unwind') {
            lastRollingCloseAt = sample.t;
            cooldownUntil = sample.t + adaptive.clipCooldownSec * 1_000;
          } else {
            cooldownUntil = sample.t + params.cooldownMinutes * 60_000;
          }
        };
        const revertCandidates: { idx: number; pnlBps: number; openedAt: number; spreadUsed: NonNullable<ReturnType<typeof closeSpread>> }[] = [];
        if (!l2Band) {
          for (let i = openClips.length - 1; i >= 0; i--) {
            const clip = openClips[i]!;
            const dirExit = cachedAdaptive.ready
              ? (clip.pos.direction === 'a_rich' ? cachedAdaptive.exitBpsRich : cachedAdaptive.exitBpsCheap)
              : null;
            const baseExit = dirExit !== null && Number.isFinite(dirExit) ? Math.max(clip.exitBps, dirExit) : clip.exitBps;
            const clipParams: SymbolParams = { ...effectiveL2, exitBps: baseExit, stopBps: clip.stopBps, maxHoldMinutes: clip.maxHoldMinutes };
            const closeDec = decide(sample, baseline, clipParams, clip.pos);
            if (closeDec.kind === 'close') {
              const freezeCheck = evaluateArbPostSettlementTakerClose({
                now: sample.t,
                heldDirection: clip.pos.direction,
                funding: { aHourly: sample.aFunding, bHourly: sample.bFunding },
                closeReason: closeDec.reason,
                stopLossHit: closeDec.reason === 'stop' || closeDec.reason === 'timeout',
                freezeSec: adaptive.postSettlementFreezeSec,
              });
              if (freezeCheck.frozen) continue;
              const spreadUsed = closeSpread(sample, clip.pos) ?? closeDec.spread;
              if (rolling && closeDec.reason === 'revert') {
                revertCandidates.push({ idx: i, pnlBps: markToMarket(clip.pos, spreadUsed).pnlBps, openedAt: clip.pos.openedAt, spreadUsed });
              } else {
                recordAdaptiveClose(i, closeDec.reason, spreadUsed);
              }
            }
          }
        }
        let rolledOutThisTick = false;
        const rollingFrozen = openClips.length > 0 && evaluateArbPostSettlementTakerClose({
          now: sample.t,
          heldDirection: openClips[0]!.pos.direction,
          funding: { aHourly: sample.aFunding, bHourly: sample.bFunding },
          closeReason: 'rolling_unwind',
          freezeSec: adaptive.postSettlementFreezeSec,
        }).frozen;
        if (rolling && !rollingFrozen && openClips.length > 0 && !closedThisTick && baseline && cachedAdaptive.ready
          && sample.t - lastRollingCloseAt >= adaptive.clipCooldownSec * 1_000) {
          const oppDir: Direction = openClips[0]!.pos.direction === 'a_rich' ? 'a_cheap' : 'a_rich';
          if (l2Band || effectiveL2.directions.includes(oppDir)) {
            const feeOneWay = fees ? fees.aFeeBps + fees.bFeeBps : 0;
            const oppOpenEntry = oppDir === 'a_rich' ? cachedAdaptive.entryBpsRich : cachedAdaptive.entryBpsCheap;
            const oppUnwindBand = oppDir === 'a_rich'
              ? cachedAdaptive.breakdown?.l2UnwindBandRichBps
              : cachedAdaptive.breakdown?.l2UnwindBandCheapBps;
            const oppUnwindEntry = l2Band && oppUnwindBand !== undefined
              ? Math.min(oppOpenEntry, oppUnwindBand + feeOneWay)
              : oppOpenEntry;
            const oppExit = oppDir === 'a_rich' ? cachedAdaptive.exitBpsRich : cachedAdaptive.exitBpsCheap;
            const oppHold = oppDir === 'a_rich' ? cachedAdaptive.maxHoldMinutesRich : cachedAdaptive.maxHoldMinutesCheap;
            const oppParams: SymbolParams = {
              ...effectiveL2,
              notionalUsd: cachedAdaptive.clipUsd,
              entryBps: oppUnwindEntry,
              exitBps: oppExit,
              stopBps: cachedAdaptive.stopBps,
              maxHoldMinutes: oppHold,
              directions: [oppDir],
            };
            const oppDec = decide(sample, baseline, oppParams, null, undefined, {
              entryBpsByDir: {
                a_rich: oppDir === 'a_rich' ? oppUnwindEntry : cachedAdaptive.entryBpsRich,
                a_cheap: oppDir === 'a_cheap' ? oppUnwindEntry : cachedAdaptive.entryBpsCheap,
              },
            });
            if (oppDec.kind === 'open') {
              const confirmed = confirmOpen(sample, baseline, oppParams, oppDec, settings.maxQuoteAgeSec);
              if (typeof confirmed === 'string') {
                blocked[confirmed] = (blocked[confirmed] ?? 0) + 1;
              } else {
                if (l2Band) {
                  const minClipFloor = adaptive.l2MinOrderUsd ?? 10;
                  const usedNotional = openClips.reduce((sum, item) => sum + item.pos.notionalUsd, 0);
                  const canCrossZeroFlip = !cachedAdaptive.breakdown?.l2FlipBlocked
                    && confirmed.deviation >= oppOpenEntry - 1e-9
                    && effectiveL2.directions.includes(oppDir);
                  let remBudgetUsd = canCrossZeroFlip
                    ? usedNotional + Math.min(cachedAdaptive.clipUsd, adaptive.maxPairNotionalUsd)
                    : usedNotional;
                  const ordered = openClips
                    .map((clip, idx) => ({ clip, idx, pnl: markToMarket(clip.pos, confirmed.spread).pnlBps }))
                    .sort((a, b) => {
                      if (Math.abs(a.pnl - b.pnl) > 1e-9) return b.pnl - a.pnl;
                      return a.clip.pos.openedAt - b.clip.pos.openedAt;
                    });
                  const survivors: typeof openClips = [];
                  for (const item of ordered) {
                    const clip = item.clip;
                    if (remBudgetUsd < minClipFloor) {
                      survivors.push(clip);
                      continue;
                    }
                    const spreadUsed = closeSpread(sample, clip.pos) ?? confirmed.spread;
                    const clipUsd = clip.pos.notionalUsd;
                    const remAfter = clipUsd - remBudgetUsd;
                    if (clipUsd <= remBudgetUsd + 1e-6 || remAfter < minClipFloor) {
                      const trade = closePosition(clip.pos, sample.t, spreadUsed, 'rolling_unwind', settings, fundingEstimate(clip.pos, sample.t, sample.aFunding, sample.bFunding));
                      trades.push(trade);
                      cumulative += trade.netUsd; dayNet += trade.netUsd;
                      peak = Math.max(peak, cumulative); maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
                      equity.push({ t: sample.t, net: cumulative });
                      telemetryRecords.push({
                        symbol, openedAt: trade.openedAt, updatedAt: sample.t, closedAt: sample.t, closeReason: trade.reason, singleLeg: false, netUsd: trade.netUsd,
                        a: { qty: trade.qty, entryQuote: trade.qty * trade.aEntry, exitQty: trade.qty },
                        b: { qty: trade.bQty ?? trade.qty * trade.ratio, exitQty: trade.bQty ?? trade.qty * trade.ratio },
                        plan: { qty: trade.qty, limit: trade.aEntry },
                        strategy: { notionalUsd: trade.notionalUsd },
                      });
                      remBudgetUsd = Math.max(0, remBudgetUsd - clipUsd);
                    } else {
                      const closeFrac = Math.max(0, Math.min(1, remBudgetUsd / clipUsd));
                      const closedPos: Position = {
                        ...clip.pos,
                        qty: clip.pos.qty * closeFrac,
                        ...(clip.pos.bQty !== undefined && { bQty: clip.pos.bQty * closeFrac }),
                        notionalUsd: remBudgetUsd,
                      };
                      const trade = closePosition(closedPos, sample.t, spreadUsed, 'rolling_unwind', settings, fundingEstimate(closedPos, sample.t, sample.aFunding, sample.bFunding));
                      trades.push(trade);
                      cumulative += trade.netUsd; dayNet += trade.netUsd;
                      peak = Math.max(peak, cumulative); maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
                      equity.push({ t: sample.t, net: cumulative });
                      telemetryRecords.push({
                        symbol, openedAt: trade.openedAt, updatedAt: sample.t, closedAt: sample.t, closeReason: trade.reason, singleLeg: false, netUsd: trade.netUsd,
                        a: { qty: trade.qty, entryQuote: trade.qty * trade.aEntry, exitQty: trade.qty },
                        b: { qty: trade.bQty ?? trade.qty * trade.ratio, exitQty: trade.bQty ?? trade.qty * trade.ratio },
                        plan: { qty: trade.qty, limit: trade.aEntry },
                        strategy: { notionalUsd: trade.notionalUsd },
                      });
                      survivors.push({
                        ...clip,
                        pos: {
                          ...clip.pos,
                          qty: clip.pos.qty * (1 - closeFrac),
                          ...(clip.pos.bQty !== undefined && { bQty: clip.pos.bQty * (1 - closeFrac) }),
                          notionalUsd: clipUsd - remBudgetUsd,
                        },
                      });
                      remBudgetUsd = 0;
                    }
                    rolledOutThisTick = true;
                  }
                  if (rolledOutThisTick) {
                    openClips.splice(0, openClips.length, ...survivors);
                    closedThisTick = true;
                    lastRollingCloseAt = sample.t;
                    cooldownUntil = sample.t + adaptive.clipCooldownSec * 1_000;
                    const flipUsd = Math.min(Math.floor(remBudgetUsd), adaptive.maxPairNotionalUsd);
                    if (canCrossZeroFlip && openClips.length === 0 && flipUsd >= minClipFloor && effectiveL2.directions.includes(oppDir)) {
                      const flipParams: SymbolParams = { ...oppParams, entryBps: oppOpenEntry, notionalUsd: flipUsd };
                      const flipCostBps = confirmed.spread.buyA - confirmed.spread.sellA;
                      const flipExpectedNetBps = confirmed.deviation - (fees ? fees.aFeeBps + fees.bFeeBps : 0);
                      const flipBlock = openBlocker(sample, flipParams, {
                        ...settings,
                        maxOpenPositions: Number.MAX_SAFE_INTEGER,
                        maxTotalNotionalUsd: Math.max(settings.maxTotalNotionalUsd, adaptive.maxPairNotionalUsd),
                      }, {
                        openPositions: 0,
                        openNotionalUsd: 0,
                        dailyNetUsd: dayNet,
                        cooldownUntil: 0,
                        eligible: true,
                        feeUnknown: !fees,
                        fallbackBaseline: false,
                        costBps: flipCostBps,
                        expectedNetBps: flipExpectedNetBps,
                      });
                      if (!flipBlock) {
                        const revPos = openPosition(`bt-${++sequence}`, sample, flipParams, confirmed, baseline, costs);
                        openClips.push({ pos: revPos, exitBps: oppExit, stopBps: cachedAdaptive.stopBps, maxHoldMinutes: oppHold });
                        if (sample.captureKind === 'aligned') alignedOpens++;
                      }
                    }
                  }
                } else {
                  let bestIdx = 0;
                  let bestPnl = markToMarket(openClips[0]!.pos, confirmed.spread).pnlBps;
                  for (let j = 1; j < openClips.length; j++) {
                    const pnl = markToMarket(openClips[j]!.pos, confirmed.spread).pnlBps;
                    if (pnl > bestPnl + 1e-9 || (Math.abs(pnl - bestPnl) <= 1e-9 && openClips[j]!.pos.openedAt < openClips[bestIdx]!.pos.openedAt)) {
                      bestIdx = j;
                      bestPnl = pnl;
                    }
                  }
                  const target = openClips[bestIdx]!;
                  recordAdaptiveClose(bestIdx, 'rolling_unwind', closeSpread(sample, target.pos) ?? confirmed.spread);
                  rolledOutThisTick = true;
                }
              }
            }
          }
        }
        if (rolling && !l2Band && !closedThisTick && !rolledOutThisTick && revertCandidates.length > 0 && sample.t - lastRollingCloseAt >= adaptive.clipCooldownSec * 1_000) {
          revertCandidates.sort((a, b) => a.openedAt - b.openedAt);
          const pick = revertCandidates[0]!;
          recordAdaptiveClose(pick.idx, 'revert', pick.spreadUsed);
          revertClosedThisTick = true;
        }
        if (!rolledOutThisTick && !revertClosedThisTick && (l2Band || openClips.length < adaptive.maxClipsPerPair)) {
          const lastOpenAt = openClips.reduce((max, item) => Math.max(max, item.pos.openedAt), -Infinity);
          const clipSpacingOk = openClips.length === 0 || sample.t - lastOpenAt >= adaptive.clipCooldownSec * 1_000;
          if (!cachedAdaptive.ready && baseline) {
            const reason = cachedAdaptive.blockedReason ?? '自适应未就绪';
            blocked[reason] = (blocked[reason] ?? 0) + 1;
          } else if (cachedAdaptive.ready && clipSpacingOk && baseline) {
            const usedNotional = openClips.reduce((sum, item) => sum + item.pos.notionalUsd, 0);
            const tierShift = l2Band
              ? computeInvAddBps(usedNotional, adaptive.maxPairNotionalUsd, openClips.length > 0, adaptive.l2InvFloorFrac ?? 0.25, adaptive.l2InvScaleBps ?? 10)
              : openClips.length * adaptive.clipStepBps;
            const clipNotional = Math.min(cachedAdaptive.clipUsd, Math.floor(adaptive.maxPairNotionalUsd - usedNotional));
            const allowedDirs = openClips.length > 0 ? [openClips[0]!.pos.direction] : effectiveL2.directions;
            const evalParams: SymbolParams = {
              ...effectiveL2,
              notionalUsd: Math.max(10, clipNotional),
              entryBps: Math.min(cachedAdaptive.entryBpsRich, cachedAdaptive.entryBpsCheap) + tierShift,
              exitBps: Math.min(cachedAdaptive.exitBpsRich, cachedAdaptive.exitBpsCheap),
              stopBps: cachedAdaptive.stopBps,
              maxHoldMinutes: cachedAdaptive.maxHoldMinutesRich,
              directions: allowedDirs,
            };
            const openDec = decide(sample, baseline, evalParams, null, undefined, {
              entryBpsByDir: { a_rich: cachedAdaptive.entryBpsRich + tierShift, a_cheap: cachedAdaptive.entryBpsCheap + tierShift },
            });
            if (openDec.kind === 'open') {
              const rich = openDec.direction === 'a_rich';
              const dirEntry = (rich ? cachedAdaptive.entryBpsRich : cachedAdaptive.entryBpsCheap) + tierShift;
              const dirExit = rich ? cachedAdaptive.exitBpsRich : cachedAdaptive.exitBpsCheap;
              const dirHold = rich ? cachedAdaptive.maxHoldMinutesRich : cachedAdaptive.maxHoldMinutesCheap;
              const dirParams: SymbolParams = { ...evalParams, entryBps: dirEntry, exitBps: dirExit, maxHoldMinutes: dirHold, directions: [openDec.direction] };
              const minClipFloor = l2Band ? (adaptive.l2MinOrderUsd ?? 10) : 15;
              const confirmed = clipNotional < minClipFloor ? '切片名义不足' : confirmOpen(sample, baseline, dirParams, openDec, settings.maxQuoteAgeSec);
              let reason: string | null;
              if (typeof confirmed === 'string') {
                reason = confirmed;
              } else {
                const econ = openEconomics(confirmed, dirParams, costs, confirmed.spread.varSource === 'token' ? openDec : undefined);
                const l2Econ = l2Band ? { costBps: econ.costBps, expectedNetBps: confirmed.deviation - (fees ? fees.aFeeBps + fees.bFeeBps : 0) } : econ;
                reason = openBlocker(sample, dirParams, { ...settings, maxOpenPositions: l2Band ? Number.MAX_SAFE_INTEGER : Math.max(settings.maxOpenPositions, adaptive.maxClipsPerPair), maxTotalNotionalUsd: Math.max(settings.maxTotalNotionalUsd, adaptive.maxPairNotionalUsd) }, {
                  openPositions: openClips.length, openNotionalUsd: usedNotional, dailyNetUsd: dayNet, cooldownUntil, eligible: true, feeUnknown: !fees, fallbackBaseline: l2Band ? false : baseline.fallback,
                  ...l2Econ,
                });
              }
              if (reason) blocked[reason] = (blocked[reason] ?? 0) + 1;
              else if (typeof confirmed !== 'string') {
                const pos = openPosition(`bt-${++sequence}`, sample, dirParams, confirmed, baseline, costs);
                openClips.push({ pos, exitBps: dirExit, stopBps: cachedAdaptive.stopBps, maxHoldMinutes: dirHold });
                if (sample.captureKind === 'aligned') alignedOpens++;
              }
            }
          }
        }
        position = openClips.at(-1)?.pos ?? null;
      } else {
        const decision = decide(sample, baseline, effective, position);
        if (decision.kind === 'close' && position) {
          const trade = closePosition(position, sample.t, closeSpread(sample, position) ?? decision.spread, decision.reason, settings, fundingEstimate(position, sample.t, sample.aFunding, sample.bFunding));
          trades.push(trade);
          cumulative += trade.netUsd; dayNet += trade.netUsd;
          peak = Math.max(peak, cumulative); maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
          equity.push({ t: sample.t, net: cumulative });
          position = null;
          cooldownUntil = sample.t + params.cooldownMinutes * 60_000;
        } else if (decision.kind === 'open' && baseline) {
          const confirmed = confirmOpen(sample, baseline, effective, decision, settings.maxQuoteAgeSec);
          const reason = typeof confirmed === 'string' ? confirmed : openBlocker(sample, effective, settings, {
            openPositions: 0, openNotionalUsd: 0, dailyNetUsd: dayNet, cooldownUntil, eligible: true, feeUnknown: !fees, fallbackBaseline: baseline.fallback, ...openEconomics(confirmed, effective, costs, confirmed.spread.varSource === 'token' ? decision : undefined) });
          if (reason) blocked[reason] = (blocked[reason] ?? 0) + 1;
          else if (typeof confirmed !== 'string') {
            position = openPosition(`bt-${++sequence}`, sample, effective, confirmed, baseline, costs);
            if (sample.captureKind === 'aligned') alignedOpens++;
          }
        }
      }
      last = sample;
    }
    tracker.push(sample);
    if (adaptive) {
      if (gapMs > 0 && historyWindow.length > historyHead && sample.t - historyWindow[historyWindow.length - 1]!.t < gapMs) {
        historyDenseGaps++;
      }
      historyWindow.push(sample);
    }
  }
  let openMarkUsd: number | null = null, openMarkEstimated: boolean | null = null, openMarkVarSource: VarPriceSource | null = null;
  if (adaptive && openClips.length && last) {
    let totalMark = 0, est = false;
    for (const clip of openClips) {
      const spread = closeSpread(last, clip.pos);
      if (!spread) { totalMark = NaN; break; }
      const mark = closePosition(clip.pos, last.t, spread, 'manual', settings, null);
      totalMark += mark.netUsd;
      est = est || mark.estimated;
      openMarkVarSource = spread.varSource ?? openMarkVarSource;
    }
    if (Number.isFinite(totalMark)) { openMarkUsd = totalMark; openMarkEstimated = est; }
  } else if (position && last) {
    const spread = closeSpread(last, position);
    if (spread) {
      const mark = closePosition(position, last.t, spread, 'manual', settings, null);
      openMarkUsd = mark.netUsd;
      openMarkEstimated = mark.estimated; openMarkVarSource = spread.varSource ?? null;
    }
  }
  const wins = trades.filter(trade => trade.netUsd > 0).length;
  const reasons: Record<string, number> = {};
  for (const trade of trades) reasons[trade.reason] = (reasons[trade.reason] ?? 0) + 1;
  const sum = (pick: (trade: ClosedTrade) => number) => trades.reduce((total, trade) => total + pick(trade), 0);
  return {
    symbol, from, to, samples: counted, trades, open: position, equity,
    summary: {
      trades: trades.length, wins, winRate: trades.length ? wins / trades.length : null,
      netUsd: sum(trade => trade.netUsd), grossUsd: sum(trade => trade.grossUsd), costUsd: sum(trade => trade.costUsd), fundingUsd: sum(trade => trade.fundingUsd ?? 0),
      avgNetBps: trades.length ? sum(trade => trade.netBps) / trades.length : null,
      avgHoldMinutes: trades.length ? sum(trade => trade.closedAt - trade.openedAt) / trades.length / 60_000 : null,
      maxDrawdownUsd: maxDrawdown, openMarkUsd, openMarkEstimated, openMarkVarSource, alignedSamples, alignedOpens, unknownDecisionSamples, evaluated, blocked, reasons,
    },
    ...(adaptive ? { adaptiveTrace: capArbHistory(adaptiveTrace, 240) } : {}),
  };
}

/** 页面的回测请求：{ symbol, hours, params?, global? }；参数缺的字段用当前保存的参数补。 */
export function backtestRequest(body: unknown, saved: Readonly<Record<string, SymbolParams>>, global: GlobalParams): { symbol: string; hours: number; params: SymbolParams; global: GlobalParams } {
  const fail = (message: string): never => { throw new ParamsError(message); };
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return fail('回测请求格式无效');
  const raw = body as Record<string, unknown>;
  const unknown = Object.keys(raw).find(key => !['symbol', 'hours', 'params', 'global'].includes(key));
  if (unknown) fail(`回测请求包含未知字段 ${unknown.slice(0, 40)}`);
  const symbol = typeof raw.symbol === 'string' ? upgradeKey(raw.symbol) : null;
  if (!symbol) return fail('配对键无效（应为「场所:代码|场所:代码」，如 var:AAPL|rh:AAPL）');
  const hours = raw.hours;
  if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24 * 14) fail('回测时长须为 1 到 336 小时的整数');
  if (raw.params !== undefined && (raw.params === null || typeof raw.params !== 'object' || Array.isArray(raw.params))) fail('回测参数须为对象');
  const params = readSymbolParams({ ...(raw.params === undefined ? {} : raw.params as object), enabled: true }, saved[symbol] ?? DEFAULT_SYMBOL);
  return { symbol, hours: hours as number, params, global: raw.global === undefined ? global : readGlobalParams(raw.global, global) };
}
