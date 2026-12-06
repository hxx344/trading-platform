import { isVaultRecoveryAction } from '../../src/apyx/contracts.ts';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { sameApyxAddress } from './apyx-address.ts';
import {
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isValidVaultDomainNameInput,
  isValidVaultDomainVersionInput,
  vaultFundingBlocker,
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
}

const BINDING_KEY = 'tp:apyx:vault-binding:v2';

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
    }));
  } catch { /* 当前页仍使用内存中已确认的记录。 */ }
}

export function clearVaultBinding(): void {
  try { localStorage.removeItem(BINDING_KEY); } catch { /* ignore */ }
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

export const isVaultRecoveryIntent = isVaultRecoveryAction;

export function vaultIntentBlocker(
  wallet: ApyxExecStateView['wallet'],
  pin: VaultBinding | null,
  body: VaultIntent,
  liveError: string | null,
): string | null {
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
    return v.pendingOwner && isNonZeroEthAddress(v.pendingOwner) ? null : '当前没有已核实的待接收 Owner';
  }
  if (isVaultRecoveryIntent(body)) {
    if (v.stateReadUnauthorized) return null;
    if (!v.protocolMatches || !v.pairMatches || !v.domainMatches) return '金库链上协议地址、币对或自定义 EIP-712 域与预期不一致';
    if (!sameAddress(pin.owner, v.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
    return null;
  }
  if (!sameAddress(pin.owner, v.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
  if ((body.action === 'depositUsdc' || body.action === 'approveRelayer') && v.paused !== false) {
    return '金库已暂停或尚未核实暂停状态，入金与新增授权已关闭';
  }
  return boundVaultFundingBlocker(wallet, pin);
}
