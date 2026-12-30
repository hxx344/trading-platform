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

/** configError 安全降级态下也允许直接保存以恢复受损配置文件（即便保持全 off）。 */
export function canSaveCredentialReuse(
  view: CredentialReuseView | null | undefined,
  draft: CredentialReuseDraft,
): boolean {
  if (!view) return false;
  return Boolean(view.configError) || hasCredentialReuseChanges(view, draft);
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

export interface TradeKeyConfirmDialogSpec {
  title: string;
  message: string;
  confirmLabel: string;
}

/** 按本次启用的 readonly_over_trade_key 目标生成准确的交易密钥只读复用二次确认文案。 */
export function tradeKeyConfirmDialog(
  view: CredentialReuseView | null | undefined,
  draft: CredentialReuseDraft,
): TradeKeyConfirmDialogSpec | null {
  if (!view) return null;
  const targets = view.consumers.filter(consumer => {
    if (consumer.boundary !== 'readonly_over_trade_key') return false;
    const next = draft[consumer.id];
    return next !== undefined && next !== 'off' && next !== consumer.selectedChoice;
  });
  if (targets.length === 0) return null;
  const hasGate = targets.some(item => item.id === 'asset:gate');
  const hasBitget = targets.some(item => item.id === 'asset:bitget');
  if (hasBitget && !hasGate) {
    return {
      title: '确认资产账本复用 Bitget 交易 API（仅只读）',
      message: '启用后，资产账本将在未配置独立只读连接时，借用原生跨所的 Bitget API 仅发送只读 GET 资产估值查询与链上充值地址核验（绝不下单、划转或复制密钥入资产库）。建议优先为资产账本配置独立只读 Key；是否仍要启用此复用？',
      confirmLabel: '确认只读复用',
    };
  }
  if (hasGate && hasBitget) {
    return {
      title: '确认资产账本复用 Gate / Bitget 交易 API（仅只读）',
      message: '启用后，资产账本将在未配置独立只读连接时，借用所选交易模块的 Gate 与 Bitget API 仅发送只读 GET 余额与充值地址核验查询（绝不下单、划转或持久化密钥副本）。建议优先为资产账本配置独立只读 Key；是否仍要启用此复用？',
      confirmLabel: '确认只读复用',
    };
  }
  return {
    title: '确认资产账本复用交易 API（仅只读）',
    message: '启用后，资产账本将在未配置独立只读连接时，借用所选交易模块的 Gate API 仅发送只读 GET 余额查询（绝不下单、划转或持久化密钥副本）。建议优先为资产账本配置独立只读 Key；是否仍要启用此复用？',
    confirmLabel: '确认只读复用',
  };
}

export interface BitgetQuickReuseInfo {
  providerLabel: string;
  accountModeHint: string | null;
  maskedIdentity: string | null;
}

/** 仅当资产账本未配置 Bitget 连接、复用配置正常、尚未开启复用且原生跨所 Bitget 可用时，允许在资产页 Bitget 卡片直接一键启用复用。 */
export function canQuickReuseBitget(
  view: CredentialReuseView | null | undefined,
  bitgetConfigured: boolean,
): BitgetQuickReuseInfo | null {
  if (bitgetConfigured || !view || view.configError) return null;
  const provider = view.providers.find(item => item.id === 'native-spread:bitget');
  const consumer = view.consumers.find(item => item.id === 'asset:bitget');
  if (!provider?.available || !consumer || consumer.ownConfigured || consumer.active || consumer.selectedChoice !== 'off') return null;
  return {
    providerLabel: provider.label,
    accountModeHint: provider.accountModeHint,
    maskedIdentity: provider.maskedIdentity,
  };
}

/** Step-Up 弹窗等待期间复核原生跨所 Bitget 复用目标未发生切换、下线或模式变更。 */
export function sameQuickReuseTarget(
  expected: BitgetQuickReuseInfo | null,
  current: BitgetQuickReuseInfo | null,
): boolean {
  if (!expected || !current) return false;
  return expected.providerLabel === current.providerLabel
    && expected.accountModeHint === current.accountModeHint
    && expected.maskedIdentity === current.maskedIdentity;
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
  const recovering = Boolean(view.configError);
  for (const consumer of view.consumers) {
    const next = effectiveChoiceOf(consumer, draft);
    if (recovering) {
      bindings[consumer.id] = next;
      changed = true;
    } else if (draft[consumer.id] !== undefined && next !== consumer.selectedChoice) {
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

export type CredentialReusePatch = NonNullable<ReturnType<typeof buildCredentialReusePatch>>;

/** Step-Up / 2FA 重放与二次确认后的目标一致性校验：任一拟启用来源身份/模式/可用性变化、降级态切换或待提交载荷漂移均阻断重放。 */
export function canReplayCredentialReuseSave(
  expectedView: CredentialReuseView | null | undefined,
  expectedPatch: CredentialReusePatch | null | undefined,
  latestView: CredentialReuseView | null | undefined,
  draft: CredentialReuseDraft,
): boolean {
  if (!expectedView || !expectedPatch || !latestView) return false;
  if (Boolean(latestView.configError) !== Boolean(expectedView.configError)) return false;
  if (!canSaveCredentialReuse(latestView, draft)) return false;
  const expectedConfirm = Boolean(expectedPatch.confirmTradeKeyRead);
  if (requiresTradeKeyConfirmation(latestView, draft) && !expectedConfirm) return false;
  const latestPatch = buildCredentialReusePatch(latestView, draft, expectedConfirm);
  if (!latestPatch) return false;
  const expEntries = Object.entries(expectedPatch.bindings) as [CredentialReuseConsumerId, CredentialReuseChoice][];
  const latEntries = Object.entries(latestPatch.bindings) as [CredentialReuseConsumerId, CredentialReuseChoice][];
  if (expEntries.length !== latEntries.length) return false;
  for (const [consumerId, choice] of expEntries) {
    if (latestPatch.bindings[consumerId] !== choice) return false;
    const expConsumer = expectedView.consumers.find(item => item.id === consumerId);
    const latConsumer = latestView.consumers.find(item => item.id === consumerId);
    if (!expConsumer || !latConsumer || Boolean(expConsumer.ownConfigured) !== Boolean(latConsumer.ownConfigured)) {
      return false;
    }
    if (choice === 'auto') {
      if (expConsumer.effectiveProviderId !== latConsumer.effectiveProviderId) return false;
      continue;
    }
    if (choice !== 'off') {
      const expProvider = expectedView.providers.find(item => item.id === choice);
      const latProvider = latestView.providers.find(item => item.id === choice);
      if (
        !expProvider
        || !latProvider
        || expProvider.available !== latProvider.available
        || expProvider.label !== latProvider.label
        || expProvider.accountModeHint !== latProvider.accountModeHint
        || expProvider.maskedIdentity !== latProvider.maskedIdentity
      ) {
        return false;
      }
      if (
        expConsumer.boundary === 'readonly_over_trade_key'
        && choice !== expConsumer.selectedChoice
        && !latProvider.available
      ) {
        return false;
      }
    }
  }
  return true;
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
