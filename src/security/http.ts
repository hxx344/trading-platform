// 安全加固与不可篡改审计 HTTP 路由（/api/security/*，docs/security-audit.md）：
// - 所有接口均为页面登录会话专属，只读令牌一律 403（不在 READ_TOKEN_ROUTES，且处理器内二次校验 access === 'session'）；
// - 所有 POST 接口由主 HTTP 入口强制校验 x-pa-executor: 1 与 application/json，高危写操作由 step-up 守卫拦截。
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, StepUpBrowser } from '../module-routes.ts';
import { isStepUpScope } from './step-up-scope.ts';
import { throttleAddress } from '../login-password.ts';
import { AUDIT_MAX_EXPORT_LIMIT, AUDIT_MAX_QUERY_LIMIT, type AuditLogStore } from './audit-log.ts';
import type { KeyRotationTracker } from './key-rotation.ts';
import type { PersistentLoginThrottle } from './login-throttle.ts';
import type { StepUpManager } from './step-up.ts';
import type { TotpManager } from './totp.ts';
import type { AuditOutcome, AuditQueryParams, KeyRotationKind, SecurityStatusView } from './types.ts';

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
const bad = (code: string, message: string): ModuleJsonReply => ({ status: 400, body: { code, message } });

function requireSession(request: ModuleRequest): string {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '安全加固与操作审计接口仅对已登录的页面会话开放');
  }
  return request.sessionId;
}

function parseAuditQuery(url: URL, maxLimit: number, allowBefore: boolean): AuditQueryParams | ModuleJsonReply {
  const allowed = new Set(['action', 'outcome', 'q', 'from', 'to', 'limit', ...(allowBefore ? ['before'] : ['format'])]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) return bad('invalid_query', `不支持的查询参数：${key}`);
  }
  const params: AuditQueryParams = {};
  const action = url.searchParams.get('action');
  if (action !== null && action.trim()) {
    if (!/^[a-zA-Z0-9_.:/-]{1,80}$/.test(action.trim())) return bad('invalid_action', 'action 筛选格式无效');
    params.action = action.trim();
  }
  const outcome = url.searchParams.get('outcome');
  if (outcome !== null && outcome.trim()) {
    if (outcome !== 'ok' && outcome !== 'denied' && outcome !== 'error') {
      return bad('invalid_outcome', 'outcome 须为 ok、denied 或 error');
    }
    params.outcome = outcome as AuditOutcome;
  }
  const q = url.searchParams.get('q');
  if (q !== null && q.trim()) {
    if (q.length > 100) return bad('invalid_q', '关键词最长 100 字符');
    params.q = q.trim();
  }
  const from = url.searchParams.get('from');
  if (from !== null && from !== '') {
    if (!/^\d{1,15}$/.test(from)) return bad('invalid_time', '起始时间须为毫秒时间戳');
    params.from = Number(from);
  }
  const to = url.searchParams.get('to');
  if (to !== null && to !== '') {
    if (!/^\d{1,15}$/.test(to)) return bad('invalid_time', '结束时间须为毫秒时间戳');
    params.to = Number(to);
  }
  if (params.from !== undefined && params.to !== undefined && params.from > params.to) {
    return bad('invalid_time', '起始时间不能晚于结束时间');
  }
  if (allowBefore) {
    const before = url.searchParams.get('before');
    if (before !== null && before !== '') {
      if (!/^[1-9]\d{0,14}$/.test(before)) return bad('invalid_cursor', '翻页游标须为正整数序号');
      params.before = Number(before);
    }
  }
  const limit = url.searchParams.get('limit');
  if (limit !== null && limit !== '') {
    if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1 || Number(limit) > maxLimit) {
      return bad('invalid_limit', `limit 须为 1–${maxLimit} 的整数`);
    }
    params.limit = Number(limit);
  }
  return params;
}

export interface SecurityHttpDeps {
  totp: TotpManager;
  throttle: PersistentLoginThrottle;
  audit: AuditLogStore;
  stepUp: StepUpManager;
  keyRotation: KeyRotationTracker;
  /** 从请求关联的客户端地址（由主 HTTP 层提供，或回退 sessionId）。 */
  clientIp?: (sessionId: string) => string;
}

