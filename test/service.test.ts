// The ASTER service: operator files, the takeover checks, fixed reserves, the Feishu outbox, the user stream and the
// wired executor on the ASTER stand-in.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError, DEFAULT_TRANSFER_CONFIG, parseTransferConfig } from '../src/contracts.ts';
import { planTransfer } from '../src/transfer.ts';
import { openStore } from '../src/store.ts';
import { AsterClient, RequestBudget } from '../src/aster/client.ts';
import { assertDistinctSigners, pairWeightPerMinute, parseServiceConfig, parseServiceSecrets, type ServiceConfig, type ServiceSecrets } from '../src/service/config.ts';
import { createTakeoverGuard, TAKEOVER_WINDOW_MS } from '../src/service/takeover.ts';
import { FAULT_AFTER_MS, FAULT_REPEAT_MS, createNotifier, marginProblem, describeEvent, feishuSign, type EventRow, type PairState } from '../src/service/feishu.ts';
import { buildFeishuCard, cardText } from '../src/service/feishu-card.ts';
import { runUserStream, STREAM_BASE, type SocketLike } from '../src/service/stream.ts';
import { wireService } from '../src/service/main.ts';
import { planImport } from '../src/service/import-workbench.ts';
import { moduleStates } from '../src/service/module-switch.ts';
import { FakeAster, LONG, MAIN, SHORT, json } from './aster-fake.ts';

/** A switched-on pair with fresh balances read at `at`, threshold 1000, nothing blocked. */
const margin = (long: string, short: string, at: number): PairState => ({
  id: 'p', enabled: true, blocked: null, note: null, noteIdle: false,
  balances: { long: { available: long, receivedAt: at }, short: { available: short, receivedAt: at } }, balancesFresh: true, threshold: '1000',
});
const APP = { index: Buffer.from('<!doctype html><title>统一交易平台 · ASTER</title><script type="module" src="/assets/app-1.js"></script>'), assets: new Map([['app-1.js', { body: Buffer.from('void 0;'), type: 'text/javascript; charset=utf-8' }]]) };

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-service-'));
const secretsRaw = { accounts: { main: MAIN, a: LONG, b: SHORT } };
const configRaw = (pairs: unknown[] = [{ id: 'p1', main: 'main', long: 'a', short: 'b' }]) => ({ secretsFile: '/etc/tp/secrets.json', pairs });
const refusedWith = (pattern: RegExp) => (error: unknown) => error instanceof ContractError && error.code === 'takeover_refused' && pattern.test(error.message);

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

test('服务配置：默认值、预留额度与配对校验；密钥文件须覆盖用到的账户', () => {
  const config = parseServiceConfig(configRaw());
  assert.equal(config.port, 4720);
  assert.deepEqual(config.budget, { limitPerMinute: 1200, adlReserve: 200 });
  assert.deepEqual(config.pairs[0]!.transfer, { ...DEFAULT_TRANSFER_CONFIG });
  assert.throws(() => parseServiceConfig({ ...configRaw(), secretsFile: 'relative.json' }), /绝对路径/);
  assert.throws(() => parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'a' }])), /三个不同/);
  assert.throws(() => parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'b' }, { id: 'p2', main: 'main', long: 'b', short: 'c' }])), /同一子账户/);
  assert.throws(() => parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'b' }, { id: 'p1', main: 'main', long: 'c', short: 'd' }])), /重复/);
  assert.throws(() => parseServiceConfig({ ...configRaw(), budget: { limitPerMinute: 600, adlReserve: 580 } }), /ADL 预留权重/);
  assert.throws(() => parseServiceConfig({ ...configRaw(), extra: 1 }), /不支持的字段/);
  // A first setup starts with no pair (the page imports them); past the limit is refused.
  assert.deepEqual(parseServiceConfig(configRaw([])).pairs, []);
  assert.throws(() => parseServiceConfig({ ...configRaw(), pairs: {} }), /pairs 须为列表/);
  // The budget follows the pairs: idle use (balances, display, ADL scans) must fit under the limit less the ADL reserve.
  const many = (count: number, transfer?: unknown) => configRaw(Array.from({ length: count }, (_, i) => ({ id: `p${i}`, main: 'main', long: `l${i}`, short: `s${i}`, ...(transfer ? { transfer } : {}) })));
  assert.equal(pairWeightPerMinute(config.pairs[0]!), 260);
  const three = parseServiceConfig(many(3));
  assert.ok(three.budget.limitPerMinute - three.budget.adlReserve >= 3 * 260 + 100, JSON.stringify(three.budget));
  assert.throws(() => parseServiceConfig({ ...many(3), budget: { limitPerMinute: 600 } }), /约需请求权重 880/);
  assert.throws(() => parseServiceConfig(many(8)), /超过本服务可用的 2100/);
  assert.equal(parseServiceConfig(many(8, { checkIntervalMs: 30_000 })).pairs.length, 8);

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
  // A transfer carries no user, so the main account's API wallet must not also sign for a sub-account.
  const sharedWallet = parseServiceSecrets({ accounts: { main: { user: MAIN.user, signer: LONG.signer, privateKey: LONG.privateKey }, a: LONG, b: SHORT } }, ['main', 'a', 'b']);
  assert.throws(() => assertDistinctSigners(config, sharedWallet), /主账户 main 与子账户 a 使用同一个 API 钱包/);
  assertDistinctSigners(config, secrets);
});

test('固定保留额：取比例保留与该侧固定额中较大者', () => {
  const balance = (available: string, equity: string) => ({ accountId: 'x', asset: 'USD1' as const, available, maxWithdraw: available, equity, receivedAt: 0 });
  const balances = { long: balance('300', '400'), short: balance('100', '200') };
  // Half the gap is 100; 5% of 400 = 20 leaves 280 to take.
  assert.deepEqual(planTransfer(balances, parseTransferConfig({})), { source: 'long', destination: 'short', amount: '100' });
  // A fixed 250 on the long side leaves only 50.
  assert.deepEqual(planTransfer(balances, parseTransferConfig({ longReserve: '250' })), { source: 'long', destination: 'short', amount: '50' });
  // The short side's reserve does not limit a transfer out of the long side.
  assert.deepEqual(planTransfer(balances, parseTransferConfig({ shortReserve: '1000' })), { source: 'long', destination: 'short', amount: '100' });
  const blocked = planTransfer(balances, parseTransferConfig({ longReserve: '299.5' }));
  assert.ok('reason' in blocked && /现金保留 299.5 USD1/.test(blocked.reason));
  assert.throws(() => parseTransferConfig({ longReserve: '-1' }), /多侧固定保留额/);
  // Records stored before the field existed plan as before.
  const { longReserve: _l, shortReserve: _s, ...legacy } = parseTransferConfig({});
  assert.deepEqual(planTransfer(balances, legacy as never), { source: 'long', destination: 'short', amount: '100' });
});

function setup() {
  const fake = new FakeAster();
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 2_400, adlReserve: 100 }), fetchImpl: fake.fetch });
  return { fake, client };
}

