// Pulls Var/Lighter samples from the platform into a local directory (docs/mcp.md 8.3), so an AI on the client machine
// can replay them with the repository's backtest. Uses the read-only token like tools/mcp/readonly.ts and never runs on
// the server. Each platform's directory holds a JSONL file per case-sensitive pair key (format 2, legs a/b, oldest first). `state.json` keeps the
// saved parameters and each pair's asset kind. A file is continued after its last line, so local history may outgrow
// the server's 14-day retention.
//
//   TP_MCP_URL=… TP_MCP_TOKEN_FILE=… node tools/varlighter/pull.ts --enabled
//   TP_MCP_URL=… TP_MCP_TOKEN_FILE=… node tools/varlighter/pull.ts --symbol 'var:AAPL|rh:AAPL' --symbol 'lighter:BTC|entropy:BTC'
//   TP_MCP_URL=… TP_MCP_TOKEN_FILE=… node tools/varlighter/pull.ts --enabled --ticks   # also each leg's recorded ticks and the signals (docs/dexspread.md 33)
import { appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { legKey, parsePairKey, SAMPLE_FORMAT, upgradeKey } from '../../src/varlighter/model.ts';
import { TICK_SEQ } from '../../src/varlighter/tick-store.ts';
import type { SamplesView, SignalsView, StateView, TicksView } from '../../src/varlighter/views.ts';
import { loadSettings, platformGet, PlatformError, SettingsError, type Get } from '../mcp/readonly.ts';
import { cacheRoot, checkSampleSymbol, hasLocalFiles, LEGACY_NOTICE, readLocalState, sampleFile, SIGNALS_FILE, sourceCache, STATE_FILE, tickFile, type LocalState } from './cache.ts';

export { cacheRoot as dataDir, sampleFile, SIGNALS_FILE, STATE_FILE, tickFile, type LocalState } from './cache.ts';

const PAGE = 1000, MIN_PAGE = 50, MAX_WAITS = 40;
const TICK_PAGE = 20_000, MIN_TICK_PAGE = 500;
const LOCK_WAIT_MS = 10 * 60_000;

/**
 * The `t` of the file's last line, reading only its tail; 0 for a missing or empty file. A last line without its newline
 * (a pull killed while appending) is cut off first, so the next pull writes it again whole.
 */
const MAX_TAIL_LINE_BYTES = 16 * 1024 * 1024;

export function lastSampleAt(file: string, symbol?: string): number {
  if (!existsSync(file)) return 0;
  const fd = openSync(file, 'r+');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return 0;
    let windowBytes = Math.min(size, 256 * 1024);
    let tail: Buffer;
    let completeSize = size;
    for (;;) {
      const offset = size - windowBytes;
      const buffer = Buffer.alloc(windowBytes);
      readSync(fd, buffer, 0, windowBytes, offset);
      if (buffer[windowBytes - 1] !== 0x0a) {
        const end = buffer.lastIndexOf(0x0a);
        if (end < 0) {
          if (offset === 0) {
            completeSize = 0;
            tail = buffer.subarray(0, 0);
            break;
          }
          if (windowBytes >= MAX_TAIL_LINE_BYTES) {
            throw new Error(`${file} 的最后一行过长或已损坏：删除最后一行后重试`);
          }
          windowBytes = Math.min(size, Math.min(MAX_TAIL_LINE_BYTES, windowBytes * 2));
          continue;
        }
        completeSize = offset + end + 1;
        tail = buffer.subarray(0, end + 1);
      } else {
        completeSize = size;
        tail = buffer;
      }
      let trimEnd = tail.length;
      while (trimEnd > 0 && (tail[trimEnd - 1] === 0x0a || tail[trimEnd - 1] === 0x0d || tail[trimEnd - 1] === 0x20 || tail[trimEnd - 1] === 0x09)) {
        trimEnd--;
      }
      if (trimEnd === 0 && offset > 0 && windowBytes < Math.min(size, MAX_TAIL_LINE_BYTES)) {
        windowBytes = Math.min(size, Math.min(MAX_TAIL_LINE_BYTES, windowBytes * 2));
        continue;
      }
      const prevNl = trimEnd > 0 ? tail.lastIndexOf(0x0a, trimEnd - 1) : -1;
      if (prevNl < 0 && offset > 0) {
        if (windowBytes >= MAX_TAIL_LINE_BYTES) {
          throw new Error(`${file} 的最后一行过长或已损坏：删除最后一行后重试`);
        }
        windowBytes = Math.min(size, Math.min(MAX_TAIL_LINE_BYTES, windowBytes * 2));
        continue;
      }
      tail = prevNl >= 0 ? tail.subarray(prevNl + 1, trimEnd) : tail.subarray(0, trimEnd);
      break;
    }
    const last = tail.toString('utf8').trim();
    let t = 0;
    if (last.length > 0) {
      let sample: { symbol?: unknown; t?: unknown } | undefined;
      try { sample = JSON.parse(last); } catch { /* reported below */ }
      if (typeof sample?.t !== 'number' || !Number.isSafeInteger(sample.t)) throw new Error(`${file} 的最后一行不是有效的样本：删除最后一行后重试`);
      if (symbol !== undefined) checkSampleSymbol(sample.symbol, symbol);
      t = sample.t;
    }
    if (completeSize !== size) ftruncateSync(fd, completeSize);
    return t;
  } finally { closeSync(fd); }
}

