import { createContext, useCallback, useContext, useLayoutEffect } from 'react';
import { readAccessDenied } from '../live-resource.ts';
import type { NativeForm } from './native-spread-form.ts';

/** One in-memory ticket per open native tab. Never retain a preview or a request here. */
export interface NativeTab {
  draft: { form: NativeForm; scope: string } | null;
  // A shortcut can have the same URL as a fresh import, even after the user edited both legs.
  resumeHref: string | null;
}

export const NativeTabContext = createContext<NativeTab | null>(null);

/** Discard before an account write. Its response can be lost when leaving the form. */
export function useDiscardNativeDraft() {
  const tab = useContext(NativeTabContext);
  return useCallback(() => { if (tab) tab.draft = null; }, [tab]);
}

/** The other subscribers to /api/native-spread/state can observe a denial while the ticket is unmounted. */
export function useDiscardNativeDraftOnDenial(error: Error | null) {
  const discard = useDiscardNativeDraft();
  useLayoutEffect(() => { if (readAccessDenied(error)) discard(); }, [error, discard]);
}
