// Replays locally pulled Var/Lighter samples (tools/varlighter/pull.ts) with the repository's current backtest
// (src/varlighter/backtest.ts), so a strategy change can be checked against real samples before it is released
// (docs/mcp.md 8.3). Every run is a fresh process: edit the strategy, run again, compare.
//
//   node tools/varlighter/backtest.ts --symbol 'var:AAPL|rh:AAPL' --hours 168 --params '{"entryBps":25}'
//   node tools/varlighter/backtest.ts --symbol 'var:AAPL|rh:AAPL' --grid '{"entryBps":[15,20,25,30],"exitBps":[-5,0,5]}'
//   node tools/varlighter/backtest.ts --request '{"symbol":"lighter:BTC|entropy:BTC","grid":{"entryBps":[20,30]}}'
//   node tools/varlighter/backtest.ts --check --request '{…}'   (checks the request only, reads no sample)
//
// Missing parameters are filled from the platform's saved ones (state.json), checked like the page's backtest request.
import { existsSync, readFileSync } from 'node:fs';
import { runBacktest, type BacktestSummary } from '../../src/varlighter/backtest.ts';
import { decodeSampleFromLookup, parsePairKey, upgradeKey, type AssetKind, type Sample } from '../../src/varlighter/model.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL, legFeeBps, readGlobalParams, readSymbolParams, type GlobalParams, type LegFees, type SymbolParams } from '../../src/varlighter/strategy.ts';
import { cacheRoot, checkSampleSymbol, readLocalState, replayDir, sampleFile } from './cache.ts';

export const MAX_COMBOS = 200;
/** A hole between two local samples longer than this is listed in the output (the service was down, or pulled too late). */
export const GAP_MS = 30 * 60_000;
const MAX_HOURS = 24 * 365;
const KINDS: readonly AssetKind[] = ['equity', 'etf', 'crypto', 'metal', 'commodity', 'private', 'other'];

export class RequestError extends Error {}

export interface BacktestRequest {
  symbol: string;
  /** Hours replayed up to the last local sample; omitted: everything after the first baseline window. */
  hours?: number;
  params?: Record<string, unknown>; global?: Record<string, unknown>;
  /** Candidate values per parameter (symbol or global field names); every combination is run. */
  grid?: Record<string, unknown[]>;
  /** Trades listed for a single run: a count (default 50) or 'all'. */
  trades?: number | 'all';
  /** Needed only for a pair no longer listed in state.json. */
  kind?: AssetKind;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function tradeLimit(value: unknown): number | 'all' {
  if (value === undefined) return 50;
  if (value === 'all') return value;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) throw new RequestError('trades 须为 0–10000 的整数或 all');
  return value;
}

export function readRequest(raw: unknown): BacktestRequest {
  if (!isObject(raw)) throw new RequestError('回测请求须为对象');
  const unknown = Object.keys(raw).find(key => !['symbol', 'hours', 'params', 'global', 'grid', 'trades', 'kind'].includes(key));
  if (unknown) throw new RequestError(`回测请求包含未知字段 ${unknown}`);
  const symbol = typeof raw.symbol === 'string' ? upgradeKey(raw.symbol) : null;
  if (!symbol) throw new RequestError('symbol 须为配对键（如 var:AAPL|rh:AAPL；旧写法 rh:AAPL 也认）');
  const result: BacktestRequest = { symbol };
  if (raw.hours !== undefined) {
    if (typeof raw.hours !== 'number' || !Number.isInteger(raw.hours) || raw.hours < 1 || raw.hours > MAX_HOURS) {
      throw new RequestError(`hours 须为 1–${MAX_HOURS} 的整数`);
    }
    result.hours = raw.hours;
  }
  if (raw.params !== undefined) {
    if (!isObject(raw.params)) throw new RequestError('params 须为对象');
    result.params = raw.params;
  }
  if (raw.global !== undefined) {
    if (!isObject(raw.global)) throw new RequestError('global 须为对象');
    result.global = raw.global;
  }
  if (raw.grid !== undefined) {
    if (!isObject(raw.grid) || !Object.keys(raw.grid).length) throw new RequestError('grid 须为非空对象，每个字段给出候选值数组');
    const grid: Record<string, unknown[]> = {};
    let combos = 1;
    for (const [name, values] of Object.entries(raw.grid)) {
      if (!(name in DEFAULT_SYMBOL) && !(name in DEFAULT_GLOBAL)) throw new RequestError(`grid 里的 ${name} 不是标的参数或全局参数`);
      if (name === 'enabled' || name === 'paused') throw new RequestError(`grid 不能扫 ${name}`);
      if (!Array.isArray(values) || !values.length) throw new RequestError(`grid.${name} 须为非空数组`);
      grid[name] = values;
      combos *= values.length;
    }
    if (combos > MAX_COMBOS) throw new RequestError(`grid 组合 ${combos} 个，超过上限 ${MAX_COMBOS}`);
    result.grid = grid;
  }
  if (raw.trades !== undefined) result.trades = tradeLimit(raw.trades);
  if (raw.kind !== undefined) {
    const matched = KINDS.find(k => k === raw.kind);
    if (!matched) throw new RequestError(`kind 须为 ${KINDS.join('、')} 之一`);
    result.kind = matched;
  }
  return result;
}

