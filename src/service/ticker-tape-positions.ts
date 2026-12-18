// 纯内存同步持仓标的代码提取器：仅从已有进程内快照读取公开标的代码，
// 零外网请求、零 IPC、零持仓数量/方向/金额/盈亏/账户信息暴露。
import type { CachedHeldPositionsSnapshot } from '../asset/store.ts';
import type { NativePortfolioAccountsSnapshot } from '../dual-leg/native-portfolio.ts';
import { TICKER_MAX_FUTURE_MS, normalizeTickerSymbolInput } from '../ticker-tape.ts';
import { normalizeCryptoBase } from '../var-screener/external-funding.ts';
import { verifiedEquityTicker } from '../vendor/perpetual-equities.mjs';

export const POSITION_SNAPSHOT_MAX_AGE_MS = 30 * 60_000;

const STABLECOIN_SYMBOLS = new Set([
  'USD', 'USDT', 'USDC', 'USDG', 'USD1', 'DAI', 'FDUSD', 'TUSD', 'USDE', 'USDS', 'BUSD', 'PYUSD', 'USDD', 'EURC', 'USDT0',
]);

const OPTION_CONTRACT_RE = /^([A-Z0-9]+)-(?:\d{1,2}[A-Z]{3}\d{2}|\d{6})-\d+(?:\.\d+)?-[CP](?:-[A-Z]+)?$/i;
const QUOTE_DELIM_SUFFIX_RE = /[-_/](?:USDT|USDC|USDG|USD1|USD|PERP|SWAP|\d{6}).*$/i;
const STOCK_USDT_SUFFIX_RE = /^([A-Z0-9.]+)STOCK(?:USDT|USDC|USDG|USD1|USD)$/i;
const COMPACT_QUOTE_SUFFIX_RE = /(?:USD_PERP|USDT|USDC|USDG|USD1|PERP)$/i;

type JsonObj = Record<string, unknown>;
const isObj = (v: unknown): v is JsonObj => v !== null && typeof v === 'object' && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const numOrNull = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

function isNonZeroAmount(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n !== 0 : /[1-9]/.test(trimmed);
  }
  return false;
}

function isFreshTimestamp(ts: unknown, now: number, maxAgeMs = POSITION_SNAPSHOT_MAX_AGE_MS): boolean {
  const epoch = typeof ts === 'number'
    ? ts
    : (typeof ts === 'string' && ts.trim() ? Date.parse(ts.trim()) : NaN);
  return Number.isFinite(epoch) && epoch > 0 && now - epoch <= maxAgeMs && epoch <= now + TICKER_MAX_FUTURE_MS;
}

function safeSync<T>(fn: (() => T) | undefined): T | null {
  if (!fn) return null;
  try { return fn(); } catch { return null; }
}

function mapAssetEquityExchange(exchange: string, scope?: string): string[] {
  const ex = exchange.trim().toLowerCase();
  if (ex === 'hyperliquid-xyz') return ['hl-xyz', 'hyperliquid'];
  if (ex === 'hyperliquid') {
    if (scope === 'xyz') return ['hl-xyz', 'hyperliquid'];
    if (scope === 'io') return ['entropy', 'hyperliquid'];
    return ['hyperliquid', 'hl-xyz', 'entropy'];
  }
  if (ex === 'lighter' || ex === 'rh-lighter') return ['rh-lighter', 'lighter'];
  return ex ? [ex] : [];
}

