import { CONTROL_COUNTERS_HEADER, createRuntimeCounters } from '../core/runtime-metrics.ts';
// Public TCP listener. Only the execution process can authenticate a browser or accept a trading command.
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readComponentBuild } from '../component-build.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import { APP_HEADERS, ASSET_PATH, CLIENT_ADDRESS_HEADER, CONTROL_HEADER, EXECUTION_HEADER, LEGACY_UPDATE_HEADER, LISTEN_HEADER, MAX_LOGIN_BYTES, allowedPageHost, boundedHttpServer, closeAfterResponse, controlRoute, listenPublic, readBody, readJson, sendJson, sendWebAsset, sessionCookieName } from '../http-public.ts';
import { isHtmlNavigation, PASSWORD_FORM_HEADER, sendPasswordPage } from '../login-page.ts';
import { readTokenUpdateView } from '../read-token.ts';
import { parseListenConfig, urlHost } from '../service/listen-config.ts';
import { createUpdates, readInstalledVersion, updateReadyFile, type UpdateFetch, type UpdateView } from '../service/update.ts';
import { loadWebApp } from '../web-assets.ts';
import { PROBE_HEADER, probeResponse } from './probe.ts';
import { createImpactPreview } from './update-impact.ts';
import { createProcessLogRing, teeProcessLogStream, type ProcessLogRing } from '../core/log-ring.ts';
import { installCrashGuard } from '../crash-guard.ts';

const CODE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PREVIOUS_ASSETS_TTL_MS = 5 * 60_000;
// Three local health-check intervals. This hint can only select the public, empty form.
const PASSWORD_FORM_TTL_MS = 30_000;

function loadRelease(root: string, controlBuild: string) {
  if (readComponentBuild(root, 'control') !== controlBuild) throw new Error('目标版本需要重新启动控制面');
  return { root, executionBuild: readComponentBuild(root, 'executor'), version: readInstalledVersion(root), app: loadWebApp(join(root, 'web', 'dist')) };
}

// Select the end-to-end headers used by the API, including password login, session cookies, the read-only token
// (docs/mcp.md: the executor checks it) and compressed SSE.
// The Host is always the browser's value. Internal headers and client addresses are supplied by this process.
function engineHeaders(request: IncomingMessage, executionBuild: string, withBody: boolean): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { host: request.headers.host ?? '', [EXECUTION_HEADER]: executionBuild };
  for (const name of ['cookie', 'authorization', 'origin', 'user-agent', 'sec-fetch-site', 'x-pa-executor', 'x-pa-trade-session', 'x-pa-stepup-token', 'x-pa-read-cache', 'if-none-match', 'content-type', 'accept', 'accept-encoding', 'last-event-id']) {
    const value = request.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  const length = request.headers['content-length'];
  if (withBody && (length !== undefined || request.headers['transfer-encoding'] !== undefined)) {
    // A fast executor can answer a fixed-length body and close the Unix socket before pipe() ends its write.
    // On this hop the final chunk marks the end of the write, even if the browser sent an exact byte count.
    if (length === '0') headers['content-length'] = '0';
    else headers['transfer-encoding'] = 'chunked';
  }
  if (request.socket.remoteAddress) headers[CLIENT_ADDRESS_HEADER] = request.socket.remoteAddress;
  return headers;
}

function relay(upstream: IncomingMessage, response: ServerResponse, proof?: string): void {
  const headers = { ...upstream.headers };
  // The two connections have independent lifetimes and transfer framing.
  for (const token of (headers.connection ?? '').split(',')) delete headers[token.trim().toLowerCase()];
  for (const name of Object.keys(headers)) {
    if (name.startsWith('x-trading-platform-') || ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'trailer'].includes(name)) delete headers[name];
  }
  if (proof) headers[PROBE_HEADER] = proof;
  if (upstream.statusCode === 413) closeAfterResponse(response);
  response.writeHead(upstream.statusCode ?? 502, headers);
  response.flushHeaders();
  upstream.on('error', () => response.destroy());
  upstream.pipe(response);
}

function failure(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) { response.destroy(); return; }
  if (error instanceof ContractError) {
    if (error.status === 413) closeAfterResponse(response);
    sendJson(response, error.status, { code: error.code, message: error.message }, error.status === 413 ? { connection: 'close' } : {});
  } else {
    sendJson(response, 503, { code: 'control_unavailable', message: '控制面暂时无法提供服务' });
  }
}

