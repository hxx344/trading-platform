// Feishu Card JSON 2.0 renderer for the concise incremental daily AI report (docs/daily-report.md).
// Strictly reuses production-verified Card 2.0 primitives from src/service/feishu-card.ts (div/plain_text,
// column_set, hr; no markdown/collapsible_panel), binds exact server net-worth KPIs, omits silent/empty sections
// for 15-second scanning, preserves compatibility with archived v1 reports, and enforces MAX_DAILY_CARD_BYTES.
import {
  buildFeishuCard,
  cardColumns,
  cardDivider,
  cardMetric,
  cardText,
  utf8ByteLength,
  type FeishuCardTemplate,
  type FeishuColumnBackground,
  type FeishuTextColor,
} from '../service/feishu-card.ts';
import type { DailyReportPriority, DailyReportRecord, DailyReportStatus } from './schema.ts';

/** Feishu allows up to 20 KB per card POST; reserve margin for signing fields and footer. */
export const MAX_DAILY_CARD_BYTES = 17_400;

const STATUS_META: Record<DailyReportStatus, { label: string; template: FeishuCardTemplate; color: FeishuTextColor }> = {
  healthy: { label: '平稳', template: 'green', color: 'green' },
  attention: { label: '需留意', template: 'blue', color: 'blue' },
  warning: { label: '预警', template: 'orange', color: 'orange' },
  critical: { label: '严重异常', template: 'red', color: 'red' },
};

const PRIORITY_META: Record<DailyReportPriority, { label: string; color: FeishuTextColor }> = {
  high: { label: '高优', color: 'red' },
  medium: { label: '关注', color: 'orange' },
  low: { label: '提示', color: 'grey' },
};

const STATUS_ORDER: Record<DailyReportStatus, number> = {
  critical: 0,
  warning: 1,
  attention: 2,
  healthy: 3,
};

const clean = (value: string, maxLen = 240): string => {
  const s = value.replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
};

