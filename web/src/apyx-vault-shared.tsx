// Apyx 冷钱包操作台、独立只读 RPC 核验、Safe/Calldata 导出与受保护交易请求的共用 Hook 与 UI 组件（零内联样式，守 CSP）。
import {
  CheckCircle2, Circle, Download, ExternalLink, LoaderCircle, Send, Unlock, Upload, Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { APYX_CONTRACTS } from '../../src/apyx/contracts.ts';
import type { ApyxAutoResumeView } from '../../src/apyx/exec-types.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { confirmedDomainTrade, submitDomainTrade, type ScopedTradeStop } from './domain-trade-requests.ts';
import { readProfileJsonFile } from './apyx-browser-utils.ts';
import { etherscanTxUrl, isZeroEthAddress, shortHex } from './apyx-exec-form.ts';
import {
  chainIdLabel, clearPendingBrowserTx, connectBrowserWallet, discoverBrowserWallets,
  fetchBrowserTxReceiptOnce, formatBrowserWalletError, READONLY_MAINNET_RPC_PRESETS,
  readBrowserWalletState, readOnchainEthBalanceWei, readPendingBrowserTx, savePendingBrowserTx,
  switchToEthereumMainnet, waitForBrowserTxReceipt,
  type BrowserTxReceipt, type BrowserWalletConnection, type DiscoveredBrowserWallet, type Eip1193Provider,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

export type ApyxNotice = { tone: 'info' | 'warning' | 'error'; text: string; suggestOffline?: boolean };
export type PendingTxState = { txHash: string; label: string; status: 'pending' | 'confirmed' | 'reverted' };
export interface ApyxDomainTradeOpts<T> { targetKey?: string; reviewEvidence?: string; accepts: (reply: T) => boolean; stop?: ScopedTradeStop }

export function useCopyTag(onCopy: (text: string) => Promise<boolean>) {
  const [copiedTag, setCopiedTag] = useState<string | null>(null);
  const handleCopyTag = async (tag: string, text: string) => {
    const ok = await onCopy(text);
    setCopiedTag(ok ? tag : `${tag}-fail`);
    window.setTimeout(() => setCopiedTag(cur => (cur === tag || cur === `${tag}-fail` ? null : cur)), 2_500);
  };
  return { copiedTag, handleCopyTag };
}

export function useBrowserWalletSession(opts: {
  busyRef: { current: string | null }; setBusySync: (next: string | null) => void; setNotice: (next: ApyxNotice | null) => void;
  onProviderChanged?: (wallet: DiscoveredBrowserWallet | null) => void; onAccountOrChainChanged?: () => void;
  connectErrorFallback: string; switchSuccessText: string;
}) {
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState('');
  const [walletConn, setWalletConn] = useState<BrowserWalletConnection | null>(null);
  const activeWallet = wallets.find(item => item.id === selectedWalletId) ?? wallets[0] ?? null;
  const onProvRef = useRef(opts.onProviderChanged); onProvRef.current = opts.onProviderChanged;
  const onChgRef = useRef(opts.onAccountOrChainChanged); onChgRef.current = opts.onAccountOrChainChanged;

  useEffect(() => discoverBrowserWallets(found => {
    setWallets(found);
    setSelectedWalletId(prev => (prev && found.some(item => item.id === prev) ? prev : (found[0]?.id ?? '')));
  }), []);

  useEffect(() => {
    setWalletConn(null);
    onProvRef.current?.(activeWallet);
    if (!activeWallet) return;
    let alive = true;
    const readConn = () => {
      void readBrowserWalletState(activeWallet.provider).then(c => { if (alive) setWalletConn(c); }).catch(() => { if (alive) setWalletConn(null); });
    };
    readConn();
    const onChanged = () => { onChgRef.current?.(); readConn(); };
    activeWallet.provider.on?.('accountsChanged', onChanged);
    activeWallet.provider.on?.('chainChanged', onChanged);
    return () => {
      alive = false;
      activeWallet.provider.removeListener?.('accountsChanged', onChanged);
      activeWallet.provider.removeListener?.('chainChanged', onChanged);
    };
  }, [activeWallet?.provider]); // Renaming the same provider leaves the session intact.

  const runWalletOp = async (key: string, fn: (w: DiscoveredBrowserWallet) => Promise<void>, fallback: string) => {
    if (!activeWallet || opts.busyRef.current) return;
    opts.setBusySync(key);
    opts.setNotice(null);
    try { await fn(activeWallet); } catch (error) {
      opts.setNotice({ tone: 'error', text: formatBrowserWalletError(error, fallback) });
    } finally { opts.setBusySync(null); }
  };

  const handleConnectWallet = () => runWalletOp('connect', async w => {
    const conn = await connectBrowserWallet(w.provider);
    setWalletConn(conn);
    opts.setNotice({ tone: 'info', text: `已连接 ${w.name}（${shortHex(conn.address, 8, 6)}）` });
  }, opts.connectErrorFallback);

  const handleSwitchMainnet = () => runWalletOp('switch-chain', async w => {
    await switchToEthereumMainnet(w.provider);
    setWalletConn(await readBrowserWalletState(w.provider));
    opts.setNotice({ tone: 'info', text: opts.switchSuccessText });
  }, '切换网络失败');

  return { wallets, selectedWalletId, setSelectedWalletId, walletConn, setWalletConn, activeWallet, handleConnectWallet, handleSwitchMainnet };
}
export type BrowserWalletSession = ReturnType<typeof useBrowserWalletSession>;

export function usePendingTxTracker(opts: {
  storageVaultAddr: string; getLiveVaultAddr: () => string; namespace?: string;
  activeWallet: DiscoveredBrowserWallet | null; walletConn: BrowserWalletConnection | null;
  busyRef: { current: string | null }; setBusySync: (next: string | null) => void; setNotice: (next: ApyxNotice | null) => void;
  stillPendingMessage: string; checkErrorFallback: string; waitTimeoutFallback: string;
  onSettled: (receipt: BrowserTxReceipt, label: string, signal: AbortSignal) => Promise<void>;
}) {
  const [pendingTx, setPendingTx] = useState<PendingTxState | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const checkAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const saved = opts.storageVaultAddr ? readPendingBrowserTx({ kind: 'owner_action', vaultAddress: opts.storageVaultAddr }, opts.namespace) : null;
    setPendingTx(saved?.txHash ? { txHash: saved.txHash, label: saved.label, status: 'pending' } : null);
    return () => { pollAbortRef.current?.abort(); checkAbortRef.current?.abort(); };
  }, [opts.storageVaultAddr, opts.namespace]);

  const checkPendingTxReceipt = async (silent = false) => {
    const snapVault = opts.getLiveVaultAddr();
    if (!pendingTx || pendingTx.status !== 'pending' || !opts.activeWallet || opts.busyRef.current) return;
    const { txHash: txHashSnap, label: labelSnap } = pendingTx;
    checkAbortRef.current?.abort();
    const ctrl = new AbortController();
    checkAbortRef.current = ctrl;
    if (!silent) opts.setBusySync('check-receipt');
    try {
      const receipt = await fetchBrowserTxReceiptOnce(opts.activeWallet.provider, txHashSnap, { timeoutMs: 12_000, signal: ctrl.signal });
      if (ctrl.signal.aborted || opts.getLiveVaultAddr() !== snapVault) return;
      if (!receipt) { if (!silent) opts.setNotice({ tone: 'info', text: opts.stillPendingMessage }); return; }
      clearPendingBrowserTx(opts.namespace);
      setPendingTx({ txHash: txHashSnap, label: labelSnap, status: receipt.status });
      await opts.onSettled(receipt, labelSnap, ctrl.signal);
    } catch (error) {
      if (!silent && !ctrl.signal.aborted) opts.setNotice({ tone: 'warning', text: formatBrowserWalletError(error, opts.checkErrorFallback) });
    } finally { if (!silent) opts.setBusySync(null); }
  };

  useEffect(() => {
    if (!pendingTx || pendingTx.status !== 'pending' || !opts.activeWallet || !opts.walletConn?.isMainnet || opts.busyRef.current) return;
    void checkPendingTxReceipt(true);
  }, [pendingTx?.txHash, opts.activeWallet, opts.walletConn?.address, opts.walletConn?.chainIdHex]);

  const dismissPendingTx = () => {
    pollAbortRef.current?.abort();
    checkAbortRef.current?.abort();
    clearPendingBrowserTx(opts.namespace);
    setPendingTx(null);
  };

  const trackAndWaitSentTx = async (params: {
    provider: Eip1193Provider; sent: { txHash: string; from: string }; title: string;
    vaultAddress: string | undefined; sentNoticeText: string; onBroadcast?: () => void;
  }) => {
    const { provider, sent, title, vaultAddress, sentNoticeText, onBroadcast } = params;
    checkAbortRef.current?.abort();
    onBroadcast?.();
    savePendingBrowserTx({ txHash: sent.txHash, kind: 'owner_action', label: title, from: sent.from, startedAt: Date.now(), vaultAddress }, opts.namespace);
    setPendingTx({ txHash: sent.txHash, label: title, status: 'pending' });
    opts.setNotice({ tone: 'info', text: sentNoticeText });
    pollAbortRef.current?.abort();
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    try {
      const receipt = await waitForBrowserTxReceipt(provider, sent.txHash, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      clearPendingBrowserTx(opts.namespace);
      setPendingTx({ txHash: sent.txHash, label: title, status: receipt.status });
      await opts.onSettled(receipt, title, ctrl.signal);
    } catch (pollErr) {
      if (!ctrl.signal.aborted) opts.setNotice({ tone: 'warning', text: pollErr instanceof Error ? pollErr.message : opts.waitTimeoutFallback });
    }
  };

  return { pendingTx, checkPendingTxReceipt, dismissPendingTx, trackAndWaitSentTx };
}
export type PendingTxTracker = ReturnType<typeof usePendingTxTracker>;

export async function resolveQuickWithdrawEthWei(opts: {
  isEthAll: boolean; provider: Eip1193Provider | null; vaultAddr: string;
  busyKey: string; setBusySync: (next: string | null) => void; busyRef: { current: string | null };
  isAlive: () => boolean; setNotice: (next: ApyxNotice | null) => void;
}): Promise<{ ok: true; ethWei: string | null } | { ok: false }> {
  if (!opts.isEthAll) return { ok: true, ethWei: null };
  if (!opts.provider || !opts.vaultAddr) {
    opts.setNotice({
      tone: 'error',
      text: '提取全部 ETH 须连接浏览器钱包或通过独立只读主网 RPC 读取链上余额（不采信后端快照）；无独立节点时请取消勾选「提取全部」并手动填写数量',
    });
    return { ok: false };
  }
  opts.setBusySync(opts.busyKey);
  try {
    const ethWei = await readOnchainEthBalanceWei(opts.provider, opts.vaultAddr);
    opts.setBusySync(null);
    return !opts.isAlive() || opts.busyRef.current ? { ok: false } : { ok: true, ethWei };
  } catch (error) {
    opts.setBusySync(null);
    if (opts.isAlive()) opts.setNotice({ tone: 'error', text: formatBrowserWalletError(error, '从独立节点读取金库 ETH 余额失败') });
    return { ok: false };
  }
}

/** P1 #2：仅在恢复类操作遭遇网络/5xx/超时故障时降级到纯本地编码；绝不吞掉 401、4xx 或篡改校验报错。 */
export async function fetchCalldataWithRecoveryFallback<TCall>(opts: {
  endpoint: string; body: unknown; local: TCall; isRecovery: boolean; bypassBackend: boolean;
  verify: (local: TCall, remote: unknown) => TCall;
  isRecoveryOutage?: (err: unknown) => boolean;
  onBackendError?: (err: unknown) => unknown;
  onVerifyError?: (err: unknown) => unknown;
}): Promise<{ call: TCall; localEmergencyBypass: boolean }> {
  if (opts.bypassBackend) return { call: opts.local, localEmergencyBypass: true };
  let remoteRes: unknown;
  try {
    remoteRes = await api<unknown>(opts.endpoint, { body: opts.body, timeoutMs: 25_000 });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) throw err;
    const isTimeoutErr = typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'TimeoutError';
    const outage = opts.isRecoveryOutage
      ? opts.isRecoveryOutage(err)
      : (opts.isRecovery && (err instanceof TypeError || isTimeoutErr || (err instanceof ApiError && err.status >= 500)));
    if (outage) {
      return { call: opts.local, localEmergencyBypass: true };
    }
    if (opts.onBackendError && (err instanceof TypeError || isTimeoutErr || (err instanceof ApiError && err.status >= 400))) {
      throw opts.onBackendError(err);
    }
    throw err;
  }
  try {
    return { call: opts.verify(opts.local, remoteRes), localEmergencyBypass: false };
  } catch (err) {
    if (opts.onVerifyError) throw opts.onVerifyError(err);
    throw err;
  }
}

