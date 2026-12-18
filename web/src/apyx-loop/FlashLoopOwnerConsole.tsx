// Apyx 循环贷已配置态：本机身份核对、3 步就绪清单、独立只读 RPC 连接条与冷钱包 Owner 操作台主容器。
import { CheckCircle2, ChevronDown, Copy, ExternalLink, ShieldCheck, Unlock } from 'lucide-react';
import { Callout } from '../StateViews.tsx';
import { etherscanAddressUrl, flashLoopConfigMaxTargetLtvPct, flashLoopGuardSummary, formatLtvBps, formatRawToken, rawToString, shortHex } from '../apyx-flash-loop-form.ts';
import { OfflineEmergencyBanner, PendingTxBanner, VaultChecklistCard, VaultPausedBanner, VaultWalletConnectionBar } from '../apyx-vault-shared.tsx';
import { AdvancedOwnerSection } from './AdvancedOwnerSection.tsx';
import { PinIdentitySection } from './PinIdentitySection.tsx';
import { QuickOpsSection } from './QuickOpsSection.tsx';
import { useFlashLoopConsole } from './useFlashLoopConsole.ts';
import type { FlashLoopOwnerConsoleProps } from './useFlashLoopConsole.ts';

export function FlashLoopOwnerConsole(props: FlashLoopOwnerConsoleProps) {
  const ctrl = useFlashLoopConsole(props);
  const {
    adapterAllowed,
    anyPinnedFieldMismatch,
    binding,
    busy,
    canSignOwner,
    canToggleOffline,
    checklist,
    codeHashMismatchWithPin,
    consoleOpen,
    copiedTag,
    copyFundingAddress,
    curveNgAllowed,
    displayCodeHash,
    displayOperatorAddr,
    displayOwnerAddr,
    displayPendingOwnerAddr,
    displayVaultAddr,
    effectiveBackendConflict,
    effectiveLoanDecimals,
    effectiveLoanSymbol,
    effectiveOffline,
    executeOwnerAction,
    fundingError,
    handleRefreshIndependentSnapshot,
    handleVerifyReadOnlyRpc,
    hasIndependentOnchainCheck,
    hasPinnedBinding,
    indepCtrl,
    indepState,
    liveError,
    needsBindingConfirm,
    notice,
    oc,
    onClearBinding,
    onOfflineEmergencyChange,
    operatorAddrMismatch,
    ownerAddr,
    ownerAddrMismatch,
    ownerBtnTip,
    ownerMatches,
    pdAllowed,
    pinnedAdapterAddr,
    ps,
    psAllowed,
    readOnlyCheck,
    readOnlyError,
    readOnlyRpcUrl,
    recoveryError,
    serverOwnerAddr,
    setAdvPreview,
    setConsoleOpen,
    setExportedPreview,
    setIndepPendingOwner,
    setNotice,
    setReadOnlyCheck,
    setReadOnlyRpcUrl,
    state,
    txTracker,
    unpauseError,
    vaultAddr,
    vaultAddrMismatch,
    vs,
    w,
    walletSession,
  } = ctrl;

  return <div className="apyx-stack">
    {notice ? (
      <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>
        <div className="apyx-stack">
          <span>{notice.text}</span>
          {notice.suggestOffline && canToggleOffline && !effectiveOffline ? (
            <div className="apyx-btn-row">
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null}
                onClick={() => {
                  onOfflineEmergencyChange?.(true);
                  setConsoleOpen(true);
                  setNotice(null);
                }}
              >
                切换至纯本机应急恢复模式
              </button>
            </div>
          ) : null}
        </div>
      </Callout>
    ) : null}

    {/* 本机 5 元组身份核对卡片（防服务端篡改） */}
    {needsBindingConfirm ? <PinIdentitySection ctrl={ctrl} /> : null}

    {/* P1-18：只要本机存在绑定且后端状态或独立节点存在任一冲突，折叠外顶层始终提供「切换至纯本机应急恢复模式」按钮 */}
    {!effectiveOffline && binding && effectiveBackendConflict ? (
      <Callout
        tone="warning"
        action={canToggleOffline
          ? {
            label: '切换至纯本机应急恢复模式',
            onClick: () => {
              onOfflineEmergencyChange?.(true);
              setConsoleOpen(true);
            },
          }
          : undefined}
      >
        检测到后端状态与本机固定循环贷金库（{shortHex(binding.vaultAddress, 10, 8)}）或独立节点存在冲突：{effectiveBackendConflict}。可一键切换至纯本机应急恢复模式，绕过不可信后端执行停机、禁路由、逃生平仓、提资或接管。
      </Callout>
    ) : null}

    {/* 链上异常提醒 */}
    {oc && (oc.codeHashMismatch || oc.codeMissing || (!oc.codeVerified && !oc.error)) ? (
      <Callout tone="error">金库代码指纹与录入的不一致或合约不存在，实盘已阻断。</Callout>
    ) : null}
    {oc?.stateReadUnauthorized ? (
      <Callout tone="warning">金库拒绝当前 Operator 读取状态（可能已被撤权或更换），冷钱包仍可执行逃生和提资。</Callout>
    ) : null}
    {oc && oc.codeVerified && !oc.stateReadUnauthorized && vs && !oc.marketMatches ? (
      <Callout tone="error">金库的 Morpho 市场参数与 apyUSD/USDC 不一致，实盘已阻断。</Callout>
    ) : null}

    {/* 暂停态醒目一键解锁条 */}
    {vs?.paused ? (
      <VaultPausedBanner
        cardClassName="apyx-card apyx-danger-subcard"
        icon={<Unlock size={15} aria-hidden="true" />}
        pillText="Operator 执行已暂停"
        description={<>热钱包已无法开仓或平仓。冷钱包 Owner 可解锁，或在下方用 <code>ownerDeLoop</code> 逃生。</>}
        walletDisabled={busy !== null || !canSignOwner || Boolean(unpauseError)}
        walletTitle={unpauseError ?? ownerBtnTip}
        walletLabel=" 钱包直签 unpause"
        onWalletUnpause={() => void executeOwnerAction('unpause-wallet', { action: 'unpause', vaultAddress: vaultAddr }, 'wallet', { title: '解除循环贷金库锁定 (unpause)' })}
        safeDisabled={busy !== null || Boolean(unpauseError)}
        safeTitle={unpauseError ?? undefined}
        onSafeUnpause={() => void executeOwnerAction('unpause-safe', { action: 'unpause', vaultAddress: vaultAddr }, 'safe', { title: '解除循环贷金库锁定 (unpause)' })}
      />
    ) : null}

    {/* 开跑前 3 步检查清单 */}
    {checklist.allDone ? (
      <div className="apyx-toolbar apyx-ready-banner">
        <div className="apyx-ready-title">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span><strong>金库已就绪：</strong>核验、{effectiveLoanSymbol} 本金、Gas 与路由均已到位（{shortHex(displayVaultAddr, 8, 6)}）</span>
          {anyPinnedFieldMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
        </div>
        <div className="apyx-pill-row">
          <span className={`apyx-pill ${psAllowed ? 'ok' : 'muted'}`}>ParaSwap {psAllowed ? '开' : '关'}</span>
          <span className={`apyx-pill ${pdAllowed ? 'ok' : 'muted'}`}>Pendle {pdAllowed ? '开' : '关'}</span>
          <span className={`apyx-pill ${curveNgAllowed ? 'ok' : 'muted'}`}>Curve NG {curveNgAllowed ? '开' : '关'}</span>
          {pinnedAdapterAddr ? <span className={`apyx-pill ${adapterAllowed ? 'ok' : 'muted'}`}>Adapter {adapterAllowed ? '开' : '关'}</span> : null}
          {canToggleOffline ? (
            <button
              type="button"
              className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
              disabled={busy !== null}
              onClick={() => {
                const next = !effectiveOffline;
                onOfflineEmergencyChange?.(next);
                if (next) setConsoleOpen(true);
              }}
            >
              {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
            </button>
          ) : null}
        </div>
      </div>
    ) : (
      <VaultChecklistCard
        title="开跑前检查"
        headerRight={canToggleOffline ? (
          <button
            type="button"
            className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
            disabled={busy !== null}
            onClick={() => {
              const next = !effectiveOffline;
              onOfflineEmergencyChange?.(next);
              if (next) setConsoleOpen(true);
            }}
          >
            {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
          </button>
        ) : null}
        steps={checklist.steps}
        doneLabel="就绪"
        iconSize={14}
        detailTag="small"
        icon={<ShieldCheck size={15} aria-hidden="true" />}
      />
    )}

    {/* 可折叠的冷钱包 Owner 操作台与金库详情 */}
    <details className="apyx-details" open={consoleOpen} onToggle={e => setConsoleOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="apyx-alerts-summary">
        <ChevronDown size={15} aria-hidden="true" />
        <div className="apyx-alerts-title">
          <span>冷钱包 Owner 操作台（{shortHex(displayVaultAddr, 8, 6)}）</span>
          <small>
            Owner {shortHex(displayOwnerAddr, 6, 4)} · Operator {shortHex(displayOperatorAddr, 6, 4)} · 指纹 {shortHex(displayCodeHash, 8, 6)}
          </small>
        </div>
        <div className="apyx-pill-row apyx-alerts-summary-right">
          {anyPinnedFieldMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
          <span className={`apyx-pill ${oc?.codeVerified ? 'ok' : 'err'}`}>{oc?.codeVerified ? '指纹已验' : '指纹未验'}</span>
          <span className="apyx-pill muted">{effectiveLoanSymbol} {formatRawToken(rawToString(ps?.loanBalance), effectiveLoanDecimals, 2)}</span>
          <span className="apyx-pill muted">Gas {formatRawToken(oc?.operatorEthWei, 18, 4)} ETH</span>
        </div>
      </summary>

      <div className="apyx-details-body">
        <PendingTxBanner
          tracker={txTracker}
          variant="fl"
          showCheckButton={txTracker.pendingTx?.status === 'pending'}
          checkDisabled={busy !== null}
          checkLabel="立即查回执"
        />

        {/* 金库身份与余额网格 */}
        <dl className="apyx-kv-grid">
          <div>
            <dt>金库地址</dt>
            <dd className="apyx-mono">
              <span className="apyx-inline-dd">
                <span>{shortHex(displayVaultAddr, 10, 8)}</span>
                {vaultAddrMismatch ? <span className="apyx-pill err">服务端不匹配</span> : !hasPinnedBinding ? <span className="apyx-pill warn">未核对</span> : null}
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null || Boolean(fundingError)}
                  title={fundingError ?? (hasIndependentOnchainCheck ? '核验后复制入金地址' : '未完成本机独立链上核验')}
                  onClick={() => void copyFundingAddress()}
                >
                  <Copy size={12} aria-hidden="true" /> {copiedTag === 'vault' ? '已复制' : '核验并复制地址'}
                </button>
                {hasPinnedBinding && vaultAddr ? (
                  <a href={etherscanAddressUrl(vaultAddr)} target="_blank" rel="noreferrer noopener" className="apyx-link" aria-label="在 Etherscan 查看金库">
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
              {shortHex(displayOwnerAddr, 10, 8) || '读取中…'}
              {ownerAddrMismatch ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报：{shortHex(serverOwnerAddr, 10, 8)}（与本机核对不符）</small>
              ) : null}
              {displayPendingOwnerAddr ? <small className="apyx-cell-sub apyx-num-warn">待接管：{shortHex(displayPendingOwnerAddr, 8, 6)}</small> : null}
              {!needsBindingConfirm ? (
                <button
                  type="button"
                  className="apyx-seg-btn"
                  disabled={busy !== null}
                  onClick={() => {
                    onClearBinding();
                    setNotice({ tone: 'info', text: '已清除本机核对记录，请在上方重新核对' });
                  }}
                >
                  重设本机核对
                </button>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>Operator 与代码指纹</dt>
            <dd className="apyx-mono">
              {shortHex(displayOperatorAddr, 10, 8)} · {shortHex(displayCodeHash, 8, 6)}
              {operatorAddrMismatch ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报 Operator：{shortHex(w.operatorAddress, 10, 8)}（与本机核对不符）</small>
              ) : null}
              {codeHashMismatchWithPin ? (
                <small className="apyx-cell-sub apyx-num-err">服务端回报指纹：{shortHex(w.expectedCodeHash, 8, 6)}（与本机核对不符）</small>
              ) : null}
              <small className="apyx-cell-sub">
                Gas {formatRawToken(oc?.operatorEthWei, 18, 5)} ETH · Nonce #{oc?.operatorNonce ?? '—'} · Flashbots ID {shortHex(w.flashbotsIdentityAddress, 6, 4)}
              </small>
            </dd>
          </div>
          <div>
            <dt>金库余额与护栏</dt>
            <dd className="num">
              {formatRawToken(rawToString(ps?.loanBalance), effectiveLoanDecimals, 2)} {effectiveLoanSymbol} · {formatRawToken(rawToString(ps?.collateralBalance), 18, 4)} apyUSD{effectiveLoanDecimals === 6 ? ` · ${formatRawToken(rawToString(oc?.apxBalance), 18, 4)} apxUSD` : ''}
              <small className="apyx-cell-sub">
                {flashLoopGuardSummary(vs, {
                  paraswapAllowed: psAllowed,
                  pendleAllowed: pdAllowed,
                  curveNgAllowed,
                  ...(pinnedAdapterAddr ? { adapterAllowed } : {}),
                })}
              </small>
            </dd>
          </div>
        </dl>

        {!effectiveOffline && (state.anchor.vaultMaxLtvClamped || (vs && vs.maxLtvBps < Math.round(flashLoopConfigMaxTargetLtvPct(state.config) * 100))) ? (
          <Callout tone="warning">
            金库链上 <code>maxLtvBps</code>（{formatLtvBps(vs?.maxLtvBps)}）低于策略最高目标 LTV（{flashLoopConfigMaxTargetLtvPct(state.config).toFixed(2)}%）。如需放开高档 LTV，请展开下方「高级工具 → setGuardConfig」，点击「按当前净值推荐护栏」并由 Safe 签署。
          </Callout>
        ) : null}

        {/* 浏览器钱包连接条（无插件时提供独立只读主网 RPC 核验，守 L216） */}
        <VaultWalletConnectionBar
          variant="fl"
          ariaLabel="浏览器冷钱包连接"
          session={walletSession}
          ownerAddr={ownerAddr}
          ownerMatches={ownerMatches}
          busy={busy}
          walletExtra={<>
            <button type="button" className="apyx-seg-btn" disabled={busy !== null || indepState.loading} onClick={() => void handleRefreshIndependentSnapshot(false)}>
              {busy === 'indep-snap' || indepState.loading ? '独立读取中…' : '从钱包节点刷新链上状态'}
            </button>
            {indepState.stale && !indepState.loading ? (
              <span className="apyx-pill warn" title={indepState.lastError ?? indepState.staleReason ?? undefined}>独立快照已失效，请刷新</span>
            ) : null}
            {canToggleOffline ? (
              <button
                type="button"
                className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
                disabled={busy !== null}
                onClick={() => onOfflineEmergencyChange?.(!effectiveOffline)}
              >
                {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
              </button>
            ) : null}
          </>}
          readOnly={{
            statusTone: readOnlyCheck ? (indepState.stale ? 'warn' : 'ok') : 'warn',
            statusText: readOnlyCheck
              ? (indepState.loading ? `独立只读 RPC 刷新中（${readOnlyCheck.host}）…` : indepState.stale ? `独立快照已失效（${readOnlyCheck.host}，请刷新）` : `独立只读 RPC 已核验（${readOnlyCheck.host}）`)
              : '未完成本机独立链上核验 · 正向入金/启路由/改参/ownerDeLoop 已锁定',
            actions: <>
              {canToggleOffline ? (
                <button
                  type="button"
                  className={`apyx-seg-btn${effectiveOffline ? ' active' : ''}`}
                  disabled={busy !== null}
                  onClick={() => onOfflineEmergencyChange?.(!effectiveOffline)}
                >
                  {effectiveOffline ? '退出纯本机应急恢复模式' : '切换至纯本机应急恢复模式'}
                </button>
              ) : null}
              {readOnlyCheck ? <>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null || indepState.loading} onClick={() => void handleRefreshIndependentSnapshot(false)}>{busy === 'indep-snap' || indepState.loading ? '刷新中…' : '刷新独立链上状态'}</button>
                <button type="button" className="apyx-seg-btn" disabled={busy !== null} onClick={() => { setReadOnlyCheck(null); setIndepPendingOwner(null); indepCtrl.invalidate('已手动清除只读 RPC 核验'); setExportedPreview(null); setAdvPreview(null); }}>清除只读核验</button>
              </> : null}
            </>,
            footnote: <>纯 Safe 无浏览器钱包插件时，使用白名单内的 4 个独立主网只读 RPC 完成 <code>eth_getCode</code> + <code>getState()</code> + 仓位核验；如需自定义节点，请连接浏览器钱包插件。未核验前仅开放停机/禁路由/提资离线编码。</>,
            rpcUrl: readOnlyRpcUrl,
            setRpcUrl: nextUrl => {
              setReadOnlyRpcUrl(nextUrl);
              if (readOnlyCheck && readOnlyCheck.url !== nextUrl) {
                setReadOnlyCheck(null);
                setIndepPendingOwner(null);
                indepCtrl.invalidate('独立只读 RPC 地址已切换，旧快照已作废');
                setExportedPreview(null);
                setAdvPreview(null);
              }
            },
            onVerify: url => void handleVerifyReadOnlyRpc(url),
            verifyContent: <><ShieldCheck size={14} aria-hidden="true" /> {busy === 'ro-rpc' ? '核验中…' : '独立链上核验'}</>,
            error: readOnlyError,
          }}
        />

        {/* P2-7 / P1-18：后端宕机、异常或冲突时提供纯本机应急恢复通道（防 DoS） */}
        {(effectiveOffline || liveError || Boolean(binding && effectiveBackendConflict)) ? (
          <OfflineEmergencyBanner
            effectiveOffline={effectiveOffline}
            canToggleOffline={canToggleOffline}
            toggleDisabled={busy !== null}
            onToggleOffline={() => onOfflineEmergencyChange?.(!effectiveOffline)}
            offlineText={`当前处于纯本机应急恢复模式：已忽略不可信后端字段${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}，冷钱包仍可按本机固定 5 元组独立执行禁用路由器、暂停、撤权、提资、接管与 ownerDeLoop 逃生（严禁正向入金/启用路由）。`}
            degradedText={`检测到后端异常或状态冲突${effectiveBackendConflict ? `（${effectiveBackendConflict}）` : ''}：可切换至纯本机应急恢复模式绕过后端独立编码恢复交易。`}
            pauseWalletDisabled={busy !== null || !canSignOwner || Boolean(recoveryError)}
            pauseWalletTitle={ownerBtnTip}
            onPauseWallet={() => void executeOwnerAction('pause-w', { action: 'pause', vaultAddress: vaultAddr }, 'wallet', { title: '应急暂停循环贷金库 (pause)' })}
            pauseSafeDisabled={busy !== null || Boolean(recoveryError)}
            onPauseSafe={() => void executeOwnerAction('pause-s', { action: 'pause', vaultAddress: vaultAddr }, 'safe', { title: '应急暂停循环贷金库 (pause)' })}
          />
        ) : null}

        {/* 6 张高频冷钱包操作卡与离线 Safe 导出抽屉 */}
        <QuickOpsSection ctrl={ctrl} />

        {/* 折叠：完整 20 项底层 Owner Calldata 工具 + RPC 节点与解绑管理 */}
        <AdvancedOwnerSection ctrl={ctrl} />
      </div>
    </details>
  </div>;
}
