// The 自动开平仓 panel of the oil page (docs/oil.md section 7: observe and live rules) and of the hynix page (docs/hynix.md
// 8.2: `market="hynix"`, the same store, filtered by market), laid out as the workbench's TradingAutoRules.tsx (styles from
// its trading-execution.css, commit 1d06abd, in trading.css). Rules are read every 3 s
// through useLiveResource; every write is guarded by the rule's revision and its answer becomes the shown list. A write
// without a definite answer re-reads the list before anything else can be done. Turning a rule live, enabling it and
// resetting its position record each ask for a browser confirmation first.
import { Bot, CircleAlert, Pencil, Play, Plus, Power, RefreshCw, RotateCcw, Trash2, Zap } from 'lucide-react';
import { memo, useRef, useState } from 'react';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { TradeRequestRejected, tradeAcceptanceText, tradeRequests } from '../shared/trade-request-client.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { stamp } from '../labels.ts';
import { confirmPendingStop } from './order-confirm.ts';
import { RULE_BATCH_LIMITS, RULE_MARKET_TEXT, conditionText, directionText, emptyRuleForm, heldText, liveConfirmText, ruleActions, ruleConfigOf, ruleFormOf, sizeText, type OilRule, type OilRulesView, type RuleAction, type RuleDirection, type RuleForm, type RuleMarket, type RuleVenue } from './oil-rules-form.ts';
import { useLiveResource } from '../use-live-resource.ts';

export const OIL_RULES_PATH = '/api/oil/rules';
const RULES_MS = 3_000, READ_TIMEOUT_MS = 10_000;
const VENUES: Record<RuleVenue, string> = { binance: 'Binance', bybit: 'Bybit', okx: 'OKX' };
/** Oil USDT per barrel as read; hynix percent cut to four places, as the hynix premium panel. */
const spread = (market: RuleMarket, value: string) => market === 'hynix' ? `${value.replace(/(\.\d{4})\d+$/, '$1')}%` : `${value} USDT/桶`;
/** What differs between the two pages' panels. */
const PANEL = {
  oil: { id: 'oilRules', title: 'oil-rules-title', pair: '同所 BZ − CL · 可成交价差', execution: '原油组合交易', books: '原油页', prices: '卖出价差取 BZ 买一价与 CL 卖一价，买入价差取 BZ 卖一价与 CL 买一价', legs: '首腿 CL、对冲腿 BZ' },
  hynix: { id: 'hynixRules', title: 'hynix-rules-title', pair: '同所 ADR 对正股 · 可成交溢价', execution: '海力士组合交易', books: '海力士页', prices: '卖出溢价取 ADR 买一价 × 10 ÷ 正股卖一价 − 1，买入溢价取 ADR 卖一价 × 10 ÷ 正股买一价 − 1', legs: '首腿 ADR、对冲腿正股按计划比例' },
} as const;

