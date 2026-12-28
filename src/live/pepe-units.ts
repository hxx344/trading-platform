import { fromUnits, mul, units } from '../decimal.ts';
import type { PerpetualQuote } from '../vendor/perpetual-types.ts';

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

/** 不从任意数字前缀猜测面值，也不接收已经按 1 倍标记的同名报价。 */
export function verifiedPepePair(a: PerpetualQuote, b: PerpetualQuote) {
  const [bn, ok] = a.exchange === 'binance' ? [a, b] : [b, a];
  return bn.exchange === 'binance' && bn.symbol === BINANCE_PEPE && bn.rawBase === '1000PEPE' && bn.multiplier === 1000
    && ok.exchange === 'okx' && ok.symbol === OKX_PEPE && ok.rawBase === 'PEPE' && ok.multiplier === 1
    && [bn, ok].every(q => q.base === 'PEPE' && q.assetClass === 'crypto' && q.quoteCurrency === 'USDT'
      && q.contractKind !== 'quanto' && q.comparable !== false && q.identityVerified !== false && q.identitySource?.trim()
      && !q.reduceOnly && !q.delisting && !(q.delistingAt && q.delistingAt > 0)
      && [q.counterCurrency, q.collateralCurrency, q.settlementCurrency].every(v => v === undefined || v === 'USDT'));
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
