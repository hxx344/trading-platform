// MEV 套利页的启用向导与「热钱包与节点」卡片（docs/mev.md 第 6 节、docs/frontend.md《MEV 套利页》）。
// 私钥只在本地启用提交时离开输入框；远端节点 Worker 模式下主平台零私钥，页面严禁展示私钥输入框。
import { useRef, useState } from 'react';
import type React from 'react';
import { KeyRound, LoaderCircle, Rocket, Save, Trash2 } from 'lucide-react';
import { api } from '../api.ts';
import { tradeRequestWritePath } from '../../../src/trade-request.ts';
import { confirmedDomainTrade, submitDomainTrade } from '../domain-trade-requests.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout } from '../StateViews.tsx';
import type { useWrite } from '../varlighter/parts.tsx';
import type { MevSetupView } from '../../../src/mev/views.ts';
import {
  MEV_BASE, MEV_REFRESH_FAILED_BLOCKER, REDEPLOY_AFTER_MS, deployBlocker, deployConfirmText, eth, explorerAddress,
  explorerTx, insecurePage, mevDeployActionBlocker, mevHref, resetConfirmText, setupRequest, shortAddress,
  type SetupForm,
} from './mev-form.ts';
import { MevDeployGuide } from './MevDeployGuide.tsx';

type Write = ReturnType<typeof useWrite>;
type Changed = () => Promise<void>;
const EMPTY: SetupForm = { privateKey: '', owner: '', rpcUrl: '' };
const External = ({ href, children }: { href: string; children: string }) => <a className="mev-mono" href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
const Spin = () => <LoaderCircle size={14} className="spin" aria-hidden="true" />;

function useRemoveWallet(setup: MevSetupView, write: Write, onChanged: Changed, blocked = false) {
  const dialog = useDialogGuard();
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  return async () => {
    const current = setupRef.current;
    if (!current.operator || current.remote || write.busyRef.current !== null || blockedRef.current) return;
    if (!await dialog.confirm(resetConfirmText(current), { title: '移除热钱包', confirmLabel: '确认移除', tone: 'danger' })) return;
    const latest = setupRef.current;
    if (!dialog.isAlive() || write.busyRef.current !== null || blockedRef.current || latest.operator !== current.operator || !latest.operator) return;
    void write.run('reset', () => api(`${MEV_BASE}/setup/reset`, { body: { confirm: latest.operator } }), () => { void onChanged(); return '热钱包已移除，私钥已从服务器删除'; });
  };
}

