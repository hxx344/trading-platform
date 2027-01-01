// MEV 套利页（#/mev，docs/mev.md 第 5 节、docs/frontend.md《MEV 套利页》）。
// 以太坊主网同链 DEX 原子套利（V2）：支持本机托管与远端节点 Worker 双平面模式（主平台零私钥观察与调度），
// 展示 PBS 多 Builder 健康度、block.coinbase 贿赂、二期 MEV-Share/Mempool 反跑与长尾发现。
import '../varlighter/varlighter.css';
import './mev.css';
import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Play, Plus, Save, Square, Trash2 } from 'lucide-react';
import { api } from '../api.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';
import { tradeRequestWritePath } from '../../../src/trade-request.ts';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from '../domain-trade-requests.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { Badge, Metric, useWrite } from '../varlighter/parts.tsx';
import type { EthSubmitMode } from '../../../src/eth/builder-client.ts';
import type { MevSetupView, MevStateView, MevWorkerView } from '../../../src/mev/views.ts';
import { MevDeployGuide } from './MevDeployGuide.tsx';
import { SetupPanel, WalletCard } from './MevSetup.tsx';
import {
  BOOLEAN_SETTING_FIELDS, DEFAULT_ETH_BUILDERS, MEV_BASE, MEV_TABS, OPTIONAL_ETH_BUILDERS, OUTCOME_LABELS,
  SETTING_FIELDS, SETTING_GROUPS, SOURCE_KIND_LABELS, SUBMIT_MODE_LABELS, TX_STATUS_LABELS, WORKER_STATUS_LABELS,
  WORKER_TRANSPORT_LABELS, age, bps, compactUsd, commitSettingsSave, editSettingsSync, eth, explorerAddress,
  explorerTx, feePercent, hasBuilderEndpoint, initSettingsSync, mevHref, mevSettingsSaveBlocker,
  mevStartActionBlocker, mevStopActionBlocker, mevTokenAddBlocker, mevWriteBlocker, outcomeTone,
  receiveServerSettings, revertSettingsSync, settingsChanged, settingsRequest, shortAddress, startBlocker,
  startConfirmText, startSnapshotUnchanged, summarizeTodayProfits, toggleBuilderEndpoint, tokenAmount, txTone, usd,
  MEV_REFRESH_FAILED_BLOCKER, type MevTab, type SettingsSyncState,
} from './mev-form.ts';

const STATE_PATH = `${MEV_BASE}/state`;
type Write = ReturnType<typeof useWrite>;
type Changed = () => Promise<void>;

