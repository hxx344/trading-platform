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
  'benqi-liquid-staked-avax', 'wrapped-avax', 'wbnb', 'wrapped-tao', 'bittensor-wtao',
  'lista-staked-bnb', 'staked-sui', 'liquid-staked-eth',
]);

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
    tokenAddress: '0x77e06c9eccf2e797fd462a92b6d7642ef89b0a44',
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
