import { Bell, ChartNoAxesCombined, Star } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange, PerpetualPriceMode } from '../../../src/vendor/perpetual-types.ts';
import { fundingReferencePrice } from './perpetual-preview.ts';
import { ScannerLeg, scannerPercent, scannerPolarity } from './perpetual-scanner-parts.tsx';
import { annualizedFundingPercent } from './perpetual-scanner.ts';
import { isVariationalRow, VARIATIONAL_EXCHANGE_ID } from './perpetual-variational.ts';
import { finite, fundingDifference, percent, price, stamp } from './PerpetualShared.tsx';

export function QuotePreview({ row, venues, now, stale, paused, mode, funding, slippage, staleAfterMs, varStaleAfterMs,
  favorite, trend, onFavorite, onInspect, onChart, onAlert }: {
  row: PerpetualSpread;
  venues: Map<string, PerpetualExchange>;
  now: number;
  stale: boolean;
  paused: boolean;
  mode: PerpetualPriceMode;
  funding: boolean;
  slippage: number;
  staleAfterMs: number;
  varStaleAfterMs: number;
  favorite: boolean;
  trend?: ReactNode;
  onFavorite: () => void;
  onInspect: () => void;
  onChart: () => void;
  onAlert: () => void;
}) {
  const varPair = isVariationalRow(row);
  const carry = fundingDifference(row, now);
  const fundingPct = carry === null ? null : carry * 100;
  const mark = mode === 'mark';
  const hasNet = !varPair && !mark && finite(row.netSpreadPercent);
  const grossLabel = mark ? '标记价差' : '开仓毛价差';
  const mainLabel = funding ? '资金费差 / 8h' : hasNet ? '净价差' : grossLabel;
  const mainValue = funding ? fundingPct : hasNet ? row.netSpreadPercent! : row.spreadPercent;
  const showTrend = paused && !varPair;
  const quoteUnit = row.crossCurrency ? `${row.long.quoteCurrency} · ${row.short.quoteCurrency}` : row.long.quoteCurrency;
  return <aside className="scanner-preview" id="perp-preview" aria-label="组合快速查看" tabIndex={-1} data-stale={stale}>
    <header>
      <h2>{row.base} <span>/ {quoteUnit}</span></h2>
      <button type="button" className={`perp-star${favorite ? ' is-favorite' : ''}`} aria-label={favorite ? '移除当前组合自选' : '收藏当前组合'} aria-pressed={favorite} onClick={onFavorite}><Star size={18} fill={favorite ? 'currentColor' : 'none'}/></button>
    </header>
    <div className="scanner-preview-value">
      <span>{mainLabel}</span>
      <strong className={stale ? 'is-stale' : scannerPolarity(mainValue)}>{percent(mainValue, funding ? 4 : 3)}</strong>
    </div>
    <div className="scanner-preview-source">
      <span className={stale || paused ? 'is-warning' : ''}>{paused ? '列表已暂停' : '本页首行'}{stale ? ' · 已过期，仅供核对' : ''}</span>
      <span>{varPair ? '资金费' : '报价'} {stamp(row.updatedAt)}</span>
    </div>
    {showTrend ? trend : null}
    <div className="scanner-preview-legs">
      {(['long', 'short'] as const).map(side => {
        const quote = row[side];
        const reference = varPair ? fundingReferencePrice(quote, mode, side === 'long' ? 'buy' : 'sell', now,
          quote.exchange === VARIATIONAL_EXCHANGE_ID ? varStaleAfterMs : staleAfterMs) : side === 'long' ? row.buyPrice : row.sellPrice;
        const label = quote.exchange === VARIATIONAL_EXCHANGE_ID || mark ? '标记' : varPair ? '参考' : side === 'long' ? '卖一' : '买一';
        return <div key={side} data-leg={side}>
          <ScannerLeg quote={quote} name={venues.get(quote.exchange)?.name ?? quote.exchange} side={side} now={now}/>
          <span>{label}</span>
          <strong>{price(reference)} <small>{reference === null ? '无有效价格' : quote.quoteCurrency}</small></strong>
        </div>;
      })}
    </div>
    <dl>
      {!varPair ? <><dt>{grossLabel}{row.fxAdjusted ? ' · 已换汇' : ''}</dt><dd className={scannerPolarity(row.spreadPercent)}>{percent(row.spreadPercent)}</dd></> : null}
      {hasNet ? <>
        <dt>双腿往返手续费</dt><dd>{finite(row.roundTripFeePercent) ? `${row.roundTripFeePercent.toFixed(3)}%` : '—'}</dd>
        <dt>滑点预算</dt><dd>{slippage.toFixed(3)}%</dd>
        <dt>净价差</dt><dd className={scannerPolarity(row.netSpreadPercent!)}>{percent(row.netSpreadPercent!)}</dd>
      </> : null}
      <dt>资金费差 / 8h</dt><dd className={scannerPolarity(fundingPct)}>{scannerPercent(fundingPct)}</dd>
      {funding ? <><dt>资金费预估年化</dt><dd>{percent(annualizedFundingPercent(carry), 1)}</dd></> : null}
    </dl>
    <p className="scanner-preview-note">{varPair ? 'Variational 无实时盘口，仅对比资金费。' : mark ? '标记价仅供参考，不计算净价差。' : hasNet ? '净价差未计资金费和退出价差。' : '成本数据不全，暂不估算净价差。'}{row.fxAdjusted ? '换汇手续费另计。' : ''}</p>
    <footer>
      <button type="button" className="perp-refresh" onClick={onInspect}>{paused ? '恢复列表' : varPair || row.crossCurrency ? '暂停看详情' : '暂停看 1h 走势'}</button>
      {!varPair ? <>
        <button type="button" className="perp-refresh" onClick={onChart}><ChartNoAxesCombined size={15} aria-hidden="true"/>K 线</button>
        <button type="button" className="perp-refresh" onClick={onAlert}><Bell size={14} aria-hidden="true"/>设置提醒</button>
      </> : null}
    </footer>
  </aside>;
}
