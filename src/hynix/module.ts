import type { ExecutorModule } from '../executor-module.ts';
import { hynixHttp, type HynixHttpViews } from './module-http.ts';

export function hynixModule(views: HynixHttpViews | undefined): ExecutorModule {
  return { http: hynixHttp(views) };
}
