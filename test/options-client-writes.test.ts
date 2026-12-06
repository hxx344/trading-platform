import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VenueError } from '../src/connector.ts';
import { BybitRefusal, createOptionsClient } from '../src/options/client.ts';
import { fail, ok } from './options-fake.ts';

const credentials = { apiKey: 'options-test-key', apiSecret: 'options-test-secret' };
const order = { symbol: 'BTC-15NOV26-116000-C', side: 'Buy' as const, qty: '1', price: '200', link: 'tpo-fixture', reduceOnly: false };
const rejected = (code: number) => (error: unknown) => error instanceof BybitRefusal && error.code === code;
const uncertain = (error: unknown) => error instanceof VenueError && error.kind === 'uncertain';

test('期权客户端按写接口区分拒绝、重复编号和未知结果', async t => {
  const cases = [
    ['create', 10003, 403, true], ['create', 110007, 200, true], ['amend', 110001, 200, true],
    ['cancel', 110001, 200, true], ['create', 110001, 200, false], ['cancel', 110003, 200, false],
    ['create', 10014, 200, false], ['create', 110072, 200, false], ['amend', 110079, 200, false],
    ['create', 765432, 400, false], ['create', 10002, 503, false], ['cancel', 110001, 502, false],
  ] as const;
  for (const [op, code, status, definite] of cases) await t.test(`${op} HTTP ${status} / ${code}`, async () => {
    const paths: string[] = [];
    const client = createOptionsClient({ credentials, fetchImpl: async url => {
      paths.push(new URL(url).pathname);
      return fail(code, status);
    } });
    const signal = new AbortController().signal;
    const write = op === 'create' ? client.create(order, signal) : op === 'amend'
      ? client.amend(order.symbol, order.link, '210', signal) : client.cancel(order.symbol, order.link, signal);
    await assert.rejects(write, definite ? rejected(code) : uncertain);
    assert.deepEqual(paths, ['/v5/order/' + op]);
  });
});

test('期权客户端只在首次 10002 后成功校时才按原委托重发一次', async t => {
  const at = Date.UTC(2026, 10, 13), signal = new AbortController().signal;
  for (const outcome of ['accepted', 'timestamp-again', 'retry-unknown', 'clock-failed', 'clock-http-error', 'stopped'] as const) {
    await t.test(outcome, async () => {
      const paths: string[] = [], bodies: string[] = [], stamps: string[] = [];
      const client = createOptionsClient({ credentials, now: () => at, fetchImpl: async (url, init) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === '/v5/market/time') {
          if (outcome === 'clock-failed') return fail(10016, 503);
          const body = { retCode: 0, result: { timeNano: String(BigInt(at + 1_000) * 1_000_000n) } };
          return Response.json(body, { status: outcome === 'clock-http-error' ? 503 : 200 });
        }
        bodies.push(String(init.body));
        stamps.push(new Headers(init.headers).get('X-BAPI-TIMESTAMP')!);
        if (bodies.length === 1 || outcome === 'timestamp-again') return fail(10002);
        if (outcome === 'retry-unknown') return fail(110072, 503);
        return ok({ orderId: 'o1', orderLinkId: order.link });
      } });
      let guards = 0;
      const write = client.create(order, signal, () => {
        if (++guards === 2 && outcome === 'stopped') throw new Error('停止任务');
      });
      if (outcome === 'accepted') assert.deepEqual(await write, { orderId: 'o1', orderLinkId: order.link });
      else await assert.rejects(write, outcome === 'retry-unknown' ? uncertain : rejected(10002));
      const resent = outcome === 'accepted' || outcome === 'timestamp-again' || outcome === 'retry-unknown';
      const create = '/v5/order/create';
      assert.deepEqual(paths, resent ? [create, '/v5/market/time', create] : [create, '/v5/market/time']);
      assert.equal(guards, resent || outcome === 'stopped' ? 2 : 1);
      assert.equal(JSON.parse(bodies[0]!).orderLinkId, order.link);
      if (resent) assert.equal(bodies[1], bodies[0], '关联号、价格、数量和其余业务字段须完全相同');
      assert.deepEqual(stamps, resent ? [String(at), String(at + 1_000)] : [String(at)]);
    });
  }
  const client = createOptionsClient({ credentials, fetchImpl: async () => assert.fail('已取消的请求仍被发送') });
  await assert.rejects(client.create(order, AbortSignal.abort()), (error: unknown) => error instanceof VenueError && error.kind === 'not-sent');
});
