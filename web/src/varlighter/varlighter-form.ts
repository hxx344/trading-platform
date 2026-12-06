// DEX 价差页（docs/varlighter.md 第 10 节、docs/dexspread.md 第 7 节）不依赖 DOM 的部分：读数格式、总览排序、参数表单到请求的转换、
// 配对键与场所名、手动配对的表单、走势图的行数据。由 web/test/varlighter-form.test.mjs 覆盖。
import type { KeyVenue } from '../../../src/dex/keys.ts';
import type { AccountFunding, AccountTrade, AccountVenue } from '../../../src/varlighter/accounts.ts';
import type { LiveExecSettings, LiveLimits, LiveOrderRole, LivePosition, LiveSettings } from '../../../src/varlighter/live.ts';
import type { AssetKind, Combo, CustomPair, Regime, VarPriceSource, VenueId } from '../../../src/varlighter/model.ts';
import type { AutoParams, Direction, GlobalParams, SymbolParams } from '../../../src/varlighter/strategy.ts';
import type { ScalpExit, ScalpFillClock, ScalpHow, ScalpParams, ScalpPreset, ScalpPresetId } from '../../../src/varlighter/scalp.ts';
import type { AccountsView, LiveBreakdownRow, LiveCandidate, LiveOutcomeCounts, LivePositionMark, LiveView, PairModeResult, PairStrategyMode, RecordLegMode, RecordRetentionPreview, RecordSettings, RecordSymbolView, RecordVenue, RecordingView, Settings, StateRow, StateView, SymbolPoint, VenueAccountView, VenuePositionView } from '../../../src/varlighter/views.ts';
import type { VarLighterTab } from '../route-parse.ts';

export type { PairModeResult, PairStrategyMode, RecordSettings, RecordVenue };

export const VARLIGHTER_BASE = '/api/varlighter';
/** 触发 Hyperliquid 代理核验的写接口前端请求超时（高于后端 20s 与 IPC 25s）。 */
export const VARLIGHTER_AGENT_CHECK_TIMEOUT_MS = 30_000;
export const VAR_QUOTE_LABELS: Record<VarPriceSource, string> = { token: '按量询价', '0': '公开一档', '1k': '公开 1 千美元档', '100k': '公开 10 万美元档', interpolated: '公开深度插值', mixed: '公开买卖盘分别取价' };
export type { VarLighterTab };
export const VARLIGHTER_TABS: readonly { id: VarLighterTab; label: string }[] = [
  { id: 'overview', label: '价差总览' }, { id: 'arb', label: '自适应套利' }, { id: 'scalp', label: '单边剥头皮' }, { id: 'detail', label: '标的详情' }, { id: 'accounts', label: '账户资产' }, { id: 'ready', label: '实盘准备' }, { id: 'lead', label: '领先测速' }, { id: 'order-bench', label: '下单测速' },
];
/** 详情页地址里的是配对键「场所:代码|场所:代码[@乘数]」：冒号、竖线与 @ 在地址片段里合法，保留原样便于阅读。 */
export const varLighterHref = (tab: VarLighterTab, key?: string | null): string =>
  tab === 'overview' ? '#/varlighter' : tab === 'detail' ? `#/varlighter/detail${key ? `/${encodeURIComponent(key).replace(/%3A/g, ':').replace(/%7C/g, '|').replace(/%40/g, '@')}` : ''}` : `#/varlighter/${tab}`;
/** 场所（与 src/varlighter/model.ts 的 VENUE_IDS、VENUE_NAMES、VENUE_SHORT 一致；页面不引入后端模块的值）。 */
export const VENUE_OPTIONS: readonly { id: VenueId; label: string; short: string }[] = [
  { id: 'var', label: 'Var', short: 'Var' }, { id: 'rh', label: 'Lighter RH', short: 'RH' }, { id: 'lighter', label: 'Lighter', short: '主网' }, { id: 'entropy', label: 'Entropy', short: 'Entropy' }, { id: 'xyz', label: 'XYZ', short: 'XYZ' },
];
export const venueShort = (venue: VenueId | 'entropy_scalp' | 'binance'): string =>
  venue === 'entropy_scalp'
    ? 'Entropy 剥头皮'
    : venue === 'binance'
      ? 'Binance 美股永续'
      : VENUE_OPTIONS.find(item => item.id === venue)?.short ?? venue;
export const venueLabel = (venue: VenueId): string => VENUE_OPTIONS.find(item => item.id === venue)?.label ?? venue;
/** 自动配对的场所组合（与 model.ts 的 COMBOS 同序）。 */
export const COMBO_OPTIONS: readonly Combo[] = ['var|rh', 'var|lighter', 'var|entropy', 'rh|lighter', 'rh|entropy', 'lighter|entropy', 'xyz|entropy', 'lighter|xyz'];
export const comboLabel = (combo: Combo): string => { const [a, b] = combo.split('|') as [VenueId, VenueId]; return `${venueLabel(a)} ↔ ${venueLabel(b)}`; };
export const comboShort = (combo: Combo): string => { const [a, b] = combo.split('|') as [VenueId, VenueId]; return `${venueShort(a)}↔${venueShort(b)}`; };
const LEG = /^(var|rh|lighter|entropy|xyz):([A-Za-z0-9._-]{1,24})$/;
/** 配对键拆成两腿：用于成交、持仓等只带配对键的记录；认不出时 a、b 为 null。 */
export function pairLabel(key: string): { symbol: string; a: VenueId | null; b: VenueId | null; short: string; ratio: number } {
  const [body = '', ratioText] = key.split('@');
  const [left, right] = body.split('|');
  const a = left ? LEG.exec(left) : null, b = right ? LEG.exec(right) : null;
  if (!a || !b) return { symbol: key, a: null, b: null, short: '', ratio: 1 };
  const ratio = ratioText ? Number(ratioText) : 1;
  const symbol = `${a[2] === b[2] ? a[2] : `${a[2]} / ${b[2]}`}${ratio !== 1 ? ` ×${ratioText}` : ''}`;
  return { symbol, a: a[1] as VenueId, b: b[1] as VenueId, short: `${venueShort(a[1] as VenueId)}↔${venueShort(b[1] as VenueId)}`, ratio };
}
/** 状态里的字节数（解码后的文本）折成每天的量，便于判断流量。 */
export function bytesPerDay(bytes: number, since: number | null, now: number): string {
  if (since === null || now - since < 60_000) return '—';
  const perDay = bytes / ((now - since) / 86_400_000);
  return perDay >= 1e9 ? `${(perDay / 1e9).toFixed(2)} GB/天` : `${(perDay / 1e6).toFixed(0)} MB/天`;
}

export const REGIME_LABELS: Record<Regime, string> = { rth: '美股盘中', ext: '盘前盘后', overnight: '美股夜盘', weekend: '周末', weekday: '工作日', all: '全天' };
export const ALL_REGIMES: readonly Regime[] = ['rth', 'ext', 'overnight', 'weekend', 'weekday', 'all'];
export const DIRECTION_LABELS: Record<Direction, string> = { a_rich: '卖 A · 买 B', a_cheap: '买 A · 卖 B' };
export const ALL_DIRECTIONS: readonly Direction[] = ['a_rich', 'a_cheap'];
/** 带场所名的方向：卖 Var · 买 RH。 */
export const directionLabel = (direction: Direction, a: VenueId | null, b: VenueId | null): string =>
  a && b ? direction === 'a_rich' ? `卖 ${venueShort(a)} · 买 ${venueShort(b)}` : `买 ${venueShort(a)} · 卖 ${venueShort(b)}` : DIRECTION_LABELS[direction];
/** 表格里的简写：B 腿总是反向，只写 A 一侧。 */
export const directionShort = (direction: Direction, a: VenueId | null): string => `${direction === 'a_rich' ? '卖' : '买'} ${a ? venueShort(a) : 'A'}`;
export const REASON_LABELS: Record<string, string> = {
  revert: '回归平仓', stop: '止损', timeout: '超时平仓', manual: '手动平仓', signal: '策略平仓', not_filled: '未开成', single_leg: '单腿', dismissed: '已人工处理',
  // v0.112.0 以前的实盘持仓跟随的模拟持仓不在了时的平仓原因，只出现在旧记录里。
  paper_gone: '模拟持仓不在了',
};
/** 平仓原因的中文名，不认识的照原样显示。 */
export const reasonLabel = (reason: string | null | undefined): string => reason ? REASON_LABELS[reason] ?? reason : '—';
/** 实盘持仓的阶段（总览与失联列表用）。 */
export const LIVE_STATE_LABELS: Record<string, string> = { opening: '开仓中', open: '持有', closing: '平仓中', stuck: '待处理', closed: '已结束' };
export const IDENTITY_LABELS: Record<string, string> = { verified: '已核对', review: '待确认', mismatch: '规格不同' };

