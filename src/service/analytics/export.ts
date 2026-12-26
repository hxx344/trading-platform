// 策略归因、组合日频与执行质量导出序列化（docs/analytics.md）：
// - 严格 CSV 公式注入中和：拦截前导 = + - @ \t \r（含前导空白、Unicode 空白与换行后的公式前缀），并将内嵌 CR/LF 折平避免跨行伪造
// - 强制 2,000 行 + 2 MiB 双上限（CSV 与 JSON 均受控），绝不泄露敏感凭据、完整 UID、钱包地址或绝对路径
import type { ExternalArbRange, ExternalArbReport } from './external-arb/types.ts';
import {
  round2,
  sanitizeNote,
  type AnalyticsExportFormat,
  type AnalyticsExportKind,
  type AnalyticsOverviewReport,
} from './types.ts';

export const ANALYTICS_EXPORT_MAX_ROWS = 2_000;
export const ANALYTICS_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

const FORMULA_START_RE = /^[\s\u00A0\uFEFF]*[=+\-@\t\r]/;
const EMBEDDED_NEWLINE_RE = /\r\n|\r|\n/g;

/**
 * 严格中和 CSV 单元格：
 * - 有限数值类型按标准十进制字面量输出（不含公式字符，便于表格汇总）
 * - 字符串类型先脱敏再折平内嵌换行，对任一前导 = + - @ \t \r（含前导空白与换行）前置单引号并按 RFC 4180 加双引号
 */
