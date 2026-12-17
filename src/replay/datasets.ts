// Secure dataset discovery and loading strictly sandboxed to `<dataDir>/recordings`:
// - Serves built-in deterministic benchmark scenarios + valid local recording files
// - Blocks path traversal, symlink escape, non-regular files, and oversized DoS files (L201/L207)
// - Never exposes absolute filesystem paths in API metadata or error messages
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { ContractError } from '../contracts.ts';
import { defaultParamsForStrategy, getBuiltinDataset, getBuiltinDatasets } from './builtins.ts';
import { parseRecordingBuffer } from './format.ts';
import { RECORDING_FILENAME_RE } from './recorder.ts';
import {
  DEFAULT_EXECUTION_PARAMS,
  type ReplayDatasetInfo,
  type ReplayDatasetsResponse,
  type ReplayParsedDataset,
  type ReplayStrategyId,
} from './types.ts';

export const RECORDINGS_SUBDIR = 'recordings';
export const MAX_DATASET_FILE_BYTES = 16 * 1024 * 1024;
const MAX_LISTED_FILES = 100;

export function recordingsDirOf(dataDir: string): string {
  return join(dataDir, RECORDINGS_SUBDIR);
}

/** Validates that a caller-supplied file dataset ID is a strict relative filename inside `<dataDir>/recordings`. */
export function assertSafeRecordingId(datasetId: string): void {
  if (!RECORDING_FILENAME_RE.test(datasetId)
    || datasetId.includes('..')
    || datasetId.includes('/')
    || datasetId.includes('\\')
    || datasetId.includes('\0')) {
    throw new ContractError(400, 'invalid_dataset_id', '数据集名称不合法：仅允许安全相对文件名（.jsonl / .jsonl.gz）或 builtin: 基准');
  }
}

function resolveContainedRecordingFile(dataDir: string, fileName: string): { path: string; sizeBytes: number } {
  assertSafeRecordingId(fileName);
  const recDir = recordingsDirOf(dataDir);
  if (!existsSync(recDir)) {
    throw new ContractError(404, 'dataset_not_found', `未找到录制数据集：${fileName}`);
  }
  const dirStat = lstatSync(recDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ContractError(400, 'invalid_recordings_dir', 'recordings 目录不能是符号链接或非目录');
  }
  const realRecDir = realpathSync(recDir);
  const candidate = join(realRecDir, fileName);
  const fileStat = lstatSync(candidate, { throwIfNoEntry: false });
  if (!fileStat) {
    throw new ContractError(404, 'dataset_not_found', `未找到录制数据集：${fileName}`);
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new ContractError(400, 'unsafe_dataset_file', '拒绝读取符号链接或非普通文件');
  }
  const realFile = realpathSync(candidate);
  const expectedPrefix = realRecDir.endsWith(sep) ? realRecDir : realRecDir + sep;
  if (!realFile.startsWith(expectedPrefix)) {
    throw new ContractError(400, 'unsafe_dataset_file', '录制文件路径越界，已拒绝读取');
  }
  if (fileStat.size > MAX_DATASET_FILE_BYTES) {
    throw new ContractError(413, 'dataset_too_large', `录制文件超过单文件大小上限（${Math.round(MAX_DATASET_FILE_BYTES / (1024 * 1024))} MiB）`);
  }
  return { path: realFile, sizeBytes: fileStat.size };
}

function recommendStrategy(parsed: ReplayParsedDataset): ReplayStrategyId {
  const instruments = parsed.meta.instruments;
  if (instruments.length >= 2 && instruments[0]!.symbol === instruments[1]!.symbol && instruments[0]!.venue !== instruments[1]!.venue) {
    return 'native-spread';
  }
  return 'dual-leg';
}

function buildFileDatasetInfo(fileName: string, sizeBytes: number, parsed: ReplayParsedDataset): ReplayDatasetInfo {
  const strategy = recommendStrategy(parsed);
  return {
    id: fileName,
    kind: 'file',
    title: parsed.meta.title || fileName,
    description: parsed.meta.description ?? `本地录制文件（${parsed.sourceFormat}，${parsed.events.length} 条事件）`,
    format: parsed.sourceFormat,
    recommendedStrategy: strategy,
    sizeBytes,
    eventCount: parsed.events.length,
    startTs: parsed.events[0]?.recvTs ?? null,
    endTs: parsed.events.at(-1)?.recvTs ?? null,
    instruments: parsed.meta.instruments,
    defaultExecution: { ...DEFAULT_EXECUTION_PARAMS },
    defaultParams: defaultParamsForStrategy(strategy, parsed.meta.instruments),
  };
}

export function listReplayDatasets(dataDir: string): ReplayDatasetsResponse {
  const builtins = getBuiltinDatasets().map(b => b.info);
  const recDir = recordingsDirOf(dataDir);
  if (!existsSync(recDir)) {
    return { datasets: builtins, recordingsError: null };
  }

  let recordingsError: string | null = null;
  const files: ReplayDatasetInfo[] = [];

  try {
    const dirStat = lstatSync(recDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { datasets: builtins, recordingsError: 'recordings 目录为符号链接或非目录，已跳过本地录制扫描' };
    }
    const realRecDir = realpathSync(recDir);
    const expectedPrefix = realRecDir.endsWith(sep) ? realRecDir : realRecDir + sep;
    const entries = readdirSync(realRecDir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.') && RECORDING_FILENAME_RE.test(e.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, MAX_LISTED_FILES);

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const candidate = join(realRecDir, entry.name);
      try {
        const st = lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_DATASET_FILE_BYTES) continue;
        const realPath = realpathSync(candidate);
        if (!realPath.startsWith(expectedPrefix)) continue;
        const raw = readFileSync(realPath);
        const parsed = parseRecordingBuffer(raw, { datasetId: entry.name, title: entry.name, maxEvents: 10_000 });
        files.push(buildFileDatasetInfo(entry.name, st.size, parsed));
      } catch {
        // Corrupt or unreadable individual file never breaks the catalog listing.
      }
    }
  } catch (error) {
    recordingsError = error instanceof Error ? '本地录制目录不可读' : '本地录制目录不可读';
  }

  return { datasets: [...builtins, ...files], recordingsError };
}

export function loadReplayDataset(dataDir: string, datasetId: string): { info: ReplayDatasetInfo; parsed: ReplayParsedDataset } {
  if (typeof datasetId !== 'string' || !datasetId.trim()) {
    throw new ContractError(400, 'invalid_dataset_id', '缺少有效的 datasetId');
  }
  const trimmed = datasetId.trim();
  if (trimmed.startsWith('builtin:')) {
    const builtin = getBuiltinDataset(trimmed);
    if (!builtin) {
      throw new ContractError(404, 'dataset_not_found', `未找到内置基准场景：${trimmed.slice(0, 64)}`);
    }
    return { info: builtin.info, parsed: builtin.parsed };
  }

  const { path, sizeBytes } = resolveContainedRecordingFile(dataDir, trimmed);
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch {
    throw new ContractError(500, 'dataset_read_failed', `无法读取录制数据集：${trimmed}`);
  }
  let parsed: ReplayParsedDataset;
  try {
    parsed = parseRecordingBuffer(raw, { datasetId: trimmed, title: trimmed });
  } catch (error) {
    throw new ContractError(400, 'invalid_dataset_format', error instanceof Error ? error.message : '录制文件解析失败');
  }
  if (parsed.events.length === 0) {
    throw new ContractError(400, 'empty_dataset', '录制文件中没有可回放的有效行情事件');
  }
  return { info: buildFileDatasetInfo(trimmed, sizeBytes, parsed), parsed };
}
