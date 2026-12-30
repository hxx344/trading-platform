import { canRoundScaled, groupPositiveInt } from '../shared/fast-format.ts';
// Formatting and wording of the asset pages, copied from project_aggregation modules/asset/app (0014655): money, stamp,
// badge, the fx labels, the history sources and the account detail notes from dashboard.tsx; the summary, monthly hint
// and axis labels from asset-trend.tsx; items() from daily-changes.tsx; the evidence and audit lines from
// cash-flows-panel.tsx. Kept free of the DOM so the server-side tests can import it.
import { knownAssetValue } from '../../../src/asset/asset-values.ts';
import type { Asset, Balance, FxStatus, Period } from '../../../src/asset/types.ts';
import type { DailyChange } from '../../../src/asset/daily-changes.ts';
import type { CashFlowEvidence, CashFlowRecord } from '../../../src/asset/cash-flows.ts';
import { MIN_MONTHLY_SPAN_DAYS, formatReturnRate, type MonthlyPerformance } from '../../../src/asset/performance-metrics.ts';
import { EXCHANGE_NAMES, isExchangeMode, type AssetHistoryView, type AssetPeriodView, type TrendPoint } from '../../../src/asset/views.ts';

/** The command that fills asset.sqlite outside the page's import; README describes the arguments. */
export const IMPORT_COMMAND = 'node src/asset/import.ts --from <工作台数据目录>/modules/asset/ledger.sqlite --owner <工作台用户名> --data-dir <本服务数据目录>';

const moneyFormats = new Map<number, Intl.NumberFormat>();
const zhMoneyFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const tickFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const fallbackStampFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const fallbackFullStampFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const fallbackDayTickFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
});

const POW10 = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000] as const;
const SHANGHAI_MODERN_MIN_MS = Date.UTC(1992, 0, 1);
const SHANGHAI_MODERN_MAX_MS = Date.UTC(2100, 0, 1);
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatFastFixedEnUs(n: number, d: number): string | null {
  if (!Number.isFinite(n) || !Number.isInteger(d) || d < 0 || d > 6) return null;
  const abs = Math.abs(n);
  if (abs >= 1e12) return null;
  const scale = POW10[d]!;
  const scaled = abs * scale;
  if (!canRoundScaled(scaled)) return null;
  const rounded = Math.round(scaled);
  const sign = n < 0 && rounded > 0 ? '-' : '';
  if (d === 0) return `${sign}${groupPositiveInt(rounded)}`;
  const whole = Math.trunc(rounded / scale);
  const frac = rounded - whole * scale;
  const fracStr = d === 2 ? pad2(frac) : String(frac).padStart(d, '0');
  return `${sign}${groupPositiveInt(whole)}.${fracStr}`;
}

