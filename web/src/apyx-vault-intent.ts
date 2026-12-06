import { Interface } from 'ethers/abi';
import { getCreateAddress } from 'ethers/address';
import { keccak256 } from 'ethers/crypto';
import { formatUnits, parseUnits } from 'ethers/utils';
import { computeAddress } from 'ethers/transaction';
import { checkedBlockNumber, FinalityProofPending, parseFinalityBlockHeader, resolveCurrentFinalizedAncestor,
  type CurrentFinalityCursor, type FinalityBlockHeader } from '../../src/chain-finality.ts';
import { toQuantity } from '../../src/eth-quantity.ts';
import type { RpcClient } from '../../src/mev/rpc.ts';
import { normalizedApyxAddress, sameApyxAddress } from './apyx-address.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, COW_CONTRACTS, VAULT_LEGACY_RUNTIME_HASH, vaultHeadIsCurrent } from '../../src/apyx/contracts.ts';
import { VAULT_ABI, VAULT_CREATION_CODE, VAULT_RUNTIME_CODE } from '../../src/apyx/vault-artifact.ts';
import type { SerializedVaultGuardConfig, VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import type { VaultIntent } from './apyx-exec-form.ts';
import { isZeroEthAddress } from './apyx-exec-form.ts';
import { isVaultRecoveryIntent, sameAddress, type VaultBinding } from './apyx-vault-binding.ts';
import { normalizeChainIdHex, raceWithTimeoutAndSignal, type Eip1193Provider } from './eth-browser-wallet.ts';
import type { VaultDeploymentIntent } from './apyx-vault-binding.ts';

const vault = new Interface(VAULT_ABI);
const transfer = new Interface(['function transfer(address,uint256)', 'function allowance(address,address) view returns (uint256)']);
const legacyRevoke = new Interface(['function approveRelayer(address,uint256)']);

export function operatorAddressFromKey(key: string): string {
  try { return computeAddress(key).toLowerCase(); }
  catch { throw new Error('Operator 代理热私钥不在有效范围内'); }
}

export function deploymentDigest({ owner, operator, guardConfig }: VaultDeploymentIntent): string {
  return keccak256(encodeVaultIntent({ action: 'deploy', owner, operator, guardConfig }).data);
}

export async function browserDeploymentNonce(provider: Eip1193Provider, sender: string, signal: AbortSignal) {
  const [chain, nonce] = await raceWithTimeoutAndSignal(Promise.all([
    provider.request({ method: 'eth_chainId' }), provider.request({ method: 'eth_getTransactionCount', params: [sender, 'pending'] }),
  ]), 15_000, signal);
  if (normalizeChainIdHex(chain) !== '0x1') throw new Error('请切换至以太坊主网核对部署 nonce');
  if (typeof nonce !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i.test(nonce)) throw new Error('钱包未返回有效的待用 nonce');
  return { expectedNonce: nonce.toLowerCase(), contractAddress: getCreateAddress({ from: sender, nonce }).toLowerCase() };
}

async function walletCreationTransaction(provider: Eip1193Provider, hash: string, sender: string | null, signal: AbortSignal) {
  const [chain, raw] = await raceWithTimeoutAndSignal(Promise.all([
    provider.request({ method: 'eth_chainId' }), provider.request({ method: 'eth_getTransactionByHash', params: [hash] }),
  ]), 15_000, signal);
  if (normalizeChainIdHex(chain) !== '0x1') throw new Error('请切换至以太坊主网核验原部署交易');
  if (!raw || typeof raw !== 'object') return null;
  const tx = raw as Record<string, unknown>;
  if (typeof tx.hash !== 'string' || tx.hash.toLowerCase() !== hash.toLowerCase() || !sameAddress(tx.from, sender)
    || tx.to !== null || tx.value !== '0x0' || typeof tx.nonce !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i.test(tx.nonce)
    || typeof tx.input !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(tx.input)) return null;
  return { tx, input: tx.input.toLowerCase(), expectedNonce: tx.nonce.toLowerCase(), contractAddress: getCreateAddress({ from: sender!, nonce: tx.nonce }).toLowerCase() };
}

/** 查询原始哈希和 CREATE 来源；普通回执不能解除部署记录。 */
export async function browserDeploymentTarget(provider: Eip1193Provider, hash: string, sender: string | null, digest: string, signal: AbortSignal): Promise<string | null> {
  const tx = await walletCreationTransaction(provider, hash, sender, signal);
  return tx && keccak256(tx.input) === digest ? tx.contractAddress : null;
}

// v0.196.1 和 v0.196.2 使用同一份创建字节码，仅保留它的长度与哈希用于辨认原交易。
const RELEASED_CREATION_BYTES = 16908;
const RELEASED_CREATION_HASH = '0xd24c83c648af57cf82d5a77a35912f243932309a941fea9546a1fd09ef2c5924';
const MAINNET_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
const legacyProofs = new WeakMap<Eip1193Provider, { identity: string; cursor: CurrentFinalityCursor }>();

async function finalizedLegacyCode(request: RpcClient['request'], address: string, final: FinalityBlockHeader) {
  try { return await request('eth_getCode', [address, { blockHash: final.hash, requireCanonical: true }]); }
  catch (error) {
    const rpcError = error as { code?: number; message?: string } | null;
    if (rpcError?.code !== -32602 && !/unsupported|not supported|invalid argument|invalid params|cannot unmarshal/i.test(rpcError?.message ?? '')) throw error;
  }
  const height = toQuantity(final.number);
  const checkCanonical = async () => {
    const block = parseFinalityBlockHeader(await request('eth_getBlockByNumber', [height, false]));
    if (block.number !== final.number || block.hash !== final.hash) throw new Error('读取旧金库运行代码时最终区块哈希发生变化');
  };
  await checkCanonical();
  const code = await request('eth_getCode', [address, height]);
  await checkCanonical();
  return code;
}

export async function inspectUnscopedDeployment(provider: Eip1193Provider, hash: string, sender: string, signal: AbortSignal) {
  const observed = await walletCreationTransaction(provider, hash, sender, signal);
  if (!observed) throw new Error('主网钱包节点尚未找到与原哈希、发送人相符的 CREATE 交易');
  const { tx, input, expectedNonce, contractAddress } = observed;
  const argChars = 11 * 64;
  const prefix = input.slice(0, -argChars), args = '0x' + input.slice(-argChars);
  const legacy = prefix.length === 2 + 2 * RELEASED_CREATION_BYTES && keccak256(prefix) === RELEASED_CREATION_HASH;
  if (!legacy && prefix !== VAULT_CREATION_CODE) throw new Error('原交易的创建字节码与已发布金库不一致');
  const constructor = vault.getAbiCoder().decode(vault.deploy.inputs, args);
  if (vault.encodeDeploy(constructor) !== args) throw new Error('原创建交易的构造参数不规范');
  let reverted = false;
  if (legacy) {
    if (typeof tx.blockHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(tx.blockHash) || tx.blockNumber == null || tx.transactionIndex == null) {
      throw new Error('旧版创建交易尚未取得完整的主网最终确认');
    }
    const height = checkedBlockNumber(tx.blockNumber), index = checkedBlockNumber(tx.transactionIndex);
    const request = (method: string, params: readonly unknown[]) => {
      signal.throwIfAborted();
      return raceWithTimeoutAndSignal(provider.request({ method, params }), 15_000, signal);
    };
    const [receipt, rawFinal, block] = await Promise.all([request('eth_getTransactionReceipt', [hash]),
      request('eth_getBlockByNumber', ['finalized', false]), request('eth_getBlockByNumber', [tx.blockNumber, false])]) as (Record<string, unknown> | null)[];
    const final = parseFinalityBlockHeader(rawFinal);
    const sameHash = (value: unknown, expected: string) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
    if (!receipt || height > final.number || !sameHash(receipt.blockHash, tx.blockHash) || receipt.blockNumber !== tx.blockNumber
      || receipt.transactionIndex !== tx.transactionIndex || !sameHash(receipt.transactionHash, hash) || (receipt.status !== '0x1' && receipt.status !== '0x0')
      || receipt.to !== null || !sameAddress(receipt.from, sender)
      || (!(receipt.status === '0x0' && receipt.contractAddress === null) && !sameAddress(receipt.contractAddress, contractAddress))) throw new Error('旧版创建交易尚未取得完整的主网最终确认');
    if (!block || block.number !== tx.blockNumber || !sameHash(block.hash, tx.blockHash)
      || !Array.isArray(block.transactions) || !sameHash(block.transactions[index], hash)) throw new Error('旧版创建回执与区块的交易位置不符');

    const rpc: RpcClient = {
      request: (method, params) => method === 'eth_getBlockByNumber' && params[0] === tx.blockNumber ? Promise.resolve(block) : request(method, params),
      batch: calls => Promise.all(calls.map(async ({ method, params }) => ({ ok: true, result: await rpc.request(method, params) }))),
    };
    const identity = `${hash.toLowerCase()}:${height}:${tx.blockHash.toLowerCase()}`;
    const previous = legacyProofs.get(provider);
    const cursor = previous?.identity === identity ? previous.cursor : {};
    legacyProofs.delete(provider);
    try {
      const ancestor = await resolveCurrentFinalizedAncestor(rpc, height, final, cursor, MAINNET_HISTORY_STORAGE);
      if (!sameHash(tx.blockHash, ancestor.hash)) throw new Error('旧版创建回执的区块与最终锚点的祖先哈希冲突');
    } catch (error) {
      if (!signal.aborted && error instanceof FinalityProofPending) legacyProofs.set(provider, { identity, cursor });
      throw error;
    }
    reverted = receipt.status === '0x0';
    if (!reverted) {
      const code = await finalizedLegacyCode(request, contractAddress, final);
      if (typeof code !== 'string' || keccak256(code) !== VAULT_LEGACY_RUNTIME_HASH) throw new Error('旧版金库的运行代码尚未核实');
    }
    if (normalizeChainIdHex(await request('eth_chainId', [])) !== '0x1') throw new Error('请切换至以太坊主网核验原部署交易');
  }
  return { expectedNonce, contractAddress, deploymentDigest: keccak256(input), legacy, reverted, owner: String(constructor[0]).toLowerCase(), operator: String(constructor[1]).toLowerCase() };
}

export function guardIntentSummary(g: SerializedVaultGuardConfig): string {
  return [
    `CR ${formatUnits(g.minOracleCr, 8)}–${formatUnits(g.maxOracleCr, 8)}，最多陈旧 ${g.maxOracleStaleSec} 秒`,
    `最高买价 $${formatUnits(g.ownerMaxBuyPrice, 8)}，最小折价 ${g.minBuyDiscountBps} bps，有效期 ${g.maxOrderDuration} 秒`,
    `${g.allowSellOrders ? '允许' : '禁止'}卖单，最低卖价 $${formatUnits(g.ownerMinSellPrice, 8)}，最低 CR 比例 ${g.minSellCrRatioBps} bps`,
  ].join('。');
}

/** 只编码页面已经确认的参数。主网地址、ABI 与部署字节码随静态页面分发。 */
export function encodeVaultIntent(intent: VaultIntent, legacy = false): VaultOwnerCalldataReply {
  const action = intent.action;
  const address = (input: string) => {
    const checked = normalizedApyxAddress(input);
    if (!checked) throw new Error('以太坊地址格式或 EIP-55 校验和不正确');
    return checked;
  };
  let to = 'vaultAddress' in intent ? address(intent.vaultAddress) : null;
  let description: string;
  let params: unknown[] = [];
  let abi = vault;
  let method: string = action;
  switch (intent.action) {
    case 'deploy': {
      const { owner, operator, guardConfig } = intent;
      const args = vault.encodeDeploy([address(owner), address(operator), guardConfig]);
      return { action, to: null, value: '0', data: `${VAULT_CREATION_CODE}${args.slice(2)}`, method: 'constructor(address,address,GuardConfig)',
        description: `部署 ApyxCowVault。Owner ${owner}，Operator ${operator}。 ${guardIntentSummary(guardConfig)}`, warnings: [] };
    }
    case 'depositUsdc':
      abi = transfer;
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
      if (legacy && amount !== 0n) throw new Error('旧版金库仅可撤销授权');
      if (legacy) abi = legacyRevoke;
      params = legacy ? [tokenAddress, 0n] : [tokenAddress, intent.expectedAllowanceRaw, amount];
      description = amount === 0n ? `撤销 ${intent.token} 对 ${COW_CONTRACTS.vaultRelayer} 的授权`
        : `将 ${intent.token} 对 ${COW_CONTRACTS.vaultRelayer} 的额度从 ${formatUnits(intent.expectedAllowanceRaw, decimals)} 改为 ${intent.amount}，当前额度须等于已确认值`;
      break;
    }
    case 'setGuardConfig':
      params = [intent.guardConfig];
      description = `修改金库护栏。 ${guardIntentSummary(intent.guardConfig)}`;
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
      let quantity = '全部';
      if (intent.action === 'withdrawToken') {
        params.push(intent.amountRaw);
        quantity = symbol ? formatUnits(intent.amountRaw, symbol === 'USDC' ? 6 : 18) : `${intent.amountRaw} 最小单位`;
      }
      description = `提取 ${quantity} ${symbol ?? token} 至 ${intent.to}`;
      break;
    }
    case 'withdrawETH':
      params = [address(intent.to), intent.amountWei];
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
  return { action, to, value: '0', data: abi.encodeFunctionData(fn, params) as `0x${string}`, method: fn.format(), description, warnings: [] };
}

