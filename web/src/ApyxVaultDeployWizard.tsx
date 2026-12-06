// Apyx ERC-1271 代理金库（ApyxCowVault）极简一键部署向导（第 1/2/3 步）。
// 安全红线：合约构造函数不依赖 msg.sender，Operator 仅代付部署 Gas，资金与提币权限严格锁死在用户冷钱包 Owner 地址。
import {
  CheckCircle2,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  Rocket,
  Save,
  Sparkles,
  Trash2,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView, ApyxVaultSetupView } from '../../src/apyx/exec-engine.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { deploymentMatches, mayBindInspectedVault, readDeploymentIntent, sameAddress, saveDeploymentIntent, type VaultBinding, type VaultDeploymentIntent } from './apyx-vault-binding.ts';
import { acknowledgeTradeRequest, confirmedDomainTrade, parsePendingTradeRequests, pendingTradeRequests, readTradeRequest, submitDomainTrade, watchPendingTradeRequests } from './domain-trade-requests.ts';
import { newRequestId } from './request-ids.ts';
import {
  APYX_EXEC_BASE,
  DEFAULT_VAULT_GUARD_DRAFT,
  etherscanAddressUrl,
  etherscanTxUrl,
  formatRawToken,
  generateRandomEthPrivateKey,
  guardDraftFromSerialized,
  insecurePage,
  isNonZeroEthAddress,
  shortHex,
  validateVaultStageDraft,
  validateVaultGuardDraft,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS,
  vaultDeployBlocker,
  vaultDeployConfirmText,
  vaultSetupGuardSummary,
  type VaultGuardDraft,
} from './apyx-exec-form.ts';
import {
  canDiscardBrowserDeployment,
  connectBrowserWallet,
  discoverBrowserWallets,
  replacePendingDeployment,
  readArchivedDeployments,
  readReleasedBrowserDeployment,
  recordWalletDeploymentHash,
  sameBrowserDeployment,
  trackedDeploymentHash,
  formatBrowserWalletError,
  readPendingBrowserTx,
  sendBrowserTx,
  switchToEthereumMainnet,
  type DiscoveredBrowserWallet,
  type PendingBrowserTxRecord,
  type InspectedVaultSource,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

const DEPLOY_RECHECK_MS = 60_000;
const sessionOperatorId = () => parsePendingTradeRequests(pendingTradeRequests('apyx'))
  .find(item => item.operation === 'vault-deploy' && !item.retained)?.requestId ?? null;

export interface ApyxVaultDeployWizardProps {
  state: ApyxExecStateView;
  liveError: string | null;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
  onBound: (binding: VaultBinding) => void;
  onManualBinding: (record: PendingBrowserTxRecord, source: InspectedVaultSource) => void;
  onNotice?: (notice: { tone: 'info' | 'warning' | 'error'; text: string }) => void;
}

// HTTP 等没有 Web Locks 的浏览器用同源 IndexedDB 写事务保护发起部署前的本地预留。
export function databaseDeployLock(key: string, reserve: () => void) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tp-apyx-deploy-reservations', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('operators');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('operators', 'readwrite');
      const turn = tx.objectStore('operators').get(key);
      turn.onsuccess = () => { try { reserve(); } catch (error) { reject(error); tx.abort(); } };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error ?? new Error('无法预留部署')); };
    };
  });
}