function shanghaiCivilParts(ms: number): { year: number; month: number; day: number; hour: number; minute: number } | null {
  if (!Number.isFinite(ms) || ms < SHANGHAI_MODERN_MIN_MS || ms >= SHANGHAI_MODERN_MAX_MS) return null;
  const totalMinutes = Math.floor((ms + SHANGHAI_OFFSET_MS) / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const minOfDay = totalMinutes - days * 1_440;
  const hour = Math.trunc(minOfDay / 60);
  const minute = minOfDay - hour * 60;
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc((doe - Math.trunc(doe / 1_460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const day = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  return { year, month, day, hour, minute };
}

function parseIsoFast(s: string): number {
  const len = s.length;
  if (
    len < 20 || len > 30
    || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45
    || s.charCodeAt(10) !== 84 || s.charCodeAt(13) !== 58
    || s.charCodeAt(16) !== 58 || s.charCodeAt(len - 1) !== 90
  ) {
    return Date.parse(s);
  }
  const y0 = s.charCodeAt(0) - 48, y1 = s.charCodeAt(1) - 48, y2 = s.charCodeAt(2) - 48, y3 = s.charCodeAt(3) - 48;
  const m0 = s.charCodeAt(5) - 48, m1 = s.charCodeAt(6) - 48;
  const d0 = s.charCodeAt(8) - 48, d1 = s.charCodeAt(9) - 48;
  const h0 = s.charCodeAt(11) - 48, h1 = s.charCodeAt(12) - 48;
  const n0 = s.charCodeAt(14) - 48, n1 = s.charCodeAt(15) - 48;
  const s0 = s.charCodeAt(17) - 48, s1 = s.charCodeAt(18) - 48;
  if (
    (y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1 | h0 | h1 | n0 | n1 | s0 | s1) < 0
    || y0 > 9 || y1 > 9 || y2 > 9 || y3 > 9 || m0 > 9 || m1 > 9
    || d0 > 9 || d1 > 9 || h0 > 9 || h1 > 9 || n0 > 9 || n1 > 9 || s0 > 9 || s1 > 9
  ) {
    return Date.parse(s);
  }
  const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  const month = m0 * 10 + m1;
  const day = d0 * 10 + d1;
  const hour = h0 * 10 + h1;
  const minute = n0 * 10 + n1;
  const second = s0 * 10 + s1;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return Date.parse(s);
  if (day > 28) {
    const maxDay = month === 2
      ? ((year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28)
      : (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
    if (day > maxDay) return Date.parse(s);
  }
  let msFrac = 0;
  if (len > 20) {
    if (s.charCodeAt(19) !== 46) return Date.parse(s);
    const fracLen = len - 21;
    if (fracLen < 1 || fracLen > 9) return Date.parse(s);
    for (let i = 20; i < len - 1; i++) {
      const fd = s.charCodeAt(i) - 48;
      if (fd < 0 || fd > 9) return Date.parse(s);
      if (i < 23) msFrac = msFrac * 10 + fd;
    }
    if (fracLen === 1) msFrac *= 100;
    else if (fracLen === 2) msFrac *= 10;
  }
  const yAdj = month <= 2 ? year - 1 : year;
  const era = Math.floor(yAdj / 400);
  const yoe = yAdj - era * 400;
  const doy = Math.trunc((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const days = era * 146_097 + doe - 719_468;
  return days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1_000 + msFrac;
}

export function money(n: number, d = 2): string {
  const fast = formatFastFixedEnUs(n, d);
  if (fast !== null) return fast;
  let format = moneyFormats.get(d);
  if (!format) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
    moneyFormats.set(d, format);
  }
  return format.format(n);
}
/** asset-trend.tsx, daily-changes.tsx and withdrawals-panel.tsx format with zh-CN; null is an unknown value. */
export const zhMoney = (n: number | null): string => {
  if (n === null) return '—';
  const fast = formatFastFixedEnUs(n, 2);
  return fast !== null ? fast : zhMoneyFormat.format(n);
};
export const signed = (n: number): string => (n > 0 ? '+' : '') + zhMoney(n);
export function stamp(s: string | null | undefined): string {
  if (!s) return '尚未同步';
  const ms = parseIsoFast(s);
  if (!Number.isFinite(ms)) return '—';
  const parts = shanghaiCivilParts(ms);
  return parts ? `${pad2(parts.month)}/${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}` : fallbackStampFormat.format(new Date(ms));
}
/** The import time with its year: an imported ledger may be read long after. */
export function fullStamp(s: string | null | undefined): string {
  if (!s) return '—';
  const ms = parseIsoFast(s);
  if (!Number.isFinite(ms)) return '—';
  const parts = shanghaiCivilParts(ms);
  return parts
    ? `${parts.year}/${pad2(parts.month)}/${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`
    : fallbackFullStampFormat.format(new Date(ms));
}
export function dayTick(time: number): string {
  if (!Number.isFinite(time)) return '—';
  const parts = shanghaiCivilParts(time);
  return parts ? `${pad2(parts.month)}/${pad2(parts.day)}` : fallbackDayTickFormat.format(new Date(time));
}
export const amountTick = (value: number): string => Math.abs(value) >= 1000 ? tickFormat.format(value / 1000) + 'k' : String(value);

/** Use whole USD labels when rounding to 0.1k would merge or move a tick. */
export function trendTickFormat(ticks: readonly number[]): (value: number) => string {
  return ticks.some(n => Math.abs(n) >= 1000 && n % 100 !== 0) ? String : amountTick;
}

/** EVM wallets are read every 30 minutes, one due wallet at a time, so their row is older than the others' between reads. */
export const EVM_STALE_MS = 45 * 60_000;
export const ASSET_SYNC_STALE_MS = 300_000;

export function isTimestampStale(iso: string | null | undefined, now: number, maxAgeMs: number): boolean {
  if (!iso || !Number.isFinite(now)) return true;
  const parsed = parseIsoFast(iso);
  return !Number.isFinite(parsed) || now - parsed > maxAgeMs;
}

export function evmWalletSyncState(
  wallet: { value: number | null; error?: string | null; lastSync?: string | null; summaryOnly?: boolean },
  keyConfigured: boolean,
  now: number,
  staleAfterMs = EVM_STALE_MS,
): string {
  const unknown = wallet.value === null;
  if (!keyConfigured) return '已断开 · ' + (unknown ? '估值缺失' : '保留旧值');
  if (unknown) return '待估值';
  if (wallet.error) return '读取失败 · 保留旧值';
  if (isTimestampStale(wallet.lastSync, now, staleAfterMs)) return '数据已过期 · 保留旧值';
  return wallet.summaryOnly ? '已同步 · 按链汇总' : '已同步';
}

export function badge(a: Asset, now: number): string {
  if (a.mode !== 'manual' && a.status.includes('同步') && !a.error && isTimestampStale(a.updatedAt, now, a.mode === 'evm-wallet' ? EVM_STALE_MS : ASSET_SYNC_STALE_MS)) return '数据已过期 · 保留旧值';
  if (a.mode === 'market' && !a.error && isTimestampStale(a.updatedAt, now, 900_000)) return '行情已过期 · 保留旧值';
  return a.status;
}
export const statusTone = (a: Asset, label: string): string => a.mode === 'manual' ? '' : a.error || label.includes('旧值') || label.includes('待') ? 'amber' : 'live';
/** Rows the current table greys out: a failed read or a value kept from an earlier one. */
export const staleRow = (a: Asset, label: string): boolean => !!a.error || label.includes('旧值');

export function quantityText(a: Asset, current: boolean): string {
  if (current && isExchangeMode(a.mode)) return a.mode === 'binance' ? '钱包资产估值' : a.mode === 'okx' || a.mode === 'gate' ? '账户资产估值' : a.mode === 'hyperliquid' || a.mode === 'rh-lighter' || a.mode === 'dex-spread' ? '账户总值' : a.mode === 'evm-wallet' ? '地址总值' : '账户权益';
  return a.quantity === null ? '—' : money(a.quantity, a.quantity % 1 ? 4 : 0);
}
export const priceText = (a: Asset, current: boolean): string => current && isExchangeMode(a.mode) ? '—' : a.price === null ? '—' : money(a.price, a.price < 1 ? 6 : 2);

export type FxView = { stale: boolean; source: string; state: string; when: string };
export function fxView(status: FxStatus, now: number): FxView {
  const stale = !!status.error || isTimestampStale(status.fetchedAt, now, ASSET_SYNC_STALE_MS);
  const source = status.source === 'manual' ? '手动备用' : status.source === 'saved' ? '原表 / 已保存值' : status.source === 'Frankfurter' ? 'Frankfurter / ECB（日度参考）' : 'Coinbase';
  const state = status.error ? '更新失败 · 保留旧值' : stale ? '待更新' : status.source === 'manual' ? '临时手动' : '自动更新';
  return { stale, source, state, when: status.rateDate ? '报价日期 ' + status.rateDate : '获取时间 ' + stamp(status.fetchedAt) };
}

/** An empty list is meaningful only for the exact selected period of this ledger. */
export function periodDetail(generation: string, id: string, reply: AssetPeriodView): Asset[] | 'changed' | 'unimported' {
  if (!reply.imported) return 'unimported';
  if (!generation || reply.generation !== generation || reply.id !== id) return 'changed';
  return reply.rows;
}

export function periodSource(p: Period): string {
  return p.archived ? '导入前示例记录' : p.future ? '原表预填' : p.id.startsWith('daily-') ? (p.missingValues ? '当日快照 · 部分估值' : p.partial ? '当日快照 · 含旧值' : '当日最后更新') : '原表 ' + p.id + (p.missingValues ? ' · 部分估值' : '');
}
export const periodKind = (p: Period): string => p.archived ? '导入前示例记录' : p.future ? '原表预填记录' : p.id.startsWith('daily-') ? '当日最近一次已保存数据' : '原表 ' + p.id;
export const periodFxTitle = (p: Period): string => p.fxStatus ? (p.fxStatus.source === 'Frankfurter' ? 'Frankfurter / ECB · 报价日 ' + p.fxStatus.rateDate : p.fxStatus.source + ' · ' + stamp(p.fxStatus.fetchedAt)) : '原记录汇率';

type Mode = Asset['mode'];
const wallet = (mode: Mode) => mode === 'hyperliquid' || mode === 'rh-lighter' || mode === 'dex-spread' || mode === 'evm-wallet';
export const detailTitle = (mode: Mode): string => mode === 'binance' ? '钱包资产明细' : mode === 'okx' || mode === 'gate' ? '账户资产估值明细' : wallet(mode) ? '账户总值明细' : '账户明细';
export const detailSubtitle = (a: Asset): string => (a.mode === 'variational' || a.mode === 'gate' || a.mode === 'bitget' || a.mode === 'hyperliquid' || a.mode === 'dex-spread' || a.mode === 'evm-wallet' ? '估值时间 ' : a.mode === 'rh-lighter' ? '获取时间 ' : '最近同步 ') + stamp(a.updatedAt) + ' · '
  + (a.mode === 'binance' ? '钱包资产估值 / USD' : a.mode === 'okx' || a.mode === 'gate' ? '账户资产估值 / USD' : wallet(a.mode) ? '账户总值 / USD' : '美元净权益');
export const detailHeads = (mode: Mode): [string, string] => [
  mode === 'binance' || mode === 'okx' || mode === 'gate' ? '账户 / 估值单位' : '账户 / 币种',
  mode === 'binance' ? '折合余额 / USDT' : mode === 'gate' ? '折合金额' : mode === 'okx' ? '折合金额 / USD' : mode === 'variational' ? '净权益 / USDC' : '数量',
];
/** One balance line: wallet notes carry no coin, and wallet tokens without a price are listed unvalued. */
export function detailLine(mode: Mode, b: Balance): { coin: string | null; quantity: string; value: string } {
  const note = wallet(mode) && b.coin === '—', unvalued = wallet(mode) && !note && b.price === 0 && b.quantity !== 0;
  return { coin: note ? null : b.coin, quantity: note ? '—' : money(b.quantity, 6), value: note ? '—' : unvalued ? '未估值' : money(b.value) };
}
const DETAIL_NOTES: Partial<Record<Mode, string>> = {
  'rh-lighter': '总额为该 L1 地址下全部账户的 total_asset_value 之和（抵押 USDG 加未实现盈亏，保证金资产按交易所折扣计入），USDG 按 1:1 计为美元，未单独读取 USDG/USD 报价。现货代币余额、挂单锁定和公共池份额不在该值内，只列数量、显示未估值，不计入总额。获取时间为读取请求的发起时间；同一地址的资产与持仓共用一次读取，最多缓存 30 秒。',
  hyperliquid: '总额采用 Hyperliquid 官方账户总值（覆盖现货、全部永续 DEX（含 io / xyz 等市场及未实现盈亏）、金库存款与质押 HYPE），按 USDC/USD 汇率换算美元。分项仅供核对，不再相加：统一账户与组合保证金模式下永续与现货共用余额，只列现货余额；其他模式分列各 DEX 永续权益与现货余额。非 USDC 代币按 Hyperliquid 现货中价折算，无报价的显示未估值；分项读取失败时只更新总额并标注。估值时间取账户值时间与汇率时间中较早者。',
  variational: '按 Omni 返回的 USDC 净权益与 USDC/USD 报价换算美元估值。净权益已包含未实现盈亏，不再累加保证金、盈亏或持仓名义价值；资产来源未提供时刻；估值时间取账户获取时间与汇率时间中较早者。',
  gate: '总额采用 Gate 返回的账户总资产 USDT 估值，再按 USDT/USD 汇率换算；分项显示原币种折合金额与美元价值，不代表实际持币量，旧记录以行内币种为准。范围以接口返回为准，不额外累加余额、保证金或未实现盈亏，不自动汇总子账户。Gate 数据最多缓存 1 分钟；估值时间取账户获取时间与汇率时间中较早者，汇率未提供源时间时采用获取时间。',
  bitget: '统一账户（UTA）总额采用 Bitget 统一账户美元净权益（含现货、杠杆、合约与未实现盈亏）加上资金账户美元估值；经典账户按各子账户折合 USDT 估值汇总并按 USDT/USD 汇率换算美元。币种与子账户分项仅供核对，不重复累加保证金或持仓名义价值；估值时间取账户响应时间与汇率时间中较早者。',
  okx: '总额直接采用 OKX 返回的账户总资产美元估值；分项是各账户的折合金额，不代表实际 USD 持仓，分项与总额可能存在舍入差异。不额外累加保证金、未实现盈亏或持仓名义价值，不自动汇总子账户。',
  binance: '按 Binance 返回的各钱包折合 USDT 余额汇总，再按 USDT/USD 汇率换算；折合余额不是实际 USDT 持仓。不额外累加现货、合约或持仓名义价值，未实现盈亏是否包含以接口返回为准。',
  'dex-spread': '汇总 DEX 价差模块中录入的场所账户（Lighter 主网、Lighter RH 与 Entropy），并自动去重剔除已在「交易所连接」中连接的重复账户（Hyperliquid 同主账户地址、Lighter RH 同 L1 地址或其名下子账户）。Lighter 主网与 Entropy 按 USDC/USD 汇率换算美元，Lighter RH 以 USDG 按 1:1 计为美元；现货代币、挂单锁定与公共池份额仅作参考不计入总额。账户凭据请在「DEX 价差」页管理。',
  'evm-wallet': '汇总「交易所连接」中添加的 EVM 地址在 Ethereum、Base、Arbitrum 与 BNB Chain 上的钱包代币和 DeFi 协议仓位（存款、质押、锁仓、待领奖励、投资），借款按负数扣减，美元估值取自 Zerion；Zerion 没有可靠价格的代币只列数量、显示未估值，不计入总额。另计入「Cap YT」模块中各地址 Pendle YT-stcUSD 已累计、尚未到账的 $CAP 奖励（按 CAP 现价估值，每次同步更新）。每个地址约 30 分钟读取一次，估值时间取最早一个地址的读取时间；每个地址最多列出估值最大的 200 项，其余合并为一行。明细受限时改用 Zerion 按链汇总的美元净值，不混用旧代币明细。',
};
export const detailNote = (mode: Mode): string => DETAIL_NOTES[mode] ?? '账户合计采用交易所净权益。币种行仅供核对，不将保证金和持仓名义价值再次计入。';

export type ChangeLine = { key: string; label: string; change: number; detail: string };
export type ChangeItem = ChangeLine & { sub: ChangeLine[] };
export function dailyItems(day: DailyChange): ChangeItem[] {
  return [
    ...day.sources.map(source => ({ key: 'row:' + source.id, label: source.project + (source.kind ? ' · ' + source.kind : ''), change: source.change,
      detail: source.previous === null && source.current === null ? '估值缺失' : `${zhMoney(source.previous)} → ${zhMoney(source.current)}`,
      sub: source.details.map(detail => ({ key: detail.label, label: detail.label, change: detail.change, detail: `${zhMoney(detail.previous)} → ${zhMoney(detail.current)}` })) })),
    ...(day.withdrawnChange ? [{ key: 'withdrawn', label: '出金（加回）', change: day.withdrawnChange, detail: '累计出金变化', sub: [] }] : []),
    ...(day.unattributed ? [{ key: 'unattributed', label: day.partial ? '未归因变化' : '原表合计差异', change: day.unattributed, detail: day.partial ? '部分数据无法归因，包含已知金额范围变化' : '原表总额与行估值之和的差额变化', sub: [] }] : []),
  ].sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
}

/** The trend panel's headline: the change between the first and last point, unless either misses values. */
export function trendSummary(trend: readonly TrendPoint[]): { first: TrendPoint | undefined; last: TrendPoint | undefined; change: number | null; incomplete: string } {
  const first = trend[0], last = trend.at(-1);
  const change = first && last && !first.missingValues && !last.missingValues ? last.adjusted - first.adjusted : null;
  const incomplete = [first && { label: '起点', point: first }, last !== first && last && { label: '终点', point: last }]
    .flatMap(item => item && item.point.missingValues ? [`${item.label} ${item.point.date} 有 ${item.point.missingValues} 项估值缺失`] : []).join('，');
  return { first, last, change, incomplete };
}

const DAY_MS = 86_400_000;

/** Days per chart point: weekly past half a year, every 3 days past two months, otherwise daily. */
export const trendStepDays = (spanDays: number): number => spanDays > 180 ? 7 : spanDays > 60 ? 3 : 1;

/**
 * Thins the curve for drawing only, so the dense daily snapshots match the sparse imported columns. Buckets of
 * trendStepDays end at the newest snapshot; each keeps its newest complete snapshot (its newest one if none is
 * complete), and the first snapshot stays. The kept points are real snapshots, so a step from a deposit is not smeared.
 */
export function trendPlotPoints(trend: readonly TrendPoint[]): TrendPoint[] {
  const first = trend[0], last = trend.at(-1);
  if (!first || !last) return [];
  const step = trendStepDays((last.time - first.time) / DAY_MS) * DAY_MS;
  if (step === DAY_MS) return [...trend];
  const kept = new Map<number, TrendPoint>();
  for (const point of trend) {
    const bucket = Math.floor((last.time - point.time) / step), held = kept.get(bucket);
    if (!held || !point.missingValues || held.missingValues) kept.set(bucket, point);
  }
  const points = [...kept.values()];
  return points[0] === first ? points : [first, ...points];
}

export type DailyBar = { time: number; date: string; previousDate: string; gapDays: number; /** Change since the previous snapshot; null when either valuation is incomplete. */ change: number | null; /** The drawn value: the change of one single day only. */ bar: number | null };

/**
 * One row per snapshot after the first, for the bars under the trend: adjusted assets minus the previous snapshot's.
 * Only a change between neighbouring days with both valuations complete is a day's result and gets a bar; a change
 * over a longer gap is kept for the tooltip, never spread over the missing days.
 */
export function dailyProfitBars(trend: readonly TrendPoint[]): DailyBar[] {
  return trend.slice(1).map((point, index) => {
    const previous = trend[index], gapDays = Math.round((point.time - previous.time) / DAY_MS);
    const change = point.missingValues || previous.missingValues ? null : point.adjusted - previous.adjusted;
    return { time: point.time, date: point.date, previousDate: previous.date, gapDays, change, bar: gapDays === 1 ? change : null };
  });
}

/** Trim the ends only. Count calendar slots between comparable days without expanding sparse history. */
export function dailyBarWindow(bars: readonly DailyBar[]) {
  const firstIndex = bars.findIndex(row => row.bar !== null);
  if (firstIndex < 0) return null;
  const rows = bars.slice(firstIndex, bars.findLastIndex(row => row.bar !== null) + 1);
  const first = rows[0], last = rows.at(-1)!;
  const gaps: { from: number; to: number }[] = [];
  let missing = 0, next = first.time, high = first, low = first;
  for (const row of rows) {
    if (row.bar === null) continue;
    if (row.time > next) {
      gaps.push({ from: next, to: row.time });
      missing += (row.time - next) / DAY_MS;
    }
    if (row.bar > high.bar!) high = row;
    if (row.bar < low.bar!) low = row;
    next = row.time + DAY_MS;
  }
  return { first, last, rows, gaps, missing, high, low };
}

export function monthlyHint(month: MonthlyPerformance | null): string {
  return !month ? '本月还没有快照'
    : month.snapshotCount < 2 || month.daysSpan < MIN_MONTHLY_SPAN_DAYS ? `需要两个不同日期，首末快照间隔至少 ${MIN_MONTHLY_SPAN_DAYS} 天`
    : month.returnRate === null ? '首末快照估值须完整，起始调整后资产须大于 0，变化率需为有效数值'
    : `当月 ${formatReturnRate(month.returnRate)} · ${month.startDate} — ${month.endDate} · ${month.daysSpan} 天`;
}

export const CASH_FLOW_PAGE = 20;
export const evidenceStatus = (row: CashFlowEvidence): string => row.status === 'paired' ? '已配对，净贡献 0' : row.status === 'pending' ? '待配对' : `外部资金流 USD ${row.usdValue ?? '未知'}`;
export const auditLine = (item: CashFlowRecord): string => `v${item.revision} · ${item.recordedAt} · ${item.date} · ${item.account} · ${item.amount} ${item.currency} · ${item.kind} · ${item.transferId ?? '无配对编号'} · USD 汇率 ${item.usdRate ?? '未知'} / ${item.rateAt ?? '无时间'} · ${item.reference} · ${item.reason}${item.void ? ' · 已作废' : ''}`;

/**
 * Safely resolves the next snapshot timestamp when pressing ArrowLeft/ArrowRight from a hatched gap or half-day bar
 * padding in AssetTrend. Returns null when currentTime already matches an exact snapshot (handled natively by SvgPlot).
 */
export function stepAssetTrendTime(
  trend: readonly { readonly time: number }[],
  currentTime: number,
  key: 'ArrowLeft' | 'ArrowRight',
): number | null {
  if (trend.length === 0 || !Number.isFinite(currentTime)) return null;
  let lo = 0;
  let hi = trend.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (trend[mid]!.time < currentTime) lo = mid + 1;
    else hi = mid;
  }
  if (lo < trend.length && trend[lo]!.time === currentTime) return null;
  if (key === 'ArrowLeft') {
    const idx = lo > 0 ? lo - 1 : 0;
    return trend[idx]!.time;
  }
  const idx = lo < trend.length ? lo : trend.length - 1;
  return trend[idx]!.time;
}

export type CompositionHolding = { name: string; value: number; count: number; asset?: Asset };
export type CompositionResult = { holdings: CompositionHolding[]; total: number; missing: number; stale: number; negative: number };
export type CompositionTile = CompositionHolding & { x: number; y: number; width: number; height: number; share: string };

/**
 * Computes portfolio composition from top-level ledger rows only (never summing exchange balance details).
 * Withdrawals are excluded; positive values form the percentage denominator; missing, stale and negative
 * rows are tallied separately so callers never fabricate complete shares or drop negative liabilities.
 */
export function assetComposition(assets: readonly Asset[], now: number): CompositionResult {
  let missing = 0, stale = 0, negative = 0, total = 0;
  const holdings: CompositionHolding[] = [];
  for (const asset of assets) {
    const project = asset.project.trim();
    if (project === '出金') continue;
    const value = knownAssetValue(asset);
    if (value === null) { missing++; continue; }
    if (staleRow(asset, badge(asset, now))) stale++;
    if (value <= 0) { negative += value; continue; }
    const name = isExchangeMode(asset.mode) && project.toLowerCase() === asset.mode ? EXCHANGE_NAMES[asset.mode] : project;
    holdings.push({ name, asset, value, count: 1 });
    total += value;
  }
  holdings.sort((a, b) => b.value - a.value);
  if (holdings.length > 4) {
    const other = holdings.splice(3);
    holdings.push({ name: '其他', count: other.length, value: other.reduce((sum, row) => sum + row.value, 0) });
  }
  return { holdings, total, missing, stale, negative };
}

/**
 * Slices the first project on the left, then divides the remaining area from the top.
 * A narrow remainder stays stacked. The list supplies full names and shares for small tiles.
 */
export function compositionTiles(holdings: readonly CompositionHolding[], total: number): CompositionTile[] {
  let x = 0, y = 0;
  return holdings.map((row, index) => {
    const remaining = holdings.slice(index).reduce((sum, item) => sum + item.value, 0);
    const fraction = row.value / remaining;
    const vertical = index === 0 || (index === 2 && 360 - x > 180 - y);
    const width = (360 - x) * (vertical ? fraction : 1);
    const height = (180 - y) * (vertical ? 1 : fraction);
    const percent = row.value / total * 100;
    const share = percent < 0.1 ? '<0.1%' : percent.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%';
    const tile = { ...row, x, y, width, height, share };
    if (vertical) x += width;
    else y += height;
    return tile;
  });
}

export function compositionScopeLabel(negative: number): string {
  return negative < 0 ? '仅正估值' : '实际持有';
}

export function compositionWarning({ missing, stale, negative }: Pick<CompositionResult, 'missing' | 'stale' | 'negative'>): string | null {
  if (!missing && !stale && negative >= 0) return null;
  return [
    missing ? `部分估值，缺失 ${missing} 项` : '',
    stale ? `${stale} 项沿用旧值` : '',
    negative < 0 ? `负值合计 $${money(negative)}，已计入实际持有，未计入占比` : '',
  ].filter(Boolean).join(' · ');
}

export const ASSET_RANGES = [7, 30, 90, 'all'] as const;
export type AssetRange = typeof ASSET_RANGES[number];

/** Use the server's Beijing day. Include the opening day so seven daily changes have eight endpoints. */
export function selectedTrend(history: AssetHistoryView | null, range: AssetRange): TrendPoint[] {
  if (!history?.imported) return [];
  if (range === 'all') return history.trend;
  const start = Date.parse(history.today + 'T00:00:00+08:00') - range * DAY_MS;
  return history.trend.filter(point => point.time >= start);
}

export interface AssetRangeChangeView {
  label: string;
  valid: boolean;
  change: number | null;
  rate: number | null;
  rateText: string;
  subText: string;
  incomplete: string;
}

/** Computes the range change KPI headline without fabricating a return rate on non-positive starts or incomplete endpoints. */
export function assetRangeChange(trend: readonly TrendPoint[], range: AssetRange): AssetRangeChangeView {
  const { first, last, change, incomplete } = trendSummary(trend);
  const valid = Boolean(first && last && first !== last && change !== null);
  const rate = valid && first!.adjusted > 0 ? change! / first!.adjusted : null;
  return {
    label: (range === 'all' ? '全期间' : '近 ' + range + ' 天') + '表内变化',
    valid,
    change: valid ? change : null,
    rate,
    rateText: formatReturnRate(rate),
    subText: valid ? '$ ' + signed(change!) + (rate === null ? ' · 起始资产非正' : '') : incomplete || '需两日完整快照',
    incomplete,
  };
}
