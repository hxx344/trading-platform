import { AlertTriangle } from 'lucide-react';
import type { ExDivJob, ExDivPosition } from '../../../src/exdiv-arb/types.ts';
import { formatUsd, jobActionLabel } from './exdiv-arb-form.ts';
import { TableEmpty } from '../StateViews.tsx';
import { jobStatusLabel, type LocalExDivPreview, positionStatusLabel, useActiveCoarseNow } from './shared.tsx';

function ExDivClosePreviewBox({
  preview, active, eventName, busy, pollBlocked, onSubmit, onCancel,
}: {
  preview: LocalExDivPreview; active: boolean; eventName: string; busy: boolean; pollBlocked: boolean;
  onSubmit: () => void; onCancel: () => void;
}) {
  const nowMs = useActiveCoarseNow(1_000, active);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1000));
  const expired = remainSec <= 0;
  return (
    <section className="panel exdiv-preview-panel">
      <div className="panel-heading">
        <h2>
          双腿平仓预览 · {eventName}（{preview.positionId ?? ''} · {preview.mode === 'live' ? '实盘' : 'Shadow'} · {expired ? '已过期，请重新生成' : `剩余 ${remainSec} 秒`}）
        </h2>
      </div>
      <div className="exdiv-card-body">
        <div className="exdiv-leg-pair">
          <div className="exdiv-leg-card">
            <div className="muted">平仓 Leg 1 · {preview.leg1.venue}</div>
            <strong>{preview.leg1.side === 'short' ? '卖出' : '买入'} {preview.leg1.symbol} {preview.leg1.quantity}</strong>
            <div className="exdiv-mono-sub">保护限价 {preview.leg1.limitPrice}（reduceOnly）</div>
          </div>
          <div className="exdiv-leg-card">
            <div className="muted">平仓 Leg 2 · {preview.leg2.venue}</div>
            <strong>{preview.leg2.side === 'short' ? '卖出' : '买入'} {preview.leg2.symbol} {preview.leg2.quantity}</strong>
            <div className="exdiv-mono-sub">保护限价 {preview.leg2.limitPrice}（reduceOnly）</div>
          </div>
        </div>
        <div className="exdiv-form-actions">
          <button type="button" className={preview.mode === 'live' ? 'button danger' : 'button primary'} disabled={busy || pollBlocked || expired} onClick={onSubmit}>
            确认双腿平仓
          </button>
          <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>取消</button>
        </div>
      </div>
    </section>
  );
}

export interface ExDivPositionsTabProps {
  positions: ExDivPosition[];
  recentJobs: ExDivJob[];
  closePreview: LocalExDivPreview | null;
  busy: boolean;
  pollBlocked: boolean;
  onPreviewClose: (pos: ExDivPosition) => void;
  onSubmitClose: () => void;
  onCancelClosePreview: () => void;
  onReconcile: (pos: ExDivPosition) => void;
  onSyncRemote: (pos: ExDivPosition) => void;
  onDismiss: (pos: ExDivPosition) => void;
  active?: boolean;
}

