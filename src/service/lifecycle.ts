// Deterministic LIFO lifecycle manager for the trading service.
// Every opened resource registers its cleanup hook immediately upon creation so:
// 1) Mid-startup failures roll back every already-opened resource in strict reverse registration (LIFO) order without
//    leaking file descriptors/locks or masking the original startup error;
// 2) Graceful shutdown drains active live strategies (supporting concurrent drain groups within TimeoutStopSec),
//    flushes pending alerts/settlement/tokens, and then closes all remaining non-runtime-owned resources in LIFO order.

export interface IsolatedStep {
  readonly label: string;
  readonly run: () => unknown;
}

export interface LifecycleError {
  readonly label: string;
  readonly error: string;
}

/** 顺序执行停机清理步骤并逐项隔离异常，确保单一模块排空或关闭抛错不会跳过后续模块的落盘、释放锁与停机清理。 */
export async function runIsolatedShutdownSteps(
  steps: ReadonlyArray<IsolatedStep>,
  log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): Promise<LifecycleError[]> {
  const errors: LifecycleError[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push({ label: step.label, error: msg });
      log(`停机清理 ${step.label} 失败：${msg}`);
    }
  }
  return errors;
}

export type LifecyclePhase = 'drain' | 'close';

export interface RegisterCleanupOptions {
  /** Shutdown phase: `'drain'` runs before alert/token flushes; `'close'` runs after flushes. Default `'close'`. */
  readonly phase?: LifecyclePhase;
  /**
   * True for resources whose close is owned by `runExecutor` once the service enters its runtime loop (e.g. `executor`
   * and `store`). They are closed on startup rollback (`mode: 'rollback'`) and skipped on normal `onStopped` shutdown.
   */
  readonly runtimeOwned?: boolean;
  /**
   * Optional concurrent group key: members sharing the same group key in a phase register immediately upon resource
   * creation (zero startup leak window) and execute concurrently via Promise.allSettled when the group is reached.
   */
  readonly parallelGroup?: string;
}

interface RegisteredEntry {
  readonly id: number;
  readonly label: string;
  readonly phase: LifecyclePhase;
  readonly runtimeOwned: boolean;
  readonly parallelGroup?: string;
  readonly run: () => unknown;
}

interface FlushEntry {
  readonly id: number;
  readonly label: string;
  readonly run: () => unknown;
}

export interface CloseAllOptions {
  /** `'rollback'` closes every registered resource (including runtimeOwned) in strict LIFO order, skipping flushes. */
  readonly mode?: 'shutdown' | 'rollback';
  /** Logger for isolated cleanup failures; defaults to stderr. */
  readonly log?: (line: string) => void;
}

export interface ServiceLifecycle {
  /** Registers a cleanup hook to be invoked in reverse registration (LIFO) order. */
  register(label: string, close: () => unknown, options?: RegisterCleanupOptions): void;
  /** Registers a concurrent drain group (runs members via Promise.allSettled during drain or rollback). */
  registerParallelDrain(groupLabel: string, items: ReadonlyArray<IsolatedStep>): void;
  /** Registers a flush step executed between `'drain'` and `'close'` during graceful shutdown (skipped on rollback). */
  registerFlush(label: string, run: () => unknown): void;
  /** Executes registered cleanup hooks deterministically and idempotently, isolating every error. */
  closeAll(options?: CloseAllOptions): Promise<LifecycleError[]>;
}

/** Creates a deterministic LIFO lifecycle tracker for a single service startup/shutdown cycle. */
export function createServiceLifecycle(): ServiceLifecycle {
  let nextId = 1;
  const entries: RegisteredEntry[] = [];
  const flushes: FlushEntry[] = [];
  const settledEntries = new Set<number>();
  const settledFlushes = new Set<number>();

  return {
    register(label, close, options = {}) {
      entries.push({
        id: nextId++,
        label,
        phase: options.phase ?? 'close',
        runtimeOwned: options.runtimeOwned ?? false,
        ...(options.parallelGroup !== undefined ? { parallelGroup: options.parallelGroup } : {}),
        run: () => close(),
      });
    },
    registerParallelDrain(groupLabel, items) {
      if (items.length === 0) return;
      const groupKey = `${groupLabel}#${nextId}`;
      for (const item of items) {
        entries.push({
          id: nextId++,
          label: item.label,
          phase: 'drain',
          runtimeOwned: false,
          parallelGroup: groupKey,
          run: item.run,
        });
      }
    },
    registerFlush(label, run) {
      flushes.push({ id: nextId++, label, run });
    },
    async closeAll(options = {}) {
      const mode = options.mode ?? 'shutdown';
      const log = options.log ?? (line => process.stderr.write(`${line}\n`));
      const batches: ReadonlyArray<IsolatedStep>[] = [];

      const takeEntry = (entry: RegisteredEntry, eligible: (candidate: RegisteredEntry) => boolean): void => {
        if (settledEntries.has(entry.id)) return;
        if (entry.parallelGroup === undefined) {
          settledEntries.add(entry.id);
          batches.push([{ label: entry.label, run: entry.run }]);
          return;
        }
        const groupMembers: IsolatedStep[] = [];
        for (const candidate of entries) {
          if (candidate.parallelGroup === entry.parallelGroup && !settledEntries.has(candidate.id) && eligible(candidate)) {
            settledEntries.add(candidate.id);
            groupMembers.push({ label: candidate.label, run: candidate.run });
          }
        }
        if (groupMembers.length > 0) batches.push(groupMembers);
      };

      if (mode === 'rollback') {
        const anyEntry = (): boolean => true;
        // Strict LIFO across every opened resource (including runtimeOwned); skip flushes because runtime never started.
        for (let i = entries.length - 1; i >= 0; i--) {
          takeEntry(entries[i]!, anyEntry);
        }
      } else {
        const isDrain = (candidate: RegisteredEntry): boolean => candidate.phase === 'drain' && !candidate.runtimeOwned;
        const isClose = (candidate: RegisteredEntry): boolean => candidate.phase === 'close' && !candidate.runtimeOwned;
        // 1. Drain phase in LIFO order while notifier and databases remain open.
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]!;
          if (isDrain(entry)) takeEntry(entry, isDrain);
        }
        // 2. Flush phase (alert outboxes, monitor settlement, read-token stats) in registration order.
        for (const flush of flushes) {
          if (settledFlushes.has(flush.id)) continue;
          settledFlushes.add(flush.id);
          batches.push([{ label: flush.label, run: flush.run }]);
        }
        // 3. Close phase in strict LIFO order, excluding runtime-owned handles closed by runExecutor.
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]!;
          if (isClose(entry)) takeEntry(entry, isClose);
        }
      }

      const errors: LifecycleError[] = [];
      for (const batch of batches) {
        if (batch.length === 1) {
          const step = batch[0]!;
          try {
            await step.run();
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            errors.push({ label: step.label, error: msg });
            log(`停机清理 ${step.label} 失败：${msg}`);
          }
          continue;
        }
        const settled = await Promise.allSettled(batch.map(item => Promise.resolve().then(() => item.run())));
        for (let i = 0; i < settled.length; i++) {
          const result = settled[i]!;
          if (result.status === 'rejected') {
            const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
            errors.push({ label: batch[i]!.label, error: msg });
            log(`停机清理 ${batch[i]!.label} 失败：${msg}`);
          }
        }
      }
      return errors;
    },
  };
}
