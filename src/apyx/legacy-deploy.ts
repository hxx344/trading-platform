import { keccak256, recoverDigestAddress } from '../aster/eip712.ts';
import { AbiReader, encodeSignedTransaction, hexOf, isAddress, quantity, unsignedTransaction } from '../mev/codec.ts';
import { ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import { LEGACY_VAULT_CREATION_CODE } from './legacy-vault-deploy.ts';
import { VAULT_CREATION_CODE } from './vault-artifact.ts';
import { encodeVaultConstructorArgs, vaultDeploymentDigest } from './vault-deploy.ts';
import { MAX_VAULT_DEPLOY_FEE_WEI, MAX_VAULT_DEPLOY_GAS_LIMIT } from './wallet.ts';

const HASH = /^0x[0-9a-fA-F]{64}$/;
const CONSTRUCTOR_HEX_LENGTH = 11 * 64; // Owner、Operator、9 个静态 guard 参数
const INPUT_LENGTHS = [VAULT_CREATION_CODE.length, LEGACY_VAULT_CREATION_CODE.length].map(n => n + CONSTRUCTOR_HEX_LENGTH);

function uint256Quantity(value: unknown): bigint {
  if (typeof value !== 'string' || value.length > 66) throw new RangeError('无效的 uint256 数量');
  return quantity(value);
}

function signatureScalar(value: unknown): bigint {
  // 节点可将 r/s 表示为整 32 字节的 DATA，也可表示为无前导零的 QUANTITY。
  if (typeof value === 'string' && value.length === 66 && HASH.test(value)) return BigInt(value);
  return uint256Quantity(value);
}

function deploymentOperator(input: string): string | null {
  const creation = input.slice(0, -CONSTRUCTOR_HEX_LENGTH);
  if (creation !== VAULT_CREATION_CODE && creation !== LEGACY_VAULT_CREATION_CODE) return null;
  const constructorData = '0x' + input.slice(-CONSTRUCTOR_HEX_LENGTH);
  const args = new AbiReader(constructorData);
  const owner = args.address(0);
  const operator = args.address(32);
  if (operator === '0x' + '0'.repeat(40)) return null;
  const encoded = encodeVaultConstructorArgs(owner, operator, {
    minOracleCr: args.uint(2 * 32),
    maxOracleCr: args.uint(3 * 32),
    maxOracleStaleSec: Number(args.uint(4 * 32)),
    ownerMaxBuyPrice: args.uint(5 * 32),
    minBuyDiscountBps: Number(args.uint(6 * 32)),
    maxOrderDuration: Number(args.uint(7 * 32)),
    allowSellOrders: args.uint(8 * 32) === 1n,
    ownerMinSellPrice: args.uint(9 * 32),
    minSellCrRatioBps: Number(args.uint(10 * 32)),
  });
  return encoded === constructorData ? operator : null;
}

/**
 * 旧记录可能只剩本机保存的原签名哈希。按原版本的创建数据核对交易，恢复签名人并核对构造 Operator。
 * 待打包交易同样可以恢复身份，结算另查最终回执。
 */
export function readLegacyDeployIdentity(value: unknown, expectedHash: string): { sender: string; nonce: number; intentHash: string } | null {
  if (typeof expectedHash !== 'string' || expectedHash.length !== 66 || !HASH.test(expectedHash)) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const tx = value as Record<string, unknown>;
  const hash = expectedHash.toLowerCase();
  try {
    if (typeof tx.hash !== 'string' || tx.hash.length !== 66 || !HASH.test(tx.hash) || tx.hash.toLowerCase() !== hash) return null;
    if (tx.type !== '0x2' || tx.chainId !== '0x1' || tx.to !== null || tx.value !== '0x0') return null;
    if (!Array.isArray(tx.accessList) || tx.accessList.length !== 0 || !isAddress(tx.from)) return null;
    if (typeof tx.input !== 'string' || !INPUT_LENGTHS.includes(tx.input.length) || !tx.input.startsWith('0x')) return null;
    const input = tx.input.toLowerCase();
    const operator = deploymentOperator(input);
    if (operator !== tx.from.toLowerCase()) return null;

    const nonce = uint256Quantity(tx.nonce);
    const gasLimit = uint256Quantity(tx.gas);
    const maxFeePerGas = uint256Quantity(tx.maxFeePerGas);
    const maxPriorityFeePerGas = uint256Quantity(tx.maxPriorityFeePerGas);
    if (nonce > BigInt(Number.MAX_SAFE_INTEGER) || gasLimit === 0n || gasLimit > MAX_VAULT_DEPLOY_GAS_LIMIT) return null;
    if (maxFeePerGas === 0n || maxPriorityFeePerGas > maxFeePerGas || gasLimit * maxFeePerGas > MAX_VAULT_DEPLOY_FEE_WEI) return null;

    const yParity = uint256Quantity(tx.yParity === undefined ? tx.v : tx.yParity);
    if (tx.v !== undefined && uint256Quantity(tx.v) !== yParity) return null;
    const transaction = {
      chainId: ETH_MAINNET_CHAIN_ID, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to: null, value: 0n, data: input,
    };
    const r = signatureScalar(tx.r), s = signatureScalar(tx.s);
    const raw = encodeSignedTransaction(transaction, yParity, r, s);
    if (hexOf(keccak256(raw)) !== hash) return null;
    const sender = recoverDigestAddress(keccak256(unsignedTransaction(transaction)), yParity, r, s);
    if (sender !== operator) return null;
    return { sender, nonce: Number(nonce), intentHash: vaultDeploymentDigest(input) };
  } catch {
    return null;
  }
}
