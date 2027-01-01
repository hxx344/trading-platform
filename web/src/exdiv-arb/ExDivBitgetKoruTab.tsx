import { Overview, Scenario, Positions, Events, remaining } from './BitgetDecision.tsx';
// Bitget 50× 跨所四腿 + 海力士保证金护盾主专页（#/exdiv-arb/bitget-koru）。
// 严格零内联 style=、零 <script>、兼容严格 CSP；1280/960/640/390 全视口零横向溢出。
// 全部展示/提交字段与 src/exdiv-arb/bitget-koru/types.ts 1:1 对齐。
import { RefreshCw, ShieldAlert, Square, Wrench } from 'lucide-react';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';
import { Callout, StatePanel } from '../StateViews.tsx';
import { BitgetKoruAccountsPanel } from './BitgetKoruAccountsPanel.tsx';
import { ExecutionSettings, ParallelStatus } from './BitgetParallel.tsx';
import {
  ACTION_LABELS,
  BITGET_KORU_SHORTCUTS,
  bitgetKoruStopButtonState,
  COUNTER_VENUE_LABELS,
  DIRECTION_GUARD_BANNER,
  executionRoute,
  finiteNum,
  formatBps,
  formatLeverage,
  formatPct,
  formatShares,
  formatTimeUtc8,
  formatUsdAbs,
  formatUsdPrice,
  formatUsdSigned,
  HANDOFF_MODE_LABELS,
  HYNIX_SPLIT_LABELS,
  JOB_STATUS_LABELS,
  lagGuardView,
  legBookAgeMs,
  legTierSummary,
  legTopTier,
  normalizeFundingTrap,
  orderTypeText,
  REPAIR_MODE_LABELS,
  type CounterVenue,
  type DividendBasis,
  type HandoffMode,
  type HynixSplitMode,
  type RepairMode,
} from './bitget-koru-form.ts';
import { BitgetKoruPreviewCard } from './BitgetKoruPreviews.tsx';
import { useBitgetKoru } from './use-bitget-koru.ts';

