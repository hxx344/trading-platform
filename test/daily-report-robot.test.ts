import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import {
  DAILY_REPORT_ROBOT_FILE,
  createDailyReportRobotStore,
  maskFeishuWebhook,
} from '../src/daily-report/robot-store.ts';

const VALID_HOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd-efgh-ijkl-999988887777';
const VALID_LARK = 'https://open.larksuite.com/open-apis/bot/v2/hook/abcdef1234567890';

test('独立日报机器人存储：保存、脱敏视图、保留/清空密钥、外部删文件立即吊销（L207）与移除', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-robot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = createDailyReportRobotStore(dir, { now: () => Date.UTC(2026, 11, 8, 4, 0, 0) });
  assert.deepEqual(store.view(), {
    configured: false,
    webhookMasked: null,
    hasSecret: false,
    updatedAt: null,
    error: null,
  });
  assert.equal(store.readSecret().secret, null);

  // Save valid Feishu webhook + secret
  const saved = await store.save({ webhook: VALID_HOOK, secret: 'my-signing-secret' });
  assert.equal(saved.configured, true);
  assert.equal(saved.hasSecret, true);
  assert.equal(saved.webhookMasked, maskFeishuWebhook(VALID_HOOK));
  assert.equal(saved.webhookMasked?.includes('12345678'), false);
  assert.equal(saved.webhookMasked?.endsWith('7777'), true);

  const raw = store.readSecret();
  assert.equal(raw.secret?.webhook, VALID_HOOK);
  assert.equal(raw.secret?.secret, 'my-signing-secret');

  // Update secret only with keepWebhook, then verify keepSecret fails when no secret exists
  const updated = await store.save({ keepWebhook: true, clearSecret: true });
  assert.equal(updated.configured, true);
  assert.equal(updated.hasSecret, false);
  assert.equal(store.readSecret().secret?.webhook, VALID_HOOK);
  assert.equal(store.readSecret().secret?.secret, null);
  await assert.rejects(
    store.save({ keepWebhook: true, keepSecret: true }),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
  );

  // Switch to Lark webhook and set secret, then retain secret via keepSecret
  const lark = await store.save({ webhook: VALID_LARK, secret: 'lark-secret-1' });
  assert.equal(lark.webhookMasked, 'https://open.larksuite.com/open-apis/bot/v2/hook/****7890');
  assert.equal(lark.hasSecret, true);
  const kept = await store.save({ webhook: VALID_HOOK, keepSecret: true });
  assert.equal(kept.hasSecret, true);
  assert.equal(store.readSecret().secret?.webhook, VALID_HOOK);
  assert.equal(store.readSecret().secret?.secret, 'lark-secret-1');

  // Conflicting combinations rejected
  await assert.rejects(
    store.save({ keepWebhook: true, webhook: VALID_HOOK }),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
  );
  await assert.rejects(
    store.save({ keepWebhook: true, keepSecret: true, secret: 'new-sec' }),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
  );
  await assert.rejects(
    store.save({ keepWebhook: true, keepSecret: true, clearSecret: true }),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
  );
  // Non-boolean flag values must be rejected strictly instead of coerced to false
  await assert.rejects(
    store.save({ webhook: VALID_HOOK, keepSecret: 'true' }),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
  );
  await assert.rejects(
    store.save({ keepWebhook: 1 }),
    err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
  );

  // Concurrent save() + remove() are serialized so remove() is never resurrected by an older save()
  const [savedRace, removedRace] = await Promise.all([
    store.save({ webhook: VALID_LARK, secret: 'race-sec' }),
    store.remove(),
  ]);
  assert.equal(savedRace.configured, true);
  assert.equal(removedRace.configured, false);
  assert.equal(store.view().configured, false);
  assert.equal(store.readSecret().secret, null);

  // Re-save to verify L207 external unlink
  await store.save({ webhook: VALID_LARK, secret: 'lark-secret-2' });

  // L207: deleting file externally revokes immediately
  unlinkSync(join(dir, DAILY_REPORT_ROBOT_FILE));
  assert.equal(store.view().configured, false);
  assert.equal(store.readSecret().secret, null);

  // Save again then remove via API
  await store.save({ webhook: VALID_HOOK });
  assert.equal(store.view().configured, true);
  const removed = await store.remove();
  assert.equal(removed.configured, false);
  assert.equal(store.readSecret().secret, null);
  // Idempotent remove
  await store.remove();
});

test('独立日报机器人存储：拒绝非飞书 SSRF 地址、非法密钥与损坏文件', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-robot-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = createDailyReportRobotStore(dir);
  for (const badHook of [
    'http://127.0.0.1:8080/hook',
    'https://evil.example.com/open-apis/bot/v2/hook/12345678',
    'https://open.feishu.cn/open-apis/bot/v2/hook/short',
    'https://open.feishu.cn/other/path/1234567890',
  ]) {
    await assert.rejects(
      store.save({ webhook: badHook }),
      err => err instanceof ContractError && err.status === 400 && err.code === 'invalid_robot',
      badHook,
    );
  }
  await assert.rejects(
    store.save({ webhook: VALID_HOOK, secret: 'has space invalid' }),
    err => err instanceof ContractError && err.status === 400,
  );
  await assert.rejects(
    store.save({ keepWebhook: true, secret: 'abc' }),
    err => err instanceof ContractError && err.status === 400,
  );

  // Corrupt disk file is safely ignored with error message
  writeFileSync(join(dir, DAILY_REPORT_ROBOT_FILE), '{"version":1,"webhook":"http://evil"}\n', { mode: 0o600 });
  const badView = store.view();
  assert.equal(badView.configured, false);
  assert.ok(badView.error && /无效/.test(badView.error));
  assert.equal(store.readSecret().secret, null);

  if (process.platform !== 'win32') {
    await store.save({ webhook: VALID_HOOK });
    chmodSync(join(dir, DAILY_REPORT_ROBOT_FILE), 0o644);
    const permView = store.view();
    assert.equal(permView.configured, false);
    assert.ok(permView.error && /600/.test(permView.error));

    // Symlink at robot file path must be refused explicitly (lstatSync check)
    const targetFile = join(dir, 'other-file.json');
    writeFileSync(targetFile, JSON.stringify({ version: 1, webhook: VALID_HOOK, secret: null, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    unlinkSync(join(dir, DAILY_REPORT_ROBOT_FILE));
    symlinkSync(targetFile, join(dir, DAILY_REPORT_ROBOT_FILE));
    const symView = store.view();
    assert.equal(symView.configured, false);
    assert.ok(symView.error && /符号链接/.test(symView.error));
    assert.equal(store.readSecret().secret, null);
  }
});