/** 将各所/各模块的持仓合约名归一为共享公开标的代码（过滤稳定币与非法代码）。 */
export function normalizeHeldTickerSymbol(raw: string, exchange = '', scope = ''): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const exLower = exchange.trim().toLowerCase();

  // 1. 股票永续优先查官方核对清单（支持 AMDSTOCKUSDT -> AMD、BRKBUSDT -> BRK.B 等精确映射）
  const candidateExchanges = mapAssetEquityExchange(exLower, scope);
  for (const venue of candidateExchanges) {
    const exact = verifiedEquityTicker(venue, trimmed) ?? verifiedEquityTicker(venue, trimmed.toUpperCase());
    if (exact) {
      const normalized = normalizeTickerSymbolInput(exact);
      return normalized && !STABLECOIN_SYMBOLS.has(normalized) ? normalized : null;
    }
  }

  // 2. 剥离前缀（xyz: / io: / EQUITY: 等）与期权/合约后缀
  let token = trimmed;
  if (/^(?:xyz|io|equity):/i.test(token)) {
    token = token.slice(token.indexOf(':') + 1);
  } else if (token.includes(':')) {
    // 跳过显式不可比合约前缀（如 ASTER:AI:CONTRACT）
    return null;
  }

  const optMatch = OPTION_CONTRACT_RE.exec(token);
  if (optMatch) {
    const sym = normalizeTickerSymbolInput(optMatch[1]!);
    return sym && !STABLECOIN_SYMBOLS.has(sym) ? sym : null;
  }

  const upper = token.toUpperCase();
  const stockMatch = STOCK_USDT_SUFFIX_RE.exec(upper);
  if (stockMatch) {
    const sym = normalizeTickerSymbolInput(stockMatch[1]!);
    return sym && !STABLECOIN_SYMBOLS.has(sym) ? sym : null;
  }

  let base = upper.replace(QUOTE_DELIM_SUFFIX_RE, '');
  if (base.length > 4) {
    base = base.replace(COMPACT_QUOTE_SUFFIX_RE, '');
  }
  if (base.length > 3 && base.endsWith('USD') && !STABLECOIN_SYMBOLS.has(base)) {
    base = base.slice(0, -3);
  }

  // 3. 加密乘数缩放与交易所别名归一（如 1000PEPE / kPEPE / kPEPE-USDC -> PEPE）
  const isHl = exLower === 'hyperliquid' || exLower === 'hyperliquid-xyz';
  const cryptoInput = isHl && /^k[A-Z]/.test(token) && base.startsWith('K') ? `k${base.slice(1)}` : base;
  const canonical = normalizeCryptoBase(cryptoInput, isHl ? 'hyperliquid' : exLower) || base;
  const finalSym = normalizeTickerSymbolInput(canonical);
  if (!finalSym || STABLECOIN_SYMBOLS.has(finalSym)) return null;
  return finalSym;
}

export interface TickerHeldPositionSources {
  asset?: () => CachedHeldPositionsSnapshot | null | undefined;
  nativePortfolio?: () => NativePortfolioAccountsSnapshot | null | undefined;
  crossEx?: () => unknown;
  cexWick?: () => unknown;
  exdivArb?: () => unknown;
  options?: () => { running(): unknown; state(): unknown } | null | undefined;
  oilPositions?: () => unknown;
  hynixPositions?: () => unknown;
  goldoilPositions?: () => unknown;
  apyxExec?: () => unknown;
  apyxFlashLoop?: () => unknown;
}

export interface CollectedHeldSymbols {
  symbols: string[];
  ready: boolean;
}

function collectDualLegPositions(raw: unknown, now: number, add: (rawSym: string, venue?: string) => void): boolean {
  if (!isObj(raw) || !Array.isArray(raw.accounts)) return false;
  let ready = false;
  for (const acc of raw.accounts) {
    if (!isObj(acc)) continue;
    if (!isFreshTimestamp(acc.receivedAt, now)) continue;
    ready = true;
    const venue = strOrNull(acc.venue) ?? '';
    for (const sideKey of ['long', 'short'] as const) {
      const side = acc[sideKey];
      if (!isObj(side)) continue;
      for (const [sym, amount] of Object.entries(side)) {
        if (isNonZeroAmount(amount)) add(sym, venue);
      }
    }
  }
  return ready;
}

