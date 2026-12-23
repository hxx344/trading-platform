// Bitget 50× 跨所四腿预览确认卡片（开仓 / 平仓 / 调仓 / 残腿修复）。
// 展示四腿明细、L084 减险豁免提示、-5% 冲击缓冲预演、派息条款绑定摘要、警告与阻断项；零内联样式。
import { CheckCircle2, ShieldAlert } from 'lucide-react';
import { Callout } from '../StateViews.tsx';
import { useCoarseNow } from '../use-live-resource.ts';
import {
  ACTION_LABELS,
  formatPct,
  formatShares,
  formatUsdAbs,
  formatUsdPrice,
  LAG_GUARD_LABELS,
} from './bitget-koru-form.ts';
import type { LocalBitgetPreview } from './use-bitget-koru.ts';

function legSideText(side: string): string {
  if (side === 'buy') return '买入';
  if (side === 'sell') return '卖出';
  if (side === 'long') return '做多';
  if (side === 'short') return '做空';
  return side;
}

function orderModeText(mode: string | undefined, reduceOnly?: boolean): string {
  const base = mode === 'post_only' ? 'Post-Only Maker' : mode === 'ioc' ? 'IOC 限价' : mode === 'limit' ? '限价' : (mode ?? '限价');
  return reduceOnly ? `${base} · 只减` : base;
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
  const blocked = !preview.ok || preview.blockers.length > 0;
  const projected = preview.projectedRisk;
  const lagStatus = projected?.lagGuardStatus;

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
              绑定条款摘要 {preview.requiresTermsHash.slice(0, 12)}
            </span>
          ) : null}
          {lagStatus ? (
            <span className={`exdiv-pill ${lagStatus === 'ok' ? 'ok' : lagStatus === 'warn' ? 'warn' : 'danger'}`}>
              冲击后护栏：{LAG_GUARD_LABELS[lagStatus]}
            </span>
          ) : null}
        </div>
      </div>

      <div className="exdiv-summary-strip">
        <span>KORU 总名义：{formatUsdAbs(preview.totalKoruUsd)}（{formatShares(preview.totalKoruShares)} 股）</span>
        <span>海力士总名义：{formatUsdAbs(preview.totalHynixUsd)}</span>
        <span>预估手续费：{formatUsdAbs(preview.estimatedFeeUsd)}</span>
        <span>请求摘要：{preview.requestDigest.slice(0, 14)}</span>
      </div>

      {projected ? (
        <div className="exdiv-summary-strip" data-testid={`bg-preview-risk-${preview.action}`}>
          <span>预演冲击前缓冲：{formatPct(projected.preShockBufferPct)}</span>
          <span>扣 -{projected.bitgetLagDropPct ?? 5}% 冲击后缓冲：{formatPct(projected.postShockBufferPct)}</span>
          <span>最低安全线：{formatPct(projected.minBitgetLagBufferPct)}</span>
          {projected.lagGuardReason ? <span>说明：{projected.lagGuardReason}</span> : null}
        </div>
      ) : null}

      <div className="exdiv-table-wrap">
        <table className="data exdiv-table exdiv-bg-preview-legs">
          <thead>
            <tr>
              <th>交易所</th>
              <th>合约</th>
              <th>方向 / 委托方式</th>
              <th className="exdiv-bg-num">数量（股）</th>
              <th className="exdiv-bg-num">名义（USD）</th>
              <th className="exdiv-bg-num">参考限价</th>
              <th className="exdiv-bg-num">估算费用</th>
              <th>备注 / UID</th>
            </tr>
          </thead>
          <tbody>
            {preview.legs.map((leg, idx) => (
              <tr key={`${leg.venue}-${leg.symbol}-${leg.side}-${idx}`}>
                <td>{leg.venue.toUpperCase()}</td>
                <td className="exdiv-mono-strong">{leg.symbol}</td>
                <td>
                  <span className={`exdiv-tag ${leg.side === 'buy' || leg.side === 'long' ? 'ok' : 'warn'}`}>
                    {legSideText(leg.side)}
                  </span>{' '}
                  <span className="muted">{orderModeText(leg.orderMode, leg.reduceOnly)}</span>
                </td>
                <td className="exdiv-bg-num">{formatShares(leg.qtyShares)}</td>
                <td className="exdiv-bg-num">{formatUsdAbs(leg.notionalUsd)}</td>
                <td className="exdiv-bg-num">{formatUsdPrice(leg.limitPrice)}</td>
                <td className="exdiv-bg-num">{formatUsdAbs(leg.estimatedFeeUsd)}</td>
                <td className="exdiv-mono-sub">
                  {leg.uidMasked ? `${leg.uidMasked} ` : ''}{leg.note ?? '—'}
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
