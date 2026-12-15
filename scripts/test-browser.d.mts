export function orderBrowserFiles(files: readonly string[], durations?: Record<string, number>): string[];
export function shardBrowserFiles(files: readonly string[], durations: Record<string, number>, index: number, total: number, concurrency?: number): string[];
