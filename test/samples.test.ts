// The status page's sources that outlived the ASTER pairs (docs/pair-removal.md): page cursors, the Feishu outbox's
// status and the request budget's view. The balance samples and the account-stream status went with the pairs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNotifier } from '../src/service/feishu.ts';
import { IP_CEILING, RequestBudget } from '../src/aster/client.ts';
import { pageCursor, parsePage } from '../src/contracts.ts';

const START = Date.UTC(2026, 10, 12, 0, 0, 0);

test('翻页参数：游标是创建时刻与编号，条数 1 到上限；其他写法拒绝', () => {
  const id = '0f8e2b44-1c1a-4c35-9a40-2b1f6c0e9d11';
  assert.deepEqual(parsePage(null, null, 50, 20), { before: null, limit: 20 });
  assert.deepEqual(parsePage(pageCursor(1_700_000_000_000, id), '50', 50, 20), { before: { at: 1_700_000_000_000, id }, limit: 50 });
  for (const before of ['', 'x', `1.${id}x`, `-1.${id}`, `1e3.${id}`, `1.${id.toUpperCase()}`]) assert.throws(() => parsePage(before, null, 50, 20), /翻页位置无效/, before);
  for (const limit of ['0', '51', '1.5', '', ' 5', '-1']) assert.throws(() => parsePage(null, limit, 50, 20), /每页条数须为 1–50/, limit);
});

test('飞书发件箱状态：待发、重试中、最近成功与错误、最近消息；未配置时为空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-outbox-'));
  const clock = { now: START };
  let fail = true;
  const options = { events: () => [], latestSeq: () => 0, now: () => clock.now, log: () => undefined };
  const notifier = createNotifier({ ...options, file: join(dir, 'notify.sqlite'), feishu: { webhook: 'https://open.feishu.cn/hook/x', secret: null },
    fetchImpl: async () => fail ? new Response('{}', { status: 500 }) : Response.json({ code: 0 }) });
  const off = createNotifier({ ...options, file: join(dir, 'off.sqlite'), feishu: null });
  try {
    notifier.notify('【测试】一');
    await notifier.flush();
    let status = notifier.status();
    assert.equal(status.configured, true);
    assert.equal(status.pending, 1);
    assert.equal(status.retrying, 1);
    assert.match(status.lastError!, /HTTP 500/);
    assert.equal(status.nextRetryAt, START + 5_000);
    assert.equal(status.lastSentAt, null);
    fail = false; clock.now += 5_000;
    notifier.notify('【测试】二');
    await notifier.flush();
    status = notifier.status();
    assert.deepEqual([status.pending, status.retrying, status.lastError, status.lastSentAt], [0, 0, null, START + 5_000]);
    assert.deepEqual(status.recent.map(row => [row.text, row.attempts, row.sentAt]), [['【测试】二', 0, START + 5_000], ['【测试】一', 1, START + 5_000]]);
    off.notify('【测试】未配置');
    assert.deepEqual([off.status().configured, off.status().recent], [false, []]);
  } finally { notifier.close(); off.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求权重状态：本进程用量、交易所报告的出口 IP 本分钟用量（跨分钟清空）；不再有 ADL 保留', () => {
  const clock = { now: START };
  const budget = new RequestBudget({ limitPerMinute: 1200, now: () => clock.now });
  assert.equal(budget.take(5, 'normal'), null);
  budget.observe(700);
  assert.deepEqual(budget.state(), { usedLastMinute: 5, limitPerMinute: 1200, ipUsedThisMinute: 700, ipCeiling: 2100, coolingUntil: null, reason: null });
  clock.now += 60_000;
  assert.deepEqual([budget.state().usedLastMinute, budget.state().ipUsedThisMinute], [0, null]);
});

test('请求权重：本进程每分钟上限即 limitPerMinute，出口 IP 用量到 IP_CEILING 时拒绝', () => {
  const clock = { now: START };
  const budget = new RequestBudget({ limitPerMinute: 100, now: () => clock.now });
  assert.equal(budget.take(100, 'normal'), null);
  assert.match(budget.take(1, 'normal') ?? '', /./, '本进程额度用尽即拒绝');
  clock.now += 60_000;
  budget.observe(IP_CEILING);
  assert.match(budget.take(1, 'normal') ?? '', /./, '出口 IP 用量到上限即拒绝');
  clock.now += 60_000;
  assert.equal(budget.take(1, 'normal'), null, '跨分钟后恢复');
});
