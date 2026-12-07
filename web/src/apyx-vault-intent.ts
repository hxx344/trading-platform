// 通用 ERC-1271 签名金库前端本地意图编码、载荷逐字节核验与钱包节点独立复核（零业务字节码、零合约名特征）。
import { Interface } from 'ethers/abi';
import { keccak256 } from 'ethers/crypto';
import { TypedDataEncoder } from 'ethers/hash';
import { computeAddress } from 'ethers/transaction';
import { formatUnits, parseUnits } from 'ethers/utils';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  COW_CONTRACTS,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  vaultHeadIsCurrent,
} from '../../src/apyx/contracts.ts';
import type { SerializedVaultGuardConfig, VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import { normalizedApyxAddress, sameApyxAddress } from './apyx-address.ts';
import { isZeroEthAddress, type VaultIntent } from './apyx-exec-form.ts';
import { isVaultRecoveryIntent, sameAddress, type VaultBinding } from './apyx-vault-binding.ts';
import { normalizeChainIdHex, type Eip1193Provider } from './eth-browser-wallet.ts';

const COW_SIGNER_VAULT_ABI = [
  'function approveRelayer(address token, uint256 expectedAllowance, uint256 amount)',
  'function revokeRelayerApprovals()',
  'function setGuardConfig((uint256 maxBuyPrice, uint256 minSellPrice, uint16 maxOrderDuration, bool allowSellOrders) newConfig)',
  'function setOperator(address newOperator)',
  'function pause()',
  'function unpause()',
  'function bumpOrderEpoch()',
  'function withdrawToken(address token, address to, uint256 amount)',
  'function rescueERC20(address token, address to)',
  'function transferOwnership(address newOwner)',
  'function acceptOwnership()',
  'function cancelOwnershipTransfer()',
  'function withdrawETH(address to, uint256 amount)',
  'function getState() view returns (address owner, address pendingOwner, address operator, bool paused, uint256 orderEpoch, address settlement, address vaultRelayer, address quoteToken, address baseToken, uint8 quoteDecimals, uint8 baseDecimals, uint256 maxBuyPrice, uint256 minSellPrice, uint16 maxOrderDuration, bool allowSellOrders, bytes32 domainSeparator, bytes32 cowDomainSeparator)',
] as const;

const vaultIface = new Interface(COW_SIGNER_VAULT_ABI);
const erc20Iface = new Interface([
  'function transfer(address,uint256)',
  'function allowance(address,address) view returns (uint256)',
]);

export type StrictAbiWordType = 'address' | 'bool' | 'uint8' | 'uint16' | 'uint128' | 'uint256' | 'bytes32';

const COW_GET_STATE_WORD_TYPES: readonly StrictAbiWordType[] = [
  'address', // owner
  'address', // pendingOwner
  'address', // operator
  'bool',    // paused
  'uint256', // orderEpoch
  'address', // settlement
  'address', // vaultRelayer
  'address', // quoteToken
  'address', // baseToken
  'uint8',   // quoteDecimals
  'uint8',   // baseDecimals
  'uint256', // maxBuyPrice
  'uint256', // minSellPrice
  'uint16',  // maxOrderDuration
  'bool',    // allowSellOrders
  'bytes32', // domainSeparator
  'bytes32', // cowDomainSeparator
];

/**
 * 严格静态 ABI 词级校验（P3-5）：拒绝尾部多余字节、非规范 bool（如 0x02）及高位污染的 address/uint8/uint16/uint128，
 * 避免 ethers.js 默认宽松解码放行恶意 RPC 构造的畸形返回载荷。
 */
export function assertStrictAbiWords(rawHex: unknown, wordTypes: readonly StrictAbiWordType[], label: string): string {
  if (typeof rawHex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(rawHex)) {
    throw new Error(`${label} 返回数据不是合法的十六进制 ABI 载荷`);
  }
  const lower = rawHex.toLowerCase();
  const expectedLen = 2 + wordTypes.length * 64;
  if (lower.length !== expectedLen) {
    throw new Error(`${label} 返回长度异常（期望 ${wordTypes.length * 32} 字节，实际 ${(lower.length - 2) / 2} 字节）`);
  }
  for (let i = 0; i < wordTypes.length; i++) {
    const word = lower.slice(2 + i * 64, 2 + (i + 1) * 64);
    const kind = wordTypes[i]!;
    if (kind === 'address') {
      if (word.slice(0, 24) !== '000000000000000000000000') {
        throw new Error(`${label} 第 ${i + 1} 项 address 高位存在非零脏位`);
      }
    } else if (kind === 'bool') {
      if (word.slice(0, 62) !== '0'.repeat(62) || (word.slice(62) !== '00' && word.slice(62) !== '01')) {
        throw new Error(`${label} 第 ${i + 1} 项 bool 非规范编码（仅允许 0 或 1）`);
      }
    } else if (kind === 'uint8') {
      if (word.slice(0, 62) !== '0'.repeat(62)) {
        throw new Error(`${label} 第 ${i + 1} 项 uint8 高位存在非零脏位`);
      }
    } else if (kind === 'uint16') {
      if (word.slice(0, 60) !== '0'.repeat(60)) {
        throw new Error(`${label} 第 ${i + 1} 项 uint16 高位存在非零脏位`);
      }
    } else if (kind === 'uint128') {
      if (word.slice(0, 32) !== '0'.repeat(32)) {
        throw new Error(`${label} 第 ${i + 1} 项 uint128 高位存在非零脏位`);
      }
    }
  }
  return lower;
}

export function operatorAddressFromKey(key: string): string {
  try { return computeAddress(key).toLowerCase(); }
  catch { throw new Error('Operator 代理热私钥不在有效范围内'); }
}

export function guardIntentSummary(g: SerializedVaultGuardConfig): string {
  return [
    `静态最高买价 $${formatUnits(g.maxBuyPrice, 8)}`,
    `静态最低卖价 $${formatUnits(g.minSellPrice, 8)}`,
    `最长有效期 ${g.maxOrderDuration} 秒`,
    `${g.allowSellOrders ? '允许' : '禁止'}卖单`,
  ].join('，');
}

/** 仅编码浏览器本地已确认的操作参数，不信任服务端返回的 calldata 字节。 */
export function encodeVaultIntent(intent: VaultIntent): VaultOwnerCalldataReply {
  const action = intent.action;
  const address = (input: string) => {
    const checked = normalizedApyxAddress(input);
    if (!checked) throw new Error('以太坊地址格式或 EIP-55 校验和不正确');
    return checked;
  };
  let to: string = address(intent.vaultAddress);
  let description: string;
  let params: unknown[] = [];
  let abi = vaultIface;
  let method: string = action;
  switch (intent.action) {
    case 'depositUsdc':
      abi = erc20Iface;
      method = 'transfer';
      to = APYX_CONTRACTS.usdc.toLowerCase();
      params = [address(intent.vaultAddress), parseUnits(intent.amount, APYX_DECIMALS.usdc)];
      description = `从签名钱包向金库 ${intent.vaultAddress} 转入 ${intent.amount} USDC`;
      break;
    case 'approveRelayer': {
      const usdc = intent.token === 'USDC';
      const tokenAddress = (usdc ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd).toLowerCase();
      const decimals = usdc ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd;
      const amount = parseUnits(intent.amount, decimals);
      const expectedAllowance = BigInt(intent.expectedAllowanceRaw);
      params = [tokenAddress, expectedAllowance, amount];
      description = amount === 0n
        ? `撤销 ${intent.token} 对 ${COW_CONTRACTS.vaultRelayer} 的授权`
        : `将 ${intent.token} 对 ${COW_CONTRACTS.vaultRelayer} 的额度从 ${formatUnits(expectedAllowance, decimals)} 改为 ${intent.amount}，当前额度须等于已确认值`;
      break;
    }
    case 'setGuardConfig':
      params = [{
        maxBuyPrice: BigInt(intent.guardConfig.maxBuyPrice),
        minSellPrice: BigInt(intent.guardConfig.minSellPrice),
        maxOrderDuration: intent.guardConfig.maxOrderDuration,
        allowSellOrders: intent.guardConfig.allowSellOrders,
      }];
      description = `修改金库静态护栏：${guardIntentSummary(intent.guardConfig)}`;
      break;
    case 'setOperator':
      params = [address(intent.newOperator)];
      description = `将 Operator 设置为 ${intent.newOperator}`;
      break;
    case 'transferOwnership':
      params = [address(intent.newOwner)];
      description = `发起所有权移交至 ${intent.newOwner}`;
      break;
    case 'withdrawToken':
    case 'rescueERC20': {
      const token = address(intent.tokenAddress);
      const symbol = token === APYX_CONTRACTS.usdc.toLowerCase() ? 'USDC' : token === APYX_CONTRACTS.apxUsd.toLowerCase() ? 'apxUSD' : null;
      params = [token, address(intent.to)];
      let qty = '全部';
      if (intent.action === 'withdrawToken') {
        params.push(BigInt(intent.amountRaw));
        qty = symbol ? formatUnits(intent.amountRaw, symbol === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd) : `${intent.amountRaw} 最小单位`;
      }
      description = `提取 ${qty} ${symbol ?? token} 至 ${intent.to}`;
      break;
    }
    case 'withdrawETH':
      params = [address(intent.to), BigInt(intent.amountWei)];
      description = `提取 ${formatUnits(intent.amountWei, 18)} ETH 至 ${intent.to}`;
      break;
    case 'revokeRelayerApprovals': description = '撤销 USDC 与 apxUSD 对 CoW Relayer 的全部授权'; break;
    case 'pause': description = '暂停金库 CoW 签名'; break;
    case 'unpause': description = '恢复金库 CoW 签名'; break;
    case 'bumpOrderEpoch': description = '递增 orderEpoch，作废当前代次的全部订单'; break;
    case 'acceptOwnership': description = '接受待移交的金库所有权'; break;
    case 'cancelOwnershipTransfer': description = '取消尚未完成的金库所有权移交'; break;
  }
  const fn = abi.getFunction(method)!;
  return {
    action,
    to,
    value: '0',
    data: abi.encodeFunctionData(fn, params) as `0x${string}`,
    method: fn.format(),
    description,
    warnings: [],
  };
}

/** 服务端返回的可执行载荷与浏览器本地独立编码不一致时抛出；恢复降级逻辑严禁吞掉此异常。 */
export class VaultIntentMismatchError extends Error {
  constructor(message = '交易载荷与本地确认的目标、金额或完整调用数据不一致，已中止') {
    super(message);
    this.name = 'VaultIntentMismatchError';
  }
}

/** 服务端网关可拒绝操作。任何可执行字段不符时均中止，预览、签名、复制始终取本地编码结果。 */
export function verifyVaultIntent(local: VaultOwnerCalldataReply, remote: unknown): VaultOwnerCalldataReply {
  const reply = remote as Partial<VaultOwnerCalldataReply> | null;
  if (
    !reply
    || reply.action !== local.action
    || reply.value !== local.value
    || (local.to === null ? reply.to !== null : !sameApyxAddress(reply.to, local.to))
    || typeof reply.data !== 'string'
    || reply.data.toLowerCase() !== local.data.toLowerCase()
  ) {
    throw new VaultIntentMismatchError();
  }
  return local;
}

export interface VerifiedWalletVaultState {
  blockNumber?: number;
  onchainOwner: string;
  onchainPendingOwner: string;
  onchainOperator: string;
  onchainPaused: boolean;
  onchainEpoch: bigint;
  onchainGuard: SerializedVaultGuardConfig;
}

export interface VerifyWalletVaultOptions {
  /** L054：交易确认后重读独立状态时指定最低规范块高，防止滞后节点返回确认前旧状态。 */
  minBlockNumber?: number;
  /** 强制读取并校核最新区块新鲜度（vaultHeadIsCurrent）并将全部链上读取锁在同一 hex 块高。 */
  requireCurrentHead?: boolean;
}

/** 通过冷钱包节点独立核对合约代码指纹、自定义 EIP-712 域、CoW 币对与当前角色（带 from: pin.owner 满足隐私门禁）。 */
export async function verifyWalletVault(
  provider: Eip1193Provider,
  pin: VaultBinding | null,
  intent: VaultIntent,
  pendingOwner: string | null,
  options: VerifyWalletVaultOptions = {},
): Promise<VerifiedWalletVaultState> {
  if (!pin || !sameAddress(pin.vaultAddress, intent.vaultAddress)) {
    throw new Error('金库地址与本机记录不一致');
  }
  const rpc = (method: string, params: unknown[]) => provider.request({ method, params });
  const target = pin.vaultAddress.toLowerCase();
  const stateData = vaultIface.encodeFunctionData('getState');
  const positive = !isVaultRecoveryIntent(intent);
  const approvalToken = intent.action === 'approveRelayer' && positive
    ? (intent.token === 'USDC' ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd)
    : null;
  const minHeight = options.minBlockNumber !== undefined && Number.isSafeInteger(options.minBlockNumber) && options.minBlockNumber > 0
    ? options.minBlockNumber
    : 0;
  const needLatestBlock = positive || minHeight > 0 || Boolean(options.requireCurrentHead);
  const [chain, latest] = await Promise.all([
    rpc('eth_chainId', []),
    needLatestBlock ? rpc('eth_getBlockByNumber', ['latest', false]) : null,
  ]);
  if (normalizeChainIdHex(chain) !== '0x1') throw new Error('钱包节点须为以太坊主网');
  const head = latest as { number?: string; timestamp?: string } | null;
  const parseQty = (hex: unknown) => typeof hex === 'string' && /^0x[0-9a-f]+$/i.test(hex) ? Number(hex) : NaN;
  const height = parseQty(head?.number);
  const timestamp = parseQty(head?.timestamp) * 1000;
  const checkHead = () => {
    if (minHeight > 0 && (!Number.isSafeInteger(height) || height < minHeight)) {
      throw new Error(`钱包节点当前块高 #${Number.isFinite(height) ? height : '?'} 落后于交易确认区块 #${minHeight}，已丢弃旧状态`);
    }
    if (needLatestBlock && (!Number.isSafeInteger(height) || height <= 0 || !vaultHeadIsCurrent(height, timestamp, Date.now(), minHeight))) {
      throw new Error('钱包节点最新区块过旧或超前，无法确认当前主网金库状态');
    }
  };
  checkHead();
  const block = needLatestBlock ? `0x${height.toString(16)}` : 'latest';
  const [code, rawState, allowance] = await Promise.all([
    rpc('eth_getCode', [target, block]),
    rpc('eth_call', [{ from: pin.owner.toLowerCase(), to: target, data: stateData }, block]),
    approvalToken
      ? rpc('eth_call', [{ to: approvalToken, data: erc20Iface.encodeFunctionData('allowance', [target, COW_CONTRACTS.vaultRelayer]) }, block])
      : null,
  ]);
  checkHead();
  if (typeof code !== 'string' || !/^0x[0-9a-fA-F]+$/.test(code) || code.length <= 2 || code.length % 2 !== 0 || keccak256(code).toLowerCase() !== pin.expectedCodeHash.toLowerCase()) {
    throw new Error('钱包节点读取的金库代码指纹与本机核对的 expectedCodeHash 不一致');
  }
  if (typeof rawState !== 'string' || rawState.length <= 2) {
    throw new Error('钱包节点未能以冷钱包 Owner 身份读取金库状态 getState()');
  }
  const strictStateHex = assertStrictAbiWords(rawState, COW_GET_STATE_WORD_TYPES, 'getState()');
  const state = vaultIface.decodeFunctionResult('getState', strictStateHex);
  const onchainOwner = String(state.owner).toLowerCase();
  const onchainPendingOwner = String(state.pendingOwner).toLowerCase();
  const onchainOperator = String(state.operator).toLowerCase();
  const onchainPaused = Boolean(state.paused);
  const onchainEpoch = BigInt(state.orderEpoch);
  const onchainGuard: SerializedVaultGuardConfig = {
    maxBuyPrice: BigInt(state.maxBuyPrice).toString(),
    minSellPrice: BigInt(state.minSellPrice).toString(),
    maxOrderDuration: Number(state.maxOrderDuration),
    allowSellOrders: Boolean(state.allowSellOrders),
  };

  if (!sameAddress(onchainOwner, pin.owner) || sameAddress(onchainOwner, target) || sameAddress(onchainOwner, onchainOperator)) {
    throw new Error('钱包节点读取的冷钱包 Owner 与本机身份不一致');
  }
  const expectedDomainSep = TypedDataEncoder.hashDomain({
    name: pin.domainName,
    version: pin.domainVersion,
    chainId: 1,
    verifyingContract: target,
  }).toLowerCase();
  if (
    !sameAddress(state.settlement, COW_CONTRACTS.settlement)
    || !sameAddress(state.vaultRelayer, COW_CONTRACTS.vaultRelayer)
    || String(state.cowDomainSeparator).toLowerCase() !== COW_MAINNET_DOMAIN_SEPARATOR_HEX.toLowerCase()
    || !sameAddress(state.quoteToken, APYX_CONTRACTS.usdc)
    || !sameAddress(state.baseToken, APYX_CONTRACTS.apxUsd)
    || Number(state.quoteDecimals) !== APYX_DECIMALS.usdc
    || Number(state.baseDecimals) !== APYX_DECIMALS.apxUsd
    || String(state.domainSeparator).toLowerCase() !== expectedDomainSep
  ) {
    throw new Error('钱包节点读取的金库协议地址、币对或自定义 EIP-712 域分隔符与本机核对不一致');
  }
  if (intent.action === 'acceptOwnership') {
    if (
      isZeroEthAddress(onchainPendingOwner)
      || (pendingOwner && !sameAddress(onchainPendingOwner, pendingOwner))
      || sameAddress(onchainPendingOwner, onchainOperator)
      || sameAddress(onchainPendingOwner, target)
    ) {
      throw new Error('钱包节点未能核实待接收的新 Owner');
    }
  }
  if (positive && (!sameAddress(onchainOperator, pin.operator) || !isZeroEthAddress(onchainPendingOwner) || onchainEpoch <= 0n)) {
    throw new Error('钱包节点未能核实当前 Operator、orderEpoch 或所有权移交状态');
  }
  if (positive && onchainPaused && (intent.action === 'approveRelayer' || intent.action === 'depositUsdc')) {
    throw new Error('钱包节点显示金库已锁定');
  }
  if (intent.action === 'approveRelayer' && positive) {
    const strictAllowanceHex = assertStrictAbiWords(allowance, ['uint256'], 'allowance()');
    if (BigInt(erc20Iface.decodeFunctionResult('allowance', strictAllowanceHex)[0]) !== BigInt(intent.expectedAllowanceRaw)) {
      throw new Error('钱包节点读取的当前额度与已确认值不同，请刷新后重新预览');
    }
  }
  return {
    ...(needLatestBlock && Number.isSafeInteger(height) && height > 0 ? { blockNumber: height } : {}),
    onchainOwner,
    onchainPendingOwner,
    onchainOperator,
    onchainPaused,
    onchainEpoch,
    onchainGuard,
  };
}