test('接管检查：近 10 分钟有非本平台划转、流水不完整、有 ADL 挂单或两侧持仓不对冲时拒绝启用', async () => {
  const { fake, client } = setup();
  const { AsterTransferConnector } = await import('../src/aster/transfer.ts');
  const { AsterTradingConnector } = await import('../src/aster/trading.ts');
  const lookup = (id: string) => [MAIN, LONG, SHORT].find(item => item.user === id)!;
  const transfers = new AsterTransferConnector({ client, credentials: lookup, knownAccounts: () => [LONG.user, SHORT.user] });
  const trading = new AsterTradingConnector({ client, credentials: lookup });
  const now = Date.now();
  const guard = createTakeoverGuard({ transfers, trading, now: () => now });
  const pair = { id: 'p1', mainAccountId: MAIN.user, long: LONG.user, short: SHORT.user, usedReceipts: [{ tranId: '77', at: now - 60_000 }] } as never;

  await guard(pair);
  assert.equal(fake.calls.filter(call => call.path === '/fapi/v3/openOrders' && !('symbol' in call.params)).length, 2, '挂单按全部合约读取');

  fake.income.set(LONG.user, [{ asset: 'USD1', incomeType: 'TRANSFER', income: '-5', tranId: 77, time: now - 60_000 }]);
  await guard(pair);
  fake.income.set(SHORT.user, [{ asset: 'USD1', incomeType: 'TRANSFER', income: '5', tranId: 12_345_678, time: now - 60_000 }]);
  await assert.rejects(guard(pair), refusedWith(/空侧近 10 分钟有 1 笔.*\*\*\*5678/));
  // Older than the window: no longer counted.
  fake.income.set(SHORT.user, [{ asset: 'USD1', incomeType: 'TRANSFER', income: '5', tranId: 12_345_678, time: now - TAKEOVER_WINDOW_MS - 1 }]);
  await guard(pair);

  fake.income.set(SHORT.user, [{ asset: 'USD1', incomeType: 'TRANSFER', income: 'oops', tranId: 3, time: now - 1_000 }]);
  await assert.rejects(guard(pair), refusedWith(/读取不完整/));
  fake.income.delete(SHORT.user);

  fake.openOrders.set(LONG.user, [{ symbol: 'BTCUSDT', clientOrderId: 'adl_0123456789abcdef', orderId: 1 }, { symbol: 'ETHUSDT', clientOrderId: 'manual-1', orderId: 2 }]);
  await assert.rejects(guard(pair), refusedWith(/多侧有未结束的 ADL 减仓挂单（BTCUSDT）/));
  fake.openOrders.set(LONG.user, [{ symbol: 'ETHUSDT', clientOrderId: 'manual-1', orderId: 2 }]);
  await guard(pair);

  // Both sides together must be hedged within 0.5 % of the larger total in every symbol.
  const risk = (user: string, positionSide: 'LONG' | 'SHORT', positionAmt: string) => fake.risk.set(user, [{ symbol: 'BTCUSDT', positionSide, positionAmt, entryPrice: '50000', markPrice: '50000', unRealizedProfit: '0', updateTime: now - 1_000 }]);
  risk(LONG.user, 'LONG', '0.004');
  await assert.rejects(guard(pair), refusedWith(/两侧持仓偏差超过 0.5%：BTCUSDT 多 0.004 \/ 空 0，差 100.000%/));
  risk(SHORT.user, 'SHORT', '-0.004');
  await guard(pair);
  risk(LONG.user, 'LONG', '1');
  risk(SHORT.user, 'SHORT', '-0.995');
  await guard(pair);
  risk(SHORT.user, 'SHORT', '-0.994');
  await assert.rejects(guard(pair), refusedWith(/BTCUSDT 多 1 \/ 空 0.994，差 0.600%/));
  risk(SHORT.user, 'SHORT', '-1.004');
  await guard(pair);
  risk(LONG.user, 'LONG', '0.004');
  risk(SHORT.user, 'SHORT', '-0.004');

  fake.script('GET /fapi/v3/income', () => json({ code: -1001, msg: 'disconnected' }, 500));
  await assert.rejects(guard(pair), refusedWith(/无法读取多侧划转流水/));
});

