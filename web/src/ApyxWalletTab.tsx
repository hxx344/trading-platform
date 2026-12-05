// Apyx「热钱包与授权」页签（#/apyx/wallet，docs/apyx.md 第 6.3 节）。
// 专用以太坊主网热钱包录入/移除、自定义主网 RPC、有界 ERC-20 授权（仅官方 GPv2VaultRelayer）及 Binance STRCUSDT 就绪检查。
import { KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { APYX_DECIMALS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { confirmedDomainTrade, submitDomainTrade } from './domain-trade-requests.ts';
import { fmtDateTime } from './apyx-form.ts';
import { APYX_EXEC_BASE, formatRawToken, shortHex } from './apyx-exec-form.ts';
import { Callout, TableEmpty } from './StateViews.tsx';

export interface ApyxWalletTabProps {
  state: ApyxExecStateView;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
}

const isInsecureRemoteHttp = (): boolean =>
  typeof window !== 'undefined'
  && window.location.protocol === 'http:'
  && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

export function ApyxWalletTab({ state, onRefresh, onExpired }: ApyxWalletTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;
  const [privateKey, setPrivateKey] = useState('');
  const [rpcUrl, setRpcUrl] = useState('');
  const [newRpcUrl, setNewRpcUrl] = useState('');
  const [usdcApproveAmt, setUsdcApproveAmt] = useState(() => String(state.config.maxTotalUsdc));
  const [apxApproveAmt, setApxApproveAmt] = useState(() => String(Math.ceil(state.config.maxTotalUsdc * 1.25)));
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const setBusySync = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);

  const handleError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const handleSetupWallet = async () => {
    if (busyRef.current) return;
    if (!privateKey.trim()) {
      setNotice({ tone: 'error', text: '请输入 64 位以太坊热钱包私钥' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/setup`, {
        body: { privateKey: privateKey.trim(), ...(rpcUrl.trim() ? { rpcUrl: rpcUrl.trim() } : {}) },
        timeoutMs: 25_000,
      });
      setPrivateKey('');
      setRpcUrl('');
      setNotice({ tone: 'info', text: '专用以太坊主网热钱包已原子落盘（0o600）' });
      await onRefresh();
    } catch (error) {
      handleError(error, '录入热钱包失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleUpdateRpc = async () => {
    if (busyRef.current) return;
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/rpc`, { body: { rpcUrl: newRpcUrl.trim() || null }, timeoutMs: 25_000 });
      setNewRpcUrl('');
      setNotice({ tone: 'info', text: '以太坊主网 RPC 已更新' });
      await onRefresh();
    } catch (error) {
      handleError(error, '更新 RPC 失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleResetWallet = async () => {
    if (busyRef.current || !stateRef.current.wallet.address) return;
    const addr = stateRef.current.wallet.address;
    const ok = await dialog.confirm(
      `确认从服务器磁盘彻底删除热钱包 ${addr}？\n（删除后私钥不可恢复，请确保已自行备份；链上资产与已有授权不会自动撤销）`,
      { title: '移除热钱包', confirmLabel: '确认移除', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (stateRef.current.wallet.address !== addr) {
      setNotice({ tone: 'warning', text: '确认期间热钱包地址已变化，已取消移除' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/reset`, { body: { confirm: addr }, timeoutMs: 15_000 });
      setNotice({ tone: 'info', text: '热钱包已从磁盘删除' });
      await onRefresh();
    } catch (error) {
      handleError(error, '移除热钱包失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleApprove = async (token: 'USDC' | 'apxUSD', rawAmount: string) => {
    if (busyRef.current || !stateRef.current.wallet.address) return;
    const amount = rawAmount.trim();
    const maxDecimals = token === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd;
    if (!/^\d+(?:\.\d+)?$/.test(amount)) {
      setNotice({ tone: 'error', text: `${token} 授权额度须为非负十进制数字` });
      return;
    }
    const frac = amount.split('.')[1] ?? '';
    if (frac.length > maxDecimals) {
      setNotice({ tone: 'error', text: `${token} 授权额度小数位不能超过 ${maxDecimals} 位` });
      return;
    }
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0 || num > 1_000_000) {
      setNotice({ tone: 'error', text: `${token} 有界授权额度须介于 0 与 1,000,000 之间` });
      return;
    }
    const addr = stateRef.current.wallet.address;
    const snapRpcHost = stateRef.current.wallet.rpcHost;
    const isRevoke = num === 0;
    const ok = await dialog.confirm(
      isRevoke
        ? `确认在以太坊主网向官方 CoW VaultRelayer (${COW_CONTRACTS.vaultRelayer}) 撤销 ${token} 授权（额度归零）？\n此操作将消耗少量主网 ETH Gas。`
        : `确认在以太坊主网向官方 CoW VaultRelayer (${COW_CONTRACTS.vaultRelayer}) 授权 ${amount} ${token}？\n热钱包：${addr}\n节点：${snapRpcHost}\n仅支持有界授权，不会发起无限授权；将消耗少量主网 ETH Gas。`,
      {
        title: isRevoke ? `撤销 ${token} 授权` : `链上授权 ${token}`,
        confirmLabel: isRevoke ? '确认撤销' : '确认发送主网交易',
        cancelLabel: '取消',
        tone: isRevoke ? 'default' : 'danger',
      },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (stateRef.current.wallet.address !== addr || stateRef.current.wallet.rpcHost !== snapRpcHost) {
      setNotice({ tone: 'warning', text: '确认期间热钱包或 RPC 节点已变化，已中止授权，请重新核对' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'approve',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/wallet/approve`), {
          body: { requestId, token, amount, confirmWallet: addr },
          timeoutMs: 45_000,
        }),
        { accepts: () => true },
      );
      if (res.state === 'submitted') setNotice({ tone: 'info', text: `已发送 ${token} ${isRevoke ? '撤销授权' : `授权 ${amount}`} 主网交易，等待链上确认` });
      else if (res.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      await onRefresh();
    } catch (error) {
      handleError(error, '发送链上授权交易失败');
    } finally {
      setBusySync(false);
    }
  };

  const w = state.wallet;
  const oc = w.onchain;

  return <div className="apyx-body">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {w.error ? <Callout tone="error">热钱包加载异常：{w.error}</Callout> : null}
    {w.onchainError ? <Callout tone="warning">主网 RPC 读取提示：{w.onchainError}</Callout> : null}

    <div className="apyx-grid-2">
      <section className="apyx-card" aria-label="以太坊主网专用热钱包">
        <div className="apyx-card-head">
          <h3><KeyRound size={14} aria-hidden="true" /> 专用以太坊主网热钱包</h3>
          <span className={`apyx-pill ${w.configured ? 'ok' : 'warn'}`}>{w.configured ? '已配置（0o600）' : '未录入'}</span>
        </div>

        {!w.configured ? <>
          {isInsecureRemoteHttp() ? (
            <Callout tone="warning">当前为非本机明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
          ) : null}
          <p className="apyx-ref-foot">
            安全硬锁：仅用于以太坊主网（chainId=1）签名 <code>USDC ↔ apxUSD</code> CoW 限价单与授权官方 <code>GPv2VaultRelayer</code>，收款地址锁死为本钱包自身，且严格禁止与 ASTER / MEV 共用私钥。
          </p>
          <div className="apyx-field">
            <label htmlFor="apyx-pk-input">热钱包私钥（64 位 hex，绝不回显或入日志）</label>
            <input id="apyx-pk-input" type="password" autoComplete="off" value={privateKey} onChange={e => setPrivateKey(e.target.value)} placeholder="0x…" />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-rpc-input">自定义主网 RPC（可选，留空走公共节点；实盘建议自备 https 节点）</label>
            <input id="apyx-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet()}>
              保存专用热钱包
            </button>
          </div>
        </> : <>
          <dl className="apyx-kv-grid">
            <div><dt>热钱包地址</dt><dd className="apyx-mono">{w.address}</dd></div>
            <div><dt>主网 RPC 节点</dt><dd className="apyx-mono">{w.rpcHost}（{w.customRpc ? '自定义' : '公共默认'}）</dd></div>
            <div><dt>ETH Gas 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.ethWei, 18, 5)} ETH` : '读取中…'}</dd></div>
            <div><dt>最新区块 / Nonce</dt><dd className="num">{oc ? `#${oc.blockNumber} / ${oc.nonce}` : '—'}</dd></div>
            <div><dt>USDC 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
            <div><dt>apxUSD 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
            <div><dt>USDC → VaultRelayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
            <div><dt>apxUSD → VaultRelayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
          </dl>

          <div className="apyx-field">
            <label htmlFor="apyx-rpc-change">更换主网 RPC（留空提交则恢复公共默认节点）</label>
            <input id="apyx-rpc-change" type="text" value={newRpcUrl} onChange={e => setNewRpcUrl(e.target.value)} placeholder="https://..." />
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" disabled={busy} onClick={() => void handleUpdateRpc()}>更新节点</button>
            <button type="button" className="button danger" disabled={busy} onClick={() => void handleResetWallet()}>
              <Trash2 size={14} aria-hidden="true" /> 移除热钱包
            </button>
          </div>
        </>}
      </section>

      <section className="apyx-card" aria-label="CoW VaultRelayer 有界授权与 Binance 对冲账户">
        <div className="apyx-card-head">
          <h3><ShieldCheck size={14} aria-hidden="true" /> 有界链上授权 & Binance STRCUSDT 就绪</h3>
        </div>
        <p className="apyx-ref-foot">
          唯一允许授权的合约：<code>GPv2VaultRelayer = {COW_CONTRACTS.vaultRelayer}</code>。挂买单前须授权 USDC；平仓卖出前须授权 apxUSD。绝不发起无限授权。
        </p>

        <div className="apyx-subcard">
          <div className="apyx-field">
            <label htmlFor="apyx-app-usdc">USDC 授权上限（建议等于总仓位上限 ${state.config.maxTotalUsdc}）</label>
            <input id="apyx-app-usdc" type="text" value={usdcApproveAmt} onChange={e => setUsdcApproveAmt(e.target.value)} />
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button primary" disabled={busy || !w.configured} onClick={() => void handleApprove('USDC', usdcApproveAmt.trim())}>
              授权 USDC
            </button>
            <button type="button" className="button secondary" disabled={busy || !w.configured} onClick={() => void handleApprove('USDC', '0')}>
              撤销 USDC 授权 (0)
            </button>
          </div>
        </div>

        <div className="apyx-subcard">
          <div className="apyx-field">
            <label htmlFor="apyx-app-apx">apxUSD 授权上限（用于回归退出卖单）</label>
            <input id="apyx-app-apx" type="text" value={apxApproveAmt} onChange={e => setApxApproveAmt(e.target.value)} />
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button primary" disabled={busy || !w.configured} onClick={() => void handleApprove('apxUSD', apxApproveAmt.trim())}>
              授权 apxUSD
            </button>
            <button type="button" className="button secondary" disabled={busy || !w.configured} onClick={() => void handleApprove('apxUSD', '0')}>
              撤销 apxUSD 授权 (0)
            </button>
          </div>
        </div>

        <dl className="apyx-kv-grid">
          <div><dt>复用 Binance 账户（oil）</dt><dd className="apyx-mono">{state.binance.configured ? `#${state.binance.accountId} (${state.binance.accountMode})` : '未配置'}</dd></div>
          <div><dt>对冲标的 / L205 状态</dt><dd>{state.binance.l205BlockedReason ? <span className="apyx-pill err">冲突</span> : <span className="apyx-pill ok">就绪 ({state.binance.symbol})</span>}</dd></div>
          <div><dt>STRCUSDT 步长 / 最小量</dt><dd className="num">{state.binance.rules ? `${state.binance.rules.qtyStep} / min ${state.binance.rules.minQty} ($${state.binance.rules.minNotional})` : '启动预检时读取'}</dd></div>
          <div><dt>STRCUSDT 实时盘口</dt><dd className="num">{state.binance.book ? `${state.binance.book.bid} / ${state.binance.book.ask} (${state.binance.book.spreadBps}bp)` : '—'}</dd></div>
        </dl>
      </section>
    </div>

    <section className="apyx-card" aria-label="主网授权交易记录">
      <div className="apyx-card-head">
        <h3>以太坊主网授权交易回执（按规范块哈希核实，L213）</h3>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>时间 / TxHash</th>
              <th>代币</th>
              <th className="num">授权额度</th>
              <th className="num">Nonce</th>
              <th>状态</th>
              <th className="num">区块</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {w.recentApproves.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>暂无主网授权交易</TableEmpty></td></tr>
            ) : w.recentApproves.map(tx => (
              <tr key={tx.txHash}>
                <td>
                  <span className="apyx-mono">{shortHex(tx.txHash, 10, 6)}</span>
                  <small className="apyx-cell-sub">{fmtDateTime(tx.createdAt)}</small>
                </td>
                <td>{tx.token}</td>
                <td className="num">{formatRawToken(tx.amountRaw, tx.token === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, 2)}</td>
                <td className="num">{tx.nonce}</td>
                <td><span className={`apyx-pill ${tx.status === 'confirmed' ? 'ok' : tx.status === 'sent' || tx.status === 'prepared' ? 'warn' : 'err'}`}>{tx.status}</span></td>
                <td className="num">{tx.blockNumber ?? '—'}</td>
                <td>{tx.error ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  </div>;
}
