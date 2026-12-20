// Robinhood Chain 公开账户流水。市场与账户编号来自同一份 RH /account，不跨网络推断。
import { setTimeout as delay } from 'node:timers/promises';
import { isObj, parseDecimalNum, type JsonObj } from '../types.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import type { SyncCursorRecord, VenueAccountSnapshotRow, VenueFillRow, VenueFundingRow } from './types.ts';

const PAGE_SIZE = 100;
const OVERLAP_MS = 600_000;
export const RH_HISTORY = ['trades', 'positionFunding'] as const;
type Kind = typeof RH_HISTORY[number];

export interface RhMarket {
  account: number;
  market: number;
  snapshot: VenueAccountSnapshotRow;
}

export function rhStreamKey(snapshot: VenueAccountSnapshotRow, kind: Kind): string {
  return `rh-lighter:${kind}:${snapshot.symbol}:${addressHash(snapshot.snapshotKey)}`;
}

function decimal(raw: unknown): number | null {
  if (typeof raw === 'string' && !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  return parseDecimalNum(raw);
}

// 仅用于已校验的正数。统一小数格式供账本核对，字符串不经浮点数舍入。
function fillDecimal(raw: unknown): string {
  const [mantissa = '', exponent] = String(raw).split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  if (exponent !== undefined) {
    // JSON 数值转成字符串时，极小或极大值可能使用科学计数法。
    const digits = whole + fraction;
    const point = whole.length + Number(exponent);
    return point <= 0 ? '0.' + '0'.repeat(-point) + digits : digits.padEnd(point, '0');
  }
  const integer = whole.replace(/^0+(?=\d)/, '');
  const tail = fraction.replace(/0+$/, '');
  return tail ? integer + '.' + tail : integer;
}

function id(raw: unknown): string {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  if (typeof raw === 'string' && /^\d{1,32}$/.test(raw)) return raw;
  throw new Error('invalid_id');
}

function timestamp(raw: unknown): number {
  const value = Number(id(raw));
  const ms = value < 1e11 ? value * 1000 : value;
  if (!Number.isSafeInteger(ms) || ms < 1e12 || ms > 1e13) throw new Error('invalid_timestamp');
  return ms;
}

function trade(raw: JsonObj, target: RhMarket, key: string, tsMs: number): VenueFillRow {
  const { account, snapshot: { symbol, accountRef, walletHash } } = target;
  const buy = id(raw.bid_account_id) === String(account);
  const sell = id(raw.ask_account_id) === String(account);
  const qty = decimal(raw.size), price = decimal(raw.price);
  if (buy === sell || typeof raw.is_maker_ask !== 'boolean' || !qty || qty < 0 || !price || price < 0) {
    throw new Error('invalid_trade');
  }
  const role = sell === raw.is_maker_ask ? 'maker' : 'taker';
  const pnl = buy ? raw.bid_account_pnl : raw.ask_account_pnl;
  const before = decimal(raw[`${role}_position_size_before`]);
  // 开仓、同向加仓会省略 pnl。没有本侧前仓证明，或确在减仓时，缺值不可作零。
  const opens = before !== null && (buy ? before >= 0 : before <= 0);
  const realizedPnlUsd = pnl === undefined && opens ? 0 : decimal(pnl);
  // RH 费率为 tick（100 tick = 1 bp），零值省略。仅使用本账户一侧。
  const tick = (field: string) => raw[field] === undefined ? 0 : decimal(raw[field]);
  const fee = tick(`${role}_fee`), extra = tick(`integrator_${role}_fee`);
  const amount = raw.usd_amount === undefined ? price * qty : decimal(raw.usd_amount);
  const feeUsd = fee !== null && extra !== null && Number.isSafeInteger(fee) && Number.isSafeInteger(extra)
    && amount !== null && amount > 0 && Number.isFinite(amount)
    ? amount * ((fee + extra) / 1_000_000) : null;
  return {
    fillKey: `${key}:${id(raw.trade_id_str ?? raw.trade_id)}`,
    strategy: 'ant-arb', venue: 'rh-lighter', accountRef, walletHash, symbol,
    side: buy ? 'buy' : 'sell', qty: fillDecimal(raw.size), price: fillDecimal(raw.price),
    realizedPnlUsd, feeUsd, feeAsset: 'USDG', orderId: null, txHash: null,
    sourceKind: 'fill', tsMs, credentialRev: null,
  };
}

function funding(raw: JsonObj, target: RhMarket, key: string, tsMs: number): VenueFundingRow {
  const { symbol, walletHash, accountRef } = target.snapshot;
  const amountUsd = decimal(raw.change);
  if (amountUsd === null || (raw.account_index !== undefined && id(raw.account_index) !== String(target.account))) {
    throw new Error('invalid_funding');
  }
  return {
    fundingKey: `${key}:${id(raw.funding_id)}`,
    strategy: 'ant-arb', venue: 'rh-lighter', accountRef, walletHash, symbol,
    asset: 'USDG', amountUsd, tsMs, credentialRev: null,
  };
}

export class LighterRateLimit extends Error {}

interface HistoryOptions {
  store: ExternalArbStore;
  lookbackStartMs: number;
  budget: { remaining: number };
  spacingMs?: number;
  now: () => number;
  signal?: AbortSignal;
  read: (kind: Kind, params: URLSearchParams) => Promise<JsonObj>;
}

export async function syncRhMarket(target: RhMarket, opts: HistoryOptions): Promise<void> {
  const { account, market, snapshot } = target;
  const { store, lookbackStartMs, now, signal, budget } = opts;
  if (signal?.aborted) return;
  // 同一合约先登记两条流水的目标。首个请求触发冷却时，另一条仍可在自动重试时按原窗口回补。
  const queuedAt = now();
  const kinds = RH_HISTORY.map(kind => {
    const streamKey = rhStreamKey(snapshot, kind);
    const prev = store.getCursor(streamKey);
    const resume = store.historyResume(streamKey);
    // 空页令牌只保存尚未开始的回看目标，避免下次自动同步把手动 365 天缩回 180 天。
    const requested = Math.min(lookbackStartMs, resume?.fromMs ?? lookbackStartMs);
    const expanding = prev?.lastSuccessAt == null || requested < (prev.coveredFromMs ?? 0);
    const queueBackfill = () => store.saveHistoryResume(streamKey, {
      fromMs: requested, untilMs: queuedAt, frontier: 0, page: '',
    });
    const needsTarget = expanding && (!resume || requested < resume.fromMs);
    const pending: SyncCursorRecord = {
      streamKey, venue: 'rh-lighter', strategy: 'ant-arb',
      walletHash: snapshot.walletHash, accountRef: snapshot.accountRef,
      cursorMs: prev?.cursorMs ?? 0, coveredFromMs: prev?.coveredFromMs ?? 0, cursorBlock: 0,
      lastAttemptAt: prev?.lastAttemptAt ?? 0, lastSuccessAt: prev?.lastSuccessAt ?? null,
      truncated: expanding, status: 'partial', cooldownUntil: 0, recordCount: prev?.recordCount ?? 0,
      errorSummary: expanding ? '等待回补' : '本轮尚未读取增量，保留上次同步结果',
    };
    // 未轮到的旧流保留上次覆盖、数量及排队顺序，不能用旧水位证明本轮增量完整。
    if (!prev || prev.status === 'ok' || (needsTarget && prev.status === 'partial')) store.upsertCursor(pending);
    if (needsTarget) queueBackfill();
    return { kind, streamKey, prev, resume, requested, expanding, queueBackfill, pending };
  }).sort((a, b) => a.pending.lastAttemptAt - b.pending.lastAttemptAt);
  if (kinds.some(k => (k.prev?.cooldownUntil ?? 0) > queuedAt)) return;
  for (const { kind, streamKey, prev, resume, requested, expanding, queueBackfill, pending } of kinds) {
    if (signal?.aborted || budget.remaining <= 0) return;
    const end = now();
    const state: SyncCursorRecord = {
      ...pending, lastAttemptAt: end, recordCount: 0, truncated: false, errorSummary: '流水尚未核完',
    };
    // 中断、限流或预算耗尽不能使尚未读完的历史变成下次增量同步的起点。
    store.upsertCursor(state);
    // 只有分页闭合才更新覆盖范围。临时读取失败仍可复用上次完整的水位。
    const incremental = prev && !expanding
      && prev.cursorMs <= end && prev.cursorMs > 0;
    const start = incremental ? Math.max(0, prev.cursorMs - OVERLAP_MS) : requested;
    const params = new URLSearchParams({ account_index: String(account), limit: String(PAGE_SIZE) });
    if (kind === 'trades') {
      params.set('market_id', String(market));
      params.set('sort_by', 'timestamp');
      params.set('sort_dir', 'desc');
    } else {
      params.set('market_ids', String(market));
    }
    const scan = async (lower: number, upper: number, continuation = false): Promise<number | null> => {
      const cursors = new Set<string>();
      const boundary = new Set<string>(continuation ? resume?.boundaryKeys : []);
      const seen = new Set(boundary);
      let oldest = Infinity;
      params.delete('cursor');
      if (continuation && resume) {
        params.set('cursor', resume.page);
        cursors.add(resume.page);
        oldest = resume.frontier;
      }
      while (budget.remaining > 0) {
        budget.remaining--;
        if (opts.spacingMs !== 0) await delay(opts.spacingMs ?? 250, undefined, { signal });
        const payload = await opts.read(kind, params);
        if (signal?.aborted) return null;
        const rows = kind === 'trades' ? payload.trades : payload.position_fundings;
        if (payload.code !== 200 || !Array.isArray(rows) || rows.length > PAGE_SIZE) throw new Error('invalid_history');
        const fills: VenueFillRow[] = [], fundings: VenueFundingRow[] = [];
        const countBefore = seen.size;
        for (const raw of rows) {
          if (!isObj(raw) || id(raw.market_id) !== String(market)
              || (raw.market_symbol !== undefined && raw.market_symbol !== snapshot.symbol)
              || (raw.symbol !== undefined && raw.symbol !== snapshot.symbol)
              || (raw.market_kind !== undefined && raw.market_kind !== 'perps' && raw.market_kind !== 'perp')) {
            throw new Error('wrong_market');
          }
          const at = timestamp(raw.timestamp);
          if (at > oldest) throw new Error('invalid_order');
          if (at < oldest) boundary.clear();
          oldest = at;
          if (kind === 'trades') {
            const row = trade(raw, target, streamKey, at);
            if (at < lower || at > upper) continue;
            // seen 仅判断翻页进度，同号记录交给账本逐条核对，避免静默跳过冲突金额。
            fills.push(row);
            seen.add(row.fillKey);
            boundary.add(row.fillKey);
          } else {
            const row = funding(raw, target, streamKey, at);
            if (at < lower || at > upper) continue;
            fundings.push(row);
            seen.add(row.fundingKey);
            boundary.add(row.fundingKey);
          }
        }
        store.upsertVenueFills(fills);
        store.upsertVenueFunding(fundings);
        state.recordCount += seen.size - countBefore;
        const next = payload.next_cursor;
        const terminal = next === undefined || next === null || next === '';
        if (oldest < lower || (terminal && rows.length < PAGE_SIZE && (!cursors.size || seen.size > countBefore))) {
          return oldest < lower ? lower : 0;
        }
        if (typeof next !== 'string' || !next || next.length > 1024 || cursors.has(next) || seen.size === countBefore) {
          state.truncated = true;
          state.errorSummary = terminal && rows.length === PAGE_SIZE
            ? '满页但缺少下一页标记，暂无法确认历史终点'
            : '分页未前进或游标异常，暂无法确认历史终点';
          store.saveHistoryResume(streamKey, null);
          return null;
        }
        cursors.add(next);
        params.set('cursor', next);
        // 先保存本页证据，再记下一页。新一轮会把这次同步期间的新增记录单独补齐。
        store.saveHistoryResume(streamKey, {
          fromMs: lower, untilMs: upper, frontier: oldest, page: next, boundaryKeys: [...boundary],
        });
      }
      state.truncated = true;
      state.errorSummary = '本轮页数已用完，下轮继续回补';
      return null;
    };
    try {
      let covered = prev?.coveredFromMs ?? 0;
      let complete = true;
      let headStart = start;
      if (resume?.page && resume.untilMs <= end && resume.fromMs <= start) {
        const prefix = await scan(resume.fromMs, resume.untilMs, true);
        complete = prefix !== null;
        if (prefix !== null) {
          covered = prev?.lastSuccessAt != null ? Math.min(covered, prefix) : prefix;
          headStart = Math.max(0, resume.untilMs - OVERLAP_MS);
          state.coveredFromMs = covered;
          state.cursorMs = resume.untilMs;
          state.lastSuccessAt = now();
          store.upsertCursor(state);
          store.saveHistoryResume(streamKey, null);
        }
      }
      if (complete) {
        const head = await scan(headStart, end);
        if (head !== null) {
          state.cursorMs = end;
          state.coveredFromMs = state.lastSuccessAt !== null ? Math.min(covered, head) : head;
          state.lastSuccessAt = now();
          state.status = 'ok';
          state.truncated = false;
          state.errorSummary = null;
          store.saveHistoryResume(streamKey, null);
        }
      }
    } catch (error) {
      if (signal?.aborted) return;
      const limited = error instanceof LighterRateLimit;
      // 服务端可能已经使旧令牌失效，不在相同令牌上无限重试。
      if (!limited && resume?.page && store.historyResume(streamKey)?.page === resume.page) {
        store.saveHistoryResume(streamKey, null);
      }
      state.status = limited ? 'rate_limited' : 'error';
      state.cooldownUntil = limited ? now() + 60_000 : 0;
      state.errorSummary = limited ? '触发限流，60 秒后可重试' : '流水读取失败或账户、合约、分页数据无效';
    }
    if (signal?.aborted) return;
    if (state.status !== 'ok' && expanding && !store.historyResume(streamKey)) queueBackfill();
    store.upsertCursor(state);
    if (state.status === 'rate_limited') return;
  }
}
