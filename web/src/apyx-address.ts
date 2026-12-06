import { getAddress } from 'ethers/address';

/** 先验证原始拼写（包括混合大小写的 EIP-55），再统一比较或送入 ABI。 */
export function normalizedApyxAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return null;
  try { return getAddress(raw).toLowerCase(); } catch { return null; }
}

export function sameApyxAddress(left: unknown, right: unknown): boolean {
  const a = normalizedApyxAddress(left);
  return a !== null && a === normalizedApyxAddress(right);
}
