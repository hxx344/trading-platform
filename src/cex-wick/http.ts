// HTTP routes for cex-wick (portfolio read-token whitelist strictly limited to sanitized state, history & telemetry; session-only control & order evidence).
import { ContractError, exactKeys, parsePage, type PageCursor } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { readTokenCexWickStateView } from '../read-token.ts';
import { validTradeRequestId, type TradeRequestResolution, type TradeRequestStatusReader } from '../trade-request.ts';
import type { LoopDelayMs } from './worker-protocol.ts';
import type { WickEngine, WickStateView } from './engine.ts';
import { parseOrderDetailQuery } from './order-detail.ts';
import { parseWickRecordingExportQuery, type WickRecordingExportQuery } from './recording-store.ts';
import type { CexWickSetupView, UnsettledDbReport } from './setup.ts';
import type { CatchVenueId, WickMode } from './types.ts';

const basePath = '/api/cex-wick';
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const SESSION_TOKEN_RE = /^cw-s-[0-9]+-[0-9]{1,15}$/;

export interface CexWickThreadView {
  thread?: {
    running: boolean;
    ready: boolean;
    restarting: boolean;
    degradedReason: string | null;
    loopDelayMs: LoopDelayMs | null;
  };
}

export interface CexWickViews {
  state(): (WickStateView & CexWickThreadView & { setup: CexWickSetupView }) | { setup: CexWickSetupView; legacyAsterNotice?: UnsettledDbReport | null };
  universe(): unknown;
  history(options: { before?: PageCursor | null; limit: number; mode?: WickMode | 'all'; venue?: CatchVenueId | 'all' }): unknown;
  telemetry(hours: number, mode?: WickMode | 'all'): unknown;
  recordingSummary(hours: number, signal?: AbortSignal): unknown;
  recordingSessions(limit: number, signal?: AbortSignal): unknown;
  recordingExport(query: WickRecordingExportQuery, signal?: AbortSignal): unknown;
  positionOrders(positionId: string, query: Parameters<WickEngine['positionOrdersView']>[1]): unknown;
  saveConfig(input: { requestId: string; expectedRevision: number; config: unknown }, sessionId: string): Promise<unknown>;
  start(input: { requestId: string; mode: WickMode; confirmLive?: boolean; clearHalt?: boolean; expectedRevision?: number; expectedSessionId?: string }, sessionId: string): Promise<unknown>;
  pause(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<unknown>;
  stop(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<unknown>;
  emergencyCancel(input: { requestId: string; expectedSessionId?: string; reason?: string }, sessionId: string): Promise<unknown>;
  forceUnwindPosition(input: { requestId: string; positionId: string; expectedSessionId?: string }, sessionId: string): Promise<unknown>;
  dismissPosition(input: { requestId: string; positionId: string; note?: string }, sessionId: string): Promise<unknown>;
  setup(body: unknown): Promise<unknown>;
  reset(body: unknown): Promise<unknown>;
  tradeRequestStatus(operation: string, requestId: string, subject: string): TradeRequestResolution;
}

export type CexWickHttpTarget = CexWickViews | WickEngine;

const isViews = (target: CexWickHttpTarget): target is CexWickViews =>
  typeof (target as CexWickViews).state === 'function';

const recording = (target: CexWickHttpTarget) => isViews(target) ? target : target.recordingReader;

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });

function requireSession(request: ModuleRequest): string {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '该 CEX 接针接口仅限登录的页面会话访问，不对只读令牌开放');
  }
  return request.sessionId;
}

function requireRequestId(raw: unknown): string {
  if (!validTradeRequestId(raw)) {
    throw new ContractError(400, 'invalid_request_id', '缺少有效的 requestId');
  }
  return raw;
}

function requireSessionToken(raw: unknown): string {
  if (typeof raw !== 'string' || !SESSION_TOKEN_RE.test(raw)) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的 expectedSessionId');
  }
  return raw;
}

function parseModeFilter(raw: string | null): WickMode | 'all' {
  if (raw === null || raw === '' || raw === 'all') return 'all';
  if (raw === 'live' || raw === 'shadow') return raw;
  throw new ContractError(400, 'invalid_mode', 'mode 须为 live、shadow 或 all');
}

function parseVenueFilter(raw: string | null): CatchVenueId | 'all' {
  if (raw === null || raw === '' || raw === 'all') return 'all';
  if (raw === 'gate' || raw === 'bitget') return raw;
  throw new ContractError(400, 'invalid_venue', 'venue 须为 gate、bitget 或 all');
}

