import type { RunContext } from '../executor-module.ts';
import { distance, marginRisk, type MarginNumbers, type RiskLevel } from '../dual-leg/margin-risk.ts';
import type { NativeAccountPortfolioView } from '../dual-leg/native-portfolio.ts';
import type { MarginSnapshot } from '../crossex/types.ts';
import { VENUE_NAMES } from '../contracts.ts';

type Category = 'native-margin' | 'crossex-margin';
type Alarm = { measured?: boolean; level: RiskLevel; sent: number; seen: number; invalidSince?: number; stale?: boolean; title: string };
type Leg = { symbol: string; marginMode?: 'cross' | 'isolated' | null; markPrice?: string | null; liquidationPrice?: string | null; side: 'long' | 'short' };
type Source = {
  native(): { identity: string; account: NativeAccountPortfolioView }[];
  cross?: { riskBinding(): string | null; marginSnapshot(version: string): Promise<MarginSnapshot | null> };
  send(text: string, category: Category): void;
  now?: () => number;
};
const reminder = 30 * 60_000;
const safe = (s: string) => s.replace(/[^A-Za-z0-9._*/:-]/g, '').slice(0, 64);

// An unavailable observation never clears a risk latch. Recovery must use a newer
// snapshot of that same account. Changes to credentials retire the old scope silently.
export function createDeskRisk({ native, cross, send, now = Date.now }: Source) {
  const states = new Map<string, Alarm>();
  const publish = (category: Category, text: string) => {
    try { send(text, category); return true; } catch { return false; }
  };
  function record(category: Category, key: string, title: string, at: number | null, level: RiskLevel | null,
    recovered = false, detail = '') {
    const time = now();
    let item = states.get(key);
    if (!item) {
      item = { level: 'normal', sent: 0, seen: 0, title };
      states.set(key, item);
    }
    const tell = (label: string, body: string) => publish(category, '【' + label + '】' + title + ' · ' + body);
    if (at === null || at <= 0 || at > time || time - at > 45_000 || at < item.seen || level === null) {
      item.invalidSince ??= time;
      if (time - item.invalidSince >= 45_000 && !item.stale) {
        item.stale = tell('风险数据失效', '读数缺失或过期，请核查账户。原有风险保留。');
      }
      return;
    }
    if (at <= item.seen || (item.invalidSince !== undefined && at < item.invalidSince)) return;
    if (item.stale && !tell('风险数据恢复', detail)) return;
    item.stale = false;
    delete item.invalidSince;
    if (level === 'normal' && item.level !== 'normal' && !recovered) { item.seen = at; return; }
    if (level !== item.level || (level !== 'normal' && time - item.sent >= reminder)) {
      if (!tell(level === 'danger' ? '持仓高危' : level === 'warn' ? '持仓预警' : '持仓风险恢复', detail)) return;
      item.level = level;
      item.sent = time;
    }
    item.seen = at;
  }
  function margin(category: Category, id: string, title: string, at: number | null, value: MarginNumbers | null) {
    const m = value && marginRisk(value);
    const valid = m && (m.im !== null || m.mm !== null);
    record(category, id + '/balance', title + ' · 账户权益', at, valid ? 'normal' : null, !!valid, m?.text);
    if (!valid || at === null || at > now() || now() - at > 45_000) return;
    // Do not require unsupported measures, but do not let a missing reading clear an earlier alarm.
    for (const [name, label, v, warn, high, clear] of [
      ['im', '初始保证金', m?.im, 70, 85, 65], ['mm', '维持保证金', m?.mm, 55, 75, 50],
    ] as const) {
      const key = id + '/' + name;
      // Once actual IM is seen, a balance-derived estimate cannot replace it.
      if (name === 'im' && m.estimated && states.get(key)?.measured) {
        record(category, key, title + ' · 实报初始保证金', at, null);
        continue;
      }
      if (v == null && !states.has(key)) continue;
      record(category, key, title + ' · ' + label, at, v == null ? null : v >= high ? 'danger' : v >= warn ? 'warn' : 'normal',
        v != null && v <= clear, m?.text);
      if (name === 'im' && !m.estimated && v != null) states.get(key)!.measured = true;
    }
  }
  function positions(category: Category, id: string, title: string, at: number | null, legs: Leg[] | null) {
    const valid = legs && at !== null && at > 0 && at <= now() && now() - at <= 45_000;
    record(category, id + '/positions', title + ' · 持仓', at, valid ? 'normal' : null, !!valid, '持仓快照已更新');
    if (!valid) return;
    const prefix = id + '/leg/';
    const present = new Set<string>();
    for (const leg of legs) {
      const key = prefix + JSON.stringify([leg.symbol, leg.side, leg.marginMode ?? null]);
      present.add(key);
      const d = distance(leg.markPrice, leg.liquidationPrice, leg.side);
      if (d === null && !states.has(key)) continue; // not disclosed by every venue
      const name = title + ' · ' + safe(leg.symbol) + (leg.side === 'short' ? ' 空腿' : ' 多腿') +
        (leg.marginMode === 'isolated' ? ' · 逐仓' : leg.marginMode === 'cross' ? ' · 全仓' : '');
      record(category, key, name, at, d === null ? null : d <= 5 ? 'danger' : d <= 10 ? 'warn' : 'normal',
        d !== null && d >= 12, d === null ? '' : '距强平参考价 ' + d.toFixed(2) + '% · 标记价 ' + leg.markPrice + ' · 强平参考价 ' + leg.liquidationPrice);
    }
    for (const [key, item] of states) {
      if (!key.startsWith(prefix) || present.has(key) || at! <= item.seen) continue;
      // A missing margin mode is not evidence of a closed position. A previously
      // unspecified mode can only clear if all current candidates are verifiably safe.
      const [symbol, side, mode] = JSON.parse(key.slice(prefix.length)) as [string, Leg['side'], Leg['marginMode']];
      const possible = legs.filter(p => p.symbol === symbol && p.side === side && (mode == null || p.marginMode == null));
      if (possible.length && (mode != null || !possible.every(p => (distance(p.markPrice, p.liquidationPrice, p.side) ?? -Infinity) >= 12))) {
        record(category, key, item.title, at, null);
        continue;
      }
      record(category, key, item.title, at, 'normal', true, possible.length
        ? '同向仓位强平距离均已恢复' : '最新完整快照中已无该模式的同向仓位');
      if (item.level === 'normal' && !item.stale) states.delete(key);
    }
  }
  function inspectNative() {
    const accounts = native();
    const ids = new Set<string>();
    for (const { identity, account: { venue, accountId, balance, positions: pos } } of accounts) {
      const id = 'n/' + JSON.stringify([venue, identity]);
      ids.add(id);
      const title = '原生跨所 · ' + VENUE_NAMES[venue] + ' ' + safe(accountId);
      margin('native-margin', id, title, balance.error ? null : balance.receivedAt, balance.data);
      positions('native-margin', id, title, pos.error ? null : pos.receivedAt,
        pos.data?.map(p => ({ ...p, symbol: p.venueSymbol ?? p.symbol })) ?? null);
    }
    for (const k of states.keys()) if (k.startsWith('n/') && ![...ids].some(id => k.startsWith(id + '/'))) states.delete(k);
  }
  async function inspectCross(stopped: () => boolean = () => false) {
    const binding = cross?.riskBinding();
    const id = 'c/' + binding;
    for (const k of states.keys()) if (k.startsWith('c/') && !k.startsWith(id + '/')) states.delete(k);
    if (!binding || !cross) return;
    const value = await cross.marginSnapshot(binding).catch(() => null);
    if (stopped() || binding !== cross.riskBinding()) return;
    const at = value?.at ?? null;
    margin('crossex-margin', id, 'CrossEx 全户', at, value && { ...value, maintMargin: value.maintenanceMargin,
      initialRate: value.initialMarginRate, maintenanceRate: value.maintenanceMarginRate, currency: 'USD' });
    positions('crossex-margin', id, 'CrossEx', at, value?.positions ? Object.entries(value.positions).map(([symbol, p]) => ({
      symbol, markPrice: p.markPrice, liquidationPrice: p.liqPrice, side: p.qty.startsWith('-') ? 'short' : 'long',
    })) : null);
  }
  let stopping = false;
  async function run(ctx: RunContext) {
    const stopped = () => stopping || ctx.stopped();
    while (!stopped()) {
      try {
        inspectNative();
        record('native-margin', 'native-feed', '原生跨所 · 账户读取', now(), 'normal', true, '已可读取');
      } catch { record('native-margin', 'native-feed', '原生跨所 · 账户读取', null, null); }
      try { await inspectCross(stopped); } catch { /* next iteration retries independently */ }
      if (!stopped()) await ctx.pause(15_000);
    }
  }
  return { run, inspectNative, inspectCross, stop() { stopping = true; } };
}
