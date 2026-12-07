import { isVaultRecoveryAction } from '../../src/apyx/contracts.ts';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { sameApyxAddress } from './apyx-address.ts';
import {
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isValidVaultDomainNameInput,
  isValidVaultDomainVersionInput,
  isZeroEthAddress,
  liveStartBlocker,
  vaultFundingBlocker,
  ZERO_ETH_ADDRESS,
  type VaultIntent,
} from './apyx-exec-form.ts';

/** 本机核对的金库公开身份（地址、代码指纹与自定义 EIP-712 域），用于阻断服务端被篡改或错绑。 */
export interface VaultBinding {
  vaultAddress: string;
  owner: string;
  operator: string;
  expectedCodeHash: string;
  domainName: string;
  domainVersion: string;
  /** 可选：已知的金库合约版本（2 或 3），供离线应急恢复模式保留 v3 能力。 */
  vaultVersion?: 2 | 3;
}

export const VAULT_BINDING_STORAGE_KEY = 'tp:apyx:vault-binding:v2';
const BINDING_KEY = VAULT_BINDING_STORAGE_KEY;

function loadPublicRecord<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

export function readVaultBinding(): VaultBinding | null {
  const saved = loadPublicRecord<VaultBinding>(BINDING_KEY);
  if (
    !saved
    || typeof saved.owner !== 'string' || !isNonZeroEthAddress(saved.owner)
    || typeof saved.vaultAddress !== 'string' || !isNonZeroEthAddress(saved.vaultAddress)
    || typeof saved.operator !== 'string' || (saved.operator !== '' && !isNonZeroEthAddress(saved.operator))
    || typeof saved.expectedCodeHash !== 'string' || !isValidExpectedCodeHashInput(saved.expectedCodeHash)
    || typeof saved.domainName !== 'string' || !isValidVaultDomainNameInput(saved.domainName)
    || typeof saved.domainVersion !== 'string' || !isValidVaultDomainVersionInput(saved.domainVersion)
  ) {
    return null;
  }
  return {
    vaultAddress: saved.vaultAddress.trim(),
    owner: saved.owner.trim(),
    operator: saved.operator.trim(),
    expectedCodeHash: saved.expectedCodeHash.trim().toLowerCase(),
    domainName: saved.domainName.trim(),
    domainVersion: saved.domainVersion.trim(),
    ...(saved.vaultVersion === 2 || saved.vaultVersion === 3 ? { vaultVersion: saved.vaultVersion } : {}),
  };
}

export function saveVaultBinding(pin: VaultBinding): void {
  try {
    localStorage.setItem(BINDING_KEY, JSON.stringify({
      vaultAddress: pin.vaultAddress.trim(),
      owner: pin.owner.trim(),
      operator: pin.operator.trim(),
      expectedCodeHash: pin.expectedCodeHash.trim().toLowerCase(),
      domainName: pin.domainName.trim(),
      domainVersion: pin.domainVersion.trim(),
      ...(pin.vaultVersion === 2 || pin.vaultVersion === 3 ? { vaultVersion: pin.vaultVersion } : {}),
    }));
  } catch { /* 当前页仍使用内存中已确认的记录。 */ }
}

export function clearVaultBinding(): void {
  try { localStorage.removeItem(BINDING_KEY); } catch { /* ignore */ }
}

/** 订阅跨标签页 localStorage 变更，避免其他标签清除或更改本机绑定后本页仍保留陈旧状态。 */
export function subscribeVaultBinding(onChange: (pin: VaultBinding | null) => void): () => void {
  const win = (globalThis as unknown as {
    window?: {
      addEventListener?: (type: string, listener: (e: { key?: string | null }) => void) => void;
      removeEventListener?: (type: string, listener: (e: { key?: string | null }) => void) => void;
    };
  }).window;
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {};
  }
  const handler = (event: { key?: string | null }) => {
    if (event.key === null || event.key === undefined || event.key === BINDING_KEY) {
      onChange(readVaultBinding());
    }
  };
  win.addEventListener('storage', handler);
  return () => {
    win.removeEventListener?.('storage', handler);
  };
}

export function sameAddress(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && isNonZeroEthAddress(left) && sameApyxAddress(left, right);
}

