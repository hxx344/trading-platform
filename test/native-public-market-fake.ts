/** Public depth and funding for the offline Var screener and native-spread page. */
export const fakePublicFetch = async (url: string) => {
  const u = new URL(url);
  const sym = (u.searchParams.get('symbol') ?? u.searchParams.get('instId') ?? 'BTCUSDT').toUpperCase();
  const baseSym = sym.replace(/(?:-USDT-SWAP|USDT)$/, '');
  const isEth = baseSym === 'ETH';
  const isIntc = baseSym === 'INTC';
  const isEido = baseSym === 'EIDO';
  const mid = isEth ? 2680 : isIntc ? 59.15 : isEido ? 11.04 : 59855;
  const step = isEth ? 0.4 : isIntc ? 0.01 : isEido ? 0.005 : 4;
  const levelQty = (i: number) => isEth ? String((4 + i * 3).toFixed(2)) : (isIntc || isEido) ? String(60 + i * 40) : String((0.2 + i * 0.25).toFixed(2));
  const bids = Array.from({ length: 10 }, (_, i) => [String((mid - (i + 0.5) * step).toFixed(isEido ? 3 : 2)), levelQty(i)]);
  const asks = Array.from({ length: 10 }, (_, i) => [String((mid + (i + 0.5) * step).toFixed(isEido ? 3 : 2)), levelQty(i)]);
  if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') return Response.json({ E: Date.now() - 200, bids, asks });
  if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') return Response.json({ symbol: sym, markPrice: String(mid), indexPrice: String(mid - (isIntc || isEido ? 0.01 : 0.5)), lastFundingRate: isEth ? '0.00009' : isIntc ? '0.00003' : isEido ? '0.00008' : '0.00010', nextFundingTime: (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000, time: Date.now() });
  if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') return Response.json([]);
  if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/orderbook') return Response.json({ retCode: 0, result: { s: sym, b: bids, a: asks, ts: Date.now() - 150 } });
  if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/tickers') return Response.json({ retCode: 0, result: { list: [{ symbol: sym, bid1Price: bids[0]![0], ask1Price: asks[0]![0], markPrice: String(mid), indexPrice: String(mid), fundingRate: isEth ? '0.00012' : isIntc ? '0.00004' : '0.00011', fundingIntervalHour: '8', nextFundingTime: String((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000) }] } });
  if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/instruments-info') return Response.json({ retCode: 0, result: { list: [{ symbol: sym, fundingInterval: 480, lotSizeFilter: { qtyStep: isIntc || isEido ? '0.1' : '0.001', minOrderQty: isIntc || isEido ? '0.1' : '0.001', maxOrderQty: '10000' }, priceFilter: { tickSize: '0.01' } }] } });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/market/books') return Response.json({ code: '0', data: [{ instId: sym, bids: bids.map(b => [...b, '0', '1']), asks: asks.map(a => [...a, '0', '1']), ts: String(Date.now() - 120) }] });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/funding-rate') return Response.json({ code: '0', data: [{ instId: sym, fundingRate: isEth ? '0.00010' : isIntc ? '0.00005' : '0.00013', fundingTime: String((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000), nextFundingTime: String((Math.floor(Date.now() / 3_600_000) + 9) * 3_600_000) }] });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/mark-price') return Response.json({ code: '0', data: [{ instId: sym, markPx: String(mid), ts: String(Date.now()) }] });
  if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/instruments') return Response.json({ code: '0', data: [{ instId: sym, instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: baseSym, ctVal: '1', ctMult: '1', state: 'live', expTime: '', lotSz: '1', minSz: '1', maxMktSz: '1000', tickSz: '0.1' }] });
  return Response.json({}, { status: 404 });
};
