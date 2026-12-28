import { useListFilters } from '../shared/use-list-filters.ts';
import { useMemo } from 'react';
import { chainLegSummary, chainLines, chainStrikeRefs, formatExpiryOption, strategyLegsText, utcDate } from './options-form.ts';
import type { ChainRow, OptionType, Preview, Side } from './options-types.ts';
import { Bar, formatUs, number } from './OptionsShared.tsx';

function quoteCell(row: ChainRow | null, value: (row: ChainRow) => string, className = '') {
  return row ? <td className={className}>{value(row)}</td> : <td className="empty-cell">--</td>;
}
function deltaCell(row: ChainRow | null, side: 'call' | 'put') {
  if (!row) return <td className="empty-cell">--</td>;
  const delta = typeof row.delta === 'number' && Number.isFinite(row.delta) ? row.delta : null;
  return <td className={`delta ${side}`}><span className="delta-value">{delta === null ? '--' : delta.toFixed(3)}</span><Bar className="delta-track" ratio={delta === null ? null : Math.abs(delta)} /></td>;
}
function legCell(
  row: ChainRow | null,
  legs: Map<string, 'Buy' | 'Sell'>,
  manualCustom = false,
  customLegFull = false,
  onQuickToggleLeg?: (row: ChainRow, side: Side) => void,
) {
  if (!manualCustom) {
    const side = row ? legs.get(row.symbol) : undefined;
    return <td className="position">{side ? <span className={`selected-mark ${side.toLowerCase()}`}>{side === 'Sell' ? 'S' : 'B'}</span> : '--'}</td>;
  }
  if (!row) return <td className="empty-cell">--</td>;
  const picked = legs.get(row.symbol);
  return <td className="position">
    <span className="chain-quick-actions">
      <button
        type="button"
        className={`chain-quick-btn buy${picked === 'Buy' ? ' active' : ''}`}
        disabled={!picked && customLegFull}
        title={picked === 'Buy' ? `移除买入 ${row.symbol}` : customLegFull && !picked ? '最多添加 4 条腿' : `添加买入 ${row.symbol}`}
        onClick={() => onQuickToggleLeg?.(row, 'Buy')}
      >买</button>
      <button
        type="button"
        className={`chain-quick-btn sell${picked === 'Sell' ? ' active' : ''}`}
        disabled={!picked && customLegFull}
        title={picked === 'Sell' ? `移除卖出 ${row.symbol}` : customLegFull && !picked ? '最多添加 4 条腿' : `添加卖出 ${row.symbol}`}
        onClick={() => onQuickToggleLeg?.(row, 'Sell')}
      >卖</button>
    </span>
  </td>;
}

export interface ChainPanelProps {
  market: { expiry: number | null; rows: ChainRow[]; index: number | null; error: string | null } | null;
  marketStatus: 'loading' | 'ready' | 'error' | 'paused' | 'offline';
  marketReadError: string | null;
  expiries: readonly number[];
  viewingExpiry: number | null;
  recommendedExpiry: number | null;
  referenceAt: number | null;
  canReset: boolean;
  onSelectExpiry: (expiry: number | null) => void;
  preview: Pick<Preview, 'expiry' | 'index'> & { legs: readonly { symbol: string; side: Side; optionType: OptionType; strike: number }[] } | null;
  manualCustom?: boolean;
  customLegs?: readonly { symbol: string; side: Side; optionType: OptionType; strike: number | null; expiry: number | null }[];
  onQuickToggleLeg?: (row: ChainRow, side: Side) => void;
}

