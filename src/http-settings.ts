import type { IncomingMessage, ServerResponse } from 'node:http';
import { exactKeys } from './contracts.ts';
import type { ImportChannel, ExecutorViews } from './http.ts';
import { CONTROL_HEADER, LEGACY_UPDATE_HEADER, readJson, type controlRoute } from './http-public.ts';
import { readTokenUpdateView } from './read-token.ts';
import type { UpdateView } from './service/update-types.ts';

type SettingsPath = '/api/import' | '/api/update' | '/api/update/check' | '/api/update/apply';

export function isSettingsPath(path: string): path is SettingsPath {
  return path === '/api/import' || path === '/api/update' || path === '/api/update/check' || path === '/api/update/apply';
}

/** Runs after the executor's authentication and method checks, including for requests from the control process. */
export async function serveSettingsRoute({
  path, kind, request, response, imports, update, privateSocket, token, send, handOff,
}: {
  path: SettingsPath;
  kind: ReturnType<typeof controlRoute>;
  request: IncomingMessage;
  response: ServerResponse;
  imports: ImportChannel | undefined;
  update: ExecutorViews['update'];
  privateSocket: boolean;
  token: boolean;
  send: (response: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;
  handOff: (response: ServerResponse) => void;
}): Promise<boolean> {
  if (path === '/api/import') {
    if (!imports) send(response, 404, { code: 'not_found', message: '本服务没有开启页面导入' });
    else if (request.method === 'GET') send(response, 200, { result: imports.latest() });
    else if (request.method === 'POST') send(response, 200, imports.submit(await readJson(request)));
    else return false;
    return true;
  }

  if (privateSocket && kind !== null) {
    if (request.headers[LEGACY_UPDATE_HEADER] === '1') {
      const job = imports?.legacyUpdate?.();
      if (job && (kind === 'update' || kind === 'check')) {
        send(response, 200, { job }, { [CONTROL_HEADER]: '1' });
        return true;
      }
      const since = Number(request.headers['x-trading-platform-update-since'] ?? 0);
      if (job?.phase === 'running' && !job.stale && job.startedAt >= since) {
        send(response, 409, { code: 'update_busy', message: '正在更新，请等待结束' });
        return true;
      }
    }
    handOff(response);
    return true;
  }
  if (!update) send(response, 404, { code: 'not_found', message: '本服务没有在线更新' });
  else if (kind === 'update') {
    const view = update.status();
    send(response, 200, token ? readTokenUpdateView(view as UpdateView) : view);
  } else if (kind === 'check') {
    exactKeys(await readJson(request), []);
    send(response, 200, await update.check());
  } else if (kind === 'apply') send(response, 200, update.apply(await readJson(request)));
  else return false;
  return true;
}
