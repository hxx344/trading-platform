import { CONTROL_COUNTERS_HEADER } from './core/runtime-metrics.ts';
// Local HTTP surface for the minimal page. It binds to loopback, or to one address the operator chose (a Tailscale IP),
// checks the Host header against DNS rebinding, hands the session cookie out only in exchange for the access token
// written to the data directory or for the login password, and requires that cookie plus a custom header on every
// write, so neither another site nor another process that merely reaches the port can drive it.
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { gzip } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, exactKeys, isVersionedExecutionRequestId } from './contracts.ts';
import type { Executor } from './executor.ts';
import { APP_HEADERS, CLIENT_ADDRESS_HEADER, CONFIG_CHECK_HEADER, CONFIG_MATCH_HEADER, CONTROL_HEADER, EXECUTION_HEADER, LISTEN_HEADER, PAGE_HEADERS, MAX_LOGIN_BYTES, acceptsGzip, boundedHttpServer, closeAfterResponse, controlRoute, openModuleSse, readBody, readJson, sendJson, sendJsonText, sendWebAsset, sessionCookieName } from './http-public.ts';
import { isSettingsPath, serveSettingsRoute } from './http-settings.ts';
import { GLOBAL_LOGIN_LIMITS, LoginThrottle, MAX_PASSWORD_LENGTH, throttleAddress, verifyPassword, type PasswordHash, type ThrottleLimits } from './login-password.ts';
import { openSessionStore, type SessionInfo, type SessionStore } from './sessions.ts';
import { READ_SCOPE_NAMES, READ_TOKEN_BULK_PER_MINUTE, READ_TOKEN_BULK_ROUTES, READ_TOKEN_CONCURRENT, READ_TOKEN_MAX_BYTES, READ_TOKEN_PER_MINUTE, READ_TOKEN_TOTAL_CONCURRENT, ReadTokenError, readTokenHostView, readTokenScope, readTokenSystemStatus, type ReadScope, type ReadTokens, type ReplyRedactor } from './read-token.ts';
import type { WebApp } from './web-assets.ts';
import type { UpdateView } from './service/update-types.ts';
import { isDisplayRead, READ_CACHE, READ_VERSION, ReadViewCache, versionLength } from './read-view.ts';
import { readViewReply } from './read-view-server.ts';
import type { ShellView } from './shell-view.ts';
import { registerModuleHttp, type ModuleJsonReply, type ModuleRequest, type RegisteredModuleHttp, type RegisteredModuleRoute } from './module-routes.ts';
import { executionHttp } from './http-execution.ts';
import { tradeRequestStatusHttp, tradeRequestWriteDomain, tradeRequestWriteTarget } from './trade-request-http.ts';
import { TRADE_REQUEST_WRITE_PREFIX, tradeRequestOriginalWritePath, usesExecutionRequestIds, validTradeRequestId, type TradeRequestDomain, type TradeRequestStatusReaders } from './trade-request.ts';
import { operationsHttp, type OperationsViews } from './http-operations.ts';
import type { SecurityHttpBridge } from './security/types.ts';

export { sessionCookieName } from './http-public.ts';

// 纯只读查询（readonly_query）、下单前风控试算预览（readonly_preview）与交易模式无状态活动续期心跳：
// 与 EXEMPT_WRITE_ROUTES 经 test/security-audit.test.ts 契约测试逐条强绑定，跳过审计链写入。
const NON_AUDITED_READONLY_POST_RE = /^\/api\/(?:security\/(?:trading-mode\/activity|audit\/verify)|read-token\/lookup|update\/check|preview|four-leg\/preview|native-spread\/(?:request-status|preview)|monitor\/perpetual\/(?:depth|exit|metrics|funding-history|scanner-data|price-history|quality|depth-verify)|options\/(?:custom-preview|plans)|varlighter\/(?:backtest|arb\/backtest|lead\/analyze|recording\/retention-preview)|apyx\/flash-loop\/(?:quote|live-test\/preview)|crossex\/(?:preview|balance-preview|rebalance-preview)|exdiv-arb\/(?:preview\/(?:cross|open|close|rebalance)|bitget-koru\/preview\/(?:plan|open|close|rebalance|repair)))$/;

/** 判定非 GET/HEAD 请求是否为无需落盘审计链的纯只读查询、下单前试算预览或无状态活动续期心跳。 */
export function isNonAuditedWriteRoute(method: string, canonicalPath: string): boolean {
  const upper = method.toUpperCase();
  if (isDisplayRead(upper, canonicalPath)) return true;
  return upper === 'POST' && NON_AUDITED_READONLY_POST_RE.test(canonicalPath);
}

function computeVarScreenerWatchSig(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const symbols = (body as { symbols?: unknown }).symbols;
  if (!Array.isArray(symbols) || symbols.length > 20) return null;
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of symbols) {
    if (typeof raw !== 'string') return null;
    const sym = raw.trim().toUpperCase().replace(/-(?:PERP|SWAP)$/, '');
    if (!sym || seen.has(sym)) continue;
    seen.add(sym);
    cleaned.push(sym);
  }
  return JSON.stringify(cleaned);
}

export type ExecutorShell = () => { modules: Partial<ShellView['modules']>; monitor: ShellView['monitor'] };

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

/** A read JSON answer at least this large goes out gzip-compressed when the client takes it (docs/mcp.md, docs/var-screener.md). */
const JSON_GZIP_MIN_BYTES = 4 * 1024;
/** Bound concurrent libuv gzip jobs for browser session reads so burst requests cannot pile up large buffers. */
const MAX_SESSION_GZIPS = 8;
const MAX_IF_NONE_MATCH_LENGTH = 256;

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header || header.length > MAX_IF_NONE_MATCH_LENGTH) return false;
  const canonical = etag.startsWith('W/') ? etag.slice(2) : etag;
  for (const part of header.split(',')) {
    const tag = part.trim();
    const norm = tag.startsWith('W/') ? tag.slice(2) : tag;
    if (norm === canonical) return true;
  }
  return false;
}

const LOGIN_STYLE = '<style>'
  + '*{box-sizing:border-box}'
  + 'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:#080B0F;color:#E6EAF0;color-scheme:dark;font:14px/1.55 "Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif;-webkit-font-smoothing:antialiased}'
  + '.card{width:min(360px,100%);padding:24px;border:1px solid #222B38;border-radius:10px;background:#121720;box-shadow:0 24px 64px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,255,255,.04)}'
  + '.brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}'
  + '.mark{width:20px;height:20px;display:grid;grid-template-columns:1fr 1fr;gap:3px;flex-shrink:0}'
  + '.mark i{border-radius:2px;background:#38BDF8}.mark i:last-child{background:#2DBE87}'
  + 'h1{margin:0;font-size:17px;font-weight:650;letter-spacing:.01em}'
  + '.sub{margin:2px 0 0;font-size:12px;color:#7A8591}'
  + 'label{display:block;font-size:12px;color:#A3ADB9;margin:0 0 14px}'
  + 'input,button{font:inherit;width:100%;border-radius:6px}'
  + 'input{margin-top:6px;height:38px;padding:8px 11px;border:1px solid #303B4B;background:#0D1117;color:#E6EAF0;outline:none;transition:border-color .15s,box-shadow .15s}'
  + 'input:focus{border-color:#38BDF8;box-shadow:0 0 0 3px rgba(56,189,248,.16)}'
  + 'button{height:38px;border:1px solid #38BDF8;background:#38BDF8;color:#04131D;font-weight:600;cursor:pointer;transition:background-color .15s,border-color .15s}'
  + 'button:hover{background:#5CCAF9;border-color:#5CCAF9}'
  + '.notice{margin:14px 0 0;padding:9px 11px;border:1px solid rgba(242,98,107,.35);border-radius:6px;background:rgba(242,98,107,.13);color:#FF9AA1;font-size:12px;line-height:1.6}'
  + '.hint{margin:0;font-size:13px;color:#A3ADB9;line-height:1.7}'
  + '.hint-gap{margin:0 0 14px}'
  + '.back-link{display:inline-block;margin-top:12px;color:#38BDF8;font-size:12px;text-decoration:none}'
  + '.back-link:hover{text-decoration:underline}'
  + '</style>';
