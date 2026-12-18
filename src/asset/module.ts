import type { ExecutorModule, RunContext } from '../executor-module.ts';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { assetHttp, type AssetHttpViews } from './http.ts';
import { AssetConflict } from './sync-lock.ts';

/**
 * Background sync (docs/asset.md A-3): well inside the overview's 2-hour staleness line and well above the store's 30 s
 * throttle, so the ledger stays current without the asset page open; the page's own 60 s loop shares the throttle.
 */
export const ASSET_AUTO_SYNC_MS = 5 * 60_000;
const ASSET_AUTO_SYNC_FIRST_MS = 30_000;
const ASSET_AUTO_SYNC_MAX_MS = 30 * 60_000;

export async function runAssetAutoSync(
  asset: Pick<AssetHttpViews, 'sync'>,
  context: Pick<RunContext, 'stopped' | 'pause'>,
  log: (line: string) => void,
  intervalMs = ASSET_AUTO_SYNC_MS,
  firstDelayMs = ASSET_AUTO_SYNC_FIRST_MS,
  signal?: AbortSignal,
): Promise<void> {
  await context.pause(firstDelayMs);
  let failures = 0;
  while (!context.stopped() && !signal?.aborted) {
    try {
      await asset.sync({}, signal ? { signal } : undefined);
      failures = 0;
    } catch (error) {
      if (context.stopped() || signal?.aborted) break;
      // Busy, not imported, read-only or re-imported are states of the ledger, not faults: wait for the next round.
      if (!(error instanceof AssetConflict)) {
        failures += 1;
        const raw = error instanceof Error ? error.message : String(error);
        log(`资产账本后台同步失败：${redactClientAddresses(redactDiagnostic(raw)).slice(0, 200)}`);
      }
    }
    if (context.stopped() || signal?.aborted) break;
    await context.pause(Math.min(intervalMs * 2 ** Math.min(failures, 3), ASSET_AUTO_SYNC_MAX_MS));
  }
}

export function assetModule(
  asset: AssetHttpViews | null | undefined,
  log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): ExecutorModule {
  const stop = new AbortController();
  return {
    http: assetHttp(asset ?? undefined),
    configKey: 'asset',
    switchKey: 'asset',
    shell: { key: 'asset', enabled: () => Boolean(asset) },
    ...(asset ? {
      run: (context: RunContext) => runAssetAutoSync(asset, context, log, ASSET_AUTO_SYNC_MS, ASSET_AUTO_SYNC_FIRST_MS, stop.signal),
      beginStop: () => stop.abort(),
    } : {}),
  };
}
