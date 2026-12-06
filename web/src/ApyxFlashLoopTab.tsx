// Apyx「apyUSD 循环贷」页签（#/apyx/flash-loop，R3）：
// - 顶部 4 格实况 KPI（金库 Morpho 抵押/负债/LTV/HF、Morpho 流动与借贷利率、保守锚防周末陈旧 CR 与折价、WS/Builder/统计）
// - 金库一键部署/绑定向导 + 极简冷钱包 Owner 操作台（EIP-6963 直签 + Safe Transaction Builder v1.0 JSON + UnlockReceipt 3–20 天解锁追踪）
// - ParaSwap V6.2 / Pendle V4 / Direct 三路实时比价预览 + 单块原子执行控制 + 策略参数乐观锁表单（L089）
// - 活动持仓处置、UnlockReceipt 凭证追踪表与单块交易/多 Builder 回执表 + 历史分页
// 严守 docs/frontend.md：禁止内联样式、禁止脚本与外链图标，全部沿用 tokens.css 与 .aster-desk .apyx-* 体系。
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  Circle,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  LoaderCircle,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  Route,
  Save,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Unlock,
  Wallet,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import {
  fmtCompactUsd,
  fmtDateTime,
  fmtFractionPct,
  fmtRatio,
  fmtUsdPrice,
} from './apyx-form.ts';
import {
  APYX_FLASH_LOOP_BASE,
  buildFlClaimUnlockRequest,
  buildFlOwnerDeLoopRequest,
  buildFlQuickDepositRequest,
  buildFlQuickWithdrawRequest,
  buildFlRouterToggleRequest,
  buildFlStartUnlockRequest,
  buildFlashLoopOwnerCalldataRequest,
  buildFlashLoopRpcPatch,
  buildFlashLoopSafeTxBuilderJson,
  computeRemainingShortQty,
  computeRouteSlippageBps,
  computeUnlockReceiptFeeInfo,
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  etherscanAddressUrl,
  etherscanTxUrl,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DEPLOY_REDEPLOY_AFTER_MS,
  FLASH_LOOP_OWNER_ACTIONS,
  FLASH_LOOP_POS_STATUS_LABELS,
  FLASH_LOOP_POS_STATUS_TONES,
  FLASH_LOOP_ROUTER_LABELS,
  FLASH_LOOP_ROUTER_SHORT,
  FLASH_LOOP_STATUS_LABELS,
  FLASH_LOOP_STATUS_TONES,
  FLASH_LOOP_SUBMIT_LABELS,
  FLASH_LOOP_TX_KIND_LABELS,
  FLASH_LOOP_TX_STATUS_LABELS,
  FLASH_LOOP_TX_STATUS_TONES,
  FLASH_LOOP_WATCHER_LABELS,
  FLASH_LOOP_WATCHER_TONES,
  flashLoopConfigToDraft,
  flashLoopDeLoopBlocker,
  flashLoopDeLoopConfirmText,
  flashLoopDeployBlocker,
  flashLoopDeployConfirmText,
  flashLoopEmergencyPauseConfirmText,
  flashLoopGuardSummary,
  flashLoopLiveStartBlocker,
  flashLoopLiveStartConfirmText,
  flashLoopManualTriggerConfirmText,
  flashLoopReadyChecklist,
  flashLoopResetRevertsConfirmText,
  formatBuilderHosts,
  formatFlashLoopCalldataJson,
  formatHealthFactor1e4,
  formatLtvBps,
  formatRawToken,
  generateRandomEthPrivateKey,
  guardDraftFromFlashLoopSerialized,
  hasFlashLoopLiveToClose,
  insecurePage,
  isZeroEthAddress,
  parseBuilderSummaryBadge,
  parseOptionalFiniteNumber,
  previewFlashLoopLeverage,
  rawToBigInt,
  rawToString,
  shortHex,
  validateFlashLoopBindDraft,
  validateFlashLoopConfigDraft,
  validateFlashLoopStageDraft,
  type FlashLoopConfigDraft,
  type FlashLoopGuardDraft,
  type FlashLoopHistoryView,
  type FlashLoopMode,
  type FlashLoopOwnerActionId,
  type FlashLoopOwnerCalldataDraft,
  type FlashLoopOwnerCalldataReply,
  type FlashLoopQuickWithdrawAsset,
  type FlashLoopQuoteSnapshot,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopSetupView,
  type FlashLoopStateView,
  type FlashLoopSubmitMode,
} from './apyx-flash-loop-form.ts';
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
  type DiscoveredBrowserWallet,
  type PendingBrowserTxRecord,
} from './eth-browser-wallet.ts';
import { Callout, TableEmpty } from './StateViews.tsx';

export interface ApyxFlashLoopTabProps {
  state: FlashLoopStateView;
  liveError: string | null;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
}

