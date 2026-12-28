import { fromUnits, mul, units } from '../decimal.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';

// 原生任务按 PEPE 计价，委托量和执行深度仍是交易所份数。只认这两份 USDT 永续。
export const PEPE_SYMBOL = 'PEPEUSDT';
export const BINANCE_PEPE = '1000PEPEUSDT';
export const OKX_PEPE = 'PEPE-USDT-SWAP';
export const PEPE_SIZE = '1000';

export function binanceSymbol(symbol: string) {
  return symbol === PEPE_SYMBOL ? BINANCE_PEPE : symbol;
}

export function nativePairSupported(symbol: string, a: string, b: string) {
  return symbol !== PEPE_SYMBOL || (a !== 'binance' && b !== 'binance') || a === 'okx' || b === 'okx';
}

type PepeIdentity = Pick<PerpetualQuote, 'exchange' | 'symbol' | 'base' | 'rawBase' | 'multiplier' | 'assetClass'
  | 'quoteCurrency' | 'counterCurrency' | 'collateralCurrency' | 'settlementCurrency' | 'comparable'
  | 'identityVerified' | 'identitySource' | 'reduceOnly' | 'delisting' | 'delistingAt'> & { contractKind?: string };

/** 行情导入与运行中资金费规则使用同一份合约身份条件，绝不从任意数字前缀猜测面值。 */
export function verifiedPepeLeg(q: PepeIdentity) {
  const exact = q.exchange === 'binance' ? q.symbol === BINANCE_PEPE && q.rawBase === '1000PEPE' && q.multiplier === 1000
    : q.exchange === 'okx' && q.symbol === OKX_PEPE && q.rawBase === 'PEPE' && q.multiplier === 1;
  return exact && q.base === 'PEPE' && q.assetClass === 'crypto' && q.quoteCurrency === 'USDT'
    && q.contractKind !== 'quanto' && q.comparable !== false && q.identityVerified === true && !!q.identitySource?.trim()
    && !q.reduceOnly && !q.delisting && !(q.delistingAt && q.delistingAt > 0)
    && [q.counterCurrency, q.collateralCurrency, q.settlementCurrency].every(v => v === undefined || v === 'USDT');
}

export function verifiedPepePair(a: PepeIdentity, b: PepeIdentity) {
  return a.exchange !== b.exchange && verifiedPepeLeg(a) && verifiedPepeLeg(b);
}

export function perPepe(value: string): string {
  const raw = units(value);
  if (raw % 1000n !== 0n) throw new Error('1000PEPE 单价换算超出精度');
  return fromUnits(raw / 1000n);
}

// 旧手动标记以原生份数落库。保持落库单位，避免升级或回退误认手动仓位。
export function manualBaseQuantity(venue: string, raw: string, quantity: string) {
  return venue === 'binance' && raw === BINANCE_PEPE ? mul(quantity, PEPE_SIZE) : quantity;
}

export function manualStoredQuantity(venue: string, raw: string, quantity: string) {
  return venue === 'binance' && raw === BINANCE_PEPE ? perPepe(quantity) : quantity;
}
