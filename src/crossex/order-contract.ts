import { intentSymbol, parseSymbolInfo } from './pair.ts';
import type { Intent } from './types.ts';

type Contract = Pick<Intent, 'venue' | 'symbol'>;
type Row = Record<string, unknown>;

export const sameOrderContract = (a: Contract, b: Contract) =>
  a.venue === b.venue && intentSymbol(a) === intentSymbol(b);

// 同一受理号可能出现在多个合约。缺字段只表示尚不能排除，不能证明属于本单。
export const otherOrderContract = (row: Row, intent: Contract) =>
  (row.symbol != null && row.symbol !== intentSymbol(intent)) ||
  (row.exchange_type != null && row.exchange_type !== intent.venue);

// 仅适用于非定向读取、未命中本单客户号的通用首腿。场所或业务类型
// 与合约相矛盾时仍须按原号保留冲突，不能将其当作明确的其他合约。
export function confirmedOtherContract(row: Row, intent: Contract) {
  const parsed = parseSymbolInfo(row.symbol);
  return !!parsed && parsed.symbol !== intentSymbol(intent) &&
    (row.exchange_type == null || row.exchange_type === parsed.venue) &&
    (row.business_type == null || row.business_type === 'FUTURE');
}