/** A local SQLite write lock is owned by this connection until close, including while its process is suspended.
 * The carrier file stays in place. Ordinary process exit or a crash releases the OS lock. */
async function locked<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lock = new DatabaseSync(`${file}.lock.sqlite`, { timeout: 0 });
  const deadline = performance.now() + LOCK_WAIT_MS;
  try {
    for (;;) {
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        const { code, errcode } = error as { code?: string; errcode?: number };
        if (code !== 'ERR_SQLITE_ERROR' || ((errcode ?? 0) & 0xff) !== 5) throw error;
        if (performance.now() >= deadline) throw new Error(`${file} 被另一次拉取占用超过 ${LOCK_WAIT_MS / 60_000} 分钟`);
        // A synchronous busy timeout would also block a holder waiting for a response in this Node process.
        await delay(100);
      }
    }
    return await work();
  } finally { lock.close(); }
}

export interface PullOptions {
  get: Get; dir: string;
  /** Pair keys; with `enabled`, the enabled or held pairs are added. */
  symbols?: readonly string[]; enabled?: boolean;
  /** Also each wanted pair's two legs' recorded ticks and all the signals (docs/dexspread.md 33). */
  ticks?: boolean;
  log?: (line: string) => void;
  /** Seconds to wait on a 429 (tests pass a no-op). */
  sleep?: (seconds: number) => Promise<void>;
}
/** gap: the server had already dropped the samples after the local file's last one (pulled after its retention), so the file jumps from `from` to `to`. */
export interface PullResult { symbol: string; added: number; last: number | null; file: string; gap: { from: number; to: number } | null }
/** One leg's ticks; `last` is the newest row's ms time, gap as in PullResult. */
export interface TickPullResult { leg: string; added: number; last: number | null; file: string; gap: { from: number; to: number } | null }

/**
 * Where a paged file stands: `after` is the server cursor the next page starts from and `size` the file's length when
 * that cursor was saved. Rows past `size` (a pull killed between the append and the cursor) are cut off and read again,
 * so a line is never written twice. A data file without its cursor is refused rather than started over, so local history
 * older than the server's retention is never cut away.
 */
type TickSide = 'a' | 'b' | 'binance' | 'arcus';
const REF_SOURCES: readonly { side: 'binance' | 'arcus'; label: string; pattern: RegExp }[] = [
  { side: 'binance', label: 'Binance', pattern: /^binance:[A-Z0-9._-]{1,36}$/ },
  { side: 'arcus', label: 'Arcus', pattern: /^arcus:[A-Z0-9._-]{1,36}$/ },
];
interface Tail { after: number; size: number }
const cursorFile = (file: string): string => `${file}.cursor.json`;

