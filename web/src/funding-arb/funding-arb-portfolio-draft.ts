import type { NativePair } from '../../../src/native-contracts.ts';
import { nativeSpreadHref, type NativeForm } from '../native-spread/native-spread-form.ts';

export interface FundingDraft {
  href: string;
  form: NativeForm & { mode: 'auto'; sizingMode: 'fixed'; funding: NonNullable<NativeForm['funding']> };
}

// This page transition carries no account or order identifiers. Keep it out of the URL and storage.
let pending: { draft: FundingDraft; until: number } | null = null;
export function stageFundingDraft(draft: FundingDraft) {
  pending = { draft, until: Date.now() + 30_000 };
}

// React can call lazy initializers twice. Only release the hand-off after the page commits.
export function peekFundingDraft(pair: NativePair | null): FundingDraft | null {
  if (!pending || !pair || pending.until <= Date.now()) return null;
  const { draft } = pending;
  return draft.href === nativeSpreadHref(pair) && draft.href === nativeSpreadHref(draft.form) ? draft : null;
}

export function releaseFundingDraft() {
  pending = null;
}
