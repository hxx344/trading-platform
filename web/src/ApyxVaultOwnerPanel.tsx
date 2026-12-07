// Apyx ERC-1271 代理金库「极简冷钱包 Owner 操作台」（#/apyx/wallet 已就绪态）。
// 替代原有 13 项底层 Calldata 下拉框：
// 1) 开跑前 3 步检查清单（合约就绪 → 转入 USDC → 授权 CoW）；
// 2) 浏览器钱包（MetaMask / Rabby / OKX / 硬件钱包插件）一键直签 + Safe Transaction Builder JSON 一键导出双通道；
// 3) 3 张高频人话操作卡（授权 CoW、向金库转入 USDC、提取金库资金，全部人类可读数字，零 1e6/1e18/wei 心算）；
// 4) 暂停锁定态醒目一键 unpause；低频专家管理与完整 13 项 Calldata 生成器收进折叠区。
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
import { sameApyxAddress } from './apyx-address.ts';
import {
  buildVaultRejectAddresses,
  isVaultRecoveryIntent,
  normalizeOfflineExecState,
  sameVaultBinding,
  vaultBackendConflictReason,
  vaultIntentBlocker,
  vaultPendingOwnerConflictReason,
  type VaultBinding,
} from './apyx-vault-binding.ts';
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
  createReadOnlyJsonRpcProvider,
  discoverBrowserWallets,
  fetchBrowserTxReceiptOnce,
  formatBrowserWalletError,
  isValidReadOnlyRpcUrl,
  READONLY_MAINNET_RPC_PRESETS,
  readBrowserWalletState,
  readOnchainEthBalanceWei,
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
  offlineEmergency?: boolean;
  onOfflineEmergencyChange?: (next: boolean) => void;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}

const OFFLINE_RECOVERY_HINT_TAG = Symbol('vaultOfflineRecoveryHint');
function markSuggestOffline(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) {
    try {
      (err as Record<symbol, unknown>)[OFFLINE_RECOVERY_HINT_TAG] = true;
    } catch { /* ignore */ }
  }
  return err;
}
function hasSuggestOfflineHint(err: unknown): boolean {
  return typeof err === 'object' && err !== null && Boolean((err as Record<symbol, unknown>)[OFFLINE_RECOVERY_HINT_TAG]);
}

interface VaultPreview {
  intent: VaultIntent;
  call: VaultOwnerCalldataReply;
  provider: Eip1193Provider | null;
  unverifiedOffline: boolean;
  localEmergencyBypass: boolean;
}

interface ReadOnlyVaultVerification {
  url: string;
  host: string;
  provider: Eip1193Provider;
  onchainOwner: string;
  onchainPendingOwner: string;
  onchainPaused: boolean;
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

export function ApyxVaultOwnerPanel({
  state,
  binding,
  liveError,
  offlineEmergency = false,
  onOfflineEmergencyChange,
  onRefresh,
  onExpired,
  onCopy,
}: ApyxVaultOwnerPanelProps) {
  const dialog = useDialogGuard();
  const [forceOfflineRecovery, setForceOfflineRecovery] = useState(false);
  const effectiveOffline = Boolean(offlineEmergency || forceOfflineRecovery);
  const effectiveState = effectiveOffline && binding
    ? normalizeOfflineExecState(state, binding)
    : state;
  const stateRef = useRef(effectiveState);
  stateRef.current = effectiveState;
  const bindingRef = useRef(binding);
  bindingRef.current = binding;

  const w = effectiveState.wallet;
  const v = w.vault;
  const oc = w.onchain;
  const vaultAddr = binding?.vaultAddress ?? '';
  const ownerAddr = binding?.owner ?? '';
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;
  const offlineRecoveryRef = useRef(false);
  offlineRecoveryRef.current = effectiveOffline;
  const canToggleOffline = Boolean(binding && (!offlineEmergency || onOfflineEmergencyChange));
  const setOfflineEmergencyMode = (next: boolean) => {
    if (onOfflineEmergencyChange) {
      onOfflineEmergencyChange(next);
    } else {
      setForceOfflineRecovery(next);
    }
  };
  // L054：按金库/绑定单调递增的已确认链上交易最低块高水位（切金库/切绑定清零）
  const minConfirmedBlockRef = useRef(0);
  const noteConfirmedBlock = (blockNumber: number | null | undefined) => {
    if (typeof blockNumber === 'number' && Number.isSafeInteger(blockNumber) && blockNumber > minConfirmedBlockRef.current) {
      minConfirmedBlockRef.current = blockNumber;
    }
  };
  const vaultVerifyOpts = () => ({
    ...(minConfirmedBlockRef.current > 0 ? { minBlockNumber: minConfirmedBlockRef.current } : {}),
    requireCurrentHead: true,
  });

  // 浏览器钱包连接与跟踪态
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState('');
  const [walletConn, setWalletConn] = useState<BrowserWalletConnection | null>(null);
  const [pendingTx, setPendingTx] = useState<{ txHash: string; label: string; status: 'pending' | 'confirmed' | 'reverted' } | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);

  // P1-4：纯 Safe 无浏览器插件时的本机独立只读主网 RPC 核验状态（仅限 CSP 精确白名单 4 个预设源站）
  const [readOnlyRpcUrl, setReadOnlyRpcUrl] = useState(READONLY_MAINNET_RPC_PRESETS[0]?.url ?? '');
  const [readOnlyCheck, setReadOnlyCheck] = useState<ReadOnlyVaultVerification | null>(null);
  const [readOnlyError, setReadOnlyError] = useState<string | null>(null);
  const [indepPendingOwner, setIndepPendingOwner] = useState<string | null>(null);

  const activeWallet = wallets.find(item => item.id === selectedWalletId) ?? wallets[0] ?? null;
  const effectiveReadProvider: Eip1193Provider | null = activeWallet?.provider ?? readOnlyCheck?.provider ?? null;
  const providerRef = useRef<Eip1193Provider | null>(effectiveReadProvider);
  providerRef.current = effectiveReadProvider;
  const hasIndependentOnchainCheck = Boolean(effectiveReadProvider);

