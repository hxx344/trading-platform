import type { ExecutorModule } from '../executor-module.ts';
import type { TokenRegimeManager } from '../service/token-regime.ts';
import { tokenRegimeHttp } from './http.ts';

export function tokenRegimeModule(
  tokenRegime: Pick<TokenRegimeManager, 'views' | 'loop' | 'shutdown'> | undefined,
): ExecutorModule {
  return {
    http: tokenRegimeHttp(tokenRegime?.views),
    shell: { key: 'tokenRegime', enabled: () => tokenRegime !== undefined },
    ...(tokenRegime ? { run: context => tokenRegime.loop(context), beginStop: () => tokenRegime.shutdown() } : {}),
  };
}
