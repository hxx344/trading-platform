// Apyx 独立监控、CoW Swap 实盘执行与循环贷 HTTP 路由（docs/apyx.md、docs/mcp.md）。
// - GET /api/apyx、GET /api/apyx/history 允许 public 只读令牌访问（touch: false，0 外网请求）；
// - GET /api/apyx/exec/state、GET /api/apyx/flash-loop/state 允许 portfolio 只读令牌访问（经白名单投影与脱敏，0 外网请求）；
// - 其余历史明细（exec/history、flash-loop/history）、告警与全部写操作仅限已登录页面会话（只读令牌返回 403）。
import { ContractError, exactKeys, parsePage, text } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { readTokenApyxExecView, readTokenApyxFlashLoopView } from '../read-token.ts';
import { validTradeRequestId, type TradeRequestStatusReader } from '../trade-request.ts';
import type { ApyxAlertsView } from './alerts.ts';
import type { ApyxExecEngine } from './exec-engine.ts';
import { sanitizeExecError, type ApyxExecMode } from './exec-types.ts';
import type { ApyxRefreshResult, ApyxResetSupplyBaselineResult, ApyxResetVaultPeakResult } from './feed.ts';
import type { ApyxFlashLoopEngine } from './flash-loop-engine.ts';
import { sanitizeFlashLoopError } from './flash-loop-types.ts';
import { validHistoryRange, type ApyxHistoryRange, type ApyxHistoryView, type ApyxSnapshotView } from './model.ts';

export interface ApyxViews {
  view(options?: { touch?: boolean }): ApyxSnapshotView;
  history(range: ApyxHistoryRange): ApyxHistoryView;
  refresh(signal?: AbortSignal): Promise<ApyxRefreshResult>;
  resetVaultShareRatePeak?(): ApyxResetVaultPeakResult;
  resetApxSupplyBaseline?(): ApyxResetSupplyBaselineResult;
  alertsView?(): ApyxAlertsView;
  saveAlerts?(body: unknown): ApyxAlertsView;
  testAlert?(): Promise<{ ok: true; robot: string; sentAt: number }>;
  exec?: ApyxExecEngine;
  execError?: string | null;
  flashLoop?: ApyxFlashLoopEngine;
  flashLoopError?: string | null;
}

type ApyxExecWithResets = Omit<ApyxExecEngine, 'resetSupplyBaseline' | 'resetVaultRatePeak'> & {
  resetSupplyBaseline?: (overrideSupply?: number | null) => Promise<{
    previousSupply: number | null;
    previousAt: number | null;
    baselineSupply: number | null;
    baselineAt: number | null;
    state: unknown;
  }>;
  resetVaultRatePeak?: (overridePeak?: number | null) => Promise<{
    previousPeak: number | null;
    peak: number | null;
    state: unknown;
  }>;
};

type ApyxFlashLoopWithResets = Omit<ApyxFlashLoopEngine, 'resetVaultRatePeak' | 'resetSupplyBaseline'> & {
  resetVaultRatePeak?: (overridePeak?: number | null) =>
    | { previousPeak: number | null; peak: number | null }
    | Promise<{ previousPeak: number | null; peak: number | null }>;
  resetSupplyBaseline?: (overrideSupply?: number | null) =>
    | {
        previousSupply: number | null;
        previousAt?: number | null;
        baselineSupply: number | null;
        baselineAt?: number | null;
      }
    | Promise<{
        previousSupply: number | null;
        previousAt?: number | null;
        baselineSupply: number | null;
        baselineAt?: number | null;
      }>;
};

const EXEC_BASE = '/api/apyx/exec';
const UNWIND_RE = /^\/api\/apyx\/exec\/positions\/([0-9A-Fa-f-]{36})\/unwind$/;
const DISMISS_RE = /^\/api\/apyx\/exec\/positions\/([0-9A-Fa-f-]{36})\/dismiss$/;
const FL_BASE = '/api/apyx/flash-loop';
const FL_DISMISS_RE = /^\/api\/apyx\/flash-loop\/positions\/([0-9A-Fa-f-]{36})\/dismiss$/;

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });

