// 摘自 project-aggregation 工作台 modules/monitor/server/perpetual-service.mjs（提交 c84ba27）第 21–169 行：报价合并
// （mergePerpetualQuote）、目录元数据（withMarketMetadata）与 SSE 增量帧（createPerpetualPatch / createPerpetualChangedPatch /
// createPerpetualDelta）。只放数据规则，本服务的采集器（src/monitor/perpetual.ts）与页面共用。与原文件不同的地方：
// - MAX_FUTURE_MS 与 withMarketMetadata 改为导出（原文件只在模块内用）；
// - perpetualPriceIdentity 原从 lib/perpetual-price-history.ts 导入（该文件另引入页面的读取节流），这里只抄这一行函数。

import { perpetualMetricsIdentity } from './perpetual-market-metrics.ts';
import { confirmedListing } from './perpetual-price-history.ts';

const priceIdentityCache = new WeakMap();
export function perpetualPriceIdentity(market) {
  const marketId = market.marketId ?? null;
  const multiplier = market.multiplier ?? 1;
  const contractUnit = market.contractUnit ?? null;
  const collateralCurrency = market.collateralCurrency ?? null;
  const cached = priceIdentityCache.get(market);
  if (
    cached !== undefined
    && cached.exchange === market.exchange
    && cached.symbol === market.symbol
    && cached.base === market.base
    && cached.quoteCurrency === market.quoteCurrency
    && cached.marketId === marketId
    && cached.multiplier === multiplier
    && cached.contractUnit === contractUnit
    && cached.collateralCurrency === collateralCurrency
  ) {
    return cached.value;
  }
  const value = JSON.stringify([market.exchange, market.symbol, market.base, market.quoteCurrency, marketId, multiplier, contractUnit, collateralCurrency]);
  priceIdentityCache.set(market, {
    exchange: market.exchange,
    symbol: market.symbol,
    base: market.base,
    quoteCurrency: market.quoteCurrency,
    marketId,
    multiplier,
    contractUnit,
    collateralCurrency,
    value,
  });
  return value;
}

export const PERPETUAL_STALE_MS = 30_000;
export const MAX_FUTURE_MS = 5_000;
const VALID_QUOTES = new Set(['USD', 'USDT', 'USDC', 'USD1', 'USDG']);
const fields = ['bid', 'ask', 'mark', 'equityIndex', 'last', 'fundingRate', 'fundingIntervalHours', 'nextFundingAt'];
const priceFields = new Set(['bid', 'ask', 'mark', 'equityIndex', 'last']);
const feeFields = ['takerFeeRate', 'takerFeeAt', 'takerFeeSource'];
// These directory fields distinguish contracts even when the price-history key is unchanged.
export const CONTRACT_METADATA_FIELDS = Object.freeze(['rawBase', 'settlementCurrency', 'counterCurrency', 'contractKind']);
const identityFields = ['assetClass', 'identitySource', 'identityVerified', ...CONTRACT_METADATA_FIELDS];
const catalogFields = new Set(['listedAt', 'delisting', 'delistingAt', 'reduceOnly', 'reduceOnlyAt', ...feeFields, ...identityFields]);
const equityFields = new Set(['bid', 'ask', 'mark', 'equityIndex']);
const FIELD_SPECS = fields.map(field => {
  const isPrice = priceFields.has(field);
  return {
    field,
    isPrice,
    isEquityField: equityFields.has(field),
    isBybitFunding: field === 'fundingRate' || field === 'fundingIntervalHours',
    stamp: isPrice ? `${field}At` : field === 'fundingRate' ? 'fundingAt' : `${field}UpdatedAt`,
  };
});
const OPTIONAL_STRING_META_FIELDS = ['displayBase', 'contractUnit', 'collateralCurrency'];
const streamValueFields = [...fields, 'base', 'quoteCurrency', 'multiplier', 'displayBase', 'contractUnit', 'collateralCurrency', 'historyIdentity', 'metricsIdentity', 'comparable', 'transport', ...catalogFields];
const streamTimeFields = ['bidAt', 'askAt', 'bidAskAt', 'markAt', 'equityIndexAt', 'lastAt', 'fundingAt', 'fundingVenueAt', 'fundingIntervalHoursUpdatedAt', 'nextFundingAtUpdatedAt', 'receivedAt', 'sourceTime'];
const equityUnitTimes = ['bidAt', 'askAt', 'bidAskAt', 'markAt', 'equityIndexAt'];
const equityUnitTimeSet = new Set(equityUnitTimes);
const streamTimeSpecs = streamTimeFields.map(field => ({
  field,
  valueField: field === 'fundingAt' || field === 'fundingVenueAt' ? 'fundingRate' : field.endsWith('UpdatedAt') ? field.slice(0, -9) : field.slice(0, -2),
  isBidAsk: field === 'bidAskAt',
  isEquityUnit: equityUnitTimeSet.has(field),
}));
const ranksAsEquity = quote => quote.base.startsWith('EQUITY:') && quote.comparable !== false;
const historyIdentities = new WeakMap(), metricIdentities = new WeakMap();
// Funding evidence survives local quote copies and stays out of serialized frames.
const fundingSources = Symbol('fundingSources');
export const fundingRateSourceAt = quote => quote?.[fundingSources]?.fundingRate ?? null;

