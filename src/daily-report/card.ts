// Feishu Card JSON 2.0 renderer for the platform-wide daily AI report (docs/daily-report.md).
// Directly binds server-computed exact net worth facts in the top KPI header so numeric facts never drift,
// prioritizes abnormal modules/actions first, and strictly enforces MAX_DAILY_CARD_BYTES (including any fold notice).
import type { DailyReportPriority, DailyReportRecord, DailyReportStatus } from './schema.ts';

/** Feishu allows up to 20 KB per card POST; reserve margin for signing fields and footer. */
export const MAX_DAILY_CARD_BYTES = 17_400;

const STATUS_META: Record<DailyReportStatus, { label: string; template: string; color: string }> = {
  healthy: { label: '运行正常', template: 'green', color: 'green' },
  attention: { label: '需留意', template: 'blue', color: 'blue' },
  warning: { label: '预警', template: 'orange', color: 'orange' },
  critical: { label: '严重异常', template: 'red', color: 'red' },
};

const PRIORITY_META: Record<DailyReportPriority, { label: string; color: string }> = {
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

const clean = (value: string, maxLen = 280): string => {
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

const label = (content: string, size = 'normal', color = 'default') => ({
  tag: 'div',
  text: { tag: 'plain_text', content, text_size: size, text_color: color },
});

const columns = (parts: unknown[][], background = 'default', padding = '0px') => ({
  tag: 'column_set',
  flex_mode: parts.length === 2 ? 'bisect' : 'none',
  horizontal_spacing: '12px',
  background_style: background,
  columns: parts.map(elements => ({
    tag: 'column',
    width: 'weighted',
    weight: 1,
    background_style: background,
    vertical_align: 'top',
    vertical_spacing: '4px',
    padding,
    elements,
  })),
});

const metric = (title: string, value: string, size = 'heading-2', color = 'default') => [
  label(title, 'notation', 'grey'),
  label(value, size, color),
];

function buildNetWorthElements(record: DailyReportRecord): unknown[] {
  const nw = record.facts.netWorth;
  const elements: unknown[] = [];
  if (nw.status === 'ok') {
    const noDailyBaseline = nw.noSnapshot || nw.dailyChangeUsd === null;
    const chg = nw.dailyChangeUsd;
    const chgColor = chg === null ? 'default' : chg > 0 ? 'green' : chg < 0 ? 'red' : 'default';
    const pctText = nw.dailyChangePct !== null ? ` (${nw.dailyChangePct > 0 ? '+' : ''}${nw.dailyChangePct.toFixed(2)}%)` : '';
    const titleLeft = noDailyBaseline ? '当前实时账本净值 · USD' : `快照总净值（${nw.snapshotDate?.slice(5) ?? '--'}）· USD`;
    const chgLabel = nw.noSnapshot
      ? '较前日变动（无历史快照）'
      : noDailyBaseline
        ? `较前日变动（仅单日快照 ${nw.snapshotDate?.slice(5) ?? ''}）`
        : nw.previousDate
          ? `较 ${nw.previousDate.slice(5)} 日变动${nw.gapDays && nw.gapDays > 1 ? ` · 跨${nw.gapDays}天` : ''}`
          : '较前日净值变动';
    elements.push(columns([
      metric(titleLeft, fmtUsd(nw.adjustedUsd), 'heading-1', 'default'),
      metric(chgLabel, noDailyBaseline ? '无基线' : `${fmtUsd(chg, true)}${pctText}`, 'heading-1', chgColor),
    ], 'grey-50', '10px'));
    const detailParts = [
      ...(nw.heldUsd !== null ? [`持有 ${fmtUsd(nw.heldUsd)}`] : []),
      ...(nw.withdrawnUsd !== null ? [`出金 ${fmtUsd(nw.withdrawnUsd)}`] : []),
      ...(!noDailyBaseline && nw.liveAdjustedUsd !== null && nw.adjustedUsd !== null && Math.abs(nw.liveAdjustedUsd - nw.adjustedUsd) >= 0.01
        ? [`实时账本 ${fmtUsd(nw.liveAdjustedUsd)}`]
        : []),
      ...(nw.knownCashFlowUsd !== null
        ? [`已知资金流 ${fmtUsd(nw.knownCashFlowUsd, true)}`]
        : nw.cashFlowStatus === 'none'
          ? ['已登记资金流 0.00']
          : []),
      ...(nw.knownPositionChangeUsd !== null ? [`已知持仓贡献 ${fmtUsd(nw.knownPositionChangeUsd, true)}`] : []),
      ...(nw.unexplainedUsd !== null ? [`未解释差额 ${fmtUsd(nw.unexplainedUsd, true)}`] : []),
    ];
    if (detailParts.length) {
      elements.push(label(detailParts.join(' · '), 'notation', 'grey'));
    }
    if (noDailyBaseline || nw.staleSnapshot || nw.partial) {
      const warns: string[] = [];
      if (nw.noSnapshot) warns.push('尚无历史日快照，仅展示当前实时账本净值');
      else if (noDailyBaseline) warns.push(`仅有单日快照（${nw.snapshotDate}），尚无前日对比基线，当前数值为实时账本估值`);
      else if (nw.staleSnapshot) warns.push(`最新资产快照日为 ${nw.snapshotDate}（非今日）`);
      if (nw.partial) warns.push('含缺失估值项，未解释差额非交易收益');
      elements.push(label(`口径提示：${warns.join('；')}`, 'notation', 'orange'));
    }
  } else {
    const reason = nw.status === 'disabled'
      ? '资产账本未配置'
      : nw.status === 'not_imported'
        ? '资产账本尚未导入'
        : `资产账本读取失败（${clean(nw.error ?? '未知原因', 80)}）`;
    elements.push(label(`净值日变动：${reason}`, 'notation', nw.status === 'unavailable' ? 'orange' : 'grey'));
  }
  if (record.output.netWorthSummary) {
    elements.push(label(clean(record.output.netWorthSummary, 320), 'normal'));
  }
  return elements;
}

/** Builds a Feishu Card JSON 2.0 payload for a generated daily AI report. */
export function dailyReportCard(record: DailyReportRecord, now = record.createdAt): Record<string, unknown> {
  const meta = STATUS_META[record.output.overallStatus];
  const core: unknown[] = [
    ...buildNetWorthElements(record),
    { tag: 'hr' },
    label(clean(record.output.headline, 140), 'heading', meta.color === 'green' ? 'default' : meta.color),
    label(clean(record.output.executiveSummary, 500), 'normal'),
    label(`昨日对比：${clean(record.output.yesterdayComparison, 260)}`, 'notation', 'grey'),
  ];

  const optionalBlocks: unknown[][] = [];

  if (record.output.actionItems.length > 0) {
    const items = [...record.output.actionItems]
      .sort((a, b) => (a.priority === 'high' ? 0 : a.priority === 'medium' ? 1 : 2) - (b.priority === 'high' ? 0 : b.priority === 'medium' ? 1 : 2));
    optionalBlocks.push([
      { tag: 'hr' },
      label(`待关注与行动建议（${items.length}）`, 'heading'),
      ...items.map(item => {
        const pm = PRIORITY_META[item.priority];
        return label(`[${pm.label}] ${clean(item.title, 80)}：${clean(item.detail, 180)}`, 'normal', pm.color);
      }),
    ]);
  }

  const sysMeta = STATUS_META[record.output.systemHealth.status];
  optionalBlocks.push([
    { tag: 'hr' },
    label(`系统健康 · ${sysMeta.label}`, 'heading', sysMeta.color === 'green' ? 'default' : sysMeta.color),
    label(clean(record.output.systemHealth.summary, 260), 'normal'),
    ...record.output.systemHealth.highlights.slice(0, 5).map(h => label(`· ${clean(h, 160)}`, 'notation')),
  ]);

  const sortedStrategies = [...record.output.strategySections]
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  for (const sec of sortedStrategies) {
    const sm = STATUS_META[sec.status];
    optionalBlocks.push([
      { tag: 'hr' },
      label(`${clean(sec.module, 48)} · ${sm.label}`, 'heading', sm.color === 'green' ? 'default' : sm.color),
      label(clean(sec.summary, 240), 'normal'),
      ...(sec.keyMetrics.length ? [label(sec.keyMetrics.slice(0, 4).map(m => clean(m, 80)).join(' · '), 'notation', 'grey')] : []),
    ]);
  }

  const mn = record.output.marketAndNews;
  if (mn.summary || mn.opportunities.length || mn.newsHighlights.length) {
    optionalBlocks.push([
      { tag: 'hr' },
      label('市场机会与快讯', 'heading'),
      ...(mn.summary ? [label(clean(mn.summary, 240), 'normal')] : []),
      ...mn.opportunities.slice(0, 4).map(o => label(`机会 · ${clean(o, 150)}`, 'notation')),
      ...mn.newsHighlights.slice(0, 4).map(n => label(`快讯 · ${clean(n, 150)}`, 'notation', 'grey')),
    ]);
  }

  const footer: unknown[] = [
    { tag: 'hr' },
    label(`风险提示：${clean(record.output.riskNotes, 260)}`, 'notation', 'grey'),
    label(
      `采集模块 ${record.facts.moduleCounts.ok}/${record.facts.moduleCounts.enabled} 正常 · 问题日志 ${record.facts.problemLogCount24h} 条 · ${record.trigger === 'scheduled' ? '定时汇报' : '手动生成'}${record.model ? ` · ${record.model}` : ''} · 完整归档见平台 #/daily-report`,
      'notation',
      'grey',
    ),
  ];

  const card = {
    schema: '2.0',
    config: { summary: { content: `AI 每日汇报 ${record.reportDate} · ${meta.label}` } },
    header: {
      template: meta.template,
      title: { tag: 'plain_text', content: `AI 每日汇报 · ${record.reportDate}（${meta.label}）` },
      subtitle: { tag: 'plain_text', content: stampChina(now) },
    },
    body: {
      direction: 'vertical',
      padding: '16px',
      vertical_spacing: '10px',
      elements: [] as unknown[],
    },
  };

  const omitNote = (count: number) => label(`另有 ${count} 个次要模块已折叠，完整版请在平台「AI 每日汇报」页查看。`, 'notation', 'grey');

  let elements = [...core];
  let omitted = 0;
  for (let i = 0; i < optionalBlocks.length; i += 1) {
    const block = optionalBlocks[i]!;
    const remainingAfter = optionalBlocks.length - i - 1;
    const candidate = [...elements, ...block];
    // Account for the fold-notice element whenever later blocks might still be omitted so final payload never exceeds MAX_DAILY_CARD_BYTES.
    card.body.elements = remainingAfter > 0 || omitted > 0
      ? [...candidate, omitNote(omitted + Math.max(1, remainingAfter)), ...footer]
      : [...candidate, ...footer];
    if (Buffer.byteLength(JSON.stringify(card), 'utf8') <= MAX_DAILY_CARD_BYTES) {
      elements = candidate;
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    elements.push(omitNote(omitted));
  }
  card.body.elements = [...elements, ...footer];
  return card;
}

/** Builds a lightweight verification card for the "send test card" button in the UI. */
export function dailyReportTestCard(now = Date.now()): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { summary: { content: 'AI 每日汇报机器人连通性测试' } },
    header: {
      template: 'turquoise',
      title: { tag: 'plain_text', content: 'AI 每日汇报 · 独立机器人测试成功' },
      subtitle: { tag: 'plain_text', content: stampChina(now) },
    },
    body: {
      direction: 'vertical',
      padding: '16px',
      vertical_spacing: '8px',
      elements: [
        label('已成功连通独立的飞书日报机器人。后续每日 AI 汇报将仅发送至此机器人，不占用告警或定时摘要群。', 'normal'),
        label('可在平台「AI 每日汇报」页配置每日发送时间（默认 12:00 UTC+8）或手动触发生成。', 'notation', 'grey'),
      ],
    },
  };
}
