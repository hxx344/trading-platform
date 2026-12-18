// Apyx 循环贷本机 5 元组金库身份核对与纯本机应急恢复绑定卡片。
import { Callout } from '../StateViews.tsx';
import { FLASH_LOOP_CONTRACTS } from '../apyx-flash-loop-form.ts';
import { ProfileJsonFileButton } from '../apyx-vault-shared.tsx';
import type { FlashLoopConsoleController } from './useFlashLoopConsole.ts';

export function PinIdentitySection({ ctrl }: { ctrl: FlashLoopConsoleController }) {
  const {
    applyPinProfileJson,
    bindingMatches,
    bindingOperatorComplete,
    confirmBinding,
    pinAdapterAddr,
    pinAdapterCodeHash,
    pinCodeHash,
    pinMarketId,
    pinOperator,
    pinOwner,
    pinProfileText,
    pinVault,
    saveOfflineEmergencyBinding,
    setNotice,
    setPinAdapterAddr,
    setPinAdapterCodeHash,
    setPinCodeHash,
    setPinMarketId,
    setPinOperator,
    setPinOwner,
    setPinProfileText,
    setPinVault,
  } = ctrl;
  return (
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
  );
}
