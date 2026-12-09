// 页面一键部署金库与部署绑定指南（docs/apyx.md §14），CoW 金库与循环贷金库共用；经 React.lazy 动态加载。
// 冷钱包签名并付 Gas，服务端全程不参与；编译产物与自动生成的热私钥只在当前标签页内存使用。
import {
  ChevronDown, Copy, Download, ExternalLink, Eye, EyeOff, LoaderCircle, RefreshCw, Rocket, Sliders, Upload, Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { validEthRpcUrl } from '../../src/apyx/contracts.ts';
import { FLASH_LOOP_MARKETS, validWsRpcUrl, type FlashLoopMarketKey } from '../../src/apyx/flash-loop-types.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { copyTextSafe, downloadJsonFile } from './apyx-browser-utils.ts';
import {
  DEFAULT_VAULT_V3_GUARD_DRAFT, etherscanTxUrl, recommendCowVaultGuardDraft, shortHex, validateVaultGuardDraft, type VaultGuardDraft,
} from './apyx-exec-form.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_DRAFT, defaultFlashLoopGuardDraftForMarket, recommendFlashLoopGuardDraft, validateFlashLoopGuardDraft, type FlashLoopGuardDraft,
} from './apyx-flash-loop-form.ts';
import { readFlashLoopBinding } from './apyx-flash-loop-binding.ts';
import { readVaultBinding } from './apyx-vault-binding.ts';
import { useBrowserWalletSession, useCopyTag, type ApyxNotice } from './apyx-vault-shared.tsx';
import {
  LOOP_DEPLOY_ROUTERS, VAULT_ARTIFACT_MAX_BYTES, VAULT_DEPLOY_CONTRACT_NAME,
  buildCowDeployPlan, buildLoopDeployPlan, clearPendingVaultDeploy, formatDeployedProfileFile,
  operatorAddressFromPrivateKey, parseVaultArtifact, predictDeployAddress, probeVaultDeploy,
  readPendingVaultDeploy, savePendingVaultDeploy, stripPlanData,
  type AutoBindViewState, type DeployedProfileFile, type DeployedVaultResult, type DeploySessionMemory,
  type LoopDeployRouterId, type PendingVaultDeploy, type VaultArtifact, type VaultDeployKind, type VaultDeployPlan,
} from './apyx-vault-deploy.ts';
import {
  chainIdLabel, fetchBrowserTxReceiptOnce, formatBrowserWalletError, readBrowserCode, readBrowserLatestNonce, readBrowserPendingNonce,
  readBrowserTxSenderNonce, sendBrowserDeployTx, switchToEthereumMainnet, type Eip1193Provider,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

export type { AutoBindViewState, DeployedVaultResult, DeploySessionMemory };

export interface ApyxVaultDeployPanelProps {
  kind: VaultDeployKind;
  /** 仅存于当前标签页内存的部署专用 Operator 私钥（自动生成或用户手填；只用于本机推导地址，不持久化）。 */
  operatorPrivateKey: string;
  onOperatorPrivateKeyChange?: (nextKey: string) => void;
  onRegenerateOperatorKey?: (extraExclude?: readonly (string | null | undefined)[]) => void;
  /** 热钱包来源是否由用户手动录入已有私钥（由父组件提升保持，切出再切回时不误标为自动生成）。 */
  customKeyMode?: boolean;
  onCustomKeyModeChange?: (next: boolean) => void;
  rpcUrl?: string;
  onRpcUrlChange?: (next: string) => void;
  wsRpcUrl?: string;
  onWsRpcUrlChange?: (next: string) => void;
  disabled?: boolean;
  /** 两个模块已知的 Operator 地址（服务端状态里的 Operator 等），部署时一律拒绝作发送方或 Owner（L207）。 */
  knownOperators?: readonly (string | null | undefined)[];
  /** 另一模块服务端已知的 Operator 地址，与本机绑定记录一起作跨模块 Operator 互斥拦截。 */
  otherModuleOperators?: readonly (string | null | undefined)[];
  /** 部署上链后由父组件维护的自动绑定状态（本组件不直接发起网络写入）。 */
  autoBind?: AutoBindViewState;
  onRetryBind?: () => void;
  onSwitchToManualBind?: () => void;
  /** 可选：实时保守锚 CR / apyUSD 兑换率 / Morpho 预言机价，用于一键按当前净值推荐部署护栏。 */
  anchorCr?: number | null;
  apyVaultRate?: number | null;
  morphoOraclePrice?: number | null;
  morphoOracleMarketKey?: FlashLoopMarketKey | null;
  onDeployed: (result: DeployedVaultResult, profileFile: DeployedProfileFile) => void;
}

const KIND_LABEL: Record<VaultDeployKind, string> = { cow: 'CoW 金库', loop: '循环贷金库' };

function isUserRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  return Number(err.code) === 4001 || (typeof err.message === 'string' && /user rejected|user denied|rejected the request/i.test(err.message));
}

/** 本机绑定记录里两个模块的 Operator（本机 pin 可信）与父组件传入的服务端已知 Operator。 */
function collectKnownOperators(
  kind: VaultDeployKind,
  extra: readonly (string | null | undefined)[],
  otherExtra: readonly (string | null | undefined)[],
): { other: string[]; all: string[] } {
  const norm = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) && !/^0x0{40}$/.test(v.trim()) ? v.trim().toLowerCase() : null);
  const cow = [norm(readVaultBinding()?.operator)].filter((v): v is string => v !== null);
  const loop = [norm(readFlashLoopBinding()?.operator)].filter((v): v is string => v !== null);
  const otherFromServer = otherExtra.map(norm).filter((v): v is string => v !== null);
  const other = [...new Set([...(kind === 'cow' ? loop : cow), ...otherFromServer])];
  const all = [...new Set([...cow, ...loop, ...otherFromServer, ...extra.map(norm).filter((v): v is string => v !== null)])];
  return { other, all };
}

function isSameRecord(a: PendingVaultDeploy | null, b: PendingVaultDeploy): boolean {
  return a !== null && a.startedAt === b.startedAt && a.from === b.from && a.nonce === b.nonce && a.kind === b.kind;
}

function resultFromPlan(plan: PendingVaultDeploy['plan'], vaultAddress: string, expectedCodeHash: string): DeployedVaultResult {
  return {
    kind: plan.kind,
    vaultAddress,
    expectedCodeHash,
    owner: plan.owner,
    operator: plan.operator,
    ...(plan.kind === 'cow' ? { domainName: plan.domainName, domainVersion: plan.domainVersion } : { marketId: plan.marketId }),
  };
}

