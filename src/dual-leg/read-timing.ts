/** Book read spacing and the timeout of one read; a read is never retried, the next round reads again. */
export const MARKET_READ_MS = 3_000;
export const MARKET_TIMEOUT_MS = 3_000;
/** Account reads are several signed calls per contract, so they get more time and run less often. */
export const POSITIONS_READ_MS = 15_000;
export const POSITIONS_TIMEOUT_MS = 10_000;

/** Maximum age of a REST book or a sample used by the spread rules. */
export const QUOTE_MAX_AGE_MS = 10_000;
/** Maximum lead of either book timestamp over the host clock. */
export const QUOTE_FUTURE_MS = 1_000;

/** One read bounded by its own timer as well as the abort signal, so a connector that ignores the signal cannot hold the round. */
export async function boundedRead<T>(read: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, fail) => {
    timer = setTimeout(() => { controller.abort(); fail(new Error(`读取超过 ${timeoutMs} 毫秒`)); }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try { return await Promise.race([read(controller.signal), deadline]); } finally { clearTimeout(timer); }
}
