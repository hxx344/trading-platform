// 除息套利 HTTP 路由与编号交易回执读取器（/api/exdiv-arb/*；docs/exdiv-arb.md、docs/mcp.md）。
// - GET /api/exdiv-arb/state 允许 portfolio 只读令牌访问（stateView({ readonly: true }) 跳过写恢复，0 外网请求、0 库写入，经白名单投影脱敏）；
// - 其余读路由、全部 /api/exdiv-arb/okx-koru/* 路由与全部写/凭据路由仅限已登录网页会话（只读令牌返回 403）。
import { sessionScope } from '../crossex/service.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { readTokenExDivStateView } from '../read-token.ts';
import { validTradeRequestId, type TradeRequestStatusReader } from '../trade-request.ts';
import type { ExDivEngine } from './executor.ts';
import type { OkxKoruEngine } from './okx-koru/types.ts';
import { sanitizeErrorText } from './types.ts';

const basePath = '/api/exdiv-arb' as const;
const okxBasePath = '/api/exdiv-arb/okx-koru' as const;
const eventDeletePath = /^\/api\/exdiv-arb\/events\/([a-z0-9][a-z0-9_-]{1,63})\/delete$/;
const autoRuleDeletePath = /^\/api\/exdiv-arb\/auto-rules\/([a-z0-9][a-z0-9_-]{1,63})\/delete$/;
const positionReconcilePath = /^\/api\/exdiv-arb\/positions\/(exp-[0-9a-f-]{6,36})\/reconcile$/;
const positionDismissPath = /^\/api\/exdiv-arb\/positions\/(exp-[0-9a-f-]{6,36})\/dismiss$/;
const positionSyncRemotePath = /^\/api\/exdiv-arb\/positions\/(exp-[0-9a-f-]{6,36})\/sync-remote$/;
const MAX_JSON_BYTES = 32 * 1024;

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
const unconfigured: ModuleJsonReply = { status: 404, body: { code: 'not_found', message: '本服务未启用除息套利模块' } };
const okxUnconfigured: ModuleJsonReply = { status: 404, body: { code: 'not_found', message: '本服务未启用除息套利 OKX 原生模块' } };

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

function redactCredentialError(error: unknown, body: unknown): never {
  if (!(error instanceof ContractError)) throw error;
  let message = error.message;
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
  const clean = sanitizeErrorText(message, 400);
  if (clean !== error.message) {
    throw new ContractError(error.status, error.code, clean);
  }
  throw error;
}

export function exdivArbTradeRequests(
  engine: ExDivEngine | undefined,
  okxKoru?: OkxKoruEngine | undefined,
): TradeRequestStatusReader {
  return {
    operations: [
      'settings', 'auto-rule', 'open', 'close', 'reconcile', 'dismiss', 'koru-rebalance-config', 'rebalance', 'sync-remote',
      'okx-config', 'okx-open', 'okx-close', 'okx-stop', 'okx-rebalance', 'okx-reconcile', 'okx-repair', 'okx-handoff',
      'okx-account-update', 'okx-account-remove',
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
      `${okxBasePath}/config`,
      `${okxBasePath}/open`,
      `${okxBasePath}/close`,
      `${okxBasePath}/stop`,
      `${okxBasePath}/rebalance`,
      `${okxBasePath}/reconcile`,
      `${okxBasePath}/repair`,
      `${okxBasePath}/handoff`,
      `${okxBasePath}/accounts/update`,
      `${okxBasePath}/accounts/remove`,
    ],
    read({ operation, requestId }, { subject }) {
      const rec = operation.startsWith('okx-')
        ? (okxKoru ? okxKoru.tradeRequest(requestId, subject) : undefined)
        : (engine ? engine.tradeRequest(requestId, subject) : undefined);
      if (rec === undefined) return { state: 'unavailable' };
      if (!rec || rec.operation !== operation) return { state: 'unknown' };
      if (rec.state === 'rejected') {
        return { state: 'rejected', code: rec.rejectionCode ?? 'precondition_failed' };
      }
      let value: unknown;
      try { value = JSON.parse(rec.responseJson); } catch { value = undefined; }
      return {
        state: 'accepted',
        receipt: { acceptedAt: rec.acceptedAt, reference: { kind: rec.referenceKind, id: rec.referenceId } },
        result: value !== undefined ? { state: 'available', value } : { state: 'unavailable' },
      };
    },
  };
}

