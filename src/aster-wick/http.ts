// HTTP module routes and numbered TradeRequestStatusReader for aster-wick.
// Strictly session-only (read-only tokens return 403 in v1 per docs/aster-wick.md).
// Enforces composite PageCursor pagination (P1-2), mandatory expectedSessionId (P1-4/L202),
// durable rejected command resolution (Frontend P0-1), and input sanitization (P2-4).
import { ContractError, exactKeys, parsePage } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { validTradeRequestId, type TradeRequestStatusReader } from '../trade-request.ts';
import type { AsterWickViews } from '../service/aster-wick.ts';
import type { WickEngine } from './engine.ts';
import { parseOrderDetailQuery } from './order-detail.ts';
import { parseWickRecordingExportQuery } from './recording-store.ts';
import { sanitizeErrorText, type WickMode } from './types.ts';

const basePath = '/api/aster-wick';
const unwindPath = /^\/api\/aster-wick\/positions\/([0-9A-Fa-f-]{36})\/unwind$/;
const dismissPath = /^\/api\/aster-wick\/positions\/([0-9A-Fa-f-]{36})\/dismiss$/;
const ordersPath = /^\/api\/aster-wick\/positions\/([0-9A-Fa-f-]{36})\/orders$/;
const SETUP_MAX_BYTES = 16 * 1024;

export type AsterWickHttpTarget = AsterWickViews | WickEngine;

const isViews = (target: AsterWickHttpTarget): target is AsterWickViews =>
  typeof (target as AsterWickViews).setup === 'function';

const unconfigured: ModuleJsonReply = { status: 404, body: { code: 'not_found', message: '本服务未启用 Aster 接针模块' } };
const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
const notFound: ModuleJsonReply = { status: 404, body: { code: 'not_found', message: '不存在' } };

function requireSession(request: ModuleRequest): string {
  if (request.access !== 'session') throw new ContractError(403, 'read_token_forbidden', 'Aster 接针接口暂不对只读令牌开放，请通过网页会话访问');
  return request.sessionId;
}

function requireRequestId(raw: unknown): string {
  if (!validTradeRequestId(raw)) throw new ContractError(400, 'invalid_request_id', '缺少有效的 requestId');
  return raw;
}

function requireSessionToken(raw: unknown): string {
  if (typeof raw !== 'string' || !/^wk-s-[0-9-]+$/.test(raw) || raw.length > 64) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的 expectedSessionId');
  }
  return raw;
}

function parseOptionalText(raw: unknown, maxLen: number, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new ContractError(400, 'invalid_text', `${fieldName} 须为字符串`);
  if (raw.length > maxLen) throw new ContractError(400, 'invalid_text', `${fieldName} 长度不能超过 ${maxLen} 字符`);
  return sanitizeErrorText(raw, maxLen);
}

function parseModeFilter(raw: string | null): WickMode | 'all' {
  if (raw === 'shadow' || raw === 'live' || raw === 'all') return raw;
  return 'all';
}

export function asterWickTradeRequests(target: AsterWickHttpTarget | undefined): TradeRequestStatusReader {
  return {
    operations: ['config', 'start', 'pause', 'stop', 'emergency-cancel', 'unwind', 'dismiss'],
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
      if (!target) return { state: 'unavailable' };
      if (isViews(target)) return target.tradeRequestStatus(operation, requestId, subject);
      const cmd = target.command(requestId, subject);
      if (!cmd || cmd.operation !== operation) return { state: 'unknown' };
      if (cmd.state === 'rejected') {
        return { state: 'rejected', code: cmd.rejectionCode ?? 'precondition_failed' };
      }
      let value: unknown;
      try { value = JSON.parse(cmd.responseJson); } catch { value = undefined; }
      return {
        state: 'accepted',
        receipt: { acceptedAt: cmd.acceptedAt, reference: { kind: cmd.referenceKind, id: cmd.referenceId } },
        result: value !== undefined ? { state: 'available', value } : { state: 'unavailable' },
      };
    },
  };
}

