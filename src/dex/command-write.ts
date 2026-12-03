/** Runs the original synchronous DEX write and records its receipt in the same commit. */
export interface DexCommandWrite {
  readonly requestId: string;
  (write: () => void, reference: string, result?: unknown): void;
}

export const dexCommandKey = (id: string) => `dexCommand:v1:${id.toLowerCase()}`;

export function writeDexChange(commit: DexCommandWrite | undefined, reference: string, write: () => void, result?: unknown): void {
  if (commit) commit(write, reference, result);
  else write();
}
