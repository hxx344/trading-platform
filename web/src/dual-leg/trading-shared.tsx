import { ArrowRightLeft, ChevronDown, Clock3, LoaderCircle, RefreshCw, Square } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { VENUE_SETTLE_ASSET, type Venue } from '../../../src/core/venues.ts';
import { api, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { clock, label, stamp } from '../labels.ts';
import {
  ACTIVE_STATUSES, CONFIRM_ACKNOWLEDGE, CONFIRM_NOT_CREATED, CONFIRM_RELEASE, HEDGE_TYPES, LEAD_TYPES, OIL_TWO_LEG_VENUES,
  OIL_VENUES, VENUE_LABEL, allowedOrderTypes, hedgeVenueFor, jobActions,
  type FormPreset, type OilHedgeType, type OilLeadType, type OilSide, type OilVenue,
} from './oil-form.ts';
import {
  bookTitle, crossPairs, nativeJobState, operationStatus,
  type CrossRow, type OilBook, type OilConfirmResult, type OilJob, type OilPositionAccount, type OilPreviewLeg, type OilState,
} from './oil-types.ts';
import { groupJobs, groupStatus, isFourLegPreview, type FourLegConfirmResult, type FourLegPreview, type GroupState } from './four-leg.ts';
import { tradeAcceptanceText, tradeRequests } from '../shared/trade-request-client.ts';
import {
  LEAVE_UNANSWERED_CONFIRM, acceptedFourLegText, acceptedJobText, confirmPendingStop, errorText,
  executeOrderConfirm, executeOrderPreview, leaveOrderPreview, statusOf, type OrderPreviewController,
} from './order-confirm.ts';
import { StatePanel } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource, type LiveResource } from '../use-live-resource.ts';
import {
  needsPerLegInputs, previewConfirmState, previewCountdown, summarizeDualLegAccountStrip,
  type DualLegPnlSummary,
} from './dual-leg-form-shared.ts';

export const OIL_READ_TIMEOUT_MS = 10_000;
export const MARKET_MS = 3_000, ACTIVE_MS = 2_000, IDLE_MS = 5_000;

export const JOB_STATUS: Record<string, string> = { accepted: '已受理', running: '执行中', completed: '已完成', failed: '失败', stopped: '已停止', attention: '需人工处理' };
/** The workbench badge colours: running blue, completed green, waiting for a person amber. */
const JOB_BADGE: Record<string, string> = { accepted: 'running', running: 'running', completed: 'completed', failed: 'attention', attention: 'attention' };
const TRACKING_STATUS: Record<string, string> = {
  accepted: '已受理，正在发送首腿。', running: '执行中：首腿成交后对冲腿跟上。', completed: '已完成，两腿成交见下表。',
  failed: '执行失败，原因见下方；已成交部分保留。', stopped: '已停止，已成交部分保留。', attention: '需要人工处理，请按下方说明核对交易所。',
};
/** A hynix rebalance sends one order and nothing follows it. */
const REBALANCE_TRACKING: Record<string, string> = { ...TRACKING_STATUS, accepted: '已受理，正在发送调平委托。', running: '执行中：调平委托已发送，等待成交结果。', completed: '已完成，成交见下表。' };
const isRebalance = (job: Pick<OilJob, 'preset'>): boolean => job.preset === 'rebalance';
export const ORDER_TYPE: Record<string, string> = { market: '市价', chase: '追价策略', 'local-chase': '本地追价', limit: '限价' };
export const ACCOUNT_MODE: Record<string, string> = { standard: '普通 U 本位', 'portfolio-margin': '组合保证金', unified: '统一账户', 'one-way': '单向持仓', cross: '全仓', isolated: '逐仓' };
export { statusOf, errorText };
export const short = (symbol: string): string => symbol.replace('USDT', '');
/** Hynix legs are named as the workbench names them: ADR and the ordinary share. */
const HYNIX_CONTRACT: Record<string, string> = { SKHYUSDT: 'ADR', SKHYNIXUSDT: '正股' };
export const venueName = (venue: string): string => label(VENUE_LABEL, venue);
/** Whether the leg's order buys: opening a long or closing a short. */
export const buys = (action: 'open' | 'close', side: string): boolean => (action === 'open') === (side === 'long');
/** 开多 / 开空 / 平多 / 平空, as the workbench names a leg's operation. */
export const operation = (action: string, side: string): string => `${action === 'open' ? '开' : '平'}${side === 'long' ? '多' : '空'}`;

/** The same staleness rule as the overview: a failed or paused read, or a result older than two refreshes and a timeout. */
export function staleness(live: Pick<LiveResource<unknown>, 'data' | 'status' | 'error' | 'receivedAt'>, refreshMs: number): { stale: boolean; text: string | null } {
  const { data, status, error, receivedAt } = live;
  const old = receivedAt !== null && Date.now() - receivedAt > 2 * refreshMs + OIL_READ_TIMEOUT_MS;
  const stale = data !== null && (status === 'error' || status === 'offline' || status === 'paused' || (status === 'loading' && (error !== null || old)));
  if (!stale) return { stale, text: null };
  const at = clock(receivedAt);
  return { stale, text: status === 'paused' ? `页面在后台，已暂停刷新（停留在 ${at}）` : status === 'offline' ? `网络离线（停留在 ${at}）` : error ? `刷新失败：${error.message}（停留在 ${at}）` : `正在刷新，下方仍是 ${at} 的结果` };
}

export const LEAVE_UNANSWERED = LEAVE_UNANSWERED_CONFIRM;
type ReadState = 'live' | 'stale' | 'loading' | 'error';
const READ_STATE: Record<ReadState, string> = { live: '实时', stale: '已过期', loading: '读取中', error: '读取失败' };
function ReadStatus({ state }: { state: ReadState }) { return <span className={`trading-status ${state}`}><i aria-hidden="true" />{READ_STATE[state]}</span>; }

/** The sync line under a panel heading: how often it refreshes, or why the shown result is old. */
export const SyncLine = memo(function SyncLine({ stale, text, every, at }: { stale: boolean; text: string | null; every: string; at: number | null }) {
  return <div className={`execution-sync${stale ? ' stale' : ''}`} role={stale ? 'status' : undefined}><Clock3 size={14} aria-hidden="true" />
    <span>{text ?? (at === null ? '正在读取…' : `前台${every}更新。最近取得：${clock(at)}（北京时间）`)}</span></div>;
});

/** The workbench segmented choice: one pressed button per option. */
export function Choice<T extends string>({ label: name, value, options, onChange, id }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; id?: string }) {
  return <div className="execution-choice"><span aria-hidden="true">{name}</span><div className="execution-segmented" role="group" aria-label={name} id={id}>
    {options.map(([key, text]) => <button key={key} type="button" aria-pressed={value === key} data-value={key} onClick={() => { if (value !== key) onChange(key); }}>{text}</button>)}
  </div></div>;
}

/** Which contracts a positions panel lists and how it names them, supplied by each market page. */
/** note: one more line under the heading, e.g. what else the amounts include. */
export interface PositionsKind { name: string; symbols: readonly string[]; contract: (symbol: string) => string; id: string; note?: string }

/** Account positions and open order counts for a dual-leg trading market. */
export const PositionsPanel = memo(function PositionsPanel({ state, stale, kind }: { state: Pick<OilState, 'positions'>; stale: boolean; kind: PositionsKind }) {
  const view = state.positions;
  const readState = (account: OilPositionAccount): ReadState => {
    if (account.failedAt !== null && (account.receivedAt === null || account.failedAt > account.receivedAt)) return 'error';
    if (account.receivedAt === null) return 'loading';
    return stale ? 'stale' : 'live';
  };
  const amount = (side: Record<string, string> | null, symbol: string): string | null => side ? side[symbol] ?? '0' : null;
  const cell = (value: string | null, side: 'long' | 'short'): ReactNode => value === null ? '—' : Number(value) ? <span className={`trading-side ${side}`}>{value}</span> : <span className="trading-muted">0</span>;
  return <section className="trading-panel trading-overview" id={kind.id} aria-labelledby={`${kind.id}-title`}>
    <header className="trading-panel-heading"><div><h2 id={`${kind.id}-title`}>{kind.name}持仓</h2><p>执行账户的 {kind.symbols.map(kind.contract).join(' / ')} 合约数量与{kind.name}挂单 · 每 {Math.round(view.readEveryMs / 1000)} 秒读取{kind.note ? ` · ${kind.note}` : ''}</p></div></header>
    {view.accounts.length ? <div className="trading-position-scroll"><table className="trading-position-table" aria-label={`${kind.name}持仓`}>
      <thead><tr><th scope="col">合约 / 账户</th><th scope="col">多头<small>合约数量</small></th><th scope="col">空头<small>合约数量</small></th><th scope="col">{kind.name}挂单</th><th scope="col">读取时间<small>北京时间</small></th></tr></thead>
      <tbody>{view.accounts.flatMap(account => kind.symbols.map((symbol, index) => {
        const read = readState(account);
        return <tr key={`${account.venue}:${symbol}`} className={index === 0 ? 'trading-leg-start' : ''}>
          <th scope="row" className="trading-leg-name"><strong>{venueName(account.venue)} {kind.contract(symbol)}</strong><span>{account.accountId} · {label(ACCOUNT_MODE, account.accountMode)}</span>{index === 0 ? <ReadStatus state={read} /> : null}</th>
          <td data-label="多头">{cell(amount(account.long, symbol), 'long')}</td>
          <td data-label="空头">{cell(amount(account.short, symbol), 'short')}</td>
          <td data-label={`${kind.name}挂单`}>{index === 0 ? account.openOrders ?? '—' : ''}</td>
          <td data-label="读取时间">{index === 0 ? read === 'error' ? <span className="trading-warning">读取失败：{account.error ?? '未知原因'}{account.receivedAt ? `（显示 ${clock(account.receivedAt)} 的结果）` : ''}</span> : clock(account.receivedAt) : ''}</td>
        </tr>;
      }))}</tbody>
    </table></div> : <p className="trading-footnote">没有配置{kind.name}执行账户。</p>}
    {stale ? <p className="trading-footnote trading-warning">执行状态未能刷新，显示的是上次读取的结果。</p> : null}
  </section>;
});

/** The intent fields a four-leg preview card reads, oil or hynix. */
interface FourLegIntentView { action: 'open' | 'close'; timeoutMs: number; maxSlippageBps?: number; batches?: { count: number; intervalMs: number } }

