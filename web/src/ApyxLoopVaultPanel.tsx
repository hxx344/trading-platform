// Apyx apyUSD 循环贷通用无特征金库（MorphoLoopVault）接入与冷钱包 Owner 操作台（R3）：
// - 未配置态：通过私有合约仓导出的 profile.json（零私钥）或手工 5 元组绑定已部署金库并落盘 Operator 热私钥（0o600）；
// - 已配置态：本机 5 元组身份核对（防服务端篡改）+ 3 步开跑检查清单 + EIP-6963 浏览器钱包直签 & 中性 Safe JSON 导出；
// - 所有 Owner 签名、Safe JSON 导出与入金地址复制均经懒加载 ./apyx-flash-loop-intent.ts 本地编码逐字节核验与冷钱包节点独立复核。
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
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
} from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { api, ApiError } from './api.ts';
import { ApyxOperatorRotation, loopRotation } from './ApyxOperatorRotation.tsx';
import { useDialogGuard } from './AppDialog.tsx';
import { downloadJsonFile } from './apyx-browser-utils.ts';
import {
  buildFlashLoopRejectAddresses,
  flBackendConflictReason,
  flBindingMatchesWallet,
  flPendingOwnerConflictReason,
  flVaultIntentBlocker,
  hasPinnedPoolSwapAdapter,
  isFlashLoopRecoveryIntent,
  normalizeOfflineFlashState,
  readFlashLoopBinding,
  sameFlAddress,
  type FlashLoopVaultBinding,
} from './apyx-flash-loop-binding.ts';
import { readVaultBinding } from './apyx-vault-binding.ts';
import {
  EMPTY_DEPLOY_SESSION,
  generateUniqueOperatorKey,
  operatorAddressFromPrivateKey,
  runWithTransientBindRetry,
  type AutoBindViewState,
  type DeployedProfileFile,
  type DeployedVaultResult,
  type DeploySessionMemory,
} from './apyx-vault-deploy.ts';
import {
  APYX_FLASH_LOOP_BASE,
  buildFlAddEquityBudgetRequest,
  buildFlOwnerDeLoopRequest,
  buildFlOwnerWithdrawCollateralRequest,
  buildFlQuickDepositApxRequest,
  buildFlQuickDepositRequest,
  buildFlQuickWithdrawRequest,
  buildFlSetRemainingEquityBudgetRequest,
  buildFlSetRouterRequest,
  buildFlashLoopOwnerCalldataRequest,
  buildFlashLoopRpcPatch,
  buildFlashLoopSafeTxBuilderJson,
  createIndependentSnapshotController,
  CURVE_ROUTER_NG_ADDRESS,
  DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  etherscanAddressUrl,
  evaluateOwnerDeLoopOracleFloor,
  findFlashLoopMarketById,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_OWNER_ACTIONS,
  flashLoopGuardSummary,
  flashLoopReadyChecklist,
  formatFlashLoopCalldataJson,
  formatHealthFactor1e4,
  formatLtvBps,
  formatRawToken,
  getFlashLoopMarket,
  guardDraftFromFlashLoopSerialized,
  insecurePage,
  isNonZeroEthAddress,
  isValidBytes32Hex,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  MORPHO_APY_USDC_LLTV_18,
  morphoOraclePriceToNumber,
  OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS,
  parseFlashLoopProfileJson,
  rawToBigInt,
  rawToString,
  recommendFlashLoopGuardDraft,
  resolveKnownEscapeRouterLabel,
  resolveOwnerDeLoopLowFloorAck,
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
  type IndependentSnapshotController,
  type IndependentSnapshotState,
} from './apyx-flash-loop-form.ts';
import { parseDecimalToScaledString } from './apyx-exec-form.ts';
import type {
  IndependentFlashLoopSnapshot,
  VerifiedFlashLoopPositionState,
  VerifiedOwnerDeLoopSimulation,
} from './apyx-flash-loop-intent.ts';
import {
  CommonAdvOwnerActionFields,
  connectAndEnsureMainnet,
  fetchCalldataWithRecoveryFallback,
  OfflineEmergencyBanner,
  PendingTxBanner,
  ProfileJsonFileButton,
  resolveQuickWithdrawEthWei,
  SafeCalldataExportDrawer,
  useBrowserWalletSession,
  useCopyTag,
  usePendingTxTracker,
  validateColdWalletSender,
  VaultChecklistCard,
  VaultPausedBanner,
  VaultWalletConnectionBar,
  WalletSafeActionRow,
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

const FL_BROWSER_TX_NS = 'flash-loop';

const FL_OFFLINE_RECOVERY_HINT_TAG = Symbol('flOfflineRecoveryHint');
function markFlSuggestOffline(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) {
    try {
      (err as Record<symbol, unknown>)[FL_OFFLINE_RECOVERY_HINT_TAG] = true;
    } catch { /* ignore */ }
  }
  return err;
}
function hasFlSuggestOfflineHint(err: unknown): boolean {
  return typeof err === 'object' && err !== null && Boolean((err as Record<symbol, unknown>)[FL_OFFLINE_RECOVERY_HINT_TAG]);
}

interface FlashLoopPreview {
  intent: FlashLoopVaultIntent;
  call: FlashLoopOwnerCalldataReply;
  provider: Eip1193Provider | null;
  unverifiedOffline: boolean;
  localEmergencyBypass: boolean;
  verifyOpts?: { allowZeroRepay?: boolean; allowLowOracleFloor?: boolean };
  onchainOperator?: string;
  onchainPosition?: VerifiedFlashLoopPositionState;
  deLoopSimulation?: VerifiedOwnerDeLoopSimulation;
}

interface ReadOnlyFlVerification {
  url: string;
  host: string;
  provider: Eip1193Provider;
  snapshot: IndependentFlashLoopSnapshot;
}

function formatSignedLoanDelta(
  deltaRaw: bigint,
  loanDecimals: number = APYX_DECIMALS.usdc,
  loanSymbol: string = loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC',
): string {
  const sign = deltaRaw < 0n ? '-' : '+';
  const abs = deltaRaw < 0n ? -deltaRaw : deltaRaw;
  return `${sign}${formatRawToken(abs.toString(), loanDecimals, 4)} ${loanSymbol}`;
}

function formatDeLoopSimulationLines(
  intent: Extract<FlashLoopVaultIntent, { action: 'ownerDeLoop' }>,
  pos?: VerifiedFlashLoopPositionState,
  sim?: VerifiedOwnerDeLoopSimulation,
  loanDecimals: number = APYX_DECIMALS.usdc,
  loanSymbol: string = loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC',
  adapterAddress?: string | null,
): string[] {
  const routerLabel = sim?.decodedRoute.routerLabel ?? resolveKnownEscapeRouterLabel(intent.router, adapterAddress) ?? '未知路由器';
  const lines = [
    `路由器：${routerLabel} (${intent.router})`,
    `还债份额 repayShares：${intent.repayShares}`,
    `撤出抵押 withdrawCollateral：${formatRawToken(intent.withdrawCollateral, APYX_DECIMALS.apyUsd, 6)} apyUSD`,
    `最低收回 minLoanOut：${formatRawToken(intent.minLoanOut, loanDecimals, 6)} ${loanSymbol}`,
    `截止块高 deadlineBlock：#${intent.deadlineBlock}`,
  ];
  if (sim) {
    lines.push(
      `routerData 本地解码：${sim.decodedRoute.summary}`,
      `已证明安全项：${sim.decodedRoute.provenChecks.join('、')}`,
      ...(sim.decodedRoute.unprovenAspects.length > 0
        ? [`⚠️ 未证明盲区：${sim.decodedRoute.unprovenAspects.join('；')}`]
        : []),
      ...(sim.decodedRoute.unknownPools.length > 0
        ? [`⚠️ 非白名单中间池/执行器：${sim.decodedRoute.unknownPools.join('、')}`]
        : []),
      `routerData keccak256：${sim.decodedRoute.dataHash}`,
      `独立预言机参考产出：${formatRawToken(sim.oracleFloor.oracleReferenceLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}（${(sim.oracleFloor.safeFloorRatioBps / 100).toFixed(2)}% 安全底线 ${formatRawToken(sim.oracleFloor.safeFloorLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}）`,
      `minLoanOut / 独立预言机：${(sim.oracleFloor.minOutToOracleBps / 100).toFixed(2)}%（较预言机${sim.oracleFloor.discountVsOraclePct >= 0 ? `折价 ${sim.oracleFloor.discountVsOraclePct.toFixed(2)}%` : `溢价 ${(-sim.oracleFloor.discountVsOraclePct).toFixed(2)}%`}）${sim.oracleFloor.belowSafeFloor ? ' ⚠️ 低于安全底线（已显式确认）' : ''}`,
      ...(sim.oracleFloor.mevSpreadVsSimBps !== null
        ? [`预演换回相对 minLoanOut 滑点留白（MEV 敞口）：${(sim.oracleFloor.mevSpreadVsSimBps / 100).toFixed(2)}%${sim.oracleFloor.mevSpreadVsSimBps > 500 ? ' ⚠️ 超过 5%，建议提高 minLoanOut' : ''}`]
        : []),
      `eth_call 预演还债：${formatRawToken(sim.repayAssets.toString(), loanDecimals, 4)} ${loanSymbol}`,
      `eth_call 预演换回：${formatRawToken(sim.loanFromSwap.toString(), loanDecimals, 4)} ${loanSymbol}`,
      `eth_call 预演净收回 loanToken：${formatSignedLoanDelta(sim.netLoanDelta, loanDecimals, loanSymbol)}`,
    );
  }
  if (pos) {
    lines.push(
      `链上实际仓位（独立节点）：抵押 ${formatRawToken(pos.collateral.toString(), APYX_DECIMALS.apyUsd, 4)} apyUSD · 负债 ${formatRawToken(pos.debt.toString(), loanDecimals, 4)} ${loanSymbol} · borrowShares=${pos.borrowShares.toString()} · LTV ${formatLtvBps(Number(pos.ltvBps))} · HF ${formatHealthFactor1e4(Number(pos.healthFactor1e4))}`,
    );
  }
  return lines;
}

function computeDeLoopOracleFloor(
  withdrawStr: string,
  minLoanStr: string,
  oraclePriceRaw: bigint,
  loanDecimals: number,
  loanSymbol: string,
) {
  const parsedWithdraw = withdrawStr.trim()
    ? parseDecimalToScaledString(withdrawStr, APYX_DECIMALS.apyUsd, '撤出抵押 apyUSD', { minRaw: 1n })
    : null;
  const parsedMinLoan = minLoanStr.trim()
    ? parseDecimalToScaledString(minLoanStr, loanDecimals, `最低收回 ${loanSymbol}`, { minRaw: 1n })
    : null;
  const preview = oraclePriceRaw > 0n && parsedWithdraw?.ok
    ? evaluateOwnerDeLoopOracleFloor({
      withdrawCollateralRaw: BigInt(parsedWithdraw.value),
      oraclePriceRaw,
      quotedMinLoanOutRaw: parsedMinLoan?.ok ? BigInt(parsedMinLoan.value) : 0n,
      loanDecimals,
      loanSymbol,
    })
    : null;
  return { preview, floor: parsedMinLoan?.ok ? preview : null, parsedWithdraw, parsedMinLoan };
}

function DeLoopSimulationNotice({
  preview,
  loanDecimals,
  loanSymbol,
  adapterAddress,
}: {
  preview: FlashLoopPreview | null;
  loanDecimals: number;
  loanSymbol: string;
  adapterAddress?: string | null;
}) {
  if (preview?.intent.action !== 'ownerDeLoop' || !preview.deLoopSimulation) return null;
  return (
    <Callout tone="info">
      <div className="apyx-stack">
        <strong>ownerDeLoop 独立节点预演与解码摘要：</strong>
        {formatDeLoopSimulationLines(preview.intent, preview.onchainPosition, preview.deLoopSimulation, loanDecimals, loanSymbol, adapterAddress).map((line, i) => (
          <span key={i} className="apyx-mono-sub">{line}</span>
        ))}
      </div>
    </Callout>
  );
}

const GUARD_TEXT_FIELDS: readonly [Exclude<keyof FlashLoopGuardDraft, 'allowOperatorDeLoop'>, string, string][] = [
  ['maxBuyPrice', '静态最高买价（loan/apyUSD 小数单价，0.10–5.00，非 1e8 整数）', '例如 1.02'],
  ['minSellPrice', '静态最低卖价（loan/apyUSD 小数单价，0.10–5.00，非 1e8 整数）', '例如 1.05'],
  ['emergencyMinSellPrice', '紧急降杠杆最低卖价（loan/apyUSD，0.10–5.00，须 ≤ 最低卖价）', '例如 0.80'],
  ['maxLtvBps', 'LTV 上限（bps，1000–8599，须低于 LLTV）', '6800'],
  ['emergencyLtvBps', '紧急降杠杆触发 LTV（bps，降价时须 ≥ maxLtvBps+200 且 < LLTV）', '7500'],
  ['maxTotalDebt', '总负债上限（loanToken）', '50000'],
  ['maxDebtIncreasePerTx', '单笔新增负债上限', '25000'],
  ['maxEquityPerTx', '单笔本金上限', '20000'],
  ['maxEquityTopUpPerTx', '单笔平仓补债上限（maxEquityTopUpPerTx）', '2000'],
  ['maxBribeEth', '单笔 Operator 贿赂硬顶（ETH，默认 0 禁用）', '0'],
];