/** Inclusive venue-clock interval in integer microseconds, at the precision actually supplied by the channel. */
export function equitySourceWindow(value, unit = 'ms') {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const n = Number(value), width = unit === 'us' ? 1 : unit === 's' ? 1_000_000 : 1_000;
  const from = n * width, through = from + width - 1;
  return n > 0 && Number.isSafeInteger(n) && Number.isSafeInteger(from) && Number.isSafeInteger(through) ? [from, through] : null;
}

function sameEquityEvidence(a, b) {
  if (a === b || (a == null && b == null)) return true;
  if (!a || !b || a.sequence !== b.sequence) return false;
  for (const field of equityFields) {
    const x = a[field], y = b[field];
    if (x !== y && (!x || !y || x.fromUs !== y.fromUs || x.throughUs !== y.throughUs || x.confirmedFromUs !== y.confirmedFromUs || x.row !== y.row || x.ambiguous !== y.ambiguous)) return false;
  }
  return true;
}

function sizeMateriallyChanged(oldVal, nextVal) {
  const a = oldVal ?? null, b = nextVal ?? null;
  if (a === b) return false;
  if (a === null || b === null) return true;
  return Math.abs(a - b) / Math.max(a, b) >= 0.15;
}

function diffPerpetualQuote(old, quote, freshnessMs) {
  const changes = {};
  let hasChanges = false;
  for (const field of streamValueFields) {
    if (old[field] !== quote[field]) {
      changes[field] = quote[field] ?? null;
      hasChanges = true;
    }
  }
  if (!sameEquityEvidence(old.equityEvidence, quote.equityEvidence)) {
    changes.equityEvidence = quote.equityEvidence ?? null;
    hasChanges = true;
  }
  // Eviction and replacement can land in one patch. An equal price on the new
  // contract must carry its own clock even inside the normal confirmation window.
  const includeTimes = Math.floor(quote.receivedAt / freshnessMs) > Math.floor(old.receivedAt / freshnessMs)
    || old.historyIdentity !== quote.historyIdentity || old.listedAt !== quote.listedAt
    || CONTRACT_METADATA_FIELDS.some(field => old[field] !== quote[field]);
  // Pace top-of-book size noise on SSE: push whenever price moves, 5s freshness ticks, presence flips, or size shifts >= 15%.
  for (const [sizeField, priceField] of [['bidSize', 'bid'], ['askSize', 'ask']]) {
    const oldVal = old[sizeField] ?? null, nextVal = quote[sizeField] ?? null;
    if (oldVal !== nextVal && (Object.hasOwn(changes, priceField) || includeTimes || sizeMateriallyChanged(oldVal, nextVal))) {
      changes[sizeField] = nextVal;
      hasChanges = true;
    }
  }
  const equity = ranksAsEquity(quote);
  // A price change includes its own original timestamp. Unchanged book/mark/rate
  // confirmations stay paced except when their timing is evidence in the equity unit check.
  for (const spec of streamTimeSpecs) {
    const field = spec.field;
    const changed = Object.hasOwn(changes, spec.valueField) || (spec.isBidAsk && (Object.hasOwn(changes, 'bid') || Object.hasOwn(changes, 'ask')));
    if ((includeTimes || changed || (equity && spec.isEquityUnit)) && old[field] !== quote[field]) {
      changes[field] = quote[field] ?? null;
      hasChanges = true;
    }
  }
  if (!hasChanges) return null;
  // Receipt time is transport metadata, never a substitute for field timestamps.
  changes.receivedAt = quote.receivedAt;
  if (old.sourceTime !== quote.sourceTime) changes.sourceTime = quote.sourceTime;
  return changes;
}

