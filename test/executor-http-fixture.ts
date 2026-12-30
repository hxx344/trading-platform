import { assetHttp, type AssetHttpViews } from '../src/asset/http.ts';
import { dexHttp } from '../src/dex/http.ts';
import type { Executor } from '../src/executor.ts';
import { fundingBookHttp } from '../src/fundingbook/http.ts';
import { goldoilHttp, type GoldoilHttpViews } from '../src/goldoil/module-http.ts';
import { createExecutorServer as createHttp, type ExecutorViews, type HttpOptions } from '../src/http.ts';
import { hynixHttp, type HynixHttpViews } from '../src/hynix/module-http.ts';
import { mevHttp } from '../src/mev/http.ts';
import { registerModuleHttp, type RegisteredModuleHttp } from '../src/module-routes.ts';
import { monitorHttp, type MonitorHttpViews } from '../src/monitor/http.ts';
import { nativeSpreadHttp, type NativeSpreadHttpViews } from '../src/native-spread/module-http.ts';
import { oilHttp, type OilHttpViews } from '../src/oil/module-http.ts';
import { optionsHttp, type OptionsHttpViews } from '../src/options/module-http.ts';
import { monitorScopes } from '../src/shell-view.ts';

export { sessionCookieName } from '../src/http.ts';

/** Existing fixture inputs. Every business route is served by the production module factory. */
export interface ServiceViews extends ExecutorViews {
  oil?: OilHttpViews;
  hynix?: HynixHttpViews;
  goldoil?: GoldoilHttpViews;
  nativeSpread?: NativeSpreadHttpViews;
  monitor?: MonitorHttpViews;
  options?: OptionsHttpViews;
  asset?: AssetHttpViews;
  varlighter?: Parameters<typeof dexHttp>[0];
  mev?: Parameters<typeof mevHttp>[0];
  fundingbook?: Parameters<typeof fundingBookHttp>[0];
  moduleHttp?: RegisteredModuleHttp;
}

type FixtureOptions = Omit<HttpOptions, 'executor' | 'views'> & { executor: Executor; views?: ServiceViews };

export function createExecutorServer({ executor, views, moduleHttp, shell, ...options }: FixtureOptions) {
  const additional = moduleHttp ?? views?.moduleHttp;
  const fixtures = registerModuleHttp([
    oilHttp(views?.oil), hynixHttp(views?.hynix), goldoilHttp(views?.goldoil), nativeSpreadHttp(executor, views?.nativeSpread),
    optionsHttp(views?.options),
    monitorHttp(views?.monitor), assetHttp(views?.asset), dexHttp(views?.varlighter),
    mevHttp(views?.mev), fundingBookHttp(views?.fundingbook),
  ]);
  return createHttp({
    ...options, executor, views,
    moduleHttp: {
      match: (method, path) => additional?.match(method, path) ?? fixtures.match(method, path),
      enabled: key => additional?.enabled(key) || fixtures.enabled(key),
    },
    shell: shell ?? (() => ({
      modules: {
        ...(executor.nativeConfigured() ? { nativeSpread: true } : {}),
        ...(additional?.enabled('varScreener') ? { varScreener: true } : {}),
        ...(additional?.enabled('capYt') ? { capYt: true } : {}),
        ...(additional?.enabled('tokenRegime') ? { tokenRegime: true } : {}),
        ...(additional?.enabled('onchainDiscount') ? { onchainDiscount: true } : {}),
        ...(additional?.enabled('fundingArb') ? { fundingArb: true } : {}),
        ...(additional?.enabled('exdivArb') ? { exdivArb: true } : {}),
        oil: !!views?.oil, options: !!views?.options, asset: !!views?.asset,
        news: additional?.enabled('news') ?? false,
        varlighter: !!views?.varlighter, mev: !!views?.mev, fundingbook: !!views?.fundingbook,
      },
      monitor: monitorScopes(views?.monitor?.state()),
    })),
  });
}
