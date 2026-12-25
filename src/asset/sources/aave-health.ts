// Ethereum (chainId = 1) 与 Arbitrum (chainId = 42161) Aave v3 Pool `getUserAccountData` 只读健康因子采集器。
// - 全部读取经后端有界超时 JSON-RPC Multicall3 原子完成（同块核验 blockNumber + blockTimestamp 新鲜度）；
// - 严守 L218（浏览器零外部 RPC 直连）、D4（绝不暴露自定义私有节点 URL/Key）与 L219 / L228（按链独立区分
//   ok 零仓位 vs stale/unavailable 断源，任何单链断源绝不伪装成无债务健康值）。
import {
  decodeAaveUserAccountData,
  decodeUint256At,
  encodeAddressWord,
  encodeSelectorCall,
  EVM_SELECTORS,
  executeFreshMulticall3,
  normalizeEvmAddress,
  type DecodedAaveAccountData,
  type EvmMulticallCall,
  type EvmRpcFailureCode,
  type EvmRpcReadOptions,
} from './evm-rpc.ts';

export type AaveSupportedChainId = 1 | 42161;

export interface AavePoolSpec {
  readonly chainId: AaveSupportedChainId;
  readonly chainKey: 'ethereum' | 'arbitrum';
  readonly chainLabel: string;
  readonly poolAddress: string;
  readonly defaultRpcUrls: readonly string[];
}

export const AAVE_V3_POOLS: Readonly<Record<AaveSupportedChainId, AavePoolSpec>> = {
  1: {
    chainId: 1,
    chainKey: 'ethereum',
    chainLabel: 'Ethereum Aave v3',
    poolAddress: '0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2',
    defaultRpcUrls: ['https://ethereum-rpc.publicnode.com', 'https://1rpc.io/eth'],
  },
  42161: {
    chainId: 42161,
    chainKey: 'arbitrum',
    chainLabel: 'Arbitrum Aave v3',
    poolAddress: '0x794a61358d6845594f94dc1db02a252b5b4814ad',
    defaultRpcUrls: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc'],
  },
} as const;

export interface AaveAccountSummary extends DecodedAaveAccountData {
  readonly eModeCategoryId: number;
  readonly eModeActive: boolean;
}

export type AaveChainReadResult =
  | {
      readonly status: 'ok';
      readonly chainId: AaveSupportedChainId;
      readonly chainKey: 'ethereum' | 'arbitrum';
      readonly chainLabel: string;
      readonly blockNumber: number;
      readonly blockTimestampMs: number;
      readonly observedAt: number;
      readonly account: AaveAccountSummary;
    }
  | {
      readonly status: 'stale' | 'unavailable';
      readonly chainId: AaveSupportedChainId;
      readonly chainKey: 'ethereum' | 'arbitrum';
      readonly chainLabel: string;
      readonly errorCode: EvmRpcFailureCode;
      readonly message: string;
      readonly observedAt: number;
      readonly blockTimestampMs: number | null;
      readonly account: null;
    };

export interface MultiChainAaveReadOptions extends Omit<EvmRpcReadOptions, 'rpcUrls'> {
  readonly ethereumRpcUrls?: readonly string[];
  readonly arbitrumRpcUrls?: readonly string[];
}

export interface MultiChainAaveHealthResult {
  readonly ethereum: AaveChainReadResult;
  readonly arbitrum: AaveChainReadResult;
  readonly allChainsAvailable: boolean;
  /** 仅汇总 status === 'ok' 且 hasDebt === true 的链上最低健康因子；若无已知债务则为 null。 */
  readonly lowestKnownHealthFactor: number | null;
  readonly lowestKnownChain: 'ethereum' | 'arbitrum' | null;
  readonly totalKnownCollateralUsd: number;
  readonly totalKnownDebtUsd: number;
}

/**
 * 读取单条链（Ethereum `1` 或 Arbitrum `42161`）上指定 `0x` 地址的 Aave v3 `getUserAccountData` 与 `getUserEMode`。
 */