/** 还没有引擎可用时整页显示它：本地录入 / 远端节点等待连接 → 转入 gas → 部署 → 等待上链。 */
export function SetupPanel({ setup, write, refreshFailed = false, onChanged }: { setup: MevSetupView; write: Write; refreshFailed?: boolean; onChanged: Changed }) {
  const dialog = useDialogGuard();
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const refreshFailedRef = useRef(refreshFailed);
  refreshFailedRef.current = refreshFailed;
  const removeWallet = useRemoveWallet(setup, write, onChanged, refreshFailed);

  if (setup.stage === 'none' && setup.remote) {
    return <>
      <section className="panel" aria-label="远端节点 Worker">
        <div className="panel-heading"><h2>等待远端以太坊节点 Worker 连通</h2><span className="muted">{setup.workerId ?? setup.rpcHost ?? '远端模式'}</span></div>
        {setup.error ? <Callout tone="warning">{setup.error}</Callout> : null}
        <dl className="mev-facts">
          <dt>模式</dt><dd>远端节点 Worker（主平台零私钥，仅做观察与策略调度）</dd>
          <dt>节点控制地址</dt><dd>{setup.rpcHost ?? '—'}</dd>
          <dt>节点标识</dt><dd>{setup.workerId ?? '—'}</dd>
        </dl>
        <p className="vl-note">热钱包私钥、节点 IPC/RPC 连接与交易签名全部保留在远端节点机上，本页面不接受私钥录入。请确认节点机上的 <code>trading-platform-mev-worker</code> 服务已启动且网络（如 Tailscale）可达：</p>
        <pre className="mev-code-block">{'sudo systemctl status trading-platform-mev-worker\nsudo journalctl -u trading-platform-mev-worker -n 40'}</pre>
      </section>
      <MevDeployGuide setup={setup} variant="remote-offline" mode="remote" />
    </>;
  }

  if (setup.stage === 'none') return <SetupForm_ setup={setup} write={write} refreshFailed={refreshFailed} onChanged={onChanged} />;
  if (setup.stage === 'ready') return <section className="panel" aria-label="启用">
    <div className="panel-heading"><h2>正在启动</h2><span className="muted">热钱包 {setup.operator ? shortAddress(setup.operator) : '—'}</span></div>
    {setup.error ? <Callout tone="error">模块没有启动：{setup.error}</Callout> : <p className="vl-note">以太坊主网执行合约已就绪，引擎正在启动，几秒后自动显示。</p>}
  </section>;

  const blocker = refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : deployBlocker(setup), deploy = setup.deploy, retry = !!deploy && setup.checkedAt - deploy.at >= REDEPLOY_AFTER_MS;
  const deployReason = mevDeployActionBlocker(setup, refreshFailed, write.busy);
  const removeReason = write.busy === 'reset' ? '正在移除热钱包' : write.busy !== null ? '另一项操作进行中' : refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : null;
  const send = async () => {
    if (!setup.operator || write.busyRef.current !== null || refreshFailedRef.current || blocker !== null) return;
    if (!await dialog.confirm(deployConfirmText(setup), { title: '部署执行合约', confirmLabel: '确认部署', tone: 'danger' })) return;
    const latest = setupRef.current;
    if (!dialog.isAlive() || write.busyRef.current !== null || refreshFailedRef.current || !latest.operator || latest.operator !== setup.operator || latest.owner !== setup.owner || (latest.deploy?.hash ?? null) !== (setup.deploy?.hash ?? null) || latest.stage === 'none' || latest.stage === 'ready' || deployBlocker(latest) !== null) return;
    void write.run('deploy', () => submitDomainTrade('mev', 'deploy', requestId =>
      api<{ setup: MevSetupView }>(tradeRequestWritePath(`${MEV_BASE}/setup/deploy`), { body: { confirm: latest.operator, requestId }, timeoutMs: 45_000 }), {
      accepts: answer => {
        const current = answer?.setup;
        return current?.operator === latest.operator && current?.owner === latest.owner
          && (current.stage === 'ready' || (current.stage === 'deploying' && typeof current.deploy?.hash === 'string'));
      },
    }), result => {
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : '部署请求已提交，上链并核对后自动进入观察模式。';
    });
  };
  return <>
    {setup.error ? <Callout tone="warning">{setup.error}</Callout> : null}
    {setup.rpcError ? <Callout tone="warning">读取链上状态失败：{setup.rpcError}。{setup.defaultRpc ? '公共主网节点有限速，持续失败请更换专用 RPC 或自建 Reth 节点。' : ''}</Callout> : null}
    <section className="panel" aria-label="启用">
      <div className="panel-heading"><h2>{deploy ? '第 3 步：等待部署上链' : '第 2 步：转入 ETH 并部署执行合约（V2）'}</h2><span className="muted">以太坊主网{setup.remote ? ' · 远端节点签名' : ''}</span></div>
      <dl className="mev-facts">
        <dt>热钱包</dt><dd>{setup.operator ? <External href={explorerAddress(setup.operator)}>{setup.operator}</External> : '—'}</dd>
        <dt>余额</dt><dd>{setup.wallet ? `${eth(setup.wallet.eth)} · nonce ${setup.wallet.nonce}` : '读取中…'}</dd>
        <dt>利润收款地址（owner）</dt><dd>{setup.owner ? <External href={explorerAddress(setup.owner)}>{setup.owner}</External> : '—'}</dd>
        <dt>{setup.remote ? '远端 Worker' : '节点'}</dt><dd>{setup.rpcHost ?? '—'}{setup.defaultRpc ? '（默认公共主网节点）' : ''}</dd>
        {deploy ? <><dt>部署交易</dt><dd><External href={explorerTx(deploy.hash)}>{deploy.hash}</External></dd>
          <dt>合约地址</dt><dd><External href={explorerAddress(deploy.address)}>{deploy.address}</External></dd></> : null}
      </dl>
      {deploy
        ? <p className="vl-note">部署交易已发出，通常 12–36 秒内上链；上链并核对代码后本页自动进入观察模式。{retry ? '已超过 5 分钟没有上链，可以加价重发（同一个 nonce，合约地址不变）。' : ''}</p>
        : <p className="vl-note">向上面的热钱包地址转入 0.05–0.2 ETH（以太坊主网，用于部署与后续 gas）。余额到账后点「部署执行合约」：由热钱包发一笔部署交易。合约的 owner 是你填的收款地址，不可更改；热钱包只能调用套利，不能提走利润。</p>}
      <div className="vl-actions">
        {!deploy || retry ? <button type="button" className="button primary" disabled={deployReason !== null} title={deployReason ?? undefined} onClick={() => void send()}>{write.busy === 'deploy' ? <Spin /> : <Rocket size={14} aria-hidden="true" />}{deploy ? '加价重发部署交易' : '部署执行合约'}</button> : null}
        {!setup.remote ? <button type="button" className="button secondary" disabled={removeReason !== null} title={removeReason ?? undefined} onClick={() => void removeWallet()}><Trash2 size={14} aria-hidden="true" />移除热钱包，重新录入</button> : null}
      </div>
      {!setup.remote ? <NodeChange write={write} onChanged={onChanged} blockedReason={refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : null} /> : null}
      {(!deploy || refreshFailed) && blocker ? <p className="vl-note">暂不能部署：{blocker}</p> : null}
    </section>
  </>;
}

