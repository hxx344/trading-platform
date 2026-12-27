import { ArrowLeftRight, CheckCircle2, SlidersHorizontal } from 'lucide-react';
import type { ExDivEventRowView } from '../../../src/exdiv-arb/types.ts';
import {
  type AutoRuleDraft, formatBp, formatCutoffUtc8, formatFundingNet, formatUsd, PATH_LABELS,
} from './exdiv-arb-form.ts';
import { Callout } from '../StateViews.tsx';
import { dividendLabel, DividendWindow, type LocalExDivPreview, useActiveCoarseNow, yieldLabel } from './shared.tsx';

function ExDivOpenPreviewBox({
  preview, active, busy, pollBlocked, openBlocked, confirmUnverified,
  onConfirmUnverifiedChange, onSubmit, onCancel,
}: {
  preview: LocalExDivPreview; active: boolean; busy: boolean; pollBlocked: boolean; openBlocked: boolean; confirmUnverified: boolean;
  onConfirmUnverifiedChange: (checked: boolean) => void; onSubmit: () => void; onCancel: () => void;
}) {
  const nowMs = useActiveCoarseNow(1_000, active);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1000));
  const expired = remainSec <= 0;
  return (
    <div className="exdiv-preview-box">
      <h3>
        预览结果（{expired ? '已过期，请重新生成' : `剩余 ${remainSec} 秒`} · {preview.mode === 'live' ? '实盘' : 'Shadow'}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">Leg 1（先执行）· {preview.leg1.venue}</div>
          <strong>{preview.leg1.side === 'short' ? '做空' : '做多'} {preview.leg1.symbol}</strong>
          <div className="exdiv-mono-sub">数量 {preview.leg1.quantity} · 保护限价 {preview.leg1.limitPrice} · 名义 ${preview.leg1.notionalUsd}</div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">Leg 2（按 Leg1 实际成交比例对冲）· {preview.leg2.venue}</div>
          <strong>{preview.leg2.side === 'short' ? '做空' : '做多'} {preview.leg2.symbol}</strong>
          <div className="exdiv-mono-sub">数量 {preview.leg2.quantity} · 保护限价 {preview.leg2.limitPrice} · 名义 ${preview.leg2.notionalUsd}</div>
        </div>
      </div>
      <div className="exdiv-mono-sub">
        预计净收益：{formatBp(preview.pricing.netYieldLeg1Bp)}（约 {formatUsd(preview.pricing.expectedPnlUsd)} · 立刻开仓{formatFundingNet(preview.pricing.fundingCostLeg1Bp)} bp / {preview.leg1.venue === 'hyperliquid-xyz' ? `HL ${preview.pricing.hlFundingSettlements}期/BN ${preview.pricing.binanceFundingSettlements}期` : `${preview.pricing.binanceFundingSettlements}期`}）
      </div>
      {preview.exemptionWarning ? <Callout tone="warning">{preview.exemptionWarning}</Callout> : null}
      {preview.crossSettlementWarning ? <Callout tone="info">{preview.crossSettlementWarning}</Callout> : null}
      {preview.requiresUnverifiedConfirm ? (
        <label className="exdiv-check-inline exdiv-danger-check">
          <input type="checkbox" checked={confirmUnverified} onChange={e => onConfirmUnverifiedChange(e.target.checked)} />
          我已人工核实 Binance 对该合约的分红豁免规则，自愿承担非豁免扣款风险
        </label>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className={preview.mode === 'live' ? 'button danger' : 'button primary'}
          disabled={busy || pollBlocked || expired || openBlocked}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认提交{preview.mode === 'live' ? '实盘' : '模拟盘'}双腿委托
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>放弃预览</button>
      </div>
    </div>
  );
}

export interface ExDivDeskTabProps {
  events: ExDivEventRowView[];
  selectedEventId: string;
  onSelectedEventIdChange: (eventId: string) => void;
  selectedRow: ExDivEventRowView | null;
  openNotional: string;
  onOpenNotionalChange: (value: string) => void;
  openMode: 'shadow' | 'live';
  onOpenModeChange: (value: 'shadow' | 'live') => void;
  openBlocked: boolean;
  openPreview: LocalExDivPreview | null;
  confirmUnverified: boolean;
  onConfirmUnverifiedChange: (checked: boolean) => void;
  onPreviewOpen: () => void;
  onSubmitOpen: () => void;
  onCancelOpenPreview: () => void;
  ruleDraft: AutoRuleDraft;
  onUpdateRuleDraft: (updater: (prev: AutoRuleDraft) => AutoRuleDraft) => void;
  ruleDirty: boolean;
  ruleTermsChanged: boolean;
  onSaveAutoRule: () => void;
  onDeleteAutoRule: () => void;
  busy: boolean;
  pollBlocked: boolean;
  active?: boolean;
}

export function ExDivDeskTab({
  events, selectedEventId, onSelectedEventIdChange, selectedRow,
  openNotional, onOpenNotionalChange,
  openBlocked, openPreview, confirmUnverified, onConfirmUnverifiedChange,
  onPreviewOpen, onSubmitOpen, onCancelOpenPreview,
  ruleDraft, onUpdateRuleDraft, ruleDirty, ruleTermsChanged,
  onSaveAutoRule, onDeleteAutoRule, busy, pollBlocked, active = true,
}: ExDivDeskTabProps) {
  const patchRule = (patch: Partial<AutoRuleDraft>) => {
    onUpdateRuleDraft(d => ({ ...d, ...patch }));
  };

  return (
    <div className="exdiv-two-col">
      <section className="panel">
        <div className="panel-heading">
          <h2><ArrowLeftRight size={15} aria-hidden="true" /> 模拟盘预览与提交</h2>
        </div>
        <div className="exdiv-card-body">
          <label className="exdiv-field">
            <span>选择除息事件</span>
            <select value={selectedEventId} onChange={e => onSelectedEventIdChange(e.target.value)}>
              {events.map(r => (
                <option key={r.event.id} value={r.event.id}>
                  [路径 {r.event.path}] {r.event.name}（{r.event.exDate}）
                </option>
              ))}
            </select>
          </label>

          {selectedRow ? (
            <div className="exdiv-summary-strip">
              <span>{PATH_LABELS[selectedRow.event.path]}</span>
              <span>切价：{formatCutoffUtc8(selectedRow.event.cutoffUtcMs)}</span>
              <span>{dividendLabel(selectedRow.event)}</span>
              <span>净收益 {yieldLabel(selectedRow)}</span>
              {selectedRow.pricing.binanceWindow ? (
                <>
                  <DividendWindow row={selectedRow} />
                  <span>只减仓前预留 20 秒，普通资金费按当前每期费率估算</span>
                </>
              ) : null}
              {!selectedRow.pricing.executable ? <strong>{selectedRow.pricing.blockReasons.join(' · ')}</strong> : null}
            </div>
          ) : null}

          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>Leg 1 名义金额（USD）</span>
              <input value={openNotional} onChange={e => onOpenNotionalChange(e.target.value)} />
            </label>
            <div className="exdiv-field">
              <span>执行模式</span>
              <div className="exdiv-form-actions">
                <span className="exdiv-pill mode-shadow" data-testid="exdiv-desk-mode-pill">Shadow 模拟盘（零真实下单）</span>
                <a className="exdiv-pill" href="#/crossex">实盘前往 CrossEx →</a>
              </div>
            </div>
          </div>

          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy || pollBlocked || !selectedEventId || openBlocked}
              title={busy ? '请求处理中，请稍候' : pollBlocked ? '状态轮询异常，已暂停操作' : !selectedEventId ? '请先选择除息事件' : openBlocked ? (selectedRow?.pricing.blockReasons.join(' · ') || '当前事件不可开仓') : undefined}
              onClick={onPreviewOpen}
            >
              生成双腿预览
            </button>
          </div>

          {openPreview ? (
            <ExDivOpenPreviewBox
              key={openPreview.previewId}
              preview={openPreview}
              active={active}
              busy={busy}
              pollBlocked={pollBlocked}
              openBlocked={openBlocked}
              confirmUnverified={confirmUnverified}
              onConfirmUnverifiedChange={onConfirmUnverifiedChange}
              onSubmit={onSubmitOpen}
              onCancel={onCancelOpenPreview}
            />
          ) : null}
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2><SlidersHorizontal size={15} aria-hidden="true" /> 事件定时 / 条件自动规则</h2>
        </div>
        <div className="exdiv-card-body">
          <p className="muted">
            在美股夜盘切价前的建仓窗口内，若实时净收益达到门槛且负资金费不超限，自动按单批名义金额分批双腿建仓；除息切价后按延迟时间自动双腿平仓。
          </p>
          {selectedRow ? (
            <div className="exdiv-summary-strip">
              <span>{selectedRow.event.leg1.symbol} / {selectedRow.event.leg2.symbol} · {selectedRow.event.exDate}</span>
              <span>{dividendLabel(selectedRow.event)}</span>
            </div>
          ) : null}
          {ruleDirty && ruleTermsChanged && selectedRow ? (
            <Callout tone="warning">
              编辑期间事件已变化，请核对上方最新标的、时间与金额。
              <button type="button" className="button secondary exdiv-btn-sm"
                onClick={() => onUpdateRuleDraft(d => ({ ...d, expectedEntryTerms: selectedRow.entryTerms, confirmUnverifiedExemption: false }))}>
                已核对新条件
              </button>
            </Callout>
          ) : null}
          {selectedRow?.autoEntryNeedsReview ? <Callout tone="warning">事件条件已变，原规则仅保留退出。核对金额和时间后重新保存可恢复新开。</Callout> : null}
          <div className="exdiv-grid">
            <label className="exdiv-check-inline">
              <input
                type="checkbox"
                checked={ruleDraft.enabled}
                onChange={e => patchRule({ enabled: e.target.checked })}
              />
              启用该事件自动规则
            </label>
            <label className="exdiv-field">
              <span>自动规则模式</span>
              <select
                value={ruleDraft.mode}
                onChange={e => patchRule({ mode: e.target.value as 'shadow' | 'live' })}
              >
                <option value="shadow">Shadow 模拟盘</option>
                <option value="live">实盘 · 仅 CrossEx</option>
              </select>
            </label>
            <label className="exdiv-field">
              <span>切价前多少分钟开启建仓</span>
              <input value={ruleDraft.entryLeadMinutes} onChange={e => patchRule({ entryLeadMinutes: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>切价前多少分钟停止新开</span>
              <input value={ruleDraft.entryStopBeforeMinutes} onChange={e => patchRule({ entryStopBeforeMinutes: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>最低净收益门槛（bp）</span>
              <input value={ruleDraft.minNetYieldBp} onChange={e => patchRule({ minNetYieldBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>最大负资金费容忍（单期 bp）</span>
              <input value={ruleDraft.maxNegFundingBp} onChange={e => patchRule({ maxNegFundingBp: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>单批名义金额（Leg 1 USD）</span>
              <input value={ruleDraft.sliceNotionalUsd} onChange={e => patchRule({ sliceNotionalUsd: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>事件总目标名义（Leg 1 USD）</span>
              <input value={ruleDraft.maxTotalNotionalUsd} onChange={e => patchRule({ maxTotalNotionalUsd: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>分批冷却（秒，0=关闭）</span>
              <input value={ruleDraft.sliceCooldownSeconds} onChange={e => patchRule({ sliceCooldownSeconds: e.target.value })} />
            </label>
            <label className="exdiv-field">
              <span>除息后延迟平仓（分钟）</span>
              <input value={ruleDraft.exitAfterCutoffMinutes} onChange={e => patchRule({ exitAfterCutoffMinutes: e.target.value })} />
            </label>
          </div>
          {selectedRow?.event.exemptionStatus === 'unverified' ? (
            <label className="exdiv-check-inline exdiv-danger-check">
              <input
                type="checkbox"
                checked={ruleDraft.confirmUnverifiedExemption}
                onChange={e => patchRule({ confirmUnverifiedExemption: e.target.checked })}
              />
              我已人工核实该标的豁免规则，允许实盘自动规则触发
            </label>
          ) : null}
          {selectedRow?.autoRule?.lastAction ? (
            <Callout tone="info">最近触发：{selectedRow.autoRule.lastAction}</Callout>
          ) : null}
          {selectedRow?.autoRule?.lastError ? (
            <Callout tone="warning">最近异常：{selectedRow.autoRule.lastError}</Callout>
          ) : null}
          <div className="exdiv-form-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy || pollBlocked || !selectedEventId || (ruleDraft.enabled && ruleTermsChanged)}
              title={busy ? '请求处理中，请稍候' : pollBlocked ? '状态轮询异常，已暂停操作' : !selectedEventId ? '请先选择除息事件' : (ruleDraft.enabled && ruleTermsChanged) ? '事件条件已变更，请先点击上方「已核对新条件」' : undefined}
              onClick={onSaveAutoRule}
            >
              保存自动规则
            </button>
            {selectedRow?.autoRule ? (
              <button type="button" className="button secondary" disabled={busy || pollBlocked} onClick={onDeleteAutoRule}>
                移除规则
              </button>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
