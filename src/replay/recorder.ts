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
import { lstat, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { gzip as gzipCallback, gzipSync } from 'node:zlib';
import {
  decodeRecordingBuffer,
  extractWatermarks,
  legMapKey,
  MAX_DECOMPRESSED_BYTES,
  streamTypeOf,
} from './format.ts';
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
  /** Non-blocking async flush with bounded single-slot coalescing backpressure. */
  flush(): boolean;
  /** Schedules async flush (if dirty) and awaits completion of all queued writes. */
  flushAsync(): Promise<boolean>;
  /** Awaits any in-flight async flush without starting a new write. */
  drain(): Promise<boolean>;
  /** Synchronous shutdown seal (zero sync work if already flushed & drained). */
  close(): boolean;
  /** Non-blocking shutdown seal: drains in-flight flush and seals remaining dirty lines asynchronously. */
  closeAsync(): Promise<boolean>;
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
  return realpathSync.native(dir);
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
    const realTarget = realpathSync.native(full);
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

async function assertSafeDirAsync(dir: string): Promise<string> {
  const preStat = await lstat(dir).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!preStat || preStat.isSymbolicLink() || !preStat.isDirectory()) {
    throw new Error('录制目录不能是符号链接或非目录文件');
  }
  return realpath(dir);
}

async function resolveContainedTargetAsync(realDir: string, fileName: string): Promise<string> {
  if (!RECORDING_FILENAME_RE.test(fileName) || fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
    throw new Error(`录制文件名不合法：${fileName.slice(0, 60)}`);
  }
  const full = join(realDir, fileName);
  const existing = await lstat(full).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('目标录制文件为符号链接或非普通文件');
    }
    const realTarget = await realpath(full);
    if (!realTarget.startsWith(realDir + sep) && realTarget !== full) {
      throw new Error('目标录制文件越出录制目录');
    }
  }
  return full;
}

async function directoryUsageBytesAsync(realDir: string, excludeFileName: string): Promise<number> {
  let total = 0;
  const entries = await readdir(realDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === excludeFileName || entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    try {
      const st = await lstat(join(realDir, entry.name));
      total += st.size;
    } catch { /* best effort */ }
  }
  return total;
}