/** 每次签名前一律实时重读钱包当前账号与链号并确保主网（绝不复用过期缓存）。 */
export async function connectAndEnsureMainnet(
  provider: Eip1193Provider,
  setWalletConn: (conn: BrowserWalletConnection | null) => void,
): Promise<BrowserWalletConnection> {
  let conn = (await readBrowserWalletState(provider)) ?? (await connectBrowserWallet(provider));
  setWalletConn(conn);
  if (!conn.isMainnet) {
    await switchToEthereumMainnet(provider);
    conn = (await readBrowserWalletState(provider)) ?? (await connectBrowserWallet(provider));
    setWalletConn(conn);
  }
  return conn;
}

export function validateColdWalletSender(opts: {
  connectedAddress: string; requiredFrom: string; requirePendingOwner?: boolean;
  rejectCandidates: readonly (string | null | undefined)[];
  notPendingOwnerMsg: string; notOwnerMsg: string; hotWalletRejectMsg: string;
}): string[] {
  if (opts.connectedAddress !== opts.requiredFrom.toLowerCase()) {
    throw new Error(opts.requirePendingOwner ? opts.notPendingOwnerMsg : opts.notOwnerMsg);
  }
  const rejectList = opts.rejectCandidates.map(a => (typeof a === 'string' ? a.trim() : '')).filter(a => Boolean(a && !isZeroEthAddress(a)));
  if (rejectList.some(a => a.toLowerCase() === opts.connectedAddress)) throw new Error(opts.hotWalletRejectMsg);
  return rejectList;
}

