// 复制自 project-aggregation 工作台 modules/monitor/server/perpetual-fundamentals.mjs（提交 c84ba27），除 AbortSignal.any 改用 ../any-signal.mjs（Node 24.15 下与长期信号组合会泄漏内存）外原样。
import { anySignal } from '../any-signal.mjs';
import { readBoundedJson } from './perpetual-contracts.mjs';
const API_ROOT = 'https://api.coingecko.com/api/v3';
const DIRECTORY_TTL_MS = 24 * 60 * 60_000;
const MARKETS_TTL_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
// Canonical assets used by the monitor's normalized crypto markets; directory
// IDs/names checked against /coins/list. Never pick the largest homonymous token.
const DEFAULT_COIN_IDS = {
  BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', BNB: 'binancecoin', XRP: 'ripple',
  DOGE: 'dogecoin', ADA: 'cardano', TRX: 'tron', LINK: 'chainlink', AVAX: 'avalanche-2',
  DOT: 'polkadot', LTC: 'litecoin', BCH: 'bitcoin-cash', NEAR: 'near', SUI: 'sui',
  APT: 'aptos', ARB: 'arbitrum', OP: 'optimism', UNI: 'uniswap', AAVE: 'aave',
  ETC: 'ethereum-classic', XLM: 'stellar', HBAR: 'hedera-hashgraph', ICP: 'internet-computer',
  FIL: 'filecoin', INJ: 'injective-protocol', SEI: 'sei-network', TIA: 'celestia',
  LDO: 'lido-dao', JUP: 'jupiter-exchange-solana', ENA: 'ethena', WLD: 'worldcoin-wld',
  ONDO: 'ondo-finance', TAO: 'bittensor', RENDER: 'render-token', PYTH: 'pyth-network', PENDLE: 'pendle', ATOM: 'cosmos',
  HYPE: 'hyperliquid', PAXG: 'pax-gold', XAUT: 'tether-gold', TON: 'the-open-network',
  SHIB: 'shiba-inu', PEPE: 'pepe', BONK: 'bonk', FLOKI: 'floki', WIF: 'dogwifcoin',
  POL: 'polygon-ecosystem-token', MKR: 'maker', CRV: 'curve-dao-token', FET: 'fetch-ai',
  STX: 'blockstack', IMX: 'immutable-x', GRT: 'the-graph', KAS: 'kaspa', MNT: 'mantle',
  ZEC: 'zcash', XMR: 'monero', DYDX: 'dydx-chain', EIGEN: 'eigenlayer', ZRO: 'layerzero',
  STRK: 'starknet', ZK: 'zksync', RAY: 'raydium', AERO: 'aerodrome-finance', MORPHO: 'morpho',
  ETHFI: 'ether-fi', CAKE: 'pancakeswap-token', TRUMP: 'official-trump', PENGU: 'pudgy-penguins',
  VIRTUAL: 'virtual-protocol', FARTCOIN: 'fartcoin', SPX: 'spx6900', S: 'sonic-3', SKY: 'sky',
  OKB: 'okb', BGB: 'bitget-token', CRO: 'crypto-com-chain', ALGO: 'algorand', VET: 'vechain',
  QNT: 'quant-network', SAND: 'the-sandbox', MANA: 'decentraland', AXS: 'axie-infinity',
  GALA: 'gala', CHZ: 'chiliz', ENS: 'ethereum-name-service', SNX: 'havven',
  COMP: 'compound-governance-token', RUNE: 'thorchain',
};

