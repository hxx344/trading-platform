// Ethereum-style signing for ASTER v3 and Hyperliquid: keccak-256, secp256k1 with RFC 6979 nonces and the EIP-712
// envelopes. Written without dependencies so the service runs from a bare checkout; `test/contract.test.ts` and
// `test/dex-hyperliquid.test.ts` check every function against ethers and the Hyperliquid SDK. The arithmetic is not
// constant-time; the service signs only on its own host.
import { createHmac, ECDH } from 'node:crypto';

// 24 个 Keccak-f[1600] 轮常数的低/高 32 位拆分，消除 BigInt 循环分配。
const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const RC_LO = Uint32Array.from(ROUND_CONSTANTS, c => Number(c & 0xffffffffn));
const RC_HI = Uint32Array.from(ROUND_CONSTANTS, c => Number((c >> 32n) & 0xffffffffn));
/** Rho rotation of lane x + 5y. */
const ROTATIONS = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const PI_TARGET = new Int32Array(25);
for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) PI_TARGET[x + 5 * y] = (y + 5 * ((2 * x + 3 * y) % 5)) * 2;
const RATE = 136;
const KECCAK_STATE = new Uint32Array(50);
const KECCAK_COL_LO = new Uint32Array(5);
const KECCAK_COL_HI = new Uint32Array(5);
const KECCAK_MOVED = new Uint32Array(50);

function permute(state: Uint32Array): void {
  const colLo = KECCAK_COL_LO, colHi = KECCAK_COL_HI, moved = KECCAK_MOVED;
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      const i = x * 2;
      colLo[x] = state[i]! ^ state[i + 10]! ^ state[i + 20]! ^ state[i + 30]! ^ state[i + 40]!;
      colHi[x] = state[i + 1]! ^ state[i + 11]! ^ state[i + 21]! ^ state[i + 31]! ^ state[i + 41]!;
    }
    for (let x = 0; x < 5; x++) {
      const x1 = (x + 1) % 5, x4 = (x + 4) % 5;
      const rLo = (colLo[x1]! << 1) | (colHi[x1]! >>> 31);
      const rHi = (colHi[x1]! << 1) | (colLo[x1]! >>> 31);
      const mixLo = colLo[x4]! ^ rLo, mixHi = colHi[x4]! ^ rHi;
      for (let y = 0; y < 50; y += 10) {
        const idx = x * 2 + y;
        state[idx] ^= mixLo;
        state[idx + 1] ^= mixHi;
      }
    }
    for (let i = 0; i < 25; i++) {
      const lo = state[i * 2]!, hi = state[i * 2 + 1]!, rot = ROTATIONS[i]!, dst = PI_TARGET[i]!;
      if (rot === 0) {
        moved[dst] = lo;
        moved[dst + 1] = hi;
      } else if (rot < 32) {
        moved[dst] = (lo << rot) | (hi >>> (32 - rot));
        moved[dst + 1] = (hi << rot) | (lo >>> (32 - rot));
      } else if (rot === 32) {
        moved[dst] = hi;
        moved[dst + 1] = lo;
      } else {
        const s = rot - 32;
        moved[dst] = (hi << s) | (lo >>> (32 - s));
        moved[dst + 1] = (lo << s) | (hi >>> (32 - s));
      }
    }
    for (let y = 0; y < 50; y += 10) {
      for (let x = 0; x < 5; x++) {
        const i = y + x * 2, i1 = y + ((x + 1) % 5) * 2, i2 = y + ((x + 2) % 5) * 2;
        state[i] = moved[i]! ^ (~moved[i1]! & moved[i2]!);
        state[i + 1] = moved[i + 1]! ^ (~moved[i1 + 1]! & moved[i2 + 1]!);
      }
    }
    state[0] ^= RC_LO[round]!;
    state[1] ^= RC_HI[round]!;
  }
}

export function keccak256(input: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.ceil((input.length + 1) / RATE) * RATE);
  padded.set(input);
  padded[input.length] = padded[input.length]! | 0x01;
  padded[padded.length - 1] = padded[padded.length - 1]! | 0x80;
  const state = KECCAK_STATE;
  state.fill(0);
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let offset = 0; offset < padded.length; offset += RATE) {
    for (let lane = 0; lane < RATE / 8; lane++) {
      const idx = lane * 2;
      state[idx] ^= view.getUint32(offset + lane * 8, true);
      state[idx + 1] ^= view.getUint32(offset + lane * 8 + 4, true);
    }
    permute(state);
  }
  const out = new Uint8Array(32), result = new DataView(out.buffer);
  for (let lane = 0; lane < 4; lane++) {
    result.setUint32(lane * 8, state[lane * 2]!, true);
    result.setUint32(lane * 8 + 4, state[lane * 2 + 1]!, true);
  }
  return out;
}

const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const Gx = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const Gy = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
type JPoint = [bigint, bigint, bigint]; // (X, Y, Z)，无穷远点约定 Z = 0n