// ---- 读数 ----
const finite = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);
/** 基点，带正负号。 */
export const bps = (value: number | null | undefined, digits = 1): string => finite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(digits)}` : '—';
export const plain = (value: number | null | undefined, digits = 1): string => finite(value) ? value.toFixed(digits) : '—';
export const usd = (value: number | null | undefined, digits = 2): string => {
  if (!finite(value)) return '—';
  const text = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${value < 0 ? '−' : ''}$${text}`;
};
export const signedUsd = (value: number | null | undefined, digits = 2): string => finite(value) ? `${value > 0 ? '+' : ''}${usd(value, digits)}` : '—';
export const percent = (value: number | null | undefined, digits = 0): string => finite(value) ? `${(value * 100).toFixed(digits)}%` : '—';
/** 价格保留 6 位有效数字。 */
export const price = (value: number | null | undefined): string => finite(value) ? Number(value.toPrecision(6)).toString() : '—';
export function duration(ms: number | null | undefined): string {
  if (!finite(ms) || ms < 0) return '—';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (hours < 48) return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  return `${(minutes / 1440).toFixed(1)} 天`;
}
export function age(at: number | null | undefined, now: number): string {
  if (!finite(at)) return '—';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 90) return `${seconds} 秒前`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86_400)} 天前`;
}
/** 两腿资金费（都已是每小时小数，Var 的年化在后端折过）折成年化百分比。 */
export function fundingAnnual(aHourly: number | null, bHourly: number | null): { a: string; b: string } {
  const annual = (value: number | null) => finite(value) ? `${(value * 24 * 365 * 100).toFixed(1)}%` : '—';
  return { a: annual(aHourly), b: annual(bHourly) };
}
export const tone = (value: number | null | undefined): 'up' | 'down' | '' => !finite(value) || value === 0 ? '' : value > 0 ? 'up' : 'down';

// ---- 总览 ----
export function parseState(raw: unknown): StateView {
  const value = raw as StateView | null;
  if (!value || typeof value !== 'object' || !Array.isArray(value.rows) || !value.sources || !value.settings) throw new Error('应答格式不对');
  if (value.rows.every(row => row.directions !== undefined)) return value;
  return { ...value, rows: value.rows.map(row => row.directions !== undefined ? row
    : { ...row, directions: value.settings.symbols?.[row.key]?.directions ?? ALL_DIRECTIONS }) };
}

export const RECORD_VENUE_OPTIONS: readonly { id: RecordVenue; label: string }[] = [
  { id: 'var', label: 'Var' },
  { id: 'lighter', label: 'Lighter 主网' },
  { id: 'rh', label: 'Lighter RH' },
  { id: 'entropy', label: 'Entropy' },
  { id: 'xyz', label: 'XYZ' },
  { id: 'binance', label: 'Binance 参考腿' },
  { id: 'arcus', label: 'Arcus 参考腿' },
];
export function recordingToggleBody(change: { enabled?: boolean; venue?: { id: RecordVenue; on: boolean }; symbol?: { id: string; on: boolean } }): { enabled?: boolean; venues?: Partial<Record<RecordVenue, boolean>>; symbols?: Record<string, boolean> } {
  return {
    ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
    ...(change.venue !== undefined ? { venues: { [change.venue.id]: change.venue.on } } : {}),
    ...(change.symbol !== undefined ? { symbols: { [change.symbol.id]: change.symbol.on } } : {}),
  };
}

/** 录制保留天数的上下界（docs/dexspread.md 第 30.9 节），同 src/varlighter/tick-store.ts；服务在 policy 里给出时以服务为准。 */
export const RECORD_RETENTION_MIN_DAYS = 1;
export const RECORD_RETENTION_MAX_DAYS = 30;
const RECORD_DAY_MS = 86_400_000;
export function recordRetentionInput(raw: string, current: number, min = RECORD_RETENTION_MIN_DAYS, max = RECORD_RETENTION_MAX_DAYS): { ok: true; days: number; shortens: boolean } | { ok: false; error: string } {
  const text = raw.trim();
  const days = /^\d{1,3}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(days) || days < min || days > max) return { ok: false, error: `保留天数须为 ${min}–${max} 的整数` };
  if (days === current) return { ok: false, error: `保留期已是 ${days} 天` };
  return { ok: true, days, shortens: days < current };
}
/** 保存保留期的请求体。缩短时 confirm 是预览应答里的 confirm，原样带回。 */
export function recordingRetentionBody(days: number, confirm?: { from: number; to: number } | null): { retentionDays: number; retentionConfirm?: { from: number; to: number } } {
  return { retentionDays: days, ...(confirm ? { retentionConfirm: { from: confirm.from, to: confirm.to } } : {}) };
}
/** 缩短保留期前的影响说明，一项一行。time 把毫秒时刻格式化成页面上的时间。 */
export function retentionPreviewLines(preview: RecordRetentionPreview, time: (at: number) => string): string[] {
  const n = (value: number) => value.toLocaleString('zh-CN');
  if (!preview.shortens) return [`当前保留期已是 ${preview.fromDays} 天，改为 ${preview.toDays} 天不会删除数据；请关闭后重新填写。`];
  const lines = [`保留期从 ${preview.fromDays} 天改为 ${preview.toDays} 天：${time(preview.cutoffAt)} 之前的逐笔、信号与参考腿映射会在写入端下一次维护时删除，删除后无法恢复。`];
  if (!preview.database) lines.push('录制库还没有建出来，没有可删除的数据。');
  else if (!preview.range) lines.push('库里没有早于这个时刻的数据，本次不会删除任何行。');
  else {
    lines.push(`将删除 ${time(preview.range.from)} 至 ${time(preview.range.to)} 的数据，涉及 ${n(preview.legs.affected)} / ${n(preview.legs.total)} 条腿。`);
    lines.push(`逐笔${preview.ticks.capped ? '至少' : '约'} ${n(preview.ticks.rows)} 行，信号${preview.signals.capped ? '至少' : ''} ${n(preview.signals.rows)} 条（按预览时刻计；数到上限即停，所以超过上限时只给下限）。`);
  }
  lines.push(`能释放多少空间不估算：删除后的空页留在库内供新数据复用，库文件不会变小${preview.bytes !== null ? `；当前在用 ${formatDbBytes(preview.bytes, 'iec')}` : ''}。`);
  return lines;
}
/**
 * 已保存的保留期在写入端是否生效：applied 已按它清理过一次；pending 写入端还没按它维护（线程未起、刚保存）；
 * stopped 总开关关着，不清理也不写；down 总开关开着但写入端没在运行；unknown 写入端是旧版，不报实际值。
 */
export function retentionApplied(record: Pick<RecordingView, 'on' | 'settings' | 'storage'>, days: number): 'applied' | 'pending' | 'stopped' | 'down' | 'unknown' {
  if (record.settings?.enabled === false) return 'stopped';
  if (record.on === false) return 'down';
  const storage = record.storage;
  if (!storage) return 'pending';
  if (storage.retentionMs === undefined) return 'unknown';
  return storage.retentionMs === days * RECORD_DAY_MS ? 'applied' : 'pending';
}

/** 录制币种名单（docs/dexspread.md 第 50 节）：代码格式与上限同 src/varlighter/recorder.ts，大小写按场所目录原样。 */
export const RECORD_SYMBOLS_MAX = 200;
const RECORD_SYMBOL_RE = /^[A-Za-z0-9._-]{1,24}$/;
export function recordSymbolInput(raw: string, listed: readonly string[]): { ok: true; symbol: string } | { ok: false; error: string } {
  const symbol = raw.trim();
  if (!symbol) return { ok: false, error: '请填写币种代码' };
  if (!RECORD_SYMBOL_RE.test(symbol)) return { ok: false, error: '币种代码只能含字母、数字、点、下划线与连字符，最长 24 个字符' };
  if (listed.includes(symbol)) return { ok: false, error: `${symbol} 已在录制名单里` };
  if (listed.length >= RECORD_SYMBOLS_MAX) return { ok: false, error: `录制名单最多 ${RECORD_SYMBOLS_MAX} 个币种` };
  return { ok: true, symbol };
}
/** 配对表里出现过、还没加入名单的代码，按字母排序，供勾选加入。 */
export function recordCandidates(rows: readonly { a: { symbol: string }; b: { symbol: string } }[], listed: readonly string[]): string[] {
  const found = new Set<string>();
  for (const row of rows) for (const leg of [row.a, row.b]) if (RECORD_SYMBOL_RE.test(leg.symbol) && !listed.includes(leg.symbol)) found.add(leg.symbol);
  return [...found].sort();
}
const RECORD_MODE_TEXT: Record<RecordLegMode, string> = { tick: '逐笔', stats: '全市场行情（滞后数秒）', poll: '60 秒轮询', idle: '行情未连接', off: '场所已关' };
/** 一个币种在各场所怎么录。全市场行情是 Lighter 盘口名额用完后的低精度方式：约每秒一批，买卖价比盘口晚 0.3 到 9 秒。 */
export function recordSymbolLegs(row: RecordSymbolView): { text: string; tone: 'info' | 'warn' | '' }[] {
  if (!row.legs.length) return [{ text: '没有场所上架或目录未取到', tone: 'warn' }];
  return row.legs.map(leg => ({
    text: `${venueShort(leg.venue)} ${RECORD_MODE_TEXT[leg.mode] ?? leg.mode}`,
    tone: leg.mode === 'tick' || leg.mode === 'poll' ? 'info' : leg.mode === 'stats' ? 'warn' : '',
  }));
}

type RecordingBadge = { text: string; tone: 'info' | 'warn' | 'bad' | '' };
/** 每分钟报告一次，连续两个周期没有新报告或时钟回拨后，显示上次读数。 */
export function recordingReportFresh(at: number | null | undefined, now: number, interval: number | undefined): boolean {
  return finite(at) && finite(interval) && interval > 0 && now >= at && now - at < 2 * interval;
}
/** on 是录制已启用。是否成功落库要看批次应答，线程退出或存储保护时 on 仍可为真。 */
export function recordingStatus(record: RecordingView, fresh: boolean, now: number): RecordingBadge {
  if (!fresh) return { text: '状态待更新', tone: 'warn' };
  if (record.error) return { text: record.on === false ? '未能启动' : '录制异常', tone: 'bad' };
  if (record.settings?.enabled === false) return record.on === true ? { text: '正在停写', tone: 'warn' } : { text: '已关闭', tone: '' };
  if (record.on === false) return { text: '未启用', tone: '' };
  const storage = record.storage;
  if (storage?.error) return { text: '上次存储维护失败', tone: 'bad' };
  if (storage && !recordingReportFresh(storage.checkedAt, now, record.policy?.maintenanceMs)) return { text: '维护读数待更新', tone: 'warn' };
  if (storage?.full === true) return { text: '存储保护已停写', tone: 'bad' };
  if (storage === undefined && record.full === true) return { text: '上次批次回报停写', tone: 'warn' };
  if (record.on !== true || record.error !== null) return { text: '状态未上报', tone: '' };
  if (record.legs === 0) {
    const venues = record.settings?.venues;
    if (venues && !venues.var && !venues.lighter && !venues.rh && !venues.entropy && !venues.xyz) {
      return venues.binance || venues.arcus ? { text: '已启用 · 仅录参考腿', tone: 'info' } : { text: '已启用 · 全部场所已关', tone: 'warn' };
    }
    const symbols = record.settings?.symbols;
    if (symbols === undefined) return { text: '已启用 · 等待配对', tone: '' };
    return symbols.length ? { text: '已启用 · 名单币种暂无可录场所', tone: 'warn' } : { text: '已启用 · 未选币种', tone: '' };
  }
  if (record.lastWriteAt === null) return { text: '已启用 · 等待首次写入', tone: '' };
  return { text: '已启用', tone: 'info' };
}

export function refRecordingConnection(ref: RecordingView['binance'], fresh: boolean, now: number, interval: number | undefined, enabled = true): RecordingBadge {
  if (!enabled) return { text: '已关闭', tone: '' };
  if (!ref) return { text: '未收到工作线程报告', tone: '' };
  if (!fresh) return { text: '连接待更新', tone: 'warn' };
  if (ref.reportedAt !== undefined && !recordingReportFresh(ref.reportedAt, now, interval)) return { text: '参考腿报告已过期', tone: 'warn' };
  if (ref.connected === true) return ref.reportedAt === undefined ? { text: '上次报告已连接', tone: '' } : { text: '行情已连接', tone: 'info' };
  if (ref.connected !== false) return { text: '连接状态未上报', tone: '' };
  if (ref.reportedAt === undefined) return { text: '上次报告未连接', tone: '' };
  return ref.pairs === 0 && !ref.error ? { text: '等待配对', tone: '' } : { text: '行情未连接', tone: 'warn' };
}
export const binanceRecordingConnection = refRecordingConnection;

type SignalRow = Pick<StateRow, 'rich' | 'cheap' | 'entryBps' | 'entryBpsRich' | 'entryBpsCheap' | 'arb' | 'arbReady' | 'directions'>;
/** 只比较允许开仓的方向。若两侧同时过线，与策略 decide 一样优先卖 A；自适应套利未就绪时不计入机会。 */
export function signal(row: SignalRow): { direction: Direction; deviation: number; entry: number; gap: number } | null {
  if (row.arb && row.arbReady === false) return null;
  const allowed = row.directions === undefined ? ALL_DIRECTIONS : row.directions;
  if (!Array.isArray(allowed)) return null;
  const richEntry = finite(row.entryBpsRich) ? row.entryBpsRich : row.entryBps;
  const cheapEntry = finite(row.entryBpsCheap) ? row.entryBpsCheap : row.entryBps;
  const rich = allowed.includes('a_rich') && finite(row.rich) && finite(richEntry)
    ? { direction: 'a_rich' as const, deviation: row.rich, entry: richEntry, gap: row.rich - richEntry }
    : null;
  const cheap = allowed.includes('a_cheap') && finite(row.cheap) && finite(cheapEntry)
    ? { direction: 'a_cheap' as const, deviation: row.cheap, entry: cheapEntry, gap: row.cheap - cheapEntry }
    : null;
  if (rich && (rich.gap >= 0 || !cheap || rich.gap >= cheap.gap)) return rich;
  return cheap;
}

export type SortKey = 'symbol' | 'mid' | 'z' | 'gap' | 'cost' | 'samples' | 'kind';

// ---- 总览的简洁视图 ----
export type OverviewMode = 'simple' | 'full';
export const OVERVIEW_MODE_KEY = 'trading-platform:varlighter:overview-mode';
export const OVERVIEW_MODES: readonly { id: OverviewMode; label: string; hint: string }[] = [
  { id: 'simple', label: '简洁', hint: '只看价差、距开仓、方向与成本' }, { id: 'full', label: '完整', hint: '加上基线、偏离 σ、可成交价差、资金费与样本数' },
];
/** 浏览器里存的视图；没存过或认不出时用简洁视图。 */
export const readOverviewMode = (raw: string | null): OverviewMode => raw === 'full' ? 'full' : 'simple';
/** 简洁视图表头上有的排序列。 */
export const SIMPLE_SORT_KEYS: readonly SortKey[] = ['symbol', 'mid', 'gap', 'cost'];
/** 离开仓线的进度：ratio 是偏离占开仓线的比例（0 到 1，反向偏离记 0），short 是还差的基点数。 */
export function entryProgress(row: SignalRow): { direction: Direction; deviation: number; entry: number; ratio: number; short: number; reached: boolean } | null {
  const hit = signal(row);
  if (!hit) return null;
  const reached = hit.gap >= 0;
  const ratio = reached ? 1 : hit.entry > 0 ? Math.min(1, Math.max(0, hit.deviation / hit.entry)) : 0;
  return { direction: hit.direction, deviation: hit.deviation, entry: hit.entry, ratio, short: Math.max(0, -hit.gap), reached };
}
/** 方向拆成卖出与买入的场所：A 偏贵时卖 A 买 B，反之买 A 卖 B。 */
export const directionSides = (direction: Direction, a: VenueId, b: VenueId): { sell: VenueId; buy: VenueId } => direction === 'a_rich' ? { sell: a, buy: b } : { sell: b, buy: a };
/** 「为什么没开仓」的一行小字：tone 决定颜色（bad 是到了入场线却被挡），title 是悬停时的全文（含最近一次没开成）。 */
export type GateNote = { tone: 'bad' | 'warn' | 'ok' | 'dim'; text: string; title: string };
/** 已启用、无持仓的配对现在为什么没开仓；旧服务没有 gate、或有持仓与未启用的配对（gate 为 null）时为 null。 */
export function gateNote(row: Pick<StateRow, 'gate' | 'sampleAt'>, now: number | null): GateNote | null {
  const gate = row.gate;
  if (now === null || !gate || (gate.reached && sampleStale(row, now))) return null;
  const last = gate.last ? `最近一次没开成：${age(gate.last.at, now)}，${gate.last.reason}` : null;
  let main: { tone: GateNote['tone']; text: string; title: string } | null = null;
  if (gate.blocker) {
    const text = `未开仓：${gate.blocker}`;
    // 不用处理的拦截（策略本来就会等，或用户自己的设置）不用警示色；没有这个标记时按要处理的显示。
    main = gate.attention === false ? { tone: 'dim', text, title: gate.reached ? `已到入场线，${text}` : text }
      : gate.reached ? { tone: 'bad', text, title: `已到入场线，${text}` } : { tone: 'warn', text, title: text };
  } else if (gate.reached) {
    const text = `已到入场线${finite(gate.expectedNetBps) ? `，预期净利 ${bps(gate.expectedNetBps)} 基点` : ''}，等待确认或下单`;
    main = { tone: 'ok', text, title: text };
  }
  if (!main) return last ? { tone: 'dim', text: last, title: last } : null;
  return { tone: main.tone, text: main.text, title: last ? `${main.title}\n${last}` : main.title };
}
/** 样本超过这么久的行不算机会、不高亮，也不计入「到线被挡」：最后一个样本到过线不代表现在还在线上。 */
export const STALE_SAMPLE_MS = 5 * 60_000;
export const sampleStale = (row: Pick<StateRow, 'sampleAt'>, now: number | null): boolean => now === null || row.sampleAt === null || now - row.sampleAt > STALE_SAMPLE_MS;
/** 到了入场线却被要处理的原因挡住的配对数（样本过期的、不用处理的拦截不计）；没有一行带 gate（旧服务）时为 null，页面不显示。 */
export const blockedAtEntry = (rows: readonly Pick<StateRow, 'gate' | 'sampleAt'>[], now: number | null): number | null =>
  now !== null && rows.some(row => row.gate !== undefined) ? rows.filter(row => row.gate?.reached && row.gate.blocker && row.gate.attention !== false && !sampleStale(row, now)).length : null;
/** 基线为 null 时的说明：后台还在预热，或同时段样本不足。 */
export const baselineMissing = (row: Pick<StateRow, 'baselineWarming'>, simple: boolean): string =>
  row.baselineWarming ? '基线预热中' : simple ? '平时水平统计中' : '样本不足';
/**
 * 总览成本列：total 是显示的数（买卖价差 + 往返手续费；手续费未知或旧服务没给时只有买卖价差），
 * parts 把两项分开写。买卖价差是两腿盘口的往返成本（买 A 价差 − 卖 A 价差），按一档估算时标「估算」。
 */
export function costBreakdown(row: Pick<StateRow, 'cost' | 'feeCost' | 'totalCost' | 'estimated'>): { total: number | null; parts: string; warn: boolean } {
  const spread = finite(row.cost) ? `买卖价差 ${plain(row.cost)}${row.estimated ? '（估算）' : ''}` : null;
  const fee = finite(row.feeCost) ? `手续费 ${plain(row.feeCost)}` : null;
  const total = row.totalCost ?? row.cost;
  if (row.feeCost === undefined) return { total, parts: spread ? `${spread} · 未计手续费` : '缺盘口', warn: false };
  if (!fee) return { total, parts: spread ? `${spread} · 手续费未知` : '缺盘口与手续费', warn: true };
  return { total, parts: spread ? `${spread} + ${fee}` : `缺盘口 · ${fee}`, warn: false };
}/** 排序：缺数的行总在最后；同值按标的代码。 */
export function sortRows(rows: readonly StateRow[], key: SortKey, descending: boolean, now: number | null): StateRow[] {
  const value = (row: StateRow): number | string | null => {
    switch (key) {
      case 'symbol': return row.symbol;
      case 'kind': return row.kind;
      case 'mid': return row.mid;
      case 'z': return finite(row.z) ? Math.abs(row.z) : null;
      case 'gap': return sampleStale(row, now) ? null : signal(row)?.gap ?? null;
      case 'cost': return row.totalCost ?? row.cost;
      case 'samples': return row.samples24h;
    }
  };
  return [...rows].sort((a, b) => {
    const x = value(a), y = value(b);
    if (x === null && y === null) return a.symbol.localeCompare(b.symbol);
    if (x === null) return 1;
    if (y === null) return -1;
    const order = typeof x === 'string' ? x.localeCompare(y as string) : x - (y as number);
    return (descending ? -order : order) || a.symbol.localeCompare(b.symbol) || a.key.localeCompare(b.key);
  });
}
export function matchesQuery(row: Pick<StateRow, 'symbol' | 'name'>, query: string): boolean {
  const text = query.trim().toUpperCase();
  return !text || row.symbol.toUpperCase().includes(text) || row.name.toUpperCase().includes(text);
}
/** 总览的组合筛选：全部、某个自动组合（只含该组合的自动配对），或手动配对。 */
export type ComboFilter = Combo | 'custom' | 'all';
export const rowCombo = (row: Pick<StateRow, 'a' | 'b'>): string => `${row.a.venue}|${row.b.venue}`;
export const matchesCombo = (row: Pick<StateRow, 'a' | 'b' | 'custom'>, filter: ComboFilter): boolean =>
  filter === 'all' || (filter === 'custom' ? row.custom : !row.custom && rowCombo(row) === filter);

// ---- 参数表单 ----
type NumberField<K extends string> = { key: K; label: string; min: number; max: number; integer?: boolean; unit: string; hint?: string; /** 可留空（null） */ optional?: boolean };
export const SYMBOL_FIELDS: readonly NumberField<Exclude<keyof SymbolParams, 'enabled' | 'regimes' | 'directions'>>[] = [
  { key: 'notionalUsd', label: '每笔名义金额', min: 10, max: 100_000, unit: '美元', hint: '≤ 1000 用 1k 档报价，以上用 100k 档（需要 Lighter 完整盘口）' },
  { key: 'entryBps', label: '入场偏离', min: 0.5, max: 2000, unit: '基点', hint: '可成交价差偏离基线中位数至少这么多才开仓' },
  { key: 'exitBps', label: '出场偏离', min: -500, max: 500, unit: '基点', hint: '中间价基差回到基线 ± 这么多以内平仓；须小于入场偏离' },
  { key: 'stopBps', label: '止损', min: 1, max: 5000, unit: '基点', hint: '按可成交价算的浮亏' },
  { key: 'maxHoldMinutes', label: '最长持有', min: 1, max: 43_200, integer: true, unit: '分钟' },
  { key: 'cooldownMinutes', label: '平仓后冷却', min: 0, max: 1440, integer: true, unit: '分钟' },
];
export const GLOBAL_FIELDS: readonly NumberField<Exclude<keyof GlobalParams, 'paused'>>[] = [
  { key: 'windowHours', label: '基线窗口', min: 1, max: 720, integer: true, unit: '小时', hint: '修改后各标的基线按新窗口重建' },
  { key: 'minSamples', label: '基线最少样本', min: 10, max: 50_000, integer: true, unit: '个', hint: '同时段样本不足时改用全天基线，只展示、不开仓' },
  { key: 'slippageBps', label: '滑点', min: 0, max: 100, unit: '基点 / 每腿每次' },
  { key: 'varFeeBps', label: 'Var 手续费', min: 0, max: 100, unit: '基点', optional: true, hint: '留空按目录费率（Var 目录为 0）' },
  { key: 'rhFeeBps', label: 'Lighter RH 手续费', min: 0, max: 100, unit: '基点', optional: true, hint: '留空按目录费率' },
  { key: 'lighterFeeBps', label: 'Lighter 主网手续费', min: 0, max: 100, unit: '基点', optional: true, hint: '留空按目录费率' },
  { key: 'entropyFeeBps', label: 'Entropy 手续费', min: 0, max: 100, unit: '基点', optional: true, hint: '单边每次成交；默认 0.2（往返 0.4，含返佣估算）；留空按目录原始费率' },
  { key: 'xyzFeeBps', label: 'XYZ 手续费', min: 0, max: 100, unit: '基点', optional: true, hint: 'HIP-3 xyz 单边每次成交；留空按目录费率（growthMode 下含费率折扣）' },
  { key: 'maxQuoteAgeSec', label: '报价时效上限', min: 5, max: 600, integer: true, unit: '秒', hint: '收到时较慢一腿的报价已过去的时间，超过不开仓' },
  { key: 'minNetBps', label: '最低预期净利', min: 0, max: 500, unit: '基点', hint: '偏离 − 出场 − 半个往返买卖价差 − 滑点与手续费，低于这个数不开仓' },
  { key: 'maxOpenPositions', label: '最多持仓数', min: 1, max: 100, integer: true, unit: '笔', hint: '实盘持仓（含开仓中、平仓中）合计' },
  { key: 'maxTotalNotionalUsd', label: '名义合计上限', min: 10, max: 10_000_000, unit: '美元' },
  { key: 'dailyLossLimitUsd', label: '当日亏损上限', min: 1, max: 10_000_000, unit: '美元', hint: '按 UTC 日计实盘已平仓净盈亏' },
];

export type SymbolForm = { enabled: boolean; regimes: Regime[]; directions: Direction[] } & Record<(typeof SYMBOL_FIELDS)[number]['key'], string>;
export type GlobalForm = { paused: boolean } & Record<(typeof GLOBAL_FIELDS)[number]['key'], string>;

const text = (value: number | null) => value === null ? '' : String(value);
export function symbolForm(params: SymbolParams): SymbolForm {
  const form = { enabled: params.enabled, regimes: [...params.regimes], directions: [...params.directions] } as SymbolForm;
  for (const field of SYMBOL_FIELDS) form[field.key] = text(params[field.key]);
  return form;
}
export const LEGACY_GLOBAL_RISK_KEYS: readonly (keyof GlobalParams)[] = ['maxOpenPositions', 'maxTotalNotionalUsd', 'dailyLossLimitUsd'];
/** 服务端当前认识的全局参数字段（旧服务端不含 xyzFeeBps 时不渲染也不提交，防止 unknown-key 拒绝）。 */
export const globalFields = (params: Partial<GlobalParams>): readonly NumberField<Exclude<keyof GlobalParams, 'paused'>>[] =>
  GLOBAL_FIELDS.filter(field => field.key !== 'xyzFeeBps' || params[field.key] !== undefined);
/** 实盘准备页仅编辑基线与成本字段（持仓数/名义/当日亏损限额已收口到实盘限额，不在全局重复配置）。 */
export const globalBaseFields = (params: Partial<GlobalParams>): readonly NumberField<Exclude<keyof GlobalParams, 'paused'>>[] =>
  globalFields(params).filter(field => !LEGACY_GLOBAL_RISK_KEYS.includes(field.key));
export function globalForm(params: Partial<GlobalParams> & Pick<GlobalParams, 'paused'>): GlobalForm {
  const form = { paused: params.paused } as GlobalForm;
  for (const field of GLOBAL_FIELDS) form[field.key] = params[field.key] === undefined ? '' : text(params[field.key]!);
  return form;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
function readNumber<K extends string>(field: NumberField<K>, raw: string): Parsed<number | null> {
  const trimmed = raw.trim();
  if (field.optional && trimmed === '') return { ok: true, value: null };
  const value = trimmed === '' ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(value)) return { ok: false, error: `${field.label}须填数字` };
  if (value < field.min || value > field.max) return { ok: false, error: `${field.label}须在 ${field.min} 到 ${field.max} 之间` };
  if (field.integer && !Number.isInteger(value)) return { ok: false, error: `${field.label}须为整数` };
  return { ok: true, value };
}
/** 表单 → 标的参数（与服务端 readSymbolParams 同样的范围；服务端仍会再校验）。 */
export function symbolRequest(form: SymbolForm): Parsed<SymbolParams> {
  const out = { enabled: form.enabled, regimes: ALL_REGIMES.filter(item => form.regimes.includes(item)), directions: ALL_DIRECTIONS.filter(item => form.directions.includes(item)) } as SymbolParams;
  for (const field of SYMBOL_FIELDS) {
    const parsed = readNumber(field, form[field.key]);
    if (!parsed.ok) return parsed;
    out[field.key] = parsed.value!;
  }
  if (out.exitBps >= out.entryBps) return { ok: false, error: '出场偏离须小于入场偏离' };
  if (!out.regimes.length) return { ok: false, error: '至少选择一个时段' };
  if (!out.directions.length) return { ok: false, error: '至少选择一个方向' };
  return { ok: true, value: out };
}
export function globalRequest(
  form: GlobalForm,
  fields: readonly NumberField<Exclude<keyof GlobalParams, 'paused'>>[] = GLOBAL_FIELDS,
  base?: Partial<GlobalParams>,
): Parsed<GlobalParams> {
  const out = { paused: base?.paused ?? form.paused } as GlobalParams;
  if (base) {
    for (const key of LEGACY_GLOBAL_RISK_KEYS) {
      if (base[key] !== undefined) (out as unknown as Record<string, number | null>)[key] = base[key] as number;
    }
  }
  for (const field of fields) {
    const parsed = readNumber(field, form[field.key]);
    if (!parsed.ok) return parsed;
    (out as unknown as Record<string, number | null>)[field.key] = parsed.value;
  }
  return { ok: true, value: out };
}

/** 保存参数的请求体：总带当前版本号，服务端发现版本已变时拒绝（409），页面刷新后重填。 */
export function settingsBody(settings: Pick<Settings, 'revision'>, change: { symbol?: { symbol: string; params: SymbolParams }; global?: GlobalParams; confirmed?: string[]; combos?: Combo[]; pairs?: CustomPair[]; auto?: string[] }): Record<string, unknown> {
  const body: Record<string, unknown> = { revision: settings.revision };
  if (change.combos) body.combos = COMBO_OPTIONS.filter(combo => change.combos!.includes(combo));
  if (change.pairs) body.pairs = change.pairs;
  if (change.symbol) body.symbols = { [change.symbol.symbol]: change.symbol.params };
  if (change.global) body.global = change.global;
  if (change.confirmed) body.confirmed = [...new Set(change.confirmed)].sort();
  if (change.auto) body.auto = [...new Set(change.auto)].sort();
  return body;
}
export const toggleConfirmed = (confirmed: readonly string[], symbol: string, on: boolean): string[] =>
  on ? [...new Set([...confirmed, symbol])].sort() : confirmed.filter(item => item !== symbol);

// ---- 自动配置与统一策略模式切换 ----
/** 自动配置接管的四项（其余参数总用保存的值）。 */
export const AUTO_FIELDS: readonly (keyof AutoParams)[] = ['entryBps', 'exitBps', 'stopBps', 'maxHoldMinutes'];
export const isVarPair = (pair: { a: { venue: VenueId }; b: { venue: VenueId } }): boolean =>
  pair.a.venue === 'var' || pair.b.venue === 'var';
export const pairStrategyMode = (row: Pick<StateRow, 'enabled' | 'arb'>): PairStrategyMode =>
  row.arb ? 'adaptive' : row.enabled ? 'normal' : 'off';
export const overviewRowMatchesEnabled = (row: Pick<StateRow, 'enabled' | 'arb' | 'position'>): boolean =>
  row.enabled || row.arb === true || row.position !== null;
export const isLegacyUnlinked = (row: Pick<StateRow, 'key' | 'a' | 'b' | 'enabled' | 'arb'>, livePairs: readonly string[]): boolean =>
  !isVarPair(row) && (row.enabled || row.arb === true) && !livePairs.includes(row.key);
export function pairModeBody(
  symbol: string,
  mode: PairStrategyMode,
  options?: { confirmSpec?: boolean; auto?: boolean; revision?: number },
): Record<string, unknown> {
  return {
    symbol,
    mode,
    ...(options?.confirmSpec ? { confirmSpec: true } : {}),
    ...(options?.auto !== undefined ? { auto: options.auto } : {}),
    ...(options?.revision !== undefined ? { revision: options.revision } : {}),
  };
}
export function pairModeConfirmOptions(input: {
  label: string;
  targetMode: PairStrategyMode;
  currentMode: PairStrategyMode;
  varPair: boolean;
  identity: StateRow['identity'];
  eligible: boolean;
  liveOn: boolean;
  wasInLive?: boolean;
}): { title: string; message: string; confirmLabel: string; tone: 'danger' | 'default'; confirmSpec: boolean } | null {
  if (input.targetMode === 'off') return null;
  const needConfirmSpec = input.identity === 'review' && !input.eligible;
  const needLiveConfirm = !input.varPair && input.liveOn && (input.targetMode !== input.currentMode || input.wasInLive === false);
  if (!needConfirmSpec && !needLiveConfirm) return null;
  const modeLabel = input.targetMode === 'adaptive' ? '自适应套利' : input.varPair ? '仅采集（按普通策略跟踪）' : '普通策略';
  if (needConfirmSpec && needLiveConfirm) {
    return {
      title: '确认规格并开启实盘交易',
      message: `${input.label} 尚未确认两边合约规格，且当前「实盘总开关」已打开。继续将同时确认两边规格相同、将模式设为「${modeLabel}」并纳入实盘白名单下真实订单。请确认已在交易所官网核对过合约规格与乘数？`,
      confirmLabel: '确认规格并开启',
      tone: 'danger',
      confirmSpec: true,
    };
  }
  if (needLiveConfirm) {
    return {
      title: '确认切换实盘策略模式',
      message: `实盘总开关已打开，将 ${input.label} 设为「${modeLabel}」后会同步纳入实盘白名单并按该策略信号下真实订单。确认切换？`,
      confirmLabel: '确认切换',
      tone: 'danger',
      confirmSpec: false,
    };
  }
  return {
    title: '确认两边合约规格相同',
    message: `${input.label} 的合约规格尚未确认。请确认已在两边官网核对合约说明与乘数一致，确认后立即启用「${modeLabel}」？`,
    confirmLabel: '确认规格并启用',
    tone: 'default',
    confirmSpec: true,
  };
}
/** 详情页的自动配置开关：自动配置只认有保存参数的配对，打开时带一份空的改动，服务端沿用已保存的（没有则默认）参数，不覆盖任何字段。 */
export const autoBody = (settings: Pick<Settings, 'revision' | 'auto'>, key: string, on: boolean): Record<string, unknown> =>
  ({ revision: settings.revision, ...(on ? { symbols: { [key]: {} } } : {}), auto: toggleConfirmed(settings.auto, key, on) });
/** 推荐值填进表单：只改自动配置接管的四项。 */
export const autoFormPatch = (params: AutoParams): Partial<SymbolForm> => Object.fromEntries(AUTO_FIELDS.map(key => [key, String(params[key])]));

export const BACKTEST_HOURS: readonly number[] = [24, 72, 168, 336];
/** 回测请求：表单参数与当前全局参数一起发，服务端按这份参数重放，不改已保存的参数。 */
export function backtestBody(symbol: string, hours: number, form: SymbolForm, global: GlobalParams): Parsed<Record<string, unknown>> {
  if (!Number.isInteger(hours) || hours < 1 || hours > 336) return { ok: false, error: '回测时长须为 1 到 336 小时' };
  const params = symbolRequest({ ...form, enabled: true });
  if (!params.ok) return params;
  const { enabled: _enabled, ...rest } = params.value;
  return { ok: true, value: { symbol, hours, params: rest, global } };
}

// ---- 单边剥头皮回测（docs/dexspread.md 第 35 节）----
export const SCALP_HOURS: readonly number[] = [6, 24, 48, 72];
export const SCALP_EXIT_OPTIONS: readonly { id: ScalpExit; label: string }[] = [
  { id: 'flip', label: '反向且 Entropy 没跟上时反手' },
  { id: 'trail', label: '领先峰值回撤止盈/止损（trail）' },
  { id: 'mirror', label: '反向且 Entropy 没跟上才平' },
  { id: 'reverse', label: '领先腿反向就平' },
  { id: 'hold', label: '只按最长持有平（对照）' },
];
export const SCALP_HOW_LABELS: Record<ScalpHow, string> = { reverse: '反向平仓', flip: '反手', trail: '峰值回撤', timeout: '到最长持有', end: '期末' };
type ScalpNumber = Exclude<keyof ScalpParams, 'exit' | 'fillClock'>;
/** 撮合取价的时间轴（docs/dexspread.md 第 64 节）。 */
export const SCALP_FILL_CLOCK_OPTIONS: readonly { id: ScalpFillClock; label: string }[] = [
  { id: 'exchange', label: '交易所时间（区块时间）' },
  { id: 'local', label: '本机接收时间（旧口径）' },
];
/** 与服务端 scalpRequest 同样的范围（服务端仍会再校验）。 */
export const SCALP_FIELDS: readonly NumberField<ScalpNumber>[] = [
  { key: 'triggerBps', label: '开仓阈值', min: 0.5, max: 200, unit: '基点', hint: '领先腿在判断窗口内走了至少这么多' },
  { key: 'exitBps', label: '平仓阈值', min: 0.5, max: 200, unit: '基点', hint: '领先腿反向走了至少这么多' },
  { key: 'trailBps', label: '回撤止盈阈值', min: 0.5, max: 200, unit: '基点', hint: '持仓期间领先腿自极值逆向回撤至少这么多时平仓（仅 trail 使用）' },
  { key: 'windowMs', label: '判断窗口', min: 100, max: 10_000, integer: true, unit: '毫秒' },
  { key: 'followShare', label: '已跟上比例', min: 0, max: 1, unit: '', hint: 'Entropy 同窗口已走了阈值的这个比例就算跟上' },
  { key: 'latencyMs', label: '下单延迟', min: 0, max: 5000, integer: true, unit: '毫秒', hint: '发单到撮合，开平仓都按它；按交易所时间取价时不含应答回程' },
  { key: 'limitBps', label: '限价余量', min: 0, max: 100, unit: '基点', hint: 'IOC 限价比信号时的对价再让这么多' },
  { key: 'maxHoldSec', label: '最长持有', min: 1, max: 86_400, integer: true, unit: '秒' },
  { key: 'notionalUsd', label: '每笔名义金额', min: 1, max: 1_000_000, unit: '美元' },
  { key: 'feeBps', label: '每边手续费', min: -50, max: 50, unit: '基点', hint: '负值表示返佣超过实扣（净返佣）' },
];
export type ScalpForm = Record<ScalpNumber, string> & { exit: ScalpExit; fillClock: ScalpFillClock };
/** 格式化剥头皮回测默认费率输入，去掉 IEEE-754 浮点尾零并把 -0 归零。 */
export function formatScalpFeeInput(feeBps: number | null | undefined): string {
  if (!finite(feeBps)) return '';
  const text = feeBps.toFixed(6).replace(/\.?0+$/, '');
  return text === '-0' ? '0' : text;
}
/** 默认表单：同服务端默认值；手续费取 Entropy 腿的净费率，未知时留空要填。 */
export function scalpForm(feeBps: number | null): ScalpForm {
  return { triggerBps: '8', exitBps: '8', trailBps: '6', windowMs: '1000', followShare: '0.5', latencyMs: '700', limitBps: '2', maxHoldSec: '300', notionalUsd: '1000', feeBps: formatScalpFeeInput(feeBps), exit: 'flip', fillClock: 'exchange' };
}
/** 剥头皮的持有时间：一分钟以内按秒（多为几秒），否则同 duration。 */
export function holdText(ms: number | null | undefined): string {
  if (!finite(ms) || ms < 0) return '—';
  return ms < 60_000 ? `${ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} 秒` : duration(ms);
}
const SCALP_BACKTEST_PAIR_RE = /^binance:[A-Za-z0-9._-]{1,24}\|entropy:[A-Za-z0-9._-]{1,24}$/;
export function scalpBody(symbol: string, hours: number, form: ScalpForm): Parsed<Record<string, unknown>> {
  if (!SCALP_BACKTEST_PAIR_RE.test(symbol)) return { ok: false, error: '配对键无效（仅支持 Binance 美股永续领先 + Entropy 交易，如 binance:NVDAUSDT|entropy:NVDA）' };
  if (!SCALP_HOURS.includes(hours)) return { ok: false, error: '回测时长须为 6、24、48 或 72 小时' };
  const params: Record<string, unknown> = { exit: form.exit, fillClock: form.fillClock };
  for (const field of SCALP_FIELDS) {
    if (field.key === 'trailBps' && form.exit !== 'trail') continue;
    if (field.key === 'exitBps' && (form.exit === 'hold' || form.exit === 'trail')) continue;
    const parsed = readNumber(field, form[field.key]);
    if (!parsed.ok) return parsed;
    params[field.key] = parsed.value;
  }
  return { ok: true, value: { mode: 'scalp', symbol, hours, params } };
}

// ---- 走势图 ----
export interface ChartRow { time: number; mid: number | null; sellA: number | null; buyA: number | null; median: number | null; upper: number | null; lower: number | null }
/** 走势图的行：入场线是基线中位数 ± 入场偏离，卖 A 价差越过上线或买 A 价差跌破下线即达到开仓条件。 */
export function chartRows(points: readonly SymbolPoint[], entryBps: number): ChartRow[] {
  const rows: ChartRow[] = [];
  for (const point of points) {
    const previous = rows.at(-1);
    if (point.gapBefore && previous) rows.push({ time: (previous.time + point.t) / 2, mid: null, sellA: null, buyA: null, median: null, upper: null, lower: null });
    rows.push({ time: point.t, mid: point.mid, sellA: point.sellA, buyA: point.buyA, median: point.median,
      upper: point.median === null ? null : point.median + entryBps, lower: point.median === null ? null : point.median - entryBps });
  }
  return rows;
}
/** 纵轴范围取所有可见序列的 1–99 分位，避免单个跳点把曲线压扁。 */
export function chartRange(rows: readonly ChartRow[]): [number, number] | null {
  const values: number[] = [];
  for (const row of rows) for (const value of [row.mid, row.sellA, row.buyA, row.upper, row.lower]) if (finite(value)) values.push(value);
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const at = (q: number) => values[Math.min(values.length - 1, Math.max(0, Math.round(q * (values.length - 1))))]!;
  return values.length < 50 ? [values[0]!, values.at(-1)!] : [at(0.01), at(0.99)];
}
export const clamp = (value: number, [low, high]: readonly [number, number]): number => Math.min(high, Math.max(low, value));

// ---- 手动配对 ----
export const KIND_OPTIONS: readonly { id: AssetKind; label: string }[] = [
  { id: 'equity', label: '美股' }, { id: 'etf', label: 'ETF' }, { id: 'crypto', label: '加密' }, { id: 'metal', label: '贵金属' }, { id: 'commodity', label: '大宗商品' }, { id: 'private', label: '未上市' }, { id: 'other', label: '其他' },
];
export interface CustomPairForm { aVenue: VenueId; aSymbol: string; bVenue: VenueId; bSymbol: string; ratio: string; kind: AssetKind; note: string }
export const EMPTY_PAIR_FORM: CustomPairForm = { aVenue: 'var', aSymbol: '', bVenue: 'entropy', bSymbol: '', ratio: '1', kind: 'equity', note: '' };
/** 与后端 formatRatio 一致。 */
// 10 位有效数字，再限到小数 10 位：键的写法（PAIR_KEY）最多 10 位小数，如 0.000001234567891 须写成 0.0000012346。
export const formatRatio = (ratio: number): string => String(Number(Number(ratio.toPrecision(10)).toFixed(10)));
/** 配对键（与后端 pairKey 一致）：乘数为 1 时不写。 */
export const customPairKey = (pair: Pick<CustomPair, 'a' | 'b' | 'ratio'>): string => `${pair.a.venue}:${pair.a.symbol}|${pair.b.venue}:${pair.b.symbol}${pair.ratio === 1 ? '' : `@${formatRatio(pair.ratio)}`}`;
/** 手动配对表单 → 请求里的一项（服务端仍会再校验）。existing 是已有的配对键，自动配对与手动配对都算。 */
export function customPairRequest(form: CustomPairForm, existing: readonly string[]): Parsed<CustomPair> {
  const aSymbol = form.aSymbol.trim(), bSymbol = form.bSymbol.trim();
  if (form.aVenue === form.bVenue) return { ok: false, error: '两条腿须在不同场所' };
  const symbol = /^[A-Za-z0-9._-]{1,24}$/;
  if (!symbol.test(aSymbol) || !symbol.test(bSymbol)) return { ok: false, error: '代码须为 1–24 位字母、数字或 . _ -' };
  const ratio = Number(form.ratio.trim());
  if (!form.ratio.trim() || !Number.isFinite(ratio) || ratio < 1e-6 || ratio > 1e6) return { ok: false, error: '乘数须为 0.000001 到 1000000 之间的数' };
  const note = form.note.trim();
  if (note.length > 80) return { ok: false, error: '备注须为 80 字以内' };
  const pair: CustomPair = { a: { venue: form.aVenue, symbol: aSymbol }, b: { venue: form.bVenue, symbol: bSymbol }, ratio: Number(formatRatio(ratio)), kind: form.kind, note };
  if (existing.includes(customPairKey(pair))) return { ok: false, error: `${customPairKey(pair)} 已在配对里` };
  return { ok: true, value: pair };
}

// ---- 账户资产 ----
export type AccountVenueFilter = AccountVenue | 'all';
export const ACCOUNT_VENUE_FILTERS: readonly { id: AccountVenueFilter; label: string }[] = [
  { id: 'all', label: '全部场所' },
  { id: 'lighter', label: 'Lighter 主网' },
  { id: 'rh', label: 'Lighter RH' },
  { id: 'entropy', label: 'Entropy' },
  { id: 'entropy_scalp', label: 'Entropy 剥头皮' },
  { id: 'xyz', label: 'XYZ' },
];

export const filterAccountPositions = (positions: readonly VenuePositionView[], filter: AccountVenueFilter): VenuePositionView[] =>
  filter === 'all' ? [...positions] : positions.filter(item => item.venue === filter);

export const filterAccountTrades = (trades: readonly AccountTrade[], filter: AccountVenueFilter): AccountTrade[] =>
  filter === 'all' ? [...trades] : trades.filter(item => item.venue === filter);

export const filterAccountFunding = (funding: readonly AccountFunding[], filter: AccountVenueFilter): AccountFunding[] =>
  filter === 'all' ? [...funding] : funding.filter(item => item.venue === filter);

export function selectedEquitySeries(
  view: Pick<AccountsView, 'venues' | 'equityCurve' | 'equityComplete'>,
  filter: AccountVenueFilter,
): { points: { t: number; value: number | null }[]; complete: boolean; currency: string } {
  const venue = view.venues.find(item => item.venue === filter);
  const curve = filter === 'all' ? view.equityCurve : venue?.equityCurve ?? [];
  const points: { t: number; value: number | null }[] = [];
  for (const item of curve) {
    if (item.gapBefore !== undefined) points.push({ t: item.gapBefore, value: null });
    points.push({ t: item.t, value: item.equity });
  }
  return {
    points,
    complete: filter === 'all' ? view.equityComplete : (venue?.equityCoverage?.samples ?? curve.length) >= 2,
    currency: filter === 'all' ? 'USD' : venue?.collateralAsset ?? 'USDC',
  };
}

export function selectedVenuePnlCurve(
  view: Pick<AccountsView, 'venues'>,
  filter: AccountVenueFilter,
): { points: { t: number; value: number }[]; title: string; error: string | null; currency: string } | null {
  if (filter === 'all') return null;
  const venue = view.venues.find(item => item.venue === filter);
  if (!venue) return null;
  return {
    points: venue.pnlCurve.map(item => ({ t: item.at, value: item.pnlUsd })),
    title: venue.venue === 'entropy' || venue.venue === 'xyz' || venue.venue === 'entropy_scalp'
      ? `${venue.name} 累计交易净盈亏（含资金费与手续费）`
      : `${venue.name} 每日交易盈亏`,
    error: venue.pnlError,
    currency: venue.collateralAsset,
  };
}

export const accountPnlTone = (value: number | null | undefined): 'up' | 'down' | '' => tone(value);

// ---- 实盘执行优化与订单遥测 ----
/** 与 src/varlighter/live.ts 的 LIVE_LIMIT_RANGES、LIVE_EXEC_RANGES 一致（页面不引入后端模块的值，web/test/varlighter-form.test.mjs 断言两边相同）。 */
export const LIVE_LIMIT_RANGES = { perTradeUsd: [10, 100_000], maxOpen: [1, 20], dailyLossUsd: [1, 100_000], slippageBps: [1, 300] } as const;
export const LIVE_EXEC_RANGES = {
  openLegASlippageBps: [0, 30], confirmMs: [0, 10_000], notFilledCooldownSec: [5, 3_600], maxLeverage: [1, 5],
  hedgeWaitSec: [0, 30], hedgeRetryMs: [200, 5_000], hedgeAbortBps: [1, 300], hedgeEdgeBps: [0, 100], revertMinNetBps: [-100, 100],
  hedgeQuietMs: [0, 5_000], openQuoteMaxAgeMs: [0, 60_000], openSignalMaxLagMs: [0, 15_000],
  volatilityPauseBps: [0, 1_000], volatilityPauseSec: [1, 3_600], missPauseCount: [0, 20], missPauseSec: [1, 3_600], momentumBlockBps: [0, 100],
  stopConfirmMs: [0, 5_000],
} as const;
/** 实盘「资金与杠杆」主区保留字段；其余低频参数收进高级折叠区。 */
export const CORE_EXEC_KEYS: readonly (keyof typeof LIVE_EXEC_RANGES)[] = ['maxLeverage'];
/** v0.119.0 的开仓刹车字段，页面单独分组；其余仍显示在「执行优化」。 */
export const BRAKE_EXEC_KEYS: readonly (keyof typeof LIVE_EXEC_RANGES)[] = ['hedgeQuietMs', 'openQuoteMaxAgeMs', 'openSignalMaxLagMs', 'volatilityPauseBps', 'volatilityPauseSec', 'missPauseCount', 'missPauseSec', 'momentumBlockBps'];
/** 开仓先发哪条腿（与 src/varlighter/live.ts 的 LIVE_FIRST_LEGS 一致）。 */
export const LIVE_FIRST_LEG_OPTIONS: readonly { value: LiveExecSettings['firstLeg']; label: string }[] = [
  { value: 'entropy', label: '只有一条 Entropy 腿时先发它' }, { value: 'a', label: '固定先发 A 腿' },
];
type RangeField<K extends string> = { key: K; label: string; min: number; max: number; integer?: boolean; hint: string };
export type LiveLimitsForm = Record<keyof LiveLimits, string>;
export const LIVE_LIMIT_FIELDS: readonly RangeField<keyof LiveLimits>[] = [
  { key: 'perTradeUsd', label: '单笔名义（美元）', min: LIVE_LIMIT_RANGES.perTradeUsd[0], max: LIVE_LIMIT_RANGES.perTradeUsd[1], hint: '10–100000；每笔取它与配对参数里名义金额中较小的一个' },
  { key: 'maxOpen', label: '同时持仓（笔）', min: LIVE_LIMIT_RANGES.maxOpen[0], max: LIVE_LIMIT_RANGES.maxOpen[1], integer: true, hint: '1–20 的整数；到上限后不再开新仓' },
  { key: 'dailyLossUsd', label: '当日亏损上限（美元）', min: LIVE_LIMIT_RANGES.dailyLossUsd[0], max: LIVE_LIMIT_RANGES.dailyLossUsd[1], hint: '1–100000；UTC 日内已实现亏损到这个数就不再开仓' },
  { key: 'slippageBps', label: '第二腿与平仓限价保护（基点）', min: LIVE_LIMIT_RANGES.slippageBps[0], max: LIVE_LIMIT_RANGES.slippageBps[1], hint: '1–300；开仓第二腿与平仓 IOC 限价离一档最多这么远' },
];
type LiveExecNumberKey = keyof typeof LIVE_EXEC_RANGES;
export type LiveExecForm = Record<LiveExecNumberKey, string> & { autoSizeByBalance: boolean; firstLeg: LiveExecSettings['firstLeg'] | undefined };
export const LIVE_EXEC_FIELDS: readonly RangeField<LiveExecNumberKey>[] = [
  { key: 'openLegASlippageBps', label: '开仓第一腿滑点（基点）', min: LIVE_EXEC_RANGES.openLegASlippageBps[0], max: LIVE_EXEC_RANGES.openLegASlippageBps[1], hint: '默认 2（0–30），仅顺序模式生效；收紧第一腿限价减少逆向吃单' },
  { key: 'confirmMs', label: '信号持续确认（毫秒）', min: LIVE_EXEC_RANGES.confirmMs[0], max: LIVE_EXEC_RANGES.confirmMs[1], integer: true, hint: '默认 0 不延迟（0–10000 的整数）；设 >0 需信号连续维持该时长才开仓' },
  { key: 'notFilledCooldownSec', label: '第一腿未成冷却（秒）', min: LIVE_EXEC_RANGES.notFilledCooldownSec[0], max: LIVE_EXEC_RANGES.notFilledCooldownSec[1], integer: true, hint: '默认 30 秒（5–3600 的整数），与真实成交冷却分离' },
  { key: 'maxLeverage', label: '保证金倍率上限', min: LIVE_EXEC_RANGES.maxLeverage[0], max: LIVE_EXEC_RANGES.maxLeverage[1], hint: '默认 1（1–5×），>1 按可用余额 × 倍率 × 95% 估算上限；须先在各交易所设好 >= 该倍率杠杆' },
  { key: 'hedgeWaitSec', label: '第二腿等待（秒）', min: LIVE_EXEC_RANGES.hedgeWaitSec[0], max: LIVE_EXEC_RANGES.hedgeWaitSec[1], hint: '默认 3（0–30）；第二腿没补齐时在限价内重试这么久再回补第一腿，0 为立刻回补' },
  { key: 'hedgeRetryMs', label: '第二腿重试间隔（毫秒）', min: LIVE_EXEC_RANGES.hedgeRetryMs[0], max: LIVE_EXEC_RANGES.hedgeRetryMs[1], integer: true, hint: '默认 500（200–5000 的整数）' },
  { key: 'hedgeAbortBps', label: '等待中放弃（基点）', min: LIVE_EXEC_RANGES.hedgeAbortBps[0], max: LIVE_EXEC_RANGES.hedgeAbortBps[1], hint: '默认 10（1–300）；等第二腿期间第一腿回补价不利超过它就立刻回补' },
  { key: 'hedgeEdgeBps', label: '第二腿经济边界（基点）', min: LIVE_EXEC_RANGES.hedgeEdgeBps[0], max: LIVE_EXEC_RANGES.hedgeEdgeBps[1], hint: '默认 5（0–100）；按第一腿实际成交价，对冲后离基线至少还剩这么多时可比限价保护更宽' },
  { key: 'revertMinNetBps', label: '回归平仓保利（基点）', min: LIVE_EXEC_RANGES.revertMinNetBps[0], max: LIVE_EXEC_RANGES.revertMinNetBps[1], hint: '默认 0（-100 到 100）；回归平仓触发前须满足实际净利不低于此值（含手续费），顺序模式连试 2 次未成自动退回持有等待，-100 为关闭' },
  { key: 'stopConfirmMs', label: '止损持续确认（毫秒）', min: LIVE_EXEC_RANGES.stopConfirmMs[0], max: LIVE_EXEC_RANGES.stopConfirmMs[1], integer: true, hint: '默认 1000（0–5000 的整数）；止损须连续成立这么久才平仓，过滤单笔插针，0 为一笔触线立即平仓' },
  { key: 'hedgeQuietMs', label: '对冲腿静默（毫秒）', min: 0, max: 5_000, integer: true, hint: '默认 300（0–5000 的整数）；对冲腿一档刚变价时不开仓，0 为关闭' },
  { key: 'openQuoteMaxAgeMs', label: '开仓报价年龄上限（毫秒）', min: 0, max: 60_000, integer: true, hint: '默认 15000（0–60000 的整数）；两腿一档超过这么久没有确认就不开仓，0 为关闭' },
  { key: 'openSignalMaxLagMs', label: '开仓信号延迟上限（毫秒）', min: 0, max: 15_000, integer: true, hint: '默认 2000（0–15000 的整数）；决策到预演或提交超过它就不开仓，0 为关闭' },
  { key: 'volatilityPauseBps', label: '60 秒波幅暂停（基点）', min: 0, max: 1_000, hint: '默认 100（0–1000）；任一腿一档中间价波幅达到它就自动暂停，0 为关闭' },
  { key: 'volatilityPauseSec', label: '波幅暂停时长（秒）', min: 1, max: 3_600, integer: true, hint: '默认 300 秒（1–3600 的整数），到期自动恢复' },
  { key: 'missPauseCount', label: '漏单暂停次数', min: 0, max: 20, integer: true, hint: '默认 3 次（0–20 的整数）；10 分钟内第一腿发出但未成交达到它就暂停，0 为关闭' },
  { key: 'missPauseSec', label: '漏单暂停时长（秒）', min: 1, max: 3_600, integer: true, hint: '默认 300 秒（1–3600 的整数），到期自动恢复' },
  { key: 'momentumBlockBps', label: '第一腿动量过滤（基点）', min: 0, max: 100, hint: '默认 0 关闭（0–100）；第一腿 2 秒不利动量达到它就不开仓' },
];
/** 一个数字输入是否在服务端接受的范围里；不合规时返回带字段名的说明。 */
const numberText = (raw: string): string => raw.trim().replace(/\u2212/g, '-');
function rangeError(field: RangeField<string>, raw: string): string | null {
  const trimmed = numberText(raw), value = Number(trimmed);
  if (!trimmed || !Number.isFinite(value)) return `${field.label}须填数字`;
  if (field.integer && !Number.isInteger(value)) return `${field.label}须为整数`;
  if (value < field.min || value > field.max) return `${field.label}须在 ${field.min} 到 ${field.max} 之间`;
  return null;
}
/** 字段旁的提示：不合规的字段给出范围，合规的不出现在结果里。 */
export function rangeFieldErrors<K extends string>(fields: readonly RangeField<K>[], form: Record<K, string>): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const field of fields) if (rangeError(field, form[field.key]) !== null) out[field.key] = `须为 ${field.min} 到 ${field.max}${field.integer ? ' 的整数' : ' 之间的数'}`;
  return out;
}
export const liveLimitsForm = (limits: LiveLimits): LiveLimitsForm => ({ perTradeUsd: String(limits.perTradeUsd), maxOpen: String(limits.maxOpen), dailyLossUsd: String(limits.dailyLossUsd), slippageBps: String(limits.slippageBps) });
/** 表单 → 实盘限额（与服务端 readLiveSettings 同样的范围；服务端仍会再校验）。 */
export function parseLiveLimits(form: LiveLimitsForm): Parsed<LiveLimits> {
  const out = {} as LiveLimits;
  for (const field of LIVE_LIMIT_FIELDS) {
    const error = rangeError(field, form[field.key]);
    if (error) return { ok: false, error };
    out[field.key] = Number(numberText(form[field.key]));
  }
  return { ok: true, value: out };
}
/**
 * 服务端返回的执行参数里有的数字字段。DEX 价差服务比页面旧时（单独回退）没有后加的字段：
 * 页面不显示也不提交它们，旧服务端会拒绝不认识的键。
 */
export const liveExecFields = (exec: Partial<LiveExecSettings>): readonly RangeField<LiveExecNumberKey>[] => LIVE_EXEC_FIELDS.filter(field => exec[field.key] !== undefined);
export const liveExecForm = (exec: Partial<LiveExecSettings> & Pick<LiveExecSettings, 'autoSizeByBalance'>): LiveExecForm => ({
  ...Object.fromEntries(LIVE_EXEC_FIELDS.map(field => [field.key, exec[field.key] === undefined ? '' : String(exec[field.key])])) as Record<LiveExecNumberKey, string>,
  autoSizeByBalance: exec.autoSizeByBalance,
  firstLeg: exec.firstLeg,
});
/** fields 传 liveExecFields(服务端的执行参数)；不传按全部字段。 */
export function parseLiveExec(form: LiveExecForm, fields: readonly RangeField<LiveExecNumberKey>[] = LIVE_EXEC_FIELDS): Parsed<LiveExecSettings> {
  const out = { autoSizeByBalance: form.autoSizeByBalance, ...(form.firstLeg !== undefined && { firstLeg: form.firstLeg }) } as LiveExecSettings;
  for (const field of fields) {
    const error = rangeError(field, form[field.key]);
    if (error) return { ok: false, error };
    out[field.key] = Number(numberText(form[field.key]));
  }
  return { ok: true, value: out };
}

/** 配对行的状态可以并存：自动暂停不能遮住手动暂停、缺凭据或策略未启用。 */
export function liveCandidateStatus(input: { paused?: string; brake?: string; missing?: string; enabled: boolean; arb?: boolean }): string {
  const parts = [input.paused ? `手动暂停：${input.paused}` : null, input.brake ?? null, input.missing ?? null, input.enabled ? null : '策略未启用，不会开仓'];
  return parts.filter((part): part is string => !!part).join('；') || (input.arb ? '自适应套利运行中' : '普通策略运行中');
}

export interface LivePairPartitions {
  active: (LiveCandidate & { mode: 'adaptive' | 'normal' })[];
  legacyUnlinked: (LiveCandidate & { mode: 'adaptive' | 'normal' })[];
  legacyOrphanKeys: string[];
}
export function partitionLivePairs(candidates: readonly LiveCandidate[], livePairs: readonly string[]): LivePairPartitions {
  const liveSet = new Set(livePairs);
  const active: (LiveCandidate & { mode: 'adaptive' | 'normal' })[] = [];
  const legacyUnlinked: (LiveCandidate & { mode: 'adaptive' | 'normal' })[] = [];
  const byKey = new Map<string, LiveCandidate>();
  for (const item of candidates) {
    byKey.set(item.key, item);
    if (!item.enabled) continue;
    const mode = item.arb ? 'adaptive' : 'normal';
    if (liveSet.has(item.key)) active.push({ ...item, mode });
    else legacyUnlinked.push({ ...item, mode });
  }
  const legacyOrphanKeys = livePairs.filter(key => {
    const item = byKey.get(key);
    return !item || !item.enabled;
  });
  return { active, legacyUnlinked, legacyOrphanKeys };
}

/** 实盘开关面板的整份表单：限额与执行优化一起保存（实盘配对改由统一模式接口联动）。 */
export interface LiveSwitchForm { limits: LiveLimitsForm; exec: LiveExecForm }
export const liveSwitchForm = (settings: Pick<LiveSettings, 'limits'>, exec: LiveExecSettings): LiveSwitchForm =>
  ({ limits: liveLimitsForm(settings.limits), exec: liveExecForm(exec) });
const formValue = (raw: string): number | string => { const trimmed = numberText(raw), value = Number(trimmed); return trimmed && Number.isFinite(value) ? value : trimmed; };
const liveFormKey = (form: LiveSwitchForm): string => JSON.stringify([
  LIVE_LIMIT_FIELDS.map(field => formValue(form.limits[field.key])), LIVE_EXEC_FIELDS.map(field => formValue(form.exec[field.key])), form.exec.autoSizeByBalance, form.exec.firstLeg,
]);
/** 两份表单代表的设置是否相同（配对不计顺序，「100」与「100.0」相同）。 */
export const sameLiveForm = (a: LiveSwitchForm, b: LiveSwitchForm): boolean => liveFormKey(a) === liveFormKey(b);
/**
 * 服务端设置变了（别处保存、本次保存成功或刷新）时表单是否改用新值：表单还是上次同步的样子（用户没改过），
 * 或已经和新值一样（保存成功）时跟随；否则保留用户没保存的编辑（LESSONS.md L089），包括保存期间接着改的。
 */
export const followServerForm = (current: LiveSwitchForm, base: LiveSwitchForm, next: LiveSwitchForm): boolean =>
  sameLiveForm(current, base) || sameLiveForm(current, next);
const CONFIRM_SOURCE_LABEL: Record<string, string> = { ws: 'WS', rest: 'REST', sync: '同步', account: '对账' };
const SUBMIT_TRANSPORT_LABEL: Record<string, string> = { ws: 'WS发', http: 'HTTP发' };
export function tradeTelemetrySummary(trade: Pick<LivePosition, 'orders'>): string | null {
  const orders = trade.orders;
  if (!orders?.length) return null;
  const openA = orders.find(item => item.role === 'openA') ?? orders[0]!;
  const src = CONFIRM_SOURCE_LABEL[openA.confirmSource] ?? openA.confirmSource;
  const transport = openA.submitTransport ? `${SUBMIT_TRANSPORT_LABEL[openA.submitTransport] ?? openA.submitTransport} · ` : '';
  const ms = Math.max(0, Math.round(openA.confirmAt - openA.sentAt));
  const slip = openA.slippageBps === null || openA.avgPrice === null ? '' : ` · 第一腿滑点 ${openA.slippageBps >= 0 ? '+' : ''}${openA.slippageBps.toFixed(1)} bps`;
  return `${transport}${src} · ${ms} ms${slip}（共 ${orders.length} 笔单）`;
}

// ---- 实盘持仓估值 ----
export interface MarkCells {
  pnl: string; pnlFoot: string; pnlTone: 'up' | 'down' | '';
  entry: string; entryFoot: string;
  exit: string; exitFoot: string; exitTitle: string;
  stop: string; stopFoot: string; stopWarn: boolean;
  hold: string; holdFoot: string;
}
/**
 * 持仓表的估值各列（基点）：没有 marks（旧服务）或字段为 null 时写「—」。heldMs 是已持有的毫秒数。
 * position 给出方向与状态：入场价差比信号好还是差随方向相反（A 偏贵时卖 A，价差越大越好；A 偏便宜时相反）；不在持有中的（开仓中、平仓中、待处理）服务端不估值。
 */
export function positionMarkCells(mark: LivePositionMark | null | undefined, heldMs: number, position?: Pick<LivePosition, 'direction' | 'state'>): MarkCells {
  if (!mark) return { pnl: '—', pnlFoot: '', pnlTone: '', entry: '—', entryFoot: '', exit: '—', exitFoot: '', exitTitle: '', stop: '—', stopFoot: '', stopWarn: false, hold: duration(heldMs), holdFoot: '' };
  const pnlFoot = [finite(mark.netUsd) ? `净 ${signedUsd(mark.netUsd)}` : '', finite(mark.pnlBps) || finite(mark.netUsd) ? mark.estimated ? '估' : '' : ''].filter(Boolean).join(' · ');
  const edge = finite(mark.signalSpread) && finite(mark.entrySpread) ? (mark.entrySpread - mark.signalSpread) * (position?.direction === 'a_cheap' ? -1 : 1) : null;
  const edgeText = edge === null ? '' : !position ? ` · 差 ${bps(edge)}` : Math.abs(edge) < 0.05 ? ' · 与信号一致' : ` · 比信号${edge > 0 ? '好' : '差'} ${plain(Math.abs(edge))}`;
  const entryFoot = finite(mark.signalSpread) ? `信号 ${plain(mark.signalSpread)}${edgeText}` : '';
  const held = !position || position.state === 'open';
  const exitFoot = !finite(mark.deviation) ? held ? '缺样本或基线' : '不在持有中，不估值' : mark.deviation <= mark.exitBps ? '已到出场线' : `还差 ${plain(mark.deviation - mark.exitBps)}`;
  const room = finite(mark.pnlBps) ? mark.pnlBps + mark.stopBps : null;
  const minutes = finite(heldMs) && heldMs >= 0 ? Math.floor(heldMs / 60_000) : null;
  const exitChange = finite(mark.baseExitBps) && Math.abs(mark.exitBps - mark.baseExitBps) >= 0.05
    ? `出场线 ${plain(mark.baseExitBps)} → ${plain(mark.exitBps)}（随演化/持有收紧） · `
    : '';
  return {
    pnl: finite(mark.pnlBps) ? bps(mark.pnlBps) : '—', pnlFoot, pnlTone: tone(finite(mark.pnlBps) ? mark.pnlBps : mark.netUsd),
    entry: plain(mark.entrySpread), entryFoot,
    exit: `${plain(mark.deviation)} / ${plain(mark.exitBps)}`, exitFoot, exitTitle: `${exitChange}开仓基线 ${bps(mark.entryBaseline)} · 现在基线 ${bps(mark.baseline)} 基点；到出场线后盘口过宽且浮亏时暂缓回归平仓，止损与超时不受影响`,
    stop: room === null ? '—' : `还差 ${plain(room)}`, stopFoot: `止损线 ${bps(-mark.stopBps)}`, stopWarn: room !== null && room <= mark.stopBps * 0.25,
    hold: minutes === null ? '—' : `${minutes} / ${mark.maxHoldMinutes} 分钟`,
    holdFoot: minutes === null ? '' : minutes >= mark.maxHoldMinutes ? '已到最长持有' : `还剩 ${mark.maxHoldMinutes - minutes} 分钟`,
  };
}

// ---- 实盘成交与结果计数 ----
type ClosedPosition = Pick<LivePosition, 'id' | 'a' | 'b' | 'closedAt' | 'updatedAt' | 'closeReason' | 'singleLeg' | 'orders' | 'note'>;
/** 实盘表允许用户手动发起平仓（含正在等待/重试保利回归平仓的持仓，直接升级为 manual 强平）。 */
export const canManualClosePosition = (position: Pick<LivePosition, 'state' | 'closeReason'>): boolean =>
  position.state === 'open' || (position.state === 'closing' && position.closeReason === 'revert');
/** 至少一条腿有开仓成交。 */
export const hasFill = (position: Pick<LivePosition, 'a' | 'b'>): boolean => position.a.qty > 0 || position.b.qty > 0;
const closedTime = (position: Pick<LivePosition, 'closedAt' | 'updatedAt'>) => position.closedAt ?? position.updatedAt;
/** 成交表逐行列出的：trades 里有成交的加上 tradedMore（按编号去重、新的在前、最多 limit 笔）。 */
export function tradedPositions<T extends ClosedPosition>(view: { trades: readonly T[]; tradedMore?: readonly T[] }, limit = 50): T[] {
  const seen = new Set<string>(), list: T[] = [];
  for (const item of [...view.trades.filter(hasFill), ...(view.tradedMore ?? [])]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id); list.push(item);
  }
  return list.sort((x, y) => closedTime(y) - closedTime(x)).slice(0, limit);
}
/** 没有成交就结束的（第一腿没成交等），新的在前。 */
export const untradedPositions = <T extends ClosedPosition>(trades: readonly T[]): T[] => trades.filter(item => !hasFill(item)).sort((x, y) => closedTime(y) - closedTime(x));
/** 按与服务端相同的口径数已结束的持仓：有成交、第一腿没成交（not_filled）、其余没成交的，以及有成交里的单腿。from 给出时只数此后结束的。 */
export function outcomeCounts(trades: readonly ClosedPosition[], from = -Infinity): LiveOutcomeCounts {
  const counts: LiveOutcomeCounts = { traded: 0, notFilled: 0, other: 0, singleLeg: 0, unsent: 0 };
  for (const item of trades) {
    if (closedTime(item) < from) continue;
    if (hasFill(item)) { counts.traded++; if (item.singleLeg) counts.singleLeg++; }
    else if (item.closeReason === 'not_filled') { counts.notFilled++; if (!firstLegSent(item)) counts.unsent = (counts.unsent ?? 0) + 1; }
    else counts.other++;
  }
  return counts;
}
/**
 * 第一腿没成交的记录里第一腿有没有发出去（与 src/varlighter/live-summary.ts 的 firstLegSent 相同）：
 * 逐单记录里有开仓第一腿（角色 openA），或说明写着第一腿没有成交（v0.112.x 没有逐单记录）；其余是发单前放弃的（意图过期、发单前复核没过）。
 */
export const firstLegSent = (position: Pick<LivePosition, 'orders' | 'note'>): boolean =>
  position.orders?.some(order => order.role === 'openA') === true || (position.note ?? '').includes('第一腿没有成交');
/** 今天（UTC）与累计的结果计数：旧服务没有 outcomes 时用 trades（最近 50 笔已结束）估，recent 是估算用的笔数，服务端给出时为 null。 */
export function liveOutcomes(view: Pick<LiveView, 'trades' | 'outcomes' | 'now'>): { today: LiveOutcomeCounts; total: LiveOutcomeCounts; recent: number | null } {
  if (view.outcomes) return { today: view.outcomes.today, total: view.outcomes.total, recent: null };
  return { today: outcomeCounts(view.trades, Math.floor(view.now / 86_400_000) * 86_400_000), total: outcomeCounts(view.trades), recent: view.trades.length };
}
/** 第一腿发出去却没成交的笔数：第一腿没成交的里去掉发单前放弃的（服务端没给 unsent 时全部算发出去了）。 */
export const firstLegMissed = (counts: LiveOutcomeCounts): number => Math.max(0, counts.notFilled - (counts.unsent ?? 0));
export const outcomeText = (counts: LiveOutcomeCounts): string =>
  `有成交 ${counts.traded} · 第一腿未成交 ${firstLegMissed(counts)}${counts.unsent ? ` · 发单前放弃 ${counts.unsent}` : ''} · 其他未成交 ${counts.other} · 单腿 ${counts.singleLeg}`;
/** 第一腿未成交率：第一腿发出去却没成交的占发出去的（有成交 + 发出去没成交）的比例，发单前放弃的不算；都没有时为 null。 */
export const firstLegMissRate = (counts: LiveOutcomeCounts): number | null => { const sent = counts.traded + firstLegMissed(counts); return sent > 0 ? firstLegMissed(counts) / sent : null; };

// ---- 逐单遥测汇总 ----
export const ORDER_ROLES: readonly { role: LiveOrderRole; label: string }[] = [
  { role: 'openA', label: '开仓第一腿' }, { role: 'openB', label: '开仓第二腿' }, { role: 'closeA', label: '平仓 A 腿' }, { role: 'closeB', label: '平仓 B 腿' }, { role: 'flatten', label: '回补' },
];
/** 分位数（线性插值）；没有样本为 null，单个样本就是它本身。 */
export function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((x, y) => x - y), at = (sorted.length - 1) * q, low = Math.floor(at), high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}
export interface RoleTelemetry {
  role: LiveOrderRole; label: string; orders: number; filled: number; fillRate: number | null;
  /** 逆向滑点（基点，正值为劣于预期价），null 的不计；samples 是计入的笔数。 */ slipMean: number | null; slipP50: number | null; slipP90: number | null; slipSamples: number;
  /** 发单到确认、信号到发单（毫秒）。 */ confirmP50: number | null; confirmP90: number | null; signalP50: number | null;
  /** 确认来源占比（合计 1），多的在前。 */ sources: { source: string; label: string; share: number }[];
}
/** 按角色汇总有成交持仓的逐单遥测；positions 是带遥测的持仓数，orders 是单数。 */
export function orderTelemetryStats(trades: readonly Pick<LivePosition, 'orders'>[]): { positions: number; orders: number; roles: RoleTelemetry[] } {
  const all = trades.flatMap(trade => trade.orders ?? []);
  const roles: RoleTelemetry[] = [];
  for (const { role, label } of ORDER_ROLES) {
    const orders = all.filter(item => item.role === role);
    if (!orders.length) continue;
    const filled = orders.filter(item => item.filledQty > 0).length;
    // 成交均价缺失（按账户持仓核对出来的成交）时服务端用限价代替成交价，算出的滑点是上限，不是实际滑点，不计入。
    const slips = orders.filter(item => item.avgPrice !== null).map(item => item.slippageBps).filter(finite);
    const confirms = orders.map(item => item.confirmAt - item.sentAt).filter(finite).map(value => Math.max(0, value));
    const signals = orders.map(item => item.signalAt === null ? null : item.sentAt - item.signalAt).filter(finite).map(value => Math.max(0, value));
    const bySource = new Map<string, number>();
    for (const item of orders) bySource.set(item.confirmSource, (bySource.get(item.confirmSource) ?? 0) + 1);
    roles.push({
      role, label, orders: orders.length, filled, fillRate: filled / orders.length,
      slipMean: slips.length ? slips.reduce((sum, value) => sum + value, 0) / slips.length : null, slipP50: quantile(slips, 0.5), slipP90: quantile(slips, 0.9), slipSamples: slips.length,
      confirmP50: quantile(confirms, 0.5), confirmP90: quantile(confirms, 0.9), signalP50: quantile(signals, 0.5),
      sources: [...bySource].sort((x, y) => y[1] - x[1]).map(([source, count]) => ({ source, label: CONFIRM_SOURCE_LABEL[source] ?? source, share: count / orders.length })),
    });
  }
  return { positions: trades.filter(trade => trade.orders?.length).length, orders: all.length, roles };
}
/** 毫秒读数：1 秒以下写毫秒，以上写秒。 */
export const msText = (value: number | null | undefined): string => !finite(value) ? '—' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;

// ---- 盈亏分组 ----
export type BreakdownKind = 'pair' | 'day' | 'reason';
/** 分组汇总的一行：配对键与平仓原因换成页面上的名字，胜率没有笔数时为 null。 */
export function breakdownRows(rows: readonly LiveBreakdownRow[] | undefined, kind: BreakdownKind): { key: string; label: string; sub: string; trades: number; winRate: number | null; netUsd: number }[] {
  return (rows ?? []).map(row => {
    const pair = kind === 'pair' ? pairLabel(row.key) : null;
    return { key: row.key, label: pair ? pair.symbol : kind === 'reason' ? reasonLabel(row.key) : row.key, sub: pair?.short ?? '', trades: row.trades, winRate: row.trades > 0 ? row.wins / row.trades : null, netUsd: row.netUsd };
  });
}

export function formatCurrencyAmount(value: number | null | undefined, currency: string, digits = 2): string {
  if (!finite(value)) return '—';
  const text = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${value < 0 ? '−' : ''}${text} ${currency}`;
}

