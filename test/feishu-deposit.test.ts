import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { openAlertPolicy } from '../src/service/alert-policy.ts';
import type { AlertFallback } from '../src/service/alert-fallback.ts';
import { createNotifier, sendFeishu } from '../src/service/feishu.ts';

const route = 'gate:arbitrum:0x' + 'ab'.repeat(20) + ':spot', key = 'chain-arb-deposit:' + route;
const sample = '【链上折价套利】ARB · Arbitrum One\n经充值地址模拟的样本';
function cardTexts(payload: Record<string, unknown>): string {
  assert.equal(payload.msg_type, 'interactive');
  const card = payload.card as { schema?: string };
  assert.equal(card.schema, '2.0');
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (rec.tag === 'plain_text' && typeof rec.content === 'string') out.push(rec.content);
      Object.values(rec).forEach(walk);
    }
  };
  walk(card);
  return out.join('\n');
}

function fixture(t: TestContext, reply?: () => Response) {
  const dir = mkdtempSync(join(tmpdir(), 'deposit-outbox-')), file = join(dir, 'notify.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { at: 2_000_000_000_000, fail: false };
  const sent: string[] = [];
  const open = (check?: (key: string, text: string) => number | null) => createNotifier({
    file, events: () => [], latestSeq: () => 0, log: () => {},
    feishu: { webhook: 'https://example.invalid', secret: null }, now: () => state.at, chainArbNotificationExpiry: check,
    fetchImpl: async (_url, init) => {
      sent.push(cardTexts(JSON.parse(String(init.body)) as Record<string, unknown>)); return reply?.() ?? Response.json({ code: state.fail ? 1 : 0 });
    },
  });
  return { file, state, sent, open };
}

test('普通飞书告警仅在整数零回执后标记送达，未知回执留在发件箱退避', async t => {
  let body = '';
  const reply = () => new Response(body);
  const { file, open, state } = fixture(t, reply), notifier = open(), db = new DatabaseSync(file);
  try {
    notifier.notify('需人工核对');
    const row = db.prepare('SELECT sent_at, attempts, next_at FROM outbox');
    let attempts = 0;
    for (body of ['', '<html>ok</html>', '{}', 'null', '{"code":"0"}', '{"code":false}']) {
      await assert.rejects(sendFeishu({ webhook: 'https://example.invalid', secret: null }, {}, { fetchImpl: async () => reply() }), /业务状态码/);
      await notifier.flush();
      const saved = row.get()!;
      assert.equal(saved.sent_at, null);
      assert.equal(saved.attempts, ++attempts);
      assert.ok(Number(saved.next_at) > state.at);
      state.at = Number(saved.next_at);
    }
    body = '{"StatusCode":0}';
    await notifier.flush();
    assert.equal(row.get()!.sent_at, state.at);
  } finally { db.close(); notifier.close(); }
});

test('升级前积压的诊断在历史列表和重试投递前脱敏', async t => {
  const { file, open, state, sent } = fixture(t);
  open().close();
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO outbox(created_at,text,next_at) VALUES (?,?,?)')
    .run(state.at, '【交易服务异常退出】代理 https://example.invalid/private-path，vr-token=sample-secret', state.at);
  db.close();
  const notifier = open();
  try {
    const safe = '【交易服务异常退出】代理 [URL]，vr-token=[隐藏]';
    assert.equal(notifier.status().recent[0].text, safe);
    await notifier.flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /交易服务异常退出[\s\S]*代理 \[URL\]，vr-token=\[隐藏\]/);
    assert.ok(!sent[0]!.includes('example.invalid') && !sent[0]!.includes('sample-secret'));
  } finally { notifier.close(); }
});

test('升级旧飞书库会清理未发送的旧机会，已投递历史和同批其他模块照常保留', async t => {
  const { file, open, state, sent } = fixture(t);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, sent_at INTEGER, last_error TEXT)');
  const insert = db.prepare('INSERT INTO outbox(created_at,text,next_at,sent_at) VALUES (?,?,?,?)');
  insert.run(state.at, sample, state.at, null);
  insert.run(state.at, '【余额提醒】上一版入队', state.at, null);
  insert.run(state.at, sample, state.at, state.at);
  db.close();
  const first = open();
  assert.equal(first.pending(), 1); assert.equal(first.status().recent.length, 2); first.close();
  const notifier = open();
  try {
    notifier.notifyRepeating('chain-arb:' + route, sample);
    notifier.notifyRepeating(key, sample);
    notifier.notify('【链上折价套利】回退后旧版入队');
    await notifier.flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /余额提醒[\s\S]*上一版入队/);
    assert.equal(notifier.pending(), 0);
    assert.deepEqual(notifier.status().recent.map(row => row.id), [3, 2]);
  } finally { notifier.close(); }
});