/** The saved cursor, with the file cut back to it; `dropped` counts the lines cut off. */
export function readTail(file: string): { tail: Tail; dropped: number } {
  const saved = cursorFile(file);
  const size = existsSync(file) ? statSync(file).size : 0;
  if (!existsSync(saved)) {
    if (size > 0) throw new Error(`${basename(file)} 缺少游标文件 ${basename(saved)}：为免截掉本机已有的数据，请把它移走或删除后重拉`);
    return { tail: { after: 0, size: 0 }, dropped: 0 };
  }
  let parsed: Partial<Tail> | null = null;
  try { parsed = JSON.parse(readFileSync(saved, 'utf8')) as Partial<Tail>; } catch { /* reported below */ }
  const { after, size: savedSize } = parsed ?? {};
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(savedSize) || after! < 0 || savedSize! < 0) throw new Error(`${basename(saved)} 已损坏：删除它和 ${basename(file)} 后重拉`);
  const tail = { after: after!, size: savedSize! };
  if (size < tail.size) throw new Error(`${basename(file)} 比游标记下的短：删除它和 ${basename(saved)} 后重拉`);
  if (size === tail.size) return { tail, dropped: 0 };
  const fd = openSync(file, 'r+');
  try {
    const extra = Buffer.alloc(size - tail.size);
    readSync(fd, extra, 0, extra.length, tail.size);
    let dropped = 0;
    for (const byte of extra) if (byte === 0x0a) dropped++;
    ftruncateSync(fd, tail.size);
    return { tail, dropped };
  } finally { closeSync(fd); }
}

function saveTail(file: string, tail: Tail): void {
  const temp = join(dirname(file), `.${basename(file)}.cursor.tmp`);
  writeFileSync(temp, JSON.stringify(tail), { mode: 0o600 });
  renameSync(temp, cursorFile(file));
}

/** The file's last line parsed, or null for a missing or empty file (the file ends at its cursor, so the line is whole). */
function lastLine(file: string): unknown {
  if (!existsSync(file)) return null;
  const size = statSync(file).size;
  if (size === 0) return null;
  const fd = openSync(file, 'r');
  try {
    const length = Math.min(size, 64 * 1024), buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const last = buffer.toString('utf8').split('\n').filter(line => line.trim()).at(-1);
    return last === undefined ? null : JSON.parse(last) as unknown;
  } finally { closeSync(fd); }
}

/**
 * Appends the pages after the saved cursor, the cursor moving only to a page's `next`, and stops at the first page
 * without one: rows written meanwhile wait for the next pull, so a busy leg cannot keep it going. That last page is read
 * again for exactly its row count, which gives its last row's cursor, so its rows are kept rather than cut off and read
 * again next time (the server may have dropped them by then). `onPage` sees every page with the cursor it was read
 * after; `keep`, when given, leaves rows out of the file (the cursor still moves past them). Returns the lines added net
 * of the ones cut off first (plus `cutBefore`, cut off by the caller's own readTail), never below 0.
 */
async function pullPages<P extends { rows: unknown[]; next: number | null }>(file: string, max: number, min: number,
  read: (after: number, limit: number) => Promise<P>, onPage: (page: P, after: number) => void,
  { keep, cutBefore = 0 }: { keep?: (row: P['rows'][number]) => boolean; cutBefore?: number } = {}): Promise<number> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const { tail, dropped: cut } = readTail(file), dropped = cut + cutBefore;
  // A first pull killed between its first append and its first cursor is cut back to empty next time.
  if (!existsSync(cursorFile(file))) saveTail(file, tail);
  let { after, size } = tail, limit = max, appended = 0;
  for (;;) {
    let page: P;
    try { page = await read(after, limit); }
    catch (error) {
      if (error instanceof PlatformError && error.status === 413 && limit > min) { limit = Math.max(min, Math.floor(limit / 2)); continue; }
      throw error;
    }
    onPage(page, after);
    const last = page.next === null;
    if (last && page.rows.length) {
      let want = page.rows.length;
      let exact = await read(after, want);
      onPage(exact, after);
      while (exact.next === null && exact.rows.length > 0 && exact.rows.length < want) {
        want = exact.rows.length;
        exact = await read(after, want);
        onPage(exact, after);
      }
      if (exact.next === null) break;   // all remaining rows dropped in between: read from the same cursor next time
      page = exact;
    }
    if (page.next === null) break;
    if (!(page.next > after) || !page.rows.length) throw new Error(`平台返回的分页游标没有前进（${after} → ${page.next}）`);
    const rows = keep ? page.rows.filter(keep) : page.rows;
    if (rows.length) {
      const text = `${rows.map(row => JSON.stringify(row)).join('\n')}\n`;
      appendFileSync(file, text);
      appended += rows.length; size += Buffer.byteLength(text);
    }
    after = page.next;
    saveTail(file, { after, size });
    if (last) break;
  }
  return Math.max(0, appended - dropped);
}

