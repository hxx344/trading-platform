// 除息套利后台定时循环：行情刷新、自动规则触发与机会告警（遵循 L049 扣除本轮耗时防堆叠）。
import type { RunContext } from '../executor-module.ts';
import type { ExDivEngine } from './executor.ts';
import { sanitizeErrorText } from './types.ts';

export interface ExDivSchedulerOptions {
  engine: ExDivEngine;
  intervalMs?: number;
  log?: (line: string) => void;
}

async function pauseOrAbort(ctx: RunContext, ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || ctx.stopped() || signal.aborted) return;
  let onAbort: (() => void) | null = null;
  try {
    await Promise.race([
      ctx.pause(ms),
      new Promise<void>(resolve => {
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export function createExDivScheduler(options: ExDivSchedulerOptions) {
  const intervalMs = options.intervalMs ?? 15_000;
  const log = options.log ?? (() => {});

  return {
    async run(ctx: RunContext, signal: AbortSignal): Promise<void> {
      while (!ctx.stopped() && !signal.aborted) {
        const started = Date.now();
        try {
          await options.engine.refreshQuotes(signal);
          if (!ctx.stopped() && !signal.aborted) {
            await options.engine.evaluateAutoRules(signal);
            options.engine.evaluateOpportunityAlerts();
          }
        } catch (err) {
          if (!ctx.stopped() && !signal.aborted) {
            log(`除息套利调度轮询异常：${sanitizeErrorText(err)}`);
          }
        }
        const elapsed = Date.now() - started;
        await pauseOrAbort(ctx, Math.max(1_000, intervalMs - elapsed), signal);
      }
    },
  };
}
