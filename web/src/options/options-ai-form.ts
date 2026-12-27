// Pure, DOM-free helpers and validation for the Options AI proposal tab (tested in test/options-ai-form.test.ts).
import { parseOptionSymbolMeta } from './options-form.ts';
import type {
  AiAction,
  AiConfidence,
  AiDirection,
  AiEffort,
  AiProposalRecord,
  AiProposalStatus,
  AiRunRecord,
  AiRunStatus,
  AiSettings,
  AiTrackedGroupSummary,
  CustomComboEvaluation,
} from './options-ai-types.ts';
import type { CustomRiskType, Preview } from './options-types.ts';

export const OPTIONS_AI_PATH = '/api/options/ai';
export { OPTIONS_AI_NOTICE_MS, OPTIONS_AI_NOTICE_PATH, clearNoticeOnError, optionsAiNoticeText } from './options-ai-notice.ts';
export const OPTIONS_AI_REFRESH_PATH = '/api/options/ai/refresh';
export const OPTIONS_AI_CANCEL_PATH = '/api/options/ai/cancel';
export const OPTIONS_AI_SETTINGS_PATH = '/api/options/ai/settings';
export const optionsAiIgnorePath = (proposalId: string): string => `/api/options/ai/proposals/${encodeURIComponent(proposalId)}/ignore`;

/** A preview itself can make the engine busy. Only a new preview requires live admission. */
export function aiPlanAccess(data: {
  available: boolean; requestedAt: number; now: number; account: { busy: boolean };
  latest: { proposal: Pick<AiProposalRecord, 'id' | 'status' | 'expiresAt'>; live: { executable: boolean; blockers: string[] } } | null;
} | null, stale: boolean, now: number) {
  const serverNow = data ? data.now + Math.max(0, now - data.requestedAt) : 0;
  const proposal = data?.latest?.proposal;
  const live = data?.latest?.live;
  // evaluateProposalLive includes the busy blocker whenever this same snapshot reports account.busy.
  const busyOnly = data?.account.busy && live?.blockers.length === 1;
  const activeId = !stale && data?.available && now >= data.requestedAt && proposal?.status === 'active'
    && serverNow < proposal.expiresAt && (live?.executable || busyOnly) ? proposal.id : null;
  return { serverNow, activeId, canStart: activeId !== null && !!live?.executable };
}