/** Shared confirmation preview card shell used by TwoLegPreviewCard and FourLegPreviewCard. */
function PreviewCardShell({
  idPrefix, fourLeg, title, expiresAt, intent, legs, size, notional, notionalNote, batchDetail,
  legName, quantityNote, showCustomChaseLimit, help, notes, busy, unknown, onConfirm, onEdit, extra,
}: {
  idPrefix: string; fourLeg?: boolean; title: string; expiresAt: number; intent: FourLegIntentView; legs: readonly OilPreviewLeg[];
  size: readonly [string, string]; notional: string; notionalNote?: string; batchDetail: ReactNode;
  legName: (symbol: string) => string; quantityNote: (leg: OilPreviewLeg) => string; showCustomChaseLimit?: boolean;
  help: string; notes: readonly string[]; busy: boolean; unknown: boolean; onConfirm: () => void; onEdit: () => void; extra?: ReactNode;
}) {
  const action = intent.action === 'open' ? '开仓' : '平仓';
  const accounts = [...new Map(legs.map(leg => [`${leg.venue}:${leg.accountId}`, leg])).values()];
  const now = useCoarseNow(1_000, expiresAt);
  const countdown = previewCountdown(expiresAt, now);
  const expired = countdown.expired;
  const confirmBtn = previewConfirmState({ busy, expired, unknown });
  return <section className="execution-review" id={`${idPrefix}Preview`} data-four-leg-preview={fourLeg ? '' : undefined} aria-labelledby={`${idPrefix}-review-title`} tabIndex={-1}>
    <div className="execution-review-title"><div><h3 id={`${idPrefix}-review-title`}>确认{title}</h3><p>预览有效至 {clock(expiresAt)}（北京时间） · <span className={`execution-countdown${countdown.urgent ? ' warning' : ''}`} role="timer" aria-live="off">{countdown.text}</span></p></div><span className="execution-badge attention">实盘下单</span></div>
    <div className="execution-review-accounts">{accounts.map(leg => <p key={`${leg.venue}:${leg.accountId}`}><strong>{venueName(leg.venue)}</strong> {label(ACCOUNT_MODE, leg.accountMode)} · 账户 {leg.accountId}</p>)}</div>
    <dl className="execution-review-settings">
      <div><dt>{size[0]}</dt><dd>{size[1]}</dd></div>
      <div><dt>估算名义金额</dt><dd>{notional} USDT{notionalNote ? <small>{notionalNote}</small> : null}</dd></div>
      <div><dt>价格保护</dt><dd>{intent.maxSlippageBps ? `${intent.maxSlippageBps} 基点` : '执行器默认值'}</dd></div>
      <div><dt>最长执行</dt><dd>{Math.round(intent.timeoutMs / 1000)} 秒</dd></div>
      {batchDetail ? <div><dt>分批</dt><dd>{batchDetail}</dd></div> : null}
    </dl>
    {extra}
    <div className="execution-review-legs execution-table-wrap"><table className="execution-progress-table execution-review-table">
      <thead><tr><th scope="col">交易腿</th><th scope="col">数量<small>合约数量</small></th><th scope="col">下单方式</th><th scope="col">价格保护界限<small>USDT</small></th><th scope="col">买一 / 卖一<small>盘口时间</small></th></tr></thead>
      <tbody>{legs.map(leg => <tr key={fourLeg ? `${leg.venue}:${leg.index}` : leg.index}>
        <th scope="row"><strong>{venueName(leg.venue)} {legName(leg.symbol)}</strong><span className={`execution-side ${leg.side}`}>{operation(intent.action, leg.side)}{leg.reduceOnly ? ' · 只减仓' : ''}</span></th>
        <td data-label="数量"><strong>{leg.quantity}</strong><small>{quantityNote(leg)}</small></td>
        <td data-label="下单方式">{leg.index === 0 ? '首腿' : '对冲腿'} · {label(ORDER_TYPE, leg.orderType)}{leg.chaseTimeoutMs ? <small>超过 {leg.chaseTimeoutMs / 1000} 秒剩余转市价</small> : null}</td>
        <td data-label="价格保护界限">{showCustomChaseLimit && leg.orderType === 'local-chase' && leg.limitPrice ? <>{leg.limitPrice}<small>自填追价界限</small></> : leg.priceBound ?? '—'}{leg.chaseCeiling ? <small>挂单上限 {leg.chaseCeiling}</small> : null}</td>
        <td data-label="买一 / 卖一">{leg.quote.bid} / {leg.quote.ask}<small>{clock(leg.quote.receivedAt)}</small></td>
      </tr>)}</tbody>
    </table></div>
    <p className="execution-help">{help}</p>
    {notes.length ? <ul className="execution-review-notes">{notes.map((note, index) => <li key={index}>{note}</li>)}</ul> : null}
    {unknown ? <p className="execution-warning">上次确认没有收到应答，可能已受理：请先再点“确认并实盘{action}”核对（沿用同一请求编号，不会重复下单）。</p>
      : expired ? <p className="execution-warning" role="status">预览已过期，确认会被执行器拒绝；请返回修改参数后重新预览。</p> : null}
    <div className="execution-actions">
      <button className="button primary" type="button" id={`${idPrefix}ConfirmBtn`} disabled={confirmBtn.disabled} title={confirmBtn.title} onClick={onConfirm}>{busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <ArrowRightLeft size={16} aria-hidden="true" />}确认并实盘{action}</button>
      <button className="button secondary" type="button" disabled={busy} onClick={onEdit}>返回修改参数</button>
    </div>
  </section>;
}

/**
 * The four-leg confirmation: one card listing all four legs, laid out as the workbench's four-leg preview
 * (project-aggregation 7745181 src/TradingExecution.tsx, one table row per leg); each venue's pair is one job.
 */
export function FourLegPreviewCard({ preview, title, size, legName, quantityNote, idPrefix, busy, unknown, onConfirm, onEdit, extra }: {
  preview: FourLegPreview<FourLegIntentView>; title: string; size: readonly [string, string]; legName: (symbol: string) => string; quantityNote: (leg: OilPreviewLeg) => string;
  idPrefix: string; busy: boolean; unknown: boolean; onConfirm: () => void; onEdit: () => void; extra?: ReactNode;
}) {
  const batched = preview.parts.filter(part => part.batches?.length);
  return <PreviewCardShell
    idPrefix={idPrefix} fourLeg title={title} expiresAt={preview.expiresAt} intent={preview.intent}
    legs={preview.parts.flatMap(part => part.legs)} size={size} notional={preview.notional} notionalNote="四腿合计"
    batchDetail={batched.length ? <>间隔 {Math.round((preview.intent.batches?.intervalMs ?? 0) / 1000)} 秒{batched.map(part => <small key={part.legs[0]!.venue}>{venueName(part.legs[0]!.venue)} {part.batches!.length} 批，首腿每批 {part.batches!.join(' / ')}</small>)}</> : null}
    legName={legName} quantityNote={quantityNote}
    help="两所各执行一组双腿，确认后同时占用四个合约。首腿成交后市价对冲。一所失败、停止或转人工，另一所停发并撤销首腿挂单。已成交部分继续对冲，不自动平仓。"
    notes={preview.notes} busy={busy} unknown={unknown} onConfirm={onConfirm} onEdit={onEdit} extra={extra}
  />;
}

/** The venue pairs a four-leg form offers, in the service's venue order (the workbench's 跨所组合 list). */
export const venuePairs = (venues: readonly OilVenue[]): (readonly [string, string])[] =>
  venues.flatMap((first, index) => venues.slice(index + 1).map(second => [`${first},${second}`, `${VENUE_LABEL[first]} + ${VENUE_LABEL[second]}`] as const));

/** The four legs' inputs: each venue's lead takes its own order type, its hedge follows at market. */
export function FourLegInputs({ legs, action, leadTypes, onLeadType, legName, idPrefix, hedgeNote }: {
  legs: readonly { venue: OilVenue; symbol?: string; side: string }[]; action: 'open' | 'close'; leadTypes: readonly [OilLeadType, OilLeadType];
  onLeadType: (venue: 0 | 1, type: OilLeadType) => void; legName: (symbol: string) => string; idPrefix: string; hedgeNote: string;
}) {
  return <div className="execution-leg-inputs">{legs.map((leg, index) => {
    const venue = index < 2 ? 0 : 1, lead = index % 2 === 0, type = leadTypes[venue];
    return <section key={index} className="execution-leg-input" aria-label={`${VENUE_LABEL[leg.venue]} ${lead ? '首腿' : '对冲腿'} ${legName(leg.symbol ?? '')} 交易参数`}>
      <header><strong>{VENUE_LABEL[leg.venue]} {legName(leg.symbol ?? '')}</strong><span className={`execution-side ${leg.side}`}>{operation(action, leg.side)}</span><small className="oil-leg-role">{lead ? '首腿' : '对冲腿'}</small></header>
      {lead ? <Choice label="下单方式" id={`${idPrefix}LeadType${venue}`} value={type} options={LEAD_TYPES[leg.venue]} onChange={next => onLeadType(venue, next)} /> : null}
      <p className="execution-help execution-market-note">{!lead ? hedgeNote
        : type === 'chase' ? 'Bybit 原生追价策略，按本方一档追价，直到成交或达到最长执行时间。'
        : type === 'local-chase' ? `只挂单挂在${buys(action, leg.side) ? '买一' : '卖一'}，盘口变化后撤单重挂，${buys(action, leg.side) ? '最高' : '最低'}追到价格保护界限；不吃单，到最长执行时间未成交的部分撤销。`
        : leg.venue === 'variational' ? '市价：按 Variational 最新询价成交，受价格保护界限约束。'
        : '市价：按对手盘吃单成交，受价格保护界限约束。'}</p>
    </section>;
  })}</div>;
}

const GROUP_BADGE: Record<GroupState, string> = { completed: 'completed', running: 'running', incomplete: 'attention', unbalanced: 'attention', unlisted: '' };

/** A four-leg group in the job list: its overall status, then the two venues' jobs as their own cards. */
function FourLegGroup({ jobs, card }: { jobs: OilJob[]; card: (job: OilJob) => ReactNode }) {
  const overall = groupStatus(jobs);
  const first = jobs[0]!;
  const venues = jobs.map(job => venueName(job.legs[0]?.venue ?? '')).join(' + ');
  const title = `四腿组合 · ${venues} ${first.action === 'open' ? '开仓' : '平仓'}`;
  return <section className="execution-job-group" data-four-leg={first.group?.id} aria-label={`${title} ${overall.text}`}>
    <header><h3>{title} <span className={`execution-badge ${GROUP_BADGE[overall.status]}`}>{overall.text}</span></h3>
      <p>组 {first.group?.id.slice(0, 8)} · 停止一所的任务时另一所只停首腿、撤首腿挂单；一所未完成或成交明显少于计划时另一所同样只停首腿，已成交部分照常对冲。</p></header>
    {overall.details.length ? <ul className={`execution-job-group-notes${GROUP_BADGE[overall.status] === 'attention' ? ' warning' : ''}`} role={GROUP_BADGE[overall.status] === 'attention' ? 'alert' : undefined}>{overall.details.map(text => <li key={text}>{text}</li>)}</ul> : null}
    {jobs.map(card)}
  </section>;
}