export function createControl(options: {
  current: string; socketPath: string; host?: string | null; upstreamLimit?: number; importDir?: string; updateFetch?: UpdateFetch; log?: (line: string) => void; previousAssetsTtlMs?: number; logRing?: ProcessLogRing;
}) {
  const logRing = options.logRing ?? createProcessLogRing({ source: 'control', capacity: 300 });
  const rawLog = options.log ?? (line => process.stderr.write(`${line}\n`));
  const log = options.logRing && !options.log ? rawLog : (line: string) => {
    logRing.append(line);
    rawLog(line);
  };
  const previousAssetsTtlMs = Math.max(0, options.previousAssetsTtlMs ?? PREVIOUS_ASSETS_TTL_MS);
  const controlBuild = readComponentBuild(CODE_ROOT, 'control');
  let active = loadRelease(realpathSync(options.current), controlBuild);
  let passwordFormUntil = 0;
  let lastLocalCheck = 0;
  let previousAssets: typeof active.app.assets | undefined;
  let previousAssetsTimer: ReturnType<typeof setTimeout> | undefined;
  let failedRoot: string | undefined;
  const updates = createUpdates({ current: active.version, dir: options.importDir ?? null, readyFile: updateReadyFile(active.root),
    fetchImpl: options.updateFetch, log });
  const preview = createImpactPreview(options.updateFetch);

  function schedulePreviousAssetsCleanup(): void {
    if (previousAssetsTimer) { clearTimeout(previousAssetsTimer); previousAssetsTimer = undefined; }
    if (!previousAssets) return;
    previousAssetsTimer = setTimeout(() => {
      previousAssetsTimer = undefined;
      previousAssets = undefined;
    }, previousAssetsTtlMs);
    previousAssetsTimer.unref?.();
  }

  function reload(): void {
    let root = options.current;
    try {
      root = realpathSync(options.current);
      if (root === active.root) { failedRoot = undefined; return; }
      if (root === failedRoot) return;
      const next = loadRelease(root, controlBuild);
      previousAssets = active.app.assets;
      schedulePreviousAssetsCleanup();
      active = next;
      passwordFormUntil = 0;
      updates.setCurrent(next.version);
      failedRoot = undefined;
      log(`页面已切换到 ${next.version.version}`);
    } catch (error) {
      if (failedRoot !== root) log(`页面切换未完成：${error instanceof Error ? error.message : String(error)}`);
      failedRoot = root;
    }
  }

  async function serveLocal(route: NonNullable<ReturnType<typeof controlRoute>>, pathname: string, request: IncomingMessage, response: ServerResponse, release: typeof active, legacyJob?: UpdateView['job']) {
    if (route === 'page') { response.writeHead(200, APP_HEADERS); response.end(release.app.index); return; }
    if (route === 'asset') {
      const name = ASSET_PATH.exec(pathname)![1]!;
      // An index already sent to the browser can ask for its hashed scripts just after a page-only switch.
      const asset = release.app.assets.get(name) ?? previousAssets?.get(name);
      if (!asset) { sendJson(response, 404, { code: 'not_found', message: '不存在' }); return; }
      sendWebAsset(response, asset, request.headers['accept-encoding']);
      return;
    }
    if (route === 'apply') {
      const body = await readJson(request);
      reload();
      if (active !== release || failedRoot) throw new ContractError(409, 'update_changed', '当前版本已变化，请返回重新查看');
      sendJson(response, 200, updates.apply(body));
      return;
    }
    if (route === 'check') exactKeys(await readJson(request), []);
    let view = route === 'check' ? await updates.check() : updates.status();
    if (legacyJob && !view.pending && (!view.job || legacyJob.startedAt > view.job.startedAt ||
        (legacyJob.id === view.job.id && legacyJob.at > view.job.at))) view.job = legacyJob;
    if (route === 'update' && request.headers.authorization === undefined) {
      const targets = new URL(request.url!, 'http://localhost').searchParams.getAll('preview');
      if (targets.length) {
        const target = targets[0];
        const checkPreview = () => {
          if (targets.length !== 1 || active !== release || failedRoot || !view.enabled || !view.current.packaged ||
              !view.available || view.latest?.version !== target || view.error || view.checking || view.jobError ||
              (view.pending && !view.pending.stale) || (view.job?.phase === 'running' && !view.job.stale)) {
            throw new ContractError(409, 'update_changed', '更新状态已变化，请返回重新查看');
          }
        };
        checkPreview();
        const impact = await preview.read(release.root, target);
        reload();
        view = updates.status();
        checkPreview();
        view.impact = impact;
      }
    }
    // The executor hands a read-only token's GET over only after checking the token; this answer skips its masking, so a
    // token gets the projection without free text (docs/mcp.md 3.1).
    sendJson(response, 200, request.headers.authorization !== undefined && route === 'update' ? readTokenUpdateView(view) : view);
  }

  const runtime = createRuntimeCounters();
  let upstreamCount = 0;
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!request.headers.host) { request.resume(); sendJson(response, 421, { code: 'host', message: '访问地址不在允许范围内' }); return; }
    const path = request.url ?? '/';
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
      request.resume(); sendJson(response, 400, { code: 'path', message: '请求路径无效' }); return;
    }
    const pathname = new URL(path, 'http://localhost').pathname;
    const route = controlRoute(request.method, pathname);
    const readiness = pathname === '/api/ready' && request.method === 'GET';
    const challenge = request.headers[PROBE_HEADER];
    const probe = readiness && request.socket.remoteAddress === '127.0.0.1'
      && typeof challenge === 'string' && /^[a-f0-9]{48}$/.test(challenge);
    // SIGHUP applies an install immediately. Checking the link at the page/update entry points also covers a lost signal.
    if (route || probe) reload();
    const release = active;
    // No cookie for this port means there's no session to check. Never cache a session decision or
    // send the app here. A stale cookie still goes to the executor, including after idle expiry.
    if (route === 'page' && (path === '/' || path.startsWith('/?'))
        && !failedRoot && performance.now() < passwordFormUntil && isHtmlNavigation(request)
        && allowedPageHost(request.headers.host, options.host ? urlHost(options.host) : undefined)) {
      const cookiePrefix = sessionCookieName(request.socket.localPort ?? 0) + '=';
      if (!request.headers.cookie?.split(';').some(c => c.trim().startsWith(cookiePrefix))) {
        request.resume();
        return sendPasswordPage(response);
      }
    }
    const localCheck = readiness && request.socket.remoteAddress === '127.0.0.1' && request.headers.authorization === undefined;
    const checkId = localCheck ? ++lastLocalCheck : 0;
    const checkStarted = localCheck ? performance.now() : 0;
    const headers = engineHeaders(request, release.executionBuild, route === null);
    // The control process supplies its own sample on the private hop. No client header is relayed.
    if (readiness && request.socket.remoteAddress === '127.0.0.1') {
      headers[CONTROL_COUNTERS_HEADER] = JSON.stringify(runtime.read());
    }
    // During the first online migration the v0.63 helper still finishes in the executor-owned hand-off directory.
    const legacy = (route === 'update' || route === 'check' || route === 'apply') && options.importDir;
    if (legacy) {
      headers[LEGACY_UPDATE_HEADER] = '1';
      if (route === 'apply') headers['x-trading-platform-update-since'] = String(updates.status().job?.startedAt ?? 0);
    }
    const login = request.method === 'POST' && pathname === '/login';
    const form = login ? await readBody(request, MAX_LOGIN_BYTES) : null;
    if (response.destroyed || request.socket.destroyed) return;
    const forwardedWrite = !route && request.method !== 'GET' && request.method !== 'HEAD';
    if (upstreamCount >= (options.upstreamLimit ?? 192)) {
      // This may be a retry of a committed command with a lost reply. Keep the browser's request ID.
      if (forwardedWrite && !login) { response.destroy(); return; }
      closeAfterResponse(response);
      sendJson(response, 503, { code: 'control_busy', message: '控制面繁忙，请稍后重试' });
      return;
    }
    // One upstream request, even if a write loses its response. The caller resolves it using its original request ID.
    const backend = httpRequest({ socketPath: options.socketPath, path, method: request.method, agent: false, setHost: false, headers }, upstream => {
      if (!route) {
        const matched = upstream.headers[EXECUTION_HEADER] === release.executionBuild;
        const listener = JSON.stringify([request.socket.localPort, options.host ? urlHost(options.host) : null]);
        if (localCheck && release === active && checkId === lastLocalCheck) {
          passwordFormUntil = matched && upstream.headers[LISTEN_HEADER] === listener && upstream.statusCode === 200
            && upstream.headers[PASSWORD_FORM_HEADER] === '1' ? checkStarted + PASSWORD_FORM_TTL_MS : 0;
        }
        if (readiness && (upstream.statusCode === 200 || upstream.statusCode === 503) && (!matched || upstream.headers[LISTEN_HEADER] !== listener)) {
          upstream.resume(); sendJson(response, 503, { ready: false }); return;
        }
        if (forwardedWrite && upstream.statusCode === 503 && upstream.headers[EXECUTION_HEADER] !== undefined && !matched) {
          upstream.resume(); response.destroy(); return;
        }
        if (request.method === 'GET' && pathname === '/api/logs/control' && upstream.statusCode === 200 && upstream.headers[CONTROL_HEADER] === '1') {
          upstream.resume();
          const parsedUrl = URL.parse(path, 'http://localhost');
          const rawLimit = Number(parsedUrl?.searchParams.get('limit') ?? 200);
          const rawSince = Number(parsedUrl?.searchParams.get('since') ?? 0);
          const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.trunc(rawLimit))) : 200;
          const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.trunc(rawSince) : 0;
          sendJson(response, 200, { source: 'control', available: true, items: logRing.list({ since, limit }) });
          return;
        }
        relay(upstream, response, probe && matched ? probeResponse(challenge, controlBuild, release.root, release.version) : undefined);
        return;
      }
      if (legacy && (route === 'update' || route === 'check') && upstream.statusCode === 200 && upstream.headers[CONTROL_HEADER] === '1') {
        void readLegacyJob(upstream).then(job => serveLocal(route, pathname, request, response, release, job)).catch(error => failure(response, error));
        return;
      }
      if (route === 'page' && upstream.statusCode === 401 && upstream.headers[PASSWORD_FORM_HEADER] === '1' && isHtmlNavigation(request)) {
        upstream.resume();
        request.resume();
        return sendPasswordPage(response);
      }
      if (upstream.statusCode === 204 && upstream.headers[CONTROL_HEADER] === '1') {
        upstream.resume();
        void serveLocal(route, pathname, request, response, release).catch(error => failure(response, error));
      } else {
        request.resume();
        if ((upstream.statusCode ?? 500) >= 400) relay(upstream, response);
        else { upstream.resume(); failure(response, new Error('执行面协议不匹配')); }
      }
    });
    upstreamCount++;
    backend.once('close', () => { upstreamCount--; });
    backend.setTimeout(route ? 10_000 : 180_000, () => backend.destroy(new Error('执行面应答超时')));
    backend.on('error', () => {
      if (localCheck && release === active && checkId === lastLocalCheck) passwordFormUntil = 0;
      request.resume();
      // An HTTP rejection would make existing browsers discard the request ID even if the executor committed it.
      if (forwardedWrite) response.destroy();
      else if (readiness && !response.headersSent && !response.destroyed) sendJson(response, 503, { ready: false });
      else failure(response, new ContractError(503, 'execution_unavailable', '暂时无法连接交易执行面，请重新读取状态'));
    });
    request.on('error', () => backend.destroy());
    response.on('close', () => backend.destroy());
    if (route) backend.end(); // Authorize the original method and path. Its JSON body stays here.
    else if (form !== null) backend.end(form);
    else request.pipe(backend);
  }
  const server = boundedHttpServer((request, response) => { void handle(request, response).catch(error => failure(response, error)); });
  async function readLegacyJob(upstream: IncomingMessage): Promise<UpdateView['job']> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of upstream) {
      bytes += chunk.length;
      if (bytes > 72 * 1024) throw new Error('旧更新结果过大');
      chunks.push(chunk);
    }
    return (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Pick<UpdateView, 'job'>).job;
  }
  const poll = setInterval(() => { void updates.tick().catch(error => log(`检查新版本出错：${error instanceof Error ? error.message : String(error)}`)); }, 15_000);
  poll.unref();
  return {
    server,
    reload,
    logs: (opts?: { since?: number; limit?: number }) => logRing.list(opts),
    close() { runtime.close(); clearInterval(poll); if (previousAssetsTimer) { clearTimeout(previousAssetsTimer); previousAssetsTimer = undefined; } previousAssets = undefined; preview.abort(); updates.abort(); server.closeAllConnections(); },
  };
}

