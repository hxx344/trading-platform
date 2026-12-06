export function releaseNodePins(head: string, options?: {
  cwd?: string; fetcher?: typeof fetch; api?: string; repo?: string; token?: string;
}): Promise<string[]>;
