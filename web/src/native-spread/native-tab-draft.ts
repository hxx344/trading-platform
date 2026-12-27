import { createContext } from 'react';
import type { NativeForm } from './native-spread-form.ts';

/** One in-memory ticket per open native tab. Never retain a preview or a request here. */
export interface NativeTab {
  draft: { form: NativeForm; scope: string } | null;
  // A shortcut can have the same URL as a fresh import, even after the user edited both legs.
  resumeHref: string | null;
}

export const NativeTabContext = createContext<NativeTab | null>(null);
