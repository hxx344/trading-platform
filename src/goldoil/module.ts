import type { ExecutorModule } from '../executor-module.ts';
import { goldoilHttp, type GoldoilHttpViews } from './module-http.ts';

export function goldoilModule(views: GoldoilHttpViews | undefined): ExecutorModule {
  return { http: goldoilHttp(views) };
}