function main(): void {
  const { values } = parseArgs({ options: { current: { type: 'string' }, socket: { type: 'string' }, 'listen-file': { type: 'string' }, 'import-dir': { type: 'string' } } });
  if (!values.current || !values.socket || !values['listen-file'] || ![values.current, values.socket, values['listen-file'], ...(values['import-dir'] ? [values['import-dir']] : [])].every(isAbsolute)) {
    throw new Error('需要绝对路径 --current、--socket、--listen-file，可选 --import-dir');
  }
  const { port, host } = parseListenConfig(JSON.parse(readFileSync(values['listen-file'], 'utf8')));
  const logRing = createProcessLogRing({ source: 'control', capacity: 300 });
  const undoOut = teeProcessLogStream(process.stdout, logRing);
  const undoErr = teeProcessLogStream(process.stderr, logRing);
  const control = createControl({ current: values.current, socketPath: values.socket, host, importDir: values['import-dir'], logRing });
  const stopListen = listenPublic(control.server, { port, ...(host ? { listen: { address: host, urlHost: urlHost(host) } } : {}),
    onListening: port => process.stdout.write(`控制面已监听 127.0.0.1:${port}\n`),
    onError: error => { process.stderr.write(`控制面监听失败：${error.message}\n`); process.exitCode = 1; stop(); } });
  function stop(): void { undoOut(); undoErr(); stopListen(); control.close(); }
  process.on('SIGHUP', control.reload);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (import.meta.main) {
  installCrashGuard('控制面');
  try { main(); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