export function ApyxVaultDeployWizard({ state, liveError, onRefresh, onExpired, onCopy, onBound, onNotice, onManualBinding }: ApyxVaultDeployWizardProps) {
  const dialog = useDialogGuard();
  const setup = state.wallet.vaultSetup ?? null;
  const setupRef = useRef<ApyxVaultSetupView | null>(setup);
  setupRef.current = setup;
  const liveErrorRef = useRef<string | null>(liveError);
  liveErrorRef.current = liveError;

  // 第 1 步极简表单状态
  const [ownerInput, setOwnerInput] = useState('');
  const [opPrivateKey, setOpPrivateKey] = useState('');
  const [generatedKeyFlag, setGeneratedKeyFlag] = useState(false);
  const [showGeneratedKey, setShowGeneratedKey] = useState(false);
  const [rpcUrl, setRpcUrl] = useState('');
  const [guard, setGuard] = useState<VaultGuardDraft>(() => ({ ...DEFAULT_VAULT_GUARD_DRAFT }));
  const [deployment, setDeployment] = useState(readDeploymentIntent);
  const [operatorInput, setOperatorInput] = useState('');
  const [existingAddress, setExistingAddress] = useState('');
  const [existingHash, setExistingHash] = useState('');
  const [freshConsent, setFreshConsent] = useState(false);
  const rememberDeployment = (intent: VaultDeploymentIntent) => {
    saveDeploymentIntent(intent);
    setDeployment(intent);
  };
  const stagedMatches = Boolean(setup && deploymentMatches(deployment, setup));

  // 第 2/3 步节点更换与浏览器钱包状态
  const [newRpcUrl, setNewRpcUrl] = useState('');
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState<string>('');
  const [pendingBrowserDeploy, setPendingBrowserDeploy] = useState<PendingBrowserTxRecord | null>(null);
  const canDiscardPending = canDiscardBrowserDeployment(pendingBrowserDeploy);
  const [sessionRequest, setSessionRequest] = useState(sessionOperatorId);
  const [archives, setArchives] = useState(readArchivedDeployments);
  const [oldSession, setOldSession] = useState(readReleasedBrowserDeployment);
  const [lookupHashes, setLookupHashes] = useState<Record<string, string>>({});
  const [examined, setExamined] = useState<{ original: string; source: InspectedVaultSource; reverted: boolean } | null>(null);
  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key?.startsWith('tp:apyx:released:') || e.key?.startsWith('tp:apyx:deploy:')) {
        const old = readReleasedBrowserDeployment();
        setArchives(readArchivedDeployments()); setOldSession(old);
        if (!setupRef.current) setPendingBrowserDeploy(old);
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useEffect(() => watchPendingTradeRequests('apyx', () => setSessionRequest(sessionOperatorId())), []);
  const detachedId = sessionRequest && (pendingBrowserDeploy?.requestId !== sessionRequest || !pendingBrowserDeploy.setupId) ? sessionRequest : null;
  const [browserDeployStatus, setBrowserDeployStatus] = useState<{ txHash: string | null; text: string } | null>(null);
  const [walletHashInput, setWalletHashInput] = useState('');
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

  // 部署在途时每秒微更新倒计时，便于 5 分钟后立刻亮起加价重发按钮
  useEffect(() => {
    if (!setup?.deploy) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [setup?.deploy?.hash, setup?.deploy?.at]);

  // 恢复属于当前 Operator 暂存态的浏览器钱包部署跟踪记录，并提供主动恢复/绑定入口
  useEffect(() => {
    if (!setup) {
      setPendingBrowserDeploy(readReleasedBrowserDeployment());
      setBrowserDeployStatus(null);
      return;
    }
    const sync = () => {
      const saved = readPendingBrowserTx({ kind: 'deploy', operatorAddress: setup.operatorAddress });
      setPendingBrowserDeploy(saved);
      setBrowserDeployStatus(saved ? {
        txHash: trackedDeploymentHash(saved),
        text: saved.conflict ?? (saved.operation === 'operator' ? '正在核对原 Operator 部署请求。' : saved.operation === 'reset' ? '正在核对原重置请求。'
          : !trackedDeploymentHash(saved) ? '钱包尚未返回交易哈希，可核对原 nonce 后重试或从钱包活动记录补录。'
          : saved.contractAddress ? '金库创建交易等待主网最终确认，页面将自动复查后接入。'
          : '已恢复部署交易，页面将核对原始创建交易及主网最终确认。'),
      } : null);
    };
    sync();
    const changed = (event: StorageEvent) => {
      if (event.key !== `tp:apyx:deploy:${setup.operatorAddress.toLowerCase()}:v1`) return;
      if (event.newValue === null && event.oldValue) {
        try {
          const old = JSON.parse(event.oldValue) as PendingBrowserTxRecord;
          if (old.operation && old.requestId) acknowledgeTradeRequest('apyx', old.requestId);
        } catch { /* 兼容旧会话记录。 */ }
      }
      sync();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [setup?.operatorAddress, setup?.deploy]);

  const activeBrowserWallet = wallets.find(w => w.id === selectedWalletId) ?? wallets[0] ?? null;

  const rememberPending = async (expected: PendingBrowserTxRecord | null, record: PendingBrowserTxRecord, text: string) => {
    const next = { ...record, revision: newRequestId() };
    if (!await replacePendingDeployment(record.operatorAddress!, expected, next, databaseDeployLock)) throw new Error('同一 Operator 的操作已在另一标签页更新，请核对当前记录');
    if (!record.setupId && record.txHash) setOldSession(next);
    if (!setupRef.current || sameAddress(setupRef.current.operatorAddress, next.operatorAddress)) {
      setPendingBrowserDeploy(next);
      setBrowserDeployStatus({ txHash: trackedDeploymentHash(next), text });
    }
    return next;
  };
  const finishPending = async (record: PendingBrowserTxRecord) => {
    if (!await replacePendingDeployment(record.operatorAddress!, record, null, databaseDeployLock)) return false;
    setPendingBrowserDeploy(null);
    setBrowserDeployStatus(null);
    return true;
  };
  const readCurrentStage = async (record: PendingBrowserTxRecord) => {
    const fresh = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state?vaultIntent=${encodeURIComponent(record.revision!)}`);
    const stage = fresh.wallet.vaultSetup;
    if (fresh.wallet.configured || !stage || (record.setupId && stage.setupId !== record.setupId) || !deployment || !deploymentMatches(deployment, stage)
      || stage.reuseConflict !== setupRef.current?.reuseConflict) throw new Error('金库暂存状态已变化，请刷新后重新核对');
    return stage;
  };
  const hasPending = (operator: string) => pendingBrowserDeploy !== null
    || readPendingBrowserTx({ kind: 'deploy', operatorAddress: operator }) !== null;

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

  const handleReadOwnerFromWallet = async () => {
    if (!activeBrowserWallet || busyRef.current) return;
    setBusySync('read-wallet');
    setNotice(null);
    try {
      const conn = await connectBrowserWallet(activeBrowserWallet.provider);
      setOwnerInput(conn.address);
      setNotice({ tone: 'info', text: `已从 ${activeBrowserWallet.name} 读取冷钱包地址 ${shortHex(conn.address, 8, 6)}（绝不会读取冷钱包私钥）` });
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
        text: '已在本地生成新的专用 Operator 代理热私钥（它仅用于签 CoW 单与付少量 Gas，无任何提币权）。如需留档可先复制，提交后页面将自动清空。',
      });
    } catch (error) {
      setNotice({ tone: 'error', text: error instanceof Error ? error.message : '生成私钥失败' });
    }
  };

  const handleStageSubmit = async () => {
    if (busyRef.current) return;
    const checked = validateVaultStageDraft({
      expectedOwner: ownerInput,
      operatorPrivateKey: opPrivateKey,
      rpcUrl,
      guard,
    });
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    setBusySync('stage');
    setNotice(null);
    try {
      const { operatorAddressFromKey } = await import('./apyx-vault-intent.ts');
      const intent = { owner: checked.payload.expectedOwner, operator: operatorAddressFromKey(checked.payload.operatorPrivateKey), guardConfig: checked.payload.guardConfig };
      if (sameAddress(intent.owner, intent.operator)) throw new Error('Owner 与 Operator 不能是同一地址');
      const next = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/vault/stage`, {
        body: checked.payload,
        timeoutMs: 25_000,
      });
      rememberDeployment(intent);
      setOpPrivateKey('');
      setGeneratedKeyFlag(false);
      setShowGeneratedKey(false);
      setOwnerInput('');
      setRpcUrl('');
      const msg = {
        tone: 'info' as const,
        text: next.wallet.configured
          ? '检测到该热钱包已为你的冷钱包部署过标准 ApyxCowVault，已自动沿用并完成接入（零部署 Gas）'
          : '配置已暂存（0o600）。核对暂存地址后可选择 Operator 或浏览器钱包支付部署 Gas。',
      };
      if (onNotice) onNotice(msg); else setNotice(msg);
      await onRefresh();
    } catch (error) {
      handleApiError(error, '保存一键部署配置失败');
    } finally {
      setBusySync(null);
    }
  };

  const confirmStagedIntent = async () => {
    const staged = setupRef.current;
    if (!staged || !sameAddress(ownerInput, staged.expectedOwner) || !sameAddress(operatorInput, staged.operatorAddress)) {
      setNotice({ tone: 'error', text: '请从自己的记录输入暂存时选用的冷钱包 Owner 与 Operator 地址' });
      return;
    }
    const guard = validateVaultGuardDraft(guardDraftFromSerialized(staged.guardConfig));
    if (!guard.ok) { setNotice({ tone: 'error', text: guard.error }); return; }
    const intent = { owner: ownerInput.trim(), operator: operatorInput.trim(), guardConfig: guard.guardConfig };
    const { guardIntentSummary } = await import('./apyx-vault-intent.ts');
    const ok = await dialog.confirm(`Owner ${intent.owner}\nOperator ${intent.operator}\n${guardIntentSummary(intent.guardConfig)}\n请逐项核对原部署参数。`, {
      title: '核对原部署参数', confirmLabel: '与我的部署记录一致', cancelLabel: '取消',
    });
    if (!ok || !dialog.isAlive()) return;
    if (!setupRef.current || !deploymentMatches(intent, setupRef.current)) {
      setNotice({ tone: 'warning', text: '暂存部署参数已变化，请重新核对' });
      return;
    }
    rememberDeployment(intent);
    setNotice(null);
  };

  const adoptExisting = async () => {
    const staged = setupRef.current;
    if (busyRef.current || !staged?.reuseConflict || !deployment || !deploymentMatches(deployment, staged)) return;
    const address = existingAddress.trim();
    const hash = existingHash.trim();
    if (!isNonZeroEthAddress(address) || !/^0x[0-9a-f]{64}$/i.test(hash)) {
      setNotice({ tone: 'error', text: '请填写已有金库的主网地址与创建交易哈希' });
      return;
    }
    if (hasPending(staged.operatorAddress)) return;
    setBusySync('adopt');
    try {
      const { deploymentDigest } = await import('./apyx-vault-intent.ts');
      await rememberPending(null, {
        kind: 'deploy', txHash: hash, label: '核验已有金库', startedAt: Date.now(), from: null,
        historical: true, setupId: staged.setupId, contractAddress: address, operatorAddress: deployment.operator, deploymentDigest: deploymentDigest(deployment),
      }, '正在核验已有金库的创建交易');
    } catch (error) { handleApiError(error, '核对已有金库失败'); } finally { setBusySync(null); }
  };

  const handleOperatorDeploy = async (retry?: PendingBrowserTxRecord) => {
    const snap = setupRef.current;
    if (!snap || !deployment || (!retry && hasPending(snap.operatorAddress)) || busyRef.current || !deploymentMatches(deployment, snap) || (snap.reuseConflict && !freshConsent)) return;
    if (!retry && sessionOperatorId()) return;
    if (retry && (retry.operation !== 'operator' || !retry.requestId || !retry.setupId || retry.setupId !== snap.setupId)) return;
    const blocker = vaultDeployBlocker(snap, Date.now(), liveErrorRef.current);
    if (blocker) {
      setNotice({ tone: 'warning', text: blocker });
      return;
    }
    const snapGuardJson = JSON.stringify(snap.guardConfig);
    const { guardIntentSummary } = await import('./apyx-vault-intent.ts');
    const ok = await dialog.confirm(`${vaultDeployConfirmText(snap, guardIntentSummary(deployment.guardConfig))}${snap.reuseConflict ? '\n已选择另外创建新金库，原有金库须单独管理。' : ''}`, {
      title: snap.deploy ? '同 Nonce 加价重发部署' : '一键部署 ApyxCowVault 金库',
      confirmLabel: snap.deploy ? '确认加价重发' : '确认一键部署',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const latest = setupRef.current;
    if (
      !latest
      || latest.setupId !== snap.setupId
      || (!retry && hasPending(snap.operatorAddress))
      || !sameAddress(latest.operatorAddress, snap.operatorAddress)
      || !sameAddress(latest.expectedOwner, snap.expectedOwner)
      || latest.reuseConflict !== snap.reuseConflict
      || latest.rpcHost !== snap.rpcHost
      || JSON.stringify(latest.guardConfig) !== snapGuardJson
      || (latest.deploy?.hash ?? null) !== (snap.deploy?.hash ?? null)
      || vaultDeployBlocker(latest, Date.now(), liveErrorRef.current) !== null
    ) {
      setNotice({ tone: 'warning', text: '确认期间部署状态、护栏、节点或余额已变化，已中止发送，请重新核对' });
      return;
    }

    setBusySync('deploy');
    setNotice(null);
    let claim: PendingBrowserTxRecord | null = null;
    try {
      const { deploymentDigest } = await import('./apyx-vault-intent.ts');
      const digest = deploymentDigest(deployment);
      const prevHash = latest.deploy?.hash ?? null;
      if (retry && (retry.deploymentDigest !== digest || (retry.previousHash ?? null) !== prevHash)) throw new Error('原 Operator 请求的部署参数或交易已变化，请先核对原编号');
      claim = await rememberPending(retry ?? null, retry ?? { kind: 'deploy', operation: 'operator', label: 'Operator 部署', from: deployment.operator,
        operatorAddress: deployment.operator, startedAt: Date.now(), txHash: null, setupId: snap.setupId, deploymentDigest: digest, previousHash: prevHash ?? undefined,
        retryAt: Date.now() + DEPLOY_RECHECK_MS }, '正在核对暂存配置与 Operator 部署请求。');
      const fresh = await readCurrentStage(claim);
      if ((fresh.deploy?.hash ?? null) !== prevHash || fresh.rpcHost !== latest.rpcHost || vaultDeployBlocker(fresh, Date.now(), liveErrorRef.current)) throw new Error('Operator 部署状态已变化，请重新核对');
      const send = (requestId: string) => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/vault/deploy`), {
        body: { requestId, setupId: claim!.setupId, expectedDeploymentHash: claim!.previousHash ?? null,
          deploymentDigest: digest, confirmOperator: deployment.operator, ...(latest.reuseConflict && freshConsent ? { freshDeployment: true } : {}) },
        timeoutMs: 45_000,
      });
      if (retry?.requestId) {
        const result = await readTradeRequest('apyx', 'vault-deploy', retry.requestId);
        if (result.state === 'unavailable') throw new Error('原请求编号暂不可核对');
        if (result.state === 'unknown') {
          const reply = await send(retry.requestId);
          if (!reply.wallet.configured && (!reply.wallet.vaultSetup?.deploy || reply.wallet.vaultSetup.deploy.hash === prevHash)) throw new Error('未收到可核对的广播结果');
        }
        await finishPending(claim);
        await onRefresh();
        return;
      }
      if (sessionOperatorId()) throw new Error('当前浏览器仍有原请求编号，请先核对该本地编号');
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'vault-deploy',
        async requestId => {
          claim = await rememberPending(claim, { ...claim!, requestId }, '已记录 Operator 请求编号，正在核对广播结果。');
          return send(requestId);
        },
        {
          accepts: reply =>
            reply.wallet.configured
            || Boolean(
              sameAddress(reply.wallet.vaultSetup?.operatorAddress, latest.operatorAddress)
              && reply.wallet.vaultSetup?.deploy
              && reply.wallet.vaultSetup.deploy.hash !== prevHash,
            ),
        },
      );
      if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      } else {
        setNotice({ tone: 'info', text: 'ApyxCowVault 主网部署交易已发出，上链核验字节码通过后本页将自动进入金库就绪态' });
      }
      await finishPending(claim);
      await onRefresh();
    } catch (error) {
      if (claim && !claim.requestId) await finishPending(claim);
      handleApiError(error, '发起一键部署交易失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleBrowserWalletDeploy = async (retry?: PendingBrowserTxRecord) => {
    const snap = setupRef.current;
    if (!snap || snap.deploy || (!retry && hasPending(snap.operatorAddress)) || !activeBrowserWallet || busyRef.current || liveErrorRef.current
      || !deployment || !deploymentMatches(deployment, snap) || (!retry && snap.reuseConflict && !freshConsent)) return;
    if (retry && (retry.operation || retry.releasedLegacy || retry.finalizedRevert || (retry.setupId && retry.setupId !== snap.setupId) || !retry.expectedNonce || !retry.contractAddress)) return;
    setBusySync('browser-deploy');
    setNotice(null);
    let reservation: PendingBrowserTxRecord | null = null;
    let requested = false;
    try {
      let conn = await connectBrowserWallet(activeBrowserWallet.provider);
      if (!conn.isMainnet) {
        await switchToEthereumMainnet(activeBrowserWallet.provider);
        conn = await connectBrowserWallet(activeBrowserWallet.provider);
      }
      if (sameAddress(conn.address, deployment.operator)) {
        throw new Error('当前连接的浏览器钱包地址与服务器 Operator 热钱包相同，请切换至你的冷钱包或独立钱包');
      }
      const { encodeVaultIntent, verifyVaultIntent, deploymentDigest, browserDeploymentNonce } = await import('./apyx-vault-intent.ts');
      const body = { action: 'deploy' as const, owner: deployment.owner, operator: deployment.operator, guardConfig: deployment.guardConfig };
      const local = encodeVaultIntent(body);
      const ctrl = new AbortController();
      pollAbortRef.current = ctrl;
      const [remote, target] = await Promise.all([
        api<unknown>(`${APYX_EXEC_BASE}/vault/owner-calldata`, { body, timeoutMs: 15_000, signal: ctrl.signal }),
        browserDeploymentNonce(activeBrowserWallet.provider, conn.address, ctrl.signal),
      ]);
      if (ctrl.signal.aborted || !dialog.isAlive()) return;
      const tx = verifyVaultIntent(local, remote);
      const marker: PendingBrowserTxRecord = { ...retry, kind: 'deploy', txHash: retry?.txHash ?? null, label: '部署 ApyxCowVault 金库', from: conn.address,
        startedAt: retry?.startedAt ?? Date.now(), operatorAddress: deployment.operator, setupId: retry ? retry.setupId : snap.setupId,
        deploymentDigest: deploymentDigest(deployment), walletRequestId: newRequestId(), retryAt: retry && trackedDeploymentHash(retry) ? Date.now() + DEPLOY_RECHECK_MS : undefined, ...target };
      if (retry && !sameBrowserDeployment(retry, marker)) throw new Error('发件人、待用 nonce、预计金库地址或构造参数已变化，保留原部署记录');

      const snapGuardJson = JSON.stringify(snap.guardConfig);
      const ok = await dialog.confirm(
        [
          retry ? `重新请求同一笔部署。仅使用原出资地址 ${conn.address} 与原 nonce。` : `确认使用浏览器钱包（${activeBrowserWallet.name} · ${conn.address}）直接在以太坊主网部署 ApyxCowVault？`,
          tx.description,
          `部署 nonce ${target.expectedNonce}，预计金库 ${target.contractAddress}`,
          '附带 ETH：0',
          ...(snap.reuseConflict ? ['已经选择另外创建新金库，原有金库须单独管理。'] : []),
          '部署 Gas 将由当前浏览器钱包支付，上链后页面将自动核验并绑定金库。',
        ].join('\n'),
        { title: retry ? '确认重试原钱包部署' : '用浏览器钱包部署金库', confirmLabel: retry ? '确认重试原 nonce' : '唤起钱包签名部署', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) {
        setBusySync(null);
        return;
      }
      const latest = setupRef.current;
      if (
        !latest
        || latest.setupId !== snap.setupId
        || !sameAddress(latest.operatorAddress, snap.operatorAddress)
        || !sameAddress(latest.expectedOwner, snap.expectedOwner)
        || (!retry && hasPending(snap.operatorAddress)) || latest.deploy || liveErrorRef.current || latest.reuseConflict !== snap.reuseConflict
        || JSON.stringify(latest.guardConfig) !== snapGuardJson
      ) {
        setNotice({ tone: 'warning', text: '确认期间部署向导配置或护栏参数已变更，已中止签名，请重新核对' });
        setBusySync(null);
        return;
      }

      reservation = await rememberPending(retry ?? null, marker, '已保存部署意图，等待钱包返回交易哈希。');
      if (reservation.setupId) {
        const fresh = await readCurrentStage(reservation);
        if (fresh.deploy || fresh.rpcHost !== snap.rpcHost) throw new Error('暂存配置或 Operator 部署已变化');
      }
      if (!dialog.isAlive() || !setupRef.current || !deploymentMatches(deployment, setupRef.current)) throw new Error('部署页面或参数已变更');
      const sent = await sendBrowserTx(activeBrowserWallet.provider, {
        expectedFrom: conn.address, rejectFrom: deployment.operator, to: tx.to, data: tx.data, expectedNonce: target.expectedNonce,
        onWalletRequest: () => {
          const current = readPendingBrowserTx({ kind: 'deploy', operatorAddress: deployment.operator });
          if (!dialog.isAlive() || current?.walletRequestId !== marker.walletRequestId || current?.finalizedRevert || !sameBrowserDeployment(current, marker)) throw new Error('部署页面或原请求已更新');
          requested = true;
        },
      });
      const current = await recordWalletDeploymentHash(marker, sent.txHash, newRequestId(), databaseDeployLock, retry ? marker.walletRequestId : undefined);
      if (current) {
        setPendingBrowserDeploy(current);
        setBrowserDeployStatus({ txHash: trackedDeploymentHash(current), text: current.conflict ?? (current.candidateHash
          ? '已记下钱包最初返回的哈希，继续核验已补录的候选。' : '部署交易已广播，页面将跟踪主网回执与最终确认。') });
      }
    } catch (error) {
      if (reservation) {
        const code = (error as { code?: unknown } | null)?.code;
        if (!retry && (!requested || code === 4001)) {
          await finishPending(reservation);
        } else {
          const current = readPendingBrowserTx({ kind: 'deploy', operatorAddress: deployment.operator });
          if (current && sameBrowserDeployment(current, reservation)) {
            setBrowserDeployStatus({ txHash: trackedDeploymentHash(current), text: trackedDeploymentHash(current)
              ? '保留已记录的原交易和候选，页面将继续核验。' : '钱包的受理结果未知，请从钱包活动记录补录交易哈希。' });
          }
        }
      }
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '浏览器钱包部署失败') });
    } finally {
      setBusySync(null);
    }
  };

  const attachWalletHash = async () => {
    const rec = pendingBrowserDeploy;
    if (!rec || rec.operation || rec.historical || !rec.expectedNonce || !rec.contractAddress || busyRef.current) return;
    const hash = walletHashInput.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(hash)) {
      setNotice({ tone: 'error', text: '请输入钱包活动记录中的完整交易哈希' });
      return;
    }
    try {
      await rememberPending(rec, { ...rec, walletRequestId: undefined, candidateHash: hash === rec.txHash ? undefined : hash, retryAt: undefined, conflict: undefined, finalizedRevert: undefined }, '正在核对钱包记录中的创建交易。');
      setWalletHashInput('');
    } catch (error) { handleApiError(error, '补录哈希失败'); }
  };

  // 交易哈希、构造意图与下次复查时刻先保存。刷新页面不会重新广播，也不提前消耗 RPC 配额。
  const recoverDeployment = async () => {
    const snap = setupRef.current, rec = pendingBrowserDeploy;
    if (!snap || !rec || !deployment || (!rec.operation && !deploymentMatches(deployment, snap)) || busyRef.current) return;
    const hash = trackedDeploymentHash(rec);
    if (!rec.operation && (!hash || !rec.setupId || rec.setupId !== snap.setupId || (!rec.contractAddress && !activeBrowserWallet))) return;
    setBusySync('recover-browser-deploy');
    const ctrl = new AbortController();
    pollAbortRef.current?.abort();
    pollAbortRef.current = ctrl;
    let claim: PendingBrowserTxRecord | null = null;
    try {
      const { browserDeploymentTarget, deploymentDigest } = await import('./apyx-vault-intent.ts');
      if (ctrl.signal.aborted) return;
      if (rec.operation && rec.setupId && rec.setupId !== snap.setupId) {
        const fresh = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state?vaultIntent=${newRequestId()}`, { signal: ctrl.signal });
        if (fresh.wallet.vaultSetup?.setupId !== rec.setupId && await finishPending(rec) && rec.requestId) acknowledgeTradeRequest('apyx', rec.requestId);
        return;
      }
      const digest = deploymentDigest(deployment);
      if (rec.deploymentDigest && rec.deploymentDigest !== digest) {
        const conflict = '当前确认的构造参数与已保存的本机记录不一致';
        await rememberPending(rec, { ...rec, conflict }, conflict);
        return;
      }
      claim = await rememberPending(rec, { ...rec, conflict: undefined, retryAt: Date.now() + DEPLOY_RECHECK_MS,
        deploymentDigest: digest }, '正在核验原部署记录…');
      if (rec.operation) {
        if (rec.operation === 'operator' && rec.requestId) {
          const result = await readTradeRequest('apyx', 'vault-deploy', rec.requestId, ctrl.signal);
          if (result.state !== 'accepted' && result.state !== 'rejected') {
            const latest = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state?vaultIntent=${claim.revision}`, { signal: ctrl.signal });
            const stage = latest.wallet.vaultSetup;
            if (!rec.setupId || (stage?.setupId === rec.setupId && (stage.deploy?.hash ?? null) === (rec.previousHash ?? null))) {
              setBrowserDeployStatus({ txHash: null, text: '尚未读到原请求的派发结果，页面将在一分钟后复查，也可明确终止原暂存。' });
              return;
            }
          }
        } else if (rec.operation === 'reset') {
          const latest = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state?vaultIntent=${claim.revision}`, { signal: ctrl.signal });
          if (latest.wallet.vaultSetup?.setupId === rec.setupId && (latest.wallet.vaultSetup?.deploy?.hash ?? null) === (rec.previousHash ?? null)) {
            setBrowserDeployStatus({ txHash: null, text: '原暂存配置仍可见，可继续确认原重置。' });
            return;
          }
        }
        if (await finishPending(claim)) {
          if (rec.requestId) acknowledgeTradeRequest('apyx', rec.requestId);
          await onRefresh();
        }
        return;
      }
      if (!claim.contractAddress) {
        const target = await browserDeploymentTarget(activeBrowserWallet!.provider, hash!, claim.from, digest, ctrl.signal);
        if (ctrl.signal.aborted) return;
        if (!target) {
          setBrowserDeployStatus({ txHash: hash, text: '钱包节点尚未返回与原发送人和部署意图一致的创建交易，页面将在一分钟后复查。' });
          return;
        }
        claim = await rememberPending(claim, { ...claim, contractAddress: target }, '已从原交易推导金库地址，正在核验主网最终确认。');
      }
      const address = claim.contractAddress!;
      await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/vault/stage/adopt`, {
        body: { setupId: claim.setupId, vaultAddress: address, confirmOperator: deployment.operator, creationTxHash: hash,
          ...(claim.historical ? { historical: true } : { creationSender: claim.from }) },
        timeoutMs: 25_000, signal: ctrl.signal,
      });
      if (ctrl.signal.aborted || !await finishPending(claim)) return;
      onBound({ vaultAddress: address, owner: deployment.owner, operator: deployment.operator });
      const msg = { tone: 'info' as const, text: `金库 ${address} 已通过最终确认并接入。` };
      if (onNotice) onNotice(msg); else setNotice(msg);
      void onRefresh().catch(error => handleApiError(error, '刷新金库状态失败'));
    } catch (error) {
      if (ctrl.signal.aborted || !claim) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      const pending = error instanceof ApiError && error.code === 'vault_creation_pending';
      const conflict = !rec.operation && error instanceof ApiError && error.status >= 400 && error.status < 500
        && !pending && error.status !== 408 && error.status !== 429;
      const reverted = conflict && error.code === 'vault_creation_reverted';
      const text = conflict ? formatBrowserWalletError(error, '金库创建记录冲突')
        : pending ? '创建交易等待以太坊主网最终确认，页面将在一分钟后自动复查。'
        : '暂未读到完整主网证据，页面将在一分钟后自动复查。';
      if (conflict) {
        const current = rec.candidateHash && !reverted
          ? { ...claim, candidateHash: undefined }
          : { ...claim, conflict: text, finalizedRevert: reverted ? true as const : undefined };
        try { await rememberPending(claim, current, text); } catch { /* 另一标签页的更新优先。 */ }
      } else if (readPendingBrowserTx({ kind: 'deploy', operatorAddress: deployment.operator })?.revision === claim.revision) {
        setBrowserDeployStatus({ txHash: hash, text });
      }
    } finally { if (!ctrl.signal.aborted) setBusySync(null); }
  };

  useEffect(() => {
    const rec = pendingBrowserDeploy;
    if (!rec || rec.conflict || busy || (!rec.operation && (!rec.setupId || rec.setupId !== setup?.setupId || !stagedMatches || !trackedDeploymentHash(rec) || (!rec.contractAddress && !activeBrowserWallet)))) return;
    const timer = window.setTimeout(() => void recoverDeployment(), Math.max(0, Math.min(DEPLOY_RECHECK_MS, (rec.retryAt ?? 0) - Date.now())));
    return () => window.clearTimeout(timer);
  }, [pendingBrowserDeploy, stagedMatches, busy, activeBrowserWallet]);

  const verifyDeploymentAbsent = async () => {
    const rec = pendingBrowserDeploy;
    if (!rec?.expectedNonce || !rec.from || !rec.contractAddress || !deployment || busyRef.current) return;
    setBusySync('verify-absence');
    try {
      const { deploymentDigest } = await import('./apyx-vault-intent.ts');
      const digest = deploymentDigest(deployment);
      if (rec.deploymentDigest !== digest) throw new Error('原部署参数与当前本机记录不一致');
      const answer = await api<{ absent: boolean }>(`${APYX_EXEC_BASE}/vault/stage/absent`, { body: {
        confirmOperator: deployment.operator, deploymentDigest: digest, sender: rec.from, nonce: rec.expectedNonce, vaultAddress: rec.contractAddress,
      }, timeoutMs: 25_000 });
      if (answer?.absent !== true) { setNotice({ tone: 'info', text: '尚未获证该 nonce 已最终消耗且预计地址无代码，继续保留原记录。' }); return; }
      if (await finishPending(rec)) setNotice({ tone: 'info', text: '同一主网最终区块已证明原 nonce 被消耗且预计金库无代码，已解除该部署记录。' });
    } catch (error) { handleApiError(error, '核验原 nonce 失败'); }
    finally { setBusySync(null); }
  };

  const handleUpdateStageRpc = async () => {
    if (!setupRef.current || busyRef.current) return;
    const setupId = setupRef.current.setupId;
    setBusySync('rpc');
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/vault/stage/rpc`, { body: { setupId, rpcUrl: newRpcUrl.trim() || null }, timeoutMs: 25_000 });
      setNewRpcUrl('');
      setNotice({ tone: 'info', text: '主网 RPC 节点已更新' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '更新 RPC 失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleResetStage = async () => {
    const snap = setupRef.current;
    if (!snap || !deployment || !deploymentMatches(deployment, snap) || busyRef.current) return;
    const expected = readPendingBrowserTx({ kind: 'deploy', operatorAddress: snap.operatorAddress });
    const originalOperator = expected?.operation === 'operator' && !!expected.requestId && !!expected.setupId;
    if (expected && expected.operation !== 'reset' && !originalOperator && !canDiscardBrowserDeployment(expected)) return;
    const setupId = expected?.operation ? expected.setupId : snap.setupId;
    const expectedHash = expected?.operation ? expected.previousHash ?? null : snap.deploy?.hash ?? null;
    if (!setupId || setupId !== snap.setupId || expectedHash !== (snap.deploy?.hash ?? null)) {
      setNotice({ tone: 'warning', text: '原暂存代次或已登记交易已变化，请先核对原请求。' }); return;
    }
    const ok = await dialog.confirm(
      originalOperator ? `终止原暂存代次 ${setupId} 并删除暂存的 Operator 密钥？仅当原交易哈希仍为 ${expectedHash ?? '未登记'} 时生效；若已经广播，将保留暂存并继续核验。` : snap.deploy
        ? `当前部署交易 ${shortHex(snap.deploy.hash, 10, 6)} 仍在链上等待确认。确认取消向导并删除暂存的 Operator 私钥？\n（若稍后上链，可凭创建交易哈希核验并接入已有合约）`
        : `确认取消一键部署向导并删除暂存的 Operator 热私钥（${snap.operatorAddress}）？`,
      { title: '取消部署向导', confirmLabel: '确认取消', cancelLabel: '继续部署', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const latest = setupRef.current;
    if (!latest || latest.setupId !== setupId || !sameAddress(latest.operatorAddress, snap.operatorAddress) || (latest.deploy?.hash ?? null) !== expectedHash) return;
    setBusySync('reset');
    setNotice(null);
    let claim: PendingBrowserTxRecord | null = null;
    let sent = false;
    try {
      const { deploymentDigest } = await import('./apyx-vault-intent.ts');
      claim = await rememberPending(expected, { kind: 'deploy', txHash: null, operation: 'reset', from: deployment.operator,
        operatorAddress: deployment.operator, setupId, previousHash: expectedHash ?? undefined, requestId: expected?.requestId,
        deploymentDigest: deploymentDigest(deployment), startedAt: expected?.startedAt ?? Date.now(),
        label: '重置金库暂存', retryAt: Date.now() + DEPLOY_RECHECK_MS }, '正在核对原重置请求。');
      const fresh = await readCurrentStage(claim);
      if ((fresh.deploy?.hash ?? null) !== (snap.deploy?.hash ?? null)) throw new Error('部署状态已变化，请重新核对');
      sent = true;
      await api(`${APYX_EXEC_BASE}/vault/stage/reset`, { body: { confirm: latest.operatorAddress, setupId, expectedDeploymentHash: expectedHash }, timeoutMs: 15_000 });
      await finishPending(claim);
      if (claim.requestId) acknowledgeTradeRequest('apyx', claim.requestId);
      const resetMsg = { tone: 'info' as const, text: '已取消部署向导并清除暂存热私钥' };
      if (onNotice) onNotice(resetMsg); else setNotice(resetMsg);
      await onRefresh();
    } catch (error) {
      if (!sent && claim && expected?.operation === 'operator') {
        try { await rememberPending(claim, expected, '原 Operator 请求仍待核对。'); } catch { /* 其他标签页已经更新。 */ }
      } else if (!sent && claim && expected?.operation !== 'reset') await finishPending(claim);
      handleApiError(error, '取消部署向导失败');
    } finally {
      setBusySync(null);
    }
  };

  const updateGuard = (patch: Partial<VaultGuardDraft>) => setGuard(prev => ({ ...prev, ...patch }));

  const inspectOriginal = async (rec: PendingBrowserTxRecord, selectedHash: string) => {
    if (busyRef.current || !activeBrowserWallet || !rec.txHash || !rec.from || rec.setupId) return;
    const hash = selectedHash.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(hash)) { setNotice({ tone: 'error', text: '请填写完整主网交易哈希' }); return; }
    setExamined(null);
    setBusySync('inspect-original');
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    try {
      const { inspectUnscopedDeployment } = await import('./apyx-vault-intent.ts');
      const evidence = await inspectUnscopedDeployment(activeBrowserWallet.provider, hash, rec.from, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (!sameAddress(evidence.operator, rec.operatorAddress) || (hash === rec.txHash && rec.contractAddress && !sameAddress(rec.contractAddress, evidence.contractAddress))) {
        throw new Error('原创建交易推导的金库地址或 Operator 与原钱包记录不符');
      }
      if (hash !== rec.txHash && !evidence.legacy) throw new Error('单独核验其他哈希仅用于已最终确认的旧金库');
      const source = { hash, contractAddress: evidence.contractAddress, owner: evidence.owner, operator: evidence.operator, legacy: evidence.legacy };
      if (!evidence.reverted && !rec.archived && hash === rec.txHash) {
        await rememberPending(rec, { ...rec, expectedNonce: evidence.expectedNonce, contractAddress: evidence.contractAddress,
          deploymentDigest: evidence.deploymentDigest, releasedLegacy: evidence.legacy ? true : undefined, creationOwner: evidence.owner },
        evidence.legacy ? '已核实原主网交易、最终区块与旧版运行代码，可进入受限接入。' : '已核实原创建交易的发送者、nonce、地址与完整构造摘要。');
      }
      setExamined({ original: rec.txHash, source, reverted: evidence.reverted });
    } catch (error) { if (!ctrl.signal.aborted) handleApiError(error, '核验原部署失败'); }
    finally { if (!ctrl.signal.aborted) setBusySync(null); }
  };
  const oldBrowser = pendingBrowserDeploy && !pendingBrowserDeploy.operation && !pendingBrowserDeploy.setupId && pendingBrowserDeploy.txHash
    ? pendingBrowserDeploy : oldSession;
  const archiveOriginal = async (old: PendingBrowserTxRecord) => {
    if (busyRef.current || old.archived || !await dialog.confirm(`把原交易 ${old.txHash} 移到本机只读历史？之后仍可凭该哈希核验，当前部署向导可继续。`,
      { title: '归档旧浏览器记录', confirmLabel: '保留原哈希并归档', cancelLabel: '返回' }) || !dialog.isAlive()) return;
    if (await replacePendingDeployment(old.operatorAddress!, old, null, databaseDeployLock, true)) {
      setOldSession(null);
      if (!setupRef.current || sameAddress(setupRef.current.operatorAddress, old.operatorAddress)) { setPendingBrowserDeploy(null); setBrowserDeployStatus(null); }
      setArchives(readArchivedDeployments());
    }
  };
  const unscopedNotice = [...(oldBrowser ? [oldBrowser] : []), ...archives.filter(r => r.txHash !== oldBrowser?.txHash)].map(old => {
    const hash = old.txHash!;
    const selected = examined?.original === hash ? examined : null;
    const source = selected ? (selected.reverted ? null : selected.source) : old.creationOwner && old.contractAddress
      ? { hash, contractAddress: old.contractAddress, owner: old.creationOwner, operator: old.operatorAddress!, legacy: !!old.releasedLegacy } : null;
    return <Callout key={hash} tone="info">
      <div>{old.archived ? '本机只读历史' : '旧浏览器记录'}的原交易 {hash}。</div>
      <button type="button" className="apyx-seg-btn" disabled={busy !== null || !activeBrowserWallet} onClick={() => void inspectOriginal(old, hash)}>通过钱包节点核对原部署</button>
      {!old.archived ? <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void archiveOriginal(old)}>归档原哈希</button> : null}
      <label>从此钱包单独核验另一个旧金库交易哈希<input value={lookupHashes[hash] ?? ''} onChange={e => setLookupHashes(prev => ({ ...prev, [hash]: e.target.value }))} placeholder="0x…" /></label>
      <button type="button" className="apyx-seg-btn" disabled={busy !== null || !activeBrowserWallet} onClick={() => void inspectOriginal(old, lookupHashes[hash] ?? '')}>核对单独选择的旧交易</button>
      {selected?.reverted ? <div>交易 {selected.source.hash} 已在主网最终区块回滚。</div> : null}
      {source ? <><div>已核实交易 {source.hash}，金库 {source.contractAddress}，创建时 Owner {source.owner}。</div>
        {!mayBindInspectedVault(setup) ? <div>请先从当前部署向导正常取消暂存，再接入此金库。旧交易可归档并继续核对。</div> : null}
        <button type="button" className="apyx-seg-btn" disabled={busy !== null || !mayBindInspectedVault(setup)} onClick={() => onManualBinding(old, source)}>{source.legacy ? '进入旧金库受限接入' : '手工接入此金库'}</button></> : null}
    </Callout>;
  });

  const handleDetachedRequest = async (id: string, forget: boolean) => {
    if (busyRef.current || sessionOperatorId() !== id) return;
    if (forget && !await dialog.confirm(`仅移除此标签页保存的旧 Operator 请求编号 ${id}？可以保留编号以便稍后核对。`,
      { title: '移除本地旧编号', confirmLabel: '仅移除本地编号', cancelLabel: '保留' })) return;
    if (!dialog.isAlive() || sessionOperatorId() !== id) return;
    setBusySync('lookup-old-operator');
    try {
      if (forget) { acknowledgeTradeRequest('apyx', id); return; }
      const result = await readTradeRequest('apyx', 'vault-deploy', id);
      if (result.state === 'accepted' || result.state === 'rejected') {
        acknowledgeTradeRequest('apyx', id);
        setNotice({ tone: 'info', text: result.state === 'accepted' ? confirmedDomainTrade(id) : `旧编号 ${id} 已被拒绝。` });
      } else setNotice({ tone: 'info', text: '当前登录尚不能核实这个旧编号。可保留或仅从本标签页移除。' });
    } catch (error) { handleApiError(error, '查询旧编号失败'); }
    finally { setBusySync(null); }
  };
  const detachedNotice = detachedId ? <Callout tone="info">
    <div>本标签页的旧 Operator 编号 {detachedId} 缺少原暂存代次。</div>
    <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void handleDetachedRequest(detachedId, false)}>查询旧编号</button>
    <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => void handleDetachedRequest(detachedId, true)}>移除本地旧编号</button>
  </Callout> : null;

  // ---- 第 2 / 3 步：已暂存，等待注资 Gas 与一键部署 / 上链核验 ----
  if (setup) {
    const blocker = vaultDeployBlocker(setup, nowTick, liveError);
    const isDeploying = setup.stage === 'deploying' && setup.deploy !== null;
    const canRetry = Boolean(setup.deploy && nowTick - setup.deploy.at >= VAULT_DEPLOY_REDEPLOY_AFTER_MS);
    const estFeeText = setup.estDeployFeeWei
      ? `约 ${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH${setup.gasEstimated ? '' : '（参考估值）'}`
      : '估算中…';

    return <section className="apyx-card" aria-label="ApyxCowVault 一键部署向导">
      {detachedNotice}
      {unscopedNotice}
      <div className="apyx-card-head">
        <h3><Rocket size={15} aria-hidden="true" /> {isDeploying ? '第 3 步：等待金库部署上链并自动核验' : '第 2 步：转入少量 Gas 并一键部署金库'}</h3>
        <span className={`apyx-pill ${isDeploying ? 'warn' : 'info'}`}>
          {isDeploying ? '主网确认中' : '等待一键部署'}
        </span>
      </div>

      <ol className="apyx-stepper" aria-label="部署进度">
        <li className="done"><CheckCircle2 size={14} aria-hidden="true" /> 1. 地址与热钱包已保存</li>
        <li className={isDeploying ? 'done' : 'active'}>{isDeploying ? <CheckCircle2 size={14} aria-hidden="true" /> : null} 2. 一键部署金库合约</li>
        <li className={isDeploying ? 'active' : ''}>3. 上链核验并转入 USDC / 授权</li>
      </ol>

      {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
      {setup.deployError ? <Callout tone="warning">{setup.deployError}</Callout> : null}
      {setup.rpcError ? <Callout tone="warning">主网节点读取失败：{setup.rpcError}（可在下方更换自定义 RPC 节点）</Callout> : null}
      {!stagedMatches ? <div className="apyx-subcard">
        <h3>核对暂存的部署参数</h3>
        <p className="apyx-ref-foot">从自己的部署记录输入两个地址，然后核对完整的链上护栏。</p>
        <div className="apyx-form-grid">
          <div className="apyx-field"><label htmlFor="apyx-staged-owner">原冷钱包 Owner</label><input id="apyx-staged-owner" value={ownerInput} onChange={e => setOwnerInput(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="apyx-staged-operator">原 Operator 地址</label><input id="apyx-staged-operator" value={operatorInput} onChange={e => setOperatorInput(e.target.value)} placeholder="0x…" /></div>
        </div>
        <button type="button" className="button secondary" onClick={() => void confirmStagedIntent()}>核对地址与护栏</button>
      </div> : null}
      {setup.reuseConflict && !isDeploying ? <div className="apyx-subcard">
        <h3>核对已有金库的创建记录</h3>
        <div className="apyx-form-grid">
          <div className="apyx-field"><label htmlFor="apyx-existing-vault">原金库主网地址</label><input id="apyx-existing-vault" value={existingAddress} onChange={e => setExistingAddress(e.target.value)} placeholder="0x…" /></div>
          <div className="apyx-field"><label htmlFor="apyx-existing-tx">原金库创建交易哈希</label><input id="apyx-existing-tx" value={existingHash} onChange={e => setExistingHash(e.target.value)} placeholder="0x…" /></div>
        </div>
        <button type="button" className="button secondary" disabled={busy !== null || !stagedMatches || !!pendingBrowserDeploy} onClick={() => void adoptExisting()}>核验创建交易并接入</button>
        <label className="apyx-check"><input type="checkbox" checked={freshConsent} onChange={e => setFreshConsent(e.target.checked)} />另外创建新金库，我将单独管理原有金库</label>
      </div> : null}
      {browserDeployStatus ? (
        <Callout tone="info">
          <div>
            {browserDeployStatus.text}{' '}
            {browserDeployStatus.txHash ? <a href={etherscanTxUrl(browserDeployStatus.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
              查看交易 {shortHex(browserDeployStatus.txHash, 10, 6)} <ExternalLink size={12} aria-hidden="true" />
            </a> : null}
          </div>
          {pendingBrowserDeploy?.operation === 'operator' && pendingBrowserDeploy.requestId && pendingBrowserDeploy.setupId === setup.setupId ? <div className="apyx-field">
            <span>原请求 {pendingBrowserDeploy.requestId}</span>
            <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleOperatorDeploy(pendingBrowserDeploy)}>核对并继续原 Operator 请求</button>
            <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleResetStage()}>终止原暂存</button>
          </div> : null}
          {pendingBrowserDeploy?.expectedNonce && !pendingBrowserDeploy.operation && !pendingBrowserDeploy.releasedLegacy ? <div className="apyx-field">
            <span>原出资地址 {pendingBrowserDeploy.from} · nonce {pendingBrowserDeploy.expectedNonce} · 预计金库 {pendingBrowserDeploy.contractAddress}</span>
            {pendingBrowserDeploy.txHash && pendingBrowserDeploy.candidateHash ? <span>钱包最初返回的哈希 {pendingBrowserDeploy.txHash}</span> : null}
            <label htmlFor="apyx-wallet-deploy-hash">钱包活动记录中的部署交易哈希</label>
            <input id="apyx-wallet-deploy-hash" value={walletHashInput} onChange={e => setWalletHashInput(e.target.value)} placeholder="原交易或加速后的交易哈希 0x…" />
            <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void attachWalletHash()}>补录哈希并核验</button>
            {!pendingBrowserDeploy.finalizedRevert && activeBrowserWallet ? <button type="button" className="button secondary" disabled={busy !== null || !stagedMatches}
              onClick={() => void handleBrowserWalletDeploy(pendingBrowserDeploy)}>按原 nonce 重试钱包请求</button> : null}
            {pendingBrowserDeploy.setupId === setup.setupId ? <button type="button" className="button secondary" disabled={busy !== null || !stagedMatches} onClick={() => void verifyDeploymentAbsent()}>核验原 nonce 是否已取消</button> : null}
          </div> : null}
          {pendingBrowserDeploy?.conflict ? (
            <div className="apyx-btn-row">
              <button type="button" className="apyx-seg-btn" disabled={busy !== null || !stagedMatches} onClick={() => void recoverDeployment()}>重新核验冲突</button>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null || !canDiscardPending}
                onClick={() => { if (canDiscardBrowserDeployment(pendingBrowserDeploy)) void finishPending(pendingBrowserDeploy).catch(e => handleApiError(e, '清除原记录失败')); }}
              >
                已核对，清除冲突记录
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
            {stagedMatches && deployment ? <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyClick('op', deployment.operator)}>
              <Copy size={12} aria-hidden="true" /> {copiedKey === 'op' ? '已复制' : '复制'}
            </button> : null}
            <a href={etherscanAddressUrl(setup.operatorAddress)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看 Operator">
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          </dd>
        </div>
        <div>
          <dt>Operator ETH 余额 / 预估部署费</dt>
          <dd className="num">
            {setup.ethWei !== null ? `${formatRawToken(setup.ethWei, 18, 5)} ETH` : '读取中…'}
            <small className="apyx-cell-sub">预估部署上限：{estFeeText}{setup.nonce !== null ? ` · Nonce #${setup.nonce}` : ''}</small>
          </dd>
        </div>
        <div>
          <dt>冷钱包 Owner（资产与授权独占）</dt>
          <dd className="apyx-mono apyx-inline-dd">
            <span>{setup.expectedOwner}</span>
            <a href={etherscanAddressUrl(setup.expectedOwner)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看 Owner">
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          </dd>
        </div>
        <div>
          <dt>链上风控护栏 & 主网节点</dt>
          <dd>
            {vaultSetupGuardSummary(setup.guardConfig)}
            <small className="apyx-cell-sub">节点：{setup.rpcHost}（{setup.customRpc ? '自定义' : '公共默认'}）</small>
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
            </dd>
          </div>
        </> : null}
      </dl>

      {!isDeploying && stagedMatches ? (
        <p className="apyx-ref-foot">
          <strong>两种部署方式任选其一：</strong>① 向左侧 Operator 地址转入少量以太坊主网 ETH（覆盖预估费并建议多留 0.005 ETH 备用撤单 Gas），点「一键部署 ApyxCowVault」由服务器自动广播并核验；② 或点右侧「用浏览器钱包直接部署」，无需给 Operator 转部署 Gas。两种方式部署出的合约 Owner 均严格为你的冷钱包，部署者零特权。
        </p>
      ) : isDeploying ? (
        <p className="apyx-ref-foot">
          部署交易已在以太坊主网广播，后台每 5 秒自动核验合约字节码与所有权，确认后页面将自动切换至金库就绪态。
          {canRetry ? '（已超过 5 分钟仍未确认，可点击下方按钮在原 Nonce 上加价 25% 重发，合约地址不变）' : ''}
        </p>
      ) : null}

      <div className="apyx-btn-row">
        {(!isDeploying || canRetry) ? (
          <button
            type="button"
            className="button primary"
            disabled={!!pendingBrowserDeploy || !!detachedId || busy !== null || blocker !== null || !stagedMatches || (setup.reuseConflict && !freshConsent)}
            title={blocker ?? undefined}
            onClick={() => void handleOperatorDeploy()}
          >
            {busy === 'deploy' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Rocket size={14} aria-hidden="true" />}
            {isDeploying ? '同 Nonce 加价 25% 重发' : '一键部署 ApyxCowVault'}
          </button>
        ) : (
          <button type="button" className="button primary" disabled>
            <LoaderCircle size={14} className="spin" aria-hidden="true" /> 等待主网上链确认中…
          </button>
        )}

        {!isDeploying && activeBrowserWallet ? <>
          {wallets.length > 1 ? (
            <select
              className="apyx-wallet-select"
              aria-label="选择用于部署的浏览器钱包"
              value={selectedWalletId}
              disabled={busy !== null}
              onChange={e => setSelectedWalletId(e.target.value)}
            >
              {wallets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          ) : null}
          <button
            type="button"
            className="button secondary"
            disabled={!!pendingBrowserDeploy || busy !== null || !stagedMatches || !!liveError || (setup.reuseConflict && !freshConsent)}
            onClick={() => void handleBrowserWalletDeploy()}
          >
            {busy === 'browser-deploy' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wallet size={14} aria-hidden="true" />}
            用 {activeBrowserWallet.name} 直接部署
          </button>
        </> : null}

        <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void onRefresh()}>
          刷新余额与状态
        </button>

        <button type="button" className="button danger" disabled={busy !== null || (!!pendingBrowserDeploy && pendingBrowserDeploy.operation !== 'reset' && !canDiscardPending)} onClick={() => void handleResetStage()}>
          <Trash2 size={14} aria-hidden="true" /> 取消并重新填写
        </button>
      </div>

      {!isDeploying && blocker ? <p className="apyx-ref-foot apyx-num-warn">当前暂不可部署：{blocker}</p> : null}

      <details className="apyx-details">
        <summary>
          <ChevronDown size={14} aria-hidden="true" />
          <span>更换以太坊主网 RPC 节点（当前：{setup.rpcHost}）</span>
        </summary>
        <div className="apyx-details-body">
          <div className="apyx-inline-form">
            <input
              type="text"
              value={newRpcUrl}
              onChange={e => setNewRpcUrl(e.target.value)}
              placeholder="新的 https:// 主网节点地址；留空提交恢复公共默认节点"
              aria-label="新主网 RPC 地址"
            />
            <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleUpdateStageRpc()}>
              <Save size={14} aria-hidden="true" /> 更新节点
            </button>
          </div>
        </div>
      </details>
    </section>;
  }

  // ---- 第 1 步：未配置时的极简 2 项一键部署表单 ----
  return <div className="apyx-stack">
    {detachedNotice}
    {unscopedNotice}
    <ol className="apyx-stepper" aria-label="一键部署步骤">
      <li className="active">1. 填冷钱包地址与代理热私钥</li>
      <li>2. 一键部署 ApyxCowVault 合约</li>
      <li>3. 转入 USDC 并授权 CoW 开跑</li>
    </ol>

    <Callout tone="info">
      <strong>冷热彻底分权 · 极简部署：</strong>只需填写你的<strong>冷钱包地址</strong>（硬件钱包或 Safe 多签，绝不要冷钱包私钥）和一个<strong>专用代理热钱包</strong>（无提币权限，仅签单与应急撤单）。链上护栏已预设安全默认值，下一步即可一键部署到以太坊主网。
    </Callout>

    {typeof window !== 'undefined' && insecurePage(window.location) ? (
      <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
    ) : null}
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}

    <div className="apyx-field">
      <div className="apyx-label-row">
        <label htmlFor="apyx-stage-owner">1. 冷钱包 Owner 地址（资金与提币权限唯一归属，只填地址）</label>
        {activeBrowserWallet ? (
          <div className="apyx-preset-row">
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
            <button
              type="button"
              className="apyx-seg-btn"
              disabled={busy !== null}
              onClick={() => void handleReadOwnerFromWallet()}
            >
              <Wallet size={12} aria-hidden="true" /> 从 {activeBrowserWallet.name} 读取地址
            </button>
          </div>
        ) : null}
      </div>
      <input
        id="apyx-stage-owner"
        type="text"
        value={ownerInput}
        onChange={e => setOwnerInput(e.target.value)}
        placeholder="0x…（你的硬件钱包 / MetaMask / Safe 多签地址）"
      />
    </div>

    <div className="apyx-field">
      <div className="apyx-label-row">
        <label htmlFor="apyx-stage-op-pk">2. Operator 代理热私钥（服务器仅存此私钥，无任何提币或授权权限）</label>
        <div className="apyx-preset-row">
          <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={handleGenerateKey}>
            <Sparkles size={12} aria-hidden="true" /> 一键生成新热私钥
          </button>
          {generatedKeyFlag && opPrivateKey ? <>
            <button type="button" className="apyx-seg-btn" onClick={() => setShowGeneratedKey(v => !v)}>
              {showGeneratedKey ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
              {showGeneratedKey ? '隐藏' : '显示'}
            </button>
            <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyClick('gen-pk', opPrivateKey)}>
              <Copy size={12} aria-hidden="true" /> {copiedKey === 'gen-pk' ? '已复制备份' : '复制备份'}
            </button>
          </> : null}
        </div>
      </div>
      <input
        id="apyx-stage-op-pk"
        type={generatedKeyFlag && showGeneratedKey ? 'text' : 'password'}
        autoComplete="off"
        spellCheck={false}
        value={opPrivateKey}
        onChange={e => {
          setOpPrivateKey(e.target.value);
          setGeneratedKeyFlag(false);
          setShowGeneratedKey(false);
        }}
        placeholder="粘贴 64 位十六进制热私钥，或点右上角「一键生成新热私钥」"
      />
    </div>

    <details className="apyx-details">
      <summary>
        <ChevronDown size={14} aria-hidden="true" />
        <span>
          高级配置（可选：自定义 RPC / 调整链上风控护栏 · 买价 ≤ ${guard.ownerMaxBuyPrice.trim() || '—'}、折价 ≥ {guard.minBuyDiscountBps.trim() && Number.isFinite(Number(guard.minBuyDiscountBps)) ? `${(Number(guard.minBuyDiscountBps) / 100).toFixed(2).replace(/\.?0+$/, '')}%` : '—'}、{guard.allowSellOrders ? '允许卖单' : '禁卖单'}）
        </span>
      </summary>
      <div className="apyx-details-body">
        <div className="apyx-field">
          <label htmlFor="apyx-stage-rpc">自定义以太坊主网 RPC（留空走公共默认节点；实盘建议填自己的 https 节点）</label>
          <input
            id="apyx-stage-rpc"
            type="text"
            value={rpcUrl}
            onChange={e => setRpcUrl(e.target.value)}
            placeholder="https://eth-mainnet.g.alchemy.com/v2/..."
          />
        </div>
        <div className="apyx-subcard">
          <div className="apyx-subcard-head">
            <h3>链上护栏参数（部署写入合约，后续 Owner 随时可调）</h3>
            <button type="button" className="button secondary" onClick={() => setGuard({ ...DEFAULT_VAULT_GUARD_DRAFT })}>
              恢复推荐默认值
            </button>
          </div>
          <div className="apyx-form-grid">
            <div className="apyx-field"><label htmlFor="apyx-sg-maxbuy">Owner 最高买价（USD）</label><input id="apyx-sg-maxbuy" type="text" value={guard.ownerMaxBuyPrice} onChange={e => updateGuard({ ownerMaxBuyPrice: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-sg-mindisc">相对 CR 最小折价（bps，800=8%）</label><input id="apyx-sg-mindisc" type="text" value={guard.minBuyDiscountBps} onChange={e => updateGuard({ minBuyDiscountBps: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-sg-maxdur">订单最长有效期（60–600s）</label><input id="apyx-sg-maxdur" type="text" value={guard.maxOrderDuration} onChange={e => updateGuard({ maxOrderDuration: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-sg-mincr">预言机 CR 下限</label><input id="apyx-sg-mincr" type="text" value={guard.minOracleCr} onChange={e => updateGuard({ minOracleCr: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-sg-maxcr">预言机 CR 上限</label><input id="apyx-sg-maxcr" type="text" value={guard.maxOracleCr} onChange={e => updateGuard({ maxOracleCr: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-sg-stale">预言机陈旧上限（秒）</label><input id="apyx-sg-stale" type="text" value={guard.maxOracleStaleSec} onChange={e => updateGuard({ maxOracleStaleSec: e.target.value })} /></div>
            <div className="apyx-field">
              <label>卖单开关（apxUSD → USDC）</label>
              <label className="apyx-check">
                <input type="checkbox" checked={guard.allowSellOrders} onChange={e => updateGuard({ allowSellOrders: e.target.checked })} />
                <span>允许金库签发退出卖单</span>
              </label>
            </div>
            <div className="apyx-field"><label htmlFor="apyx-sg-minsell">Owner 最低卖价（USD）</label><input id="apyx-sg-minsell" type="text" value={guard.ownerMinSellPrice} onChange={e => updateGuard({ ownerMinSellPrice: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-sg-sellratio">卖单最低 CR 比例（bps）</label><input id="apyx-sg-sellratio" type="text" value={guard.minSellCrRatioBps} onChange={e => updateGuard({ minSellCrRatioBps: e.target.value })} /></div>
          </div>
        </div>
      </div>
    </details>

    <div className="apyx-btn-row">
      <button type="button" className="button primary" disabled={busy !== null} onClick={() => void handleStageSubmit()}>
        {busy === 'stage' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <KeyRound size={14} aria-hidden="true" />}
        下一步：准备部署金库
      </button>
    </div>
  </div>;
}
