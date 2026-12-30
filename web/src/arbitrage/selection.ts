import { createContext, useContext, useLayoutEffect } from 'react';
import type { PairConfig } from '../../../src/crossex/types.ts';
import type { NativePair } from '../../../src/native-contracts.ts';

export type Channel = 'native-spread' | 'crossex';
export type Selection = (
  | { channel: 'native-spread'; pair: NativePair }
  | { channel: 'crossex'; pair: PairConfig }
) & { quantity?: string };

export const DeskSelection = createContext<(value: Selection | null) => void>(() => {});

/** Publish only the visible legs and optional base quantity. Never expose a ticket or a command. */
export function useDeskSelection(value: Selection | null) {
  const publish = useContext(DeskSelection);
  const key = JSON.stringify(value);
  useLayoutEffect(() => {
    publish(value);
    return () => publish(null);
  }, [publish, key]);
}
