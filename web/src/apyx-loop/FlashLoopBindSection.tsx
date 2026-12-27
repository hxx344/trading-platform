// Apyx 循环贷未配置态：一键部署与 profile.json / 手工 5 元组绑定入口。
import { KeyRound, ShieldCheck } from 'lucide-react';
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useDialogGuard } from '../AppDialog.tsx';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, StatePanel } from '../StateViews.tsx';
import { ApiError, api } from '../api.ts';
import { hasPinnedPoolSwapAdapter, readFlashLoopBinding, sameFlAddress } from '../apyx-flash-loop-binding.ts';
import type { FlashLoopVaultBinding } from '../apyx-flash-loop-binding.ts';
import { APYX_FLASH_LOOP_BASE, FLASH_LOOP_CONTRACTS, findFlashLoopMarketById, insecurePage, isNonZeroEthAddress, isValidBytes32Hex, isValidExpectedCodeHashInput, parseFlashLoopProfileJson, shortHex, validateFlashLoopBindDraft } from '../apyx-flash-loop-form.ts';
import type { FlashLoopStateView } from '../apyx-flash-loop-form.ts';
import { readVaultBinding } from '../apyx-vault-binding.ts';
import { EMPTY_DEPLOY_SESSION, generateUniqueOperatorKey, operatorAddressFromPrivateKey, runWithTransientBindRetry } from '../apyx-vault-deploy.ts';
import type { AutoBindViewState, DeploySessionMemory, DeployedProfileFile, DeployedVaultResult } from '../apyx-vault-deploy.ts';
import { ProfileJsonFileButton } from '../apyx-vault-shared.tsx';
import type { ApyxNotice } from '../apyx-vault-shared.tsx';

const ApyxVaultDeployPanel = lazy(() => import('../ApyxVaultDeployPanel.tsx'));
const ApyxVaultDeployGuide = lazy(() => import('../ApyxVaultDeployPanel.tsx').then(m => ({ default: m.ApyxVaultDeployGuide })));

export function FlashLoopBindSection({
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
      operatorAddress: operatorAddressFromPrivateKey(deployOperatorKey),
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
      const { flOperatorAddressFromKey } = await import('../apyx-flash-loop-intent.ts');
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
          operatorAddress: operatorAddressFromPrivateKey(key),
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
                operatorAddress: operatorAddressFromPrivateKey(key),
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
      const { flOperatorAddressFromKey } = await import('../apyx-flash-loop-intent.ts');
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
        <LazyBoundary what="金库一键部署面板" className="panel-note err">
          <Suspense fallback={<StatePanel kind="loading" title="正在加载一键部署组件…" />}>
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
        </LazyBoundary>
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