/** 通用 Apyx 编号交易写操作封装（统一 busy、notice、401 过期、submitted/recovered 收敛与刷新）。 */
export async function runApyxDomainTrade<TState, TBusy>(opts: {
  busyKey: TBusy; idleBusy: TBusy; setBusySync: (next: TBusy) => void; setNotice: (next: ApyxNotice | null) => void;
  onExpired: () => void; onRefresh: () => Promise<void>; onCommit?: (next: TState) => void;
  op: string; path: `/api/${string}`; body: (requestId: string) => unknown; timeoutMs: number;
  tradeOpts: ApyxDomainTradeOpts<TState>;
  onSubmitted?: (value: TState) => ApyxNotice | void | Promise<ApyxNotice | void>;
  onRecovered?: (requestId: string) => Promise<void> | void;
  errorFallback: string;
}): Promise<void> {
  opts.setBusySync(opts.busyKey);
  opts.setNotice(null);
  try {
    const res = await submitDomainTrade<TState>(
      'apyx', opts.op,
      requestId => api<TState>(tradeRequestWritePath(opts.path), { body: opts.body(requestId), timeoutMs: opts.timeoutMs }),
      opts.tradeOpts,
    );
    if (res.state === 'submitted') {
      opts.onCommit?.(res.value);
      const custom = await opts.onSubmitted?.(res.value);
      if (custom) opts.setNotice(custom);
    } else if (res.state === 'recovered') {
      if (opts.onRecovered) await opts.onRecovered(res.requestId);
      else opts.setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
    }
    await opts.onRefresh();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) { opts.onExpired(); return; }
    opts.setNotice({ tone: 'error', text: error instanceof Error ? error.message : opts.errorFallback });
  } finally { opts.setBusySync(opts.idleBusy); }
}

