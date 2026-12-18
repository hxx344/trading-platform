// Apyx apyUSD 循环贷通用无特征金库（MorphoLoopVault）接入与冷钱包 Owner 操作台入口（R3，Wave 4 结构拆分）。
// 子模块拆分在 web/src/apyx-loop/{shared,FlashLoopBindSection,useFlashLoopConsole,PinIdentitySection,QuickOpsSection,AdvancedOwnerSection,FlashLoopOwnerConsole}。
import type { Dispatch, SetStateAction } from 'react';
import { ApyxOperatorRotation, loopRotation } from './ApyxOperatorRotation.tsx';
import { Callout } from './StateViews.tsx';
import { flBackendConflictReason, normalizeOfflineFlashState } from './apyx-flash-loop-binding.ts';
import type { FlashLoopVaultBinding } from './apyx-flash-loop-binding.ts';
import { shortHex } from './apyx-flash-loop-form.ts';
import type { FlashLoopQuoteSnapshot, FlashLoopStateView } from './apyx-flash-loop-form.ts';
import { FlashLoopBindSection } from './apyx-loop/FlashLoopBindSection.tsx';
import { FlashLoopOwnerConsole } from './apyx-loop/FlashLoopOwnerConsole.tsx';
import type { DeploySessionMemory, DeployedProfileFile } from './apyx-vault-deploy.ts';

export function ApyxLoopVaultPanel({
  state,
  binding,
  otherModuleOperators = [],
  deploySession,
  onDeploySessionChange,
  onDeployedProfile,
  onRememberBinding,
  onRotationPinSaved,
  onClearBinding,
  liveError,
  offlineEmergency = false,
  onOfflineEmergencyChange,
  latestQuote,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: {
  state: FlashLoopStateView;
  binding: FlashLoopVaultBinding | null;
  otherModuleOperators?: readonly (string | null | undefined)[];
  deploySession?: DeploySessionMemory;
  onDeploySessionChange?: Dispatch<SetStateAction<DeploySessionMemory>>;
  onDeployedProfile?: (profileFile: DeployedProfileFile) => void;
  onRememberBinding: (pin: FlashLoopVaultBinding, options?: { offlineEmergency?: boolean }) => void;
  onRotationPinSaved: (pin: FlashLoopVaultBinding) => void;
  onClearBinding: () => void;
  liveError: string | null;
  offlineEmergency?: boolean;
  onOfflineEmergencyChange?: (next: boolean) => void;
  latestQuote: FlashLoopQuoteSnapshot | null;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}) {
  const rawBackendConflict = flBackendConflictReason(state.wallet, binding);
  const effectiveOffline = Boolean(offlineEmergency);

  if (!state.wallet.configured && !effectiveOffline) {
    return <FlashLoopBindSection
      state={state}
      binding={binding}
      otherModuleOperators={otherModuleOperators}
      deploySession={deploySession}
      onDeploySessionChange={onDeploySessionChange}
      onDeployedProfile={onDeployedProfile}
      onOpenOfflineConsole={binding && onOfflineEmergencyChange ? () => onOfflineEmergencyChange(true) : undefined}
      onRememberBinding={onRememberBinding}
      onRefresh={onRefresh}
      onCommit={onCommit}
      onExpired={onExpired}
    />;
  }

  const effectiveState: FlashLoopStateView = effectiveOffline && binding
    ? normalizeOfflineFlashState(state, binding, rawBackendConflict ?? '纯本机应急恢复模式（已忽略不可信后端金库状态）')
    : state;

  return <div className="apyx-stack">
    {effectiveOffline && binding ? (
      <Callout
        tone="warning"
        action={onOfflineEmergencyChange
          ? { label: '退出纯本机应急恢复模式', onClick: () => onOfflineEmergencyChange(false) }
          : undefined}
      >
        当前已切换至纯本机应急恢复模式（本机固定循环贷金库 {shortHex(binding.vaultAddress, 10, 8)}，原因：{rawBackendConflict ?? '手动开启应急恢复'}）。本模式已清空并忽略不可信后端字段，仅开放暂停、禁用路由、逃生平仓、提资与所有权移交等恢复操作，严禁正向入金与启用路由。
      </Callout>
    ) : null}
    {!effectiveOffline ? <ApyxOperatorRotation config={loopRotation} state={state} onPinSaved={onRotationPinSaved} onCommit={onCommit} onExpired={onExpired} /> : null}
    <FlashLoopOwnerConsole
      key={JSON.stringify(binding)}
      state={effectiveState}
      binding={binding}
      liveError={liveError ?? (effectiveOffline && rawBackendConflict ? `后端状态冲突（${rawBackendConflict}），已切换至纯本机应急恢复模式` : null)}
      offlineEmergency={effectiveOffline}
      onOfflineEmergencyChange={onOfflineEmergencyChange}
      rawBackendConflict={rawBackendConflict}
      latestQuote={effectiveOffline ? null : latestQuote}
      onRememberBinding={onRememberBinding}
      onClearBinding={onClearBinding}
      onRefresh={onRefresh}
      onCommit={onCommit}
      onExpired={onExpired}
      onCopy={onCopy}
    />
  </div>;
}
