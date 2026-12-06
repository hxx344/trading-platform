// Apyx ERC-1271 代理金库「极简冷钱包 Owner 操作台」（#/apyx/wallet 已就绪态）。
// 替代原有 14 项底层 Calldata 下拉框：
// 1) 开跑前 3 步检查清单（合约就绪 → 转入 USDC → 授权 CoW）；
// 2) 浏览器钱包（MetaMask / Rabby / OKX / 硬件钱包插件）一键直签 + Safe Transaction Builder JSON 一键导出双通道；
// 3) 3 张高频人话操作卡（授权 CoW、向金库转入 USDC、提取金库资金，全部人类可读数字，零 1e6/1e18/wei 心算）；
// 4) 暂停锁定态醒目一键 unpause；低频专家管理与完整 14 项 Calldata 生成器收进折叠区。
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  Circle,
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
  Send,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Unlock,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import type { VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { api, ApiError } from './api.ts';
import { vaultIntentBlocker, type VaultBinding } from './apyx-vault-binding.ts';
import { useDialogGuard } from './AppDialog.tsx';
import {
  APYX_EXEC_BASE,
  buildOwnerCalldataRequest,
  buildQuickApproveRequest,
  buildQuickDepositRequest,
  buildQuickWithdrawRequest,
  buildSafeTxBuilderJson,
  DEFAULT_VAULT_GUARD_DRAFT,
  etherscanTxUrl,
  formatOwnerCalldataPayloadJson,
  formatRawToken,
  guardDraftFromVaultState,
  isZeroEthAddress,
  shortHex,
  VAULT_OWNER_ACTIONS,
  vaultReadyChecklist,
  type QuickWithdrawAsset,
  type VaultGuardDraft,
  type VaultOwnerActionId,
  type VaultOwnerCalldataDraft,
  type VaultIntent,
} from './apyx-exec-form.ts';
import {
  chainIdLabel,
  clearPendingBrowserTx,
  connectBrowserWallet,
  discoverBrowserWallets,
  fetchBrowserTxReceiptOnce,
  formatBrowserWalletError,
  readBrowserWalletState,
  readPendingBrowserTx,
  savePendingBrowserTx,
  sendBrowserTx,
  switchToEthereumMainnet,
  waitForBrowserTxReceipt,
  type BrowserWalletConnection,
  type Eip1193Provider,
  type DiscoveredBrowserWallet,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

export interface ApyxVaultOwnerPanelProps {
  state: ApyxExecStateView;
  binding: VaultBinding | null;
  liveError: string | null;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}

interface VaultPreview {
  intent: VaultIntent;
  call: VaultOwnerCalldataReply;
  legacy: boolean;
  provider: Eip1193Provider | null;
}

function downloadJsonFile(filename: string, content: string): boolean {
  try {
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.className = 'visually-hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    return true;
  } catch {
    return false;
  }
}

export function ApyxVaultOwnerPanel({ state, binding, liveError, onRefresh, onExpired, onCopy }: ApyxVaultOwnerPanelProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;

  const w = state.wallet;
  const v = w.vault;
  const oc = w.onchain;
  const vaultAddr = binding?.vaultAddress ?? '';
  const ownerAddr = binding?.owner ?? '';
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;
  const blockerFor = (body: VaultIntent) => vaultIntentBlocker(stateRef.current.wallet, binding, body, liveErrorRef.current);
  const fundingError = blockerFor({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1' });
  const recoveryError = blockerFor({ action: 'pause', vaultAddress: vaultAddr });
  const unpauseError = blockerFor({ action: 'unpause', vaultAddress: vaultAddr });
  const allowance = (token: 'USDC' | 'apxUSD') => (token === 'USDC' ? oc?.usdcAllowanceRaw : oc?.apxAllowanceRaw) ?? null;

  // 浏览器钱包连接与跟踪态
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState('');
  const [walletConn, setWalletConn] = useState<BrowserWalletConnection | null>(null);
  const [pendingTx, setPendingTx] = useState<{ txHash: string; label: string; status: 'pending' | 'confirmed' | 'reverted' } | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);

  // 高频 3 张快捷操作卡状态
  const [quick, setQuick] = useState(() => ({
    approveToken: 'USDC' as 'USDC' | 'apxUSD', approveAmount: String(state.config.maxTotalUsdc),
    depositAmount: String(state.config.maxTotalUsdc), withdrawAsset: 'USDC' as QuickWithdrawAsset,
    withdrawAll: true, withdrawAmount: '', withdrawTo: ownerAddr,
  }));
  const { approveToken, approveAmount, depositAmount, withdrawAsset, withdrawAll, withdrawAmount, withdrawTo } = quick;
  const quickDraftSeq = useRef(0);
  const updateQuick = (patch: Partial<typeof quick>) => {
    quickDraftSeq.current++;
    setExportedPreview(null);
    setQuick(prev => ({ ...prev, ...patch }));
  };

  // 导出 Safe / Calldata 抽屉态
  const [exportedPreview, setExportedPreview] = useState<VaultPreview | null>(null);

  // 折叠的高级 14 项原始 Calldata 工具状态
  const [advDraft, setAdvDraft] = useState<VaultOwnerCalldataDraft>(() => ({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    owner: ownerAddr,
    operator: binding?.operator ?? '',
    newOperator: '',
    newOwner: '',
    token: 'USDC',
    approveAmount: String(state.config.maxTotalUsdc),
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    guard: { ...DEFAULT_VAULT_GUARD_DRAFT },
  }));
  const [advPreview, setAdvPreview] = useState<VaultPreview | null>(null);
  const [advError, setAdvError] = useState<string | null>(null);
  const [guardSelected, setGuardSelected] = useState(false);
  const advDraftSeqRef = useRef(0);
  const checkAbortRef = useRef<AbortController | null>(null);
  const activeWallet = wallets.find(item => item.id === selectedWalletId) ?? wallets[0] ?? null;
  const providerRef = useRef(activeWallet?.provider);
  providerRef.current = activeWallet?.provider;
  const visibleCall = (preview: VaultPreview | null) =>
    preview && preview.provider === (activeWallet?.provider ?? null) && preview.legacy === (v?.legacy === true) && !blockerFor(preview.intent) ? preview.call : null;
  const advReply = visibleCall(advPreview);
  const exportedCall = visibleCall(exportedPreview);

  // 统一更新高级 14 项草稿：任何字段或预设变动一律递增草稿代次并清空已生成的陈旧载荷，防止在途旧响应或导出与当前输入错配
  const updateAdvDraft = (patch: Partial<VaultOwnerCalldataDraft> | ((prev: VaultOwnerCalldataDraft) => VaultOwnerCalldataDraft)) => {
    advDraftSeqRef.current += 1;
    setAdvDraft(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }));
    setAdvPreview(null);
    setAdvError(null);
  };
  const updateAdvGuard = (patch: Partial<VaultGuardDraft>) => {
    setGuardSelected(true);
    updateAdvDraft(prev => ({ ...prev, guard: { ...prev.guard, ...patch } }));
  };

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  useEffect(() => {
    return discoverBrowserWallets(found => {
      setWallets(found);
      setSelectedWalletId(prev => (prev && found.some(item => item.id === prev) ? prev : (found[0]?.id ?? '')));
    });
  }, []);

  // 被动同步浏览器钱包连接状态并监听切号/切链；切换插件时立即清空旧钱包连接态防误显示
  useEffect(() => {
    setWalletConn(null);
    if (!activeWallet) return;
    let alive = true;
    void readBrowserWalletState(activeWallet.provider).then(conn => {
      if (alive) setWalletConn(conn);
    }).catch(() => {
      if (alive) setWalletConn(null);
    });

    const onChanged = () => {
      quickDraftSeq.current++;
      advDraftSeqRef.current++;
      setExportedPreview(null);
      setAdvPreview(null);
      void readBrowserWalletState(activeWallet.provider).then(conn => {
        if (alive) setWalletConn(conn);
      }).catch(() => {
        if (alive) setWalletConn(null);
      });
    };
    activeWallet.provider.on?.('accountsChanged', onChanged);
    activeWallet.provider.on?.('chainChanged', onChanged);
    return () => {
      alive = false;
      activeWallet.provider.removeListener?.('accountsChanged', onChanged);
      activeWallet.provider.removeListener?.('chainChanged', onChanged);
    };
  }, [activeWallet]);

  // 恢复属于当前金库的未完成浏览器交易，并在卸载或切换金库时中止全部回执查询
  useEffect(() => {
    const saved = vaultAddr ? readPendingBrowserTx({ kind: 'owner_action', vaultAddress: vaultAddr }) : null;
    setPendingTx(saved?.txHash ? { txHash: saved.txHash, label: saved.label, status: 'pending' } : null);
    return () => {
      pollAbortRef.current?.abort();
      checkAbortRef.current?.abort();
    };
  }, [vaultAddr]);

  const checkPendingTxReceipt = async (silent = false) => {
    const snapVault = stateRef.current.wallet.vaultAddress ?? '';
    if (!pendingTx || pendingTx.status !== 'pending' || !activeWallet) return;
    if (busyRef.current) return;
    const txHashSnap = pendingTx.txHash;
    const labelSnap = pendingTx.label;
    checkAbortRef.current?.abort();
    const ctrl = new AbortController();
    checkAbortRef.current = ctrl;
    if (!silent) setBusySync('check-receipt');
    try {
      const receipt = await fetchBrowserTxReceiptOnce(activeWallet.provider, txHashSnap, { timeoutMs: 12_000, signal: ctrl.signal });
      if (ctrl.signal.aborted || (stateRef.current.wallet.vaultAddress ?? '') !== snapVault) return;
      if (!receipt) {
        if (!silent) {
          setNotice({ tone: 'info', text: '交易仍在以太坊主网等待打包确认，稍后可再次点击查回执' });
        }
        return;
      }
      clearPendingBrowserTx();
      setPendingTx({ txHash: txHashSnap, label: labelSnap, status: receipt.status });
      setNotice({
        tone: receipt.status === 'confirmed' ? 'info' : 'error',
        text: receipt.status === 'confirmed'
          ? `「${labelSnap}」已上链确认（区块 #${receipt.blockNumber ?? '—'}），金库状态已刷新`
          : `「${labelSnap}」在链上回滚（reverted），请检查 Etherscan 详情`,
      });
      await onRefresh();
    } catch (error) {
      if (!silent && !ctrl.signal.aborted) {
        setNotice({ tone: 'warning', text: formatBrowserWalletError(error, '查询主网回执失败，请稍后重试') });
      }
    } finally {
      if (!silent) setBusySync(null);
    }
  };

  useEffect(() => {
    if (!pendingTx || pendingTx.status !== 'pending' || !activeWallet || !walletConn || !walletConn.isMainnet || busyRef.current) return;
    void checkPendingTxReceipt(true);
  }, [pendingTx?.txHash, activeWallet, walletConn?.address, walletConn?.chainIdHex]);

  const handleCopyTag = async (tag: string, text: string) => {
    const ok = await onCopy(text);
    setCopiedTag(ok ? tag : `${tag}-fail`);
    window.setTimeout(() => setCopiedTag(cur => (cur === tag || cur === `${tag}-fail` ? null : cur)), 2_500);
  };

  const handleConnectWallet = async () => {
    if (!activeWallet || busyRef.current) return;
    setBusySync('connect');
    setNotice(null);
    try {
      const conn = await connectBrowserWallet(activeWallet.provider);
      setWalletConn(conn);
      setNotice({ tone: 'info', text: `已连接 ${activeWallet.name}（${shortHex(conn.address, 8, 6)}）` });
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '连接浏览器钱包失败') });
    } finally {
      setBusySync(null);
    }
  };

  const handleSwitchMainnet = async () => {
    if (!activeWallet || busyRef.current) return;
    setBusySync('switch-chain');
    setNotice(null);
    try {
      await switchToEthereumMainnet(activeWallet.provider);
      const conn = await readBrowserWalletState(activeWallet.provider);
      setWalletConn(conn);
      setNotice({ tone: 'info', text: '已切换至以太坊主网（chainId = 1）' });
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '切换网络失败') });
    } finally {
      setBusySync(null);
    }
  };

  const fetchCalldata = async (body: VaultIntent, previewOnly = false): Promise<VaultPreview | null> => {
    const legacy = stateRef.current.wallet.vault?.legacy === true;
    const blocker = blockerFor(body);
    if (blocker) throw new Error(blocker);
    try {
      const { encodeVaultIntent, verifyVaultIntent, verifyWalletVault } = await import('./apyx-vault-intent.ts');
      const local = encodeVaultIntent(body, legacy);
      const [remote] = await Promise.all([
        api<unknown>(`${APYX_EXEC_BASE}/vault/owner-calldata`, { body, timeoutMs: 15_000 }),
        previewOnly && activeWallet ? verifyWalletVault(activeWallet.provider, binding, body, legacy, v?.pendingOwner ?? null, v?.creationHeight ?? null) : null,
      ]);
      const currentBlocker = blockerFor(body);
      if (currentBlocker || legacy !== (stateRef.current.wallet.vault?.legacy === true)) throw new Error(currentBlocker ?? '金库版本已变化，请重新核对');
      if (providerRef.current !== activeWallet?.provider) throw new Error('浏览器钱包已切换，请重新核验');
      return { intent: body, legacy, provider: activeWallet?.provider ?? null, call: verifyVaultIntent(local, remote) };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return null;
      }
      throw error;
    }
  };

  const exportPreview = async (preview: VaultPreview | null, sequence: { current: number }, write: () => void | Promise<void>) => {
    if (busyRef.current || !preview) return;
    const seq = sequence.current;
    setBusySync('export');
    try {
      const checked = await fetchCalldata(preview.intent, true);
      if (checked && seq === sequence.current && checked.call.data === preview.call.data && dialog.isAlive()) await write();
    } catch (error) { setNotice({ tone: 'error', text: formatBrowserWalletError(error, '导出前核验失败') }); }
    finally { setBusySync(null); }
  };

  const copyFundingAddress = async () => {
    if (busyRef.current) return;
    const seq = quickDraftSeq.current;
    const provider = providerRef.current;
    setBusySync('copy-address');
    try {
      // 借用入金网关重新读取链上证据，只复制收款地址。
      const preview = await fetchCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '0.000001' }, true);
      if (preview && seq === quickDraftSeq.current && provider === providerRef.current && dialog.isAlive() && !blockerFor(preview.intent)) {
        await handleCopyTag('vault-addr', vaultAddr);
      }
    } catch (error) { setNotice({ tone: 'error', text: formatBrowserWalletError(error, '入金地址核验失败') }); }
    finally { setBusySync(null); }
  };

  /** 根据模式执行快捷或高级 Owner 操作：mode='wallet' 唤起浏览器钱包直签；mode='safe' 展开 Safe JSON / Calldata 导出卡片。 */
  const executeOwnerAction = async (
    key: string,
    body: VaultIntent,
    mode: 'wallet' | 'safe',
    opts: {
      allowAnySender?: boolean;
      requirePendingOwner?: boolean;
      requiredSender?: string | null;
      rejectAddresses?: readonly (string | null | undefined)[];
      title: string;
    } = { title: '冷钱包链上操作' },
  ) => {
    if (busyRef.current) return;
    setBusySync(key);
    setNotice(null);
    // 在入口最前端即锁定发起操作时的金库与所有权快照，防止在 fetchCalldata 或钱包连接弹窗等待期间金库漂移被漏判
    const draftSeq = key === 'adv-send' ? advDraftSeqRef : quickDraftSeq;
    const seq = draftSeq.current;
    const initialW = stateRef.current.wallet;
    const initialV = initialW.vault;
    const initialPendingOwner = initialV?.pendingOwner && !isZeroEthAddress(initialV.pendingOwner) ? initialV.pendingOwner : null;
    const snapIdentity = {
      configured: initialW.configured,
      mode: initialW.mode,
      vaultAddress: initialW.vaultAddress ?? null,
      owner: initialV?.owner ?? null,
      pendingOwner: initialPendingOwner,
    };
    const isIdentityStillMatch = () => {
      const curW = stateRef.current.wallet;
      const curV = curW.vault;
      const curPending = curV?.pendingOwner && !isZeroEthAddress(curV.pendingOwner) ? curV.pendingOwner : null;
      return seq === draftSeq.current && curW.configured
        && curW.mode === snapIdentity.mode
        && (curW.vaultAddress ?? null) === snapIdentity.vaultAddress
        && (curV?.owner ?? null) === snapIdentity.owner
        && curPending === snapIdentity.pendingOwner;
    };
    try {
      const preview = await fetchCalldata(body, mode === 'safe' || !activeWallet);
      if (!preview || !dialog.isAlive() || seq !== draftSeq.current) return;
      const reply = preview.call;

      if (mode === 'safe') {
        if (!isIdentityStillMatch()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权状态已变更，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({ tone: 'info', text: `已生成「${opts.title}」离线载荷，可直接下载 Safe JSON 导入多签或复制 Calldata` });
        return;
      }

      if (!activeWallet) {
        if (!isIdentityStillMatch()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权状态已变更，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({ tone: 'warning', text: '未检测到浏览器钱包插件，已为你生成离线 Safe JSON / Calldata 载荷' });
        return;
      }

      // 每次签名前一律实时重读钱包当前账号与链号（绝不复用可能过期的缓存 walletConn）
      let conn = (await readBrowserWalletState(activeWallet.provider)) ?? (await connectBrowserWallet(activeWallet.provider));
      setWalletConn(conn);
      if (!conn.isMainnet) {
        await switchToEthereumMainnet(activeWallet.provider);
        conn = (await readBrowserWalletState(activeWallet.provider)) ?? (await connectBrowserWallet(activeWallet.provider));
        setWalletConn(conn);
      }

      if (!isIdentityStillMatch()) {
        setNotice({ tone: 'warning', text: '连接钱包期间金库绑定或链上所有权状态已变更，已中止签名，请核对后重试' });
        return;
      }

      let requiredFrom: string;
      if (opts.allowAnySender) {
        requiredFrom = conn.address;
      } else if (opts.requirePendingOwner) {
        if (!snapIdentity.pendingOwner) {
          throw new Error('当前链上无待接收的 pendingOwner，无法执行所有权接管');
        }
        requiredFrom = snapIdentity.pendingOwner;
      } else {
        const candidate = opts.requiredSender !== undefined ? opts.requiredSender : binding?.owner;
        if (!candidate || isZeroEthAddress(candidate)) {
          throw new Error('尚未读到链上金库 Owner，已按失败默认拒绝中止签名，请先刷新金库状态');
        }
        requiredFrom = candidate;
      }

      if (conn.address !== requiredFrom.toLowerCase()) {
        throw new Error(
          opts.requirePendingOwner
            ? `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是待接收的新 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包插件内切换账号`
            : `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是金库 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包插件内切换至冷钱包账号`,
        );
      }
      const rejectList = (opts.rejectAddresses ?? [])
        .map(a => (typeof a === 'string' ? a.trim() : ''))
        .filter(a => Boolean(a && !isZeroEthAddress(a)));
      if (rejectList.some(a => a.toLowerCase() === conn.address)) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包或独立钱包');
      }

      const ok = await dialog.confirm(
        [
          `确认使用 ${activeWallet.name} 在以太坊主网签署并发送以下交易？`,
          `操作：${reply.description}`,
          `发送钱包：${conn.address}`,
          `目标合约：${reply.to ?? '新合约部署 (to = null)'}`,
          `方法：${reply.method}`,
          '附带 ETH：0',
          ...(reply.warnings.length > 0 ? [`注意：${reply.warnings.join('；')}`] : []),
        ].join('\n'),
        { title: opts.title, confirmLabel: '唤起钱包签名', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;

      const { verifyWalletVault } = await import('./apyx-vault-intent.ts');
      await verifyWalletVault(activeWallet.provider, binding, body, preview.legacy, snapIdentity.pendingOwner, stateRef.current.wallet.vault?.creationHeight ?? null);
      // 弹窗确认返回后防漂移复核（L091）：若金库绑定或 Owner / pendingOwner 在弹窗期间发生变化，中止广播
      if (!dialog.isAlive() || !isIdentityStillMatch() || blockerFor(body) || preview.legacy !== (stateRef.current.wallet.vault?.legacy === true)) {
        setNotice({ tone: 'warning', text: '确认期间金库绑定或链上所有权状态已变更，已中止签名，请核对后重试' });
        return;
      }
      const latestW = stateRef.current.wallet;

      const sent = await sendBrowserTx(activeWallet.provider, {
        expectedFrom: requiredFrom,
        rejectFrom: rejectList,
        to: reply.to,
        data: reply.data,
      });
      checkAbortRef.current?.abort();
      savePendingBrowserTx({
        txHash: sent.txHash,
        kind: 'owner_action',
        label: opts.title,
        from: sent.from,
        startedAt: Date.now(),
        vaultAddress: latestW.vaultAddress ?? undefined,
      });
      setPendingTx({ txHash: sent.txHash, label: opts.title, status: 'pending' });
      setNotice({ tone: 'info', text: `已发送「${opts.title}」交易（${shortHex(sent.txHash, 10, 6)}），正在等待以太坊主网确认…` });

      pollAbortRef.current?.abort();
      const ctrl = new AbortController();
      pollAbortRef.current = ctrl;
      try {
        const receipt = await waitForBrowserTxReceipt(activeWallet.provider, sent.txHash, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        clearPendingBrowserTx();
        setPendingTx({ txHash: sent.txHash, label: opts.title, status: receipt.status });
        if (receipt.status === 'confirmed') {
          setNotice({ tone: 'info', text: `「${opts.title}」已上链确认（区块 #${receipt.blockNumber ?? '—'}），金库状态已刷新` });
        } else {
          setNotice({ tone: 'error', text: `「${opts.title}」在链上回滚（reverted），请检查余额或 Etherscan 详情` });
        }
        await onRefresh();
      } catch (pollErr) {
        if (!ctrl.signal.aborted) {
          setNotice({ tone: 'warning', text: pollErr instanceof Error ? pollErr.message : '等待链上确认超时，请稍后刷新查看结果' });
        }
      }
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, `${opts.title}失败`) });
    } finally {
      setBusySync(null);
    }
  };

  const handleQuickApprove = (mode: 'wallet' | 'safe') => {
    const req = buildQuickApproveRequest(vaultAddr, approveToken, approveAmount, allowance(approveToken));
    if (!req.ok) {
      setNotice({ tone: 'error', text: req.error });
      return;
    }
    void executeOwnerAction(`approve-${mode}`, req.body, mode, {
      title: `授权 ${approveAmount.trim()} ${approveToken} 给 CoW Relayer`,
    });
  };

  const handleQuickRevokeAll = (mode: 'wallet' | 'safe') => {
    void executeOwnerAction(`revoke-${mode}`, { action: 'revokeRelayerApprovals', vaultAddress: vaultAddr }, mode, {
      title: '一键撤销全部 CoW Relayer 授权',
    });
  };

  const handleQuickDeposit = (mode: 'wallet' | 'safe') => {
    const req = buildQuickDepositRequest(vaultAddr, depositAmount);
    if (!req.ok) {
      setNotice({ tone: 'error', text: req.error });
      return;
    }
    void executeOwnerAction(`deposit-${mode}`, req.body, mode, {
      allowAnySender: true,
      title: `向金库转入 ${depositAmount.trim()} USDC`,
    });
  };

  const handleQuickWithdraw = (mode: 'wallet' | 'safe') => {
    const req = buildQuickWithdrawRequest({
      vaultAddress: vaultAddr,
      asset: withdrawAsset,
      withdrawAll,
      amount: withdrawAmount,
      to: withdrawTo,
      vaultEthWei: v?.vaultEthWei ?? null,
    });
    if (!req.ok) {
      setNotice({ tone: 'error', text: req.error });
      return;
    }
    const label = withdrawAll
      ? `提取金库全部 ${withdrawAsset}`
      : `从金库提取 ${withdrawAmount.trim()} ${withdrawAsset}`;
    void executeOwnerAction(`withdraw-${mode}`, req.body, mode, { title: label });
  };

  const handleQuickUnpause = (mode: 'wallet' | 'safe') => {
    void executeOwnerAction(`unpause-${mode}`, { action: 'unpause', vaultAddress: vaultAddr }, mode, {
      title: '解除金库链上锁定 (unpause)',
    });
  };

  const handleGenerateAdvanced = async () => {
    if (busyRef.current || advBlocker || !advRequest.ok) return;
    setAdvError(null);
    const seq = advDraftSeqRef.current;
    setBusySync('adv-gen');
    try {
      const preview = await fetchCalldata(advRequest.body, true);
      if (preview && seq === advDraftSeqRef.current && dialog.isAlive()) {
        setAdvPreview(preview);
      }
    } catch (error) {
      if (seq === advDraftSeqRef.current && dialog.isAlive()) {
        setAdvError(error instanceof Error ? error.message : '生成高级 Calldata 失败');
      }
    } finally {
      setBusySync(null);
    }
  };

  const handleSendAdvancedViaWallet = () => {
    if (!advReply || !advPreview) return;
    void executeOwnerAction('adv-send', advPreview.intent, 'wallet', {
      allowAnySender: advDraft.action === 'deploy',
      requirePendingOwner: advDraft.action === 'acceptOwnership',
      rejectAddresses: advDraft.action === 'deploy' ? [advDraft.operator.trim(), w.operatorAddress] : undefined,
      title: `高级操作 · ${advDraft.action}`,
    });
  };

  const checklist = vaultReadyChecklist(state, fundingError);
  const pendingOwnerAddr = v?.pendingOwner && !isZeroEthAddress(v.pendingOwner) ? v.pendingOwner : '';
  const ownerMatchesConnected = Boolean(walletConn && ownerAddr && walletConn.address === ownerAddr.toLowerCase());
  const quickApprove = buildQuickApproveRequest(vaultAddr, approveToken, approveAmount, allowance(approveToken));
  const approveBlocked = !quickApprove.ok || Boolean(blockerFor(quickApprove.body));
  const advRequest = buildOwnerCalldataRequest(advDraft, allowance(advDraft.token));
  const advBlocker = advDraft.action === 'setGuardConfig' && !guardSelected
    ? '请先载入当前链上护栏、选择默认护栏或编辑参数'
    : advRequest.ok ? blockerFor(advRequest.body) : advRequest.error;
  const pendingOwnerMatchesConnected = Boolean(walletConn && pendingOwnerAddr && walletConn.address === pendingOwnerAddr.toLowerCase());
  // 严格失败默认拒绝：未读到链上 Owner 时绝不放行任何 Owner 签名按钮
  const canSignOwnerTx = Boolean(!recoveryError && activeWallet && walletConn && walletConn.isMainnet && ownerAddr && ownerMatchesConnected);
  const canSignDepositTx = Boolean(activeWallet && walletConn && walletConn.isMainnet);
  const canSignAcceptOwnership = Boolean(activeWallet && walletConn && walletConn.isMainnet && pendingOwnerAddr && pendingOwnerMatchesConnected);
  const deployConnectedConflictsOperator = Boolean(
    walletConn
    && [advDraft.operator, w.operatorAddress].some(addr => {
      const trimmed = typeof addr === 'string' ? addr.trim() : '';
      return Boolean(trimmed && trimmed.toLowerCase() === walletConn.address);
    }),
  );
  const canSignAdvancedWalletTx = advDraft.action === 'deploy'
    ? (canSignDepositTx && !deployConnectedConflictsOperator)
    : advDraft.action === 'acceptOwnership'
      ? canSignAcceptOwnership
      : canSignOwnerTx;
  const ownerBtnTip = !activeWallet
    ? '当前浏览器未检测到 MetaMask / Rabby 等钱包插件，可使用右侧「导出 Safe JSON」'
    : !walletConn
      ? '请先点击上方「连接冷钱包」'
      : !walletConn.isMainnet
        ? '请先将钱包切换至以太坊主网'
        : !ownerAddr
          ? '尚未读到链上金库 Owner，请先刷新状态后再签名'
          : !ownerMatchesConnected
            ? `当前连接账号不是金库 Owner（须为 ${shortHex(ownerAddr, 8, 6)}）`
            : undefined;
  const depositBtnTip = !activeWallet
    ? '当前浏览器未检测到钱包插件，可复制金库地址手工转账或导出 Safe JSON'
    : !walletConn
      ? '请先点击上方「连接冷钱包」'
      : !walletConn.isMainnet
        ? '请先将钱包切换至以太坊主网'
        : undefined;
  const advWalletBtnTip = advDraft.action === 'deploy'
    ? (deployConnectedConflictsOperator ? '冷热分权拦截：当前浏览器钱包与 Operator 地址相同，请切换账号' : depositBtnTip)
    : advDraft.action === 'acceptOwnership'
      ? (!pendingOwnerAddr
        ? '当前链上无待接收的 pendingOwner，无法执行所有权接管'
        : !walletConn
          ? '请先点击上方「连接冷钱包」'
          : !walletConn.isMainnet
            ? '请先将钱包切换至以太坊主网'
            : !pendingOwnerMatchesConnected
              ? `当前连接账号不是待接收的新 Owner（须为 ${shortHex(pendingOwnerAddr, 8, 6)}）`
              : undefined)
      : ownerBtnTip;

  const exportedSafe = exportedCall ? buildSafeTxBuilderJson(exportedCall) : null;
  const advSafe = advReply ? buildSafeTxBuilderJson(advReply) : null;
  const showAdvGuard = advDraft.action === 'deploy' || advDraft.action === 'setGuardConfig';

  const vaultUsdcText = oc ? formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2) : '—';
  const vaultApxText = oc ? formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2) : '—';
  const vaultEthText = v?.vaultEthWei ? formatRawToken(v.vaultEthWei, 18, 5) : '0';

  return <div className="apyx-stack">
    {/* 1. 开跑前 3 步检查清单 */}
    {checklist.allDone && !fundingError ? (
      <section className="apyx-card apyx-ready-banner" aria-label="金库已就绪">
        <div className="apyx-card-head">
          <div className="apyx-ready-title">
            <CheckCircle2 size={16} className="apyx-num-ok" aria-hidden="true" />
            <h3>金库合约、资金与授权已全部就绪，可以启动实盘</h3>
          </div>
          <a href="#/apyx/trade" className="button primary">前往执行台开跑</a>
        </div>
      </section>
    ) : (
      <section className="apyx-card" aria-label="开跑前 3 步检查清单">
        <div className="apyx-card-head">
          <h3><ShieldCheck size={15} aria-hidden="true" /> 开跑前 3 步检查清单</h3>
          <span className="apyx-pill info">完成后即可在「CoW 执行与对冲」开启实盘</span>
        </div>
        <div className="apyx-checklist">
          {checklist.steps.map(step => (
            <div key={step.id} className={`apyx-check-step${step.done ? ' done' : ''}`}>
              <div className="apyx-check-step-head">
                {step.done
                  ? <CheckCircle2 size={15} className="apyx-num-ok" aria-hidden="true" />
                  : <Circle size={15} aria-hidden="true" />}
                <strong>{step.title}</strong>
                <span className={`apyx-pill ${step.done ? 'ok' : 'warn'}`}>{step.done ? '已完成' : '待完成'}</span>
              </div>
              <p className="apyx-ref-foot">{step.detail}</p>
            </div>
          ))}
        </div>
      </section>
    )}

    {/* 2. 链上锁定态醒目一键解锁条 */}
    {v?.paused === true ? (
      <section className="apyx-card apyx-danger-zone" aria-label="金库已链上锁定">
        <div className="apyx-card-head">
          <h3><ShieldAlert size={15} className="apyx-num-err" aria-hidden="true" /> 金库已链上锁定（paused = true）</h3>
          <span className="apyx-pill err">所有 CoW 签名已被合约拒绝</span>
        </div>
        <p className="apyx-ref-foot">{unpauseError ?? '核对风险已解除后，可由冷钱包 Owner 在链上执行 unpause() 恢复交易。'}</p>
        <div className="apyx-btn-row">
          <button
            type="button"
            className="button primary"
            disabled={busy !== null || !canSignOwnerTx || !!unpauseError}
            title={unpauseError ?? ownerBtnTip}
            onClick={() => handleQuickUnpause('wallet')}
          >
            {busy === 'unpause-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Unlock size={14} aria-hidden="true" />}
            钱包一键解除锁定 (unpause)
          </button>
          <button type="button" className="button secondary" disabled={busy !== null || !!unpauseError} onClick={() => handleQuickUnpause('safe')}>
            <Download size={14} aria-hidden="true" /> 导出 Safe JSON
          </button>
        </div>
      </section>
    ) : null}

    {/* 3. 冷钱包 Owner 快捷操作台 */}
    <section className="apyx-card" aria-label="冷钱包 Owner 快捷操作台">
      <div className="apyx-card-head">
        <h3><Wallet size={15} aria-hidden="true" /> 冷钱包 Owner 快捷操作台</h3>
        <span className="apyx-pill info">浏览器钱包直签 · Safe JSON 一键导出 · 服务器绝不碰 Owner 私钥</span>
      </div>

      {/* 浏览器钱包连接状态条 */}
      <div className="apyx-wallet-bar" role="region" aria-label="浏览器钱包连接状态">
        {wallets.length > 0 ? <>
          {wallets.length > 1 ? (
            <select
              className="apyx-wallet-select"
              aria-label="选择浏览器钱包"
              value={selectedWalletId}
              disabled={busy !== null}
              onChange={e => setSelectedWalletId(e.target.value)}
            >
              {wallets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          ) : null}
          {!walletConn ? (
            <button type="button" className="button primary" disabled={busy !== null} onClick={() => void handleConnectWallet()}>
              {busy === 'connect' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wallet size={14} aria-hidden="true" />}
              连接 {activeWallet?.name ?? '浏览器钱包'}（直签免复制）
            </button>
          ) : <>
            <span className="apyx-pill info">{activeWallet?.name ?? '钱包'} · {shortHex(walletConn.address, 8, 6)}</span>
            <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'err'}`}>
              {chainIdLabel(walletConn.chainIdHex)}
            </span>
            {ownerAddr ? (
              <span className={`apyx-pill ${ownerMatchesConnected ? 'ok' : 'warn'}`}>
                {ownerMatchesConnected ? '与金库 Owner 一致' : `非金库 Owner（应为 ${shortHex(ownerAddr, 6, 4)}）`}
              </span>
            ) : null}
            {!walletConn.isMainnet ? (
              <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleSwitchMainnet()}>
                切换至以太坊主网
              </button>
            ) : null}
          </>}
        </> : (
          <span className="apyx-pill muted">未检测到浏览器钱包插件 · 可使用已启用的 Safe / Calldata 操作离线签名</span>
        )}
      </div>

      {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}

      {pendingTx ? (
        <Callout tone={pendingTx.status === 'reverted' ? 'error' : 'info'}>
          <div>
            <strong>{pendingTx.label}：</strong>
            {pendingTx.status === 'pending' ? '等待以太坊主网确认中…' : pendingTx.status === 'confirmed' ? '已上链确认' : '链上回滚 (reverted)'}{' '}
            <a href={etherscanTxUrl(pendingTx.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
              {shortHex(pendingTx.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" />
            </a>
          </div>
          <div className="apyx-btn-row">
            {pendingTx.status === 'pending' && activeWallet ? (
              <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void checkPendingTxReceipt(false)}>
                {busy === 'check-receipt' ? '查询中…' : '立即查回执'}
              </button>
            ) : null}
            <button
              type="button"
              className="apyx-seg-btn"
              onClick={() => {
                pollAbortRef.current?.abort();
                checkAbortRef.current?.abort();
                clearPendingBrowserTx();
                setPendingTx(null);
              }}
            >
              关闭跟踪
            </button>
          </div>
        </Callout>
      ) : null}

      {/* 三张高频人话快捷卡 */}
      <div className="apyx-quick-grid">
        {/* 卡片 A：授权 CoW Relayer */}
        <div className="apyx-subcard" aria-label="快捷授权 CoW Relayer">
          <div className="apyx-subcard-head">
            <h3><ShieldCheck size={14} aria-hidden="true" /> 1. 授权交易额度给 CoW</h3>
            <div className="apyx-tabs" role="tablist" aria-label="授权币种">
              <button type="button" role="tab" aria-selected={approveToken === 'USDC'} className={`apyx-seg-btn${approveToken === 'USDC' ? ' active' : ''}`} onClick={() => updateQuick({ approveToken: 'USDC' })}>USDC</button>
              <button type="button" role="tab" aria-selected={approveToken === 'apxUSD'} className={`apyx-seg-btn${approveToken === 'apxUSD' ? ' active' : ''}`} onClick={() => updateQuick({ approveToken: 'apxUSD' })}>apxUSD</button>
            </div>
          </div>
          <p className="apyx-ref-foot">
            当前已授权：<strong>{oc ? (approveToken === 'USDC' ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, APYX_DECIMALS.usdc)} USDC` : `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, APYX_DECIMALS.apxUsd)} apxUSD`) : '—'}</strong>（按风险预算设置，不要无限授权）。
          </p>
          <div className="apyx-field">
            <label htmlFor="apyx-q-app-amt">授权数量（{approveToken}，填 0 表示撤销该币种）</label>
            <input id="apyx-q-app-amt" type="text" value={approveAmount} onChange={e => updateQuick({ approveAmount: e.target.value })} placeholder="3000" />
            <div className="apyx-preset-row">
              <button type="button" className="apyx-seg-btn" onClick={() => updateQuick({ approveAmount: String(state.config.maxTotalUsdc) })}>总上限 ${state.config.maxTotalUsdc}</button>
              {oc ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  onClick={() => updateQuick({ approveAmount: approveToken === 'USDC'
                      ? formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, APYX_DECIMALS.usdc)
                      : formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, APYX_DECIMALS.apxUsd) })}
                >
                  金库余额
                </button>
              ) : null}
            </div>
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button primary" disabled={busy !== null || !canSignOwnerTx || approveBlocked} title={ownerBtnTip} onClick={() => handleQuickApprove('wallet')}>
              {busy === 'approve-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}
              钱包一键授权
            </button>
            <button type="button" className="button secondary" disabled={busy !== null || approveBlocked} onClick={() => handleQuickApprove('safe')}>
              <Download size={14} aria-hidden="true" /> Safe / Calldata
            </button>
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickRevokeAll('wallet')}>
              一键撤销全部授权
            </button>
            <button type="button" className="apyx-seg-btn" disabled={busy !== null || !!recoveryError} onClick={() => handleQuickRevokeAll('safe')}>
              导出撤销 Safe JSON
            </button>
          </div>
        </div>

        {/* 卡片 B：向金库转入 USDC */}
        <div className="apyx-subcard" aria-label="快捷向金库转入 USDC">
          <div className="apyx-subcard-head">
            <h3><ArrowDownToLine size={14} aria-hidden="true" /> 2. 向金库转入 USDC</h3>
            {!fundingError ? <button type="button" disabled={busy !== null} className="apyx-seg-btn" onClick={() => void copyFundingAddress()}>
              <Copy size={12} aria-hidden="true" /> {copiedTag === 'vault-addr' ? '已复制金库地址' : '复制金库地址'}
            </button> : null}
          </div>
          <p className="apyx-ref-foot">
            当前金库余额：<strong>{vaultUsdcText} USDC</strong>。{fundingError ?? '可用已连钱包转入，或复制已核实的金库地址从冷钱包转账。'}
          </p>
          <div className="apyx-field">
            <label htmlFor="apyx-q-dep-amt">转入数量（USDC）</label>
            <input id="apyx-q-dep-amt" type="text" value={depositAmount} onChange={e => updateQuick({ depositAmount: e.target.value })} placeholder="3000" />
            <div className="apyx-preset-row">
              <button type="button" className="apyx-seg-btn" onClick={() => updateQuick({ depositAmount: '1000' })}>$1,000</button>
              <button type="button" className="apyx-seg-btn" onClick={() => updateQuick({ depositAmount: String(state.config.maxTotalUsdc) })}>总上限 ${state.config.maxTotalUsdc}</button>
            </div>
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button primary" disabled={busy !== null || !canSignDepositTx || !!fundingError} title={fundingError ?? depositBtnTip} onClick={() => handleQuickDeposit('wallet')}>
              {busy === 'deposit-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}
              钱包一键转入
            </button>
            <button type="button" className="button secondary" disabled={busy !== null || !!fundingError} onClick={() => handleQuickDeposit('safe')}>
              <Download size={14} aria-hidden="true" /> Safe / Calldata
            </button>
          </div>
        </div>

        {/* 卡片 C：提取金库资金 */}
        <div className="apyx-subcard" aria-label="快捷提取金库资金">
          <div className="apyx-subcard-head">
            <h3><ArrowUpFromLine size={14} aria-hidden="true" /> 3. 提取金库资金</h3>
            <div className="apyx-tabs" role="tablist" aria-label="提取币种">
              {(['USDC', 'apxUSD', 'ETH'] as const).map(asset => (
                <button
                  key={asset}
                  type="button"
                  role="tab"
                  aria-selected={withdrawAsset === asset}
                  className={`apyx-seg-btn${withdrawAsset === asset ? ' active' : ''}`}
                  onClick={() => updateQuick({ withdrawAsset: asset })}
                >
                  {asset === 'ETH' ? '滞留 ETH' : asset}
                </button>
              ))}
            </div>
          </div>
          <p className="apyx-ref-foot">
            金库当前可提：<strong>{withdrawAsset === 'USDC' ? `${vaultUsdcText} USDC` : withdrawAsset === 'apxUSD' ? `${vaultApxText} apxUSD` : `${vaultEthText} ETH`}</strong>（自动换算精度，无需手算最小单位）。
          </p>
          <label className="apyx-check">
            <input type="checkbox" checked={withdrawAll} onChange={e => updateQuick({ withdrawAll: e.target.checked })} />
            <span>一键提取全部 {withdrawAsset} 余额</span>
          </label>
          {!withdrawAll ? (
            <div className="apyx-field">
              <label htmlFor="apyx-q-wd-amt">提取数量（{withdrawAsset}）</label>
              <input id="apyx-q-wd-amt" type="text" value={withdrawAmount} onChange={e => updateQuick({ withdrawAmount: e.target.value })} placeholder={withdrawAsset === 'ETH' ? '0.05' : '500'} />
            </div>
          ) : null}
          <div className="apyx-field">
            <label htmlFor="apyx-q-wd-to">接收地址（默认冷钱包 Owner）</label>
            <input id="apyx-q-wd-to" type="text" value={withdrawTo} onChange={e => updateQuick({ withdrawTo: e.target.value })} placeholder="0x…" />
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button primary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickWithdraw('wallet')}>
              {busy === 'withdraw-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}
              钱包一键提取
            </button>
            <button type="button" className="button secondary" disabled={busy !== null || !!recoveryError} onClick={() => handleQuickWithdraw('safe')}>
              <Download size={14} aria-hidden="true" /> Safe / Calldata
            </button>
          </div>
        </div>
      </div>

      {/* 导出 Safe JSON / 离线 Calldata 抽屉 */}
      {exportedCall ? (
        <div className="apyx-subcard" aria-label="Safe / 离线交易载荷">
          <div className="apyx-subcard-head">
            <h3>{exportedCall.description}</h3>
            <div className="apyx-btn-row">
              <span className="apyx-pill ok">chainId = 1</span>
              <button type="button" className="apyx-seg-btn" onClick={() => setExportedPreview(null)}>关闭</button>
            </div>
          </div>
          <dl className="apyx-kv-grid">
            <div><dt>目标合约 (to)</dt><dd className="apyx-mono">{exportedCall.to ?? 'null（合约部署）'}</dd></div>
            <div><dt>方法 / 附带 ETH</dt><dd className="apyx-mono">{exportedCall.method} · value = {exportedCall.value}</dd></div>
          </dl>
          <div className="apyx-btn-row">
            {exportedSafe?.ok ? <>
              <button
                type="button"
                className="button primary"
                onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => {
                  const ok = downloadJsonFile(exportedSafe.filename, exportedSafe.json);
                  setNotice({ tone: ok ? 'info' : 'warning', text: ok ? `已下载 ${exportedSafe.filename}，可直接拖入 Safe Transaction Builder 签署` : '浏览器拦截下载，请点右侧复制 Safe JSON' });
                })}
              >
                <Download size={14} aria-hidden="true" /> 下载 Safe JSON（拖入 Safe App）
              </button>
              <button type="button" className="button secondary" onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('safe-json', exportedSafe.json))}>
                <Copy size={14} aria-hidden="true" /> {copiedTag === 'safe-json' ? '已复制 Safe JSON' : '复制 Safe JSON'}
              </button>
            </> : null}
            <button type="button" className="button secondary" onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('raw-data', exportedCall.data))}>
              <Copy size={14} aria-hidden="true" /> {copiedTag === 'raw-data' ? '已复制 data' : '复制原始 data'}
            </button>
          </div>
          <pre className="apyx-code-block">{exportedCall.data}</pre>
        </div>
      ) : null}
    </section>

    {/* 4. 折叠：低频高级 Owner 管理与完整 14 项原始 Calldata 工具 */}
    <details className="apyx-details">
      <summary>
        <ChevronDown size={15} aria-hidden="true" />
        <span>高级 Owner 管理与完整 14 项 Calldata 工具（修改护栏 / 更换 Operator / 暂停 / 移交所有权）</span>
      </summary>
      <div className="apyx-details-body">
        <div className="apyx-card-head">
          <h3><Terminal size={14} aria-hidden="true" /> 完整 Owner / Safe 合约调用工具</h3>
          <span className="apyx-pill muted">支持已连钱包直签或导出 Safe JSON</span>
        </div>

        <div className="apyx-form-grid">
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="apyx-adv-action">选择合约方法</label>
            <select
              id="apyx-adv-action"
              value={advDraft.action}
              onChange={e => {
                const next = e.target.value as VaultOwnerActionId;
                updateAdvDraft({ action: next });
              }}
            >
              {VAULT_OWNER_ACTIONS.map(item => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </div>

          {advDraft.action !== 'deploy' ? (
            <div className="apyx-field">
              <label htmlFor="apyx-adv-vault">Vault 金库合约地址</label>
              <input id="apyx-adv-vault" type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value })} />
            </div>
          ) : null}

          {advDraft.action === 'deploy' ? <>
            <div className="apyx-field"><label htmlFor="apyx-adv-owner">冷钱包 Owner 地址</label><input id="apyx-adv-owner" type="text" value={advDraft.owner} onChange={e => updateAdvDraft({ owner: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-adv-op">Operator 地址</label><input id="apyx-adv-op" type="text" value={advDraft.operator} onChange={e => updateAdvDraft({ operator: e.target.value })} /></div>
          </> : null}

          {advDraft.action === 'approveRelayer' ? <>
            <div className="apyx-field">
              <label htmlFor="apyx-adv-tok">授权代币</label>
              <select id="apyx-adv-tok" value={advDraft.token} onChange={e => updateAdvDraft({ token: e.target.value as 'USDC' | 'apxUSD' })}>
                <option value="USDC">USDC</option>
                <option value="apxUSD">apxUSD</option>
              </select>
            </div>
            <div className="apyx-field"><label htmlFor="apyx-adv-amt">授权数量（当前额度 {formatRawToken(allowance(advDraft.token), advDraft.token === 'USDC' ? 6 : 18, 18)} {advDraft.token}）</label><input id="apyx-adv-amt" type="text" value={advDraft.approveAmount} onChange={e => updateAdvDraft({ approveAmount: e.target.value })} /></div>
          </> : null}

          {advDraft.action === 'setOperator' ? (
            <div className="apyx-field apyx-field-span-2">
              <label htmlFor="apyx-adv-newop">新 Operator 地址（填 0x000…0 吊销热钱包权限）</label>
              <input id="apyx-adv-newop" type="text" value={advDraft.newOperator} onChange={e => updateAdvDraft({ newOperator: e.target.value })} placeholder="0x…" />
            </div>
          ) : null}

          {advDraft.action === 'transferOwnership' ? (
            <div className="apyx-field apyx-field-span-2">
              <label htmlFor="apyx-adv-newowner">新冷钱包 Owner 地址（两步移交，须新 Owner 调 acceptOwnership）</label>
              <input id="apyx-adv-newowner" type="text" value={advDraft.newOwner} onChange={e => updateAdvDraft({ newOwner: e.target.value })} placeholder="0x…" />
            </div>
          ) : null}

          {(advDraft.action === 'withdrawToken' || advDraft.action === 'rescueERC20') ? <>
            <div className="apyx-field">
              <label htmlFor="apyx-adv-taddr">代币合约地址</label>
              <input id="apyx-adv-taddr" type="text" value={advDraft.tokenAddress} onChange={e => updateAdvDraft({ tokenAddress: e.target.value })} />
              <div className="apyx-preset-row">
                <button type="button" className="apyx-seg-btn" onClick={() => updateAdvDraft({ tokenAddress: APYX_CONTRACTS.usdc })}>USDC</button>
                <button type="button" className="apyx-seg-btn" onClick={() => updateAdvDraft({ tokenAddress: APYX_CONTRACTS.apxUsd })}>apxUSD</button>
              </div>
            </div>
            <div className="apyx-field"><label htmlFor="apyx-adv-to">接收地址 to</label><input id="apyx-adv-to" type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} /></div>
            {advDraft.action === 'withdrawToken' ? (
              <div className="apyx-field"><label htmlFor="apyx-adv-raw">最小单位 amountRaw</label><input id="apyx-adv-raw" type="text" value={advDraft.amountRaw} onChange={e => updateAdvDraft({ amountRaw: e.target.value })} /></div>
            ) : null}
          </> : null}

          {advDraft.action === 'withdrawETH' ? <>
            <div className="apyx-field"><label htmlFor="apyx-adv-ethto">接收地址 to</label><input id="apyx-adv-ethto" type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-adv-wei">数量（wei）</label><input id="apyx-adv-wei" type="text" value={advDraft.amountWei} onChange={e => updateAdvDraft({ amountWei: e.target.value })} /></div>
          </> : null}
        </div>

        {showAdvGuard ? (
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>链上护栏参数 GuardConfig</h3>
              <div className="apyx-btn-row">
                {v?.ownerMaxBuyPriceRaw ? <button type="button" className="button secondary" onClick={() => updateAdvGuard(guardDraftFromVaultState(v))}>载入当前链上护栏</button> : null}
                <button type="button" className="button secondary" onClick={() => updateAdvGuard(DEFAULT_VAULT_GUARD_DRAFT)}>使用默认护栏</button>
              </div>
            </div>
            <div className="apyx-form-grid">
              <div className="apyx-field"><label htmlFor="apyx-ag-maxbuy">Owner 最高买价（USD）</label><input id="apyx-ag-maxbuy" type="text" value={advDraft.guard.ownerMaxBuyPrice} onChange={e => updateAdvGuard({ ownerMaxBuyPrice: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-mindisc">最小折价（bps）</label><input id="apyx-ag-mindisc" type="text" value={advDraft.guard.minBuyDiscountBps} onChange={e => updateAdvGuard({ minBuyDiscountBps: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-maxdur">订单最长有效期（60–600s）</label><input id="apyx-ag-maxdur" type="text" value={advDraft.guard.maxOrderDuration} onChange={e => updateAdvGuard({ maxOrderDuration: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-mincr">预言机 CR 下限</label><input id="apyx-ag-mincr" type="text" value={advDraft.guard.minOracleCr} onChange={e => updateAdvGuard({ minOracleCr: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-maxcr">预言机 CR 上限</label><input id="apyx-ag-maxcr" type="text" value={advDraft.guard.maxOracleCr} onChange={e => updateAdvGuard({ maxOracleCr: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-stale">预言机陈旧上限（秒）</label><input id="apyx-ag-stale" type="text" value={advDraft.guard.maxOracleStaleSec} onChange={e => updateAdvGuard({ maxOracleStaleSec: e.target.value })} /></div>
              <div className="apyx-field">
                <label>卖单开关</label>
                <label className="apyx-check">
                  <input type="checkbox" checked={advDraft.guard.allowSellOrders} onChange={e => updateAdvGuard({ allowSellOrders: e.target.checked })} />
                  <span>允许 Vault 签发退出卖单</span>
                </label>
              </div>
              <div className="apyx-field"><label htmlFor="apyx-ag-minsell">Owner 最低卖价（USD）</label><input id="apyx-ag-minsell" type="text" value={advDraft.guard.ownerMinSellPrice} onChange={e => updateAdvGuard({ ownerMinSellPrice: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-sellratio">卖单最低 CR 比例（bps）</label><input id="apyx-ag-sellratio" type="text" value={advDraft.guard.minSellCrRatioBps} onChange={e => updateAdvGuard({ minSellCrRatioBps: e.target.value })} /></div>
            </div>
          </div>
        ) : null}

        {advError || advBlocker ? <Callout tone={advError ? 'error' : 'info'}>{advError ?? advBlocker}</Callout> : null}

        <div className="apyx-btn-row">
          <button type="button" className="button primary" disabled={busy !== null || !!advBlocker} title={advBlocker ?? undefined} onClick={() => void handleGenerateAdvanced()}>
            {busy === 'adv-gen' ? '生成中…' : '生成载荷'}
          </button>
          {advReply ? <>
            {activeWallet ? (
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignAdvancedWalletTx}
                title={advWalletBtnTip}
                onClick={handleSendAdvancedViaWallet}
              >
                <Send size={14} aria-hidden="true" /> 用 {activeWallet.name} 直接发送
              </button>
            ) : null}
            {advSafe?.ok ? (
              <button
                type="button"
                className="button secondary"
                onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => {
                  const ok = downloadJsonFile(advSafe.filename, advSafe.json);
                  setNotice({ tone: ok ? 'info' : 'warning', text: ok ? `已下载 ${advSafe.filename}，可直接拖入 Safe Transaction Builder 签署` : '浏览器拦截下载，请点右侧复制 JSON 或 data' });
                })}
              >
                <Download size={14} aria-hidden="true" /> 下载 Safe JSON
              </button>
            ) : null}
            <button type="button" className="button secondary" onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => handleCopyTag('adv-data', advReply.data))}>
              <Copy size={14} aria-hidden="true" /> {copiedTag === 'adv-data' ? '已复制 data' : '复制 data'}
            </button>
            <button type="button" className="button secondary" onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => handleCopyTag('adv-json', formatOwnerCalldataPayloadJson(advReply)))}>
              <Copy size={14} aria-hidden="true" /> {copiedTag === 'adv-json' ? '已复制载荷' : '复制 JSON'}
            </button>
          </> : null}
        </div>

        {advReply ? (
          <div className="apyx-subcard" aria-label="生成的高级交易载荷">
            <div className="apyx-subcard-head">
              <h3>{advReply.method}</h3>
              <span className="apyx-pill ok">chainId = 1</span>
            </div>
            {advReply.warnings.map((warn, idx) => <Callout key={idx} tone="warning">{warn}</Callout>)}
            <dl className="apyx-kv-grid">
              <div><dt>目标合约 (to)</dt><dd className="apyx-mono">{advReply.to ?? 'null（合约部署）'}</dd></div>
              <div><dt>附带 ETH (value)</dt><dd className="apyx-mono">{advReply.value}</dd></div>
            </dl>
            <p className="apyx-ref-foot"><strong>操作摘要：</strong>{advReply.description}</p>
            <pre className="apyx-code-block">{advReply.data}</pre>
          </div>
        ) : null}
      </div>
    </details>
  </div>;
}
