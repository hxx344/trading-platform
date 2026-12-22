// 除息套利后台定时循环：行情刷新、自动规则触发、机会告警、独立 KORU 实物穿透刷新与 OKX 原生 1:3 轮询（遵循 L049 互不阻塞并扣除本轮耗时）。
import type { RunContext } from '../executor-module.ts';
import type { ExDivEngine } from './executor.ts';
import { KORU_DEFAULT_FAILURE_COOLDOWN_MS, KORU_DEFAULT_SUCCESS_COOLDOWN_MS } from './koru-monitor.ts';
import type { OkxKoruEngine } from './okx-koru/types.ts';
import { sanitizeErrorText } from './types.ts';

export interface ExDivSchedulerOptions {
  engine?: ExDivEngine | undefined;
  okxKoru?: OkxKoruEngine | undefined;
  intervalMs?: number;
  koruIntervalMs?: number;
  koruFailureIntervalMs?: number;
  okxKoruIntervalMs?: number;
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
  const okxKoruIntervalMs = options.okxKoruIntervalMs ?? 4_000;
  const log = options.log ?? (() => {});

  async function mainLoop(ctx: RunContext, signal: AbortSignal): Promise<void> {
    const engine = options.engine;
    if (!engine) return;
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      try {
        await engine.refreshQuotes(signal);
        if (!ctx.stopped() && !signal.aborted) {
          await engine.evaluateAutoRules(signal);
          if (!ctx.stopped() && !signal.aborted) {
            await engine.evaluateKoruAutoRebalance?.(signal);
          }
          if (!ctx.stopped() && !signal.aborted) {
            engine.evaluateOpportunityAlerts();
            engine.evaluateKoruAlerts?.();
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
    const desk = options.engine?.cross;
    if (!desk) return;
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      await desk.refresh(signal);
      await pauseOrAbort(ctx, Math.max(1000, 3000 - (Date.now() - started)), signal);
    }
  }

  async function koruLoop(ctx: RunContext, signal: AbortSignal): Promise<void> {
    const engine = options.engine;
    if (!engine?.refreshKoruHoldings) return;
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      let failed = false;
      try {
        await engine.refreshKoruHoldings(signal, { force: true });
        if (!ctx.stopped() && !signal.aborted) {
          engine.evaluateKoruAlerts?.();
          const mon = engine.stateView().koruMonitor;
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

  async function okxKoruLoop(ctx: RunContext, signal: AbortSignal): Promise<void> {
    const okx = options.okxKoru;
    if (!okx) return;
    while (!ctx.stopped() && !signal.aborted) {
      const started = Date.now();
      try {
        await okx.refreshMarket(signal);
        if (!ctx.stopped() && !signal.aborted) {
          await okx.evaluateAutoRebalance(signal);
        }
      } catch (err) {
        if (!ctx.stopped() && !signal.aborted) {
          log(`除息套利 OKX 原生调度轮询异常：${sanitizeErrorText(err)}`);
        }
      }
      const elapsed = Date.now() - started;
      await pauseOrAbort(ctx, Math.max(Math.min(1_000, okxKoruIntervalMs), okxKoruIntervalMs - elapsed), signal);
    }
  }

  return {
    async run(ctx: RunContext, signal: AbortSignal): Promise<void> {
      await Promise.all([mainLoop(ctx, signal), koruLoop(ctx, signal), crossLoop(ctx, signal), okxKoruLoop(ctx, signal)]);
    },
  };
}
