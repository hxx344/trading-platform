import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { readCredentials } from '../src/crossex/credentials.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { Credentials, Venue } from '../src/crossex/types.ts';

const subject = 'setup-session';
const original = { key: 'test-key', secret: 'test-secret' };
const next = { key: 'replacement-key', secret: 'replacement-secret' };
const request = (requestId: string, bindingVersion: string, credentials: Credentials) =>
  ({ requestId, bindingVersion, credentials, confirm: true });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-setup-'));
  const flags = { uid: '42', locked: false, onAccount: undefined as (() => void) | undefined };
  const offline = (venue: Venue): Quote => ({
    venue, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0, funding: null, nextFunding: null,
    rule: null, ruleAt: 0, capacity: null, capacityAt: 0, capacityError: '离线', error: '离线',
  });
  const unexpected = async () => assert.fail('专户连接测试不应发送交易请求');
  const options: ServiceOptions = {
    dir, assertWriter() {},
    holdLocks: async () => {
      assert.equal(flags.locked, false);
      flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    market: { async read(short) { return { gate: offline('GATE'), short: offline(short) }; } },
    clientFactory: () => ({
      async account() {
        flags.onAccount?.();
        return {
          uid: flags.uid, at: Date.now(), available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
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
    dir, flags,
    state: () => service.state('BINANCE'),
    setup: (body: ReturnType<typeof request>) => service.command('setup', body, subject),
    status: (id: string) => service.status('setup', id, subject).state,
    seal: (requestId: string) => service.seal({ requestId, operation: 'setup', confirm: true }, subject).state,
    restart() { service.close(); assert.equal(flags.locked, false); service = openCrossEx(options); },
  };
}

for (const phase of ['BEGIN IMMEDIATE', 'COMMIT']) {
  for (const rotate of [false, true]) {
    test(`CrossEx ${rotate ? '同 UID 换钥' : '首次连接'}在 ${phase} 失败，原凭据及版本不变，未知原号可封存`, async t => {
      const f = fixture(t);
      if (rotate) await f.setup(request('initial', (await f.state()).bindingVersion, original));
      const version = (await f.state()).bindingVersion;
      const attempt = request('blocked', version, next);
      const blocker = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
      try {
        // 延迟至账户检查，确保服务已读过原号。写锁阻止开事务，共享读锁允许写入但阻止提交。
        f.flags.onAccount = () => blocker.exec(phase === 'BEGIN IMMEDIATE'
          ? 'BEGIN IMMEDIATE' : 'BEGIN; SELECT payload FROM ledger WHERE id=1');
        await assert.rejects(f.setup(attempt));
        assert.ok(blocker.isTransaction);
      } finally {
        f.flags.onAccount = undefined;
        if (blocker.isTransaction) blocker.exec('ROLLBACK');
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
  await f.setup(attempt);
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
