// Apyx 金库表单、profile.json 解析、通用 Owner Calldata 请求、Safe Transaction Builder JSON 与浏览器复制/下载共用工具（纯 TS，无 JSX，可供单元测试直接导入）。
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { normalizedApyxAddress } from './apyx-address.ts';

export const ZERO_ETH_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000';
export const EMPTY_BYTECODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
export const UINT256_MAX = (1n << 256n) - 1n;

export const isEthAddress = (raw: string): boolean => normalizedApyxAddress(raw) !== null;
export const isZeroEthAddress = (addr: string | null | undefined): boolean =>
  typeof addr === 'string' && addr.trim().toLowerCase() === ZERO_ETH_ADDRESS;
export const isNonZeroEthAddress = (raw: string): boolean => isEthAddress(raw) && !isZeroEthAddress(raw);
export const isValidExpectedCodeHashInput = (raw: string): boolean => {
  const lower = raw.trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(lower) && lower !== ZERO_BYTES32 && lower !== EMPTY_BYTECODE_HASH;
};

/** 精确十进制转 BigInt 定点字符串（避免浮点精度误差）。 */
export function parseDecimalToScaledString(
  raw: string,
  decimals: number,
  label: string,
  bounds?: { minRaw?: bigint; maxRaw?: bigint },
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label} 不能为空` };
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return { ok: false, error: `${label} 须为非负十进制数字` };
  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (fracPart.length > decimals) return { ok: false, error: `${label} 小数位不能超过 ${decimals} 位` };
  const scaled = BigInt(wholePart!) * (10n ** BigInt(decimals)) + BigInt(fracPart.padEnd(decimals, '0') || '0');
  if (bounds?.minRaw !== undefined && scaled < bounds.minRaw) return { ok: false, error: `${label} 低于允许下限` };
  const effectiveMax = bounds?.maxRaw !== undefined && bounds.maxRaw < UINT256_MAX ? bounds.maxRaw : UINT256_MAX;
  if (scaled > effectiveMax) return { ok: false, error: `${label} 超过允许上限` };
  return { ok: true, value: scaled.toString() };
}

const SENSITIVE_KEY_TOKENS = [
  'privatekey', 'private_key', 'private-key',
  'privkey', 'priv_key', 'priv-key',
  'secretkey', 'secret_key', 'secret-key',
  'mnemonic',
  'seedphrase', 'seed_phrase', 'seed-phrase',
  'ciphertext',
] as const;

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function containsSensitiveKey(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  if (depth > 16) return true;
  if (Array.isArray(value)) return value.some(item => containsSensitiveKey(item, depth + 1));
  const record = value as Record<string, unknown>;
  for (const k of Object.getOwnPropertyNames(record)) {
    const lk = k.toLowerCase();
    if (FORBIDDEN_PROTO_KEYS.has(lk) || SENSITIVE_KEY_TOKENS.some(token => lk.includes(token))) return true;
    if (containsSensitiveKey(record[k], depth + 1)) return true;
  }
  return false;
}

export function parseVaultProfileEnvelope(
  raw: string,
  expectedContractType: 'CowSignerVault' | 'MorphoLoopVault',
): { ok: true; obj: Record<string, unknown>; vaultAddress: string; expectedCodeHash: string } | { ok: false; error: string } {
  if (raw.length > 64 * 1024) return { ok: false, error: 'profile.json 内容过大（上限 64 KB）' };
  const text = raw.trim();
  if (!text) return { ok: false, error: '请先粘贴或选择 profile.json 内容' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, error: 'profile.json 不是合法的 JSON 格式' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'profile.json 根节点须为 JSON 对象' };
  if (containsSensitiveKey(parsed)) return { ok: false, error: '安全拦截：profile.json 不得包含私钥、助记词、Keystore 密文或超深嵌套结构' };
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return { ok: false, error: '不支持的 profile.json schemaVersion（当前仅支持 1）' };
  if (obj.contractType !== expectedContractType) return { ok: false, error: `profile.json 的 contractType 须为 ${expectedContractType}` };
  if (obj.chainId !== 1) return { ok: false, error: 'profile.json 的 chainId 须为 1（以太坊主网）' };
  const vaultAddress = typeof obj.vaultAddress === 'string' ? obj.vaultAddress.trim() : '';
  if (!isNonZeroEthAddress(vaultAddress)) return { ok: false, error: 'profile.json 缺少有效的非零 vaultAddress' };
  const expectedCodeHash = typeof obj.expectedCodeHash === 'string' ? obj.expectedCodeHash.trim().toLowerCase() : '';
  if (!isValidExpectedCodeHashInput(expectedCodeHash)) return { ok: false, error: 'profile.json 缺少有效的 expectedCodeHash（不能为零哈希或空字节码哈希）' };
  return { ok: true, obj, vaultAddress, expectedCodeHash };
}

export function parseVaultProfileRoles(
  obj: Record<string, unknown>,
  vaultAddress: string,
): { ok: true; owner?: string; operator?: string } | { ok: false; error: string } {
  let owner: string | undefined;
  if (obj.owner !== undefined && obj.owner !== null && obj.owner !== '') {
    if (typeof obj.owner !== 'string' || !isNonZeroEthAddress(obj.owner)) return { ok: false, error: 'profile.json 中的 owner 地址格式无效或为零地址' };
    if (obj.owner.trim().toLowerCase() === vaultAddress.toLowerCase()) return { ok: false, error: 'profile.json 中的 owner 不能等于 vaultAddress' };
    owner = obj.owner.trim();
  }
  let operator: string | undefined;
  if (obj.operator !== undefined && obj.operator !== null && obj.operator !== '') {
    if (typeof obj.operator !== 'string' || !isEthAddress(obj.operator)) return { ok: false, error: 'profile.json 中的 operator 地址格式无效' };
    const cleanOp = obj.operator.trim();
    if (cleanOp.toLowerCase() === vaultAddress.toLowerCase()) return { ok: false, error: 'profile.json 中的 operator 不能等于 vaultAddress' };
    if (owner && !isZeroEthAddress(cleanOp) && cleanOp.toLowerCase() === owner.toLowerCase()) {
      return { ok: false, error: 'profile.json 中的 operator 与 owner 不能相同（违反冷热分权）' };
    }
    operator = cleanOp;
  }
  return { ok: true, ...(owner ? { owner } : {}), ...(operator ? { operator } : {}) };
}

export function buildVaultQuickDepositRequest<A extends 'depositUsdc' | 'depositApxUsd'>(input: {
  vaultAddress: string; vaultMissingError: string; action: A; amount: string; decimals: number; label: string; maxTokens: number;
}): { ok: true; body: { action: A; vaultAddress: string; amount: string } } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(input.vaultAddress)) return { ok: false, error: input.vaultMissingError };
  const amt = parseDecimalToScaledString(input.amount, input.decimals, input.label, {
    minRaw: 1n,
    maxRaw: BigInt(input.maxTokens) * 10n ** BigInt(input.decimals),
  });
  if (!amt.ok) return amt;
  return { ok: true, body: { action: input.action, vaultAddress: input.vaultAddress.trim(), amount: input.amount.trim() } };
}

export type SharedQuickWithdrawAsset = 'USDC' | 'apxUSD' | 'apyUSD' | 'ETH';
export type SharedQuickWithdrawIntent =
  | { action: 'withdrawETH'; vaultAddress: string; to: string; amountWei: string }
  | { action: 'rescueERC20'; vaultAddress: string; tokenAddress: string; to: string }
  | { action: 'withdrawToken'; vaultAddress: string; tokenAddress: string; to: string; amountRaw: string };

export function buildVaultQuickWithdrawRequest(input: {
  vaultAddress: string; vaultMissingError: string; asset: SharedQuickWithdrawAsset;
  withdrawAll: boolean; amount: string; to: string; vaultEthWei?: string | null;
}): { ok: true; body: SharedQuickWithdrawIntent } | { ok: false; error: string } {
  if (!isNonZeroEthAddress(input.vaultAddress)) return { ok: false, error: input.vaultMissingError };
  if (!isNonZeroEthAddress(input.to)) return { ok: false, error: '接收地址须为有效的非零以太坊地址' };
  const vaultAddress = input.vaultAddress.trim();
  const to = input.to.trim();

  if (input.asset === 'ETH') {
    if (input.withdrawAll) {
      const wei = input.vaultEthWei && /^\d+$/.test(input.vaultEthWei) ? BigInt(input.vaultEthWei) : 0n;
      if (wei <= 0n) return { ok: false, error: '金库当前没有滞留的 ETH 可提取' };
      if (wei > UINT256_MAX) return { ok: false, error: '金库 ETH 余额超过 uint256 上限' };
      return { ok: true, body: { action: 'withdrawETH', vaultAddress, to, amountWei: wei.toString() } };
    }
    const amt = parseDecimalToScaledString(input.amount, 18, '提取 ETH 数量', { minRaw: 1n });
    return amt.ok ? { ok: true, body: { action: 'withdrawETH', vaultAddress, to, amountWei: amt.value } } : amt;
  }

  const tokenAddress = input.asset === 'USDC' ? APYX_CONTRACTS.usdc : input.asset === 'apxUSD' ? APYX_CONTRACTS.apxUsd : APYX_CONTRACTS.apyUsd;
  if (input.withdrawAll) return { ok: true, body: { action: 'rescueERC20', vaultAddress, tokenAddress, to } };
  const decimals = input.asset === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd;
  const amt = parseDecimalToScaledString(input.amount, decimals, `提取 ${input.asset} 数量`, { minRaw: 1n });
  return amt.ok ? { ok: true, body: { action: 'withdrawToken', vaultAddress, tokenAddress, to, amountRaw: amt.value } } : amt;
}

export type CommonOwnerActionId = 'setOperator' | 'transferOwnership' | 'withdrawToken' | 'rescueERC20' | 'withdrawETH';
export type CommonOwnerActionIntent =
  | { action: 'setOperator'; vaultAddress: string; newOperator: string }
  | { action: 'transferOwnership'; vaultAddress: string; newOwner: string }
  | { action: 'withdrawToken'; vaultAddress: string; tokenAddress: string; to: string; amountRaw: string }
  | { action: 'rescueERC20'; vaultAddress: string; tokenAddress: string; to: string }
  | { action: 'withdrawETH'; vaultAddress: string; to: string; amountWei: string };

export function buildCommonVaultOwnerActionRequest(
  action: CommonOwnerActionId,
  vaultAddress: string,
  draft: { newOperator: string; newOwner: string; tokenAddress: string; to: string; amountRaw: string; amountWei: string },
  copy: { operatorHint: string; vaultName: string; amountRawError: string; amountWeiError: string },
): { ok: true; body: CommonOwnerActionIntent } | { ok: false; error: string } {
  switch (action) {
    case 'setOperator': {
      if (!isEthAddress(draft.newOperator)) return { ok: false, error: `新 Operator 地址格式无效（${copy.operatorHint}）` };
      if (draft.newOperator.trim().toLowerCase() === vaultAddress.toLowerCase()) return { ok: false, error: `newOperator 不能等于${copy.vaultName}` };
      return { ok: true, body: { action, vaultAddress, newOperator: draft.newOperator.trim() } };
    }
    case 'transferOwnership': {
      if (!isNonZeroEthAddress(draft.newOwner)) return { ok: false, error: '新冷钱包 Owner 地址须为有效的非零以太坊地址' };
      if (draft.newOwner.trim().toLowerCase() === vaultAddress.toLowerCase()) return { ok: false, error: `newOwner 不能等于${copy.vaultName}` };
      return { ok: true, body: { action, vaultAddress, newOwner: draft.newOwner.trim() } };
    }
    case 'withdrawToken':
    case 'rescueERC20': {
      if (!isNonZeroEthAddress(draft.tokenAddress)) return { ok: false, error: '代币合约地址须为有效的非零以太坊地址' };
      if (!isNonZeroEthAddress(draft.to)) return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      if (action === 'rescueERC20') return { ok: true, body: { action, vaultAddress, tokenAddress: draft.tokenAddress.trim(), to: draft.to.trim() } };
      const raw = draft.amountRaw.trim();
      if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n || BigInt(raw) > UINT256_MAX) return { ok: false, error: copy.amountRawError };
      return { ok: true, body: { action, vaultAddress, tokenAddress: draft.tokenAddress.trim(), to: draft.to.trim(), amountRaw: raw } };
    }
    case 'withdrawETH': {
      if (!isNonZeroEthAddress(draft.to)) return { ok: false, error: '接收地址 to 须为有效的非零以太坊地址' };
      const wei = draft.amountWei.trim();
      if (!/^\d+$/.test(wei) || BigInt(wei) <= 0n || BigInt(wei) > UINT256_MAX) return { ok: false, error: copy.amountWeiError };
      return { ok: true, body: { action, vaultAddress, to: draft.to.trim(), amountWei: wei } };
    }
  }
}

export interface SafeCalldataReplyLike {
  action: string; to: string | null; value: string; data: string; method: string; description: string;
}

export function formatVaultCalldataPayloadJson(
  reply: Pick<SafeCalldataReplyLike, 'to' | 'value' | 'data' | 'description'>,
): string {
  return JSON.stringify({ to: reply.to, value: reply.value, data: reply.data, summary: reply.description }, null, 2);
}

/** 生成标准 Safe Transaction Builder v1.0 JSON（零业务合约名泄露）。 */
export function buildVaultSafeTxBuilderJson(
  reply: SafeCalldataReplyLike,
  options: { createdAt?: number; missingToError: string; neutralizeAction?: (action: string) => string },
): { ok: true; filename: string; json: string } | { ok: false; error: string } {
  if (!reply.to) return { ok: false, error: options.missingToError };
  const neutralAction = options.neutralizeAction ? options.neutralizeAction(reply.action) : reply.action;
  const neutralMethod = reply.method.replace(/^[a-zA-Z0-9_]+\.transfer\(/, 'ERC20.transfer(');
  const safeSlug = neutralAction.replace(/[^a-zA-Z0-9_-]/g, '-');
  const payload = {
    version: '1.0',
    chainId: '1',
    createdAt: options.createdAt ?? Date.now(),
    meta: {
      name: `Vault · ${neutralAction}`,
      description: `Contract call ${neutralAction} (${neutralMethod}) to ${reply.to}`,
      txBuilderVersion: '1.16.5',
    },
    transactions: [{ to: reply.to, value: reply.value, data: reply.data, contractMethod: null, contractInputsValues: null }],
  };
  return { ok: true, filename: `vault-${safeSlug}-safe.json`, json: JSON.stringify(payload, null, 2) };
}