test('飞书据真实入队键与正文核验每条机会，丢弃旧证明后相同路线可重新入队，已发仍去重', async t => {
  const { open, state, sent } = fixture(t);
  let active = sample;
  const notifier = open((k, text) => k === key && text === active ? state.at + 1 : null);
  try {
    notifier.notifyRepeating(key, sample);
    const rejected = notifier.status().recent[0]!.id;
    active = sample + ' 新一轮';
    notifier.notify('普通通知');
    await notifier.flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /普通通知/);
    assert.equal(notifier.delivery([rejected]).size, 0);
    notifier.notifyRepeating(key, active);
    await notifier.flush();
    assert.equal(sent.length, 2);
    assert.match(sent[1]!, /链上折价套利 · ARB · Arbitrum One[\s\S]*经充值地址模拟的样本 新一轮/);
    notifier.notifyRepeating(key, active);
    assert.equal(notifier.pending(), 0);
  } finally { notifier.close(); }
});

test('飞书重试须重新核验，读同批其他账户拖过有效期时清理过期行', async t => {
  const { open, state, sent } = fixture(t);
  const expires = state.at + 15_000, key2 = key.replace(':spot', ':perp');
  let slow = false;
  const notifier = open(k => {
    if (k === key2 && slow) { state.at = expires; throw new Error('账户已撤销'); }
    return expires;
  });
  try {
    notifier.notifyRepeating(key, sample); notifier.notifyRepeating(key2, sample + ' 永续');
    notifier.notify('普通重试');
    state.fail = true; await notifier.flush();
    assert.equal(notifier.status().retrying, 3); assert.equal(sent.length, 1);
    state.at += 5000; state.fail = false; slow = true;
    await notifier.flush();
    assert.equal(sent.length, 2);
    assert.match(sent[1]!, /普通重试/);
    assert.ok(!sent[1]!.includes('链上折价套利'));
    assert.equal(notifier.status().recent.length, 1); assert.equal(notifier.pending(), 0);
  } finally { notifier.close(); }
});

test('进程重启后旧样本失去证明，两次打开数据库仍能释放未发送样本的去重', async t => {
  const { open, state, sent } = fixture(t);
  const writer = open(() => state.at + 15_000);
  writer.notifyRepeating(key, sample); writer.close();
  const after = open((_, text) => text === sample ? null : state.at + 15_000);
  try {
    await after.flush();
    assert.deepEqual(sent, []); assert.equal(after.status().recent.length, 0);
    after.notifyRepeating(key, sample + ' 已复核');
    await after.flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /链上折价套利 · ARB · Arbitrum One[\s\S]*经充值地址模拟的样本 已复核/);
  } finally { after.close(); }
});

test('旧版飞书发送查询在入队和失败重试期间都看不到受保护的机会，重新升级清理旧延迟消息', async t => {
  const { file, open, state, sent } = fixture(t);
  const notifier = open(() => state.at + 15_000);
  const db = new DatabaseSync(file);
  // The exact due-row query from v0.101.1, which does not know the account guard or guarded_due_at.
  const oldDue = db.prepare('SELECT id, text, attempts FROM outbox WHERE sent_at IS NULL AND next_at <= ? ORDER BY id LIMIT ?');
  const oldTexts = (at: number) => oldDue.all(at, 10).map(row => row.text);
  const ordinary = '普通通知';
  const initialAt = state.at;
  try {
    notifier.notifyRepeating(key, sample);
    notifier.notify(ordinary);
    const pending = notifier.status().recent.find(row => row.text === sample)!;
    assert.equal(pending.nextAt, initialAt); assert.deepEqual(oldTexts(initialAt), [ordinary]);
    state.fail = true; await notifier.flush();
    assert.equal(notifier.delivery([pending.id]).get(pending.id)?.nextAt, initialAt + 5000);
    assert.equal(notifier.status().nextRetryAt, initialAt + 5000);
    assert.deepEqual(oldTexts(initialAt + 4999), []);
    assert.deepEqual(oldTexts(initialAt + 86_400_000), [ordinary]);
  } finally { notifier.close(); }

  try {
    state.at += 5_000;
    const old = oldDue.all(state.at, 10);
    for (const row of old) db.prepare('UPDATE outbox SET sent_at = ? WHERE id = ?').run(state.at, row.id);
    const insert = db.prepare('INSERT INTO outbox(created_at, text, next_at, repeat_key) VALUES (?,?,?,?)');
    insert.run(state.at, sample + ' 旧版未来补发', state.at + 300_000, null);
    insert.run(state.at, sample + ' 旧键未来补发', state.at + 300_000, 'chain-arb:' + route);
    state.fail = false;
    for (let i = 0; i < 2; i++) {
      const restarted = open(() => state.at + 15_000);
      try {
        assert.ok(!restarted.status().recent.some(row => row.text.endsWith('未来补发')));
        if (i === 1) { assert.equal(restarted.pending(), 1); await restarted.flush(); }
      } finally { restarted.close(); }
    }
    assert.equal(sent.length, 2);
    assert.match(sent[0]!, /链上折价套利 · ARB · Arbitrum One[\s\S]*普通通知/);
    assert.match(sent[1]!, /链上折价套利 · ARB · Arbitrum One/);
    assert.ok(!sent[1]!.includes('普通通知'));
    assert.deepEqual(oldTexts(state.at + 300_000), []);
  } finally { db.close(); }
});

