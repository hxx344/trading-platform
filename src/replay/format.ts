// Unified versioned recording format `tp-rec-v1` (NDJSON / .jsonl and .jsonl.gz)
// with lossless adapters for legacy DEX sample/tick JSONL files and L214 watermark recovery.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { cmp, decimal, DecimalError } from '../decimal.ts';
import {
  REPLAY_FORMAT_VERSION,
  type ReplayDepthLevel,
  type ReplayEvent,
  type ReplayEventType,
  type ReplayInstrumentSpec,
  type ReplayLegWatermark,
  type ReplayMeta,
  type ReplayParsedDataset,
  type ReplaySourceFormat,
  type ReplayStreamType,
} from './types.ts';

/** Hard ceiling for decompressed payload to guard against gzip bombs. */
export const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
/** Hard ceiling on parsed events from a single file read. */
export const MAX_PARSED_EVENTS = 200_000;

const IDENT_RE = /^[A-Za-z0-9._:-]{1,48}$/;
const DEFAULT_INSTRUMENT_STEP = {
  priceStep: '0.01',
  qtyStep: '0.001',
  minQty: '0.001',
  minNotional: '5',
  contractMultiplier: '1',
  quoteCurrency: 'USDT',
} as const;

export function legMapKey(venue: string, symbol: string): string {
  return `${venue}:${symbol}`;
}

export function streamTypeOf(type: ReplayEventType): ReplayStreamType | null {
  if (type === 'quote' || type === 'depth') return 'book';
  if (type === 'mark') return 'mark';
  if (type === 'funding') return 'funding';
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseDecimalStr(value: unknown, sign: 'any' | 'positive' | 'nonnegative'): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    try { return decimal(String(value), sign); } catch { return null; }
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  try { return decimal(value.trim(), sign); } catch (err) {
    if (err instanceof DecimalError) return null;
    return null;
  }
}

function parseIdent(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return IDENT_RE.test(trimmed) ? trimmed : null;
}

function parseInstrument(raw: unknown): ReplayInstrumentSpec | null {
  if (!isRecord(raw)) return null;
  const venue = parseIdent(raw.venue);
  const symbol = parseIdent(raw.symbol);
  const priceStep = parseDecimalStr(raw.priceStep, 'positive');
  const qtyStep = parseDecimalStr(raw.qtyStep, 'positive');
  const minQty = parseDecimalStr(raw.minQty, 'positive');
  const minNotional = parseDecimalStr(raw.minNotional, 'nonnegative');
  if (!venue || !symbol || !priceStep || !qtyStep || !minQty || !minNotional) return null;
  const mult = raw.contractMultiplier === undefined ? '1' : parseDecimalStr(raw.contractMultiplier, 'positive');
  if (!mult) return null;
  const quoteCurrency = typeof raw.quoteCurrency === 'string' && raw.quoteCurrency.trim().length <= 16
    ? raw.quoteCurrency.trim()
    : 'USDT';
  return { venue, symbol, priceStep, qtyStep, minQty, minNotional, contractMultiplier: mult, quoteCurrency };
}

function parseMeta(raw: unknown): ReplayMeta | null {
  if (!isRecord(raw) || raw.type !== 'meta' || raw.format !== REPLAY_FORMAT_VERSION) return null;
  const datasetId = parseIdent(raw.datasetId);
  const title = typeof raw.title === 'string' && raw.title.trim().length > 0 && raw.title.trim().length <= 120
    ? raw.title.trim()
    : null;
  if (!datasetId || !title || !isFiniteSafeInt(raw.createdAt)) return null;
  if (!Array.isArray(raw.instruments) || raw.instruments.length > 64) return null;
  const instruments: ReplayInstrumentSpec[] = [];
  for (const item of raw.instruments) {
    const parsed = parseInstrument(item);
    if (!parsed) return null;
    instruments.push(parsed);
  }
  const description = typeof raw.description === 'string' ? raw.description.slice(0, 300) : undefined;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length <= 32).slice(0, 16)
    : undefined;
  return {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId,
    title,
    ...(description ? { description } : {}),
    createdAt: raw.createdAt,
    instruments,
    ...(tags && tags.length ? { tags } : {}),
  };
}