/** Only changed fields cross the wire. The retained baseline is exactly what readers received. */
export function createPerpetualPatch(snapshot, previous, freshnessMs = 5_000) {
  const patches = [], seen = new Set();
  for (const quote of snapshot.quotes) {
    const key = `${quote.exchange}:${quote.symbol}`, old = previous.get(key);
    seen.add(key);
    if (old === quote) continue;
    if (!old) { patches.push([key, quote]); previous.set(key, quote); continue; }
    const changes = diffPerpetualQuote(old, quote, freshnessMs);
    if (!changes) continue;
    patches.push([key, changes]); previous.set(key, { ...old, ...changes });
  }
  const removed = [];
  for (const key of previous.keys()) if (!seen.has(key)) { removed.push(key); previous.delete(key); }
  const metadata = { ...snapshot }; delete metadata.quotes;
  return { ...metadata, type: 'patch', patches, removed };
}

/** Visit only changed identities. Unchanged quote confirmations retain the same pacing. */
export function createPerpetualChangedPatch(metadata, quotes, previous, keys, freshnessMs = 5_000) {
  const patches = [], removed = [];
  const uniqueKeys = keys instanceof Set ? keys : new Set(keys);
  for (const key of uniqueKeys) {
    const quote = quotes.get(key);
    if (!quote) { if (previous.delete(key)) removed.push(key); continue; }
    const old = previous.get(key);
    if (old === quote) continue;
    if (!old) { patches.push([key, quote]); previous.set(key, quote); continue; }
    const changes = diffPerpetualQuote(old, quote, freshnessMs);
    if (!changes) continue;
    patches.push([key, changes]); previous.set(key, { ...old, ...changes });
  }
  const out = { ...metadata }; delete out.quotes;
  return { ...out, type: 'patch', patches, removed };
}

/** Shared incremental frame, preserving actual field times while pacing unchanged price confirmations. */
export function createPerpetualDelta(snapshot, previous, freshnessMs = 5_000) {
  const updates = [], seen = new Set();
  for (const quote of snapshot.quotes) {
    const key = `${quote.exchange}:${quote.symbol}`, old = previous.get(key);
    seen.add(key);
    if (!old || streamValueFields.some(field => old[field] !== quote[field]) || sizeMateriallyChanged(old.bidSize, quote.bidSize) || sizeMateriallyChanged(old.askSize, quote.askSize) || !sameEquityEvidence(old.equityEvidence, quote.equityEvidence) || Math.floor(quote.receivedAt / freshnessMs) > Math.floor(old.receivedAt / freshnessMs)
      || (ranksAsEquity(quote) && equityUnitTimes.some(field => old[field] !== quote[field]))) {
      updates.push(quote); previous.set(key, quote);
    }
  }
  const removed = [];
  for (const key of previous.keys()) if (!seen.has(key)) { removed.push(key); previous.delete(key); }
  const metadata = { ...snapshot }; delete metadata.quotes;
  return { ...metadata, type: 'delta', updates, removed };
}

/** Lossless IPC quote diff: preserves every defined field and timestamp change with 0ms drift (L049). */
export function diffIpcPerpetualQuote(prev, next) {
  if (!prev) {
    const full = {};
    for (const k in next) {
      const v = next[k];
      if (v !== undefined) full[k] = v;
    }
    return { set: full, unset: null, hasChanges: true };
  }
  if (prev === next) return { set: null, unset: null, hasChanges: false };
  let set = null;
  let unset = null;
  for (const k in next) {
    const nv = next[k];
    if (nv === undefined) continue;
    const pv = prev[k];
    const same = k === 'equityEvidence' ? pv !== undefined && sameEquityEvidence(pv, nv) : Object.is(pv, nv);
    if (!same) {
      if (set === null) set = {};
      set[k] = nv;
    }
  }
  for (const k in prev) {
    if (prev[k] !== undefined && next[k] === undefined) {
      if (unset === null) unset = [];
      unset.push(k);
    }
  }
  return { set, unset, hasChanges: set !== null || unset !== null };
}

