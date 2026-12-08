import { isFlashLoopRecoveryAction } from '../../src/apyx/contracts.ts';
import type { FlashLoopStateView } from '../../src/apyx/flash-loop-engine.ts';
import { sameApyxAddress } from './apyx-address.ts';
import {
  findFlashLoopMarketById,
  isNonZeroEthAddress,
  isValidBytes32Hex,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  ZERO_ETH_ADDRESS,
  type FlashLoopVaultIntent,
} from './apyx-flash-loop-form.ts';

/** 本机核对的通用循环贷金库公开 5 元组身份（可选含本机固定的 PoolSwapAdapter 地址与代码指纹），用于阻断服务端被篡改或错绑。 */
export interface FlashLoopVaultBinding {
  vaultAddress: string;
  owner: string;
  operator: string;
  expectedCodeHash: string;
  marketId: string;
  /** 可选本机固定的无状态 PoolSwapAdapter 地址（须与 adapterCodeHash 成对固定并经独立节点 eth_getCode 复核）。 */
  adapterAddress?: string;
  /** 可选本机固定的 PoolSwapAdapter runtimeCodeHash（keccak256(eth_getCode)）。 */
  adapterCodeHash?: string;
}

export function hasPinnedPoolSwapAdapter(
  pin: FlashLoopVaultBinding | null | undefined,
): pin is FlashLoopVaultBinding & { adapterAddress: string; adapterCodeHash: string } {
  if (!pin || typeof pin.adapterAddress !== 'string' || typeof pin.adapterCodeHash !== 'string') return false;
  const addr = pin.adapterAddress.trim();
  const hash = pin.adapterCodeHash.trim().toLowerCase();
  if (!isNonZeroEthAddress(addr) || !isValidExpectedCodeHashInput(hash)) return false;
  if (sameFlAddress(addr, pin.vaultAddress) || sameFlAddress(addr, pin.owner)) return false;
  if (pin.operator && sameFlAddress(addr, pin.operator)) return false;
  return true;
}

export const FLASH_LOOP_BINDING_STORAGE_KEY = 'tp:apyx:flash-loop-binding:v2';
const BINDING_KEY = FLASH_LOOP_BINDING_STORAGE_KEY;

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
    || !findFlashLoopMarketById(saved.marketId)
  ) {
    return null;
  }
  const base: FlashLoopVaultBinding = {
    vaultAddress: saved.vaultAddress.trim(),
    owner: saved.owner.trim(),
    operator: saved.operator.trim(),
    expectedCodeHash: saved.expectedCodeHash.trim().toLowerCase(),
    marketId: saved.marketId.trim().toLowerCase(),
  };
  const candidate: FlashLoopVaultBinding = {
    ...base,
    ...(typeof saved.adapterAddress === 'string' && typeof saved.adapterCodeHash === 'string'
      ? {
        adapterAddress: saved.adapterAddress.trim(),
        adapterCodeHash: saved.adapterCodeHash.trim().toLowerCase(),
      }
      : {}),
  };
  return hasPinnedPoolSwapAdapter(candidate) ? candidate : base;
}

export function saveFlashLoopBinding(pin: FlashLoopVaultBinding): void {
  try {
    const adapterPinned = hasPinnedPoolSwapAdapter(pin);
    localStorage.setItem(BINDING_KEY, JSON.stringify({
      vaultAddress: pin.vaultAddress.trim(),
      owner: pin.owner.trim(),
      operator: pin.operator.trim(),
      expectedCodeHash: pin.expectedCodeHash.trim().toLowerCase(),
      marketId: pin.marketId.trim().toLowerCase(),
      ...(adapterPinned
        ? {
          adapterAddress: pin.adapterAddress.trim(),
          adapterCodeHash: pin.adapterCodeHash.trim().toLowerCase(),
        }
        : {}),
    }));
  } catch { /* 当前页仍使用内存中已确认的记录。 */ }
}

export function clearFlashLoopBinding(): void {
  try { localStorage.removeItem(BINDING_KEY); } catch { /* ignore */ }
}

/** 订阅跨标签页 localStorage 变更，保持循环贷金库 5 元组身份跨标签页实时同步。 */
export function subscribeFlashLoopBinding(onChange: (pin: FlashLoopVaultBinding | null) => void): () => void {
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
      onChange(readFlashLoopBinding());
    }
  };
  win.addEventListener('storage', handler);
  return () => {
    win.removeEventListener?.('storage', handler);
  };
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

/**
 * 检验循环贷后端回报状态是否与本机 5 元组绑定存在任一关键项冲突（P1-18）。
 * 只要存在冲突（含未配置、地址/指纹/市场/Owner/Operator 不符、!codeVerified、!marketMatches 或 stateReadUnauthorized），
 * 即允许冷钱包一键切入纯本机应急恢复模式，绝不被不可信后端 DoS。
 */