  const blockerFor = (body: VaultIntent): string | null => {
    const base = vaultIntentBlocker(stateRef.current.wallet, bindingRef.current, body, liveErrorRef.current, {
      offlineEmergency: offlineRecoveryRef.current,
      hasIndependentProvider: Boolean(providerRef.current),
    });
    if (base) return base;
    if (!isVaultRecoveryIntent(body) && !providerRef.current) {
      return '未完成本机独立链上核验（无浏览器钱包插件且未通过独立只读主网 RPC 复核），已阻断正向入金/授权/改参操作';
    }
    return null;
  };
  const fundingError = blockerFor({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1' });
  const recoveryError = blockerFor({ action: 'pause', vaultAddress: vaultAddr });
  const unpauseError = blockerFor({ action: 'unpause', vaultAddress: vaultAddr });
  const allowance = (token: 'USDC' | 'apxUSD') => (token === 'USDC' ? oc?.usdcAllowanceRaw : oc?.apxAllowanceRaw) ?? null;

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

  // 折叠的高级 13 项原始 Calldata 工具状态
  const [advDraft, setAdvDraft] = useState<VaultOwnerCalldataDraft>(() => ({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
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
  const [advSuggestOffline, setAdvSuggestOffline] = useState(false);
  const [guardSelected, setGuardSelected] = useState(false);
  const advDraftSeqRef = useRef(0);
  const checkAbortRef = useRef<AbortController | null>(null);
  const visibleCall = (preview: VaultPreview | null) =>
    preview && preview.provider === effectiveReadProvider && !blockerFor(preview.intent) ? preview.call : null;
  const advReply = visibleCall(advPreview);
  const exportedCall = visibleCall(exportedPreview);

  // 统一更新高级 13 项草稿：任何字段或预设变动一律递增草稿代次并清空已生成的陈旧载荷，防止在途旧响应或导出与当前输入错配
  const updateAdvDraft = (patch: Partial<VaultOwnerCalldataDraft> | ((prev: VaultOwnerCalldataDraft) => VaultOwnerCalldataDraft)) => {
    advDraftSeqRef.current += 1;
    setAdvDraft(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }));
    setAdvPreview(null);
    setAdvError(null);
    setAdvSuggestOffline(false);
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
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string; suggestOffline?: boolean } | null>(null);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  const formatErrorWithOfflineHint = (error: unknown, fallback: string): { text: string; suggestOffline: boolean } => {
    const suggestOffline = hasSuggestOfflineHint(error) && Boolean(bindingRef.current) && !offlineRecoveryRef.current;
    const baseMsg = formatBrowserWalletError(error, fallback);
    return {
      text: suggestOffline
        ? `${baseMsg}（若怀疑后端异常、误拒或被篡改，可点击「切换至纯本机应急恢复模式」绕过后端独立编码恢复交易）`
        : baseMsg,
      suggestOffline,
    };
  };

  useEffect(() => {
    quickDraftSeq.current += 1;
    advDraftSeqRef.current += 1;
    setExportedPreview(null);
    setAdvPreview(null);
    setAdvError(null);
    setAdvSuggestOffline(false);
    setIndepPendingOwner(null);
  }, [effectiveOffline]);

  useEffect(() => {
    return discoverBrowserWallets(found => {
      setWallets(found);
      setSelectedWalletId(prev => (prev && found.some(item => item.id === prev) ? prev : (found[0]?.id ?? '')));
    });
  }, []);

  // 被动同步浏览器钱包连接状态并监听切号/切链；切换插件时立即清空旧钱包连接态与独立 pendingOwner 缓存防误显示
  useEffect(() => {
    setWalletConn(null);
    setIndepPendingOwner(null);
    if (activeWallet) setReadOnlyCheck(null);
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
      setIndepPendingOwner(null);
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
    const snapVault = bindingRef.current?.vaultAddress ?? '';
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
      if (ctrl.signal.aborted || (bindingRef.current?.vaultAddress ?? '') !== snapVault) return;
      if (!receipt) {
        if (!silent) {
          setNotice({ tone: 'info', text: '交易还在等待链上确认，稍后再查' });
        }
        return;
      }
      clearPendingBrowserTx();
      setPendingTx({ txHash: txHashSnap, label: labelSnap, status: receipt.status });
      setIndepPendingOwner(null);
      setReadOnlyCheck(null);
      if (receipt.status === 'confirmed') {
        noteConfirmedBlock(receipt.blockNumber);
      }
      setNotice({
        tone: receipt.status === 'confirmed' ? 'info' : 'error',
        text: receipt.status === 'confirmed'
          ? `「${labelSnap}」已确认（区块 #${receipt.blockNumber ?? '—'}）`
          : `「${labelSnap}」链上执行失败（reverted），请到 Etherscan 查看`,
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
      setNotice({ tone: 'info', text: '已切换到以太坊主网' });
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '切换网络失败') });
    } finally {
      setBusySync(null);
    }
  };

  useEffect(() => {
    minConfirmedBlockRef.current = 0;
    setReadOnlyCheck(null);
    setReadOnlyError(null);
    setIndepPendingOwner(null);
  }, [vaultAddr, binding?.owner, binding?.operator, binding?.expectedCodeHash, binding?.domainName, binding?.domainVersion]);

  const handleVerifyReadOnlyRpc = async (overrideUrl?: string) => {
    if (busyRef.current) return;
    const rawUrl = (overrideUrl ?? readOnlyRpcUrl).trim();
    if (!isValidReadOnlyRpcUrl(rawUrl)) {
      setReadOnlyError('纯 Safe 浏览器直连仅支持页面 CSP 白名单预设主网只读 RPC（PublicNode / LlamaRPC / 1RPC / dRPC）；自定义节点请改用浏览器钱包插件（EIP-1193）');
      return;
    }
    const pin = bindingRef.current;
    if (!pin) {
      setReadOnlyError('请先完成本机金库身份核对，再执行独立只读 RPC 链上复核');
      return;
    }
    setBusySync('ro-rpc');
    setReadOnlyError(null);
    setNotice(null);
    if (readOnlyCheck && readOnlyCheck.url !== rawUrl) {
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
    }
    try {
      const roProvider = createReadOnlyJsonRpcProvider(rawUrl);
      const { verifyWalletVault } = await import('./apyx-vault-intent.ts');
      const verified = await verifyWalletVault(
        roProvider,
        pin,
        { action: 'pause', vaultAddress: pin.vaultAddress },
        null,
        vaultVerifyOpts(),
      );
      if (!dialog.isAlive() || !sameVaultBinding(bindingRef.current, pin)) return;
      const host = new URL(rawUrl).host;
      setReadOnlyRpcUrl(rawUrl);
      setIndepPendingOwner(verified.onchainPendingOwner);
      setReadOnlyCheck({
        url: rawUrl,
        host,
        provider: roProvider,
        onchainOwner: verified.onchainOwner,
        onchainPendingOwner: verified.onchainPendingOwner,
        onchainPaused: verified.onchainPaused,
      });
      setExportedPreview(null);
      setAdvPreview(null);
      const pendingConflict = offlineRecoveryRef.current
        ? null
        : vaultPendingOwnerConflictReason(stateRef.current.wallet, verified.onchainPendingOwner);
      setNotice(pendingConflict
        ? {
          tone: 'warning',
          text: `已通过独立只读主网 RPC（${host}）完成核验，但发现${pendingConflict}；如需接管或自救请切换至纯本机应急恢复模式`,
          suggestOffline: true,
        }
        : {
          tone: 'info',
          text: `已通过独立只读主网 RPC（${host}）完成 eth_getCode 与 getState() 核验，纯 Safe 通道现已解锁`,
        });
    } catch (error) {
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
      const msg = formatBrowserWalletError(error, '独立只读 RPC 链上核验失败');
      setReadOnlyError(msg);
      setNotice({ tone: 'error', text: msg });
    } finally {
      setBusySync(null);
    }
  };

  const handleLoadOnchainGuard = async () => {
    if (busyRef.current) return;
    const readProvider = providerRef.current;
    const pin = bindingRef.current;
    if (!readProvider || !pin) {
      setNotice({ tone: 'error', text: '需要连接浏览器钱包或通过独立只读 RPC 核验后才能从独立节点读取链上护栏' });
      return;
    }
    setBusySync('load-guard');
    setNotice(null);
    try {
      const { verifyWalletVault } = await import('./apyx-vault-intent.ts');
      const verified = await verifyWalletVault(
        readProvider,
        pin,
        { action: 'pause', vaultAddress: pin.vaultAddress },
        null,
        vaultVerifyOpts(),
      );
      if (!dialog.isAlive() || !sameVaultBinding(bindingRef.current, pin) || providerRef.current !== readProvider) return;
      setIndepPendingOwner(verified.onchainPendingOwner);
      updateAdvGuard(guardDraftFromVaultState(verified.onchainGuard));
      const pendingConflict = offlineRecoveryRef.current
        ? null
        : vaultPendingOwnerConflictReason(stateRef.current.wallet, verified.onchainPendingOwner);
      setNotice(pendingConflict
        ? { tone: 'warning', text: `已从独立节点载入链上护栏，但发现${pendingConflict}`, suggestOffline: true }
        : { tone: 'info', text: '已直接从独立链上节点载入当前 Vault 护栏参数，请逐项核对后再签发' });
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '从独立节点读取链上护栏失败') });
    } finally {
      setBusySync(null);
    }
  };

  const fetchCalldata = async (body: VaultIntent, previewOnly = false): Promise<VaultPreview | null> => {
    const blocker = blockerFor(body);
    if (blocker) throw new Error(blocker);
    const readProvider = providerRef.current;
    const isRecovery = isVaultRecoveryIntent(body);
    if (!isRecovery && !readProvider) {
      throw new Error('未完成本机独立链上核验（请安装浏览器钱包或通过独立只读主网 RPC 核验），已阻断正向操作');
    }
    const pin = bindingRef.current;
    try {
      const { encodeVaultIntent, VaultIntentMismatchError, verifyVaultIntent, verifyWalletVault } = await import('./apyx-vault-intent.ts');
      const local = encodeVaultIntent(body);
      const bypassBackend = isRecovery && offlineRecoveryRef.current;
      let call: VaultOwnerCalldataReply;
      let localEmergencyBypass = false;

      if (bypassBackend) {
        call = local;
        localEmergencyBypass = true;
      } else {
        // P1 #2：仅包裹 api() 的网络/5xx/超时故障用于恢复通道降级；绝不吞掉 verifyVaultIntent 篡改报错、4xx 拒绝或独立节点核验错。
        let remoteRes: unknown;
        let backendOutage = false;
        try {
          remoteRes = await api<unknown>(`${APYX_EXEC_BASE}/vault/owner-calldata`, { body, timeoutMs: 25_000 });
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) throw err;
          const isTimeoutErr = typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'TimeoutError';
          if (isRecovery && (err instanceof TypeError || isTimeoutErr || (err instanceof ApiError && err.status >= 500))) {
            backendOutage = true;
          } else if (err instanceof TypeError || isTimeoutErr || (err instanceof ApiError && err.status >= 400)) {
            throw markSuggestOffline(err);
          } else {
            throw err;
          }
        }
        if (backendOutage) {
          call = local;
          localEmergencyBypass = true;
        } else {
          try {
            call = verifyVaultIntent(local, remoteRes);
          } catch (err) {
            if (err instanceof VaultIntentMismatchError) throw markSuggestOffline(err);
            throw err;
          }
        }
      }
      let verifiedPendingOwner: string | null = null;
      if (previewOnly && readProvider) {
        const verified = await verifyWalletVault(
          readProvider,
          pin,
          body,
          null,
          vaultVerifyOpts(),
        );
        verifiedPendingOwner = verified.onchainPendingOwner;
        const pendingConflict = offlineRecoveryRef.current
          ? null
          : vaultPendingOwnerConflictReason(stateRef.current.wallet, verified.onchainPendingOwner);
        if (pendingConflict && !call.warnings.includes(pendingConflict)) {
          call = { ...call, warnings: [...call.warnings, pendingConflict] };
        }
      }

      const currentBlocker = blockerFor(body);
      if (currentBlocker) throw new Error(currentBlocker);
      if (providerRef.current !== readProvider) throw new Error('浏览器钱包或只读核验节点已切换，请重新核验');
      if (pin ? !sameVaultBinding(bindingRef.current, pin) : bindingRef.current !== null) {
        throw new Error('核验期间本机金库绑定已变化，请重新核验');
      }
      if (verifiedPendingOwner !== null && dialog.isAlive()) {
        setIndepPendingOwner(verifiedPendingOwner);
      }
      return {
        intent: body,
        provider: readProvider,
        call,
        unverifiedOffline: !readProvider,
        localEmergencyBypass,
      };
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
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, '导出前核验失败');
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
    }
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
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, '入金地址核验失败');
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
    }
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
      const curPin = bindingRef.current;
      if (
        body.action === 'acceptOwnership'
        || (
          isVaultRecoveryIntent(body)
          && (offlineRecoveryRef.current || liveErrorRef.current !== null || Boolean(vaultBackendConflictReason(curW, curPin)))
        )
      ) {
        return seq === draftSeq.current
          && Boolean(curPin && sameApyxAddress(curPin.vaultAddress, vaultAddr));
      }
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
          setNotice({ tone: 'warning', text: '生成期间金库或 Owner 有变化，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({
          tone: preview.unverifiedOffline ? 'warning' : 'info',
          text: preview.unverifiedOffline
            ? `已按本机身份离线编码「${opts.title}」（未完成本机独立链上核验，请在 Safe 签署前独立复核链上合约）`
            : `已生成「${opts.title}」（已通过独立节点核验），可下载 Safe JSON 或复制 data`,
        });
        return;
      }

      if (!activeWallet) {
        if (!isIdentityStillMatch()) {
          setNotice({ tone: 'warning', text: '生成期间金库或 Owner 有变化，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({
          tone: 'warning',
          text: preview.unverifiedOffline
            ? '未检测到钱包插件且未完成独立只读 RPC 核验，已按本机身份生成应急恢复 Safe JSON'
            : '未检测到钱包插件，已通过独立只读 RPC 核验并生成 Safe JSON 供离线签名',
        });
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
        setNotice({ tone: 'warning', text: '连接期间金库或 Owner 有变化，已中止签名，请核对后重试' });
        return;
      }

      const activePin = bindingRef.current;
      let requiredFrom: string;
      let preVerifiedOperator: string | null = null;
      let pendingConflictLine: string | null = null;
      if (opts.allowAnySender) {
        requiredFrom = conn.address;
      } else if (opts.requirePendingOwner) {
        if (!activePin) {
          throw new Error('尚未核对本机金库身份，无法执行 acceptOwnership');
        }
        const { verifyWalletVault } = await import('./apyx-vault-intent.ts');
        const verifiedAccept = await verifyWalletVault(activeWallet.provider, activePin, body, null, vaultVerifyOpts());
        if (!dialog.isAlive() || providerRef.current !== activeWallet.provider || !sameVaultBinding(bindingRef.current, activePin)) return;
        setIndepPendingOwner(verifiedAccept.onchainPendingOwner);
        preVerifiedOperator = verifiedAccept.onchainOperator;
        requiredFrom = verifiedAccept.onchainPendingOwner;
        pendingConflictLine = offlineRecoveryRef.current
          ? null
          : vaultPendingOwnerConflictReason(stateRef.current.wallet, verifiedAccept.onchainPendingOwner);
      } else {
        const candidate = opts.requiredSender !== undefined ? opts.requiredSender : activePin?.owner;
        if (!candidate || isZeroEthAddress(candidate)) {
          throw new Error('尚未读到链上金库 Owner，已按失败默认拒绝中止签名，请先刷新金库状态');
        }
        requiredFrom = candidate;
      }

      if (conn.address !== requiredFrom.toLowerCase()) {
        throw new Error(
          opts.requirePendingOwner
            ? `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是独立节点核实的待接收新 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包插件内切换账号`
            : `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是金库 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包插件内切换至冷钱包账号`,
        );
      }
      // 应急/异常/冲突态严禁把不可信后端 operatorAddress 纳入 rejectList，仅采信本机 pin.operator 与独立节点核实的 onchainOperator
      const preRejectList = buildVaultRejectAddresses({
        wallet: stateRef.current.wallet,
        pin: activePin,
        liveError: liveErrorRef.current,
        offlineEmergency: offlineRecoveryRef.current || Boolean(pendingConflictLine),
        onchainOperator: preVerifiedOperator,
        extraReject: opts.rejectAddresses,
      });
      if (preRejectList.some(a => a.toLowerCase() === conn.address)) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与 Operator 热钱包相同，请切换至冷钱包或独立钱包');
      }

      const ok = await dialog.confirm(
        [
          `确认使用 ${activeWallet.name} 在以太坊主网签署并发送以下交易？`,
          `操作：${reply.description}`,
          `发送钱包：${conn.address}`,
          `目标合约：${reply.to}`,
          `方法：${reply.method}`,
          '附带 ETH：0',
          ...(preview.localEmergencyBypass ? ['通道：纯本机应急独立编码（已绕过后端）'] : []),
          ...(pendingConflictLine ? [`警告：${pendingConflictLine}`] : []),
          ...(reply.warnings.length > 0 ? [`注意：${reply.warnings.join('；')}`] : []),
        ].join('\n'),
        { title: opts.title, confirmLabel: '唤起钱包签名', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;

      const { verifyWalletVault } = await import('./apyx-vault-intent.ts');
      const postPin = bindingRef.current;
      const verifiedPost = await verifyWalletVault(
        activeWallet.provider,
        postPin,
        body,
        null,
        vaultVerifyOpts(),
      );
      if (
        dialog.isAlive()
        && providerRef.current === activeWallet.provider
        && (postPin ? sameVaultBinding(bindingRef.current, postPin) : bindingRef.current === null)
      ) {
        setIndepPendingOwner(verifiedPost.onchainPendingOwner);
      }
      if (
        opts.requirePendingOwner
        && (verifiedPost.onchainPendingOwner.toLowerCase() !== requiredFrom.toLowerCase()
          || conn.address !== verifiedPost.onchainPendingOwner.toLowerCase())
      ) {
        setNotice({ tone: 'warning', text: '确认期间链上待接收的新 Owner 已变化，已中止签名，请重新核对' });
        return;
      }
      // 弹窗确认返回后防漂移复核（L091）：若金库绑定或 Owner / pendingOwner 在弹窗期间发生变化，中止广播
      if (!dialog.isAlive() || !isIdentityStillMatch() || blockerFor(body)) {
        setNotice({ tone: 'warning', text: '确认期间金库或 Owner 有变化，已中止签名，请核对后重试' });
        return;
      }
      const postPendingConflict = offlineRecoveryRef.current
        ? null
        : vaultPendingOwnerConflictReason(stateRef.current.wallet, verifiedPost.onchainPendingOwner);
      const finalRejectList = buildVaultRejectAddresses({
        wallet: stateRef.current.wallet,
        pin: bindingRef.current,
        liveError: liveErrorRef.current,
        offlineEmergency: offlineRecoveryRef.current || Boolean(postPendingConflict),
        onchainOperator: verifiedPost.onchainOperator,
        extraReject: opts.rejectAddresses,
      });
      if (finalRejectList.some(a => a.toLowerCase() === conn.address)) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与独立节点核实的 Operator 热钱包相同，请切换至冷钱包或独立钱包');
      }

      const sent = await sendBrowserTx(activeWallet.provider, {
        expectedFrom: requiredFrom,
        rejectFrom: finalRejectList,
        to: reply.to,
        data: reply.data,
      });
      checkAbortRef.current?.abort();
      setIndepPendingOwner(null);
      setReadOnlyCheck(null);
      savePendingBrowserTx({
        txHash: sent.txHash,
        kind: 'owner_action',
        label: opts.title,
        from: sent.from,
        startedAt: Date.now(),
        vaultAddress: bindingRef.current?.vaultAddress ?? undefined,
      });
      setPendingTx({ txHash: sent.txHash, label: opts.title, status: 'pending' });
      setNotice({ tone: 'info', text: `已发送「${opts.title}」（${shortHex(sent.txHash, 10, 6)}），等待链上确认…` });

      pollAbortRef.current?.abort();
      const ctrl = new AbortController();
      pollAbortRef.current = ctrl;
      try {
        const receipt = await waitForBrowserTxReceipt(activeWallet.provider, sent.txHash, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        clearPendingBrowserTx();
        setPendingTx({ txHash: sent.txHash, label: opts.title, status: receipt.status });
        setIndepPendingOwner(null);
        setReadOnlyCheck(null);
        if (receipt.status === 'confirmed') {
          noteConfirmedBlock(receipt.blockNumber);
          setNotice({ tone: 'info', text: `「${opts.title}」已确认（区块 #${receipt.blockNumber ?? '—'}）` });
        } else {
          setNotice({ tone: 'error', text: `「${opts.title}」链上执行失败（reverted），请检查余额或到 Etherscan 查看` });
        }
        await onRefresh();
      } catch (pollErr) {
        if (!ctrl.signal.aborted) {
          setNotice({ tone: 'warning', text: pollErr instanceof Error ? pollErr.message : '等待链上确认超时，请稍后刷新查看结果' });
        }
      }
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, `${opts.title}失败`);
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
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

  const handleQuickWithdraw = async (mode: 'wallet' | 'safe') => {
    if (busyRef.current) return;
    let ethWeiForWithdraw: string | null = null;
    if (withdrawAsset === 'ETH' && withdrawAll) {
      if (!effectiveReadProvider || !vaultAddr) {
        setNotice({
          tone: 'error',
          text: '提取全部 ETH 须连接浏览器钱包或通过独立只读主网 RPC 读取链上余额（不采信后端快照）；无独立节点时请取消勾选「提取全部」并手动填写数量',
        });
        return;
      }
      setBusySync('withdraw-eth-read');
      try {
        ethWeiForWithdraw = await readOnchainEthBalanceWei(effectiveReadProvider, vaultAddr);
      } catch (error) {
        if (dialog.isAlive()) {
          setNotice({ tone: 'error', text: formatBrowserWalletError(error, '从独立节点读取金库 ETH 余额失败') });
        }
        return;
      } finally {
        setBusySync(null);
      }
      if (!dialog.isAlive() || busyRef.current) return;
    }
    const req = buildQuickWithdrawRequest({
      vaultAddress: vaultAddr,
      asset: withdrawAsset,
      withdrawAll,
      amount: withdrawAmount,
      to: withdrawTo,
      vaultEthWei: ethWeiForWithdraw,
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

  const handleQuickPause = (mode: 'wallet' | 'safe') => {
    void executeOwnerAction(`pause-${mode}`, { action: 'pause', vaultAddress: vaultAddr }, mode, {
      title: '应急暂停金库 (pause)',
    });
  };

  const handleQuickUnpause = (mode: 'wallet' | 'safe') => {
    void executeOwnerAction(`unpause-${mode}`, { action: 'unpause', vaultAddress: vaultAddr }, mode, {
      title: '解除金库链上锁定 (unpause)',
    });
  };

  const handleGenerateAdvanced = async () => {
    if (busyRef.current || advBlocker || !advRequest.ok) return;
    setAdvError(null);
    setAdvSuggestOffline(false);
    const seq = advDraftSeqRef.current;
    setBusySync('adv-gen');
    try {
      const preview = await fetchCalldata(advRequest.body, true);
      if (preview && seq === advDraftSeqRef.current && dialog.isAlive()) {
        setAdvPreview(preview);
      }
    } catch (error) {
      if (seq === advDraftSeqRef.current && dialog.isAlive()) {
        const formatted = formatErrorWithOfflineHint(error, '生成高级 Calldata 失败');
        setAdvError(formatted.text);
        setAdvSuggestOffline(formatted.suggestOffline);
      }
    } finally {
      setBusySync(null);
    }
  };

  const handleSendAdvancedViaWallet = () => {
    if (!advReply || !advPreview) return;
    void executeOwnerAction('adv-send', advPreview.intent, 'wallet', {
      requirePendingOwner: advDraft.action === 'acceptOwnership',
      title: `高级操作 · ${advDraft.action}`,
    });
  };

  const checklist = vaultReadyChecklist(effectiveState, fundingError);
  const backendConflict = effectiveOffline ? null : vaultBackendConflictReason(w, binding);
  const effectiveIndepPendingOwner = indepPendingOwner ?? readOnlyCheck?.onchainPendingOwner ?? null;
  const pendingOwnerConflict = effectiveOffline ? null : vaultPendingOwnerConflictReason(w, effectiveIndepPendingOwner);
  const effectiveBackendConflict = backendConflict ?? pendingOwnerConflict;
  const ownerMatchesConnected = Boolean(walletConn && ownerAddr && walletConn.address === ownerAddr.toLowerCase());
  const quickApprove = buildQuickApproveRequest(vaultAddr, approveToken, approveAmount, allowance(approveToken));
  const approveBlocked = !quickApprove.ok || Boolean(blockerFor(quickApprove.body));
  const advRequest = buildOwnerCalldataRequest(advDraft, allowance(advDraft.token));
  const advBlocker = advDraft.action === 'setGuardConfig' && !guardSelected
    ? '请先载入当前链上护栏、选择默认护栏或编辑参数'
    : advRequest.ok ? blockerFor(advRequest.body) : advRequest.error;
  // 严格失败默认拒绝：未读到本机 Owner 时绝不放行普通 Owner 签名；
  // acceptOwnership 属于恢复操作：连接主网钱包且本机有绑定即允许发起，由独立节点实读 onchainPendingOwner 作为唯一权威并在签名前强校 conn.address === onchainPendingOwner。
  const canSignOwnerTx = Boolean(!recoveryError && activeWallet && walletConn && walletConn.isMainnet && ownerAddr && ownerMatchesConnected);
  const canSignDepositTx = Boolean(activeWallet && walletConn && walletConn.isMainnet);
  const canSignAcceptOwnership = Boolean(
    activeWallet
    && walletConn
    && walletConn.isMainnet
    && binding,
  );
  const canSignAdvancedWalletTx = advDraft.action === 'acceptOwnership'
    ? canSignAcceptOwnership
    : canSignOwnerTx;
  const ownerBtnTip = !activeWallet
    ? '未检测到钱包插件，可改用「Safe / Calldata」导出'
    : !walletConn
      ? '请先连接钱包'
      : !walletConn.isMainnet
        ? '请先切换到以太坊主网'
        : !ownerAddr
          ? '还没读到金库 Owner，请先刷新'
          : !ownerMatchesConnected
            ? `当前账号不是金库 Owner（应为 ${shortHex(ownerAddr, 8, 6)}）`
            : undefined;
  const depositBtnTip = !activeWallet
    ? '未检测到钱包插件，可复制金库地址手动转账'
    : !walletConn
      ? '请先连接钱包'
      : !walletConn.isMainnet
        ? '请先切换到以太坊主网'
        : undefined;
  const advWalletBtnTip = advDraft.action === 'acceptOwnership'
    ? (!binding
      ? '请先完成本机金库身份核对'
      : !activeWallet
        ? '未检测到钱包插件，可改用「Safe / Calldata」导出'
        : !walletConn
          ? '请先连接钱包'
          : !walletConn.isMainnet
            ? '请先切换到以太坊主网'
            : undefined)
    : ownerBtnTip;

  const exportedSafe = exportedCall ? buildSafeTxBuilderJson(exportedCall) : null;
  const advSafe = advReply ? buildSafeTxBuilderJson(advReply) : null;
  const showAdvGuard = advDraft.action === 'setGuardConfig';

  const vaultUsdcText = oc ? formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2) : '—';
  const vaultApxText = oc ? formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2) : '—';
  const vaultEthText = v?.vaultEthWei ? formatRawToken(v.vaultEthWei, 18, 5) : '—';

  return <div className="apyx-stack">
    {/* 1. 开跑前 3 步检查清单 */}
    {checklist.allDone && !fundingError ? (
      <section className="apyx-card apyx-ready-banner" aria-label="金库已就绪">
        <div className="apyx-card-head">
          <div className="apyx-ready-title">
            <CheckCircle2 size={16} className="apyx-num-ok" aria-hidden="true" />
            <h3>金库已就绪，可以启动实盘</h3>
          </div>
          <a href="#/apyx/trade" className="button primary">去启动实盘</a>
        </div>
      </section>
    ) : (
      <section className="apyx-card" aria-label="开跑前 3 步检查清单">
        <div className="apyx-card-head">
          <h3><ShieldCheck size={15} aria-hidden="true" /> 启动前检查</h3>
          <span className="apyx-pill info">完成后可启动实盘</span>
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
          <h3><ShieldAlert size={15} className="apyx-num-err" aria-hidden="true" /> 金库已锁定</h3>
          <span className="apyx-pill err">CoW 签名全部失效</span>
        </div>
        <p className="apyx-ref-foot">{unpauseError ?? '确认风险解除后，用冷钱包 Owner 调用 unpause() 恢复交易。'}</p>
        <div className="apyx-btn-row">
          <button
            type="button"
            className="button primary"
            disabled={busy !== null || !canSignOwnerTx || !!unpauseError}
            title={unpauseError ?? ownerBtnTip}
            onClick={() => handleQuickUnpause('wallet')}
          >
            {busy === 'unpause-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Unlock size={14} aria-hidden="true" />}
            用钱包解除锁定 (unpause)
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
        <h3><Wallet size={15} aria-hidden="true" /> 冷钱包 Owner 操作</h3>
        <div className="apyx-btn-row">
          <span className="apyx-pill info">服务器不接触 Owner 私钥</span>
          {canToggleOffline ? (
            <button
              type="button"
              className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
              disabled={busy !== null}
              onClick={() => setOfflineEmergencyMode(!effectiveOffline)}
            >
              {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
            </button>
          ) : null}
        </div>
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
              连接 {activeWallet?.name ?? '浏览器钱包'}
            </button>
          ) : <>
            <span className="apyx-pill info">{activeWallet?.name ?? '钱包'} · {shortHex(walletConn.address, 8, 6)}</span>
            <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'err'}`}>
              {chainIdLabel(walletConn.chainIdHex)}
            </span>
            {ownerAddr ? (
              <span className={`apyx-pill ${ownerMatchesConnected ? 'ok' : 'warn'}`}>
                {ownerMatchesConnected ? '是金库 Owner' : `非金库 Owner（应为 ${shortHex(ownerAddr, 6, 4)}）`}
              </span>
            ) : null}
            {!walletConn.isMainnet ? (
              <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleSwitchMainnet()}>
                切换到以太坊主网
              </button>
            ) : null}
          </>}
        </> : (
          <div className="apyx-stack">
            <div className="apyx-pill-row">
              <span className={`apyx-pill ${readOnlyCheck ? 'ok' : 'warn'}`}>
                {readOnlyCheck
                  ? `独立只读 RPC 已核验（${readOnlyCheck.host}）`
                  : '未完成本机独立链上核验 · 正向入金/授权/复制地址已锁定'}
              </span>
              {readOnlyCheck ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null}
                  onClick={() => {
                    setReadOnlyCheck(null);
                    setIndepPendingOwner(null);
                    setExportedPreview(null);
                    setAdvPreview(null);
                  }}
                >
                  清除只读核验
                </button>
              ) : null}
            </div>
            <p className="apyx-ref-foot">
              纯 Safe 无浏览器钱包插件时，使用白名单内的 4 个独立主网只读 RPC 完成 <code>eth_getCode</code> + <code>getState()</code> 复核；如需自定义节点，请连接浏览器钱包插件。未核验前仅开放暂停/撤权/提资离线编码。
            </p>
            <div className="apyx-inline-form">
              <select
                aria-label="选择独立只读以太坊主网 RPC 预设"
                value={readOnlyRpcUrl}
                disabled={busy !== null}
                onChange={e => {
                  const nextUrl = e.target.value;
                  setReadOnlyRpcUrl(nextUrl);
                  if (readOnlyCheck && readOnlyCheck.url !== nextUrl) {
                    setReadOnlyCheck(null);
                    setIndepPendingOwner(null);
                    setExportedPreview(null);
                    setAdvPreview(null);
                  }
                }}
              >
                {READONLY_MAINNET_RPC_PRESETS.map(preset => (
                  <option key={preset.url} value={preset.url}>{preset.label}（{new URL(preset.url).host}）</option>
                ))}
              </select>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null || !readOnlyRpcUrl.trim()}
                onClick={() => void handleVerifyReadOnlyRpc()}
              >
                {busy === 'ro-rpc' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
                独立链上核验
              </button>
            </div>
            <div className="apyx-preset-row">
              {READONLY_MAINNET_RPC_PRESETS.map(preset => (
                <button
                  key={preset.url}
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null}
                  onClick={() => {
                    setReadOnlyRpcUrl(preset.url);
                    void handleVerifyReadOnlyRpc(preset.url);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {readOnlyError ? <p className="apyx-num-err" role="status">{readOnlyError}</p> : null}
          </div>
        )}
      </div>

      {/* P2-7 / P1-18：后端宕机、异常或回报状态与本机绑定/独立节点冲突时提供纯本机应急恢复模式与快捷暂停通道 */}
      {(effectiveOffline || liveError || Boolean(binding && effectiveBackendConflict)) ? (
        <Callout tone="warning">
          <div className="apyx-stack">
            <span>
              {effectiveOffline
                ? `当前处于纯本机应急恢复模式：已忽略不可信后端字段${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}，按本机固定 6 元组直接编码暂停/撤权/提资/移交等恢复交易，严禁正向入金与授权。`
                : `检测到后端异常或状态与本机绑定/独立节点冲突${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}：可立即切换至纯本机应急恢复模式，绕过后端执行暂停/撤权/提资/接管。`}
            </span>
            <div className="apyx-btn-row">
              {canToggleOffline ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null}
                  onClick={() => setOfflineEmergencyMode(!effectiveOffline)}
                >
                  {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
                </button>
              ) : null}
              <button type="button" className="button secondary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickPause('wallet')}>
                钱包应急暂停 (pause)
              </button>
              <button type="button" className="apyx-seg-btn" disabled={busy !== null || !!recoveryError} onClick={() => handleQuickPause('safe')}>
                导出 pause Safe JSON
              </button>
            </div>
          </div>
        </Callout>
      ) : null}

      {notice ? (
        <Callout
          tone={notice.tone}
          action={{ label: '知道了', onClick: () => setNotice(null) }}
        >
          <div className="apyx-stack">
            <span>{notice.text}</span>
            {notice.suggestOffline && canToggleOffline && !effectiveOffline ? (
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null}
                  onClick={() => {
                    setOfflineEmergencyMode(true);
                    setNotice(null);
                  }}
                >
                  切换至纯本机应急恢复模式
                </button>
              </div>
            ) : null}
          </div>
        </Callout>
      ) : null}

      {pendingTx ? (
        <Callout tone={pendingTx.status === 'reverted' ? 'error' : 'info'}>
          <div>
            <strong>{pendingTx.label}：</strong>
            {pendingTx.status === 'pending' ? '等待链上确认…' : pendingTx.status === 'confirmed' ? '已确认' : '执行失败 (reverted)'}{' '}
            <a href={etherscanTxUrl(pendingTx.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
              {shortHex(pendingTx.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" />
            </a>
          </div>
          <div className="apyx-btn-row">
            {pendingTx.status === 'pending' && activeWallet ? (
              <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void checkPendingTxReceipt(false)}>
                {busy === 'check-receipt' ? '查询中…' : '查询结果'}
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
            <h3><ShieldCheck size={14} aria-hidden="true" /> 1. 授权 CoW 额度</h3>
            <div className="apyx-tabs" role="tablist" aria-label="授权币种">
              <button type="button" role="tab" aria-selected={approveToken === 'USDC'} className={`apyx-seg-btn${approveToken === 'USDC' ? ' active' : ''}`} onClick={() => updateQuick({ approveToken: 'USDC' })}>USDC</button>
              <button type="button" role="tab" aria-selected={approveToken === 'apxUSD'} className={`apyx-seg-btn${approveToken === 'apxUSD' ? ' active' : ''}`} onClick={() => updateQuick({ approveToken: 'apxUSD' })}>apxUSD</button>
            </div>
          </div>
          <p className="apyx-ref-foot">
            已授权：<strong>{oc ? (approveToken === 'USDC' ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, APYX_DECIMALS.usdc)} USDC` : `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, APYX_DECIMALS.apxUsd)} apxUSD`) : '—'}</strong>（不要无限授权）
          </p>
          <div className="apyx-field">
            <label htmlFor="apyx-q-app-amt">授权数量（{approveToken}，填 0 撤销）</label>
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
              钱包授权
            </button>
            <button type="button" className="button secondary" disabled={busy !== null || approveBlocked} onClick={() => handleQuickApprove('safe')}>
              <Download size={14} aria-hidden="true" /> Safe / Calldata
            </button>
          </div>
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickRevokeAll('wallet')}>
              撤销全部授权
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
            金库余额：<strong>{vaultUsdcText} USDC</strong>。{fundingError ?? '可用钱包转入，或复制地址手动转账。'}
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
              钱包转入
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
                  {asset}
                </button>
              ))}
            </div>
          </div>
          <p className="apyx-ref-foot">
            可提取：<strong>{withdrawAsset === 'USDC' ? `${vaultUsdcText} USDC` : withdrawAsset === 'apxUSD' ? `${vaultApxText} apxUSD` : `${vaultEthText} ETH`}</strong>
          </p>
          <label className="apyx-check">
            <input type="checkbox" checked={withdrawAll} onChange={e => updateQuick({ withdrawAll: e.target.checked })} />
            <span>提取全部 {withdrawAsset}</span>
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
            <button type="button" className="button primary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => void handleQuickWithdraw('wallet')}>
              {busy === 'withdraw-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Send size={14} aria-hidden="true" />}
              钱包提取
            </button>
            <button type="button" className="button secondary" disabled={busy !== null || !!recoveryError} onClick={() => void handleQuickWithdraw('safe')}>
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
              {exportedPreview?.unverifiedOffline ? <span className="apyx-pill warn">未独立链上核验</span> : null}
              <button type="button" className="apyx-seg-btn" onClick={() => setExportedPreview(null)}>关闭</button>
            </div>
          </div>
          {exportedPreview?.unverifiedOffline ? (
            <Callout tone="warning">
              ⚠️ 未完成本机独立链上核验：当前既无浏览器钱包插件也未通过独立只读 RPC 复核，此载荷仅按本机固定身份离线编码，请在 Safe 签署前独立核对目标合约代码与地址。
            </Callout>
          ) : null}
          <dl className="apyx-kv-grid">
            <div><dt>目标合约 (to)</dt><dd className="apyx-mono">{exportedCall.to}</dd></div>
            <div><dt>方法 / 附带 ETH</dt><dd className="apyx-mono">{exportedCall.method} · value = {exportedCall.value}</dd></div>
          </dl>
          <div className="apyx-btn-row">
            {exportedSafe?.ok ? <>
              <button
                type="button"
                className="button primary"
                onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => {
                  const ok = downloadJsonFile(exportedSafe.filename, exportedSafe.json);
                  setNotice({ tone: ok ? 'info' : 'warning', text: ok ? `已下载 ${exportedSafe.filename}，拖入 Safe Transaction Builder 即可签署` : '下载被浏览器拦截，请改用复制 Safe JSON' });
                })}
              >
                <Download size={14} aria-hidden="true" /> 下载 Safe JSON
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

    {/* 4. 折叠：低频高级 Owner 管理与完整 13 项原始 Calldata 工具 */}
    <details className="apyx-details">
      <summary>
        <ChevronDown size={15} aria-hidden="true" />
        <span>高级操作（改护栏、换 Operator、移交所有权等）</span>
      </summary>
      <div className="apyx-details-body">
        <div className="apyx-card-head">
          <h3><Terminal size={14} aria-hidden="true" /> 合约调用</h3>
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

          <div className="apyx-field">
            <label htmlFor="apyx-adv-vault">金库地址</label>
            <input id="apyx-adv-vault" type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value })} />
          </div>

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
              <label htmlFor="apyx-adv-newop">新 Operator 地址（填 0x000…0 撤销热钱包权限）</label>
              <input id="apyx-adv-newop" type="text" value={advDraft.newOperator} onChange={e => updateAdvDraft({ newOperator: e.target.value })} placeholder="0x…" />
            </div>
          ) : null}

          {advDraft.action === 'transferOwnership' ? (
            <div className="apyx-field apyx-field-span-2">
              <label htmlFor="apyx-adv-newowner">新 Owner 地址（新 Owner 需再调用 acceptOwnership 确认）</label>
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
            <div className="apyx-field"><label htmlFor="apyx-adv-to">接收地址</label><input id="apyx-adv-to" type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} /></div>
            {advDraft.action === 'withdrawToken' ? (
              <div className="apyx-field"><label htmlFor="apyx-adv-raw">数量（最小单位）</label><input id="apyx-adv-raw" type="text" value={advDraft.amountRaw} onChange={e => updateAdvDraft({ amountRaw: e.target.value })} /></div>
            ) : null}
          </> : null}

          {advDraft.action === 'withdrawETH' ? <>
            <div className="apyx-field"><label htmlFor="apyx-adv-ethto">接收地址</label><input id="apyx-adv-ethto" type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-adv-wei">数量（wei）</label><input id="apyx-adv-wei" type="text" value={advDraft.amountWei} onChange={e => updateAdvDraft({ amountWei: e.target.value })} /></div>
          </> : null}
        </div>

        {showAdvGuard ? (
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>链上护栏</h3>
              <div className="apyx-btn-row">
                {hasIndependentOnchainCheck ? (
                  <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleLoadOnchainGuard()}>
                    {busy === 'load-guard' ? '读取中…' : '从独立节点载入链上护栏'}
                  </button>
                ) : null}
                {v?.maxBuyPriceRaw ? <button type="button" className="button secondary" onClick={() => updateAdvGuard(guardDraftFromVaultState(v))}>载入服务端快照护栏</button> : null}
                <button type="button" className="button secondary" onClick={() => updateAdvGuard(DEFAULT_VAULT_GUARD_DRAFT)}>使用默认护栏</button>
              </div>
            </div>
            <div className="apyx-form-grid">
              <div className="apyx-field"><label htmlFor="apyx-ag-maxbuy">最高买价（USD）</label><input id="apyx-ag-maxbuy" type="text" value={advDraft.guard.maxBuyPrice} onChange={e => updateAdvGuard({ maxBuyPrice: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-minsell">最低卖价（USD）</label><input id="apyx-ag-minsell" type="text" value={advDraft.guard.minSellPrice} onChange={e => updateAdvGuard({ minSellPrice: e.target.value })} /></div>
              <div className="apyx-field"><label htmlFor="apyx-ag-maxdur">订单最长有效期（60–600s）</label><input id="apyx-ag-maxdur" type="text" value={advDraft.guard.maxOrderDuration} onChange={e => updateAdvGuard({ maxOrderDuration: e.target.value })} /></div>
              <div className="apyx-field">
                <label>卖单开关</label>
                <label className="apyx-check">
                  <input type="checkbox" checked={advDraft.guard.allowSellOrders} onChange={e => updateAdvGuard({ allowSellOrders: e.target.checked })} />
                  <span>允许金库挂退出卖单</span>
                </label>
              </div>
            </div>
          </div>
        ) : null}

        {advError || advBlocker ? (
          <Callout
            tone={advError ? 'error' : 'info'}
            action={advError && advSuggestOffline && canToggleOffline && !effectiveOffline
              ? {
                label: '切换至纯本机应急恢复模式',
                onClick: () => {
                  setOfflineEmergencyMode(true);
                  setAdvError(null);
                  setAdvSuggestOffline(false);
                },
              }
              : undefined}
          >
            {advError ?? advBlocker}
          </Callout>
        ) : null}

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
                  setNotice({ tone: ok ? 'info' : 'warning', text: ok ? `已下载 ${advSafe.filename}，拖入 Safe Transaction Builder 即可签署` : '下载被浏览器拦截，请改用复制 JSON 或 data' });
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
              <div className="apyx-btn-row">
                <span className="apyx-pill ok">chainId = 1</span>
                {advPreview?.unverifiedOffline ? <span className="apyx-pill warn">未独立链上核验</span> : null}
              </div>
            </div>
            {advPreview?.unverifiedOffline ? (
              <Callout tone="warning">
                ⚠️ 未完成本机独立链上核验：仅按本机固定身份离线编码，请在 Safe 签署前独立核对链上合约代码与地址。
              </Callout>
            ) : null}
            {advReply.warnings.map((warn, idx) => <Callout key={idx} tone="warning">{warn}</Callout>)}
            <dl className="apyx-kv-grid">
              <div><dt>目标合约 (to)</dt><dd className="apyx-mono">{advReply.to}</dd></div>
              <div><dt>附带 ETH (value)</dt><dd className="apyx-mono">{advReply.value}</dd></div>
            </dl>
            <p className="apyx-ref-foot"><strong>说明：</strong>{advReply.description}</p>
            <pre className="apyx-code-block">{advReply.data}</pre>
          </div>
        ) : null}
      </div>
    </details>
  </div>;
}
