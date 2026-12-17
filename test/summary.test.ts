import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FIRST_SUMMARY_MS, createSummary, summaryCard, type SummaryInput, type SummaryModule } from '../src/service/summary.ts';
import { OPTIONS_STALE_MS, oilJobCounts, oilSection, optionsSection, readSection } from '../src/service/summary-modules.ts';
import { OPTIONS_START_REASONS } from '../src/service/options.ts';
import { activeConfig, type ServiceConfig } from '../src/service/config.ts';

const NOW = Date.UTC(2026, 10, 13, 12, 0, 0);
/** A section that is always there unless a test leaves it out: the schedule only sends a card with at least one. */
const OIL = oilSection({ accounts: [{ venue: 'binance', receivedAt: NOW - 5_000, error: null }], jobs: { unfinished: 0, review: 0 } });
const input = (modules: SummaryModule[] = [OIL]): SummaryInput => ({ intervalMinutes: 60, modules });
const texts = (card: Record<string, unknown>): string[] => {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') { const value = node as Record<string, unknown>; if (value.tag === 'plain_text') out.push(String(value.content)); Object.values(value).forEach(walk); }
  };
  walk(card);
  return out;
};

test('定时摘要排程：启动后约 2 分钟第一张，之后按间隔；停机错过的周期不补发；发送失败重试 3 次后放弃本期', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-summary-'));
  let clock = NOW, fail = false;
  const posts: { url: string; body: Record<string, unknown> }[] = [], lines: string[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(fail ? { code: 9499, msg: 'bad' } : { code: 0 }), { status: 200 });
  };
  const robot = { secret: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/timed1234', secret: 'sig' }, kind: 'scheduled' as const };
  const open = (minutes = 60) => createSummary({ file: join(dir, 'notify.sqlite'), intervalMinutes: minutes, robot, collect: () => input(), now: () => clock, fetchImpl, log: line => lines.push(line) });
  try {
    let summary = open();
    await summary.tick();
    assert.equal(posts.length, 0);
    clock += FIRST_SUMMARY_MS;
    await summary.tick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.body.msg_type, 'interactive');
    assert.equal(typeof posts[0]!.body.sign, 'string', '带签名');
    assert.equal((posts[0]!.body.card as { schema: string }).schema, '2.0');
    await summary.tick();
    assert.equal(posts.length, 1, '本期只发一次');
    assert.equal(summary.status().nextDueAt, NOW + FIRST_SUMMARY_MS + 3_600_000);
    // Down for three hours: one card on the way back (after the same start delay as a fresh schedule, so the numbers
    // are read by then), the next on the period grid.
    summary.close();
    clock += 3 * 3_600_000 + 10_000;
    summary = open();
    await summary.tick();
    assert.equal(posts.length, 1, '刚启动不发');
    clock += FIRST_SUMMARY_MS;
    await summary.tick();
    assert.equal(posts.length, 2);
    assert.equal(summary.status().nextDueAt, NOW + FIRST_SUMMARY_MS + 4 * 3_600_000);
    // Failures: retried a minute apart, then the period is given up.
    clock = NOW + FIRST_SUMMARY_MS + 4 * 3_600_000; fail = true;
    for (let i = 0; i < 3; i++) { await summary.tick(); clock += 60_000; }
    assert.equal(posts.length, 5);
    assert.match(summary.status().lastError!, /code 9499/);
    assert.equal(summary.status().nextDueAt, NOW + FIRST_SUMMARY_MS + 5 * 3_600_000);
    assert.ok(lines.some(line => /本期不再重试/.test(line)));
    // A changed interval starts over one interval from now; 0 turns it off.
    summary.close();
    summary = open(30);
    assert.equal(summary.status().nextDueAt, clock + 30 * 60_000);
    // Without module sections a period passes without a post.
    summary.close();
    clock += 30 * 60_000;
    summary = createSummary({ file: join(dir, 'notify.sqlite'), intervalMinutes: 30, robot, collect: () => input([]), now: () => clock, fetchImpl });
    clock += FIRST_SUMMARY_MS;
    await summary.tick();
    assert.equal(posts.length, 5);
    assert.equal(summary.status().nextDueAt, clock + 28 * 60_000);
    // A clock that jumped ahead and came back starts the grid over instead of waiting out the jump.
    clock -= 5 * 3_600_000;
    await summary.tick();
    assert.equal(posts.length, 5);
    assert.equal(summary.status().nextDueAt, clock + 30 * 60_000);
    summary.close();
    summary = open(0);
    clock += 10 * 3_600_000;
    await summary.tick();
    assert.equal(posts.length, 5);
    assert.deepEqual([summary.status().enabled, summary.status().nextDueAt], [false, null]);
    summary.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('定时摘要排程：页面设置的间隔优先于 config.json 并在重启后保留；立即发送一张；换机器人后约 2 分钟先发一张；v0.10.0 的表照常升级', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-summary-page-'));
  const file = join(dir, 'notify.sqlite');
  let clock = NOW;
  const posts: string[] = [], lines: string[] = [];
  const fetchImpl = async (url: string) => { posts.push(url); return new Response(JSON.stringify({ code: 0 }), { status: 200 }); };
  const robotOf = (kind: 'scheduled' | 'event') => ({ secret: { webhook: `https://open.feishu.cn/open-apis/bot/v2/hook/${kind}1234`, secret: null }, kind });
  const open = (minutes: number, kind: 'scheduled' | 'event' | null) => createSummary({ file, intervalMinutes: minutes, robot: kind ? robotOf(kind) : null, collect: () => input(), now: () => clock, fetchImpl, log: line => lines.push(line) });
  try {
    // A v0.10.0 table (without the new columns) with a card sent through the alert robot.
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE summary_schedule (id INTEGER PRIMARY KEY CHECK (id = 1), next_due_at INTEGER NOT NULL, interval_ms INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, last_sent_at INTEGER, last_error TEXT, last_error_at INTEGER);
      INSERT INTO summary_schedule (id, next_due_at, interval_ms, last_sent_at) VALUES (1, ${NOW + 3_000_000}, 3600000, ${NOW - 600_000});`);
    old.close();
    // The scheduled robot is new to this schedule: a card about 2 minutes after the start rather than at the old due time.
    let summary = open(60, 'scheduled');
    assert.equal(summary.status().nextDueAt, NOW + FIRST_SUMMARY_MS);
    clock += FIRST_SUMMARY_MS;
    await summary.tick();
    assert.deepEqual(posts, ['https://open.feishu.cn/open-apis/bot/v2/hook/scheduled1234']);
    assert.equal(summary.status().lastSentRobot, 'scheduled');
    // The page's interval: next card one interval from now, kept over config.json after a restart.
    assert.throws(() => summary.setInterval(1441), /15–1440/);
    assert.throws(() => summary.setInterval(10), /15–1440/);
    assert.throws(() => summary.setInterval(1.5), /整数/);
    let status = summary.setInterval(15);
    assert.deepEqual([status.intervalMinutes, status.minIntervalMinutes, status.fromPage, status.configIntervalMinutes, status.nextDueAt], [15, 15, true, 60, clock + 15 * 60_000]);
    assert.ok(lines.some(line => line.includes('页面改为 15 分钟')));
    summary.close();
    clock += 60_000;
    summary = open(60, 'scheduled');
    status = summary.status();
    assert.deepEqual([status.intervalMinutes, status.fromPage, status.nextDueAt], [15, true, clock + 14 * 60_000]);
    // A card now: sent on the next look once the start-up minutes are over; the periods count from it.
    clock += FIRST_SUMMARY_MS;
    summary.sendNow();
    await summary.tick();
    assert.equal(posts.length, 2);
    assert.equal(summary.status().nextDueAt, clock + 15 * 60_000);
    // Off from the page: nothing is sent, and a card on demand is refused.
    summary.setInterval(0);
    assert.equal(summary.status().enabled, false);
    assert.throws(() => summary.sendNow(), /已关闭/);
    clock += 24 * 3_600_000;
    await summary.tick();
    assert.equal(posts.length, 2);
    summary.close();
    // Without a robot a card on demand is refused too.
    summary = open(60, null);
    assert.throws(() => summary.sendNow(), /未配置飞书机器人/);
    summary.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('定时摘要排程：发送途中页面改间隔不被覆盖、再点立即发送不重复；卡片写实际间隔；从关闭或换机器人启用时约 2 分钟先发一张', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-summary-race-'));
  const file = join(dir, 'notify.sqlite');
  let clock = NOW;
  const bodies: string[] = [];
  let release: (() => void) | null = null;
  const fetchImpl = async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    if (bodies.length === 1) await new Promise<void>(resolve => { release = resolve; });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };
  const robot = (kind: 'scheduled' | 'event') => ({ secret: { webhook: `https://open.feishu.cn/open-apis/bot/v2/hook/${kind}1234`, secret: null }, kind });
  const open = (minutes: number, kind: 'scheduled' | 'event' = 'scheduled') => createSummary({ file, intervalMinutes: minutes, robot: robot(kind), collect: () => input(), now: () => clock, fetchImpl, log: () => undefined });
  try {
    let summary = open(60);
    clock += FIRST_SUMMARY_MS;
    const sending = summary.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bodies.length, 1);
    // While the first card is on its way: the page's interval and a second "send now" that is the same card.
    summary.setInterval(20);
    const asked = summary.sendNow();
    assert.equal(asked.nextDueAt, clock + 20 * 60_000, '发送途中再点立即发送不另排一张');
    release!();
    await sending;
    let status = summary.status();
    assert.deepEqual([status.intervalMinutes, status.nextDueAt, status.lastSentAt, status.lastSentRobot], [20, clock + 20 * 60_000, clock, 'scheduled'], '发送结束不覆盖页面改的排期');
    // The card names the interval in effect.
    summary.sendNow();
    summary.sendNow();
    await summary.tick();
    await summary.tick();
    assert.equal(bodies.length, 2, '连点两次只发一张');
    assert.match(bodies[1]!, /每 20 分钟/);
    // Off, then on again through config.json with a new robot after a restart: like a fresh schedule.
    summary.setInterval(0);
    summary.close();
    summary = createSummary({ file, intervalMinutes: 60, robot: robot('event'), collect: () => input(), now: () => clock, fetchImpl });
    status = summary.status();
    assert.deepEqual([status.enabled, status.fromPage], [false, true], '页面关闭后以页面为准');
    summary.close();
    // A schedule stored as off (config 0 before) that config.json now turns on starts about 2 minutes after the start.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec('UPDATE summary_schedule SET page_interval_ms = NULL, interval_ms = 0');
    db.close();
    summary = open(60, 'event');
    assert.equal(summary.status().nextDueAt, clock + FIRST_SUMMARY_MS);
    summary.close();
    // A new robot together with a new interval also starts about 2 minutes after the start.
    summary = open(30, 'scheduled');
    assert.equal(summary.status().nextDueAt, clock + FIRST_SUMMARY_MS);
    summary.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('定时摘要发送失败与历史状态：剥离异常文本里的地址与令牌', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-summary-redact-'));
  const file = join(dir, 'notify.sqlite');
  let clock = NOW;
  const logs: string[] = [];
  const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret987654';
  const open = () => createSummary({
    file, intervalMinutes: 60, robot: { secret: { webhook, secret: null }, kind: 'scheduled' },
    collect: () => input(), now: () => clock, log: line => logs.push(line),
    fetchImpl: async () => { throw new Error(`post ${webhook} failed with vr-token=secret-vr`); },
  });
  try {
    let summary = open();
    clock += FIRST_SUMMARY_MS;
    await summary.tick();
    const status = summary.status();
    assert.ok(status.lastError && !status.lastError.includes('secret987654') && !status.lastError.includes('secret-vr'), status.lastError ?? '');
    assert.match(status.lastError!, /\[URL\].*vr-token=\[隐藏\]/);
    assert.ok(logs.some(line => line.includes('[URL]') && !line.includes('secret987654')));
    summary.close();

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      const stored = db.prepare('SELECT last_error FROM summary_schedule WHERE id = 1').get() as { last_error: string };
      assert.ok(!stored.last_error.includes('secret987654') && !stored.last_error.includes('secret-vr'));
      db.prepare('UPDATE summary_schedule SET last_error = ? WHERE id = 1').run(`legacy error ${webhook}`);
    } finally { db.close(); }

    summary = open();
    assert.equal(summary.status().lastError, 'legacy error [URL]');
    summary.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('定时摘要卡片：仅原油、仅期权、混合时各模块段只列状态、最后成功读取时间与任务数；过期与读取失败明确标注', () => {
  const oil = oilSection({ accounts: [{ venue: 'binance', receivedAt: NOW - 5_000, error: null }, { venue: 'bybit', receivedAt: NOW - 8_000, error: null }], jobs: { unfinished: 1, review: 0 } });
  // Oil only: the section and the date line only.
  const oilCard = summaryCard(input([oil]), NOW);
  assert.deepEqual(oilCard.config, { summary: { content: '定时运行摘要' } });
  const oilOnly = texts(oilCard);
  assert.deepEqual(oilOnly, ['运行摘要', '11-13 20:00:00 UTC+8', '原油  |  运行中', '最后成功读取 11-13 19:59:52 UTC+8（8 秒前）',
    '未结束任务 1 · 待人工核对 0（含海力士、金油与原生跨所任务，四腿按组计；待人工核对的任务已结束，不在未结束之内）', 'UTC 日期 2026-11-13 · 每 60 分钟']);
  // Options only, not started: the reason, and the read time and counts unknown rather than zero.
  const down = optionsSection({ running: () => undefined, problem: () => ({ reason: 'unreachable' }) });
  const optionsOnly = texts(summaryCard(input([down]), NOW));
  assert.equal(optionsOnly[0], '运行摘要');
  assert.ok(optionsOnly.includes(`期权  |  未启动：${OPTIONS_START_REASONS.unreachable}`), optionsOnly.join('\n'));
  assert.ok(optionsOnly.includes('最后成功读取 未知') && optionsOnly.includes('未结束任务 未知 · 待人工核对 未知'));
  // Options running with its last good reconciliation long ago and the latest one failing.
  const tasks = [{ status: 'running' as const }, { status: 'recovery_needed' as const }, { status: 'completed' as const }];
  const stale = optionsSection({ running: () => ({ engine: { stateView: () => ({ tasks, reconciliation: { error: '读取超时', lastSuccessAt: NOW - 600_000, pendingOrders: 2 } }) } }), problem: () => null });
  assert.equal(OPTIONS_STALE_MS, 45_000);
  // Mixed: the sections in order, one failed section beside a normal one, the date line last; no ASTER parts.
  const mixedCard = summaryCard({ ...input([readSection('原油', () => { throw new Error('jobs 表读不出'); }), stale]), extraLines: ['附加一行'] }, NOW);
  assert.equal((mixedCard.body as { elements: { tag: string }[] }).elements.filter(element => element.tag === 'hr').length, 2, '两段之间一条分隔线，日期行前一条');
  const mixed = texts(mixedCard);
  assert.equal(mixed[0], '运行摘要');
  assert.deepEqual(mixed.slice(-2), ['附加一行', 'UTC 日期 2026-11-13 · 每 60 分钟']);
  assert.ok(!mixed.some(line => /ASTER|配对|USD1|推送|API/.test(line)), mixed.join('\n'));
  const at = (line: string) => mixed.indexOf(line);
  assert.ok(at('原油  |  读取失败') < at('期权  |  运行中'));
  assert.ok(mixed.includes('摘要读取失败：jobs 表读不出'));
  assert.ok(mixed.includes('期权  |  运行中'));
  assert.ok(mixed.includes('数据过期：最后成功读取 11-13 19:50:00 UTC+8（10 分钟前）'), mixed.join('\n'));
  assert.ok(mixed.includes('最近一次读取失败：读取超时'));
  assert.ok(mixed.includes('未结束任务 2 · 待人工核对 1（未确认委托 2 笔）'));
  assert.ok(!mixed.some(line => /期权.*(USD|USDT)/.test(line)), '模块段不列金额');
  // Oil: one account never read leaves the section without a read time; a failed account read is named.
  const unread = texts(summaryCard(input([oilSection({ accounts: [{ venue: 'binance', receivedAt: NOW - 60_000, error: null }, { venue: 'okx', receivedAt: null, error: '签名错误' }], jobs: { unfinished: 0, review: 2 } })]), NOW));
  assert.ok(unread.includes('尚未成功读取') && unread.includes('最近一次读取失败：OKX 签名错误') && unread.includes('未结束任务 0 · 待人工核对 2（含海力士、金油与原生跨所任务，四腿按组计；待人工核对的任务已结束，不在未结束之内）'));
  assert.ok(texts(summaryCard(input([oilSection({ accounts: [{ venue: 'binance', receivedAt: NOW - 46_000, error: null }], jobs: { unfinished: 0, review: 0 } })]), NOW)).some(line => line.startsWith('数据过期：最后成功读取')), '超过 3 轮持仓读取即过期');
});

test('定时摘要模块段：原油任务数四腿按组计、只计未确认的待人工任务；关闭的模块不在配置里', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, final INTEGER NOT NULL, json TEXT NOT NULL)');
    const add = (id: string, status: string, final: number, json: Record<string, unknown>) => db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?)').run(id, status, final, JSON.stringify({ id, status, acknowledgedAt: null, ...json }));
    add('a', 'running', 0, { group: { id: 'g1', index: 0, peer: 'b' } });
    add('b', 'running', 0, { group: { id: 'g1', index: 1, peer: 'a' } });
    add('c', 'accepted', 0, {});
    add('d', 'attention', 1, {});
    add('e', 'attention', 1, { acknowledgedAt: NOW });
    add('f', 'attention', 1, { group: { id: 'g2', index: 0, peer: 'h' } });
    add('h', 'attention', 1, { group: { id: 'g2', index: 1, peer: 'f' } });
    add('i', 'completed', 1, {});
    assert.deepEqual(oilJobCounts(db), { unfinished: 2, review: 2 });
  } finally { db.close(); }
  // A module named in disabledModules is dropped from the config the service runs on, so main.ts has no section for it.
  const config = { port: 1, budget: { limitPerMinute: 1, adlReserve: 0 }, secretsFile: 'x', pairs: [], oil: { accounts: [] }, options: {}, disabledModules: ['oil'] } as unknown as ServiceConfig;
  const active = activeConfig(config);
  assert.equal(active.oil, undefined);
  assert.ok(active.options);
});