const FL_BROWSER_TX_NS = 'flash-loop';

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fallback below */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'visually-hidden';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消重试'));
      return;
    }
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new Error('已取消重试'));
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function GuardFieldsGrid({
  guard,
  onChange,
  disabled,
}: {
  guard: FlashLoopGuardDraft;
  onChange: (patch: Partial<FlashLoopGuardDraft>) => void;
  disabled?: boolean;
}) {
  return <div className="apyx-form-grid">
    <div className="apyx-field">
      <label>CR 预言机下限（0.10–1.05）</label>
      <input type="text" disabled={disabled} value={guard.minOracleCr} onChange={e => onChange({ minOracleCr: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>CR 预言机上限（≤ 1.05）</label>
      <input type="text" disabled={disabled} value={guard.maxOracleCr} onChange={e => onChange({ maxOracleCr: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>预言机陈旧上限（秒，3600–1209600）</label>
      <input type="text" disabled={disabled} value={guard.maxOracleStaleSec} onChange={e => onChange({ maxOracleStaleSec: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>Owner 最高买价（apx 等效 USD）</label>
      <input type="text" disabled={disabled} value={guard.ownerMaxBuyPrice} onChange={e => onChange({ ownerMaxBuyPrice: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>最小买单折价（bps，800 = 8%）</label>
      <input type="text" disabled={disabled} value={guard.minBuyDiscountBps} onChange={e => onChange({ minBuyDiscountBps: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>链上 LTV 硬顶（bps，1000–8200）</label>
      <input type="text" disabled={disabled} value={guard.ownerMaxLtvBps} onChange={e => onChange({ ownerMaxLtvBps: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>总债务硬顶（USDC）</label>
      <input type="text" disabled={disabled} value={guard.ownerMaxTotalDebtUsdc} onChange={e => onChange({ ownerMaxTotalDebtUsdc: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>单笔自有本金硬顶（USDC）</label>
      <input type="text" disabled={disabled} value={guard.maxEquityPerTxUsdc} onChange={e => onChange({ maxEquityPerTxUsdc: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>单笔平仓补债上限（USDC）</label>
      <input type="text" disabled={disabled} value={guard.maxEquityTopUpPerTxUsdc} onChange={e => onChange({ maxEquityTopUpPerTxUsdc: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>Owner 最低卖价（apx 等效 USD）</label>
      <input type="text" disabled={disabled} value={guard.ownerMinSellPrice} onChange={e => onChange({ ownerMinSellPrice: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>平仓相对 CR 最低比例（bps）</label>
      <input type="text" disabled={disabled} value={guard.minSellCrRatioBps} onChange={e => onChange({ minSellCrRatioBps: e.target.value })} />
    </div>
    <div className="apyx-field">
      <label>apyUSD 兑换率上限（1–5）</label>
      <input type="text" disabled={disabled} value={guard.maxVaultRate} onChange={e => onChange({ maxVaultRate: e.target.value })} />
    </div>
    <label className="apyx-check">
      <input type="checkbox" disabled={disabled} checked={guard.allowOperatorDeLoop} onChange={e => onChange({ allowOperatorDeLoop: e.target.checked })} />
      <span>允许热钱包调用 executeDeLoop 平仓</span>
    </label>
    <label className="apyx-check">
      <input type="checkbox" disabled={disabled} checked={guard.allowParaswapRouter} onChange={e => onChange({ allowParaswapRouter: e.target.checked })} />
      <span>白名单开启 ParaSwap V6.2</span>
    </label>
    <label className="apyx-check">
      <input type="checkbox" disabled={disabled} checked={guard.allowPendleRouter} onChange={e => onChange({ allowPendleRouter: e.target.checked })} />
      <span>白名单开启 Pendle V4</span>
    </label>
  </div>;
}

// ---- 区块 2A：未配置时的「一键部署 ApyxFlashLoopVault / 绑定已有金库」向导 ----

function FlashLoopSetupSection({
  state,
  liveError,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: {
  state: FlashLoopStateView;
  liveError: string | null;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}) {
  const dialog = useDialogGuard();
  const setup = state.wallet.setup ?? null;
  const setupRef = useRef<FlashLoopSetupView | null>(setup);
  setupRef.current = setup;
  const liveErrorRef = useRef<string | null>(liveError);
  liveErrorRef.current = liveError;

  const [entryTab, setEntryTab] = useState<'deploy' | 'bind'>('deploy');
  // 第 1 步一键部署暂存表单
  const [ownerInput, setOwnerInput] = useState('');
  const [opPrivateKey, setOpPrivateKey] = useState('');
  const [generatedKeyFlag, setGeneratedKeyFlag] = useState(false);
  const [showGeneratedKey, setShowGeneratedKey] = useState(false);
  const [rpcUrl, setRpcUrl] = useState('');
  const [wsRpcUrl, setWsRpcUrl] = useState('');
  const [guard, setGuard] = useState<FlashLoopGuardDraft>(() => ({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT }));

  // 绑定已有金库表单
  const [bindVaultAddr, setBindVaultAddr] = useState('');
  const [bindOpPk, setBindOpPk] = useState('');
  const [bindOwner, setBindOwner] = useState('');
  const [bindRpcUrl, setBindRpcUrl] = useState('');
  const [bindWsRpcUrl, setBindWsRpcUrl] = useState('');

  // 第 2/3 步节点与浏览器钱包直签部署状态
  const [newRpcUrl, setNewRpcUrl] = useState('');
  const [clearStageRpc, setClearStageRpc] = useState(false);
  const [newWsRpcUrl, setNewWsRpcUrl] = useState('');
  const [clearStageWsRpc, setClearStageWsRpc] = useState(false);
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState('');
  const [pendingBrowserDeploy, setPendingBrowserDeploy] = useState<PendingBrowserTxRecord | null>(null);
  const [browserDeployStatus, setBrowserDeployStatus] = useState<{ txHash: string; text: string } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return discoverBrowserWallets(found => {
      setWallets(found);
      setSelectedWalletId(prev => (prev && found.some(w => w.id === prev) ? prev : (found[0]?.id ?? '')));
    });
  }, []);

  useEffect(() => () => {
    pollAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    if (!setup?.deploy) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [setup?.deploy?.hash, setup?.deploy?.at]);

  useEffect(() => {
    if (!setup || setup.deploy) {
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      return;
    }
    const saved = readPendingBrowserTx({ kind: 'deploy', operatorAddress: setup.operatorAddress }, FL_BROWSER_TX_NS);
    if (saved?.txHash) {
      setPendingBrowserDeploy(saved);
      setBrowserDeployStatus({
        txHash: saved.txHash,
        text: saved.contractAddress
          ? `检测到浏览器钱包已部署循环贷金库 ${shortHex(saved.contractAddress, 8, 6)}，尚未完成服务端绑定，请点「核验并接入合约」`
          : '检测到此前由浏览器钱包发出的部署交易，请先点「重查回执并接入」确认上链结果，切勿重复部署',
      });
    } else {
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
    }
  }, [setup?.operatorAddress, setup?.deploy]);

  const activeBrowserWallet = wallets.find(w => w.id === selectedWalletId) ?? wallets[0] ?? null;

  const handleCopyClick = async (tag: string, text: string) => {
    const ok = await onCopy(text);
    setCopiedKey(ok ? tag : `${tag}-fail`);
    window.setTimeout(() => setCopiedKey(cur => (cur === tag || cur === `${tag}-fail` ? null : cur)), 2_500);
  };

  const handleApiError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const adoptContractWithRetry = async (contractAddress: string, operatorAddress: string, signal: AbortSignal) => {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) throw new Error('已取消核验绑定');
      try {
        const adopted = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/vault/stage/adopt`, {
          body: { vaultAddress: contractAddress, confirmOperator: operatorAddress },
          timeoutMs: 25_000,
        });
        onCommit?.(adopted);
        return;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error;
        const retryable = error instanceof ApiError
          && ((error.status === 409 && error.code === 'vault_code_mismatch') || error.status === 502);
        if (!retryable || attempt >= maxAttempts) throw error;
        setBrowserDeployStatus(prev => prev ? {
          ...prev,
          text: `已上链（合约 ${shortHex(contractAddress, 8, 6)}），服务端节点同步中（第 ${attempt}/${maxAttempts} 次自动核验）…`,
        } : prev);
        await sleepAbortable(3_000, signal);
      }
    }
  };

  const handleReadOwnerFromWallet = async () => {
    if (!activeBrowserWallet || busyRef.current) return;
    setBusySync('read-wallet');
    setNotice(null);
    try {
      const conn = await connectBrowserWallet(activeBrowserWallet.provider);
      setOwnerInput(conn.address);
      setNotice({ tone: 'info', text: `已从 ${activeBrowserWallet.name} 读取冷钱包地址 ${shortHex(conn.address, 8, 6)}（绝不会接触冷钱包私钥）` });
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '读取浏览器钱包地址失败') });
    } finally {
      setBusySync(null);
    }
  };

  const handleGenerateKey = () => {
    try {
      const key = generateRandomEthPrivateKey();
      setOpPrivateKey(key);
      setGeneratedKeyFlag(true);
      setShowGeneratedKey(true);
      setNotice({
        tone: 'info',
        text: '已在浏览器本地生成新的专用循环贷 Operator 热私钥（仅允许调用 executeFlashLoop / executeDeLoop / emergencyPause，零提币权）。提交后页面自动清空。',
      });
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '生成私钥失败' });
    }
  };

  const handleStageSubmit = async () => {
    if (busyRef.current) return;
    const checked = validateFlashLoopStageDraft({
      expectedOwner: ownerInput,
      operatorPrivateKey: opPrivateKey,
      rpcUrl,
      wsRpcUrl,
      guard,
    });
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    setBusySync('stage');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/vault/stage`, {
        body: checked.payload,
        timeoutMs: 25_000,
      });
      onCommit?.(next);
      setOpPrivateKey('');
      setGeneratedKeyFlag(false);
      setShowGeneratedKey(false);
      setOwnerInput('');
      setRpcUrl('');
      setWsRpcUrl('');
      setNotice({
        tone: 'info',
        text: next.wallet.configured
          ? '检测到该热钱包已为你的冷钱包部署过标准 ApyxFlashLoopVault，已自动沿用并完成绑定（零部署 Gas）'
          : '配置已安全暂存（0o600）。下一步：向 Operator 转入少量 ETH 点「一键部署」，或直接用浏览器钱包部署。',
      });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '保存一键部署配置失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleBindSubmit = async () => {
    if (busyRef.current) return;
    const checked = validateFlashLoopBindDraft({
      vaultAddress: bindVaultAddr,
      operatorPrivateKey: bindOpPk,
      expectedOwner: bindOwner,
      rpcUrl: bindRpcUrl,
      wsRpcUrl: bindWsRpcUrl,
    });
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    setBusySync('bind');
    setNotice(null);
    try {
      const bound = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/setup`, {
        body: checked.payload,
        timeoutMs: 25_000,
      });
      onCommit?.(bound);
      setBindOpPk('');
      setBindVaultAddr('');
      setBindOwner('');
      setBindRpcUrl('');
      setBindWsRpcUrl('');
      setNotice({ tone: 'info', text: '已绑定 ApyxFlashLoopVault 循环贷金库并落盘专用 Operator 热私钥（0o600），资金与解杠杆权限仍由冷钱包 Owner 独占' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '绑定循环贷金库失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleOperatorDeploy = async () => {
    const snap = setupRef.current;
    if (!snap || busyRef.current) return;
    const blocker = flashLoopDeployBlocker(snap, Date.now(), liveErrorRef.current);
    if (blocker) {
      setNotice({ tone: 'warning', text: blocker });
      return;
    }
    const extraWarn = pendingBrowserDeploy
      ? `\n\n注意：检测到此前曾通过浏览器钱包发出部署交易 ${shortHex(pendingBrowserDeploy.txHash, 10, 6)}，请优先点击上方「核验并接入合约 / 重查回执并接入」，避免重复部署浪费 Gas。`
      : '';
    const snapGuardJson = JSON.stringify(snap.guardConfig);
    const ok = await dialog.confirm(`${flashLoopDeployConfirmText(snap)}${extraWarn}`, {
      title: snap.deploy ? '同 Nonce 加价重发部署' : '一键部署 ApyxFlashLoopVault 金库',
      confirmLabel: snap.deploy ? '确认加价重发' : '确认一键部署',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const latest = setupRef.current;
    if (
      !latest
      || latest.operatorAddress !== snap.operatorAddress
      || latest.expectedOwner !== snap.expectedOwner
      || latest.rpcHost !== snap.rpcHost
      || JSON.stringify(latest.guardConfig) !== snapGuardJson
      || (latest.deploy?.hash ?? null) !== (snap.deploy?.hash ?? null)
      || flashLoopDeployBlocker(latest, Date.now(), liveErrorRef.current) !== null
    ) {
      setNotice({ tone: 'warning', text: '确认期间部署状态、护栏、节点或余额已变化，已中止发送，请重新核对' });
      return;
    }

    setBusySync('deploy');
    setNotice(null);
    try {
      const prevHash = latest.deploy?.hash ?? null;
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-vault-deploy',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/vault/deploy`), {
          body: { requestId, confirmOperator: latest.operatorAddress },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply =>
            reply.wallet.configured
            || Boolean(
              reply.wallet.setup?.operatorAddress === latest.operatorAddress
              && reply.wallet.setup.deploy
              && reply.wallet.setup.deploy.hash !== prevHash,
            ),
        },
      );
      if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      } else if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: 'ApyxFlashLoopVault 主网部署交易已广播，上链核验通过后本页将自动进入金库就绪态' });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '发起一键部署交易失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleBrowserWalletDeploy = async () => {
    const snap = setupRef.current;
    if (!snap || snap.deploy || !activeBrowserWallet || busyRef.current) return;
    setBusySync('browser-deploy');
    setNotice(null);
    try {
      let conn = await connectBrowserWallet(activeBrowserWallet.provider);
      if (!conn.isMainnet) {
        await switchToEthereumMainnet(activeBrowserWallet.provider);
        conn = await connectBrowserWallet(activeBrowserWallet.provider);
      }
      if (conn.address === snap.operatorAddress) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包或独立钱包');
      }
      const reply = await api<FlashLoopOwnerCalldataReply>(`${APYX_FLASH_LOOP_BASE}/vault/owner-calldata`, {
        body: {
          action: 'deploy',
          owner: snap.expectedOwner,
          operator: snap.operatorAddress,
          guardConfig: snap.guardConfig,
        },
        timeoutMs: 15_000,
      });

      const snapGuardJson = JSON.stringify(snap.guardConfig);
      const ok = await dialog.confirm(
        [
          `确认使用浏览器钱包（${activeBrowserWallet.name} · ${conn.address}）直接在以太坊主网部署 ApyxFlashLoopVault？`,
          `冷钱包 Owner：${snap.expectedOwner}`,
          `代理 Operator：${snap.operatorAddress}`,
          `链上护栏：${flashLoopGuardSummary(snap.guardConfig)}`,
          '部署 Gas 由当前浏览器钱包支付，上链后页面将自动核验并绑定金库。',
        ].join('\n'),
        { title: '用浏览器钱包部署循环贷金库', confirmLabel: '唤起钱包签名部署', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;
      const latest = setupRef.current;
      if (
        !latest
        || latest.operatorAddress !== snap.operatorAddress
        || latest.expectedOwner !== snap.expectedOwner
        || latest.deploy
        || JSON.stringify(latest.guardConfig) !== snapGuardJson
      ) {
        setNotice({ tone: 'warning', text: '确认期间部署向导配置或护栏已变更，已中止签名，请重新核对' });
        return;
      }

      const sent = await sendBrowserTx(activeBrowserWallet.provider, {
        expectedFrom: conn.address,
        rejectFrom: latest.operatorAddress,
        to: null,
        data: reply.data,
      });
      const rec: PendingBrowserTxRecord = {
        txHash: sent.txHash,
        kind: 'deploy',
        label: '部署 ApyxFlashLoopVault',
        from: sent.from,
        startedAt: Date.now(),
        operatorAddress: latest.operatorAddress,
      };
      savePendingBrowserTx(rec, FL_BROWSER_TX_NS);
      setPendingBrowserDeploy(rec);
      setBrowserDeployStatus({ txHash: sent.txHash, text: '部署交易已广播，等待以太坊主网打包确认…' });

      pollAbortRef.current?.abort();
      const ctrl = new AbortController();
      pollAbortRef.current = ctrl;
      const receipt = await waitForBrowserTxReceipt(activeBrowserWallet.provider, sent.txHash, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (receipt.status !== 'confirmed' || !receipt.contractAddress) {
        clearPendingBrowserTx(FL_BROWSER_TX_NS);
        setPendingBrowserDeploy(null);
        setBrowserDeployStatus(null);
        setNotice({ tone: 'error', text: '浏览器钱包部署交易在链上回滚或未返回新合约地址，请检查 Etherscan' });
        return;
      }
      const confirmedRec: PendingBrowserTxRecord = { ...rec, contractAddress: receipt.contractAddress };
      savePendingBrowserTx(confirmedRec, FL_BROWSER_TX_NS);
      setPendingBrowserDeploy(confirmedRec);
      setBrowserDeployStatus({ txHash: sent.txHash, text: `已上链（合约 ${shortHex(receipt.contractAddress, 8, 6)}），正在服务端核验字节码并绑定…` });
      await adoptContractWithRetry(receipt.contractAddress, latest.operatorAddress, ctrl.signal);
      clearPendingBrowserTx(FL_BROWSER_TX_NS);
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      setNotice({ tone: 'info', text: `ApyxFlashLoopVault（${receipt.contractAddress}）核验通过并已完成接入！` });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '浏览器钱包部署失败') });
    } finally {
      setBusySync(null);
    }
  };

  const handleRecoverBrowserDeploy = async () => {
    const snap = setupRef.current;
    if (!snap || !pendingBrowserDeploy || busyRef.current) return;
    setBusySync('recover-browser-deploy');
    setNotice(null);
    pollAbortRef.current?.abort();
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    try {
      let contractAddress = pendingBrowserDeploy.contractAddress ?? null;
      if (!contractAddress) {
        if (!activeBrowserWallet) throw new Error('未检测到浏览器钱包插件，请在钱包核对合约地址后使用「绑定已有循环贷金库」');
        if (!pendingBrowserDeploy.txHash) throw new Error('未记录到原部署交易哈希，请在钱包活动记录核对后再绑定');
        const receipt = await fetchBrowserTxReceiptOnce(activeBrowserWallet.provider, pendingBrowserDeploy.txHash, { signal: ctrl.signal });
        if (!receipt) {
          setNotice({ tone: 'info', text: '交易仍在主网等待打包确认，请稍后再试' });
          return;
        }
        if (receipt.status !== 'confirmed' || !receipt.contractAddress) {
          clearPendingBrowserTx(FL_BROWSER_TX_NS);
          setPendingBrowserDeploy(null);
          setBrowserDeployStatus(null);
          setNotice({ tone: 'error', text: '原部署交易已回滚或未产生合约地址，已清除跟踪' });
          return;
        }
        contractAddress = receipt.contractAddress;
        const updated = { ...pendingBrowserDeploy, contractAddress };
        savePendingBrowserTx(updated, FL_BROWSER_TX_NS);
        setPendingBrowserDeploy(updated);
      }
      await adoptContractWithRetry(contractAddress, snap.operatorAddress, ctrl.signal);
      clearPendingBrowserTx(FL_BROWSER_TX_NS);
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      setNotice({ tone: 'info', text: `ApyxFlashLoopVault（${contractAddress}）核验通过并已完成接入！` });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '核验并接入浏览器部署合约失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleUpdateStageRpc = async () => {
    if (!setupRef.current || busyRef.current) return;
    const patched = buildFlashLoopRpcPatch({
      rpcUrl: newRpcUrl,
      clearRpc: clearStageRpc,
      wsRpcUrl: newWsRpcUrl,
      clearWsRpc: clearStageWsRpc,
    });
    if (!patched.ok) {
      setNotice({ tone: 'error', text: patched.error });
      return;
    }
    setBusySync('rpc');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/vault/stage/rpc`, {
        body: patched.body,
        timeoutMs: 25_000,
      });
      onCommit?.(next);
      setNewRpcUrl('');
      setClearStageRpc(false);
      setNewWsRpcUrl('');
      setClearStageWsRpc(false);
      setNotice({ tone: 'info', text: '部署向导主网节点已更新' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '更新部署节点失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleResetStage = async () => {
    const snap = setupRef.current;
    if (!snap || busyRef.current) return;
    const ok = await dialog.confirm(
      snap.deploy
        ? `当前部署交易 ${shortHex(snap.deploy.hash, 10, 6)} 仍在等待确认。确认取消向导并删除暂存热私钥？`
        : `确认取消循环贷金库一键部署向导并删除暂存的 Operator 热私钥（${snap.operatorAddress}）？`,
      { title: '取消部署向导', confirmLabel: '确认取消', cancelLabel: '继续部署', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const latest = setupRef.current;
    if (!latest || latest.operatorAddress !== snap.operatorAddress) return;
    setBusySync('reset');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/vault/stage/reset`, { body: { confirm: latest.operatorAddress }, timeoutMs: 15_000 });
      onCommit?.(next);
      clearPendingBrowserTx(FL_BROWSER_TX_NS);
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      setNotice({ tone: 'info', text: '已取消循环贷部署向导并清除暂存热私钥' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '取消部署向导失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 第 2 / 3 步：已暂存，等待部署上链 ----
  if (setup) {
    const blocker = flashLoopDeployBlocker(setup, nowTick, liveError);
    const isDeploying = setup.stage === 'deploying' && setup.deploy !== null;
    const canRetry = Boolean(setup.deploy && nowTick - setup.deploy.at >= FLASH_LOOP_DEPLOY_REDEPLOY_AFTER_MS);
    const estFeeText = setup.estDeployFeeWei
      ? `约 ${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH${setup.gasEstimated ? '' : '（参考估值）'}`
      : '估算中…';

    return <section className="apyx-card" aria-label="ApyxFlashLoopVault 一键部署向导">
      <div className="apyx-card-head">
        <h3><Rocket size={15} aria-hidden="true" /> {isDeploying ? '第 3 步：等待 ApyxFlashLoopVault 上链核验' : '第 2 步：一键部署 ApyxFlashLoopVault 金库'}</h3>
        <span className={`apyx-pill ${isDeploying ? 'warn' : 'info'}`}>{isDeploying ? '主网确认中' : '等待部署'}</span>
      </div>

      <ol className="apyx-stepper" aria-label="循环贷金库部署进度">
        <li className="done"><CheckCircle2 size={14} aria-hidden="true" /> 1. 冷热地址与护栏已暂存</li>
        <li className={isDeploying ? 'done' : 'active'}>{isDeploying ? <CheckCircle2 size={14} aria-hidden="true" /> : null} 2. 一键部署循环贷金库</li>
        <li className={isDeploying ? 'active' : ''}>3. 上链核验并转入 USDC 本金</li>
      </ol>

      {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
      {setup.deployError ? <Callout tone="warning">{setup.deployError}</Callout> : null}
      {setup.rpcError ? <Callout tone="warning">主网节点读取失败：{setup.rpcError}</Callout> : null}
      {browserDeployStatus ? (
        <Callout tone="info">
          <div>
            {browserDeployStatus.text}{' '}
            <a href={etherscanTxUrl(browserDeployStatus.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
              查看交易 {shortHex(browserDeployStatus.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" />
            </a>
          </div>
          {pendingBrowserDeploy ? (
            <div className="apyx-btn-row">
              <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void handleRecoverBrowserDeploy()}>
                {busy === 'recover-browser-deploy' ? '核验中…' : (pendingBrowserDeploy.contractAddress ? '核验并接入合约' : '重查回执并接入')}
              </button>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null}
                onClick={() => {
                  clearPendingBrowserTx(FL_BROWSER_TX_NS);
                  setPendingBrowserDeploy(null);
                  setBrowserDeployStatus(null);
                }}
              >
                清除跟踪
              </button>
            </div>
          ) : null}
        </Callout>
      ) : null}

      <dl className="apyx-kv-grid">
        <div>
          <dt>Operator 热钱包地址（仅付 Gas / 零提币权）</dt>
          <dd className="apyx-mono apyx-inline-dd">
            <span>{setup.operatorAddress}</span>
            <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyClick('op', setup.operatorAddress)}>
              <Copy size={12} aria-hidden="true" /> {copiedKey === 'op' ? '已复制' : '复制'}
            </button>
            <a href={etherscanAddressUrl(setup.operatorAddress)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看 Operator">
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          </dd>
        </div>
        <div>
          <dt>Operator ETH 余额 / 预估部署上限</dt>
          <dd className="num">
            {setup.ethWei !== null ? `${formatRawToken(setup.ethWei, 18, 5)} ETH` : '读取中…'}
            <small className="apyx-cell-sub">预估上限：{estFeeText}{setup.nonce !== null ? ` · Nonce #${setup.nonce}` : ''}</small>
          </dd>
        </div>
        <div>
          <dt>冷钱包 Owner（资产/逃生/解锁独占）</dt>
          <dd className="apyx-mono apyx-inline-dd">
            <span>{setup.expectedOwner}</span>
            <a href={etherscanAddressUrl(setup.expectedOwner)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看 Owner">
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          </dd>
        </div>
        <div>
          <dt>链上护栏与主网节点</dt>
          <dd>
            {flashLoopGuardSummary(setup.guardConfig)}
            <small className="apyx-cell-sub">HTTP：{setup.rpcHost}{setup.wsRpcHost ? ` · WS：${setup.wsRpcHost}` : ''}</small>
          </dd>
        </div>
        {setup.deploy ? <>
          <div>
            <dt>部署交易哈希（Nonce #{setup.deploy.nonce}）</dt>
            <dd className="apyx-mono apyx-inline-dd">
              <a href={etherscanTxUrl(setup.deploy.hash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
                {shortHex(setup.deploy.hash, 12, 8)} <ExternalLink size={12} aria-hidden="true" />
              </a>
            </dd>
          </div>
          <div>
            <dt>预计金库合约地址（CREATE）</dt>
            <dd className="apyx-mono apyx-inline-dd">
              <span>{setup.deploy.expectedVaultAddress}</span>
              <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyClick('vault', setup.deploy!.expectedVaultAddress)}>
                <Copy size={12} aria-hidden="true" /> {copiedKey === 'vault' ? '已复制' : '复制'}
              </button>
            </dd>
          </div>
        </> : null}
      </dl>

      <div className="apyx-btn-row">
        {(!isDeploying || canRetry) ? (
          <button
            type="button"
            className="button primary"
            disabled={busy !== null || blocker !== null}
            title={blocker ?? undefined}
            onClick={() => void handleOperatorDeploy()}
          >
            {busy === 'deploy' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Rocket size={14} aria-hidden="true" />}
            <span>{isDeploying ? '同 Nonce 加价 25% 重发部署' : '一键部署 ApyxFlashLoopVault'}</span>
          </button>
        ) : null}
        {!isDeploying && wallets.length > 0 ? <>
          {wallets.length > 1 ? (
            <select className="apyx-wallet-select" aria-label="选择浏览器钱包" value={selectedWalletId} onChange={e => setSelectedWalletId(e.target.value)}>
              {wallets.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          ) : null}
          <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleBrowserWalletDeploy()}>
            <Wallet size={14} aria-hidden="true" />
            <span>{busy === 'browser-deploy' ? '等待钱包确认…' : `用 ${activeBrowserWallet?.name ?? '浏览器钱包'} 直接部署`}</span>
          </button>
        </> : null}
        <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void onRefresh()}>
          <RefreshCw size={14} aria-hidden="true" /> 刷新状态
        </button>
        <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleResetStage()}>
          <Trash2 size={14} aria-hidden="true" /> 取消向导
        </button>
      </div>

      {blocker ? <p className="apyx-ref-foot">{blocker}</p> : null}

      <details className="apyx-details">
        <summary><ChevronDown size={14} aria-hidden="true" /> <span>更换主网 HTTP / WS RPC 节点</span></summary>
        <div className="apyx-details-body">
          <div className="apyx-form-grid">
            <div className="apyx-field">
              <label>自定义主网 HTTP RPC（留空保持不变）</label>
              <input type="text" disabled={clearStageRpc} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." value={newRpcUrl} onChange={e => setNewRpcUrl(e.target.value)} />
              <label className="apyx-check">
                <input type="checkbox" checked={clearStageRpc} onChange={e => { setClearStageRpc(e.target.checked); if (e.target.checked) setNewRpcUrl(''); }} />
                <span>恢复默认公共 HTTP RPC</span>
              </label>
            </div>
            <div className="apyx-field">
              <label>低延迟 WebSocket RPC（留空保持不变，wss://）</label>
              <input type="text" disabled={clearStageWsRpc} placeholder="wss://eth-mainnet.g.alchemy.com/v2/..." value={newWsRpcUrl} onChange={e => setNewWsRpcUrl(e.target.value)} />
              <label className="apyx-check">
                <input type="checkbox" checked={clearStageWsRpc} onChange={e => { setClearStageWsRpc(e.target.checked); if (e.target.checked) setNewWsRpcUrl(''); }} />
                <span>清除低延迟 WS RPC</span>
              </label>
            </div>
          </div>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || (!newRpcUrl.trim() && !newWsRpcUrl.trim() && !clearStageRpc && !clearStageWsRpc)}
              onClick={() => void handleUpdateStageRpc()}
            >
              <Save size={14} aria-hidden="true" /> 更新节点
            </button>
          </div>
        </div>
      </details>
    </section>;
  }

  // ---- 第 1 步：未配置 -> 切换「一键部署新金库（推荐）」与「绑定已有循环贷金库」 ----
  const isInsecure = typeof window !== 'undefined' && insecurePage(window.location);

  return <section className="apyx-card" aria-label="配置 ApyxFlashLoopVault 循环贷金库">
    <div className="apyx-card-head">
      <div>
        <h3><ShieldCheck size={15} aria-hidden="true" /> 配置单块循环贷金库（ApyxFlashLoopVault 冷热分权）</h3>
        <p className="apyx-ref-foot">
          循环贷严格禁止裸 EOA：资金与解杠杆权限归冷钱包 Owner，服务器专用热私钥仅允许在链上白名单护栏内执行单块 <code>executeFlashLoop</code> / <code>executeDeLoop</code> / <code>emergencyPause</code>，绝无提币权。
        </p>
      </div>
      <div className="apyx-tabs" role="tablist" aria-label="金库配置方式">
        <button type="button" role="tab" aria-selected={entryTab === 'deploy'} className={`apyx-seg-btn${entryTab === 'deploy' ? ' active' : ''}`} onClick={() => setEntryTab('deploy')}>
          一键部署新金库（推荐）
        </button>
        <button type="button" role="tab" aria-selected={entryTab === 'bind'} className={`apyx-seg-btn${entryTab === 'bind' ? ' active' : ''}`} onClick={() => setEntryTab('bind')}>
          绑定已有循环贷金库
        </button>
      </div>
    </div>

    {isInsecure ? (
      <Callout tone="warning">
        当前页面通过非加密 HTTP 访问，提交私钥前建议改用 HTTPS、本机回环或 Tailscale 加密链路。
      </Callout>
    ) : null}
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}

    {entryTab === 'deploy' ? (
      <div className="apyx-stack">
        <ol className="apyx-stepper" aria-label="部署步骤说明">
          <li className="active">1. 填冷钱包 Owner 与热私钥</li>
          <li>2. 一键部署循环贷金库</li>
          <li>3. 冷钱包转入 USDC 即可开跑</li>
        </ol>

        <div className="apyx-form-grid">
          <div className="apyx-field apyx-field-span-2">
            <div className="apyx-label-row">
              <label htmlFor="fl-stage-owner">冷钱包 Owner 地址（硬件钱包 / Safe 多签，独占资产与提币权）</label>
              {wallets.length > 0 ? (
                <div className="apyx-btn-row">
                  {wallets.length > 1 ? (
                    <select className="apyx-wallet-select" aria-label="选择钱包读取地址" value={selectedWalletId} onChange={e => setSelectedWalletId(e.target.value)}>
                      {wallets.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </select>
                  ) : null}
                  <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void handleReadOwnerFromWallet()}>
                    <Wallet size={12} aria-hidden="true" /> 从 {activeBrowserWallet?.name ?? '钱包'} 读取
                  </button>
                </div>
              ) : null}
            </div>
            <input
              id="fl-stage-owner"
              type="text"
              placeholder="0x...（你的冷钱包或 Safe 地址）"
              value={ownerInput}
              onChange={e => setOwnerInput(e.target.value)}
            />
          </div>

          <div className="apyx-field apyx-field-span-2">
            <div className="apyx-label-row">
              <label htmlFor="fl-stage-pk">专用 Operator 代理热私钥（须独立于 ASTER / MEV / CoW 热钱包）</label>
              <div className="apyx-btn-row">
                <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={handleGenerateKey}>
                  <Sparkles size={12} aria-hidden="true" /> 一键生成新热私钥
                </button>
                {generatedKeyFlag && opPrivateKey ? <>
                  <button type="button" className="apyx-seg-btn" onClick={() => setShowGeneratedKey(v => !v)}>
                    {showGeneratedKey ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />} {showGeneratedKey ? '隐藏' : '查看'}
                  </button>
                  <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyClick('genpk', opPrivateKey)}>
                    <Copy size={12} aria-hidden="true" /> {copiedKey === 'genpk' ? '已复制' : '复制备份'}
                  </button>
                </> : null}
              </div>
            </div>
            <input
              id="fl-stage-pk"
              type={showGeneratedKey ? 'text' : 'password'}
              autoComplete="off"
              placeholder="0x + 64 位十六进制私钥（点击右上角即可本地随机生成）"
              value={opPrivateKey}
              onChange={e => {
                setOpPrivateKey(e.target.value);
                setGeneratedKeyFlag(false);
                setShowGeneratedKey(false);
              }}
            />
          </div>
        </div>

        <details className="apyx-details">
          <summary>
            <ChevronDown size={14} aria-hidden="true" />
            <span>高级链上护栏与自定义 RPC（默认已预填安全参数：LTV ≤ 68% · 总债 ≤ $50k · 买折价 ≥ 8% · ParaSwap+Pendle 开）</span>
          </summary>
          <div className="apyx-details-body">
            <div className="apyx-form-grid">
              <div className="apyx-field">
                <label>自定义主网 HTTP RPC（可选）</label>
                <input type="text" placeholder="https://..." value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} />
              </div>
              <div className="apyx-field">
                <label>低延迟 WebSocket RPC（可选，wss://）</label>
                <input type="text" placeholder="wss://..." value={wsRpcUrl} onChange={e => setWsRpcUrl(e.target.value)} />
              </div>
            </div>
            <GuardFieldsGrid guard={guard} onChange={patch => setGuard(prev => ({ ...prev, ...patch }))} disabled={busy !== null} />
          </div>
        </details>

        <div className="apyx-btn-row">
          <button type="button" className="button primary" disabled={busy !== null} onClick={() => void handleStageSubmit()}>
            <KeyRound size={14} aria-hidden="true" />
            <span>{busy === 'stage' ? '保存暂存中…' : '保存并进入第 2 步部署'}</span>
          </button>
        </div>
      </div>
    ) : (
      <div className="apyx-stack">
        <div className="apyx-form-grid">
          <div className="apyx-field">
            <label htmlFor="fl-bind-vault">ApyxFlashLoopVault 合约地址</label>
            <input id="fl-bind-vault" type="text" placeholder="0x..." value={bindVaultAddr} onChange={e => setBindVaultAddr(e.target.value)} />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-pk">Operator 专用代理热私钥</label>
            <input id="fl-bind-pk" type="password" autoComplete="off" placeholder="0x + 64 位十六进制" value={bindOpPk} onChange={e => setBindOpPk(e.target.value)} />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-owner">预期冷钱包 Owner（可选，核对冷热分权）</label>
            <input id="fl-bind-owner" type="text" placeholder="0x..." value={bindOwner} onChange={e => setBindOwner(e.target.value)} />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-rpc">自定义主网 HTTP RPC（可选）</label>
            <input id="fl-bind-rpc" type="text" placeholder="https://..." value={bindRpcUrl} onChange={e => setBindRpcUrl(e.target.value)} />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-ws">低延迟 WebSocket RPC（可选，wss://）</label>
            <input id="fl-bind-ws" type="text" placeholder="wss://..." value={bindWsRpcUrl} onChange={e => setBindWsRpcUrl(e.target.value)} />
          </div>
        </div>
        <div className="apyx-btn-row">
          <button type="button" className="button primary" disabled={busy !== null} onClick={() => void handleBindSubmit()}>
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{busy === 'bind' ? '绑定校验中…' : '核验并绑定已有循环贷金库'}</span>
          </button>
        </div>
      </div>
    )}
  </section>;
}

// ---- 区块 2B：已配置时的「极简冷钱包 Owner 操作台」（直签 + Safe JSON + 6 高频卡 + 18 项折叠高级工具） ----

function FlashLoopOwnerConsole({
  state,
  claimTokenIdSeed,
  onClearClaimSeed,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: {
  state: FlashLoopStateView;
  claimTokenIdSeed: string | null;
  onClearClaimSeed: () => void;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;

  const w = state.wallet;
  const oc = w.onchain;
  const vs = oc?.vaultState ?? null;
  const ps = oc?.positionState ?? null;
  const vaultAddr = w.vaultAddress ?? '';
  const ownerAddr = vs?.owner ?? w.expectedOwner ?? '';
  const pendingOwnerAddr = vs?.pendingOwner && !isZeroEthAddress(vs.pendingOwner) ? vs.pendingOwner : '';
  const checklist = flashLoopReadyChecklist(state);
  const [consoleOpen, setConsoleOpen] = useState<boolean>(() => !checklist.allDone || Boolean(vs?.paused));
  const prevPausedRef = useRef<boolean>(Boolean(vs?.paused));

  // 浏览器钱包连接与交易跟踪
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState('');
  const [walletConn, setWalletConn] = useState<BrowserWalletConnection | null>(null);
  const [pendingTx, setPendingTx] = useState<{ txHash: string; label: string; status: 'pending' | 'confirmed' | 'reverted' } | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const checkAbortRef = useRef<AbortController | null>(null);

  // 6 张高频极简操作卡状态
  const [depositAmount, setDepositAmount] = useState(() => String(state.config.equityPerTradeUsdc));
  const [withdrawAsset, setWithdrawAsset] = useState<FlashLoopQuickWithdrawAsset>('USDC');
  const [withdrawAll, setWithdrawAll] = useState(true);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawTo, setWithdrawTo] = useState(() => ownerAddr);

  const [routerParaswap, setRouterParaswap] = useState<boolean>(() => vs?.allowParaswapRouter ?? true);
  const [routerPendle, setRouterPendle] = useState<boolean>(() => vs?.allowPendleRouter ?? true);
  const routerDirtyRef = useRef(false);

  const [escapeRepayShares, setEscapeRepayShares] = useState('');
  const [escapeWithdrawApy, setEscapeWithdrawApy] = useState('');
  const [escapeMinUsdc, setEscapeMinUsdc] = useState('0');
  const [escapeRouter, setEscapeRouter] = useState<FlashLoopRouterMode>('direct');
  const [escapeRouterData, setEscapeRouterData] = useState('0x');
  const [escapeDeadlineBlock, setEscapeDeadlineBlock] = useState(() => String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15));

  const [unlockAmount, setUnlockAmount] = useState('');
  const [claimTokenId, setClaimTokenId] = useState('');
  const [claimReceiver, setClaimReceiver] = useState(() => ownerAddr);

  // 更换 RPC 节点
  const [rpcEditUrl, setRpcEditUrl] = useState('');
  const [clearRpcEdit, setClearRpcEdit] = useState(false);
  const [wsRpcEditUrl, setWsRpcEditUrl] = useState('');
  const [clearWsRpcEdit, setClearWsRpcEdit] = useState(false);

  // Safe JSON / Calldata 导出结果
  const [exportedCall, setExportedCall] = useState<FlashLoopOwnerCalldataReply | null>(null);

  // 高级 18 项原始 Calldata 工具状态（带代次防异步覆写）
  const [advDraft, setAdvDraft] = useState<FlashLoopOwnerCalldataDraft>(() => ({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    owner: ownerAddr,
    operator: w.operatorAddress ?? '',
    newOperator: '',
    newOwner: '',
    depositUsdcAmount: String(state.config.equityPerTradeUsdc),
    allowParaswap: vs?.allowParaswapRouter ?? true,
    allowPendle: vs?.allowPendleRouter ?? true,
    repayAssetsUsdc: '1000',
    repayShares: '',
    repayBy: 'assets',
    allowZeroRepay: false,
    withdrawCollateralApy: '100',
    minUsdcOut: '0',
    routerMode: 'direct',
    routerData: '0x',
    deadlineBlock: String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15),
    unlockApyAmount: '100',
    unlockTokenId: '1',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    guard: guardDraftFromFlashLoopSerialized(vs),
  }));
  const [advReply, setAdvReply] = useState<FlashLoopOwnerCalldataReply | null>(null);
  const [advError, setAdvError] = useState<string | null>(null);
  const advDraftSeqRef = useRef(0);
  const advGuardDirtyRef = useRef(false);
  const lastSyncRef = useRef({ vaultAddr, ownerAddr, opAddr: w.operatorAddress ?? '', guardSynced: Boolean(vs) });

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  useEffect(() => {
    const isPaused = Boolean(vs?.paused);
    if (!prevPausedRef.current && isPaused) {
      setConsoleOpen(true);
    }
    prevPausedRef.current = isPaused;
  }, [vs?.paused]);

  useEffect(() => {
    if (claimTokenIdSeed) {
      setClaimTokenId(claimTokenIdSeed);
      setExportedCall(null);
      setConsoleOpen(true);
      onClearClaimSeed();
    }
  }, [claimTokenIdSeed, onClearClaimSeed]);

  useEffect(() => {
    if (vs && !routerDirtyRef.current) {
      setRouterParaswap(vs.allowParaswapRouter);
      setRouterPendle(vs.allowPendleRouter);
    }
  }, [vs?.allowParaswapRouter, vs?.allowPendleRouter]);

  useEffect(() => {
    return discoverBrowserWallets(found => {
      setWallets(found);
      setSelectedWalletId(prev => (prev && found.some(item => item.id === prev) ? prev : (found[0]?.id ?? '')));
    });
  }, []);

  const activeWallet = wallets.find(item => item.id === selectedWalletId) ?? wallets[0] ?? null;

  useEffect(() => {
    setWalletConn(null);
    if (!activeWallet) return;
    let alive = true;
    const sync = () => {
      void readBrowserWalletState(activeWallet.provider).then(conn => {
        if (alive) setWalletConn(conn);
      }).catch(() => {
        if (alive) setWalletConn(null);
      });
    };
    sync();
    activeWallet.provider.on?.('accountsChanged', sync);
    activeWallet.provider.on?.('chainChanged', sync);
    return () => {
      alive = false;
      activeWallet.provider.removeListener?.('accountsChanged', sync);
      activeWallet.provider.removeListener?.('chainChanged', sync);
    };
  }, [activeWallet]);

  useEffect(() => {
    const prev = lastSyncRef.current;
    const opAddr = w.operatorAddress ?? '';
    const vaultChanged = vaultAddr !== prev.vaultAddr;
    const identityChanged = vaultChanged || ownerAddr !== prev.ownerAddr || opAddr !== prev.opAddr;
    if (vaultChanged) {
      advGuardDirtyRef.current = false;
      routerDirtyRef.current = false;
    }
    if (identityChanged) {
      advDraftSeqRef.current += 1;
      setExportedCall(null);
      setAdvReply(null);
      setAdvError(null);
    }
    if (ownerAddr) {
      setWithdrawTo(cur => (!cur || cur === prev.ownerAddr ? ownerAddr : cur));
      setClaimReceiver(cur => (!cur || cur === prev.ownerAddr ? ownerAddr : cur));
    }
    const needGuard = (!prev.guardSynced || vaultChanged) && Boolean(vs) && !advGuardDirtyRef.current;
    setAdvDraft(cur => ({
      ...cur,
      vaultAddress: !cur.vaultAddress || cur.vaultAddress === prev.vaultAddr ? vaultAddr : cur.vaultAddress,
      owner: !cur.owner || cur.owner === prev.ownerAddr ? ownerAddr : cur.owner,
      operator: !cur.operator || cur.operator === prev.opAddr ? opAddr : cur.operator,
      to: !cur.to || cur.to === prev.ownerAddr ? ownerAddr : cur.to,
      ...(needGuard && vs ? { guard: guardDraftFromFlashLoopSerialized(vs) } : {}),
    }));
    lastSyncRef.current = { vaultAddr, ownerAddr, opAddr, guardSynced: prev.guardSynced || Boolean(vs) };
  }, [vaultAddr, ownerAddr, w.operatorAddress, vs]);

  useEffect(() => {
    const saved = vaultAddr ? readPendingBrowserTx({ kind: 'owner_action', vaultAddress: vaultAddr }, FL_BROWSER_TX_NS) : null;
    setPendingTx(saved?.txHash ? { txHash: saved.txHash, label: saved.label, status: 'pending' } : null);
    return () => {
      pollAbortRef.current?.abort();
      checkAbortRef.current?.abort();
    };
  }, [vaultAddr]);

  const updateAdvDraft = (
    patch: Partial<FlashLoopOwnerCalldataDraft> | ((prev: FlashLoopOwnerCalldataDraft) => FlashLoopOwnerCalldataDraft),
  ) => {
    advDraftSeqRef.current += 1;
    setAdvDraft(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }));
    setAdvReply(null);
    setAdvError(null);
  };

  const handleCopyTag = async (tag: string, text: string) => {
    const ok = await onCopy(text);
    setCopiedTag(ok ? tag : `${tag}-fail`);
    window.setTimeout(() => setCopiedTag(cur => (cur === tag || cur === `${tag}-fail` ? null : cur)), 2_500);
  };

  const checkPendingTxReceipt = async (silent = false) => {
    const snapVault = stateRef.current.wallet.vaultAddress ?? '';
    if (!pendingTx || pendingTx.status !== 'pending' || !activeWallet || busyRef.current) return;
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
        if (!silent) setNotice({ tone: 'info', text: '交易仍在主网等待打包确认，请稍后再查' });
        return;
      }
      clearPendingBrowserTx(FL_BROWSER_TX_NS);
      setPendingTx({ txHash: txHashSnap, label: labelSnap, status: receipt.status });
      setNotice({
        tone: receipt.status === 'confirmed' ? 'info' : 'error',
        text: receipt.status === 'confirmed'
          ? `「${labelSnap}」已上链确认（区块 #${receipt.blockNumber ?? '—'}），金库状态已刷新`
          : `「${labelSnap}」在链上回滚（reverted），请核对 Etherscan`,
      });
      await onRefresh();
    } catch (error) {
      if (!silent && !ctrl.signal.aborted) {
        setNotice({ tone: 'warning', text: formatBrowserWalletError(error, '查询主网回执失败') });
      }
    } finally {
      if (!silent) setBusySync(null);
    }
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
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '连接钱包失败') });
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

  const fetchCalldata = async (body: Record<string, unknown>): Promise<FlashLoopOwnerCalldataReply | null> => {
    try {
      return await api<FlashLoopOwnerCalldataReply>(`${APYX_FLASH_LOOP_BASE}/vault/owner-calldata`, {
        body,
        timeoutMs: 15_000,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return null;
      }
      throw error;
    }
  };

  const executeOwnerAction = async (
    key: string,
    body: Record<string, unknown>,
    mode: 'wallet' | 'safe',
    opts: {
      allowAnySender?: boolean;
      requirePendingOwner?: boolean;
      rejectAddresses?: readonly (string | null | undefined)[];
      title: string;
    },
  ) => {
    if (busyRef.current) return;
    setBusySync(key);
    setNotice(null);
    const snapW = stateRef.current.wallet;
    const snapVs = snapW.onchain?.vaultState;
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
      return curW.configured
        && curW.vaultAddress === snapId.vaultAddress
        && (curVs?.owner ?? null) === snapId.owner
        && curPending === snapId.pendingOwner;
    };

    try {
      const reply = await fetchCalldata(body);
      if (!reply || !dialog.isAlive()) return;
      if (mode === 'safe') {
        if (!isSameIdentity()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权已变更，请核对后重新导出' });
          return;
        }
        setExportedCall(reply);
        setNotice({ tone: 'info', text: `已生成「${opts.title}」离线载荷，可直接下载 Safe Transaction Builder v1.0 JSON 或复制 Calldata` });
        return;
      }

      if (!activeWallet) throw new Error('未检测到浏览器钱包插件，请改用「导出 Safe JSON」');
      let conn = await connectBrowserWallet(activeWallet.provider);
      if (!conn.isMainnet) {
        await switchToEthereumMainnet(activeWallet.provider);
        conn = await connectBrowserWallet(activeWallet.provider);
      }
      setWalletConn(conn);

      let requiredFrom: string | null = null;
      if (opts.requirePendingOwner) {
        if (!snapId.pendingOwner) throw new Error('链上当前无待接收的 pendingOwner，无法执行 acceptOwnership');
        requiredFrom = snapId.pendingOwner;
      } else if (!opts.allowAnySender) {
        if (!snapId.owner) throw new Error('尚未读到链上金库 Owner 地址，请先刷新后再签名');
        requiredFrom = snapId.owner;
      }
      if (requiredFrom && conn.address !== requiredFrom.toLowerCase()) {
        throw new Error(`当前钱包地址（${shortHex(conn.address, 8, 6)}）与链上要求地址（${shortHex(requiredFrom, 8, 6)}）不一致`);
      }
      const rejectList = (opts.rejectAddresses ?? []).filter((a): a is string => Boolean(a && !isZeroEthAddress(a)));
      if (rejectList.some(a => a.toLowerCase() === conn.address)) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包');
      }

      const ok = await dialog.confirm(
        [
          `确认使用 ${activeWallet.name} 在以太坊主网签署并广播以下交易？`,
          `操作：${reply.description}`,
          `发送钱包：${conn.address}`,
          `目标合约：${reply.to ?? '新合约部署 (to = null)'}`,
          `方法：${reply.method}`,
          ...(reply.warnings.length > 0 ? [`警示：${reply.warnings.join('；')}`] : []),
        ].join('\n'),
        { title: opts.title, confirmLabel: '唤起钱包签名', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;
      if (!isSameIdentity()) {
        setNotice({ tone: 'warning', text: '确认期间金库绑定或链上所有权已变更，已中止广播' });
        return;
      }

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
        vaultAddress: snapId.vaultAddress ?? undefined,
      }, FL_BROWSER_TX_NS);
      setPendingTx({ txHash: sent.txHash, label: opts.title, status: 'pending' });
      setNotice({ tone: 'info', text: `已发送「${opts.title}」（${shortHex(sent.txHash, 10, 6)}），等待以太坊主网确认…` });

      pollAbortRef.current?.abort();
      const ctrl = new AbortController();
      pollAbortRef.current = ctrl;
      try {
        const receipt = await waitForBrowserTxReceipt(activeWallet.provider, sent.txHash, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        clearPendingBrowserTx(FL_BROWSER_TX_NS);
        setPendingTx({ txHash: sent.txHash, label: opts.title, status: receipt.status });
        setNotice({
          tone: receipt.status === 'confirmed' ? 'info' : 'error',
          text: receipt.status === 'confirmed'
            ? `「${opts.title}」已上链确认（区块 #${receipt.blockNumber ?? '—'}），金库状态已刷新`
            : `「${opts.title}」在链上回滚（reverted），请检查 Etherscan`,
        });
        await onRefresh();
      } catch (pollErr) {
        if (!ctrl.signal.aborted) {
          setNotice({ tone: 'warning', text: pollErr instanceof Error ? pollErr.message : '等待链上确认超时，请稍后手动查回执' });
        }
      }
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, `${opts.title}失败`) });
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
      setNotice({ tone: 'info', text: '循环贷主网 HTTP / WS RPC 节点已更新' });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '更新 RPC 失败' });
    } finally {
      setBusySync(null);
    }
  };

  const handleResetWallet = async () => {
    if (busyRef.current || !vaultAddr) return;
    const ok = await dialog.confirm(
      `确认从服务器磁盘移除循环贷金库配置（${vaultAddr}）并删除本地 Operator 热私钥？\n（链上 ApyxFlashLoopVault 合约、Morpho 仓位与 USDC/apyUSD 资产不受影响；冷钱包仍可随时调用 ownerDeLoop / withdrawToken）`,
      { title: '移除循环贷金库配置', confirmLabel: '确认移除', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (stateRef.current.wallet.vaultAddress !== vaultAddr) {
      setNotice({ tone: 'warning', text: '确认期间金库地址已变更，已中止移除' });
      return;
    }
    setBusySync('reset-wallet');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/reset`, { body: { confirm: vaultAddr }, timeoutMs: 15_000 });
      onCommit?.(next);
      setNotice({ tone: 'info', text: '已移除循环贷金库绑定与本地 Operator 热私钥' });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '移除金库配置失败' });
    } finally {
      setBusySync(null);
    }
  };

  const handleGenerateAdvanced = async () => {
    if (busyRef.current) return;
    setAdvError(null);
    const req = buildFlashLoopOwnerCalldataRequest(advDraft, { currentBorrowShares: rawToString(ps?.borrowShares) });
    if (!req.ok) {
      setAdvError(req.error);
      return;
    }
    const seq = advDraftSeqRef.current;
    setBusySync('adv-gen');
    try {
      const reply = await fetchCalldata(req.body);
      if (reply && seq === advDraftSeqRef.current && dialog.isAlive()) {
        setAdvReply(reply);
      }
    } catch (error) {
      if (seq === advDraftSeqRef.current && dialog.isAlive()) {
        setAdvError(error instanceof Error ? error.message : '生成高级 Calldata 失败');
      }
    } finally {
      setBusySync(null);
    }
  };

  const ownerMatches = Boolean(walletConn && ownerAddr && walletConn.address === ownerAddr.toLowerCase());
  const pendingOwnerMatches = Boolean(walletConn && pendingOwnerAddr && walletConn.address === pendingOwnerAddr.toLowerCase());
  // 严格 fail-closed：未读到链上 Owner 时绝不放行 Owner 直签按钮
  const canSignOwner = Boolean(activeWallet && walletConn && walletConn.isMainnet && vs?.owner && ownerMatches);
  const canSignDeposit = Boolean(activeWallet && walletConn && walletConn.isMainnet);
  const canSignAccept = Boolean(activeWallet && walletConn && walletConn.isMainnet && pendingOwnerAddr && pendingOwnerMatches);
  const deployConflictsOp = Boolean(
    walletConn && [advDraft.operator, w.operatorAddress].some(a => a && a.trim().toLowerCase() === walletConn.address),
  );
  const canSignAdvanced = advDraft.action === 'deploy'
    ? (canSignDeposit && !deployConflictsOp)
    : advDraft.action === 'depositUsdc'
      ? canSignDeposit
      : advDraft.action === 'acceptOwnership'
        ? canSignAccept
        : canSignOwner;

  const ownerBtnTip = !activeWallet
    ? '浏览器未检测到 MetaMask / Rabby 等插件，请点击「导出 Safe JSON」'
    : !walletConn
      ? '请先点击上方「连接冷钱包」'
      : !walletConn.isMainnet
        ? '请先切换至以太坊主网'
        : !vs?.owner
          ? '尚未读到链上金库 Owner，请刷新状态后重试'
          : !ownerMatches
            ? `当前连接账号不是金库 Owner（须为 ${shortHex(ownerAddr, 8, 6)}）`
            : undefined;

  const safeJsonExport = exportedCall ? buildFlashLoopSafeTxBuilderJson(exportedCall) : null;
  const advSafeExport = advReply ? buildFlashLoopSafeTxBuilderJson(advReply) : null;

  return <div className="apyx-stack">
    {/* 暂停态醒目一键解锁条 */}
    {vs?.paused ? (
      <section className="apyx-card apyx-danger-subcard" aria-label="金库已链上锁定">
        <div className="apyx-card-head">
          <h3><Unlock size={15} aria-hidden="true" /> 循环贷金库已链上锁定（paused = true）</h3>
          <span className="apyx-pill err">Operator 执行已暂停</span>
        </div>
        <p className="apyx-ref-foot">
          热钱包已无法发起新的 <code>executeFlashLoop</code> 或 <code>executeDeLoop</code>。冷钱包 Owner 可立即解锁，或在锁定态直接下方调用 <code>ownerDeLoop</code> 危机逃生。
        </p>
        <div className="apyx-btn-row">
          <button
            type="button"
            className="button primary"
            disabled={busy !== null || !canSignOwner}
            title={ownerBtnTip}
            onClick={() => void executeOwnerAction('unpause-wallet', { action: 'unpause', vaultAddress: vaultAddr }, 'wallet', { title: '解除循环贷金库锁定 (unpause)' })}
          >
            <Unlock size={14} aria-hidden="true" /> 钱包直签 unpause
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={busy !== null}
            onClick={() => void executeOwnerAction('unpause-safe', { action: 'unpause', vaultAddress: vaultAddr }, 'safe', { title: '解除循环贷金库锁定 (unpause)' })}
          >
            <Download size={14} aria-hidden="true" /> 导出 Safe JSON
          </button>
        </div>
      </section>
    ) : null}

    {/* 开跑前 3 步检查清单 */}
    {checklist.allDone ? (
      <div className="apyx-toolbar apyx-ready-banner">
        <div className="apyx-ready-title">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span><strong>循环贷金库已就绪：</strong>合约核验通过 · USDC 本金到位 · Operator Gas 就绪（{shortHex(vaultAddr, 8, 6)}）</span>
        </div>
        <div className="apyx-pill-row">
          <span className="apyx-pill ok">ParaSwap {vs?.allowParaswapRouter ? '开' : '关'}</span>
          <span className="apyx-pill ok">Pendle {vs?.allowPendleRouter ? '开' : '关'}</span>
        </div>
      </div>
    ) : (
      <section className="apyx-card" aria-label="开跑前 3 步检查清单">
        <div className="apyx-card-head">
          <h3><ShieldCheck size={15} aria-hidden="true" /> 循环贷金库开跑前 3 步检查</h3>
          <span className="apyx-pill info">冷热分权已绑定</span>
        </div>
        <div className="apyx-checklist">
          {checklist.steps.map(step => (
            <div key={step.id} className={`apyx-check-step${step.done ? ' done' : ''}`}>
              <div className="apyx-check-step-head">
                {step.done ? <CheckCircle2 size={14} aria-hidden="true" /> : <Circle size={14} aria-hidden="true" />}
                <strong>{step.title}</strong>
                <span className={`apyx-pill ${step.done ? 'ok' : 'warn'}`}>{step.done ? '就绪' : '待完成'}</span>
              </div>
              <small className="apyx-ref-foot">{step.detail}</small>
            </div>
          ))}
        </div>
      </section>
    )}

    {/* 可折叠的冷钱包 Owner 操作台与金库详情 */}
    <details className="apyx-details" open={consoleOpen} onToggle={e => setConsoleOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="apyx-alerts-summary">
        <ChevronDown size={15} aria-hidden="true" />
        <div className="apyx-alerts-title">
          <span>冷钱包 Owner 操作台与金库管理（{shortHex(vaultAddr, 8, 6)}）</span>
          <small>
            Owner {shortHex(ownerAddr, 6, 4)} · Operator {shortHex(w.operatorAddress, 6, 4)} · 节点 {w.rpcHost} · 支持 EIP-6963 浏览器钱包直签与 Safe Transaction Builder v1.0 JSON
          </small>
        </div>
        <div className="apyx-pill-row apyx-alerts-summary-right">
          <span className={`apyx-pill ${oc?.codeVerified ? 'ok' : 'warn'}`}>{oc?.codeVerified ? '合约已验' : '核验中'}</span>
          <span className="apyx-pill muted">USDC {formatRawToken(rawToString(ps?.usdcBalance), 6, 2)}</span>
          <span className="apyx-pill muted">Gas {formatRawToken(oc?.operatorEthWei, 18, 4)} ETH</span>
        </div>
      </summary>

      <div className="apyx-details-body">
        {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}

        {/* 待确认主网交易回执跟踪条 */}
        {pendingTx ? (
          <Callout tone={pendingTx.status === 'reverted' ? 'error' : 'info'}>
            <div className="apyx-inline-dd">
              <span>
                {pendingTx.status === 'pending' ? '等待主网确认：' : pendingTx.status === 'confirmed' ? '已确认：' : '链上回滚：'}
                <strong>{pendingTx.label}</strong>{' '}
                <a href={etherscanTxUrl(pendingTx.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
                  {shortHex(pendingTx.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" />
                </a>
              </span>
              {pendingTx.status === 'pending' ? (
                <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void checkPendingTxReceipt(false)}>
                  立即查回执
                </button>
              ) : null}
              <button
                type="button"
                className="apyx-seg-btn"
                onClick={() => {
                  pollAbortRef.current?.abort();
                  checkAbortRef.current?.abort();
                  clearPendingBrowserTx(FL_BROWSER_TX_NS);
                  setPendingTx(null);
                }}
              >
                关闭跟踪
              </button>
            </div>
          </Callout>
        ) : null}

        {/* 金库身份与余额网格 */}
        <dl className="apyx-kv-grid">
          <div>
            <dt>ApyxFlashLoopVault 金库地址</dt>
            <dd className="apyx-mono apyx-inline-dd">
              <span>{vaultAddr}</span>
              <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyTag('vault', vaultAddr)}>
                <Copy size={12} aria-hidden="true" /> {copiedTag === 'vault' ? '已复制' : '复制'}
              </button>
              <a href={etherscanAddressUrl(vaultAddr)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </dd>
          </div>
          <div>
            <dt>冷钱包 Owner{pendingOwnerAddr ? '（存在待接管 pendingOwner）' : ''}</dt>
            <dd className="apyx-mono">
              {ownerAddr || '读取中…'}
              {pendingOwnerAddr ? <small className="apyx-cell-sub">待接管：{pendingOwnerAddr}</small> : null}
            </dd>
          </div>
          <div>
            <dt>Operator 热钱包 & ETH Gas</dt>
            <dd className="apyx-mono">
              {w.operatorAddress ?? '—'}
              <small className="apyx-cell-sub">
                余额 {formatRawToken(oc?.operatorEthWei, 18, 5)} ETH · Nonce #{oc?.operatorNonce ?? '—'} · Flashbots ID {shortHex(w.flashbotsIdentityAddress, 6, 4)}
              </small>
            </dd>
          </div>
          <div>
            <dt>金库链上现货余额 & 护栏</dt>
            <dd className="num">
              {formatRawToken(rawToString(ps?.usdcBalance), 6, 2)} USDC · {formatRawToken(rawToString(ps?.apyBalance), 18, 4)} apyUSD · {formatRawToken(rawToString(ps?.apxBalance), 18, 4)} apxUSD
              <small className="apyx-cell-sub">{flashLoopGuardSummary(vs)}</small>
            </dd>
          </div>
        </dl>

        {/* 浏览器钱包连接条（EIP-6963 + window.ethereum） */}
        <div className="apyx-wallet-bar" role="region" aria-label="浏览器冷钱包连接">
          <Wallet size={15} aria-hidden="true" />
          {wallets.length > 0 ? <>
            {wallets.length > 1 ? (
              <select className="apyx-wallet-select" aria-label="选择浏览器钱包" value={selectedWalletId} onChange={e => setSelectedWalletId(e.target.value)}>
                {wallets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            ) : <strong>{activeWallet?.name}</strong>}
            {walletConn ? <>
              <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'err'}`}>{chainIdLabel(walletConn.chainIdHex)}</span>
              <span className={`apyx-pill ${ownerMatches ? 'ok' : 'warn'}`}>
                {shortHex(walletConn.address, 6, 4)} {ownerMatches ? '（Owner 匹配）' : '（非 Owner，仅可注资）'}
              </span>
              {!walletConn.isMainnet ? (
                <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void handleSwitchMainnet()}>
                  切以太坊主网
                </button>
              ) : null}
            </> : (
              <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleConnectWallet()}>
                连接冷钱包（EIP-6963）
              </button>
            )}
          </> : (
            <span className="apyx-ref-foot">未检测到浏览器钱包插件，全部高频操作均支持一键导出 Safe Transaction Builder v1.0 JSON 导入多签执行。</span>
          )}
        </div>

        {/* 6 张高频极简冷钱包操作卡 */}
        <div className="apyx-quick-grid">
          {/* 卡 1：向金库转入 USDC */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><ArrowDownToLine size={14} aria-hidden="true" /> 向金库转入 USDC 本金</h3>
              <span className="apyx-pill muted">余额 {formatRawToken(rawToString(ps?.usdcBalance), 6, 0)}</span>
            </div>
            <div className="apyx-field">
              <label>转入数量（USDC）</label>
              <input type="text" value={depositAmount} onChange={e => { setDepositAmount(e.target.value); setExportedCall(null); }} placeholder="例如 2000" />
            </div>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignDeposit}
                title={!canSignDeposit ? '请连接以太坊主网钱包' : undefined}
                onClick={() => {
                  const req = buildFlQuickDepositRequest(vaultAddr, depositAmount);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('dep-w', req.body, 'wallet', { allowAnySender: true, title: `向金库转入 ${depositAmount.trim()} USDC` });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => {
                  const req = buildFlQuickDepositRequest(vaultAddr, depositAmount);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('dep-s', req.body, 'safe', { allowAnySender: true, title: `向金库转入 ${depositAmount.trim()} USDC` });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>

          {/* 卡 2：提取金库代币 / ETH */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><ArrowUpFromLine size={14} aria-hidden="true" /> 提取金库代币 / ETH</h3>
              <span className="apyx-pill info">仅 Owner</span>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>资产</label>
                <select value={withdrawAsset} onChange={e => { setWithdrawAsset(e.target.value as FlashLoopQuickWithdrawAsset); setExportedCall(null); }}>
                  <option value="USDC">USDC</option>
                  <option value="apyUSD">apyUSD</option>
                  <option value="apxUSD">apxUSD</option>
                  <option value="ETH">ETH</option>
                </select>
              </div>
              <label className="apyx-check">
                <input type="checkbox" checked={withdrawAll} onChange={e => { setWithdrawAll(e.target.checked); setExportedCall(null); }} />
                <span>提取全部</span>
              </label>
            </div>
            {!withdrawAll ? (
              <div className="apyx-field">
                <label>提取数量（{withdrawAsset}）</label>
                <input type="text" value={withdrawAmount} onChange={e => { setWithdrawAmount(e.target.value); setExportedCall(null); }} placeholder="输入十进制数量" />
              </div>
            ) : null}
            <div className="apyx-field">
              <label>接收地址（默认冷钱包 Owner）</label>
              <input type="text" value={withdrawTo} onChange={e => { setWithdrawTo(e.target.value); setExportedCall(null); }} placeholder="0x..." />
            </div>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlQuickWithdrawRequest({
                    vaultAddress: vaultAddr,
                    asset: withdrawAsset,
                    withdrawAll,
                    amount: withdrawAmount,
                    to: withdrawTo,
                    vaultEthWei: oc?.vaultEthWei ?? null,
                  });
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('wd-w', req.body, 'wallet', { title: withdrawAll ? `提取金库全部 ${withdrawAsset}` : `提取 ${withdrawAmount.trim()} ${withdrawAsset}` });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => {
                  const req = buildFlQuickWithdrawRequest({
                    vaultAddress: vaultAddr,
                    asset: withdrawAsset,
                    withdrawAll,
                    amount: withdrawAmount,
                    to: withdrawTo,
                    vaultEthWei: oc?.vaultEthWei ?? null,
                  });
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('wd-s', req.body, 'safe', { title: withdrawAll ? `提取金库全部 ${withdrawAsset}` : `提取 ${withdrawAmount.trim()} ${withdrawAsset}` });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>

          {/* 卡 3：外部路由器白名单开关（ParaSwap V6.2 / Pendle V4） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Route size={14} aria-hidden="true" /> 路由器白名单熔断开关</h3>
              <span className="apyx-pill muted">setRouterEnabled</span>
            </div>
            <label className="apyx-check">
              <input type="checkbox" checked={routerParaswap} onChange={e => { routerDirtyRef.current = true; setRouterParaswap(e.target.checked); setExportedCall(null); }} />
              <span>ParaSwap Augustus V6.2（{vs?.allowParaswapRouter ? '链上开' : '链上关'}）</span>
            </label>
            <label className="apyx-check">
              <input type="checkbox" checked={routerPendle} onChange={e => { routerDirtyRef.current = true; setRouterPendle(e.target.checked); setExportedCall(null); }} />
              <span>Pendle Router V4（{vs?.allowPendleRouter ? '链上开' : '链上关'} · 平仓主力）</span>
            </label>
            <p className="apyx-ref-foot">Pendle V4 为可升级 Diamond 代理，Owner 可随时单键熔断；关闭后金库仍可通过内置 Direct Curve 运行。</p>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlRouterToggleRequest(vaultAddr, routerParaswap, routerPendle);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('rt-w', req.body, 'wallet', { title: '更新路由器白名单开关' });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => {
                  const req = buildFlRouterToggleRequest(vaultAddr, routerParaswap, routerPendle);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('rt-s', req.body, 'safe', { title: '更新路由器白名单开关' });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>

          {/* 卡 4：冷钱包危机逃生 ownerDeLoop */}
          <div className="apyx-subcard apyx-danger-zone">
            <div className="apyx-subcard-head">
              <h3><ShieldAlert size={14} aria-hidden="true" /> 危机逃生 ownerDeLoop</h3>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={!ps || (rawToBigInt(ps.collateralApy) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)}
                title={!ps ? '尚未读到链上金库仓位，请刷新状态后重试' : (rawToBigInt(ps.collateralApy) <= 0n && rawToBigInt(ps.borrowShares) <= 0n ? '当前金库链上无抵押且无借债（空仓）' : undefined)}
                onClick={() => {
                  if (!ps || (rawToBigInt(ps.collateralApy) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)) return;
                  setEscapeRepayShares(rawToString(ps.borrowShares) ?? '0');
                  setEscapeWithdrawApy(formatRawToken(rawToString(ps.collateralApy), 18, 18));
                  setEscapeDeadlineBlock(String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15));
                  setExportedCall(null);
                }}
              >
                带入全仓（borrowShares + 抵押）
              </button>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>撤出抵押 apyUSD</label>
                <input type="text" value={escapeWithdrawApy} onChange={e => { setEscapeWithdrawApy(e.target.value); setExportedCall(null); }} placeholder="例 1000" />
              </div>
              <div className="apyx-field">
                <label>最低收回 USDC</label>
                <input type="text" value={escapeMinUsdc} onChange={e => { setEscapeMinUsdc(e.target.value); setExportedCall(null); }} placeholder="0" />
              </div>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>还债份额 borrowShares（0 = 零还债仅撤押，非全还）</label>
                <input type="text" value={escapeRepayShares} onChange={e => { setEscapeRepayShares(e.target.value); setExportedCall(null); }} placeholder="点「带入全仓」填入完整 borrowShares" />
              </div>
              <div className="apyx-field">
                <label>截止块高</label>
                <input type="text" value={escapeDeadlineBlock} onChange={e => { setEscapeDeadlineBlock(e.target.value); setExportedCall(null); }} />
              </div>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>逃生路由</label>
                <select value={escapeRouter} onChange={e => { setEscapeRouter(e.target.value as FlashLoopRouterMode); setExportedCall(null); }}>
                  <option value="direct">direct（内置 Curve，零外部依赖）</option>
                  <option value="pendle">pendle（需填 routerData）</option>
                  <option value="paraswap">paraswap（需填 routerData）</option>
                </select>
              </div>
              {escapeRouter !== 'direct' ? (
                <div className="apyx-field">
                  <label>routerData（0x...）</label>
                  <input type="text" value={escapeRouterData} onChange={e => { setEscapeRouterData(e.target.value); setExportedCall(null); }} placeholder="0x..." />
                </div>
              ) : null}
            </div>
            <p className="apyx-ref-foot">绕过 paused 与 CR 护栏，仅守 minUsdcOut，适合极端脱锚或锁定态冷钱包直接零闪电贷解杠杆。注意：合约中 repayShares = 0 表示零还债只撤押，有负债时请点「带入全仓」。</p>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlOwnerDeLoopRequest({
                    vaultAddress: vaultAddr,
                    repayShares: escapeRepayShares,
                    withdrawCollateralApy: escapeWithdrawApy,
                    minUsdcOut: escapeMinUsdc,
                    routerMode: escapeRouter,
                    routerData: escapeRouter === 'direct' ? '0x' : escapeRouterData,
                    deadlineBlock: escapeDeadlineBlock,
                    currentBorrowShares: rawToString(ps?.borrowShares),
                    allowZeroRepay: false,
                  });
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('esc-w', req.body, 'wallet', { title: '冷钱包危机逃生 ownerDeLoop' });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => {
                  const req = buildFlOwnerDeLoopRequest({
                    vaultAddress: vaultAddr,
                    repayShares: escapeRepayShares,
                    withdrawCollateralApy: escapeWithdrawApy,
                    minUsdcOut: escapeMinUsdc,
                    routerMode: escapeRouter,
                    routerData: escapeRouter === 'direct' ? '0x' : escapeRouterData,
                    deadlineBlock: escapeDeadlineBlock,
                    currentBorrowShares: rawToString(ps?.borrowShares),
                    allowZeroRepay: false,
                  });
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('esc-s', req.body, 'safe', { title: '冷钱包危机逃生 ownerDeLoop' });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>

          {/* 卡 5：发起 apyUSD 解锁赎回（ownerStartUnlock） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Lock size={14} aria-hidden="true" /> 发起 apyUSD 解锁赎回</h3>
              <span className="apyx-pill warn">3–20 天费率</span>
            </div>
            <div className="apyx-field">
              <div className="apyx-label-row">
                <label>解锁份额（金库现货 apyUSD）</label>
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={!ps || rawToBigInt(ps.apyBalance) <= 0n}
                  title={!ps ? '尚未读到金库链上现货余额' : rawToBigInt(ps.apyBalance) <= 0n ? '金库当前无可用现货 apyUSD' : undefined}
                  onClick={() => {
                    if (!ps) return;
                    setUnlockAmount(formatRawToken(rawToString(ps.apyBalance), 18, 18));
                    setExportedCall(null);
                  }}
                >
                  全部现货
                </button>
              </div>
              <input type="text" value={unlockAmount} onChange={e => { setUnlockAmount(e.target.value); setExportedCall(null); }} placeholder="例 500" />
            </div>
            <p className="apyx-ref-foot">
              发起即扣 <strong>0.10% 不可退预付费</strong> 并铸造灵魂绑定 ERC-721 <code>UnlockReceipt</code>（无 cancel）：<strong>硬锁 3 天不可领</strong>，Day 3 费率 <strong>2.60%</strong> 线性降至 Day 20 <strong>0.10%</strong>。
            </p>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlStartUnlockRequest(vaultAddr, unlockAmount);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('ul-w', req.body, 'wallet', { title: `发起 ${unlockAmount.trim()} apyUSD 解锁` });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => {
                  const req = buildFlStartUnlockRequest(vaultAddr, unlockAmount);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('ul-s', req.body, 'safe', { title: `发起 ${unlockAmount.trim()} apyUSD 解锁` });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>

          {/* 卡 6：领取 UnlockReceipt（ownerClaimUnlock） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Unlock size={14} aria-hidden="true" /> 领取 UnlockReceipt 净 apxUSD</h3>
              <span className="apyx-pill ok">满 3 天可领</span>
            </div>
            <div className="apyx-field">
              <label>UnlockReceipt Token ID</label>
              <input type="text" value={claimTokenId} onChange={e => { setClaimTokenId(e.target.value); setExportedCall(null); }} placeholder="例 42（可从下方凭证表一键带入）" />
            </div>
            <div className="apyx-field">
              <label>净 apxUSD 接收地址</label>
              <input type="text" value={claimReceiver} onChange={e => { setClaimReceiver(e.target.value); setExportedCall(null); }} placeholder="0x..." />
            </div>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlClaimUnlockRequest(vaultAddr, claimTokenId, claimReceiver);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('cl-w', req.body, 'wallet', { title: `领取 UnlockReceipt #${claimTokenId.trim()}` });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => {
                  const req = buildFlClaimUnlockRequest(vaultAddr, claimTokenId, claimReceiver);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('cl-s', req.body, 'safe', { title: `领取 UnlockReceipt #${claimTokenId.trim()}` });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>
        </div>

        {/* 离线 Safe Transaction Builder JSON 导出抽屉 */}
        {exportedCall ? (
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <div>
                <h3>Safe 多签 / 离线 Calldata 载荷：{exportedCall.method}</h3>
                <span className="apyx-mono-sub">{exportedCall.description}</span>
              </div>
              <div className="apyx-btn-row">
                {safeJsonExport?.ok ? <>
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => {
                      const ok = downloadJsonFile(safeJsonExport.filename, safeJsonExport.json);
                      setNotice({ tone: ok ? 'info' : 'error', text: ok ? `已下载 ${safeJsonExport.filename}，可直接拖入 Safe Transaction Builder` : '下载失败，请改用复制 Safe JSON' });
                    }}
                  >
                    <Download size={13} aria-hidden="true" /> 下载 Safe JSON
                  </button>
                  <button type="button" className="button secondary" onClick={() => void handleCopyTag('safe-json', safeJsonExport.json)}>
                    <Copy size={13} aria-hidden="true" /> {copiedTag === 'safe-json' ? '已复制 Safe JSON' : '复制 Safe JSON'}
                  </button>
                </> : null}
                <button type="button" className="button secondary" onClick={() => void handleCopyTag('raw-call', formatFlashLoopCalldataJson(exportedCall))}>
                  <Copy size={13} aria-hidden="true" /> {copiedTag === 'raw-call' ? '已复制 Calldata' : '复制原始 JSON'}
                </button>
                <button type="button" className="apyx-seg-btn" onClick={() => setExportedCall(null)}>关闭</button>
              </div>
            </div>
            {exportedCall.warnings.length > 0 ? <Callout tone="warning">{exportedCall.warnings.join('；')}</Callout> : null}
            <pre className="apyx-code-block">{formatFlashLoopCalldataJson(exportedCall)}</pre>
          </div>
        ) : null}

        {/* 折叠：完整 18 项底层 Owner Calldata 生成器 + 节点/解绑管理 */}
        <details className="apyx-details">
          <summary><ChevronDown size={14} aria-hidden="true" /> <span><Terminal size={13} aria-hidden="true" /> 高级底层 Owner Calldata 工具（完整 18 项：setGuardConfig / ownerRepay / ownerWithdrawCollateral / 更换 Operator / 移交 Owner）</span></summary>
          <div className="apyx-details-body">
            <div className="apyx-form-grid">
              <div className="apyx-field apyx-field-span-2">
                <label>选择冷钱包链上方法</label>
                <select value={advDraft.action} onChange={e => updateAdvDraft({ action: e.target.value as FlashLoopOwnerActionId })}>
                  {FLASH_LOOP_OWNER_ACTIONS.map(item => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
                <small className="apyx-ref-foot">{FLASH_LOOP_OWNER_ACTIONS.find(a => a.id === advDraft.action)?.hint}</small>
              </div>
              {advDraft.action !== 'deploy' ? (
                <div className="apyx-field">
                  <label>目标金库地址</label>
                  <input type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value })} />
                </div>
              ) : <>
                <div className="apyx-field">
                  <label>新金库 Owner</label>
                  <input type="text" value={advDraft.owner} onChange={e => updateAdvDraft({ owner: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>新金库 Operator</label>
                  <input type="text" value={advDraft.operator} onChange={e => updateAdvDraft({ operator: e.target.value })} />
                </div>
              </>}

              {advDraft.action === 'depositUsdc' ? (
                <div className="apyx-field">
                  <label>转入 USDC 数量</label>
                  <input type="text" value={advDraft.depositUsdcAmount} onChange={e => updateAdvDraft({ depositUsdcAmount: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'setRouterEnabled' ? <>
                <label className="apyx-check">
                  <input type="checkbox" checked={advDraft.allowParaswap} onChange={e => updateAdvDraft({ allowParaswap: e.target.checked })} />
                  <span>开启 ParaSwap V6.2</span>
                </label>
                <label className="apyx-check">
                  <input type="checkbox" checked={advDraft.allowPendle} onChange={e => updateAdvDraft({ allowPendle: e.target.checked })} />
                  <span>开启 Pendle V4</span>
                </label>
              </> : null}

              {advDraft.action === 'ownerRepay' ? <>
                <div className="apyx-field">
                  <label>还款口径</label>
                  <select value={advDraft.repayBy} onChange={e => updateAdvDraft({ repayBy: e.target.value as 'assets' | 'shares' })}>
                    <option value="assets">按 USDC 资产数额 (assets)</option>
                    <option value="shares">按 borrowShares 份额 (shares)</option>
                  </select>
                </div>
                {advDraft.repayBy === 'assets' ? (
                  <div className="apyx-field">
                    <label>直接还款 USDC 数量</label>
                    <input type="text" value={advDraft.repayAssetsUsdc} onChange={e => updateAdvDraft({ repayAssetsUsdc: e.target.value })} />
                  </div>
                ) : (
                  <div className="apyx-field">
                    <label>偿还 borrowShares（整数）</label>
                    <input type="text" value={advDraft.repayShares} onChange={e => updateAdvDraft({ repayShares: e.target.value })} />
                  </div>
                )}
              </> : null}

              {advDraft.action === 'ownerWithdrawCollateral' ? <>
                <div className="apyx-field">
                  <label>提取抵押 apyUSD 数量</label>
                  <input type="text" value={advDraft.withdrawCollateralApy} onChange={e => updateAdvDraft({ withdrawCollateralApy: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>接收地址 to</label>
                  <input type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} />
                </div>
              </> : null}

              {advDraft.action === 'ownerDeLoop' ? <>
                <div className="apyx-field">
                  <div className="apyx-label-row">
                    <label>还债份额 repayShares（0 = 零还债仅撤押，并非全还）</label>
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      disabled={!ps || (rawToBigInt(ps.collateralApy) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)}
                      title={!ps ? '尚未读到链上金库仓位，请刷新状态后重试' : (rawToBigInt(ps.collateralApy) <= 0n && rawToBigInt(ps.borrowShares) <= 0n ? '当前金库链上无抵押且无借债（空仓）' : undefined)}
                      onClick={() => {
                        if (!ps || (rawToBigInt(ps.collateralApy) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)) return;
                        updateAdvDraft({
                          repayShares: rawToString(ps.borrowShares) ?? '0',
                          withdrawCollateralApy: formatRawToken(rawToString(ps.collateralApy), 18, 18),
                          deadlineBlock: String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15),
                          allowZeroRepay: false,
                        });
                      }}
                    >
                      带入全仓
                    </button>
                  </div>
                  <input type="text" value={advDraft.repayShares} onChange={e => updateAdvDraft({ repayShares: e.target.value })} placeholder="输入完整 borrowShares" />
                </div>
                <div className="apyx-field">
                  <label>撤押 apyUSD 数量</label>
                  <input type="text" value={advDraft.withdrawCollateralApy} onChange={e => updateAdvDraft({ withdrawCollateralApy: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>最低收回 USDC</label>
                  <input type="text" value={advDraft.minUsdcOut} onChange={e => updateAdvDraft({ minUsdcOut: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>路由模式</label>
                  <select value={advDraft.routerMode} onChange={e => updateAdvDraft({ routerMode: e.target.value as FlashLoopRouterMode })}>
                    <option value="direct">direct</option>
                    <option value="paraswap">paraswap</option>
                    <option value="pendle">pendle</option>
                  </select>
                </div>
                <div className="apyx-field">
                  <label>routerData</label>
                  <input type="text" value={advDraft.routerData} onChange={e => updateAdvDraft({ routerData: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>deadlineBlock</label>
                  <input type="text" value={advDraft.deadlineBlock} onChange={e => updateAdvDraft({ deadlineBlock: e.target.value })} />
                </div>
                <label className="apyx-check apyx-field-span-2">
                  <input type="checkbox" checked={Boolean(advDraft.allowZeroRepay)} onChange={e => updateAdvDraft({ allowZeroRepay: e.target.checked })} />
                  <span>我确认零还债、仅撤抵押（高风险：有负债时将不偿还债务直接撤押）</span>
                </label>
              </> : null}

              {advDraft.action === 'ownerStartUnlock' ? (
                <div className="apyx-field">
                  <label>解锁 apyUSD 份额</label>
                  <input type="text" value={advDraft.unlockApyAmount} onChange={e => updateAdvDraft({ unlockApyAmount: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'ownerClaimUnlock' ? <>
                <div className="apyx-field">
                  <label>UnlockReceipt tokenId</label>
                  <input type="text" value={advDraft.unlockTokenId} onChange={e => updateAdvDraft({ unlockTokenId: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>接收地址 receiver</label>
                  <input type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} />
                </div>
              </> : null}

              {advDraft.action === 'setOperator' ? (
                <div className="apyx-field apyx-field-span-2">
                  <label>新 Operator 地址（填 0x0000…0000 吊销热钱包权限）</label>
                  <input type="text" value={advDraft.newOperator} onChange={e => updateAdvDraft({ newOperator: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'transferOwnership' ? (
                <div className="apyx-field apyx-field-span-2">
                  <label>新冷钱包 Owner 地址</label>
                  <input type="text" value={advDraft.newOwner} onChange={e => updateAdvDraft({ newOwner: e.target.value })} />
                </div>
              ) : null}

              {(advDraft.action === 'withdrawToken' || advDraft.action === 'rescueERC20') ? <>
                <div className="apyx-field">
                  <label>ERC-20 代币合约地址</label>
                  <input type="text" value={advDraft.tokenAddress} onChange={e => updateAdvDraft({ tokenAddress: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>接收地址 to</label>
                  <input type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} />
                </div>
                {advDraft.action === 'withdrawToken' ? (
                  <div className="apyx-field">
                    <label>最小单位整数 amountRaw</label>
                    <input type="text" value={advDraft.amountRaw} onChange={e => updateAdvDraft({ amountRaw: e.target.value })} />
                  </div>
                ) : null}
              </> : null}

              {advDraft.action === 'withdrawETH' ? <>
                <div className="apyx-field">
                  <label>接收地址 to</label>
                  <input type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>数量（Wei 整数）</label>
                  <input type="text" value={advDraft.amountWei} onChange={e => updateAdvDraft({ amountWei: e.target.value })} />
                </div>
              </> : null}
            </div>

            {(advDraft.action === 'setGuardConfig' || advDraft.action === 'deploy') ? (
              <GuardFieldsGrid
                guard={advDraft.guard}
                onChange={patch => {
                  advGuardDirtyRef.current = true;
                  updateAdvDraft(prev => ({ ...prev, guard: { ...prev.guard, ...patch } }));
                }}
              />
            ) : null}

            {advError ? <Callout tone="error">{advError}</Callout> : null}

            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleGenerateAdvanced()}>
                <Terminal size={14} aria-hidden="true" /> {busy === 'adv-gen' ? '生成中…' : '生成 Calldata'}
              </button>
              {advReply ? <>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || !canSignAdvanced}
                  title={!canSignAdvanced ? (ownerBtnTip ?? '不满足安全签名条件') : undefined}
                  onClick={() => {
                    const req = buildFlashLoopOwnerCalldataRequest(advDraft, { currentBorrowShares: rawToString(ps?.borrowShares) });
                    if (!req.ok) { setAdvError(req.error); return; }
                    void executeOwnerAction('adv-send', req.body, 'wallet', {
                      allowAnySender: advDraft.action === 'deploy' || advDraft.action === 'depositUsdc',
                      requirePendingOwner: advDraft.action === 'acceptOwnership',
                      rejectAddresses: advDraft.action === 'deploy' ? [advDraft.operator, w.operatorAddress] : undefined,
                      title: `高级操作 · ${advDraft.action}`,
                    });
                  }}
                >
                  <Send size={14} aria-hidden="true" /> 钱包直签发送
                </button>
                {advSafeExport?.ok ? (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => {
                      downloadJsonFile(advSafeExport.filename, advSafeExport.json);
                    }}
                  >
                    <Download size={14} aria-hidden="true" /> 下载 Safe JSON
                  </button>
                ) : null}
                <button type="button" className="button secondary" onClick={() => void handleCopyTag('adv-json', formatFlashLoopCalldataJson(advReply))}>
                  <Copy size={14} aria-hidden="true" /> {copiedTag === 'adv-json' ? '已复制' : '复制 JSON'}
                </button>
              </> : null}
            </div>

            {advReply ? <pre className="apyx-code-block">{formatFlashLoopCalldataJson(advReply)}</pre> : null}

            {/* 更换节点与移除金库 */}
            <div className="apyx-subcard">
              <div className="apyx-subcard-head">
                <h3>主网 HTTP / WS RPC 节点与解绑管理</h3>
                <span className="apyx-mono-sub">HTTP：{w.rpcHost}{w.wsRpcHost ? ` · WS：${w.wsRpcHost}` : ''}</span>
              </div>
              <div className="apyx-form-grid">
                <div className="apyx-field">
                  <label>新 HTTP RPC（留空保持不变）</label>
                  <input type="text" disabled={clearRpcEdit} placeholder="https://..." value={rpcEditUrl} onChange={e => setRpcEditUrl(e.target.value)} />
                  <label className="apyx-check">
                    <input type="checkbox" checked={clearRpcEdit} onChange={e => { setClearRpcEdit(e.target.checked); if (e.target.checked) setRpcEditUrl(''); }} />
                    <span>恢复默认公共 HTTP RPC</span>
                  </label>
                </div>
                <div className="apyx-field">
                  <label>新 WS RPC（留空保持不变，wss://）</label>
                  <input type="text" disabled={clearWsRpcEdit} placeholder="wss://..." value={wsRpcEditUrl} onChange={e => setWsRpcEditUrl(e.target.value)} />
                  <label className="apyx-check">
                    <input type="checkbox" checked={clearWsRpcEdit} onChange={e => { setClearWsRpcEdit(e.target.checked); if (e.target.checked) setWsRpcEditUrl(''); }} />
                    <span>清除低延迟 WS RPC</span>
                  </label>
                </div>
              </div>
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null || (!rpcEditUrl.trim() && !wsRpcEditUrl.trim() && !clearRpcEdit && !clearWsRpcEdit)}
                  onClick={() => void handleUpdateRpc()}
                >
                  <Save size={14} aria-hidden="true" /> 更新节点
                </button>
                <button type="button" className="button secondary" disabled={busy !== null || state.status === 'running'} title={state.status === 'running' ? '请先停止循环贷会话再移除配置' : undefined} onClick={() => void handleResetWallet()}>
                  <Trash2 size={14} aria-hidden="true" /> 移除本地金库绑定
                </button>
              </div>
            </div>
          </div>
        </details>
      </div>
    </details>
  </div>;
}

// ---- 主组件：ApyxFlashLoopTab ----

export function ApyxFlashLoopTab({ state, liveError, onRefresh, onCommit, onExpired }: ApyxFlashLoopTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [claimSeedId, setClaimSeedId] = useState<string | null>(null);

  // 三路实时比价状态
  const [quoteDirection, setQuoteDirection] = useState<'open' | 'close'>('open');
  const [quoteEquityUsdc, setQuoteEquityUsdc] = useState(() => String(state.config.equityPerTradeUsdc));
  const [quoteWithdrawApy, setQuoteWithdrawApy] = useState('');
  const [quoteRouterPref, setQuoteRouterPref] = useState<FlashLoopRouterPreference>(state.config.routerPreference);
  const [quoteResult, setQuoteResult] = useState<FlashLoopQuoteSnapshot | null>(state.latestQuote);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const quoteAbortRef = useRef<AbortController | null>(null);

  // 手动触发参数
  const [manualEquityUsdc, setManualEquityUsdc] = useState(() => String(state.config.equityPerTradeUsdc));
  const [manualRouterPref, setManualRouterPref] = useState<FlashLoopRouterPreference>(state.config.routerPreference);

  // 策略配置草稿（L089 乐观锁防后台轮询覆盖）
  const [draftState, setDraftState] = useState<{ rev: number; dirty: boolean; draft: FlashLoopConfigDraft }>(() => ({
    rev: state.revision,
    dirty: false,
    draft: flashLoopConfigToDraft(state.config),
  }));
  const editSeqRef = useRef(0);

  // UnlockReceipt 链上追踪输入
  const [trackTokenId, setTrackTokenId] = useState('');
  const [trackLoading, setTrackLoading] = useState(false);

  // 历史记录按需加载
  const [historyMode, setHistoryMode] = useState<'all' | FlashLoopMode>('all');
  const [historyData, setHistoryData] = useState<FlashLoopHistoryView | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setDraftState(prev => {
      if (prev.dirty || prev.rev >= state.revision) return prev;
      return { rev: state.revision, dirty: false, draft: flashLoopConfigToDraft(state.config) };
    });
  }, [state.revision, state.config]);

  useEffect(() => {
    if (state.latestQuote && (!quoteResult || state.latestQuote.quotedAt > quoteResult.quotedAt)) {
      setQuoteResult(state.latestQuote);
    }
  }, [state.latestQuote]);

  useEffect(() => () => {
    quoteAbortRef.current?.abort();
    historyAbortRef.current?.abort();
  }, []);

  const mutateDraft = (patch: Partial<FlashLoopConfigDraft>) => {
    editSeqRef.current += 1;
    setDraftState(prev => ({ ...prev, dirty: true, draft: { ...prev.draft, ...patch } }));
  };

  const handleApiError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  // ---- 三路实时比价预览 ----
  const handleQuote = async () => {
    quoteAbortRef.current?.abort();
    const ctrl = new AbortController();
    quoteAbortRef.current = ctrl;
    setQuoteLoading(true);
    setQuoteError(null);
    try {
      const body: Record<string, unknown> = {
        direction: quoteDirection,
        routerPreference: quoteRouterPref,
      };
      if (quoteDirection === 'open') {
        const eq = Number(quoteEquityUsdc.trim());
        if (!Number.isFinite(eq) || eq <= 0) {
          throw new Error('请输入有效的开仓自有本金（USDC）');
        }
        body.equityUsdc = eq;
      } else {
        const wApy = quoteWithdrawApy.trim();
        if (wApy) body.withdrawApy = wApy;
      }
      const res = await api<FlashLoopQuoteSnapshot>(`${APYX_FLASH_LOOP_BASE}/quote`, {
        body,
        timeoutMs: 18_000,
        signal: ctrl.signal,
      });
      if (!ctrl.signal.aborted) {
        setQuoteResult(res);
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setQuoteError(error instanceof Error ? error.message : '三路实时比价失败');
    } finally {
      if (quoteAbortRef.current === ctrl) {
        quoteAbortRef.current = null;
        setQuoteLoading(false);
      }
    }
  };

  // ---- 启动观察/实盘模式 ----
  const handleStart = async (mode: FlashLoopMode) => {
    if (busyRef.current) return;
    if (mode === 'live') {
      const snap = stateRef.current;
      const blocker = flashLoopLiveStartBlocker(snap, liveErrorRef.current);
      if (blocker) {
        setNotice({ tone: 'warning', text: blocker });
        return;
      }
      const snapRev = snap.revision;
      const snapVault = snap.wallet.vaultAddress;
      const snapOp = snap.wallet.operatorAddress;
      const snapOwner = snap.wallet.onchain?.vaultState?.owner ?? null;
      const snapPaused = snap.wallet.onchain?.vaultState?.paused ?? null;
      const snapBinAcc = snap.binance.account;
      const snapStatus = snap.status;
      const snapHalt = snap.haltReason;

      const ok = await dialog.confirm(flashLoopLiveStartConfirmText(snap), {
        title: '确认启动 apyUSD 单块原子循环贷实盘模式',
        confirmLabel: '确认启动实盘',
        cancelLabel: '取消',
        tone: 'danger',
      });
      if (!ok || !dialog.isAlive() || busyRef.current) return;
      const cur = stateRef.current;
      const afterBlocker = flashLoopLiveStartBlocker(cur, liveErrorRef.current);
      if (afterBlocker) {
        setNotice({ tone: 'warning', text: `确认期间实盘条件已变化：${afterBlocker}` });
        return;
      }
      if (
        cur.revision !== snapRev
        || cur.wallet.vaultAddress !== snapVault
        || cur.wallet.operatorAddress !== snapOp
        || (cur.wallet.onchain?.vaultState?.owner ?? null) !== snapOwner
        || (cur.wallet.onchain?.vaultState?.paused ?? null) !== snapPaused
        || cur.binance.account !== snapBinAcc
        || cur.status !== snapStatus
        || cur.haltReason !== snapHalt
      ) {
        setNotice({ tone: 'warning', text: '确认期间配置、金库状态、对冲账户或运行态已变更，已中止启动，请重新核对' });
        return;
      }
      setBusySync('start-live');
      setNotice(null);
      try {
        const res = await submitDomainTrade<FlashLoopStateView>(
          'apyx',
          'fl-start',
          requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/start`), {
            body: {
              requestId,
              mode: 'live',
              expectedRevision: snapRev,
              ...(snapVault ? { confirmWallet: snapVault } : {}),
              ...(snapBinAcc ? { confirmBinanceAccount: snapBinAcc } : {}),
            },
            timeoutMs: 30_000,
          }),
          { accepts: reply => reply.status === 'running' && reply.mode === 'live' },
        );
        if (res.state === 'submitted') {
          onCommit?.(res.value);
          setNotice({ tone: 'info', text: '已启动 apyUSD 单块循环贷实盘模式（WS newHeads + 多 Builder 私有通道）' });
        } else if (res.state === 'recovered') {
          setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
        }
        await onRefresh();
      } catch (error) {
        handleApiError(error, '启动循环贷实盘失败');
      } finally {
        setBusySync(null);
      }
      return;
    }

    setBusySync('start-observe');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-start',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/start`), {
          body: { requestId, mode: 'observe', expectedRevision: stateRef.current.revision },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.status === 'running' && reply.mode === 'observe' },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: '已启动 apyUSD 循环贷观察模式（全流程真实链上读 + 三路比价 + 模拟演练，绝不发主网交易）' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '启动观察模式失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 会话绑定暂停 / 停止 ----
  const handleScopedControl = async (action: 'pause' | 'stop') => {
    if (busyRef.current) return;
    const expectedSessionId = stateRef.current.sessionId;
    if (!expectedSessionId) {
      setNotice({ tone: 'warning', text: '当前无活动循环贷会话' });
      return;
    }
    const opName = action === 'pause' ? 'fl-pause' : 'fl-stop';
    const title = action === 'pause' ? '暂停循环贷新开仓' : '停止循环贷会话';
    const q = action === 'pause'
      ? '确认暂停自动新开单块循环贷？（已持有的 Morpho 杠杆仓位与紧急减仓护栏仍继续监控）'
      : '确认停止当前 apyUSD 循环贷会话并断开 WS 块监听？';

    setBusySync(opName);
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        opName,
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/${action}`), {
          body: { requestId, expectedSessionId },
          timeoutMs: 20_000,
        }),
        {
          accepts: reply => action === 'pause' ? reply.status === 'paused' : reply.status === 'stopped',
          stop: {
            target: `${opName}:${expectedSessionId}`,
            current: async () => {
              const latest = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, { timeoutMs: 12_000 });
              if (!dialog.isAlive() || latest.sessionId !== expectedSessionId) return false;
              return action === 'pause'
                ? latest.status === 'running'
                : (latest.status === 'running' || latest.status === 'paused');
            },
            visible: () => dialog.isAlive(),
            confirmFirst: true,
            confirm: originalId => dialog.confirm(scopedStopQuestion(originalId, q), {
              title,
              confirmLabel: action === 'pause' ? '确认暂停' : '确认停止',
              cancelLabel: '取消',
            }),
          },
        },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: `${title}已生效` });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, `${title}失败`);
    } finally {
      setBusySync(null);
    }
  };

  // ---- 手动单块触发接针 ----
  const handleManualTrigger = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress;
    if (!snap.sessionId || snap.status !== 'running') {
      setNotice({ tone: 'warning', text: '请先启动观察或实盘会话后再执行手动单块触发' });
      return;
    }
    const confirmWallet = snap.mode === 'observe' ? 'observe' : vaultAddr;
    if (!confirmWallet) {
      setNotice({ tone: 'warning', text: '尚未配置 ApyxFlashLoopVault 循环贷金库' });
      return;
    }
    const eq = Number(manualEquityUsdc.trim());
    if (!Number.isFinite(eq) || eq < 100 || eq > 1_000_000) {
      setNotice({ tone: 'error', text: '手动触发自有本金须介于 100 与 1,000,000 USDC 之间' });
      return;
    }
    const snapSession = snap.sessionId;
    const snapMode = snap.mode;

    const ok = await dialog.confirm(flashLoopManualTriggerConfirmText(snap, eq, manualRouterPref), {
      title: snapMode === 'live' ? '确认手动单块循环贷开仓（实盘）' : '确认手动单块循环贷演练（观察）',
      confirmLabel: snapMode === 'live' ? '确认实盘单块执行' : '确认观察演练',
      cancelLabel: '取消',
      tone: snapMode === 'live' ? 'danger' : 'default',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    if (cur.sessionId !== snapSession || cur.mode !== snapMode || cur.wallet.vaultAddress !== vaultAddr || cur.status !== 'running') {
      setNotice({ tone: 'warning', text: '确认期间会话、模式或金库已变更，已中止触发，请重新核对' });
      return;
    }
    const preTxIds = new Set(cur.recentTxs.map(t => t.id));
    const preTxHashes = new Set(cur.recentTxs.map(t => t.txHash).filter((h): h is string => Boolean(h)));
    const prePosIds = new Set(cur.activePositions.map(p => p.id));
    const preTotalOpens = cur.stats.totalOpens;

    setBusySync('fl-trigger');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-trigger',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/trigger`), {
          body: {
            requestId,
            expectedSessionId: snapSession,
            confirmWallet,
            routerPreference: manualRouterPref,
            equityUsdc: eq,
          },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply =>
            reply.recentTxs.some(tx => tx.kind === 'open' && !preTxIds.has(tx.id) && (!tx.txHash || !preTxHashes.has(tx.txHash)))
            || reply.activePositions.some(p => !prePosIds.has(p.id))
            || reply.stats.totalOpens > preTotalOpens,
        },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: '手动单块循环贷触发已受理，请核对下方单块执行与持仓表' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '手动单块循环贷触发失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 手动单块平仓 executeDeLoop / 仅平空单 ----
  const handleManualDeLoop = async (opts: {
    positionId?: string;
    closeAll?: boolean;
    forceCloseShortOnly?: boolean;
    routerPreference?: FlashLoopRouterPreference;
  }) => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const snapVaultAddr = snap.wallet.vaultAddress;
    const snapSessionId = snap.sessionId;
    const snapMode = snap.mode;
    const snapPos = opts.positionId
      ? snap.activePositions.find(p => p.id === opts.positionId && p.status !== 'closed') ?? null
      : null;
    if (opts.positionId && !snapPos) {
      setNotice({ tone: 'warning', text: '目标循环贷仓位已关闭或不存在，请刷新状态' });
      return;
    }
    const snapBlocker = flashLoopDeLoopBlocker(snap, opts);
    if (snapBlocker) {
      setNotice({ tone: 'warning', text: snapBlocker });
      return;
    }
    const snapHasLiveToClose = hasFlashLoopLiveToClose(snap);
    const effectiveMode: FlashLoopMode = snapPos
      ? snapPos.mode
      : (snapMode === 'live' || snapHasLiveToClose ? 'live' : 'observe');
    // 硬防线：观察模式固定传 'observe'，即便窗口期出现实盘仓后端也会因 confirmWallet !== vaultAddr 409 拒单
    const snapConfirmWallet = effectiveMode === 'observe' ? 'observe' : snapVaultAddr;
    if (!snapConfirmWallet) {
      setNotice({ tone: 'warning', text: '尚未配置 ApyxFlashLoopVault 金库' });
      return;
    }
    const snapPosStatus = snapPos?.status ?? null;
    const snapPosMode = snapPos?.mode ?? null;
    const snapPosUnwound = snapPos?.unwoundHedgeQty ?? null;
    const snapActiveSummary = snap.activePositions
      .map(p => `${p.id}:${p.mode}:${p.status}:${p.unwoundHedgeQty}`)
      .sort()
      .join('|');
    const snapOnchainCollateral = rawToString(snap.wallet.onchain?.positionState?.collateralApy);
    const snapOnchainBorrowShares = rawToString(snap.wallet.onchain?.positionState?.borrowShares);

    const ok = await dialog.confirm(flashLoopDeLoopConfirmText(snap, { ...opts, targetMode: effectiveMode }), {
      title: opts.forceCloseShortOnly
        ? `确认仅平清 Binance STRCUSDT 空单（${effectiveMode === 'live' ? '实盘' : '观察'}）`
        : `确认单块零闪电贷平仓 executeDeLoop（${effectiveMode === 'live' ? '实盘' : '观察'}）`,
      confirmLabel: opts.forceCloseShortOnly ? '确认平空单' : '确认单块平仓',
      cancelLabel: '取消',
      tone: effectiveMode === 'live' ? 'danger' : 'default',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;

    setBusySync('fl-deloop');
    setNotice(null);
    try {
      // 确认后向服务端重新拉取权威快照，防止确认期间会话/模式/金库/活跃仓位或链上抵押借债漂移
      const cur = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, { timeoutMs: 12_000 });
      if (!dialog.isAlive()) return;
      onCommit?.(cur);
      const curBlocker = flashLoopDeLoopBlocker(cur, opts);
      if (curBlocker) {
        setNotice({ tone: 'warning', text: curBlocker });
        return;
      }
      const curHasLiveToClose = hasFlashLoopLiveToClose(cur);
      if (
        cur.wallet.vaultAddress !== snapVaultAddr
        || cur.sessionId !== snapSessionId
        || cur.mode !== snapMode
        || curHasLiveToClose !== snapHasLiveToClose
      ) {
        setNotice({ tone: 'warning', text: '确认期间金库、运行会话、模式或实盘持仓状态已变化，已中止平仓，请重新核对' });
        return;
      }
      if (opts.positionId) {
        const curPos = cur.activePositions.find(p => p.id === opts.positionId && p.status !== 'closed');
        if (
          !curPos
          || curPos.status !== snapPosStatus
          || curPos.mode !== snapPosMode
          || curPos.unwoundHedgeQty !== snapPosUnwound
        ) {
          setNotice({ tone: 'warning', text: '确认期间目标持仓状态或空单已变化，已中止平仓，请重新核对' });
          return;
        }
      }
      if (opts.closeAll) {
        const curActiveSummary = cur.activePositions
          .map(p => `${p.id}:${p.mode}:${p.status}:${p.unwoundHedgeQty}`)
          .sort()
          .join('|');
        const curOnchainCollateral = rawToString(cur.wallet.onchain?.positionState?.collateralApy);
        const curOnchainBorrowShares = rawToString(cur.wallet.onchain?.positionState?.borrowShares);
        if (
          curActiveSummary !== snapActiveSummary
          || curOnchainCollateral !== snapOnchainCollateral
          || curOnchainBorrowShares !== snapOnchainBorrowShares
        ) {
          setNotice({ tone: 'warning', text: '确认期间活跃仓位集合或链上抵押/借债份额已变化，已中止全平，请重新核对' });
          return;
        }
      }
      const preTxIds = new Set(cur.recentTxs.map(t => t.id));
      const preTxHashes = new Set(cur.recentTxs.map(t => t.txHash).filter((h): h is string => Boolean(h)));
      const preTotalDeLoops = cur.stats.totalDeLoops;
      const preActiveLen = cur.activePositions.length;

      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-deloop',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/deloop`), {
          body: {
            requestId,
            confirmWallet: snapConfirmWallet,
            ...(snapSessionId ? { expectedSessionId: snapSessionId } : {}),
            ...(opts.positionId ? { positionId: opts.positionId } : {}),
            ...(opts.closeAll ? { closeAll: true } : {}),
            ...(opts.routerPreference ? { routerPreference: opts.routerPreference } : {}),
            ...(opts.forceCloseShortOnly ? { forceCloseShortOnly: true } : {}),
          },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply => {
            if (opts.forceCloseShortOnly) {
              if (opts.positionId) {
                const after = reply.activePositions.find(p => p.id === opts.positionId);
                return !after || after.unwoundHedgeQty !== snapPosUnwound || after.status !== snapPosStatus;
              }
              return reply.activePositions.length < preActiveLen;
            }
            if (
              reply.recentTxs.some(tx => tx.kind === 'deloop' && !preTxIds.has(tx.id) && (!tx.txHash || !preTxHashes.has(tx.txHash)))
              || reply.stats.totalDeLoops > preTotalDeLoops
            ) {
              return true;
            }
            if (opts.positionId) {
              const after = reply.activePositions.find(p => p.id === opts.positionId);
              return !after || after.status !== snapPosStatus;
            }
            return reply.activePositions.length < preActiveLen;
          },
        },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: opts.forceCloseShortOnly ? '仅平空单请求已受理' : '单块平仓（executeDeLoop）已受理，请核对回执与持仓状态' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '单块平仓请求失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 待核对持仓归档 fl-dismiss ----
  const handleDismissPosition = async (positionId: string) => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      `确认将持仓 ${shortHex(positionId, 8, 4)} 标记为人工核实归档？\n（仅更新本地待核对状态，不会发送链上或交易所平仓委托，请确保链上 Morpho 与 Binance 仓位均已核实妥当）`,
      { title: '确认人工核实归档', confirmLabel: '确认归档', cancelLabel: '取消' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    setBusySync(`dismiss-${positionId}`);
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-dismiss',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/positions/${positionId}/dismiss`), {
          body: { requestId, note: '网页人工核实归档' },
          timeoutMs: 20_000,
        }),
        { accepts: reply => !reply.activePositions.some(p => p.id === positionId && p.status === 'attention') },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: `持仓 ${shortHex(positionId, 8, 4)} 已归档` });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '持仓归档失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 热钱包链上紧急锁定 emergencyPause ----
  const handleEmergencyPause = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress;
    if (!vaultAddr) {
      setNotice({ tone: 'warning', text: '尚未配置循环贷金库' });
      return;
    }
    if (snap.wallet.onchain?.vaultState?.paused) {
      setNotice({ tone: 'warning', text: '金库当前已处于链上锁定状态（paused = true），须由冷钱包 Owner 解锁' });
      return;
    }
    const snapOwner = snap.wallet.onchain?.vaultState?.owner ?? null;
    const snapPauseTxIds = new Set(snap.recentTxs.filter(t => t.kind === 'emergency_pause').map(t => t.id));
    const snapPauseTxHashes = new Set(
      snap.recentTxs.filter(t => t.kind === 'emergency_pause').map(t => t.txHash).filter((h): h is string => Boolean(h)),
    );
    const ok = await dialog.confirm(flashLoopEmergencyPauseConfirmText(snap), {
      title: '确认链上锁定循环贷金库 (emergencyPause)',
      confirmLabel: '确认立即锁死金库',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    if (
      cur.wallet.vaultAddress !== vaultAddr
      || cur.wallet.onchain?.vaultState?.paused === true
      || (cur.wallet.onchain?.vaultState?.owner ?? null) !== snapOwner
    ) {
      setNotice({ tone: 'warning', text: '确认期间金库状态已变更，已中止发送链上锁定' });
      return;
    }
    setBusySync('fl-emergency-pause');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-emergency-pause',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/vault/emergency-pause`), {
          body: { requestId, confirmWallet: vaultAddr },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply =>
            reply.wallet.onchain?.vaultState?.paused === true
            || reply.recentTxs.some(
              tx => tx.kind === 'emergency_pause' && !snapPauseTxIds.has(tx.id) && (!tx.txHash || !snapPauseTxHashes.has(tx.txHash)),
            ),
        },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'warning', text: '已广播 ApyxFlashLoopVault.emergencyPause() 主网交易并熔断停机，等待区块确认' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '发起金库链上锁定失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 重置连续回滚熔断水位 fl-reset-reverts ----
  const handleResetReverts = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress;
    if (!vaultAddr) {
      setNotice({ tone: 'warning', text: '尚未配置循环贷金库' });
      return;
    }
    const snapReverts = snap.stats.consecutiveReverts;
    const ok = await dialog.confirm(flashLoopResetRevertsConfirmText(snap), {
      title: '确认重置连续回滚熔断',
      confirmLabel: '确认重置熔断',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    if (cur.wallet.vaultAddress !== vaultAddr || cur.stats.consecutiveReverts !== snapReverts) {
      setNotice({ tone: 'warning', text: '确认期间金库或连续回滚状态已变更，已中止重置，请重新核对' });
      return;
    }
    setBusySync('fl-reset-reverts');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-reset-reverts',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/reset-reverts`), {
          body: { requestId, confirmWallet: vaultAddr },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.stats.consecutiveReverts === 0 && reply.haltReason === null && reply.status !== 'halted' },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: '连续回滚熔断水位已重置，核对无误后可手动重启会话' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '重置连续回滚熔断失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 保存策略配置（L089 乐观锁 + L204 恢复收敛） ----
  const handleSaveConfig = async () => {
    if (busyRef.current) return;
    const checked = validateFlashLoopConfigDraft(draftState.draft);
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    const submitSeq = editSeqRef.current;
    const submitRev = draftState.rev;
    setBusySync('fl-config');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-config',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/config`), {
          body: { requestId, expectedRevision: submitRev, config: checked.config },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.revision > submitRev },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        if (editSeqRef.current === submitSeq) {
          setDraftState({ rev: res.value.revision, dirty: false, draft: flashLoopConfigToDraft(res.value.config) });
        } else {
          setDraftState(prev => ({ ...prev, rev: res.value.revision, dirty: true }));
        }
        setNotice({ tone: 'info', text: `策略参数已保存（版本 #${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
        try {
          const latest = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, { timeoutMs: 12_000 });
          if (!dialog.isAlive()) return;
          onCommit?.(latest);
          if (editSeqRef.current === submitSeq) {
            setDraftState({ rev: latest.revision, dirty: false, draft: flashLoopConfigToDraft(latest.config) });
          } else if (latest.revision === submitRev + 1) {
            setDraftState(prev => ({ ...prev, rev: latest.revision, dirty: true }));
          }
        } catch (syncErr) {
          if (syncErr instanceof ApiError && syncErr.status === 401) { onExpired(); return; }
        }
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '保存循环贷策略参数失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- UnlockReceipt 链上查询追踪 ----
  const handleTrackUnlock = async () => {
    const id = trackTokenId.trim();
    if (!/^\d+$/.test(id)) {
      setNotice({ tone: 'error', text: '请输入非负整数 UnlockReceipt tokenId' });
      return;
    }
    setTrackLoading(true);
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/unlocks/track`, { body: { tokenId: id }, timeoutMs: 20_000 });
      onCommit?.(next);
      setTrackTokenId('');
      setNotice({ tone: 'info', text: `已查询并纳入追踪 UnlockReceipt #${id}` });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '查询 UnlockReceipt 失败');
    } finally {
      setTrackLoading(false);
    }
  };

  // ---- 历史分页加载 ----
  const loadHistory = async (mode: 'all' | FlashLoopMode, before?: string | null) => {
    historyAbortRef.current?.abort();
    const ctrl = new AbortController();
    historyAbortRef.current = ctrl;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const qs = new URLSearchParams({ limit: '30' });
      if (mode !== 'all') qs.set('mode', mode);
      if (before) qs.set('before', before);
      const res = await api<FlashLoopHistoryView>(`${APYX_FLASH_LOOP_BASE}/history?${qs.toString()}`, {
        timeoutMs: 12_000,
        signal: ctrl.signal,
      });
      if (!ctrl.signal.aborted) {
        setHistoryData(prev => (before && prev
          ? { items: [...prev.items, ...res.items], txs: prev.txs, nextCursor: res.nextCursor }
          : res));
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setHistoryError(error instanceof Error ? error.message : '加载循环贷历史失败');
    } finally {
      if (historyAbortRef.current === ctrl) {
        historyAbortRef.current = null;
        setHistoryLoading(false);
      }
    }
  };

  // 实时杠杆 & 防周末陈旧 CR 预览（随草稿实时刷新）
  const leveragePreview = useMemo(() => {
    const d = draftState.draft;
    const oc = state.wallet.onchain;
    const vs = oc?.vaultState;
    const ps = oc?.positionState;
    const curDebt = ps ? Number(rawToBigInt(ps.debtUsdc)) / 1e6 : 0;
    return previewFlashLoopLeverage({
      equityUsdc: Number(d.equityPerTradeUsdc),
      targetSafeLtvPct: Number(d.targetSafeLtvPct),
      vaultMaxLtvBps: vs?.ownerMaxLtvBps ?? 6_800,
      cappedCr: state.anchor.cappedCr,
      liveEstimatedCr: state.anchor.liveEstimatedCr,
      spotApyPriceUsdc: state.anchor.apySpotPrice,
      oraclePriceUsdc: state.morpho.oraclePrice,
      morphoAvailableUsdc: state.morpho.availableUsdc,
      morphoLiquidityBufferPct: parseOptionalFiniteNumber(d.morphoLiquidityBufferPct, state.config.morphoLiquidityBufferPct),
      minMorphoAvailableUsdc: parseOptionalFiniteNumber(d.minMorphoAvailableUsdc, state.config.minMorphoAvailableUsdc),
      currentDebtUsdc: curDebt,
      maxTotalDebtUsdc: parseOptionalFiniteNumber(d.maxTotalDebtUsdc, state.config.maxTotalDebtUsdc),
    });
  }, [draftState.draft, state.anchor, state.morpho, state.wallet.onchain, state.config]);

  const oc = state.wallet.onchain;
  const ps = oc?.positionState ?? null;
  const vs = oc?.vaultState ?? null;
  const liveBlocker = flashLoopLiveStartBlocker(state, liveError);
  const builderHosts = formatBuilderHosts(state.config.builderEndpoints);
  const hfNum = ps && rawToBigInt(ps.healthFactor1e4) > 0n && rawToBigInt(ps.healthFactor1e4) < 1_000_000_000n
    ? Number(rawToBigInt(ps.healthFactor1e4)) / 10_000
    : null;
  const hfTone = hfNum === null ? 'muted' : hfNum < 1.15 ? 'err' : hfNum < 1.3 ? 'warn' : 'ok';
  const serverRevAhead = draftState.dirty && state.revision !== draftState.rev;
  const hasRevertCircuitBreaker = state.stats.consecutiveReverts >= state.config.maxConsecutiveReverts
    || Boolean(state.haltReason && /回滚|revert/i.test(state.haltReason))
    || state.blockers.some(b => /回滚|revert/i.test(b));
  const nowMs = Date.now();

  return <div className="apyx-body apyx-fl-root">
    {/* 顶部低延迟通道与状态胶囊条 */}
    <div className="apyx-toolbar">
      <div className="apyx-health-strip" role="status" aria-label="循环贷通道与隔离状态">
        <span className={`apyx-pill ${FLASH_LOOP_STATUS_TONES[state.status]}`}>
          {FLASH_LOOP_STATUS_LABELS[state.status]}（{state.mode === 'live' ? '实盘' : '观察'}）
        </span>
        <span className={`apyx-pill ${FLASH_LOOP_WATCHER_TONES[state.watcher.state]}`}>
          {FLASH_LOOP_WATCHER_LABELS[state.watcher.state]}
          {state.watcher.lastBlockNumber ? ` #${state.watcher.lastBlockNumber}` : ''}
          {state.watcher.reconnectAttempts > 0 ? ` · 重连 ${state.watcher.reconnectAttempts}` : ''}
        </span>
        <span className={`apyx-pill ${state.config.submitMode === 'public_rpc' ? 'warn' : 'info'}`}>
          {state.config.submitMode === 'bundle' ? 'Bundle 私有防夹' : state.config.submitMode === 'private_tx' ? 'Protect 私有 RPC' : '公开 RPC'}
          {builderHosts.length > 0 ? ` · ${builderHosts.length} Builder` : ''}
        </span>
        <span className={`apyx-pill ${!state.config.enableBinanceHedge ? 'muted' : state.binance.externalConflict ? 'err' : state.binance.configured ? 'ok' : 'warn'}`}>
          Binance {state.binance.symbol} {!state.config.enableBinanceHedge ? '已关闭' : state.binance.externalConflict ? 'L205 冲突' : state.binance.configured ? `已连 (${state.binance.account ?? '主账户'})` : '未配置'}
        </span>
        <span className={`apyx-pill ${state.wallet.configured ? (vs?.paused ? 'err' : oc?.codeVerified ? 'ok' : 'warn') : 'muted'}`}>
          {state.wallet.configured ? (vs?.paused ? '金库已锁定' : oc?.codeVerified ? 'Vault 冷热分权已核验' : '金库核验中') : '金库未配置'}
        </span>
      </div>
      <div className="apyx-btn-row">
        <span className="apyx-mono-sub">
          {state.lastBlockNumber ? `块 #${state.lastBlockNumber}` : '等待块高'} · 更新 {fmtDateTime(state.updatedAt)}
        </span>
        <button type="button" className="apyx-seg-btn" onClick={() => void onRefresh()}>
          <RefreshCw size={12} aria-hidden="true" /> 刷新
        </button>
      </div>
    </div>

    {/* 顶层告警提示区 */}
    {liveError ? <Callout tone="error">状态轮询失败：{liveError}</Callout> : null}
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {state.haltReason ? <Callout tone="error">引擎已熔断停机：{state.haltReason}</Callout> : null}
    {state.lastError ? <Callout tone="warning">最近运行异常：{state.lastError}</Callout> : null}
    {state.binance.externalConflict ? <Callout tone="error">L205 持仓防撞拦截：{state.binance.externalConflict}</Callout> : null}
    {state.blockers.length > 0 ? (
      <Callout tone="warning">
        <strong>实盘阻断项（{state.blockers.length}）：</strong>
        {state.blockers.join('；')}
      </Callout>
    ) : null}

    {/* 区块 1：4 格实况 KPI 卡 */}
    <div className="apyx-kpis apyx-fl-kpis">
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>金库 Morpho 仓位（抵押 / 负债）</span>
          <span className={`apyx-pill ${hfTone}`}>
            LTV {formatLtvBps(ps?.ltvBps)} · HF {formatHealthFactor1e4(ps?.healthFactor1e4)}
          </span>
        </div>
        <strong className="num">
          {ps ? `${formatRawToken(rawToString(ps.collateralApy), 18, 2)} apy` : '—'} / {ps ? `$${formatRawToken(rawToString(ps.debtUsdc), 6, 0)}` : '—'}
        </strong>
        <small>
          金库可用 USDC {ps ? `$${formatRawToken(rawToString(ps.usdcBalance), 6, 2)}` : '—'} · 现货 apyUSD {ps ? formatRawToken(rawToString(ps.apyBalance), 18, 2) : '—'}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>Morpho apyUSD/USDC 池深与利率</span>
          <span className={`apyx-pill ${(state.morpho.utilization ?? 0) >= 0.95 ? 'err' : (state.morpho.utilization ?? 0) >= 0.85 ? 'warn' : 'ok'}`}>
            利用率 {fmtFractionPct(state.morpho.utilization, 1)}
          </span>
        </div>
        <strong className="num">
          {fmtCompactUsd(state.morpho.availableUsdc)} · {fmtFractionPct(state.morpho.borrowApy, 2)}
        </strong>
        <small>
          预言机价 {fmtUsdPrice(state.morpho.oraclePrice)} · Vault 兑换率 {fmtRatio(state.morpho.vaultRate, 4)} · 准入 ≥ {fmtCompactUsd(state.config.minMorphoAvailableUsdc)}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>保守锚与折价（防周末陈旧 CR）</span>
          <span className={`apyx-pill ${state.anchor.offHours ? 'warn' : 'ok'}`}>
            {state.anchor.offHours ? '美股休市钳制' : '交易时段'}
          </span>
        </div>
        <strong className="num">
          {fmtRatio(state.anchor.effectiveAnchorCr, 5)} · {state.anchor.discountPct !== null ? `${state.anchor.discountPct.toFixed(2)}%` : '—'}
        </strong>
        <small>
          官方 CR {fmtRatio(state.anchor.cappedCr, 5)} / 理论 {fmtRatio(state.anchor.liveEstimatedCr, 5)} · 安全 LTV 顶 {formatLtvBps(state.anchor.realAnchorLtvCapBps)}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>低延迟通道与累计战绩</span>
          <span className={`apyx-pill ${state.stats.consecutiveReverts > 0 ? 'warn' : 'ok'}`}>
            连败 {state.stats.consecutiveReverts}/{state.config.maxConsecutiveReverts}
          </span>
        </div>
        <strong className={`num${state.stats.totalRealizedPnlUsdc > 0 ? ' apyx-num-ok' : state.stats.totalRealizedPnlUsdc < 0 ? ' apyx-num-err' : ''}`}>
          {state.stats.totalRealizedPnlUsdc >= 0 ? '+' : '-'}${Math.abs(state.stats.totalRealizedPnlUsdc).toFixed(2)}
        </strong>
        <small>
          开仓 {state.stats.totalOpens} 笔 · 平仓 {state.stats.totalDeLoops} 笔 · 活动仓位 {state.activePositions.length} · Builder {builderHosts.slice(0, 2).join(' / ') || '未配'}
        </small>
      </div>
    </div>

    {/* 区块 2：金库接入与冷钱包操作区（自适应折叠） */}
    {state.wallet.configured ? (
      <FlashLoopOwnerConsole
        state={state}
        claimTokenIdSeed={claimSeedId}
        onClearClaimSeed={() => setClaimSeedId(null)}
        onRefresh={onRefresh}
        onCommit={onCommit}
        onExpired={onExpired}
        onCopy={copyTextSafe}
      />
    ) : (
      <FlashLoopSetupSection
        state={state}
        liveError={liveError}
        onRefresh={onRefresh}
        onCommit={onCommit}
        onExpired={onExpired}
        onCopy={copyTextSafe}
      />
    )}

    {/* 区块 3A：ParaSwap V6.2 / Pendle V4 / Direct 三路实时比价预览 */}
    <section className="apyx-card" aria-label="ParaSwap / Pendle / Direct 三路实时比价">
      <div className="apyx-card-head">
        <div>
          <h3><Route size={15} aria-hidden="true" /> ParaSwap V6.2 / Pendle V4 / Direct 三路实时比价</h3>
          <p className="apyx-ref-foot">
            主网实测提示：开仓（USDC → apyUSD）三路各有胜负；<strong>平仓（apyUSD → USDC）强烈推荐选「自动三路比价」让 Pendle V4 介入</strong>，滑点显著低于直走 Curve。
          </p>
        </div>
        <div className="apyx-tabs" role="tablist" aria-label="比价方向">
          <button type="button" role="tab" aria-selected={quoteDirection === 'open'} className={`apyx-seg-btn${quoteDirection === 'open' ? ' active' : ''}`} onClick={() => setQuoteDirection('open')}>
            开仓（USDC → apyUSD）
          </button>
          <button type="button" role="tab" aria-selected={quoteDirection === 'close'} className={`apyx-seg-btn${quoteDirection === 'close' ? ' active' : ''}`} onClick={() => setQuoteDirection('close')}>
            平仓（apyUSD → USDC）
          </button>
        </div>
      </div>

      <div className="apyx-form-grid">
        {quoteDirection === 'open' ? (
          <div className="apyx-field">
            <label>开仓自有本金（USDC，自动叠加规划闪电贷额）</label>
            <input type="text" value={quoteEquityUsdc} onChange={e => setQuoteEquityUsdc(e.target.value)} placeholder="2000" />
          </div>
        ) : (
          <div className="apyx-field">
            <div className="apyx-label-row">
              <label>平仓撤押 apyUSD（留空按当前全仓）</label>
              {ps && rawToBigInt(ps.collateralApy) > 0n ? (
                <button type="button" className="apyx-seg-btn" onClick={() => setQuoteWithdrawApy(formatRawToken(rawToString(ps.collateralApy), 18, 18))}>
                  填入金库抵押
                </button>
              ) : null}
            </div>
            <input type="text" value={quoteWithdrawApy} onChange={e => setQuoteWithdrawApy(e.target.value)} placeholder="留空按当前持仓" />
          </div>
        )}
        <div className="apyx-field">
          <label>路由策略</label>
          <select value={quoteRouterPref} onChange={e => setQuoteRouterPref(e.target.value as FlashLoopRouterPreference)}>
            {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field apyx-fl-align-end">
          <button type="button" className="button primary" disabled={quoteLoading} onClick={() => void handleQuote()}>
            {quoteLoading ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Search size={14} aria-hidden="true" />}
            <span>{quoteLoading ? '并行询价中…' : '实时三路比价'}</span>
          </button>
        </div>
      </div>

      {quoteError ? <Callout tone="error">{quoteError}</Callout> : null}

      {quoteResult ? (
        <div className="apyx-stack">
          <div className="apyx-fl-quote-meta">
            <span className="apyx-pill info">{quoteResult.direction === 'open' ? '开仓 USDC → apyUSD' : '平仓 apyUSD → USDC'}</span>
            <span className="apyx-mono-sub">
              输入规模：{quoteResult.direction === 'open'
                ? `${formatRawToken(quoteResult.inputAmountRaw, 6, 2)} USDC`
                : `${formatRawToken(quoteResult.inputAmountRaw, 18, 4)} apyUSD`}
            </span>
            {quoteResult.selected ? (
              <span className="apyx-pill ok">优胜路由：{FLASH_LOOP_ROUTER_SHORT[quoteResult.selected.routerMode]}</span>
            ) : (
              <span className="apyx-pill err">无可用路由</span>
            )}
            <span className="apyx-mono-sub">报价时间：{fmtDateTime(quoteResult.quotedAt)}</span>
          </div>
          {quoteResult.reason && !quoteResult.ok ? <Callout tone="warning">{quoteResult.reason}</Callout> : null}

          {quoteResult.sizing ? (
            <div className="apyx-fl-sizing-strip">
              <span>规划本金 <strong>${formatRawToken(quoteResult.sizing.equityUsdc6, 6, 2)}</strong></span>
              <span>0% 闪电贷 <strong>${formatRawToken(quoteResult.sizing.flashAmountUsdc6, 6, 2)}</strong></span>
              <span>边际 LTV <strong>{formatLtvBps(quoteResult.sizing.effectiveOracleLtvBps)}</strong> / 硬顶 {formatLtvBps(quoteResult.sizing.targetOracleLtvCapBps)}</span>
              <span>预期 HF <strong>{quoteResult.sizing.projectedHf !== null ? quoteResult.sizing.projectedHf.toFixed(3) : '—'}</strong></span>
              {quoteResult.sizing.reason ? <span className="apyx-num-warn">{quoteResult.sizing.reason}</span> : null}
            </div>
          ) : null}

          <div className="table-wrap">
            <table className="data apyx-table apyx-fl-quote-table">
              <thead>
                <tr>
                  <th>路由器</th>
                  <th>状态</th>
                  <th className="num">预计产出</th>
                  <th className="num">最低产出 (minOut)</th>
                  <th className="num">滑点上限</th>
                  <th className="num">预估 Gas</th>
                  <th className="num">耗时</th>
                  <th>路线说明 / 错误</th>
                </tr>
              </thead>
              <tbody>
                {quoteResult.candidates.length === 0 ? (
                  <tr><td colSpan={8}><TableEmpty>暂无路由候选结果</TableEmpty></td></tr>
                ) : quoteResult.candidates.map(cand => {
                  const isWinner = quoteResult.selected?.routerMode === cand.routerMode && cand.ok;
                  const outDec = quoteResult.direction === 'open' ? 18 : 6;
                  const outSym = quoteResult.direction === 'open' ? 'apyUSD' : 'USDC';
                  const slipBps = cand.ok ? computeRouteSlippageBps(cand.expectedOutRaw, cand.minOutRaw) : null;
                  return <tr key={cand.routerMode} className={isWinner ? 'apyx-fl-winner-row' : undefined}>
                    <td>
                      <strong>{FLASH_LOOP_ROUTER_SHORT[cand.routerMode]}</strong>
                      {isWinner ? <> <span className="apyx-pill ok">最优胜出</span></> : null}
                    </td>
                    <td><span className={`apyx-pill ${cand.ok ? 'ok' : 'err'}`}>{cand.ok ? '可用' : '不可用'}</span></td>
                    <td className="num">{cand.ok ? `${formatRawToken(cand.expectedOutRaw, outDec, 4)} ${outSym}` : '—'}</td>
                    <td className="num">{cand.ok ? `${formatRawToken(cand.minOutRaw, outDec, 4)} ${outSym}` : '—'}</td>
                    <td className="num">{slipBps !== null ? `${slipBps} bp` : '—'}</td>
                    <td className="num">{cand.estimatedGas ? Number(cand.estimatedGas).toLocaleString() : '—'}</td>
                    <td className="num">{cand.latencyMs} ms</td>
                    <td className="apyx-fl-note-cell">{cand.error ?? cand.routeSummary ?? (cand.directSubpath ?? '—')}</td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <p className="apyx-ref-foot">点击「实时三路比价」并行调用 ParaSwap V6.2、Pendle V4 与内置 Direct Curve/Vault 获取实时产出与 Gas 对比。</p>
      )}
    </section>

    {/* 区块 3B：运行控制与单块手动执行台 */}
    <section className="apyx-card" aria-label="单块循环贷运行控制">
      <div className="apyx-card-head">
        <h3><Zap size={15} aria-hidden="true" /> 运行控制与单块手动操作</h3>
        <span className={`apyx-pill ${FLASH_LOOP_STATUS_TONES[state.status]}`}>
          {FLASH_LOOP_STATUS_LABELS[state.status]} · 会话 {shortHex(state.sessionId, 8, 4)}
        </span>
      </div>

      <div className="apyx-btn-row">
        <button
          type="button"
          className="button secondary"
          disabled={busy !== null || (state.status === 'running' && state.mode === 'observe')}
          onClick={() => void handleStart('observe')}
        >
          <Play size={14} aria-hidden="true" /> 启动观察模式
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy !== null || liveBlocker !== null || (state.status === 'running' && state.mode === 'live')}
          title={liveBlocker ?? undefined}
          onClick={() => void handleStart('live')}
        >
          <Zap size={14} aria-hidden="true" /> 启动实盘循环贷
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={busy !== null || state.status !== 'running'}
          onClick={() => void handleScopedControl('pause')}
        >
          <Pause size={14} aria-hidden="true" /> 暂停新开仓
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={busy !== null || (state.status !== 'running' && state.status !== 'paused')}
          onClick={() => void handleScopedControl('stop')}
        >
          <Square size={14} aria-hidden="true" /> 停止会话
        </button>
      </div>
      {liveBlocker ? <p className="apyx-ref-foot">实盘启动预检提示：{liveBlocker}</p> : null}
      {hasRevertCircuitBreaker && state.wallet.configured ? (
        <Callout
          tone="warning"
          action={{
            label: busy === 'fl-reset-reverts' ? '重置中…' : '重置连续回滚熔断',
            onClick: () => { if (busy === null) void handleResetReverts(); },
          }}
        >
          {state.stats.consecutiveReverts < state.config.maxConsecutiveReverts && state.haltReason
            ? `已触发模拟回滚熔断（原因：${state.haltReason}；当前链上连续回滚 ${state.stats.consecutiveReverts}/${state.config.maxConsecutiveReverts}）。确认已排查滑点、Morpho 流动性或 Gas 护栏根因后，可手动重置熔断水位（重置后不会自动启动实盘）。`
            : `连续回滚计数已达熔断阈值（${state.stats.consecutiveReverts}/${state.config.maxConsecutiveReverts}）${state.haltReason ? `（${state.haltReason}）` : ''}。确认已排查滑点、Morpho 流动性或 Gas 护栏根因后，可手动重置熔断水位（重置后不会自动启动实盘）。`}
        </Callout>
      ) : null}

      <div className="apyx-vault-emg-grid">
        <div className="apyx-subcard">
          <div className="apyx-subcard-head">
            <h3>手动单块触发接针</h3>
            <span className="apyx-pill info">fl-trigger</span>
          </div>
          <div className="apyx-fl-inline-2">
            <div className="apyx-field">
              <label>单笔自有本金（USDC）</label>
              <input type="text" value={manualEquityUsdc} onChange={e => setManualEquityUsdc(e.target.value)} />
            </div>
            <div className="apyx-field">
              <label>路由偏好</label>
              <select value={manualRouterPref} onChange={e => setManualRouterPref(e.target.value as FlashLoopRouterPreference)}>
                {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
                  <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button primary"
              disabled={busy !== null || state.status !== 'running' || (!state.wallet.configured && state.mode !== 'observe')}
              title={state.status !== 'running' ? '请先启动观察或实盘会话' : (!state.wallet.configured && state.mode !== 'observe' ? '实盘需先部署或绑定金库' : undefined)}
              onClick={() => void handleManualTrigger()}
            >
              <Zap size={14} aria-hidden="true" /> 立即单块开仓
            </button>
          </div>
        </div>

        <div className="apyx-subcard apyx-danger-zone">
          <div className="apyx-subcard-head">
            <h3><AlertTriangle size={14} aria-hidden="true" /> 应急单块全平与链上锁死</h3>
            <span className="apyx-pill err">高危操作</span>
          </div>
          <p className="apyx-ref-foot">
            <code>executeDeLoop</code> 走 Morpho <code>onMorphoRepay</code> 零闪电贷平仓（100% 利用率仍可退）；<code>emergencyPause</code> 锁死后须冷钱包 <code>unpause()</code> 解除。
          </p>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || (!state.wallet.configured && state.mode !== 'observe' && !state.activePositions.some(p => p.mode === 'observe'))}
              onClick={() => void handleManualDeLoop({ closeAll: true, routerPreference: 'auto' })}
            >
              <Layers size={14} aria-hidden="true" /> 单块全平 (executeDeLoop)
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || !state.wallet.configured || Boolean(vs?.paused)}
              onClick={() => void handleEmergencyPause()}
            >
              <Lock size={14} aria-hidden="true" /> 链上锁定 (emergencyPause)
            </button>
            {hasRevertCircuitBreaker && state.wallet.configured ? (
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => void handleResetReverts()}
              >
                <RefreshCw size={14} aria-hidden="true" /> 重置连续回滚熔断
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>

    {/* 区块 3C：策略参数配置表单（带 L089 乐观锁 + 实时防周末陈旧 CR 杠杆/HF 预演） */}
    <section className="apyx-card" aria-label="循环贷策略参数配置">
      <div className="apyx-card-head">
        <div>
          <h3><Sliders size={15} aria-hidden="true" /> 循环贷策略参数与低延迟通道配置</h3>
          <p className="apyx-ref-foot">配置版本 #{state.revision} · 编辑中自动屏蔽后台 4s 轮询覆盖（L089 乐观锁）</p>
        </div>
        <div className="apyx-btn-row">
          {serverRevAhead ? (
            <button
              type="button"
              className="apyx-seg-btn"
              onClick={() => setDraftState({ rev: state.revision, dirty: false, draft: flashLoopConfigToDraft(state.config) })}
            >
              载入服务端最新 (#{state.revision})
            </button>
          ) : null}
          {draftState.dirty ? (
            <button
              type="button"
              className="apyx-seg-btn"
              onClick={() => setDraftState({ rev: state.revision, dirty: false, draft: flashLoopConfigToDraft(state.config) })}
            >
              放弃修改
            </button>
          ) : null}
          <button type="button" className="button primary" disabled={busy !== null || !draftState.dirty} onClick={() => void handleSaveConfig()}>
            <Save size={14} aria-hidden="true" /> {busy === 'fl-config' ? '保存中…' : '保存参数'}
          </button>
        </div>
      </div>

      {serverRevAhead ? (
        <Callout tone="warning">后台配置已更新至版本 #{state.revision}（你的草稿基于 #{draftState.rev}），保存前建议先「载入服务端最新」避免 409 冲突。</Callout>
      ) : null}

      {/* 防周末陈旧 CR 杠杆与健康因子实时预演条 */}
      <div className={`apyx-fl-preview-bar${leveragePreview.weekendClamped ? ' warn' : ''}`}>
        <div className="apyx-fl-preview-items">
          <span>
            保守锚 CR <strong>{fmtRatio(leveragePreview.conservativeAnchorCr, 5)}</strong>
          </span>
          <span>
            真实安全 LTV 上限 <strong>{leveragePreview.targetOracleLtvCapPct.toFixed(2)}%</strong>
          </span>
          <span>
            预估闪电贷 <strong>{fmtCompactUsd(leveragePreview.estFlashUsdc)}</strong>（有效杠杆 <strong>{leveragePreview.estLeverage.toFixed(2)}×</strong>）
          </span>
          <span>
            预言机 HF <strong>{leveragePreview.estOracleHf !== null ? leveragePreview.estOracleHf.toFixed(3) : '—'}</strong>
            {leveragePreview.weekendClamped && leveragePreview.estRealAnchorHf !== null
              ? <> · 周一补跌后 HF <strong>{leveragePreview.estRealAnchorHf.toFixed(3)}</strong></>
              : null}
          </span>
        </div>
        <small>{leveragePreview.note}</small>
      </div>

      <div className="apyx-form-grid">
        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.enabled} onChange={e => mutateDraft({ enabled: e.target.checked })} />
          <span>允许自动触发单块循环贷（服务冷启动仍强制停止）</span>
        </label>
        <div className="apyx-field">
          <label>最低折价触发线（%，4–40）</label>
          <input type="text" value={draftState.draft.minDiscountPct} onChange={e => mutateDraft({ minDiscountPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>回归退出目标比率（%，85–105）</label>
          <input type="text" value={draftState.draft.targetExitCrRatioPct} onChange={e => mutateDraft({ targetExitCrRatioPct: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>单笔自有本金（USDC，100–1M）</label>
          <input type="text" value={draftState.draft.equityPerTradeUsdc} onChange={e => mutateDraft({ equityPerTradeUsdc: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>最大总负债上限（USDC，0–10M）</label>
          <input type="text" value={draftState.draft.maxTotalDebtUsdc} onChange={e => mutateDraft({ maxTotalDebtUsdc: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>安全目标 LTV（%，10–78）</label>
          <input type="text" value={draftState.draft.targetSafeLtvPct} onChange={e => mutateDraft({ targetSafeLtvPct: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>紧急减仓触发 LTV（%，至少高于目标 +3%）</label>
          <input type="text" value={draftState.draft.emergencyDeLoopLtvPct} onChange={e => mutateDraft({ emergencyDeLoopLtvPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>Morpho 最低可用 USDC（1k–50M）</label>
          <input type="text" value={draftState.draft.minMorphoAvailableUsdc} onChange={e => mutateDraft({ minMorphoAvailableUsdc: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>Morpho 流动性缓冲比例（%，50–95）</label>
          <input type="text" value={draftState.draft.morphoLiquidityBufferPct} onChange={e => mutateDraft({ morphoLiquidityBufferPct: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>Morpho 借款 APY 上限（%，5–100）</label>
          <input type="text" value={draftState.draft.maxMorphoBorrowApyPct} onChange={e => mutateDraft({ maxMorphoBorrowApyPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>路由偏好</label>
          <select value={draftState.draft.routerPreference} onChange={e => mutateDraft({ routerPreference: e.target.value as FlashLoopRouterPreference })}>
            {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field">
          <label>兑换最大滑点（bps，10–500）</label>
          <input type="text" value={draftState.draft.maxSlippageBps} onChange={e => mutateDraft({ maxSlippageBps: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>交易提交通道</label>
          <select value={draftState.draft.submitMode} onChange={e => mutateDraft({ submitMode: e.target.value as FlashLoopSubmitMode })}>
            {(Object.keys(FLASH_LOOP_SUBMIT_LABELS) as FlashLoopSubmitMode[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_SUBMIT_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field">
          <label>最高 Gas 费（gwei，5–500）</label>
          <input type="text" value={draftState.draft.maxGasGwei} onChange={e => mutateDraft({ maxGasGwei: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>优先小费 priorityFee（gwei，0.1–100）</label>
          <input type="text" value={draftState.draft.priorityFeeGwei} onChange={e => mutateDraft({ priorityFeeGwei: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>ETH Gas 警戒下限（ETH，0.002–5）</label>
          <input type="text" value={draftState.draft.minEthGas} onChange={e => mutateDraft({ minEthGas: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>目标块偏移 deadlineBlock（1–10）</label>
          <input type="text" value={draftState.draft.blockDeadlineOffset} onChange={e => mutateDraft({ blockDeadlineOffset: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>执行冷却（秒，12–3600）</label>
          <input type="text" value={draftState.draft.cooldownSec} onChange={e => mutateDraft({ cooldownSec: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>连续回滚熔断次数（1–10）</label>
          <input type="text" value={draftState.draft.maxConsecutiveReverts} onChange={e => mutateDraft({ maxConsecutiveReverts: e.target.value })} />
        </div>
        <div className="apyx-field apyx-field-span-2">
          <label>低延迟 WebSocket RPC 节点（仅存于 0o600 金库凭据文件，不进入策略库）</label>
          <p className="apyx-ref-foot">
            当前节点：<code>{state.wallet.wsRpcHost ?? state.wallet.setup?.wsRpcHost ?? '未配置（HTTP 轮询兜底）'}</code> · 如需修改或清除，请前往上方「金库部署向导 / 冷钱包操作台 → 更换主网 HTTP / WS RPC 节点」面板。
          </p>
        </div>

        <div className="apyx-field apyx-field-span-3">
          <div className="apyx-label-row">
            <label>私有 Builder / Relay 端点列表（每行一个纯净源站 https://&lt;host&gt;，不可携带路径凭据或查询参数，最多 8 个）</label>
            <button
              type="button"
              className="apyx-seg-btn"
              onClick={() => mutateDraft({ builderEndpointsText: DEFAULT_FLASH_LOOP_BUILDERS.join('\n') })}
            >
              恢复默认 3 大 Builder
            </button>
          </div>
          <textarea
            className="apyx-fl-textarea"
            rows={3}
            value={draftState.draft.builderEndpointsText}
            onChange={e => mutateDraft({ builderEndpointsText: e.target.value })}
          />
        </div>

        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.enableBinanceHedge} onChange={e => mutateDraft({ enableBinanceHedge: e.target.checked })} />
          <span>联动 Binance STRCUSDT 自动做空对冲</span>
        </label>
        <div className="apyx-field">
          <label>STRC 对冲比率（0.5–1.0）</label>
          <input type="text" value={draftState.draft.hedgeRatio} onChange={e => mutateDraft({ hedgeRatio: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>对冲盘口点差上限（bps，10–300）</label>
          <input type="text" value={draftState.draft.hedgeMaxSpreadBps} onChange={e => mutateDraft({ hedgeMaxSpreadBps: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>STRC 急跌熔断阈值（%，1–30）</label>
          <input type="text" value={draftState.draft.maxStrcDropPct} onChange={e => mutateDraft({ maxStrcDropPct: e.target.value })} />
        </div>
      </div>
    </section>

    {/* 区块 4A：活动持仓表 */}
    <section className="apyx-card" aria-label="循环贷活动持仓">
      <div className="apyx-card-head">
        <h3>活动循环贷持仓（{state.activePositions.length}）</h3>
        <span className="apyx-mono-sub">支持单笔平仓、仅平 Binance 空单与待核对归档</span>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>时间 / 仓位</th>
              <th>模式 / 状态</th>
              <th className="num">本金 / 负债 (USDC)</th>
              <th className="num">抵押 apyUSD</th>
              <th className="num">入场价 / 锚 CR</th>
              <th>路由 / 开仓 Tx</th>
              <th className="num">STRC 空单 / 均价</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {state.activePositions.length === 0 ? (
              <tr><td colSpan={8}><TableEmpty>当前无活动循环贷持仓</TableEmpty></td></tr>
            ) : state.activePositions.map(pos => {
              const remainingShort = computeRemainingShortQty(pos.hedgeQty, pos.unwoundHedgeQty);
              const totalShort = Number(pos.hedgeQty ?? 0);
              return <tr key={pos.id}>
                <td>
                  <div>{fmtDateTime(pos.createdAt)}</div>
                  <span className="apyx-cell-sub apyx-mono">{shortHex(pos.id, 8, 4)}</span>
                </td>
                <td>
                  <span className={`apyx-pill ${pos.mode === 'live' ? 'info' : 'muted'}`}>{pos.mode === 'live' ? '实盘' : '观察'}</span>{' '}
                  <span className={`apyx-pill ${FLASH_LOOP_POS_STATUS_TONES[pos.status]}`}>{FLASH_LOOP_POS_STATUS_LABELS[pos.status]}</span>
                  {pos.attentionReason ? <small className="apyx-cell-sub apyx-num-err">{pos.attentionReason}</small> : null}
                </td>
                <td className="num">${pos.equityUsdc.toFixed(0)} / ${pos.debtUsdc.toFixed(0)}</td>
                <td className="num">{pos.collateralApy.toFixed(4)}</td>
                <td className="num">{fmtUsdPrice(pos.entryPriceUsdc)} / {fmtRatio(pos.entryAnchorCr, 4)}</td>
                <td>
                  <span>{FLASH_LOOP_ROUTER_SHORT[pos.routerUsed]}</span>
                  {pos.openTxHash ? (
                    <a href={etherscanTxUrl(pos.openTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-cell-sub apyx-link">
                      {shortHex(pos.openTxHash, 8, 6)} <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : null}
                </td>
                <td className="num">
                  {totalShort > 0
                    ? (remainingShort > 0
                      ? `净空 ${remainingShort} / 总 ${pos.hedgeQty} @ ${pos.hedgeAvgPrice ?? '—'}`
                      : `已平空（总 ${pos.hedgeQty}）`)
                    : '未对冲'}
                </td>
                <td>
                  <div className="apyx-btn-row">
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      disabled={busy !== null}
                      onClick={() => void handleManualDeLoop({ positionId: pos.id, routerPreference: 'auto' })}
                    >
                      单块平仓
                    </button>
                    {remainingShort > 0 ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        disabled={busy !== null}
                        onClick={() => void handleManualDeLoop({ positionId: pos.id, forceCloseShortOnly: true })}
                      >
                        仅平空单
                      </button>
                    ) : null}
                    {pos.status === 'attention' ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        disabled={busy !== null}
                        onClick={() => void handleDismissPosition(pos.id)}
                      >
                        核实归档
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>

    {/* 区块 4B：UnlockReceipt 3–20 天解锁凭证追踪表 */}
    <section className="apyx-card" aria-label="UnlockReceipt 解锁凭证追踪">
      <div className="apyx-card-head">
        <div>
          <h3>UnlockReceipt 3–20 天赎回解锁追踪（{state.unlocks.length}）</h3>
          <p className="apyx-ref-foot">
            合约 <code>{shortHex(FLASH_LOOP_CONTRACTS.unlockReceipt, 10, 6)}</code>：发起扣 0.10% 不可退预付费（无 cancel），<strong>硬锁 3 天</strong>，Day 3 费率 2.60% 线性降至 Day 20 0.10%。
          </p>
        </div>
        <div className="apyx-inline-form">
          <input
            type="text"
            placeholder="输入 UnlockReceipt tokenId 查询链上状态"
            value={trackTokenId}
            onChange={e => setTrackTokenId(e.target.value)}
          />
          <button type="button" className="button secondary" disabled={trackLoading} onClick={() => void handleTrackUnlock()}>
            {trackLoading ? '查询中…' : '追踪链上凭证'}
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>Token ID</th>
              <th className="num">解锁 apyUSD 份额</th>
              <th className="num">预计净 apxUSD</th>
              <th>发起 / 可领时间</th>
              <th>3–20 天动态费率阶段</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {state.unlocks.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>暂无追踪中的 UnlockReceipt 凭证（在上方输入 tokenId 即可查链上 getReceipt / previewClaim / isClaimable）</TableEmpty></td></tr>
            ) : state.unlocks.map(u => {
              const feeInfo = computeUnlockReceiptFeeInfo(u.createdAt, nowMs);
              const claimed = u.status === 'claimed' || Boolean(u.claimTxHash);
              const claimable = !claimed && (u.isClaimable ?? feeInfo.phase !== 'locked');
              return <tr key={u.tokenId}>
                <td className="apyx-mono">#{u.tokenId}</td>
                <td className="num">{rawToBigInt(u.apyShares) > 0n ? `${formatRawToken(u.apyShares, 18, 4)} apyUSD` : '—'}</td>
                <td className="num">{formatRawToken(u.previewClaimAssets || u.netApxAssets, 18, 4)} apxUSD</td>
                <td>
                  <div>{fmtDateTime(u.createdAt)}</div>
                  <span className="apyx-cell-sub">可领：{fmtDateTime(u.claimableAt)}</span>
                </td>
                <td className="apyx-fl-note-cell">{claimed ? '已领取完成' : feeInfo.label}</td>
                <td>
                  <span className={`apyx-pill ${claimed ? 'muted' : claimable ? 'ok' : 'warn'}`}>
                    {claimed ? '已领取' : claimable ? '可领取' : '3天硬锁中'}
                  </span>
                </td>
                <td>
                  {claimed && u.claimTxHash ? (
                    <a href={etherscanTxUrl(u.claimTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
                      查看 Tx <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      disabled={!claimable}
                      title={!claimable ? '尚在 3 天硬锁期内' : undefined}
                      onClick={() => {
                        setClaimSeedId(u.tokenId);
                        setNotice({ tone: 'info', text: `已将 UnlockReceipt #${u.tokenId} 带入上方「冷钱包 Owner 操作台 → 领取 UnlockReceipt」卡片` });
                      }}
                    >
                      带入冷钱包领取
                    </button>
                  )}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>

    {/* 区块 4C：近期单块交易与多 Builder 扇出回执表 */}
    <section className="apyx-card" aria-label="单块执行与多 Builder 回执">
      <div className="apyx-card-head">
        <h3>近期单块执行与多 Builder 扇出回执（{state.recentTxs.length}）</h3>
        <span className="apyx-mono-sub">Bundle / Protect 全败绝不滑落公开内存池 · 按规范 blockHash 结清</span>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>动作 / 模式</th>
              <th>状态</th>
              <th className="num">目标块 → 确认块</th>
              <th>路由 / 通道</th>
              <th>Builder 受理</th>
              <th className="num">Gas / 费用</th>
              <th>交易 / 备注</th>
            </tr>
          </thead>
          <tbody>
            {state.recentTxs.length === 0 ? (
              <tr><td colSpan={8}><TableEmpty>暂无单块执行交易记录</TableEmpty></td></tr>
            ) : state.recentTxs.map(tx => (
              <tr key={tx.id}>
                <td>{fmtDateTime(tx.createdAt)}</td>
                <td>
                  <strong>{FLASH_LOOP_TX_KIND_LABELS[tx.kind]}</strong>{' '}
                  <span className={`apyx-pill ${tx.mode === 'live' ? 'info' : 'muted'}`}>{tx.mode === 'live' ? '实盘' : '观察'}</span>
                </td>
                <td><span className={`apyx-pill ${FLASH_LOOP_TX_STATUS_TONES[tx.status]}`}>{FLASH_LOOP_TX_STATUS_LABELS[tx.status]}</span></td>
                <td className="num apyx-mono">
                  {tx.targetBlock ?? '—'} → {tx.blockNumber ?? '—'}
                </td>
                <td>
                  {tx.routerMode ? FLASH_LOOP_ROUTER_SHORT[tx.routerMode] : '—'}
                  <span className="apyx-cell-sub">{tx.submitMode}</span>
                </td>
                <td>{parseBuilderSummaryBadge(tx.builderSummaryJson)}</td>
                <td className="num">
                  {tx.gasUsed ? Number(tx.gasUsed).toLocaleString() : '—'}
                  {tx.feeEth !== null ? <span className="apyx-cell-sub">{tx.feeEth.toFixed(5)} ETH</span> : null}
                </td>
                <td className="apyx-fl-note-cell">
                  {tx.txHash ? (
                    <a href={etherscanTxUrl(tx.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link apyx-mono">
                      {shortHex(tx.txHash, 10, 6)} <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : '—'}
                  {tx.error ? <small className="apyx-cell-sub apyx-num-err">{tx.error}</small> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>

    {/* 折叠：历史仓位与执行归档查询 */}
    <details
      className="apyx-details"
      onToggle={e => {
        if ((e.currentTarget as HTMLDetailsElement).open && !historyData && !historyLoading) {
          void loadHistory(historyMode);
        }
      }}
    >
      <summary>
        <ChevronDown size={15} aria-hidden="true" />
        <span>历史已平仓循环贷与单块回执归档</span>
      </summary>
      <div className="apyx-details-body">
        <div className="apyx-btn-row">
          <div className="apyx-tabs" role="tablist" aria-label="历史模式筛选">
            {(['all', 'live', 'observe'] as const).map(m => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={historyMode === m}
                className={`apyx-seg-btn${historyMode === m ? ' active' : ''}`}
                onClick={() => {
                  setHistoryMode(m);
                  void loadHistory(m);
                }}
              >
                {m === 'all' ? '全部' : m === 'live' ? '实盘' : '观察'}
              </button>
            ))}
          </div>
          <button type="button" className="apyx-seg-btn" disabled={historyLoading} onClick={() => void loadHistory(historyMode)}>
            <RefreshCw size={12} className={historyLoading ? 'spin' : undefined} aria-hidden="true" /> 刷新历史
          </button>
        </div>

        {historyError ? <Callout tone="error">{historyError}</Callout> : null}

        <div className="table-wrap">
          <table className="data apyx-table apyx-exec-table">
            <thead>
              <tr>
                <th>开仓 / 平仓时间</th>
                <th>模式 / 状态</th>
                <th className="num">本金 / 负债</th>
                <th className="num">抵押 apyUSD</th>
                <th>路由</th>
                <th className="num">已实现盈亏</th>
                <th>开 / 平 Tx</th>
              </tr>
            </thead>
            <tbody>
              {!historyData || historyData.items.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>{historyLoading ? '正在读取循环贷历史…' : '暂无循环贷历史记录'}</TableEmpty></td></tr>
              ) : historyData.items.map(item => (
                <tr key={item.id}>
                  <td>
                    <div>{fmtDateTime(item.createdAt)}</div>
                    <span className="apyx-cell-sub">平：{fmtDateTime(item.closedAt)}</span>
                  </td>
                  <td>
                    <span className={`apyx-pill ${item.mode === 'live' ? 'info' : 'muted'}`}>{item.mode === 'live' ? '实盘' : '观察'}</span>{' '}
                    <span className={`apyx-pill ${FLASH_LOOP_POS_STATUS_TONES[item.status]}`}>{FLASH_LOOP_POS_STATUS_LABELS[item.status]}</span>
                  </td>
                  <td className="num">${item.equityUsdc.toFixed(0)} / ${item.debtUsdc.toFixed(0)}</td>
                  <td className="num">{item.collateralApy.toFixed(4)}</td>
                  <td>{FLASH_LOOP_ROUTER_SHORT[item.routerUsed]}</td>
                  <td className={`num${(item.realizedPnlUsdc ?? 0) > 0 ? ' apyx-num-ok' : (item.realizedPnlUsdc ?? 0) < 0 ? ' apyx-num-err' : ''}`}>
                    {item.realizedPnlUsdc !== null ? `${item.realizedPnlUsdc >= 0 ? '+' : '-'}$${Math.abs(item.realizedPnlUsdc).toFixed(2)}` : '—'}
                  </td>
                  <td className="apyx-mono">
                    {item.openTxHash ? <a href={etherscanTxUrl(item.openTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">{shortHex(item.openTxHash, 6, 4)}</a> : '—'}
                    {' / '}
                    {item.closeTxHash ? <a href={etherscanTxUrl(item.closeTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">{shortHex(item.closeTxHash, 6, 4)}</a> : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {historyData?.nextCursor ? (
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" disabled={historyLoading} onClick={() => void loadHistory(historyMode, historyData.nextCursor)}>
              {historyLoading ? '加载中…' : '加载更早记录'}
            </button>
          </div>
        ) : null}
      </div>
    </details>

    {/* 折叠：单块循环贷主网白名单合约地址速查 */}
    <details className="apyx-details">
      <summary>
        <ChevronDown size={15} aria-hidden="true" />
        <span>单块循环贷主网核心合约与路由白名单（以太坊主网）</span>
      </summary>
      <div className="apyx-details-body">
        <dl className="apyx-addr-grid">
          <div><dt>ParaSwap Augustus V6.2</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.paraswapV62}</dd></div>
          <div><dt>Pendle Router V4</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.pendleV4}</dd></div>
          <div><dt>UnlockReceipt (ERC-721)</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.unlockReceipt}</dd></div>
          <div><dt>Morpho apyUSD/USDC Market ID</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId}</dd></div>
          <div><dt>Morpho Oracle</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle}</dd></div>
          <div><dt>Morpho AdaptiveCurveIRM</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm}</dd></div>
        </dl>
      </div>
    </details>
  </div>;
}
