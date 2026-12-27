// 零 ethers 依赖的 Apyx 金库部署内存态与本地在途部署存储类型/只读辅助（供 ApyxPage 与 ApyxDeployMemoryBackup 首屏轻量导入）。
import { normalizedApyxAddress } from './apyx-address.ts';

export type VaultDeployKind = 'cow' | 'loop';

export const VAULT_DEPLOY_CONTRACT_NAME: Readonly<Record<VaultDeployKind, 'CowSignerVault' | 'MorphoLoopVault'>> = {
  cow: 'CowSignerVault',
  loop: 'MorphoLoopVault',
};

export interface CowDeployPlan {
  kind: 'cow';
  data: string;
  owner: string;
  operator: string;
  domainName: string;
  domainVersion: string;
  secondaryBaseToken: string | null;
  limitOrderProtocol: string | null;
  protocolFeeRecipient: string | null;
}

export interface LoopDeployPlan {
  kind: 'loop';
  data: string;
  owner: string;
  operator: string;
  morpho: string;
  marketId: string;
  marketParams: { loanToken: string; collateralToken: string; oracle: string; irm: string; lltv: string };
}

export type VaultDeployPlan = CowDeployPlan | LoopDeployPlan;

export interface DeployedProfileFile {
  kind: VaultDeployKind;
  vaultAddress: string;
  filename: string;
  content: string;
  profile: Record<string, unknown>;
}

export interface DeployedVaultResult {
  kind: VaultDeployKind;
  vaultAddress: string;
  expectedCodeHash: string;
  owner: string;
  operator: string;
  domainName?: string;
  domainVersion?: string;
  marketId?: string;
}

export interface AutoBindViewState {
  status: 'idle' | 'binding' | 'failed' | 'missing-key';
  message: string | null;
  canRetry?: boolean;
  profileFile?: DeployedProfileFile | null;
}

/** 仅存在当前标签页内存（提升至 ApyxPage 持有）的部署临时态；不含任何服务端数据、绝不写浏览器存储。 */
export interface DeploySessionMemory {
  operatorPrivateKey: string;
  operatorAddress?: string | null;
  customKeyMode: boolean;
  rpcUrl: string;
  wsRpcUrl: string;
  lastDeployed: { result: DeployedVaultResult; profileFile: DeployedProfileFile } | null;
  autoBind: AutoBindViewState;
}

export const EMPTY_DEPLOY_SESSION: DeploySessionMemory = {
  operatorPrivateKey: '',
  operatorAddress: null,
  customKeyMode: false,
  rpcUrl: '',
  wsRpcUrl: '',
  lastDeployed: null,
  autoBind: { status: 'idle', message: null },
};

export interface PendingVaultDeploy {
  kind: VaultDeployKind;
  /** null 表示已落意图记录、钱包尚未返回哈希（结果未知，不得重发）。 */
  txHash: string | null;
  from: string;
  nonce: number;
  predictedAddress: string;
  expectedCodeHash: string;
  startedAt: number;
  plan: Omit<CowDeployPlan, 'data'> | Omit<LoopDeployPlan, 'data'>;
}

export const pendingDeployKey = (kind: VaultDeployKind) => `tp:apyx:vault-deploy:v1:${kind}`;

interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export function localDeployStore(): StorageLike | null {
  try {
    const s = (globalThis as unknown as { localStorage?: StorageLike }).localStorage;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch {
    return null;
  }
}

/** 零 ethers 的本地在途部署读取（使用落盘时已计算并核验的 predictedAddress，供首屏内存备份面板使用）。 */
export function readStoredPendingVaultDeploy(kind: VaultDeployKind): PendingVaultDeploy | null {
  try {
    const store = localDeployStore();
    const raw = store?.getItem(pendingDeployKey(kind));
    if (!raw) return null;
    const r = JSON.parse(raw) as Partial<PendingVaultDeploy>;
    const plan = r.plan as Record<string, unknown> | undefined;
    const from = normalizedApyxAddress(r.from);
    const owner = normalizedApyxAddress(plan?.owner);
    const operator = normalizedApyxAddress(plan?.operator);
    const predicted = normalizedApyxAddress(r.predictedAddress);
    const valid = r.kind === kind
      && (r.txHash === null || (typeof r.txHash === 'string' && /^0x[0-9a-f]{64}$/.test(r.txHash)))
      && from !== null
      && typeof r.nonce === 'number' && Number.isSafeInteger(r.nonce) && r.nonce >= 0
      && typeof r.expectedCodeHash === 'string' && /^0x[0-9a-f]{64}$/.test(r.expectedCodeHash)
      && typeof r.startedAt === 'number' && Number.isFinite(r.startedAt)
      && Boolean(plan && typeof plan === 'object' && plan.kind === kind)
      && owner !== null && operator !== null && predicted !== null;
    if (!valid) return null;
    return { ...(r as PendingVaultDeploy), from, predictedAddress: predicted };
  } catch {
    return null;
  }
}
