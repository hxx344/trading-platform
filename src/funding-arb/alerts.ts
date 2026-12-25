// 跨所资金费套利监控（fundingArb）飞书 Card 2.0 告警引擎（docs/funding-arb.md 第 6 节）。
// 零 node:* 依赖：前后端共享配置结构与校验；严格遵循 L228（过期/缺腿/休市不触发且不重武装）与 16 KiB 卡片红线。
import { ContractError, exactKeys } from '../contracts.ts';
import { createAlertHysteresis, type AlertHysteresisSnapshot } from '../core/alert-hysteresis.ts';
import {
  MAX_ALERT_CARD_BYTES,
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  formatFeishuStamp,
  truncateUtf8,
  utf8ByteLength,
  type FeishuCard,
  type FeishuCardTemplate,
} from '../service/feishu-card.ts';
import { DEFAULT_FUNDING_ARB_ECONOMICS } from './economics.ts';
import type { StoredAlertHistoryRow, StoredAlertRuleState } from './store.ts';
import {
  FUNDING_ARB_BASIS_LABEL,
  FUNDING_ARB_VENUES,
  comparableSettlements,
  compareOpportunityRows,
  computeLegRoundTripCostBps,
  computeOpenCloseSpread,
  evaluateBetterLegRecommendation,
  isFundingArbCategory,
  isFundingArbVenueId,
  isFundingArbWindow,
  round2,
  round6,
  venueDisplayName,
  watchRuleScope,
  type FundingArbBetterLegRecommendation,
  type FundingArbCategory,
  type FundingArbMarketSnapshot,
  type FundingArbOpportunityRow,
  type FundingArbStabilitySource,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbWindow,
  type PairSettledLookup,
  type PairStabilityLookup,
  type WatchlistPairEvalView,
} from './types.ts';

export type FundingArbAlertKind =
  | 'new_stable_opportunity'
  | 'watch_gap_narrow'
  | 'watch_direction_flip'
  | 'watch_better_leg'
  | 'watch_open_spread'
  | 'watch_close_spread';

export type FundingArbAlertSeverity = 'critical' | 'warning' | 'opportunity' | 'info';
export type FundingArbAlertDelivered = 'sent' | 'no_robot' | 'failed';
export type FundingArbOppMinGrade = 'high' | 'medium_plus';

export interface FundingArbAlertConfig {
  enabled: boolean;
  oppEnabled: boolean;
  oppWindow: FundingArbWindow;
  oppMinGrade: FundingArbOppMinGrade;
  oppMinGapAnnPct: number;
  oppMaxPaybackDays: number | null;
  oppCategories: FundingArbCategory[];
  /** 限定场所白名单；空数组表示全部 12 家场所，非空时双腿均须在白名单内。 */
  oppVenues: FundingArbVenueId[];
  oppCooldownMinutes: number;
  watchGapNarrowEnabled: boolean;
  watchGapNarrowPct: number;
  watchFlipEnabled: boolean;
  watchBetterLegEnabled: boolean;
  watchBetterLegDeltaPct: number;
  watchBetterLegMaxPaybackDays: number;
  watchBetterLegCooldownMinutes: number;
  watchSpreadEnabled: boolean;
  watchCooldownMinutes: number;
}

export interface FundingArbAlertsView {
  storageAvailable: boolean;
  storageError: string | null;
  robotAvailable: boolean;
  robotName: string | null;
  revision: number;
  updatedAt: number;
  config: FundingArbAlertConfig;
  history: StoredAlertHistoryRow[];
}

export const FUNDING_ARB_ALERT_HISTORY_MAX = 100;
export const FUNDING_ARB_ALERT_TEST_COOLDOWN_MS = 60_000;
export const MAX_OPP_CARDS_PER_CYCLE = 3;
const OPP_REARM_RATIO = 0.8;
const WATCH_NARROW_REARM_PP = 0.05;
const WATCH_FLIP_THRESHOLD = 0.02;
/** 收窄与反转须持续这么久、至少两次观测才触发，过滤单点毛刺；手动刷新不再能凑满确认。 */
export const WATCH_CONFIRM_MS = 3 * 60_000;
/** 两次观测相隔超过此值（缺数、停采）就从头确认。 */
const WATCH_CONFIRM_GAP_MS = 90_000;
/** 全市场机会的收益门槛按页面默认情景测算。 */
export const OPP_PROFIT_NOTIONAL = DEFAULT_FUNDING_ARB_ECONOMICS.notional;
export const OPP_PROFIT_HOLDING_HOURS = DEFAULT_FUNDING_ARB_ECONOMICS.holdingHours;
const BETTER_LEG_REARM_RATIO = 0.6;
const SPREAD_REARM_BPS = 5;

export const DEFAULT_FUNDING_ARB_ALERT_CONFIG: FundingArbAlertConfig = {
  enabled: false,
  oppEnabled: true,
  oppWindow: '24h',
  oppMinGrade: 'high',
  oppMinGapAnnPct: 30,
  oppMaxPaybackDays: 3,
  oppCategories: ['crypto', 'equity'],
  oppVenues: [],
  oppCooldownMinutes: 180,
  watchGapNarrowEnabled: true,
  watchGapNarrowPct: 10,
  watchFlipEnabled: true,
  watchBetterLegEnabled: true,
  watchBetterLegDeltaPct: 20,
  watchBetterLegMaxPaybackDays: 2,
  watchBetterLegCooldownMinutes: 240,
  watchSpreadEnabled: true,
  watchCooldownMinutes: 60,
};

export const FUNDING_ARB_ALERT_BOUNDS = {
  oppMinGapAnnPct: { min: 5, max: 500, label: '全市场最低净年化 (%)' },
  oppMaxPaybackDays: { min: 0.1, max: 60, label: '全市场最大回本天数 (天)' },
  oppCooldownMinutes: { min: 10, max: 1440, label: '全市场机会冷却 (分钟)' },
  watchGapNarrowPct: { min: 0, max: 200, label: '自选费差收窄阈值 (%)' },
  watchBetterLegDeltaPct: { min: 5, max: 300, label: '更优腿最低提升 (%)' },
  watchBetterLegMaxPaybackDays: { min: 0.1, max: 30, label: '更优腿切换回本上限 (天)' },
  watchBetterLegCooldownMinutes: { min: 15, max: 1440, label: '更优腿提醒冷却 (分钟)' },
  watchCooldownMinutes: { min: 5, max: 1440, label: '自选告警冷却 (分钟)' },
} as const;

const CONFIG_KEYS = [
  'enabled',
  'oppEnabled',
  'oppWindow',
  'oppMinGrade',
  'oppMinGapAnnPct',
  'oppMaxPaybackDays',
  'oppCategories',
  'oppVenues',
  'oppCooldownMinutes',
  'watchGapNarrowEnabled',
  'watchGapNarrowPct',
  'watchFlipEnabled',
  'watchBetterLegEnabled',
  'watchBetterLegDeltaPct',
  'watchBetterLegMaxPaybackDays',
  'watchBetterLegCooldownMinutes',
  'watchSpreadEnabled',
  'watchCooldownMinutes',
] as const;

function checkBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ContractError(400, 'invalid_input', `${field} 须为布尔值`);
  return value;
}

function checkBoundedNumber(value: unknown, min: number, max: number, label: string, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ContractError(400, 'invalid_input', `${label} 须在 ${min}–${max} 之间`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new ContractError(400, 'invalid_input', `${label} 须为整数`);
  }
  return integer ? value : round2(value);
}

export function validateFundingArbAlertConfig(raw: unknown): FundingArbAlertConfig {
  const obj = exactKeys(raw, CONFIG_KEYS);
  if (!isFundingArbWindow(obj.oppWindow)) {
    throw new ContractError(400, 'invalid_input', 'oppWindow 仅支持 24h、3d、7d');
  }
  if (obj.oppMinGrade !== 'high' && obj.oppMinGrade !== 'medium_plus') {
    throw new ContractError(400, 'invalid_input', 'oppMinGrade 仅支持 high 或 medium_plus');
  }
  let oppMaxPaybackDays: number | null = null;
  if (obj.oppMaxPaybackDays !== null) {
    oppMaxPaybackDays = checkBoundedNumber(
      obj.oppMaxPaybackDays,
      FUNDING_ARB_ALERT_BOUNDS.oppMaxPaybackDays.min,
      FUNDING_ARB_ALERT_BOUNDS.oppMaxPaybackDays.max,
      FUNDING_ARB_ALERT_BOUNDS.oppMaxPaybackDays.label,
    );
  }
  if (!Array.isArray(obj.oppCategories) || obj.oppCategories.length === 0 || obj.oppCategories.length > 2) {
    throw new ContractError(400, 'invalid_input', 'oppCategories 至少勾选一个资产类别');
  }
  const catSet = new Set<FundingArbCategory>();
  for (const c of obj.oppCategories) {
    if (!isFundingArbCategory(c)) throw new ContractError(400, 'invalid_input', 'oppCategories 仅支持 crypto / equity');
    catSet.add(c);
  }
  if (!Array.isArray(obj.oppVenues) || obj.oppVenues.length > FUNDING_ARB_VENUES.length) {
    throw new ContractError(400, 'invalid_input', 'oppVenues 须为场所 ID 数组');
  }
  const venueSet = new Set<FundingArbVenueId>();
  for (const v of obj.oppVenues) {
    if (!isFundingArbVenueId(v)) throw new ContractError(400, 'invalid_input', `不支持的场所：${String(v)}`);
    venueSet.add(v);
  }

  return {
    enabled: checkBool(obj.enabled, 'enabled'),
    oppEnabled: checkBool(obj.oppEnabled, 'oppEnabled'),
    oppWindow: obj.oppWindow,
    oppMinGrade: obj.oppMinGrade,
    oppMinGapAnnPct: checkBoundedNumber(
      obj.oppMinGapAnnPct,
      FUNDING_ARB_ALERT_BOUNDS.oppMinGapAnnPct.min,
      FUNDING_ARB_ALERT_BOUNDS.oppMinGapAnnPct.max,
      FUNDING_ARB_ALERT_BOUNDS.oppMinGapAnnPct.label,
    ),
    oppMaxPaybackDays,
    oppCategories: [...catSet],
    oppVenues: [...venueSet],
    oppCooldownMinutes: checkBoundedNumber(
      obj.oppCooldownMinutes,
      FUNDING_ARB_ALERT_BOUNDS.oppCooldownMinutes.min,
      FUNDING_ARB_ALERT_BOUNDS.oppCooldownMinutes.max,
      FUNDING_ARB_ALERT_BOUNDS.oppCooldownMinutes.label,
      true,
    ),
    watchGapNarrowEnabled: checkBool(obj.watchGapNarrowEnabled, 'watchGapNarrowEnabled'),
    watchGapNarrowPct: checkBoundedNumber(
      obj.watchGapNarrowPct,
      FUNDING_ARB_ALERT_BOUNDS.watchGapNarrowPct.min,
      FUNDING_ARB_ALERT_BOUNDS.watchGapNarrowPct.max,
      FUNDING_ARB_ALERT_BOUNDS.watchGapNarrowPct.label,
    ),
    watchFlipEnabled: checkBool(obj.watchFlipEnabled, 'watchFlipEnabled'),
    watchBetterLegEnabled: checkBool(obj.watchBetterLegEnabled, 'watchBetterLegEnabled'),
    watchBetterLegDeltaPct: checkBoundedNumber(
      obj.watchBetterLegDeltaPct,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegDeltaPct.min,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegDeltaPct.max,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegDeltaPct.label,
    ),
    watchBetterLegMaxPaybackDays: checkBoundedNumber(
      obj.watchBetterLegMaxPaybackDays,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegMaxPaybackDays.min,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegMaxPaybackDays.max,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegMaxPaybackDays.label,
    ),
    watchBetterLegCooldownMinutes: checkBoundedNumber(
      obj.watchBetterLegCooldownMinutes,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegCooldownMinutes.min,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegCooldownMinutes.max,
      FUNDING_ARB_ALERT_BOUNDS.watchBetterLegCooldownMinutes.label,
      true,
    ),
    watchSpreadEnabled: checkBool(obj.watchSpreadEnabled, 'watchSpreadEnabled'),
    watchCooldownMinutes: checkBoundedNumber(
      obj.watchCooldownMinutes,
      FUNDING_ARB_ALERT_BOUNDS.watchCooldownMinutes.min,
      FUNDING_ARB_ALERT_BOUNDS.watchCooldownMinutes.max,
      FUNDING_ARB_ALERT_BOUNDS.watchCooldownMinutes.label,
      true,
    ),
  };
}

export function parseSaveAlertConfigBody(raw: unknown): { expectedRevision: number; config: FundingArbAlertConfig } {
  const body = exactKeys(raw, ['expectedRevision', 'config']);
  if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
    throw new ContractError(400, 'invalid_input', 'expectedRevision 须为非负整数');
  }
  return {
    expectedRevision: body.expectedRevision,
    config: validateFundingArbAlertConfig(body.config),
  };
}

export function decodeStoredAlertConfig(json: string | null): FundingArbAlertConfig {
  if (!json) return { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, oppCategories: [...DEFAULT_FUNDING_ARB_ALERT_CONFIG.oppCategories], oppVenues: [] };
  try {
    return validateFundingArbAlertConfig(JSON.parse(json));
  } catch {
    return { ...DEFAULT_FUNDING_ARB_ALERT_CONFIG, oppCategories: [...DEFAULT_FUNDING_ARB_ALERT_CONFIG.oppCategories], oppVenues: [] };
  }
}

const fmtSignedPct = (dec: number): string => `${dec >= 0 ? '+' : ''}${(dec * 100).toFixed(1)}%`;
const fmtBps = (bps: number | null): string => (bps === null ? '—' : `${bps >= 0 ? '+' : ''}${bps.toFixed(1)} bp`);
const fmtDays = (days: number | null): string => (days === null ? '—' : `${days.toFixed(2)} 天`);
const gradeText = (grade: string | null | undefined): string =>
  grade === 'high' ? '高稳' : grade === 'medium' ? '中稳' : grade === 'low' ? '低稳' : '样本不足';