function sameCodeHash(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && isValidExpectedCodeHashInput(left)
    && left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function bindingMatchesWallet(pin: VaultBinding | null, wallet: ApyxExecStateView['wallet']): boolean {
  if (!pin || !sameAddress(pin.vaultAddress, wallet.vaultAddress)) return false;
  if (!sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash)) return false;
  if (pin.domainName !== wallet.domainName || pin.domainVersion !== wallet.domainVersion) return false;
  const expectedOwner = wallet.vault?.owner ?? wallet.expectedOwner;
  if (!sameAddress(pin.owner, expectedOwner)) return false;
  if (pin.operator && !sameAddress(pin.operator, wallet.operatorAddress)) return false;
  return true;
}

/**
 * 检验后端回报的钱包/金库状态是否与本机已固定 6 元组存在任一关键项冲突（P1-18）。
 * 只要存在冲突（含后端被篡改为未配置、mode==='eoa'、地址/指纹/域/Owner/Operator 不符、!codeVerified、!protocolMatches 或 stateReadUnauthorized），
 * 即允许冷钱包一键切入纯本机应急恢复模式，严禁被不可信后端隐藏或 DoS。
 */
export function vaultBackendConflictReason(
  wallet: ApyxExecStateView['wallet'],
  pin: VaultBinding | null,
): string | null {
  if (!pin) return null;
  if (!wallet.configured) return '后端回报未配置金库';
  if (wallet.mode !== 'vault') return `后端回报非金库模式（${wallet.mode ?? 'unknown'}）`;
  const v = wallet.vault;
  if (!sameAddress(pin.vaultAddress, wallet.vaultAddress) || (v && !sameAddress(pin.vaultAddress, v.vaultAddress))) {
    return '后端回报的金库地址与本机绑定不一致';
  }
  if (!sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash) || (v && !sameCodeHash(pin.expectedCodeHash, v.expectedCodeHash))) {
    return '后端回报的代码指纹与本机绑定不一致';
  }
  if (pin.domainName !== wallet.domainName || pin.domainVersion !== wallet.domainVersion) {
    return '后端回报的 EIP-712 域与本机绑定不一致';
  }
  if (!v) return '后端未返回金库链上状态';
  if (v.stateReadUnauthorized) return '后端热钱包读取金库状态未授权（可能已被撤权或更换）';
  if (!v.codeVerified) return '后端回报金库合约代码指纹未通过核验';
  if (!v.protocolMatches || !v.pairMatches || !v.domainMatches) {
    return '后端回报金库协议地址、币对或自定义 EIP-712 域异常';
  }
  if (v.ownerSeparationOk === false) {
    return '后端回报金库冷热分权核验失败（冷热分权冲突）';
  }
  const expectedOwner = v.owner ?? wallet.expectedOwner;
  if (!sameAddress(pin.owner, expectedOwner)) return '后端回报的 Owner 与本机绑定冷钱包不一致';
  const pendingOwner = typeof v.pendingOwner === 'string' && isNonZeroEthAddress(v.pendingOwner) ? v.pendingOwner : null;
  if (
    sameAddress(wallet.operatorAddress, pin.owner)
    || sameAddress(wallet.operatorAddress, pin.vaultAddress)
    || (pendingOwner && sameAddress(wallet.operatorAddress, pendingOwner))
    || (v.operator && (
      sameAddress(v.operator, pin.owner)
      || sameAddress(v.operator, pin.vaultAddress)
      || (pendingOwner && sameAddress(v.operator, pendingOwner))
    ))
  ) {
    return '后端回报的 Operator 与本机冷钱包 Owner、待接收 Owner 或金库地址重合（冷热分权冲突）';
  }
  if (pin.operator && !sameAddress(pin.operator, wallet.operatorAddress)) {
    return '后端回报的 Operator 与本机绑定不一致';
  }
  return null;
}

/** 切入纯本机应急恢复模式时，将传入面板的钱包视图归一化为本机固定 6 元组并清空不可信的 vault / onchain（对齐 makeOfflineExecState）。 */
export function normalizeOfflineExecState(
  state: ApyxExecStateView,
  pin: VaultBinding,
  reason = '纯本机应急恢复模式（已忽略不可信后端金库状态）',
): ApyxExecStateView {
  return {
    ...state,
    liveReady: false,
    wallet: {
      ...state.wallet,
      configured: true,
      mode: 'vault',
      address: pin.vaultAddress,
      tradingAddress: pin.vaultAddress,
      operatorAddress: pin.operator || null,
      vaultAddress: pin.vaultAddress,
      expectedCodeHash: pin.expectedCodeHash,
      domainName: pin.domainName,
      domainVersion: pin.domainVersion,
      expectedOwner: pin.owner,
      approveSupported: false,
      rpcHost: 'offline',
      customRpc: false,
      error: null,
      onchain: null,
      vault: null,
      onchainError: reason,
    },
  };
}