function GuardFieldsGrid({ guard, onChange, disabled }: {
  guard: FlashLoopGuardDraft; onChange: (patch: Partial<FlashLoopGuardDraft>) => void; disabled?: boolean;
}) {
  return <div className="apyx-form-grid">
    {GUARD_TEXT_FIELDS.map(([key, label, placeholder]) => (
      <div key={key} className="apyx-field">
        <label>{label}</label>
        <input type="text" disabled={disabled} value={guard[key]} onChange={e => onChange({ [key]: e.target.value })} placeholder={placeholder} />
      </div>
    ))}
    <label className="apyx-check apyx-field-span-3">
      <input type="checkbox" disabled={disabled} checked={guard.allowOperatorDeLoop} onChange={e => onChange({ allowOperatorDeLoop: e.target.checked })} />
      <span>允许 Operator 热钱包平仓（开启时最低卖价须高于最高买价）</span>
    </label>
  </div>;
}

// ---- 未配置态：绑定私有仓离线部署的 MorphoLoopVault 通用循环贷金库 ----

const ApyxVaultDeployPanel = lazy(() => import('./ApyxVaultDeployPanel.tsx'));
const ApyxVaultDeployGuide = lazy(() => import('./ApyxVaultDeployPanel.tsx').then(m => ({ default: m.ApyxVaultDeployGuide })));