export function sanitizeAnalyticsCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    // 避免极小/极大数进入科学计数法 e+ / e-；常规金额/比率保留原样或 6 位小数
    if (Math.abs(value) >= 1e15 || (value !== 0 && Math.abs(value) < 1e-6)) {
      return value.toFixed(8).replace(/\.?0+$/, '') || '0';
    }
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';

  const raw = String(value).replace(/\0/g, '');
  const collapsed = raw.replace(EMBEDDED_NEWLINE_RE, ' ');
  const scrubbed = sanitizeNote(collapsed, 2_000);
  const dangerous = FORMULA_START_RE.test(raw) || FORMULA_START_RE.test(collapsed) || FORMULA_START_RE.test(scrubbed);
  const safe = dangerous ? `'${scrubbed}` : scrubbed;

  if (/[",\t]/.test(safe) || safe.startsWith(' ') || safe.endsWith(' ') || safe.startsWith("'")) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export interface ExportResult {
  contentType: string;
  filename: string;
  body: string;
  rowCount: number;
  truncated: boolean;
}

interface ExportTable {
  headers: readonly string[];
  rows: ReadonlyArray<Record<string, unknown>>;
}

function buildTable(
  overview: AnalyticsOverviewReport | ExternalArbReport,
  kind: AnalyticsExportKind,
): ExportTable {
  if (kind === 'external-arb') {
    const headers = [
      'strategy', 'category', 'venue_or_protocol', 'symbol_or_label',
      'count', 'twap_count', 'usdc_or_buy', 'apx_or_sell', 'apy_delta', 'susdat_delta',
      'gross_or_matched_usd', 'fees_or_gas_usd', 'funding_usd', 'net_pnl_usd',
      'gas_eth', 'isolated', 'data_quality', 'note',
    ] as const;
    const rows: Array<Record<string, unknown>> = [];
    if ('antArb' in overview) {
      const externalArb = overview;
      for (const v of externalArb.antArb.venues) {
        rows.push({
          strategy: 'ant-arb',
          category: 'venue',
          venue_or_protocol: v.venue,
          symbol_or_label: `${v.label} ${v.symbol}`,
          count: v.regularFillCount === null ? null : v.regularFillCount + (v.twapFillCount ?? 0),
          twap_count: v.twapFillCount,
          usdc_or_buy: v.buyQty,
          apx_or_sell: v.sellQty,
          apy_delta: null,
          susdat_delta: null,
          gross_or_matched_usd: v.grossPnlUsd,
          fees_or_gas_usd: v.feesUsd,
          funding_usd: v.fundingUsd,
          net_pnl_usd: v.netPnlUsd,
          gas_eth: null,
          isolated: false,
          data_quality: v.dataQuality,
          note: v.note ?? '',
        });
      }
      for (const p of externalArb.apyxOnchainArb.onchainProtocols) {
        // eth_gas 为界面聚合展示行，各协议行已分别携带自身 gas_eth / fees_or_gas_usd，导出时跳过避免汇总双计
        if (p.protocol === 'eth_gas') continue;
        // 页面以负数展示已结清利息。导出沿用汇总的费用口径，仅扣一次。
        const interest = p.protocol === 'morpho_blue' ? externalArb.apyxOnchainArb.morphoStatus.closedInterestCostUsd : null;
        const gross = interest === null ? p.matchedRealizedUsd : 0;
        const debt = externalArb.apyxOnchainArb.morphoStatus;
        const debtPending = p.protocol === 'morpho_blue' && (debt.pendingCount || debt.pendingWallets);
        const costs = p.gasUsd === null || debtPending ? null : round2(p.gasUsd + (interest ?? 0));
        const net = gross === null || costs === null ? null : round2(gross - costs);
        rows.push({
          strategy: 'apyx-onchain-arb',
          category: 'onchain_protocol',
          venue_or_protocol: p.protocol,
          symbol_or_label: p.label,
          count: p.txCount,
          twap_count: 0,
          usdc_or_buy: p.usdcNet,
          apx_or_sell: p.apxNet,
          apy_delta: p.apyNet,
          susdat_delta: p.susdatNet,
          gross_or_matched_usd: gross,
          fees_or_gas_usd: costs,
          funding_usd: null,
          net_pnl_usd: net,
          gas_eth: p.gasEth,
          isolated: p.isolated,
          data_quality: p.partial || p.isolated || net === null ? 'partial' : 'complete',
          note: p.note ?? '',
        });
      }
      for (const v of externalArb.apyxOnchainArb.hedgeVenues) {
        rows.push({
          strategy: 'apyx-onchain-arb',
          category: 'hedge_venue',
          venue_or_protocol: v.venue,
          symbol_or_label: `${v.label} ${v.symbol}`,
          count: v.regularFillCount === null ? null : v.regularFillCount + (v.twapFillCount ?? 0),
          twap_count: v.twapFillCount,
          usdc_or_buy: v.buyQty,
          apx_or_sell: v.sellQty,
          apy_delta: null,
          susdat_delta: null,
          gross_or_matched_usd: v.grossPnlUsd,
          fees_or_gas_usd: v.feesUsd,
          funding_usd: v.fundingUsd,
          net_pnl_usd: v.netPnlUsd,
          gas_eth: null,
          isolated: false,
          data_quality: v.dataQuality,
          note: v.note ?? '',
        });
      }
      const seenSnapshots = new Set<string>();
      for (const s of [...externalArb.antArb.snapshots, ...externalArb.apyxOnchainArb.snapshots]) {
        const snapKey = `${s.venue}:${s.accountRef}:${s.symbol}:${s.observedAt}`;
        // 仅两份策略共享的 ALL_TIME 快照会重复。不同 RH 子账户可能有相同的脱敏地址、标的和采样时刻。
        if (s.symbol === 'ALL_TIME') {
          if (seenSnapshots.has(snapKey)) continue;
          seenSnapshots.add(snapKey);
        }
        rows.push({
          strategy: s.symbol === 'ALL_TIME' ? 'shared' : (s.symbol.includes('STRC') ? 'apyx-onchain-arb' : 'ant-arb'),
          category: 'readonly_snapshot',
          venue_or_protocol: s.venue,
          symbol_or_label: `${s.symbol} (${s.accountRef})`,
          count: null,
          twap_count: null,
          usdc_or_buy: s.positionQty,
          apx_or_sell: null,
          apy_delta: null,
          susdat_delta: null,
          gross_or_matched_usd: s.realizedPnlUsd,
          fees_or_gas_usd: null,
          funding_usd: null,
          net_pnl_usd: s.venue === 'Lighter RH' ? null : s.realizedPnlUsd,
          gas_eth: null,
          isolated: true,
          data_quality: 'partial',
          note: s.note ?? '',
        });
      }
    } else throw new Error('缺少外部套利报表');
    return { headers, rows };
  }

  if (!('attribution' in overview)) throw new Error('缺少绩效总览报表');
  if (kind === 'positions') {
    const headers = ['window_start_ms','window_end_ms','module','account','contract','side','held','cost',
      'turnover_usd','realized_gross_usd','oil','goldoil','actual','external','sampled_at','uncertain','recent_job_legs','covered_from_ms','covered_until_ms',
      'account_realized_usdt','account_fee_cost_usdt','account_funding_usdt','unassigned_usdt','note'] as const;
    const bounds = { window_start_ms: overview.windowStartMs, window_end_ms: overview.windowEndMs };
    const rows: Record<string, unknown>[] = overview.attribution.modules.flatMap(row =>
      (row.balances ?? []).map(b => ({
        ...bounds, module: row.module, account: b.account, contract: b.contract, side: b.side, held: b.held, cost: b.cost,
        turnover_usd: b.turnoverUsd, realized_gross_usd: b.grossUsd, uncertain: b.uncertain,
        recent_job_legs: b.references?.join(' | ') ?? '',
      })));
    for (const item of overview.attribution.oilSettlements ?? []) rows.push({
      ...bounds, module: 'oil-account', account: item.account, contract: item.contract,
      covered_from_ms: item.start, covered_until_ms: item.through, note: item.note,
      account_realized_usdt: item.realized, account_fee_cost_usdt: item.feeCost, account_funding_usdt: item.funding,
      unassigned_usdt: item.unassigned,
    });
    for (const b of overview.attribution.sharedHoldings ?? []) rows.push({
      ...bounds, module: 'oil-shared', account: b.account, contract: b.contract, side: b.side, oil: b.oil,
      goldoil: b.goldoil, actual: b.actual, external: b.external, sampled_at: b.sampledAt, uncertain: b.uncertain,
    });
    return { headers, rows };
  }
  if (kind === 'attribution') {
    const headers = [
      'module', 'label', 'enabled', 'paper_only', 'data_quality',
      'gross_pnl_usd', 'fees_usd', 'funding_usd', 'slippage_usd', 'net_pnl_usd',
      'trade_count', 'win_count', 'win_rate',
      'paper_net_pnl_usd', 'live_net_pnl_usd', 'paper_vs_live_delta_usd',
      'window_start_ms', 'window_end_ms', 'turnover_usd', 'after_fees_usd', 'unrealized_usd', 'margin_usd', 'sampled_at',
      'principal_usd', 'capital_days', 'avg_principal_usd', 'peak_principal_usd', 'return_pct', 'daily_per_10k',
      'simple_annual_pct', 'realized_drawdown_usd',
      'notes',
    ] as const;
    const rows = overview.attribution.modules.map(row => ({
      module: row.module,
      label: row.label,
      enabled: row.enabled,
      paper_only: row.paperOnly,
      data_quality: row.dataQuality,
      gross_pnl_usd: row.grossPnlUsd,
      fees_usd: row.feesUsd,
      funding_usd: row.fundingUsd,
      slippage_usd: row.slippageUsd,
      net_pnl_usd: row.netPnlUsd,
      trade_count: row.tradeCount,
      win_count: row.winCount,
      win_rate: row.winRate,
      paper_net_pnl_usd: row.paperVsLive?.paperNetPnlUsd ?? null,
      live_net_pnl_usd: row.paperVsLive?.liveNetPnlUsd ?? null,
      paper_vs_live_delta_usd: row.paperVsLive?.deltaUsd ?? null,
      window_start_ms: overview.windowStartMs, window_end_ms: overview.windowEndMs,
      turnover_usd: row.turnoverUsd ?? null, after_fees_usd: row.afterFeesUsd ?? null,
      unrealized_usd: row.unrealizedUsd ?? null, margin_usd: row.marginUsd ?? null, sampled_at: row.sampledAt ?? null,
      principal_usd: row.efficiency?.principalUsd ?? null, capital_days: row.efficiency?.capitalDays ?? null,
      avg_principal_usd: row.efficiency?.averageUsd ?? null, peak_principal_usd: row.efficiency?.peakUsd ?? null,
      return_pct: row.efficiency?.returnPct ?? null, daily_per_10k: row.efficiency?.dailyPer10k ?? null,
      simple_annual_pct: row.efficiency?.simpleAnnualPct ?? null,
      realized_drawdown_usd: row.efficiency?.realizedDrawdownUsd ?? null,
      notes: row.notes.join('；'),
    }));
    return { headers, rows };
  }

  if (kind === 'daily') {
    const headers = [
      'date', 'time', 'equity_usd', 'held_usd',
      'daily_return_usd', 'daily_return_pct',
      'cum_return_usd', 'cum_return_pct',
      'drawdown_usd', 'drawdown_pct', 'partial',
    ] as const;
    const rows = overview.portfolio.series.map(pt => ({
      date: pt.date,
      time: pt.time,
      equity_usd: pt.equityUsd,
      held_usd: pt.heldUsd,
      daily_return_usd: pt.dailyReturnUsd,
      daily_return_pct: pt.dailyReturnPct,
      cum_return_usd: pt.cumReturnUsd,
      cum_return_pct: pt.cumReturnPct,
      drawdown_usd: pt.drawdownUsd,
      drawdown_pct: pt.drawdownPct,
      partial: pt.partial,
    }));
    return { headers, rows };
  }

  const headers = [
    'module', 'label', 'enabled', 'data_quality',
    'order_count', 'fill_rate', 'latency_p50_ms', 'latency_p95_ms',
    'avg_slippage_bps', 'partial_fill_rate', 'residual_leg_rate', 'stuck_order_rate',
    'notes',
  ] as const;
  const rows = overview.execution.modules.map(row => ({
    module: row.module,
    label: row.label,
    enabled: row.enabled,
    data_quality: row.dataQuality,
    order_count: row.orderCount,
    fill_rate: row.fillRate,
    latency_p50_ms: row.latencyP50Ms,
    latency_p95_ms: row.latencyP95Ms,
    avg_slippage_bps: row.avgSlippageBps,
    partial_fill_rate: row.partialFillRate,
    residual_leg_rate: row.residualLegRate,
    stuck_order_rate: row.stuckOrderRate,
    notes: row.notes.join('；'),
  }));
  return { headers, rows };
}

function sanitizeJsonRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'string') {
      out[k] = sanitizeNote(v, 2_000);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function serializeAnalyticsCsv(
  headers: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
  options: { maxRows?: number; maxBytes?: number } = {},
): { csv: string; rowCount: number; truncated: boolean } {
  const maxRows = Math.max(1, Math.min(ANALYTICS_EXPORT_MAX_ROWS, Math.floor(options.maxRows ?? ANALYTICS_EXPORT_MAX_ROWS)));
  const maxBytes = Math.max(512, Math.min(ANALYTICS_EXPORT_MAX_BYTES, Math.floor(options.maxBytes ?? ANALYTICS_EXPORT_MAX_BYTES)));

  const headerLine = headers.map(h => sanitizeAnalyticsCsvCell(h)).join(',');
  const lines: string[] = [headerLine];
  let bytes = Buffer.byteLength(headerLine, 'utf8') + 1;
  let rowCount = 0;
  let truncated = rows.length > maxRows;

  const limit = Math.min(rows.length, maxRows);
  for (let i = 0; i < limit; i++) {
    const row = rows[i]!;
    const line = headers.map(h => {
      const value = row[h];
      // 仅对账单金额列接受规范十进制字面量，保留负号和原始精度。
      if (row.module === 'oil-account' && ['account_realized_usdt','account_fee_cost_usdt','account_funding_usdt','unassigned_usdt'].includes(h) &&
          typeof value === 'string' && /^-?(?:0|[1-9]\d{0,59})(?:\.\d{1,18})?$/.test(value)) return value;
      return sanitizeAnalyticsCsvCell(value);
    }).join(',');
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (bytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    lines.push(line);
    bytes += lineBytes;
    rowCount += 1;
  }

  return { csv: `${lines.join('\n')}\n`, rowCount, truncated };
}

export function serializeAnalyticsJson(
  meta: { exportedAt: number; kind: AnalyticsExportKind; range: ExternalArbRange },
  rows: ReadonlyArray<Record<string, unknown>>,
  options: { maxRows?: number; maxBytes?: number } = {},
): { json: string; rowCount: number; truncated: boolean } {
  const maxRows = Math.max(1, Math.min(ANALYTICS_EXPORT_MAX_ROWS, Math.floor(options.maxRows ?? ANALYTICS_EXPORT_MAX_ROWS)));
  const maxBytes = Math.max(512, Math.min(ANALYTICS_EXPORT_MAX_BYTES, Math.floor(options.maxBytes ?? ANALYTICS_EXPORT_MAX_BYTES)));

  const limit = Math.min(rows.length, maxRows);
  let truncated = rows.length > maxRows;

  const makePayload = (items: ReadonlyArray<Record<string, unknown>>, isTruncated: boolean): string =>
    `${JSON.stringify({
      exportedAt: meta.exportedAt,
      kind: meta.kind,
      range: meta.range,
      rowCount: items.length,
      truncated: isTruncated,
      rows: items,
    })}\n`;

  const kept: Record<string, unknown>[] = [];
  // 先逐行预算开销，确保最终 JSON 绝不超过 maxBytes
  const baseOverhead = Buffer.byteLength(makePayload([], true), 'utf8') + 32;
  let usedBytes = baseOverhead;

  for (let i = 0; i < limit; i++) {
    const clean = sanitizeJsonRow(rows[i]!);
    const entryBytes = Buffer.byteLength(JSON.stringify(clean), 'utf8') + (kept.length > 0 ? 1 : 0);
    if (usedBytes + entryBytes > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(clean);
    usedBytes += entryBytes;
  }

  let body = makePayload(kept, truncated);
  while (kept.length > 0 && Buffer.byteLength(body, 'utf8') > maxBytes) {
    kept.pop();
    truncated = true;
    body = makePayload(kept, true);
  }

  return { json: body, rowCount: kept.length, truncated };
}

export function formatAnalyticsExport(
  report: AnalyticsOverviewReport | ExternalArbReport,
  kind: AnalyticsExportKind,
  format: AnalyticsExportFormat,
  options: { maxRows?: number; maxBytes?: number; externalArb?: ExternalArbReport | null } = {},
): ExportResult {
  const source = kind === 'external-arb' ? options.externalArb ?? report : report;
  const table = buildTable(source, kind);
  const filename = `analytics-${kind}-${source.range}.${format}`;

  if (format === 'csv') {
    const { csv, rowCount, truncated } = serializeAnalyticsCsv(table.headers, table.rows, options);
    return {
      contentType: 'text/csv; charset=utf-8',
      filename,
      body: csv,
      rowCount,
      truncated,
    };
  }

  const { json, rowCount, truncated } = serializeAnalyticsJson(
    { exportedAt: source.generatedAt, kind, range: source.range },
    table.rows,
    options,
  );
  return {
    contentType: 'application/json; charset=utf-8',
    filename,
    body: json,
    rowCount,
    truncated,
  };
}
