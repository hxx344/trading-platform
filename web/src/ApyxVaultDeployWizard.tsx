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
import type { VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { confirmedDomainTrade, submitDomainTrade } from './domain-trade-requests.ts';
import {
  APYX_EXEC_BASE,
  DEFAULT_VAULT_GUARD_DRAFT,
  etherscanAddressUrl,
  etherscanTxUrl,
  formatRawToken,
  generateRandomEthPrivateKey,
  insecurePage,
  shortHex,
  validateVaultStageDraft,
  VAULT_DEPLOY_REDEPLOY_AFTER_MS,
  vaultDeployBlocker,
  vaultDeployConfirmText,
  vaultSetupGuardSummary,
  type VaultGuardDraft,
} from './apyx-exec-form.ts';
import {
  clearPendingBrowserTx,
  connectBrowserWallet,
  discoverBrowserWallets,
  fetchBrowserTxReceiptOnce,
  formatBrowserWalletError,
  readPendingBrowserTx,
  savePendingBrowserTx,
  sendBrowserTx,
  switchToEthereumMainnet,
  waitForBrowserTxReceipt,
  type DiscoveredBrowserWallet,
  type PendingBrowserTxRecord,
} from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

export interface ApyxVaultDeployWizardProps {
  state: ApyxExecStateView;
  liveError: string | null;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
  onCopy: (text: string) => Promise<boolean>;
  onNotice?: (notice: { tone: 'info' | 'warning' | 'error'; text: string }) => void;
}

export function ApyxVaultDeployWizard({ state, liveError, onRefresh, onExpired, onCopy, onNotice }: ApyxVaultDeployWizardProps) {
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

  // 第 2/3 步节点更换与浏览器钱包状态
  const [newRpcUrl, setNewRpcUrl] = useState('');
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [selectedWalletId, setSelectedWalletId] = useState<string>('');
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

  // 部署在途时每秒微更新倒计时，便于 5 分钟后立刻亮起加价重发按钮
  useEffect(() => {
    if (!setup?.deploy) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [setup?.deploy?.hash, setup?.deploy?.at]);

  // 恢复属于当前 Operator 暂存态的浏览器钱包部署跟踪记录，并提供主动恢复/绑定入口
  useEffect(() => {
    if (!setup || setup.deploy) {
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      return;
    }
    const saved = readPendingBrowserTx({ kind: 'deploy', operatorAddress: setup.operatorAddress });
    setPendingBrowserDeploy(saved);
    if (saved) {
      setBrowserDeployStatus({
        txHash: saved.txHash,
        text: saved.contractAddress
          ? `检测到浏览器钱包已部署合约 ${shortHex(saved.contractAddress, 8, 6)}，尚未完成服务端绑定，请点「核验并接入合约」`
          : '检测到此前由浏览器钱包发出的部署交易，请先点「重查回执并接入」确认上链结果，切勿重复部署',
      });
    } else {
      setBrowserDeployStatus(null);
    }
  }, [setup?.operatorAddress, setup?.deploy]);

  const activeBrowserWallet = wallets.find(w => w.id === selectedWalletId) ?? wallets[0] ?? null;

  const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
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

  /** 对 /vault/stage/adopt 做有界退避重试（应对浏览器钱包节点与服务端默认 RPC 间 1–2 块同步差导致的瞬时 409/502）。 */
  const adoptContractWithRetry = async (
    contractAddress: string,
    operatorAddress: string,
    signal: AbortSignal,
  ): Promise<void> => {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) throw new Error('已取消核验绑定');
      try {
        await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/vault/stage/adopt`, {
          body: { vaultAddress: contractAddress, confirmOperator: operatorAddress },
          timeoutMs: 25_000,
        });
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
      const next = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/vault/stage`, {
        body: checked.payload,
        timeoutMs: 25_000,
      });
      setOpPrivateKey('');
      setGeneratedKeyFlag(false);
      setShowGeneratedKey(false);
      setOwnerInput('');
      setRpcUrl('');
      const msg = {
        tone: 'info' as const,
        text: next.wallet.configured
          ? '检测到该热钱包已为你的冷钱包部署过标准 ApyxCowVault，已自动沿用并完成接入（零部署 Gas）'
          : '配置已暂存（0o600）。下一步：向 Operator 转入少量 ETH 后点「一键部署」，或直接用浏览器钱包部署。',
      };
      if (onNotice) onNotice(msg); else setNotice(msg);
      await onRefresh();
    } catch (error) {
      handleApiError(error, '保存一键部署配置失败');
    } finally {
      setBusySync(null);
    }
  };

  const handleOperatorDeploy = async () => {
    const snap = setupRef.current;
    if (!snap || busyRef.current) return;
    const blocker = vaultDeployBlocker(snap, Date.now(), liveErrorRef.current);
    if (blocker) {
      setNotice({ tone: 'warning', text: blocker });
      return;
    }
    const extraWarn = pendingBrowserDeploy
      ? `\n\n注意：检测到此前曾通过浏览器钱包发出过部署交易 ${shortHex(pendingBrowserDeploy.txHash, 10, 6)}。如该交易已打包成功，继续部署将额外产生一份重复合约与约 3.5M Gas 消耗；请优先点击上方「重查回执并接入 / 核验并接入合约」。`
      : '';
    const snapGuardJson = JSON.stringify(snap.guardConfig);
    const ok = await dialog.confirm(`${vaultDeployConfirmText(snap)}${extraWarn}`, {
      title: snap.deploy ? '同 Nonce 加价重发部署' : '一键部署 ApyxCowVault 金库',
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
      || vaultDeployBlocker(latest, Date.now(), liveErrorRef.current) !== null
    ) {
      setNotice({ tone: 'warning', text: '确认期间部署状态、护栏、节点或余额已变化，已中止发送，请重新核对' });
      return;
    }

    setBusySync('deploy');
    setNotice(null);
    try {
      const prevHash = latest.deploy?.hash ?? null;
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'vault-deploy',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/vault/deploy`), {
          body: { requestId, confirmOperator: latest.operatorAddress },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply =>
            reply.wallet.configured
            || Boolean(
              reply.wallet.vaultSetup?.operatorAddress === latest.operatorAddress
              && reply.wallet.vaultSetup.deploy
              && reply.wallet.vaultSetup.deploy.hash !== prevHash,
            ),
        },
      );
      if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      } else {
        setNotice({ tone: 'info', text: 'ApyxCowVault 主网部署交易已发出，上链核验字节码通过后本页将自动进入金库就绪态' });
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
        throw new Error('当前连接的浏览器钱包地址与服务器 Operator 热钱包相同，请切换至你的冷钱包或独立钱包');
      }
      const reply = await api<VaultOwnerCalldataReply>(`${APYX_EXEC_BASE}/vault/owner-calldata`, {
        body: {
          action: 'deploy',
          owner: snap.expectedOwner,
          operator: snap.operatorAddress,
          guardConfig: {
            minOracleCr: snap.guardConfig.minOracleCr,
            maxOracleCr: snap.guardConfig.maxOracleCr,
            maxOracleStaleSec: snap.guardConfig.maxOracleStaleSec,
            ownerMaxBuyPrice: snap.guardConfig.ownerMaxBuyPrice,
            minBuyDiscountBps: snap.guardConfig.minBuyDiscountBps,
            maxOrderDuration: snap.guardConfig.maxOrderDuration,
            allowSellOrders: snap.guardConfig.allowSellOrders,
            ownerMinSellPrice: snap.guardConfig.ownerMinSellPrice,
            minSellCrRatioBps: snap.guardConfig.minSellCrRatioBps,
          },
        },
        timeoutMs: 15_000,
      });

      const snapGuardJson = JSON.stringify(snap.guardConfig);
      const pendingWarn = pendingBrowserDeploy
        ? `警告：当前已有未结清的浏览器部署交易（${shortHex(pendingBrowserDeploy.txHash, 10, 6)}），请先确认该笔交易已失败再继续，以免重复部署浪费主网 Gas！`
        : null;
      const ok = await dialog.confirm(
        [
          `确认使用浏览器钱包（${activeBrowserWallet.name} · ${conn.address}）直接在以太坊主网部署 ApyxCowVault？`,
          `冷钱包 Owner：${snap.expectedOwner}`,
          `代理 Operator：${snap.operatorAddress}`,
          `链上护栏：${vaultSetupGuardSummary(snap.guardConfig)}`,
          ...(pendingWarn ? [pendingWarn] : []),
          '部署 Gas 将由当前浏览器钱包支付，上链后页面将自动核验并绑定金库。',
        ].join('\n'),
        { title: '用浏览器钱包部署金库', confirmLabel: '唤起钱包签名部署', cancelLabel: '取消', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) {
        setBusySync(null);
        return;
      }
      const latest = setupRef.current;
      if (
        !latest
        || latest.operatorAddress !== snap.operatorAddress
        || latest.expectedOwner !== snap.expectedOwner
        || latest.deploy
        || JSON.stringify(latest.guardConfig) !== snapGuardJson
      ) {
        setNotice({ tone: 'warning', text: '确认期间部署向导配置或护栏参数已变更，已中止签名，请重新核对' });
        setBusySync(null);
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
        label: '部署 ApyxCowVault 金库',
        from: sent.from,
        startedAt: Date.now(),
        operatorAddress: latest.operatorAddress,
      };
      savePendingBrowserTx(rec);
      setPendingBrowserDeploy(rec);
      setBrowserDeployStatus({ txHash: sent.txHash, text: '部署交易已广播，正在等待主网打包并自动核验绑定…' });

      pollAbortRef.current?.abort();
      const ctrl = new AbortController();
      pollAbortRef.current = ctrl;
      const receipt = await waitForBrowserTxReceipt(activeBrowserWallet.provider, sent.txHash, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (receipt.status === 'reverted' || !receipt.contractAddress) {
        clearPendingBrowserTx();
        setPendingBrowserDeploy(null);
        setBrowserDeployStatus(null);
        setNotice({ tone: 'error', text: '部署交易在链上回滚或未返回新合约地址，请在 Etherscan 查看详情' });
        return;
      }

      const confirmedRec: PendingBrowserTxRecord = { ...rec, contractAddress: receipt.contractAddress };
      savePendingBrowserTx(confirmedRec);
      setPendingBrowserDeploy(confirmedRec);
      setBrowserDeployStatus({ txHash: sent.txHash, text: `已上链（合约 ${shortHex(receipt.contractAddress, 8, 6)}），正在服务端核验字节码并自动接入…` });

      await adoptContractWithRetry(receipt.contractAddress, latest.operatorAddress, ctrl.signal);
      clearPendingBrowserTx();
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      const okMsg = { tone: 'info' as const, text: `ApyxCowVault（${receipt.contractAddress}）已部署并自动完成链上核验与接入！` };
      if (onNotice) onNotice(okMsg); else setNotice(okMsg);
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setBrowserDeployStatus(prev => prev ? { ...prev, text: '主网等待或服务端核验暂未完成，请稍候点击下方「核验并接入合约 / 重查回执并接入」重试' } : prev);
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '浏览器钱包部署失败') });
    } finally {
      setBusySync(null);
    }
  };

  /** 恢复并重试浏览器钱包部署的回执核验与服务端绑定（应对切页恢复或主网 RPC 延迟）。 */
  const handleRecoverBrowserDeploy = async () => {
    const snap = setupRef.current;
    const rec = pendingBrowserDeploy;
    if (!snap || !rec || busyRef.current) return;
    setBusySync('recover-browser-deploy');
    setNotice(null);
    pollAbortRef.current?.abort();
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    try {
      let contractAddress = rec.contractAddress ?? null;
      if (!contractAddress) {
        if (!activeBrowserWallet) {
          throw new Error('未检测到浏览器钱包插件，请在 Etherscan 查看该交易生成的新合约地址，或取消向导后走「绑定已有金库」');
        }
        setBrowserDeployStatus({ txHash: rec.txHash, text: '正在通过浏览器钱包查询主网上链回执…' });
        const receipt = await fetchBrowserTxReceiptOnce(activeBrowserWallet.provider, rec.txHash, { timeoutMs: 15_000, signal: ctrl.signal });
        if (!receipt) {
          setBrowserDeployStatus({ txHash: rec.txHash, text: '交易仍在主网等待打包确认，请稍后再次点击「重查回执并接入」' });
          setNotice({ tone: 'info', text: '该部署交易尚未打包出块，请稍候片刻再核验' });
          return;
        }
        if (receipt.status === 'reverted' || !receipt.contractAddress) {
          clearPendingBrowserTx();
          setPendingBrowserDeploy(null);
          setBrowserDeployStatus(null);
          setNotice({ tone: 'error', text: '该部署交易在链上已回滚（reverted），已清除跟踪，核对原因后可重新部署' });
          return;
        }
        contractAddress = receipt.contractAddress;
        const updatedRec: PendingBrowserTxRecord = { ...rec, contractAddress };
        savePendingBrowserTx(updatedRec);
        setPendingBrowserDeploy(updatedRec);
      }

      setBrowserDeployStatus({ txHash: rec.txHash, text: `正在服务端核验合约 ${shortHex(contractAddress, 8, 6)} 并自动接入…` });
      await adoptContractWithRetry(contractAddress, snap.operatorAddress, ctrl.signal);
      clearPendingBrowserTx();
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      const okMsg = { tone: 'info' as const, text: `ApyxCowVault（${contractAddress}）核验通过并已完成接入！` };
      if (onNotice) onNotice(okMsg); else setNotice(okMsg);
      await onRefresh();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setBrowserDeployStatus(prev => prev ? { ...prev, text: '服务端核验暂未通过，请稍候再次点击「核验并接入合约 / 重查回执并接入」重试' } : prev);
      setNotice({ tone: 'error', text: formatBrowserWalletError(error, '核验并接入浏览器部署合约失败，请稍后重试') });
    } finally {
      setBusySync(null);
    }
  };

  const handleUpdateStageRpc = async () => {
    if (!setupRef.current || busyRef.current) return;
    setBusySync('rpc');
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/vault/stage/rpc`, { body: { rpcUrl: newRpcUrl.trim() || null }, timeoutMs: 25_000 });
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
    if (!snap || busyRef.current) return;
    const ok = await dialog.confirm(
      snap.deploy
        ? `当前部署交易 ${shortHex(snap.deploy.hash, 10, 6)} 仍在链上等待确认。确认取消向导并删除暂存的 Operator 私钥？\n（若该交易稍后上链，用同一 Operator + Owner 重新填写时会自动沿用已部署合约）`
        : `确认取消一键部署向导并删除暂存的 Operator 热私钥（${snap.operatorAddress}）？`,
      { title: '取消部署向导', confirmLabel: '确认取消', cancelLabel: '继续部署', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const latest = setupRef.current;
    if (!latest || latest.operatorAddress !== snap.operatorAddress) return;
    setBusySync('reset');
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/vault/stage/reset`, { body: { confirm: latest.operatorAddress }, timeoutMs: 15_000 });
      clearPendingBrowserTx();
      setPendingBrowserDeploy(null);
      setBrowserDeployStatus(null);
      const resetMsg = { tone: 'info' as const, text: '已取消部署向导并清除暂存热私钥' };
      if (onNotice) onNotice(resetMsg); else setNotice(resetMsg);
      await onRefresh();
    } catch (error) {
      handleApiError(error, '取消部署向导失败');
    } finally {
      setBusySync(null);
    }
  };

  const updateGuard = (patch: Partial<VaultGuardDraft>) => setGuard(prev => ({ ...prev, ...patch }));

  // ---- 第 2 / 3 步：已暂存，等待注资 Gas 与一键部署 / 上链核验 ----
  if (setup) {
    const blocker = vaultDeployBlocker(setup, nowTick, liveError);
    const isDeploying = setup.stage === 'deploying' && setup.deploy !== null;
    const canRetry = Boolean(setup.deploy && nowTick - setup.deploy.at >= VAULT_DEPLOY_REDEPLOY_AFTER_MS);
    const estFeeText = setup.estDeployFeeWei
      ? `约 ${formatRawToken(setup.estDeployFeeWei, 18, 5)} ETH${setup.gasEstimated ? '' : '（参考估值）'}`
      : '估算中…';

    return <section className="apyx-card" aria-label="ApyxCowVault 一键部署向导">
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
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null}
                onClick={() => void handleRecoverBrowserDeploy()}
              >
                {busy === 'recover-browser-deploy' ? '核验中…' : (pendingBrowserDeploy.contractAddress ? '核验并接入合约' : '重查回执并接入')}
              </button>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null}
                onClick={() => {
                  clearPendingBrowserTx();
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
              <button type="button" className="apyx-seg-btn" onClick={() => void handleCopyClick('vault', setup.deploy!.expectedVaultAddress)}>
                <Copy size={12} aria-hidden="true" /> {copiedKey === 'vault' ? '已复制' : '复制'}
              </button>
            </dd>
          </div>
        </> : null}
      </dl>

      {!isDeploying ? (
        <p className="apyx-ref-foot">
          <strong>两种部署方式任选其一：</strong>① 向左侧 Operator 地址转入少量以太坊主网 ETH（覆盖预估费并建议多留 0.005 ETH 备用撤单 Gas），点「一键部署 ApyxCowVault」由服务器自动广播并核验；② 或点右侧「用浏览器钱包直接部署」，无需给 Operator 转部署 Gas。两种方式部署出的合约 Owner 均严格为你的冷钱包，部署者零特权。
        </p>
      ) : (
        <p className="apyx-ref-foot">
          部署交易已在以太坊主网广播，后台每 5 秒自动核验合约字节码与所有权，确认后页面将自动切换至金库就绪态。
          {canRetry ? '（已超过 5 分钟仍未确认，可点击下方按钮在原 Nonce 上加价 25% 重发，合约地址不变）' : ''}
        </p>
      )}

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
            disabled={busy !== null}
            onClick={() => void handleBrowserWalletDeploy()}
          >
            {busy === 'browser-deploy' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Wallet size={14} aria-hidden="true" />}
            用 {activeBrowserWallet.name} 直接部署
          </button>
        </> : null}

        <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void onRefresh()}>
          刷新余额与状态
        </button>

        <button type="button" className="button danger" disabled={busy !== null} onClick={() => void handleResetStage()}>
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
