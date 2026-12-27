import { utcDate } from './options-form.ts';
import type { ChainRow, OptionType, Side } from './options-types.ts';
import { formatUs, type CustomLegDraft } from './OptionsShared.tsx';

export interface CustomStrategyFieldsProps {
  customJsonText: string;
  customImportNotice: { tone: 'ok' | 'error'; text: string } | null;
  customLegs: readonly CustomLegDraft[];
  plannedCustomTotal: string | null;
  knownExpiries: readonly number[];
  rowsByExpiry: Record<number, ChainRow[]>;
  marketExpiry: number | null;
  marketRows: readonly ChainRow[];
  customHedgeSide: 'off' | Side;
  customHedgeQty: string;
  customDraftError: string | null;
  onCustomJsonChange: (value: string) => void;
  onApplyCustomJson: () => void;
  onClearCustomJson: () => void;
  onAddCustomLeg: () => void;
  onRemoveCustomLeg: (key: string) => void;
  onChangeCustomLegSide: (key: string, side: Side) => void;
  onChangeCustomLegQty: (key: string, qty: string) => void;
  onUpdateCustomLegSelection: (key: string, nextExpiry: number | null, nextStrike: number | null, nextType: OptionType) => void;
  onCustomHedgeSideChange: (side: 'off' | Side) => void;
  onCustomHedgeQtyChange: (qty: string) => void;
}