// ---- 共用 UI 组件 ----

export function AutoResumeCallout(p: {
  autoResume: ApyxAutoResumeView | null | undefined; dismissedAt: number | null;
  onDismiss: (at: number | null) => void; canceling: boolean; onCancel: () => void;
  labels: { pending: string; resumed: string; blocked: string };
}) {
  const ar = p.autoResume;
  if (!ar) return null;
  if (ar.state === 'pending') {
    return <Callout tone="info" action={{ label: p.canceling ? '取消中…' : '取消自动恢复', onClick: p.onCancel }}>
      <strong>{p.labels.pending}</strong>{ar.message}{ar.lastError ? `（最近未就绪：${ar.lastError}）` : ''}
    </Callout>;
  }
  if ((ar.state === 'resumed' || ar.state === 'blocked') && ar.at !== p.dismissedAt) {
    return <Callout tone={ar.state === 'resumed' ? 'info' : 'warning'} action={{ label: '知道了', onClick: () => p.onDismiss(ar.at) }}>
      <strong>{ar.state === 'resumed' ? p.labels.resumed : p.labels.blocked}</strong>{ar.message}
    </Callout>;
  }
  return null;
}

export function VaultChecklistCard(p: {
  title: string; badge?: string; headerRight?: ReactNode; steps: readonly { id: string; title: string; done: boolean; detail: string }[];
  doneLabel: string; iconSize: number; detailTag?: 'p' | 'small'; icon: ReactNode;
}) {
  return <section className="apyx-card" aria-label="开跑前 3 步检查清单">
    <div className="apyx-card-head">
      <h3>{p.icon} {p.title}</h3>
      {p.badge ? <span className="apyx-pill info">{p.badge}</span> : null}
      {p.headerRight}
    </div>
    <div className="apyx-checklist">
      {p.steps.map(step => (
        <div key={step.id} className={`apyx-check-step${step.done ? ' done' : ''}`}>
          <div className="apyx-check-step-head">
            {step.done ? <CheckCircle2 size={p.iconSize} className={p.detailTag === 'p' ? 'apyx-num-ok' : undefined} aria-hidden="true" /> : <Circle size={p.iconSize} aria-hidden="true" />}
            <strong>{step.title}</strong>
            <span className={`apyx-pill ${step.done ? 'ok' : 'warn'}`}>{step.done ? p.doneLabel : '待完成'}</span>
          </div>
          {p.detailTag === 'small' ? <small className="apyx-ref-foot">{step.detail}</small> : <p className="apyx-ref-foot">{step.detail}</p>}
        </div>
      ))}
    </div>
  </section>;
}