/** The hedge leg's note in a two-leg form: market, or a post-only chase that goes to market once its time is up (docs/oil.md 13). */
export const hedgeNote = (type: 'market' | 'local-chase', seconds: string, buy: boolean, amount: string): string => type === 'local-chase'
  ? `首腿成交后只挂单挂在${buy ? '买一' : '卖一'}${amount}跟上，盘口变化后撤单重挂，${buy ? '最高' : '最低'}追到价格保护界限；同一缺口超过 ${seconds.trim() || '?'} 秒未补齐时撤单，剩余按市价补齐。对冲挂单期间首腿暂停改价、不发下一批。`
  : `首腿成交后按市价${amount}跟上；首腿挂单期间的成交也会随时跟上。`;

/** A native chase on either lead: the form then sends no batches (four legs: either venue's lead). */
export const chased = (form: { preset: string; leadOrderType: OilLeadType; peerLeadOrderType: OilLeadType }): boolean => form.leadOrderType === 'chase' || (form.preset === 'four-leg' && form.peerLeadOrderType === 'chase');

function strategyText(leg: OilJob['legs'][number]): string {
  const op = leg.operation;
  if (!op || op.kind !== 'strategy') return '';
  return ` · 策略编号 ${op.remoteId ?? '未知'}${op.adoptedAt ? '（人工认领）' : ''}${op.releasedAt ? '（已强制释放）' : ''}`;
}

type ActionKind = 'stop' | 'acknowledge' | 'adopt' | 'notcreated' | 'release';

function JobCard({ job, busy, strategyId, onStrategyId, onAction }: { job: OilJob; busy: boolean; strategyId: string; onStrategyId: (value: string) => void; onAction: (job: OilJob, kind: ActionKind) => void }) {
  const actions = jobActions(job);
  // Hynix and gold-oil legs are sized in contract quantities; oil in barrels.
  const hynix = job.market === 'hynix', goldoil = job.market === 'goldoil', byQuantity = hynix || goldoil || job.market === 'native';
  const rebalance = isRebalance(job);
  const single = rebalance && job.market === 'native';
  const priceUnit = (venue: string) => job.market === 'native' ? ' ' + (VENUE_SETTLE_ASSET[venue as Venue] ?? '币种未知') : '';
  const title = single ? `${venueName(job.legs[0]?.venue ?? '')} 单腿${job.action === 'open' ? '补齐' : '减仓'}`
    : rebalance ? `${venueName(job.legs[0]?.venue ?? '')} 调平 · ${job.rebalance?.method === 'add' ? '加仓' : '减仓'}`
    : `${job.preset === 'same-exchange' ? `${venueName(job.legs[0]?.venue ?? '')} 同所${hynix ? '溢价' : goldoil ? '金油比' : '价差'}` : '跨所同合约'}${job.action === 'open' ? '开仓' : '平仓'}`;
  const role = (index: number): string => single ? '单腿' : rebalance ? '调平腿' : index === 0 ? '首腿' : '对冲腿';
  const legName = (symbol: string): string => hynix ? HYNIX_CONTRACT[symbol] ?? short(symbol) : short(symbol);
  const native = job.market === 'native' ? nativeJobState(job) : null;
  const empty = native?.empty;
  const statusText = native?.status ?? label(JOB_STATUS, job.status);
  const holdText = job.nativeRulePaused
    ? (!job.stopRequested && (job.status === 'accepted' || job.status === 'running') ? '首腿已停发，继续核单与对冲' : null)
    : job.holdNewSends ? '恢复中，不再发送新委托' : null;
  const prepared = job.nativeLead && job.events.find(e => e.type === 'operation-prepared' && e.leg === 0);
  const estimate = (index: number) => {
    if (!prepared || !Array.isArray(prepared.executionPrices)) return null;
    const row = prepared.executionPrices[index];
    if (typeof row?.sweep?.vwap !== 'string' || typeof row.worst !== 'string') return null;
    return <small>发单前预估均价 {row.sweep.vwap} · 最差档 {row.worst} · {row.sweep.source === 'ws' ? 'WS' : 'REST'}</small>;
  };
  const strategyLeg = job.legs.find(leg => leg.operation?.kind === 'strategy');
  return <article className={`execution-job ${job.status}`} data-oil-job={job.id} aria-label={`${title} ${statusText}`}>
    <header><div>
      <h3>{title} <span className={`execution-badge ${empty || native?.acknowledged ? '' : native?.attention ? 'attention' : JOB_BADGE[job.status] ?? ''}`}>{statusText}</span>{job.stopRequested ? <span className="execution-badge">已请求停止</span> : null}{holdText ? <span className="execution-badge">{holdText}</span> : null}{job.peerHalt ? <span className="execution-badge" title={job.peerHalt}>四腿联动停止</span> : null}</h3>
      <p>任务 {job.id.slice(0, 8)} · 创建 {stamp(job.createdAt)} · 最迟 {clock(job.deadlineAt)}（北京时间）{job.batches ? ` · 分 ${job.batches.count} 批，${job.batches.current ? `第 ${job.batches.current} 批` : '未开始'}` : ''}</p>
    </div>{actions.stop ? <button className="button secondary execution-stop" type="button" data-oil-stop={job.id} disabled={busy} onClick={() => onAction(job, 'stop')}><Square size={14} aria-hidden="true" />停止并撤销余单</button> : null}</header>
    {job.reason ? <p className={empty ? 'execution-job-info' : 'execution-job-reason'} role={job.status === 'attention' ? 'alert' : undefined}>{empty && job.endCode === 'lead_unfilled'
      ? '首腿在保护价内零成交，未发送对冲腿。' : job.reason}</p> : null}
    {prepared && prepared.at >= job.createdAt && <p className="execution-job-info">受理至首腿准备 {prepared.at - job.createdAt} 毫秒{job.nativeLead?.threshold !== undefined ? ' · 毛价差阈值 ' + job.nativeLead.threshold + '%' : ''}</p>}
    <div className="execution-table-wrap"><table className="execution-progress-table">
      <thead><tr><th scope="col">交易腿</th><th scope="col">已成交 / 计划<small>{byQuantity ? '合约数量' : '桶'}</small></th><th scope="col">成交均价{job.market !== 'native' && <small>USDT</small>}</th><th scope="col">当前委托 / 策略</th><th scope="col">价格保护界限{job.market !== 'native' && <small>USDT</small>}</th></tr></thead>
      <tbody>{job.legs.map((leg, index) => <tr key={index}>
        <th scope="row"><strong>{venueName(leg.venue)} {legName(leg.symbol)}</strong><span className={`execution-side ${leg.side}`}>{operation(job.action, leg.side)}</span></th>
        <td data-label="已成交 / 计划">{byQuantity
          ? <span><strong>{leg.filledQuantity}</strong> / {leg.plannedQuantity}<small>{job.market === 'native' ? `${leg.filledBarrels} / ${leg.plannedBarrels} ${leg.symbol.slice(0, -4)}` : leg.symbol}{leg.attempts > 1 ? ` · ${leg.attempts} 笔` : ''}</small></span>
          : <span><strong>{leg.filledBarrels}</strong> / {leg.plannedBarrels} 桶<small>合约 {leg.filledQuantity} / {leg.plannedQuantity}{leg.attempts > 1 ? ` · ${leg.attempts} 笔` : ''}</small></span>}</td>
        <td data-label="成交均价">{leg.averagePrice ? leg.averagePrice + priceUnit(leg.venue) : '—'}</td>
        <td data-label="当前委托 / 策略"><span className={leg.operation?.state === 'unknown' ? 'execution-warning' : undefined}>{operationStatus(leg.operation)}</span>
          <small>{role(index)} · {index !== 0 || !job.nativeLead ? label(ORDER_TYPE, leg.orderType)
            : job.nativeLead.tif === 'gtx' ? (leg.venue === 'hyperliquid' || leg.venue === 'hl-xyz' ? 'Alo 只挂单' : 'Post-Only 只挂单')
            : job.nativeLead.tif.toUpperCase() + (leg.venue === 'lighter' || leg.venue === 'rh-lighter' ? ' 保护市价' : leg.venue === 'variational' ? ' 询价' : ' 限价')}
            {((index === 0 && job.nativeLead) || leg.orderType === 'local-chase') && leg.operation?.limitPrice ? ' · 委托价 ' + leg.operation.limitPrice : ''}
            {index === 1 && leg.orderType === 'local-chase' && leg.operation?.limitPrice === null ? ' · 剩余已转市价' : ''}
            {' · 账户 '}{leg.accountId}{strategyText(leg)}</small>
            {job.market === 'native' && leg.operation && <small>本笔委托 {leg.operation.quantity} · {['prepared', 'sending', 'open', 'unknown'].includes(leg.operation.state)
              ? `已记录 ${leg.operation.filledQuantity}，最终成交待核` : `已核实 ${leg.operation.filledQuantity}`}
              {leg.operation.remoteId ? ` · 订单号 ${leg.operation.remoteId}` : ''}
            </small>}
            {leg.operation?.note ? <small>{leg.operation.note}</small> : null}</td>
        <td data-label="价格保护界限"><span>{leg.orderType === 'local-chase' && leg.limitPrice ? <>{leg.limitPrice}{priceUnit(leg.venue)}<small>自填追价界限</small></> : leg.priceBound ? leg.priceBound + priceUnit(leg.venue) : '—'}{estimate(index)}</span></td>
      </tr>)}</tbody>
    </table></div>
    {actions.strategy ? <div className="execution-reconcile" role="group" aria-label="追价策略核对">
      <strong>{strategyLeg ? `${venueName(strategyLeg.venue)} ${legName(strategyLeg.symbol)} · ` : ''}追价策略创建结果未知</strong>
      <p>请在 Bybit 核对该账户、合约、方向与数量：找到对应策略就填入编号认领；确认没有创建就点「确认未创建」；无法核对时可强制释放，但策略可能已在交易所成交。</p>
      <label>交易所显示的策略编号<input type="text" data-oil-strategy={job.id} autoComplete="off" spellCheck={false} maxLength={100} value={strategyId} disabled={busy} onChange={event => onStrategyId(event.target.value)} /></label>
      <div className="execution-actions">
        <button type="button" className="button secondary" data-oil-adopt={job.id} disabled={busy} onClick={() => onAction(job, 'adopt')}>认领策略</button>
        <button type="button" className="button secondary" data-oil-notcreated={job.id} disabled={busy} onClick={() => onAction(job, 'notcreated')}>确认未创建</button>
        <button type="button" className="button secondary oil-danger" data-oil-release={job.id} disabled={busy} onClick={() => onAction(job, 'release')}>强制释放（策略可能已成交）</button>
      </div>
    </div> : null}
    {actions.acknowledge ? <div className="execution-reconcile" role="group" aria-label="人工处理">
      <strong>需要人工处理</strong>
      {job.nativeManualOnly && <p>原单无法安全查撤，或实仓与核实成交不符。请逐笔核实成交、仓位和余单，已自行调仓也须确认。</p>}
      <p>{job.nativeOrderPending ? '原委托仍待核实，暂不能释放合约或调平。请按原单号核实成交与余单。' : single ? '请按原委托编号核对单腿成交、持仓与挂单，处理完后释放相关合约。' : rebalance ? '请在交易所核对海力士 ADR 与正股的持仓与挂单，处理完后释放合约；释放前这两个合约不能再下单。' : '请在交易所核对两腿敞口与挂单，处理完后释放合约；释放前这两个合约不能再下单。'}</p>
      <div className="execution-actions"><button type="button" className="button secondary" data-oil-ack={job.id} disabled={busy || job.nativeOrderPending} onClick={() => onAction(job, 'acknowledge')}>{job.nativeManualOnly && !job.locked ? '已逐笔核实，确认交接' : '已人工处理，释放合约'}</button></div>
    </div> : null}
    <footer><span>{job.locked ? single ? '单腿任务占用中，相关合约暂不能再下单。' : rebalance ? '合约锁占用中：ADR 与正股合约暂不能再下单。' : '合约锁占用中：这两个合约暂不能再下单。' : '合约锁已释放。'}{job.acknowledgedAt ? `已人工处理 ${stamp(job.acknowledgedAt)}。` : ''}</span><span>停止只撤销余单，已成交仓位保留。</span></footer>
    <details className="execution-events"><summary>执行记录与编号（{job.events.length}）</summary><p>任务编号：{job.id} · 最迟结束：{stamp(job.deadlineAt)}（北京时间）</p>
      <ul>{job.events.map((event, index) => {
        const note = ['reason', 'message', 'note'].map(key => event[key]).find(value => typeof value === 'string') as string | undefined;
        return <li key={index}><time>{clock(event.at)}</time><span>{event.type}{note ? `：${note}` : ''}</span></li>;
      })}</ul></details>
  </article>;
}

