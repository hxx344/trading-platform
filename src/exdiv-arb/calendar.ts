// 除息日历、美东夜盘换日时间（EST/EDT）计算与 Binance 官方豁免名单（docs/exdiv-arb.md）。
import { ContractError } from '../contracts.ts';
import {
  computeNyCutoffUtcMs as rawComputeNyCutoffUtcMs,
  formatUtcYmd,
  isNyStandardTime as rawIsNyStandardTime,
  isNyseTradingDay,
  nyDateYmd as rawNyDateYmd,
  nyLocalToUtcMs,
  NYSE_EARLY_CLOSES,
  NYSE_HOLIDAYS,
  nyseMarketCloseInfo,
  parseNyYmd,
  previousNyseTradingDay as rawPreviousNyseTradingDay,
} from '../market/nyse-calendar.ts';
import type { ExDivEvent, ExDivEventInput, ExDivPath, ExDivVenue, ExemptionStatus } from './types.ts';

const NY_CUTOFF_CACHE_MAX = 2_048;
const NY_BUCKET_CACHE_MAX = 4_096;
const NY_BUCKET_MS = 15 * 60_000; // US EST/EDT DST & NY midnight transitions always fall on exact UTC hour boundaries.

const nyCutoffCache = new Map<string, number>();
const nyStdTimeCache = new Map<number, boolean>();
const nyDateYmdCache = new Map<number, string>();
const prevTradingDayCache = new Map<string, string>();

export function computeNyCutoffUtcMs(exDateYmd: string): number {
  const hit = nyCutoffCache.get(exDateYmd);
  if (hit !== undefined) return hit;
  const computed = rawComputeNyCutoffUtcMs(exDateYmd);
  if (nyCutoffCache.size >= NY_CUTOFF_CACHE_MAX) {
    const oldest = nyCutoffCache.keys().next().value;
    if (oldest !== undefined) nyCutoffCache.delete(oldest);
  }
  nyCutoffCache.set(exDateYmd, computed);
  return computed;
}

export function isNyStandardTime(utcMs: number): boolean {
  if (!Number.isFinite(utcMs)) return rawIsNyStandardTime(utcMs);
  const bucket = Math.floor(utcMs / NY_BUCKET_MS);
  const hit = nyStdTimeCache.get(bucket);
  if (hit !== undefined) return hit;
  const computed = rawIsNyStandardTime(utcMs);
  if (nyStdTimeCache.size >= NY_BUCKET_CACHE_MAX) {
    const oldest = nyStdTimeCache.keys().next().value;
    if (oldest !== undefined) nyStdTimeCache.delete(oldest);
  }
  nyStdTimeCache.set(bucket, computed);
  return computed;
}

export function nyDateYmd(utcMs: number): string {
  if (!Number.isFinite(utcMs)) return rawNyDateYmd(utcMs);
  const bucket = Math.floor(utcMs / NY_BUCKET_MS);
  const hit = nyDateYmdCache.get(bucket);
  if (hit !== undefined) return hit;
  const computed = rawNyDateYmd(utcMs);
  if (nyDateYmdCache.size >= NY_BUCKET_CACHE_MAX) {
    const oldest = nyDateYmdCache.keys().next().value;
    if (oldest !== undefined) nyDateYmdCache.delete(oldest);
  }
  nyDateYmdCache.set(bucket, computed);
  return computed;
}

export function previousNyseTradingDay(ymd: string): string {
  const hit = prevTradingDayCache.get(ymd);
  if (hit !== undefined) return hit;
  const computed = rawPreviousNyseTradingDay(ymd);
  if (prevTradingDayCache.size >= NY_CUTOFF_CACHE_MAX) {
    const oldest = prevTradingDayCache.keys().next().value;
    if (oldest !== undefined) prevTradingDayCache.delete(oldest);
  }
  prevTradingDayCache.set(ymd, computed);
  return computed;
}

