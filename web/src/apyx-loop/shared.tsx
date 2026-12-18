// Apyx 循环贷金库面板共享类型、预演格式化与护栏输入网格组件。
import { APYX_DECIMALS } from '../../../src/apyx/contracts.ts';
import { Callout } from '../StateViews.tsx';
import { parseDecimalToScaledString } from '../apyx-exec-form.ts';
import { evaluateOwnerDeLoopOracleFloor, formatHealthFactor1e4, formatLtvBps, formatRawToken, resolveKnownEscapeRouterLabel } from '../apyx-flash-loop-form.ts';
import type { FlashLoopGuardDraft, FlashLoopOwnerCalldataReply, FlashLoopVaultIntent } from '../apyx-flash-loop-form.ts';
import type { IndependentFlashLoopSnapshot, VerifiedFlashLoopPositionState, VerifiedOwnerDeLoopSimulation } from '../apyx-flash-loop-intent.ts';
import type { Eip1193Provider } from '../eth-browser-wallet.ts';

export const FL_BROWSER_TX_NS = 'flash-loop';

const FL_OFFLINE_RECOVERY_HINT_TAG = Symbol('flOfflineRecoveryHint');
export function markFlSuggestOffline(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) {
    try {
      (err as Record<symbol, unknown>)[FL_OFFLINE_RECOVERY_HINT_TAG] = true;
    } catch { /* ignore */ }
  }
  return err;
}
export function hasFlSuggestOfflineHint(err: unknown): boolean {
  return typeof err === 'object' && err !== null && Boolean((err as Record<symbol, unknown>)[FL_OFFLINE_RECOVERY_HINT_TAG]);
}

export interface FlashLoopPreview {
  intent: FlashLoopVaultIntent;
  call: FlashLoopOwnerCalldataReply;
  provider: Eip1193Provider | null;
  unverifiedOffline: boolean;
  localEmergencyBypass: boolean;
  verifyOpts?: { allowZeroRepay?: boolean; allowLowOracleFloor?: boolean };
  onchainOperator?: string;
  onchainPosition?: VerifiedFlashLoopPositionState;
  deLoopSimulation?: VerifiedOwnerDeLoopSimulation;
}

export interface ReadOnlyFlVerification {
  url: string;
  host: string;
  provider: Eip1193Provider;
  snapshot: IndependentFlashLoopSnapshot;
}

export function formatSignedLoanDelta(
  deltaRaw: bigint,
  loanDecimals: number = APYX_DECIMALS.usdc,
  loanSymbol: string = loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC',
): string {
  const sign = deltaRaw < 0n ? '-' : '+';
  const abs = deltaRaw < 0n ? -deltaRaw : deltaRaw;
  return `${sign}${formatRawToken(abs.toString(), loanDecimals, 4)} ${loanSymbol}`;
}

