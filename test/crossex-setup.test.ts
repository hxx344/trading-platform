import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { readCredentials } from '../src/crossex/credentials.ts';
import { flat, openLedger } from '../src/crossex/ledger.ts';
import { emptyRebalanceState } from '../src/crossex/rebalance.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { Credentials, Venue } from '../src/crossex/types.ts';

const subject = 'setup-session';
const original = { key: 'test-key', secret: 'test-secret' };
const next = { key: 'replacement-key', secret: 'replacement-secret' };
const request = (requestId: string, bindingVersion: string, credentials: Credentials | null) =>
  ({ requestId, bindingVersion, credentials, confirm: true });

function fixture(t: TestContext, legacyEnabled = false) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-setup-'));
  if (legacyEnabled) {
    const book = openLedger(dir, () => {});
    try {
      book.update(s => {
        s.rebalance = emptyRebalanceState();
        s.rebalance.config.enabled = true;
        s.rebalance.config.mode = 'interval';
      });
    } finally { book.close(); }
  }
  const flags = {
    uid: '42', locked: false, now: Date.now(), freshQuotes: 0,
    onAccount: undefined as (() => void) | undefined,
    onWriter: undefined as (() => void) | undefined,
    onRelease: undefined as (() => void) | undefined,
  };
  const offline = (venue: Venue): Quote => ({
    venue, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0, funding: null, nextFunding: null,
    rule: null, ruleAt: 0, capacity: null, capacityAt: 0, capacityError: '离线', error: '离线',
  });
  const unexpected = async () => assert.fail('专户连接测试不应发送交易请求');
  const options: ServiceOptions = {
    dir, now: () => flags.now, assertWriter() { flags.onWriter?.(); },
    holdLocks: async () => {
      assert.equal(flags.locked, false);
      flags.locked = true;
      return { release() { flags.locked = false; flags.onRelease?.(); } };
    },
    market: { async read(short, fresh) {
      if (fresh) flags.freshQuotes++;
      return { gate: offline('GATE'), short: offline(short) };
    } },
    clientFactory: () => ({
      async account() {
        flags.onAccount?.();
        return {
          uid: flags.uid, at: flags.now, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
          leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null,
        };
      },
      async history() { return { orders: [], trades: [] }; },
      place: unexpected, lookup: unexpected, proveMissing: unexpected, setLeverage: unexpected,
    }),
  };
  let service = openCrossEx(options);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, flags, get service() { return service; },
    state: () => service.state('BINANCE'),
    setup: (body: ReturnType<typeof request>) => service.command('setup', body, subject),
    status: (id: string) => service.status('setup', id, subject).state,
    seal: (requestId: string) => service.seal({ requestId, operation: 'setup', confirm: true }, subject).state,
    restart() { service.close(); assert.equal(flags.locked, false); service = openCrossEx(options); },
  };
}

test('CX-SCHEDULER 未绑定账户拒绝启用自动调仓，重启残留配置有界等待且允许关闭', async t => {
  await t.test('旧接口未绑定不得开启', async t => {
    const f = fixture(t);
    const revision = f.service.readonlyState().revision;
    await assert.rejects(f.service.command('rebalance-config', {
      requestId: 'unbound', confirm: true, config: { enabled: true, mode: 'interval' },
    }, subject), /调仓账户|绑定/);
    assert.equal(f.service.status('rebalance-config', 'unbound', subject).state, 'rejected');
    assert.equal(f.service.readonlyState().revision, revision);
  });
  await t.test('无绑定的旧配置不能通过局部编辑续权，停用可落盘', async t => {
    const f = fixture(t, true);
    await assert.rejects(f.service.command('rebalance-config', {
      requestId: 'implicit', confirm: true, config: { intervalMin: 10 },
    }, subject), /调仓账户|绑定/);
    await f.service.command('rebalance-config', { requestId: 'disable', confirm: true, config: { enabled: false } }, subject);
    f.restart();
    assert.equal(f.service.readonlyState().rebalance!.config.enabled, false);
  });
  await t.test('旧配置重启后进入等待，不反复零延时调度', async t => {
    const f = fixture(t, true);
    f.restart();
    const start = f.service.readonlyState();
    assert.equal(start.configured, false);
    assert.equal(start.rebalance!.config.enabled, true);
    let reads = 0;
    f.flags.onAccount = () => { reads++; };
    const waits = await runSchedule(f);
    assert.deepEqual(waits, [60_000, 60_000]);
    assert.equal(reads, 0);
    assert.equal(f.flags.freshQuotes, 0);
    assert.equal(f.service.readonlyState().revision, start.revision);
  });
});