function FlashLoopBindSection({
  state,
  binding,
  otherModuleOperators = [],
  deploySession,
  onDeploySessionChange,
  onDeployedProfile,
  onOpenOfflineConsole,
  onRememberBinding,
  onRefresh,
  onCommit,
  onExpired,
}: {
  state: FlashLoopStateView;
  binding: FlashLoopVaultBinding | null;
  otherModuleOperators?: readonly (string | null | undefined)[];
  deploySession?: DeploySessionMemory;
  onDeploySessionChange?: Dispatch<SetStateAction<DeploySessionMemory>>;
  onDeployedProfile?: (profileFile: DeployedProfileFile) => void;
  onOpenOfflineConsole?: () => void;
  onRememberBinding: (pin: FlashLoopVaultBinding, options?: { offlineEmergency?: boolean }) => void;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
}) {
  const dialog = useDialogGuard();
  const [setupMode, setSetupMode] = useState<'deploy' | 'bind'>('deploy');
  const [profileJsonInput, setProfileJsonInput] = useState('');
  const [vaultAddress, setVaultAddress] = useState(() => deploySession?.lastDeployed?.result.vaultAddress ?? '');
  const [expectedOwner, setExpectedOwner] = useState(() => deploySession?.lastDeployed?.result.owner ?? '');
  const [expectedCodeHash, setExpectedCodeHash] = useState(() => deploySession?.lastDeployed?.result.expectedCodeHash ?? '');
  const [marketId, setMarketId] = useState<string>(() => deploySession?.lastDeployed?.result.marketId ?? FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);
  const [adapterAddress, setAdapterAddress] = useState('');
  const [adapterCodeHash, setAdapterCodeHash] = useState('');
  const [operatorPrivateKey, setOperatorPrivateKey] = useState('');
  const [deployOperatorKey, setDeployOperatorKey] = useState<string>(() => {
    if (deploySession?.operatorPrivateKey) return deploySession.operatorPrivateKey;
    try {
      return generateUniqueOperatorKey([
        state.wallet.operatorAddress,
        readVaultBinding()?.operator,
        readFlashLoopBinding()?.operator,
        ...otherModuleOperators,
      ]).privateKey;
    } catch {
      return '';
    }
  });
  const deployOperatorKeyRef = useRef(deployOperatorKey);
  deployOperatorKeyRef.current = deployOperatorKey;
  const [deployCustomKeyMode, setDeployCustomKeyMode] = useState(() => Boolean(deploySession?.customKeyMode));
  const knownOperators = useMemo(() => [state.wallet.operatorAddress], [state.wallet.operatorAddress]);
  const [deployRpcUrl, setDeployRpcUrl] = useState(() => deploySession?.rpcUrl ?? '');
  const deployRpcUrlRef = useRef(deployRpcUrl);
  deployRpcUrlRef.current = deployRpcUrl;
  const [deployWsRpcUrl, setDeployWsRpcUrl] = useState(() => deploySession?.wsRpcUrl ?? '');
  const deployWsRpcUrlRef = useRef(deployWsRpcUrl);
  deployWsRpcUrlRef.current = deployWsRpcUrl;
  const [autoBind, setAutoBind] = useState<AutoBindViewState>(() => {
    const saved = deploySession?.autoBind;
    if (saved?.status === 'binding') {
      return {
        status: 'failed',
        message: '自动绑定在切换页面或会话中断时已暂停，请点击「重试绑定」继续，或先备份私钥与下载 profile.json。',
        canRetry: true,
        profileFile: saved.profileFile ?? deploySession?.lastDeployed?.profileFile,
      };
    }
    return saved ?? { status: 'idle', message: null };
  });
  const lastDeployedRef = useRef<{ result: DeployedVaultResult; profileFile: DeployedProfileFile } | null>(deploySession?.lastDeployed ?? null);
  const autoBoundVaultRef = useRef<string | null>(null);
  const bindAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { bindAbortRef.current?.abort(); }, []);
  useEffect(() => {
    onDeploySessionChange?.({
      operatorPrivateKey: deployOperatorKey,
      customKeyMode: deployCustomKeyMode,
      rpcUrl: deployRpcUrl,
      wsRpcUrl: deployWsRpcUrl,
      lastDeployed: lastDeployedRef.current,
      autoBind,
    });
  }, [deployOperatorKey, deployCustomKeyMode, deployRpcUrl, deployWsRpcUrl, autoBind, onDeploySessionChange]);
  const [rpcUrl, setRpcUrl] = useState('');
  const [wsRpcUrl, setWsRpcUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<ApyxNotice | null>(null);

  const handleRegenerateDeployKey = (extraExclude: readonly (string | null | undefined)[] = []) => {
    try {
      const generated = generateUniqueOperatorKey([
        state.wallet.operatorAddress,
        readVaultBinding()?.operator,
        readFlashLoopBinding()?.operator,
        ...otherModuleOperators,
        ...extraExclude,
      ]);
      setDeployOperatorKey(generated.privateKey);
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '生成热钱包失败，请重试' });
    }
  };

  const runAutoBind = async (result: DeployedVaultResult, profileFile: DeployedProfileFile) => {
    if (busyRef.current || autoBoundVaultRef.current === result.vaultAddress) return;
    const key = deployOperatorKeyRef.current;
    const derived = operatorAddressFromPrivateKey(key);
    if (!derived || derived !== result.operator.toLowerCase()) {
      setAutoBind({
        status: 'missing-key',
        message: '循环贷金库已部署上链并核验指纹，合约信息已自动填入；当前内存没有对应的 Operator 私钥（可能刷新过页面或使用了外部地址），请前往「绑定已有金库」补填原私钥，或先下载 profile.json 留存。',
        canRetry: false,
        profileFile,
      });
      return;
    }
    const checked = validateFlashLoopBindDraft({
      vaultAddress: result.vaultAddress,
      expectedOwner: result.owner,
      expectedCodeHash: result.expectedCodeHash,
      marketId: result.marketId ?? FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
      operatorPrivateKey: key,
      rpcUrl: deployRpcUrlRef.current,
      wsRpcUrl: deployWsRpcUrlRef.current,
    });
    if (!checked.ok) {
      setAutoBind({ status: 'failed', message: `金库已上链，自动绑定参数校验未通过：${checked.error}`, canRetry: true, profileFile });
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    setAutoBind({ status: 'binding', message: '循环贷金库已上链并核验指纹，正在自动绑定到服务器…', profileFile });
    const ac = new AbortController();
    bindAbortRef.current?.abort();
    bindAbortRef.current = ac;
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
      const next = await runWithTransientBindRetry(
        () => api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/setup`, {
          body: checked.payload,
          timeoutMs: 25_000,
        }),
        {
          shouldAbort: () => !dialog.isAlive(),
          signal: ac.signal,
          onRetry: (nextAttempt, totalAttempts) => {
            if (!dialog.isAlive()) { ac.abort(); return; }
            setAutoBind({
              status: 'binding',
              message: `服务端节点尚未同步到新部署的区块，正在自动重试绑定（第 ${nextAttempt}/${totalAttempts} 次）…`,
              profileFile,
            });
          },
        },
      );
      if (!dialog.isAlive()) {
        autoBoundVaultRef.current = result.vaultAddress;
        onDeployedProfile?.(profileFile);
        onRememberBinding(pin, { offlineEmergency: false });
        onCommit?.(next);
        onDeploySessionChange?.({ ...EMPTY_DEPLOY_SESSION });
        return;
      }
      autoBoundVaultRef.current = result.vaultAddress;
      onDeployedProfile?.(profileFile);
      onRememberBinding(pin, { offlineEmergency: false });
      onCommit?.(next);
      setDeployOperatorKey('');
      setDeployCustomKeyMode(false);
      setDeployRpcUrl('');
      setDeployWsRpcUrl('');
      setOperatorPrivateKey('');
      setVaultAddress('');
      setExpectedOwner('');
      setExpectedCodeHash('');
      setAdapterAddress('');
      setAdapterCodeHash('');
      setProfileJsonInput('');
      setRpcUrl('');
      setWsRpcUrl('');
      lastDeployedRef.current = null;
      setAutoBind({ status: 'idle', message: null });
      onDeploySessionChange?.({ ...EMPTY_DEPLOY_SESSION });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        const failedState: AutoBindViewState = {
          status: 'failed',
          message: '登录会话已失效，请先点「备份私钥」并下载 profile.json 留存，再在新标签页重新登录后点「重试绑定」或前往绑定表单手动绑定。',
          canRetry: true,
          profileFile,
        };
        onDeploySessionChange?.(prev => ({
          ...prev,
          operatorPrivateKey: key,
          rpcUrl: deployRpcUrlRef.current,
          wsRpcUrl: deployWsRpcUrlRef.current,
          lastDeployed: { result, profileFile },
          autoBind: failedState,
        }));
        if (dialog.isAlive()) setAutoBind(failedState);
        onExpired();
        return;
      }
      if (!dialog.isAlive()) {
        onDeploySessionChange?.(prev => (
          prev.autoBind.status === 'binding'
          && prev.lastDeployed?.result.vaultAddress.toLowerCase() === result.vaultAddress.toLowerCase()
            ? {
                ...prev,
                operatorPrivateKey: key,
                rpcUrl: deployRpcUrlRef.current,
                wsRpcUrl: deployWsRpcUrlRef.current,
                lastDeployed: { result, profileFile },
                autoBind: {
                  status: 'failed',
                  message: '自动绑定在切换页面或会话中断时已暂停，请点击「重试绑定」继续，或先备份私钥与下载 profile.json。',
                  canRetry: true,
                  profileFile,
                },
              }
            : prev
        ));
        return;
      }
      const errText = error instanceof Error ? error.message : '绑定循环贷金库失败';
      setAutoBind({
        status: 'failed',
        message: `循环贷金库已上链（${shortHex(result.vaultAddress, 10, 8)}），自动绑定失败：${errText}。请点击重试，或切到绑定表单填写自定义主网 RPC 后绑定。`,
        canRetry: true,
        profileFile,
      });
    } finally {
      if (bindAbortRef.current === ac) bindAbortRef.current = null;
      busyRef.current = false;
      setBusy(false);
    }
  };

  const switchFromDeployToManualBind = () => {
    const last = lastDeployedRef.current;
    const key = deployOperatorKeyRef.current;
    if (last && operatorAddressFromPrivateKey(key) === last.result.operator.toLowerCase()) {
      setOperatorPrivateKey(key);
    }
    if (deployRpcUrlRef.current.trim() && !rpcUrl.trim()) setRpcUrl(deployRpcUrlRef.current.trim());
    if (deployWsRpcUrlRef.current.trim() && !wsRpcUrl.trim()) setWsRpcUrl(deployWsRpcUrlRef.current.trim());
    setSetupMode('bind');
  };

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
    setAdapterAddress(parsed.profile.adapterAddress ?? '');
    setAdapterCodeHash(parsed.profile.adapterCodeHash ?? '');
    setProfileJsonInput('');
    setNotice({
      tone: 'info',
      text: parsed.profile.adapterAddress
        ? '已从 profile.json 填入金库与 PoolSwapAdapter 信息，请核对后填写 Operator 热私钥并绑定'
        : '已从 profile.json 填入金库信息，请核对后填写 Operator 热私钥并绑定',
    });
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
      const cleanAdapter = adapterAddress.trim();
      const cleanAdapterHash = adapterCodeHash.trim().toLowerCase();
      const hasAnyAdapter = Boolean(cleanAdapter || cleanAdapterHash);
      if (hasAnyAdapter) {
        if (
          !isNonZeroEthAddress(cleanAdapter)
          || !isValidExpectedCodeHashInput(cleanAdapterHash)
          || sameFlAddress(cleanAdapter, checked.payload.vaultAddress)
          || sameFlAddress(cleanAdapter, checked.payload.expectedOwner)
          || sameFlAddress(cleanAdapter, operatorAddr)
        ) {
          setNotice({ tone: 'error', text: '固定 PoolSwapAdapter 时须成对提供有效的非零地址与 32 字节 adapterCodeHash（且不能与金库/Owner/Operator 重合），或点击清除' });
          return;
        }
      }
      const pin: FlashLoopVaultBinding = {
        vaultAddress: checked.payload.vaultAddress,
        owner: checked.payload.expectedOwner,
        operator: operatorAddr,
        expectedCodeHash: checked.payload.expectedCodeHash,
        marketId: checked.payload.marketId,
        ...(hasAnyAdapter ? { adapterAddress: cleanAdapter, adapterCodeHash: cleanAdapterHash } : {}),
      };
      const setupBody = hasPinnedPoolSwapAdapter(pin)
        ? { ...checked.payload, adapterAddress: pin.adapterAddress }
        : checked.payload;
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/wallet/setup`, {
        body: setupBody,
        timeoutMs: 25_000,
      });
      if (sameFlAddress(lastDeployedRef.current?.result.vaultAddress, checked.payload.vaultAddress) && lastDeployedRef.current) {
        onDeployedProfile?.(lastDeployedRef.current.profileFile);
      }
      onRememberBinding(pin, { offlineEmergency: false });
      onCommit?.(next);
      setDeployOperatorKey('');
      setDeployCustomKeyMode(false);
      setDeployRpcUrl('');
      setDeployWsRpcUrl('');
      setOperatorPrivateKey('');
      setVaultAddress('');
      setExpectedOwner('');
      setExpectedCodeHash('');
      setAdapterAddress('');
      setAdapterCodeHash('');
      setProfileJsonInput('');
      setRpcUrl('');
      setWsRpcUrl('');
      lastDeployedRef.current = null;
      setAutoBind({ status: 'idle', message: null });
      onDeploySessionChange?.({ ...EMPTY_DEPLOY_SESSION });
      setNotice({
        tone: 'info',
        text: '已绑定循环贷金库，Operator 热私钥已保存；资金与管理权仍只归冷钱包 Owner',
      });
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '绑定循环贷金库失败' });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleSaveOfflineEmergencyBinding = async () => {
    if (busyRef.current) return;
    const cleanVault = vaultAddress.trim();
    const cleanOwner = expectedOwner.trim();
    const cleanHash = expectedCodeHash.trim().toLowerCase();
    const cleanMarket = marketId.trim().toLowerCase();
    const cleanAdapter = adapterAddress.trim();
    const cleanAdapterHash = adapterCodeHash.trim().toLowerCase();
    if (
      !isNonZeroEthAddress(cleanVault)
      || !isNonZeroEthAddress(cleanOwner)
      || sameFlAddress(cleanVault, cleanOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || !isValidBytes32Hex(cleanMarket)
      || !findFlashLoopMarketById(cleanMarket)
    ) {
      setNotice({ tone: 'error', text: '请先从本机 profile.json 填入有效的循环贷金库地址、冷钱包 Owner、expectedCodeHash 与 Market ID' });
      return;
    }
    const hasAnyAdapter = Boolean(cleanAdapter || cleanAdapterHash);
    if (hasAnyAdapter) {
      if (
        !isNonZeroEthAddress(cleanAdapter)
        || !isValidExpectedCodeHashInput(cleanAdapterHash)
        || sameFlAddress(cleanAdapter, cleanVault)
        || sameFlAddress(cleanAdapter, cleanOwner)
      ) {
        setNotice({ tone: 'error', text: '固定 PoolSwapAdapter 时须成对提供有效的非零地址与 32 字节 adapterCodeHash（且不能与金库/Owner 重合），或先清除' });
        return;
      }
    }
    const ok = await dialog.confirm(
      [
        '确认以「纯本机应急恢复模式」保存循环贷金库绑定并绕过后端？',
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
      operator: '',
      expectedCodeHash: cleanHash,
      marketId: cleanMarket,
      ...(hasAnyAdapter ? { adapterAddress: cleanAdapter, adapterCodeHash: cleanAdapterHash } : {}),
    }, { offlineEmergency: true });
  };

  return <section className="apyx-card" aria-label="绑定通用循环贷金库">
    <div className="apyx-card-head">
      <h3><ShieldCheck size={15} aria-hidden="true" /> {setupMode === 'deploy' ? '一键部署新循环贷金库' : '绑定已有循环贷金库'}</h3>
      <div className="apyx-btn-row">
        <div className="apyx-tabs" role="tablist" aria-label="循环贷金库接入方式">
          <button
            type="button"
            role="tab"
            aria-selected={setupMode === 'deploy'}
            className={`apyx-seg-btn${setupMode === 'deploy' ? ' active' : ''}`}
            disabled={busy}
            onClick={() => setSetupMode('deploy')}
          >
            一键部署新金库
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={setupMode === 'bind'}
            className={`apyx-seg-btn${setupMode === 'bind' ? ' active' : ''}`}
            disabled={busy}
            onClick={() => setSetupMode('bind')}
          >
            绑定已有金库
          </button>
        </div>
        <span className="apyx-pill warn">尚未绑定</span>
      </div>
    </div>

    <div className="apyx-stack">
      {binding && onOpenOfflineConsole ? (
        <Callout
          tone="warning"
          action={{ label: '切换至纯本机应急恢复模式', onClick: onOpenOfflineConsole }}
        >
          本机保留有已核对的循环贷金库身份（{shortHex(binding.vaultAddress, 10, 8)}），但后端当前回报未配置（可能是服务器重装、磁盘清空或被篡改）。如需立即暂停、禁用路由、撤权、接管或逃生平仓，请切换至纯本机应急恢复模式。
        </Callout>
      ) : null}
      {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
      {state.wallet.lastError ? <Callout tone="error">金库配置异常：{state.wallet.lastError}</Callout> : null}
      {typeof window !== 'undefined' && insecurePage(window.location) ? (
        <Callout tone="warning">当前是明文 HTTP 访问（非本机、非 Tailscale），录入私钥请改用 HTTPS、Tailscale 或本机隧道。</Callout>
      ) : null}

      {setupMode === 'deploy' ? (
        <Suspense fallback={null}>
          <ApyxVaultDeployPanel
            kind="loop"
            operatorPrivateKey={deployOperatorKey}
            onOperatorPrivateKeyChange={setDeployOperatorKey}
            onRegenerateOperatorKey={handleRegenerateDeployKey}
            customKeyMode={deployCustomKeyMode}
            onCustomKeyModeChange={setDeployCustomKeyMode}
            morphoOraclePrice={state.morpho.oraclePrice}
            morphoOracleMarketKey={state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc'}
            rpcUrl={deployRpcUrl}
            onRpcUrlChange={setDeployRpcUrl}
            wsRpcUrl={deployWsRpcUrl}
            onWsRpcUrlChange={setDeployWsRpcUrl}
            disabled={busy}
            knownOperators={knownOperators}
            otherModuleOperators={otherModuleOperators}
            autoBind={autoBind}
            onRetryBind={() => {
              const last = lastDeployedRef.current;
              if (last) void runAutoBind(last.result, last.profileFile);
            }}
            onSwitchToManualBind={switchFromDeployToManualBind}
            onDeployed={(result, profileFile) => {
              setVaultAddress(result.vaultAddress);
              setExpectedCodeHash(result.expectedCodeHash);
              setExpectedOwner(result.owner);
              if (result.marketId) setMarketId(result.marketId);
              setAdapterAddress('');
              setAdapterCodeHash('');
              lastDeployedRef.current = { result, profileFile };
              void runAutoBind(result, profileFile);
            }}
          />
          <ApyxVaultDeployGuide kind="loop" />
        </Suspense>
      ) : <>
        <div className="apyx-subcard" aria-label="导入循环贷 profile.json">
          <div className="apyx-subcard-head">
            <h3>导入 profile.json</h3>
            <ProfileJsonFileButton
              label="选择文件"
              disabled={busy}
              onApply={applyProfileJson}
              onError={text => setNotice({ tone: 'error', text })}
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-profile-json">或粘贴 profile.json 内容</label>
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
              解析并填入
            </button>
          </div>
        </div>

        <div className="apyx-form-grid">
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="fl-bind-vault">金库合约地址（以太坊主网）</label>
            <input
              id="fl-bind-vault"
              type="text"
              value={vaultAddress}
              onChange={e => {
                setVaultAddress(e.target.value);
                if (adapterAddress || adapterCodeHash) {
                  setAdapterAddress('');
                  setAdapterCodeHash('');
                }
              }}
              placeholder="0x…"
            />
          </div>
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="fl-bind-owner">冷钱包 Owner 地址（必填，绑定时上链核验）</label>
            <input id="fl-bind-owner" type="text" value={expectedOwner} onChange={e => setExpectedOwner(e.target.value)} placeholder="0x…" />
          </div>
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="fl-bind-codehash">代码指纹 expectedCodeHash</label>
            <input id="fl-bind-codehash" type="text" value={expectedCodeHash} onChange={e => setExpectedCodeHash(e.target.value)} placeholder="0x…（64 位十六进制）" />
          </div>
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="fl-bind-market">Morpho Market ID（apyUSD / USDC 或 apyUSD / apxUSD）</label>
            <input id="fl-bind-market" type="text" value={marketId} onChange={e => setMarketId(e.target.value)} placeholder={FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId} />
          </div>
          <div className="apyx-field">
            <div className="apyx-label-row">
              <label htmlFor="fl-bind-adapter">PoolSwapAdapter 地址（可选，需与指纹成对固定）</label>
              {(adapterAddress || adapterCodeHash) ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy}
                  onClick={() => {
                    setAdapterAddress('');
                    setAdapterCodeHash('');
                  }}
                >
                  清除 Adapter
                </button>
              ) : null}
            </div>
            <input id="fl-bind-adapter" type="text" value={adapterAddress} onChange={e => setAdapterAddress(e.target.value)} placeholder="0x…（未使用请留空）" />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-adapter-hash">PoolSwapAdapter 代码指纹 adapterCodeHash</label>
            <input id="fl-bind-adapter-hash" type="text" value={adapterCodeHash} onChange={e => setAdapterCodeHash(e.target.value)} placeholder="0x…（64 位 keccak256）" />
          </div>
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="fl-bind-pk">Operator 热私钥（64 位 hex，须为独立私钥，不回显）</label>
            <input id="fl-bind-pk" type="password" autoComplete="off" value={operatorPrivateKey} onChange={e => setOperatorPrivateKey(e.target.value)} placeholder="0x…" />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-rpc">HTTP RPC（可选，留空用公共节点）</label>
            <input id="fl-bind-rpc" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://..." />
          </div>
          <div className="apyx-field">
            <label htmlFor="fl-bind-ws">WebSocket RPC（可选，wss://）</label>
            <input id="fl-bind-ws" type="text" value={wsRpcUrl} onChange={e => setWsRpcUrl(e.target.value)} placeholder="wss://..." />
          </div>
        </div>

        <div className="apyx-btn-row">
          <button type="button" className="button primary" disabled={busy} onClick={() => void handleBind()}>
            <KeyRound size={14} aria-hidden="true" /> {busy ? '链上核验中…' : '核验并绑定金库'}
          </button>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void handleSaveOfflineEmergencyBinding()}>
            以纯本机应急恢复模式保存绑定
          </button>
        </div>
      </>}
    </div>
  </section>;
}

// ---- 已配置态：本机 5 元组核对 + 极简冷钱包 Owner 操作台 ----

