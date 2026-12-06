import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, bytesOf, encodeSignedTransaction, hexOf, isAddress, quantity } from '../mev/codec.ts';
import { ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import { VAULT_CREATION_CODE } from './vault-artifact.ts';
import { encodeVaultDeploymentData } from './vault-deploy.ts';
import { MAX_VAULT_DEPLOY_FEE_WEI, MAX_VAULT_DEPLOY_GAS_LIMIT } from './wallet.ts';

const HASH = /^0x[0-9a-fA-F]{64}$/;
const VAULT_INPUT_LENGTH = VAULT_CREATION_CODE.length + 11 * 64; // Owner、Operator、9 个静态 guard 参数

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
  if (!input.startsWith(VAULT_CREATION_CODE)) return null;
  const args = new AbiReader('0x' + input.slice(VAULT_CREATION_CODE.length));
  const owner = args.address(0);
  const operator = args.address(32);
  if (operator === '0x' + '0'.repeat(40)) return null;
  const encoded = encodeVaultDeploymentData(owner, operator, {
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
  return encoded === input ? operator : null;
}

/**
 * expectedHash 来自 v0.196.0 本地部署记录。该版签名白名单把实际签名人写入构造参数的 Operator。
 * RPC 公开字段须逐字节重建这笔已签交易。待打包交易同样可以恢复身份，结算另查最终回执。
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
    if (typeof tx.input !== 'string' || tx.input.length !== VAULT_INPUT_LENGTH || !tx.input.startsWith('0x')) return null;
    const input = tx.input.toLowerCase();
    const sender = deploymentOperator(input);
    if (sender !== tx.from.toLowerCase()) return null;

    const nonce = uint256Quantity(tx.nonce);
    const gasLimit = uint256Quantity(tx.gas);
    const maxFeePerGas = uint256Quantity(tx.maxFeePerGas);
    const maxPriorityFeePerGas = uint256Quantity(tx.maxPriorityFeePerGas);
    if (nonce > BigInt(Number.MAX_SAFE_INTEGER) || gasLimit === 0n || gasLimit > MAX_VAULT_DEPLOY_GAS_LIMIT) return null;
    if (maxFeePerGas === 0n || maxPriorityFeePerGas > maxFeePerGas || gasLimit * maxFeePerGas > MAX_VAULT_DEPLOY_FEE_WEI) return null;

    const yParity = uint256Quantity(tx.yParity === undefined ? tx.v : tx.yParity);
    if (tx.v !== undefined && uint256Quantity(tx.v) !== yParity) return null;
    const raw = encodeSignedTransaction({
      chainId: ETH_MAINNET_CHAIN_ID, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit, to: null, value: 0n, data: input,
    }, yParity, signatureScalar(tx.r), signatureScalar(tx.s));
    if (hexOf(keccak256(raw)) !== hash) return null;
    return { sender, nonce: Number(nonce), intentHash: hexOf(keccak256(bytesOf(input))) };
  } catch {
    return null;
  }
}