export {
  isNyseTradingDay,
  nyLocalToUtcMs,
  NYSE_EARLY_CLOSES,
  nyseMarketCloseInfo,
};

/**
 * 默认豁免名单：Binance《Equity Perpetual Futures: Dividend Adjustment Methodology》最初列明的 11 个杠杆 ETF 合约。
 * 实际生效名单存于模块设置 `exemptSymbols`，可在页面「账户与设置」中增删（新上线杠杆 ETF 核实后自行加入）。
 */
export const BINANCE_VERIFIED_EXEMPT_ETFS: ReadonlySet<string> = new Set([
  'MUUUSDT',
  'TSLLUSDT',
  'SOXLUSDT',
  'KORUUSDT',
  'TMFUSDT',
  'TQQQUSDT',
  'SOXSUSDT',
  'TZAUSDT',
  'SQQQUSDT',
  'TBTUSDT',
  'BITOUSDT',
]);

const BN_SYMBOL_RE = /^[A-Z0-9]{2,16}USDT$/;
const HL_XYZ_SYMBOL_RE = /^xyz:[A-Z0-9]{1,16}$/;

function parseYmd(ymd: string): { year: number; month: number; day: number } {
  try { return parseNyYmd(ymd); }
  catch (err) {
    const msg = (err as Error).message;
    throw new ContractError(400, 'invalid_ex_date', msg.startsWith('日期') ? `除息日${msg.slice(2)}` : `除息日${msg}`);
  }
}
void NYSE_HOLIDAYS;
void formatUtcYmd;

export function inferExemptionStatus(
  path: ExDivPath,
  leg1Symbol: string,
  leg2Symbol: string,
  exempt: ReadonlySet<string> = BINANCE_VERIFIED_EXEMPT_ETFS,
): ExemptionStatus {
  if (path === 'C') return exempt.has(leg2Symbol) ? 'verified' : 'not_applicable';
  if (path === 'A') {
    return exempt.has(leg1Symbol) ? 'verified' : 'unverified';
  }
  // Path B: 两条腿均为 Binance 杠杆 ETF
  return exempt.has(leg1Symbol) && exempt.has(leg2Symbol)
    ? 'verified'
    : 'unverified';
}

export const MAX_EXEMPT_SYMBOLS = 200;

/** 校验并规范化豁免名单：接受数组或以逗号/空白分隔的字符串，统一补全 USDT 后缀、去重、排序。 */
export function normalizeExemptSymbols(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : null;
  if (!items) throw new ContractError(400, 'invalid_exempt_symbols', '豁免名单须为合约代码列表');
  const out = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') throw new ContractError(400, 'invalid_exempt_symbols', '豁免名单只能包含合约代码');
    if (!item.trim()) continue;
    out.add(normalizeVenueSymbol('binance', item, '豁免名单'));
  }
  if (out.size > MAX_EXEMPT_SYMBOLS) {
    throw new ContractError(400, 'invalid_exempt_symbols', `豁免名单最多 ${MAX_EXEMPT_SYMBOLS} 个合约`);
  }
  return [...out].sort();
}

/** 按当前豁免名单重新判定事件豁免状态（名单改动后对已有事件立即生效）。 */
export function applyExemption(event: ExDivEvent, exempt: ReadonlySet<string>): ExDivEvent {
  const exemptionStatus = inferExemptionStatus(event.path, event.leg1.symbol, event.leg2.symbol, exempt);
  return exemptionStatus === event.exemptionStatus ? event : { ...event, exemptionStatus };
}

/** 自动规则只绑定影响开仓的事件参数，备注和发行方文案不影响退出与开仓。 */
export function autoEntryTerms(event: ExDivEvent): string {
  const { path, exDate, cutoffUtcMs, leg1, leg2, binanceDividendUsd } = event;
  const leg = (l: typeof leg1) => [l.venue, l.symbol, l.openSide, l.notionalRatio, l.dividendUsd];
  return JSON.stringify([path, exDate, cutoffUtcMs, leg(leg1), leg(leg2), binanceDividendUsd, ...(event.crossTerms ? [event.crossTerms] : [])]);
}

