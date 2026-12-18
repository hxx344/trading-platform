// Apyx 循环贷高级 20 项底层 Owner Calldata 工具、链上静态护栏配置与 RPC 节点解绑区块。
import { ChevronDown, Copy, Download, Save, Send, Terminal, Trash2 } from 'lucide-react';
import { APYX_CONTRACTS } from '../../../src/apyx/contracts.ts';
import { Callout } from '../StateViews.tsx';
import { downloadJsonFile } from '../apyx-browser-utils.ts';
import { FLASH_LOOP_OWNER_ACTIONS, flashLoopConfigMaxTargetLtvPct, formatFlashLoopCalldataJson, formatLtvBps, formatRawToken, guardDraftFromFlashLoopSerialized, morphoOraclePriceToNumber, recommendFlashLoopGuardDraft, shortHex } from '../apyx-flash-loop-form.ts';
import type { FlashLoopOwnerActionId } from '../apyx-flash-loop-form.ts';
import { CommonAdvOwnerActionFields, SafeCalldataExportDrawer } from '../apyx-vault-shared.tsx';
import { DeLoopSimulationNotice, GuardFieldsGrid } from './shared.tsx';
import type { FlashLoopConsoleController } from './useFlashLoopConsole.ts';

export function AdvancedOwnerSection({ ctrl }: { ctrl: FlashLoopConsoleController }) {
  const {
    acceptBtnTip,
    advDecodeState,
    advDraft,
    advDraftSeqRef,
    advError,
    advGuardSelected,
    advLowFloorAck,
    advOracleFloor,
    advPreview,
    advReply,
    advSafeExport,
    advSuggestOffline,
    buildCurrentAdvRequest,
    busy,
    canSignAdvanced,
    canToggleOffline,
    clearRpcEdit,
    clearWsRpcEdit,
    copiedTag,
    effectiveLoanDecimals,
    effectiveLoanSymbol,
    effectiveOffline,
    effectivePositionBorrowShares,
    effectivePositionCollateral,
    effectivePositionExists,
    executeOwnerAction,
    exportPreview,
    handleCopyTag,
    handleGenerateAdvanced,
    handleRefreshIndependentSnapshot,
    handleResetWallet,
    handleUpdateRpc,
    hasIndependentOnchainCheck,
    indepState,
    independentSnap,
    oc,
    onOfflineEmergencyChange,
    ownerBtnTip,
    pinnedAdapterAddr,
    pinnedMarket,
    rpcEditUrl,
    setAdvError,
    setAdvGuardSelected,
    setAdvSuggestOffline,
    setClearRpcEdit,
    setClearWsRpcEdit,
    setConsoleOpen,
    setRpcEditUrl,
    setWsRpcEditUrl,
    state,
    updateAdvDraft,
    vs,
    w,
    wsRpcEditUrl,
  } = ctrl;
  return (
    <details className="apyx-details">
      <summary><ChevronDown size={14} aria-hidden="true" /> <span><Terminal size={13} aria-hidden="true" /> 高级 Owner 工具（20 项）</span></summary>
      <div className="apyx-details-body">
        <div className="apyx-form-grid">
          <div className="apyx-field apyx-field-span-2">
            <label>选择操作</label>
            <select value={advDraft.action} onChange={e => updateAdvDraft({ action: e.target.value as FlashLoopOwnerActionId, allowLowOracleFloor: false, allowZeroRepay: false })}>
              {FLASH_LOOP_OWNER_ACTIONS.map(item => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
            <small className="apyx-ref-foot">{FLASH_LOOP_OWNER_ACTIONS.find(a => a.id === advDraft.action)?.hint}</small>
          </div>
          <div className="apyx-field">
            <label>目标金库地址</label>
            <input type="text" value={advDraft.vaultAddress} onChange={e => updateAdvDraft({ vaultAddress: e.target.value, allowLowOracleFloor: false })} />
          </div>

          {advDraft.action === 'depositUsdc' ? (
            <div className="apyx-field">
              <label>转入 USDC 数量</label>
              <input type="text" value={advDraft.depositUsdcAmount} onChange={e => updateAdvDraft({ depositUsdcAmount: e.target.value })} />
            </div>
          ) : null}

          {advDraft.action === 'depositApxUsd' ? (
            <div className="apyx-field">
              <label>转入 apxUSD 数量</label>
              <input type="text" value={advDraft.depositApxAmount ?? ''} onChange={e => updateAdvDraft({ depositApxAmount: e.target.value })} />
            </div>
          ) : null}

          {advDraft.action === 'setRemainingEquityBudget' ? <>
            <div className="apyx-field">
              <label>预期当前预算 expectedBudget（{effectiveLoanSymbol}，设 0 时忽略）</label>
              <input type="text" value={advDraft.expectedEquityBudget ?? '0'} onChange={e => updateAdvDraft({ expectedEquityBudget: e.target.value })} />
            </div>
            <div className="apyx-field">
              <label>新预算 newBudget（{effectiveLoanSymbol}，填 0 立即停开仓）</label>
              <input type="text" value={advDraft.newEquityBudget ?? ''} onChange={e => updateAdvDraft({ newEquityBudget: e.target.value })} placeholder="0" />
            </div>
          </> : null}

          {advDraft.action === 'addEquityBudget' ? (
            <div className="apyx-field">
              <label>累充本金预算 delta（{effectiveLoanSymbol}）</label>
              <input type="text" value={advDraft.addEquityBudgetDelta ?? ''} onChange={e => updateAdvDraft({ addEquityBudgetDelta: e.target.value })} />
            </div>
          ) : null}

          {advDraft.action === 'setRouter' ? <>
            <div className="apyx-field">
              <label>路由器合约地址</label>
              <input type="text" value={advDraft.routerAddress} onChange={e => updateAdvDraft({ routerAddress: e.target.value })} />
            </div>
            <label className="apyx-check">
              <input type="checkbox" checked={advDraft.routerAllowed} onChange={e => updateAdvDraft({ routerAllowed: e.target.checked })} />
              <span>加入白名单（不勾选即禁用）</span>
            </label>
          </> : null}

          {advDraft.action === 'ownerRepay' ? <>
            <div className="apyx-field">
              <label>还款口径</label>
              <select value={advDraft.repayBy} onChange={e => updateAdvDraft({ repayBy: e.target.value as 'assets' | 'shares' })}>
                <option value="assets">按 {effectiveLoanSymbol} 金额</option>
                <option value="shares">按 borrowShares 份额</option>
              </select>
            </div>
            {advDraft.repayBy === 'assets' ? (
              <div className="apyx-field">
                <label>直接还款 {effectiveLoanSymbol} 数量</label>
                <input type="text" value={advDraft.repayAssetsUsdc} onChange={e => updateAdvDraft({ repayAssetsUsdc: e.target.value })} />
              </div>
            ) : (
              <div className="apyx-field">
                <label>偿还 borrowShares（整数）</label>
                <input type="text" value={advDraft.repayShares} onChange={e => updateAdvDraft({ repayShares: e.target.value })} />
              </div>
            )}
          </> : null}

          {advDraft.action === 'ownerWithdrawCollateral' ? <>
            <label className="apyx-check apyx-field-span-2">
              <input
                type="checkbox"
                checked={Boolean(advDraft.withdrawAllCollateral)}
                onChange={e => updateAdvDraft({ withdrawAllCollateral: e.target.checked })}
              />
              <span>提取全部实时抵押（type(uint256).max，防 1 wei 抢跑）</span>
            </label>
            {!advDraft.withdrawAllCollateral ? (
              <div className="apyx-field">
                <label>提取抵押 apyUSD 数量</label>
                <input type="text" value={advDraft.withdrawCollateralApy} onChange={e => updateAdvDraft({ withdrawCollateralApy: e.target.value })} />
              </div>
            ) : null}
            <div className="apyx-field">
              <label>接收地址 to</label>
              <input type="text" value={advDraft.to} onChange={e => updateAdvDraft({ to: e.target.value })} />
            </div>
          </> : null}

          {advDraft.action === 'ownerDeLoop' ? <>
            <div className="apyx-field">
              <div className="apyx-label-row">
                <label>还债份额 repayShares（0 = 零还债仅撤押）</label>
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={!effectivePositionExists || (effectivePositionCollateral <= 0n && effectivePositionBorrowShares <= 0n)}
                  onClick={() => {
                    if (!effectivePositionExists) return;
                    const headBlock = independentSnap?.blockNumber ?? oc?.blockNumber ?? state.lastBlockNumber;
                    updateAdvDraft({
                      repayShares: effectivePositionBorrowShares.toString(),
                      withdrawCollateralApy: formatRawToken(effectivePositionCollateral.toString(), 18, 18),
                      deadlineBlock: headBlock && headBlock > 0 ? String(headBlock + 15) : '',
                      allowZeroRepay: false,
                      allowLowOracleFloor: false,
                    });
                  }}
                >
                  带入全仓
                </button>
              </div>
              <input type="text" value={advDraft.repayShares} onChange={e => updateAdvDraft({ repayShares: e.target.value })} placeholder="输入完整 borrowShares" />
            </div>
            <div className="apyx-field">
              <label>撤押 apyUSD 数量</label>
              <input type="text" value={advDraft.withdrawCollateralApy} onChange={e => updateAdvDraft({ withdrawCollateralApy: e.target.value, allowLowOracleFloor: false })} />
            </div>
            <div className="apyx-field">
              <label>最低收回 {effectiveLoanSymbol}（严格 &gt; 0）</label>
              <input type="text" value={advDraft.minUsdcOut} onChange={e => updateAdvDraft({ minUsdcOut: e.target.value, allowLowOracleFloor: false })} />
            </div>
            <div className="apyx-field">
              <label>白名单路由器地址</label>
              <input type="text" value={advDraft.routerAddress} onChange={e => updateAdvDraft({ routerAddress: e.target.value, allowLowOracleFloor: false })} />
            </div>
            <div className="apyx-field">
              <label>routerData（0x…）</label>
              <input type="text" value={advDraft.routerData} onChange={e => updateAdvDraft({ routerData: e.target.value, allowLowOracleFloor: false })} />
            </div>
            <div className="apyx-field">
              <label>deadlineBlock</label>
              <input type="text" value={advDraft.deadlineBlock} onChange={e => updateAdvDraft({ deadlineBlock: e.target.value })} />
            </div>
            <label className="apyx-check apyx-field-span-2">
              <input type="checkbox" checked={Boolean(advDraft.allowZeroRepay)} onChange={e => updateAdvDraft({ allowZeroRepay: e.target.checked })} />
              <span>我确认零还债、仅撤抵押（高风险：有负债时将不偿还债务直接撤押）</span>
            </label>
            {advLowFloorAck.showCheckbox ? (
              <label className="apyx-check apyx-field-span-2">
                <input type="checkbox" disabled={indepState.loading} checked={Boolean(advDraft.allowLowOracleFloor)} onChange={e => updateAdvDraft({ allowLowOracleFloor: e.target.checked })} />
                <span>
                  {advOracleFloor?.belowSafeFloor
                    ? `我已核对独立预言机折价 ${advOracleFloor.discountVsOraclePct.toFixed(2)}%（低于 ${(advOracleFloor.safeFloorRatioBps / 100).toFixed(0)}% 安全底线），显式确认极端脱锚/MEV 风险`
                    : '允许 minLoanOut 低于独立节点预言机 90% 安全底线（高风险：默认阻断低报价）'}
                </span>
              </label>
            ) : null}
            {advOracleFloor ? (
              <div className="apyx-field apyx-field-span-2">
                <Callout tone={advOracleFloor.belowSafeFloor ? 'error' : 'info'}>{advOracleFloor.summary}</Callout>
              </div>
            ) : null}
            {advDecodeState.status === 'error' && advDecodeState.error ? (
              <div className="apyx-field apyx-field-span-2">
                <Callout tone="error">{advDecodeState.error}</Callout>
              </div>
            ) : advDecodeState.status === 'ok' && advDecodeState.summary ? (
              <div className="apyx-field apyx-field-span-2">
                <Callout tone={advDecodeState.intermediateHopsVerified && advDecodeState.zeroFeeSplitProven ? 'info' : 'warning'}>
                  <div className="apyx-stack">
                    <strong>
                      {advDecodeState.intermediateHopsVerified && advDecodeState.zeroFeeSplitProven
                        ? '本地白名单解码已通过（全部中间池与金额/滑点已核实）：'
                        : '⚠️ 本地解码仅证明收款人、起止代币与金额（内部路由跳/费率未证明）：'}
                    </strong>
                    <span>{advDecodeState.summary} · keccak256 {shortHex(advDecodeState.dataHash, 10, 6)}</span>
                    {advDecodeState.provenChecks && advDecodeState.provenChecks.length > 0 ? (
                      <small className="apyx-ref-foot">已证：{advDecodeState.provenChecks.join('、')}</small>
                    ) : null}
                    {advDecodeState.unprovenAspects && advDecodeState.unprovenAspects.length > 0 ? (
                      <small className="apyx-ref-foot">未证：{advDecodeState.unprovenAspects.join('；')}</small>
                    ) : null}
                  </div>
                </Callout>
              </div>
            ) : null}
          </> : null}

          {advDraft.action === 'setMarket' ? <>
            <div className="apyx-field"><label>loanToken</label><input type="text" value={advDraft.marketLoanToken} onChange={e => updateAdvDraft({ marketLoanToken: e.target.value })} /></div>
            <div className="apyx-field"><label>collateralToken</label><input type="text" value={advDraft.marketCollateralToken} onChange={e => updateAdvDraft({ marketCollateralToken: e.target.value })} /></div>
            <div className="apyx-field"><label>oracle</label><input type="text" value={advDraft.marketOracle} onChange={e => updateAdvDraft({ marketOracle: e.target.value })} /></div>
            <div className="apyx-field"><label>irm</label><input type="text" value={advDraft.marketIrm} onChange={e => updateAdvDraft({ marketIrm: e.target.value })} /></div>
            <div className="apyx-field"><label>lltv (1e18)</label><input type="text" value={advDraft.marketLltv} onChange={e => updateAdvDraft({ marketLltv: e.target.value })} /></div>
          </> : null}

          <CommonAdvOwnerActionFields
            variant="fl"
            action={advDraft.action}
            newOperator={advDraft.newOperator}
            newOwner={advDraft.newOwner}
            tokenAddress={advDraft.tokenAddress}
            to={advDraft.to}
            amountRaw={advDraft.amountRaw}
            amountWei={advDraft.amountWei}
            onChange={patch => updateAdvDraft(patch)}
          />
        </div>

        {(advDraft.action === 'setGuardConfig' || advDraft.action === 'setMarket') ? (
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>链上静态护栏参数（严禁后端静默回填）</h3>
              <div className="apyx-btn-row">
                {hasIndependentOnchainCheck ? (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy !== null}
                    onClick={() => void handleRefreshIndependentSnapshot(true)}
                  >
                    {busy === 'load-guard' ? '读取中…' : '从独立节点载入链上护栏'}
                  </button>
                ) : null}
                {vs ? (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy !== null}
                    onClick={() => {
                      setAdvGuardSelected(true);
                      updateAdvDraft(prev => ({ ...prev, guard: guardDraftFromFlashLoopSerialized(vs, effectiveLoanDecimals) }));
                    }}
                  >
                    载入服务端快照值（请逐项核对）
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy !== null}
                  onClick={() => {
                    setAdvGuardSelected(true);
                    const loanAddr = advDraft.marketLoanToken.trim().toLowerCase();
                    const recognizedSetMarket = loanAddr === APYX_CONTRACTS.apxUsd.toLowerCase()
                      ? 'apyusd-apxusd'
                      : loanAddr === APYX_CONTRACTS.usdc.toLowerCase()
                        ? 'apyusd-usdc'
                        : null;
                    const targetMarketKey = advDraft.action === 'setMarket'
                      ? (recognizedSetMarket ?? pinnedMarket.key)
                      : pinnedMarket.key;
                    const liveMarketKey = independentSnap
                      ? pinnedMarket.key
                      : (state.morpho.marketKey ?? state.config.marketKey ?? 'apyusd-usdc');
                    const liveRef = independentSnap
                      ? morphoOraclePriceToNumber(independentSnap.onchainPosition.oraclePrice, effectiveLoanDecimals)
                      : state.morpho.oraclePrice;
                    const canReuseLiveRef = advDraft.action === 'setMarket'
                      ? recognizedSetMarket !== null && recognizedSetMarket === liveMarketKey
                      : targetMarketKey === liveMarketKey;
                    const refForTarget = canReuseLiveRef ? liveRef : null;
                    updateAdvDraft(prev => ({
                      ...prev,
                      guard: recommendFlashLoopGuardDraft(refForTarget, targetMarketKey, prev.guard, state.config),
                    }));
                  }}
                >
                  按当前净值推荐护栏
                </button>
              </div>
            </div>
            {!effectiveOffline && (state.anchor.vaultMaxLtvClamped || (vs && vs.maxLtvBps < Math.round(flashLoopConfigMaxTargetLtvPct(state.config) * 100))) ? (
              <Callout tone="warning">
                当前策略最高目标 LTV 超过金库 <code>maxLtvBps</code>（{formatLtvBps(vs?.maxLtvBps)}），点击上方「按当前净值推荐护栏」将同步推高 <code>maxLtvBps</code>（保持关闭紧急低卖价保护时仍严守 <code>emergencyLtvBps = 0</code>）。
              </Callout>
            ) : null}
            {!advGuardSelected ? (
              <Callout tone="info">
                请先显式载入链上护栏、选择推荐默认，或手动编辑下方全部护栏参数后再生成载荷（后端轮询绝不静默覆盖你的输入）。
              </Callout>
            ) : null}
            <GuardFieldsGrid
              guard={advDraft.guard}
              onChange={patch => {
                setAdvGuardSelected(true);
                updateAdvDraft(prev => ({ ...prev, guard: { ...prev.guard, ...patch } }));
              }}
            />
          </div>
        ) : null}

        {advError ? (
          <Callout
            tone="error"
            action={advSuggestOffline && canToggleOffline && !effectiveOffline
              ? {
                label: '切换至纯本机应急恢复模式',
                onClick: () => {
                  onOfflineEmergencyChange?.(true);
                  setConsoleOpen(true);
                  setAdvError(null);
                  setAdvSuggestOffline(false);
                },
              }
              : undefined}
          >
            {advError}
          </Callout>
        ) : null}

        <div className="apyx-btn-row">
          <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleGenerateAdvanced()}>
            <Terminal size={14} aria-hidden="true" /> {busy === 'adv-gen' ? '核验并生成中…' : '核验并生成 Calldata'}
          </button>
          {advReply ? <>
            <button
              type="button"
              className="button primary"
              disabled={busy !== null || !canSignAdvanced}
              title={!canSignAdvanced ? ((advDraft.action === 'acceptOwnership' ? acceptBtnTip : ownerBtnTip) ?? '不满足安全签名条件') : undefined}
              onClick={() => {
                const req = buildCurrentAdvRequest();
                if (!req.ok) { setAdvError(req.error); return; }
                void executeOwnerAction('adv-send', req.body, 'wallet', {
                  allowAnySender: advDraft.action === 'depositUsdc' || advDraft.action === 'depositApxUsd',
                  requirePendingOwner: advDraft.action === 'acceptOwnership',
                  allowZeroRepay: Boolean(advDraft.allowZeroRepay),
                  allowLowOracleFloor: advLowFloorAck.effectiveAllow,
                  title: `高级操作 · ${advDraft.action}`,
                });
              }}
            >
              <Send size={14} aria-hidden="true" /> 钱包直签
            </button>
            {advSafeExport?.ok ? (
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => {
                  downloadJsonFile(advSafeExport.filename, advSafeExport.json);
                }, Boolean(advDraft.allowZeroRepay), advLowFloorAck.effectiveAllow)}
              >
                <Download size={14} aria-hidden="true" /> 下载 Safe JSON
              </button>
            ) : null}
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null}
              onClick={() => void exportPreview(advPreview, advDraftSeqRef, () => handleCopyTag('adv-json', formatFlashLoopCalldataJson(advReply)).then(() => undefined), Boolean(advDraft.allowZeroRepay), advLowFloorAck.effectiveAllow)}
            >
              <Copy size={14} aria-hidden="true" /> {copiedTag === 'adv-json' ? '已复制' : '复制 JSON'}
            </button>
          </> : null}
        </div>

        {advReply ? (
          <SafeCalldataExportDrawer
            unverifiedOfflineWarning={advPreview?.unverifiedOffline
              ? '⚠️ 未完成本机独立链上核验：仅按本机固定 5 元组离线编码，请在 Safe 签署前独立复核链上合约。'
              : null}
            extraNotice={
              <DeLoopSimulationNotice
                preview={advPreview}
                loanDecimals={effectiveLoanDecimals}
                loanSymbol={effectiveLoanSymbol}
                adapterAddress={pinnedAdapterAddr}
              />
            }
            codeText={formatFlashLoopCalldataJson(advReply)}
          />
        ) : null}

        {/* 更换节点与移除金库 */}
        <div className="apyx-subcard">
          <div className="apyx-subcard-head">
            <h3>RPC 节点与解绑</h3>
            <span className="apyx-mono-sub">HTTP：{w.rpcHost}{w.wsRpcHost ? ` · WS：${w.wsRpcHost}` : ''}</span>
          </div>
          <div className="apyx-form-grid">
            <div className="apyx-field">
              <label>新 HTTP RPC（留空保持不变）</label>
              <input type="text" disabled={clearRpcEdit} placeholder="https://..." value={rpcEditUrl} onChange={e => setRpcEditUrl(e.target.value)} />
              <label className="apyx-check">
                <input type="checkbox" checked={clearRpcEdit} onChange={e => { setClearRpcEdit(e.target.checked); if (e.target.checked) setRpcEditUrl(''); }} />
                <span>恢复默认公共 HTTP RPC</span>
              </label>
            </div>
            <div className="apyx-field">
              <label>新 WS RPC（留空保持不变，wss://）</label>
              <input type="text" disabled={clearWsRpcEdit} placeholder="wss://..." value={wsRpcEditUrl} onChange={e => setWsRpcEditUrl(e.target.value)} />
              <label className="apyx-check">
                <input type="checkbox" checked={clearWsRpcEdit} onChange={e => { setClearWsRpcEdit(e.target.checked); if (e.target.checked) setWsRpcEditUrl(''); }} />
                <span>清除 WS RPC</span>
              </label>
            </div>
          </div>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || (!rpcEditUrl.trim() && !wsRpcEditUrl.trim() && !clearRpcEdit && !clearWsRpcEdit)}
              onClick={() => void handleUpdateRpc()}
            >
              <Save size={14} aria-hidden="true" /> 更新节点
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || state.status === 'running'}
              title={state.status === 'running' ? '请先停止循环贷会话再移除配置' : undefined}
              onClick={() => void handleResetWallet()}
            >
              <Trash2 size={14} aria-hidden="true" /> 移除本地金库绑定
            </button>
          </div>
        </div>
      </div>
    </details>
  );
}
