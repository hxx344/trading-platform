// 除息套利前端工作区（#/exdiv-arb，docs/exdiv-arb.md）。
// 覆盖路径 A/B/C 机会榜与日历、双腿预览与手动/自动执行、持仓与异常核对、账户与风控设置。
// 严格零内联样式与脚本（满足 CSP），编号写请求经 submitDomainTrade / writeTradeRequest 发送。
import './exdiv-arb.css';
import { useEffect, useState } from 'react';
import { CrossDesk } from './CrossDesk.tsx';
import { CalendarClock, RefreshCw, ShieldAlert } from 'lucide-react';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';
import { EXDIV_TABS, type ExDivTab } from './exdiv-arb-form.ts';
import { ExDivDeskTab } from './ExDivDeskTab.tsx';
import { ExDivBitgetKoruTab } from './ExDivBitgetKoruTab.tsx';
import { ExDivOpportunitiesTab } from './ExDivOpportunitiesTab.tsx';
import { ExDivPositionsTab } from './ExDivPositionsTab.tsx';
import { ExDivSettingsTab } from './ExDivSettingsTab.tsx';
import { modeLabel } from './shared.tsx';
import { useExDivArb } from './use-exdiv-arb.ts';
import { Callout, StatePanel } from '../StateViews.tsx';

type LegacyExDivTab = Exclude<ExDivTab, 'bitget-koru'>;

