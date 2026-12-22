// OKX 原生 1:3 多账户 40× 甜点档全局单令牌轮转调度器（纯规划与策略计算模块，零副作用与循环依赖）。
// 实现：
// 1. 同主账户（mainUid）分组识别（脱敏展示，防跨子账户 SMP）；
// 2. 水位最低优先轮转排序（ewyQty / effectiveMaxEwy 升序 → ewyQty 升序 → lastTokenAt 升序 → accountId 升序）；
// 3. 40× 甜点档 EWY 硬帽 + 20× KORU 硬帽精确 bigint 裁剪与开仓分摊模拟；
// 4. 池级串行只减平仓分摊规划与最高待平余量优先排序；
// 5. 收盘 1:3 调仓 950 股第 2 档红线保护与「先串行减多、后串行加多」SMP 防护排程。
import { add, cmp, fromUnits, isZero, min as decMin, mul, sub, units } from '../../decimal.ts';
import { maskOkx } from '../../live/okx-account.ts';
import {
  classifyEwyTierStatus,
  computeKoruHedgeQty,
  computeMaxEwySharesForKoruCap,
  computeRemainingShareCap,
  divFloorToStep,
  floorToStep,
  numberToDecimal,
} from './pricing.ts';
import {
  OKX_EWY_TIER2_CROSSOVER_SHARES,
  type OkxKoruCloseAccountAllocation,
  type OkxKoruConfig,
  type OkxKoruOpenAccountAllocation,
  type OkxKoruPoolAccountRecord,
  type OkxKoruRebalanceAccountAllocation,
  type OkxKoruTierCrossAccount,
  type OkxPosMode,
} from './types.ts';

export const MAX_PLANNED_SLICES = 1_000;
const TIER2_LINE_STR = String(OKX_EWY_TIER2_CROSSOVER_SHARES);

const round2 = (v: number): number => Math.round(v * 100) / 100;

export function effectiveMaxEwyShares(
  account: Pick<OkxKoruPoolAccountRecord, 'maxEwySharesOverride'>,
  config: Pick<OkxKoruConfig, 'defaultMaxEwySharesPerAccount'>,
): number {
  return account.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount;
}

export function effectiveMaxKoruShares(
  account: Pick<OkxKoruPoolAccountRecord, 'maxKoruSharesOverride'>,
  config: Pick<OkxKoruConfig, 'defaultMaxKoruSharesPerAccount'>,
): number {
  return account.maxKoruSharesOverride ?? config.defaultMaxKoruSharesPerAccount;
}

/**
 * 识别共享同一 OKX 主账户（mainUid）的多账户组，供 UI 展示 SMP 串行保护提示。
 * 返回值按 accountId 映射到脱敏分组标签（绝不透出任何明文 UID / mainUid）。
 */
export function computeSharedMainUidGroups(
  accounts: readonly { accountId: string; uid: string; mainUid: string | null }[],
): { groupByAccountId: Map<string, string>; hasSharedMainUid: boolean } {
  const membersByMaster = new Map<string, string[]>();
  for (const acct of accounts) {
    const master = acct.mainUid && acct.mainUid.trim().length > 0 ? acct.mainUid.trim() : acct.uid.trim();
    if (!master) continue;
    const bucket = membersByMaster.get(master) ?? [];
    bucket.push(acct.accountId);
    membersByMaster.set(master, bucket);
  }
  const groupByAccountId = new Map<string, string>();
  let hasSharedMainUid = false;
  for (const [master, memberIds] of membersByMaster) {
    if (memberIds.length < 2) continue;
    hasSharedMainUid = true;
    const label = `同主号 ${maskOkx(master) ?? '***'}`;
    for (const id of memberIds) {
      groupByAccountId.set(id, label);
    }
  }
  return { groupByAccountId, hasSharedMainUid };
}