/** Reconstruct a full PerpetualQuote from the previous hydrated quote and a lossless IPC patch. */
export function applyIpcPerpetualQuote(prev, set, unset) {
  if (!prev) {
    const out = set ? { ...set } : {};
    if (unset) for (let i = 0; i < unset.length; i++) delete out[unset[i]];
    return out;
  }
  if (!set && (!unset || unset.length === 0)) return prev;
  const out = set ? { ...prev, ...set } : { ...prev };
  if (unset) for (let i = 0; i < unset.length; i++) delete out[unset[i]];
  return out;
}

function emptyQuote(update, multiplier, now, sourceTime) {
  return {
    exchange: update.exchange, symbol: update.symbol, base: update.base, quoteCurrency: update.quoteCurrency,
    multiplier,
    bid: null, ask: null, mark: null, last: null, fundingRate: null, fundingIntervalHours: null, nextFundingAt: null,
    receivedAt: now, sourceTime, transport: 'ws',
  };
}

/** A directory change carries accepted funding for the same contract across an observation boundary. */
export function carryBybitFunding(published, pending) {
  const evidence = pending[fundingSources];
  if (!evidence) return published;
  const base = published ?? {
    ...emptyQuote(pending, pending.multiplier ?? 1, pending.receivedAt, null),
    displayBase: pending.displayBase, contractUnit: pending.contractUnit, comparable: pending.comparable,
  };
  return { ...base, [fundingSources]: evidence,
    fundingRate: pending.fundingRate, fundingAt: pending.fundingAt, fundingVenueAt: pending.fundingVenueAt,
    fundingIntervalHours: pending.fundingIntervalHours, fundingIntervalHoursUpdatedAt: pending.fundingIntervalHoursUpdatedAt,
    nextFundingAt: pending.nextFundingAt, nextFundingAtUpdatedAt: pending.nextFundingAtUpdatedAt,
  };
}

function mergeBybitFunding(quote, ensureWritable, update, catalogHours, source, time, stamp) {
  const previous = quote[fundingSources];
  const hours = update.fundingIntervalHours, rate = update.fundingRate;
  const tickerTime = previous?.bybitTickerIntervalAt;
  const reportsTicker = Number.isFinite(hours) && hours > 0;
  const takesTicker = reportsTicker && (tickerTime === undefined || (source !== null && source > tickerTime));
  // Keep the accepted period and rate pairing when a conflicting period lacks a newer venue time.
  if (reportsTicker && !takesTicker && hours !== quote.fundingIntervalHours) return false;
  const validRate = rate === null || Number.isFinite(rate);
  const rateTime = previous?.fundingRate ?? quote.fundingAt ?? -Infinity;
  const takesRate = validRate && time > rateTime && time >= (tickerTime ?? -Infinity);
  // A co-reported ticker period can pair with the last accepted rate at the
  // same venue time. Replaying the rate alone supplies no new pairing evidence.
  const confirmsTicker = takesTicker || (reportsTicker && source !== null && source === tickerTime);
  const confirmsRate = confirmsTicker && source !== null && source === previous?.fundingRate
    && rate !== null && rate === previous?.bybitRate;
  const restoresRate = confirmsRate && quote.fundingRate === null;
  if (!takesTicker && !takesRate && !restoresRate) return false;

  const target = ensureWritable();
  const evidence = target[fundingSources] = { ...previous };
  if (takesTicker) {
    if (target.fundingIntervalHours !== hours && !takesRate && !confirmsRate) target.fundingRate = null;
    target.fundingIntervalHours = hours;
    target.fundingIntervalHoursUpdatedAt = stamp;
    evidence.bybitTickerIntervalAt = time;
  } else if (tickerTime === undefined && takesRate && rate !== null && Number.isFinite(catalogHours)
    && catalogHours > 0 && target.fundingIntervalHours !== catalogHours) {
    target.fundingIntervalHours = catalogHours;
    target.fundingIntervalHoursUpdatedAt = stamp;
  }
  if (takesRate) {
    target.fundingAt = stamp;
    evidence.fundingRate = source;
    evidence.bybitRate = rate;
  }
  if (takesRate || restoresRate) target.fundingRate = rate;
  return true;
}

