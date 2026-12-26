import {
  Download,
  GitBranch,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Wallet,
} from 'lucide-react';
import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api.ts';
import { clock, stamp } from '../labels.ts';
import { formatBridgeQty } from '../../../src/service/analytics/external-arb/types.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import {
  ANALYTICS_REFRESH_MS,
  ANALYTICS_TIMEOUT_MS,
  COMPLETENESS_LABELS,
  COMPLETENESS_TONES,
  MARTINGALE_RISK_LABELS,
  MARTINGALE_RISK_TONES,
  QUALITY_LABELS,
  analyticsExportFilename,
  analyticsExportUrl,
  analyticsExternalArbPath,
  formatInt,
  formatLeverageMultiple,
  formatQty,
  formatSignedQty,
  formatSignedUsd,
  formatUsd,
  summarizeCalibrationCounts,
  valueTone,
  type ExternalArbCalibrationSummary,
  type ExternalArbRange,
  type ExternalArbReport,
  type ExternalArbScope,
  type ExternalArbSnapshotNote,
  type ExternalArbVenueBreakdown,
} from './analytics-model.ts';
import {
  DEFAULT_WATCH_WALLET_SCOPES,
  DISCOVERED_KIND_LABELS,
  EXTERNAL_ARB_LOOKBACK_OPTIONS,
  EXTERNAL_ARB_SCOPES,
  LOOKBACK_LABELS,
  SCOPE_LABELS,
  SCOPE_SHORT_LABELS,
  STREAM_STATUS_LABELS,
  buildDeleteWalletPayload,
  buildToggleWalletPayload,
  buildTriggerSyncPayload,
  externalArbWindow,
  streamStatusTone,
  toggleScopeSelection,
  validateWatchWalletDraft,
} from './external-arb-form.ts';

export type ExternalArbTab = 'ant-arb' | 'apyx-onchain-arb' | 'calibration' | 'wallets';

export interface ExternalArbPanelProps {
  range: ExternalArbRange;
  onRangeChange: (range: ExternalArbRange) => void;
  activeTab: ExternalArbTab;
  onTabChange: (tab: ExternalArbTab) => void;
  onExpired: () => void;
  onOverviewRefresh: () => void;
}

const SYNC_POLL_MS = 2_000;

type Stream = ExternalArbReport['syncState']['streams'][number];

function streamCoverage(s: Stream): string {
  if (s.walletFirstMs !== undefined && s.lastSuccessAt) {
    if (s.truncated) return s.cursorBlock ? '回补至区块 ' + s.cursorBlock : '首笔回补中';
    const start = s.walletFirstMs ? '首笔 ' + stamp(s.walletFirstMs) : '未见相关记录';
    return start + ' 至 ' + stamp(s.cursorMs);
  }
  if (s.rhBackfillFrontierMs) return `倒序回补至 ${stamp(s.rhBackfillFrontierMs)}，尚未读完`;
  if (!s.lastSuccessAt || !s.cursorMs || s.status === 'idle') return '—';
  if (s.coveredFromMs) return `${stamp(s.coveredFromMs)} 至 ${stamp(s.cursorMs)}`;
  if (s.venue === 'rh-lighter' && s.strategy === 'ant-arb') return `历史起点至 ${stamp(s.cursorMs)}`;
  return `截至 ${stamp(s.cursorMs)}`;
}

function streamLabel(s: Stream): string {
  if (s.streamKey.startsWith('eth:wallet:')) return 'Ethereum · ' + s.accountRef;
  if (s.streamKey.startsWith('eth:debt:')) return 'Morpho 借还 · ' + s.accountRef;
  if (s.streamKey.startsWith('bsc:wallet:')) return 'BSC / CCIP · ' + s.accountRef;
  if (s.venue !== 'rh-lighter' || s.strategy !== 'ant-arb') return s.streamKey;
  const [, kind, ...parts] = s.streamKey.split(':');
  const ref = parts.pop()?.slice(-6);
  return `Lighter RH · ${parts.join(':')} ${kind === 'trades' ? '成交' : '资金费'} · ${s.accountRef} · ${ref}`;
}