function ExDivLegacyWorkspace({
  vm,
  tab,
  active,
}: {
  vm: ReturnType<typeof useExDivArb>;
  tab: LegacyExDivTab;
  active: boolean;
}) {
  const { state, error, refresh, pollBlocked, banner, busyKey, busy } = vm;
  if (!state) return null;

  return (
    <div className="exdiv-stack" hidden={!active} data-testid="exdiv-legacy-workspace">
      {active ? <DomainTradeRecovery domain="exdiv-arb" onAcknowledged={() => void refresh()} /> : null}
      {pollBlocked ? (
        <Callout tone="error">
          状态轮询异常，当前页面数据可能已过期（已暂停写入操作）：{error?.message ?? '服务连接中断'}{' '}
          <button type="button" className="button secondary exdiv-btn-sm" onClick={() => void refresh()}>重试连接</button>
        </Callout>
      ) : null}
      {banner ? <Callout tone={banner.tone}>{banner.text}</Callout> : null}
      {state.lastRefreshError ? <Callout tone="warning">最近行情抓取部分异常：{state.lastRefreshError}</Callout> : null}

      {active && state.crossSession ? <DomainTradeRecovery domain="crossex" sessionScope={state.crossSession} onAcknowledged={() => void refresh()} /> : null}
      {state.cross && tab !== 'settings' ? <CrossDesk vm={vm} tab={tab} active={active} /> : null}
      {/* === Tab 1: 机会榜与日历 === */}
      {tab === 'opportunities' ? (
        <ExDivOpportunitiesTab
          active={active}
          defaultNotionalUsd={state.settings.defaultNotionalUsd}
          mode={state.settings.mode}
          koruMonitor={state.koruMonitor}
          koruRebalance={undefined}
          rebalanceConfigDraft={vm.rebalanceConfigDraft}
          rebalanceConfigDirty={vm.rebalanceConfigDirty}
          showRebalanceConfig={vm.showRebalanceConfig}
          onToggleRebalanceConfig={() => vm.setShowRebalanceConfig(v => !v)}
          onChangeRebalanceConfigDraft={vm.changeRebalanceConfigDraft}
          onReloadLatestRebalanceConfig={vm.reloadLatestRebalanceConfig}
          onSaveRebalanceConfig={() => void vm.onSaveKoruRebalanceConfig()}
          rebalancePreview={vm.rebalancePreview}
          onPreviewRebalance={() => void vm.onPreviewRebalance()}
          onSubmitRebalance={() => void vm.onSubmitRebalance()}
          onCancelRebalancePreview={vm.cancelRebalancePreview}
          busyKey={busyKey}
          filteredEvents={vm.filteredEvents}
          pathFilter={vm.pathFilter}
          onPathFilterChange={vm.setPathFilter}
          sortMode={vm.sortMode}
          onSortModeChange={vm.setSortMode}
          onlyUpcoming={vm.onlyUpcoming}
          onOnlyUpcomingChange={vm.setOnlyUpcoming}
          showEventForm={vm.showEventForm}
          onToggleEventForm={vm.onToggleEventForm}
          onCloseEventForm={() => vm.setShowEventForm(false)}
          eventDraft={vm.eventDraft}
          onEventDraftChange={vm.setEventDraft}
          busy={busy}
          pollBlocked={pollBlocked}
          onSaveEvent={() => void vm.onSaveEvent()}
          onSelectEventForDesk={vm.setSelectedEventId}
          onEditEvent={vm.onEditEvent}
          onDeleteEvent={evt => void vm.onDeleteEvent(evt)}
        />
      ) : null}

      {/* === Tab 2: 双腿预览与自动规则 === */}
      {tab === 'desk' ? (
        <ExDivDeskTab
          active={active}
          events={state.events}
          selectedEventId={vm.selectedEventId}
          onSelectedEventIdChange={vm.setSelectedEventId}
          selectedRow={vm.selectedRow}
          openNotional={vm.openNotional}
          onOpenNotionalChange={vm.setOpenNotional}
          openMode={vm.openMode}
          onOpenModeChange={vm.setOpenMode}
          openBlocked={vm.openBlocked}
          openPreview={vm.openPreview}
          confirmUnverified={vm.confirmUnverified}
          onConfirmUnverifiedChange={vm.setConfirmUnverified}
          onPreviewOpen={() => void vm.onPreviewOpen()}
          onSubmitOpen={() => void vm.onSubmitOpen()}
          onCancelOpenPreview={() => vm.setOpenPreview(null)}
          ruleDraft={vm.ruleDraft}
          onUpdateRuleDraft={vm.updateRuleDraft}
          ruleDirty={vm.ruleDirty}
          ruleTermsChanged={vm.ruleTermsChanged}
          onSaveAutoRule={() => void vm.onSaveAutoRule()}
          onDeleteAutoRule={() => void vm.onDeleteAutoRule()}
          busy={busy}
          pollBlocked={pollBlocked}
        />
      ) : null}

      {/* === Tab 3: 持仓、任务与异常核对 === */}
      {tab === 'positions' ? (
        <ExDivPositionsTab
          active={active}
          positions={state.positions}
          recentJobs={state.recentJobs}
          closePreview={vm.closePreview}
          busy={busy}
          pollBlocked={pollBlocked}
          onPreviewClose={pos => void vm.onPreviewClose(pos)}
          onSubmitClose={() => void vm.onSubmitClose()}
          onCancelClosePreview={() => vm.setClosePreview(null)}
          onReconcile={pos => void vm.onReconcile(pos)}
          onSyncRemote={pos => void vm.onSyncRemote(pos)}
          onDismiss={pos => void vm.onDismiss(pos)}
        />
      ) : null}

      {/* === Tab 4: 账户与风控设置 === */}
      {tab === 'settings' && vm.settingsDraft ? (
        <ExDivSettingsTab
          serverSettings={state.settings}
          accounts={state.accounts}
          settingsDraft={vm.settingsDraft}
          onUpdateSettingsDraft={vm.updateSettingsDraft}
          onReloadLatestSettings={vm.reloadLatestSettings}
          settingsDirty={vm.settingsDirty}
          bnApiKey={vm.bnApiKey}
          onBnApiKeyChange={vm.setBnApiKey}
          bnApiSecret={vm.bnApiSecret}
          onBnApiSecretChange={vm.setBnApiSecret}
          bnAccountMode={vm.bnAccountMode}
          onBnAccountModeChange={vm.setBnAccountMode}
          hlAddress={vm.hlAddress}
          onHlAddressChange={vm.setHlAddress}
          hlMaster={vm.hlMaster}
          onHlMasterChange={vm.setHlMaster}
          hlPrivateKey={vm.hlPrivateKey}
          onHlPrivateKeyChange={vm.setHlPrivateKey}
          busy={busy}
          pollBlocked={pollBlocked}
          onSaveSettings={() => void vm.onSaveSettings()}
          onSaveDedicatedBinance={() => void vm.onSaveDedicatedBinance()}
          onResetDedicatedBinance={() => void vm.onResetDedicatedBinance()}
          onSaveHl={() => void vm.onSaveHl()}
          onResetHl={() => void vm.onResetHl()}
        />
      ) : null}
    </div>
  );
}

