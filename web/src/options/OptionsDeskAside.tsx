import { HEDGE_PRESETS, legWord, QUANTITY_PRESETS, scheduleTime, strategyName, utcTime } from './options-form.ts';
import type { CustomPreview, DeskStrategyMode, Preview, ScheduleView, TrackedGroupView } from './options-types.ts';
import { CustomStrategyFields, type CustomStrategyFieldsProps } from './OptionsCustomFields.tsx';

export interface OptionsExecutionPanelProps extends CustomStrategyFieldsProps {
  strategy: DeskStrategyMode;
  isManualCustom: boolean;
  schedule: ScheduleView | null;
  preview: Preview | null;
  customPreview: CustomPreview | null;
  customHasHedge: boolean;
  preset: string;
  custom: string;
  quantityInput: string;
  hedgePreset: string;
  hedgeCustom: string;
  hedgeWanted: boolean;
  hedgeRatio: number | null;
  riskChecked: boolean;
  canOpen: boolean;
  canClose: boolean;
  openBlockedReason: string | null;
  closeBlockedReason: string | null;
  preparing: 'open' | 'close' | null;
  busy: boolean;
  trackedGroups: readonly TrackedGroupView[];
  effectiveCloseGroupId: string | null;
  m50Configured: boolean;
  m50: { signal: string; action: string };
  toggling: boolean;
  onSelectMode: (mode: DeskStrategyMode) => void;
  onPresetChange: (preset: string) => void;
  onCustomQtyChange: (qty: string) => void;
  onHedgePresetChange: (preset: string) => void;
  onHedgeCustomChange: (value: string) => void;
  onRiskCheckedChange: (checked: boolean) => void;
  onPrepare: (operation: 'open' | 'close', closeGroupId?: string | null) => void;
  onSelectCloseGroup: (groupId: string) => void;
  onToggleAutoOpen: (enabled: boolean) => void;
}

