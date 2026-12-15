// Schema, types, strict validation and deterministic fingerprinting for Bybit options AI proposals (docs/options.md).
import { createHash } from 'node:crypto';
import { ContractError, exactKeys } from '../contracts.ts';
import { decimal } from '../decimal.ts';
import { CUSTOM_MAX_LEGS, OPTION_SYMBOL_RE, type CustomRiskType, type Side } from './strategy.ts';
import { AI_EFFORTS, MODEL_SLUG_RE, type AiEffort } from '../ai/agy-runner.ts';

export { AI_EFFORTS, MODEL_SLUG_RE, OPTION_SYMBOL_RE, type AiEffort };

export type AiAction = 'open' | 'close' | 'hold' | 'wait';
export type AiConfidence = 'high' | 'medium' | 'low';
export type AiDirection = 'bullish' | 'bearish' | 'neutral' | 'volatility';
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
  /** Snapshot at generation time; live values are re-evaluated on every view read and plan creation. */
  snapshotIndex: number | null;
  snapshotAt: number | null;
  riskType: CustomRiskType | null;
  crossExpiry: boolean;
  validationErrors: string[];
  taskId: string | null;
  ignoredAt: number | null;
  executedAt: number | null;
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

export const AI_ACTIONS: readonly AiAction[] = ['open', 'close', 'hold', 'wait'];
export const AI_CONFIDENCES: readonly AiConfidence[] = ['high', 'medium', 'low'];
export const AI_DIRECTIONS: readonly AiDirection[] = ['bullish', 'bearish', 'neutral', 'volatility'];

export const QTY_RE = /^\d{1,4}(\.\d{1,8})?$/;
export const CLOSE_GROUP_ID_RE = /^[0-9a-zA-Z_-]{8,32}$/;

export const DEFAULT_AI_SETTINGS: AiSettings = {
  enabled: false,
  intervalMinutes: 240,
  notifyFeishu: true,
  allowNakedShort: true,
  maxRiskUsd: null,
  maxMarginUsd: null,
  defaultQty: '0.1',
  model: null,
  effort: null,
  timeoutSeconds: 180,
};

export const emptyAiMemory = (): AiMemory => ({
  updatedAt: null,
  lastThesis: null,
  lastTakeProfit: null,
  lastInvalidation: null,
  recent: [],
});

export const okAiAuth = (episode = 0): AiAuthStatus => ({ ok: true, since: null, message: null, episode });

/** JSON Schema supplied to agy for the final structured proposal. */
export const AI_PROPOSAL_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'action',
    'closeGroupId',
    'title',
    'strategyLabel',
    'direction',
    'confidence',
    'marketAssessment',
    'thesis',
    'takeProfitCondition',
    'invalidationCondition',
    'riskNotes',
    'legs',
  ],
  properties: {
    action: { type: 'string', enum: ['open', 'close', 'hold', 'wait'], description: '单一最佳动作：open/close/hold/wait' },
    closeGroupId: { type: 'string', maxLength: 32, description: '仅 action=close 时填目标组合编号或 all，其余填 ""' },
    title: { type: 'string', minLength: 1, maxLength: 120, description: '≤24字，一句点明动作与核心结构' },
    strategyLabel: { type: 'string', minLength: 1, maxLength: 120, description: '≤12字，简短标准策略名' },
    direction: { type: 'string', enum: ['bullish', 'bearish', 'neutral', 'volatility'], description: '市场方向观点' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: '置信度' },
    marketAssessment: { type: 'string', minLength: 1, maxLength: 600, description: '≤60字，1-2句关键曲面或价格事实，不复述行情表' },
    thesis: { type: 'string', minLength: 1, maxLength: 600, description: '≤70字，1-2句核心决策理由，不重复 marketAssessment' },
    takeProfitCondition: { type: 'string', minLength: 1, maxLength: 300, description: '≤35字，可核对止盈线；wait/已触发 close 填「不适用」' },
    invalidationCondition: { type: 'string', minLength: 1, maxLength: 300, description: '≤35字，可核对止损或观察条件；无需补充填「不适用」' },
    riskNotes: { type: 'string', minLength: 1, maxLength: 300, description: '≤35字，1条最核心实操风险；无特殊风险填「无额外风险」' },
    legs: {
      type: 'array',
      minItems: 0,
      maxItems: CUSTOM_MAX_LEGS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['symbol', 'side', 'qty', 'rationale'],
        properties: {
          symbol: { type: 'string', minLength: 10, maxLength: 64 },
          side: { type: 'string', enum: ['Buy', 'Sell'] },
          qty: { type: 'string', minLength: 1, maxLength: 16 },
          rationale: { type: 'string', maxLength: 160, description: '≤16字，只写该腿角色，不重复合约名与方向' },
        },
      },
    },
  },
};