export function securityHttp({ totp, throttle, audit, stepUp, keyRotation, clientIp }: SecurityHttpDeps): ModuleHttp {
  const buildStatus = (sessionId: string, browser?: StepUpBrowser): SecurityStatusView => {
    const head = audit.head();
    const kr = keyRotation.view();
    // 小规模审计表保持 30 秒全量复核周期；超大表随规模平滑放宽至最多 5 分钟，避免高频状态轮询长时间阻塞主线程。
    const verifyTtlMs = Math.min(300_000, Math.max(30_000, Math.floor(head.totalEntries / 2_000) * 30_000));
    return {
      totp: totp.status(sessionId),
      stepUp: stepUp.status(sessionId, browser),
      throttle: { ...throttle.summary(), persistent: true },
      audit: {
        ...head,
        chain: audit.cachedChainStatus(verifyTtlMs),
      },
      keyRotation: kr.summary,
    };
  };

  return {
    key: 'security',
    enabled: () => true,
    routes: [
      {
        method: 'GET',
        path: '/api/security/status',
        handle(request) {
          const sid = requireSession(request);
          if (request.url.search) return bad('invalid_query', '不接受查询参数');
          return ok(buildStatus(sid, request.stepUpBrowser));
        },
      },
      {
        method: 'POST',
        path: '/api/security/totp/setup',
        async handle(request) {
          const sid = requireSession(request);
          exactKeys(await request.readJson(), []);
          return ok(totp.beginSetup(sid));
        },
      },
      {
        method: 'POST',
        path: '/api/security/totp/confirm',
        async handle(request) {
          const sid = requireSession(request);
          const { code } = exactKeys(await request.readJson(), ['code']);
          if (typeof code !== 'string') return bad('totp_invalid_code', '请输入 6 位动态验证码');
          const result = await totp.confirmSetup(sid, code);
          stepUp.policyChanged();
          return ok({ ...result, status: buildStatus(sid) });
        },
      },
      {
        method: 'POST',
        path: '/api/security/totp/disable',
        async handle(request) {
          const sid = requireSession(request);
          exactKeys(await request.readJson(), []);
          const result = totp.disable();
          stepUp.policyChanged();
          return ok({ ...result, status: buildStatus(sid) });
        },
      },
      {
        method: 'POST',
        path: '/api/security/totp/regenerate-recovery',
        async handle(request) {
          const sid = requireSession(request);
          exactKeys(await request.readJson(), []);
          const result = await totp.regenerateRecoveryCodes();
          stepUp.policyChanged();
          return ok({ ...result, status: buildStatus(sid) });
        },
      },
      {
        method: 'POST',
        path: '/api/security/step-up',
        async handle(request) {
          const sid = requireSession(request);
          const finishRead = stepUp.beginIssueRead(sid);
          let raw: unknown;
          try { raw = await request.readJson(); } finally { finishRead(); }
          const body = exactKeys(raw, [], ['code', 'password', 'scope', 'tradingMode', 'tradingSetup']);
          const scope = body.scope === undefined ? 'standard' : body.scope;
          if (!isStepUpScope(scope) || (body.tradingMode !== undefined && typeof body.tradingMode !== 'boolean') ||
              (body.tradingSetup !== undefined && typeof body.tradingSetup !== 'boolean')) {
            return bad('invalid_input', '不支持的二次校验范围');
          }
          const ip = clientIp ? clientIp(sid) : sid;
          const ipKey = ip.includes('.') || ip.includes(':') ? throttleAddress(ip) : ip;
          const issued = await stepUp.issue({
            sessionId: sid,
            ipKey,
            scope,
            tradingMode: body.tradingMode === true,
            tradingSetup: body.tradingSetup === true,
            browser: request.stepUpBrowser,
            ...(typeof body.code === 'string' ? { code: body.code } : {}),
            ...(typeof body.password === 'string' ? { password: body.password } : {}),
          });
          return ok(issued);
        },
      },
      {
        method: 'POST',
        path: '/api/security/trading-mode/activity',
        async handle(request) {
          const sid = requireSession(request);
          exactKeys(await request.readJson(), []);
          return ok({ active: stepUp.recordActivity(sid, request.stepUpBrowser) });
        },
      },
      {
        method: 'POST',
        path: '/api/security/trading-mode/exit',
        async handle(request) {
          const sid = requireSession(request);
          exactKeys(await request.readJson(), []);
          stepUp.revokeSession(sid);
          request.stepUpBrowser?.setProof('');
          return ok({ active: false });
        },
      },
      {
        method: 'POST',
        path: '/api/security/settings',
        async handle(request) {
          const sid = requireSession(request);
          const { requireStepUpWithout2fa } = exactKeys(await request.readJson(), ['requireStepUpWithout2fa']);
          if (typeof requireStepUpWithout2fa !== 'boolean') {
            return bad('invalid_input', 'requireStepUpWithout2fa 须为布尔值');
          }
          stepUp.setRequireWithout2fa(requireStepUpWithout2fa);
          return ok(buildStatus(sid));
        },
      },
      {
        method: 'GET',
        path: '/api/security/key-rotation',
        handle(request) {
          requireSession(request);
          if (request.url.search) return bad('invalid_query', '不接受查询参数');
          return ok(keyRotation.view());
        },
      },
      {
        method: 'POST',
        path: '/api/security/key-rotation/mark-rotated',
        async handle(request) {
          requireSession(request);
          const body = exactKeys(await request.readJson(), ['id'], ['cycleDays', 'note', 'rotatedAt']);
          if (typeof body.id !== 'string') return bad('invalid_id', '缺少有效的 id');
          if (body.cycleDays !== undefined && typeof body.cycleDays !== 'number') {
            return bad('invalid_cycle_days', '轮换周期须为整数天数');
          }
          if (body.rotatedAt !== undefined && typeof body.rotatedAt !== 'number') {
            return bad('invalid_time', '轮换时间戳须为数字');
          }
          if (body.note !== undefined && typeof body.note !== 'string') {
            return bad('invalid_input', '备注须为字符串');
          }
          return ok(keyRotation.markRotated({
            id: body.id,
            ...(body.cycleDays !== undefined ? { cycleDays: body.cycleDays } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.rotatedAt !== undefined ? { rotatedAt: body.rotatedAt } : {}),
          }));
        },
      },
      {
        method: 'POST',
        path: '/api/security/key-rotation/register',
        async handle(request) {
          requireSession(request);
          const body = exactKeys(await request.readJson(), ['label', 'kind'], ['cycleDays', 'createdAt', 'note']);
          if (typeof body.label !== 'string') return bad('invalid_input', 'label 须为字符串');
          if (body.kind !== 'api_key' && body.kind !== 'hot_wallet') {
            return bad('invalid_kind', 'kind 须为 api_key 或 hot_wallet');
          }
          if (body.cycleDays !== undefined && typeof body.cycleDays !== 'number') {
            return bad('invalid_cycle_days', '轮换周期须为整数天数');
          }
          if (body.createdAt !== undefined && typeof body.createdAt !== 'number') {
            return bad('invalid_time', '创建时间须为毫秒时间戳');
          }
          if (body.note !== undefined && typeof body.note !== 'string') {
            return bad('invalid_input', '备注须为字符串');
          }
          return ok(keyRotation.registerManual({
            label: body.label,
            kind: body.kind as KeyRotationKind,
            ...(body.cycleDays !== undefined ? { cycleDays: body.cycleDays } : {}),
            ...(body.createdAt !== undefined ? { createdAt: body.createdAt } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
          }));
        },
      },
      {
        method: 'POST',
        path: '/api/security/key-rotation/remove',
        async handle(request) {
          requireSession(request);
          const { id } = exactKeys(await request.readJson(), ['id']);
          if (typeof id !== 'string') return bad('invalid_id', 'id 须为字符串');
          return ok(keyRotation.removeManual(id));
        },
      },
      {
        method: 'POST',
        path: '/api/security/key-rotation/defaults',
        async handle(request) {
          requireSession(request);
          const { apiKeyCycleDays, walletCycleDays } = exactKeys(await request.readJson(), ['apiKeyCycleDays', 'walletCycleDays']);
          if (typeof apiKeyCycleDays !== 'number' || typeof walletCycleDays !== 'number') {
            return bad('invalid_cycle_days', '默认轮换周期须为整数天数');
          }
          return ok(keyRotation.updateDefaults({ apiKeyCycleDays, walletCycleDays }));
        },
      },
      {
        method: 'GET',
        path: '/api/security/audit',
        handle(request) {
          requireSession(request);
          const parsed = parseAuditQuery(request.url, AUDIT_MAX_QUERY_LIMIT, true);
          if ('status' in parsed) return parsed;
          return ok(audit.query(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/security/audit/verify',
        async handle(request) {
          requireSession(request);
          exactKeys(await request.readJson(), []);
          return ok(audit.verifyChain());
        },
      },
      {
        method: 'GET',
        path: '/api/security/audit/export',
        handle(request) {
          requireSession(request);
          const rawFmt = request.url.searchParams.get('format') ?? 'json';
          if (rawFmt !== 'json' && rawFmt !== 'csv') {
            return bad('invalid_format', 'format 须为 json 或 csv');
          }
          const parsed = parseAuditQuery(request.url, AUDIT_MAX_EXPORT_LIMIT, false);
          if ('status' in parsed) return parsed;
          return ok(audit.exportEntries(parsed, rawFmt));
        },
      },
    ],
    fallbacks: [
      {
        prefix: '/api/security/',
        handle(request) {
          requireSession(request);
          return { status: 404, body: { code: 'not_found', message: '不存在' } };
        },
      },
    ],
  };
}