function requireSession(request: ModuleRequest): string {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', 'Apyx 执行、热钱包与告警配置接口不对只读令牌开放，请通过网页会话访问');
  }
  return request.sessionId;
}

function requireRequestId(raw: unknown): string {
  if (!validTradeRequestId(raw)) throw new ContractError(400, 'invalid_request_id', '缺少有效的 requestId');
  return raw;
}

async function reviewInput(request: ModuleRequest) {
  const body = exactKeys(await request.readJson(), ['requestId', 'positionId', 'clientOrderId', 'expectedEvidence'], ['handoff']);
  if (body.handoff !== undefined && body.handoff !== true) throw new ContractError(400, 'invalid_handoff', '登记人工接管须明确确认');
  return {
    requestId: requireRequestId(body.requestId),
    positionId: text(body.positionId, '原仓位', /^[\x21-\x7e]{1,256}$/),
    clientOrderId: text(body.clientOrderId, '原客户订单号'),
    expectedEvidence: text(body.expectedEvidence, '冻结证据版本', /^[a-f0-9]{64}$/),
    ...(body.handoff === true ? { handoff: true as const } : {}),
  };
}

function parseModeFilter(raw: string | null): ApyxExecMode | 'all' {
  if (raw === 'observe' || raw === 'live' || raw === 'all') return raw;
  return 'all';
}

