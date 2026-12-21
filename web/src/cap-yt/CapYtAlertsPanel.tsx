// Cap YT 飞书监控与告警直展面板（挂载在 #/cap-yt/alerts，docs/cap-yt.md）。
// 遵循 L089：轮询订阅（enabled: tab === 'alerts'）、写操作并发锁、编辑器草稿与 baseRevision 乐观锁均托管在父页，切离即停轮询、切回保留编辑与在途保存态；零内联样式，严格 CSP。
import {
  countActiveCapYtAlertRules,
  type CapYtAlertConfig,
  type CapYtAlertsView,
} from '../../../src/cap-yt/alerts.ts';
import type { CapYtAlertsSummary } from '../../../src/cap-yt/model.ts';
import {
  capYtAlertDeliveredLabel,
  capYtAlertDeliveredTone,
  capYtAlertDraftDirty,
  capYtAlertKindLabel,
  capYtAlertSeverityLabel,
  capYtAlertSeverityTone,
  type CapYtAlertDraft,
} from './cap-yt-alerts-form.ts';
import { fmtCompactNum, fmtDateTime } from './cap-yt-form.ts';
import { TableEmpty } from '../StateViews.tsx';
import type { LiveResource } from '../use-live-resource.ts';

export interface CapYtAlertEditorState {
  baseRevision: number;
  baseConfig: CapYtAlertConfig;
  draft: CapYtAlertDraft;
}

export interface CapYtAlertNotice {
  tone: 'info' | 'error';
  text: string;
}

interface Props {
  alerts: Pick<LiveResource<CapYtAlertsView>, 'data' | 'error' | 'status'>;
  summary?: CapYtAlertsSummary;
  editor: CapYtAlertEditorState | null;
  staleConflict: boolean;
  saving: boolean;
  reloading: boolean;
  testing: boolean;
  notice: CapYtAlertNotice | null;
  onDraftChange: (next: CapYtAlertDraft) => void;
  onRevert: () => void;
  onSave: () => void;
  onReload: () => void;
  onSendTest: () => void;
}

function fmtAlertMetric(
  kind: CapYtAlertsView['history'][number]['kind'],
  value: number | null,
  threshold: number | null = null,
): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (
    kind === 'implied_apy_high'
    || kind === 'implied_apy_low'
    || kind === 'underlying_apy_high'
    || kind === 'underlying_apy_low'
    || kind === 'dump_pump_negative_premium'
  ) {
    return `${value.toFixed(2)}%`;
  }
  if (kind === 'dump_high_positive_funding') {
    return `${value.toFixed(1)}%`;
  }
  if (kind === 'dump_upbit_bid_wall_drop') {
    const isPct = (threshold !== null && threshold <= 100) || (threshold === null && value <= 100);
    return isPct ? `${value.toFixed(1)}%` : `$${fmtCompactNum(value, 2)}`;
  }
  if (kind === 'morpho_new_market' || kind === 'morpho_liquidity_active') {
    return `$${fmtCompactNum(value, 2)}`;
  }
  if (kind === 'dump_upbit_deposit_tx' || kind === 'dump_upbit_round_total' || kind === 'dump_safe_outflow') {
    return `${fmtCompactNum(value, 2)} CAP`;
  }
  if (kind === 'dump_eth_gas_funded') {
    return `${value.toFixed(4)} ETH`;
  }
  if (kind === 'dump_multi_wallet_split') {
    return `${Math.round(value)} 仓`;
  }
  return `${fmtCompactNum(value, 2)} PT`;
}

