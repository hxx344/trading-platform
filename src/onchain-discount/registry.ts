// 内置 Top 100 高价值包装币（Wrapped / Bridged）、流动性性质押币（LST）与稳定币精选注册表（docs/onchain-discount.md）。
// 每个条目显式校验链、合约地址、精度、锚定现货代码及 LST 链上汇率读取规格，严禁按同名模糊猜测。
import {
  ONCHAIN_DISCOUNT_SELECTORS,
  normalizeTokenAddress,
} from './contracts.ts';
import type {
  LstRateSpec,
  OnchainAssetCategory,
  OnchainDiscountChainId,
  OnchainDiscountTarget,
} from './types.ts';

export interface CuratedTargetSeed {
  readonly id: string;
  readonly anchorSymbol: string;
  readonly tokenSymbol: string;
  readonly displayName: string;
  readonly chainId: OnchainDiscountChainId;
  readonly tokenAddress: string;
  readonly decimals: number;
  readonly category: OnchainAssetCategory;
  readonly coinId: string;
  readonly protocol: string;
  readonly fixedCap?: boolean;
  readonly rateSpec?: LstRateSpec;
  readonly checkPaused?: boolean;
}

/** 常见主流稳定币集合（CoinGecko Top 150 中自动归类为 stablecoin，默认主表排除但可一键切入）。 */
export const STABLECOIN_SYMBOLS: ReadonlySet<string> = new Set([
  'USDT', 'USDC', 'USDE', 'DAI', 'FDUSD', 'USDS', 'PYUSD', 'TUSD', 'USD1', 'RLUSD',
  'FRAX', 'USDD', 'GUSD', 'LUSD', 'CRVUSD', 'GHO', 'USD0', 'EURC', 'USDT0', 'USDB',
]);

export const STABLECOIN_COIN_IDS: ReadonlySet<string> = new Set([
  'tether', 'usd-coin', 'ethena-usde', 'dai', 'first-digital-usd', 'usds',
  'paypal-usd', 'true-usd', 'usd1-wlfi', 'ripple-usd', 'frax', 'usdd',
  'gemini-dollar', 'liquity-usd', 'crvusd', 'gho', 'usual-usd', 'euro-coin',
]);

/** 包装/质押币自身若进入 CoinGecko Top 150，优先由精选表管理其锚定关系，避免被自动发现当作自锚原生币重复入表。 */
export const SKIP_AUTO_CANONICAL_COIN_IDS: ReadonlySet<string> = new Set([
  'wrapped-bitcoin', 'coinbase-wrapped-btc', 'tbtc', 'binance-bitcoin',
  'weth', 'staked-ether', 'wrapped-steth', 'rocket-pool-eth', 'coinbase-wrapped-staked-eth',
  'wrapped-eeth', 'wrapped-beacon-eth', 'staked-frax-ether', 'kelp-dao-restaked-eth',
  'renzo-restaked-eth', 'mantle-staked-ether', 'wrapped-solana', 'jito-staked-sol',
  'msol', 'binance-staked-sol', 'jupiter-staked-sol', 'blazestake-staked-sol',
  'benqi-liquid-staked-avax', 'wrapped-avax', 'wbnb', 'binancecoin', 'wrapped-tao', 'bittensor-wtao',
  'lista-staked-bnb', 'staked-sui', 'liquid-staked-eth',
]);

/**
 * Top 100 高市值链上代币内置主合约容错目录（经 CoinGecko 实网核验）：
 * 当 3.8MB 的 `/coins/list?include_platform=true` 遇限流或超时时，仍可按 `coinId` 立即自动发现 Top 100 原生链上币。
 */
