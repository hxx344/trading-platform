import type { PairConfig } from './types.ts';

// CrossEx 的数量、盘口与账本都用原合约单位。仅比较价格时折算成每 PEPE。
export const BN_PEPE_CONTRACT = 'BINANCE_FUTURE_1000PEPE_USDT';
export const OK_PEPE_CONTRACT = 'OKX_FUTURE_PEPE_USDT';

export function pepeUnits(a: string, b: string) {
  if (a === BN_PEPE_CONTRACT && b === OK_PEPE_CONTRACT) return { a: 1000, b: 1, ratio: '1000' };
  if (a === OK_PEPE_CONTRACT && b === BN_PEPE_CONTRACT) return { a: 1, b: 1000, ratio: '0.001' };
  return null;
}

type PairUnits = Pick<PairConfig, 'legA' | 'legB' | 'ratioMode' | 'ratio'>;

export function pepeHedge({ legA, legB, ratioMode, ratio }: PairUnits) {
  const sizes = pepeUnits(legA.symbol, legB.symbol);
  return sizes && ratioMode === 'qty' && legA.side !== legB.side && ratio === sizes.ratio ? sizes : null;
}

// 旧的自定义数量组合仍可查账、只减退出。新开仓按确切合约校验，不信任来源标识。
export function pepeOpeningIssue(pair: PairUnits) {
  return pair.ratioMode === 'qty' && pepeUnits(pair.legA.symbol, pair.legB.symbol) && !pepeHedge(pair)
    ? 'PEPE 合约方向或数量配比不符' : null;
}
