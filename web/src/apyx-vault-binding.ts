import { isVaultRecoveryAction } from '../../src/apyx/contracts.ts';
import { sameApyxAddress } from './apyx-address.ts';
import type { ApyxExecStateView, ApyxVaultSetupView } from '../../src/apyx/exec-engine.ts';
import type { SerializedVaultGuardConfig } from '../../src/apyx/wallet.ts';
import { isNonZeroEthAddress, vaultFundingBlocker, type VaultIntent } from './apyx-exec-form.ts';

/** 只记用户输入、从本地 Operator 密钥派生或由已签部署回执给出的公开地址。 */
export interface VaultBinding {
  vaultAddress: string;
  owner: string;
  operator: string;
}

export interface VaultDeploymentIntent {
  owner: string;
  operator: string;
  guardConfig: SerializedVaultGuardConfig;
}

const BINDING_KEY = 'tp:apyx:vault-binding:v1';
const DEPLOYMENT_KEY = 'tp:apyx:deployment-intent:v1';

function loadPublicRecord<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function savePublicRecord(key: string, value: VaultBinding | VaultDeploymentIntent): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 当前页仍使用内存中已确认的记录。 */ }
}

export function readVaultBinding(): VaultBinding | null {
  const saved = loadPublicRecord<VaultBinding>(BINDING_KEY);
  if (!saved || typeof saved.owner !== 'string' || !isNonZeroEthAddress(saved.owner)
    || typeof saved.vaultAddress !== 'string' || !isNonZeroEthAddress(saved.vaultAddress) || typeof saved.operator !== 'string') return null;
  return saved;
}
export const saveVaultBinding = (pin: VaultBinding) => savePublicRecord(BINDING_KEY, pin);
export const readDeploymentIntent = () => loadPublicRecord<VaultDeploymentIntent>(DEPLOYMENT_KEY);
export const saveDeploymentIntent = (pin: VaultDeploymentIntent) => savePublicRecord(DEPLOYMENT_KEY, pin);

export function sameAddress(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && isNonZeroEthAddress(left) && sameApyxAddress(left, right);
}

export const mayBindInspectedVault = (stage: Pick<ApyxVaultSetupView, 'operatorAddress'> | null | undefined) => !stage;

export function boundVaultFundingBlocker(wallet: ApyxExecStateView['wallet'], pin: VaultBinding | null): string | null {
  if (!pin || !sameAddress(pin.vaultAddress, wallet.vaultAddress) || !sameAddress(pin.owner, wallet.vault?.owner)
    || !sameAddress(pin.operator, wallet.operatorAddress)) return '请在「热钱包与授权」核对本机金库、Owner 与 Operator 地址';
  return vaultFundingBlocker(wallet);
}

export function deploymentMatches(pin: VaultDeploymentIntent | null, setup: ApyxVaultSetupView): boolean {
  if (!pin?.guardConfig || !sameAddress(pin.owner, setup.expectedOwner) || !sameAddress(pin.operator, setup.operatorAddress)) return false;
  const guard = setup.guardConfig;
  return (Object.keys(guard) as (keyof SerializedVaultGuardConfig)[]).length === 9
    && (Object.keys(pin.guardConfig) as (keyof SerializedVaultGuardConfig)[]).length === 9
    && (Object.keys(pin.guardConfig) as (keyof SerializedVaultGuardConfig)[]).every(key => pin.guardConfig[key] === guard[key]);
}

export const isVaultRecoveryIntent = isVaultRecoveryAction;

export function vaultIntentBlocker(wallet: ApyxExecStateView['wallet'], pin: VaultBinding | null, body: VaultIntent, liveError: string | null): string | null {
  if (liveError) return '状态刷新失败，请重新读取金库状态';
  const v = wallet.vault;
  if (!pin || !sameAddress(pin.vaultAddress, wallet.vaultAddress) || !sameAddress(pin.vaultAddress, v?.vaultAddress)) return '请从自己的部署或钱包记录核对金库与角色地址';
  if (body.action !== 'deploy' && !sameAddress(pin.vaultAddress, body.vaultAddress)) return '目标地址与本机核对的金库不一致';
  if (!wallet.configured || wallet.mode !== 'vault' || !v || (!v.codeVerified && !v.legacy)) return '金库运行代码未通过识别';
  if (body.action === 'acceptOwnership') {
    return v.pendingOwner && isNonZeroEthAddress(v.pendingOwner) ? null : '当前没有已核实的待接收 Owner';
  }
  if (!sameAddress(pin.owner, v.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
  if (isVaultRecoveryIntent(body)) return null;
  if ((body.action === 'depositUsdc' || body.action === 'approveRelayer') && v.paused !== false) return '金库已暂停或尚未核实暂停状态，入金与新增授权已关闭';
  return boundVaultFundingBlocker(wallet, pin);
}