function SetupForm_({ setup, write, refreshFailed = false, onChanged }: { setup: MevSetupView; write: Write; refreshFailed?: boolean; onChanged: Changed }) {
  const [form, setForm] = useState<SetupForm>(EMPTY);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (key: keyof SetupForm) => (event: { target: { value: string } }) => setForm(current => ({ ...current, [key]: event.target.value }));
  const submit = () => {
    if (refreshFailed) return;
    const request = setupRequest(form);
    if (!request.ok) { setProblem(request.message); return; }
    setProblem(null);
    void write.run('setup', () => api(`${MEV_BASE}/setup`, { body: request.body }), () => { setForm(EMPTY); void onChanged(); return '热钱包已保存。下一步：转入以太坊主网 gas 并部署执行合约'; });
  };
  return <>
    {setup.error ? <Callout tone="warning">{setup.error}</Callout> : null}
    {insecurePage(window.location) ? <Callout tone="warning">当前页面不是 https：私钥会以明文经过网络。请在服务器本机、内网或 Tailscale 里打开本页，或先给站点配上 https 再录入。</Callout> : null}
    <MevDeployGuide setup={setup} variant="setup" />
    <section className="panel" aria-label="启用">
      <div className="panel-heading"><h2>本机单机模式 · 第 1 步：录入热钱包</h2><span className="muted">适合先在本机观察或联调；实盘建议切远端节点 Worker</span></div>
      <div className="vl-fields">
        <label className="vl-field">热钱包私钥
          <input type="password" autoComplete="off" spellCheck={false} value={form.privateKey} onChange={set('privateKey')} placeholder="64 位十六进制，可带 0x" />
          <small>用一个新建的、专门给本模块用的钱包，里面只放以太坊主网 gas（0.05–0.2 ETH）。不要填存有其他资产的钱包。私钥保存在服务器的数据目录里，页面与日志都不会再显示。</small>
        </label>
        <label className="vl-field">利润收款地址
          <input autoComplete="off" spellCheck={false} value={form.owner} onChange={set('owner')} placeholder="0x…" />
          <small>你自己保管的另一个钱包地址（只填地址）。每笔套利扣完 Builder 贿赂后的净利直接转到这里；它也是执行合约的 owner，部署后不可更改。</small>
        </label>
        <label className="vl-field">以太坊主网节点地址（可不填）
          <input type="password" autoComplete="off" spellCheck={false} value={form.rpcUrl} onChange={set('rpcUrl')} placeholder="留空使用公共主网节点 ethereum-rpc.publicnode.com" />
          <small>公共节点有限速，仅够启用与观察；实盘请换自建 Reth 节点或专用 https 主网 RPC，之后可在「设置」里更换。</small>
        </label>
      </div>
      <div className="vl-actions">
        {problem ? <Callout tone="error">{problem}</Callout> : null}
        <button type="button" className="button primary" disabled={write.busy !== null || refreshFailed} title={write.busy === 'setup' ? '正在保存热钱包' : write.busy !== null ? '另一项操作进行中' : refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : undefined} onClick={submit}>{write.busy === 'setup' ? <Spin /> : <KeyRound size={14} aria-hidden="true" />}保存热钱包</button>
      </div>
      <p className="vl-note">这把私钥泄露或程序出错的最大损失是热钱包里的 gas 余额：本金来自 Morpho / Balancer / 池子闪电贷，利润不经过热钱包。保存后模块处于观察模式，实盘要在本页另行确认开始。</p>
    </section>
  </>;
}

