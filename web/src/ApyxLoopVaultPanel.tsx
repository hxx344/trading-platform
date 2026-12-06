// Apyx apyUSD 循环贷通用无特征金库（MorphoLoopVault）接入与冷钱包 Owner 操作台（R3）：
// - 未配置态：通过私有合约仓导出的 profile.json（零私钥）或手工 5 元组绑定已部署金库并落盘 Operator 热私钥（0o600）；
// - 已配置态：本机 5 元组身份核对（防服务端篡改）+ 3 步开跑检查清单 + EIP-6963 浏览器钱包直签 & 中性 Safe JSON 导出；
// - 所有 Owner 签名、Safe JSON 导出与入金地址复制均经懒加载 ./apyx-flash-loop-intent.ts 本地编码逐字节核验与冷钱包节点独立复核。
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  Circle,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Lock,
  Route,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Unlock,
  Upload,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import {
  flBindingMatchesWallet,
  flVaultIntentBlocker,
  sameFlAddress,
  type FlashLoopVaultBinding,
} from './apyx-flash-loop-binding.ts';
import {
  APYX_FLASH_LOOP_BASE,
  buildFlOwnerDeLoopRequest,
  buildFlOwnerWithdrawCollateralRequest,
  buildFlQuickDepositRequest,
  buildFlQuickWithdrawRequest,
  buildFlSetRouterRequest,
  buildFlashLoopOwnerCalldataRequest,
  buildFlashLoopRpcPatch,
  buildFlashLoopSafeTxBuilderJson,
  etherscanAddressUrl,
  etherscanTxUrl,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_OWNER_ACTIONS,
  flashLoopGuardSummary,
  flashLoopReadyChecklist,
  formatFlashLoopCalldataJson,
  formatRawToken,
  guardDraftFromFlashLoopSerialized,
  insecurePage,
  isNonZeroEthAddress,
  isValidBytes32Hex,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  MORPHO_APY_USDC_LLTV_18,
  parseFlashLoopProfileJson,
  rawToBigInt,
  rawToString,
  shortHex,
  validateFlashLoopBindDraft,
  type FlashLoopGuardDraft,
  type FlashLoopOwnerActionId,
  type FlashLoopOwnerCalldataDraft,
  type FlashLoopOwnerCalldataReply,
  type FlashLoopQuickWithdrawAsset,
  type FlashLoopQuoteSnapshot,
  type FlashLoopStateView,
  type FlashLoopVaultIntent,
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
  type Eip1193Provider,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

const FL_BROWSER_TX_NS = 'flash-loop';

interface FlashLoopPreview {
  intent: FlashLoopVaultIntent;
  call: FlashLoopOwnerCalldataReply;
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
      <label>静态最高买价（USDC / apyUSD，1e8 标度）</label>
      <input type="text" disabled={disabled} value={guard.maxBuyPrice} onChange={e => onChange({ maxBuyPrice: e.target.value })} placeholder="例如 1.50" />
    </div>
    <div className="apyx-field">
      <label>静态最低卖价（USDC / apyUSD，1e8 标度）</label>
      <input type="text" disabled={disabled} value={guard.minSellPrice} onChange={e => onChange({ minSellPrice: e.target.value })} placeholder="例如 1.55" />
    </div>
    <div className="apyx-field">
      <label>链上 LTV 硬顶（bps，1000–8599，严格低于 LLTV）</label>
      <input type="text" disabled={disabled} value={guard.maxLtvBps} onChange={e => onChange({ maxLtvBps: e.target.value })} placeholder="6800" />
    </div>
    <div className="apyx-field">
      <label>总债务硬顶（USDC）</label>
      <input type="text" disabled={disabled} value={guard.maxTotalDebt} onChange={e => onChange({ maxTotalDebt: e.target.value })} placeholder="50000" />
    </div>
    <div className="apyx-field">
      <label>单笔自有本金硬顶（USDC）</label>
      <input type="text" disabled={disabled} value={guard.maxEquityPerTx} onChange={e => onChange({ maxEquityPerTx: e.target.value })} placeholder="20000" />
    </div>
    <div className="apyx-field">
      <label>单笔平仓补债上限（USDC）</label>
      <input type="text" disabled={disabled} value={guard.maxEquityTopUpPerTx} onChange={e => onChange({ maxEquityTopUpPerTx: e.target.value })} placeholder="2000" />
    </div>
    <label className="apyx-check apyx-field-span-2">
      <input type="checkbox" disabled={disabled} checked={guard.allowOperatorDeLoop} onChange={e => onChange({ allowOperatorDeLoop: e.target.checked })} />
      <span>允许热钱包调用 executeDeLoop 平仓（开启时最低卖价须严格高于最高买价）</span>
    </label>
  </div>;
}

// ---- 未配置态：绑定私有仓离线部署的 MorphoLoopVault 通用循环贷金库 ----

function FlashLoopBindSection({
  state,
  onRememberBinding,
  onRefresh,
  onCommit,
  onExpired,
}: {
  state: FlashLoopStateView;
  onRememberBinding: (pin: FlashLoopVaultBinding) => void;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
}) {
  const profileFileRef = useRef<HTMLInputElement | null>(null);
  const [profileJsonInput, setProfileJsonInput] = useState('');
  const [vaultAddress, setVaultAddress] = useState('');
  const [expectedOwner, setExpectedOwner] = useState('');
  const [expectedCodeHash, setExpectedCodeHash] = useState('');
  const [marketId, setMarketId] = useState<string>(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);
  const [operatorPrivateKey, setOperatorPrivateKey] = useState('');
  const [rpcUrl, setRpcUrl] = useState('');
  const [wsRpcUrl, setWsRpcUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);

  const applyProfileJson = (rawText: string) => {
    const parsed = parseFlashLoopProfileJson(rawText);
    if (!parsed.ok) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    setVaultAddress(parsed.profile.vaultAddress);
    setExpectedCodeHash(parsed.profile.expectedCodeHash);
    setMarketId(parsed.profile.marketId);
    setExpectedOwner(parsed.profile.owner ?? '');
    setProfileJsonInput('');
    setNotice({
      tone: 'info',
      text: '已从 profile.json 填入循环贷金库地址、代码指纹、Market ID 与预期冷钱包 Owner；请核对后在下方录入 Operator 代理热私钥并绑定',
    });
  };

  const handleProfileFileChange = async (file: File | null | undefined) => {
    if (!file) return;
    if (file.size > 64 * 1024) {
      setNotice({ tone: 'error', text: 'profile.json 文件过大（上限 64 KB）' });
      return;
    }
    try {
      const content = await file.text();
      applyProfileJson(content);
    } catch {
      setNotice({ tone: 'error', text: '读取本地 profile.json 文件失败' });
    }
  };

  const handleBind = async () => {
    if (busyRef.current) return;
    const checked = validateFlashLoopBindDraft({
      vaultAddress,
      expectedOwner,
      expectedCodeHash,
      marketId,
      operatorPrivateKey,
      rpcUrl,
      wsRpcUrl,
    });
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const { flOperatorAddressFromKey } = await import('./apyx-flash-loop-intent.ts');
      const operatorAddr = flOperatorAddressFromKey(checked.payload.operatorPrivateKey);
      const pin: FlashLoopVaultBinding = {
        vaultAddress: checked.payload.vaultAddress,
        owner: checked.payload.expectedOwner,
        operator: operatorAddr,
        expectedCodeHash: checked.payload.expectedCodeHash,
        marketId: checked.payload.marketId,
      };
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/setup`, {
        body: checked.payload,
        timeoutMs: 25_000,
      });
      onRememberBinding(pin);
      onCommit?.(next);
      setOperatorPrivateKey('');
      setVaultAddress('');
      setExpectedOwner('');
      setExpectedCodeHash('');
      setProfileJsonInput('');
      setRpcUrl('');
      setWsRpcUrl('');
      setNotice({
        tone: 'info',
        text: '已核验链上状态并绑定通用循环贷金库（MorphoLoopVault），Operator 代理热私钥已原子落盘（0o600），资金与管理权仍由冷钱包 Owner 独占',
      });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '绑定通用循环贷金库失败' });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return <section className="apyx-card" aria-label="绑定通用循环贷金库">
    <div className="apyx-card-head">
      <h3><ShieldCheck size={15} aria-hidden="true" /> 绑定通用循环贷金库（MorphoLoopVault 冷热分权）</h3>
      <span className="apyx-pill warn">尚未绑定</span>
    </div>

    <div className="apyx-stack">
      {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
      {state.wallet.lastError ? <Callout tone="error">金库配置加载提示：{state.wallet.lastError}</Callout> : null}
      {typeof window !== 'undefined' && insecurePage(window.location) ? (
        <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
      ) : null}
      <Callout tone="info">
        公开仓库不内置任何循环贷合约源码或部署字节码。请先在私有合约仓离线部署通用无特征 <code>MorphoLoopVault</code> 并导出 <code>profile.json</code>（零私钥），在此导入后填入独立 Operator 代理热私钥即可完成绑定。
      </Callout>

      <div className="apyx-subcard" aria-label="导入循环贷 profile.json">
        <div className="apyx-subcard-head">
          <h3>快速导入 profile.json（零私钥）</h3>
          <div className="apyx-btn-row">
            <input
              ref={profileFileRef}
              type="file"
              accept=".json,application/json"
              className="visually-hidden"
              onChange={e => {
                void handleProfileFileChange(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button type="button" className="button secondary" disabled={busy} onClick={() => profileFileRef.current?.click()}>
              <Upload size={14} aria-hidden="true" /> 选择本地 profile.json
            </button>
          </div>
        </div>
        <div className="apyx-field">
          <label htmlFor="fl-profile-json">或直接粘贴私有合约仓导出的 MorphoLoopVault profile.json 内容</label>
          <textarea
            id="fl-profile-json"
            className="apyx-fl-textarea"
            rows={3}
            value={profileJsonInput}
            onChange={e => setProfileJsonInput(e.target.value)}
            placeholder='{"schemaVersion":1,"contractType":"MorphoLoopVault","chainId":1,"vaultAddress":"0x…","expectedCodeHash":"0x…","owner":"0x…","marketId":"0x9c28…"}'
          />
        </div>
        <div className="apyx-btn-row">
          <button type="button" className="button secondary" disabled={busy || !profileJsonInput.trim()} onClick={() => applyProfileJson(profileJsonInput)}>
            解析并填入表单
          </button>
        </div>
      </div>

      <div className="apyx-form-grid">
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor="fl-bind-vault">循环贷金库合约地址（以太坊主网已部署地址）</label>
          <input id="fl-bind-vault" type="text" value={vaultAddress} onChange={e => setVaultAddress(e.target.value)} placeholder="0x…" />
        </div>
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor="fl-bind-owner">预期冷钱包 Owner 地址（必填，录入时链上强核验）</label>
          <input id="fl-bind-owner" type="text" value={expectedOwner} onChange={e => setExpectedOwner(e.target.value)} placeholder="0x…" />
        </div>
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor="fl-bind-codehash">预期代码指纹 expectedCodeHash（keccak256(eth_getCode)）</label>
          <input id="fl-bind-codehash" type="text" value={expectedCodeHash} onChange={e => setExpectedCodeHash(e.target.value)} placeholder="0x…（64 位十六进制）" />
        </div>
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor="fl-bind-market">Morpho Market ID（apyUSD / USDC）</label>
          <input id="fl-bind-market" type="text" value={marketId} onChange={e => setMarketId(e.target.value)} placeholder={FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId} />
        </div>
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor="fl-bind-pk">Operator 代理热私钥（64 位 hex，绝不回显或入日志，与 CoW/ASTER/MEV 独立）</label>
          <input id="fl-bind-pk" type="password" autoComplete="off" value={operatorPrivateKey} onChange={e => setOperatorPrivateKey(e.target.value)} placeholder="0x…" />
        </div>
        <div className="apyx-field">
          <label htmlFor="fl-bind-rpc">自定义主网 HTTP RPC（可选，留空走公共节点）</label>
          <input id="fl-bind-rpc" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://..." />
        </div>
        <div className="apyx-field">
          <label htmlFor="fl-bind-ws">低延迟 WebSocket RPC（可选，wss://，用于 newHeads）</label>
          <input id="fl-bind-ws" type="text" value={wsRpcUrl} onChange={e => setWsRpcUrl(e.target.value)} placeholder="wss://..." />
        </div>
      </div>

      <div className="apyx-btn-row">
        <button type="button" className="button primary" disabled={busy} onClick={() => void handleBind()}>
          <KeyRound size={14} aria-hidden="true" /> {busy ? '链上核验中…' : '核验链上状态并绑定金库'}
        </button>
      </div>
    </div>
  </section>;
}

// ---- 已配置态：本机 5 元组核对 + 极简冷钱包 Owner 操作台 ----

function FlashLoopOwnerConsole({
  state,
  binding,
  liveError,
  latestQuote,
  onRememberBinding,
  onClearBinding,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: {
  state: FlashLoopStateView;
  binding: FlashLoopVaultBinding | null;
  liveError: string | null;
  latestQuote: FlashLoopQuoteSnapshot | null;
  onRememberBinding: (pin: FlashLoopVaultBinding) => void;
  onClearBinding: () => void;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;

  const w = state.wallet;
  const oc = w.onchain;
  const vs = oc?.vaultState ?? null;
  const ps = oc?.positionState ?? null;
  const vaultAddr = binding?.vaultAddress ?? '';
  const serverVaultAddr = w.vaultAddress ?? '';
  const ownerAddr = binding?.owner ?? '';
  const pendingOwnerAddr = vs?.pendingOwner && !isZeroEthAddress(vs.pendingOwner) ? vs.pendingOwner : '';
  const checklist = flashLoopReadyChecklist(state);

  const bindingMatches = flBindingMatchesWallet(binding, w);
  const bindingOperatorComplete = Boolean(binding && sameFlAddress(binding.operator, w.operatorAddress));
  const needsBindingConfirm = !bindingMatches || !bindingOperatorComplete;

  const [consoleOpen, setConsoleOpen] = useState<boolean>(() => !checklist.allDone || Boolean(vs?.paused) || needsBindingConfirm);
  const prevPausedRef = useRef<boolean>(Boolean(vs?.paused));

  // 本机 5 元组身份核对表单
  const pinFileRef = useRef<HTMLInputElement | null>(null);
  const [pinProfileText, setPinProfileText] = useState('');
  const [pinVault, setPinVault] = useState('');
  const [pinOwner, setPinOwner] = useState('');
  const [pinOperator, setPinOperator] = useState('');
  const [pinCodeHash, setPinCodeHash] = useState('');
  const [pinMarketId, setPinMarketId] = useState<string>(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);

  // 浏览器钱包连接与交易跟踪
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState('');
  const [walletConn, setWalletConn] = useState<BrowserWalletConnection | null>(null);
  const [pendingTx, setPendingTx] = useState<{ txHash: string; label: string; status: 'pending' | 'confirmed' | 'reverted' } | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const checkAbortRef = useRef<AbortController | null>(null);

  // 快捷操作卡草稿
  const [depositAmount, setDepositAmount] = useState(() => String(state.config.equityPerTradeUsdc));
  const [withdrawAsset, setWithdrawAsset] = useState<FlashLoopQuickWithdrawAsset>('USDC');
  const [withdrawAll, setWithdrawAll] = useState(true);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawTo, setWithdrawTo] = useState(() => ownerAddr);

  const [escapeRepayShares, setEscapeRepayShares] = useState('');
  const [escapeWithdrawApy, setEscapeWithdrawApy] = useState('');
  const [escapeMinUsdc, setEscapeMinUsdc] = useState('0');
  const [escapeRouterAddr, setEscapeRouterAddr] = useState<string>(FLASH_LOOP_CONTRACTS.pendleV4);
  const [escapeRouterData, setEscapeRouterData] = useState('');
  const [escapeDeadlineBlock, setEscapeDeadlineBlock] = useState(() => String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15));

  const [colWithdrawApy, setColWithdrawApy] = useState('');
  const [colWithdrawTo, setColWithdrawTo] = useState(() => ownerAddr);

  // 更换 RPC 节点
  const [rpcEditUrl, setRpcEditUrl] = useState('');
  const [clearRpcEdit, setClearRpcEdit] = useState(false);
  const [wsRpcEditUrl, setWsRpcEditUrl] = useState('');
  const [clearWsRpcEdit, setClearWsRpcEdit] = useState(false);

  // 离线 Safe JSON / Calldata 预览态（强绑定 provider 与 intent）
  const quickDraftSeq = useRef(0);
  const [exportedPreview, setExportedPreview] = useState<FlashLoopPreview | null>(null);

  // 高级 17 项底层 Owner Calldata 工具状态
  const [advDraft, setAdvDraft] = useState<FlashLoopOwnerCalldataDraft>(() => ({
    action: 'setGuardConfig',
    vaultAddress: vaultAddr,
    newOperator: '',
    newOwner: '',
    depositUsdcAmount: String(state.config.equityPerTradeUsdc),
    routerAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerAllowed: true,
    repayAssetsUsdc: '1000',
    repayShares: '',
    repayBy: 'assets',
    allowZeroRepay: false,
    withdrawCollateralApy: '100',
    minUsdcOut: '0',
    routerData: '',
    deadlineBlock: String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15),
    tokenAddress: APYX_CONTRACTS.usdc,
    to: ownerAddr,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    marketLoanToken: APYX_CONTRACTS.usdc,
    marketCollateralToken: APYX_CONTRACTS.apyUsd,
    marketOracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
    marketIrm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
    marketLltv: MORPHO_APY_USDC_LLTV_18.toString(),
    guard: guardDraftFromFlashLoopSerialized(vs),
  }));
  const [advPreview, setAdvPreview] = useState<FlashLoopPreview | null>(null);
  const [advError, setAdvError] = useState<string | null>(null);
  const advDraftSeqRef = useRef(0);
  const advGuardDirtyRef = useRef(false);
  const lastSyncRef = useRef({ vaultAddr, ownerAddr, guardSynced: Boolean(vs) });

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  const activeWallet = wallets.find(item => item.id === selectedWalletId) ?? wallets[0] ?? null;
  const providerRef = useRef(activeWallet?.provider);
  providerRef.current = activeWallet?.provider;

  const blockerFor = (body: FlashLoopVaultIntent) =>
    flVaultIntentBlocker(stateRef.current.wallet, binding, body, liveErrorRef.current);

  const visibleCall = (preview: FlashLoopPreview | null) =>
    preview && preview.provider === (activeWallet?.provider ?? null) && !blockerFor(preview.intent) ? preview.call : null;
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
  }, [binding, bindingMatches, bindingOperatorComplete]);

  useEffect(() => {
    const isPaused = Boolean(vs?.paused);
    if (!prevPausedRef.current && isPaused) setConsoleOpen(true);
    prevPausedRef.current = isPaused;
  }, [vs?.paused]);

  useEffect(() => {
    return discoverBrowserWallets(found => {
      setWallets(found);
      setSelectedWalletId(prev => (prev && found.some(item => item.id === prev) ? prev : (found[0]?.id ?? '')));
    });
  }, []);

  useEffect(() => {
    setWalletConn(null);
    if (!activeWallet) return;
    let alive = true;
    const sync = () => {
      quickDraftSeq.current += 1;
      advDraftSeqRef.current += 1;
      setExportedPreview(null);
      setAdvPreview(null);
      void readBrowserWalletState(activeWallet.provider).then(conn => {
        if (alive) setWalletConn(conn);
      }).catch(() => {
        if (alive) setWalletConn(null);
      });
    };
    void readBrowserWalletState(activeWallet.provider).then(conn => {
      if (alive) setWalletConn(conn);
    }).catch(() => {
      if (alive) setWalletConn(null);
    });
    activeWallet.provider.on?.('accountsChanged', sync);
    activeWallet.provider.on?.('chainChanged', sync);
    return () => {
      alive = false;
      activeWallet.provider.removeListener?.('accountsChanged', sync);
      activeWallet.provider.removeListener?.('chainChanged', sync);
    };
  }, [activeWallet]);

  const bindingFingerprint = binding
    ? `${binding.vaultAddress}|${binding.owner}|${binding.operator}|${binding.expectedCodeHash}|${binding.marketId}`
    : '';
  const prevBindingFpRef = useRef(bindingFingerprint);

  useEffect(() => {
    const prev = lastSyncRef.current;
    const vaultChanged = vaultAddr !== prev.vaultAddr;
    const bindingChanged = bindingFingerprint !== prevBindingFpRef.current;
    prevBindingFpRef.current = bindingFingerprint;
    const identityChanged = vaultChanged || ownerAddr !== prev.ownerAddr || bindingChanged;
    if (vaultChanged) advGuardDirtyRef.current = false;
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
    const needGuard = (!prev.guardSynced || vaultChanged) && Boolean(vs) && !advGuardDirtyRef.current;
    setAdvDraft(cur => ({
      ...cur,
      vaultAddress: !cur.vaultAddress || cur.vaultAddress === prev.vaultAddr ? vaultAddr : cur.vaultAddress,
      to: !cur.to || cur.to === prev.ownerAddr ? ownerAddr : cur.to,
      ...(needGuard && vs ? { guard: guardDraftFromFlashLoopSerialized(vs) } : {}),
    }));
    lastSyncRef.current = { vaultAddr, ownerAddr, guardSynced: prev.guardSynced || Boolean(vs) };
  }, [vaultAddr, ownerAddr, bindingFingerprint, vs]);

  useEffect(() => {
    const saved = serverVaultAddr ? readPendingBrowserTx({ kind: 'owner_action', vaultAddress: serverVaultAddr }, FL_BROWSER_TX_NS) : null;
    setPendingTx(saved?.txHash ? { txHash: saved.txHash, label: saved.label, status: 'pending' } : null);
    return () => {
      pollAbortRef.current?.abort();
      checkAbortRef.current?.abort();
    };
  }, [serverVaultAddr]);

  const updateAdvDraft = (
    patch: Partial<FlashLoopOwnerCalldataDraft> | ((prev: FlashLoopOwnerCalldataDraft) => FlashLoopOwnerCalldataDraft),
  ) => {
    advDraftSeqRef.current += 1;
    setAdvDraft(prev => (typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }));
    setAdvPreview(null);
    setAdvError(null);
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
    setPinProfileText('');
    setNotice({ tone: 'info', text: '已从 profile.json 填入本机核对字段，请核对后点击「核对并保存本机身份」' });
  };

  const handlePinFileChange = async (file: File | null | undefined) => {
    if (!file) return;
    if (file.size > 64 * 1024) {
      setNotice({ tone: 'error', text: 'profile.json 文件过大（上限 64 KB）' });
      return;
    }
    try {
      applyPinProfileJson(await file.text());
    } catch {
      setNotice({ tone: 'error', text: '读取本地 profile.json 文件失败' });
    }
  };

  const confirmBinding = () => {
    const expectedOwner = vs?.owner ?? w.expectedOwner;
    const cleanHash = pinCodeHash.trim().toLowerCase();
    const cleanMarket = pinMarketId.trim().toLowerCase();
    const cleanOp = pinOperator.trim();
    if (
      !sameFlAddress(pinVault, w.vaultAddress)
      || !sameFlAddress(pinOwner, expectedOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || cleanHash !== (w.expectedCodeHash ?? '').toLowerCase()
      || !isValidBytes32Hex(cleanMarket)
      || cleanMarket !== (w.marketId ?? '').toLowerCase()
      || (cleanOp && (!isNonZeroEthAddress(cleanOp) || !sameFlAddress(cleanOp, w.operatorAddress)))
    ) {
      setNotice({ tone: 'error', text: '输入的循环贷金库地址、冷钱包 Owner、Operator、代码指纹或 Market ID 与当前记录不一致' });
      return;
    }
    onRememberBinding({
      vaultAddress: pinVault.trim(),
      owner: pinOwner.trim(),
      operator: cleanOp,
      expectedCodeHash: cleanHash,
      marketId: cleanMarket,
    });
    setNotice({
      tone: 'info',
      text: cleanOp
        ? '已在本机保存核对过的循环贷金库 5 元组公开身份'
        : '已保存仅恢复模式的本机金库身份（未固定 Operator，已开放撤权/停机/逃生/提资；补填 Operator 后可解锁入金与改参）',
    });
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

  useEffect(() => {
    if (!pendingTx || pendingTx.status !== 'pending' || !activeWallet || !walletConn || !walletConn.isMainnet || busyRef.current) return;
    void checkPendingTxReceipt(true);
  }, [pendingTx?.txHash, activeWallet, walletConn?.address, walletConn?.chainIdHex]);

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

  /** 本地意图编码 + 服务端校验 + 逐字节比对 + 可选浏览器钱包节点独立链上复核。 */
  const fetchCalldata = async (body: FlashLoopVaultIntent, previewOnly = false): Promise<FlashLoopPreview | null> => {
    const blocker = blockerFor(body);
    if (blocker) throw new Error(blocker);
    try {
      const { encodeFlashLoopVaultIntent, verifyFlashLoopVaultIntent, verifyFlashLoopWalletVault } = await import('./apyx-flash-loop-intent.ts');
      const local = encodeFlashLoopVaultIntent(body);
      const [remote] = await Promise.all([
        api<unknown>(`${APYX_FLASH_LOOP_BASE}/vault/owner-calldata`, { body, timeoutMs: 25_000 }),
        previewOnly && activeWallet
          ? verifyFlashLoopWalletVault(activeWallet.provider, binding, body, pendingOwnerAddr || null)
          : null,
      ]);
      const currentBlocker = blockerFor(body);
      if (currentBlocker) throw new Error(currentBlocker);
      if (providerRef.current !== activeWallet?.provider) throw new Error('浏览器钱包已切换，请重新核验');
      return { intent: body, provider: activeWallet?.provider ?? null, call: verifyFlashLoopVaultIntent(local, remote) };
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
  ) => {
    if (busyRef.current || !preview) return;
    const seq = sequence.current;
    setBusySync('export');
    try {
      const checked = await fetchCalldata(preview.intent, true);
      if (checked && seq === sequence.current && checked.call.data === preview.call.data && dialog.isAlive()) {
        await write();
      }
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '导出前核验失败') });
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
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '入金地址核验失败') });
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
      return seq === draftSeq.current
        && curW.configured
        && curW.vaultAddress === snapId.vaultAddress
        && (curVs?.owner ?? null) === snapId.owner
        && curPending === snapId.pendingOwner;
    };

    try {
      const preview = await fetchCalldata(body, mode === 'safe' || !activeWallet);
      if (!preview || !dialog.isAlive() || seq !== draftSeq.current) return;
      const reply = preview.call;

      if (mode === 'safe') {
        if (!isSameIdentity()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权已变更，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({ tone: 'info', text: `已生成「${opts.title}」离线载荷（已通过本地逐字节核验），可下载中性 Safe JSON 或复制 Calldata` });
        return;
      }

      if (!activeWallet) {
        if (!isSameIdentity()) {
          setNotice({ tone: 'warning', text: '生成载荷期间金库绑定或链上所有权已变更，请核对后重新导出' });
          return;
        }
        setExportedPreview(preview);
        setNotice({ tone: 'warning', text: '未检测到浏览器钱包插件，已为你生成通过本地核验的离线 Safe JSON / Calldata 载荷' });
        return;
      }

      let conn = (await readBrowserWalletState(activeWallet.provider)) ?? (await connectBrowserWallet(activeWallet.provider));
      setWalletConn(conn);
      if (!conn.isMainnet) {
        await switchToEthereumMainnet(activeWallet.provider);
        conn = (await readBrowserWalletState(activeWallet.provider)) ?? (await connectBrowserWallet(activeWallet.provider));
        setWalletConn(conn);
      }
      if (!isSameIdentity()) {
        setNotice({ tone: 'warning', text: '连接钱包期间金库绑定或链上所有权已变更，已中止签名' });
        return;
      }

      let requiredFrom: string;
      if (opts.allowAnySender) {
        requiredFrom = conn.address;
      } else if (opts.requirePendingOwner) {
        if (snapId.pendingOwner) {
          requiredFrom = snapId.pendingOwner;
        } else if (snapOc?.stateReadUnauthorized && binding) {
          const { verifyFlashLoopWalletVault } = await import('./apyx-flash-loop-intent.ts');
          const verified = await verifyFlashLoopWalletVault(activeWallet.provider, binding, body, null);
          requiredFrom = verified.onchainPendingOwner;
        } else {
          throw new Error('当前链上无待接收的 pendingOwner，无法执行 acceptOwnership');
        }
      } else {
        const candidate = binding?.owner;
        if (!candidate || isZeroEthAddress(candidate)) {
          throw new Error('尚未核对本机金库冷钱包 Owner，已中止签名');
        }
        requiredFrom = candidate;
      }

      if (conn.address !== requiredFrom.toLowerCase()) {
        throw new Error(
          opts.requirePendingOwner
            ? `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是待接收的新 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包内切换账号`
            : `当前连接的钱包（${shortHex(conn.address, 8, 6)}）不是金库 Owner（${shortHex(requiredFrom, 8, 6)}），请在钱包内切换至冷钱包账号`,
        );
      }
      const rejectList = [
        ...(opts.rejectAddresses ?? []),
        w.operatorAddress,
      ].filter((a): a is string => Boolean(a && !isZeroEthAddress(a)));
      if (rejectList.some(a => a.toLowerCase() === conn.address)) {
        throw new Error('冷热分权拦截：当前浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包');
      }

      const ok = await dialog.confirm(
        [
          `确认使用 ${activeWallet.name} 在以太坊主网签署并广播以下交易？`,
          `操作：${reply.description}`,
          `发送钱包：${conn.address}`,
          `目标合约：${reply.to}`,
          `方法：${reply.method}`,
          '附带 ETH：0',
          ...(reply.warnings.length > 0 ? [`警示：${reply.warnings.join('；')}`] : []),
        ].join('\n'),
        { title: opts.title, confirmLabel: '唤起钱包签名', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;

      const { verifyFlashLoopWalletVault } = await import('./apyx-flash-loop-intent.ts');
      await verifyFlashLoopWalletVault(activeWallet.provider, binding, body, opts.requirePendingOwner ? requiredFrom : snapId.pendingOwner);
      if (!dialog.isAlive() || !isSameIdentity() || blockerFor(body)) {
        setNotice({ tone: 'warning', text: '确认期间金库绑定或链上所有权状态已变更，已中止广播，请核对后重试' });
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

  const handleGenerateAdvanced = async () => {
    if (busyRef.current) return;
    setAdvError(null);
    const req = buildFlashLoopOwnerCalldataRequest(advDraft, {
      currentBorrowShares: rawToString(ps?.borrowShares),
      marketLltv: vs?.lltv ?? MORPHO_APY_USDC_LLTV_18,
    });
    if (!req.ok) {
      setAdvError(req.error);
      return;
    }
    const seq = advDraftSeqRef.current;
    setBusySync('adv-gen');
    try {
      const preview = await fetchCalldata(req.body, true);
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

  const fundingError = blockerFor({ action: 'depositUsdc', vaultAddress: vaultAddr, amount: '1' });
  const recoveryError = blockerFor({ action: 'pause', vaultAddress: vaultAddr });
  const unpauseError = blockerFor({ action: 'unpause', vaultAddress: vaultAddr });
  const ownerMatches = Boolean(walletConn && ownerAddr && walletConn.address === ownerAddr.toLowerCase());
  const pendingOwnerMatches = Boolean(walletConn && pendingOwnerAddr && walletConn.address === pendingOwnerAddr.toLowerCase());
  const canSignOwner = Boolean(activeWallet && walletConn && walletConn.isMainnet && ownerAddr && ownerMatches);
  const canSignDeposit = Boolean(activeWallet && walletConn && walletConn.isMainnet && !fundingError);
  const canSignAccept = Boolean(activeWallet && walletConn && walletConn.isMainnet && (pendingOwnerMatches || Boolean(oc?.stateReadUnauthorized && binding)));
  const canSignAdvanced = advDraft.action === 'depositUsdc'
    ? canSignDeposit
    : advDraft.action === 'acceptOwnership'
      ? canSignAccept
      : canSignOwner;

  const ownerBtnTip = recoveryError
    ?? (!activeWallet
      ? '浏览器未检测到 MetaMask / Rabby 等插件，请点击「Safe JSON」'
      : !walletConn
        ? '请先点击上方「连接冷钱包」'
        : !walletConn.isMainnet
          ? '请先切换至以太坊主网'
          : !ownerAddr
            ? '请先在本机核对金库 5 元组身份'
            : !ownerMatches
              ? `当前连接账号不是金库 Owner（须为 ${shortHex(ownerAddr, 8, 6)}）`
              : undefined);

  const safeJsonExport = exportedCall ? buildFlashLoopSafeTxBuilderJson(exportedCall) : null;
  const advSafeExport = advReply ? buildFlashLoopSafeTxBuilderJson(advReply) : null;
  const closeQuoteSelected = latestQuote?.direction === 'close' && latestQuote.selected?.ok && latestQuote.selected.routerAddress
    ? latestQuote.selected
    : null;

  const psAllowed = oc?.paraswapAllowed ?? null;
  const pdAllowed = oc?.pendleAllowed ?? null;
  const psNextAllowed = psAllowed === false;
  const pdNextAllowed = pdAllowed === false;
  const psBtnBlocker = psNextAllowed ? unpauseError : recoveryError;
  const pdBtnBlocker = pdNextAllowed ? unpauseError : recoveryError;

  return <div className="apyx-stack">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}

    {/* 本机 5 元组身份核对卡片（防服务端篡改） */}
    {needsBindingConfirm ? (
      <section className="apyx-card" aria-label="核对本机循环贷金库身份">
        <div className="apyx-card-head">
          <h3>核对本机循环贷金库身份（5 元组防篡改）</h3>
          <div className="apyx-btn-row">
            <input
              ref={pinFileRef}
              type="file"
              accept=".json,application/json"
              className="visually-hidden"
              onChange={e => {
                void handlePinFileChange(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            <button type="button" className="button secondary" onClick={() => pinFileRef.current?.click()}>
              <Upload size={14} aria-hidden="true" /> 从 profile.json 导入核对
            </button>
          </div>
        </div>
        {bindingMatches && !bindingOperatorComplete ? (
          <Callout tone="warning">
            当前本机身份处于仅恢复模式（未固定 Operator），已允许撤权、暂停、逃生平仓与提资；如需入金、启用路由器或解除暂停，请补填已知 Operator 地址并保存。
          </Callout>
        ) : null}
        <p className="apyx-ref-foot">
          请从私有仓 <code>profile.json</code> 或离线部署记录填入公开 5 元组。本机核对通过后才开放冷钱包直签、Safe JSON 导出与入金地址复制；仅做逃生/撤权/提资时可留空 Operator。
        </p>
        <div className="apyx-field">
          <label htmlFor="fl-pin-profile">快速粘贴 profile.json（可选）</label>
          <textarea
            id="fl-pin-profile"
            className="apyx-fl-textarea"
            rows={2}
            value={pinProfileText}
            onChange={e => setPinProfileText(e.target.value)}
            placeholder='{"schemaVersion":1,"contractType":"MorphoLoopVault","chainId":1,...}'
          />
        </div>
        {pinProfileText.trim() ? (
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" onClick={() => applyPinProfileJson(pinProfileText)}>
              解析 profile.json 填入核对框
            </button>
          </div>
        ) : null}
        <div className="apyx-form-grid">
          <div className="apyx-field"><label htmlFor="fl-pin-vault">已知金库地址</label><input id="fl-pin-vault" value={pinVault} onChange={e => setPinVault(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-owner">冷钱包 Owner</label><input id="fl-pin-owner" value={pinOwner} onChange={e => setPinOwner(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-op">已知 Operator 地址（恢复模式可留空）</label><input id="fl-pin-op" value={pinOperator} onChange={e => setPinOperator(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-hash">代码指纹 expectedCodeHash</label><input id="fl-pin-hash" value={pinCodeHash} onChange={e => setPinCodeHash(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field apyx-field-span-2"><label htmlFor="fl-pin-market">Morpho Market ID</label><input id="fl-pin-market" value={pinMarketId} onChange={e => setPinMarketId(e.target.value)} placeholder={FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId} /></div>
        </div>
        <div className="apyx-btn-row">
          <button type="button" className="button primary" onClick={confirmBinding}>核对并保存本机身份</button>
        </div>
      </section>
    ) : null}

    {/* 链上异常提醒 */}
    {oc && (oc.codeHashMismatch || oc.codeMissing || (!oc.codeVerified && !oc.error)) ? (
      <Callout tone="error">循环贷金库代码指纹核验未通过：链上字节码哈希与录入的 expectedCodeHash 不一致或合约不存在，实盘已阻断。</Callout>
    ) : null}
    {oc?.stateReadUnauthorized ? (
      <Callout tone="warning">金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤权或轮换）。应急逃生与提资通道仍可经冷钱包节点核验后使用。</Callout>
    ) : null}
    {oc && oc.codeVerified && !oc.stateReadUnauthorized && vs && !oc.marketMatches ? (
      <Callout tone="error">金库链上 Morpho 市场参数（morpho / marketId / 币对 / lltv）与 apyUSD/USDC 预期不一致，实盘已阻断。</Callout>
    ) : null}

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
            disabled={busy !== null || !canSignOwner || Boolean(unpauseError)}
            title={unpauseError ?? ownerBtnTip}
            onClick={() => void executeOwnerAction('unpause-wallet', { action: 'unpause', vaultAddress: vaultAddr }, 'wallet', { title: '解除循环贷金库锁定 (unpause)' })}
          >
            <Unlock size={14} aria-hidden="true" /> 钱包直签 unpause
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={busy !== null || Boolean(unpauseError)}
            title={unpauseError ?? undefined}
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
          <span><strong>循环贷金库已就绪：</strong>指纹/市场核验通过 · USDC 本金到位 · Operator Gas 与路由白名单就绪（{shortHex(serverVaultAddr, 8, 6)}）</span>
        </div>
        <div className="apyx-pill-row">
          <span className={`apyx-pill ${oc?.paraswapAllowed ? 'ok' : 'muted'}`}>ParaSwap {oc?.paraswapAllowed ? '开' : '关'}</span>
          <span className={`apyx-pill ${oc?.pendleAllowed ? 'ok' : 'muted'}`}>Pendle {oc?.pendleAllowed ? '开' : '关'}</span>
        </div>
      </div>
    ) : (
      <section className="apyx-card" aria-label="开跑前 3 步检查清单">
        <div className="apyx-card-head">
          <h3><ShieldCheck size={15} aria-hidden="true" /> 循环贷金库开跑前 3 步检查</h3>
          <span className="apyx-pill info">MorphoLoopVault 冷热分权</span>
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
          <span>冷钱包 Owner 操作台与金库管理（{shortHex(serverVaultAddr, 8, 6)}）</span>
          <small>
            Owner {shortHex(vs?.owner ?? w.expectedOwner, 6, 4)} · Operator {shortHex(w.operatorAddress, 6, 4)} · 指纹 {shortHex(w.expectedCodeHash, 8, 6)} · 支持 EIP-6963 直签与中性 Safe JSON
          </small>
        </div>
        <div className="apyx-pill-row apyx-alerts-summary-right">
          <span className={`apyx-pill ${oc?.codeVerified ? 'ok' : 'err'}`}>{oc?.codeVerified ? '指纹已验' : '指纹未验'}</span>
          <span className="apyx-pill muted">USDC {formatRawToken(rawToString(ps?.loanBalance), 6, 2)}</span>
          <span className="apyx-pill muted">Gas {formatRawToken(oc?.operatorEthWei, 18, 4)} ETH</span>
        </div>
      </summary>

      <div className="apyx-details-body">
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
            <dt>循环贷金库地址（MorphoLoopVault）</dt>
            <dd className="apyx-mono apyx-inline-dd">
              <span>{shortHex(serverVaultAddr, 10, 8)}</span>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null || Boolean(fundingError)}
                title={fundingError ?? '通过冷钱包/服务端双重链上核验后复制入金地址'}
                onClick={() => void copyFundingAddress()}
              >
                <Copy size={12} aria-hidden="true" /> {copiedTag === 'vault' ? '已复制' : '核验并复制地址'}
              </button>
              {serverVaultAddr ? (
                <a href={etherscanAddressUrl(serverVaultAddr)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>冷钱包 Owner{pendingOwnerAddr ? '（存在待接管 pendingOwner）' : ''}</dt>
            <dd className="apyx-mono">
              {shortHex(vs?.owner ?? w.expectedOwner, 10, 8) || '读取中…'}
              {pendingOwnerAddr ? <small className="apyx-cell-sub apyx-num-warn">待接管：{shortHex(pendingOwnerAddr, 8, 6)}</small> : null}
              {!needsBindingConfirm ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  onClick={() => {
                    onClearBinding();
                    setNotice({ tone: 'info', text: '已清除本机 5 元组核对记录，请在上方重新核对或导入 profile.json' });
                  }}
                >
                  重设本机核对
                </button>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>Operator 热钱包 & 代码指纹</dt>
            <dd className="apyx-mono">
              {shortHex(w.operatorAddress, 10, 8)} · {shortHex(w.expectedCodeHash, 8, 6)}
              <small className="apyx-cell-sub">
                Gas {formatRawToken(oc?.operatorEthWei, 18, 5)} ETH · Nonce #{oc?.operatorNonce ?? '—'} · Flashbots ID {shortHex(w.flashbotsIdentityAddress, 6, 4)}
              </small>
            </dd>
          </div>
          <div>
            <dt>金库链上现货余额 & 7 项静态护栏</dt>
            <dd className="num">
              {formatRawToken(rawToString(ps?.loanBalance), 6, 2)} USDC · {formatRawToken(rawToString(ps?.collateralBalance), 18, 4)} apyUSD · {formatRawToken(rawToString(oc?.apxBalance), 18, 4)} apxUSD
              <small className="apyx-cell-sub">
                {flashLoopGuardSummary(vs, { paraswapAllowed: oc?.paraswapAllowed, pendleAllowed: oc?.pendleAllowed })}
              </small>
            </dd>
          </div>
        </dl>

        {/* 浏览器钱包连接条 */}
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
            <span className="apyx-ref-foot">未检测到浏览器钱包插件，全部操作均支持本地逐字节核验后导出中性 Safe Transaction Builder v1.0 JSON。</span>
          )}
        </div>

        {/* 5 张高频极简冷钱包操作卡 */}
        <div className="apyx-quick-grid">
          {/* 卡 1：向金库转入 USDC */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><ArrowDownToLine size={14} aria-hidden="true" /> 向金库转入 USDC 本金</h3>
              <span className="apyx-pill muted">余额 {formatRawToken(rawToString(ps?.loanBalance), 6, 0)}</span>
            </div>
            <div className="apyx-field">
              <label>转入数量（USDC）</label>
              <input type="text" value={depositAmount} onChange={e => { setDepositAmount(e.target.value); invalidateQuick(); }} placeholder="例如 2000" />
            </div>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignDeposit}
                title={fundingError ?? (!canSignDeposit ? '请连接以太坊主网钱包并完成本机身份核对' : undefined)}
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
                disabled={busy !== null || Boolean(fundingError)}
                title={fundingError ?? undefined}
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
                <select value={withdrawAsset} onChange={e => { setWithdrawAsset(e.target.value as FlashLoopQuickWithdrawAsset); invalidateQuick(); }}>
                  <option value="USDC">USDC</option>
                  <option value="apyUSD">apyUSD</option>
                  <option value="apxUSD">apxUSD</option>
                  <option value="ETH">ETH</option>
                </select>
              </div>
              <label className="apyx-check">
                <input type="checkbox" checked={withdrawAll} onChange={e => { setWithdrawAll(e.target.checked); invalidateQuick(); }} />
                <span>提取全部</span>
              </label>
            </div>
            {!withdrawAll ? (
              <div className="apyx-field">
                <label>提取数量（{withdrawAsset}）</label>
                <input type="text" value={withdrawAmount} onChange={e => { setWithdrawAmount(e.target.value); invalidateQuick(); }} placeholder="输入十进制数量" />
              </div>
            ) : null}
            <div className="apyx-field">
              <label>接收地址（默认冷钱包 Owner）</label>
              <input type="text" value={withdrawTo} onChange={e => { setWithdrawTo(e.target.value); invalidateQuick(); }} placeholder="0x…" />
            </div>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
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
                disabled={busy !== null || Boolean(recoveryError)}
                title={recoveryError ?? undefined}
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

          {/* 卡 3：外部路由器白名单开关 setRouter(router, allowed) */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Route size={14} aria-hidden="true" /> 路由器白名单独立开关</h3>
              <span className="apyx-pill muted">setRouter</span>
            </div>
            <div className="apyx-stack">
              <div className="apyx-inline-dd">
                <span>ParaSwap V6.2</span>
                <span className={`apyx-pill ${psAllowed === true ? 'ok' : 'warn'}`}>
                  {psAllowed === true ? '白名单已开' : psAllowed === false ? '未启用' : '状态未知'}
                </span>
              </div>
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null || !canSignOwner || Boolean(psBtnBlocker)}
                  title={psBtnBlocker ?? ownerBtnTip}
                  onClick={() => {
                    const req = buildFlSetRouterRequest(vaultAddr, FLASH_LOOP_CONTRACTS.paraswapV62, psNextAllowed);
                    if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                    void executeOwnerAction('rt-ps-w', req.body, 'wallet', { title: `${psNextAllowed ? '启用' : '禁用'} ParaSwap V6.2 路由白名单` });
                  }}
                >
                  <Send size={13} aria-hidden="true" /> 直签{psNextAllowed ? '启用' : '禁用'}
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null || Boolean(psBtnBlocker)}
                  title={psBtnBlocker ?? undefined}
                  onClick={() => {
                    const req = buildFlSetRouterRequest(vaultAddr, FLASH_LOOP_CONTRACTS.paraswapV62, psNextAllowed);
                    if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                    void executeOwnerAction('rt-ps-s', req.body, 'safe', { title: `${psNextAllowed ? '启用' : '禁用'} ParaSwap V6.2 路由白名单` });
                  }}
                >
                  <Download size={13} aria-hidden="true" /> Safe JSON{psNextAllowed ? '（启用）' : '（禁用）'}
                </button>
              </div>

              <div className="apyx-inline-dd">
                <span>Pendle Router V4（平仓主力）</span>
                <span className={`apyx-pill ${pdAllowed === true ? 'ok' : 'warn'}`}>
                  {pdAllowed === true ? '白名单已开' : pdAllowed === false ? '未启用' : '状态未知'}
                </span>
              </div>
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null || !canSignOwner || Boolean(pdBtnBlocker)}
                  title={pdBtnBlocker ?? ownerBtnTip}
                  onClick={() => {
                    const req = buildFlSetRouterRequest(vaultAddr, FLASH_LOOP_CONTRACTS.pendleV4, pdNextAllowed);
                    if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                    void executeOwnerAction('rt-pd-w', req.body, 'wallet', { title: `${pdNextAllowed ? '启用' : '禁用'} Pendle V4 路由白名单` });
                  }}
                >
                  <Send size={13} aria-hidden="true" /> 直签{pdNextAllowed ? '启用' : '禁用'}
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null || Boolean(pdBtnBlocker)}
                  title={pdBtnBlocker ?? undefined}
                  onClick={() => {
                    const req = buildFlSetRouterRequest(vaultAddr, FLASH_LOOP_CONTRACTS.pendleV4, pdNextAllowed);
                    if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                    void executeOwnerAction('rt-pd-s', req.body, 'safe', { title: `${pdNextAllowed ? '启用' : '禁用'} Pendle V4 路由白名单` });
                  }}
                >
                  <Download size={13} aria-hidden="true" /> Safe JSON{pdNextAllowed ? '（启用）' : '（禁用）'}
                </button>
              </div>
            </div>
            <p className="apyx-ref-foot">通用金库仅允许调用白名单外部路由器（无硬编码 Curve）；状态未知或 Operator 撤权后默认提供应急一键禁用（setRouter(..., false)）。</p>
          </div>

          {/* 卡 4：冷钱包危机逃生 ownerDeLoop */}
          <div className="apyx-subcard apyx-danger-zone">
            <div className="apyx-subcard-head">
              <h3><ShieldAlert size={14} aria-hidden="true" /> 危机逃生 ownerDeLoop</h3>
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={!ps || (rawToBigInt(ps.collateral) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)}
                  title={!ps ? '尚未读到链上金库仓位，请刷新状态后重试' : (rawToBigInt(ps.collateral) <= 0n && rawToBigInt(ps.borrowShares) <= 0n ? '当前金库链上无抵押且无借债（空仓）' : undefined)}
                  onClick={() => {
                    if (!ps || (rawToBigInt(ps.collateral) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)) return;
                    setEscapeRepayShares(rawToString(ps.borrowShares) ?? '0');
                    setEscapeWithdrawApy(formatRawToken(rawToString(ps.collateral), 18, 18));
                    setEscapeDeadlineBlock(String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15));
                    invalidateQuick();
                  }}
                >
                  带入全仓
                </button>
                {closeQuoteSelected ? (
                  <button
                    type="button"
                    className="apyx-seg-btn"
                    onClick={() => {
                      const canonicalRouter = sameFlAddress(closeQuoteSelected.routerAddress, FLASH_LOOP_CONTRACTS.pendleV4)
                        ? FLASH_LOOP_CONTRACTS.pendleV4
                        : sameFlAddress(closeQuoteSelected.routerAddress, FLASH_LOOP_CONTRACTS.paraswapV62)
                          ? FLASH_LOOP_CONTRACTS.paraswapV62
                          : closeQuoteSelected.routerAddress!;
                      setEscapeRouterAddr(canonicalRouter);
                      setEscapeRouterData(closeQuoteSelected.routerData);
                      setEscapeMinUsdc(formatRawToken(closeQuoteSelected.minOutRaw, 6, 6));
                      if (latestQuote?.inputAmountRaw) {
                        setEscapeWithdrawApy(formatRawToken(latestQuote.inputAmountRaw, 18, 18));
                      }
                      setEscapeDeadlineBlock(String((oc?.blockNumber ?? state.lastBlockNumber ?? 25_000_000) + 15));
                      invalidateQuick();
                    }}
                  >
                    带入最新平仓报价
                  </button>
                ) : null}
              </div>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>撤出抵押 apyUSD</label>
                <input type="text" value={escapeWithdrawApy} onChange={e => { setEscapeWithdrawApy(e.target.value); invalidateQuick(); }} placeholder="例 1000" />
              </div>
              <div className="apyx-field">
                <label>最低收回 USDC</label>
                <input type="text" value={escapeMinUsdc} onChange={e => { setEscapeMinUsdc(e.target.value); invalidateQuick(); }} placeholder="0" />
              </div>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>还债份额 borrowShares（0 = 零还债仅撤押）</label>
                <input type="text" value={escapeRepayShares} onChange={e => { setEscapeRepayShares(e.target.value); invalidateQuick(); }} placeholder="点「带入全仓」填入" />
              </div>
              <div className="apyx-field">
                <label>截止块高</label>
                <input type="text" value={escapeDeadlineBlock} onChange={e => { setEscapeDeadlineBlock(e.target.value); invalidateQuick(); }} />
              </div>
            </div>
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>白名单路由器</label>
                <select value={escapeRouterAddr} onChange={e => { setEscapeRouterAddr(e.target.value); invalidateQuick(); }}>
                  <option value={FLASH_LOOP_CONTRACTS.pendleV4}>Pendle Router V4（{pdAllowed === true ? '白名单开' : pdAllowed === false ? '未启用' : '状态未知'}）</option>
                  <option value={FLASH_LOOP_CONTRACTS.paraswapV62}>ParaSwap V6.2（{psAllowed === true ? '白名单开' : psAllowed === false ? '未启用' : '状态未知'}）</option>
                </select>
              </div>
              <div className="apyx-field">
                <label>routerData（0x…，至少 4 字节）</label>
                <input type="text" value={escapeRouterData} onChange={e => { setEscapeRouterData(e.target.value); invalidateQuick(); }} placeholder="0x…（可在下方平仓比价后带入）" />
              </div>
            </div>
            <p className="apyx-ref-foot">绕过 paused 与最低卖价护栏，仅守 minLoanOut 与路由器白名单，适合极端脱锚或锁定态冷钱包直接零闪电贷解杠杆。</p>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlOwnerDeLoopRequest({
                    vaultAddress: vaultAddr,
                    repayShares: escapeRepayShares,
                    withdrawCollateralApy: escapeWithdrawApy,
                    minUsdcOut: escapeMinUsdc,
                    router: escapeRouterAddr,
                    routerData: escapeRouterData,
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
                disabled={busy !== null || Boolean(recoveryError)}
                title={recoveryError ?? undefined}
                onClick={() => {
                  const req = buildFlOwnerDeLoopRequest({
                    vaultAddress: vaultAddr,
                    repayShares: escapeRepayShares,
                    withdrawCollateralApy: escapeWithdrawApy,
                    minUsdcOut: escapeMinUsdc,
                    router: escapeRouterAddr,
                    routerData: escapeRouterData,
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

          {/* 卡 5：提取 Morpho 抵押 apyUSD（外部协议解锁两步引导） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Lock size={14} aria-hidden="true" /> 提取抵押 apyUSD（外部解锁入口）</h3>
              <span className="apyx-pill info">ownerWithdrawCollateral</span>
            </div>
            <div className="apyx-field">
              <div className="apyx-label-row">
                <label>提取 Morpho 抵押 apyUSD 数量</label>
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={!ps || rawToBigInt(ps.collateral) <= 0n}
                  title={!ps ? '尚未读到金库链上抵押' : rawToBigInt(ps.collateral) <= 0n ? '当前无 Morpho 抵押品' : undefined}
                  onClick={() => {
                    if (!ps) return;
                    setColWithdrawApy(formatRawToken(rawToString(ps.collateral), 18, 18));
                    invalidateQuick();
                  }}
                >
                  全部抵押
                </button>
              </div>
              <input type="text" value={colWithdrawApy} onChange={e => { setColWithdrawApy(e.target.value); invalidateQuick(); }} placeholder="例 500（有债时须保持健康因子）" />
            </div>
            <div className="apyx-field">
              <label>接收冷钱包地址</label>
              <input type="text" value={colWithdrawTo} onChange={e => { setColWithdrawTo(e.target.value); invalidateQuick(); }} placeholder="0x…" />
            </div>
            <p className="apyx-ref-foot">
              <strong>外部解锁两步流程：</strong>通用金库不内置 Apyx 协议解锁调用。请先经本卡（或上方「提取金库代币」）将 <code>apyUSD</code> 提至冷钱包，再由冷钱包直接与 Apyx 协议发起 3–20 天解锁，并在下方凭证表输入 <code>tokenId</code> 追踪费率与可领时间。
            </p>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button primary"
                disabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
                title={ownerBtnTip}
                onClick={() => {
                  const req = buildFlOwnerWithdrawCollateralRequest(vaultAddr, colWithdrawApy, colWithdrawTo);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('col-w', req.body, 'wallet', { title: `提取 ${colWithdrawApy.trim()} apyUSD 抵押品` });
                }}
              >
                <Send size={13} aria-hidden="true" /> 钱包直签
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null || Boolean(recoveryError)}
                title={recoveryError ?? undefined}
                onClick={() => {
                  const req = buildFlOwnerWithdrawCollateralRequest(vaultAddr, colWithdrawApy, colWithdrawTo);
                  if (!req.ok) { setNotice({ tone: 'error', text: req.error }); return; }
                  void executeOwnerAction('col-s', req.body, 'safe', { title: `提取 ${colWithdrawApy.trim()} apyUSD 抵押品` });
                }}
              >
                <Download size={13} aria-hidden="true" /> Safe JSON
              </button>
            </div>
          </div>
        </div>

        {/* 离线中性 Safe Transaction Builder JSON 导出抽屉 */}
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
                    disabled={busy !== null}
                    onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => {
                      const ok = downloadJsonFile(safeJsonExport.filename, safeJsonExport.json);
                      setNotice({ tone: ok ? 'info' : 'error', text: ok ? `已下载 ${safeJsonExport.filename}，可直接拖入 Safe Transaction Builder` : '下载失败，请改用复制 Safe JSON' });
                    })}
                  >
                    <Download size={13} aria-hidden="true" /> 下载 Safe JSON
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy !== null}
                    onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('safe-json', safeJsonExport.json).then(() => undefined))}
                  >
                    <Copy size={13} aria-hidden="true" /> {copiedTag === 'safe-json' ? '已复制 Safe JSON' : '复制 Safe JSON'}
                  </button>
                </> : null}
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null}
                  onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('raw-call', formatFlashLoopCalldataJson(exportedCall)).then(() => undefined))}
                >
                  <Copy size={13} aria-hidden="true" /> {copiedTag === 'raw-call' ? '已复制 Calldata' : '复制原始 JSON'}
                </button>
                <button type="button" className="apyx-seg-btn" onClick={() => setExportedPreview(null)}>关闭</button>
              </div>
            </div>
            {exportedCall.warnings.length > 0 ? <Callout tone="warning">{exportedCall.warnings.join('；')}</Callout> : null}
            <pre className="apyx-code-block">{formatFlashLoopCalldataJson(exportedCall)}</pre>
          </div>
        ) : null}

        {/* 折叠：完整 17 项底层 Owner Calldata 工具 + RPC 节点与解绑管理 */}
        <details className="apyx-details">
          <summary><ChevronDown size={14} aria-hidden="true" /> <span><Terminal size={13} aria-hidden="true" /> 高级底层 Owner Calldata 工具（完整 17 项：setGuardConfig / setRouter / setMarket / ownerRepay / 更换 Operator / 移交 Owner）</span></summary>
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
              <div className="apyx-field">
                <label>目标金库地址</label>
                <input type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value })} />
              </div>

              {advDraft.action === 'depositUsdc' ? (
                <div className="apyx-field">
                  <label>转入 USDC 数量</label>
                  <input type="text" value={advDraft.depositUsdcAmount} onChange={e => updateAdvDraft({ depositUsdcAmount: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'setRouter' ? <>
                <div className="apyx-field">
                  <label>路由器合约地址</label>
                  <input type="text" value={advDraft.routerAddress} onChange={e => updateAdvDraft({ routerAddress: e.target.value })} />
                </div>
                <label className="apyx-check">
                  <input type="checkbox" checked={advDraft.routerAllowed} onChange={e => updateAdvDraft({ routerAllowed: e.target.checked })} />
                  <span>允许加入白名单（取消勾选即熔断禁用）</span>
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
                    <label>还债份额 repayShares（0 = 零还债仅撤押）</label>
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      disabled={!ps || (rawToBigInt(ps.collateral) <= 0n && rawToBigInt(ps.borrowShares) <= 0n)}
                      onClick={() => {
                        if (!ps) return;
                        updateAdvDraft({
                          repayShares: rawToString(ps.borrowShares) ?? '0',
                          withdrawCollateralApy: formatRawToken(rawToString(ps.collateral), 18, 18),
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
                  <label>白名单路由器地址</label>
                  <input type="text" value={advDraft.routerAddress} onChange={e => updateAdvDraft({ routerAddress: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>routerData（0x…）</label>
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

              {advDraft.action === 'setMarket' ? <>
                <div className="apyx-field"><label>loanToken</label><input type="text" value={advDraft.marketLoanToken} onChange={e => updateAdvDraft({ marketLoanToken: e.target.value })} /></div>
                <div className="apyx-field"><label>collateralToken</label><input type="text" value={advDraft.marketCollateralToken} onChange={e => updateAdvDraft({ marketCollateralToken: e.target.value })} /></div>
                <div className="apyx-field"><label>oracle</label><input type="text" value={advDraft.marketOracle} onChange={e => updateAdvDraft({ marketOracle: e.target.value })} /></div>
                <div className="apyx-field"><label>irm</label><input type="text" value={advDraft.marketIrm} onChange={e => updateAdvDraft({ marketIrm: e.target.value })} /></div>
                <div className="apyx-field"><label>lltv (1e18)</label><input type="text" value={advDraft.marketLltv} onChange={e => updateAdvDraft({ marketLltv: e.target.value })} /></div>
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

            {(advDraft.action === 'setGuardConfig' || advDraft.action === 'setMarket') ? (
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
                <Terminal size={14} aria-hidden="true" /> {busy === 'adv-gen' ? '核验并生成中…' : '核验并生成 Calldata'}
              </button>
              {advReply ? <>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || !canSignAdvanced}
                  title={!canSignAdvanced ? (ownerBtnTip ?? '不满足安全签名条件') : undefined}
                  onClick={() => {
                    const req = buildFlashLoopOwnerCalldataRequest(advDraft, {
                      currentBorrowShares: rawToString(ps?.borrowShares),
                      marketLltv: vs?.lltv ?? MORPHO_APY_USDC_LLTV_18,
                    });
                    if (!req.ok) { setAdvError(req.error); return; }
                    void executeOwnerAction('adv-send', req.body, 'wallet', {
                      allowAnySender: advDraft.action === 'depositUsdc',
                      requirePendingOwner: advDraft.action === 'acceptOwnership',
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
                    disabled={busy !== null}
                    onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => {
                      downloadJsonFile(advSafeExport.filename, advSafeExport.json);
                    })}
                  >
                    <Download size={14} aria-hidden="true" /> 下载 Safe JSON
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null}
                  onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => handleCopyTag('adv-json', formatFlashLoopCalldataJson(advReply)).then(() => undefined))}
                >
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
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null || state.status === 'running'}
                  title={state.status === 'running' ? '请先停止循环贷会话再移除配置' : undefined}
                  onClick={() => void handleResetWallet()}
                >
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

export function ApyxLoopVaultPanel({
  state,
  binding,
  onRememberBinding,
  onClearBinding,
  liveError,
  latestQuote,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: {
  state: FlashLoopStateView;
  binding: FlashLoopVaultBinding | null;
  onRememberBinding: (pin: FlashLoopVaultBinding) => void;
  onClearBinding: () => void;
  liveError: string | null;
  latestQuote: FlashLoopQuoteSnapshot | null;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}) {
  if (!state.wallet.configured) {
    return <FlashLoopBindSection
      state={state}
      onRememberBinding={onRememberBinding}
      onRefresh={onRefresh}
      onCommit={onCommit}
      onExpired={onExpired}
    />;
  }

  return <FlashLoopOwnerConsole
    state={state}
    binding={binding}
    liveError={liveError}
    latestQuote={latestQuote}
    onRememberBinding={onRememberBinding}
    onClearBinding={onClearBinding}
    onRefresh={onRefresh}
    onCommit={onCommit}
    onExpired={onExpired}
    onCopy={onCopy}
  />;
}