test('飞书告警：事件转消息，同一持续问题 30 分钟内只发一次，未送达的按退避重发，签名按飞书规则', async () => {
  const dir = tempDir();
  try {
    let clock = 1_800_000_000_000, seq = 0;
    const log: EventRow[] = [];
    const add = (type: string, detail: Record<string, unknown>) => log.push({ seq: ++seq, type, at: clock, json: JSON.stringify(detail) });
    add('transfer-settled', { pair: 'p1', transfer: 'old', basis: 'nonce_expired_unreadable' });
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    let failing = true;
    let pairs: PairState[] = [{ ...margin('0', '0', clock), id: 'p1' }];
    const lines: string[] = [];
    const notifier = createNotifier({
      file: join(dir, 'notify.sqlite'), events: (after, limit) => log.filter(row => row.seq > after).slice(0, limit), latestSeq: () => seq,
      pairs: () => pairs, incidentPair: id => id === 'inc-1' ? 'p1' : null, now: () => clock, log: line => lines.push(line),
      feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh', secret: 'sec' },
      fetchImpl: async (url, init) => {
        posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return failing ? json({ code: 19021, msg: 'sign match fail' }) : json({ code: 0, msg: 'success' });
      },
    });
    // The event from before the notifier existed is not replayed.
    notifier.poll();
    assert.equal(notifier.pending(), 0);

    add('transfer-sent', { pair: 'p1', transfer: 'abcdef1234', state: 'unknown' });
    add('transfer-sent', { pair: 'p1', transfer: 'routine', state: 'acknowledged' });
    add('adl-incident-blocked', { incident: 'inc-1', reason: '挂单未结束' });
    add('adl-incident-blocked', { incident: 'inc-1', reason: '挂单未结束（第二次）' });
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
    assert.match(rendered, /划转结果未知[\s\S]*配对 p1 划转 abcdef12[\s\S]*ADL 受阻[\s\S]*配对 p1：挂单未结束/);
    assert.ok(lines.some(line => /飞书发送失败：.*19021/.test(line)));
    // Backed off: not due again at once.
    await notifier.flush();
    assert.equal(posts.length, 1);
    failing = false;
    clock += 5_000;
    await notifier.flush();
    assert.equal(posts.length, 2);
    assert.equal(notifier.pending(), 0);

    // The same ongoing problem again after 30 minutes is posted again.
    clock += 30 * 60_000;
    add('adl-incident-blocked', { incident: 'inc-1', reason: '仍未结束' });
    notifier.poll();
    assert.equal(notifier.pending(), 1);

    // An idle note with the gap within the threshold is normal: nothing, however long it lasts (the false alarm of v0.4.3).
    const texts = () => (db => { try { return (db.prepare('SELECT text FROM outbox ORDER BY id').all() as { text: string }[]).map(row => row.text); } finally { db.close(); } })(new DatabaseSync(join(dir, 'notify.sqlite')));
    const pair = (long: string, short: string, over: Partial<PairState> = {}): PairState[] => [{ ...margin(long, short, clock), id: 'p1', ...over }];
    const before = notifier.pending();
    pairs = pair('2000', '1284.3', { note: '两侧可用余额差 715.7 USD1 未超过划转门槛 1000 USD1（须严格大于）', noteIdle: true });
    notifier.poll();
    clock += 30 * 60_000;
    notifier.poll();
    assert.equal(notifier.pending(), before, '差额未超过门槛不告警');

    // Gap above the threshold: reported after 60 s with both balances, the gap and the threshold; repeated every 2 minutes.
    pairs = pair('3000', '1000');
    notifier.poll();
    clock += FAULT_AFTER_MS - 1;
    notifier.poll();
    assert.equal(notifier.pending(), before, '未满 60 秒不告警');
    clock += 1;
    notifier.poll(); notifier.poll();
    assert.equal(notifier.pending(), before + 1);
    assert.match(texts().at(-1)!, /【保证金平衡异常】配对 p1 已持续 60 秒：两侧可用余额差 2000 USD1 超过划转门槛 1000 USD1。两侧可用余额 多 3000 \/ 空 1000 USD1，差额 2000 USD1，划转门槛 1000 USD1（\d\d:\d\d:\d\d 读取）/);
    clock += FAULT_REPEAT_MS - 1;
    notifier.poll();
    assert.equal(notifier.pending(), before + 1);
    clock += 1;
    notifier.poll();
    assert.equal(notifier.pending(), before + 2);
    assert.match(texts().at(-1)!, /【保证金平衡仍异常】配对 p1 已持续 3 分钟/);
    // Balances from before the last settlement, or none at all, neither end nor restart the report.
    pairs = pair('2000', '1500', { balancesFresh: false });
    notifier.poll();
    pairs = pair('2000', '1500', { balances: null, balancesFresh: false });
    notifier.poll();
    assert.equal(notifier.pending(), before + 2, '余额未知不算恢复');
    // Recovery once, with the whole duration.
    pairs = pair('2000', '1500');
    notifier.poll(); notifier.poll();
    assert.equal(notifier.pending(), before + 3);
    assert.match(texts().at(-1)!, /【保证金平衡恢复】配对 p1，异常共约 3 分钟：两侧可用余额 多 2000 \/ 空 1500 USD1，差额 500 USD1/);

    // A confirmed transfer is progress: the 60 s wait restarts, so a pair balancing in steps is not reported; a transfer
    // that did not go through (expired, rejected) is no progress.
    pairs = pair('9000', '1000', { blocked: '本配对有未结清的划转' });
    notifier.poll();
    clock += 50_000;
    add('transfer-settled', { pair: 'p1', transfer: 'step1', state: 'confirmed', basis: 'acknowledged' });
    notifier.poll();
    clock += 50_000;
    add('transfer-settled', { pair: 'p1', transfer: 'step2', state: 'expired-unverified', basis: 'nonce_expired_unreadable' });
    notifier.poll();
    assert.equal(notifier.pending(), before + 3 + 1, '有划转成功，重新计时（另有结清依据的事件通知）');
    clock += 10_000;
    notifier.poll();
    assert.equal(notifier.pending(), before + 5);
    assert.match(texts().at(-1)!, /【保证金平衡异常】配对 p1 已持续 110 秒：本配对有未结清的划转/);
    // An idle note does not hide a gap above the threshold; a switched-off pair is dropped without a recovery notice.
    pairs = pair('9000', '1000', { note: 'ADL 减仓单正在发送或挂单，本轮不划转', noteIdle: true });
    clock += FAULT_REPEAT_MS;
    notifier.poll();
    assert.equal(notifier.pending(), before + 6);
    assert.match(texts().at(-1)!, /仍异常[\s\S]*超过划转门槛 1000 USD1；ADL 减仓单/);
    pairs = [{ ...pairs[0]!, enabled: false }];
    notifier.poll();
    assert.equal(notifier.pending(), before + 6);

    // An alert whose insert fails is not counted as posted: the next poll retries it.
    const outboxDb = new DatabaseSync(join(dir, 'notify.sqlite'));
    const breakOutbox = (broken: boolean) => outboxDb.exec(broken ? "CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;" : 'DROP TRIGGER fail_outbox');
    try {
      pairs = pair('3000', '1000');
      notifier.poll();
      clock += FAULT_AFTER_MS;
      breakOutbox(true);
      const logged = lines.length;
      notifier.poll();
      assert.equal(notifier.pending(), before + 6, '入队失败不算已发');
      assert.ok(lines.slice(logged).some(line => /保证金平衡告警未能入队/.test(line)));
      assert.ok(!lines.slice(logged).some(line => line.startsWith('告警：')), '回滚的插入不记作已告警');
      breakOutbox(false);
      clock += 1_000;
      notifier.poll();
      assert.equal(notifier.pending(), before + 7);
      assert.match(texts().at(-1)!, /^【保证金平衡异常】配对 p1/);
      // The recovery fails once: kept, posted on the next poll, once.
      pairs = pair('2000', '1500');
      breakOutbox(true);
      notifier.poll();
      breakOutbox(false);
      assert.equal(notifier.pending(), before + 7);
      notifier.poll(); notifier.poll();
      assert.equal(notifier.pending(), before + 8);
      assert.match(texts().at(-1)!, /^【保证金平衡恢复】配对 p1/);
      // The anomaly ends before its first report can be queued. Repeated failures preserve the original evidence.
      pairs = pair('4000', '1000');
      notifier.poll();
      clock += FAULT_AFTER_MS;
      breakOutbox(true);
      notifier.poll();
      pairs = pair('3500', '1000');
      notifier.poll();
      pairs = pair('2000', '1500');
      notifier.poll(); notifier.poll();
      assert.equal(notifier.pending(), before + 8);
      pairs = pair('7500', '1000');
      notifier.poll();
      clock += FAULT_AFTER_MS;
      notifier.poll();
      pairs = pair('1200', '1100');
      notifier.poll();
      pairs = pair('0', '0', { balancesFresh: false });
      breakOutbox(false);
      notifier.poll(); notifier.poll();
      assert.equal(notifier.pending(), before + 9);
      assert.match(texts().at(-1)!, /^【保证金平衡异常（已恢复）】配对 p1，.*差 3000 USD1.*首报未能入队，现已恢复：.*差额 500 USD1.*另有 1 次异常已恢复/);
      // Removing or disabling a pair ends monitoring; neither action is evidence that its balances recovered.
      for (const keepDisabled of [false, true]) {
        pairs = pair('4000', '1000'); notifier.poll();
        clock += FAULT_AFTER_MS;
        breakOutbox(true); notifier.poll();
        pairs = keepDisabled ? pair('2000', '1500', { enabled: false }) : [];
        notifier.poll(); breakOutbox(false);
        pairs = pair('2000', '1500'); notifier.poll();
        assert.equal(notifier.pending(), before + 9);
      }
      // An unrelated event waiting on the same broken queue must not stop this round's balance observation.
      pairs = pair('9000', '1000');
      notifier.poll();
      clock += 20_000;
      add('transfer-settled', { pair: 'p1', transfer: 'progress', state: 'confirmed', basis: 'acknowledged' });
      add('transfer-sent', { pair: 'p1', transfer: 'deferred-event', state: 'unknown' });
      breakOutbox(true);
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      clock += FAULT_AFTER_MS;
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      pairs = pair('2000', '1500');
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      breakOutbox(false);
      notifier.poll(); notifier.poll();
      assert.equal(notifier.pending(), before + 11);
      assert.match(texts().at(-2)!, /【划转结果未知】/);
      assert.match(texts().at(-1)!, /【保证金平衡异常（已恢复）】.*差 8000 USD1/);
      // The blocked first page is not the latest transfer history. A confirmed transfer on page two restarts the timer.
      pairs = pair('9000', '1000');
      notifier.poll();
      add('transfer-sent', { pair: 'p1', transfer: 'page-one', state: 'unknown' });
      for (let i = 1; i < 500; i++) add('transfer-sent', { pair: 'p1', state: 'acknowledged' });
      breakOutbox(true);
      clock += 50_000;
      add('transfer-settled', { pair: 'p1', transfer: 'page-two', state: 'confirmed', basis: 'acknowledged' });
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      clock += 10_000;
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      clock += 5_000;
      pairs = pair('2000', '1500');
      assert.throws(() => notifier.poll(), /disk I\/O error/);
      breakOutbox(false);
      notifier.poll(); notifier.poll();
      assert.equal(notifier.pending(), before + 12);
      assert.match(texts().at(-1)!, /【划转结果未知】.*page-one/);
    } finally { outboxDb.close(); }
    await notifier.flush();
    notifier.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('保证金告警：事件源故障时仍报告余额恢复，待确认划转进度后再判断新异常', async () => {
  let clock = 0, unreadable = false;
  const rows: EventRow[] = [], lines: string[] = [], sent: string[] = [];
  let pair = margin('3000', '1000', clock);
  const notifier = createNotifier({
    file: ':memory:', latestSeq: () => rows.length, pairs: () => [pair], incidentPair: () => null,
    events: (after, limit) => { if (unreadable) throw new Error('事件不可读'); return rows.slice(after, after + limit); },
    now: () => clock, log: line => lines.push(line), feishu: { webhook: 'https://example.invalid', secret: null },
    fetchImpl: async (_url, init) => {
      sent.push(...extractCardAlerts(JSON.parse(String(init.body)) as Record<string, unknown>));
      return json({ code: 0 });
    },
  });
  try {
    notifier.poll();
    clock += FAULT_AFTER_MS;
    notifier.poll();
    unreadable = true;
    rows.push({ seq: 1, at: clock, type: 'transfer-sent', json: '{}' });
    pair = margin('1500', '1000', clock);
    assert.throws(() => notifier.poll(), /事件不可读/);
    assert.match(lines.at(-1)!, /保证金平衡恢复/);
    await notifier.flush();
    assert.equal(sent.filter(line => line.startsWith('【保证金平衡恢复】')).length, 1);
    pair = margin('4000', '1000', clock);
    assert.throws(() => notifier.poll(), /事件不可读/);
    clock += FAULT_AFTER_MS;
    rows.push({ seq: 2, at: clock, type: 'transfer-settled', json: JSON.stringify({ pair: pair.id, state: 'confirmed', basis: 'acknowledged' }) });
    assert.throws(() => notifier.poll(), /事件不可读/);
    assert.equal(notifier.pending(), 0);
    unreadable = false;
    notifier.poll();
    assert.equal(notifier.pending(), 0, '确认划转后要重新计时');
    clock += FAULT_AFTER_MS;
    notifier.poll();
    assert.equal(notifier.pending(), 1);
    assert.match(lines.at(-1)!, /保证金平衡异常.*差 3000 USD1/);
  } finally { notifier.close(); }
});

test('保证金告警判定：受阻、非空闲说明、差额超过门槛（严格大于）才算异常；余额缺失、过期或读不出时不判定', () => {
  const base = (long: string, short: string, over: Partial<PairState> = {}) => ({ ...margin(long, short, 1), threshold: '10', ...over });
  assert.equal(marginProblem(base('15', '5')), null, '差额等于门槛不算');
  assert.match(String(marginProblem(base('5', '15.01'))), /差 10\.01 USD1 超过划转门槛 10 USD1/);
  assert.equal(marginProblem(base('1', '2', { note: '低于最小划转额', noteIdle: true })), null);
  assert.equal(marginProblem(base('1', '2', { note: '余额读取失败' })), '余额读取失败');
  assert.equal(marginProblem(base('1', '1', { blocked: '本配对有未结清的划转' })), '本配对有未结清的划转');
  assert.equal(marginProblem(base('x', '1')), 'unknown');
  assert.equal(marginProblem(base('100', '1', { balancesFresh: false })), 'unknown', '早于最近一笔结算的余额不判定');
  assert.equal(marginProblem(base('1', '1', { balances: null, balancesFresh: false })), 'unknown');
});

test('飞书告警：未配置机器人时只写日志；事件说明覆盖结算依据与 ADL 结束', () => {
  const dir = tempDir();
  try {
    const lines: string[] = [];
    const notifier = createNotifier({ file: join(dir, 'n.sqlite'), events: () => [], latestSeq: () => 0, pairs: () => [], incidentPair: () => null, feishu: null, log: line => lines.push(line) });
    notifier.notify('【服务启动】测试');
    assert.equal(notifier.pending(), 0);
    assert.deepEqual(lines, ['告警：【服务启动】测试']);
    notifier.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const row = (type: string, detail: unknown): EventRow => ({ seq: 1, type, at: 0, json: JSON.stringify(detail) });
  assert.equal(describeEvent(row('transfer-settled', { pair: 'p', transfer: 't', basis: 'acknowledged' }), () => null), null);
  assert.match(describeEvent(row('transfer-settled', { pair: 'p', transfer: 't', basis: 'nonce_expired_partial_receipt' }), () => null)!.text, /人工核对/);
  assert.match(describeEvent(row('adl-incident-completed', { incident: 'i', unknown: 1 }), () => 'p9')!.text, /配对 p9.*1 笔减仓单结果未知/);
  assert.match(describeEvent(row('adl-incident-completed', { incident: 'i', unknown: 0, residuals: [{ symbol: 'XAGUSD1', quantity: '16.61', direction: 'long' }] }), () => 'p9')!.text, /容差内或不足一手，记为完成）：XAGUSD1 多出多仓 16.61/);
  assert.equal(describeEvent(row('history-pruned', {}), () => null), null);
  // A transfer that was on the wire at the last stop is announced at start, not only when it settles.
  assert.match(describeEvent(row('transfer-recovered', { pair: 'p', transfer: 't', state: 'unknown' }), () => null)!.text, /划转结果未知.*上次停止时正在发送/);
  assert.equal(describeEvent(row('transfer-recovered', { pair: 'p', transfer: 't', state: 'acknowledged' }), () => null), null);
  // Invalid pushes are not called a backlog.
  const invalidOnly = describeEvent(row('adl-push-dropped', { invalid: 2, overflow: 0 }), () => null)!.text;
  assert.match(invalidOnly, /2 条 ADL 成交推送格式无效/);
  assert.doesNotMatch(invalidOnly, /积压/);
  assert.match(describeEvent(row('adl-push-dropped', { invalid: 0, overflow: 5 }), () => null)!.text, /积压，丢弃 5 条；改由历史扫描补齐/);
});

test('飞书告警：超 16 KB 自动分批发送且只更新实际发出的批次，响应超 64 KB 时拒绝接收', async () => {
  const dir = tempDir();
  try {
    let clock = 1_800_000_000_000;
    const posts: Record<string, unknown>[] = [];
    let failOnPost = 0;
    let oversizedMode: 'none' | 'text' | 'stream' = 'none';
    const notifier = createNotifier({
      file: join(dir, 'notify-batch.sqlite'), events: () => [], latestSeq: () => 0, pairs: () => [], incidentPair: () => null,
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

test('服务装配：配对登记为停用，启用前做接管检查（含两侧对冲）；停用的配对不做 ADL；配置删掉的配对启动时停用', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    // Four takeover checks in a row (each reads open orders, income and positions of both sides) need more than the default.
    const config = parseServiceConfig({ ...configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'b', transfer: { longReserve: '5' } }]), budget: { limitPerMinute: 1200 } });
    let { executor, trading } = await wired(fake, store, config);
    assert.equal(executor.environment, 'mainnet');
    const [pair] = executor.transferPairs();
    assert.equal(pair!.enabled, false);
    assert.equal(pair!.config.longReserve, '5');

    // An ADL on a pair not yet taken over is left to the workbench: its pushes are not recorded and nothing is sent.
    const risk = (amount: string, side: 'LONG' | 'SHORT', at: number) => [{ symbol: 'BTCUSDT', positionSide: side, positionAmt: amount, entryPrice: '50000', markPrice: '50000', unRealizedProfit: '0', updateTime: at }];
    const adlPush = (at: number) => ({ e: 'ORDER_TRADE_UPDATE', E: at, T: at, o: { s: 'BTCUSDT', c: 'adl_autoclose', S: 'BUY', ps: 'SHORT', q: '0.004', z: '0.004', X: 'FILLED', ap: '50000', i: 1, T: at } });
    const now = Date.now();
    fake.risk.set(LONG.user, risk('0.004', 'LONG', now - 1_000));
    fake.accounts.get(LONG.user)!.positions = [{ symbol: 'BTCUSDT', positionSide: 'LONG', positionAmt: '0.004' }];
    fake.risk.set(SHORT.user, risk('0', 'SHORT', now - 1_000));
    trading.push(SHORT.user, adlPush(now - 500));
    for (let i = 0; i < 3; i++) await executor.tickAdl();
    assert.equal(fake.count('/fapi/v3/order'), 0);
    assert.equal(executor.recentAdlIncidents(10).length, 0);

    // A foreign transfer within the window refuses the takeover, and so does a hedge that is already off.
    fake.income.set(LONG.user, [{ asset: 'USD1', incomeType: 'TRANSFER', income: '-3', tranId: 991, time: now - 30_000 }]);
    await assert.rejects(executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's'), refusedWith(/多侧近 10 分钟/));
    fake.income.delete(LONG.user);
    await assert.rejects(executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's'), refusedWith(/两侧持仓偏差超过 0.5%：BTCUSDT 多 0.004 \/ 空 0/));
    assert.equal(executor.transferPairs()[0]!.enabled, false);
    fake.risk.set(SHORT.user, risk('-0.004', 'SHORT', now - 1_000));
    fake.accounts.get(SHORT.user)!.positions = [{ symbol: 'BTCUSDT', positionSide: 'SHORT', positionAmt: '-0.004' }];
    await executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's');
    assert.equal(executor.transferPairs()[0]!.enabled, true);

    // Switched off and on again: the ADL watch starts afresh at the second switch, not from the first one.
    await executor.tickAdl();
    const firstWatch = executor.adlPairs()[0]!.scans!.long!.coveredUntil;
    await executor.setTransferEnabled({ pairId: 'p1', enabled: false, requestId: randomUUID() }, 's');
    assert.equal(executor.adlPairs().length, 0);
    await new Promise(resolve => setTimeout(resolve, 30));
    const checksFrom = Date.now();
    await executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's');
    const rewatch = executor.adlPairs()[0]!.scans!;
    assert.ok(rewatch.long!.coveredUntil >= firstWatch + 30 && rewatch.short!.coveredUntil === rewatch.long!.coveredUntil, JSON.stringify(rewatch));
    // The watch starts a margin before the enable checks read anything, so an ADL during the checks is still found.
    // (50 ms for the moment between this clock read and the executor's own, far below the guard's reads.)
    assert.ok(rewatch.long!.coveredUntil <= checksFrom - 10_000 + 50, JSON.stringify(rewatch));
    assert.equal(rewatch.long!.pendingWindows, 0);
    // Enabling a pair that is already on (a repeated click) leaves its watch alone.
    await executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's');
    assert.equal(executor.adlPairs()[0]!.scans!.long!.coveredUntil, rewatch.long!.coveredUntil);

    // Taken over: the transfer pass balances USD1 (long 120.5 vs short 80) with the main account's signature.
    await executor.tickTransfers();
    const sent = fake.calls.filter(call => call.path === '/fapi/v3/subAccountTransfer');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.params.fromAccountAddress, LONG.user);
    assert.equal(sent[0]!.params.toAccountAddress, SHORT.user);
    assert.equal(sent[0]!.params.amount, '20.25');

    // An ADL after the takeover closes the short leg; the push is handled at once with a reduce-only batch on the long side.
    await executor.tickAdl();
    assert.equal(fake.count('/fapi/v3/order'), 0);
    const at = Date.now();
    fake.risk.set(SHORT.user, risk('0', 'SHORT', at));
    fake.accounts.get(SHORT.user)!.positions = [];
    trading.push(SHORT.user, adlPush(at));
    for (let i = 0; i < 5 && fake.count('/fapi/v3/order') === 0; i++) await executor.tickAdl();
    assert.equal(executor.recentAdlIncidents(10).length, 1);
    const order = fake.calls.find(call => call.method === 'POST' && call.path === '/fapi/v3/order');
    assert.ok(order, '接管后应发出减仓单');
    assert.deepEqual([order.params.symbol, order.params.side, order.params.positionSide, order.params.quantity], ['BTCUSDT', 'SELL', 'LONG', '0.004']);

    // Dropped from the config: switched off at the next start.
    executor.close();
    const lines: string[] = [];
    const again = await wired(fake, store, parseServiceConfig(configRaw([{ id: 'p2', main: 'main', long: 'a', short: 'b' }])), lines);
    executor = again.executor;
    assert.equal(executor.transferPairs().find(item => item.id === 'p1')!.enabled, false);
    assert.ok(lines.some(line => /p1 已不在配置中，已停用/.test(line)));
    // p2 reuses p1's sub-accounts, which the executor refuses; the old record stays, and the operator is told by alert.
    assert.ok(lines.some(line => /p2 登记失败/.test(line)));
    assert.ok(again.warnings.some(line => /p2 登记失败/.test(line)));
    // The left-over p1 (its ADL incident still open) keeps its accounts locked by this process.
    assert.deepEqual(new Set(again.writable), new Set([MAIN.user, LONG.user, SHORT.user]));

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
      config: parseServiceConfig(configRaw([])), dir, port: 0, app: APP,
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
    assert.equal(sent.filter(line => line.startsWith('【服务停止】')).length, stage === '停止收尾中' ? 1 : 0);
    assert.match(alerts[0]!, /其他实例已接管.*持有者已变化.*上次成功续租 \d{4}-.*本实例租约到期 \d{4}-.*检测时库内租约到期 \d{4}-.*北京时间/);
    assert.ok(!alerts[0]!.includes(successor));
    const logs = new DatabaseSync(join(dir, 'logs.sqlite'), { readOnly: true });
    try {
      const text = logs.prepare("SELECT text FROM lines WHERE text LIKE '写入租约已失去%'").get()?.text;
      assert.ok(typeof text === 'string' && alerts[0]!.includes(text));
      assert.ok(logs.prepare('SELECT 1 FROM lines WHERE text = ?').get(`告警：${alerts[0]}`));
    } finally { logs.close(); }
  });
}