/** Merge sparse ticker messages without letting funding updates refresh old prices. */
export function mergePerpetualQuote(previous, update, now = Date.now(), catalogHours) {
  if (!update || typeof update.exchange !== 'string' || typeof update.symbol !== 'string' || typeof update.base !== 'string' || !VALID_QUOTES.has(update.quoteCurrency)) return previous;
  const sourceTime = Number.isFinite(update.sourceTime) ? update.sourceTime : null;
  if (sourceTime !== null && sourceTime > now + MAX_FUTURE_MS) return previous;
  const time = sourceTime === null ? now : Math.min(now, sourceTime);
  const fundingSource = Number.isSafeInteger(sourceTime) && sourceTime > 0 ? sourceTime : null;
  const fundingTime = fundingSource ?? now;
  const fundingStamp = Math.min(now, fundingTime);
  const multiplier = Number.isFinite(update.multiplier) && update.multiplier > 0 ? update.multiplier : 1;
  const identityChanged = previous && (previous.base !== update.base || previous.quoteCurrency !== update.quoteCurrency || (previous.multiplier ?? 1) !== multiplier || (typeof update.contractUnit === 'string' && previous.contractUnit !== update.contractUnit));
  const baseQuote = previous && !identityChanged ? previous : null;
  let next = baseQuote ?? emptyQuote(update, multiplier, now, sourceTime);
  const ensureWritable = () => {
    if (next === baseQuote) next = { ...baseQuote };
    return next;
  };
  const bybit = update.exchange === 'bybit', previousFunding = next[fundingSources];
  let changed = bybit && mergeBybitFunding(next, ensureWritable, update, catalogHours, fundingSource, fundingTime, fundingStamp), rateUpdated = false;
  const equity = ranksAsEquity(update);
  const raw = update.equitySourceUs;
  const range = equity && Array.isArray(raw) && raw.length === 2 && raw[0] > 0 && raw[1] >= raw[0] && raw.every(Number.isSafeInteger)
    && Math.floor(raw[0] / 1_000) === sourceTime ? raw : null;
  const previousEvidence = next.equityEvidence, row = (previousEvidence?.sequence ?? 0) + 1;
  function record(field, evidence) {
    const target = ensureWritable();
    if (target.equityEvidence === previousEvidence) target.equityEvidence = { ...previousEvidence, sequence: row };
    target.equityEvidence[field] = evidence;
    changed = true;
  }
  for (let i = 0; i < FIELD_SPECS.length; i++) {
    const spec = FIELD_SPECS[i];
    const field = spec.field;
    if (!Object.hasOwn(update, field)) continue;
    if (bybit && spec.isBybitFunding) continue;
    const value = update[field], price = spec.isPrice;
    if (value !== null && (!Number.isFinite(value) || (price && value <= 0) || (field === 'fundingIntervalHours' && value <= 0))) continue;
    const stamp = spec.stamp;
    const scheduleSource = field === 'nextFundingAt' && Number.isSafeInteger(update.nextFundingAtUpdatedAt) && update.nextFundingAtUpdatedAt > 0
      ? update.nextFundingAtUpdatedAt : null;
    if (!price) {
      const observed = scheduleSource ?? fundingTime;
      if (observed > now + MAX_FUTURE_MS || observed < (previousFunding?.[field] ?? next[stamp] ?? -Infinity)) continue;
      if (field === 'fundingRate') {
        // A delayed rate cannot revive a value from before the current interval.
        if (fundingTime < (previousFunding?.fundingIntervalHours ?? next.fundingIntervalHoursUpdatedAt ?? -Infinity)) continue;
        if (fundingSource !== null && fundingSource === previousFunding?.fundingRate && value === next.fundingRate) {
          rateUpdated = true;
          continue;
        }
      }
      const target = ensureWritable();
      if (target[fundingSources] === previousFunding) target[fundingSources] = { ...previousFunding };
      target[fundingSources][field] = scheduleSource ?? fundingSource;
    } else if (equity && spec.isEquityField) {
      const old = previousEvidence?.[field];
      if (range && old && range[1] < old.fromUs) continue;
      if (range && old && range[0] <= old.throughUs) {
        // Overlapping observations cannot order different values or attach replayed values to the new row.
        // Their bounds strengthen the watermark for later packets, never the confirmed lower bound used by the ranking.
        const fromUs = Math.max(old.fromUs, range[0]), throughUs = Math.max(old.throughUs, range[1]);
        const ambiguous = old.ambiguous || next[field] !== value;
        if (ambiguous !== old.ambiguous || fromUs !== old.fromUs || throughUs !== old.throughUs) {
          record(field, { ...old, fromUs, throughUs, row: ambiguous ? 0 : old.row, ambiguous });
        }
        continue;
      }
      // Without a venue clock, retain the watermark across snapshots. Only a strictly newer interval can restore proof.
      if (Number.isFinite(next[stamp]) && time < next[stamp]) continue;
      record(field, { fromUs: range?.[0] ?? old?.fromUs ?? 0, throughUs: range?.[1] ?? old?.throughUs ?? 0, confirmedFromUs: range?.[0] ?? 0,
        row: range ? row : 0, ambiguous: !range && (old?.ambiguous ?? false) });
    } else if (Number.isFinite(next[stamp]) && time < next[stamp]) continue;
    const prevValue = next[field];
    const target = ensureWritable();
    if (field === 'fundingIntervalHours' && target[field] !== null && value !== target[field] && !rateUpdated) target.fundingRate = null;
    target[field] = value; target[stamp] = price ? time : scheduleSource === null ? fundingStamp : Math.min(now, scheduleSource); changed = true;
    if (field === 'bid' || field === 'ask') {
      const sizeField = field === 'bid' ? 'bidSize' : 'askSize';
      if (value === null) target[sizeField] = null;
      else if (Object.hasOwn(update, sizeField)) {
        const rawSz = update[sizeField];
        target[sizeField] = typeof rawSz === 'number' && Number.isFinite(rawSz) && rawSz > 0 ? rawSz : null;
      } else if (prevValue !== value) {
        // Never pair a newly changed best price with a stale size from a previous level.
        target[sizeField] = null;
      }
    }
    if (field === 'fundingRate') rateUpdated = true;
  }
  for (const [priceField, sizeField, stampField] of [['bid', 'bidSize', 'bidAt'], ['ask', 'askSize', 'askAt']]) {
    if (Object.hasOwn(update, priceField) || !Object.hasOwn(update, sizeField)) continue;
    if (next[priceField] === null) continue;
    if (Number.isFinite(next[stampField]) && time < next[stampField]) continue;
    const rawSz = update[sizeField];
    const sz = typeof rawSz === 'number' && Number.isFinite(rawSz) && rawSz > 0 ? rawSz : null;
    if ((next[sizeField] ?? null) !== sz) {
      const target = ensureWritable();
      target[sizeField] = sz;
      changed = true;
    }
  }
  if (!changed) return previous;
  const out = ensureWritable();
  // Preserve the accepted venue time only when capped at receipt. Prices and settlement-only updates
  // cannot overwrite the source clock of the rate that is still in the quote.
  const rateSource = fundingRateSourceAt(out);
  if (out.fundingRate !== null && rateSource > out.fundingAt) out.fundingVenueAt = rateSource;
  else if (out.fundingVenueAt !== undefined) delete out.fundingVenueAt;
  for (let i = 0; i < OPTIONAL_STRING_META_FIELDS.length; i++) {
    const field = OPTIONAL_STRING_META_FIELDS[i];
    if (typeof update[field] === 'string') out[field] = update[field];
  }
  if (typeof update.comparable === 'boolean') out.comparable = update.comparable;
  out.bidAskAt = Number.isFinite(out.bidAt) && Number.isFinite(out.askAt) ? Math.min(out.bidAt, out.askAt) : undefined;
  out.receivedAt = now;
  out.sourceTime = sourceTime;
  out.transport = update.transport === 'rest' ? 'rest' : 'ws';
  return out;
}

