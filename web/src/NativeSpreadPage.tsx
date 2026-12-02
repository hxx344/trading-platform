import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { VENUES, VENUE_NAMES, type Venue } from '../../src/contracts.ts';
import { spreadPercent, type NativePair, type NativeTicket } from '../../src/native-spread/model.ts';
import { NATIVE_BASES, NATIVE_SYMBOLS, isNativeSymbol, nativeBaseOf, nativeVenueSymbol, normalizeNativeSymbol } from '../../src/native-spread/symbols.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { Choice, JobsSection } from './OilPage.tsx';
import type { OilJob } from './oil-types.ts';
import { errorText, type OrderConfirmMessage } from './order-confirm.ts';
import { RequestIds } from './request-ids.ts';
import { StatePanel } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';
import { makeNativeTicket, VENUE_SETTLE, type NativeForm } from './native-spread-form.ts';
import { isNativeCommand, nativeAcceptedId, nativeCommandStore, nativePreview, nativeResolution, nativeWriteRefused, type NativeCommand, type NativePreview } from './native-spread-requests.ts';
import { NATIVE_VAR_SESSION_ENDPOINTS, parseSessionView, SESSION_STATUS_LABELS, type SessionView } from './monitor-variational.ts';
import { VariationalSessionForm } from './MonitorVariationalSession.tsx';
import { NativeSpreadDetails } from './NativeSpreadDetails.tsx';

const phases = { waiting: '等待开仓', holding: '等待平仓', working: '委托执行中', review: '需人工核对', ended: '已结束' };
const modes = { open: '手动开仓', close: '手动平仓', auto: '自动开平仓' };
const time = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const pct = (value: string) => Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 6 }) + '%';
interface RuleView {
  id: string; ticket: NativeTicket; phase: keyof typeof phases; held: string; completed: number; stopping: boolean; note: string;
  positionVerified: boolean; jobId: string | null; observation: { percent: string; at: number; action: 'open' | 'close' } | null;
}
interface Desk { venues: Venue[]; transport: 'simulated' | 'live'; error: string | null; rules: RuleView[]; jobs: OilJob[] }
interface SymbolCatalog { symbols: string[]; core: string[]; source: string }

function baseOfSymbol(symbol: string): string {
  const normalized = normalizeNativeSymbol(symbol);
  if (normalized) return nativeBaseOf(normalized)!;
  return symbol.trim().toUpperCase().replace(/USDT$/, '') || 'BTC';
}

function defaultFormVenues(venues: Venue[]): { longVenue: Venue; shortVenue: Venue } {
  const first = venues[0] ?? 'binance';
  const second = venues[1] ?? (first === 'bybit' ? 'binance' : 'bybit');
  return { longVenue: first, shortVenue: second };
}

function orderText(ticket: NativeTicket) {
  const rule = ticket.automation;
  const base = baseOfSymbol(ticket.symbol);
  const cross = VENUE_SETTLE[ticket.longVenue] !== VENUE_SETTLE[ticket.shortVenue];
  return `${VENUE_NAMES[ticket.longVenue]}（${VENUE_SETTLE[ticket.longVenue]}）多 / ${VENUE_NAMES[ticket.shortVenue]}（${VENUE_SETTLE[ticket.shortVenue]}）空，每腿 ${ticket.quantity} ${base}。\n`
    + (cross ? '提示：两腿分别为 USDC 与 USDT 结算。\n' : '')
    + (rule ? `价差 ≥ ${rule.openPercent}% 开仓，≤ ${rule.closePercent}% 平仓，最多 ${rule.rounds} 轮。发出首腿前按两所报价核对每腿开仓上限 ${rule.maxLegUsdt} U。首腿成交后的市价对冲可能超过此额度。` : ticket.action === 'open' ? '两腿开仓。' : '两腿只减仓。');
}

