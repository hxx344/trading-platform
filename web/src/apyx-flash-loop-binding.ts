import { isFlashLoopRecoveryAction } from '../../src/apyx/contracts.ts';
import type { FlashLoopStateView } from '../../src/apyx/flash-loop-engine.ts';
import { sameApyxAddress } from './apyx-address.ts';
import {
  FLASH_LOOP_CONTRACTS,
  isNonZeroEthAddress,
  isValidBytes32Hex,
  isValidExpectedCodeHashInput,
  type FlashLoopVaultIntent,
} from './apyx-flash-loop-form.ts';

/** 本机核对的通用循环贷金库公开 5 元组身份，用于阻断服务端被篡改或错绑。 */
export interface FlashLoopVaultBinding {
  vaultAddress: string;
  owner: string;
  operator: string;
  expectedCodeHash: string;
  marketId: string;
}

const BINDING_KEY = 'tp:apyx:flash-loop-binding:v2';

function loadPublicRecord<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

export function readFlashLoopBinding(): FlashLoopVaultBinding | null {
  const saved = loadPublicRecord<FlashLoopVaultBinding>(BINDING_KEY);
  if (
    !saved
    || typeof saved.owner !== 'string' || !isNonZeroEthAddress(saved.owner)
    || typeof saved.vaultAddress !== 'string' || !isNonZeroEthAddress(saved.vaultAddress)
    || typeof saved.operator !== 'string' || (saved.operator !== '' && !isNonZeroEthAddress(saved.operator))
    || typeof saved.expectedCodeHash !== 'string' || !isValidExpectedCodeHashInput(saved.expectedCodeHash)
    || typeof saved.marketId !== 'string' || !isValidBytes32Hex(saved.marketId)
    || saved.marketId.trim().toLowerCase() !== FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase()
  ) {
    return null;
  }
  return {
    vaultAddress: saved.vaultAddress.trim(),
    owner: saved.owner.trim(),
    operator: saved.operator.trim(),
    expectedCodeHash: saved.expectedCodeHash.trim().toLowerCase(),
    marketId: saved.marketId.trim().toLowerCase(),
  };
}

export function saveFlashLoopBinding(pin: FlashLoopVaultBinding): void {
  try {
    localStorage.setItem(BINDING_KEY, JSON.stringify({
      vaultAddress: pin.vaultAddress.trim(),
      owner: pin.owner.trim(),
      operator: pin.operator.trim(),
      expectedCodeHash: pin.expectedCodeHash.trim().toLowerCase(),
      marketId: pin.marketId.trim().toLowerCase(),
    }));
  } catch { /* 当前页仍使用内存中已确认的记录。 */ }
}

export function clearFlashLoopBinding(): void {
  try { localStorage.removeItem(BINDING_KEY); } catch { /* ignore */ }
}

export function sameFlAddress(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && isNonZeroEthAddress(left) && sameApyxAddress(left, right);
}

function sameCodeHash(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && isValidExpectedCodeHashInput(left)
    && left.trim().toLowerCase() === right.trim().toLowerCase();
}

function sameBytes32(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && typeof right === 'string'
    && isValidBytes32Hex(left)
    && left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function flBindingMatchesWallet(
  pin: FlashLoopVaultBinding | null,
  wallet: FlashLoopStateView['wallet'],
): boolean {
  if (!pin || !sameFlAddress(pin.vaultAddress, wallet.vaultAddress)) return false;
  if (!sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash)) return false;
  if (!sameBytes32(pin.marketId, wallet.marketId)) return false;
  const expectedOwner = wallet.onchain?.vaultState?.owner ?? wallet.expectedOwner;
  if (!sameFlAddress(pin.owner, expectedOwner)) return false;
  if (pin.operator && !sameFlAddress(pin.operator, wallet.operatorAddress)) return false;
  return true;
}

