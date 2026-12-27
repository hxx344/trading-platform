// 除息套利 HTTP 路由与编号交易回执读取器（/api/exdiv-arb/*；docs/exdiv-arb.md、docs/mcp.md）。
// - GET /api/exdiv-arb/state 允许 portfolio 只读令牌访问（stateView({ readonly: true }) 跳过写恢复，0 外网请求、0 库写入，经白名单投影脱敏）；
// - 其余读路由、全部 /api/exdiv-arb/bitget-koru/* 路由与全部写/凭据路由仅限已登录网页会话（只读令牌返回 403）。
import { sessionScope } from '../crossex/service.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { readTokenExDivStateView } from '../read-token.ts';
import { validTradeRequestId, type TradeRequestRejectionCode, type TradeRequestStatusReader } from '../trade-request.ts';
import type { ExDivEngine } from './executor.ts';
import { BitgetKoruError, type BitgetKoruEngine } from './bitget-koru/types.ts';
import { sanitizeErrorText } from './types.ts';

const basePath = '/api/exdiv-arb' as const;
const bitgetKoruBasePath = '/api/exdiv-arb/bitget-koru' as const;
const eventDeletePath = /^\/api\/exdiv-arb\/events\/([a-z0-9][a-z0-9_-]{1,63})\/delete$/;
const autoRuleDeletePath = /^\/api\/exdiv-arb\/auto-rules\/([a-z0-9][a-z0-9_-]{1,63})\/delete$/;
const positionReconcilePath = /^\/api\/exdiv-arb\/positions\/(exp-[0-9a-f-]{6,36})\/reconcile$/;
const positionDismissPath = /^\/api\/exdiv-arb\/positions\/(exp-[0-9a-f-]{6,36})\/dismiss$/;
const positionSyncRemotePath = /^\/api\/exdiv-arb\/positions\/(exp-[0-9a-f-]{6,36})\/sync-remote$/;
const MAX_JSON_BYTES = 32 * 1024;

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
const unconfigured: ModuleJsonReply = { status: 404, body: { code: 'not_found', message: '本服务未启用除息套利模块' } };
const bitgetKoruUnconfigured: ModuleJsonReply = { status: 404, body: { code: 'not_found', message: '本服务未启用除息套利 Bitget 50× 四腿模块' } };

function requireSession(request: ModuleRequest): string {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_token_forbidden', '除息套利接口暂不对只读令牌开放，请通过网页会话访问');
  }
  return request.sessionId;
}

function requireRequestId(raw: unknown): string {
  if (!validTradeRequestId(raw)) {
    throw new ContractError(400, 'invalid_request_id', '缺少有效的 requestId');
  }
  return raw;
}

const CREDENTIAL_FIELD_NAMES = new Set(['apiKey', 'apiSecret', 'passphrase', 'accountId', 'dedicated', 'native', 'isolated', 'cross']);

function redactSecretMessage(rawMessage: string, body: unknown): string {
  let message = rawMessage;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    for (const key of ['apiSecret', 'passphrase', 'apiKey'] as const) {
      const val = rec[key];
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (trimmed.length >= 6 && !CREDENTIAL_FIELD_NAMES.has(trimmed) && message.includes(trimmed)) {
        message = message.split(trimmed).join('[redacted]');
      }
    }
  }
  return sanitizeErrorText(message, 400);
}

function redactCredentialError(error: unknown, body: unknown): never {
  if (error instanceof BitgetKoruError) {
    const clean = redactSecretMessage(error.message, body);
    throw new BitgetKoruError(error.status, error.code, clean, error.details);
  }
  if (!(error instanceof ContractError)) throw error;
  const clean = redactSecretMessage(error.message, body);
  if (clean !== error.message) {
    throw new ContractError(error.status, error.code, clean);
  }
  throw error;
}

function readObjectBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_input', '请求体须为 JSON 对象');
  }
  return raw as Record<string, unknown>;
}

const VALID_REJECTION_CODES = new Set<TradeRequestRejectionCode>(['invalid_request', 'precondition_failed', 'not_permitted']);

