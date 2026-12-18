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
  assert.equal(assetModule(null).beginStop, undefined);
  const mod = assetModule({ sync: async () => ({}) } as unknown as AssetHttpViews, () => {});
  assert.equal(typeof mod.run, 'function');
  assert.equal(typeof mod.beginStop, 'function');
});

test('后台同步：停机 beginStop 中止在途 sync 且不误记错误日志；普通失败日志做 URL/凭据/IP 脱敏', async () => {
  const logs: string[] = [];
  let aborted = false;
  let syncEntered!: () => void;
  const entered = new Promise<void>(resolve => { syncEntered = resolve; });
  const asset = {
    async sync(_body?: unknown, options?: { signal?: AbortSignal }) {
      syncEntered();
      return await new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    },
  } as unknown as AssetHttpViews;
  let stopped = false;
  const mod = assetModule(asset, line => logs.push(line));
  const running = mod.run!({
    stopped: () => stopped,
    pause: async () => {},
    notReady: () => null,
  });
  await entered;
  stopped = true;
  mod.beginStop!();
  await running;
  assert.equal(aborted, true, 'beginStop 应通过 AbortSignal 立即中止在途 sync');
  assert.deepEqual(logs, [], '停机中止不记失败日志');

  const redactedLogs: string[] = [];
  let calls = 0;
  let stop2 = false;
  await runAssetAutoSync({
    async sync() {
      calls += 1;
      throw new Error('请求 https://user:secret@example.com/api?k=1 失败 vr-token=abc123456 来源 192.168.1.20');
    },
  }, {
    stopped: () => stop2,
    async pause() { if (calls >= 1) stop2 = true; },
  }, line => redactedLogs.push(line), 1_000, 0);
  assert.equal(redactedLogs.length, 1);
  assert.doesNotMatch(redactedLogs[0]!, /secret|abc123456|192\.168\.1\.20/);
  assert.match(redactedLogs[0]!, /\[URL\]/);
  assert.match(redactedLogs[0]!, /vr-token=\[隐藏\]/);
  assert.match(redactedLogs[0]!, /\[IP\]/);
});