function Ticket({
  form,
  setForm,
  availableSymbols,
  state,
  stale,
  onOpenVarSession,
  onAccepted,
  onExpired,
}: {
  form: NativeForm;
  setForm: Dispatch<SetStateAction<NativeForm>>;
  availableSymbols: readonly string[];
  state: Desk;
  stale: boolean;
  onOpenVarSession: () => void;
  onAccepted: (job: string | null) => void;
  onExpired: () => void;
}) {
  const [store] = useState(() => nativeCommandStore(location.pathname, () => window.sessionStorage));
  const [record, setRecord] = useState(store.read);
  const pending = isNativeCommand(record) ? record : null;
  const [lookup, setLookup] = useState<NativeCommand | null>(() => pending);
  const [plan, setPlan] = useState<NativePreview | null>(null), [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<OrderConfirmMessage | null>(null);
  const dialog = useDialogGuard(), sending = useRef(false), planRef = useRef(plan);
  const deskHash = useRef(location.hash), navigation = useRef(0);
  const isAlive = dialog.isAlive;
  const here = useCallback((epoch: number) => isAlive() && location.hash === deskHash.current && navigation.current === epoch, [isAlive]);
  planRef.current = plan;
  useEffect(() => {
    const hide = () => { navigation.current++; };
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const saved = store.read();
      sending.current = false; setBusy(false); setPlan(null); setMessage(null); setRecord(saved);
      setLookup(isNativeCommand(saved) ? saved : null);
    };
    window.addEventListener('pagehide', hide); window.addEventListener('pageshow', show);
    return () => { window.removeEventListener('pagehide', hide); window.removeEventListener('pageshow', show); };
  }, [store]);
  const block = (value: boolean) => { sending.current = value; if (dialog.isAlive()) setBusy(value); };
  const validSymbol = isNativeSymbol(form.symbol);
  const base = baseOfSymbol(form.symbol);
  const missingVar = (form.longVenue === 'variational' || form.shortVenue === 'variational') && !state.venues.includes('variational');
  const missingCex = [form.longVenue, form.shortVenue].some(v => v !== 'variational' && !state.venues.includes(v));
  const unavailable = state.error || (missingVar || missingCex
    ? (missingVar && !missingCex ? '所选方向包含 Variational，尚未绑定可用 Var token 会话。'
      : state.venues.length < 2 ? '需要绑定两家交易所的原生执行账户。' : '所选组合有交易所尚未绑定执行账户。')
    : '');
  const clear = useCallback((command: NativeCommand | 'invalid') => {
    setPlan(null);
    try { store.clear(command); }
    catch (cause) { setMessage({ tone: 'err', text: errorText(cause) }); return false; }
    setRecord(store.read()); return true;
  }, [store]);
  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController(), epoch = navigation.current;
    async function check(command: NativeCommand) {
      try {
        const result = nativeResolution(command, await api('/api/native-spread/request-status', { body: command, signal: controller.signal }));
        if (controller.signal.aborted || !here(epoch)) return;
        if (result.state === 'available') {
          setPlan(result.preview);
          setMessage({ tone: 'muted', text: '当前会话已取回原预览，服务尚未查到受理记录。可以继续查询，或按原请求编号确认。' });
        } else if (result.state === 'accepted') {
          if (!clear(command)) return;
          setMessage({ tone: 'ok', text: `已核实${command.kind === 'auto' ? '规则' : '委托'}受理 · ${result.id.slice(0, 8)}` });
          onAccepted(command.kind === 'manual' ? result.id : null);
        } else if (result.state === 'expired') {
          if (!clear(command)) return;
          setMessage({ tone: 'muted', text: '服务已核实原预览失效，原请求未受理。' });
        } else {
          setPlan(null);
          setMessage({ tone: 'err', text: '当前登录无法确认原请求。请核对任务、自动规则和两所账户后再操作。' });
        }
      } catch (cause) {
        if (controller.signal.aborted || !here(epoch)) return;
        setPlan(null);
        if (cause instanceof ApiError && cause.status === 401) onExpired();
        setMessage({ tone: 'err', text: `查询原请求未完成，已保留请求编号。 ${errorText(cause)}` });
      } finally { if (!controller.signal.aborted && here(epoch)) setLookup(null); }
    }
    void check(lookup);
    return () => controller.abort();
  }, [lookup, clear, here, onAccepted, onExpired]);
  const set = <K extends keyof NativeForm,>(key: K, value: NativeForm[K]) => { setForm(prev => ({ ...prev, [key]: value })); setMessage(null); };
  const swapVenues = () => {
    setForm(prev => ({ ...prev, longVenue: prev.shortVenue, shortVenue: prev.longVenue }));
    setMessage(null);
  };
  async function preview() {
    if (sending.current || plan || pending || record === 'invalid' || stale || unavailable) return;
    const epoch = navigation.current;
    const normalizedSymbol = normalizeNativeSymbol(form.symbol) ?? form.symbol.trim().toUpperCase();
    if (normalizedSymbol !== form.symbol) set('symbol', normalizedSymbol);
    block(true); setMessage(null);
    try {
      const result = nativePreview(await api('/api/native-spread/preview', { body: makeNativeTicket({ ...form, symbol: normalizedSymbol }), timeoutMs: 30_000 }));
      if (here(epoch)) setPlan(result);
    } catch (error) {
      if (!here(epoch)) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      setMessage({ tone: 'err', text: error instanceof Error ? error.message : '预览失败' });
    } finally { if (here(epoch)) block(false); }
  }
  async function confirm(current: NativePreview) {
    const ticket = current.intent.native, auto = !!ticket.automation;
    const epoch = navigation.current;
    if (sending.current || lookup || !await dialog.confirm((state.transport === 'live' ? '实盘账户。' : '模拟账户。')
      + orderText(ticket) + (pending ? '\n继续使用原请求编号。如果尚未受理，这次将提交原委托或启动原规则。' : ''),
    { title: auto ? '启动自动开平仓规则' : '确认原生双腿委托', confirmLabel: '确定发送', tone: 'danger' })) return;
    if (!here(epoch) || sending.current || planRef.current?.id !== current.id) return;
    if (current.expiresAt <= Date.now()) {
      if (pending) setLookup(pending);
      else setMessage({ tone: 'err', text: '预览已过期，请返回修改后重新预览。' });
      return;
    }
    let command: NativeCommand;
    try { command = store.begin(auto ? 'auto' : 'manual', current.id, pending); }
    catch (cause) {
      const currentRecord = store.read();
      if (!pending || isNativeCommand(currentRecord)) setRecord(currentRecord);
      if (isNativeCommand(currentRecord)) { setPlan(null); setLookup(currentRecord); }
      setMessage({ tone: 'err', text: errorText(cause) }); return;
    }
    setRecord(command); block(true); setMessage({ tone: 'muted', text: '正在提交…' });
    try {
      const result = await api<{ rule?: { id: string }; job?: { id: string } }>(auto ? '/api/native-spread/start' : '/api/confirm',
        { body: { previewId: command.previewId, requestId: command.requestId, confirmLive: true } });
      const id = nativeAcceptedId(command, auto ? result.rule?.id : result.job?.id);
      if (!here(epoch)) return;
      if (!clear(command)) return;
      setMessage({ tone: 'ok', text: `${auto ? '规则已启动' : '委托已受理'} · ${id.slice(0, 8)}` });
      onAccepted(auto ? null : id);
    } catch (cause) {
      if (!here(epoch)) return;
      setPlan(null);
      if (cause instanceof ApiError && cause.status === 401) onExpired();
      if (nativeWriteRefused(cause, pending !== null)) {
        if (clear(command)) setMessage({ tone: 'err', text: errorText(cause) });
      } else setMessage({ tone: 'err', text: `提交结果待核对，已保留原请求编号。 ${errorText(cause)}` });
    } finally { if (here(epoch)) block(false); }
  }
  function readRecord() {
    if (pending) { setPlan(null); setLookup(pending); return; }
    const saved = store.read(); setRecord(saved);
    if (isNativeCommand(saved)) { setPlan(null); setLookup(saved); }
  }
  async function abandon() {
    const expected = pending ?? (record === 'invalid' ? 'invalid' : null);
    if (!expected || sending.current || lookup || !await dialog.confirm('原请求可能已经受理。请先核对任务、自动规则和两所账户。放弃后再次确认会使用新编号，可能重复开仓或启动规则。',
      { title: '放弃核对原请求', confirmLabel: '已核对，放弃跟踪', tone: 'danger' })) return;
    if (!dialog.isAlive() || sending.current) return;
    if (clear(expected)) setMessage({ tone: 'muted', text: '已放弃跟踪原请求。' });
  }
  function input(key: 'quantity' | 'slippage' | 'open' | 'close' | 'budget' | 'rounds', title: string) {
    return <label className="execution-choice">{title}<input required inputMode="decimal" value={form[key]} onChange={event => set(key, event.target.value)} /></label>;
  }
  const expired = plan !== null && Date.now() >= plan.expiresAt;
  const planTicket = plan?.intent.native, planBase = planTicket ? baseOfSymbol(planTicket.symbol) : '';
  const planUnavailable = !!state.error || !!planTicket && (!state.venues.includes(planTicket.longVenue) || !state.venues.includes(planTicket.shortVenue));
  const includesVar = form.longVenue === 'variational' || form.shortVenue === 'variational';
  const crossSettle = VENUE_SETTLE[form.longVenue] !== VENUE_SETTLE[form.shortVenue];
  return <section className="trading-panel execution-panel">
    <header className="trading-panel-heading"><h2>双腿委托</h2><span className="execution-badge">{state.transport === 'live' ? '实盘' : '模拟'}</span></header>
    {record === 'unavailable' && <p className="notice" role="status">无法读取此标签页的确认记录。请允许本站使用会话存储，再确认委托。 <button className="button secondary" onClick={readRecord}>重新读取</button></p>}
    {(pending || record === 'invalid') && <section className="execution-review" aria-label="上次确认">
      <div className="execution-review-title"><div><h3>{pending?.kind === 'auto' ? '自动规则启动记录' : pending ? '双腿委托确认记录' : '确认记录待核对'}</h3>
        <p>{pending ? `请求编号 ${pending.requestId}` : '此标签页的原请求编号无法读取，请先核对现有任务与自动规则。'}</p></div></div>
      <div className="execution-actions">
        {pending && <button className="button secondary" disabled={busy || !!lookup} onClick={readRecord}>{lookup ? '正在查询原请求…' : '核对上次确认'}</button>}
        <button className="button secondary" disabled={busy || !!lookup} onClick={() => void abandon()}>放弃核对</button>
      </div>
    </section>}
    {!pending && record !== 'invalid' && <form className="execution-builder" onSubmit={event => { event.preventDefault(); void preview(); }}>
      <fieldset disabled={!!plan || busy}><legend className="visually-hidden">原生跨所委托参数</legend>
        <div className="execution-row"><Choice label="执行方式" value={form.mode} options={Object.entries(modes) as [NativeForm['mode'], string][]} onChange={value => set('mode', value)} /></div>
        <div className="execution-row">
          <label className="execution-choice">1:1 加密永续合约
            <input
              type="text"
              list="native-spread-symbols"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={24}
              value={form.symbol}
              placeholder="如 BTCUSDT / KAITO"
              onChange={event => set('symbol', event.target.value.toUpperCase().replace(/\s+/g, ''))}
              onBlur={() => {
                const normalized = normalizeNativeSymbol(form.symbol);
                if (normalized && normalized !== form.symbol) set('symbol', normalized);
              }}
            />
            <datalist id="native-spread-symbols">
              {availableSymbols.map(sym => <option key={sym} value={sym} />)}
            </datalist>
          </label>
          <label className="execution-choice">做多交易所（{VENUE_SETTLE[form.longVenue]}）
            <select value={form.longVenue} onChange={event => set('longVenue', event.target.value as Venue)}>
              {VENUES.map(venue => <option key={venue} value={venue}>{VENUE_NAMES[venue]} ({VENUE_SETTLE[venue]}){state.venues.includes(venue) ? '' : '（未绑定）'}</option>)}
            </select>
          </label>
          <div className="ns-swap-wrap">
            <button type="button" className="button secondary" title="互换多空交易所方向" onClick={swapVenues}>⇄ 互换方向</button>
          </div>
          <label className="execution-choice">做空交易所（{VENUE_SETTLE[form.shortVenue]}）
            <select value={form.shortVenue} onChange={event => set('shortVenue', event.target.value as Venue)}>
              {VENUES.map(venue => <option key={venue} value={venue}>{VENUE_NAMES[venue]} ({VENUE_SETTLE[venue]}){state.venues.includes(venue) ? '' : '（未绑定）'}</option>)}
            </select>
          </label>
        </div>
        <div className="ns-core-chips" aria-label="常用标的快速切换">
          {NATIVE_BASES.slice(0, 6).map(itemBase => {
            const sym = `${itemBase}USDT`;
            return <button key={sym} type="button" className={`ns-chip${normalizeNativeSymbol(form.symbol) === sym ? ' active' : ''}`} onClick={() => set('symbol', sym)}>{itemBase}</button>;
          })}
        </div>
        <div className="execution-row">{input('quantity', validSymbol ? `每腿数量（${base}）` : '每腿基础币数量')}{input('slippage', '价格保护（bp）')}</div>
        {form.mode === 'auto' && <div className="execution-row">{input('open', '开仓价差 ≥（%）')}{input('close', '平仓价差 ≤（%）')}{input('budget', '每腿开仓上限（U）')}{input('rounds', '完整开平轮数')}</div>}
        {form.mode === 'auto' && <p className="muted">开仓比较空腿买一与多腿卖一，平仓比较空腿卖一与多腿买一。两项毛价差均以多腿价格为分母，未扣手续费和资金费。规则在服务端运行。</p>}
        {crossSettle && <p className="ns-settlement-note" role="status">跨币结算提醒：{VENUE_NAMES[form.longVenue]} 结算币种为 {VENUE_SETTLE[form.longVenue]}，{VENUE_NAMES[form.shortVenue]} 为 {VENUE_SETTLE[form.shortVenue]}，请注意 USDC/USDT 汇率基差及双边保证金独立管理。</p>}
        {includesVar && <p className="muted">Variational 腿采用 OLP 询价成交（无 clientOrderId）：首腿支持保护价 IOC，对冲腿按市价成交。</p>}
        {unavailable && <p className="notice" role="status">{unavailable} {missingVar ? <button type="button" className="callout-action" onClick={onOpenVarSession}>展开配置 Var 会话</button> : null} {missingCex ? <a href="#/settings">设置 → 从工作台导入 → 原油执行账户</a> : null}</p>}
        <button type="submit" className="button primary" disabled={!!unavailable || stale || !validSymbol || form.longVenue === form.shortVenue}>{busy && !plan ? '正在读取两所盘口…' : form.mode === 'auto' ? '预览自动规则' : '预览双腿委托'}</button>
        {!validSymbol && <span role="status"> 请输入有效的 1:1 加密线性永续合约（如 BTCUSDT、ARBUSDT）。</span>}
        {form.longVenue === form.shortVenue && <span role="status"> 请选择两个不同交易所。</span>}
      </fieldset>
    </form>}
    {plan && <section className="execution-review" aria-label="原生交易预览">
      <div className="execution-review-title"><div><h3>{modes[plan.intent.native.automation ? 'auto' : plan.intent.native.action]}预览</h3><p>有效至 {time(plan.expiresAt)} 北京时间</p></div></div>
      <p>{orderText(plan.intent.native)}</p>
      <p>当前可成交毛价差 <strong>{pct(spreadPercent(plan.intent.native.action, [plan.legs[0].quote, plan.legs[1].quote]))}</strong> · 每腿最大预估名义额 {plan.notional} U</p>
      <div className="execution-table-wrap"><table className="execution-progress-table"><thead><tr><th scope="col">交易腿 / 账户</th><th scope="col">合约数量</th><th scope="col">买一 / 卖一</th><th scope="col">价格界限</th></tr></thead><tbody>{plan.legs.map((leg, i) => <tr key={leg.venue}>
        <th scope="row">{i === 0 ? '多腿' : '空腿'} · {VENUE_NAMES[leg.venue]}<small>{nativeVenueSymbol(leg.venue, planBase)} · {VENUE_SETTLE[leg.venue]} · {leg.accountId}</small></th>
        <td data-label="合约数量">{leg.orderSide === 'buy' ? '买' : '卖'} {leg.quantity}<small>每单位 {leg.instrument.contractSize} {planBase}{leg.reduceOnly ? ' · 只减仓' : ''}</small></td>
        <td data-label="买一 / 卖一">{leg.quote.bid} / {leg.quote.ask} {VENUE_SETTLE[leg.venue]}<small>{time(leg.quote.receivedAt)} 北京时间</small></td><td data-label="价格界限">{leg.priceBound} {VENUE_SETTLE[leg.venue]}</td>
      </tr>)}</tbody></table></div>
      <p>首腿以保护价 IOC 下单，成交部分由另一所市价对冲。对冲成交价可能越过预览界限。</p>
      <div className="execution-actions"><button className="button primary" disabled={busy || !!lookup || expired || stale || planUnavailable || typeof record === 'string'} onClick={() => void confirm(plan)}>{expired ? '预览已过期' : pending ? '按原请求编号确认' : plan.intent.native.automation ? '确认启动规则' : '确认双腿委托'}</button>
        {!pending && <button className="button secondary" disabled={busy} onClick={() => { setPlan(null); setMessage(null); }}>返回修改</button>}</div>
    </section>}
    {message && <p role="status" className={message.tone === 'err' ? 'execution-message warning' : 'execution-message'}>{message.text}</p>}
  </section>;
}

