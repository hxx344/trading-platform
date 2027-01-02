import { D } from './guards.ts';
import type { EvidenceSlot, PendingEvidence } from './ledger.ts';
import { isAdlRebalanceOrderText, isGenericBatchOrder } from './order-identity.ts';
import type { Intent, Observation } from './types.ts';
import {
  amountSequenceConflict, averageEvidence, conflictingAverages, Exact, finerAverage, independentPrice, inconsistentTerminal, MAX_ALIASES,
  progressSource, sameFillAverage, shortCloseAverage, sumObservedTrades, terminalAmountConflict, timedReport, tradeAmountConflict, truncation, type PartialReport,
} from './evidence-facts.ts';

// 只为部分撤单的跨通道核对保留回报。先到的终态不能遮住后到的中间进度。
function mergePartialReport(reports: Record<string, PartialReport>, row: Observation, intent: Intent, own: boolean) {
  const { filled, at, orderAvg, orderAmount } = row;
  if (filled === undefined && !row.positive && !at) return;
  if (!filled || !at || !Number.isSafeInteger(at) || (filled === '0' ? row.positive : !orderAvg)) return 'unsafe';
  let amount = new Exact(filled).times(orderAvg ?? 0).toFixed();
  if (orderAmount && amount !== orderAmount) {
    if (!own || truncation({ ...intent, filled, average: orderAvg, executedAmount: orderAmount }) === undefined) return 'unsafe';
    amount = orderAmount;
  }
  if (!Object.hasOwn(reports, filled)) {
    if (Object.keys(reports).length >= MAX_ALIASES) return 'unsafe';
    reports[filled] = { amount, firstAt: at, lastAt: at };
  } else {
    const prior = reports[filled];
    if (!timedReport(prior) || prior.amount !== amount) return 'unsafe';
    if (at >= prior.firstAt && at <= prior.lastAt) return;
    reports[filled] = { amount, firstAt: Math.min(prior.firstAt, at), lastAt: Math.max(prior.lastAt, at) };
  }
  return 'updated';
}

// 同一成交号可以补全缺项，但已有的原单、时刻、数量和价格不能被改写。
function mergeTrade(trades: PendingEvidence['pendingTrades'], row: Observation) {
  const key = 'trade-' + row.tradeId;
  const prior = trades[key];
  if (prior && (['orderId', 'at', 'filled', 'tradePrice'] as const).some(field =>
    prior[field] !== undefined && row[field] !== undefined && prior[field] !== row[field])) return 'conflict';
  const next = { ...prior, ...row };
  if (!prior || Object.keys(next).length !== Object.keys(prior).length) {
    trades[key] = next;
    return 'updated';
  }
}

// 先检查本次回报是否唯一指向某个受理号，再由调用方只读取该号的并行候选。
// 候选、跨组反证和旧别名都不能自行选定受理号。
export function identifyObservations(currentId: string | null, rows: readonly Observation[]) {
  const ids = new Set(rows.flatMap(row => row.orderId ?? []));
  const pendingId = currentId ?? (ids.size === 1 ? [...ids][0] : null);
  return { pendingId, ambiguous: !currentId && ids.size > 1, rows };
}

interface MergeContext {
  slot: EvidenceSlot;
  aliases: readonly Observation[];
  siblingAliases: readonly Observation[];
  readDelta: number;
  provisional: boolean;
  checkingConflict: boolean;
  genericRepair: boolean;
}