export interface LoadedSamples { samples: Sample[]; skipped: number; gaps: { from: number; to: number }[] }

/**
 * One pair's local samples, oldest first; fields a newer server added are dropped, missing ones become null. A sample not
 * after the one before it (a file written twice over) is skipped and counted, so a damaged file never replays a minute
 * twice without saying so; holes longer than GAP_MS are listed. A last line without its newline is a pull still
 * appending (or killed while it did), so it is left for that pull to finish or cut off.
 */
export function loadSamples(file: string, symbol?: string): LoadedSamples {
  if (!existsSync(file)) throw new RequestError(`本机没有这个配对的样本（${file}）：先运行 tools/varlighter/pull.ts`);
  const samples: Sample[] = [], gaps: LoadedSamples['gaps'] = [];
  let skipped = 0;
  const text = readFileSync(file, 'utf8');
  for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
    if (!line.trim()) continue;
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (symbol !== undefined) checkSampleSymbol(raw.symbol, symbol);
    const sample = decodeSampleFromLookup(field => raw[field] ?? null, { allowSparse: true });
    const before = samples.at(-1);
    if (before && !(sample.t > before.t)) { skipped++; continue; }
    if (before && sample.t - before.t > GAP_MS) gaps.push({ from: before.t, to: sample.t });
    samples.push(sample);
  }
  return { samples, skipped, gaps };
}

/** Every combination of the grid's values, in the order given. */
export function combinations(grid: Record<string, unknown[]>): Record<string, unknown>[] {
  return Object.entries(grid).reduce<Record<string, unknown>[]>((list, [name, values]) => list.flatMap(combo => values.map(value => ({ ...combo, [name]: value }))), [{}]);
}

const split = (values: Record<string, unknown>) => {
  const symbol: Record<string, unknown> = {}, global: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) (name in DEFAULT_SYMBOL ? symbol : global)[name] = value;
  return { symbol, global };
};

