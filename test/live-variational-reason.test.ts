import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VenueError, type OrderRequest } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
import { createVariationalConnector } from '../src/live/variational.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import type { VariationalFetcher } from '../src/vendor/variational-market.mjs';
import { fakeVariationalToken } from './monitor-fake.ts';

test('P2-11 Variational place()：beforeSend 抛带 reasonCode 的 VenueError 时原样保留 reasonCode 且零写请求', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tp-live-var-reason-'));
  let now = Date.UTC(2026, 11, 27, 8, 0, 0);
  const wallet = '0x000000000000000000000000000000000000aBcD';
  const token = fakeVariationalToken(now + 3_600_000, 'initial', wallet);
  let orderPosts = 0;

  const fetcher: VariationalFetcher = async (url, init) => {
    const p = new URL(url).pathname;
    if (p === '/api/me') return Response.json({ token, address: wallet });
    if (p === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body)) as { instrument: unknown; qty: string };
      return Response.json({
        quote_id: 'q-reason-1',
        instrument: body.instrument,
        qty: body.qty,
        bid: '99.5',
        ask: '100.0',
        mark_price: '99.75',
        index_price: '99.75',
        timestamp: now,
        qty_limits: { bid: { min_qty: '0.1', max_qty: '100', min_qty_tick: '0.1' }, ask: { min_qty: '0.1', max_qty: '100', min_qty_tick: '0.1' } },
      });
    }
    if (p.startsWith('/api/orders')) {
      orderPosts++;
      return Response.json({}, { status: 500 });
    }
    return Response.json([]);
  };

  const session = createVariationalSession({ dir, fetcher, now: () => now, log() {} });
  t.after(async () => {
    session.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await session.update({ token, revision: 0 });
  const creds = session.tradingCredentials()!;
  const binding: AccountBinding = {
    venue: 'variational',
    environment: 'mainnet',
    accountMode: 'one-way',
    accountId: wallet.toLowerCase(),
    credentialVersion: creds.credentialVersion,
  };
  const connector = createVariationalConnector({
    session,
    fetcher,
    now: () => now,
    statsLookup: symbol => ({ symbol, contractType: 'perpetual', category: 'crypto', fundingIntervalS: 3600 }),
  });

  const request: OrderRequest = {
    clientOrderId: 'local-reason-1',
    symbol: 'BTCUSDT',
    side: 'buy',
    positionSide: 'long',
    quantity: '2',
    type: 'limit',
    limitPrice: '100.5',
    timeInForce: 'ioc',
    reduceOnly: false,
  };

  await assert.rejects(
    connector.place(binding, request, {
      signal: new AbortController().signal,
      beforeSend: () => {
        throw new VenueError('not-sent', '盘口在发送前已越界', { reasonCode: 'price_moved' });
      },
    }),
    (err: unknown) => err instanceof VenueError && err.kind === 'not-sent' && err.reasonCode === 'price_moved',
  );
  assert.equal(orderPosts, 0);
});