export function ExDivArbPage({ tab, onExpired }: { tab: ExDivTab; onExpired: () => void }) {
  const active = tab !== 'bitget-koru';
  const [lastLegacyTab, setLastLegacyTab] = useState<LegacyExDivTab | null>(() => (
    tab === 'bitget-koru' ? null : tab
  ));
  useEffect(() => {
    if (tab !== 'bitget-koru') setLastLegacyTab(tab);
  }, [tab]);

  const vm = useExDivArb(tab, onExpired, active);
  const { state, status, error, refresh, busy, busyKey } = vm;

  if (active && status === 'loading' && !state) {
    return <StatePanel kind="loading" title="正在加载除息套利模块…" />;
  }
  if (active && !state) {
    return <StatePanel kind="error" title="无法读取除息套利状态" detail={error?.message ?? '请检查服务连接'}>
      <button type="button" className="button primary" onClick={() => void refresh()}>重试</button>
    </StatePanel>;
  }

  const legacyTab = tab === 'bitget-koru' ? lastLegacyTab : tab;

  return (
    <div className="exdiv-page">
      <header className="exdiv-header panel">
        <div className="exdiv-header-main">
          <div>
            <h1 className="exdiv-title"><CalendarClock size={18} aria-hidden="true" /> 除息套利</h1>
            <p className="muted">
              {active
                ? '实盘仅经 CrossEx 专户成交。模拟盘独立记账，旧实仓保留原单核对。'
                : 'Bitget 50× 多 KORU + 空海力士保证金护盾，对手所（Binance 单号 / OKX 池）空 KORU + 多海力士等股对冲，独立账本与 L205 隔离。'}
            </p>
          </div>
          <div className="exdiv-header-actions">
            {state ? (
              <>
                <span className={`exdiv-pill mode-${state.settings.mode}`}>{modeLabel(state.settings.mode)}</span>
                <a className="exdiv-pill" href="#/crossex">CrossEx {state.cross?.uid ?? '未连接'}</a>
                {state.attentionCount > 0 ? (
                  <a href="#/exdiv-arb/positions" className="exdiv-pill danger">
                    <ShieldAlert size={13} aria-hidden="true" /> {state.attentionCount} 笔待核对
                  </a>
                ) : null}
              </>
            ) : null}
            {active && state ? (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                title={busy ? '请求处理中，请稍候' : undefined}
                onClick={() => void vm.onRefreshQuotes()}
              >
                <RefreshCw size={14} className={busyKey === 'refresh' ? 'spin' : undefined} aria-hidden="true" /> 刷新行情
              </button>
            ) : (
              <span className="exdiv-pill ok">Bitget 50× 四腿</span>
            )}
          </div>
        </div>
        {state && state.busySymbols.length > 0 ? (
          <div className="exdiv-l205-bar">
            L205 共享账户隔离已锁定合约：{state.busySymbols.join('、')}
          </div>
        ) : null}
        <nav className="exdiv-tabs" aria-label="除息套利子页签">
          {EXDIV_TABS.map(item => (
            <a
              key={item.id}
              href={item.href}
              className={`exdiv-tab${tab === item.id ? ' active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              {item.label}
              {item.id === 'positions' && (state?.attentionCount ?? 0) > 0 ? <span className="exdiv-badge">{state!.attentionCount}</span> : null}
            </a>
          ))}
        </nav>
      </header>

      {state && legacyTab ? <ExDivLegacyWorkspace vm={vm} tab={legacyTab} active={active} /> : null}
      {!active ? <ExDivBitgetKoruTab onExpired={onExpired} /> : null}
    </div>
  );
}