async function runSchedule(f: ReturnType<typeof fixture>) {
  const waits: number[] = [];
  let checks = 0;
  await f.service.run({
    // 零延时会跳过 pause，单独限制轮数以保证回归时能报告错误。
    stopped: () => waits.length >= 2 || ++checks > 80, notReady: () => null,
    pause: async ms => { waits.push(ms); f.flags.now += ms; },
  });
  return waits;
}

test('已绑定旧接口的自动调仓到期立即检查，随后按时唤醒', async t => {
  const f = fixture(t);
  await f.setup(request('bind', f.service.readonlyState().bindingVersion, original));
  await f.service.command('rebalance-config', {
    requestId: 'enable', confirm: true, config: { enabled: true, mode: 'interval', intervalMin: 10 },
  }, subject);
  f.restart();
  const start = f.flags.now;
  const reads: number[] = [];
  f.flags.onAccount = () => { reads.push(f.flags.now - start); };
  assert.deepEqual(await runSchedule(f), [30_000, 30_000]);
  assert.deepEqual(reads, [0, 30_000]);
  assert.equal(f.flags.freshQuotes, 2);
});

for (const phase of ['BEGIN IMMEDIATE', 'COMMIT']) {
  for (const rotate of [false, true]) {
    test(`CrossEx ${rotate ? '同 UID 换钥' : '首次连接'}在 ${phase} 失败，原凭据及版本不变，未知原号可封存`, async t => {
      const f = fixture(t);
      const dbPath = join(f.dir, 'crossex-koru.sqlite');
      assert.equal(existsSync(dbPath), false);
      const initialVersion = (await f.state()).bindingVersion;
      assert.equal(f.status('blocked'), 'unknown');
      assert.equal(existsSync(dbPath), false);
      if (rotate) {
        await f.setup(request('initial', initialVersion, original));
      } else if (phase === 'COMMIT') {
        assert.equal(f.seal('init'), 'rejected');
        assert.equal((await f.state()).bindingVersion, initialVersion);
      }
      if (rotate || phase === 'COMMIT') assert.equal(existsSync(dbPath), true);
      const version = (await f.state()).bindingVersion;
      const attempt = request('blocked', version, next);
      const blocker = new DatabaseSync(dbPath);
      try {
        // 延迟至账户检查，确保服务已读过原号。写锁阻止开事务；触发器在写入 commands 时触发回滚模拟提交失败。
        f.flags.onAccount = () => {
          if (phase === 'BEGIN IMMEDIATE') {
            blocker.exec('BEGIN IMMEDIATE');
          } else {
            blocker.exec(`CREATE TRIGGER block_cmd BEFORE INSERT ON commands WHEN NEW.requestId = 'blocked' BEGIN SELECT RAISE(ABORT, 'inject_commit_fail'); END`);
          }
        };
        await assert.rejects(f.setup(attempt));
        if (phase === 'BEGIN IMMEDIATE') assert.ok(blocker.isTransaction);
      } finally {
        f.flags.onAccount = undefined;
        if (blocker.isTransaction) blocker.exec('ROLLBACK');
        if (phase === 'COMMIT') blocker.exec('DROP TRIGGER IF EXISTS block_cmd');
        blocker.close();
      }
      assert.equal(f.status('blocked'), 'unknown');
      assert.equal((await f.state()).bindingVersion, version);
      assert.deepEqual(readCredentials(f.dir), rotate ? original : null);
      assert.equal(f.flags.locked, rotate);
      assert.equal(f.seal('blocked'), 'rejected');
      f.restart();
      assert.equal(f.status('blocked'), 'rejected');
      await assert.rejects(f.setup(attempt), /封存/);
      assert.deepEqual(readCredentials(f.dir), rotate ? original : null);
      assert.equal((await f.state()).bindingVersion, version);

      const retry = request('authorized', version, next);
      await f.setup(retry);
      f.restart();
      assert.equal(f.status('authorized'), 'accepted');
      const current = await f.state();
      assert.equal(current.account?.uid, '42');
      assert.notEqual(current.bindingVersion, version);
      await f.setup(retry);
      await assert.rejects(f.setup(request('stale', version, original)), /连接版本/);
      assert.equal((await f.state()).bindingVersion, current.bindingVersion);
      assert.deepEqual(readCredentials(f.dir), next);
    });
  }
}