export function CustomStrategyFields({
  customJsonText,
  customImportNotice,
  customLegs,
  plannedCustomTotal,
  knownExpiries,
  rowsByExpiry,
  marketExpiry,
  marketRows,
  customHedgeSide,
  customHedgeQty,
  customDraftError,
  onCustomJsonChange,
  onApplyCustomJson,
  onClearCustomJson,
  onAddCustomLeg,
  onRemoveCustomLeg,
  onChangeCustomLegSide,
  onChangeCustomLegQty,
  onUpdateCustomLegSelection,
  onCustomHedgeSideChange,
  onCustomHedgeQtyChange,
}: CustomStrategyFieldsProps) {
  return <>
    <div className="field custom-import-box">
      <label htmlFor="customStrategyJson">策略 JSON 一键导入 <span>PASTE JSON</span></label>
      <textarea
        id="customStrategyJson"
        className="custom-json-input"
        rows={3}
        value={customJsonText}
        placeholder='{"legs":[{"symbol":"BTC-25DEC26-47000-P-USDT","side":"Sell","qty":"1"}],"hedge":{"side":"Sell","qty":"0.73"}}'
        onChange={event => onCustomJsonChange(event.target.value)}
      />
      <div className="custom-json-actions">
        <button type="button" id="customJsonImportBtn" className="button ghost" onClick={onApplyCustomJson}>解析填充</button>
        {customJsonText ? <button type="button" className="link-button" onClick={onClearCustomJson}>清空</button> : null}
      </div>
      {customImportNotice ? <small className={`field-hint ${customImportNotice.tone === 'error' ? 'loss' : 'profit'}`} role="status">{customImportNotice.text}</small> : null}
    </div>
    <div className="field custom-legs-editor">
      <div className="custom-legs-head">
        <label>自定义合约腿 <span>{customLegs.length}/4 腿{plannedCustomTotal ? ` · 合计 ${plannedCustomTotal} BTC` : ''}</span></label>
        <button type="button" id="customAddLegBtn" className="link-button" disabled={customLegs.length >= 4 || !knownExpiries.length} title={customLegs.length >= 4 ? '自定义组合最多添加 4 条合约腿' : !knownExpiries.length ? '等待期权链到期日列表同步' : undefined} onClick={onAddCustomLeg}>+ 添加腿</button>
      </div>
      {customLegs.length ? <div className="custom-legs-list">
        {customLegs.map((leg, idx) => {
          const expiryRows = leg.expiry !== null ? (rowsByExpiry[leg.expiry] ?? (marketExpiry === leg.expiry ? marketRows : [])) : [];
          const availableStrikes = [...new Set(expiryRows.filter(r => r.optionType === leg.optionType).map(r => r.strike))].sort((a, b) => a - b);
          return <div className="custom-leg-card" key={leg.key}>
            <div className="custom-leg-top">
              <strong className="custom-leg-symbol">#{idx + 1} {leg.symbol}</strong>
              <button type="button" className="link-button custom-leg-remove" aria-label={`删除第 ${idx + 1} 条腿 ${leg.symbol}`} onClick={() => onRemoveCustomLeg(leg.key)}>移除</button>
            </div>
            <div className="custom-leg-controls">
              <select
                aria-label={`第 ${idx + 1} 条腿方向`}
                value={leg.side}
                onChange={event => onChangeCustomLegSide(leg.key, event.target.value as Side)}
              >
                <option value="Buy">买入 Buy</option>
                <option value="Sell">卖出 Sell</option>
              </select>
              <input
                aria-label={`第 ${idx + 1} 条腿数量`}
                type="text"
                inputMode="decimal"
                value={leg.qty}
                placeholder="数量 BTC"
                onChange={event => onChangeCustomLegQty(leg.key, event.target.value)}
              />
              <select
                aria-label={`第 ${idx + 1} 条腿到期日`}
                value={leg.expiry !== null && knownExpiries.includes(leg.expiry) ? String(leg.expiry) : ''}
                disabled={!knownExpiries.length}
                onChange={event => {
                  const exp = Number(event.target.value);
                  if (!Number.isSafeInteger(exp) || exp <= 0) return;
                  onUpdateCustomLegSelection(leg.key, exp, leg.strike, leg.optionType);
                }}
              >
                {!leg.expiry || !knownExpiries.includes(leg.expiry) ? <option value="">{leg.expiry ? utcDate(leg.expiry) : '到期日'}</option> : null}
                {knownExpiries.map(exp => <option key={exp} value={String(exp)}>{utcDate(exp)}</option>)}
              </select>
              <select
                aria-label={`第 ${idx + 1} 条腿类型`}
                value={leg.optionType}
                onChange={event => onUpdateCustomLegSelection(leg.key, leg.expiry, leg.strike, event.target.value as OptionType)}
              >
                <option value="Call">Call</option>
                <option value="Put">Put</option>
              </select>
              <select
                aria-label={`第 ${idx + 1} 条腿行权价`}
                value={leg.strike !== null && availableStrikes.includes(leg.strike) ? String(leg.strike) : ''}
                disabled={!availableStrikes.length}
                onChange={event => {
                  const strike = Number(event.target.value);
                  if (!Number.isFinite(strike) || strike <= 0) return;
                  onUpdateCustomLegSelection(leg.key, leg.expiry, strike, leg.optionType);
                }}
              >
                {!availableStrikes.length || leg.strike === null || !availableStrikes.includes(leg.strike)
                  ? <option value="">{leg.strike ? formatUs(leg.strike, 0) : '行权价'}</option>
                  : null}
                {availableStrikes.map(strike => <option key={strike} value={String(strike)}>{formatUs(strike, 0)}</option>)}
              </select>
            </div>
          </div>;
        })}
      </div> : <div className="custom-legs-empty">暂无合约腿：请粘贴 JSON、点击「+ 添加腿」，或在期权链行内点击「买 / 卖」。</div>}
    </div>
    <div className="field">
      <label htmlFor="customHedgeSide">同时开 BTC 永续 <span>FIXED QTY</span></label>
      <div className="quantity-row custom-hedge-row">
        <select
          id="customHedgeSide"
          value={customHedgeSide}
          onChange={event => onCustomHedgeSideChange(event.target.value as 'off' | Side)}
        >
          <option value="off">不开</option>
          <option value="Buy">买入开多</option>
          <option value="Sell">卖出开空</option>
        </select>
        <input
          id="customHedgeQty"
          aria-label="BTC 永续目标数量"
          type="text"
          inputMode="decimal"
          disabled={customHedgeSide === 'off'}
          aria-invalid={customHedgeSide !== 'off' && customDraftError !== null}
          value={customHedgeSide === 'off' ? '' : customHedgeQty}
          placeholder={customHedgeSide === 'off' ? '—' : '目标 BTC'}
          onChange={event => onCustomHedgeQtyChange(event.target.value)}
        />
      </div>
      <small className="field-hint" role="status">
        {customHedgeSide === 'off'
          ? '可选填入固定目标 BTCUSDT 永续数量（不超过期权腿合计数量）；只在当前页面会话有效，不写进配置。'
          : customDraftError && customDraftError.includes('永续')
            ? customDraftError
            : '期权腿结束后按实际成交比例缩放目标，只补同向差额（IOC 限价），反向或已满足不下单；平仓时永续须手动平。'}
      </small>
    </div>
  </>;
}