export const BUILTIN_TOP100_PLATFORMS: Readonly<Record<string, Readonly<Partial<Record<OnchainDiscountChainId, string>>>>> = {
  chainlink: { 1: '0x514910771af9ca656af840dff83e8264ecf986ca' },
  uniswap: { 1: '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984' },
  aave: { 1: '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9' },
  'shiba-inu': { 1: '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce' },
  pepe: { 1: '0x6982508145454ce325ddbe47a25d4ec3d2311933' },
  ethena: { 1: '0x57e114b691db790c35207b2e685d4a43181e6061' },
  'ondo-finance': { 1: '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3' },
  arbitrum: { 1: '0xb50721bcf8d664c30412cfbc6cf7a15145234ad1', 42161: '0x912ce59144191c1204e64559fe8253a0e49e6548' },
  'jupiter-exchange-solana': { solana: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' },
  'pump-fun': { solana: 'pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn' },
  morpho: { 1: '0x58d97b57bb95320f9a05dc918aef65434969c2b2' },
  sky: { 1: '0x56072c95faa701256059aa122697b133aded9279' },
  'worldcoin-wld': { 1: '0x163f8c2467924be0ae7b5347228cabf260318753' },
  starknet: { 1: '0xca14007eff0db1f8135f4c25b34de49ab0d42766' },
  'polygon-ecosystem-token': { 1: '0x455e53cbb86018ac2b8092fdcd39d8444affc3f6' },
  'leo-token': { 1: '0x2af5d2ad76741191d15dfe7bf6ac92d4bd912ca3' },
  okb: { 1: '0x75231f58b43240c9718dd58b4967c5114342a86c' },
  'bitget-token': { 1: '0x54d2252757e1672eead234d27b1270728ff90581' },
  'gatechain-token': { 1: '0xe66747a101bff2dba3697199dcce5b743b454759' },
  whitebit: { 1: '0x925206b8a707096ed26ae47c84747fe0bb734f59' },
  'crypto-com-chain': { 1: '0xa0b73e1ff0b80914ab6fe0444e65848c4c34450b' },
  'quant-network': { 1: '0x4a220e6096b25eadb88358cb44068a3248254675' },
  'tether-gold': { 1: '0x68749665ff8d2d112fa859aa293f07a622782f38' },
  'pax-gold': { 1: '0x45804880de22913dafe09f4980848ece6ecbaf78' },
  'aster-2': { 56: '0x000ae314e2a2172a039b26378814c252734f556a' },
  'venice-token': { 8453: '0xacfe6019ed1a7dc6f7b508c02d1b04ec88cc21bf' },
  'lido-dao': { 1: '0x5a98fcbea516cf06857215779fd812ca3bef1b32' },
  pendle: { 1: '0x808507121b80c02388fad14726482e061b8da827' },
  'render-token': { solana: 'rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof' },
  bonk: { solana: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
  raydium: { solana: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R' },
  dogwifcoin: { solana: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm' },
  'pyth-network': { solana: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3' },
  'aerodrome-finance': { 8453: '0x940181a94a35a4569e4529a3cdfb74e38fd98631' },
  floki: { 1: '0xcf0c122c6b73ff809c693db761e7baebe62b6a2e' },
  'curve-dao-token': { 1: '0xd533a949740bb3306d119cc777fa900ba034cd52' },
  'ethereum-name-service': { 1: '0xc18360217d8f7ab5e7c516566761ea12ce7f9d72' },
  'the-graph': { 1: '0xc944e90c64b2c07662a292be6244bdf05cda44a7' },
  'immutable-x': { 1: '0xf57e7e7c23978c3caec3c3548e3d615c346e79ff' },
  'fetch-ai': { 1: '0xaea46a60368a7bd060eec7df8cba43b7ef41ad85' },
  'injective-protocol': { 1: '0xe28b3b32b6c345a34ff64674606124dd5aceca30' },
  eigenlayer: { 1: '0xec53bf9167f50cdeb3ae105f56099aaab9061f83' },
  'ether-fi': { 1: '0xfe0c30065b384f05761f15d0cc899d4f9f9cc0eb' },
  dai: { 1: '0x6b175474e89094c44da98b954eedeac495271d0f' },
  usds: { 1: '0xdc035d45d973e3ec169d2276ddab16f1e407384f' },
  'paypal-usd': { 1: '0x6c3ea9036406852006290770bedfcaba0e23a0e8' },
  'ripple-usd': { 1: '0x8292bb45bf1ee4d140127049757c2e0ff06317ed' },
  'usd1-wlfi': { 1: '0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d' },
  usdd: { 1: '0x4f8e5de400de08b164e7421b3ee387f461becd1a' },
  gho: { 1: '0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f' },
};

/** 自动发现 Top 100 链上原生合约时的链优先级（主流动性链优先，单币最多保留主链 1 条避免冗余）。 */
export const AUTO_DISCOVERY_CHAIN_PRIORITY: readonly OnchainDiscountChainId[] = [
  1, 'solana', 8453, 42161, 56, 43114,
] as const;

export const CURATED_TARGET_SEEDS: readonly CuratedTargetSeed[] = [
  // ---- TAO / Bittensor（本次事件核心标的，decimals = 9） ----
  {
    id: 'curated:1:wtao',
    anchorSymbol: 'TAO',
    tokenSymbol: 'wTAO',
    displayName: 'Wrapped TAO (Tao Bridge)',
    chainId: 1,
    tokenAddress: '0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44',
    decimals: 9,
    category: 'bridged',
    coinId: 'bittensor',
    protocol: 'Tao Bridge',
    checkPaused: true,
  },

  // ---- BTC 包装 / 跨链资产 ----
  {
    id: 'curated:1:wbtc',
    anchorSymbol: 'BTC',
    tokenSymbol: 'WBTC',
    displayName: 'Wrapped BTC (Ethereum)',
    chainId: 1,
    tokenAddress: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
    decimals: 8,
    category: 'wrapped',
    coinId: 'bitcoin',
    protocol: 'BitGo / BiT Global',
    checkPaused: true,
  },
  {
    id: 'curated:1:cbbtc',
    anchorSymbol: 'BTC',
    tokenSymbol: 'cbBTC',
    displayName: 'Coinbase Wrapped BTC (ETH)',
    chainId: 1,
    tokenAddress: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',
    decimals: 8,
    category: 'wrapped',
    coinId: 'bitcoin',
    protocol: 'Coinbase',
    checkPaused: true,
  },
  {
    id: 'curated:8453:cbbtc',
    anchorSymbol: 'BTC',
    tokenSymbol: 'cbBTC',
    displayName: 'Coinbase Wrapped BTC (Base)',
    chainId: 8453,
    tokenAddress: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',
    decimals: 8,
    category: 'wrapped',
    coinId: 'bitcoin',
    protocol: 'Coinbase',
    checkPaused: true,
  },
  {
    id: 'curated:1:tbtc',
    anchorSymbol: 'BTC',
    tokenSymbol: 'tBTC',
    displayName: 'Threshold tBTC (ETH)',
    chainId: 1,
    tokenAddress: '0x18084fba666a33d37592fa2633fd49a74dd93a88',
    decimals: 18,
    category: 'bridged',
    coinId: 'bitcoin',
    protocol: 'Threshold Network',
  },
  {
    id: 'curated:56:btcb',
    anchorSymbol: 'BTC',
    tokenSymbol: 'BTCB',
    displayName: 'Binance-Peg BTCB (BSC)',
    chainId: 56,
    tokenAddress: '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c',
    decimals: 18,
    category: 'bridged',
    coinId: 'bitcoin',
    protocol: 'Binance Bridge',
  },
  {
    id: 'curated:42161:wbtc',
    anchorSymbol: 'BTC',
    tokenSymbol: 'WBTC',
    displayName: 'Wrapped BTC (Arbitrum)',
    chainId: 42161,
    tokenAddress: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f',
    decimals: 8,
    category: 'bridged',
    coinId: 'bitcoin',
    protocol: 'Arbitrum Canonical Bridge',
  },

  // ---- ETH 包装与质押币（LST） ----
  {
    id: 'curated:1:steth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'stETH',
    displayName: 'Lido Staked ETH (Rebase 1:1)',
    chainId: 1,
    tokenAddress: '0xae7ab96520de3a18e5e111b5eaab095312d7fe84',
    decimals: 18,
    category: 'lst_rebasing',
    coinId: 'ethereum',
    protocol: 'Lido',
  },
  {
    id: 'curated:1:wsteth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'wstETH',
    displayName: 'Lido Wrapped stETH',
    chainId: 1,
    tokenAddress: '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'ethereum',
    protocol: 'Lido',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.stEthPerToken, returnDecimals: 18 },
  },
  {
    id: 'curated:1:reth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'rETH',
    displayName: 'Rocket Pool ETH',
    chainId: 1,
    tokenAddress: '0xae78736cd615f374d3085123a210448e74fc6393',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'ethereum',
    protocol: 'Rocket Pool',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.getExchangeRate, returnDecimals: 18 },
  },
  {
    id: 'curated:1:cbeth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'cbETH',
    displayName: 'Coinbase Wrapped Staked ETH',
    chainId: 1,
    tokenAddress: '0xbe9895146f7af43049ca1c1ae358b0541ea49704',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'ethereum',
    protocol: 'Coinbase',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.exchangeRate, returnDecimals: 18 },
    checkPaused: true,
  },
  {
    id: 'curated:1:weeth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'weETH',
    displayName: 'Ether.fi Wrapped eETH',
    chainId: 1,
    tokenAddress: '0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'ethereum',
    protocol: 'Ether.fi',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.getRate, returnDecimals: 18 },
  },
  {
    id: 'curated:1:wbeth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'wBETH',
    displayName: 'Binance Wrapped Beacon ETH',
    chainId: 1,
    tokenAddress: '0xa2e3356610840701bdf5611a53974510ae27e2e1',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'ethereum',
    protocol: 'Binance Staking',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.exchangeRate, returnDecimals: 18 },
  },
  {
    id: 'curated:1:sfrxeth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'sfrxETH',
    displayName: 'Frax Staked Ether',
    chainId: 1,
    tokenAddress: '0xac3e018457b222d93114458476f3e3416abbe38f',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'ethereum',
    protocol: 'Frax',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.convertToAssets, argDecimals: 18, returnDecimals: 18 },
  },
  {
    id: 'curated:56:weth',
    anchorSymbol: 'ETH',
    tokenSymbol: 'ETH (BSC)',
    displayName: 'Binance-Peg ETH (BSC)',
    chainId: 56,
    tokenAddress: '0x2170ed0880ac9a755fd29b2688956bd959f933f8',
    decimals: 18,
    category: 'bridged',
    coinId: 'ethereum',
    protocol: 'Binance Bridge',
  },

  // ---- SOL 跨链与质押币（LST） ----
  {
    id: 'curated:1:wsol',
    anchorSymbol: 'SOL',
    tokenSymbol: 'wSOL (Wormhole)',
    displayName: 'Wormhole Wrapped SOL (ETH)',
    chainId: 1,
    tokenAddress: '0xd31a59c85ae9d8edefec411d448f90841571b89c',
    decimals: 9,
    category: 'bridged',
    coinId: 'solana',
    protocol: 'Wormhole',
  },
  {
    id: 'curated:solana:jitosol',
    anchorSymbol: 'SOL',
    tokenSymbol: 'JitoSOL',
    displayName: 'Jito Staked SOL',
    chainId: 'solana',
    tokenAddress: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
    decimals: 9,
    category: 'lst_exchange_rate',
    coinId: 'solana',
    protocol: 'Jito Stake Pool',
    rateSpec: { kind: 'solana_spl_stake_pool', stakePoolAddress: 'Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb' },
  },
  {
    id: 'curated:solana:msol',
    anchorSymbol: 'SOL',
    tokenSymbol: 'mSOL',
    displayName: 'Marinade Staked SOL',
    chainId: 'solana',
    tokenAddress: 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
    decimals: 9,
    category: 'lst_exchange_rate',
    coinId: 'solana',
    protocol: 'Marinade Finance',
    rateSpec: { kind: 'solana_sanctum' },
  },
  {
    id: 'curated:solana:bnsol',
    anchorSymbol: 'SOL',
    tokenSymbol: 'BNSOL',
    displayName: 'Binance Staked SOL',
    chainId: 'solana',
    tokenAddress: 'BNso1VUJnh4zcfpZa6986Ea66P6TCp59hvtNJ8b1X85',
    decimals: 9,
    category: 'lst_exchange_rate',
    coinId: 'solana',
    protocol: 'Binance Staking',
    rateSpec: { kind: 'solana_sanctum' },
  },

  // ---- AVAX / BNB 等公链 LST ----
  {
    id: 'curated:43114:savax',
    anchorSymbol: 'AVAX',
    tokenSymbol: 'sAVAX',
    displayName: 'BENQI Staked AVAX',
    chainId: 43114,
    tokenAddress: '0x2b2c81e08f1af8835a78bb2a90ae924ace0ea4be',
    decimals: 18,
    category: 'lst_exchange_rate',
    coinId: 'avalanche-2',
    protocol: 'BENQI',
    rateSpec: { kind: 'evm_call', selector: ONCHAIN_DISCOUNT_SELECTORS.getPooledAvaxByShares, argDecimals: 18, returnDecimals: 18 },
  },

  // ---- 主流稳定币（默认主表隐藏，切入稳定币开关即可监控脱锚与超发） ----
  {
    id: 'curated:1:usdt',
    anchorSymbol: 'USDT',
    tokenSymbol: 'USDT',
    displayName: 'Tether USD (ETH)',
    chainId: 1,
    tokenAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    decimals: 6,
    category: 'stablecoin',
    coinId: 'tether',
    protocol: 'Tether',
    checkPaused: true,
  },
  {
    id: 'curated:1:usdc',
    anchorSymbol: 'USDC',
    tokenSymbol: 'USDC',
    displayName: 'USD Coin (ETH)',
    chainId: 1,
    tokenAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    decimals: 6,
    category: 'stablecoin',
    coinId: 'usd-coin',
    protocol: 'Circle',
    checkPaused: true,
  },
  {
    id: 'curated:1:usde',
    anchorSymbol: 'USDE',
    tokenSymbol: 'USDe',
    displayName: 'Ethena USDe (ETH)',
    chainId: 1,
    tokenAddress: '0x4c9edd5852cd905f086c759e8383e09bff1e68b3',
    decimals: 18,
    category: 'stablecoin',
    coinId: 'ethena-usde',
    protocol: 'Ethena',
  },
];

export function buildCuratedTargets(nowMs: number): OnchainDiscountTarget[] {
  return CURATED_TARGET_SEEDS.map(seed => ({
    id: seed.id,
    anchorSymbol: seed.anchorSymbol,
    tokenSymbol: seed.tokenSymbol,
    displayName: seed.displayName,
    chainId: seed.chainId,
    tokenAddress: normalizeTokenAddress(seed.chainId, seed.tokenAddress),
    decimals: seed.decimals,
    category: seed.category,
    origin: 'curated',
    coinId: seed.coinId,
    marketCapRank: null,
    marketCapUsd: null,
    circulatingSupply: null,
    protocol: seed.protocol,
    fixedCap: seed.fixedCap ?? false,
    rateSpec: seed.rateSpec ?? null,
    checkPaused: seed.checkPaused ?? false,
    enabled: true,
    notes: '',
    createdAt: nowMs,
    updatedAt: nowMs,
  }));
}

export function isStablecoinAsset(symbol: string, coinId: string | null): boolean {
  if (STABLECOIN_SYMBOLS.has(symbol.trim().toUpperCase())) return true;
  if (coinId && STABLECOIN_COIN_IDS.has(coinId.trim().toLowerCase())) return true;
  return false;
}