export function CapYtAlertsPanel({
  alerts,
  summary,
  editor,
  staleConflict,
  saving,
  reloading,
  testing,
  notice,
  onDraftChange,
  onRevert,
  onSave,
  onReload,
  onSendTest,
}: Props) {
  const data = alerts.data;
  const dirty = editor !== null && capYtAlertDraftDirty(editor.draft, editor.baseConfig);
  const remoteChanged = Boolean(editor && data && data.revision > editor.baseRevision);
  const setDraft = onDraftChange;

  const effectiveConfig = data && (!editor || data.revision >= editor.baseRevision) ? data.config : editor?.baseConfig;
  const effectiveEnabled = effectiveConfig ? effectiveConfig.enabled : (summary?.enabled ?? false);
  const effectiveScanOk = data
    ? (
      (!data.scan.ptActive || data.scan.ptOk)
      && (!data.scan.morphoCreateActive || data.scan.morphoCreateOk)
      && (!data.scan.capDumpActive || data.scan.capDumpOk)
    )
    : (summary?.scanOk ?? true);
  const activeCount = effectiveConfig ? countActiveCapYtAlertRules(effectiveConfig) : (summary?.activeRuleCount ?? 0);
  const draft = editor?.draft ?? null;
  const inputsDisabled = saving || reloading || Boolean(data && !data.storageAvailable);
  const disableSave = !data || !data.storageAvailable || saving || reloading || !dirty;

  return <section className="panel capyt-panel capyt-alerts-panel" aria-label="飞书监控与告警">
    <div className="section-head">
      <div className="capyt-alerts-title">
        <h2>飞书监控与告警</h2>
        <span className="capyt-meta">Morpho 借贷池、PT 大额买入、Pendle APY 及主力充 Upbit 进度 / 开砸前兆 / 盘面异动时推送飞书</span>
      </div>
      <div className="capyt-alerts-summary-right">
        <span className={`capyt-pill ${effectiveEnabled ? (effectiveScanOk ? 'ok' : 'err') : 'muted'}`}>
          {effectiveEnabled
            ? (effectiveScanOk ? `已开启 · ${activeCount} 项` : '已开启 · 扫描异常')
            : '未开启'}
        </span>
      </div>
    </div>

    <div className="capyt-alerts-body">
      {alerts.error ? <p className="capyt-note err" role="status">读取告警设置失败：{alerts.error.message}</p> : null}
      {data && !data.storageAvailable ? (
        <p className="capyt-note err">{data.storageError ?? '本地库不可用，暂无法保存设置。'}</p>
      ) : null}
      {data && !data.robotAvailable ? (
        <p className="capyt-meta">
          未配置飞书监控机器人（<code>secrets.json</code> 缺 <code>feishuMonitor</code> 或 <code>feishu</code>），触发告警仅记录在下方历史中、不推送飞书。
        </p>
      ) : null}
      {(remoteChanged && dirty) || staleConflict ? (
        <p className="capyt-note err" role="status">告警配置已在别处更新，请先载入最新设置再保存。</p>
      ) : null}

      {draft ? <>
        <div className="capyt-alerts-toggles">
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.enabled}
              onChange={e => setDraft({ ...draft, enabled: e.target.checked })}
            />
            <span>启用飞书告警{data?.robotName ? `（推送到 ${data.robotName}）` : ''}</span>
          </label>
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.morphoNewMarketEnabled}
              onChange={e => setDraft({ ...draft, morphoNewMarketEnabled: e.target.checked })}
            />
            <span>发现新 Morpho PT-stcUSD 借贷池时提醒</span>
          </label>
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.dumpEthGasFundedEnabled}
              onChange={e => setDraft({ ...draft, dumpEthGasFundedEnabled: e.target.checked })}
            />
            <span>休眠分仓转入 ETH Gas 时提醒</span>
          </label>
          <label className="capyt-check">
            <input
              type="checkbox"
              disabled={inputsDisabled}
              checked={draft.notifyRecovery}
              onChange={e => setDraft({ ...draft, notifyRecovery: e.target.checked })}
            />
            <span>退出告警区间后推送恢复通知</span>
          </label>
        </div>

        {data && (data.scan.ptActive || data.scan.morphoCreateActive || data.scan.capDumpActive) ? (
          <div className="capyt-pills" role="status" aria-label="链上事件扫描状态">
            {data.scan.ptActive ? <>
              <span className={`capyt-pill ${data.scan.ptOk ? 'ok' : 'err'}`} title={data.scan.ptError ?? undefined}>
                PT 买入扫描：{data.scan.ptOk ? '正常' : (data.scan.ptError ?? '异常')}
              </span>
              <span className="capyt-pill muted">
                已扫区块 {data.scan.ptLastScannedBlock ? `#${data.scan.ptLastScannedBlock}` : '等待基线'}
              </span>
              {data.scan.ptOk && data.scan.ptLastScannedBlock !== null && !alerts.error
                ? <span className="capyt-pill muted">
                    近 5 分钟净买 {fmtCompactNum(data.scan.window5mBoughtPt, 1)} PT（{data.scan.window5mTxCount} 笔）
                  </span>
                : <span className="capyt-pill err">
                    {!alerts.error && data.scan.window5mBoughtPt > 0
                      ? `近 5 分钟净买至少 ${fmtCompactNum(data.scan.window5mBoughtPt, 1)} PT · 数据不完整`
                      : '近 5 分钟净买暂不可用'}
                  </span>}
              {data.scan.ptTruncated ? <span className="capyt-pill err">中断过久，仅补扫最近 120 块</span> : null}
            </> : null}
            {data.scan.morphoCreateActive ? (
              <span className={`capyt-pill ${data.scan.morphoCreateOk ? 'ok' : 'err'}`} title={data.scan.morphoCreateError ?? undefined}>
                Morpho 建池扫描：{data.scan.morphoCreateOk
                  ? (data.scan.morphoCreateLastScannedBlock ? `#${data.scan.morphoCreateLastScannedBlock}` : '等待基线')
                  : (data.scan.morphoCreateError ?? '异常')}
              </span>
            ) : null}
            {data.scan.capDumpActive ? (
              <span
                className={`capyt-pill ${
                  data.scan.capDumpState === 'live'
                    ? 'ok'
                    : data.scan.capDumpState === 'catching_up'
                      ? 'warn'
                      : data.scan.capDumpState === 'idle'
                        ? 'muted'
                        : 'err'
                }`}
                title={data.scan.capDumpError ?? undefined}
              >
                主力充币扫描：{data.scan.capDumpState === 'live'
                  ? (data.scan.capDumpLastScannedBlock ? `实时 #${data.scan.capDumpLastScannedBlock}` : '实时同步')
                  : data.scan.capDumpState === 'catching_up'
                    ? `追赶中（落后 ${data.scan.capDumpBehindBlocks} 块）`
                    : data.scan.capDumpState === 'gap_detected'
                      ? `存在断层（缺 ${data.scan.capDumpGapBlocks} 块）`
                      : data.scan.capDumpState === 'idle'
                        ? '待机'
                        : (data.scan.capDumpError ?? '异常')}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="capyt-alert-groups">
          <fieldset className="capyt-alert-group">
            <legend>Pendle APY 阈值</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>Implied APY 上限 %（≥ 触发，留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.impliedApyHighPct}
                  placeholder="16"
                  onChange={e => setDraft({ ...draft, impliedApyHighPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Implied APY 下限 %（≤ 触发，留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.impliedApyLowPct}
                  placeholder="9.5"
                  onChange={e => setDraft({ ...draft, impliedApyLowPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Underlying APY 上限 %（选填）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.underlyingApyHighPct}
                  placeholder="留空关闭"
                  onChange={e => setDraft({ ...draft, underlyingApyHighPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Underlying APY 下限 %（选填）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.underlyingApyLowPct}
                  placeholder="留空关闭"
                  onChange={e => setDraft({ ...draft, underlyingApyLowPct: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>Morpho 与大额买 PT</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>Morpho 池存款激活门槛 USD（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.morphoSupplyMinUsd}
                  placeholder="100000"
                  onChange={e => setDraft({ ...draft, morphoSupplyMinUsd: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>单笔大额买 PT 阈值 PT（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.ptBuyTxMinPt}
                  placeholder="250000"
                  onChange={e => setDraft({ ...draft, ptBuyTxMinPt: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>5 分钟累计买 PT 阈值 PT（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.ptBuy5mMinPt}
                  placeholder="500000"
                  onChange={e => setDraft({ ...draft, ptBuy5mMinPt: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>防抖与恢复策略</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>同规则冷却时间（分钟）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.cooldownMinutes}
                  placeholder="30"
                  onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>恢复重武装回差（% / 百分点）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.hysteresisPct}
                  placeholder="0.5"
                  onChange={e => setDraft({ ...draft, hysteresisPct: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>充币进度告警</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>单笔充 Upbit 阈值 CAP（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.dumpUpbitDepositTxMinCap}
                  placeholder="500000"
                  onChange={e => setDraft({ ...draft, dumpUpbitDepositTxMinCap: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>本轮累计充 Upbit 阈值 CAP（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.dumpUpbitRoundTotalMinCap}
                  placeholder="15000000"
                  onChange={e => setDraft({ ...draft, dumpUpbitRoundTotalMinCap: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>开砸前兆告警</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>Safe 多签大额转出阈值 CAP（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.dumpSafeOutflowMinCap}
                  placeholder="1000000"
                  onChange={e => setDraft({ ...draft, dumpSafeOutflowMinCap: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>60 分钟多钱包并发充币个数（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.dumpMultiWalletSplitMin}
                  placeholder="3"
                  onChange={e => setDraft({ ...draft, dumpMultiWalletSplitMin: e.target.value })}
                />
              </label>
            </div>
          </fieldset>

          <fieldset className="capyt-alert-group">
            <legend>盘面异动告警</legend>
            <div className="capyt-alert-group-grid">
              <label className="capyt-field">
                <span>Upbit -2% 买盘下限 USD（留空关闭）</span>
                <input
                  type="text"
                  inputMode="numeric"
                  disabled={inputsDisabled}
                  value={draft.dumpUpbitBidWallMinUsd}
                  placeholder="80000"
                  onChange={e => setDraft({ ...draft, dumpUpbitBidWallMinUsd: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>Upbit -2% 买盘 15m 骤降 %（留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.dumpUpbitBidWallDropPct}
                  placeholder="40"
                  onChange={e => setDraft({ ...draft, dumpUpbitBidWallDropPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>横盘高正资金费率阈值 % 年化（留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.dumpHighFundingAnnPct}
                  placeholder="60"
                  onChange={e => setDraft({ ...draft, dumpHighFundingAnnPct: e.target.value })}
                />
              </label>
              <label className="capyt-field">
                <span>拉升期 Upbit 负溢价阈值 %（留空关闭）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={inputsDisabled}
                  value={draft.dumpNegativePremiumPct}
                  placeholder="1.5"
                  onChange={e => setDraft({ ...draft, dumpNegativePremiumPct: e.target.value })}
                />
              </label>
            </div>
          </fieldset>
        </div>

        <div className="capyt-alerts-actions">
          <button type="button" className="button primary sm" disabled={disableSave} onClick={onSave}>
            {saving ? '保存中…' : '保存告警设置'}
          </button>
          <button
            type="button"
            className="button secondary sm"
            disabled={!dirty || saving || reloading}
            onClick={onRevert}
          >
            撤销修改
          </button>
          {remoteChanged || staleConflict ? (
            <button type="button" className="button secondary sm" disabled={reloading || saving} onClick={onReload}>
              {reloading ? '载入中…' : '载入最新设置'}
            </button>
          ) : null}
          <button
            type="button"
            className="button secondary sm"
            disabled={testing || !data || !data.robotAvailable}
            onClick={onSendTest}
          >
            {testing ? '发送中…' : '发送测试通知'}
          </button>
        </div>

        {notice ? (
          <p className={`capyt-note ${notice.tone === 'error' ? 'err' : ''}`} role="status">{notice.text}</p>
        ) : null}

        <div className="capyt-alerts-history">
          <div className="section-head">
            <h3>最近告警记录</h3>
            <span className="capyt-meta">最多保留 100 条 · 仅公开市场信息，不含个人地址或仓位</span>
          </div>
          <div className="capyt-table-wrap">
            {!data ? (
              <TableEmpty>{alerts.status === 'loading' ? '正在同步链上扫描状态与告警记录…' : '暂未读取到告警记录'}</TableEmpty>
            ) : data.history.length === 0 ? (
              <TableEmpty>暂无触发记录</TableEmpty>
            ) : (
              <table className="data">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>类型</th>
                    <th>级别</th>
                    <th className="num">触发值 / 阈值</th>
                    <th>推送</th>
                    <th>详情</th>
                  </tr>
                </thead>
                <tbody>
                  {data.history.map(item => (
                    <tr key={item.id}>
                      <td className="num">{fmtDateTime(item.at)}</td>
                      <td><strong>{capYtAlertKindLabel(item.kind)}</strong></td>
                      <td>
                        <span className={`capyt-badge ${capYtAlertSeverityTone(item.severity)}`}>
                          {capYtAlertSeverityLabel(item.severity)}
                        </span>
                      </td>
                      <td className="num">
                        {fmtAlertMetric(item.kind, item.value, item.threshold)}
                        {item.threshold !== null ? ` / ${fmtAlertMetric(item.kind, item.threshold, item.threshold)}` : ''}
                      </td>
                      <td>
                        <span className={`capyt-badge ${capYtAlertDeliveredTone(item.delivered)}`}>
                          {capYtAlertDeliveredLabel(item.delivered)}
                        </span>
                      </td>
                      <td className="capyt-alert-msg">{item.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </> : (
        <TableEmpty>{alerts.status === 'loading' ? '正在加载告警设置…' : '暂未读取到告警配置'}</TableEmpty>
      )}
    </div>
  </section>;
}