function gzipBufferAsync(plain: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gzipCallback(plain, { level: 6 }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

async function atomicWriteFileAsync(
  realDir: string,
  targetPath: string,
  data: Buffer,
  isStale: () => boolean,
): Promise<boolean> {
  const tempPath = join(realDir, `.rec.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tempPath, data, { mode: 0o600, flag: 'wx' });
    if (isStale()) {
      await rm(tempPath, { force: true }).catch(() => {});
      return false;
    }
    // 同一微任务内同步完成 renameSync，避免异步 rename 在 libuv 线程池排队期间被同步 close()->flushSync() 插队后覆写终版（#90 P1-9）。
    renameSync(tempPath, targetPath);
    return true;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

const JOIN_CHUNK_LINES = 4_000;
const yieldTick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

export function createBoundedRecorder(options: BoundedRecorderOptions): BoundedRecorder {
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxTotalBytes = Math.max(maxFileBytes, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
  const gzip = options.fileName.endsWith('.gz');
  const maxPlainBytes = gzip ? Math.min(MAX_DECOMPRESSED_BYTES, maxFileBytes * 8) : maxFileBytes;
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
  let closing = false;
  let closed = false;
  let committedLineCount = 0;
  let inFlightFlush: Promise<boolean> | null = null;
  let pendingReschedule = false;

  const lines: string[] = [];
  const lineWeights: number[] = [];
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
      const existingText = decodeRecordingBuffer(existingBuf, maxPlainBytes);
      const existingLines = existingText.split(/\r?\n/).filter(l => l.trim().length > 0);
      for (let i = 0; i < existingLines.length; i++) {
        lines.push(existingLines[i]!);
        lineWeights.push(0);
      }
      plainBytes = existingLines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0);
      const recovered = extractWatermarks(existingText);
      for (const [k, wm] of recovered) {
        watermarks.set(k, wm);
        resumedLegs.add(k);
      }
      fileBytes = existingStat.size;
      committedLineCount = lines.length;
    } else {
      const headerLine = JSON.stringify(metaHeader);
      lines.push(headerLine);
      lineWeights.push(0);
      plainBytes = Buffer.byteLength(headerLine) + 1;
      dirty = true;
    }
  } catch (error) {
    degrade(error instanceof Error ? error.message : String(error));
  }

  const record = (input: ReplayRecordInput): boolean => {
    if (closed || closing || degradedReason !== null) {
      droppedEvents++;
      return false;
    }
    if (
      !input
      || typeof input !== 'object'
      || typeof input.venue !== 'string'
      || input.venue.length === 0
      || typeof input.symbol !== 'string'
      || input.symbol.length === 0
      || typeof input.type !== 'string'
      || !Number.isFinite(input.sourceTs)
      || !Number.isFinite(input.recvTs)
    ) {
      droppedEvents++;
      try { log('行情录制丢弃单条非法事件：缺少必要字段或时间戳非有限数'); } catch { /* never throw */ }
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
      const pendingWeights: number[] = [];
      const shouldEmitResumeGap = resumedLegs.has(key) && input.type !== 'gap';
      let effectiveRecvTs = Math.max(prev?.lastRecvTs ?? 0, input.recvTs);
      let minNextRecordedSeq = prevLastSeq + 1;
      if (shouldEmitResumeGap) {
        const gapSeq = prevLastSeq + 1;
        const streamFloorTs = prevStreamTs ?? Math.min(prev?.lastSourceTs ?? 0, input.sourceTs);
        const minGapTs = Math.min(streamFloorTs, input.sourceTs);
        const maxGapTs = input.sourceTs;
        const gapTs = Math.max(minGapTs, Math.min(maxGapTs, now()));
        if (prev && effectiveRecvTs === prev.lastRecvTs && (gapTs < prev.lastSourceTs || input.sourceTs < prev.lastSourceTs)) {
          effectiveRecvTs = prev.lastRecvTs + 1;
        }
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
        pendingWeights.push(0);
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
      pendingWeights.push(1);

      // Quick O(1) uncompressed budget pre-check before growing buffer (aligned with decode/load MAX_DECOMPRESSED_BYTES).
      const addedBytes = pendingLines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0);
      const estimatedPlainBytes = plainBytes + addedBytes;
      if (estimatedPlainBytes > maxPlainBytes) {
        droppedEvents++;
        droppedQuota++;
        return false;
      }

      lines.push(...pendingLines);
      lineWeights.push(...pendingWeights);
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
      // Isolate single-event serialization/coercion failures without degrading the session or losing buffered events.
      droppedEvents++;
      try { log(`行情录制丢弃单条序列化失败事件：${error instanceof Error ? error.message : String(error)}`); } catch { /* never throw */ }
      return false;
    }
  };

  const rollbackUncommittedTail = (keepCount: number, isQuota: boolean) => {
    let rolledBack = 0;
    for (let i = keepCount; i < lineWeights.length; i++) {
      rolledBack += lineWeights[i]!;
    }
    if (lines.length > keepCount) {
      lines.length = keepCount;
      lineWeights.length = keepCount;
      plainBytes = lines.reduce((acc, l) => acc + Buffer.byteLength(l) + 1, 0);
    }
    if (rolledBack > 0) {
      writtenEvents = Math.max(0, writtenEvents - rolledBack);
      droppedEvents += rolledBack;
      if (isQuota) droppedQuota += rolledBack;
    } else if (isQuota) {
      droppedQuota++;
    }
  };

  const buildPlainChunked = async (endIdx: number): Promise<Buffer> => {
    if (endIdx <= JOIN_CHUNK_LINES) {
      return Buffer.from(`${lines.slice(0, endIdx).join('\n')}\n`, 'utf8');
    }
    const chunks: Buffer[] = [];
    for (let i = 0; i < endIdx; i += JOIN_CHUNK_LINES) {
      if (i > 0) await yieldTick();
      const end = Math.min(endIdx, i + JOIN_CHUNK_LINES);
      chunks.push(Buffer.from(`${lines.slice(i, end).join('\n')}\n`, 'utf8'));
    }
    return Buffer.concat(chunks);
  };

  const runAsyncFlushOnce = async (): Promise<boolean> => {
    if (degradedReason !== null || !realDir || !targetPath) return false;
    if (!dirty) return true;
    const targetCount = lines.length;
    const isAborted = (): boolean => degradedReason !== null || (closed && targetCount <= committedLineCount);
    try {
      await yieldTick();
      if (isAborted()) return degradedReason === null;
      const verifiedDir = await assertSafeDirAsync(options.dir);
      if (verifiedDir !== realDir) {
        throw new Error('录制目录路径发生变更');
      }
      await resolveContainedTargetAsync(realDir, options.fileName);
      if (isAborted()) return degradedReason === null;

      const plain = await buildPlainChunked(targetCount);
      if (isAborted()) return degradedReason === null;
      const out = gzip ? await gzipBufferAsync(plain) : plain;
      if (isAborted()) return degradedReason === null;
      const otherBytes = await directoryUsageBytesAsync(realDir, options.fileName);
      if (isAborted()) return degradedReason === null;
      const budgetBytes = Math.min(maxFileBytes, Math.max(0, maxTotalBytes - otherBytes));
      if (out.byteLength > budgetBytes) {
        const reason = out.byteLength > maxFileBytes
          ? `单文件大小 ${out.byteLength} 超过配额上限 ${maxFileBytes}`
          : `录制目录总大小超过配额上限 ${maxTotalBytes}`;
        // Persist maximal fitting prefix before degrading so buffered valid events are not lost.
        let lo = Math.max(1, committedLineCount);
        let hi = targetCount - 1;
        let bestCount = committedLineCount;
        let bestOut: Buffer | null = null;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const candPlain = await buildPlainChunked(mid);
          const candOut = gzip ? await gzipBufferAsync(candPlain) : candPlain;
          if (candOut.byteLength <= budgetBytes) {
            bestCount = mid;
            bestOut = candOut;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (bestOut && bestCount > committedLineCount && !isAborted()) {
          const saved = await atomicWriteFileAsync(realDir, targetPath, bestOut, isAborted);
          if (saved) {
            committedLineCount = bestCount;
            fileBytes = bestOut.byteLength;
          }
        }
        rollbackUncommittedTail(committedLineCount, true);
        dirty = false;
        degrade(reason);
        return false;
      }
      const written = await atomicWriteFileAsync(
        realDir,
        targetPath,
        out,
        isAborted,
      );
      if (written && degradedReason === null && targetCount >= committedLineCount) {
        committedLineCount = targetCount;
        fileBytes = out.byteLength;
        if (lines.length === targetCount) {
          dirty = false;
        }
      }
      return degradedReason === null;
    } catch (error) {
      if (isAborted()) return degradedReason === null;
      degrade(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const scheduleAsyncFlush = (): boolean => {
    if (degradedReason !== null || !realDir || !targetPath) return false;
    if (!dirty) return true;
    if (inFlightFlush) {
      // 有界背压：同一时刻最多 1 个在途异步压缩落盘任务 + 1 次合并重试标记，绝不堆积并发内存缓冲区。
      pendingReschedule = true;
      return true;
    }
    let runner: Promise<boolean> | null = null;
    runner = (async (): Promise<boolean> => {
      let ok = true;
      try {
        do {
          pendingReschedule = false;
          ok = await runAsyncFlushOnce();
        } while (ok && pendingReschedule && dirty && !closed && degradedReason === null);
        return ok;
      } finally {
        if (inFlightFlush === runner) {
          inFlightFlush = null;
        }
      }
    })();
    inFlightFlush = runner;
    return true;
  };

  const flushSync = (): boolean => {
    if (degradedReason !== null || !realDir || !targetPath) return false;
    if (!dirty) return true;
    try {
      // Re-verify directory & target containment (L207: disk state can change between writes).
      const verifiedDir = assertSafeDir(options.dir);
      if (verifiedDir !== realDir) {
        throw new Error('录制目录路径发生变更');
      }
      resolveContainedTarget(realDir, options.fileName);

      const targetCount = lines.length;
      const plain = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const out = gzip ? gzipSync(plain, { level: 6 }) : plain;
      const otherBytes = directoryUsageBytes(realDir, options.fileName);
      const budgetBytes = Math.min(maxFileBytes, Math.max(0, maxTotalBytes - otherBytes));
      if (out.byteLength > budgetBytes) {
        const reason = out.byteLength > maxFileBytes
          ? `单文件大小 ${out.byteLength} 超过配额上限 ${maxFileBytes}`
          : `录制目录总大小超过配额上限 ${maxTotalBytes}`;
        let lo = Math.max(1, committedLineCount);
        let hi = targetCount - 1;
        let bestCount = committedLineCount;
        let bestOut: Buffer | null = null;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const candPlain = Buffer.from(`${lines.slice(0, mid).join('\n')}\n`, 'utf8');
          const candOut = gzip ? gzipSync(candPlain, { level: 6 }) : candPlain;
          if (candOut.byteLength <= budgetBytes) {
            bestCount = mid;
            bestOut = candOut;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (bestOut && bestCount > committedLineCount) {
          atomicWriteFile(realDir, targetPath, bestOut);
          committedLineCount = bestCount;
          fileBytes = bestOut.byteLength;
        }
        rollbackUncommittedTail(committedLineCount, true);
        dirty = false;
        degrade(reason);
        return false;
      }
      atomicWriteFile(realDir, targetPath, out);
      committedLineCount = targetCount;
      fileBytes = out.byteLength;
      dirty = false;
      return true;
    } catch (error) {
      degrade(error instanceof Error ? error.message : String(error));
      return false;
    }
  };

  const flush = (): boolean => scheduleAsyncFlush();

  const drain = async (): Promise<boolean> => {
    while (inFlightFlush) {
      await inFlightFlush;
    }
    return degradedReason === null;
  };

  const flushAsync = async (): Promise<boolean> => {
    const scheduled = scheduleAsyncFlush();
    if (!scheduled) return false;
    return drain();
  };

  const close = (): boolean => {
    if (closed) return degradedReason === null;
    closing = true;
    closed = true;
    pendingReschedule = false;
    if (!dirty) return degradedReason === null;
    return flushSync();
  };

  const closeAsync = async (): Promise<boolean> => {
    if (closed) return drain();
    closing = true;
    await drain();
    let ok = degradedReason === null;
    if (dirty && ok) {
      ok = await flushAsync();
    }
    closed = true;
    return ok && degradedReason === null;
  };

  return {
    record,
    flush,
    flushAsync,
    drain,
    close,
    closeAsync,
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
