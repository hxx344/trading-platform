// Zerion's wallet positions read (src/asset/sources/zerion.ts) against a fake fetch: the request it sends, the valuation
// rules (loans negative, unpriced tokens listed but not counted, other chains and hidden positions dropped, the 200-row
// cap) and the refusals, none of which repeats the key, the address or Zerion's body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nameText, parseZerionPositions, readZerionPortfolio, readZerionPositions, retryAfterMs, symbolText, verifyZerionKey, ZERION_DETAIL_LIMIT, zerionDayResetMs, ZerionError,
} from '../src/asset/sources/zerion.ts';

const KEY = 'zk_dev_secret_key_0001';
const ADDRESS = '0x' + 'ab'.repeat(20);
const AT = Date.parse('2026-12-09T08:00:00Z');
type Call = { url: string; init: RequestInit | undefined };
const position = (chain: string, type: string, symbol: string, quantity: number, value: number | null, extra: Record<string, unknown> = {}) => ({
  type: 'positions', id: `${chain}-${symbol}-${type}`,
  attributes: { position_type: type, quantity: { float: quantity, numeric: String(quantity) }, price: value === null ? null : value / quantity, value, fungible_info: { symbol, name: symbol, flags: { verified: true } }, flags: { displayable: true }, ...extra },
  relationships: { chain: { data: { type: 'chains', id: chain } } },
});
function fake(answer: (url: string) => Response) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init }); return answer(String(url)); }) as typeof fetch;
  return { calls, fetcher };
}

test('读取请求：固定查询串、Basic 认证、不跟随重定向；估值按口径汇总', async () => {
  const body = { data: [
    position('ethereum', 'wallet', 'ETH', 2, 6000),
    position('base', 'deposit', 'USDC', 1000, 1000, { protocol: 'Aave V3' }),
    position('arbitrum', 'loan', 'USDT', 400, 400, { protocol: 'Aave V3' }),
    position('binance-smart-chain', 'wallet', 'NOPRICE', 50, null),
    position('polygon', 'wallet', 'POL', 10, 5),
    position('ethereum', 'wallet', 'HIDDEN', 1, 99, { flags: { displayable: false } }),
  ] };
  const { calls, fetcher } = fake(() => Response.json(body));
  const read = await readZerionPositions(KEY, ADDRESS, fetcher, undefined, () => AT);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `https://api.zerion.io/v1/wallets/${ADDRESS}/positions/?currency=usd&filter[positions]=no_filter&filter[chain_ids]=ethereum,base,arbitrum,binance-smart-chain&filter[trash]=only_non_trash&sort=value`);
  const headers = new Headers(calls[0]!.init?.headers);
  assert.equal(headers.get('authorization'), 'Basic ' + Buffer.from(KEY + ':').toString('base64'));
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(calls[0]!.init?.redirect, 'manual');
  assert.equal(read.total, 6000 + 1000 - 400);
  assert.equal(read.updatedAt, new Date(AT).toISOString());
  assert.deepEqual(read.details.map(d => [d.coin, d.account, d.quantity, d.value]), [
    ['ETH', 'Ethereum · 钱包 · 余额', 2, 6000],
    ['USDC', 'Base · Aave V3 · 存款', 1000, 1000],
    ['USDT', 'Arbitrum · Aave V3 · 借款', -400, -400],
    ['NOPRICE', 'BNB Chain · 钱包 · 余额', 50, 0],
  ]);
  assert.equal(read.details.find(d => d.coin === 'NOPRICE')!.price, 0);

  const check = fake(() => Response.json({ data: [] }));
  await verifyZerionKey(KEY, check.fetcher);
  assert.equal(check.calls[0]!.url, 'https://api.zerion.io/v1/chains/');
});

