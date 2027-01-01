// 页面与控制面读数接口（GET /api/mev/state）的完整类型定义。不含私钥、节点凭据或控制令牌。
import type { EthSubmitMode } from '../eth/builder-client.ts';
import type { Settings } from './risk.ts';
import type { OpportunityOutcome, SourceKind, TxStatus } from './store.ts';

export interface MevTokenView { address: string; symbol: string; decimals: number; start: boolean; priceUsd: number | null }
export interface MevPoolView {
  id: string;
  address: string;
  kind: string;
  poolKind: string;
  token0: string;
  token1: string;
  feePpm: number;
  depthUsd: number;
  usable: boolean;
  discovered: boolean;
}
export interface MevOpportunityView {
  id: number;
  at: number;
  block: number;
  path: string;
  edgeBps: number;
  amountIn: string;
  symbol: string;
  profit: string;
  profitUsd: number;
  bribeUsd: number;
  costUsd: number;
  netUsd: number;
  outcome: OpportunityOutcome;
  sourceKind: SourceKind;
  reason: string | null;
}
export interface MevTxView {
  hash: string;
  nonce: number;
  createdAt: number;
  deadlineBlock: number;
  status: TxStatus;
  submitMode: EthSubmitMode;
  bundleHash: string | null;
  sourceKind: SourceKind;
  path: string;
  symbol: string;
  expectedProfit: string;
  profit: string | null;
  profitUsd: number | null;
  bribeEth: number | null;
  feeEth: number | null;
  block: number | null;
  settledAt: number | null;
  error: string | null;
}

/** Only public chain identities and observations. Never serialize the signed transaction or an RPC response. */
export interface MevReceiptCandidate {
  hash: string;
  nonce: number;
  createdAt: number;
  deadlineBlock: number;
  status: TxStatus;
  block: number | null;
  blockHash: string | null;
  receiptStatus: 'success' | 'reverted' | null;
  feeWei: string | null;
  missingChecks: number;
  nextReceiptCheckAt: number;
  missing: string;
}

export interface MevBuilderStatView {
  endpoint: string;
  accepted: number;
  rejected: number;
  unknown: number;
  avgLatencyMs: number | null;
  lastAt: number | null;
  lastError: string | null;
}

export interface MevWorkerView {
  mode: 'local' | 'remote';
  workerId: string | null;
  status: 'online' | 'degraded' | 'offline' | 'incompatible';
  urlHost: string | null;
  protocolVersion: number;
  instanceId: string | null;
  transport: 'ipc' | 'ws' | 'http';
  wsConnected: boolean;
  logsSubscribed: boolean;
  pendingTxSubscribed: boolean;
  mevShare: {
    enabled: boolean;
    connected: boolean;
    hintsMatched: number;
    backrunsSubmitted: number;
    lastError: string | null;
  };
  mempool: {
    enabled: boolean;
    active: boolean;
    seenTxs: number;
    simulated: number;
    submitted: number;
  };
  discovery: {
    enabled: boolean;
    discoveredPools: number;
    rejectedHoneypots: number;
  };
  lastHeartbeatAt: number | null;
  stale: boolean;
  error: string | null;
}

export interface MevSetupView {
  stage: 'none' | 'wallet' | 'deploying' | 'ready';
  managed: boolean;
  remote?: boolean;
  workerId?: string | null;
  operator: string | null;
  owner: string | null;
  rpcHost: string | null;
  defaultRpc: boolean;
  wallet: { eth: number; nonce: number; checkedAt: number } | null;
  rpcError: string | null;
  deploy: { hash: string; nonce: number; at: number; address: string } | null;
  error: string | null;
  checkedAt: number;
}

export interface MevDailyLossView {
  dayStartMs: number;
  /** 归 owner 利润（链上已扣贿赂）减 Gas，正为盈利；任何一笔缺金额或价格时为 null，不当作 0。 */
  netUsd: number | null;
  complete: boolean;
  note: string | null;
}

export interface MevStateView {
  checkedAt: number;
  network: 'ethereum';
  chainId: number;
  executor: string;
  owner: string;
  operator: string;
  mode: 'observe' | 'live';
  liveSession: string | null;
  liveSince: number | null;
  haltReason: string | null;
  fault: string | null;
  verification: { ok: boolean; reason: string | null; checkedAt: number };
  head: { number: number; ageSec: number; baseFeeGwei: number } | null;
  lagging: boolean;
  rpcError: string | null;
  lastOkAt: number | null;
  wallet: { eth: number; nonce: number } | null;
  worker: MevWorkerView;
  builders: MevBuilderStatView[];
  today: {
    gasSpentEth: number;
    bribeEth: number;
    reservedEth: number;
    budgetEth: number;
    success: number;
    reverted: number;
    profits: { symbol: string; amount: string; usd: number | null }[];
    observed: { count: number; netUsd: number };
  };
  /** 北京时间当日已结清交易的净额，供平台亏损熔断读取。today 仍按 UTC 日统计。 */
  dailyLoss: MevDailyLossView;
  totals: Record<string, number>;
  consecutiveReverts: number;
  counters: { blocks: number; candidates: number; simulated: number };
  settings: Settings;
  tokens: MevTokenView[];
  directory: { at: number | null; error: string | null; pools: number; usable: number; cycles: number };
  pools: MevPoolView[];
  opportunities: MevOpportunityView[];
  transactions: MevTxView[];
  /** Optional on older remote workers. Independent of the 60 most recent transactions. */
  receiptReview?: { offset: number; total: number; rows: MevReceiptCandidate[] };
  setup?: MevSetupView;
}
