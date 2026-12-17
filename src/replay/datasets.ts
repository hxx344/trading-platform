// Secure dataset discovery and loading strictly sandboxed to `<dataDir>/recordings`:
// - Serves built-in deterministic benchmark scenarios + valid local recording files
// - Blocks path traversal, symlink/dangling-symlink escape, non-regular files, and oversized DoS files (L201/L207)
// - Bounded lightweight header scan + (mtimeMs, ctimeMs, size) metadata cache to prevent event-loop blocking
// - Never exposes absolute filesystem paths in API metadata or error messages
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { ContractError } from '../contracts.ts';
import { defaultParamsForStrategy, getBuiltinDataset, getBuiltinDatasets } from './builtins.ts';
import { parseRecordingBuffer, parseRecordingText } from './format.ts';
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
const MAX_LIST_FULL_PLAIN_BYTES = 256 * 1024;
const MAX_LIST_HEADER_BYTES = 64 * 1024;
const MAX_LIST_FULL_GZ_BYTES = 256 * 1024;
const MAX_LIST_GZ_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_LIST_TOTAL_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_LIST_SCAN_EVENTS = 5_000;
const MAX_LIST_HEADER_EVENTS = 128;
const MAX_METADATA_CACHE_ENTRIES = 256;

interface CachedDatasetSummary {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  info: ReplayDatasetInfo;
}

const datasetSummaryCache = new Map<string, CachedDatasetSummary>();

function getCachedSummary(realPath: string, mtimeMs: number, ctimeMs: number, size: number): ReplayDatasetInfo | null {
  const hit = datasetSummaryCache.get(realPath);
  if (!hit || hit.mtimeMs !== mtimeMs || hit.ctimeMs !== ctimeMs || hit.size !== size) {
    return null;
  }
  return hit.info;
}

function setCachedSummary(realPath: string, mtimeMs: number, ctimeMs: number, size: number, info: ReplayDatasetInfo): void {
  if (datasetSummaryCache.size >= MAX_METADATA_CACHE_ENTRIES && !datasetSummaryCache.has(realPath)) {
    const oldestKey = datasetSummaryCache.keys().next().value;
    if (oldestKey !== undefined) datasetSummaryCache.delete(oldestKey);
  }
  datasetSummaryCache.set(realPath, { mtimeMs, ctimeMs, size, info });
}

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
  // L201/L207: lstat first so dangling symlinks are rejected as symlinks instead of missing directories.
  const dirStat = lstatSync(recDir, { throwIfNoEntry: false });
  if (!dirStat) {
    throw new ContractError(404, 'dataset_not_found', `未找到录制数据集：${fileName}`);
  }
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

function buildFileDatasetInfo(
  fileName: string,
  sizeBytes: number,
  parsed: ReplayParsedDataset,
  scannedComplete: boolean,
): ReplayDatasetInfo {
  const strategy = recommendStrategy(parsed);
  const complete = scannedComplete && !parsed.truncated;
  const eventCount = complete ? parsed.events.length : null;
  const startTs = parsed.events[0]?.recvTs ?? null;
  const endTs = complete ? (parsed.events.at(-1)?.recvTs ?? null) : null;
  return {
    id: fileName,
    kind: 'file',
    title: parsed.meta.title || fileName,
    description: parsed.meta.description ?? (eventCount !== null
      ? `本地录制文件（${parsed.sourceFormat}，${eventCount} 条事件）`
      : `本地录制文件（${parsed.sourceFormat}，完整事件数将于回放时统计）`),
    format: parsed.sourceFormat,
    recommendedStrategy: strategy,
    sizeBytes,
    eventCount,
    startTs,
    endTs,
    instruments: parsed.meta.instruments,
    defaultExecution: { ...DEFAULT_EXECUTION_PARAMS },
    defaultParams: defaultParamsForStrategy(strategy, parsed.meta.instruments),
  };
}

function buildDeferredDatasetInfo(fileName: string, sizeBytes: number): ReplayDatasetInfo {
  return {
    id: fileName,
    kind: 'file',
    title: fileName,
    description: '本地录制文件（体积较大，运行回放时按需完整解析）',
    format: 'tp-rec-v1',
    recommendedStrategy: 'dual-leg',
    sizeBytes,
    eventCount: null,
    startTs: null,
    endTs: null,
    instruments: [],
    defaultExecution: { ...DEFAULT_EXECUTION_PARAMS },
    defaultParams: defaultParamsForStrategy('dual-leg', []),
  };
}