export function signedCurrencyAmount(value: number | null | undefined, currency: string, digits = 2): string {
  if (!finite(value)) return '—';
  return `${value > 0 ? '+' : ''}${formatCurrencyAmount(value, currency, digits)}`;
}

export const formatRatePct = (rate: number | null | undefined): string =>
  finite(rate) ? `${rate > 0 ? '+' : ''}${(rate * 100).toFixed(4)}%` : '—';

export const marginModeLabel = (mode: 'cross' | 'isolated' | null | undefined): string =>
  mode === 'cross' ? '全仓' : mode === 'isolated' ? '逐仓' : '—';

const TRADE_DIR_LABELS: Record<string, string> = {
  'Open Long': '开多',
  'Add Long': '加多',
  'Close Long': '平多',
  'Open Short': '开空',
  'Add Short': '加空',
  'Close Short': '平空',
  Buy: '买入',
  Sell: '卖出',
};
export function tradeDirLabel(trade: Pick<AccountTrade, 'side' | 'dir'>): string {
  if (trade.dir) return TRADE_DIR_LABELS[trade.dir] ?? trade.dir;
  return trade.side === 'buy' ? '买入' : '卖出';
}

export function accountHealthBadge(venue: Pick<VenueAccountView, 'configured' | 'at' | 'stale' | 'error'>): { tone: 'ok' | 'warn' | 'bad' | ''; label: string } {
  if (!venue.configured) return { tone: '', label: '未配置' };
  if (venue.error && venue.at === null) return { tone: 'bad', label: '读取失败' };
  if (venue.stale) return { tone: 'warn', label: venue.error ? '读取失败（已过期）' : '读数过期' };
  if (venue.error) return { tone: 'warn', label: '上次刷新失败' };
  return { tone: 'ok', label: '正常' };
}