const stripControls = (text: string): string => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();

/** Truncates UTF-16 strings without splitting a surrogate pair, keeping output length <= maxLen. */
export function truncateWithEllipsis(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return maxLen === 1 ? '…' : '';
  let head = text.slice(0, maxLen - 1);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}…`;
}

const cleanText = (value: unknown, name: string, maxLen: number, allowEmpty = false): string => {
  if (typeof value !== 'string') throw new Error(`AI 输出缺少有效字段 ${name}`);
  const cleaned = stripControls(value);
  if (!allowEmpty && !cleaned) throw new Error(`AI 输出字段 ${name} 不能为空`);
  return truncateWithEllipsis(cleaned, maxLen);
};

/** Strictly validates and normalizes the structured JSON output produced by agy. */
export function parseAiModelOutput(raw: unknown): AiModelOutput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('AI 输出不是 JSON 对象');
  const item = raw as Record<string, unknown>;
  const action = item.action;
  if (typeof action !== 'string' || !AI_ACTIONS.includes(action as AiAction)) throw new Error(`AI 输出 action 无效：${String(action)}`);
  const direction = item.direction;
  if (typeof direction !== 'string' || !AI_DIRECTIONS.includes(direction as AiDirection)) throw new Error(`AI 输出 direction 无效：${String(direction)}`);
  const confidence = item.confidence;
  if (typeof confidence !== 'string' || !AI_CONFIDENCES.includes(confidence as AiConfidence)) throw new Error(`AI 输出 confidence 无效：${String(confidence)}`);
  if (!Array.isArray(item.legs)) throw new Error('AI 输出 legs 须为数组');
  if (item.legs.length > CUSTOM_MAX_LEGS) throw new Error(`AI 输出腿数超过上限 ${CUSTOM_MAX_LEGS}`);

  const legs: AiLegDraft[] = [];
  const seen = new Set<string>();
  if (action === 'open') {
    if (item.legs.length < 1) throw new Error('AI 建议开仓但未提供任何合约腿');
    for (const rawLeg of item.legs) {
      if (typeof rawLeg !== 'object' || rawLeg === null || Array.isArray(rawLeg)) throw new Error('AI 输出合约腿格式无效');
      const entry = rawLeg as Record<string, unknown>;
      const symbol = typeof entry.symbol === 'string' ? stripControls(entry.symbol).toUpperCase() : '';
      if (!OPTION_SYMBOL_RE.test(symbol)) throw new Error(`AI 输出合约名格式无效：${symbol || '(空)'}`);
      if (seen.has(symbol)) throw new Error(`AI 输出包含重复合约：${symbol}`);
      seen.add(symbol);
      const side = entry.side;
      if (side !== 'Buy' && side !== 'Sell') throw new Error(`AI 输出方向无效：${String(side)}`);
      const qtyRaw = typeof entry.qty === 'number' ? String(entry.qty) : typeof entry.qty === 'string' ? entry.qty.trim() : '';
      let qty: string;
      try {
        if (!QTY_RE.test(qtyRaw)) throw new Error('bad');
        qty = decimal(qtyRaw, 'positive');
      } catch {
        throw new Error(`AI 输出合约 ${symbol} 数量无效：${qtyRaw || '(空)'}`);
      }
      const rationale = typeof entry.rationale === 'string' ? cleanText(entry.rationale, 'legs[].rationale', 160, true) : '';
      legs.push({ symbol, side, qty, rationale });
    }
  }

  let closeGroupId: string | null = null;
  if (action === 'close' && item.closeGroupId !== undefined && item.closeGroupId !== null) {
    if (typeof item.closeGroupId !== 'string') throw new Error('AI 输出 closeGroupId 须为字符串');
    const cleaned = stripControls(item.closeGroupId);
    if (cleaned) {
      if (cleaned.toLowerCase() === 'all') closeGroupId = 'all';
      else if (!CLOSE_GROUP_ID_RE.test(cleaned)) throw new Error(`AI 输出 closeGroupId 格式无效：${cleaned}`);
      else closeGroupId = cleaned;
    }
  }

  return {
    action: action as AiAction,
    closeGroupId,
    title: cleanText(item.title, 'title', 120),
    strategyLabel: cleanText(item.strategyLabel, 'strategyLabel', 120),
    direction: direction as AiDirection,
    confidence: confidence as AiConfidence,
    marketAssessment: cleanText(item.marketAssessment, 'marketAssessment', 600),
    thesis: cleanText(item.thesis, 'thesis', 600),
    takeProfitCondition: cleanText(item.takeProfitCondition, 'takeProfitCondition', 300),
    invalidationCondition: cleanText(item.invalidationCondition, 'invalidationCondition', 300),
    riskNotes: cleanText(item.riskNotes, 'riskNotes', 300),
    legs,
  };
}

/** Deterministic content fingerprint used to deduplicate Feishu notifications for identical proposals. */
export function proposalFingerprint(
  action: AiAction,
  legs: readonly Pick<AiLegDraft, 'symbol' | 'side' | 'qty'>[],
  closeGroupId?: string | null,
): string {
  const canonical = legs
    .map(leg => `${leg.symbol}|${leg.side}|${decimal(leg.qty, 'positive')}`)
    .sort();
  const payload = action === 'close' && closeGroupId ? [action, canonical, closeGroupId] : [action, canonical];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

/** Validates an incoming POST /api/options/ai/settings request body against hard service bounds. */
export function parseAiSettingsInput(
  body: unknown,
  hardLimits: { maxRiskUsd: number; maxMarginUsd: number },
): { expectedRevision: number; settings: AiSettings } {
  const raw = exactKeys(body, [
    'expectedRevision',
    'enabled',
    'intervalMinutes',
    'notifyFeishu',
    'allowNakedShort',
    'maxRiskUsd',
    'maxMarginUsd',
    'defaultQty',
    'model',
    'effort',
    'timeoutSeconds',
  ]);
  const expectedRevision = raw.expectedRevision;
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new ContractError(400, 'invalid_value', 'expectedRevision 须为非负整数');
  }
  for (const key of ['enabled', 'notifyFeishu', 'allowNakedShort'] as const) {
    if (typeof raw[key] !== 'boolean') throw new ContractError(400, 'invalid_value', `${key} 须为 true / false`);
  }
  const intervalMinutes = raw.intervalMinutes;
  if (typeof intervalMinutes !== 'number' || !Number.isInteger(intervalMinutes) || intervalMinutes < 30 || intervalMinutes > 1440) {
    throw new ContractError(400, 'invalid_value', '定时分析间隔须为 30 到 1440 之间的整数（分钟）');
  }
  const timeoutSeconds = raw.timeoutSeconds;
  if (typeof timeoutSeconds !== 'number' || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 600) {
    throw new ContractError(400, 'invalid_value', '单次分析超时须为 30 到 600 之间的整数（秒）');
  }
  const optionalLimit = (value: unknown, hard: number, label: string): number | null => {
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new ContractError(400, 'invalid_value', `${label}须为正数或留空`);
    }
    if (value > hard) {
      throw new ContractError(400, 'invalid_value', `${label}不能高于账户配置上限 ${hard} USD`);
    }
    return value;
  };
  const maxRiskUsd = optionalLimit(raw.maxRiskUsd, hardLimits.maxRiskUsd, 'AI 最大亏损上限');
  const maxMarginUsd = optionalLimit(raw.maxMarginUsd, hardLimits.maxMarginUsd, 'AI 保证金上限');
  const qtyText = typeof raw.defaultQty === 'string' ? raw.defaultQty.trim() : '';
  if (!QTY_RE.test(qtyText) || !(Number(qtyText) > 0) || Number(qtyText) > 1_000) {
    throw new ContractError(400, 'invalid_value', '默认参考数量须为不超过 1000 的正数（最多 8 位小数）');
  }
  let model: string | null = null;
  if (raw.model !== null) {
    if (typeof raw.model !== 'string' || !MODEL_SLUG_RE.test(raw.model.trim())) {
      throw new ContractError(400, 'invalid_value', '模型名称只能包含字母、数字与常见分隔符（1–80 字符）');
    }
    model = raw.model.trim();
  }
  let effort: AiEffort | null = null;
  if (raw.effort !== null) {
    if (typeof raw.effort !== 'string' || !AI_EFFORTS.includes(raw.effort as AiEffort)) {
      throw new ContractError(400, 'invalid_value', '推理档位须为 low / medium / high / xhigh / max 或默认');
    }
    effort = raw.effort as AiEffort;
  }
  return {
    expectedRevision,
    settings: {
      enabled: raw.enabled as boolean,
      intervalMinutes,
      notifyFeishu: raw.notifyFeishu as boolean,
      allowNakedShort: raw.allowNakedShort as boolean,
      maxRiskUsd,
      maxMarginUsd,
      defaultQty: decimal(qtyText, 'positive'),
      model,
      effort,
      timeoutSeconds,
    },
  };
}
