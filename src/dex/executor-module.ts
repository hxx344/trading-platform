import type { ExecutorModule, RunContext } from '../executor-module.ts';
import { DEX_TOKEN_TICK_MS, type DexLink } from '../service/dex.ts';
import { dexHttp } from './http.ts';

export function dexModule(link: Pick<DexLink, 'forward' | 'tick' | 'close'> | null | undefined): ExecutorModule {
  return {
    http: dexHttp(link?.forward),
    configKey: 'varLighter',
    shell: { key: 'varlighter', enabled: () => Boolean(link) },
    run: link ? async (context: RunContext) => {
      try {
        while (!context.stopped()) {
          try { await link.tick(); }
          catch (error) { process.stderr.write(`DEX 价差服务巡检出错：${error instanceof Error ? error.message : String(error)}\n`); }
          await context.pause(DEX_TOKEN_TICK_MS);
        }
      } finally { link.close(); }
    } : undefined,
  };
}