export function accountActivityFoot(
  data: Pick<AccountsView, 'venues' | 'totals'>,
  filter: AccountVenueFilter,
): string {
  if (filter !== 'all') {
    const venue = data.venues.find(item => item.venue === filter);
    if (!venue || !venue.configured) return '还没有配置该场所账户';
    if (venue.tradesError) return venue.authRequired ? '成交未授权' : '成交读取失败';
    if (venue.historyAt === null) return '成交未拉取';
    const realized = venue.summary.realizedPnlUsd !== null
      ? ` · 已实现 ${signedCurrencyAmount(venue.summary.realizedPnlUsd, venue.collateralAsset)}`
      : '';
    return `${venue.tradesTruncated ? '已读成交' : '成交'} ${venue.summary.tradeCount} 笔 · 成交额 ${usd(venue.summary.volumeUsd, 0)}${realized}`;
  }
  const configured = data.venues.filter(item => item.configured);
  if (!configured.length) return '还没有配置实盘场所账户';
  const tradeOk = configured.filter(item => item.historyAt !== null && !item.tradesError);
  const tradePart = tradeOk.length === 0
    ? '成交未拉取'
    : tradeOk.length < configured.length || tradeOk.some(item => item.tradesTruncated)
      ? `已读成交 ${data.totals.tradeCount30d} 笔（${tradeOk.map(item => venueShort(item.venue)).join('、')}）`
      : `成交 ${data.totals.tradeCount30d} 笔`;
  const fundingPartial = data.totals.fundingVenues.length > 0 && data.totals.fundingVenues.length < configured.length
    ? `资金费含 ${data.totals.fundingVenues.map(venueShort).join('、')}`
    : '';
  const realizedPart = data.totals.realizedPnlUsd30d !== null
    ? `已实现 ${signedCurrencyAmount(data.totals.realizedPnlUsd30d, 'USD')}${data.totals.realizedVenues.length < configured.length ? `（${data.totals.realizedVenues.map(venueShort).join('、')}）` : ''}`
    : '';
  return [tradePart, fundingPartial, realizedPart, `策略实盘累计 ${signedUsd(data.totals.liveNetUsd)}`].filter(Boolean).join(' · ');
}

