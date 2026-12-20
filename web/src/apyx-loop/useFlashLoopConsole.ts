// Apyx 循环贷冷钱包 Owner 操作台状态、独立只读 RPC 核验、防盲签与交易编排 Hook。
import { useEffect, useRef, useState } from 'react';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../../src/apyx/contracts.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { ApiError, api } from '../api.ts';
import { parseDecimalToScaledString } from '../apyx-exec-form.ts';
import { buildFlashLoopRejectAddresses, flBackendConflictReason, flBindingMatchesWallet, flPendingOwnerConflictReason, flVaultIntentBlocker, hasPinnedPoolSwapAdapter, isFlashLoopRecoveryIntent, sameFlAddress } from '../apyx-flash-loop-binding.ts';
import type { FlashLoopVaultBinding } from '../apyx-flash-loop-binding.ts';
import { APYX_FLASH_LOOP_BASE, CURVE_ROUTER_NG_ADDRESS, DEFAULT_FLASH_LOOP_GUARD_DRAFT, FLASH_LOOP_CONTRACTS, MORPHO_APY_USDC_LLTV_18, buildFlAddEquityBudgetRequest, buildFlOwnerDeLoopRequest, buildFlOwnerWithdrawCollateralRequest, buildFlQuickDepositApxRequest, buildFlQuickDepositRequest, buildFlQuickWithdrawRequest, buildFlSetRemainingEquityBudgetRequest, buildFlSetRouterRequest, buildFlashLoopOwnerCalldataRequest, buildFlashLoopRpcPatch, buildFlashLoopSafeTxBuilderJson, createIndependentSnapshotController, evaluateOwnerDeLoopOracleFloor, findFlashLoopMarketById, flashLoopReadyChecklist, formatRawToken, getFlashLoopMarket, guardDraftFromFlashLoopSerialized, isNonZeroEthAddress, isValidBytes32Hex, isValidExpectedCodeHashInput, isZeroEthAddress, morphoOraclePriceToNumber, parseFlashLoopProfileJson, rawToBigInt, rawToString, resolveKnownEscapeRouterLabel, resolveOwnerDeLoopLowFloorAck, shortHex } from '../apyx-flash-loop-form.ts';
import type { FlashLoopOwnerCalldataDraft, FlashLoopQuickWithdrawAsset, FlashLoopQuoteSnapshot, FlashLoopStateView, FlashLoopVaultIntent, IndependentSnapshotController, IndependentSnapshotState } from '../apyx-flash-loop-form.ts';
import type { IndependentFlashLoopSnapshot } from '../apyx-flash-loop-intent.ts';
import { connectAndEnsureMainnet, fetchCalldataWithRecoveryFallback, resolveQuickWithdrawEthWei, useBrowserWalletSession, useCopyTag, usePendingTxTracker, validateColdWalletSender } from '../apyx-vault-shared.tsx';
import type { ApyxNotice } from '../apyx-vault-shared.tsx';
import { READONLY_MAINNET_RPC_PRESETS, createReadOnlyJsonRpcProvider, formatBrowserWalletError, isValidReadOnlyRpcUrl, sendBrowserTx } from '../eth-browser-wallet.ts';
import type { Eip1193Provider } from '../eth-browser-wallet.ts';
import { FL_BROWSER_TX_NS, computeDeLoopOracleFloor, formatDeLoopSimulationLines, formatSignedLoanDelta, hasFlSuggestOfflineHint, markFlSuggestOffline } from './shared.tsx';
import type { FlashLoopPreview, ReadOnlyFlVerification } from './shared.tsx';

export interface FlashLoopOwnerConsoleProps {
  state: FlashLoopStateView;
  binding: FlashLoopVaultBinding | null;
  liveError: string | null;
  offlineEmergency?: boolean;
  onOfflineEmergencyChange?: (next: boolean) => void;
  rawBackendConflict?: string | null;
  latestQuote: FlashLoopQuoteSnapshot | null;
  onRememberBinding: (pin: FlashLoopVaultBinding, options?: { offlineEmergency?: boolean }) => void;
  onClearBinding: () => void;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}

