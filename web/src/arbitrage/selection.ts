import { createContext, useContext, useLayoutEffect } from 'react';
import type { PairConfig } from '../../../src/crossex/types.ts';
import type { NativePair } from '../../../src/native-contracts.ts';

export type Channel = 'native-spread' | 'crossex';
export type Selection = (
  | { channel: 'native-spread'; pair: NativePair }
  | { channel: 'crossex'; pair: PairConfig }
) & { quantity?: string };

export type DeskStatus = { selection: Selection | null; busy: boolean };
export const DeskSelection = createContext<(value: DeskStatus | null) => void>(() => {});

/** Busy can outlast the selected quote. Do not expose any ticket or command. */
export function useDeskSelection(value: Selection | null, busy = false) {
  const publish = useContext(DeskSelection);
  const key = JSON.stringify(value);
  useLayoutEffect(() => {
    publish({ selection: value, busy });
    return () => publish(null);
  }, [publish, key, busy]);
}