/** Whether a job still asks for something: it runs, or it waits for a person (strategy reconcile, acknowledgement). */
const needsWatch = (job: OilJob): boolean => {
  if (job.market === 'native') return !nativeJobState(job).settled;
  const actions = jobActions(job);
  return ACTIVE_STATUSES.includes(job.status) || actions.strategy || actions.acknowledge;
};

/** Active and historical dual/four-leg execution job list with recovery and action guards. */
export const JobsSection = memo(function JobsSection({ jobs, stale, tracked, onUntrack, onChanged, captureNative }: { captureNative?: () => () => boolean; jobs: OilJob[]; stale: boolean; tracked: string | null; onUntrack: () => void; onChanged: () => void }) {
  const [pastOpen, setPastOpen] = useState(false);
  const dialog = useDialogGuard();
  const trackingRef = useRef<HTMLElement>(null);
  const [strategyIds, setStrategyIds] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const jobsRef = useRef({ jobs, stale, strategyIds });
  jobsRef.current = { jobs, stale, strategyIds };
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [message, setMessage] = useState<{ jobId: string; tone: 'ok' | 'err'; text: string } | null>(null);
  // A four-leg group stays together wherever it is listed: tracked, still needing watch while either job does, or past.
  const entries = groupJobs(jobs);
  const trackedEntry = entries.find(entry => entry.jobs.some(job => job.id === tracked)) ?? null;
  const trackedJob = trackedEntry?.jobs.find(job => job.id === tracked) ?? null;
  const active = entries.filter(entry => entry !== trackedEntry && entry.jobs.some(needsWatch));
  const past = entries.filter(entry => entry !== trackedEntry && !entry.jobs.some(needsWatch));
  // A newly accepted job is brought into view once, as the workbench does after a confirmation.
  const shown = !!trackedJob;
  useEffect(() => { if (shown) trackingRef.current?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }, [tracked, shown]);

  async function act(job: OilJob, kind: ActionKind): Promise<void> {
    if (busyRef.current !== null) return;
    const nativeHere = captureNative?.();
    const path = `/api/jobs/${job.id}/` as const;
    const strategyId = (strategyIds[job.id] ?? '').trim();
    if (kind === 'adopt' && !strategyId) { setMessage({ jobId: job.id, tone: 'err', text: `任务 ${job.id.slice(0, 8)}：请先填写交易所显示的策略编号` }); return; }
    if (kind === 'notcreated' && !await dialog.confirm(CONFIRM_NOT_CREATED, { title: '确认未创建', confirmLabel: '确认', tone: 'danger' })) return;
    if (kind === 'release' && !await dialog.confirm(CONFIRM_RELEASE, { title: '强制释放策略', confirmLabel: '强制释放', tone: 'danger' })) return;
    if (kind === 'acknowledge' && !await dialog.confirm(job.nativeManualOnly
      ? '确认你已在交易所逐笔核查原单成交，处理两侧仓位并撤清相关余单？交接会解除本次处理限制，系统保留原始核单结果。'
      : CONFIRM_ACKNOWLEDGE, { title: '确认已人工处理', confirmLabel: '确认', tone: 'danger' })) return;
    if (!dialog.isAlive() || busyRef.current !== null) return;
    const latest = jobsRef.current.jobs.find(entry => entry.id === job.id);
    if (!latest) return;
    const latestActions = jobActions(latest);
    if ((kind === 'notcreated' || kind === 'release') && !latestActions.strategy) return;
    if (kind === 'acknowledge' && (!latestActions.acknowledge || latest.nativeOrderPending || latest.nativeReview !== job.nativeReview)) return;
    if (kind === 'stop' && !latestActions.stop) return;
    // Step-up can finish after the original confirmation, page or handoff evidence has expired.
    const canReplay = nativeHere && (() => {
      const current = jobsRef.current;
      const target = current.jobs.find(entry => entry.id === job.id);
      if (!nativeHere() || !dialog.isAlive() || !target || current.stale || target.market !== 'native'
        || target.market !== job.market || target.createdAt !== job.createdAt || target.action !== job.action) return false;
      const actions = jobActions(target);
      if (kind === 'stop') return actions.stop;
      if (kind === 'acknowledge') return actions.acknowledge && !target.nativeOrderPending
        && target.nativeReview === job.nativeReview && target.nativeManualOnly === job.nativeManualOnly
        && target.locked === job.locked && target.acknowledgedAt === job.acknowledgedAt;
      return actions.strategy && (kind !== 'adopt' || (current.strategyIds[job.id] ?? '').trim() === strategyId);
    });
    const options = canReplay ? { canReplay } : undefined;
    busyRef.current = job.id; setBusy(job.id);
    try {
      const send = (requestId: string) => kind === 'stop' ? writeTradeRequest(`${path}stop`, { requestId }, options)
        : kind === 'acknowledge' ? writeTradeRequest(`${path}acknowledge`, { requestId, ...(job.nativeReview ? { nativeReview: job.nativeReview } : {}) }, options)
        : kind === 'adopt' ? writeTradeRequest(`${path}adopt-strategy`, { requestId, strategyId }, options)
        : kind === 'notcreated' ? writeTradeRequest(`${path}confirm-not-created`, { requestId }, options)
        : writeTradeRequest(`${path}release-strategy`, { requestId, acknowledgeRisk: true }, options);
      const operation = kind === 'adopt' ? 'adopt-strategy' : kind === 'notcreated' ? 'confirm-not-created' : kind === 'release' ? 'release-strategy' : kind;
      const answer = await tradeRequests.submit({ slot: `job:${job.id}:${operation}`, label: `合约任务 ${job.id.slice(0, 8)}`, domain: 'execution', operation }, async requestId => {
        const result = await send(requestId) as { id?: string };
        if (result?.id !== job.id) throw new Error('应答缺少原任务编号');
        return result;
      }, {
        allowUnstoredStop: kind === 'stop',
        recheckChase: kind !== 'notcreated' ? undefined : async id => {
          if (!await dialog.confirm(`原请求 ${id} 的回执仍未知。是否沿用原号重新核查本次策略、持仓和挂单？不会重新下单。`,
            { title: '按原号复核', confirmLabel: '重新核查', tone: 'danger' })) return false;
          const current = await api<OilJob>('/api/jobs/' + job.id);
          return dialog.isAlive() && current.id === job.id && current.createdAt === job.createdAt
            && current.market === job.market && jobActions(current).strategy;
        },
        beforeNewRequest: canReplay ? () => {
          if (!canReplay()) throw new Error('原生任务或处理依据已变化，请重新核对');
        } : undefined,
        replacePending: kind === 'stop' ? original => confirmPendingStop(dialog, original, async () => {
          const current = await api<OilJob>('/api/jobs/' + job.id);
          return current.id === job.id && jobActions(current).stop;
        }) : undefined,
      });
      if (!dialog.isAlive()) return;
      if (answer.state === 'recovered') {
        setMessage({ jobId: job.id, tone: 'ok', text: tradeAcceptanceText(answer.acceptance) });
        onChanged();
        return;
      }
      if (kind === 'adopt') setStrategyIds(currentIds => { const next = { ...currentIds }; delete next[job.id]; return next; });
      setMessage({ jobId: job.id, tone: 'ok', text: `任务 ${job.id.slice(0, 8)}：${kind === 'stop' ? '已请求停止' : kind === 'adopt' ? '已认领策略' : kind === 'notcreated' ? '已确认未创建' : kind === 'release' ? '已强制释放' : '已释放合约'}` });
      onChanged();
    } catch (error) {
      if (dialog.isAlive()) setMessage({ jobId: job.id, tone: 'err', text: `任务 ${job.id.slice(0, 8)}：${errorText(error)}` });
    } finally { busyRef.current = null; if (dialog.isAlive()) setBusy(null); }
  }

  const view = (entry: (typeof entries)[number]) => entry.group ? <FourLegGroup key={entry.group} jobs={entry.jobs} card={card} /> : card(entry.jobs[0]);
  const trackedNative = trackedJob?.market === 'native' ? nativeJobState(trackedJob) : null;
  const trackingText = (): string => {
    if (!trackedEntry || !trackedJob) return '';
    if (trackedNative && (trackedNative.empty || trackedNative.acknowledged || trackedJob.nativeOrderPending)) return trackedNative.status;
    if (!trackedEntry.group) return (isRebalance(trackedJob) ? REBALANCE_TRACKING : TRACKING_STATUS)[trackedJob.status] ?? label(JOB_STATUS, trackedJob.status);
    const overall = groupStatus(trackedEntry.jobs);
    return overall.status === 'running' ? '执行中：两个交易所各自先发首腿，首腿成交后本所对冲腿按市价跟上。'
      : overall.status === 'completed' ? '已完成，四腿成交见下表。' : '四腿不完整，原因见下方；已成交部分保留，请到交易所核对两所敞口。';
  };
  const trackingWarning = !!trackedEntry && (trackedEntry.group ? groupStatus(trackedEntry.jobs).status === 'incomplete' : trackedNative?.attention || trackedJob?.status === 'attention' && !trackedNative?.acknowledged || trackedJob?.status === 'failed' && !trackedNative?.empty);
  const card = (job: OilJob) => <JobCard key={job.id} job={job} busy={busy === job.id} strategyId={strategyIds[job.id] ?? ''} onStrategyId={value => setStrategyIds(currentIds => ({ ...currentIds, [job.id]: value }))} onAction={(target, kind) => void act(target, kind)} />;
  return <>
    {message ? <p className={`execution-message${message.tone === 'err' ? ' warning' : ''}`} id="oilJobMsg" role="status">{message.text}</p> : null}
    {trackedJob ? <section ref={trackingRef} className="execution-jobs execution-tracking" id="oilTracking" aria-label="成交进度与结果">
      <div className="oil-tracking-heading"><h3>成交进度与结果</h3><button type="button" className="button secondary" data-oil-untrack onClick={onUntrack}>收起</button></div>
      <p className={`execution-tracking-status${stale || trackingWarning ? ' warning' : ''}`} role="status">{stale ? '进度暂未更新，以下保留上次读取的结果；恢复后继续核对。' : trackingText()}</p>
      {view(trackedEntry!)}
    </section> : null}
    {active.length ? <section className="execution-jobs" id="oilActiveJobs" aria-labelledby="oil-active-title"><h3 id="oil-active-title">执行进度</h3>{active.map(view)}</section> : null}
    {past.length ? <details className="execution-history" id="oilHistory" open={pastOpen} onToggle={e => setPastOpen(e.currentTarget.open)}><summary>已结束的任务（最近 {past.length} 个）</summary>{pastOpen ? <div>{past.map(view)}</div> : null}</details> : null}
  </>;
});