/** 单批下单上限裁剪：严格遵守硬帽与单批上限，仅在不超硬帽的前提下合并严格小于 minSz 的极小尾差（B-P2-3）。 */
export function computeBoundedSliceQty(
  remaining: string,
  maxSliceQty: string,
  minSz: string,
  lotSz: string,
  hardMaxQty?: string,
): string {
  let cappedRem = remaining;
  if (hardMaxQty !== undefined) {
    if (cmp(hardMaxQty, '0') <= 0) return '0';
    cappedRem = decMin(remaining, hardMaxQty);
  }
  if (cmp(cappedRem, '0') <= 0) return '0';
  const effectiveCap = cmp(maxSliceQty, minSz) >= 0 ? maxSliceQty : cappedRem;
  let qty = decMin(cappedRem, effectiveCap);
  if (cmp(cappedRem, qty) > 0) {
    const tail = sub(cappedRem, qty);
    if (cmp(tail, minSz) < 0) {
      qty = cappedRem;
    }
  }
  return floorToStep(qty, lotSz);
}

/** 计算单账户在 EWY 40× 硬帽与 KORU 20× 硬帽双重约束下的剩余可开仓 EWY 股数（精确 bigint 定点）。 */
export function computeAccountOpenHeadroomEwy(params: {
  currentEwyQty: string;
  inflightEwyQty: string;
  currentKoruQty: string;
  inflightKoruQty?: string;
  effectiveMaxEwy: number;
  effectiveMaxKoru: number;
  ewyIndexPx: string;
  koruIndexPx: string;
  ewyLotSz: string;
  koruLotSz: string;
}): {
  ewyRemainingCap: string;
  koruRemainingCap: string;
  ewyCapByKoru: string;
  headroomEwy: string;
} {
  const ewyRemainingCap = computeRemainingShareCap(
    params.currentEwyQty,
    params.inflightEwyQty,
    params.effectiveMaxEwy,
    params.ewyLotSz,
  );
  const koruRemainingCap = computeRemainingShareCap(
    params.currentKoruQty,
    params.inflightKoruQty ?? '0',
    params.effectiveMaxKoru,
    params.koruLotSz,
  );
  const ewyCapByKoru = computeMaxEwySharesForKoruCap(
    koruRemainingCap,
    params.ewyIndexPx,
    params.koruIndexPx,
    params.ewyLotSz,
  );
  const headroomEwy = floorToStep(decMin(ewyRemainingCap, ewyCapByKoru), params.ewyLotSz);
  return { ewyRemainingCap, koruRemainingCap, ewyCapByKoru, headroomEwy };
}

export interface OpenWaterLevelCandidate {
  accountId: string;
  ewyQty: string;
  effectiveMaxEwy: number;
  lastTokenAt: number;
}

/**
 * 水位最低优先比较器（纯 bigint 交叉相乘，零浮点误差）：
 * 1. ewyQty / effectiveMaxEwy 升序
 * 2. ewyQty 升序
 * 3. lastTokenAt 升序（刚用过令牌者排后，自然形成 A→B→C→A 轮转）
 * 4. accountId 字典序升序
 */
export function compareOpenWaterLevel(a: OpenWaterLevelCandidate, b: OpenWaterLevelCandidate): number {
  const aQty = units(a.ewyQty);
  const bQty = units(b.ewyQty);
  const aCap = units(numberToDecimal(Math.max(a.effectiveMaxEwy, 1e-8)));
  const bCap = units(numberToDecimal(Math.max(b.effectiveMaxEwy, 1e-8)));
  const left = aQty * bCap;
  const right = bQty * aCap;
  if (left !== right) return left < right ? -1 : 1;
  if (aQty !== bQty) return aQty < bQty ? -1 : 1;
  if (a.lastTokenAt !== b.lastTokenAt) return a.lastTokenAt - b.lastTokenAt;
  return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
}

export interface PoolOpenCandidateInput {
  accountId: string;
  label: string;
  uidMasked: string;
  posMode: OkxPosMode;
  currentEwyQty: string;
  currentKoruQty: string;
  effectiveMaxEwyShares: number;
  effectiveMaxKoruShares: number;
  availUsdt: string | null;
  ewyLeverage: string | null;
  koruLeverage: string | null;
  skippedReason: string | null;
}

export interface PlanPoolOpenParams {
  candidates: readonly PoolOpenCandidateInput[];
  targetTotalEwyQty: string;
  sliceEwyNotionalUsd: number;
  ewyBestBid: string;
  ewyIndexPx: string;
  koruIndexPx: string;
  ewyLotSz: string;
  ewyMinSz: string;
  ewyMaxLmtAmt: string;
  koruLotSz: string;
  koruMinSz: string;
}