function parseDepthLevels(raw: unknown): ReplayDepthLevel[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) return null;
  const levels: ReplayDepthLevel[] = [];
  for (const item of raw) {
    if (Array.isArray(item) && item.length >= 2) {
      const price = parseDecimalStr(item[0], 'positive');
      const qty = parseDecimalStr(item[1], 'positive');
      if (!price || !qty) return null;
      levels.push({ price, qty });
    } else if (isRecord(item)) {
      const price = parseDecimalStr(item.price, 'positive');
      const qty = parseDecimalStr(item.qty, 'positive');
      if (!price || !qty) return null;
      levels.push({ price, qty });
    } else {
      return null;
    }
  }
  return levels;
}

export function parseReplayEvent(raw: unknown): ReplayEvent | null {
  if (!isRecord(raw)) return null;
  const type = raw.type;
  if (type !== 'quote' && type !== 'depth' && type !== 'funding' && type !== 'mark' && type !== 'gap') return null;
  const venue = parseIdent(raw.venue);
  const symbol = parseIdent(raw.symbol);
  if (!venue || !symbol || !isFiniteSafeInt(raw.sourceTs) || !isFiniteSafeInt(raw.recvTs) || !isFiniteSafeInt(raw.seq)) {
    return null;
  }
  const externalSeq = raw.externalSeq === undefined
    ? undefined
    : (isFiniteSafeInt(raw.externalSeq) && raw.externalSeq > 0 ? raw.externalSeq : null);
  if (externalSeq === null) return null;
  const base = {
    venue,
    symbol,
    sourceTs: raw.sourceTs,
    recvTs: raw.recvTs,
    seq: raw.seq,
    ...(externalSeq !== undefined ? { externalSeq } : {}),
  };
  if (type === 'quote') {
    const bid = parseDecimalStr(raw.bid, 'positive');
    const ask = parseDecimalStr(raw.ask, 'positive');
    if (!bid || !ask) return null;
    const bidQty = raw.bidQty === undefined ? undefined : parseDecimalStr(raw.bidQty, 'positive');
    const askQty = raw.askQty === undefined ? undefined : parseDecimalStr(raw.askQty, 'positive');
    if ((raw.bidQty !== undefined && !bidQty) || (raw.askQty !== undefined && !askQty)) return null;
    return { type: 'quote', ...base, bid, ask, ...(bidQty ? { bidQty } : {}), ...(askQty ? { askQty } : {}) };
  }
  if (type === 'depth') {
    const bids = parseDepthLevels(raw.bids);
    const asks = parseDepthLevels(raw.asks);
    if (!bids || !asks) return null;
    return { type: 'depth', ...base, bids, asks };
  }
  if (type === 'funding') {
    const rate = parseDecimalStr(raw.rate, 'any');
    const intervalHours = typeof raw.intervalHours === 'number' && Number.isFinite(raw.intervalHours) && raw.intervalHours > 0 && raw.intervalHours <= 24
      ? raw.intervalHours
      : null;
    if (!rate || intervalHours === null) return null;
    const nextFundingTs = raw.nextFundingTs === undefined ? undefined : (isFiniteSafeInt(raw.nextFundingTs) ? raw.nextFundingTs : null);
    if (nextFundingTs === null) return null;
    return { type: 'funding', ...base, rate, intervalHours, ...(nextFundingTs !== undefined ? { nextFundingTs } : {}) };
  }
  if (type === 'mark') {
    const markPrice = parseDecimalStr(raw.markPrice, 'positive');
    if (!markPrice) return null;
    const indexPrice = raw.indexPrice === undefined ? undefined : parseDecimalStr(raw.indexPrice, 'positive');
    if (raw.indexPrice !== undefined && !indexPrice) return null;
    return { type: 'mark', ...base, markPrice, ...(indexPrice ? { indexPrice } : {}) };
  }
  const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 120) : 'restart';
  return { type: 'gap', ...base, reason };
}

/**
 * Lossless adapter for real DEX sample rows (`tools/varlighter/pull.ts` format 2 / `src/varlighter/model.ts` `Sample`):
 * flat fields `aBid0`/`aAsk0` (falling back to `aBid1k`/`aAsk1k`), `aAt`/`bAt`, `receivedAt`, `aMark`/`bMark`,
 * `aIndex`/`bIndex`, `aFunding`/`bFunding` (hourly decimal).
 */