/** Shared market view fields for dual-leg spread/premium/ratio trading pages. */
export interface DualLegMarketBase {
  now: number; readAt: number | null; readEveryMs: number; timeoutMs: number;
  books: OilBook[]; crossExchange: CrossRow[];
}
export interface MarketCellHelpers {
  book: (venue: string, symbol: string) => OilBook | undefined;
  quote: (row: OilBook | undefined) => ReactNode;
  cell: (heading: string, value: string | null, at: number | null) => ReactNode;
}

/** Live spread / premium / ratio market panel with staleness checks and optional cross-exchange table. */
export function DualLegMarketPanel<M extends DualLegMarketBase>({
  live, idPrefix, title, subtitle, sameTableId, sameCaption, sameHead, renderSameRows, crossSuffix, symbolName,
}: {
  live: LiveResource<M>; idPrefix: string; title: string; subtitle: string;
  sameTableId: string; sameCaption: string; sameHead: ReactNode;
  renderSameRows: (market: M, helpers: MarketCellHelpers) => ReactNode;
  crossSuffix: string; symbolName: (symbol: string) => string;
}) {
  const market = live.data;
  const { stale, text } = staleness(live, MARKET_MS);
  const failed = !market && (live.status === 'error' || live.status === 'offline');
  const limit = market ? 2 * market.readEveryMs + market.timeoutMs : 0;
  const old = (at: number | null): boolean => !market || at === null || market.now - at > limit;
  const book = (venue: string, symbol: string): OilBook | undefined => market?.books.find(row => row.venue === venue && row.symbol === symbol);
  const quote = (row: OilBook | undefined): ReactNode => {
    if (!row) return '—';
    const broken = row.failedAt !== null && (row.receivedAt === null || row.failedAt > row.receivedAt);
    if (broken && row.bid === null) return <span className="spread-error">读取失败：{row.error ?? '未知原因'}</span>;
    const late = broken || old(row.receivedAt);
    return <span className={late ? 'spread-stale' : undefined} title={bookTitle(clock(row.receivedAt), row.source, late)}>{row.bid ?? '—'} / {row.ask ?? '—'}{late ? <small>{broken ? `读取失败：${row.error ?? '未知原因'}` : `已过期 · ${clock(row.receivedAt)}`}</small> : null}</span>;
  };
  const cell = (heading: string, value: string | null, at: number | null): ReactNode =>
    <td data-label={heading} className={value !== null && old(at) ? 'spread-stale' : undefined}>{value ?? '—'}{value !== null && old(at) ? <small>过期</small> : null}</td>;
  const pairs = market ? crossPairs(market.crossExchange) : [];
  return <section className="trading-panel spread-panel" id={`${idPrefix}Market`} aria-labelledby={`${idPrefix}-market-title`}>
    <header className="trading-panel-heading"><div><h2 id={`${idPrefix}-market-title`}>{title}</h2><p>{subtitle}</p></div>
      <button className="button secondary" type="button" onClick={() => void live.refresh()}><RefreshCw size={15} aria-hidden="true" />刷新行情</button></header>
    <SyncLine stale={stale || failed} text={failed ? `行情读取失败：${live.error?.message ?? '网络离线'}` : text} every={`每 ${Math.round((market?.readEveryMs ?? MARKET_MS) / 1000)} 秒`} at={market?.readAt ?? null} />
    {market ? <>
      <div className="spread-markets oil-spread-markets"><div className="execution-table-wrap"><table className="execution-progress-table spread-table" id={sameTableId}>
        <caption>{sameCaption}</caption>
        <thead>{sameHead}</thead>
        <tbody>{renderSameRows(market, { book, quote, cell })}</tbody>
      </table></div></div>
      {pairs.length ? <details className="spread-cross"><summary>跨所价差 · {pairs.map(pair => `${venueName(pair.first)} 与 ${venueName(pair.second)}`).join('、')} {crossSuffix}</summary>
        {pairs.map(pair => {
          const [a, b] = [venueName(pair.first), venueName(pair.second)];
          return <div key={`${pair.first}:${pair.second}`} className="spread-markets oil-spread-markets"><div className="execution-table-wrap"><table className="execution-progress-table spread-table" id={`${idPrefix}Cross-${pair.first}-${pair.second}`}>
            <thead><tr><th scope="col">合约</th><th scope="col">{a} 买一 / 卖一</th><th scope="col">{b} 买一 / 卖一</th><th scope="col">{a} 买一 − {b} 卖一</th><th scope="col">{b} 买一 − {a} 卖一</th></tr></thead>
            <tbody>{pair.rows.map(row => <tr key={row.symbol}>
              <th scope="row">{symbolName(row.symbol)}</th>
              <td data-label={`${a} 买一 / 卖一`}>{quote(book(pair.first, row.symbol))}</td><td data-label={`${b} 买一 / 卖一`}>{quote(book(pair.second, row.symbol))}</td>
              {cell(`${a} 买一 − ${b} 卖一`, row.firstOverSecond, row.receivedAt)}{cell(`${b} 买一 − ${a} 卖一`, row.secondOverFirst, row.receivedAt)}
            </tr>)}</tbody>
          </table></div></div>;
        })}
      </details> : null}
    </> : failed ? null : <p className="trading-footnote">正在读取盘口…</p>}
  </section>;
}

/** Shared preview data fields rendered by TwoLegPreviewCard. */
export interface TwoLegPreviewData {
  id: string; expiresAt: number; notional: string; batches?: string[]; notes: string[];
  intent: FourLegIntentView; legs: OilPreviewLeg[];
}

/** Two-leg order confirmation preview card shared across dual-leg trading pages. */
export function TwoLegPreviewCard({
  preview, title, size, legName, quantityNote, batchSuffix = '', help, idPrefix, busy, unknown, onConfirm, onEdit,
}: {
  preview: TwoLegPreviewData; title: string; size: readonly [string, string]; legName: (symbol: string) => string;
  quantityNote: (leg: OilPreviewLeg) => string; batchSuffix?: string; help: string; idPrefix: string;
  busy: boolean; unknown: boolean; onConfirm: () => void; onEdit: () => void;
}) {
  return <PreviewCardShell
    idPrefix={idPrefix} title={title} expiresAt={preview.expiresAt} intent={preview.intent} legs={preview.legs}
    size={size} notional={preview.notional} showCustomChaseLimit
    batchDetail={preview.batches?.length ? <>{preview.batches.length} 批 · 间隔 {Math.round((preview.intent.batches?.intervalMs ?? 0) / 1000)} 秒<small>首腿每批 {preview.batches.join(' / ')}{batchSuffix}</small></> : null}
    legName={legName} quantityNote={quantityNote} help={help} notes={preview.notes}
    busy={busy} unknown={unknown} onConfirm={onConfirm} onEdit={onEdit}
  />;
}

/** Shared action + venue + optional hedge venue row with page-specific symbol controls and swap note. */
export function DualLegVenueRow({
  idPrefix, form, venues, four, same, crossed, swapNote, onUpdate, setPair, extraNote, children,
}: {
  idPrefix: string; form: Pick<DualLegFormBase, 'action' | 'venue' | 'hedgeVenue'>; venues: readonly OilVenue[];
  four: boolean; same: boolean; crossed: boolean; swapNote: string | null;
  onUpdate: (patch: Partial<Pick<DualLegFormBase, 'action' | 'venue' | 'hedgeVenue'>>) => void;
  setPair?: (pair: string) => void; extraNote?: ReactNode; children: ReactNode;
}) {
  return <>
    <div className="execution-row">
      <Choice label="交易动作" id={`${idPrefix}Action`} value={form.action} options={[['open', '开仓'], ['close', '平仓']]} onChange={action => onUpdate({ action })} />
      {four && setPair ? <Choice label="跨所组合" id={`${idPrefix}VenuePair`} value={`${form.venue},${form.hedgeVenue}`} options={venuePairs(venues)} onChange={setPair} />
        : <Choice label={same ? '交易所' : '首腿交易所'} id={`${idPrefix}Venue`} value={form.venue} options={venues.map(venue => [venue, VENUE_LABEL[venue]] as const)} onChange={venue => onUpdate({ venue })} />}
      {crossed && venues.length > 2
        ? <Choice label="对冲腿交易所" id={`${idPrefix}HedgeVenue`} value={form.hedgeVenue} options={venues.filter(venue => venue !== form.venue).map(venue => [venue, VENUE_LABEL[venue]] as const)} onChange={hedgeVenue => onUpdate({ hedgeVenue })} /> : null}
      {children}
    </div>
    {extraNote}
    {swapNote && crossed ? <p className="trading-footnote" id={`${idPrefix}HedgeSwap`} role="status">{swapNote}</p> : null}
  </>;
}

