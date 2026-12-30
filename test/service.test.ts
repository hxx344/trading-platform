// The service: operator files, the Feishu outbox and the wired executor on the ASTER stand-in.
// ASTER stand-in. The ASTER pairs (transfers, ADL, the pair unwind) are retired (docs/pair-removal.md): an old config.json
// with `pairs` still starts, and none of their routes, loops, streams or alerts come back.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.ts';
import { AsterClient, RequestBudget } from '../src/aster/client.ts';
import { parseServiceConfig, parseServiceSecrets, resolveDexRuntimeMode, type ServiceConfig, type ServiceSecrets } from '../src/service/config.ts';
import { createNotifier, describeEvent, feishuSign, type EventRow } from '../src/service/feishu.ts';
import { buildFeishuCard, cardText } from '../src/service/feishu-card.ts';
import { runUserStream, STREAM_BASE, type SocketLike } from '../src/service/stream.ts';
import { wireService } from '../src/service/main.ts';
import { planImport } from '../src/service/import-workbench.ts';
import { moduleStates } from '../src/service/module-switch.ts';
import { FakeAster, LONG, MAIN, SHORT, json } from './aster-fake.ts';

const APP = { index: Buffer.from('<!doctype html><title>统一交易平台 · ASTER</title><script type="module" src="/assets/app-1.js"></script>'), assets: new Map([['app-1.js', { body: Buffer.from('void 0;'), type: 'text/javascript; charset=utf-8' }]]) };

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-service-'));
const secretsRaw = { accounts: { main: MAIN, a: LONG, b: SHORT } };
const configRaw = (extra: Record<string, unknown> = {}) => ({ secretsFile: '/etc/tp/secrets.json', ...extra });
/** What an upgraded server still has in config.json: the retired pair and its ADL reserve (docs/pair-removal.md). */
const legacyRaw = () => configRaw({ pairs: [{ id: 'p1', main: 'main', long: 'a', short: 'b' }], budget: { limitPerMinute: 900, adlReserve: 200 } });
function cardPlainTexts(node: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      if (rec.tag === 'plain_text' && typeof rec.content === 'string') out.push(rec.content);
      Object.values(rec).forEach(walk);
    }
  };
  walk(node);
  return out;
}

function extractCardAlerts(payload: Record<string, unknown>): string[] {
  if (payload.msg_type !== 'interactive') return [];
  const card = payload.card as { header?: { title?: { content?: string } }; body?: { elements?: { tag?: string; text?: { content?: string } }[] } };
  const elements = card.body?.elements ?? [];
  if (elements.some(e => e.tag === 'hr')) {
    const sections: string[] = [];
    let current: string[] = [];
    const flush = () => {
      if (!current.length) return;
      const [head, ...rest] = current;
      sections.push(head === '平台通知' ? rest.join('\n') : `【${head}】${rest.join('\n')}`);
      current = [];
    };
    for (const el of elements) {
      if (el.tag === 'hr') flush();
      else if (el.text?.content) current.push(el.text.content);
    }
    flush();
    return sections;
  }
  const title = card.header?.title?.content ?? '';
  const body = elements.map(e => e.text?.content).filter((s): s is string => typeof s === 'string').join('\n');
  return [title && title !== '平台通知' ? `【${title}】${body}` : body];
}

test('服务配置：默认端口与请求额度，未知字段拒绝；密钥文件须覆盖用到的账户', () => {
  const config = parseServiceConfig(configRaw());
  assert.equal(config.port, 4720);
  assert.deepEqual(config.budget, { limitPerMinute: 1200 });
  assert.throws(() => parseServiceConfig({ ...configRaw(), secretsFile: 'relative.json' }), /绝对路径/);
  assert.throws(() => parseServiceConfig({ ...configRaw(), extra: 1 }), /不支持的字段/);
  assert.throws(() => parseServiceConfig({ ...configRaw(), budget: { limitPerMinute: 1200, extra: 1 } }), /不支持的字段/);

  const secrets = parseServiceSecrets({ ...secretsRaw, feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdef12-3456', secret: 's3cret' } }, ['main', 'a', 'b']);
  assert.equal(secrets.accounts.get('a')!.user, LONG.user);
  assert.deepEqual(secrets.feishu, { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdef12-3456', secret: 's3cret' });
  assert.throws(() => parseServiceSecrets(secretsRaw, ['main', 'a', 'c']), /缺少账户 c/);
  assert.throws(() => parseServiceSecrets({ accounts: { main: MAIN, a: MAIN } }, []), /同一个钱包/);
  assert.throws(() => parseServiceSecrets({ ...secretsRaw, feishu: { webhook: 'http://example.com/hook' } }, []), /飞书/);
  // A key that does not derive the signer is named by account, never quoted.
  const wrong = { ...LONG, signer: SHORT.signer };
  assert.throws(() => parseServiceSecrets({ accounts: { a: wrong } }, ['a']), (error: unknown) => error instanceof Error && /账户 a/.test(error.message) && !error.message.includes(LONG.privateKey.slice(2, 12)));
  assert.throws(() => parseServiceSecrets({ accounts: { 'unexpected-account-field': wrong } }, []),
    (error: unknown) => error instanceof Error && error.message.includes('signer') && !error.message.includes('unexpected-account-field'));
});

function setup() {
  const fake = new FakeAster();
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 2_100 }), fetchImpl: fake.fetch });
  return { fake, client };
}

