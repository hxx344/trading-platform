// OKX 原生 1:3 除息套利 4 类执行预演卡片（开仓 / 只减平仓 / EWY 收盘调仓 / 残腿修复）。
// 独立使用可见性感知 useCoarseNow(1000) 倒计时，展示多账户分摊表与 950 股 40× 跨档拦截/显式确认；严守 CSP 零内联样式。
import { CheckCircle2 } from 'lucide-react';
import {
  OKX_EWY_DEFAULT_MAX_SHARES,
  type OkxKoruTierStatus,
} from '../../../src/exdiv-arb/okx-koru/types.ts';
import { Callout } from '../StateViews.tsx';
import { useCoarseNow } from '../use-live-resource.ts';
import { formatBpOptional } from './exdiv-arb-form.ts';
import { calcEwyTierMeta } from './okx-koru-form.ts';
import type {
  LocalOkxClosePreview,
  LocalOkxOpenPreview,
  LocalOkxRebalancePreview,
  LocalOkxRepairPreview,
} from './use-okx-koru.ts';

function fmtSignedFundingBp(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return '—';
  if (Math.abs(bp) < 0.05) return '0.0 bp';
  return `${bp > 0 ? '净付' : '净收'} ${Math.abs(bp).toFixed(1)} bp`;
}

function tierBadgeClass(tier: OkxKoruTierStatus): string {
  if (tier === 'crossed_20x') return 'exdiv-okx-tier-badge is-crossed';
  if (tier === 'buffer_zone') return 'exdiv-okx-tier-badge is-buffer';
  return 'exdiv-okx-tier-badge is-sweet';
}

function tierShortText(tier: OkxKoruTierStatus): string {
  if (tier === 'crossed_20x') return '20× 档';
  if (tier === 'buffer_zone') return '缓冲带';
  return '40× 档';
}

function formatSharesRemaining(currentRaw: string, closeRaw: string): number {
  const cur = Number(currentRaw);
  const sub = Number(closeRaw);
  if (!Number.isFinite(cur) || cur <= 0) return 0;
  if (!Number.isFinite(sub) || sub <= 0) return cur;
  const rem = Math.max(0, Math.round((cur - sub) * 10_000) / 10_000);
  return Object.is(rem, -0) ? 0 : rem;
}

