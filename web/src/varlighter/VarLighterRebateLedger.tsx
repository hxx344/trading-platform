// 返佣对账凭证（docs/varlighter.md 第 14 节）：按账户代次与结算期人工录入自返、推荐返还的实收证据，
// 与该期成交算出的预期分别对账。只调本模块的会话接口，不认领、不转账、不触发任何下单。
import { useRef, useState } from 'react';
import { Ban, Download, LoaderCircle, Pencil, Plus, RefreshCw, Save, X } from 'lucide-react';
import { api } from '../api.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { readFailure } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type { RebateAccountKey, RebateEntryView, RebateLedgerView, RebatePeriodView, RebateSource, RebateSourceView, RebateWriteResult } from '../../../src/varlighter/rebate-ledger.ts';
import { Badge, Metric, stampText, useWrite } from './parts.tsx';
import { plain, signedUsd, usd } from './varlighter-form.ts';
import {
  REBATE_ACCOUNTS, REBATE_COVERAGE_TEXT, REBATE_SOURCE_TEXT, REBATE_STATUS_TEXT, REBATE_STATUS_TONE, emptyReceiptForm, periodText, rebateCorrectBody, rebateExport, rebateExportName,
  rebatePeriodBody, rebateReceiptBody, rebateSelectionPath, rebateVoidBody, rebateWriteOutcome, receiptFormOf, type RebateReceiptForm, type RebateSelection, REBATE_LEDGER_PATH,
} from './varlighter-rebate-form.ts';

type Selection = RebateSelection;
type Editing = { mode: 'add' } | { mode: 'correct'; entry: RebateEntryView } | { mode: 'void'; entry: RebateEntryView } | null;

