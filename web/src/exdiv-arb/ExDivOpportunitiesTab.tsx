import { ArrowLeftRight, Plus, Trash2 } from 'lucide-react';
import type { Dispatch, SetStateAction } from 'react';
import type {
  ExDivEvent, ExDivEventRowView, ExDivMode, ExDivPath, ExDivSide,
  KoruMonitorView, KoruRebalanceConfig, KoruRebalanceState,
} from '../../../src/exdiv-arb/types.ts';
import {
  type EventDraft, type ExDivSortMode, formatBp, formatCountdown, formatCutoffUtc8,
  formatFundingFlow, formatFundingNet, formatUsd, type KoruRebalanceConfigDraft,
  PATH_LABELS, PATH_SHORT_LABELS, WARNING_LABELS,
} from './exdiv-arb-form.ts';
import { TableEmpty } from '../StateViews.tsx';
import { KoruMonitorCard } from './ExDivKoruPanel.tsx';
import { dividendLabel, DividendWindow, type LocalRebalancePreview, yieldLabel } from './shared.tsx';

export interface ExDivOpportunitiesTabProps {
  defaultNotionalUsd: number;
  mode: ExDivMode;
  koruMonitor?: KoruMonitorView;
  koruRebalance?: { config: KoruRebalanceConfig; state: KoruRebalanceState };
  rebalanceConfigDraft: KoruRebalanceConfigDraft | null;
  rebalanceConfigDirty: boolean;
  showRebalanceConfig: boolean;
  onToggleRebalanceConfig: () => void;
  onChangeRebalanceConfigDraft: (updater: (prev: KoruRebalanceConfigDraft) => KoruRebalanceConfigDraft) => void;
  onReloadLatestRebalanceConfig: () => void;
  onSaveRebalanceConfig: () => void;
  rebalancePreview: LocalRebalancePreview | null;
  onPreviewRebalance: () => void;
  onSubmitRebalance: () => void;
  onCancelRebalancePreview: () => void;
  busyKey: string | null;
  filteredEvents: ExDivEventRowView[];
  pathFilter: 'ALL' | ExDivPath;
  onPathFilterChange: (next: 'ALL' | ExDivPath) => void;
  sortMode: ExDivSortMode;
  onSortModeChange: (next: ExDivSortMode) => void;
  onlyUpcoming: boolean;
  onOnlyUpcomingChange: (next: boolean) => void;
  showEventForm: boolean;
  onToggleEventForm: () => void;
  onCloseEventForm: () => void;
  eventDraft: EventDraft;
  onEventDraftChange: Dispatch<SetStateAction<EventDraft>>;
  busy: boolean;
  pollBlocked: boolean;
  onSaveEvent: () => void;
  onSelectEventForDesk: (eventId: string) => void;
  onEditEvent: (evt: ExDivEvent) => void;
  onDeleteEvent: (evt: ExDivEvent) => void;
  active?: boolean;
}

