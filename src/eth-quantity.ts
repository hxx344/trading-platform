/** JSON-RPC 的数量（`0x` 加不带前导零的十六进制）；不是这种写法就抛出。 */
export function quantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) throw new TypeError('不是 JSON-RPC 数量');
  return BigInt(value);
}

export const toQuantity = (value: bigint | number): string => {
  const big = BigInt(value);
  if (big < 0n) throw new RangeError('数量不能为负');
  return '0x' + big.toString(16);
};
