// 从已最终确认的主网 CREATE 交易还原 ApyxCowVault 的初始角色和护栏。
import { keccak256 } from '../aster/eip712.ts';
import { FinalityProofPending, parseFinalityBlockHeader, resolveCurrentFinalizedAncestor, type CurrentFinalityCursor } from '../chain-finality.ts';
import { ContractError } from '../contracts.ts';
import { AbiReader, bytesOf, hexOf, isAddress, lower, minimalBytes, quantity, rlpEncode, toQuantity } from '../mev/codec.ts';
import { unwrap, type RpcClient } from '../mev/rpc.ts';
import { ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import { VAULT_CREATION_CODE } from './vault-artifact.ts';
import { encodeVaultDeploymentData, type VaultGuardConfig } from './vault-deploy.ts';

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const MAINNET_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';

interface VaultConstructor {
  owner: string;
  operator: string;
  guardConfig: VaultGuardConfig;
}

export interface VaultCreationRequest {
  hash: string;
  vaultAddress: string;
  expected?: VaultConstructor;
  sender?: string;
  nonce?: number;
}

export interface VerifiedVaultCreation extends VaultConstructor {
  hash: string;
  blockHash: string;
  blockNumber: number;
}

/** 同 nonce 替换交易的 CREATE 地址不变。 */
export function computeCreateAddress(sender: string, nonce: number | bigint): string {
  if (!isAddress(sender)) throw new TypeError('无效的部署者以太坊地址');
  if (typeof nonce === 'bigint') {
    if (nonce < 0n || nonce > 0xffff_ffff_ffff_ffffn) throw new RangeError('nonce 超出 uint64 范围');
  } else if (!Number.isSafeInteger(nonce) || nonce < 0) {
    throw new RangeError('nonce 须为非负安全整数');
  }
  return hexOf(keccak256(rlpEncode([bytesOf(lower(sender)), minimalBytes(BigInt(nonce))])).subarray(12));
}

function mismatch(message: string): ContractError {
  return new ContractError(409, 'vault_creation_mismatch', message);
}

function incomplete(message: string): ContractError {
  return new ContractError(502, 'rpc_incomplete', message);
}

function pending(message: string): ContractError {
  return new ContractError(409, 'vault_creation_pending', message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw incomplete(`主网节点未返回有效的${label}`);
  }
  return value as Record<string, unknown>;
}

function rpcQuantity(value: unknown): bigint {
  try { return quantity(value); } catch { throw incomplete('主网节点未返回有效的 JSON-RPC 数量'); }
}

function safeQuantity(value: unknown): number {
  const n = Number(rpcQuantity(value));
  if (!Number.isSafeInteger(n)) throw incomplete('RPC 返回的区块高度、交易序号或 nonce 超出安全整数范围');
  return n;
}

function blockHashOf(value: unknown): string {
  if (typeof value !== 'string' || !HASH_RE.test(value)) throw incomplete('主网节点未返回有效的区块哈希');
  return lower(value);
}

function sameHex(value: unknown, expected: string): boolean {
  return typeof value === 'string' && lower(value) === expected;
}

function verifyConstructor(input: unknown, vaultAddress: string, expectedData?: string): VaultConstructor {
  if (typeof input !== 'string' || input.length % 2 !== 0 || !/^0x[0-9a-fA-F]*$/.test(input)) {
    throw incomplete('主网节点未返回有效的创建交易 input');
  }
  // 构造参数为两个地址与九项静态 tuple，正好十一字。额外尾随数据也不能接受。
  if (input.length !== VAULT_CREATION_CODE.length + 11 * 64) {
    throw mismatch('创建交易 input 的长度与本版 ApyxCowVault 部署数据不符');
  }
  const data = input.toLowerCase();
  if (!data.startsWith(VAULT_CREATION_CODE)) throw mismatch('创建交易的创建字节码与本版 ApyxCowVault 不符');
  if (expectedData !== undefined && data !== expectedData) throw mismatch('创建交易的初始 Owner、Operator 或护栏与所选配置不符');

  try {
    const args = new AbiReader('0x' + data.slice(VAULT_CREATION_CODE.length));
    const word = (index: number) => args.uint(index * 32);
    const owner = args.address(0);
    const operator = args.address(32);
    const guardConfig: VaultGuardConfig = {
      minOracleCr: word(2),
      maxOracleCr: word(3),
      maxOracleStaleSec: Number(word(4)),
      ownerMaxBuyPrice: word(5),
      minBuyDiscountBps: Number(word(6)),
      maxOrderDuration: Number(word(7)),
      allowSellOrders: word(8) !== 0n,
      ownerMinSellPrice: word(9),
      minSellCrRatioBps: Number(word(10)),
    };
    if (owner === vaultAddress || operator === vaultAddress) throw mismatch('创建交易的初始角色与金库地址重合');
    // 历史绑定没有预设构造值。按当前编译产物重新编码，拒绝非规范布尔值并执行相同的角色与护栏检查。
    if (expectedData === undefined && encodeVaultDeploymentData(owner, operator, guardConfig) !== data) {
      throw mismatch('创建交易的构造参数未按本版 ApyxCowVault 的标准 ABI 编码');
    }
    return { owner, operator, guardConfig };
  } catch (error) {
    if (error instanceof ContractError) throw error;
    throw mismatch('创建交易的构造参数不符合本版 ApyxCowVault 的 ABI 或护栏要求');
  }
}

/** expected 仅用于需要锁定初始配置的部署。既有金库的现任角色和护栏另查当前链上状态。 */
export async function verifyVaultCreation(
  rpc: RpcClient,
  { hash, vaultAddress, expected, sender, nonce }: VaultCreationRequest,
  { cursor = {}, completeHistory = false }: { cursor?: CurrentFinalityCursor; completeHistory?: boolean } = {},
): Promise<VerifiedVaultCreation> {
  if (typeof hash !== 'string' || !HASH_RE.test(hash) || !isAddress(vaultAddress)) {
    throw new ContractError(400, 'invalid_vault_creation', '创建交易哈希或金库地址格式无效');
  }
  if ((sender !== undefined && !isAddress(sender)) || (nonce !== undefined && (!Number.isSafeInteger(nonce) || nonce < 0))) {
    throw new ContractError(400, 'invalid_vault_creation', '待核验的部署者地址或 nonce 无效');
  }
  if (expected !== undefined && !expected?.guardConfig) {
    throw new ContractError(400, 'invalid_vault_creation', '比对初始配置时须提供完整护栏');
  }
  const txHash = lower(hash);
  const vault = lower(vaultAddress);
  const expectedData = expected && encodeVaultDeploymentData(expected.owner, expected.operator, expected.guardConfig);
  const [chain, rawTransaction, rawReceipt, rawFinalized] = unwrap(await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getTransactionByHash', params: [txHash] },
    { method: 'eth_getTransactionReceipt', params: [txHash] },
    { method: 'eth_getBlockByNumber', params: ['finalized', false] },
  ]));
  if (rpcQuantity(chain) !== ETH_MAINNET_CHAIN_ID) throw incomplete('创建交易核验仅接受以太坊主网');
  if (rawTransaction === null || rawReceipt === null) {
    throw pending('主网尚无该创建交易的完整交易与回执');
  }
  const tx = record(rawTransaction, '创建交易');
  const receipt = record(rawReceipt, '创建回执');
  if (!sameHex(tx.hash, txHash) || !sameHex(receipt.transactionHash, txHash)) throw incomplete('创建交易与回执的交易哈希不一致');
  // 旧式交易的 RPC 表示可以没有 chainId。若返回此字段，应与所在主网区块一致。
  if (tx.chainId != null && rpcQuantity(tx.chainId) !== ETH_MAINNET_CHAIN_ID) throw incomplete('创建交易的 chainId 与节点主网编号不符');
  const from = tx.from;
  if (!isAddress(from) || !sameHex(receipt.from, lower(from))) throw incomplete('创建交易与回执的发送地址不一致');
  if (tx.to === null ? receipt.to !== null : !isAddress(tx.to) || !sameHex(receipt.to, lower(tx.to))) {
    throw incomplete('创建交易与回执的目标地址不一致');
  }
  if (receipt.status !== '0x0' && receipt.status !== '0x1') throw incomplete('主网节点未返回有效的回执状态');
  if (tx.blockHash === null || tx.blockNumber === null || tx.transactionIndex === null) {
    throw pending('交易尚未被主网节点确认为已入块');
  }
  const blockNumber = safeQuantity(receipt.blockNumber);
  const blockHash = blockHashOf(receipt.blockHash);
  const index = safeQuantity(receipt.transactionIndex);
  if (safeQuantity(tx.blockNumber) !== blockNumber || !sameHex(tx.blockHash, blockHash) || safeQuantity(tx.transactionIndex) !== index) {
    throw incomplete('创建交易与回执的区块或块内序号不一致');
  }
  const finalized = record(rawFinalized, '最终确认区块');
  const finalHeight = safeQuantity(finalized.number);
  const finalHash = blockHashOf(finalized.hash);
  if (finalHeight < blockNumber) throw pending('创建交易已上链，正在等待以太坊主网最终确认');
  const blockTag = toQuantity(blockNumber);
  const block = record(await rpc.request('eth_getBlockByNumber', [blockTag, false]), '创建交易的规范区块');
  const canonicalHash = blockHashOf(block.hash);
  if (safeQuantity(block.number) !== blockNumber || (finalHeight === blockNumber && finalHash !== canonicalHash)) {
    throw incomplete('主网节点的规范区块高度或最终确认区块哈希不一致');
  }
  if (canonicalHash !== blockHash) throw pending('创建回执所在区块已脱离规范链，等待节点重新确认交易');
  if (!Array.isArray(block.transactions) || !sameHex(block.transactions[index], txHash)) {
    throw incomplete('主网规范区块的交易列表与创建回执不符');
  }
  if (finalHeight > blockNumber) {
    // 父哈希和历史合约的返回值必须连接到包含该交易的同一块体。复用已读块体，近邻核验无需再查一次。
    const historyRpc: RpcClient = {
      request: (method, params, timeout) => method === 'eth_getBlockByNumber' && params[0] === blockTag && params[1] === false
        ? Promise.resolve(block) : rpc.request(method, params, timeout),
      batch: (calls, timeout) => rpc.batch(calls, timeout),
    };
    try {
      const ancestor = await resolveCurrentFinalizedAncestor(historyRpc, blockNumber, parseFinalityBlockHeader(finalized), cursor, MAINNET_HISTORY_STORAGE, completeHistory);
      if (ancestor.number !== blockNumber || ancestor.hash !== canonicalHash) throw incomplete('包含创建交易的块体与最终祖先哈希不一致');
    } catch (error) {
      if (error instanceof FinalityProofPending) throw pending('正在分批核实创建区块与主网最终区块之间的祖先链');
      if (error instanceof ContractError) throw error;
      throw incomplete('节点返回的区块无法与主网最终区块的祖先哈希相互印证');
    }
  }

  // 只有一致且最终确认的链上证据才能证明某次部署不匹配，供向导决定是否允许另行新建。
  if (tx.to !== null || rpcQuantity(tx.value) !== 0n) {
    throw mismatch('需要成功的顶层 CREATE 交易和回执，且 value 必须为零');
  }
  const txNonce = safeQuantity(tx.nonce);
  const createdAddress = computeCreateAddress(from, txNonce);
  if (!(receipt.status === '0x0' && receipt.contractAddress === null) && !sameHex(receipt.contractAddress, createdAddress)) throw incomplete('回执的合约地址与创建交易推导的地址不一致');
  if ((sender !== undefined && lower(sender) !== lower(from)) || (nonce !== undefined && txNonce !== nonce)) {
    throw mismatch('创建交易的部署者或 nonce 与预期不一致');
  }
  if (createdAddress !== vault) throw mismatch('创建交易实际部署的地址与目标金库不符');
  const constructor = verifyConstructor(tx.input, vault, expectedData);
  if (receipt.status === '0x0') {
    throw new ContractError(409, 'vault_creation_reverted', '该笔金库创建交易已在主网最终确认并回滚');
  }
  return { hash: txHash, blockHash, blockNumber, ...constructor };
}