export function ExDivPositionsTab({
  positions, recentJobs, closePreview, busy, pollBlocked,
  onPreviewClose, onSubmitClose, onCancelClosePreview, onReconcile, onSyncRemote, onDismiss, active = true,
}: ExDivPositionsTabProps) {
  return (
    <div className="exdiv-stack">
      {closePreview ? (
        <ExDivClosePreviewBox
          key={closePreview.previewId}
          preview={closePreview}
          active={active}
          eventName={positions.find(p => p.id === closePreview.positionId)?.eventName ?? closePreview.eventId}
          busy={busy}
          pollBlocked={pollBlocked}
          onSubmit={onSubmitClose}
          onCancel={onCancelClosePreview}
        />
      ) : null}

      <section className="panel">
        <div className="panel-heading">
          <h2><AlertTriangle size={15} aria-hidden="true" /> 持仓与异常核对（{positions.length}）</h2>
        </div>
        <div className="exdiv-table-wrap">
          {positions.length === 0 ? (
            <TableEmpty>暂无除息套利持仓记录。</TableEmpty>
          ) : (
            <table className="data exdiv-table">
              <thead>
                <tr>
                  <th>事件与模式</th>
                  <th>双腿实际持仓</th>
                  <th>状态</th>
                  <th>预估 / 已实现盈亏</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {positions.map(pos => {
                  const hasUnsettledJob = recentJobs.some(
                    j => j.positionId === pos.id && (j.status === 'pending' || j.status === 'running' || j.status === 'attention'),
                  );
                  const canSyncRemote = pos.status === 'attention'
                    && pos.mode === 'live'
                    && pos.leg1Venue === 'binance'
                    && pos.leg2Venue === 'binance'
                    && !hasUnsettledJob;
                  return (
                  <tr key={pos.id}>
                    <td>
                      <div className="exdiv-cell-title">
                        <span className={`exdiv-path-tag path-${pos.path.toLowerCase()}`}>路径 {pos.path}</span>
                        <span className={`exdiv-tag ${pos.mode === 'live' ? 'warn' : 'ok'}`}>{pos.mode === 'live' ? '实盘' : 'Shadow'}</span>
                        <strong>{pos.eventName}</strong>
                      </div>
                      {pos.attentionReason ? <div className="exdiv-attention-note">{pos.attentionReason}</div> : null}
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>L1: {pos.leg1Side === 'short' ? '空' : '多'} {pos.leg1Symbol} {pos.leg1Qty} @ {pos.leg1EntryPrice.toFixed(4)}</div>
                      <div>L2: {pos.leg2Side === 'short' ? '空' : '多'} {pos.leg2Symbol} {pos.leg2Qty} @ {pos.leg2EntryPrice.toFixed(4)}</div>
                    </td>
                    <td>
                      <span className={`exdiv-status-pill st-${pos.status}`}>{positionStatusLabel(pos.status)}</span>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{pos.status === 'closed' ? `实现 ${formatUsd(pos.realizedPnlUsd)}` : `预计 ${formatUsd(pos.estimatedPnlUsd)}`}</div>
                      <div className="muted">
                        Leg1 名义 ${pos.notionalLeg1Usd}
                        {(pos.mergedSlices ?? 1) > 1 ? ` · 合仓 ${pos.mergedSlices} 批` : ''}
                      </div>
                    </td>
                    <td>
                      <div className="exdiv-row-actions">
                        {pos.mode === 'live' && pos.status === 'open' ? <span>旧账户实仓，需人工交接</span> : null}
                        {pos.status === 'open' && pos.mode === 'shadow' ? (
                          <button type="button" className="button primary exdiv-btn-sm" disabled={busy || pollBlocked} onClick={() => onPreviewClose(pos)}>
                            预览平仓
                          </button>
                        ) : null}
                        {pos.status === 'attention' ? (
                          <>
                            <button type="button" className="button secondary exdiv-btn-sm" disabled={busy || pollBlocked} onClick={() => onReconcile(pos)}>
                              查单核对
                            </button>
                            {canSyncRemote ? (
                              <button type="button" className="button primary exdiv-btn-sm" disabled={busy || pollBlocked} onClick={() => onSyncRemote(pos)}>
                                核对旧账户实仓
                              </button>
                            ) : null}
                            <button type="button" className="button danger exdiv-btn-sm" disabled={busy || pollBlocked} onClick={() => onDismiss(pos)}>
                              人工解除锁定
                            </button>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>最近执行流水（{recentJobs.length}）</h2>
        </div>
        <div className="exdiv-table-wrap">
          {recentJobs.length === 0 ? (
            <TableEmpty>暂无执行记录。</TableEmpty>
          ) : (
            <table className="data exdiv-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>状态与说明</th>
                  <th>委托明细（clientOrderId / 成交）</th>
                </tr>
              </thead>
              <tbody>
                {recentJobs.map(job => (
                  <tr key={job.id}>
                    <td className="exdiv-mono-cell">
                      <div><strong>{job.id}</strong></div>
                      <div className="muted">{jobActionLabel(job.action)} · {job.mode} · {job.source === 'auto' ? '自动' : '手动'}</div>
                    </td>
                    <td>
                      <span className={`exdiv-status-pill st-${job.status === 'completed' ? 'open' : job.status === 'attention' ? 'attention' : 'closed'}`}>
                        {jobStatusLabel(job.status)}
                      </span>
                      {job.message ? <div className="muted">{job.message}</div> : null}
                    </td>
                    <td className="exdiv-mono-cell">
                      {job.legs.map(leg => (
                        <div key={leg.id}>
                          L{leg.legIndex} {leg.symbol} {leg.side} {leg.filledQty}/{leg.requestedQty} ({leg.status}) · {leg.clientOrderId}
                        </div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