export function runLocal(request: BacktestRequest, root: string, source?: string): unknown {
  const limit = tradeLimit(request.trades);
  const dir = replayDir(root, source);
  const state = dir ? readLocalState(dir) : null;
  if (!dir || !state) throw new RequestError('本机没有所选平台的来源快照，请先运行 tools/varlighter/pull.ts');
  const kind = request.kind ?? state.pairs.find(pair => pair.key === request.symbol)?.kind;
  if (!kind) throw new RequestError(`state.json 里没有 ${request.symbol} 的类别（配对已失联）：请在请求里给出 kind`);
  const { samples: all, skipped, gaps } = loadSamples(sampleFile(dir, request.symbol), request.symbol);
  if (!all.length) throw new RequestError('本机样本为空');
  const savedSymbol = state.settings.symbols[request.symbol] ?? DEFAULT_SYMBOL;
  const savedGlobal = readGlobalParams({}, { ...DEFAULT_GLOBAL, ...state.settings.global });
  const to = all.at(-1)!.t;
  const saved = state.pairs.find(pair => pair.key === request.symbol), legs = parsePairKey(request.symbol)!;
  // Fee fields in the request override the platform's; otherwise each leg keeps the fee the platform applied.
  const feesOf = (global: GlobalParams): LegFees | null => {
    const a = legFeeBps(global, legs.a.venue, saved?.aFeeBps ?? null), b = legFeeBps(global, legs.b.venue, saved?.bFeeBps ?? null);
    return a === null || b === null ? null : { aFeeBps: a, bFeeBps: b };
  };
  const resolve = (overrides: Record<string, unknown>) => {
    const extra = split(overrides);
    const params: SymbolParams = readSymbolParams({ ...request.params, ...extra.symbol, enabled: true }, { ...DEFAULT_SYMBOL, ...savedSymbol });
    const global: GlobalParams = readGlobalParams({ ...request.global, ...extra.global }, savedGlobal);
    const from = request.hours !== undefined ? to - request.hours * 3_600_000 : all[0]!.t + global.windowHours * 3_600_000;
    // Warm up the baseline with the same window the server uses (engine.ts).
    const warm = from - global.windowHours * 3_600_000;
    return { params, global, from, samples: all.filter(sample => sample.t >= warm) };
  };
  const span = { source: state.source, firstSample: all[0]!.t, lastSample: to, localSamples: all.length, skipped, gapCount: gaps.length, gaps: gaps.slice(-20) };
  if (!request.grid) {
    const { params, global, from, samples } = resolve({});
    const result = runBacktest(request.symbol, kind, samples, from, to, params, global, feesOf(global));
    const shown = limit === 'all' ? result.trades : result.trades.slice(Math.max(0, result.trades.length - limit));
    // gaps cover the whole local file; replayGaps only the part this run replayed.
    const replayGaps = gaps.filter(gap => gap.to > from).length;
    return { symbol: request.symbol, kind, ...span, replayGaps, from, to, samples: result.samples, params, global, summary: result.summary, open: result.open, tradesShown: shown.length, trades: shown };
  }
  // Without hours, from follows each combination's baseline window, so it is listed per run.
  const runs: { values: Record<string, unknown>; from: number; summary: BacktestSummary }[] = [];
  for (const values of combinations(request.grid)) {
    const resolved = resolve(values);
    runs.push({ values, from: resolved.from, summary: runBacktest(request.symbol, kind, resolved.samples, resolved.from, to, resolved.params, resolved.global, feesOf(resolved.global)).summary });
  }
  runs.sort((a, b) => b.summary.netUsd - a.summary.netUsd);
  const base = resolve({});
  return { symbol: request.symbol, kind, ...span, to, base: { params: base.params, global: base.global }, combos: runs.length, runs };
}

/**
 * Checks a request with this checkout's parameter rules without reading any sample: each combination's values over the
 * saved parameters (when state.json is there). The MCP tool runs it in a child process before pulling, so a parameter
 * the strategy just gained is known without restarting the MCP server.
 */
export function checkRequest(request: BacktestRequest, root: string, source?: string): { ok: true; combos: number } {
  const dir = replayDir(root, source);
  const state = dir ? readLocalState(dir) : null;
  const savedSymbol = { ...DEFAULT_SYMBOL, ...state?.settings.symbols[request.symbol] };
  const savedGlobal = { ...DEFAULT_GLOBAL, ...state?.settings.global };
  const combos = request.grid ? combinations(request.grid) : [{}];
  for (const values of combos) {
    const extra = split(values);
    readSymbolParams({ ...request.params, ...extra.symbol, enabled: true }, savedSymbol);
    readGlobalParams({ ...request.global, ...extra.global }, savedGlobal);
  }
  return { ok: true, combos: combos.length };
}

/** `--request <json>`, or the flags --symbol, --hours, --params, --global, --grid, --trades, --kind. */
export function parseArgs(argv: readonly string[]): BacktestRequest {
  const raw: Record<string, unknown> = {};
  const json = (name: string, text: string) => { try { return JSON.parse(text) as unknown; } catch { throw new RequestError(`${name} 不是有效的 JSON`); } };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!, value = argv[index + 1];
    if (value === undefined) throw new RequestError(`${flag} 缺少取值`);
    index++;
    if (flag === '--request') Object.assign(raw, json(flag, value));
    else if (flag === '--symbol' || flag === '--kind') raw[flag.slice(2)] = value;
    else if (flag === '--hours') raw.hours = Number(value);
    else if (flag === '--trades') raw.trades = value === 'all' ? 'all' : Number(value);
    else if (flag === '--params' || flag === '--global' || flag === '--grid') raw[flag.slice(2)] = json(flag, value);
    else throw new RequestError(`不认识的参数：${flag}`);
  }
  return readRequest(raw);
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2), check = argv[0] === '--check';
    const request = parseArgs(check ? argv.slice(1) : argv);
    const root = cacheRoot(), source = process.env.TP_MCP_URL;
    process.stdout.write(`${JSON.stringify(check ? checkRequest(request, root, source) : runLocal(request, root, source))}\n`);
  } catch (error) {
    process.stderr.write(`回测失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