export function flBackendConflictReason(
  wallet: FlashLoopStateView['wallet'],
  pin: FlashLoopVaultBinding | null,
): string | null {
  if (!pin) return null;
  if (!wallet.configured) return '后端回报未配置循环贷金库';
  const oc = wallet.onchain;
  const vs = oc?.vaultState ?? null;
  if (!sameFlAddress(pin.vaultAddress, wallet.vaultAddress) || (oc && !sameFlAddress(pin.vaultAddress, oc.vaultAddress))) {
    return '后端回报的金库地址与本机绑定不一致';
  }
  if (!sameCodeHash(pin.expectedCodeHash, wallet.expectedCodeHash) || (oc && !sameCodeHash(pin.expectedCodeHash, oc.expectedCodeHash))) {
    return '后端回报的代码指纹与本机绑定不一致';
  }
  if (!sameBytes32(pin.marketId, wallet.marketId) || (vs?.marketId && !sameBytes32(pin.marketId, vs.marketId))) {
    return '后端回报的 Morpho Market ID 与本机绑定不一致';
  }
  if (!oc) return '后端未返回循环贷金库链上状态';
  if (oc.stateReadUnauthorized) return '后端热钱包读取金库状态未授权（可能已被撤权或更换）';
  if (!oc.codeVerified) return '后端回报金库合约代码指纹未通过核验';
  if (!oc.marketMatches) return '后端回报金库 Morpho 市场参数与预期不一致';
  if (oc.ownerSeparationOk === false) {
    return '后端回报金库冷热分权核验失败（冷热分权冲突）';
  }
  const expectedOwner = vs?.owner ?? wallet.expectedOwner;
  if (!sameFlAddress(pin.owner, expectedOwner)) return '后端回报的 Owner 与本机绑定冷钱包不一致';
  const pendingOwner = typeof vs?.pendingOwner === 'string' && isNonZeroEthAddress(vs.pendingOwner) ? vs.pendingOwner : null;
  if (
    sameFlAddress(wallet.operatorAddress, pin.owner)
    || sameFlAddress(wallet.operatorAddress, pin.vaultAddress)
    || (pendingOwner && sameFlAddress(wallet.operatorAddress, pendingOwner))
    || (vs?.operator && (
      sameFlAddress(vs.operator, pin.owner)
      || sameFlAddress(vs.operator, pin.vaultAddress)
      || (pendingOwner && sameFlAddress(vs.operator, pendingOwner))
    ))
  ) {
    return '后端回报的 Operator 与本机冷钱包 Owner、待接收 Owner 或金库地址重合（冷热分权冲突）';
  }
  if (pin.operator && !sameFlAddress(pin.operator, wallet.operatorAddress)) {
    return '后端回报的 Operator 与本机绑定不一致';
  }
  return null;
}

/** 切入纯本机应急恢复模式时，将循环贷面板的钱包视图归一化为本机固定 5 元组并清空不可信的后端块高、报价、Morpho/Anchor 与 onchain（对齐 makeOfflineFlashState）。 */
export function normalizeOfflineFlashState(
  state: FlashLoopStateView,
  pin: FlashLoopVaultBinding,
  reason = '纯本机应急恢复模式（已忽略不可信后端金库状态）',
): FlashLoopStateView {
  return {
    ...state,
    lastBlockNumber: null,
    lastTickAt: null,
    latestQuote: null,
    watcher: {
      state: 'stopped',
      wsConfigured: false,
      wsConnected: false,
      fallbackPolling: false,
      lastBlockNumber: null,
      lastBlockAt: null,
      lastSource: null,
      reconnectAttempts: 0,
      lastError: null,
    },
    morpho: {
      availableUsdc: null,
      utilization: null,
      borrowApy: null,
      oraclePrice: null,
      vaultRate: null,
    },
    anchor: {
      cappedCr: null,
      liveEstimatedCr: null,
      effectiveAnchorCr: null,
      offHours: false,
      apxSpotPrice: null,
      apySpotPrice: null,
      discountPct: null,
      apyNavDiscountPct: null,
      realAnchorLtvCapBps: null,
      projectedLtvPct: null,
      oracleSkewDetected: false,
      vaultMaxLtvClamped: false,
      activeLadderRungIndex: null,
      activeLadderMinDiscountPct: null,
      activeLadderMaxDebtSharePct: null,
      activeLadderTargetSafeLtvPct: null,
      offHoursHoldMaxSafeLtvPct: null,
    },
    activePositions: [],
    recentTxs: [],
    unlocks: [],
    wallet: {
      ...state.wallet,
      configured: true,
      vaultAddress: pin.vaultAddress,
      operatorAddress: pin.operator || null,
      expectedOwner: pin.owner,
      expectedCodeHash: pin.expectedCodeHash,
      marketId: pin.marketId,
      rpcHost: 'offline',
      wsRpcHost: null,
      flashbotsIdentityAddress: null,
      onchain: null,
      pendingFinalityTxCount: 0,
      lastError: reason,
    },
  };
}

/**
 * 构造循环贷冷热分权拒签地址清单：
 * 只要已由独立节点核实 onchainOperator（有效以太坊地址，含零或非零地址），或处于应急恢复态、liveError 非空、存在后端冲突，
 * 均严禁纳入不可信后端 wallet.operatorAddress（防后端伪造 Owner / pendingOwner 地址 DoS 冷钱包），
 * 仅采信 extraReject、本机 pin.operator 与独立节点核实的 onchainOperator。
 */