export function formatDeLoopSimulationLines(
  intent: Extract<FlashLoopVaultIntent, { action: 'ownerDeLoop' }>,
  pos?: VerifiedFlashLoopPositionState,
  sim?: VerifiedOwnerDeLoopSimulation,
  loanDecimals: number = APYX_DECIMALS.usdc,
  loanSymbol: string = loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC',
  adapterAddress?: string | null,
): string[] {
  const routerLabel = sim?.decodedRoute.routerLabel ?? resolveKnownEscapeRouterLabel(intent.router, adapterAddress) ?? '未知路由器';
  const lines = [
    `路由器：${routerLabel} (${intent.router})`,
    `还债份额 repayShares：${intent.repayShares}`,
    `撤出抵押 withdrawCollateral：${formatRawToken(intent.withdrawCollateral, APYX_DECIMALS.apyUsd, 6)} apyUSD`,
    `最低收回 minLoanOut：${formatRawToken(intent.minLoanOut, loanDecimals, 6)} ${loanSymbol}`,
    `截止块高 deadlineBlock：#${intent.deadlineBlock}`,
  ];
  if (sim) {
    lines.push(
      `routerData 本地解码：${sim.decodedRoute.summary}`,
      `已证明安全项：${sim.decodedRoute.provenChecks.join('、')}`,
      ...(sim.decodedRoute.unprovenAspects.length > 0
        ? [`⚠️ 未证明盲区：${sim.decodedRoute.unprovenAspects.join('；')}`]
        : []),
      ...(sim.decodedRoute.unknownPools.length > 0
        ? [`⚠️ 非白名单中间池/执行器：${sim.decodedRoute.unknownPools.join('、')}`]
        : []),
      `routerData keccak256：${sim.decodedRoute.dataHash}`,
      `独立预言机参考产出：${formatRawToken(sim.oracleFloor.oracleReferenceLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}（${(sim.oracleFloor.safeFloorRatioBps / 100).toFixed(2)}% 安全底线 ${formatRawToken(sim.oracleFloor.safeFloorLoanOutRaw.toString(), loanDecimals, 4)} ${loanSymbol}）`,
      `minLoanOut / 独立预言机：${(sim.oracleFloor.minOutToOracleBps / 100).toFixed(2)}%（较预言机${sim.oracleFloor.discountVsOraclePct >= 0 ? `折价 ${sim.oracleFloor.discountVsOraclePct.toFixed(2)}%` : `溢价 ${(-sim.oracleFloor.discountVsOraclePct).toFixed(2)}%`}）${sim.oracleFloor.belowSafeFloor ? ' ⚠️ 低于安全底线（已显式确认）' : ''}`,
      ...(sim.oracleFloor.mevSpreadVsSimBps !== null
        ? [`预演换回相对 minLoanOut 滑点留白（MEV 敞口）：${(sim.oracleFloor.mevSpreadVsSimBps / 100).toFixed(2)}%${sim.oracleFloor.mevSpreadVsSimBps > 500 ? ' ⚠️ 超过 5%，建议提高 minLoanOut' : ''}`]
        : []),
      `eth_call 预演还债：${formatRawToken(sim.repayAssets.toString(), loanDecimals, 4)} ${loanSymbol}`,
      `eth_call 预演换回：${formatRawToken(sim.loanFromSwap.toString(), loanDecimals, 4)} ${loanSymbol}`,
      `eth_call 预演净收回 loanToken：${formatSignedLoanDelta(sim.netLoanDelta, loanDecimals, loanSymbol)}`,
    );
  }
  if (pos) {
    lines.push(
      `链上实际仓位（独立节点）：抵押 ${formatRawToken(pos.collateral.toString(), APYX_DECIMALS.apyUsd, 4)} apyUSD · 负债 ${formatRawToken(pos.debt.toString(), loanDecimals, 4)} ${loanSymbol} · borrowShares=${pos.borrowShares.toString()} · LTV ${formatLtvBps(Number(pos.ltvBps))} · HF ${formatHealthFactor1e4(Number(pos.healthFactor1e4))}`,
    );
  }
  return lines;
}

export function computeDeLoopOracleFloor(
  withdrawStr: string,
  minLoanStr: string,
  oraclePriceRaw: bigint,
  loanDecimals: number,
  loanSymbol: string,
) {
  const parsedWithdraw = withdrawStr.trim()
    ? parseDecimalToScaledString(withdrawStr, APYX_DECIMALS.apyUsd, '撤出抵押 apyUSD', { minRaw: 1n })
    : null;
  const parsedMinLoan = minLoanStr.trim()
    ? parseDecimalToScaledString(minLoanStr, loanDecimals, `最低收回 ${loanSymbol}`, { minRaw: 1n })
    : null;
  const preview = oraclePriceRaw > 0n && parsedWithdraw?.ok
    ? evaluateOwnerDeLoopOracleFloor({
      withdrawCollateralRaw: BigInt(parsedWithdraw.value),
      oraclePriceRaw,
      quotedMinLoanOutRaw: parsedMinLoan?.ok ? BigInt(parsedMinLoan.value) : 0n,
      loanDecimals,
      loanSymbol,
    })
    : null;
  return { preview, floor: parsedMinLoan?.ok ? preview : null, parsedWithdraw, parsedMinLoan };
}