/** One leg of `pair` (side a or b, or its Binance reference leg), appended after the local file's cursor. */
async function pullTicks(get: Get, dir: string, pair: string, side: TickSide, leg: string, sleep: (seconds: number) => Promise<void>): Promise<TickPullResult> {
  const file = tickFile(dir, leg);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return locked(file, async () => {
    let gap: TickPullResult['gap'] = null;
    const added = await pullPages<TicksView>(file, TICK_PAGE, MIN_TICK_PAGE,
      async (after, limit) => {
        const page = await patient(get, `/api/varlighter/ticks?symbol=${encodeURIComponent(pair)}&leg=${side}&after=${after}&limit=${limit}`, sleep) as TicksView;
        if (page.leg !== leg) throw new Error(`逐笔应答的腿 ${String(page.leg)} 与请求的 ${leg} 不符`);
        return page;
      },
      (page, after) => {
        // The server's oldest row is newer than the cursor: rows after it may have been dropped by the retention before
        // they were pulled (checked on every page, since the clean-up can run during a pull). The first one is kept.
        const from = Math.floor(after / TICK_SEQ);
        if (!gap && after > 0 && page.firstAt !== null && page.firstAt > from) gap = { from, to: page.firstAt };
      });
    const row = lastLine(file);
    return { leg, added, last: Array.isArray(row) && typeof row[0] === 'number' ? row[0] : null, file, gap };
  });
}

/**
 * All the signals after the local cursor. Older servers could reuse a deleted id, and rebuilding the entire recording
 * database still starts a new cursor space. When the server's oldest signal has an id at or below the cursor but is newer than the
 * local last one, the pull starts from the beginning, keeping the local file. The same condition can hold without any
 * id handed out again (a signal's t is its sample's time, not strictly in id order), so the rows read again with an id
 * at or below the old cursor are left out when the file already has them (same id, t and pair).
 */
async function pullSignals(get: Get, dir: string, sleep: (seconds: number) => Promise<void>): Promise<{ added: number; file: string; restarted: boolean }> {
  const file = join(dir, SIGNALS_FILE);
  return locked(file, async () => {
    const { tail, dropped } = readTail(file);
    let restarted = false, keep: ((row: SignalsView['rows'][number]) => boolean) | undefined;
    if (tail.after > 0) {
      const local = lastLine(file) as { t?: unknown } | null;
      const oldest = (await patient(get, '/api/varlighter/signals?after=0&limit=1', sleep) as SignalsView).rows[0];
      if (oldest && oldest.id <= tail.after && typeof local?.t === 'number' && oldest.t > local.t) {
        const seen = new Set<string>(), key = (row: { id?: unknown; t?: unknown; symbol?: unknown; pair?: unknown }) => JSON.stringify([row.id, row.t, row.symbol ?? row.pair]);
        for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) seen.add(key(JSON.parse(line) as object));
        const old = tail.after;
        keep = row => row.id > old || !seen.has(key(row));
        saveTail(file, { after: 0, size: tail.size });
        restarted = true;
      }
    }
    const added = await pullPages<SignalsView>(file, PAGE, MIN_PAGE, (after, limit) => patient(get, `/api/varlighter/signals?after=${after}&limit=${limit}`, sleep) as Promise<SignalsView>, () => {}, { keep, cutBefore: dropped });
    return { added, file, restarted };
  });
}

