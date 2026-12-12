import type { ExecutorModule, RunContext } from '../executor-module.ts';
import { NATIVE_BASES, NATIVE_SYMBOLS } from '../live/native-symbols.ts';
import { NATIVE_ACCOUNT_VENUES, nativeSpreadHttp, type NativeAccountVenue, type NativeSpreadHttpExecution } from './module-http.ts';

interface NativeSpreadModuleExecution extends NativeSpreadHttpExecution {
  nativeLoop(context: RunContext): Promise<void>;
}

export interface NativeSpreadModuleSources {
  variational: {
    tradingView(): object;
    update(body: unknown): Promise<unknown>;
    refreshNow(body: unknown): Promise<{ rotated: boolean }>;
    remove(body: unknown): Promise<unknown>;
  };
  hyperliquid?: {
    view(): object;
    update(body: unknown): Promise<unknown>;
    remove(body: unknown): Promise<unknown>;
  };
  venueAccounts?: Partial<Record<NativeAccountVenue, {
    view(): object;
    update(body: unknown): Promise<unknown>;
    remove(body: unknown): Promise<unknown>;
  }>>;
  cexAccounts?(): object;
  nativeBases?(): readonly string[] | null | undefined;
  details(input: unknown, signal: AbortSignal): Promise<unknown>;
  funding?(input: unknown, signal: AbortSignal): Promise<unknown>;
  markSessionDisconnected?(): Promise<unknown>;
}

export function nativeSpreadModule(execution: NativeSpreadModuleExecution, sources: NativeSpreadModuleSources): ExecutorModule {
  const { variational, hyperliquid } = sources;
  const http = nativeSpreadHttp(execution, {
    varSession: {
      view: () => variational.tradingView(),
      async update(body) {
        await variational.update(body);
        return variational.tradingView();
      },
      async refreshNow(body) {
        const reply = await variational.refreshNow(body);
        return { ...variational.tradingView(), rotated: reply.rotated };
      },
      async remove(body) {
        const reply = await variational.remove(body);
        await sources.markSessionDisconnected?.().catch(() => undefined);
        return reply;
      },
    },
    ...(hyperliquid ? { hlAccount: {
      view: () => hyperliquid.view(),
      async update(body: unknown) { await hyperliquid.update(body); return hyperliquid.view(); },
      async remove(body: unknown) { await hyperliquid.remove(body); return hyperliquid.view(); },
    } } : {}),
    venueAccounts: Object.fromEntries(NATIVE_ACCOUNT_VENUES.flatMap(venue => {
      const account = sources.venueAccounts?.[venue];
      return account ? [[venue, {
        view: () => account.view(),
        async update(body: unknown) { await account.update(body); return account.view(); },
        async remove(body: unknown) { await account.remove(body); return account.view(); },
      }]] : [];
    })),
    ...(sources.cexAccounts ? { cexAccounts: sources.cexAccounts } : {}),
    symbols() {
      const live = sources.nativeBases?.();
      const bases = live ?? [...NATIVE_BASES];
      return { symbols: bases.map(base => `${base}USDT`), bases, core: [...NATIVE_SYMBOLS], source: live ? 'var-screener' : 'static' };
    },
    details: (input, signal) => sources.details(input, signal),
    ...(sources.funding ? { funding: sources.funding } : {}),
  });
  return {
    http, shell: { key: 'nativeSpread', enabled: () => http.enabled() || undefined },
    run: context => execution.nativeConfigured() ? execution.nativeLoop(context) : [],
  };
}

/** Session refresh remains active independently of automatic spread rules. */
export function variationalSessionModule(session: { loop(context: RunContext): Promise<void>; stop(): void },
  log: (line: string) => void): ExecutorModule {
  return {
    run: context => session.loop(context).catch(error => {
      log(`Var 自动续期循环异常退出：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
    }),
    beginStop: () => session.stop(),
  };
}