export function ChainPanel({ market, marketStatus, marketReadError, expiries, viewingExpiry, recommendedExpiry, referenceAt, canReset, onSelectExpiry, preview, manualCustom = false, customLegs = [], onQuickToggleLeg }: ChainPanelProps) {
  const [{ full }, changeDepth] = useListFilters('options.chain', { full: false });
  const rows = market?.rows ?? [];
  const customLegFull = manualCustom && customLegs.length >= 4;
  const legSummary = useMemo(
    () => (manualCustom
      ? {
        text: customLegs.length ? `已选 ${customLegs.length}/4 腿 · BUY ${customLegs.filter(leg => leg.side === 'Buy').length} · SELL ${customLegs.filter(leg => leg.side === 'Sell').length}` : '自定义组合 · 点「买/卖」加腿',
        sameExpiry: true,
        otherExpiry: false,
      }
      : chainLegSummary(preview?.legs ?? [], preview?.expiry ?? null, viewingExpiry)),
    [manualCustom, customLegs, preview?.legs, preview?.expiry, viewingExpiry],
  );
  const otherExpiry = !manualCustom && viewingExpiry !== null && ((preview !== null && preview.expiry !== viewingExpiry) || (preview === null && recommendedExpiry !== null && recommendedExpiry !== viewingExpiry));
  const activeLegs = useMemo(
    () => (manualCustom
      ? new Map(customLegs.filter(leg => leg.expiry === null || leg.expiry === viewingExpiry || rows.some(row => row.symbol === leg.symbol)).map(leg => [leg.symbol, leg.side] as const))
      : otherExpiry ? new Map<string, 'Buy' | 'Sell'>() : new Map((preview?.legs ?? []).map(leg => [leg.symbol, leg.side] as const))),
    [manualCustom, customLegs, viewingExpiry, rows, otherExpiry, preview?.legs],
  );
  const referenceStrikes = useMemo(
    () => (manualCustom
      ? customLegs.filter(leg => leg.expiry !== viewingExpiry && leg.strike !== null).map(leg => leg.strike!)
      : legSummary.otherExpiry && preview ? preview.legs.map(leg => leg.strike) : []),
    [manualCustom, customLegs, viewingExpiry, legSummary.otherExpiry, preview],
  );
  const strikeRefs = useMemo(
    () => (manualCustom
      ? chainStrikeRefs(customLegs.filter(leg => leg.expiry !== viewingExpiry && leg.strike !== null).map(leg => ({ side: leg.side, optionType: leg.optionType, strike: leg.strike! })))
      : legSummary.otherExpiry && preview ? chainStrikeRefs(preview.legs) : new Map<number, string>()),
    [manualCustom, customLegs, viewingExpiry, legSummary.otherExpiry, preview],
  );
  const lines = useMemo(
    () => chainLines(rows, market?.index ?? null, [...activeLegs.keys()], referenceStrikes),
    [rows, market?.index, activeLegs, referenceStrikes],
  );
  const n = (row: ChainRow, key: 'volume' | 'openInterest' | 'bidSize' | 'askSize' | 'bid' | 'ask' | 'mark') => number(row[key]);
  const selectValue = viewingExpiry !== null && expiries.includes(viewingExpiry) ? String(viewingExpiry) : expiries.length ? String(expiries[0]!) : '';
  const marketError = market?.error ?? marketReadError;
  const indexValue = market?.index ?? preview?.index ?? null;
  const emptyText = marketError ? `期权链读取失败：${marketError}` : marketStatus === 'loading' && expiries.length ? `正在读取 ${utcDate(viewingExpiry)} 期权链…` : '等待合约数据';
  return <section className="panel chain-panel" data-depth={full ? 'full' : 'compact'} data-availability={rows.length ? undefined : 'unavailable'} aria-label="盘口">
    <div className="panel-h">
      <h2>期权链<span className="heading-detail">双侧盘口</span></h2>
      <span className="source-tag">Bybit</span>
      <span className={`expiry-tag${otherExpiry ? ' chain-expiry-other' : ''}`}>
        {otherExpiry ? `仅查看 ${utcDate(viewingExpiry)} · 非下单腿` : `到期 ${utcDate(viewingExpiry)}${!manualCustom && recommendedExpiry !== null && viewingExpiry === recommendedExpiry ? ' · 策略推荐' : ''}`}
      </span>
      <div className="right"><span className="spot-tag">BTC <b>{indexValue ? number(indexValue, 0) : '--'}</b></span></div>
    </div>
    <div className="chain-toolbar">
      <span className="chain-expiry-control">
        <label htmlFor="optionsChainExpiry">到期日</label>
        <select
          id="optionsChainExpiry"
          className="chain-expiry-select"
          aria-label="选择期权链到期日"
          disabled={!expiries.length}
          value={selectValue}
          onChange={event => {
            const next = Number(event.target.value);
            if (!Number.isSafeInteger(next) || next <= 0) return;
            onSelectExpiry(!manualCustom && next === recommendedExpiry ? null : next);
          }}
        >
          {expiries.length ? expiries.map(expiry => (
            <option key={expiry} value={String(expiry)}>
              {formatExpiryOption(expiry, referenceAt, manualCustom ? null : recommendedExpiry)}
            </option>
          )) : <option value="">等待到期日…</option>}
        </select>
        {canReset ? (
          <button type="button" className="chain-reset-btn" onClick={() => onSelectExpiry(null)}>
            {recommendedExpiry !== null ? '切回策略推荐' : '恢复默认跟随'}
          </button>
        ) : null}
      </span>
      <span className="sep" aria-hidden="true" />
      <span>每 <b>10</b> 秒更新</span>
      <span className={`leg-summary${legSummary.otherExpiry ? ' other-expiry' : ''}`}>{legSummary.text}</span>
      <span className="toolbar-right">
        <span className="legend"><i className="legend-buy" />Bid 买价<i className="legend-sell" />Ask 卖价</span>
        <button className="table-toggle" type="button" aria-pressed={full} onClick={() => changeDepth({ full: !full })}>{full ? '精简盘口 ↙' : '完整盘口 ↗'}</button>
      </span>
    </div>
    <div className="chain-wrap" tabIndex={0} role="region" aria-label="双侧期权盘口，可横向滚动">
      <table className="chain-table" aria-label="BTC 期权链">
        <thead><tr><th colSpan={9} className="call-head" scope="colgroup">CALLS <span>看涨期权</span></th><th className="strike-head" scope="col">STRIKE</th><th colSpan={9} className="put-head" scope="colgroup"><span>看跌期权</span> PUTS</th></tr>
          <tr>{['24H VOL', 'OI', 'DELTA', 'BID SIZE', 'BID', 'MARK', 'ASK', 'ASK SIZE', 'LEG', '行权价', 'LEG', 'ASK SIZE', 'ASK', 'MARK', 'BID', 'BID SIZE', 'DELTA', 'OI', '24H VOL'].map((text, index) => <th key={index} scope="col">{text}</th>)}</tr></thead>
        <tbody>{lines.length ? lines.map(line => {
          const refLabel = line.reference ? strikeRefs.get(line.strike) : undefined;
          const rowClass = [line.atm ? 'atm' : '', line.selected ? 'selected' : '', line.reference ? 'ref-strike' : ''].filter(Boolean).join(' ') || undefined;
          return <tr key={line.strike} className={rowClass}>
            {quoteCell(line.call, row => n(row, 'volume'))}{quoteCell(line.call, row => n(row, 'openInterest'))}{deltaCell(line.call, 'call')}{quoteCell(line.call, row => n(row, 'bidSize'))}{quoteCell(line.call, row => n(row, 'bid'), 'bid')}{quoteCell(line.call, row => n(row, 'mark'), 'mark')}{quoteCell(line.call, row => n(row, 'ask'), 'ask')}{quoteCell(line.call, row => n(row, 'askSize'))}{legCell(line.call, activeLegs, manualCustom, customLegFull, onQuickToggleLeg)}
            <td className="strike"><span>{formatUs(line.strike, 0)}</span>{refLabel ? <small className="strike-ref-tag" title={manualCustom ? '已选其他到期日参考行权价' : `策略(${utcDate(preview?.expiry)})参考行权价`}>{manualCustom ? `他期 ${refLabel}` : `策略 ${refLabel}`}</small> : null}</td>
            {legCell(line.put, activeLegs, manualCustom, customLegFull, onQuickToggleLeg)}{quoteCell(line.put, row => n(row, 'askSize'))}{quoteCell(line.put, row => n(row, 'ask'), 'ask')}{quoteCell(line.put, row => n(row, 'mark'), 'mark')}{quoteCell(line.put, row => n(row, 'bid'), 'bid')}{quoteCell(line.put, row => n(row, 'bidSize'))}{deltaCell(line.put, 'put')}{quoteCell(line.put, row => n(row, 'openInterest'))}{quoteCell(line.put, row => n(row, 'volume'))}
          </tr>;
        }) : <tr><td className="empty-cell" colSpan={19}>{emptyText}</td></tr>}</tbody>
      </table>
    </div>
    <div className="chain-foot">
      <span>{rows.length ? `${expiries.length} 个到期日 · ${rows.length} 个合约 · 展示 ${lines.length} 个行权价` : expiries.length ? `共 ${expiries.length} 个可用到期日` : '暂无到期日'}</span>
      <span>
        {manualCustom
          ? <>点击「买 / 卖」快捷添加或移除期权腿（最多 4 腿）<span className="text-divider">·</span> 可切换到期日拼跨期组合</>
          : legSummary.otherExpiry && preview
          ? `当前仅查看 ${utcDate(viewingExpiry)} 盘口 · 策略(${utcDate(preview.expiry)})：${strategyLegsText(preview.legs)}`
          : otherExpiry
            ? `当前仅查看 ${utcDate(viewingExpiry)} 盘口（开仓仍按策略推荐到期日）`
            : <>高亮为策略腿 <span className="text-divider">·</span> B 买入 / S 卖出</>}
        <span className="compact-note"> <span className="text-divider">·</span> 精简盘口隐藏 Vol / OI / Size 列</span>
      </span>
    </div>
  </section>;
}
