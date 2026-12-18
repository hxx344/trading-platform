// 设置页「跨模块兼容 API 复用」面板的纯数据与表单辅助（无 DOM 依赖，可供 Node 单测直接验证）。
import type {
  CredentialReuseBoundary,
  CredentialReuseChoice,
  CredentialReuseConsumerId,
  CredentialReuseConsumerView,
  CredentialReuseProviderId,
  CredentialReuseProviderView,
  CredentialReuseStaticLink,
  CredentialReuseView,
  ProviderKeyKind,
} from '../../../src/service/credential-reuse.ts';

export type {
  CredentialReuseBoundary,
  CredentialReuseChoice,
  CredentialReuseConsumerId,
  CredentialReuseConsumerView,
  CredentialReuseProviderId,
  CredentialReuseProviderView,
  CredentialReuseStaticLink,
  CredentialReuseView,
  ProviderKeyKind,
};

export const CREDENTIAL_REUSE_PATH = '/api/credential-reuse';
export const CREDENTIAL_REUSE_REFRESH_MS = 15_000;

export const PROVIDER_KIND_LABELS: Readonly<Record<ProviderKeyKind, string>> = {
  trade: '交易密钥',
  readonly: '只读密钥',
  public_address: '公开地址',
};

export const BOUNDARY_LABELS: Readonly<Record<CredentialReuseBoundary, string>> = {
  readonly: '只读复用',
  readonly_over_trade_key: '复用交易密钥只读（需确认）',
};

export type CredentialReuseDraft = Partial<Record<CredentialReuseConsumerId, CredentialReuseChoice>>;

export function effectiveChoiceOf(
  consumer: Pick<CredentialReuseConsumerView, 'id' | 'selectedChoice'>,
  draft: CredentialReuseDraft,
): CredentialReuseChoice {
  return draft[consumer.id] ?? consumer.selectedChoice;
}

export function hasCredentialReuseChanges(
  view: CredentialReuseView | null | undefined,
  draft: CredentialReuseDraft,
): boolean {
  if (!view) return false;
  return view.consumers.some(consumer => {
    const next = draft[consumer.id];
    return next !== undefined && next !== consumer.selectedChoice;
  });
}

/** 仅当某消费端属于 readonly_over_trade_key 且本次拟变更为新的非 off 来源时，需要额外确认弹窗。 */
export function requiresTradeKeyConfirmation(
  view: CredentialReuseView | null | undefined,
  draft: CredentialReuseDraft,
): boolean {
  if (!view) return false;
  return view.consumers.some(consumer => {
    if (consumer.boundary !== 'readonly_over_trade_key') return false;
    const next = draft[consumer.id];
    return next !== undefined && next !== 'off' && next !== consumer.selectedChoice;
  });
}

export function buildCredentialReusePatch(
  view: CredentialReuseView,
  draft: CredentialReuseDraft,
  confirmTradeKeyRead = false,
): {
  bindings: Partial<Record<CredentialReuseConsumerId, CredentialReuseChoice>>;
  confirmTradeKeyRead?: true;
} | null {
  const bindings: Partial<Record<CredentialReuseConsumerId, CredentialReuseChoice>> = {};
  let changed = false;
  for (const consumer of view.consumers) {
    const next = draft[consumer.id];
    if (next !== undefined && next !== consumer.selectedChoice) {
      bindings[consumer.id] = next;
      changed = true;
    }
  }
  if (!changed) return null;
  return {
    bindings,
    ...(confirmTradeKeyRead ? { confirmTradeKeyRead: true } : {}),
  };
}

export function consumerStatusSummary(consumer: CredentialReuseConsumerView): {
  tone: 'ok' | 'info' | 'warn' | 'muted';
  text: string;
} {
  if (consumer.ownConfigured) {
    return { tone: 'info', text: '独立连接优先' };
  }
  if (consumer.selectedChoice === 'off') {
    return { tone: 'muted', text: '已关闭复用' };
  }
  if (consumer.active && consumer.effectiveProviderLabel) {
    return { tone: 'ok', text: `已互通：${consumer.effectiveProviderLabel}` };
  }
  return { tone: 'warn', text: '待源模块配置' };
}