/**
 * 构造冷热分权拒签地址清单：
 * 只要已由独立节点核实 onchainOperator（有效以太坊地址，含零或非零地址），或处于应急恢复态、liveError 非空、存在后端冲突，
 * 均严禁纳入不可信后端 wallet.operatorAddress（防后端伪造 Owner / pendingOwner 地址 DoS 冷钱包），
 * 仅采信 extraReject、本机 pin.operator 与独立节点核实的 onchainOperator。
 */
export function buildVaultRejectAddresses(input: {
  wallet: ApyxExecStateView['wallet'];
  pin: VaultBinding | null;
  liveError: string | null;
  offlineEmergency?: boolean;
  onchainOperator?: string | null;
  extraReject?: readonly (string | null | undefined)[];
}): string[] {
  const hasVerifiedOnchainOperator = typeof input.onchainOperator === 'string'
    && (isNonZeroEthAddress(input.onchainOperator) || isZeroEthAddress(input.onchainOperator));
  const backendUntrusted = Boolean(
    input.offlineEmergency
    || input.liveError !== null
    || vaultBackendConflictReason(input.wallet, input.pin),
  );
  const includeBackendOperator = !hasVerifiedOnchainOperator && !backendUntrusted;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [
    ...(input.extraReject ?? []),
    ...(includeBackendOperator ? [input.wallet.operatorAddress] : []),
    input.pin?.operator,
    input.onchainOperator,
  ]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || isZeroEthAddress(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** 比对独立节点实读 onchainPendingOwner 与后端回报 pendingOwner；若不一致则明确标出后端状态冲突。 */
export function vaultPendingOwnerConflictReason(
  wallet: ApyxExecStateView['wallet'],
  onchainPendingOwner: string | null | undefined,
): string | null {
  if (typeof onchainPendingOwner !== 'string' || (!isNonZeroEthAddress(onchainPendingOwner) && !isZeroEthAddress(onchainPendingOwner))) {
    return null;
  }
  const v = wallet.vault;
  if (!wallet.configured || wallet.mode !== 'vault' || !v || v.stateReadUnauthorized) return null;
  const normOnchain = isNonZeroEthAddress(onchainPendingOwner) ? onchainPendingOwner.trim().toLowerCase() : ZERO_ETH_ADDRESS;
  const normBackend = typeof v.pendingOwner === 'string' && isNonZeroEthAddress(v.pendingOwner)
    ? v.pendingOwner.trim().toLowerCase()
    : ZERO_ETH_ADDRESS;
  if (normOnchain !== normBackend) {
    const onchainLabel = normOnchain === ZERO_ETH_ADDRESS ? '无 (0x0)' : normOnchain;
    const backendLabel = normBackend === ZERO_ETH_ADDRESS ? '无 (0x0)' : normBackend;
    return `后端状态冲突：独立节点实读待接收 Owner（${onchainLabel}）与后端回报（${backendLabel}）不一致`;
  }
  return null;
}

export function sameVaultBinding(a: VaultBinding | null, b: VaultBinding | null): boolean {
  if (!a || !b) return false;
  return sameAddress(a.vaultAddress, b.vaultAddress)
    && sameAddress(a.owner, b.owner)
    && (a.operator === '' ? b.operator === '' : sameAddress(a.operator, b.operator))
    && sameCodeHash(a.expectedCodeHash, b.expectedCodeHash)
    && a.domainName === b.domainName
    && a.domainVersion === b.domainVersion;
}

export function boundVaultFundingBlocker(wallet: ApyxExecStateView['wallet'], pin: VaultBinding | null): string | null {
  if (
    !pin
    || !sameAddress(pin.vaultAddress, wallet.vaultAddress)
    || !sameAddress(pin.owner, wallet.vault?.owner)
    || !sameAddress(pin.operator, wallet.operatorAddress)
    || !sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash)
    || pin.domainName !== wallet.domainName
    || pin.domainVersion !== wallet.domainVersion
  ) {
    return '请在「热钱包与授权」核对本机金库地址、冷钱包 Owner、Operator、代码指纹与 EIP-712 域';
  }
  return vaultFundingBlocker(wallet);
}

/** P2-5：统一计算 ApyxTradeTab 实盘启动就绪态，在 liveError 非空时始终禁开实盘并保留 clientBlocker 展示。 */
export function resolveTradeLiveStartState(
  state: ApyxExecStateView,
  liveError: string | null,
  binding: VaultBinding | null,
): { clientBlocker: string | null; effectiveBlockers: string[]; canStartLive: boolean } {
  const clientBlocker = liveStartBlocker(state, liveError)
    ?? (state.wallet.mode === 'vault' ? boundVaultFundingBlocker(state.wallet, binding) : null);
  const effectiveBlockers = state.liveBlockers.length > 0
    ? (clientBlocker && !state.liveBlockers.includes(clientBlocker)
      ? [clientBlocker, ...state.liveBlockers]
      : state.liveBlockers)
    : (clientBlocker ? [clientBlocker] : []);
  const canStartLive = !liveError && state.liveReady && effectiveBlockers.length === 0;
  return { clientBlocker, effectiveBlockers, canStartLive };
}

export const isVaultRecoveryIntent = isVaultRecoveryAction;

export function vaultIntentBlocker(
  wallet: ApyxExecStateView['wallet'],
  pin: VaultBinding | null,
  body: VaultIntent,
  liveError: string | null,
  options: { offlineEmergency?: boolean; hasIndependentProvider?: boolean } = {},
): string | null {
  const recovery = isVaultRecoveryIntent(body);
  // P2-7 / P1-18：后端宕机/轮询异常或用户显式开启纯本机应急恢复模式时，所有恢复/撤权/提资操作仅依本机固定身份放行，交由钱包/独立只读节点独立验真，绝不被异常或篡改后端 DoS。
  if (recovery && (options.offlineEmergency || liveError !== null)) {
    if (!pin) return '请先在本机核对金库 6 元组身份（地址、Owner、代码指纹与 EIP-712 域）后再进入应急自救';
    if (!sameAddress(pin.vaultAddress, body.vaultAddress)) return '目标地址与本机核对的金库不一致';
    return null;
  }
  if (options.offlineEmergency) {
    return '当前处于纯本机应急恢复模式，仅开放暂停、撤权、提资与所有权移交等恢复操作，严禁正向入金/授权/改参';
  }
  if (liveError) return '状态刷新失败，请重新读取金库状态';
  const v = wallet.vault;
  if (
    !pin
    || !sameAddress(pin.vaultAddress, wallet.vaultAddress)
    || !sameAddress(pin.vaultAddress, v?.vaultAddress)
    || !sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash)
    || !sameCodeHash(pin.expectedCodeHash, v?.expectedCodeHash)
    || pin.domainName !== wallet.domainName
    || pin.domainVersion !== wallet.domainVersion
  ) {
    return '请从自己的 profile.json 或部署记录核对本机金库地址、代码指纹与角色';
  }
  if (!sameAddress(pin.vaultAddress, body.vaultAddress)) return '目标地址与本机核对的金库不一致';
  if (!wallet.configured || wallet.mode !== 'vault' || !v || !v.codeVerified) return '金库合约代码指纹未通过核验';
  if (body.action === 'acceptOwnership') {
    if (v.stateReadUnauthorized) return null;
    if (!v.protocolMatches || !v.pairMatches || !v.domainMatches) return '金库链上协议地址、币对或自定义 EIP-712 域与预期不一致';
    if (options.hasIndependentProvider) return null;
    return v.pendingOwner && isNonZeroEthAddress(v.pendingOwner) ? null : '当前没有已核实的待接收 Owner';
  }
  if (recovery) {
    if (v.stateReadUnauthorized) return null;
    if (!v.protocolMatches || !v.pairMatches || !v.domainMatches) return '金库链上协议地址、币对或自定义 EIP-712 域与预期不一致';
    if (!sameAddress(pin.owner, v.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
    return null;
  }
  if (!sameAddress(pin.owner, v.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
  if ((body.action === 'depositUsdc' || body.action === 'approveRelayer' || body.action === 'approveSpender') && v.paused !== false) {
    return '金库已暂停或尚未核实暂停状态，入金与新增授权已关闭';
  }
  return boundVaultFundingBlocker(wallet, pin);
}