const stabilitySourceLabel = (source: FundingArbStabilitySource | null | undefined): string =>
  source === 'settled' ? '已结算' : '本地采样';

function historyLabel(row: FundingArbOpportunityRow, window: FundingArbWindow): string {
  const source = row.historySource === 'settled' ? FUNDING_ARB_BASIS_LABEL.settled
    : row.historySource === 'sampled' ? FUNDING_ARB_BASIS_LABEL.hist : '历史均值';
  return `${window} ${source}`;
}

function historyText(row: FundingArbOpportunityRow, window: FundingArbWindow): string {
  const short = row.stability?.shortSample ? ` · 短样本，覆盖 ${row.stability.coveragePct}%` : '';
  return `${historyLabel(row, window)} ${row.historyMeanAnn === null ? '—' : fmtSignedPct(row.historyMeanAnn)}${short}`;
}

function ensureCardWithinBudget(card: FeishuCard, fallbackTitle: string, fallbackText: string, template: FeishuCardTemplate, now: number): FeishuCard {
  if (utf8ByteLength(JSON.stringify(card)) <= MAX_ALERT_CARD_BYTES) return card;
  return buildFeishuCard({
    template,
    title: truncateUtf8(fallbackTitle, 160),
    subtitle: formatFeishuStamp(now),
    summary: truncateUtf8(fallbackText, 200),
    elements: [cardText(truncateUtf8(fallbackText, 2048), 'normal', 'default')],
  });
}

export function buildOpportunityCard(row: FundingArbOpportunityRow, window: FundingArbWindow, now: number): { text: string; card: FeishuCard } {
  const longName = venueDisplayName(row.longVenue);
  const shortName = venueDisplayName(row.shortVenue);
  const title = `资金费套利机会 · ${row.symbol}（多 ${longName} / 空 ${shortName}）`;
  const stab = row.stability;
  const stabSource = stabilitySourceLabel(stab?.source);
  const meanStr = row.historyMeanAnn === null ? '—' : fmtSignedPct(row.historyMeanAnn);
  const sameDirStr = stab?.sameDirPct !== null && stab?.sameDirPct !== undefined ? `${stab.sameDirPct.toFixed(0)}%` : '—';
  const text = `【跨所资金费套利机会】${row.symbol} 多 ${longName}(${fmtSignedPct(row.longAnn)}) / 空 ${shortName}(${fmtSignedPct(row.shortAnn)})，实时净年化 ${fmtSignedPct(row.netAnn)}，${historyText(row, window)}（${stabSource}${gradeText(stab?.grade)}，同向 ${sameDirStr}），Taker 回本 ${fmtDays(row.cost.paybackDays)}，开仓基差 ${fmtBps(row.book.openSpreadBps)}${row.economics.netUsd !== null ? `，按单腿 ${row.economics.notional} U 持有 ${row.economics.holdingHours} 小时扣费净收益约 ${row.economics.netUsd.toFixed(2)} U` : ''}`;

  const card = ensureCardWithinBudget(
    buildFeishuCard({
      template: 'turquoise',
      title,
      subtitle: `${formatFeishuStamp(now)} · ${window} ${stabSource}稳定度 ${gradeText(stab?.grade)}`,
      summary: text,
      elements: [
        cardColumns([
          cardMetric('实时净年化', fmtSignedPct(row.netAnn), { color: 'green', sub: `约 ${row.dailyBps.toFixed(1)} bp/天` }),
          cardMetric(historyLabel(row, window), meanStr, { color: 'blue', sub: `${stabSource}同向 ${sameDirStr} · 翻号 ${stab?.flips ?? 0}` }),
          cardMetric('Taker 回本', fmtDays(row.cost.paybackDays), { sub: row.cost.roundTripBps !== null ? `成本 ${row.cost.roundTripBps.toFixed(1)} bp` : '成本待核' }),
        ], { background: 'grey', padding: '10px' }),
        cardDivider(),
        cardText(`做多腿：${longName}（${row.longSymbol}）年化 ${fmtSignedPct(row.longAnn)}`, 'normal', 'default'),
        cardText(`做空腿：${shortName}（${row.shortSymbol}）年化 ${fmtSignedPct(row.shortAnn)}`, 'normal', 'default'),
        cardText(`实时基差：开仓 ${fmtBps(row.book.openSpreadBps)} ｜ 平仓 ${fmtBps(row.book.closeSpreadBps)}`, 'notation', 'grey'),
        ...(row.economics.netUsd !== null
          ? [cardText(`按单腿 ${row.economics.notional} U 持有 ${row.economics.holdingHours} 小时测算，扣费净收益约 ${row.economics.netUsd.toFixed(2)} U`, 'notation', 'grey')]
          : []),
        ...(liquidityText(row) ? [cardText(liquidityText(row)!, 'notation', 'grey')] : []),
        cardText(
          stab?.source === 'settled'
            ? '稳定度按交易所已结算费率跨周期对齐计算，实盘请先核对盘口深度与账户费率。'
            : '稳定度按本地 15 分钟采样计算，实盘请先核对盘口深度与账户费率。',
          'notation',
          'grey',
        ),
      ],
    }),
    title,
    text,
    'turquoise',
    now,
  );
  return { text, card };
}

export function buildOpportunityBatchSummaryCard(rows: readonly FundingArbOpportunityRow[], window: FundingArbWindow, now: number): { text: string; card: FeishuCard } {
  const title = `资金费套利机会汇总（本轮另发现 ${rows.length} 组）`;
  const shown = rows.slice(0, 10);
  const lines = shown.map(r =>
    `• ${r.symbol} 多 ${venueDisplayName(r.longVenue)} / 空 ${venueDisplayName(r.shortVenue)}：实时 ${fmtSignedPct(r.netAnn)}，${historyText(r, window)}（${stabilitySourceLabel(r.stability?.source)}${gradeText(r.stability?.grade)}），回本 ${fmtDays(r.cost.paybackDays)}`,
  );
  if (rows.length > shown.length) {
    lines.push(`…另有 ${rows.length - shown.length} 组稳定机会，请在平台「资金费套利」页面查看。`);
  }
  const text = `【${title}】\n${lines.join('\n')}`;
  const card = ensureCardWithinBudget(
    buildFeishuCard({
      template: 'turquoise',
      title,
      subtitle: formatFeishuStamp(now),
      summary: shown[0] ? `${title} · ${shown[0].symbol} ${historyText(shown[0], window)}` : title,
      elements: [
        ...lines.map(l => cardText(l, 'normal', 'default')),
        cardDivider(),
        cardText('仅公开行情监控，不含任何账户持仓信息。', 'notation', 'grey'),
      ],
    }),
    title,
    text,
    'turquoise',
    now,
  );
  return { text, card };
}

