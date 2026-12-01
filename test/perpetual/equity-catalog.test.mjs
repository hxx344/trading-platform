import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateEquityList, readBybitEquities, verifyEquityGroups } from '../../scripts/perpetual-equities.mjs';
import { entropyShareIdentity } from '../../src/vendor/perpetual-additional-exchanges.mjs';

const row = (ticker, price, extra = {}) => ({ symbol: ticker + 'USD', canonical: ticker, ticker, price, ...extra });
const verify = sources => verifyEquityGroups(Object.keys(sources), Object.values(sources));

test('双报价 3% 边界与输入顺序无关，多报价只放行有官方锚点的中位数组', () => {
  for (const [a, b, count] of [[100, 103, 1], [103, 100, 1], [100, 103.01, 0], [103.01, 100, 0]]) {
    assert.equal(verify({ binance: [row('X', a, { region: 'US' })], gate: [row('X', b)] }).count, count);
  }
  const sources = { binance: [row('X', 100, { region: 'US' })], gate: [row('X', 101)], okx: [row('X', 200)] };
  const { verified, rejected } = verify(sources);
  assert.deepEqual([verified.binance.size, verified.gate.size, verified.okx.size], [1, 1, 0]);
  assert.match(rejected.join(' '), /部分交易所未通过/);
  sources.binance[0].price = 200; sources.okx[0].price = 100;
  assert.equal(verify(sources).count, 0, '唯一给出地区的场所没有通过价格核对');
});

test('Bybit 官方代码、GIGADEV、数字代码常用名和冲突在生成入口生效', () => {
  const named = row('GIGADEVICE', 99, { canonical: '03986', underlying: '03986', region: 'HK' });
  const sources = {
    bybit: [named, row('BBX', 102, { canonical: 'BB', underlying: 'BB', region: 'US' })],
    binance: [row('GIGADEV', 100, { region: 'HK' }), row('BBX', 101, { region: 'US' })],
    gate: [row('GIGADEVICE', 101)],
  };
  const { verified } = verify(sources);
  assert.deepEqual([...verified.bybit], [['GIGADEVICEUSD', 'GIGADEVICE=03986'], ['BBXUSD', 'BB']]);
  assert.equal(verified.binance.get('GIGADEVUSD'), 'GIGADEVICE');
  assert.equal(verified.gate.get('GIGADEVICEUSD'), 'GIGADEVICE');
  assert.equal(verified.binance.get('BBXUSD'), 'BB');
  sources.binance[0].region = 'US';
  assert.match(verify(sources).rejected.join(' '), /上市地区不一致/);
  const group = code => row('SHARED', 100, { symbol: code + 'USD', canonical: code, region: 'HK' });
  const collision = verify({ binance: [group('00001'), group('00002')], gate: [group('00001'), group('00002')] });
  assert.equal(collision.count, 0);
  assert.match(collision.rejected.join(' '), /两组不同的标的/);
});

test('Entropy 预上市市值合约即使误入清单也隔离，同一清单能放行普通每股合约', () => {
  const lookup = (venue, symbol) => venue === 'entropy' ? symbol.slice(3) : null;
  for (const symbol of ['io:OAI', 'io:ANTH']) {
    assert.deepEqual(entropyShareIdentity(symbol, lookup), { base: 'ENTROPY:' + symbol.slice(3) + ':MARKETCAP', displayBase: symbol.slice(3), comparable: false, contractUnit: '每 1 美元报价代表 10 亿美元市值' });
  }
  assert.equal(entropyShareIdentity('io:EXAMPLE', lookup).base, 'EQUITY:EXAMPLE');
});

const anchor = { status: 'Trading', contractType: 'LinearPerpetual', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'X', symbol: 'XUSDT', baseCoin: 'X', settleCoin: 'USDT', quoteCoin: 'USDT' };
function pagesFrom(pages, cursors) {
  return async url => {
    if (url.includes('/tickers?')) return { retCode: 0, result: { list: [{ symbol: anchor.symbol, bid1Price: '100', ask1Price: '100' }] } };
    const cursor = new URL(url).searchParams.get('cursor') ?? '';
    cursors.push(cursor);
    assert.ok(pages.has(cursor), '意外的目录游标 ' + cursor);
    return { retCode: 0, result: pages.get(cursor) };
  };
}
const page = (list, nextPageCursor = '') => ({ list, nextPageCursor });

test('Bybit 最后一页独有锚点会进入生成文件，最后一页正好 20000 条也算完整', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'equity-pages-')), target = join(dir, 'catalog.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cursors = [], request = pagesFrom(new Map([['', page([{}], 'second +/=')], ['second +/=', page([anchor])]]), cursors);
  const sources = { bybit: () => readBybitEquities(request), gate: async () => [row('X', 101)] };
  await generateEquityList({ sources, target, log() {} });
  assert.deepEqual(cursors, ['', 'second +/=']);
  assert.match(readFileSync(target, 'utf8'), /'bybit': 'XUSDT=X'/);
  const final = Array(19_999).fill({}).concat(anchor);
  assert.deepEqual((await readBybitEquities(pagesFrom(new Map([['', page(final)]]), []))).map(r => r.symbol), ['XUSDT']);
});

test('截断、循环和异常游标使 --check 及写入模式都在报告差异前失败，原文件逐字节保留', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'equity-incomplete-')), target = join(dir, 'catalog.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(target, '原清单\n');
  for (const [pages, expected] of [
    [[['', page(Array(20_000).fill({}), 'more')]], /已取 1 页.*仍有下一页/],
    [[['', page([anchor], 'A')], ['A', page([anchor], 'B')], ['B', page([anchor], 'A')]], /已取 3 页.*游标重复/],
    [[['', page([], 'A')], ['A', page([], 'A')]], /已取 2 页.*游标重复/],
    [[['', { list: [anchor], nextPageCursor: 42 }]], /已取 1 页.*游标/],
    [Array.from({ length: 100 }, (_, i) => [i ? String(i) : '', page([], String(i + 1))]), /已取 100 页.*仍有下一页/],
  ]) for (const check of [true, false]) {
    const logs = [], sources = { bybit: () => readBybitEquities(pagesFrom(new Map(pages), [])) };
    await assert.rejects(generateEquityList({ sources, target, check, log: line => logs.push(line) }), expected);
    assert.deepEqual(logs, []);
    assert.equal(readFileSync(target, 'utf8'), '原清单\n');
  }
});

test('Bybit 目录后续页和报价都须返回数值成功码，两种生成模式失败时保留旧文件', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'equity-response-')), target = join(dir, 'catalog.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(target, '已有股票目录\n');
  const request = pagesFrom(new Map([['', page([anchor], 'last')], ['last', page([])]]), []);
  for (const endpoint of ['目录', '报价']) for (const retCode of [undefined, 10001, '0']) {
    const sources = { bybit: () => readBybitEquities(async url => {
      const response = await request(url);
      if (endpoint === '目录' ? new URL(url).searchParams.get('cursor') === 'last' : url.includes('/tickers?')) {
        return retCode === undefined ? { result: response.result } : { ...response, retCode };
      }
      return response;
    }) };
    for (const check of [true, false]) {
      const logs = [];
      const error = endpoint === '目录' ? /目录.*已取 2 页.*retCode/ : /报价.*retCode/;
      await assert.rejects(generateEquityList({ sources, target, check, log: line => logs.push(line) }), error);
      assert.deepEqual(logs, []);
      assert.equal(readFileSync(target, 'utf8'), '已有股票目录\n');
    }
  }
});
