import { isRecord } from '../live/http.ts';
import Decimal from '../vendor/decimal.mjs';
import { isVenue, parseSymbolInfo } from './pair.ts';
import { ACCOUNT_FEE_TTL, type AccountFees, type FeeSample, type PairConfig, type Venue } from './types.ts';

type Rates = Record<FeeSample['role'], string | undefined>;
export type FeeSchedule = Map<Venue, { standard: Rates; special: Map<string, Rates | null> }>;

function bps(value: unknown) {
  if (typeof value !== 'string' || !/^-?\d{1,5}(?:\.\d{1,18})?$/.test(value)) return;
  const rate = new Decimal(value);
  if (rate.abs().lte(1)) return rate.times(10000).toFixed();
}

// Gate 返回小数费率。只保留合约及其对应的交易所，冲突行不按先后次序猜测。
export function parseAccountFees(data: unknown): FeeSchedule {
  const schedule: FeeSchedule = new Map();
  if (!Array.isArray(data)) return schedule;
  const seen = new Set<Venue>();
  for (const row of data) {
    if (!isRecord(row) || !isVenue(row.exchange_type)) continue;
    const venue = row.exchange_type;
    if (seen.has(venue)) {
      schedule.delete(venue);
      continue;
    }
    seen.add(venue);
    if (row.special_fee_list !== undefined && !Array.isArray(row.special_fee_list)) continue;
    const special = new Map<string, Rates | null>();
    for (const item of row.special_fee_list ?? []) {
      if (!isRecord(item)) continue;
      const info = parseSymbolInfo(item.symbol);
      if (info?.venue !== venue) continue;
      special.set(info.symbol, special.has(info.symbol) ? null : {
        maker: bps(item.maker_fee_rate), taker: bps(item.taker_fee_rate), rpi: bps(item.rpi_fee_rate),
      });
    }
    schedule.set(venue, { special, standard: {
      maker: bps(row.future_maker_fee), taker: bps(row.future_taker_fee), rpi: bps(row.future_rpi_maker_fee),
    } });
  }
  return schedule;
}

function project(schedule: FeeSchedule, pair: PairConfig) {
  const entries: AccountFees['entries'] = [];
  for (const { symbol, venue } of [pair.legA, pair.legB]) {
    const row = schedule.get(venue);
    if (!row || parseSymbolInfo(symbol)?.venue !== venue) continue;
    const special = row.special.get(symbol);
    if (special === null) continue;
    for (const role of ['maker', 'taker', 'rpi'] as const) {
      const value = special?.[role] ?? row.standard[role];
      if (value !== undefined) entries.push({ symbol, role, bps: value,
        source: special?.[role] !== undefined ? 'special' : 'default' });
    }
  }
  return entries;
}

type Cache = {
  uid: string; bindingVersion: string; retryAt: number; loading: boolean;
  snapshot?: { at: number; schedule: FeeSchedule };
};
const COOLDOWN = 60_000;

// 同一账户的组合与会话共用一次查询。换绑时直接丢弃旧对象，迟到回包无法写入新代次。
export function createAccountFeeCache(now: () => number) {
  let current: Cache | undefined;
  async function refresh(cache: Cache, at: number, load: () => Promise<FeeSchedule | undefined>) {
    cache.loading = true;
    try {
      const schedule = await load();
      cache.snapshot = schedule?.size ? { at, schedule } : undefined;
    } catch {
      cache.snapshot = undefined;
    } finally {
      cache.retryAt = now() + COOLDOWN;
      cache.loading = false;
    }
  }
  return {
    clear() { current = undefined; },
    invalidate(uid: string, bindingVersion: string) {
      if (current?.uid !== uid || current.bindingVersion !== bindingVersion) return;
      // 账户读取失败时撤销缓存和在途结果，保留独立冷却，避免反复断连放大请求。
      const retryAt = current.loading ? now() + COOLDOWN : current.retryAt;
      current = { uid, bindingVersion, retryAt, loading: false };
    },
    view(uid: string, bindingVersion: string, pair: PairConfig, load: () => Promise<FeeSchedule | undefined>): AccountFees | undefined {
      if (!current || uid !== current.uid || bindingVersion !== current.bindingVersion) {
        current = { uid, bindingVersion, retryAt: 0, loading: false };
      }
      const at = now();
      if (current.snapshot && (at < current.snapshot.at || at - current.snapshot.at >= ACCOUNT_FEE_TTL)) {
        current.snapshot = undefined;
      }
      const { snapshot } = current;
      // 按发起时刻计龄，预留一次轮询窗口。状态请求不等待费率，即使请求中也不能延用过期值。
      if (!current.loading && at >= current.retryAt && (!snapshot || at - snapshot.at >= ACCOUNT_FEE_TTL - 30_000)) {
        void refresh(current, at, load);
      }
      if (!snapshot) return;
      const entries = project(snapshot.schedule, pair);
      if (entries.length) return { at: snapshot.at, bindingVersion, entries };
    },
  };
}