const LOGIN_REQUIRED = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>需要登录</title>'
  + LOGIN_STYLE + '<main class="card"><div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span><div><h1>统一交易平台</h1><p class="sub">交易服务</p></div></div><p class="hint">请使用数据目录 access-url 中的登录链接打开（用 sudo bash install.sh --set-password 设置登录密码后可直接输入密码）。</p></main>';
const loginForm = (notice: string): string => '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>登录</title>'
  + LOGIN_STYLE
  + '<main class="card"><div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span><div><h1>统一交易平台</h1><p class="sub">登录交易服务</p></div></div>'
  + '<form method="post" action="/login"><label>登录密码<input type="password" name="password" autocomplete="current-password" required autofocus maxlength="' + 2 * MAX_PASSWORD_LENGTH + '"></label><button>登录</button></form>'
  + (notice ? `<p class="notice">${notice}</p>` : '') + '</main>';
const totpLoginForm = (challenge: string, notice: string): string => '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>两步验证</title>'
  + LOGIN_STYLE
  + '<main class="card" data-auth-code="totp_required"><div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span><div><h1>统一交易平台</h1><p class="sub">两步验证（2FA）</p></div></div>'
  + '<p class="hint hint-gap">登录密码已核验，请输入验证器 6 位动态验证码或 8 位一次性恢复码。</p>'
  + '<form method="post" action="/login"><input type="hidden" name="challenge" value="' + challenge + '">'
  + '<label>动态验证码 / 恢复码<input type="text" name="totp" inputmode="text" autocomplete="one-time-code" placeholder="6 位数字或 XXXX-XXXX" required autofocus maxlength="32"></label>'
  + '<button>验证并登录</button></form>'
  + (notice ? `<p class="notice">${notice}</p>` : '')
  + '<a class="back-link" href="/login">返回密码登录</a></main>';

/** The page's workbench import (the ASTER service only): leaves a request for the root helper and reads its answer. */
export interface ImportChannel { submit(body: unknown): { id: string; at: number }; latest(): unknown; legacyUpdate?(): UpdateView['job'] }

/** Process status, operator settings and projections supplied by the service composition. */
export interface ExecutorViews extends OperationsViews {
  observeControl?(sample: string, id: string | null): void;
  status?(): Record<string, unknown>;
  inFlightJobs?(): number | null;
  host?(): Promise<unknown>;
  update?: { status(): unknown; check(): Promise<unknown>; apply(body: unknown): unknown };
  stateFields?(): Readonly<Record<string, unknown>>;
}

export interface HttpOptions {
  executor: Pick<Executor, 'generation' | 'retired' | 'environment' | 'accounts' | 'notionalLimits' | 'recentJobs'> & Parameters<typeof executionHttp>[0] & Partial<Pick<Executor, 'tradeRequestReaders'>>;
  accessToken: string;
  /** The page sessions; without them a store that lives as long as the server, holding `session` if given. */
  sessions?: SessionStore;
  /** A cookie value that is a session from the start, for a store made here (tests). */
  session?: string;
  /** Page served at /; defaults by environment. */
  page?: string;
  /** The built page with its files under /assets; takes the place of page. */
  app?: WebApp;
  imports?: ImportChannel;
  views?: ExecutorViews;
  moduleHttp?: RegisteredModuleHttp;
  tradeRequests?: Omit<TradeRequestStatusReaders, 'execution' | 'aster'>;
  shell?: ExecutorShell;
  /** The login password's digest; without one only the access token logs in. */
  password?: PasswordHash;
  /** The address listened on besides loopback, as written in a URL (an IPv6 one in brackets); accepted in Host. */
  host?: string;
  /** The browser port when this server listens on the private control socket. */
  browserPort?: number;
  /** The executor component fingerprint of the running process, fixed until the next start. */
  executionBuild?: string;
  /** Fingerprint of the configuration, credentials and password actually loaded by this process. */
  configBuild?: string;
  /**
   * Answers the login-free GET /api/ready, which a watchdog on another host probes: true while the run is healthy.
   * Without it the path does not exist.
   */
  ready?: () => boolean;
  /**
   * Wrong passwords are counted per client address, so a guesser elsewhere cannot lock the owner out; a loose counter over
   * all addresses only slows a guesser who has many. Tests give the throttles a clock.
   */
  throttle?: (limits?: ThrottleLimits) => LoginThrottle;
  /**
   * The read-only API token (docs/mcp.md): without it a request with an Authorization header gets 401, as before.
   * Wrong tokens are counted per client address, apart from wrong passwords; tests give the throttles a clock.
   */
  readTokens?: ReadTokens;
  tokenThrottle?: () => LoginThrottle;
  /** 安全加固桥接：2FA、持久化防爆破、高危二次校验与不可篡改审计（docs/security-audit.md）。 */
  security?: SecurityHttpBridge;
  log?: (line: string) => void;
}

const TOKEN_THROTTLES = 1_024;

// Only failures allocate entries. When full, retain every active lock.
function addressFailures(make: () => LoginThrottle) {
  const entries = new Map<string, LoginThrottle>();
  return {
    get: (key: string) => entries.get(key),
    clear: () => entries.clear(),
    failed(key: string) {
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= TOKEN_THROTTLES) {
          let unlocked: string | undefined;
          for (const [name, item] of entries) {
            if (!item.hasFailures()) { unlocked = name; break; }
            if (unlocked === undefined && item.waitMs() === 0) unlocked = name;
          }
          if (unlocked === undefined) return;
          entries.delete(unlocked);
        }
        entry = make();
        entries.set(key, entry);
      }
      entry.failed();
    },
  };
}

// Hashing first gives equal-length inputs, so the comparison does not leak the token length either.
const sameSecret = (given: string, expected: string): boolean =>
  timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(expected).digest());