export function normalizeVenueSymbol(venue: ExDivVenue, raw: string, label: string): string {
  const trimmed = raw.trim();
  if (venue === 'binance') {
    const upper = trimmed.toUpperCase();
    const sym = upper.endsWith('USDT') ? upper : `${upper}USDT`;
    if (!BN_SYMBOL_RE.test(sym)) throw new ContractError(400, 'invalid_symbol', `${label} 合约格式无效：${raw}`);
    return sym;
  }
  const bare = trimmed.replace(/^xyz:/i, '').toUpperCase();
  const sym = `xyz:${bare}`;
  if (!HL_XYZ_SYMBOL_RE.test(sym)) throw new ContractError(400, 'invalid_symbol', `${label} Hyperliquid xyz 合约格式无效：${raw}`);
  return sym;
}

export function parseEventInput(
  raw: unknown,
  nowMs: number = Date.now(),
  exempt: ReadonlySet<string> = BINANCE_VERIFIED_EXEMPT_ETFS,
): ExDivEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_event', '事件参数须为对象');
  }
  const body = raw as Partial<ExDivEventInput>;
  const terms = body.crossTerms;
  if (terms !== undefined && (!terms || typeof terms.confirmed !== 'boolean' || typeof terms.bybitExempt !== 'boolean'
    || [terms.gateS, terms.gateT].some(v => v !== undefined && (!Number.isFinite(v) || v <= 0 || v > 1000)))) {
    throw new ContractError(400, 'invalid_dividend', '请核实本期公告与 Gate 结算金额');
  }
  const path = body.path;
  if (path !== 'A' && path !== 'B' && path !== 'C') {
    throw new ContractError(400, 'invalid_path', '套利路径须为 A、B 或 C');
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) throw new ContractError(400, 'invalid_name', '事件名称须为 1–80 字符');
  const issuer = typeof body.issuer === 'string' ? body.issuer.trim().slice(0, 80) : '';
  const exDate = typeof body.exDate === 'string' ? body.exDate.trim() : '';
  parseYmd(exDate);

  const leg1Venue: ExDivVenue = path === 'C' ? 'hyperliquid-xyz' : 'binance';
  const leg2Venue: ExDivVenue = 'binance';
  if (typeof body.leg1Symbol !== 'string' || typeof body.leg2Symbol !== 'string') {
    throw new ContractError(400, 'invalid_symbol', '请填写双腿合约代码');
  }
  const leg1Symbol = normalizeVenueSymbol(leg1Venue, body.leg1Symbol, 'Leg 1');
  const leg2Symbol = normalizeVenueSymbol(leg2Venue, body.leg2Symbol, 'Leg 2');
  if (leg1Venue === leg2Venue && leg1Symbol === leg2Symbol) {
    throw new ContractError(400, 'same_symbol', '同一交易所双腿合约不能相同');
  }

  if (path === 'C' && leg1Symbol.slice(4) + 'USDT' !== leg2Symbol) {
    throw new ContractError(400, 'symbol_mismatch', '路径 C 的 xyz 与币安合约须为同一标的');
  }
  const binanceDividendUsd = body.binanceDividendUsd;
  if (binanceDividendUsd !== undefined && (path !== 'C' || !Number.isFinite(binanceDividendUsd)
    || binanceDividendUsd < 0 || binanceDividendUsd > 1000)) {
    throw new ContractError(400, 'invalid_dividend', '币安公告每股金额须为 0–1000 USD 的数字，仅适用于路径 C');
  }

  const leg1DividendUsd = body.leg1DividendUsd;
  const leg2DividendUsd = body.leg2DividendUsd === undefined ? 0 : Number(body.leg2DividendUsd);
  if (typeof leg1DividendUsd !== 'number' || !Number.isFinite(leg1DividendUsd) || leg1DividendUsd < 0 || leg1DividendUsd > 1000) {
    throw new ContractError(400, 'invalid_dividend', 'Leg 1 预计每股分红无效');
  }
  if (!Number.isFinite(leg2DividendUsd) || leg2DividendUsd < 0 || leg2DividendUsd > 1000) {
    throw new ContractError(400, 'invalid_dividend', 'Leg 2 预计每股分红无效');
  }
  if (path === 'B' && leg1DividendUsd === 0 && leg2DividendUsd === 0) {
    throw new ContractError(400, 'invalid_dividend', '至少一条腿的预计分红金额须大于 0');
  }

  const hedgeRatio = Number(body.hedgeRatio);
  if (!Number.isFinite(hedgeRatio) || hedgeRatio < 0.1 || hedgeRatio > 5) {
    throw new ContractError(400, 'invalid_ratio', '对冲名义比例须在 0.1–5 之间');
  }
  if (Number(hedgeRatio.toFixed(8)) !== hedgeRatio) {
    throw new ContractError(400, 'invalid_ratio', 'CrossEx 配比最多支持 8 位小数');
  }
  if (path === 'C' && Math.abs(hedgeRatio - 1) > 0.25) {
    throw new ContractError(400, 'invalid_ratio', '路径 C 跨所同标的套利对冲比例须接近 1（0.75–1.25）');
  }

  const cutoffUtcMs = body.cutoffUtcMs !== undefined && Number.isSafeInteger(body.cutoffUtcMs) && body.cutoffUtcMs > 0
    ? body.cutoffUtcMs
    : computeNyCutoffUtcMs(exDate);

  const exemptionStatus = inferExemptionStatus(path, leg1Symbol, leg2Symbol, exempt);
  // 只将相应日期、标的和原始下限组合识别为发行方区间，避免编辑后沿用旧上限。
  const capitalGainHighUsd = path === 'C' && exDate === '2026-12-15'
    ? leg2Symbol === 'EWYUSDT' && leg1DividendUsd === 9.08 ? 11.10
      : leg2Symbol === 'EWTUSDT' && leg1DividendUsd === 4.66 ? 5.70 : undefined
    : undefined;

  const id = typeof body.id === 'string' && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(body.id.trim())
    ? body.id.trim()
    : `evt-${path.toLowerCase()}-${leg1Symbol.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}-${exDate}`;

  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 300) : '';
  const enabled = body.enabled !== false;

  const leg2OpenSide: 'long' | 'short' = path === 'B'
    ? 'short'
    : path === 'C'
      ? 'long'
      : body.leg2OpenSide === 'short'
        ? 'short'
        : body.leg2OpenSide === undefined || body.leg2OpenSide === 'long'
          ? 'long'
          : (() => { throw new ContractError(400, 'invalid_leg2_side', '路径 A 对冲腿方向须为 long 或 short'); })();

  return {
    id,
    path,
    name,
    issuer,
    ...(terms ? { crossTerms: { confirmed: terms.confirmed, bybitExempt: terms.bybitExempt,
      gateS: terms.gateS, gateT: terms.gateT } } : {}),
    exDate,
    cutoffUtcMs,
    ...(binanceDividendUsd !== undefined ? { binanceDividendUsd } : {}),
    ...(capitalGainHighUsd !== undefined ? { capitalGainHighUsd } : {}),
    leg1: {
      venue: leg1Venue,
      symbol: leg1Symbol,
      openSide: 'short',
      dividendUsd: leg1DividendUsd,
      notionalRatio: 1,
    },
    leg2: {
      venue: leg2Venue,
      symbol: leg2Symbol,
      openSide: leg2OpenSide,
      dividendUsd: path === 'B' ? leg2DividendUsd : 0,
      notionalRatio: hedgeRatio,
    },
    exemptionStatus,
    notes,
    builtin: false,
    enabled,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

/**
 * 内置种子除息机会（2026 年 12 月经发行方公告与 Binance/HL 合约目录核实的数据）。
 * 注：所有预估每股分红均可由用户在页面中按发行方最新正式公告随时更新，严禁盲信第三方日历站。
 */
export function buildSeedEvents(nowMs: number = Date.now()): ExDivEvent[] {
  const make = (input: ExDivEventInput & { id: string }): ExDivEvent => ({
    ...parseEventInput(input, nowMs),
    builtin: true,
  });
  return [
    // Path B — 站内双空零 Delta（优先展示：无跨所保证金割裂，零资金费摩擦）
    make({
      id: 'seed-b-soxs-soxl-2026-12-29',
      path: 'B',
      name: 'SOXS + SOXL 双向做空（半导体 3x）',
      issuer: 'Direxion 季度分红',
      exDate: '2026-12-29',
      leg1Symbol: 'SOXSUSDT',
      leg1DividendUsd: 0.436,
      leg2Symbol: 'SOXLUSDT',
      leg2DividendUsd: 0.093,
      hedgeRatio: 1,
      notes: '双方均在默认豁免名单内；2026 Q3 实派 SOXS $0.436 / SOXL $0.093（SOXS 于 2026 年 3 月 1:20、7 月 1:10 合股后现价约 $52）。请于 12/28 核对 Direxion 最终公告每股分红。',
    }),
    make({
      id: 'seed-b-sqqq-tqqq-2026-12-23',
      path: 'B',
      name: 'SQQQ + TQQQ 双向做空（纳指 3x）',
      issuer: 'ProShares 季度分红',
      exDate: '2026-12-23',
      leg1Symbol: 'SQQQUSDT',
      leg1DividendUsd: 0.473,
      leg2Symbol: 'TQQQUSDT',
      leg2DividendUsd: 0.156,
      hedgeRatio: 1,
      notes: '双方均在默认豁免名单内；2026 Q3 实派 SQQQ $0.4734 / TQQQ $0.1560。请于 12/22 核对 ProShares 公告分红。',
    }),
    make({
      id: 'seed-b-tmf-tbt-tmf-2026-12-29',
      path: 'B',
      name: 'TMF + TBT 双向做空（TMF 除息日）',
      issuer: 'Direxion 季度分红',
      exDate: '2026-12-29',
      leg1Symbol: 'TMFUSDT',
      leg1DividendUsd: 0.351,
      leg2Symbol: 'TBTUSDT',
      leg2DividendUsd: 0,
      hedgeRatio: 1.5,
      notes: 'TMF 为 3x 做多 20Y 美债（2026 Q3 实派 $0.3506），TBT 为 2x 做空，按 1:1.5 名义配比近似零 Delta；双方均在默认豁免名单内。',
    }),
    make({
      id: 'seed-b-tbt-tmf-tbt-2026-12-23',
      path: 'B',
      name: 'TBT + TMF 双向做空（TBT 除息日）',
      issuer: 'ProShares 季度分红',
      exDate: '2026-12-23',
      leg1Symbol: 'TBTUSDT',
      leg1DividendUsd: 0.227,
      leg2Symbol: 'TMFUSDT',
      leg2DividendUsd: 0,
      hedgeRatio: 0.67,
      notes: 'ProShares TBT 除息日独立建仓（2026 Q3 实派 $0.2265）；TBT(2x) 对 TMF(3x) 名义配比约 1:0.67。',
    }),
    make({
      id: 'seed-b-nvd-nvdl-2026-12-29',
      path: 'B',
      name: 'NVD + NVDL 双向做空（NVDA 2x 年度高息观察）',
      issuer: 'GraniteShares 年度分红',
      exDate: '2026-12-29',
      leg1Symbol: 'NVDUSDT',
      leg1DividendUsd: 0.25,
      leg2Symbol: 'NVDLUSDT',
      leg2DividendUsd: 0,
      hedgeRatio: 1,
      notes: 'NVDUSDT 于 2026-12-08 上线，不在默认豁免名单；NVDL 2024/2025 分红均为 $0；NVD 2025-12 实派 $0.8456（年配且波动大），此处暂按 $0.25 保守占位并默认停用，待 GraniteShares 公告及豁免核实后再启用。',
      enabled: false,
    }),
    // Path C — 跨所 1:1（做空 Hyperliquid xyz: + 做多 Binance 常规 1x ETF）
    make({
      id: 'seed-c-urnm-2026-12-17',
      path: 'C',
      name: 'URNM 跨所除息（HL 空 + BN 多，铀矿 ETF）',
      issuer: 'Sprott 年度分红',
      exDate: '2026-12-17',
      leg1Symbol: 'xyz:URNM',
      leg1DividendUsd: 0,
      leg2Symbol: 'URNMUSDT',
      hedgeRatio: 1,
      notes: 'Sprott 2026-10-31 年末估算中，普通股息、短期和长期资本利得均为 $0。待正式公告及币安核对。HL 深度较薄。',
    }),
    make({
      id: 'seed-c-ewz-2026-12-15',
      path: 'C',
      name: 'EWZ 跨所除息（HL 空 + BN 多，巴西 ETF）',
      issuer: 'iShares 半年度分红',
      exDate: '2026-12-15',
      leg1Symbol: 'xyz:EWZ',
      leg1DividendUsd: 1.03,
      leg2Symbol: 'EWZUSDT',
      hedgeRatio: 1,
      notes: 'iShares 巴西 ETF 半年度分红（2025-12 常规分红实派 $1.03）；建仓前重点核对 HL xyz:EWZ 盘口深度与基差。',
    }),
    make({
      id: 'seed-c-ewy-2026-12-15',
      path: 'C',
      name: 'EWY 跨所除息（HL 空 + BN 多，韩国 ETF）',
      issuer: 'iShares 年度分红',
      exDate: '2026-12-15',
      leg1Symbol: 'xyz:EWY',
      leg1DividendUsd: 9.08,
      leg2Symbol: 'EWYUSDT',
      hedgeRatio: 1,
      notes: 'iShares 2026-11-10 预计每股资本利得 $9.08–11.10，不含普通股息。币安特殊资金费另按币安公告核对。',
    }),
    make({
      id: 'seed-c-ewj-2026-12-15',
      path: 'C',
      name: 'EWJ 跨所除息（HL 空 + BN 多，日本 ETF）',
      issuer: 'iShares 半年度分红',
      exDate: '2026-12-15',
      leg1Symbol: 'xyz:EWJ',
      leg1DividendUsd: 1.15,
      leg2Symbol: 'EWJUSDT',
      hedgeRatio: 1,
      notes: 'iShares 日本 ETF 12 月半年度分红（2026-06 实派 $0.50、2025-12 含年终资本利得 $3.06，此处按保守常规估算 $1.15，公告后请更新）。',
    }),
    make({
      id: 'seed-c-ewt-2026-12-15',
      path: 'C',
      name: 'EWT 跨所除息（HL 空 + BN 多，台湾 ETF）',
      issuer: 'iShares 年度分红',
      exDate: '2026-12-15',
      leg1Symbol: 'xyz:EWT',
      leg1DividendUsd: 4.66,
      leg2Symbol: 'EWTUSDT',
      hedgeRatio: 1,
      notes: 'iShares 2026-11-10 预计每股资本利得 $4.66–5.70，不含普通股息。币安特殊资金费另按币安公告核对。',
    }),
    make({
      id: 'seed-c-xle-2026-12-21',
      path: 'C',
      name: 'XLE 跨所除息（HL 空 + BN 多，能源 ETF）',
      issuer: 'State Street SPDR 季度分红',
      exDate: '2026-12-21',
      leg1Symbol: 'xyz:XLE',
      leg1DividendUsd: 0.4,
      leg2Symbol: 'XLEUSDT',
      hedgeRatio: 1,
      notes: 'SPDR 能源板块 ETF 季度分红（2026-09 约 $0.38），需核对双边手续费与基差后是否达门槛。',
    }),
    // Path A — 豁免杠杆 ETF 做空 + 正股永续 1:k 对冲
    make({
      id: 'seed-a-koru-ewy-2026-12-29',
      path: 'A',
      name: 'KORU 做空 + EWY 做多 1:3（韩国 3x 实物穿透观察）',
      issuer: 'Direxion 季度/年末分红',
      exDate: '2026-12-29',
      leg1Symbol: 'KORUUSDT',
      leg1DividendUsd: 0,
      leg2Symbol: 'EWYUSDT',
      hedgeRatio: 3,
      notes: 'KORU 约 55% 实物持有 EWY（12/14 锁定 2,832,553 股 × $16.081677 ≈ $4,555 万）；页面顶部「KORU 实物穿透监控」持续跟踪 Direxion 每日 KORU.csv 份额稀释与保守估算。请于 12/28 盘后核对 Direxion 正式公告后再录入每股分红。',
    }),
    make({
      id: 'seed-a-tsll-tsla-2026-12-29',
      path: 'A',
      name: 'TSLL 做空 + TSLA 做多（特斯拉 2x）',
      issuer: 'Direxion 季度分红',
      exDate: '2026-12-29',
      leg1Symbol: 'TSLLUSDT',
      leg1DividendUsd: 0,
      leg2Symbol: 'TSLAUSDT',
      hedgeRatio: 2,
      notes: 'Direxion 2026 Q3 实派 $0.07077，仅作历史参考。待核对本期公告后填写每股分红。',
    }),
    make({
      id: 'seed-a-bito-btc-2026-12-23',
      path: 'A',
      name: 'BITO 做空 + BTC 做多（比特币期货 ETF）',
      issuer: 'ProShares 年末分配窗口',
      exDate: '2026-12-23',
      leg1Symbol: 'BITOUSDT',
      leg1DividendUsd: 0,
      leg2Symbol: 'BTCUSDT',
      hedgeRatio: 1,
      notes: '12/23 为 ProShares 年末第二个分配窗口，12/01 实派 $0.031943。需核对本期是否分配及期货跟踪偏差。',
    }),
    make({
      id: 'seed-a-tza-iwm-2026-12-29',
      path: 'A',
      name: 'TZA 做空 + IWM 做空对冲（罗素 3x 反向）',
      issuer: 'Direxion 季度分红',
      exDate: '2026-12-29',
      leg1Symbol: 'TZAUSDT',
      leg1DividendUsd: 0.473,
      leg2Symbol: 'IWMUSDT',
      leg2OpenSide: 'short',
      hedgeRatio: 3,
      notes: 'TZA 在默认豁免名单内（2026 Q3 实派 $0.4733）；TZA 为反向 3x ETF，做空 TZA 等价于做多 3x IWM，因此对冲腿做空 3x IWMUSDT 实现零 Delta 对冲。',
    }),
    make({
      id: 'seed-a-muu-mu-template',
      path: 'A',
      name: 'MUU 做空 + MU 做多 1:2（Direxion 2x 案例模板）',
      issuer: 'Direxion 季度分红',
      exDate: '2026-12-10',
      leg1Symbol: 'MUUUSDT',
      leg1DividendUsd: 0.4586,
      leg2Symbol: 'MUUSDT',
      hedgeRatio: 2,
      notes: '12/10 实证案例模板（冬令时 08:00 UTC+8 资金费 -80.09 bp 在 09:00 切价前扣除）；供下季度分红前克隆修改日期与分红金额使用。',
      enabled: false,
    }),
  ];
}