test('标准 Portfolio 包含 DeFi、限定四链、不重复扣借款，地址错误或明细合计不符时拒绝估值', async () => {
  const chains = { ethereum: 120, base: 20, arbitrum: -30, 'binance-smart-chain': 2, polygon: 888 };
  const types = { wallet: 1000, deposited: 20, locked: 2, staked: 8, borrowed: 30 };
  const attributes = { positions_distribution_by_chain: chains, positions_distribution_by_type: types, total: { positions: 1000 } };
  const data = { type: 'portfolio', id: ADDRESS.toUpperCase(), attributes };
  const { calls, fetcher } = fake(() => Response.json({ data }));
  const read = await readZerionPortfolio(KEY, ADDRESS, fetcher, undefined, () => AT);
  assert.equal(calls[0].url, `https://api.zerion.io/v1/wallets/${ADDRESS}/portfolio?currency=usd&filter[positions]=no_filter`);
  assert.equal(calls[0].init?.redirect, 'manual');
  assert.equal(new Headers(calls[0].init?.headers).get('authorization'), 'Basic ' + Buffer.from(KEY + ':').toString('base64'));
  assert.equal(read.total, 112);
  assert.equal(read.summaryOnly, true);
  assert.equal(read.updatedAt, new Date(AT).toISOString());
  assert.deepEqual(read.details.map(d => [d.account, d.value]), [
    ['Ethereum · 链上净值', 120], ['Base · 链上净值', 20], ['Arbitrum · 链上净值', -30], ['BNB Chain · 链上净值', 2],
  ]);
  const zero = { ...data, attributes: { positions_distribution_by_chain: {}, positions_distribution_by_type: { wallet: 0, deposited: 0, locked: 0, staked: 0, borrowed: 0 }, total: { positions: 0 } } };
  assert.equal((await readZerionPortfolio(KEY, ADDRESS, fake(() => Response.json({ data: zero })).fetcher)).total, 0);
  for (const invalid of [
    { ...data, id: '0x' + '12'.repeat(20) }, { ...data, type: 'positions' }, { ...data, attributes: {} },
    { ...data, attributes: { ...attributes, positions_distribution_by_chain: {} } },
    { ...data, attributes: { ...attributes, positions_distribution_by_chain: { ...chains, polygon: null } } },
    { ...data, attributes: { ...attributes, positions_distribution_by_type: { ...types, borrowed: 0 } } },
    { ...data, attributes: { ...attributes, total: { positions: 1001 } } },
  ]) {
    await assert.rejects(readZerionPortfolio(KEY, ADDRESS, fake(() => Response.json({ data: invalid })).fetcher), { kind: 'invalid' });
  }
  await assert.rejects(readZerionPortfolio(KEY, 'bad', fetcher), { kind: 'rejected' });
  assert.equal(calls.length, 1);
});

test('明细上限：超过 200 项合并为「其余 N 项」，超过 5000 项视为无效', () => {
  const many = Array.from({ length: ZERION_DETAIL_LIMIT + 5 }, (_, i) => position('ethereum', 'wallet', 'T' + i, 1, i + 1));
  const read = parseZerionPositions({ data: many }, AT);
  assert.equal(read.details.length, ZERION_DETAIL_LIMIT + 1);
  assert.equal(read.details[0]!.value, ZERION_DETAIL_LIMIT + 5);
  assert.deepEqual(read.details.at(-1), { coin: '多项', account: '其余 5 项', quantity: 0, price: 0, value: 1 + 2 + 3 + 4 + 5 });
  assert.equal(read.total, many.reduce((sum, _, i) => sum + i + 1, 0));
  assert.throws(() => parseZerionPositions({ data: Array.from({ length: 5001 }, () => position('ethereum', 'wallet', 'X', 1, 1)) }, AT), (error: unknown) => error instanceof ZerionError && error.kind === 'invalid');
  assert.throws(() => parseZerionPositions({ data: 'x' }, AT), ZerionError);
});

test('币名与协议名只收可显示的短文本，地址样式一律拒绝', () => {
  assert.equal(symbolText('USDC.e'), 'USDC.e');
  assert.equal(symbolText(ADDRESS), null);
  assert.equal(symbolText('<script>'), null);
  assert.equal(nameText('  Uniswap V3 '), 'Uniswap V3');
  assert.equal(nameText('visit ' + ADDRESS), null);
  assert.equal(nameText('x'.repeat(41)), null);
  const read = parseZerionPositions({ data: [position('ethereum', 'wallet', ADDRESS, 1, 1, { fungible_info: { symbol: ADDRESS, name: 'claim at ' + ADDRESS } })] }, AT);
  assert.equal(read.details[0]!.coin, '未知代币');
});