const ordersPath = /^\/api\/cex-wick\/positions\/([0-9A-Za-z_-]{1,64})\/orders$/;
const unwindPath = /^\/api\/cex-wick\/positions\/([0-9A-Za-z_-]{1,64})\/unwind$/;
const dismissPath = /^\/api\/cex-wick\/positions\/([0-9A-Za-z_-]{1,64})\/dismiss$/;

const TRADE_OPS = ['config', 'start', 'pause', 'stop', 'emergency-cancel', 'unwind', 'dismiss'] as const;
const TRADE_OP_SET = new Set<string>(TRADE_OPS);

export function cexWickTradeRequests(target: CexWickHttpTarget | undefined): TradeRequestStatusReader {
  return {
    operations: TRADE_OPS,
    writePaths: [
      `${basePath}/config`,
      `${basePath}/start`,
      `${basePath}/pause`,
      `${basePath}/stop`,
      `${basePath}/emergency-cancel`,
      unwindPath,
      dismissPath,
    ],
    read({ operation, requestId }, { subject }) {
      if (!target || !TRADE_OP_SET.has(operation)) return { state: 'unavailable' };
      if (isViews(target)) return target.tradeRequestStatus(operation, requestId, subject);
      const cmd = target.getCommandReceipt(requestId, subject);
      if (!cmd) return { state: 'unavailable' };
      if (cmd.operation !== operation) return { state: 'unknown' };
      if (cmd.state === 'rejected') {
        return { state: 'rejected', code: cmd.rejectionCode ?? 'precondition_failed' };
      }
      let resultValue: unknown;
      try { resultValue = JSON.parse(cmd.responseJson); } catch { resultValue = undefined; }
      return {
        state: 'accepted',
        receipt: {
          acceptedAt: cmd.acceptedAt,
          reference: { kind: cmd.referenceKind, id: cmd.referenceId },
        },
        result: resultValue !== undefined ? { state: 'available', value: resultValue } : { state: 'unavailable' },
      };
    },
  };
}