test('受保护 chain-arb-deposit 绕过风暴折叠且仅入队成功才写 repeats，限流与失败兜底均复核时效并清理失效行（#77 §五 P1-10）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'deposit-policy-fallback-'));
  const file = join(dir, 'notify.sqlite');
  const policyFile = join(dir, 'policy.sqlite');
  const state = { at: 2_000_000_000_000, status: 200, code: 0, failAdvanceMs: 0, revokeOnSend: false };
  const sent: string[] = [];
  const fallbackSent: { text: string; reason: string; at: number }[] = [];
  let validKey: string | null = key;
  let expiresAt = state.at + 15_000;

  const policy = openAlertPolicy(policyFile, { now: () => state.at, log: () => {} });
  let notifier: ReturnType<typeof createNotifier> | null = null;
  let db: DatabaseSync | null = null;
  t.after(() => {
    db?.close();
    notifier?.close();
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  });
  policy.save({ stormWindowSec: 60, stormThreshold: 2, restartCoalesceEnabled: false, quietUntil: state.at + 60_000, quietReason: '维护测试' });

  const fallback = {
    shouldDispatch: ({ primaryConfigured, primaryConsecutiveFailures, primaryRateLimited }: {
      severity: 'P0' | 'P1' | 'P2';
      primaryConfigured: boolean;
      primaryConsecutiveFailures: number;
      primaryRateLimited: boolean;
    }) => {
      if (!primaryConfigured) return { send: true, reason: 'primary_unconfigured' };
      if (primaryRateLimited) return { send: true, reason: 'primary_rate_limited' };
      if (primaryConsecutiveFailures >= 1) return { send: true, reason: 'primary_failed' };
      return { send: false, reason: 'healthy' };
    },
    dispatch: async (payload: { severity: 'P0' | 'P1' | 'P2'; title: string; text: string; reason: string; at: number }) => {
      fallbackSent.push({ text: payload.text, reason: payload.reason, at: payload.at });
      return { delivered: true, channels: [] };
    },
  } as unknown as AlertFallback;

  // 1) 无机器人时调用 notifyRepeating(guarded)：不得写入 repeats 锁，也不得为无证明/失效机会触发备用兜底。
  const noRobot = createNotifier({
    file, events: () => [], latestSeq: () => 0, log: () => {},
    feishu: null, now: () => state.at, policy, fallback,
    chainArbNotificationExpiry: () => null,
  });
  try {
    noRobot.notifyRepeating(key, sample);
    await noRobot.flush();
    assert.equal(fallbackSent.length, 0, '失效受保护机会即使无主机器人也不得发备用兜底');
    const dbCheck = new DatabaseSync(file);
    try {
      assert.equal((dbCheck.prepare('SELECT COUNT(*) AS n FROM repeats').get() as { n: number }).n, 0, '未入队时不得写入 30m repeats 锁');
    } finally { dbCheck.close(); }
  } finally { noRobot.close(); }

  // 2) 开启风暴折叠与维护静默窗时，受保护 chain-arb-deposit 仍以 bypassPolicy 直接入队保留 repeat_key，且发前复核失效后清理并释放 repeats。
  notifier = createNotifier({
    file, events: () => [], latestSeq: () => 0, log: () => {},
    feishu: { webhook: 'https://example.invalid', secret: null },
    now: () => state.at, policy, fallback,
    chainArbNotificationExpiry: (k) => (k === validKey ? expiresAt : null),
    fetchImpl: async (_url, init) => {
      sent.push(cardTexts(JSON.parse(String(init.body)) as Record<string, unknown>));
      if (state.failAdvanceMs > 0) state.at += state.failAdvanceMs;
      if (state.revokeOnSend) validKey = null;
      return new Response(JSON.stringify({ code: state.code }), {
        status: state.status,
        headers: state.status === 429 ? { 'retry-after': '60' } : {},
      });
    },
  });

  // 同时验证 3 条同标题受保护链上机会（超 stormThreshold=2）均绕过风暴折叠独立保留 repeat_key 入队
  const keyA = key + ':a', keyB = key + ':b';
  notifier.notifyRepeating(key, sample);
  notifier.notifyRepeating(keyA, sample);
  notifier.notifyRepeating(keyB, sample);
  assert.equal(notifier.pending(), 3, '维护静默/风暴折叠下受保护链上机会仍须独立入队，不得折叠为 repeat_key=null 摘要');
  db = new DatabaseSync(file);
  assert.deepEqual(
    (db.prepare('SELECT repeat_key FROM outbox WHERE sent_at IS NULL ORDER BY id').all() as { repeat_key: string | null }[]).map(r => r.repeat_key),
    [key, keyA, keyB],
  );
  // 发前过期：flush 不得投递并须清理 outbox 与 repeats 锁
  expiresAt = state.at;
  await notifier.flush({ forceDigests: true });
  assert.equal(notifier.pending(), 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM repeats WHERE key IN (?, ?, ?)').get(key, keyA, keyB) as { n: number }).n, 0, '过期清理须释放全部 repeats 锁');

  // 3) 发送失败（期间耗时超 15s 或凭据吊销）触发备用兜底前须复核 chainArbNotificationExpiry：失效机会不得走备用，且立即清理释放 repeats。
  policy.save({ quietUntil: null });
  validKey = key;
  expiresAt = state.at + 15_000;
  notifier.notifyRepeating(key, sample);
  notifier.notify('【系统异常】需备用兜底');
  state.status = 500;
  state.code = 1;
  state.failAdvanceMs = 16_000;
  await notifier.flush();
  assert.ok(fallbackSent.some(f => f.text.includes('系统异常')), '普通告警失败后照常走备用兜底');
  assert.ok(!fallbackSent.some(f => f.text.includes('链上折价套利')), '发送耗时跨过 15s 有效期的链上机会不得走备用兜底');
  assert.equal(db.prepare('SELECT id FROM outbox WHERE repeat_key = ?').get(key), undefined, '失败后已过期受保护行须立即删除');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM repeats WHERE key = ?').get(key) as { n: number }).n, 0, '失败清理须释放 repeats 锁');

  // 4) 主通道限流冷却期内：备用兜底须先复核 chainArbNotificationExpiry；有效机会允许兜底，已过期/已吊销/旧键禁止兜底并立即清理。
  state.failAdvanceMs = 0;
  fallbackSent.length = 0;
  policy.recordPrimaryFailure({ at: state.at, rateLimited: true, retryAfterMs: 60_000, error: '429' });
  const keyExpired = key.replace(':spot', ':expired');
  const keyFresh = key.replace(':spot', ':fresh');
  validKey = keyFresh;
  expiresAt = state.at + 15_000;
  // 先入队失效项与有效项（验证 insertDetailed 即时兜底也遵守复核）
  notifier.notifyRepeating(keyExpired, sample + ' 失效路线');
  assert.ok(!fallbackSent.some(f => f.text.includes('失效路线')), '入队期即时兜底也不得绕过复核发送失效路线');
  // 直接插入未触发过即时兜底的待发项模拟限流冷却期 flush()
  db.prepare('INSERT INTO outbox(created_at, text, next_at, repeat_key, guarded_due_at) VALUES (?, ?, ?, ?, ?)')
    .run(state.at, sample + ' 限流有效', 9_999_999_999_999, keyFresh, state.at);
  db.prepare('INSERT INTO outbox(created_at, text, next_at, repeat_key, guarded_due_at) VALUES (?, ?, ?, ?, ?)')
    .run(state.at, sample + ' 旧键', 9_999_999_999_999, 'chain-arb:' + route, state.at);
  fallbackSent.length = 0;
  await notifier.flush();
  assert.ok(fallbackSent.some(f => f.text.includes('限流有效')), '限流期仍在有效期内且凭据有效的路线允许兜底');
  assert.ok(!fallbackSent.some(f => f.text.includes('失效路线') || f.text.includes('旧键')), '限流期已失效或旧键路线严禁兜底');
  assert.equal(db.prepare('SELECT id FROM outbox WHERE repeat_key = ?').get(keyExpired), undefined, '限流期须同步清理失效受保护行');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM repeats WHERE key = ?').get(keyExpired) as { n: number }).n, 0, '限流期清理须同步释放 repeats');
});