export function exdivArbTradeRequests(
  engine: ExDivEngine | undefined,
  bitgetKoru?: BitgetKoruEngine | undefined,
): TradeRequestStatusReader {
  return {
    operations: [
      'settings', 'auto-rule', 'open', 'close', 'reconcile', 'dismiss', 'koru-rebalance-config', 'rebalance', 'sync-remote',
      'bg-config', 'bg-open', 'bg-close', 'bg-stop', 'bg-rebalance', 'bg-reconcile', 'bg-repair', 'bg-handoff',
      'bg-account-bitget', 'bg-account-binance', 'bg-okx-add', 'bg-okx-cred', 'bg-okx-update', 'bg-okx-remove',
    ],
    writePaths: [
      `${basePath}/settings`,
      `${basePath}/auto-rules`,
      `${basePath}/open`,
      `${basePath}/close`,
      positionReconcilePath,
      positionDismissPath,
      `${basePath}/koru-rebalance/config`,
      `${basePath}/rebalance`,
      positionSyncRemotePath,
      `${bitgetKoruBasePath}/config`,
      `${bitgetKoruBasePath}/open`,
      `${bitgetKoruBasePath}/close`,
      `${bitgetKoruBasePath}/stop`,
      `${bitgetKoruBasePath}/rebalance`,
      `${bitgetKoruBasePath}/reconcile`,
      `${bitgetKoruBasePath}/repair`,
      `${bitgetKoruBasePath}/handoff`,
      `${bitgetKoruBasePath}/accounts/bitget`,
      `${bitgetKoruBasePath}/accounts/binance`,
      `${bitgetKoruBasePath}/accounts/okx/add`,
      `${bitgetKoruBasePath}/accounts/okx/credentials`,
      `${bitgetKoruBasePath}/accounts/okx/update`,
      `${bitgetKoruBasePath}/accounts/okx/remove`,
    ],
    async read({ operation, requestId }, { subject }) {
      const rec = operation.startsWith('bg-')
        ? (bitgetKoru ? await bitgetKoru.tradeRequest(operation, requestId, subject) : undefined)
        : (engine ? engine.tradeRequest(requestId, subject) : undefined);
      if (rec === undefined) return { state: 'unavailable' };
      if (!rec || rec.operation !== operation) return { state: 'unknown' };
      if (rec.state === 'rejected') {
        const rawCode = rec.rejectionCode;
        const code: TradeRequestRejectionCode = typeof rawCode === 'string' && VALID_REJECTION_CODES.has(rawCode as TradeRequestRejectionCode)
          ? rawCode as TradeRequestRejectionCode
          : 'precondition_failed';
        return { state: 'rejected', code };
      }
      let value: unknown;
      if (typeof rec.responseJson === 'string') {
        try { value = JSON.parse(rec.responseJson); } catch { value = undefined; }
      }
      const acceptedAt = typeof rec.acceptedAt === 'number' && Number.isFinite(rec.acceptedAt) ? rec.acceptedAt : null;
      const referenceKind = typeof rec.referenceKind === 'string' ? rec.referenceKind : 'job';
      const referenceId = typeof rec.referenceId === 'string' ? rec.referenceId : requestId;
      return {
        state: 'accepted',
        receipt: { acceptedAt, reference: { kind: referenceKind, id: referenceId } },
        result: value !== undefined ? { state: 'available', value } : { state: 'unavailable' },
      };
    },
  };
}