// 只提高已知下限或记录反证。无变化返回 undefined，保持原账本版本。
// 订单累计量与按成交号去重的逐笔合计可能重叠，不能相加。
export function mergeObservations(
  old: PendingEvidence, intent: Intent, input: ReturnType<typeof identifyObservations>, context: MergeContext,
): PendingEvidence | undefined {
  const { slot, aliases, siblingAliases, readDelta, provisional, checkingConflict, genericRepair } = context;
  const { pendingId, ambiguous } = input;
  let { rows } = input;
  const limit = new D(intent.qty);
  const buffered = [...old.pendingAliases ?? []];
  let overflow = false;
  // A POST, lookup or another read can first identify rows that arrived without
  // a text. Commit their bounds with the ID, before any sibling needs to finish.
  if (!old.pendingId && pendingId) {
    rows = [...rows, ...siblingAliases, ...buffered.filter(row => row.orderId === pendingId)];
  } else if (!pendingId && aliases.length && !old.pendingIdentityConflict) {
    const keys = new Set(buffered.map(row => JSON.stringify(row)));
    for (const row of aliases) {
      const key = JSON.stringify(row);
      if (keys.has(key)) continue;
      if (buffered.length >= MAX_ALIASES) { overflow = true; break; }
      keys.add(key);
      buffered.push(row);
    }
  }
  const trades = { ...old.pendingTrades };
  let latest = old.pendingUpdate, floor = new D(old.pendingFill);
  let nonTrade = old.pendingNonTradeUpdate ?? old.pendingUpdate, partialUnsafe = !!old.pendingPartialUnsafe;
  const partialAmounts = { ...old.pendingPartialAmounts };
  let progressAmounts = old.pendingPepeAmounts, proofs = old.pendingProgressProofs;
  const trackPartial = slot === 'pending' && isGenericBatchOrder(intent.text);
  const checkAverage = trackPartial || intent.text.startsWith('koru-') ||
    (!!intent.fillTick && !isAdlRebalanceOrderText(intent.text));
  let partialChanged = false;
  if (trackPartial && ((old.pendingNonTradeUpdate === undefined && old.orderEvidence) ||
      (old.pendingOrderUpdate && !Object.hasOwn(partialAmounts, old.pendingOrderFill ?? '0')))) partialUnsafe = true;
  let latestOrder = old.pendingOrderUpdate ?? 0, latestOrderFill = old.pendingOrderFill ?? '0';
  let latestOrderAvg = old.pendingOrderAvg ?? null, orderRegressed = Boolean(old.pendingOrderRegressed);
  let positive = old.pendingPositive, disputed = old.pendingConflict, changed = false;
  let routerOutcome = old.pendingRouterOutcome;
  let terminal = old.pendingHedgeTerminal;
  // Never infer the cause of an existing conflict from later clean rows. Older
  // ledgers have no provenance and may have discarded an incompatible trade.
  let recheck = old.pendingMakerRecheck;
  let closeVeto = old.pendingCloseVeto;
  function dispute(makerReport = false) {
    if (genericRepair && slot === 'pending' && intent.reduceOnly && intent.orderType === 'MARKET' &&
        intent.text.startsWith('cx-i-')) closeVeto = true;
    if (!makerReport || checkingConflict) recheck = undefined;
    else if (!disputed) recheck = {};
    disputed = true;
  }
  // 必须在处理新回报前恢复旧进度。新回报可能恰好是矛盾一方。
  const saved = checkAverage ? averageEvidence(old, intent.qty) : undefined;
  if (saved?.prices.invalid) dispute();
  // Two plausible exchange IDs in the first window cannot be resolved by picking
  // whichever one later returns a cancellation. Neither can supply a trusted size.
  const vetoId = old.pendingVetoId ?? rows.find(o => o.vetoId)?.vetoId;
  const identityConflict = Boolean(old.pendingIdentityConflict || overflow || ambiguous ||
    (vetoId && ((pendingId && pendingId !== vetoId) || rows.some(o => o.vetoId && o.vetoId !== vetoId))) ||
    rows.some(row => row.identityConflict || (old.pendingId && row.orderId && row.orderId !== old.pendingId)));
  if (identityConflict) dispute();
  for (const observation of rows) {
    let row = observation;
    if (old.pendingId && row.orderId && row.orderId !== old.pendingId) {
      dispute();
      if (row.positive || (row.filled && new D(row.filled).gt(0))) positive = true;
      continue;
    }
    if (row.conflict) dispute(slot === 'pending' && row.makerReportConflict === true);
    if (row.partialUnsafe) partialUnsafe = true;
    if (row.positive || (row.filled && new D(row.filled).gt(0))) positive = true;
    if (ambiguous) continue;
    const own = pendingId && row.orderId === pendingId && !row.vetoId && !row.conflict && !row.identityConflict;
    const segment = row.progressAmount ?? row.pepeProgressAmount;
    if (checkAverage && segment) {
      const { filled, amount } = segment;
      const prior = progressAmounts?.[filled];
      // 只有同号单行的量、价、额可证明两个不同精度都来自该累计量。旧表和跨组行只能否决。
      if (own && pendingId && intent.fillTick && row.progressAmount?.partial && !row.partialUnsafe && amount && row.orderAvg && row.filled === filled && !row.hedgeTerminal) {
        const status = 'PARTIALLY_FILLED';
        const proof = proofs?.[filled] ?? (terminal?.status === 'CANCELLED' && terminal.filled === filled &&
          terminal.pepeOrderId === pendingId && terminal.average && terminal.executedAmount === amount
          ? { id: pendingId, average: terminal.average, amount } : undefined);
        if (proof && proof.id === pendingId && proof.amount === amount && sameFillAverage(intent,
          { status, filled, average: proof.average, executedAmount: amount },
          { status, filled, average: row.orderAvg, executedAmount: amount })) {
          row = { ...row, orderAvg: proof.average };
        } else if (!identityConflict && !proof && (prior === undefined || prior === amount) &&
            (!proofs || Object.keys(proofs).length < MAX_ALIASES)) {
          const source = progressSource(intent, pendingId, row, prior !== undefined);
          if (source) proofs = { ...proofs, [filled]: source };
        }
      }
      if (own && row.orderAvg && row.filled === filled && amount && intent.fillTick && tradeAmountConflict({
        ...intent, status: 'PARTIALLY_FILLED', filled, average: row.orderAvg, executedAmount: amount,
      }, {})) {
        // 仍立刻停发。仅当原行及其同号证明均已保留时，允许稍后按完整逐笔复算。
        const source = proofs?.[filled];
        if (source?.id === pendingId && source.average === row.orderAvg && source.amount === amount &&
            progressSource(intent, pendingId, row, true) && shortCloseAverage(intent, filled, row.orderAvg, amount)) {
          disputed = true;
          recheck = undefined;
        } else dispute();
      }
      if (intent.fillTick && (amount === null || (prior !== undefined && prior !== amount))) dispute();
      if (prior === undefined && progressAmounts && Object.keys(progressAmounts).length >= MAX_ALIASES) dispute();
      else if (prior !== null && prior !== amount) {
        if (progressAmounts === old.pendingPepeAmounts) progressAmounts = { ...progressAmounts };
        progressAmounts![filled] = prior === undefined ? amount : null;
      }
    }
    const priorSegment = row.filled && proofs?.[row.filled];
    if (own && priorSegment && priorSegment.id === pendingId && row.hedgeTerminal?.status === 'CANCELLED' &&
        sameFillAverage(intent, row.hedgeTerminal, { status: 'PARTIALLY_FILLED', filled: row.filled,
          average: priorSegment.average, executedAmount: priorSegment.amount })) {
      row = { ...row, orderAvg: priorSegment.average, hedgeTerminal: { ...row.hedgeTerminal, average: priorSegment.average } };
    }
    if (own && terminal?.pepeOrderId === pendingId && terminal?.average &&
        sameFillAverage(intent, terminal, row.hedgeTerminal)) {
      if (!terminal.strictAmount) terminal = { ...terminal, strictAmount: true };
      row = { ...row, orderAvg: row.orderAvg ? terminal.average : undefined, hedgeTerminal: terminal };
    }
    if (row.hedgeTerminal) {
      if (terminal && inconsistentTerminal(terminal, row.hedgeTerminal)) dispute();
      else if (!terminal || (!terminal.filled && row.hedgeTerminal.filled) ||
          (!terminal.average && row.hedgeTerminal.average) ||
          (terminal.executedAmount === undefined && row.hedgeTerminal.executedAmount !== undefined)) {
        terminal = { ...terminal, ...row.hedgeTerminal };
        // 证据来源只在首次收到一条完整、明确同号的终态时标记。后续拼接、旧库和跨组反证不补标。
        if (own && row.hedgeTerminal.average === terminal.average && independentPrice({ ...intent, ...row.hedgeTerminal })) {
          terminal.pepeOrderId = pendingId;
        }
      }
    }
    if (row.routerOutcome && genericRepair) {
      if (routerOutcome && routerOutcome !== row.routerOutcome) dispute();
      routerOutcome ??= row.routerOutcome;
    }
    if (row.at && Number.isSafeInteger(row.at)) latest = Math.max(latest, row.at);
    if (row.filled && new D(row.filled).gt(limit)) {
      dispute();
      continue;
    }
    if (!row.tradeId) {
      if (row.at && Number.isSafeInteger(row.at)) nonTrade = Math.max(nonTrade, row.at);
      if (row.filled) floor = D.max(floor, row.filled);
      if (saved?.record(row) === 'conflict') {
        partialUnsafe = true;
        dispute(slot === 'pending' && row.makerReportConflict === true && row.filled === latestOrderFill &&
          !!latestOrderAvg && !!row.orderAvg && conflictingAverages(latestOrderAvg, row.orderAvg));
      }
      // 并行读取的临时占位没有回报字段，收齐原始行后再逐行核实。
      if (trackPartial && !partialUnsafe && !provisional) {
        const result = mergePartialReport(partialAmounts, row, intent, !!own);
        partialUnsafe = result === 'unsafe';
        partialChanged ||= result === 'updated';
      }
      if (row.at && Number.isSafeInteger(row.at) && row.filled !== undefined) {
        const fill = new D(row.filled);
        const rowAvg = row.orderAvg;
        const sameQty = fill.gt(0) && fill.eq(latestOrderFill);
        const avgMismatch = latestOrderAvg !== null && rowAvg !== undefined && (checkAverage
          ? sameQty && conflictingAverages(rowAvg, latestOrderAvg)
          : (row.at === latestOrder || fill.eq(latestOrderFill)) && !new D(rowAvg).eq(latestOrderAvg));
        if (avgMismatch) {
          partialUnsafe = true;
          if (checkAverage) dispute(slot === 'pending' && row.makerReportConflict === true);
        }
        // 最新推送仍供快速挂单核对原价。所有模式另用上方的累计量反证核对最高精度。
        const keepPrecision = sameQty && !avgMismatch && (trackPartial || intent.text.startsWith('koru-f-'));
        const regressed = latestOrder > 0 && (
          (row.at > latestOrder && fill.lt(latestOrderFill)) ||
          (row.at < latestOrder && fill.gt(latestOrderFill)) ||
          (row.at === latestOrder && avgMismatch)
        );
        if (regressed) {
          orderRegressed = true;
        } else if (row.at > latestOrder || (row.at === latestOrder && fill.gt(latestOrderFill))) {
          latestOrder = row.at;
          latestOrderFill = fill.toFixed();
          const precise = keepPrecision ? finerAverage(rowAvg, latestOrderAvg) : undefined;
          latestOrderAvg = precise ?? rowAvg ?? (checkAverage && sameQty ? latestOrderAvg : null);
        } else if (sameQty && rowAvg && ((latestOrderAvg === null && (checkAverage || row.at === latestOrder)) ||
            (keepPrecision && finerAverage(latestOrderAvg, rowAvg)))) {
          latestOrderAvg = rowAvg;
        }
      }
      continue;
    }
    const result = mergeTrade(trades, row);
    if (result === 'conflict') dispute();
    changed ||= result === 'updated';
  }
  if (changed) {
    const total = sumObservedTrades(trades);
    if (total.gt(limit)) dispute();
    else floor = D.max(floor, total);
  }
  // 旧记录可能在发现矛盾前中断，即使本次只是同一终态的回声也要补记争议。
  const { pendingAverages: averages, pendingAverageChecks: checks } = saved?.prices ?? {};
  if (!terminal && progressAmounts && amountSequenceConflict({ ...intent, filled: undefined, executedAmount: undefined }, progressAmounts)) dispute();
  if (terminal && (changed || progressAmounts !== old.pendingPepeAmounts || proofs !== old.pendingProgressProofs ||
      averages !== old.pendingAverages || rows.some(row => row.hedgeTerminal))) {
    // 该判据的量、价、分段和终态都随本次事务留存，人工核验可以按原号逐项复算。
    // 其他冲突（例如同一成交号改价）可能没有保留第二份值，须额外锁住人工补记。
    if (terminalAmountConflict(terminal, intent, saved?.prices ?? {}, trades, progressAmounts, proofs)) {
      disputed = true;
      recheck = undefined;
    }
  }
  const next: PendingEvidence = {
    pendingHedgeTerminal: terminal,
    pendingVetoId: vetoId,
    pendingRouterOutcome: routerOutcome,
    pendingId, pendingFill: floor.toFixed(), pendingUpdate: latest,
    pendingNonTradeUpdate: nonTrade, pendingPartialUnsafe: partialUnsafe,
    pendingPartialAmounts: Object.keys(partialAmounts).length ? partialAmounts : undefined,
    pendingOrderUpdate: latestOrder, pendingOrderFill: latestOrderFill, pendingOrderAvg: latestOrderAvg,
    pendingAverages: averages, pendingAverageChecks: checks,
    pendingPepeAmounts: progressAmounts, pendingProgressProofs: proofs,
    pendingOrderRegressed: orderRegressed,
    pendingPositive: positive,
    pendingCloseVeto: closeVeto,
    pendingConflict: disputed, pendingMakerRecheck: recheck, pendingIdentityConflict: identityConflict, pendingTrades: trades,
    pendingAliases: pendingId ? [] : buffered,
    orderEvidence: old.orderEvidence || rows.length > 0 || disputed,
    pendingReads: (old.pendingReads ?? 0) + readDelta,
  };
  if (closeVeto !== old.pendingCloseVeto || buffered.length !== (old.pendingAliases?.length ?? 0) || readDelta || changed || partialChanged ||
      averages !== old.pendingAverages || checks !== old.pendingAverageChecks || progressAmounts !== old.pendingPepeAmounts || proofs !== old.pendingProgressProofs ||
      routerOutcome !== old.pendingRouterOutcome || terminal !== old.pendingHedgeTerminal ||
      next.orderEvidence !== old.orderEvidence || vetoId !== old.pendingVetoId || (identityConflict && !old.pendingIdentityConflict) ||
      pendingId !== old.pendingId || latest !== old.pendingUpdate ||
      (slot === 'pending' && (nonTrade !== (old.pendingNonTradeUpdate ?? old.pendingUpdate) || partialUnsafe !== !!old.pendingPartialUnsafe)) ||
      latestOrder !== (old.pendingOrderUpdate ?? 0) || latestOrderFill !== (old.pendingOrderFill ?? '0') ||
      latestOrderAvg !== (old.pendingOrderAvg ?? null) || orderRegressed !== Boolean(old.pendingOrderRegressed) ||
      positive !== old.pendingPositive || disputed !== old.pendingConflict || recheck !== old.pendingMakerRecheck || !floor.eq(old.pendingFill)) {
    return next;
  }
}