const mod = (value: bigint, modulus: bigint): bigint => { const rest = value % modulus; return rest < 0n ? rest + modulus : rest; };
function inverse(value: bigint, modulus: bigint): bigint {
  let low = mod(value, modulus), high = modulus, lowCoefficient = 1n, highCoefficient = 0n;
  if (low === 0n) throw new RangeError('no inverse');
  while (low > 1n) {
    const quotient = high / low;
    [low, high] = [high - quotient * low, low];
    [lowCoefficient, highCoefficient] = [highCoefficient - quotient * lowCoefficient, lowCoefficient];
  }
  return mod(lowCoefficient, modulus);
}

/** secp256k1 (a = 0) Jacobian 点倍。 */
function doubleJ(X: bigint, Y: bigint, Z: bigint): JPoint {
  if (Z === 0n || Y === 0n) return [0n, 1n, 0n];
  const A = mod(X * X, P);
  const B = mod(Y * Y, P);
  const C = mod(B * B, P);
  const D = mod(2n * (mod((X + B) * (X + B), P) - A - C), P);
  const E = mod(3n * A, P);
  const F = mod(E * E, P);
  const X3 = mod(F - 2n * D, P);
  const Y3 = mod(E * (D - X3) - 8n * C, P);
  const Z3 = mod(2n * Y * Z, P);
  return [X3, Y3, Z3];
}

/** secp256k1 Jacobian 点加仿射点（假定 Q = (x2, y2) 非无穷远点）。 */
function addMixed(X1: bigint, Y1: bigint, Z1: bigint, x2: bigint, y2: bigint): JPoint {
  if (Z1 === 0n) return [x2, y2, 1n];
  const Z1Z1 = mod(Z1 * Z1, P);
  const U2 = mod(x2 * Z1Z1, P);
  const S2 = mod(y2 * Z1 * Z1Z1, P);
  const H = mod(U2 - X1, P);
  const R = mod(S2 - Y1, P);
  if (H === 0n) return R === 0n ? doubleJ(X1, Y1, Z1) : [0n, 1n, 0n];
  const HH = mod(H * H, P);
  const HHH = mod(H * HH, P);
  const U1HH = mod(X1 * HH, P);
  const X3 = mod(R * R - HHH - 2n * U1HH, P);
  const Y3 = mod(R * (U1HH - X3) - Y1 * HHH, P);
  const Z3 = mod(Z1 * H, P);
  return [X3, Y3, Z3];
}

function toAffine(X: bigint, Y: bigint, Z: bigint): [bigint, bigint] | null {
  if (Z === 0n) return null;
  const zInv = inverse(Z, P);
  const zInv2 = mod(zInv * zInv, P);
  return [mod(X * zInv2, P), mod(Y * zInv2 * zInv, P)];
}

// 8-bit 固定窗口基点 G 预计算表：32 个字节位 × 255 个非零倍点 = 8,160 个仿射点，使用 Montgomery 批量求逆一次构建。
const WINDOW_COUNT = 32;
const WINDOW_ENTRIES = 255;
let gTable: bigint[] | null = null;

function buildGTable(): bigint[] {
  const total = WINDOW_COUNT * WINDOW_ENTRIES;
  const xs = new Array<bigint>(total);
  const ys = new Array<bigint>(total);
  const zs = new Array<bigint>(total);
  const prefix = new Array<bigint>(total);
  let baseX = Gx, baseY = Gy;
  let idx = 0;
  for (let w = 0; w < WINDOW_COUNT; w++) {
    let curX = baseX, curY = baseY, curZ = 1n;
    xs[idx] = curX; ys[idx] = curY; zs[idx] = 1n;
    idx++;
    for (let d = 2; d <= WINDOW_ENTRIES; d++) {
      [curX, curY, curZ] = addMixed(curX, curY, curZ, baseX, baseY);
      xs[idx] = curX; ys[idx] = curY; zs[idx] = curZ;
      idx++;
    }
    if (w + 1 < WINDOW_COUNT) {
      const [nextX, nextY, nextZ] = addMixed(curX, curY, curZ, baseX, baseY);
      [baseX, baseY] = toAffine(nextX, nextY, nextZ)!;
    }
  }
  prefix[0] = zs[0]!;
  for (let i = 1; i < total; i++) prefix[i] = mod(prefix[i - 1]! * zs[i]!, P);
  let invAll = inverse(prefix[total - 1]!, P);
  const table = new Array<bigint>(total * 2);
  for (let i = total - 1; i > 0; i--) {
    const zInv = mod(invAll * prefix[i - 1]!, P);
    invAll = mod(invAll * zs[i]!, P);
    const zInv2 = mod(zInv * zInv, P);
    table[i * 2] = mod(xs[i]! * zInv2, P);
    table[i * 2 + 1] = mod(ys[i]! * zInv2 * zInv, P);
  }
  const zInv2_0 = mod(invAll * invAll, P);
  table[0] = mod(xs[0]! * zInv2_0, P);
  table[1] = mod(ys[0]! * zInv2_0 * invAll, P);
  return table;
}

function getGTable(): bigint[] {
  return (gTable ??= buildGTable());
}

/** 预热 secp256k1 固定基点表（幂等，首次建表约数十毫秒，之后签名可省去冷启动开销）。 */
export function warmSecp256k1(): void {
  getGTable();
}