function FlashLoopOwnerConsole({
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
}: {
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
}) {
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
    if (effectiveOffline) {
      setConsoleOpen(true);
      const indepSnap = indepCtrl.getState();
      const indepBlock = !indepSnap.stale ? indepSnap.snapshot?.blockNumber : undefined;
      const cleanDeadline = indepBlock && indepBlock > 0 ? String(indepBlock + 15) : '';
      setEscapeDeadlineBlock(cleanDeadline);
      setAdvDraft(cur => (cur.deadlineBlock === cleanDeadline ? cur : { ...cur, deadlineBlock: cleanDeadline }));
    }
  }, [effectiveOffline]);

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
    const { readFlashLoopIndependentSnapshot } = await import('./apyx-flash-loop-intent.ts');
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
      if (!res.applied || !res.snapshot || !dialog.isAlive() || bindingRef.current?.vaultAddress !== pin.vaultAddress) return;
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
      setReadOnlyCheck(null);
      setIndepPendingOwner(null);
      indepCtrl.invalidate('独立只读 RPC 核验失败，旧快照已作废');
      const msg = formatBrowserWalletError(error, '独立只读 RPC 链上核验失败');
      setReadOnlyError(msg);
      setNotice({ tone: 'error', text: msg });
    } finally {
      setBusySync(null);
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
    setBusySync(applyToGuardDraft ? 'load-guard' : 'indep-snap');
    setNotice(null);
    try {
      const res = await indepCtrl.refresh(ctrlMinBlock => readIndependentSnapshotAtWatermark(readProvider, pin, ctrlMinBlock));
      if (res.superseded) return;
      if (res.error) throw res.error;
      if (!res.applied || !res.snapshot || !dialog.isAlive() || bindingRef.current?.vaultAddress !== pin.vaultAddress || providerRef.current !== readProvider) return;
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
      setIndepPendingOwner(null);
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '独立节点读取链上状态失败') });
    } finally {
      setBusySync(null);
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
      } = await import('./apyx-flash-loop-intent.ts');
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
          ...(body.action === 'acceptOwnership' ? { requireCurrentHead: true } : {}),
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
        const { verifyFlashLoopWalletVault } = await import('./apyx-flash-loop-intent.ts');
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

      const { verifyFlashLoopWalletVault } = await import('./apyx-flash-loop-intent.ts');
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
          ...(opts.requirePendingOwner ? { requireCurrentHead: true } : {}),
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
      const { inspectOwnerDeLoopRouterData } = await import('./apyx-flash-loop-intent.ts');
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
    void import('./apyx-flash-loop-intent.ts').then(({ inspectOwnerDeLoopRouterData }) => {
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
    void import('./apyx-flash-loop-intent.ts').then(({ inspectOwnerDeLoopRouterData }) => {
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

  return <div className="apyx-stack">
    {notice ? (
      <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>
        <div className="apyx-stack">
          <span>{notice.text}</span>
          {notice.suggestOffline && canToggleOffline && !effectiveOffline ? (
            <div className="apyx-btn-row">
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null}
                onClick={() => {
                  onOfflineEmergencyChange?.(true);
                  setConsoleOpen(true);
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

    {/* 本机 5 元组身份核对卡片（防服务端篡改） */}
    {needsBindingConfirm ? (
      <section className="apyx-card" aria-label="核对本机循环贷金库身份">
        <div className="apyx-card-head">
          <h3>核对本机金库身份</h3>
          <ProfileJsonFileButton
            label="从 profile.json 导入"
            onApply={applyPinProfileJson}
            onError={text => setNotice({ tone: 'error', text })}
          />
        </div>
        {bindingMatches && !bindingOperatorComplete ? (
          <Callout tone="warning">
            当前为仅恢复模式（未填 Operator）：可撤权、暂停、逃生平仓和提资；要入金、启用路由器或解除暂停，请补填 Operator 地址并保存。
          </Callout>
        ) : null}
        <p className="apyx-ref-foot">
          填入 <code>profile.json</code> 或部署记录里的金库信息，核对通过后才能签名、导出 Safe JSON 和复制入金地址。
        </p>
        <div className="apyx-field">
          <label htmlFor="fl-pin-profile">粘贴 profile.json（可选）</label>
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
              解析并填入
            </button>
          </div>
        ) : null}
        <div className="apyx-form-grid">
          <div className="apyx-field"><label htmlFor="fl-pin-vault">金库地址</label><input id="fl-pin-vault" value={pinVault} onChange={e => setPinVault(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-owner">冷钱包 Owner</label><input id="fl-pin-owner" value={pinOwner} onChange={e => setPinOwner(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-op">Operator 地址（恢复模式可留空）</label><input id="fl-pin-op" value={pinOperator} onChange={e => setPinOperator(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-hash">代码指纹 expectedCodeHash</label><input id="fl-pin-hash" value={pinCodeHash} onChange={e => setPinCodeHash(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field apyx-field-span-2"><label htmlFor="fl-pin-market">Morpho Market ID</label><input id="fl-pin-market" value={pinMarketId} onChange={e => setPinMarketId(e.target.value)} placeholder={FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId} /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-adapter">PoolSwapAdapter 地址（可选，需与指纹成对固定）</label><input id="fl-pin-adapter" value={pinAdapterAddr} onChange={e => setPinAdapterAddr(e.target.value)} placeholder="0x…（未使用请留空）" /></div>
          <div className="apyx-field"><label htmlFor="fl-pin-adapter-hash">PoolSwapAdapter 代码指纹 adapterCodeHash</label><input id="fl-pin-adapter-hash" value={pinAdapterCodeHash} onChange={e => setPinAdapterCodeHash(e.target.value)} placeholder="0x…（64 位 keccak256）" /></div>
        </div>
        <div className="apyx-btn-row">
          <button type="button" className="button primary" onClick={confirmBinding}>核对并保存本机身份</button>
          <button type="button" className="button secondary" onClick={() => void saveOfflineEmergencyBinding()}>
            以纯本机应急恢复模式保存绑定
          </button>
        </div>
      </section>
    ) : null}

    {/* P1-18：只要本机存在绑定且后端状态或独立节点存在任一冲突，折叠外顶层始终提供「切换至纯本机应急恢复模式」按钮 */}
    {!effectiveOffline && binding && effectiveBackendConflict ? (
      <Callout
        tone="warning"
        action={canToggleOffline
          ? {
            label: '切换至纯本机应急恢复模式',
            onClick: () => {
              onOfflineEmergencyChange?.(true);
              setConsoleOpen(true);
            },
          }
          : undefined}
      >
        检测到后端状态与本机固定循环贷金库（{shortHex(binding.vaultAddress, 10, 8)}）或独立节点存在冲突：{effectiveBackendConflict}。可一键切换至纯本机应急恢复模式，绕过不可信后端执行停机、禁路由、逃生平仓、提资或接管。
      </Callout>
    ) : null}

    {/* 链上异常提醒 */}
    {oc && (oc.codeHashMismatch || oc.codeMissing || (!oc.codeVerified && !oc.error)) ? (
      <Callout tone="error">金库代码指纹与录入的不一致或合约不存在，实盘已阻断。</Callout>
    ) : null}
    {oc?.stateReadUnauthorized ? (
      <Callout tone="warning">金库拒绝当前 Operator 读取状态（可能已被撤权或更换），冷钱包仍可执行逃生和提资。</Callout>
    ) : null}
    {oc && oc.codeVerified && !oc.stateReadUnauthorized && vs && !oc.marketMatches ? (
      <Callout tone="error">金库的 Morpho 市场参数与 apyUSD/USDC 不一致，实盘已阻断。</Callout>
    ) : null}

    {/* 暂停态醒目一键解锁条 */}
    {vs?.paused ? (
      <VaultPausedBanner
        cardClassName="apyx-card apyx-danger-subcard"
        icon={<Unlock size={15} aria-hidden="true" />}
        pillText="Operator 执行已暂停"
        description={<>热钱包已无法开仓或平仓。冷钱包 Owner 可解锁，或在下方用 <code>ownerDeLoop</code> 逃生。</>}
        walletDisabled={busy !== null || !canSignOwner || Boolean(unpauseError)}
        walletTitle={unpauseError ?? ownerBtnTip}
        walletLabel=" 钱包直签 unpause"
        onWalletUnpause={() => void executeOwnerAction('unpause-wallet', { action: 'unpause', vaultAddress: vaultAddr }, 'wallet', { title: '解除循环贷金库锁定 (unpause)' })}
        safeDisabled={busy !== null || Boolean(unpauseError)}
        safeTitle={unpauseError ?? undefined}
        onSafeUnpause={() => void executeOwnerAction('unpause-safe', { action: 'unpause', vaultAddress: vaultAddr }, 'safe', { title: '解除循环贷金库锁定 (unpause)' })}
      />
    ) : null}

    {/* 开跑前 3 步检查清单 */}
    {checklist.allDone ? (
      <div className="apyx-toolbar apyx-ready-banner">
        <div className="apyx-ready-title">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span><strong>金库已就绪：</strong>核验、{effectiveLoanSymbol} 本金、Gas 与路由均已到位（{shortHex(displayVaultAddr, 8, 6)}）</span>
          {anyPinnedFieldMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
        </div>
        <div className="apyx-pill-row">
          <span className={`apyx-pill ${psAllowed ? 'ok' : 'muted'}`}>ParaSwap {psAllowed ? '开' : '关'}</span>
          <span className={`apyx-pill ${pdAllowed ? 'ok' : 'muted'}`}>Pendle {pdAllowed ? '开' : '关'}</span>
          <span className={`apyx-pill ${curveNgAllowed ? 'ok' : 'muted'}`}>Curve NG {curveNgAllowed ? '开' : '关'}</span>
          {pinnedAdapterAddr ? <span className={`apyx-pill ${adapterAllowed ? 'ok' : 'muted'}`}>Adapter {adapterAllowed ? '开' : '关'}</span> : null}
          {canToggleOffline ? (
            <button
              type="button"
              className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
              disabled={busy !== null}
              onClick={() => {
                const next = !effectiveOffline;
                onOfflineEmergencyChange?.(next);
                if (next) setConsoleOpen(true);
              }}
            >
              {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
            </button>
          ) : null}
        </div>
      </div>
    ) : (
      <VaultChecklistCard
        title="开跑前检查"
        headerRight={canToggleOffline ? (
          <button
            type="button"
            className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
            disabled={busy !== null}
            onClick={() => {
              const next = !effectiveOffline;
              onOfflineEmergencyChange?.(next);
              if (next) setConsoleOpen(true);
            }}
          >
            {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
          </button>
        ) : null}
        steps={checklist.steps}
        doneLabel="就绪"
        iconSize={14}
        detailTag="small"
        icon={<ShieldCheck size={15} aria-hidden="true" />}
      />
    )}

    {/* 可折叠的冷钱包 Owner 操作台与金库详情 */}
    <details className="apyx-details" open={consoleOpen} onToggle={e => setConsoleOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="apyx-alerts-summary">
        <ChevronDown size={15} aria-hidden="true" />
        <div className="apyx-alerts-title">
          <span>冷钱包 Owner 操作台（{shortHex(displayVaultAddr, 8, 6)}）</span>
          <small>
            Owner {shortHex(displayOwnerAddr, 6, 4)} · Operator {shortHex(displayOperatorAddr, 6, 4)} · 指纹 {shortHex(displayCodeHash, 8, 6)}
          </small>
        </div>
        <div className="apyx-pill-row apyx-alerts-summary-right">
          {anyPinnedFieldMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
          <span className={`apyx-pill ${oc?.codeVerified ? 'ok' : 'err'}`}>{oc?.codeVerified ? '指纹已验' : '指纹未验'}</span>
          <span className="apyx-pill muted">{effectiveLoanSymbol} {formatRawToken(rawToString(ps?.loanBalance), effectiveLoanDecimals, 2)}</span>
          <span className="apyx-pill muted">Gas {formatRawToken(oc?.operatorEthWei, 18, 4)} ETH</span>
        </div>
      </summary>

      <div className="apyx-details-body">
        <PendingTxBanner
          tracker={txTracker}
          variant="fl"
          showCheckButton={txTracker.pendingTx?.status === 'pending'}
          checkDisabled={busy !== null}
          checkLabel="立即查回执"
        />

        {/* 金库身份与余额网格 */}
        <dl className="apyx-kv-grid">
          <div>
            <dt>金库地址</dt>
            <dd className="apyx-mono">
              <span className="apyx-inline-dd">
                <span>{shortHex(displayVaultAddr, 10, 8)}</span>
                {vaultAddrMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null || Boolean(fundingError)}
                  title={fundingError ?? (hasIndependentOnchainCheck ? '核验后复制入金地址' : '未完成本机独立链上核验')}
                  onClick={() => void copyFundingAddress()}
                >
                  <Copy size={12} aria-hidden="true" /> {copiedTag === 'vault' ? '已复制' : '核验并复制地址'}
                </button>
                {hasPinnedBinding && vaultAddr ? (
                  <a href={etherscanAddressUrl(vaultAddr)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : null}
              </span>
              {vaultAddrMismatch ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报：{shortHex(w.vaultAddress, 10, 8)}（已拦截，以本机核对为准）</small>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>冷钱包 Owner</dt>
            <dd className="apyx-mono">
              {shortHex(displayOwnerAddr, 10, 8) || '读取中…'}
              {ownerAddrMismatch ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报：{shortHex(serverOwnerAddr, 10, 8)}（与本机核对不符）</small>
              ) : null}
              {displayPendingOwnerAddr ? <small className="apyx-cell-sub apyx-num-warn">待接管：{shortHex(displayPendingOwnerAddr, 8, 6)}</small> : null}
              {!needsBindingConfirm ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null}
                  onClick={() => {
                    onClearBinding();
                    setNotice({ tone: 'info', text: '已清除本机核对记录，请在上方重新核对' });
                  }}
                >
                  重设本机核对
                </button>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>Operator 与代码指纹</dt>
            <dd className="apyx-mono">
              {shortHex(displayOperatorAddr, 10, 8)} · {shortHex(displayCodeHash, 8, 6)}
              {operatorAddrMismatch ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报 Operator：{shortHex(w.operatorAddress, 10, 8)}（与本机核对不符）</small>
              ) : null}
              {codeHashMismatchWithPin ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报指纹：{shortHex(w.expectedCodeHash, 8, 6)}（与本机核对不符）</small>
              ) : null}
              <small className="apyx-cell-sub">
                Gas {formatRawToken(oc?.operatorEthWei, 18, 5)} ETH · Nonce #{oc?.operatorNonce ?? '—'} · Flashbots ID {shortHex(w.flashbotsIdentityAddress, 6, 4)}
              </small>
            </dd>
          </div>
          <div>
            <dt>金库余额与护栏</dt>
            <dd className="num">
              {formatRawToken(rawToString(ps?.loanBalance), effectiveLoanDecimals, 2)} {effectiveLoanSymbol} · {formatRawToken(rawToString(ps?.collateralBalance), 18, 4)} apyUSD{effectiveLoanDecimals === 6 ? ` · ${formatRawToken(rawToString(oc?.apxBalance), 18, 4)} apxUSD` : ''}
              <small className="apyx-cell-sub">
                {flashLoopGuardSummary(vs, {
                  paraswapAllowed: psAllowed,
                  pendleAllowed: pdAllowed,
                  curveNgAllowed,
                  ...(pinnedAdapterAddr ? { adapterAllowed } : {}),
                })}
              </small>
            </dd>
          </div>
        </dl>

        {!effectiveOffline && (state.anchor.vaultMaxLtvClamped || (vs && vs.maxLtvBps < Math.round((state.config.discountLadderEnabled && state.config.discountLadder.length > 0 ? Math.max(state.config.targetSafeLtvPct, ...state.config.discountLadder.map(r => r.targetSafeLtvPct)) : state.config.targetSafeLtvPct) * 100))) ? (
          <Callout tone="warning">
            金库链上 <code>maxLtvBps</code>（{formatLtvBps(vs?.maxLtvBps)}）低于策略最高目标 LTV（{(state.config.discountLadderEnabled && state.config.discountLadder.length > 0 ? Math.max(state.config.targetSafeLtvPct, ...state.config.discountLadder.map(r => r.targetSafeLtvPct)) : state.config.targetSafeLtvPct).toFixed(2)}%）。如需放开高档 LTV，请展开下方「高级工具 → setGuardConfig」，点击「按当前净值推荐护栏」并由 Safe 签署。
          </Callout>
        ) : null}

        {/* 浏览器钱包连接条（无插件时提供独立只读主网 RPC 核验，守 L216） */}
        <VaultWalletConnectionBar
          variant="fl"
          ariaLabel="浏览器冷钱包连接"
          session={walletSession}
          ownerAddr={ownerAddr}
          ownerMatches={ownerMatches}
          busy={busy}
          walletExtra={<>
            <button type="button" className="apyx-seg-btn" disabled={busy !== null || indepState.loading} onClick={() => void handleRefreshIndependentSnapshot(false)}>
              {busy === 'indep-snap' || indepState.loading ? '独立读取中…' : '从钱包节点刷新链上状态'}
            </button>
            {indepState.stale && !indepState.loading ? (
              <span className="apyx-pill warn" title={indepState.lastError ?? indepState.staleReason ?? undefined}>独立快照已失效，请刷新</span>
            ) : null}
            {canToggleOffline ? (
              <button
                type="button"
                className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
                disabled={busy !== null}
                onClick={() => onOfflineEmergencyChange?.(!effectiveOffline)}
              >
                {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
              </button>
            ) : null}
          </>}
          readOnly={{
            statusTone: readOnlyCheck ? (indepState.stale ? 'warn' : 'ok') : 'warn',
            statusText: readOnlyCheck
              ? (indepState.loading ? `独立只读 RPC 刷新中（${readOnlyCheck.host}）…` : indepState.stale ? `独立快照已失效（${readOnlyCheck.host}，请刷新）` : `独立只读 RPC 已核验（${readOnlyCheck.host}）`)
              : '未完成本机独立链上核验 · 正向入金/启路由/改参/ownerDeLoop 已锁定',
            actions: <>
              {canToggleOffline ? (
                <button
                  type="button"
                  className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
                  disabled={busy !== null}
                  onClick={() => onOfflineEmergencyChange?.(!effectiveOffline)}
                >
                  {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
                </button>
              ) : null}
              {readOnlyCheck ? <>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null || indepState.loading} onClick={() => void handleRefreshIndependentSnapshot(false)}>{busy === 'indep-snap' || indepState.loading ? '刷新中…' : '刷新独立链上状态'}</button>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => { setReadOnlyCheck(null); setIndepPendingOwner(null); indepCtrl.invalidate('已手动清除只读 RPC 核验'); setExportedPreview(null); setAdvPreview(null); }}>清除只读核验</button>
              </> : null}
            </>,
            footnote: <>纯 Safe 无浏览器钱包插件时，使用白名单内的 4 个独立主网只读 RPC 完成 <code>eth_getCode</code> + <code>getState()</code> + 仓位核验；如需自定义节点，请连接浏览器钱包插件。未核验前仅开放停机/禁路由/提资离线编码。</>,
            rpcUrl: readOnlyRpcUrl,
            setRpcUrl: nextUrl => {
              setReadOnlyRpcUrl(nextUrl);
              if (readOnlyCheck && readOnlyCheck.url !== nextUrl) {
                setReadOnlyCheck(null);
                setIndepPendingOwner(null);
                indepCtrl.invalidate('独立只读 RPC 地址已切换，旧快照已作废');
                setExportedPreview(null);
                setAdvPreview(null);
              }
            },
            onVerify: url => void handleVerifyReadOnlyRpc(url),
            verifyContent: <><ShieldCheck size={14} aria-hidden="true" /> {busy === 'ro-rpc' ? '核验中…' : '独立链上核验'}</>,
            error: readOnlyError,
          }}
        />

        {/* P2-7 / P1-18：后端宕机、异常或冲突时提供纯本机应急恢复通道（防 DoS） */}
        {(effectiveOffline || liveError || Boolean(binding && effectiveBackendConflict)) ? (
          <OfflineEmergencyBanner
            effectiveOffline={effectiveOffline}
            canToggleOffline={canToggleOffline}
            toggleDisabled={busy !== null}
            onToggleOffline={() => onOfflineEmergencyChange?.(!effectiveOffline)}
            offlineText={`当前处于纯本机应急恢复模式：已忽略不可信后端字段${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}，冷钱包仍可按本机固定 5 元组独立执行禁用路由器、暂停、撤权、提资、接管与 ownerDeLoop 逃生（严禁正向入金/启用路由）。`}
            degradedText={`检测到后端异常或状态冲突${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}：可切换至纯本机应急恢复模式绕过后端独立编码恢复交易。`}
            pauseWalletDisabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
            pauseWalletTitle={ownerBtnTip}
            onPauseWallet={() => void executeOwnerAction('pause-w', { action: 'pause', vaultAddress: vaultAddr }, 'wallet', { title: '应急暂停循环贷金库 (pause)' })}
            pauseSafeDisabled={busy !== null || Boolean(recoveryError)}
            onPauseSafe={() => void executeOwnerAction('pause-s', { action: 'pause', vaultAddress: vaultAddr }, 'safe', { title: '应急暂停循环贷金库 (pause)' })}
          />
        ) : null}

        {/* 5 张高频极简冷钱包操作卡 */}
        <div className="apyx-quick-grid">
          {/* 卡 1：向金库转入借出资产本金（USDC 或 apxUSD） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><ArrowDownToLine size={14} aria-hidden="true" /> 转入 {effectiveLoanSymbol}</h3>
              <span className="apyx-pill muted">余额 {formatRawToken(rawToString(ps?.loanBalance), effectiveLoanDecimals, 2)}</span>
            </div>
            <div className="apyx-field">
              <label>转入数量（{effectiveLoanSymbol}）</label>
              <input type="text" value={depositAmount} onChange={e => { setDepositAmount(e.target.value); invalidateQuick(); }} placeholder="例如 2000" />
            </div>
            <WalletSafeActionRow
              walletDisabled={busy !== null || !canSignDeposit}
              walletTitle={fundingError ?? (!canSignDeposit ? '请连接以太坊主网钱包并完成本机身份核对' : undefined)}
              onWallet={() => handleQuickDeposit('wallet')}
              safeDisabled={busy !== null || Boolean(fundingError)}
              safeTitle={fundingError ?? undefined}
              onSafe={() => handleQuickDeposit('safe')}
            />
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
            <WalletSafeActionRow
              walletDisabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
              walletTitle={ownerBtnTip}
              onWallet={() => void handleQuickWithdraw('wallet')}
              safeDisabled={busy !== null || Boolean(recoveryError)}
              safeTitle={recoveryError ?? undefined}
              onSafe={() => void handleQuickWithdraw('safe')}
            />
          </div>

          {/* 卡 3：外部路由器白名单独立开关 setRouter(router, allowed)（P2-7：无论后端回显什么状态，始终保留独立禁用按钮） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Route size={14} aria-hidden="true" /> 路由器白名单</h3>
              <span className="apyx-pill muted">setRouter</span>
            </div>
            <div className="apyx-stack">
              {unpinnedServerAdapter && serverAdapterAddr ? (
                <Callout tone="warning">
                  安全拦截：后端回报了未在本机固定代码指纹的 Adapter 地址（<code>{shortHex(serverAdapterAddr, 10, 6)}</code>），已禁止自动标为 PoolSwapAdapter 开放一键启用；如需使用请在「重设本机核对」中成对固定 <code>adapterAddress</code> 与 <code>adapterCodeHash</code>。
                </Callout>
              ) : null}
              {([
                { id: 'ps', label: 'ParaSwap V6.2', addr: FLASH_LOOP_CONTRACTS.paraswapV62, allowed: psAllowed },
                { id: 'pd', label: 'Pendle Router V4', addr: FLASH_LOOP_CONTRACTS.pendleV4, allowed: pdAllowed },
                { id: 'cg', label: 'Curve Router NG', addr: CURVE_ROUTER_NG_ADDRESS, allowed: curveNgAllowed },
                ...(pinnedAdapterAddr ? [{ id: 'ad', label: `PoolSwapAdapter（${shortHex(pinnedAdapterAddr, 6, 4)}）`, addr: pinnedAdapterAddr, allowed: adapterAllowed }] : []),
              ]).map(item => (
                <div key={item.id} className="apyx-stack">
                  <div className="apyx-inline-dd">
                    <span>{item.label}</span>
                    <span className={`apyx-pill ${item.allowed === true ? 'ok' : 'warn'}`}>
                      {item.allowed === true ? '白名单已开' : item.allowed === false ? '未启用' : '状态未知'}
                    </span>
                  </div>
                  <div className="apyx-btn-row">
                    <button type="button" className="button secondary" disabled={busy !== null || !canSignOwner || Boolean(recoveryError)} title={ownerBtnTip} onClick={() => handleQuickSetRouter(item, false, 'wallet')}>
                      <Send size={13} aria-hidden="true" /> 禁用（熔断）
                    </button>
                    <button type="button" className="apyx-seg-btn" disabled={busy !== null || Boolean(recoveryError)} title={recoveryError ?? undefined} onClick={() => handleQuickSetRouter(item, false, 'safe')}>
                      Safe 禁用
                    </button>
                    <button type="button" className="apyx-seg-btn" disabled={busy !== null || !canSignOwner || Boolean(unpauseError)} title={unpauseError ?? ownerBtnTip} onClick={() => handleQuickSetRouter(item, true, 'wallet')}>
                      直签启用
                    </button>
                    <button type="button" className="apyx-seg-btn" disabled={busy !== null || Boolean(unpauseError)} title={unpauseError ?? undefined} onClick={() => handleQuickSetRouter(item, true, 'safe')}>
                      Safe 启用
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <p className="apyx-ref-foot">金库只能调用白名单内的路由器；禁用按钮始终常驻，状态未知或后端异常时仍可一键禁用。</p>
          </div>

          {/* 卡 4：冷钱包危机逃生 ownerDeLoop（P0-1：禁止盲签、本地白名单解码、eth_call 预演、禁 0 下限） */}
          <div className="apyx-subcard apyx-danger-zone">
            <div className="apyx-subcard-head">
              <h3><ShieldAlert size={14} aria-hidden="true" /> 危机逃生 ownerDeLoop</h3>
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={!effectivePositionExists || (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n)}
                  title={!effectivePositionExists ? '尚未读到链上金库仓位，请刷新状态或点击上方从独立节点读取' : (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n ? '当前金库链上无抵押且无借债（空仓）' : undefined)}
                  onClick={() => {
                    if (!effectivePositionExists || (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n)) return;
                    setEscapeRepayShares(effectivePositionBorrowShares.toString());
                    setEscapeWithdrawApy(formatRawToken(effectivePositionCollateral.toString(), 18, 18));
                    const headBlock = independentSnap?.blockNumber ?? oc?.blockNumber ?? state.lastBlockNumber;
                    setEscapeDeadlineBlock(headBlock && headBlock > 0 ? String(headBlock + 15) : '');
                    setEscapeAckLowOracleFloor(false);
                    invalidateQuick();
                  }}
                >
                  带入全仓
                </button>
                {closeQuoteSelected ? (
                  <button
                    type="button"
                    className="apyx-seg-btn"
                    onClick={() => void handleImportCloseQuote()}
                  >
                    核验并带入最新平仓报价
                  </button>
                ) : null}
              </div>
            </div>
            {escapeRouterUnknown ? (
              <Callout tone="error">
                高危拒载：当前路由地址 <code>{escapeRouterAddr}</code> 不在浏览器本地白名单解码清单内，已禁止签发 ownerDeLoop！
              </Callout>
            ) : null}
            {escapeDecodeState.status === 'error' && escapeDecodeState.error ? (
              <Callout tone="error">{escapeDecodeState.error}</Callout>
            ) : escapeDecodeState.status === 'ok' && escapeDecodeState.summary ? (
              <Callout tone={escapeDecodeState.intermediateHopsVerified && escapeDecodeState.zeroFeeSplitProven ? 'info' : 'warning'}>
                <div className="apyx-stack">
                  <strong>
                    {escapeDecodeState.intermediateHopsVerified && escapeDecodeState.zeroFeeSplitProven
                      ? '本地白名单解码已通过（全部中间池命中白名单）：'
                      : '⚠️ 本地解码仅证明收款人与起止代币（中间跳与内部费率未证明）：'}
                  </strong>
                  <span>{escapeDecodeState.summary} · keccak256 {shortHex(escapeDecodeState.dataHash, 10, 6)}</span>
                  {escapeDecodeState.provenChecks && escapeDecodeState.provenChecks.length > 0 ? (
                    <small className="apyx-ref-foot">已证：{escapeDecodeState.provenChecks.join('、')}</small>
                  ) : null}
                  {escapeDecodeState.unprovenAspects && escapeDecodeState.unprovenAspects.length > 0 ? (
                    <small className="apyx-ref-foot">未证：{escapeDecodeState.unprovenAspects.join('；')}</small>
                  ) : null}
                  {escapeDecodeState.unknownPools && escapeDecodeState.unknownPools.length > 0 ? (
                    <small className="apyx-ref-foot">非白名单中间池/执行器：{escapeDecodeState.unknownPools.join('、')}</small>
                  ) : null}
                </div>
              </Callout>
            ) : null}
            {escapeOraclePreview ? (
              <Callout tone={escapeOracleFloor?.belowSafeFloor ? 'error' : 'info'}>
                <div className="apyx-stack">
                  <div className="apyx-inline-dd">
                    <span>
                      <strong>独立节点预言机参考产出：</strong>
                      {formatRawToken(escapeOraclePreview.oracleReferenceLoanOutRaw.toString(), effectiveLoanDecimals, 4)} {effectiveLoanSymbol}
                      （{(OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS / 100).toFixed(0)}% 安全底线 {formatRawToken(escapeOraclePreview.safeFloorLoanOutRaw.toString(), effectiveLoanDecimals, 4)} {effectiveLoanSymbol}）
                    </span>
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      onClick={() => {
                        setEscapeMinUsdc(formatRawToken(escapeOraclePreview.safeFloorLoanOutRaw.toString(), effectiveLoanDecimals, effectiveLoanDecimals));
                        setEscapeAckLowOracleFloor(false);
                        invalidateQuick();
                      }}
                    >
                      按 {(OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS / 100).toFixed(0)}% 底线填入
                    </button>
                  </div>
                  {escapeOracleFloor ? (
                    <span>
                      {escapeOracleFloor.belowSafeFloor
                        ? `⚠️ 高危：当前 minLoanOut 仅为独立预言机的 ${(escapeOracleFloor.minOutToOracleBps / 100).toFixed(2)}%（折价 ${escapeOracleFloor.discountVsOraclePct.toFixed(2)}%），低于 ${(escapeOracleFloor.safeFloorRatioBps / 100).toFixed(2)}% 安全底线，差价可能遭三明治/MEV 吞噬！`
                        : `当前 minLoanOut 占独立预言机 ${(escapeOracleFloor.minOutToOracleBps / 100).toFixed(2)}%（较预言机${escapeOracleFloor.discountVsOraclePct >= 0 ? `折价 ${escapeOracleFloor.discountVsOraclePct.toFixed(2)}%` : `溢价 ${(-escapeOracleFloor.discountVsOraclePct).toFixed(2)}%`}），高于安全底线。`}
                    </span>
                  ) : null}
                </div>
              </Callout>
            ) : (
              <p className="apyx-ref-foot">
                尚未加载独立节点预言机快照：点击上方刷新可即时对照 {(OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS / 100).toFixed(0)}% 预言机参考底线；签发与导出前也会自动经独立节点强制核验。
              </p>
            )}
            <div className="apyx-fl-inline-2">
              <div className="apyx-field">
                <label>撤出抵押 apyUSD</label>
                <input type="text" value={escapeWithdrawApy} onChange={e => { setEscapeWithdrawApy(e.target.value); setEscapeAckLowOracleFloor(false); invalidateQuick(); }} placeholder="例 1000" />
              </div>
              <div className="apyx-field">
                <label>最低收回 {effectiveLoanSymbol}（严格 &gt; 0，防三明治掏空）</label>
                <input type="text" value={escapeMinUsdc} onChange={e => { setEscapeMinUsdc(e.target.value); setEscapeAckLowOracleFloor(false); invalidateQuick(); }} placeholder={`须严格大于 0（${effectiveLoanSymbol}）`} />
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
                <select
                  value={escapeRouterAddr}
                  onChange={e => {
                    setEscapeRouterAddr(e.target.value);
                    setEscapeDecodeState({ status: 'idle' });
                    setEscapeAckLowOracleFloor(false);
                    invalidateQuick();
                  }}
                >
                  {escapeRouterUnknown ? (
                    <option value={escapeRouterAddr}>⚠️ 未知路由器（拒载）：{shortHex(escapeRouterAddr, 8, 6)}</option>
                  ) : null}
                  <option value={FLASH_LOOP_CONTRACTS.pendleV4}>Pendle Router V4（{pdAllowed === true ? '白名单开' : pdAllowed === false ? '未启用' : '状态未知'}）</option>
                  <option value={FLASH_LOOP_CONTRACTS.paraswapV62}>ParaSwap V6.2（{psAllowed === true ? '白名单开' : psAllowed === false ? '未启用' : '状态未知'}）</option>
                  <option value={CURVE_ROUTER_NG_ADDRESS}>Curve Router NG（{curveNgAllowed === true ? '白名单开' : curveNgAllowed === false ? '未启用' : '状态未知'}）</option>
                  {pinnedAdapterAddr ? (
                    <option value={pinnedAdapterAddr}>PoolSwapAdapter（{adapterAllowed === true ? '白名单开' : adapterAllowed === false ? '未启用' : '状态未知'}）</option>
                  ) : null}
                </select>
              </div>
              <div className="apyx-field">
                <label>routerData（须通过本地白名单解码与收款人核验）</label>
                <input
                  type="text"
                  value={escapeRouterData}
                  onChange={e => {
                    setEscapeRouterData(e.target.value);
                    setEscapeDecodeState({ status: 'idle' });
                    setEscapeAckLowOracleFloor(false);
                    invalidateQuick();
                  }}
                  placeholder="0x…（可在下方平仓比价后核验带入）"
                />
              </div>
            </div>
            {escapeLowFloorAck.showCheckbox ? (
              <label className="apyx-check">
                <input
                  type="checkbox"
                  disabled={indepState.loading}
                  checked={escapeAckLowOracleFloor}
                  onChange={e => { setEscapeAckLowOracleFloor(e.target.checked); invalidateQuick(); }}
                />
                <span>
                  {escapeOracleFloor?.belowSafeFloor
                    ? `我已核对独立预言机折价 ${escapeOracleFloor.discountVsOraclePct.toFixed(2)}%（低于 ${(escapeOracleFloor.safeFloorRatioBps / 100).toFixed(0)}% 安全底线），确认自行承担极端脱锚/MEV 风险`
                    : '如独立节点核验发现 minLoanOut 低于 90% 预言机底线，显式放行极端脱锚逃生（默认拦截）'}
                </span>
              </label>
            ) : null}
            <p className="apyx-ref-foot">会绕过暂停（paused）和最低卖价护栏，只受最低收回 {effectiveLoanSymbol} 与路由器白名单约束；签发前会在本地解码校验白名单池、收款人与独立预言机安全底线并经独立节点预演。</p>
            <WalletSafeActionRow
              walletDisabled={busy !== null || !canSignOwner || Boolean(deLoopBlocker) || escapeRouterUnknown || escapeLowFloorBlocked}
              walletTitle={escapeRouterUnknown ? '未知路由器地址已拒载' : escapeLowFloorBlocked ? '当前 minLoanOut 低于独立预言机 90% 安全底线，请先提高下限或显式勾选风险确认' : (deLoopBlocker ?? ownerBtnTip)}
              walletLabel="预演并钱包直签"
              onWallet={() => handleQuickEscapeDeLoop('wallet')}
              safeDisabled={busy !== null || Boolean(deLoopBlocker) || escapeRouterUnknown || escapeLowFloorBlocked}
              safeTitle={escapeRouterUnknown ? '未知路由器地址已拒载' : escapeLowFloorBlocked ? '当前 minLoanOut 低于独立预言机 90% 安全底线，请先提高下限或显式勾选风险确认' : (deLoopBlocker ?? undefined)}
              safeLabel="预演并导出 Safe JSON"
              onSafe={() => handleQuickEscapeDeLoop('safe')}
            />
          </div>

          {/* 卡 5：提取 Morpho 抵押 apyUSD（支持 v2 type(uint256).max 实时全额防 1 wei 抢跑） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><Lock size={14} aria-hidden="true" /> 提取抵押 apyUSD</h3>
              <span className="apyx-pill info">ownerWithdrawCollateral</span>
            </div>
            <label className="apyx-check">
              <input
                type="checkbox"
                checked={colWithdrawAllMax}
                onChange={e => {
                  setColWithdrawAllMax(e.target.checked);
                  invalidateQuick();
                }}
              />
              <span>提取全部实时抵押（type(uint256).max，防 1 wei 抢跑）</span>
            </label>
            {!colWithdrawAllMax ? (
              <div className="apyx-field">
                <div className="apyx-label-row">
                  <label>提取数量（apyUSD）</label>
                  <button
                    type="button"
                    className="apyx-seg-btn"
                    disabled={!effectivePositionExists || effectivePositionCollateral <= 0n}
                    title={!effectivePositionExists ? '尚未读到金库链上抵押' : effectivePositionCollateral <= 0n ? '当前无 Morpho 抵押品' : undefined}
                    onClick={() => {
                      if (!effectivePositionExists) return;
                      setColWithdrawApy(formatRawToken(effectivePositionCollateral.toString(), 18, 18));
                      invalidateQuick();
                    }}
                  >
                    全部抵押
                  </button>
                </div>
                <input type="text" value={colWithdrawApy} onChange={e => { setColWithdrawApy(e.target.value); invalidateQuick(); }} placeholder="例 500（有债时须保持健康因子）" />
              </div>
            ) : null}
            <div className="apyx-field">
              <label>接收冷钱包地址</label>
              <input type="text" value={colWithdrawTo} onChange={e => { setColWithdrawTo(e.target.value); invalidateQuick(); }} placeholder="0x…" />
            </div>
            <p className="apyx-ref-foot">
              <strong>解锁分两步：</strong>先把 <code>apyUSD</code> 提到冷钱包，再由冷钱包在 Apyx 发起 3–20 天解锁，之后在下方凭证表输入 <code>tokenId</code> 追踪。
            </p>
            <WalletSafeActionRow
              walletDisabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
              walletTitle={ownerBtnTip}
              onWallet={() => handleQuickWithdrawCollateral('wallet')}
              safeDisabled={busy !== null || Boolean(recoveryError)}
              safeTitle={recoveryError ?? undefined}
              onSafe={() => handleQuickWithdrawCollateral('safe')}
            />
          </div>

          {/* 卡 6：v2 累计本金预算管理（remainingEquityBudget：累充 / CAS 更新 / 一键清零停开新仓） */}
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3><ShieldCheck size={14} aria-hidden="true" /> 累计本金预算（v2 零单块抽空边界）</h3>
              <span className="apyx-pill muted">
                剩余 {effectiveBudgetRaw !== null ? `${formatRawToken(effectiveBudgetRaw, effectiveLoanDecimals, 2)} ${effectiveLoanSymbol}` : '—'}
              </span>
            </div>
            <div className="apyx-field">
              <label>累充额度 delta（{effectiveLoanSymbol}，调用 addEquityBudget）</label>
              <input type="text" value={budgetAddDelta} onChange={e => { setBudgetAddDelta(e.target.value); invalidateQuick(); }} placeholder="例如 2000" />
            </div>
            <WalletSafeActionRow
              walletDisabled={busy !== null || !canSignOwner || Boolean(unpauseError)}
              walletTitle={unpauseError ?? ownerBtnTip}
              walletLabel="直签累充"
              onWallet={() => handleQuickAddBudget('wallet')}
              safeDisabled={busy !== null || Boolean(unpauseError)}
              safeTitle={unpauseError ?? undefined}
              safeLabel="Safe 累充"
              onSafe={() => handleQuickAddBudget('safe')}
            />
            <div className="apyx-field">
              <label>按 CAS 重设预算新值（{effectiveLoanSymbol}，填 0 则立即停开新仓）</label>
              <input type="text" value={budgetNewTarget} onChange={e => { setBudgetNewTarget(e.target.value); invalidateQuick(); }} placeholder="0 表示立即清零停开新仓" />
            </div>
            {(() => {
              const rawTargetInput = budgetNewTarget.trim() || '0';
              const parsedTarget = parseDecimalToScaledString(rawTargetInput, effectiveLoanDecimals, '新本金预算', { minRaw: 0n });
              const isZeroTarget = parsedTarget.ok && BigInt(parsedTarget.value) === 0n;
              const isPositiveBudgetSet = !isZeroTarget;
              const missingBudgetBlocker = isPositiveBudgetSet && effectiveBudgetRaw === null
                ? '尚未读到当前链上剩余本金预算，请先刷新独立节点快照后再执行正向 CAS 设定'
                : null;
              const setBudgetBlocker = isPositiveBudgetSet ? (unpauseError ?? missingBudgetBlocker) : recoveryError;
              return (
                <WalletSafeActionRow
                  walletDisabled={busy !== null || !canSignOwner || Boolean(setBudgetBlocker)}
                  walletTitle={setBudgetBlocker ?? ownerBtnTip}
                  walletLabel={isPositiveBudgetSet ? '直签 CAS 设定' : '一键清零停开仓'}
                  walletButtonClass="button secondary"
                  onWallet={() => handleQuickSetBudget('wallet')}
                  safeDisabled={busy !== null || Boolean(setBudgetBlocker)}
                  safeTitle={setBudgetBlocker ?? undefined}
                  safeLabel="Safe 导出"
                  safeButtonClass="apyx-seg-btn"
                  safeIcon={false}
                  onSafe={() => handleQuickSetBudget('safe')}
                />
              );
            })()}
          </div>
        </div>

        {/* 离线中性 Safe Transaction Builder JSON 导出抽屉 */}
        {exportedCall ? (
          <SafeCalldataExportDrawer
            title={`离线载荷：${exportedCall.method}`}
            subtitle={exportedCall.description}
            headerRight={
              <div className="apyx-btn-row">
                {safeJsonExport?.ok ? <>
                  <button
                    type="button"
                    className="button primary"
                    disabled={busy !== null}
                    onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => {
                      const ok = downloadJsonFile(safeJsonExport.filename, safeJsonExport.json);
                      setNotice({ tone: ok ? 'info' : 'error', text: ok ? `已下载 ${safeJsonExport.filename}，可直接拖入 Safe Transaction Builder` : '下载失败，请改用复制 Safe JSON' });
                    }, false, escapeLowFloorAck.effectiveAllow)}
                  >
                    <Download size={13} aria-hidden="true" /> 下载 Safe JSON
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy !== null}
                    onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('safe-json', safeJsonExport.json).then(() => undefined), false, escapeLowFloorAck.effectiveAllow)}
                  >
                    <Copy size={13} aria-hidden="true" /> {copiedTag === 'safe-json' ? '已复制 Safe JSON' : '复制 Safe JSON'}
                  </button>
                </> : null}
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null}
                  onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('raw-call', formatFlashLoopCalldataJson(exportedCall)).then(() => undefined), false, escapeLowFloorAck.effectiveAllow)}
                >
                  <Copy size={13} aria-hidden="true" /> {copiedTag === 'raw-call' ? '已复制 Calldata' : '复制原始 JSON'}
                </button>
                <button type="button" className="apyx-seg-btn" onClick={() => setExportedPreview(null)}>关闭</button>
              </div>
            }
            unverifiedOfflineWarning={exportedPreview?.unverifiedOffline
              ? '⚠️ 未完成本机独立链上核验：当前既无浏览器钱包插件也未通过独立只读 RPC 复核，此载荷仅按本机固定 5 元组离线编码，请在 Safe 签署前独立核对链上合约。'
              : null}
            extraNotice={
              <DeLoopSimulationNotice
                preview={exportedPreview}
                loanDecimals={effectiveLoanDecimals}
                loanSymbol={effectiveLoanSymbol}
                adapterAddress={pinnedAdapterAddr}
              />
            }
            warnings={exportedCall.warnings.length > 0 ? [exportedCall.warnings.join('；')] : undefined}
            codeText={formatFlashLoopCalldataJson(exportedCall)}
          />
        ) : null}

        {/* 折叠：完整 20 项底层 Owner Calldata 工具 + RPC 节点与解绑管理 */}
        <details className="apyx-details">
          <summary><ChevronDown size={14} aria-hidden="true" /> <span><Terminal size={13} aria-hidden="true" /> 高级 Owner 工具（20 项）</span></summary>
          <div className="apyx-details-body">
            <div className="apyx-form-grid">
              <div className="apyx-field apyx-field-span-2">
                <label>选择操作</label>
                <select value={advDraft.action} onChange={e => updateAdvDraft({ action: e.target.value as FlashLoopOwnerActionId, allowLowOracleFloor: false, allowZeroRepay: false })}>
                  {FLASH_LOOP_OWNER_ACTIONS.map(item => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
                <small className="apyx-ref-foot">{FLASH_LOOP_OWNER_ACTIONS.find(a => a.id === advDraft.action)?.hint}</small>
              </div>
              <div className="apyx-field">
                <label>目标金库地址</label>
                <input type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value, allowLowOracleFloor: false })} />
              </div>

              {advDraft.action === 'depositUsdc' ? (
                <div className="apyx-field">
                  <label>转入 USDC 数量</label>
                  <input type="text" value={advDraft.depositUsdcAmount} onChange={e => updateAdvDraft({ depositUsdcAmount: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'depositApxUsd' ? (
                <div className="apyx-field">
                  <label>转入 apxUSD 数量</label>
                  <input type="text" value={advDraft.depositApxAmount ?? ''} onChange={e => updateAdvDraft({ depositApxAmount: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'setRemainingEquityBudget' ? <>
                <div className="apyx-field">
                  <label>预期当前预算 expectedBudget（{effectiveLoanSymbol}，设 0 时忽略）</label>
                  <input type="text" value={advDraft.expectedEquityBudget ?? '0'} onChange={e => updateAdvDraft({ expectedEquityBudget: e.target.value })} />
                </div>
                <div className="apyx-field">
                  <label>新预算 newBudget（{effectiveLoanSymbol}，填 0 立即停开仓）</label>
                  <input type="text" value={advDraft.newEquityBudget ?? ''} onChange={e => updateAdvDraft({ newEquityBudget: e.target.value })} placeholder="0" />
                </div>
              </> : null}

              {advDraft.action === 'addEquityBudget' ? (
                <div className="apyx-field">
                  <label>累充本金预算 delta（{effectiveLoanSymbol}）</label>
                  <input type="text" value={advDraft.addEquityBudgetDelta ?? ''} onChange={e => updateAdvDraft({ addEquityBudgetDelta: e.target.value })} />
                </div>
              ) : null}

              {advDraft.action === 'setRouter' ? <>
                <div className="apyx-field">
                  <label>路由器合约地址</label>
                  <input type="text" value={advDraft.routerAddress} onChange={e => updateAdvDraft({ routerAddress: e.target.value })} />
                </div>
                <label className="apyx-check">
                  <input type="checkbox" checked={advDraft.routerAllowed} onChange={e => updateAdvDraft({ routerAllowed: e.target.checked })} />
                  <span>加入白名单（不勾选即禁用）</span>
                </label>
              </> : null}

              {advDraft.action === 'ownerRepay' ? <>
                <div className="apyx-field">
                  <label>还款口径</label>
                  <select value={advDraft.repayBy} onChange={e => updateAdvDraft({ repayBy: e.target.value as 'assets' | 'shares' })}>
                    <option value="assets">按 {effectiveLoanSymbol} 金额</option>
                    <option value="shares">按 borrowShares 份额</option>
                  </select>
                </div>
                {advDraft.repayBy === 'assets' ? (
                  <div className="apyx-field">
                    <label>直接还款 {effectiveLoanSymbol} 数量</label>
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
                <label className="apyx-check apyx-field-span-2">
                  <input
                    type="checkbox"
                    checked={Boolean(advDraft.withdrawAllCollateral)}
                    onChange={e => updateAdvDraft({ withdrawAllCollateral: e.target.checked })}
                  />
                  <span>提取全部实时抵押（type(uint256).max，防 1 wei 抢跑）</span>
                </label>
                {!advDraft.withdrawAllCollateral ? (
                  <div className="apyx-field">
                    <label>提取抵押 apyUSD 数量</label>
                    <input type="text" value={advDraft.withdrawCollateralApy} onChange={e => updateAdvDraft({ withdrawCollateralApy: e.target.value })} />
                  </div>
                ) : null}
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
                      disabled={!effectivePositionExists || (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n)}
                      onClick={() => {
                        if (!effectivePositionExists) return;
                        const headBlock = independentSnap?.blockNumber ?? oc?.blockNumber ?? state.lastBlockNumber;
                        updateAdvDraft({
                          repayShares: effectivePositionBorrowShares.toString(),
                          withdrawCollateralApy: formatRawToken(effectivePositionCollateral.toString(), 18, 18),
                          deadlineBlock: headBlock && headBlock > 0 ? String(headBlock + 15) : '',
                          allowZeroRepay: false,
                          allowLowOracleFloor: false,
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
                  <input type="text" value={advDraft.withdrawCollateralApy} onChange={e => updateAdvDraft({ withdrawCollateralApy: e.target.value, allowLowOracleFloor: false })} />
                </div>
                <div className="apyx-field">
                  <label>最低收回 {effectiveLoanSymbol}（严格 &gt; 0）</label>
                  <input type="text" value={advDraft.minUsdcOut} onChange={e => updateAdvDraft({ minUsdcOut: e.target.value, allowLowOracleFloor: false })} />
                </div>
                <div className="apyx-field">
                  <label>白名单路由器地址</label>
                  <input type="text" value={advDraft.routerAddress} onChange={e => updateAdvDraft({ routerAddress: e.target.value, allowLowOracleFloor: false })} />
                </div>
                <div className="apyx-field">
                  <label>routerData（0x…）</label>
                  <input type="text" value={advDraft.routerData} onChange={e => updateAdvDraft({ routerData: e.target.value, allowLowOracleFloor: false })} />
                </div>
                <div className="apyx-field">
                  <label>deadlineBlock</label>
                  <input type="text" value={advDraft.deadlineBlock} onChange={e => updateAdvDraft({ deadlineBlock: e.target.value })} />
                </div>
                <label className="apyx-check apyx-field-span-2">
                  <input type="checkbox" checked={Boolean(advDraft.allowZeroRepay)} onChange={e => updateAdvDraft({ allowZeroRepay: e.target.checked })} />
                  <span>我确认零还债、仅撤抵押（高风险：有负债时将不偿还债务直接撤押）</span>
                </label>
                {advLowFloorAck.showCheckbox ? (
                  <label className="apyx-check apyx-field-span-2">
                    <input type="checkbox" disabled={indepState.loading} checked={Boolean(advDraft.allowLowOracleFloor)} onChange={e => updateAdvDraft({ allowLowOracleFloor: e.target.checked })} />
                    <span>
                      {advOracleFloor?.belowSafeFloor
                        ? `我已核对独立预言机折价 ${advOracleFloor.discountVsOraclePct.toFixed(2)}%（低于 ${(advOracleFloor.safeFloorRatioBps / 100).toFixed(0)}% 安全底线），显式确认极端脱锚/MEV 风险`
                        : '允许 minLoanOut 低于独立节点预言机 90% 安全底线（高风险：默认阻断低报价）'}
                    </span>
                  </label>
                ) : null}
                {advOracleFloor ? (
                  <div className="apyx-field apyx-field-span-2">
                    <Callout tone={advOracleFloor.belowSafeFloor ? 'error' : 'info'}>{advOracleFloor.summary}</Callout>
                  </div>
                ) : null}
                {advDecodeState.status === 'error' && advDecodeState.error ? (
                  <div className="apyx-field apyx-field-span-2">
                    <Callout tone="error">{advDecodeState.error}</Callout>
                  </div>
                ) : advDecodeState.status === 'ok' && advDecodeState.summary ? (
                  <div className="apyx-field apyx-field-span-2">
                    <Callout tone={advDecodeState.intermediateHopsVerified && advDecodeState.zeroFeeSplitProven ? 'info' : 'warning'}>
                      <div className="apyx-stack">
                        <strong>
                          {advDecodeState.intermediateHopsVerified && advDecodeState.zeroFeeSplitProven
                            ? '本地白名单解码已通过（全部中间池与金额/滑点已核实）：'
                            : '⚠️ 本地解码仅证明收款人、起止代币与金额（内部路由跳/费率未证明）：'}
                        </strong>
                        <span>{advDecodeState.summary} · keccak256 {shortHex(advDecodeState.dataHash, 10, 6)}</span>
                        {advDecodeState.provenChecks && advDecodeState.provenChecks.length > 0 ? (
                          <small className="apyx-ref-foot">已证：{advDecodeState.provenChecks.join('、')}</small>
                        ) : null}
                        {advDecodeState.unprovenAspects && advDecodeState.unprovenAspects.length > 0 ? (
                          <small className="apyx-ref-foot">未证：{advDecodeState.unprovenAspects.join('；')}</small>
                        ) : null}
                      </div>
                    </Callout>
                  </div>
                ) : null}
              </> : null}

              {advDraft.action === 'setMarket' ? <>
                <div className="apyx-field"><label>loanToken</label><input type="text" value={advDraft.marketLoanToken} onChange={e => updateAdvDraft({ marketLoanToken: e.target.value })} /></div>
                <div className="apyx-field"><label>collateralToken</label><input type="text" value={advDraft.marketCollateralToken} onChange={e => updateAdvDraft({ marketCollateralToken: e.target.value })} /></div>
                <div className="apyx-field"><label>oracle</label><input type="text" value={advDraft.marketOracle} onChange={e => updateAdvDraft({ marketOracle: e.target.value })} /></div>
                <div className="apyx-field"><label>irm</label><input type="text" value={advDraft.marketIrm} onChange={e => updateAdvDraft({ marketIrm: e.target.value })} /></div>
                <div className="apyx-field"><label>lltv (1e18)</label><input type="text" value={advDraft.marketLltv} onChange={e => updateAdvDraft({ marketLltv: e.target.value })} /></div>
              </> : null}

              <CommonAdvOwnerActionFields
                variant="fl"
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

            {(advDraft.action === 'setGuardConfig' || advDraft.action === 'setMarket') ? (
              <div className="apyx-subcard">
                <div className="apyx-subcard-head">
                  <h3>链上静态护栏参数（严禁后端静默回填）</h3>
                  <div className="apyx-btn-row">
                    {hasIndependentOnchainCheck ? (
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busy !== null}
                        onClick={() => void handleRefreshIndependentSnapshot(true)}
                      >
                        {busy === 'load-guard' ? '读取中…' : '从独立节点载入链上护栏'}
                      </button>
                    ) : null}
                    {vs ? (
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busy !== null}
                        onClick={() => {
                          setAdvGuardSelected(true);
                          updateAdvDraft(prev => ({ ...prev, guard: guardDraftFromFlashLoopSerialized(vs, effectiveLoanDecimals) }));
                        }}
                      >
                        载入服务端快照值（请逐项核对）
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy !== null}
                      onClick={() => {
                        setAdvGuardSelected(true);
                        const loanAddr = advDraft.marketLoanToken.trim().toLowerCase();
                        const recognizedSetMarket = loanAddr === APYX_CONTRACTS.apxUsd.toLowerCase()
                          ? 'apyusd-apxusd'
                          : loanAddr === APYX_CONTRACTS.usdc.toLowerCase()
                            ? 'apyusd-usdc'
                            : null;
                        const targetMarketKey = advDraft.action === 'setMarket'
                          ? (recognizedSetMarket ?? pinnedMarket.key)
                          : pinnedMarket.key;
                        const liveMarketKey = independentSnap
                          ? pinnedMarket.key
                          : (state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc');
                        const liveRef = independentSnap
                          ? morphoOraclePriceToNumber(independentSnap.onchainPosition.oraclePrice, effectiveLoanDecimals)
                          : state.morpho.oraclePrice;
                        const canReuseLiveRef = advDraft.action === 'setMarket'
                          ? recognizedSetMarket !== null && recognizedSetMarket === liveMarketKey
                          : targetMarketKey === liveMarketKey;
                        const refForTarget = canReuseLiveRef ? liveRef : null;
                        updateAdvDraft(prev => ({
                          ...prev,
                          guard: recommendFlashLoopGuardDraft(refForTarget, targetMarketKey, prev.guard, state.config),
                        }));
                      }}
                    >
                      按当前净值推荐护栏
                    </button>
                  </div>
                </div>
                {!effectiveOffline && (state.anchor.vaultMaxLtvClamped || (vs && vs.maxLtvBps < Math.round((state.config.discountLadderEnabled && state.config.discountLadder.length > 0 ? Math.max(state.config.targetSafeLtvPct, ...state.config.discountLadder.map(r => r.targetSafeLtvPct)) : state.config.targetSafeLtvPct) * 100))) ? (
                  <Callout tone="warning">
                    当前策略最高目标 LTV 超过金库 <code>maxLtvBps</code>（{formatLtvBps(vs?.maxLtvBps)}），点击上方「按当前净值推荐护栏」将同步推高 <code>maxLtvBps</code>（保持关闭紧急低卖价保护时仍严守 <code>emergencyLtvBps = 0</code>）。
                  </Callout>
                ) : null}
                {!advGuardSelected ? (
                  <Callout tone="info">
                    请先显式载入链上护栏、选择推荐默认，或手动编辑下方全部护栏参数后再生成载荷（后端轮询绝不静默覆盖你的输入）。
                  </Callout>
                ) : null}
                <GuardFieldsGrid
                  guard={advDraft.guard}
                  onChange={patch => {
                    setAdvGuardSelected(true);
                    updateAdvDraft(prev => ({ ...prev, guard: { ...prev.guard, ...patch } }));
                  }}
                />
              </div>
            ) : null}

            {advError ? (
              <Callout
                tone="error"
                action={advSuggestOffline && canToggleOffline && !effectiveOffline
                  ? {
                    label: '切换至纯本机应急恢复模式',
                    onClick: () => {
                      onOfflineEmergencyChange?.(true);
                      setConsoleOpen(true);
                      setAdvError(null);
                      setAdvSuggestOffline(false);
                    },
                  }
                  : undefined}
              >
                {advError}
              </Callout>
            ) : null}

            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleGenerateAdvanced()}>
                <Terminal size={14} aria-hidden="true" /> {busy === 'adv-gen' ? '核验并生成中…' : '核验并生成 Calldata'}
              </button>
              {advReply ? <>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || !canSignAdvanced}
                  title={!canSignAdvanced ? ((advDraft.action === 'acceptOwnership' ? acceptBtnTip : ownerBtnTip) ?? '不满足安全签名条件') : undefined}
                  onClick={() => {
                    const req = buildCurrentAdvRequest();
                    if (!req.ok) { setAdvError(req.error); return; }
                    void executeOwnerAction('adv-send', req.body, 'wallet', {
                      allowAnySender: advDraft.action === 'depositUsdc' || advDraft.action === 'depositApxUsd',
                      requirePendingOwner: advDraft.action === 'acceptOwnership',
                      allowZeroRepay: Boolean(advDraft.allowZeroRepay),
                      allowLowOracleFloor: advLowFloorAck.effectiveAllow,
                      title: `高级操作 · ${advDraft.action}`,
                    });
                  }}
                >
                  <Send size={14} aria-hidden="true" /> 钱包直签
                </button>
                {advSafeExport?.ok ? (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy !== null}
                    onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => {
                      downloadJsonFile(advSafeExport.filename, advSafeExport.json);
                    }, Boolean(advDraft.allowZeroRepay), advLowFloorAck.effectiveAllow)}
                  >
                    <Download size={14} aria-hidden="true" /> 下载 Safe JSON
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null}
                  onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => handleCopyTag('adv-json', formatFlashLoopCalldataJson(advReply)).then(() => undefined), Boolean(advDraft.allowZeroRepay), advLowFloorAck.effectiveAllow)}
                >
                  <Copy size={14} aria-hidden="true" /> {copiedTag === 'adv-json' ? '已复制' : '复制 JSON'}
                </button>
              </> : null}
            </div>

            {advReply ? (
              <SafeCalldataExportDrawer
                unverifiedOfflineWarning={advPreview?.unverifiedOffline
                  ? '⚠️ 未完成本机独立链上核验：仅按本机固定 5 元组离线编码，请在 Safe 签署前独立复核链上合约。'
                  : null}
                extraNotice={
                  <DeLoopSimulationNotice
                    preview={advPreview}
                    loanDecimals={effectiveLoanDecimals}
                    loanSymbol={effectiveLoanSymbol}
                    adapterAddress={pinnedAdapterAddr}
                  />
                }
                codeText={formatFlashLoopCalldataJson(advReply)}
              />
            ) : null}

            {/* 更换节点与移除金库 */}
            <div className="apyx-subcard">
              <div className="apyx-subcard-head">
                <h3>RPC 节点与解绑</h3>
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
                    <span>清除 WS RPC</span>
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
  otherModuleOperators = [],
  deploySession,
  onDeploySessionChange,
  onDeployedProfile,
  onRememberBinding,
  onRotationPinSaved,
  onClearBinding,
  liveError,
  offlineEmergency = false,
  onOfflineEmergencyChange,
  latestQuote,
  onRefresh,
  onCommit,
  onExpired,
  onCopy,
}: {
  state: FlashLoopStateView;
  binding: FlashLoopVaultBinding | null;
  otherModuleOperators?: readonly (string | null | undefined)[];
  deploySession?: DeploySessionMemory;
  onDeploySessionChange?: Dispatch<SetStateAction<DeploySessionMemory>>;
  onDeployedProfile?: (profileFile: DeployedProfileFile) => void;
  onRememberBinding: (pin: FlashLoopVaultBinding, options?: { offlineEmergency?: boolean }) => void;
  onRotationPinSaved: (pin: FlashLoopVaultBinding) => void;
  onClearBinding: () => void;
  liveError: string | null;
  offlineEmergency?: boolean;
  onOfflineEmergencyChange?: (next: boolean) => void;
  latestQuote: FlashLoopQuoteSnapshot | null;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
}) {
  const rawBackendConflict = flBackendConflictReason(state.wallet, binding);
  const effectiveOffline = Boolean(offlineEmergency);

  if (!state.wallet.configured && !effectiveOffline) {
    return <FlashLoopBindSection
      state={state}
      binding={binding}
      otherModuleOperators={otherModuleOperators}
      deploySession={deploySession}
      onDeploySessionChange={onDeploySessionChange}
      onDeployedProfile={onDeployedProfile}
      onOpenOfflineConsole={binding && onOfflineEmergencyChange ? () => onOfflineEmergencyChange(true) : undefined}
      onRememberBinding={onRememberBinding}
      onRefresh={onRefresh}
      onCommit={onCommit}
      onExpired={onExpired}
    />;
  }

  const effectiveState: FlashLoopStateView = effectiveOffline && binding
    ? normalizeOfflineFlashState(state, binding, rawBackendConflict ?? '纯本机应急恢复模式（已忽略不可信后端金库状态）')
    : state;

  return <div className="apyx-stack">
    {effectiveOffline && binding ? (
      <Callout
        tone="warning"
        action={onOfflineEmergencyChange
          ? { label: '退出纯本机应急恢复模式', onClick: () => onOfflineEmergencyChange(false) }
          : undefined}
      >
        当前已切换至纯本机应急恢复模式（本机固定循环贷金库 {shortHex(binding.vaultAddress, 10, 8)}，原因：{rawBackendConflict ?? '手动开启应急恢复'}）。本模式已清空并忽略不可信后端字段，仅开放暂停、禁用路由、逃生平仓、提资与所有权移交等恢复操作，严禁正向入金与启用路由。
      </Callout>
    ) : null}
    {!effectiveOffline ? <ApyxOperatorRotation config={loopRotation} state={state} onPinSaved={onRotationPinSaved} onCommit={onCommit} onExpired={onExpired} /> : null}
    <FlashLoopOwnerConsole
      key={JSON.stringify(binding)}
      state={effectiveState}
      binding={binding}
      liveError={liveError ?? (effectiveOffline && rawBackendConflict ? `后端状态冲突（${rawBackendConflict}），已切换至纯本机应急恢复模式` : null)}
      offlineEmergency={effectiveOffline}
      onOfflineEmergencyChange={onOfflineEmergencyChange}
      rawBackendConflict={rawBackendConflict}
      latestQuote={effectiveOffline ? null : latestQuote}
      onRememberBinding={onRememberBinding}
      onClearBinding={onClearBinding}
      onRefresh={onRefresh}
      onCommit={onCommit}
      onExpired={onExpired}
      onCopy={onCopy}
    />
  </div>;
}