export function apyxTradeRequests(
  exec: ApyxExecEngine | undefined,
  flashLoop?: ApyxFlashLoopEngine | undefined,
): TradeRequestStatusReader {
  return {
    operations: [
      'config', 'start', 'pause', 'stop', 'emergency-cancel', 'unwind', 'dismiss', 'approve',
      'vault-emergency-pause', 'vault-invalidate', 'kyber-cancel-orders', 'kyber-advance-nonce',
      'fl-config', 'fl-start', 'fl-pause', 'fl-stop', 'fl-trigger', 'fl-live-test-open', 'fl-deloop', 'fl-dismiss',
      'fl-emergency-pause', 'fl-reset-reverts', 'review-strc', 'fl-review-strc',
    ],
    writePaths: [
      `${EXEC_BASE}/review-strc`,
      `${FL_BASE}/review-strc`,
      `${EXEC_BASE}/config`,
      `${EXEC_BASE}/start`,
      `${EXEC_BASE}/pause`,
      `${EXEC_BASE}/stop`,
      `${EXEC_BASE}/emergency-cancel`,
      `${EXEC_BASE}/wallet/approve`,
      `${EXEC_BASE}/vault/emergency-pause`,
      `${EXEC_BASE}/vault/invalidate-orders`,
      `${EXEC_BASE}/cancel-kyber-orders`,
      `${EXEC_BASE}/advance-kyber-nonce`,
      UNWIND_RE,
      DISMISS_RE,
      `${FL_BASE}/config`,
      `${FL_BASE}/start`,
      `${FL_BASE}/pause`,
      `${FL_BASE}/stop`,
      `${FL_BASE}/trigger`,
      `${FL_BASE}/live-test/open`,
      `${FL_BASE}/deloop`,
      `${FL_BASE}/vault/emergency-pause`,
      `${FL_BASE}/reset-reverts`,
      FL_DISMISS_RE,
    ],
    read({ operation, requestId }, { subject }) {
      const target = operation.startsWith('fl-') ? flashLoop : exec;
      if (!target) return { state: 'unavailable' };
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

export function apyxHttp(apyx: ApyxViews | undefined): ModuleHttp {
  const missing = (): ModuleJsonReply => ({
    status: 404,
    body: { code: 'not_found', message: apyx ? '不存在' : '本服务未启用 Apyx 监控模块' },
  });

  const execRoute = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (exec: ApyxExecEngine, request: ModuleRequest, sessionId: string) => ModuleJsonReply | Promise<ModuleJsonReply>,
    timeoutMs?: number,
  ): ModuleRoute => ({
    method,
    path,
    ...(timeoutMs ? { timeoutMs } : {}),
    async handle(request) {
      const sessionId = requireSession(request);
      if (!apyx) return missing();
      if (!apyx.exec) {
        return {
          status: 503,
          body: { code: 'exec_unavailable', message: apyx.execError ?? 'Apyx CoW 执行引擎当前不可用（监控数据仍可正常查看）' },
        };
      }
      return await handle(apyx.exec, request, sessionId);
    },
  });

  const flRoute = (
    method: ModuleRoute['method'],
    path: ModuleRoute['path'],
    handle: (fl: ApyxFlashLoopEngine, request: ModuleRequest, sessionId: string) => ModuleJsonReply | Promise<ModuleJsonReply>,
    timeoutMs?: number,
  ): ModuleRoute => ({
    method,
    path,
    ...(timeoutMs ? { timeoutMs } : {}),
    async handle(request) {
      const sessionId = requireSession(request);
      if (!apyx) return missing();
      if (!apyx.flashLoop) {
        return {
          status: 503,
          body: { code: 'flash_loop_unavailable', message: apyx.flashLoopError ?? 'Apyx apyUSD 循环贷执行引擎当前不可用（监控与 CoW 执行仍可正常查看）' },
        };
      }
      return await handle(apyx.flashLoop, request, sessionId);
    },
  });

  return {
    key: 'apyx',
    enabled: () => apyx !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/apyx',
        handle(request: ModuleRequest) {
          if (!apyx) return missing();
          return {
            status: 200,
            body: apyx.view({ touch: request.access !== 'read-token' }),
          };
        },
      },
      {
        method: 'GET',
        path: '/api/apyx/history',
        handle(request: ModuleRequest) {
          if (!apyx) return missing();
          const all = request.url.searchParams.getAll('range');
          if (all.length > 1) {
            return { status: 400, body: { code: 'invalid_range', message: 'range 参数重复' } };
          }
          const raw = all[0] ?? '';
          const range: ApyxHistoryRange = raw === '' ? '7d' : (validHistoryRange(raw) ? raw : '7d');
          if (raw !== '' && !validHistoryRange(raw)) {
            return { status: 400, body: { code: 'invalid_range', message: '无效的时间区间，支持 24h、7d、30d、90d、all' } };
          }
          return { status: 200, body: apyx.history(range) };
        },
      },
      {
        method: 'POST',
        path: '/api/apyx/refresh',
        timeoutMs: 25_000,
        async handle(request: ModuleRequest) {
          requireSession(request);
          if (!apyx) return missing();
          try {
            exactKeys(await request.readJson(), []);
            return { status: 200, body: await apyx.refresh(request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: 'Apyx 手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: 'Apyx 手动刷新失败' } };
          }
        },
      },
      {
        method: 'POST',
        path: '/api/apyx/reset-vault-rate-peak',
        async handle(request: ModuleRequest) {
          requireSession(request);
          if (!apyx?.resetVaultShareRatePeak) return missing();
          exactKeys(await request.readJson(), []);
          const feedRes = apyx.resetVaultShareRatePeak();
          const execCap = apyx.exec as ApyxExecWithResets | undefined;
          const flCap = apyx.flashLoop as ApyxFlashLoopWithResets | undefined;
          const [execSettled, flSettled] = await Promise.allSettled([
            Promise.resolve().then(() => (
              typeof execCap?.resetVaultRatePeak === 'function'
                ? execCap.resetVaultRatePeak(feedRes.peak)
                : undefined
            )),
            Promise.resolve().then(() => (
              typeof flCap?.resetVaultRatePeak === 'function'
                ? flCap.resetVaultRatePeak(feedRes.peak)
                : undefined
            )),
          ]);
          const execRes = execSettled.status === 'fulfilled' ? execSettled.value : undefined;
          const execError = execSettled.status === 'rejected'
            ? sanitizeExecError(execSettled.reason)
            : undefined;
          const flashLoopRes = flSettled.status === 'fulfilled' ? flSettled.value : undefined;
          const flashLoopError = flSettled.status === 'rejected'
            ? sanitizeFlashLoopError(flSettled.reason)
            : undefined;
          return ok({
            ...feedRes,
            ...(execRes ? { exec: { previousPeak: execRes.previousPeak, peak: execRes.peak } } : {}),
            ...(execError ? { execError } : {}),
            ...(flashLoopRes ? { flashLoop: { previousPeak: flashLoopRes.previousPeak, peak: flashLoopRes.peak } } : {}),
            ...(flashLoopError ? { flashLoopError } : {}),
          });
        },
      },
      {
        method: 'GET',
        path: '/api/apyx/alerts',
        handle(request: ModuleRequest) {
          requireSession(request);
          if (!apyx?.alertsView) return missing();
          return ok(apyx.alertsView());
        },
      },
      {
        method: 'POST',
        path: '/api/apyx/alerts',
        async handle(request: ModuleRequest) {
          requireSession(request);
          if (!apyx?.saveAlerts) return missing();
          // HTTP 写入入口通过 alerts.save -> parseApyxAlertConfig（allowUnknown=false）严格拒绝未知字段
          return ok(apyx.saveAlerts(await request.readJson()));
        },
      },
      {
        method: 'POST',
        path: '/api/apyx/alerts/test',
        timeoutMs: 15_000,
        async handle(request: ModuleRequest) {
          requireSession(request);
          if (!apyx?.testAlert) return missing();
          exactKeys(await request.readJson(), []);
          return ok(await apyx.testAlert());
        },
      },

      // ---- CoW 执行与对冲（GET state 向 portfolio 只读令牌提供脱敏摘要，其余仅网页登录会话） ----
      {
        method: 'GET',
        path: `${EXEC_BASE}/state`,
        handle(request: ModuleRequest) {
          if (!apyx) return missing();
          if (!apyx.exec) {
            return {
              status: 503,
              body: { code: 'exec_unavailable', message: apyx.execError ?? 'Apyx CoW 执行引擎当前不可用（监控数据仍可正常查看）' },
            };
          }
          if (request.access === 'read-token') {
            return ok(readTokenApyxExecView(apyx.exec.stateView({ touch: false })));
          }
          return ok(apyx.exec.stateView({ touch: true }));
        },
      },
      execRoute('GET', `${EXEC_BASE}/history`, (exec, { url: { searchParams } }) => {
        const page = parsePage(searchParams.get('before'), searchParams.get('limit'), 100, 30);
        return ok(exec.historyView({
          before: page.before,
          limit: page.limit,
          mode: parseModeFilter(searchParams.get('mode')),
        }));
      }),
      execRoute('POST', `${EXEC_BASE}/review-strc`, async (exec, request, sessionId) =>
        ok(await exec.reviewStrc(await reviewInput(request), sessionId)), 20_000),
      execRoute('POST', `${EXEC_BASE}/config`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedRevision', 'config']);
        return ok(await exec.saveConfig({
          requestId: requireRequestId(body.requestId),
          expectedRevision: body.expectedRevision,
          config: body.config,
        }, sessionId));
      }),
      execRoute('POST', `${EXEC_BASE}/start`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'mode', 'expectedRevision'], ['confirmWallet', 'confirmBinanceAccount']);
        return ok(await exec.start({
          requestId: requireRequestId(body.requestId),
          mode: body.mode,
          expectedRevision: body.expectedRevision,
          confirmWallet: typeof body.confirmWallet === 'string' ? body.confirmWallet : null,
          confirmBinanceAccount: typeof body.confirmBinanceAccount === 'string' ? body.confirmBinanceAccount : null,
        }, sessionId));
      }, 30_000),
      execRoute('POST', `${EXEC_BASE}/pause`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await exec.pause({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: body.expectedSessionId,
        }, sessionId));
      }),
      execRoute('POST', `${EXEC_BASE}/stop`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await exec.stop({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: body.expectedSessionId,
        }, sessionId));
      }),
      execRoute('POST', `${EXEC_BASE}/cancel-auto-resume`, async (exec, request) => {
        exactKeys(await request.readJson(), []);
        return ok(await exec.cancelAutoResume());
      }),
      execRoute('POST', `${EXEC_BASE}/reset-supply-baseline`, async (exec, request) => {
        exactKeys(await request.readJson(), []);
        const execCap = exec as ApyxExecWithResets;
        if (typeof execCap.resetSupplyBaseline !== 'function') {
          return { status: 503, body: { code: 'exec_unavailable', message: '当前 Apyx CoW 执行引擎不支持重置供应量基线' } };
        }
        // P1-14：先经 feed 强校验 rpcFresh 与 apxTotalSupply > 0（不新鲜直接抛 409 rpc_stale），同步重置 feed/alerts，再联动双执行引擎
        const feedRes = apyx?.resetApxSupplyBaseline ? apyx.resetApxSupplyBaseline() : undefined;
        const authoritativeSupply = feedRes?.baselineSupply;
        const flCap = apyx?.flashLoop as ApyxFlashLoopWithResets | undefined;
        const [execSettled, flSettled] = await Promise.allSettled([
          Promise.resolve().then(() => (
            authoritativeSupply !== undefined
              ? execCap.resetSupplyBaseline!(authoritativeSupply)
              : execCap.resetSupplyBaseline!()
          )),
          Promise.resolve().then(() => (
            typeof flCap?.resetSupplyBaseline === 'function'
              ? (authoritativeSupply !== undefined
                ? flCap.resetSupplyBaseline(authoritativeSupply)
                : flCap.resetSupplyBaseline())
              : undefined
          )),
        ]);
        if (execSettled.status === 'rejected') {
          const reason = execSettled.reason;
          if (reason instanceof ContractError) throw reason;
          throw new ContractError(500, 'exec_reset_failed', `重置 CoW 供应量基线失败：${sanitizeExecError(reason)}`);
        }
        const execRes = execSettled.value;
        const flashLoopRes = flSettled.status === 'fulfilled' ? flSettled.value : undefined;
        const flashLoopError = flSettled.status === 'rejected'
          ? sanitizeFlashLoopError(flSettled.reason)
          : undefined;
        return ok({
          previousSupply: execRes.previousSupply ?? feedRes?.previousSupply ?? null,
          previousAt: execRes.previousAt ?? feedRes?.previousAt ?? null,
          baselineSupply: feedRes?.baselineSupply ?? execRes.baselineSupply,
          baselineAt: feedRes?.baselineAt ?? execRes.baselineAt,
          state: execRes.state,
          ...(feedRes ? { feed: feedRes } : {}),
          ...(flashLoopRes !== undefined ? { flashLoop: flashLoopRes } : {}),
          ...(flashLoopError ? { flashLoopError } : {}),
        });
      }),
      execRoute('POST', `${EXEC_BASE}/emergency-cancel`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId'], ['expectedSessionId']);
        return ok(await exec.emergencyCancel({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: body.expectedSessionId,
        }, sessionId));
      }),
      execRoute('POST', UNWIND_RE, async (exec, request, sessionId) => {
        const match = UNWIND_RE.exec(request.url.pathname);
        if (!match) return missing();
        const body = exactKeys(await request.readJson(), ['requestId'], ['expectedSessionId', 'forceCloseShortOnly']);
        return ok(await exec.unwindPosition({
          requestId: requireRequestId(body.requestId),
          positionId: match[1]!,
          expectedSessionId: body.expectedSessionId,
          forceCloseShortOnly: body.forceCloseShortOnly,
        }, sessionId));
      }, 30_000),
      execRoute('POST', DISMISS_RE, async (exec, request, sessionId) => {
        const match = DISMISS_RE.exec(request.url.pathname);
        if (!match) return missing();
        const body = exactKeys(await request.readJson(), ['requestId'], ['note', 'force']);
        return ok(await exec.dismissPosition({
          requestId: requireRequestId(body.requestId),
          positionId: match[1]!,
          note: body.note,
          ...(body.force !== undefined ? { force: body.force } : {}),
        }, sessionId));
      }),

      // ---- 专用热钱包与有界授权 ----
      execRoute('POST', `${EXEC_BASE}/wallet/setup`, async (exec, request) => {
        const body: unknown = await request.readJson();
        // EOA 接入已停用：只接受金库绑定，磁盘上已有的 EOA 配置仍照常加载，供撤销授权与移除。
        if (!body || typeof body !== 'object' || (body as { mode?: unknown }).mode !== 'vault') {
          throw new ContractError(400, 'eoa_setup_removed', '传统 EOA 热钱包接入已停用，请绑定通用金库');
        }
        return ok(await exec.setupWallet(body));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/wallet/rpc`, async (exec, request) => {
        return ok(await exec.updateWalletRpc(await request.readJson()));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/wallet/rotate-operator`, async (exec, request) =>
        ok(await exec.rotateOperator(await request.readJson())), 25_000),
      execRoute('POST', `${EXEC_BASE}/wallet/reset`, async (exec, request) => {
        const body = exactKeys(await request.readJson(), ['confirm']);
        return ok(await exec.resetWallet(body));
      }),
      execRoute('POST', `${EXEC_BASE}/wallet/approve`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'token', 'amount', 'confirmWallet']);
        return ok(await exec.approveToken({
          requestId: requireRequestId(body.requestId),
          token: body.token,
          amount: body.amount,
          confirmWallet: body.confirmWallet,
        }, sessionId));
      }, 45_000),
      execRoute('POST', `${EXEC_BASE}/vault/owner-calldata`, async (exec, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['action'],
          ['vaultAddress', 'vaultVersion', 'guardConfig', 'spender', 'token', 'amount', 'expectedAllowanceRaw', 'newOperator', 'orderUids', 'newOwner', 'tokenAddress', 'to', 'amountRaw', 'amountWei', 'amountEth'],
        );
        return ok(await exec.ownerCalldata(body));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/vault/emergency-pause`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmWallet']);
        return ok(await exec.vaultEmergencyPause({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
        }, sessionId));
      }, 45_000),
      execRoute('POST', `${EXEC_BASE}/vault/invalidate-orders`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmWallet'], ['mode', 'orderUids']);
        return ok(await exec.vaultInvalidateOrders({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
          mode: body.mode,
          orderUids: body.orderUids,
        }, sessionId));
      }, 45_000),
      execRoute('POST', `${EXEC_BASE}/cancel-kyber-orders`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmWallet', 'orderHashes']);
        return ok(await exec.cancelKyberOrders({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
          orderHashes: body.orderHashes,
        }, sessionId));
      }, 45_000),
      execRoute('POST', `${EXEC_BASE}/advance-kyber-nonce`, async (exec, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmWallet']);
        return ok(await exec.advanceKyberNonce({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
        }, sessionId));
      }, 45_000),

      // ---- apyUSD 单块原子循环贷（GET state 向 portfolio 只读令牌提供脱敏摘要，其余仅网页登录会话） ----
      {
        method: 'GET',
        path: `${FL_BASE}/state`,
        handle(request: ModuleRequest) {
          if (!apyx) return missing();
          if (!apyx.flashLoop) {
            return {
              status: 503,
              body: { code: 'flash_loop_unavailable', message: apyx.flashLoopError ?? 'Apyx apyUSD 循环贷执行引擎当前不可用（监控与 CoW 执行仍可正常查看）' },
            };
          }
          if (request.access === 'read-token') {
            return ok(readTokenApyxFlashLoopView(apyx.flashLoop.stateView()));
          }
          return ok(apyx.flashLoop.stateView());
        },
      },
      flRoute('GET', `${FL_BASE}/history`, (fl, { url: { searchParams } }) => {
        const page = parsePage(searchParams.get('before') || null, searchParams.get('limit') || null, 100, 30);
        return ok(fl.historyView({
          before: page.before,
          limit: page.limit,
          mode: parseModeFilter(searchParams.get('mode')),
        }));
      }),
      flRoute('POST', `${FL_BASE}/quote`, async (fl, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['direction'],
          ['equityUsdc', 'amountRaw', 'repayShares', 'withdrawApy', 'withdrawApyRaw', 'routerPreference'],
        );
        return ok(await fl.quotePreview(body, request.signal));
      }, 20_000),
      flRoute('POST', `${FL_BASE}/review-strc`, async (fl, request, sessionId) =>
        ok(await fl.reviewStrc(await reviewInput(request), sessionId)), 20_000),
      flRoute('POST', `${FL_BASE}/config`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedRevision', 'config']);
        // HTTP 写入入口经 fl.saveConfig -> validateFlashLoopConfig（allowUnknown=false）严格拒绝未知字段
        return ok(await fl.saveConfig({
          requestId: requireRequestId(body.requestId),
          expectedRevision: body.expectedRevision,
          config: body.config,
        }, sessionId));
      }),
      flRoute('POST', `${FL_BASE}/start`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'mode', 'expectedRevision'], ['confirmWallet', 'confirmBinanceAccount']);
        return ok(await fl.start({
          requestId: requireRequestId(body.requestId),
          mode: body.mode,
          expectedRevision: body.expectedRevision,
          confirmWallet: typeof body.confirmWallet === 'string' ? body.confirmWallet : null,
          confirmBinanceAccount: typeof body.confirmBinanceAccount === 'string' ? body.confirmBinanceAccount : null,
        }, sessionId));
      }, 30_000),
      flRoute('POST', `${FL_BASE}/pause`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await fl.pause({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: body.expectedSessionId,
        }, sessionId));
      }),
      flRoute('POST', `${FL_BASE}/stop`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId']);
        return ok(await fl.stop({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: body.expectedSessionId,
        }, sessionId));
      }),
      flRoute('POST', `${FL_BASE}/cancel-auto-resume`, async (fl, request) => {
        exactKeys(await request.readJson(), []);
        return ok(await fl.cancelAutoResume());
      }),
      flRoute('POST', `${FL_BASE}/trigger`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedSessionId', 'confirmWallet'], ['routerPreference', 'equityUsdc']);
        return ok(await fl.manualTrigger({
          requestId: requireRequestId(body.requestId),
          expectedSessionId: body.expectedSessionId,
          confirmWallet: body.confirmWallet,
          routerPreference: body.routerPreference,
          equityUsdc: body.equityUsdc,
        }, sessionId));
      }, 45_000),
      flRoute('POST', `${FL_BASE}/live-test/preview`, async (fl, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['direction'],
          ['equityUsdc', 'routerPreference', 'positionId', 'closeAll', 'closeRatioPct', 'repayShares', 'withdrawApy', 'withdrawApyRaw', 'forceCloseShortOnly'],
        );
        return ok(await fl.liveTestPreview(body, request.signal));
      }, 20_000),
      flRoute('POST', `${FL_BASE}/live-test/open`, async (fl, request, sessionId) => {
        const body = exactKeys(
          await request.readJson(),
          ['requestId', 'expectedRevision', 'confirmWallet', 'equityUsdc'],
          ['routerPreference', 'confirmBinanceAccount', 'expectedSessionId'],
        );
        return ok(await fl.liveTestOpen({
          requestId: requireRequestId(body.requestId),
          expectedRevision: body.expectedRevision,
          expectedSessionId: body.expectedSessionId,
          confirmWallet: body.confirmWallet,
          confirmBinanceAccount: body.confirmBinanceAccount,
          equityUsdc: body.equityUsdc,
          routerPreference: body.routerPreference,
        }, sessionId));
      }, 45_000),
      flRoute('POST', `${FL_BASE}/deloop`, async (fl, request, sessionId) => {
        const body = exactKeys(
          await request.readJson(),
          ['requestId', 'confirmWallet'],
          ['expectedSessionId', 'positionId', 'closeAll', 'repayShares', 'withdrawApy', 'withdrawApyRaw', 'routerPreference', 'forceCloseShortOnly', 'closeRatioPct', 'expectedCloseSnapshot'],
        );
        return ok(await fl.manualDeLoop({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
          expectedSessionId: body.expectedSessionId,
          positionId: body.positionId,
          closeAll: body.closeAll,
          repayShares: body.repayShares,
          withdrawApy: body.withdrawApy,
          withdrawApyRaw: body.withdrawApyRaw,
          closeRatioPct: body.closeRatioPct,
          expectedCloseSnapshot: body.expectedCloseSnapshot,
          routerPreference: body.routerPreference,
          forceCloseShortOnly: body.forceCloseShortOnly,
        }, sessionId));
      }, 45_000),
      flRoute('POST', FL_DISMISS_RE, async (fl, request, sessionId) => {
        const match = FL_DISMISS_RE.exec(request.url.pathname);
        if (!match) return missing();
        const body = exactKeys(await request.readJson(), ['requestId'], ['note']);
        return ok(await fl.dismissPosition({
          requestId: requireRequestId(body.requestId),
          positionId: match[1]!,
          note: body.note,
        }, sessionId));
      }),
      flRoute('POST', `${FL_BASE}/vault/emergency-pause`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmWallet']);
        return ok(await fl.vaultEmergencyPause({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
        }, sessionId));
      }, 45_000),
      flRoute('POST', `${FL_BASE}/reset-reverts`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmWallet']);
        return ok(await fl.resetConsecutiveReverts({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
        }, sessionId));
      }),
      flRoute('POST', `${FL_BASE}/wallet/setup`, async (fl, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['operatorPrivateKey', 'vaultAddress', 'expectedOwner', 'expectedCodeHash'],
          ['marketId', 'flashbotsIdentityKey', 'rpcUrl', 'rpcUrls', 'wsRpcUrl', 'adapterAddress'],
        );
        return ok(await fl.setupWallet(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/wallet/rpc`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), [], ['rpcUrl', 'rpcUrls', 'wsRpcUrl', 'adapterAddress']);
        return ok(await fl.updateWalletRpc(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/wallet/rotate-operator`, async (fl, request) =>
        ok(await fl.rotateOperator(await request.readJson())), 25_000),
      flRoute('POST', `${FL_BASE}/wallet/reset`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), ['confirm']);
        return ok(await fl.resetWallet(body));
      }),
      flRoute('POST', `${FL_BASE}/vault/owner-calldata`, async (fl, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['action'],
          [
            'vaultAddress', 'guardConfig', 'marketParams', 'amount', 'router', 'allowed',
            'newOperator', 'repayShares', 'withdrawCollateral', 'withdrawCollateralApy',
            'minLoanOut', 'minUsdcOut', 'deadlineBlock', 'routerData',
            'assets', 'shares', 'to', 'amountRaw', 'withdrawAll',
            'expectedBudget', 'expectedBudgetRaw', 'newBudget', 'newBudgetRaw', 'delta', 'deltaRaw',
            'tokenAddress', 'amountWei', 'amountEth', 'newOwner',
          ],
        );
        return ok(await fl.ownerCalldata(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/unlocks/track`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), ['tokenId'], ['apyShares', 'claimTxHash']);
        return ok(await fl.trackUnlockReceipt(body, request.signal));
      }, 20_000),
    ],
    fallbacks: [
      { prefix: `${EXEC_BASE}/`, handle: request => { requireSession(request); return missing(); } },
      { prefix: `${FL_BASE}/`, handle: request => { requireSession(request); return missing(); } },
      { prefix: '/api/apyx/', handle: missing },
    ],
  };
}
