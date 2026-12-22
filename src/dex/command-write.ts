/** Runs the original synchronous DEX write and records its receipt in the same commit. */
export interface DexCommandWrite {
  readonly requestId: string;
  (write: () => void, reference: string, result?: unknown): void;
}

// 降级时旧版会按 v1 前缀删除超龄回执，新编号须物理隔离。
export const isLegacyDexCommandId = (id: string) => id.startsWith('dex-v1-');
const storageVersion = (id: string) => isLegacyDexCommandId(id) ? 'v1' : 'v2';
export const dexCommandKey = (id: string) => `dexCommand:${storageVersion(id)}:${id}`;
export const dexReductionKey = (id: string) => `dexCommandReduction:${storageVersion(id)}:${id}`;

export function writeDexChange(commit: DexCommandWrite | undefined, reference: string, write: () => void, result?: unknown): void {
  if (commit) commit(write, reference, result);
  else write();
}
