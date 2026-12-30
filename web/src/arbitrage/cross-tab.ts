import { createContext } from 'react';
import type { PairConfig } from '../../../src/crossex/types.ts';
import type { Draft } from '../crossex/crossex-form.ts';

/** Volatile, confined to the open workspace tab. No approvals, previews or request identifiers. */
export function createCrossTab() {
  return {
    resumeHref: null as string | null,
    transferHref: null as string | null,
    lastHref: null as string | null,
    lastPair: undefined as PairConfig | undefined,
    focus: undefined as PairConfig | undefined,
    scope: '',
    inputs: new Map<string, Draft>(),
    clear() {
      this.lastPair = this.focus = undefined;
      this.scope = '';
      this.resumeHref = this.transferHref = this.lastHref = null;
      this.inputs.clear();
    },
  };
}
/** Captured once per route, consumed even if the subsequent directory read fails. */
export const RestoreCrossInputs = createContext(false);
export const CrossTabContext = createContext<ReturnType<typeof createCrossTab> | null>(null);
