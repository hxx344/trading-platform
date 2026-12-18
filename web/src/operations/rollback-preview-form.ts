// Input and response shaping for the read-only rollback preview in the update dialog.
import { ROLLBACK_VERDICTS, type RollbackItem, type RollbackPreview, type RollbackPreviewReport, type RollbackSource, type RollbackVerdict } from '../../../src/service/rollback-preview-types.ts';

export const ROLLBACK_VERDICT_LABELS: Record<RollbackVerdict, string> = {
  blocking: '阻塞', unknown: '未知', manual: '需人工前置', compatible: '兼容',
};

export function rollbackPreviewPath(target: string): string {
  return `/api/update/rollback-preview?target=${encodeURIComponent(target.trim())}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isSource = (value: unknown): value is RollbackSource => isRecord(value) && isText(value.file) && isText(value.section);
const isItem = (value: unknown): value is RollbackItem => isRecord(value) && isText(value.id) && isText(value.before)
  && ROLLBACK_VERDICTS.includes(value.verdict as RollbackVerdict) && isText(value.title) && isText(value.detail)
  && isTexts(value.steps) && isTexts(value.evidence) && Array.isArray(value.sources) && value.sources.every(isSource);

/** A malformed answer is a failed preview, never something the page partially interprets as compatible. */
export function parseRollbackPreview(raw: unknown): RollbackPreview {
  if (!isRecord(raw) || typeof raw.supported !== 'boolean' || !isText(raw.current) || !isText(raw.target)
      || !isText(raw.reviewedThrough)) throw new Error('回退兼容性预览的应答无法识别');
  if (!raw.supported) {
    if (!isText(raw.reason)) throw new Error('回退兼容性预览的应答无法识别');
    return {
      supported: false,
      current: raw.current,
      target: raw.target,
      reviewedThrough: raw.reviewedThrough,
      reason: raw.reason,
    };
  }
  const counts = raw.counts;
  if (!ROLLBACK_VERDICTS.includes(raw.overall as RollbackVerdict) || !isRecord(counts)
      || !ROLLBACK_VERDICTS.every(verdict => Number.isInteger(counts[verdict]) && Number(counts[verdict]) >= 0)
      || !Array.isArray(raw.items) || !raw.items.every(isItem) || typeof raw.checkedAt !== 'number' || !Number.isFinite(raw.checkedAt)) {
    throw new Error('回退兼容性预览的应答无法识别');
  }
  // The headline and counts must agree with the items, or the page could show "compatible" over a blocking item.
  const items: RollbackItem[] = raw.items;
  const actual = Object.fromEntries(ROLLBACK_VERDICTS.map(verdict => [verdict, items.filter(item => item.verdict === verdict).length])) as Record<RollbackVerdict, number>;
  const overall = ROLLBACK_VERDICTS.find(verdict => verdict !== 'compatible' && actual[verdict] > 0) ?? 'compatible';
  if (ROLLBACK_VERDICTS.some(verdict => counts[verdict] !== actual[verdict]) || raw.overall !== overall) {
    throw new Error('回退兼容性预览的应答无法识别');
  }
  return {
    supported: true,
    current: raw.current,
    target: raw.target,
    reviewedThrough: raw.reviewedThrough,
    overall,
    counts: actual,
    items,
    checkedAt: raw.checkedAt,
  };
}

/** api() words a GET timeout as an automatic retry; this panel only reads on demand. */
export function rollbackErrorText(cause: unknown): string {
  const timeout = cause instanceof Error && (cause.name === 'TimeoutError' || (cause.cause instanceof Error && cause.cause.name === 'TimeoutError') || cause.message.includes('稍后自动重试') || (cause as { status?: unknown }).status === 504);
  if (timeout) return '读取超时，请点击「预览」重试';
  return cause instanceof Error ? cause.message : String(cause);
}

export function rollbackOverallText(report: RollbackPreviewReport): string {
  if (report.overall === 'blocking') return `有 ${report.counts.blocking} 项阻塞；完成处理前不要回退`;
  if (report.overall === 'unknown') return `有 ${report.counts.unknown} 项无法只读确认，请先人工核对`;
  if (report.overall === 'manual') return `回退前需完成 ${report.counts.manual} 项人工步骤`;
  return report.items.length ? '跨过约束的当前状态均满足兼容条件' : '规则表未登记约束，仍须核对模块文档';
}