export function OptionsExecutionPanel(props: OptionsExecutionPanelProps) {
  const {
    strategy, isManualCustom, schedule, preview, customPreview, customHasHedge,
    preset, custom, quantityInput, hedgePreset, hedgeCustom, hedgeWanted, hedgeRatio,
    riskChecked, canOpen, canClose, openBlockedReason, closeBlockedReason, preparing, busy, trackedGroups, effectiveCloseGroupId,
    m50Configured, m50, toggling,
    onSelectMode, onPresetChange, onCustomQtyChange, onHedgePresetChange, onHedgeCustomChange,
    onRiskCheckedChange, onPrepare, onSelectCloseGroup, onToggleAutoOpen,
  } = props;
  return <aside className="panel execution" aria-label="执行控制">
    <div className="panel-h"><h2>执行控制</h2><span className="lock-badge">{schedule?.marketFallback ? 'LIMIT / BBO + IOC' : 'LIMIT / BBO'}</span></div>
    <div className="execution-body">
      <div className="mode-box" data-mode="live"><span className="mode-icon" aria-hidden="true">!</span><div><strong>主网实盘</strong><p>确认后向 Bybit 发送真实期权限价单，按盘口最优价跟价。</p></div></div>
      <div className="execution-inputs">
        <div className="field"><label htmlFor="optionsStrategy">开仓结构 <span>STRATEGY</span></label>
          <select id="optionsStrategy" value={strategy} onChange={event => onSelectMode(event.target.value as DeskStrategyMode)}><option value="iron_condor">四腿铁鹰 · 带保护腿</option><option value="short_strangle">双腿卖出 · 无保护腿</option><option value="trend_m50">M50 均线择边 · 单腿卖出</option><option value="manual_custom">自定义组合 · 1–4 腿 / 跨期 / 永续</option></select>
          <small className="field-hint strategy-risk" data-unbounded={String(strategy === 'short_strangle' || strategy === 'trend_m50' || (isManualCustom && (customPreview?.hasNakedShort ?? false)))} role="status">{strategy === 'short_strangle' ? '不买保护腿，亏损无上限；按保证金上限控制风险。' : strategy === 'trend_m50' ? '指数在 MA50 上方卖 Put、下方卖 Call，约 14 天到期 |Δ| 0.30；无保护腿，按保证金上限控制风险。' : isManualCustom ? '手动编排或 JSON 导入 1–4 条 Bybit BTC 期权腿（支持跨期与并发多组），可选同时开固定目标 BTCUSDT 永续。' : '买入远端保护腿，按最大亏损控制风险。'}</small></div>
        {isManualCustom ? <CustomStrategyFields {...props} /> : <>
          <div className="field"><label htmlFor="optionsQuantity">每腿数量 <span>BTC</span></label>
            <div className="quantity-row"><select aria-label="每腿数量预设" value={preset === '' ? (QUANTITY_PRESETS as readonly string[]).includes(quantityInput) ? quantityInput : 'custom' : preset} onChange={event => onPresetChange(event.target.value)}>
              {QUANTITY_PRESETS.map(value => <option key={value} value={value}>{Number(value).toFixed(2)}</option>)}<option value="custom">自定义</option></select>
              <input id="optionsQuantity" aria-label="自定义每腿数量" type="text" inputMode="decimal" value={preset === 'custom' ? custom : quantityInput} onChange={event => onCustomQtyChange(event.target.value)} /></div>
            <small className="field-hint">调整数量后，自动重算保证金与交易成本。</small></div>
          {strategy === 'trend_m50' ? <div className="field"><label htmlFor="optionsHedge">同时开 BTC 永续 <span>% OF QTY</span></label>
            <div className="quantity-row"><select id="optionsHedge" value={hedgePreset} onChange={event => onHedgePresetChange(event.target.value)}>
              <option value="off">不开</option>{HEDGE_PRESETS.map(value => <option key={value} value={value}>{value}%</option>)}<option value="custom">自定义</option></select>
              <input aria-label="BTC 永续占期权数量的百分比" type="text" inputMode="numeric" disabled={!hedgeWanted} aria-invalid={hedgeWanted && hedgeRatio === null} value={!hedgeWanted ? '' : hedgePreset === 'custom' ? hedgeCustom : hedgePreset} placeholder={hedgeWanted ? '1–100' : '—'} onChange={event => onHedgeCustomChange(event.target.value)} /></div>
            <small className="field-hint" role="status">{!hedgeWanted ? '选择比例后，期权成交时同时开 BTCUSDT 永续：卖 Call 开多，卖 Put 开空。' : hedgeRatio === null ? '比例须为 1 到 100 的整数。' : `${preview?.legs[0]?.optionType === 'Call' ? '卖 Call 开多' : preview?.legs[0]?.optionType === 'Put' ? '卖 Put 开空' : '卖 Call 开多 / 卖 Put 开空'}，目标为期权成交数量的 ${hedgeRatio}%。已有同向持仓只补差额，已满足或持仓反向时不下单；平仓时永续须手动平。`}</small></div> : null}
        </>}
      </div>
      <label className="confirm"><input type="checkbox" checked={riskChecked} onChange={event => onRiskCheckedChange(event.target.checked)} /><span>{strategy === 'short_strangle' ? '我已核对两腿、报价和保证金上限，了解亏损无上限' : strategy === 'trend_m50' ? `我已核对信号方向、合约、报价和保证金上限，了解无保护腿${preview?.unboundedLoss ? '、亏损无上限' : ''}` : isManualCustom ? `我已核对自定义合约腿、盘口报价与风控上限${customPreview?.unboundedLoss ? '，了解含裸卖腿亏损无上限' : customPreview?.hasNakedShort ? '，了解含未对冲卖出腿风险' : ''}${customHasHedge ? '及同步 BTC 永续对冲' : ''}` : '我已核对四腿、报价和风险上限'}</span></label>
      <button type="button" className="button primary" disabled={!canOpen} title={openBlockedReason ?? undefined} data-busy={preparing === 'open' ? '' : undefined} onClick={() => onPrepare('open')}>{preparing === 'open' ? '正在生成方案…' : `实盘开仓${legWord(strategy)}`}</button>
      {trackedGroups.length > 1 ? <div className="close-group-field">
        <label htmlFor="optionsCloseGroup">选择平仓组合</label>
        <select id="optionsCloseGroup" value={effectiveCloseGroupId ?? ''} disabled={busy || preparing !== null} onChange={event => onSelectCloseGroup(event.target.value)}>
          {trackedGroups.map(group => <option key={group.groupId} value={group.groupId}>#{group.groupId} · {strategyName(group.mode)}（{group.legs.length} 腿）</option>)}
        </select>
      </div> : null}
      <button type="button" className="button close-button" disabled={!canClose} title={closeBlockedReason ?? undefined} data-busy={preparing === 'close' ? '' : undefined} onClick={() => onPrepare('close', effectiveCloseGroupId)}>{preparing === 'close' ? '正在生成方案…' : trackedGroups.length > 1 && effectiveCloseGroupId ? `实盘平仓组合 #${effectiveCloseGroupId}` : '实盘平仓已跟踪持仓'}</button>
      <p className="microcopy">{busy ? '有任务或订单未结束，结束前不能开始新的开仓或平仓。' : trackedGroups.length > 0 ? `当前有 ${trackedGroups.length} 组跟踪策略：传统策略须先平清或在交易所平掉后才能再开仓；自定义组合与 AI 提案支持并发新增不重叠组合。` : strategy === 'trend_m50' ? '开仓与平仓先核对固定方案，再独立确认提交。M50 按当天信号开仓；换边须先平仓再开仓。' : isManualCustom ? '开仓与平仓先核对固定方案，再独立确认提交；自定义组合不限制周五开仓，并支持多组不重叠并发持仓。' : '开仓与平仓先核对固定方案，再独立确认提交。实盘开仓只在周五（UTC）。'}</p>
    </div>
    {strategy === 'trend_m50' || m50Configured ? <div className="schedule m50-signal" role="status"><span>M50 信号 <small>{m50.signal}</small></span>
      <span className="schedule-side"><strong>{m50.action}</strong></span></div> : null}
    {schedule && schedule.applicable === false ? <div className="schedule"><span>计划开仓 <small>M50 模式下周五定时开仓不执行</small></span><span className="schedule-side"><strong>每日信号 · 手动</strong></span></div> : <div className="schedule"><span>计划开仓 <small>{!schedule ? '读取中' : schedule.enabled ? schedule.waiting ? schedule.lastError ? '窗口中 · 本周未能开仓' : '窗口中 · 正在开仓' : `下次 ${utcTime(schedule.nextAt)} UTC` : schedule.source === 'page' && schedule.configEnabled ? '已在页面关闭（覆盖配置）' : '定时开仓已关闭'}</small></span>
      <span className="schedule-side"><strong>{schedule?.enabled ? `${scheduleTime(schedule)} · 自动` : '周五 · 手动'}</strong>
        <button type="button" className="link-button" disabled={!schedule || toggling} title={!schedule ? '正在读取定时开仓配置' : toggling ? '正在提交定时开仓设置' : undefined} data-busy={toggling ? '' : undefined} onClick={() => onToggleAutoOpen(!schedule?.enabled)}>{toggling ? '提交中…' : schedule?.enabled ? '关闭定时' : '打开定时'}</button></span></div>}
  </aside>;
}
