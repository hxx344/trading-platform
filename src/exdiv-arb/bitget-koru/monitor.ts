import { tradable } from './economics.ts';
import { createHash } from 'node:crypto';
import { ALL_SYMBOLS, type BitgetKoruConfig as Config, type BitgetKoruMarketView as Market,
  type BitgetKoruEngineOptions, type BitgetKoruRiskView } from './types.ts';
import { parseUtc8TimestampMs } from './pricing.ts';
import type { BitgetKoruStore } from './store.ts';
import type { VenueEvent, Statement } from './desk-model.ts';

const sources = {
  bitget: 'https://www.bitget.com/trade-info/corporate-action',
  binance: 'https://www.binance.com/en/support/faq/detail/7ced719b5e9a4859a1864c2fe657309f',
  okx: 'https://www.okx.com/zh-hans/help/corporate-actions-handling-mechanism',
};
export function tradingEvents(market: Market, now: number, cfg: Config): VenueEvent[] {
  return market.legs.filter(l => ALL_SYMBOLS.includes(l.symbol)).map(l => {
    const stale = !!l.error || !l.effectiveBookAt || now - l.effectiveBookAt >= cfg.maxBookAgeMs;
    const state = stale ? '行情过期' : l.tradingState || '交易状态待核';
    const normal = tradable(l.venue, state);
    return { venue: l.venue, at: l.effectiveBookAt ?? 0,
      text: l.symbol + ' · ' + state + ' · ' + (l.fundingIntervalHours ? l.fundingIntervalHours + 'h' : '周期待核'),
      url: sources[l.venue], warning: !normal };
  });
}

export function dispatchAlerts(store: BitgetKoruStore, opts: BitgetKoruEngineOptions, cfg: Config, market: Market,
  risk: BitgetKoruRiskView, events: VenueEvent[], statement: Statement | null, now: number) {
  const snapshot = parseUtc8TimestampMs(cfg.dividendTerms.snapshotTimeUtc8);
  if (!snapshot || (!opts.notifyOnce && !opts.notify)) return;
  const send = (key: string, text: string, fault = true, repeat = 0) => {
    const id = 'bg-koru-' + createHash('sha256').update([snapshot, cfg.dividendTerms.termsRevision, key].join('/')).digest('hex').slice(0, 32);
    const category = fault ? 'exdiv-arb-fault' : 'exdiv-arb-progress';
    try {
      if (store.wasAlertSentRecently(id, repeat || 90 * 86_400_000, now)) return true;
      const body = '【Bitget 四腿 · ' + cfg.dividendTerms.snapshotTimeUtc8 + '】' + text;
      if (opts.notifyOnce) {
        // 通知队列返回 false 表示已入队去重，抛错时才需要重试。
        opts.notifyOnce(id + (repeat ? '-' + Math.floor(now / repeat) : ''), category, body);
      } else opts.notify?.(category, body);
      store.markAlertSent(id, now);
      return true;
    } catch { /* 交接失败不标记成功，下一轮重试 */ }
  };
  const left = snapshot - now;
  if (left > 0 && left <= 3_600_000) {
    const phase = left <= 300_000 ? 5 : 60;
    send('snapshot-' + phase, '距离快照不足 ' + phase + ' 分钟，请确认入队、配平、只减窗口及停牌状态', false);
  }
  if (risk.reduceOnlyWindowActive) send('reduce', '已进入只减窗口');
  if (market.fundingTrap.active) send('funding-' + cfg.counterVenue, market.fundingTrap.reason ?? '资金费偏高', true, 30 * 60_000);
  if (risk.lagGuardStatus !== 'ok' && risk.bitgetKoruNotionalUsd > 0) {
    send('lag-' + risk.lagGuardStatus, risk.lagGuardReason ?? 'Bitget 缓冲不足', true, 15 * 60_000);
  }
  if (risk.tolerableCounterDivergencePct !== null && risk.tolerableCounterDivergencePct <= cfg.warnCounterDivergencePct) {
    send('ct-' + cfg.counterVenue, '对手所偏离缓冲低于告警线', true, 15 * 60_000);
  }
  if (left < -86_400_000 || left > 32 * 86_400_000) return;
  const notices = events.filter(e => e.warning && !e.text.includes('状态待核'));
  if (notices.length) {
    const body = notices.map(e => e.venue + ' ' + e.text).join(' / ').slice(0, 500);
    send('events-' + body, body);
  }
  for (const e of events.filter(e => ['binance','okx','bitget'].includes(e.venue))) {
    const key = 'monitor:' + e.venue + ':' + e.text.split(' ')[0];
    const prior = store.getMeta(key);
    if (prior && prior !== e.text && !send(key + e.text, e.venue + ' 交易状态或周期变更 ' + prior + ' → ' + e.text)) continue;
    if (prior !== e.text) store.setMeta(key, e.text);
  }
  if (left <= 0 && statement?.received != null) {
    send('paid-' + statement.received, '账户现金股息流水合计 ' + statement.received + ' USDT，' + statement.note, false);
  } else if (left < -600_000 && statement?.qty) send('due', '派息到账尚待核对，请检查现金股息流水');
}