const RuleFormView = memo(function RuleFormView({ initial, editing, venues, disabled, onSave, onCancel }: { initial: RuleForm; editing: OilRule | null; venues: readonly RuleVenue[]; disabled: boolean; onSave: (form: RuleForm, observe: boolean) => Promise<string | null>; onCancel: () => void }) {
  const [form, setForm] = useState(initial);
  const [observe, setObserve] = useState(true), [error, setError] = useState('');
  const submittingRef = useRef(false);
  const set = <K extends keyof RuleForm>(key: K, value: RuleForm[K]) => setForm(current => ({ ...current, [key]: value }));
  const short = form.direction === 'short', text = RULE_MARKET_TEXT[form.market], panel = PANEL[form.market];
  // A live rule that holds or waits for review keeps its venue and direction (the service refuses the change).
  const lockSides = !!editing && ruleActions(editing, false).lockSides;
  async function submit() {
    if (disabled || submittingRef.current) return;
    const checked = ruleConfigOf(form);
    if ('error' in checked) { setError(checked.error); return; }
    submittingRef.current = true;
    setError('');
    try {
      const refused = await onSave(form, observe);
      if (refused) setError(refused);
    } finally {
      submittingRef.current = false;
    }
  }
  return <form className="auto-rule-form" onSubmit={event => { event.preventDefault(); void submit(); }} aria-label={editing ? `修改自动规则 ${editing.title}` : '新建自动规则'}>
    <fieldset disabled={disabled}>
      <div className="auto-rule-form-grid">
        <label>规则名称（选填）<input type="text" maxLength={40} value={form.name} onChange={event => set('name', event.target.value)} placeholder="留空按交易所与方向命名" /></label>
        <label>交易所（同所两腿）<select value={form.venue} disabled={lockSides} onChange={event => set('venue', event.target.value as RuleVenue)}>{venues.map(value => <option key={value} value={value}>{VENUES[value]}</option>)}</select></label>
        <label>开仓方向<select value={form.direction} disabled={lockSides} onChange={event => set('direction', event.target.value as RuleDirection)}><option value="short">{directionText('short', form.market)}</option><option value="long">{directionText('long', form.market)}</option></select></label>
        <label>开仓阈值 · {text.unit}<input type="text" inputMode="decimal" required maxLength={24} value={form.openThreshold} onChange={event => set('openThreshold', event.target.value)} placeholder={short ? `${text.spread}达到或高于此值开仓` : `${text.spread}达到或低于此值开仓`} /></label>
        <label>平仓阈值 · {text.unit}<input type="text" inputMode="decimal" required maxLength={24} value={form.closeThreshold} onChange={event => set('closeThreshold', event.target.value)} placeholder={short ? `${text.spread}回落到此值或以下平仓` : `${text.spread}回升到此值或以上平仓`} /></label>
        <label>{text.size} · {text.sizeUnit}<input type="text" inputMode="decimal" required maxLength={24} value={form.size} onChange={event => set('size', event.target.value)} /></label>
        <label>连续满足次数<input type="number" min="1" max="30" step="1" required value={form.confirmSamples} onChange={event => set('confirmSamples', event.target.value)} /></label>
        <label>每日最多开仓次数<input type="number" min="1" max="50" step="1" required value={form.maxOpensPerDay} onChange={event => set('maxOpensPerDay', event.target.value)} /></label>
        <label>分批 · 批数<input type="text" inputMode="numeric" autoComplete="off" maxLength={2} value={form.batchCount} onChange={event => set('batchCount', event.target.value)} /></label>
        <label>批次间隔 · 秒<input type="text" inputMode="numeric" autoComplete="off" maxLength={3} value={form.batchIntervalSeconds} disabled={!(Number(form.batchCount) > 1)} onChange={event => set('batchIntervalSeconds', event.target.value)} /></label>
      </div>
      <p className="execution-help">新规则只观察，新盘口连续达标才记信号。「转为实盘」后按{text.size}下单{form.market === 'hynix' ? '（两腿等额折算）' : ''}，每日开仓次数按北京时间计。{lockSides ? '有规则持仓或待核对时，不能改交易所与方向。' : ''}</p>
      <details className="execution-help"><summary>可成交价与市价分批规则</summary>
        <p>{panel.prices}。</p>
        首腿按步长均分 1–{RULE_BATCH_LIMITS.count} 批，每批对冲后等待指定间隔。总时限为 60 秒加全部间隔。任一批任一腿低于最小数量或名义金额，预览拒绝，不下单。
      </details>
      {!editing ? <div className="auto-rule-confirm"><label className="execution-checkbox"><input type="checkbox" checked={observe} onChange={event => setObserve(event.target.checked)} />保存后开始只观察</label></div> : null}
      {error ? <p className="execution-warning" role="alert">{error}</p> : null}
    </fieldset>
    {/* Cancel stays usable while reads fail, so the form can always be closed. */}
    <div className="execution-actions"><button className="button primary" type="submit" disabled={disabled}>{editing ? '保存修改' : observe ? '保存并观察' : '保存规则'}</button><button className="button secondary" type="button" onClick={onCancel}>取消</button></div>
  </form>;
});

function ReadingLine({ name, reading, samples, market }: { name: string; reading: NonNullable<OilRule['observation']>['open']; samples: number; market: RuleMarket }) {
  return <p>{name}条件：{reading && !reading.stale
    ? <>{reading.side === 'sell' ? '卖出' : '买入'}{RULE_MARKET_TEXT[market].spread} <strong className={reading.met ? 'spread-up' : undefined}>{spread(market, reading.value)}</strong> · 连续满足 {reading.hits} / {samples} 次 · 盘口 {stamp(reading.at)}</>
    : '等待新鲜盘口'}</p>;
}