export function createExecutorServer({ executor, accessToken, sessions: given, session, page, app, imports, views, moduleHttp, tradeRequests, shell, password, host, browserPort, executionBuild = 'development', configBuild, ready, throttle: makeThrottle = limits => new LoginThrottle(Date.now, limits), readTokens, tokenThrottle = () => new LoginThrottle(), security, log = line => process.stderr.write(`${line}\n`) }: HttpOptions): Server {
  if (!accessToken) throw new Error('需要访问令牌');
  if (session !== undefined && sameSecret(session, accessToken)) throw new Error('会话值不能与访问令牌相同');
  const sessions = given ?? openSessionStore({ seed: session === undefined ? [] : [session] });
  const tradeReaders = { ...tradeRequests, ...executor.tradeRequestReaders };
  const commonRoutes = registerModuleHttp([executionHttp(executor), operationsHttp(views), tradeRequestStatusHttp(tradeReaders)]);
  const tradeWritePrefix = TRADE_REQUEST_WRITE_PREFIX + '/';
  // The executor records which session asked for each command; it gets a digest, so the stored rows never hold the cookie.
  const requestSessions = new WeakMap<IncomingMessage, { value: string; session: SessionInfo }>();
  const controlBodies = new WeakMap<IncomingMessage, Promise<unknown>>();
  const sessionId = (request: IncomingMessage): string => {
    const found = requestSessions.get(request);
    if (!found) throw new ContractError(401, 'session', '需要登录');
    return found.session.id;
  };
  const privateSocket = browserPort !== undefined;
  const cookieName = (request: IncomingMessage) => sessionCookieName(browserPort ?? request.socket.localPort ?? 0);
  const browserProof = (request: IncomingMessage) => {
    const cookies = request.headers.cookie?.split(';').map(v => v.trim());
    const read = (suffix: string) => {
      const prefix = cookieName(request) + suffix + '=';
      return cookies?.find(v => v.startsWith(prefix))?.slice(prefix.length);
    };
    return { userAgent: request.headers['user-agent'] ?? '', proof: read('_trade'), updateProof: read('_update') };
  };
  const clientAddress = (request: IncomingMessage): string => {
    const address = privateSocket ? request.headers[CLIENT_ADDRESS_HEADER] : request.socket.remoteAddress;
    return typeof address === 'string' && isIP(address) ? address : '未知地址';
  };
  function activeCookie(request: IncomingMessage): { value: string; session: SessionInfo } | null {
    const prefix = cookieName(request) + '=';
    for (const raw of (request.headers.cookie ?? '').split(';')) {
      const cookie = raw.trim();
      if (!cookie.startsWith(prefix)) continue;
      const value = cookie.slice(prefix.length), session = sessions.check(value);
      if (session) return { value, session };
    }
    return null;
  }
  const authorized = (request: IncomingMessage): boolean => {
    const active = activeCookie(request);
    if (active) requestSessions.set(request, active);
    return active !== null;
  };
  // Loopback by any port (a tunnel may map it), the chosen address by itself or with a port.
  const allowedHost = (value: string): boolean => LOOPBACK.test(value) || (host !== undefined && (value === host || (value.startsWith(`${host}:`) && /^\d{1,5}$/.test(value.slice(host.length + 1)))));
  /** A new session for the browser, with its cookie; the one the browser still carried, if any, ends (it is replaced). */
  const sessionCookie = (request: IncomingMessage): string => {
    const previous = activeCookie(request);
    if (previous) {
      security?.stepUp?.revokeSession(previous.session.id);
      sessions.remove(previous.value);
    }
    return `${cookieName(request)}=${sessions.create()}; HttpOnly; SameSite=Strict; Path=/${sessions.maxAgeS ? `; Max-Age=${sessions.maxAgeS}` : ''}`;
  };
  const clearedCookie = (request: IncomingMessage): string => `${cookieName(request)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  const loginThrottles = addressFailures(() => makeThrottle());
  const globalThrottle = makeThrottle(GLOBAL_LOGIN_LIMITS);
  const loginWaitMs = (key: string): number => {
    if (security?.loginThrottle) return security.loginThrottle.waitMs(key);
    const local = loginThrottles.get(key);
    return local?.hasFailures() ? Math.max(local.waitMs(), globalThrottle.waitMs()) : 0;
  };
  const globalLoginWaitMs = (): number => security?.loginThrottle ? security.loginThrottle.globalWaitMs() : globalThrottle.waitMs();
  const recordLoginFailure = (key: string): void => {
    if (security?.loginThrottle) { security.loginThrottle.failed(key); return; }
    loginThrottles.failed(key); globalThrottle.failed();
  };
  const recordLoginSuccess = (key: string): void => {
    if (security?.loginThrottle) { security.loginThrottle.succeeded(key); return; }
    loginThrottles.get(key)?.succeeded(); globalThrottle.succeeded();
  };
  const clearLoginLockouts = (): void => {
    if (security?.loginThrottle) { security.loginThrottle.clearAll(); return; }
    loginThrottles.clear(); globalThrottle.succeeded();
  };
  const TOTP_CHALLENGE_TTL_MS = 3 * 60_000;
  const MAX_TOTP_CHALLENGES = 64;
  const pendingTotpChallenges = new Map<string, { key: string; expiresAt: number; attempts: number }>();
  const pruneChallenges = (): void => {
    const now = Date.now();
    for (const [id, item] of pendingTotpChallenges) if (now >= item.expiresAt) pendingTotpChallenges.delete(id);
  };
  const issueTotpChallenge = (key: string): string => {
    pruneChallenges();
    while (pendingTotpChallenges.size >= MAX_TOTP_CHALLENGES) {
      const oldest = pendingTotpChallenges.keys().next().value;
      if (oldest === undefined) break;
      pendingTotpChallenges.delete(oldest);
    }
    const id = randomBytes(24).toString('base64url');
    pendingTotpChallenges.set(id, { key, expiresAt: Date.now() + TOTP_CHALLENGE_TTL_MS, attempts: 0 });
    return id;
  };
  const findTotpChallengeForKey = (key: string): [string, { key: string; expiresAt: number; attempts: number }] | null => {
    pruneChallenges();
    for (const entry of pendingTotpChallenges) {
      if (entry[1].key === key) return entry;
    }
    return null;
  };
  const deleteTotpChallengesForKey = (key: string): void => {
    for (const [id, item] of pendingTotpChallenges) {
      if (item.key === key) pendingTotpChallenges.delete(id);
    }
  };
  const wantsJson = (request: IncomingMessage): boolean => String(request.headers.accept ?? '').includes('application/json');
  // The form's own page sends its real Origin with the post (no-referrer would make it "null", as sandboxed pages send).
  const loginPage = (response: ServerResponse, status: number, notice = '') => {
    response.writeHead(status, { ...PAGE_HEADERS, 'referrer-policy': 'same-origin' });
    response.end(password ? loginForm(notice) : LOGIN_REQUIRED);
  };
  const replyLoginError = (request: IncomingMessage, response: ServerResponse, status: number, code: string, notice: string) => {
    if (wantsJson(request)) return sendJson(response, status, { code, message: notice });
    return loginPage(response, status, notice);
  };
  const replyTotpRequired = (request: IncomingMessage, response: ServerResponse, challenge: string, notice = '') => {
    if (wantsJson(request)) {
      return sendJson(response, 401, { code: 'totp_required', challenge, message: notice || '请输入 6 位 TOTP 验证码或一次性恢复码' }, { 'x-pa-auth-code': 'totp_required' });
    }
    response.writeHead(401, { ...PAGE_HEADERS, 'referrer-policy': 'same-origin', 'x-pa-auth-code': 'totp_required' });
    response.end(totpLoginForm(challenge, notice));
  };
  let verifying = false;
  // The form posts from this page only. Browsers name the fetch site on every post; an older one without it still names
  // the origin, which must be this one ("null" comes from sandboxed and data: pages). No Origin at all is not a browser.
  const sameOrigin = (request: IncomingMessage): boolean => {
    const origin = request.headers.origin, site = request.headers['sec-fetch-site'];
    if (site !== undefined) return site === 'same-origin' || site === 'none';
    const reqHost = request.headers.host;
    return origin === undefined || (Boolean(reqHost) && (origin === `http://${reqHost}` || origin === `https://${reqHost}`));
  };
  async function passwordLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!password) { request.resume(); return loginPage(response, 401); }
    if (!sameOrigin(request) || !String(request.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) { request.resume(); return loginPage(response, 403, '请从登录页提交'); }
    const address = clientAddress(request), key = throttleAddress(address);
    const busy = () => replyLoginError(request, response, 429, 'login_locked', `尝试次数过多，请 ${Math.max(1, Math.ceil(loginWaitMs(key) / 1000))} 秒后再试`);
    if (loginWaitMs(key) > 0) { request.resume(); return busy(); }
    // The body is read before taking the check, so a client that sends it slowly holds up nobody else.
    let form: URLSearchParams;
    try { form = new URLSearchParams((await readBody(request, MAX_LOGIN_BYTES)).toString('utf8')); }
    catch (error) {
      if (!(error instanceof ContractError) || error.status !== 413) throw error;
      closeAfterResponse(response);
      return loginPage(response, 413, '请求体过大');
    }
    if (response.destroyed || request.socket.destroyed) return;
    // One check at a time, so parallel guesses cannot outrun the counter.
    if (loginWaitMs(key) > 0 || verifying) return busy();

    const challenge = form.get('challenge')?.trim() ?? '';
    const totpInput = form.get('totp')?.trim() ?? '';
    if (challenge) {
      pruneChallenges();
      const pending = pendingTotpChallenges.get(challenge);
      if (!pending || pending.key !== key || Date.now() >= pending.expiresAt) {
        pendingTotpChallenges.delete(challenge);
        security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_totp_expired', target: 'login', summary: '2FA 登录挑战已过期或来源不匹配', outcome: 'denied', statusCode: 401 });
        return replyLoginError(request, response, 401, 'totp_challenge_expired', '两步验证已过期，请重新输入登录密码');
      }
      if (!security?.totp?.isEnabled()) {
        pendingTotpChallenges.delete(challenge);
        return replyLoginError(request, response, 401, 'totp_disabled', '两步验证状态已变更，请重新输入登录密码');
      }
      verifying = true;
      let checked: { ok: true; method: 'totp' | 'recovery' } | { ok: false; reason: string };
      try {
        if (globalLoginWaitMs() > 0) await delay(500);
        checked = await security.totp.verify(totpInput);
      } finally { verifying = false; }
      if (!checked.ok) {
        recordLoginFailure(key);
        pending.attempts += 1;
        const locked = loginWaitMs(key);
        const detail = checked.reason === 'replayed' ? '该验证码已使用，请等待下一周期新验证码' : '动态验证码或恢复码错误';
        security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_totp_failed', target: 'login', summary: `${detail}${locked ? `，已锁定 ${Math.ceil(locked / 1000)} 秒` : ''}`, outcome: 'denied', statusCode: locked ? 429 : 401 });
        log(`页面登录 2FA 验证失败（来自 ${address}，${checked.reason}）${locked ? `，已锁定 ${Math.ceil(locked / 1000)} 秒` : ''}`);
        if (locked > 0) {
          pendingTotpChallenges.delete(challenge);
          return replyLoginError(request, response, 429, 'login_locked', `${detail}，已锁定 ${Math.ceil(locked / 1000)} 秒`);
        }
        if (pending.attempts >= 3) {
          pendingTotpChallenges.delete(challenge);
          return replyLoginError(request, response, 401, 'totp_challenge_expired', `${detail}，请重新输入登录密码`);
        }
        return replyTotpRequired(request, response, challenge, detail);
      }
      pendingTotpChallenges.delete(challenge);
      recordLoginSuccess(key);
      const cookie = sessionCookie(request);
      security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_success', target: 'login', summary: `密码 + ${checked.method === 'recovery' ? '恢复码' : 'TOTP'} 登录成功`, outcome: 'ok', statusCode: 303 });
      log(`页面密码 + ${checked.method === 'recovery' ? '恢复码' : '2FA'} 登录成功（来自 ${address}，当前 ${sessions.count()} 个会话）`);
      response.writeHead(303, { ...PAGE_HEADERS, location: '/', 'set-cookie': cookie });
      response.end();
      return;
    }

    verifying = true;
    let ok: boolean;
    try {
      // Fresh prefixes can still authenticate under global backoff. Bound the cost even if every table slot is locked.
      if (globalLoginWaitMs() > 0) await delay(500);
      ok = await verifyPassword(form.get('password') ?? '', password);
    }
    finally { verifying = false; }
    if (!ok) {
      recordLoginFailure(key);
      const locked = loginWaitMs(key);
      security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_password_failed', target: 'login', summary: locked ? `密码错误，已锁定 ${Math.ceil(locked / 1000)} 秒` : '密码错误', outcome: 'denied', statusCode: 401 });
      log(`页面登录密码错误（来自 ${address}）${locked ? `，已锁定 ${Math.ceil(locked / 1000)} 秒` : ''}`);
      return replyLoginError(request, response, 401, 'invalid_password', locked ? `密码错误，已锁定 ${Math.ceil(locked / 1000)} 秒` : '密码错误');
    }
    const totpLoadError = security?.totp?.loadError() ?? null;
    if (totpLoadError) {
      security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_totp_error', target: 'login', summary: 'totp.json 状态异常，拒绝降级放行', outcome: 'error', statusCode: 503 });
      log(`页面登录已拒绝：totp.json 异常（${totpLoadError}）`);
      return replyLoginError(request, response, 503, 'totp_unavailable', '两步验证配置文件 totp.json 异常，请检查权限或通过本机 access-url 登录处理');
    }
    if (security?.totp?.isEnabled()) {
      if (totpInput) {
        verifying = true;
        let checked: { ok: true; method: 'totp' | 'recovery' } | { ok: false; reason: string };
        try { checked = await security.totp.verify(totpInput); } finally { verifying = false; }
        if (!checked.ok) {
          recordLoginFailure(key);
          const existing = findTotpChallengeForKey(key);
          const challengeId = existing ? existing[0] : issueTotpChallenge(key);
          const pending = existing ? existing[1] : pendingTotpChallenges.get(challengeId)!;
          pending.attempts += 1;
          const locked = loginWaitMs(key);
          const detail = checked.reason === 'replayed' ? '该验证码已使用，请等待下一周期新验证码' : '动态验证码或恢复码错误';
          security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_totp_failed', target: 'login', summary: `${detail}${locked ? `，已锁定 ${Math.ceil(locked / 1000)} 秒` : ''}`, outcome: 'denied', statusCode: locked ? 429 : 401 });
          if (locked > 0) {
            deleteTotpChallengesForKey(key);
            return replyLoginError(request, response, 429, 'login_locked', `${detail}，已锁定 ${Math.ceil(locked / 1000)} 秒`);
          }
          if (pending.attempts >= 3) {
            pendingTotpChallenges.delete(challengeId);
            return replyLoginError(request, response, 401, 'totp_challenge_expired', `${detail}，请重新输入登录密码`);
          }
          return replyTotpRequired(request, response, challengeId, detail);
        }
        deleteTotpChallengesForKey(key);
        recordLoginSuccess(key);
        const cookie = sessionCookie(request);
        security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_success', target: 'login', summary: `密码 + ${checked.method === 'recovery' ? '恢复码' : 'TOTP'} 登录成功`, outcome: 'ok', statusCode: 303 });
        log(`页面密码 + ${checked.method === 'recovery' ? '恢复码' : '2FA'} 登录成功（来自 ${address}，当前 ${sessions.count()} 个会话）`);
        response.writeHead(303, { ...PAGE_HEADERS, location: '/', 'set-cookie': cookie });
        response.end();
        return;
      }
      const existing = findTotpChallengeForKey(key);
      const nextChallenge = existing && existing[1].attempts > 0 ? existing[0] : issueTotpChallenge(key);
      security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_totp_challenge', target: 'login', summary: '密码核验通过，等待 2FA 动态验证码', outcome: 'denied', statusCode: 401 });
      return replyTotpRequired(request, response, nextChallenge, '');
    }
    recordLoginSuccess(key);
    const cookie = sessionCookie(request);
    security?.audit?.record({ sessionId: null, ip: address, method: 'POST', path: '/login', action: 'auth.login_success', target: 'login', summary: '页面密码登录成功', outcome: 'ok', statusCode: 303 });
    log(`页面密码登录成功（来自 ${address}，当前 ${sessions.count()} 个会话）`);
    response.writeHead(303, { ...PAGE_HEADERS, location: '/', 'set-cookie': cookie });
    response.end();
  }
  // A read-only token's answers are masked and size-capped on their way out; a session's pass unchanged (docs/mcp.md 3).
  // gzip: the client takes a gzip body; zipped: the bytes sent when the answer went out compressed (docs/dexspread.md 33).
  const tokenAnswers = new WeakMap<ServerResponse, { redact: ReplyRedactor; bytes: number; scopes: readonly ReadScope[]; gzip: boolean; ifNoneMatch?: string; zipped?: number }>();
  const sessionGzip = new WeakSet<ServerResponse>();
  let activeSessionGzips = 0;
  const readViews = new ReadViewCache();
  const negotiated = new WeakMap<ServerResponse, { key: string; known: string }>();
  const moduleReplyGuards = new WeakMap<ServerResponse, () => ModuleJsonReply | undefined>();
  const responseErrorCodes = new WeakMap<ServerResponse, string>();
  function negotiate(request: IncomingMessage, response: ServerResponse, url: URL, body?: unknown): void {
    const known = request.headers[READ_CACHE];
    if (typeof known !== 'string' || (known !== '1' && versionLength(known) < 0) || !isDisplayRead(request.method!, url.pathname)) return;
    const key = createHash('sha256').update(JSON.stringify([request.method, url.pathname, url.search, body])).digest('base64url');
    negotiated.set(response, { key, known });
  }
  function checkReply(response: ServerResponse, status: number): ModuleJsonReply | undefined {
    if (status === 401 || status === 403) return;
    try {
      return moduleReplyGuards.get(response)?.();
    } catch {
      return { status: 500, body: { code: 'internal', message: '执行器内部错误' } };
    }
  }
  const tokenGzipByEtag = new Map<string, Buffer>();
  let tokenGzipBytes = 0;
  const rememberTokenGzip = (etag: string, zipped: Buffer): void => {
    if (zipped.length > READ_TOKEN_MAX_BYTES) return;
    const old = tokenGzipByEtag.get(etag);
    if (old) { tokenGzipBytes -= old.length; tokenGzipByEtag.delete(etag); }
    tokenGzipByEtag.set(etag, zipped);
    tokenGzipBytes += zipped.length;
    while (tokenGzipBytes > 2 * 1024 * 1024 || tokenGzipByEtag.size > 32) {
      const oldest = tokenGzipByEtag.keys().next().value!;
      tokenGzipBytes -= tokenGzipByEtag.get(oldest)!.length;
      tokenGzipByEtag.delete(oldest);
    }
  };
  const send = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}, validate = true): void => {
    const refusal = validate ? checkReply(response, status) : undefined;
    if (refusal) ({ status, body } = refusal);
    if (body && typeof body === 'object' && !Array.isArray(body) && typeof (body as { code?: unknown }).code === 'string') {
      responseErrorCodes.set(response, (body as { code: string }).code.slice(0, 64));
    }
    const answer = tokenAnswers.get(response);
    if (!answer) {
      const read = negotiated.get(response);
      let outStatus = status;
      let payload: string;
      let outHeaders: Record<string, string> = headers;
      let cachedGzip: Buffer | undefined;
      let rememberGzip: ((zipped: Buffer) => void) | undefined;
      let replyVersion: string | undefined;
      if (read && status === 200) {
        const reply = readViewReply(readViews, read.key, read.known, body);
        outStatus = reply.status;
        payload = reply.text ?? '';
        outHeaders = { ...headers, ...reply.headers };
        cachedGzip = reply.gzip;
        rememberGzip = reply.rememberGzip;
        replyVersion = reply.headers[READ_VERSION];
      } else {
        if (read && [401, 403, 404, 409, 423].includes(status)) readViews.delete(read.key);
        payload = JSON.stringify(body) ?? '';
      }
      const canGzip = outStatus === 200
        && headers[CONTROL_HEADER] !== '1'
        && outHeaders['content-encoding'] === undefined
        && sessionGzip.has(response);
      if (canGzip && cachedGzip && Buffer.byteLength(payload) >= JSON_GZIP_MIN_BYTES) {
        return sendJsonText(response, outStatus, cachedGzip, { ...outHeaders, vary: 'Accept-Encoding', 'content-encoding': 'gzip' });
      }
      if (canGzip && activeSessionGzips < MAX_SESSION_GZIPS && Buffer.byteLength(payload) >= JSON_GZIP_MIN_BYTES) {
        const baseHeaders = { ...outHeaders, vary: 'Accept-Encoding' };
        activeSessionGzips++;
        try {
          // On libuv's thread pool, not this thread; the answer goes out whole either way.
          gzip(payload, { level: 4 }, (error, zipped) => {
            activeSessionGzips--;
            if (response.destroyed || response.headersSent) return;
            const lateRefusal = validate && !refusal ? checkReply(response, status) : undefined;
            if (lateRefusal) {
              if (read && (!replyVersion || readViews.get(read.key)?.version === replyVersion)) {
                readViews.delete(read.key);
              }
              return sendJson(response, lateRefusal.status, lateRefusal.body, headers);
            }
            if (error) return sendJsonText(response, outStatus, payload, baseHeaders);
            rememberGzip?.(zipped);
            sendJsonText(response, outStatus, zipped, { ...baseHeaders, 'content-encoding': 'gzip' });
          });
        } catch {
          activeSessionGzips--;
          sendJsonText(response, outStatus, payload, baseHeaders);
        }
        return;
      }
      return sendJsonText(response, outStatus, payload, canGzip ? { ...outHeaders, vary: 'Accept-Encoding' } : outHeaders);
    }
    const masked = answer.redact(body);
    const payload = JSON.stringify(masked.value);
    const bytes = Buffer.byteLength(payload);
    if (bytes > READ_TOKEN_MAX_BYTES) {
      const refusal = JSON.stringify({ code: 'too_large', message: `应答超过 ${READ_TOKEN_MAX_BYTES / 1024} KiB，请缩小查询范围（如减小 limit）` });
      answer.bytes = Buffer.byteLength(refusal);
      return sendJsonText(response, 413, refusal);
    }
    // Control-plane handoff (e.g. split-mode legacy /api/update) is parsed directly by control/main.ts: never 304 or gzip it.
    if (headers[CONTROL_HEADER] === '1') {
      masked.commit();
      answer.bytes = bytes;
      return sendJsonText(response, status, payload, headers);
    }
    const baseHeaders = answer.gzip ? { ...headers, vary: 'Accept-Encoding' } : headers;
    // Weak ETag over the post-redaction, post-projection JSON payload (RFC 9110: encoding may vary with gzip; scope/key changes always miss).
    const etag = status === 200 ? `W/"tp-${createHash('sha256').update(payload).digest('base64url').slice(0, 22)}"` : undefined;
    if (etag && etagMatches(answer.ifNoneMatch, etag)) {
      masked.commit();
      answer.bytes = 0;
      response.writeHead(304, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...baseHeaders, etag });
      response.end();
      return;
    }
    const outHeaders = etag ? { ...baseHeaders, etag } : baseHeaders;
    answer.bytes = bytes;
    if (!answer.gzip || bytes < JSON_GZIP_MIN_BYTES) {
      masked.commit();
      return sendJsonText(response, status, payload, outHeaders);
    }
    const cachedTokenGzip = etag ? tokenGzipByEtag.get(etag) : undefined;
    if (cachedTokenGzip) {
      masked.commit();
      answer.zipped = cachedTokenGzip.length;
      return sendJsonText(response, status, cachedTokenGzip, { ...outHeaders, 'content-encoding': 'gzip' });
    }
    // On libuv's thread pool, not this thread; the answer goes out whole either way.
    gzip(payload, { level: 4 }, (error, zipped) => {
      if (response.destroyed || response.headersSent) return;
      const lateRefusal = validate && !refusal ? checkReply(response, status) : undefined;
      if (lateRefusal) return send(response, lateRefusal.status, lateRefusal.body, headers, false);
      masked.commit();
      if (error) return sendJsonText(response, status, payload, outHeaders);
      if (etag) rememberTokenGzip(etag, zipped);
      answer.zipped = zipped.length;
      sendJsonText(response, status, zipped, { ...outHeaders, 'content-encoding': 'gzip' });
    });
  };
  /**
   * A request with an Authorization header (docs/mcp.md 3): never a session, only a valid token, only a GET on the
   * whitelist, within the limits. Each step answers on its own and the whitelist check comes before any route runs.
   */
  async function tokenRoute(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    request.resume();
    const started = performance.now();
    const address = clientAddress(request);
    let tokenId: string | null = null;
    // A locked address is answered without a log line, so wrong tokens cannot fill the log (as with the password).
    const key = throttleAddress(address);
    const localWait = tokenThrottles.get(key)?.waitMs() ?? 0;
    const locked = (wait: number) => sendJson(response, 429, { code: 'token_locked', message: `令牌错误次数过多，请 ${Math.ceil(wait / 1000)} 秒后再试` }, { 'retry-after': String(Math.ceil(wait / 1000)) });
    if (localWait > 0) return locked(localWait);
    const mixed = request.headers.cookie !== undefined;
    const bearer = !mixed && /^Bearer ([^\s]{1,200})$/.exec(String(request.headers.authorization));
    const checked = bearer && readTokens ? readTokens.check(bearer[1]!) : { ok: false as const, reason: 'invalid' as const };
    if (!checked.ok) {
      const wait = globalTokenFailures.waitMs();
      if (wait > 0) return locked(wait);
      tokenThrottles.failed(key);
      globalTokenFailures.failed();
    }
    // One line per request, in the service log (logs.sqlite, 14 days); never the token itself. Only a request with the
    // valid token counts as a use on the page.
    response.once('close', () => {
      if (tokenId) readTokens?.record(tokenId);
      const bytes = tokenAnswers.get(response)?.bytes ?? Number(response.getHeader('content-length') ?? 0);
      const zipped = tokenAnswers.get(response)?.zipped;
      const outcome = response.writableFinished ? `${response.statusCode}，${bytes} 字节${zipped === undefined ? '' : `（gzip ${zipped}）`}` : '连接中断';
      log(`只读令牌${tokenId ? ` ${tokenId}` : '（无效）'} ${request.method ?? '?'} ${url.pathname} → ${outcome}，${Math.round(performance.now() - started)} ms（来自 ${address}）`);
    });
    if (mixed) return sendJson(response, 403, { code: 'token_cookie', message: '令牌请求不能同时带会话 cookie' });
    if (!checked.ok) return sendJson(response, 401, { code: 'token', message: checked.reason === 'expired' ? '令牌已到期，请在设置页重新生成' : '令牌无效或已吊销' });
    tokenThrottles.get(key)?.succeeded();
    tokenId = checked.id;
    // The token's own name, scopes and expiry, for the MCP server to list only the tools it may call; the session gets 404.
    // Not on the whitelist and needing no scope, but under the same limits as every other token request.
    const self = request.method === 'GET' && url.pathname === '/api/read-token/self' && !url.search;
    const scope = !self && request.method === 'GET' ? readTokenScope(url) : null;
    if (!self && scope === null) return sendJson(response, 403, { code: 'read_only', message: '只读令牌不能访问这个接口' });
    if (scope !== null && !checked.scopes.includes(scope)) return sendJson(response, 403, { code: 'token_scope', scope, message: `这个令牌没有「${READ_SCOPE_NAMES[scope]}」（${scope}）范围，请在设置页生成带这个范围的令牌` });
    const release = readTokens!.admit(checked.id, READ_TOKEN_BULK_ROUTES.has(url.pathname));
    if (!release) return sendJson(response, 429, { code: 'token_rate', message: `请求过于频繁：每个令牌每分钟最多 ${READ_TOKEN_PER_MINUTE} 次（样本、逐笔、信号的分页导出另计 ${READ_TOKEN_BULK_PER_MINUTE} 次）、同时 ${READ_TOKEN_CONCURRENT} 个，全部令牌同时最多 ${READ_TOKEN_TOTAL_CONCURRENT} 个` }, { 'retry-after': '5' });
    response.once('close', release);
    if (self) {
      const answer = readTokens!.self(checked.id);
      return answer ? sendJson(response, 200, answer) : sendJson(response, 401, { code: 'token', message: '令牌无效或已吊销' });
    }
    const redact = readTokens!.replyRedactor(checked.id, url.pathname);
    if (!redact) { release(); return sendJson(response, 401, { code: 'token', message: '令牌无效或已吊销' }); }
    const rawIfNoneMatch = request.headers['if-none-match'];
    tokenAnswers.set(response, {
      redact,
      bytes: 0,
      scopes: checked.scopes,
      gzip: acceptsGzip(request.headers['accept-encoding']),
      ...(typeof rawIfNoneMatch === 'string' && rawIfNoneMatch.length <= MAX_IF_NONE_MATCH_LENGTH ? { ifNoneMatch: rawIfNoneMatch } : {}),
    });
    return serve(request, response, url, controlRoute(request.method, url.pathname));
  }
  const tokenThrottles = addressFailures(tokenThrottle);
  const globalTokenFailures = makeThrottle(GLOBAL_LOGIN_LIMITS);
  const controlHandoffs = new WeakSet<ServerResponse>();
  const requestWatchSigs = new WeakMap<IncomingMessage, string>();
  let lastVarScreenerWatchSig: string | null = null;
  const handOff = (response: ServerResponse): void => {
    controlHandoffs.add(response);
    response.writeHead(204, { [CONTROL_HEADER]: '1', 'cache-control': 'no-store' });
    response.end();
  };

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!allowedHost(request.headers.host ?? '')) return send(response, 421, { code: 'host', message: '访问地址不在允许范围内' });
    if (privateSocket && request.headers[EXECUTION_HEADER] !== executionBuild) return send(response, 503, { code: 'execution_version', message: '页面与执行器版本尚未匹配，请稍后重试' }, { [EXECUTION_HEADER]: executionBuild });
    const rawUrl = request.url ?? '/';
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
      return send(response, 400, { code: 'invalid_url', message: '请求路径无效' });
    }
    let url: URL;
    try { url = new URL(rawUrl, 'http://localhost'); }
    catch { return send(response, 400, { code: 'invalid_url', message: '请求路径无效' }); }
    if (rawUrl.startsWith(tradeWritePrefix) && !url.pathname.startsWith(tradeWritePrefix)) {
      return send(response, 404, { code: 'not_found', message: '不存在' });
    }
    // Before the login and the cookie: a token never logs in, opens the page or acts as a session.
    if (request.headers.authorization !== undefined) return tokenRoute(request, response, url);
    if (request.method === 'POST' && url.pathname === '/login') return passwordLogin(request, response);
    if (request.method === 'GET' && url.pathname === '/login') {
      const token = url.searchParams.get('token');
      // Without a token it is the password form (or the access-url notice when no password is set).
      if (token === null || !sameSecret(token, accessToken)) {
        if (token !== null) {
          const address = clientAddress(request), key = throttleAddress(address);
          const wait = loginWaitMs(key);
          if (wait > 0) {
            return loginPage(response, 429, `尝试次数过多，请 ${Math.max(1, Math.ceil(wait / 1000))} 秒后再试`);
          }
          recordLoginFailure(key);
          security?.audit?.record({ sessionId: null, ip: address, method: 'GET', path: '/login', action: 'auth.login_access_url_failed', target: 'login', summary: 'access-url 登录令牌无效', outcome: 'denied', statusCode: 401 });
        }
        return loginPage(response, token === null && password ? 200 : 401, token === null ? '' : '登录链接无效或已过期');
      }
      // Whoever reads access-url may lift a lockout a guesser left, anywhere.
      clearLoginLockouts();
      const cookie = sessionCookie(request);
      security?.audit?.record({ sessionId: null, ip: clientAddress(request), method: 'GET', path: '/login', action: 'auth.login_access_url', target: 'login', summary: 'access-url 登录成功并清除锁定', outcome: 'ok', statusCode: 303 });
      log(`登录链接登录成功（来自 ${clientAddress(request)}，当前 ${sessions.count()} 个会话）`);
      response.writeHead(303, { ...PAGE_HEADERS, location: '/', 'set-cookie': cookie });
      response.end();
      return;
    }
    // The one /api path open without a login. The answer is a single boolean: an outsider who can reach the port
    // learns that the service runs and nothing about accounts, balances, configuration or why it is not ready.
    if (ready && request.method === 'GET' && url.pathname === '/api/ready') {
      const ok = ready();
      const headers: Record<string, string> = {};
      if (privateSocket) {
        headers[EXECUTION_HEADER] = executionBuild;
        headers[LISTEN_HEADER] = JSON.stringify([browserPort, host ?? null]);
        const sample = request.headers[CONTROL_COUNTERS_HEADER];
        if (typeof sample === 'string' && sample.length <= 512) {
          try { views?.observeControl?.(sample, url.searchParams.get('runtimeProbe')); } catch { /* telemetry cannot affect readiness */ }
        }
        const check = request.headers[CONFIG_CHECK_HEADER];
        if (configBuild && typeof check === 'string' && /^[a-f0-9]{64}$/.test(check)) headers[CONFIG_MATCH_HEADER] = sameSecret(check, configBuild) ? '1' : '0';
      }
      return send(response, ok ? 200 : 503, { ready: ok }, headers);
    }
    const kind = controlRoute(request.method, url.pathname);
    if (kind === 'page') {
      if (!authorized(request)) return loginPage(response, 401);
      if (privateSocket) return handOff(response);
      if (app) { response.writeHead(200, APP_HEADERS); response.end(app.index); return; }
      const fallback = page ?? (await import('./page.ts'))[executor.environment === 'mainnet' ? 'LIVE_PAGE' : 'PAGE'];
      response.writeHead(200, PAGE_HEADERS);
      response.end(fallback);
      return;
    }
    if (kind === 'asset' && (app || privateSocket)) {
      if (!authorized(request)) return send(response, 401, { code: 'session', message: '需要登录' });
      if (privateSocket) return handOff(response);
      const asset = app?.assets.get(url.pathname.slice('/assets/'.length));
      if (!asset) return send(response, 404, { code: 'not_found', message: '不存在' });
      sendWebAsset(response, asset, request.headers['accept-encoding']);
      return;
    }
    if (!url.pathname.startsWith('/api/')) return send(response, 404, { code: 'not_found', message: '不存在' });
    if (!authorized(request)) return send(response, 401, { code: 'session', message: password ? '会话无效，请刷新页面重新登录' : '会话无效，请使用数据目录 access-url 中的登录链接重新打开' });
    const activeSession = requestSessions.get(request)!.session;
    const reqAddress = clientAddress(request);
    security?.observeClientIp?.(activeSession.id, reqAddress);
    const isWriteRequest = request.method !== 'GET' && request.method !== 'HEAD';
    const writeMethod = request.method ?? 'POST';
    const rawAuditPath = tradeRequestOriginalWritePath(url.pathname) ?? url.pathname;
    const canonicalAuditPath = rawAuditPath.length > 1 ? rawAuditPath.replace(/\/+$/, '') || '/' : rawAuditPath;
    if (isWriteRequest && security?.audit && !isNonAuditedWriteRoute(writeMethod, canonicalAuditPath)) {
      let recorded = false;
      const recordWriteAudit = (closedEarly: boolean) => {
        if (recorded) return;
        recorded = true;
        const aborted = closedEarly && !response.writableEnded;
        if (!aborted && response.statusCode === 200 && writeMethod.toUpperCase() === 'POST' && canonicalAuditPath === '/api/var-screener/watch') {
          const watchSig = requestWatchSigs.get(request);
          if (watchSig !== undefined) {
            if (watchSig === lastVarScreenerWatchSig) return;
            lastVarScreenerWatchSig = watchSig;
          }
        }
        const isControlHandoff = !aborted && controlHandoffs.has(response);
        const errCode = responseErrorCodes.get(response);
        const statusCode = aborted ? 0 : response.statusCode;
        const detail = aborted
          ? (errCode ? `aborted ${errCode}` : 'aborted')
          : isControlHandoff
            ? `${statusCode} control_handoff`
            : (errCode ? `${statusCode} ${errCode}` : `${statusCode}`);
        security.audit!.record({
          sessionId: activeSession.id,
          ip: reqAddress,
          method: writeMethod,
          path: canonicalAuditPath,
          ...(isControlHandoff && canonicalAuditPath === '/api/update/apply' ? { action: 'system.update_authorize' } : {}),
          summary: `${writeMethod} ${canonicalAuditPath} (${detail})`,
          ...(aborted ? { outcome: 'error' as const } : {}),
          statusCode,
        });
      };
      response.once('finish', () => recordWriteAudit(false));
      response.once('close', () => recordWriteAudit(true));
    }
    if (isWriteRequest && (request.headers['x-pa-executor'] !== '1' || !String(request.headers['content-type'] ?? '').startsWith('application/json'))) return send(response, 403, { code: 'csrf', message: '缺少本页面请求标记' });
    if (isWriteRequest && security?.stepUp) {
      // CrossEx 的任务控制与人工交接共用路径。与模块共享同一次默认上限的 JSON 解析，保留原编号校验。
      let controlAction: unknown;
      if ((tradeRequestOriginalWritePath(url.pathname) ?? url.pathname) === '/api/crossex/control') {
        const body = readJson(request);
        controlBodies.set(request, body);
        controlAction = (await body as { action?: unknown } | null)?.action;
        if (activeCookie(request)?.session.id !== activeSession.id) return send(response, 401, { code: 'session', message: '会话已失效' });
      }
      const rawStepUp = request.headers['x-pa-stepup-token'];
      const stepUpToken = typeof rawStepUp === 'string' ? rawStepUp.trim() : undefined;
      const stepUpResult = security.stepUp.checkWrite({
        method: request.method ?? 'POST',
        path: url.pathname,
        sessionId: activeSession.id,
        token: stepUpToken,
        controlAction,
        ...browserProof(request),
      });
      if (!stepUpResult.ok) {
        return send(response, 403, {
          code: 'step_up_required',
          category: stepUpResult.category,
          scope: stepUpResult.scope,
          label: stepUpResult.label,
          methods: stepUpResult.methods,
          message: stepUpResult.message,
        });
      }
    }
    if ((request.method === 'GET' || isDisplayRead(request.method ?? '', url.pathname)) && acceptsGzip(request.headers['accept-encoding'])) {
      sessionGzip.add(response);
    }
    // The page's own session: what it is, logging this browser out, or every browser (sessions.ts).
    if (url.pathname === '/api/session' && request.method === 'GET') {
      const current = requestSessions.get(request)!.session;
      return send(response, 200, { createdAt: current.createdAt, expiresAt: current.expiresAt === Number.MAX_SAFE_INTEGER ? null : current.expiresAt, count: sessions.count() });
    }
    if (request.method === 'POST' && (url.pathname === '/api/session/logout' || url.pathname === '/api/session/logout-all')) {
      exactKeys(await readJson(request), []);
      const all = url.pathname.endsWith('-all');
      if (all) security?.stepUp?.revokeAll();
      else security?.stepUp?.revokeSession(activeSession.id);
      const removed = all ? sessions.removeAll() : Number(sessions.remove(requestSessions.get(request)!.value));
      if (all || sessions.count() === 0) readViews.clear();
      // The sessions are gone from this process either way, so the cookie is cleared either way. Only a removal on disk
      // is reported as done: otherwise a restart would bring them back (sessions.ts persisted()).
      if (!sessions.persisted()) {
        log(`${all ? `注销全部 ${removed} 个页面会话` : '页面会话退出'}未能写入会话文件，服务重启后可能恢复（来自 ${clientAddress(request)}）`);
        return send(response, 500, { code: 'session_not_persisted', message: `${all ? '已注销的会话' : '本会话'}在当前服务中已失效，但会话文件无法写入、删除或改写，服务重启后可能恢复。请修复数据目录的写权限后重新登录（登录时会补写会话文件），或在重启服务前手动删除数据目录中的 http-session 文件。` }, { 'set-cookie': clearedCookie(request) });
      }
      log(`${all ? `已注销全部 ${removed} 个页面会话` : '页面会话已退出'}（来自 ${clientAddress(request)}）`);
      return send(response, 200, { removed }, { 'set-cookie': clearedCookie(request) });
    }
    // The token's own management: the logged-in page only, never the token (docs/mcp.md 2).
    if (url.pathname === '/api/read-token' || url.pathname.startsWith('/api/read-token/')) {
      if (!readTokens) return send(response, 404, { code: 'not_found', message: '本服务没有只读接口令牌' });
      if (request.method === 'GET' && url.pathname === '/api/read-token') return send(response, 200, readTokens.view());
      // generate takes a name and the scopes (docs/mcp.md 8.4); revoke one id, or every token only with { all: true }.
      const manage = (work: () => unknown) => {
        try { return send(response, 200, work()); }
        catch (error) {
          if (!(error instanceof ReadTokenError)) throw error;
          return send(response, error.code === 'token_limit' || error.code === 'token_revoking' ? 409 : error.code === 'token_unknown' ? 404 : 400, { code: error.code, message: error.message });
        }
      };
      if (request.method === 'POST' && url.pathname === '/api/read-token/generate') {
        const { name, scopes } = exactKeys(await readJson(request), ['name', 'scopes']);
        return manage(() => readTokens.generate({ name, scopes }));
      }
      if (request.method === 'POST' && url.pathname === '/api/read-token/revoke') {
        // One token by its id, or every token only when asked for in so many words: an empty body (a page from before
        // v0.85.0 revoking its single token) is refused rather than taken as "all".
        const { id, all } = exactKeys(await readJson(request), [], ['id', 'all']);
        if (all === true && id === undefined) return manage(() => readTokens.revoke());
        if (all !== undefined || typeof id !== 'string' || !/^[0-9a-f]{8}$/.test(id)) return send(response, 400, { code: 'token_input', message: '须给出 id（令牌编号，8 位十六进制），或只给 all: true 吊销全部' });
        return manage(() => readTokens.revoke(id));
      }
      if (request.method === 'POST' && url.pathname === '/api/read-token/lookup') {
        const { alias } = exactKeys(await readJson(request), ['alias']);
        if (typeof alias !== 'string' || !/^(acct|addr|tx)-[0-9a-f]{8}$/.test(alias.trim())) return send(response, 400, { code: 'invalid_alias', message: '别名格式应为 acct-、addr- 或 tx- 加 8 位十六进制' });
        return send(response, 200, { alias: alias.trim(), original: readTokens.lookup(alias) });
      }
      return send(response, 404, { code: 'not_found', message: '不存在' });
    }
    if (request.method === 'GET') negotiate(request, response, url);
    return serve(request, response, url, kind);
  }

  async function serveModule(request: IncomingMessage, response: ServerResponse, url: URL, method: string, moduleRoute: RegisteredModuleRoute, numberedDomain?: TradeRequestDomain): Promise<void> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.once('close', cancel);
    let streaming = false;
    const timer = moduleRoute.timeoutMs === undefined ? undefined : setTimeout(() => {
      cancel();
      if (streaming) response.destroy();
    }, moduleRoute.timeoutMs).unref();
    const tokenAnswer = tokenAnswers.get(response);
    const token = tokenAnswer !== undefined;
    let parsed: Promise<unknown> | undefined;
    try {
      const context: ModuleRequest = {
        url, method, params: moduleRoute.params, signal: controller.signal,
        ...(numberedDomain ? { numberedTradeWrite: true as const } : {}),
        ...(tokenAnswer ? { access: 'read-token', scopes: tokenAnswer.scopes } : { access: 'session', sessionId: sessionId(request) }),
        ...(!token && url.pathname.startsWith('/api/security/') ? {
          stepUpBrowser: {
            ...browserProof(request),
            isCurrent: () => !controller.signal.aborted && activeCookie(request)?.session.id === sessionId(request),
            setProof(value: string) {
              const secure = request.headers.origin?.startsWith('https://') ? '; Secure' : '';
              response.setHeader('set-cookie', cookieName(request) + '_trade=' + value +
                '; Path=/api/; HttpOnly; SameSite=Strict' + secure + (value ? '' : '; Max-Age=0'));
            },
            setUpdateProof(value: string, maxAgeSeconds: number) {
              const secure = request.headers.origin?.startsWith('https://') ? '; Secure' : '';
              response.setHeader('set-cookie', cookieName(request) + '_update=' + value +
                '; Path=/api/update/apply; HttpOnly; SameSite=Strict' + secure + '; Max-Age=' + maxAgeSeconds);
            },
          },
        } : {}),
        readJson: options => parsed ??= (controlBodies.get(request) ?? readJson(request, options?.maxBytes, options?.tooLarge)).then(body => {
          const requestId = (body as { requestId?: unknown } | null)?.requestId;
          if (numberedDomain) {
            const validId = usesExecutionRequestIds(numberedDomain) ? isVersionedExecutionRequestId : validTradeRequestId;
            if (!validId(requestId)) throw new ContractError(400, 'request_id', '交易请求须携带本版本的原编号');
          } else if (method === 'POST' && isVersionedExecutionRequestId(requestId) &&
              usesExecutionRequestIds(tradeRequestWriteDomain(url.pathname, tradeReaders))) {
            throw new ContractError(400, 'request_id', '新版交易编号须使用版本化入口');
          }
          if (!token && method === 'POST') {
            negotiate(request, response, url, body);
            if (url.pathname === '/api/var-screener/watch') {
              const sig = computeVarScreenerWatchSig(body);
              if (sig !== null) requestWatchSigs.set(request, sig);
            }
          }
          return body;
        }),
        guardReply: check => { moduleReplyGuards.set(response, check); },
      };
      const reply = await moduleRoute.handle(context);
      if (response.destroyed) return;
      if (reply.kind === 'disconnect') { response.destroy(); return; }
      if (reply.kind === 'sse') {
        if (token || method !== 'GET') return send(response, 403, { code: 'read_only', message: '事件流须通过页面会话读取' });
        if (controller.signal.aborted) return send(response, 504, { code: 'timeout', message: '事件流启动超时' });
        const refusal = checkReply(response, 200);
        if (refusal) return send(response, refusal.status, refusal.body, {}, false);
        streaming = true;
        await reply.start(openModuleSse(request, response, controller.signal));
        return;
      }
      if (reply.kind === 'text') {
        if (token) return send(response, 403, { code: 'read_only', message: '文本导出须通过页面会话读取' });
        const refusal = checkReply(response, reply.status);
        if (refusal) return send(response, refusal.status, refusal.body, {}, false);
        const bytes = Buffer.from(reply.body, 'utf8');
        response.writeHead(reply.status, {
          'content-type': reply.contentType,
          'content-length': bytes.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...reply.headers,
        });
        response.end(bytes);
        return;
      }
      send(response, reply.status, reply.body);
    } finally {
      clearTimeout(timer);
      if (!streaming) response.off('close', cancel);
    }
  }

  /** The routes behind the session (or the read-only token's whitelist), once the caller is let in. */
  async function serve(request: IncomingMessage, response: ServerResponse, url: URL, kind: ReturnType<typeof controlRoute>): Promise<void> {
    const method = request.method ?? '';
    if (url.pathname.startsWith(tradeWritePrefix)) {
      const write = method === 'POST' && !tokenAnswers.has(response) ? tradeRequestWriteTarget(url.pathname, tradeReaders) : undefined;
      if (write) {
        const target = commonRoutes.match(method, write.original) ?? moduleHttp?.match(method, write.original);
        if (target) {
          const originalUrl = new URL(url);
          originalUrl.pathname = write.original;
          return serveModule(request, response, originalUrl, method, target, write.domain);
        }
      }
      return send(response, 404, { code: 'not_found', message: '不存在' });
    }
    const commonRoute = commonRoutes.match(method, url.pathname);
    if (commonRoute) return serveModule(request, response, url, method, commonRoute);
    if (request.method === 'GET' && url.pathname === '/api/shell') {
      const mounted = shell?.();
      const defaults = { oil: false, options: false, asset: false, news: false, varlighter: false, mev: false, fundingbook: false };
      return send(response, 200, {
        generation: executor.generation, retired: executor.retired, transport: executor.environment === 'mainnet' ? 'live' : 'simulated',
        modules: { ...defaults, ...mounted?.modules },
        monitor: mounted?.monitor ?? null,
        ...(views?.tickerTape ? { tickerTape: true } : {}),
      } satisfies ShellView);
    }
    if (request.method === 'GET' && url.pathname === '/api/state') {
      // The built page shows neither the jobs nor the notional limits of this view and reads it every two seconds, so it
      // passes jobs=0. The fallback page, the read-only MCP tool and every other caller get the full view.
      const withJobs = url.searchParams.get('jobs') !== '0';
      return send(response, 200, {
        ...views?.stateFields?.(),
        generation: executor.generation, retired: executor.retired, transport: executor.environment === 'mainnet' ? 'live' : 'simulated',
        accounts: executor.accounts(), ...(withJobs ? { notionalLimits: executor.notionalLimits(), jobs: executor.recentJobs(20) } : {}),
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/host') {
      if (!views?.host) return send(response, 404, { code: 'not_found', message: '本服务没有服务器状态' });
      const view = await views.host() as Record<string, unknown>;
      const token = tokenAnswers.get(response);
      return send(response, 200, token && !token.scopes.includes('portfolio') ? readTokenHostView(view) : view);
    }
    if (request.method === 'GET' && url.pathname === '/api/status') {
      if (!views?.status) return send(response, 404, { code: 'not_found', message: '本服务没有运行状态' });
      const view = views.status();
      const token = tokenAnswers.get(response);
      if (token) return send(response, 200, token.scopes.includes('portfolio') ? view : readTokenSystemStatus(view));
      return send(response, 200, views.inFlightJobs ? { ...view, inFlightJobs: views.inFlightJobs() } : view);
    }
    if (isSettingsPath(url.pathname) && await serveSettingsRoute({
      path: url.pathname, kind, request, response, imports, update: views?.update, privateSocket,
      token: tokenAnswers.has(response), send, handOff,
    })) return;
    const securityRoute = security?.routes?.match(method, url.pathname);
    if (securityRoute) return serveModule(request, response, url, method, securityRoute);
    const moduleRoute = moduleHttp?.match(method, url.pathname);
    if (moduleRoute) return serveModule(request, response, url, method, moduleRoute);
    return send(response, 404, { code: 'not_found', message: '不存在' });
  }

  return boundedHttpServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (response.destroyed || response.headersSent) { response.destroy(); return; }
      if (error instanceof ContractError && error.status === 413) closeAfterResponse(response);
      if (error instanceof ContractError) send(response, error.status, { code: error.code, message: error.message }, error.status === 413 ? { connection: 'close' } : {});
      else send(response, 500, { code: 'internal', message: '执行器内部错误' });
    });
  });
}