export function buildWatchlistAlertCard(params: {
  kind: Exclude<FundingArbAlertKind, 'new_stable_opportunity'>;
  severity: FundingArbAlertSeverity;
  row: FundingArbOpportunityRow;
  headline: string;
  detailLines: readonly string[];
  now: number;
  betterLeg?: FundingArbBetterLegRecommendation | null;
}): { text: string; card: FeishuCard } {
  const { severity, row, headline, detailLines, now } = params;
  const longName = venueDisplayName(row.longVenue);
  const shortName = venueDisplayName(row.shortVenue);
  const template: FeishuCardTemplate = severity === 'critical'
    ? 'red'
    : severity === 'warning'
      ? 'orange'
      : severity === 'opportunity'
        ? 'turquoise'
        : 'blue';
  const title = `自选资费提醒 · ${row.symbol}（多 ${longName} / 空 ${shortName}）`;
  const text = `【${title}】${headline}｜${detailLines.join('；')}`;

  const elements: unknown[] = [
    cardText(headline, 'heading', severity === 'critical' ? 'red' : severity === 'warning' ? 'orange' : 'blue'),
    cardColumns([
      cardMetric('当前净年化', fmtSignedPct(row.netAnn), { color: row.netAnn >= 0 ? 'green' : 'red' }),
      cardMetric('开仓基差', fmtBps(row.book.openSpreadBps)),
      cardMetric('平仓基差', fmtBps(row.book.closeSpreadBps)),
    ], { background: 'grey', padding: '10px' }),
    cardDivider(),
    ...detailLines.map(line => cardText(line, 'normal', 'default')),
    cardText('仅公开行情监测，不代表实盘持仓或自动下单。', 'notation', 'grey'),
  ];

  const card = ensureCardWithinBudget(
    buildFeishuCard({
      template,
      title,
      subtitle: formatFeishuStamp(now),
      summary: `${title}：${headline}`,
      elements,
    }),
    title,
    text,
    template,
    now,
  );
  return { text, card };
}

export function buildFundingArbTestCard(robotName: string | null, now: number): { text: string; card: FeishuCard } {
  const title = '跨所资金费套利监控 · 飞书连接测试';
  const text = `【${title}】监控机器人${robotName ? `（${robotName}）` : ''}连接正常，可正常接收全市场稳定机会与自选对异动卡片。`;
  const card = buildFeishuCard({
    template: 'blue',
    title,
    subtitle: formatFeishuStamp(now),
    summary: text,
    elements: [
      cardText('跨所资金费套利监控飞书通知链路测试通过。', 'normal', 'default'),
      cardText(`通道：${robotName ?? '默认监控机器人'} ｜ 类型：Card JSON 2.0（纯公开行情告警）`, 'notation', 'grey'),
    ],
  });
  return { text, card };
}

export interface FundingArbAlertContent {
  assetKey: string;
  symbol: string;
  longVenue: string;
  shortVenue: string;
  message: string;
  text: string;
  card: FeishuCard;
}

function opportunitySummary(
  rows: readonly FundingArbOpportunityRow[], window: FundingArbWindow, now: number,
): FundingArbAlertContent {
  const first = rows[0]!;
  return {
    assetKey: first.assetKey,
    symbol: rows.length === 1 ? first.symbol : `${first.symbol} 等 ${rows.length} 组`,
    longVenue: first.longVenue,
    shortVenue: first.shortVenue,
    message: `本轮合并汇总 ${rows.length} 组稳定套利机会（最高 ${first.symbol} ${historyText(first, window)}）`,
    ...buildOpportunityBatchSummaryCard(rows, window, now),
  };
}

export interface EvaluatedAlertAction extends FundingArbAlertContent {
  kind: FundingArbAlertKind;
  /** 本次触发所解除武装的规则。发送失败时调用方不提交这些规则的状态。 */
  ruleKeys: string[];
  /** 跨库幂等事件键（与 ruleKeys 一一对应）：基于持久代次与期次确定性生成，崩溃重启重试可由 outbox once 去重。 */
  eventKeys: string[];
  /** 汇总卡跨重启可能与已入队的单卡或其他汇总卡部分重叠。按事件键过滤，再截取展示行。 */
  renderPending?: (keys: ReadonlySet<string>) => FundingArbAlertContent;
  /** 发送失败时改为写入的状态：保持武装，只推进确认进度，避免重试时确认因断档清零。 */
  retryStates?: StoredAlertRuleState[];
  severity: FundingArbAlertSeverity;
}

export interface EvaluateAlertsInput {
  now: number;
  config: FundingArbAlertConfig;
  /** watch 只评估自选规则，供两轮采样之间的快速评估；缺省为全部。 */
  scope?: 'all' | 'watch';
  snapshot: FundingArbMarketSnapshot;
  allPairs: readonly FundingArbOpportunityRow[];
  watchlistEvals: readonly WatchlistPairEvalView[];
  states: ReadonlyMap<string, StoredAlertRuleState>;
  lookupStability: PairStabilityLookup;
  lookupSettled?: PairSettledLookup;
}

export interface EvaluateAlertsOutput {
  actions: EvaluatedAlertAction[];
  stateUpdates: StoredAlertRuleState[];
}

function getState(states: ReadonlyMap<string, StoredAlertRuleState>, ruleKey: string): StoredAlertRuleState {
  const found = states.get(ruleKey);
  if (found) return { ...found };
  return { ruleKey, armed: true, lastTriggeredAt: null, lastValue: null, meta: null, updatedAt: 0 };
}

/** 读取自选规则状态并校验不可变组合作用域；若自选已换腿/换约或已升级代次，则丢弃旧状态从头初始化。 */
function getWatchState(
  states: ReadonlyMap<string, StoredAlertRuleState>,
  ruleKey: string,
  expectedScope: string,
  alertEpoch: number,
): StoredAlertRuleState {
  const found = states.get(ruleKey);
  if (found) {
    if (found.scope != null ? found.scope === expectedScope : alertEpoch <= 1) {
      return { ...found, scope: expectedScope, episode: found.episode ?? 0 };
    }
  }
  return {
    ruleKey,
    armed: true,
    lastTriggeredAt: null,
    lastValue: null,
    meta: null,
    updatedAt: 0,
    scope: expectedScope,
    episode: 0,
  };
}

function oppEventKey(ruleKey: string, episode: number): string {
  return `funding-arb:${ruleKey}:ep${episode}`;
}

function watchEventKey(ruleKey: string, alertEpoch: number, episode: number): string {
  return `funding-arb:${ruleKey}:e${alertEpoch}:ep${episode}`;
}

interface Confirmation { since: number; lastAt: number; count: number }

function parseConfirmation(meta: string | null): Confirmation | null {
  if (!meta) return null;
  try {
    const { since, lastAt, count, flipCount } = JSON.parse(meta) as Record<string, unknown>;
    const n = typeof count === 'number' ? count : flipCount;
    if (typeof since !== 'number' || typeof lastAt !== 'number' || typeof n !== 'number'
      || !Number.isFinite(since) || !Number.isFinite(lastAt) || !Number.isInteger(n) || n < 1 || since > lastAt) return null;
    return { since, lastAt, count: n };
  } catch {
    return null;
  }
}