export function asterWickHttp(target: AsterWickHttpTarget | undefined): ModuleHttp {
  const route = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (active: AsterWickHttpTarget, request: ModuleRequest) => ModuleJsonReply | Promise<ModuleJsonReply>,
  ): ModuleRoute => ({
    method,
    path,
    async handle(request) {
      requireSession(request);
      if (!target) return unconfigured;
      return await handle(target, request);
    },
  });

  return {
    key: 'asterWick',
    enabled: () => target !== undefined,
    routes: [
      route('GET', `${basePath}/state`, active => ok(isViews(active) ? active.state() : active.stateView())),
      route('GET', `${basePath}/universe`, async active => ok(isViews(active) ? await active.universe() : active.universeView())),
      route('GET', `${basePath}/history`, async (active, { url: { searchParams } }) => {
        const page = parsePage(searchParams.get('before'), searchParams.get('limit'), 100, 30);
        const opts = {
          before: page.before,
          limit: page.limit,
          mode: parseModeFilter(searchParams.get('mode')),
        };
        return ok(isViews(active) ? await active.history(opts) : active.historyView(opts));
      }),
      route('GET', ordersPath, async (active, { params, url: { searchParams } }) => {
        const query = parseOrderDetailQuery(searchParams);
        const positionId = params[0]!;
        return ok(isViews(active) ? await active.positionOrders(positionId, query) : active.positionOrdersView(positionId, query));
      }),
      route('GET', `${basePath}/telemetry`, async (active, { url: { searchParams } }) => {
        const rawHours = Number(searchParams.get('hours') ?? '24');
        const hours = Number.isFinite(rawHours) ? rawHours : 24;
        const mode = parseModeFilter(searchParams.get('mode'));
        return ok(isViews(active) ? await active.telemetry(hours, mode) : active.telemetryView(hours, mode));
      }),
      route('GET', `${basePath}/recording/summary`, async (active, { url: { searchParams } }) => {
        const rawHours = Number(searchParams.get('hours') ?? '24');
        const hours = Number.isFinite(rawHours) ? rawHours : 24;
        return ok(isViews(active) ? await active.recordingSummary(hours) : active.recordingSummaryView(hours));
      }),
      route('GET', `${basePath}/recording/sessions`, async (active, { url: { searchParams } }) => {
        const rawLimit = Number(searchParams.get('limit') ?? '50');
        const limit = Number.isInteger(rawLimit) ? rawLimit : 50;
        return ok(isViews(active) ? await active.recordingSessions(limit) : active.recordingSessionsView(limit));
      }),
      route('GET', `${basePath}/recording/export`, async (active, { url: { searchParams } }) => {
        const query = parseWickRecordingExportQuery(searchParams);
        return ok(isViews(active) ? await active.recordingExport(query) : active.recordingExportView(query));
      }),
      route('POST', `${basePath}/setup`, async (active, request) => {
        requireSession(request);
        if (!isViews(active)) throw new ContractError(409, 'managed', '当前服务模式不支持页面配置 Aster 接针账户');
        const body = await request.readJson({ maxBytes: SETUP_MAX_BYTES, tooLarge: '账户配置请求体过大' });
        return ok(await active.setup(body));
      }),
      route('POST', `${basePath}/setup/reset`, async (active, request) => {
        requireSession(request);
        if (!isViews(active)) throw new ContractError(409, 'managed', '当前服务模式不支持页面移除 Aster 接针账户');
        const body = await request.readJson({ maxBytes: SETUP_MAX_BYTES, tooLarge: '请求体过大' });
        return ok(await active.reset(body));
      }),
      route('POST', `${basePath}/config`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedRevision', 'config']);
        const requestId = requireRequestId(body.requestId);
        if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) {
          throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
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
          if (typeof body.expectedRevision !== 'number' || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) {
            throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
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
          reason: parseOptionalText(body.reason, 120, 'reason'),
        }, sessionId));
      }),
      route('POST', unwindPath, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await active.forceUnwindPosition({
          requestId: requireRequestId(body.requestId),
          positionId: request.params[0]!,
          expectedSessionId: requireSessionToken(body.expectedSessionId),
        }, sessionId));
      }),
      route('POST', dismissPath, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson(), ['requestId'], ['note']);
        return ok(await active.dismissPosition({
          requestId: requireRequestId(body.requestId),
          positionId: request.params[0]!,
          note: parseOptionalText(body.note, 120, 'note') ?? '',
        }, sessionId));
      }),
    ],
    fallbacks: [
      {
        prefix: '/api/aster-wick/',
        handle: request => {
          requireSession(request);
          return target ? notFound : unconfigured;
        },
      },
    ],
  };
}