export interface PlanPoolOpenResult {
  allocatedEwyQty: string;
  unallocatedEwyQty: string;
  estTotalKoruQty: string;
  plannedSlices: number;
  tooManySlices: boolean;
  allCapped: boolean;
  rotationOrder: string[];
  allocations: OkxKoruOpenAccountAllocation[];
}

/** 模拟全局单令牌最低水位轮转开仓分摊计划（供 previewOpen 展示与容量校验）。 */
export function planPoolOpen(params: PlanPoolOpenParams): PlanPoolOpenResult {
  const {
    candidates,
    targetTotalEwyQty,
    sliceEwyNotionalUsd,
    ewyBestBid,
    ewyIndexPx,
    koruIndexPx,
    ewyLotSz,
    ewyMinSz,
    ewyMaxLmtAmt,
    koruLotSz,
  } = params;

  const sliceNotionalCap = Math.min(sliceEwyNotionalUsd, Number(ewyMaxLmtAmt));
  const maxSliceEwy = divFloorToStep(numberToDecimal(sliceNotionalCap), ewyBestBid, ewyLotSz);
  const hardMaxLmtEwy = divFloorToStep(ewyMaxLmtAmt, ewyBestBid, ewyLotSz);

  interface SimAccount {
    input: PoolOpenCandidateInput;
    simEwyQty: string;
    simKoruQty: string;
    plannedEwyQty: string;
    plannedKoruEstQty: string;
    plannedSlices: number;
    lastTokenAt: number;
    capped: boolean;
    initialHeadroomZero: boolean;
    skippedReason: string | null;
  }

  const sims: SimAccount[] = candidates.map(input => {
    if (input.skippedReason !== null) {
      return {
        input,
        simEwyQty: input.currentEwyQty,
        simKoruQty: input.currentKoruQty,
        plannedEwyQty: '0',
        plannedKoruEstQty: '0',
        plannedSlices: 0,
        lastTokenAt: 0,
        capped: false,
        initialHeadroomZero: false,
        skippedReason: input.skippedReason,
      };
    }
    const { headroomEwy } = computeAccountOpenHeadroomEwy({
      currentEwyQty: input.currentEwyQty,
      inflightEwyQty: '0',
      currentKoruQty: input.currentKoruQty,
      effectiveMaxEwy: input.effectiveMaxEwyShares,
      effectiveMaxKoru: input.effectiveMaxKoruShares,
      ewyIndexPx,
      koruIndexPx,
      ewyLotSz,
      koruLotSz,
    });
    const initCapped = cmp(headroomEwy, ewyMinSz) < 0;
    return {
      input,
      simEwyQty: input.currentEwyQty,
      simKoruQty: input.currentKoruQty,
      plannedEwyQty: '0',
      plannedKoruEstQty: '0',
      plannedSlices: 0,
      lastTokenAt: 0,
      capped: initCapped,
      initialHeadroomZero: initCapped,
      skippedReason: initCapped ? '已达单账户 EWY/KORU 硬帽上限，自动移出本轮开仓轮转' : null,
    };
  });

  let remaining = floorToStep(targetTotalEwyQty, ewyLotSz);
  let totalPlannedSlices = 0;
  let tokenSeq = 0;
  let tooManySlices = false;
  const rotationOrder: string[] = [];
  const seenRotation = new Set<string>();

  while (cmp(remaining, ewyMinSz) >= 0) {
    const eligible: { sim: SimAccount; headroomEwy: string }[] = [];
    for (const sim of sims) {
      if (sim.skippedReason !== null || sim.capped) continue;
      const { headroomEwy } = computeAccountOpenHeadroomEwy({
        currentEwyQty: sim.simEwyQty,
        inflightEwyQty: '0',
        currentKoruQty: sim.simKoruQty,
        effectiveMaxEwy: sim.input.effectiveMaxEwyShares,
        effectiveMaxKoru: sim.input.effectiveMaxKoruShares,
        ewyIndexPx,
        koruIndexPx,
        ewyLotSz,
        koruLotSz,
      });
      if (cmp(headroomEwy, ewyMinSz) < 0) {
        sim.capped = true;
        continue;
      }
      eligible.push({ sim, headroomEwy });
    }
    if (eligible.length === 0) break;

    eligible.sort((a, b) => compareOpenWaterLevel(
      {
        accountId: a.sim.input.accountId,
        ewyQty: a.sim.simEwyQty,
        effectiveMaxEwy: a.sim.input.effectiveMaxEwyShares,
        lastTokenAt: a.sim.lastTokenAt,
      },
      {
        accountId: b.sim.input.accountId,
        ewyQty: b.sim.simEwyQty,
        effectiveMaxEwy: b.sim.input.effectiveMaxEwyShares,
        lastTokenAt: b.sim.lastTokenAt,
      },
    ));

    const picked = eligible[0]!;
    const hardCap = decMin(hardMaxLmtEwy, picked.headroomEwy);
    const sliceQty = computeBoundedSliceQty(remaining, maxSliceEwy, ewyMinSz, ewyLotSz, hardCap);
    if (cmp(sliceQty, ewyMinSz) < 0) {
      picked.sim.capped = true;
      continue;
    }

    totalPlannedSlices++;
    if (totalPlannedSlices > MAX_PLANNED_SLICES) {
      tooManySlices = true;
      break;
    }

    const sliceKoru = computeKoruHedgeQty(sliceQty, ewyIndexPx, koruIndexPx, koruLotSz);
    picked.sim.simEwyQty = add(picked.sim.simEwyQty, sliceQty);
    picked.sim.simKoruQty = add(picked.sim.simKoruQty, sliceKoru);
    picked.sim.plannedEwyQty = add(picked.sim.plannedEwyQty, sliceQty);
    picked.sim.plannedKoruEstQty = add(picked.sim.plannedKoruEstQty, sliceKoru);
    picked.sim.plannedSlices += 1;
    picked.sim.lastTokenAt = ++tokenSeq;
    if (!seenRotation.has(picked.sim.input.accountId)) {
      seenRotation.add(picked.sim.input.accountId);
      rotationOrder.push(picked.sim.input.accountId);
    }

    // 检查投后是否触帽
    const afterHeadroom = computeAccountOpenHeadroomEwy({
      currentEwyQty: picked.sim.simEwyQty,
      inflightEwyQty: '0',
      currentKoruQty: picked.sim.simKoruQty,
      effectiveMaxEwy: picked.sim.input.effectiveMaxEwyShares,
      effectiveMaxKoru: picked.sim.input.effectiveMaxKoruShares,
      ewyIndexPx,
      koruIndexPx,
      ewyLotSz,
      koruLotSz,
    });
    if (cmp(afterHeadroom.headroomEwy, ewyMinSz) < 0) {
      picked.sim.capped = true;
    }

    remaining = cmp(remaining, sliceQty) > 0 ? sub(remaining, sliceQty) : '0';
  }

  let allocatedEwyQty = '0';
  let estTotalKoruQty = '0';
  const allocations: OkxKoruOpenAccountAllocation[] = sims.map(sim => {
    allocatedEwyQty = add(allocatedEwyQty, sim.plannedEwyQty);
    estTotalKoruQty = add(estTotalKoruQty, sim.plannedKoruEstQty);
    const ewyNotional = Number(sim.plannedEwyQty) * Number(ewyBestBid);
    const koruNotional = Number(sim.plannedKoruEstQty) * Number(koruIndexPx);
    const ewyLev = sim.input.ewyLeverage ? Number(sim.input.ewyLeverage) : null;
    const koruLev = sim.input.koruLeverage ? Number(sim.input.koruLeverage) : null;
    const estRequiredMarginUsd = !isZero(sim.plannedEwyQty) && ewyLev && ewyLev > 0 && koruLev && koruLev > 0
      ? round2(ewyNotional / ewyLev + koruNotional / koruLev)
      : null;
    return {
      accountId: sim.input.accountId,
      label: sim.input.label,
      uidMasked: sim.input.uidMasked,
      posMode: sim.input.posMode,
      currentEwyQty: sim.input.currentEwyQty,
      plannedEwyQty: sim.plannedEwyQty,
      projectedEwyQty: sim.simEwyQty,
      effectiveMaxEwyShares: sim.input.effectiveMaxEwyShares,
      projectedEwyTier: classifyEwyTierStatus(sim.simEwyQty, sim.input.effectiveMaxEwyShares),
      currentKoruQty: sim.input.currentKoruQty,
      plannedKoruEstQty: sim.plannedKoruEstQty,
      projectedKoruQty: sim.simKoruQty,
      plannedSlices: sim.plannedSlices,
      estRequiredMarginUsd,
      availUsdt: sim.input.availUsdt,
      ewyLeverage: sim.input.ewyLeverage,
      koruLeverage: sim.input.koruLeverage,
      cappedByAccountLimit: sim.capped,
      skippedReason: sim.skippedReason,
    };
  });

  const cleanTarget = floorToStep(targetTotalEwyQty, ewyLotSz);
  const unallocatedEwyQty = cmp(cleanTarget, allocatedEwyQty) > 0
    ? floorToStep(sub(cleanTarget, allocatedEwyQty), ewyLotSz)
    : '0';
  const hadNonSkippedCandidate = sims.some(s => s.input.skippedReason === null);
  const allCapped = hadNonSkippedCandidate && isZero(allocatedEwyQty);

  return {
    allocatedEwyQty,
    unallocatedEwyQty,
    estTotalKoruQty,
    plannedSlices: totalPlannedSlices,
    tooManySlices,
    allCapped,
    rotationOrder,
    allocations,
  };
}