test('CrossEx 受理后凭据文件落盘失败仍保持新版本，旧号不重写文件，只允许同 UID 修复', async t => {
  const f = fixture(t);
  const version = (await f.state()).bindingVersion;
  const path = join(f.dir, 'crossex-koru-credentials.json');
  mkdirSync(path);
  const attempt = request('save-failed', version, original);
  const reply = await f.setup(attempt);
  assert.match(reply.message, /凭据写入未确认/);
  const failed = await f.state();
  assert.equal(f.status('save-failed'), 'accepted');
  assert.notEqual(failed.bindingVersion, version);
  assert.equal(failed.account, null);
  assert.ok(failed.accountError);
  rmdirSync(path);
  f.restart();
  assert.equal(f.seal('save-failed'), 'accepted');
  await f.setup(attempt);
  assert.equal(readCredentials(f.dir), null);
  await assert.rejects(f.setup(request('stale', version, original)), /连接版本/);
  f.flags.uid = '43';
  await assert.rejects(f.setup(request('other', failed.bindingVersion, next)), /同一 UID/);
  assert.equal(readCredentials(f.dir), null);
  f.flags.uid = '42';
  await f.setup(request('repair', failed.bindingVersion, next));
  assert.equal((await f.state()).account?.uid, '42');
  assert.deepEqual(readCredentials(f.dir), next);
});

test('CrossEx 惰性建库：未写入前不落盘 sqlite，首次写入后建库并保持原 bindingVersion', async t => {
  const f = fixture(t);
  const dbPath = join(f.dir, 'crossex-koru.sqlite');
  assert.equal(existsSync(dbPath), false);
  const initial = await f.state();
  assert.equal(f.status('never-seen'), 'unknown');
  assert.equal(existsSync(dbPath), false);

  assert.equal(f.seal('first-write'), 'rejected');
  assert.equal(existsSync(dbPath), true);
  assert.equal((await f.state()).bindingVersion, initial.bindingVersion);
  f.restart();
  assert.equal((await f.state()).bindingVersion, initial.bindingVersion);
  assert.equal(f.status('first-write'), 'rejected');
});