export async function readAaveChainAccount(
  chainId: AaveSupportedChainId,
  walletAddress: string,
  options: EvmRpcReadOptions = {},
): Promise<AaveChainReadResult> {
  const spec = AAVE_V3_POOLS[chainId];
  const now = options.now ?? Date.now;
  const user = normalizeEvmAddress(walletAddress);
  if (!user) {
    return {
      status: 'unavailable',
      chainId,
      chainKey: spec.chainKey,
      chainLabel: spec.chainLabel,
      errorCode: 'invalid_address',
      message: `${spec.chainLabel} 地址格式无效`,
      observedAt: now(),
      blockTimestampMs: null,
      account: null,
    };
  }

  const userWord = encodeAddressWord(user);
  const calls: EvmMulticallCall[] = [
    {
      target: spec.poolAddress,
      allowFailure: false,
      callData: encodeSelectorCall(EVM_SELECTORS.getUserAccountData, [userWord]),
    },
    {
      target: spec.poolAddress,
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.getUserEMode, [userWord]),
    },
  ];

  const batch = await executeFreshMulticall3(spec.chainLabel, spec.defaultRpcUrls, calls, options);
  if (!batch.ok) {
    return {
      status: batch.status,
      chainId,
      chainKey: spec.chainKey,
      chainLabel: spec.chainLabel,
      errorCode: batch.errorCode,
      message: batch.message,
      observedAt: batch.observedAt,
      blockTimestampMs: batch.blockTimestampMs,
      account: null,
    };
  }

  const accountCell = batch.results[0];
  const decoded = accountCell?.success ? decodeAaveUserAccountData(accountCell.returnData) : null;
  if (!decoded) {
    return {
      status: 'unavailable',
      chainId,
      chainKey: spec.chainKey,
      chainLabel: spec.chainLabel,
      errorCode: 'invalid_response',
      message: `${spec.chainLabel} 账户数据解码失败`,
      observedAt: batch.observedAt,
      blockTimestampMs: batch.blockTimestampMs,
      account: null,
    };
  }

  const eModeCell = batch.results[1];
  let eModeCategoryId = 0;
  if (eModeCell?.success && eModeCell.returnData.length >= 66) {
    try {
      const raw = decodeUint256At(eModeCell.returnData, 0);
      if (raw >= 0n && raw <= 255n) eModeCategoryId = Number(raw);
    } catch {
      eModeCategoryId = 0;
    }
  }

  return {
    status: 'ok',
    chainId,
    chainKey: spec.chainKey,
    chainLabel: spec.chainLabel,
    blockNumber: batch.blockNumber,
    blockTimestampMs: batch.blockTimestampMs,
    observedAt: batch.observedAt,
    account: {
      ...decoded,
      eModeCategoryId,
      eModeActive: eModeCategoryId > 0,
    },
  };
}

/**
 * 并行读取同一 `0x` 账号在 Ethereum (`chainId = 1`) 与 Arbitrum (`chainId = 42161`) 上的 Aave v3 健康度。
 */
export async function readMultiChainAaveHealth(
  walletAddress: string,
  options: MultiChainAaveReadOptions = {},
): Promise<MultiChainAaveHealthResult> {
  const { ethereumRpcUrls, arbitrumRpcUrls, ...shared } = options;
  const [ethereum, arbitrum] = await Promise.all([
    readAaveChainAccount(1, walletAddress, { ...shared, rpcUrls: ethereumRpcUrls }),
    readAaveChainAccount(42161, walletAddress, { ...shared, rpcUrls: arbitrumRpcUrls }),
  ]);

  let lowestKnownHealthFactor: number | null = null;
  let lowestKnownChain: 'ethereum' | 'arbitrum' | null = null;
  let totalKnownCollateralUsd = 0;
  let totalKnownDebtUsd = 0;

  for (const res of [ethereum, arbitrum] as const) {
    if (res.status !== 'ok') continue;
    totalKnownCollateralUsd += res.account.totalCollateralUsd;
    totalKnownDebtUsd += res.account.totalDebtUsd;
    if (res.account.hasDebt && res.account.healthFactor !== null) {
      if (lowestKnownHealthFactor === null || res.account.healthFactor < lowestKnownHealthFactor) {
        lowestKnownHealthFactor = res.account.healthFactor;
        lowestKnownChain = res.chainKey;
      }
    }
  }

  return {
    ethereum,
    arbitrum,
    allChainsAvailable: ethereum.status === 'ok' && arbitrum.status === 'ok',
    lowestKnownHealthFactor,
    lowestKnownChain,
    totalKnownCollateralUsd: Math.round(totalKnownCollateralUsd * 100) / 100,
    totalKnownDebtUsd: Math.round(totalKnownDebtUsd * 100) / 100,
  };
}
