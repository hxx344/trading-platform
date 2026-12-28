// 实盘（docs/dexspread.md 第 13 节）：按场所录入下单凭据、实盘总开关与配对、限额、实盘持仓与成交。
// 凭据只往服务器写、不回读：页面只知道每个场所「已录入」与否，输入框提交后立即清空。
import { useListFilters } from '../shared/use-list-filters.ts';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Download, KeyRound, LoaderCircle, Play, RefreshCw, Save, Trash2, X } from 'lucide-react';
import { ApiError, api } from '../api.ts';
import { dexCommand } from './dex-trade-requests.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { readFailure } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type { LiveExecSettings, LivePosition, LiveState } from '../../../src/varlighter/live.ts';
import type { EntropyCostAccountFilter, EntropyCostView, LiveView, StateView } from '../../../src/varlighter/views.ts';
import { Badge, Metric, stampText, useGuardedWrite, useWrite } from './parts.tsx';
import { RebateLedgerPanel } from './VarLighterRebateLedger.tsx';
import {
  BRAKE_EXEC_KEYS, CORE_EXEC_KEYS, LIVE_FIRST_LEG_OPTIONS, LIVE_LIMIT_FIELDS, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS, VARLIGHTER_BASE, age, bps, breakdownRows, buildLiveResumePayload, canManualClosePosition, directionLabel, duration, firstLegMissRate, firstLegMissed, followServerForm, groupLivePositions, hasLiveKeyForVenue, liveCandidateStatus, liveExecFields, liveOutcomes, liveSwitchForm, msText, netCloseBody, orderTelemetryStats, outcomeText, pairLabel, pairModeBody, pairModeConfirmOptions, parseLiveExec, sameLiveForm, parseLiveLimits, partitionLivePairs, percent, plain,
  positionMarkCells, price, rangeFieldErrors, reasonLabel, rebateAudit, signedUsd, summarizeLivePositionMetric, tone, tradeTelemetrySummary, tradedPositions, untradedPositions, usd, varLighterHref, venueShort, type BreakdownKind, type LivePositionGroup, type LiveSwitchForm,
} from './varlighter-form.ts';

const LIVE_PATH = `${VARLIGHTER_BASE}/live`;
type KeyVenue = 'lighter' | 'rh' | 'entropy' | 'xyz' | 'entropy_scalp' | 'hl';
const KEY_FIELDS: Record<KeyVenue, { title: string; hint: string; fields: { key: string; label: string; secret?: boolean; optional?: boolean; hint?: string }[] }> = {
  lighter: { title: 'Lighter 主网', hint: '在 Lighter 主网的 API 密钥页新建一把 API 密钥，填它的编号与私钥。', fields: [
    { key: 'accountIndex', label: '账户编号' }, { key: 'apiKeyIndex', label: 'API 密钥编号', hint: '4 到 254' }, { key: 'privateKey', label: 'API 私钥', secret: true, hint: '80 位十六进制' }] },
  rh: { title: 'Lighter RH', hint: 'RH 链是另一套账户与密钥，要在 RH 上单独新建。', fields: [
    { key: 'accountIndex', label: '账户编号' }, { key: 'apiKeyIndex', label: 'API 密钥编号', hint: '4 到 254，157 保留' }, { key: 'privateKey', label: 'API 私钥', secret: true, hint: '80 位十六进制' }] },
  entropy: { title: 'Entropy / 默认 XYZ 与 HL 主盘（Hyperliquid）', hint: '在 Hyperliquid 的 API 页生成 API 钱包并授权，填主账户地址与 API 钱包私钥（未单独配置 XYZ 或 HL 主盘凭据时自动复用）。', fields: [
    { key: 'address', label: '主账户地址', hint: '0x 开头，40 位十六进制' }, { key: 'privateKey', label: 'API 钱包私钥', secret: true, hint: '64 位十六进制；不是主钱包私钥' }] },
  xyz: { title: 'XYZ（独立账户 / Hyperliquid 子账户，可选）', hint: '默认留空则复用主 Entropy；填独立主钱包或主账户名下的 Hyperliquid 子账户（地址不可与主 Entropy 相同）后，XYZ 独立核算保证金、持仓与签名，不再对半缩量。', fields: [
    { key: 'address', label: 'XYZ 账户地址', hint: '0x 开头，40 位十六进制；独立主钱包地址，或子账户地址' },
    { key: 'master', label: '所属主账户地址（仅子账户）', optional: true, hint: '用子账户时填它所属的主账户地址（可填主 Entropy 主账户）；用独立主钱包时留空' },
    { key: 'privateKey', label: 'API 钱包私钥', secret: true, hint: '64 位十六进制；不是主钱包私钥。子账户用所属主账户授权的 API 钱包' }] },
  hl: { title: 'HL 主盘（独立账户 / Hyperliquid 子账户，可选）', hint: '默认留空则复用主 Entropy；填独立主钱包或子账户（地址须与 Entropy/XYZ/剥头皮不同）后，M2 预测挂单的 Hyperliquid 主盘慢腿使用该独立账户。', fields: [
    { key: 'address', label: 'HL 主盘账户地址', hint: '0x 开头，40 位十六进制；独立主钱包地址，或子账户地址' },
    { key: 'master', label: '所属主账户地址（仅子账户）', optional: true, hint: '用子账户时填它所属的主账户地址；用独立主钱包时留空' },
    { key: 'privateKey', label: 'API 钱包私钥', secret: true, hint: '64 位十六进制；不是主钱包私钥' }] },
  entropy_scalp: { title: 'Entropy 剥头皮（独立账户）', hint: '单边剥头皮专用的非统一 Hyperliquid 账户：可以是独立主钱包，也可以是某个主账户名下的子账户（地址不可与主 Entropy 相同）。用子账户时 API 钱包由所属主账户授权。', fields: [
    { key: 'address', label: '剥头皮账户地址', hint: '0x 开头，40 位十六进制；独立主钱包地址，或子账户地址' },
    { key: 'master', label: '所属主账户地址（仅子账户）', optional: true, hint: '用子账户时填它所属的主账户地址，可以就是主 Entropy 的主账户；用独立主钱包时留空。替换凭据时须重新填写' },
    { key: 'privateKey', label: 'API 钱包私钥', secret: true, hint: '64 位十六进制；不是主钱包私钥。子账户用所属主账户授权的 API 钱包' }] },
};
const KEY_VENUES = ['lighter', 'rh', 'entropy', 'xyz', 'hl', 'entropy_scalp'] as const;
const STATE_TEXT: Record<LiveState, string> = { opening: '开仓中', open: '持仓中', closing: '平仓中', stuck: '需要人工处理', closed: '已结束' };
const STATE_TONE: Record<LiveState, 'ok' | 'warn' | 'bad' | 'info' | ''> = { opening: 'info', open: 'ok', closing: 'info', stuck: 'bad', closed: '' };
const legQty = (position: LivePosition, leg: 'a' | 'b') => { const item = position[leg]; return Math.max(0, item.qty - item.exitQty); };
const avg = (quote: number, qty: number) => qty > 0 ? quote / qty : null;

/** part="live"：实盘页签（开关、持仓、成交与事件，统计收在折叠区）；part="keys"：设置页签里的下单凭据。 */
export function VarLighterLive({ part, stateView, onStateChanged, onExpired }: { part: 'live' | 'keys'; stateView?: StateView; onStateChanged?: () => Promise<void>; onExpired: () => void }) {
  const live = useLiveResource<LiveView>(LIVE_PATH, { intervalMs: part === 'live' ? 5_000 : 30_000, timeoutMs: 15_000, onExpired });
  const [statsOpen, setStatsOpen] = useState(false);
  const data = live.data;
  const failure = readFailure(live);
  const liveReady = live.status === 'ready';
  if (!data) return <section className="panel" aria-label={part === 'live' ? '实盘' : '下单凭据'}>
    <div className="panel-heading"><h2>{part === 'live' ? '实盘' : '下单凭据'}</h2></div>
    {failure ? <StatePanel kind="error" title="读取实盘状态失败" detail={failure} /> : <StatePanel kind="loading" title="加载中…" />}
  </section>;
  const refresh = async () => { await Promise.all([live.refresh(), onStateChanged?.() ?? Promise.resolve()]); };
  if (part === 'keys') return <>
    {failure ? <Callout tone="warning" role="status">凭据状态刷新失败：{failure}（停留在 {live.receivedAt ? new Date(live.receivedAt).toLocaleTimeString() : '—'}）</Callout> : null}
    <KeysPanel view={data} onChanged={refresh} />
  </>;
  const traded = tradedPositions(data);
  return <>
    {failure ? <Callout tone="warning" role="status">实盘状态刷新失败：{failure}（停留在 {live.receivedAt ? new Date(live.receivedAt).toLocaleTimeString() : '—'}；开仓与设置变更已暂停，关闭实盘、停用配对与手动平仓仍可用）</Callout> : null}
    {data.halt ? <ResumeBar view={data} liveReady={liveReady} onChanged={refresh} /> : null}
    <SwitchPanel stateView={stateView} view={data} liveReady={liveReady} onChanged={refresh} />
    <PositionsPanel view={data} onChanged={refresh} />
    <TradesPanel view={data} traded={traded} />
    <section className="panel" aria-label="更多统计">
      <details className="vl-help" open={statsOpen} onToggle={event => setStatsOpen(event.currentTarget.open)}>
        <summary>更多统计：执行质量、盈亏分组、Entropy 成本与返佣对账</summary>
      </details>
    </section>
    {statsOpen ? <>
      <ExecQualityPanel view={data} traded={traded} />
      {data.breakdown ? <BreakdownPanel breakdown={data.breakdown} /> : null}
      <EntropyCostPanel onExpired={onExpired} />
      <RebateLedgerPanel onExpired={onExpired} />
    </> : null}
  </>;
}

