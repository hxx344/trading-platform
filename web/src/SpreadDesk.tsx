import { VenueMark } from './crossex/VenueMark.tsx';
import './spread-desk.css';

export function SpreadMark() {
  return <svg className="spread-mark" aria-hidden="true" width="26" height="24" viewBox="0 0 26 24"
    fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 6h5l12 12h5m-4-4 4 4-4 4" />
    <path d="M2 18h5L19 6h5m-4-4 4 4-4 4" />
  </svg>;
}

const initials: Record<string, string> = { bybit: 'By', bitget: 'Bg', kraken: 'Kr', lighter: 'L', 'rh-lighter': 'RH',
  hyperliquid: 'H', aster: 'A', entropy: 'E', variational: 'V' };

export function SpreadVenue({ venue, name }: { venue: string; name: string }) {
  const key = venue.toUpperCase();
  return <span className="spread-venue" data-exchange={venue} aria-hidden="true">
    {key === 'BINANCE' || key === 'GATE' || key === 'OKX'
      ? <VenueMark venue={key} /> : initials[venue] ?? name.slice(0, 2)}
  </span>;
}

export function focusSpreadSection(id: string) {
  const target = document.getElementById(id);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
