// The ASTER v3 EIP-712 envelope and request encoding live in `src/live/aster-signing.ts`; the keccak-256 and secp256k1
// primitives in `src/core/secp256k1.ts`. Both are re-exported here for existing callers.
export { asterDigest, pythonUrlencode, signAsterMessage } from '../live/aster-signing.ts';
export { addressOf, keccak256, recoverDigestAddress, signDigest, warmSecp256k1 } from '../core/secp256k1.ts';