function ResumeBar({ view, liveReady, onChanged }: { view: LiveView; liveReady: boolean; onChanged: () => Promise<void> }) {
  const haltRef = useRef(view.halt);
  haltRef.current = view.halt;
  const haltSeqRef = useRef(view.haltSeq);
  haltSeqRef.current = view.haltSeq;
  const liveReadyRef = useRef(liveReady);
  liveReadyRef.current = liveReady;
  const write = useGuardedWrite();
  const resume = () => {
    const seqAtClick = haltSeqRef.current;
    return write.confirmAndRun({
      key: 'resume',
      canRun: () => Boolean(haltRef.current) && liveReadyRef.current,
      confirm: { message: '确认已在交易所核对过账户持仓，恢复实盘开仓？', title: '恢复实盘开仓', confirmLabel: '确认恢复', tone: 'danger' },
      afterConfirm: () => {
        if (!liveReadyRef.current) {
          void write.dialog.alert('实盘状态当前未就绪或刷新失败，已取消恢复，请等待刷新成功后再试', { title: '数据未就绪', tone: 'warning' });
          return false;
        }
        if (haltSeqRef.current !== seqAtClick) {
          void write.dialog.alert('实盘停机事件在确认期间已更新，已取消恢复，请重新核对最新停机原因后再试', { title: '停机状态已变化', tone: 'warning' });
          return false;
        }
        return Boolean(haltRef.current);
      },
      send: () => dexCommand('live-resume', buildLiveResumePayload(seqAtClick)),
      done: () => { void onChanged(); return '实盘已恢复'; },
    });
  };
  return <Callout tone="error">实盘已停止，不再开新仓：{view.halt}
    <div className="vl-live-inline"><button type="button" className="button secondary" disabled={write.busy !== null || !liveReady} onClick={() => void resume()}>{write.busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}核对后恢复</button>
      {write.message ? <span className={write.message.tone === 'success' ? 'muted' : 'vl-down'}>{write.message.text}</span> : null}</div>
  </Callout>;
}