export function ExDivBitgetKoruTab({ onExpired }: { onExpired: () => void }) {
  const vm = useBitgetKoru(onExpired, true);
  const { state, status, error, degradedError, pollBlocked, banner } = vm;

  if (status === 'loading' && !state) {
    return <StatePanel kind="loading" title="正在加载 Bitget 50× 四腿模块…" />;
  }
  if (!state) {
    return (
      <div className="exdiv-stack exdiv-bg-tab" data-testid="bitget-koru-tab">
        <DomainTradeRecovery domain="exdiv-arb" onAcknowledged={() => void vm.refresh()} />
        <StatePanel
          kind="error"
          title={degradedError ? 'Bitget 50× 四腿子引擎已降级' : '无法读取 Bitget 50× 四腿状态'}
          detail={degradedError ?? error?.message ?? '请检查服务连接或子库状态'}
        >
          <button type="button" className="button primary" onClick={() => void vm.refresh()}>
            重试连接
          </button>
        </StatePanel>
      </div>
    );
  }

  const { config, market, risk, exposure, activeJob, recentJobs } = state;
  const staleQuote = market.stale || pollBlocked || !market.refreshedAt || vm.clock - market.refreshedAt >= config.maxBookAgeMs
    || market.legs.some(l => !l.effectiveBookAt || vm.clock - l.effectiveBookAt >= config.maxBookAgeMs);
  const lag = lagGuardView(risk, config);
  const trap = normalizeFundingTrap(market.fundingTrap);
  const draft = vm.configDraft;
  const plan = vm.activeCapitalPlan;
  const extPositions = risk.externalPositionsDetected;
  const allOrders = recentJobs.flatMap(j => j.orders.map(o => ({ jobId: j.id, order: o })));
  const activeVenue = config.counterVenue;
  const accountOptions = vm.configuredAccounts.map(a => (
    <option key={a.accountId} value={a.accountId}>{a.venue.toUpperCase()} · {a.label} · {a.uidMasked ?? a.accountId}</option>
  ));
  const recording = vm.handoffMode === 'record_conflict';
  const handoffAccount = vm.configuredAccounts.find(a => a.accountId === vm.handoffAccountId);
  const handoffAccountMissing = recording ? !handoffAccount?.conflictReview
    : vm.handoffAccountId ? !handoffAccount : vm.handoffMode === 'sync_remote';
  const gateClass = vm.termsGate.tone === 'ok'
    ? 'is-confirmed'
    : vm.termsGate.tone === 'danger'
      ? 'is-blocked'
      : 'is-unconfirmed';
  const serverTerms = config.dividendTerms;
  const canConfirmTerms = !vm.busy
    && !pollBlocked
    && !vm.configDirty
    && serverTerms.inSettlementQueue
    && vm.snapshotValid
    && vm.termsAckChecked
    && !serverTerms.confirmed;
  const stopBtn = bitgetKoruStopButtonState({
    activeJob,
    busyKey: vm.busyKey,
    pollBlocked,
    stopping: vm.stopping,
  });
  const shortcuts = BITGET_KORU_SHORTCUTS.filter(([id]) => id !== 'settlement' || Boolean(state.desk));

  return (
    <div className="exdiv-stack exdiv-bg-tab" data-testid="bitget-koru-tab">
      <DomainTradeRecovery domain="exdiv-arb" onAcknowledged={() => void vm.refresh()} />

      {degradedError ? (
        <Callout tone="error">子引擎降级（503 exdiv_bitget_koru_degraded）：{degradedError}（不影响主除息模块与 CrossEx）</Callout>
      ) : null}
      {state.ledgerBlocked ? (
        <Callout tone="error">
          台账保护锁已激活（ledgerBlocked）：{state.ledgerBlockedReason ?? '发单后写盘异常，已锁停全部新单与续批'}。请立即执行原号核单并排查服务器 SQLite。
        </Callout>
      ) : null}
      {error || status === 'offline' ? (
        <Callout tone="error">
          状态轮询异常，当前数据可能陈旧（写入已暂停）：{error?.message ?? '连接中断'}{' '}
          <button type="button" className="button secondary exdiv-btn-sm" onClick={() => void vm.refresh()}>重试</button>
        </Callout>
      ) : null}
      {banner ? <Callout tone={banner.tone}>{banner.text}</Callout> : null}

      {/* 固定禁止反向告警条 */}
      <div className="exdiv-bg-direction-bar" role="alert" data-testid="bg-direction-guard">
        <span>
          <ShieldAlert size={14} aria-hidden="true" /> <strong>{DIRECTION_GUARD_BANNER}</strong>
        </span>
        <span className="exdiv-pill danger">禁止做反方向</span>
      </div>

      {/* 区块 1：顶部总览条 */}
      <section className="panel" data-testid="bg-overview-panel">
        <div className="panel-heading">
          <div className="exdiv-bg-panel-head">
            <div>
              <h2>Bitget 50× 四腿总览</h2>
              <p className="muted">
                当前对手所：{COUNTER_VENUE_LABELS[activeVenue]} · 更新于 {formatTimeUtc8(state.updatedAt)} · 持令牌：{state.tokenHolderUid ?? '空闲'}
              </p>
            </div>
            <div className="exdiv-bg-head-badges">
              <span className={`exdiv-pill ${vm.termsGate.tone === 'ok' ? 'ok' : vm.termsGate.tone === 'danger' ? 'danger' : 'warn'}`}>
                条款：{vm.termsGate.label}
              </span>
              <span className={`exdiv-pill ${lag.status === 'ok' ? 'ok' : lag.status === 'blocked' ? 'danger' : 'warn'}`}>
                -{lag.dropPct.toFixed(1)}% 护栏：{lag.statusLabel}
              </span>
              <button
                type="button"
                className="button secondary exdiv-btn-sm"
                disabled={vm.busy || vm.stopping}
                onClick={() => void vm.onRefreshMarket()}
                data-testid="bg-refresh-btn"
              >
                <RefreshCw size={13} className={vm.busyKey === 'refresh' ? 'spin' : undefined} aria-hidden="true" /> 刷新三所行情
              </button>
              <button
                type="button"
                className="button danger exdiv-btn-sm"
                disabled={stopBtn.disabled}
                title={stopBtn.title}
                onClick={() => void vm.onStopJob()}
                data-testid="bg-stop-btn"
              >
                <Square size={12} aria-hidden="true" /> {vm.stopping ? '停止中…' : '停止续批'}
              </button>
            </div>
          </div>
        </div>
        <div className="exdiv-card-body">
          <nav className="exdiv-summary-strip" aria-label="四腿快捷定位">
            {shortcuts.map(([id, label]) =>
              <button key={id} type="button" className="button secondary exdiv-btn-sm"
                onClick={() => document.getElementById('bk-' + id)?.scrollIntoView({ block: 'start' })}>{label}</button>)}
          </nav>
          <Overview state={state} now={vm.clock} blocked={pollBlocked} />
          <div className="exdiv-bg-overview-grid">
            <div className="exdiv-bg-kpi">
              <span className="exdiv-bg-kpi-label">Bitget 权益 / 保证金</span>
              <strong className="exdiv-bg-kpi-val">{formatUsdAbs(risk.bitgetEquityUsd)}</strong>
              <span className="exdiv-bg-kpi-sub">IM {formatUsdAbs(risk.bitgetImUsd)} / MM {formatUsdAbs(risk.bitgetMmUsd)}</span>
              <span className="exdiv-bg-kpi-sub">KORU 多头：{formatUsdAbs(risk.bitgetKoruNotionalUsd)}</span>
            </div>
            <div className="exdiv-bg-kpi">
              <span className="exdiv-bg-kpi-label">对手所（{activeVenue.toUpperCase()}）权益</span>
              <strong className="exdiv-bg-kpi-val">{formatUsdAbs(risk.counterEquityUsd)}</strong>
              <span className="exdiv-bg-kpi-sub">IM {formatUsdAbs(risk.counterImUsd)} / MM {formatUsdAbs(risk.counterMmUsd)}</span>
              <span className="exdiv-bg-kpi-sub">KORU 空头：{formatUsdAbs(risk.counterKoruNotionalUsd)}</span>
            </div>
            <div className={`exdiv-bg-kpi ${lag.toneClass === 'is-blocked' ? 'is-danger' : lag.toneClass}`}>
              <span className="exdiv-bg-kpi-label">扣 -{lag.dropPct.toFixed(1)}% 冲击后剩余缓冲</span>
              <strong className={`exdiv-bg-kpi-val ${lag.status === 'ok' ? 'ok' : lag.status === 'blocked' ? 'danger' : 'warn'}`}>
                {formatPct(lag.postShockPct)}
              </strong>
              <span className="exdiv-bg-kpi-sub">冲击前 (E−MM)/Q：{formatPct(lag.preShockPct)}</span>
              <span className="exdiv-bg-kpi-sub">冲击前阈值：≥ {formatPct(lag.minPct)}</span>
            </div>
            <div className={`exdiv-bg-kpi ${state.attentionAccounts.length > 0 || state.ledgerBlocked ? 'is-danger' : 'is-ok'}`}>
              <span className="exdiv-bg-kpi-label">账本与风险锁定</span>
              <strong className={`exdiv-bg-kpi-val ${state.attentionAccounts.length > 0 || state.ledgerBlocked ? 'danger' : 'ok'}`}>
                {state.ledgerBlocked ? '台账锁定' : state.attentionAccounts.length > 0 ? `${state.attentionAccounts.length} 户待核` : '运行正常'}
              </strong>
              <span className="exdiv-bg-kpi-sub">锁定 UID：{state.blockedUids.length} · 外部仓位：{extPositions.length}</span>
              <span className="exdiv-bg-kpi-sub">币安贴水兑现：{formatPct(market.koruDiscountRealizedPct)}</span>
            </div>
          </div>

          {activeJob ? (
            <div className="exdiv-bg-active-job" data-testid="bg-active-job">
              <div className="exdiv-bg-panel-head">
                <strong>进行中任务：{ACTION_LABELS[activeJob.action] ?? activeJob.action}（{JOB_STATUS_LABELS[activeJob.status] ?? activeJob.status}）</strong>
                <span className="exdiv-mono-sub">
                  委托 {activeJob.orders.length} 笔 · ID {activeJob.id}
                </span>
              </div>
              {activeJob.parallel ? <ParallelStatus progress={activeJob.parallel} now={vm.clock} updatedAt={activeJob.updatedAt} blocked={pollBlocked} /> : activeJob.schedule && <>
                <progress className="exdiv-bg-progress" value={activeJob.schedule.completed} max={activeJob.schedule.total} />
                <span>已核清 {activeJob.schedule.completed} / {activeJob.schedule.total} 批 · {activeJob.schedule.nextAt ? '下一批等待 ' + remaining(activeJob.schedule.nextAt, vm.clock) : '核仓与执行中'}</span>
              </>}
              {activeJob.message ? <div className="exdiv-mono-sub">{activeJob.message}</div> : null}
            </div>
          ) : null}
        </div>
      </section>

      {state.desk && <Positions desk={state.desk} now={vm.clock} blocked={pollBlocked} />}
      <Events state={state} now={vm.clock} />
      {/* 区块 5：总本金配比与 ROI 试算器 */}
      <section className="panel" id="bk-capital-calc" data-testid="bg-capital-calc-panel">
        <div className="panel-heading">
          <div className="exdiv-bg-panel-head">
            <h2>总本金配比与 ROI 试算器</h2>
            <span className="muted">试算独立于实盘配置 · 持有时间默认至快照后一小时</span>
          </div>
        </div>
        <div className="exdiv-card-body">
          <div className="exdiv-grid">
            <label className="exdiv-field">
              <span>拟投入总本金（USD）</span>
              <input
                data-testid="bg-calc-capital"
                value={vm.calcCapitalUsd}
                onChange={e => vm.setCalcCapitalUsd(e.target.value)}
              />
            </label>
            <label className="exdiv-field">
              <span>试算单边名义（USD）</span>
              <input data-testid="bg-calc-target" value={vm.calcTarget} placeholder={String(config.defaultSliceUsd)} onChange={e => vm.setCalcTarget(e.target.value)} />
            </label>
            <label className="exdiv-field">
              <span>持有小时数（可选）</span>
              <input value={vm.calcHours} placeholder="随快照" onChange={e => vm.setCalcHours(e.target.value)} />
            </label>
            <label className="exdiv-field">
              <span>试算对手所</span>
              <select value={vm.calcVenue} onChange={e => vm.setCalcVenue(e.target.value as CounterVenue)}>
                <option value="binance">Binance 单号</option>
                <option value="okx">OKX 单号/多号池</option>
              </select>
            </label>
            <label className="exdiv-field">
              <span>海力士护盾比例（× Q_KORU）</span>
              <input value={vm.calcHynixRatio} onChange={e => vm.setCalcHynixRatio(e.target.value)} />
            </label>
            <label className="exdiv-field">
              <span>海力士拆分方式</span>
              <select value={vm.calcSplitMode} onChange={e => vm.setCalcSplitMode(e.target.value as HynixSplitMode)}>
                <option value="split_50_50">{HYNIX_SPLIT_LABELS.split_50_50}</option>
                <option value="skhynix_only">{HYNIX_SPLIT_LABELS.skhynix_only}</option>
                <option value="skhy_only">{HYNIX_SPLIT_LABELS.skhy_only}</option>
              </select>
            </label>
          </div>

          {vm.decision ? <Scenario plan={vm.decision} /> : <p className="muted">{vm.calcError || '等待服务端试算与新鲜行情'}</p>}
          {plan && <details><summary>本金配比 · 理论上限 {formatUsdAbs(plan.safeMaxKoruUsd)} · 未计实时账户与深度</summary>
          <div className="exdiv-summary-strip">
            <span>Bitget {formatUsdAbs(plan.recommendedBitgetUsd)} ({formatPct(plan.recommendedBitgetPct)})</span>
            <span>对手所 {formatUsdAbs(plan.recommendedCounterUsd)} ({formatPct(plan.recommendedCounterPct)})</span>
            <span>上限往返费　MM {formatUsdAbs(plan.roundTripMakerFeeUsd)} · MT {formatUsdAbs(plan.roundTripMakerTakerFeeUsd)} · TT {formatUsdAbs(plan.roundTripTakerFeeUsd)}</span>
          </div>
          {plan.legsBreakdown.length > 0 ? (
            <div className="exdiv-table-wrap">
              <table className="data exdiv-table exdiv-bg-capital-table">
                <thead>
                  <tr>
                    <th>交易所</th>
                    <th>合约</th>
                    <th>方向</th>
                    <th className="exdiv-bg-num">名义（USD）/ 股数</th>
                    <th className="exdiv-bg-num">最大杠杆 / 来源</th>
                    <th className="exdiv-bg-num">IM / MM</th>
                    <th className="exdiv-bg-num">Maker / Taker</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.legsBreakdown.map((l, i) => (
                    <tr key={`${l.venue}-${l.symbol}-${l.side}-${i}`}>
                      <td>{l.venue.toUpperCase()}</td>
                      <td className="exdiv-mono-strong">{l.symbol}</td>
                      <td>{l.side === 'buy' ? '买入做多' : '卖出做空'}</td>
                      <td className="exdiv-bg-num">{formatUsdAbs(l.notionalUsd, 0)}（{formatShares(l.shares)} 股）</td>
                      <td className="exdiv-bg-num">{formatLeverage(l.maxLeverage)} · {l.tierSource}</td>
                      <td className="exdiv-bg-num">{formatUsdAbs(l.imUsd, 0)} / {formatUsdAbs(l.mmUsd, 0)}</td>
                      <td className="exdiv-bg-num">{l.makerFeeBps} / {l.takerFeeBps} bp</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          </details>}
        </div>
      </section>

      {/* 区块 6：实时三所盘口 / 档位 / IM / MM 对比表 */}
      <section className="panel" id="bk-market" data-testid="bg-market-panel">
        <div className="panel-heading">
          <div className="exdiv-bg-panel-head">
            <h2>实时三所盘口、资金费与档位 IM/MM 对比</h2>
            <span className={`exdiv-pill ${staleQuote ? 'warn' : 'ok'}`}>
              {staleQuote ? '行情陈旧' : '实时快照'} · {formatTimeUtc8(market.refreshedAt)}
            </span>
          </div>
        </div>
        <div className="exdiv-card-body">
          {market.errors.length > 0 ? (
            <Callout tone="warning">部分行情抓取异常：{market.errors.join('；')}</Callout>
          ) : null}
          <div className="exdiv-table-wrap">
            <table className="data exdiv-table exdiv-bg-market-table" data-testid="bg-market-table">
              <thead>
                <tr>
                  <th>交易所</th>
                  <th>合约</th>
                  <th className="exdiv-bg-num">买一 / 卖一</th>
                  <th className="exdiv-bg-num">价差</th>
                  <th className="exdiv-bg-num">指数 / 标记价</th>
                  <th className="exdiv-bg-num">资金费率（周期）</th>
                  <th className="exdiv-bg-num">最高杠杆 / 档位</th>
                  <th className="exdiv-bg-num">IMR / MMR</th>
                  <th className="exdiv-bg-num">时效</th>
                </tr>
              </thead>
              <tbody>
                {market.legs.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="muted">尚无三所行情快照，请点击「刷新三所行情」。</td>
                  </tr>
                ) : market.legs.map(leg => {
                  const tier = legTopTier(leg);
                  const ageMs = legBookAgeMs(leg, vm.clock);
                  const rateBps = leg.fundingRate !== null ? leg.fundingRate * 10_000 : null;
                  return (
                    <tr key={`${leg.venue}-${leg.symbol}`}>
                      <td>{leg.venue.toUpperCase()}</td>
                      <td className="exdiv-mono-strong">
                        {leg.symbol}
                        {leg.venueSymbol !== leg.symbol ? <div className="muted">{leg.venueSymbol}</div> : null}
                        {leg.error ? <div className="exdiv-unverified-note">{leg.error}</div> : null}
                      </td>
                      <td className="exdiv-bg-num">
                        {formatUsdPrice(leg.bestBid)} / {formatUsdPrice(leg.bestAsk)}
                      </td>
                      <td className="exdiv-bg-num">{formatBps(leg.spreadBps)}</td>
                      <td className="exdiv-bg-num">
                        {formatUsdPrice(leg.indexPrice)} / {formatUsdPrice(leg.markPrice)}
                      </td>
                      <td className="exdiv-bg-num">
                        {formatBps(rateBps)}
                        <span className="muted"> ({leg.fundingIntervalHours ?? '?'}h)</span><div className="muted">{formatTimeUtc8(leg.nextFundingTime)}</div>
                      </td>
                      <td className="exdiv-bg-num">
                        {formatLeverage(tier?.maxLeverage)}
                        <div className="muted">{legTierSummary(tier)}{leg.tierSource === 'fallback' ? '（保守默认）' : ''}</div>
                      </td>
                      <td className="exdiv-bg-num">
                        {tier ? formatPct(tier.imr * 100, 2) : '—'} / {tier ? formatPct(tier.mmr * 100, 2) : '—'}
                      </td>
                      <td className="exdiv-bg-num">{ageMs !== null ? `${Math.round(ageMs)} ms` : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* 区块 4：跨所同品种净敞口条 */}
      <section className="panel" data-testid="bg-exposure-panel">
        <div className="panel-heading">
          <div className="exdiv-bg-panel-head">
            <h2>跨所同品种净敞口核对</h2>
            <span className={`exdiv-pill ${exposure.balanced ? 'ok' : 'warn'}`}>
              {exposure.balanced ? '敞口配平' : `偏差 ${formatUsdAbs(exposure.totalNotionalDriftUsd)}`}
            </span>
          </div>
        </div>
        <div className="exdiv-card-body">
          <div className="exdiv-bg-exposure-grid">
            <div className={`exdiv-bg-exposure-item${Math.abs(finiteNum(exposure.koruNetShares) ?? 0) > 0.01 ? ' is-drift' : ' is-balanced'}`}>
              <span className="exdiv-bg-kpi-label">KORU 净敞口（股）</span>
              <strong className="exdiv-bg-kpi-val">{formatShares(exposure.koruNetShares)}</strong>
              <span className="exdiv-bg-kpi-sub">
                BG 多 {formatShares(exposure.koruBitgetLongShares)} / 对手空 {formatShares(exposure.koruCounterShortShares)}
              </span>
            </div>
            <div className={`exdiv-bg-exposure-item${Math.abs(finiteNum(exposure.skhynixNetShares) ?? 0) > 0.01 ? ' is-drift' : ' is-balanced'}`}>
              <span className="exdiv-bg-kpi-label">SKHYNIX 净敞口（股）</span>
              <strong className="exdiv-bg-kpi-val">{formatShares(exposure.skhynixNetShares)}</strong>
              <span className="exdiv-bg-kpi-sub">
                BG 空 {formatShares(exposure.skhynixBitgetShortShares)} / 对手多 {formatShares(exposure.skhynixCounterLongShares)}
              </span>
            </div>
            <div className={`exdiv-bg-exposure-item${Math.abs(finiteNum(exposure.skhyNetShares) ?? 0) > 0.01 ? ' is-drift' : ' is-balanced'}`}>
              <span className="exdiv-bg-kpi-label">SKHY 净敞口（股）</span>
              <strong className="exdiv-bg-kpi-val">{formatShares(exposure.skhyNetShares)}</strong>
              <span className="exdiv-bg-kpi-sub">
                BG 空 {formatShares(exposure.skhyBitgetShortShares)} / 对手多 {formatShares(exposure.skhyCounterLongShares)}
              </span>
            </div>
            <div className="exdiv-bg-exposure-item">
              <span className="exdiv-bg-kpi-label">总名义偏差（USD）</span>
              <strong className="exdiv-bg-kpi-val">{formatUsdAbs(exposure.totalNotionalDriftUsd)}</strong>
              <span className="exdiv-bg-kpi-sub">目标：四腿净股数均收敛至 0</span>
            </div>
          </div>
        </div>
      </section>

      {/* 区块 7：四腿开平仓 / 调仓 / 残腿修复与 L233 交接控制台 */}
      <section className="panel" id="bk-controls" data-testid="bg-controls-panel">
        <div className="panel-heading">
          <h2>四腿执行、调仓、残腿修复与 L233 人工交接控制台</h2>
        </div>
        <div className="exdiv-card-body">
          {draft && <ExecutionSettings config={config} draft={draft} vm={vm} />}
          {vm.preview ? (
            <BitgetKoruPreviewCard
              preview={vm.preview}
              busy={vm.busy || vm.stopping}
              pollBlocked={pollBlocked || Boolean(activeJob) || (vm.preview.action === 'close' && vm.executionDirty)
                || (!vm.preview.l084Exempt && (!vm.termsGate.canOpen || vm.configDirty))}
              onConfirm={() => void vm.onExecuteAction()}
              onCancel={vm.clearPreviews}
            />
          ) : null}

          <div className="exdiv-bg-control-grid">
            {/* 四腿开仓 */}
            <div className="exdiv-bg-subbox">
              <h3>四腿分批开仓（先预览后确认）</h3>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>目标 KORU 名义额（USD）</span>
                  <input value={vm.openForm.targetKoruUsd} onChange={e => vm.setOpenForm(p => ({ ...p, targetKoruUsd: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>KORU 单边单批上限（USD）</span>
                  <input value={vm.openForm.sliceUsd ?? String(state.config.defaultSliceUsd)} onChange={e => vm.setOpenForm(p => ({ ...p, sliceUsd: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>开仓批间等待（秒）</span>
                  <input data-testid="bg-open-spacing" placeholder={String(config.sliceIntervalSec)} value={vm.openForm.intervalSec ?? ''} onChange={e => vm.setOpenForm(p => ({ ...p, intervalSec: e.target.value }))} />
                </label>
                {activeVenue === 'okx' ? (
                  <label className="exdiv-field">
                    <span>开仓 OKX 对手账户</span>
                    <select value={vm.openForm.targetOkxAccountId} onChange={e => vm.setOpenForm(p => ({ ...p, targetOkxAccountId: e.target.value }))}>
                      <option value="">按池选择可用账户</option>
                      {state.accounts.okx.map(a => (
                        <option key={a.accountId} value={a.accountId} disabled={!a.enabled || !a.configured}>{a.label} · {a.uidMasked}</option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="exdiv-field">
                  <span>海力士护盾比例（已保存配置）</span>
                  <input value={String(state.config.hynixRatio)} readOnly />
                </label>
                <label className="exdiv-field">
                  <span>海力士拆分（已保存配置）</span>
                  <input
                    value={state.config.hynixSplitMode === 'split_50_50' ? '50/50 拆分' : state.config.hynixSplitMode === 'skhynix_only' ? '仅 SKHYNIX' : '仅 SKHY'}
                    readOnly
                  />
                </label>
              </div>
              <p className="muted">{activeVenue === 'binance'
                ? 'Bitget 多 KORU、空海力士，Binance 反向。目标按两所参考价折股，实际名义随成交价变化。挂单部分成交即按增量对冲。'
                : '使用已保存的 OKX 策略。部成按实成配套后停止。'}
                批间等待可填 0 或 0.1–3600 秒，留空沿用配置。</p>
              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={vm.busy || pollBlocked || vm.configDirty}
                  onClick={() => void vm.onPreviewAction('open')}
                  data-testid="bg-preview-open-btn"
                >
                  生成开仓预览
                </button>
                {vm.configDirty ? <span className="exdiv-tag warn">请先保存或载入最新配置</span>
                  : !vm.termsGate.canOpen ? <span className="exdiv-tag warn">条款未就绪（预演将展示阻断）</span> : null}
              </div>
            </div>

            {/* 只减平仓 */}
            <div className="exdiv-bg-subbox">
              <h3>四腿只减平仓（L084 豁免）</h3>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>退出方式</span>
                  <select value={vm.closeForm.mode} onChange={e => vm.setCloseForm(p => ({ ...p, mode: e.target.value as 'full' | 'ratio' | 'usd' }))}>
                    <option value="full">全平（仅本模块归属）</option>
                    <option value="ratio">按比例（%）</option>
                    <option value="usd">按 KORU 单边名义额（USD）</option>
                  </select>
                </label>
                {vm.closeForm.mode === 'ratio' ? (
                  <label className="exdiv-field">
                    <span>平仓比例（%）</span>
                    <input value={vm.closeForm.ratioPct} onChange={e => vm.setCloseForm(p => ({ ...p, ratioPct: e.target.value }))} />
                  </label>
                ) : vm.closeForm.mode === 'usd' ? (
                  <label className="exdiv-field">
                    <span>KORU 单边平仓名义额（USD）</span>
                    <input value={vm.closeForm.closeKoruUsd} onChange={e => vm.setCloseForm(p => ({ ...p, closeKoruUsd: e.target.value }))} />
                  </label>
                ) : null}
                <label className="exdiv-field">
                  <span>平仓批间等待（秒）</span>
                  <input data-testid="bg-close-spacing" placeholder={String(config.sliceIntervalSec)} value={vm.closeForm.intervalSec ?? ''} onChange={e => vm.setCloseForm(p => ({ ...p, intervalSec: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>KORU 单边单批只减上限（USD）</span>
                  <input value={vm.closeForm.sliceUsd} onChange={e => vm.setCloseForm(p => ({ ...p, sliceUsd: e.target.value }))} />
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={vm.busy || pollBlocked || vm.executionDirty} onClick={() => void vm.onPreviewAction('close')}>
                  生成只减预览
                </button>
                <button type="button" className="button secondary" disabled={vm.busy || pollBlocked || vm.executionDirty} onClick={() => void vm.onPreviewAction('close', { forceFullClose: true })}>
                  一键全平预览
                </button>
              </div>
              <p className="muted">只减本模块归属。已配平的 Binance 双所仓位沿用开仓挂单方，买卖方向相反。单户、未配平或 OKX 仓位按原流程分批减仓，以预览为准。</p>
              {vm.closeForm.targetAccountId ? (
                <div className="exdiv-form-actions">
                  <span className="exdiv-tag warn">当前仅平单户：{vm.closeForm.targetAccountId}</span>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => vm.setCloseForm(p => ({ ...p, targetAccountId: '' }))}
                  >
                    清除单户筛选
                  </button>
                </div>
              ) : null}
            </div>

            {/* 调仓与原号核单 */}
            <div className="exdiv-bg-subbox">
              <h3>跨所净敞口只减调仓</h3>
              <p className="muted">逐合约只减多余股数。空仓或已配平时不下单，补齐缺失腿需另做修复预览。</p>
              <label className="exdiv-field">
                <span>调仓允许减仓的账户</span>
                <select value={vm.rebalanceAccountId} onChange={e => vm.setRebalanceAccountId(e.target.value)}>
                  <option value="">全部账户</option>
                  {accountOptions}
                </select>
              </label>
              <div className="exdiv-form-actions">
                <button type="button" className="button secondary" disabled={vm.busy || pollBlocked} onClick={() => void vm.onPreviewAction('rebalance')}>
                  生成调仓预览
                </button>
                <button type="button" className="button secondary" disabled={vm.busy || pollBlocked} onClick={() => void vm.onReconcile()}>
                  全部账户原号核单（bk1）
                </button>
              </div>
            </div>

            {/* 残腿修复与 L233 人工交接 */}
            <div className={`exdiv-bg-subbox${state.attentionAccounts.length > 0 ? ' exdiv-bg-repair-alert' : ''}`}>
              <h3><Wrench size={14} aria-hidden="true" /> 残腿修复与 L233 双读人工交接</h3>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>修复策略</span>
                  <select value={vm.repairMode} onChange={e => vm.setRepairMode(e.target.value as RepairMode)}>
                    <option value="reduce_residual">{REPAIR_MODE_LABELS.reduce_residual}</option>
                    <option value="hedge_missing">{REPAIR_MODE_LABELS.hedge_missing}</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>交接模式（L233）</span>
                  <select value={vm.handoffMode} onChange={e => vm.setHandoffMode(e.target.value as HandoffMode)}>
                    <option value="flat_confirm">{HANDOFF_MODE_LABELS.flat_confirm}</option>
                    <option value="sync_remote">{HANDOFF_MODE_LABELS.sync_remote}</option>
                    <option value="record_conflict">{HANDOFF_MODE_LABELS.record_conflict}</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>交接账户</span>
                  <select value={vm.handoffAccountId} onChange={e => vm.setHandoffAccountId(e.target.value)}>
                    <option value="">{vm.handoffMode === 'flat_confirm' ? '全部账户' : '请选择单个账户'}</option>
                    {accountOptions}
                  </select>
                </label>
                {recording ? null : <label className="exdiv-field">
                  <span>交接备注</span>
                  <input value={vm.handoffNote} onChange={e => vm.setHandoffNote(e.target.value)} placeholder="记录核对结果" />
                </label>}
              </div>
              {vm.handoffMode === 'sync_remote' ? (
                <p className="muted">仅下修所选账户在本模块的账本数量。保留已有外仓，不认领新增外仓。其他账户不受影响。</p>
              ) : null}
              {recording && <p className="exdiv-bg-muted-code">
                {handoffAccount?.conflictReview
                  ? `请对照原委托、回执和逐笔成交核对冲突原号 ${handoffAccount.conflictReview.orders.join('、')}`
                  : '请选择有未登记冲突的换密钥专户。已登记的原单可通过原号核单查看交接任务。'}
              </p>}
              <label className="exdiv-bg-check-row">
                <input type="checkbox" disabled={handoffAccountMissing || vm.busy} checked={vm.handoffConfirmed} onChange={e => vm.setHandoffConfirmed(e.target.checked)} />
                <span>{recording ? '我已核对冲突原号并接管排查，保留未决和隔离，不变更持仓归属'
                  : '我已核对远端成交与持仓，理解交接须通过间隔 ≥3s 双读零挂单验证'}</span>
              </label>
              <div className="exdiv-form-actions">
                <button type="button" className="button secondary" disabled={vm.busy || pollBlocked} onClick={() => void vm.onPreviewAction('repair')}>
                  生成修复预览
                </button>
                <button type="button" className="button danger" disabled={vm.busy || pollBlocked || handoffAccountMissing || !vm.handoffConfirmed} onClick={() => void vm.onHandoff()}>
                  {recording ? '登记冲突接管' : '提交 L233 人工交接'}
                </button>
              </div>
              {vm.repairAccountId ? (
                <div className="exdiv-form-actions">
                  <span className="exdiv-tag warn">当前仅修复单户：{vm.repairAccountId}</span>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => vm.setRepairAccountId('')}
                  >
                    清除单户筛选
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      {/* 区块 2：派息队列与条款强门禁（两步确认） */}
      <section className="panel" id="bk-terms" data-testid="bg-terms-panel">
        <div className="panel-heading">
          <div className="exdiv-bg-panel-head">
            <div>
              <h2>派息队列与条款强门禁（两步确认）</h2>
              <p className="muted">
                第 1 步：编辑任一条款字段后清除确认状态，先点击「保存条款」（confirmed: false）；第 2 步：核对后勾选并点击「核实并确认派息条款」。只减窗口状态以服务端风控视图为准。
              </p>
            </div>
            <div className="exdiv-bg-head-badges">
              {risk.reduceOnlyWindowActive ? (
                <span className="exdiv-pill danger" data-testid="bg-reduce-only-pill">只减窗口生效中</span>
              ) : null}
              <span className={`exdiv-pill ${vm.termsGate.tone === 'ok' ? 'ok' : vm.termsGate.tone === 'danger' ? 'danger' : 'warn'}`} data-testid="bg-terms-badge">
                {vm.termsGate.label}
              </span>
            </div>
          </div>
        </div>
        <div className="exdiv-card-body">
          {draft ? (
            <div className={`exdiv-bg-terms-box ${gateClass}`}>
              <Callout tone={vm.termsGate.tone === 'ok' ? 'success' : vm.termsGate.tone === 'danger' ? 'error' : 'warning'}>
                {vm.termsGate.detail}
              </Callout>
              <div className="exdiv-summary-strip">
                <span>条款修订：v{serverTerms.termsRevision}</span>
                <span>确认状态：{serverTerms.confirmed ? (vm.snapshotValid ? '已确认' : '快照已失效') : '未确认'}</span>
                <span>确认时间：{formatTimeUtc8(serverTerms.confirmedAt)}</span>
                <span>摘要：{serverTerms.confirmedTermsHash ?? '—'}</span>
                <span>只减窗口（risk.reduceOnlyWindowActive）：{risk.reduceOnlyWindowActive ? '生效中（禁开仓）' : '未生效'}</span>
              </div>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>快照时间 UTC+8（如 2026-12-29 05:00）</span>
                  <input
                    data-testid="bg-terms-snapshot"
                    value={draft.dividendTerms.snapshotTimeUtc8}
                    onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, snapshotTimeUtc8: e.target.value }))}
                    placeholder="2026-12-29 05:00"
                  />
                </label>
                <label className="exdiv-field">
                  <span>结算口径（basis）</span>
                  <select
                    value={draft.dividendTerms.basis}
                    onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, basis: e.target.value as DividendBasis }))}
                  >
                    <option value="estimated">预估（estimated）</option>
                    <option value="announced">已公告（announced）</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>每股派息 USD（优先，可选）</span>
                  <input value={draft.dividendTerms.perShareUsd ?? ''} onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, perShareUsd: e.target.value }))} />
                </label>
                <label className="exdiv-field">
                  <span>预期派息率（%）</span>
                  <input
                    value={draft.dividendTerms.expectedDividendPct}
                    onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, expectedDividendPct: e.target.value }))}
                  />
                </label>
                <label className="exdiv-field">
                  <span>reduce-only 起始时间 UTC+8（可选）</span>
                  <input
                    value={draft.dividendTerms.reduceOnlyWindowStartUtc8}
                    onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, reduceOnlyWindowStartUtc8: e.target.value }))}
                    placeholder="例如 2026-12-29 04:30"
                  />
                </label>
                <label className="exdiv-field">
                  <span>reduce-only 结束时间 UTC+8（可选）</span>
                  <input
                    value={draft.dividendTerms.reduceOnlyWindowEndUtc8}
                    onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, reduceOnlyWindowEndUtc8: e.target.value }))}
                    placeholder="例如 2026-12-29 06:00"
                  />
                </label>
              </div>
              <label className="exdiv-bg-check-row">
                <input
                  type="checkbox"
                  checked={draft.dividendTerms.inSettlementQueue}
                  onChange={e => vm.updateDividendTermsDraft(t => ({ ...t, inSettlementQueue: e.target.checked }))}
                />
                <span>KORUUSDT 已确认处于 Bitget 现金股息结算队列内</span>
              </label>
              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={vm.busy || pollBlocked}
                  onClick={() => void vm.onSaveDividendTerms()}
                  data-testid="bg-save-terms-btn"
                >
                  保存条款
                </button>
                {vm.termsContentDirty ? <span className="exdiv-tag warn">请先点击「保存条款」（confirmed: false）</span> : null}
              </div>

              <label className="exdiv-bg-check-row">
                <input
                  type="checkbox"
                  data-testid="bg-terms-confirm"
                  disabled={vm.termsContentDirty || serverTerms.confirmed || !vm.snapshotValid || vm.busy}
                  checked={!vm.termsContentDirty && vm.snapshotValid && (serverTerms.confirmed || vm.termsAckChecked)}
                  onChange={e => vm.setTermsAckChecked(e.target.checked)}
                />
                <strong>我已逐项核实 Bitget 派息队列、快照时间与只减窗口条款，同意绑定当前条款摘要</strong>
              </label>
              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={!canConfirmTerms}
                  onClick={() => void vm.onConfirmDividendTerms()}
                  data-testid="bg-confirm-terms-btn"
                >
                  核实并确认派息条款
                </button>
              </div>

              <details>
                <summary className="muted">高级参数配置（-5% 护栏阈值 / 手续费 / 甜点档硬帽 / 执行保护）</summary>
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>KORU 单边默认单批上限（USD）</span>
                    <input value={draft.defaultSliceUsd} onChange={e => vm.updateConfigDraft(p => ({ ...p, defaultSliceUsd: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>海力士护盾比例（倍）</span>
                    <input value={draft.hynixRatio} onChange={e => vm.updateConfigDraft(p => ({ ...p, hynixRatio: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>海力士拆分方式</span>
                    <select value={draft.hynixSplitMode} onChange={e => vm.updateConfigDraft(p => ({ ...p, hynixSplitMode: e.target.value as HynixSplitMode }))}>
                      {Object.entries(HYNIX_SPLIT_LABELS).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
                    </select>
                  </label>
                  <label className="exdiv-field">
                    <span>滞后冲击跌幅（%，下限 5.0）</span>
                    <input value={draft.lagDropPct} onChange={e => vm.updateConfigDraft(p => ({ ...p, lagDropPct: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>Bitget 最低滞后缓冲（%，默认 7.5，下限 6.0）</span>
                    <input value={draft.minBitgetLagBufferPct} onChange={e => vm.updateConfigDraft(p => ({ ...p, minBitgetLagBufferPct: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>资金费陷阱阈值（bp）</span>
                    <input value={draft.fundingTrapThresholdBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, fundingTrapThresholdBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>对手所偏离告警阈值（%）</span>
                    <input value={draft.warnCounterDivergencePct} onChange={e => vm.updateConfigDraft(p => ({ ...p, warnCounterDivergencePct: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>最大滑点（bp，市价无成交限价）</span>
                    <input value={draft.maxSlippageBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, maxSlippageBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>最大追价次数</span>
                    <input value={draft.maxChaseAttempts} onChange={e => vm.updateConfigDraft(p => ({ ...p, maxChaseAttempts: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>追价等待（ms）</span>
                    <input value={draft.chaseWaitMs} onChange={e => vm.updateConfigDraft(p => ({ ...p, chaseWaitMs: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>批间冷却（秒）</span>
                    <input value={draft.sliceIntervalSec} onChange={e => vm.updateConfigDraft(p => ({ ...p, sliceIntervalSec: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>最大盘口价差（bp）</span>
                    <input value={draft.maxSpreadBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, maxSpreadBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>最大盘口时效（ms）</span>
                    <input value={draft.maxBookAgeMs} onChange={e => vm.updateConfigDraft(p => ({ ...p, maxBookAgeMs: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>Bitget Maker（bp，允许 -10..50）</span>
                    <input value={draft.bitgetMakerBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, bitgetMakerBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>Bitget Taker（bp）</span>
                    <input value={draft.bitgetTakerBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, bitgetTakerBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>Binance Maker（bp，允许 -10..50）</span>
                    <input value={draft.binanceMakerBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, binanceMakerBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>Binance Taker（bp）</span>
                    <input value={draft.binanceTakerBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, binanceTakerBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>OKX Maker（bp，允许 -10..50）</span>
                    <input value={draft.okxMakerBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, okxMakerBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>OKX Taker（bp）</span>
                    <input value={draft.okxTakerBps} onChange={e => vm.updateConfigDraft(p => ({ ...p, okxTakerBps: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>Bitget 单合约硬帽（USD）</span>
                    <input value={draft.bitgetPerContractUsd} onChange={e => vm.updateConfigDraft(p => ({ ...p, bitgetPerContractUsd: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>BN 海力士硬帽（USD）</span>
                    <input value={draft.binanceHynixPerContractUsd} onChange={e => vm.updateConfigDraft(p => ({ ...p, binanceHynixPerContractUsd: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>BN KORU 硬帽（USD）</span>
                    <input value={draft.binanceKoruUsd} onChange={e => vm.updateConfigDraft(p => ({ ...p, binanceKoruUsd: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>OKX 海力士硬帽（USD）</span>
                    <input value={draft.okxHynixPerContractUsd} onChange={e => vm.updateConfigDraft(p => ({ ...p, okxHynixPerContractUsd: e.target.value }))} />
                  </label>
                  <label className="exdiv-field">
                    <span>OKX KORU 硬帽（股）</span>
                    <input value={draft.okxKoruMaxShares} onChange={e => vm.updateConfigDraft(p => ({ ...p, okxKoruMaxShares: e.target.value }))} />
                  </label>
                </div>
              </details>

              <div className="exdiv-form-actions">
                <button
                  type="button"
                  className="button primary"
                  disabled={vm.busy || pollBlocked}
                  onClick={() => void vm.onSaveConfig()}
                  data-testid="bg-save-config-btn"
                >
                  保存配置
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={vm.busy || !vm.configDirty}
                  onClick={vm.reloadLatestConfig}
                >
                  载入最新配置
                </button>
                {vm.configDirty ? <span className="exdiv-tag warn">有未保存修改</span> : <span className="exdiv-tag ok">已同步服务端</span>}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* 区块 3：除息瞬时 -5% 滞后防爆仓护栏与冬令时 08:00 负资金费陷阱告警 */}
      <section className="panel" data-testid="bg-guard-panel">
        <div className="panel-heading">
          <h2>除息冲击与资金费监测</h2>
        </div>
        <div className="exdiv-card-body">
          {trap.active ? (
            <Callout tone={trap.severity === 'critical' ? 'error' : 'warning'}>
              <strong data-testid="bg-funding-trap-alert">冬令时 08:00 UTC+8 负资金费陷阱告警</strong>（{trap.nextSettlementUtc8}）：{trap.reason}
              {trap.netCycleBps !== null ? ` · 最近结算净费率 ${formatBps(trap.netCycleBps)}` : ''}
              {trap.netDailyBps !== null ? ` · 日化净费率 ${formatBps(trap.netDailyBps)}` : ''}
              {trap.trappedSymbols.length > 0 ? ` · 涉及 ${trap.trappedSymbols.join(', ')}` : ''}
            </Callout>
          ) : (
            <Callout tone="info">
              {trap.nextSettlementUtc8} {trap.netDailyBps === null ? '费率周期不完整' : '尚未触发高费率告警'}：阈值 {formatBps(config.fundingTrapThresholdBps)}，临近除息前务必复核对手所空头 KORU 结算费率。
            </Callout>
          )}

          <div className="exdiv-bg-guard-grid">
            <div className={`exdiv-bg-guard-card ${lag.toneClass}`} data-testid="bg-lag-guard-card">
              <div className="exdiv-bg-panel-head">
                <strong>Bitget -{lag.dropPct.toFixed(1)}% 滞后护栏</strong>
                <span className={`exdiv-pill ${lag.status === 'ok' ? 'ok' : lag.status === 'blocked' ? 'danger' : 'warn'}`}>
                  {lag.statusLabel}
                </span>
              </div>
              <div className="exdiv-bg-kpi-val">
                (E − MM) / Q = {formatPct(lag.preShockPct)}
              </div>
              <div className="exdiv-bg-kpi-sub">
                扣 -{lag.dropPct.toFixed(1)}% 冲击后剩余：{formatPct(lag.postShockPct)}（冲击前阈值 ≥ {formatPct(lag.minPct)}）
              </div>
              <progress
                className={`exdiv-bg-guard-meter ${lag.meterClass}`}
                max={Math.max(15, lag.minPct * 2)}
                value={Math.max(0, lag.preShockPct ?? 0)}
                aria-label="Bitget 滞后缓冲进度"
              />
              <div className="muted">{lag.reason}</div>
            </div>

            <div className="exdiv-bg-guard-card">
              <strong>可容忍跟踪偏离（双边）</strong>
              <div className="exdiv-bg-kpi-val">
                BG {formatPct(risk.tolerableBitgetDivergencePct)} / 对手 {formatPct(risk.tolerableCounterDivergencePct)}
              </div>
              <div className="exdiv-bg-kpi-sub">
                对手所偏离告警线：{formatPct(config.warnCounterDivergencePct)}
              </div>
              <div className="muted">
                海力士护盾用于抬高 Bitget 权益安全垫；对手所同样需留足偏离缓冲防止逼近强平。
              </div>
            </div>

            <div className="exdiv-bg-guard-card">
              <strong>当前门禁阻断项（{risk.gateBlockers.length}）</strong>
              {risk.gateBlockers.length > 0 ? (
                <ul className="exdiv-bg-list">
                  {risk.gateBlockers.map((b, i) => <li key={i}>{b}</li>)}
                </ul>
              ) : (
                <div className="exdiv-tag ok">当前无实盘阻断项</div>
              )}
            </div>
          </div>

          {extPositions.length > 0 ? (
            <div className="exdiv-table-wrap">
              <table className="data exdiv-table exdiv-bg-ext-table" data-testid="bg-external-positions-table">
                <thead>
                  <tr>
                    <th>交易所</th>
                    <th>打码 UID</th>
                    <th>合约</th>
                    <th>方向</th>
                    <th className="exdiv-bg-num">远端总仓</th>
                    <th className="exdiv-bg-num">本模块归属</th>
                    <th className="exdiv-bg-num">外部存量（不误平）</th>
                    <th className="exdiv-bg-num">外部名义</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {extPositions.map((p, idx) => (
                    <tr key={`${p.venue}-${p.uidMasked}-${p.symbol}-${idx}`}>
                      <td>{p.venue.toUpperCase()}</td>
                      <td className="exdiv-mono-sub">{p.uidMasked}</td>
                      <td className="exdiv-mono-strong">{p.symbol}</td>
                      <td><span className="exdiv-tag warn">{p.side}</span></td>
                      <td className="exdiv-bg-num">{formatShares(p.remoteQty)}</td>
                      <td className="exdiv-bg-num">{formatShares(p.moduleOwnedQty)}</td>
                      <td className="exdiv-bg-num"><strong>{formatShares(p.externalQty)}</strong></td>
                      <td className="exdiv-bg-num">{formatUsdAbs(p.notionalUsd)}</td>
                      <td className="exdiv-mono-sub">{p.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </section>

      {/* 区块 8：任务与委托记录 */}
      <section className="panel" id="bk-jobs" data-testid="bg-jobs-panel">
        <div className="panel-heading">
          <h2>任务与委托审计记录（bk1 前缀）</h2>
        </div>
        <div className="exdiv-card-body">
          <div className="exdiv-table-wrap">
            <table className="data exdiv-table exdiv-bg-jobs-table">
              <thead>
                <tr>
                  <th>任务 ID</th>
                  <th>动作</th>
                  <th>状态</th>
                  <th className="exdiv-bg-num">委托数</th>
                  <th>消息</th>
                  <th>更新时间</th>
                </tr>
              </thead>
              <tbody>
                {recentJobs.length === 0 ? (
                  <tr><td colSpan={6} className="muted">暂无任务记录</td></tr>
                ) : recentJobs.map(j => (
                  <tr key={j.id}>
                    <td className="exdiv-mono-sub">{j.id}</td>
                    <td>{ACTION_LABELS[j.action] ?? j.action}
                      {j.parallel && <div className="exdiv-mono-sub">
                        {executionRoute(j.parallel.makerVenue)}
                        <div>KORU {j.parallel.koru.completed}/{j.parallel.koru.total} {j.parallel.koru.pauseReason}</div>
                        <div>海力士 {j.parallel.hynix.completed}/{j.parallel.hynix.total} {j.parallel.hynix.pauseReason}</div>
                      </div>}
                    </td>
                    <td>
                      <span className={`exdiv-pill ${j.status === 'completed' ? 'ok' : j.status === 'attention' || j.status === 'failed' ? 'danger' : 'muted-pill'}`}>
                        {JOB_STATUS_LABELS[j.status] ?? j.status}
                      </span>
                    </td>
                    <td className="exdiv-bg-num">{j.orders.length}</td>
                    <td className="exdiv-mono-sub">{j.message ?? '—'}</td>
                    <td className="exdiv-mono-sub">{formatTimeUtc8(j.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {allOrders.length > 0 ? (
            <div className="exdiv-table-wrap">
              <table className="data exdiv-table exdiv-bg-orders-table">
                <thead>
                  <tr>
                    <th>clOrdId（bk1）</th>
                    <th>交易所</th>
                    <th>合约</th>
                    <th>方向 / 委托方式</th>
                    <th className="exdiv-bg-num">委托 / 成交</th>
                    <th className="exdiv-bg-num">限价或深度参考 / 均价</th>
                    <th className="exdiv-bg-num">手续费</th>
                    <th>状态 / 错误</th>
                  </tr>
                </thead>
                <tbody>
                  {allOrders.map(({ jobId, order }) => (
                    <tr key={`${jobId}-${order.clOrdId}`}>
                      <td className="exdiv-bg-muted-code">{order.clOrdId}</td>
                      <td>{order.venue.toUpperCase()}</td>
                      <td className="exdiv-mono-strong">{order.symbol}</td>
                      <td>{order.side} · {orderTypeText(order.orderType)}{order.reduceOnly ? ' · 只减' : ''}</td>
                      <td className="exdiv-bg-num">{formatShares(order.qty)} / {formatShares(order.filledQty)}</td>
                      <td className="exdiv-bg-num">{formatUsdPrice(order.price)} / {formatUsdPrice(order.avgPx)}</td>
                      <td className="exdiv-bg-num">{formatUsdAbs(order.fee)}</td>
                      <td className="exdiv-mono-sub">{order.status}{order.lastError ? `（${order.lastError}）` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </section>

      {/* 区块 9：账户与凭据池管理 */}
      <BitgetKoruAccountsPanel state={state} vm={vm} />
    </div>
  );
}