function adaptDexSampleRow(raw: unknown, nextSeq: (key: string) => number): ReplayEvent[] | null {
  if (!isRecord(raw) || !isFiniteSafeInt(raw.t) || typeof raw.symbol !== 'string') return null;
  const parseLegToken = (token: string): { venue: string; symbol: string } | null => {
    const cleaned = token.split('@', 1)[0] ?? '';
    const idx = cleaned.indexOf(':');
    if (idx <= 0 || idx === cleaned.length - 1) return null;
    const venue = parseIdent(cleaned.slice(0, idx));
    const sym = parseIdent(cleaned.slice(idx + 1));
    return venue && sym ? { venue, symbol: sym } : null;
  };
  const parts = raw.symbol.split('|');
  let legA: { venue: string; symbol: string } | null = null;
  let legB: { venue: string; symbol: string } | null = null;
  if (parts.length === 2) {
    legA = parseLegToken(parts[0]!);
    legB = parseLegToken(parts[1]!);
  } else if (parts.length === 1) {
    const legacy = /^(rh|lighter):([A-Za-z0-9._-]{1,24})$/.exec(parts[0]!);
    if (legacy) {
      legA = { venue: 'var', symbol: legacy[2]! };
      legB = { venue: legacy[1]!, symbol: legacy[2]! };
    }
  }
  if (!legA || !legB) return null;

  const sampleT = raw.t;
  const sampleReceivedAt = isFiniteSafeInt(raw.receivedAt) ? raw.receivedAt : null;
  const out: ReplayEvent[] = [];

  const emitSide = (leg: { venue: string; symbol: string }, prefix: 'a' | 'b') => {
    const bid = parseDecimalStr(raw[`${prefix}Bid0`], 'positive') ?? parseDecimalStr(raw[`${prefix}Bid1k`], 'positive');
    const ask = parseDecimalStr(raw[`${prefix}Ask0`], 'positive') ?? parseDecimalStr(raw[`${prefix}Ask1k`], 'positive');
    const mark = parseDecimalStr(raw[`${prefix}Mark`], 'positive');
    const index = parseDecimalStr(raw[`${prefix}Index`], 'positive');
    const funding = parseDecimalStr(raw[`${prefix}Funding`], 'any');
    const sideAt = raw[`${prefix}At`];
    const sideRxAt = raw[`${prefix}RxAt`];
    const sourceTs = isFiniteSafeInt(sideAt) ? sideAt : sampleT;
    const recvTs = isFiniteSafeInt(sideRxAt)
      ? sideRxAt
      : (sampleReceivedAt ?? Math.max(sampleT, sourceTs));
    const key = legMapKey(leg.venue, leg.symbol);
    if (bid && ask) {
      out.push({ type: 'quote', venue: leg.venue, symbol: leg.symbol, sourceTs, recvTs, seq: nextSeq(key), bid, ask });
    }
    if (mark) {
      out.push({
        type: 'mark',
        venue: leg.venue,
        symbol: leg.symbol,
        sourceTs,
        recvTs,
        seq: nextSeq(key),
        markPrice: mark,
        ...(index ? { indexPrice: index } : {}),
      });
    }
    if (funding !== null) {
      out.push({
        type: 'funding',
        venue: leg.venue,
        symbol: leg.symbol,
        sourceTs,
        recvTs,
        seq: nextSeq(key),
        rate: funding,
        intervalHours: 1,
      });
    }
  };

  emitSide(legA, 'a');
  emitSide(legB, 'b');
  return out.length > 0 ? out : null;
}

/**
 * Lossless adapter for legacy DEX tick array rows `[t, bid, ask, bidQty?, askQty?, src?]`
 * (`src/varlighter/views.ts` `TickViewRow`): `[t, null, null, ...]` is mapped to a `gap` discontinuity event.
 */
function adaptDexTickRow(
  raw: unknown,
  fallbackLeg: { venue: string; symbol: string },
  nextSeq: (key: string) => number,
): ReplayEvent | null {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > 6) return null;
  const recvTs = isFiniteSafeInt(raw[0]) ? raw[0] : null;
  if (recvTs === null) return null;
  let sourceTs = recvTs;
  if (raw.length >= 6 && raw[5] !== null && raw[5] !== undefined) {
    if (!isFiniteSafeInt(raw[5])) return null;
    sourceTs = raw[5];
  }
  const key = legMapKey(fallbackLeg.venue, fallbackLeg.symbol);
  if (raw[1] === null && raw[2] === null) {
    return {
      type: 'gap',
      venue: fallbackLeg.venue,
      symbol: fallbackLeg.symbol,
      sourceTs,
      recvTs,
      seq: nextSeq(key),
      reason: 'book_unavailable',
    };
  }
  const bid = parseDecimalStr(raw[1], 'positive');
  const ask = parseDecimalStr(raw[2], 'positive');
  if (!bid || !ask) return null;
  const bidQty = raw.length >= 4 && raw[3] !== null && raw[3] !== undefined ? parseDecimalStr(raw[3], 'positive') : undefined;
  const askQty = raw.length >= 5 && raw[4] !== null && raw[4] !== undefined ? parseDecimalStr(raw[4], 'positive') : undefined;
  if ((raw.length >= 4 && raw[3] != null && !bidQty) || (raw.length >= 5 && raw[4] != null && !askQty)) return null;
  return {
    type: 'quote',
    venue: fallbackLeg.venue,
    symbol: fallbackLeg.symbol,
    sourceTs,
    recvTs,
    seq: nextSeq(key),
    bid,
    ask,
    ...(bidQty ? { bidQty } : {}),
    ...(askQty ? { askQty } : {}),
  };
}

