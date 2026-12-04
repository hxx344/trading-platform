// Adapted from project_aggregation modules/asset/lib/positions-catalog.ts at 7745181 (same as 0014655).
export type PositionsExchangeId = 'binance' | 'bybit' | 'okx' | 'aster' | 'variational' | 'rh-lighter' | 'hyperliquid';
export const POSITIONS_EXCHANGE_IDS: readonly PositionsExchangeId[] = ['binance', 'bybit', 'okx', 'aster', 'variational', 'rh-lighter', 'hyperliquid'];
const POSITIONS_EXCHANGE_SET: ReadonlySet<string> = new Set(POSITIONS_EXCHANGE_IDS);
export const isPositionsExchangeId = (value: string): value is PositionsExchangeId => POSITIONS_EXCHANGE_SET.has(value);
export type ScopeDefinition = { id: string; label: string; unsupported?: string; accountMode?: 'classic' | 'portfolio' };
export const BINANCE_OPTIONS_SCOPE = 'options';
export const POSITIONS_CATALOG: { id: PositionsExchangeId; name: string; scopes: ScopeDefinition[] }[] = [
  { id: 'binance', name: 'Binance', scopes: [
    { id: 'um', label: '普通 USDⓈ-M 合约', accountMode: 'classic' }, { id: 'pm-um', label: 'Portfolio Margin · USDⓈ-M', accountMode: 'portfolio' },
    { id: 'cm', label: '普通 COIN-M 合约（张数）', accountMode: 'classic' },
    { id: 'pm-cm', label: 'Portfolio Margin · COIN-M（张数）', accountMode: 'portfolio' },
    { id: BINANCE_OPTIONS_SCOPE, label: '期权' },
  ] },
  { id: 'bybit', name: 'Bybit', scopes: [
    { id: 'linear-usdt', label: 'USDT 线性合约' }, { id: 'linear-usdc', label: 'USDC 线性合约' },
    { id: 'inverse', label: '反向合约' }, { id: 'option', label: '期权' },
  ] },
  { id: 'okx', name: 'OKX', scopes: [
    { id: 'SWAP', label: '永续合约（张数）' }, { id: 'FUTURES', label: '交割合约（张数）' },
    { id: 'OPTION', label: '期权', unsupported: '暂未接入 OKX 期权' },
    { id: 'MARGIN', label: '杠杆现货', unsupported: '暂未接入 OKX 杠杆现货仓位' },
  ] },
  { id: 'aster', name: 'Aster', scopes: [{ id: 'perpetual', label: '合约 · API Pro' }] },
  { id: 'variational', name: 'Variational', scopes: [{ id: 'portfolio', label: 'Omni 永续合约 · 会话只读' }] },
  { id: 'rh-lighter', name: 'Lighter RH', scopes: [{ id: 'perpetual', label: '永续合约 · 地址只读（L1 地址下全部账户）' }] },
  { id: 'hyperliquid', name: 'Hyperliquid', scopes: [
    { id: 'xyz', label: 'trade.xyz 永续 · 地址只读' }, { id: 'io', label: 'Entropy 永续 · 地址只读' },
  ] },
];