// ---- Entropy 返佣核对 ----
export interface RebateAuditInput {
  notionalUsd: number;
  usdcFeeUsd: number;
  assumedFeeBps: number | null;
  weightedHypePriceUsd: number | null;
  payoutHype?: number | null;
  payoutHypePrice?: number | null;
  payoutUsd?: number | null;
}
export interface RebateAuditResult {
  rebateUsdAtPayout: number;
  rebateUsdAtTrade: number | null;
  rebatePctOfTotalFee: number | null;
  rebatePctOfEntropyHalf: number | null;
  realOneWayBps: number | null;
  realRoundTripBps: number | null;
  deltaOneWayBps: number | null;
}
export function rebateAudit(input: RebateAuditInput): RebateAuditResult | null {
  let rebateUsdAtPayout: number | null = null;
  let rebateUsdAtTrade: number | null = null;
  if (finite(input.payoutHype) && input.payoutHype >= 0 && finite(input.payoutHypePrice) && input.payoutHypePrice > 0) {
    rebateUsdAtPayout = input.payoutHype * input.payoutHypePrice;
    if (finite(input.weightedHypePriceUsd) && input.weightedHypePriceUsd > 0) rebateUsdAtTrade = input.payoutHype * input.weightedHypePriceUsd;
  } else if (finite(input.payoutUsd) && input.payoutUsd >= 0) {
    rebateUsdAtPayout = input.payoutUsd;
  }
  if (rebateUsdAtPayout === null) return null;
  const rebatePctOfTotalFee = finite(input.usdcFeeUsd) && input.usdcFeeUsd > 0 ? (rebateUsdAtPayout / input.usdcFeeUsd) * 100 : null;
  const rebatePctOfEntropyHalf = rebatePctOfTotalFee !== null ? rebatePctOfTotalFee * 2 : null;
  const realOneWayBps = finite(input.notionalUsd) && input.notionalUsd > 0 ? ((input.usdcFeeUsd - rebateUsdAtPayout) / input.notionalUsd) * 10_000 : null;
  const realRoundTripBps = realOneWayBps !== null ? realOneWayBps * 2 : null;
  const deltaOneWayBps = realOneWayBps !== null && finite(input.assumedFeeBps) ? realOneWayBps - input.assumedFeeBps : null;
  return { rebateUsdAtPayout, rebateUsdAtTrade, rebatePctOfTotalFee, rebatePctOfEntropyHalf, realOneWayBps, realRoundTripBps, deltaOneWayBps };
}

