// 仅供已命中高危规则的规范路径分级。浏览器用同一映射选择页内令牌，授权由服务端独立判定。
export type StepUpScope = 'trade' | 'risk' | 'standard' | 'update' | 'disable' | 'regenerate';
export type TradingSetupScope = 'trade' | 'leverage' | 'strategy';
export type StepUpTokenScope = StepUpScope | TradingSetupScope;

export const UPDATE_LABEL = '系统版本更新与服务重启';
export const UPDATE_PATH = '/api/update/apply';

export function isStepUpScope(value: unknown): value is StepUpScope {
  return value === 'trade' || value === 'risk' || value === 'standard' || value === 'update' || value === 'disable' || value === 'regenerate';
}

export function singleUse(scope: StepUpTokenScope): boolean {
  return scope === 'disable' || scope === 'regenerate';
}

// 只放宽日常交易指令。持久化策略设置、密钥、金库（包括紧急暂停）和人工结清等仍需短时验证。
const trades = new Set([
  '/api/confirm', '/api/four-leg/confirm', '/api/native-spread/start', '/api/native-spread/stop',
  '/api/native-spread/pause',
  '/api/apyx/exec/start', '/api/apyx/exec/pause', '/api/apyx/exec/stop',
  '/api/apyx/exec/emergency-cancel', '/api/apyx/exec/cancel-kyber-orders',
  '/api/apyx/flash-loop/start', '/api/apyx/flash-loop/pause', '/api/apyx/flash-loop/stop',
  '/api/apyx/flash-loop/trigger', '/api/apyx/flash-loop/deloop',
  '/api/apyx/flash-loop/live-test/open', '/api/mev/live/start', '/api/mev/live/stop',
  '/api/crossex/start', '/api/crossex/balance', '/api/crossex/rebalance',
  '/api/exdiv-arb/open', '/api/exdiv-arb/rebalance', '/api/exdiv-arb/close',
  '/api/exdiv-arb/bitget-koru/open', '/api/exdiv-arb/bitget-koru/close', '/api/exdiv-arb/bitget-koru/stop',
  '/api/exdiv-arb/bitget-koru/rebalance', '/api/options/tasks', '/api/options/rfq',
  '/api/options/rfq/execute', '/api/options/rfq/cancel',
  '/api/kill-switch', '/api/risk/kill-switch',
]);

export function stepUpScope(path: string, controlAction?: unknown): StepUpScope {
  // 修改后续委托与重新授权不能复用日常交易或暂停令牌。
  if (path === '/api/native-spread/rule-preview' || path === '/api/native-spread/rule-control') return 'standard';
  if (path === UPDATE_PATH) return 'update';
  if (path === '/api/crossex/control') {
    return controlAction === 'pause' || controlAction === 'stop' || controlAction === 'resume' || controlAction === 'resume-hedge'
      ? 'trade' : 'standard';
  }
  if (path === '/api/security/totp/disable') return 'disable';
  if (path === '/api/security/totp/regenerate-recovery') return 'regenerate';
  if (path === '/api/crossex/settle-leverage' || /\/leverage(?:\/|$)/.test(path) ||
      /^\/api\/risk\/(?:l205\/quotas(?:\/|$)|loss-breaker\/(?:config|release)$)/.test(path)) return 'risk';
  if (trades.has(path) || /^\/api\/jobs\/[0-9a-f-]{36}\/stop$/i.test(path) ||
      /^\/api\/options\/tasks\/[^/]+\/stop$/.test(path) ||
      /^\/api\/apyx\/exec\/positions\/[^/]+\/unwind$/.test(path) ||
      /^\/api\/varlighter\/(?:commands\/v1\/)?(?:live|scalp|maker|arb|order-bench)[/-](?:start|resume|close|stop)$/.test(path) ||
      /^\/api\/oil\/rules\/[0-9a-f-]{36}\/(?:live|start|enable|disable)$/i.test(path) ||
      /\/(?:force-unwind|force-close|liquidate)(?:\/|$)/.test(path)) return 'trade';
  return 'standard';
}

// 一起验证时仅签发交易和两个窄用途令牌。不能按分类名称、/config 后缀或整档 risk/standard 放行。
export function tradingSetupScope(scope: StepUpScope, path: string, controlAction?: unknown): TradingSetupScope | undefined {
  if (scope === 'trade') return 'trade';
  if (scope === 'risk' && path === '/api/crossex/leverage') return 'leverage';
  if (scope === 'standard' && (
    (path === '/api/crossex/control' && controlAction === 'edit-plan') ||
    /^\/api\/oil\/rules\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/update$/.test(path) ||
    path === '/api/exdiv-arb/bitget-koru/config' || path === '/api/apyx/exec/config'
  )) return 'strategy';
  return undefined;
}
