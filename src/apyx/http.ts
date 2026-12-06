// Apyx 独立监控与 CoW Swap 实盘执行 HTTP 路由（docs/apyx.md）。
// - GET /api/apyx、GET /api/apyx/history 允许公开只读令牌访问（且令牌访问不唤醒 30s 活跃轮询）；
// - POST /api/apyx/refresh、/api/apyx/alerts* 及全部 /api/apyx/exec/* 仅允许已登录页面会话（写操作带 x-pa-executor: 1），只读令牌一律返回 403。
import { ContractError, exactKeys, parsePage } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { validTradeRequestId, type TradeRequestStatusReader } from '../trade-request.ts';
import type { ApyxAlertsView } from './alerts.ts';
import type { ApyxExecEngine } from './exec-engine.ts';
import type { ApyxExecMode } from './exec-types.ts';
import type { ApyxRefreshResult } from './feed.ts';
import type { ApyxFlashLoopEngine } from './flash-loop-engine.ts';
import { validHistoryRange, type ApyxHistoryRange, type ApyxHistoryView, type ApyxSnapshotView } from './model.ts';

export interface ApyxViews {
  view(options?: { touch?: boolean }): ApyxSnapshotView;
  history(range: ApyxHistoryRange): ApyxHistoryView;
  refresh(signal?: AbortSignal): Promise<ApyxRefreshResult>;
  alertsView?(): ApyxAlertsView;
  saveAlerts?(body: unknown): ApyxAlertsView;
  testAlert?(): Promise<{ ok: true; robot: string; sentAt: number }>;
  exec?: ApyxExecEngine;
  execError?: string | null;
  flashLoop?: ApyxFlashLoopEngine;
  flashLoopError?: string | null;
}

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
      'vault-emergency-pause', 'vault-invalidate', 'vault-deploy',
      'fl-config', 'fl-start', 'fl-pause', 'fl-stop', 'fl-trigger', 'fl-deloop', 'fl-dismiss',
      'fl-vault-deploy', 'fl-emergency-pause', 'fl-reset-reverts',
    ],
    writePaths: [
      `${EXEC_BASE}/config`,
      `${EXEC_BASE}/start`,
      `${EXEC_BASE}/pause`,
      `${EXEC_BASE}/stop`,
      `${EXEC_BASE}/emergency-cancel`,
      `${EXEC_BASE}/wallet/approve`,
      `${EXEC_BASE}/vault/emergency-pause`,
      `${EXEC_BASE}/vault/invalidate-orders`,
      `${EXEC_BASE}/vault/deploy`,
      UNWIND_RE,
      DISMISS_RE,
      `${FL_BASE}/config`,
      `${FL_BASE}/start`,
      `${FL_BASE}/pause`,
      `${FL_BASE}/stop`,
      `${FL_BASE}/trigger`,
      `${FL_BASE}/deloop`,
      `${FL_BASE}/vault/deploy`,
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
            await request.readJson();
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
          await request.readJson();
          return ok(await apyx.testAlert());
        },
      },

      // ---- CoW 执行与对冲（仅网页登录会话） ----
      execRoute('GET', `${EXEC_BASE}/state`, exec => ok(exec.stateView({ touch: true }))),
      execRoute('GET', `${EXEC_BASE}/history`, (exec, { url: { searchParams } }) => {
        const page = parsePage(searchParams.get('before'), searchParams.get('limit'), 100, 30);
        return ok(exec.historyView({
          before: page.before,
          limit: page.limit,
          mode: parseModeFilter(searchParams.get('mode')),
        }));
      }),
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
        const body = exactKeys(await request.readJson(), ['requestId'], ['note']);
        return ok(await exec.dismissPosition({
          requestId: requireRequestId(body.requestId),
          positionId: match[1]!,
          note: body.note,
        }, sessionId));
      }),

      // ---- 专用热钱包与有界授权 ----
      execRoute('POST', `${EXEC_BASE}/wallet/setup`, async (exec, request) => {
        return ok(await exec.setupWallet(await request.readJson()));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/wallet/rpc`, async (exec, request) => {
        return ok(await exec.updateWalletRpc(await request.readJson()));
      }, 25_000),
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
          ['vaultAddress', 'owner', 'operator', 'guardConfig', 'token', 'amount', 'expectedAllowanceRaw', 'newOperator', 'orderUids', 'newOwner', 'tokenAddress', 'to', 'amountRaw', 'amountWei', 'amountEth'],
        );
        return ok(await exec.ownerCalldata(body));
      }),
      execRoute('POST', `${EXEC_BASE}/vault/stage`, async (exec, request) => {
        const body = exactKeys(await request.readJson(), ['operatorPrivateKey', 'expectedOwner'], ['guardConfig', 'rpcUrl']);
        return ok(await exec.stageVaultDeploy(body));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/vault/deploy`, async (exec, request, sessionId) => {
        // 同会话可以按原请求完整重放升级前的回执。首次执行须在生命周期队列内核对全部确认字段。
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmOperator'], ['deploymentDigest', 'setupId', 'expectedDeploymentHash', 'freshDeployment']);
        if (body.freshDeployment !== undefined && typeof body.freshDeployment !== 'boolean') throw new ContractError(400, 'invalid_confirmation', 'freshDeployment 须为布尔值');
        return ok(await exec.deployVault({
          requestId: requireRequestId(body.requestId),
          confirmOperator: body.confirmOperator,
          deploymentDigest: body.deploymentDigest,
          setupId: body.setupId,
          expectedDeploymentHash: body.expectedDeploymentHash,
          ...(body.freshDeployment === true ? { freshDeployment: true } : {}),
        }, sessionId));
      }, 45_000),
      execRoute('POST', `${EXEC_BASE}/vault/stage/absent`, async (exec, request) => {
        const body = exactKeys(await request.readJson(), ['confirmOperator', 'deploymentDigest', 'sender', 'nonce', 'vaultAddress']);
        return ok(await exec.stagedVaultAbsent(body));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/vault/stage/adopt`, async (exec, request) => {
        const body = exactKeys(await request.readJson(), ['setupId', 'vaultAddress', 'confirmOperator', 'creationTxHash'], ['creationSender', 'historical']);
        if (body.historical !== undefined && typeof body.historical !== 'boolean') throw new ContractError(400, 'invalid_confirmation', 'historical 须为布尔值');
        return ok(await exec.adoptStagedVault(body));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/vault/stage/rpc`, async (exec, request) => {
        const body = exactKeys(await request.readJson(), ['setupId'], ['rpcUrl']);
        return ok(await exec.updateVaultSetupRpc(body));
      }, 25_000),
      execRoute('POST', `${EXEC_BASE}/vault/stage/reset`, async (exec, request) => {
        const body = exactKeys(await request.readJson(), ['confirm', 'setupId', 'expectedDeploymentHash']);
        return ok(await exec.resetVaultSetup(body));
      }),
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

      // ---- apyUSD 单块原子循环贷（仅网页登录会话） ----
      flRoute('GET', `${FL_BASE}/state`, fl => ok(fl.stateView())),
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
          ['equityUsdc', 'amountRaw', 'repayShares', 'withdrawApy', 'routerPreference'],
        );
        return ok(await fl.quotePreview(body, request.signal));
      }, 20_000),
      flRoute('POST', `${FL_BASE}/config`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'expectedRevision', 'config']);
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
      flRoute('POST', `${FL_BASE}/deloop`, async (fl, request, sessionId) => {
        const body = exactKeys(
          await request.readJson(),
          ['requestId', 'confirmWallet'],
          ['expectedSessionId', 'positionId', 'closeAll', 'repayShares', 'withdrawApy', 'routerPreference', 'forceCloseShortOnly'],
        );
        return ok(await fl.manualDeLoop({
          requestId: requireRequestId(body.requestId),
          confirmWallet: body.confirmWallet,
          expectedSessionId: body.expectedSessionId,
          positionId: body.positionId,
          closeAll: body.closeAll,
          repayShares: body.repayShares,
          withdrawApy: body.withdrawApy,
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
      flRoute('POST', `${FL_BASE}/vault/deploy`, async (fl, request, sessionId) => {
        const body = exactKeys(await request.readJson(), ['requestId', 'confirmOperator']);
        return ok(await fl.deployVault({
          requestId: requireRequestId(body.requestId),
          confirmOperator: body.confirmOperator,
        }, sessionId));
      }, 45_000),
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
          ['operatorPrivateKey', 'vaultAddress'],
          ['expectedOwner', 'flashbotsIdentityKey', 'rpcUrl', 'wsRpcUrl'],
        );
        return ok(await fl.setupWallet(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/wallet/rpc`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), [], ['rpcUrl', 'wsRpcUrl']);
        return ok(await fl.updateWalletRpc(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/wallet/reset`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), ['confirm']);
        return ok(await fl.resetWallet(body));
      }),
      flRoute('POST', `${FL_BASE}/vault/stage`, async (fl, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['operatorPrivateKey', 'expectedOwner'],
          ['guardConfig', 'flashbotsIdentityKey', 'rpcUrl', 'wsRpcUrl'],
        );
        return ok(await fl.stageVaultDeploy(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/vault/stage/adopt`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), ['vaultAddress', 'confirmOperator']);
        return ok(await fl.adoptStagedVault(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/vault/stage/rpc`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), [], ['rpcUrl', 'wsRpcUrl']);
        return ok(await fl.updateSetupRpc(body));
      }, 25_000),
      flRoute('POST', `${FL_BASE}/vault/stage/reset`, async (fl, request) => {
        const body = exactKeys(await request.readJson(), ['confirm']);
        return ok(await fl.resetVaultSetup(body));
      }),
      flRoute('POST', `${FL_BASE}/vault/owner-calldata`, async (fl, request) => {
        const body = exactKeys(
          await request.readJson(),
          ['action'],
          [
            'vaultAddress', 'owner', 'operator', 'guardConfig', 'amount', 'allowParaswap', 'allowPendle',
            'newOperator', 'repayShares', 'withdrawCollateralApy', 'minUsdcOut', 'deadlineBlock',
            'routerMode', 'routerData', 'assets', 'shares', 'to', 'amountRaw', 'apyShares',
            'tokenId', 'receiver', 'tokenAddress', 'amountWei', 'amountEth', 'newOwner',
          ],
        );
        return ok(fl.ownerCalldata(body));
      }),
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
