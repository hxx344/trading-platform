import { useEffect, useRef, useState } from 'react';
import type {
  ExDivEvent, ExDivEventRowView, ExDivMode, ExDivPosition, ExDivPreview, ExDivRebalancePreview,
} from '../../../src/exdiv-arb/types.ts';
import { startCoarseClock } from '../use-live-resource.ts';
import { type EventDraft, formatBp, formatCutoffUtc8 } from './exdiv-arb-form.ts';

/** 仅在子工作区处于前台激活态时运行粗粒度本地时钟，切入隐藏保活态时零定时器消耗。 */
export function useActiveCoarseNow(intervalMs: number, active = true, syncAt?: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const prevSync = useRef(syncAt);
  useEffect(() => {
    if (prevSync.current === syncAt) return;
    prevSync.current = syncAt;
    if (syncAt !== undefined && syncAt !== null) setNow(Date.now());
  }, [syncAt]);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    return startCoarseClock(intervalMs, setNow);
  }, [active, intervalMs]);
  return now;
}

export type LocalExDivPreview = ExDivPreview & {
  localExpiresAt: number;
  positionRevision?: number;
  settingsRevision?: number;
};
export type LocalRebalancePreview = ExDivRebalancePreview & {
  localExpiresAt: number;
  settingsRevision: number;
  configRevision: number;
  positionRevision: number;
};

export type ExDivBanner = { tone: 'info' | 'success' | 'warning' | 'error'; text: string };

export function dividendLabel(event: ExDivEvent): string {
  if (event.path === 'A' && !event.leg1.dividendUsd) return '本期分红待核';
  if (event.path !== 'C') {
    return `每股 $${event.leg1.dividendUsd}` + (event.leg2.dividendUsd ? ` / $${event.leg2.dividendUsd}` : '');
  }
  const reference = event.capitalGainHighUsd !== undefined
    ? `11/10 资本利得估算 $${event.leg1.dividendUsd}–${event.capitalGainHighUsd.toFixed(2)}，不含普通股息`
    : event.leg2.symbol === 'URNMUSDT' && event.exDate === '2026-12-17' && event.leg1.dividendUsd === 0
      ? '10/31 发行方估算 $0' : `每股参考 $${event.leg1.dividendUsd}`;
  return event.binanceDividendUsd === undefined ? reference : `币安公告已录 $${event.binanceDividendUsd}/股 · ${reference}`;
}

export function DividendWindow({ row }: { row: ExDivEventRowView }) {
  const w = row.pricing.binanceWindow;
  if (!w) return null;
  const time = (ms: number) => formatCutoffUtc8(ms).slice(11, 16);
  const deadline = time(w.entryDeadline) + ':' + String(new Date(w.entryDeadline).getUTCSeconds()).padStart(2, '0');
  return (
    <span className="muted">
      {time(w.hourlyFrom)}–{time(w.settlement)} 每小时<br />
      {deadline} 停止新开<br />
      {time(w.reduceOnlyFrom)}–{time(w.settlement + 60_000)} 只减仓
    </span>
  );
}

export function yieldLabel({ event, pricing }: ExDivEventRowView): string {
  if (pricing.warnings.includes('quote_missing') || pricing.warnings.includes('quote_stale')
    || pricing.warnings.includes('funding_interval_unknown')) return '—';
  if (event.path === 'A' && !event.leg1.dividendUsd) return '待公告';
  const low = formatBp(pricing.netYieldLeg1Bp);
  const high = pricing.netYieldHighBp === undefined ? '' : ` 至 ${formatBp(pricing.netYieldHighBp)}`;
  return event.path === 'C' && event.binanceDividendUsd === undefined ? `情景 ${low}${high}` : low;
}

export function modeLabel(mode: ExDivMode): string {
  return mode === 'live' ? '实盘' : mode === 'shadow' ? 'Shadow 模拟盘' : '仅监控';
}

export function positionStatusLabel(status: ExDivPosition['status']): string {
  if (status === 'open') return '持仓中';
  if (status === 'closing') return '平仓中';
  if (status === 'attention') return '待人工核对';
  return '已平仓';
}

export function jobStatusLabel(status: string): string {
  if (status === 'completed') return '已完成';
  if (status === 'attention') return '需人工核对';
  if (status === 'failed') return '未成交/失败';
  if (status === 'running') return '执行中';
  return '排队中';
}

export function eventToDraft(evt: ExDivEvent): EventDraft {
  return {
    confirmed: evt.crossTerms?.confirmed ?? false,
    bybitExempt: evt.crossTerms?.bybitExempt ?? false,
    gateS: String(evt.crossTerms?.gateS ?? ''),
    gateT: String(evt.crossTerms?.gateT ?? ''),
    id: evt.id,
    path: evt.path,
    name: evt.name,
    issuer: evt.issuer,
    exDate: evt.exDate,
    leg1Symbol: evt.leg1.symbol,
    leg1DividendUsd: String(evt.leg1.dividendUsd),
    binanceDividendUsd: evt.binanceDividendUsd === undefined ? '' : String(evt.binanceDividendUsd),
    leg2Symbol: evt.leg2.symbol,
    leg2OpenSide: evt.leg2.openSide,
    leg2DividendUsd: String(evt.leg2.dividendUsd),
    hedgeRatio: String(evt.leg2.notionalRatio),
    notes: evt.notes,
    enabled: evt.enabled,
  };
}
