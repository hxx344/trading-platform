import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { StateView } from '../../src/varlighter/views.ts';
import { platformBase, SettingsError } from '../mcp/readonly.ts';

export const STATE_FILE = 'state.json';
export const LEGACY_NOTICE = '旧缓存缺少平台来源，文件保留在根目录。各平台的样本从头拉取并单独保存。';
export const cacheRoot = (env: NodeJS.ProcessEnv = process.env): string => env.TP_VARLIGHTER_DIR || join(homedir(), '.cache', 'trading-platform', 'varlighter');
/** Bounded length and safe on Windows, including IPv6 origins. The readable origin is in state.json and the output. */
const digest = (key: string): string => createHash('sha256').update(key).digest('hex');

export function sourceCache(root: string, url: string | undefined): { source: string; dir: string } {
  const source = platformBase(url).origin;
  return { source, dir: join(root, 'sources', digest(source)) };
}

/** Pair keys are case sensitive even when the filesystem is not. */
export const sampleFile = (dir: string, key: string): string => join(dir, `${digest(key)}.jsonl`);
/** A leg's recorded best bid/ask (docs/dexspread.md 30, 33), one `[t, bid, ask]`, `[t, bid, ask, bidQty, askQty]` or `[t, bid, ask, bidQty, askQty, src]` (src: the exchange's own time of that push, section 63) per line. */
export const tickFile = (dir: string, leg: string): string => join(dir, 'ticks', `${digest(leg)}.jsonl`);
/** The live strategy's line-crossing signals, one object per line, all pairs. */
export const SIGNALS_FILE = 'signals.jsonl';

export function checkSampleSymbol(actual: unknown, expected: string): void {
  if (actual !== expected) throw new Error(`样本配对与请求的 ${expected} 不符`);
}

export const hasLocalFiles = (dir: string): boolean => existsSync(dir) && readdirSync(dir).some(name => name === STATE_FILE || name.endsWith('.jsonl'));

/** An offline CLI can infer the source only when exactly one platform has a snapshot. */
export function replayDir(root: string, url?: string): string | null {
  if (url !== undefined) return sourceCache(root, url).dir;
  const parent = join(root, 'sources');
  const entries = existsSync(parent) ? readdirSync(parent, { withFileTypes: true }) : [];
  const dirs = entries.filter(entry => entry.isDirectory() && existsSync(join(parent, entry.name, STATE_FILE)));
  if (dirs.length > 1) throw new SettingsError('本机有多个平台的缓存，请用 TP_MCP_URL 选择回测来源');
  if (dirs.length === 1) return join(parent, dirs[0]!.name);
  if (hasLocalFiles(root)) throw new SettingsError(`${LEGACY_NOTICE} 请先运行 tools/varlighter/pull.ts。`);
  return null;
}

export interface LocalState {
  source: string;
  savedAt: number;
  settings: StateView['settings'];
  pairs: { key: string; kind: StateView['rows'][number]['kind']; name: string; enabled: boolean; position: boolean;
    /** Each leg's taker fee in bps as the platform applies it (manual value or catalog); null: unknown. */
    aFeeBps: number | null; bFeeBps: number | null }[];
  /** Enabled or held keys no longer paired (no kind known). */
  orphans: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const localStateCache = new Map<string, { mtimeNs: bigint; ctimeNs: bigint; size: bigint; state: LocalState }>();

/** Check the binding before using saved settings, continuing a sample cursor or replacing the snapshot. */
export function readLocalState(dir: string): LocalState | null {
  const file = join(dir, STATE_FILE);
  if (!existsSync(file)) {
    localStateCache.delete(file);
    if (!hasLocalFiles(dir)) return null;
    // A concurrent first pull may have committed its snapshot and samples after the first check.
    if (!existsSync(file)) throw new SettingsError('样本缺少平台来源快照，请保留该目录并换一个 TP_VARLIGHTER_DIR 重新拉取');
  }
  const st = statSync(file, { bigint: true });
  const hit = localStateCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeNs === st.mtimeNs && hit.ctimeNs === st.ctimeNs) {
    return hit.state;
  }
  let parsed: Partial<LocalState> | null = null;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<LocalState> | null;
  } catch {
    throw new SettingsError('缓存快照 state.json 已损坏，请保留该目录或重新运行 tools/varlighter/pull.ts');
  }
  if (!isRecord(parsed)) {
    throw new SettingsError('缓存快照 state.json 格式无效，请重新运行 tools/varlighter/pull.ts');
  }
  if (typeof parsed.source !== 'string' || digest(parsed.source) !== basename(dir) || platformBase(parsed.source).origin !== parsed.source) {
    throw new SettingsError('缓存来源与平台目录不符，请保留该目录并换一个 TP_VARLIGHTER_DIR 重新拉取');
  }
  const rawSettings = parsed.settings;
  const rawPairs = parsed.pairs;
  if (
    !rawSettings
    || !isRecord(rawSettings)
    || !isRecord(rawSettings.global)
    || !isRecord(rawSettings.symbols)
    || !Array.isArray(rawPairs)
    || (parsed.orphans !== undefined && !Array.isArray(parsed.orphans))
  ) {
    throw new SettingsError('缓存快照 state.json 字段缺失或已损坏，请重新运行 tools/varlighter/pull.ts');
  }
  const savedAt = typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0;
  const orphans = Array.isArray(parsed.orphans) ? parsed.orphans.filter((item): item is string => typeof item === 'string') : [];
  const state: LocalState = { source: parsed.source, savedAt, settings: rawSettings, pairs: rawPairs, orphans };
  if (localStateCache.size >= 16) {
    const oldest = localStateCache.keys().next().value;
    if (oldest !== undefined) localStateCache.delete(oldest);
  }
  localStateCache.set(file, { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, state });
  return state;
}
