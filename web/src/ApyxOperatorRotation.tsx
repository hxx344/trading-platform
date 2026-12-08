import { useEffect, useId, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import type { FlashLoopStateView } from './apyx-flash-loop-form.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { sameApyxAddress } from './apyx-address.ts';
import { APYX_EXEC_BASE, insecurePage, isZeroEthAddress } from './apyx-exec-form.ts';
import { APYX_FLASH_LOOP_BASE } from './apyx-flash-loop-form.ts';
import { flBackendConflictReason, flBindingMatchesWallet, readFlashLoopBinding, saveFlashLoopBinding, type FlashLoopVaultBinding } from './apyx-flash-loop-binding.ts';
import { bindingMatchesWallet, readVaultBinding, saveVaultBinding, vaultBackendConflictReason, type VaultBinding } from './apyx-vault-binding.ts';
import { operatorAddressFromPrivateKey } from './apyx-vault-deploy.ts';
import { createReadOnlyJsonRpcProvider, discoverBrowserWallets, READONLY_MAINNET_RPC_PRESETS, type DiscoveredBrowserWallet, type Eip1193Provider } from './eth-browser-wallet.ts';
import { Callout } from './StateViews.tsx';

interface RotationConfig<P, S> {
  base: string;
  readPin(): P | null;
  savePin(pin: P): void;
  matches(pin: P, state: S): boolean;
  verified(pin: P, state: S): boolean;
  verifyChain(provider: Eip1193Provider, pin: P): Promise<{ onchainOperator: string; onchainPendingOwner: string }>;
}

export const cowRotation: RotationConfig<VaultBinding, ApyxExecStateView> = {
  base: APYX_EXEC_BASE,
  readPin: readVaultBinding,
  savePin: saveVaultBinding,
  matches: (pin, { wallet }) => wallet.configured && wallet.mode === 'vault' && sameApyxAddress(pin.owner, wallet.expectedOwner)
    && bindingMatchesWallet(pin, wallet),
  verified: (pin, { wallet }) => !vaultBackendConflictReason(wallet, pin) && !!wallet.vault?.operatorMatches
    && sameApyxAddress(pin.operator, wallet.vault.operator) && isZeroEthAddress(wallet.vault.pendingOwner ?? ''),
  verifyChain: async (provider, pin) => (await import('./apyx-vault-intent.ts')).verifyWalletVault(
    provider, pin, { vaultAddress: pin.vaultAddress, action: 'pause' }, null, { requireCurrentHead: true },
  ),
};

export const loopRotation: RotationConfig<FlashLoopVaultBinding, FlashLoopStateView> = {
  base: APYX_FLASH_LOOP_BASE,
  readPin: readFlashLoopBinding,
  savePin: saveFlashLoopBinding,
  matches: (pin, { wallet }) => wallet.configured && sameApyxAddress(pin.owner, wallet.expectedOwner) && flBindingMatchesWallet(pin, wallet),
  verified: (pin, { wallet }) => !flBackendConflictReason(wallet, pin) && !!wallet.onchain?.operatorMatches
    && sameApyxAddress(pin.operator, wallet.onchain.vaultState?.operator) && isZeroEthAddress(wallet.onchain.vaultState?.pendingOwner ?? ''),
  verifyChain: async (provider, pin) => {
    if (sameApyxAddress(pin.operator, pin.adapterAddress)) throw new Error('新 Operator 与本机固定的 PoolSwapAdapter 地址相同。');
    return (await import('./apyx-flash-loop-intent.ts')).verifyFlashLoopWalletVault(
      provider, pin, { vaultAddress: pin.vaultAddress, action: 'pause' }, null, { requireCurrentHead: true },
    );
  },
};

const refusals: Record<string, string> = {
  engine_busy: '请先停止执行、取消自动恢复，并等待当前核对完成。',
  unsettled_writes: '仍有待结清的订单、链上交易或对冲。',
  unsettled_position: '仍有未完成对冲、终局或归属核对的持仓。',
  operator_nonce_pending: '原 Operator 的主网交易仍待最终确认。',
  wallet_tx_unverified: '原 Operator 的历史交易尚待主网核实。',
  wallet_shared: '新 Operator 已被其他模块使用。',
  wallet_changed: '原钱包文件或绑定已改变，请重新核对。',
  operator_mismatch: '新私钥与链上任命的 Operator 不符。',
};

export function ApyxOperatorRotation<P extends { vaultAddress: string; owner: string; operator: string }, S extends { status: string }>({
  config, state, onPinSaved, onCommit, onExpired,
}: {
  config: RotationConfig<P, S>; state: S; onPinSaved: (pin: P) => void; onCommit?: (next: S) => void; onExpired: () => void;
}) {
  const dialog = useDialogGuard();
  const inputId = useId();
  const [key, setKey] = useState('');
  const [pendingPin, setPendingPin] = useState<{ old: P; operator: string } | null>(null);
  const [wallets, setWallets] = useState<DiscoveredBrowserWallet[]>([]);
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [notice, setNotice] = useState<{ text: string; ok?: boolean } | null>(null);
  useEffect(() => discoverBrowserWallets(setWallets), []);
  const sourceId = source || wallets[0]?.id || READONLY_MAINNET_RPC_PRESETS[0]!.url;
  const insecure = insecurePage(window.location);
  const stopped = state.status === 'stopped' || state.status === 'halted';

  async function rotate() {
    if (busyRef.current || insecure || (!pendingPin && !stopped)) return;
    const old = pendingPin?.old ?? config.readPin();
    const operator = pendingPin?.operator ?? operatorAddressFromPrivateKey(key);
    if (!old?.operator || !operator || [old.owner, old.operator, old.vaultAddress].some(a => sameApyxAddress(a, operator))) {
      setNotice({ text: '请先在本机固定原金库及 Operator，并录入独立的新 Operator 私钥。' });
      return;
    }
    const next = { ...old, operator };
    const previousPin = JSON.stringify(old);
    const expectedPin = JSON.stringify(next);
    function requireOriginalBinding() {
      const stored = JSON.stringify(config.readPin());
      if (!dialog.isAlive() || (stored !== previousPin && !(pendingPin && stored === expectedPin))) {
        throw new Error('本机金库绑定已变化，请重新核对。');
      }
    }
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      if (!config.matches(old, state) && !config.matches(next, state)) throw new Error('服务端金库身份与本机绑定不符。');
      if (!pendingPin) {
        const confirmed = await dialog.confirm(`金库 ${old.vaultAddress}\n原 Operator ${old.operator}\n新 Operator ${operator}\n核实冷钱包已在链上任命新 Operator 后，更新服务器热私钥和本机绑定。`, {
          title: '确认更换 Operator', confirmLabel: '核验并更换', cancelLabel: '取消',
        });
        if (!confirmed || !dialog.isAlive()) return;
      }
      requireOriginalBinding();
      const provider = wallets.find(w => w.id === sourceId)?.provider ?? createReadOnlyJsonRpcProvider(sourceId);
      const chain = await config.verifyChain(provider, next);
      if (!sameApyxAddress(chain.onchainOperator, operator) || !isZeroEthAddress(chain.onchainPendingOwner)) {
        throw new Error('独立节点未确认新 Operator，或金库仍在移交所有权。');
      }
      requireOriginalBinding();
      let current = await api<S>(`${config.base}/state`);
      requireOriginalBinding();
      if (!pendingPin && config.matches(old, current)) {
        if (current.status !== 'stopped' && current.status !== 'halted') throw new Error('请先停止执行再更换 Operator。');
        current = await api<S>(`${config.base}/wallet/rotate-operator`, {
          body: { confirmVault: old.vaultAddress, previousOperator: old.operator, operatorPrivateKey: key }, timeoutMs: 25_000,
        });
      }
      // 丢回包可在原固定身份下重新核对已生效的同一把新钥，严禁因服务端返回 200 直接改写本机身份。
      if (!dialog.isAlive()) return;
      if (!config.matches(next, current) || !config.verified(next, current)) throw new Error('服务端回报未通过新 Operator 和原金库身份核验。');
      setKey('');
      onCommit?.(current);
      const stored = JSON.stringify(config.readPin());
      if (stored === previousPin) config.savePin(next);
      else if (stored !== expectedPin) {
        setPendingPin({ old, operator });
        setNotice({ text: '服务器已更换 Operator，本机原绑定已变化。请核对后再保存。' });
        return;
      }
      if (JSON.stringify(config.readPin()) !== expectedPin) {
        setPendingPin({ old, operator });
        setNotice({ text: '服务器已更换 Operator，本机绑定未保存。请恢复浏览器存储后重试。' });
        return;
      }
      onPinSaved(next);
      setPendingPin(null);
      setNotice({ ok: true, text: '新 Operator 已核验，服务器与本机绑定已同步。' });
    } catch (error) {
      if (!dialog.isAlive()) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      const text = error instanceof ApiError ? (refusals[error.code ?? ''] ?? '服务端未确认换钥，请核对金库状态后重试。')
        : error instanceof Error ? error.message : '换钥未完成。';
      setNotice({ text });
    } finally {
      busyRef.current = false;
      if (dialog.isAlive()) setBusy(false);
    }
  }

  return <details className="apyx-details">
    <summary>更换已任命的 Operator</summary>
    <div className="apyx-details-body">
      <p className="apyx-help">请先停止执行，并用冷钱包完成链上任命。已终局且归属本库的持仓可保留。</p>
      <div className="apyx-field">
        <label>独立核验节点<select disabled={busy} value={sourceId} onChange={event => setSource(event.target.value)}>
          {wallets.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          {READONLY_MAINNET_RPC_PRESETS.map(r => <option key={r.url} value={r.url}>{r.label}</option>)}
        </select></label>
        <label htmlFor={inputId}>新 Operator 私钥</label>
        <input id={inputId} type="password" autoComplete="off" disabled={busy || insecure || !!pendingPin} value={key} onChange={event => setKey(event.target.value)} />
      </div>
      {insecure ? <Callout tone="warning">请通过加密连接或本机地址录入私钥。</Callout> : null}
      <button type="button" className="button secondary" disabled={busy || insecure || (!pendingPin && (!stopped || !key.trim()))} onClick={() => void rotate()}>
        {busy ? '核验中…' : pendingPin ? '重试保存本机绑定' : '核验并更换 Operator'}
      </button>
      {notice ? <Callout tone={notice.ok ? 'info' : 'error'}>{notice.text}</Callout> : null}
    </div>
  </details>;
}