export function serializeRecording(meta: ReplayMeta, events: readonly ReplayEvent[], gzip = false): Buffer {
  const lines = [JSON.stringify(meta), ...events.map(ev => JSON.stringify(ev))];
  const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  return gzip ? gzipSync(payload, { level: 6 }) : payload;
}

export function isGzipBuffer(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

export function decodeRecordingBuffer(raw: Buffer, maxBytes = MAX_DECOMPRESSED_BYTES): string {
  if (isGzipBuffer(raw)) {
    const plain = gunzipSync(raw, { maxOutputLength: maxBytes });
    return plain.toString('utf8');
  }
  if (raw.byteLength > maxBytes) {
    throw new Error(`录制文件超过大小上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`);
  }
  return raw.toString('utf8');
}

export interface ParseRecordingOptions {
  datasetId?: string;
  title?: string;
  fallbackLeg?: { venue: string; symbol: string };
  maxEvents?: number;
  maxDecompressedBytes?: number;
}

/**
 * Parses a `tp-rec-v1` NDJSON string (or adapts legacy DEX sample/tick NDJSON) while enforcing L214
 * per-leg monotonic sourceTs/seq checks and skipping corrupt lines cleanly.
 */
export function parseRecordingText(text: string, options: ParseRecordingOptions = {}): ReplayParsedDataset {
  const maxEvents = options.maxEvents ?? MAX_PARSED_EVENTS;
  const lines = text.split(/\r?\n/);
  let meta: ReplayMeta | null = null;
  let sourceFormat: ReplaySourceFormat = 'tp-rec-v1';
  const events: ReplayEvent[] = [];
  let malformedLines = 0;
  let duplicateDropped = 0;
  let outOfOrderDropped = 0;
  let truncated = false;

  const watermarks = new Map<string, ReplayLegWatermark>();
  const syntheticSeq = new Map<string, number>();
  const nextSeq = (key: string): number => {
    const v = (syntheticSeq.get(key) ?? 0) + 1;
    syntheticSeq.set(key, v);
    return v;
  };
  const inferredInstruments = new Map<string, ReplayInstrumentSpec>();
  const fallbackLeg = options.fallbackLeg ?? { venue: 'dex', symbol: 'UNKNOWN' };

  const acceptEvent = (ev: ReplayEvent, checkL214: boolean): boolean => {
    if (events.length >= maxEvents) {
      truncated = true;
      return false;
    }
    const key = legMapKey(ev.venue, ev.symbol);
    if (!inferredInstruments.has(key)) {
      inferredInstruments.set(key, { venue: ev.venue, symbol: ev.symbol, ...DEFAULT_INSTRUMENT_STEP });
    }
    if (checkL214) {
      const prev = watermarks.get(key);
      const stream = streamTypeOf(ev.type);
      if (prev) {
        if (ev.type === 'gap') {
          // A gap marker explicitly records a discontinuity; keep unified leg sequence monotonic without poisoning per-stream sourceTs.
          if (ev.seq <= prev.lastSeq) {
            duplicateDropped++;
            return true;
          }
          watermarks.set(key, {
            ...prev,
            lastSourceTs: Math.max(prev.lastSourceTs, ev.sourceTs),
            lastRecvTs: Math.max(prev.lastRecvTs, ev.recvTs),
            lastSeq: ev.seq,
          });
          events.push(ev);
          return true;
        }
        const prevStreamSeq = stream !== null ? prev.streamLastSeq?.[stream] : prev.lastSeq;
        if (prevStreamSeq !== undefined && ev.seq <= prevStreamSeq) {
          duplicateDropped++;
          return true;
        }
        const prevStreamTs = stream !== null ? prev.streamSourceTs?.[stream] : undefined;
        if (prevStreamTs !== undefined && ev.sourceTs < prevStreamTs) {
          outOfOrderDropped++;
          return true;
        }
      }
      const nextStreams: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamSourceTs ?? {}) };
      const nextStreamSeqs: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamLastSeq ?? {}) };
      const nextStreamExtSeqs: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamExternalSeq ?? {}) };
      const evExtSeq = ev.type !== 'gap' ? (ev.externalSeq ?? ev.seq) : undefined;
      if (stream !== null) {
        nextStreams[stream] = ev.sourceTs;
        nextStreamSeqs[stream] = ev.seq;
        if (evExtSeq !== undefined) {
          nextStreamExtSeqs[stream] = Math.max(nextStreamExtSeqs[stream] ?? 0, evExtSeq);
        }
      }
      const lastExternalSeq = evExtSeq !== undefined
        ? Math.max(prev?.lastExternalSeq ?? 0, evExtSeq)
        : prev?.lastExternalSeq;
      watermarks.set(key, {
        lastSourceTs: Math.max(prev?.lastSourceTs ?? 0, ev.sourceTs),
        lastRecvTs: Math.max(prev?.lastRecvTs ?? 0, ev.recvTs),
        lastSeq: Math.max(prev?.lastSeq ?? 0, ev.seq),
        streamSourceTs: nextStreams,
        streamLastSeq: nextStreamSeqs,
        streamExternalSeq: nextStreamExtSeqs,
        ...(lastExternalSeq !== undefined ? { lastExternalSeq } : {}),
      });
    }
    events.push(ev);
    return true;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (events.length >= maxEvents) {
      truncated = true;
      break;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedLines++;
      continue;
    }

    if (!meta) {
      const candidateMeta = parseMeta(parsed);
      if (candidateMeta) {
        meta = candidateMeta;
        for (const inst of candidateMeta.instruments) {
          inferredInstruments.set(legMapKey(inst.venue, inst.symbol), inst);
        }
        continue;
      }
    }

    const nativeEvent = parseReplayEvent(parsed);
    if (nativeEvent) {
      acceptEvent(nativeEvent, true);
      continue;
    }

    const dexSample = adaptDexSampleRow(parsed, nextSeq);
    if (dexSample) {
      if (!meta) sourceFormat = 'dex-sample';
      for (const ev of dexSample) {
        if (!acceptEvent(ev, true)) break;
      }
      if (truncated) break;
      continue;
    }

    const dexTick = adaptDexTickRow(parsed, fallbackLeg, nextSeq);
    if (dexTick) {
      if (!meta) sourceFormat = 'dex-tick';
      acceptEvent(dexTick, true);
      continue;
    }

    malformedLines++;
  }

  // Deterministic global ordering by (recvTs, sourceTs, seq, venue, symbol, type).
  events.sort((a, b) =>
    a.recvTs - b.recvTs
    || a.sourceTs - b.sourceTs
    || a.seq - b.seq
    || (a.venue < b.venue ? -1 : a.venue > b.venue ? 1 : 0)
    || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)
    || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));

  // Preserve per-leg recorded seq causal order within equal-recvTs slices when a gap marker is involved.
  for (let start = 0; start < events.length;) {
    const bucketRecvTs = events[start]!.recvTs;
    let end = start + 1;
    let hasGap = events[start]!.type === 'gap';
    while (end < events.length && events[end]!.recvTs === bucketRecvTs) {
      if (events[end]!.type === 'gap') hasGap = true;
      end++;
    }
    if (hasGap && end - start > 1) {
      const byLeg = new Map<string, { slots: number[]; items: ReplayEvent[]; hasLegGap: boolean }>();
      for (let i = start; i < end; i++) {
        const ev = events[i]!;
        const key = legMapKey(ev.venue, ev.symbol);
        let group = byLeg.get(key);
        if (!group) {
          group = { slots: [], items: [], hasLegGap: false };
          byLeg.set(key, group);
        }
        group.slots.push(i);
        group.items.push(ev);
        if (ev.type === 'gap') group.hasLegGap = true;
      }
      for (const group of byLeg.values()) {
        if (!group.hasLegGap || group.items.length < 2) continue;
        group.items.sort((a, b) =>
          a.seq - b.seq
          || a.sourceTs - b.sourceTs
          || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
        for (let k = 0; k < group.slots.length; k++) {
          events[group.slots[k]!] = group.items[k]!;
        }
      }
    }
    start = end;
  }

  const finalMeta: ReplayMeta = meta ?? {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId: options.datasetId ?? 'recording',
    title: options.title ?? options.datasetId ?? '本地录制行情',
    createdAt: events[0]?.recvTs ?? 0,
    instruments: [...inferredInstruments.values()],
  };

  if (finalMeta.instruments.length === 0 && inferredInstruments.size > 0) {
    finalMeta.instruments = [...inferredInstruments.values()];
  }

  return {
    meta: finalMeta,
    events,
    malformedLines,
    duplicateDropped,
    outOfOrderDropped,
    sourceFormat,
    truncated,
  };
}

