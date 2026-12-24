// Bitget 50× 跨所四腿预览确认卡片（开仓 / 平仓 / 调仓 / 残腿修复）。
// 展示与 src/exdiv-arb/bitget-koru/types.ts 1:1 对齐的 previewId / expectedTermsRevision / legs[] 明细，零内联样式。
import { CheckCircle2, ShieldAlert } from 'lucide-react';
import { Callout } from '../StateViews.tsx';
import { useCoarseNow } from '../use-live-resource.ts';
import {
  ACTION_LABELS,
  executionSummary,
  formatPct,
  formatUsdAbs,
  formatUsdPrice,
  formatUsdSigned,
  LAG_GUARD_LABELS,
  orderTypeText,
} from './bitget-koru-form.ts';
import type { LocalBitgetPreview } from './use-bitget-koru.ts';

function legSideText(side: string): string {
  if (side === 'buy') return '买入';
  if (side === 'sell') return '卖出';
  return side;
}

export function BitgetKoruPreviewCard({
  preview,
  busy,
  pollBlocked,
  onConfirm,
  onCancel,
}: {
  preview: LocalBitgetPreview;
  busy: boolean;
  pollBlocked: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  const blocked = !preview.ok || !preview.legs.length || preview.blockers.length > 0;
  const projected = preview.projectedRisk;
  const lagStatus = projected.lagGuardStatus;
  const summary = executionSummary(preview);

  return (
    <section
      className={`exdiv-preview-box${blocked ? ' exdiv-bg-repair-alert' : ''}`}
      data-testid={`bg-preview-${preview.action}`}
      aria-label={`${ACTION_LABELS[preview.action] ?? preview.action}预演`}
    >
      <div className="exdiv-bg-preview-meta">
        <h3>
          {ACTION_LABELS[preview.action] ?? preview.action}预演（{preview.legs.length} 条腿 · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
        </h3>
        <div className="exdiv-bg-head-badges">
          {preview.l084Exempt ? (
            <span className="exdiv-pill ok" data-testid={`bg-preview-l084-${preview.action}`}>
              L084 减险豁免（不受开仓条款/滞后护栏阻断）
            </span>
          ) : null}
          {preview.requiresTermsHash ? (
            <span className="exdiv-pill" data-testid={`bg-preview-terms-${preview.action}`}>
              条款 v{preview.expectedTermsRevision} · {preview.requiresTermsHash.slice(0, 12)}
            </span>
          ) : null}
          <span className={`exdiv-pill ${lagStatus === 'ok' ? 'ok' : lagStatus === 'warn' ? 'warn' : 'danger'}`}>
            冲击后护栏：{LAG_GUARD_LABELS[lagStatus]}
          </span>
        </div>
      </div>

      {summary && preview.legs.length > 0 && <div data-testid="bg-preview-route">
        <strong>{summary}</strong>
        {preview.parallel && <>
          {preview.parallel.deviationUsd != null && <div>预览时偏离 {formatUsdSigned(preview.parallel.deviationUsd)}（KORU 等值）</div>}
          {preview.parallel.koru.pauseReason && <div>KORU 暂停 · {preview.parallel.koru.pauseReason}</div>}
          {preview.parallel.hynix.pauseReason && <div>海力士暂停 · {preview.parallel.hynix.pauseReason}</div>}
        </>}
      </div>}
      <div className="exdiv-summary-strip">
        <span>预览编号：{preview.previewId}</span>
        <span>KORU 单边名义：{formatUsdAbs(preview.totalKoruUsd)}（{preview.totalKoruShares} 股）</span>
        {preview.parallel && preview.sliceUsd !== undefined ? (
          <span data-testid="bg-preview-slices">KORU 单边每批上限 {formatUsdAbs(preview.sliceUsd)}
            {preview.intervalSec !== undefined ? ` · 各组核清后独立等待 ${preview.intervalSec}s` : ''}</span>
        ) : preview.sliceUsd !== undefined && preview.sliceCount !== undefined ? (
          <span data-testid="bg-preview-slices">预计 {preview.sliceCount} 批 · KORU 单边每批上限 {formatUsdAbs(preview.sliceUsd)}
            {preview.intervalSec !== undefined ? ` · 核清后等待 ${preview.intervalSec}s · 总等待至少 ${(Math.max(0, preview.sliceCount - 1) * preview.intervalSec).toFixed(1)}s` : ''}</span>
        ) : null}
        <span>海力士全部护盾委托名义合计 {formatUsdAbs(preview.totalHynixUsd)}</span>
        <span>预估手续费：{formatUsdAbs(preview.estimatedFeeUsd)}</span>
        <span>请求摘要：{preview.requestDigest.slice(0, 14)}</span>
      </div>

      <div className="exdiv-summary-strip" data-testid={`bg-preview-risk-${preview.action}`}>
        <span>预演冲击前缓冲：{formatPct(projected.preShockBufferPct)}</span>
        <span>扣 -{projected.bitgetLagDropPct}% 冲击后缓冲：{formatPct(projected.postShockBufferPct)}</span>
        <span>最低安全线：{formatPct(projected.minBitgetLagBufferPct)}</span>
        {projected.reduceOnlyWindowActive ? <span>只减窗口：生效中</span> : null}
        {projected.lagGuardReason ? <span>说明：{projected.lagGuardReason}</span> : null}
      </div>

      <div className="exdiv-table-wrap">
        <table className="data exdiv-table exdiv-bg-preview-legs">
          <thead>
            <tr>
              <th>交易所</th>
              <th>合约</th>
              <th>方向 / 委托方式</th>
              <th className="exdiv-bg-num">计划合计（股）</th>
              <th className="exdiv-bg-num">名义（USD）</th>
              <th className="exdiv-bg-num">限价 / 市价参考</th>
              <th className="exdiv-bg-num">估算费用</th>
              <th>角色 / 账户 UID</th>
            </tr>
          </thead>
          <tbody>
            {preview.legs.map((leg, idx) => (
              <tr key={`${leg.venue}-${leg.accountId}-${leg.symbol}-${leg.side}-${idx}`}>
                <td>{leg.venue.toUpperCase()}</td>
                <td className="exdiv-mono-strong">{leg.symbol}</td>
                <td>
                  <span className={`exdiv-tag ${leg.side === 'buy' ? 'ok' : 'warn'}`}>
                    {legSideText(leg.side)}
                  </span>{' '}
                  <span className="muted">{orderTypeText(leg.orderType)}{leg.reduceOnly ? ' · 只减' : ''}</span>
                </td>
                <td className="exdiv-bg-num">{leg.shares}</td>
                <td className="exdiv-bg-num">{formatUsdAbs(leg.notionalUsd)}</td>
                <td className="exdiv-bg-num">{leg.orderType === 'market' ? '深度参考 ' : ''}{formatUsdPrice(leg.limitPrice)}</td>
                <td className="exdiv-bg-num">{formatUsdAbs(leg.estimatedFeeUsd)}</td>
                <td className="exdiv-mono-sub">
                  {leg.role} · {leg.uidMasked ?? leg.accountId}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {preview.blockers.length > 0 ? (
        <Callout tone="error">
          <ShieldAlert size={14} aria-hidden="true" /> 阻断项（必须解除后才能提交）：
          <ul className="exdiv-bg-list">
            {preview.blockers.map((b, i) => <li key={i}>{b}</li>)}
          </ul>
        </Callout>
      ) : null}

      {preview.warnings.length > 0 ? (
        <Callout tone="warning">
          风险提示：
          <ul className="exdiv-bg-list">
            {preview.warnings.map((w, i) => <li key={i}>{w}</li>)}
          </ul>
        </Callout>
      ) : null}

      <div className="exdiv-form-actions">
        <button
          type="button"
          className={`button ${preview.action === 'close' ? 'primary' : 'danger'}`}
          disabled={busy || pollBlocked || expired || blocked}
          onClick={onConfirm}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认提交{ACTION_LABELS[preview.action] ?? preview.action}
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </section>
  );
}