test('CrossEx 解绑时删除凭据文件失败返回警示文案，保持新版本并释放锁', async t => {
  const f = fixture(t);
  const v0 = (await f.state()).bindingVersion;
  await f.setup(request('bind-init', v0, original));
  const v1 = (await f.state()).bindingVersion;
  assert.equal(f.flags.locked, true);

  const credPath = join(f.dir, 'crossex-koru-credentials.json');
  rmSync(credPath);
  mkdirSync(credPath);
  const reply = await f.setup(request('unbind-fail', v1, null));
  assert.match(reply.message, /未能确认原凭据文件已删除/);
  assert.notEqual(reply.message, '已停用专用连接');
  assert.equal(f.flags.locked, false);
  assert.equal(f.status('unbind-fail'), 'accepted');

  const after = await f.state();
  assert.equal(after.configured, false);
  assert.notEqual(after.bindingVersion, v1);
  assert.match(after.notice!, /未能确认原凭据文件已删除/);
  assert.ok(after.accountError);
  assert.equal(after.historyLoaded, false);
  assert.equal(after.historyError, after.accountError);

  rmdirSync(credPath);
  f.restart();
  const clean = await f.state();
  assert.equal(clean.configured, false);
  assert.equal(clean.accountError, null);
  assert.equal(clean.historyError, null);
  assert.equal(clean.historyLoaded, false);
  assert.match(clean.notice!, /未能确认原凭据文件已删除/);
  await f.setup(request('rebind', clean.bindingVersion, next));
  assert.equal((await f.state()).account?.uid, '42');
  assert.deepEqual(readCredentials(f.dir), next);
});

test('CrossEx bind 与解绑遇 beginStop 停机中断：受理前拒单释锁，受理后不写删凭据且返回警示文案', async t => {
  // 1) bind 受理前遇 beginStop：拒绝并释放账户锁，版本和凭据不变
  const f1 = fixture(t);
  const v1 = (await f1.state()).bindingVersion;
  f1.flags.onAccount = () => { f1.service.beginStop(); };
  await assert.rejects(f1.setup(request('bind-stop-before', v1, original)), /服务正在停止/);
  f1.flags.onAccount = undefined;
  assert.equal(f1.flags.locked, false);
  assert.equal(readCredentials(f1.dir), null);
  f1.restart();
  const s1 = await f1.state();
  assert.equal(s1.configured, false);
  assert.equal(s1.bindingVersion, v1);
  assert.equal(f1.status('bind-stop-before'), 'rejected');

  // 2) bind 受理后写凭据前遇 beginStop：不落盘凭据，返回明确警示文案而非假受理
  const f2 = fixture(t);
  const v2 = (await f2.state()).bindingVersion;
  let writerCalls = 0;
  f2.flags.onAccount = () => {
    f2.flags.onWriter = () => {
      writerCalls++;
      if (writerCalls === 3) f2.service.beginStop();
    };
  };
  const bindReply = await f2.setup(request('bind-stop-after', v2, original));
  f2.flags.onAccount = undefined;
  f2.flags.onWriter = undefined;
  assert.match(bindReply.message, /凭据写入未确认/);
  assert.doesNotMatch(bindReply.message, /已核实账户并受理连接变更/);
  assert.equal(readCredentials(f2.dir), null);
  f2.restart();
  const s2 = await f2.state();
  assert.equal(f2.status('bind-stop-after'), 'accepted');
  assert.notEqual(s2.bindingVersion, v2);
  assert.match(s2.notice!, /凭据写入未确认/);
  assert.ok(s2.accountError);

  // 3) setup(null) 受理后删凭据前遇 beginStop：不删除凭据，返回明确警示文案而非假受理
  const f3 = fixture(t);
  const v3 = (await f3.state()).bindingVersion;
  await f3.setup(request('bind-ok', v3, original));
  const v3Bound = (await f3.state()).bindingVersion;
  f3.flags.onRelease = () => { f3.service.beginStop(); };
  const unbindReply = await f3.setup(request('unbind-stop-after', v3Bound, null));
  f3.flags.onRelease = undefined;
  assert.match(unbindReply.message, /未能确认原凭据文件已删除/);
  assert.notEqual(unbindReply.message, '已停用专用连接');
  assert.equal(f3.flags.locked, false);
  assert.deepEqual(readCredentials(f3.dir), original);
  f3.restart();
  const s3 = await f3.state();
  assert.equal(f3.status('unbind-stop-after'), 'accepted');
  assert.equal(s3.configured, false);
  assert.notEqual(s3.bindingVersion, v3Bound);
  assert.match(s3.notice!, /未能确认原凭据文件已删除/);
});
