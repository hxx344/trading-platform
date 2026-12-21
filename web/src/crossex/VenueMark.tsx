import type { Venue } from '../../../src/crossex/types.ts';

export function VenueMark({ venue }: { venue: Venue }) {
  if (venue === 'GATE') return <svg className="cx-mark cx-gate" viewBox="0 0 28 28" aria-hidden="true">
    <path d="M14 1a13 13 0 1 0 13 13H14v6.5a6.5 6.5 0 1 1 0-13h13V1Z" />
    <path className="cx-gate-center" d="M14 7.5h6.5V14H14z" />
  </svg>;
  if (venue === 'BINANCE') return <svg className="cx-mark cx-binance" viewBox="0 0 30 30" aria-hidden="true">
    <path d="m15 0 9.2 9.2-3.45 3.45L15 6.9l-5.75 5.75L5.8 9.2Zm0 30-9.2-9.2 3.45-3.45L15 23.1l5.75-5.75 3.45 3.45ZM0 15l3.45-3.45L6.9 15l-3.45 3.45zm23.1 0 3.45-3.45L30 15l-3.45 3.45zM11 15l4-4 4 4-4 4z" />
  </svg>;
  if (venue === 'OKX') return <svg className="cx-mark" viewBox="0 0 30 30" aria-hidden="true">
    <path d="M0 0h10v10H0zM20 0h10v10H20zM10 10h10v10H10zM0 20h10v10H0zM20 20h10v10H20z" />
  </svg>;
  return <span className="cx-mark cx-initial" aria-hidden="true">{venue[0]}</span>;
}