export interface PoolCloseCandidateInput {
  accountId: string;
  label: string;
  uidMasked: string;
  posMode: OkxPosMode;
  currentEwyQty: string;
  currentKoruQty: string;
  effectiveMaxEwyShares?: number;
  skippedReason: string | null;
}

export interface PlanPoolCloseParams {
  candidates: readonly PoolCloseCandidateInput[];
  fullClose: boolean;
  closeRatio?: number;
  ewyCloseQty?: string;
  sliceEwyNotionalUsd: number;
  ewyBestAsk: string;
  ewyLotSz: string;
  ewyMinSz: string;
  koruLotSz: string;
  koruMinSz: string;
}

export interface PlanPoolCloseResult {
  fullClose: boolean;
  closeRatio: number;
  totalCloseEwyQty: string;
  totalEstCloseKoruQty: string;
  plannedSlices: number;
  tooManySlices: boolean;
  rotationOrder: string[];
  allocations: OkxKoruCloseAccountAllocation[];
}

/** 规划全池或单号只减平仓分摊（按待平 EWY 剩余量最高优先排程均衡降险）。 */
export function planPoolClose(params: PlanPoolCloseParams): PlanPoolCloseResult {
  const {
    candidates,
    sliceEwyNotionalUsd,
    ewyBestAsk,
    ewyLotSz,
    koruLotSz,
  } = params;

  const activeCandidates = candidates.filter(c => c.skippedReason === null);
  let totalOpenEwy = '0';
  let totalOpenKoru = '0';
  for (const c of activeCandidates) {
    totalOpenEwy = add(totalOpenEwy, c.currentEwyQty);
    totalOpenKoru = add(totalOpenKoru, c.currentKoruQty);
  }

  let fullClose = params.fullClose;
  let closeRatio = 1;
  const closeByAccount = new Map<string, { ewy: string; koru: string }>();

  if (fullClose) {
    closeRatio = 1;
    for (const c of activeCandidates) {
      closeByAccount.set(c.accountId, { ewy: c.currentEwyQty, koru: c.currentKoruQty });
    }
  } else if (params.ewyCloseQty !== undefined) {
    const requestedEwy = floorToStep(params.ewyCloseQty, ewyLotSz);
    if (cmp(requestedEwy, totalOpenEwy) >= 0) {
      fullClose = true;
      closeRatio = 1;
      for (const c of activeCandidates) {
        closeByAccount.set(c.accountId, { ewy: c.currentEwyQty, koru: c.currentKoruQty });
      }
    } else {
      closeRatio = !isZero(totalOpenEwy) ? Number(requestedEwy) / Number(totalOpenEwy) : 0;
      let allocated = '0';
      // 按各号当前 EWY 占池比精确分摊
      const sortedByEwyDesc = [...activeCandidates].sort((a, b) => {
        const d = cmp(b.currentEwyQty, a.currentEwyQty);
        if (d !== 0) return d;
        return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
      });
      for (const c of sortedByEwyDesc) {
        if (isZero(c.currentEwyQty)) {
          closeByAccount.set(c.accountId, { ewy: '0', koru: '0' });
          continue;
        }
        const share = divFloorToStep(mul(requestedEwy, c.currentEwyQty), totalOpenEwy, ewyLotSz);
        const bounded = decMin(share, c.currentEwyQty);
        allocated = add(allocated, bounded);
        const koruEst = !isZero(c.currentEwyQty)
          ? divFloorToStep(mul(c.currentKoruQty, bounded), c.currentEwyQty, koruLotSz)
          : '0';
        closeByAccount.set(c.accountId, { ewy: bounded, koru: koruEst });
      }
      // 补齐因 floorToStep 产生的极小步长尾差（优先补给仍有余量且持仓最高者）
      let rem = cmp(requestedEwy, allocated) > 0 ? sub(requestedEwy, allocated) : '0';
      for (const c of sortedByEwyDesc) {
        if (cmp(rem, ewyLotSz) < 0) break;
        const cur = closeByAccount.get(c.accountId)!;
        const avail = cmp(c.currentEwyQty, cur.ewy) > 0 ? sub(c.currentEwyQty, cur.ewy) : '0';
        if (cmp(avail, ewyLotSz) < 0) continue;
        const extra = floorToStep(decMin(rem, avail), ewyLotSz);
        if (isZero(extra)) continue;
        const nextEwy = add(cur.ewy, extra);
        const nextKoru = !isZero(c.currentEwyQty)
          ? divFloorToStep(mul(c.currentKoruQty, nextEwy), c.currentEwyQty, koruLotSz)
          : '0';
        closeByAccount.set(c.accountId, { ewy: nextEwy, koru: nextKoru });
        rem = cmp(rem, extra) > 0 ? sub(rem, extra) : '0';
      }
    }
  } else {
    const ratio = params.closeRatio ?? 1;
    if (ratio >= 0.9999) {
      fullClose = true;
      closeRatio = 1;
      for (const c of activeCandidates) {
        closeByAccount.set(c.accountId, { ewy: c.currentEwyQty, koru: c.currentKoruQty });
      }
    } else {
      closeRatio = ratio;
      const ratioDec = numberToDecimal(ratio, 6);
      for (const c of activeCandidates) {
        const ewy = floorToStep(mul(c.currentEwyQty, ratioDec), ewyLotSz);
        const koru = floorToStep(mul(c.currentKoruQty, ratioDec), koruLotSz);
        closeByAccount.set(c.accountId, { ewy, koru });
      }
    }
  }

  let totalCloseEwyQty = '0';
  let totalEstCloseKoruQty = '0';
  let plannedSlices = 0;
  const maxSliceEwy = divFloorToStep(numberToDecimal(sliceEwyNotionalUsd), ewyBestAsk, ewyLotSz);

  const allocations: OkxKoruCloseAccountAllocation[] = candidates.map(c => {
    if (c.skippedReason !== null) {
      return {
        accountId: c.accountId,
        label: c.label,
        uidMasked: c.uidMasked,
        posMode: c.posMode,
        currentEwyQty: c.currentEwyQty,
        closeEwyQty: '0',
        currentKoruQty: c.currentKoruQty,
        estCloseKoruQty: '0',
        plannedSlices: 0,
        skippedReason: c.skippedReason,
        ...(c.effectiveMaxEwyShares !== undefined ? { effectiveMaxEwyShares: c.effectiveMaxEwyShares } : {}),
      };
    }
    const plan = closeByAccount.get(c.accountId) ?? { ewy: '0', koru: '0' };
    totalCloseEwyQty = add(totalCloseEwyQty, plan.ewy);
    totalEstCloseKoruQty = add(totalEstCloseKoruQty, plan.koru);
    let slices = 0;
    if (!isZero(plan.ewy)) {
      let rem = plan.ewy;
      while (cmp(rem, params.ewyMinSz) >= 0 && slices <= MAX_PLANNED_SLICES) {
        const step = computeBoundedSliceQty(rem, maxSliceEwy, params.ewyMinSz, ewyLotSz);
        if (cmp(step, params.ewyMinSz) < 0) break;
        slices++;
        rem = cmp(rem, step) > 0 ? sub(rem, step) : '0';
      }
      if (slices === 0) slices = 1;
    } else if (!isZero(plan.koru)) {
      slices = 1;
    }
    plannedSlices += slices;
    return {
      accountId: c.accountId,
      label: c.label,
      uidMasked: c.uidMasked,
      posMode: c.posMode,
      currentEwyQty: c.currentEwyQty,
      closeEwyQty: plan.ewy,
      currentKoruQty: c.currentKoruQty,
      estCloseKoruQty: plan.koru,
      plannedSlices: slices,
      skippedReason: slices === 0 ? '折算待平数量低于最小下单量' : null,
      ...(c.effectiveMaxEwyShares !== undefined ? { effectiveMaxEwyShares: c.effectiveMaxEwyShares } : {}),
    };
  });

  // 按待平 EWY 剩余量最高优先生成默认轮转顺位
  const rotationOrder = allocations
    .filter(a => a.plannedSlices > 0)
    .sort((a, b) => {
      const d = cmp(b.closeEwyQty, a.closeEwyQty);
      if (d !== 0) return d;
      return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
    })
    .map(a => a.accountId);

  return {
    fullClose,
    closeRatio,
    totalCloseEwyQty,
    totalEstCloseKoruQty,
    plannedSlices,
    tooManySlices: plannedSlices > MAX_PLANNED_SLICES,
    rotationOrder,
    allocations,
  };
}