export function ApyxDeployMemoryBackup({
  kind,
  session,
  onRetryRefresh,
}: {
  kind: VaultDeployKind;
  session: DeploySessionMemory;
  onRetryRefresh?: () => void;
}) {
  const { copiedTag, handleCopyTag } = useCopyTag(copyTextSafe);
  const [showKey, setShowKey] = useState(false);
  const [dlError, setDlError] = useState<string | null>(null);
  const pending = readPendingVaultDeploy(kind);
  const deployed = session.lastDeployed;
  const derived = operatorAddressFromPrivateKey(session.operatorPrivateKey);
  const hasRelevantMemory = Boolean(deployed || (pending && derived && derived === pending.plan.operator));
  if (!hasRelevantMemory) return null;

  const vaultAddr = deployed?.result.vaultAddress ?? pending?.predictedAddress ?? '';
  const operatorAddr = deployed?.result.operator ?? pending?.plan.operator ?? derived ?? '';
  const keyMatches = Boolean(derived && operatorAddr && derived === operatorAddr.toLowerCase());
  const profileFile = deployed?.profileFile ?? session.autoBind.profileFile ?? null;

  return <section className="panel apyx-panel">
    <div className="panel-head">
      <div>
        <h2>{KIND_LABEL[kind]} · 本页内存备份与续期恢复</h2>
        <p className="panel-sub">以下信息仅来自当前标签页内存（不含服务端数据，未写入本地存储）；请勿直接刷新页面。</p>
      </div>
    </div>
    <div className="apyx-stack">
      <Callout tone="warning">
        登录会话已失效或服务暂不可达，但刚部署的{KIND_LABEL[kind]}（{vaultAddr ? shortHex(vaultAddr, 10, 8) : '待核对'}）与专用热钱包（{operatorAddr ? shortHex(operatorAddr, 8, 6) : '—'}）已完整暂存在当前页面内存。请先备份热私钥并下载 <code>profile.json</code>，再在新标签页重新登录后点击「重新连接并继续绑定」。
      </Callout>
      {dlError ? <Callout tone="error">{dlError}</Callout> : null}
      <div className="apyx-btn-row">
        {keyMatches && session.operatorPrivateKey ? (
          <button type="button" className="button secondary" onClick={() => setShowKey(v => !v)}>
            {showKey ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />} {showKey ? '隐藏私钥' : '备份私钥'}
          </button>
        ) : null}
        {profileFile ? (
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              if (!downloadJsonFile(profileFile.filename, profileFile.content)) {
                setDlError('浏览器阻止了下载，请检查下载权限');
              } else {
                setDlError(null);
              }
            }}
          >
            <Download size={14} aria-hidden="true" /> 下载 profile.json
          </button>
        ) : null}
        {onRetryRefresh ? (
          <button type="button" className="button primary" onClick={onRetryRefresh}>
            重新连接并继续绑定
          </button>
        ) : null}
      </div>
      {showKey && keyMatches && session.operatorPrivateKey ? (
        <div className="apyx-stack">
          <pre className="apyx-code-block">{session.operatorPrivateKey}</pre>
          <div className="apyx-btn-row">
            <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyTag('mem-pk', session.operatorPrivateKey)}>
              <Copy size={12} aria-hidden="true" /> {copiedTag === 'mem-pk' ? '已复制私钥' : '复制私钥备份'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  </section>;
}

export function ApyxVaultDeployGuide({ kind }: { kind: VaultDeployKind }) {
  return <details className="apyx-details">
    <summary><ChevronDown size={14} aria-hidden="true" />部署与绑定指南（CoW 金库与循环贷金库通用）</summary>
    <div className="apyx-details-body">
      <p>两个金库是两份独立合约，各部署一次、各自动绑定一次。可以共用同一个冷钱包当 Owner，页面会为两个金库各自自动生成独立热钱包（Operator，不能提币，仅用于自动执行）。</p>
      <ol className="apyx-guide-steps">
        <li><strong>取编译产物</strong>：在私有合约仓 <code>hxx344/vault-contracts</code> 的 <code>artifacts/</code> 目录找到 <code>{VAULT_DEPLOY_CONTRACT_NAME[kind]}.json</code>（只在浏览器内存读取，不上传服务器）。</li>
        <li><strong>连冷钱包并确认热钱包</strong>：连接持有少量 ETH（约 0.01–0.03 ETH 付部署 Gas）的浏览器冷钱包。页面已自动生成一把专用 Operator 热钱包，如需保留可点「备份私钥」；一般直接用默认值即可。</li>
        <li><strong>一键部署并自动绑定</strong>：风控护栏与路由已带安全默认值（部署后可在 Owner 操作台修改），确认后点「用冷钱包部署并自动绑定」。上链核验代码指纹后会自动完成绑定并锁定本机身份。</li>
        <li><strong>授权、入金与充 Gas</strong>：进入就绪页后，用冷钱包在 Owner 操作台给金库授权或入金，并给 Operator 热钱包转入少量 ETH（如 0.02–0.05 ETH）作日常 Gas，同时下载 <code>profile.json</code> 留存。</li>
        <li><strong>另一个金库</strong>：切到另一个页签（「热钱包与授权」或「apyUSD 循环贷」）重复上述 3 步，页面会自动生成另一把不冲突的热钱包。</li>
      </ol>
      <p>已有金库或需要离线部署时，可切到「绑定已有金库」导入 <code>profile.json</code> 绑定。</p>
    </div>
  </details>;
}

export default function ApyxVaultDeployPanel({
  kind,
  operatorPrivateKey,
  onOperatorPrivateKeyChange,
  onRegenerateOperatorKey,
  customKeyMode: controlledCustomKeyMode,
  onCustomKeyModeChange,
  rpcUrl = '',
  onRpcUrlChange,
  wsRpcUrl = '',
  onWsRpcUrlChange,
  disabled = false,
  knownOperators = [],
  otherModuleOperators = [],
  autoBind,
  onRetryBind,
  onSwitchToManualBind,
  anchorCr = null,
  apyVaultRate = null,
  morphoOraclePrice = null,
  morphoOracleMarketKey = null,
  onDeployed,
}: ApyxVaultDeployPanelProps) {
  const dialog = useDialogGuard();
  const { copiedTag, handleCopyTag } = useCopyTag(copyTextSafe);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => { busyRef.current = next; setBusy(next); };
  const [notice, setNotice] = useState<ApyxNotice | null>(null);
  const session = useBrowserWalletSession({
    busyRef, setBusySync, setNotice,
    connectErrorFallback: '连接冷钱包失败', switchSuccessText: '已切换到以太坊主网',
  });
  const { wallets, selectedWalletId, setSelectedWalletId, activeWallet, walletConn, handleConnectWallet, handleSwitchMainnet } = session;

  const [artifact, setArtifact] = useState<VaultArtifact | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [ownerInput, setOwnerInput] = useState('');
  const [ownerTouched, setOwnerTouched] = useState(false);
  const [operatorInput, setOperatorInput] = useState('');
  const [localCustomKeyMode, setLocalCustomKeyMode] = useState(false);
  const customKeyMode = controlledCustomKeyMode ?? localCustomKeyMode;
  const setCustomKeyMode = (next: boolean) => {
    setLocalCustomKeyMode(next);
    onCustomKeyModeChange?.(next);
  };
  const [showKeyBackup, setShowKeyBackup] = useState(false);

  const derivedOperator = operatorAddressFromPrivateKey(operatorPrivateKey);
  const cleanExternalOperator = operatorInput.trim();
  const hasExternalOperatorOverride = Boolean(
    cleanExternalOperator && cleanExternalOperator.toLowerCase() !== derivedOperator,
  );
  const operatorAddr = cleanExternalOperator || derivedOperator || '';

  const [domainName, setDomainName] = useState('Vault');
  const [domainVersion, setDomainVersion] = useState('1');
  const [enableKyber, setEnableKyber] = useState(true);
  const [enableApyUsd, setEnableApyUsd] = useState(true);
  const [cowGuard, setCowGuard] = useState<VaultGuardDraft>({ ...DEFAULT_VAULT_V3_GUARD_DRAFT });
  const [market, setMarket] = useState<FlashLoopMarketKey>('apyusd-usdc');
  const [routers, setRouters] = useState<LoopDeployRouterId[]>(LOOP_DEPLOY_ROUTERS.filter(r => r.defaultOn).map(r => r.id));
  const [loopGuard, setLoopGuard] = useState<FlashLoopGuardDraft>({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT });
  const [loopGuardTouched, setLoopGuardTouched] = useState(false);
  const loopRefPrice = morphoOracleMarketKey === market
    && typeof morphoOraclePrice === 'number'
    && Number.isFinite(morphoOraclePrice)
    && morphoOraclePrice > 0
    ? morphoOraclePrice
    : null;

  const [pending, setPending] = useState<PendingVaultDeploy | null>(() => readPendingVaultDeploy(kind));
  const [deployed, setDeployed] = useState<{ result: DeployedVaultResult; profileFile: DeployedProfileFile } | null>(null);

  useEffect(() => {
    if (!ownerTouched && walletConn?.address) setOwnerInput(walletConn.address);
  }, [walletConn?.address, ownerTouched]);

  useEffect(() => {
    if (kind === 'loop' && !loopGuardTouched && !pending && !deployed && loopRefPrice !== null) {
      setLoopGuard(prev => {
        const next = recommendFlashLoopGuardDraft(loopRefPrice, market, prev);
        return next.maxBuyPrice === prev.maxBuyPrice
          && next.minSellPrice === prev.minSellPrice
          && next.emergencyMinSellPrice === prev.emergencyMinSellPrice
          && next.maxLtvBps === prev.maxLtvBps
          && next.emergencyLtvBps === prev.emergencyLtvBps
          ? prev
          : next;
      });
    }
  }, [kind, loopGuardTouched, pending, deployed, loopRefPrice, market]);

  // 自动生成的热钱包若与刚连接/切换的冷钱包或异步到达的已知 Operator 撞址，自动重新生成（仅在空闲、无在途部署、未等待补绑、非手动私钥模式下）。
  useEffect(() => {
    const unboundDeploy = Boolean(autoBind && autoBind.status !== 'idle');
    if (busy !== null || pending || deployed || unboundDeploy || customKeyMode || cleanExternalOperator || !derivedOperator || !onRegenerateOperatorKey) return;
    const known = collectKnownOperators(kind, knownOperators, otherModuleOperators);
    const walletAddr = walletConn?.address?.toLowerCase() ?? '';
    const ownerAddr = ownerInput.trim().toLowerCase();
    const collides = known.all.includes(derivedOperator)
      || (walletAddr !== '' && derivedOperator === walletAddr)
      || (ownerAddr !== '' && derivedOperator === ownerAddr);
    if (collides) {
      onRegenerateOperatorKey([walletAddr, ownerAddr, ...known.all, derivedOperator]);
    }
  }, [busy, pending, deployed, autoBind?.status, customKeyMode, cleanExternalOperator, derivedOperator, kind, knownOperators, otherModuleOperators, walletConn?.address, ownerInput, onRegenerateOperatorKey]);

  const onArtifactFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > VAULT_ARTIFACT_MAX_BYTES) { setNotice({ tone: 'error', text: '编译产物文件过大（上限 512 KB）' }); return; }
    let text: string;
    try { text = await file.text(); } catch { setNotice({ tone: 'error', text: '读取本地编译产物失败' }); return; }
    const parsed = parseVaultArtifact(text, kind);
    if (!parsed.ok) { setArtifact(null); setNotice({ tone: 'error', text: parsed.error }); return; }
    setArtifact(parsed.artifact);
    setNotice({ tone: 'info', text: `已载入 ${parsed.artifact.name}（运行码 ${parsed.artifact.runtimeBytes.toLocaleString()} B，代码指纹 ${shortHex(parsed.artifact.runtimeCodeHash, 10, 8)}）` });
  };

  const buildPlan = (): { ok: true; plan: VaultDeployPlan; summary: string } | { ok: false; error: string } => {
    if (!artifact) return { ok: false, error: '请先选择编译产物' };
    if (willAutoBind) {
      const cleanRpc = rpcUrl.trim();
      if (cleanRpc && !validEthRpcUrl(cleanRpc)) {
        return {
          ok: false,
          error: '高级参数中的以太坊主网 HTTP RPC 须为 https://（本机/内网/Tailscale 节点允许 http://），且不能含账密或 hash',
        };
      }
      if (kind === 'loop') {
        const cleanWs = wsRpcUrl.trim();
        if (cleanWs && !validWsRpcUrl(cleanWs)) {
          return { ok: false, error: '高级参数中的 WebSocket RPC 须为 wss:// 或本机/内网/Tailscale ws:// 地址，且不能含账密或 hash' };
        }
      }
    }
    if (kind === 'cow') {
      const checked = validateVaultGuardDraft({
        ...cowGuard,
        vaultVersion: 3,
        ...(enableApyUsd ? {} : { secondaryMaxBuyPrice: '0', secondaryMinSellPrice: '0', allowSecondarySellOrders: false }),
      });
      if (!checked.ok) return checked;
      const plan = buildCowDeployPlan(artifact, { owner: ownerInput, operator: operatorAddr, domainName, domainVersion, enableKyber, enableApyUsd, guard: checked.guardConfig });
      if (!plan.ok) return plan;
      const g = cowGuard;
      return {
        ok: true,
        plan: plan.value,
        summary: [
          `apxUSD 买价 ≤ ${g.maxBuyPrice}，卖价 ≥ ${g.minSellPrice}，${g.allowSellOrders ? '允许' : '禁止'}卖单，有效期 ≤ ${g.maxOrderDuration} 秒`,
          enableApyUsd ? `apyUSD 买价 ≤ ${g.secondaryMaxBuyPrice}，卖价 ≥ ${g.secondaryMinSellPrice}，${g.allowSecondarySellOrders ? '允许' : '禁止'}卖单` : '不启用 apyUSD 副标的',
          enableKyber ? `启用 Kyber DSLO，协议费上限 ${g.maxProtocolFeeUnits} units` : '不启用 Kyber DSLO',
          `EIP-712 域：${domainName.trim()} / ${domainVersion.trim()}`,
        ].join('\n'),
      };
    }
    const spec = FLASH_LOOP_MARKETS[market];
    const checked = validateFlashLoopGuardDraft(loopGuard, spec.lltv18, spec.loanDecimals, { referencePrice: loopRefPrice ?? undefined });
    if (!checked.ok) return checked;
    const plan = buildLoopDeployPlan(artifact, { owner: ownerInput, operator: operatorAddr, market, routers, guard: checked.guardConfig });
    if (!plan.ok) return plan;
    const g = loopGuard;
    return {
      ok: true,
      plan: plan.value,
      summary: [
        `市场：${spec.label}（LLTV ${spec.lltvBps / 100}%）`,
        `路由：${LOOP_DEPLOY_ROUTERS.filter(r => routers.includes(r.id)).map(r => r.label).join('、')}`,
        `买价 ≤ ${g.maxBuyPrice}，卖价 ≥ ${g.minSellPrice}，紧急卖价 ≥ ${g.emergencyMinSellPrice}`,
        `LTV 硬顶 ${g.maxLtvBps} bps，紧急 LTV ${g.emergencyLtvBps} bps，总债务 ≤ ${g.maxTotalDebt} ${spec.loanSymbol}`,
        `热钱包平仓：${g.allowOperatorDeLoop ? '开' : '关'}`,
      ].join('\n'),
    };
  };

  const ensureMainnet = async (provider: Eip1193Provider) => {
    const chain = await provider.request({ method: 'eth_chainId' });
    if (typeof chain === 'string' && chain.toLowerCase() === '0x1') return;
    await switchToEthereumMainnet(provider);
  };

  const persistRecord = (record: PendingVaultDeploy) => {
    savePendingVaultDeploy(record);
    setPending(record);
  };

  const finishDeployed = (record: PendingVaultDeploy) => {
    const address = record.predictedAddress;
    const result = resultFromPlan(record.plan, address, record.expectedCodeHash);
    const profileFile = formatDeployedProfileFile(record.plan, address, record.expectedCodeHash);
    clearPendingVaultDeploy(kind);
    setPending(null);
    setDeployed({ result, profileFile });
    onDeployed(result, profileFile);
    setNotice({ tone: 'info', text: `链上部署已核验通过：${KIND_LABEL[kind]}地址 ${address}。` });
  };

  /** 轮询核对在途部署；只有链上确定的结果才进入终态，读不到一律视为「仍在等待」（L039/L092/L093）。 */
  const checkPending = async (initial: PendingVaultDeploy, provider: Eip1193Provider, waitMs: number) => {
    let record = initial;
    let nonceConsumedOnce = false;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const probe = await probeVaultDeploy(record, {
        receipt: txHash => fetchBrowserTxReceiptOnce(provider, txHash),
        txSenderNonce: txHash => readBrowserTxSenderNonce(provider, txHash),
        code: address => readBrowserCode(provider, address),
        latestNonce: address => readBrowserLatestNonce(provider, address),
      });
      if (!dialog.isAlive()) return;
      if (probe.kind === 'deployed') { finishDeployed(probe.record); return; }
      if (probe.kind === 'reverted') {
        setNotice({ tone: 'error', text: '部署交易在链上执行失败（reverted），参数可能不满足合约约束。请清除记录后核对参数重试。' });
        return;
      }
      if (probe.kind === 'address-mismatch') {
        setNotice({ tone: 'error', text: `回执中的合约地址（${probe.contractAddress ?? '空'}）与冷钱包这笔交易的 nonce 推算结果不一致，已停止自动填表。请到 Etherscan 核对后再清除这条部署记录。` });
        return;
      }
      if (probe.record !== record) { record = probe.record; persistRecord(record); }
      if (probe.kind === 'code-mismatch') {
        setNotice({ tone: 'error', text: `地址 ${record.predictedAddress} 上的代码与编译产物指纹不一致，已停止自动填表。请到 Etherscan 核对后再清除这条部署记录。` });
        return;
      }
      if (probe.kind === 'nonce-consumed') {
        if (nonceConsumedOnce) {
          setNotice(probe.verified ? {
            tone: 'error',
            text: `冷钱包 nonce ${record.nonce} 已被其他交易占用，预测地址上没有合约：这笔部署没有上链（可能在钱包里被取消）。请到 Etherscan 查看冷钱包 ${record.from} 的交易，确认没有新合约后再清除记录、重新部署。`,
          } : {
            tone: 'warning',
            text: `无法确认部署结果：按发送前预估的 nonce ${record.nonce} 推算的地址上没有合约，但该 nonce 已被使用，钱包可能改用了别的 nonce。请到 Etherscan 查看冷钱包 ${record.from} 的交易：若有新合约，按其地址手动绑定；确认没有后再清除记录。`,
          });
          return;
        }
        nonceConsumedOnce = true;
      } else {
        nonceConsumedOnce = false;
        if (Date.now() >= deadline) {
          setNotice({
            tone: 'warning',
            text: probe.kind === 'waiting' && probe.receiptConfirmed
              ? '部署交易已成功上链，但钱包节点暂时读不到合约代码。稍后点「核对部署结果」，请勿重复部署。'
              : record.txHash
              ? '部署交易尚未确认，可能仍在打包。稍后点「核对部署结果」，或到 Etherscan 查看。'
              : '钱包没有返回交易哈希，部署结果未知。请勿重复部署：先在钱包里查看是否已发出，稍后点「核对部署结果」。',
          });
          return;
        }
      }
      await new Promise(resolve => window.setTimeout(resolve, 4_000));
      if (!dialog.isAlive()) return;
    }
  };

  const handleDeploy = async () => {
    if (busyRef.current || locked || hasUnboundDeploy || !activeWallet) return;
    const existing = readPendingVaultDeploy(kind);
    if (pending || existing) {
      if (existing) setPending(existing);
      setNotice({ tone: 'error', text: '已有一笔部署待核对，请先核对结果或确认未发生后清除记录，避免重复部署。' });
      return;
    }
    const built = buildPlan();
    if (!built.ok) { setNotice({ tone: 'error', text: built.error }); return; }
    const plan = built.plan;
    const known = collectKnownOperators(kind, knownOperators, otherModuleOperators);
    if (known.all.includes(plan.owner)) { setNotice({ tone: 'error', text: 'Owner 不能是平台已知的 Operator 热钱包地址' }); return; }
    if (known.other.includes(plan.operator)) {
      setNotice({ tone: 'error', text: `Operator 与${kind === 'cow' ? '循环贷金库' : 'CoW 金库'}已绑定的 Operator 相同，两个金库必须使用不同的 Operator` });
      return;
    }
    setBusySync('deploy');
    setNotice(null);
    const intentBox: { record: PendingVaultDeploy | null } = { record: null };
    try {
      const provider = activeWallet.provider;
      await ensureMainnet(provider);
      const accounts = await provider.request({ method: 'eth_requestAccounts' });
      const from = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0].toLowerCase() : '';
      if (!from) throw new Error('浏览器钱包未返回账号');
      if (from === plan.operator || known.all.includes(from)) throw new Error('冷热分权拦截：当前钱包地址是 Operator 热钱包，请切换到冷钱包');
      const nonceGuess = await readBrowserPendingNonce(provider, from);
      const autoBindHint = derivedOperator === plan.operator
        ? '上链核验通过后，将自动使用当前内存热私钥完成服务器绑定（请勿在确认前刷新页面）。'
        : '本次使用了外部 Operator 地址，上链后需手动填入对应私钥完成绑定。';
      const ok = await dialog.confirm(
        `用冷钱包 ${shortHex(from, 8, 6)} 部署 ${KIND_LABEL[kind]}？\n\nOwner：${plan.owner}\nOperator：${plan.operator}\n预测地址：${predictDeployAddress(from, nonceGuess)}\n\n${built.summary}\n\n${autoBindHint}\n部署后 Owner、Operator 与护栏都可在 Owner 操作台修改。Gas 由冷钱包支付。`,
        { title: `部署 ${KIND_LABEL[kind]}`, confirmLabel: derivedOperator === plan.operator ? '部署并自动绑定' : '用冷钱包部署' },
      );
      if (!ok) return;
      if (readPendingVaultDeploy(kind)) throw new Error('已有一笔部署待核对（可能在另一个标签页发出），已停止发送');
      const sent = await sendBrowserDeployTx(provider, {
        expectedFrom: from,
        rejectFrom: [plan.operator, ...known.all],
        data: plan.data,
        // 本地校验全部通过、调用 eth_sendTransaction 之前先落意图记录：之后任何异常都按「结果未知」处理，不提示重试
        onBeforeSend: sender => {
          const record: PendingVaultDeploy = {
            kind, txHash: null, from: sender, nonce: nonceGuess, predictedAddress: predictDeployAddress(sender, nonceGuess),
            expectedCodeHash: artifact!.runtimeCodeHash, startedAt: Date.now(), plan: stripPlanData(plan),
          };
          if (readPendingVaultDeploy(kind)) throw new Error('已有一笔部署待核对（可能在另一个标签页发出），已停止发送');
          savePendingVaultDeploy(record);
          // 读回确认确实是本标签页写入的记录；存储不可用或被并发覆盖时，在发送前中止
          if (!isSameRecord(readPendingVaultDeploy(kind), record)) throw new Error('无法在本机保存部署记录（存储不可用或另一标签页同时部署），已停止发送');
          intentBox.record = record;
          setPending(record);
        },
      });
      const base = intentBox.record;
      if (!base) throw new Error('内部错误：缺少部署意图记录');
      let nonce = nonceGuess;
      for (let i = 0; i < 5; i += 1) {
        const tx = await readBrowserTxSenderNonce(provider, sent.txHash).catch(() => null);
        if (tx && tx.from === sent.from) { nonce = tx.nonce; break; }
        await new Promise(resolve => window.setTimeout(resolve, 1_000));
      }
      const record: PendingVaultDeploy = { ...base, txHash: sent.txHash, from: sent.from, nonce, predictedAddress: predictDeployAddress(sent.from, nonce) };
      persistRecord(record);
      setNotice({ tone: 'info', text: '部署交易已发出，正在等待上链确认并核验代码指纹…' });
      await checkPending(record, provider, 180_000);
    } catch (error) {
      if (intentBox.record && isUserRejection(error)) {
        if (isSameRecord(readPendingVaultDeploy(kind), intentBox.record)) clearPendingVaultDeploy(kind);
        setPending(readPendingVaultDeploy(kind));
        setNotice({ tone: 'error', text: formatBrowserWalletError(error, '部署失败') });
      } else if (intentBox.record) {
        setNotice({ tone: 'warning', text: `${formatBrowserWalletError(error, '钱包没有返回结果')}。部署交易可能已经发出，请勿重复部署：稍后点「核对部署结果」，或到 Etherscan 查看冷钱包的交易。` });
      } else {
        setNotice({ tone: 'error', text: formatBrowserWalletError(error, '部署失败') });
      }
    } finally {
      setBusySync(null);
    }
  };

  const handleRecheck = async () => {
    if (busyRef.current || !pending || !activeWallet) return;
    setBusySync('recheck');
    setNotice(null);
    try {
      await ensureMainnet(activeWallet.provider);
      await checkPending(pending, activeWallet.provider, 0);
    } catch (error) {
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '核对部署结果失败') });
    } finally {
      setBusySync(null);
    }
  };

  const handleClearPending = async () => {
    if (busyRef.current) return;
    const ok = await dialog.confirm('清除这条部署记录？只删除本机浏览器里的记录，不影响链上交易。', { title: '清除部署记录', confirmLabel: '清除' });
    if (!ok) return;
    clearPendingVaultDeploy(kind);
    setPending(null);
  };

  const downloadableProfile = deployed?.profileFile ?? autoBind?.profileFile ?? null;

  const handleDownloadProfile = () => {
    if (!downloadableProfile) return;
    if (!downloadJsonFile(downloadableProfile.filename, downloadableProfile.content)) {
      setNotice({ tone: 'error', text: '浏览器阻止了下载，请检查下载权限' });
    }
  };

  const handleRegenerateClick = () => {
    if (keyEditLocked || !onRegenerateOperatorKey) return;
    const known = collectKnownOperators(kind, knownOperators, otherModuleOperators);
    setOperatorInput('');
    setShowKeyBackup(false);
    setCustomKeyMode(false);
    onRegenerateOperatorKey([walletConn?.address, ownerInput, ...known.all, derivedOperator]);
  };

  const cowField = (key: keyof VaultGuardDraft, label: string, id: string) => (
    <div className="apyx-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="text" disabled={locked || pending !== null} value={String(cowGuard[key] ?? '')} onChange={e => setCowGuard(prev => ({ ...prev, [key]: e.target.value }))} />
    </div>
  );
  const loopField = (key: keyof FlashLoopGuardDraft, label: string, id: string) => (
    <div className="apyx-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        disabled={locked || pending !== null}
        value={String(loopGuard[key])}
        onChange={e => {
          setLoopGuardTouched(true);
          setLoopGuard(prev => ({ ...prev, [key]: e.target.value }));
        }}
      />
    </div>
  );

  const loanSymbol = FLASH_LOOP_MARKETS[market].loanSymbol;
  const idp = `vd-${kind}`;
  const isAutoBinding = autoBind?.status === 'binding';
  const hasPendingBind = autoBind?.status === 'binding' || autoBind?.status === 'failed';
  const hasUnboundDeploy = Boolean(autoBind && autoBind.status !== 'idle');
  const locked = disabled || busy !== null || isAutoBinding;
  const willAutoBind = Boolean(derivedOperator && !hasExternalOperatorOverride);
  const pendingKeyMatches = Boolean(pending && derivedOperator && derivedOperator === pending.plan.operator);
  const keyEditLocked = locked || pending !== null || hasPendingBind || Boolean(deployed && derivedOperator === deployed.result.operator);
  const step1Done = artifact !== null;
  const step2Done = Boolean(walletConn?.isMainnet && operatorAddr);
  const canDeploy = Boolean(!locked && !hasUnboundDeploy && artifact && walletConn?.isMainnet && operatorAddr && pending === null);
  const deployBlocker = pending
    ? '先处理上方待核对的部署'
    : isAutoBinding
    ? '正在自动绑定…'
    : autoBind?.status === 'missing-key'
    ? '刚部署的金库尚未绑定，请先前往「绑定已有金库」补填原私钥完成绑定'
    : hasPendingBind
    ? '刚部署的金库尚未绑定，请先重试绑定或切到绑定表单完成绑定'
    : !artifact
    ? '先完成第 1 步：选择编译产物'
    : !walletConn
    ? '先完成第 2 步：连接冷钱包'
    : !walletConn.isMainnet
    ? '请先将冷钱包切到以太坊主网'
    : !operatorAddr
    ? '请生成或填入有效的热钱包私钥'
    : null;

  return <div className="apyx-stack">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}

    {pending ? (
      <Callout tone="info">
        <div className="apyx-stack">
          <span>
            有一笔 {KIND_LABEL[kind]} 部署交易待核对：
            {pending.txHash ? (
              <a href={etherscanTxUrl(pending.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
                {shortHex(pending.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" />
              </a>
            ) : (
              <>钱包未返回哈希（冷钱包 <code>{pending.from}</code>，nonce {pending.nonce}）</>
            )}
            ，预测地址 <code>{pending.predictedAddress}</code>，Operator <code>{shortHex(pending.plan.operator, 8, 6)}</code>。核对完成或确认未发生前不能再次部署。
          </span>
          {!pendingKeyMatches ? (
            <span className="apyx-ref-foot">
              当前标签页内存里的热钱包私钥与这笔部署的 Operator（{shortHex(pending.plan.operator, 8, 6)}）不一致（可能刷新过页面或使用了外部地址）。上链核验通过后不会自动绑定，将为您填入合约信息并保留 <code>profile.json</code> 下载，请补填原 Operator 私钥完成绑定。
            </span>
          ) : null}
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" disabled={locked || !activeWallet} onClick={() => void handleRecheck()}>
              {busy === 'recheck' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null}核对部署结果
            </button>
            <button type="button" className="apyx-seg-btn" disabled={locked} onClick={() => void handleClearPending()}>清除记录</button>
          </div>
        </div>
      </Callout>
    ) : null}

    {autoBind && autoBind.status !== 'idle' ? (
      <Callout tone={autoBind.status === 'failed' ? 'error' : autoBind.status === 'missing-key' ? 'warning' : 'info'}>
        <div className="apyx-stack">
          <span className="apyx-inline-dd">
            {autoBind.status === 'binding' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null}
            <span>{autoBind.message}</span>
          </span>
          {autoBind.status !== 'binding' ? (
            <div className="apyx-btn-row">
              {autoBind.status === 'failed' && autoBind.canRetry && onRetryBind ? (
                <button type="button" className="button primary" disabled={locked} onClick={onRetryBind}>重试绑定</button>
              ) : null}
              {downloadableProfile ? (
                <button type="button" className="button secondary" onClick={handleDownloadProfile}>
                  <Download size={14} aria-hidden="true" /> 下载 profile.json
                </button>
              ) : null}
              {onSwitchToManualBind ? (
                <button type="button" className="button secondary" disabled={locked} onClick={onSwitchToManualBind}>
                  {autoBind.status === 'missing-key' ? '前往填入私钥完成绑定' : '切到绑定表单（可配自定义 RPC）'}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </Callout>
    ) : deployed ? (
      <div className="apyx-btn-row">
        <span className="apyx-pill ok">已部署 {shortHex(deployed.result.vaultAddress, 10, 8)}</span>
        <button type="button" className="button secondary" onClick={() => onDeployed(deployed.result, deployed.profileFile)}>重新填入绑定表单</button>
        <button type="button" className="button secondary" onClick={handleDownloadProfile}>
          <Download size={14} aria-hidden="true" /> 下载 profile.json
        </button>
      </div>
    ) : null}

    {/* 第 1 步：选择编译产物 */}
    <div className="apyx-subcard">
      <div className="apyx-subcard-head">
        <h3>1. 选择编译产物</h3>
        <span className={`apyx-pill ${step1Done ? 'ok' : 'warn'}`}>
          {artifact ? `${artifact.name} · ${artifact.runtimeBytes.toLocaleString()} B · ${shortHex(artifact.runtimeCodeHash, 8, 6)}` : '未选择'}
        </span>
      </div>
      <div className="apyx-btn-row">
        <input ref={fileRef} type="file" accept=".json,application/json" className="visually-hidden" onChange={e => { void onArtifactFile(e.target.files?.[0]); e.target.value = ''; }} />
        <button type="button" className="button secondary" disabled={locked} onClick={() => fileRef.current?.click()}>
          <Upload size={14} aria-hidden="true" /> 选择 {VAULT_DEPLOY_CONTRACT_NAME[kind]}.json
        </button>
        <span className="apyx-ref-foot">取自私有仓 <code>artifacts/{VAULT_DEPLOY_CONTRACT_NAME[kind]}.json</code>，仅浏览器内存读取，不上传服务器。</span>
      </div>
    </div>

    {/* 第 2 步：冷钱包（Owner）与自动热钱包（Operator） */}
    <div className="apyx-subcard">
      <div className="apyx-subcard-head">
        <h3>2. 冷钱包（Owner）与专用热钱包（Operator）</h3>
        <span className={`apyx-pill ${step2Done ? 'ok' : 'warn'}`}>
          {step2Done ? '已就绪' : !walletConn ? '待连接冷钱包' : !walletConn.isMainnet ? '需切换主网' : '待生成热钱包'}
        </span>
      </div>

      <div className="apyx-deploy-row">
        <span className="apyx-deploy-label">冷钱包（Owner，付部署 Gas）</span>
        <div className="apyx-btn-row">
          {wallets.length > 1 ? (
            <select className="apyx-wallet-select" aria-label="选择浏览器钱包" value={selectedWalletId} disabled={locked} onChange={e => setSelectedWalletId(e.target.value)}>
              {wallets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          ) : null}
          {!activeWallet ? <span className="apyx-pill warn">未检测到浏览器钱包插件</span> : walletConn ? <>
            <span className="apyx-pill info">{activeWallet.name} · {shortHex(walletConn.address, 8, 6)}</span>
            <span className={`apyx-pill ${walletConn.isMainnet ? 'ok' : 'warn'}`}>{chainIdLabel(walletConn.chainIdHex)}</span>
            {!walletConn.isMainnet ? (
              <button type="button" className="apyx-seg-btn" disabled={locked} onClick={() => void handleSwitchMainnet()}>切到主网</button>
            ) : null}
          </> : (
            <button type="button" className="button secondary" disabled={locked} onClick={() => void handleConnectWallet()}>
              {busy === 'connect' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wallet size={14} aria-hidden="true" />} 连接 {activeWallet.name}
            </button>
          )}
        </div>
      </div>

      <div className="apyx-deploy-row">
        <span className="apyx-deploy-label">专用热钱包（Operator，自动执行、不可提币）</span>
        {!customKeyMode ? (
          <div className="apyx-stack">
            <div className="apyx-btn-row">
              {derivedOperator ? (
                <span className="apyx-pill ok apyx-mono" title={derivedOperator}>已自动生成 · {shortHex(derivedOperator, 10, 8)}</span>
              ) : (
                <span className="apyx-pill warn">尚未生成热钱包</span>
              )}
              {derivedOperator ? (
                <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyTag('op-addr', derivedOperator)}>
                  <Copy size={12} aria-hidden="true" /> {copiedTag === 'op-addr' ? '已复制地址' : '复制地址'}
                </button>
              ) : null}
              {onRegenerateOperatorKey ? (
                <button type="button" className="apyx-seg-btn" disabled={keyEditLocked} onClick={handleRegenerateClick}>
                  <RefreshCw size={12} aria-hidden="true" /> 换一把
                </button>
              ) : null}
              {operatorPrivateKey ? (
                <button type="button" className="apyx-seg-btn" onClick={() => setShowKeyBackup(v => !v)}>
                  {showKeyBackup ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />} {showKeyBackup ? '隐藏私钥' : '备份私钥'}
                </button>
              ) : null}
              {onOperatorPrivateKeyChange ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={keyEditLocked}
                  onClick={() => { setShowKeyBackup(false); setCustomKeyMode(true); }}
                >
                  改用已有私钥
                </button>
              ) : null}
            </div>
            {showKeyBackup && operatorPrivateKey ? (
              <div className="apyx-stack">
                <pre className="apyx-code-block">{operatorPrivateKey}</pre>
                <div className="apyx-btn-row">
                  <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyTag('op-pk', operatorPrivateKey)}>
                    <Copy size={12} aria-hidden="true" /> {copiedTag === 'op-pk' ? '已复制私钥' : '复制私钥备份'}
                  </button>
                  <span className="apyx-ref-foot">仅存在当前标签页内存，不写本地存储；部署成功会自动保存到服务器（0o600）。</span>
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="apyx-stack">
            <div className="apyx-inline-form">
              <input
                id={`${idp}-custom-pk`}
                type="password"
                autoComplete="off"
                disabled={keyEditLocked}
                value={operatorPrivateKey}
                onChange={e => { setOperatorInput(''); onOperatorPrivateKeyChange?.(e.target.value); }}
                placeholder="输入 64 位十六进制 Operator 私钥（可带 0x）"
                aria-label="已有 Operator 私钥"
              />
              {onRegenerateOperatorKey ? (
                <button type="button" className="apyx-seg-btn" disabled={keyEditLocked} onClick={handleRegenerateClick}>
                  改回自动生成
                </button>
              ) : null}
            </div>
            <div className="apyx-btn-row">
              {derivedOperator ? (
                <span className="apyx-pill ok apyx-mono">派生地址 {shortHex(derivedOperator, 10, 8)}</span>
              ) : operatorPrivateKey.trim() ? (
                <span className="apyx-pill err">私钥格式无效（须为 64 位十六进制）</span>
              ) : (
                <span className="apyx-ref-foot">填入后自动推导地址，上链核验通过后自动绑定。</span>
              )}
            </div>
          </div>
        )}
        {hasExternalOperatorOverride ? (
          <span className="apyx-ref-foot apyx-num-warn">
            已在高级参数中指定外部 Operator 地址 {shortHex(cleanExternalOperator, 8, 6)}，与上方热私钥不一致；部署完成后不会自动绑定，需手动填入对应私钥。
          </span>
        ) : null}
      </div>
    </div>

    {/* 第 3 步：核对默认摘要并部署 */}
    <div className="apyx-subcard">
      <div className="apyx-subcard-head">
        <h3>3. 确认并部署{willAutoBind ? '（上链后自动绑定）' : ''}</h3>
      </div>

      {kind === 'loop' ? (
        <div className="apyx-field">
          <label htmlFor={`${idp}-market`}>Morpho 市场</label>
          <select
            id={`${idp}-market`}
            disabled={locked || pending !== null}
            value={market}
            onChange={e => {
              const nextMarket = e.target.value as FlashLoopMarketKey;
              setMarket(nextMarket);
              if (!loopGuardTouched) {
                const ref = morphoOracleMarketKey && nextMarket === morphoOracleMarketKey ? morphoOraclePrice : null;
                setLoopGuard(prev => (ref && ref > 0
                  ? recommendFlashLoopGuardDraft(ref, nextMarket, prev)
                  : defaultFlashLoopGuardDraftForMarket(nextMarket, prev)));
              }
            }}
          >
            {Object.values(FLASH_LOOP_MARKETS).map(m => <option key={m.key} value={m.key}>{m.label}（LLTV {m.lltvBps / 100}%）</option>)}
          </select>
        </div>
      ) : null}

      <div className="apyx-deploy-summary">
        {kind === 'cow' ? (
          <>默认护栏：USDC / apxUSD{enableApyUsd ? ` + apyUSD（买 ≤ ${cowGuard.secondaryMaxBuyPrice} / 卖 ≥ ${cowGuard.secondaryMinSellPrice}）` : ''} · {enableKyber ? '开启' : '关闭'} Kyber DSLO · apxUSD 买 ≤ {cowGuard.maxBuyPrice} / 卖 ≥ {cowGuard.minSellPrice} · EIP-712 域 <code>{domainName.trim() || 'Vault'}</code> v{domainVersion.trim() || '1'} · Owner {ownerInput ? shortHex(ownerInput, 8, 6) : '冷钱包'}。部署后护栏可在 Owner 操作台修改。</>
        ) : (
          <>默认护栏：买 ≤ {loopGuard.maxBuyPrice} / 卖 ≥ {loopGuard.minSellPrice}（紧急 ≥ {loopGuard.emergencyMinSellPrice}）· 路由 {LOOP_DEPLOY_ROUTERS.filter(r => routers.includes(r.id)).map(r => r.label).join(' + ') || '未选'} · LTV 硬顶 {loopGuard.maxLtvBps} bps · 总债务 ≤ {loopGuard.maxTotalDebt} {loanSymbol} · Owner {ownerInput ? shortHex(ownerInput, 8, 6) : '冷钱包'}。部署后护栏与路由可在 Owner 操作台修改。</>
        )}
      </div>

      <details className="apyx-details">
        <summary><ChevronDown size={14} aria-hidden="true" /><Sliders size={14} aria-hidden="true" />高级参数（自定义 Owner / 外部 Operator / 风控护栏 / 自定义 RPC，一般无需修改）</summary>
        <div className="apyx-details-body">
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button secondary"
              disabled={locked || pending !== null}
              onClick={() => {
                if (kind === 'cow') {
                  setCowGuard(prev => recommendCowVaultGuardDraft({
                    vaultVersion: 3,
                    anchorCr,
                    apyVaultRate,
                    hasSecondaryBase: enableApyUsd,
                    base: prev,
                  }));
                } else {
                  setLoopGuardTouched(false);
                  setLoopGuard(prev => recommendFlashLoopGuardDraft(loopRefPrice, market, prev));
                }
              }}
            >
              按当前净值推荐护栏
            </button>
          </div>
          <div className="apyx-form-grid">
            <div className="apyx-field apyx-field-span-2">
              <label htmlFor={`${idp}-owner`}>冷钱包 Owner（默认为当前连接的钱包，可改为 Safe）</label>
              <input id={`${idp}-owner`} type="text" disabled={locked || pending !== null} value={ownerInput} onChange={e => { setOwnerTouched(true); setOwnerInput(e.target.value); }} placeholder="0x…" />
            </div>
            <div className="apyx-field apyx-field-span-2">
              <label htmlFor={`${idp}-operator`}>指定外部 Operator 地址（留空即使用第 2 步热钱包）</label>
              <input id={`${idp}-operator`} type="text" disabled={keyEditLocked} value={operatorInput} onChange={e => setOperatorInput(e.target.value)} placeholder={derivedOperator ?? '0x…'} />
            </div>
            {onRpcUrlChange ? (
              <div className={`apyx-field${kind === 'cow' ? ' apyx-field-span-2' : ''}`}>
                <label htmlFor={`${idp}-rpc`}>自定义主网 HTTP RPC（可选，留空走公共节点）</label>
                <input id={`${idp}-rpc`} type="text" disabled={locked} value={rpcUrl} onChange={e => onRpcUrlChange(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
              </div>
            ) : null}
            {kind === 'loop' && onWsRpcUrlChange ? (
              <div className="apyx-field">
                <label htmlFor={`${idp}-ws`}>WebSocket RPC（可选，wss://）</label>
                <input id={`${idp}-ws`} type="text" disabled={locked} value={wsRpcUrl} onChange={e => onWsRpcUrlChange(e.target.value)} placeholder="wss://..." />
              </div>
            ) : null}
            {kind === 'cow' ? <>
              <div className="apyx-field">
                <label htmlFor={`${idp}-dn`}>EIP-712 domainName</label>
                <input id={`${idp}-dn`} type="text" disabled={locked || pending !== null} value={domainName} onChange={e => setDomainName(e.target.value)} />
              </div>
              <div className="apyx-field">
                <label htmlFor={`${idp}-dv`}>EIP-712 domainVersion</label>
                <input id={`${idp}-dv`} type="text" disabled={locked || pending !== null} value={domainVersion} onChange={e => setDomainVersion(e.target.value)} />
              </div>
              {cowField('maxBuyPrice', 'apxUSD 静态最高买价', `${idp}-mb`)}
              {cowField('minSellPrice', 'apxUSD 静态最低卖价', `${idp}-ms`)}
              {cowField('maxOrderDuration', '订单最长有效期（秒，60–600）', `${idp}-dur`)}
              <label className="apyx-check"><input type="checkbox" disabled={locked || pending !== null} checked={cowGuard.allowSellOrders} onChange={e => setCowGuard(prev => ({ ...prev, allowSellOrders: e.target.checked }))} /> 允许 apxUSD 卖单</label>
              <label className="apyx-check"><input type="checkbox" disabled={locked || pending !== null} checked={enableApyUsd} onChange={e => setEnableApyUsd(e.target.checked)} /> 启用 apyUSD 副标的</label>
              {enableApyUsd ? <>
                {cowField('secondaryMaxBuyPrice', 'apyUSD 静态最高买价', `${idp}-smb`)}
                {cowField('secondaryMinSellPrice', 'apyUSD 静态最低卖价', `${idp}-sms`)}
                <label className="apyx-check"><input type="checkbox" disabled={locked || pending !== null} checked={Boolean(cowGuard.allowSecondarySellOrders)} onChange={e => setCowGuard(prev => ({ ...prev, allowSecondarySellOrders: e.target.checked }))} /> 允许 apyUSD 卖单</label>
              </> : null}
              <label className="apyx-check"><input type="checkbox" disabled={locked || pending !== null} checked={enableKyber} onChange={e => setEnableKyber(e.target.checked)} /> 启用 Kyber DSLO 通道</label>
              {enableKyber ? cowField('maxProtocolFeeUnits', 'Kyber 最高协议费（units / 100k，100–500）', `${idp}-fee`) : null}
            </> : <>
              {LOOP_DEPLOY_ROUTERS.map(r => (
                <label key={r.id} className="apyx-check">
                  <input type="checkbox" disabled={locked || pending !== null} checked={routers.includes(r.id)} onChange={e => setRouters(prev => e.target.checked ? [...prev, r.id] : prev.filter(x => x !== r.id))} /> 初始路由 {r.label}
                </label>
              ))}
              {loopField('maxBuyPrice', `静态最高买价（${loanSymbol} / apyUSD）`, `${idp}-mb`)}
              {loopField('minSellPrice', `静态最低卖价（${loanSymbol} / apyUSD）`, `${idp}-ms`)}
              {loopField('emergencyMinSellPrice', '紧急降杠杆最低卖价', `${idp}-ems`)}
              {loopField('maxLtvBps', 'LTV 硬顶（bps）', `${idp}-ltv`)}
              {loopField('emergencyLtvBps', '紧急降杠杆 LTV（bps）', `${idp}-eltv`)}
              {loopField('maxTotalDebt', `总债务硬顶（${loanSymbol}）`, `${idp}-debt`)}
              {loopField('maxDebtIncreasePerTx', `单笔新增债务上限（${loanSymbol}）`, `${idp}-dinc`)}
              {loopField('maxEquityPerTx', `单笔自有本金硬顶（${loanSymbol}）`, `${idp}-eq`)}
              {loopField('maxEquityTopUpPerTx', `单笔平仓补债上限（${loanSymbol}）`, `${idp}-top`)}
              {loopField('maxBribeEth', '单笔条件贿赂硬顶（ETH）', `${idp}-bribe`)}
              <label className="apyx-check"><input type="checkbox" disabled={locked || pending !== null} checked={loopGuard.allowOperatorDeLoop} onChange={e => setLoopGuard(prev => ({ ...prev, allowOperatorDeLoop: e.target.checked }))} /> 允许热钱包平仓</label>
            </>}
          </div>
          <p className="apyx-ref-foot">协议、代币与市场地址都取平台内置的主网常量，不可修改。{kind === 'loop' ? '价格护栏请对照当前预言机价格核对后再部署。' : ''}</p>
        </div>
      </details>

      <div className="apyx-btn-row">
        <button type="button" className="button primary" disabled={!canDeploy} onClick={() => void handleDeploy()}>
          {busy === 'deploy' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Rocket size={14} aria-hidden="true" />}
          {willAutoBind ? ' 用冷钱包部署并自动绑定' : ' 用冷钱包部署'}
        </button>
        {deployBlocker ? <span className="apyx-ref-foot">{deployBlocker}</span> : null}
      </div>
    </div>
  </div>;
}
