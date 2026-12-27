// 告警体系治理与值班增强 R3 专项测试：
// - P0/P1/P2 分级、维护/每日免打扰静默窗（P0 穿透/拦截）、风暴折叠、重启窗口合并（4->1 且故障不延迟）
// - 飞书 code 11233 / HTTP 429 限流退避与主通道故障触发备用通道兜底（去重不刷屏）
// - 备用通道 L207 磁盘身份核验/外部删档清空/符号链接拒绝、防 SSRF 白名单与 DNS 私网拦截、redirect: 'error' 与全链路脱敏
// - notify.sqlite 只加不改兼容 v0.306.0 回滚与 Ack 闭环
// - 真实 HTTP 路由鉴权矩阵（未登录 401、只读令牌 403、缺 x-pa-executor 403、会话读写 200 且响应零密钥回显）
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createReadTokens } from '../src/read-token.ts';
import {
  ALERT_FALLBACK_FILE,
  isBlockedIpAddress,
  openAlertFallback,
  validateFallbackWebhookUrl,
} from '../src/service/alert-fallback.ts';
import {
  evaluateQuietWindow,
  openAlertPolicy,
  resolveAlertSeverity,
} from '../src/service/alert-policy.ts';
import { createNotifier } from '../src/service/feishu.ts';
import { buildFeishuCard, cardText } from '../src/service/feishu-card.ts';
import { createAlertInfra, type AlertInfraInput } from '../src/service/alerts-assembly.ts';
import { createServiceLifecycle } from '../src/service/lifecycle.ts';
import { createSummary } from '../src/service/summary.ts';
import { ALERT_GROUPS, openAlertSettings, type AlertGroup } from '../src/service/feishu-alerts.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { sessionCookieName } from '../src/http.ts';
import { createHarness } from './harness.ts';

const temp = (prefix = 'tp-alert-gov-') => mkdtempSync(join(tmpdir(), prefix));
const PUBLIC_DNS = async () => [{ address: '149.154.167.220', family: 4 }];
const FAKE_FEISHU = { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/primary-hook-token', secret: null };
const SAMPLE_TG_TOKEN = '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPP123';
const SAMPLE_TG_CHAT = '-1001987654321';
const SAMPLE_WEBHOOK_URL = 'https://hooks.slack.com/services/T00000001/B00000002/SuperSecretSlackPathToken999';
const SAMPLE_WEBHOOK_SECRET = 'SuperSecretWebhookSigningKey999';

function extractCardTexts(payload: Record<string, unknown>): string {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      if (rec.tag === 'plain_text' && typeof rec.content === 'string') out.push(rec.content);
      Object.values(rec).forEach(walk);
    }
  };
  walk(payload.card);
  return out.join('\n');
}