export interface CloseWaterLevelCandidate {
  accountId: string;
  remainingEwyQty: string;
  lastTokenAt: number;
}

/** 平仓轮转比较器：待平 EWY 剩余量最高优先，均衡降低全池敞口风险。 */
export function compareCloseRemainingDesc(a: CloseWaterLevelCandidate, b: CloseWaterLevelCandidate): number {
  const diff = cmp(b.remainingEwyQty, a.remainingEwyQty);
  if (diff !== 0) return diff;
  if (a.lastTokenAt !== b.lastTokenAt) return a.lastTokenAt - b.lastTokenAt;
  return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
}

export interface Tier950CheckInput {
  accountId: string;
  label: string;
  currentEwyQty: string;
  proposedDeltaEwyQty: string;
  ewyLotSz: string;
  ewyMinSz: string;
  auto: boolean;
  blockAboveTierLine: boolean;
}

export type Tier950CheckResult =
  | {
      kind: 'ok';
      finalDeltaEwyQty: string;
      cappedByTier950: false;
      tierCrossBlocked: false;
      tierCrossRequiresConfirm: false;
      tierCrossAccount: null;
    }
  | {
      kind: 'capped';
      finalDeltaEwyQty: string;
      cappedByTier950: true;
      tierCrossBlocked: true;
      tierCrossRequiresConfirm: false;
      tierCrossAccount: OkxKoruTierCrossAccount;
      note: string;
    }
  | {
      kind: 'blocked';
      tierCrossAccount: OkxKoruTierCrossAccount;
      message: string;
    }
  | {
      kind: 'requires_confirm';
      finalDeltaEwyQty: string;
      cappedByTier950: false;
      tierCrossBlocked: false;
      tierCrossRequiresConfirm: true;
      tierCrossAccount: OkxKoruTierCrossAccount;
      warning: string;
    };

