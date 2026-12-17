// 区域三卡片 d)：DefiLlama 估值（TVL / FDV）与真外部抛压 / 假内部解锁日历管理。
import { Trash2 } from 'lucide-react';
import type { FormEvent } from 'react';
import { UNLOCK_CATEGORIES, type UnlockCategory } from '../../../src/token-regime/contracts.ts';
import type { TokenRegimeDetailView } from '../../../src/token-regime/types.ts';
import { TableEmpty } from '../StateViews.tsx';
import {
  fmtCompactCoins,
  fmtCompactUsd,
  fmtDateTime,
  UNLOCK_CATEGORY_LABELS,
  type UnlockEventDraft,
} from '../token-regime-form.ts';
import type { NoticeState } from './shared.ts';

interface Props {
  detail: TokenRegimeDetailView;
  storageAvailable: boolean;
  unlockDraft: UnlockEventDraft;
  onChangeUnlockDraft: (next: UnlockEventDraft) => void;
  unlockSaving: boolean;
  deletingUnlockId: string | null;
  unlockNotice: NoticeState;
  onSaveUnlock: (event: FormEvent) => void;
  onDeleteUnlock: (id: string) => void;
}

export function TokenRegimeValuationCard({
  detail,
  storageAvailable,
  unlockDraft,
  onChangeUnlockDraft,
  unlockSaving,
  deletingUnlockId,
  unlockNotice,
  onSaveUnlock,
  onDeleteUnlock,
}: Props) {
  return (
    <div className="panel token-regime-panel">
      <div className="section-head">
        <h3>d) 估值（DefiLlama）与真/假解锁台账</h3>
        <span className="token-regime-meta">
          {detail.valuation.latest
            ? `${detail.valuation.latest.source} · 估值采样于 ${fmtDateTime(detail.valuation.latest.sampledAt)}`
            : detail.token.llamaSlug ? '等待采样' : '不适用 TVL'}
        </span>
      </div>
      <dl className="token-regime-kv-grid">
        <div>
          <dt>TVL / FDV 比值</dt>
          <dd className="mono">
            {detail.token.tvlFdvRatio !== null
              ? `${(detail.token.tvlFdvRatio * 100).toFixed(1)}%`
              : detail.token.llamaSlug ? '—' : '不适用 TVL'}
          </dd>
        </div>
        <div>
          <dt>TVL / FDV 规模</dt>
          <dd className="mono">{fmtCompactUsd(detail.token.tvlUsd)} / {fmtCompactUsd(detail.token.fdvUsd)}</dd>
        </div>
        <div>
          <dt>未来 7d 真外部抛压</dt>
          <dd className="mono token-regime-neg">
            {fmtCompactCoins(detail.valuation.realUnlock7dTokens)} 枚
            {detail.valuation.realUnlock7dPct !== null ? ` (${detail.valuation.realUnlock7dPct.toFixed(2)}%)` : ''}
          </dd>
        </div>
        <div>
          <dt>未来 7d 假内部解锁（不计抛压）</dt>
          <dd className="mono">{fmtCompactCoins(detail.valuation.nominalUnlock7dTokens)} 枚</dd>
        </div>
      </dl>

      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>解锁时间</th>
              <th>抛压性质</th>
              <th>类别 / 数量</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {detail.valuation.unlocks.length === 0 ? (
              <tr><td colSpan={4}><TableEmpty>尚未登记解锁日历事件</TableEmpty></td></tr>
            ) : (
              detail.valuation.unlocks.map(u => (
                <tr key={u.id}>
                  <td className="mono">{fmtDateTime(u.unlockAt)}</td>
                  <td>
                    <span className={`token-regime-badge ${u.pressureClass === 'external_real' ? 'danger' : 'muted'}`}>
                      {u.pressureClass === 'external_real' ? '真外部抛压' : '假内部解锁'}
                    </span>
                  </td>
                  <td>
                    <strong>{UNLOCK_CATEGORY_LABELS[u.category]}</strong>
                    <small className="token-regime-cell-sub">
                      {fmtCompactCoins(u.amountTokens)} 枚{u.pctCirculating !== null ? ` (${u.pctCirculating.toFixed(2)}%)` : ''}{u.note ? ` · ${u.note}` : ''}
                    </small>
                  </td>
                  <td>
                    <button
                      type="button"
                      className="button ghost"
                      aria-label="删除解锁事件"
                      disabled={deletingUnlockId !== null || !storageAvailable}
                      onClick={() => onDeleteUnlock(u.id)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <form className="token-regime-mini-form" onSubmit={onSaveUnlock}>
        <strong>登记解锁事件（自动区分真外部抛压 / 假内部解锁）</strong>
        {unlockNotice ? <p className={`panel-note ${unlockNotice.tone === 'error' ? 'err' : ''}`} role="status">{unlockNotice.text}</p> : null}
        <div className="token-regime-form-grid">
          <label className="token-regime-field">
            <span>解锁日期时间</span>
            <input
              type="datetime-local"
              required
              value={unlockDraft.unlockDate}
              onChange={e => onChangeUnlockDraft({ ...unlockDraft, unlockDate: e.target.value })}
            />
          </label>
          <label className="token-regime-field">
            <span>类别</span>
            <select value={unlockDraft.category} onChange={e => onChangeUnlockDraft({ ...unlockDraft, category: e.target.value as UnlockCategory })}>
              {UNLOCK_CATEGORIES.map(c => (
                <option key={c} value={c}>
                  {UNLOCK_CATEGORY_LABELS[c]}（{c === 'airdrop' || c === 'vc_investor' || c === 'public_sale' || c === 'mining_incentive' ? '真外部抛压' : '假内部解锁'}）
                </option>
              ))}
            </select>
          </label>
          <label className="token-regime-field">
            <span>数量（枚）</span>
            <input
              type="text"
              inputMode="decimal"
              required
              value={unlockDraft.amountTokens}
              placeholder="5000000"
              onChange={e => onChangeUnlockDraft({ ...unlockDraft, amountTokens: e.target.value })}
            />
          </label>
          <label className="token-regime-field">
            <span>占流通比例 %（选填）</span>
            <input
              type="text"
              inputMode="decimal"
              value={unlockDraft.pctCirculating}
              placeholder="2.5"
              onChange={e => onChangeUnlockDraft({ ...unlockDraft, pctCirculating: e.target.value })}
            />
          </label>
          <label className="token-regime-field">
            <span>接收/监控地址（选填）</span>
            <input
              type="text"
              value={unlockDraft.recipientAddress}
              placeholder="0x..."
              onChange={e => onChangeUnlockDraft({ ...unlockDraft, recipientAddress: e.target.value })}
            />
          </label>
          <label className="token-regime-field">
            <span>备注（选填）</span>
            <input
              type="text"
              value={unlockDraft.note}
              placeholder="空投第 2 期兑付"
              onChange={e => onChangeUnlockDraft({ ...unlockDraft, note: e.target.value })}
            />
          </label>
        </div>
        <div className="token-regime-form-actions">
          <button type="submit" className="button primary" disabled={unlockSaving || !storageAvailable}>
            {unlockSaving ? '保存中…' : '登记解锁事件'}
          </button>
        </div>
      </form>
    </div>
  );
}
