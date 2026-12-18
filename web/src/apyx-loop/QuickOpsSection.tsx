// Apyx 循环贷高频冷钱包快捷操作卡（入金、提币、路由白名单、危机逃生、提押、本金预算）与离线 Safe 导出抽屉。
import { ArrowDownToLine, ArrowUpFromLine, Copy, Download, Lock, Route, Send, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Callout } from '../StateViews.tsx';
import { downloadJsonFile } from '../apyx-browser-utils.ts';
import { parseDecimalToScaledString } from '../apyx-exec-form.ts';
import { CURVE_ROUTER_NG_ADDRESS, FLASH_LOOP_CONTRACTS, OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS, formatFlashLoopCalldataJson, formatRawToken, rawToString, shortHex } from '../apyx-flash-loop-form.ts';
import type { FlashLoopQuickWithdrawAsset } from '../apyx-flash-loop-form.ts';
import { SafeCalldataExportDrawer, WalletSafeActionRow } from '../apyx-vault-shared.tsx';
import { DeLoopSimulationNotice } from './shared.tsx';
import type { FlashLoopConsoleController } from './useFlashLoopConsole.ts';

export function QuickOpsSection({ ctrl }: { ctrl: FlashLoopConsoleController }) {
  const {
    adapterAllowed,
    budgetAddDelta,
    budgetNewTarget,
    busy,
    canSignDeposit,
    canSignOwner,
    closeQuoteSelected,
    colWithdrawAllMax,
    colWithdrawApy,
    colWithdrawTo,
    copiedTag,
    curveNgAllowed,
    deLoopBlocker,
    depositAmount,
    effectiveBudgetRaw,
    effectiveLoanDecimals,
    effectiveLoanSymbol,
    effectivePositionBorrowShares,
    effectivePositionCollateral,
    effectivePositionExists,
    escapeAckLowOracleFloor,
    escapeDeadlineBlock,
    escapeDecodeState,
    escapeLowFloorAck,
    escapeLowFloorBlocked,
    escapeMinUsdc,
    escapeOracleFloor,
    escapeOraclePreview,
    escapeRepayShares,
    escapeRouterAddr,
    escapeRouterData,
    escapeRouterUnknown,
    escapeWithdrawApy,
    exportPreview,
    exportedCall,
    exportedPreview,
    fundingError,
    handleCopyTag,
    handleImportCloseQuote,
    handleQuickAddBudget,
    handleQuickDeposit,
    handleQuickEscapeDeLoop,
    handleQuickSetBudget,
    handleQuickSetRouter,
    handleQuickWithdraw,
    handleQuickWithdrawCollateral,
    indepState,
    independentSnap,
    invalidateQuick,
    oc,
    ownerBtnTip,
    pdAllowed,
    pinnedAdapterAddr,
    ps,
    psAllowed,
    quickDraftSeq,
    recoveryError,
    safeJsonExport,
    serverAdapterAddr,
    setBudgetAddDelta,
    setBudgetNewTarget,
    setColWithdrawAllMax,
    setColWithdrawApy,
    setColWithdrawTo,
    setDepositAmount,
    setEscapeAckLowOracleFloor,
    setEscapeDeadlineBlock,
    setEscapeDecodeState,
    setEscapeMinUsdc,
    setEscapeRepayShares,
    setEscapeRouterAddr,
    setEscapeRouterData,
    setEscapeWithdrawApy,
    setExportedPreview,
    setNotice,
    setWithdrawAll,
    setWithdrawAmount,
    setWithdrawAsset,
    setWithdrawTo,
    state,
    unpauseError,
    unpinnedServerAdapter,
    withdrawAll,
    withdrawAmount,
    withdrawAsset,
    withdrawTo,
  } = ctrl;
  return <>
    <div className="apyx-quick-grid">
      {/* 卡 1：向金库转入借出资产本金（USDC 或 apxUSD） */}
      <div className="apyx-subcard">
        <div className="apyx-subcard-head">
          <h3><ArrowDownToLine size={14} aria-hidden="true" /> 转入 {effectiveLoanSymbol}</h3>
          <span className="apyx-pill muted">余额 {formatRawToken(rawToString(ps?.loanBalance), effectiveLoanDecimals, 2)}</span>
        </div>
        <div className="apyx-field">
          <label>转入数量（{effectiveLoanSymbol}）</label>
          <input type="text" value={depositAmount} onChange={e => { setDepositAmount(e.target.value); invalidateQuick(); }} placeholder="例如 2000" />
        </div>
        <WalletSafeActionRow
          walletDisabled={busy !== null || !canSignDeposit}
          walletTitle={fundingError ?? (!canSignDeposit ? '请连接以太坊主网钱包并完成本机身份核对' : undefined)}
          onWallet={() => handleQuickDeposit('wallet')}
          safeDisabled={busy !== null || Boolean(fundingError)}
          safeTitle={fundingError ?? undefined}
          onSafe={() => handleQuickDeposit('safe')}
        />
      </div>

      {/* 卡 2：提取金库代币 / ETH */}
      <div className="apyx-subcard">
        <div className="apyx-subcard-head">
          <h3><ArrowUpFromLine size={14} aria-hidden="true" /> 提取金库代币 / ETH</h3>
          <span className="apyx-pill info">仅 Owner</span>
        </div>
        <div className="apyx-fl-inline-2">
          <div className="apyx-field">
            <label>资产</label>
            <select value={withdrawAsset} onChange={e => { setWithdrawAsset(e.target.value as FlashLoopQuickWithdrawAsset); invalidateQuick(); }}>
              <option value="USDC">USDC</option>
              <option value="apyUSD">apyUSD</option>
              <option value="apxUSD">apxUSD</option>
              <option value="ETH">ETH</option>
            </select>
          </div>
          <label className="apyx-check">
            <input type="checkbox" checked={withdrawAll} onChange={e => { setWithdrawAll(e.target.checked); invalidateQuick(); }} />
            <span>提取全部</span>
          </label>
        </div>
        {!withdrawAll ? (
          <div className="apyx-field">
            <label>提取数量（{withdrawAsset}）</label>
            <input type="text" value={withdrawAmount} onChange={e => { setWithdrawAmount(e.target.value); invalidateQuick(); }} placeholder="输入十进制数量" />
          </div>
        ) : null}
        <div className="apyx-field">
          <label>接收地址（默认冷钱包 Owner）</label>
          <input type="text" value={withdrawTo} onChange={e => { setWithdrawTo(e.target.value); invalidateQuick(); }} placeholder="0x…" />
        </div>
        <WalletSafeActionRow
          walletDisabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
          walletTitle={ownerBtnTip}
          onWallet={() => void handleQuickWithdraw('wallet')}
          safeDisabled={busy !== null || Boolean(recoveryError)}
          safeTitle={recoveryError ?? undefined}
          onSafe={() => void handleQuickWithdraw('safe')}
        />
      </div>

      {/* 卡 3：外部路由器白名单独立开关 setRouter(router, allowed)（P2-7：无论后端回显什么状态，始终保留独立禁用按钮） */}
      <div className="apyx-subcard">
        <div className="apyx-subcard-head">
          <h3><Route size={14} aria-hidden="true" /> 路由器白名单</h3>
          <span className="apyx-pill muted">setRouter</span>
        </div>
        <div className="apyx-stack">
          {unpinnedServerAdapter && serverAdapterAddr ? (
            <Callout tone="warning">
              安全拦截：后端回报了未在本机固定代码指纹的 Adapter 地址（<code>{shortHex(serverAdapterAddr, 10, 6)}</code>），已禁止自动标为 PoolSwapAdapter 开放一键启用；如需使用请在「重设本机核对」中成对固定 <code>adapterAddress</code> 与 <code>adapterCodeHash</code>。
            </Callout>
          ) : null}
          {([
            { id: 'ps', label: 'ParaSwap V6.2', addr: FLASH_LOOP_CONTRACTS.paraswapV62, allowed: psAllowed },
            { id: 'pd', label: 'Pendle Router V4', addr: FLASH_LOOP_CONTRACTS.pendleV4, allowed: pdAllowed },
            { id: 'cg', label: 'Curve Router NG', addr: CURVE_ROUTER_NG_ADDRESS, allowed: curveNgAllowed },
            ...(pinnedAdapterAddr ? [{ id: 'ad', label: `PoolSwapAdapter（${shortHex(pinnedAdapterAddr, 6, 4)}）`, addr: pinnedAdapterAddr, allowed: adapterAllowed }] : []),
          ]).map(item => (
            <div key={item.id} className="apyx-stack">
              <div className="apyx-inline-dd">
                <span>{item.label}</span>
                <span className={`apyx-pill ${item.allowed === true ? 'ok' : 'warn'}`}>
                  {item.allowed === true ? '白名单已开' : item.allowed === false ? '未启用' : '状态未知'}
                </span>
              </div>
              <div className="apyx-btn-row">
                <button type="button" className="button secondary" disabled={busy !== null || !canSignOwner || Boolean(recoveryError)} title={ownerBtnTip} onClick={() => handleQuickSetRouter(item, false, 'wallet')}>
                  <Send size={13} aria-hidden="true" /> 禁用（熔断）
                </button>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null || Boolean(recoveryError)} title={recoveryError ?? undefined} onClick={() => handleQuickSetRouter(item, false, 'safe')}>
                  Safe 禁用
                </button>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null || !canSignOwner || Boolean(unpauseError)} title={unpauseError ?? ownerBtnTip} onClick={() => handleQuickSetRouter(item, true, 'wallet')}>
                  直签启用
                </button>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null || Boolean(unpauseError)} title={unpauseError ?? undefined} onClick={() => handleQuickSetRouter(item, true, 'safe')}>
                  Safe 启用
                </button>
              </div>
            </div>
          ))}
        </div>
        <p className="apyx-ref-foot">金库只能调用白名单内的路由器；禁用按钮始终常驻，状态未知或后端异常时仍可一键禁用。</p>
      </div>

      {/* 卡 4：冷钱包危机逃生 ownerDeLoop（P0-1：禁止盲签、本地白名单解码、eth_call 预演、禁 0 下限） */}
      <div className="apyx-subcard apyx-danger-zone">
        <div className="apyx-subcard-head">
          <h3><ShieldAlert size={14} aria-hidden="true" /> 危机逃生 ownerDeLoop</h3>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="apyx-seg-btn"
              disabled={!effectivePositionExists || (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n)}
              title={!effectivePositionExists ? '尚未读到链上金库仓位，请刷新状态或点击上方从独立节点读取' : (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n ? '当前金库链上无抵押且无借债（空仓）' : undefined)}
              onClick={() => {
                if (!effectivePositionExists || (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n)) return;
                setEscapeRepayShares(effectivePositionBorrowShares.toString());
                setEscapeWithdrawApy(formatRawToken(effectivePositionCollateral.toString(), 18, 18));
                const headBlock = independentSnap?.blockNumber ?? oc?.blockNumber ?? state.lastBlockNumber;
                setEscapeDeadlineBlock(headBlock && headBlock > 0 ? String(headBlock + 15) : '');
                setEscapeAckLowOracleFloor(false);
                invalidateQuick();
              }}
            >
              带入全仓
            </button>
            {closeQuoteSelected ? (
              <button
                type="button"
                className="apyx-seg-btn"
                onClick={() => void handleImportCloseQuote()}
              >
                核验并带入最新平仓报价
              </button>
            ) : null}
          </div>
        </div>
        {escapeRouterUnknown ? (
          <Callout tone="error">
            高危拒载：当前路由地址 <code>{escapeRouterAddr}</code> 不在浏览器本地白名单解码清单内，已禁止签发 ownerDeLoop！
          </Callout>
        ) : null}
        {escapeDecodeState.status === 'error' && escapeDecodeState.error ? (
          <Callout tone="error">{escapeDecodeState.error}</Callout>
        ) : escapeDecodeState.status === 'ok' && escapeDecodeState.summary ? (
          <Callout tone={escapeDecodeState.intermediateHopsVerified && escapeDecodeState.zeroFeeSplitProven ? 'info' : 'warning'}>
            <div className="apyx-stack">
              <strong>
                {escapeDecodeState.intermediateHopsVerified && escapeDecodeState.zeroFeeSplitProven
                  ? '本地白名单解码已通过（全部中间池命中白名单）：'
                  : '⚠️ 本地解码仅证明收款人与起止代币（中间跳与内部费率未证明）：'}
              </strong>
              <span>{escapeDecodeState.summary} · keccak256 {shortHex(escapeDecodeState.dataHash, 10, 6)}</span>
              {escapeDecodeState.provenChecks && escapeDecodeState.provenChecks.length > 0 ? (
                <small className="apyx-ref-foot">已证：{escapeDecodeState.provenChecks.join('、')}</small>
              ) : null}
              {escapeDecodeState.unprovenAspects && escapeDecodeState.unprovenAspects.length > 0 ? (
                <small className="apyx-ref-foot">未证：{escapeDecodeState.unprovenAspects.join('；')}</small>
              ) : null}
              {escapeDecodeState.unknownPools && escapeDecodeState.unknownPools.length > 0 ? (
                <small className="apyx-ref-foot">非白名单中间池/执行器：{escapeDecodeState.unknownPools.join('、')}</small>
              ) : null}
            </div>
          </Callout>
        ) : null}
        {escapeOraclePreview ? (
          <Callout tone={escapeOracleFloor?.belowSafeFloor ? 'error' : 'info'}>
            <div className="apyx-stack">
              <div className="apyx-inline-dd">
                <span>
                  <strong>独立节点预言机参考产出：</strong>
                  {formatRawToken(escapeOraclePreview.oracleReferenceLoanOutRaw.toString(), effectiveLoanDecimals, 4)} {effectiveLoanSymbol}
                  （{(OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS / 100).toFixed(0)}% 安全底线 {formatRawToken(escapeOraclePreview.safeFloorLoanOutRaw.toString(), effectiveLoanDecimals, 4)} {effectiveLoanSymbol}）
                </span>
                <button
                  type="button"
                  className="apyx-seg-btn"
                  onClick={() => {
                    setEscapeMinUsdc(formatRawToken(escapeOraclePreview.safeFloorLoanOutRaw.toString(), effectiveLoanDecimals, effectiveLoanDecimals));
                    setEscapeAckLowOracleFloor(false);
                    invalidateQuick();
                  }}
                >
                  按 {(OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS / 100).toFixed(0)}% 底线填入
                </button>
              </div>
              {escapeOracleFloor ? (
                <span>
                  {escapeOracleFloor.belowSafeFloor
                    ? `⚠️ 高危：当前 minLoanOut 仅为独立预言机的 ${(escapeOracleFloor.minOutToOracleBps / 100).toFixed(2)}%（折价 ${escapeOracleFloor.discountVsOraclePct.toFixed(2)}%），低于 ${(escapeOracleFloor.safeFloorRatioBps / 100).toFixed(2)}% 安全底线，差价可能遭三明治/MEV 吞噬！`
                    : `当前 minLoanOut 占独立预言机 ${(escapeOracleFloor.minOutToOracleBps / 100).toFixed(2)}%（较预言机${escapeOracleFloor.discountVsOraclePct >= 0 ? `折价 ${escapeOracleFloor.discountVsOraclePct.toFixed(2)}%` : `溢价 ${(-escapeOracleFloor.discountVsOraclePct).toFixed(2)}%`}），高于安全底线。`}
                </span>
              ) : null}
            </div>
          </Callout>
        ) : (
          <p className="apyx-ref-foot">
            尚未加载独立节点预言机快照：点击上方刷新可即时对照 {(OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS / 100).toFixed(0)}% 预言机参考底线；签发与导出前也会自动经独立节点强制核验。
          </p>
        )}
        <div className="apyx-fl-inline-2">
          <div className="apyx-field">
            <label>撤出抵押 apyUSD</label>
            <input type="text" value={escapeWithdrawApy} onChange={e => { setEscapeWithdrawApy(e.target.value); setEscapeAckLowOracleFloor(false); invalidateQuick(); }} placeholder="例 1000" />
          </div>
          <div className="apyx-field">
            <label>最低收回 {effectiveLoanSymbol}（严格 &gt; 0，防三明治掏空）</label>
            <input type="text" value={escapeMinUsdc} onChange={e => { setEscapeMinUsdc(e.target.value); setEscapeAckLowOracleFloor(false); invalidateQuick(); }} placeholder={`须严格大于 0（${effectiveLoanSymbol}）`} />
          </div>
        </div>
        <div className="apyx-fl-inline-2">
          <div className="apyx-field">
            <label>还债份额 borrowShares（0 = 零还债仅撤押）</label>
            <input type="text" value={escapeRepayShares} onChange={e => { setEscapeRepayShares(e.target.value); invalidateQuick(); }} placeholder="点「带入全仓」填入" />
          </div>
          <div className="apyx-field">
            <label>截止块高</label>
            <input type="text" value={escapeDeadlineBlock} onChange={e => { setEscapeDeadlineBlock(e.target.value); invalidateQuick(); }} />
          </div>
        </div>
        <div className="apyx-fl-inline-2">
          <div className="apyx-field">
            <label>白名单路由器</label>
            <select
              value={escapeRouterAddr}
              onChange={e => {
                setEscapeRouterAddr(e.target.value);
                setEscapeDecodeState({ status: 'idle' });
                setEscapeAckLowOracleFloor(false);
                invalidateQuick();
              }}
            >
              {escapeRouterUnknown ? (
                <option value={escapeRouterAddr}>⚠️ 未知路由器（拒载）：{shortHex(escapeRouterAddr, 8, 6)}</option>
              ) : null}
              <option value={FLASH_LOOP_CONTRACTS.pendleV4}>Pendle Router V4（{pdAllowed === true ? '白名单开' : pdAllowed === false ? '未启用' : '状态未知'}）</option>
              <option value={FLASH_LOOP_CONTRACTS.paraswapV62}>ParaSwap V6.2（{psAllowed === true ? '白名单开' : psAllowed === false ? '未启用' : '状态未知'}）</option>
              <option value={CURVE_ROUTER_NG_ADDRESS}>Curve Router NG（{curveNgAllowed === true ? '白名单开' : curveNgAllowed === false ? '未启用' : '状态未知'}）</option>
              {pinnedAdapterAddr ? (
                <option value={pinnedAdapterAddr}>PoolSwapAdapter（{adapterAllowed === true ? '白名单开' : adapterAllowed === false ? '未启用' : '状态未知'}）</option>
              ) : null}
            </select>
          </div>
          <div className="apyx-field">
            <label>routerData（须通过本地白名单解码与收款人核验）</label>
            <input
              type="text"
              value={escapeRouterData}
              onChange={e => {
                setEscapeRouterData(e.target.value);
                setEscapeDecodeState({ status: 'idle' });
                setEscapeAckLowOracleFloor(false);
                invalidateQuick();
              }}
              placeholder="0x…（可在下方平仓比价后核验带入）"
            />
          </div>
        </div>
        {escapeLowFloorAck.showCheckbox ? (
          <label className="apyx-check">
            <input
              type="checkbox"
              disabled={indepState.loading}
              checked={escapeAckLowOracleFloor}
              onChange={e => { setEscapeAckLowOracleFloor(e.target.checked); invalidateQuick(); }}
            />
            <span>
              {escapeOracleFloor?.belowSafeFloor
                ? `我已核对独立预言机折价 ${escapeOracleFloor.discountVsOraclePct.toFixed(2)}%（低于 ${(escapeOracleFloor.safeFloorRatioBps / 100).toFixed(0)}% 安全底线），确认自行承担极端脱锚/MEV 风险`
                : '如独立节点核验发现 minLoanOut 低于 90% 预言机底线，显式放行极端脱锚逃生（默认拦截）'}
            </span>
          </label>
        ) : null}
        <p className="apyx-ref-foot">会绕过暂停（paused）和最低卖价护栏，只受最低收回 {effectiveLoanSymbol} 与路由器白名单约束；签发前会在本地解码校验白名单池、收款人与独立预言机安全底线并经独立节点预演。</p>
        <WalletSafeActionRow
          walletDisabled={busy !== null || !canSignOwner || Boolean(deLoopBlocker) || escapeRouterUnknown || escapeLowFloorBlocked}
          walletTitle={escapeRouterUnknown ? '未知路由器地址已拒载' : escapeLowFloorBlocked ? '当前 minLoanOut 低于独立预言机 90% 安全底线，请先提高下限或显式勾选风险确认' : (deLoopBlocker ?? ownerBtnTip)}
          walletLabel="预演并钱包直签"
          onWallet={() => handleQuickEscapeDeLoop('wallet')}
          safeDisabled={busy !== null || Boolean(deLoopBlocker) || escapeRouterUnknown || escapeLowFloorBlocked}
          safeTitle={escapeRouterUnknown ? '未知路由器地址已拒载' : escapeLowFloorBlocked ? '当前 minLoanOut 低于独立预言机 90% 安全底线，请先提高下限或显式勾选风险确认' : (deLoopBlocker ?? undefined)}
          safeLabel="预演并导出 Safe JSON"
          onSafe={() => handleQuickEscapeDeLoop('safe')}
        />
      </div>

      {/* 卡 5：提取 Morpho 抵押 apyUSD（支持 v2 type(uint256).max 实时全额防 1 wei 抢跑） */}
      <div className="apyx-subcard">
        <div className="apyx-subcard-head">
          <h3><Lock size={14} aria-hidden="true" /> 提取抵押 apyUSD</h3>
          <span className="apyx-pill info">ownerWithdrawCollateral</span>
        </div>
        <label className="apyx-check">
          <input
            type="checkbox"
            checked={colWithdrawAllMax}
            onChange={e => {
              setColWithdrawAllMax(e.target.checked);
              invalidateQuick();
            }}
          />
          <span>提取全部实时抵押（type(uint256).max，防 1 wei 抢跑）</span>
        </label>
        {!colWithdrawAllMax ? (
          <div className="apyx-field">
            <div className="apyx-label-row">
              <label>提取数量（apyUSD）</label>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={!effectivePositionExists || effectivePositionCollateral <= 0n}
                title={!effectivePositionExists ? '尚未读到金库链上抵押' : effectivePositionCollateral <= 0n ? '当前无 Morpho 抵押品' : undefined}
                onClick={() => {
                  if (!effectivePositionExists) return;
                  setColWithdrawApy(formatRawToken(effectivePositionCollateral.toString(), 18, 18));
                  invalidateQuick();
                }}
              >
                全部抵押
              </button>
            </div>
            <input type="text" value={colWithdrawApy} onChange={e => { setColWithdrawApy(e.target.value); invalidateQuick(); }} placeholder="例 500（有债时须保持健康因子）" />
          </div>
        ) : null}
        <div className="apyx-field">
          <label>接收冷钱包地址</label>
          <input type="text" value={colWithdrawTo} onChange={e => { setColWithdrawTo(e.target.value); invalidateQuick(); }} placeholder="0x…" />
        </div>
        <p className="apyx-ref-foot">
          <strong>解锁分两步：</strong>先把 <code>apyUSD</code> 提到冷钱包，再由冷钱包在 Apyx 发起 3–20 天解锁，之后在下方凭证表输入 <code>tokenId</code> 追踪。
        </p>
        <WalletSafeActionRow
          walletDisabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
          walletTitle={ownerBtnTip}
          onWallet={() => handleQuickWithdrawCollateral('wallet')}
          safeDisabled={busy !== null || Boolean(recoveryError)}
          safeTitle={recoveryError ?? undefined}
          onSafe={() => handleQuickWithdrawCollateral('safe')}
        />
      </div>

      {/* 卡 6：v2 累计本金预算管理（remainingEquityBudget：累充 / CAS 更新 / 一键清零停开新仓） */}
      <div className="apyx-subcard">
        <div className="apyx-subcard-head">
          <h3><ShieldCheck size={14} aria-hidden="true" /> 累计本金预算（v2 零单块抽空边界）</h3>
          <span className="apyx-pill muted">
            剩余 {effectiveBudgetRaw !== null ? `${formatRawToken(effectiveBudgetRaw, effectiveLoanDecimals, 2)} ${effectiveLoanSymbol}` : '—'}
          </span>
        </div>
        <div className="apyx-field">
          <label>累充额度 delta（{effectiveLoanSymbol}，调用 addEquityBudget）</label>
          <input type="text" value={budgetAddDelta} onChange={e => { setBudgetAddDelta(e.target.value); invalidateQuick(); }} placeholder="例如 2000" />
        </div>
        <WalletSafeActionRow
          walletDisabled={busy !== null || !canSignOwner || Boolean(unpauseError)}
          walletTitle={unpauseError ?? ownerBtnTip}
          walletLabel="直签累充"
          onWallet={() => handleQuickAddBudget('wallet')}
          safeDisabled={busy !== null || Boolean(unpauseError)}
          safeTitle={unpauseError ?? undefined}
          safeLabel="Safe 累充"
          onSafe={() => handleQuickAddBudget('safe')}
        />
        <div className="apyx-field">
          <label>按 CAS 重设预算新值（{effectiveLoanSymbol}，填 0 则立即停开新仓）</label>
          <input type="text" value={budgetNewTarget} onChange={e => { setBudgetNewTarget(e.target.value); invalidateQuick(); }} placeholder="0 表示立即清零停开新仓" />
        </div>
        {(() => {
          const rawTargetInput = budgetNewTarget.trim() || '0';
          const parsedTarget = parseDecimalToScaledString(rawTargetInput, effectiveLoanDecimals, '新本金预算', { minRaw: 0n });
          const isZeroTarget = parsedTarget.ok && BigInt(parsedTarget.value) === 0n;
          const isPositiveBudgetSet = !isZeroTarget;
          const missingBudgetBlocker = isPositiveBudgetSet && effectiveBudgetRaw === null
            ? '尚未读到当前链上剩余本金预算，请先刷新独立节点快照后再执行正向 CAS 设定'
            : null;
          const setBudgetBlocker = isPositiveBudgetSet ? (unpauseError ?? missingBudgetBlocker) : recoveryError;
          return (
            <WalletSafeActionRow
              walletDisabled={busy !== null || !canSignOwner || Boolean(setBudgetBlocker)}
              walletTitle={setBudgetBlocker ?? ownerBtnTip}
              walletLabel={isPositiveBudgetSet ? '直签 CAS 设定' : '一键清零停开仓'}
              walletButtonClass="button secondary"
              onWallet={() => handleQuickSetBudget('wallet')}
              safeDisabled={busy !== null || Boolean(setBudgetBlocker)}
              safeTitle={setBudgetBlocker ?? undefined}
              safeLabel="Safe 导出"
              safeButtonClass="apyx-seg-btn"
              safeIcon={false}
              onSafe={() => handleQuickSetBudget('safe')}
            />
          );
        })()}
      </div>
    </div>

    {/* 离线中性 Safe Transaction Builder JSON 导出抽屉 */}
    {exportedCall ? (
      <SafeCalldataExportDrawer
        title={`离线载荷：${exportedCall.method}`}
        subtitle={exportedCall.description}
        headerRight={
          <div className="apyx-btn-row">
            {safeJsonExport?.ok ? <>
              <button
                type="button"
                className="button primary"
                disabled={busy !== null}
                onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => {
                  const ok = downloadJsonFile(safeJsonExport.filename, safeJsonExport.json);
                  setNotice({ tone: ok ? 'info' : 'error', text: ok ? `已下载 ${safeJsonExport.filename}，可直接拖入 Safe Transaction Builder` : '下载失败，请改用复制 Safe JSON' });
                }, false, escapeLowFloorAck.effectiveAllow)}
              >
                <Download size={13} aria-hidden="true" /> 下载 Safe JSON
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('safe-json', safeJsonExport.json).then(() => undefined), false, escapeLowFloorAck.effectiveAllow)}
              >
                <Copy size={13} aria-hidden="true" /> {copiedTag === 'safe-json' ? '已复制 Safe JSON' : '复制 Safe JSON'}
              </button>
            </> : null}
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null}
              onClick={() => void exportPreview(exportedPreview, quickDraftSeq, () => handleCopyTag('raw-call', formatFlashLoopCalldataJson(exportedCall)).then(() => undefined), false, escapeLowFloorAck.effectiveAllow)}
            >
              <Copy size={13} aria-hidden="true" /> {copiedTag === 'raw-call' ? '已复制 Calldata' : '复制原始 JSON'}
            </button>
            <button type="button" className="apyx-seg-btn" onClick={() => setExportedPreview(null)}>关闭</button>
          </div>
        }
        unverifiedOfflineWarning={exportedPreview?.unverifiedOffline
          ? '⚠️ 未完成本机独立链上核验：当前既无浏览器钱包插件也未通过独立只读 RPC 复核，此载荷仅按本机固定 5 元组离线编码，请在 Safe 签署前独立核对链上合约。'
          : null}
        extraNotice={
          <DeLoopSimulationNotice
            preview={exportedPreview}
            loanDecimals={effectiveLoanDecimals}
            loanSymbol={effectiveLoanSymbol}
            adapterAddress={pinnedAdapterAddr}
          />
        }
        warnings={exportedCall.warnings.length > 0 ? [exportedCall.warnings.join('；')] : undefined}
        codeText={formatFlashLoopCalldataJson(exportedCall)}
      />
    ) : null}
  </>;
}