/** 引擎没在运行（还没启用、部署中、远端未连通、启动失败）时只有 setup。 */
type PageState = { setup: MevSetupView; engine: MevStateView | null };
function parseState(raw: unknown): PageState {
  const value = raw as (Partial<MevStateView> & { setup?: MevSetupView }) | null;
  if (!value || typeof value !== 'object' || !value.setup || typeof value.setup.stage !== 'string') throw new Error('应答格式不对');
  if (value.settings === undefined) return { setup: value.setup, engine: null };
  if (!value.today || !Array.isArray(value.transactions)) throw new Error('应答格式不对');
  return { setup: value.setup, engine: value as MevStateView };
}
const stamp = (at: number) => new Date(at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const External = ({ href, children }: { href: string; children: string }) => <a className="mev-mono" href={href} target="_blank" rel="noreferrer noopener">{children}</a>;

const workerChipTone = (worker: MevWorkerView): 'ok' | 'warn' | 'bad' =>
  worker.status === 'online' && !worker.stale ? 'ok' : worker.status === 'degraded' ? 'warn' : 'bad';

export function MevPage({ tab, onExpired }: { tab: MevTab; onExpired: () => void }) {
  const live = useLiveResource<PageState>(STATE_PATH, { intervalMs: 3_000, timeoutMs: 10_000, parse: parseState, onExpired });
  const { data: page, error, status, receivedAt } = live, data = page?.engine ?? null;
  const refreshFailed = Boolean(error) || status === 'offline';
  const write = useWrite();
  return <div className="vl-page" data-mev>
    <header className="wb-heading"><div><h1>MEV 套利</h1>
      <p>以太坊主网同链 DEX 原子套利：覆盖 Uniswap v2/v3/v4、SushiSwap、PancakeSwap、Curve 与 Balancer v2，经多 Builder PBS 私有发单，不盈利整笔回滚。支持远端以太坊节点独立运行 Worker，本机仅做观察与策略调度。</p></div>
      {data ? <Chips view={data} /> : null}</header>
    {data ? <nav className="vl-tabs" aria-label="MEV 套利页签">
      {MEV_TABS.map(item => <a key={item.id} href={mevHref(item.id)} aria-current={tab === item.id ? 'page' : undefined}>{item.label}</a>)}
    </nav> : null}
    {refreshFailed && page ? <p className="vl-note err" role="status">{error ? `刷新失败：${error.message}` : '网络已离线'}（数据停留在 {receivedAt ? new Date(receivedAt).toLocaleTimeString() : '—'}）</p> : null}
    <DomainTradeRecovery domain="mev" onAcknowledged={() => { write.clear(); void live.refresh(); }} />
    {write.message ? <Callout tone={write.message.tone} action={{ label: '知道了', onClick: write.clear }}>{write.message.text}</Callout> : null}
    {!page
      ? status === 'error' || status === 'offline' ? <StatePanel kind="error" title="读取 MEV 套利模块失败" detail={error?.message ?? '网络离线'} /> : <StatePanel kind="loading" title="加载中…" />
      : !data ? <SetupPanel setup={page.setup} write={write} refreshFailed={refreshFailed} onChanged={live.refresh} />
      : tab === 'overview' ? <Overview view={data} write={write} refreshFailed={refreshFailed} onChanged={live.refresh} />
        : tab === 'opportunities' ? <Opportunities view={data} />
          : tab === 'transactions' ? <Transactions view={data} refreshFailed={refreshFailed} />
            : tab === 'pools' ? <Pools view={data} write={write} refreshFailed={refreshFailed} onChanged={live.refresh} />
              : tab === 'deploy' ? <MevDeployGuide setup={page.setup} worker={data.worker} variant="page" mode={data.worker.mode} />
                : <><SettingsTab view={data} write={write} refreshFailed={refreshFailed} onChanged={live.refresh} /><WalletCard setup={page.setup} live={data.mode === 'live'} write={write} refreshFailed={refreshFailed} onChanged={live.refresh} /></>}
  </div>;
}

function Chips({ view }: { view: MevStateView }) {
  const node = view.rpcError ? 'bad' : view.lagging || !view.head ? 'warn' : 'ok';
  const w = view.worker;
  const workerLabel = w.mode === 'remote'
    ? `远端 ${w.workerId ?? w.urlHost ?? '节点'} · ${WORKER_STATUS_LABELS[w.status]}`
    : `本机 · ${WORKER_TRANSPORT_LABELS[w.transport]}`;
  return <div className="vl-sources" aria-label="运行状态">
    <span className={`vl-chip ${view.mode === 'live' ? 'ok' : ''}`}><i />{view.mode === 'live' ? '实盘中' : '观察模式'}</span>
    <span className={`vl-chip ${workerChipTone(w)}`} title={w.error ?? undefined}><i />{workerLabel}</span>
    <span className={`vl-chip ${node}`} title={view.rpcError ?? undefined}><i />{view.head ? `区块 ${view.head.number} · ${view.head.ageSec} 秒前` : '节点未连接'}</span>
    <span className={`vl-chip ${view.verification.ok ? 'ok' : 'bad'}`} title={view.verification.reason ?? undefined}><i />{view.verification.ok ? '合约已核对' : '合约未通过核对'}</span>
  </div>;
}

function Overview({ view, write, refreshFailed, onChanged }: { view: MevStateView; write: Write; refreshFailed: boolean; onChanged: Changed }) {
  const dialog = useDialogGuard();
  const viewRef = useRef(view);
  viewRef.current = view;
  const refreshFailedRef = useRef(refreshFailed);
  refreshFailedRef.current = refreshFailed;
  const live = view.mode === 'live', blocker = refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : startBlocker(view), today = view.today, w = view.worker;
  const startReason = mevStartActionBlocker(view, refreshFailed, write.busy);
  const stopReason = mevStopActionBlocker(w, write.busy);
  const open = view.transactions.filter(tx => ['recorded', 'sent', 'unknown', 'expired'].includes(tx.status)).length;
  const profitSummary = summarizeTodayProfits(today.profits);

  const start = async () => {
    const seen = viewRef.current;
    if (write.busyRef.current !== null || refreshFailedRef.current || seen.mode === 'live' || startBlocker(seen) !== null) return;
    if (!await dialog.confirm(startConfirmText(seen), { title: '确认开始实盘套利', confirmLabel: '确认开始', tone: 'danger' })) return;
    const latest = viewRef.current;
    if (!dialog.isAlive() || write.busyRef.current !== null || latest.mode === 'live') return;
    if (refreshFailedRef.current || startBlocker(latest) !== null) {
      void dialog.alert('确认期间主平台离线、状态刷新失败或启动条件已不再满足，已取消开启实盘，请恢复并核对后再试', { title: '无法开启实盘', tone: 'warning' });
      return;
    }
    if (!startSnapshotUnchanged(seen, latest)) {
      void dialog.alert('运行状态、钱包或风控参数在确认期间已发生变化，已取消开启实盘，请核对后再试', { title: '状态已变更', tone: 'warning' });
      return;
    }
    void write.run('start', () => submitDomainTrade('mev', 'live-start', requestId =>
      api<{ mode: string }>(tradeRequestWritePath(`${MEV_BASE}/live/start`), { body: { confirm: seen.operator, fault: seen.fault, haltReason: seen.haltReason, requestId } }),
    { accepts: answer => answer?.mode === 'live' }), result => {
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : '实盘已开始';
    });
  };
  const stop = () => {
    const seen = viewRef.current, { liveSession } = seen;
    const stopped = '已停止实盘，回到观察模式。未结清的交易继续核对。';
    if (!liveSession) {
      void write.run('stop', () => api(`${MEV_BASE}/live/stop`, { body: {} }), () => { void onChanged(); return stopped; });
      return;
    }
    void write.run('stop', () => submitDomainTrade('mev', 'live-stop', requestId =>
      api<{ mode: string }>(tradeRequestWritePath(`${MEV_BASE}/live/stop`), { body: { liveSession, requestId } }), {
      accepts: answer => answer?.mode === 'observe',
      stop: {
        target: liveSession,
        visible: dialog.isAlive,
        current: async () => {
          const latest = parseState(await api(STATE_PATH)).engine;
          return dialog.isAlive() && latest?.mode === 'live' && latest.liveSession === liveSession
            && latest.operator === seen.operator && latest.executor === seen.executor;
        },
        confirm: original => dialog.confirm(scopedStopQuestion(original, '确认停止当前 MEV 实盘会话？'), {
          title: '确认再次停止实盘', confirmLabel: '确认停止', tone: 'danger',
        }),
      },
    }), result => {
      if (result.state === 'cancelled') return '已取消再次停止。';
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : stopped;
    });
  };

  return <>
    {w.status === 'incompatible' ? <Callout tone="error">远端节点 Worker 协议版本不兼容（{w.error ?? '版本不匹配'}），写操作已暂停，请先同步升级主平台与节点机 Worker。</Callout> : null}
    {w.mode === 'remote' && (w.status === 'offline' || w.stale) ? <Callout tone="error">远端以太坊节点 Worker（{w.workerId ?? w.urlHost ?? '远端节点'}）已离线或数据陈旧：{w.error ?? '超过 15 秒未收到心跳'}。当前数据仅供参考，已禁止开始实盘；如正在实盘仍可重试停止。{view.settings.maxControlDisconnectSec > 0 ? `节点超过 ${view.settings.maxControlDisconnectSec} 秒失联将按死手开关自动降回观察模式。` : '当前未开启失联死手开关（0 秒），远端节点仍在按本地硬风控自主运行；如需紧急停发请重试停止或登录节点机停服。'}</Callout> : null}
    {view.fault ? <Callout tone="error">故障：{view.fault}</Callout> : null}
    {!live && view.haltReason && view.haltReason !== '用户停止' ? <Callout tone="warning">实盘已自动停止：{view.haltReason}</Callout> : null}
    {!view.verification.ok ? <Callout tone="warning">合约核对未通过：{view.verification.reason}。核对通过前只读取区块，不发现机会、不发送交易。</Callout> : null}
    {view.directory.error ? <Callout tone="warning">池子目录刷新失败，沿用上一份：{view.directory.error}</Callout> : null}
    <section className="panel" aria-label="运行模式">
      <div className="mev-mode">
        <strong>{live ? '实盘中' : '观察模式'}</strong>
        <span className="muted">{live ? `自 ${view.liveSince ? stamp(view.liveSince) : '—'} 起按 ${SUBMIT_MODE_LABELS[view.settings.submitMode]} 自动发单；重启后回到观察模式` : '只发现与模拟，不签名、不发送交易'}</span>
        <span className="grow" />
        {live
          ? <button type="button" className="button secondary" disabled={stopReason !== null} title={stopReason ?? undefined} onClick={stop}>{write.busy === 'stop' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}停止实盘</button>
          : <button type="button" className="button primary" disabled={startReason !== null} title={startReason ?? undefined} onClick={() => void start()}>{write.busy === 'start' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}开始实盘</button>}
      </div>
      {!live && blocker ? <p className="vl-note">暂不能开始实盘：{blocker}</p> : null}
    </section>
    <section className="vl-metrics" aria-label="今日">
      <Metric label="今日归 owner 净利（UTC）" value={profitSummary.value} tone={profitSummary.tone}
        foot={today.profits.length
          ? `${today.profits.map(item => tokenAmount(item.amount, item.symbol)).join(' · ')}${profitSummary.missingNote ? ` · ${profitSummary.missingNote}` : ''}`
          : `成功 ${today.success} 笔 · 回滚 ${today.reverted} 笔`} />
      <Metric label="今日 Builder 贿赂" value={eth(today.bribeEth)} foot={`PBS 条件支付 · 贿赂比例 ${Math.round(view.settings.bribeShare * 100)}%`} />
      <Metric label="今日 Gas 支出" value={eth(today.gasSpentEth)} foot={`预算 ${today.budgetEth} ETH · 未结清预留 ${eth(today.reservedEth)}`} />
      <Metric label="热钱包余额" value={eth(view.wallet?.eth)} tone={view.wallet && view.wallet.eth < view.settings.minWalletEth ? 'down' : ''} foot={`下限 ${view.settings.minWalletEth} ETH · nonce ${view.wallet?.nonce ?? '—'}`} />
      <Metric label="今日可行机会" value={today.observed.count} foot={`模拟净利合计 ${usd(today.observed.netUsd)}（同一环路 30 秒记一次）`} />
      <Metric label="上链与处理" value={`${view.totals.success ?? 0} 成功 / ${view.totals.reverted ?? 0} 回滚`} tone={view.consecutiveReverts ? 'warn' : ''} foot={`连续回滚 ${view.consecutiveReverts}/${view.settings.maxConsecutiveReverts} · 未结清 ${open} · 已扫 ${view.counters.blocks} 块`} />
    </section>
    <div className="vl-columns">
      <section className="panel" aria-label="最近交易">
        <div className="panel-heading"><h2>最近交易</h2><a className="muted" href={mevHref('transactions')}>全部</a></div>
        <TxTable view={view} limit={6} />
      </section>
      <section className="panel" aria-label="链、执行节点与二期流">
        <div className="panel-heading"><h2>链、执行节点与二期流</h2><span className="muted">Ethereum 主网 · 链号 {view.chainId}</span></div>
        <dl className="mev-facts">
          <dt>执行平面</dt><dd>{w.mode === 'remote' ? `远端 Worker（${w.workerId ?? '—'} @ ${w.urlHost ?? '—'} · 主平台零私钥）` : '本机托管'} · {WORKER_STATUS_LABELS[w.status]}{w.lastHeartbeatAt ? `（${age(w.lastHeartbeatAt, view.checkedAt)}）` : ''}</dd>
          <dt>节点通道</dt><dd>{WORKER_TRANSPORT_LABELS[w.transport]}{w.wsConnected ? ' · 实时流已连' : ''}{w.logsSubscribed ? ' · 日志订阅中' : ''}{w.pendingTxSubscribed ? ' · Mempool 订阅中' : ''}</dd>
          <dt>提交通道</dt><dd>{SUBMIT_MODE_LABELS[view.settings.submitMode]}（{view.settings.builderEndpoints.length} 个 Builder · 跨 {view.settings.bundleBlockSpan} 块）</dd>
          <dt>MEV-Share 反跑</dt><dd>{w.mevShare.enabled ? `${w.mevShare.connected ? '已连 SSE' : '重连中'} · 命中 ${w.mevShare.hintsMatched} · 已发 ${w.mevShare.backrunsSubmitted}${w.mevShare.lastError ? ` · ${w.mevShare.lastError}` : ''}` : '已关闭'}</dd>
          <dt>Mempool 反跑</dt><dd>{w.mempool.enabled ? `${w.mempool.active ? '运行中' : '等待本地 IPC/WS'} · 捕获 ${w.mempool.seenTxs} · 模拟 ${w.mempool.simulated} · 已发 ${w.mempool.submitted}` : '已关闭'}</dd>
          <dt>长尾池发现</dt><dd>{w.discovery.enabled ? `已纳入 ${w.discovery.discoveredPools} 个 · 拦截蜜罐 ${w.discovery.rejectedHoneypots} 个` : '已关闭'}</dd>
          <dt>执行合约（V2）</dt><dd><External href={explorerAddress(view.executor)}>{view.executor}</External></dd>
          <dt>owner（利润收款）</dt><dd><External href={explorerAddress(view.owner)}>{view.owner}</External></dd>
          <dt>热钱包（operator）</dt><dd><External href={explorerAddress(view.operator)}>{view.operator}</External></dd>
          <dt>合约核对</dt><dd>{view.verification.ok ? '通过（含 5 项不可变量与工厂白名单）' : view.verification.reason}{view.verification.checkedAt ? `（${age(view.verification.checkedAt, view.checkedAt)}）` : ''}</dd>
          <dt>主网基础费</dt><dd>{view.head ? `${view.head.baseFeeGwei.toFixed(4)} gwei` : '—'}</dd>
          <dt>池子目录</dt><dd>{view.directory.pools} 个池子，深度达标 {view.directory.usable}，环路 {view.directory.cycles} 条（{age(view.directory.at, view.checkedAt)}刷新）</dd>
        </dl>
      </section>
    </div>
    <section className="panel" aria-label="PBS Builder 健康状态">
      <div className="panel-heading"><h2>PBS Builder 健康状态</h2><span className="muted">私有 Bundle / 私有交易并发扇出统计（绝不回退公开内存池）</span></div>
      {view.builders.length ? <div className="vl-table"><table>
        <thead><tr><th>Builder 端点</th><th className="num">接受</th><th className="num">明确拒收</th><th className="num">结果不明</th><th className="num">平均延时</th><th>最近投递</th><th>最近错误</th></tr></thead>
        <tbody>{view.builders.map(b => <tr key={b.endpoint}>
          <td className="mev-mono">{b.endpoint}</td>
          <td className="num">{b.accepted}</td>
          <td className="num">{b.rejected}</td>
          <td className="num">{b.unknown}</td>
          <td className="num">{b.avgLatencyMs !== null ? `${Math.round(b.avgLatencyMs)} ms` : '—'}</td>
          <td>{age(b.lastAt, view.checkedAt)}</td>
          <td className="wrap">{b.lastError ?? '—'}</td>
        </tr>)}</tbody></table></div>
        : <TableEmpty>本次启动以来尚未向 Builder 投递 Bundle（已配置 {view.settings.builderEndpoints.length} 个端点）</TableEmpty>}
    </section>
  </>;
}

function Opportunities({ view }: { view: MevStateView }) {
  return <section className="panel" aria-label="机会">
    <div className="panel-heading"><h2>机会</h2><span className="muted">最近 {view.opportunities.length} 条 · 模拟出正利润的环路，同一环路 30 秒记一次</span></div>
    {view.opportunities.length ? <div className="vl-table"><table>
      <thead><tr><th>时间 · 区块</th><th>来源</th><th>路径</th><th className="num">现货毛收益</th><th className="num">输入</th><th className="num">模拟毛利</th><th className="num">贿赂</th><th className="num">Gas 费</th><th className="num">归 owner 净利</th><th>处理</th></tr></thead>
      <tbody>{view.opportunities.map(item => <tr key={item.id}>
        <td>{stamp(item.at)}<small>{item.block}</small></td>
        <td><Badge tone={item.sourceKind === 'block_arb' ? '' : 'info'}>{SOURCE_KIND_LABELS[item.sourceKind]}</Badge></td>
        <td className="mev-path">{item.path}</td>
        <td className="num">{bps(item.edgeBps)} 基点</td>
        <td className="num">{tokenAmount(item.amountIn, item.symbol)}</td>
        <td className="num">{usd(item.profitUsd, 4)}<small>{tokenAmount(item.profit, item.symbol)}</small></td>
        <td className="num">{usd(item.bribeUsd, 4)}</td>
        <td className="num">{usd(item.costUsd, 4)}</td>
        <td className={`num ${item.netUsd > 0 ? 'vl-up' : 'vl-dim'}`}>{usd(item.netUsd, 4)}</td>
        <td className="wrap"><Badge tone={outcomeTone(item.outcome)}>{OUTCOME_LABELS[item.outcome]}</Badge>{item.reason ? <small>{item.reason}</small> : null}</td>
      </tr>)}</tbody></table></div>
      : <TableEmpty>{view.verification.ok ? '还没有模拟出正利润的环路。大多数主网区块没有可覆盖 Gas 与贿赂的价差，属正常' : '合约核对通过后才开始发现'}</TableEmpty>}
    <p className="vl-note">归 owner 净利 = 模拟毛利 − Builder 贿赂（block.coinbase） − 主网 Gas 费。「净利不足」是未过最低净利或基础 Gas 倍数，「被风控拦下」是预算、余额或未结清交易不允许。观察模式下可行的机会只记录不发单。</p>
  </section>;
}

function TxTable({ view, limit }: { view: MevStateView; limit?: number }) {
  const rows = limit ? view.transactions.slice(0, limit) : view.transactions;
  if (!rows.length) return <TableEmpty>还没有发送过交易</TableEmpty>;
  return <div className="vl-table"><table>
    <thead><tr><th>时间</th><th>交易 / 通道</th><th>路径</th><th>状态</th><th className="num">归 owner 利润</th><th className="num">贿赂</th><th className="num">Gas 费</th></tr></thead>
    <tbody>{rows.map(tx => <tr key={tx.hash}>
      <td>{stamp(tx.createdAt)}<small>nonce {tx.nonce} · 截止块 {tx.deadlineBlock}</small></td>
      <td>
        <External href={explorerTx(tx.hash)}>{shortAddress(tx.hash)}</External>
        <span className="mev-sub">{SUBMIT_MODE_LABELS[tx.submitMode]} · {SOURCE_KIND_LABELS[tx.sourceKind]}</span>
        {tx.bundleHash ? <span className="mev-sub mev-mono">bundle {shortAddress(tx.bundleHash)}</span> : null}
        {tx.block ? <span className="mev-sub">区块 {tx.block}</span> : null}
      </td>
      <td className="mev-path">{tx.path}</td>
      <td className="wrap"><Badge tone={txTone(tx.status)}>{TX_STATUS_LABELS[tx.status]}</Badge>{tx.error ? <small>{tx.error}</small> : null}</td>
      <td className="num">{tx.profit !== null ? <>{tokenAmount(tx.profit, tx.symbol)}<small>{usd(tx.profitUsd, 4)}</small></> : <span className="vl-dim">预期 {tokenAmount(tx.expectedProfit, tx.symbol)}</span>}</td>
      <td className="num">{eth(tx.bribeEth, 6)}</td>
      <td className="num">{eth(tx.feeEth, 6)}</td>
    </tr>)}</tbody></table></div>;
}

function ReceiptHandoff({ view, refreshFailed }: { view: MevStateView; refreshFailed: boolean }) {
  const requests = useRef(new RequestIds()), active = useRef(false);
  const [selection, setSelection] = useState(''), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const review = view.receiptReview;
  if (!review || !Array.isArray(review.rows)) return <p className="vl-note">暂缺待核账本快照，请核对节点服务版本和连接。</p>;
  if (!review.rows.length) return null;
  const tx = selection ? review.rows.find(row => row.hash === selection) : review.rows[0];
  const disabled = refreshFailed || view.worker.stale || view.mode !== 'observe' || !view.worker.instanceId;
  const download = async () => {
    if (!tx || disabled || active.current) return;
    active.current = true;
    setBusy(true);
    setNotice('');
    const body = { hash: tx.hash, nonce: tx.nonce, createdAt: tx.createdAt, operator: view.operator, instanceId: view.worker.instanceId, executor: view.executor };
    try {
      const report = await requests.current.run('review', JSON.stringify(body), async reviewId => {
        const result = await api<{ reviewId: string; hash: string; status: string }>(`${MEV_BASE}/transactions/${reviewId}/review`, { body });
        if (result?.reviewId !== reviewId || result.hash !== tx.hash || result.status !== 'unresolved') throw new Error('交接记录与所选原号不一致');
        return result;
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
      a.download = `mev-review-${report.reviewId}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
      setNotice(`已生成交接记录 ${report.reviewId}。原号继续待核，未释放费用预留。`);
    } catch (error) { setNotice(error instanceof Error ? error.message : '交接记录暂不可用'); }
    finally { active.current = false; setBusy(false); }
  };
  return <section className="panel" aria-label="待核交易交接">
    <div className="panel-heading"><h2>待核交易交接</h2><span className="muted">未结 {review.total} 笔</span></div>
    {review.total > review.rows.length ? <p className="vl-note">当前为第 {review.offset + 1} 至 {review.offset + review.rows.length} 笔，每分钟轮换。交接记录仅含本页同号候选。</p> : null}
    <dl className="mev-facts">
      <dt>原交易</dt><dd><select className="mev-select" aria-label="待核原交易" disabled={busy} value={tx?.hash ?? ''} onChange={event => { setSelection(event.target.value); setNotice(''); }}>
        {!tx ? <option value="" disabled>原号已变化，请重新选择</option> : null}
        {review.rows.map(row => <option key={row.hash} value={row.hash}>nonce {row.nonce} · {shortAddress(row.hash)} · {stamp(row.createdAt)}</option>)}
      </select></dd>
      {tx ? <>
        <dt>原哈希</dt><dd><External href={explorerTx(tx.hash)}>{tx.hash}</External></dd>
        <dt>仍缺证据</dt><dd>{tx.missing}</dd>
        <dt>已见区块</dt><dd>{tx.block ?? '待核'} · {tx.blockHash ?? '未取得区块哈希'}</dd>
      </> : null}
    </dl>
    <div className="mev-mode">
      <button type="button" className="button ghost" disabled={disabled || busy || !tx} onClick={() => void download()}>{busy ? '生成中…' : '下载待核交接记录'}</button>
      <span className="muted">{disabled ? '请在概览停止实盘并等待节点服务快照恢复。' : '按原钱包、nonce 和候选哈希核对节点历史。恢复节点查询后，观察模式会自动复查。'}</span>
    </div>
    {notice ? <p className="vl-note" role="status">{notice}</p> : null}
  </section>;
}

function Transactions({ view, refreshFailed }: { view: MevStateView; refreshFailed: boolean }) {
  return <><ReceiptHandoff key={view.worker.instanceId} view={view} refreshFailed={refreshFailed} /><section className="panel" aria-label="交易">
    <div className="panel-heading"><h2>交易</h2><span className="muted">最近 {view.transactions.length} 笔 · 结论只来自以太坊规范链回执、热钱包 nonce 与区块最终确认</span></div>
    <TxTable view={view} />
    <p className="vl-note">交易先入库再发单。私有 Bundle 未被 Builder 打包并在截止块 + 2 块后无链上回执自动过期，不会滑落公开内存池；任何结果不明的广播都继续按原哈希链上对账。</p>
  </section></>;
}

function Pools({ view, write, refreshFailed, onChanged }: { view: MevStateView; write: Write; refreshFailed: boolean; onChanged: Changed }) {
  const dialog = useDialogGuard();
  const tokensRef = useRef(view.tokens);
  tokensRef.current = view.tokens;
  const [address, setAddress] = useState('');
  const writeReason = mevWriteBlocker(view.worker, refreshFailed);
  const writeBlocked = writeReason !== null;
  const removeReason = write.busy !== null ? '另一项操作进行中' : writeReason;
  const addReason = mevTokenAddBlocker({ address, busy: write.busy, worker: view.worker, refreshFailed });
  const writeBlockedRef = useRef(writeBlocked);
  writeBlockedRef.current = writeBlocked;
  const add = () => {
    if (writeBlockedRef.current) return;
    void write.run('token:add', () => api(`${MEV_BASE}/tokens`, { body: { action: 'add', address: address.trim() } }), () => { setAddress(''); void onChanged(); return '代币已加入白名单，池子目录在下一个区块刷新'; });
  };
  const remove = async (token: MevStateView['tokens'][number]) => {
    if (write.busyRef.current !== null || writeBlockedRef.current || token.start) return;
    if (!await dialog.confirm(`把 ${token.symbol}（${token.address}）移出白名单？经过它的环路不再参与。`, { title: '移出代币白名单', confirmLabel: '确认移除', tone: 'danger' })) return;
    if (!dialog.isAlive() || write.busyRef.current !== null || writeBlockedRef.current || !tokensRef.current.some(item => item.address === token.address && !item.start)) return;
    void write.run(`token:${token.address}`, () => api(`${MEV_BASE}/tokens`, { body: { action: 'remove', address: token.address } }), () => { void onChanged(); return `${token.symbol} 已移出白名单`; });
  };
  return <>
    <section className="panel" aria-label="代币白名单">
      <div className="panel-heading"><h2>代币白名单</h2><span className="muted">{view.tokens.length} 个 · 环路从起始代币（WETH / USDC）出发并回到它</span></div>
      <div className="vl-table"><table>
        <thead><tr><th>代币</th><th>地址</th><th className="num">精度</th><th className="num">价格</th><th /></tr></thead>
        <tbody>{view.tokens.map(token => <tr key={token.address}>
          <td><span className="vl-symbol">{token.symbol}</span>{token.start ? <Badge tone="info">起始</Badge> : null}</td>
          <td><External href={explorerAddress(token.address)}>{token.address}</External></td>
          <td className="num">{token.decimals}</td>
          <td className="num">{usd(token.priceUsd, token.priceUsd !== null && token.priceUsd < 10 ? 4 : 2)}</td>
          <td>{token.start ? null : <button type="button" className="button secondary" disabled={removeReason !== null} title={removeReason ?? undefined} onClick={() => void remove(token)}><Trash2 size={14} aria-hidden="true" />移除</button>}</td>
        </tr>)}</tbody></table></div>
      <div className="vl-toolbar">
        <input value={address} onChange={event => setAddress(event.target.value)} placeholder="0x… 以太坊主网 ERC-20 代币地址" aria-label="代币合约地址" size={46} />
        <button type="button" className="button secondary" disabled={addReason !== null} title={addReason ?? undefined} onClick={add}>{write.busy === 'token:add' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}加入白名单</button>
      </div>
      <p className="vl-note">只加标准 ERC-20（USDT 等无返回值转账已在合约层兼容）。转账扣税、会改余额（rebase）或可冻结的代币会导致模拟与上链不一致，加入前请在 Etherscan 核对合约。</p>
    </section>
    <section className="panel" aria-label="池子">
      <div className="panel-heading"><h2>池子</h2><span className="muted">{view.directory.pools} 个，深度达标 {view.directory.usable} 个 · 目录每 10 分钟刷新，状态随区块实时更新</span></div>
      {view.pools.length ? <div className="vl-table"><table>
        <thead><tr><th>交易对</th><th>协议与池型</th><th className="num">费率</th><th className="num">深度</th><th>合约 / 池标识</th><th>参与</th></tr></thead>
        <tbody>{view.pools.map(pool => <tr key={pool.id}>
          <td><span className="vl-symbol">{pool.token0} / {pool.token1}</span>{pool.discovered ? <Badge tone="info">长尾新池</Badge> : null}</td>
          <td>{pool.kind}</td>
          <td className="num">{feePercent(pool.feePpm)}</td>
          <td className="num">{compactUsd(pool.depthUsd)}</td>
          <td><External href={explorerAddress(pool.address)}>{shortAddress(pool.address)}</External>{pool.id !== pool.address ? <span className="mev-sub mev-mono">{shortAddress(pool.id)}</span> : null}</td>
          <td>{pool.usable ? <Badge tone="ok">参与</Badge> : <span className="vl-dim">深度不足</span>}</td>
        </tr>)}</tbody></table></div> : <TableEmpty>{view.directory.at ? '白名单代币之间没有找到池子' : '正在读取池子目录…'}</TableEmpty>}
      <p className="vl-note">支持以太坊主网 Uniswap v2/v3/v4（仅无 Hook 池）、SushiSwap v2/v3、PancakeSwap v3、Curve StableSwap-NG / Crypto-NG / 3pool 与 Balancer v2。深度仅用于粗筛，实际成交规模由链上模拟决定。</p>
    </section>
  </>;
}

function SettingsTab({ view, write, refreshFailed, onChanged }: { view: MevStateView; write: Write; refreshFailed: boolean; onChanged: Changed }) {
  const [sync, setSync] = useState<SettingsSyncState>(() => initSettingsSync(view.settings));
  const [problem, setProblem] = useState<string | null>(null);
  const writeReason = mevWriteBlocker(view.worker, refreshFailed);
  const writeBlocked = writeReason !== null;
  useEffect(() => {
    setSync(current => receiveServerSettings(current, view.settings));
  }, [view.settings, sync.touched]);
  const dirty = settingsChanged(sync.form, sync.baseline);
  const saveReason = mevSettingsSaveBlocker({ dirty, busy: write.busy, worker: view.worker, refreshFailed });
  const revertReason = write.busy !== null ? '另一项操作进行中' : !dirty ? '尚未修改参数' : null;
  const save = () => {
    if (writeBlocked) return;
    const request = settingsRequest(sync.form);
    if (!request.ok) { setProblem(request.message); return; }
    setProblem(null);
    void write.run('settings', () => api(`${MEV_BASE}/settings`, { body: request.body }), () => {
      setSync(current => commitSettingsSave(current, request.body.settings));
      void onChanged();
      return '风控与 PBS 参数已保存，下一个区块起生效';
    });
  };
  return <section className="panel" aria-label="风控与 PBS 参数">
    <div className="panel-heading"><h2>风控与 PBS 策略参数</h2><span className="muted">保存整份并下发到执行节点，下一个区块起生效；实盘中也可以改</span></div>
    <div className="mev-group">PBS 提交通道与私有 Builder</div>
    <div className="vl-fields">
      <label className="vl-field">提交通道
        <select className="mev-select" disabled={write.busy !== null || writeBlocked} value={sync.form.submitMode} onChange={event => setSync(current => editSettingsSync(current, 'submitMode', event.target.value as EthSubmitMode))}>
          <option value="bundle">PBS 私有 Bundle（推荐，不暴露 mempool、回滚零 Gas）</option>
          <option value="private_tx">PBS 私有交易（单笔私有路由）</option>
          <option value="public_rpc">公开内存池 RPC（仅调试，易被抢跑）</option>
        </select>
        <small>私有模式下全部 Builder 失败严禁自动滑落到公开内存池。</small>
      </label>
      <label className="vl-field">Builder / Relay 端点列表（每行一个纯净 https:// 主机）
        <textarea className="mev-textarea" spellCheck={false} disabled={write.busy !== null || writeBlocked} value={sync.form.builderEndpointsText} onChange={event => setSync(current => editSettingsSync(current, 'builderEndpointsText', event.target.value))} />
        <small>默认 5 大实证头部 Builder 覆盖 &gt;95% 主网出块，可按需勾选下方扩展 Builder（禁止在 URL 中附带查询参数或账密）。</small>
      </label>
    </div>
    <div className="mev-presets" aria-label="快速勾选 Builder 预设">
      {DEFAULT_ETH_BUILDERS.map(url => {
        const checked = hasBuilderEndpoint(sync.form.builderEndpointsText, url);
        const host = url.replace(/^https:\/\//, '');
        return <label className="mev-preset" key={url}>
          <input type="checkbox" disabled={write.busy !== null || writeBlocked} checked={checked} onChange={e => setSync(current => editSettingsSync(current, 'builderEndpointsText', toggleBuilderEndpoint(current.form.builderEndpointsText, url, e.target.checked)))} />
          <span>{host}</span>
        </label>;
      })}
      {OPTIONAL_ETH_BUILDERS.map(preset => {
        const checked = hasBuilderEndpoint(sync.form.builderEndpointsText, preset.url);
        return <label className="mev-preset" key={preset.url}>
          <input type="checkbox" disabled={write.busy !== null || writeBlocked} checked={checked} onChange={e => setSync(current => editSettingsSync(current, 'builderEndpointsText', toggleBuilderEndpoint(current.form.builderEndpointsText, preset.url, e.target.checked)))} />
          <span>{preset.label}（可选）</span>
        </label>;
      })}
    </div>
    <div className="mev-group">二期功能开关</div>
    <div className="mev-checks">
      {BOOLEAN_SETTING_FIELDS.map(item => <label className="mev-check" key={item.key}>
        <input type="checkbox" disabled={write.busy !== null || writeBlocked} checked={sync.form[item.key]} onChange={e => setSync(current => editSettingsSync(current, item.key, e.target.checked))} />
        <span><strong>{item.label}</strong><small>{item.hint}</small></span>
      </label>)}
    </div>
    {SETTING_GROUPS.map(group => <div key={group.id}>
      <div className="mev-group">{group.label}</div>
      <div className="vl-fields">{SETTING_FIELDS.filter(field => field.group === group.id).map(field => <label className="vl-field" key={field.key}>
        {field.label}（{field.unit}）
        <input inputMode="decimal" disabled={write.busy !== null || writeBlocked} value={sync.form[field.key]} onChange={event => setSync(current => editSettingsSync(current, field.key, event.target.value))} />
        <small>{field.hint}</small>
      </label>)}</div>
    </div>)}
    <div className="vl-actions">
      {problem ? <Callout tone="error">{problem}</Callout> : null}
      <button type="button" className="button primary" disabled={saveReason !== null} title={saveReason ?? undefined} onClick={save}>{write.busy === 'settings' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}保存参数</button>
      <button type="button" className="button secondary" disabled={revertReason !== null} title={revertReason ?? undefined} onClick={() => { setProblem(null); setSync(current => revertSettingsSync(current, view.settings)); }}>撤销修改</button>
    </div>
  </section>;
}
