/** Coalescing mailbox. Requests during a pass survive until its next drain. */
export interface LoopContext {
  stopped(): boolean;
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

export function mailbox() {
  const pending = new Set<string>();
  let sleeper: AbortController | undefined;
  return {
    push(key: string) { pending.add(key); sleeper?.abort(); },
    drain() { const batch = new Set(pending); pending.clear(); return batch; },
    async wait(context: LoopContext, ms: number) {
      if (pending.size || ms <= 0 || context.stopped()) return;
      sleeper = new AbortController();
      try { await context.pause(ms, sleeper.signal); } finally { sleeper = undefined; }
    },
  };
}
