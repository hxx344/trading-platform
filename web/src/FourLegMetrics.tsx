// The four-leg funding and spread lines on the oil page (docs/oil.md 14.1). Funding reads the monitor's per-venue oil quotes,
// the same path, timeout and check as the monitor's exchange comparison, so both pages share one read when open together.
import { useCallback, useEffect, useState } from 'react';
import { EXCHANGE_REFRESH_MS, supportsExchange, validateExchangeQuote, type Exchange, type ExchangeQuote } from '../../src/vendor/exchange-comparison.mjs';
import { ApiError } from './api.ts';
import { fourLegFunding, fourLegSpread, type FourLegFunding, type FundingLeg, type FundingRead, type SpreadLeg } from './four-leg-metrics.ts';
import { displayExchangeQuote, exchangeQuoteRetention } from './monitor-display.ts';
import { useLiveResource } from './use-live-resource.ts';
import { venueName } from './trading-shared.tsx';

const READ_TIMEOUT_MS = 20_000;
const SHORT: Record<string, string> = { BZUSDT: 'BZ', CLUSDT: 'CL' };
const signed = (value: number, digits: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`;
const readable = (error: Error | null) => !error ? ''
  : error instanceof ApiError && error.status === 404 ? '行情监控未开启（资金费来自行情监控「交易所对比」）'
  : /[一-鿿]/.test(error.message) ? error.message : '读取失败，稍后自动重试';

function useFundingRead(venue: string, onExpired: () => void): FundingRead {
  const supported = supportsExchange('oil', venue);
  const exchange = venue as Exchange;
  const parse = useCallback((raw: unknown) => validateExchangeQuote(raw, exchange, 'oil') as ExchangeQuote, [exchange]);
  const live = useLiveResource<ExchangeQuote>(`/api/monitor/oil/exchanges/${supported ? venue : 'binance'}`, {
    intervalMs: EXCHANGE_REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, parse, retain: venue === 'variational' ? undefined : exchangeQuoteRetention, enabled: supported, onExpired,
  });
  if (!supported) return { quote: null, error: `${venueName(venue)} 没有原油资金费数据` };
  const quote = displayExchangeQuote(live);
  return { quote, error: readable(live.error) };
}

function useFunding(legs: readonly FundingLeg[], onExpired: () => void): FourLegFunding {
  const first = legs[0]?.venue ?? '', second = legs.find(leg => leg.venue !== first)?.venue ?? first;
  const a = useFundingRead(first, onExpired), b = useFundingRead(second, onExpired);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5_000); return () => clearInterval(timer); }, []);
  return fourLegFunding(legs, venue => venue === first ? a : venue === second ? b : { quote: null, error: '' }, venueName, now);
}

const fundingText = (result: Extract<FourLegFunding, { ok: true }>) =>
  `年化 ${signed(result.annualized * 100, 2)}%（${result.hourlyPerBarrel >= 0 ? '收款' : '付款'}）· 每桶每小时 ${signed(result.hourlyPerBarrel, 5)} USDT`;
const legsText = (result: Extract<FourLegFunding, { ok: true }>) => result.legs
  .map(leg => `${venueName(leg.venue)} ${SHORT[leg.symbol] ?? leg.symbol}${leg.side === 'long' ? '多' : '空'} ${signed(leg.rate * 100, 4)}%/${leg.intervalHours}h`).join(' · ');

/** Under the four-leg direction buttons: the combined funding of the four legs the form describes. */
export function FourLegFundingLine({ legs, onExpired }: { legs: readonly FundingLeg[]; onExpired: () => void }) {
  const result = useFunding(legs, onExpired);
  return <p className="execution-help" id="oilFourLegFunding" role="status">
    <strong>四腿组合资金费率</strong>{' '}
    {result.ok ? <>{fundingText(result)}<small> {legsText(result)}</small></> : <>不可用：{result.reason}</>}
  </p>;
}

/** In the four-leg preview card: the spread at the previewed books and the combined funding. */
export function FourLegPreviewMetrics({ action, parts, onExpired }: {
  action: 'open' | 'close'; parts: readonly (readonly (SpreadLeg & FundingLeg)[])[]; onExpired: () => void;
}) {
  const spread = fourLegSpread(parts);
  const funding = useFunding(parts.flat(), onExpired);
  const word = action === 'open' ? '开仓' : '平仓';
  return <dl className="execution-review-settings" id="oilFourLegMetrics">
    <div><dt>{word}价差<small>按预览盘口</small></dt><dd>{spread ? <>{signed(spread.total, 3)} USDT/桶<small>卖出腿买一合计 − 买入腿卖一合计；正值为净收入</small></> : '—'}</dd></div>
    {spread?.venues.map(venue => <div key={venue.venue}><dt>{venueName(venue.venue)} {venue.buysSpread ? '买入价差' : '卖出价差'}<small>BZ − CL</small></dt><dd>{venue.value.toFixed(3)} USDT/桶</dd></div>)}
    <div><dt>组合资金费率</dt><dd>{funding.ok ? <>{fundingText(funding)}<small>{legsText(funding)}</small></> : <>不可用<small>{funding.reason}</small></>}</dd></div>
  </dl>;
}