test('定时摘要排程：有原油或期权段时照常发送，日志写模块名；没有模块段时跳过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-summary-modules-'));
  let clock = NOW;
  const bodies: string[] = [], lines: string[] = [];
  const fetchImpl = async (_url: string, init: RequestInit) => { bodies.push(String(init.body)); return new Response(JSON.stringify({ code: 0 }), { status: 200 }); };
  const robot = { secret: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/modules1234', secret: null }, kind: 'scheduled' as const };
  const oil = oilSection({ accounts: [{ venue: 'binance', receivedAt: NOW, error: null }], jobs: { unfinished: 0, review: 0 } });
  let current: SummaryInput = input([]);
  const summary = createSummary({ file: join(dir, 'notify.sqlite'), intervalMinutes: 60, robot, collect: () => current, now: () => clock, fetchImpl, log: line => lines.push(line) });
  try {
    clock += FIRST_SUMMARY_MS;
    current = input([]);
    await summary.tick();
    assert.equal(bodies.length, 0, '没有模块段不发');
    clock += 3_600_000;
    current = input([oil]);
    await summary.tick();
    assert.equal(bodies.length, 1);
    assert.match(bodies[0]!, /原油  \|  运行中/);
    assert.ok(lines.includes('定时运行摘要已发送（原油，定时机器人）'), lines.join('\n'));
    clock += 3_600_000;
    current = input([readSection('期权', () => { throw new Error('状态读不出'); })]);
    await summary.tick();
    assert.equal(bodies.length, 2, '单个模块读取失败照常发送');
    assert.match(bodies[1]!, /摘要读取失败：状态读不出/);
    clock += 3_600_000;
    current = input([oil, optionsSection({ running: () => undefined, problem: () => null })]);
    await summary.tick();
    assert.equal(bodies.length, 3);
    assert.ok(lines.includes('定时运行摘要已发送（原油、期权，定时机器人）'), lines.join('\n'));
  } finally { summary.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('定时摘要防限流：旧库/旧配置低于 15 分钟启动平滑按 15 分钟执行；遇飞书 code 11233 指数退避至少 5 分钟', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-summary-ratelimit-'));
  const file = join(dir, 'notify.sqlite');
  let clock = NOW;
  const calls: number[] = [], lines: string[] = [];
  let mode: '11233' | '429' | 'ok' = '11233';
  const fetchImpl = async () => {
    calls.push(clock);
    if (mode === '11233') return new Response(JSON.stringify({ code: 11233, msg: 'chat rate limit' }), { status: 200 });
    if (mode === '429') return new Response(JSON.stringify({ code: 11233, msg: 'too many requests' }), { status: 429, headers: { 'retry-after': '420' } });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };
  const robot = { secret: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/rl1234', secret: null }, kind: 'scheduled' as const };
  let summary: ReturnType<typeof createSummary> | null = null;
  try {
    // 模拟旧版 config.json 写了 10 分钟：启动不拒，平滑提升至 15 分钟。
    summary = createSummary({ file, intervalMinutes: 10, robot, collect: () => input(), now: () => clock, fetchImpl, log: line => lines.push(line) });
    assert.equal(summary.status().intervalMinutes, 15);
    assert.ok(lines.some(line => /低于安全下限 15 分钟/.test(line)));
    clock += FIRST_SUMMARY_MS;
    await summary.tick();
    assert.equal(calls.length, 1);
    assert.ok(lines.some(line => /触发飞书限流.*退避 5 分钟/.test(line)));
    // 1 分钟后不应像普通错误那样立即重试，必须等待 5 分钟退避窗
    clock += 60_000;
    await summary.tick();
    assert.equal(calls.length, 1);
    assert.equal(summary.status().rateLimitedUntil, NOW + FIRST_SUMMARY_MS + 5 * 60_000);
    // 到达 5 分钟后第二次仍遇 HTTP 429 + Retry-After=420s -> 按 max(10m, 7m) = 10 分钟退避
    mode = '429';
    clock = NOW + FIRST_SUMMARY_MS + 5 * 60_000;
    await summary.tick();
    assert.equal(calls.length, 2);
    assert.equal(summary.status().rateLimitedUntil, clock + 10 * 60_000);
    // 恢复成功后清空限流状态
    mode = 'ok';
    clock += 10 * 60_000;
    await summary.tick();
    assert.equal(calls.length, 3);
    assert.equal(summary.status().rateLimitedUntil, null);
  } finally {
    summary?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
