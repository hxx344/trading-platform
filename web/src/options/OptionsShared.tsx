import { useId, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { parseOptionSymbolMeta } from './options-form.ts';
import type { GreekName, OptionType, Side } from './options-types.ts';

export const OPTIONS_STATE_PATH = '/api/options/state';
export const OPTIONS_READ_TIMEOUT_MS = 10_000;
export const WRITE_TIMEOUT_MS = 30_000;
export type OptionsTab = 'desk' | 'positions' | 'orders' | 'performance' | 'rfq' | 'iv' | 'ai';

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function EvidenceReview({ kind, id, link }: { kind: 'hedge' | 'rfq'; id: string; link: string }) {
  const requests = useRef(new RequestIds()), active = useRef(false);
  const [waiting, setWaiting] = useState(false), [message, setMessage] = useState('');
  const review = async () => {
    if (active.current) return;
    active.current = true;
    setWaiting(true);
    setMessage('');
    try {
      const result = await requests.current.run(kind, JSON.stringify([id, link]), requestId =>
        api<{ message: string }>('/api/options/review', { body: { kind, id, link, requestId }, timeoutMs: 90_000 }));
      setMessage(result.message);
    } catch (error) { setMessage(`复核未确认，请刷新查看原单。\n${errorText(error)}`); }
    finally { active.current = false; setWaiting(false); }
  };
  return <div>
    <button type="button" className="button ghost" disabled={waiting} onClick={() => void review()}>
      {waiting ? '正在核对…' : kind === 'hedge' ? '复核永续原单' : '复核询价成交'}
    </button>
    <small className="muted"> 只读核对，不发单、不撤单</small>
    {message && <p className="execution-caveat" role="status">{message}</p>}
  </div>;
}
export const fixed = (value: number, digits: number): string => `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;

export const GREEK_TEXT: Record<GreekName, (value: number) => string> = {
  delta: value => fixed(value, 4),
  gamma: value => value !== 0 && Math.abs(value) < 0.001 ? `${value > 0 ? '+' : ''}${value.toExponential(2)}` : fixed(value, 6),
  vega: value => fixed(value, 2),
  theta: value => fixed(value, 2),
};

const usNumberFormats = new Map<number, Intl.NumberFormat>();
export const formatUs = (value: number, digits = 0): string => {
  let fmt = usNumberFormats.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    usNumberFormats.set(digits, fmt);
  }
  return fmt.format(value);
};

export const number = (value: number | null | undefined, digits = 2): string =>
  value === null || value === undefined || !Number.isFinite(value) ? '--' : formatUs(value, digits);

export const marginLabel = (value: string | null | undefined): string =>
  ({ REGULAR_MARGIN: '常规保证金', PORTFOLIO_MARGIN: '组合保证金', ISOLATED_MARGIN: '逐仓保证金' } as Record<string, string>)[value ?? ''] ?? value ?? 'UTA';

/** A bar whose length is set by an SVG attribute: the page's CSP allows no style attributes. */
export function Bar({ ratio, className }: { ratio: number | null; className: string }) {
  const width = ratio === null ? 0 : Math.max(0, Math.min(1, ratio)) * 100;
  return <span className={className} aria-hidden="true"><svg viewBox="0 0 100 1" preserveAspectRatio="none"><rect width={width} height="1" /></svg></span>;
}

export function Panel({ className, title, detail, right, children, label }: { className: string; title: ReactNode; detail?: ReactNode; right?: ReactNode; children: ReactNode; label?: string }) {
  const id = useId();
  return <section className={`panel ${className}`} aria-labelledby={label ? undefined : id} aria-label={label}>
    <div className="panel-h"><h2 id={id}>{title}</h2>{detail}{right !== undefined ? <div className="right">{right}</div> : null}</div>
    {children}
  </section>;
}

export interface CustomLegDraft {
  key: string;
  symbol: string;
  side: Side;
  qty: string;
  expiry: number | null;
  strike: number | null;
  optionType: OptionType;
}

let customLegSeq = 0;
export const nextCustomLegKey = () => `leg-${++customLegSeq}`;

export function matchesCustomSelection(leg: CustomLegDraft): boolean {
  const meta = parseOptionSymbolMeta(leg.symbol);
  return meta !== null && leg.expiry !== null && meta.expiryMs === leg.expiry
    && meta.optionType === leg.optionType && meta.strike === leg.strike;
}

export function draftFromSymbol(symbol: string, side: Side, qty: string, expiryOverride?: number | null): CustomLegDraft {
  const clean = symbol.trim().toUpperCase();
  const meta = parseOptionSymbolMeta(clean);
  return {
    key: nextCustomLegKey(),
    symbol: clean,
    side,
    qty,
    expiry: expiryOverride ?? meta?.expiryMs ?? null,
    strike: meta?.strike ?? null,
    optionType: meta?.optionType ?? 'Put',
  };
}