export function RebateLedgerPanel({ onExpired }: { onExpired: () => void }) {
  const [selection, setSelection] = useState<Selection>({ account: 'entropy', hash: null, period: null, before: null });
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const path = rebateSelectionPath(selection);
  const resource = useLiveResource<RebateLedgerView>(path, { intervalMs: 60_000, timeoutMs: 15_000, onExpired });
  // 写入应答换到新选择（如刚保存的结算期）时，新路径的首次读取完成前先显示应答里的视图。
  const [staged, setStaged] = useState<{ path: string; view: RebateLedgerView } | null>(null);
  const data = resource.data ?? (staged?.path === path ? staged.view : null);
  const failure = readFailure(resource);
  const write = useWrite();
  const [periodForm, setPeriodForm] = useState({ from: '', to: '' });
  const [editing, setEditing] = useState<Editing>(null);
  const [form, setForm] = useState<RebateReceiptForm>(emptyReceiptForm());
  const [formError, setFormError] = useState<string | null>(null);
  const hash = data?.accountHash ?? null;
  const detail = data && data.account === selection.account && (!selection.period || (data.detail?.from === selection.period.from && data.detail?.to === selection.period.to)) ? data.detail : null;

  const pick = (next: Partial<Selection>) => { setEditing(null); setFormError(null); setSelection(prev => ({ ...prev, ...next })); };
  // 发出时锁定账户与代次；应答回来时页面已切走就只提示，不切换、不覆盖当前显示。
  const send = (key: string, route: string, body: unknown, locked: { account: RebateAccountKey; hash: string }, done: (result: RebateWriteResult) => string) => write.run(key, async () => {
    const result = await api<RebateWriteResult>(`${REBATE_LEDGER_PATH}/${route}`, { body });
    const outcome = rebateWriteOutcome(locked, selectionRef.current, result.view);
    return { result, outcome };
  }, ({ result, outcome }) => {
    if (!outcome.apply) return { tone: 'warning', text: `${done(result)}。${outcome.notice}` };
    setStaged({ path: outcome.path, view: result.view });
    if (outcome.path === rebateSelectionPath(selectionRef.current)) resource.commit(result.view);
    else { setEditing(null); setSelection(outcome.selection); }
    return done(result);
  });

  const savePeriod = async () => {
    const built = rebatePeriodBody(selection.account, hash, periodForm);
    if (!built.ok) { setFormError(built.error); return; }
    setFormError(null);
    await send('period', 'period', built.body, { account: built.body.account, hash: built.body.accountHash }, r => r.created ? '已保存结算期' : '这个结算期已保存过');
  };
  const submitReceipt = async () => {
    if (!detail || !editing) return;
    const locked = { account: detail.account, hash: detail.accountHash };
    const built = editing.mode === 'add' ? rebateReceiptBody(detail, form) : editing.mode === 'correct' ? rebateCorrectBody(editing.entry, form) : rebateVoidBody(editing.entry, form.reason);
    if (!built.ok) { setFormError(built.error); return; }
    setFormError(null);
    const route = editing.mode === 'add' ? 'receipt' : editing.mode === 'correct' ? 'receipt/correct' : 'receipt/void';
    const result = await send(editing.mode, route, built.body, locked, r => r.duplicate ? '这条凭证已录入过，未重复保存' : editing.mode === 'add' ? '已保存收款记录' : editing.mode === 'correct' ? '已追加更正，原记录保留在历史里' : '已作废，原记录保留在历史里');
    if (result?.outcome.apply) { setEditing(null); setForm(emptyReceiptForm(form.source)); }
  };
  const startEdit = (next: Editing) => { setFormError(null); setEditing(next); setForm(next && next.mode !== 'add' ? receiptFormOf(next.entry) : emptyReceiptForm(form.source)); };
  const exportJson = () => {
    if (!data || !detail) return;
    const blob = new Blob([JSON.stringify(rebateExport(data, detail), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = rebateExportName(detail); link.click();
    URL.revokeObjectURL(url);
  };

  return <section className="panel" aria-label="返佣对账凭证">
    <details className="vl-help">
      <summary>
        <strong>返佣对账凭证</strong>
        <span className="muted"> · 按账户与结算期保存实际到账，自返与推荐返还分开核对；预期不会自动记为实收</span>
      </summary>
    <div className="vl-toolbar">
      <div className="vl-seg" role="group" aria-label="对账账户">
        {REBATE_ACCOUNTS.map(item => <button type="button" key={item.id} aria-pressed={selection.account === item.id} onClick={() => pick({ account: item.id, hash: null, period: null, before: null })}>{item.label}</button>)}
      </div>
      {data && data.generations.length > 1 ? <label className="vl-rebate-gen">账户代次
        <select aria-label="账户代次" value={hash ?? ''} onChange={event => pick({ hash: event.target.value || null, period: null, before: null })}>
          {data.generations.map(item => <option key={item.hash} value={item.hash}>{item.hash.slice(0, 8)}{item.current ? '（当前）' : '（旧）'} · {item.periods} 期</option>)}
        </select>
      </label> : null}
      <span className="grow" />
      <button type="button" className="button secondary" onClick={() => void resource.refresh()}><RefreshCw size={14} aria-hidden="true" />刷新</button>
      <button type="button" className="button secondary" disabled={!detail} onClick={exportJson}><Download size={14} aria-hidden="true" />导出本期 JSON</button>
    </div>
    {write.message ? <div className="vl-actions vl-pause"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
    {formError ? <div className="vl-actions vl-pause"><Callout tone="warning">{formError}</Callout></div> : null}
    {data && failure ? <div className="vl-actions vl-pause"><Callout tone="warning" role="status">刷新返佣对账凭证失败：{failure}（停留在 {resource.receivedAt ? new Date(resource.receivedAt).toLocaleTimeString() : '—'}）</Callout></div> : null}
    {!data
      ? failure ? <StatePanel kind="error" title="读取返佣对账凭证失败" detail={failure} /> : <StatePanel kind="loading" title="加载中…" />
      : !data.available
        ? <div className="vl-actions vl-pause"><Callout tone="error">返佣对账凭证暂不可用：{data.error ?? '表未建立'}</Callout></div>
        : !hash
          ? <TableEmpty>这个账户还没有配置地址，也没有保存过结算期。在「下单凭据」录入后可按结算期对账。</TableEmpty>
          : <>
            <div className="vl-fields">
              <label className="vl-field">结算期开始（本地时间）
                <input type="datetime-local" aria-label="结算期开始" value={periodForm.from} onChange={event => setPeriodForm(prev => ({ ...prev, from: event.target.value }))} />
              </label>
              <label className="vl-field">结算期结束（不含）
                <input type="datetime-local" aria-label="结算期结束" value={periodForm.to} onChange={event => setPeriodForm(prev => ({ ...prev, to: event.target.value }))} />
                <small>同一账户代次的结算期不能重叠；账户代次 {hash.slice(0, 8)}{hash === data.currentHash ? '（当前）' : '（旧）'}</small>
              </label>
              <div className="vl-field vl-rebate-submit">
                <button type="button" className="button" aria-label="保存结算期" disabled={write.busy !== null} onClick={() => void savePeriod()}>
                  {write.busy === 'period' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}保存结算期
                </button>
              </div>
            </div>
            {data.summaries.length ? <div className="vl-table"><table>
              <thead><tr><th>结算期</th><th>自返</th><th>推荐返还</th><th>成交覆盖</th><th>总状态</th><th /></tr></thead>
              <tbody>{data.summaries.map(item => {
                const active = detail?.from === item.from && detail?.to === item.to;
                return <tr key={`${item.from}-${item.to}`} aria-current={active ? 'true' : undefined}>
                  <td>{periodText(item.from, item.to)}{item.basisChanged ? <small className="vl-warn">保存后成交集合有变化</small> : null}</td>
                  {(['self', 'referrer'] as const).map(source => <td key={source}>
                    <Badge tone={REBATE_STATUS_TONE[item.sources[source].status]}>{REBATE_STATUS_TEXT[item.sources[source].status]}</Badge>
                    <small>预期 {usd(item.sources[source].expectedUsd, 4)} · 实收 {usd(item.sources[source].receivedUsd, 4)} · {item.sources[source].entries} 条</small>
                  </td>)}
                  <td>{REBATE_COVERAGE_TEXT[item.coverage]}</td>
                  <td><Badge tone={REBATE_STATUS_TONE[item.status]}>{REBATE_STATUS_TEXT[item.status]}</Badge></td>
                  <td><button type="button" className="button secondary" aria-label={`查看结算期 ${periodText(item.from, item.to)}`} disabled={active} onClick={() => pick({ hash, period: { from: item.from, to: item.to } })}>查看</button></td>
                </tr>;
              })}</tbody>
            </table></div> : <TableEmpty>{selection.before === null ? '这个账户代次还没有保存结算期' : '没有更早的结算期'}</TableEmpty>}
            {data.hasMore || selection.before !== null ? <div className="vl-actions">
              {selection.before !== null ? <button type="button" className="button secondary" onClick={() => pick({ before: null })}>回到最新</button> : null}
              {data.hasMore && data.summaries.length ? <button type="button" className="button secondary" onClick={() => pick({ before: data.summaries.at(-1)!.from })}>更早的结算期</button> : null}
              <span className="muted">每页最多 60 期</span>
            </div> : null}
            {detail ? <PeriodDetail detail={detail} editing={editing} form={form} setForm={setForm} busy={write.busy} onEdit={startEdit} onSubmit={() => void submitReceipt()} /> : null}
          </>}
    </details>
  </section>;
}

function PeriodDetail({ detail, editing, form, setForm, busy, onEdit, onSubmit }: {
  detail: RebatePeriodView; editing: Editing; form: RebateReceiptForm; setForm: (next: RebateReceiptForm) => void; busy: string | null;
  onEdit: (next: Editing) => void; onSubmit: () => void;
}) {
  const basis = detail.basis;
  return <>
    <section className="vl-metrics inset" aria-label="结算期汇总">
      <Metric label="本期实扣（USDC 计费）" value={usd(basis.usdcFeeUsd, 4)} foot={`${basis.fills} 笔 · 成交额 ${usd(basis.usdcNotionalUsd, 2)} · ${REBATE_COVERAGE_TEXT[basis.coverage.state]}${basis.coverage.syncedThrough ? ` · 已同步到 ${stampText(basis.coverage.syncedThrough)}` : ''}`} />
      <Metric label="预期返佣合计（交易时口径）" value={usd(detail.expectedTotalUsd, 4)} foot={`自返 ${Math.round(detail.sources.self.rate * 100)}% + 推荐 ${Math.round(detail.sources.referrer.rate * 100)}% · 已采到成交算出 ${usd(detail.sources.self.expectedObservedUsd + detail.sources.referrer.expectedObservedUsd, 4)}`} />
      <Metric label="实收返佣合计（领币时口径）" value={usd(detail.receivedTotalUsd, 4)} foot="按每条收款录入的领币价换算" />
      <Metric label="实际净成本（实扣 − 实收）" tone={detail.actualNetCostUsd === null ? 'warn' : ''} accent={detail.status === 'unverifiable'}
        value={detail.actualNetCostUsd === null ? '不可核对' : `${usd(detail.actualNetCostUsd, 4)}${detail.actualNetCostBps === null ? '' : `（${plain(detail.actualNetCostBps, 4)} bps）`}`}
        foot={detail.netCostReasons.length ? detail.netCostReasons.join('；') : `总状态：${REBATE_STATUS_TEXT[detail.status]}`} />
    </section>
    {detail.basisChanged ? <div className="vl-actions"><Callout tone="warning">保存结算期后该期成交集合已变化（指纹 {(detail.boundBasis.fingerprint || detail.boundBasis.digest || '').slice(0, 8)} → {(basis.fingerprint ?? basis.digest).slice(0, 8)}，保存时 {detail.boundBasis.fills} 笔、现在 {basis.fills} 笔），请复核预期与实收。</Callout></div> : null}
    <div className="vl-rebate-sources">
      {(['self', 'referrer'] as const).map(source => <SourceCard key={source} item={detail.sources[source]} busy={busy} editing={editing} onEdit={onEdit} />)}
    </div>
    <div className="vl-actions">
      <button type="button" className="button secondary" aria-label="录入收款" disabled={busy !== null} onClick={() => onEdit({ mode: 'add' })}><Plus size={14} aria-hidden="true" />录入收款</button>
    </div>
    {editing ? <ReceiptEditor editing={editing} form={form} setForm={setForm} busy={busy} onCancel={() => onEdit(null)} onSubmit={onSubmit} /> : null}
  </>;
}

function SourceCard({ item, busy, editing, onEdit }: { item: RebateSourceView; busy: string | null; editing: Editing; onEdit: (next: Editing) => void }) {
  return <section className="vl-rebate-source" aria-label={REBATE_SOURCE_TEXT[item.source]}>
    <header><h3>{REBATE_SOURCE_TEXT[item.source]}（{Math.round(item.rate * 100)}%）</h3><Badge tone={REBATE_STATUS_TONE[item.status]}>{REBATE_STATUS_TEXT[item.status]}</Badge></header>
    <dl className="vl-rebate-facts">
      <dt>预期（交易时）</dt><dd>{usd(item.expectedUsd, 4)}{item.expectedHypeAtTrade === null ? '' : ` ≈ ${plain(item.expectedHypeAtTrade, 6)} HYPE @ ${usd(item.tradeHypePriceUsd, 2)}`}</dd>
      <dt>实收（领币时）</dt><dd>{usd(item.receivedUsd, 4)}{item.byAsset.length ? `（${item.byAsset.map(row => `${plain(row.amount, 8)} ${row.asset}`).join('，')}）` : ''}</dd>
      <dt>差额</dt><dd>{signedUsd(item.diffUsd, 4)}{item.toleranceUsd === null ? '' : `，容差 ±${usd(item.toleranceUsd, 4)}`}{item.diffHypeAtTrade === null ? '' : ` · 按交易时价 ${item.diffHypeAtTrade >= 0 ? '+' : ''}${plain(item.diffHypeAtTrade, 6)} HYPE`}</dd>
    </dl>
    {item.reasons.length ? <p className="vl-note">{item.reasons.join('；')}</p> : null}
    {item.warnings.map(text => <p key={text} className="vl-note err">{text}</p>)}
    {item.entries.length ? <ul className="vl-rebate-entries">{item.entries.map(entry => {
      const rev = entry.current;
      return <li key={entry.entryId} className={entry.voided ? 'voided' : undefined}>
        <div className="vl-rebate-entry-head">
          <strong>{rev.amount} {rev.asset}</strong>
          <span>{stampText(rev.receivedAt)} · {rev.reference}{rev.referenceKind === 'tx' ? '（交易哈希）' : ''}</span>
          {entry.voided ? <Badge tone="bad">已作废</Badge> : <span className="vl-rebate-entry-actions">
            <button type="button" className="button secondary" disabled={busy !== null || editing !== null} aria-label="更正" onClick={() => onEdit({ mode: 'correct', entry })}><Pencil size={14} aria-hidden="true" />更正</button>
            <button type="button" className="button secondary" disabled={busy !== null || editing !== null} aria-label="作废" onClick={() => onEdit({ mode: 'void', entry })}><Ban size={14} aria-hidden="true" />作废</button>
          </span>}
        </div>
        <small>{rev.priceUsd === null ? '缺领币时价格' : `领币价 $${rev.priceUsd}（${rev.priceAt === null ? '—' : stampText(rev.priceAt)}${rev.priceSource ? ` · ${rev.priceSource}` : ''}）≈ ${usd(rev.amountUsd, 4)}`}{rev.note ? ` · ${rev.note}` : ''}</small>
        {entry.history.length > 1 ? <details className="vl-rebate-history">
          <summary>修订历史（{entry.history.length} 版）</summary>
          <ol>{entry.history.map(item => <li key={item.revision}>
            第 {item.revision} 版 · {item.action === 'create' ? '录入' : item.action === 'correct' ? '更正' : '作废'} · {stampText(item.createdAt)} · {item.amount} {item.asset} · 领币价 {item.priceUsd ?? '—'}{item.reason ? ` · 原因：${item.reason}` : ''}
          </li>)}</ol>
        </details> : null}
      </li>;
    })}</ul> : <p className="vl-note">还没有录入{REBATE_SOURCE_TEXT[item.source]}的到账记录</p>}
  </section>;
}

function ReceiptEditor({ editing, form, setForm, busy, onCancel, onSubmit }: {
  editing: NonNullable<Editing>; form: RebateReceiptForm; setForm: (next: RebateReceiptForm) => void; busy: string | null; onCancel: () => void; onSubmit: () => void;
}) {
  const set = (key: keyof RebateReceiptForm) => (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value });
  const title = editing.mode === 'add' ? '录入收款' : editing.mode === 'correct' ? '更正收款记录（追加新修订，原记录保留）' : '作废收款记录（追加作废修订，原记录保留）';
  return <section className="vl-rebate-editor" aria-label={title}>
    <h3>{title}</h3>
    {editing.mode === 'void' ? null : <div className="vl-fields">
      <label className="vl-field">来源
        <select aria-label="来源" value={form.source} disabled={editing.mode !== 'add'} onChange={event => setForm({ ...form, source: event.target.value as RebateSource })}>
          <option value="self">自返</option><option value="referrer">推荐返还</option>
        </select>
      </label>
      <label className="vl-field">实收金额<input aria-label="实收金额" inputMode="decimal" value={form.amount} placeholder="例：0.0037" onChange={set('amount')} /><small>按到账原文填写，不用科学计数法</small></label>
      <label className="vl-field">币种<input aria-label="币种" value={form.asset} placeholder="HYPE" onChange={set('asset')} /></label>
      <label className="vl-field">收款时间<input type="datetime-local" aria-label="收款时间" value={form.receivedAt} onChange={set('receivedAt')} /></label>
      <label className="vl-field">凭证引用<input aria-label="凭证引用" value={form.reference} autoComplete="off" spellCheck={false} placeholder={editing.mode === 'correct' ? '留空沿用原引用' : '0x 交易哈希或转账编号'} onChange={set('reference')} />
        <small>只保存脱敏片段与去重摘要；不要粘贴私钥、助记词或 API 密钥</small></label>
      <label className="vl-field">领币时单价（美元）<input aria-label="领币时单价" inputMode="decimal" value={form.priceUsd} placeholder="例：66.1" onChange={set('priceUsd')} /><small>缺价格时本条不可核对</small></label>
      <label className="vl-field">价格时刻<input type="datetime-local" aria-label="价格时刻" value={form.priceAt} onChange={set('priceAt')} /><small>与收款时间相差不超过 24 小时</small></label>
      <label className="vl-field">价格来源<input aria-label="价格来源" value={form.priceSource} maxLength={80} placeholder="例：Hyperliquid HYPE/USDC 1 小时收盘" onChange={set('priceSource')} /></label>
      <label className="vl-field">备注<input aria-label="备注" value={form.note} maxLength={200} onChange={set('note')} /></label>
    </div>}
    {editing.mode === 'add' ? null : <div className="vl-fields">
      <label className="vl-field">{editing.mode === 'correct' ? '更正原因' : '作废原因'}<input aria-label={editing.mode === 'correct' ? '更正原因' : '作废原因'} value={form.reason} maxLength={200} onChange={set('reason')} /></label>
    </div>}
    <div className="vl-actions">
      <button type="button" className="button" aria-label={editing.mode === 'add' ? '保存收款' : editing.mode === 'correct' ? '保存更正' : '确认作废'} disabled={busy !== null} onClick={onSubmit}>
        {busy === editing.mode ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}{editing.mode === 'add' ? '保存收款' : editing.mode === 'correct' ? '保存更正' : '确认作废'}
      </button>
      <button type="button" className="button secondary" disabled={busy !== null} onClick={onCancel}><X size={14} aria-hidden="true" />取消</button>
    </div>
  </section>;
}
