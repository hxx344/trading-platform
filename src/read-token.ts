// The read-only API tokens (docs/mcp.md 2, 3 and 8.4): up to READ_TOKEN_MAX tokens, each with a name and the scopes it
// may read, made and revoked only from the logged-in page. <data dir>/read-token.json (version 2) keeps each token's
// digest (never the token), dates, request counts and sent reminders, plus one masking key and one alias table shared by
// all tokens, so every token reads the same aliases. A version 1 file (one token, before v0.85.0) is read as one token
// named MCP with every scope and rewritten as version 2 on the next write. A manager that observes deletion forgets
// the tokens. install.sh also clears credentials between writer generations, before any new manager opens the file.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRedactor, type Redactor } from './read-redact.ts';
import type { HubPositions } from './asset/positions-types.ts';
import type { FundingArbMultiLegView } from './funding-arb/multi-leg-types.ts';
import type { UpdateView } from './service/update-types.ts';
export {
  readTokenApyxExecView,
  readTokenApyxFlashLoopView,
  readTokenCapYtHistoryView,
  readTokenCapYtView,
  readTokenCrossExLocalHistoryView,
  readTokenCrossExStateView,
  readTokenCrowdSecView,
  readTokenExDivStateView,
  readTokenFundingArbBackfillView,
  readTokenFundingArbDetailView,
  readTokenFundingArbStateView,
  readTokenTokenRegimeAlphaControlView,
  readTokenTokenRegimeDetailView,
  readTokenTokenRegimeStateView,
  readTokenOnchainDiscountDetailView,
  readTokenOnchainDiscountStateView,
} from './read-projections.ts';

export const READ_TOKEN_FILE = 'read-token.json';
export const READ_TOKEN_START_PENDING = '.read-token-start-pending';
export const READ_TOKEN_TTL_MS = 90 * 86_400_000;
/** The page and the sidebar warn from this long before expiry; the robot sends at 7 days and at 1 day. */
export const READ_TOKEN_WARN_MS = 7 * 86_400_000;
const REMINDERS = [{ key: '7d', beforeMs: 7 * 86_400_000 }, { key: '1d', beforeMs: 86_400_000 }] as const;
/** Per token (aligned with workbench agent-feed; multi-source MCP tools & concurrent agent calls). */
export const READ_TOKEN_PER_MINUTE = 120;
/** Per token, counted apart from READ_TOKEN_PER_MINUTE: the paged exports a local backtest pulls (READ_TOKEN_BULK_ROUTES). */
export const READ_TOKEN_BULK_PER_MINUTE = 120;
export const READ_TOKEN_CONCURRENT = 4;
/** All tokens together, so several cannot crowd out the trading work. */
export const READ_TOKEN_TOTAL_CONCURRENT = 8;
export const READ_TOKEN_MAX = 8;
/** A token answer larger than this is refused with 413 rather than cut, so the caller narrows the query. */
export const READ_TOKEN_MAX_BYTES = 512 * 1024;
export const READ_TOKEN_PATTERN = /^tpr_[A-Za-z0-9_-]{43}$/;
export const READ_SCOPES = ['public', 'system', 'portfolio'] as const;
export type ReadScope = typeof READ_SCOPES[number];
export const READ_SCOPE_NAMES: Record<ReadScope, string> = { public: '公开行情', system: '系统状态', portfolio: '账户与策略' };
const NAME_MAX = 40;
const HOUR_MS = 3_600_000;
const FLUSH_MS = 60_000;
const MAX_ALIASES = 5_000;
const CONTROL = /[\u0000-\u001f\u007f]/;

interface StoredToken {
  id: string; name: string; scopes: ReadScope[]; digest: string; createdAt: number; expiresAt: number;
  lastUsedAt: number | null; hours: [number, number][]; reminded: string[];
}
interface Stored { version: 2; redactKey: string; aliases: [string, string][]; tokens: StoredToken[] }

export interface ReadTokenItem {
  id: string; name: string; scopes: ReadScope[]; state: 'active' | 'expired';
  createdAt: number; expiresAt: number; lastUsedAt: number | null;
  /** Requests in the last 24 hours (whole hours), refused ones included. */
  requests24h: number;
  /** Within READ_TOKEN_WARN_MS of expiry, or expired: the page and the sidebar show a notice. */
  warn: boolean;
}
export interface ReadTokenView { tokens: ReadTokenItem[]; max: number; error: string | null }
/** What a token reads about itself (GET /api/read-token/self): no digest, no key. */
export interface ReadTokenSelf {
  id: string;
  name: string;
  scopes: ReadScope[];
  expiresAt: number;
  limits: { perMinute: number; bulkPerMinute: number; concurrent: number };
}

const digestOf = (token: string): Buffer => createHash('sha256').update(token).digest();
const isInt = (value: unknown): value is number => Number.isSafeInteger(value);
const isHours = (value: unknown) => Array.isArray(value) && value.every(row => Array.isArray(row) && row.length === 2 && row.every(isInt));
const isStrings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string');
const isAliases = (value: unknown) => Array.isArray(value) && value.every(row => Array.isArray(row) && row.length === 2 && row.every(part => typeof part === 'string'));

/** The name as stored, or null: 1–40 characters after trimming, no control characters. */
export function readTokenName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 1 && [...name].length <= NAME_MAX && !CONTROL.test(name) ? name : null;
}
/** The scopes as stored (in READ_SCOPES order, no repeats), or null for an empty list or an unknown scope. */
export function readTokenScopes(value: unknown): ReadScope[] | null {
  if (!Array.isArray(value) || !value.length || !value.every(scope => (READ_SCOPES as readonly unknown[]).includes(scope))) return null;
  return READ_SCOPES.filter(scope => value.includes(scope));
}

function parseToken(raw: unknown): StoredToken | null {
  const value = raw as Partial<StoredToken> | null;
  if (value === null || typeof value !== 'object') return null;
  const scopes = readTokenScopes(value.scopes);
  const ok = typeof value.id === 'string' && /^[0-9a-f]{8}$/.test(value.id) && readTokenName(value.name) === value.name && scopes !== null && scopes.length === value.scopes!.length
    && typeof value.digest === 'string' && /^[0-9a-f]{64}$/.test(value.digest) && isInt(value.createdAt) && isInt(value.expiresAt)
    && (value.lastUsedAt === null || isInt(value.lastUsedAt)) && isHours(value.hours) && isStrings(value.reminded);
  return ok ? value as StoredToken : null;
}

function parse(raw: unknown): Stored {
  const value = raw as Record<string, unknown> | null;
  const invalid = new Error('read-token.json 格式无效');
  if (value === null || typeof value !== 'object' || typeof value.redactKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.redactKey) || !isAliases(value.aliases)) throw invalid;
  if (value.version === 1) {
    // The single token before v0.85.0 keeps working as it was: every scope, same id, dates, key and aliases.
    const token = parseToken({ ...value, name: 'MCP', scopes: [...READ_SCOPES] });
    if (!token) throw invalid;
    const { id, name, scopes, digest, createdAt, expiresAt, lastUsedAt, hours, reminded } = token;
    return { version: 2, redactKey: value.redactKey, aliases: value.aliases as [string, string][], tokens: [{ id, name, scopes, digest, createdAt, expiresAt, lastUsedAt, hours, reminded }] };
  }
  if (value.version !== 2 || !Array.isArray(value.tokens) || !value.tokens.length || value.tokens.length > READ_TOKEN_MAX) throw invalid;
  const tokens = value.tokens.map(parseToken);
  if (tokens.some(token => token === null) || new Set(tokens.map(token => token!.id)).size !== tokens.length) throw invalid;
  return { version: 2, redactKey: value.redactKey, aliases: value.aliases as [string, string][], tokens: tokens as StoredToken[] };
}