/**
 * 950 股第 2 档 40× 跨档红线精确检查器（仅作用于 add_long_ewy 方向）：
 * - auto === true：绝不静默跨 950 股；current < 950 裁至 950 - current，current >= 950 硬阻断；
 * - auto === false && blockAboveTierLine === true：同上（current < 950 裁至 950 并标 tierCrossBlocked，current >= 950 阻断）；
 * - auto === false && blockAboveTierLine === false：放行完整计划但强制标 tierCrossRequiresConfirm=true，待前端显式勾选。
 */
export function evaluateTier950ForAddRebalance(input: Tier950CheckInput): Tier950CheckResult {
  const {
    accountId,
    label,
    currentEwyQty,
    proposedDeltaEwyQty,
    ewyLotSz,
    ewyMinSz,
    auto,
    blockAboveTierLine,
  } = input;

  const projectedUncapped = add(currentEwyQty, proposedDeltaEwyQty);
  if (cmp(projectedUncapped, TIER2_LINE_STR) <= 0) {
    return {
      kind: 'ok',
      finalDeltaEwyQty: proposedDeltaEwyQty,
      cappedByTier950: false,
      tierCrossBlocked: false,
      tierCrossRequiresConfirm: false,
      tierCrossAccount: null,
    };
  }

  const tierCrossAccount: OkxKoruTierCrossAccount = {
    accountId,
    label,
    currentEwyQty,
    projectedEwyQty: projectedUncapped,
    tierLineShares: OKX_EWY_TIER2_CROSSOVER_SHARES,
  };

  if (auto || blockAboveTierLine) {
    if (cmp(currentEwyQty, TIER2_LINE_STR) >= 0) {
      return {
        kind: 'blocked',
        tierCrossAccount,
        message: `账户「${label}」当前 EWY 持仓（${currentEwyQty} 股）已达或超过 ${TIER2_LINE_STR} 股第 2 档 40× 跨档红线，拦截继续加多调仓`,
      };
    }
    const headroom = floorToStep(sub(TIER2_LINE_STR, currentEwyQty), ewyLotSz);
    if (cmp(headroom, ewyMinSz) < 0) {
      return {
        kind: 'blocked',
        tierCrossAccount,
        message: `账户「${label}」距 ${TIER2_LINE_STR} 股第 2 档红线余量不足最小下单量（${ewyMinSz} 股），拦截加多调仓`,
      };
    }
    return {
      kind: 'capped',
      finalDeltaEwyQty: headroom,
      cappedByTier950: true,
      tierCrossBlocked: true,
      tierCrossRequiresConfirm: false,
      tierCrossAccount,
      note: `账户「${label}」加多计划（投后 ${projectedUncapped} 股）触碰 ${TIER2_LINE_STR} 股 40× 红线，已硬顶裁剪至 ${headroom} 股（投后 ≤ ${TIER2_LINE_STR} 股）`,
    };
  }

  return {
    kind: 'requires_confirm',
    finalDeltaEwyQty: proposedDeltaEwyQty,
    cappedByTier950: false,
    tierCrossBlocked: false,
    tierCrossRequiresConfirm: true,
    tierCrossAccount,
    warning: `账户「${label}」加多后 EWY 持仓将由 ${currentEwyQty} 股升至 ${projectedUncapped} 股，越过 ${TIER2_LINE_STR} 股第 2 档红线掉入 20× 杠杆档，需显式勾选确认`,
  };
}