export function VaultPausedBanner(p: {
  cardClassName: string; icon: ReactNode; pillText: string; description: ReactNode;
  walletDisabled: boolean; walletTitle?: string; walletLabel: string; walletIcon?: ReactNode;
  onWalletUnpause: () => void; safeDisabled: boolean; safeTitle?: string; onSafeUnpause: () => void;
}) {
  return <section className={p.cardClassName} aria-label="金库已链上锁定">
    <div className="apyx-card-head"><h3>{p.icon} 金库已锁定</h3><span className="apyx-pill err">{p.pillText}</span></div>
    <p className="apyx-ref-foot">{p.description}</p>
    <div className="apyx-btn-row">
      <button type="button" className="button primary" disabled={p.walletDisabled} title={p.walletTitle} onClick={p.onWalletUnpause}>
        {p.walletIcon ?? <Unlock size={14} aria-hidden="true" />}{p.walletLabel}
      </button>
      <button type="button" className="button secondary" disabled={p.safeDisabled} title={p.safeTitle} onClick={p.onSafeUnpause}>
        <Download size={14} aria-hidden="true" /> 导出 Safe JSON
      </button>
    </div>
  </section>;
}

export function VaultWalletConnectionBar(p: {
  variant: 'cow' | 'fl'; ariaLabel: string; session: BrowserWalletSession;
  ownerAddr: string; ownerMatches: boolean; busy: string | null; walletExtra?: ReactNode;
  readOnly: {
    statusTone: 'ok' | 'warn'; statusText: string; actions?: ReactNode; footnote: ReactNode;
    rpcUrl: string; setRpcUrl: (url: string) => void; onVerify: (overrideUrl?: string) => void;
    verifyContent: ReactNode; error: string | null;
  };
}) {
  const { wallets, selectedWalletId, setSelectedWalletId, activeWallet, walletConn, handleConnectWallet, handleSwitchMainnet } = p.session;
  const ro = p.readOnly;
  return <div className="apyx-wallet-bar" role="region" aria-label={p.ariaLabel}>
    {p.variant === 'fl' ? <Wallet size={15} aria-hidden="true" /> : null}
    {wallets.length > 0 ? <>
      {wallets.length > 1 ? (
        <select className="apyx-wallet-select" aria-label="选择浏览器钱包" value={selectedWalletId} disabled={p.busy !== null} onChange={e => setSelectedWalletId(e.target.value)}>
          {wallets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      ) : p.variant === 'fl' ? <strong>{activeWallet?.name}</strong> : null}
      {p.variant === 'cow' ? (
        !walletConn ? (
          <button type="button" className="button primary" disabled={p.busy !== null} onClick={() => void handleConnectWallet()}>
            {p.busy === 'connect' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wallet size={14} aria-hidden="true" />}
            连接 {activeWallet?.name ?? '浏览器钱包'}
          </button>
        ) : <>
          <span className="apyx-pill info">{activeWallet?.name ?? '钱包'} · {shortHex(walletConn.address, 8, 6)}</span>
          <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'err'}`}>{chainIdLabel(walletConn.chainIdHex)}</span>
          {p.ownerAddr ? <span className={`apyx-pill ${p.ownerMatches ? 'ok' : 'warn'}`}>{p.ownerMatches ? '是金库 Owner' : `非金库 Owner（应为 ${shortHex(p.ownerAddr, 6, 4)}）`}</span> : null}
          {!walletConn.isMainnet ? <button type="button" className="button secondary" disabled={p.busy !== null} onClick={() => void handleSwitchMainnet()}>切换到以太坊主网</button> : null}
        </>
      ) : <>
        {walletConn ? <>
          <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'err'}`}>{chainIdLabel(walletConn.chainIdHex)}</span>
          <span className={`apyx-pill ${p.ownerMatches ? 'ok' : 'warn'}`}>{shortHex(walletConn.address, 6, 4)} {p.ownerMatches ? '（Owner 匹配）' : '（非 Owner，仅可注资）'}</span>
          {!walletConn.isMainnet ? <button type="button" className="apyx-seg-btn" disabled={p.busy !== null} onClick={() => void handleSwitchMainnet()}>切以太坊主网</button> : null}
        </> : <button type="button" className="button secondary" disabled={p.busy !== null} onClick={() => void handleConnectWallet()}>连接冷钱包</button>}
        {p.walletExtra}
      </>}
    </> : (
      <div className="apyx-stack">
        <div className="apyx-pill-row"><span className={`apyx-pill ${ro.statusTone}`}>{ro.statusText}</span>{ro.actions}</div>
        <p className="apyx-ref-foot">{ro.footnote}</p>
        <div className="apyx-inline-form">
          <select aria-label="选择独立只读以太坊主网 RPC 预设" value={ro.rpcUrl} disabled={p.busy !== null} onChange={e => ro.setRpcUrl(e.target.value)}>
            {READONLY_MAINNET_RPC_PRESETS.map(preset => <option key={preset.url} value={preset.url}>{preset.label}（{new URL(preset.url).host}）</option>)}
          </select>
          <button type="button" className="button secondary" disabled={p.busy !== null || !ro.rpcUrl.trim()} onClick={() => ro.onVerify()}>{ro.verifyContent}</button>
        </div>
        <div className="apyx-preset-row">
          {READONLY_MAINNET_RPC_PRESETS.map(preset => (
            <button key={preset.url} type="button" className="apyx-seg-btn" disabled={p.busy !== null} onClick={() => { ro.setRpcUrl(preset.url); ro.onVerify(preset.url); }}>{preset.label}</button>
          ))}
        </div>
        {ro.error ? <p className="apyx-num-err" role="status">{ro.error}</p> : null}
      </div>
    )}
  </div>;
}