export class ReadTokenError extends Error {
  readonly code: 'token_input' | 'token_limit' | 'token_unknown' | 'token_revoking';
  constructor(code: ReadTokenError['code'], message: string) { super(message); this.code = code; }
}

export type ReadTokenCheck = { ok: true; id: string; name: string; scopes: ReadScope[] } | { ok: false; reason: 'none' | 'invalid' | 'expired' };
export type ReplyRedactor = (body: unknown) => { value: unknown; commit: () => void };

function rememberAlias(table: Map<string, string>, alias: string, original: string): boolean {
  if (table.get(alias) === original) return false;
  table.delete(alias);
  table.set(alias, original);
  while (table.size > MAX_ALIASES) table.delete(table.keys().next().value!);
  return true;
}

export interface ReadTokens {
  view(): ReadTokenView;
  /** Adds a token (at most READ_TOKEN_MAX); the plain token is returned once and never stored. */
  generate(input: { name: unknown; scopes: unknown }): { token: string; id: string; view: ReadTokenView };
  /** Revokes one token, or every token without an id; with the last one gone the aliases and the key go too. */
  revoke(id?: string): ReadTokenView;
  /** The token behind this bearer when it matches a stored digest and has not expired. */
  check(token: string): ReadTokenCheck;
  /** What the token with this id reads about itself, or null once revoked. */
  self(id: string): ReadTokenSelf | null;
  /**
   * A slot under the token's per-minute and concurrent limits and the total concurrent one, or null; release it when the
   * answer is done. `bulk`: a paged export (READ_TOKEN_BULK_ROUTES), counted against READ_TOKEN_BULK_PER_MINUTE instead.
   */
  admit(id: string, bulk?: boolean): (() => void) | null;
  /** Counts one request (refused ones too) for the page's statistics. */
  record(id: string): void;
  /** The masking of token answers (one key for all tokens); null without a token. */
  redactor(): Redactor | null;
  /** Stage one reply's aliases until its masked JSON passes the HTTP size limit. */
  replyRedactor(id: string, path: string): ReplyRedactor | null;
  /** The original behind an alias handed out to any token. */
  lookup(alias: string): string | null;
  /**
   * Expiry reminders now due, each returned once (kept across restarts). With `send`, each is passed to it first and
   * marked only once it returned: a send that throws leaves the reminder due for the next call.
   */
  dueReminders(send?: (text: string) => void): string[];
  flush(): void;
}

