// 除息套利后台定时循环：行情刷新、自动规则触发、机会告警与独立的 KORU 实物穿透刷新（遵循 L049 互不阻塞并扣除本轮耗时）。
import type { RunContext } from '../executor-module.ts';
import type { ExDivEngine } from './executor.ts';
import { KORU_DEFAULT_FAILURE_COOLDOWN_MS, KORU_DEFAULT_SUCCESS_COOLDOWN_MS } from './koru-monitor.ts';
import { sanitizeErrorText } from './types.ts';

export interface ExDivSchedulerOptions {
  engine: ExDivEngine;
  intervalMs?: number;
  koruIntervalMs?: number;
  koruFailureIntervalMs?: number;
  log?: (line: string) => void;
}

async function pauseOrAbort(ctx: RunContext, ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || ctx.stopped() || signal.aborted) return;
  let onAbort: (() => void) | null = null;
  try {
    await Promise.race([
      ctx.pause(ms, signal),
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
  const koruIntervalMs = options.koruIntervalMs ?? KORU_DEFAULT_SUCCESS_COOLDOWN_MS;
  const koruFailureIntervalMs = options.koruFailureIntervalMs ?? Math.min(KORU_DEFAULT_FAILURE_COOLDOWN_MS, koruIntervalMs);
  const log = options.log ?? (() => {});

  async function mainLoop(ctx: RunContext, signal: AbortSignal): Promise<void> {
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      try {
        await options.engine.refreshQuotes(signal);
        if (!ctx.stopped() && !signal.aborted) {
          await options.engine.evaluateAutoRules(signal);
          if (!ctx.stopped() && !signal.aborted) {
            await options.engine.evaluateKoruAutoRebalance?.(signal);
          }
          if (!ctx.stopped() && !signal.aborted) {
            options.engine.evaluateOpportunityAlerts();
            options.engine.evaluateKoruAlerts?.();
          }
        }
      } catch (err) {
        if (!ctx.stopped() && !signal.aborted) {
          log(`除息套利调度轮询异常：${sanitizeErrorText(err)}`);
        }
      }
      const elapsed = Date.now() - started;
      await pauseOrAbort(ctx, Math.max(1_000, intervalMs - elapsed), signal);
    }
  }

  async function crossLoop(ctx: RunContext, signal: AbortSignal) {
    const desk = options.engine.cross;
    if (!desk) return;
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      await desk.refresh(signal);
      await pauseOrAbort(ctx, Math.max(1000, 3000 - (Date.now() - started)), signal);
    }
  }

  async function koruLoop(ctx: RunContext, signal: AbortSignal): Promise<void> {
    if (!options.engine.refreshKoruHoldings) return;
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      let failed = false;
      try {
        await options.engine.refreshKoruHoldings(signal, { force: true });
        if (!ctx.stopped() && !signal.aborted) {
          options.engine.evaluateKoruAlerts?.();
          const mon = options.engine.stateView().koruMonitor;
          failed = mon !== undefined && (mon.lastError !== null || mon.holdings === null);
        }
      } catch (err) {
        failed = true;
        if (!ctx.stopped() && !signal.aborted) {
          log(`KORU 实物穿透持仓轮询异常：${sanitizeErrorText(err)}`);
        }
      }
      const targetMs = failed ? koruFailureIntervalMs : koruIntervalMs;
      const elapsed = Date.now() - started;
      await pauseOrAbort(ctx, Math.max(Math.min(1_000, targetMs), targetMs - elapsed), signal);
    }
  }

  return {
    async run(ctx: RunContext, signal: AbortSignal): Promise<void> {
      await Promise.all([mainLoop(ctx, signal), koruLoop(ctx, signal), crossLoop(ctx, signal)]);
    },
  };
}
