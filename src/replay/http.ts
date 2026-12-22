// Session-exclusive HTTP surface for offline market replay & multi-strategy simulation:
// - NOT in READ_TOKEN_ROUTES + explicit secondary check `request.access === 'session'` (read-only tokens get 403)
// - POST /api/replay/run enforces x-pa-executor: 1 (via src/http.ts) + concurrency limit to prevent CPU DoS
// - Export enforces CSV formula neutralization and a hard 2 MiB payload cap
import { ContractError, exactKeys } from '../contracts.ts';
import { neutralizeCsvFormulaText } from '../core/log-ring.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleTextReply } from '../module-routes.ts';
import type {
  ReplayDatasetsResponse,
  ReplayReport,
  ReplayRunsResponse,
  ReplayStrategyId,
} from './types.ts';

export const MAX_REPLAY_RUN_BODY_BYTES = 32 * 1024;
export const MAX_REPLAY_EXPORT_BYTES = 2 * 1024 * 1024;
const RUN_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

export interface ReplayHttpViews {
  datasets(): ReplayDatasetsResponse;
  run(input: {
    datasetId: string;
    strategy: ReplayStrategyId;
    execution?: unknown;
    strategyParams?: unknown;
  }, signal: AbortSignal): Promise<ReplayReport>;
  runs(limit: number): ReplayRunsResponse;
  runById(id: string): ReplayReport | null;
}

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '历史回放与模拟接口仅对登录的页面会话开放');
  }
}

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });

/** RFC-4180 CSV cell escaping with shared spreadsheet formula injection and newline neutralization. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = neutralizeCsvFormulaText(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function formatReplayReportCsv(report: ReplayReport): string {
  const header = [
    'run_id', 'dataset_id', 'strategy', 'input_hash', 'trade_id',
    'open_ts', 'close_ts', 'hold_ms', 'direction',
    'leg_a_venue', 'leg_a_symbol', 'leg_a_side', 'leg_a_qty', 'leg_a_open_price', 'leg_a_close_price',
    'leg_b_venue', 'leg_b_symbol', 'leg_b_side', 'leg_b_qty', 'leg_b_open_price', 'leg_b_close_price',
    'notional_usd', 'gross_pnl_usd', 'fee_usd', 'slippage_usd', 'net_pnl_usd',
    'entry_spread', 'exit_spread', 'exit_reason', 'partial_phase', 'filled_leg', 'filled_at',
  ].join(',');

  const rows: string[] = [header];
  for (const t of report.trades) {
    rows.push([
      report.id, report.datasetId, report.strategy, report.inputHash, t.id,
      t.openTs, t.closeTs, t.holdMs, t.direction,
      t.legA.venue, t.legA.symbol, t.legA.side, t.legA.qty, t.legA.openPrice, t.legA.closePrice,
      t.legB.venue, t.legB.symbol, t.legB.side, t.legB.qty, t.legB.openPrice, t.legB.closePrice,
      t.notionalUsd, t.grossPnlUsd, t.feeUsd, t.slippageUsd, t.netPnlUsd,
      t.entrySpread, t.exitSpread, t.exitReason, t.partialFill?.phase, t.partialFill?.filledLeg, t.partialFill?.filledAt,
    ].map(csvCell).join(','));
  }
  return `${rows.join('\n')}\n`;
}

export function replayHttp(views: ReplayHttpViews | undefined): ModuleHttp {
  const unavailable = (): ModuleJsonReply => ({
    status: 503,
    body: { code: 'replay_unavailable', message: '历史回放模块暂不可用' },
  });

  return {
    key: 'replay',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/replay/datasets',
        timeoutMs: 10_000,
        handle(request) {
          requireSession(request);
          if (request.url.search) {
            return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
          }
          if (!views) return unavailable();
          return ok(views.datasets());
        },
      },
      {
        method: 'POST',
        path: '/api/replay/run',
        timeoutMs: 20_000,
        async handle(request) {
          requireSession(request);
          if (!views) return unavailable();
          const raw = await request.readJson({ maxBytes: MAX_REPLAY_RUN_BODY_BYTES });
          const body = exactKeys(raw, ['datasetId', 'strategy'], ['execution', 'strategyParams']);
          if (typeof body.datasetId !== 'string' || !body.datasetId.trim()) {
            throw new ContractError(400, 'invalid_dataset_id', 'datasetId 必须是非空字符串');
          }
          if (body.strategy !== 'dual-leg' && body.strategy !== 'native-spread') {
            throw new ContractError(400, 'invalid_strategy', 'strategy 仅支持 dual-leg 或 native-spread');
          }
          const report = await views.run({
            datasetId: body.datasetId.trim(),
            strategy: body.strategy,
            execution: body.execution,
            strategyParams: body.strategyParams,
          }, request.signal);
          return ok(report);
        },
      },
      {
        method: 'GET',
        path: '/api/replay/runs',
        timeoutMs: 5_000,
        handle(request) {
          requireSession(request);
          if (!views) return unavailable();
          for (const key of request.url.searchParams.keys()) {
            if (key !== 'limit') {
              return { status: 400, body: { code: 'invalid_query', message: `不支持的查询参数：${key}` } };
            }
          }
          const rawLimit = request.url.searchParams.get('limit');
          let limit = 30;
          if (rawLimit !== null) {
            if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) {
              return { status: 400, body: { code: 'invalid_limit', message: 'limit 须为 1–100 的整数' } };
            }
            limit = Number(rawLimit);
          }
          return ok(views.runs(limit));
        },
      },
      {
        method: 'GET',
        path: /^\/api\/replay\/runs\/([A-Za-z0-9_-]{4,64})$/,
        timeoutMs: 5_000,
        handle(request) {
          requireSession(request);
          if (request.url.search) {
            return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
          }
          if (!views) return unavailable();
          const id = request.params[0] ?? '';
          if (!RUN_ID_RE.test(id)) {
            return { status: 400, body: { code: 'invalid_id', message: '无效的回放记录编号' } };
          }
          const report = views.runById(id);
          if (!report) {
            return { status: 404, body: { code: 'not_found', message: '未找到该回放记录' } };
          }
          return ok(report);
        },
      },
      {
        method: 'GET',
        path: /^\/api\/replay\/runs\/([A-Za-z0-9_-]{4,64})\/export$/,
        timeoutMs: 10_000,
        handle(request): ModuleJsonReply | ModuleTextReply {
          requireSession(request);
          if (!views) return unavailable();
          for (const key of request.url.searchParams.keys()) {
            if (key !== 'format') {
              return { status: 400, body: { code: 'invalid_query', message: `不支持的查询参数：${key}` } };
            }
          }
          const id = request.params[0] ?? '';
          if (!RUN_ID_RE.test(id)) {
            return { status: 400, body: { code: 'invalid_id', message: '无效的回放记录编号' } };
          }
          const format = request.url.searchParams.get('format') ?? 'json';
          if (format !== 'csv' && format !== 'json') {
            return { status: 400, body: { code: 'invalid_format', message: 'format 仅支持 csv 或 json' } };
          }
          const report = views.runById(id);
          if (!report) {
            return { status: 404, body: { code: 'not_found', message: '未找到该回放记录' } };
          }
          const body = format === 'csv'
            ? formatReplayReportCsv(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          const byteLength = Buffer.byteLength(body, 'utf8');
          if (byteLength > MAX_REPLAY_EXPORT_BYTES) {
            return {
              status: 413,
              body: { code: 'export_too_large', message: '导出内容超过 2 MiB 上限，请缩小回放数据集范围' },
            };
          }
          return {
            kind: 'text',
            status: 200,
            contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
            body,
            headers: {
              'content-disposition': `attachment; filename="replay-${id}.${format}"`,
            },
          };
        },
      },
    ],
  };
}