export function useFlashLoopConsole({
  state,
  binding,
  liveError,
  offlineEmergency = false,
  onOfflineEmergencyChange,
  rawBackendConflict = null,
  latestQuote,
  onRememberBinding,
  onClearBinding,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: FlashLoopOwnerConsoleProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;
  const bindingRef = useRef(binding);
  bindingRef.current = binding;
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;
  const effectiveOffline = Boolean(offlineEmergency);
  const offlineRecoveryRef = useRef(false);
  offlineRecoveryRef.current = effectiveOffline;
  const canToggleOffline = Boolean(binding && onOfflineEmergencyChange);

  const w = state.wallet;
  const oc = w.onchain;
  const vs = oc?.vaultState ?? null;
  const ps = oc?.positionState ?? null;
  const vaultAddr = binding?.vaultAddress ?? '';
  const serverVaultAddr = w.vaultAddress ?? binding?.vaultAddress ?? '';
  const ownerAddr = binding?.owner ?? '';
  const hasPinnedBinding = Boolean(binding);
  const displayVaultAddr = binding?.vaultAddress ?? w.vaultAddress ?? '';
  const vaultAddrMismatch = Boolean(binding && w.vaultAddress && !sameFlAddress(binding.vaultAddress, w.vaultAddress));
  const serverOwnerAddr = vs?.owner ?? w.expectedOwner ?? '';
  const displayOwnerAddr = binding?.owner ?? serverOwnerAddr;
  const ownerAddrMismatch = Boolean(binding && serverOwnerAddr && !sameFlAddress(binding.owner, serverOwnerAddr));
  const pinnedOperatorAddr = binding?.operator && !isZeroEthAddress(binding.operator) ? binding.operator : '';
  const displayOperatorAddr = pinnedOperatorAddr || w.operatorAddress || '';
  const operatorAddrMismatch = Boolean(pinnedOperatorAddr && w.operatorAddress && !sameFlAddress(pinnedOperatorAddr, w.operatorAddress));
  const displayCodeHash = binding?.expectedCodeHash ?? w.expectedCodeHash ?? '';
  const codeHashMismatchWithPin = Boolean(binding && w.expectedCodeHash && binding.expectedCodeHash.toLowerCase() !== w.expectedCodeHash.toLowerCase());
  const anyPinnedFieldMismatch = vaultAddrMismatch || ownerAddrMismatch || operatorAddrMismatch || codeHashMismatchWithPin;
  const pendingOwnerAddr = vs?.pendingOwner && !isZeroEthAddress(vs.pendingOwner) ? vs.pendingOwner : '';
  const checklist = flashLoopReadyChecklist(state);

  const backendConflict = effectiveOffline ? rawBackendConflict : flBackendConflictReason(w, binding);
  const bindingMatches = effectiveOffline ? Boolean(binding) : flBindingMatchesWallet(binding, w);
  const bindingOperatorComplete = effectiveOffline ? Boolean(binding?.operator) : Boolean(binding && sameFlAddress(binding.operator, w.operatorAddress));
  const needsBindingConfirm = !effectiveOffline && (!bindingMatches || !bindingOperatorComplete);

  const [consoleOpen, setConsoleOpen] = useState<boolean>(() => effectiveOffline || !checklist.allDone || Boolean(vs?.paused) || needsBindingConfirm || Boolean(binding && backendConflict));
  const prevPausedRef = useRef<boolean>(Boolean(vs?.paused));

  // 本机 5 元组身份核对表单
  const [pinProfileText, setPinProfileText] = useState('');
  const [pinVault, setPinVault] = useState('');
  const [pinOwner, setPinOwner] = useState('');
  const [pinOperator, setPinOperator] = useState('');
  const [pinCodeHash, setPinCodeHash] = useState('');
  const [pinMarketId, setPinMarketId] = useState<string>(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);
  const [pinAdapterAddr, setPinAdapterAddr] = useState('');
  const [pinAdapterCodeHash, setPinAdapterCodeHash] = useState('');

  // P1-4：纯 Safe 无浏览器插件时的独立只读主网 RPC 核验状态（仅限 CSP 精确白名单 4 个预设源站）+ L089 独立节点快照控制器（P1-3 / P2-7）
  const [readOnlyRpcUrl, setReadOnlyRpcUrl] = useState(READONLY_MAINNET_RPC_PRESETS[0]?.url ?? '');
  const [readOnlyCheck, setReadOnlyCheck] = useState<ReadOnlyFlVerification | null>(null);
  const [readOnlyError, setReadOnlyError] = useState<string | null>(null);
  const indepCtrlRef = useRef<IndependentSnapshotController<IndependentFlashLoopSnapshot> | null>(null);
  if (!indepCtrlRef.current) {
    indepCtrlRef.current = createIndependentSnapshotController<IndependentFlashLoopSnapshot>();
  }
  const indepCtrl = indepCtrlRef.current;
  const [indepState, setIndepState] = useState<IndependentSnapshotState<IndependentFlashLoopSnapshot>>(() => indepCtrl.getState());
  useEffect(() => indepCtrl.subscribe(next => {
    setIndepState(next);
    if (next.stale) {
      setIndepPendingOwner(null);
    } else if (!next.loading && next.snapshot) {
      setIndepPendingOwner(next.snapshot.onchainPendingOwner);
    }
  }), [indepCtrl]);
  const independentSnap = !indepState.stale ? indepState.snapshot : null;
  // L054：按金库/绑定单调递增的已确认链上交易最低块高水位（绑定或金库切换时清零）
  const minConfirmedBlockRef = useRef(0);
  const prevIndepVersionRef = useRef({
    epoch: indepState.epoch,
    snapshot: indepState.snapshot,
    updatedAt: indepState.updatedAt,
  });

  // 快捷操作卡草稿（P0-1：严禁 minUsdcOut='0' 默认值）
  const [depositAmount, setDepositAmount] = useState(() => String(state.config.equityPerTradeUsdc));
  const [withdrawAsset, setWithdrawAsset] = useState<FlashLoopQuickWithdrawAsset>('USDC');
  const [withdrawAll, setWithdrawAll] = useState(true);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawTo, setWithdrawTo] = useState(() => ownerAddr);

  const [escapeRepayShares, setEscapeRepayShares] = useState('');
  const [escapeWithdrawApy, setEscapeWithdrawApy] = useState('');
  const [escapeMinUsdc, setEscapeMinUsdc] = useState('');
  const [escapeRouterAddr, setEscapeRouterAddr] = useState<string>(FLASH_LOOP_CONTRACTS.pendleV4);
  const [escapeRouterData, setEscapeRouterData] = useState('');
  const [escapeDeadlineBlock, setEscapeDeadlineBlock] = useState(() => {
    const headBlock = oc?.blockNumber ?? state.lastBlockNumber;
    return headBlock && headBlock > 0 ? String(headBlock + 15) : '';
  });
  const [escapeAckLowOracleFloor, setEscapeAckLowOracleFloor] = useState(false);
  const [escapeDecodeState, setEscapeDecodeState] = useState<{
    status: 'idle' | 'ok' | 'error';
    summary?: string;
    dataHash?: string;
    intermediateHopsVerified?: boolean;
    zeroFeeSplitProven?: boolean;
    provenChecks?: string[];
    unprovenAspects?: string[];
    unknownPools?: string[];
    error?: string;
  }>({ status: 'idle' });
  const [advDecodeState, setAdvDecodeState] = useState<{
    status: 'idle' | 'ok' | 'error';
    summary?: string;
    dataHash?: string;
    intermediateHopsVerified?: boolean;
    zeroFeeSplitProven?: boolean;
    provenChecks?: string[];
    unprovenAspects?: string[];
    unknownPools?: string[];
    error?: string;
  }>({ status: 'idle' });

  const [colWithdrawApy, setColWithdrawApy] = useState('');
  const [colWithdrawAllMax, setColWithdrawAllMax] = useState(false);
  const [colWithdrawTo, setColWithdrawTo] = useState(() => ownerAddr);

  // v2 累计本金预算快捷操作状态
  const [budgetAddDelta, setBudgetAddDelta] = useState(() => String(state.config.equityPerTradeUsdc));
  const [budgetNewTarget, setBudgetNewTarget] = useState('');

  // 更换 RPC 节点
  const [rpcEditUrl, setRpcEditUrl] = useState('');
  const [clearRpcEdit, setClearRpcEdit] = useState(false);
  const [wsRpcEditUrl, setWsRpcEditUrl] = useState('');
  const [clearWsRpcEdit, setClearWsRpcEdit] = useState(false);

  // 离线 Safe JSON / Calldata 预览态（强绑定 provider 与 intent）
  const quickDraftSeq = useRef(0);
  const [exportedPreview, setExportedPreview] = useState<FlashLoopPreview | null>(null);

  // 高级 20 项底层 Owner Calldata 工具状态（P1-3：禁止静默回填服务端 GuardConfig；P0-1：minUsdcOut 默认空）
  const [advDraft, setAdvDraft] = useState<FlashLoopOwnerCalldataDraft>(() => ({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    newOperator: '',
    newOwner: '',
    depositUsdcAmount: String(state.config.equityPerTradeUsdc),
    depositApxAmount: String(state.config.equityPerTradeUsdc),
    expectedEquityBudget: '0',
    newEquityBudget: '',
    addEquityBudgetDelta: String(state.config.equityPerTradeUsdc),
    routerAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerAllowed: true,
    repayAssetsUsdc: '1000',
    repayShares: '',
    repayBy: 'assets',
    allowZeroRepay: false,
    allowLowOracleFloor: false,
    withdrawCollateralApy: '100',
    withdrawAllCollateral: false,
    minUsdcOut: '',
    routerData: '',
    deadlineBlock: (() => {
      const headBlock = oc?.blockNumber ?? state.lastBlockNumber;
      return headBlock && headBlock > 0 ? String(headBlock + 15) : '';
    })(),
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    marketLoanToken: APYX_CONTRACTS.usdc,
    marketCollateralToken: APYX_CONTRACTS.apyUsd,
    marketOracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
    marketIrm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
    marketLltv: MORPHO_APY_USDC_LLTV_18.toString(),
    guard: { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT },
  }));
  const [advGuardSelected, setAdvGuardSelected] = useState(false);
  const [advPreview, setAdvPreview] = useState<FlashLoopPreview | null>(null);
  const [advError, setAdvError] = useState<string | null>(null);
  const [advSuggestOffline, setAdvSuggestOffline] = useState(false);
  const [indepPendingOwner, setIndepPendingOwner] = useState<string | null>(null);
  const advDraftSeqRef = useRef(0);
  const lastSyncRef = useRef({ vaultAddr, ownerAddr });

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<ApyxNotice | null>(null);
  const { copiedTag, handleCopyTag } = useCopyTag(onCopy);

  const formatErrorWithOfflineHint = (error: unknown, fallback: string): { text: string; suggestOffline: boolean } => {
    const suggestOffline = hasFlSuggestOfflineHint(error) && Boolean(bindingRef.current) && !offlineRecoveryRef.current;
    const baseMsg = formatBrowserWalletError(error, fallback);
    return {
      text: suggestOffline
        ? `${baseMsg}（若怀疑后端异常、误拒或被篡改，可点击「切换至纯本机应急恢复模式」绕过后端独立编码恢复交易）`
        : baseMsg,
      suggestOffline,
    };
  };

  const walletSession = useBrowserWalletSession({
    busyRef,
    setBusySync,
    setNotice,
    onProviderChanged: w => {
      setIndepPendingOwner(null);
      if (w) setReadOnlyCheck(null);
      indepCtrl.invalidate('钱包提供者已变更，独立节点快照已作废', { onlyIfActive: true });
    },
    onAccountOrChainChanged: () => {
      quickDraftSeq.current += 1;
      advDraftSeqRef.current += 1;
      setExportedPreview(null);
      setAdvPreview(null);
      setIndepPendingOwner(null);
      indepCtrl.invalidate('钱包账号或网络已切换，独立节点快照已作废', { onlyIfActive: true });
    },
    connectErrorFallback: '连接钱包失败',
    switchSuccessText: '已切换至以太坊主网（chainId = 1）',
  });
  const { activeWallet, walletConn, setWalletConn } = walletSession;
  const effectiveReadProvider: Eip1193Provider | null = activeWallet?.provider ?? readOnlyCheck?.provider ?? null;
  const providerRef = useRef<Eip1193Provider | null>(effectiveReadProvider);
  providerRef.current = effectiveReadProvider;
  const hasIndependentOnchainCheck = Boolean(effectiveReadProvider);

  const blockerFor = (body: FlashLoopVaultIntent): string | null => {
    const base = flVaultIntentBlocker(stateRef.current.wallet, bindingRef.current, body, liveErrorRef.current, {
      offlineEmergency: offlineRecoveryRef.current,
      hasIndependentProvider: Boolean(providerRef.current),
    });
    if (base) return base;
    if (!isFlashLoopRecoveryIntent(body) && !providerRef.current) {
      return '未完成本机独立链上核验（无浏览器钱包插件且未通过独立只读主网 RPC 复核），已阻断正向入金/启用路由/改参操作';
    }
    if (body.action === 'ownerDeLoop' && !providerRef.current) {
      return 'ownerDeLoop 签发前须通过浏览器钱包或独立只读主网 RPC 完成 getPositionState() 与 eth_call 预演';
    }
    return null;
  };

  const visibleCall = (preview: FlashLoopPreview | null) =>
    preview && preview.provider === effectiveReadProvider && !blockerFor(preview.intent) ? preview.call : null;
  const exportedCall = visibleCall(exportedPreview);
  const advReply = visibleCall(advPreview);

  const invalidateQuick = () => {
    quickDraftSeq.current += 1;
    setExportedPreview(null);
  };

  useEffect(() => {
    if (!binding || !bindingMatches || bindingOperatorComplete) return;
    setPinVault(prev => prev || binding.vaultAddress);
    setPinOwner(prev => prev || binding.owner);
    setPinCodeHash(prev => prev || binding.expectedCodeHash);
    setPinMarketId(binding.marketId);
    if (binding.adapterAddress) setPinAdapterAddr(prev => prev || binding.adapterAddress || '');
    if (binding.adapterCodeHash) setPinAdapterCodeHash(prev => prev || binding.adapterCodeHash || '');
  }, [binding, bindingMatches, bindingOperatorComplete]);

  useEffect(() => {
    quickDraftSeq.current += 1;
    advDraftSeqRef.current += 1;
    setExportedPreview(null);
    setAdvPreview(null);
    setAdvError(null);
    setAdvSuggestOffline(false);
    setIndepPendingOwner(null);
    indepCtrl.invalidate('应急恢复模式已切换，独立节点快照已作废', { onlyIfActive: true });
    if (effectiveOffline) {
      setConsoleOpen(true);
      const cleanDeadline = '';
      setEscapeDeadlineBlock(cleanDeadline);
      setAdvDraft(cur => (cur.deadlineBlock === cleanDeadline ? cur : { ...cur, deadlineBlock: cleanDeadline }));
    }
  }, [effectiveOffline, indepCtrl]);

  useEffect(() => {
    const isPaused = Boolean(vs?.paused);
    if (!prevPausedRef.current && isPaused) setConsoleOpen(true);
    prevPausedRef.current = isPaused;
  }, [vs?.paused]);

  const bindingFingerprint = binding
    ? `${binding.vaultAddress}|${binding.owner}|${binding.operator}|${binding.expectedCodeHash}|${binding.marketId}|${binding.adapterAddress ?? ''}|${binding.adapterCodeHash ?? ''}`
    : '';
  const bindingFingerprintRef = useRef(bindingFingerprint);
  bindingFingerprintRef.current = bindingFingerprint;
  const prevBindingFpRef = useRef(bindingFingerprint);

  useEffect(() => {
    const prev = lastSyncRef.current;
    const vaultChanged = vaultAddr !== prev.vaultAddr;
    const bindingChanged = bindingFingerprint !== prevBindingFpRef.current;
    prevBindingFpRef.current = bindingFingerprint;
    const identityChanged = vaultChanged || ownerAddr !== prev.ownerAddr || bindingChanged;
    if (vaultChanged || bindingChanged) {
      setAdvGuardSelected(false);
      setReadOnlyCheck(null);
      setReadOnlyError(null);
      setIndepPendingOwner(null);
      minConfirmedBlockRef.current = 0;
      indepCtrl.invalidate('金库或本机绑定身份已变更，独立节点快照已作废', { onlyIfActive: true, resetWatermark: true });
      setEscapeAckLowOracleFloor(false);
      setEscapeDecodeState({ status: 'idle' });
    }
    if (identityChanged) {
      quickDraftSeq.current += 1;
      advDraftSeqRef.current += 1;
      setExportedPreview(null);
      setAdvPreview(null);
      setAdvError(null);
    }
    if (ownerAddr) {
      setWithdrawTo(cur => (!cur || cur === prev.ownerAddr ? ownerAddr : cur));
      setColWithdrawTo(cur => (!cur || cur === prev.ownerAddr ? ownerAddr : cur));
    }
    // P1-3：严禁在此处用后端 vs 轮询静默覆盖 advDraft.guard！
    setAdvDraft(cur => ({
      ...cur,
      vaultAddress: !cur.vaultAddress || cur.vaultAddress === prev.vaultAddr ? vaultAddr : cur.vaultAddress,
      to: !cur.to || cur.to === prev.ownerAddr ? ownerAddr : cur.to,
      ...(vaultChanged || bindingChanged ? { allowLowOracleFloor: false } : {}),
    }));
    lastSyncRef.current = { vaultAddr, ownerAddr };
  }, [vaultAddr, ownerAddr, bindingFingerprint]);

  const updateAdvDraft = (
    patch: Partial<FlashLoopOwnerCalldataDraft> | ((prev: FlashLoopOwnerCalldataDraft) => FlashLoopOwnerCalldataDraft),
  ) => {
    advDraftSeqRef.current += 1;
    setAdvDraft(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }));
    setAdvPreview(null);
    setAdvError(null);
    setAdvSuggestOffline(false);
  };

  const applyPinProfileJson = (rawText: string) => {
    const parsed = parseFlashLoopProfileJson(rawText);
    if (!parsed.ok) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    setPinVault(parsed.profile.vaultAddress);
    setPinCodeHash(parsed.profile.expectedCodeHash);
    setPinMarketId(parsed.profile.marketId);
    setPinOwner(parsed.profile.owner ?? '');
    setPinOperator(parsed.profile.operator && !isZeroEthAddress(parsed.profile.operator) ? parsed.profile.operator : '');
    setPinAdapterAddr(parsed.profile.adapterAddress ?? '');
    setPinAdapterCodeHash(parsed.profile.adapterCodeHash ?? '');
    setPinProfileText('');
    setNotice({ tone: 'info', text: '已从 profile.json 填入，请核对后点「核对并保存本机身份」' });
  };

  const confirmBinding = () => {
    const expectedOwner = vs?.owner ?? w.expectedOwner;
    const cleanVault = pinVault.trim();
    const cleanOwner = pinOwner.trim();
    const cleanHash = pinCodeHash.trim().toLowerCase();
    const cleanMarket = pinMarketId.trim().toLowerCase();
    const cleanOp = pinOperator.trim();
    const cleanAdapter = pinAdapterAddr.trim();
    const cleanAdapterHash = pinAdapterCodeHash.trim().toLowerCase();
    if (
      !isNonZeroEthAddress(cleanVault)
      || !isNonZeroEthAddress(cleanOwner)
      || sameFlAddress(cleanVault, cleanOwner)
      || !sameFlAddress(cleanVault, w.vaultAddress)
      || !sameFlAddress(cleanOwner, expectedOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || cleanHash !== (w.expectedCodeHash ?? '').toLowerCase()
      || !isValidBytes32Hex(cleanMarket)
      || cleanMarket !== (w.marketId ?? '').toLowerCase()
      || (cleanOp && (!isNonZeroEthAddress(cleanOp) || sameFlAddress(cleanOp, cleanOwner) || sameFlAddress(cleanOp, cleanVault) || !sameFlAddress(cleanOp, w.operatorAddress)))
    ) {
      setNotice({ tone: 'error', text: '输入的循环贷金库地址、冷钱包 Owner、Operator、代码指纹或 Market ID 无效或与当前记录不一致（若怀疑后端被篡改，可点击「以纯本机应急恢复模式保存绑定」）' });
      return;
    }
    const hasAnyAdapter = Boolean(cleanAdapter || cleanAdapterHash);
    if (hasAnyAdapter) {
      if (
        !isNonZeroEthAddress(cleanAdapter)
        || !isValidExpectedCodeHashInput(cleanAdapterHash)
        || sameFlAddress(cleanAdapter, cleanVault)
        || sameFlAddress(cleanAdapter, cleanOwner)
        || (cleanOp && sameFlAddress(cleanAdapter, cleanOp))
      ) {
        setNotice({ tone: 'error', text: '固定 PoolSwapAdapter 时须成对提供有效的非零地址与 32 字节 adapterCodeHash（且不能与金库/Owner/Operator 重合）' });
        return;
      }
    }
    onRememberBinding({
      vaultAddress: cleanVault,
      owner: cleanOwner,
      operator: cleanOp,
      expectedCodeHash: cleanHash,
      marketId: cleanMarket,
      ...(hasAnyAdapter ? { adapterAddress: cleanAdapter, adapterCodeHash: cleanAdapterHash } : {}),
    }, { offlineEmergency: false });
    setNotice({
      tone: 'info',
      text: cleanOp
        ? '已保存本机金库身份'
        : '已保存本机金库身份（仅恢复模式：可撤权、停机、逃生和提资；补填 Operator 后才能入金和改参）',
    });
  };

  /** P1-18：后端疑似被篡改/冲突时，不依赖不可信后端直接按本机 profile.json 保存绑定并切入纯本机应急恢复模式（仅开放恢复操作）。 */
  const saveOfflineEmergencyBinding = async () => {
    const cleanVault = pinVault.trim();
    const cleanOwner = pinOwner.trim();
    const cleanHash = pinCodeHash.trim().toLowerCase();
    const cleanMarket = pinMarketId.trim().toLowerCase();
    const cleanOp = pinOperator.trim();
    const cleanAdapter = pinAdapterAddr.trim();
    const cleanAdapterHash = pinAdapterCodeHash.trim().toLowerCase();
    if (
      !isNonZeroEthAddress(cleanVault)
      || !isNonZeroEthAddress(cleanOwner)
      || sameFlAddress(cleanVault, cleanOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || !isValidBytes32Hex(cleanMarket)
      || !findFlashLoopMarketById(cleanMarket)
      || (cleanOp && (!isNonZeroEthAddress(cleanOp) || sameFlAddress(cleanOp, cleanOwner) || sameFlAddress(cleanOp, cleanVault)))
    ) {
      setNotice({ tone: 'error', text: '请先从本机 profile.json 填入有效的循环贷金库地址、冷钱包 Owner、expectedCodeHash 与 Market ID（Operator 可留空）' });
      return;
    }
    const hasAnyAdapter = Boolean(cleanAdapter || cleanAdapterHash);
    if (hasAnyAdapter) {
      if (
        !isNonZeroEthAddress(cleanAdapter)
        || !isValidExpectedCodeHashInput(cleanAdapterHash)
        || sameFlAddress(cleanAdapter, cleanVault)
        || sameFlAddress(cleanAdapter, cleanOwner)
        || (cleanOp && sameFlAddress(cleanAdapter, cleanOp))
      ) {
        setNotice({ tone: 'error', text: '固定 PoolSwapAdapter 时须成对提供有效的非零地址与 32 字节 adapterCodeHash（且不能与金库/Owner/Operator 重合）' });
        return;
      }
    }
    const ok = await dialog.confirm(
      [
        '确认以「纯本机应急恢复模式」保存该循环贷金库身份并忽略后端状态？',
        `金库地址：${cleanVault}`,
        `冷钱包 Owner：${cleanOwner}`,
        `代码指纹：${cleanHash}`,
        `Market ID：${cleanMarket}`,
        ...(hasAnyAdapter ? [`PoolSwapAdapter：${cleanAdapter}`] : []),
        '此模式仅开放暂停、禁用路由器、逃生平仓、提资与所有权移交等恢复操作，严禁正向入金/启用路由/改参。',
      ].join('\n'),
      { title: '以纯本机应急恢复模式保存绑定', confirmLabel: '保存并进入应急恢复', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    onRememberBinding({
      vaultAddress: cleanVault,
      owner: cleanOwner,
      operator: cleanOp,
      expectedCodeHash: cleanHash,
      marketId: cleanMarket,
      ...(hasAnyAdapter ? { adapterAddress: cleanAdapter, adapterCodeHash: cleanAdapterHash } : {}),
    }, { offlineEmergency: true });
  };

  // P0 #1 & P0 #2：由本机固定 pin.marketId 推导权威借出/抵押代币精度与符号；PoolSwapAdapter 仅采信已在本机成对固定指纹的 binding.adapterAddress
  const pinnedMarket = findFlashLoopMarketById(binding?.marketId ?? w.marketId ?? vs?.marketId ?? '')
    ?? getFlashLoopMarket(state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc');
  const effectiveLoanToken = pinnedMarket.loanToken;
  const effectiveCollateralToken = pinnedMarket.collateralToken;
  const effectiveLoanDecimals = pinnedMarket.loanDecimals;
  const effectiveLoanSymbol = pinnedMarket.loanSymbol;
  const effectiveMarketLltv = vs?.lltv ?? pinnedMarket.lltv18;
  const pinnedAdapterAddr = hasPinnedPoolSwapAdapter(binding) ? binding.adapterAddress.trim() : null;

  const trackedRouters = [
    FLASH_LOOP_CONTRACTS.paraswapV62,
    FLASH_LOOP_CONTRACTS.pendleV4,
    CURVE_ROUTER_NG_ADDRESS,
    ...(pinnedAdapterAddr ? [pinnedAdapterAddr] : []),
  ];
  const trackedRoutersRef = useRef(trackedRouters);
  trackedRoutersRef.current = trackedRouters;

  const readIndependentSnapshotAtWatermark = async (
    readProvider: Eip1193Provider,
    pin: FlashLoopVaultBinding,
    ctrlMinBlock: number,
  ) => {
    const requiredMinBlock = Math.max(minConfirmedBlockRef.current, ctrlMinBlock);
    const { readFlashLoopIndependentSnapshot } = await import('../apyx-flash-loop-intent.ts');
    return readFlashLoopIndependentSnapshot(
      readProvider,
      pin,
      trackedRoutersRef.current,
      requiredMinBlock > 0 ? { minBlockNumber: requiredMinBlock } : {},
    );
  };

  const refreshIndependentAfterTx = async (minBlockNumber?: number | null, reason?: string) => {
    setIndepPendingOwner(null);
    if (typeof minBlockNumber === 'number' && Number.isSafeInteger(minBlockNumber) && minBlockNumber > 0) {
      minConfirmedBlockRef.current = Math.max(minConfirmedBlockRef.current, minBlockNumber);
    }
    const confirmedWatermark = minConfirmedBlockRef.current;
    const readProvider = providerRef.current;
    const pin = bindingRef.current;
    const startBindingFp = bindingFingerprintRef.current;
    const res = await indepCtrl.onTxConfirmed(
      readProvider && pin
        ? ctrlMinBlock => readIndependentSnapshotAtWatermark(readProvider, pin, ctrlMinBlock)
        : null,
      {
        reason,
        ...(confirmedWatermark > 0 ? { minBlockNumber: confirmedWatermark } : {}),
      },
    );
    if (res.superseded) return res;
    if (res.applied && res.snapshot) {
      if (dialog.isAlive() && bindingFingerprintRef.current === startBindingFp && providerRef.current === readProvider) {
        setIndepPendingOwner(res.snapshot.onchainPendingOwner);
      } else {
        setIndepPendingOwner(null);
      }
      setReadOnlyCheck(prev => (prev && prev.provider === readProvider ? { ...prev, snapshot: res.snapshot! } : prev));
    } else {
      setIndepPendingOwner(null);
    }
    return res;
  };

  const txTracker = usePendingTxTracker({
    storageVaultAddr: vaultAddr,
    getLiveVaultAddr: () => bindingRef.current?.vaultAddress ?? '',
    namespace: FL_BROWSER_TX_NS,
    activeWallet,
    walletConn,
    busyRef,
    setBusySync,
    setNotice,
    stillPendingMessage: '交易仍在主网等待打包确认，请稍后再查',
    checkErrorFallback: '查询主网回执失败',
    waitTimeoutFallback: '等待链上确认超时，请稍后手动查回执',
    onSettled: async (receipt, labelSnap, signal) => {
      const snapVault = bindingRef.current?.vaultAddress ?? '';
      setIndepPendingOwner(null);
      invalidateQuick();
      advDraftSeqRef.current += 1;
      setAdvPreview(null);
      const indepReason = receipt.status === 'confirmed'
        ? `「${labelSnap}」已上链确认（区块 #${receipt.blockNumber ?? '—'}），正在从独立节点刷新`
        : `「${labelSnap}」在链上回滚，正在从独立节点核对最新状态`;
      const [, indepRes] = await Promise.all([
        onRefresh(),
        refreshIndependentAfterTx(receipt.status === 'confirmed' ? receipt.blockNumber : null, indepReason),
      ]);
      if (signal.aborted || (bindingRef.current?.vaultAddress ?? '') !== snapVault) return;
      const indepSuffix = receipt.status === 'confirmed'
        ? (indepRes.applied
          ? '，服务端与独立节点状态均已刷新'
          : (providerRef.current ? '，旧独立快照已作废（重读未完成，请手动刷新独立节点）' : '，金库状态已刷新'))
        : '';
      setNotice({
        tone: receipt.status === 'confirmed' ? 'info' : 'error',
        text: receipt.status === 'confirmed'
          ? `「${labelSnap}」已上链确认（区块 #${receipt.blockNumber ?? '—'}）${indepSuffix}`
          : `「${labelSnap}」在链上回滚（reverted），请核对 Etherscan`,
      });
    },
  });

  const handleVerifyReadOnlyRpc = async (overrideUrl?: string) => {
    if (busyRef.current) return;
    const rawUrl = (overrideUrl ?? readOnlyRpcUrl).trim();
    if (!isValidReadOnlyRpcUrl(rawUrl)) {
      setReadOnlyError('纯 Safe 浏览器直连仅支持页面 CSP 白名单预设主网只读 RPC（PublicNode / LlamaRPC / 1RPC / dRPC）；自定义节点请改用浏览器钱包插件（EIP-1193）');
      return;
    }
    const pin = bindingRef.current;
    if (!pin) {
      setReadOnlyError('请先完成本机 5 元组身份核对，再执行独立只读 RPC 链上复核');
      return;
    }
    const startBindingFp = bindingFingerprintRef.current;
    const offlineAtStart = offlineRecoveryRef.current;
    setBusySync('ro-rpc');
    setReadOnlyError(null);
    setNotice(null);
    if (readOnlyCheck && readOnlyCheck.url !== rawUrl) {
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
      indepCtrl.invalidate('正在切换独立只读 RPC，旧快照已作废');
    }
    try {
      const roProvider = createReadOnlyJsonRpcProvider(rawUrl);
      const res = await indepCtrl.refresh(ctrlMinBlock => readIndependentSnapshotAtWatermark(roProvider, pin, ctrlMinBlock));
      if (res.superseded) return;
      if (res.error) throw res.error;
      if (
        !res.applied
        || !res.snapshot
        || !dialog.isAlive()
        || bindingFingerprintRef.current !== startBindingFp
        || offlineRecoveryRef.current !== offlineAtStart
      ) return;
      const host = new URL(rawUrl).host;
      setReadOnlyRpcUrl(rawUrl);
      setIndepPendingOwner(res.snapshot.onchainPendingOwner);
      setReadOnlyCheck({ url: rawUrl, host, provider: roProvider, snapshot: res.snapshot });
      setExportedPreview(null);
      setAdvPreview(null);
      const pendingConflict = offlineRecoveryRef.current
        ? null
        : flPendingOwnerConflictReason(stateRef.current.wallet, res.snapshot.onchainPendingOwner);
      setNotice(pendingConflict
        ? {
          tone: 'warning',
          text: `已通过独立只读主网 RPC（${host}）完成核验，但发现${pendingConflict}；如需接管或自救请切换至纯本机应急恢复模式`,
          suggestOffline: true,
        }
        : {
          tone: 'info',
          text: `已通过独立只读主网 RPC（${host}）完成 eth_getCode、getState() 与仓位/白名单核验，纯 Safe 通道与 ownerDeLoop 预演现已解锁`,
        });
    } catch (error) {
      if (!dialog.isAlive() || bindingFingerprintRef.current !== startBindingFp || offlineRecoveryRef.current !== offlineAtStart) return;
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
      indepCtrl.invalidate('独立只读 RPC 核验失败，旧快照已作废');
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

  const handleRefreshIndependentSnapshot = async (applyToGuardDraft = false) => {
    if (busyRef.current) return;
    const readProvider = providerRef.current;
    const pin = bindingRef.current;
    if (!readProvider || !pin) {
      setNotice({ tone: 'error', text: '需要连接浏览器钱包或通过独立只读主网 RPC 核验后才能从独立节点读取链上护栏与仓位' });
      return;
    }
    const busyKey = applyToGuardDraft ? 'load-guard' : 'indep-snap';
    const startBindingFp = bindingFingerprintRef.current;
    const offlineAtStart = offlineRecoveryRef.current;
    setBusySync(busyKey);
    setNotice(null);
    try {
      const res = await indepCtrl.refresh(ctrlMinBlock => readIndependentSnapshotAtWatermark(readProvider, pin, ctrlMinBlock));
      if (res.superseded) return;
      if (res.error) throw res.error;
      if (
        !res.applied
        || !res.snapshot
        || !dialog.isAlive()
        || bindingFingerprintRef.current !== startBindingFp
        || providerRef.current !== readProvider
        || offlineRecoveryRef.current !== offlineAtStart
      ) return;
      const snap = res.snapshot;
      setIndepPendingOwner(snap.onchainPendingOwner);
      setReadOnlyCheck(prev => (prev && prev.provider === readProvider ? { ...prev, snapshot: snap } : prev));
      const snapMarket = findFlashLoopMarketById(pin.marketId) ?? pinnedMarket;
      const pendingConflict = offlineRecoveryRef.current
        ? null
        : flPendingOwnerConflictReason(stateRef.current.wallet, snap.onchainPendingOwner);
      if (applyToGuardDraft) {
        setAdvGuardSelected(true);
        updateAdvDraft(prev => ({ ...prev, guard: guardDraftFromFlashLoopSerialized(snap.onchainGuard, snapMarket.loanDecimals) }));
        setNotice(pendingConflict
          ? { tone: 'warning', text: `已从独立节点载入当前护栏，但发现${pendingConflict}`, suggestOffline: true }
          : { tone: 'info', text: '已直接从独立链上节点载入当前护栏参数，请逐项核对全部字段后再签发' });
      } else {
        setNotice(pendingConflict
          ? { tone: 'warning', text: `已通过独立节点刷新状态，但发现${pendingConflict}`, suggestOffline: true }
          : { tone: 'info', text: '已通过独立节点刷新链上仓位、护栏与路由白名单状态' });
      }
    } catch (error) {
      if (!dialog.isAlive() || bindingFingerprintRef.current !== startBindingFp || providerRef.current !== readProvider) return;
      setIndepPendingOwner(null);
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '独立节点读取链上状态失败') });
    } finally {
      if (busyRef.current === busyKey) {
        if (dialog.isAlive()) setBusySync(null);
        else busyRef.current = null;
      }
    }
  };

  /** 本地意图编码 + 服务端校验 + 逐字节比对 + 浏览器钱包/独立只读 RPC 节点独立链上复核与 ownerDeLoop 预演。 */
  const fetchCalldata = async (
    body: FlashLoopVaultIntent,
    previewOnly = false,
    verifyOpts: { allowZeroRepay?: boolean; allowLowOracleFloor?: boolean } = {},
  ): Promise<FlashLoopPreview | null> => {
    const blocker = blockerFor(body);
    if (blocker) throw new Error(blocker);
    const readProvider = providerRef.current;
    const isRecovery = isFlashLoopRecoveryIntent(body);
    if (!isRecovery && !readProvider) {
      throw new Error('未完成本机独立链上核验（请安装浏览器钱包插件或通过独立只读主网 RPC 核验），已阻断正向操作');
    }
    if (body.action === 'ownerDeLoop' && !readProvider) {
      throw new Error('ownerDeLoop 签发前须经浏览器钱包或独立只读主网 RPC 完成 getPositionState() 与 eth_call 预演');
    }
    const pin = bindingRef.current;
    const startBindingFp = bindingFingerprintRef.current;
    const startIndepEpoch = indepCtrl.getState().epoch;
    const activeMarket = findFlashLoopMarketById(pin?.marketId ?? stateRef.current.wallet.marketId ?? '') ?? pinnedMarket;
    const activePinnedAdapter = hasPinnedPoolSwapAdapter(pin) ? pin.adapterAddress.trim() : null;
    try {
      const {
        encodeFlashLoopVaultIntent,
        FlashLoopIntentMismatchError,
        verifyFlashLoopVaultIntent,
        verifyFlashLoopWalletVault,
      } = await import('../apyx-flash-loop-intent.ts');
      const local = encodeFlashLoopVaultIntent(body, {
        adapterAddress: activePinnedAdapter,
        collateralToken: activeMarket.collateralToken,
        loanToken: activeMarket.loanToken,
        loanDecimals: activeMarket.loanDecimals,
      });
      const shouldVerify = Boolean(readProvider && (previewOnly || body.action === 'ownerDeLoop'));
      let { call, localEmergencyBypass } = await fetchCalldataWithRecoveryFallback({
        endpoint: `${APYX_FLASH_LOOP_BASE}/vault/owner-calldata`,
        body,
        local,
        isRecovery,
        bypassBackend: isRecovery && offlineRecoveryRef.current,
        verify: verifyFlashLoopVaultIntent,
        isRecoveryOutage: err => {
          const isTimeoutErr = typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'TimeoutError';
          return isRecovery && (err instanceof TypeError || isTimeoutErr || (err instanceof ApiError && err.status >= 500));
        },
        onBackendError: markFlSuggestOffline,
        onVerifyError: err => (
          err instanceof FlashLoopIntentMismatchError || (err instanceof Error && err.name === 'VaultIntentMismatchError')
            ? markFlSuggestOffline(err)
            : err
        ),
      });
      let verifiedRes: Awaited<ReturnType<typeof verifyFlashLoopWalletVault>> | null = null;
      if (shouldVerify && readProvider) {
        const requiredMinBlock = Math.max(minConfirmedBlockRef.current, indepCtrl.getState().minBlockNumber);
        verifiedRes = await verifyFlashLoopWalletVault(readProvider, pin, body, null, {
          ...verifyOpts,
          requireCurrentHead: true,
          ...(requiredMinBlock > 0 ? { minBlockNumber: requiredMinBlock } : {}),
          adapterAddress: activePinnedAdapter,
        });
        const pendingConflict = offlineRecoveryRef.current
          ? null
          : flPendingOwnerConflictReason(stateRef.current.wallet, verifiedRes.onchainPendingOwner);
        if (pendingConflict && !call.warnings.includes(pendingConflict)) {
          call = { ...call, warnings: [...call.warnings, pendingConflict] };
        }
      }

      const currentBlocker = blockerFor(body);
      if (currentBlocker) throw new Error(currentBlocker);
      if (providerRef.current !== readProvider) throw new Error('浏览器钱包或只读核验节点已切换，请重新核验');
      if (bindingFingerprintRef.current !== startBindingFp) throw new Error('核验期间本机循环贷金库绑定已变化，请重新核验');
      if (verifiedRes && dialog.isAlive() && indepCtrl.getState().epoch === startIndepEpoch) {
        setIndepPendingOwner(verifiedRes.onchainPendingOwner);
      }
      return {
        intent: body,
        provider: readProvider,
        call,
        unverifiedOffline: !readProvider,
        localEmergencyBypass,
        verifyOpts,
        ...(verifiedRes ? { onchainOperator: verifiedRes.onchainOperator } : {}),
        ...(verifiedRes?.onchainPosition ? { onchainPosition: verifiedRes.onchainPosition } : {}),
        ...(verifiedRes?.deLoopSimulation ? { deLoopSimulation: verifiedRes.deLoopSimulation } : {}),
      };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return null;
      }
      throw error;
    }
  };

  const exportPreview = async (
    preview: FlashLoopPreview | null,
    sequence: { current: number },
    write: () => void | Promise<void>,
    allowZeroRepay = false,
    allowLowOracleFloor = false,
  ) => {
    if (busyRef.current || !preview) return;
    const seq = sequence.current;
    setBusySync('export');
    try {
      const checked = await fetchCalldata(preview.intent, true, {
        allowZeroRepay: allowZeroRepay || Boolean(preview.verifyOpts?.allowZeroRepay),
        allowLowOracleFloor,
      });
      if (checked && seq === sequence.current && checked.call.data === preview.call.data && dialog.isAlive()) {
        await write();
      }
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, '导出前核验失败');
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
    } finally {
      setBusySync(null);
    }
  };

  const copyFundingAddress = async () => {
    if (busyRef.current || !vaultAddr) return;
    const seq = quickDraftSeq.current;
    const provider = providerRef.current;
    setBusySync('copy-address');
    try {
      const preview = await fetchCalldata({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '0.000001' }, true);
      if (preview && seq === quickDraftSeq.current && provider === providerRef.current && dialog.isAlive() && !blockerFor(preview.intent)) {
        await handleCopyTag('vault', vaultAddr);
      }
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, '入金地址核验失败');
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
    } finally {
      setBusySync(null);
    }
  };

  const executeOwnerAction = async (
    key: string,
    body: FlashLoopVaultIntent,
    mode: 'wallet' | 'safe',
    opts: {
      allowAnySender?: boolean;
      requirePendingOwner?: boolean;
      allowZeroRepay?: boolean;
      allowLowOracleFloor?: boolean;
      rejectAddresses?: readonly (string | null | undefined)[];
      title: string;
    },
  ) => {
    if (busyRef.current) return;
    setBusySync(key);
    setNotice(null);
    const draftSeq = key === 'adv-send' ? advDraftSeqRef : quickDraftSeq;
    const seq = draftSeq.current;
    const snapW = stateRef.current.wallet;
    const snapOc = snapW.onchain;
    const snapVs = snapOc?.vaultState;
    const snapPending = snapVs?.pendingOwner && !isZeroEthAddress(snapVs.pendingOwner) ? snapVs.pendingOwner : null;
    const snapId = {
      configured: snapW.configured,
      vaultAddress: snapW.vaultAddress,
      owner: snapVs?.owner ?? null,
      pendingOwner: snapPending,
    };
    const isSameIdentity = () => {
      const curW = stateRef.current.wallet;
      const curVs = curW.onchain?.vaultState;
      const curPending = curVs?.pendingOwner && !isZeroEthAddress(curVs.pendingOwner) ? curVs.pendingOwner : null;
      const curPin = bindingRef.current;
      if (
        body.action === 'acceptOwnership'
        || (
          isFlashLoopRecoveryIntent(body)
          && (offlineRecoveryRef.current || liveErrorRef.current !== null || Boolean(flBackendConflictReason(curW, curPin)))
        )
      ) {
        return seq === draftSeq.current
          && Boolean(curPin && sameFlAddress(curPin.vaultAddress, vaultAddr));
      }
      return seq === draftSeq.current
        && curW.configured
        && curW.vaultAddress === snapId.vaultAddress
        && (curVs?.owner ?? null) === snapId.owner
        && curPending === snapId.pendingOwner;
    };

    try {
      // P0-1 & P1 #7：钱包直签 ownerDeLoop 也在弹窗确认前先做 getPositionState() + 独立预言机底线 + eth_call 预演
      const preview = await fetchCalldata(
        body,
        mode === 'safe' || !activeWallet || body.action === 'ownerDeLoop',
        { allowZeroRepay: opts.allowZeroRepay, allowLowOracleFloor: opts.allowLowOracleFloor },
      );
      if (!preview || !dialog.isAlive() || seq !== draftSeq.current) return;
      const reply = preview.call;

      if (mode === 'safe') {
        if (!isSameIdentity()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权已变更，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({
          tone: preview.unverifiedOffline ? 'warning' : 'info',
          text: preview.unverifiedOffline
            ? `已按本机身份离线编码「${opts.title}」（未完成本机独立链上核验，请在 Safe 签署前独立复核链上合约）`
            : body.action === 'ownerDeLoop' && preview.deLoopSimulation
              ? `已通过独立节点仓位核验与 eth_call 预演，生成「${opts.title}」Safe JSON（预演净收回 ${formatSignedLoanDelta(preview.deLoopSimulation.netLoanDelta, effectiveLoanDecimals, effectiveLoanSymbol)}）`
              : `已生成「${opts.title}」离线载荷（已通过独立节点核验），可下载 Safe JSON 或复制 Calldata`,
        });
        return;
      }

      if (!activeWallet) {
        if (!isSameIdentity()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权已变更，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({
          tone: 'warning',
          text: preview.unverifiedOffline
            ? '未检测到浏览器钱包且未完成独立只读 RPC 核验，已按本机身份生成应急恢复 Safe JSON'
            : '未检测到浏览器钱包，已通过独立只读 RPC 核验并生成离线 Safe JSON / Calldata',
        });
        return;
      }

      const conn = await connectAndEnsureMainnet(activeWallet.provider, setWalletConn);
      if (!isSameIdentity()) {
        setNotice({ tone: 'warning', text: '连接钱包期间金库绑定或链上所有权已变更，已中止签名' });
        return;
      }

      const activePin = bindingRef.current;
      let requiredFrom: string;
      let preVerifiedOperator: string | null = preview.onchainOperator ?? null;
      let pendingConflictLine: string | null = null;
      if (opts.allowAnySender) {
        requiredFrom = conn.address;
      } else if (opts.requirePendingOwner) {
        if (!activePin) {
          throw new Error('尚未核对本机循环贷金库 5 元组身份，无法执行 acceptOwnership');
        }
        const { verifyFlashLoopWalletVault } = await import('../apyx-flash-loop-intent.ts');
        const acceptBindingFp = bindingFingerprintRef.current;
        const acceptEpoch = indepCtrl.getState().epoch;
        const requiredMinBlock = Math.max(minConfirmedBlockRef.current, indepCtrl.getState().minBlockNumber);
        const verifiedAccept = await verifyFlashLoopWalletVault(
          activeWallet.provider,
          activePin,
          body,
          null,
          {
            ...(requiredMinBlock > 0 ? { minBlockNumber: requiredMinBlock } : {}),
            requireCurrentHead: true,
          },
        );
        if (!dialog.isAlive() || providerRef.current !== activeWallet.provider || bindingFingerprintRef.current !== acceptBindingFp) return;
        if (indepCtrl.getState().epoch === acceptEpoch) {
          setIndepPendingOwner(verifiedAccept.onchainPendingOwner);
        }
        preVerifiedOperator = verifiedAccept.onchainOperator;
        requiredFrom = verifiedAccept.onchainPendingOwner;
        pendingConflictLine = offlineRecoveryRef.current
          ? null
          : flPendingOwnerConflictReason(stateRef.current.wallet, verifiedAccept.onchainPendingOwner);
      } else {
        const candidate = activePin?.owner;
        if (!candidate || isZeroEthAddress(candidate)) {
          throw new Error('尚未核对本机金库冷钱包 Owner，已中止签名');
        }
        requiredFrom = candidate;
      }

      // 应急/异常/冲突态严禁把不可信后端 operatorAddress 纳入 rejectList，仅采信本机 pin.operator 与独立节点核实的 onchainOperator
      const preRejectList = buildFlashLoopRejectAddresses({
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
        notPendingOwnerMsg: `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是独立节点核实的待接收新 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包内切换账号`,
        notOwnerMsg: `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是金库 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包内切换至冷钱包账号`,
        hotWalletRejectMsg: '冷热分权拦截：当前浏览器钱包地址与 Operator 热钱包相同，请切换至冷钱包',
      });

      const deLoopLines = body.action === 'ownerDeLoop'
        ? formatDeLoopSimulationLines(body, preview.onchainPosition, preview.deLoopSimulation, effectiveLoanDecimals, effectiveLoanSymbol, pinnedAdapterAddr)
        : [];
      const ok = await dialog.confirm(
        [
          `确认使用 ${activeWallet.name} 在以太坊主网签署并广播以下交易？`,
          `操作：${reply.description}`,
          `发送钱包：${conn.address}`,
          `目标合约：${reply.to}`,
          `方法：${reply.method}`,
          '附带 ETH：0',
          ...deLoopLines,
          ...(preview.localEmergencyBypass ? ['通道：纯本机应急独立编码（已绕过后端）'] : []),
          ...(pendingConflictLine ? [`警告：${pendingConflictLine}`] : []),
          ...(reply.warnings.length > 0 ? [`警示：${reply.warnings.join('；')}`] : []),
        ].join('\n'),
        { title: opts.title, confirmLabel: '唤起钱包签名', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;

      const { verifyFlashLoopWalletVault } = await import('../apyx-flash-loop-intent.ts');
      const postBindingFp = bindingFingerprintRef.current;
      const postEpoch = indepCtrl.getState().epoch;
      const requiredMinBlock = Math.max(minConfirmedBlockRef.current, indepCtrl.getState().minBlockNumber);
      const verifiedPost = await verifyFlashLoopWalletVault(
        activeWallet.provider,
        bindingRef.current,
        body,
        null,
        {
          allowZeroRepay: opts.allowZeroRepay,
          allowLowOracleFloor: opts.allowLowOracleFloor,
          ...(requiredMinBlock > 0 ? { minBlockNumber: requiredMinBlock } : {}),
          requireCurrentHead: true,
          adapterAddress: hasPinnedPoolSwapAdapter(bindingRef.current) ? bindingRef.current.adapterAddress : null,
        },
      );
      if (
        dialog.isAlive()
        && providerRef.current === activeWallet.provider
        && bindingFingerprintRef.current === postBindingFp
        && indepCtrl.getState().epoch === postEpoch
      ) {
        setIndepPendingOwner(verifiedPost.onchainPendingOwner);
      }
      if (
        opts.requirePendingOwner
        && (verifiedPost.onchainPendingOwner.toLowerCase() !== requiredFrom.toLowerCase()
          || conn.address !== verifiedPost.onchainPendingOwner.toLowerCase())
      ) {
        setNotice({ tone: 'warning', text: '确认期间链上待接收的新 Owner 已变化，已中止广播，请核对后重试' });
        return;
      }
      if (!dialog.isAlive() || !isSameIdentity() || blockerFor(body)) {
        setNotice({ tone: 'warning', text: '确认期间金库绑定或链上所有权状态已变更，已中止广播，请核对后重试' });
        return;
      }
      const postPendingConflict = offlineRecoveryRef.current
        ? null
        : flPendingOwnerConflictReason(stateRef.current.wallet, verifiedPost.onchainPendingOwner);
      const finalRejectList = buildFlashLoopRejectAddresses({
        wallet: stateRef.current.wallet,
        pin: bindingRef.current,
        liveError: liveErrorRef.current,
        offlineEmergency: offlineRecoveryRef.current || Boolean(postPendingConflict),
        onchainOperator: verifiedPost.onchainOperator,
        extraReject: opts.rejectAddresses,
      });
      if (finalRejectList.some(a => a.toLowerCase() === conn.address)) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与独立节点核实的 Operator 热钱包相同，请切换至冷钱包');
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
        sentNoticeText: `已发送「${opts.title}」（${shortHex(sent.txHash, 10, 6)}），等待以太坊主网确认…`,
        onBroadcast: () => {
          // L089：链上写操作一经广播即刻作废旧独立节点快照与在途读取，防止陈旧快照或 indepPendingOwner 覆盖/滞留
          indepCtrl.invalidate(`「${opts.title}」已广播，等待主网确认`);
          setIndepPendingOwner(null);
        },
      });
    } catch (error) {
      const formatted = formatErrorWithOfflineHint(error, `${opts.title}失败`);
      setNotice({ tone: 'error', text: formatted.text, suggestOffline: formatted.suggestOffline });
    } finally {
      setBusySync(null);
    }
  };

  const handleUpdateRpc = async () => {
    if (busyRef.current) return;
    const patched = buildFlashLoopRpcPatch({
      rpcUrl: rpcEditUrl,
      clearRpc: clearRpcEdit,
      wsRpcUrl: wsRpcEditUrl,
      clearWsRpc: clearWsRpcEdit,
    });
    if (!patched.ok) {
      setNotice({ tone: 'error', text: patched.error });
      return;
    }
    setBusySync('rpc');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/rpc`, {
        body: patched.body,
        timeoutMs: 25_000,
      });
      onCommit?.(next);
      setRpcEditUrl('');
      setClearRpcEdit(false);
      setWsRpcEditUrl('');
      setClearWsRpcEdit(false);
      setNotice({ tone: 'info', text: 'RPC 节点已更新' });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '更新 RPC 失败' });
    } finally {
      setBusySync(null);
    }
  };

  const handleResetWallet = async () => {
    if (busyRef.current || !serverVaultAddr) return;
    const ok = await dialog.confirm(
      `确认从服务器磁盘移除循环贷金库配置（${serverVaultAddr}）并删除本地 Operator 热私钥？\n（链上 MorphoLoopVault 合约、Morpho 仓位与 USDC/apyUSD 资产不受影响；冷钱包仍可随时调用 ownerDeLoop / withdrawToken）`,
      { title: '移除循环贷金库配置', confirmLabel: '确认移除', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (stateRef.current.wallet.vaultAddress !== serverVaultAddr) {
      setNotice({ tone: 'warning', text: '确认期间金库地址已变更，已中止移除' });
      return;
    }
    setBusySync('reset-wallet');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/reset`, {
        body: { confirm: serverVaultAddr },
        timeoutMs: 15_000,
      });
      onClearBinding();
      onCommit?.(next);
      setNotice({ tone: 'info', text: '已移除循环贷金库绑定、本机核对记录与本地 Operator 热私钥' });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '移除金库配置失败' });
    } finally {
      setBusySync(null);
    }
  };

  const handleQuickWithdraw = async (mode: 'wallet' | 'safe') => {
    if (busyRef.current) return;
    const ethRes = await resolveQuickWithdrawEthWei({
      isEthAll: withdrawAsset === 'ETH' && withdrawAll,
      provider: effectiveReadProvider,
      vaultAddr,
      busyKey: 'wd-eth-read',
      setBusySync,
      busyRef,
      isAlive: dialog.isAlive,
      setNotice,
    });
    if (!ethRes.ok) return;
    const req = buildFlQuickWithdrawRequest({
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
    void executeOwnerAction(mode === 'wallet' ? 'wd-w' : 'wd-s', req.body, mode, {
      title: withdrawAll ? `提取金库全部 ${withdrawAsset}` : `提取 ${withdrawAmount.trim()} ${withdrawAsset}`,
    });
  };

  /** P0-1 & P1 #7：带入最新平仓报价前先经浏览器本地白名单池/选择器解码与独立预言机底线对照，失败即高危拒载。 */
  const handleImportCloseQuote = async () => {
    if (!closeQuoteSelected || !vaultAddr) return;
    const rawRouter = closeQuoteSelected.routerAddress ?? '';
    const knownLabel = resolveKnownEscapeRouterLabel(rawRouter, pinnedAdapterAddr);
    if (!knownLabel) {
      const msg = `高危拦截：报价路由器 ${shortHex(rawRouter, 10, 6)} 不在浏览器本地白名单解码清单内（如使用 PoolSwapAdapter 须先在本机固定地址与代码指纹），已拒绝带入 ownerDeLoop`;
      setEscapeDecodeState({ status: 'error', error: msg });
      setNotice({ tone: 'error', text: msg });
      return;
    }
    if (rawToBigInt(closeQuoteSelected.minOutRaw) <= 0n) {
      const msg = '高危拦截：报价 minOutRaw 为 0 或无效，严禁带入零滑点保护的 ownerDeLoop 参数';
      setEscapeDecodeState({ status: 'error', error: msg });
      setNotice({ tone: 'error', text: msg });
      return;
    }
    try {
      const { inspectOwnerDeLoopRouterData } = await import('../apyx-flash-loop-intent.ts');
      const importedWithdrawRaw = latestQuote?.inputAmountRaw ? rawToBigInt(latestQuote.inputAmountRaw, 0n) : 0n;
      const importedMinOutRaw = rawToBigInt(closeQuoteSelected.minOutRaw, 0n);
      const inspected = inspectOwnerDeLoopRouterData({
        router: rawRouter,
        routerData: closeQuoteSelected.routerData,
        vaultAddress: vaultAddr,
        collateralToken: effectiveCollateralToken,
        loanToken: effectiveLoanToken,
        adapterAddress: pinnedAdapterAddr,
        expectedAmountInRaw: importedWithdrawRaw > 0n ? importedWithdrawRaw : null,
        expectedMinOutRaw: importedMinOutRaw > 0n ? importedMinOutRaw : null,
      });
      if (!inspected.ok) {
        setEscapeDecodeState({ status: 'error', error: inspected.error });
        setNotice({ tone: 'error', text: `高危拦截：已拒绝带入最新平仓报价 — ${inspected.error}` });
        return;
      }
      const canonicalRouter = sameFlAddress(rawRouter, FLASH_LOOP_CONTRACTS.pendleV4)
        ? FLASH_LOOP_CONTRACTS.pendleV4
        : sameFlAddress(rawRouter, FLASH_LOOP_CONTRACTS.paraswapV62)
          ? FLASH_LOOP_CONTRACTS.paraswapV62
          : sameFlAddress(rawRouter, CURVE_ROUTER_NG_ADDRESS)
            ? CURVE_ROUTER_NG_ADDRESS
            : (pinnedAdapterAddr && sameFlAddress(rawRouter, pinnedAdapterAddr) ? pinnedAdapterAddr : rawRouter);
      setEscapeRouterAddr(canonicalRouter);
      setEscapeRouterData(closeQuoteSelected.routerData);
      setEscapeMinUsdc(formatRawToken(closeQuoteSelected.minOutRaw, effectiveLoanDecimals, effectiveLoanDecimals));
      setEscapeAckLowOracleFloor(false);
      if (latestQuote?.inputAmountRaw) {
        setEscapeWithdrawApy(formatRawToken(latestQuote.inputAmountRaw, 18, 18));
      }
      const headBlock = independentSnap?.blockNumber ?? oc?.blockNumber ?? state.lastBlockNumber;
      setEscapeDeadlineBlock(headBlock && headBlock > 0 ? String(headBlock + 15) : '');
      setEscapeDecodeState({
        status: 'ok',
        summary: inspected.decoded.summary,
        dataHash: inspected.decoded.dataHash,
        intermediateHopsVerified: inspected.decoded.intermediateHopsVerified,
        zeroFeeSplitProven: inspected.decoded.zeroFeeSplitProven,
        provenChecks: inspected.decoded.provenChecks,
        unprovenAspects: inspected.decoded.unprovenAspects,
        unknownPools: inspected.decoded.unknownPools,
      });
      invalidateQuick();
      const indepOracle = independentSnap?.onchainPosition.oraclePrice ?? 0n;
      const importedFloor = indepOracle > 0n && importedWithdrawRaw > 0n
        ? evaluateOwnerDeLoopOracleFloor({
          withdrawCollateralRaw: importedWithdrawRaw,
          oraclePriceRaw: indepOracle,
          quotedMinLoanOutRaw: rawToBigInt(closeQuoteSelected.minOutRaw, 0n),
          loanDecimals: effectiveLoanDecimals,
          loanSymbol: effectiveLoanSymbol,
        })
        : null;
      if (importedFloor?.belowSafeFloor) {
        setNotice({
          tone: 'error',
          text: `高危警示：带入的后端报价 ${importedFloor.summary}；请核对是否遭遇低报价/MEV 风险，或提高 minLoanOut 后再签发`,
        });
      } else if (!inspected.decoded.intermediateHopsVerified || !inspected.decoded.zeroFeeSplitProven) {
        setNotice({
          tone: 'warning',
          text: `已带入报价，但本地解码未证明全部中间跳与内部费率（${inspected.decoded.unprovenAspects.join('；')}），请严格核对 minLoanOut 与独立预言机折价`,
        });
      } else if (!independentSnap) {
        setNotice({
          tone: 'warning',
          text: '已带入后端报价并完成白名单池解码；尚未加载独立节点预言机快照，签发/导出前将自动向独立节点核验 90% 预言机底线',
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '本地解码平仓报价 calldata 失败';
      setEscapeDecodeState({ status: 'error', error: msg });
      setNotice({ tone: 'error', text: msg });
    }
  };

  const buildCurrentAdvRequest = () => {
    const guardReferencePrice = independentSnap
      ? morphoOraclePriceToNumber(independentSnap.onchainPosition.oraclePrice, effectiveLoanDecimals)
      : state.morpho.oraclePrice;
    return buildFlashLoopOwnerCalldataRequest(advDraft, {
      currentBorrowShares: effectivePositionExists ? effectivePositionBorrowShares.toString() : rawToString(ps?.borrowShares),
      marketLltv: effectiveMarketLltv,
      loanDecimals: effectiveLoanDecimals,
      adapterAddress: pinnedAdapterAddr,
      referencePrice: guardReferencePrice,
    });
  };

  const dispatchQuickIntent = (
    keyPrefix: string,
    req: { ok: true; body: FlashLoopVaultIntent } | { ok: false; error: string },
    mode: 'wallet' | 'safe',
    opts: { allowAnySender?: boolean; allowLowOracleFloor?: boolean; title: string },
  ) => {
    if (!req.ok) {
      setNotice({ tone: 'error', text: req.error });
      return;
    }
    void executeOwnerAction(`${keyPrefix}-${mode === 'wallet' ? 'w' : 's'}`, req.body, mode, opts);
  };

  const handleQuickDeposit = (mode: 'wallet' | 'safe') => {
    const req = effectiveLoanDecimals === APYX_DECIMALS.apxUsd
      ? buildFlQuickDepositApxRequest(vaultAddr, depositAmount)
      : buildFlQuickDepositRequest(vaultAddr, depositAmount);
    dispatchQuickIntent('dep', req, mode, {
      allowAnySender: true,
      title: `向金库转入 ${depositAmount.trim()} ${effectiveLoanSymbol}`,
    });
  };

  const handleQuickSetRouter = (item: { id: string; label: string; addr: string }, allowed: boolean, mode: 'wallet' | 'safe') => {
    dispatchQuickIntent(
      `rt-${item.id}-${allowed ? 'en' : 'dis'}`,
      buildFlSetRouterRequest(vaultAddr, item.addr, allowed),
      mode,
      { title: `${allowed ? '启用' : '熔断禁用'} ${item.label} 路由白名单` },
    );
  };

  const handleQuickEscapeDeLoop = (mode: 'wallet' | 'safe') => {
    const req = buildFlOwnerDeLoopRequest({
      vaultAddress: vaultAddr,
      repayShares: escapeRepayShares,
      withdrawCollateralApy: escapeWithdrawApy,
      minUsdcOut: escapeMinUsdc,
      router: escapeRouterAddr,
      routerData: escapeRouterData,
      deadlineBlock: escapeDeadlineBlock,
      currentBorrowShares: effectivePositionExists ? effectivePositionBorrowShares.toString() : null,
      allowZeroRepay: false,
      adapterAddress: pinnedAdapterAddr,
      loanDecimals: effectiveLoanDecimals,
      loanSymbol: effectiveLoanSymbol,
    });
    dispatchQuickIntent('esc', req, mode, {
      title: '冷钱包危机逃生 ownerDeLoop',
      allowLowOracleFloor: escapeLowFloorAck.effectiveAllow,
    });
  };

  const handleQuickWithdrawCollateral = (mode: 'wallet' | 'safe') => {
    dispatchQuickIntent(
      'col',
      buildFlOwnerWithdrawCollateralRequest(vaultAddr, colWithdrawApy, colWithdrawTo, colWithdrawAllMax),
      mode,
      { title: colWithdrawAllMax ? '提取全部实时 apyUSD 抵押品 (MAX)' : `提取 ${colWithdrawApy.trim()} apyUSD 抵押品` },
    );
  };

  const handleQuickAddBudget = (mode: 'wallet' | 'safe') => {
    dispatchQuickIntent(
      'bdg-add',
      buildFlAddEquityBudgetRequest(vaultAddr, budgetAddDelta, effectiveLoanDecimals),
      mode,
      { title: `累充本金预算 +${budgetAddDelta.trim()} ${effectiveLoanSymbol}` },
    );
  };

  const handleQuickSetBudget = (mode: 'wallet' | 'safe') => {
    const rawTargetInput = budgetNewTarget.trim() || '0';
    const parsedTarget = parseDecimalToScaledString(rawTargetInput, effectiveLoanDecimals, '新本金预算', { minRaw: 0n });
    const isZeroTarget = parsedTarget.ok && BigInt(parsedTarget.value) === 0n;
    if (!isZeroTarget && effectiveBudgetRaw === null) {
      setNotice({ tone: 'error', text: '尚未读到当前链上剩余本金预算，请先点击上方刷新独立节点后再执行正向 CAS 设定' });
      return;
    }
    const target = isZeroTarget ? '0' : rawTargetInput;
    const expHuman = effectiveBudgetRaw !== null ? formatRawToken(effectiveBudgetRaw, effectiveLoanDecimals, effectiveLoanDecimals) : '0';
    dispatchQuickIntent(
      'bdg-set',
      buildFlSetRemainingEquityBudgetRequest(vaultAddr, isZeroTarget ? '0' : expHuman, target, effectiveLoanDecimals),
      mode,
      { title: isZeroTarget ? '一键清零本金预算（停开新仓）' : `CAS 设定本金预算为 ${target} ${effectiveLoanSymbol}` },
    );
  };

  const handleGenerateAdvanced = async () => {
    if (busyRef.current) return;
    setAdvError(null);
    setAdvSuggestOffline(false);
    if ((advDraft.action === 'setGuardConfig' || advDraft.action === 'setMarket') && !advGuardSelected) {
      setAdvError('请先点击「从独立节点载入链上护栏」、「载入服务端快照值」或「使用推荐默认」，并逐项核对全部护栏字段');
      return;
    }
    const req = buildCurrentAdvRequest();
    if (!req.ok) {
      setAdvError(req.error);
      return;
    }
    const seq = advDraftSeqRef.current;
    setBusySync('adv-gen');
    try {
      const preview = await fetchCalldata(req.body, true, {
        allowZeroRepay: Boolean(advDraft.allowZeroRepay),
        allowLowOracleFloor: advLowFloorAck.effectiveAllow,
      });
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

  const fundingError = blockerFor({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1' });
  const recoveryError = blockerFor({ action: 'pause', vaultAddress: vaultAddr });
  const unpauseError = blockerFor({ action: 'unpause', vaultAddress: vaultAddr });
  const deLoopBlocker = blockerFor({
    action: 'ownerDeLoop',
    vaultAddress: vaultAddr,
    repayShares: '0',
    withdrawCollateral: '1',
    minLoanOut: '1',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0x00000000',
    deadlineBlock: '1',
  });
  const effectiveIndepPendingOwner = indepPendingOwner ?? independentSnap?.onchainPendingOwner ?? null;
  const displayPendingOwnerAddr = effectiveIndepPendingOwner
    ? (!isZeroEthAddress(effectiveIndepPendingOwner) ? effectiveIndepPendingOwner : '')
    : pendingOwnerAddr;
  const pendingOwnerConflict = effectiveOffline ? null : flPendingOwnerConflictReason(w, effectiveIndepPendingOwner);
  const effectiveBackendConflict = backendConflict ?? pendingOwnerConflict;
  const ownerMatches = Boolean(walletConn && ownerAddr && walletConn.address === ownerAddr.toLowerCase());
  const canSignOwner = Boolean(activeWallet && walletConn && walletConn.isMainnet && ownerAddr && ownerMatches);
  const canSignDeposit = Boolean(activeWallet && walletConn && walletConn.isMainnet && !fundingError);
  const canSignAccept = Boolean(
    activeWallet
    && walletConn
    && walletConn.isMainnet
    && binding,
  );
  const canSignAdvanced = (advDraft.action === 'depositUsdc' || advDraft.action === 'depositApxUsd')
    ? canSignDeposit
    : advDraft.action === 'acceptOwnership'
      ? canSignAccept
      : canSignOwner;

  const acceptBtnTip = !binding
    ? '请先核对本机循环贷金库 5 元组身份'
    : !activeWallet
      ? (hasIndependentOnchainCheck ? '浏览器未检测到钱包插件，可使用已通过独立只读 RPC 核验的「Safe JSON」' : '未完成本机独立链上核验，请安装浏览器钱包插件或配置独立只读主网 RPC')
      : !walletConn
        ? '请先点击上方「连接冷钱包」'
        : !walletConn.isMainnet
          ? '请先切换至以太坊主网'
          : undefined;

  const ownerBtnTip = recoveryError
    ?? (!activeWallet
      ? (hasIndependentOnchainCheck ? '浏览器未检测到钱包插件，可使用已通过独立只读 RPC 核验的「Safe JSON」' : '未完成本机独立链上核验，请安装浏览器钱包插件或配置独立只读主网 RPC')
      : !walletConn
        ? '请先点击上方「连接冷钱包」'
        : !walletConn.isMainnet
          ? '请先切换至以太坊主网'
          : !ownerAddr
            ? '请先核对本机金库身份'
            : !ownerMatches
              ? `当前连接账号不是金库 Owner（须为 ${shortHex(ownerAddr, 8, 6)}）`
              : undefined);

  const safeJsonExport = exportedCall ? buildFlashLoopSafeTxBuilderJson(exportedCall) : null;
  const advSafeExport = advReply ? buildFlashLoopSafeTxBuilderJson(advReply) : null;
  const closeQuoteSelected = latestQuote?.direction === 'close' && latestQuote.selected?.ok && latestQuote.selected.routerAddress
    ? latestQuote.selected
    : null;

  const effectivePositionCollateral = independentSnap ? independentSnap.onchainPosition.collateral : rawToBigInt(ps?.collateral);
  const effectivePositionBorrowShares = independentSnap ? independentSnap.onchainPosition.borrowShares : rawToBigInt(ps?.borrowShares);
  const effectivePositionExists = Boolean(independentSnap || ps);

  const serverAdapterAddr = oc?.adapterAddress && isNonZeroEthAddress(oc.adapterAddress) ? oc.adapterAddress : null;
  const unpinnedServerAdapter = Boolean(serverAdapterAddr && (!pinnedAdapterAddr || !sameFlAddress(serverAdapterAddr, pinnedAdapterAddr)));
  const psAllowed = independentSnap?.routerAllowed[FLASH_LOOP_CONTRACTS.paraswapV62.toLowerCase()] ?? oc?.paraswapAllowed ?? null;
  const pdAllowed = independentSnap?.routerAllowed[FLASH_LOOP_CONTRACTS.pendleV4.toLowerCase()] ?? oc?.pendleAllowed ?? null;
  const curveNgAllowed = independentSnap?.routerAllowed[CURVE_ROUTER_NG_ADDRESS.toLowerCase()] ?? oc?.curveNgAllowed ?? null;
  const adapterAllowed = pinnedAdapterAddr
    ? (independentSnap?.routerAllowed[pinnedAdapterAddr.toLowerCase()] ?? (serverAdapterAddr && sameFlAddress(serverAdapterAddr, pinnedAdapterAddr) ? oc?.adapterAllowed ?? null : null))
    : null;
  const effectiveBudgetRaw = independentSnap
    ? independentSnap.onchainRemainingEquityBudget.toString()
    : (vs?.remainingEquityBudget ?? null);
  const escapeRouterLabel = resolveKnownEscapeRouterLabel(escapeRouterAddr, pinnedAdapterAddr);
  const escapeRouterUnknown = !escapeRouterLabel;

  // P1 #7：基于独立节点预言机实时计算 ownerDeLoop 理论参考产出、90% 安全底线与折价比率
  const indepOraclePriceRaw = independentSnap?.onchainPosition.oraclePrice ?? 0n;
  const {
    preview: escapeOraclePreview,
    floor: escapeOracleFloor,
    parsedWithdraw: parsedEscapeWithdraw,
    parsedMinLoan: parsedEscapeMinLoan,
  } = computeDeLoopOracleFloor(
    escapeWithdrawApy,
    escapeMinUsdc,
    indepOraclePriceRaw,
    effectiveLoanDecimals,
    effectiveLoanSymbol,
  );
  const escapeLowFloorAck = resolveOwnerDeLoopLowFloorAck({
    hasIndependentSnapshot: Boolean(independentSnap),
    belowSafeFloor: escapeOracleFloor?.belowSafeFloor,
    checked: escapeAckLowOracleFloor,
  });
  const escapeLowFloorBlocked = Boolean(escapeOracleFloor?.belowSafeFloor && !escapeLowFloorAck.effectiveAllow);

  const advOracleCalc = advDraft.action === 'ownerDeLoop'
    ? computeDeLoopOracleFloor(
      advDraft.withdrawCollateralApy,
      advDraft.minUsdcOut,
      indepOraclePriceRaw,
      effectiveLoanDecimals,
      effectiveLoanSymbol,
    )
    : null;
  const advOracleFloor = advOracleCalc?.floor ?? null;
  const parsedAdvWithdraw = advOracleCalc?.parsedWithdraw ?? null;
  const parsedAdvMinLoan = advOracleCalc?.parsedMinLoan ?? null;
  const advLowFloorAck = resolveOwnerDeLoopLowFloorAck({
    hasIndependentSnapshot: Boolean(independentSnap),
    belowSafeFloor: advOracleFloor?.belowSafeFloor,
    checked: Boolean(advDraft.allowLowOracleFloor),
  });

  // P1 #1 & D2：独立快照发起刷新、新快照落地或作废时，均复位低预言机底线风险确认与对应低底线预览，禁止跨预言机价格静默沿用确认
  useEffect(() => {
    const prev = prevIndepVersionRef.current;
    if (
      indepState.epoch === prev.epoch
      && indepState.snapshot === prev.snapshot
      && indepState.updatedAt === prev.updatedAt
    ) {
      return;
    }
    prevIndepVersionRef.current = {
      epoch: indepState.epoch,
      snapshot: indepState.snapshot,
      updatedAt: indepState.updatedAt,
    };
    setEscapeAckLowOracleFloor(false);
    setAdvDraft(cur => (cur.allowLowOracleFloor ? { ...cur, allowLowOracleFloor: false } : cur));
    setExportedPreview(cur => (cur?.intent.action === 'ownerDeLoop' && cur.verifyOpts?.allowLowOracleFloor ? null : cur));
    setAdvPreview(cur => (cur?.intent.action === 'ownerDeLoop' && cur.verifyOpts?.allowLowOracleFloor ? null : cur));
  }, [indepState.epoch, indepState.snapshot, indepState.updatedAt]);

  // P1 #1：低底线复选框隐藏时同步归零 React 状态，杜绝不可见残留 true 隐式放行
  useEffect(() => {
    if (escapeLowFloorAck.shouldReset) {
      setEscapeAckLowOracleFloor(false);
    }
  }, [escapeLowFloorAck.shouldReset]);

  useEffect(() => {
    if (advDraft.action === 'ownerDeLoop' && advLowFloorAck.shouldReset) {
      setAdvDraft(cur => (cur.allowLowOracleFloor ? { ...cur, allowLowOracleFloor: false } : cur));
    }
  }, [advDraft.action, advLowFloorAck.shouldReset]);

  // P2-2：离线或初始无块高时，一旦从独立快照或链上拿到有效块高，自动补填仍为空的 deadlineBlock（优先 independentSnap.blockNumber）
  const latestKnownHeadBlock = independentSnap?.blockNumber ?? oc?.blockNumber ?? state.lastBlockNumber ?? null;
  useEffect(() => {
    if (!latestKnownHeadBlock || latestKnownHeadBlock <= 0) return;
    const nextDeadline = String(latestKnownHeadBlock + 15);
    setEscapeDeadlineBlock(prev => (prev.trim() ? prev : nextDeadline));
    setAdvDraft(prev => (prev.deadlineBlock.trim() ? prev : { ...prev, deadlineBlock: nextDeadline }));
  }, [latestKnownHeadBlock]);

  // P1-19：快捷逃生卡与高级面板 ownerDeLoop 同步按当前 withdrawCollateral 与 minLoanOut 实时解码 routerData 并展示摘要/拦截原因
  const escapeWithdrawRawStr = parsedEscapeWithdraw?.ok ? parsedEscapeWithdraw.value : '';
  const escapeMinLoanRawStr = parsedEscapeMinLoan?.ok ? parsedEscapeMinLoan.value : '';
  useEffect(() => {
    const raw = escapeRouterData.trim();
    if (!raw || !vaultAddr) {
      setEscapeDecodeState({ status: 'idle' });
      return;
    }
    let alive = true;
    void import('../apyx-flash-loop-intent.ts').then(({ inspectOwnerDeLoopRouterData }) => {
      if (!alive) return;
      const res = inspectOwnerDeLoopRouterData({
        router: escapeRouterAddr,
        routerData: raw,
        vaultAddress: vaultAddr,
        collateralToken: effectiveCollateralToken,
        loanToken: effectiveLoanToken,
        adapterAddress: pinnedAdapterAddr,
        expectedAmountInRaw: escapeWithdrawRawStr ? BigInt(escapeWithdrawRawStr) : null,
        expectedMinOutRaw: escapeMinLoanRawStr ? BigInt(escapeMinLoanRawStr) : null,
      });
      if (!res.ok) {
        setEscapeDecodeState({ status: 'error', error: res.error });
      } else {
        setEscapeDecodeState({
          status: 'ok',
          summary: res.decoded.summary,
          dataHash: res.decoded.dataHash,
          intermediateHopsVerified: res.decoded.intermediateHopsVerified,
          zeroFeeSplitProven: res.decoded.zeroFeeSplitProven,
          provenChecks: res.decoded.provenChecks,
          unprovenAspects: res.decoded.unprovenAspects,
          unknownPools: res.decoded.unknownPools,
        });
      }
    }).catch(() => {
      if (alive) setEscapeDecodeState({ status: 'error', error: '本地解码路由器 calldata 失败' });
    });
    return () => { alive = false; };
  }, [
    escapeRouterAddr,
    escapeRouterData,
    vaultAddr,
    effectiveCollateralToken,
    effectiveLoanToken,
    pinnedAdapterAddr,
    escapeWithdrawRawStr,
    escapeMinLoanRawStr,
  ]);

  const advWithdrawRawStr = parsedAdvWithdraw?.ok ? parsedAdvWithdraw.value : '';
  const advMinLoanRawStr = parsedAdvMinLoan?.ok ? parsedAdvMinLoan.value : '';
  useEffect(() => {
    const raw = advDraft.routerData.trim();
    const targetVault = advDraft.vaultAddress.trim() || vaultAddr;
    if (advDraft.action !== 'ownerDeLoop' || !raw || !targetVault) {
      setAdvDecodeState({ status: 'idle' });
      return;
    }
    let alive = true;
    void import('../apyx-flash-loop-intent.ts').then(({ inspectOwnerDeLoopRouterData }) => {
      if (!alive) return;
      const res = inspectOwnerDeLoopRouterData({
        router: advDraft.routerAddress,
        routerData: raw,
        vaultAddress: targetVault,
        collateralToken: effectiveCollateralToken,
        loanToken: effectiveLoanToken,
        adapterAddress: pinnedAdapterAddr,
        expectedAmountInRaw: advWithdrawRawStr ? BigInt(advWithdrawRawStr) : null,
        expectedMinOutRaw: advMinLoanRawStr ? BigInt(advMinLoanRawStr) : null,
      });
      if (!res.ok) {
        setAdvDecodeState({ status: 'error', error: res.error });
      } else {
        setAdvDecodeState({
          status: 'ok',
          summary: res.decoded.summary,
          dataHash: res.decoded.dataHash,
          intermediateHopsVerified: res.decoded.intermediateHopsVerified,
          zeroFeeSplitProven: res.decoded.zeroFeeSplitProven,
          provenChecks: res.decoded.provenChecks,
          unprovenAspects: res.decoded.unprovenAspects,
          unknownPools: res.decoded.unknownPools,
        });
      }
    }).catch(() => {
      if (alive) setAdvDecodeState({ status: 'error', error: '本地解码路由器 calldata 失败' });
    });
    return () => { alive = false; };
  }, [
    advDraft.action,
    advDraft.routerAddress,
    advDraft.routerData,
    advDraft.vaultAddress,
    vaultAddr,
    effectiveCollateralToken,
    effectiveLoanToken,
    pinnedAdapterAddr,
    advWithdrawRawStr,
    advMinLoanRawStr,
  ]);

  return {
    acceptBtnTip,
    adapterAllowed,
    advDecodeState,
    advDraft,
    advDraftSeqRef,
    advError,
    advGuardSelected,
    advLowFloorAck,
    advOracleFloor,
    advPreview,
    advReply,
    advSafeExport,
    advSuggestOffline,
    anyPinnedFieldMismatch,
    applyPinProfileJson,
    binding,
    bindingMatches,
    bindingOperatorComplete,
    budgetAddDelta,
    budgetNewTarget,
    buildCurrentAdvRequest,
    busy,
    canSignAdvanced,
    canSignDeposit,
    canSignOwner,
    canToggleOffline,
    checklist,
    clearRpcEdit,
    clearWsRpcEdit,
    closeQuoteSelected,
    codeHashMismatchWithPin,
    colWithdrawAllMax,
    colWithdrawApy,
    colWithdrawTo,
    confirmBinding,
    consoleOpen,
    copiedTag,
    copyFundingAddress,
    curveNgAllowed,
    deLoopBlocker,
    depositAmount,
    displayCodeHash,
    displayOperatorAddr,
    displayOwnerAddr,
    displayPendingOwnerAddr,
    displayVaultAddr,
    effectiveBackendConflict,
    effectiveBudgetRaw,
    effectiveLoanDecimals,
    effectiveLoanSymbol,
    effectiveOffline,
    effectivePositionBorrowShares,
    effectivePositionCollateral,
    effectivePositionExists,
    escapeAckLowOracleFloor,
    escapeDeadlineBlock,
    escapeDecodeState,
    escapeLowFloorAck,
    escapeLowFloorBlocked,
    escapeMinUsdc,
    escapeOracleFloor,
    escapeOraclePreview,
    escapeRepayShares,
    escapeRouterAddr,
    escapeRouterData,
    escapeRouterUnknown,
    escapeWithdrawApy,
    executeOwnerAction,
    exportPreview,
    exportedCall,
    exportedPreview,
    fundingError,
    handleCopyTag,
    handleGenerateAdvanced,
    handleImportCloseQuote,
    handleQuickAddBudget,
    handleQuickDeposit,
    handleQuickEscapeDeLoop,
    handleQuickSetBudget,
    handleQuickSetRouter,
    handleQuickWithdraw,
    handleQuickWithdrawCollateral,
    handleRefreshIndependentSnapshot,
    handleResetWallet,
    handleUpdateRpc,
    handleVerifyReadOnlyRpc,
    hasIndependentOnchainCheck,
    hasPinnedBinding,
    indepCtrl,
    indepState,
    independentSnap,
    invalidateQuick,
    liveError,
    needsBindingConfirm,
    notice,
    oc,
    onClearBinding,
    onOfflineEmergencyChange,
    operatorAddrMismatch,
    ownerAddr,
    ownerAddrMismatch,
    ownerBtnTip,
    ownerMatches,
    pdAllowed,
    pinAdapterAddr,
    pinAdapterCodeHash,
    pinCodeHash,
    pinMarketId,
    pinOperator,
    pinOwner,
    pinProfileText,
    pinVault,
    pinnedAdapterAddr,
    pinnedMarket,
    ps,
    psAllowed,
    quickDraftSeq,
    readOnlyCheck,
    readOnlyError,
    readOnlyRpcUrl,
    recoveryError,
    rpcEditUrl,
    safeJsonExport,
    saveOfflineEmergencyBinding,
    serverAdapterAddr,
    serverOwnerAddr,
    setAdvError,
    setAdvGuardSelected,
    setAdvPreview,
    setAdvSuggestOffline,
    setBudgetAddDelta,
    setBudgetNewTarget,
    setClearRpcEdit,
    setClearWsRpcEdit,
    setColWithdrawAllMax,
    setColWithdrawApy,
    setColWithdrawTo,
    setConsoleOpen,
    setDepositAmount,
    setEscapeAckLowOracleFloor,
    setEscapeDeadlineBlock,
    setEscapeDecodeState,
    setEscapeMinUsdc,
    setEscapeRepayShares,
    setEscapeRouterAddr,
    setEscapeRouterData,
    setEscapeWithdrawApy,
    setExportedPreview,
    setIndepPendingOwner,
    setNotice,
    setPinAdapterAddr,
    setPinAdapterCodeHash,
    setPinCodeHash,
    setPinMarketId,
    setPinOperator,
    setPinOwner,
    setPinProfileText,
    setPinVault,
    setReadOnlyCheck,
    setReadOnlyRpcUrl,
    setRpcEditUrl,
    setWithdrawAll,
    setWithdrawAmount,
    setWithdrawAsset,
    setWithdrawTo,
    setWsRpcEditUrl,
    state,
    txTracker,
    unpauseError,
    unpinnedServerAdapter,
    updateAdvDraft,
    vaultAddr,
    vaultAddrMismatch,
    vs,
    w,
    walletSession,
    withdrawAll,
    withdrawAmount,
    withdrawAsset,
    withdrawTo,
    wsRpcEditUrl,
  };
}

export type FlashLoopConsoleController = ReturnType<typeof useFlashLoopConsole>;