export function parseRecordingBuffer(raw: Buffer, options: ParseRecordingOptions = {}): ReplayParsedDataset {
  const text = decodeRecordingBuffer(raw, options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES);
  return parseRecordingText(text, options);
}

/** Extracts per-leg L214 watermarks from an existing recording text so restart continuation never regresses. */
export function extractWatermarks(text: string): Map<string, ReplayLegWatermark> {
  const map = new Map<string, ReplayLegWatermark>();
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    const ev = parseReplayEvent(parsed);
    if (!ev) continue;
    const key = legMapKey(ev.venue, ev.symbol);
    const prev = map.get(key);
    const stream = streamTypeOf(ev.type);
    const streamSourceTs: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamSourceTs ?? {}) };
    const streamLastSeq: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamLastSeq ?? {}) };
    const streamExternalSeq: Partial<Record<ReplayStreamType, number>> = { ...(prev?.streamExternalSeq ?? {}) };
    const evExtSeq = ev.type !== 'gap' ? (ev.externalSeq ?? ev.seq) : undefined;
    if (stream !== null) {
      streamSourceTs[stream] = Math.max(streamSourceTs[stream] ?? 0, ev.sourceTs);
      streamLastSeq[stream] = Math.max(streamLastSeq[stream] ?? 0, ev.seq);
      if (evExtSeq !== undefined) {
        streamExternalSeq[stream] = Math.max(streamExternalSeq[stream] ?? 0, evExtSeq);
      }
    }
    const lastExternalSeq = evExtSeq !== undefined
      ? Math.max(prev?.lastExternalSeq ?? 0, evExtSeq)
      : prev?.lastExternalSeq;
    map.set(key, {
      lastSourceTs: Math.max(prev?.lastSourceTs ?? 0, ev.sourceTs),
      lastRecvTs: Math.max(prev?.lastRecvTs ?? 0, ev.recvTs),
      lastSeq: Math.max(prev?.lastSeq ?? 0, ev.seq),
      streamSourceTs,
      streamLastSeq,
      streamExternalSeq,
      ...(lastExternalSeq !== undefined ? { lastExternalSeq } : {}),
    });
  }
  return map;
}