/** 更换节点的输入与按钮；节点地址可能带服务商密钥，明文 http 时同样提醒。 */
function NodeChange({ write, onChanged, blockedReason, children }: { write: Write; onChanged: Changed; blockedReason: string | null; children?: React.ReactNode }) {
  const [rpcUrl, setRpcUrl] = useState('');
  const disabled = blockedReason !== null;
  const rpcReason = write.busy === 'rpc' ? '正在更换节点' : write.busy !== null ? '另一项操作进行中' : blockedReason;
  const save = () => {
    if (disabled) return;
    void write.run('rpc', () => api(`${MEV_BASE}/setup/rpc`, { body: { rpcUrl: rpcUrl.trim() || null } }), () => { setRpcUrl(''); void onChanged(); return rpcUrl.trim() ? '节点已更换' : '已改回默认公共主网节点'; });
  };
  return <>
    <div className="vl-toolbar">
      <input type="password" autoComplete="off" spellCheck={false} value={rpcUrl} onChange={event => setRpcUrl(event.target.value)} placeholder="新的以太坊主网 https 节点地址；留空改回公共节点" aria-label="节点地址" size={46} />
      <button type="button" className="button secondary" disabled={rpcReason !== null} title={rpcReason ?? undefined} onClick={save}>{write.busy === 'rpc' ? <Spin /> : <Save size={14} aria-hidden="true" />}更换节点</button>
      {children}
    </div>
    {insecurePage(window.location) ? <p className="vl-note">当前页面不是 https：带服务商密钥的节点地址会以明文经过网络。</p> : null}
  </>;
}

/** 设置页签里的卡片：看地址、换节点、移除热钱包。远端模式与配置文件托管时只读。 */
export function WalletCard({ setup, live, write, refreshFailed = false, onChanged }: { setup: MevSetupView; live: boolean; write: Write; refreshFailed?: boolean; onChanged: Changed }) {
  const blockedReason = live ? '实盘进行中不能更换节点或移除热钱包，请先停止实盘' : refreshFailed ? MEV_REFRESH_FAILED_BLOCKER : null;
  const blocked = blockedReason !== null;
  const removeReason = write.busy === 'reset' ? '正在移除热钱包' : write.busy !== null ? '另一项操作进行中' : blockedReason;
  const removeWallet = useRemoveWallet(setup, write, onChanged, blocked);
  const badgeText = setup.remote ? '远端以太坊节点 Worker 托管（主平台零私钥）' : setup.managed ? '由服务器上的配置文件管理' : '在本页录入';
  return <section className="panel" aria-label="热钱包与节点">
    <div className="panel-heading"><h2>热钱包与节点</h2><span className="muted">{badgeText}</span></div>
    <dl className="mev-facts">
      {setup.remote ? <><dt>节点 Worker</dt><dd>{setup.workerId ?? '—'}</dd></> : null}
      <dt>热钱包</dt><dd>{setup.operator ? <External href={explorerAddress(setup.operator)}>{setup.operator}</External> : '—'}</dd>
      <dt>利润收款地址（owner）</dt><dd>{setup.owner ? <External href={explorerAddress(setup.owner)}>{setup.owner}</External> : '—'}</dd>
      <dt>{setup.remote ? '控制连接主机' : '主网节点'}</dt><dd>{setup.rpcHost ?? '—'}{setup.defaultRpc ? '（默认公共主网节点）' : ''}</dd>
    </dl>
    {setup.remote
      ? <p className="vl-note">热钱包私钥与节点连接由远端节点机上的 <code>install-mev-worker.sh</code> 管理，主平台仅持有控制令牌；要解绑远端节点，在主平台执行 <code>sudo bash install.sh --unset-mev</code>。<a href={mevHref('deploy')}>查看完整节点与 Worker 部署指南 →</a></p>
      : setup.managed
        ? <p className="vl-note">这套热钱包、节点与合约地址来自 <code>install.sh --set-mev</code>，不能在页面修改；要切换远端节点或改用页面录入，先在服务器上执行 <code>sudo bash install.sh --unset-mev</code>。<a href={mevHref('deploy')}>查看独立节点 Worker 部署指南 →</a></p>
        : <>
          <NodeChange write={write} onChanged={onChanged} blockedReason={blockedReason}>
            <button type="button" className="button secondary" disabled={removeReason !== null} title={removeReason ?? undefined} onClick={() => void removeWallet()}><Trash2 size={14} aria-hidden="true" />移除热钱包</button>
          </NodeChange>
          <p className="vl-note">{live ? '实盘进行中不能更换节点或移除热钱包，先停止实盘。' : refreshFailed ? '主平台状态刷新失败或网络离线，等待恢复后再更换节点或移除热钱包。' : '更换节点会让引擎重新启动（回到观察模式）。移除热钱包会从服务器删除私钥；链上的执行合约与钱包余额不受影响，服务器会记下合约地址（不含私钥），重新录入同一把私钥与收款地址时沿用它，不再部署。'} <a href={mevHref('deploy')}>查看迁移至独立 Reth 节点部署指南 →</a></p>
        </>}
  </section>;
}
