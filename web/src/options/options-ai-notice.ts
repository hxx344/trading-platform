// Lightweight navigation notice helpers for the Options AI tab. Keep imports type-only so App.tsx never pulls
// options-form.ts or options-ai-form.ts into the entry bundle (enforced by web/browser/loading.test.mjs).
import type { ResourceSnapshot } from '../live-resource.ts';
import type { OptionsAiNotice } from './options-ai-types.ts';
export const OPTIONS_AI_NOTICE_PATH = '/api/options/ai/notice';
/** The navigation reads the notice on every page, so it stays slow; the AI tab itself reads the full view. */
export const OPTIONS_AI_NOTICE_MS = 30_000;
/** A reminder that cannot be re-read is not shown: the last answer may be about a proposal that has since expired. */
export const clearNoticeOnError = (): boolean => true;
/** A paused or interrupted read needs a new server answer, including while the retry is loading. */
export function currentOptionsAiNotice(resource: ResourceSnapshot<OptionsAiNotice & { requestedAt: number }>, now: number): OptionsAiNotice | null {
  const { data } = resource;
  if (resource.status !== 'ready' || resource.receivedAt === null || !data?.pending) return null;
  const elapsed = now - data.requestedAt;
  return elapsed >= 0 && elapsed < data.pending.expiresAt - data.pending.now ? data : null;
}
/** The reminder beside the 期权 entry, or null when no proposal differs from the holdings. */
export const optionsAiNoticeText = (notice: { pending: { action: 'open' | 'close'; strategyLabel: string } | null } | null | undefined): string | null =>
  notice?.pending ? `新 AI 提案：${notice.pending.action === 'open' ? '建议开仓' : '建议平仓'} · ${notice.pending.strategyLabel}` : null;