function VenueTable({
  rows,
  emptyText,
  tableAttr,
}: {
  rows: readonly ExternalArbVenueBreakdown[];
  emptyText: string;
  tableAttr: string;
}) {
  return (
    <div className="table-wrap">
      <table className="data an-ext-venue-table" data-ext-venue-table={tableAttr}>
        <thead>
          <tr>
            <th>场所 / 标的</th>
            <th className="num">常规成交</th>
            <th className="num">TWAP 切片</th>
            <th className="num">资金费次</th>
            <th className="num">买入 / 卖出量</th>
            <th className="num">毛盈亏</th>
            <th className="num">手续费</th>
            <th className="num">资金费</th>
            <th className="num">净盈亏</th>
            <th>口径说明</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={10}><TableEmpty>{emptyText}</TableEmpty></td></tr>
          ) : (
            rows.map(row => {
              const grossTone = valueTone(row.grossPnlUsd);
              const fundTone = valueTone(row.fundingUsd);
              const netTone = valueTone(row.netPnlUsd);
              return (
                <tr key={`${row.venue}:${row.symbol}`} data-ext-venue-row={`${row.venue}:${row.symbol}`}>
                  <td>
                    <div className="an-mod-cell">
                      <div className="an-mod-head">
                        <strong>{row.label}</strong>
                        <span className={`an-pill ${row.dataQuality}`}>{QUALITY_LABELS[row.dataQuality]}</span>
                      </div>
                      <span className="an-mod-sub an-mono">
                        {row.symbol}
                        {row.excludedAutomatedFillCount > 0 ? ` · 已剔除自动单 ${row.excludedAutomatedFillCount} 笔` : ''}
                      </span>
                    </div>
                  </td>
                  <td className="num an-mono">{formatInt(row.regularFillCount)}</td>
                  <td className="num an-mono">{formatInt(row.twapFillCount)}</td>
                  <td className="num an-mono">{formatInt(row.fundingCount)}</td>
                  <td className="num an-mono">{formatQty(row.buyQty, row.venue === 'rh-lighter' ? 4 : 2)} / {formatQty(row.sellQty, row.venue === 'rh-lighter' ? 4 : 2)}</td>
                  <td className={`num an-mono ${grossTone === 'up' ? 'an-up' : grossTone === 'down' ? 'an-down' : ''}`}>
                    {formatSignedUsd(row.grossPnlUsd)}
                  </td>
                  <td className="num an-mono">{formatUsd(row.feesUsd)}</td>
                  <td className={`num an-mono ${fundTone === 'up' ? 'an-up' : fundTone === 'down' ? 'an-down' : ''}`}>
                    {formatSignedUsd(row.fundingUsd)}
                  </td>
                  <td className={`num an-mono ${netTone === 'up' ? 'an-up' : netTone === 'down' ? 'an-down' : ''}`}>
                    {formatSignedUsd(row.netPnlUsd)}
                  </td>
                  <td className="an-note-cell">{row.note ?? '—'}</td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}

function CalibrationTablesSection({
  calibration,
  showWhenEmpty,
}: {
  calibration: ExternalArbCalibrationSummary | undefined;
  showWhenEmpty: boolean;
}) {
  const counts = summarizeCalibrationCounts(calibration);
  if (!showWhenEmpty && counts.totalItems === 0) return null;
  const hlRows = calibration?.hyperliquid ?? [];
  const ltRows = calibration?.lighter ?? [];
  const varRows = calibration?.variationalPools ?? [];

  return (
    <div className="an-ext-calib-block" data-ext-calibration-section="">
      {/* 1. Hyperliquid 期现合并净利 vs 单腿 MTM、全子账户树状态与 openOrders 马丁风险标注 */}
      <div className="an-ext-subhead">
        <h3>Hyperliquid 期现合并净利校准、全子账户树（80+ 子号 + HIP-3）与 openOrders 马丁风险</h3>
      </div>
      <div className="table-wrap">
        <table className="data an-ext-calib-table" data-ext-hl-calib-table="">
          <thead>
            <tr>
              <th>观察账户 / 子树状态</th>
              <th className="num">合并净值（含现货/HIP-3）</th>
              <th className="num">期现合并真实净利 (allTime)</th>
              <th className="num">单边永续 MTM (perpAllTime)</th>
              <th>期现幻觉校准</th>
              <th className="num">挂单张数 / 挂单净值比</th>
              <th className="num">潜在总杠杆</th>
              <th>openOrders 马丁风险</th>
            </tr>
          </thead>
          <tbody>
            {hlRows.length === 0 ? (
              <tr><td colSpan={8}><TableEmpty>暂无 Hyperliquid 全子账户树校准与挂单马丁扫描记录</TableEmpty></td></tr>
            ) : (
              hlRows.map(row => {
                const combTone = valueTone(row.combinedAllTimePnlUsd);
                const perpTone = valueTone(row.perpAllTimePnlUsd);
                return (
                  <tr key={row.accountRef} data-ext-hl-calib-row={row.accountRef}>
                    <td>
                      <div className="an-mod-cell">
                        <div className="an-mod-head">
                          <strong className="an-mono">{row.accountRef}</strong>
                          <span className={`an-pill ${COMPLETENESS_TONES[row.completeness]}`} data-ext-hl-tree-badge="">
                            {COMPLETENESS_LABELS[row.completeness]}
                          </span>
                        </div>
                        <span className="an-mod-sub">
                          合并 {row.mergedAccountCount} / {1 + row.subaccountCount} 户（子号 {row.subaccountCount}）
                          {row.failedSubaccountCount > 0 ? ` · 失败 ${row.failedSubaccountCount} 户` : ''}
                          {row.hip3EquityUsd > 0 ? ` · HIP-3 ${formatUsd(row.hip3EquityUsd)}` : ''}
                        </span>
                        {row.incompleteReason ? <span className="an-mod-sub an-down">{row.incompleteReason}</span> : null}
                      </div>
                    </td>
                    <td className="num an-mono">
                      {formatUsd(row.equityUsd)}
                      {row.spotNonStableUsd > 0 ? (
                        <div className="an-mod-sub">现货底仓 {formatUsd(row.spotNonStableUsd)}</div>
                      ) : null}
                    </td>
                    <td className={`num an-mono ${combTone === 'up' ? 'an-up' : combTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.calibratedNetPnlUsd)}
                    </td>
                    <td className={`num an-mono ${perpTone === 'up' ? 'an-up' : perpTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.perpAllTimePnlUsd)}
                    </td>
                    <td className="an-note-cell">
                      {row.spotPerpIllusion ? (
                        <div className="an-mod-cell">
                          <span className="an-pill partial" data-ext-illusion-badge="">Spot-Perp MTM 幻觉已校准</span>
                          <span className="an-mod-sub">
                            消除单腿虚差 {formatSignedUsd(row.mtmIllusionDeltaUsd)}
                            {row.matchedSpotPerpPairs.length > 0
                              ? `（${row.matchedSpotPerpPairs.map(p => `${p.spotCoin}↔${p.perpCoin}`).join('、')}）`
                              : ''}
                          </span>
                        </div>
                      ) : (
                        <span className="an-muted">无期现单腿幻觉</span>
                      )}
                    </td>
                    <td className="num an-mono">
                      {formatInt(row.openOrderCount)} 张 / {formatLeverageMultiple(row.restingOrderMultiple)}
                    </td>
                    <td className="num an-mono">{formatLeverageMultiple(row.potentialLeverage)}</td>
                    <td>
                      <span
                        className={`an-pill ${MARTINGALE_RISK_TONES[row.martingaleRisk]}`}
                        data-ext-martingale-badge={row.martingaleRisk}
                      >
                        {MARTINGALE_RISK_LABELS[row.martingaleRisk]}
                      </span>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 2. Lighter 全子账户树 (2^48 - k) 合并与 trade_pnl / staking_pnl 剥离及公开池还原 */}
      <div className="an-ext-subhead">
        <h3>Lighter 全子账户树（2^48 - k）合并、纯交易 vs LIT 质押 PnL 剥离与公开池净利还原</h3>
      </div>
      <div className="table-wrap">
        <table className="data an-ext-calib-table" data-ext-lt-calib-table="">
          <thead>
            <tr>
              <th>观察账户 / 子树状态</th>
              <th className="num">全树净值</th>
              <th className="num">主号纯交易 PnL</th>
              <th className="num">2^48-k 子号交易 PnL</th>
              <th className="num">全树纯交易 (trade_pnl)</th>
              <th className="num">LIT 质押波动 (staking_pnl)</th>
              <th className="num">公开池还原净利 (type=2/3)</th>
              <th>反赌狗诊断</th>
            </tr>
          </thead>
          <tbody>
            {ltRows.length === 0 ? (
              <tr><td colSpan={8}><TableEmpty>暂无 Lighter 全子账户树与 /api/v1/pnl 剥离校准记录</TableEmpty></td></tr>
            ) : (
              ltRows.map(row => {
                const mainTone = valueTone(row.mainTradePnlUsd);
                const subTone = valueTone(row.subaccountTradePnlUsd);
                const mergedTone = valueTone(row.mergedTradePnlUsd);
                const stakeTone = valueTone(row.mergedStakingPnlUsd);
                const poolTone = valueTone(row.restoredPublicPoolNetPnlUsd);
                return (
                  <tr key={row.accountRef} data-ext-lt-calib-row={row.accountRef}>
                    <td>
                      <div className="an-mod-cell">
                        <div className="an-mod-head">
                          <strong className="an-mono">{row.accountRef}</strong>
                          <span className={`an-pill ${COMPLETENESS_TONES[row.completeness]}`} data-ext-lt-tree-badge="">
                            {COMPLETENESS_LABELS[row.completeness]}
                          </span>
                        </div>
                        <span className="an-mod-sub">
                          主号 {row.mainAccountCount} · 2^48-k 子号 {row.subaccountCount}
                          {row.publicPoolCount > 0 ? ` · 公开池 ${row.publicPoolCount}` : ''}
                          {row.excludedZeroAddressCount > 0 ? ` · 已剔除零地址 ${row.excludedZeroAddressCount}` : ''}
                        </span>
                        {row.incompleteReason ? <span className="an-mod-sub an-down">{row.incompleteReason}</span> : null}
                      </div>
                    </td>
                    <td className="num an-mono">{formatUsd(row.totalEquityUsd)}</td>
                    <td className={`num an-mono ${mainTone === 'up' ? 'an-up' : mainTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.mainTradePnlUsd)}
                    </td>
                    <td className={`num an-mono ${subTone === 'up' ? 'an-up' : subTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.subaccountTradePnlUsd)}
                    </td>
                    <td className={`num an-mono ${mergedTone === 'up' ? 'an-up' : mergedTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.mergedTradePnlUsd)}
                    </td>
                    <td className={`num an-mono ${stakeTone === 'up' ? 'an-up' : stakeTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.mergedStakingPnlUsd)}
                    </td>
                    <td className={`num an-mono ${poolTone === 'up' ? 'an-up' : poolTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(row.restoredPublicPoolNetPnlUsd)}
                      {row.rawPublicPoolEndTvlUsd !== null ? (
                        <div className="an-mod-sub">日末 TVL {formatUsd(row.rawPublicPoolEndTvlUsd)}</div>
                      ) : null}
                    </td>
                    <td className="an-note-cell">
                      {row.subaccountLossConcealment ? (
                        <span className="an-pill danger" data-ext-lt-conceal-badge="">拦截子号藏巨亏陷阱</span>
                      ) : (row.mergedTradePnlUsd ?? 0) > 0 && (row.mergedStakingPnlUsd ?? 0) < 0 ? (
                        <span className="an-pill partial">纯交易盈利 · 质押币浮亏已剥离</span>
                      ) : (
                        <span className="an-muted">全树一致</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* 3. Variational (Omni) EIP-1167 SettlementPool 自动发现与 Core OLP Vault 跨所结算闭环 */}
      <div className="an-ext-subhead">
        <h3>Variational (Omni) EIP-1167 专属 SettlementPool 自动发现与跨所资金流闭环</h3>
      </div>
      <div className="table-wrap">
        <table className="data an-ext-calib-table" data-ext-var-pool-table="">
          <thead>
            <tr>
              <th>交易员 / 专属 SettlementPool</th>
              <th>同步完整度</th>
              <th className="num">USDC 充值 / 提现</th>
              <th className="num">OLP 结算流入 / 流出</th>
              <th className="num">OLP 结算净额</th>
              <th className="num">池内估算留存</th>
              <th className="num">HL+LT↔Var 跨所闭环净额</th>
            </tr>
          </thead>
          <tbody>
            {varRows.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>尚未在 Arbitrum Settlement Pool Factory 发现关联观察地址的专属 EIP-1167 结算池</TableEmpty></td></tr>
            ) : (
              varRows.map(pool => {
                const olpTone = valueTone(pool.olpNetSettlementUsdc);
                const loopTone = valueTone(pool.crossVenueClosedLoopNetUsd);
                return (
                  <tr key={`${pool.traderRef}:${pool.maskedPoolAddress}`} data-ext-var-pool-row={pool.maskedPoolAddress}>
                    <td>
                      <div className="an-mod-cell">
                        <div className="an-mod-head">
                          <strong className="an-mono" data-ext-var-pool-addr="">{pool.maskedPoolAddress}</strong>
                          <span className="an-pill paper">EIP-1167 克隆池</span>
                        </div>
                        <span className="an-mod-sub an-mono">
                          交易员 {pool.traderRef} · 创建块 #{formatInt(pool.createdBlock)} · {formatInt(pool.txCount)} 笔流水
                        </span>
                        {pool.incompleteReason ? <span className="an-mod-sub an-down">{pool.incompleteReason}</span> : null}
                      </div>
                    </td>
                    <td>
                      <span className={`an-pill ${COMPLETENESS_TONES[pool.completeness]}`}>
                        {COMPLETENESS_LABELS[pool.completeness]}
                      </span>
                    </td>
                    <td className="num an-mono">
                      {formatUsd(pool.userDepositUsdc)} / {formatUsd(pool.userWithdrawUsdc)}
                    </td>
                    <td className="num an-mono">
                      {formatUsd(pool.olpSettleInUsdc)} / {formatUsd(pool.olpSettleOutUsdc)}
                    </td>
                    <td className={`num an-mono ${olpTone === 'up' ? 'an-up' : olpTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(pool.olpNetSettlementUsdc)}
                    </td>
                    <td className="num an-mono">{formatUsd(pool.estimatedPoolBalanceUsdc)}</td>
                    <td className={`num an-mono ${loopTone === 'up' ? 'an-up' : loopTone === 'down' ? 'an-down' : ''}`}>
                      {formatSignedUsd(pool.crossVenueClosedLoopNetUsd)}
                      {pool.crossVenueClosedLoopNetUsd !== null && pool.crossVenueCompleteness === 'incomplete' ? (
                        <div className="an-mod-sub">跨所含未完子树</div>
                      ) : null}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SnapshotTable({
  snapshots,
  title,
}: {
  snapshots: readonly ExternalArbSnapshotNote[];
  title: string;
}) {
  if (snapshots.length === 0) return null;
  return (
    <>
      <div className="an-ext-subhead">
        <h3>{title}（只读参考快照，不并入已实现合计）</h3>
      </div>
      <div className="table-wrap">
        <table className="data an-ext-stream-table">
          <thead>
            <tr>
              <th>场所</th>
              <th>账户</th>
              <th>标的 / 指标</th>
              <th className="num">当前持仓</th>
              <th className="num">快照已实现</th>
              <th className="num">快照未实现</th>
              <th>采集时间</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {snapshots.map((snap, idx) => (
              <tr key={`${snap.venue}:${snap.accountRef}:${snap.symbol}:${idx}`}>
                <td>{snap.venue}</td>
                <td className="an-mono">{snap.accountRef}</td>
                <td className="an-mono">{snap.symbol}</td>
                <td className="num an-mono">{snap.positionQty ?? '—'}</td>
                <td className="num an-mono">{formatSignedUsd(snap.realizedPnlUsd)}</td>
                <td className="num an-mono">{formatSignedUsd(snap.unrealizedPnlUsd)}</td>
                <td className="an-mono">{clock(snap.observedAt)}</td>
                <td className="an-note-cell">{snap.note ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export const ExternalArbPanel = memo(function ExternalArbPanel({
  range,
  onRangeChange,
  activeTab,
  onTabChange,
  onExpired,
  onOverviewRefresh,
}: ExternalArbPanelProps) {
  const selected = range === 'all' ? range : range.slice(0, -1);
  const { lookbackDays } = externalArbWindow(selected);
  const [addrInput, setAddrInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [scopeInput, setScopeInput] = useState<ExternalArbScope[]>([...DEFAULT_WATCH_WALLET_SCOPES]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err' | 'sync'; text: string } | null>(null);

  const actionLockRef = useRef(false);
  const mountedRef = useRef(true);
  const prevInProgressRef = useRef(false);
  const lastSuccessAtRef = useRef<number | null>(null);
  const seenInitialSyncRef = useRef(false);
  const pendingSyncRefreshRef = useRef<number | null>(null);
  const overviewRefreshRef = useRef(onOverviewRefresh);
  overviewRefreshRef.current = onOverviewRefresh;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const path = analyticsExternalArbPath(range);
  // 同步中缩短同一订阅的间隔，前台恢复仍由共享读取层发起一次。
  const [syncPath, setSyncPath] = useState<string | null>(null);
  const res = useLiveResource<ExternalArbReport>(path, {
    intervalMs: syncPath === path ? SYNC_POLL_MS : ANALYTICS_REFRESH_MS,
    timeoutMs: ANALYTICS_TIMEOUT_MS,
    onExpired,
  });
  const { data, status, error, refresh } = res;

  const inProgress = Boolean(data?.syncState.inProgress);
  const lastSuccessAt = data?.syncState.lastSuccessAt ?? null;

  useEffect(() => {
    if (!data) return;
    const prevInProgress = prevInProgressRef.current;
    const prevSuccessAt = lastSuccessAtRef.current;
    prevInProgressRef.current = inProgress;
    lastSuccessAtRef.current = lastSuccessAt;

    if (!seenInitialSyncRef.current) {
      seenInitialSyncRef.current = true;
      return;
    }

    const finishedProgress = prevInProgress && !inProgress;
    const pending = pendingSyncRefreshRef.current;
    const manualDone = pending !== null && !inProgress && (data.syncState.lastRunAt ?? 0) >= pending;
    if (manualDone) {
      pendingSyncRefreshRef.current = null;
      setFeedback(prev => prev?.kind === 'sync'
        ? { kind: 'sync', text: '本轮同步已结束。各来源的覆盖范围见「观察地址与同步」。' }
        : prev);
    }
    const advancedSuccess = lastSuccessAt !== null && lastSuccessAt !== prevSuccessAt;
    if (manualDone || (pending === null && !inProgress && (finishedProgress || advancedSuccess))) {
      overviewRefreshRef.current();
    }
  }, [data, inProgress, lastSuccessAt]);

  useEffect(() => { setSyncPath(inProgress ? path : null); }, [inProgress, path]);

  const handleSync = async () => {
    if (actionLockRef.current || inProgress) return;
    actionLockRef.current = true;
    setBusyAction('sync');
    setFeedback(null);
    try {
      const payload = buildTriggerSyncPayload(lookbackDays, 'all');
      const reply = await api<{ startedAt: number }>('/api/analytics/external-arb/sync', { body: payload });
      if (!mountedRef.current) return;
      pendingSyncRefreshRef.current = reply.startedAt;
      setFeedback({ kind: 'sync', text: `已触发外部套利后台同步。钱包从首笔续查，交易所回看${LOOKBACK_LABELS[lookbackDays]}。完成后自动刷新汇总。` });
      await refresh();
    } catch (err) {
      pendingSyncRefreshRef.current = null;
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      const msg = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : '触发同步失败');
      setFeedback({ kind: 'err', text: msg });
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleAddWallet = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (actionLockRef.current) return;
    const validation = validateWatchWalletDraft({
      address: addrInput,
      label: labelInput,
      scopes: scopeInput,
    });
    if (!validation.ok) {
      setFeedback({ kind: 'err', text: validation.error });
      return;
    }
    actionLockRef.current = true;
    setBusyAction('add-wallet');
    setFeedback(null);
    try {
      await api('/api/analytics/external-arb/wallets', { body: validation.payload });
      if (!mountedRef.current) return;
      setAddrInput('');
      setLabelInput('');
      setScopeInput([...DEFAULT_WATCH_WALLET_SCOPES]);
      setFeedback({ kind: 'ok', text: '已添加只读观察地址，下轮自动同步将拉取历史记录。也可点击「立即同步」。' });
      await refresh();
      if (mountedRef.current) overviewRefreshRef.current();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      const msg = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : '添加观察地址失败');
      setFeedback({ kind: 'err', text: msg });
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleToggleWallet = async (id: string, nextEnabled: boolean) => {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setBusyAction(`toggle:${id}`);
    setFeedback(null);
    try {
      await api('/api/analytics/external-arb/wallets/update', {
        body: buildToggleWalletPayload(id, nextEnabled),
      });
      if (!mountedRef.current) return;
      await refresh();
      if (mountedRef.current) overviewRefreshRef.current();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      const msg = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : '更新观察地址状态失败');
      setFeedback({ kind: 'err', text: msg });
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleDeleteWallet = async (id: string) => {
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    setBusyAction(`delete:${id}`);
    setFeedback(null);
    try {
      await api('/api/analytics/external-arb/wallets/delete', {
        body: buildDeleteWalletPayload(id),
      });
      if (!mountedRef.current) return;
      setFeedback({ kind: 'ok', text: '已移除该只读观察地址并级联清理其专属缓存。' });
      await refresh();
      if (mountedRef.current) overviewRefreshRef.current();
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      const msg = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : '删除观察地址失败');
      setFeedback({ kind: 'err', text: msg });
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const syncState = data?.syncState;
  const auto = syncState?.auto;
  const calibCounts = summarizeCalibrationCounts(data?.calibration);
  const warnings = (
    activeTab === 'wallets' || activeTab === 'calibration'
      ? data?.warnings
      : data?.warningsByStrategy?.[activeTab] ?? data?.warnings
  ) ?? [];
  const statusPill = !data
    ? { cls: 'unavailable', text: '加载中' }
    : !syncState?.available
      ? { cls: 'danger', text: '隔离库降级' }
      : syncState.inProgress
        ? { cls: 'paper', text: '同步中…' }
        : warnings.length > 0
          ? { cls: 'partial', text: `有 ${warnings.length} 项口径提示` }
          : syncState.lastSuccessAt
            ? { cls: 'complete', text: `上次同步 ${clock(syncState.lastSuccessAt)}` }
            : { cls: 'unavailable', text: '尚未同步' };

  return (
    <section className="panel" data-external-arb-panel="">
      <header className="panel-heading">
        <h2>
          <GitBranch size={15} aria-hidden="true" />
          外部与链上套利深度拆解（ANT 跨场所 / Apyx 链上+STRC 对冲）
          <span className={`an-pill ${statusPill.cls}`} data-ext-sync-pill="">{statusPill.text}</span>
        </h2>
        <div className="an-panel-actions">
          <label className="muted" htmlFor="an-ext-lookback">统计与导出</label>
          <select
            id="an-ext-lookback"
            className="an-ext-select"
            value={selected}
            disabled={busyAction !== null}
            onChange={e => onRangeChange(externalArbWindow(e.target.value).range)}
            data-ext-lookback=""
          >
            <option value="7">近 7 天</option>
            {EXTERNAL_ARB_LOOKBACK_OPTIONS.map(days => (
              <option key={days} value={days}>{LOOKBACK_LABELS[days]}</option>
            ))}
            <option value="all">全部已同步</option>
          </select>
          <button
            type="button"
            className="button secondary"
            disabled={!syncState?.available || inProgress || busyAction !== null}
            onClick={() => void handleSync()}
            data-ext-sync-btn=""
          >
            <RefreshCw size={13} aria-hidden="true" />
            {inProgress || busyAction === 'sync' ? '同步中…' : `同步钱包全历史 · 交易所 ${lookbackDays} 天`}
          </button>
          <a
            className="an-export-btn"
            href={analyticsExportUrl('external-arb', range, 'csv')}
            download={analyticsExportFilename('external-arb', range, 'csv')}
            data-export-link="external-arb-csv"
          >
            <Download size={13} aria-hidden="true" />套利 CSV
          </a>
          <a
            className="an-export-btn"
            href={analyticsExportUrl('external-arb', range, 'json')}
            download={analyticsExportFilename('external-arb', range, 'json')}
            data-export-link="external-arb-json"
          >
            <Download size={13} aria-hidden="true" />套利 JSON
          </a>
        </div>
      </header>

      <div className="an-ext-body">
        {!data ? (
          status === 'error' || status === 'offline' ? (
            <StatePanel kind="error" title="外部套利分析读取失败" detail={error?.message ?? '网络离线'}>
              <button type="button" className="button primary" onClick={() => void refresh()}>重试读取</button>
            </StatePanel>
          ) : (
            <StatePanel kind="loading" title="正在读取外部与链上套利本地缓存…" />
          )
        ) : (
          <>
            <div className="an-ext-toolbar">
              <div className="an-ext-tabs" role="tablist" aria-label="外部与链上套利视角">
                <button
                  type="button"
                  role="tab"
                  className={`an-ext-tab${activeTab === 'ant-arb' ? ' active' : ''}`}
                  aria-selected={activeTab === 'ant-arb'}
                  data-ext-tab="ant-arb"
                  onClick={() => onTabChange('ant-arb')}
                >
                  ANT 跨场所
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`an-ext-tab${activeTab === 'apyx-onchain-arb' ? ' active' : ''}`}
                  aria-selected={activeTab === 'apyx-onchain-arb'}
                  data-ext-tab="apyx-onchain-arb"
                  onClick={() => onTabChange('apyx-onchain-arb')}
                >
                  Apyx 链上 + STRC 对冲
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`an-ext-tab${activeTab === 'calibration' ? ' active' : ''}`}
                  aria-selected={activeTab === 'calibration'}
                  data-ext-tab="calibration"
                  onClick={() => onTabChange('calibration')}
                >
                  反赌狗校准与跨所池{calibCounts.totalItems > 0 ? `（${calibCounts.totalItems}）` : ''}
                </button>
                <button
                  type="button"
                  role="tab"
                  className={`an-ext-tab${activeTab === 'wallets' ? ' active' : ''}`}
                  aria-selected={activeTab === 'wallets'}
                  data-ext-tab="wallets"
                  onClick={() => onTabChange('wallets')}
                >
                  观察地址与同步（{data.watchWallets.length + data.discoveredSources.length}）
                </button>
              </div>
              <span className="an-muted an-mono" data-ext-auto-sync="">
                {auto ? '后台每 10 分钟自动同步' : '自动同步未运行'}
                {auto?.retrying && ' · 部分来源等待重试'}
                {auto?.nextAt && !inProgress ? ` · 下次 ${clock(auto.nextAt)}` : ''}
              </span>
            </div>

            {feedback ? (
              <div className={`an-ext-feedback ${feedback.kind}`} role="status" data-ext-feedback="">
                {feedback.text}
              </div>
            ) : null}

            {warnings.length > 0 ? (
              <Callout tone="warning">
                <div className="an-ext-warnings" data-ext-warnings="">
                  <strong><ShieldAlert size={13} aria-hidden="true" /> 口径与完整性边界提示</strong>
                  <ul>
                    {warnings.map(w => <li key={w}>{w}</li>)}
                  </ul>
                </div>
              </Callout>
            ) : null}

            {activeTab === 'ant-arb' ? (
              <div data-ext-panel="ant-arb">
                <div className="an-ext-summary-grid">
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">ANT 跨场所净盈亏</span>
                    <span className={`an-ext-stat-val ${valueTone(data.antArb.summary.netPnlUsd)}`}>
                      {formatSignedUsd(data.antArb.summary.netPnlUsd)}
                    </span>
                    <span className="an-ext-stat-sub">口径：{QUALITY_LABELS[data.antArb.summary.dataQuality]}</span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">已实现毛盈亏</span>
                    <span className={`an-ext-stat-val ${valueTone(data.antArb.summary.grossPnlUsd)}`}>
                      {formatSignedUsd(data.antArb.summary.grossPnlUsd)}
                    </span>
                    <span className="an-ext-stat-sub">常规 + TWAP 切片汇总</span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">手续费 / 资金费</span>
                    <span className="an-ext-stat-val">
                      {formatUsd(data.antArb.summary.feesUsd)} / {formatSignedUsd(data.antArb.summary.fundingUsd)}
                    </span>
                    <span className="an-ext-stat-sub">资金费为净额（正=收，负=付）</span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">成交笔数（含 TWAP）</span>
                    <span className="an-ext-stat-val">{formatInt(data.antArb.summary.tradeCount)}</span>
                    <span className="an-ext-stat-sub">
                      {[...new Set(data.antArb.venues.filter(v => (v.regularFillCount ?? 0) + (v.twapFillCount ?? 0) > 0)
                        .map(v => v.label))].join('、') || (data.antArb.summary.tradeCount === null ? '成交笔数未核实' : '所选时段暂无成交')}
                    </span>
                  </article>
                </div>

                <div className="an-ext-subhead">
                  <h3>ANT 分场所归因明细</h3>
                </div>
                <VenueTable
                  rows={data.antArb.venues}
                  emptyText="所选时段暂无 ANT 流水。可在「观察地址与同步」核对 Lighter RH、Hyperliquid 钱包或 Binance 只读连接。"
                  tableAttr="ant-arb"
                />
                <SnapshotTable snapshots={data.antArb.snapshots} title="ANT 账户快照" />
              </div>
            ) : null}

            {activeTab === 'apyx-onchain-arb' ? (
              <div data-ext-panel="apyx-onchain-arb">
                <div className="an-ext-summary-grid">
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">Apyx 链上 + STRC 对冲净盈亏</span>
                    <span className={`an-ext-stat-val ${valueTone(data.apyxOnchainArb.summary.netPnlUsd)}`}>
                      {formatSignedUsd(data.apyxOnchainArb.summary.netPnlUsd)}
                    </span>
                    <span className="an-ext-stat-sub">口径：{QUALITY_LABELS[data.apyxOnchainArb.summary.dataQuality]}</span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">已实现毛盈亏（链上+对冲）</span>
                    <span className={`an-ext-stat-val ${valueTone(data.apyxOnchainArb.summary.grossPnlUsd)}`}>
                      {formatSignedUsd(data.apyxOnchainArb.summary.grossPnlUsd)}
                    </span>
                    <span className="an-ext-stat-sub">
                      已剔除自动执行：链上 {data.apyxOnchainArb.excludedAutomatedTxCount} 笔 · 合约 {data.apyxOnchainArb.excludedAutomatedHedgeCount} 笔
                    </span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">链上 ETH Gas</span>
                    <span className="an-ext-stat-val">
                      {formatQty(data.apyxOnchainArb.totalGasEth, 4)} ETH
                    </span>
                    <span className="an-ext-stat-sub">
                      折合 {formatUsd(data.apyxOnchainArb.totalGasUsd)}（按同步时 ETH 价）
                    </span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">Morpho 已结清利息 · apyUSD / USDC</span>
                    <span className="an-ext-stat-val">
                      {data.apyxOnchainArb.morphoStatus.pendingCount || data.apyxOnchainArb.morphoStatus.pendingWallets ? '待核' :
                        formatUsd(data.apyxOnchainArb.morphoStatus.closedInterestCostUsd)}
                    </span>
                    <span className="an-ext-stat-sub">
                      {data.apyxOnchainArb.morphoStatus.pendingCount
                        ? <>{data.apyxOnchainArb.morphoStatus.pendingCount} 笔待核 · 费用与净额留空</>
                        : data.apyxOnchainArb.morphoStatus.pendingWallets
                          ? <>借还事件未与钱包同步 · 费用与净额留空</>
                          : <>期内借入 {formatUsd(data.apyxOnchainArb.morphoStatus.borrowedUsdc)}
                          {' · '}归还 {formatUsd(data.apyxOnchainArb.morphoStatus.repaidUsdc)}
                          {' · '}结清 {data.apyxOnchainArb.morphoStatus.closedCycles ?? 0} 个周期</>}
                    </span>
                  </article>
                </div>

                {data.apyxOnchainArb.morphoStatus.cycles?.length ? (
                  <details data-ext-debt-cycles="">
                    <summary>查看 Morpho 借还明细（每个钱包按份额归零结算，最多展示 50 个周期）</summary>
                    <div className="table-wrap">
                      <table className="data an-ext-proto-table">
                        <thead><tr>
                          <th>钱包</th><th>首次借入</th><th>结清时间</th>
                          <th className="num">周期借入 (USDC)</th><th className="num">周期归还 (USDC)</th>
                          <th className="num">已结清利息 (USDC)</th>
                        </tr></thead>
                        <tbody>{data.apyxOnchainArb.morphoStatus.cycles.map((cycle, i) => (
                          <tr key={i}>
                            <td>{cycle.wallet}</td><td>{stamp(cycle.openedAt)}</td>
                            <td>{cycle.closedAt ? stamp(cycle.closedAt) : '尚未结清'}</td>
                            <td className="num">{formatQty(cycle.borrowed, 2)}</td>
                            <td className="num">{formatQty(cycle.repaid, 2)}</td>
                            <td className="num">{cycle.interest == null ? '—' : formatQty(cycle.interest, 2)}</td>
                          </tr>
                        ))}</tbody>
                      </table>
                    </div>
                  </details>
                ) : null}
                <div className="an-ext-subhead">
                  <h3>链上协议拆解（Ethereum 与 BSC）</h3>
                  {data.apyxOnchainArb.ccipIsolation.txCount > 0 ? (
                    <span className="an-pill partial" data-ext-ccip-badge="">
                      跨链 {data.apyxOnchainArb.ccipIsolation.txCount} 笔 · 已结转 {data.apyxOnchainArb.ccipIsolation.carriedCount ?? 0} 笔
                      {' '}{formatUsd(data.apyxOnchainArb.ccipIsolation.carriedUsd ?? 0)} 成本
                    </span>
                  ) : null}
                </div>
                <div className="table-wrap">
                  <table className="data an-ext-proto-table" data-ext-proto-table="">
                    <thead>
                      <tr>
                        <th>协议分类</th>
                        <th className="num">交易数</th>
                        <th className="num">USDC/USDT 净流</th>
                        <th className="num">apxUSD 净流</th>
                        <th className="num">apyUSD 净流</th>
                        <th className="num">sUSDat 净流</th>
                        <th className="num">已配对盈亏</th>
                        <th className="num">Gas (ETH)</th>
                        <th>口径说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.apyxOnchainArb.onchainProtocols.length === 0 ? (
                        <tr><td colSpan={9}><TableEmpty>所选窗口内暂无以太坊主网 Apyx/sUSDat 相关链上记录</TableEmpty></td></tr>
                      ) : (
                        data.apyxOnchainArb.onchainProtocols.map(row => {
                          const pnlTone = valueTone(row.matchedRealizedUsd);
                          const flow = row.isolated ? formatBridgeQty : formatSignedQty;
                          return (
                            <tr
                              key={row.protocol}
                              className={row.isolated ? 'an-ext-row-isolated' : undefined}
                              data-ext-proto-row={row.protocol}
                            >
                              <td>
                                <div className="an-mod-head">
                                  <strong>{row.label}</strong>
                                  {row.isolated ? <span className="an-pill partial">跨链隔离</span> : null}
                                </div>
                              </td>
                              <td className="num an-mono">{formatInt(row.txCount)}</td>
                              <td className="num an-mono">{flow(row.usdcNet)}</td>
                              <td className="num an-mono">{flow(row.apxNet)}</td>
                              <td className="num an-mono">{flow(row.apyNet)}</td>
                              <td className="num an-mono">{flow(row.susdatNet)}</td>
                              <td className={`num an-mono ${pnlTone === 'up' ? 'an-up' : pnlTone === 'down' ? 'an-down' : ''}`}>
                                {formatSignedUsd(row.matchedRealizedUsd)}
                              </td>
                              <td className="num an-mono">{row.gasEth > 0 ? formatQty(row.gasEth, 4) : '—'}</td>
                              <td className="an-note-cell">{row.note ?? '—'}</td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>

                <div className="an-ext-subhead">
                  <h3>STRC 对冲腿拆解（Hyperliquid 常规+TWAP / Binance STRCUSDT）</h3>
                </div>
                <VenueTable
                  rows={data.apyxOnchainArb.hedgeVenues}
                  emptyText="所选窗口内暂无外部 STRC 对冲成交记录。"
                  tableAttr="apyx-onchain-arb"
                />
                <SnapshotTable snapshots={data.apyxOnchainArb.snapshots} title="Lighter / Hyperliquid STRC 账户参考快照" />
              </div>
            ) : null}

            {activeTab === 'calibration' ? (
              <div data-ext-panel="calibration">
                <div className="an-ext-summary-grid">
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">HL 全子树期现校准</span>
                    <span className="an-ext-stat-val">{formatInt(calibCounts.hlCount)} 户</span>
                    <span className="an-ext-stat-sub">
                      {data.calibration?.hasSpotPerpIllusion ? '已检出并校准期现单腿 MTM 幻觉' : '并列核验 allTime 与 perpAllTime'}
                    </span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">openOrders 马丁风险扫描</span>
                    <span className={`an-ext-stat-val ${data.calibration?.hasMartingaleCritical ? 'down' : ''}`}>
                      {data.calibration?.hasMartingaleCritical
                        ? '高危马丁警告'
                        : data.calibration?.hasMartingaleWatch
                          ? '观察提示'
                          : '有界正常'}
                    </span>
                    <span className="an-ext-stat-sub">口径：(实仓 + 挂单名义) / 合并净值</span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">Lighter 2^48-k 全树与质押剥离</span>
                    <span className={`an-ext-stat-val ${data.calibration?.hasSubaccountConcealment ? 'down' : ''}`}>
                      {formatInt(calibCounts.lighterCount)} 户
                    </span>
                    <span className="an-ext-stat-sub">
                      {data.calibration?.hasSubaccountConcealment ? '已拦截主号刷胜、子号藏亏陷阱' : '独立拆列 trade_pnl 与 staking_pnl'}
                    </span>
                  </article>
                  <article className="an-ext-stat">
                    <span className="an-ext-stat-label">Variational EIP-1167 结算池</span>
                    <span className="an-ext-stat-val">{formatInt(calibCounts.variationalPoolCount)} 池</span>
                    <span className="an-ext-stat-sub">Arbitrum Factory 自动穿透关联 Core OLP</span>
                  </article>
                </div>
                <CalibrationTablesSection calibration={data.calibration} showWhenEmpty={true} />
              </div>
            ) : null}

            {activeTab === 'wallets' ? (
              <div data-ext-panel="wallets">
                <div className="an-ext-subhead">
                  <h3><Wallet size={14} aria-hidden="true" /> 已自动发现的只读数据源</h3>
                  <span className="an-muted">
                    已自动剔除平台自动化执行钱包 {data.excludedAutomatedWalletCount} 个（避免与自动化模块重复记账）
                  </span>
                </div>
                {data.discoveredSources.length === 0 ? (
                  <p className="an-muted">暂无自动发现源；可在「资产」页配置只读交易所/EVM 钱包，或在下方手动添加只读观察地址。</p>
                ) : (
                  <div className="an-ext-discovered-grid" data-ext-discovered="">
                    {data.discoveredSources.map((src, idx) => (
                      <div className="an-ext-source-card" key={`${src.kind}:${src.maskedRef}:${idx}`}>
                        <div className="an-ext-source-head">
                          <span className="an-ext-source-title">{src.label}</span>
                          <span className="an-pill complete">{DISCOVERED_KIND_LABELS[src.kind]}</span>
                        </div>
                        <span className="an-ext-source-meta">{src.maskedRef} · {src.scopes.join(' / ')}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="an-ext-subhead">
                  <h3>添加外部只读观察地址（仅公开地址，绝不输入私钥）</h3>
                </div>
                <form className="an-ext-form" onSubmit={event => void handleAddWallet(event)} data-ext-wallet-form="">
                  <div className="an-ext-form-grid">
                    <div className="an-ext-field">
                      <label htmlFor="an-ext-addr">EVM 公开地址（0x 开头 40 位十六进制）</label>
                      <input
                        id="an-ext-addr"
                        type="text"
                        className="an-ext-input"
                        placeholder="0x..."
                        autoComplete="off"
                        spellCheck={false}
                        value={addrInput}
                        onChange={e => setAddrInput(e.target.value)}
                        data-ext-addr-input=""
                      />
                    </div>
                    <div className="an-ext-field">
                      <label htmlFor="an-ext-label">备注名称（1–40 字符）</label>
                      <input
                        id="an-ext-label"
                        type="text"
                        className="an-ext-input an-ext-input-text"
                        placeholder="如：链上套利主地址"
                        maxLength={40}
                        value={labelInput}
                        onChange={e => setLabelInput(e.target.value)}
                        data-ext-label-input=""
                      />
                    </div>
                  </div>
                  <div className="an-ext-scopes-row">
                    <div className="an-ext-checks" role="group" aria-label="同步数据源范围">
                      {EXTERNAL_ARB_SCOPES.map(scope => (
                        <label key={scope} className="an-ext-check">
                          <input
                            type="checkbox"
                            checked={scopeInput.includes(scope)}
                            onChange={() => setScopeInput(prev => toggleScopeSelection(prev, scope))}
                            data-ext-scope-check={scope}
                          />
                          {SCOPE_LABELS[scope]}
                        </label>
                      ))}
                    </div>
                    <button
                      type="submit"
                      className="button primary"
                      disabled={!syncState?.available || busyAction !== null}
                      data-ext-add-btn=""
                    >
                      <Plus size={13} aria-hidden="true" />
                      {busyAction === 'add-wallet' ? '提交中…' : '添加只读观察地址'}
                    </button>
                  </div>
                </form>

                <div className="an-ext-subhead">
                  <h3>手动只读观察地址列表（{data.watchWallets.length} / 20）</h3>
                </div>
                <div className="table-wrap">
                  <table className="data an-ext-wallet-table" data-ext-wallet-table="">
                    <thead>
                      <tr>
                        <th>脱敏地址</th>
                        <th>备注名称</th>
                        <th>同步范围</th>
                        <th>状态</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.watchWallets.length === 0 ? (
                        <tr><td colSpan={5}><TableEmpty>尚未添加手动只读观察地址</TableEmpty></td></tr>
                      ) : (
                        data.watchWallets.map(w => (
                          <tr key={w.id} data-ext-wallet-row={w.id}>
                            <td className="an-mono">{w.maskedAddress}</td>
                            <td>{w.label}</td>
                            <td>
                              <div className="an-ext-scope-tags">
                                {w.scopes.map(s => (
                                  <span key={s} className="an-pill">{SCOPE_SHORT_LABELS[s]}</span>
                                ))}
                              </div>
                            </td>
                            <td>
                              <span className={`an-pill ${w.enabled ? 'complete' : 'unavailable'}`}>
                                {w.enabled ? '启用' : '已停用'}
                              </span>
                            </td>
                            <td>
                              <div className="an-ext-action-group">
                                <button
                                  type="button"
                                  className="an-ext-mini-btn"
                                  disabled={busyAction !== null}
                                  onClick={() => void handleToggleWallet(w.id, !w.enabled)}
                                  data-ext-wallet-toggle={w.id}
                                >
                                  {w.enabled ? '停用' : '启用'}
                                </button>
                                <button
                                  type="button"
                                  className="an-ext-mini-btn danger"
                                  disabled={busyAction !== null}
                                  onClick={() => void handleDeleteWallet(w.id)}
                                  data-ext-wallet-delete={w.id}
                                >
                                  <Trash2 size={11} aria-hidden="true" /> 删除
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <CalibrationTablesSection calibration={data.calibration} showWhenEmpty={false} />

                <div className="an-ext-subhead">
                  <h3>各数据源同步状态（{data.syncState.streams.length} 条流）</h3>
                </div>
                <div className="table-wrap">
                  <table className="data an-ext-stream-table" data-ext-stream-table="">
                    <thead>
                      <tr>
                        <th>同步流</th>
                        <th>状态</th>
                        <th className="num">记录数</th>
                        <th>最近成功</th>
                        <th>覆盖范围 / 进度（本地时间）</th>
                        <th>说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.syncState.streams.length === 0 ? (
                        <tr><td colSpan={6}><TableEmpty>暂无同步记录。启用数据源后，可等待后台同步或点击「立即同步」。</TableEmpty></td></tr>
                      ) : (
                        data.syncState.streams.map(s => (
                          <tr key={s.streamKey} data-ext-stream-row={s.streamKey}>
                            <td className="an-mono">{streamLabel(s)}</td>
                            <td>
                              <span className={`an-pill ${streamStatusTone(s.status)}`}>
                                {STREAM_STATUS_LABELS[s.status]}
                              </span>
                            </td>
                            <td className="num an-mono">{formatInt(s.recordCount)}</td>
                            <td className="an-mono">{stamp(s.lastSuccessAt)}</td>
                            <td className="an-mono">{streamCoverage(s)}</td>
                            <td className="an-note-cell">
                              {s.errorSummary ?? (s.truncated ? '历史未读完' : s.status === 'ok' ? '正常' : '—')}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
});
