// Apyx「热钱包与授权」页签（#/apyx/wallet，docs/apyx.md 第 6 节 & Vault 冷热分权）。
// 支持 ERC-1271 代理金库（推荐冷热分权，资金与授权由冷钱包 Owner 独占）与传统 EOA 兼容模式；
// 提供纯只读「冷钱包 Owner / Safe 操作 Calldata 生成器」与 Operator 链上风控交易回执（L213）。
import { ChevronDown, Copy, KeyRound, Lock, ShieldCheck, Terminal, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import type { VaultOwnerCalldataReply } from '../../src/apyx/wallet.ts';
import { APYX_DECIMALS, APYX_CONTRACTS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { confirmedDomainTrade, submitDomainTrade } from './domain-trade-requests.ts';
import { fmtDateTime } from './apyx-form.ts';
import {
  APYX_EXEC_BASE,
  buildOwnerCalldataRequest,
  DEFAULT_VAULT_GUARD_DRAFT,
  format1e8,
  formatOwnerCalldataPayloadJson,
  formatRawToken,
  guardDraftFromVaultState,
  isZeroEthAddress,
  shortHex,
  TX_STATUS_LABELS,
  TX_STATUS_TONES,
  validateWalletSetupDraft,
  VAULT_OWNER_ACTIONS,
  VAULT_TX_KIND_LABELS,
  type VaultGuardDraft,
  type VaultOwnerActionId,
  type VaultOwnerCalldataDraft,
  type WalletSetupMode,
} from './apyx-exec-form.ts';
import { Callout, TableEmpty } from './StateViews.tsx';

export interface ApyxWalletTabProps {
  state: ApyxExecStateView;
  onRefresh: () => Promise<void>;
  onExpired: () => void;
}

const isInsecureRemoteHttp = (): boolean =>
  typeof window !== 'undefined'
  && window.location.protocol === 'http:'
  && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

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

export function ApyxWalletTab({ state, onRefresh, onExpired }: ApyxWalletTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;

  // 录入状态（未配置时默认推荐 ERC-1271 代理金库模式）
  const [setupMode, setSetupMode] = useState<WalletSetupMode>('vault');
  const [vaultAddressInput, setVaultAddressInput] = useState('');
  const [operatorPrivateKey, setOperatorPrivateKey] = useState('');
  const [expectedOwnerInput, setExpectedOwnerInput] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [rpcUrl, setRpcUrl] = useState('');
  const [newRpcUrl, setNewRpcUrl] = useState('');

  // EOA 模式有界授权输入
  const [usdcApproveAmt, setUsdcApproveAmt] = useState(() => String(state.config.maxTotalUsdc));
  const [apxApproveAmt, setApxApproveAmt] = useState(() => String(Math.ceil(state.config.maxTotalUsdc * 1.25)));

  // Owner / Safe Calldata 生成器状态
  const [callDraft, setCallDraft] = useState<VaultOwnerCalldataDraft>(() => ({
    action: state.wallet.mode === 'vault' ? 'approveRelayer' : 'deploy',
    vaultAddress: state.wallet.vaultAddress ?? '',
    owner: state.wallet.vault?.owner ?? '',
    operator: state.wallet.operatorAddress ?? '',
    newOperator: '',
    newOwner: '',
    token: 'USDC',
    approveAmount: String(state.config.maxTotalUsdc),
    tokenAddress: APYX_CONTRACTS.usdc,
    to: state.wallet.vault?.owner ?? '',
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    guard: guardDraftFromVaultState(state.wallet.vault),
  }));
  const [callReply, setCallReply] = useState<VaultOwnerCalldataReply | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [callBusy, setCallBusy] = useState(false);
  const [copiedTag, setCopiedTag] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const setBusySync = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);

  // Vault 地址或链上状态初次就绪时，仅在用户尚未填写对应地址时自动填充
  useEffect(() => {
    const vAddr = state.wallet.vaultAddress ?? '';
    const opAddr = state.wallet.operatorAddress ?? '';
    const ownerAddr = state.wallet.vault?.owner ?? '';
    setCallDraft(prev => ({
      ...prev,
      vaultAddress: prev.vaultAddress || vAddr,
      operator: prev.operator || opAddr,
      owner: prev.owner || ownerAddr,
      to: prev.to || ownerAddr,
    }));
  }, [state.wallet.vaultAddress, state.wallet.operatorAddress, state.wallet.vault?.owner]);

  const handleError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const handleSetupWallet = async () => {
    if (busyRef.current) return;
    const checked = validateWalletSetupDraft({
      mode: setupMode,
      vaultAddress: vaultAddressInput,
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
      await api(`${APYX_EXEC_BASE}/wallet/setup`, {
        body: checked.payload,
        timeoutMs: 25_000,
      });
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
      handleError(error, setupMode === 'vault' ? '录入 ERC-1271 代理金库失败' : '录入热钱包失败');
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
    const isVault = stateRef.current.wallet.mode === 'vault';
    const ok = await dialog.confirm(
      isVault
        ? `确认从服务器磁盘移除 Vault 代理金库配置（金库 ${tradeAddr}）并删除本地 Operator 热私钥？\n（Vault 合约与链上 USDC/apxUSD 资产不受影响；若有需要请自行保留 Operator 私钥备份）`
        : `确认从服务器磁盘彻底删除热钱包 ${tradeAddr}？\n（删除后私钥不可恢复，请确保已自行备份；链上资产与已有授权不会自动撤销）`,
      { title: isVault ? '移除金库配置' : '移除热钱包', confirmLabel: '确认移除', cancelLabel: '取消', tone: 'danger' },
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
      setNotice({ tone: 'info', text: isVault ? 'Vault 代理配置与本地 Operator 私钥已从磁盘移除' : '热钱包已从磁盘删除' });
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

  const handleGenerateOwnerCalldata = async () => {
    if (callBusy) return;
    setCallError(null);
    setCopiedTag(null);
    const req = buildOwnerCalldataRequest(callDraft);
    if (!req.ok) {
      setCallError(req.error);
      return;
    }
    setCallBusy(true);
    try {
      const reply = await api<VaultOwnerCalldataReply>(`${APYX_EXEC_BASE}/vault/owner-calldata`, {
        body: req.body,
        timeoutMs: 15_000,
      });
      setCallReply(reply);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setCallError(error instanceof Error ? error.message : '生成 Owner Calldata 失败');
    } finally {
      setCallBusy(false);
    }
  };

  const handleCopy = async (tag: string, text: string) => {
    const ok = await copyTextSafe(text);
    setCopiedTag(ok ? tag : `${tag}-fail`);
  };

  const w = state.wallet;
  const oc = w.onchain;
  const v = w.vault;
  const isVault = w.configured && w.mode === 'vault';
  const showGuardFields = callDraft.action === 'deploy' || callDraft.action === 'setGuardConfig';
  const pendingOwnerVisible = Boolean(v?.pendingOwner && !isZeroEthAddress(v.pendingOwner));

  const updateGuard = (patch: Partial<VaultGuardDraft>) => {
    setCallDraft(prev => ({ ...prev, guard: { ...prev.guard, ...patch } }));
  };

  const renderCalldataGenerator = () => (
    <section className="apyx-card" aria-label="冷钱包 Owner / Safe 操作 Calldata 生成器">
      <div className="apyx-card-head">
        <h3><Terminal size={14} aria-hidden="true" /> 冷钱包 Owner / Safe 操作 Calldata 生成器</h3>
        <span className="apyx-pill info">纯只读离线编码 · 不索取 Owner 私钥</span>
      </div>
      <Callout tone="info">
        所有管理操作（部署金库、Relayer 授权/撤销、修改链上护栏、更换 Operator、解除锁定、资金提取与 Owner 移交）均须由<strong>冷钱包 Owner（硬件钱包 / Safe 多签）</strong>在链上签署广播，服务器绝不索取或接触 Owner 私钥。
      </Callout>

      <div className="apyx-form-grid">
        <div className="apyx-field apyx-field-span-2">
          <label htmlFor="apyx-call-action">Owner 链上操作</label>
          <select
            id="apyx-call-action"
            value={callDraft.action}
            onChange={e => {
              const next = e.target.value as VaultOwnerActionId;
              setCallDraft(prev => ({
                ...prev,
                action: next,
                ...(next === 'setGuardConfig' && v ? { guard: guardDraftFromVaultState(v) } : {}),
              }));
              setCallReply(null);
              setCallError(null);
              setCopiedTag(null);
            }}
          >
            {VAULT_OWNER_ACTIONS.map(item => (
              <option key={item.id} value={item.id}>{item.label}</option>
            ))}
          </select>
        </div>

        {callDraft.action !== 'deploy' ? (
          <div className="apyx-field">
            <label htmlFor="apyx-call-vault">Vault 金库合约地址</label>
            <input
              id="apyx-call-vault"
              type="text"
              value={callDraft.vaultAddress}
              onChange={e => setCallDraft(prev => ({ ...prev, vaultAddress: e.target.value }))}
              placeholder="0x…"
            />
          </div>
        ) : null}

        {callDraft.action === 'deploy' ? <>
          <div className="apyx-field">
            <label htmlFor="apyx-call-owner">冷钱包 Owner 地址（不可为零地址）</label>
            <input
              id="apyx-call-owner"
              type="text"
              value={callDraft.owner}
              onChange={e => setCallDraft(prev => ({ ...prev, owner: e.target.value }))}
              placeholder="0x…（硬件钱包或 Safe 地址）"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-call-op">代理 Operator 热钱包地址（可填零地址暂不启用）</label>
            <input
              id="apyx-call-op"
              type="text"
              value={callDraft.operator}
              onChange={e => setCallDraft(prev => ({ ...prev, operator: e.target.value }))}
              placeholder="0x…"
            />
          </div>
        </> : null}

        {callDraft.action === 'approveRelayer' ? <>
          <div className="apyx-field">
            <label htmlFor="apyx-call-token">授权代币（仅限 USDC / apxUSD）</label>
            <select
              id="apyx-call-token"
              value={callDraft.token}
              onChange={e => setCallDraft(prev => ({ ...prev, token: e.target.value as 'USDC' | 'apxUSD' }))}
            >
              <option value="USDC">USDC</option>
              <option value="apxUSD">apxUSD</option>
            </select>
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-call-approve-amt">授权额度（代币数量，0 = 撤销）</label>
            <input
              id="apyx-call-approve-amt"
              type="text"
              value={callDraft.approveAmount}
              onChange={e => setCallDraft(prev => ({ ...prev, approveAmount: e.target.value }))}
              placeholder="5000"
            />
          </div>
        </> : null}

        {callDraft.action === 'setOperator' ? (
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="apyx-call-newop">新 Operator 地址（填 0x000…0 可立即吊销热钱包签单权）</label>
            <input
              id="apyx-call-newop"
              type="text"
              value={callDraft.newOperator}
              onChange={e => setCallDraft(prev => ({ ...prev, newOperator: e.target.value }))}
              placeholder="0x…"
            />
          </div>
        ) : null}

        {callDraft.action === 'transferOwnership' ? (
          <div className="apyx-field apyx-field-span-2">
            <label htmlFor="apyx-call-newowner">新冷钱包 Owner 地址（两步移交，须新 Owner 调 acceptOwnership）</label>
            <input
              id="apyx-call-newowner"
              type="text"
              value={callDraft.newOwner}
              onChange={e => setCallDraft(prev => ({ ...prev, newOwner: e.target.value }))}
              placeholder="0x…"
            />
          </div>
        ) : null}

        {(callDraft.action === 'withdrawToken' || callDraft.action === 'rescueERC20') ? <>
          <div className="apyx-field">
            <label htmlFor="apyx-call-tokenaddr">代币合约地址</label>
            <input
              id="apyx-call-tokenaddr"
              type="text"
              value={callDraft.tokenAddress}
              onChange={e => setCallDraft(prev => ({ ...prev, tokenAddress: e.target.value }))}
              placeholder="0x…"
            />
            <div className="apyx-preset-row">
              <button type="button" className="apyx-seg-btn" onClick={() => setCallDraft(prev => ({ ...prev, tokenAddress: APYX_CONTRACTS.usdc }))}>
                填入 USDC
              </button>
              <button type="button" className="apyx-seg-btn" onClick={() => setCallDraft(prev => ({ ...prev, tokenAddress: APYX_CONTRACTS.apxUsd }))}>
                填入 apxUSD
              </button>
            </div>
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-call-to">接收地址 to</label>
            <input
              id="apyx-call-to"
              type="text"
              value={callDraft.to}
              onChange={e => setCallDraft(prev => ({ ...prev, to: e.target.value }))}
              placeholder="0x…"
            />
          </div>
          {callDraft.action === 'withdrawToken' ? (
            <div className="apyx-field">
              <label htmlFor="apyx-call-amtraw">最小单位数量 amountRaw（USDC 6 位 / apxUSD 18 位）</label>
              <input
                id="apyx-call-amtraw"
                type="text"
                value={callDraft.amountRaw}
                onChange={e => setCallDraft(prev => ({ ...prev, amountRaw: e.target.value }))}
                placeholder="1000000000"
              />
            </div>
          ) : null}
        </> : null}

        {callDraft.action === 'withdrawETH' ? <>
          <div className="apyx-field">
            <label htmlFor="apyx-call-eth-to">接收地址 to</label>
            <input
              id="apyx-call-eth-to"
              type="text"
              value={callDraft.to}
              onChange={e => setCallDraft(prev => ({ ...prev, to: e.target.value }))}
              placeholder="0x…"
            />
          </div>
          <div className="apyx-field">
            <label htmlFor="apyx-call-eth-wei">提取数量（wei）</label>
            <input
              id="apyx-call-eth-wei"
              type="text"
              value={callDraft.amountWei}
              onChange={e => setCallDraft(prev => ({ ...prev, amountWei: e.target.value }))}
              placeholder="100000000000000000"
            />
          </div>
        </> : null}
      </div>

      {showGuardFields ? (
        <div className="apyx-subcard">
          <div className="apyx-subcard-head">
            <h3>链上护栏参数 GuardConfig（合约硬拦截）</h3>
            <div className="apyx-btn-row">
              {v ? (
                <button type="button" className="button secondary" onClick={() => setCallDraft(prev => ({ ...prev, guard: guardDraftFromVaultState(v) }))}>
                  载入当前链上护栏
                </button>
              ) : null}
              <button type="button" className="button secondary" onClick={() => setCallDraft(prev => ({ ...prev, guard: { ...DEFAULT_VAULT_GUARD_DRAFT } }))}>
                恢复默认护栏
              </button>
            </div>
          </div>
          <div className="apyx-form-grid">
            <div className="apyx-field"><label htmlFor="apyx-guard-maxbuy">Owner 最高买价（USD，如 0.92）</label><input id="apyx-guard-maxbuy" type="text" value={callDraft.guard.ownerMaxBuyPrice} onChange={e => updateGuard({ ownerMaxBuyPrice: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-guard-mindisc">相对 CR 最小折价（bps，800 = 8%）</label><input id="apyx-guard-mindisc" type="text" value={callDraft.guard.minBuyDiscountBps} onChange={e => updateGuard({ minBuyDiscountBps: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-guard-maxdur">订单最长有效期（60–600s）</label><input id="apyx-guard-maxdur" type="text" value={callDraft.guard.maxOrderDuration} onChange={e => updateGuard({ maxOrderDuration: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-guard-mincr">预言机 CR 下限（如 0.80）</label><input id="apyx-guard-mincr" type="text" value={callDraft.guard.minOracleCr} onChange={e => updateGuard({ minOracleCr: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-guard-maxcr">预言机 CR 上限（如 1.00）</label><input id="apyx-guard-maxcr" type="text" value={callDraft.guard.maxOracleCr} onChange={e => updateGuard({ maxOracleCr: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-guard-stale">预言机陈旧上限（秒，默认 604800）</label><input id="apyx-guard-stale" type="text" value={callDraft.guard.maxOracleStaleSec} onChange={e => updateGuard({ maxOracleStaleSec: e.target.value })} /></div>
            <div className="apyx-field">
              <label>卖单开关（apxUSD → USDC）</label>
              <label className="apyx-check">
                <input type="checkbox" checked={callDraft.guard.allowSellOrders} onChange={e => updateGuard({ allowSellOrders: e.target.checked })} />
                <span>允许 Vault 签发退出卖单</span>
              </label>
            </div>
            <div className="apyx-field"><label htmlFor="apyx-guard-minsell">Owner 最低卖价（USD，如 0.94，须严格高于买单硬顶）</label><input id="apyx-guard-minsell" type="text" value={callDraft.guard.ownerMinSellPrice} onChange={e => updateGuard({ ownerMinSellPrice: e.target.value })} /></div>
            <div className="apyx-field"><label htmlFor="apyx-guard-sellratio">卖单相对 CR 最低比例（bps）</label><input id="apyx-guard-sellratio" type="text" value={callDraft.guard.minSellCrRatioBps} onChange={e => updateGuard({ minSellCrRatioBps: e.target.value })} /></div>
          </div>
        </div>
      ) : null}

      {callError ? <Callout tone="error">{callError}</Callout> : null}

      <div className="apyx-btn-row">
        <button type="button" className="button primary" disabled={callBusy} onClick={() => void handleGenerateOwnerCalldata()}>
          {callBusy ? '生成中…' : '生成 Owner / Safe Calldata'}
        </button>
        {callReply ? <>
          <button type="button" className="button secondary" onClick={() => void handleCopy('data', callReply.data)}>
            <Copy size={14} aria-hidden="true" /> {copiedTag === 'data' ? '已复制 data' : '复制 data'}
          </button>
          <button type="button" className="button secondary" onClick={() => void handleCopy('json', formatOwnerCalldataPayloadJson(callReply))}>
            <Copy size={14} aria-hidden="true" /> {copiedTag === 'json' ? '已复制载荷 JSON' : '复制 { to, value, data, summary }'}
          </button>
        </> : null}
      </div>

      {copiedTag?.endsWith('-fail') ? (
        <p className="apyx-ref-foot apyx-num-warn">浏览器剪切板受限，请手动选中下方十六进制数据复制。</p>
      ) : null}

      {callReply ? (
        <div className="apyx-subcard" aria-label="生成的 Owner 交易载荷">
          <div className="apyx-subcard-head">
            <h3>{callReply.method}</h3>
            <span className="apyx-pill ok">chainId = 1</span>
          </div>
          {callReply.warnings.map((warn, idx) => (
            <Callout key={idx} tone="warning">{warn}</Callout>
          ))}
          <dl className="apyx-kv-grid">
            <div><dt>目标合约 (to)</dt><dd className="apyx-mono">{callReply.to ?? 'null（合约部署交易）'}</dd></div>
            <div><dt>附带 ETH (value)</dt><dd className="apyx-mono">{callReply.value}</dd></div>
          </dl>
          <p className="apyx-ref-foot"><strong>操作摘要 (summary)：</strong>{callReply.description}</p>
          <pre className="apyx-code-block">{callReply.data}</pre>
          <p className="apyx-ref-foot">请使用冷钱包硬件设备或 Safe Transaction Builder 核对上方目标合约与摘要后签署广播。</p>
        </div>
      ) : null}
    </section>
  );

  return <div className="apyx-body">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {w.error ? <Callout tone="error">钱包配置加载异常：{w.error}</Callout> : null}
    {w.onchainError ? <Callout tone="warning">主网 RPC 读取提示：{w.onchainError}</Callout> : null}
    {isVault && v?.error ? <Callout tone="error">Vault 合约状态异常：{v.error}</Callout> : null}
    {isVault && v?.paused ? (
      <Callout tone="error">
        <strong>ApyxCowVault 当前已链上锁定（paused = true）！</strong>CoW Swap 全部 ERC-1271 签名已被合约拒绝，必须由冷钱包 Owner 在链上调用 <code>unpause()</code> 才能恢复。
      </Callout>
    ) : null}
    {isVault && v && !v.ownerSeparationOk ? (
      <Callout tone="error">冷热分权警告：链上 Owner（或 pendingOwner）与 Operator 或 Vault 地址重合，实盘启动已被阻断。</Callout>
    ) : null}
    {isVault && v && !v.operatorMatches ? (
      <Callout tone="warning">链上 Operator 与本地 Operator 代理热钱包不一致，服务器签名将被合约拒绝。</Callout>
    ) : null}

    <div className="apyx-grid-2">
      <section className="apyx-card" aria-label="以太坊主网钱包与代理金库">
        <div className="apyx-card-head">
          <h3><KeyRound size={14} aria-hidden="true" /> 以太坊主网签名与金库</h3>
          <div className="apyx-pill-row">
            {w.configured ? (
              <span className={`apyx-pill ${isVault ? 'info' : 'warn'}`}>
                {isVault ? 'ERC-1271 代理金库（冷热分权）' : 'EOA 兼容模式'}
              </span>
            ) : null}
            <span className={`apyx-pill ${w.configured ? 'ok' : 'warn'}`}>
              {w.configured ? '已配置（0o600）' : '未录入'}
            </span>
          </div>
        </div>

        {!w.configured ? <>
          <div className="apyx-tabs" role="tablist" aria-label="钱包接入模式选择">
            <button
              type="button"
              role="tab"
              aria-selected={setupMode === 'vault'}
              className={`apyx-seg-btn${setupMode === 'vault' ? ' active' : ''}`}
              onClick={() => { setSetupMode('vault'); setNotice(null); }}
            >
              ERC-1271 代理金库（推荐 · 冷热分权）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={setupMode === 'eoa'}
              className={`apyx-seg-btn${setupMode === 'eoa' ? ' active' : ''}`}
              onClick={() => { setSetupMode('eoa'); setNotice(null); }}
            >
              传统 EOA 热钱包（兼容模式）
            </button>
          </div>

          {isInsecureRemoteHttp() ? (
            <Callout tone="warning">当前为非本机明文 HTTP 访问，建议通过 HTTPS、Tailscale 或本机隧道录入私钥。</Callout>
          ) : null}

          {setupMode === 'vault' ? <>
            <Callout tone="info">
              <strong>冷热分权架构：</strong>服务器<strong>只存 Operator 代理热私钥</strong>（仅用于签名受限 CoW 订单与链上作废/急停）；USDC / apxUSD 资金与 Relayer 授权权限完全留在冷钱包 Owner 控制的 <code>ApyxCowVault</code> 合约上，服务器绝不索取 Owner 私钥。
            </Callout>
            <div className="apyx-field">
              <label htmlFor="apyx-vault-addr">Vault 合约地址（已部署的 ApyxCowVault 主网地址）</label>
              <input id="apyx-vault-addr" type="text" value={vaultAddressInput} onChange={e => setVaultAddressInput(e.target.value)} placeholder="0x…" />
            </div>
            <div className="apyx-field">
              <label htmlFor="apyx-op-pk">Operator 代理热私钥（64 位 hex，绝不回显或入日志）</label>
              <input id="apyx-op-pk" type="password" autoComplete="off" value={operatorPrivateKey} onChange={e => setOperatorPrivateKey(e.target.value)} placeholder="0x…" />
            </div>
            <div className="apyx-field">
              <label htmlFor="apyx-expected-owner">预期冷钱包 Owner 地址（可选，录入时链上核验防填错）</label>
              <input id="apyx-expected-owner" type="text" value={expectedOwnerInput} onChange={e => setExpectedOwnerInput(e.target.value)} placeholder="0x…（留空跳过预设比对）" />
            </div>
            <div className="apyx-field">
              <label htmlFor="apyx-rpc-input">自定义主网 RPC（可选，留空走公共节点；实盘建议自备 https 节点）</label>
              <input id="apyx-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet()}>
                保存 ERC-1271 代理金库配置
              </button>
            </div>
          </> : <>
            <Callout tone="warning">
              <strong>高风险兼容模式：</strong>传统 EOA 模式将把资金所在地址的明文私钥保存在服务器磁盘上。强烈建议优先部署并接入上方的「ERC-1271 代理金库」实现冷热分权。
            </Callout>
            <p className="apyx-ref-foot">
              安全硬锁：仅用于以太坊主网（chainId=1）签名 <code>USDC ↔ apxUSD</code> CoW 限价单与授权官方 <code>GPv2VaultRelayer</code>，收款地址锁死为本钱包自身，且严格禁止与 ASTER / MEV 共用私钥。
            </p>
            <div className="apyx-field">
              <label htmlFor="apyx-pk-input">EOA 热钱包私钥（64 位 hex，绝不回显或入日志）</label>
              <input id="apyx-pk-input" type="password" autoComplete="off" value={privateKey} onChange={e => setPrivateKey(e.target.value)} placeholder="0x…" />
            </div>
            <div className="apyx-field">
              <label htmlFor="apyx-rpc-input">自定义主网 RPC（可选，留空走公共节点；实盘建议自备 https 节点）</label>
              <input id="apyx-rpc-input" type="text" value={rpcUrl} onChange={e => setRpcUrl(e.target.value)} placeholder="https://eth-mainnet.g.alchemy.com/v2/..." />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" disabled={busy} onClick={() => void handleSetupWallet()}>
                保存传统 EOA 热钱包
              </button>
            </div>
          </>}
        </> : isVault ? <>
          <div className="apyx-pill-row">
            <span className={`apyx-pill ${v?.codeVerified ? 'ok' : 'err'}`}>
              {v?.codeVerified ? '合约字节码已核验' : v?.codeHashMismatch ? '字节码不匹配' : '未验证合约代码'}
            </span>
            <span className={`apyx-pill ${v?.operatorMatches ? 'ok' : 'err'}`}>
              {v?.operatorMatches ? '链上/本地 Operator 一致' : 'Operator 不一致'}
            </span>
            <span className={`apyx-pill ${v?.paused === false ? 'ok' : v?.paused === true ? 'err' : 'muted'}`}>
              {v?.paused === true ? '链上锁定 (paused=true)' : v?.paused === false ? '开放签名 (paused=false)' : '暂停态待读'}
            </span>
            <span className="apyx-pill info">orderEpoch {v?.orderEpoch ?? '—'}</span>
          </div>

          <dl className="apyx-kv-grid">
            <div><dt>Vault 金库地址（CoW 交易主体）</dt><dd className="apyx-mono">{w.vaultAddress ?? w.address}</dd></div>
            <div>
              <dt>冷钱包 Owner（资金与授权独占）</dt>
              <dd className="apyx-mono">
                {v?.owner ?? '读取中…'}
                {pendingOwnerVisible ? <small className="apyx-cell-sub apyx-num-warn">待接收 Owner：{v?.pendingOwner}</small> : null}
              </dd>
            </div>
            <div><dt>本地代理 Operator</dt><dd className="apyx-mono">{w.operatorAddress ?? '—'}</dd></div>
            <div><dt>链上 Operator</dt><dd className="apyx-mono">{v?.operator ? (isZeroEthAddress(v.operator) ? '未设置（零地址）' : v.operator) : '—'}</dd></div>
            <div><dt>主网 RPC 节点</dt><dd className="apyx-mono">{w.rpcHost}（{w.customRpc ? '自定义' : '公共默认'}）</dd></div>
            <div>
              <dt>合约 CR 预言机状态</dt>
              <dd className="num">
                {v?.oracleCrRaw ? format1e8(v.oracleCrRaw, 8) : '—'}{' '}
                <span className={`apyx-pill ${v?.oracleValid === true ? 'ok' : v?.oracleValid === false ? 'err' : 'warn'}`}>
                  {v?.oracleValid === true ? '有效' : v?.oracleValid === false ? '无效/超限/过期' : '待核实'}
                </span>
              </dd>
            </div>
          </dl>

          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>Vault 金库持有资产与 GPv2VaultRelayer 授权</h3>
              <span className="apyx-pill muted">托管于合约</span>
            </div>
            <dl className="apyx-mini-kv">
              <div><dt>Vault USDC 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcBalanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '读取中…'}</dd></div>
              <div><dt>Vault apxUSD 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.apxBalanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
              <div><dt>USDC → VaultRelayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.usdcAllowanceRaw, APYX_DECIMALS.usdc, 2)} USDC` : '—'}</dd></div>
              <div><dt>apxUSD → VaultRelayer 授权</dt><dd className="num">{oc ? `${formatRawToken(oc.apxAllowanceRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD` : '—'}</dd></div>
            </dl>
          </div>

          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>Operator 代理热钱包 Gas 维度（不持有交易资产）</h3>
              <span className="apyx-pill muted">仅付撤单/急停 Gas</span>
            </div>
            <dl className="apyx-mini-kv">
              <div><dt>Operator ETH Gas 余额</dt><dd className="num">{oc ? `${formatRawToken(oc.ethWei, 18, 5)} ETH` : '读取中…'}</dd></div>
              <div><dt>最新区块 / Operator Nonce</dt><dd className="num">{oc ? `#${oc.blockNumber} / ${oc.nonce}` : '—'}</dd></div>
            </dl>
          </div>

          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>Vault 链上护栏参数（ApyxCowVault GuardConfig）</h3>
              <span className="apyx-pill muted">{v?.allowSellOrders ? '允许卖单' : '默认禁卖单'}</span>
            </div>
            <dl className="apyx-mini-kv">
              <div><dt>ownerMaxBuyPrice（最高买价）</dt><dd className="num">${format1e8(v?.ownerMaxBuyPriceRaw, 8)}</dd></div>
              <div><dt>minBuyDiscountBps（最小折价）</dt><dd className="num">{v?.minBuyDiscountBps !== null && v?.minBuyDiscountBps !== undefined ? `${v.minBuyDiscountBps} bps (${(v.minBuyDiscountBps / 100).toFixed(2)}%)` : '—'}</dd></div>
              <div><dt>CR 区间 (min ~ max)</dt><dd className="num">{v?.minOracleCrRaw && v?.maxOracleCrRaw ? `${format1e8(v.minOracleCrRaw, 8)} ~ ${format1e8(v.maxOracleCrRaw, 8)}` : '—'}</dd></div>
              <div><dt>maxOracleStaleSec / maxOrderDuration</dt><dd className="num">{v?.maxOracleStaleSec ?? '—'}s / {v?.maxOrderDuration ?? '—'}s</dd></div>
              <div><dt>ownerMinSellPrice（最低卖价）</dt><dd className="num">${format1e8(v?.ownerMinSellPriceRaw, 8)}</dd></div>
              <div><dt>minSellCrRatioBps（卖单最低 CR 比）</dt><dd className="num">{v?.minSellCrRatioBps !== null && v?.minSellCrRatioBps !== undefined ? `${v.minSellCrRatioBps} bps (${(v.minSellCrRatioBps / 100).toFixed(2)}%)` : '—'}</dd></div>
            </dl>
          </div>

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
        </> : <>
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
        </>}
      </section>

      <section className="apyx-card" aria-label="CoW VaultRelayer 有界授权与 Binance 对冲账户">
        <div className="apyx-card-head">
          <h3><ShieldCheck size={14} aria-hidden="true" /> GPv2VaultRelayer 授权 & Binance STRCUSDT 就绪</h3>
        </div>
        <p className="apyx-ref-foot">
          唯一允许授权的合约：<code>GPv2VaultRelayer = {COW_CONTRACTS.vaultRelayer}</code>。挂买单前须授权 USDC；平仓卖出前须授权 apxUSD。绝不发起无限授权。
        </p>

        {isVault ? (
          <div className="apyx-subcard" aria-label="Vault 授权边界说明">
            <div className="apyx-subcard-head">
              <h3><Lock size={14} aria-hidden="true" /> Vault 模式下授权由冷钱包 Owner 独占管理</h3>
              <span className="apyx-pill ok">热钱包已隔离</span>
            </div>
            <Callout tone="info">
              Vault 模式下授权由冷钱包 Owner 独占管理，服务器热钱包<strong>完全禁用</strong>链上 <code>approve</code> 交易。请使用下方「冷钱包 Owner / Safe 操作 Calldata 生成器」选择 <code>approveRelayer</code> 或 <code>revokeRelayerApprovals</code> 生成离线交易载荷，并由硬件钱包 / Safe 签署广播。
            </Callout>
          </div>
        ) : !w.configured && setupMode === 'vault' ? (
          <div className="apyx-subcard" aria-label="Vault 接入前准备">
            <div className="apyx-subcard-head">
              <h3>ERC-1271 代理金库接入步骤</h3>
              <span className="apyx-pill info">冷热分权</span>
            </div>
            <ol className="apyx-list">
              <li>在下方「Calldata 生成器」选择 <code>deploy</code>，填入冷钱包 Owner 地址、专用 Operator 地址及护栏参数，由硬件钱包 / Safe 上链部署 <code>ApyxCowVault</code>；</li>
              <li>用冷钱包向已部署的 Vault 合约转入交易资金（<code>USDC</code>），并生成 <code>approveRelayer</code> Calldata 授权有界 <code>USDC</code> 额度给 <code>GPv2VaultRelayer</code>；</li>
              <li>在左侧录入部署好的 <code>Vault 合约地址</code> 与 <code>Operator 代理热私钥</code>（Operator 仅需少量 ETH 作撤单/急停 Gas）。</li>
            </ol>
          </div>
        ) : <>
          <div className="apyx-subcard">
            <div className="apyx-field">
              <label htmlFor="apyx-app-usdc">USDC 授权上限（建议等于总仓位上限 ${state.config.maxTotalUsdc}）</label>
              <input id="apyx-app-usdc" type="text" value={usdcApproveAmt} onChange={e => setUsdcApproveAmt(e.target.value)} />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('USDC', usdcApproveAmt.trim())}>
                授权 USDC
              </button>
              <button type="button" className="button secondary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('USDC', '0')}>
                撤销 USDC 授权 (0)
              </button>
            </div>
          </div>

          <div className="apyx-subcard">
            <div className="apyx-field">
              <label htmlFor="apyx-app-apx">apxUSD 授权上限（用于回归退出卖单）</label>
              <input id="apyx-app-apx" type="text" value={apxApproveAmt} onChange={e => setApxApproveAmt(e.target.value)} />
            </div>
            <div className="apyx-btn-row">
              <button type="button" className="button primary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('apxUSD', apxApproveAmt.trim())}>
                授权 apxUSD
              </button>
              <button type="button" className="button secondary" disabled={busy || !w.configured || !w.approveSupported} onClick={() => void handleApprove('apxUSD', '0')}>
                撤销 apxUSD 授权 (0)
              </button>
            </div>
          </div>
        </>}

        <dl className="apyx-kv-grid">
          <div><dt>复用 Binance 账户（oil）</dt><dd className="apyx-mono">{state.binance.configured ? `#${state.binance.accountId} (${state.binance.accountMode})` : '未配置'}</dd></div>
          <div><dt>对冲标的 / L205 状态</dt><dd>{state.binance.l205BlockedReason ? <span className="apyx-pill err">冲突</span> : <span className="apyx-pill ok">就绪 ({state.binance.symbol})</span>}</dd></div>
          <div><dt>STRCUSDT 步长 / 最小量</dt><dd className="num">{state.binance.rules ? `${state.binance.rules.qtyStep} / min ${state.binance.rules.minQty} ($${state.binance.rules.minNotional})` : '启动预检时读取'}</dd></div>
          <div><dt>STRCUSDT 实时盘口</dt><dd className="num">{state.binance.book ? `${state.binance.book.bid} / ${state.binance.book.ask} (${state.binance.book.spreadBps}bp)` : '—'}</dd></div>
        </dl>
      </section>
    </div>

    {(isVault || (!w.configured && setupMode === 'vault')) ? renderCalldataGenerator() : (
      <details className="apyx-details">
        <summary>
          <ChevronDown size={15} aria-hidden="true" />
          <span>展开「冷钱包 Owner / Safe 操作 Calldata 生成器」（迁移或部署 ERC-1271 代理金库）</span>
        </summary>
        <div className="apyx-details-body">
          {renderCalldataGenerator()}
        </div>
      </details>
    )}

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

    {(!isVault || w.recentApproves.length > 0) ? (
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
