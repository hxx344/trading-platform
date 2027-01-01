// 三类只读回测共用引擎的 Worker 名额。先完成各自的请求校验和取数，再尝试占用。
import { existsSync } from 'node:fs';
import { readArbConfig, type ArbConfig } from './arb-adaptive.ts';
import { backtestRequest, type AdaptiveBacktestMeta } from './backtest.ts';
import { isObject, reject } from './engine-shared.ts';
import { isLive, legKey, upgradeKey, type MarketSpec, type PairInfo, type VenueId } from './model.ts';
import type { ReplayJob } from './replay-worker.ts';
import { parseScalpPairKey, scalpRequest } from './scalp.ts';
import type { ScalpJob, ScalpRejected } from './scalp-worker.ts';
import type { VarLighterStore } from './store.ts';
import { ParamsError, legFeeBps, readGlobalParams, type GlobalParams, type SymbolParams } from './strategy.ts';
import type { BacktestView, ScalpFeeModelView, ScalpView, Settings } from './views.ts';

interface ReplaySource {
  store: Pick<VarLighterStore, 'file'>;
  resolvedTickFile: string | null;
  readonly settings: Pick<Settings, 'global' | 'symbols'>;
  readonly arbConfig: ArbConfig;
  now(): number;
  pairOf(key: string): PairInfo | undefined;
  storedOf(key: string): SymbolParams;
  legFeeFor(venue: VenueId, catalogBps: number | null, global: GlobalParams, l2Band: boolean): number | null;
  entropyMarket(symbol: string): MarketSpec | undefined;
  scalpFeeOf(market: MarketSpec): { source: ScalpFeeModelView['source'] | null; rate: { netFeeBps: number } };
  runBacktest(job: ReplayJob): Promise<BacktestView>;
  runScalp(job: ScalpJob): Promise<ScalpView | ScalpRejected>;
}

export function createEngineReplay(source: ReplaySource) {
  const { store, resolvedTickFile, now, pairOf, storedOf, legFeeFor, entropyMarket, scalpFeeOf, runBacktest, runScalp } = source;

  /** 剥头皮回测的配对：只允许 Binance 美股永续领先 + Entropy 交易（docs/dexspread.md 第 35、49 节）。 */
  function scalpPair(key: string) {
    const parsed = parseScalpPairKey(key);
    if (!parsed) {
      return reject('invalid_symbol', '剥头皮回测仅支持 Binance 美股永续领先 + Entropy 交易（如 binance:NVDAUSDT|entropy:NVDA）');
    }
    return { entropy: parsed.entropy, lead: parsed.lead };
  }
  /** Entropy 单边剥头皮回测（docs/dexspread.md 第 35、49 节）：读逐笔录制库，Entropy 腿交易、Binance 美股永续领先。 */
  async function scalpBacktest(body: unknown): Promise<ScalpView> {
    // 先校验配对再取默认费率：非剥头皮配对报配对不对，而不是「手续费未知」。
    const request = scalpRequest(body, key => {
      const { entropy } = scalpPair(key);
      const market = entropyMarket(entropy.symbol);
      if (market) {
        const fee = scalpFeeOf(market);
        if (fee.source !== null) return fee.rate.netFeeBps;
      }
      return legFeeBps(source.settings.global, 'entropy', market?.takerFeeBps ?? null);
    });
    const { entropy, lead } = scalpPair(request.symbol);
    if (resolvedTickFile === null || resolvedTickFile === ':memory:' || !existsSync(resolvedTickFile)) return reject('ticks_unavailable', '还没有逐笔录制库，没有可回测的数据', 404);
    const time = now();
    const job: ScalpJob = { file: resolvedTickFile, symbol: request.symbol, leadLeg: `binance:${lead.symbol}`, entropyLeg: legKey(entropy), from: time - request.hours * 3_600_000, to: time, params: request.params };
    const view = await runScalp(job);
    return 'rejected' in view ? reject(view.rejected.code, view.rejected.message, view.rejected.status) : view;
  }
  async function backtest(body: unknown): Promise<BacktestView> {
    const request = backtestRequest(body, source.settings.symbols, source.settings.global);
    const pair = pairOf(request.symbol) ?? reject('unknown_symbol', '不是当前采集中的配对');
    const time = now(), from = time - request.hours * 3_600_000;
    const fees = [legFeeBps(request.global, pair.a.venue, pair.a.market.takerFeeBps), legFeeBps(request.global, pair.b.venue, pair.b.market.takerFeeBps)];
    const job: ReplayJob = { file: store.file, symbol: pair.key, kind: pair.kind, from, to: time, params: request.params, global: request.global,
      fees: fees[0] === null || fees[1] === null ? null : { aFeeBps: fees[0], bFeeBps: fees[1] } };
    return runBacktest(job);
  }
  async function arbBacktest(body: unknown): Promise<BacktestView> {
    if (!isObject(body)) return reject('invalid_body', '自适应回测请求格式无效');
    const unknown = Object.keys(body).find(key => !['symbol', 'hours', 'config', 'global'].includes(key));
    if (unknown) reject('invalid_body', `自适应回测包含未知字段 ${unknown.slice(0, 40)}`);
    const symbol = typeof body.symbol === 'string' ? upgradeKey(body.symbol) : null;
    const pair = symbol ? pairOf(symbol) : undefined;
    if (!pair) return reject('unknown_symbol', '不是当前采集中的配对');
    if (!isLive(pair.a.venue) || !isLive(pair.b.venue)) return reject('invalid_params', '自适应套利回测仅支持双实时行情流配对');
    const hours = body.hours;
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24 * 14) {
      return reject('invalid_params', '回测时长须为 1 到 336 小时的整数');
    }
    let cfg: ArbConfig;
    let global: GlobalParams;
    try {
      cfg = body.config === undefined ? source.arbConfig : readArbConfig(body.config, source.arbConfig);
      global = body.global === undefined ? source.settings.global : readGlobalParams(body.global, source.settings.global);
    } catch (error) {
      if (error instanceof ParamsError) return reject('invalid_params', error.message);
      throw error;
    }
    const time = now(), from = time - hours * 3_600_000;
    const btL2Band = cfg.profile === 'l2_band';
    const fees = [legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, global, btL2Band), legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, global, btL2Band)];
    const stored = storedOf(pair.key);
    const meta: AdaptiveBacktestMeta = {
      aGrowthMode: pair.a.market.growthMode ?? null,
      bGrowthMode: pair.b.market.growthMode ?? null,
      aMinQuote: pair.a.market.minQuote,
      bMinQuote: pair.b.market.minQuote,
    };
    const job: ReplayJob = {
      file: store.file, symbol: pair.key, kind: pair.kind, from, to: time,
      params: { ...stored, enabled: true, notionalUsd: cfg.clipUsd }, global,
      fees: fees[0] === null || fees[1] === null ? null : { aFeeBps: fees[0], bFeeBps: fees[1] },
      adaptive: cfg, pairMeta: meta,
    };
    return runBacktest(job);
  }

  return { backtest, arbBacktest, scalpBacktest };
}