/** Shared two-leg per-leg inputs: optional contract quantities, lead/hedge order types and chase bounds. */
export function TwoLegInputs({
  legs, defaultSymbol, form, onUpdate, legName, idPrefix, hedgeAmountText, quantity,
}: {
  legs: readonly { venue: OilVenue; symbol?: string; side: string }[]; defaultSymbol: string;
  form: Pick<DualLegFormBase, 'action' | 'venue' | 'leadOrderType' | 'hedgeOrderType' | 'hedgeChaseSeconds' | 'chaseLimit'>;
  onUpdate: (patch: Partial<Pick<DualLegFormBase, 'leadOrderType' | 'hedgeOrderType' | 'hedgeChaseSeconds' | 'chaseLimit'>>) => void;
  legName: (symbol: string) => string; idPrefix: string; hedgeAmountText: string;
  quantity?: { lead: string; hedge: string; onLead: (value: string) => void; onHedge: (value: string) => void };
}) {
  const perLeg = needsPerLegInputs({
    hasQuantity: Boolean(quantity),
    leadOrderType: form.leadOrderType,
    hedgeOrderType: form.hedgeOrderType,
  });
  return <div className={`execution-leg-inputs${perLeg ? ' per-leg' : ''}`}>{legs.map((leg, index) => {
    const symbol = leg.symbol ?? defaultSymbol;
    return <section key={index} className="execution-leg-input" aria-label={`${index === 0 ? '首腿' : '对冲腿'} ${VENUE_LABEL[leg.venue]} ${legName(symbol)} 交易参数`}>
      <header><strong>{VENUE_LABEL[leg.venue]} {legName(symbol)}</strong><span className={`execution-side ${leg.side}`}>{operation(form.action, leg.side)}</span><small className="oil-leg-role">{index === 0 ? '首腿' : '对冲腿'}</small></header>
      {quantity ? <label className="execution-amount">合约数量<input id={index === 0 ? `${idPrefix}LeadQuantity` : `${idPrefix}HedgeQuantity`} type="text" inputMode="decimal" autoComplete="off" maxLength={24} value={index === 0 ? quantity.lead : quantity.hedge} placeholder={symbol} onChange={event => (index === 0 ? quantity.onLead : quantity.onHedge)(event.target.value)} /></label> : null}
      {index === 0 ? <Choice label="下单方式" id={`${idPrefix}LeadType`} value={form.leadOrderType} options={LEAD_TYPES[form.venue]} onChange={leadOrderType => onUpdate({ leadOrderType })} /> : null}
      {index === 1 ? <Choice label="下单方式" id={`${idPrefix}HedgeType`} value={form.hedgeOrderType} options={HEDGE_TYPES[leg.venue]} onChange={hedgeOrderType => onUpdate({ hedgeOrderType })} /> : null}
      {index === 1 && form.hedgeOrderType === 'local-chase' ? <label className="execution-amount">对冲追价时限 · 秒<input id={`${idPrefix}HedgeChaseSeconds`} type="text" inputMode="numeric" autoComplete="off" maxLength={3} value={form.hedgeChaseSeconds} onChange={event => onUpdate({ hedgeChaseSeconds: event.target.value })} /></label> : null}
      {index === 0 && form.leadOrderType === 'local-chase' ? <label className="execution-amount">追价界限 · USDT（选填）<input id={`${idPrefix}ChaseLimit`} type="text" inputMode="decimal" autoComplete="off" maxLength={24} value={form.chaseLimit} placeholder="留空用价格保护界限" onChange={event => onUpdate({ chaseLimit: event.target.value })} /></label> : null}
      <p className="execution-help execution-market-note">{index === 1 ? hedgeNote(form.hedgeOrderType, form.hedgeChaseSeconds, buys(form.action, leg.side), hedgeAmountText)
        : form.leadOrderType === 'chase' ? 'Bybit 原生追价策略，按本方一档追价，直到成交或达到最长执行时间。'
        : form.leadOrderType === 'local-chase' ? `只挂单挂在${buys(form.action, leg.side) ? '买一' : '卖一'}，盘口变化后撤单重挂，${buys(form.action, leg.side) ? '最高' : '最低'}追到界限；不吃单，到最长执行时间未成交的部分撤销。`
        : '市价：按对手盘吃单成交，受价格保护界限约束。'}</p>
    </section>;
  })}</div>;
}

/** Shared collapsible execution settings (timeout, slippage protection, batch count and interval). */
export function ExecutionAdvanced({
  idPrefix, open, onToggle, form, onUpdate, help,
}: {
  idPrefix: string; open: boolean; onToggle: (open: boolean) => void;
  form: Pick<DualLegFormBase, 'preset' | 'leadOrderType' | 'peerLeadOrderType' | 'timeoutSeconds' | 'slippageBps' | 'batchCount' | 'batchIntervalSeconds'>;
  onUpdate: (patch: Partial<Pick<DualLegFormBase, 'timeoutSeconds' | 'slippageBps' | 'batchCount' | 'batchIntervalSeconds'>>) => void;
  help: string;
}) {
  return <details className="execution-advanced" open={open} onToggle={event => onToggle(event.currentTarget.open)}>
    <summary><span><strong>执行参数</strong><small>最长 {form.timeoutSeconds || '?'} 秒 · 价格保护 {form.slippageBps ? `${form.slippageBps} 基点` : '默认'}{Number(form.batchCount) > 1 ? ` · 分 ${form.batchCount} 批` : ''}</small></span><ChevronDown size={16} aria-hidden="true" /></summary>
    <div className="execution-settings">
      <label>最长执行 · 秒<input id={`${idPrefix}Timeout`} type="text" inputMode="numeric" autoComplete="off" maxLength={4} value={form.timeoutSeconds} onChange={event => onUpdate({ timeoutSeconds: event.target.value })} /></label>
      <label>价格保护 · 基点（选填）<input id={`${idPrefix}Slippage`} type="text" inputMode="numeric" autoComplete="off" maxLength={4} value={form.slippageBps} placeholder="留空用默认值" onChange={event => onUpdate({ slippageBps: event.target.value })} /></label>
      {!chased(form) ? <>
        <label>分批 · 批数<input id={`${idPrefix}BatchCount`} type="text" inputMode="numeric" autoComplete="off" maxLength={2} value={form.batchCount} onChange={event => onUpdate({ batchCount: event.target.value })} /></label>
        <label>批次间隔 · 秒<input id={`${idPrefix}BatchInterval`} type="text" inputMode="numeric" autoComplete="off" maxLength={3} value={form.batchIntervalSeconds} disabled={Number(form.batchCount) <= 1} onChange={event => onUpdate({ batchIntervalSeconds: event.target.value })} /></label>
      </> : null}
    </div>
    <p className="execution-help">{help}</p>
  </details>;
}

/** Shared preset button bar for same-exchange, optional four-leg, and cross-exchange modes. */
export function DualLegPresets({
  idPrefix, preset, venues, fourVenues = venues, sameLabel, sameSub, fourSub, crossLabel, crossDetail, onChange,
}: {
  idPrefix: string; preset: FormPreset; venues: readonly OilVenue[]; fourVenues?: readonly OilVenue[];
  sameLabel: string; sameSub: string; fourSub?: string; crossLabel: string; crossDetail: string;
  onChange: (next: FormPreset) => void;
}) {
  const cross = venues.length >= 2;
  const four = fourVenues.length >= 2 && venues.length >= 1;
  const pairLabel = (list: readonly OilVenue[], sep: string): string =>
    list.length >= 2 ? `${list.length === 2 ? `${VENUE_LABEL[list[0]!]} ${sep} ${VENUE_LABEL[list[1]!]}` : '任选两所'}` : '';
  const dataAttr = (key: FormPreset): Record<string, string> => ({ [`data-${idPrefix}-preset`]: key });
  return <div className="execution-presets oil-presets" role="group" aria-label="交易预设">
    <button type="button" aria-pressed={preset === 'same-exchange'} {...dataAttr('same-exchange')} onClick={() => { if (preset !== 'same-exchange') onChange('same-exchange'); }}>{sameLabel}<small>{sameSub}</small></button>
    {fourSub ? <button type="button" aria-pressed={preset === 'four-leg'} {...dataAttr('four-leg')} disabled={!four} onClick={() => { if (preset !== 'four-leg') onChange('four-leg'); }}>四腿组合<small>{four ? `${pairLabel(fourVenues, '与')} · ${fourSub}` : '需配置两个交易所的执行账户'}</small></button> : null}
    <button type="button" aria-pressed={preset === 'cross-exchange'} {...dataAttr('cross-exchange')} disabled={!cross} onClick={() => { if (preset !== 'cross-exchange') onChange('cross-exchange'); }}>{crossLabel}<small>{cross ? `${pairLabel(venues, '对')} · ${crossDetail}` : '需配置两个交易所的执行账户'}</small></button>
  </div>;
}

