// Apyx「热钱包与授权」页签（#/apyx/wallet，docs/apyx.md 第 6 & 8 节）。
// 未配置默认进入「绑定通用金库」（支持粘贴或导入私有合约仓离线导出的 profile.json），同时保留「传统 EOA 兼容模式」；
// 已就绪 Vault 展示本机身份核对（VaultBinding）、3 步检查清单、代码指纹/EIP-712 域核验状态与极简冷钱包 Owner 操作台。
import { ChevronDown, ExternalLink, KeyRound, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { APYX_DECIMALS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { ApyxVaultOwnerPanel } from './ApyxVaultOwnerPanel.tsx';
import {
  bindingMatchesWallet,
  clearVaultBinding,
  readVaultBinding,
  sameAddress,
  saveVaultBinding,
  type VaultBinding,
} from './apyx-vault-binding.ts';
import { confirmedDomainTrade, submitDomainTrade } from './domain-trade-requests.ts';
import { fmtDateTime } from './apyx-form.ts';
import {
  APYX_EXEC_BASE,
  etherscanAddressUrl,
  format1e8,
  formatRawToken,
  insecurePage,
  isNonZeroEthAddress,
  isValidExpectedCodeHashInput,
  isZeroEthAddress,
  parseVaultProfileJson,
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
  const profileFileRef = useRef<HTMLInputElement | null>(null);
  const pinProfileFileRef = useRef<HTMLInputElement | null>(null);

  // 未配置入口切换：默认「绑定通用金库」，旁留「传统 EOA 热钱包」
  const [entryTab, setEntryTab] = useState<VaultEntryTab>('bind');
  const [profileJsonInput, setProfileJsonInput] = useState('');
  const [vaultAddressInput, setVaultAddressInput] = useState('');
  const [expectedCodeHashInput, setExpectedCodeHashInput] = useState('');
  const [domainNameInput, setDomainNameInput] = useState('');
  const [domainVersionInput, setDomainVersionInput] = useState('1');
  const [operatorPrivateKey, setOperatorPrivateKey] = useState('');
  const [expectedOwnerInput, setExpectedOwnerInput] = useState('');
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
        ? '已从 profile.json 填入本机核对字段，请核对后点击「核对并保存本机身份」'
        : '已从 profile.json 填入合约地址、代码指纹、EIP-712 域与预期 Owner；请核对后在下方录入 Operator 代理热私钥并保存绑定',
    });
  };

  const handleProfileFileChange = async (file: File | null | undefined, forPin = false) => {
    if (!file) return;
    if (file.size > 64 * 1024) {
      setNotice({ tone: 'error', text: 'profile.json 文件过大（上限 64 KB）' });
      return;
    }
    try {
      const content = await file.text();
      applyProfileJson(content, forPin);
    } catch {
      setNotice({ tone: 'error', text: '读取本地 profile.json 文件失败' });
    }
  };

  const handleSetupWallet = async (mode: 'vault' | 'eoa') => {
    if (busyRef.current) return;
    const checked = validateWalletSetupDraft({
      mode,
      vaultAddress: vaultAddressInput,
      expectedCodeHash: expectedCodeHashInput,
      domainName: domainNameInput,
      domainVersion: domainVersionInput,
      operatorPrivateKey,
      expectedOwner: expectedOwnerInput,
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
      const pin: VaultBinding | null = payload.mode === 'vault'
        ? {
          vaultAddress: payload.vaultAddress,
          owner: payload.expectedOwner,
          operator: (await import('./apyx-vault-intent.ts')).operatorAddressFromKey(payload.operatorPrivateKey),
          expectedCodeHash: payload.expectedCodeHash,
          domainName: payload.domainName,
          domainVersion: payload.domainVersion,
        }
        : null;
      await api(`${APYX_EXEC_BASE}/wallet/setup`, {
        body: payload,
        timeoutMs: 25_000,
      });
      if (pin) rememberBinding(pin);
      setOperatorPrivateKey('');
      setPrivateKey('');
      setExpectedOwnerInput('');
      setVaultAddressInput('');
      setExpectedCodeHashInput('');
      setDomainNameInput('');
      setDomainVersionInput('1');
      setPinOperator('');
      setProfileJsonInput('');
      setRpcUrl('');
      setNotice({
        tone: 'info',
        text: payload.mode === 'vault'
          ? '已保存通用 ERC-1271 代理金库配置与 Operator 代理热私钥（0o600），资金与授权仍由冷钱包 Owner 独占'
          : '专用以太坊主网 EOA 热钱包已原子落盘（0o600）',
      });
      await onRefresh();
    } catch (error) {
      handleError(error, mode === 'vault' ? '绑定通用 ERC-1271 代理金库失败' : '录入热钱包失败');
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
  const pendingOwnerVisible = Boolean(v?.pendingOwner && !isZeroEthAddress(v.pendingOwner));
  const bindingMatches = bindingMatchesWallet(binding, w);
  const bindingOperatorComplete = Boolean(binding && sameAddress(binding.operator, w.operatorAddress));
  const needsBindingConfirm = !bindingMatches || !bindingOperatorComplete;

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
    const cleanHash = expectedCodeHashInput.trim().toLowerCase();
    const cleanDomainName = domainNameInput.trim();
    const cleanDomainVer = domainVersionInput.trim();
    const cleanOp = pinOperator.trim();
    if (
      !sameAddress(vaultAddressInput, w.vaultAddress)
      || !sameAddress(expectedOwnerInput, expectedOwner)
      || !isValidExpectedCodeHashInput(cleanHash)
      || cleanHash !== (w.expectedCodeHash ?? '').toLowerCase()
      || cleanDomainName !== (w.domainName ?? '')
      || cleanDomainVer !== (w.domainVersion ?? '')
      || (cleanOp && (!isNonZeroEthAddress(cleanOp) || !sameAddress(cleanOp, w.operatorAddress)))
    ) {
      setNotice({ tone: 'error', text: '输入的金库地址、冷钱包 Owner、Operator、代码指纹或 EIP-712 域与当前金库记录不一致' });
      return;
    }
    rememberBinding({
      vaultAddress: vaultAddressInput.trim(),
      owner: expectedOwnerInput.trim(),
      operator: cleanOp,
      expectedCodeHash: cleanHash,
      domainName: cleanDomainName,
      domainVersion: cleanDomainVer,
    });
    setNotice({
      tone: 'info',
      text: cleanOp
        ? '已在本机保存核对过的金库公开身份（地址、代码指纹与自定义 EIP-712 域）'
        : '已保存仅恢复模式的本机金库身份（未固定 Operator，已开放撤权/停机/提资；补填 Operator 后可解锁入金与授权）',
    });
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

    {!w.configured ? (
      /* 态 A：未配置 → 默认绑定私有离线部署的通用金库，旁留传统 EOA 兼容模式 */
      <>
        <section className="apyx-card" aria-label="以太坊主网金库接入">
          <div className="apyx-card-head">
            <h3><KeyRound size={14} aria-hidden="true" /> 以太坊主网金库接入</h3>
            <span className="apyx-pill warn">尚未接入</span>
          </div>

          <div className="apyx-tabs" role="tablist" aria-label="钱包接入方式选择">
            <button
              type="button"
              role="tab"
              aria-selected={entryTab === 'bind'}
              className={`apyx-seg-btn${entryTab === 'bind' ? ' active' : ''}`}
              onClick={() => { setEntryTab('bind'); setNotice(null); }}
            >
              绑定通用金库（推荐）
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
          </div>

          {entryTab === 'bind' ? (
            <div className="apyx-stack">
              {typeof window !== 'undefined' && insecurePage(window.location) ? (
                <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
              ) : null}
              <Callout tone="info">
                公开仓库不内置任何部署字节码或业务合约源码。请先在私有合约仓离线部署通用金库并导出 <code>profile.json</code>，在此一键导入后核对冷钱包 Owner 并填入 Operator 代理热私钥即可绑定。
              </Callout>

              <div className="apyx-subcard" aria-label="导入 profile.json">
                <div className="apyx-subcard-head">
                  <h3>快速导入 profile.json（零私钥）</h3>
                  <div className="apyx-btn-row">
                    <input
                      ref={profileFileRef}
                      type="file"
                      accept=".json,application/json"
                      className="visually-hidden"
                      onChange={e => {
                        void handleProfileFileChange(e.target.files?.[0], false);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() => profileFileRef.current?.click()}
                    >
                      <Upload size={14} aria-hidden="true" /> 选择本地 profile.json
                    </button>
                  </div>
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-profile-json">或直接粘贴私有合约仓导出的 profile.json 内容</label>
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
                  <label htmlFor="apyx-vault-addr">Vault 金库合约地址（以太坊主网已部署地址）</label>
                  <input id="apyx-vault-addr" type="text" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-expected-owner">预期冷钱包 Owner 地址（必填，录入时链上强核验）</label>
                  <input id="apyx-expected-owner" type="text" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-vault-codehash">预期代码指纹 expectedCodeHash（keccak256(eth_getCode)）</label>
                  <input id="apyx-vault-codehash" type="text" value={expectedCodeHashInput} onChange={e => setExpectedCodeHashInput(e.target.value)} placeholder="0x…（64 位十六进制）" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-vault-domain-name">EIP-712 域名 domainName</label>
                  <input id="apyx-vault-domain-name" type="text" value={domainNameInput} onChange={e => setDomainNameInput(e.target.value)} placeholder="与部署参数完全一致" />
                </div>
                <div className="apyx-field">
                  <label htmlFor="apyx-vault-domain-ver">EIP-712 版本 domainVersion</label>
                  <input id="apyx-vault-domain-ver" type="text" value={domainVersionInput} onChange={e => setDomainVersionInput(e.target.value)} placeholder="1" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-op-pk">Operator 代理热私钥（64 位 hex，绝不回显或入日志）</label>
                  <input id="apyx-op-pk" type="password" autoComplete="off" value={operatorPrivateKey} onChange={e => setOperatorPrivateKey(e.target.value)} placeholder="0x…" />
                </div>
                <div className="apyx-field apyx-field-span-2">
                  <label htmlFor="apyx-rpc-input">自定义主网 RPC（可选，留空走公共节点）</label>
                  <input id="apyx-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
                </div>
              </div>
              <div className="apyx-btn-row">
                <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet('vault')}>
                  核验链上状态并绑定金库
                </button>
              </div>
            </div>
          ) : (
            <div className="apyx-stack">
              {typeof window !== 'undefined' && insecurePage(window.location) ? (
                <Callout tone="warning">当前为非本机且非 Tailscale 的明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
              ) : null}
              <Callout tone="warning">
                <strong>高风险兼容模式：</strong>传统 EOA 模式会把持币钱包的明文私钥存放在服务器磁盘上。更推荐使用左侧「绑定通用金库」实现冷热彻底分权。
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
      /* 态 B：ERC-1271 通用代理金库已就绪 → 本机核对卡片 + 极简 Owner 操作台 + 资产/指纹/护栏/节点/Binance/风控回执 */
      <>
        {needsBindingConfirm ? (
          <section className="apyx-card" aria-label="核对本机金库身份">
            <div className="apyx-card-head">
              <h3>核对本机金库身份（防服务端篡改）</h3>
              <div className="apyx-btn-row">
                <input
                  ref={pinProfileFileRef}
                  type="file"
                  accept=".json,application/json"
                  className="visually-hidden"
                  onChange={e => {
                    void handleProfileFileChange(e.target.files?.[0], true);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => pinProfileFileRef.current?.click()}
                >
                  <Upload size={14} aria-hidden="true" /> 从 profile.json 导入核对
                </button>
              </div>
            </div>
            {bindingMatches && !bindingOperatorComplete ? (
              <Callout tone="warning">
                当前本机身份处于仅恢复模式（未固定 Operator），已允许撤权、暂停与提取；如需入金、新增授权、解除暂停或启动实盘，请在此补填已知 Operator 地址并保存。
              </Callout>
            ) : null}
            <p className="apyx-ref-foot">
              请从自己的私有仓 <code>profile.json</code> 或部署记录填入公开身份。本机核对后才能签名、入金或导出交易；只做撤权、暂停或提取等恢复操作时可留空 Operator。
            </p>
            <div className="apyx-field">
              <label htmlFor="apyx-pin-profile-json">快速粘贴 profile.json（可选）</label>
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
              <div className="apyx-field"><label htmlFor="apyx-pin-vault">已知金库地址</label><input id="apyx-pin-vault" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-owner">自己的冷钱包 Owner</label><input id="apyx-pin-owner" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-op">已知 Operator 地址（恢复模式可留空）</label><input id="apyx-pin-op" value={pinOperator} onChange={e => setPinOperator(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-codehash">预期代码指纹 expectedCodeHash</label><input id="apyx-pin-codehash" value={expectedCodeHashInput} onChange={e => setExpectedCodeHashInput(e.target.value)} placeholder="0x…" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-dname">EIP-712 domainName</label><input id="apyx-pin-dname" value={domainNameInput} onChange={e => setDomainNameInput(e.target.value)} placeholder="与部署参数一致" /></div>
              <div className="apyx-field"><label htmlFor="apyx-pin-dver">EIP-712 domainVersion</label><input id="apyx-pin-dver" value={domainVersionInput} onChange={e => setDomainVersionInput(e.target.value)} placeholder="1" /></div>
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" onClick={confirmBinding}>核对并保存本机身份</button>
            </div>
          </section>
        ) : null}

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
                <dt>Vault 金库合约地址</dt>
                <dd className="apyx-mono apyx-inline-dd">
                  <span>{shortHex(w.vaultAddress, 10, 8)}</span>
                  {w.vaultAddress ? (
                    <a href={etherscanAddressUrl(w.vaultAddress)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  ) : null}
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
                <dt>代码指纹 / EIP-712 域</dt>
                <dd className="apyx-mono">
                  {shortHex(w.expectedCodeHash, 10, 6)}
                  <small className="apyx-cell-sub">{w.domainName ?? '—'} v{w.domainVersion ?? '—'}</small>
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
                <span>查看链上静态护栏明细、更换主网 RPC 或移除金库配置</span>
              </summary>
              <div className="apyx-details-body">
                <dl className="apyx-mini-kv">
                  <div><dt>静态最高买价</dt><dd className="num">{v?.maxBuyPriceRaw ? `$${format1e8(v.maxBuyPriceRaw, 4)}` : '—'}</dd></div>
                  <div><dt>静态最低卖价</dt><dd className="num">{v?.minSellPriceRaw ? `$${format1e8(v.minSellPriceRaw, 4)}` : '—'}</dd></div>
                  <div><dt>卖单开关</dt><dd className="num">{v?.allowSellOrders ? '允许平仓卖单' : '默认禁卖单'}</dd></div>
                  <div><dt>订单最长有效期</dt><dd className="num">{v?.maxOrderDuration ?? '—'}s</dd></div>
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
      /* 态 C：传统 EOA 兼容模式 */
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