export function buildFlashLoopRejectAddresses(input: {
  wallet: FlashLoopStateView['wallet'];
  pin: FlashLoopVaultBinding | null;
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
    || flBackendConflictReason(input.wallet, input.pin),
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
export function flPendingOwnerConflictReason(
  wallet: FlashLoopStateView['wallet'],
  onchainPendingOwner: string | null | undefined,
): string | null {
  if (typeof onchainPendingOwner !== 'string' || (!isNonZeroEthAddress(onchainPendingOwner) && !isZeroEthAddress(onchainPendingOwner))) {
    return null;
  }
  const oc = wallet.onchain;
  const vs = oc?.vaultState ?? null;
  if (!wallet.configured || !oc || oc.stateReadUnauthorized || !vs) return null;
  const normOnchain = isNonZeroEthAddress(onchainPendingOwner) ? onchainPendingOwner.trim().toLowerCase() : ZERO_ETH_ADDRESS;
  const normBackend = typeof vs.pendingOwner === 'string' && isNonZeroEthAddress(vs.pendingOwner)
    ? vs.pendingOwner.trim().toLowerCase()
    : ZERO_ETH_ADDRESS;
  if (normOnchain !== normBackend) {
    const onchainLabel = normOnchain === ZERO_ETH_ADDRESS ? '无 (0x0)' : normOnchain;
    const backendLabel = normBackend === ZERO_ETH_ADDRESS ? '无 (0x0)' : normBackend;
    return `后端状态冲突：独立节点实读待接收 Owner（${onchainLabel}）与后端回报（${backendLabel}）不一致`;
  }
  return null;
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
  const marketLabel = findFlashLoopMarketById(pin.marketId)?.label ?? '当前市场';
  if (!oc.marketMatches) return `金库链上 Morpho 市场参数与 ${marketLabel} 预期不一致`;
  if (!oc.ownerSeparationOk) return '金库冷热分权核验失败（Owner / Operator / Vault 重合）';
  if (!vs) return '尚未读到完整金库状态';
  if (vs.pendingOwner && !/^0x0{40}$/i.test(vs.pendingOwner)) return '存在未完成的所有权移交（pendingOwner 非零），请先完成或取消移交';
  return null;
}

export function isFlashLoopRecoveryIntent(body: FlashLoopVaultIntent): boolean {
  if (body.action === 'setRemainingEquityBudget') {
    // 设 remainingEquityBudget = 0 为立即停开新仓的冷钱包应急制动，属于恢复操作；设正值属于正向增额。
    return /^\d+$/.test(body.newBudget.trim()) && BigInt(body.newBudget.trim()) === 0n;
  }
  if (body.action === 'addEquityBudget' || body.action === 'depositApxUsd') return false;
  return isFlashLoopRecoveryAction(body);
}

export function flVaultIntentBlocker(
  wallet: FlashLoopStateView['wallet'],
  pin: FlashLoopVaultBinding | null,
  body: FlashLoopVaultIntent,
  liveError: string | null,
  options: { offlineEmergency?: boolean; hasIndependentProvider?: boolean } = {},
): string | null {
  const recovery = isFlashLoopRecoveryIntent(body);
  // P2-7 / P1-18：后端宕机/轮询异常或用户开启纯本机应急恢复模式时，路由器禁用、暂停、撤权、提资与 ownerDeLoop 仅依赖本机固定身份与独立节点验真，绝不被异常或篡改后端隐藏或 DoS。
  if (recovery && (options.offlineEmergency || liveError !== null)) {
    if (!pin) return '请先在本机核对循环贷金库 5 元组身份后再进入应急自救';
    if (!sameFlAddress(pin.vaultAddress, body.vaultAddress)) return '目标地址与本机核对的循环贷金库不一致';
    return null;
  }
  if (options.offlineEmergency) {
    return '当前处于纯本机应急恢复模式，仅开放暂停、禁用路由、逃生平仓、提资与所有权移交等恢复操作，严禁正向入金/启用路由/改参';
  }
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
    if (!oc.marketMatches) return '金库链上 Morpho 市场参数与预期不一致';
    if (options.hasIndependentProvider) return null;
    return vs?.pendingOwner && isNonZeroEthAddress(vs.pendingOwner) ? null : '当前没有已核实的待接收 Owner';
  }
  if (recovery) {
    if (oc.stateReadUnauthorized) return null;
    if (!oc.marketMatches) return '金库链上 Morpho 市场参数与预期不一致';
    if (!sameFlAddress(pin.owner, vs?.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
    return null;
  }
  if (!sameFlAddress(pin.owner, vs?.owner)) return '链上 Owner 与本机核对的冷钱包不一致';
  if ((body.action === 'depositUsdc' || body.action === 'depositApxUsd') && vs?.paused !== false) {
    return '金库已暂停或尚未核实暂停状态，转入本金已关闭';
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
