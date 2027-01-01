import { ApiError } from '../api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from './step-up-client.ts';

// 命中网关前置鉴权 / CSRF / 只读令牌 / 二次校验门禁时，请求在进入任何业务执行器前已被拦截（src/http.ts），
// 从未写入领域账本或派发至外部交易所，应立即释放本地待核对槽位并原样透传错误，防止自锁（P1-1 / P1-9 / #85 P1-4）。
const PRE_DISPATCH_FORBIDDEN_CODES = new Set(['step_up_required', 'totp_file_invalid', 'csrf', 'read_only', 'trade_session_changed']);

export function isPreDispatchAuthRejection(error: unknown): boolean {
  if (error instanceof StepUpCancelledError || error instanceof StepUpUnavailableError) return true;
  if (!(error instanceof ApiError)) return false;
  if (error.status === 401) return true;
  if (error.status !== 403) return false;
  const code = error.code ?? (error.body as { code?: unknown } | null)?.code;
  return typeof code === 'string' && PRE_DISPATCH_FORBIDDEN_CODES.has(code);
}