export function createReadTokens({ dir, now = Date.now, log = line => process.stderr.write(`${line}\n`) }: { dir: string; now?: () => number; log?: (line: string) => void }): ReadTokens {
  const file = join(dir, READ_TOKEN_FILE);
  const witness = join(dir, READ_TOKEN_START_PENDING);
  const awaitingCleanup = () => {
    try { return lstatSync(witness, { throwIfNoEntry: false }) !== undefined; }
    catch { return true; }
  };
  const revoking = '密码变更的令牌清理尚未确认，请完成安装器重试后再签发';
  let stored: Stored | null = null;
  let loadError: string | null = null;
  try { if (!awaitingCleanup()) stored = parse(JSON.parse(readFileSync(file, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // An unreadable file accepts no token; the page shows why and generating a new one replaces it.
      loadError = error instanceof Error ? error.message : String(error);
      log(`只读接口令牌文件无法读取，令牌已停用：${loadError}`);
    }
  }
  const aliases = new Map<string, string>(stored?.aliases ?? []);
  let redact: Redactor | null = null;
  let cachedKeyStr: string | null = null;
  let cachedKeyBuf: Buffer | null = null;
  const digestBufByHex = new Map<string, Buffer>();
  const getKeyBuf = (key: string): Buffer => {
    if (cachedKeyStr !== key || !cachedKeyBuf) {
      cachedKeyStr = key;
      cachedKeyBuf = Buffer.from(key, 'base64url');
    }
    return cachedKeyBuf;
  };
  const getDigestBuf = (hex: string): Buffer => {
    let buf = digestBufByHex.get(hex);
    if (!buf) {
      buf = Buffer.from(hex, 'hex');
      if (digestBufByHex.size >= 32) digestBufByHex.clear();
      digestBufByHex.set(hex, buf);
    }
    return buf;
  };
  let dirty = false, flushedAt = 0;
  let externallyRevoked = false;
  const revokedIds = new Set<string>();
  const limits = new Map<string, { recent: number[]; bulk: number[]; running: number }>();
  let running = 0;

  const write = (value: Stored | null) => {
    if (value === null) { rmSync(file, { force: true }); return; }
    const temp = join(dir, `.read-token.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify({ ...value, aliases: [...aliases] })}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temp, file);
    } catch (error) { rmSync(temp, { force: true }); throw error; }
  };
  const forget = () => {
    stored = null;
    redact = null;
    cachedKeyStr = null;
    cachedKeyBuf = null;
    digestBufByHex.clear();
    dirty = false;
    aliases.clear();
    limits.clear();
  };
  /**
   * Forget externally deleted credentials before using the cached records. A stats rename that already passed this
   * check can still finish, so the installer also clears the file after writer exit and before the next writer starts.
   */
  const vanished = () => {
    if (awaitingCleanup()) { externallyRevoked = true; forget(); return true; }
    if (stored && !existsSync(file)) {
      log('只读接口令牌文件已被删除，全部令牌已吊销');
      externallyRevoked = true;
      forget();
    }
    return false;
  };
  const flush = () => {
    vanished();
    if (!dirty || !stored) return;
    dirty = false; flushedAt = now();
    try { write(stored); } catch (error) { log(`只读接口令牌统计写入失败：${error instanceof Error ? error.message : String(error)}`); }
  };
  const touch = () => { dirty = true; if (now() - flushedAt >= FLUSH_MS) flush(); };
  const makeRedactor = () => {
    if (!stored) return null;
    const key = stored.redactKey;
    return createRedactor(getKeyBuf(key), (alias, original) => {
      if (!vanished() && stored?.redactKey === key && rememberAlias(aliases, alias, original)) touch();
    });
  };
  redact = makeRedactor();
  const find = (id: string) => stored?.tokens.find(token => token.id === id) ?? null;

  const item = (token: StoredToken, at: number): ReadTokenItem => {
    const since = Math.floor(at / HOUR_MS) * HOUR_MS - 23 * HOUR_MS, expired = at >= token.expiresAt;
    return {
      id: token.id, name: token.name, scopes: [...token.scopes], state: expired ? 'expired' : 'active',
      createdAt: token.createdAt, expiresAt: token.expiresAt, lastUsedAt: token.lastUsedAt,
      requests24h: token.hours.filter(([hour]) => hour >= since).reduce((sum, [, count]) => sum + count, 0),
      warn: expired || token.expiresAt - at <= READ_TOKEN_WARN_MS,
    };
  };
  const view = (): ReadTokenView => {
    const pending = vanished();
    const at = now();
    return { tokens: stored ? stored.tokens.map(token => item(token, at)) : [], max: READ_TOKEN_MAX, error: pending ? revoking : loadError };
  };

  return {
    view,
    generate({ name: rawName, scopes: rawScopes }) {
      if (vanished()) throw new ReadTokenError('token_revoking', revoking);
      const name = readTokenName(rawName), scopes = readTokenScopes(rawScopes);
      if (name === null) throw new ReadTokenError('token_input', `名称须为 1–${NAME_MAX} 个字，不含控制字符`);
      if (scopes === null) throw new ReadTokenError('token_input', `范围须从 ${READ_SCOPES.join('、')} 中至少选一个`);
      if (stored && stored.tokens.length >= READ_TOKEN_MAX) throw new ReadTokenError('token_limit', `最多 ${READ_TOKEN_MAX} 个令牌，请先吊销不用的`);
      const token = `tpr_${randomBytes(32).toString('base64url')}`;
      const at = now();
      let id: string;
      do id = randomBytes(4).toString('hex'); while (find(id));
      const entry: StoredToken = { id, name, scopes, digest: digestOf(token).toString('hex'), createdAt: at, expiresAt: at + READ_TOKEN_TTL_MS, lastUsedAt: null, hours: [], reminded: [] };
      // The first token (or the first after a damaged file) starts a new key and an empty alias table.
      const fresh = !stored;
      if (fresh) aliases.clear();
      const next: Stored = stored ? { ...stored, tokens: [...stored.tokens, entry] } : { version: 2, redactKey: randomBytes(32).toString('base64url'), aliases: [], tokens: [entry] };
      write(next);
      stored = next; loadError = null; dirty = false; externallyRevoked = false; revokedIds.delete(id);
      if (fresh) redact = makeRedactor();
      log(`只读接口令牌已生成：编号 ${id}（${name}，范围 ${scopes.join('、')}），${new Date(entry.expiresAt).toISOString().slice(0, 10)} 到期`);
      return { token, id, view: view() };
    },
    revoke(id) {
      vanished();
      if (id !== undefined && !find(id)) throw new ReadTokenError('token_unknown', `没有编号为 ${id} 的令牌`);
      const gone = stored ? stored.tokens.filter(token => id === undefined || token.id === id) : [];
      const left = stored ? stored.tokens.filter(token => !gone.includes(token)) : [];
      if (left.length) {
        const next: Stored = { ...stored!, tokens: left };
        write(next);
        stored = next; dirty = false;
        for (const token of gone) { limits.delete(token.id); revokedIds.add(token.id); }
      } else {
        for (const token of gone) revokedIds.add(token.id);
        write(null);
        forget(); loadError = null;
      }
      for (const token of gone) log(`只读接口令牌已吊销：编号 ${token.id}（${token.name}）`);
      return view();
    },
    check(token) {
      // Deleted from outside: refused from the next request on, not only after a restart.
      if (vanished() || !stored) return { ok: false, reason: 'none' };
      if (!READ_TOKEN_PATTERN.test(token)) return { ok: false, reason: 'invalid' };
      const digest = digestOf(token);
      const match = stored.tokens.find(entry => timingSafeEqual(digest, getDigestBuf(entry.digest)));
      if (!match) return { ok: false, reason: 'invalid' };
      if (now() >= match.expiresAt) return { ok: false, reason: 'expired' };
      return { ok: true, id: match.id, name: match.name, scopes: [...match.scopes] };
    },
    self(id) {
      if (vanished() || !stored) return null;
      const token = find(id);
      return token
        ? {
            id: token.id,
            name: token.name,
            scopes: [...token.scopes],
            expiresAt: token.expiresAt,
            limits: { perMinute: READ_TOKEN_PER_MINUTE, bulkPerMinute: READ_TOKEN_BULK_PER_MINUTE, concurrent: READ_TOKEN_CONCURRENT },
          }
        : null;
    },
    admit(id, bulk = false) {
      if (vanished() || externallyRevoked || revokedIds.has(id) || (stored !== null && !find(id))) return null;
      const at = now();
      let limit = limits.get(id);
      if (!limit) { limit = { recent: [], bulk: [], running: 0 }; limits.set(id, limit); }
      const recent = bulk ? limit.bulk : limit.recent;
      while (recent.length && at - recent[0]! >= 60_000) recent.shift();
      if (recent.length >= (bulk ? READ_TOKEN_BULK_PER_MINUTE : READ_TOKEN_PER_MINUTE) || limit.running >= READ_TOKEN_CONCURRENT || running >= READ_TOKEN_TOTAL_CONCURRENT) return null;
      recent.push(at);
      limit.running += 1; running += 1;
      const held = limit;
      let released = false;
      return () => { if (!released) { released = true; held.running -= 1; running -= 1; } };
    },
    record(id) {
      if (vanished() || !stored) return;
      const token = find(id);
      if (!token) return;
      const at = now(), hour = Math.floor(at / HOUR_MS) * HOUR_MS;
      token.lastUsedAt = at;
      const last = token.hours.at(-1);
      if (last && last[0] === hour) last[1] += 1; else token.hours.push([hour, 1]);
      token.hours = token.hours.filter(([start]) => start > hour - 24 * HOUR_MS);
      touch();
    },
    redactor: () => { vanished(); return redact; },
    replyRedactor(id, path) {
      if (vanished() || !stored || !find(id)) return null;
      const key = stored.redactKey;
      const keyBuf = getKeyBuf(key);
      return body => {
        // A rejected history can contain more references than the entire shared lookup table.
        const pending = new Map<string, string>();
        const mask = createRedactor(keyBuf, (alias, original) => rememberAlias(pending, alias, original));
        return {
          value: mask(body, path),
          commit() {
            if (vanished() || stored?.redactKey !== key || !find(id)) return;
            let changed = false;
            for (const [alias, original] of pending) if (rememberAlias(aliases, alias, original)) changed = true;
            if (changed) touch();
          },
        };
      };
    },
    lookup: alias => { vanished(); return aliases.get(alias.trim()) ?? null; },
    dueReminders(send) {
      vanished();
      if (!stored) return [];
      const at = now(), texts: string[] = [];
      for (const token of stored.tokens) {
        const left = token.expiresAt - at;
        if (left <= 0) continue;
        // Only the nearest reminder due: a token generated 3 days before expiry gets the 1-day one, not both at once.
        const due = REMINDERS.filter(reminder => left <= reminder.beforeMs).at(-1);
        if (!due || token.reminded.includes(due.key)) continue;
        const days = Math.max(1, Math.ceil(left / 86_400_000));
        const text = `【只读接口令牌即将到期】「${token.name}」（编号 ${token.id}）将在 ${days} 天内到期（${new Date(token.expiresAt).toISOString().replace('T', ' ').slice(0, 16)} UTC）。到期后用它的 MCP 客户端无法读取，请在「设置 → 只读接口令牌」生成新令牌并更新客户端的令牌文件。`;
        send?.(text);
        // Marking the farther ones too keeps a restart from sending the 7-day one after the 1-day one.
        for (const reminder of REMINDERS) if (reminder.beforeMs >= due.beforeMs && !token.reminded.includes(reminder.key)) token.reminded.push(reminder.key);
        dirty = true; flush();
        texts.push(text);
      }
      return texts;
    },
    flush,
  };
}

/**
 * The GET routes a read-only token may call (docs/mcp.md 3.1), with the scope a token needs (8.4) and the query
 * parameters each takes; anything else, another parameter included, is refused with 403. Kept apart from the routes so
 * the list is reviewed as one table: each entry answers no credential, and except for `/api/asset/positions` (which uses
 * the read-only positions cache with TTL/concurrency bounds, docs/mcp.md 9) reads only this process's memory or local
 * databases. public: market quotes and the news feed; system: the platform's own health; portfolio: accounts, positions,
 * the modules' records and Var/Lighter's strategy data.
 */
export const READ_TOKEN_ROUTES: readonly { path: string | RegExp; scope: ReadScope; query: readonly string[] }[] = [
  { path: '/api/status', scope: 'system', query: [] },
  { path: '/api/shell', scope: 'system', query: [] },
  { path: '/api/feishu-alerts', scope: 'system', query: [] },
  { path: '/api/state', scope: 'portfolio', query: ['jobs'] },
  { path: /^\/api\/jobs\/[0-9a-f-]{36}$/i, scope: 'portfolio', query: [] },
  { path: '/api/logs', scope: 'portfolio', query: ['before', 'limit'] },
  { path: '/api/logs/problems', scope: 'portfolio', query: ['before', 'limit'] },
  { path: '/api/oil/state', scope: 'portfolio', query: [] },
  { path: '/api/oil/market', scope: 'portfolio', query: [] },
  { path: '/api/hynix/state', scope: 'portfolio', query: [] },
  { path: '/api/hynix/market', scope: 'portfolio', query: [] },
  { path: '/api/goldoil/state', scope: 'portfolio', query: [] },
  { path: '/api/goldoil/market', scope: 'portfolio', query: [] },
  { path: '/api/oil/pnl', scope: 'portfolio', query: ['range', 'page'] },
  { path: '/api/oil/rules', scope: 'portfolio', query: [] },
  { path: '/api/monitor/state', scope: 'portfolio', query: [] },
  { path: '/api/monitor/oil/alerts', scope: 'portfolio', query: [] },
  { path: '/api/monitor/hynix/alerts', scope: 'portfolio', query: [] },
  { path: '/api/monitor/goldoil/alerts', scope: 'portfolio', query: [] },
  { path: '/api/monitor/perpetual/alerts', scope: 'portfolio', query: [] },
  { path: '/api/monitor/perpetual/paper', scope: 'portfolio', query: [] },
  { path: '/api/monitor/perpetual/chain-arb-background', scope: 'portfolio', query: [] },
  { path: '/api/native-spread/state', scope: 'portfolio', query: [] },
  { path: '/api/native-spread/symbols', scope: 'portfolio', query: [] },
  { path: '/api/fundingbook/state', scope: 'portfolio', query: [] },
  { path: '/api/fundingbook/round', scope: 'portfolio', query: ['id'] },
  { path: '/api/mev/state', scope: 'portfolio', query: [] },
  { path: '/api/options/state', scope: 'portfolio', query: [] },
  { path: '/api/options/performance', scope: 'portfolio', query: [] },
  // Pure in-memory option chain & RFQ snapshots (src/options/engine.ts), no exchange call.
  { path: '/api/options/market', scope: 'portfolio', query: ['expiry'] },
  { path: '/api/options/rfq', scope: 'portfolio', query: [] },
  { path: '/api/update', scope: 'system', query: [] },
  // docs/mcp.md 8.3: Var/Lighter (public market data and the strategy state, local database only), the server's own load,
  // the monitors' quote snapshots and the EQN feed. None asks an exchange; Var/Lighter's POSTs (backtest included) stay out.
  { path: '/api/varlighter/state', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/symbol', scope: 'portfolio', query: ['symbol', 'hours', 'points'] },
  { path: '/api/varlighter/readiness', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/samples', scope: 'portfolio', query: ['symbol', 'after', 'limit'] },
  { path: '/api/varlighter/ticks', scope: 'portfolio', query: ['symbol', 'leg', 'after', 'limit'] },
  { path: '/api/varlighter/signals', scope: 'portfolio', query: ['symbol', 'after', 'limit'] },
  { path: '/api/varlighter/live', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/scalp', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/scalp/telemetry', scope: 'portfolio', query: ['hours', 'limit', 'symbol'] },
  { path: '/api/varlighter/scalp/profit', scope: 'portfolio', query: ['hours', 'symbol', 'points'] },
  { path: '/api/varlighter/maker', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/maker/telemetry', scope: 'portfolio', query: ['hours', 'limit', 'symbol'] },
  { path: '/api/varlighter/double-maker', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/arb', scope: 'portfolio', query: [] },
  { path: '/api/varlighter/arb/history', scope: 'portfolio', query: ['symbol', 'hours', 'points'] },
  { path: '/api/varlighter/accounts', scope: 'portfolio', query: ['venue', 'trades', 'funding', 'points', 'live'] },
  { path: '/api/varlighter/entropy-cost', scope: 'portfolio', query: ['from', 'to', 'limit', 'account'] },
  { path: '/api/varlighter/lead', scope: 'portfolio', query: ['compact'] },
  { path: '/api/varlighter/lead/analyze', scope: 'portfolio', query: ['symbol', 'leadSource', 'hours', 'from', 'to', 'events', 'series'] },
  { path: '/api/varlighter/order-bench', scope: 'portfolio', query: [] },
  { path: '/api/host', scope: 'system', query: [] },
  { path: '/api/metrics/runtime', scope: 'system', query: ['before'] },
  { path: '/api/monitor/perpetual/diagnostics', scope: 'system', query: [] },
  { path: /^\/api\/monitor\/(oil|goldoil|hynix|anthropic)\/quote$/, scope: 'public', query: [] },
  { path: /^\/api\/monitor\/(oil|hynix)\/funding$/, scope: 'public', query: [] },
  { path: /^\/api\/monitor\/(oil|goldoil|hynix|anthropic)\/candles$/, scope: 'public', query: ['days'] },
  { path: '/api/monitor/perpetual/summary', scope: 'public', query: [] },
  { path: '/api/monitor/perpetual/screen-meta', scope: 'public', query: [] },
  {
    path: '/api/monitor/perpetual/funding-ranking',
    scope: 'public',
    query: ['preset', 'excludeVenues', 'category', 'minFdvUsd', 'maxRank', 'minVolume24h', 'minOi', 'allowUnsupportedOiByVolume'],
  },
  { path: '/api/monitor/perpetual/quote', scope: 'public', query: ['base'] },
  // Reading the moves keeps the EQN poll going for another 90 seconds (src/news/feed.ts): public, bounded, no credential.
  { path: '/api/news', scope: 'public', query: [] },
  { path: '/api/news/moves', scope: 'public', query: [] },
  // Deribit public IV monitor snapshot (in-memory only, no exchange call, no account data).
  { path: '/api/options/iv', scope: 'public', query: ['currency', 'window'] },
  // 令牌读取不唤醒按需 WS / 公开 REST（touch: false），只读当前内存快照与本地历史；支持服务端筛选与分页避免超 512 KiB。
  { path: '/api/var-screener', scope: 'public', query: ['compact', 'onlyOpen', 'symbol', 'venue', 'category'] },
  {
    path: '/api/var-screener/screen',
    scope: 'public',
    query: [
      'q', 'category', 'contractType', 'venue', 'onlyOpen', 'hideStale', 'onlyLive',
      'spreadTier', 'basis', 'minOi', 'maxOi', 'maxSpreadBps', 'minVolume24h',
      'sort', 'window', 'paybackBasis', 'extExecMode', 'stability', 'maxPaybackDays',
      'limit', 'offset', 'includeVenues',
    ],
  },
  { path: '/api/var-screener/funding-stats', scope: 'public', query: ['window', 'venue', 'sufficient', 'symbol', 'grade', 'limit', 'offset'] },
  { path: '/api/var-screener/history', scope: 'public', query: ['symbol', 'venue', 'hours'] },
  // 令牌读取不唤醒 30s 活跃轮询（touch: false），仅读公开链上与行情缓存；POST /api/apyx/refresh 不在白名单内。
  { path: '/api/apyx', scope: 'public', query: [] },
  { path: '/api/apyx/history', scope: 'public', query: ['range'] },
  // Apyx 执行端只读摘要（portfolio 范围，0 外网请求，经显式白名单投影隐藏私钥/RPC/原始委托号）。
  { path: '/api/apyx/exec/state', scope: 'portfolio', query: [] },
  { path: '/api/apyx/flash-loop/state', scope: 'portfolio', query: [] },
  // CrossEx 本地状态与历史只读摘要（portfolio 范围，仅读本地账本，0 外网请求；SSE、外部 /history 与全部 POST 仍 403）。
  { path: '/api/crossex/state', scope: 'portfolio', query: ['pair'] },
  { path: '/api/crossex/local-history', scope: 'portfolio', query: ['pair', 'view', 'status', 'limit', 'page'] },
  // 除息套利本地只读状态（portfolio 范围，跳过写恢复，0 外网请求、0 库写入；全部 POST 仍 403）。
  { path: '/api/exdiv-arb/state', scope: 'portfolio', query: [] },
  // Cap Pendle YT-stcUSD 个人仓位与本地历史缓存（portfolio 范围，touch: false / noFetch: true，0 外网请求）。
  { path: '/api/cap-yt', scope: 'portfolio', query: [] },
  { path: '/api/cap-yt/history', scope: 'portfolio', query: ['range'] },
  // 跨所资金费套利公开行情、详情与归档回补（public 范围，touch: false / noFetch: true，0 外网请求；非 portfolio 令牌隐藏自选）。
  {
    path: '/api/funding-arb/state',
    scope: 'public',
    query: [
      'preset', 'viewMode', 'window', 'execMode', 'varTier', 'paybackBasis', 'category', 'venue',
      'venues', 'excludeVenues', 'minFdvUsd', 'maxRank', 'minVolume24h', 'minOi',
      'allowUnsupportedOiByVolume', 'maxStdAnn', 'excludeFlipped',
      'stability', 'minGap', 'maxPaybackDays', 'search', 'sort', 'page', 'pageSize',
      'notional', 'holdingHours', 'leverage', 'bufferPct', 'slippageBps',
      'strategy', 'perpLeverage', 'spotUsdcBufferPct', 'stakedHypeAprPct', 'adlSplitMinUsd',
    ],
  },
  {
    path: '/api/funding-arb/multi-leg',
    scope: 'public',
    query: [
      'preset', 'legCount', 'topology', 'category', 'venue', 'excludeVenues', 'anchorSymbol', 'window',
      'capitalUsd', 'maxLeverage', 'safetySigma', 'bufferPct', 'minVolReductionPct',
      'holdingHours', 'execMode', 'varTier', 'paybackBasis', 'slippageBps', 'minLegUsd',
      'minFdvUsd', 'maxRank', 'minLegVolume24hUsd', 'minLegOiUsd', 'allowUnsupportedOiByVolume', 'maxPairStdAnnPct',
      'screen', 'sort', 'page', 'pageSize',
    ],
  },
  {
    path: '/api/funding-arb/detail',
    scope: 'public',
    query: [
      'assetKey', 'longVenue', 'shortVenue', 'hours', 'execMode', 'varTier', 'paybackBasis',
      'notional', 'holdingHours', 'leverage', 'bufferPct', 'slippageBps',
      'strategy', 'perpLeverage', 'spotUsdcBufferPct', 'stakedHypeAprPct', 'adlSplitMinUsd',
    ],
  },
  { path: '/api/funding-arb/backfill', scope: 'public', query: ['venue', 'filter', 'symbol', 'gapPage', 'page'] },
  // 币种阶段与见顶见底研判（public 范围，touch: false，0 外网请求；/api/token-regime/search 需外网故继续 403）。
  { path: '/api/token-regime/state', scope: 'public', query: [] },
  { path: '/api/token-regime/detail', scope: 'public', query: ['id', 'range', 'interval'] },
  { path: '/api/token-regime/alpha-control', scope: 'public', query: ['minAgeDays', 'maxAgeDays', 'verdict'] },
  // Top 100 链上折价与「砸盘 vs 超发」监控（public 范围，0 外网请求，经短地址白名单投影防别名表污染）。
  { path: '/api/onchain-discount/state', scope: 'public', query: [] },
  { path: '/api/onchain-discount/detail', scope: 'public', query: ['id', 'range'] },
  // CrowdSec 本机只读拦截统计（system 范围，仅读本机统计文件，0 外网请求；攻击源 IP 经 address 规则打码）。
  { path: '/api/crowdsec', scope: 'system', query: [] },
  // docs/mcp.md 9：资产账本仅开放实时持仓只读查询（受 TTL、3 路并发与只读权限校验约束）；其余 /api/asset/* 仍 403。
  { path: '/api/asset/positions', scope: 'portfolio', query: ['schemaVersion', 'exchange', 'wait'] },
];

/**
 * What a token reads of the EQN feed: each item's `url` (eqn.news's page for it) renamed `link`. `url` is an identifier
 * field for the masking, so the links would become aliases, and a few hundred a read would push real accounts' aliases
 * out of the lookup table (docs/mcp.md 8.3).
 */
export function readTokenNewsView<T extends { items: readonly { url: string | null }[] }>(view: T): unknown {
  return { ...view, items: view.items.map(({ url, ...item }) => ({ ...item, link: url })) };
}

/**
 * What a token without the portfolio scope reads of /api/status (docs/mcp.md 8.4): only the listed fields. The full
 * answer carries the Feishu outbox's recent texts (fills, alerts, executions) and the monitors' summaries, which are
 * account and strategy data; a top-level field added later stays out.
 * The execution loops keep their counts and times but not the last error's text, which is the same line the (portfolio)
 * log has.
 */
export function readTokenSystemStatus(view: Record<string, unknown>): Record<string, unknown> {
  const pick = (value: unknown, keys: readonly string[]) => value !== null && typeof value === 'object'
    ? Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, (value as Record<string, unknown>)[key]])) : value ?? null;
  const dependencies = view.dependencies !== null && typeof view.dependencies === 'object' ? (() => {
    const dep = view.dependencies as Record<string, unknown>;
    return Array.isArray(dep.incidents)
      ? { ...dep, incidents: dep.incidents.filter(item => !(item !== null && typeof item === 'object' && typeof (item as { key?: unknown }).key === 'string' && (item as { key: string }).key.startsWith('stream:'))) }
      : dep;
  })() : view.dependencies ?? null;
  return {
    health: view.health !== null && typeof view.health === 'object'
      ? { ...view.health as Record<string, unknown>, loops: Array.isArray((view.health as { loops?: unknown }).loops)
        ? ((view.health as { loops: unknown[] }).loops).map(row => row !== null && typeof row === 'object' ? (({ lastError: _, ...rest }) => rest)(row as Record<string, unknown>) : row) : undefined }
      : null,
    dependencies,
    ...(view.watch !== undefined ? { watch: view.watch } : {}),
    feishu: pick(view.feishu, ['configured', 'pending', 'retrying', 'lastSentAt', 'lastError', 'nextRetryAt', 'retentionMs']),
    ...(view.monitor !== undefined ? { monitor: pick(view.monitor, ['available', 'error']) } : {}),
    omitted: '令牌没有 portfolio 范围：飞书消息原文与各监控摘要不提供',
  };
}

/** Strips portfolio-level ASTER account streams from /api/host for system-scoped read-only tokens. */
export function readTokenHostView(view: Record<string, unknown>): Record<string, unknown> {
  return Array.isArray(view.connections)
    ? { ...view, connections: view.connections.filter(row => !(row !== null && typeof row === 'object' && (row as { id?: unknown }).id === 'streams')) }
    : view;
}

interface IndexedTokenRoute {
  readonly scope: ReadScope;
  readonly query: ReadonlySet<string>;
}
const EXACT_TOKEN_ROUTES = new Map<string, IndexedTokenRoute>();
const REGEX_TOKEN_ROUTES: { readonly pattern: RegExp; readonly route: IndexedTokenRoute }[] = [];
for (const entry of READ_TOKEN_ROUTES) {
  const indexed: IndexedTokenRoute = { scope: entry.scope, query: new Set(entry.query) };
  if (typeof entry.path === 'string') EXACT_TOKEN_ROUTES.set(entry.path, indexed);
  else REGEX_TOKEN_ROUTES.push({ pattern: entry.path, route: indexed });
}

/** The scope a read-only token needs to GET this URL, or null when no token may: the path in READ_TOKEN_ROUTES and only its query parameters. */
export function readTokenScope(url: URL): ReadScope | null {
  const route = EXACT_TOKEN_ROUTES.get(url.pathname)
    ?? REGEX_TOKEN_ROUTES.find(item => item.pattern.test(url.pathname))?.route;
  if (!route) return null;
  for (const name of url.searchParams.keys()) if (!route.query.has(name)) return null;
  return route.scope;
}
/** The paged exports a local backtest pulls in bulk (docs/dexspread.md 33): counted against READ_TOKEN_BULK_PER_MINUTE. */
export const READ_TOKEN_BULK_ROUTES: ReadonlySet<string> = new Set(['/api/varlighter/samples', '/api/varlighter/ticks', '/api/varlighter/signals']);
/** Whether some read-only token may GET this URL (its scopes aside). */
export const readTokenAllows = (url: URL): boolean => readTokenScope(url) !== null;

/**
 * What a token reads of `/api/asset/positions` (docs/mcp.md 9): explicit field whitelist only. Drops `accounts[].revision`
 * (credential ciphertext SHA-256), free-text `accounts[].name`, raw `accounts[].id` (mapped into `accountId` so
 * `createRedactor` aliases it as `acct-*`), `positions[].id` (unsalted venue account hashes), and `cycle.evidence`
 * (raw fill/bill IDs and up to 512 KiB bloat).
 */
export function readTokenAssetPositionsView(view: HubPositions): unknown {
  return {
    schemaVersion: view.schemaVersion,
    generatedAt: view.generatedAt,
    exchanges: view.exchanges.map(exchange => ({
      id: exchange.id,
      name: exchange.name,
      accounts: exchange.accounts.map(account => ({
        accountId: `${exchange.id}:${account.id}`,
        configured: account.configured,
        scopes: account.scopes.map(scope => ({
          id: scope.id,
          label: scope.label,
          status: scope.status,
          refreshing: scope.refreshing,
          fetchedAt: scope.fetchedAt,
          error: scope.error,
          positions: scope.positions.map(item => ({
            symbol: item.symbol,
            instrumentId: item.instrumentId,
            side: item.side,
            ...(item.positionSide !== undefined ? { positionSide: item.positionSide } : {}),
            quantity: item.quantity,
            quantityUnit: item.quantityUnit,
            contractSize: item.contractSize,
            entryPrice: item.entryPrice,
            markPrice: item.markPrice,
            notional: item.notional,
            unrealizedPnl: item.unrealizedPnl,
            leverage: item.leverage,
            liquidationPrice: item.liquidationPrice,
            priceCurrency: item.priceCurrency,
            notionalCurrency: item.notionalCurrency,
            pnlCurrency: item.pnlCurrency,
            marginMode: item.marginMode,
            sourceUpdatedAt: item.sourceUpdatedAt,
            ...(item.cycle !== undefined ? {
              cycle: item.cycle === null ? null : {
                status: item.cycle.status,
                since: item.cycle.since,
                closedQuantity: item.cycle.closedQuantity,
                closePrice: item.cycle.closePrice,
                realizedPnl: item.cycle.realizedPnl,
                fees: item.cycle.fees,
                funding: item.cycle.funding,
                net: item.cycle.net,
                currency: item.cycle.currency,
                note: item.cycle.note,
                updatedAt: item.cycle.updatedAt,
              },
            } : {}),
          })),
        })),
      })),
    })),
  };
}

/**
 * Explicit whitelist projection for GET /api/funding-arb/multi-leg (public scope, 0 external HTTP calls).
 * Copies only public market & solver metrics so private watchlist, account or session fields can never leak.
 */
export function readTokenFundingArbMultiLegView(view: FundingArbMultiLegView): unknown {
  return {
    generatedAt: view.generatedAt,
    capturedAt: view.capturedAt,
    solveElapsedMs: view.solveElapsedMs,
    monitorSource: view.monitorSource,
    varSource: view.varSource,
    venues: view.venues.map(v => ({
      id: v.id,
      name: v.name,
      kind: v.kind,
      ok: v.ok,
      source: v.source,
      count: v.count,
      updatedAt: v.updatedAt,
      error: v.error,
    })),
    historyMeta: {
      persisted: view.historyMeta.persisted,
      hydrating: view.historyMeta.hydrating,
      stepMinutes: view.historyMeta.stepMinutes,
      retentionDays: view.historyMeta.retentionDays,
      oldestBucketAt: view.historyMeta.oldestBucketAt,
      latestBucketAt: view.historyMeta.latestBucketAt,
      legSeriesCount: view.historyMeta.legSeriesCount,
      error: view.historyMeta.error,
    },
    ...(view.fundamentalsStatus ? {
      fundamentalsStatus: {
        ready: Boolean(view.fundamentalsStatus.ready),
        count: view.fundamentalsStatus.count,
        error: view.fundamentalsStatus.error,
      },
    } : {}),
    query: {
      legCount: view.query.legCount,
      topology: view.query.topology,
      category: view.query.category,
      venue: view.query.venue,
      anchorSymbol: view.query.anchorSymbol,
      window: view.query.window,
      capitalUsd: view.query.capitalUsd,
      maxLeverage: view.query.maxLeverage,
      safetySigma: view.query.safetySigma,
      bufferPct: view.query.bufferPct,
      minVolReductionPct: view.query.minVolReductionPct,
      holdingHours: view.query.holdingHours,
      execMode: view.query.execMode,
      varTier: view.query.varTier,
      paybackBasis: view.query.paybackBasis,
      slippageBps: view.query.slippageBps,
      minLegUsd: view.query.minLegUsd,
      ...(view.query.excludeVenues !== undefined ? { excludeVenues: [...view.query.excludeVenues] } : {}),
      ...(view.query.minFdvUsd !== undefined ? { minFdvUsd: view.query.minFdvUsd } : {}),
      ...(view.query.maxRank !== undefined ? { maxRank: view.query.maxRank } : {}),
      ...(view.query.minLegVolume24hUsd !== undefined ? { minLegVolume24hUsd: view.query.minLegVolume24hUsd } : {}),
      ...(view.query.minLegOiUsd !== undefined ? { minLegOiUsd: view.query.minLegOiUsd } : {}),
      ...(view.query.allowUnsupportedOiByVolume !== undefined ? { allowUnsupportedOiByVolume: view.query.allowUnsupportedOiByVolume } : {}),
      ...(view.query.maxPairStdAnnPct !== undefined ? { maxPairStdAnnPct: view.query.maxPairStdAnnPct } : {}),
      screen: view.query.screen,
      sort: view.query.sort,
      page: view.query.page,
      pageSize: view.query.pageSize,
    },
    kpi: {
      totalCandidates: view.kpi.totalCandidates,
      positiveCount: view.kpi.positiveCount,
      qualifiedCount: view.kpi.qualifiedCount,
      bestConservativeNetUsd: view.kpi.bestConservativeNetUsd,
      bestConservativeLabel: view.kpi.bestConservativeLabel,
      count4Leg: view.kpi.count4Leg,
      count6Leg: view.kpi.count6Leg,
      count8Leg: view.kpi.count8Leg,
      bestNetRoeAnn: view.kpi.bestNetRoeAnn,
      bestNetRoeLabel: view.kpi.bestNetRoeLabel,
      bestVolReductionPct: view.kpi.bestVolReductionPct,
      bestEffectiveLeverage: view.kpi.bestEffectiveLeverage,
      bestUtilizationLabel: view.kpi.bestUtilizationLabel,
      fastestPaybackDays: view.kpi.fastestPaybackDays,
      fastestPaybackLabel: view.kpi.fastestPaybackLabel,
    },
    totalFiltered: view.totalFiltered,
    totalPages: view.totalPages,
    rows: view.rows.map(row => ({
      id: row.id,
      legCount: row.legCount,
      pairCount: row.pairCount,
      venueCount: row.venueCount,
      topology: row.topology,
      topologyLabel: row.topologyLabel,
      category: row.category,
      venues: [...row.venues],
      symbols: [...row.symbols],
      hasAnchor: row.hasAnchor,
      costComplete: row.costComplete,
      score: {
        total: row.score.total,
        capacity: row.score.capacity,
        utilization: row.score.utilization,
        yield: row.score.yield,
        wear: row.score.wear,
        stability: row.score.stability,
        weights: {
          capacity: row.score.weights.capacity,
          utilization: row.score.weights.utilization,
          yield: row.score.weights.yield,
          wear: row.score.weights.wear,
          stability: row.score.weights.stability,
        },
      },
      quality: {
        assetTier: row.quality.assetTier,
        isBlueChip: row.quality.isBlueChip,
        ...(row.quality.maxMarketCapRank !== undefined ? { maxMarketCapRank: row.quality.maxMarketCapRank } : {}),
        ...(row.quality.oiFallbackUsed !== undefined ? { oiFallbackUsed: row.quality.oiFallbackUsed } : {}),
        minFdvUsd: row.quality.minFdvUsd,
        weightedFdvUsd: row.quality.weightedFdvUsd,
        fdvComplete: row.quality.fdvComplete,
        bottleneckOiUsd: row.quality.bottleneckOiUsd,
        minAssetTotalOiUsd: row.quality.minAssetTotalOiUsd,
        bottleneckVolume24hUsd: row.quality.bottleneckVolume24hUsd,
        liquidityComplete: row.quality.liquidityComplete,
        maxNotionalToOiPct: row.quality.maxNotionalToOiPct,
        maxLegSpreadBps: row.quality.maxLegSpreadBps,
        maxAbsLegAnn: row.quality.maxAbsLegAnn,
        antiAdlScore: row.quality.antiAdlScore,
        adlRiskLevel: row.quality.adlRiskLevel,
      },
      utilization: {
        capitalBudgetUsd: row.utilization.capitalBudgetUsd,
        requiredMarginUsd: row.utilization.requiredMarginUsd,
        baselineMarginUsd: row.utilization.baselineMarginUsd,
        marginSavedUsd: row.utilization.marginSavedUsd,
        marginSavedPct: row.utilization.marginSavedPct,
        singleSideNotionalUsd: row.utilization.singleSideNotionalUsd,
        grossNotionalUsd: row.utilization.grossNotionalUsd,
        effectiveSingleSideLeverage: row.utilization.effectiveSingleSideLeverage,
        effectiveGrossLeverage: row.utilization.effectiveGrossLeverage,
        worstVenueVolReductionPct: row.utilization.worstVenueVolReductionPct,
        avgVenueVolReductionPct: row.utilization.avgVenueVolReductionPct,
        minVenueSafetySigma: row.utilization.minVenueSafetySigma,
        maxVenueStress3SigmaPct: row.utilization.maxVenueStress3SigmaPct,
        crossExMode: row.utilization.crossExMode,
        crossExCoveragePct: row.utilization.crossExCoveragePct,
        crossExEffectiveLeverage: row.utilization.crossExEffectiveLeverage,
        vsCrossExRatio: row.utilization.vsCrossExRatio,
        belowCrossEx: row.utilization.belowCrossEx,
        crossExSource: row.utilization.crossExSource,
      },
      yield: {
        basisUsed: row.yield.basisUsed,
        grossCurrentAnn: row.yield.grossCurrentAnn,
        grossHistoryAnn: row.yield.grossHistoryAnn,
        grossConservativeAnn: row.yield.grossConservativeAnn,
        conservativeNetUsd: row.yield.conservativeNetUsd,
        effectiveGrossAnn: row.yield.effectiveGrossAnn,
        grossRoeAnn: row.yield.grossRoeAnn,
        netRoeAnn: row.yield.netRoeAnn,
        holdingHours: row.yield.holdingHours,
        grossFundingUsd: row.yield.grossFundingUsd,
        expectedNetUsd: row.yield.expectedNetUsd,
        holdingReturnPct: row.yield.holdingReturnPct,
      },
      wear: {
        execMode: row.wear.execMode,
        varTier: row.wear.varTier,
        slippageBps: row.wear.slippageBps,
        costComplete: row.wear.costComplete,
        missingCostNote: row.wear.missingCostNote,
        totalSpreadBps: row.wear.totalSpreadBps,
        totalFeeBps: row.wear.totalFeeBps,
        totalSlippageBps: row.wear.totalSlippageBps,
        totalWearBps: row.wear.totalWearBps,
        totalWearUsd: row.wear.totalWearUsd,
        paybackDays: row.wear.paybackDays,
        paybackHours: row.wear.paybackHours,
      },
      stability: {
        window: row.stability.window,
        source: row.stability.source,
        grade: row.stability.grade,
        sufficient: row.stability.sufficient,
        samples: row.stability.samples,
        spanHours: row.stability.spanHours,
        meanNetAnn: row.stability.meanNetAnn,
        stdNetAnn: row.stability.stdNetAnn,
        iqrNetAnn: row.stability.iqrNetAnn,
        p10NetAnn: row.stability.p10NetAnn,
        maxPairStdAnn: row.stability.maxPairStdAnn,
        sharpeRatio: row.stability.sharpeRatio,
        sameDirPct: row.stability.sameDirPct,
        flips: row.stability.flips,
        directionFlipped: row.stability.directionFlipped,
        minIntraVenueCorr: row.stability.minIntraVenueCorr,
        avgIntraVenueCorr: row.stability.avgIntraVenueCorr,
        returnSamples: row.stability.returnSamples,
      },
      venueBreakdown: row.venueBreakdown.map(vb => ({
        venue: vb.venue,
        venueName: vb.venueName,
        longLegs: vb.longLegs.map(leg => ({
          assetKey: leg.assetKey,
          symbol: leg.symbol,
          contractSymbol: leg.contractSymbol,
          quoteCurrency: leg.quoteCurrency,
          side: leg.side,
          notionalUsd: leg.notionalUsd,
          pairWeightPct: leg.pairWeightPct,
          annualized: leg.annualized,
          carryContributionAnn: leg.carryContributionAnn,
          dailyVol: leg.dailyVol,
          effectiveMaxLeverage: leg.effectiveMaxLeverage,
          mmr: leg.mmr,
        })),
        shortLegs: vb.shortLegs.map(leg => ({
          assetKey: leg.assetKey,
          symbol: leg.symbol,
          contractSymbol: leg.contractSymbol,
          quoteCurrency: leg.quoteCurrency,
          side: leg.side,
          notionalUsd: leg.notionalUsd,
          pairWeightPct: leg.pairWeightPct,
          annualized: leg.annualized,
          carryContributionAnn: leg.carryContributionAnn,
          dailyVol: leg.dailyVol,
          effectiveMaxLeverage: leg.effectiveMaxLeverage,
          mmr: leg.mmr,
        })),
        longGrossUsd: vb.longGrossUsd,
        shortGrossUsd: vb.shortGrossUsd,
        netExposureUsd: vb.netExposureUsd,
        grossNotionalUsd: vb.grossNotionalUsd,
        rawDailyVolUsd: vb.rawDailyVolUsd,
        hedgedDailyVolUsd: vb.hedgedDailyVolUsd,
        volReductionPct: vb.volReductionPct,
        maintenanceMarginUsd: vb.maintenanceMarginUsd,
        initialMarginUsd: vb.initialMarginUsd,
        requiredMarginUsd: vb.requiredMarginUsd,
        baselineMarginUsd: vb.baselineMarginUsd,
        recommendedMarginUsd: vb.recommendedMarginUsd,
        marginSharePct: vb.marginSharePct,
        venueEffectiveLeverage: vb.venueEffectiveLeverage,
        safetySigmaMultiple: vb.safetySigmaMultiple,
        stress3SigmaUsd: vb.stress3SigmaUsd,
        stress3SigmaPctOfMargin: vb.stress3SigmaPctOfMargin,
        minIntraVenueCorr: vb.minIntraVenueCorr,
      })),
      pairs: row.pairs.map(p => ({
        assetKey: p.assetKey,
        symbol: p.symbol,
        category: p.category,
        isAnchor: p.isAnchor,
        role: p.role,
        roleLabel: p.roleLabel,
        longVenue: p.longVenue,
        longVenueName: p.longVenueName,
        shortVenue: p.shortVenue,
        shortVenueName: p.shortVenueName,
        longSymbol: p.longSymbol,
        shortSymbol: p.shortSymbol,
        longQuoteCurrency: p.longQuoteCurrency,
        shortQuoteCurrency: p.shortQuoteCurrency,
        longScaled: p.longScaled,
        shortScaled: p.shortScaled,
        notionalUsd: p.notionalUsd,
        weightSharePct: p.weightSharePct,
        longAnn: p.longAnn,
        shortAnn: p.shortAnn,
        netAnn: p.netAnn,
        historyMeanAnn: p.historyMeanAnn,
        historySource: p.historySource,
        effectiveAnn: p.effectiveAnn,
        openSpreadBps: p.openSpreadBps,
        closeSpreadBps: p.closeSpreadBps,
        longSpreadBps: p.longSpreadBps,
        shortSpreadBps: p.shortSpreadBps,
        longFeeBps: p.longFeeBps,
        shortFeeBps: p.shortFeeBps,
        wearBps: p.wearBps,
        wearUsd: p.wearUsd,
        costComplete: p.costComplete,
        missingCostNote: p.missingCostNote,
        dailyVol: p.dailyVol,
        ...(p.marketCapRank !== undefined ? { marketCapRank: p.marketCapRank } : {}),
        fdvUsd: p.fdvUsd,
        marketCapUsd: p.marketCapUsd,
        totalOiUsd: p.totalOiUsd,
        minLegOiUsd: p.minLegOiUsd,
        minLegVolume24hUsd: p.minLegVolume24hUsd,
        pairStdAnn: p.pairStdAnn,
        crossExAvailable: p.crossExAvailable,
        crossExEffectiveLeverage: p.crossExEffectiveLeverage,
        crossExSupportCross: p.crossExSupportCross,
      })),
      notes: [...row.notes],
    })),
    diagnostics: {
      eligibleAssets: view.diagnostics.eligibleAssets,
      returnReadyAssets: view.diagnostics.returnReadyAssets,
      commonReturnSamplesCrypto: view.diagnostics.commonReturnSamplesCrypto,
      commonReturnSamplesEquity: view.diagnostics.commonReturnSamplesEquity,
      evaluatedTopologies: view.diagnostics.evaluatedTopologies,
      budgetLimited: view.diagnostics.budgetLimited,
      prunedByCorrelation: view.diagnostics.prunedByCorrelation,
      prunedByVolReduction: view.diagnostics.prunedByVolReduction,
      degradedReason: view.diagnostics.degradedReason,
    },
    storageAvailable: view.storageAvailable,
    storageError: view.storageError,
  };
}

/**
 * What a token reads of the online update: versions, state and times, without the install output, messages and release
 * notes. In split mode the control process answers this itself, past the masking, so it carries no free text at all.
 */
export function readTokenUpdateView(view: UpdateView): unknown {
  const job = view.job;
  return {
    current: view.current ? { version: view.current.version, commit: view.current.commit, packaged: view.current.packaged } : null,
    latest: view.latest ? { version: view.latest.version, publishedAt: view.latest.publishedAt } : null,
    checkedAt: view.checkedAt ?? null, checking: view.checking ?? false, checkFailed: Boolean(view.error), available: view.available ?? false,
    enabled: view.enabled ?? false,
    pending: view.pending ? { version: view.pending.version, at: view.pending.at, stale: view.pending.stale } : null,
    job: job ? { version: job.version, from: job.from, startedAt: job.startedAt, at: job.at, phase: job.phase, step: job.step ?? null, installed: job.installed ?? null, stale: job.stale ?? false } : null,
  };
}