/** Deterministic SHA-256 fingerprint over normalized events + strategy + parameters for reproducibility checks. */
export function computeReplayInputHash(input: {
  datasetId: string;
  strategy: string;
  execution: unknown;
  strategyParams: unknown;
  events: readonly ReplayEvent[];
}): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    v: REPLAY_FORMAT_VERSION,
    datasetId: input.datasetId,
    strategy: input.strategy,
    execution: input.execution,
    strategyParams: input.strategyParams,
    count: input.events.length,
  }));
  for (const ev of input.events) {
    hash.update('\n');
    hash.update(JSON.stringify(ev));
  }
  return hash.digest('hex');
}

/** Checks whether a book top is strictly non-crossed (`bid < ask`). */
export function isValidBookTop(bid: string, ask: string): boolean {
  try {
    return cmp(bid, '0') > 0 && cmp(ask, '0') > 0 && cmp(bid, ask) < 0;
  } catch {
    return false;
  }
}

/** Checks whether L2 depth levels have strictly descending bids, strictly ascending asks, and an uncrossed top (`bids[0].price < asks[0].price`). */
export function isValidDepthBook(
  bids: readonly ReplayDepthLevel[],
  asks: readonly ReplayDepthLevel[],
): boolean {
  if (bids.length === 0 || asks.length === 0) return false;
  if (!isValidBookTop(bids[0]!.price, asks[0]!.price)) return false;
  try {
    for (let i = 1; i < bids.length; i++) {
      if (cmp(bids[i - 1]!.price, bids[i]!.price) <= 0) return false;
    }
    for (let i = 1; i < asks.length; i++) {
      if (cmp(asks[i - 1]!.price, asks[i]!.price) >= 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}