export function DeLoopSimulationNotice({
  preview,
  loanDecimals,
  loanSymbol,
  adapterAddress,
}: {
  preview: FlashLoopPreview | null;
  loanDecimals: number;
  loanSymbol: string;
  adapterAddress?: string | null;
}) {
  if (preview?.intent.action !== 'ownerDeLoop' || !preview.deLoopSimulation) return null;
  return (
    <Callout tone="info">
      <div className="apyx-stack">
        <strong>ownerDeLoop 独立节点预演与解码摘要：</strong>
        {formatDeLoopSimulationLines(preview.intent, preview.onchainPosition, preview.deLoopSimulation, loanDecimals, loanSymbol, adapterAddress).map((line, i) => (
          <span key={i} className="apyx-mono-sub">{line}</span>
        ))}
      </div>
    </Callout>
  );
}

export const GUARD_TEXT_FIELDS: readonly [Exclude<keyof FlashLoopGuardDraft, 'allowOperatorDeLoop'>, string, string][] = [
  ['maxBuyPrice', '静态最高买价（loan/apyUSD 小数单价，0.10–5.00，非 1e8 整数）', '例如 1.02'],
  ['minSellPrice', '静态最低卖价（loan/apyUSD 小数单价，0.10–5.00，非 1e8 整数）', '例如 1.05'],
  ['emergencyMinSellPrice', '紧急降杠杆最低卖价（loan/apyUSD，0.10–5.00，须 ≤ 最低卖价）', '例如 0.80'],
  ['maxLtvBps', 'LTV 上限（bps，1000–8599，须低于 LLTV）', '6800'],
  ['emergencyLtvBps', '紧急降杠杆触发 LTV（bps，降价时须 ≥ maxLtvBps+200 且 < LLTV）', '7500'],
  ['maxTotalDebt', '总负债上限（loanToken）', '50000'],
  ['maxDebtIncreasePerTx', '单笔新增负债上限', '25000'],
  ['maxEquityPerTx', '单笔本金上限', '20000'],
  ['maxEquityTopUpPerTx', '单笔平仓补债上限（maxEquityTopUpPerTx）', '2000'],
  ['maxBribeEth', '单笔 Operator 贿赂硬顶（ETH，默认 0 禁用）', '0'],
];

export function GuardFieldsGrid({ guard, onChange, disabled }: {
  guard: FlashLoopGuardDraft; onChange: (patch: Partial<FlashLoopGuardDraft>) => void; disabled?: boolean;
}) {
  return <div className="apyx-form-grid">
    {GUARD_TEXT_FIELDS.map(([key, label, placeholder]) => (
      <div key={key} className="apyx-field">
        <label>{label}</label>
        <input type="text" disabled={disabled} value={guard[key]} onChange={e => onChange({ [key]: e.target.value })} placeholder={placeholder} />
      </div>
    ))}
    <label className="apyx-check apyx-field-span-3">
      <input type="checkbox" disabled={disabled} checked={guard.allowOperatorDeLoop} onChange={e => onChange({ allowOperatorDeLoop: e.target.checked })} />
      <span>允许 Operator 热钱包平仓（开启时最低卖价须高于最高买价）</span>
    </label>
  </div>;
}

export interface RouterDecodeState {
  status: 'idle' | 'ok' | 'error';
  summary?: string;
  dataHash?: string;
  intermediateHopsVerified?: boolean;
  zeroFeeSplitProven?: boolean;
  provenChecks?: string[];
  unprovenAspects?: string[];
  unknownPools?: string[];
  error?: string;
}