/** A GET that waits out 429s (the token's 30 a minute, 120 for the paged exports) and returns the status for the caller's 413 handling. */
async function patient(get: Get, path: string, sleep: (seconds: number) => Promise<void>): Promise<unknown> {
  for (let waits = 0; ; waits++) {
    try { return await get(path); }
    catch (error) {
      if (!(error instanceof PlatformError) || error.status !== 429 || waits >= MAX_WAITS) throw error;
      await sleep(error.retryAfter ?? 5);
    }
  }
}

export async function pull({ get, dir: root, symbols = [], enabled = false, ticks = false, log = () => {}, sleep = seconds => delay(seconds * 1000) }: PullOptions) {
  const keys = symbols.map(key => upgradeKey(key) ?? (() => { throw new SettingsError(`配对键无效：${key}（应为「场所:代码|场所:代码」，如 var:AAPL|rh:AAPL）`); })());
  const { dir, source } = sourceCache(root, get.source);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(dir, STATE_FILE);
  const { state, cacheNotice } = await locked(stateFile, async () => {
    const cacheNotice = !readLocalState(dir) && hasLocalFiles(root) ? LEGACY_NOTICE : undefined;
    const view = await patient(get, '/api/varlighter/state', sleep) as StateView;
    const state: LocalState = {
      source, savedAt: Date.now(), settings: view.settings,
      pairs: view.rows.map(row => ({ key: row.key, kind: row.kind, name: row.name, enabled: row.enabled || row.arb === true, position: row.position !== null, aFeeBps: row.aFeeBps ?? null, bFeeBps: row.bFeeBps ?? null })),
      orphans: view.orphans.map(row => row.key),
    };
    const temp = join(dir, `.${STATE_FILE}.tmp`);
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, stateFile);
    return { state, cacheNotice };
  });
  const wanted = new Set(keys);
  if (enabled) {
    for (const pair of state.pairs) if (pair.enabled || pair.position) wanted.add(pair.key);
    for (const key of state.orphans) wanted.add(key);
  }
  const results: PullResult[] = [];
  for (const symbol of wanted) {
    const file = sampleFile(dir, symbol);
    results.push(await locked(file, async () => {
      let after = lastSampleAt(file, symbol), added = 0, limit = PAGE, gap: PullResult['gap'] = null, checked = false;
      for (;;) {
        let page: SamplesView;
        try { page = await patient(get, `/api/varlighter/samples?symbol=${encodeURIComponent(symbol)}&after=${after}&limit=${limit}`, sleep) as SamplesView; }
        catch (error) {
          if (error instanceof PlatformError && error.status === 413 && limit > MIN_PAGE) { limit = Math.max(MIN_PAGE, Math.floor(limit / 2)); continue; }
          throw error;
        }
        if (page.format !== SAMPLE_FORMAT) throw new Error(`平台的样本格式是 ${page.format ?? 1}，本机是 ${SAMPLE_FORMAT}：平台与本机仓库须同为 v0.88.0 以后或同为以前的版本`);
        checkSampleSymbol(page.symbol, symbol);
        // Only the first page can show it: the server's oldest sample is newer than the local file's last one.
        if (!checked && after > 0 && page.firstAt !== null && page.firstAt > after) gap = { from: after, to: page.firstAt };
        checked = true;
        // Keyed by the server's column names, so a client a version apart keeps every field it knows.
        const prevAfter = after;
        const lines: string[] = [];
        for (const row of page.rows) {
          const sample = Object.fromEntries(page.columns.map((column, index) => [column, row[index] ?? null])) as { symbol: unknown; t: number };
          checkSampleSymbol(sample.symbol, symbol);
          if (!(sample.t > after)) continue;
          lines.push(JSON.stringify(sample));
          after = sample.t;
        }
        if (lines.length) { appendFileSync(file, `${lines.join('\n')}\n`); added += lines.length; }
        if (page.next === null) break;
        const nextCursor = Math.max(after, page.next);
        if (!(nextCursor > prevAfter) || !page.rows.length) {
          throw new Error(`平台返回的样本分页游标没有前进（${prevAfter} → ${page.next}）`);
        }
        after = nextCursor;
      }
      log(`${symbol}：新增 ${added} 条，最新 ${after ? new Date(after).toISOString() : '无'}${gap ? `；服务器已不保留 ${new Date(gap.from).toISOString()} 到 ${new Date(gap.to).toISOString()} 的样本，本机这段为空` : ''}`);
      return { symbol, added, last: after || null, file, gap };
    }));
  }
  const tickResults: TickPullResult[] = [];
  let signals: { added: number; file: string; restarted: boolean } | null = null;
  if (ticks) {
    // A leg shared by several pairs is pulled once.
    const legs = new Map<string, [string, TickSide]>();
    for (const symbol of wanted) {
      const parsed = parsePairKey(symbol);
      if (!parsed) continue;
      for (const side of ['a', 'b'] as const) {
        const leg = legKey(side === 'a' ? parsed.a : parsed.b);
        if (!legs.has(leg)) legs.set(leg, [symbol, side]);
      }
    }
    // Each pair's reference legs (docs/dexspread.md 36, 48): the leg key is the one the platform recorded.
    // A pair without one answers 404; an older platform refuses the leg with 400.
    for (const ref of REF_SOURCES) {
      for (const symbol of wanted) {
        if (!parsePairKey(symbol)) continue;
        let leg: string;
        try { leg = String((await patient(get, `/api/varlighter/ticks?symbol=${encodeURIComponent(symbol)}&leg=${ref.side}&after=0&limit=1`, sleep) as TicksView).leg); }
        catch (error) { if (error instanceof PlatformError && (error.status === 404 || error.status === 400)) continue; throw error; }
        if (!ref.pattern.test(leg)) throw new Error(`逐笔应答的 ${ref.label} 腿键无效：${leg.slice(0, 60)}`);
        if (!legs.has(leg)) legs.set(leg, [symbol, ref.side]);
      }
    }
    for (const [leg, [symbol, side]] of legs) {
      const result = await pullTicks(get, dir, symbol, side, leg, sleep);
      log(`${leg} 逐笔：新增 ${result.added} 行，最新 ${result.last ? new Date(result.last).toISOString() : '无'}${result.gap ? `；服务器已不保留 ${new Date(result.gap.from).toISOString()} 到 ${new Date(result.gap.to).toISOString()} 的逐笔，本机这段为空` : ''}`);
      tickResults.push(result);
    }
    signals = await pullSignals(get, dir, sleep);
    log(`到线信号：新增 ${signals.added} 条${signals.restarted ? '（服务器的信号编号已从头重新分配，本次从头续拉）' : ''}`);
  }
  return { dir, cacheNotice, state, results, ticks: ticks ? tickResults : null, signals };
}

/** `--symbol <key>` (repeatable), `--enabled` and `--ticks`. */
export function parsePullArgs(argv: readonly string[]): { symbols: string[]; enabled: boolean; ticks: boolean } {
  const symbols: string[] = [];
  let enabled = false, ticks = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--enabled') enabled = true;
    else if (arg === '--ticks') ticks = true;
    else if (arg === '--symbol' && argv[index + 1] !== undefined) symbols.push(argv[++index]!);
    else throw new SettingsError(`不认识的参数：${arg}（用法：--symbol 'var:AAPL|rh:AAPL' 可多个，或 --enabled；加 --ticks 同时拉逐笔与信号）`);
  }
  if (!symbols.length && !enabled) throw new SettingsError('请给出 --symbol <配对键> 或 --enabled');
  return { symbols, enabled, ticks };
}

if (import.meta.main) {
  try {
    const args = parsePullArgs(process.argv.slice(2));
    const { dir, state, cacheNotice, results, ticks, signals } = await pull({ get: platformGet(loadSettings()), dir: cacheRoot(), ...args, log: line => process.stderr.write(`${line}\n`) });
    process.stdout.write(`${JSON.stringify({ source: state.source, dir, cacheNotice, results, ticks, signals }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`拉取失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