function multiplyG(scalar: bigint): [bigint, bigint] {
  const table = getGTable();
  let X = 0n, Y = 1n, Z = 0n;
  for (let w = 0, rest = scalar; rest > 0n; w++, rest >>= 8n) {
    const byte = Number(rest & 0xffn);
    if (byte === 0) continue;
    const offset = (w * WINDOW_ENTRIES + (byte - 1)) * 2;
    [X, Y, Z] = addMixed(X, Y, Z, table[offset]!, table[offset + 1]!);
  }
  const affine = toAffine(X, Y, Z);
  if (!affine) throw new RangeError('标量无效');
  return affine;
}

const toBytes = (value: bigint, length = 32): Uint8Array => Uint8Array.from(Buffer.from(value.toString(16).padStart(length * 2, '0'), 'hex'));
const toBigInt = (bytes: Uint8Array): bigint => bytes.length ? BigInt('0x' + Buffer.from(bytes).toString('hex')) : 0n;
const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(Buffer.concat(parts));
const hex = (bytes: Uint8Array): string => '0x' + Buffer.from(bytes).toString('hex');

function privateScalar(privateKey: string): bigint {
  if (typeof privateKey !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) throw new TypeError('私钥格式无效');
  const scalar = BigInt('0x' + privateKey.replace(/^0x/, ''));
  if (scalar === 0n || scalar >= N) throw new TypeError('私钥超出范围');
  return scalar;
}

/** Lower-case address of a private key. */
export function addressOf(privateKey: string): string {
  const [x, y] = multiplyG(privateScalar(privateKey));
  return hex(keccak256(concat(toBytes(x), toBytes(y))).subarray(12));
}

/** 从以太坊交易的低 s 签名恢复实际发送者，所有输入均为公开数据。 */
export function recoverDigestAddress(digest: Uint8Array, yParity: bigint, r: bigint, s: bigint): string {
  if (digest.length !== 32 || (yParity !== 0n && yParity !== 1n) || r <= 0n || r >= N || s <= 0n || s > N / 2n) {
    throw new RangeError('交易签名或摘要无效');
  }
  const compressed = (yParity === 0n ? '02' : '03') + r.toString(16).padStart(64, '0');
  const uncompressed = ECDH.convertKey(compressed, 'secp256k1', 'hex', 'hex', 'uncompressed').toString();
  const ry = BigInt('0x' + uncompressed.slice(66));
  // Q = (s/r)·R + (-digest/r)·G，R 的 x 为 r，y 的奇偶由交易签名给出。
  const inverseR = inverse(r, N);
  const scaleR = mod(s * inverseR, N);
  const scaleG = mod(-toBigInt(digest) * inverseR, N);
  let point: JPoint = [0n, 1n, 0n];
  for (let bit = 1n << 255n; bit > 0n; bit >>= 1n) {
    point = doubleJ(...point);
    if (scaleR & bit) point = addMixed(...point, r, ry);
    if (scaleG & bit) point = addMixed(...point, Gx, Gy);
  }
  const key = toAffine(...point);
  if (!key) throw new RangeError('交易签名未恢复出有效公钥');
  return hex(keccak256(concat(toBytes(key[0]), toBytes(key[1]))).subarray(12));
}

/** RFC 6979 deterministic nonce for a 32-byte digest, HMAC-SHA256. */
function deterministicNonce(digest: Uint8Array, scalar: bigint): bigint {
  const hmac = (key: Uint8Array, ...data: Uint8Array[]): Uint8Array => { const mac = createHmac('sha256', key); for (const part of data) mac.update(part); return Uint8Array.from(mac.digest()); };
  const secret = toBytes(scalar), reduced = toBytes(mod(toBigInt(digest), N));
  let v: Uint8Array = new Uint8Array(32).fill(1), k: Uint8Array = new Uint8Array(32);
  k = hmac(k, v, Uint8Array.of(0), secret, reduced);
  v = hmac(k, v);
  k = hmac(k, v, Uint8Array.of(1), secret, reduced);
  v = hmac(k, v);
  for (;;) {
    v = hmac(k, v);
    const candidate = toBigInt(v);
    if (candidate > 0n && candidate < N) return candidate;
    k = hmac(k, v, Uint8Array.of(0));
    v = hmac(k, v);
  }
}

/** 65-byte r || s || v signature (v = 27/28, low s) over a 32-byte digest. */
export function signDigest(digest: Uint8Array, privateKey: string): string {
  if (digest.length !== 32) throw new TypeError('摘要必须为 32 字节');
  const scalar = privateScalar(privateKey), nonce = deterministicNonce(digest, scalar);
  const [x, y] = multiplyG(nonce);
  const r = mod(x, N);
  let s = mod(inverse(nonce, N) * (toBigInt(digest) + r * scalar), N);
  if (r === 0n || s === 0n) throw new RangeError('签名失败');
  let recovery = Number(y & 1n) | (x >= N ? 2 : 0);
  if (s > N / 2n) { s = N - s; recovery ^= 1; }
  return hex(concat(toBytes(r), toBytes(s), Uint8Array.of(27 + recovery)));
}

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