export function exdivArbHttp(
  engine: ExDivEngine | undefined,
  degradedReason: string | null = null,
  bitgetKoru?: BitgetKoruEngine | undefined,
  bitgetKoruDegradedReason: string | null = null,
): ModuleHttp {
  const route = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (active: ExDivEngine, request: ModuleRequest) => ModuleJsonReply | Promise<ModuleJsonReply>,
    options: { allowReadToken?: boolean } = {},
  ): ModuleRoute => ({
    method,
    path,
    async handle(request) {
      if (!options.allowReadToken) requireSession(request);
      if (!engine) {
        if (degradedReason) {
          return { status: 503, body: { code: 'exdiv_degraded', message: `除息套利模块降级不可用：${degradedReason}` } };
        }
        return unconfigured;
      }
      return await handle(engine, request);
    },
  });

  const bitgetKoruRoute = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (active: BitgetKoruEngine, request: ModuleRequest, sessionId: string) => ModuleJsonReply | Promise<ModuleJsonReply>,
  ): ModuleRoute => ({
    method,
    path,
    async handle(request) {
      const sessionId = requireSession(request);
      if (!bitgetKoru) {
        if (bitgetKoruDegradedReason) {
          return {
            status: 503,
            body: {
              code: 'exdiv_bitget_koru_degraded',
              error: 'exdiv_bitget_koru_degraded',
              message: `除息套利 Bitget 50× 四腿模块降级不可用：${bitgetKoruDegradedReason}`,
            },
          };
        }
        return bitgetKoruUnconfigured;
      }
      try {
        return await handle(bitgetKoru, request, sessionId);
      } catch (error) {
        if (error instanceof BitgetKoruError) {
          return {
            status: error.status,
            body: {
              code: error.code,
              error: error.code,
              message: sanitizeErrorText(error.message, 400),
              ...(error.details !== undefined ? { details: error.details } : {}),
            },
          };
        }
        throw error;
      }
    },
  });

  const bitgetKoruWriteRoute = (
    path: `${typeof bitgetKoruBasePath}/${string}`,
    invoke: (active: BitgetKoruEngine, input: Record<string, unknown>, context: { requestId: string; sessionId: string; signal: AbortSignal }) => Promise<unknown>,
    options: { redactCredentials?: boolean } = {},
  ): ModuleRoute => bitgetKoruRoute('POST', path, async (active, request, sessionId) => {
    const body = readObjectBody(await request.readJson({ maxBytes: MAX_JSON_BYTES }));
    const requestId = requireRequestId(body.requestId);
    const input = { ...body, requestId };
    const ctx = { requestId, sessionId, signal: request.signal };
    if (options.redactCredentials) {
      try {
        return ok(await invoke(active, input, ctx));
      } catch (error) {
        redactCredentialError(error, body);
      }
    }
    return ok(await invoke(active, input, ctx));
  });

  return {
    key: 'exdivArb',
    enabled: () => engine !== undefined || degradedReason !== null || bitgetKoru !== undefined || bitgetKoruDegradedReason !== null,
    routes: [
      route('GET', `${basePath}/state`, (active, request) => ok(
        request.access === 'read-token'
          ? readTokenExDivStateView(active.stateView({ readonly: true }))
          : { ...active.stateView(), crossSession: sessionScope(request.sessionId) },
      ), { allowReadToken: true }),
      route('POST', `${basePath}/refresh`, async (active, request) => ok(await active.refreshQuotes(request.signal))),
      route('POST', `${basePath}/settings`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId', 'expectedRevision', 'settings']);
        const requestId = requireRequestId(body.requestId);
        return ok(active.saveSettings({ expectedRevision: body.expectedRevision, settings: body.settings }, requestId, sessionId));
      }),
      route('POST', `${basePath}/events`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(active.upsertEvent(body));
      }),
      route('POST', eventDeletePath, (active, request) => ok(active.deleteEvent(request.params[0]!))),
      route('POST', `${basePath}/auto-rules`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId', 'rule']);
        const requestId = requireRequestId(body.requestId);
        return ok(active.saveAutoRule(body.rule, requestId, sessionId));
      }),
      route('POST', autoRuleDeletePath, (active, request) => ok(active.deleteAutoRule(request.params[0]!))),
      route('POST', `${basePath}/preview/cross`, async (active, request) => {
        const actor = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }),
          ['route', 'balance', 'eventId', 'binding', 'revision', 'terms']);
        if (!active.cross) throw new ContractError(409, 'crossex_only', 'CrossEx 未启用');
        return ok(await active.cross.preview(body, actor));
      }),
      route('POST', `${basePath}/preview/open`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewOpen(body, request.signal));
      }),
      route('POST', `${basePath}/preview/close`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewClose(body, request.signal));
      }),
      route('POST', `${basePath}/preview/rebalance`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewRebalance(body, request.signal));
      }),
      route('POST', `${basePath}/koru-rebalance/config`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId', 'expectedRevision', 'config']);
        const requestId = requireRequestId(body.requestId);
        return ok(active.saveKoruRebalanceConfig({ expectedRevision: body.expectedRevision, config: body.config }, requestId, sessionId));
      }),
      route('POST', `${basePath}/rebalance`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeRebalance(body, requestId, sessionId, request.signal));
      }),
      route('POST', `${basePath}/open`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeOpen(body, requestId, sessionId, request.signal));
      }),
      route('POST', `${basePath}/close`, async (active, request) => {
        const sessionId = requireSession(request);
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeClose(body, requestId, sessionId, request.signal));
      }),
      route('POST', positionReconcilePath, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId']);
        const requestId = requireRequestId(body.requestId);
        return ok(await active.reconcilePosition(request.params[0]!, requestId, sessionId, request.signal));
      }),
      route('POST', positionDismissPath, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId'], ['note']);
        const requestId = requireRequestId(body.requestId);
        const note = typeof body.note === 'string' ? sanitizeErrorText(body.note, 120) : undefined;
        return ok(await active.dismissPosition(request.params[0]!, requestId, sessionId, note, request.signal));
      }),
      route('POST', positionSyncRemotePath, async (active, request) => {
        const sessionId = requireSession(request);
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId']);
        const requestId = requireRequestId(body.requestId);
        return ok(await active.syncPositionFromRemote(request.params[0]!, requestId, sessionId, request.signal));
      }),
      route('POST', `${basePath}/accounts/binance`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.accounts.saveDedicatedBinance(body, request.signal));
      }),
      route('POST', `${basePath}/accounts/binance/reset`, active => ok(active.accounts.resetDedicatedBinance())),
      route('POST', `${basePath}/accounts/hl`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.accounts.saveHyperliquidXyz(body, request.signal));
      }),
      route('POST', `${basePath}/accounts/hl/reset`, active => ok(active.accounts.resetHyperliquidXyz())),
      // Bitget 50× 四腿 + 海力士保证金护盾独立路由组（20 条，全部要求网页会话，只读令牌一律 403）
      bitgetKoruRoute('GET', `${bitgetKoruBasePath}/state`, active => ok(active.stateView())),
      bitgetKoruRoute('POST', `${bitgetKoruBasePath}/refresh`, async (active, request) => ok(await active.refreshMarket({ force: true, signal: request.signal }))),
      bitgetKoruRoute('POST', `${bitgetKoruBasePath}/preview/plan`, async (active, request) => {
        if (!active.previewPlan) return bitgetKoruUnconfigured;
        return ok(active.previewPlan(readObjectBody(await request.readJson({ maxBytes: MAX_JSON_BYTES }))));
      }),
      bitgetKoruRoute('POST', `${bitgetKoruBasePath}/preview/open`, async (active, request) => ok(await active.previewOpen(readObjectBody(await request.readJson({ maxBytes: MAX_JSON_BYTES }))))),
      bitgetKoruRoute('POST', `${bitgetKoruBasePath}/preview/close`, async (active, request) => ok(await active.previewClose(readObjectBody(await request.readJson({ maxBytes: MAX_JSON_BYTES }))))),
      bitgetKoruRoute('POST', `${bitgetKoruBasePath}/preview/rebalance`, async (active, request) => ok(await active.previewRebalance(readObjectBody(await request.readJson({ maxBytes: MAX_JSON_BYTES }))))),
      bitgetKoruRoute('POST', `${bitgetKoruBasePath}/preview/repair`, async (active, request) => ok(await active.previewRepair(readObjectBody(await request.readJson({ maxBytes: MAX_JSON_BYTES }))))),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/config`, (active, input, ctx) => active.saveConfig(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/open`, (active, input, ctx) => active.executeOpen(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/rebalance`, (active, input, ctx) => active.executeRebalance(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/close`, (active, input, ctx) => active.executeClose(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/reconcile`, (active, input, ctx) => active.reconcile(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/repair`, (active, input, ctx) => active.executeRepair(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/handoff`, (active, input, ctx) => active.handoff(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/stop`, (active, input, ctx) => active.stopJob(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/accounts/bitget`, (active, input, ctx) => active.configureBitgetAccount(input, ctx), { redactCredentials: true }),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/accounts/binance`, (active, input, ctx) => active.configureBinanceAccount(input, ctx), { redactCredentials: true }),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/accounts/okx/add`, (active, input, ctx) => active.addOkxAccount(input, ctx), { redactCredentials: true }),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/accounts/okx/credentials`, (active, input, ctx) => active.rotateOkxAccountCredentials(input, ctx), { redactCredentials: true }),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/accounts/okx/update`, (active, input, ctx) => active.updateOkxAccount(input, ctx)),
      bitgetKoruWriteRoute(`${bitgetKoruBasePath}/accounts/okx/remove`, (active, input, ctx) => active.removeOkxAccount(input, ctx)),
    ],
  };
}
