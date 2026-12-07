// The ASTER v3 EIP-712 envelope and request encoding. The keccak-256 and secp256k1 primitives live in
// `src/core/secp256k1.ts` (connectors in `src/live/` use them directly) and are re-exported here for existing callers.
import { keccak256, signDigest } from '../core/secp256k1.ts';

export { addressOf, keccak256, recoverDigestAddress, signDigest, warmSecp256k1 } from '../core/secp256k1.ts';

const toBytes = (value: bigint, length = 32): Uint8Array => Uint8Array.from(Buffer.from(value.toString(16).padStart(length * 2, '0'), 'hex'));
const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(Buffer.concat(parts));
const text = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'utf8'));
const DOMAIN_TYPE = keccak256(text('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
const MESSAGE_TYPE = keccak256(text('Message(string msg)'));
/** ASTER v3 signing domain: AsterSignTransaction / "1" / chain 1666 / zero verifying contract. */
const ASTER_DOMAIN = keccak256(concat(DOMAIN_TYPE, keccak256(text('AsterSignTransaction')), keccak256(text('1')), toBytes(1666n), new Uint8Array(32)));

export function asterDigest(message: string): Uint8Array {
  return keccak256(concat(Uint8Array.of(0x19, 0x01), ASTER_DOMAIN, keccak256(concat(MESSAGE_TYPE, keccak256(text(message))))));
}
export const signAsterMessage = (message: string, privateKey: string): string => signDigest(asterDigest(message), privateKey);

/** Python's `urllib.parse.urlencode` (quote_plus): the exact string the old module signs and sends. */
export function pythonUrlencode(parameters: Record<string, string>): string {
  const quote = (value: string): string => {
    let out = '';
    for (const byte of Buffer.from(value, 'utf8')) {
      const char = String.fromCharCode(byte);
      out += /[A-Za-z0-9_.~-]/.test(char) ? char : char === ' ' ? '+' : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
    return out;
  };
  return Object.entries(parameters).map(([key, value]) => quote(key) + '=' + quote(value)).join('&');
}