export function withMarketMetadata(quote, market, observedAt = quote.receivedAt) {
  // Directory classification is display metadata, not a new price confirmation or
  // permission to compare contracts. Old subscription contexts cannot override it.
  let classified = quote;
  // A complete Bybit directory can withdraw or replace an estimate. A new
  // estimate takes effect only when another rate is accepted.
  if (quote.exchange === 'bybit' && quote[fundingSources]?.bybitTickerIntervalAt === undefined
    && market?.fundingIntervalHours !== undefined && quote.fundingIntervalHours !== null
    && quote.fundingIntervalHours !== market.fundingIntervalHours) classified = { ...quote, fundingIntervalHours: null };
  // History must match the current directory's complete contract identity,
  // without copying collateral/channel metadata into comparison eligibility.
  let historyIdentity = null;
  if (market && market.exchange === quote.exchange && market.symbol === quote.symbol
    && market.base === quote.base && market.quoteCurrency === quote.quoteCurrency
    && (market.multiplier ?? 1) === (quote.multiplier ?? 1)
    && (market.contractUnit ?? null) === (quote.contractUnit ?? null)) {
    historyIdentity = historyIdentities.get(market);
    if (!historyIdentity) { historyIdentity = perpetualPriceIdentity(market); historyIdentities.set(market, historyIdentity); }
  }
  if (historyIdentity !== quote.historyIdentity) {
    if (classified === quote) classified = { ...quote };
    classified.historyIdentity = historyIdentity;
  }
  // Only the matching directory can attest settlement (e.g. HL quotes INIT in
  // USDT but settles in USDC). A sparse ticker cannot supply or renew this evidence.
  for (const field of identityFields) {
    const candidate = historyIdentity ? market[field] : undefined;
    const valid = field === 'identityVerified' ? typeof candidate === 'boolean'
      : field === 'contractKind' ? candidate === 'linear' || candidate === 'quanto'
      : typeof candidate === 'string' && candidate.trim().length > 0;
    const value = valid ? candidate : quote[field] === undefined ? undefined : null;
    if (value === quote[field]) continue;
    if (classified === quote) classified = { ...quote };
    classified[field] = value;
  }
  // Contract size and product metadata affect amount filters but not the
  // durable price-history key. Propagate a directory-only change via SSE too.
  let metricsIdentity = null;
  if (historyIdentity) {
    metricsIdentity = metricIdentities.get(market);
    if (!metricsIdentity) { metricsIdentity = perpetualMetricsIdentity(market); metricIdentities.set(market, metricsIdentity); }
  }
  if (metricsIdentity !== quote.metricsIdentity) {
    if (classified === quote) classified = { ...quote };
    classified.metricsIdentity = metricsIdentity;
  }
  // Keep the optional listing generation separate from the durable eight-field
  // identity shared by depth, positions and historical readers.
  const listedAt = historyIdentity && market.listedAt != null ? confirmedListing(market.listedAt, observedAt) ?? undefined : undefined;
  if (listedAt !== quote.listedAt) {
    if (classified === quote) classified = { ...quote };
    classified.listedAt = listedAt;
  }
  quote = classified;
  const delisting = market?.delisting === true;
  const delistingAt = delisting && Number.isSafeInteger(market.delistingAt) && market.delistingAt > 0 && market.delistingAt <= 8.64e15 ? market.delistingAt : null;
  const hasReduceOnly = market?.reduceOnly !== undefined || market?.reduceOnlyAt !== undefined || quote.reduceOnly !== undefined || quote.reduceOnlyAt !== undefined;
  const reduceOnlyAt = hasReduceOnly && Number.isSafeInteger(market?.reduceOnlyAt) && market.reduceOnlyAt > 0 && market.reduceOnlyAt <= 8.64e15 ? market.reduceOnlyAt : null;
  const reduceOnly = hasReduceOnly ? (market?.reduceOnly === true || (reduceOnlyAt !== null && reduceOnlyAt <= observedAt)) : undefined;
  const sameLifecycle = quote.delisting === delisting && quote.delistingAt === delistingAt
    && (!hasReduceOnly || (quote.reduceOnly === reduceOnly && (quote.reduceOnlyAt ?? null) === reduceOnlyAt));
  const lifecyclePatch = hasReduceOnly ? { delisting, delistingAt, reduceOnly, reduceOnlyAt } : { delisting, delistingAt };
  // Fee metadata has its own age. It must propagate without a new ticker and
  // never confirm an old book. The normal per-tick path allocates nothing.
  if (market?.takerFeeRate === undefined && market?.takerFeeAt === undefined && market?.takerFeeSource === undefined
    && quote.takerFeeRate === undefined && quote.takerFeeAt === undefined && quote.takerFeeSource === undefined) return sameLifecycle ? quote : { ...quote, ...lifecyclePatch };
  const takerFeeRate = Number.isFinite(market?.takerFeeRate) && market.takerFeeRate >= 0 && market.takerFeeRate <= 0.1 ? market.takerFeeRate : null;
  const takerFeeAt = takerFeeRate !== null && Number.isSafeInteger(market?.takerFeeAt) && market.takerFeeAt > 0 && market.takerFeeAt <= 8.64e15 ? market.takerFeeAt : null;
  const takerFeeSource = typeof market?.takerFeeSource === 'string' ? market.takerFeeSource : null;
  return sameLifecycle && quote.takerFeeRate === takerFeeRate && quote.takerFeeAt === takerFeeAt && quote.takerFeeSource === takerFeeSource
    ? quote : { ...quote, ...lifecyclePatch, takerFeeRate, takerFeeAt, takerFeeSource };
}