function advanceConfirmation(prev: Confirmation | null, now: number): Confirmation {
  if (!prev || now - prev.lastAt > WATCH_CONFIRM_GAP_MS) return { since: now, lastAt: now, count: 1 };
  // 同一快照被复用或乱序到达的旧观测不算新观测，也不清零。
  if (now <= prev.lastAt) return prev;
  return { since: prev.since, lastAt: now, count: Math.min(prev.count + 1, 10_000) };
}

const confirmed = (c: Confirmation, now: number) => c.count >= 2 && now - c.since >= WATCH_CONFIRM_MS;

// 旧版本只读 flipCount，回退后按旧规则继续计数。
const confirmationMeta = (c: Confirmation | null, flip = false) => c === null ? null
  : JSON.stringify(flip ? { flipCount: c.count, since: c.since, lastAt: c.lastAt } : { count: c.count, since: c.since, lastAt: c.lastAt });

/** 默认情景（单腿 1000 U、持有 72 小时）的持有期净收益为正，双腿身份已核实且同计价币。告警不核验深度。 */
export function opportunityProfitable(row: FundingArbOpportunityRow): boolean {
  const e = row.economics;
  return e.identityVerified && !row.book.crossCurrency && e.netUsd !== null && e.netUsd > 0
    && e.notional === OPP_PROFIT_NOTIONAL && e.holdingHours === OPP_PROFIT_HOLDING_HOURS;
}

