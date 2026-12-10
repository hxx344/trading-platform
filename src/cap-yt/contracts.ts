// Cap Pendle YT-stcUSD (Ethereum 主网 2027-03-18) 合约、活动参数与安全清洗常量（docs/cap-yt.md）。
// 全程仅包含公开只读合约与端点，不含任何私钥或账户凭据。

export const CAP_YT_DB_FILE = 'cap-yt.sqlite';

export const CAP_YT_CONTRACTS = {
  chainId: 1,
  market: '0x0a215d6032a73c3fe9022365f10ff76a977b9dd0',
  yt: '0x1114c3a315c7c3fd183c4e7a11e4e46b53f32c8d',
  pt: '0x5b3f63ed08649da363a1a86bf9ac11cd2a80ad0a',
  sy: '0x25fc71c5db3feee24c404883b77c6a30fae93246',
  capToken: '0x99991c6AAbba5a096f24f250b73580F5179b9999',
  multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
} as const;

export const CAP_YT_DECIMALS = 18;

export const CAP_YT_CAMPAIGN = {
  campaignId: 1,
  startIso: '2026-11-26T09:00:00.000Z',
  maturityIso: '2027-03-18T00:00:00.000Z',
  startMs: Date.parse('2026-11-26T09:00:00.000Z'),
  maturityMs: Date.parse('2027-03-18T00:00:00.000Z'),
  baseCapPool: 15_000_000,
  expandedCapPool: 25_000_000,
  expansionYtThreshold: 65_000_000,
  pendleYieldFee: 0.05,
  capTotalSupply: 10_000_000_000,
} as const;

export const CAP_YT_URLS = {
  capApiBase: 'https://api.cap.app/v1/pendle-campaign/1',
  pendleMarketUrl: `https://api-v2.pendle.finance/core/v1/1/markets/${CAP_YT_CONTRACTS.market}`,
  defiLlamaPriceUrl: `https://coins.llama.fi/prices/current/ethereum:${CAP_YT_CONTRACTS.capToken}`,
  gateTickerUrl: 'https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=CAP_USDT',
  gateContractUrl: 'https://api.gateio.ws/api/v4/futures/usdt/contracts/CAP_USDT',
  lighterFundingUrl: 'https://mainnet.zklighter.elliot.ai/api/v1/funding-rates',
  lighterBooksUrl: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails',
  variationalStatsUrl: 'https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats',
} as const;

const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/g;
const URL_QUERY_RE = /https?:\/\/[^\s"'<>]+/g;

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
