// Lightweight bounded offline market recorder (`tp-rec-v1`):
// - Strict containment inside `<dataDir>/recordings` with symlink & traversal checks (L201/L207)
// - Per-file & total directory disk quota protection
// - L214 restart watermark recovery + gap marker insertion
// - Atomic temporary-file write + rename on flush/seal
// - Fail-safe degradation: write failures NEVER throw into the caller's live trading loop
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { decodeRecordingBuffer, extractWatermarks, legMapKey, streamTypeOf } from './format.ts';
import {
  REPLAY_FORMAT_VERSION,
  type ReplayEvent,
  type ReplayLegWatermark,
  type ReplayMeta,
  type ReplayStreamType,
} from './types.ts';

export const RECORDING_FILENAME_RE = /^[A-Za-z0-9._-]{1,100}\.jsonl(?:\.gz)?$/;
export const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

export interface BoundedRecorderOptions {
  /** Base recordings directory (must be `<dataDir>/recordings`). */
  dir: string;
  /** Safe relative filename ending in `.jsonl` or `.jsonl.gz`. */
  fileName: string;
  /** Header metadata written once at file creation. */
  meta: Omit<ReplayMeta, 'type' | 'format'>;
  /** Single file uncompressed/compressed disk cap in bytes. */
  maxFileBytes?: number;
  /** Total directory disk quota in bytes. */
  maxTotalBytes?: number;
  /** Optional diagnostic logger; never throws. */
  log?: (line: string) => void;
  /** Clock for gap marker timestamps on restart. */
  now?: () => number;
}