/** 总开关、当前实盘配对摘要与限额/执行参数：配对启停已在「价差总览」统一联动。 */
function SwitchPanel({ stateView, view, liveReady, onChanged }: { stateView?: StateView; view: LiveView; liveReady: boolean; onChanged: () => Promise<void> }) {
  const write = useGuardedWrite();
  const stateViewRef = useRef(stateView);
  stateViewRef.current = stateView;
  const liveReadyRef = useRef(liveReady);
  liveReadyRef.current = liveReady;
  const saved = view.settings;
  const savedExec: LiveExecSettings = view.exec;
  const savedText = JSON.stringify({ limits: saved.limits, exec: savedExec });
  const [form, setForm] = useState<LiveSwitchForm>(() => liveSwitchForm(saved, savedExec));
  const [synced, setSynced] = useState(() => ({ text: savedText, form: liveSwitchForm(saved, savedExec) }));
  const [diverged, setDiverged] = useState(false);
  const [advOpen, setAdvOpen] = useState(false);
  const [paramsOpen, setParamsOpen] = useState(false);
  // 服务端的设置变了（别处保存、或本次保存成功）：没改过或已与新值一致时用新值重填，有未保存的修改时保留编辑（LESSONS.md L089）。
  useEffect(() => {
    if (savedText === synced.text) return;
    const next = liveSwitchForm(saved, savedExec);
    const follow = followServerForm(form, synced.form, next);
    if (follow) setForm(next);
    setDiverged(!follow);
    setSynced({ text: savedText, form: next });
  }, [savedText, synced, form, saved, savedExec]);
  const { limits, exec: execForm } = form;
  const loadServer = () => { setForm(liveSwitchForm(saved, savedExec)); setDiverged(false); };
  const parsed = parseLiveLimits(limits);
  const execFields = liveExecFields(savedExec);
  const brakeFields = execFields.filter(field => BRAKE_EXEC_KEYS.includes(field.key));
  const standardExecFields = execFields.filter(field => !BRAKE_EXEC_KEYS.includes(field.key));
  const coreExecFields = standardExecFields.filter(field => CORE_EXEC_KEYS.includes(field.key));
  const advExecFields = standardExecFields.filter(field => !CORE_EXEC_KEYS.includes(field.key));
  const parsedExec = parseLiveExec(execForm, execFields);
  const limitErrors = rangeFieldErrors(LIVE_LIMIT_FIELDS, limits);
  const execErrors = rangeFieldErrors(execFields, execForm);
  const advErrors = [...advExecFields, ...brakeFields].filter(field => execErrors[field.key]).length;
  const hasAdvErrors = advErrors > 0;
  useEffect(() => { if (hasAdvErrors) setAdvOpen(true); }, [hasAdvErrors]);
  const hasParamErrors = !parsed.ok || !parsedExec.ok;
  useEffect(() => { if (hasParamErrors) setParamsOpen(true); }, [hasParamErrors]);
  const { active, legacyUnlinked, legacyOrphanKeys } = useMemo(
    () => partitionLivePairs(view.candidates, saved.pairs),
    [view.candidates, saved.pairs],
  );
  const activePairKeysRef = useRef(active.map(item => item.key));
  activePairKeysRef.current = active.map(item => item.key);
  const parsedRef = useRef(parsed);
  parsedRef.current = parsed;
  const parsedExecRef = useRef(parsedExec);
  parsedExecRef.current = parsedExec;
  const savedOnRef = useRef(saved.on);
  savedOnRef.current = saved.on;
  const dirty = !sameLiveForm(form, liveSwitchForm(saved, savedExec));
  const missing = (key: string) => { const item = view.candidates.find(row => row.key === key); return item ? [item.a.venue, item.b.venue].filter(venue => !hasLiveKeyForVenue(view.keys, venue)) : []; };
  const catalogReady = stateView
    ? stateView.rows.length > 0 || stateView.sources.venues.some(v => v.catalog.ok)
    : view.candidates.length > 0;
  // 总开关只在点「打开实盘」「关闭实盘」时才提交；保存限额与执行参数不带它，也不改动已同步的配对列表。
  const postSettings = async (body: Record<string, unknown>) => {
    await dexCommand('live-settings', body, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
    await onChanged().catch(() => {});
  };
  const send = (body: Record<string, unknown>, done: string) => { void write.run('settings', () => postSettings(body), () => done); };
  const save = (done: string) => { if (liveReadyRef.current && parsed.ok && parsedExec.ok) send({ limits: parsed.value, exec: parsedExec.value }, done); };
  const changePairMode = (key: string, mode: 'off' | 'normal' | 'adaptive', done: string, label?: string) => {
    if (write.busyRef.current !== null) return;
    if (mode !== 'off' && !liveReadyRef.current) return;
    const baseRevision = stateViewRef.current?.settings.revision;
    const liveOnBefore = savedOnRef.current;
    const stateRow = mode !== 'off' ? stateViewRef.current?.rows.find(r => r.key === key) : undefined;
    const confirmOpts = mode !== 'off' ? pairModeConfirmOptions({
      label: label ?? pairLabel(key).symbol,
      targetMode: mode,
      currentMode: mode,
      varPair: false,
      identity: stateRow?.identity ?? 'verified',
      eligible: stateRow?.eligible ?? true,
      liveOn: liveOnBefore,
      wasInLive: false,
    }) : null;
    void write.confirmAndRun({
      key: `mode:${key}`,
      confirm: confirmOpts ? { message: confirmOpts.message, title: confirmOpts.title, confirmLabel: confirmOpts.confirmLabel, tone: confirmOpts.tone } : undefined,
      afterConfirm: () => {
        if (mode !== 'off' && !liveReadyRef.current) {
          void write.dialog.alert('实盘状态在确认期间已离线或刷新失败，已取消操作，请等待刷新成功后再试', { title: '数据未就绪', tone: 'warning' });
          return false;
        }
        if (savedOnRef.current === liveOnBefore) return true;
        void write.dialog.alert('实盘总开关状态在确认期间已变化，请核对后再试', { title: '状态已变更', tone: 'warning' });
        return false;
      },
      send: async () => {
        await dexCommand('pair-mode', pairModeBody(key, mode, {
          ...(confirmOpts?.confirmSpec ? { confirmSpec: true } : {}),
          ...(baseRevision !== undefined ? { revision: baseRevision } : {}),
        }), VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
        await onChanged().catch(() => {});
      },
      done: () => done,
    });
  };
  const clearOrphans = () => {
    if (!liveReadyRef.current || !catalogReady || write.busyRef.current !== null) return;
    const keysBefore = [...activePairKeysRef.current];
    void write.confirmAndRun({
      key: 'settings',
      confirm: {
        message: `确认从实盘白名单清理上述 ${legacyOrphanKeys.length} 个遗留或未启用条目？这只移除无效白名单项，不会影响当前生效配对或已有持仓。`,
        title: '清理无效实盘白名单',
        confirmLabel: '确认清理',
        tone: 'default',
      },
      afterConfirm: () => {
        if (!liveReadyRef.current) {
          void write.dialog.alert('实盘状态在确认期间已离线或刷新失败，已取消清理，请等待刷新成功后再试', { title: '数据未就绪', tone: 'warning' });
          return false;
        }
        if (JSON.stringify(keysBefore) === JSON.stringify(activePairKeysRef.current)) return true;
        void write.dialog.alert('生效实盘配对在确认期间已更新，已取消清理，请核对后再试', { title: '配置已变更', tone: 'warning' });
        return false;
      },
      send: () => postSettings({ pairs: keysBefore }),
      done: () => '已清理未启用的遗留实盘白名单',
    });
  };
  const turnOn = () => {
    const activeKeys = activePairKeysRef.current;
    if (!liveReadyRef.current || !activeKeys.length || !parsed.ok || !parsedExec.ok || write.busyRef.current !== null) return;
    const confirmedPairs = [...activeKeys], confirmedLimits = parsed.value, confirmedExec = parsedExec.value;
    const samePairs = (a: readonly string[], b: readonly string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const lines = active.map(item => `${item.symbol}（${venueShort(item.a.venue)}↔${venueShort(item.b.venue)}·${item.mode === 'adaptive' ? '自适应' : '普通'}）`).join('、');
    const levWarn = confirmedExec.maxLeverage > 1 ? ` 当前保证金倍率上限 ${confirmedExec.maxLeverage}×，请确认已在各交易所手动将对应合约杠杆设为 ≥ ${confirmedExec.maxLeverage}× 并留足强平缓冲。` : '';
    void write.confirmAndRun({
      key: 'settings',
      confirm: {
        message: `打开实盘？打开后，下列已启用配对每次发出开仓信号，都会在两个交易所下真实订单：${lines}。单笔不超过 ${confirmedLimits.perTradeUsd} 美元，同时不超过 ${confirmedLimits.maxOpen} 笔。${levWarn}`,
        title: '确认打开实盘',
        confirmLabel: '确认打开',
        tone: 'danger',
      },
      afterConfirm: () => {
        if (!liveReadyRef.current) {
          void write.dialog.alert('实盘状态在确认期间已离线或刷新失败，已取消打开，请等待刷新成功后再试', { title: '数据未就绪', tone: 'warning' });
          return false;
        }
        if (savedOnRef.current) return false;
        const latestPairs = activePairKeysRef.current, latestParsed = parsedRef.current, latestExec = parsedExecRef.current;
        if (!latestParsed.ok || !latestExec.ok || !samePairs(latestPairs, confirmedPairs) || JSON.stringify(latestParsed.value) !== JSON.stringify(confirmedLimits) || JSON.stringify(latestExec.value) !== JSON.stringify(confirmedExec)) {
          void write.dialog.alert('实盘配对、限额或执行优化在确认期间已更新，已取消打开，请核对后再试', { title: '配置已变更', tone: 'warning' });
          return false;
        }
        return true;
      },
      send: () => postSettings({ on: true, pairs: confirmedPairs, limits: confirmedLimits, exec: confirmedExec }),
      done: () => '实盘已打开：按策略信号下真实订单',
    });
  };
  const renderField = <K extends string>(field: { key: K; label: string; min: number; hint: string }, value: string, error: string | undefined, onChange: (text: string) => void) => (
    <label className="vl-field" key={field.key}>{field.label}
      <input inputMode={field.min < 0 ? 'text' : 'decimal'} aria-invalid={error ? true : undefined} value={value} onChange={event => onChange(event.target.value)} />
      <small className={error ? 'vl-warn' : undefined}>{error ?? field.hint}</small>
    </label>
  );
    const posMetric = summarizeLivePositionMetric(view.positions, saved.limits.maxOpen, usd(saved.limits.perTradeUsd, 0));
    return <section className="panel" aria-label="实盘开关">
    <div className="panel-heading"><h2>实盘</h2><span className="muted">在「总览」给配对选自适应或普通即加入实盘；凭据在「设置」</span></div>
    <div className="vl-actions vl-pause">
      {saved.on ? view.halt ? <Badge tone="bad">已停止</Badge> : <Badge tone="ok">实盘运行中</Badge> : <Badge tone="warn">实盘关闭</Badge>}
      {saved.on
        ? <button type="button" className="button secondary" disabled={write.busy !== null} title={write.busy !== null ? '实盘请求提交中，请稍候' : undefined} onClick={() => send({ on: false }, '实盘已关闭：不再开新仓，已有实盘持仓仍按策略平仓')}>关闭实盘</button>
        : <button
            type="button"
            className="button primary"
            disabled={write.busy !== null || !liveReady || !parsed.ok || !parsedExec.ok || !active.length}
            title={write.busy !== null
              ? '实盘请求提交中，请稍候'
              : !liveReady
                ? '实盘状态未就绪，请等待刷新成功后再打开'
                : !parsed.ok
                  ? parsed.error
                  : !parsedExec.ok
                    ? parsedExec.error
                    : !active.length
                      ? '请先在「总览」启用至少一个双行情流配对'
                      : undefined}
            onClick={() => void turnOn()}
          ><Play size={14} aria-hidden="true" />打开实盘</button>}
      <span className="muted">{saved.on ? '关闭只停开新仓，已有实盘持仓照常按策略平仓' : !liveReady ? '实盘状态未就绪，请等待刷新成功后再打开' : active.length ? '打开前先确认两边账户有足够保证金' : '先在「总览」启用至少一个双行情流配对'}</span>
    </div>
    <section className="vl-metrics" aria-label="实盘汇总">
      <Metric label="实盘累计净盈亏" value={signedUsd(view.totals.netUsd)} tone={tone(view.totals.netUsd)} foot={`${view.totals.trades} 笔，胜率 ${view.totals.trades ? percent(view.totals.wins / view.totals.trades) : '—'}`} />
      <Metric label="今日（UTC）" value={signedUsd(view.todayNetUsd)} tone={tone(view.todayNetUsd)} foot={`亏损上限 ${usd(saved.limits.dailyLossUsd, 0)}`} />
      <Metric label="实盘持仓" value={posMetric.value} foot={posMetric.foot} />
    </section>
    {view.lastSkip ? <p className="vl-note">最近一次没有开仓：{stampText(view.lastSkip.at)} {pairLabel(view.lastSkip.symbol).symbol}（{pairLabel(view.lastSkip.symbol).short}），{view.lastSkip.reason}</p> : null}
    {(view.privateStreams.lighter || view.privateStreams.rh || view.entropyExec || view.skipStats.total > 0) ? <div className="vl-live-status">
      {(['lighter', 'rh'] as const).map(venue => {
        const st = view.privateStreams[venue];
        if (!st) return null;
        const label = st.subscribed ? 'WS 已订阅' : st.connected ? 'WS 连接中' : 'WS 未连';
        const sendText = (st.wsSendHits ?? 0) > 0 || (st.wsSendFallbacks ?? 0) > 0 ? ` · 发单 WS ${st.wsSendHits ?? 0}/HTTP ${st.wsSendFallbacks ?? 0}` : '';
        return <span key={venue} className="muted"><Badge tone={st.subscribed ? 'ok' : 'warn'}>{view.venueNames[venue]} {label}</Badge> 命中 {st.wsHits} · 回退 {st.restFallbacks}{sendText}{st.reconnects ? ` · 重连 ${st.reconnects}` : ''}{st.lastError ? `（${st.lastError}）` : ''}</span>;
      })}
      {view.entropyExec ? <span className="muted">
        <Badge tone={view.entropyExec.connected && !(view.entropyExec.wsSendDisabledUntil && view.entropyExec.wsSendDisabledUntil > view.now) ? 'ok' : 'warn'}>
          {view.venueNames.entropy} {view.entropyExec.wsSendDisabledUntil && view.entropyExec.wsSendDisabledUntil > view.now ? 'WS 熔断转 HTTP' : view.entropyExec.connected ? 'WS 下单就绪' : 'WS 未连'}
        </Badge> 发单 WS {view.entropyExec.wsSendHits} · 回退 HTTP {view.entropyExec.wsSendFallbacks}{view.entropyExec.reconnects ? ` · 重连 ${view.entropyExec.reconnects}` : ''}{view.entropyExec.lastError ? `（${view.entropyExec.lastError}）` : ''}
      </span> : null}
      {view.skipStats.total > 0 ? <span className="muted">今日跳过 {view.skipStats.total} 次（{Object.entries(view.skipStats.byReason).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, n]) => `${k} ${n}`).join(' · ')}）</span> : null}
    </div> : null}
    <div className="vl-live-active-head">
      <h3 className="vl-live-sub">当前实盘配对（{active.length} 个）</h3>
      <a className="vl-inline-link" href={varLighterHref('overview')}>去总览调整 →</a>
    </div>
    {active.length ? <ul className="vl-combos">{active.map(item => { const lack = missing(item.key), paused = view.paused[item.key], brake = view.brakes?.[item.key]; return <li key={item.key}>
      <span className="vl-live-pairname"><span className="vl-symbol">{item.symbol}</span> {venueShort(item.a.venue)}↔{venueShort(item.b.venue)} <Badge tone={item.mode === 'adaptive' ? 'info' : 'ok'}>{item.mode === 'adaptive' ? '自适应' : '普通'}</Badge></span>
      <span className="muted">{liveCandidateStatus({ paused, brake: brake ? `自动暂停至 ${stampText(brake.until)}：${brake.reason}` : undefined, missing: lack.length ? `缺凭据：${lack.map(venue => view.venueNames[venue]).join('、')}` : undefined, enabled: item.enabled, arb: item.arb })}</span>
      <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void changePairMode(item.key, 'off', `${item.symbol}（${venueShort(item.a.venue)}↔${venueShort(item.b.venue)}）已停用并移出实盘`)}>停用</button>
    </li>; })}</ul> : <TableEmpty>当前还没有已启用的实盘配对。请前往 <a href={varLighterHref('overview')}>总览</a> 将双行情流配对切换为「自适应」或「普通」，实盘清单会自动同步。</TableEmpty>}
    {legacyUnlinked.length ? <div className="vl-actions vl-pause"><Callout tone="warning">
      检测到旧版配置中有 {legacyUnlinked.length} 个已启用策略的双行情流配对尚未纳入实盘白名单（不会开实盘单）：
      <div className="vl-live-inline">
        {legacyUnlinked.map(item => <button key={item.key} type="button" className="button secondary" disabled={write.busy !== null || !liveReady} onClick={() => void changePairMode(item.key, item.mode, `${item.symbol}（${venueShort(item.a.venue)}↔${venueShort(item.b.venue)}）已纳入实盘白名单`, `${item.symbol}（${venueShort(item.a.venue)}↔${venueShort(item.b.venue)}）`)}>
          纳入实盘：{item.symbol}（{venueShort(item.a.venue)}↔{venueShort(item.b.venue)}）
        </button>)}
      </div>
    </Callout></div> : null}
    {catalogReady && legacyOrphanKeys.length ? <div className="vl-actions vl-pause"><Callout tone="info">
      检测到 {legacyOrphanKeys.length} 个未启用策略或已不在目录中的遗留实盘白名单项（{legacyOrphanKeys.map(k => `${pairLabel(k).symbol}（${pairLabel(k).short}）`).join('、')}）。
      <div className="vl-live-inline">
        <button type="button" className="button secondary" disabled={write.busy !== null || !liveReady} onClick={() => void clearOrphans()}>清理无效白名单</button>
      </div>
    </Callout></div> : null}
    <details className="vl-help" open={paramsOpen} onToggle={event => setParamsOpen(event.currentTarget.open)}>
    <summary>限额与执行参数（单笔 ≤ {usd(saved.limits.perTradeUsd, 0)}、同时 ≤ {saved.limits.maxOpen} 笔、日亏 ≤ {usd(saved.limits.dailyLossUsd, 0)}）{dirty ? <span className="vl-warn"> · 有未保存的修改</span> : null}</summary>
    <h3 className="vl-live-sub">限额</h3>
    <div className="vl-fields">
      {LIVE_LIMIT_FIELDS.map(field => renderField(field, limits[field.key], limitErrors[field.key], text => setForm(value => ({ ...value, limits: { ...value.limits, [field.key]: text } }))))}
    </div>
    <h3 className="vl-live-sub">资金与杠杆</h3>
    <div className="vl-fields">
      {coreExecFields.map(field => renderField(field, execForm[field.key], execErrors[field.key], text => setForm(value => ({ ...value, exec: { ...value.exec, [field.key]: text } }))))}
      <label className="vl-field vl-live-check"><span>余额自适应</span>
        <span className="vl-live-checkrow"><input type="checkbox" checked={execForm.autoSizeByBalance} disabled={write.busy !== null} onChange={event => { const on = event.target.checked; setForm(value => ({ ...value, exec: { ...value.exec, autoSizeByBalance: on } })); }} />余额不足按 95% 自动缩量</span>
        <small>可用余额 × 倍率上限不足单笔名义时按 95% 自动缩量，避免整笔拒单</small>
      </label>
    </div>
    <details className="vl-help vl-live-adv" open={advOpen} onToggle={event => setAdvOpen(event.currentTarget.open)}>
      <summary>
        高级执行与开仓刹车（{advExecFields.length + (execForm.firstLeg !== undefined ? 1 : 0) + brakeFields.length} 项）
        {hasAdvErrors ? <span className="vl-warn"> · {advErrors} 项格式错误</span> : <span className="muted"> · 展开调整先发腿、滑点微调、对冲重试与自动暂停规则</span>}
      </summary>
      <div className="vl-fields">
        {advExecFields.map(field => renderField(field, execForm[field.key], execErrors[field.key], text => setForm(value => ({ ...value, exec: { ...value.exec, [field.key]: text } }))))}
        {execForm.firstLeg === undefined ? null : <label className="vl-field">开仓先发哪条腿
          <select value={execForm.firstLeg} disabled={write.busy !== null} onChange={event => { const firstLeg = event.target.value as LiveExecSettings['firstLeg']; setForm(value => ({ ...value, exec: { ...value.exec, firstLeg } })); }}>
            {LIVE_FIRST_LEG_OPTIONS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select>
          <small>仅顺序模式生效（自适应套利并发 IOC 跳过此项）；默认先发 Entropy 腿（XYZ 同通道），另一条腿按实际成交量对冲</small>
        </label>}
        {brakeFields.map(field => renderField(field, execForm[field.key], execErrors[field.key], text => setForm(value => ({ ...value, exec: { ...value.exec, [field.key]: text } }))))}
      </div>
      <p className="vl-note">开仓刹车与新鲜度检查只拦开新仓，不影响已有持仓的第二腿、回补与平仓。自动暂停到期自行恢复。</p>
    </details>
    <div className="vl-actions">
      {diverged && dirty ? <Callout tone="warning" role="status" action={{ label: '放弃修改，载入服务器设置', onClick: loadServer }}>服务器上的实盘设置已更新，这里的修改还没保存；保存会以这里为准。</Callout> : null}
      <button
        type="button"
        className="button primary"
        disabled={!liveReady || !parsed.ok || !parsedExec.ok || !dirty || write.busy !== null}
        title={write.busy !== null
          ? '实盘请求提交中，请稍候'
          : !liveReady
            ? '实盘状态未就绪，请等待刷新成功后再保存'
            : !parsed.ok
              ? parsed.error
              : !parsedExec.ok
                ? parsedExec.error
                : !dirty
                  ? '限额与执行参数尚无未保存的修改'
                  : undefined}
        onClick={() => save('实盘限额与执行参数已保存')}
      >{write.busy === 'settings' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}保存限额与执行参数</button>
      {!parsed.ok ? <Callout tone="warning" role="status">{parsed.error}</Callout> : !parsedExec.ok ? <Callout tone="warning" role="status">{parsedExec.error}</Callout> : null}
    </div>
    <p className="vl-note">实盘只用专门的账户：这些账户上不要手动开仓，也不要让别的程序交易，否则持仓对不上会自动停止。第二腿在等待时限内重试后仍没补齐时，第一腿多出的部分会反向平掉（记一次单腿）；同一配对连续两次单腿会暂停该配对。</p>
    </details>
    {write.message ? <div className="vl-actions"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
  </section>;
}
/** 各场所的下单凭据：只写不读，提交后清空输入框。 */
function KeysPanel({ view, onChanged }: { view: LiveView; onChanged: () => Promise<void> }) {
  const coreVenues: readonly KeyVenue[] = ['lighter', 'rh', 'entropy'];
  const optionalVenues = (['xyz', 'hl', 'entropy_scalp'] as const).filter(venue => venue !== 'entropy_scalp' || view.keys[venue]);
  const optionalConfiguredCount = optionalVenues.filter(venue => Boolean(view.keys[venue])).length;
  return <section className="panel" aria-label="下单凭据">
    <div className="panel-heading"><h2>下单凭据</h2><span className="muted">保存在服务器上只有 DEX 价差服务能读的文件里；页面与接口都不回显</span></div>
    <div className="vl-actions vl-pause"><Callout tone="warning">只填交易所的 API 密钥私钥或 API 钱包私钥（只能交易、不能提币）。不要填主钱包私钥或助记词。请通过 HTTPS 或可信网络打开本页再录入。</Callout>
      {view.keysProblem ? <Callout tone="error">{view.keysProblem}</Callout> : null}
      {view.signerProblem ? <Callout tone="warning">Lighter 签名器不可用：{view.signerProblem}。两条 Lighter 链暂时下不了单，Entropy / XYZ 不受影响。</Callout> : null}</div>
    <div className="vl-live-keys">{coreVenues.map(venue => <KeyForm key={venue} venue={venue} configured={Boolean(view.keys[venue])} onChanged={onChanged} />)}</div>
    {optionalVenues.length ? <details className="vl-help" open={optionalConfiguredCount > 0 || undefined}>
      <summary>可选独立子账户凭据（XYZ / HL 主盘，已单独配置 {optionalConfiguredCount} / {optionalVenues.length} 个；默认留空自动复用主 Entropy）</summary>
      <div className="vl-live-keys">{optionalVenues.map(venue => <KeyForm key={venue} venue={venue} configured={Boolean(view.keys[venue])} onChanged={onChanged} />)}</div>
    </details> : null}
  </section>;
}
function KeyForm({ venue, configured, onChanged }: { venue: KeyVenue; configured: boolean; onChanged: () => Promise<void> }) {
  const configuredRef = useRef(configured);
  configuredRef.current = configured;
  const spec = KEY_FIELDS[venue];
  const empty = Object.fromEntries(spec.fields.map(field => [field.key, ''])) as Record<string, string>;
  const [form, setForm] = useState(empty);
  const write = useGuardedWrite();
  const missingFields = spec.fields.filter(field => !field.optional && !form[field.key]!.trim()).map(field => field.label);
  const filled = missingFields.length === 0;
  const submit = () => {
    const body = { venue, ...Object.fromEntries(spec.fields.map(field => [field.key, form[field.key]!.trim()])) };
    // 无论成败都清掉私钥输入框。
    setForm(value => ({ ...value, privateKey: '' }));
    void write.run('set', () => api(`${LIVE_PATH}/keys`, { body, timeoutMs: VARLIGHTER_AGENT_CHECK_TIMEOUT_MS }), () => { setForm(empty); void onChanged(); return `${spec.title} 的凭据已保存`; });
  };
  const remove = () => write.confirmAndRun({
    key: 'remove',
    canRun: () => configuredRef.current,
    confirm: { message: `移除 ${spec.title} 的下单凭据？移除后这个场所不能再下单。`, title: '移除下单凭据', confirmLabel: '确认移除', tone: 'danger' },
    afterConfirm: () => configuredRef.current,
    send: () => api(`${LIVE_PATH}/keys/remove`, { body: { venue } }),
    done: () => { void onChanged(); return `${spec.title} 的凭据已移除`; },
  });
  return <form className="vl-live-key" autoComplete="off" onSubmit={event => { event.preventDefault(); if (filled && write.busy === null) submit(); }}>
    <div className="vl-live-keyhead"><strong>{spec.title}</strong>{configured ? <Badge tone="ok">已录入</Badge> : <Badge>未录入</Badge>}</div>
    <small>{spec.hint}</small>
    {spec.fields.map(field => <label className="vl-field" key={field.key}>{field.label}
      <input type={field.secret ? 'password' : 'text'} autoComplete={field.secret ? 'new-password' : 'off'} spellCheck={false} value={form[field.key]} placeholder={field.optional ? '不用子账户时留空' : configured ? '已录入，重新填写即替换' : ''}
        onChange={event => setForm(value => ({ ...value, [field.key]: event.target.value }))} />{field.hint ? <small>{field.hint}</small> : null}</label>)}
    <div className="vl-live-inline">
      <button
        type="submit"
        className="button primary"
        disabled={!filled || write.busy !== null}
        title={write.busy !== null ? '凭据提交中，请稍候' : !filled ? `请先填写必填项：${missingFields.join('、')}` : undefined}
      >{write.busy === 'set' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <KeyRound size={14} aria-hidden="true" />}{configured ? '替换' : '保存'}</button>
      {configured ? <button type="button" className="button secondary" disabled={write.busy !== null} title={write.busy !== null ? '凭据提交中，请稍候' : undefined} onClick={() => void remove()}><Trash2 size={14} aria-hidden="true" />移除</button> : null}
    </div>
    {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
  </form>;
}

function PositionsPanel({ view, onChanged }: { view: LiveView; onChanged: () => Promise<void> }) {
  const positionsRef = useRef(view.positions);
  positionsRef.current = view.positions;
  const marksRef = useRef(view.marks);
  marksRef.current = view.marks;
  const nowRef = useRef(view.now);
  nowRef.current = view.now;
  const write = useGuardedWrite();
  const rows = useMemo(() => groupLivePositions(view.positions, view.marks, view.now), [view.positions, view.marks, view.now]);
  const close = (position: LivePosition) => write.confirmAndRun({
    key: `close:${position.id}`,
    canRun: () => canManualClosePosition(position),
    confirm: { message: `在两个交易所平掉 ${pairLabel(position.symbol).symbol}（${pairLabel(position.symbol).short}）的实盘持仓？`, title: '平掉实盘持仓', confirmLabel: '确认平仓', tone: 'danger' },
    afterConfirm: () => positionsRef.current.some(item => item.id === position.id && canManualClosePosition(item)),
    send: () => dexCommand('live-close', { id: position.id }),
    done: () => { void onChanged(); return '已开始平仓，结果见下方'; },
  });
  const closeNet = (group: LivePositionGroup) => {
    const confirmedIds = [...group.closeableIds].sort();
    const label = pairLabel(group.symbol);
    const dirText = directionLabel(group.direction, label.a, label.b);
    const partialNote = confirmedIds.length < group.slices.length
      ? '（其中有在处理中或待人工处理的部分，本次只平可平的部分）'
      : '';
    const pnlText = group.estNetUsd !== null ? `，估算净浮盈 ${signedUsd(group.estNetUsd)}` : '';
    return write.confirmAndRun({
      key: `close-net:${group.key}`,
      canRun: () => confirmedIds.length > 0 && !group.closeBlockedByCarrierOrPending,
      confirm: {
        message: `在两个交易所平掉 ${label.symbol}（${label.short} · ${dirText}）的实盘持仓${partialNote}？A 腿合计 ${price(group.closeableQtyA)} ${view.venueNames[group.aLeg.venue]}，B 腿合计 ${price(group.closeableQtyB)} ${view.venueNames[group.bLeg.venue]}${pnlText}。优先发 1 笔并发只减仓汇总单，未成尾量自动宽滑点平净。`,
        title: '平掉实盘持仓',
        confirmLabel: confirmedIds.length < group.slices.length ? '确认平可平部分' : '确认平仓',
        tone: 'danger',
      },
      afterConfirm: () => {
        const latest = groupLivePositions(positionsRef.current, marksRef.current, nowRef.current)
          .find((item): item is LivePositionGroup => item.kind === 'group' && item.key === group.key);
        if (!latest || latest.closeBlockedByCarrierOrPending) {
          void write.dialog.alert('确认期间该标的持仓已变化或已有协调/在途订单执行，已取消本次平仓，请核对后再试', { title: '持仓已变更', tone: 'warning' });
          return false;
        }
        const latestIds = [...latest.closeableIds].sort();
        if (latestIds.length !== confirmedIds.length || latestIds.some((id, idx) => id !== confirmedIds[idx])) {
          void write.dialog.alert('确认期间该标的持仓已变化，已取消本次平仓，请核对后再试', { title: '持仓已变更', tone: 'warning' });
          return false;
        }
        return true;
      },
      send: () => dexCommand('live-close', netCloseBody(group.symbol, group.direction, confirmedIds)),
      done: () => { void onChanged(); return `已开始平掉 ${label.symbol}，结果见下方`; },
    });
  };
  const dismiss = (position: LivePosition) => write.confirmAndRun({
    key: `dismiss:${position.id}`,
    canRun: () => position.state === 'stuck',
    confirm: { message: `把 ${pairLabel(position.symbol).symbol}（${pairLabel(position.symbol).short}）这笔实盘持仓标记为已结束？这一步不发任何订单，只改记录；请先在两个交易所把剩余持仓手动处理干净。`, title: '标记为已人工处理', confirmLabel: '已处理干净，标记结束', tone: 'danger' },
    afterConfirm: () => positionsRef.current.some(item => item.id === position.id && item.state === 'stuck'),
    send: () => dexCommand('live-dismiss', { id: position.id, confirm: 'DISMISS' }),
    done: () => { void onChanged(); return '已标记为结束'; },
  });
  const carrierBadgeText = (position: LivePosition): string => {
    if (position.l2NetExec?.mode === 'cross_zero_flip') return '一枪跨零翻仓中';
    if (position.l2NetExec?.closeReason === 'manual') return '手动平仓中';
    return '协调平仓中';
  };
  const renderPositionRow = (
    position: LivePosition,
    cells: ReturnType<typeof positionMarkCells>,
    options?: { rowClass?: string; sliceIndex?: number },
  ) => {
    const label = pairLabel(position.symbol);
    const isSlice = options?.sliceIndex !== undefined;
    return <tr key={position.id} className={options?.rowClass}>
      <td>
        {isSlice ? <div className="vl-pos-slice-id"><span>待人工处理的一笔</span><small>{stampText(position.openedAt)}</small></div>
          : <><span className="vl-symbol">{label.symbol}</span><small>{label.short} · {directionLabel(position.direction, label.a, label.b)}</small></>}
      </td>
      <td><Badge tone={STATE_TONE[position.state]}>{STATE_TEXT[position.state]}</Badge>
        {position.openMode === 'parallel_ioc' ? <Badge tone="info">并发 IOC</Badge> : null}
        {position.strategy?.arb ? <Badge>自适应</Badge> : null}
        {position.l2NetExec ? <Badge tone="info">{carrierBadgeText(position)}</Badge> : null}
        {position.closingBy ? <Badge tone="warn">协调锁定中</Badge> : null}
        {[position.pending, position.pendingB].map(order => order && <small key={order.clientId}>{position[order.leg].venue} · {position[order.leg].symbol} · 订单 {order.clientId}</small>)}
        {position.state === 'stuck' && [position.a, position.b].map(leg => <small key={leg.venue}>{leg.venue} · 原账户指纹 {leg.accountHash ?? '旧记录未保存'}</small>)}
        {position.note ? <small className="vl-live-note">{position.note}</small> : null}</td>
      <td className={`num${cells.pnlTone ? ` vl-${cells.pnlTone}` : ''}`}>{cells.pnl}{cells.pnlFoot ? <small>{cells.pnlFoot}</small> : null}</td>
      <td className="num">{cells.entry}{cells.entryFoot ? <small>{cells.entryFoot}</small> : null}</td>
      <td className="num" title={cells.exitTitle || undefined}>{cells.exit}{cells.exitFoot ? <small>{cells.exitFoot}</small> : null}</td>
      <td className={`num${cells.stopWarn ? ' vl-warn' : ''}`}>{cells.stop}{cells.stopFoot ? <small>{cells.stopFoot}</small> : null}</td>
      <td className="num">{cells.hold}{cells.holdFoot ? <small>{cells.holdFoot}</small> : null}</td>
      <td className="num">{price(legQty(position, 'a'))} @ {price(avg(position.a.entryQuote, position.a.qty))}<small>{view.venueNames[position.a.venue]} {position.a.side === 'buy' ? '多' : '空'}{position.a.estimated ? ' · 估' : ''}</small></td>
      <td className="num">{price(legQty(position, 'b'))} @ {price(avg(position.b.entryQuote, position.b.qty))}<small>{view.venueNames[position.b.venue]} {position.b.side === 'buy' ? '多' : '空'}{position.b.estimated ? ' · 估' : ''}</small></td>
      <td className="vl-stick">{canManualClosePosition(position) ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void close(position)}>{write.busy === `close:${position.id}` ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <X size={14} aria-hidden="true" />}平仓</button>
        : position.state === 'stuck' ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void dismiss(position)}>已人工处理</button> : null}</td>
    </tr>;
  };
  return <section className="panel" aria-label="实盘持仓">
    <div className="panel-heading"><h2>实盘持仓</h2><span className="muted">每个标的只列两腿合计持仓与加权均价；浮盈、价差与平仓线单位为基点</span></div>
    {write.message ? <div className="vl-actions vl-pause"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
    {rows.length ? <div className="vl-table"><table>
      <thead><tr><th>标的 · 方向</th><th>状态</th>
        <th className="num" title="按可成交价现在平掉相对入场的基点（不含手续费）；小字是按两腿实际成交均价、扣掉开平双边手续费后的估算净额（不计全局模拟滑点）">浮盈</th>
        <th className="num" title="按两腿实际成交均价算的入场价差；小字是开仓信号里的价差，以及实际成交比信号好还是差多少基点（已按方向换算）">入场价差</th>
        <th className="num" title="中间价还偏离现在的基线多少 / 当前有效出场线（自适应单向收紧并随持有时间向保利位衰减）；降到出场线及以下回归平仓，悬停看开仓出场线与基线">偏离 / 出场线</th>
        <th className="num" title="浮亏到止损线还差多少基点">距止损</th>
        <th className="num" title="已持有 / 最长持有">持有</th><th className="num">A 腿 数量 @ 均价</th><th className="num">B 腿 数量 @ 均价</th><th className="vl-stick" /></tr></thead>
      <tbody>{rows.map(item => {
        if (item.kind === 'carrier') {
          return renderPositionRow(item.position, item.cells, { rowClass: 'vl-pos-carrier' });
        }
        if (item.slices.length === 1) {
          return renderPositionRow(item.slices[0]!, item.cells);
        }
        const label = pairLabel(item.symbol);
        // 只列两腿合计；需要人工处理的那一笔另起一行，保留「已人工处理」入口。
        const visibleSlices = item.slices.map((slice, index) => ({ slice, index })).filter(({ slice }) => slice.state === 'stuck');
        const closeLabel = item.closeableIds.length < item.slices.length ? '平可平部分' : '平仓';
        return <Fragment key={item.key}>
          <tr className={`vl-pos-group${item.hasStuck ? ' vl-pos-has-stuck' : ''}`}>
            <td><span className="vl-symbol">{label.symbol}</span><small>{label.short} · {directionLabel(item.direction, label.a, label.b)}</small></td>
            <td>
              <div className="vl-pos-badges">
                {item.stateCounts.map(({ state }) => (
                  <Badge key={state} tone={STATE_TONE[state]}>{STATE_TEXT[state]}</Badge>
                ))}
                {item.lockedCount > 0 ? <Badge tone="warn">协调锁定中</Badge> : null}
                {item.hasParallel ? <Badge tone="info">并发 IOC</Badge> : null}
                {item.hasArb ? <Badge>自适应</Badge> : null}
              </div>
              {item.hasStuck ? <small className="vl-live-note vl-warn">有需要人工处理的部分，见下一行</small> : null}
            </td>
            <td className={`num${item.cells.pnlTone ? ` vl-${item.cells.pnlTone}` : ''}`}>{item.cells.pnl}{item.cells.pnlFoot ? <small>{item.cells.pnlFoot}</small> : null}</td>
            <td className="num">{item.cells.entry}{item.cells.entryFoot ? <small>{item.cells.entryFoot}</small> : null}</td>
            <td className="num" title={item.cells.exitTitle || undefined}>{item.cells.exit}{item.cells.exitFoot ? <small>{item.cells.exitFoot}</small> : null}</td>
            <td className={`num${item.cells.stopWarn ? ' vl-warn' : ''}`}>{item.cells.stop}{item.cells.stopFoot ? <small>{item.cells.stopFoot}</small> : null}</td>
            <td className="num">{item.cells.hold}{item.cells.holdFoot ? <small>{item.cells.holdFoot}</small> : null}</td>
            <td className="num">{price(item.aLeg.remQty)} @ {price(item.aLeg.avgPrice)}<small>{view.venueNames[item.aLeg.venue]} {item.aLeg.side === 'buy' ? '多' : '空'}{item.aLeg.estimated ? ' · 估' : ''}</small></td>
            <td className="num">{price(item.bLeg.remQty)} @ {price(item.bLeg.avgPrice)}<small>{view.venueNames[item.bLeg.venue]} {item.bLeg.side === 'buy' ? '多' : '空'}{item.bLeg.estimated ? ' · 估' : ''}</small></td>
            <td className="vl-stick">
              {item.closeableIds.length > 0 ? (
                <button
                  type="button"
                  className="button secondary"
                  disabled={write.busy !== null || item.closeBlockedByCarrierOrPending}
                  title={item.closeBlockedByCarrierOrPending ? '该标的有协调单或在途订单正在执行，请稍候' : undefined}
                  onClick={() => void closeNet(item)}
                >
                  {write.busy === `close-net:${item.key}` ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <X size={14} aria-hidden="true" />}
                  {closeLabel}
                </button>
              ) : null}
            </td>
          </tr>
          {visibleSlices.map(({ slice, index }) => renderPositionRow(
            slice,
            positionMarkCells(view.marks?.[slice.id], view.now - slice.openedAt, slice),
            { rowClass: 'vl-pos-slice', sliceIndex: index },
          ))}
        </Fragment>;
      })}</tbody></table></div> : <TableEmpty>{view.settings.on ? '没有实盘持仓，等待勾选的配对出现开仓信号' : '实盘关闭，没有实盘持仓'}</TableEmpty>}
  </section>;
}

/** 成交表只逐行列有成交的持仓；没成交就结束的（第一腿未成交等）汇总成一行计数，明细收在折叠里。 */
function TradesPanel({ view, traded }: { view: LiveView; traded: LivePosition[] }) {
  const outcomes = liveOutcomes(view);
  const untraded = untradedPositions(view.trades);
  return <div className="vl-columns">
    <section className="panel" aria-label="实盘成交">
      <div className="panel-heading"><h2>实盘成交</h2><span className="muted">有成交的最近 {traded.length} 笔，净盈亏已扣手续费</span></div>
      <div className="vl-note vl-live-outcomes" aria-label="已结束持仓的结果计数">
        <span>今天（UTC）：{outcomeText(outcomes.today)}</span>
        <span>累计：{outcomeText(outcomes.total)}</span>
        {outcomes.recent !== null ? <span>按最近 {outcomes.recent} 笔已结束的持仓统计</span> : null}
      </div>
      {traded.length ? <div className="vl-table"><table>
        <thead><tr><th>标的 · 方向</th><th className="num">净盈亏</th><th>结束</th><th>原因</th><th className="num">A 开 / 平</th><th className="num">B 开 / 平</th></tr></thead>
        <tbody>{traded.map(trade => { const label = pairLabel(trade.symbol), telemetry = tradeTelemetrySummary(trade); return <tr key={trade.id}>
          <td>{label.symbol}{trade.openMode === 'parallel_ioc' ? <Badge tone="info">并发 IOC</Badge> : null}{trade.strategy?.arb ? <Badge>自适应</Badge> : null}<small>{label.short} · {directionLabel(trade.direction, label.a, label.b)}{trade.singleLeg ? ' · 单腿' : ''}</small></td>
          <td className={`num vl-${tone(trade.netUsd) || 'dim'}`}>{signedUsd(trade.netUsd)}{trade.a.estimated || trade.b.estimated ? <small>含估算价</small> : null}</td>
          <td>{trade.closedAt ? stampText(trade.closedAt) : '—'}<small>持有 {duration((trade.closedAt ?? trade.updatedAt) - trade.openedAt)}</small></td>
          <td className="wrap">{reasonLabel(trade.closeReason)}{telemetry ? <small>{telemetry}</small> : null}{trade.note ? <small>{trade.note}</small> : null}</td>
          <td className="num">{price(avg(trade.a.entryQuote, trade.a.qty))} / {price(avg(trade.a.exitQuote, trade.a.exitQty))}<small>{price(trade.a.qty)}</small></td>
          <td className="num">{price(avg(trade.b.entryQuote, trade.b.qty))} / {price(avg(trade.b.exitQuote, trade.b.exitQty))}<small>{price(trade.b.qty)}</small></td>
        </tr>; })}</tbody></table></div> : <TableEmpty>还没有有成交的实盘持仓</TableEmpty>}
      {untraded.length ? <details className="vl-help">
        <summary>最近未成交 {untraded.length} 笔（最近 {view.trades.length} 笔已结束的持仓内）</summary>
        <ul className="vl-events">{untraded.map(item => { const label = pairLabel(item.symbol); return <li key={item.id}><time>{stampText(item.closedAt ?? item.updatedAt)}</time>
          <span><b>{label.symbol} {label.short}</b>{reasonLabel(item.closeReason)}{item.note ? `：${item.note}` : ''}</span></li>; })}</ul>
      </details> : null}
    </section>
    <section className="panel" aria-label="实盘事件">
      <div className="panel-heading"><h2>实盘事件</h2><span className="muted">最近 {view.events.length} 条</span></div>
      {view.events.length ? <ul className="vl-events">{view.events.map(event => <li key={event.id}><time>{stampText(event.at)}</time><span><b>{event.symbol ? `${pairLabel(event.symbol).symbol} ${pairLabel(event.symbol).short}` : '全局'}</b>{event.message}</span></li>)}</ul> : <TableEmpty>暂无事件</TableEmpty>}
    </section>
  </div>;
}

/** 有成交持仓的逐单遥测按角色汇总，加上第一腿未成交率与单腿次数。逐单遥测只有有成交的持仓，开仓第一腿在里面必然成交，它的成交率改用开仓结果计数算。 */
function ExecQualityPanel({ view, traded }: { view: LiveView; traded: LivePosition[] }) {
  const stats = orderTelemetryStats(traded);
  const outcomes = liveOutcomes(view);
  const total = outcomes.total, miss = firstLegMissRate(total), missed = firstLegMissed(total);
  const scope = outcomes.recent === null ? '累计' : `最近 ${outcomes.recent} 笔已结束的内`;
  return <section className="panel" aria-label="执行质量">
    <div className="panel-heading"><h2>执行质量</h2><span className="muted">逐单遥测取有成交的最近 {stats.positions} 笔持仓（至多 50 笔）共 {stats.orders} 笔单；滑点为逆向，正值是成交劣于预期价</span></div>
    <section className="vl-metrics inset" aria-label="开仓结果">
      <Metric label="第一腿未成交率" value={percent(miss, 1)} tone={miss ? 'warn' : ''} foot={`发出去没成交 ${missed} / 发出第一腿 ${total.traded + missed} 笔（${scope}）${total.unsent ? `；另有 ${total.unsent} 笔发单前就放弃，不计` : ''}`} />
      <Metric label="单腿" value={`${total.singleLeg} 次`} tone={total.singleLeg ? 'down' : ''} foot={`有成交 ${total.traded} 笔里（${scope}）`} />
    </section>
    {stats.roles.length ? <div className="vl-table"><table>
      <thead><tr><th>角色</th><th className="num">笔数</th><th className="num">成交率</th><th className="num" title="逆向滑点（基点）；没成交、缺预期价、成交均价是估算的不计">滑点均值</th><th className="num">滑点 P50 / P90</th><th className="num" title="发出到拿到成交结果">发单→确认 P50 / P90</th><th className="num" title="信号时刻到发出这笔单；开仓第二腿从第一腿确认成交算起">信号→发单 P50</th><th>确认来源</th></tr></thead>
      <tbody>{stats.roles.map(item => <tr key={item.role}>
        <td>{item.label}</td>
        <td className="num">{item.orders}<small>有成交 {item.filled}</small></td>
        <td className="num">{item.role === 'openA' ? <>{percent(miss === null ? null : 1 - miss)}<small>{scope}，含没成交的 {missed} 笔</small></> : percent(item.fillRate)}</td>
        <td className="num">{item.slipMean === null ? '—' : `${bps(item.slipMean, 2)} 基点`}<small>{item.slipSamples} 笔计入</small></td>
        <td className="num">{bps(item.slipP50, 2)} / {bps(item.slipP90, 2)}</td>
        <td className="num">{msText(item.confirmP50)} / {msText(item.confirmP90)}</td>
        <td className="num">{msText(item.signalP50)}</td>
        <td>{item.sources.map(source => `${source.label} ${percent(source.share)}`).join(' · ')}</td>
      </tr>)}</tbody></table></div> : <TableEmpty>有成交的持仓里还没有逐单记录</TableEmpty>}
  </section>;
}

const BREAKDOWN_PARTS: readonly { kind: BreakdownKind; field: 'byPair' | 'byDay' | 'byReason'; title: string; head: string }[] = [
  { kind: 'pair', field: 'byPair', title: '按配对', head: '配对' }, { kind: 'day', field: 'byDay', title: '按日（UTC，最近 14 天）', head: '日期' }, { kind: 'reason', field: 'byReason', title: '按平仓原因', head: '原因' },
];
function BreakdownPanel({ breakdown }: { breakdown: NonNullable<LiveView['breakdown']> }) {
  return <section className="panel" aria-label="盈亏分组">
    <div className="panel-heading"><h2>盈亏分组</h2><span className="muted">有成交的已结束实盘持仓，净额已扣手续费</span></div>
    <div className="vl-live-breakdown">{BREAKDOWN_PARTS.map(part => { const rows = breakdownRows(breakdown[part.field], part.kind); return <section key={part.kind} aria-label={`盈亏${part.title}`}>
      <h3 className="vl-live-sub">{part.title}</h3>
      {rows.length ? <div className="vl-table"><table>
        <thead><tr><th>{part.head}</th><th className="num">笔数</th><th className="num">胜率</th><th className="num">净额</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.key}>
          <td title={row.key}>{row.label}{row.sub ? <small>{row.sub}</small> : null}</td>
          <td className="num">{row.trades}</td>
          <td className="num">{percent(row.winRate)}</td>
          <td className={`num vl-${tone(row.netUsd) || 'dim'}`}>{signedUsd(row.netUsd)}</td>
        </tr>)}</tbody></table></div> : <TableEmpty>暂无</TableEmpty>}
    </section>; })}</div>
  </section>;
}
const ENTROPY_COST_PATH = `${VARLIGHTER_BASE}/entropy-cost`;
type CostRange = '14d' | '30d' | 'all';
const COST_RANGES: readonly { id: CostRange; label: string }[] = [
  { id: '14d', label: '14 天' }, { id: '30d', label: '30 天' }, { id: 'all', label: '全部' },
];
const COST_ACCOUNTS: readonly { id: EntropyCostAccountFilter; label: string }[] = [
  { id: 'all', label: '全部账户' },
  { id: 'entropy', label: 'Entropy 主账户' },
  { id: 'entropy_scalp', label: 'Entropy 剥头皮' },
];
const PURPOSE_TEXT: Record<string, string> = { open: '开仓', hedge: '对冲', flatten: '回补', close: '平仓', flip: '反手' };

