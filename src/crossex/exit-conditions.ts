import Decimal from '../vendor/decimal.mjs';
import { entryIdentity } from './entry-identity.ts';
import { isLegacyKoruPair, koreaPair, parseSymbolInfo } from './pair.ts';
import { pepeHedge } from './pepe.ts';
import type { ExitConditions, PairConfig } from './types.ts';

export const EXIT_DAY = 86_400_000;

export function supportsExit(pair: PairConfig) {
  return !isLegacyKoruPair(pair) && !koreaPair(pair) && pair.id !== 'exdiv' && !pair.navQtyRatio && !pair.indexQtyRatio;
}

export const EXIT_FUNDING_UNAVAILABLE = 'LIGHTER 和 ASTER 缺少可核实的资金费结算周期，含任一场所的组合不支持净资金费连续为负条件';

export function supportsExitFunding(pair: PairConfig) {
  return [pair.legA, pair.legB].every(leg => leg.venue !== 'LIGHTER' && leg.venue !== 'ASTER');
}

export function supportsExitSpread(pair: PairConfig) {
  if (pepeHedge(pair)) return true;
  if (pair.ratioMode !== 'qty' || pair.legA.side === pair.legB.side || !new Decimal(pair.ratio).eq(1)) return false;
  const a = parseSymbolInfo(pair.legA.symbol), b = parseSymbolInfo(pair.legB.symbol);
  if (!a || !b || a.base !== b.base) return false;
  const left = entryIdentity(a.venue, a.base, a.quote), right = entryIdentity(b.venue, b.base, b.quote);
  return !!left && !!right && left.equity === right.equity;
}

// 页面与执行器共用同一语法。缺省字段不参与，空对象、未知字段或空白阈值不得退化为普通平仓。
export function parseExit(raw: unknown, pair: PairConfig): ExitConditions {
  if (!supportsExit(pair) || !raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(k => !['days', 'closeSpreadBps', 'netProfitUsd', 'negativePeriods'].includes(k))) {
    throw new Error('条件退出只适用于普通配对的只减平仓');
  }
  const { days, closeSpreadBps, netProfitUsd, negativePeriods } = raw as ExitConditions;
  if (days !== 1 && days !== 3 && days !== 7) throw new Error('条件退出有效期须为 1、3 或 7 天');
  const result: ExitConditions = { days };
  if (closeSpreadBps !== undefined) {
    if (!supportsExitSpread(pair)) throw new Error('价差回归仅适用于同标的等量多空或 PEPE 对冲配比');
    if (typeof closeSpreadBps !== 'string' || !/^-?\d{1,5}(?:\.\d{1,8})?$/.test(closeSpreadBps) ||
        new Decimal(closeSpreadBps).abs().gt(10000)) throw new Error('平仓价差阈值须在 -10000 至 10000 bp 之间');
    result.closeSpreadBps = new Decimal(closeSpreadBps).toFixed();
  }
  if (netProfitUsd !== undefined) {
    if (typeof netProfitUsd !== 'string' || !/^\d{1,12}(?:\.\d{1,8})?$/.test(netProfitUsd)) {
      throw new Error('预计净收益阈值须为非负 USD 金额，最多 8 位小数');
    }
    result.netProfitUsd = new Decimal(netProfitUsd).toFixed();
  }
  if (negativePeriods !== undefined) {
    if (!supportsExitFunding(pair)) throw new Error(EXIT_FUNDING_UNAVAILABLE);
    if (!Number.isInteger(negativePeriods) || negativePeriods < 2 || negativePeriods > 7) throw new Error('资金费须连续 2 至 7 期');
    result.negativePeriods = negativePeriods;
  }
  if (Object.keys(result).length === 1) throw new Error('请至少填写一个退出条件');
  return result;
}
