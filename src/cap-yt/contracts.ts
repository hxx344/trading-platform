// Cap Pendle YT-stcUSD (Ethereum 主网 2027-03-18) 合约、活动参数与安全清洗常量（docs/cap-yt.md）。
// 全程仅包含公开只读合约与端点，不含任何私钥或账户凭据。
import { MORPHO_REST_API_BASE } from '../eth/morpho-rest.ts';

export const CAP_YT_DB_FILE = 'cap-yt.sqlite';

export const CAP_YT_CONTRACTS = {
  chainId: 1,
  market: '0x0a215d6032a73c3fe9022365f10ff76a977b9dd0',
  yt: '0x1114c3a315c7c3fd183c4e7a11e4e46b53f32c8d',
  pt: '0x5b3f63ed08649da363a1a86bf9ac11cd2a80ad0a',
  sy: '0x25fc71c5db3feee24c404883b77c6a30fae93246',
  capToken: '0x99991c6AAbba5a096f24f250b73580F5179b9999',
  multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
  morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  morphoPtUsdcMarketId: '0x58b0c70641e969cff5ff797d9d67bf0b88d7264f9f2848a66ed2f17df9f08181',
  morphoPtUsdcOracle: '0x113efaf7836178169eb7b2de82502dfa300470f0',
  pendleRouter: '0x888888888889758F76e7103c6CbF23ABbF58F946',
  pendleLimitOrderRouter: '0x000000000000c9B3E2C3Ec88B1B4c0cD853f4321',
  usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
} as const;

export const CAP_YT_DECIMALS = 18;
export const CAP_YT_USDC_DECIMALS = 6;

export const CAP_YT_MORPHO_CORE_MARKET = {
  marketId: CAP_YT_CONTRACTS.morphoPtUsdcMarketId,
  label: 'PT-stcUSD / USDC',
  collateralSymbol: 'PT-stcUSD',
  collateralAddress: CAP_YT_CONTRACTS.pt,
  collateralDecimals: CAP_YT_DECIMALS,
  loanSymbol: 'USDC',
  loanAddress: CAP_YT_CONTRACTS.usdc,
  loanDecimals: CAP_YT_USDC_DECIMALS,
  oracle: CAP_YT_CONTRACTS.morphoPtUsdcOracle,
  irm: '0x870ac11d48b15db9a138cf899d20f13f79ba00bc',
  lltv: 0.86,
} as const;

export const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const MORPHO_CREATE_MARKET_TOPIC = '0xac4b2400f169220b0c0afdde7a0b32e775ba727ea1cb30b35f935cdaab8683ac';

export const CAP_YT_LOG_CHUNK_BLOCKS = 40;
export const CAP_YT_LOG_MAX_ROWS = 4_000;
export const CAP_YT_LOG_MAX_CHUNKS_PER_POLL = 3;
export const CAP_YT_LOG_OVERLAP_BLOCKS = 2;

export const CAP_YT_CAMPAIGN = {
  campaignId: 1,
  startIso: '2026-11-26T09:00:00.000Z',
  maturityIso: '2027-03-18T00:00:00.000Z',
  startMs: Date.parse('2026-11-26T09:00:00.000Z'),
  maturityMs: Date.parse('2027-03-18T00:00:00.000Z'),
  baseCapPool: 15_000_000,
  expandedCapPool: 25_000_000,
  expansionTvlUsd: 65_000_000,
  pendleYieldFee: 0.05,
  capTotalSupply: 10_000_000_000,
} as const;

export const CAP_YT_URLS = {
  capApiBase: 'https://api.cap.app/v1/pendle-campaign/1',
  pendleTransactions: 'https://api-v2.pendle.finance/core/v1/pnl/transactions',
  ethereumEvents: 'https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api',
  pendleTvlUrl: `https://api-v2.pendle.finance/core/v2/markets/all?ids=1-${CAP_YT_CONTRACTS.market}`,
  pendleMarketUrl: `https://api-v2.pendle.finance/core/v1/1/markets/${CAP_YT_CONTRACTS.market}`,
  defiLlamaPriceUrl: `https://coins.llama.fi/prices/current/ethereum:${CAP_YT_CONTRACTS.capToken}`,
  binanceOpenInterestUrl: 'https://fapi.binance.com/fapi/v1/openInterest',
  bybitTickersUrl: 'https://api.bybit.com/v5/market/tickers',
  okxOpenInterestUrl: 'https://www.okx.com/api/v5/public/open-interest',
  bitgetOpenInterestUrl: 'https://api.bitget.com/api/v2/mix/market/open-interest',
  asterOpenInterestUrl: 'https://fapi.asterdex.com/fapi/v1/openInterest',
  gateTickerUrl: 'https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=CAP_USDT',
  gateContractUrl: 'https://api.gateio.ws/api/v4/futures/usdt/contracts/CAP_USDT',
  lighterFundingUrl: 'https://mainnet.zklighter.elliot.ai/api/v1/funding-rates',
  lighterBooksUrl: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails',
  variationalStatsUrl: 'https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats',
  upbitTickerUrl: 'https://api.upbit.com/v1/ticker?markets=KRW-CAP,KRW-USDT',
  upbitOrderbookUrl: 'https://api.upbit.com/v1/orderbook?markets=KRW-CAP&count=30',
  upbitOrderbookFallbackUrl: 'https://api.upbit.com/v1/orderbook?markets=KRW-CAP',
  morphoRestBaseUrl: MORPHO_REST_API_BASE,
} as const;

const ETH_ADDR_RE = /0x[0-9a-fA-F]{40,}/g;
const URL_QUERY_RE = /https?:\/\/[^\s"'<>]+/g;

/** 截断展示十六进制地址或哈希（如 0x58b0…8181），保证页面、历史与飞书卡片绝不暴露完整 42 位地址或 64 位哈希。 */
export function shortHex(hex: string, head = 6, tail = 4): string {
  const clean = hex.trim();
  if (clean.length <= head + tail + 1) return clean;
  return `${clean.slice(0, head)}…${clean.slice(-tail)}`;
}

/** 清洗对外与日志中的错误文本：剥离 42 位以太坊地址、URL 参数与换行，避免泄漏用户 EVM 钱包地址。 */
export function sanitizeCapYtError(input: unknown, fallback = '读取失败'): string {
  const raw = input instanceof Error ? input.message : typeof input === 'string' ? input : '';
  if (!raw.trim()) return fallback;
  const cleaned = raw
    .replace(ETH_ADDR_RE, '[address]')
    .replace(URL_QUERY_RE, '[url]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

const CAP_PERP_EXACT_RE = /^CAP(?:(?:[-_/]?)(?:USDT|USDC|USD))?(?:[-_/]?(?:SWAP|PERP))?$/;

/** 资产持仓使用 Binance 原始合约代码，独立于多所公开行情的别名匹配。 */
export function isCapYtBinanceScope(id: string): boolean {
  return id === 'um' || id === 'pm-um';
}

export function isBinanceCapShort(position: { side: string; instrumentId: string }): boolean {
  return position.side === 'short' && (position.instrumentId === 'CAPUSDT' || position.instrumentId === 'CAPUSDC');
}

/** 严格匹配基础标的为 CAP 的永续合约（排除 CAPTAIN、ICAP、1000CAP 等误匹配）。 */
export function isCapPerpSymbol(symbol: string | null | undefined, instrumentId?: string | null): boolean {
  const candidates = [symbol, instrumentId];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().toUpperCase().replace(/:USDT$|:USDC$|:USD$/, '');
    if (normalized && CAP_PERP_EXACT_RE.test(normalized)) return true;
  }
  return false;
}