export default function NativeSpreadPage({ pair, hasVarScreener = true, onExpired }: { pair: NativePair | null; hasVarScreener?: boolean; onExpired: () => void }) {
  const [tracked, track] = useState<string | null>(null), [error, setError] = useState('');
  const [showVarSession, setShowVarSession] = useState(false);
  const [detailRefresh, setDetailRefresh] = useState(0);
  const sessionExpired = useCallback(() => { track(null); setError(''); onExpired(); }, [onExpired]);
  const closeVarSession = useCallback(() => setShowVarSession(false), []);
  const desk = useLiveResource<Desk>('/api/native-spread/state', { intervalMs: 3000, onExpired: sessionExpired });
  const symbolsRes = useLiveResource<SymbolCatalog>('/api/native-spread/symbols', { intervalMs: 60_000, onExpired: sessionExpired });
  const varSessionRes = useLiveResource<SessionView>(NATIVE_VAR_SESSION_ENDPOINTS.session, {
    intervalMs: 10_000,
    parse: parseSessionView,
    onExpired: sessionExpired,
  });

  const [form, setForm] = useState<NativeForm>(() => ({
    symbol: pair?.symbol ?? 'BTCUSDT',
    longVenue: pair?.longVenue ?? 'binance',
    shortVenue: pair?.shortVenue ?? 'bybit',
    mode: 'open',
    quantity: '',
    slippage: '10',
    open: '',
    close: '',
    budget: '',
    rounds: '1',
  }));
  const venuesSynced = useRef(Boolean(pair));
  const setFormSynced: typeof setForm = useCallback(updater => {
    setForm(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next.longVenue !== prev.longVenue || next.shortVenue !== prev.shortVenue) venuesSynced.current = true;
      return next;
    });
  }, []);
  useEffect(() => {
    if (!venuesSynced.current && desk.data) {
      venuesSynced.current = true;
      if (desk.data.venues.length > 0) {
        const defaults = defaultFormVenues(desk.data.venues);
        setForm(prev => ({ ...prev, ...defaults }));
      }
    }
  }, [desk.data]);

  const listed = desk.data?.jobs.some(job => job.id === tracked);
  const historical = useLiveResource<OilJob>(`/api/jobs/${tracked}`, {
    enabled: !!tracked && !!desk.data && !listed, intervalMs: null, onExpired: sessionExpired,
  });
  const dialog = useDialogGuard(), ids = useRef(new RequestIds());
  const refresh = desk.refresh;
  const refreshVarSession = varSessionRes.refresh;
  const accepted = useCallback((id: string | null) => { track(id); void refresh(); }, [refresh]);
  const onVarSessionChanged = useCallback(() => {
    void refresh();
    void refreshVarSession();
    setDetailRefresh(n => n + 1);
  }, [refresh, refreshVarSession]);

  if (!desk.data) return <StatePanel kind={desk.error ? 'error' : 'loading'} title={desk.error?.message ?? '正在读取原生执行账户…'} />;
  const state = desk.data, stale = !!desk.error || desk.status === 'offline' || desk.status === 'paused';
  const pastJob = tracked && !listed && historical.data?.id === tracked && historical.data.market === 'native' ? historical.data : null;
  const jobs = pastJob ? [pastJob, ...state.jobs] : state.jobs;
  const availableSymbols = symbolsRes.data?.symbols ?? NATIVE_SYMBOLS;
  const varInfo = varSessionRes.data;

  async function stop(rule: RuleView) {
    if (!await dialog.confirm('停止新的开平仓触发，在途任务继续结清。剩余仓位交由手动管理。', { title: '停止这条自动规则', confirmLabel: '停止规则', tone: 'danger' }) || !dialog.isAlive()) return;
    try { await ids.current.run('stop:' + rule.id, rule.id, requestId => api('/api/native-spread/stop', { body: { id: rule.id, requestId } })); setError(''); void desk.refresh(); }
    catch (e) { if (dialog.isAlive()) setError(e instanceof Error ? e.message : '停止规则未收到应答'); }
  }
  return <div className="trading-page oil-page">
    <header className="trading-panel-heading">
      <div><h1>原生跨所套利</h1><p>使用各交易所执行账户交易 1:1 加密线性永续，支持 CEX 与 Variational 跨所价差详情。</p></div>
      <div className="ns-head-actions">
        {hasVarScreener ? <a className="button secondary" href="#/var-screener">Var 标的筛选</a> : null}
        <a className="button secondary" href="?monitor=perpetual#/monitor">合约价差机会</a>
      </div>
    </header>
    {stale && <p className="notice" role="status">执行状态可能已过期 · {desk.error?.message ?? '等待读取恢复'}</p>}

    <section className="trading-panel ns-var-panel" aria-label="Variational 交易会话">
      <div className="ns-var-bar">
        <div className="ns-var-summary">
          <strong>Variational 交易会话（USDC）</strong>
          <span className="muted">
            {varInfo
              ? `${SESSION_STATUS_LABELS[varInfo.status]}${varInfo.addressMasked ? ` · 钱包 ${varInfo.addressMasked}` : ''}`
              : varSessionRes.error ? '会话读取失败' : '读取会话状态中…'}
          </span>
        </div>
        <button type="button" className="button secondary" aria-expanded={showVarSession} onClick={() => setShowVarSession(prev => !prev)}>
          {showVarSession ? '收起 Var token 配置' : varInfo?.configured ? '管理 Var token' : '配置 Var token'}
        </button>
      </div>
      {showVarSession ? <VariationalSessionForm
        id="native-spread-var-session"
        now={Date.now()}
        endpoints={NATIVE_VAR_SESSION_ENDPOINTS}
        allowRemove={true}
        title="配置或移除 Variational 交易会话"
        helpText="在网页配置 vr-token 与可选 vr-ll-token（仅存本机 0600 会话文件）。配置后可按当前数量向 OLP 实时询价并参与原生跨所交易；点击移除将立即删除凭据并取消交易绑定。"
        onClose={closeVarSession}
        onSaved={onVarSessionChanged}
        onExpired={sessionExpired}
      /> : null}
    </section>

    <Ticket
      form={form}
      setForm={setFormSynced}
      availableSymbols={availableSymbols}
      state={state}
      stale={stale}
      onOpenVarSession={() => setShowVarSession(true)}
      onExpired={sessionExpired}
      onAccepted={accepted}
    />

    <NativeSpreadDetails
      symbol={form.symbol}
      longVenue={form.longVenue}
      shortVenue={form.shortVenue}
      quantity={form.quantity}
      refreshTrigger={detailRefresh}
      onExpired={sessionExpired}
    />

    <section className="trading-panel execution-panel"><header className="trading-panel-heading"><h2>自动规则</h2></header>
      {state.rules.length === 0 && <p className="execution-message">暂无自动规则</p>}
      {state.rules.map(rule => {
        const rBase = baseOfSymbol(rule.ticket.symbol);
        const rSettle = VENUE_SETTLE[rule.ticket.longVenue] === VENUE_SETTLE[rule.ticket.shortVenue] ? VENUE_SETTLE[rule.ticket.longVenue] : `${VENUE_SETTLE[rule.ticket.longVenue]}/${VENUE_SETTLE[rule.ticket.shortVenue]}`;
        return <article key={rule.id} className="execution-job"><header><div><h3>{rule.ticket.symbol} · {VENUE_NAMES[rule.ticket.longVenue]} 多 / {VENUE_NAMES[rule.ticket.shortVenue]} 空</h3>
          <p>{phases[rule.phase]} · {rule.note}</p></div>{rule.phase !== 'ended' && <button className="button secondary" disabled={rule.stopping || stale} onClick={() => void stop(rule)}>停止规则</button>}</header>
          <p>开仓 ≥ {rule.ticket.automation?.openPercent}% · 平仓 ≤ {rule.ticket.automation?.closePercent}% · 已完成 {rule.completed} / {rule.ticket.automation?.rounds} 轮</p>
          <p>每腿目标 {rule.ticket.quantity} {rBase} · {rule.positionVerified === true ? `上次核对每腿 ${rule.held} ${rBase}` : '两腿实际持仓待核对'} · 开仓上限 {rule.ticket.automation?.maxLegUsdt} U（{rSettle}）</p>
          {rule.observation && <p>上次{rule.observation.action === 'open' ? '开仓' : '平仓'}毛价差 {pct(rule.observation.percent)} · {time(rule.observation.at)} 北京时间</p>}
          {rule.jobId && <button className="button secondary" title={rule.jobId} onClick={() => track(rule.jobId)}>查看最近任务 {rule.jobId.slice(0, 8)}</button>}
        </article>;
      })}
      {error && <p role="alert" className="execution-message warning">{error}</p>}
    </section>
    <section className="trading-panel execution-panel"><header className="trading-panel-heading"><h2>执行任务</h2></header>
      {tracked && !listed && !pastJob ? <p role="status" className="execution-message">{historical.error ? `读取任务失败：${historical.error.message} ` : '正在读取任务…'}
        {historical.error && <button className="button secondary" onClick={() => void historical.refresh()}>重试</button>}</p>
        : !jobs.length && <p className="execution-message">暂无执行任务</p>}
      <JobsSection jobs={jobs} tracked={tracked} stale={stale || !!pastJob && !!historical.error} onUntrack={() => track(null)} onChanged={() => { void desk.refresh(); if (pastJob) void historical.refresh(); }}/>
    </section>
  </div>;
}