test('飞书告警：事件转消息，同一委托只发一次，已下线配对的旧事件不成文，未送达的按退避重发，签名按飞书规则', async () => {
  const dir = tempDir();
  try {
    let clock = 1_800_000_000_000, seq = 0;
    const log: EventRow[] = [];
    const add = (type: string, detail: Record<string, unknown>, jobId = 'job-0000-1111') => log.push({ seq: ++seq, type, at: clock, json: JSON.stringify(detail), jobId });
    add('operation-mismatch', { op: 'op-old' });
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    let failing = true;
    const lines: string[] = [];
    const notifier = createNotifier({
      file: join(dir, 'notify.sqlite'), events: (after, limit) => log.filter(row => row.seq > after).slice(0, limit), latestSeq: () => seq,
      now: () => clock, log: line => lines.push(line),
      feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh', secret: 'sec' },
      fetchImpl: async (url, init) => {
        posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return failing ? json({ code: 19021, msg: 'sign match fail' }) : json({ code: 0, msg: 'success' });
      },
    });
    // The event from before the notifier existed is not replayed.
    notifier.poll();
    assert.equal(notifier.pending(), 0);

    add('operation-mismatch', { op: 'op-1' });
    add('operation-mismatch', { op: 'op-1' });
    // A pair event an older version left in the log makes no message.
    add('transfer-sent', { pair: 'p1', transfer: 'abcdef1234', state: 'unknown' });
    add('adl-incident-blocked', { incident: 'inc-1', reason: '挂单未结束' });
    add('four-leg-halted', { by: 'job-peer-2222', reason: '另一所失败' });
    notifier.poll();
    assert.equal(notifier.pending(), 2);
    await notifier.flush();
    assert.equal(posts.length, 1);
    const sent = posts[0]!.body as { timestamp: string; sign: string; msg_type: string; card: { schema: string; header: { template: string } } };
    assert.equal(sent.msg_type, 'interactive');
    assert.equal(sent.card.schema, '2.0');
    assert.equal(sent.card.header.template, 'red');
    assert.equal(sent.sign, feishuSign(Number(sent.timestamp), 'sec'));
    const rendered = cardPlainTexts(sent.card).join('\n');
    assert.match(rendered, /委托待人工核对[\s\S]*四腿另一任务已暂停[\s\S]*另一所失败/);
    assert.doesNotMatch(rendered, /划转|ADL|配对/);
    assert.ok(lines.some(line => /飞书发送失败：.*19021/.test(line)));
    // Backed off: not due again at once.
    await notifier.flush();
    assert.equal(posts.length, 1);
    failing = false;
    clock += 5_000;
    await notifier.flush();
    assert.equal(posts.length, 2);
    assert.equal(notifier.pending(), 0);

    // The same order again, even much later, is not posted again; another one is.
    clock += 30 * 60_000;
    add('operation-mismatch', { op: 'op-1' });
    notifier.poll();
    assert.equal(notifier.pending(), 0);
    add('operation-mismatch', { op: 'op-2' });
    notifier.poll();
    assert.equal(notifier.pending(), 1);

    // An event whose insert fails is not counted as posted: the cursor stays and the next poll queues it, once.
    const texts = () => (db => { try { return (db.prepare('SELECT text FROM outbox ORDER BY id').all() as { text: string }[]).map(row => row.text); } finally { db.close(); } })(new DatabaseSync(join(dir, 'notify.sqlite')));
    const outboxDb = new DatabaseSync(join(dir, 'notify.sqlite'));
    const breakOutbox = (broken: boolean) => outboxDb.exec(broken ? "CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;" : 'DROP TRIGGER fail_outbox');
    try {
      add('operation-mismatch', { op: 'op-3' }, 'job-3333-4444');
      breakOutbox(true);
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      assert.equal(notifier.pending(), 1, '入队失败不算已发');
      breakOutbox(false);
      notifier.poll(); notifier.poll();
      assert.equal(notifier.pending(), 2);
      assert.match(texts().at(-1)!, /^【委托待人工核对】任务 job-3333/);
    } finally { outboxDb.close(); }
    await notifier.flush();
    notifier.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('飞书告警：未配置机器人时只写日志；已下线配对的事件类型都不再成文', () => {
  const dir = tempDir();
  try {
    const lines: string[] = [];
    const notifier = createNotifier({ file: join(dir, 'n.sqlite'), events: () => [], latestSeq: () => 0, feishu: null, log: line => lines.push(line) });
    notifier.notify('【服务启动】测试');
    assert.equal(notifier.pending(), 0);
    assert.deepEqual(lines, ['告警：【服务启动】测试']);
    notifier.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const row = (type: string, detail: unknown): EventRow => ({ seq: 1, type, at: 0, json: JSON.stringify(detail), jobId: 'job-0000-1111' });
  const retired = ['transfer-sent', 'transfer-recovered', 'transfer-settled', 'transfer-settle-failed', 'transfer-tick-failed', 'transfer-pair-config', 'transfer-pair-switched',
    'adl-incident-opened', 'adl-incident-blocked', 'adl-incident-halted', 'adl-incident-completed', 'adl-incident-restarted', 'adl-batch-stuck', 'adl-batch-verified-unknown',
    'adl-pair-failed', 'adl-tick-failed', 'adl-push-dropped'];
  for (const type of retired) {
    assert.equal(describeEvent(row(type, { pair: 'p', transfer: 't', incident: 'i', state: 'unknown', basis: 'nonce_expired_partial_receipt', reason: 'x', unknown: 1, invalid: 2, overflow: 5 })), null, type);
  }
  assert.equal(describeEvent(row('history-pruned', {})), null);
  assert.match(describeEvent(row('operation-mismatch', { op: 'op-1' }))!.text, /^【委托待人工核对】任务 job-0000/);
});

test('飞书告警：超 16 KB 自动分批发送且只更新实际发出的批次，响应超 64 KB 时拒绝接收', async () => {
  const dir = tempDir();
  try {
    let clock = 1_800_000_000_000;
    const posts: Record<string, unknown>[] = [];
    let failOnPost = 0;
    let oversizedMode: 'none' | 'text' | 'stream' = 'none';
    const notifier = createNotifier({
      file: join(dir, 'notify-batch.sqlite'), events: () => [], latestSeq: () => 0,
      now: () => clock, log: () => {}, feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh', secret: null },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        if (oversizedMode === 'text') return new Response('x'.repeat(70 * 1024), { status: 200 });
        if (oversizedMode === 'stream') {
          const stream = new ReadableStream({
            start(controller) {
              for (let i = 0; i < 8; i++) controller.enqueue(new Uint8Array(10 * 1024).fill(120));
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        if (failOnPost > 0 && posts.length === failOnPost) return json({ code: 19021, msg: 'fail' });
        return json({ code: 0, msg: 'success' });
      },
    });
    try {
      for (let i = 0; i < 5; i++) notifier.notify(`【分批${i}】${'警'.repeat(1400)}`);
      await notifier.flush();
      assert.ok(posts.length >= 2, `期望拆成多批，实际 ${posts.length}`);
      for (const sentBody of posts) {
        assert.equal(sentBody.msg_type, 'interactive');
        const serialized = JSON.stringify(sentBody.card);
        assert.ok(Buffer.byteLength(serialized, 'utf8') <= 16 * 1024);
        assert.equal(serialized.includes('\uFFFD'), false);
      }
      assert.equal(notifier.pending(), 0);

      // Failure on batch 1 only increments attempts on batch 1 rows, leaving later rows untouched.
      posts.length = 0;
      failOnPost = 1;
      for (let i = 0; i < 5; i++) notifier.notify(`【首批失败${i}】${'警'.repeat(1400)}`);
      await notifier.flush();
      assert.equal(posts.length, 1);
      const db = new DatabaseSync(join(dir, 'notify-batch.sqlite'));
      try {
        const rows = db.prepare('SELECT attempts, sent_at FROM outbox WHERE sent_at IS NULL ORDER BY id').all() as { attempts: number; sent_at: number | null }[];
        assert.equal(rows.length, 5);
        assert.ok(rows.slice(0, 3).every(row => row.attempts === 1));
        assert.ok(rows.slice(3).every(row => row.attempts === 0));
      } finally { db.close(); }

      // Oversized >64 KB response on HTTP 200 fails delivery instead of counting as sent.
      clock += 600_000;
      await notifier.flush(); // drain previous retry backlog with failOnPost reset below
      failOnPost = 0;
      clock += 600_000;
      await notifier.flush();
      assert.equal(notifier.pending(), 0);

      for (const mode of ['text', 'stream'] as const) {
        oversizedMode = mode;
        clock += 600_000;
        const id = notifier.notify(`【响应超限-${mode}】`);
        assert.ok(id !== null);
        await notifier.flush();
        assert.equal(notifier.pending(), 1);
        const delivery = notifier.delivery([id]).get(id)!;
        assert.equal(delivery.sentAt, null);
        assert.equal(delivery.attempts, 1);
        clock += 600_000;
        oversizedMode = 'none';
        await notifier.flush();
        assert.equal(notifier.pending(), 0);
      }

      // 自定义卡片与普通文本混排保持严格 FIFO、畸形 card_json 回落通用卡片不卡死队列、旧版 v0.207.0 SQL 查询兼容。
      posts.length = 0;
      clock += 600_000;
      const customCard = buildFeishuCard({
        template: 'orange',
        title: '自定义卡片标题',
        subtitle: '12-08 02:17:19 UTC+8',
        summary: '自定义摘要',
        elements: [cardText('自定义正文内容')],
      });
      notifier.notify('【普通前项】第一条');
      notifier.notifyCard('【自定义卡片标题】可读摘要', customCard);
      notifier.notify('【普通后项】第三条');
      // 模拟旧版 v0.207.0 读新库（只查旧列、忽略 card_json）仍可读出清晰文本摘要。
      const compatDb = new DatabaseSync(join(dir, 'notify-batch.sqlite'));
      try {
        const legacyRows = compatDb.prepare('SELECT id, text, attempts, repeat_key AS key, created_at AS created FROM outbox WHERE sent_at IS NULL ORDER BY id').all() as { text: string }[];
        assert.deepEqual(legacyRows.map(r => r.text), ['【普通前项】第一条', '【自定义卡片标题】可读摘要', '【普通后项】第三条']);
        // 另注入一条畸形 card_json 与一条超限 card_json，验证均安全降级为通用卡片发送且不阻塞。
        compatDb.prepare('INSERT INTO outbox(created_at, text, next_at, card_json) VALUES (?, ?, ?, ?)').run(clock, '【畸形卡片回落】仍可送达', clock, '{bad json');
        compatDb.prepare('INSERT INTO outbox(created_at, text, next_at, card_json) VALUES (?, ?, ?, ?)').run(clock, '【超限卡片回落】仍可送达', clock, JSON.stringify({ schema: '2.0', header: { title: { tag: 'plain_text', content: 'x' } }, body: { elements: [cardText('y'.repeat(20_000))] } }));
      } finally { compatDb.close(); }
      await notifier.flush();
      assert.equal(posts.length, 5);
      assert.equal((posts[0]!.card as { header: { title: { content: string } } }).header.title.content, '普通前项');
      assert.equal((posts[1]!.card as { header: { title: { content: string } } }).header.title.content, '自定义卡片标题');
      assert.equal((posts[2]!.card as { header: { title: { content: string } } }).header.title.content, '普通后项');
      assert.equal((posts[3]!.card as { header: { title: { content: string } } }).header.title.content, '畸形卡片回落');
      assert.equal((posts[4]!.card as { header: { title: { content: string } } }).header.title.content, '超限卡片回落');
      assert.equal(notifier.pending(), 0);
      assert.equal(notifier.status().recent.some(r => r.text === '【自定义卡片标题】可读摘要'), true);
    } finally { notifier.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

class FakeSocket implements SocketLike {
  listeners: Record<string, ((event: any) => void)[]> = {};
  closed = false;
  sent: string[] = [];
  readonly url: string;
  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: (event: any) => void): void { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, data?: unknown, extra: Record<string, unknown> = {}): void { for (const listener of this.listeners[type] ?? []) listener({ data, ...extra }); }
  send(data: string): void { this.sent.push(data); }
  close(): void { if (!this.closed) { this.closed = true; this.emit('close', undefined, { code: 1000, reason: '' }); } }
}

test('用户推送：每 30 秒发保活请求，应答过后 95 秒无消息即重连；断开原因记下关闭码、错误与连接时长', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    const { client } = setup();
    const sockets: FakeSocket[] = [], lines: string[] = [], states: (string | null | undefined)[] = [];
    let clock = 1_000_000, stop = false;
    const waiters: (() => void)[] = [];
    const done = runUserStream({
      client, credentials: LONG, accountId: LONG.user, push: () => undefined, now: () => clock,
      stopped: () => stop, pause: async () => { await new Promise(resolve => setImmediate(resolve)); },
      connect: url => { const socket = new FakeSocket(url); sockets.push(socket); queueMicrotask(() => { socket.emit('open'); waiters.shift()?.(); }); return socket; },
      log: line => lines.push(line), onState: (connected, reason) => { if (!connected) states.push(reason); },
    });
    const opened = () => new Promise<void>(resolve => waiters.push(resolve));
    const advance = (seconds: number) => { for (let i = 0; i < seconds; i++) { clock += 1000; mock.timers.tick(1000); } };
    await opened();
    // No answer yet: silence is normal, heartbeats keep going and nothing reconnects.
    advance(120);
    assert.equal(sockets.length, 1);
    assert.deepEqual(sockets[0]!.sent.map(text => JSON.parse(text)), [1, 2, 3, 4].map(id => ({ method: 'LIST_SUBSCRIPTIONS', id })));
    // An answer is not an event for the connector, and arms the silence check.
    sockets[0]!.emit('message', JSON.stringify({ id: 4, result: [] }));
    assert.equal(sockets[0]!.closed, false);
    // An answer in another shape (an error object without an id) keeps the connection and is noted once.
    sockets[0]!.emit('message', JSON.stringify({ code: -1, msg: 'unknown method' }));
    sockets[0]!.emit('message', JSON.stringify({ code: -1, msg: 'unknown method' }));
    assert.equal(sockets[0]!.closed, false);
    assert.equal(lines.filter(line => /保活应答格式不同：\{"code":-1/.test(line)).length, 1);
    let next = opened();
    advance(95);
    await next;
    assert.equal(sockets.length, 2);
    assert.match(states[0]!, /^连接无响应（95 秒没有收到消息，已连接 215 秒）$/);
    // An error waits for the close that carries the code.
    next = opened();
    advance(362);
    sockets[1]!.emit('error', undefined, { message: 'Received network error' });
    sockets[1]!.emit('close', undefined, { code: 1006, reason: '' });
    await next;
    assert.match(states[1]!, /^连接出错（代码 1006，Received network error，已连接 362 秒）$/);
    // A close from the venue after the connection opened is a disconnect, not a clean end.
    next = opened();
    sockets[2]!.emit('close', undefined, { code: 1000, reason: 'Bye' });
    await next;
    assert.match(states[2]!, /^连接被关闭（代码 1000 Bye，已连接 0 秒）$/);
    // An error without a close still ends the connection after the grace period.
    next = opened();
    sockets[3]!.emit('error', undefined, {});
    advance(3);
    await next;
    assert.match(states[3]!, /^连接出错（已连接 3 秒）$/);
    assert.ok(lines.every(line => line.startsWith(`用户推送 ***${LONG.user.slice(-4)} `)));
    stop = true;
    advance(1);
    await done;
    assert.equal(states.length, 5, '停止是正常收尾');
    assert.equal(states[4], null);
  } finally { mock.timers.reset(); }
});

test('用户推送：签名创建推送密钥，消息转给连接器，密钥过期即重连，停止后退出', async () => {
  const { fake, client } = setup();
  const sockets: FakeSocket[] = [], pushed: unknown[] = [];
  let stop = false;
  const waiters: (() => void)[] = [];
  const done = runUserStream({
    client, credentials: LONG, accountId: LONG.user, push: (id, event) => { assert.equal(id, LONG.user); pushed.push(event); },
    stopped: () => stop, pause: async () => { await new Promise(resolve => setImmediate(resolve)); },
    connect: url => { const socket = new FakeSocket(url); sockets.push(socket); queueMicrotask(() => { socket.emit('open'); waiters.shift()?.(); }); return socket; },
    log: () => undefined,
  });
  const opened = () => new Promise<void>(resolve => waiters.push(resolve));
  await opened();
  assert.equal(sockets[0]!.url, `${STREAM_BASE}key1`);
  const create = fake.calls.find(call => call.method === 'POST' && call.path === '/fapi/v3/listenKey')!;
  assert.equal(create.params.user, LONG.user);
  sockets[0]!.emit('message', JSON.stringify({ e: 'ORDER_TRADE_UPDATE', o: { c: 'adl_autoclose' } }));
  assert.equal(pushed.length, 1);
  const next = opened();
  sockets[0]!.emit('message', JSON.stringify({ e: 'listenKeyExpired' }));
  await next;
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0]!.closed, true);
  assert.equal(sockets[1]!.url, `${STREAM_BASE}key2`);
  // Malformed messages end the connection instead of reaching the connector.
  const third = opened();
  sockets[1]!.emit('message', '{"e": 5}');
  await third;
  assert.equal(pushed.length, 1);
  stop = true;
  sockets[2]!.close();
  await done;
});

async function wired(fake: FakeAster, store: ReturnType<typeof openStore>, config: ServiceConfig, lines: string[] = []) {
  const secrets: ServiceSecrets = { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT]]), feishu: null };
  return wireService(config, secrets, store, { fetchImpl: fake.fetch, log: line => lines.push(line) });
}

test('服务装配：旧配置里的配对不登记、不读 ASTER，旧表不写；第二个实例等待租约，前一个仍持有时放弃', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    const config = parseServiceConfig(legacyRaw());
    const lines: string[] = [];
    const { executor, client, warnings } = await wired(fake, store, config, lines);
    assert.equal(executor.environment, 'mainnet');
    assert.deepEqual(executor.accounts(), [], '已下线的配对不登记账户');
    assert.deepEqual(warnings, []);
    assert.equal(client.requestBudget.state().limitPerMinute, 900, 'limitPerMinute 照常生效，adlReserve 被忽略');
    assert.equal(fake.calls.length, 0, '装配时不读 ASTER');
    // The pair tables stay in the schema (a rollback reads them) but nothing writes them.
    for (const table of ['transfer_pairs', 'adl_pairs']) assert.equal((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);

    // A second instance waits for the lease, then gives up while the first one still holds it.
    const secrets: ServiceSecrets = { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT]]), feishu: null };
    const waited: string[] = [];
    const started = Date.now();
    await assert.rejects(wireService(config, secrets, store, { fetchImpl: fake.fetch, log: line => waited.push(line), leaseWaitMs: 300 }), /等待后仍未释放/);
    assert.ok(Date.now() - started >= 300);
    assert.ok(waited.some(line => /租约尚未过期，等待中/.test(line)));
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const stage of ['运行中', '停止收尾中'] as const) {
  test(`服务进程：${stage}发现接管，事件读取失败时仍将同一份现场写入日志并发给飞书`, {
    timeout: 10_000, skip: process.platform !== 'linux' && '正式服务使用 Linux 账户进程锁',
  }, async t => {
    const dir = tempDir(), sent: string[] = [];
    const exitCode = process.exitCode;
    const { startService } = await import('../src/service/main.ts');
    let run: Awaited<ReturnType<typeof startService>> | undefined;
    t.after(async () => {
      try { await run?.shutdown(); } finally { process.exitCode = exitCode; rmSync(dir, { recursive: true, force: true }); }
    });
    if (stage === '停止收尾中') t.mock.timers.enable({ apis: ['setInterval'] });
    run = await startService({
      config: parseServiceConfig(configRaw()), dir, port: 0, app: APP,
      secrets: { accounts: new Map(), feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh', secret: null } },
      fetchImpl: new FakeAster().fetch,
      notifyFetch: async (_url, init) => {
        const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
        sent.push(...extractCardAlerts(payload));
        return json({ code: 0 });
      },
    });
    if (stage === '停止收尾中') void run.shutdown();
    const successor = randomUUID();
    const other = new DatabaseSync(join(dir, 'executor-live.sqlite'));
    try {
      other.prepare('UPDATE writer SET owner = ?, generation = generation + 1, expires_at = ?').run(successor, Date.now() + 120_000);
      other.exec('ALTER TABLE events RENAME TO unavailable_events');
    } finally { other.close(); }
    if (stage === '停止收尾中') t.mock.timers.tick(20_000); // Renew while shutdown is waiting for its active passes.
    await run.done;
    const alerts = sent.filter(line => line.includes('写入租约已失去'));
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0]!.startsWith(stage === '停止收尾中' ? '【停止期间写入租约失效】' : '【服务异常停止】'));
    // 默认开启常规 SIGTERM 独立停服抑制以实现重启 4->1 合并；正常停服仍写日志，停止期间的 P0 租约失效照常推送。
    assert.equal(sent.filter(line => line.startsWith('【服务停止】')).length, 0);
    assert.match(alerts[0]!, /其他实例已接管.*持有者已变化.*上次成功续租 \d{4}-.*本实例租约到期 \d{4}-.*检测时库内租约到期 \d{4}-.*北京时间/);
    assert.ok(!alerts[0]!.includes(successor));
    const logs = new DatabaseSync(join(dir, 'logs.sqlite'), { readOnly: true });
    try {
      const text = logs.prepare("SELECT text FROM lines WHERE text LIKE '写入租约已失去%'").get()?.text;
      assert.ok(typeof text === 'string' && alerts[0]!.includes(text));
      assert.ok(logs.prepare('SELECT 1 FROM lines WHERE text = ?').get(`告警：${alerts[0]}`));
      if (stage === '停止收尾中') {
        assert.ok(logs.prepare("SELECT 1 FROM lines WHERE text LIKE '告警：【服务停止】%'").get(), '常规停服仍须留痕到日志库');
      }
    } finally { logs.close(); }
  });
}

test('服务告警：执行日志持续不可读时，运行中的服务仍投递已入队的消息', {
  skip: process.platform !== 'linux' && '正式服务使用 Linux 账户进程锁',
}, async t => {
  const dir = tempDir();
  const recovery = '【委托待人工核对】测试消息';
  const sent: string[] = [];
  const { startService } = await import('../src/service/main.ts');
  let run: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try { await run?.shutdown(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  run = await startService({
    config: parseServiceConfig(configRaw()), dir, port: 0, app: APP,
    secrets: { accounts: new Map(), feishu: { webhook: 'https://example.invalid', secret: null } },
    fetchImpl: new FakeAster().fetch,
    notifyFetch: async (_url, init) => {
      const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push(...extractCardAlerts(payload));
      return json({ code: 0 });
    },
  });
  const db = new DatabaseSync(join(dir, 'executor-live.sqlite'));
  try {
    db.prepare('ATTACH DATABASE ? AS alerts').run(join(dir, 'notify.sqlite'));
    db.exec('ALTER TABLE events RENAME TO unavailable_events');
    try {
      const at = Date.now();
      db.prepare('INSERT INTO alerts.outbox(created_at, text, next_at) VALUES (?, ?, ?)').run(at, recovery, at);
      const deadline = at + 15_000;
      while (!sent.includes(recovery) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(sent.filter(line => line === recovery).length, 1);
    } finally { db.exec('ALTER TABLE unavailable_events RENAME TO events'); }
  } finally { db.close(); }
});

test('服务进程：旧配置的配对被忽略；本机页面与状态接口可读，配对接口、循环与用户推送都已下线，停止后收尾', async () => {
  const dir = tempDir();
  const fake = new FakeAster();
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const sockets: FakeSocket[] = [];
  const { startService } = await import('../src/service/main.ts');
  const { readFileSync } = await import('node:fs');
  try {
    const run = await startService({
      config: parseServiceConfig(legacyRaw()), secrets: { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT]]), feishu: null },
      dir: join(dir, 'data'), port, fetchImpl: fake.fetch, app: APP,
      connect: url => { const socket = new FakeSocket(url); sockets.push(socket); queueMicrotask(() => socket.emit('open')); return socket; },
    });
    let link = '';
    for (let i = 0; i < 100 && !link; i++) { try { link = readFileSync(join(dir, 'data', 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); } }
    assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${port}/login\\?token=`));
    const login = await fetch(link, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const page = await (await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie } })).text();
    assert.equal(page, APP.index.toString('utf8'), '服务托管构建出的页面');
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie } })).json() as Record<string, unknown>;
    assert.equal(state.transport, 'live');
    assert.deepEqual(['transfers', 'adl', 'positions'].filter(key => Object.hasOwn(state, key)), [], '状态里没有配对的划转、ADL 与持仓');
    const get = async (path: string, headers: Record<string, string> = { cookie }) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers }); return { status: response.status, body: await response.json() as Record<string, any> }; };
    // The watchdog's probe needs no login and turns ready once every loop has finished a round.
    let readiness = { status: 0, body: {} as Record<string, any> };
    for (let i = 0; i < 150 && readiness.status !== 200; i++) { readiness = await get('/api/ready', {}); if (readiness.status !== 200) await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.deepEqual([readiness.status, readiness.body], [200, { ready: true }], '就绪接口不用登录');
    for (const path of ['/api/status', '/api/logs', '/api/logs/problems']) assert.equal((await get(path, {})).status, 401, `${path} 须登录`);
    for (const path of ['/api/transfer-pairs/p1/balances?range=6h', '/api/transfer-pairs/p1/history', '/api/adl/pairs/p1/incidents']) assert.equal((await get(path)).status, 404, `${path} 已下线`);
    // What the service writes (stdout and stderr) shows up on the log tab. Here the test runner shares stdout for its own
    // frames, so the startup line may follow one of them on the same row; on the server stdout carries whole lines only.
    let logs: { items: { text: string; level: string }[] } = { items: [] };
    for (let i = 0; i < 50 && !logs.items.some(row => row.text.includes('交易服务已启动')); i++) {
      logs = (await get('/api/logs?limit=50')).body as typeof logs;
      if (!logs.items) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(logs.items?.some(row => row.text.includes('交易服务已启动')), `启动日志进入页面日志：${JSON.stringify(logs).slice(0, 300)}`);
    assert.ok((await get('/api/logs/problems')).body.items.every((row: { level: string }) => row.level !== 'info'));
    assert.equal((await get('/api/logs?before=abc')).status, 400);
    assert.equal((await get('/api/logs?limit=201')).status, 400);
    // The summary interval from the page: login and the page's header required, the value checked, kept in the status.
    const post = async (path: string, body: unknown, headers: Record<string, string> = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    assert.equal((await post('/api/summary/interval', { intervalMinutes: 30 }, { 'content-type': 'application/json', 'x-pa-executor': '1' })).status, 401);
    assert.equal((await post('/api/summary/interval', { intervalMinutes: 30 }, { cookie, 'content-type': 'application/json' })).status, 403);
    assert.equal((await post('/api/summary/interval', { intervalMinutes: '30' })).status, 400);
    assert.equal((await post('/api/summary/interval', { intervalMinutes: 30, extra: 1 })).status, 400);
    const saved = await post('/api/summary/interval', { intervalMinutes: 30 });
    assert.deepEqual([saved.status, saved.body.intervalMinutes, saved.body.fromPage, saved.body.enabled], [200, 30, true, false], '没有机器人时保存间隔但不发送');
    assert.deepEqual([(await post('/api/summary/send', {})).status, (await post('/api/summary/send', {})).body.code], [400, 'summary_no_robot']);
    // The Feishu alert switches: login and the page's header required, only the groups of the modules this service runs.
    assert.equal((await get('/api/feishu-alerts', {})).status, 401);
    assert.equal((await post('/api/feishu-alerts', { category: 'service-lifecycle', enabled: false }, { cookie, 'content-type': 'application/json' })).status, 403);
    const alerts = await get('/api/feishu-alerts');
    assert.deepEqual([alerts.status, alerts.body.available, alerts.body.robot, alerts.body.groups.map((group: { id: string }) => group.id)], [200, true, false, ['system', 'crowdsec', 'crossex', 'fundingbook', 'mev']], '包含新补齐常驻模块分组且没有已下线模块组');
    assert.deepEqual([(await post('/api/feishu-alerts', { category: 'nope', enabled: false })).body.code, (await post('/api/feishu-alerts', { category: 'margin', enabled: false })).body.code, (await post('/api/feishu-alerts', { category: 'service-lifecycle' })).status], ['alert_category', 'alert_category', 400]);
    const muted = await post('/api/feishu-alerts', { category: 'service-lifecycle', enabled: false });
    assert.equal(muted.status, 200);
    const lifecycle = (body: Record<string, any>) => body.groups[0].categories.find((item: { id: string }) => item.id === 'service-lifecycle').enabled;
    assert.deepEqual([lifecycle(muted.body), lifecycle((await get('/api/feishu-alerts')).body)], [false, false]);
    const status = (await get('/api/status')).body;
    assert.equal(status.health.schemaVersion, 4, '主库结构不变');
    assert.deepEqual(status.health.loops.map((loop: { name: string }) => loop.name), ['历史清理'], '没有划转、ADL 与持仓读取循环');
    assert.equal(status.budget.limitPerMinute, 900);
    assert.deepEqual(['idleWeight', 'streams', 'samples'].filter(key => Object.hasOwn(status, key)), []);
    assert.equal(status.feishu.configured, false);
    assert.deepEqual([status.summary.intervalMinutes, status.summary.fromPage, status.summary.robot], [30, true, null]);
    assert.doesNotMatch(JSON.stringify(status), new RegExp(LONG.user.slice(2, 20), 'i'), '状态里不出现完整账户地址');
    assert.equal(sockets.length, 0, '配对子账户不再建立用户推送');
    assert.ok(!existsSync(join(dir, 'data', 'samples.sqlite')), '不再创建余额采样库');
    await run.shutdown();
    await run.done;
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('服务进程：配了巡检心跳时按间隔推送签名心跳，先报未就绪的原因、转起来后报就绪；状态里有送达情况而没有令牌', async () => {
  const dir = tempDir();
  const fake = new FakeAster();
  const { createServer } = await import('node:net');
  const { createHmac } = await import('node:crypto');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { startService } = await import('../src/service/main.ts');
  const { readFileSync } = await import('node:fs');
  const token = 'service-watch-token-0123456789abcdefgh';
  const url = 'http://203.0.113.9:8792/heartbeat';
  const beats: { ready: boolean; detail: string; signed: boolean }[] = [];
  try {
    const run = await startService({
      config: parseServiceConfig({ ...configRaw(), watch: { url } }), secrets: { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT]]), feishu: null, watch: { token } },
      dir: join(dir, 'data'), port, fetchImpl: fake.fetch, app: APP,
      connect: target => { const socket = new FakeSocket(target); queueMicrotask(() => socket.emit('open')); return socket; },
      watchOptions: {
        firstMs: 0, intervalMs: 1_000,
        fetchImpl: async (target, init) => {
          const body = String(init.body), beat = JSON.parse(body) as { ready: boolean; detail: string };
          beats.push({ ready: beat.ready, detail: beat.detail, signed: target === url && (init.headers as Record<string, string>)['X-Main-Watch-Signature'] === createHmac('sha256', token).update(body).digest('hex') });
          return new Response(null, { status: 204 });
        },
      },
    });
    for (let i = 0; i < 300 && !beats.some(beat => beat.ready); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(beats.every(beat => beat.signed), '每一条都签了名');
    assert.ok(beats.some(beat => beat.ready), `各循环转起来后报就绪：${JSON.stringify(beats)}`);
    for (const beat of beats.filter(item => !item.ready)) assert.match(beat.detail, /尚未完成一轮/, '未就绪时带原因');
    let link = '';
    for (let i = 0; i < 100 && !link; i++) { try { link = readFileSync(join(dir, 'data', 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); } }
    const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie } });
    const text = await response.text();
    const status = JSON.parse(text) as { watch: { url: string; lastOkAt: number | null; lastReady: boolean | null; failures: number } };
    assert.deepEqual([status.watch.url, status.watch.failures, status.watch.lastReady, typeof status.watch.lastOkAt], [url, 0, true, 'number']);
    assert.ok(!text.includes(token), '状态里不出现令牌');
    await run.shutdown();
    await run.done;
    const sent = beats.length;
    await new Promise(resolve => setTimeout(resolve, 1_200));
    assert.equal(beats.length, sent, '停止后不再推送');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('服务进程：没有任何模块也启动，页面导入接口可用；重启后沿用同一页面会话', async () => {
  const dir = tempDir();
  const fake = new FakeAster();
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { startService } = await import('../src/service/main.ts');
  const { mkdirSync, readFileSync, rmSync: remove } = await import('node:fs');
  const importDir = join(dir, 'import');
  mkdirSync(importDir);
  const start = () => startService({ config: parseServiceConfig(configRaw()), secrets: { accounts: new Map(), feishu: null }, dir: join(dir, 'data'), port, fetchImpl: fake.fetch, importDir, app: APP, modules: moduleStates(configRaw()) });
  const link = async () => {
    let value = '';
    for (let i = 0; i < 100 && !value; i++) { try { value = readFileSync(join(dir, 'data', 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); } }
    return value;
  };
  // An older version's balance samples (here a directory in their place) are left alone: this version never opens them.
  mkdirSync(join(dir, 'data', 'samples.sqlite'), { recursive: true });
  let run: Awaited<ReturnType<typeof start>> | undefined;
  try {
    run = await start();
    const cookie = (await fetch(await link(), { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie } })).json() as Record<string, unknown>;
    assert.deepEqual([state.transport, state.accounts, Object.hasOwn(state, 'transfers')], ['live', [], false]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/oil/market`, { headers: { cookie } })).status, 404, '没有 oil 时不提供原油接口');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/hynix/state`, { headers: { cookie } })).status, 404, '没有 oil 时也不提供海力士接口');
    for (const path of ['/api/goldoil/state', '/api/goldoil/market']) assert.equal((await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie } })).status, 404, `没有 oil 时也不提供金油接口：${path}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/oil/rules`, { headers: { cookie } })).status, 404, '没有 oil 时不提供原油自动规则接口');
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie } })).json() as Record<string, unknown> & { health: { loops: { name: string }[] } };
    assert.equal(Object.hasOwn(status, 'samples'), false, '状态里没有余额采样');
    assert.deepEqual(status.health.loops.map(loop => loop.name), ['历史清理'], '没有 oil 时不跑两腿任务循环，配对的循环也都没有');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/transfer-pairs/p1/balances?range=7d`, { headers: { cookie } })).status, 404, '余额走势接口已下线');
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/import`, { headers: { cookie } })).json(), { result: null });
    // The settings page's module switches: the states come with the status, and a module never set up is refused before the helper is asked.
    assert.deepEqual(
      (status as unknown as { modules: { key: string; state: string }[] }).modules.map(item => [item.key, item.state]),
      [
        ['oil', 'absent'], ['options', 'absent'], ['monitor', 'absent'], ['asset', 'absent'],
        ['news', 'on'], ['varScreener', 'on'], ['crossExKoru', 'on'],
        ['optionsIv', 'on'], ['fundingArb', 'on'], ['tokenRegime', 'on'], ['onchainDiscount', 'on'], ['capYt', 'on'],
        ['dailyReport', 'on'], ['replay', 'on'], ['analytics', 'on'],
      ],
    );
    const absent = await fetch(`http://127.0.0.1:${port}/api/import`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ action: 'modules', modules: { oil: false } }) });
    assert.deepEqual([absent.status, ((await absent.json()) as { code: string }).code], [409, 'module_absent']);
    assert.ok(!existsSync(join(importDir, 'request.json')), '被拒绝的开关请求不交给导入助手');
    const submitted = await fetch(`http://127.0.0.1:${port}/api/import`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ action: 'preview' }) });
    assert.equal(submitted.status, 200);
    const request = JSON.parse(readFileSync(join(importDir, 'request.json'), 'utf8')) as { id: string; action: string };
    assert.deepEqual(request, { ...request, id: ((await submitted.json()) as { id: string }).id, action: 'preview' });
    await run.shutdown(); await run.done;
    run = undefined;
    remove(join(dir, 'data', 'access-url'));
    run = await start();
    await link();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie } })).status, 200, '重启后原 cookie 仍有效');
    await run.shutdown(); await run.done;
    run = undefined;
  } finally {
    if (run) {
      await run.shutdown().catch(() => undefined);
      await run.done.catch(() => undefined);
    }
    process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('服务装配：原生规则账本由服务入口注入执行器；未启用时不建表，启用过一次后凭库里的规则表继续注入', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  const secrets: ServiceSecrets = { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT]]), feishu: null };
  const config = parseServiceConfig(configRaw());
  const hasTable = () => !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
  try {
    let { executor } = await wired(fake, store, config);
    assert.equal(executor.nativeConfigured(), false);
    assert.equal(hasTable(), false, '没有注入时不创建规则表');
    executor.close();
    ({ executor } = await wireService(config, secrets, store, { fetchImpl: fake.fetch, log: () => {}, enableNativeSpreads: true }));
    assert.equal(executor.nativeConfigured(), true);
    assert.equal(hasTable(), true, '注入的规则账本在执行器的库里建表');
    executor.close();
    // No oil accounts and no Variational session this time: the journal's table alone keeps the rules wired in.
    ({ executor } = await wired(fake, store, config));
    assert.equal(executor.nativeConfigured(), true);
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('旧版 Ondo 遗留配置兼容：config.json、disabledModules、secrets.json 与工作台导入均平滑忽略已移除的 ondo', () => {
  const ondoOnly = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', ondo: { initial: { mode: 'observe' } } });
  assert.deepEqual([ondoOnly.oil, ondoOnly.asset], [undefined, undefined]);

  const withDisabled = parseServiceConfig({
    secretsFile: '/etc/tp/secrets.json',
    asset: {},
    ondo: {},
    disabledModules: ['ondo', 'asset'],
  });
  assert.deepEqual(withDisabled.disabledModules, ['asset']);

  const disabledOnlyOndo = parseServiceConfig({
    secretsFile: '/etc/tp/secrets.json',
    ondo: {},
    disabledModules: ['ondo'],
  });
  assert.equal(disabledOnlyOndo.disabledModules, undefined);

  assert.throws(() => parseServiceConfig({
    secretsFile: '/etc/tp/secrets.json',
    ondo: {},
    disabledModules: ['ondo', 'ondo'],
  }), /重复/);

  const parsedSecrets = parseServiceSecrets({
    accounts: {},
    ondo: { keyId: 'legacy-key', secret: 'legacy-secret' },
  }, []);
  assert.equal(parsedSecrets.accounts.size, 0);

  const imported = planImport(
    { config: { secretsFile: '/etc/tp/secrets.json', ondo: {} }, secrets: { accounts: {}, ondo: { keyId: 'k', secret: 's' } } },
    { secretsFile: '/etc/tp/secrets.json' },
  );
  assert.equal(imported.config.pairs, undefined);
  assert.deepEqual(imported.config.ondo, {});
  assert.deepEqual(imported.secrets.ondo, { keyId: 'k', secret: 's' });
});

test('配置与密钥：旧版 CrossEx 已移除，旧 config.json 与 secrets.json 残留字段按 fail-closed 拒绝并给出中文提示', () => {
  assert.throws(
    () => parseServiceConfig({ ...configRaw(), crossex: { accountUid: '10001' } }),
    /CrossEx 模块已移除.*config\.json.*crossex/,
  );
  assert.throws(
    () => parseServiceConfig({ ...configRaw(), crossex: null }),
    /CrossEx 模块已移除.*config\.json.*crossex/,
  );
  assert.throws(
    () => parseServiceConfig({ ...configRaw(), disabledModules: ['crossex'] }),
    /CrossEx 模块已移除.*disabledModules.*crossex/,
  );
  assert.throws(
    () => parseServiceSecrets({ ...secretsRaw, gate: { apiKey: 'k', apiSecret: 's' } }, ['main', 'a', 'b']),
    /CrossEx 模块已移除.*gate.*secrets\.json/,
  );
  assert.throws(
    () => parseServiceSecrets({ ...secretsRaw, gate: null }, ['main', 'a', 'b']),
    /CrossEx 模块已移除.*gate.*secrets\.json/,
  );
});

test('DEX 遗留 external 兼容关闭与停用收敛：配置折算为 false、启动跳过 dexSocketPath、/api/xyz-lab 返回 404 且保持 ready 与其余巡检', async () => {
  const extCfg = parseServiceConfig(configRaw({ varLighter: 'external' }));
  assert.equal(extCfg.varLighter, false);
  assert.equal(resolveDexRuntimeMode(extCfg), 'off');
  assert.equal(resolveDexRuntimeMode(parseServiceConfig(configRaw({ varLighter: false }))), 'off');
  assert.equal(resolveDexRuntimeMode(parseServiceConfig(configRaw())), 'on');
  assert.throws(() => parseServiceConfig(configRaw({ varLighter: 'invalid' })), /须为 true 或 false/);

  const dir = tempDir();
  const dataDir = join(dir, 'data');
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { DEPENDENCY_HISTORY_FILE, openDependencyHistory } = await import('../src/service/dependency-history.ts');
  const { startService } = await import('../src/service/main.ts');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'environment'), 'mainnet\n', { mode: 0o600 });
  const preNow = Date.now() - 60_000;
  const seed = openDependencyHistory({ file: join(dataDir, DEPENDENCY_HISTORY_FILE), now: () => preNow, log: () => {} });
  seed.recorder.problem('dex', 'DEX 价差服务不可用', 'dex', '旧停机遗留故障', preNow, preNow);
  seed.recorder.problem('market', '行情服务不可用', 'market', '连接断开', preNow, preNow);
  seed.recorder.flush(preNow);
  seed.close();

  const fake = new FakeAster();
  const missingDexSocket = join(dir, 'unused-dex.sock');
  const run = await startService({
    config: extCfg,
    secrets: { accounts: new Map(), feishu: null },
    dir: dataDir,
    port,
    fetchImpl: fake.fetch,
    app: APP,
    dexSocketPath: missingDexSocket,
    modules: moduleStates(configRaw({ varLighter: 'external' })),
  });
  try {
    let link = '';
    for (let i = 0; i < 100 && !link; i++) {
      try { link = readFileSync(join(dataDir, 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const ready = await fetch(`http://127.0.0.1:${port}/api/ready`);
    assert.equal(ready.status, 200);
    const shell = await (await fetch(`http://127.0.0.1:${port}/api/shell`, { headers: { cookie } })).json() as { modules: { varlighter: boolean } };
    assert.equal(shell.modules.varlighter, false);
    const varRes = await fetch(`http://127.0.0.1:${port}/api/varlighter/state`, { headers: { cookie } });
    assert.equal(varRes.status, 404);
    const xyzLabRes = await fetch(`http://127.0.0.1:${port}/api/xyz-lab`, { headers: { cookie } });
    assert.equal(xyzLabRes.status, 404);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie } })).json() as { dependencies: { dex?: unknown } };
    assert.equal(status.dependencies.dex, undefined);
    const host = await (await fetch(`http://127.0.0.1:${port}/api/host`, { headers: { cookie } })).json() as { connections: { id: string }[] };
    assert.equal(host.connections.some(c => c.id === 'dex'), false);
    const hist = await (await fetch(`http://127.0.0.1:${port}/api/dependencies/history?range=24h`, { headers: { cookie } })).json() as { items: { key: string; state: string; endReason: string | null; recoveredAt: number | null }[] };
    const dexItem = hist.items.find(i => i.key === 'dex')!;
    const marketItem = hist.items.find(i => i.key === 'market')!;
    assert.equal(dexItem.state, 'unwatched');
    assert.equal(dexItem.endReason, 'forgotten');
    assert.equal(dexItem.recoveredAt, null);
    assert.equal(marketItem.state, 'unknown');
    assert.equal(marketItem.endReason, 'restart');

    // AI 日报装配：dexForward 为 null 时 collectors.dex 缺省，采集结果为 disabled 而非 unavailable/degraded
    const { buildDailyReportCollectors } = await import('../src/service/daily-report-wiring.ts');
    const { collectDailyReportContext } = await import('../src/daily-report/collector.ts');
    const collectors = buildDailyReportCollectors({ dexForward: null, host: async () => host, status: async () => status });
    assert.equal(collectors.dex, undefined);
    const report = await collectDailyReportContext(collectors, { includeNews: false, includeOpportunities: false, signal: AbortSignal.timeout(5_000) });
    assert.equal(report.facts.sources.find(s => s.id === 'dex')?.status, 'disabled');
  } finally {
    await run.shutdown();
    await run.done;
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('模块开关扩展：关闭新增默认模块后不挂载路由并在 shell 中隐藏', async () => {
  const dir = tempDir();
  const dataDir = join(dir, 'data');
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { startService } = await import('../src/service/main.ts');
  const { activeConfig } = await import('../src/service/config.ts');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'environment'), 'mainnet\n', { mode: 0o600 });
  const raw = configRaw({ disabledModules: ['fundingArb', 'tokenRegime', 'capYt', 'optionsIv', 'dailyReport', 'replay', 'analytics', 'onchainDiscount'] });
  const parsed = parseServiceConfig(raw);
  const fake = new FakeAster();
  const run = await startService({
    config: activeConfig(parsed),
    secrets: { accounts: new Map(), feishu: null },
    dir: dataDir,
    port,
    fetchImpl: fake.fetch,
    app: APP,
    modules: moduleStates(raw),
    fundingArb: {},
    tokenRegime: {},
    capYt: {},
    onchainDiscount: {},
    optionsIv: {},
  });
  try {
    let link = '';
    for (let i = 0; i < 100 && !link; i++) {
      try { link = readFileSync(join(dataDir, 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const shell = await (await fetch(`http://127.0.0.1:${port}/api/shell`, { headers: { cookie } })).json() as { modules: Record<string, boolean | undefined> };
    for (const key of ['fundingArb', 'tokenRegime', 'capYt', 'dailyReport', 'replay', 'analytics', 'onchainDiscount']) {
      assert.equal(shell.modules[key], false, `shell.modules.${key}`);
    }
    assert.equal(Boolean(shell.modules.optionsIv), false, 'shell.modules.optionsIv');
    for (const path of ['/api/funding-arb/state', '/api/token-regime/state', '/api/cap-yt', '/api/options/iv', '/api/daily-report', '/api/replay/datasets', '/api/analytics/overview', '/api/onchain-discount/state']) {
      const reply = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie } });
      assert.equal(reply.status, 404, path);
    }
  } finally {
    await run.shutdown();
    await run.done;
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('模块开关扩展：AI 每日汇报启用定时任务时，POST /api/import 拒绝关闭且不写请求文件', async () => {
  const dir = tempDir();
  const dataDir = join(dir, 'data');
  const importDir = join(dir, 'import');
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { startService } = await import('../src/service/main.ts');
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(importDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, 'environment'), 'mainnet\n', { mode: 0o600 });
  const raw = configRaw();
  const fake = new FakeAster();
  const run = await startService({
    config: parseServiceConfig(raw),
    secrets: { accounts: new Map(), feishu: null },
    dir: dataDir,
    importDir,
    port,
    fetchImpl: fake.fetch,
    app: APP,
    modules: moduleStates(raw),
  });
  try {
    let link = '';
    for (let i = 0; i < 100 && !link; i++) {
      try { link = readFileSync(join(dataDir, 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const drView = await (await fetch(`http://127.0.0.1:${port}/api/daily-report`, { headers: { cookie } })).json() as { revision: number; settings: Record<string, unknown> };
    const enableSchedule = await fetch(`http://127.0.0.1:${port}/api/daily-report/settings`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ ...drView.settings, enabled: true, expectedRevision: drView.revision }),
    });
    assert.equal(enableSchedule.status, 200);
    const refused = await fetch(`http://127.0.0.1:${port}/api/import`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ action: 'modules', modules: { dailyReport: false } }),
    });
    assert.equal(refused.status, 409);
    const body = await refused.json() as { code: string; message: string };
    assert.equal(body.code, 'module_busy');
    assert.match(body.message, /AI 每日汇报.*定时任务仍在启用中/);
    assert.equal(existsSync(join(importDir, 'request.json')), false, '忙碌拦截不应写出请求文件');

    // analytics has no active work: switching it off is accepted and handed off to importDir.
    const accepted = await fetch(`http://127.0.0.1:${port}/api/import`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ action: 'modules', modules: { analytics: false } }),
    });
    assert.equal(accepted.status, 200);
    assert.equal(existsSync(join(importDir, 'request.json')), true);
  } finally {
    await run.shutdown();
    await run.done;
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