/** 同步聚合全部进程内实盘持仓的公开标的代码（排除模拟/纸盘/零仓/过期快照）。 */
export function collectHeldTickerSymbols(
  sources: TickerHeldPositionSources | undefined,
  now: number,
): CollectedHeldSymbols {
  if (!sources) return { symbols: [], ready: false };
  const seen = new Set<string>();
  const symbols: string[] = [];
  let ready = false;

  const add = (rawSym: string | null | undefined, exchange = '', scope = '') => {
    if (!rawSym) return;
    const normalized = normalizeHeldTickerSymbol(rawSym, exchange, scope);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    symbols.push(normalized);
  };

  // 1. 资产中心纯内存已验证持仓缓存（含后台自动同步）
  const assetSnap = safeSync(sources.asset);
  if (assetSnap) {
    if (assetSnap.ready) ready = true;
    for (const item of assetSnap.positions) {
      if (!isFreshTimestamp(item.fetchedAt, now)) continue;
      // 优先使用交易所原合约代码（可命中 verifiedEquityTicker），仅当无法归一时回落 symbol
      const rawCode = strOrNull(item.instrumentId) ?? strOrNull(item.symbol);
      if (rawCode) {
        const primary = normalizeHeldTickerSymbol(rawCode, item.exchange, item.scope);
        if (primary) {
          if (!seen.has(primary)) {
            seen.add(primary);
            symbols.push(primary);
          }
        } else if (item.symbol && item.symbol !== rawCode) {
          add(item.symbol, item.exchange, item.scope);
        }
      }
    }
  }

  // 2. 原生跨所套利内存组合持仓（零 SQLite jobs 读取）
  const nativeSnap = safeSync(sources.nativePortfolio);
  if (nativeSnap && Array.isArray(nativeSnap.accounts)) {
    for (const acc of nativeSnap.accounts) {
      if (!acc?.positions || !isFreshTimestamp(acc.positions.receivedAt, now)) continue;
      if (!Array.isArray(acc.positions.data)) continue;
      ready = true;
      for (const row of acc.positions.data) {
        if (!row || !isNonZeroAmount(row.quantity)) continue;
        const venueSym = strOrNull((row as { venueSymbol?: unknown }).venueSymbol);
        const rawSym = venueSym ?? strOrNull(row.symbol) ?? strOrNull((row as { base?: unknown }).base);
        add(rawSym, acc.venue);
      }
    }
  }

  // 3. CrossEx 跨所全仓（固定 KORUUSDT）
  const crossExRaw = safeSync(sources.crossEx);
  if (isObj(crossExRaw) && crossExRaw.configured === true) {
    ready = true;
    const owned = isObj(crossExRaw.owned) ? crossExRaw.owned : null;
    if (owned && Object.values(owned).some(isNonZeroAmount)) {
      add('KORU');
    }
  }

  // 4. CEX 接针（排除 shadow 模拟仓与已平仓；仅实盘模式或实际提取到实盘持仓才计为就绪）
  const cexWickRaw = safeSync(sources.cexWick);
  if (isObj(cexWickRaw) && strOrNull(cexWickRaw.status)) {
    const topMode = strOrNull(cexWickRaw.mode) ?? 'shadow';
    if (cexWickRaw.observeOnly !== true) {
      if (topMode === 'live') ready = true;
      const list = [
        ...(Array.isArray(cexWickRaw.positions) ? cexWickRaw.positions : []),
        ...(Array.isArray(cexWickRaw.attentionPositions) ? cexWickRaw.attentionPositions : []),
      ];
      for (const pos of list) {
        if (!isObj(pos)) continue;
        const mode = strOrNull(pos.mode) ?? topMode;
        if (mode === 'shadow' || pos.status === 'closed') continue;
        ready = true;
        add(strOrNull(pos.symbol), strOrNull(pos.venue) ?? '');
      }
    }
  }

  // 5. 除息套利（排除 shadow 模拟仓与零仓腿；仅实盘账户已就绪或存在实盘活动持仓才计为就绪）
  const exdivRaw = safeSync(sources.exdivArb);
  if (isObj(exdivRaw) && Array.isArray(exdivRaw.positions)) {
    const settingsObj = isObj(exdivRaw.settings) ? exdivRaw.settings : null;
    const accountsObj = isObj(exdivRaw.accounts) ? exdivRaw.accounts : null;
    const liveConfigured = exdivRaw.liveReady === true || (
      settingsObj?.mode === 'live'
      && (accountsObj?.activeBinanceReady === true || accountsObj?.activeHlReady === true)
    );
    if (liveConfigured) ready = true;
    for (const pos of exdivRaw.positions) {
      if (!isObj(pos) || pos.mode === 'shadow') continue;
      if (pos.status !== 'open' && pos.status !== 'attention' && pos.status !== 'closing') continue;
      const leg1Active = pos.leg1Qty === undefined || isNonZeroAmount(pos.leg1Qty);
      const leg2Active = pos.leg2Qty === undefined || isNonZeroAmount(pos.leg2Qty);
      if (leg1Active || leg2Active) ready = true;
      if (leg1Active) add(strOrNull(pos.leg1Symbol), strOrNull(pos.leg1Venue) ?? '');
      if (leg2Active) add(strOrNull(pos.leg2Symbol), strOrNull(pos.leg2Venue) ?? '');
    }
  }

  // 6. Bybit 期权实盘持仓
  const optSrc = safeSync(sources.options);
  if (optSrc && Boolean(safeSync(() => optSrc.running()))) {
    const optRaw = safeSync(() => optSrc.state());
    const posObj = isObj(optRaw) && isObj(optRaw.positions) ? optRaw.positions : null;
    if (posObj && Array.isArray(posObj.rows)) {
      const at = posObj.at ?? posObj.updatedAt ?? posObj.receivedAt;
      if (at === undefined || at === null || isFreshTimestamp(at, now)) {
        ready = true;
        for (const row of posObj.rows) {
          if (!isObj(row)) continue;
          const size = numOrNull(row.size);
          if (size === null || size <= 0) continue;
          add(strOrNull(row.symbol), 'bybit');
        }
      }
    }
  }

  // 7. 原油 / 海力士 / 金油双腿实盘持仓
  if (collectDualLegPositions(safeSync(sources.oilPositions), now, add)) ready = true;
  if (collectDualLegPositions(safeSync(sources.hynixPositions), now, add)) ready = true;
  if (collectDualLegPositions(safeSync(sources.goldoilPositions), now, add)) ready = true;

  // 8. Apyx 脱锚执行与循环贷（仅实盘模式且仍有未平对冲仓）
  const apyxExecRaw = safeSync(sources.apyxExec);
  if (isObj(apyxExecRaw)) {
    const topMode = strOrNull(apyxExecRaw.mode);
    const positions = Array.isArray(apyxExecRaw.activePositions) ? apyxExecRaw.activePositions : [];
    if (topMode === 'live') ready = true;
    for (const pos of positions) {
      if (!isObj(pos)) continue;
      const mode = strOrNull(pos.mode) ?? topMode;
      if (mode !== 'live' || pos.status === 'closed') continue;
      const hedged = numOrNull(pos.hedgedStrcQty);
      const unwound = numOrNull(pos.unwoundStrcQty) ?? 0;
      const notional = numOrNull(pos.hedgedNotionalUsd) ?? numOrNull(pos.shortNotionalUsd);
      if ((hedged !== null && hedged - Math.max(0, unwound) > 0) || (notional !== null && notional > 0)) {
        add('STRC', 'binance');
      }
    }
  }

  const apyxLoopRaw = safeSync(sources.apyxFlashLoop);
  if (isObj(apyxLoopRaw)) {
    const topMode = strOrNull(apyxLoopRaw.mode);
    const positions = Array.isArray(apyxLoopRaw.activePositions) ? apyxLoopRaw.activePositions : [];
    if (topMode === 'live') ready = true;
    for (const pos of positions) {
      if (!isObj(pos)) continue;
      const mode = strOrNull(pos.mode) ?? topMode;
      if (mode !== 'live' || pos.status === 'closed') continue;
      const hedgeQty = numOrNull(pos.hedgeQty);
      const unwound = numOrNull(pos.unwoundHedgeQty) ?? 0;
      const notional = numOrNull(pos.hedgedNotionalUsd) ?? numOrNull(pos.shortNotionalUsd);
      if ((hedgeQty !== null && hedgeQty - Math.max(0, unwound) > 0) || (notional !== null && notional > 0)) {
        add(strOrNull(pos.hedgeSymbol) ?? 'STRC', 'binance');
      }
    }
  }

  return { symbols, ready };
}