/**
 * SMP 防护排程器：将可执行的收盘调仓账户强制排为
 * 「全部 reduce_long_ewy（减多）串行在前 → 全部 add_long_ewy（加多）串行在后」，
 * 杜绝同 mainUid 下跨子账户反向挂单触发 OKX 自成交保护（SMP）。
 */
export function orderRebalancePlansForSmp<T extends { accountId: string; direction: 'add_long_ewy' | 'reduce_long_ewy'; deltaEwyQty: string }>(
  plans: readonly T[],
): T[] {
  const reduces = plans
    .filter(p => p.direction === 'reduce_long_ewy')
    .sort((a, b) => {
      const d = cmp(b.deltaEwyQty, a.deltaEwyQty);
      if (d !== 0) return d;
      return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
    });
  const adds = plans
    .filter(p => p.direction === 'add_long_ewy')
    .sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  return [...reduces, ...adds];
}

export function buildRebalanceAllocationRow(params: {
  accountId: string;
  label: string;
  uidMasked: string;
  direction: 'add_long_ewy' | 'reduce_long_ewy';
  currentEwyQty: string;
  deltaEwyQty: string;
  effectiveMaxEwyShares: number;
  plannedSlices: number;
  cappedByTier950: boolean;
  cappedByGuard: boolean;
  guardNotes: string[];
  skippedReason: string | null;
}): OkxKoruRebalanceAccountAllocation {
  const projected = params.direction === 'add_long_ewy'
    ? add(params.currentEwyQty, params.deltaEwyQty)
    : (cmp(params.currentEwyQty, params.deltaEwyQty) > 0 ? sub(params.currentEwyQty, params.deltaEwyQty) : '0');
  return {
    accountId: params.accountId,
    label: params.label,
    uidMasked: params.uidMasked,
    direction: params.direction,
    currentEwyQty: params.currentEwyQty,
    deltaEwyQty: params.deltaEwyQty,
    projectedEwyQty: projected,
    projectedEwyTier: classifyEwyTierStatus(projected, params.effectiveMaxEwyShares),
    plannedSlices: params.plannedSlices,
    cappedByTier950: params.cappedByTier950,
    cappedByGuard: params.cappedByGuard,
    guardNotes: [...params.guardNotes],
    skippedReason: params.skippedReason,
  };
}

/** 精确十进制合计字符串列表。 */
export function sumDecimalStrings(values: readonly string[]): string {
  let total = 0n;
  for (const v of values) {
    total += units(v);
  }
  return fromUnits(total);
}