export interface RecorderStats {
  writtenEvents: number;
  droppedEvents: number;
  droppedOutOfOrder: number;
  droppedQuota: number;
  fileBytes: number;
  degradedReason: string | null;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ReplayRecordInput = DistributiveOmit<ReplayEvent, 'seq'> & { seq?: number };

export interface BoundedRecorder {
  record(event: ReplayRecordInput): boolean;
  flush(): boolean;
  close(): boolean;
  stats(): RecorderStats;
}

function assertSafeDir(dir: string): string {
  // L201/L207: check lstat before mkdirSync so dangling symlinks are rejected explicitly.
  const preStat = lstatSync(dir, { throwIfNoEntry: false });
  if (preStat) {
    if (preStat.isSymbolicLink() || !preStat.isDirectory()) {
      throw new Error('录制目录不能是符号链接或非目录文件');
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const lst = lstatSync(dir);
  if (!lst.isDirectory() || lst.isSymbolicLink()) {
    throw new Error('录制目录不能是符号链接或非目录文件');
  }
  return realpathSync(dir);
}

function resolveContainedTarget(realDir: string, fileName: string): string {
  if (!RECORDING_FILENAME_RE.test(fileName) || fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
    throw new Error(`录制文件名不合法：${fileName.slice(0, 60)}`);
  }
  const full = join(realDir, fileName);
  const existing = lstatSync(full, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('目标录制文件为符号链接或非普通文件');
    }
    const realTarget = realpathSync(full);
    if (!realTarget.startsWith(realDir + sep) && realTarget !== full) {
      throw new Error('目标录制文件越出录制目录');
    }
  }
  return full;
}

function directoryUsageBytes(realDir: string, excludeFileName: string): number {
  let total = 0;
  for (const entry of readdirSync(realDir, { withFileTypes: true })) {
    if (entry.name === excludeFileName || entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    try {
      total += lstatSync(join(realDir, entry.name)).size;
    } catch { /* best effort */ }
  }
  return total;
}

function atomicWriteFile(realDir: string, targetPath: string, data: Buffer): void {
  const tempPath = join(realDir, `.rec.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tempPath, data, { mode: 0o600, flag: 'wx' });
    renameSync(tempPath, targetPath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

export function createBoundedRecorder(options: BoundedRecorderOptions): BoundedRecorder {
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = Math.max(maxFileBytes, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
  const gzip = options.fileName.endsWith('.gz');
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;

  let realDir: string | null = null;
  let targetPath: string | null = null;
  let degradedReason: string | null = null;
  let writtenEvents = 0;
  let droppedEvents = 0;
  let droppedOutOfOrder = 0;
  let droppedQuota = 0;
  let fileBytes = 0;
  let plainBytes = 0;
  let dirty = false;
  let closed = false;

  const lines: string[] = [];
  const watermarks = new Map<string, ReplayLegWatermark>();
  const resumedLegs = new Set<string>();
  const metaHeader: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    ...options.meta,
  };

  const degrade = (msg: string) => {
    if (!degradedReason) {
      degradedReason = msg;
      try { log(`行情录制降级：${msg}`); } catch { /* never throw */ }
    }
  };

  try {
    realDir = assertSafeDir(options.dir);
    targetPath = resolveContainedTarget(realDir, options.fileName);
    const existingStat = lstatSync(targetPath, { throwIfNoEntry: false });
    if (existingStat && existingStat.size > 0) {
      const existingBuf = readFileSync(targetPath);
      const existingText = decodeRecordingBuffer(existingBuf, maxFileBytes * 4);
      const existingLines = existingText.split(/\r?\n/).filter(l => l.trim().length > 0);
      lines.push(...existingLines);
      plainBytes = existingLines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0);
      const recovered = extractWatermarks(existingText);
      for (const [k, wm] of recovered) {
        watermarks.set(k, wm);
        resumedLegs.add(k);
      }
      fileBytes = existingStat.size;
    } else {
      const headerLine = JSON.stringify(metaHeader);
      lines.push(headerLine);
      plainBytes = Buffer.byteLength(headerLine) + 1;
      dirty = true;
    }
  } catch (error) {
    degrade(error instanceof Error ? error.message : String(error));
  }

  const record = (input: ReplayRecordInput): boolean => {
    if (closed || degradedReason !== null) {
      droppedEvents++;
      return false;
    }
    try {
      const key = legMapKey(input.venue, input.symbol);
      const prev = watermarks.get(key);
      const stream = streamTypeOf(input.type);
      // L214: enforce per-stream monotonic sourceTs so mark/funding ticks never drop quote/depth frames.
      const prevStreamTs = stream !== null ? prev?.streamSourceTs?.[stream] : undefined;
      if (prevStreamTs !== undefined && input.sourceTs < prevStreamTs) {
        droppedEvents++;
        droppedOutOfOrder++;
        return false;
      }

      // L214: separate upstream external seq (per streamType) from internal recorded seq so restart_resume gaps and multi-stream feeds never swallow frames.
      const hasExternalSeq = input.seq !== undefined && Number.isSafeInteger(input.seq) && input.seq > 0;
      const externalSeq = hasExternalSeq ? input.seq! : undefined;
      const prevLastSeq = prev?.lastSeq ?? 0;
      const prevExternalSeq = stream !== null
        ? prev?.streamExternalSeq?.[stream]
        : prev?.lastExternalSeq;
      if (externalSeq !== undefined && prevExternalSeq !== undefined && externalSeq <= prevExternalSeq) {
        droppedEvents++;
        droppedOutOfOrder++;
        return false;
      }

      // L214: keep per-leg recvTs monotonic across wall-clock rollbacks and emit a restart gap before the first resumed event.
      const pendingLines: string[] = [];
      const shouldEmitResumeGap = resumedLegs.has(key) && input.type !== 'gap';
      let effectiveRecvTs = Math.max(prev?.lastRecvTs ?? 0, input.recvTs);
      if (shouldEmitResumeGap && prev && effectiveRecvTs === prev.lastRecvTs && input.sourceTs < prev.lastSourceTs) {
        effectiveRecvTs = prev.lastRecvTs + 1;
      }
      let minNextRecordedSeq = prevLastSeq + 1;
      if (shouldEmitResumeGap) {
        const gapSeq = prevLastSeq + 1;
        const clampedNow = Math.max(0, Math.min(input.sourceTs, now()));
        const gapTs = prevStreamTs !== undefined ? Math.max(prevStreamTs, clampedNow) : clampedNow;
        const gapEvent: ReplayEvent = {
          type: 'gap',
          venue: input.venue,
          symbol: input.symbol,
          sourceTs: gapTs,
          recvTs: effectiveRecvTs,
          seq: gapSeq,
          reason: 'restart_resume',
        };
        pendingLines.push(JSON.stringify(gapEvent));
        minNextRecordedSeq = gapSeq + 1;
      }

      const nextSeq = externalSeq !== undefined
        ? Math.max(externalSeq, minNextRecordedSeq)
        : minNextRecordedSeq;

      const fullEvent: ReplayEvent = {
        ...input,
        recvTs: effectiveRecvTs,
        seq: nextSeq,
        ...(externalSeq !== undefined && nextSeq !== externalSeq ? { externalSeq } : {}),
      } as ReplayEvent;
      pendingLines.push(JSON.stringify(fullEvent));

      // Quick O(1) uncompressed budget pre-check before growing buffer.
      const addedBytes = pendingLines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0);
      const estimatedPlainBytes = plainBytes + addedBytes;
      if (!gzip && estimatedPlainBytes > maxFileBytes) {
        droppedEvents++;
        droppedQuota++;
        return false;
      }
      if (gzip && estimatedPlainBytes > maxFileBytes * 8) {
        droppedEvents++;
        droppedQuota++;
        return false;
      }

      lines.push(...pendingLines);
      if (shouldEmitResumeGap || input.type === 'gap') {
        resumedLegs.delete(key);
      }
      plainBytes = estimatedPlainBytes;
      const nextStreamSourceTs: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamSourceTs ?? {}) };
      const nextStreamLastSeq: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamLastSeq ?? {}) };
      const nextStreamExternalSeq: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamExternalSeq ?? {}) };
      if (stream !== null) {
        nextStreamSourceTs[stream] = Math.max(nextStreamSourceTs[stream] ?? 0, fullEvent.sourceTs);
        nextStreamLastSeq[stream] = Math.max(nextStreamLastSeq[stream] ?? 0, fullEvent.seq);
        if (externalSeq !== undefined) {
          nextStreamExternalSeq[stream] = externalSeq;
        }
      }
      const nextExternalSeq = externalSeq !== undefined
        ? Math.max(prev?.lastExternalSeq ?? 0, externalSeq)
        : prev?.lastExternalSeq;
      watermarks.set(key, {
        lastSourceTs: Math.max(prev?.lastSourceTs ?? 0, fullEvent.sourceTs),
        lastRecvTs: Math.max(prev?.lastRecvTs ?? 0, fullEvent.recvTs),
        lastSeq: fullEvent.seq,
        streamSourceTs: nextStreamSourceTs,
        streamLastSeq: nextStreamLastSeq,
        streamExternalSeq: nextStreamExternalSeq,
        ...(nextExternalSeq !== undefined ? { lastExternalSeq: nextExternalSeq } : {}),
      });
      writtenEvents++;
      dirty = true;
      return true;
    } catch (error) {
      droppedEvents++;
      degrade(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const flush = (): boolean => {
    if (degradedReason !== null || !realDir || !targetPath) return false;
    if (!dirty) return true;
    try {
      // Re-verify directory & target containment (L207: disk state can change between writes).
      const verifiedDir = assertSafeDir(options.dir);
      if (verifiedDir !== realDir) {
        throw new Error('录制目录路径发生变更');
      }
      resolveContainedTarget(realDir, options.fileName);

      const plain = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const out = gzip ? gzipSync(plain, { level: 6 }) : plain;
      if (out.byteLength > maxFileBytes) {
        droppedQuota++;
        degrade(`单文件大小 ${out.byteLength} 超过配额上限 ${maxFileBytes}`);
        return false;
      }
      const otherBytes = directoryUsageBytes(realDir, options.fileName);
      if (otherBytes + out.byteLength > maxTotalBytes) {
        droppedQuota++;
        degrade(`录制目录总大小超过配额上限 ${maxTotalBytes}`);
        return false;
      }
      atomicWriteFile(realDir, targetPath, out);
      fileBytes = out.byteLength;
      dirty = false;
      return true;
    } catch (error) {
      degrade(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const close = (): boolean => {
    if (closed) return true;
    const ok = flush();
    closed = true;
    return ok;
  };

  return {
    record,
    flush,
    close,
    stats: () => ({
      writtenEvents,
      droppedEvents,
      droppedOutOfOrder,
      droppedQuota,
      fileBytes,
      degradedReason,
    }),
  };
}
