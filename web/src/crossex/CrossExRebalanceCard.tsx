import { Copy, Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { pepeHedge } from '../../../src/crossex/pepe.ts';
import { baseCoinOf, koreaPair, pairKey, DEFAULT_REBALANCE_CONFIG, formatPairLabel, VENUE_SHORT_NAME } from '../../../src/crossex/pair.ts';
import type { PairConfig, RebalanceConfig, State } from '../../../src/crossex/types.ts';
import { copyTextSafe } from '../apyx-browser-utils.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { stamp } from '../labels.ts';
import { Callout } from '../StateViews.tsx';
import {
  koreaCaps, checkRebalanceConfirmDrift, num, sizeLabel, parseRebalanceConfigDraft, rebalanceConfigSignature,
  rebalanceDraftDirty, rebalanceDraftFromConfig,
  type RebalanceConfigDraft, type RebalanceDraftEnvelope,
} from './crossex-form.ts';
import type { CrossExVM } from './use-crossex.ts';

const ACTION_LABEL = {
  none: '无需调整',
  add: '加仓对齐',
  reduce: '减仓对齐',
  trim_anchor: '减锚腿对齐（避开降档）',
} as const;

function summarizeRebalanceRules(cfg: RebalanceConfig, pair: PairConfig): string {
  const trigger = cfg.mode === 'close'
    ? '美股收盘前窗口（自动含半日市 13:00 ET）'
    : `每 ${cfg.intervalMin} 分钟`;
  const guard = cfg.tierGuard === 'trim_anchor' ? '反向减锚腿对齐' : '安全封顶不越档';
  return [
    `组合：${formatPairLabel(pair)}`,
    `触发模式：${trigger}`,
    `触发条件为偏离 ≥ ${cfg.minDriftPct}% 且 ≥ ${cfg.minDeltaUsd}，或缺口 ≥ ${cfg.forceDeltaUsd}`,
    ...(koreaPair(pair) ? [
      (cfg.indexTarget ? '按指数价对齐' : '按标记价对齐') + (cfg.regularOnly ? ' · 仅常规交易' : ' · 允许窗口内调仓'),
      ...(Object.keys(koreaCaps) as (keyof typeof koreaCaps)[]).map(k => koreaCaps[k] + ' ' + (cfg[k] ?? '未设')),
      '部分成交后按剩余缺口重算，同一窗口可能多次发送，最多每日 48 次。',
    ] : []),
    `IOC 滑点上限：${cfg.slippageBps} bp · 超档保护：${guard}`,
  ].join('\n');
}

export function CrossExRebalanceCard({
  vm,
  state,
  pair,
  persistedDraft,
  onPersistedDraftChange,
}: {
  vm: CrossExVM;
  state: State;
  pair: PairConfig;
  persistedDraft?: RebalanceDraftEnvelope | null;
  onPersistedDraftChange?: (next: RebalanceDraftEnvelope | null) => void;
}) {
  const dialog = useDialogGuard(vm.tradeScope?.activeKey);
  const unit = (symbol: string | null) => sizeLabel((symbol && baseCoinOf(symbol)) || '标的单位');
  const quantityRatio = pepeHedge(pair) || (pair.ratioMode === 'qty' && unit(pair.legA.symbol) !== '股');
  const reb = state.rebalance;
  const metrics = vm.marketOnly ? null : reb?.metrics ?? null;
  const cfg: RebalanceConfig = reb?.config ?? DEFAULT_REBALANCE_CONFIG;
  const cfgSig = rebalanceConfigSignature(cfg);

  const [{ draft, dirty }, setDraftState] = useState(() => (
    persistedDraft?.dirty ? { draft: persistedDraft.draft, dirty: true } : { draft: rebalanceDraftFromConfig(cfg), dirty: false }
  ));
  const [formError, setFormError] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [saveAttempted, setSaveAttempted] = useState(persistedDraft?.saveAttempted ?? false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const lastSyncedSigRef = useRef(persistedDraft?.dirty ? persistedDraft.syncedSig : cfgSig);
  const lastSyncedCfgRef = useRef(persistedDraft?.dirty ? persistedDraft.syncedCfg : cfg);
  const dirtyRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onPersistedRef = useRef(onPersistedDraftChange);
  onPersistedRef.current = onPersistedDraftChange;

  const serverUpdated = dirty && cfgSig !== lastSyncedSigRef.current;
  dirtyRef.current = dirty;

  // L091 / #85 P2-5：持有最新服务端配置、组合与可用性快照，确认弹窗返回后二次核对防覆盖。
  const latestRef = useRef({
    draft,
    cfg,
    cfgSig,
    pair,
    busy: vm.busy,
    unavailable: vm.unavailable || vm.mainBlocked,
    configured: state.configured,
  });
  latestRef.current = {
    draft,
    cfg,
    cfgSig,
    pair,
    busy: vm.busy,
    unavailable: vm.unavailable || vm.mainBlocked,
    configured: state.configured,
  };

  // #85 P2-5：将未保存草稿同步到父组件 Positions，避免空仓收起详情卸载本卡片时静默丢失草稿。
  useEffect(() => {
    onPersistedRef.current?.(dirty ? {
      draft,
      syncedSig: lastSyncedSigRef.current,
      syncedCfg: lastSyncedCfgRef.current,
      saveAttempted,
      dirty: true,
    } : null);
  }, [draft, dirty, saveAttempted]);

  // L089：后台轮询更新配置时，若用户正在编辑本地草稿则禁止静默覆盖，提示手动载入最新。
  useEffect(() => {
    if (dirtyRef.current || cfgSig === lastSyncedSigRef.current) return;
    lastSyncedSigRef.current = cfgSig;
    lastSyncedCfgRef.current = cfg;
    setDraftState({ draft: rebalanceDraftFromConfig(cfg), dirty: false });
    setFormError(null);
  }, [cfgSig, cfg]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  const preview = vm.rebalancePreview;
  const previewBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (preview?.metrics.repair) previewBox.current?.scrollIntoView({ block: 'center' });
  }, [preview?.previewId, preview?.metrics.repair]);
  const remaining = preview ? Math.min(30, Math.ceil((preview.expiresAt - vm.now) / 1000)) : 0;
  const disabledReason = vm.busy
    ? '请求处理中，请稍候'
    : vm.unavailable
      ? '等待服务刷新最新状态'
      : !state.configured
        ? '请先连接 CrossEx 专用账户'
        : vm.busyJob
          ? '当前有进行中的委托任务，请等待完成后再调仓'
          : reb?.pending
            ? '存在待核对的调仓或 ADL 保护委托，请先核清原单'
            : undefined;
  const disabled = Boolean(disabledReason);

  function updateDraft(patch: Partial<RebalanceConfigDraft>) {
    setFormError(null);
    // 只有编辑起点仍有效时，填回原值才是撤销。写入未确认或另一端已改规则时保留本次输入。
    const preserve = saveAttempted || cfgSig !== lastSyncedSigRef.current;
    const base = lastSyncedCfgRef.current;
    setDraftState(prev => {
      const next = { ...prev.draft, ...patch };
      return { draft: next, dirty: preserve || rebalanceDraftDirty(next, base) };
    });
  }

  const pairLabel = formatPairLabel(pair);
  useEffect(() => {
    setToggleError(null);
  }, [pairLabel]);

  function loadLatestServerConfig() {
    lastSyncedSigRef.current = cfgSig;
    lastSyncedCfgRef.current = cfg;
    setDraftState({ draft: rebalanceDraftFromConfig(cfg), dirty: false });
    setSaveAttempted(false);
    setFormError(null);
    setToggleError(null);
  }

  // P2-2 / #85 P2-5 / #103 P2-1：顶部自动调仓开关只切换已保存配置的 enabled，绝不夹带未保存的折叠草稿；开启前强制二次确认并校验弹窗期间零漂移（L091），命中漂移时在折叠区外可见提示并弹窗告警。
  async function toggleEnabled(nextEnabled: boolean) {
    if (vm.busy || !state.configured || (nextEnabled ? vm.unavailable || vm.mainBlocked : !vm.canDisableRebalance)) return;
    setToggleError(null);
    const snap = { cfg, cfgSig, enabled: cfg.enabled, pair };
    if (nextEnabled) {
      const prompt = [
        '开启后服务将按以下已保存规则自动发起实盘 IOC 调仓委托：',
        summarizeRebalanceRules(snap.cfg, snap.pair),
        ...(dirty ? ['注意：折叠区尚有未保存的规则草稿，本次仅按上方已保存规则生效。'] : []),
      ].join('\n');
      const ok = await dialog.confirm(prompt, {
        title: '确认开启自动调仓',
        confirmLabel: '确认开启自动调仓',
        tone: 'danger',
      });
      if (!ok || !dialog.isAlive()) return;
      const cur = latestRef.current;
      const drift = checkRebalanceConfirmDrift(snap, {
        cfgSig: cur.cfgSig,
        enabled: cur.cfg.enabled,
        pair: cur.pair,
        busy: cur.busy,
        unavailable: cur.unavailable,
        configured: cur.configured,
      });
      if (drift) {
        setToggleError(drift);
        void dialog.alert(drift, { title: '调仓状态已变更', tone: 'warning' });
        return;
      }
    }
    await vm.saveRebalanceConfig({ ...snap.cfg, enabled: nextEnabled }, snap.pair);
  }

  async function saveDraftRules() {
    if (vm.busy || vm.unavailable || vm.mainBlocked || !state.configured) return;
    setToggleError(null);
    const snap = { cfg, cfgSig, enabled: cfg.enabled, pair };
    const parsed = parseRebalanceConfigDraft(draft, snap.cfg, snap.cfg.enabled);
    if ('error' in parsed) {
      setFormError(parsed.error);
      return;
    }
    setFormError(null);
    if (snap.cfg.enabled) {
      const ok = await dialog.confirm(
        ['当前自动调仓处于开启状态，保存后将立即按新规则执行实盘调仓：', summarizeRebalanceRules(parsed.config, snap.pair)].join('\n'),
        { title: '确认更新已启用的调仓规则', confirmLabel: '确认保存规则', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;
      const cur = latestRef.current;
      const drift = checkRebalanceConfirmDrift(snap, {
        cfgSig: cur.cfgSig,
        enabled: cur.cfg.enabled,
        pair: cur.pair,
        busy: cur.busy,
        unavailable: cur.unavailable,
        configured: cur.configured,
      });
      if (drift) {
        setFormError(drift);
        return;
      }
    }
    if (dirty) setSaveAttempted(true);
    const saved = await vm.saveRebalanceConfig(parsed.config, snap.pair);
    if (saved && dialog.isAlive() && latestRef.current.draft === draft) {
      lastSyncedSigRef.current = rebalanceConfigSignature(parsed.config);
      lastSyncedCfgRef.current = parsed.config;
      setDraftState({ draft: rebalanceDraftFromConfig(parsed.config), dirty: false });
      setSaveAttempted(false);
      setFormError(null);
      onPersistedRef.current?.(null);
    }
  }

  async function copyPendingId(orderId: string) {
    const ok = await copyTextSafe(orderId);
    if (!ok) return;
    setCopiedId(orderId);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedId(null), 2_000);
  }

  return <div className="cx-rebalance">
    {vm.asterUnavailable && cfg.enabled && reb?.authorizedPair === pairKey(pair) &&
      <button type="button" className="button secondary" disabled={vm.busy || !vm.canDisableRebalance}
        onClick={() => void toggleEnabled(false)}>关闭自动调仓</button>}
    {vm.marketOnly ? <small className="muted">当前组合只读。已保存组合的自动调仓{cfg.enabled ? '已开启' : '已关闭'}。</small>
      : <div className="cx-rebalance-head">
      <div>
        <b>自动 / 一键调仓 · {formatPairLabel(pair)}</b>
        <small className="cx-cell-note">
          {cfg.enabled
            ? `已开启：${cfg.mode === 'close' ? '美股收盘前窗口（含半日市 13:00 ET）' : `每 ${cfg.intervalMin} 分钟`} · 偏离 ≥ ${cfg.minDriftPct}% 且 ≥ ${cfg.minDeltaUsd}，或 ≥ ${cfg.forceDeltaUsd}`
            : '自动调仓已关闭'}
        </small>
      </div>
      <div className="cx-rebalance-actions">
        <label className="cx-switch">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={vm.busy || !state.configured || (cfg.enabled ? !vm.canDisableRebalance : vm.unavailable)}
            onChange={e => void toggleEnabled(e.target.checked)}
          />
          <span>{cfg.mode === 'close' ? '收盘自动调仓' : '定时自动调仓'}</span>
        </label>
        <button
          type="button"
          className="button primary"
          disabled={disabled}
          title={disabledReason}
          onClick={() => void vm.getRebalancePreview(pair)}
        >
          一键立即对齐
        </button>
      </div>
    </div>}

    {toggleError && <p className="err" role="alert">{toggleError}</p>}

    {cfg.enabled && reb?.authorizedPair && reb.authorizedPair !== pairKey(pair) &&
      <Callout tone="warning">已开启的自动调仓属于其他组合。新组合下单会停用旧授权。</Callout>}
    {koreaPair(pair) && <small className="muted">调仓口径为{cfg.indexTarget ? '指数价折股' : '标记价'} · 今日 EWY 调仓新增按保护价计 ${reb?.dailyAdded ?? '0'} · 限额按美东日期累计</small>}
    {metrics && <div className="cx-rebalance-grid">
      <div className="cx-metric">
        <span>{quantityRatio ? '数量比 / 目标' : pair.ratioMode === 'qty' ? '等股比 / 目标' : '当前名义比 / 目标'}</span>
        <strong>{quantityRatio ? `1:${pair.ratio} 数量` : pair.ratioMode === 'qty' ? `1:${num(pair.ratio, 2)} 等股` : `${metrics.currentRatio ? `1:${num(metrics.currentRatio, 2)}` : '—'} / 1:${num(pair.ratio, 2)}`}</strong>
        <small>腿A ${num(metrics.legANotionalUsd, 0)} · 腿B ${num(metrics.legBNotionalUsd, 0)}</small>
      </div>
      <div className="cx-metric">
        <span>偏离度</span>
        <strong className={metrics.needsRebalance ? 'cx-warn' : 'cx-up'}>
          {metrics.driftPct ? `${num(metrics.driftPct, 2)}%` : '—'}
        </strong>
        <small>{!metrics.ready ? '暂不可用' : metrics.needsRebalance ? `偏离 ${num(metrics.deltaBUsd, 0)} USD` : '在安全死区内'}</small>
      </div>
      <div className="cx-metric">
        <span>建议操作</span>
        <strong>{ACTION_LABEL[metrics.action]}</strong>
        <small>
          {metrics.orderQty && metrics.targetSymbol
            ? `${VENUE_SHORT_NAME[metrics.targetLeg === 'legA' ? pair.legA.venue : pair.legB.venue]} ${metrics.orderSide === 'BUY' ? '买' : '卖'} ${metrics.orderQty} ${unit(metrics.targetSymbol)}${metrics.reduceOnly ? '（只减）' : ''}`
            : (metrics.blockedReason ?? '当前无需下单')}
        </small>
      </div>
      <div className="cx-metric">
        <span>降档红线余量</span>
        <strong className={metrics.cappedByRisk ? 'cx-warn' : undefined}>
          {metrics.tierHeadroomUsd ? `$${num(metrics.tierHeadroomUsd, 0)}` : '—'}
        </strong>
        <small>{metrics.isEarlyClose ? '今日半日市 13:00 ET 收盘' : `下次收盘 ${stamp(metrics.nextCloseUtcMs)}`}</small>
      </div>
    </div>}

    {metrics?.cappedReason && <Callout tone="warning">{metrics.cappedReason}</Callout>}
    {reb?.pending && <Callout tone={reb.pending.conflict ? 'error' : 'warning'}>
      <div className="cx-line">
        <span>{reb.pending.clientOrderId.startsWith('cx-reb-adl-') ? (state.adl?.enabled && !reb.pending.conflict ? 'ADL 保护单自动核对中（核清后自动续减）：' : 'ADL 保护单待人工核对：') : '调仓委托待核对：'}{reb.pending.symbol} {reb.pending.side === 'BUY' ? '买' : '卖'} {reb.pending.qty} {unit(reb.pending.symbol)}（原号 <code>{reb.pending.clientOrderId}</code>）。系统不会重复发单。</span>
        <span className="toolbar">
          <button
            type="button"
            className="button secondary"
            aria-label={'复制调仓原号 ' + reb.pending.clientOrderId}
            onClick={() => void copyPendingId(reb.pending!.clientOrderId)}
          >
            {copiedId === reb.pending.clientOrderId ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {copiedId === reb.pending.clientOrderId ? '已复制' : '复制原号'}
          </button>
          <button type="button" className="button secondary" disabled={vm.busy || vm.unavailable} onClick={() => void vm.reconcileRebalance()}>{reb.pending.clientOrderId.startsWith('cx-reb-adl-') && state.adl?.enabled && !reb.pending.conflict ? '手动核清并停续减' : '核对调仓委托'}</button>
        </span>
      </div>
    </Callout>}
    {reb?.lastResult && <small className="muted">
      最近调仓（{stamp(reb.lastResult.at)}{reb.lastResult.auto ? ' · 自动' : ' · 手动'}）：{reb.lastResult.message}
    </small>}

    {preview && <div className="cx-preview" ref={previewBox}>
      <b>调仓预览 · {remaining > 0 ? `剩余 ${remaining} 秒` : '已失效，请重新预览'}</b>
      {preview.metrics.needsRebalance && preview.metrics.orderQty && preview.metrics.targetSymbol ? (
        <p>
          {ACTION_LABEL[preview.metrics.action]}：{preview.metrics.targetSymbol}{' '}
          {preview.metrics.orderSide === 'BUY' ? '买入' : '卖出'} {preview.metrics.orderQty} {unit(preview.metrics.targetSymbol)}
          {preview.metrics.reduceOnly ? '（只减）' : '（开仓）'} · 限价 IOC {preview.metrics.limitPrice}
          （约 ${num(preview.metrics.estimatedNotionalUsd, 0)}，偏离 {num(preview.metrics.driftPct, 2)}%）
        </p>
      ) : (
        <p>{preview.metrics.blockedReason ?? preview.metrics.cappedReason ?? '当前偏离度在死区内，无需调仓'}</p>
      )}
      <div className="toolbar">
        <button type="button" className="button secondary" disabled={vm.busy} onClick={vm.clearRebalancePreview}>取消</button>
        <button
          type="button"
          className="button danger"
          disabled={vm.busy || vm.unavailable || remaining <= 0 || !preview.metrics.needsRebalance || !preview.metrics.orderQty}
          title={vm.busy
            ? '请求处理中，请稍候'
            : vm.unavailable
              ? '等待服务刷新最新状态'
              : remaining <= 0
                ? '调仓预览已失效，请重新生成预览'
                : (!preview.metrics.needsRebalance || !preview.metrics.orderQty)
                  ? (preview.metrics.blockedReason ?? preview.metrics.cappedReason ?? '当前偏离度在安全死区内，无需调仓')
                  : undefined}
          onClick={() => void vm.executeRebalance()}
        >
          确认立即调仓
        </button>
      </div>
    </div>}

    {!vm.marketOnly && <details className="cx-advanced" open={persistedDraft?.dirty ? true : undefined}>
      <summary>
        调仓规则设置
        {dirty ? <span className="cx-warn"> · 有未保存修改</span> : null}
      </summary>
      {(serverUpdated || (saveAttempted && !vm.busy)) && (
        <div className="cx-line cx-rebalance-sync-note" role="status">
          <small className="cx-warn">{serverUpdated && '服务端调仓规则已更新，'}当前保留本地未保存草稿。</small>
          <button type="button" className="button secondary" onClick={loadLatestServerConfig}>载入最新</button>
        </div>
      )}
      {formError && <p className="err" role="alert">{formError}</p>}
      <div className="cx-rebalance-cfg">
        <label>触发模式
          <select value={draft.mode} onChange={e => updateDraft({ mode: e.target.value as RebalanceConfig['mode'] })}>
            <option value="close">美股收盘前（自动含半日市）</option>
            <option value="interval">按固定间隔</option>
          </select>
        </label>
        {draft.mode === 'interval' ? (
          <label>间隔（分钟）<input inputMode="numeric" maxLength={6} value={draft.intervalMin} onChange={e => updateDraft({ intervalMin: e.target.value })} /></label>
        ) : (
          <label>超档保护
            <select value={draft.tierGuard} onChange={e => updateDraft({ tierGuard: e.target.value as RebalanceConfig['tierGuard'] })}>
              <option value="cap">安全封顶不越档（推荐）</option>
              <option value="trim_anchor">反向减锚腿对齐</option>
            </select>
          </label>
        )}
        <label>最小偏离 (%)<input inputMode="decimal" maxLength={10} value={draft.minDriftPct} onChange={e => updateDraft({ minDriftPct: e.target.value })} /></label>
        <label>最小调仓 (USD)<input inputMode="decimal" maxLength={12} value={draft.minDeltaUsd} onChange={e => updateDraft({ minDeltaUsd: e.target.value })} /></label>
        <label>独立触发金额 (USD)<input inputMode="decimal" maxLength={12} value={draft.forceDeltaUsd} onChange={e => updateDraft({ forceDeltaUsd: e.target.value })} /></label>
        {koreaPair(pair) && <>
          {(Object.keys(koreaCaps) as (keyof typeof koreaCaps)[]).map(k =>
            <label key={k}>{koreaCaps[k]}<input inputMode="decimal" maxLength={14} placeholder="不限" value={draft[k]} onChange={e => updateDraft({ [k]: e.target.value })} /></label>)}
          <label><input type="checkbox" checked={draft.indexTarget} onChange={e => updateDraft({ indexTarget: e.target.checked })} />按指数价折算目标股数</label>
          <label><input type="checkbox" checked={draft.regularOnly} onChange={e => updateDraft({ regularOnly: e.target.checked })} />仅美股常规时段调仓</label>
        </>}
        <label>IOC 滑点 (bp)<input inputMode="decimal" maxLength={10} value={draft.slippageBps} onChange={e => updateDraft({ slippageBps: e.target.value })} /></label>
        {draft.mode === 'interval' && (
          <label>超档保护
            <select value={draft.tierGuard} onChange={e => updateDraft({ tierGuard: e.target.value as RebalanceConfig['tierGuard'] })}>
              <option value="cap">安全封顶不越档（推荐）</option>
              <option value="trim_anchor">反向减锚腿对齐</option>
            </select>
          </label>
        )}
        <button
          type="button"
          className="button secondary"
          disabled={vm.busy || vm.unavailable || !state.configured}
          title={vm.busy ? '请求处理中，请稍候' : vm.unavailable ? '等待服务刷新最新状态' : !state.configured ? '请先连接 CrossEx 专用账户' : undefined}
          onClick={() => void saveDraftRules()}
        >
          保存规则
        </button>
      </div>
    </details>}
  </div>;
}