test('服务告警：执行日志持续不可读时，运行中的服务仍投递已入队的保证金恢复', {
  skip: process.platform !== 'linux' && '正式服务使用 Linux 账户进程锁',
}, async t => {
  const dir = tempDir();
  const recovery = '【保证金平衡恢复】测试配对已恢复';
  const sent: string[] = [];
  const { startService } = await import('../src/service/main.ts');
  let run: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    try { await run?.shutdown(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  run = await startService({
    config: parseServiceConfig(configRaw([])), dir, port: 0, app: APP,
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

test('服务进程：本机页面只含 ASTER 部分，状态接口可读，用户推送按子账户建立，停止后全部收尾', async () => {
  const dir = tempDir();
  const fake = new FakeAster();
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const sockets: FakeSocket[] = [];
  const { startService } = await import('../src/service/main.ts');
  const { readFileSync } = await import('node:fs');
  try {
    const run = await startService({
      config: parseServiceConfig(configRaw()), secrets: { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT]]), feishu: null },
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
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie } })).json() as { transport: string; transfers: { pairs: { id: string; enabled: boolean }[] } };
    assert.equal(state.transport, 'live');
    assert.deepEqual(state.transfers.pairs.map(pair => [pair.id, pair.enabled]), [['p1', false]]);
    for (let i = 0; i < 100 && sockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sockets.length, 2, '每个子账户一条用户推送');
    const get = async (path: string, headers: Record<string, string> = { cookie }) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers }); return { status: response.status, body: await response.json() as Record<string, any> }; };
    // The watchdog's probe needs no login and turns ready once every loop has finished a round.
    let readiness = { status: 0, body: {} as Record<string, any> };
    for (let i = 0; i < 150 && readiness.status !== 200; i++) { readiness = await get('/api/ready', {}); if (readiness.status !== 200) await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.deepEqual([readiness.status, readiness.body], [200, { ready: true }], '就绪接口不用登录');
    for (const path of ['/api/status', '/api/transfer-pairs/p1/balances', '/api/transfer-pairs/p1/history', '/api/adl/pairs/p1/incidents', '/api/logs', '/api/logs/problems']) assert.equal((await get(path, {})).status, 401, `${path} 须登录`);
    // What the service writes (stdout and stderr) shows up on the log tab. Here the test runner shares stdout for its own
    // frames, so the startup line may follow one of them on the same row; on the server stdout carries whole lines only.
    let logs: { items: { text: string; level: string }[] } = { items: [] };
    for (let i = 0; i < 50 && !logs.items.some(row => row.text.includes('ASTER 服务已启动')); i++) {
      logs = (await get('/api/logs?limit=50')).body as typeof logs;
      if (!logs.items) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(logs.items?.some(row => row.text.includes('ASTER 服务已启动')), `启动日志进入页面日志：${JSON.stringify(logs).slice(0, 300)}`);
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
    assert.deepEqual([alerts.status, alerts.body.available, alerts.body.robot, alerts.body.groups.map((group: { id: string }) => group.id)], [200, true, false, ['system', 'aster', 'aster-wick', 'mev']]);
    assert.deepEqual([(await post('/api/feishu-alerts', { category: 'nope', enabled: false })).body.code, (await post('/api/feishu-alerts', { category: 'margin' })).status], ['alert_category', 400]);
    const muted = await post('/api/feishu-alerts', { category: 'service-lifecycle', enabled: false });
    assert.equal(muted.status, 200);
    const lifecycle = (body: Record<string, any>) => body.groups[0].categories.find((item: { id: string }) => item.id === 'service-lifecycle').enabled;
    assert.deepEqual([lifecycle(muted.body), lifecycle((await get('/api/feishu-alerts')).body)], [false, false]);
    const status = (await get('/api/status')).body;
    assert.equal(status.health.schemaVersion, 4, '主库结构不变');
    assert.deepEqual(status.health.loops.map((loop: { name: string }) => loop.name).sort(), ['ADL 循环', '划转循环', '历史清理', '持仓读取'].sort());
    assert.equal(status.budget.limitPerMinute, parseServiceConfig(configRaw()).budget.limitPerMinute);
    assert.deepEqual(status.streams.map((row: { account: string; connected: boolean }) => [row.account, row.connected]), [[`***${LONG.user.slice(-4)}`, true], [`***${SHORT.user.slice(-4)}`, true]]);
    assert.deepEqual([status.feishu.configured, status.samples], [false, { available: true, error: null }]);
    assert.deepEqual([status.summary.intervalMinutes, status.summary.fromPage, status.summary.robot], [30, true, null]);
    assert.doesNotMatch(JSON.stringify(status), new RegExp(LONG.user.slice(2, 20), 'i'), '状态里不出现完整账户地址');
    const balances = await get('/api/transfer-pairs/p1/balances?range=6h');
    assert.deepEqual([balances.status, balances.body.range, balances.body.points], [200, '6h', []]);
    assert.equal((await get('/api/transfer-pairs/p1/balances?range=1y')).status, 400);
    assert.deepEqual((await get('/api/transfer-pairs/p1/history?limit=5')).body, { items: [], next: null });
    assert.equal((await get('/api/transfer-pairs/p1/history?limit=51')).status, 400);
    assert.equal((await get('/api/transfer-pairs/p1/history?before=x')).body.code, 'invalid_cursor');
    assert.deepEqual((await get('/api/adl/pairs/p1/incidents')).body, { items: [], next: null });
    assert.equal((await get('/api/adl/pairs/p1/incidents?limit=21')).status, 400);
    assert.equal((await get('/api/transfer-pairs/bad%20id/history')).status, 404);
    assert.ok(existsSync(join(dir, 'data', 'samples.sqlite')), '余额采样在独立库文件里');
    await run.shutdown();
    await run.done;
    assert.ok(sockets.every(socket => socket.closed));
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
test('服务进程：没有配对也启动，页面导入接口可用；重启后沿用同一页面会话', async () => {
  const dir = tempDir();
  const fake = new FakeAster();
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { startService } = await import('../src/service/main.ts');
  const { mkdirSync, readFileSync, rmSync: remove } = await import('node:fs');
  const importDir = join(dir, 'import');
  mkdirSync(importDir);
  const start = () => startService({ config: parseServiceConfig(configRaw([])), secrets: { accounts: new Map(), feishu: null }, dir: join(dir, 'data'), port, fetchImpl: fake.fetch, importDir, app: APP, modules: moduleStates(configRaw([])) });
  const link = async () => {
    let value = '';
    for (let i = 0; i < 100 && !value; i++) { try { value = readFileSync(join(dir, 'data', 'access-url'), 'utf8').trim(); } catch { await new Promise(resolve => setTimeout(resolve, 20)); } }
    return value;
  };
  // A directory where the sample file belongs: the file cannot be opened, the service starts anyway.
  mkdirSync(join(dir, 'data', 'samples.sqlite'), { recursive: true });
  try {
    let run = await start();
    const cookie = (await fetch(await link(), { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie } })).json() as { transfers: { pairs: unknown[] } };
    assert.deepEqual(state.transfers.pairs, []);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/oil/market`, { headers: { cookie } })).status, 404, '没有 oil 时不提供原油接口');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/hynix/state`, { headers: { cookie } })).status, 404, '没有 oil 时也不提供海力士接口');
    for (const path of ['/api/goldoil/state', '/api/goldoil/market']) assert.equal((await fetch(`http://127.0.0.1:${port}${path}`, { headers: { cookie } })).status, 404, `没有 oil 时也不提供金油接口：${path}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/oil/rules`, { headers: { cookie } })).status, 404, '没有 oil 时不提供原油自动规则接口');
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie } })).json() as { samples: { available: boolean; error: string | null } };
    assert.equal(status.samples.available, false);
    assert.ok(!(status as unknown as { health: { loops: { name: string }[] } }).health.loops.some(loop => loop.name === '两腿任务循环'), '没有 oil 时不跑两腿任务循环');
    assert.ok(status.samples.error);
    const trend = await (await fetch(`http://127.0.0.1:${port}/api/transfer-pairs/p1/balances?range=7d`, { headers: { cookie } })).json() as Record<string, unknown>;
    assert.deepEqual([trend.pairId, trend.range, trend.points, trend.bucketMs], ['p1', '7d', [], 840_000], '采样库不可用时仍给出完整结构');
    assert.match(String(trend.unavailable), /余额采样库无法打开/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/transfer-pairs/p1/balances?range=1y`, { headers: { cookie } })).status, 400);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/import`, { headers: { cookie } })).json(), { result: null });
    // The settings page's module switches: the states come with the status, and a module never set up is refused before the helper is asked.
    assert.deepEqual((status as unknown as { modules: { key: string; state: string }[] }).modules.map(item => [item.key, item.state]), [['oil', 'absent'], ['options', 'absent'], ['monitor', 'absent'], ['asset', 'absent'], ['news', 'on'], ['varScreener', 'on']]);
    const absent = await fetch(`http://127.0.0.1:${port}/api/import`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ action: 'modules', modules: { oil: false } }) });
    assert.deepEqual([absent.status, ((await absent.json()) as { code: string }).code], [409, 'module_absent']);
    assert.ok(!existsSync(join(importDir, 'request.json')), '被拒绝的开关请求不交给导入助手');
    const submitted = await fetch(`http://127.0.0.1:${port}/api/import`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: JSON.stringify({ action: 'preview' }) });
    assert.equal(submitted.status, 200);
    const request = JSON.parse(readFileSync(join(importDir, 'request.json'), 'utf8')) as { id: string; action: string };
    assert.deepEqual(request, { ...request, id: ((await submitted.json()) as { id: string }).id, action: 'preview' });
    await run.shutdown(); await run.done;
    remove(join(dir, 'data', 'access-url'));
    run = await start();
    await link();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { cookie } })).status, 200, '重启后原 cookie 仍有效');
    await run.shutdown(); await run.done;
  } finally {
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

test('服务装配：配置里的 ADL 设置只在配对首次登记时作为初始值，之后以页面为准', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  const adlConfig = (id: string) => (JSON.parse((store.db.prepare('SELECT json FROM adl_pairs WHERE pair_id = ?').get(id) as { json: string }).json) as { config: unknown }).config;
  try {
    const config = parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'b', adl: { autoReduce: false, batchNotional: '500' } }]));
    let { executor } = await wired(fake, store, config);
    assert.equal(executor.transferPairs()[0]!.enabled, false);
    assert.deepEqual(adlConfig('p1'), { autoReduce: false, batchNotional: '500' });
    executor.setAdlConfig({ pairId: 'p1', requestId: randomUUID(), autoReduce: true, batchNotional: '800' }, 's');
    executor.close();
    const lines: string[] = [];
    let warnings: string[];
    ({ executor, warnings } = await wired(fake, store, config, lines));
    assert.deepEqual(adlConfig('p1'), { autoReduce: true, batchNotional: '800' }, '重启后保留页面上的修改');
    // The operator is told the config line no longer applies, in the log only (it would repeat at every start).
    assert.ok(lines.some(line => /p1 配置里的 adl 只在首次登记时作为初始值，页面当前为自动减仓开、单批 800/.test(line)), lines.join('\n'));
    assert.deepEqual(warnings, []);
    executor.close();
    assert.throws(() => parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'b', adl: { autoReduce: 'yes', batchNotional: '1' } }])), /配对 p1 的 adl 无效/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('服务装配：配置里的 transfer 只在配对首次登记时作为初始值，之后以页面为准；删掉又加回的配对沿用库里的参数', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    const pair = { id: 'p1', main: 'main', long: 'a', short: 'b', transfer: { threshold: '20' } };
    const config = parseServiceConfig({ ...configRaw([pair]), budget: { limitPerMinute: 600, adlReserve: 100 } });
    let { executor } = await wired(fake, store, config);
    assert.equal(executor.transferPairs()[0]!.config.threshold, '20', '首次登记用配置里的初始值');
    executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: executor.transferPairs()[0]!.config, config: { ...executor.transferPairs()[0]!.config, threshold: '35', cooldownMs: 60_000 } }, 's');
    executor.close();

    // The config still says 20 (and a new maxTransfer): the page's values stay, and the log says so.
    const changed = parseServiceConfig({ ...configRaw([{ ...pair, transfer: { threshold: '20', maxTransfer: '50' } }]), budget: { limitPerMinute: 600, adlReserve: 100 } });
    const lines: string[] = [];
    let warnings: string[];
    ({ executor, warnings } = await wired(fake, store, changed, lines));
    assert.deepEqual([executor.transferPairs()[0]!.config.threshold, executor.transferPairs()[0]!.config.cooldownMs, executor.transferPairs()[0]!.config.maxTransfer], ['35', 60_000, '1000']);
    assert.ok(lines.some(line => /p1 配置里的 transfer 只在首次登记时作为初始值，页面当前为 threshold=35、maxTransfer=1000、cooldownMs=60000，以页面为准/.test(line)), lines.join('\n'));
    assert.deepEqual(warnings, []);
    executor.close();

    // Dropped from the config, then added back: the stored settings come back with it.
    ({ executor } = await wired(fake, store, parseServiceConfig(configRaw([]))));
    executor.close();
    ({ executor } = await wired(fake, store, config));
    assert.equal(executor.transferPairs()[0]!.config.threshold, '35');
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('服务装配：页面改短检查间隔时按全部配对重算空闲请求权重，超过上限减 ADL 预留即拒绝并给出最短可用间隔；启动时超出只记日志', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    // One pair at 5 s: 100 headroom + 120 balance checks + 140 positions and scans = 360 of the 500 left after the reserve.
    const config = parseServiceConfig({ ...configRaw(), budget: { limitPerMinute: 600, adlReserve: 100 } });
    let { executor } = await wired(fake, store, config);
    const set = (checkIntervalMs: number) => executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: executor.transferPairs()[0]!.config, config: { ...executor.transferPairs()[0]!.config, checkIntervalMs } }, 's');
    assert.throws(() => set(1_000), (error: unknown) => error instanceof ContractError && error.status === 409 && error.code === 'budget_exceeded'
      && /约为每分钟 840，超过每分钟上限 600 减去 ADL 预留 100 后的 500；当前最短可用 2308 毫秒（约 2.4 秒）/.test(error.message));
    assert.equal(executor.transferPairs()[0]!.config.checkIntervalMs, 5_000);
    // The shortest one named fits; longer ones always do.
    assert.equal(set(2_308).config.checkIntervalMs, 2_308);
    assert.equal(set(60_000).config.checkIntervalMs, 60_000);
    set(2_308);
    executor.close();

    // A smaller budget at the next start: the stored 2.3 s overruns it; the service starts and only logs.
    const tight = parseServiceConfig({ ...configRaw(), budget: { limitPerMinute: 400, adlReserve: 40 } });
    const lines: string[] = [];
    ({ executor } = await wired(fake, store, tight, lines));
    assert.ok(lines.some(line => /每分钟约需请求权重 500，超过每分钟上限 400 减去 ADL 预留 40 后的 360/.test(line)), lines.join('\n'));
    // Changes that add nothing still go through; a shorter interval is refused. What is left would buy a 5 s interval,
    // but the stored 2.3 s already passes (it adds nothing), so that is the shortest named.
    assert.equal(executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: executor.transferPairs()[0]!.config, config: { ...executor.transferPairs()[0]!.config, threshold: '15' } }, 's').config.threshold, '15');
    assert.throws(() => executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: executor.transferPairs()[0]!.config, config: { ...executor.transferPairs()[0]!.config, checkIntervalMs: 2_000 } }, 's'), /当前最短可用 2308 毫秒/);
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('服务装配：其余配对已用满请求权重时，改短检查间隔的提示为不得短于当前间隔', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    // Only registered, never read at the venue: two more addresses are enough for the second pair.
    const OTHER_LONG = { ...LONG, user: '0x' + '4d'.repeat(20) }, OTHER_SHORT = { ...SHORT, user: '0x' + '5e'.repeat(20) };
    const pairs = [{ id: 'p1', main: 'main', long: 'a', short: 'b' }, { id: 'p2', main: 'main', long: 'a2', short: 'b2' }];
    const secrets: ServiceSecrets = { accounts: new Map([['main', MAIN], ['a', LONG], ['b', SHORT], ['a2', OTHER_LONG], ['b2', OTHER_SHORT]]), feishu: null };
    const wire = (config: ServiceConfig) => wireService(config, secrets, store, { fetchImpl: fake.fetch, log: () => {} });
    let { executor } = await wire(parseServiceConfig({ ...configRaw(pairs), budget: { limitPerMinute: 2000, adlReserve: 100 } }));
    const p2 = executor.transferPairs().find(pair => pair.id === 'p2')!.config;
    executor.setTransferConfig({ pairId: 'p2', requestId: randomUUID(), expected: p2, config: { ...p2, checkIntervalMs: 1_000 } }, 's');
    executor.close();
    // Sized for both at 5 s (620); p2 at 1 s now needs 1100 on its own share, leaving p1 nothing to shorten into.
    ({ executor } = await wire(parseServiceConfig({ ...configRaw(pairs), budget: { limitPerMinute: 720, adlReserve: 100 } })));
    const p1 = executor.transferPairs().find(pair => pair.id === 'p1')!.config;
    assert.throws(() => executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: p1, config: { ...p1, checkIntervalMs: 4_000 } }, 's'),
      (error: unknown) => error instanceof ContractError && error.code === 'budget_exceeded' && /其余配对已用满，不得短于当前的 5000 毫秒（约 5 秒）/.test(error.message), '');
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('服务装配：不在 config.json 里的配对从页面启用时，计入后超过请求权重即拒绝并说明；额度够才进入接管检查', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    let { executor } = await wired(fake, store, parseServiceConfig(configRaw()));
    executor.close();
    // Dropped from the config: left in the database switched off, and the budget is sized for no pair at all.
    ({ executor } = await wired(fake, store, parseServiceConfig({ ...configRaw([]), budget: { limitPerMinute: 300, adlReserve: 100 } })));
    assert.equal(executor.transferPairs()[0]!.enabled, false);
    const before = fake.calls.length;
    await assert.rejects(executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's'), (error: unknown) => error instanceof ContractError
      && error.status === 409 && error.code === 'budget_exceeded' && /配对 p1 不在 config.json 中，启用后按它的检查间隔 5000 毫秒计入，配对空闲时每分钟约需请求权重 360，超过每分钟上限 300 减去 ADL 预留 100 后的 200/.test(error.message));
    // Refused before the takeover checks spent any weight (only the ownership listing ran).
    assert.ok(fake.calls.slice(before).every(call => !/openOrders|income|positionRisk/.test(call.path)), JSON.stringify(fake.calls.slice(before).map(call => call.path)));
    assert.equal(executor.transferPairs()[0]!.enabled, false);
    executor.close();
    // With room for it, the switch goes through the takeover checks as for a configured pair.
    ({ executor } = await wired(fake, store, parseServiceConfig({ ...configRaw([]), budget: { limitPerMinute: 600, adlReserve: 100 } })));
    await executor.setTransferEnabled({ pairId: 'p1', enabled: true, requestId: randomUUID() }, 's');
    assert.equal(executor.transferPairs()[0]!.enabled, true);
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('服务装配：库里的划转参数通不过当前规则时改用 config.json 的 transfer 并告警，登记照常（换账户不失效）', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    const config = parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'a', short: 'b', transfer: { threshold: '20' } }]));
    let { executor } = await wired(fake, store, config);
    executor.close();
    // A record written under older rules: a ratio the current parse refuses.
    const row = store.db.prepare("SELECT json FROM transfer_pairs WHERE id = 'p1'").get() as { json: string };
    const record = JSON.parse(row.json) as { config: Record<string, unknown>; long: string };
    record.config.bufferRatio = '1.5';
    store.db.prepare("UPDATE transfer_pairs SET json = ? WHERE id = 'p1'").run(JSON.stringify(record));
    const lines: string[] = [];
    let warnings: string[];
    // The long and short accounts swapped in the config: an account change that must still be registered.
    ({ executor, warnings } = await wired(fake, store, parseServiceConfig(configRaw([{ id: 'p1', main: 'main', long: 'b', short: 'a', transfer: { threshold: '20' } }])), lines));
    const [pair] = executor.transferPairs();
    assert.deepEqual([pair!.config.threshold, pair!.config.bufferRatio, pair!.long.slice(-4)], ['20', '0.05', SHORT.user.slice(-4)]);
    assert.ok(warnings.some(line => /配对 p1 库里的划转参数不符合当前规则（现金保留比例须小于 1），已改用 config.json 的 transfer/.test(line)), warnings.join('\n'));
    assert.ok(!lines.some(line => /登记失败/.test(line)), lines.join('\n'));
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('飞书告警：页面修改划转参数发一条通知，只列改动字段（中文名与单位，冷却与间隔为秒），不含账户', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const fake = new FakeAster();
  try {
    const { executor } = await wired(fake, store, parseServiceConfig(configRaw()));
    const config = executor.transferPairs()[0]!.config;
    executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: config, config: { ...config, maxTransfer: '500', cooldownMs: 90_000, checkIntervalMs: 10_000 } }, 's');
    // The same values again change nothing and leave no event.
    executor.setTransferConfig({ pairId: 'p1', requestId: randomUUID(), expected: executor.transferPairs()[0]!.config, config: executor.transferPairs()[0]!.config }, 's');
    const rows = store.db.prepare("SELECT seq, type, at, json FROM events WHERE type = 'transfer-pair-config'").all() as unknown as EventRow[];
    assert.equal(rows.length, 1);
    const text = describeEvent(rows[0]!, () => null)!.text;
    assert.equal(text, '【划转参数已修改】配对 p1：单次划转上限 1000 → 500 USD1；划转冷却 30 → 90 秒；检查间隔 5 → 10 秒');
    for (const account of [MAIN.user, LONG.user, SHORT.user]) assert.ok(!text.toLowerCase().includes(account.toLowerCase().slice(2, 10)));
    executor.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('旧版 Ondo 遗留配置兼容：config.json、disabledModules、secrets.json 与工作台导入均平滑忽略已移除的 ondo', () => {
  const ondoOnly = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', ondo: { initial: { mode: 'observe' } } });
  assert.deepEqual(ondoOnly.pairs, []);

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
    { accounts: [], pairs: [], env: {} },
    { config: { secretsFile: '/etc/tp/secrets.json', ondo: {} }, secrets: { accounts: {}, ondo: { keyId: 'k', secret: 's' } } },
    { secretsFile: '/etc/tp/secrets.json' },
  );
  assert.deepEqual(imported.config.pairs, []);
  assert.deepEqual(imported.config.ondo, {});
  assert.deepEqual(imported.secrets.ondo, { keyId: 'k', secret: 's' });
});

test('配置与密钥：CrossEx 已移除，旧 config.json 与 secrets.json 残留字段按 fail-closed 拒绝并给出中文提示', () => {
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