/** Shared direction buttons with leg chips for two-leg and four-leg dual-leg forms. */
export function DualLegDirectionChoice({
  idPrefix, action, sides, four, same, venue, hedgeVenue, spreadWord, primarySymbol, defaultSymbol,
  legName, selected, onSelect, legsFor,
}: {
  idPrefix: string; action: 'open' | 'close'; sides: readonly OilSide[]; four: boolean; same: boolean;
  venue: OilVenue; hedgeVenue: OilVenue; spreadWord: string; primarySymbol: string; defaultSymbol: string;
  legName: (symbol: string) => string; selected: OilSide | ''; onSelect: (side: OilSide) => void;
  legsFor: (side: OilSide) => readonly { venue: OilVenue; symbol?: string; side: OilSide }[];
}) {
  const heading = action === 'open' ? '开仓方向' : '待平仓方向';
  const sortPair = <T extends { symbol?: string }>(pair: readonly T[]): T[] =>
    [...pair].sort((a, b) => Number(b.symbol === primarySymbol) - Number(a.symbol === primarySymbol));
  return <div className="execution-choice execution-direction"><span aria-hidden="true">{heading}</span>
    <div className="execution-direction-options" role="group" aria-label={heading}>
      {sides.map(side => {
        const pressed = selected === side, shown = legsFor(side);
        const ordered = four ? [shown.slice(0, 2), shown.slice(2)].flatMap(sortPair) : same ? sortPair(shown) : shown;
        return <button key={side} type="button" aria-pressed={pressed} {...{ [`data-${idPrefix}-direction`]: side }} onClick={() => { if (!pressed) onSelect(side); }}>
          {four ? <span className="oil-direction-name">{VENUE_LABEL[venue]} {side === 'long' ? '做多' : '做空'}{spreadWord} · {VENUE_LABEL[hedgeVenue]} {side === 'long' ? '做空' : '做多'}{spreadWord}</span>
            : same ? <span className="oil-direction-name">{side === 'long' ? `做多${spreadWord}` : `做空${spreadWord}`}</span> : null}
          {ordered.map(leg => <span key={`${leg.venue}:${leg.symbol ?? defaultSymbol}`} className={`execution-leg-chip ${leg.side}`}>{VENUE_LABEL[leg.venue]} {legName(leg.symbol ?? defaultSymbol)} <b>{leg.side === 'long' ? '多' : '空'}</b></span>)}
        </button>;
      })}
    </div></div>;
}

/** Shared notional/quantity sizing row for notional-sized dual-leg pages (hynix and gold-oil). */
export function NotionalSizingRow({
  idPrefix, action, four, sizing, notional, onSizing, onNotional, onFillHeld, notionalHelp, quantityHelp,
}: {
  idPrefix: string; action: 'open' | 'close'; four: boolean; sizing: 'notional' | 'quantity'; notional: string;
  onSizing: (next: 'notional' | 'quantity') => void; onNotional: (value: string) => void;
  onFillHeld: () => void; notionalHelp: string; quantityHelp: string;
}) {
  return <div className="execution-row execution-sizing">
    {action === 'close' && !four ? <Choice label="数量方式" id={`${idPrefix}Sizing`} value={sizing} options={[['notional', '等金额'], ['quantity', '按数量']]} onChange={onSizing} /> : null}
    {sizing === 'notional'
      ? <label className="execution-amount">每腿名义金额<span className="execution-input-unit"><input id={`${idPrefix}Notional`} type="text" inputMode="decimal" autoComplete="off" maxLength={24} value={notional} placeholder="例如 1000" onChange={event => onNotional(event.target.value)} /><span aria-hidden="true">USDT</span></span></label>
      : action === 'close' ? <button type="button" className="button secondary" id={`${idPrefix}FillHeld`} onClick={onFillHeld}>按当前持仓填入</button> : null}
    <p className="execution-help">{sizing === 'notional' ? notionalHelp : quantityHelp}</p>
  </div>;
}

/** Execution limits shared by oil, Hynix and gold-oil. */
export const BATCH_HELP = '每批对冲后等待指定间隔。总间隔须短于执行时限。超时停发并撤余单，保留成交。按预览盘口算保护价，首腿不越界。市价对冲仅在发首腿前核价。本地对冲追价不越界，追价超时后市价补齐。';
export const PROPORTIONAL_ADVANCED_HELP = '首腿按步长均分，对冲腿按比例跟进。任一批任一腿低于最小数量或金额，预览即拒绝。' + BATCH_HELP;
export const PROPORTIONAL_PREVIEW_HELP = '首腿市价按保护价发 IOC，追价买不高于上限、卖不低于下限。对冲腿按首腿成交比例用市价或本地追价，数量按步长向下取整。';

/** Common fields required by useDualLegOrder. */
export interface DualLegFormBase {
  preset: FormPreset; venue: OilVenue; hedgeVenue: OilVenue; action: 'open' | 'close';
  leadOrderType: OilLeadType; peerLeadOrderType: OilLeadType; chaseLimit: string;
  hedgeOrderType: OilHedgeType; hedgeChaseSeconds: string;
  batchCount: string; batchIntervalSeconds: string; timeoutSeconds: string; slippageBps: string;
}

export type OrderMessage = { tone: 'ok' | 'err' | 'muted'; text: string } | null;
type DualLegPreviewState<P, I4> = [I4] extends [never] ? P : P | FourLegPreview<I4>;

/** Shared state machine for dual-leg (and optional four-leg) order forms: venue fallback, preview versioning, confirm and leave guards. */
export function useDualLegOrder<
  F extends DualLegFormBase,
  P extends TwoLegPreviewData,
  I4 extends FourLegIntentView = never,
>({
  accounts, defaultForm, fourLegVenues = OIL_TWO_LEG_VENUES, normalize, buildIntent, slot, twoLegLabel, twoLegConfirmText,
  fourLegLabel, fourLegConfirmText, onAccepted,
}: {
  accounts: readonly { venue: string }[];
  defaultForm: F;
  fourLegVenues?: readonly OilVenue[];
  normalize?: (current: F, patch: Partial<F>, next: F) => void;
  buildIntent: (form: F) => { intent: { preset: FormPreset } } | { error: string };
  slot: string; twoLegLabel: string; twoLegConfirmText: (preview: P) => string;
  fourLegLabel?: string; fourLegConfirmText?: (preview: FourLegPreview<I4>) => string;
  onAccepted: (job: OilJob) => void;
}) {
  const twoLegVenues = useMemo(() => OIL_TWO_LEG_VENUES.filter(venue => accounts.some(account => account.venue === venue)), [accounts]);
  const fourVenues = useMemo(() => fourLegVenues.filter(venue => accounts.some(account => account.venue === venue)), [accounts, fourLegVenues]);
  const [form, setForm] = useState<F>(() => ({
    ...defaultForm,
    venue: twoLegVenues[0] ?? 'binance',
    hedgeVenue: hedgeVenueFor(twoLegVenues, twoLegVenues[0] ?? 'binance', defaultForm.hedgeVenue) ?? defaultForm.hedgeVenue,
  }));
  const venues = form.preset === 'four-leg' ? fourVenues : twoLegVenues;
  const fourEnabled = fourVenues.length >= 2 && twoLegVenues.length >= 1;
  const cross = twoLegVenues.length >= 2;
  const allowPreset = form.preset === 'same-exchange' || (form.preset === 'four-leg' ? fourEnabled : cross);
  const [preview, setPreview] = useState<DualLegPreviewState<P, I4> | null>(null);
  const [message, setMessage] = useState<OrderMessage>(null);
  const [busy, setBusy] = useState(false);
  const [unanswered, setUnanswered] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [swapNote, setSwapNote] = useState<string | null>(null);
  const dialog = useDialogGuard();
  const reviewRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const flightRef = useRef<OrderPreviewController>({ busy: false, seq: 0 });
  const formVersion = useRef(0);
  const changed = (): void => { formVersion.current++; setPreview(null); };

  const update = (patch: Partial<F>): void => {
    if ('venue' in patch || 'hedgeVenue' in patch || 'preset' in patch) {
      setSwapNote(patch.venue !== undefined && form.preset === 'cross-exchange' && patch.venue === form.hedgeVenue && patch.venue !== form.venue
        ? `首腿与对冲腿交易所已对调：对冲腿已改为 ${VENUE_LABEL[form.venue]}` : null);
    }
    setForm(current => {
      const next = { ...current, ...patch };
      const targetVenues = next.preset === 'four-leg' ? fourVenues : twoLegVenues;
      if (targetVenues.length && !targetVenues.includes(next.venue)) next.venue = targetVenues[0]!;
      if (patch.venue !== undefined && patch.hedgeVenue === undefined && patch.venue === current.hedgeVenue) next.hedgeVenue = current.venue;
      const clampedHedge = hedgeVenueFor(targetVenues, next.venue, next.hedgeVenue);
      if (clampedHedge) next.hedgeVenue = clampedHedge;
      else if (next.hedgeVenue === 'variational' && targetVenues !== fourVenues) {
        next.hedgeVenue = targetVenues.includes(defaultForm.hedgeVenue) ? defaultForm.hedgeVenue : next.venue;
      }
      if (patch.preset === 'four-leg' && OIL_VENUES.indexOf(next.venue) > OIL_VENUES.indexOf(next.hedgeVenue)) [next.venue, next.hedgeVenue] = [next.hedgeVenue, next.venue];
      Object.assign(next, allowedOrderTypes(next));
      normalize?.(current, patch, next);
      if (chased(next)) { next.batchCount = '1'; next.batchIntervalSeconds = '0'; }
      return next;
    });
    changed();
  };
  const set = <K extends keyof F>(key: K, value: F[K]): void => {
    const patch: Partial<F> = {};
    patch[key] = value;
    update(patch);
  };
  const setPair = (pair: string): void => {
    const [venue, hedgeVenue] = pair.split(',') as [OilVenue, OilVenue];
    update({ venue, hedgeVenue } as Partial<F>);
  };

  useEffect(() => {
    if (!allowPreset) { update({ preset: 'same-exchange' } as Partial<F>); return; }
    if (venues.length && !venues.includes(form.venue)) { update({ venue: venues[0]! } as Partial<F>); return; }
    const hedge = hedgeVenueFor(venues, form.venue, form.hedgeVenue);
    if (hedge && hedge !== form.hedgeVenue) update({ hedgeVenue: hedge } as Partial<F>);
  }, [venues, allowPreset, form.venue, form.hedgeVenue, form.preset]);

  useEffect(() => { if (preview) reviewRef.current?.querySelector<HTMLElement>('.execution-review')?.focus(); }, [preview]);

  async function runPreview(): Promise<void> {
    if (flightRef.current.busy) return;
    const built = buildIntent(form);
    if ('error' in built) { setMessage({ tone: 'err', text: built.error }); setPreview(null); return; }
    const hasVar = built.intent.preset === 'four-leg' && (form.venue === 'variational' || form.hedgeVenue === 'variational');
    await executeOrderPreview<DualLegPreviewState<P, I4>>({
      controller: flightRef.current,
      dialog,
      getFormVersion: () => formVersion.current,
      setBusy,
      setPreview,
      setMessage,
      run: () => (built.intent.preset === 'four-leg'
        ? api<FourLegPreview<I4>>('/api/four-leg/preview', { body: built.intent, ...(hasVar ? { timeoutMs: 60_000 } : {}) })
        : api<P>('/api/preview', { body: built.intent })) as Promise<DualLegPreviewState<P, I4>>,
    });
  }

  const setConfirmBusy = (next: boolean): void => {
    if (next) flightRef.current.seq++;
    flightRef.current.busy = next;
    if (next || dialog.isAlive()) setBusy(next);
  };
  const previewIdOf = (): string | undefined => previewRef.current?.id;

  async function runConfirm(current: DualLegPreviewState<P, I4>): Promise<void> {
    if (isFourLegPreview<I4>(current) && fourLegConfirmText && fourLegLabel) {
      await executeOrderConfirm({
        previewId: current.id,
        confirmText: fourLegConfirmText(current),
        confirmTitle: '确认四腿实盘执行',
        dialog, slot, label: fourLegLabel, operation: 'confirm-four-leg', isBusy: () => flightRef.current.busy, setBusy: setConfirmBusy, currentPreviewId: previewIdOf,
        send: requestId => writeTradeRequest<FourLegConfirmResult>('/api/four-leg/confirm', { previewId: current.id, requestId, confirmLive: true }),
        formatAccepted: acceptedFourLegText,
        onAccepted: result => onAccepted(result.jobs[0]!),
        clearPreview: () => setPreview(null), setUnanswered, setMessage,
      });
      return;
    }
    const two = current as P;
    await executeOrderConfirm({
      previewId: two.id,
      confirmText: twoLegConfirmText(two),
      confirmTitle: '确认实盘执行',
      dialog, slot, label: twoLegLabel, operation: 'confirm', isBusy: () => flightRef.current.busy, setBusy: setConfirmBusy, currentPreviewId: previewIdOf,
      send: requestId => writeTradeRequest<OilConfirmResult>('/api/confirm', { previewId: two.id, requestId, confirmLive: true }),
      formatAccepted: result => acceptedJobText(result, label(JOB_STATUS, result?.job?.status ?? '')),
      onAccepted: result => onAccepted(result.job),
      clearPreview: () => setPreview(null), setUnanswered, setMessage,
    });
  }

  async function leave(): Promise<void> {
    await leaveOrderPreview({
      dialog, isBusy: () => flightRef.current.busy, currentPreviewId: previewIdOf, unansweredId: unanswered,
      onClear: () => { changed(); setMessage(null); setUnanswered(null); },
    });
  }

  return {
    venues, twoLegVenues, fourVenues, form, preview, message, setMessage, busy, unanswered, advanced, setAdvanced, swapNote, reviewRef,
    update, set, setPair, runPreview, runConfirm, leave,
    four: form.preset === 'four-leg', same: form.preset === 'same-exchange', crossed: form.preset === 'cross-exchange',
    action: form.action === 'open' ? '开仓' : '平仓',
  };
}