export function ExDivOpportunitiesTab({
  defaultNotionalUsd, mode, koruMonitor, koruRebalance,
  rebalanceConfigDraft, rebalanceConfigDirty, showRebalanceConfig, onToggleRebalanceConfig,
  onChangeRebalanceConfigDraft, onReloadLatestRebalanceConfig, onSaveRebalanceConfig,
  rebalancePreview, onPreviewRebalance, onSubmitRebalance, onCancelRebalancePreview, busyKey,
  filteredEvents,
  pathFilter, onPathFilterChange, sortMode, onSortModeChange, onlyUpcoming, onOnlyUpcomingChange,
  showEventForm, onToggleEventForm, onCloseEventForm, eventDraft, onEventDraftChange,
  busy, pollBlocked, onSaveEvent, onSelectEventForDesk, onEditEvent, onDeleteEvent, active = true,
}: ExDivOpportunitiesTabProps) {
  const patchEvent = (patch: Partial<EventDraft>) => onEventDraftChange(d => ({
    ...d, ...('exDate' in patch || 'leg1Symbol' in patch || 'leg2Symbol' in patch
      ? { confirmed: false, bybitExempt: false, gateS: '', gateT: '' } :
      'leg1DividendUsd' in patch || 'leg2DividendUsd' in patch || 'gateS' in patch || 'gateT' in patch ? { confirmed: false } : {}), ...patch,
  }));

  return (
    <div className="exdiv-stack">
      {koruMonitor ? (
        <KoruMonitorCard
          monitor={koruMonitor}
          mode={mode}
          koruRebalance={koruRebalance}
          configDraft={rebalanceConfigDraft}
          configDirty={rebalanceConfigDirty}
          showConfig={showRebalanceConfig}
          onToggleConfig={onToggleRebalanceConfig}
          onChangeConfigDraft={onChangeRebalanceConfigDraft}
          onReloadLatestConfig={onReloadLatestRebalanceConfig}
          onSaveConfig={onSaveRebalanceConfig}
          rebalancePreview={rebalancePreview}
          onPreviewRebalance={onPreviewRebalance}
          onSubmitRebalance={onSubmitRebalance}
          onCancelRebalancePreview={onCancelRebalancePreview}
          busyKey={busyKey}
          pollBlocked={pollBlocked}
          active={active}
        />
      ) : null}
      <section className="panel">
        <div className="panel-heading">
          <h2><ArrowLeftRight size={15} aria-hidden="true" /> 除息日历与模拟测算（参考 Leg 1 ${defaultNotionalUsd}）</h2>
          <div className="exdiv-toolbar">
            <div className="exdiv-filter-group" role="group" aria-label="按路径筛选">
              {(['ALL', 'B', 'C', 'A'] as const).map(p => (
                <button
                  key={p}
                  type="button"
                  className={`exdiv-chip${pathFilter === p ? ' active' : ''}`}
                  onClick={() => onPathFilterChange(p)}
                >
                  {p === 'ALL' ? '全部路径' : PATH_SHORT_LABELS[p]}
                </button>
              ))}
            </div>
            <div className="exdiv-filter-group" role="group" aria-label="排序方式">
              {([['yield', '按净收益'], ['time', '按时间临近']] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`exdiv-chip${sortMode === mode ? ' active' : ''}`}
                  aria-pressed={sortMode === mode}
                  onClick={() => onSortModeChange(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="exdiv-check-inline">
              <input type="checkbox" checked={onlyUpcoming} onChange={e => onOnlyUpcomingChange(e.target.checked)} />
              仅看未来 / 近期
            </label>
            <button
              type="button"
              className="button primary"
              onClick={onToggleEventForm}
            >
              <Plus size={14} aria-hidden="true" /> {showEventForm ? '收起表单' : '新增除息事件'}
            </button>
          </div>
        </div>

        {showEventForm ? (
          <div className="exdiv-form-box">
            <h3>{eventDraft.id ? '编辑除息事件' : '录入新的除息事件'}</h3>
            <div className="exdiv-grid">
              <label className="exdiv-field">
                <span>套利路径</span>
                <select
                  value={eventDraft.path}
                  onChange={e => {
                    const nextPath = e.target.value as ExDivPath;
                    onEventDraftChange(d => ({
                      ...d,
                      path: nextPath, confirmed: false, bybitExempt: false, gateS: '', gateT: '',
                      binanceDividendUsd: '',
                      leg1DividendUsd: '',
                      leg2DividendUsd: '0',
                      hedgeRatio: nextPath === 'A' ? '2' : '1',
                      leg2OpenSide: nextPath === 'B' ? 'short' : 'long',
                      leg1Symbol: nextPath === 'C' && !d.leg1Symbol.startsWith('xyz:') ? 'xyz:' : d.leg1Symbol,
                    }));
                  }}
                >
                  <option value="B">{PATH_LABELS.B}</option>
                  <option value="C">{PATH_LABELS.C}</option>
                  <option value="A">{PATH_LABELS.A}</option>
                </select>
              </label>
              <label className="exdiv-field">
                <span>事件名称</span>
                <input value={eventDraft.name} onChange={e => patchEvent({ name: e.target.value })} placeholder="如 SOXS + SOXL 季度分红" />
              </label>
              <label className="exdiv-field">
                <span>除息日（美东 YYYY-MM-DD）</span>
                <input value={eventDraft.exDate} onChange={e => patchEvent({ exDate: e.target.value, binanceDividendUsd: '' })} placeholder="2026-12-29" />
              </label>
              <label className="exdiv-field">
                <span>发行方 / 公告来源</span>
                <input value={eventDraft.issuer} onChange={e => patchEvent({ issuer: e.target.value })} placeholder="Direxion / Sprott / iShares" />
              </label>
              <label className="exdiv-field">
                <span>Leg 1 做空合约（{eventDraft.path === 'C' ? 'HL xyz:SYM' : 'Binance SYMUSDT'}）</span>
                <input value={eventDraft.leg1Symbol} onChange={e => patchEvent({ leg1Symbol: e.target.value, binanceDividendUsd: '' })} placeholder={eventDraft.path === 'C' ? 'xyz:URNM' : 'SOXSUSDT'} />
              </label>
              <label className="exdiv-field">
                <span>{eventDraft.path === 'C' ? '参考金额或估算下限（USD/股）' : 'Leg 1 预计每股分红（USD）'}</span>
                <input value={eventDraft.leg1DividendUsd} onChange={e => patchEvent({ leg1DividendUsd: e.target.value })} placeholder="0.085" />
              </label>
              {eventDraft.path === 'B' && [eventDraft.leg1Symbol, eventDraft.leg2Symbol].sort().join().toUpperCase() === 'SQQQUSDT,TQQQUSDT' ? <>
                <label className="exdiv-field"><span>Gate SQQQ 净入账（USD/股）</span>
                  <input inputMode="decimal" placeholder="待核留空" value={eventDraft.gateS ?? ''} onChange={e => patchEvent({ gateS: e.target.value })} /></label>
                <label className="exdiv-field"><span>Gate TQQQ 净入账（USD/股）</span>
                  <input inputMode="decimal" placeholder="待核留空" value={eventDraft.gateT ?? ''} onChange={e => patchEvent({ gateT: e.target.value })} /></label>
                <label className="exdiv-check-inline"><input type="checkbox" checked={!!eventDraft.bybitExempt}
                  onChange={e => patchEvent({ bybitExempt: e.target.checked })} />已核实本期 Bybit 两只合约均豁免</label>
              </> : null}
              {eventDraft.path !== 'C' ? <label className="exdiv-check-inline"><input type="checkbox" checked={!!eventDraft.confirmed}
                onChange={e => patchEvent({ confirmed: e.target.checked })} />已核实本期派息金额与所选市场结算条款</label> : null}
              {eventDraft.path === 'C' ? (
                <label className="exdiv-field">
                  <span>币安公告金额（USD/股）</span>
                  <input value={eventDraft.binanceDividendUsd} inputMode="decimal" onChange={e => patchEvent({ binanceDividendUsd: e.target.value })} placeholder="待核留空，公告为零填 0" />
                  <span className="muted">仅录入币安该期公告，留空或为零时只观察。</span>
                </label>
              ) : null}
              <label className="exdiv-field">
                <span>Leg 2 {eventDraft.path === 'B' ? '做空' : eventDraft.path === 'C' ? '做多' : (eventDraft.leg2OpenSide === 'short' ? '做空' : '做多')}合约（Binance）</span>
                <input value={eventDraft.leg2Symbol} onChange={e => patchEvent({ leg2Symbol: e.target.value, binanceDividendUsd: '' })} placeholder={eventDraft.path === 'C' ? 'URNMUSDT' : 'SOXLUSDT'} />
              </label>
              {eventDraft.path === 'A' ? (
                <label className="exdiv-field">
                  <span>路径 A 底层对冲方向</span>
                  <select
                    value={eventDraft.leg2OpenSide}
                    onChange={e => patchEvent({ leg2OpenSide: e.target.value as ExDivSide })}
                  >
                    <option value="long">做多底层（正向杠杆 ETF 对冲）</option>
                    <option value="short">做空底层（反向杠杆 ETF 如 TZA/SOXS 对冲）</option>
                  </select>
                </label>
              ) : null}
              <label className="exdiv-field">
                <span>Leg 2 名义比例（k / r）</span>
                <input value={eventDraft.hedgeRatio} onChange={e => patchEvent({ hedgeRatio: e.target.value })} placeholder="1" />
              </label>
              {eventDraft.path === 'B' ? (
                <label className="exdiv-field">
                  <span>Leg 2 预计每股分红（USD，可选）</span>
                  <input value={eventDraft.leg2DividendUsd} onChange={e => patchEvent({ leg2DividendUsd: e.target.value })} placeholder="0" />
                </label>
              ) : null}
              <label className="exdiv-field exdiv-span-2">
                <span>公告备注</span>
                <input value={eventDraft.notes} onChange={e => patchEvent({ notes: e.target.value })} placeholder="记录发行方公告日期、流动性及风控注意点" />
              </label>
              <label className="exdiv-check-inline">
                <input type="checkbox" checked={eventDraft.enabled} onChange={e => patchEvent({ enabled: e.target.checked })} />
                启用行情监控
              </label>
            </div>
            <div className="exdiv-form-actions">
              <button type="button" className="button primary" disabled={busy || pollBlocked} onClick={onSaveEvent}>
                保存事件
              </button>
              <button type="button" className="button secondary" onClick={onCloseEventForm}>
                取消
              </button>
            </div>
          </div>
        ) : null}

        {filteredEvents.some(row => row.pricing.binanceWindow) ? (
          <p className="exdiv-dividend-note muted">路径 C 待核时仅展示估算情景。币安通常提前 4–12 小时公告，核对后在「编辑」中录入。普通资金费按当前每期费率推算，切价时另结特殊分红。</p>
        ) : null}
        <div className="exdiv-table-wrap">
          {filteredEvents.length === 0 ? (
            <TableEmpty>当前筛选条件下没有除息事件。</TableEmpty>
          ) : (
            <table className="data exdiv-table exdiv-opportunities">
              <thead>
                <tr>
                  <th>路径与标的</th>
                  <th>除息日 / 夜盘切价</th>
                  <th>实时盘口与资金费</th>
                  <th>毛除息 / 成本拆解</th>
                  <th>预计净收益</th>
                  <th>状态与操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredEvents.map(row => {
                  const { event, quote, pricing, autoRule } = row;
                  const positive = pricing.netYieldLeg1Bp > 0;
                  const fresh = !pricing.warnings.includes('quote_missing') && !pricing.warnings.includes('quote_stale');
                  const unverified = event.exemptionStatus === 'unverified';
                  const settleHint = event.path === 'C'
                    ? `HL ${pricing.hlFundingSettlements}期/BN ${pricing.binanceFundingSettlements}期`
                    : `${pricing.binanceFundingSettlements}期`;
                  return (
                    <tr key={event.id} className={!event.enabled ? 'exdiv-row-muted' : undefined}>
                      <td>
                        <div className="exdiv-cell-title">
                          <span className={`exdiv-path-tag path-${event.path.toLowerCase()}`}>路径 {event.path}</span>
                          {event.path === 'C' && event.binanceDividendUsd === undefined ? <span className="exdiv-tag warn">币安待核</span> : null}
                          <strong>{event.name}</strong>
                        </div>
                        <div className="exdiv-mono-sub">
                          空 {event.leg1.symbol} / {event.leg2.openSide === 'short' ? '空' : '多'} {event.leg2.symbol}（1:{event.leg2.notionalRatio}）
                        </div>
                        <div className="exdiv-mono-sub">{dividendLabel(event)}</div>
                        <div className="exdiv-tags">
                          {event.path === 'C' && event.exemptionStatus === 'verified' ? <span className="exdiv-tag warn">币安不付特殊分红</span> : null}
                          {event.path !== 'C' && event.exemptionStatus === 'verified' ? <span className="exdiv-tag ok">豁免已核实</span> : null}
                          {unverified ? <span className="exdiv-tag warn">豁免未核实</span> : null}
                          {pricing.warnings.filter(w => w !== 'exemption_unverified').map(w => (
                            <span key={w} className="exdiv-tag warn">{WARNING_LABELS[w]}</span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <div className="exdiv-mono-strong">{event.exDate}</div>
                        <div className="muted">{formatCutoffUtc8(event.cutoffUtcMs)}</div>
                        <DividendWindow row={row} />
                        <div className={pricing.msToCutoff < 0 ? 'muted' : 'exdiv-countdown'}>{formatCountdown(pricing.msToCutoff)}</div>
                      </td>
                      <td className="exdiv-mono-cell">
                        {fresh && quote?.leg1 && quote?.leg2 ? (
                          <>
                            <div>L1: {quote.leg1.mid.toFixed(4)} · {formatFundingFlow(event.leg1.openSide, quote.leg1.fundingRate, quote.leg1.fundingIntervalHours)}</div>
                            <div>L2: {quote.leg2.mid.toFixed(4)} · {formatFundingFlow(event.leg2.openSide, quote.leg2.fundingRate, quote.leg2.fundingIntervalHours)}</div>
                          </>
                        ) : (
                          <span className="muted">{quote?.error ?? (pricing.warnings.includes('quote_stale') ? '行情过期' : '等待刷新')}</span>
                        )}
                      </td>
                      <td className="exdiv-mono-cell">
                        {fresh && !pricing.warnings.includes('funding_interval_unknown') ? <>
                          <div>毛除息 {formatBp(pricing.grossDividendLeg1Bp)}</div>
                          <div className="muted">
                            基差 {pricing.entryBasisBp.toFixed(1)} · 费 {pricing.feeCostLeg1Bp.toFixed(1)} · 滑 {pricing.slippageCostLeg1Bp.toFixed(1)} · {formatFundingNet(pricing.fundingCostLeg1Bp)} bp（计划窗口 {settleHint}）
                          </div>
                          {pricing.breakEvenDividendUsd !== undefined ? <div>保本需 ${pricing.breakEvenDividendUsd.toFixed(4)}/股</div> : null}
                        </> : '—'}
                      </td>
                      <td className="exdiv-mono-cell">
                        <div className={!pricing.executable ? 'muted' : positive ? (unverified ? 'exdiv-yield-warn' : 'exdiv-yield-pos') : 'exdiv-yield-neg'}>
                          {yieldLabel(row)}
                        </div>
                        {pricing.executable ? (
                          <div className="muted">合计名义 {formatBp(pricing.netYieldTotalBp)} · {formatUsd(pricing.expectedPnlUsd)}</div>
                        ) : (
                          <div className="exdiv-unverified-note">{pricing.blockReasons.join(' · ')}</div>
                        )}
                        {unverified ? (
                          <div className="exdiv-unverified-note">假设豁免理论值（未核实，若扣分红则无除息收益）</div>
                        ) : null}
                      </td>
                      <td>
                        <div className="exdiv-row-actions">
                          <a
                            href="#/exdiv-arb/desk"
                            className="button primary exdiv-btn-sm"
                            onClick={() => onSelectEventForDesk(event.id)}
                          >
                            去预览/规则
                          </a>
                          <button type="button" className="button secondary exdiv-btn-sm" onClick={() => onEditEvent(event)}>编辑</button>
                          <button
                            type="button"
                            className="button secondary exdiv-btn-sm"
                            disabled={busy || pollBlocked}
                            aria-label={`删除 ${event.name}`}
                            onClick={() => onDeleteEvent(event)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                        {autoRule ? (
                          <div className="muted">自动规则：{row.autoEntryNeedsReview ? '待复核，仅退出' : autoRule.enabled ? `已启用（${autoRule.mode}）` : '已保存未启用'}</div>
                        ) : null}
                        {row.openPositionCount > 0 ? (
                          <div className="exdiv-open-note">在持 {row.openPositionCount} 笔（${row.openNotionalLeg1Usd}）</div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
