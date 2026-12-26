import type { FundingHistoryPairRequest } from '../../../src/vendor/perpetual-funding-history.ts';
import { readAccessDenied } from '../live-resource.ts';

// Keep the browser's directory fingerprints out of both POST bodies and HTTP cache keys.
function wirePair({ base, longKey, shortKey, longListedAt, shortListedAt }: FundingHistoryPairRequest) {
  return { base, longKey, shortKey, ...(longListedAt == null ? {} : { longListedAt }),
    ...(shortListedAt == null ? {} : { shortListedAt }) };
}

const encoder = new TextEncoder();
const MAX_BYTES = 16 * 1024;
export const pairReadBudget = () => ({ bytes: MAX_BYTES });
type PairResult<R> = { report: R } | { error: string; isolated: boolean };

/** One serial tree per bounded registration, under its original deadline.
 * Never fan out a rate limit, outage or access denial. Keep replies separate:
 * a shared leg may have changed listing between two successful subreads. */
export async function readPairBatches<R>(
  pairs: FundingHistoryPairRequest[], signal: AbortSignal,
  body: (part: FundingHistoryPairRequest[]) => unknown,
  read: (part: FundingHistoryPairRequest[]) => Promise<R>,
  valid: (report: R) => boolean, budget: ReturnType<typeof pairReadBudget>,
  fits?: (pairs: FundingHistoryPairRequest[]) => boolean,
) {
  const results = new Map<FundingHistoryPairRequest, PairResult<R>>();
  const queue = [pairs];
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => { cancel = () => reject(new Error('Pair read aborted')); });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (queue.length) {
      const group = queue.shift()!;
      const part = group.map(wirePair);
      const bytes = encoder.encode(JSON.stringify(body(part))).byteLength;
      let status: number | undefined;
      try {
        signal.throwIfAborted();
        if (bytes > MAX_BYTES || (part.length > 1 && bytes > budget.bytes) || (fits && !fits(part))) status = 413;
        else {
          const report = await Promise.race([read(part), aborted]);
          if (!valid(report)) throw Error('Invalid pair report');
          for (const pair of group) results.set(pair, { report });
          continue;
        }
      } catch (cause) {
        if (readAccessDenied(cause)) throw cause;
        status = (cause as { status?: number } | null)?.status;
        if (status === 413 && part.length > 1) budget.bytes = Math.min(budget.bytes, bytes - 1);
        if (status !== 400 && status !== 413) {
          // An outage affects the remaining reads, not already completed siblings.
          if (!results.size) throw cause;
          for (const pair of [...group, ...queue.flat()]) results.set(pair, { error: '读取失败', isolated: false });
          break;
        }
      }
      if (group.length > 1) {
        const middle = Math.ceil(group.length / 2);
        queue.unshift(group.slice(0, middle), group.slice(middle));
      } else {
        results.set(group[0], { error: status === 413 ? '单个组合请求体过大' : '合约组合校验失败', isolated: true });
      }
    }
    return results;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