const fmtUsdCompact = (usd: number | null | undefined): string => {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '—';
  if (usd >= 1e9) return `${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `${(usd / 1e6).toFixed(2)}M`;
  if (usd >= 1e3) return `${(usd / 1e3).toFixed(1)}K`;
  return usd.toFixed(0);
};

function liquidityText(row: FundingArbOpportunityRow): string | null {
  const l = row.liquidity;
  if (!l || (l.longVolume24hUsd === null && l.shortVolume24hUsd === null)) return null;
  return `24h 成交量：多腿 ≈${fmtUsdCompact(l.longVolume24hUsd)} U ｜ 空腿 ≈${fmtUsdCompact(l.shortVolume24hUsd)} U`
    + `；持仓量：多腿 ≈${fmtUsdCompact(l.longOpenInterestUsd)} U ｜ 空腿 ≈${fmtUsdCompact(l.shortOpenInterestUsd)} U`;
}

function cooldownOk(lastTriggeredAt: number | null, cooldownMs: number, now: number): boolean {
  return lastTriggeredAt === null || now - lastTriggeredAt >= cooldownMs;
}

function evaluateSpreadHysteresis(
  st: StoredAlertRuleState,
  value: number | null,
  targetBps: number,
  cooldownMs: number,
  sourceAvailable: boolean,
  now: number,
): 'triggered' | 'recovered' | 'none' {
  const initial: AlertHysteresisSnapshot = {
    version: 1,
    active: !st.armed,
    activeSince: !st.armed ? st.lastTriggeredAt : null,
    triggeredValue: !st.armed ? st.lastValue : null,
    triggeredSourceId: null,
    lastNotifiedAt: st.lastTriggeredAt,
    lastRecoveredAt: st.armed ? st.lastTriggeredAt : null,
    lastTransitionAt: st.updatedAt > 0 ? st.updatedAt : null,
    lastTransitionAction: null,
    lastFreshSnapshotTs: null,
    lastObservedAt: null,
    lastValue: st.lastValue,
    triggerStreak: 0,
    firstTriggerHitAt: null,
    recoverStreak: 0,
    firstRecoverHitAt: null,
    consecutiveStaleCount: 0,
    lastStaleAt: null,
    lastStaleReason: null,
    triggerCount: 0,
    remindCount: 0,
    recoverCount: 0,
    staleIgnoredCount: 0,
  };
  const machine = createAlertHysteresis({
    direction: 'above',
    triggerThreshold: targetBps,
    recoverThreshold: targetBps - SPREAD_REARM_BPS,
    cooldownMs: Infinity,
    retriggerCooldownMs: cooldownMs,
  }, initial);
  const res = machine.evaluate({ value, observedAt: now, snapshotTs: now, sourceAvailable });
  if (res.action === 'triggered') return 'triggered';
  if (res.action === 'recovered') return 'recovered';
  return 'none';
}

function synchronizedBooks(now: number, ...times: (number | null)[]): boolean {
  let oldest = Infinity;
  let newest = -Infinity;
  for (const at of times) {
    if (at === null || !Number.isFinite(at) || at <= 0 || at < now - 60_000 || at > now + 5_000) return false;
    oldest = Math.min(oldest, at);
    newest = Math.max(newest, at);
  }
  return newest - oldest <= 5_000;
}

function opportunityBookAvailable(row: FundingArbOpportunityRow, now: number): boolean {
  return row.longMarketStatus === 'open' && row.shortMarketStatus === 'open' && row.cost.complete
    && row.book.openSpreadBps !== null && row.book.closeSpreadBps !== null
    && synchronizedBooks(now, row.longBidAskAt, row.shortBidAskAt);
}

// 替换双腿时，新旧组合各自同步仍可能互相错时。所有相关盘口必须能在同一时间窗成交。
function switchBookAvailable(
  row: FundingArbOpportunityRow, long: FundingArbVenueLeg, short: FundingArbVenueLeg, now: number,
): boolean {
  if (long.marketStatus !== 'open' || short.marketStatus !== 'open'
    || !synchronizedBooks(now, row.longBidAskAt, row.shortBidAskAt, long.bidAskAt, short.bidAskAt)) return false;
  const book = computeOpenCloseSpread(long, short, '1k');
  return book.openSpreadBps !== null && book.closeSpreadBps !== null
    && computeLegRoundTripCostBps(long, 'taker', '1k').totalBps !== null
    && computeLegRoundTripCostBps(short, 'taker', '1k').totalBps !== null;
}

// L228：先核对上次触发的目标，缺腿或丢失共同历史导致推荐消失，不能视作提升回落。
function previousLift(input: EvaluateAlertsInput, row: FundingArbOpportunityRow, meta: string): number | null {
  let previous: Pick<FundingArbBetterLegRecommendation, 'targetLongVenue' | 'targetShortVenue' | 'liftBasis'> & { window: FundingArbWindow };
  try {
    previous = JSON.parse(meta);
  } catch {
    return null;
  }
  const legs = input.snapshot.byAsset.get(row.assetKey);
  const long = legs?.find(l => l.venue === previous?.targetLongVenue);
  const short = legs?.find(l => l.venue === previous?.targetShortVenue);
  if (!long || !short || !switchBookAvailable(row, long, short, input.now)) return null;
  if (previous.liftBasis === 'current') return round6(short.annualized - long.annualized - row.netAnn);
  const window = previous.window;
  if (!isFundingArbWindow(window)) return null;
  const curLong = legs?.find(l => l.venue === row.longVenue);
  const curShort = legs?.find(l => l.venue === row.shortVenue);
  if (!curLong || !curShort) return null;
  if (previous.liftBasis === 'settled') {
    const pair = comparableSettlements(input.lookupSettled, window, curLong, curShort, long, short);
    return pair ? round6(pair.target - pair.current) : null;
  }
  const current = input.lookupStability(row.assetKey, curLong.venue, curShort.venue, window);
  const target = input.lookupStability(row.assetKey, long.venue, short.venue, window);
  return current?.sufficient && target?.sufficient ? round6(target.meanDiff - current.meanDiff) : null;
}

/**
 * 纯函数评估一轮全市场与自选对告警规则（严格遵循 L228：过期/缺腿/休市既不触发也不重武装）。
 */
export function evaluateFundingArbAlerts(input: EvaluateAlertsInput): EvaluateAlertsOutput {
  const { now, config, snapshot, allPairs, watchlistEvals, states, lookupStability, lookupSettled } = input;
  const watchOnly = input.scope === 'watch';
  if (!config.enabled) return { actions: [], stateUpdates: [] };

  const actions: EvaluatedAlertAction[] = [];
  const stateUpdates = new Map<string, StoredAlertRuleState>();
  const setUpdate = (next: StoredAlertRuleState) => { stateUpdates.set(next.ruleKey, next); };

  // 1) 全市场新稳定机会发现
  if (config.oppEnabled && !watchOnly) {
    const minGapDec = config.oppMinGapAnnPct / 100;
    const rearmDec = minGapDec * OPP_REARM_RATIO;
    const cooldownMs = config.oppCooldownMinutes * 60_000;
    const catSet = new Set<FundingArbCategory>(config.oppCategories);
    const venueSet = config.oppVenues.length > 0 ? new Set<FundingArbVenueId>(config.oppVenues) : null;
    const qualified: { row: FundingArbOpportunityRow; ruleKey: string }[] = [];

    for (const row of allPairs) {
      // L228：休市或缺少充分历史时，跳过且不改变 armed 状态
      if (row.historyMeanAnn === null || !opportunityBookAvailable(row, now)) continue;
      if (!catSet.has(row.category)) continue;
      if (venueSet && (!venueSet.has(row.longVenue) || !venueSet.has(row.shortVenue))) continue;

      // 榜单只生成当下费差为正的一侧。翻向后，原方向也必须按有符号的双重回落判断重武装。
      const reverse = states.get(`opp:${row.assetKey}:${row.shortVenue}:${row.longVenue}`);
      if (reverse && !reverse.armed && -row.netAnn < rearmDec && -row.historyMeanAnn < rearmDec) {
        setUpdate({ ...reverse, armed: true, lastValue: -row.netAnn, updatedAt: now });
      }
      const ruleKey = `opp:${row.assetKey}:${row.longVenue}:${row.shortVenue}`;
      const st = getState(states, ruleKey);
      const stab = row.stability;
      const gradeOk = stab?.sufficient && (
        config.oppMinGrade === 'high'
          ? stab.grade === 'high'
          : (stab.grade === 'high' || stab.grade === 'medium')
      );
      const paybackOk = config.oppMaxPaybackDays === null
        || (row.cost.complete && row.cost.paybackDays !== null && row.cost.paybackDays <= config.oppMaxPaybackDays);
      const hits = Boolean(
        gradeOk
        && stab
        && !stab.directionFlipped
        && row.historyMeanAnn >= minGapDec
        && row.netAnn >= minGapDec
        && paybackOk
        && opportunityProfitable(row),
      );

      if (hits) {
        if (st.armed && cooldownOk(st.lastTriggeredAt, cooldownMs, now)) {
          qualified.push({ row, ruleKey });
        }
      } else if (!st.armed) {
        // 迟滞重武装：仅当本对双腿在线未休市且当前与历史均回落至阈值的 80% 以下
        if (row.netAnn < rearmDec && row.historyMeanAnn < rearmDec) {
          setUpdate({ ...st, armed: true, lastValue: row.netAnn, updatedAt: now });
        }
      }
    }

    qualified.sort((a, b) => compareOpportunityRows(a.row, b.row, 'histGapDesc'));

    if (qualified.length > 0) {
      const individualCount = qualified.length <= MAX_OPP_CARDS_PER_CYCLE
        ? qualified.length
        : MAX_OPP_CARDS_PER_CYCLE - 1;
      for (let i = 0; i < individualCount; i++) {
        const { row, ruleKey } = qualified[i]!;
        const st = getState(states, ruleKey);
        const ep = st.episode ?? 0;
        const { text, card } = buildOpportunityCard(row, config.oppWindow, now);
        actions.push({
          kind: 'new_stable_opportunity',
          ruleKeys: [ruleKey],
          eventKeys: [oppEventKey(ruleKey, ep)],
          severity: 'opportunity',
          assetKey: row.assetKey,
          symbol: row.symbol,
          longVenue: row.longVenue,
          shortVenue: row.shortVenue,
          message: `发现稳定套利机会：${row.symbol} 多 ${venueDisplayName(row.longVenue)} / 空 ${venueDisplayName(row.shortVenue)}（实时 ${fmtSignedPct(row.netAnn)}，${historyText(row, config.oppWindow)}）`,
          text,
          card,
        });
        setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: row.netAnn, updatedAt: now, episode: ep + 1 });
      }

      if (qualified.length > individualCount) {
        const overflow = qualified.slice(individualCount);
        const overflowRows = overflow.map(item => item.row);
        const overflowEventKeys: string[] = [];
        for (const { row, ruleKey } of overflow) {
          const st = getState(states, ruleKey);
          const ep = st.episode ?? 0;
          overflowEventKeys.push(oppEventKey(ruleKey, ep));
          setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: row.netAnn, updatedAt: now, episode: ep + 1 });
        }
        actions.push({
          kind: 'new_stable_opportunity',
          ruleKeys: overflow.map(item => item.ruleKey),
          eventKeys: overflowEventKeys,
          renderPending: keys => opportunitySummary(
            overflowRows.filter((_, i) => keys.has(overflowEventKeys[i]!)), config.oppWindow, now,
          ),
          severity: 'opportunity',
          ...opportunitySummary(overflowRows, config.oppWindow, now),
        });
      }
    }
  }

  // 2) 自选对四类持续追踪告警
  const watchCooldownMs = config.watchCooldownMinutes * 60_000;
  const betterCooldownMs = config.watchBetterLegCooldownMinutes * 60_000;

  for (const item of watchlistEvals) {
    const rec = item.record;
    if (!rec.alertEnabled) continue;
    // L228：缺腿、过期或休市时严禁触发也严禁重武装
    if (item.status !== 'ok' || !item.opportunity || item.opportunity.anyClosed) continue;

    const row = item.opportunity;
    const watchLegs = snapshot.byAsset.get(rec.assetKey) ?? [];
    const curLongForScope = watchLegs.find(l => l.venue === rec.longVenue);
    const curShortForScope = watchLegs.find(l => l.venue === rec.shortVenue);
    const watchEpoch = rec.alertEpoch ?? 1;
    const watchScope = watchRuleScope(rec, row);

    // 2a) 费差收窄（持续 3 分钟、至少两次观测确认）
    if (config.watchGapNarrowEnabled) {
      const thPct = rec.minGapAnnPct ?? config.watchGapNarrowPct;
      const thDec = thPct / 100;
      const ruleKey = `watch:narrow:${rec.id}`;
      const st = getWatchState(states, ruleKey, watchScope, watchEpoch);
      const ep = st.episode ?? 0;
      if (row.netAnn < thDec) {
        if (st.armed) {
          const c = advanceConfirmation(parseConfirmation(st.meta), now);
          if (confirmed(c, now) && cooldownOk(st.lastTriggeredAt, watchCooldownMs, now)) {
            const minutes = Math.floor((now - c.since) / 60_000);
            const headline = `净资金费差已收窄至 ${fmtSignedPct(row.netAnn)}（低于阈值 ${thPct.toFixed(1)}%，已持续 ${minutes} 分钟）`;
            const detailLines = [
              `做多 ${venueDisplayName(row.longVenue)} ${fmtSignedPct(row.longAnn)} ｜ 做空 ${venueDisplayName(row.shortVenue)} ${fmtSignedPct(row.shortAnn)}`,
              historyText(row, config.oppWindow),
              ...(rec.note ? [`备注：${rec.note}`] : []),
            ];
            const { text, card } = buildWatchlistAlertCard({ kind: 'watch_gap_narrow', severity: 'warning', row, headline, detailLines, now });
            actions.push({
              kind: 'watch_gap_narrow',
              ruleKeys: [ruleKey],
              eventKeys: [watchEventKey(ruleKey, watchEpoch, ep)],
              retryStates: [{ ...st, lastValue: row.netAnn, meta: confirmationMeta(c), updatedAt: now, scope: watchScope, episode: ep }],
              severity: 'warning',
              assetKey: rec.assetKey,
              symbol: rec.symbol,
              longVenue: rec.longVenue,
              shortVenue: rec.shortVenue,
              message: `${rec.symbol} ${headline}`,
              text,
              card,
            });
            setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: row.netAnn, meta: null, updatedAt: now, scope: watchScope, episode: ep + 1 });
          } else {
            setUpdate({ ...st, lastValue: row.netAnn, meta: confirmationMeta(c), updatedAt: now, scope: watchScope, episode: ep });
          }
        }
      } else if (!st.armed && row.netAnn >= thDec + WATCH_NARROW_REARM_PP) {
        setUpdate({ ...st, armed: true, lastValue: row.netAnn, meta: null, updatedAt: now, scope: watchScope, episode: ep });
      } else if (st.armed && st.meta !== null) {
        setUpdate({ ...st, lastValue: row.netAnn, meta: null, updatedAt: now, scope: watchScope, episode: ep });
      }
    }

    // 2b) 方向反转（<= -2% 持续 3 分钟、至少两次观测确认，回升 >= +2% 重武装）
    if (config.watchFlipEnabled) {
      const ruleKey = `watch:flip:${rec.id}`;
      const st = getWatchState(states, ruleKey, watchScope, watchEpoch);
      const ep = st.episode ?? 0;
      if (row.netAnn <= -WATCH_FLIP_THRESHOLD) {
        if (st.armed) {
          const c = advanceConfirmation(parseConfirmation(st.meta), now);
          if (confirmed(c, now) && cooldownOk(st.lastTriggeredAt, watchCooldownMs, now)) {
            const minutes = Math.floor((now - c.since) / 60_000);
            const headline = `资金费差已持续 ${minutes} 分钟反向倒挂（当前 ${fmtSignedPct(row.netAnn)}）`;
            const detailLines = [
              `原方向（多 ${venueDisplayName(row.longVenue)} / 空 ${venueDisplayName(row.shortVenue)}）现转为净付资金费`,
              `做多腿 ${fmtSignedPct(row.longAnn)} ｜ 做空腿 ${fmtSignedPct(row.shortAnn)}`,
              ...(rec.note ? [`备注：${rec.note}`] : []),
            ];
            const { text, card } = buildWatchlistAlertCard({ kind: 'watch_direction_flip', severity: 'critical', row, headline, detailLines, now });
            actions.push({
              kind: 'watch_direction_flip',
              ruleKeys: [ruleKey],
              eventKeys: [watchEventKey(ruleKey, watchEpoch, ep)],
              retryStates: [{ ...st, lastValue: row.netAnn, meta: confirmationMeta(c, true), updatedAt: now, scope: watchScope, episode: ep }],
              severity: 'critical',
              assetKey: rec.assetKey,
              symbol: rec.symbol,
              longVenue: rec.longVenue,
              shortVenue: rec.shortVenue,
              message: `${rec.symbol} ${headline}`,
              text,
              card,
            });
            setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: row.netAnn, meta: null, updatedAt: now, scope: watchScope, episode: ep + 1 });
          } else {
            setUpdate({ ...st, lastValue: row.netAnn, meta: confirmationMeta(c, true), updatedAt: now, scope: watchScope, episode: ep });
          }
        }
      } else if (!st.armed && row.netAnn >= WATCH_FLIP_THRESHOLD) {
        setUpdate({ ...st, armed: true, lastValue: row.netAnn, meta: null, updatedAt: now, scope: watchScope, episode: ep });
      } else if (st.armed && st.meta !== null) {
        setUpdate({ ...st, lastValue: row.netAnn, meta: null, updatedAt: now, scope: watchScope, episode: ep });
      }
    }

    // 2c) 同币更优腿推荐
    if (config.watchBetterLegEnabled && opportunityBookAvailable(row, now)) {
      const ruleKey = `watch:better:${rec.id}`;
      const st = getWatchState(states, ruleKey, watchScope, watchEpoch);
      const ep = st.episode ?? 0;
      const legs = watchLegs;
      const curLong = curLongForScope;
      const curShort = curShortForScope;
      if (curLong && curShort && curLong.marketStatus !== 'closed' && curShort.marketStatus !== 'closed') {
        const deltaDec = config.watchBetterLegDeltaPct / 100;
        let highestLift: number | null = null;
        const bestAlt = evaluateBetterLegRecommendation(curLong, curShort, legs, {
          window: config.oppWindow,
          execMode: 'taker',
          varTier: '1k',
          lookupStability,
          lookupSettled,
          minLiftAnn: 0,
          accept: (candidate, long, short) => {
            if (!switchBookAvailable(row, long, short, now)) return false;
            // 迟滞沿用全部候选中的最大提升，触发只在合格候选中取优。
            highestLift = Math.max(highestLift ?? 0, candidate.liftAnn);
            return candidate.liftAnn >= deltaDec
              && (candidate.targetGrade === 'high' || candidate.targetGrade === 'medium')
              && candidate.costComplete
              && candidate.switchPaybackDays !== null
              && candidate.switchPaybackDays <= config.watchBetterLegMaxPaybackDays;
          },
        });
        if (bestAlt) {
          if (st.armed && cooldownOk(st.lastTriggeredAt, betterCooldownMs, now)) {
            const targetDesc = `多 ${venueDisplayName(bestAlt.targetLongVenue)} / 空 ${venueDisplayName(bestAlt.targetShortVenue)}`;
            const basis = bestAlt.liftBasis === 'current' ? FUNDING_ARB_BASIS_LABEL.current
              : `${config.oppWindow} ${FUNDING_ARB_BASIS_LABEL[bestAlt.liftBasis]}`;
            const headline = `发现更优组合：${targetDesc}（按${basis}，净年化提升 ${fmtSignedPct(bestAlt.liftAnn)}）`;
            const detailLines = [
              `目标实时净年化 ${fmtSignedPct(bestAlt.targetNetAnn)} ｜ ${config.oppWindow} ${stabilitySourceLabel(bestAlt.targetStabilitySource)}稳定度 ${gradeText(bestAlt.targetGrade)}`,
              `换腿成本估算 ${bestAlt.switchCostBps !== null ? `${bestAlt.switchCostBps.toFixed(1)} bp` : '—'} ｜ 切换回本 ${fmtDays(bestAlt.switchPaybackDays)}`,
              ...(rec.note ? [`备注：${rec.note}`] : []),
            ];
            const { text, card } = buildWatchlistAlertCard({
              kind: 'watch_better_leg',
              severity: 'opportunity',
              row,
              headline,
              detailLines,
              now,
              betterLeg: bestAlt,
            });
            actions.push({
              kind: 'watch_better_leg',
              ruleKeys: [ruleKey],
              eventKeys: [watchEventKey(ruleKey, watchEpoch, ep)],
              severity: 'opportunity',
              assetKey: rec.assetKey,
              symbol: rec.symbol,
              longVenue: bestAlt.targetLongVenue,
              shortVenue: bestAlt.targetShortVenue,
              message: `${rec.symbol} ${headline}`,
              text,
              card,
            });
            const { targetLongVenue, targetShortVenue, liftBasis } = bestAlt;
            const meta = JSON.stringify({ targetLongVenue, targetShortVenue, liftBasis, window: config.oppWindow });
            setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: bestAlt.liftAnn, meta, updatedAt: now, scope: watchScope, episode: ep + 1 });
          }
        } else if (!st.armed && (highestLift ?? 0) < deltaDec * BETTER_LEG_REARM_RATIO) {
          // 旧版未保存目标时也需要有效候选。新触发须用原目标、窗口和数据来源证实回落。
          const lift = st.meta ? previousLift(input, row, st.meta) : highestLift;
          if (lift !== null && lift < deltaDec * BETTER_LEG_REARM_RATIO) {
            setUpdate({ ...st, armed: true, lastValue: lift, updatedAt: now, scope: watchScope, episode: ep });
          }
        }
      }
    }

    // 2d) 开/平仓实时基差达标（仅新鲜盘口且通过 0.5x–2.0x 防护时评估，5bp 迟滞）
    if (config.watchSpreadEnabled) {
      const spreadSourceOk = !row.book.ratioGuarded;
      if (rec.openSpreadTargetBps !== null) {
        const ruleKey = `watch:open:${rec.id}`;
        const st = getWatchState(states, ruleKey, watchScope, watchEpoch);
        const ep = st.episode ?? 0;
        const val = row.book.openSpreadBps;
        const outcome = evaluateSpreadHysteresis(st, val, rec.openSpreadTargetBps, watchCooldownMs, spreadSourceOk, now);
        if (outcome === 'triggered' && val !== null) {
          const headline = `开仓基差达标：${fmtBps(val)}（目标 >= ${fmtBps(rec.openSpreadTargetBps)}）`;
          const detailLines = [
            `实时净年化 ${fmtSignedPct(row.netAnn)} ｜ 平仓基差 ${fmtBps(row.book.closeSpreadBps)}`,
            ...(row.book.crossCurrency ? [`提示：${row.book.note}`] : []),
            ...(rec.note ? [`备注：${rec.note}`] : []),
          ];
          const { text, card } = buildWatchlistAlertCard({ kind: 'watch_open_spread', severity: 'opportunity', row, headline, detailLines, now });
          actions.push({
            kind: 'watch_open_spread',
            ruleKeys: [ruleKey],
            eventKeys: [watchEventKey(ruleKey, watchEpoch, ep)],
            severity: 'opportunity',
            assetKey: rec.assetKey,
            symbol: rec.symbol,
            longVenue: rec.longVenue,
            shortVenue: rec.shortVenue,
            message: `${rec.symbol} ${headline}`,
            text,
            card,
          });
          setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: val, updatedAt: now, scope: watchScope, episode: ep + 1 });
        } else if (outcome === 'recovered' && val !== null) {
          setUpdate({ ...st, armed: true, lastValue: val, updatedAt: now, scope: watchScope, episode: ep });
        }
      }

      if (rec.closeSpreadTargetBps !== null) {
        const ruleKey = `watch:close:${rec.id}`;
        const st = getWatchState(states, ruleKey, watchScope, watchEpoch);
        const ep = st.episode ?? 0;
        const val = row.book.closeSpreadBps;
        const outcome = evaluateSpreadHysteresis(st, val, rec.closeSpreadTargetBps, watchCooldownMs, spreadSourceOk, now);
        if (outcome === 'triggered' && val !== null) {
          const headline = `平仓基差达标：${fmtBps(val)}（目标 >= ${fmtBps(rec.closeSpreadTargetBps)}）`;
          const detailLines = [
            `实时净年化 ${fmtSignedPct(row.netAnn)} ｜ 开仓基差 ${fmtBps(row.book.openSpreadBps)}`,
            ...(row.book.crossCurrency ? [`提示：${row.book.note}`] : []),
            ...(rec.note ? [`备注：${rec.note}`] : []),
          ];
          const { text, card } = buildWatchlistAlertCard({ kind: 'watch_close_spread', severity: 'info', row, headline, detailLines, now });
          actions.push({
            kind: 'watch_close_spread',
            ruleKeys: [ruleKey],
            eventKeys: [watchEventKey(ruleKey, watchEpoch, ep)],
            severity: 'info',
            assetKey: rec.assetKey,
            symbol: rec.symbol,
            longVenue: rec.longVenue,
            shortVenue: rec.shortVenue,
            message: `${rec.symbol} ${headline}`,
            text,
            card,
          });
          setUpdate({ ...st, armed: false, lastTriggeredAt: now, lastValue: val, updatedAt: now, scope: watchScope, episode: ep + 1 });
        } else if (outcome === 'recovered' && val !== null) {
          setUpdate({ ...st, armed: true, lastValue: val, updatedAt: now, scope: watchScope, episode: ep });
        }
      }
    }
  }

  return { actions, stateUpdates: [...stateUpdates.values()] };
}