export const AI_EFFORT_OPTIONS: readonly { value: '' | AiEffort; label: string }[] = [
  { value: '', label: '默认' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
];

export const AI_ACTION_LABEL: Record<AiAction, string> = {
  open: '建议开仓',
  close: '建议平仓',
  hold: '继续持有',
  wait: '暂且观望',
};

export const AI_DIRECTION_LABEL: Record<AiDirection, string> = {
  bullish: '偏多',
  bearish: '偏空',
  neutral: '中性震荡',
  volatility: '波动率结构',
};

export const AI_CONFIDENCE_LABEL: Record<AiConfidence, string> = {
  high: '高置信',
  medium: '中置信',
  low: '低置信',
};

export const AI_STATUS_LABEL: Record<AiProposalStatus, string> = {
  active: '待确认',
  invalid: '风控拦截',
  ignored: '已忽略',
  executed: '已提交执行',
  superseded: '已被新提案替代',
  expired: '已过期',
};

export const AI_RISK_TYPE_LABEL: Record<CustomRiskType, string> = {
  defined: '限定风险',
  calendar_covered: '跨期覆盖',
  naked_short: '含裸卖腿',
};

export const AI_RUN_STATUS_LABEL: Record<AiRunStatus, string> = {
  running: '分析中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已中止',
  auth_expired: '凭据过期',
};

/** Builds the POST /api/options/plans body for an actionable AI proposal (never sends raw legs from client). */
export function aiPlanBody(
  proposal: Pick<AiProposalRecord, 'id' | 'output'>,
  targetGroupId?: string | null,
): Record<string, unknown> | null {
  if (proposal.output.action === 'open') return { operation: 'open', mode: 'ai_custom', proposalId: proposal.id };
  if (proposal.output.action === 'close') {
    const groupId = targetGroupId ?? (proposal.output.closeGroupId && proposal.output.closeGroupId !== 'all' ? proposal.output.closeGroupId : null);
    return groupId ? { operation: 'close', groupId } : { operation: 'close' };
  }
  return null;
}

export function aiCloseTargetLabel(closeGroupId: string | null | undefined): string {
  if (closeGroupId === 'all') return '全部剩余跟踪组合（逐组手动确认）';
  if (closeGroupId) return `组合 #${closeGroupId}`;
  return '当前跟踪组合';
}

/** Single-expiry open proposals can reuse the standard expiry PayoffChart; cross-expiry combos cannot. */
export function aiCanShowPayoff(
  proposal: Pick<AiProposalRecord, 'output'>,
  evaluation: CustomComboEvaluation | null,
): evaluation is CustomComboEvaluation {
  return proposal.output.action === 'open' && evaluation !== null && !evaluation.crossExpiry && evaluation.legs.length > 0;
}

export function aiPayoffPreview(evaluation: CustomComboEvaluation): Pick<Preview, 'netCreditUsd' | 'legs' | 'index' | 'unboundedLoss'> {
  return {
    netCreditUsd: evaluation.estimatedNetUsd,
    legs: evaluation.legs,
    index: evaluation.index,
    unboundedLoss: evaluation.unboundedLoss,
  };
}

export interface AiSettingsDraft {
  enabled: boolean;
  intervalMinutes: string;
  notifyFeishu: boolean;
  allowNakedShort: boolean;
  maxRiskUsd: string;
  maxMarginUsd: string;
  defaultQty: string;
  model: string;
  effort: '' | AiEffort;
  timeoutSeconds: string;
}

export function aiSettingsToDraft(settings: AiSettings): AiSettingsDraft {
  return {
    enabled: settings.enabled,
    intervalMinutes: String(settings.intervalMinutes),
    notifyFeishu: settings.notifyFeishu,
    allowNakedShort: settings.allowNakedShort,
    maxRiskUsd: settings.maxRiskUsd === null ? '' : String(settings.maxRiskUsd),
    maxMarginUsd: settings.maxMarginUsd === null ? '' : String(settings.maxMarginUsd),
    defaultQty: settings.defaultQty,
    model: settings.model ?? '',
    effort: settings.effort ?? '',
    timeoutSeconds: String(settings.timeoutSeconds),
  };
}

export function aiDraftDirty(draft: AiSettingsDraft, base: AiSettings): boolean {
  const initial = aiSettingsToDraft(base);
  return (Object.keys(initial) as (keyof AiSettingsDraft)[]).some(key => draft[key] !== initial[key]);
}

const QTY_RE = /^\d{1,4}(\.\d{1,8})?$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

export function parseAiSettingsDraft(
  draft: AiSettingsDraft,
  expectedRevision: number,
  hardLimits: { maxRiskUsd: number; maxMarginUsd: number },
): { body: Record<string, unknown> } | { error: string } {
  const intervalText = draft.intervalMinutes.trim();
  if (!/^\d+$/.test(intervalText)) return { error: '定时分析间隔须为 30 到 1440 的整数（分钟）' };
  const intervalMinutes = Number(intervalText);
  if (intervalMinutes < 30 || intervalMinutes > 1440) return { error: '定时分析间隔须为 30 到 1440 的整数（分钟）' };

  const timeoutText = draft.timeoutSeconds.trim();
  if (!/^\d+$/.test(timeoutText)) return { error: '单次超时须为 30 到 600 的整数（秒）' };
  const timeoutSeconds = Number(timeoutText);
  if (timeoutSeconds < 30 || timeoutSeconds > 600) return { error: '单次超时须为 30 到 600 的整数（秒）' };

  const parseCap = (text: string, hard: number, label: string): { value: number | null } | { error: string } => {
    const trimmed = text.trim();
    if (trimmed === '') return { value: null };
    if (!/^\d+(\.\d+)?$/.test(trimmed)) return { error: `${label}须为正数或留空` };
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return { error: `${label}须为正数或留空` };
    if (num > hard) return { error: `${label}不能高于账户上限 ${hard} USD` };
    return { value: num };
  };
  const riskCap = parseCap(draft.maxRiskUsd, hardLimits.maxRiskUsd, 'AI 最大亏损上限');
  if ('error' in riskCap) return riskCap;
  const marginCap = parseCap(draft.maxMarginUsd, hardLimits.maxMarginUsd, 'AI 保证金上限');
  if ('error' in marginCap) return marginCap;

  const qtyText = draft.defaultQty.trim();
  if (!QTY_RE.test(qtyText) || !(Number(qtyText) > 0) || Number(qtyText) > 1_000) {
    return { error: '默认参考数量须为不超过 1000 的正数（最多 8 位小数）' };
  }
  const modelText = draft.model.trim();
  if (modelText !== '' && !MODEL_RE.test(modelText)) {
    return { error: '模型名称仅允许字母、数字与常见分隔符（1–80 字符）' };
  }

  return {
    body: {
      expectedRevision,
      enabled: draft.enabled,
      intervalMinutes,
      notifyFeishu: draft.notifyFeishu,
      allowNakedShort: draft.allowNakedShort,
      maxRiskUsd: riskCap.value,
      maxMarginUsd: marginCap.value,
      defaultQty: qtyText.replace(/^0+(?=\d)/, ''),
      model: modelText === '' ? null : modelText,
      effort: draft.effort === '' ? null : draft.effort,
      timeoutSeconds,
    },
  };
}

export function formatDte(expiry: number, now: number): string {
  const days = (expiry - now) / 86_400_000;
  if (!Number.isFinite(days)) return '--';
  if (days < 1) return `${Math.max(0, Math.round(days * 24))}h`;
  return `${days.toFixed(1)}d`;
}

const PLACEHOLDER_NOTES = new Set([
  '',
  '无',
  '暂无',
  '无额外风险',
  '无特殊风险',
  '无明显风险',
  '不适用',
  '无需补充',
  '已满足',
  '已达成',
  '已触发',
  '略',
  '-',
  '--',
  '—',
  'n/a',
  'na',
  'none',
  'null',
]);

/** Identifies boilerplate/empty placeholder strings so non-actionable boxes stay hidden. */
export function isPlaceholderNote(text: string | null | undefined): boolean {
  if (!text) return true;
  const normalized = text.trim().replace(/[。！!；;.\s]+$/g, '').toLowerCase();
  return PLACEHOLDER_NOTES.has(normalized);
}

/** Condenses verbose or legacy long-form proposal prose into a clean scannable snippet. */
export function summarizeProposalText(
  text: string | null | undefined,
  maxChars: number,
): { preview: string; full: string; truncated: boolean } {
  const full = (text ?? '').replace(/\r\n?/g, '\n').trim();
  const compact = full.replace(/\s+/g, ' ').trim();
  if (!compact) return { preview: '', full: '', truncated: false };
  const limit = Math.max(8, Math.floor(maxChars));
  if (compact.length <= limit) return { preview: compact, full, truncated: false };

  const head = compact.slice(0, limit);
  const minCut = Math.floor(limit * 0.45);
  let cut = -1;
  for (let i = head.length - 1; i >= minCut; i -= 1) {
    const ch = head[i];
    if (ch === '。' || ch === '；' || ch === '！' || ch === '？' || ch === ';') {
      cut = i + 1;
      break;
    }
    if (ch === '.' && (i + 1 === compact.length || compact[i + 1] === ' ')) {
      cut = i + 1;
      break;
    }
  }
  let fallback = compact.slice(0, limit - 1);
  if (/[\uD800-\uDBFF]$/.test(fallback)) fallback = fallback.slice(0, -1);
  const preview = cut > 0 ? head.slice(0, cut).trim() : `${fallback.trimEnd()}…`;
  return { preview, full, truncated: true };
}

/** Formats proposal remaining validity without forcing UTC clock arithmetic. */
export function formatAiExpiryRemaining(expiresAt: number, now: number): { text: string; expired: boolean } {
  const leftMs = expiresAt - now;
  if (!Number.isFinite(leftMs)) return { text: '--', expired: false };
  if (leftMs <= 0) return { text: '已过期', expired: true };
  if (leftMs < 60_000) return { text: '剩 <1m', expired: false };
  if (leftMs < 3_600_000) return { text: `剩 ${Math.round(leftMs / 60_000)}m`, expired: false };
  if (leftMs < 86_400_000) return { text: `剩 ${Math.round(leftMs / 3_600_000)}h`, expired: false };
  return { text: `剩 ${(leftMs / 86_400_000).toFixed(1)}d`, expired: false };
}

/** Formats a Bybit BTC option symbol into a scannable title (e.g. "15NOV26 · 102,000 C") + raw symbol subtitle. */
export function formatAiLegLabel(
  symbol: string,
  liveExpiry?: number | null,
  liveStrike?: number | null,
  now?: number,
): { title: string; subtitle: string; dte: string | null } {
  const meta = parseOptionSymbolMeta(symbol);
  const expiry = liveExpiry ?? meta?.expiryMs ?? null;
  const dte = expiry !== null && now !== undefined ? formatDte(expiry, now) : null;
  if (!meta) return { title: symbol, subtitle: '', dte };
  const strike = liveStrike ?? meta.strike;
  const typeTag = meta.optionType === 'Call' ? 'C' : 'P';
  return {
    title: `${meta.expiryTag} · ${strike.toLocaleString('en-US')} ${typeTag}`,
    subtitle: symbol,
    dte,
  };
}

/** Resolves which currently tracked groups a close proposal targets. */
export function matchCloseTargetGroups<T extends Pick<AiTrackedGroupSummary, 'groupId'>>(
  proposal: Pick<AiProposalRecord, 'output'>,
  trackedGroups: readonly T[],
): T[] {
  if (proposal.output.action !== 'close') return [];
  const target = proposal.output.closeGroupId;
  if (target === 'all') return [...trackedGroups];
  if (target) return trackedGroups.filter(group => group.groupId === target);
  return trackedGroups.length === 1 ? [trackedGroups[0]!] : [];
}

/** Concise one-line summary for the collapsed AI settings panel header. */
export function formatAiSettingsSummary(settings: AiSettings, revision: number): string {
  const sched = settings.enabled ? `定时 ${settings.intervalMinutes}m` : '定时关';
  const naked = settings.allowNakedShort ? '允许裸卖' : '禁裸卖';
  return `${sched} · ${naked} · 修订 #${revision}`;
}

/** Resolves effective proposal status accounting for server-side expiry without mutating the stored record. */
export function effectiveAiProposalStatus(
  proposal: Pick<AiProposalRecord, 'status' | 'expiresAt'>,
  serverNow: number,
): AiProposalStatus {
  if (proposal.status === 'active' && Number.isFinite(serverNow) && serverNow >= proposal.expiresAt) return 'expired';
  return proposal.status;
}

/** Formats a UTC timestamp down to seconds for read-only historical snapshots. */
export function formatAiUtcSeconds(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return '未记录';
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** Formats saved BTC index snapshot metadata verbatim without falling back to live market prices. */
export function formatAiSnapshotSummary(
  snapshotIndex: number | null,
  snapshotAt: number | null,
): { hasSnapshot: boolean; indexText: string; atText: string } {
  const hasSnapshot = typeof snapshotIndex === 'number' && Number.isFinite(snapshotIndex);
  return {
    hasSnapshot,
    indexText: hasSnapshot
      ? snapshotIndex.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : '未记录',
    atText: formatAiUtcSeconds(snapshotAt),
  };
}

/** Matches a historical proposal's runId against the currently retained runs list; explicitly flags pruned runs. */
export function resolveProposalRun(
  proposal: Pick<AiProposalRecord, 'runId'>,
  runs: readonly AiRunRecord[],
): { found: true; run: AiRunRecord } | { found: false; runId: string; missingLabel: '运行记录已清理' } {
  const run = runs.find(item => item.id === proposal.runId);
  if (run) return { found: true, run };
  return { found: false, runId: proposal.runId, missingLabel: '运行记录已清理' };
}

/** Explains a historical proposal's taskId link honestly (handling close-all partial tracking and zero-fill reopen). */
export function describeProposalTaskLink(
  proposal: Pick<AiProposalRecord, 'status' | 'taskId' | 'output'>,
): { taskId: string | null; note: string } {
  if (proposal.taskId) {
    if (proposal.output.action === 'close' && proposal.output.closeGroupId === 'all') {
      return {
        taskId: proposal.taskId,
        note: 'close-all 分次平仓仅记录最后一次提交的任务编号，更早分批平仓请到「组合执行」核对。',
      };
    }
    return {
      taskId: proposal.taskId,
      note: '已记录关联执行任务，可点击前往「组合执行」核对委托与成交。',
    };
  }
  if (proposal.output.action === 'hold' || proposal.output.action === 'wait') {
    return { taskId: null, note: '无执行任务（持有 / 观望提案不触发下单）。' };
  }
  if (proposal.status === 'invalid') {
    return { taskId: null, note: '无执行任务（生成时已被服务端风控拦截，未提交执行）。' };
  }
  if (proposal.output.action === 'close' && proposal.output.closeGroupId === 'all') {
    return {
      taskId: null,
      note: '当前无关联任务编号（尚未全部提交、close-all 仅完成部分组平仓，或曾提交但零成交失败/停止后已恢复；历史尝试请到「组合执行」核对）。',
    };
  }
  return {
    taskId: null,
    note: '当前无关联任务编号（尚未执行，或曾提交但零成交失败/停止后已恢复；历史尝试请到「组合执行」核对）。',
  };
}

/** Dynamic blocking reason for the Options AI "立即分析" button; null when ready to start. */
export function aiRefreshBlocker(input: {
  stale: boolean;
  staleReason: string;
  busyAction: string | null;
  available: boolean;
  storeError: string | null;
  marketStale: boolean;
}): string | null {
  if (input.busyAction === 'refresh') return '正在启动分析';
  if (input.busyAction !== null) return '另一项操作进行中';
  const reasons: string[] = [];
  if (!input.available) reasons.push(input.storeError ? `AI 提案存储不可用：${input.storeError}` : 'AI 提案存储不可用');
  if (input.stale) reasons.push(input.staleReason || '数据陈旧，正在重新核对');
  if (input.marketStale) reasons.push('期权行情已过期，等待行情恢复后再分析');
  return reasons.length ? [...new Set(reasons)].join('；') : null;
}

/** Dynamic blocking reason for the Options AI "带入确认框开仓/平仓" CTA buttons; null when ready. */
export function aiProposalPlanBlocker(
  data: {
    available: boolean;
    requestedAt: number;
    now: number;
    account: { busy: boolean };
    latest: {
      proposal: Pick<AiProposalRecord, 'id' | 'status' | 'expiresAt'> & { validationErrors?: readonly string[] };
      live: { executable: boolean; blockers: string[] };
    } | null;
  } | null,
  stale: boolean,
  staleReason: string,
  now: number,
  busyAction: string | null,
): string | null {
  if (busyAction === 'plan') return '正在生成交易方案';
  if (busyAction !== null) return '另一项操作进行中';
  if (!data) return '正在读取 AI 提案状态';
  if (stale) return staleReason || '提案数据陈旧，等待同步恢复后再带入确认框';
  if (!data.available) return 'AI 提案存储不可用';
  if (now < data.requestedAt) return '本地时钟回拨，请刷新重新核对提案状态';
  const proposal = data.latest?.proposal;
  const live = data.latest?.live;
  if (!proposal) return '当前暂无可用提案';
  if (proposal.status === 'invalid') {
    return proposal.validationErrors?.length
      ? `生成时已被风控拦截：${proposal.validationErrors.join('；')}`
      : '提案已被服务端风控拦截';
  }
  if (proposal.status !== 'active') return `提案状态为${AI_STATUS_LABEL[proposal.status]}，不可带入下单`;
  const serverNow = data.now + Math.max(0, now - data.requestedAt);
  if (serverNow >= proposal.expiresAt) return '提案已过期，请重新触发分析';
  if (!live?.executable) {
    if (live?.blockers?.length) return live.blockers.join('；');
    if (data.account.busy) return '有任务或订单未结束';
    return '当前暂不可带入下单';
  }
  return null;
}

/** Dynamic blocking reason for the Options AI "保存设置" button; null when dirty and ready to save. */
export function aiSettingsSaveBlocker(input: {
  stale: boolean;
  staleReason: string;
  dirty: boolean;
  busyAction: string | null;
  available: boolean;
}): string | null {
  if (input.busyAction === 'save') return '正在保存设置';
  if (input.busyAction !== null) return '另一项操作进行中';
  if (!input.available) return 'AI 提案存储不可用';
  if (input.stale) return input.staleReason || '数据陈旧，等待同步恢复后再保存';
  if (!input.dirty) return '尚未修改设置';
  return null;
}
