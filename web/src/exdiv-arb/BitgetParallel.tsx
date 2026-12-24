import {
  deviationError, executionRoute, formatTimeUtc8, formatUsdAbs, formatUsdSigned,
  type BitgetKoruConfig, type BitgetKoruConfigDraft, type MakerVenue, type ParallelProgress,
} from './bitget-koru-form.ts';
import { remaining } from './BitgetDecision.tsx';
import type { BitgetKoruVm } from './use-bitget-koru.ts';

export function ExecutionSettings({ config, draft, vm }: {
  config: BitgetKoruConfig;
  draft: BitgetKoruConfigDraft;
  vm: BitgetKoruVm;
}) {
  const error = deviationError(draft.maxDeviationUsd, draft.resumeDeviationUsd);
  const disabled = vm.busyKey === 'save-config' || vm.pollBlocked || !!vm.state?.activeJob;
  return <div className="exdiv-bg-subbox" data-testid="bg-execution-settings">
    <div className="exdiv-bg-panel-head">
      <h3>开平仓方式</h3>
      <span className="muted">已保存 · {config.counterVenue === 'binance'
        ? executionRoute(config.makerVenue ?? 'binance') : 'OKX 原分批流程'}</span>
    </div>
    {draft.counterVenue === 'binance' ? <>
      <div className="exdiv-grid">
        <label className="exdiv-field">
          <span>只挂单交易所（Post-Only）</span>
          <select value={draft.makerVenue} disabled={disabled} onChange={e => {
            const makerVenue = e.target.value as MakerVenue;
            vm.updateConfigDraft(p => ({ ...p, makerVenue }));
          }}>
            <option value="binance">{executionRoute('binance')}</option>
            <option value="bitget">{executionRoute('bitget')}</option>
          </select>
        </label>
        <label className="exdiv-field">
          <span>偏离上限（KORU 等值 USD）</span>
          <input inputMode="decimal" value={draft.maxDeviationUsd} disabled={disabled} aria-invalid={!!error}
            onChange={e => { const value = e.target.value; vm.updateConfigDraft(p => ({ ...p, maxDeviationUsd: value })); }} />
        </label>
        <label className="exdiv-field">
          <span>恢复阈值（KORU 等值 USD）</span>
          <input inputMode="decimal" value={draft.resumeDeviationUsd} disabled={disabled} aria-invalid={!!error}
            onChange={e => { const value = e.target.value; vm.updateConfigDraft(p => ({ ...p, resumeDeviationUsd: value })); }} />
        </label>
      </div>
      {error && <div role="alert" className="danger">{error}</div>}
      <small className="muted">偏离 = KORU 单边名义 − 海力士单边合计 ÷ 护盾倍数。两份海力士合约共用额度。倍数为 0 时仅开 KORU。</small>
      <small className="muted">两组独立分批。可用保证金不足会收紧上限。领先组触限暂停，回到恢复阈值后续挂，已成交量仍按同合约等股数市价对冲。</small>
    </> : <small className="muted">OKX 对手账户沿用原分批流程，挂单方和偏离阈值仅适用于 Binance 对手账户。</small>}
    {vm.configDirty && <div className="exdiv-form-actions">
      <button type="button" className="button primary" disabled={vm.busy || disabled || !!error} onClick={() => void vm.onSaveConfig()}>
        保存全部配置
      </button>
      <button type="button" className="button secondary" disabled={vm.busy} onClick={vm.reloadLatestConfig}>放弃配置修改</button>
      <span className="exdiv-tag warn">{vm.termsContentDirty ? '派息条款也会保存，需重新核实' : '配置有未保存修改'}</span>
    </div>}
  </div>;
}

export function ParallelStatus({ progress, now, blocked, updatedAt }: {
  progress: ParallelProgress;
  now: number;
  blocked: boolean;
  updatedAt: number;
}) {
  const p = progress;
  return <div className="exdiv-bg-subbox" data-testid="bg-parallel-progress">
    <div className="exdiv-bg-panel-head">
      <strong>{executionRoute(p.makerVenue)}</strong>
      <small>{blocked ? '状态待刷新 · 上次记录' : '更新于'} {formatTimeUtc8(updatedAt)}</small>
    </div>
    {(p.effectiveLimitUsd != null || p.deviationUsd != null || p.hynix.total > 0) && <div className="exdiv-summary-strip">
      <span>偏离（KORU 等值） {formatUsdSigned(p.deviationUsd)}</span>
      <span>有效上限 {formatUsdAbs(p.effectiveLimitUsd)}</span>
      <span>设置上限 {formatUsdAbs(p.maxDeviationUsd)} · 恢复 {formatUsdAbs(p.resumeDeviationUsd)}</span>
    </div>}
    <div className="exdiv-bg-control-grid">
      {([['KORU', p.koru], ['海力士', p.hynix]] as const).map(([label, group]) =>
        <div key={label}>
          <strong>{label}</strong> {group.total ? `已核清 ${group.completed} / ${group.total} 批` : '无计划'}
          {group.total > 0 && <progress className="exdiv-bg-progress" aria-label={label + '核清批次'} max={group.total} value={group.completed} />}
          {group.pauseReason ? <div className="warn">暂停 · {group.pauseReason}</div>
            : group.nextAt && !blocked ? <div>下一批等待 {remaining(group.nextAt, now)}</div> : null}
        </div>)}
    </div>
  </div>;
}
