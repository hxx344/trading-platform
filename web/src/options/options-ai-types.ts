// Shapes for GET/POST /api/options/ai/* (server: src/options/ai-service.ts and src/options/ai-schema.ts).
import type { AccountHealth, CustomRiskType, GreeksSummary, OptionType, Side, TaskStrategyMode, TrackedGroupView } from './options-types.ts';

export type AiAction = 'open' | 'close' | 'hold' | 'wait';
export type AiConfidence = 'high' | 'medium' | 'low';
export type AiDirection = 'bullish' | 'bearish' | 'neutral' | 'volatility';
export type AiEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AiProposalStatus = 'active' | 'invalid' | 'ignored' | 'executed' | 'superseded' | 'expired';
export type AiTrigger = 'manual' | 'scheduled';
export type AiRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'auth_expired';

export interface AiLegDraft {
  symbol: string;
  side: Side;
  qty: string;
  rationale: string;
}

export interface AiModelOutput {
  action: AiAction;
  closeGroupId?: string | null;
  title: string;
  strategyLabel: string;
  direction: AiDirection;
  confidence: AiConfidence;
  marketAssessment: string;
  thesis: string;
  takeProfitCondition: string;
  invalidationCondition: string;
  riskNotes: string;
  legs: AiLegDraft[];
}

export interface AiSettings {
  enabled: boolean;
  intervalMinutes: number;
  notifyFeishu: boolean;
  allowNakedShort: boolean;
  maxRiskUsd: number | null;
  maxMarginUsd: number | null;
  defaultQty: string;
  model: string | null;
  effort: AiEffort | null;
  timeoutSeconds: number;
}

export interface AiAuthStatus {
  ok: boolean;
  since: number | null;
  message: string | null;
  episode: number;
}

export interface AiProposalRecord {
  id: string;
  runId: string;
  createdAt: number;
  expiresAt: number;
  trigger: AiTrigger;
  status: AiProposalStatus;
  fingerprint: string;
  output: AiModelOutput;
  snapshotIndex: number | null;
  snapshotAt: number | null;
  riskType: CustomRiskType | null;
  crossExpiry: boolean;
  validationErrors: string[];
  taskId: string | null;
  ignoredAt: number | null;
  executedAt: number | null;
}

/** GET /api/options/ai/notice: the active proposal that differs from the tracked holdings, flagged in the navigation. */
export interface OptionsAiNotice {
  pending: { id: string; action: 'open' | 'close'; title: string; strategyLabel: string; createdAt: number; expiresAt: number; now: number } | null;
}

export interface CustomLegEvaluation {
  symbol: string;
  side: Side;
  optionType: OptionType;
  strike: number;
  delta: number;
  qty: string;
  mark: number;
  targetDelta: number;
  estimatedFeeUsd: number;
  feeCapUsd: number;
  feeBasisPrice: number;
  expiry: number;
  bid: number;
  ask: number;
  iv: number;
  priceBound: number;
}

export interface CustomComboEvaluation {
  mode: 'ai_custom';
  riskType: CustomRiskType;
  hasNakedShort: boolean;
  unboundedLoss: boolean;
  crossExpiry: boolean;
  expiry: number;
  maxExpiry: number;
  legs: CustomLegEvaluation[];
  netCreditUsd: number;
  estimatedGrossUsd: number;
  estimatedFeeUsd: number;
  estimatedNetUsd: number;
  maxLossUsd: number | null;
  maxProfitUsd: number | null;
  estimatedMarginUsd: number;
  estimatedTradingCostUsd: number;
  estimatedInitialMarginUsd: number;
  estimatedMaintenanceMarginUsd: number;
  marginBasis: string;
  marginMode: string;
  marginBufferPct: number;
  feeRate: number;
  feeCapPct: number;
  index: number;
  marketAt: number;
}

export interface LiveProposalEvaluation {
  executable: boolean;
  blockers: string[];
  evaluation: CustomComboEvaluation | null;
  effectiveLimits: { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean };
}

export interface AiRunRecord {
  id: string;
  trigger: AiTrigger;
  startedAt: number;
  finishedAt: number | null;
  status: AiRunStatus;
  durationMs: number | null;
  provider: string;
  model: string | null;
  proposalId: string | null;
  error: string | null;
  newsCount: number;
  chainExpiries: number;
}

export interface AiMemoryEntry {
  proposalId: string;
  createdAt: number;
  action: AiAction;
  closeGroupId?: string | null;
  status: AiProposalStatus;
  title: string;
  strategyLabel: string;
  legs: string[];
  takeProfitCondition: string;
  invalidationCondition: string;
  outcomeNote: string | null;
}

export interface AiMemory {
  updatedAt: number | null;
  lastThesis: string | null;
  lastTakeProfit: string | null;
  lastInvalidation: string | null;
  recent: AiMemoryEntry[];
}

export interface AiTrackedGroupSummary extends TrackedGroupView {
  originProposal: { id: string; title: string; strategyLabel: string } | null;
}

export interface OptionsAiView {
  available: boolean;
  storeError: string | null;
  provider: string;
  bin: string;
  revision: number;
  settings: AiSettings;
  hardLimits: { maxRiskUsd: number; maxMarginUsd: number };
  effectiveLimits: { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean };
  auth: AiAuthStatus;
  running: { runId: string; trigger: AiTrigger; startedAt: number } | null;
  nextRunAt: number | null;
  news: { configured: boolean; available: boolean | null };
  account: {
    account: string;
    tracked: { groupId: string | null; mode: TaskStrategyMode | null; legs: { symbol: string; side: Side; size: string }[] };
    trackedGroups?: AiTrackedGroupSummary[];
    positionCount: number;
    greeks: GreeksSummary;
    health: AccountHealth | null;
    busy: boolean;
  };
  market: { index: number | null; at: number | null; stale: boolean };
  latest: { proposal: AiProposalRecord; live: LiveProposalEvaluation } | null;
  proposals: AiProposalRecord[];
  runs: AiRunRecord[];
  memory: AiMemory;
  now: number;
}
