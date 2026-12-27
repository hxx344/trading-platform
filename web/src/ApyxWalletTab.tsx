// Apyx「热钱包与授权」页签（#/apyx/wallet，docs/apyx.md 第 6 & 8 节）。
// 未配置时绑定通用金库（支持粘贴或导入 profile.json）；已绑定时展示本机身份核对、检查清单、金库状态与冷钱包 Owner 操作台。
// 传统 EOA 热钱包不再提供接入入口，已有的 EOA 配置只保留撤销授权与移除。
import { ChevronDown, ExternalLink, KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { APYX_DECIMALS, COW_CONTRACTS, validEthRpcUrl } from '../../src/apyx/contracts.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { ApyxVaultOwnerPanel } from './ApyxVaultOwnerPanel.tsx';
import { copyTextSafe, downloadJsonFile } from './apyx-browser-utils.ts';
import {
  bindingMatchesWallet,
  clearVaultBinding,
  normalizeOfflineExecState,
  readVaultBinding,
  sameAddress,
  saveVaultBinding,
  subscribeVaultBinding,
  vaultBackendConflictReason,
  type VaultBinding,
} from './apyx-vault-binding.ts';
import { readFlashLoopBinding } from './apyx-flash-loop-binding.ts';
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
import { ProfileJsonFileButton, runApyxDomainTrade, type ApyxNotice } from './apyx-vault-shared.tsx';
import { fmtDateTime } from './apyx-form.ts';
import { ApyxOperatorRotation, cowRotation } from './ApyxOperatorRotation.tsx';
import {
  APYX_EXEC_BASE,
  etherscanAddressUrl,
  format1e8,
  formatRawToken,
  insecurePage,
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isValidVaultDomainNameInput,
  isValidVaultDomainVersionInput,
  isZeroEthAddress,
  parseVaultProfileJson,
  shortHex,
  TX_STATUS_LABELS,
  TX_STATUS_TONES,
  validateWalletSetupDraft,
  VAULT_TX_KIND_LABELS,
} from './apyx-exec-form.ts';
import { LazyBoundary } from './LazyBoundary.tsx';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';

const ApyxVaultDeployPanel = lazy(() => import('./ApyxVaultDeployPanel.tsx'));
const ApyxVaultDeployGuide = lazy(() => import('./ApyxVaultDeployPanel.tsx').then(m => ({ default: m.ApyxVaultDeployGuide })));

export interface ApyxWalletTabProps {
  state: ApyxExecStateView;
  apyVaultRate?: number | null;
  liveError?: string | null;
  otherModuleOperators?: readonly (string | null | undefined)[];
  deploySession?: DeploySessionMemory;
  onDeploySessionChange?: Dispatch<SetStateAction<DeploySessionMemory>>;
  onRefresh: () => Promise<void>;
  onCommit?: (next: ApyxExecStateView) => void;
  onExpired: () => void;
}

export function ApyxWalletTab({
  state,
  apyVaultRate = null,
  liveError = null,
  otherModuleOperators = [],
  deploySession,
  onDeploySessionChange,
  onRefresh,
  onCommit,
  onExpired,
}: ApyxWalletTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;

  const [setupMode, setSetupMode] = useState<'deploy' | 'bind'>('deploy');
  const [profileJsonInput, setProfileJsonInput] = useState('');
  const [vaultAddressInput, setVaultAddressInput] = useState(() => deploySession?.lastDeployed?.result.vaultAddress ?? '');
  const [expectedCodeHashInput, setExpectedCodeHashInput] = useState(() => deploySession?.lastDeployed?.result.expectedCodeHash ?? '');
  const [domainNameInput, setDomainNameInput] = useState(() => deploySession?.lastDeployed?.result.domainName ?? '');
  const [domainVersionInput, setDomainVersionInput] = useState(() => deploySession?.lastDeployed?.result.domainVersion ?? '1');
  const [operatorPrivateKey, setOperatorPrivateKey] = useState('');
  const [deployOperatorKey, setDeployOperatorKey] = useState<string>(() => {
    if (deploySession?.operatorPrivateKey) return deploySession.operatorPrivateKey;
    if (state.wallet.configured) return '';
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
  const [deployRpcUrl, setDeployRpcUrl] = useState(() => deploySession?.rpcUrl ?? '');
  const deployRpcUrlRef = useRef(deployRpcUrl);
  deployRpcUrlRef.current = deployRpcUrl;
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
  const [deployedProfile, setDeployedProfile] = useState<DeployedProfileFile | null>(null);
  const [expectedOwnerInput, setExpectedOwnerInput] = useState(() => deploySession?.lastDeployed?.result.owner ?? '');
  useEffect(() => {
    if (state.wallet.configured) return;
    onDeploySessionChange?.({
      operatorPrivateKey: deployOperatorKey,
      operatorAddress: operatorAddressFromPrivateKey(deployOperatorKey),
      customKeyMode: deployCustomKeyMode,
      rpcUrl: deployRpcUrl,
      wsRpcUrl: '',
      lastDeployed: lastDeployedRef.current,
      autoBind,
    });
  }, [state.wallet.configured, deployOperatorKey, deployCustomKeyMode, deployRpcUrl, autoBind, onDeploySessionChange]);
  const [pinOperator, setPinOperator] = useState('');
  const [binding, setBinding] = useState(readVaultBinding);
  useEffect(() => subscribeVaultBinding(setBinding), []);
  const rememberBinding = (pin: VaultBinding) => {
    saveVaultBinding(pin);
    setBinding(pin);
  };
  const [rpcUrl, setRpcUrl] = useState('');
  const [newRpcUrl, setNewRpcUrl] = useState('');

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const setBusySync = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  };
  // P2-4 / P1-18：后端返回 HTTP 200 未配置、mode==='eoa' 或与本机 6 元组任一冲突时，允许按本机身份切入纯本机应急恢复模式
  const [forceOfflineConsole, setForceOfflineConsole] = useState(false);
  const [notice, setNotice] = useState<ApyxNotice | null>(null);
  useEffect(() => {
    if (!binding) setForceOfflineConsole(false);
  }, [binding]);
  const knownOperators = useMemo(() => [state.wallet.operatorAddress], [state.wallet.operatorAddress]);
  const prevConfiguredRef = useRef(state.wallet.configured);
  useEffect(() => {
    const wasConfigured = prevConfiguredRef.current;
    prevConfiguredRef.current = state.wallet.configured;
    if (!wasConfigured && state.wallet.configured) {
      lastDeployedRef.current = null;
      setDeployOperatorKey('');
      setDeployCustomKeyMode(false);
      setDeployRpcUrl('');
      setAutoBind({ status: 'idle', message: null });
      return;
    }
    if (wasConfigured && !state.wallet.configured) {
      setDeployedProfile(null);
      autoBoundVaultRef.current = null;
      lastDeployedRef.current = null;
      setAutoBind({ status: 'idle', message: null });
      setDeployCustomKeyMode(false);
      if (!deployOperatorKeyRef.current) {
        try {
          setDeployOperatorKey(generateUniqueOperatorKey([
            stateRef.current.wallet.operatorAddress,
            readVaultBinding()?.operator,
            readFlashLoopBinding()?.operator,
            ...otherModuleOperators,
          ]).privateKey);
        } catch {
          // 保持空值，待用户点击「换一把」重试
        }
      }
    }
  }, [state.wallet.configured, otherModuleOperators]);

  const handleError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const applyProfileJson = (rawText: string, forPin = false) => {
    const parsed = parseVaultProfileJson(rawText);
    if (!parsed.ok) {
      setNotice({ tone: 'error', text: parsed.error });
      return;
    }
    setVaultAddressInput(parsed.profile.vaultAddress);
    setExpectedCodeHashInput(parsed.profile.expectedCodeHash);
    setDomainNameInput(parsed.profile.domainName);
    setDomainVersionInput(parsed.profile.domainVersion);
    setExpectedOwnerInput(parsed.profile.owner ?? '');
    if (forPin) {
      setPinOperator(parsed.profile.operator && !isZeroEthAddress(parsed.profile.operator) ? parsed.profile.operator : '');
    }
    setProfileJsonInput('');
    setNotice({
      tone: 'info',
      text: forPin
        ? '已从 profile.json 填入，请核对后点击「核对并保存本机身份」'
        : '已从 profile.json 填入表单，请核对后填入 Operator 私钥并绑定',
    });
  };

  const handleRegenerateDeployKey = (extraExclude: readonly (string | null | undefined)[] = []) => {
    try {
      const generated = generateUniqueOperatorKey([
        stateRef.current.wallet.operatorAddress,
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
        message: '金库已部署上链并核验指纹，合约信息已自动填入；当前内存没有对应的 Operator 私钥（可能刷新过页面或使用了外部地址），请前往「绑定已有金库」补填原私钥，或先下载 profile.json 留存。',
        canRetry: false,
        profileFile,
      });
      return;
    }
    const checked = validateWalletSetupDraft({
      vaultAddress: result.vaultAddress,
      expectedCodeHash: result.expectedCodeHash,
      domainName: result.domainName ?? '',
      domainVersion: result.domainVersion ?? '1',
      operatorPrivateKey: key,
      expectedOwner: result.owner,
      rpcUrl: deployRpcUrlRef.current,
    });
    if (!checked.ok) {
      setAutoBind({ status: 'failed', message: `金库已上链，自动绑定参数校验未通过：${checked.error}`, canRetry: true, profileFile });
      return;
    }
    setBusySync(true);
    setNotice(null);
    setAutoBind({ status: 'binding', message: '金库已上链并核验指纹，正在自动绑定到服务器…', profileFile });
    const ac = new AbortController();
    bindAbortRef.current?.abort();
    bindAbortRef.current = ac;
    try {
      const payload = checked.payload;
      const pin: VaultBinding = {
        vaultAddress: payload.vaultAddress,
        owner: payload.expectedOwner,
        operator: (await import('./apyx-vault-intent.ts')).operatorAddressFromKey(payload.operatorPrivateKey),
        expectedCodeHash: payload.expectedCodeHash,
        domainName: payload.domainName,
        domainVersion: payload.domainVersion,
      };
      const next = await runWithTransientBindRetry(
        () => api<ApyxExecStateView>(`${APYX_EXEC_BASE}/wallet/setup`, { body: payload, timeoutMs: 25_000 }),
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
        saveVaultBinding(pin);
        if (next && typeof next === 'object' && 'wallet' in next && next.wallet) {
          onCommit?.(next);
        }
        onDeploySessionChange?.({ ...EMPTY_DEPLOY_SESSION });
        return;
      }
      autoBoundVaultRef.current = result.vaultAddress;
      rememberBinding(pin);
      if (next && typeof next === 'object' && 'wallet' in next && next.wallet) {
        onCommit?.(next);
      }
      setDeployedProfile(profileFile);
      setForceOfflineConsole(false);
      setDeployOperatorKey('');
      setDeployCustomKeyMode(false);
      setDeployRpcUrl('');
      setOperatorPrivateKey('');
      setExpectedOwnerInput('');
      setVaultAddressInput('');
      setExpectedCodeHashInput('');
      setDomainNameInput('');
      setDomainVersionInput('1');
      setPinOperator('');
      setProfileJsonInput('');
      setRpcUrl('');
      lastDeployedRef.current = null;
      setAutoBind({ status: 'idle', message: null });
      onDeploySessionChange?.({ ...EMPTY_DEPLOY_SESSION });
      setNotice({
        tone: 'info',
        text: `金库已部署并自动绑定（${shortHex(result.vaultAddress, 10, 8)}），本机身份已锁定。请在下方 Owner 操作台授权或入金，并给 Operator 热钱包 ${shortHex(result.operator, 8, 6)} 转入少量 ETH 作 Gas。`,
      });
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
          operatorAddress: operatorAddressFromPrivateKey(key),
          rpcUrl: deployRpcUrlRef.current,
          lastDeployed: { result, profileFile },
          autoBind: failedState,
        }));
        if (dialog.isAlive()) setAutoBind(failedState);
        onExpired();
        return;
      }
      if (!dialog.isAlive()) {
        onDeploySessionChange?.(prev => (
          prev.autoBind.status === 'binding' && sameAddress(prev.lastDeployed?.result.vaultAddress, result.vaultAddress)
            ? {
                ...prev,
                operatorPrivateKey: key,
                operatorAddress: operatorAddressFromPrivateKey(key),
                rpcUrl: deployRpcUrlRef.current,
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
      const errText = error instanceof Error ? error.message : '绑定金库失败';
      setAutoBind({
        status: 'failed',
        message: `金库已上链（${shortHex(result.vaultAddress, 10, 8)}），自动绑定失败：${errText}。请点击重试，或切到绑定表单填写自定义主网 RPC 后绑定。`,
        canRetry: true,
        profileFile,
      });
    } finally {
      if (bindAbortRef.current === ac) bindAbortRef.current = null;
      setBusySync(false);
    }
  };

  const applyDeployedVault = (result: DeployedVaultResult, profileFile: DeployedProfileFile) => {
    setVaultAddressInput(result.vaultAddress);
    setExpectedCodeHashInput(result.expectedCodeHash);
    setDomainNameInput(result.domainName ?? '');
    setDomainVersionInput(result.domainVersion ?? '1');
    setExpectedOwnerInput(result.owner);
    lastDeployedRef.current = { result, profileFile };
    void runAutoBind(result, profileFile);
  };

  const switchFromDeployToManualBind = () => {
    const last = lastDeployedRef.current;
    const key = deployOperatorKeyRef.current;
    if (last && operatorAddressFromPrivateKey(key) === last.result.operator.toLowerCase()) {
      setOperatorPrivateKey(key);
    }
    if (deployRpcUrlRef.current.trim() && !rpcUrl.trim()) {
      setRpcUrl(deployRpcUrlRef.current.trim());
    }
    setSetupMode('bind');
  };

  const handleSetupWallet = async () => {
    if (busyRef.current) return;
    const checked = validateWalletSetupDraft({
      vaultAddress: vaultAddressInput,
      expectedCodeHash: expectedCodeHashInput,
      domainName: domainNameInput,
      domainVersion: domainVersionInput,
      operatorPrivateKey,
      expectedOwner: expectedOwnerInput,
      rpcUrl,
    });
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      const payload = checked.payload;
      const pin: VaultBinding = {
        vaultAddress: payload.vaultAddress,
        owner: payload.expectedOwner,
        operator: (await import('./apyx-vault-intent.ts')).operatorAddressFromKey(payload.operatorPrivateKey),
        expectedCodeHash: payload.expectedCodeHash,
        domainName: payload.domainName,
        domainVersion: payload.domainVersion,
      };
      const next = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/wallet/setup`, {
        body: payload,
        timeoutMs: 25_000,
      });
      rememberBinding(pin);
      if (next && typeof next === 'object' && 'wallet' in next && next.wallet) {
        onCommit?.(next);
      }
      if (sameAddress(lastDeployedRef.current?.result.vaultAddress, payload.vaultAddress) && lastDeployedRef.current) {
        setDeployedProfile(lastDeployedRef.current.profileFile);
      }
      setForceOfflineConsole(false);
      setDeployOperatorKey('');
      setDeployCustomKeyMode(false);
      setDeployRpcUrl('');
      setOperatorPrivateKey('');
      setExpectedOwnerInput('');
      setVaultAddressInput('');
      setExpectedCodeHashInput('');
      setDomainNameInput('');
      setDomainVersionInput('1');
      setPinOperator('');
      setProfileJsonInput('');
      setRpcUrl('');
      lastDeployedRef.current = null;
      setAutoBind({ status: 'idle', message: null });
      onDeploySessionChange?.({ ...EMPTY_DEPLOY_SESSION });
      setNotice({ tone: 'info', text: '金库已绑定，Operator 私钥已保存到服务器（0o600）；资金与授权仍由冷钱包 Owner 掌握' });
      await onRefresh();
    } catch (error) {
      handleError(error, '绑定金库失败');
    } finally {
      setBusySync(false);
    }
  };
  const handleUpdateRpc = async () => {
    if (busyRef.current) return;
    const trimmedRpc = newRpcUrl.trim();
    if (trimmedRpc && !validEthRpcUrl(trimmedRpc)) {
      setNotice({ tone: 'error', text: '以太坊主网 HTTP RPC 须为 https://（本机/内网/Tailscale 节点允许 http://），且不能含账密或 hash' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/rpc`, { body: { rpcUrl: trimmedRpc || null }, timeoutMs: 25_000 });
      setNewRpcUrl('');
      setNotice({ tone: 'info', text: '以太坊主网 RPC 已更新' });
      await onRefresh();
    } catch (error) {
      handleError(error, '更新 RPC 失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleResetWallet = async () => {
    if (busyRef.current) return;
    const tradeAddr = stateRef.current.wallet.tradingAddress ?? stateRef.current.wallet.address;
    if (!tradeAddr) return;
    const isVaultMode = stateRef.current.wallet.mode === 'vault';
    const ok = await dialog.confirm(
      isVaultMode
        ? `确认从服务器磁盘移除 Vault 代理金库配置（金库 ${tradeAddr}）并删除本地 Operator 热私钥？\n（Vault 合约与链上 USDC/apxUSD 资产不受影响；之后可凭 profile.json 与 Operator 热私钥重新绑定）`
        : `确认从服务器磁盘彻底删除热钱包 ${tradeAddr}？\n（删除后私钥不可恢复，请确保已自行备份；链上资产与已有授权不会自动撤销）`,
      { title: isVaultMode ? '移除金库配置' : '移除热钱包', confirmLabel: '确认移除', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const currentAddr = stateRef.current.wallet.tradingAddress ?? stateRef.current.wallet.address;
    if (currentAddr !== tradeAddr) {
      setNotice({ tone: 'warning', text: '确认期间钱包地址已变化，已取消移除' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/reset`, { body: { confirm: tradeAddr }, timeoutMs: 15_000 });
      if (isVaultMode) {
        clearVaultBinding();
        setBinding(null);
      }
      setDeployedProfile(null);
      autoBoundVaultRef.current = null;
      lastDeployedRef.current = null;
      setAutoBind({ status: 'idle', message: null });
      setDeployCustomKeyMode(false);
      handleRegenerateDeployKey();
      setNotice({ tone: 'info', text: isVaultMode ? 'Vault 代理配置与本地 Operator 私钥已从磁盘移除' : '热钱包已从磁盘删除' });
      await onRefresh();
    } catch (error) {
      handleError(error, '移除钱包配置失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleClearInvalidWallet = async () => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      '确认从服务器磁盘清除无法加载的旧版或损坏 apyx-wallet.json 配置？\n（链上金库合约与资产不受影响；清除后可导入新版 profile.json 重新绑定通用金库）',
      { title: '清除无效钱包配置', confirmLabel: '确认清除', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (stateRef.current.wallet.configured || !stateRef.current.wallet.invalidFilePresent) {
      setNotice({ tone: 'warning', text: '确认期间钱包状态已变化，已取消清除' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/reset`, { body: { confirm: 'REMOVE_INVALID_WALLET' }, timeoutMs: 15_000 });
      setNotice({ tone: 'info', text: '磁盘上的无效钱包配置已清除，现在可以绑定新版通用金库' });
      await onRefresh();
    } catch (error) {
      handleError(error, '清除无效钱包配置失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleRevokeApproval = async (token: 'USDC' | 'apxUSD') => {
    if (busyRef.current) return;
    const snap = stateRef.current.wallet;
    if (!snap.configured || snap.mode === 'vault' || !snap.approveSupported) return;
    const addr = snap.tradingAddress ?? snap.address;
    if (!addr) return;
    const snapRpcHost = snap.rpcHost;
    const snapApproveHashes = new Set([...snap.pendingApproves, ...snap.recentApproves].map(tx => tx.txHash));
    const ok = await dialog.confirm(
      `确认在以太坊主网向官方 CoW VaultRelayer (${COW_CONTRACTS.vaultRelayer}) 撤销 ${token} 授权（额度归零）？\n此操作将消耗少量主网 ETH Gas。`,
      { title: `撤销 ${token} 授权`, confirmLabel: '确认撤销', cancelLabel: '取消', tone: 'default' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const curSnap = stateRef.current.wallet;
    if ((curSnap.tradingAddress ?? curSnap.address) !== addr || curSnap.rpcHost !== snapRpcHost || !curSnap.approveSupported) {
      setNotice({ tone: 'warning', text: '确认期间钱包模式、地址或 RPC 节点已变化，已中止撤销，请重新核对' });
      return;
    }
    await runApyxDomainTrade<ApyxExecStateView, boolean>({
      busyKey: true,
      idleBusy: false,
      setBusySync,
      setNotice,
      onExpired,
      onRefresh,
      op: 'approve',
      path: `${APYX_EXEC_BASE}/wallet/approve`,
      body: requestId => ({ requestId, token, amount: '0', confirmWallet: addr }),
      timeoutMs: 45_000,
      tradeOpts: {
        accepts: reply => [...reply.wallet.pendingApproves, ...reply.wallet.recentApproves]
          .some(tx => tx.token === token && !snapApproveHashes.has(tx.txHash)),
      },
      onSubmitted: () => ({ tone: 'info', text: `已发送 ${token} 撤销授权主网交易，等待链上确认` }),
      errorFallback: '发送撤销授权交易失败',
    });
  };
  const w = state.wallet;
  const oc = w.onchain;
  const v = w.vault;
  const isVault = w.configured && w.mode === 'vault';
  const pendingOwnerVisible = Boolean(v?.pendingOwner && !isZeroEthAddress(v.pendingOwner));
  const bindingMatches = bindingMatchesWallet(binding, w);
  const bindingOperatorComplete = Boolean(binding && sameAddress(binding.operator, w.operatorAddress));
  const needsBindingConfirm = !bindingMatches || !bindingOperatorComplete;
  const backendConflict = vaultBackendConflictReason(w, binding);
  const hasPinnedBinding = Boolean(binding);
  const displayVaultAddr = binding?.vaultAddress ?? w.vaultAddress ?? '';
  const vaultAddrMismatch = Boolean(binding && w.vaultAddress && !sameAddress(binding.vaultAddress, w.vaultAddress));
  const serverOwnerAddr = v?.owner ?? w.expectedOwner ?? '';
  const displayOwnerAddr = binding?.owner ?? serverOwnerAddr;
  const ownerAddrMismatch = Boolean(binding && serverOwnerAddr && !sameAddress(binding.owner, serverOwnerAddr));
  const pinnedOperatorAddr = binding?.operator && !isZeroEthAddress(binding.operator) ? binding.operator : '';
  const displayOperatorAddr = pinnedOperatorAddr || w.operatorAddress || '';
  const operatorAddrMismatch = Boolean(pinnedOperatorAddr && w.operatorAddress && !sameAddress(pinnedOperatorAddr, w.operatorAddress));
  const displayCodeHash = binding?.expectedCodeHash ?? w.expectedCodeHash ?? '';
  const codeHashMismatchWithPin = Boolean(binding && w.expectedCodeHash && binding.expectedCodeHash.toLowerCase() !== w.expectedCodeHash.toLowerCase());
  const displayDomainName = binding?.domainName ?? w.domainName ?? '—';
  const displayDomainVersion = binding?.domainVersion ?? w.domainVersion ?? '—';
  const domainMismatchWithPin = Boolean(
    binding && (
      (w.domainName && binding.domainName !== w.domainName)
      || (w.domainVersion && binding.domainVersion !== w.domainVersion)
    ),
  );

  useEffect(() => {
    if (!binding || !bindingMatches || bindingOperatorComplete) return;
    setVaultAddressInput(prev => prev || binding.vaultAddress);
    setExpectedOwnerInput(prev => prev || binding.owner);
    setExpectedCodeHashInput(prev => prev || binding.expectedCodeHash);
    setDomainNameInput(prev => prev || binding.domainName);
    setDomainVersionInput(binding.domainVersion);
  }, [binding, bindingMatches, bindingOperatorComplete]);

  const confirmBinding = () => {
    const expectedOwner = v?.owner ?? w.expectedOwner;
    const cleanVault = vaultAddressInput.trim();
    const cleanOwner = expectedOwnerInput.trim();
    const cleanHash = expectedCodeHashInput.trim().toLowerCase();
    const cleanDomainName = domainNameInput.trim();
    const cleanDomainVer = domainVersionInput.trim();
    const cleanOp = pinOperator.trim();
    if (
      !isNonZeroEthAddress(cleanVault)
      || !isNonZeroEthAddress(cleanOwner)
      || sameAddress(cleanVault, cleanOwner)
      || !sameAddress(cleanVault, w.vaultAddress)
      || !sameAddress(cleanOwner, expectedOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || cleanHash !== (w.expectedCodeHash ?? '').toLowerCase()
      || !isValidVaultDomainNameInput(cleanDomainName)
      || cleanDomainName !== (w.domainName ?? '')
      || !isValidVaultDomainVersionInput(cleanDomainVer)
      || cleanDomainVer !== (w.domainVersion ?? '')
      || (cleanOp && (!isNonZeroEthAddress(cleanOp) || sameAddress(cleanOp, cleanOwner) || sameAddress(cleanOp, cleanVault) || !sameAddress(cleanOp, w.operatorAddress)))
    ) {
      setNotice({ tone: 'error', text: '输入的金库地址、冷钱包 Owner、Operator、代码指纹或 EIP-712 域无效或与当前金库记录不一致（若怀疑后端被篡改，可点击「以纯本机应急恢复模式保存绑定」）' });
      return;
    }
    rememberBinding({
      vaultAddress: cleanVault,
      owner: cleanOwner,
      operator: cleanOp,
      expectedCodeHash: cleanHash,
      domainName: cleanDomainName,
      domainVersion: cleanDomainVer,
    });
    setNotice({
      tone: 'info',
      text: cleanOp
        ? '已在本机保存核对过的金库身份'
        : '已保存本机金库身份（未填 Operator，只能撤权、暂停与提取；补填后可入金与授权）',
    });
  };

  /** P1-18：干净浏览器在后端被篡改/清空/冲突时，不依赖不可信后端直接按本机 profile.json 保存绑定并切入纯本机应急恢复模式（仅开放恢复操作）。 */
  const saveOfflineEmergencyBinding = async () => {
    const cleanVault = vaultAddressInput.trim();
    const cleanOwner = expectedOwnerInput.trim();
    const cleanHash = expectedCodeHashInput.trim().toLowerCase();
    const cleanDomainName = domainNameInput.trim();
    const cleanDomainVer = domainVersionInput.trim();
    const cleanOp = pinOperator.trim();
    if (
      !isNonZeroEthAddress(cleanVault)
      || !isNonZeroEthAddress(cleanOwner)
      || sameAddress(cleanVault, cleanOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || !isValidVaultDomainNameInput(cleanDomainName)
      || !isValidVaultDomainVersionInput(cleanDomainVer)
      || (cleanOp && (!isNonZeroEthAddress(cleanOp) || sameAddress(cleanOp, cleanOwner) || sameAddress(cleanOp, cleanVault)))
    ) {
      setNotice({ tone: 'error', text: '请先从本机 profile.json 填入有效的金库地址、冷钱包 Owner、代码指纹与 EIP-712 域（Operator 可留空）' });
      return;
    }
    const ok = await dialog.confirm(
      [
        '确认以「纯本机应急恢复模式」保存该金库身份并忽略后端状态？',
        `金库地址：${cleanVault}`,
        `冷钱包 Owner：${cleanOwner}`,
        `代码指纹：${cleanHash}`,
        `EIP-712 域：${cleanDomainName} v${cleanDomainVer}`,
        '此模式仅开放暂停、撤权、提资与所有权移交等恢复操作，严禁正向入金/授权/改参；签名或导出前仍须经钱包或独立只读 RPC 复核链上合约。',
      ].join('\n'),
      { title: '以纯本机应急恢复模式保存绑定', confirmLabel: '保存并进入应急恢复', cancelLabel: '取消', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    rememberBinding({
      vaultAddress: cleanVault,
      owner: cleanOwner,
      operator: cleanOp,
      expectedCodeHash: cleanHash,
      domainName: cleanDomainName,
      domainVersion: cleanDomainVer,
    });
    setForceOfflineConsole(true);
    setNotice({ tone: 'warning', text: '已以纯本机应急恢复模式保存本机身份（仅开放恢复操作，严禁正向入金/授权）' });
  };

  const renderBinanceCard = () => (
    <section className="apyx-card" aria-label="Binance STRCUSDT 对冲账户状态">
      <div className="apyx-card-head">
        <h3><ShieldCheck size={14} aria-hidden="true" /> Binance 对冲账户</h3>
        <span className={`apyx-pill ${state.binance.l205BlockedReason ? 'err' : state.binance.configured ? 'ok' : 'warn'}`}>
          {state.binance.l205BlockedReason ? '持仓冲突' : state.binance.configured ? '已就绪' : '未配置'}
        </span>
      </div>
      <dl className="apyx-kv-grid">
        <div><dt>Binance 账户</dt><dd className="apyx-mono">{state.binance.configured ? `#${state.binance.accountId} (${state.binance.accountMode})` : '未配置'}</dd></div>
        <div><dt>对冲标的</dt><dd>{state.binance.l205BlockedReason ? <span className="apyx-pill err">冲突：{state.binance.l205BlockedReason}</span> : <span className="apyx-pill ok">就绪 ({state.binance.symbol})</span>}</dd></div>
        <div><dt>下单步长 / 最小量</dt><dd className="num">{state.binance.rules ? `${state.binance.rules.qtyStep} / min ${state.binance.rules.minQty} ($${state.binance.rules.minNotional})` : '启动预检时读取'}</dd></div>
        <div><dt>实时盘口</dt><dd className="num">{state.binance.book ? `${state.binance.book.bid} / ${state.binance.book.ask} (${state.binance.book.spreadBps}bp)` : '—'}</dd></div>
      </dl>
    </section>
  );

  return <div className="apyx-body">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {w.error ? <Callout tone="error">钱包配置加载异常：{w.error}</Callout> : null}
    {w.onchainError ? <Callout tone="warning">主网 RPC 读取提示：{w.onchainError}</Callout> : null}
    {isVault && v?.error ? <Callout tone="error">Vault 合约状态异常：{v.error}</Callout> : null}
    {isVault && v && (v.codeHashMismatch || v.codeMissing || (!v.codeVerified && !v.error)) ? (
      <Callout tone="error">代码指纹核验未通过：链上字节码哈希与录入的 expectedCodeHash 不一致或合约不存在，实盘启动已被阻断。</Callout>
    ) : null}
    {isVault && v && v.codeVerified && v.owner !== null && (!v.protocolMatches || !v.pairMatches || !v.domainMatches) ? (
      <Callout tone="error">链上合约核验异常：CoW 协议地址、USDC/apxUSD 币对或 EIP-712 域分隔符与预期不符，实盘启动已被阻断。</Callout>
    ) : null}
    {isVault && v && v.owner !== null && !v.ownerSeparationOk ? (
      <Callout tone="error">冷热分权警告：链上 Owner（或 pendingOwner）与 Operator 或 Vault 地址重合，实盘启动已被阻断。</Callout>
    ) : null}
    {isVault && v && v.owner !== null && !v.operatorMatches ? (
      <Callout tone="warning">链上 Operator 与本地 Operator 代理热钱包不一致，服务器签名将被合约拒绝。</Callout>
    ) : null}

    {binding && forceOfflineConsole ? (
      <div className="apyx-stack">
        <Callout
          tone="warning"
          action={{ label: '退出纯本机应急恢复模式', onClick: () => setForceOfflineConsole(false) }}
        >
          当前已切换至纯本机应急恢复模式（本机固定金库 {shortHex(binding.vaultAddress, 10, 8)}，原因：{backendConflict ?? '手动开启应急恢复'}）。本模式忽略不可信后端字段，仅开放暂停、撤权、提资与所有权移交等恢复操作，严禁正向入金与授权。
        </Callout>
        <ApyxVaultOwnerPanel
          key={`offline-${JSON.stringify(binding)}`}
          state={normalizeOfflineExecState(state, binding, backendConflict ?? '纯本机应急恢复模式（已忽略不可信后端金库状态）')}
          binding={binding}
          liveError={liveError ?? (backendConflict ? `后端状态与本机绑定冲突（${backendConflict}），已切换至纯本机应急恢复模式` : null)}
          offlineEmergency={true}
          onOfflineEmergencyChange={setForceOfflineConsole}
          onRefresh={onRefresh}
          onExpired={onExpired}
          onCopy={copyTextSafe}
        />
      </div>
    ) : !w.configured ? (
      /* 态 A：未配置 → 绑定私有离线部署的通用金库 */
      <>
        {binding && backendConflict ? (
          <Callout
            tone="warning"
            action={{ label: '切换至纯本机应急恢复模式', onClick: () => setForceOfflineConsole(true) }}
          >
            本机保留有已核对的通用金库身份（{shortHex(binding.vaultAddress, 10, 8)}），但与后端状态冲突（{backendConflict}）。如需立即暂停、撤权、提资或移交所有权，请切换至纯本机应急恢复模式。
          </Callout>
        ) : null}
        <section className="apyx-card" aria-label="以太坊主网金库接入">
          <div className="apyx-card-head">
            <h3><KeyRound size={14} aria-hidden="true" /> {setupMode === 'deploy' ? '一键部署新金库' : '绑定已有金库'}</h3>
            <div className="apyx-btn-row">
              <div className="apyx-tabs" role="tablist" aria-label="CoW 金库接入方式">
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
              <span className="apyx-pill warn">尚未接入</span>
            </div>
          </div>

          <div className="apyx-stack">
            {typeof window !== 'undefined' && insecurePage(window.location) ? (
              <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
            ) : null}
            {w.invalidFilePresent ? (
              <Callout
                tone="error"
                action={{ label: '清除无效钱包配置', onClick: () => void handleClearInvalidWallet() }}
              >
                {w.error ?? '磁盘存在无法加载的 apyx-wallet.json，请清除后重新绑定通用金库。'}
              </Callout>
            ) : w.filePresent ? (
              <Callout tone="warning">
                磁盘存在未加载的 apyx-wallet.json 文件（可能已被外部替换或尚未重启加载），请先核实磁盘配置或重启服务。
              </Callout>
            ) : null}

            {setupMode === 'deploy' ? (
              <LazyBoundary what="金库一键部署面板" className="panel-note err">
                <Suspense fallback={<StatePanel kind="loading" title="正在加载一键部署组件…" />}>
                  <ApyxVaultDeployPanel
                    kind="cow"
                    operatorPrivateKey={deployOperatorKey}
                    onOperatorPrivateKeyChange={setDeployOperatorKey}
                    onRegenerateOperatorKey={handleRegenerateDeployKey}
                    customKeyMode={deployCustomKeyMode}
                    onCustomKeyModeChange={setDeployCustomKeyMode}
                    rpcUrl={deployRpcUrl}
                    onRpcUrlChange={setDeployRpcUrl}
                    disabled={busy}
                    knownOperators={knownOperators}
                    otherModuleOperators={otherModuleOperators}
                    autoBind={autoBind}
                    onRetryBind={() => {
                      const last = lastDeployedRef.current;
                      if (last) void runAutoBind(last.result, last.profileFile);
                    }}
                    onSwitchToManualBind={switchFromDeployToManualBind}
                    anchorCr={state.anchor.anchorCr}
                    apyVaultRate={apyVaultRate}
                    onDeployed={applyDeployedVault}
                  />
                  <ApyxVaultDeployGuide kind="cow" />
                </Suspense>
              </LazyBoundary>
            ) : <>
              <div className="apyx-subcard" aria-label="导入 profile.json">
                <div className="apyx-subcard-head">
                  <h3>导入 profile.json</h3>
                  <ProfileJsonFileButton
                    label="选择本地 profile.json"
                    disabled={busy}
                    onApply={content => applyProfileJson(content, false)}
                    onError={text => setNotice({ tone: 'error', text })}
                  />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-profile-json">或粘贴 profile.json 内容</label>
                  <textarea
                    id="apyx-profile-json"
                    value={profileJsonInput}
                    onChange={e => setProfileJsonInput(e.target.value)}
                    placeholder='{"schemaVersion":1,"contractType":"CowSignerVault","chainId":1,"vaultAddress":"0x…","expectedCodeHash":"0x…","domainName":"…","domainVersion":"1","owner":"0x…"}'
                  />
                </div>
                <div className="apyx-btn-row">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy || !profileJsonInput.trim()}
                    onClick={() => applyProfileJson(profileJsonInput, false)}
                  >
                    解析并填入表单
                  </button>
                </div>
              </div>

              <div className="apyx-form-grid">
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-vault-addr">金库合约地址</label>
                  <input id="apyx-vault-addr" type="text" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-expected-owner">冷钱包 Owner 地址（必填，绑定时与链上核对）</label>
                  <input id="apyx-expected-owner" type="text" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-vault-codehash">代码指纹 expectedCodeHash</label>
                  <input id="apyx-vault-codehash" type="text" value={expectedCodeHashInput} onChange={e => setExpectedCodeHashInput(e.target.value)} placeholder="0x…（64 位十六进制）" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-vault-domain-name">EIP-712 domainName</label>
                  <input id="apyx-vault-domain-name" type="text" value={domainNameInput} onChange={e => setDomainNameInput(e.target.value)} placeholder="与部署参数完全一致" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-vault-domain-ver">EIP-712 domainVersion</label>
                  <input id="apyx-vault-domain-ver" type="text" value={domainVersionInput} onChange={e => setDomainVersionInput(e.target.value)} placeholder="1" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-op-pk">Operator 私钥（64 位 hex，不回显、不进日志）</label>
                  <input id="apyx-op-pk" type="password" autoComplete="off" value={operatorPrivateKey} onChange={e => setOperatorPrivateKey(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-rpc-input">自定义主网 RPC（可选，留空走公共节点）</label>
                  <input id="apyx-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
                </div>
              </div>
              <div className="apyx-btn-row">
                <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet()}>
                  核验链上状态并绑定金库
                </button>
                <button type="button" className="button secondary" disabled={busy} onClick={() => void saveOfflineEmergencyBinding()}>
                  以纯本机应急恢复模式保存绑定
                </button>
              </div>
            </>}
          </div>
        </section>
        {renderBinanceCard()}
      </>
    ) : isVault ? (      /* 态 B：ERC-1271 通用代理金库已就绪 → 本机核对卡片 + 极简 Owner 操作台 + 资产/指纹/护栏/节点/Binance/风控回执 */
      <>
        {deployedProfile && sameAddress(deployedProfile.vaultAddress, displayVaultAddr) ? (
          <Callout
            tone="info"
            action={{
              label: '下载 profile.json',
              onClick: () => {
                if (!downloadJsonFile(deployedProfile.filename, deployedProfile.content)) {
                  setNotice({ tone: 'error', text: '浏览器阻止了下载，请检查下载权限' });
                }
              },
            }}
          >
            新部署的 CoW 金库 {shortHex(deployedProfile.vaultAddress, 10, 8)} 已自动绑定。建议下载 <code>profile.json</code> 留存，换浏览器核对身份时可直接导入。
          </Callout>
        ) : null}
        {binding && backendConflict ? (
          <Callout
            tone="warning"
            action={{ label: '切换至纯本机应急恢复模式', onClick: () => setForceOfflineConsole(true) }}
          >
            检测到后端状态与本机固定金库身份（{shortHex(binding.vaultAddress, 10, 8)}）存在冲突：{backendConflict}。可立即切换至纯本机应急恢复模式，绕过不可信后端执行暂停、撤权、提资或接管所有权。
          </Callout>
        ) : null}
        {needsBindingConfirm ? (
          <section className="apyx-card" aria-label="核对本机金库身份">
            <div className="apyx-card-head">
              <h3>核对本机金库身份</h3>
              <ProfileJsonFileButton
                label="从 profile.json 导入核对"
                onApply={content => applyProfileJson(content, true)}
                onError={text => setNotice({ tone: 'error', text })}
              />
            </div>
            {bindingMatches && !bindingOperatorComplete ? (
              <Callout tone="warning">
                当前只核对了金库与 Owner，只能撤权、暂停与提取；要入金、授权、解除暂停或启动实盘，请补填 Operator 地址并保存。
              </Callout>
            ) : null}
            <p className="apyx-ref-foot">
              按自己的 <code>profile.json</code> 或部署记录填写，核对通过后才能签名、入金或导出交易；只做撤权、暂停或提取时可留空 Operator。
            </p>
            <div className="apyx-field">
              <label htmlFor="apyx-pin-profile-json">粘贴 profile.json（可选）</label>
              <textarea
                id="apyx-pin-profile-json"
                value={profileJsonInput}
                onChange={e => setProfileJsonInput(e.target.value)}
                placeholder='{"schemaVersion":1,"contractType":"CowSignerVault","chainId":1,...}'
              />
            </div>
            {profileJsonInput.trim() ? (
              <div className="apyx-btn-row">
                <button type="button" className="button secondary" onClick={() => applyProfileJson(profileJsonInput, true)}>
                  解析 profile.json 填入核对框
                </button>
              </div>
            ) : null}
            <div className="apyx-form-grid">
              <div className="apyx-field"><label htmlFor="apyx-pin-vault">金库地址</label><input id="apyx-pin-vault" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-owner">冷钱包 Owner</label><input id="apyx-pin-owner" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-op">Operator 地址（只做恢复操作可留空）</label><input id="apyx-pin-op" value={pinOperator} onChange={e => setPinOperator(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-codehash">代码指纹 expectedCodeHash</label><input id="apyx-pin-codehash" value={expectedCodeHashInput} onChange={e => setExpectedCodeHashInput(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-dname">EIP-712 domainName</label><input id="apyx-pin-dname" value={domainNameInput} onChange={e => setDomainNameInput(e.target.value)} placeholder="与部署参数一致" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-dver">EIP-712 domainVersion</label><input id="apyx-pin-dver" value={domainVersionInput} onChange={e => setDomainVersionInput(e.target.value)} placeholder="1" /></div>
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" onClick={confirmBinding}>核对并保存本机身份</button>
              <button type="button" className="button secondary" onClick={() => void saveOfflineEmergencyBinding()}>
                以纯本机应急恢复模式保存绑定
              </button>
            </div>
          </section>
        ) : null}

        <ApyxVaultOwnerPanel
          key={JSON.stringify(binding)}
          binding={binding}
          liveError={liveError}
          state={state}
          apyVaultRate={apyVaultRate}
          offlineEmergency={false}
          onOfflineEmergencyChange={setForceOfflineConsole}
          onRefresh={onRefresh}
          onExpired={onExpired}
          onCopy={copyTextSafe}
        />

        <div className="apyx-grid-2">
          <section className="apyx-card" aria-label="Vault 金库链上状态与资产">
            <div className="apyx-card-head">
              <h3><KeyRound size={14} aria-hidden="true" /> 金库状态与余额</h3>
              <div className="apyx-pill-row">
                <span className={`apyx-pill ${v?.codeVerified ? 'ok' : 'err'}`}>
                  {v?.codeVerified ? '指纹已核验' : v?.codeHashMismatch ? '指纹不匹配' : '未验证'}
                </span>
                <span className={`apyx-pill ${v?.protocolMatches && v?.pairMatches && v?.domainMatches ? 'ok' : 'err'}`}>
                  {v?.protocolMatches && v?.pairMatches && v?.domainMatches ? '协议/域一致' : '协议或域异常'}
                </span>
                <span className={`apyx-pill ${v?.operatorMatches ? 'ok' : 'err'}`}>
                  {v?.operatorMatches ? 'Operator 一致' : 'Operator 不一致'}
                </span>
                <span className="apyx-pill info">Epoch {v?.orderEpoch ?? '—'}</span>
                {!needsBindingConfirm ? (
                  <button
                    type="button"
                    className="apyx-seg-btn"
                    disabled={busy}
                    onClick={() => {
                      clearVaultBinding();
                      setBinding(null);
                      setNotice({ tone: 'info', text: '已清除本机核对记录，请在上方重新核对或导入 profile.json' });
                    }}
                  >
                    重设本机核对
                  </button>
                ) : null}
              </div>
            </div>

            <dl className="apyx-kv-grid">
              <div>
                <dt>金库地址</dt>
                <dd className="apyx-mono">
                  <span className="apyx-inline-dd">
                    <span>{shortHex(displayVaultAddr, 10, 8)}</span>
                    {vaultAddrMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
                    {hasPinnedBinding && binding?.vaultAddress ? (
                      <a href={etherscanAddressUrl(binding.vaultAddress)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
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
                  {displayOwnerAddr ? shortHex(displayOwnerAddr, 10, 8) : '读取中…'}
                  {ownerAddrMismatch ? (
                    <small className="apyx-cell-sub apyx-num-err">服务端回报：{shortHex(serverOwnerAddr, 10, 8)}（与本机核对不符）</small>
                  ) : null}
                  {pendingOwnerVisible ? <small className="apyx-cell-sub apyx-num-warn">待接收 Owner：{shortHex(v?.pendingOwner, 8, 6)}</small> : null}
                </dd>
              </div>
              <div>
                <dt>Operator</dt>
                <dd className="apyx-mono">
                  {shortHex(displayOperatorAddr, 10, 8)}
                  {operatorAddrMismatch ? (
                    <small className="apyx-cell-sub apyx-num-err">服务端回报：{shortHex(w.operatorAddress, 10, 8)}（与本机核对不符）</small>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>代码指纹 / EIP-712 域</dt>
                <dd className="apyx-mono">
                  {shortHex(displayCodeHash, 10, 6)}{' '}
                  <span className={`apyx-pill ${v?.vaultVersion === 3 ? 'ok' : 'muted'}`}>{v?.vaultVersion === 3 ? 'v3 双通道' : 'v2 CoW'}</span>
                  <small className="apyx-cell-sub">{displayDomainName} v{displayDomainVersion}</small>
                  {codeHashMismatchWithPin ? (
                    <small className="apyx-cell-sub apyx-num-err">服务端回报指纹：{shortHex(w.expectedCodeHash, 10, 6)}（与本机核对不符）</small>
                  ) : null}
                  {domainMismatchWithPin ? (
                    <small className="apyx-cell-sub apyx-num-err">服务端回报域：{w.domainName ?? '—'} v{w.domainVersion ?? '—'}（与本机核对不符）</small>
                  ) : null}
                </dd>
              </div>
              <div><dt>USDC 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '读取中…'}</dd></div>
              <div><dt>apxUSD / apyUSD 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2)} / ${formatRawToken(oc.apyBalanceRaw ?? '0', APYX_DECIMALS.apyUsd, 2)}` : '—'}</dd></div>
              <div><dt>USDC 授权给 CoW</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
              <div><dt>apxUSD / apyUSD 授权给 CoW</dt><dd className="num">{oc ? `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, 2)} / ${formatRawToken(oc.apyAllowanceRaw ?? '0', APYX_DECIMALS.apyUsd, 2)}` : '—'}</dd></div>
              {v?.vaultVersion === 3 ? <>
                <div><dt>USDC 授权给 Kyber DSLO</dt><dd className="num">{oc ? `${formatRawToken(oc.kyberUsdcAllowanceRaw ?? '0', APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
                <div><dt>Kyber DSLO protocolNonce</dt><dd className="apyx-mono">{v.protocolNonce ?? '0'}</dd></div>
              </> : null}
              <div><dt>Operator Gas 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.ethWei, 18, 5)} ETH` : '读取中…'}</dd></div>
              <div><dt>主网 RPC 节点 / Nonce</dt><dd className="apyx-mono">{w.rpcHost}{oc ? ` · #${oc.nonce}` : ''}</dd></div>
            </dl>

            <ApyxOperatorRotation config={cowRotation} state={state} onPinSaved={setBinding} onCommit={onCommit} onExpired={onExpired} />
            <details className="apyx-details">
              <summary>
                <ChevronDown size={14} aria-hidden="true" />
                <span>链上护栏、更换 RPC 与移除金库</span>
              </summary>
              <div className="apyx-details-body">
                <dl className="apyx-mini-kv">
                  <div><dt>静态最高买价</dt><dd className="num">{v?.maxBuyPriceRaw ? `$${format1e8(v.maxBuyPriceRaw, 4)}` : '—'}</dd></div>
                  <div><dt>静态最低卖价</dt><dd className="num">{v?.minSellPriceRaw ? `$${format1e8(v.minSellPriceRaw, 4)}` : '—'}</dd></div>
                  <div><dt>卖单开关</dt><dd className="num">{v?.allowSellOrders ? '允许平仓卖单' : '默认禁卖单'}</dd></div>
                  <div><dt>订单最长有效期</dt><dd className="num">{v?.maxOrderDuration ?? '—'}s</dd></div>
                  {v?.vaultVersion === 3 ? <>
                    <div><dt>apyUSD 最高买价</dt><dd className="num">{v.secondaryMaxBuyPriceRaw && v.secondaryMaxBuyPriceRaw !== '0' ? `$${format1e8(v.secondaryMaxBuyPriceRaw, 4)}` : '未启用'}</dd></div>
                    <div><dt>apyUSD 最低卖价</dt><dd className="num">{v.secondaryMinSellPriceRaw && v.secondaryMinSellPriceRaw !== '0' ? `$${format1e8(v.secondaryMinSellPriceRaw, 4)}` : '未启用'}</dd></div>
                    <div><dt>apyUSD 卖单开关</dt><dd className="num">{v.allowSecondarySellOrders ? '允许卖单' : '禁止卖单'}</dd></div>
                    <div><dt>Kyber 最高协议费</dt><dd className="num">{v.maxProtocolFeeUnits !== null && v.maxProtocolFeeUnits !== undefined ? `${(v.maxProtocolFeeUnits / 1000).toFixed(2)}%` : '—'}</dd></div>
                  </> : null}
                </dl>
                <div className="apyx-field">
                  <label htmlFor="apyx-rpc-change">更换主网 RPC（留空提交则恢复公共默认节点）</label>
                  <input id="apyx-rpc-change" type="text" value={newRpcUrl} onChange={e => setNewRpcUrl(e.target.value)} placeholder="https://..." />
                </div>
                <div className="apyx-btn-row">
                  <button type="button" className="button secondary" disabled={busy} onClick={() => void handleUpdateRpc()}>更新节点</button>
                  <button type="button" className="button danger" disabled={busy} onClick={() => void handleResetWallet()}>
                    <Trash2 size={14} aria-hidden="true" /> 移除金库配置
                  </button>
                </div>
              </div>
            </details>
          </section>

          {renderBinanceCard()}
        </div>
      </>
    ) : (
      /* 态 C：已有的 EOA 热钱包配置，只保留撤销授权与移除；若本机已有金库绑定或用户导入 profile.json，始终开放纯本机应急恢复通道（P1-18） */
      <>
        {binding && backendConflict ? (
          <Callout
            tone="warning"
            action={{ label: '切换至纯本机应急恢复模式', onClick: () => setForceOfflineConsole(true) }}
          >
            安全警告：本机保留有通用金库身份（{shortHex(binding.vaultAddress, 10, 8)}），但后端当前回报 EOA 模式（{backendConflict}），疑似配置被篡改！请立即切换至纯本机应急恢复模式保护金库资产。
          </Callout>
        ) : null}
        <Callout tone="warning">
          EOA 热钱包接入已停用。请撤销下面两项授权、把资金转回自己的钱包，然后移除热钱包并改为绑定金库。
        </Callout>
        {!binding ? (
          <details className="apyx-details">
            <summary>
              <ChevronDown size={14} aria-hidden="true" />
              <span>后端疑似被篡改为 EOA？导入本机 profile.json 进入纯本机应急恢复模式</span>
            </summary>
            <div className="apyx-details-body">
              <div className="apyx-btn-row">
                <ProfileJsonFileButton
                  label="从 profile.json 导入"
                  onApply={content => applyProfileJson(content, true)}
                  onError={text => setNotice({ tone: 'error', text })}
                />
              </div>
              <div className="apyx-field">
                <label htmlFor="apyx-eoa-pin-profile-json">粘贴 profile.json（可选）</label>
                <textarea
                  id="apyx-eoa-pin-profile-json"
                  value={profileJsonInput}
                  onChange={e => setProfileJsonInput(e.target.value)}
                  placeholder='{"schemaVersion":1,"contractType":"CowSignerVault","chainId":1,...}'
                />
              </div>
              {profileJsonInput.trim() ? (
                <div className="apyx-btn-row">
                  <button type="button" className="button secondary" onClick={() => applyProfileJson(profileJsonInput, true)}>
                    解析 profile.json 填入
                  </button>
                </div>
              ) : null}
              <div className="apyx-form-grid">
                <div className="apyx-field"><label htmlFor="apyx-eoa-pin-vault">金库地址</label><input id="apyx-eoa-pin-vault" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" /></div>
                <div className="apyx-field"><label htmlFor="apyx-eoa-pin-owner">冷钱包 Owner</label><input id="apyx-eoa-pin-owner" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" /></div>
                <div className="apyx-field"><label htmlFor="apyx-eoa-pin-op">Operator 地址（可留空）</label><input id="apyx-eoa-pin-op" value={pinOperator} onChange={e => setPinOperator(e.target.value)} placeholder="0x…" /></div>
                <div className="apyx-field"><label htmlFor="apyx-eoa-pin-codehash">代码指纹 expectedCodeHash</label><input id="apyx-eoa-pin-codehash" value={expectedCodeHashInput} onChange={e => setExpectedCodeHashInput(e.target.value)} placeholder="0x…" /></div>
                <div className="apyx-field"><label htmlFor="apyx-eoa-pin-dname">EIP-712 domainName</label><input id="apyx-eoa-pin-dname" value={domainNameInput} onChange={e => setDomainNameInput(e.target.value)} placeholder="与部署参数一致" /></div>
                <div className="apyx-field"><label htmlFor="apyx-eoa-pin-dver">EIP-712 domainVersion</label><input id="apyx-eoa-pin-dver" value={domainVersionInput} onChange={e => setDomainVersionInput(e.target.value)} placeholder="1" /></div>
              </div>
              <div className="apyx-btn-row">
                <button type="button" className="button primary" onClick={() => void saveOfflineEmergencyBinding()}>
                  以纯本机应急恢复模式保存绑定
                </button>
              </div>
            </div>
          </details>
        ) : null}
        <div className="apyx-grid-2">
          <section className="apyx-card" aria-label="传统 EOA 主网热钱包">
            <div className="apyx-card-head">
              <h3><KeyRound size={14} aria-hidden="true" /> EOA 热钱包</h3>
              <span className="apyx-pill warn">已停用接入</span>
            </div>
            <dl className="apyx-kv-grid">
              <div><dt>地址</dt><dd className="apyx-mono">{w.address}</dd></div>
              <div><dt>主网 RPC 节点</dt><dd className="apyx-mono">{w.rpcHost}（{w.customRpc ? '自定义' : '公共默认'}）</dd></div>
              <div><dt>ETH Gas 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.ethWei, 18, 5)} ETH` : '读取中…'}</dd></div>
              <div><dt>USDC 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
              <div><dt>apxUSD 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
              <div><dt>USDC 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
              <div><dt>apxUSD 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
            </dl>
            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={busy || !w.approveSupported} onClick={() => void handleRevokeApproval('USDC')}>撤销 USDC 授权</button>
              <button type="button" className="button secondary" disabled={busy || !w.approveSupported} onClick={() => void handleRevokeApproval('apxUSD')}>撤销 apxUSD 授权</button>
            </div>
            <div className="apyx-field">
              <label htmlFor="apyx-rpc-change">更换主网 RPC（留空提交则恢复公共默认节点）</label>
              <input id="apyx-rpc-change" type="text" value={newRpcUrl} onChange={e => setNewRpcUrl(e.target.value)} placeholder="https://..." />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button secondary" disabled={busy} onClick={() => void handleUpdateRpc()}>更新节点</button>
              <button type="button" className="button danger" disabled={busy} onClick={() => void handleResetWallet()}>
                <Trash2 size={14} aria-hidden="true" /> 移除热钱包
              </button>
            </div>
          </section>

          {renderBinanceCard()}
        </div>
      </>
    )}
    {/* Operator 链上风控交易回执（仅在 Vault 模式或有记录时展示） */}
    {(isVault || w.recentVaultTxs.length > 0) ? (
      <section className="apyx-card" aria-label="Vault Operator 链上风控交易记录">
        <div className="apyx-card-head">
          <h3>Operator 链上交易回执</h3>
          {w.pendingVaultTxs.length > 0 ? <span className="apyx-pill warn">在途 {w.pendingVaultTxs.length} 笔</span> : null}
        </div>
        <div className="table-wrap">
          <table className="data apyx-table apyx-exec-table">
            <thead>
              <tr>
                <th>时间 / TxHash</th>
                <th>动作</th>
                <th className="num">涉及订单</th>
                <th className="num">Nonce</th>
                <th>状态</th>
                <th className="num">区块 / 块哈希</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {w.recentVaultTxs.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>暂无 Operator 链上交易</TableEmpty></td></tr>
              ) : w.recentVaultTxs.map(tx => (
                <tr key={tx.txHash}>
                  <td>
                    <span className="apyx-mono">{shortHex(tx.txHash, 10, 6)}</span>
                    <small className="apyx-cell-sub">{fmtDateTime(tx.createdAt)}</small>
                  </td>
                  <td>{VAULT_TX_KIND_LABELS[tx.kind] ?? tx.kind}</td>
                  <td className="num">
                    {tx.kind === 'invalidate_orders' || tx.kind === 'cancel_kyber_orders'
                      ? `${tx.orderUids.length} 笔`
                      : tx.kind === 'bump_epoch'
                        ? '全部旧代次'
                        : tx.kind === 'advance_kyber_nonce'
                          ? '全部 Kyber 挂单'
                          : '整座金库'}
                  </td>
                  <td className="num">{tx.nonce}</td>
                  <td><span className={`apyx-pill ${TX_STATUS_TONES[tx.status]}`}>{TX_STATUS_LABELS[tx.status] ?? tx.status}</span></td>
                  <td className="num">
                    {tx.blockNumber !== null ? `#${tx.blockNumber}` : '—'}
                    {tx.blockHash ? <small className="apyx-cell-sub apyx-mono">{shortHex(tx.blockHash, 8, 6)}</small> : null}
                  </td>
                  <td>{tx.error ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    ) : null}

    {/* EOA 主网授权回执（仅 EOA 模式或历史有记录时展示，Vault 模式下零噪音！） */}
    {((w.configured && !isVault) || w.recentApproves.length > 0) ? (
      <section className="apyx-card" aria-label="主网授权交易记录">
        <div className="apyx-card-head">
          <h3>EOA 授权交易回执</h3>
        </div>
        <div className="table-wrap">
          <table className="data apyx-table apyx-exec-table">
            <thead>
              <tr>
                <th>时间 / TxHash</th>
                <th>代币</th>
                <th className="num">授权额度</th>
                <th className="num">Nonce</th>
                <th>状态</th>
                <th className="num">区块 / 块哈希</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {w.recentApproves.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>暂无主网授权交易</TableEmpty></td></tr>
              ) : w.recentApproves.map(tx => (
                <tr key={tx.txHash}>
                  <td>
                    <span className="apyx-mono">{shortHex(tx.txHash, 10, 6)}</span>
                    <small className="apyx-cell-sub">{fmtDateTime(tx.createdAt)}</small>
                  </td>
                  <td>{tx.token}</td>
                  <td className="num">{formatRawToken(tx.amountRaw, tx.token === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, 2)}</td>
                  <td className="num">{tx.nonce}</td>
                  <td><span className={`apyx-pill ${TX_STATUS_TONES[tx.status]}`}>{TX_STATUS_LABELS[tx.status] ?? tx.status}</span></td>
                  <td className="num">
                    {tx.blockNumber !== null ? `#${tx.blockNumber}` : '—'}
                    {tx.blockHash ? <small className="apyx-cell-sub apyx-mono">{shortHex(tx.blockHash, 8, 6)}</small> : null}
                  </td>
                  <td>{tx.error ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    ) : null}
  </div>;
}
