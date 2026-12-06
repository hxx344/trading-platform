// Apyx「热钱包与授权」页签（#/apyx/wallet，docs/apyx.md 第 6 & 8 节）。
// 未配置默认进入「一键部署新金库」极简向导（支持 Operator 代付 Gas 一键部署或浏览器钱包直接部署），
// 同时保留「绑定已有金库」与「传统 EOA 兼容模式」；已就绪 Vault 展示 3 步检查清单与极简冷钱包 Owner 操作台。
import { ChevronDown, ExternalLink, KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { APYX_DECIMALS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { ApyxVaultDeployWizard, databaseDeployLock } from './ApyxVaultDeployWizard.tsx';
import { ApyxVaultOwnerPanel } from './ApyxVaultOwnerPanel.tsx';
import { mayBindInspectedVault, readDeploymentIntent, readVaultBinding, sameAddress, saveVaultBinding, type VaultBinding } from './apyx-vault-binding.ts';
import { readPendingBrowserTx, replacePendingDeployment, trackedDeploymentHash, type PendingBrowserTxRecord, type InspectedVaultSource } from './eth-browser-wallet.ts';
import { acknowledgeTradeRequest, confirmedDomainTrade, readTradeRequest, submitDomainTrade } from './domain-trade-requests.ts';
import { fmtDateTime } from './apyx-form.ts';
import {
  APYX_EXEC_BASE,
  etherscanAddressUrl,
  format1e8,
  formatRawToken,
  insecurePage,
  isNonZeroEthAddress,
  isZeroEthAddress,
  shortHex,
  TX_STATUS_LABELS,
  TX_STATUS_TONES,
  validateWalletSetupDraft,
  VAULT_TX_KIND_LABELS,
  type VaultEntryTab,
} from './apyx-exec-form.ts';
import { Callout, TableEmpty } from './StateViews.tsx';

export interface ApyxWalletTabProps {
  state: ApyxExecStateView;
  liveError?: string | null;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
}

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

export function ApyxWalletTab({ state, liveError = null, onRefresh, onExpired }: ApyxWalletTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;

  // 未配置入口切换：默认「一键部署新金库」，旁留「绑定已有金库」与「传统 EOA 热钱包」
  const [entryTab, setEntryTab] = useState<VaultEntryTab>('deploy');
  const [vaultAddressInput, setVaultAddressInput] = useState('');
  const [operatorPrivateKey, setOperatorPrivateKey] = useState('');
  const [expectedOwnerInput, setExpectedOwnerInput] = useState('');
  const [creationTxHash, setCreationTxHash] = useState('');
  const [legacyRecovery, setLegacyRecovery] = useState(false);
  const [manualRecovery, setManualRecovery] = useState<{ record: PendingBrowserTxRecord; source: InspectedVaultSource } | null>(null);
  const openOriginalBinding = (record: PendingBrowserTxRecord, source: InspectedVaultSource) => {
    if (!record.txHash || record.setupId || !mayBindInspectedVault(stateRef.current.wallet.vaultSetup)) return;
    setManualRecovery({ record, source });
    setVaultAddressInput(source.contractAddress);
    setExpectedOwnerInput('');
    setOperatorPrivateKey('');
    setLegacyRecovery(source.legacy);
    setCreationTxHash(source.legacy ? '' : source.hash);
    setEntryTab('bind');
    setNotice(null);
  };
  const [pinOperator, setPinOperator] = useState('');
  const [binding, setBinding] = useState(readVaultBinding);
  const rememberBinding = (pin: VaultBinding) => {
    saveVaultBinding(pin);
    setBinding(pin);
  };
  const [privateKey, setPrivateKey] = useState('');
  const [rpcUrl, setRpcUrl] = useState('');
  const [newRpcUrl, setNewRpcUrl] = useState('');

  // EOA 模式有界授权输入
  const [usdcApproveAmt, setUsdcApproveAmt] = useState(() => String(state.config.maxTotalUsdc));
  const [apxApproveAmt, setApxApproveAmt] = useState(() => String(Math.ceil(state.config.maxTotalUsdc * 1.25)));

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const setBusySync = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const handleError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const handleSetupWallet = async (mode: 'vault' | 'eoa') => {
    if (busyRef.current) return;
    const checked = validateWalletSetupDraft({
      mode,
      vaultAddress: vaultAddressInput,
      operatorPrivateKey,
      expectedOwner: expectedOwnerInput,
      creationTxHash,
      legacyRecovery,
      privateKey,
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
      const pin = payload.mode === 'vault' ? {
        vaultAddress: payload.vaultAddress, owner: payload.expectedOwner,
        operator: (await import('./apyx-vault-intent.ts')).operatorAddressFromKey(payload.operatorPrivateKey),
      } : null;
      if (manualRecovery) {
        const { record: old, source } = manualRecovery;
        if (!pin || !sameAddress(source.contractAddress, pin.vaultAddress) || !sameAddress(source.operator, pin.operator)) throw new Error('手工接入须使用核实过的金库地址与 Operator');
        const canBind = () => mayBindInspectedVault(stateRef.current.wallet.vaultSetup);
        if (!canBind()) throw new Error('请先从当前部署向导正常取消暂存');
        const ok = await dialog.confirm(`确认接入金库 ${pin.vaultAddress}？预期冷钱包 ${pin.owner}，Operator ${pin.operator}。已核实创建交易 ${source.hash}。`,
          { title: source.legacy ? '确认旧金库受限接入' : '确认手工接入', confirmLabel: '确认接入此金库', cancelLabel: '返回核对' });
        if (!ok || !dialog.isAlive()) return;
        if (!canBind()) throw new Error('确认期间出现新的暂存，请返回向导核对');
        if (!old.archived) {
          const current = readPendingBrowserTx({ kind: 'deploy', operatorAddress: pin.operator });
          if (!current || current.revision !== old.revision || current.txHash !== old.txHash) throw new Error('其他标签已更新原记录，请返回向导核对');
        }
      }
      await api(`${APYX_EXEC_BASE}/wallet/setup`, {
        body: { ...checked.payload, expectedSetupId: null },
        timeoutMs: 25_000,
      });
      if (pin) rememberBinding(pin);
      if (manualRecovery && !manualRecovery.record.archived && pin) await replacePendingDeployment(pin.operator, manualRecovery.record, null, databaseDeployLock, true);
      setManualRecovery(null);
      setCreationTxHash('');
      setOperatorPrivateKey('');
      setPrivateKey('');
      setExpectedOwnerInput('');
      setVaultAddressInput('');
      setRpcUrl('');
      setNotice({
        tone: 'info',
        text: checked.payload.mode === 'vault'
          ? '已保存 ERC-1271 代理金库配置与 Operator 代理热私钥（0o600），资金与授权仍由冷钱包 Owner 独占'
          : '专用以太坊主网 EOA 热钱包已原子落盘（0o600）',
      });
      await onRefresh();
    } catch (error) {
      handleError(error, mode === 'vault' ? '录入 ERC-1271 代理金库失败' : '录入热钱包失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleUpdateRpc = async () => {
    if (busyRef.current) return;
    setBusySync(true);
    setNotice(null);
    try {
      await api(`${APYX_EXEC_BASE}/wallet/rpc`, { body: { rpcUrl: newRpcUrl.trim() || null }, timeoutMs: 25_000 });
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
        ? `确认从服务器磁盘移除 Vault 代理金库配置（金库 ${tradeAddr}）并删除本地 Operator 热私钥？\n（Vault 合约与链上 USDC/apxUSD 资产不受影响；之后可凭创建交易哈希及预期 Owner 重新接入）`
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
      setNotice({ tone: 'info', text: isVaultMode ? 'Vault 代理配置与本地 Operator 私钥已从磁盘移除' : '热钱包已从磁盘删除' });
      await onRefresh();
    } catch (error) {
      handleError(error, '移除钱包配置失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleApprove = async (token: 'USDC' | 'apxUSD', rawAmount: string) => {
    if (busyRef.current) return;
    const snap = stateRef.current.wallet;
    if (!snap.configured) return;
    if (snap.mode === 'vault' || !snap.approveSupported) {
      setNotice({ tone: 'error', text: 'Vault 模式下授权由冷钱包 Owner 独占管理，禁止热钱包发起 approve' });
      return;
    }
    const addr = snap.tradingAddress ?? snap.address;
    if (!addr) return;
    const amount = rawAmount.trim();
    const maxDecimals = token === 'USDC' ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd;
    if (!/^\d+(?:\.\d+)?$/.test(amount)) {
      setNotice({ tone: 'error', text: `${token} 授权额度须为非负十进制数字` });
      return;
    }
    const frac = amount.split('.')[1] ?? '';
    if (frac.length > maxDecimals) {
      setNotice({ tone: 'error', text: `${token} 授权额度小数位不能超过 ${maxDecimals} 位` });
      return;
    }
    const num = Number(amount);
    if (!Number.isFinite(num) || num < 0 || num > 1_000_000) {
      setNotice({ tone: 'error', text: `${token} 有界授权额度须介于 0 与 1,000,000 之间` });
      return;
    }
    const snapRpcHost = snap.rpcHost;
    const snapApproveHashes = new Set([...snap.pendingApproves, ...snap.recentApproves].map(tx => tx.txHash));
    const isRevoke = num === 0;
    const ok = await dialog.confirm(
      isRevoke
        ? `确认在以太坊主网向官方 CoW VaultRelayer (${COW_CONTRACTS.vaultRelayer}) 撤销 ${token} 授权（额度归零）？\n此操作将消耗少量主网 ETH Gas。`
        : `确认在以太坊主网向官方 CoW VaultRelayer (${COW_CONTRACTS.vaultRelayer}) 授权 ${amount} ${token}？\n热钱包：${addr}\n节点：${snapRpcHost}\n仅支持有界授权，不会发起无限授权；将消耗少量主网 ETH Gas。`,
      {
        title: isRevoke ? `撤销 ${token} 授权` : `链上授权 ${token}`,
        confirmLabel: isRevoke ? '确认撤销' : '确认发送主网交易',
        cancelLabel: '取消',
        tone: isRevoke ? 'default' : 'danger',
      },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const curSnap = stateRef.current.wallet;
    if ((curSnap.tradingAddress ?? curSnap.address) !== addr || curSnap.rpcHost !== snapRpcHost || !curSnap.approveSupported) {
      setNotice({ tone: 'warning', text: '确认期间钱包模式、地址或 RPC 节点已变化，已中止授权，请重新核对' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'approve',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/wallet/approve`), {
          body: { requestId, token, amount, confirmWallet: addr },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply => [...reply.wallet.pendingApproves, ...reply.wallet.recentApproves]
            .some(tx => tx.token === token && !snapApproveHashes.has(tx.txHash)),
        },
      );
      if (res.state === 'submitted') setNotice({ tone: 'info', text: `已发送 ${token} ${isRevoke ? '撤销授权' : `授权 ${amount}`} 主网交易，等待链上确认` });
      else if (res.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      await onRefresh();
    } catch (error) {
      handleError(error, '发送链上授权交易失败');
    } finally {
      setBusySync(false);
    }
  };

  const w = state.wallet;
  const oc = w.onchain;
  const v = w.vault;
  const isVault = w.configured && w.mode === 'vault';
  const hasVaultSetup = !w.configured && Boolean(w.vaultSetup);
  const pendingOwnerVisible = Boolean(v?.pendingOwner && !isZeroEthAddress(v.pendingOwner));
  // 上次接入可能在切页或应答中断后才完成。仅按本机已记录的收款合约、角色和构造意图收敛。
  useEffect(() => {
    const intent = readDeploymentIntent();
    if (!intent) return;
    const pending = readPendingBrowserTx({ kind: 'deploy', operatorAddress: intent.operator });
    if (!pending || w.vaultSetup) return;
    let current = true;
    void import('./apyx-vault-intent.ts').then(async ({ deploymentDigest }) => {
      if (!current || (pending.deploymentDigest && pending.deploymentDigest !== deploymentDigest(intent))) return;
      if (pending.operation === 'reset' && !w.configured) {
        const fresh = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state?vaultIntent=${encodeURIComponent(pending.revision!)}`);
        if (current && !fresh.wallet.configured && !fresh.wallet.vaultSetup && await replacePendingDeployment(intent.operator, pending, null, databaseDeployLock)
          && pending.requestId) acknowledgeTradeRequest('apyx', pending.requestId);
        return;
      }
      if (!isVault || !v?.creationVerified || !v.codeVerified || !sameAddress(intent.operator, w.operatorAddress)
        || !sameAddress(intent.owner, v.owner) || !sameAddress(intent.owner, w.expectedOwner)) return;
      if (pending.operation === 'operator' && pending.requestId) {
        const result = await readTradeRequest('apyx', 'vault-deploy', pending.requestId);
        if (current && (result.state === 'accepted' || result.state === 'rejected' || pending.setupId)
          && await replacePendingDeployment(intent.operator, pending, null, databaseDeployLock)) acknowledgeTradeRequest('apyx', pending.requestId);
      } else if (trackedDeploymentHash(pending) && pending.contractAddress && sameAddress(pending.contractAddress, w.vaultAddress)
        && await replacePendingDeployment(intent.operator, pending, null, databaseDeployLock) && current) {
        rememberBinding({ vaultAddress: pending.contractAddress, owner: intent.owner, operator: intent.operator });
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [isVault, w.configured, w.vaultSetup, w.vaultAddress, w.expectedOwner, w.operatorAddress, v?.creationVerified, v?.codeVerified, v?.owner]);
  const bindingMatches = sameAddress(binding?.vaultAddress, w.vaultAddress)
    && sameAddress(binding?.owner, v?.owner) && sameAddress(binding?.operator, w.operatorAddress);
  const confirmBinding = () => {
    if (!sameAddress(vaultAddressInput, w.vaultAddress) || !sameAddress(expectedOwnerInput, v?.owner)
      || (pinOperator.trim() && (!isNonZeroEthAddress(pinOperator) || !sameAddress(pinOperator, w.operatorAddress)))) {
      setNotice({ tone: 'error', text: '输入的金库、冷钱包或 Operator 地址与当前金库记录不一致' });
      return;
    }
    rememberBinding({ vaultAddress: vaultAddressInput.trim(), owner: expectedOwnerInput.trim(), operator: pinOperator.trim() });
    setNotice({ tone: 'info', text: '已在本机保存核对过的公开地址' });
  };

  const renderBinanceCard = () => (
    <section className="apyx-card" aria-label="Binance STRCUSDT 对冲账户状态">
      <div className="apyx-card-head">
        <h3><ShieldCheck size={14} aria-hidden="true" /> Binance STRCUSDT 自动对冲账户</h3>
        <span className={`apyx-pill ${state.binance.l205BlockedReason ? 'err' : state.binance.configured ? 'ok' : 'warn'}`}>
          {state.binance.l205BlockedReason ? 'L205 冲突' : state.binance.configured ? '已就绪' : '未配置'}
        </span>
      </div>
      <dl className="apyx-kv-grid">
        <div><dt>复用 Binance 账户（oil）</dt><dd className="apyx-mono">{state.binance.configured ? `#${state.binance.accountId} (${state.binance.accountMode})` : '未配置'}</dd></div>
        <div><dt>对冲标的 / L205 状态</dt><dd>{state.binance.l205BlockedReason ? <span className="apyx-pill err">冲突：{state.binance.l205BlockedReason}</span> : <span className="apyx-pill ok">就绪 ({state.binance.symbol})</span>}</dd></div>
        <div><dt>STRCUSDT 步长 / 最小量</dt><dd className="num">{state.binance.rules ? `${state.binance.rules.qtyStep} / min ${state.binance.rules.minQty} ($${state.binance.rules.minNotional})` : '启动预检时读取'}</dd></div>
        <div><dt>STRCUSDT 实时盘口</dt><dd className="num">{state.binance.book ? `${state.binance.book.bid} / ${state.binance.book.ask} (${state.binance.book.spreadBps}bp)` : '—'}</dd></div>
      </dl>
    </section>
  );

  return <div className="apyx-body">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {w.error ? <Callout tone="error">钱包配置加载异常：{w.error}</Callout> : null}
    {w.onchainError ? <Callout tone="warning">主网 RPC 读取提示：{w.onchainError}</Callout> : null}
    {isVault && v?.error ? <Callout tone="error">Vault 合约状态异常：{v.error}</Callout> : null}
    {isVault && v && !v.ownerSeparationOk ? (
      <Callout tone="error">冷热分权警告：链上 Owner（或 pendingOwner）与 Operator 或 Vault 地址重合，实盘启动已被阻断。</Callout>
    ) : null}
    {isVault && v && !v.operatorMatches ? (
      <Callout tone="warning">链上 Operator 与本地 Operator 代理热钱包不一致，服务器签名将被合约拒绝。</Callout>
    ) : null}

    {/* 态 B：暂存待部署 / 部署确认中 → 全宽一键部署向导 */}
    {hasVaultSetup && !manualRecovery ? <>
      <ApyxVaultDeployWizard
        state={state}
        liveError={liveError}
        onRefresh={onRefresh}
        onExpired={onExpired}
        onCopy={copyTextSafe}
        onBound={rememberBinding}
        onManualBinding={openOriginalBinding}
        onNotice={setNotice}
      />
      {renderBinanceCard()}
    </> : !w.configured ? (
      /* 态 A：未配置 → 默认一键部署向导，旁留绑定已有金库与 EOA 兼容模式 */
      <>
        <section className="apyx-card" aria-label="以太坊主网金库一键部署与接入">
          <div className="apyx-card-head">
            <h3><KeyRound size={14} aria-hidden="true" /> 以太坊主网金库接入</h3>
            <span className="apyx-pill warn">尚未接入</span>
          </div>

          {manualRecovery ? <Callout tone="info">
            已核实交易 {manualRecovery.source.hash}，创建时 Owner {manualRecovery.source.owner}。请从自己的记录填写现在的冷钱包 Owner 与 Operator 密钥。
            <button type="button" className="apyx-seg-btn" onClick={() => { setManualRecovery(null); setEntryTab('deploy'); setOperatorPrivateKey(''); }}>返回原向导</button>
          </Callout> : <div className="apyx-tabs" role="tablist" aria-label="钱包接入方式选择">
            <button
              type="button"
              role="tab"
              aria-selected={entryTab === 'deploy'}
              className={`apyx-seg-btn${entryTab === 'deploy' ? ' active' : ''}`}
              onClick={() => { setEntryTab('deploy'); setNotice(null); }}
            >
              一键部署新金库（推荐）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={entryTab === 'bind'}
              className={`apyx-seg-btn${entryTab === 'bind' ? ' active' : ''}`}
              onClick={() => { setEntryTab('bind'); setNotice(null); }}
            >
              绑定已有金库
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={entryTab === 'eoa'}
              className={`apyx-seg-btn${entryTab === 'eoa' ? ' active' : ''}`}
              onClick={() => { setEntryTab('eoa'); setNotice(null); }}
            >
              传统 EOA 热钱包（兼容）
            </button>
          </div>}

          {entryTab === 'deploy' ? (
            <ApyxVaultDeployWizard
              state={state}
              liveError={liveError}
              onRefresh={onRefresh}
              onExpired={onExpired}
              onCopy={copyTextSafe}
              onBound={rememberBinding}
              onManualBinding={openOriginalBinding}
              onNotice={setNotice}
            />
          ) : entryTab === 'bind' ? (
            <div className="apyx-stack">
              {typeof window !== 'undefined' && insecurePage(window.location) ? (
                <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
              ) : null}
              <Callout tone="info">
                从自己的主网部署记录填写金库地址、创建交易哈希与冷钱包 Owner。旧版金库可接入以撤销授权和提取资金。
              </Callout>
              <div className="apyx-form-grid">
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-vault-addr">Vault 合约地址（已部署的 ApyxCowVault 主网地址）</label>
                  <input id="apyx-vault-addr" type="text" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-expected-owner">预期冷钱包 Owner 地址（必填）</label>
                  <input id="apyx-expected-owner" type="text" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-creation-hash">创建金库的主网交易哈希</label>
                  <input id="apyx-creation-hash" type="text" value={creationTxHash} onChange={e => setCreationTxHash(e.target.value)} placeholder="0x…" />
                  <label className="apyx-check"><input type="checkbox" checked={legacyRecovery} onChange={e => setLegacyRecovery(e.target.checked)} />旧版金库仅用于恢复，可省略创建哈希</label>
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-op-pk">Operator 代理热私钥（64 位 hex，绝不回显或入日志）</label>
                  <input id="apyx-op-pk" type="password" autoComplete="off" value={operatorPrivateKey} onChange={e => setOperatorPrivateKey(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-rpc-input">自定义主网 RPC（可选，留空走公共节点）</label>
                  <input id="apyx-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
                </div>
              </div>
              <div className="apyx-btn-row">
                <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet('vault')}>
                  保存并绑定已有金库
                </button>
              </div>
            </div>
          ) : (
            <div className="apyx-stack">
              {typeof window !== 'undefined' && insecurePage(window.location) ? (
                <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
              ) : null}
              <Callout tone="warning">
                <strong>高风险兼容模式：</strong>传统 EOA 模式会把持币钱包的明文私钥存放在服务器磁盘上。更推荐使用左侧「一键部署新金库」实现冷热彻底分权。
              </Callout>
              <div className="apyx-form-grid">
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-pk-input">EOA 热钱包私钥（64 位 hex，绝不回显或入日志）</label>
                  <input id="apyx-pk-input" type="password" autoComplete="off" value={privateKey} onChange={e => setPrivateKey(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-eoa-rpc-input">自定义主网 RPC（可选，留空走公共节点）</label>
                  <input id="apyx-eoa-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
                </div>
              </div>
              <div className="apyx-btn-row">
                <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet('eoa')}>
                  保存传统 EOA 热钱包
                </button>
              </div>
            </div>
          )}
        </section>
        {renderBinanceCard()}
      </>
    ) : isVault ? (
      /* 态 C：ERC-1271 代理金库已就绪 → 顶部极简 Owner 操作台 + 下方资产/护栏/节点/Binance/风控回执 */
      <>
        {!bindingMatches ? <section className="apyx-card" aria-label="核对本机金库地址">
          <div className="apyx-card-head"><h3>核对本机金库地址</h3></div>
          <p className="apyx-ref-foot">从自己的部署或钱包记录填写地址。本机核对后才能签名或导出交易。只撤权、暂停或提取时可留空 Operator。</p>
          <div className="apyx-form-grid">
            <div className="apyx-field"><label htmlFor="apyx-pin-vault">已知金库地址</label><input id="apyx-pin-vault" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" /></div>
            <div className="apyx-field"><label htmlFor="apyx-pin-owner">自己的冷钱包 Owner</label><input id="apyx-pin-owner" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" /></div>
            <div className="apyx-field"><label htmlFor="apyx-pin-op">已知 Operator 地址</label><input id="apyx-pin-op" value={pinOperator} onChange={e => setPinOperator(e.target.value)} placeholder="0x…" /></div>
          </div>
          <button type="button" className="button secondary" onClick={confirmBinding}>核对并保存本机地址</button>
        </section> : null}
        <ApyxVaultOwnerPanel
          key={JSON.stringify(binding)}
          binding={binding}
          liveError={liveError}
          state={state}
          onRefresh={onRefresh}
          onExpired={onExpired}
          onCopy={copyTextSafe}
        />

        <div className="apyx-grid-2">
          <section className="apyx-card" aria-label="Vault 金库链上状态与资产">
            <div className="apyx-card-head">
              <h3><KeyRound size={14} aria-hidden="true" /> 金库状态与资产余额</h3>
              <div className="apyx-pill-row">
                <span className={`apyx-pill ${v?.codeVerified ? 'ok' : 'err'}`}>
                  {v?.codeVerified ? '合约已核验' : v?.codeHashMismatch ? '字节码不匹配' : '未验证'}
                </span>
                <span className={`apyx-pill ${v?.operatorMatches ? 'ok' : 'err'}`}>
                  {v?.operatorMatches ? 'Operator 一致' : 'Operator 不一致'}
                </span>
                <span className="apyx-pill info">Epoch {v?.orderEpoch ?? '—'}</span>
              </div>
            </div>

            <dl className="apyx-kv-grid">
              <div>
                <dt>Vault 金库合约地址</dt>
                <dd className="apyx-mono apyx-inline-dd">
                  <span>{shortHex(w.vaultAddress, 10, 8)}</span>
                  {w.vaultAddress ? <>
                    <a href={etherscanAddressUrl(w.vaultAddress)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  </> : null}
                </dd>
              </div>
              <div>
                <dt>冷钱包 Owner（资金独占）</dt>
                <dd className="apyx-mono">
                  {v?.owner ? shortHex(v.owner, 10, 8) : '读取中…'}
                  {pendingOwnerVisible ? <small className="apyx-cell-sub apyx-num-warn">待接收 Owner：{shortHex(v?.pendingOwner, 8, 6)}</small> : null}
                </dd>
              </div>
              <div><dt>代理 Operator 热钱包</dt><dd className="apyx-mono">{shortHex(w.operatorAddress, 10, 8)}</dd></div>
              <div>
                <dt>合约 CR 预言机</dt>
                <dd className="num">
                  {v?.oracleCrRaw ? format1e8(v.oracleCrRaw, 6) : '—'}{' '}
                  <span className={`apyx-pill ${v?.oracleValid === true ? 'ok' : v?.oracleValid === false ? 'err' : 'warn'}`}>
                    {v?.oracleValid === true ? '有效' : v?.oracleValid === false ? '超限/过期' : '待核实'}
                  </span>
                </dd>
              </div>
              <div><dt>Vault USDC 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '读取中…'}</dd></div>
              <div><dt>Vault apxUSD 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
              <div><dt>USDC → CoW Relayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
              <div><dt>apxUSD → CoW Relayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
              <div><dt>Operator ETH Gas 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.ethWei, 18, 5)} ETH` : '读取中…'}</dd></div>
              <div><dt>主网 RPC 节点 / Nonce</dt><dd className="apyx-mono">{w.rpcHost}{oc ? ` · #${oc.nonce}` : ''}</dd></div>
            </dl>

            <details className="apyx-details">
              <summary>
                <ChevronDown size={14} aria-hidden="true" />
                <span>查看链上护栏明细、更换主网 RPC 或移除金库配置</span>
              </summary>
              <div className="apyx-details-body">
                <dl className="apyx-mini-kv">
                  <div><dt>最高买价 / 最小折价</dt><dd className="num">${format1e8(v?.ownerMaxBuyPriceRaw, 4)} / {v?.minBuyDiscountBps !== null && v?.minBuyDiscountBps !== undefined ? `${(v.minBuyDiscountBps / 100).toFixed(2)}%` : '—'}</dd></div>
                  <div><dt>CR 区间 / 陈旧上限</dt><dd className="num">{v?.minOracleCrRaw && v?.maxOracleCrRaw ? `${format1e8(v.minOracleCrRaw, 2)}~${format1e8(v.maxOracleCrRaw, 2)}` : '—'} / {v?.maxOracleStaleSec ?? '—'}s</dd></div>
                  <div><dt>卖单开关 / 最低卖价</dt><dd className="num">{v?.allowSellOrders ? `允许（≥ $${format1e8(v?.ownerMinSellPriceRaw, 4)}）` : '默认禁卖单'}</dd></div>
                  <div><dt>最长有效期 / 卖单 CR 比</dt><dd className="num">{v?.maxOrderDuration ?? '—'}s / {v?.minSellCrRatioBps !== null && v?.minSellCrRatioBps !== undefined ? `${(v.minSellCrRatioBps / 100).toFixed(2)}%` : '—'}</dd></div>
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
      /* 态 D：传统 EOA 兼容模式 */
      <div className="apyx-grid-2">
        <section className="apyx-card" aria-label="传统 EOA 主网热钱包">
          <div className="apyx-card-head">
            <h3><KeyRound size={14} aria-hidden="true" /> 以太坊主网 EOA 热钱包</h3>
            <div className="apyx-pill-row">
              <span className="apyx-pill warn">EOA 兼容模式</span>
              <span className="apyx-pill ok">已配置（0o600）</span>
            </div>
          </div>
          <dl className="apyx-kv-grid">
            <div><dt>EOA 热钱包地址</dt><dd className="apyx-mono">{w.address}</dd></div>
            <div><dt>主网 RPC 节点</dt><dd className="apyx-mono">{w.rpcHost}（{w.customRpc ? '自定义' : '公共默认'}）</dd></div>
            <div><dt>ETH Gas 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.ethWei, 18, 5)} ETH` : '读取中…'}</dd></div>
            <div><dt>最新区块 / Nonce</dt><dd className="num">{oc ? `#${oc.blockNumber} / ${oc.nonce}` : '—'}</dd></div>
            <div><dt>USDC 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
            <div><dt>apxUSD 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
            <div><dt>USDC → VaultRelayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
            <div><dt>apxUSD → VaultRelayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
          </dl>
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

        <section className="apyx-card" aria-label="EOA 有界授权与 Binance 对冲账户">
          <div className="apyx-card-head">
            <h3><ShieldCheck size={14} aria-hidden="true" /> GPv2VaultRelayer 授权 & Binance 对冲</h3>
          </div>
          <div className="apyx-subcard">
            <div className="apyx-field">
              <label htmlFor="apyx-app-usdc">USDC 授权上限（建议等于总仓位上限 ${state.config.maxTotalUsdc}）</label>
              <input id="apyx-app-usdc" type="text" value={usdcApproveAmt} onChange={e => setUsdcApproveAmt(e.target.value)} />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('USDC', usdcApproveAmt.trim())}>授权 USDC</button>
              <button type="button" className="button secondary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('USDC', '0')}>撤销 USDC 授权 (0)</button>
            </div>
          </div>
          <div className="apyx-subcard">
            <div className="apyx-field">
              <label htmlFor="apyx-app-apx">apxUSD 授权上限（用于回归退出卖单）</label>
              <input id="apyx-app-apx" type="text" value={apxApproveAmt} onChange={e => setApxApproveAmt(e.target.value)} />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('apxUSD', apxApproveAmt.trim())}>授权 apxUSD</button>
              <button type="button" className="button secondary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('apxUSD', '0')}>撤销 apxUSD 授权 (0)</button>
            </div>
          </div>
          <dl className="apyx-kv-grid">
            <div><dt>复用 Binance 账户（oil）</dt><dd className="apyx-mono">{state.binance.configured ? `#${state.binance.accountId} (${state.binance.accountMode})` : '未配置'}</dd></div>
            <div><dt>对冲标的 / L205 状态</dt><dd>{state.binance.l205BlockedReason ? <span className="apyx-pill err">冲突</span> : <span className="apyx-pill ok">就绪 ({state.binance.symbol})</span>}</dd></div>
          </dl>
        </section>
      </div>
    )}

    {/* Operator 链上风控交易回执（仅在 Vault 模式或有记录时展示） */}
    {(isVault || w.recentVaultTxs.length > 0) ? (
      <section className="apyx-card" aria-label="Vault Operator 链上风控交易记录">
        <div className="apyx-card-head">
          <h3>Vault Operator 链上风控交易回执（作废 / Epoch / 急停 · 按规范块哈希核实，L213）</h3>
          {w.pendingVaultTxs.length > 0 ? <span className="apyx-pill warn">在途 {w.pendingVaultTxs.length} 笔</span> : null}
        </div>
        <div className="table-wrap">
          <table className="data apyx-table apyx-exec-table">
            <thead>
              <tr>
                <th>时间 / TxHash</th>
                <th>风控动作</th>
                <th className="num">涉及订单</th>
                <th className="num">Nonce</th>
                <th>状态</th>
                <th className="num">规范区块 / 块哈希</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {w.recentVaultTxs.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>暂无 Operator 链上风控交易</TableEmpty></td></tr>
              ) : w.recentVaultTxs.map(tx => (
                <tr key={tx.txHash}>
                  <td>
                    <span className="apyx-mono">{shortHex(tx.txHash, 10, 6)}</span>
                    <small className="apyx-cell-sub">{fmtDateTime(tx.createdAt)}</small>
                  </td>
                  <td>{VAULT_TX_KIND_LABELS[tx.kind] ?? tx.kind}</td>
                  <td className="num">{tx.kind === 'invalidate_orders' ? `${tx.orderUids.length} 笔` : tx.kind === 'bump_epoch' ? '全部旧代次' : '整座金库'}</td>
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
          <h3>EOA 主网授权交易回执（按规范块哈希核实，L213）</h3>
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