test('拒绝与失败：固定文案，带 Retry-After；不回显 Key、地址与应答内容', async () => {
  const cases: [number, Record<string, string>, string, number | null][] = [
    [401, {}, 'unauthorized', null], [400, {}, 'rejected', null], [429, { 'retry-after': '120' }, 'rate-limited', 120_000],
    [429, { 'ratelimit-org-day-remaining': '12' }, 'rate-limited', null],
    [429, { 'ratelimit-org-day-remaining': '0', 'ratelimit-org-day-reset': '3600' }, 'quota-exhausted', 3_600_000],
    [429, { 'ratelimit-org-day-remaining': '0', 'retry-after': '60', 'ratelimit-org-day-reset': '3600' }, 'quota-exhausted', 3_600_000],
    [429, { 'ratelimit-org-month-remaining': '0', 'ratelimit-org-month-reset': '200000', 'retry-after': '1' }, 'month-exhausted', 200_000_000],
    [429, { 'ratelimit-org-month-remaining': '0', 'ratelimit-org-day-remaining': '0', 'ratelimit-org-day-reset': '800', 'retry-after': '900' }, 'month-exhausted', 900_000],
    [429, { 'ratelimit-org-second-remaining': '0', 'ratelimit-org-second-reset': '5', 'retry-after': '1' }, 'rate-limited', 5000],
    [429, { 'ratelimit-freeorgip-remaining': '0', 'ratelimit-freeorgip-reset': '20000', 'retry-after': '20000' }, 'ip-limited', 20_000_000],
    [429, { 'ratelimit-freeorgip-remaining': '0', 'ratelimit-freeorgip-reset': '20000' }, 'rate-limited', null],
    [503, { 'retry-after': '3' }, 'preparing', 3000], [500, {}, 'server', null], [404, {}, 'invalid', null], [302, { location: 'https://evil.example/' }, 'invalid', null],
  ];
  for (const [status, headers, kind, retry] of cases) {
    const { fetcher } = fake(() => new Response(`{"error":"${KEY} ${ADDRESS}"}`, { status, headers }));
    const error = await readZerionPositions(KEY, ADDRESS, fetcher).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof ZerionError, String(status));
    assert.equal(error.kind, kind);
    assert.equal(error.retryAfterMs, retry);
    assert.equal(error.perSecond, headers['ratelimit-org-second-remaining'] === '0');
    assert.ok(!error.message.includes(KEY) && !error.message.toLowerCase().includes(ADDRESS.slice(2)));
  }
  const offline = (async () => { throw new TypeError(`fetch failed ${KEY}`); }) as typeof fetch;
  const network = await readZerionPositions(KEY, ADDRESS, offline).catch((e: unknown) => e) as ZerionError;
  assert.equal(network.kind, 'network');
  assert.ok(!network.message.includes(KEY));
  const garbage = fake(() => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }));
  assert.equal((await readZerionPositions(KEY, ADDRESS, garbage.fetcher).catch((e: unknown) => e) as ZerionError).kind, 'invalid');
  const unused = fake(() => Response.json({ data: [] }));
  assert.equal((await readZerionPositions(KEY, '0x1234', unused.fetcher).catch((e: unknown) => e) as ZerionError).kind, 'rejected');
  assert.equal(unused.calls.length, 0);
  assert.equal(retryAfterMs(new Response(null, { headers: { 'retry-after': new Date(AT + 7000).toUTCString() } }), AT), 7000);
  assert.equal(retryAfterMs(new Response(null)), null);
  const resetAt = Math.floor(AT / 1000) + 7;
  assert.equal(zerionDayResetMs(new Response(null, { headers: { 'ratelimit-org-day-reset': String(resetAt) } }), AT), resetAt * 1000 - AT);
  assert.equal(zerionDayResetMs(new Response(null, { headers: { 'ratelimit-org-day-reset': 'soon' } }), AT), null);
  assert.equal(zerionDayResetMs(new Response(null), AT), null);
});

test('分页按资源身份去重，同币不同持仓分别计入，冲突或缺少身份拒绝整次更新', async () => {
  const first = position('ethereum', 'wallet', 'ETH', 1, 700);
  const second = { ...position('ethereum', 'wallet', 'ETH', 0.5, 300), id: 'other' };
  const next = 'https://api.zerion.io/v1/wallets/' + ADDRESS + '/positions/?page[after]=p2';
  const read = (repeat: unknown) => readZerionPositions(KEY, ADDRESS, fake(url => Response.json(url === next
    ? { data: [repeat, second] } : { data: [first], links: { next } })).fetcher);
  const result = await read(first);
  assert.deepEqual([result.total, result.details.length], [1000, 2]);
  for (const conflict of [{ ...first, id: null }, position('ethereum', 'wallet', 'ETH', 1, 650)]) {
    await assert.rejects(read(conflict), (e: unknown) => e instanceof ZerionError && e.kind === 'invalid');
  }
});
