// Entropy 下单复用的授权核对结果（docs/dexspread.md 第 34 节）。
// 只记现用凭据最近一次成功的核对；按核对发出前的时刻计龄（L209），过了 freshMs 或被清掉就不能再用。
// 发送那一刻的守卫看的是此刻最新的结果，所以后台补核在途时不会让已准备好的单失效，只有它确实失败（clear）才拦下。

export interface AgentProofContext<K> {
  /** 两份凭据是否同一个（主账户与私钥都相同）。 */
  same(left: K | undefined, right: K): boolean;
  /** 此刻的现用凭据。 */
  current(): K | undefined;
  /** 此刻的凭据代次（录入、移除都会加一）。 */
  revision(): number | undefined;
  /** 这份凭据有没有尚未恢复的核对失败。 */
  failed(key: K): boolean;
  stopped(): boolean;
  now(): number;
}

interface Proof<K> { key: K; revision: number | undefined; at: number; seq: number; requireValid: () => void }

export function createAgentProofCache<K>(ctx: AgentProofContext<K>, { freshMs, refreshMs }: { freshMs: number; refreshMs: number }) {
  let proof: Proof<K> | null = null;
  let flight: { key: K; verified: Promise<() => void> } | null = null;
  /** 观测到明确拒绝时已发出的最大核对序号：序号不大于它的成功不再记下（L209）。用单调序号而不是墙钟，时钟回拨不影响。 */
  let deniedSeq = -Infinity;

  function usable(key: K): Proof<K> | null {
    const hit = proof;
    if (!hit || ctx.stopped() || !ctx.same(hit.key, key) || !ctx.same(ctx.current(), key)) return null;
    if (hit.revision !== ctx.revision() || ctx.failed(key) || hit.seq <= deniedSeq) return null;
    const age = ctx.now() - hit.at;
    return age >= 0 && age < freshMs ? hit : null;
  }
  /** 发送那一刻再看最新的结果：不可用就不发；有效期照旧同步检查。 */
  const guard = (key: K) => () => {
    const hit = usable(key);
    if (!hit) throw new Error('Entropy 授权核对已失效或过期，本次没有发出');
    hit.requireValid();
  };
  /** 现用凭据该不该补一次核对：没有核对在途、没有待重试的失败，且结果已满 refreshMs 或没有。 */
  function needsRefresh(key: K): boolean {
    if (ctx.stopped() || flight || !ctx.same(ctx.current(), key) || ctx.failed(key)) return false;
    const hit = usable(key);
    return !hit || ctx.now() - hit.at >= refreshMs;
  }

  return {
    /** 现用凭据一次成功的核对；at 是那次核对发出前的时刻，seq 是它的发出序号（单调递增）。 */
    record(key: K, revision: number | undefined, at: number, seq: number, requireValid: () => void): void {
      proof = seq <= deniedSeq ? null : { key, revision, at, seq, requireValid };
    },
    clear(): void { proof = null; flight = null; },
    /** 观测到明确拒绝：清掉记住的结果与在途核对；序号不大于 seq（此刻已发出）的核对即使随后成功也不再记下。 */
    deny(seq: number): void { proof = null; flight = null; deniedSeq = Math.max(deniedSeq, seq); },
    /** 登记一次现用凭据的核对在途，结束后自动撤下。 */
    track(key: K, verified: Promise<() => void>): void {
      const entry = { key, verified };
      flight = entry;
      const settle = () => { if (flight === entry) flight = null; };
      verified.then(settle, settle);
    },
    usable: (key: K) => usable(key) !== null,
    guard,
    needsRefresh,
    /**
     * 同步快路径取守卫：仅在已有可用核对结果时立即返回 guard(key)（满 refreshMs 时顺带触发不阻塞的后台补核）；
     * 否则返回 null，由调用方回退原异步 acquire()。
     */
    tryAcquireSync(key: K, refresh?: () => void): (() => void) | null {
      if (!usable(key)) return null;
      if (refresh && needsRefresh(key)) {
        try {
          refresh();
        } catch {
          // 后台补核同步异常不得中断当前仍有效的授权守卫；若补核已调 clear()/deny()，后续 guard() 会照常拦截。
        }
      }
      return guard(key);
    },
    /**
     * 下单要的守卫：结果可用就直接给（满 refreshMs 时顺带 refresh 一次），否则等同一凭据在途的那次，再否则 start 当场核对。
     */
    acquire(key: K, start: () => Promise<() => void>, refresh: () => void, signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) {
        return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
      }
      if (usable(key)) {
        if (needsRefresh(key)) refresh();
        return Promise.resolve(guard(key));
      }
      const pending = flight;
      if (pending && ctx.same(pending.key, key) && ctx.same(ctx.current(), key)) {
        if (!signal) return pending.verified;
        return new Promise<() => void>((resolve, reject) => {
          const onAbort = () => {
            reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          pending.verified.then(
            value => {
              signal.removeEventListener('abort', onAbort);
              resolve(value);
            },
            error => {
              signal.removeEventListener('abort', onAbort);
              reject(error);
            },
          );
        });
      }
      return start();
    },
  };
}