export function OpenPreviewBox({
  preview,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxOpenPreview;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  const allocations = preview.allocations ?? [];
  const unallocated = Number(preview.unallocatedEwyQty ?? '0');

  return (
    <div className="exdiv-preview-box" data-testid="okx-open-preview">
      <h3>
        分批开仓预演（{preview.plannedSlices} 批 · {allocations.length > 1 ? `多账户池 ${allocations.length} 户` : preview.uidMasked} · {preview.posMode === 'hedge' ? '双向' : '单向'} · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">Leg 1（75% 名义 · EWY Post-Only 买）</div>
          <strong>买入 EWY-USDT-SWAP {preview.ewyTotalQty} 股</strong>
          <div className="exdiv-mono-sub">
            目标名义 ${preview.ewyTargetNotionalUsd.toFixed(2)} · 买一挂价 {preview.ewyMakerBidPx} · 指数价 {preview.ewyIndexPx}
          </div>
          <div className="exdiv-mono-sub">
            单批上限 ${preview.sliceEwyNotionalUsd} · 追价 ≤{preview.maxChaseTicks} ticks · 重挂 ≤{preview.maxRepostsPerSlice} 次 · 间隔 {preview.sliceIntervalSec}s
          </div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">Leg 2（25% 名义 · KORU Limit IOC 卖对冲）</div>
          <strong>卖出 KORU-USDT-SWAP 估算 {preview.koruEstTotalQty} 张</strong>
          <div className="exdiv-mono-sub">
            目标名义 ${preview.koruTargetNotionalUsd.toFixed(2)} · IOC 保护限价 {preview.koruEstIocLimitPx}（滑点 {preview.slippageBp} bp）
          </div>
          <div className="exdiv-mono-sub">
            KORU 指数价 {preview.koruIndexPx} · 按每批实际成交 1/3 指数名义同户秒级对冲
          </div>
        </div>
      </div>
      <div className="exdiv-summary-strip">
        <span>预估往返费用：${preview.estRoundTripFeeUsd.toFixed(2)}（KORU 1× 口径 {preview.roundTripFeeKoruBp.toFixed(1)} bp）</span>
        <span>KORU 进场贴水：{formatBpOptional(preview.koruEntryBasisBp)}</span>
        <span>日化净资金费：{fmtSignedFundingBp(preview.dailyNetFundingKoruBp)}</span>
        <span>
          预估保证金：{preview.estRequiredMarginUsd !== null ? `$${preview.estRequiredMarginUsd.toFixed(2)}` : '—'}
          （可用 USDT {preview.availUsdt ?? '—'} · 杠杆 EWY {preview.ewyLeverage ?? '—'}× / KORU {preview.koruLeverage ?? '—'}×）
        </span>
      </div>

      {Number.isFinite(unallocated) && unallocated > 0 ? (
        <Callout tone="warning">
          全池可用硬帽容量不足，仍有未分摊 EWY 余量 {preview.unallocatedEwyQty} 股未能分配（已按各账户 40× 甜点档硬帽封顶截断）。
        </Callout>
      ) : null}

      {allocations.length > 0 ? (
        <div className="exdiv-table-wrap">
          <table className="data exdiv-table exdiv-okx-alloc-table" data-testid="okx-open-alloc-table">
            <thead>
              <tr>
                <th>目标账户 / UID</th>
                <th>当前持仓</th>
                <th>本轮分摊</th>
                <th>执行后股数与杠杆档</th>
                <th>预计批次 / 保证金</th>
                <th>跳过与封顶说明</th>
              </tr>
            </thead>
            <tbody>
              {allocations.map(row => {
                const muted = Boolean(row.skippedReason) || Number(row.plannedEwyQty) <= 0;
                const tierMeta = calcEwyTierMeta(row.projectedEwyQty, row.effectiveMaxEwyShares);
                return (
                  <tr key={row.accountId} className={muted ? 'is-row-muted' : undefined}>
                    <td className="exdiv-mono-cell">
                      <strong>{row.label}</strong>
                      <div className="muted">{row.uidMasked} · {row.posMode === 'hedge' ? '双向' : '单向'}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>EWY {row.currentEwyQty} 股</div>
                      <div className="muted">KORU {row.currentKoruQty} 张</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <strong>+{row.plannedEwyQty} 股</strong>
                      <div className="muted">KORU 估 {row.plannedKoruEstQty} 张</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div className="exdiv-cell-title">
                        <span>{tierMeta.summaryLabel}</span>
                        <span className={tierBadgeClass(row.projectedEwyTier)}>
                          {tierShortText(row.projectedEwyTier)}
                        </span>
                      </div>
                      <div className="muted">单号硬帽 {row.effectiveMaxEwyShares} 股 · KORU 预计 {row.projectedKoruQty} 张</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>{row.plannedSlices} 批</div>
                      <div className="muted">
                        {row.estRequiredMarginUsd !== null ? `需 $${row.estRequiredMarginUsd.toFixed(0)}` : '—'}
                        {row.availUsdt ? ` / 用 $${row.availUsdt}` : ''}
                      </div>
                    </td>
                    <td className="exdiv-mono-cell">
                      {row.skippedReason ? (
                        <span className="exdiv-tag warn">{row.skippedReason}</span>
                      ) : row.cappedByAccountLimit ? (
                        <span className="exdiv-tag warn">触达单号硬帽 · 满帽移出</span>
                      ) : (
                        <span className="exdiv-tag ok">参与单令牌轮转</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认提交开仓
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

export function ClosePreviewBox({
  preview,
  accountMaxEwyMap,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxClosePreview;
  accountMaxEwyMap?: ReadonlyMap<string, number>;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  const allocations = preview.allocations ?? [];
  const scopeTag = preview.scope === 'account' && preview.targetAccountLabel
    ? ` · 单号 ${preview.targetAccountLabel}`
    : preview.scope === 'pool'
      ? ' · 全池串行'
      : '';

  return (
    <div className="exdiv-preview-box" data-testid="okx-close-preview">
      <h3>
        只减平仓预演（{preview.fullClose ? '一键全平' : `按 ${(preview.closeRatio * 100).toFixed(1)}% 分批退出`}{scopeTag} · {preview.plannedSlices} 批 · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">Leg 1 · EWY Maker 卖平多（reduceOnly）</div>
          <strong>卖出 EWY-USDT-SWAP {preview.ewyCloseQty} 股</strong>
          <div className="exdiv-mono-sub">
            卖一挂价 {preview.ewyMakerAskPx} · 单批上限 ${preview.sliceEwyNotionalUsd} · 追价 ≤{preview.maxChaseTicks} ticks
          </div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">Leg 2 · KORU IOC 买平空（reduceOnly）</div>
          <strong>买入 KORU-USDT-SWAP 估算 {preview.koruEstCloseQty} 张</strong>
          <div className="exdiv-mono-sub">
            IOC 保护买价 {preview.koruEstIocBuyPx}（滑点 {preview.slippageBp} bp）· 强制防反向开仓钳制
          </div>
        </div>
      </div>

      {allocations.length > 0 ? (
        <div className="exdiv-table-wrap">
          <table className="data exdiv-table exdiv-okx-alloc-table" data-testid="okx-close-alloc-table">
            <thead>
              <tr>
                <th>目标账户 / UID</th>
                <th>当前持仓</th>
                <th>本轮只减平仓</th>
                <th>执行后余仓与档位</th>
                <th>预计批次</th>
                <th>跳过与说明</th>
              </tr>
            </thead>
            <tbody>
              {allocations.map(row => {
                const muted = Boolean(row.skippedReason) || (Number(row.closeEwyQty) <= 0 && Number(row.estCloseKoruQty) <= 0);
                const remEwy = formatSharesRemaining(row.currentEwyQty, row.closeEwyQty);
                const mappedCap = accountMaxEwyMap?.get(row.accountId);
                const effectiveMaxEwy = (typeof row.effectiveMaxEwyShares === 'number'
                  && Number.isFinite(row.effectiveMaxEwyShares)
                  && row.effectiveMaxEwyShares > 0)
                  ? row.effectiveMaxEwyShares
                  : (typeof mappedCap === 'number' && Number.isFinite(mappedCap) && mappedCap > 0)
                    ? mappedCap
                    : OKX_EWY_DEFAULT_MAX_SHARES;
                const tierMeta = calcEwyTierMeta(remEwy, effectiveMaxEwy);
                return (
                  <tr key={row.accountId} className={muted ? 'is-row-muted' : undefined}>
                    <td className="exdiv-mono-cell">
                      <strong>{row.label}</strong>
                      <div className="muted">{row.uidMasked} · {row.posMode === 'hedge' ? '双向' : '单向'}</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div>EWY {row.currentEwyQty} 股</div>
                      <div className="muted">KORU {row.currentKoruQty} 张</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <strong>卖 EWY {row.closeEwyQty} 股</strong>
                      <div className="muted">买 KORU 估 {row.estCloseKoruQty} 张</div>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div className="exdiv-cell-title">
                        <span>{remEwy} 股</span>
                        <span className={tierBadgeClass(tierMeta.tierStatus)}>
                          {tierShortText(tierMeta.tierStatus)}
                        </span>
                      </div>
                    </td>
                    <td className="exdiv-mono-cell">{row.plannedSlices} 批</td>
                    <td className="exdiv-mono-cell">
                      {row.skippedReason ? (
                        <span className="exdiv-tag warn">{row.skippedReason}</span>
                      ) : (
                        <span className="exdiv-tag ok">单令牌只减串行</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认只减平仓
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

export function RebalancePreviewBox({
  preview,
  busy,
  pollBlocked,
  confirmCrossTier,
  onConfirmCrossTierChange,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxRebalancePreview;
  busy: boolean;
  pollBlocked: boolean;
  confirmCrossTier: boolean;
  onConfirmCrossTierChange: (checked: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  const isAdd = preview.direction === 'add_long_ewy';
  const allocations = preview.allocations ?? [];
  const tierCrossAccounts = preview.tierCrossAccounts ?? [];
  const deltaNum = Number(preview.deltaEwyQty);
  const noExecutableDelta = !Number.isFinite(deltaNum) || deltaNum <= 0;
  const blockedNoDelta = Boolean(preview.tierCrossBlocked) && noExecutableDelta;
  const missingCrossConfirm = Boolean(preview.tierCrossRequiresConfirm) && !confirmCrossTier;
  const scopeTag = preview.scope === 'account' && preview.targetAccountLabel
    ? ` · 单号 ${preview.targetAccountLabel}`
    : preview.scope === 'pool'
      ? ' · 全池串行'
      : '';

  return (
    <div className="exdiv-preview-box" data-testid="okx-rebalance-preview">
      <h3>
        EWY 单腿调仓预演（{preview.nyDate} · {isAdd ? '买入加多 EWY' : '卖出减多 EWY'}{scopeTag} · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">双腿新鲜指数价口径</div>
          <div className="exdiv-mono-sub">EWY 指数价 {preview.ewyIndexPx} · KORU 指数价 {preview.koruIndexPx}</div>
          <div className="exdiv-mono-sub">
            目标 EWY 名义 ${preview.targetEwyIndexNotionalUsd.toFixed(2)} / 当前 ${preview.currentEwyIndexNotionalUsd.toFixed(2)}
          </div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">单腿执行计划（KORU 空单保持不变）</div>
          <strong>
            {isAdd ? '买入加多' : '卖出减多'} EWY-USDT-SWAP {preview.deltaEwyQty} 股（约 ${Math.abs(preview.deltaEwyUsd).toFixed(2)}）
          </strong>
          <div className="exdiv-mono-sub">
            预计 {preview.plannedSlices} 批 · 保护限价 {preview.limitPx}（滑点 {preview.slippageBp} bp）
            {preview.cappedByGuard ? ' · 已按护栏上限截断' : ''}
          </div>
        </div>
      </div>

      {allocations.length > 0 ? (
        <div className="exdiv-table-wrap">
          <table className="data exdiv-table exdiv-okx-alloc-table" data-testid="okx-rebalance-alloc-table">
            <thead>
              <tr>
                <th>目标账户 / UID</th>
                <th>当前 EWY</th>
                <th>本轮调仓</th>
                <th>执行后股数与杠杆档</th>
                <th>预计批次</th>
                <th>跳过与封顶说明</th>
              </tr>
            </thead>
            <tbody>
              {allocations.map(row => {
                const muted = Boolean(row.skippedReason) || Number(row.deltaEwyQty) <= 0;
                const notes: string[] = [];
                if (row.skippedReason) notes.push(row.skippedReason);
                if (row.cappedByTier950) notes.push('触 950 股 40× 硬顶截断');
                if (row.cappedByGuard) notes.push('护栏上限截断');
                if (row.guardNotes.length > 0) notes.push(...row.guardNotes);
                return (
                  <tr key={row.accountId} className={muted ? 'is-row-muted' : undefined}>
                    <td className="exdiv-mono-cell">
                      <strong>{row.label}</strong>
                      <div className="muted">{row.uidMasked}</div>
                    </td>
                    <td className="exdiv-mono-cell">{row.currentEwyQty} 股</td>
                    <td className="exdiv-mono-cell">
                      <strong>{row.direction === 'add_long_ewy' ? '加多 +' : '减多 -'}{row.deltaEwyQty} 股</strong>
                    </td>
                    <td className="exdiv-mono-cell">
                      <div className="exdiv-cell-title">
                        <span>{row.projectedEwyQty} 股</span>
                        <span className={tierBadgeClass(row.projectedEwyTier)}>
                          {tierShortText(row.projectedEwyTier)}
                        </span>
                      </div>
                    </td>
                    <td className="exdiv-mono-cell">{row.plannedSlices} 批</td>
                    <td className="exdiv-mono-cell">
                      {notes.length > 0 ? (
                        <span className="exdiv-tag warn">{notes.join('；')}</span>
                      ) : (
                        <span className="exdiv-tag ok">正常串行调仓</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {preview.tierCrossBlocked ? (
        <div className="exdiv-okx-cross-tier-box is-blocked" data-testid="okx-rebalance-cross-tier-blocked">
          <strong>950 股 40× 红线硬顶拦截：以下账户补多将跨越第 2 档 40× 上限（掉入 20× 档），已按策略拦截或截断至 950 股以内</strong>
          {tierCrossAccounts.length > 0 ? (
            <div className="exdiv-mono-sub">
              受影响账户：{tierCrossAccounts.map(a => `${a.label}（${a.currentEwyQty} → ${a.projectedEwyQty} 股，红线 ${a.tierLineShares} 股）`).join('；')}
            </div>
          ) : null}
          {noExecutableDelta ? (
            <div className="exdiv-mono-sub">当前截断后无可执行的剩余股数（deltaEwyQty = 0），已禁止提交。</div>
          ) : null}
        </div>
      ) : null}

      {preview.tierCrossRequiresConfirm ? (
        <div className="exdiv-okx-cross-tier-box" data-testid="okx-rebalance-cross-tier-box">
          <strong>跨档警告：本次收盘补多将跨越 950 股（OKX EWY 第 2 档 40× 红线）跌入 20× 档，保证金占用将显著抬升</strong>
          {tierCrossAccounts.length > 0 ? (
            <div className="exdiv-mono-sub">
              受影响账户：{tierCrossAccounts.map(a => `${a.label}（${a.currentEwyQty} → ${a.projectedEwyQty} 股，红线 ${a.tierLineShares} 股）`).join('；')}
            </div>
          ) : null}
          <label className="exdiv-check-inline exdiv-danger-check">
            <input
              type="checkbox"
              data-testid="okx-rebalance-cross-tier-confirm"
              checked={confirmCrossTier}
              onChange={e => onConfirmCrossTierChange(e.target.checked)}
            />
            我已确认本次补多将使上述账户 EWY 持仓跨越 950 股 40× 红线跌入 20× 档，同意继续提交
          </label>
        </div>
      ) : null}

      {preview.guardNotes.length > 0 ? (
        <Callout tone="info">{preview.guardNotes.join('；')}</Callout>
      ) : null}
      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired || blockedNoDelta || missingCrossConfirm}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认执行调仓
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}

export function RepairPreviewBox({
  preview,
  busy,
  pollBlocked,
  onSubmit,
  onCancel,
}: {
  preview: LocalOkxRepairPreview;
  busy: boolean;
  pollBlocked: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const nowMs = useCoarseNow(1_000);
  const remainSec = Math.max(0, Math.ceil((preview.localExpiresAt - nowMs) / 1_000));
  const expired = remainSec <= 0;
  const targetAccountText = preview.accountLabel || preview.uidMasked || preview.accountId
    ? `${preview.accountLabel ?? preview.accountId ?? '目标账户'}${preview.uidMasked ? `（${preview.uidMasked}）` : ''}`
    : null;

  return (
    <div className="exdiv-preview-box" data-testid="okx-repair-preview">
      <h3>
        残腿修复预演（{preview.mode === 'hedge_fill' ? '限价补齐 hedge_fill' : '只减清理 reduce_residual'}{targetAccountText ? ` · ${targetAccountText}` : ''} · {expired ? '已过期，请重新预演' : `剩余 ${remainSec} 秒`}）
      </h3>
      {targetAccountText ? (
        <div className="exdiv-summary-strip">
          <span>目标修复账户：<strong>{targetAccountText}</strong></span>
        </div>
      ) : null}
      <div className="exdiv-leg-pair">
        <div className="exdiv-leg-card">
          <div className="muted">待执行修复单（限价 IOC）</div>
          <strong>
            {preview.side === 'buy' ? '买入' : '卖出'} {preview.instId} {preview.qty} @ 限价 {preview.limitPx}
            {preview.reduceOnly ? '（reduceOnly）' : ''}
          </strong>
          <div className="exdiv-mono-sub">滑点保护 {preview.slippageBp} bp · {preview.residualDescription}</div>
        </div>
        <div className="exdiv-leg-card">
          <div className="muted">远端实仓与指数参考</div>
          <div className="exdiv-mono-sub">远端 EWY 多仓 {preview.remoteEwyLong} 股 · 远端 KORU 空仓 {preview.remoteKoruShort} 张</div>
          <div className="exdiv-mono-sub">指数参考：EWY {preview.ewyIndexPx ?? '—'} / KORU {preview.koruIndexPx ?? '—'}</div>
        </div>
      </div>
      {preview.warnings.length > 0 ? (
        <Callout tone="warning">{preview.warnings.join('；')}</Callout>
      ) : null}
      <div className="exdiv-form-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy || pollBlocked || expired}
          onClick={onSubmit}
        >
          <CheckCircle2 size={14} aria-hidden="true" /> 确认执行残腿修复
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>
          放弃预览
        </button>
      </div>
    </div>
  );
}
