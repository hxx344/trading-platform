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
  Copy,
  Download,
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
import { APYX_CONTRACTS, APYX_DECIMALS, COW_CONTRACTS, KYBER_DSLO_CONTRACTS } from '../../src/apyx/contracts.ts';
import { ApiError } from './api.ts';
import { sameApyxAddress } from './apyx-address.ts';
import { downloadJsonFile } from './apyx-browser-utils.ts';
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
  buildQuickApproveSpenderRequest,
  buildQuickDepositRequest,
  buildQuickWithdrawRequest,
  buildSafeTxBuilderJson,
  DEFAULT_VAULT_GUARD_DRAFT,
  DEFAULT_VAULT_V3_GUARD_DRAFT,
  formatOwnerCalldataPayloadJson,
  formatRawToken,
  guardDraftFromVaultState,
  isZeroEthAddress,
  recommendCowVaultGuardDraft,
  shortHex,
  VAULT_OWNER_ACTIONS,
  vaultReadyChecklist,
  type QuickWithdrawAsset,
  type VaultApproveTokenSymbol,
  type VaultGuardDraft,
  type VaultOwnerActionId,
  type VaultOwnerCalldataDraft,
  type VaultIntent,
} from './apyx-exec-form.ts';
import {
  CommonAdvOwnerActionFields,
  connectAndEnsureMainnet,
  fetchCalldataWithRecoveryFallback,
  OfflineEmergencyBanner,
  PendingTxBanner,
  resolveQuickWithdrawEthWei,
  SafeCalldataExportDrawer,
  useBrowserWalletSession,
  useCopyTag,
  usePendingTxTracker,
  validateColdWalletSender,
  VaultChecklistCard,
  VaultPausedBanner,
  VaultWalletConnectionBar,
  type ApyxNotice,
} from './apyx-vault-shared.tsx';
import {
  createReadOnlyJsonRpcProvider,
  formatBrowserWalletError,
  isValidReadOnlyRpcUrl,
  READONLY_MAINNET_RPC_PRESETS,
  sendBrowserTx,
  type Eip1193Provider,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

export interface ApyxVaultOwnerPanelProps {
  state: ApyxExecStateView;
  apyVaultRate?: number | null;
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

export function ApyxVaultOwnerPanel({
  state,
  apyVaultRate = null,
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

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<ApyxNotice | null>(null);
  const { copiedTag, handleCopyTag } = useCopyTag(onCopy);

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

  // 高频 3 张快捷操作卡状态
  const [quick, setQuick] = useState(() => ({
    approveSpender: 'cow' as 'cow' | 'kyber',
    approveToken: 'USDC' as VaultApproveTokenSymbol, approveAmount: String(state.config.maxTotalUsdc),
    depositAmount: String(state.config.maxTotalUsdc), withdrawAsset: 'USDC' as QuickWithdrawAsset,
    withdrawAll: true, withdrawAmount: '', withdrawTo: ownerAddr,
  }));
  const { approveSpender, approveToken, approveAmount, depositAmount, withdrawAsset, withdrawAll, withdrawAmount, withdrawTo } = quick;
  const quickDraftSeq = useRef(0);
  const [exportedPreview, setExportedPreview] = useState<VaultPreview | null>(null);
  const updateQuick = (patch: Partial<typeof quick>) => {
    quickDraftSeq.current++;
    setExportedPreview(null);
    setQuick(prev => ({ ...prev, ...patch }));
  };

  // 折叠的高级 16 项原始 Calldata 工具状态
  const [advDraft, setAdvDraft] = useState<VaultOwnerCalldataDraft>(() => ({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    newOperator: '',
    newOwner: '',
    spender: KYBER_DSLO_CONTRACTS.protocol,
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

  // P1-4：纯 Safe 无浏览器插件时的本机独立只读主网 RPC 核验状态（仅限 CSP 精确白名单 4 个预设源站）
  const [readOnlyRpcUrl, setReadOnlyRpcUrl] = useState(READONLY_MAINNET_RPC_PRESETS[0]?.url ?? '');
  const [readOnlyCheck, setReadOnlyCheck] = useState<ReadOnlyVaultVerification | null>(null);
  const [readOnlyError, setReadOnlyError] = useState<string | null>(null);
  const [indepPendingOwner, setIndepPendingOwner] = useState<string | null>(null);
  // FE P1-1：由独立节点 verifyWalletVault 实读出的链上金库版本（2 或 3），不依赖可能被离线/篡改抹掉的后端快照
  const [indepVaultVersion, setIndepVaultVersion] = useState<2 | 3 | null>(null);
  // 全工作台审计 P1-4：独立只读 RPC 核验与链上护栏读取的单调代次守卫，任何 URL/钱包/绑定/离线/广播变更均立即作废在途读取
  const onchainReadEpochRef = useRef(0);
  const invalidateOnchainReads = () => {
    onchainReadEpochRef.current += 1;
  };

  useEffect(() => {
    invalidateOnchainReads();
    quickDraftSeq.current += 1;
    advDraftSeqRef.current += 1;
    setExportedPreview(null);
    setAdvPreview(null);
    setAdvError(null);
    setAdvSuggestOffline(false);
    setIndepPendingOwner(null);
    setIndepVaultVersion(null);
  }, [effectiveOffline]);

  const walletSession = useBrowserWalletSession({
    busyRef,
    setBusySync,
    setNotice,
    onProviderChanged: w => {
      invalidateOnchainReads();
      setIndepPendingOwner(null);
      setIndepVaultVersion(null);
      if (w) setReadOnlyCheck(null);
    },
    onAccountOrChainChanged: () => {
      invalidateOnchainReads();
      quickDraftSeq.current++;
      advDraftSeqRef.current++;
      setExportedPreview(null);
      setAdvPreview(null);
      setIndepPendingOwner(null);
      setIndepVaultVersion(null);
    },
    connectErrorFallback: '连接浏览器钱包失败',
    switchSuccessText: '已切换到以太坊主网',
  });
  const { activeWallet, walletConn, setWalletConn } = walletSession;
  const activeWalletRef = useRef(activeWallet);
  activeWalletRef.current = activeWallet;

  const txTracker = usePendingTxTracker({
    storageVaultAddr: vaultAddr,
    getLiveVaultAddr: () => bindingRef.current?.vaultAddress ?? '',
    activeWallet,
    walletConn,
    busyRef,
    setBusySync,
    setNotice,
    stillPendingMessage: '交易还在等待链上确认，稍后再查',
    checkErrorFallback: '查询主网回执失败，请稍后重试',
    waitTimeoutFallback: '等待链上确认超时，请稍后刷新查看结果',
    onSettled: async (receipt, labelSnap) => {
      invalidateOnchainReads();
      setIndepPendingOwner(null);
      setIndepVaultVersion(null);
      setReadOnlyCheck(null);
      if (receipt.status === 'confirmed') {
        noteConfirmedBlock(receipt.blockNumber);
      }
      setNotice({
        tone: receipt.status === 'confirmed' ? 'info' : 'error',
        text: receipt.status === 'confirmed'
          ? `「${labelSnap}」已确认（区块 #${receipt.blockNumber ?? '—'}）`
          : `「${labelSnap}」链上执行失败（reverted），请检查余额或到 Etherscan 查看`,
      });
      await onRefresh();
    },
  });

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
  const effectiveVaultVersion: 2 | 3 | null = indepVaultVersion ?? v?.vaultVersion ?? binding?.vaultVersion ?? null;
  const isV3Vault = effectiveVaultVersion === 3;
  const isKnownV2Vault = effectiveVaultVersion === 2;
  const allowance = (token: VaultApproveTokenSymbol, spender: 'cow' | 'kyber' = 'cow') => {
    if (!oc) return null;
    if (spender === 'kyber') {
      return (token === 'USDC' ? oc.kyberUsdcAllowanceRaw : token === 'apyUSD' ? oc.kyberApyAllowanceRaw : oc.kyberApxAllowanceRaw) ?? '0';
    }
    return (token === 'USDC' ? oc.usdcAllowanceRaw : token === 'apyUSD' ? oc.apyAllowanceRaw : oc.apxAllowanceRaw) ?? null;
  };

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
    updateAdvDraft(prev => {
      const nextIsV3 = patch.vaultVersion === 3 || prev.guard.vaultVersion === 3 || isV3Vault;
      const merged: VaultGuardDraft = {
        ...(nextIsV3 ? DEFAULT_VAULT_V3_GUARD_DRAFT : DEFAULT_VAULT_GUARD_DRAFT),
        ...prev.guard,
        ...patch,
      };
      if (!nextIsV3) {
        delete merged.vaultVersion;
        delete merged.secondaryMaxBuyPrice;
        delete merged.secondaryMinSellPrice;
        delete merged.allowSecondarySellOrders;
        delete merged.maxProtocolFeeUnits;
      } else {
        merged.vaultVersion = 3;
      }
      return { ...prev, guard: merged };
    });
  };
  const replaceAdvGuard = (nextGuard: VaultGuardDraft) => {
    setGuardSelected(true);
    updateAdvDraft(prev => ({ ...prev, guard: { ...nextGuard } }));
  };

  // FE P1-2：金库版本从未知变为 v3 或 v2 且用户尚未编辑护栏时，自动同步默认护栏草稿版本
  useEffect(() => {
    if (guardSelected) return;
    if (isV3Vault && advDraft.guard.vaultVersion !== 3) {
      setAdvDraft(prev => ({ ...prev, guard: { ...DEFAULT_VAULT_V3_GUARD_DRAFT } }));
    } else if (isKnownV2Vault && advDraft.guard.vaultVersion === 3) {
      setAdvDraft(prev => ({ ...prev, guard: { ...DEFAULT_VAULT_GUARD_DRAFT } }));
    }
  }, [guardSelected, isV3Vault, isKnownV2Vault, advDraft.guard.vaultVersion]);

  useEffect(() => {
    invalidateOnchainReads();
    minConfirmedBlockRef.current = 0;
    setReadOnlyCheck(null);
    setReadOnlyError(null);
    setIndepPendingOwner(null);
    setIndepVaultVersion(null);
  }, [vaultAddr, binding?.owner, binding?.operator, binding?.expectedCodeHash, binding?.domainName, binding?.domainVersion, effectiveOffline]);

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
    const epoch = ++onchainReadEpochRef.current;
    const offlineAtStart = offlineRecoveryRef.current;
    const walletAtStart = activeWalletRef.current;
    const isCurrent = () =>
      dialog.isAlive()
      && onchainReadEpochRef.current === epoch
      && sameVaultBinding(bindingRef.current, pin)
      && offlineRecoveryRef.current === offlineAtStart
      && activeWalletRef.current === walletAtStart;
    setBusySync('ro-rpc');
    setReadOnlyError(null);
    setNotice(null);
    if (readOnlyCheck && readOnlyCheck.url !== rawUrl) {
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
      setIndepVaultVersion(null);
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
      if (!isCurrent()) return;
      const host = new URL(rawUrl).host;
      setReadOnlyRpcUrl(rawUrl);
      setIndepPendingOwner(verified.onchainPendingOwner);
      setIndepVaultVersion(verified.vaultVersion);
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
      if (!isCurrent()) return;
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
      setIndepVaultVersion(null);
      const msg = formatBrowserWalletError(error, '独立只读 RPC 链上核验失败');
      setReadOnlyError(msg);
      setNotice({ tone: 'error', text: msg });
    } finally {
      if (busyRef.current === 'ro-rpc') {
        if (dialog.isAlive()) setBusySync(null);
        else busyRef.current = null;
      }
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
    const epoch = ++onchainReadEpochRef.current;
    const offlineAtStart = offlineRecoveryRef.current;
    const walletAtStart = activeWalletRef.current;
    const guardDraftSeqAtStart = advDraftSeqRef.current;
    const isCurrent = () =>
      dialog.isAlive()
      && onchainReadEpochRef.current === epoch
      && sameVaultBinding(bindingRef.current, pin)
      && providerRef.current === readProvider
      && offlineRecoveryRef.current === offlineAtStart
      && activeWalletRef.current === walletAtStart;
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
      if (!isCurrent()) return;
      setIndepPendingOwner(verified.onchainPendingOwner);
      setIndepVaultVersion(verified.vaultVersion);
      if (advDraftSeqRef.current === guardDraftSeqAtStart) {
        replaceAdvGuard(guardDraftFromVaultState(verified.onchainGuard));
      }
      const pendingConflict = offlineRecoveryRef.current
        ? null
        : vaultPendingOwnerConflictReason(stateRef.current.wallet, verified.onchainPendingOwner);
      setNotice(pendingConflict
        ? { tone: 'warning', text: `已从独立节点载入链上护栏，但发现${pendingConflict}`, suggestOffline: true }
        : { tone: 'info', text: '已直接从独立链上节点载入当前 Vault 护栏参数，请逐项核对后再签发' });
    } catch (error) {
      if (!isCurrent()) return;
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '从独立节点读取链上护栏失败') });
    } finally {
      if (busyRef.current === 'load-guard') {
        if (dialog.isAlive()) setBusySync(null);
        else busyRef.current = null;
      }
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
      let { call, localEmergencyBypass } = await fetchCalldataWithRecoveryFallback({
        endpoint: `${APYX_EXEC_BASE}/vault/owner-calldata`,
        body,
        local,
        isRecovery,
        bypassBackend: isRecovery && offlineRecoveryRef.current,
        verify: verifyVaultIntent,
        isRecoveryOutage: err => {
          const isTimeoutErr = typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'TimeoutError';
          return isRecovery && (err instanceof TypeError || isTimeoutErr || (err instanceof ApiError && err.status >= 500));
        },
        onBackendError: markSuggestOffline,
        onVerifyError: err => (err instanceof VaultIntentMismatchError ? markSuggestOffline(err) : err),
      });
      let verifiedPendingOwner: string | null = null;
      let verifiedVersion: 2 | 3 | null = null;
      if (previewOnly && readProvider) {
        const verified = await verifyWalletVault(
          readProvider,
          pin,
          body,
          null,
          vaultVerifyOpts(),
        );
        verifiedPendingOwner = verified.onchainPendingOwner;
        verifiedVersion = verified.vaultVersion;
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
      if (verifiedVersion !== null && dialog.isAlive()) {
        setIndepVaultVersion(verifiedVersion);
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
      const conn = await connectAndEnsureMainnet(activeWallet.provider, setWalletConn);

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
        setIndepVaultVersion(verifiedAccept.vaultVersion);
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

      // 应急/异常/冲突态严禁把不可信后端 operatorAddress 纳入 rejectList，仅采信本机 pin.operator 与独立节点核实的 onchainOperator
      const preRejectList = buildVaultRejectAddresses({
        wallet: stateRef.current.wallet,
        pin: activePin,
        liveError: liveErrorRef.current,
        offlineEmergency: offlineRecoveryRef.current || Boolean(pendingConflictLine),
        onchainOperator: preVerifiedOperator,
        extraReject: opts.rejectAddresses,
      });
      validateColdWalletSender({
        connectedAddress: conn.address,
        requiredFrom,
        requirePendingOwner: opts.requirePendingOwner,
        rejectCandidates: preRejectList,
        notPendingOwnerMsg: `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是独立节点核实的待接收新 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包插件内切换账号`,
        notOwnerMsg: `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是金库 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包插件内切换至冷钱包账号`,
        hotWalletRejectMsg: '冷热分权拦截：当前浏览器钱包地址与 Operator 热钱包相同，请切换至冷钱包或独立钱包',
      });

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
        setIndepVaultVersion(verifiedPost.vaultVersion);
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
      await txTracker.trackAndWaitSentTx({
        provider: activeWallet.provider,
        sent,
        title: opts.title,
        vaultAddress: bindingRef.current?.vaultAddress ?? undefined,
        sentNoticeText: `已发送「${opts.title}」（${shortHex(sent.txHash, 10, 6)}），等待链上确认…`,
        onBroadcast: () => {
          invalidateOnchainReads();
          setIndepPendingOwner(null);
          setIndepVaultVersion(null);
          setReadOnlyCheck(null);
        },
      });
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, `${opts.title}失败`);
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
    } finally {
      setBusySync(null);
    }
  };

  const handleQuickApprove = (mode: 'wallet' | 'safe') => {
    const useKyber = isV3Vault && approveSpender === 'kyber';
    const req = useKyber
      ? buildQuickApproveSpenderRequest(vaultAddr, KYBER_DSLO_CONTRACTS.protocol, approveToken, approveAmount, allowance(approveToken, 'kyber'))
      : buildQuickApproveRequest(vaultAddr, approveToken, approveAmount, allowance(approveToken, 'cow'));
    if (!req.ok) {
      setNotice({ tone: 'error', text: req.error });
      return;
    }
    const targetName = useKyber ? 'KyberSwap DSLO' : 'CoW Relayer';
    void executeOwnerAction(`approve-${mode}`, req.body, mode, {
      title: `授权 ${approveAmount.trim()} ${approveToken} 给 ${targetName}`,
    });
  };

  const handleQuickRevokeAll = (mode: 'wallet' | 'safe', forceAction?: 'revokeAllSpenderApprovals' | 'revokeRelayerApprovals') => {
    const action = forceAction ?? (isV3Vault ? 'revokeAllSpenderApprovals' : 'revokeRelayerApprovals');
    void executeOwnerAction(`revoke-${mode}-${action}`, { action, vaultAddress: vaultAddr }, mode, {
      title: action === 'revokeAllSpenderApprovals' ? '一键撤销 CoW + Kyber 全部授权' : '一键撤销全部 CoW Relayer 授权',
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
    const ethRes = await resolveQuickWithdrawEthWei({
      isEthAll: withdrawAsset === 'ETH' && withdrawAll,
      provider: effectiveReadProvider,
      vaultAddr,
      busyKey: 'withdraw-eth-read',
      setBusySync,
      busyRef,
      isAlive: dialog.isAlive,
      setNotice,
    });
    if (!ethRes.ok) return;
    const req = buildQuickWithdrawRequest({
      vaultAddress: vaultAddr,
      asset: withdrawAsset,
      withdrawAll,
      amount: withdrawAmount,
      to: withdrawTo,
      vaultEthWei: ethRes.ethWei,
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
  const quickApprove = (isV3Vault && approveSpender === 'kyber')
    ? buildQuickApproveSpenderRequest(vaultAddr, KYBER_DSLO_CONTRACTS.protocol, approveToken, approveAmount, allowance(approveToken, 'kyber'))
    : buildQuickApproveRequest(vaultAddr, approveToken, approveAmount, allowance(approveToken, 'cow'));
  const approveBlocked = !quickApprove.ok || Boolean(blockerFor(quickApprove.body));
  const advSpenderKey: 'cow' | 'kyber' = advDraft.action === 'approveSpender'
    && (advDraft.spender ?? '').toLowerCase() === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()
    ? 'kyber'
    : 'cow';
  const advRequest = buildOwnerCalldataRequest(advDraft, allowance(advDraft.token, advSpenderKey));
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
  const vaultApyText = oc ? formatRawToken(oc.apyBalanceRaw ?? '0', APYX_DECIMALS.apyUsd, 2) : '—';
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
      <VaultChecklistCard
        title="启动前检查"
        badge="完成后可启动实盘"
        steps={checklist.steps}
        doneLabel="已完成"
        iconSize={15}
        detailTag="p"
        icon={<ShieldCheck size={15} aria-hidden="true" />}
      />
    )}

    {/* 2. 链上锁定态醒目一键解锁条 */}
    {v?.paused === true ? (
      <VaultPausedBanner
        cardClassName="apyx-card apyx-danger-zone"
        icon={<ShieldAlert size={15} className="apyx-num-err" aria-hidden="true" />}
        pillText="CoW 签名全部失效"
        description={unpauseError ?? '确认风险解除后，用冷钱包 Owner 调用 unpause() 恢复交易。'}
        walletDisabled={busy !== null || !canSignOwnerTx || !!unpauseError}
        walletTitle={unpauseError ?? ownerBtnTip}
        walletLabel="用钱包解除锁定 (unpause)"
        walletIcon={busy === 'unpause-wallet' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Unlock size={14} aria-hidden="true" />}
        onWalletUnpause={() => handleQuickUnpause('wallet')}
        safeDisabled={busy !== null || !!unpauseError}
        onSafeUnpause={() => handleQuickUnpause('safe')}
      />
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
      <VaultWalletConnectionBar
        variant="cow"
        ariaLabel="浏览器钱包连接状态"
        session={walletSession}
        ownerAddr={ownerAddr}
        ownerMatches={ownerMatchesConnected}
        busy={busy}
        readOnly={{
          statusTone: readOnlyCheck ? 'ok' : 'warn',
          statusText: readOnlyCheck ? `独立只读 RPC 已核验（${readOnlyCheck.host}）` : '未完成本机独立链上核验 · 正向入金/授权/复制地址已锁定',
          actions: readOnlyCheck ? <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => { invalidateOnchainReads(); setReadOnlyCheck(null); setIndepPendingOwner(null); setIndepVaultVersion(null); setExportedPreview(null); setAdvPreview(null); }}>清除只读核验</button> : null,
          footnote: <>纯 Safe 无浏览器钱包插件时，使用白名单内的 4 个独立主网只读 RPC 完成 <code>eth_getCode</code> + <code>getState()</code> 复核；如需自定义节点，请连接浏览器钱包插件。未核验前仅开放暂停/撤权/提资离线编码。</>,
          rpcUrl: readOnlyRpcUrl,
          setRpcUrl: nextUrl => {
            invalidateOnchainReads();
            setReadOnlyRpcUrl(nextUrl);
            if (readOnlyCheck && readOnlyCheck.url !== nextUrl) {
              setReadOnlyCheck(null);
              setIndepPendingOwner(null);
              setIndepVaultVersion(null);
              setExportedPreview(null);
              setAdvPreview(null);
            }
          },
          onVerify: url => void handleVerifyReadOnlyRpc(url),
          verifyContent: <>{busy === 'ro-rpc' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}独立链上核验</>,
          error: readOnlyError,
        }}
      />

      {/* P2-7 / P1-18：后端宕机、异常或回报状态与本机绑定/独立节点冲突时提供纯本机应急恢复模式与快捷暂停通道 */}
      {(effectiveOffline || liveError || Boolean(binding && effectiveBackendConflict)) ? (
        <OfflineEmergencyBanner
          effectiveOffline={effectiveOffline}
          canToggleOffline={canToggleOffline}
          toggleDisabled={busy !== null}
          onToggleOffline={() => setOfflineEmergencyMode(!effectiveOffline)}
          offlineText={`当前处于纯本机应急恢复模式：已忽略不可信后端字段${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}，按本机固定 6 元组直接编码暂停/撤权/提资/移交等恢复交易，严禁正向入金与授权。`}
          degradedText={`检测到后端异常或状态与本机绑定/独立节点冲突${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}：可立即切换至纯本机应急恢复模式，绕过后端执行暂停/撤权/提资/接管。`}
          pauseWalletDisabled={busy !== null || !canSignOwnerTx}
          pauseWalletTitle={ownerBtnTip}
          onPauseWallet={() => handleQuickPause('wallet')}
          pauseSafeDisabled={busy !== null || !!recoveryError}
          onPauseSafe={() => handleQuickPause('safe')}
        />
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

      <PendingTxBanner
        tracker={txTracker}
        variant="cow"
        showCheckButton={txTracker.pendingTx?.status === 'pending' && Boolean(activeWallet)}
        checkDisabled={busy !== null}
        checkLabel={busy === 'check-receipt' ? '查询中…' : '查询结果'}
      />

      {/* 三张高频人话快捷卡 */}
      <div className="apyx-quick-grid">
        {/* 卡片 A：授权 CoW / Kyber DSLO */}
        <div className="apyx-subcard" aria-label="快捷授权交易协议额度">
          <div className="apyx-subcard-head">
            <h3><ShieldCheck size={14} aria-hidden="true" /> 1. 授权交易额度</h3>
            <div className="apyx-tabs" role="tablist" aria-label="授权币种">
              {(['USDC', 'apxUSD', ...(isV3Vault ? ['apyUSD'] as const : [])] as const).map(tok => (
                <button
                  key={tok}
                  type="button"
                  role="tab"
                  aria-selected={approveToken === tok}
                  className={`apyx-seg-btn${approveToken === tok ? ' active' : ''}`}
                  onClick={() => updateQuick({ approveToken: tok })}
                >
                  {tok}
                </button>
              ))}
            </div>
          </div>
          {isV3Vault ? (
            <div className="apyx-preset-row">
              <button
                type="button"
                className={`apyx-seg-btn${approveSpender === 'cow' ? ' active' : ''}`}
                onClick={() => updateQuick({ approveSpender: 'cow' })}
              >
                CoW Relayer
              </button>
              <button
                type="button"
                className={`apyx-seg-btn${approveSpender === 'kyber' ? ' active' : ''}`}
                onClick={() => updateQuick({ approveSpender: 'kyber' })}
              >
                KyberSwap DSLO
              </button>
            </div>
          ) : null}
          <p className="apyx-ref-foot">
            已授权给 {isV3Vault && approveSpender === 'kyber' ? 'Kyber DSLO' : 'CoW'}：
            <strong>
              {oc ? `${formatRawToken(allowance(approveToken, isV3Vault ? approveSpender : 'cow'), approveToken === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, approveToken === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd)} ${approveToken}` : '—'}
            </strong>（不要无限授权）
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
                  onClick={() => updateQuick({
                    approveAmount: approveToken === 'USDC'
                      ? formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, APYX_DECIMALS.usdc)
                      : approveToken === 'apyUSD'
                        ? formatRawToken(oc.apyBalanceRaw ?? '0', APYX_DECIMALS.apyUsd, APYX_DECIMALS.apyUsd)
                        : formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, APYX_DECIMALS.apxUsd),
                  })}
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
          {effectiveVaultVersion === null ? (
            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickRevokeAll('wallet', 'revokeAllSpenderApprovals')}>
                撤销全部授权 (v3 CoW+Kyber)
              </button>
              <button type="button" className="apyx-seg-btn" disabled={busy !== null || !!recoveryError} onClick={() => handleQuickRevokeAll('safe', 'revokeAllSpenderApprovals')}>
                导出 v3 撤销 Safe JSON
              </button>
              <button type="button" className="apyx-seg-btn" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickRevokeAll('wallet', 'revokeRelayerApprovals')}>
                仅撤 CoW (v2)
              </button>
              <button type="button" className="apyx-seg-btn" disabled={busy !== null || !!recoveryError} onClick={() => handleQuickRevokeAll('safe', 'revokeRelayerApprovals')}>
                导出 v2 撤销 Safe JSON
              </button>
            </div>
          ) : (
            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={busy !== null || !canSignOwnerTx} title={ownerBtnTip} onClick={() => handleQuickRevokeAll('wallet')}>
                {isV3Vault ? '撤销全部授权 (CoW+Kyber)' : '撤销全部授权'}
              </button>
              <button type="button" className="apyx-seg-btn" disabled={busy !== null || !!recoveryError} onClick={() => handleQuickRevokeAll('safe')}>
                导出撤销 Safe JSON
              </button>
            </div>
          )}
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
              {(['USDC', 'apxUSD', 'apyUSD', 'ETH'] as const).map(asset => (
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
            可提取：<strong>{withdrawAsset === 'USDC' ? `${vaultUsdcText} USDC` : withdrawAsset === 'apxUSD' ? `${vaultApxText} apxUSD` : withdrawAsset === 'apyUSD' ? `${vaultApyText} apyUSD` : `${vaultEthText} ETH`}</strong>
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
        <SafeCalldataExportDrawer
          ariaLabel="Safe / 离线交易载荷"
          title={exportedCall.description}
          headerRight={
            <div className="apyx-btn-row">
              <span className="apyx-pill ok">chainId = 1</span>
              {exportedPreview?.unverifiedOffline ? <span className="apyx-pill warn">未独立链上核验</span> : null}
              <button type="button" className="apyx-seg-btn" onClick={() => setExportedPreview(null)}>关闭</button>
            </div>
          }
          unverifiedOfflineWarning={exportedPreview?.unverifiedOffline
            ? '⚠️ 未完成本机独立链上核验：当前既无浏览器钱包插件也未通过独立只读 RPC 复核，此载荷仅按本机固定身份离线编码，请在 Safe 签署前独立核对目标合约代码与地址。'
            : null}
          kvItems={[
            { label: '目标合约 (to)', value: exportedCall.to ?? '' },
            { label: '方法 / 附带 ETH', value: `${exportedCall.method} · value = ${exportedCall.value}` },
          ]}
          actionsRow={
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
          }
          codeText={exportedCall.data}
        />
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
              {VAULT_OWNER_ACTIONS
                .filter(item => !isKnownV2Vault || (item.id !== 'approveSpender' && item.id !== 'revokeAllSpenderApprovals' && item.id !== 'advanceProtocolNonce'))
                .map(item => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
            </select>
          </div>

          <div className="apyx-field">
            <label htmlFor="apyx-adv-vault">金库地址</label>
            <input id="apyx-adv-vault" type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value })} />
          </div>

          {(advDraft.action === 'approveRelayer' || advDraft.action === 'approveSpender') ? <>
            {advDraft.action === 'approveSpender' ? (
              <div className="apyx-field">
                <label htmlFor="apyx-adv-spender">被授权协议 (spender)</label>
                <select id="apyx-adv-spender" value={advDraft.spender ?? KYBER_DSLO_CONTRACTS.protocol} onChange={e => updateAdvDraft({ spender: e.target.value })}>
                  <option value={KYBER_DSLO_CONTRACTS.protocol}>KyberSwap DSLO ({shortHex(KYBER_DSLO_CONTRACTS.protocol, 8, 4)})</option>
                  <option value={COW_CONTRACTS.vaultRelayer}>GPv2VaultRelayer ({shortHex(COW_CONTRACTS.vaultRelayer, 8, 4)})</option>
                </select>
              </div>
            ) : null}
            <div className="apyx-field">
              <label htmlFor="apyx-adv-tok">授权代币</label>
              <select id="apyx-adv-tok" value={advDraft.token} onChange={e => updateAdvDraft({ token: e.target.value as VaultApproveTokenSymbol })}>
                <option value="USDC">USDC</option>
                <option value="apxUSD">apxUSD</option>
                {!isKnownV2Vault ? <option value="apyUSD">apyUSD</option> : null}
              </select>
            </div>
            <div className="apyx-field"><label htmlFor="apyx-adv-amt">授权数量（当前额度 {formatRawToken(allowance(advDraft.token, advSpenderKey), advDraft.token === 'USDC' ? 6 : 18, 18)} {advDraft.token}）</label><input id="apyx-adv-amt" type="text" value={advDraft.approveAmount} onChange={e => updateAdvDraft({ approveAmount: e.target.value })} /></div>
          </> : null}

          <CommonAdvOwnerActionFields
            variant="cow"
            action={advDraft.action}
            newOperator={advDraft.newOperator}
            newOwner={advDraft.newOwner}
            tokenAddress={advDraft.tokenAddress}
            to={advDraft.to}
            amountRaw={advDraft.amountRaw}
            amountWei={advDraft.amountWei}
            onChange={patch => updateAdvDraft(patch)}
          />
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
                {v?.maxBuyPriceRaw ? <button type="button" className="button secondary" onClick={() => replaceAdvGuard(guardDraftFromVaultState(v))}>载入服务端快照护栏</button> : null}
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => replaceAdvGuard(recommendCowVaultGuardDraft({
                    vaultVersion: isV3Vault ? 3 : 2,
                    anchorCr: state.anchor.anchorCr,
                    apyVaultRate,
                    hasSecondaryBase: isV3Vault && v?.vaultVersion === 3 && v.secondaryBaseMatches !== undefined
                      ? v.secondaryBaseMatches
                      : undefined,
                    base: advDraft.guard,
                  }))}
                >
                  按当前 CR/净值推荐护栏
                </button>
                <button type="button" className="button secondary" onClick={() => replaceAdvGuard(isV3Vault ? DEFAULT_VAULT_V3_GUARD_DRAFT : DEFAULT_VAULT_GUARD_DRAFT)}>
                  {isV3Vault ? '使用 v3 默认护栏' : '使用默认护栏'}
                </button>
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
              {(isV3Vault || advDraft.guard.vaultVersion === 3) ? <>
                <div className="apyx-field"><label htmlFor="apyx-ag-secbuy">apyUSD 最高买价（USD，禁用须买卖均填 0）</label><input id="apyx-ag-secbuy" type="text" value={advDraft.guard.secondaryMaxBuyPrice ?? DEFAULT_VAULT_V3_GUARD_DRAFT.secondaryMaxBuyPrice} onChange={e => updateAdvGuard({ vaultVersion: 3, secondaryMaxBuyPrice: e.target.value })} /></div>
                <div className="apyx-field"><label htmlFor="apyx-ag-secsell">apyUSD 最低卖价（USD，禁用须买卖均填 0）</label><input id="apyx-ag-secsell" type="text" value={advDraft.guard.secondaryMinSellPrice ?? DEFAULT_VAULT_V3_GUARD_DRAFT.secondaryMinSellPrice} onChange={e => updateAdvGuard({ vaultVersion: 3, secondaryMinSellPrice: e.target.value })} /></div>
                <div className="apyx-field"><label htmlFor="apyx-ag-fee">Kyber 最高协议费（units/100k，100=0.10%）</label><input id="apyx-ag-fee" type="text" value={advDraft.guard.maxProtocolFeeUnits ?? '100'} onChange={e => updateAdvGuard({ vaultVersion: 3, maxProtocolFeeUnits: e.target.value })} /></div>
                <div className="apyx-field">
                  <label>apyUSD 卖单开关</label>
                  <label className="apyx-check">
                    <input type="checkbox" checked={Boolean(advDraft.guard.allowSecondarySellOrders)} onChange={e => updateAdvGuard({ vaultVersion: 3, allowSecondarySellOrders: e.target.checked })} />
                    <span>允许金库挂 apyUSD 退出卖单</span>
                  </label>
                </div>
              </> : null}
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
          <SafeCalldataExportDrawer
            ariaLabel="生成的高级交易载荷"
            title={advReply.method}
            headerRight={
              <div className="apyx-btn-row">
                <span className="apyx-pill ok">chainId = 1</span>
                {advPreview?.unverifiedOffline ? <span className="apyx-pill warn">未独立链上核验</span> : null}
              </div>
            }
            unverifiedOfflineWarning={advPreview?.unverifiedOffline
              ? '⚠️ 未完成本机独立链上核验：仅按本机固定身份离线编码，请在 Safe 签署前独立核对链上合约代码与地址。'
              : null}
            warnings={advReply.warnings}
            kvItems={[
              { label: '目标合约 (to)', value: advReply.to ?? '' },
              { label: '附带 ETH (value)', value: advReply.value },
            ]}
            descriptionText={advReply.description}
            codeText={advReply.data}
          />
        ) : null}
      </div>
    </details>
  </div>;
}
