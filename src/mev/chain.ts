// 以太坊主网（chainId 1）MEV 套利模块地址注册表与池型编码（docs/mev.md 第 2 节）。
// 核心工厂、Singleton 与零费闪贷地址来自各协议官方主网部署记录；实盘前用 scripts/mev-fork-check.ts 在主网 RPC 只读复验。
import { keccak256 } from '../aster/eip712.ts';
import { abiEncode, bytesOf, hexOf, lower, type Hex } from './codec.ts';

export const ETH_CHAIN_ID = 1n;
/** 以太坊主网 Pectra 激活的 EIP-2935 历史区块哈希系统合约。仅在给定最终块核对运行时代码后采用。 */
export const HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
export const HISTORY_RUNTIME = '0x3373fffffffffffffffffffffffffffffffffffffffe14604657602036036042575f35600143038111604257611fff81430311604257611fff9006545f5260205ff35b5f5ffd5b5f35611fff60014303065500';

export const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
export const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
export const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32: Hex = '0x' + '00'.repeat(32);

/** Multicall3，主网及主流 EVM 同址。 */
export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
/** 零费率外部闪电贷与 Singleton 协议主网地址。 */
export const MORPHO_BLUE = '0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb';
export const BALANCER_V2_VAULT = '0xba12222222228d8ba445958a75a0704d566bf2c8';
export const UNISWAP_V4_POOL_MANAGER = '0x000000000004444c5dc75cb358380d2e3de08a90';
export const UNISWAP_V4_STATE_VIEW = '0x7ffe42c4a5deea5b0fec41c94c136cf115597227';

/** 与 MevExecutor.sol V2 常量逐一对应。 */
export const KIND_V2 = 1;
export const KIND_V3 = 2;
export const KIND_V4 = 3;
export const KIND_CURVE_STABLE = 4;
export const KIND_CURVE_CRYPTO = 5;
export const KIND_BALANCER_V2 = 6;
export type PoolKind =
  | typeof KIND_V2
  | typeof KIND_V3
  | typeof KIND_V4
  | typeof KIND_CURVE_STABLE
  | typeof KIND_CURVE_CRYPTO
  | typeof KIND_BALANCER_V2;

export const FLASH_HOP0 = 0;
export const FLASH_MORPHO = 1;
export const FLASH_BALANCER = 2;
export type FlashSource = typeof FLASH_HOP0 | typeof FLASH_MORPHO | typeof FLASH_BALANCER;

export interface FactoryInfo {
  address: string;
  kind: typeof KIND_V2 | typeof KIND_V3 | typeof KIND_CURVE_STABLE | typeof KIND_CURVE_CRYPTO;
  label: string;
  /** V3 费率档（百万分比）；其他池型为空数组。 */
  tiers: readonly bigint[];
  /** V2 固定费率（万分比），部署时登记进执行合约；其他池型为 0。 */
  feeBps: number;
}

export interface ApprovedPoolInfo {
  address: string;
  kind: typeof KIND_CURVE_STABLE | typeof KIND_CURVE_CRYPTO;
  label: string;
  /** 经典池代币按索引排序列表（供发现与索引核对）。 */
  coins: readonly string[];
}

export interface V4TierSpec {
  fee: number;
  tickSpacing: number;
}

/** Uniswap v4 常见无 Hook 费率与 tickSpacing 组合（主网高频档位）。 */
export const V4_DEFAULT_TIERS: readonly V4TierSpec[] = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
];

