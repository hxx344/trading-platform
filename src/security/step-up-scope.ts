// 仅供已命中高危规则的规范路径分级。浏览器用同一映射选择页内令牌，授权由服务端独立判定。
export type StepUpScope = 'trade' | 'risk' | 'standard' | 'update' | 'disable' | 'regenerate';
export type StepUpTokenScope = StepUpScope;

export const UPDATE_LABEL = '系统版本更新与服务重启';
export const UPDATE_PATH = '/api/update/apply';

export function isStepUpScope(value: unknown): value is StepUpScope {
  return value === 'trade' || value === 'risk' || value === 'standard' || value === 'update' || value === 'disable' || value === 'regenerate';
}

export function singleUse(scope: StepUpTokenScope): boolean {
  return scope === 'disable' || scope === 'regenerate';
}

// 纳入交易模式的日常交易指令。凭据、钱包、金库（含紧急暂停）、L205 配额、熔断、删除与人工结清/交接仍需独立验证。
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

// 纳入交易模式的纯策略参数修改路径（不含 RPC、Builder、合约白名单、全户配额或人工交接）。
const strategyConfigs = new Set([
  '/api/crossex/rebalance-config',
  '/api/native-spread/rule-preview',
  '/api/native-spread/rule-control',
  '/api/exdiv-arb/settings',
  '/api/exdiv-arb/auto-rules',
  '/api/exdiv-arb/koru-rebalance/config',
  '/api/exdiv-arb/bitget-koru/config',
  '/api/apyx/exec/config',
  '/api/options/auto-open',
  '/api/varlighter/settings',
  '/api/varlighter/commands/v1/settings',
  '/api/varlighter/live/settings',
  '/api/varlighter/commands/v1/live-settings',
  '/api/varlighter/scalp/config',
  '/api/varlighter/commands/v1/scalp-config',
  '/api/varlighter/maker/config',
  '/api/varlighter/commands/v1/maker-config',
  '/api/varlighter/double-maker/config',
  '/api/varlighter/commands/v1/double-maker-config',
  '/api/varlighter/arb/config',
  '/api/varlighter/commands/v1/arb-config',
  '/api/varlighter/pair-mode',
  '/api/varlighter/commands/v1/pair-mode',
]);

const OIL_RULE_UPDATE_RE = /^\/api\/oil\/rules\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/update$/i;

export function isStrategyConfigPath(path: string, controlAction?: unknown): boolean {
  return (path === '/api/crossex/control' && controlAction === 'edit-plan')
    || strategyConfigs.has(path)
    || OIL_RULE_UPDATE_RE.test(path);
}

export function stepUpScope(path: string, controlAction?: unknown): StepUpScope {
  if (path === UPDATE_PATH) return 'update';
  if (path === '/api/crossex/control') {
    return controlAction === 'pause' || controlAction === 'stop' || controlAction === 'resume'
      || controlAction === 'resume-hedge' || controlAction === 'edit-plan'
      ? 'trade' : 'standard';
  }
  if (path === '/api/crossex/leverage') return 'trade';
  if (path === '/api/security/totp/disable') return 'disable';
  if (path === '/api/security/totp/regenerate-recovery') return 'regenerate';
  if (path === '/api/crossex/settle-leverage' || /\/leverage(?:\/|$)/.test(path) ||
      /^\/api\/risk\/(?:l205\/quotas(?:\/|$)|loss-breaker\/(?:config|release)$)/.test(path)) return 'risk';
  if (isStrategyConfigPath(path, controlAction)) return 'trade';
  if (trades.has(path) || /^\/api\/jobs\/[0-9a-f-]{36}\/stop$/i.test(path) ||
      /^\/api\/options\/tasks\/[^/]+\/stop$/.test(path) ||
      /^\/api\/apyx\/exec\/positions\/[^/]+\/unwind$/.test(path) ||
      /^\/api\/varlighter\/(?:commands\/v1\/)?(?:live|scalp|maker|arb|order-bench)[/-](?:start|resume|close|stop)$/.test(path) ||
      /^\/api\/oil\/rules\/[0-9a-f-]{36}\/(?:live|start|enable|disable)$/i.test(path) ||
      /\/(?:force-unwind|force-close|liquidate)(?:\/|$)/.test(path)) return 'trade';
  return 'standard';
}
