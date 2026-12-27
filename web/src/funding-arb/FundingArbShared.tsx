import {
  FUNDING_ARB_BASIS_LABEL as BASIS_LABEL,
  FUNDING_ARB_VENUES,
  type FundingArbOpportunityRow,
  type FundingArbStateQuery,
  type FundingArbVenueId,
} from '../../../src/funding-arb/types.ts';
import { ApiError } from '../api.ts';
import { Callout } from '../StateViews.tsx';
import {
  isSyntheticSpotVenue,
  stabilityGradeLabel,
  type WatchlistFormDraft,
} from './funding-arb-form.ts';

const AUTH_OR_DISABLED_STATUSES = new Set([401, 403, 404, 423]);
export const isClearableReadError = (error: Error | null): boolean =>
  error instanceof ApiError && AUTH_OR_DISABLED_STATUSES.has(error.status);

export interface PendingLegs {
  assetKey: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  query: FundingArbStateQuery;
}

export function historySourceLabel(row: FundingArbOpportunityRow): string {
  if (row.historySource === 'settled') return '已结算';
  if (row.historySource === 'sampled') {
    return row.settledStatus === 'pending' ? '改用本地采样（结算回补中）' : '改用本地采样';
  }
  switch (row.settledStatus) {
    case 'pending': return '回补中';
    case 'unsupported': return '暂不支持结算';
    case 'error': return '读取失败';
    case 'stale': return '历史已过期';
    case 'unavailable': return '暂不可用';
    default: return '历史不足';
  }
}

export function stabilitySourceText(row: FundingArbOpportunityRow): string {
  if (!row.stability?.sufficient) return '';
  if (row.stability.source === 'settled') {
    const step = row.stability.stepHours;
    return step != null ? `已结算 ${step}h` : '已结算';
  }
  return '本地 15 分钟采样';
}

export function stabilityCountText(row: FundingArbOpportunityRow): string {
  if (!row.stability) return '';
  if (row.stability.source === 'settled') {
    const step = row.stability.stepHours;
    return step != null ? `已结算 ${step}h · ${row.stability.samples} 期` : `已结算 · ${row.stability.samples} 期`;
  }
  return `本地 ${row.stability.samples} 桶`;
}

export function paybackLabel({ cost }: FundingArbOpportunityRow): string {
  if (cost.paybackBasisUsed === null) return '回本依据不足';
  if (cost.paybackBasis === 'hist' && cost.paybackBasisUsed === 'current') return '回退实时费差';
  return `按${BASIS_LABEL[cost.paybackBasisUsed]}`;
}

export function stabilityLabel(row: FundingArbOpportunityRow): string {
  return row.stability ? stabilityGradeLabel(row.stability.grade) : '样本不足';
}

export function WatchlistEditor({
  draft,
  saving,
  error,
  onChange,
  onSave,
  onCancel,
}: {
  draft: WatchlistFormDraft;
  saving: boolean;
  error: string | null;
  onChange: (next: WatchlistFormDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="funding-arb-form-panel" aria-label="编辑自选套利对">
      <div className="funding-arb-watch-top">
        <strong>
          {draft.id ? `编辑自选：${draft.symbol}` : `添加自选：${draft.symbol || draft.assetKey}`}
        </strong>
        <button type="button" className="funding-arb-mini-btn" onClick={onCancel}>关闭</button>
      </div>
      {error ? <Callout tone="error">{error}</Callout> : null}
      <div className="funding-arb-form-grid">
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-asset">标的键</label>
          <input
            id="fa-wl-asset"
            type="text"
            className="funding-arb-input mono"
            value={draft.assetKey}
            disabled={Boolean(draft.id)}
            placeholder="crypto:CAP 或 equity:AAPL"
            onChange={e => onChange({ ...draft, assetKey: e.target.value, symbol: e.target.value.split(':')[1] ?? draft.symbol })}
          />
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-long">做多场所（付/收低费率）</label>
          <select
            id="fa-wl-long"
            className="funding-arb-select"
            value={draft.longVenue}
            onChange={e => onChange({ ...draft, longVenue: e.target.value as FundingArbVenueId })}
          >
            {FUNDING_ARB_VENUES.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-short">做空场所（收高费率）</label>
          <select
            id="fa-wl-short"
            className="funding-arb-select"
            value={draft.shortVenue}
            onChange={e => onChange({ ...draft, shortVenue: e.target.value as FundingArbVenueId })}
          >
            {FUNDING_ARB_VENUES.filter(v => !isSyntheticSpotVenue(v.id)).map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-mingap">自定义费差收窄阈值 (%)</label>
          <input
            id="fa-wl-mingap"
            type="number"
            step="1"
            className="funding-arb-input"
            value={draft.minGapAnnPct}
            placeholder="留空沿用全局"
            onChange={e => onChange({ ...draft, minGapAnnPct: e.target.value })}
          />
          <small>净年化低于此值触发收窄告警</small>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-open">开仓盘口价差目标 (bp)</label>
          <input
            id="fa-wl-open"
            type="number"
            step="1"
            className="funding-arb-input"
            value={draft.openSpreadTargetBps}
            placeholder="例如 15"
            onChange={e => onChange({ ...draft, openSpreadTargetBps: e.target.value })}
          />
          <small>盘口开仓价差 ≥ 此值时提醒</small>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-close">平仓盘口价差目标 (bp)</label>
          <input
            id="fa-wl-close"
            type="number"
            step="1"
            className="funding-arb-input"
            value={draft.closeSpreadTargetBps}
            placeholder="例如 -5"
            onChange={e => onChange({ ...draft, closeSpreadTargetBps: e.target.value })}
          />
          <small>盘口平仓价差 ≥ 此值时提醒</small>
        </div>
        <div className="funding-arb-form-item">
          <label htmlFor="fa-wl-note">备注（最多 160 字）</label>
          <input
            id="fa-wl-note"
            type="text"
            className="funding-arb-input"
            value={draft.note}
            maxLength={160}
            placeholder="例如 CAP 核心套利仓位"
            onChange={e => onChange({ ...draft, note: e.target.value })}
          />
        </div>
        <div className="funding-arb-form-item">
          <label>飞书告警开关</label>
          <label className="funding-arb-check-label">
            <input
              type="checkbox"
              checked={draft.alertEnabled}
              onChange={e => onChange({ ...draft, alertEnabled: e.target.checked })}
            />
            启用本条自选的收窄 / 反转 / 更优腿 / 盘口告警
          </label>
        </div>
      </div>
      <div className="funding-arb-actions">
        <button type="button" className="button primary" disabled={saving} onClick={onSave}>
          {saving ? '保存中…' : '保存自选'}
        </button>
        <button type="button" className="button secondary" disabled={saving} onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}