/** 登记进执行合约的主网工厂表（V2 / V3 / Curve NG）。Uni v4 与 Balancer v2 通过合约不可变量直接识别。 */
export const FACTORIES: readonly FactoryInfo[] = [
  { address: '0x1f98431c8ad98523631ae4a59f267346ea31f984', kind: KIND_V3, label: 'Uniswap v3', tiers: [100n, 500n, 3000n, 10000n], feeBps: 0 },
  { address: '0xbaceb8ec6b9355dfc0269c18bac9d6e2bdc29c4f', kind: KIND_V3, label: 'SushiSwap v3', tiers: [100n, 500n, 3000n, 10000n], feeBps: 0 },
  { address: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865', kind: KIND_V3, label: 'PancakeSwap v3', tiers: [100n, 500n, 2500n, 10000n], feeBps: 0 },
  { address: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f', kind: KIND_V2, label: 'Uniswap v2', tiers: [], feeBps: 30 },
  { address: '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac', kind: KIND_V2, label: 'SushiSwap v2', tiers: [], feeBps: 30 },
  { address: '0x1097053fd2ea711dad45caccc45eff7548fcb362', kind: KIND_V2, label: 'PancakeSwap v2', tiers: [], feeBps: 25 },
  { address: '0x6a8cbed756804b16e05e741edabd5cb544ae21bf', kind: KIND_CURVE_STABLE, label: 'Curve StableSwap-NG', tiers: [], feeBps: 0 },
  { address: '0x98ee851a00abee0d95d08cf4ca2bdce32aeaaf7f', kind: KIND_CURVE_CRYPTO, label: 'Curve TwoCrypto-NG', tiers: [], feeBps: 0 },
  { address: '0x0c0e5f2ff0ff18a3be9b835635039256dc4b4963', kind: KIND_CURVE_CRYPTO, label: 'Curve TriCrypto-NG', tiers: [], feeBps: 0 },
];

/** owner 白名单预登记的经典 Curve 主网池（非 NG 工厂创建但深度极深）。 */
export const APPROVED_POOLS: readonly ApprovedPoolInfo[] = [
  {
    address: '0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7',
    kind: KIND_CURVE_STABLE,
    label: 'Curve 3pool',
    coins: [
      '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
      USDC,
      USDT,
    ],
  },
];

/** 主流 DEX 路由地址（供本地 Mempool Backrun 快速筛出大额兑换目标交易）。 */
export const MAINNET_DEX_ROUTERS: ReadonlySet<string> = new Set([
  '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', // Uniswap Universal Router (v1.2)
  '0x66a9893cc07d91d95644aedd05d03f95e1dba8af', // Uniswap Universal Router (v4)
  '0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b', // Uniswap Universal Router (legacy)
  '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', // Uniswap SwapRouter02
  '0xe592427a0aece92de3edee1f18e0157c05861564', // Uniswap v3 SwapRouter
  '0x7a250d5630b4cf539739df2c5dacb4c659f2488d', // Uniswap v2 Router02
  '0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f', // SushiSwap Router
  '0x16c6521dff6bab339122a0fe25a9116693265353', // Curve Router NG
  '0x111111125421ca6dc452d289314280a0f8842a65', // 1inch Aggregation Router v6
  '0xdef1c0ded9bec7f1a1670819833240f027b25eff', // 0x Exchange Proxy
  '0x6a000f20005980200259b80c5102003040001068', // ParaSwap Augustus v6.2
  '0x9008d19f58aabd9ed0d60971565aa8510560ab41', // CoW Protocol Settlement
  BALANCER_V2_VAULT,
  UNISWAP_V4_POOL_MANAGER,
]);

const LABELS = new Map<string, string>([
  ...FACTORIES.map(f => [f.address, f.label] as const),
  [UNISWAP_V4_POOL_MANAGER, 'Uniswap v4'],
  [BALANCER_V2_VAULT, 'Balancer v2'],
  [ZERO_ADDRESS, 'Curve Classic'],
]);

export const factoryLabel = (address: string): string => LABELS.get(lower(address)) ?? address.slice(0, 10);

export function kindLabel(kind: PoolKind): string {
  switch (kind) {
    case KIND_V2: return 'V2';
    case KIND_V3: return 'V3';
    case KIND_V4: return 'Uni v4';
    case KIND_CURVE_STABLE: return 'Curve Stable';
    case KIND_CURVE_CRYPTO: return 'Curve Crypto';
    case KIND_BALANCER_V2: return 'Balancer v2';
  }
}

export interface TokenInfo { address: string; symbol: string; decimals: number }

/** 环路起止代币：优先以 WETH 为锚（可直接支持 block.coinbase ETH 贿赂），其次 USDC。 */
export const START_TOKENS: readonly TokenInfo[] = [
  { address: WETH, symbol: 'WETH', decimals: 18 },
  { address: USDC, symbol: 'USDC', decimals: 6 },
];

/** 默认以太坊主网中间代币白名单（主流稳定币、BTC、LST/LRT 与高流动性 DeFi 蓝筹）。 */
export const DEFAULT_MIDDLE_TOKENS: readonly string[] = [
  USDT,                                         // USDT
  '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', // WBTC
  '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf', // cbBTC
  '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0', // wstETH
  '0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee', // weETH
  '0xae78736cd615f374d3085123a210448e74fc6393', // rETH
  '0xbe9895146f7af43049ca1c1ae358b0541ea49704', // cbETH
  '0xdc035d45d973e3ec169d2276ddab16f1e407384f', // USDS
  '0x4c9edd5852cd905f086c759e8383e09bff1e68b3', // USDe
  '0x9d39a5de30e57443bff2a8307a4256c8797a3497', // sUSDe
  '0x514910771af9ca656af840dff83e8264ecf986ca', // LINK
  '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984', // UNI
  '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9', // AAVE
  '0x5a98fcbea516cf06857215779fd812ca3bef1b32', // LDO
  '0x808507121b80c02388fad14726482e061b8da827', // PENDLE
  '0xd533a949740bb3306d119cc777fa900ba034cd52', // CRV
  '0x57e114b691db790c35207b2e685d4a43181e6061', // ENA
  '0x18084fba666a33d37592fa2633fd49a74dd93a88', // tBTC
  '0xbf5495efe5db9ce00f80364c8b423567e58d2110', // ezETH
];

/** 编码 Uniswap v4 Hop.extra：bits[0..23]=fee, bits[24..47]=tickSpacing, bit48=isNativeEth。 */
export function encodeV4Extra(fee: number, tickSpacing: number, isNativeEth = false): Hex {
  if (!Number.isInteger(fee) || fee < 0 || fee > 0xffffff) throw new RangeError('V4 fee 越界');
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0 || tickSpacing > 0x7fffff) throw new RangeError('V4 tickSpacing 须为正 int24');
  const packed = BigInt(fee) | (BigInt(tickSpacing & 0xffffff) << 24n) | (isNativeEth ? (1n << 48n) : 0n);
  return '0x' + packed.toString(16).padStart(64, '0');
}

/** 编码 Curve Hop.extra：bits[0..7]=idxIn, bits[8..15]=idxOut。 */
export function encodeCurveExtra(idxIn: number, idxOut: number): Hex {
  if (!Number.isInteger(idxIn) || idxIn < 0 || idxIn > 255 || !Number.isInteger(idxOut) || idxOut < 0 || idxOut > 255 || idxIn === idxOut) {
    throw new RangeError('Curve 币索引无效');
  }
  const packed = BigInt(idxIn) | (BigInt(idxOut) << 8n);
  return '0x' + packed.toString(16).padStart(64, '0');
}

/** 计算无 Hook Uniswap v4 池子的 bytes32 PoolId = keccak256(abi.encode(c0, c1, fee, tickSpacing, 0))。 */
export function v4PoolId(tokenA: string, tokenB: string, fee: number, tickSpacing: number, isNativeEth = false): Hex {
  const cA = isNativeEth && lower(tokenA) === WETH ? ZERO_ADDRESS : lower(tokenA);
  const cB = isNativeEth && lower(tokenB) === WETH ? ZERO_ADDRESS : lower(tokenB);
  const [c0, c1] = cA < cB ? [cA, cB] : [cB, cA];
  const encoded = abiEncode(['address', 'address', 'uint', 'int', 'address'], [c0, c1, BigInt(fee), BigInt(tickSpacing), ZERO_ADDRESS]);
  return hexOf(keccak256(bytesOf(encoded)));
}