const fmtUsd = (value: number | null, signed = false): string => {
  if (value === null) return '待同步';
  const sign = signed && value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const stampChina = (ms: number): string => {
  const t = new Date(ms + 8 * 3_600_000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${two(t.getUTCMonth() + 1)}-${two(t.getUTCDate())} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())} UTC+8`;
};

function buildNetWorthElements(record: DailyReportRecord): unknown[] {
  const nw = record.facts.netWorth;
  const elements: unknown[] = [];
  if (nw.status === 'ok') {
    const noDailyBaseline = nw.noSnapshot || nw.dailyChangeUsd === null;
    const chg = nw.dailyChangeUsd;
    const chgColor: FeishuTextColor = chg === null ? 'default' : chg > 0 ? 'green' : chg < 0 ? 'red' : 'default';
    const pctText = nw.dailyChangePct !== null ? ` (${nw.dailyChangePct > 0 ? '+' : ''}${nw.dailyChangePct.toFixed(2)}%)` : '';
    const titleLeft = noDailyBaseline ? '当前实时账本净值 · USD' : `快照总净值（${nw.snapshotDate?.slice(5) ?? '--'}）· USD`;
    const chgLabel = nw.noSnapshot
      ? '较前日变动（无历史快照）'
      : noDailyBaseline
        ? `较前日变动（仅单日快照 ${nw.snapshotDate?.slice(5) ?? ''}）`
        : nw.previousDate
          ? `较 ${nw.previousDate.slice(5)} 日变动${nw.gapDays && nw.gapDays > 1 ? ` · 跨${nw.gapDays}天` : ''}`
          : '较前日净值变动';

    const leftSubParts = [
      ...(nw.heldUsd !== null ? [`持有 ${fmtUsd(nw.heldUsd)}`] : []),
      ...(nw.withdrawnUsd !== null ? [`出金 ${fmtUsd(nw.withdrawnUsd)}`] : []),
      ...(!noDailyBaseline && nw.liveAdjustedUsd !== null && nw.adjustedUsd !== null && Math.abs(nw.liveAdjustedUsd - nw.adjustedUsd) >= 0.01
        ? [`实时 ${fmtUsd(nw.liveAdjustedUsd)}`]
        : []),
    ];
    const rightSubParts = [
      ...(nw.knownPositionChangeUsd !== null ? [`持仓贡献 ${fmtUsd(nw.knownPositionChangeUsd, true)}`] : []),
      ...(nw.knownCashFlowUsd !== null
        ? [`资金流 ${fmtUsd(nw.knownCashFlowUsd, true)}`]
        : nw.cashFlowStatus === 'none'
          ? ['已登记资金流 0.00']
          : []),
      ...(nw.unexplainedUsd !== null && (Math.abs(nw.unexplainedUsd) >= 10 || nw.partial)
        ? [`未解释 ${fmtUsd(nw.unexplainedUsd, true)}`]
        : []),
    ];

    elements.push(cardColumns([
      cardMetric(titleLeft, fmtUsd(nw.adjustedUsd), {
        size: 'heading-1',
        sub: leftSubParts.length ? leftSubParts.join(' · ') : null,
      }),
      cardMetric(chgLabel, noDailyBaseline ? '无基线' : `${fmtUsd(chg, true)}${pctText}`, {
        size: 'heading-1',
        color: chgColor,
        sub: rightSubParts.length ? rightSubParts.join(' · ') : null,
      }),
    ], { background: 'grey', padding: '10px', flexMode: 'bisect' }));

    if (noDailyBaseline || nw.staleSnapshot || nw.partial) {
      const warns: string[] = [];
      if (nw.noSnapshot) warns.push('尚无历史日快照，仅展示当前实时账本净值');
      else if (noDailyBaseline) warns.push(`仅有单日快照（${nw.snapshotDate}），尚无前日对比基线，当前数值为实时账本估值`);
      else if (nw.staleSnapshot) warns.push(`最新资产快照日为 ${nw.snapshotDate}（非今日）`);
      if (nw.partial) warns.push('含缺失估值项，未解释差额非交易收益');
      elements.push(cardText(`口径提示：${warns.join('；')}`, 'notation', 'orange'));
    }
  } else {
    const reason = nw.status === 'disabled'
      ? '资产账本未配置'
      : nw.status === 'not_imported'
        ? '资产账本尚未导入'
        : `资产账本读取失败（${clean(nw.error ?? '未知原因', 80)}）`;
    elements.push(cardText(`净值日变动：${reason}`, 'notation', nw.status === 'unavailable' ? 'orange' : 'grey'));
  }

  const nwSummary = clean(record.output.netWorthSummary ?? '', 260);
  if (nwSummary) {
    elements.push(cardText(nwSummary, 'normal', 'default'));
  }
  return elements;
}

function buildSummaryLine(record: DailyReportRecord, metaLabel: string): string {
  const nw = record.facts.netWorth;
  let deltaBrief = '';
  if (nw.status === 'ok' && !nw.noSnapshot && nw.dailyChangeUsd !== null) {
    const pct = nw.dailyChangePct !== null ? ` (${nw.dailyChangePct > 0 ? '+' : ''}${nw.dailyChangePct.toFixed(2)}%)` : '';
    deltaBrief = ` ${fmtUsd(nw.dailyChangeUsd, true)}${pct}`;
  }
  const head = clean(record.output.headline, 72);
  return `${record.reportDate}${deltaBrief} · ${head || metaLabel}`;
}

/** Builds a compact, high-scannability Feishu Card JSON 2.0 payload for a generated daily AI report. */
export function dailyReportCard(record: DailyReportRecord, now = record.createdAt): Record<string, unknown> {
  const out = record.output;
  const meta = STATUS_META[out.overallStatus];
  const isV2 = out.formatVersion === 2;
  const actionCount = out.actionItems.length;

  const bannerBg: FeishuColumnBackground = out.overallStatus === 'critical'
    ? 'red-50'
    : out.overallStatus === 'warning'
      ? 'yellow-50'
      : out.overallStatus === 'attention'
        ? 'blue-50'
        : actionCount === 0
          ? 'green-50'
          : 'blue-50';

  const headlineElements: unknown[] = [
    cardText(clean(out.headline, 140), 'heading', meta.color === 'green' ? 'default' : meta.color),
  ];
  const execText = clean(out.executiveSummary ?? '', 360);
  if (execText) {
    headlineElements.push(cardText(execText, 'normal', 'default'));
  }
  const yesterdayText = clean(out.yesterdayComparison ?? '', 240);
  if (yesterdayText) {
    headlineElements.push(cardText(`较昨日：${yesterdayText}`, 'notation', 'grey'));
  }
  if (actionCount === 0) {
    headlineElements.push(cardText('✓ 今日无需操作', 'notation', 'green'));
  }

  const core: unknown[] = [
    ...buildNetWorthElements(record),
    cardColumns([headlineElements], { background: bannerBg, padding: '10px', flexMode: 'none' }),
  ];

  const optionalBlocks: unknown[][] = [];

  // 1) Actionable items right after the headline banner
  if (actionCount > 0) {
    const items = [...out.actionItems]
      .sort((a, b) => (a.priority === 'high' ? 0 : a.priority === 'medium' ? 1 : 2) - (b.priority === 'high' ? 0 : b.priority === 'medium' ? 1 : 2));
    optionalBlocks.push([
      cardDivider(),
      cardText(`今日待办（${items.length}）`, 'heading', 'default'),
      ...items.map(item => {
        const pm = PRIORITY_META[item.priority];
        return cardText(`[${pm.label}] ${clean(item.title, 80)}：${clean(item.detail, 180)}`, 'normal', pm.color);
      }),
    ]);
  }

  // 2) System health only when abnormal (silent when healthy to eliminate routine ops noise)
  if (out.systemHealth.status !== 'healthy') {
    const sysMeta = STATUS_META[out.systemHealth.status];
    const sysSummary = clean(out.systemHealth.summary ?? '', 220);
    const sysEls: unknown[] = [
      cardDivider(),
      cardText(`系统异常 · ${sysMeta.label}`, 'heading', sysMeta.color),
    ];
    if (sysSummary) sysEls.push(cardText(sysSummary, 'normal', 'default'));
    for (const h of out.systemHealth.highlights.slice(0, 4)) {
      const text = clean(h, 150);
      if (text) sysEls.push(cardText(`· ${text}`, 'notation', 'default'));
    }
    optionalBlocks.push(sysEls);
  }

  // 2.5) Deterministic abnormal fills / slippage / residual-leg review (when present)
  const execReview = record.facts.executionReview ?? [];
  if (execReview.length > 0) {
    optionalBlocks.push([
      cardDivider(),
      cardText(`异常成交与残腿复盘（${execReview.length}）`, 'heading', 'orange'),
      ...execReview.slice(0, 6).map(item => cardText(
        `[${item.severity === 'high' ? '高优' : '关注'}] ${clean(item.label, 32)}：${clean(item.summary, 140)}`,
        'notation',
        item.severity === 'high' ? 'red' : 'orange',
      )),
    ]);
  }

  // 3) Strategy highlights: abnormal first; v2 only includes notable modules, v1 healthy modules compressed to 1-line rows
  const sortedStrategies = [...out.strategySections]
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  const abnormalStrategies = sortedStrategies.filter(sec => sec.status !== 'healthy');
  const healthyStrategies = sortedStrategies.filter(sec => sec.status === 'healthy');

  for (const [idx, sec] of abnormalStrategies.entries()) {
    const sm = STATUS_META[sec.status];
    const block: unknown[] = [
      ...(idx === 0 ? [cardDivider()] : []),
      cardText(`${clean(sec.module, 48)} · ${sm.label}`, 'heading', sm.color),
      cardText(clean(sec.summary, 220), 'normal', 'default'),
      ...(sec.keyMetrics.length ? [cardText(sec.keyMetrics.slice(0, 4).map(m => clean(m, 72)).join(' · '), 'notation', 'grey')] : []),
    ];
    optionalBlocks.push(block);
  }

  if (healthyStrategies.length > 0) {
    const sectionTitle = isV2 ? '策略变动速览' : `其余运行正常模块（${healthyStrategies.length}）`;
    for (const [idx, sec] of healthyStrategies.entries()) {
      const metricsText = sec.keyMetrics.length ? `（${sec.keyMetrics.slice(0, 3).map(m => clean(m, 60)).join(' · ')}）` : '';
      const line = `· ${clean(sec.module, 40)}：${clean(sec.summary, 180)}${metricsText}`;
      const block: unknown[] = [
        ...(idx === 0 ? [cardDivider(), cardText(sectionTitle, 'heading', 'grey')] : []),
        cardText(line, isV2 ? 'normal' : 'notation', isV2 ? 'default' : 'grey'),
      ];
      optionalBlocks.push(block);
    }
  }

  // 3.5) Per-strategy available PnL attribution rollup (omitted on silent v2 quiet days)
  const pnlRows = record.facts.pnlAttribution ?? [];
  const showPnlBlock = pnlRows.length > 0 && (
    !isV2
    || out.overallStatus !== 'healthy'
    || actionCount > 0
    || abnormalStrategies.length > 0
    || healthyStrategies.length > 0
    || (record.facts.executionReview?.length ?? 0) > 0
    || Boolean(clean(out.executiveSummary ?? '', 1))
  );
  if (showPnlBlock) {
    optionalBlocks.push([
      cardDivider(),
      cardText('分策略盈亏参考（各策略原口径）', 'heading', 'grey'),
      ...pnlRows.slice(0, 6).map(r => {
        const unit = r.currency?.trim() || 'USD';
        if (r.module === 'exdivArb' && r.realizedBasis !== 'gross') {
          return cardText(`· 除息套利（旧版混合口径）：${fmtUsd(r.realizedUsd, true)} ${unit}，净额未知`, 'notation', 'grey');
        }
        const val = r.realizedBasis === 'gross' && r.realizedUsd !== null
          ? `毛额 ${fmtUsd(r.realizedUsd, true)} ${unit}${r.netUsd === null ? '' : '，净额 ' + fmtUsd(r.netUsd, true) + ' ' + unit}`
          : r.netUsd !== null ? `${fmtUsd(r.netUsd, true)} ${unit}` : '待同步';
        const extra = r.note ? ` · ${clean(r.note, 48)}` : '';
        return cardText(`· ${clean(r.label, 24)}（${clean(r.window, 20)}）：${val}${extra}`, 'notation', 'grey');
      }),
    ]);
  }

  // 4) Opportunities & high-relevance news (omitted completely when empty)
  const mn = out.marketAndNews;
  const mnSummary = clean(mn.summary ?? '', 200);
  const opps = mn.opportunities.slice(0, 3).map(o => clean(o, 150)).filter(Boolean);
  const news = mn.newsHighlights.slice(0, 2).map(n => clean(n, 150)).filter(Boolean);
  if (mnSummary || opps.length > 0 || news.length > 0) {
    const title = opps.length > 0 && news.length === 0
      ? '交易机会'
      : opps.length === 0 && news.length > 0
        ? '强相关快讯'
        : '交易机会与快讯';
    optionalBlocks.push([
      cardDivider(),
      cardText(title, 'heading', 'default'),
      ...(mnSummary ? [cardText(mnSummary, 'normal', 'default')] : []),
      ...opps.map(o => cardText(`机会 · ${o}`, 'notation', 'blue')),
      ...news.map(n => cardText(`快讯 · ${n}`, 'notation', 'grey')),
    ]);
  }

  // 5) Footer: optional concrete risk note + ultra-compact 1-line metadata
  const riskText = clean(out.riskNotes ?? '', 220);
  const footer: unknown[] = [
    cardDivider(),
    ...(riskText ? [cardText(`风险提示：${riskText}`, 'notation', 'orange')] : []),
    cardText(
      `采集 ${record.facts.moduleCounts.ok}/${record.facts.moduleCounts.enabled} 正常 · 异常日志 ${record.facts.problemLogCount24h} 条 · ${record.trigger === 'scheduled' ? '定时' : '手动'}${record.model ? ` · ${record.model}` : ''} · 详情 #/daily-report`,
      'notation',
      'grey',
    ),
  ];

  const baseSubtitle = `${stampChina(now)} · ${actionCount > 0 ? `需处理 ${actionCount} 项` : '今日无需操作'}`;
  const card = buildFeishuCard({
    template: meta.template,
    title: `AI 日报 · ${record.reportDate}（${meta.label}）`,
    subtitle: baseSubtitle,
    summary: buildSummaryLine(record, meta.label),
    elements: [],
  });

  const omitNote = (count: number) => cardText(`另有 ${count} 项已折叠，完整版请在平台「AI 每日汇报」页查看。`, 'notation', 'grey');

  let elements = [...core];
  let omitted = 0;
  const body = card.body as { elements: unknown[] };
  for (let i = 0; i < optionalBlocks.length; i += 1) {
    const block = optionalBlocks[i]!;
    const remainingAfter = optionalBlocks.length - i - 1;
    const candidate = [...elements, ...block];
    // Reserve fold-notice bytes whenever later blocks might still be omitted so payload strictly stays <= MAX_DAILY_CARD_BYTES.
    body.elements = remainingAfter > 0 || omitted > 0
      ? [...candidate, omitNote(omitted + Math.max(1, remainingAfter)), ...footer]
      : [...candidate, ...footer];
    if (utf8ByteLength(JSON.stringify(card)) <= MAX_DAILY_CARD_BYTES) {
      elements = candidate;
    } else {
      // Stop on first overflow so lower-priority blocks never overtake higher-priority ones or render headless rows.
      omitted += optionalBlocks.length - i;
      break;
    }
  }
  if (omitted > 0) {
    elements.push(omitNote(omitted));
  }
  body.elements = [...elements, ...footer];
  return card;
}

/** Builds a lightweight verification card for the "send test card" button in the UI. */
export function dailyReportTestCard(now = Date.now()): Record<string, unknown> {
  return buildFeishuCard({
    template: 'turquoise',
    title: 'AI 每日汇报 · 独立机器人测试成功',
    subtitle: stampChina(now),
    summary: 'AI 每日汇报机器人连通性测试',
    elements: [
      cardText('已成功连通独立的飞书日报机器人。后续每日 AI 汇报将仅发送至此机器人，不占用告警或定时摘要群。', 'normal', 'default'),
      cardText('可在平台「AI 每日汇报」页配置每日发送时间（默认 12:00 UTC+8）或手动触发生成。', 'notation', 'grey'),
    ],
  });
}
