// 用同一份离线历史测首次补洞与新 head 增量。可把本文件放入旧版检出，直接比较相同入口。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createApyxFeed, type ApyxFeed } from '../src/apyx/feed.ts';
import { createApyxStore } from '../src/apyx/store.ts';

export async function measureBackfill(size: number) {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-history-budget-'));
  const phase = 1n << 64n, at = Date.UTC(2026, 11, 1);
  const point = (id: bigint) => ({ roundId: String(id), at: at + Number(id - phase), cr: 0.99 });
  const hole = Math.floor(size / 2);
  const seed = createApyxStore({ dir });
  try {
    for (let start = 1; start <= size; start += 1_000) {
      const rows = Array.from({ length: Math.min(1_000, size - start + 1) }, (_, i) => start + i)
        .filter(i => i !== hole).map(i => point(phase + BigInt(i)));
      seed.upsertOracleRounds(rows);
    }
  } finally { seed.close(); }

  const started = performance.now();
  const store = createApyxStore({ dir });
  const openMs = performance.now() - started;
  let head = size + 1, scanned = 0, requests = 0, maxTurnMs = 0, lastTurn = performance.now();
  let latestMs: Promise<number> | undefined;
  let feed: ApyxFeed;
  const has = store.hasOracleRound;
  store.hasOracleRound = id => {
    if (scanned++ === 0) {
      const requested = performance.now();
      latestMs = nextTurn().then(async () => {
        const result = await feed.refreshNow();
        assert.equal(result.snapshot.protocol.cappedCrRoundId, String(phase + BigInt(head)));
        return performance.now() - requested;
      });
    }
    return has(id);
  };
  feed = createApyxFeed({
    store, activePollMs: 1, idlePollMs: 1, refreshCooldownMs: 0, backfillPauseMs: 0,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'fixture', blockNumber: head, blockTimestamp: at + head, cappedCr: 0.99,
          cappedCrRoundId: String(phase + BigInt(head)), cappedCrUpdatedAt: at + head,
          apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: null, stakedSharePct: null,
          strcOracleUsd: null, strcOracleUpdatedAt: null, flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
          curves: empty.curves, morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch(ids) { requests++; return ids.map(point); },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'fixture' }; } },
    strc: { async fetchComparison() { return { ok: true, comparison: empty.strc, error: null, detail: 'fixture' }; } },
  });
  const empty = feed.view({ touch: false });
  lastTurn = performance.now();
  const loop = feed.loop({ stopped: () => false, async pause() {} });
  async function finish() {
    const begin = performance.now();
    do {
      await nextTurn();
      const tick = performance.now();
      maxTurnMs = Math.max(maxTurnMs, tick - lastTurn);
      lastTurn = tick;
      assert.ok(tick - begin < 60_000, '回填未能在替身上完成');
      const snapshot = feed.view({ touch: false });
      if (snapshot.blockNumber === head && snapshot.storage.backfillState === 'done' && snapshot.storage.oracleRounds === head) break;
      if (snapshot.blockNumber !== head || snapshot.storage.backfillState === 'partial') feed.wake();
    } while (true);
    assert.ok(has(String(phase + BigInt(hole))));
    return { scanned, requests, maxTurnMs, latestMs: await latestMs, elapsedMs: performance.now() - begin };
  }
  try {
    const initial = await finish();
    head += 2;
    scanned = requests = maxTurnMs = 0;
    latestMs = undefined;
    lastTurn = performance.now();
    feed.wake();
    const increment = await finish();
    return { size, openMs, initial, increment };
  } finally {
    feed.shutdown(); await loop; feed.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  for (const size of [10_000, 100_000]) console.log(JSON.stringify(await measureBackfill(size)));
}