const ACTION_LABELS: Record<RuleAction, string> = { start: '开始只观察', stop: '停止观察', live: '转为实盘', enable: '启用实盘', disable: '停用', observe: '改回观察', reset: '重置', delete: '删除' };
const ACTION_ICONS: Partial<Record<RuleAction, typeof Power>> = { stop: Power, disable: Power, live: Zap, enable: Play, reset: RotateCcw, delete: Trash2 };

const RuleCard = memo(function RuleCard({ rule, disabled, evidenceValid, liveAvailable, onAction, onEdit }: { rule: OilRule; disabled: boolean; evidenceValid: boolean; liveAvailable: boolean; onAction: (rule: OilRule, action: RuleAction) => void; onEdit: (rule: OilRule) => void }) {
  const { config } = rule, live = rule.live, allowed = ruleActions(rule, liveAvailable), market = config.market, text = RULE_MARKET_TEXT[market];
  const badge = !evidenceValid ? '状态待更新' : live ? `实盘 · ${live.phaseName}${live.enabled ? (live.blocked ? ' · 被同合约反向仓位阻塞' : '') : ' · 已停用'}` : rule.observing ? '只观察中' : '观察已停止';
  const running = evidenceValid && (live ? live.enabled : rule.observing);
  // Live rules judge one condition at a time: open while waiting, close while holding.
  const shown = live ? (live.phase === 'idle' ? 'open' : live.phase === 'holding' ? 'close' : null) : null;
  return <article className="execution-job auto-rule idle" aria-label={`自动规则 ${rule.title}`} data-oil-rule={rule.id}>
    <header><div><h3>{rule.title}<span className={`execution-badge ${running ? 'connected' : ''}`}>{badge}</span><span className="execution-badge">{live ? '实盘下单' : '条件信号 · 不下单'}</span></h3>
      <p>{VENUES[config.venue]} · {text.name} · {directionText(config.direction, market)} · {conditionText(config)}</p>
      <p>{sizeText(config)} · 连续 {config.confirmSamples} 次满足{live ? '才下单' : '才记录信号'} · 每日最多开仓 {config.maxOpensPerDay} 次{live ? `（今日已开 ${live.opensToday} 次）` : '（转实盘后生效）'}</p></div></header>
    <div className="auto-rule-live">
      {rule.problem ? <p className="execution-warning" role="alert">{rule.problem}</p>
        : !evidenceValid ? <span className="execution-warning">当前状态待重新读取，不展示旧连续次数。</span>
        : live ? <div>
          {live.held ? <p>规则持有：<strong>{heldText(live.held, market)}</strong></p> : null}
          {live.job ? <p>{live.job.action === 'open' ? '开仓' : '平仓'}任务 {live.job.id} 执行中，进度见上方「{PANEL[market].execution}」的执行进度。</p> : null}
          {live.pending ? <p className="execution-warning">{live.pending.action === 'open' ? '开仓' : '平仓'}确认结果待核对：服务器每轮用同一请求编号向执行器核对，不会另发任务。</p> : null}
          {live.reason ? <p className="execution-warning" role="alert">{live.reason}</p> : null}
          {live.blocked ? <p className="execution-warning" role="alert">被同合约反向仓位阻塞：自 {stamp(live.blocked.since)} 起{market === 'oil' ? '账户在该合约上有其他仓位（可能是金油任务）' : '账户在该合约上有其他仓位'}，最近一次受阻 {stamp(live.blocked.lastAt)}；规则不停用，每分钟重试{live.blocked.notified ? '；通知已交给通知队列（未配置飞书机器人时只写服务日志，不会送达）' : '；持续 30 分钟会生成通知'}。</p> : null}
          {live.failures > 0 && live.enabled ? <p className="execution-warning">已连续失败 {live.failures} 次，达到上限后停用。</p> : null}
          {!live.enabled && live.phase !== 'review' && !live.job && !live.pending ? <p>实盘规则已停用，不判断条件。</p>
            : rule.observation?.note ? <p className="execution-warning">{rule.observation.note}</p>
            : shown ? <ReadingLine name={shown === 'open' ? '开仓' : '平仓'} reading={rule.observation?.[shown] ?? null} samples={config.confirmSamples} market={market} /> : null}
        </div>
        : <div><p className="execution-help">开仓与平仓条件独立观察；不代表完成开平仓，不计算模拟收益。</p>{!rule.observing ? <p>观察已停止。</p> : rule.observation?.note ? <p className="execution-warning">{rule.observation.note}</p>
          : <><ReadingLine name="开仓" reading={rule.observation?.open ?? null} samples={config.confirmSamples} market={market} /><ReadingLine name="平仓" reading={rule.observation?.close ?? null} samples={config.confirmSamples} market={market} /></>}</div>}
    </div>
    <footer>
      <div className="auto-rule-actions">
        {allowed.actions.filter(action => action !== 'delete').map(action => { const Icon = ACTION_ICONS[action]; return <button key={action} className={`button ${action === 'live' || action === 'enable' ? 'primary' : 'secondary'}`} type="button" disabled={disabled} onClick={() => onAction(rule, action)}>{Icon ? <Icon size={14} /> : null}{ACTION_LABELS[action]}</button>; })}
        {allowed.edit ? <button className="button secondary" type="button" disabled={disabled} onClick={() => onEdit(rule)}><Pencil size={14} />修改</button> : null}
        {allowed.actions.includes('delete') ? <button className="button secondary auto-rule-delete" type="button" disabled={disabled} onClick={() => onAction(rule, 'delete')}><Trash2 size={14} />删除</button> : null}
      </div>
    </footer>
    <details className="execution-events"><summary>规则记录</summary><p>规则编号：{rule.id} · 创建于 {stamp(rule.createdAt)}</p><ul>{[...rule.events].reverse().map((item, index) => <li key={`${item.at}-${index}`}><time>{stamp(item.at)}</time><span>{item.message}</span></li>)}</ul></details>
    {rule.observations.length ? <details className="execution-events"><summary>{live ? '条件记录' : '观察记录'}（最近 30 条）</summary><p>同一轮连续满足只记录一次；条件中断后重新计数。开始、停止、修改、行情缺口及重启均清零。</p><ul>{[...rule.observations].reverse().map((item, index) => <li key={`${item.at}-${index}`}><time>{stamp(item.at)}</time><span>{item.message}{item.kind === 'signal' && item.value ? ` · ${text.premium} ${stamp(item.bzAt)} / ${text.base} ${stamp(item.clAt)} · ${text.spread} ${spread(market, item.value)} · 阈值 ${item.threshold} · ${item.hits} 次` : ''}</span></li>)}</ul></details> : null}
  </article>;
});