export function flBoundFundingBlocker(
  wallet: FlashLoopStateView['wallet'],
  pin: FlashLoopVaultBinding | null,
): string | null {
  const oc = wallet.onchain;
  const vs = oc?.vaultState ?? null;
  if (
    !pin
    || !sameFlAddress(pin.vaultAddress, wallet.vaultAddress)
    || !sameFlAddress(pin.vaultAddress, oc?.vaultAddress)
    || !sameFlAddress(pin.owner, vs?.owner)
    || !sameFlAddress(pin.operator, wallet.operatorAddress)
    || !sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash)
    || !sameCodeHash(pin.expectedCodeHash, oc?.expectedCodeHash)
    || !sameBytes32(pin.marketId, wallet.marketId)
  ) {
    return '请先在「冷钱包 Owner 操作台」核对本机循环贷金库 5 元组身份（地址、Owner、Operator、代码指纹、Market ID）';
  }
  if (!wallet.configured || !oc) return '尚未读到循环贷金库主网链上状态';
  if (oc.error) return `主网金库状态异常：${oc.error}`;
  if (!oc.codeVerified) {
    return oc.codeHashMismatch
      ? '金库合约代码指纹与预期 expectedCodeHash 不一致'
      : '金库地址未检测到已部署合约代码';
  }
  if (oc.stateReadUnauthorized || !oc.operatorMatches) return '链上 Operator 与当前热钱包不一致或已撤销读取权限';
  if (!oc.marketMatches) return '金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致';
  if (!oc.ownerSeparationOk) return '金库冷热分权核验失败（Owner / Operator / Vault 重合）';
  if (!vs) return '尚未读到完整金库状态';
  if (vs.pendingOwner && !/^0x0{40}$/i.test(vs.pendingOwner)) return '存在未完成的所有权移交（pendingOwner 非零），请先完成或取消移交';
  return null;
}

export const isFlashLoopRecoveryIntent = isFlashLoopRecoveryAction;

export function flVaultIntentBlocker(
  wallet: FlashLoopStateView['wallet'],
  pin: FlashLoopVaultBinding | null,
  body: FlashLoopVaultIntent,
  liveError: string | null,
): string | null {
  if (liveError) return '状态刷新失败，请重新读取循环贷金库状态';
  const oc = wallet.onchain;
  const vs = oc?.vaultState ?? null;
  if (
    !pin
    || !sameFlAddress(pin.vaultAddress, wallet.vaultAddress)
    || !sameFlAddress(pin.vaultAddress, oc?.vaultAddress)
    || !sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash)
    || !sameCodeHash(pin.expectedCodeHash, oc?.expectedCodeHash)
    || !sameBytes32(pin.marketId, wallet.marketId)
  ) {
    return '请从私有仓 profile.json 或部署记录核对本机循环贷金库地址、代码指纹、Market ID 与角色';
  }
  if (!sameFlAddress(pin.vaultAddress, body.vaultAddress)) return '目标地址与本机核对的循环贷金库不一致';
  if (!wallet.configured || !oc || !oc.codeVerified) return '循环贷金库合约代码指纹未通过核验';
  if (body.action === 'acceptOwnership') {
    if (oc.stateReadUnauthorized) return null;
    return vs?.pendingOwner && isNonZeroEthAddress(vs.pendingOwner) ? null : '当前没有已核实的待接收 Owner';
  }
  if (isFlashLoopRecoveryIntent(body)) {
    if (oc.stateReadUnauthorized) return null;
    if (!oc.marketMatches) return '金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致';
    if (!sameFlAddress(pin.owner, vs?.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
    return null;
  }
  if (!sameFlAddress(pin.owner, vs?.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
  if (body.action === 'depositUsdc' && vs?.paused !== false) {
    return '金库已暂停或尚未核实暂停状态，转入 USDC 本金已关闭';
  }
  return flBoundFundingBlocker(wallet, pin);
}

/** 结合服务端实盘启动门禁与浏览器本机 5 元组防篡改门禁（对齐 CoW 执行页 L216 边界）。 */
export function flBrowserLiveStartBlocker(
  wallet: FlashLoopStateView['wallet'],
  pin: FlashLoopVaultBinding | null,
  serverBlocker: string | null,
): string | null {
  return serverBlocker ?? flBoundFundingBlocker(wallet, pin);
}