test('严重级别划分与维护静默窗：临时静默、每日跨午夜免打扰、P0 穿透与 P0 拦截均符合预期', () => {
  assert.equal(resolveAlertSeverity('【服务异常停止】写入租约已失去', 'service-fault'), 'P0');
  assert.equal(resolveAlertSeverity('【Apyx 脱锚执行自动恢复已阻止】钱包变更', 'apyx-fault'), 'P0');
  assert.equal(resolveAlertSeverity('【海力士两腿失衡·建议调平】偏差 5%', 'hynix-balance'), 'P1');
  assert.equal(resolveAlertSeverity('【海力士两腿失衡·尽快处理】偏差 15%', 'hynix-balance'), 'P0');
  assert.equal(resolveAlertSeverity('【Apyx 脱锚执行已自动恢复】恢复观察模式', 'apyx-progress'), 'P2');
  assert.equal(resolveAlertSeverity('【服务启动】交易服务已启动', 'service-lifecycle'), 'P2');

  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  // 北京时间 2026-12-18 23:30:00 UTC+8 = 2026-12-18 15:30:00 UTC
  let clock = Date.UTC(2026, 11, 18, 15, 30, 0);
  const policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
  try {
    // 1) 每日跨午夜免打扰 23:00–07:30 UTC+8
    policy.save({ dailyQuietEnabled: true, dailyQuietStart: '23:00', dailyQuietEnd: '07:30', quietAllowP0: true, quietReason: '夜间值班免打扰' });
    assert.equal(evaluateQuietWindow(policy.config(), clock).active, true);
    assert.equal(evaluateQuietWindow(policy.config(), clock).mode, 'daily');
    // 23:30 时 P2/P1 被静默，P0 穿透
    assert.equal(policy.evaluate({ text: '【服务启动】x', category: 'service-lifecycle', at: clock }).action, 'mute_quiet');
    assert.equal(policy.evaluate({ text: '【海力士两腿失衡·建议调平】偏差 4%', category: 'hynix-balance', at: clock }).action, 'mute_quiet');
    assert.equal(policy.evaluate({ text: '【服务异常停止】写入租约已失去', category: 'service-fault', at: clock }).action, 'allow');

    // 北京时间 08:00 UTC+8 -> 不在免打扰窗口
    const morning = Date.UTC(2026, 11, 19, 0, 0, 0);
    assert.equal(evaluateQuietWindow(policy.config(), morning).active, false);

    // 2) 关闭 P0 穿透 + 开启 30 分钟临时静默
    clock = morning;
    policy.save({ quietMinutes: 30, quietAllowP0: false, quietReason: '停机维护' });
    assert.equal(evaluateQuietWindow(policy.config(), clock).mode, 'temporary');
    assert.equal(policy.evaluate({ text: '【服务异常停止】写入租约已失去', category: 'service-fault', at: clock }).action, 'mute_quiet');

    // 31 分钟后临时静默自动过期
    clock += 31 * 60_000;
    assert.equal(evaluateQuietWindow(policy.config(), clock).active, false);
    assert.equal(policy.evaluate({ text: '【服务异常停止】写入租约已失去', category: 'service-fault', at: clock }).action, 'allow');
  } finally {
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重启窗口合并：在线更新重启的停服+启动+Apyx 两路自动恢复 4 条合并为 1 条；崩溃与自动恢复拦截绝不延迟', async () => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  let clock = Date.UTC(2026, 11, 18, 4, 0, 0);
  const postedCards: string[] = [];
  const fetchImpl = async (_url: string, init: RequestInit) => {
    postedCards.push(extractCardTexts(JSON.parse(String(init.body)) as Record<string, unknown>));
    return Response.json({ code: 0 });
  };
  let policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
  try {
    // 1) 旧进程在线更新停服 -> 抑制独立停服推送并记录停止时间戳
    const stopRes = policy.recordGracefulStop({ at: clock, isUpdateRestart: true });
    assert.equal(stopRes.sendStopAlert, false);
    policy.close();

    // 2) 3 秒后新进程启动（无崩溃）
    clock += 3_000;
    policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
    const notifier = createNotifier({
      file,
      feishu: FAKE_FEISHU,
      policy,
      now: () => clock,
      fetchImpl,
      events: () => [],
      latestSeq: () => 0,
      log: () => {},
    });
    try {
      policy.beginStartup({ at: clock, hadCrash: false });
      assert.equal(notifier.notify('【服务启动】交易服务已启动；原油执行账户 1 个', 'service-lifecycle'), null);
      clock += 5_000;
      assert.equal(notifier.notify('【Apyx 脱锚执行已自动恢复】恢复观察模式', 'apyx-progress'), null);
      clock += 4_000;
      assert.equal(notifier.notify('【Apyx 循环贷已自动恢复】恢复实盘模式', 'apyx-progress'), null);

      // 窗口内尚未到期：不提前发启动/自动恢复刷屏，但 P0 恢复拦截必须立刻发出！
      await notifier.flush();
      assert.equal(postedCards.length, 0);

      assert.equal(typeof notifier.notify('【Apyx 脱锚执行自动恢复已阻止】钱包指纹变更', 'apyx-fault'), 'number');
      await notifier.flush();
      assert.equal(postedCards.length, 1);
      assert.match(postedCards[0]!, /自动恢复已阻止/);

      // 45 秒窗口到期后，3 条启动/恢复 + 被抑制的停服合并为 1 张【服务已完成重启】卡片！
      clock += 40_000;
      await notifier.flush();
      assert.equal(postedCards.length, 2);
      assert.match(postedCards[1]!, /服务已完成重启/);
      assert.match(postedCards[1]!, /Apyx 脱锚执行/);
      assert.match(postedCards[1]!, /Apyx 循环贷/);
      assert.match(postedCards[1]!, /合并 4 条/);
    } finally {
      notifier.close();
    }
  } finally {
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('告警风暴折叠：超出阈值后自动折叠并在窗口到期后发出折叠汇总，历史记录保留折叠次数', async () => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  let clock = Date.UTC(2026, 11, 18, 6, 0, 0);
  const postedCards: string[] = [];
  const policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
  const notifier = createNotifier({
    file,
    feishu: FAKE_FEISHU,
    policy,
    now: () => clock,
    fetchImpl: async (_url, init) => {
      postedCards.push(extractCardTexts(JSON.parse(String(init.body)) as Record<string, unknown>));
      return Response.json({ code: 0 });
    },
    events: () => [],
    latestSeq: () => 0,
    log: () => {},
  });
  try {
    policy.save({ stormWindowSec: 30, stormThreshold: 3 });
    for (let i = 1; i <= 7; i++) {
      clock += 1_000;
      const id = notifier.notify(`【永续行情断流】binance 第 ${i} 次断流`, 'health-outage');
      if (i <= 3) assert.equal(typeof id, 'number');
      else assert.equal(id, null, `第 ${i} 条应触发风暴折叠`);
    }
    await notifier.flush();
    assert.equal(postedCards.length, 1, '前 3 条合批发出');
    assert.equal(policy.view(clock).stats.stormFoldedTotal, 4);

    // 30 秒后刷新应产生 1 条风暴折叠汇总卡
    clock += 31_000;
    await notifier.flush();
    assert.equal(postedCards.length, 2);
    assert.match(postedCards[1]!, /告警风暴折叠/);
    assert.match(postedCards[1]!, /已折叠 4 条/);
  } finally {
    notifier.close();
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('飞书 code 11233 限流退避与备用通道兜底：限流冷却期不再撞击飞书，自动触发备用通道且不重复刷屏', async () => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  let clock = Date.UTC(2026, 11, 18, 7, 0, 0);
  let feishuCalls = 0;
  let feishuMode: '11233' | 'ok' = '11233';
  const fallbackCalls: { url: string; body: string; redirect?: string }[] = [];

  const policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
  const fallback = openAlertFallback(dir, {
    now: () => clock,
    lookupHost: PUBLIC_DNS,
    log: () => {},
    fetchImpl: async (url, init) => {
      fallbackCalls.push({ url, body: String(init.body ?? ''), redirect: init.redirect });
      return Response.json({ ok: true });
    },
  });
  fallback.save({
    triggerOnP0: true,
    triggerOnPrimaryFailure: true,
    failureThreshold: 2,
    telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
  });

  const notifier = createNotifier({
    file,
    feishu: FAKE_FEISHU,
    policy,
    fallback,
    now: () => clock,
    fetchImpl: async () => {
      feishuCalls += 1;
      return feishuMode === '11233'
        ? Response.json({ code: 11233, msg: 'chat rate limit' })
        : Response.json({ code: 0 });
    },
    events: () => [],
    latestSeq: () => 0,
    log: () => {},
  });
  try {
    // 1) P1 告警首轮发送遭遇飞书 code 11233 -> 立即进入 30s 限流退避，并触发 Telegram 兜底一次
    notifier.notify('【海力士两腿失衡·建议调平】偏差 6%', 'hynix-balance');
    await notifier.flush();
    assert.equal(feishuCalls, 1);
    assert.equal(policy.primaryHealth(clock).rateLimited, true);
    assert.equal(fallbackCalls.length, 1);
    assert.equal(fallbackCalls[0]!.redirect, 'error', '备用通道必须禁用重定向防 SSRF');
    assert.match(fallbackCalls[0]!.body, /海力士两腿失衡/);

    // 2) 10 秒后仍在冷却期内：flush 绝不撞击飞书，也不会对同一 outbox 行重复发备用通道
    clock += 10_000;
    await notifier.flush();
    assert.equal(feishuCalls, 1);
    assert.equal(fallbackCalls.length, 1);

    // 3) 冷却期新增 P0 告警 -> 立即走备用通道双保险送达
    notifier.notify('【服务异常停止】写入租约已失去', 'service-fault');
    await notifier.flush();
    assert.equal(feishuCalls, 1, '冷却期内仍不打扰飞书');
    assert.equal(fallbackCalls.length, 2);
    assert.match(fallbackCalls[1]!.body, /P0 紧急/);

    // 4) 30 秒冷却结束且飞书恢复 -> 积压队列正常发往飞书，限流状态清零
    feishuMode = 'ok';
    clock += 25_000;
    await notifier.flush();
    assert.equal(feishuCalls, 2);
    assert.equal(policy.primaryHealth(clock).rateLimited, false);
    assert.equal(notifier.pending(), 0);

    // 5) 未确认列表应记录了两条待确认告警（P0 排在 P1 前，且均标记 fallbackDelivered=true）
    const unacked = policy.listUnacked({ limit: 20 });
    assert.deepEqual(unacked.counts, { total: 2, p0: 1, p1: 1 });
    assert.equal(unacked.items[0]!.severity, 'P0');
    assert.equal(unacked.items[0]!.fallbackDelivered, true);
    const ackOne = policy.ack({ id: unacked.items[0]!.id, note: '已现场核对' }, 'raw-session-cookie-secret');
    assert.equal(ackOne.acked, 1);
    assert.deepEqual(ackOne.unackedCounts, { total: 1, p0: 0, p1: 1 });
    const recent = policy.listRecentHistory(10);
    const ackedRow = recent.find(row => row.id === unacked.items[0]!.id)!;
    assert.ok(ackedRow.ackedBy && ackedRow.ackedBy.startsWith('sess-') && !ackedRow.ackedBy.includes('raw-session-cookie-secret'));
    assert.equal(ackedRow.ackNote, '已现场核对');
  } finally {
    notifier.close();
    fallback.close();
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('备用通道安全边界（R3）：L207 磁盘身份核验与外部删档清空、防 SSRF 白名单与 DNS 私网拦截、全链路脱敏', async () => {
  // 1) 防 SSRF URL 校验
  for (const bad of [
    'http://hooks.slack.com/services/a/b/c',
    'https://hooks.slack.com:8443/services/a/b/c',
    'https://user:pass@hooks.slack.com/services/a/b/c',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/hook',
    'https://localhost/hook',
    'https://internal.local/hook',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://evil.example/webhook/123',
    'https://hooks.slack.com/',
    'https://discord.com/not-webhooks/123',
  ]) {
    assert.throws(() => validateFallbackWebhookUrl(bad), ContractError, `应拒绝 SSRF/非法 URL: ${bad}`);
  }
  assert.equal(validateFallbackWebhookUrl(SAMPLE_WEBHOOK_URL).hostname, 'hooks.slack.com');

  // 2) 私网 / 回环 / CGNAT(Tailscale) / 元数据 / IPv6 ULA / IPv4-mapped / IPv4-compatible / 6to4 / 站点本地 / NAT64 拦截
  for (const blocked of [
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.10', '100.64.0.9', '169.254.169.254', '0.0.0.0', '224.0.0.1',
    '::1', '::', '::127.0.0.1', '::169.254.169.254', '::0a00:0001',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1',
    '64:ff9b::10.0.0.1', '64:ff9b:1::1', '2002:7f00:0001::1',
  ]) {
    assert.equal(isBlockedIpAddress(blocked), true, `应拦截非公网地址 ${blocked}`);
  }
  assert.equal(isBlockedIpAddress('149.154.167.220'), false);
  assert.equal(isBlockedIpAddress('2606:4700:4700::1111'), false);

  const dir = temp();
  let clock = Date.UTC(2026, 11, 18, 8, 0, 0);
  const logs: string[] = [];
  let dnsResult: { address: string }[] = [{ address: '149.154.167.220' }];
  let fetchError: Error | null = null;
  const fallback = openAlertFallback(dir, {
    now: () => clock,
    lookupHost: async () => dnsResult,
    log: line => logs.push(line),
    fetchImpl: async () => {
      if (fetchError) throw fetchError;
      return Response.json({ ok: true });
    },
  });
  try {
    const saved = fallback.save({
      triggerOnP0: true,
      triggerOnPrimaryFailure: true,
      failureThreshold: 2,
      telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
      webhook: { enabled: true, url: SAMPLE_WEBHOOK_URL, secret: SAMPLE_WEBHOOK_SECRET },
    });
    // 严格脱敏：view() 与日志中绝不能出现任何原始 Token / Webhook 路径 / 签名密钥
    const serialized = JSON.stringify(saved) + '\n' + logs.join('\n');
    assert.ok(!serialized.includes(SAMPLE_TG_TOKEN), 'Telegram Token 绝不可回显');
    assert.ok(!serialized.includes(SAMPLE_TG_CHAT), 'Telegram 完整 Chat ID 应脱敏');
    assert.ok(!serialized.includes('SuperSecretSlackPathToken999'), 'Webhook 路径密钥绝不可回显');
    assert.ok(!serialized.includes(SAMPLE_WEBHOOK_SECRET), 'Webhook 签名密钥绝不可回显');
    assert.equal(saved.webhook.urlMasked, 'https://hooks.slack.com/…');
    assert.equal(saved.telegram.tokenHint, '****P123');
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(join(dir, ALERT_FALLBACK_FILE)).mode & 0o777, 0o600);
    }

    // 3) DNS 解析到私网地址（防 DNS 重绑定 / /etc/hosts 投毒）必须在发送前阻断！
    dnsResult = [{ address: '169.254.169.254' }];
    await assert.rejects(() => fallback.test({ channel: 'webhook' }), /防 SSRF 拦截/);
    clock += 11_000;

    // 4) 发送报错包含敏感 Token/URL 时必须彻底脱敏，且 10s 内触发测试节流（429）
    dnsResult = [{ address: '149.154.167.220' }];
    fetchError = new Error(`connect failed to https://api.telegram.org/bot${SAMPLE_TG_TOKEN}/sendMessage with ${SAMPLE_WEBHOOK_SECRET}`);
    await assert.rejects(() => fallback.test({ channel: 'telegram' }), (err: unknown) => {
      assert.ok(err instanceof ContractError && err.status === 502);
      assert.ok(!err.message.includes(SAMPLE_TG_TOKEN));
      assert.ok(!err.message.includes(SAMPLE_WEBHOOK_SECRET));
      return true;
    });
    const afterErr = JSON.stringify(fallback.view()) + '\n' + logs.join('\n');
    assert.ok(!afterErr.includes(SAMPLE_TG_TOKEN) && !afterErr.includes(SAMPLE_WEBHOOK_SECRET));
    await assert.rejects(() => fallback.test({ channel: 'telegram' }), (err: unknown) => err instanceof ContractError && err.status === 429);
    fetchError = null;

    // 5) L207：外部删除 alert-fallback.json 后，立即清空内存凭据，后续 view / save / dispatch 绝不写回旧凭据！
    unlinkSync(join(dir, ALERT_FALLBACK_FILE));
    const afterDelete = fallback.view();
    assert.equal(afterDelete.telegram.configured, false);
    assert.equal(afterDelete.webhook.configured, false);
    assert.equal(fallback.shouldDispatch({ severity: 'P0', primaryConfigured: false, primaryConsecutiveFailures: 5, primaryRateLimited: true }).send, false);
    // 删档后只改触发阈值保存，绝不能把已删除的旧 Telegram / Webhook 写回磁盘！
    fallback.save({ failureThreshold: 3 });
    const rawOnDisk = readFileSync(join(dir, ALERT_FALLBACK_FILE), 'utf8');
    assert.ok(!rawOnDisk.includes(SAMPLE_TG_TOKEN) && !rawOnDisk.includes('SuperSecretSlackPathToken999'));

    // 6) L207：损坏文件（即使含原始密钥/Token 片段）fail-closed 且绝不泄露任何密钥片段，并支持 remove({ channel: 'all' }) 安全清除恢复
    const rawCorruptWithSecrets = `{"telegram":{"botToken":${SAMPLE_TG_TOKEN}},"webhook":{"url":${SAMPLE_WEBHOOK_URL},"secret":${SAMPLE_WEBHOOK_SECRET}}`;
    writeFileSync(join(dir, ALERT_FALLBACK_FILE), rawCorruptWithSecrets, { mode: 0o600 });
    const broken = fallback.view();
    assert.equal(broken.available, false);
    assert.equal(broken.error, '备用告警通道配置文件不是合法 JSON，已拒绝加载');
    assert.ok(!JSON.stringify(broken).includes(SAMPLE_TG_TOKEN) && !JSON.stringify(broken).includes(SAMPLE_WEBHOOK_SECRET) && !JSON.stringify(broken).includes('SuperSecretSlackPathToken999'));
    assert.throws(() => fallback.save({ failureThreshold: 2 }), (err: unknown) => {
      assert.ok(err instanceof ContractError && err.status === 409);
      assert.ok(!err.message.includes(SAMPLE_TG_TOKEN) && !err.message.includes(SAMPLE_WEBHOOK_SECRET));
      return true;
    });
    const recovered = fallback.remove({ channel: 'all' });
    assert.equal(recovered.available, true);

    // 7) POSIX 权限过宽（0o644）fail-closed 拒绝加载
    if (process.platform !== 'win32') {
      fallback.save({ telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT } });
      chmodSync(join(dir, ALERT_FALLBACK_FILE), 0o644);
      const loose = fallback.view();
      assert.equal(loose.available, false);
      assert.match(loose.error ?? '', /0600/);
      unlinkSync(join(dir, ALERT_FALLBACK_FILE));
    }

    // 8) L207：符号链接拒绝读、写与删（Windows 若无符号链接权限则跳过 symlink 创建）
    const targetFile = join(dir, 'outside-target.json');
    writeFileSync(targetFile, '{}');
    let symlinkCreated = false;
    try {
      symlinkSync(targetFile, join(dir, ALERT_FALLBACK_FILE));
      symlinkCreated = true;
    } catch { /* Windows 无开发者模式/特权时可能 EPERM */ }
    if (symlinkCreated) {
      const symView = fallback.view();
      assert.equal(symView.available, false);
      assert.match(symView.error ?? '', /符号链接/);
      assert.throws(() => fallback.save({ failureThreshold: 2 }), ContractError);
      assert.throws(() => fallback.remove({ channel: 'all' }), ContractError);
    }
  } finally {
    fallback.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notify.sqlite 增量建表兼容 v0.306.0 回滚：原有六张表结构零改动，旧查询照常读写', () => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  const policy = openAlertPolicy(file, { log: () => {} });
  const settings = openAlertSettings(file, { robot: true, groups: () => new Set(Object.keys(ALERT_GROUPS) as AlertGroup[]), log: () => {} });
  const notifier = createNotifier({
    file,
    feishu: FAKE_FEISHU,
    policy,
    alertEnabled: c => settings.enabled(c),
    events: () => [],
    latestSeq: () => 0,
    log: () => {},
  });
  try {
    notifier.notify('【服务异常停止】测试回滚兼容', 'service-fault');
    policy.save({ quietMinutes: 10 });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const outboxCols = (db.prepare("PRAGMA table_info('outbox')").all() as { name: string }[]).map(c => c.name);
      assert.deepEqual(outboxCols, ['id', 'created_at', 'text', 'attempts', 'next_at', 'sent_at', 'last_error', 'repeat_key', 'guarded_due_at', 'card_json']);
      const switchCols = (db.prepare("PRAGMA table_info('alert_switches')").all() as { name: string }[]).map(c => c.name);
      assert.deepEqual(switchCols, ['category', 'enabled', 'updated_at']);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(t => t.name);
      for (const expected of ['alert_policy_config', 'alert_runtime_state', 'alert_history']) {
        assert.ok(tables.includes(expected), `应存在只加不改增量表 ${expected}`);
      }
    } finally {
      db.close();
    }
  } finally {
    notifier.close();
    settings.close();
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 会话专属鉴权矩阵：只读令牌 403、未登录 401、缺 x-pa-executor 403、会话读写 200 且响应零密钥回显', async t => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  const harness = createHarness();
  const readTokens = createReadTokens({ dir, log: () => {} });
  const { token: bearerToken } = readTokens.generate({ name: 'audit-ro', scopes: ['public', 'system', 'portfolio'] });
  const settings = openAlertSettings(file, { robot: true, groups: () => new Set<AlertGroup>(['system', 'crossex', 'cap-yt', 'funding-arb', 'token-regime', 'fundingbook', 'crowdsec']), log: () => {} });
  const policy = openAlertPolicy(file, { log: () => {} });
  const fallback = openAlertFallback(dir, {
    lookupHost: PUBLIC_DNS,
    log: () => {},
    fetchImpl: async () => Response.json({ ok: true }),
  });
  policy.recordAlert({ at: Date.now(), severity: 'P0', category: 'service-fault', title: '服务异常停止', text: '【服务异常停止】模拟待确认告警', status: 'queued', ackRequired: true });

  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: 'alert-gov-access-token',
    session: 'alert-gov-session-cookie',
    readTokens,
    log: () => {},
    views: {
      feishuAlerts: {
        view: () => settings.view(),
        save: body => settings.save(body),
        console: () => {
          const u = policy.listUnacked({ limit: 50 });
          return { policy: policy.view(), unacked: u.items, unackedCounts: u.counts, recentHistory: policy.listRecentHistory(30), fallback: fallback.view() };
        },
        policyView: () => policy.view(),
        savePolicy: body => policy.save(body),
        unacked: q => policy.listUnacked(q),
        ack: (body, sid) => policy.ack(body, sid),
        fallbackView: () => fallback.view(),
        saveFallback: body => fallback.save(body),
        testFallback: (body, signal) => fallback.test(body, signal),
        removeFallback: body => fallback.remove(body),
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const cookie = `${sessionCookieName(port)}=alert-gov-session-cookie`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    fallback.close();
    policy.close();
    settings.close();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) 未登录访问全部返回 401
  for (const path of ['/api/feishu-alerts/console', '/api/feishu-alerts/policy', '/api/feishu-alerts/unacked', '/api/feishu-alerts/fallback']) {
    assert.equal((await fetch(origin + path)).status, 401, `未登录 GET ${path} 须 401`);
  }

  // 2) 全范围只读令牌：GET /api/feishu-alerts 仅返回开关（不含备用通道/策略/未确认），所有新增会话接口一律 403！
  const roSwitches = await fetch(`${origin}/api/feishu-alerts`, { headers: { authorization: `Bearer ${bearerToken}` } });
  assert.equal(roSwitches.status, 200);
  const roBody = await roSwitches.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(roBody).sort(), ['available', 'error', 'groups', 'robot']);

  for (const [method, path, body] of [
    ['GET', '/api/feishu-alerts/console', undefined],
    ['GET', '/api/feishu-alerts/policy', undefined],
    ['POST', '/api/feishu-alerts/policy', { quietMinutes: 30 }],
    ['GET', '/api/feishu-alerts/unacked', undefined],
    ['POST', '/api/feishu-alerts/ack', { all: true }],
    ['GET', '/api/feishu-alerts/fallback', undefined],
    ['POST', '/api/feishu-alerts/fallback', { failureThreshold: 3 }],
    ['POST', '/api/feishu-alerts/fallback/test', { channel: 'telegram' }],
    ['POST', '/api/feishu-alerts/fallback/remove', { channel: 'all' }],
  ] as const) {
    const res = await fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${bearerToken}`, ...(body ? { 'content-type': 'application/json', 'x-pa-executor': '1' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 403, `只读令牌 ${method} ${path} 必须 403`);
  }

  // 3) 登录会话但缺少 x-pa-executor: 1 -> 所有 POST 返回 403 csrf
  for (const [path, body] of [
    ['/api/feishu-alerts/policy', { quietMinutes: 15 }],
    ['/api/feishu-alerts/ack', { all: true }],
    ['/api/feishu-alerts/fallback', { failureThreshold: 3 }],
    ['/api/feishu-alerts/fallback/test', { channel: 'telegram' }],
    ['/api/feishu-alerts/fallback/remove', { channel: 'all' }],
  ] as const) {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, `缺 x-pa-executor POST ${path} 必须 403`);
  }

  // 4) 合法会话 + x-pa-executor: 1 -> 完整读写闭环，响应零密钥回显
  const writeHeaders = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const saveFb = await fetch(`${origin}/api/feishu-alerts/fallback`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({
      telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
      webhook: { enabled: true, url: SAMPLE_WEBHOOK_URL, secret: SAMPLE_WEBHOOK_SECRET },
    }),
  });
  assert.equal(saveFb.status, 200);
  const saveFbText = await saveFb.text();
  assert.ok(!saveFbText.includes(SAMPLE_TG_TOKEN) && !saveFbText.includes('SuperSecretSlackPathToken999') && !saveFbText.includes(SAMPLE_WEBHOOK_SECRET));

  const testFb = await fetch(`${origin}/api/feishu-alerts/fallback/test`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ channel: 'telegram' }),
  });
  assert.equal(testFb.status, 200);

  const ackRes = await fetch(`${origin}/api/feishu-alerts/ack`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ all: true, note: '演练确认' }),
  });
  assert.equal(ackRes.status, 200);
  const ackJson = await ackRes.json() as { acked: number; unackedCounts: { total: number } };
  assert.equal(ackJson.acked, 1);
  assert.equal(ackJson.unackedCounts.total, 0);

  const consoleRes = await fetch(`${origin}/api/feishu-alerts/console`, { headers: { cookie } });
  assert.equal(consoleRes.status, 200);
  const consoleText = await consoleRes.text();
  assert.ok(!consoleText.includes(SAMPLE_TG_TOKEN) && !consoleText.includes('SuperSecretSlackPathToken999') && !consoleText.includes(SAMPLE_WEBHOOK_SECRET));
});

test('备用通道脱敏回归（P0）：Webhook 路径/查询参数子串与并发删档期间报错均彻底脱敏', async () => {
  const dir = temp();
  let clock = Date.UTC(2026, 11, 18, 9, 0, 0);
  const logs: string[] = [];
  const whUrlWithQuery = 'https://oapi.dingtalk.com/robot/send?access_token=DingSecretQueryToken777888&sign=ExtraSecret999';
  let onFetch: (() => void) | null = null;
  let errToThrow: Error | null = null;
  const fallback = openAlertFallback(dir, {
    now: () => clock,
    lookupHost: PUBLIC_DNS,
    log: line => logs.push(line),
    fetchImpl: async () => {
      onFetch?.();
      if (errToThrow) throw errToThrow;
      return Response.json({ ok: true });
    },
  });
  try {
    fallback.save({
      telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
      webhook: { enabled: true, url: whUrlWithQuery, secret: SAMPLE_WEBHOOK_SECRET },
    });
    // 1) 报错仅包含 Webhook 相对路径/query 片段与裸 Telegram token，且发送期间并发删除配置文件！
    onFetch = () => { unlinkSync(join(dir, ALERT_FALLBACK_FILE)); };
    errToThrow = new Error(
      `upstream 500 at /robot/send?access_token=DingSecretQueryToken777888 token=${SAMPLE_TG_TOKEN} sig=${SAMPLE_WEBHOOK_SECRET}`,
    );
    await assert.rejects(() => fallback.test({ channel: 'webhook' }), (err: unknown) => {
      assert.ok(err instanceof ContractError && err.status === 502);
      assert.ok(!err.message.includes('DingSecretQueryToken777888'), 'Webhook 查询密钥片段不得出现在报错中');
      assert.ok(!err.message.includes('ExtraSecret999'), 'Webhook 额外 query 密钥不得出现在报错中');
      assert.ok(!err.message.includes(SAMPLE_TG_TOKEN), '裸 Telegram Token 不得出现在报错中');
      assert.ok(!err.message.includes(SAMPLE_WEBHOOK_SECRET), '签名密钥不得出现在报错中');
      return true;
    });
    const combined = JSON.stringify(fallback.view()) + '\n' + logs.join('\n');
    assert.ok(!combined.includes('DingSecretQueryToken777888'));
    assert.ok(!combined.includes(SAMPLE_TG_TOKEN));
    assert.ok(!combined.includes(SAMPLE_WEBHOOK_SECRET));
  } finally {
    fallback.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('治理回归（P1/P2）：enqueue 抑制语义、P0 bypassPolicy 保留 Ack+兜底、静默窗优先于重启合并与冷启动边界', async () => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  let clock = Date.UTC(2026, 11, 18, 10, 0, 0);
  const postedCards: string[] = [];
  const fallbackBodies: string[] = [];
  const off = new Set(['cap-yt-fault']);

  const policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
  const fallback = openAlertFallback(dir, {
    now: () => clock,
    lookupHost: PUBLIC_DNS,
    log: () => {},
    fetchImpl: async (_url, init) => {
      fallbackBodies.push(String(init.body ?? ''));
      return Response.json({ ok: true });
    },
  });
  fallback.save({
    triggerOnP0: true,
    triggerOnPrimaryFailure: true,
    telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
  });
  const notifier = createNotifier({
    file,
    feishu: FAKE_FEISHU,
    alertEnabled: c => !off.has(c),
    policy,
    fallback,
    now: () => clock,
    fetchImpl: async (_url, init) => {
      postedCards.push(extractCardTexts(JSON.parse(String(init.body)) as Record<string, unknown>));
      return Response.json({ code: 0 });
    },
    events: () => [],
    latestSeq: () => 0,
    log: () => {},
  });
  const noRobot = createNotifier({
    file: join(dir, 'notify-norobot.sqlite'),
    feishu: null,
    alertEnabled: c => !off.has(c),
    events: () => [],
    latestSeq: () => 0,
    log: () => {},
  });
  try {
    // 1) P1-4: 默认 restartSuppressStop=true，分进程常规 SIGTERM（isUpdateRestart=false）也抑制独立停服实现 4->1
    assert.equal(policy.config().restartSuppressStop, true);
    assert.equal(policy.recordGracefulStop({ at: clock, isUpdateRestart: false }).sendStopAlert, false);
    // 手动关闭 restartSuppressStop 后：普通 SIGTERM 发送停服，升级重启（isUpdateRestart=true）仍抑制停服
    policy.save({ restartSuppressStop: false });
    assert.equal(policy.recordGracefulStop({ at: clock + 1_000, isUpdateRestart: false }).sendStopAlert, true);
    assert.equal(policy.recordGracefulStop({ at: clock + 2_000, isUpdateRestart: true }).sendStopAlert, false);

    // 2) P2-2: 冷启动（距上次优雅停服超过 120s）绝不误报 suppressedStop 或虚拟合并 1 条
    const coalescedBeforeCold = policy.view(clock).stats.restartCoalescedTotal;
    clock += 300_000;
    policy.beginStartup({ at: clock, hadCrash: false });
    assert.equal(policy.view(clock).stats.restartCoalescedTotal, coalescedBeforeCold);
    assert.deepEqual(policy.drainPendingDigests(clock + 60_000, false), [], '冷启动无启动消息时不得发出空重启摘要');

    // 3) P2-1: 静默窗开启期间重启 -> 维护静默优先于重启合并，P2 启动与重启摘要绝不泄露到飞书
    policy.save({ quietMinutes: 30, quietAllowP0: false, quietReason: '停机维护' });
    policy.recordGracefulStop({ at: clock, isUpdateRestart: true });
    clock += 3_000;
    policy.beginStartup({ at: clock, hadCrash: false });
    const quietStart = notifier.enqueue('【服务启动】交易服务已启动', { category: 'service-lifecycle' });
    assert.deepEqual(quietStart, { accepted: true, outboxId: null, suppressed: true }, '静默抑制须返回 accepted=true 避免监控模块重试风暴');
    clock += 50_000;
    await notifier.flush();
    assert.equal(postedCards.length, 0, '静默期内不得发送 P2 重启摘要');

    // 4) P1-3: P0【服务异常停止】使用 { bypassPolicy: true } 在 quietAllowP0=false 下仍穿透静默、入队 Ack、且触发备用通道；
    //    而 { bypassPolicy: true, internalNotice: true } 审计通知不入 Ack 也不触发备用通道！
    const auditId = notifier.notify('【飞书告警策略】已更新静默窗', undefined, { bypassPolicy: true, internalNotice: true });
    assert.equal(typeof auditId, 'number');
    assert.equal(policy.listUnacked({ limit: 10 }).counts.total, 0);
    assert.equal(fallbackBodies.length, 0);

    const stopFaultId = notifier.notify('【服务异常停止】写入租约已失去', 'service-fault', { bypassPolicy: true });
    assert.equal(typeof stopFaultId, 'number');
    await notifier.flush();
    assert.equal(policy.listUnacked({ limit: 10 }).counts.p0, 1, 'P0 服务异常停止必须进入未确认 Ack 列表');
    assert.equal(fallbackBodies.length, 1, 'P0 服务异常停止必须触发备用通道兜底');
    assert.match(fallbackBodies[0]!, /服务异常停止/);

    // 5) P1-1: enqueue 在类别关闭时对有机器人返回 accepted=true, suppressed=true；无机器人返回 accepted=false
    const switchedOff = notifier.enqueue('【Cap YT 监控 · 风险告警】5 分钟大额买 PT', { category: 'cap-yt-fault' });
    assert.deepEqual(switchedOff, { accepted: true, outboxId: null, suppressed: true });
    const noRobotRes = noRobot.enqueue('【Cap YT 监控 · 风险告警】5 分钟大额买 PT', { category: 'cap-yt-fault' });
    assert.deepEqual(noRobotRes, { accepted: false, outboxId: null, suppressed: true });
  } finally {
    noRobot.close();
    notifier.close();
    fallback.close();
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-B2: 备用 Webhook（飞书/钉钉/Lark/企微）对 HTTP 200 HTML/空体/缺业务码/非整数/超限(>16KiB)/读错一律判失败（fail-closed）', async () => {
  const dir = temp();
  let clock = Date.UTC(2026, 11, 19, 12, 0, 0);
  let nextResponse: () => Response = () => new Response('{"code":0}', { status: 200 });
  const fallback = openAlertFallback(dir, {
    now: () => clock,
    lookupHost: PUBLIC_DNS,
    log: () => {},
    fetchImpl: async () => nextResponse(),
  });
  try {
    fallback.save({
      triggerOnP0: true,
      triggerOnPrimaryFailure: true,
      webhook: { enabled: true, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/p1b2-fallback-test', secret: '' },
    });

    const badCases: readonly [string, () => Response][] = [
      ['HTML 200', () => new Response('<html><body>WAF Challenge</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })],
      ['空响应体 200', () => new Response('', { status: 200 })],
      ['缺少业务码字段 200', () => new Response('{}', { status: 200 })],
      ['非整数字符串业务码 200', () => new Response('{"code":"0"}', { status: 200 })],
      ['非零业务码 200', () => new Response('{"code":19021,"msg":"sign fail"}', { status: 200 })],
      ['超过 16KiB 响应体 200', () => new Response('{"code":0,"pad":"' + 'x'.repeat(20_000) + '"}', { status: 200 })],
      ['响应流读取异常 200', () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('stream broken')); } }), { status: 200 })],
    ];

    for (const [label, makeResp] of badCases) {
      nextResponse = makeResp;
      clock += 60_000;
      const dispatch = await fallback.dispatch({
        severity: 'P0',
        title: `P0 演练 ${label}`,
        text: `P0 告警正文 ${label}`,
        reason: '主飞书发送失败',
      });
      assert.equal(dispatch.delivered, false, `${label} 绝不得误判送达`);
      assert.ok(fallback.view().webhook.lastError, `${label} 须记录失败诊断`);
    }

    // Valid integer biz === 0 succeeds cleanly.
    nextResponse = () => new Response('{"code":0,"msg":"success"}', { status: 200 });
    clock += 60_000;
    const okDispatch = await fallback.dispatch({
      severity: 'P0',
      title: 'P0 正常送达',
      text: 'P0 告警正文',
      reason: '主飞书发送失败',
    });
    assert.equal(okDispatch.delivered, true);
    assert.equal(fallback.view().webhook.lastError, null);
  } finally {
    fallback.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: 飞书 429 限流退避消除 LIMIT 10 队头死锁：入队 15 条（第 1 条卡片触发 429，第 12 条为 P0），下一轮 flush() 立即经备用通道送达第 12 条且不重复投递，退避结束后主通道补发', async () => {
  const dir = temp();
  const file = join(dir, 'notify.sqlite');
  let clock = Date.UTC(2026, 11, 20, 8, 0, 0);
  let feishuCalls = 0;
  let feishuMode: '429' | 'ok' = '429';
  const feishuTexts: string[] = [];
  const fallbackCalls: { url: string; body: string }[] = [];

  const policy = openAlertPolicy(file, { now: () => clock, log: () => {} });
  policy.save({ stormWindowSec: 60, stormThreshold: 50 });
  const fallback = openAlertFallback(dir, {
    now: () => clock,
    lookupHost: PUBLIC_DNS,
    log: () => {},
    fetchImpl: async (url, init) => {
      fallbackCalls.push({ url, body: String(init.body ?? '') });
      return Response.json({ ok: true });
    },
  });
  // 关闭入队期 P0 同步兜底，确保第 12 条 P0 完全依赖主通道触发 429 后的退避兜底链路，杜绝假阳性
  fallback.save({
    triggerOnP0: false,
    triggerOnPrimaryFailure: true,
    failureThreshold: 3,
    telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
  });

  const openNotifier = () => createNotifier({
    file,
    feishu: FAKE_FEISHU,
    policy,
    fallback,
    now: () => clock,
    fetchImpl: async (_url, init) => {
      feishuCalls += 1;
      if (feishuMode === '429') {
        return new Response(JSON.stringify({ code: 11233, msg: 'rate limited' }), { status: 429 });
      }
      feishuTexts.push(extractCardTexts(JSON.parse(String(init.body)) as Record<string, unknown>));
      return Response.json({ code: 0 });
    },
    events: () => [],
    latestSeq: () => 0,
    log: () => {},
  });

  let notifier: ReturnType<typeof openNotifier> | null = openNotifier();
  try {
    // 场景 A：单条独立卡片（第 1 条）触发 429 break，队列共 15 条，第 12 条为 P0 紧急告警
    notifier.notifyCard(
      '【币种阶段异动】第 1 条独立卡片触发 429',
      buildFeishuCard({ template: 'orange', title: '币种阶段异动 #1', summary: 'card-1', elements: [cardText('card-1 正文')] }),
      'token-regime-fault',
    );
    for (let i = 2; i <= 15; i++) {
      if (i === 12) {
        notifier.notify('【服务异常停止】第 12 条 P0 写入租约已失去', 'service-fault');
      } else {
        notifier.notify(`【海力士两腿失衡·建议调平】队列第 ${i} 条偏差 ${i}%`, 'hynix-balance');
      }
    }
    assert.equal(notifier.pending(), 15);
    assert.equal(fallbackCalls.length, 0, '未发生 429 前 triggerOnP0=false 不提前发备用通道');

    // 第 1 轮 flush()：第 1 条卡片触发 429，主通道进入限流退避
    await notifier.flush();
    assert.equal(feishuCalls, 1);
    assert.equal(policy.primaryHealth(clock).rateLimited, true);

    // 下一轮 flush()（仍在退避期内）：绝不撞击飞书，第 12 条 P0 已通过备用通道送达且全队列零重复兜底
    clock += 2_000;
    await notifier.flush();
    assert.equal(feishuCalls, 1, '退避期内不得再次请求飞书');
    const p0Fallbacks = fallbackCalls.filter(call => call.body.includes('第 12 条 P0 写入租约已失去'));
    assert.equal(p0Fallbacks.length, 1, '第 12 条 P0 须立即经备用通道送达且仅投递 1 次');
    assert.match(p0Fallbacks[0]!.body, /P0 紧急/);
    assert.equal(fallbackCalls.length, 15, '15 条到期记录均应越过 LIMIT 10 队头完成单次备用兜底');

    // 退避期内继续轮询 flush()：next_at 已推进至 rateLimitedUntil，不重复触发兜底
    clock += 2_000;
    await notifier.flush();
    assert.equal(feishuCalls, 1);
    assert.equal(fallbackCalls.length, 15);

    // 退避结束后飞书恢复：主通道全量补发全部 15 条消息，不丢消息
    clock += 30_000;
    feishuMode = 'ok';
    await notifier.flush();
    await notifier.flush();
    assert.equal(notifier.pending(), 0, '退避结束后主通道应全量补发完毕');
    const joinedPrimary = feishuTexts.join('\n');
    assert.match(joinedPrimary, /card-1 正文/);
    assert.match(joinedPrimary, /第 12 条 P0 写入租约已失去/);
    assert.match(joinedPrimary, /队列第 15 条/);

    // 场景 B：主通道已处于 healthBefore.rateLimited 退避期，库内已有 15 条到期未兜底记录（第 12 条为 P0），单次 flush() 游标扫描立即送达第 12 条
    fallbackCalls.length = 0;
    feishuTexts.length = 0;
    fallback.remove({ channel: 'all' });
    for (let i = 1; i <= 15; i++) {
      if (i === 12) {
        notifier.notify('【服务异常停止】退避期积压第 12 条 P0 紧急告警', 'service-fault');
      } else {
        notifier.notify(`【海力士两腿失衡·建议调平】退避期积压第 ${i} 条`, 'hynix-balance');
      }
    }
    assert.equal(fallbackCalls.length, 0);
    policy.recordPrimaryFailure({ at: clock, rateLimited: true, retryAfterMs: 60_000, error: 'HTTP 429' });
    fallback.save({
      triggerOnP0: true,
      triggerOnPrimaryFailure: true,
      telegram: { enabled: true, botToken: SAMPLE_TG_TOKEN, chatId: SAMPLE_TG_CHAT },
    });
    const callsBeforeRateLimitedFlush = feishuCalls;
    clock += 2_000;
    await notifier.flush();
    assert.equal(feishuCalls, callsBeforeRateLimitedFlush, 'healthBefore.rateLimited 分支不请求飞书');
    assert.equal(
      fallbackCalls.filter(call => call.body.includes('退避期积压第 12 条 P0 紧急告警')).length,
      1,
      'healthBefore.rateLimited 单轮 flush() 须游标扫描越过前 10 条立即送达第 12 条 P0',
    );
    assert.equal(fallbackCalls.length, 15);
    clock += 2_000;
    await notifier.flush();
    assert.equal(fallbackCalls.length, 15, '再次 flush() 不重复投递备用通道');

    clock += 60_000;
    await notifier.flush();
    await notifier.flush();
    assert.equal(notifier.pending(), 0);
    assert.match(feishuTexts.join('\n'), /退避期积压第 12 条 P0 紧急告警/);
  } finally {
    notifier?.close();
    fallback.close();
    policy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-2: notify.sqlite 与 notify-monitor.sqlite 全部连接均设置 journal_size_limit=4194304，且复用既有轮询周期执行 PASSIVE WAL 检查点', async () => {
  const dir = temp();
  let clock = Date.UTC(2026, 11, 20, 9, 0, 0);
  const mainDb = new DatabaseSync(':memory:');
  mainDb.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY)');
  const lifecycle = createServiceLifecycle();
  try {
    const alerts = createAlertInfra({
      dir,
      lifecycle,
      log: () => {},
      db: mainDb,
      executor: {} as AlertInfraInput['executor'],
      config: { host: null, port: 0, secretsFile: '', budget: { limitPerMinute: 1 }, monitor: {} } as unknown as AlertInfraInput['config'],
      secrets: {
        accounts: new Map(),
        feishu: FAKE_FEISHU,
        feishuMonitor: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/monitor-hook-token', secret: null },
      },
      hasOptionsIv: false,
      hasApyx: false,
      hasFundingArb: true,
      hasTokenRegime: true,
      notifyFetch: async () => Response.json({ code: 0 }),
      createNotifier: opts => createNotifier({ ...opts, now: () => clock, log: () => {} }),
      createSummary: opts => createSummary({ ...opts, now: () => clock, log: () => {} }),
      chainArbNotificationExpiry: () => null,
      alertGroups: () => new Set(Object.keys(ALERT_GROUPS) as AlertGroup[]),
    });

    assert.ok(alerts.monitorOutbox, '应开启独立 notify-monitor.sqlite 连接');
    assert.equal(alerts.notifier.journalSizeLimitBytes(), 4_194_304, 'notify.sqlite outbox 连接须设 4 MiB WAL 上限');
    assert.equal(alerts.monitorOutbox!.journalSizeLimitBytes(), 4_194_304, 'notify-monitor.sqlite 连接须设 4 MiB WAL 上限');
    assert.equal(alerts.summary.journalSizeLimitBytes(), 4_194_304, 'notify.sqlite summary 连接须设 4 MiB WAL 上限');
    assert.equal(alerts.alertSettings.journalSizeLimitBytes(), 4_194_304, 'notify.sqlite alertSettings 连接须设 4 MiB WAL 上限');

    alerts.notifier.notify('【服务启动】WAL 检查点验证', 'service-lifecycle');
    alerts.monitorOutbox!.notify('【永续行情提示】行情队列 WAL 检查点验证');
    await alerts.notifier.flush();
    await alerts.monitorOutbox!.flush();

    // 推进 10 分钟，复用既有 flush() / tick() 轮询即可触发 PASSIVE 检查点，无需新建独立高频定时器
    clock += 10 * 60_000;
    await alerts.notifier.flush();
    await alerts.monitorOutbox!.flush();
    await alerts.summary.tick();

    const mainCp = alerts.notifier.checkpointPassive();
    const monitorCp = alerts.monitorOutbox!.checkpointPassive();
    assert.equal(mainCp.ok, true);
    assert.equal(mainCp.busy, 0);
    assert.equal(monitorCp.ok, true);
    assert.equal(monitorCp.busy, 0);
  } finally {
    await lifecycle.closeAll();
    mainDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
