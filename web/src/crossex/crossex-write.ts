import { api, ApiError } from '../api.ts';
import { readAccessDenied } from '../live-resource.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { parseStepUpChallenge, StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';

export interface WriteReadFence {
  /** 写操作开始或结束时推进代次，作废此前发出的在途状态读取（L089）。 */
  bump(): void;
  /** 当前写入代次。 */
  epoch(): number;
  /** 带 L089 写入作废守卫的状态读取：读取期间发生写入则丢弃旧快照并重读。 */
  read<T>(fetchOnce: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T>;
}

export function createWriteReadFence(maxRetries = 3): WriteReadFence {
  let version = 0;
  return {
    bump() { version++; },
    epoch() { return version; },
    async read<T>(fetchOnce: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const started = version;
        let value: T;
        try {
          value = await fetchOnce(signal);
        } catch (error) {
          if (signal.aborted || version === started || readAccessDenied(error)) throw error;
          continue;
        }
        signal.throwIfAborted();
        if (version === started) return value;
      }
      throw new Error('状态持续更新，本次读取未完成');
    },
  };
}

export type StepUpFailure = {
  readonly kind: 'cancelled' | 'unavailable' | 'unrecoverable' | 'required';
  readonly message: string;
};

/** 区分 Step-Up 弹窗取消、弹窗不可用与 403 step_up_required（含 totp.json 异常 fail-closed 等不可恢复场景）。 */
export function classifyStepUpFailure(error: unknown): StepUpFailure | null {
  if (error instanceof StepUpCancelledError) {
    return {
      kind: 'cancelled',
      message: error.message.trim() || '已取消高危操作二次校验，未重发请求',
    };
  }
  if (error instanceof StepUpUnavailableError) {
    return {
      kind: 'unavailable',
      message: error.message.trim() || '二次校验弹窗暂不可用，请刷新页面后重试',
    };
  }
  if (error instanceof ApiError && error.status === 403 && error.code === 'totp_file_invalid') {
    return {
      kind: 'unrecoverable',
      message: error.message.trim() || '高危操作二次校验暂不可用，请检查服务端安全配置',
    };
  }
  if (error instanceof ApiError && error.status === 403 && error.code === 'step_up_required') {
    const parsed = parseStepUpChallenge(error.body, error.message);
    if (parsed.kind === 'unrecoverable') {
      return {
        kind: 'unrecoverable',
        message: error.message.trim() || '高危操作二次校验暂不可用，请检查服务端安全配置',
      };
    }
    return {
      kind: 'required',
      message: error.message.trim() || '高危操作二次校验未通过，请重新验证后再试',
    };
  }
  return null;
}

/**
 * 统一处理 CrossEx 写通道异常（#85 P1-3 / P1-4）：
 * - 401 触发 onExpired 并原样重抛 ApiError；
 * - Step-Up 取消/不可用/403 step_up_required 先尝试原子封存原号：若服务端已受理（accepted）转交领域恢复，否则原样重抛前置拒单错误以便 submitDomainTrade 立即释放槽位；
 * - 403 csrf / 403 read_only 等其他前置门禁原样重抛，绝不吞掉成普通 Error 导致槽位自锁；
 * - 其余异常才交回 submitDomainTrade 走权威状态查询。
 */
export async function handleCrossExSendError(opts: {
  error: unknown;
  operation: string;
  requestId: string;
  sessionScope: string;
  isCurrentSession: () => boolean;
  onExpired: () => void;
  onStepUp: (failure: StepUpFailure) => void;
  onRefusalHint: (error: ApiError) => void;
  postSeal?: SealStepUpOptions['postSeal'];
}): Promise<never> {
  const { error, operation, requestId, sessionScope, isCurrentSession, onExpired, onStepUp, onRefusalHint, postSeal } = opts;
  if (error instanceof ApiError && error.status === 401) {
    onExpired();
    throw error;
  }
  const stepUpFailure = classifyStepUpFailure(error);
  if (stepUpFailure) {
    onStepUp(stepUpFailure);
    const sealed = await sealUnreachedStepUpRequest({
      operation,
      requestId,
      sessionScope,
      isCurrentSession,
      onExpired,
      postSeal,
    });
    if (sealed === 'accepted') {
      throw new Error(stepUpFailure.message);
    }
    throw error;
  }
  if (isPreDispatchAuthRejection(error)) {
    throw error;
  }
  if (error instanceof ApiError) {
    onRefusalHint(error);
  }
  throw new Error('等待核对原请求');
}

/**
 * 仅当权威状态查询已确认该精确原请求被拒绝/封存后，才用真实 Step-Up 原因替换通用拒绝文案；
 * 若原请求实际已被受理或仍待核对，则保持领域恢复语义不被破坏（L204）。
 */
export function confirmedStepUpRefusal(
  requestId: string,
  stepUp: StepUpFailure | undefined,
  error: unknown,
): string | null {
  if (!requestId || !stepUp || !(error instanceof Error)) return null;
  if (error.message !== '原请求 ' + requestId + ' 已被拒绝，未派发。') return null;
  return `${stepUp.message}（原请求 ${requestId} 已封存，未派发）`;
}

export interface SealStepUpOptions {
  operation: string;
  requestId: string;
  sessionScope: string;
  isCurrentSession: () => boolean;
  onExpired: () => void;
  postSeal?: (body: { requestId: string; operation: string; sessionScope: string; confirm: true }) => Promise<{ state?: string }>;
}

/**
 * Step-Up 中间件在前置拦截后，经权威 `/api/crossex/seal` 原子核查并封存未到达执行器的原号：
 * - 若实际已受理，服务端返回 `{ state: 'accepted' }` 绝不覆盖，后续 `resolveOriginal` 自动恢复为已受理；
 * - 若未到达执行器，服务端落盘封存拒绝，后续 `resolveOriginal` 清理 `sessionStorage` 避免自锁；
 * - 若封存请求失败（网络异常/仍在处理中/401），静默保留原号等待人工核对（L204）。
 */
export async function sealUnreachedStepUpRequest({
  operation,
  requestId,
  sessionScope,
  isCurrentSession,
  onExpired,
  postSeal = body => api<{ state: string }>('/api/crossex/seal', { body }),
}: SealStepUpOptions): Promise<'accepted' | 'rejected' | 'failed'> {
  if (!isCurrentSession()) return 'failed';
  try {
    const result = await postSeal({ requestId, operation, sessionScope, confirm: true });
    if (result?.state === 'accepted' || result?.state === 'rejected') return result.state;
    return 'failed';
  } catch (sealError) {
    if (sealError instanceof ApiError && sealError.status === 401) onExpired();
    return 'failed';
  }
}
