import type { ExecutorModule } from '../executor-module.ts';
import type { OnchainDiscountManager } from '../service/onchain-discount.ts';
import { onchainDiscountHttp } from './http.ts';

export function onchainDiscountModule(
  manager: Pick<OnchainDiscountManager, 'views' | 'loop' | 'shutdown'> | undefined,
): ExecutorModule {
  return {
    http: onchainDiscountHttp(manager?.views),
    shell: { key: 'onchainDiscount', enabled: () => manager !== undefined },
    ...(manager ? { run: context => manager.loop(context), beginStop: () => manager.shutdown() } : {}),
  };
}