function EntropyCostPanel({ onExpired }: { onExpired: () => void }) {
  const [{ range, account }, changeCostFilters] = useListFilters('dex.entropyCost', {
    range: ['14d', '30d', 'all'], account: ['all', 'entropy', 'entropy_scalp'],
  });
  const [mountNow] = useState(() => Math.floor(Date.now() / 60_000) * 60_000);
  const path = useMemo(() => {
    if (range === '14d') return `${ENTROPY_COST_PATH}?limit=100&account=${account}`;
    if (range === '30d') return `${ENTROPY_COST_PATH}?from=${Math.max(0, mountNow - 30 * 86_400_000)}&limit=200&account=${account}`;
    return `${ENTROPY_COST_PATH}?from=0&limit=500&account=${account}`;
  }, [range, account, mountNow]);
  const resource = useLiveResource<EntropyCostView>(path, { intervalMs: 30_000, timeoutMs: 15_000, onExpired });
  const data = resource.data;
  const failure = readFailure(resource);
  const write = useWrite();
  const [payoutHype, setPayoutHype] = useState('');
  const [payoutPrice, setPayoutPrice] = useState('');
  const priceTouched = useRef(false);
  const latestHype = data?.snapshot?.hypePriceUsd ?? data?.summary.weightedHypePriceUsd ?? null;
  useEffect(() => {
    if (!priceTouched.current && !payoutPrice && latestHype !== null) setPayoutPrice(plain(latestHype, 3));
  }, [payoutPrice, latestHype]);

  const syncNow = () => {
    void write.run('sync', async () => {
      const result = await api<{ added: number; incomplete: boolean; pending?: boolean; error: string | null }>(`${ENTROPY_COST_PATH}/sync`, { body: {} });
      void resource.refresh();
      if (result.error) throw new ApiError(`同步提示：${result.error}`, 502);
      return result;
    }, result => result.pending
      ? '同步仍在进行中（接口较慢），后台完成后将自动更新，可几秒后再点一次或等待自动刷新'
      : `已同步：新增 ${result.added} 条 io 成交${result.incomplete ? '（未拉全，可再点一次继续）' : ''}`);
  };
  const exportJson = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `entropy-cost-${account}-${range}-${new Date(data.now).toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const parsedHype = payoutHype.trim() === '' ? null : Number(payoutHype);
  const parsedPrice = payoutPrice.trim() === '' ? null : Number(payoutPrice);
  const audit = data ? rebateAudit({
    notionalUsd: data.summary.usdcNotionalUsd, usdcFeeUsd: data.summary.usdcFeeUsd,
    assumedFeeBps: data.assumedFeeBps, weightedHypePriceUsd: data.summary.weightedHypePriceUsd,
    payoutHype: parsedHype !== null && Number.isFinite(parsedHype) ? parsedHype : null,
    payoutHypePrice: parsedPrice !== null && Number.isFinite(parsedPrice) ? parsedPrice : null,
  }) : null;
  const hasAnyAccount = Boolean(data?.configured || data?.accounts?.entropy || data?.accounts?.entropy_scalp);
  const byAccountRows = (['entropy', 'entropy_scalp'] as const).flatMap(accountKey => {
    const entry = data?.byAccount?.[accountKey];
    return entry ? [{ accountKey, ...entry }] : [];
  });
  const byAccountTable = byAccountRows.length ? <div className="vl-table"><table>
    <thead><tr><th>Entropy 账户</th><th className="num">成交笔数</th><th className="num">成交额</th><th className="num">交易所实扣</th><th className="num">实扣费率</th><th className="num">待返佣缺口</th><th>加权 HYPE / 同步</th></tr></thead>
    <tbody>{byAccountRows.map(row => <tr key={row.accountKey}>
      <td><Badge tone={row.accountKey === 'entropy_scalp' ? 'info' : ''}>{row.accountKey === 'entropy_scalp' ? 'Entropy 剥头皮' : '主 Entropy'}</Badge>{row.configured ? null : <small>未配置</small>}</td>
      <td className="num">{row.summary.fills} 笔<small>本平台 {row.summary.platformFills} / 外部 {row.summary.externalFills}</small></td>
      <td className="num">{usd(row.summary.notionalUsd, 2)}</td>
      <td className="num">{usd(row.summary.usdcFeeUsd, 4)}</td>
      <td className="num">
        {row.summary.actualFeeBps === null ? '—' : `${plain(row.summary.actualFeeBps, 3)} bps`}
        {typeof row.summary.expectedTier3NetFeeBps === 'number' ? <small>返后净 {plain(row.summary.expectedTier3NetFeeBps, 4)} bps</small> : null}
      </td>
      <td className={`num vl-${tone(row.summary.rebateGapUsd) || 'dim'}`}>{signedUsd(row.summary.rebateGapUsd, 4)}</td>
      <td>{row.summary.weightedHypePriceUsd === null ? '—' : usd(row.summary.weightedHypePriceUsd, 2)}<small>{row.sync.error ? row.sync.error : age(row.sync.lastOkAt ?? row.sync.lastSyncAt, data!.now)}</small></td>
    </tr>)}</tbody>
  </table></div> : null;

  return <section className="panel" aria-label="Entropy 实际成本与返佣核对">
    <div className="panel-heading">
      <h2>Entropy 实际成本与返佣核对</h2>
      <span className="muted">{data?.configured ? `后台每 5 分钟同步；上次 ${age(data.sync.lastOkAt ?? data.sync.lastSyncAt, data.now)}` : '自动采集实扣手续费与交易时刻 HYPE 价格，供下次双周返佣核对'}</span>
    </div>
    <div className="vl-toolbar">
      <div className="vl-seg" role="group" aria-label="统计区间">
        {COST_RANGES.map(item => <button type="button" key={item.id} aria-pressed={range === item.id} onClick={() => changeCostFilters({ range: item.id })}>{item.label}</button>)}
      </div>
      <div className="vl-seg" role="group" aria-label="筛选账户">
        {COST_ACCOUNTS.map(item => <button type="button" key={item.id} aria-pressed={account === item.id} onClick={() => changeCostFilters({ account: item.id })}>{item.label}</button>)}
      </div>
      <span className="grow" />
      <button type="button" className="button secondary" disabled={!hasAnyAccount || write.busy !== null} onClick={syncNow}>
        {write.busy === 'sync' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}立即同步
      </button>
      <button type="button" className="button secondary" disabled={!hasAnyAccount} onClick={exportJson}>
        <Download size={14} aria-hidden="true" />导出 JSON
      </button>
    </div>
    {write.message ? <div className="vl-actions vl-pause"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
    {data && failure ? <div className="vl-actions vl-pause"><Callout tone="warning" role="status">刷新 Entropy 成本记录失败：{failure}（停留在 {resource.receivedAt ? new Date(resource.receivedAt).toLocaleTimeString() : '—'}）</Callout></div> : null}
    {data?.sync.error ? <div className="vl-actions"><Callout tone="warning">最近采集异常：{data.sync.error}</Callout></div> : null}
    {data?.sync.incomplete ? <div className="vl-actions"><Callout tone="warning">本次同步达到请求上限或窗口未拉全，可点「立即同步」继续补齐。</Callout></div> : null}
    {!data
      ? failure ? <StatePanel kind="error" title="读取 Entropy 成本记录失败" detail={failure} /> : <StatePanel kind="loading" title="加载中…" />
      : !data.configured
        ? <>
          <TableEmpty>{account === 'entropy_scalp'
            ? '尚未配置 Entropy 剥头皮账户地址。在上方「下单凭据」录入剥头皮账户后，自动采集 io 市场实扣手续费与返佣。'
            : '尚未配置 Entropy 主账户地址。在上方「下单凭据」录入或用命令行配置只读账户后，自动采集 io 市场实扣手续费与 HYPE 价格。'}</TableEmpty>
          {byAccountTable}
        </>
        : <>
          <section className="vl-metrics inset" aria-label="Entropy 成本汇总">
            <Metric label="策略假设费率（单边 / 往返）"
              value={`${data.assumedFeeBps === null ? '按目录' : `${plain(data.assumedFeeBps, 2)} bps`} / ${data.assumedRoundTripBps === null ? '—' : `${plain(data.assumedRoundTripBps, 2)} bps`}`}
              foot={`目录原始 ${data.catalogFeeBps === null ? '—' : `${plain(data.catalogFeeBps, 2)} bps`} · 链上实扣预估 ${data.estimatedExchangeFeeBps === null ? '—' : `${plain(data.estimatedExchangeFeeBps, 3)} bps`}${typeof data.tier3NetFeeBps === 'number' ? ` · 返后净 ${plain(data.tier3NetFeeBps, 4)} bps（往返 ${plain(data.tier3RoundTripBps ?? 2 * data.tier3NetFeeBps, 4)}${typeof data.selfRebateRate === 'number' && typeof data.referrerRebateRate === 'number' ? ` · T3 ${Math.round(data.selfRebateRate * 100)}%+推荐 ${Math.round(data.referrerRebateRate * 100)}%` : ''}）` : ''}`} />
            <Metric label="区间成交额（io:*）" value={usd(data.summary.notionalUsd, 2)}
              foot={`${data.summary.fills} 笔（吃单 ${data.summary.takerFills} / 挂单 ${data.summary.makerFills} · 本平台 ${data.summary.platformFills} / 外部 ${data.summary.externalFills}）`} />
            <Metric label="交易所当下实扣"
              value={`${usd(data.summary.usdcFeeUsd, 4)}（${data.summary.actualFeeBps === null ? '—' : `${plain(data.summary.actualFeeBps, 3)} bps`}）`}
              foot={`往返约 ${data.summary.actualRoundTripBps === null ? '—' : `${plain(data.summary.actualRoundTripBps, 3)} bps`} · 前端费 ${usd(data.summary.builderFeeUsd, 4)}${data.summary.nonUsdcFeeCount ? ` · 另有 ${data.summary.nonUsdcFeeCount} 笔非 USDC 计费` : ''}`} />
            <Metric label="待返佣缺口（相对假设）"
              value={signedUsd(data.summary.rebateGapUsd, 4)}
              foot={`按当时假设合计 ${usd(data.summary.assumedFeeUsd, 4)}${typeof data.summary.expectedTier3RebateUsd === 'number'
                ? (typeof data.summary.expectedSelfRebateUsd === 'number' && typeof data.summary.expectedReferrerRebateUsd === 'number'
                  ? ` · 预期返佣（${typeof data.tier3RebateRate === 'number' ? `${Math.round(data.tier3RebateRate * 100)}%` : '130%'}）${usd(data.summary.expectedTier3RebateUsd, 4)}（自返 ${usd(data.summary.expectedSelfRebateUsd, 4)} + 推荐 ${usd(data.summary.expectedReferrerRebateUsd, 4)}，净 ${usd(data.summary.expectedTier3NetFeeUsd ?? 0, 4)}${typeof data.summary.expectedTier3NetFeeBps === 'number' ? ` / ${plain(data.summary.expectedTier3NetFeeBps, 4)} bps` : ''}）`
                  : ` · T3 预期返佣 ${usd(data.summary.expectedTier3RebateUsd, 4)}（净 ${usd(data.summary.expectedTier3NetFeeUsd ?? 0, 4)}${typeof data.summary.expectedTier3NetFeeBps === 'number' ? ` / ${plain(data.summary.expectedTier3NetFeeBps, 4)} bps` : ''}）`)
                : ''} · 成交加权 HYPE ${data.summary.weightedHypePriceUsd === null ? '—' : usd(data.summary.weightedHypePriceUsd, 2)}${data.summary.hypeCoveredNotionalRatio !== null ? `（覆盖 ${percent(data.summary.hypeCoveredNotionalRatio, 0)}）` : ''}`} />
          </section>
          <div className="vl-fields">
            <label className="vl-field">下次返佣核对 · 实领 HYPE 数量
              <input inputMode="decimal" value={payoutHype} placeholder="例：0.0037" onChange={event => setPayoutHype(event.target.value)} />
              <small>输入双周自领 HYPE（对照 T3 自返 80%）或叠加推荐人全返总额（对照 130%），立即反算真实成本</small>
            </label>
            <label className="vl-field">领币时 HYPE 单价（美元）
              <input inputMode="decimal" value={payoutPrice} placeholder="例：66.1" onChange={event => { priceTouched.current = true; setPayoutPrice(event.target.value); }} />
              <small>{latestHype === null ? '暂无最新 HYPE 价格' : `当前快照 HYPE ${usd(latestHype, 2)}`}</small>
            </label>
            <div className="vl-field">核对结论（当前区间）
              <div className="vl-metric">
                <strong>{audit ? `${audit.realOneWayBps === null ? '—' : `${plain(audit.realOneWayBps, 3)} bps`} / 往返 ${audit.realRoundTripBps === null ? '—' : `${plain(audit.realRoundTripBps, 3)} bps`}` : '—'}</strong>
                <small>{audit
                  ? `按领币价折合 ${usd(audit.rebateUsdAtPayout, 4)}${audit.rebateUsdAtTrade === null ? '' : `（按交易时 HYPE ${usd(audit.rebateUsdAtTrade, 4)}）`}；占实扣总费 ${audit.rebatePctOfTotalFee === null ? '—' : `${plain(audit.rebatePctOfTotalFee, 1)}%`}（Entropy 50% 分成的 ${audit.rebatePctOfEntropyHalf === null ? '—' : `${plain(audit.rebatePctOfEntropyHalf, 1)}%`}）${audit.deltaOneWayBps === null ? '' : `；相对假设 ${audit.deltaOneWayBps >= 0 ? '+' : ''}${plain(audit.deltaOneWayBps, 3)} bps`}`
                  : '填实领 HYPE 数量与领币币价即可核对'}</small>
              </div>
            </div>
          </div>
          {data.snapshot ? <p className="vl-note">最近账户费率快照（{stampText(data.snapshot.at)}）：Hyperliquid Taker {data.snapshot.userCrossRate === null ? '—' : `${plain(data.snapshot.userCrossRate * 10_000, 2)} bps`} · Maker {data.snapshot.userAddRate === null ? '—' : `${plain(data.snapshot.userAddRate * 10_000, 2)} bps`} · HL 推荐折扣 {data.snapshot.referralDiscount === null ? '—' : percent(data.snapshot.referralDiscount, 1)} · HYPE 质押折扣 {data.snapshot.stakingDiscount === null ? '—' : percent(data.snapshot.stakingDiscount, 1)}</p> : null}
          {byAccountTable}
          {data.fills.length ? <details className="vl-help">
            <summary>区间 io 成交明细（{data.fills.length} 笔）</summary>
            <div className="vl-table"><table>
              <thead><tr><th>成交时刻</th><th>合约</th><th>方向 · 角色</th><th className="num">成交额</th><th className="num">实扣手续费</th><th className="num">前端费</th><th className="num">当时假设 / 目录</th><th className="num">当时 HYPE</th><th>来源 / 账户</th></tr></thead>
              <tbody>{data.fills.map(fill => {
                const feeBps = fill.notionalUsd > 0 && fill.feeToken === 'USDC' ? (fill.feeUsd / fill.notionalUsd) * 10_000 : null;
                return <tr key={`${fill.account ?? 'entropy'}:${fill.tid}`}>
                  <td>{stampText(fill.time)}</td>
                  <td>{fill.coin}<small>{fill.growthMode === 'enabled' ? 'Growth' : fill.growthMode === 'disabled' ? '标准' : '未知'}{fill.deployerFeeScale !== null ? ` ×${fill.deployerFeeScale}` : ''}</small></td>
                  <td>{fill.dir ?? (fill.side === 'B' ? '买' : '卖')}<small>{fill.crossed ? '吃单 Taker' : '挂单 Maker'}</small></td>
                  <td className="num">{usd(fill.notionalUsd, 2)}<small>{price(fill.sz)} @ {price(fill.px)}</small></td>
                  <td className="num">{fill.feeToken === 'USDC' ? usd(fill.feeUsd, 5) : `${fill.feeUsd} ${fill.feeToken}`}<small>{feeBps === null ? '非 USDC' : `${plain(feeBps, 3)} bps`}</small></td>
                  <td className="num">{usd(fill.builderFeeUsd, 5)}</td>
                  <td className="num">{fill.assumedFeeBps === null ? '—' : `${plain(fill.assumedFeeBps, 2)}`} / {fill.catalogFeeBps === null ? '—' : plain(fill.catalogFeeBps, 2)} bps</td>
                  <td className="num">{fill.hypePriceUsd === null ? '—' : usd(fill.hypePriceUsd, 2)}</td>
                  <td>{fill.livePositionId ? <><Badge tone="info">本平台实盘</Badge><small>{PURPOSE_TEXT[fill.livePurpose ?? ''] ?? fill.livePurpose}</small></> : <span className="vl-dim">外部下单</span>}{fill.account ? <small>{fill.account === 'entropy_scalp' ? '剥头皮账户' : '主账户'}</small> : null}</td>
                </tr>;
              })}</tbody>
            </table></div>
          </details> : <TableEmpty>这个时间窗里还没有 io 市场的成交记录</TableEmpty>}
        </>}
  </section>;
}
