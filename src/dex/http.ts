import type { ModuleHttp, ModuleRequest, ModuleReply } from '../module-routes.ts';
import type { DexForward } from '../service/dex.ts';
import { DexOutcomeUnknown } from './ipc.ts';

const PREFIX = '/api/varlighter/';

export function dexHttp(forward: DexForward | undefined): ModuleHttp {
  async function handle(request: ModuleRequest): Promise<ModuleReply> {
    if (!forward) return { status: 404, body: { code: 'not_found', message: '本服务没有开启 Var/Lighter 价差模块' } };
    const { method, url, access } = request;
    if (method !== 'GET' && method !== 'POST') return { status: 404, body: { code: 'not_found', message: '不存在' } };
    const path = url.pathname.slice(PREFIX.length);
    const body = method === 'POST' ? await request.readJson(path === 'settings' || path === 'scalp/config' ? { maxBytes: 64 * 1024 } : undefined) : undefined;
    try {
      return await forward.page({ method, path, query: [...url.searchParams],
        ...(method === 'POST' ? { body } : {}), ...(access === 'read-token' ? { noFetch: true } : {}) });
    } catch (error) {
      if (!(error instanceof DexOutcomeUnknown)) throw error;
      process.stderr.write(`DEX 价差接口 ${path} 的应答丢失，已断开页面连接：${error.message}\n`);
      return { kind: 'disconnect' };
    }
  }
  return {
    key: 'varlighter', enabled: () => forward !== undefined,
    routes: [{ method: 'GET', path: '/api/varlighter/order-bench/request-status', handle }],
    fallbacks: [{ prefix: PREFIX, handle }],
  };
}
