// 生成 src/vendor/perpetual-equities.mjs：各交易所里已核对为「同一只股票或 ETF、按每股报价」的永续合约清单。
// 用法：node scripts/perpetual-equities.mjs [--check]（需要代理时加 NODE_USE_ENV_PROXY=1）。
// 只读公开接口，不带凭据。--check 只打印结果与现有清单的差异，不写文件。做法见 docs/monitor.md《股票类合约跨所配对》。
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TARGET = fileURLToPath(new URL('../src/vendor/perpetual-equities.mjs', import.meta.url));
/** 同一代码各所买卖中间价相对中位数的最大偏离。每股口径不一致（如 0.1 股、按市值计价）或同名不同标的远超这个范围。 */
const TOLERANCE = 0.03;

async function get(url, body) {
  const response = await fetch(url, { signal: AbortSignal.timeout(40_000), ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(`${new URL(url).hostname}: HTTP ${response.status}`);
  return response.json();
}
const mid = (bid, ask) => { const b = Number(bid), a = Number(ask); return b > 0 && Number.isFinite(a) && a >= b ? (a + b) / 2 : null; };
const list = (value, name) => { if (!Array.isArray(value) || !value.length) throw new Error(`${name}: 目录为空或格式变化`); return value; };

/** 不完整的目录不能用来判断哪些官方标的已经下架。 */
export async function readBybitEquities(request = get) {
  const rows = [], seen = new Set();
  let cursor = '', pages = 0;
  do {
    const data = await request(`https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    pages++;
    const incomplete = reason => new Error(`Bybit 股票目录分页未完成（已取 ${pages} 页）：${reason}`);
    if (data?.retCode !== 0) throw incomplete(`retCode ${data?.retCode ?? '缺失'}`);
    const page = data?.result?.list, next = data?.result?.nextPageCursor;
    if (!Array.isArray(page) || typeof next !== 'string') throw incomplete('缺少列表或有效游标');
    if (rows.length + page.length > 20_000) throw incomplete('目录超过 20000 条上限');
    rows.push(...page);
    if (next && seen.has(next)) throw incomplete('游标重复');
    if (next && (rows.length === 20_000 || pages >= 100)) throw incomplete('到达条数或页数上限，仍有下一页');
    seen.add(next); cursor = next;
  } while (cursor);
  list(rows, 'bybit');
  const book = await request('https://api.bybit.com/v5/market/tickers?category=linear');
  if (book?.retCode !== 0) throw new Error(`Bybit 股票报价读取失败（retCode ${book?.retCode ?? '缺失'}）`);
  const prices = new Map(list(book.result?.list, 'bybit book').map(row => [row.symbol, mid(row.bid1Price, row.ask1Price)]));
  return rows.filter(row => row.status === 'Trading' && row.contractType === 'LinearPerpetual' && !row.isPreListing && ['stock', 'ETF'].includes(row.symbolType) && row.marketRegion && row.underlyingTicker && row.settleCoin === row.quoteCoin)
    .map(row => ({ symbol: row.symbol, ticker: row.baseCoin, canonical: row.underlyingTicker, underlying: row.underlyingTicker, region: row.marketRegion, price: prices.get(row.symbol) }));
}

/** 每行：venue、symbol（该所的合约名，清单按它放行）、ticker（该所目录里的标的代码）、canonical（跨所共用的代码）、price、region（只有给出官方地区字段的交易所才有）。 */
const readers = {
  async binance() {
    const [info, book] = await Promise.all([get('https://fapi.binance.com/fapi/v1/exchangeInfo'), get('https://fapi.binance.com/fapi/v1/ticker/bookTicker')]);
    const prices = new Map(list(book, 'binance book').map(row => [row.symbol, mid(row.bidPrice, row.askPrice)]));
    const regions = { EQUITY: 'US', HK_EQUITY: 'HK', KR_EQUITY: 'KR', CN_EQUITY: 'CN' };
    return list(info.symbols, 'binance').filter(row => row.status === 'TRADING' && row.contractType === 'TRADIFI_PERPETUAL' && regions[row.underlyingType] && row.marginAsset === row.quoteAsset)
      .map(row => ({ symbol: row.symbol, ticker: row.baseAsset, canonical: row.baseAsset, region: regions[row.underlyingType], price: prices.get(row.symbol) }));
  },
  bybit: readBybitEquities,
  async aster() {
    const [info, book] = await Promise.all([get('https://fapi.asterdex.com/fapi/v1/exchangeInfo'), get('https://fapi.asterdex.com/fapi/v1/ticker/bookTicker')]);
    const prices = new Map(list(book, 'aster book').map(row => [row.symbol, mid(row.bidPrice, row.askPrice)]));
    const regions = { nasdaq: 'US', hkstock: 'HK', krstock: 'KR', astock: 'CN' };
    return list(info.symbols, 'aster').filter(row => {
      const subtypes = (row.underlyingSubType || []).map(value => String(value).toLowerCase());
      return row.status === 'TRADING' && row.contractType === 'PERPETUAL' && Number(row.symbolType) === 1 && row.marginAsset === row.quoteAsset
        && subtypes.some(value => value === 'stock' || value === 'etf') && !subtypes.some(value => /pre.?launch|pre.?market|pre.?ipo/.test(value));
    }).map(row => ({ symbol: row.symbol, ticker: row.baseAsset, canonical: row.baseAsset, region: regions[row.channel], price: prices.get(row.symbol) }));
  },
  async okx() {
    const [info, book] = await Promise.all([get('https://www.okx.com/api/v5/public/instruments?instType=SWAP'), get('https://www.okx.com/api/v5/market/tickers?instType=SWAP')]);
    const prices = new Map(list(book.data, 'okx book').map(row => [row.instId, mid(row.bidPx, row.askPx)]));
    return list(info.data, 'okx').filter(row => row.state === 'live' && row.ctType === 'linear' && String(row.instCategory) === '3' && row.ruleType === 'normal' && row.ctValCcy && Number(row.ctVal) > 0 && Number(row.ctMult) === 1 && row.instId === `${row.ctValCcy}-${row.settleCcy}-SWAP`)
      .map(row => ({ symbol: row.instId, ticker: row.ctValCcy, canonical: row.ctValCcy, price: prices.get(row.instId) }));
  },
  async bitget() {
    const [info, book] = await Promise.all([get('https://api.bitget.com/api/v2/mix/market/contracts?productType=USDT-FUTURES'), get('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES')]);
    const prices = new Map(list(book.data, 'bitget book').map(row => [row.symbol, mid(row.bidPr, row.askPr)]));
    // Bitget 给与加密货币重名的股票加 STOCK 后缀（如 AMDSTOCK）；是否同一标的仍由价格核对决定。
    return list(info.data, 'bitget').filter(row => row.symbolStatus === 'normal' && row.symbolType === 'perpetual' && row.isRwa === 'YES')
      .map(row => ({ symbol: row.symbol, ticker: row.baseCoin, canonical: row.baseCoin, stripped: /^[A-Z0-9]+STOCK$/.test(row.baseCoin) ? row.baseCoin.slice(0, -5) : null, price: prices.get(row.symbol) }));
  },
  async gate() {
    const [info, book] = await Promise.all([get('https://api.gateio.ws/api/v4/futures/usdt/contracts'), get('https://api.gateio.ws/api/v4/futures/usdt/tickers')]);
    const prices = new Map(list(book, 'gate book').map(row => [row.contract, mid(row.highest_bid, row.lowest_ask)]));
    return list(info, 'gate').filter(row => row.type === 'direct' && row.name?.endsWith('_USDT') && (!row.status || row.status === 'trading') && row.contract_type === 'stocks' && row.is_pre_market === false && row.in_delisting !== true)
      .map(row => ({ symbol: row.name, ticker: row.name.slice(0, -5), canonical: row.name.slice(0, -5), price: prices.get(row.name) }));
  },
  async lighter() { return lighter('https://mainnet.zklighter.elliot.ai'); },
  async 'rh-lighter'() { return lighter('https://api.rh.lighter.xyz'); },
  async entropy() {
    const [meta, contexts] = await get('https://api.hyperliquid.xyz/info', { type: 'metaAndAssetCtxs', dex: 'io' });
    return list(meta?.universe, 'entropy').map((row, index) => ({ row, context: contexts[index] })).filter(({ row }) => !row.isDelisted && /^io:[A-Za-z0-9._-]+$/.test(row.name))
      .map(({ row, context }) => ({ symbol: row.name, ticker: row.name.slice(3), canonical: row.name.slice(3), price: Number(context?.midPx) > 0 ? Number(context.midPx) : null }));
  },
  async 'hl-xyz'() {
    const [meta, contexts] = await get('https://api.hyperliquid.xyz/info', { type: 'metaAndAssetCtxs', dex: 'xyz' });
    if (meta?.collateralToken !== 0) throw new Error('hl-xyz: 抵押资产非 USDC');
    return list(meta?.universe, 'hl-xyz').map((row, index) => ({ row, context: contexts[index] })).filter(({ row }) => !row.isDelisted && /^xyz:[A-Za-z0-9._-]+$/.test(row.name))
      .map(({ row, context }) => ({ symbol: row.name, ticker: row.name.slice(4), canonical: row.name.slice(4), price: Number(context?.midPx) > 0 ? Number(context.midPx) : null }));
  },
};
async function lighter(host) {
  const data = await get(`${host}/api/v1/orderBookDetails`);
  // funding_premium_multiplier 50 是 Lighter 文档里的 RWA 档（加密 100、Pre-IPO 1）；盘口不在这个接口里，用标记价核对。
  return list(data.order_book_details, host).filter(row => row.status === 'active' && row.market_type === 'perp' && Number(row.funding_premium_multiplier) === 50 && Number(row.multiplier) === 1 && Number(row.quote_multiplier) === 1)
    .map(row => ({ symbol: row.symbol, ticker: row.symbol, canonical: row.symbol, price: Number(row.mark_price) > 0 ? Number(row.mark_price) : null }));
}

const encode = map => [...map].sort(([a], [b]) => a.localeCompare(b)).map(([symbol, canonical]) => `${symbol}=${canonical}`).join(' ');

export function verifyEquityGroups(venues, results) {
  const rows = results.flatMap((group, index) => group.map(row => ({ ...row, venue: venues[index], ticker: String(row.ticker).toUpperCase(), canonical: String(row.canonical).toUpperCase() })));
  // Bybit 给重名代码另起合约代码并在 underlyingTicker 里写明真实代码（BBX 对应 BB）；别的交易所用同一个合约代码时按同样的对应归并，
  // 是否同一标的仍由下面的价格核对决定。
  const hints = new Map(rows.filter(row => row.venue === 'bybit' && row.ticker !== row.canonical).map(row => [row.ticker, row.canonical]));
  for (const row of rows) if (row.venue !== 'bybit' && hints.has(row.canonical)) row.canonical = hints.get(row.canonical);
  // 各所写法不同、上面的对应覆盖不到的同一只股票，人工登记到 Bybit 的官方代码；同样要过价格核对。
  // GIGADEV：Binance（HK_EQUITY）、OKX、Gate 的写法，Bybit、Bitget 写 GIGADEVICE（03986）。
  const ALIASES = new Map([['GIGADEV', '03986']]);
  for (const row of rows) if (row.venue !== 'bybit' && ALIASES.has(row.canonical)) row.canonical = ALIASES.get(row.canonical);
  // 官方目录同时给出「股票 / ETF」类别和上市地区的交易所，作为每个代码的身份锚点。
  const anchored = new Map();
  for (const row of rows) if (row.region) anchored.set(row.canonical, (anchored.get(row.canonical) ?? new Set()).add(row.region));
  for (const row of rows) if (row.stripped && !anchored.has(row.canonical) && anchored.has(row.stripped)) row.canonical = row.stripped;

  const groups = new Map();
  for (const row of rows) groups.set(row.canonical, [...(groups.get(row.canonical) ?? []), row]);
  const median = values => { const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1; return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2; };
  const verified = Object.fromEntries(venues.map(venue => [venue, new Map()])), rejected = [], accepted = [], unanchored = [];
  for (const [canonical, members] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const regions = anchored.get(canonical);
    if (new Set(members.map(row => row.venue)).size < 2) continue;
    if (!regions) { unanchored.push(canonical); continue; } // 没有官方类别与地区佐证的代码保持隔离。
    const describe = () => members.map(row => `${row.venue}:${row.symbol}@${row.price ?? '无盘口'}`).join(' ');
    if (regions.size > 1) { rejected.push(`${canonical} 各所标注的上市地区不一致（${[...regions].join('、')}）：${describe()}`); continue; }
    const priced = members.filter(row => Number.isFinite(row.price) && row.price > 0);
    const center = priced.length ? median(priced.map(row => row.price)) : null;
    // 只有两个报价时中位数是两者的均值，各偏一半也能通过，改为直接比两者之差。
    const twoPricesDiverge = priced.length === 2 && Math.max(priced[0].price, priced[1].price) > Math.min(priced[0].price, priced[1].price) * (1 + TOLERANCE);
    const passing = twoPricesDiverge ? [] : priced.filter(row => row.price > 0 && row.price >= center * (1 - TOLERANCE) && row.price <= center * (1 + TOLERANCE));
    const passingVenues = new Set(passing.map(row => row.venue));
    if (passingVenues.size < 2 || !passing.some(row => row.region)) { rejected.push(`${canonical} 价格对不上或没有锚点通过：${describe()}`); continue; }
    if (passing.length !== members.length) rejected.push(`${canonical} 部分交易所未通过（中位数 ${center}）：${describe()}`);
    // 共用代码用作页面上的名字：美股就是官方代码；港股、韩股、A 股的官方代码是数字（01810），改用各所最常用的写法（XIAOMI）。
    const counts = new Map();
    for (const row of passing) counts.set(row.ticker, (counts.get(row.ticker) ?? 0) + 1);
    const name = /^[A-Z][A-Z0-9.]*$/.test(canonical) ? canonical : [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0][0];
    accepted.push({ name, passing });
  }
  const names = new Map();
  for (const group of accepted) names.set(group.name, (names.get(group.name) ?? 0) + 1);
  for (const { name, passing } of accepted) {
    if (names.get(name) > 1) { rejected.push(`${name} 被两组不同的标的共用，都不放行：${passing.map(row => `${row.venue}:${row.symbol}`).join(' ')}`); continue; }
    // Bybit 的行记下官方 underlyingTicker，运行时据此确认合约没有换标的。
    for (const row of passing) verified[row.venue].set(row.symbol, row.venue === 'bybit' && row.underlying !== name ? `${name}=${row.underlying}` : name);
  }
  return { verified, rejected, unanchored, count: accepted.filter(group => names.get(group.name) === 1).length };
}

export async function generateEquityList({ sources = readers, target = TARGET, check = false, log = console.log } = {}) {
  const venues = Object.keys(sources);
  const results = await Promise.all(venues.map(venue => sources[venue]()));
  const { verified, rejected, unanchored, count } = verifyEquityGroups(venues, results);
  const body = `// 由 scripts/perpetual-equities.mjs 生成，不要手改；重新核对时重跑脚本。
// 各交易所里已核对为同一只股票或 ETF、按每股报价的永续合约：代码须在给出官方「股票 / ETF」类别和上市地区的交易所
// （Binance、Bybit、Aster）有记录，且各所价格（买卖中间价；Lighter 与 rh-Lighter 用标记价）相对中位数的偏离不超过 ${TOLERANCE * 100}%。按合约放行，写法「该所合约名=共用代码」；
// Bybit 的官方 underlyingTicker 与共用代码不同时写成「合约名=共用代码=underlyingTicker」。
// 核对时间 ${new Date().toISOString()}；共 ${count} 个代码。
const CONTRACTS = {
${venues.map(venue => `  '${venue}': '${encode(verified[venue])}',`).join('\n')}
};
const lookup = new Map(Object.entries(CONTRACTS).map(([exchange, text]) => [exchange, new Map(text.split(' ').filter(Boolean).map(item => { const [symbol, ticker, underlying = ticker] = item.split('='); return [symbol, { ticker, underlying }]; }))]));
const find = (exchange, symbol) => typeof symbol === 'string' ? lookup.get(exchange)?.get(symbol) ?? null : null;

/** 该交易所这个合约（按合约名，区分大小写）对应的共用股票代码；未核对过的返回 null。 */
export function verifiedEquityTicker(exchange, symbol) { return find(exchange, symbol)?.ticker ?? null; }
/** 核对时该合约在交易所官方目录里的标的代码（只有 Bybit 另有记录，其余等于共用代码）；未核对过的返回 null。 */
export function verifiedEquityUnderlying(exchange, symbol) { return find(exchange, symbol)?.underlying ?? null; }
`;
  const previous = (() => { try { return readFileSync(target, 'utf8'); } catch { return ''; } })();
  const before = new Map([...previous.matchAll(/^ {2}'([^']+)': '([^']*)',\r?$/gm)].map(match => [match[1], new Set(match[2].split(' ').filter(Boolean))]));
  for (const venue of venues) {
    const now = new Set(encode(verified[venue]).split(' ').filter(Boolean)), old = before.get(venue) ?? new Set();
    const added = [...now].filter(item => !old.has(item)), removed = [...old].filter(item => !now.has(item));
    log(`${venue}: ${now.size} 个${previous ? `，新增 ${added.length}${added.length ? `（${added.join(' ')}）` : ''}，移除 ${removed.length}${removed.length ? `（${removed.join(' ')}）` : ''}` : ''}`);
  }
  log(`\n未通过 ${rejected.length} 条：\n${rejected.join('\n')}`);
  log(`\n至少两家有、但 Binance、Bybit、Aster 都没给出类别与地区而没有核对的代码 ${unanchored.length} 个：${unanchored.join(' ')}`);
  if (!check) { writeFileSync(target, body); log(`\n已写入 ${target}`); }
}

if (import.meta.main) await generateEquityList({ check: process.argv.includes('--check') });