export type BenchBadgeTone = 'ok' | 'warn' | 'bad' | 'info' | '';

export function entropyAccountModeBadge(mode: string | null): { tone: BenchBadgeTone; label: string } | null {
  if (!mode) return null;
  if (mode === 'unifiedAccount') return { tone: 'warn', label: '统一账户（unifiedAccount）' };
  if (mode === 'default' || mode === 'disabled') return { tone: 'ok', label: `手动分账（${mode}）` };
  if (mode === 'portfolioMargin') return { tone: 'warn', label: '组合保证金（portfolioMargin）' };
  if (mode === 'dexAbstraction') return { tone: 'warn', label: '旧版 DEX 抽象（dexAbstraction）' };
  return { tone: 'info', label: mode };
}

export function formatDbBytes(bytes: number | null, units: 'short' | 'iec' = 'short'): string {
  if (!finite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const power = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : 1;
  const size = (bytes / 1024 ** power).toFixed(power === 3 ? 2 : 1);
  const prefix = ['', 'K', 'M', 'G'][power];
  return units === 'iec' ? `${Number(size)} ${prefix}iB` : `${size} ${prefix}B`;
}

/** 格式化剥头皮费率基点（最多保留 4 位有效小数并去掉尾零，如 -0.2592 / 0.864 / 0.9）。 */
export function formatScalpFeeBps(value: number | null | undefined, maxDecimals = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const fixed = value.toFixed(maxDecimals).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

export const SCALP_PRESETS: readonly ScalpPreset[] = [
  {
    id: 'sndk_balanced',
    name: '高波稳健反手',
    tagline: '高波美股 · 1000ms / 8bp / 反手 / 限价2bp',
    recommendedFor: ['binance:SNDKUSDT|entropy:SNDK'],
    note: '72h 实测 700ms 延迟下 188 笔 +$240.9（均笔 +12.8±3.2 bps，去 Top5 +$161.8），实盘名义 $500 控制穿档。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'sndk_impulse',
    name: '短窗强脉冲',
    tagline: '高波短窗强脉冲 · 500ms / 10bp / 反手 / 限价1.5bp',
    recommendedFor: ['binance:SNDKUSDT|entropy:SNDK'],
    note: '500ms 短窗过滤慢跟随噪音，700ms 实测均笔 18–23 bps，在 650–800ms 延迟区间均稳健盈利。',
    params: { triggerBps: 10, exitBps: 10, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'rh_strict',
    name: '严跟价过滤',
    tagline: '严过滤假信号 · 1000ms / 8bp / 反手 / 跟价比例0.2',
    recommendedFor: [],
    note: '将 followShare 收紧至 0.2 过滤领先腿假信号，降低 Entropy 已提前跟随时的追单滑点。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 1.5, followShare: 0.2, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'nvda_short_flip',
    name: '低点差急动',
    tagline: '低点差急动 · 500ms / 8bp / 反手 / 限价1.5bp',
    recommendedFor: [],
    note: '适配低点差龙头美股与短时急动，700ms 实测均笔 +16.7 bps（t=2.5，最大回撤 $8）。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'nvda_conservative_rev',
    name: '保守反向试跑',
    tagline: '推荐 Binance 美股 · 500ms / 6bp / 只平不反手',
    recommendedFor: ['binance:NVDAUSDT|entropy:NVDA'],
    note: '采用 reverse 反向平仓与 $300 小名义起步，避免 flip 双倍下单穿档，适合 Binance 美股永续领先新标的小额试跑。',
    params: { triggerBps: 6, exitBps: 6, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'reverse', maxHoldSec: 180, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 10 },
  },
  {
    id: 'nvda_trail',
    name: '领先峰值追踪',
    tagline: 'Binance 美股 · 500ms / 6bp / 峰值回撤6bp / 限价2bp',
    recommendedFor: [],
    note: '持仓期间单向追踪 Binance 领先价最有利极值，自极值逆向回撤 ≥ 6bp 时平仓并配 30s 超时兜底。',
    params: { triggerBps: 6, exitBps: 6, trailBps: 6, windowMs: 500, limitBps: 2, followShare: 0.5, exit: 'trail', maxHoldSec: 30, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 5 },
  },
];

export const SCALP_PRESET_MAP: ReadonlyMap<ScalpPresetId, ScalpPreset> = new Map(SCALP_PRESETS.map(p => [p.id, p]));

const SCALP_PAIR_LEG_RE = /^binance:([A-Za-z0-9._-]{1,24})\|entropy:([A-Za-z0-9._-]{1,24})$/;
export function parseScalpClientPair(key: string): { leadVenue: 'binance'; leadSymbol: string; entropySymbol: string } | null {
  const match = SCALP_PAIR_LEG_RE.exec(key);
  if (!match) return null;
  return { leadVenue: 'binance', leadSymbol: match[1]!, entropySymbol: match[2]! };
}

export function recommendedScalpPresetId(key: string): ScalpPresetId {
  const exact = SCALP_PRESETS.find(p => p.recommendedFor.includes(key));
  if (exact) return exact.id;
  const parsed = parseScalpClientPair(key);
  if (parsed) {
    if (parsed.entropySymbol === 'SNDK') return 'sndk_balanced';
    if (parsed.entropySymbol === 'NVDA') return 'nvda_conservative_rev';
  }
  return 'nvda_conservative_rev';
}