export function OfflineEmergencyBanner(p: {
  effectiveOffline: boolean; canToggleOffline: boolean; toggleDisabled: boolean; onToggleOffline: () => void;
  offlineText: string; degradedText: string; pauseWalletDisabled: boolean; pauseWalletTitle?: string;
  onPauseWallet: () => void; pauseSafeDisabled: boolean; onPauseSafe: () => void;
}) {
  return <Callout tone="warning">
    <div className="apyx-stack">
      <span>{p.effectiveOffline ? p.offlineText : p.degradedText}</span>
      <div className="apyx-btn-row">
        {p.canToggleOffline ? <button type="button" className="apyx-seg-btn" disabled={p.toggleDisabled} onClick={p.onToggleOffline}>{p.effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}</button> : null}
        <button type="button" className="button secondary" disabled={p.pauseWalletDisabled} title={p.pauseWalletTitle} onClick={p.onPauseWallet}>钱包应急暂停 (pause)</button>
        <button type="button" className="apyx-seg-btn" disabled={p.pauseSafeDisabled} onClick={p.onPauseSafe}>导出 pause Safe JSON</button>
      </div>
    </div>
  </Callout>;
}

export function PendingTxBanner(p: {
  tracker: PendingTxTracker; variant: 'cow' | 'fl'; showCheckButton: boolean; checkDisabled: boolean; checkLabel: string;
}) {
  const tx = p.tracker.pendingTx;
  if (!tx) return null;
  const link = <a href={etherscanTxUrl(tx.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">{shortHex(tx.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" /></a>;
  const btns = <>
    {p.showCheckButton ? <button type="button" className="apyx-seg-btn" disabled={p.checkDisabled} onClick={() => void p.tracker.checkPendingTxReceipt(false)}>{p.checkLabel}</button> : null}
    <button type="button" className="apyx-seg-btn" onClick={p.tracker.dismissPendingTx}>关闭跟踪</button>
  </>;
  return <Callout tone={tx.status === 'reverted' ? 'error' : 'info'}>
    {p.variant === 'fl' ? (
      <div className="apyx-inline-dd">
        <span>{tx.status === 'pending' ? '等待主网确认：' : tx.status === 'confirmed' ? '已确认：' : '链上回滚：'}<strong>{tx.label}</strong> {link}</span>
        {btns}
      </div>
    ) : <>
      <div><strong>{tx.label}：</strong>{tx.status === 'pending' ? '等待链上确认…' : tx.status === 'confirmed' ? '已确认' : '执行失败 (reverted)'} {link}</div>
      <div className="apyx-btn-row">{btns}</div>
    </>}
  </Callout>;
}

export function ProfileJsonFileButton(p: { label: string; disabled?: boolean; onApply: (content: string) => void; onError: (message: string) => void }) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  return <div className="apyx-btn-row">
    <input ref={fileRef} type="file" accept=".json,application/json" className="visually-hidden" onChange={e => { void readProfileJsonFile(e.target.files?.[0], p.onApply, p.onError); e.target.value = ''; }} />
    <button type="button" className="button secondary" disabled={p.disabled} onClick={() => fileRef.current?.click()}><Upload size={14} aria-hidden="true" /> {p.label}</button>
  </div>;
}

export function WalletSafeActionRow(p: {
  walletDisabled: boolean; walletTitle?: string; walletLabel?: string; walletButtonClass?: string; onWallet: () => void;
  safeDisabled: boolean; safeTitle?: string; safeLabel?: string; safeButtonClass?: string; safeIcon?: boolean; onSafe: () => void;
}) {
  return <div className="apyx-btn-row">
    <button type="button" className={p.walletButtonClass ?? 'button primary'} disabled={p.walletDisabled} title={p.walletTitle} onClick={p.onWallet}>
      <Send size={13} aria-hidden="true" /> {p.walletLabel ?? '钱包直签'}
    </button>
    <button type="button" className={p.safeButtonClass ?? 'button secondary'} disabled={p.safeDisabled} title={p.safeTitle} onClick={p.onSafe}>
      {(p.safeIcon ?? true) ? <><Download size={13} aria-hidden="true" /> </> : null}{p.safeLabel ?? 'Safe JSON'}
    </button>
  </div>;
}

export function CommonAdvOwnerActionFields(p: {
  action: string; newOperator: string; newOwner: string; tokenAddress: string; to: string; amountRaw: string; amountWei: string;
  onChange: (patch: Partial<{ newOperator: string; newOwner: string; tokenAddress: string; to: string; amountRaw: string; amountWei: string }>) => void;
  variant: 'cow' | 'fl';
}) {
  const isCow = p.variant === 'cow';
  return <>
    {p.action === 'setOperator' ? (
      <div className="apyx-field apyx-field-span-2">
        <label htmlFor={isCow ? 'apyx-adv-newop' : undefined}>{isCow ? '新 Operator 地址（填 0x000…0 撤销热钱包权限）' : '新 Operator 地址（填 0x0000…0000 吊销热钱包权限）'}</label>
        <input id={isCow ? 'apyx-adv-newop' : undefined} type="text" value={p.newOperator} onChange={e => p.onChange({ newOperator: e.target.value })} placeholder={isCow ? '0x…' : undefined} />
      </div>
    ) : null}
    {p.action === 'transferOwnership' ? (
      <div className="apyx-field apyx-field-span-2">
        <label htmlFor={isCow ? 'apyx-adv-newowner' : undefined}>{isCow ? '新 Owner 地址（新 Owner 需再调用 acceptOwnership 确认）' : '新冷钱包 Owner 地址'}</label>
        <input id={isCow ? 'apyx-adv-newowner' : undefined} type="text" value={p.newOwner} onChange={e => p.onChange({ newOwner: e.target.value })} placeholder={isCow ? '0x…' : undefined} />
      </div>
    ) : null}
    {(p.action === 'withdrawToken' || p.action === 'rescueERC20') ? <>
      <div className="apyx-field">
        <label htmlFor={isCow ? 'apyx-adv-taddr' : undefined}>{isCow ? '代币合约地址' : 'ERC-20 代币合约地址'}</label>
        <input id={isCow ? 'apyx-adv-taddr' : undefined} type="text" value={p.tokenAddress} onChange={e => p.onChange({ tokenAddress: e.target.value })} />
        {isCow ? <div className="apyx-preset-row">
          <button type="button" className="apyx-seg-btn" onClick={() => p.onChange({ tokenAddress: APYX_CONTRACTS.usdc })}>USDC</button>
          <button type="button" className="apyx-seg-btn" onClick={() => p.onChange({ tokenAddress: APYX_CONTRACTS.apxUsd })}>apxUSD</button>
          <button type="button" className="apyx-seg-btn" onClick={() => p.onChange({ tokenAddress: APYX_CONTRACTS.apyUsd })}>apyUSD</button>
        </div> : null}
      </div>
      <div className="apyx-field"><label htmlFor={isCow ? 'apyx-adv-to' : undefined}>{isCow ? '接收地址' : '接收地址 to'}</label><input id={isCow ? 'apyx-adv-to' : undefined} type="text" value={p.to} onChange={e => p.onChange({ to: e.target.value })} /></div>
      {p.action === 'withdrawToken' ? <div className="apyx-field"><label htmlFor={isCow ? 'apyx-adv-raw' : undefined}>{isCow ? '数量（最小单位）' : '最小单位整数 amountRaw'}</label><input id={isCow ? 'apyx-adv-raw' : undefined} type="text" value={p.amountRaw} onChange={e => p.onChange({ amountRaw: e.target.value })} /></div> : null}
    </> : null}
    {p.action === 'withdrawETH' ? <>
      <div className="apyx-field"><label htmlFor={isCow ? 'apyx-adv-ethto' : undefined}>{isCow ? '接收地址' : '接收地址 to'}</label><input id={isCow ? 'apyx-adv-ethto' : undefined} type="text" value={p.to} onChange={e => p.onChange({ to: e.target.value })} /></div>
      <div className="apyx-field"><label htmlFor={isCow ? 'apyx-adv-wei' : undefined}>{isCow ? '数量（wei）' : '数量（Wei 整数）'}</label><input id={isCow ? 'apyx-adv-wei' : undefined} type="text" value={p.amountWei} onChange={e => p.onChange({ amountWei: e.target.value })} /></div>
    </> : null}
  </>;
}

export function SafeCalldataExportDrawer(p: {
  ariaLabel?: string; title?: string; subtitle?: string; headerRight?: ReactNode;
  unverifiedOfflineWarning?: string | null; extraNotice?: ReactNode; warnings?: readonly string[];
  kvItems?: readonly { label: string; value: string }[]; descriptionText?: string; actionsRow?: ReactNode; codeText: string;
}) {
  const inner = <>
    {p.title ? <div className="apyx-subcard-head">
      {p.subtitle ? <div><h3>{p.title}</h3><span className="apyx-mono-sub">{p.subtitle}</span></div> : <h3>{p.title}</h3>}
      {p.headerRight}
    </div> : null}
    {p.unverifiedOfflineWarning ? <Callout tone="warning">{p.unverifiedOfflineWarning}</Callout> : null}
    {p.extraNotice}
    {p.warnings?.map((warn, idx) => <Callout key={idx} tone="warning">{warn}</Callout>)}
    {p.kvItems?.length ? <dl className="apyx-kv-grid">{p.kvItems.map(item => <div key={item.label}><dt>{item.label}</dt><dd className="apyx-mono">{item.value}</dd></div>)}</dl> : null}
    {p.descriptionText ? <p className="apyx-ref-foot"><strong>说明：</strong>{p.descriptionText}</p> : null}
    {p.actionsRow}
    <pre className="apyx-code-block">{p.codeText}</pre>
  </>;
  return p.title ? <div className="apyx-subcard" aria-label={p.ariaLabel}>{inner}</div> : inner;
}