/** Shared outer shell for dual-leg order forms: empty account guard, preview area, form fieldset and submit footer. */
export function DualLegOrderFormShell({
  idPrefix, formLabel, emptyText, hasVenues, previewNode, hasPreview, busy, message, action, previewDisabled, reviewRef,
  onSubmit, onLeave, children,
}: {
  idPrefix: string; formLabel: string; emptyText: string; hasVenues: boolean; previewNode: ReactNode; hasPreview: boolean;
  busy: boolean; message: OrderMessage; action: string; previewDisabled?: boolean;
  reviewRef: React.RefObject<HTMLDivElement | null>; onSubmit: () => void; onLeave?: () => void; children: ReactNode;
}) {
  if (!hasVenues) return <p className="execution-message warning" role="status">{emptyText}</p>;
  const messageView = message ? <p id={`${idPrefix}OrderMsg`} className={message.tone === 'err' ? 'execution-warning' : message.tone === 'ok' ? 'oil-ok' : undefined} role="status">{message.text}</p> : null;
  return <>
    <div
      ref={reviewRef}
      onKeyDown={event => {
        if (event.key === 'Escape' && hasPreview && !busy && onLeave) {
          event.preventDefault();
          onLeave();
        }
      }}
    >{previewNode}</div>
    <form className="execution-builder" id={`${idPrefix}Order`} aria-label={formLabel} onSubmit={event => { event.preventDefault(); onSubmit(); }}>
      {hasPreview && messageView ? <div className="oil-review-message">{messageView}</div> : null}
      <fieldset disabled={busy || hasPreview}>
        <legend className="visually-hidden">选择组合并填写交易参数</legend>
        {children}
        <div className="execution-builder-footer">
          {hasPreview ? <p>正在确认上方预览；返回修改参数后可重新填写。</p> : messageView ?? <p>预览会重新读取盘口、交易规则与持仓，不会下单。</p>}
          <button className="button primary" type="submit" id={`${idPrefix}PreviewBtn`} disabled={previewDisabled}>{busy && !hasPreview ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <ArrowRightLeft size={16} aria-hidden="true" />}预览{action}组合</button>
        </div>
      </fieldset>
    </form>
  </>;
}

/** Compact top summary strip for dual-leg trading desks: accounts, available margin/equity, uPnL, funding and open orders. */
export const DualLegAccountStrip = memo(function DualLegAccountStrip({
  idPrefix, state, pnl,
}: {
  idPrefix: string;
  state: Pick<OilState, 'accounts' | 'positions'>;
  pnl?: DualLegPnlSummary | null;
}) {
  const summary = useMemo(
    () => summarizeDualLegAccountStrip({
      accounts: state.accounts,
      positionAccounts: state.positions.accounts,
      pnl,
      accountModeLabels: ACCOUNT_MODE,
    }),
    [state.accounts, state.positions.accounts, pnl],
  );
  const toneClass = (tone: 'positive' | 'negative' | null): string | undefined =>
    tone === 'positive' ? 'trading-positive' : tone === 'negative' ? 'trading-negative' : undefined;
  return <section className="trading-account-strip" id={`${idPrefix}AccountStrip`} aria-label="账户与盈亏摘要">
    <div className="trading-account-cell"><span>执行账户</span><strong className="sans">{summary.accountsText}</strong></div>
    <div className="trading-account-cell"><span>可用保证金 / 权益</span><strong>{summary.marginEquityText}</strong></div>
    <div className="trading-account-cell"><span>持仓浮盈亏</span><strong className={toneClass(summary.unrealizedPnl.tone)}>{summary.unrealizedPnl.text}</strong></div>
    <div className="trading-account-cell"><span>资金费</span><strong className={toneClass(summary.fundingPnl.tone)}>{summary.fundingPnl.text}</strong></div>
    <div className="trading-account-cell"><span>当前挂单</span><strong>{summary.openOrdersText}</strong></div>
  </section>;
});

/** Shared top-level dual-leg trading page shell: state/market polling, 404 empty view, positions, jobs and execution panel. */
export function DualLegTradingPage<S extends OilState, M>({
  onExpired, statePath, marketPath, idPrefix, pageClassName, pageTitle, pageSubtitle,
  emptyTitle, emptyDetail, errorTitle, executionTitle, executionSubtitle, positionsKind,
  renderAccountSummary, renderMarket, renderBetween, renderOrderForm, renderAfter,
}: {
  onExpired: () => void; statePath: string; marketPath: string; idPrefix: string; pageClassName: string;
  pageTitle: string; pageSubtitle: string; emptyTitle: string; emptyDetail: string; errorTitle: string;
  executionTitle: string; executionSubtitle: string; positionsKind: PositionsKind;
  renderAccountSummary?: (state: S) => ReactNode;
  renderMarket: (market: LiveResource<M>) => ReactNode;
  renderBetween?: (state: S, stale: boolean, receivedAt: number | null, refresh: () => void, accepted: (job: OilJob) => void) => ReactNode;
  renderOrderForm: (state: S, accepted: (job: OilJob) => void) => ReactNode;
  renderAfter?: (state: S) => ReactNode;
}) {
  const [tracked, setTracked] = useState<string | null>(null);
  const [active, setActive] = useState(false);
  const state = useLiveResource<S>(statePath, { intervalMs: active ? ACTIVE_MS : IDLE_MS, timeoutMs: OIL_READ_TIMEOUT_MS, onExpired });
  const market = useLiveResource<M>(marketPath, { intervalMs: MARKET_MS, timeoutMs: OIL_READ_TIMEOUT_MS, onExpired });
  const jobs = state.data?.jobs;
  useEffect(() => { setActive(!!jobs?.some(job => ACTIVE_STATUSES.includes(job.status))); }, [jobs]);
  const refreshMs = active ? ACTIVE_MS : IDLE_MS;
  const { stale, text } = staleness(state, refreshMs);
  const refreshState = state.refresh;
  const refresh = useCallback(() => { void refreshState(); }, [refreshState]);
  const untrack = useCallback(() => setTracked(null), []);
  const accepted = useCallback((job: OilJob): void => { setTracked(job.id); setActive(true); void refreshState(); }, [refreshState]);
  if (state.error && statusOf(state.error) === 404) return <StatePanel kind="empty" title={emptyTitle} detail={emptyDetail} />;
  return <div className={pageClassName}>
    <header className="wb-heading"><div><h1>{pageTitle}</h1><p>{pageSubtitle}</p></div></header>
    {state.data ? (renderAccountSummary ? renderAccountSummary(state.data) : <DualLegAccountStrip idPrefix={idPrefix} state={state.data} />) : null}
    <div className="trading-trade-top">
      {renderMarket(market)}
      {state.data ? <PositionsPanel state={state.data} stale={stale} kind={positionsKind} /> : null}
    </div>
    {state.data && renderBetween ? renderBetween(state.data, stale, state.receivedAt, refresh, accepted) : null}
    {!state.data ? (state.status === 'error' || state.status === 'offline'
      ? <StatePanel kind="error" title={errorTitle} detail={state.error?.message ?? '网络离线'} />
      : <StatePanel kind="loading" title="加载中…" />)
      : <section className="trading-panel execution-panel" aria-labelledby={`${idPrefix}-execution-title`}>
        <header className="trading-panel-heading"><div><h2 id={`${idPrefix}-execution-title`}>{executionTitle}</h2><p>{executionSubtitle}</p></div>
          <button className="button secondary" type="button" onClick={refresh}><RefreshCw size={15} aria-hidden="true" />刷新执行状态</button></header>
        <SyncLine stale={stale} text={text} every={`每 ${refreshMs / 1000} 秒`} at={state.receivedAt} />
        <JobsSection jobs={state.data.jobs} stale={stale} tracked={tracked} onUntrack={untrack} onChanged={refresh} />
        {renderOrderForm(state.data, accepted)}
      </section>}
    {state.data && renderAfter ? renderAfter(state.data) : null}
  </div>;
}
