import { createContext, useContext, type ReactNode } from 'react';
import type { CrossExVM } from '../crossex/use-crossex.ts';

// Mount the read-only panel under QuoteSource to share its validated order books and read fence.
export const DeskOverlay = createContext<ReactNode>(null);
type CrossSnapshot = Pick<CrossExVM, 'state' | 'activeKey' | 'activePair' | 'resource' | 'switching'
  | 'stale' | 'now' | 'routine' | 'busy' | 'mainBlocked' | 'marketOnly'>;
export const ActiveCross = createContext<CrossSnapshot | null>(null);
export function useActiveCross() {
  return useContext(ActiveCross);
}
