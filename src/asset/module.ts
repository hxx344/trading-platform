import type { ExecutorModule } from '../executor-module.ts';
import { assetHttp, type AssetHttpViews } from './http.ts';

export function assetModule(asset: AssetHttpViews | null | undefined): ExecutorModule {
  return {
    http: assetHttp(asset ?? undefined),
    configKey: 'asset',
    switchKey: 'asset',
    shell: { key: 'asset', enabled: () => Boolean(asset) },
  };
}
