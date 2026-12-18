// Background sync of the asset ledger (src/asset/module.ts, docs/asset.md A-3): runs without the page open, skips ledger
// states quietly, backs off on faults, and stops with the service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assetModule, runAssetAutoSync } from '../src/asset/module.ts';
import { AssetConflict } from '../src/asset/sync-lock.ts';
import type { AssetHttpViews } from '../src/asset/http.ts';

function harness(outcomes: Array<'ok' | 'busy' | 'not_imported' | 'fail'>, rounds: number) {
  const pauses: number[] = [];
  const logs: string[] = [];
  let calls = 0;
  let stopped = false;
  const asset = {
    async sync() {
      const outcome = outcomes[calls++] ?? 'ok';
      if (outcome === 'busy' || outcome === 'not_imported') throw new AssetConflict(outcome, outcome);
      if (outcome === 'fail') throw new Error('Binance 读取超时');
      return {} as never;
    },
  } as Pick<AssetHttpViews, 'sync'>;
  const context = {
    stopped: () => stopped,
    async pause(ms: number) {
      pauses.push(ms);
      if (pauses.length > rounds) stopped = true;
    },
  };
  return { asset, context, pauses, logs, calls: () => calls };
}

test('后台同步：首轮延迟后按间隔调用，停机后正常结束', async () => {
  const h = harness(['ok', 'ok', 'ok'], 3);
  await runAssetAutoSync(h.asset, h.context, line => h.logs.push(line), 1_000, 50);
  assert.deepEqual(h.pauses, [50, 1_000, 1_000, 1_000]);
  assert.equal(h.calls(), 3);
  assert.deepEqual(h.logs, []);
});

test('后台同步：锁忙或未导入静默跳过；其他失败记日志并退避，封顶后成功即恢复原间隔', async () => {
  const h = harness(['busy', 'not_imported', 'fail', 'fail', 'fail', 'fail', 'ok'], 7);
  await runAssetAutoSync(h.asset, h.context, line => h.logs.push(line), 10 * 60_000, 0);
  assert.deepEqual(h.pauses, [0, 600_000, 600_000, 1_200_000, 1_800_000, 1_800_000, 1_800_000, 600_000]);
  assert.equal(h.logs.length, 4);
  assert.match(h.logs[0]!, /^资产账本后台同步失败：Binance 读取超时$/);
});

test('后台同步：未启用资产账本时不挂后台循环', () => {
  assert.equal(assetModule(null).run, undefined);
  assert.equal(typeof assetModule({ sync: async () => ({}) } as unknown as AssetHttpViews, () => {}).run, 'function');
});