export function exdivArbHttp(
  engine: ExDivEngine | undefined,
  degradedReason: string | null = null,
  okxKoru?: OkxKoruEngine | undefined,
  okxKoruDegradedReason: string | null = null,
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

  const okxRoute = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (active: OkxKoruEngine, request: ModuleRequest, sessionId: string) => ModuleJsonReply | Promise<ModuleJsonReply>,
  ): ModuleRoute => ({
    method,
    path,
    async handle(request) {
      const sessionId = requireSession(request);
      if (!okxKoru) {
        if (okxKoruDegradedReason) {
          return { status: 503, body: { code: 'exdiv_okx_degraded', message: `除息套利 OKX 原生模块降级不可用：${okxKoruDegradedReason}` } };
        }
        return okxUnconfigured;
      }
      return await handle(okxKoru, request, sessionId);
    },
  });

  return {
    key: 'exdivArb',
    enabled: () => engine !== undefined || degradedReason !== null || okxKoru !== undefined || okxKoruDegradedReason !== null,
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
        return ok(active.dismissPosition(request.params[0]!, requestId, sessionId, note));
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
      // OKX 原生 3× EWY Maker + 1× KORU Taker 独立路由组（全部要求网页会话，只读令牌一律 403）
      okxRoute('GET', `${okxBasePath}/state`, active => ok(active.stateView())),
      okxRoute('POST', `${okxBasePath}/refresh`, async (active, request) => ok(await active.refreshMarket(request.signal))),
      okxRoute('POST', `${okxBasePath}/config`, async (active, request, sessionId) => {
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId', 'expectedRevision', 'config']);
        const requestId = requireRequestId(body.requestId);
        return ok(active.saveConfig({ expectedRevision: body.expectedRevision, config: body.config }, requestId, sessionId));
      }),
      okxRoute('POST', `${okxBasePath}/account/dedicated`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        try {
          return ok(await active.saveDedicatedAccount(body, request.signal));
        } catch (error) {
          redactCredentialError(error, body);
        }
      }),
      okxRoute('POST', `${okxBasePath}/account/dedicated/reset`, active => ok(active.resetDedicatedAccount())),
      okxRoute('POST', `${okxBasePath}/accounts/add`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        try {
          return ok(await active.addPoolAccount(body, request.signal));
        } catch (error) {
          redactCredentialError(error, body);
        }
      }),
      okxRoute('POST', `${okxBasePath}/accounts/credentials`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        try {
          return ok(await active.rotatePoolAccountCredentials(body, request.signal));
        } catch (error) {
          redactCredentialError(error, body);
        }
      }),
      okxRoute('POST', `${okxBasePath}/accounts/update`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.updatePoolAccount(body, requestId, sessionId));
      }),
      okxRoute('POST', `${okxBasePath}/accounts/remove`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.removePoolAccount(body, requestId, sessionId));
      }),
      okxRoute('POST', `${okxBasePath}/preview/open`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewOpen(body, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/open`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeOpen(body, requestId, sessionId, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/preview/close`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewClose(body, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/close`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeClose(body, requestId, sessionId, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/stop`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.stopJob(body, requestId, sessionId));
      }),
      okxRoute('POST', `${okxBasePath}/preview/rebalance`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewRebalance(body, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/rebalance`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeRebalance(body, requestId, sessionId, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/reconcile`, async (active, request, sessionId) => {
        const body = exactKeys(await request.readJson({ maxBytes: MAX_JSON_BYTES }), ['requestId'], ['accountId']);
        const requestId = requireRequestId(body.requestId);
        return ok(await active.reconcile(requestId, sessionId, request.signal, body));
      }),
      okxRoute('POST', `${okxBasePath}/preview/repair`, async (active, request) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        return ok(await active.previewRepair(body, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/repair`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.executeRepair(body, requestId, sessionId, request.signal));
      }),
      okxRoute('POST', `${okxBasePath}/handoff`, async (active, request, sessionId) => {
        const body = await request.readJson({ maxBytes: MAX_JSON_BYTES });
        const requestId = requireRequestId((body as { requestId?: unknown })?.requestId);
        return ok(await active.handoff(body, requestId, sessionId, request.signal));
      }),
    ],
  };
}