const ACTION_DONE: Record<RuleAction, string> = {
  start: '已开始只观察，不会下单。', stop: '已停止观察。', delete: '规则已删除。', live: '已转为实盘并启用：条件满足后服务器会自动下单。',
  enable: '实盘规则已启用。', disable: '实盘规则已停用；执行中的任务会继续到结束。', observe: '已改回观察模式。', reset: '规则已重置为等待开仓（未启用）。',
};

export function OilRules({ onExpired, market = 'oil' }: { onExpired: () => void; market?: RuleMarket }) {
  const live = useLiveResource<OilRulesView>(OIL_RULES_PATH, { intervalMs: RULES_MS, timeoutMs: READ_TIMEOUT_MS, onExpired });
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(false);
  const [writeError, setWriteError] = useState(''), [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<{ rule: OilRule | null; key: number } | null>(null);
  const view = live.data;
  // Counts are only shown from a read that is current: a failed, paused or old read hides them and blocks writes.
  const evidenceValid = !uncertain && (live.status === 'ready' || (live.status === 'loading' && live.error === null)) && live.receivedAt !== null && Date.now() - live.receivedAt <= 2 * RULES_MS + READ_TIMEOUT_MS;
  const dialog = useDialogGuard();
  const busyRef = useRef(false);
  const evidenceValidRef = useRef(evidenceValid);
  evidenceValidRef.current = evidenceValid;
  const setBusySync = (next: boolean) => {
    busyRef.current = next;
    if (dialog.isAlive()) setBusy(next);
  };

  /** Sends a write; returns null when it went through, else the message to show. */
  async function write(path: `/api/${string}`, body: Record<string, unknown>, done: string, inline = false, tracked?: { id: string; operation: RuleAction }): Promise<string | null> {
    if (busyRef.current) return '上一次操作尚未完成';
    setBusySync(true); setWriteError(''); setNotice('');
    try {
      const send = async (requestId?: string) => {
        const next = requestId === undefined ? await api<OilRulesView>(path, { body })
          : await writeTradeRequest<OilRulesView>(path, { ...body, requestId });
        if (!next || !Array.isArray(next.rules) || (next.available && !Array.isArray(next.venues))) throw new Error('规则响应格式无效');
        return next;
      };
      if (tracked) {
        const { id, operation } = tracked;
        const answer = await tradeRequests.submit({ slot: `oil-rule:${id}:${operation}`, label: '实盘自动规则操作', domain: 'oil-rules', operation }, send, {
          allowUnstoredStop: operation === 'disable',
          replacePending: operation === 'disable' ? original => confirmPendingStop(dialog, original, async () => {
            const current = (await api<OilRulesView>(OIL_RULES_PATH)).rules.find(rule => rule.id === id);
            return current?.live?.enabled === true && current.revision === body.revision;
          }) : undefined,
        });
        if (answer.state === 'recovered') {
          setNotice(tradeAcceptanceText(answer.acceptance));
          void live.refresh();
          return null;
        }
        live.commit(answer.value);
      } else live.commit(await send());
      setNotice(done);
      return null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return '会话已过期'; }
      if (error instanceof StepUpCancelledError || error instanceof StepUpUnavailableError) {
        if (!inline) setWriteError(error.message);
        return error.message;
      }
      // Without a definite answer the write may have been saved: re-read before anything is retried.
      const unknown = !(error instanceof TradeRequestRejected) && (!(error instanceof ApiError) || error.status >= 500);
      // A changed revision or a rule deleted meanwhile: the list on screen is out of date.
      const gone = error instanceof ApiError && (error.code === 'stale_revision' || error.code === 'not_found');
      const stale = unknown || gone || (error instanceof ApiError && error.status === 409);
      const message = `${error instanceof Error ? error.message : '操作未完成'}${unknown ? ' 结果未确认，已重新读取规则列表，请核对后再操作。' : ''}`;
      // The open form holds the revision (or a create) it was opened with: after a conflict or an unknown result it is
      // closed, so a retry starts from the re-read list instead of repeating the stale revision or the same create.
      // Other 409s (too many rules, already observing) leave the form open with its input.
      if (inline && (unknown || gone)) {
        setEditor(null);
        setWriteError(`${unknown ? `${error instanceof Error ? error.message : '操作未完成'} 结果未确认` : '规则已被更新或删除'}，已重新读取规则列表；表单已关闭，请核对后重新打开。`);
      }
      else if (!inline || unknown) setWriteError(message);
      if (stale) { setUncertain(true); void live.refresh().finally(() => setUncertain(false)); }
      return message;
    } finally { setBusySync(false); }
  }
  async function save(form: RuleForm, observe: boolean): Promise<string | null> {
    const checked = ruleConfigOf(form);
    if ('error' in checked) return checked.error;
    const rule = editor?.rule ?? null;
    const refused = rule ? await write(`${OIL_RULES_PATH}/${rule.id}/update`, { revision: rule.revision, config: checked.config }, '规则已更新，连续次数已清零。', true)
      : await write(OIL_RULES_PATH, { config: checked.config, observing: observe }, observe ? '规则已保存并开始只观察。' : '规则已保存，开始观察后才会记录信号。', true);
    if (!refused) setEditor(null);
    return refused;
  }
  async function act(rule: OilRule, action: RuleAction): Promise<void> {
    if (busyRef.current || !evidenceValidRef.current) return;
    if (action === 'delete' || action === 'live' || action === 'enable' || action === 'reset') {
      setBusySync(true);
      let ok = false;
      try {
        ok = action === 'delete'
          ? await dialog.confirm(`删除自动规则「${rule.title}」？规则记录一并删除。`, { title: '删除自动规则', confirmLabel: '确认删除', tone: 'danger' })
          : await dialog.confirm(liveConfirmText(rule, action, VENUES[rule.config.venue]), { title: '确认自动规则操作', confirmLabel: '确认执行', tone: 'danger' });
      } finally {
        if (!ok || !dialog.isAlive() || !evidenceValidRef.current) setBusySync(false);
      }
      if (!ok || !dialog.isAlive() || !evidenceValidRef.current) return;
      busyRef.current = false;
    }
    const body = action === 'live' || action === 'enable' ? { revision: rule.revision, confirmLive: true } : { revision: rule.revision };
    const tracked = ['live', 'enable', 'disable', 'reset'].includes(action) || (action === 'delete' && rule.mode === 'live');
    void write(`${OIL_RULES_PATH}/${rule.id}/${action}`, body, ACTION_DONE[action], false, tracked ? { id: rule.id, operation: action } : undefined);
  }

  const venues = view?.available ? view.venues : [];
  // One store holds both markets' rules: the limit counts all of them, the panel shows its own market's.
  const full = !!view?.available && view.rules.length >= view.maxRules;
  const rules = view ? view.rules.filter(rule => rule.config.market === market) : [];
  const panel = PANEL[market];
  const disabled = busy || !evidenceValid;
  return <section className="trading-panel auto-panel" id={panel.id} aria-labelledby={panel.title}>
    <header className="trading-panel-heading"><div><h2 id={panel.title}><Bot size={17} />自动开平仓</h2><p>{panel.pair}达到阈值时记录信号或实盘下单 · 新规则先只观察 · 由服务器运行，关闭页面不影响</p></div>
      <div className="execution-actions"><button className="button secondary" type="button" disabled={busy} onClick={() => void live.refresh()}><RefreshCw size={15} />刷新</button>
        {!editor && view?.available ? <button className="button primary" type="button" disabled={disabled || full || !venues.length} title={full ? `原油与海力士合计最多 ${view.maxRules} 条规则` : undefined} onClick={() => setEditor({ rule: null, key: Date.now() })}><Plus size={15} />新建规则</button> : null}</div></header>
    {view && !view.available ? <p className="execution-message warning" role="alert"><CircleAlert size={16} />{view.error}</p> : null}
    {live.error && live.status !== 'ready' ? <p className="execution-message warning" role="alert">规则读取失败：{live.error.message}</p> : null}
    {writeError ? <p className="execution-message warning" role="alert"><CircleAlert size={16} />{writeError}</p> : null}
    {notice ? <p className="execution-message" role="status">{notice}</p> : null}
    {editor && venues.length ? <RuleFormView key={editor.key} initial={editor.rule ? ruleFormOf(editor.rule.config) : emptyRuleForm(venues[0]!, market)} editing={editor.rule} venues={venues} disabled={disabled} onSave={save} onCancel={() => setEditor(null)} /> : null}
    <div className="auto-rules">{view ? rules.length ? rules.map(rule => <RuleCard key={`${rule.id}:${rule.revision}`} rule={rule} disabled={disabled} evidenceValid={evidenceValid} liveAvailable={!!view.available && view.liveAvailable} onAction={act} onEdit={item => setEditor({ rule: item, key: Date.now() })} />)
      : view.available ? <p className="execution-help">尚无自动规则。新建后先只观察条件信号，核对无误再转为实盘。</p> : null : <p className="execution-help">正在读取自动规则…</p>}</div>
    <p className="execution-help auto-panel-note">观察规则不下单、不占额度、不发飞书。实盘规则经预览和确认后市价执行（{panel.legs}），沿用手动任务的账户核对与价格保护。修改前先停用，改后重新确认启用。</p>
    <details className="execution-help">
      <summary>信号如何计数，哪些情况会停用规则</summary>
      <p>每 3 秒读取{panel.books}盘口。读取失败、行情超过 10 秒未更新或服务重启，连续次数清零。</p>
      <p>预览、确认或任务连续失败 3 次，或在上方手动停止任务，规则停用。成交不符时停用并转待核对。</p>
    </details>
  </section>;
}