/** 服务端网关可拒绝操作。任何可执行字段不符时均中止，预览、签名、复制始终取本地结果。 */
export function verifyVaultIntent(local: VaultOwnerCalldataReply, remote: unknown): VaultOwnerCalldataReply {
  const reply = remote as Partial<VaultOwnerCalldataReply> | null;
  if (!reply || reply.action !== local.action || reply.value !== local.value
    || (local.to === null ? reply.to !== null : !sameApyxAddress(reply.to, local.to))
    || typeof reply.data !== 'string' || reply.data.toLowerCase() !== local.data.toLowerCase()) {
    throw new Error('交易载荷与本地确认的目标、金额或完整调用数据不一致，已中止');
  }
  return local;
}

/** 钱包节点独立核对本次签名的金库，避免把过期或被替换的 API 状态当成当前链上角色。 */
export async function verifyWalletVault(
  provider: Eip1193Provider, pin: VaultBinding | null, intent: VaultIntent, legacy: boolean, pendingOwner: string | null,
  creationHeight: number | null,
): Promise<void> {
  if (intent.action === 'deploy') return;
  if (!pin || !sameAddress(pin.vaultAddress, intent.vaultAddress)) throw new Error('金库地址与本机记录不一致');
  const rpc = (method: string, params: unknown[]) => provider.request({ method, params });
  const target = pin.vaultAddress;
  const rolesData = vault.encodeFunctionData('getVaultState');
  const positive = !isVaultRecoveryIntent(intent);
  const approvalToken = intent.action === 'approveRelayer' && positive ? (intent.token === 'USDC' ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd) : null;
  const [chain, latest] = await Promise.all([rpc('eth_chainId', []), positive ? rpc('eth_getBlockByNumber', ['latest', false]) : null]);
  if (normalizeChainIdHex(chain) !== '0x1') throw new Error('钱包节点须为以太坊主网');
  const head = latest as { number?: string; timestamp?: string } | null;
  const quantity = (hex: unknown) => typeof hex === 'string' && /^0x[0-9a-f]+$/i.test(hex) ? Number(hex) : NaN;
  const height = quantity(head?.number), timestamp = quantity(head?.timestamp) * 1000;
  const checkHead = () => {
    if (positive && (creationHeight === null || !vaultHeadIsCurrent(height, timestamp, Date.now(), creationHeight))) throw new Error('钱包节点最新区块过旧、超前或未覆盖金库创建区块');
  };
  checkHead();
  const block = positive ? head!.number! : 'latest';
  const [code, roles, allowance] = await Promise.all([
    rpc('eth_getCode', [target, block]), rpc('eth_call', [{ to: target, data: rolesData }, block]),
    approvalToken ? rpc('eth_call', [{ to: approvalToken, data: transfer.encodeFunctionData('allowance', [target, COW_CONTRACTS.vaultRelayer]) }, block]) : null,
  ]);
  checkHead();
  if (typeof code !== 'string' || (legacy ? keccak256(code) !== VAULT_LEGACY_RUNTIME_HASH : code.toLowerCase() !== VAULT_RUNTIME_CODE)) {
    throw new Error('钱包节点读取的金库运行代码与本地固定产物不一致');
  }
  if (typeof roles !== 'string') throw new Error('钱包节点未能核实金库角色');
  const [state] = vault.decodeFunctionResult('getVaultState', roles);
  if (!sameAddress(state.owner, pin.owner) || sameAddress(state.owner, target) || sameAddress(state.owner, state.operator)) {
    throw new Error('钱包节点读取的冷钱包 Owner 与本机身份不一致');
  }
  if (intent.action === 'acceptOwnership' && (!sameAddress(state.pendingOwner, pendingOwner) || sameAddress(state.pendingOwner, state.operator) || sameAddress(state.pendingOwner, target))) {
    throw new Error('钱包节点未能核实待接收的新 Owner');
  }
  if (positive && (legacy || !sameAddress(state.operator, pin.operator) || !isZeroEthAddress(state.pendingOwner))) {
    throw new Error('钱包节点未能核实当前 Operator 或所有权移交状态');
  }
  if (positive && state.paused && (intent.action === 'approveRelayer' || intent.action === 'depositUsdc')) throw new Error('钱包节点显示金库已锁定');
  if (intent.action === 'approveRelayer' && positive && (typeof allowance !== 'string' || transfer.decodeFunctionResult('allowance', allowance)[0] !== BigInt(intent.expectedAllowanceRaw))) {
    throw new Error('钱包节点读取的当前额度与已确认值不同，请刷新后重新预览');
  }
}