const baseKey = value => typeof value === 'string' ? value.trim().toUpperCase() : '';
const supportedBase = base => /^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(base);
const fresh = (at, now, ttl) => at !== null && now >= at && now - at < ttl;
function nonnegative(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}
function positiveInt(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}
function sourceTimestamp(value) {
  const time = typeof value === 'string' && value.trim() ? Date.parse(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(time) && time > 0 ? time : null;
}
function requestError(status, message, name = 'Error') {
  const error = new Error(message);
  error.status = status;
  error.name = name;
  return error;
}

/** USD fundamentals are independent of perpetual quote freshness and contract multipliers.
 * Keyless access is IP-limited; the caller owns retry/backoff scheduling.
 * https://docs.coingecko.com/demo/reference/coins-markets
 * https://docs.coingecko.com/demo/reference/coins-list
 */
export function createFundamentalsClient({ fetchImpl = fetch, coinIds = {}, apiKey = '', clock = Date.now, syncTopMarkets = false } = {}) {
  const defaultIds = new Map(Object.entries(DEFAULT_COIN_IDS).map(([base, id]) => [baseKey(base), id]));
  const userIds = new Map(Object.entries(coinIds).map(([base, id]) => [baseKey(base), id]));
  const cache = new Map();
  const knownBases = new Set([...defaultIds.keys(), ...userIds.keys()]);
  let directory = null, directoryAt = null, topBySymbol = null, topMarketsAt = null, queue = Promise.resolve(), revision = 0;

  async function request(path, signal) {
    const requestSignal = anySignal([signal], REQUEST_TIMEOUT_MS);
    try {
      requestSignal.throwIfAborted();
      const headers = { Accept: 'application/json' };
      if (apiKey) headers['x-cg-demo-api-key'] = apiKey;
      const response = await fetchImpl(`${API_ROOT}${path}`, { headers, signal: requestSignal });
      if (!response.ok) {
        const error = requestError(response.status, `CoinGecko HTTP ${response.status}`);
        const retryAfter = response.headers?.get?.('retry-after');
        if (retryAfter) error.retryAfter = retryAfter;
        throw error;
      }
      const data = await readBoundedJson(response, { maxBytes: 16 * 1024 * 1024, signal: requestSignal });
      if (!Array.isArray(data)) throw requestError(502, 'CoinGecko returned invalid market data');
      return data;
    } catch (error) {
      if (Number.isFinite(error?.status)) throw error;
      if (signal?.aborted || error?.name === 'AbortError') throw requestError(499, 'CoinGecko request aborted', 'AbortError');
      if (requestSignal.aborted || error?.name === 'TimeoutError') throw requestError(408, 'CoinGecko request timed out', 'TimeoutError');
      // Do not expose API keys, proxy credentials, or upstream error response bodies.
      throw requestError(502, 'CoinGecko request failed');
    }
  }

  async function ensureDirectory(signal) {
    if (directory && fresh(directoryAt, clock(), DIRECTORY_TTL_MS)) return;
    const rows = await request('/coins/list', signal);
    const byId = new Map(), bySymbol = new Map();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id.trim() || typeof row.symbol !== 'string' || !row.symbol.trim()) continue;
      const coin = { id: row.id, symbol: baseKey(row.symbol), name: typeof row.name === 'string' ? row.name : row.id };
      byId.set(coin.id, coin);
      if (!bySymbol.has(coin.symbol)) bySymbol.set(coin.symbol, new Set());
      bySymbol.get(coin.symbol).add(coin.id);
    }
    if (!byId.size) throw requestError(502, 'CoinGecko returned an empty asset directory');
    directory = { byId, bySymbol };
    directoryAt = clock();
    revision++;
  }

  function toMarketValue(row, fallbackName) {
    return {
      coinId: row.id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name : (fallbackName ?? row.id),
      marketCapRank: positiveInt(row.market_cap_rank),
      marketCapUsd: nonnegative(row.market_cap),
      fdvUsd: nonnegative(row.fully_diluted_valuation),
      circulatingSupply: nonnegative(row.circulating_supply),
      totalSupply: nonnegative(row.total_supply),
      maxSupply: nonnegative(row.max_supply),
      updatedAt: sourceTimestamp(row.last_updated),
      source: 'coingecko',
    };
  }

  function pruneCache() {
    if (cache.size <= 4000) return;
    const oldest = [...cache].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt);
    for (const [id] of oldest.slice(0, cache.size - 4000)) cache.delete(id);
  }

  async function ensureTopMarkets(signal) {
    if (!syncTopMarkets) return;
    if (topBySymbol && fresh(topMarketsAt, clock(), MARKETS_TTL_MS)) return;
    const query = new URLSearchParams({
      vs_currency: 'usd',
      order: 'market_cap_desc',
      per_page: '250',
      page: '1',
      sparkline: 'false',
    });
    const rows = await request(`/coins/markets?${query}`, signal);
    const fetchedAt = clock();
    const nextBySymbol = new Map();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id.trim()) continue;
      const value = toMarketValue(row, directory?.byId.get(row.id)?.name);
      cache.set(row.id, { fetchedAt, value });
      const sym = typeof row.symbol === 'string' ? baseKey(row.symbol) : '';
      if (sym && supportedBase(sym)) {
        knownBases.add(sym);
        let list = nextBySymbol.get(sym);
        if (!list) { list = []; nextBySymbol.set(sym, list); }
        if (!list.some(item => item.coinId === row.id)) {
          list.push({ coinId: row.id, marketCapRank: value.marketCapRank, marketCapUsd: value.marketCapUsd });
        }
      }
    }
    topBySymbol = nextBySymbol;
    topMarketsAt = fetchedAt;
    pruneCache();
    revision++;
  }

  function resolveTopSymbol(base) {
    if (!syncTopMarkets || !topBySymbol || !fresh(topMarketsAt, clock(), MARKETS_TTL_MS)) return null;
    const list = topBySymbol.get(base);
    if (!list || !list.length) return null;
    if (list.length === 1) return list[0].coinId;
    const sorted = [...list].sort((a, b) => (b.marketCapUsd ?? -1) - (a.marketCapUsd ?? -1));
    const first = sorted[0], second = sorted[1];
    if (first.marketCapUsd !== null && first.marketCapUsd > 0
      && (second.marketCapUsd === null || second.marketCapUsd === 0 || first.marketCapUsd >= 10 * second.marketCapUsd)) {
      return first.coinId;
    }
    return null;
  }

  function resolve(base) {
    if (!supportedBase(base)) return { status: 'unsupported', coinId: null, reason: '独立合约规格或无效币种，未自动映射' };
    if (!directory) {
      const topId = resolveTopSymbol(base);
      if (topId && !userIds.has(base) && !defaultIds.has(base)) return { status: 'mapped', coinId: topId };
      return { status: 'pending', coinId: null, reason: '等待资产目录' };
    }
    if (userIds.has(base)) {
      const id = userIds.get(base);
      return typeof id === 'string' && directory.byId.has(id)
        ? { status: 'mapped', coinId: id }
        : { status: 'unmapped', coinId: null, reason: '指定的资产 ID 不在当前目录中' };
    }
    if (defaultIds.has(base)) {
      const id = defaultIds.get(base);
      if (typeof id === 'string' && directory.byId.has(id)) return { status: 'mapped', coinId: id };
      const topFallback = resolveTopSymbol(base);
      if (topFallback) return { status: 'mapped', coinId: topFallback };
      return { status: 'unmapped', coinId: null, reason: '指定的资产 ID 不在当前目录中' };
    }
    const topId = resolveTopSymbol(base);
    if (topId) return { status: 'mapped', coinId: topId };
    const candidates = [...(directory.bySymbol.get(base) ?? [])];
    if (candidates.length > 1) return { status: 'ambiguous', coinId: null, candidates, reason: '存在同名代币，需要明确资产 ID' };
    if (!candidates.length) return { status: 'unmapped', coinId: null, reason: '资产目录中未找到该币种' };
    return { status: 'mapped', coinId: candidates[0] };
  }

  function get(base) {
    const mapping = resolve(baseKey(base));
    if (!mapping.coinId) return null;
    const entry = cache.get(mapping.coinId);
    return entry?.value && fresh(entry.fetchedAt, clock(), MARKETS_TTL_MS) ? { ...entry.value } : null;
  }

  function snapshot(bases) {
    const out = Object.create(null);
    const iterable = bases ?? knownBases;
    for (const raw of iterable) {
      const base = baseKey(raw);
      if (!base || base in out) continue;
      const value = get(base);
      if (value) out[base] = value;
    }
    return out;
  }

  function describe(value) {
    const base = baseKey(value), mapping = resolve(base);
    if (mapping.status !== 'mapped') return { base, ...mapping };
    const entry = cache.get(mapping.coinId);
    if (!entry) return { base, coinId: mapping.coinId, status: 'pending', reason: '等待基本面数据' };
    if (!fresh(entry.fetchedAt, clock(), MARKETS_TTL_MS)) return { base, coinId: mapping.coinId, status: 'stale', updatedAt: entry.value?.updatedAt ?? null, reason: '基本面缓存已过期' };
    if (!entry.value) return { base, coinId: mapping.coinId, status: 'missing', reason: '数据源未返回该资产的基本面' };
    return { base, coinId: mapping.coinId, status: 'ready', updatedAt: entry.value.updatedAt, reason: null };
  }

  async function refreshNow(values, signal) {
    signal?.throwIfAborted();
    const bases = [...new Set(values.map(baseKey).filter(Boolean))];
    if (!bases.some(supportedBase)) return {};
    for (const base of bases) if (supportedBase(base)) knownBases.add(base);
    await ensureDirectory(signal);
    await ensureTopMarkets(signal);
    const ids = [...new Set(bases.map(base => resolve(base).coinId).filter(Boolean))];
    const pending = ids.filter(id => !fresh(cache.get(id)?.fetchedAt ?? null, clock(), MARKETS_TTL_MS))
      .sort((left, right) => (cache.get(left)?.fetchedAt ?? -Infinity) - (cache.get(right)?.fetchedAt ?? -Infinity))
      .slice(0, 1000);
    for (let offset = 0; offset < pending.length; offset += 250) {
      const batch = pending.slice(offset, offset + 250), requested = new Set(batch);
      const query = new URLSearchParams({ vs_currency: 'usd', ids: batch.join(','), per_page: '250', sparkline: 'false' });
      const rows = await request(`/coins/markets?${query}`, signal);
      const fetchedAt = clock(), results = new Map();
      for (const row of rows) {
        if (!row || !requested.has(row.id)) continue;
        results.set(row.id, toMarketValue(row, directory.byId.get(row.id)?.name));
      }
      // Cache missing rows too, so an unsupported coin cannot trigger a retry storm.
      for (const id of batch) cache.set(id, { fetchedAt, value: results.get(id) ?? null });
      if (batch.length > 0) revision++;
      pruneCache();
    }
    return Object.fromEntries(bases.map(base => [base, get(base)]).filter(([, value]) => value !== null));
  }

  function refresh(bases, { signal } = {}) {
    // Serialize callers so overlapping refreshes share already-cached directory/data.
    const values = [...bases];
    const result = queue.then(() => refreshNow(values, signal));
    queue = result.catch(() => {});
    return result;
  }
  const expiresAt = base => {
    const entry = cache.get(resolve(baseKey(base)).coinId);
    return entry ? entry.fetchedAt + MARKETS_TTL_MS : null;
  };
  return { refresh, get, snapshot, describe, expiresAt, revision: () => revision };
}