export function cexWickHttp(target: CexWickHttpTarget | undefined): ModuleHttp {
  const route = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (active: CexWickHttpTarget, request: ModuleRequest) => ModuleJsonReply | Promise<ModuleJsonReply>,
    options: { allowReadToken?: boolean } = {},
  ): ModuleRoute => ({
    method,
    path,
    async handle(request) {
      if (!options.allowReadToken) requireSession(request);
      if (!target) {
        return { status: 404, body: { code: 'not_configured', message: '本服务未挂载 CEX 接针模块' } };
      }
      return handle(target, request);
    },
  });

  return {
    key: 'cexWick',
    enabled: () => Boolean(target),
    routes: [
      route('GET', `${basePath}/state`, (active, request) => {
        const raw = isViews(active) ? active.state() : active.stateView();
        return ok(request.access === 'read-token' ? readTokenCexWickStateView(raw) : raw);
      }, { allowReadToken: true }),
      route('GET', `${basePath}/universe`, async active => ok(isViews(active) ? await active.universe() : active.universeView())),
      route('GET', `${basePath}/history`, async (active, { url: { searchParams } }) => {
        const page = parsePage(searchParams.get('before'), searchParams.get('limit'), 100, 30);
        const query = {
          before: page.before,
          limit: page.limit,
          mode: parseModeFilter(searchParams.get('mode')),
          venue: parseVenueFilter(searchParams.get('venue')),
        };
        return ok(isViews(active) ? await active.history(query) : active.historyView(query));
      }, { allowReadToken: true }),
      route('GET', ordersPath, async (active, { params, url: { searchParams } }) => {
        const id = params[0] ?? '';
        if (!ID_RE.test(id)) throw new ContractError(400, 'invalid_id', '仓位编号无效');
        const query = parseOrderDetailQuery(searchParams);
        return ok(isViews(active) ? await active.positionOrders(id, query) : active.positionOrdersView(id, query));
      }),
      route('GET', `${basePath}/telemetry`, async (active, { url: { searchParams } }) => {
        const rawHours = Number(searchParams.get('hours') ?? '24');
        const hours = Number.isFinite(rawHours) ? rawHours : 24;
        const mode = parseModeFilter(searchParams.get('mode'));
        return ok(isViews(active) ? await active.telemetry(hours, mode) : active.telemetryView(hours, mode));
      }, { allowReadToken: true }),
      route('GET', `${basePath}/recording/summary`, async (active, { url: { searchParams }, signal }) => {
        const rawHours = Number(searchParams.get('hours') ?? '24');
        const hours = Number.isFinite(rawHours) ? rawHours : 24;
        return ok(await recording(active).recordingSummary(hours, signal));
      }),
      route('GET', `${basePath}/recording/sessions`, async (active, { url: { searchParams }, signal }) => {
        const rawLimit = Number(searchParams.get('limit') ?? '30');
        const limit = Number.isFinite(rawLimit) ? rawLimit : 30;
        return ok(await recording(active).recordingSessions(limit, signal));
      }),
      route('GET', `${basePath}/recording/export`, async (active, { url: { searchParams }, signal }) => {
        const query = parseWickRecordingExportQuery(searchParams);
        return ok(await recording(active).recordingExport(query, signal));
      }),
      route('POST', `${basePath}/setup`, async (active, request) => {
        if (!isViews(active)) throw new ContractError(404, 'unavailable', '当前视图模式不支持在线配置账户');
        const body = await request.readJson({ maxBytes: 16 * 1024 });
        return ok(await active.setup(body));
      }),
      route('POST', `${basePath}/setup/reset`, async (active, request) => {
        if (!isViews(active)) throw new ContractError(404, 'unavailable', '当前视图模式不支持重置账户');
        const body = await request.readJson({ maxBytes: 4 * 1024 });
        return ok(await active.reset(body));
      }),
      route('POST', `${basePath}/config`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedRevision', 'config']);
        const requestId = requireRequestId(body.requestId);
        if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
          throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为非负整数');
        }
        return ok(await active.saveConfig({ requestId, expectedRevision: body.expectedRevision, config: body.config }, sessionId));
      }),
      route('POST', `${basePath}/start`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'mode'], ['confirmLive', 'clearHalt', 'expectedRevision', 'expectedSessionId']);
        const requestId = requireRequestId(body.requestId);
        if (body.mode !== 'shadow' && body.mode !== 'live') {
          throw new ContractError(400, 'invalid_mode', 'mode 必须是 shadow 或 live');
        }
        let expectedRevision: number | undefined;
        if (body.expectedRevision !== undefined) {
          if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
            throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为非负整数');
          }
          expectedRevision = body.expectedRevision;
        }
        const expectedSessionId = body.expectedSessionId === undefined ? undefined : requireSessionToken(body.expectedSessionId);
        return ok(await active.start({
          requestId,
          mode: body.mode,
          confirmLive: body.confirmLive === true,
          clearHalt: body.clearHalt === true,
          expectedRevision,
          expectedSessionId,
        }, sessionId));
      }),
      route('POST', `${basePath}/pause`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await active.pause({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: requireSessionToken(body.expectedSessionId),
        }, sessionId));
      }),
      route('POST', `${basePath}/stop`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await active.stop({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: requireSessionToken(body.expectedSessionId),
        }, sessionId));
      }),
      route('POST', `${basePath}/emergency-cancel`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId'], ['reason']);
        return ok(await active.emergencyCancel({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: requireSessionToken(body.expectedSessionId),
          ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        }, sessionId));
      }),
      route('POST', unwindPath, async (active, request) => {
        const sessionId = requireSession(request);
        const positionId = request.params[0] ?? '';
        if (!ID_RE.test(positionId)) throw new ContractError(400, 'invalid_id', '仓位编号无效');
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await active.forceUnwindPosition({
          requestId: requireRequestId(body.requestId),
          positionId,
          expectedSessionId: requireSessionToken(body.expectedSessionId),
        }, sessionId));
      }),
      route('POST', dismissPath, async (active, request) => {
        const sessionId = requireSession(request);
        const positionId = request.params[0] ?? '';
        if (!ID_RE.test(positionId)) throw new ContractError(400, 'invalid_id', '仓位编号无效');
        const body = exactKeys(await request.readJson(), ['requestId'], ['note']);
        const note = typeof body.note === 'string' ? body.note.slice(0, 120) : '';
        return ok(await active.dismissPosition({
          requestId: requireRequestId(body.requestId),
          positionId,
          note,
        }, sessionId));
      }),
    ],
    fallbacks: [
      {
        prefix: '/api/cex-wick/',
        handle: request => {
          requireSession(request);
          return { status: 404, body: { code: 'not_found', message: '未找到对应的 CEX 接针接口' } };
        },
      },
    ],
  };
}