function readPrefixUtf8(filePath: string, maxBytes: number, fileSize: number): { text: string; bytesRead: number; truncatedByBytes: boolean } {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const slice = buf.subarray(0, bytesRead);
    const rawText = slice.toString('utf8');
    if (bytesRead >= fileSize) {
      return { text: rawText, bytesRead, truncatedByBytes: false };
    }
    // Drop the trailing partial line when reading only a prefix of a larger file.
    const lastNl = rawText.lastIndexOf('\n');
    const cleanText = lastNl >= 0 ? rawText.slice(0, lastNl + 1) : rawText;
    return { text: cleanText, bytesRead, truncatedByBytes: true };
  } finally {
    closeSync(fd);
  }
}

export function listReplayDatasets(dataDir: string): ReplayDatasetsResponse {
  const builtins = getBuiltinDatasets().map(b => b.info);
  const recDir = recordingsDirOf(dataDir);
  // L201/L207: check lstat first so dangling symlinks trigger a warning rather than silent empty list.
  const dirStat = lstatSync(recDir, { throwIfNoEntry: false });
  if (!dirStat) {
    return { datasets: builtins, recordingsError: null };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { datasets: builtins, recordingsError: 'recordings 目录为符号链接或非目录，已跳过本地录制扫描' };
  }

  let recordingsError: string | null = null;
  const files: ReplayDatasetInfo[] = [];

  try {
    const realRecDir = realpathSync(recDir);
    const expectedPrefix = realRecDir.endsWith(sep) ? realRecDir : realRecDir + sep;
    const entries = readdirSync(realRecDir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.') && RECORDING_FILENAME_RE.test(e.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .slice(0, MAX_LISTED_FILES);

    let scannedBytesThisCall = 0;

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const candidate = join(realRecDir, entry.name);
      try {
        const st = lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_DATASET_FILE_BYTES) continue;
        const realPath = realpathSync(candidate);
        if (!realPath.startsWith(expectedPrefix)) continue;

        const cached = getCachedSummary(realPath, st.mtimeMs, st.ctimeMs, st.size);
        if (cached) {
          files.push(cached);
          continue;
        }

        const isGz = entry.name.endsWith('.gz');
        if (isGz) {
          if (st.size > MAX_LIST_FULL_GZ_BYTES) {
            const deferred = buildDeferredDatasetInfo(entry.name, st.size);
            setCachedSummary(realPath, st.mtimeMs, st.ctimeMs, st.size, deferred);
            files.push(deferred);
            continue;
          }
          if (scannedBytesThisCall + st.size > MAX_LIST_TOTAL_SCAN_BYTES) {
            files.push(buildDeferredDatasetInfo(entry.name, st.size));
            continue;
          }
          scannedBytesThisCall += st.size;
          const raw = readFileSync(realPath);
          try {
            const parsed = parseRecordingBuffer(raw, {
              datasetId: entry.name,
              title: entry.name,
              maxEvents: MAX_LIST_SCAN_EVENTS,
              maxDecompressedBytes: MAX_LIST_GZ_DECOMPRESSED_BYTES,
            });
            const info = buildFileDatasetInfo(entry.name, st.size, parsed, true);
            setCachedSummary(realPath, st.mtimeMs, st.ctimeMs, st.size, info);
            files.push(info);
          } catch (error) {
            const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : null;
            if (code === 'ERR_BUFFER_TOO_LARGE') {
              const deferred = buildDeferredDatasetInfo(entry.name, st.size);
              setCachedSummary(realPath, st.mtimeMs, st.ctimeMs, st.size, deferred);
              files.push(deferred);
            }
          }
        } else {
          const readCap = st.size <= MAX_LIST_FULL_PLAIN_BYTES ? st.size : MAX_LIST_HEADER_BYTES;
          if (scannedBytesThisCall + readCap > MAX_LIST_TOTAL_SCAN_BYTES) {
            files.push(buildDeferredDatasetInfo(entry.name, st.size));
            continue;
          }
          const prefix = readPrefixUtf8(realPath, readCap, st.size);
          scannedBytesThisCall += prefix.bytesRead;
          const scannedComplete = !prefix.truncatedByBytes && st.size <= MAX_LIST_FULL_PLAIN_BYTES;
          const parsed = parseRecordingText(prefix.text, {
            datasetId: entry.name,
            title: entry.name,
            maxEvents: scannedComplete ? MAX_LIST_SCAN_EVENTS : MAX_LIST_HEADER_EVENTS,
          });
          const info = buildFileDatasetInfo(entry.name, st.size, parsed, scannedComplete);
          setCachedSummary(realPath, st.mtimeMs, st.ctimeMs, st.size, info);
          files.push(info);
        }
      } catch {
        // Corrupt or unreadable individual file never breaks the catalog listing.
      }
    }
  } catch {
    recordingsError = '本地录制目录不可读';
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
  return { info: buildFileDatasetInfo(trimmed, sizeBytes, parsed, true), parsed };
}
