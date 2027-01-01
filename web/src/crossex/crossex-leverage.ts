import { currentAsterQuote } from '../../../src/crossex/aster-rules.ts';
import { legLeverageLimit, pairLeverageErrors } from '../../../src/crossex/pair-leverage.ts';
import { leverageReserveConflict, pendingPeerLeverage } from '../../../src/crossex/leverage-conflicts.ts';
import type { PairConfig, State, Venue } from '../../../src/crossex/types.ts';
import { isTradingVenue } from '../../../src/crossex/types.ts';
import { D, pickTierForNotional } from '../../../src/crossex/pair-pricing.ts';
import { accountLevFor, accountMaxLevFor, accountPosFor, accountRisksFor, fxRateForCoin, isLegacyVenue,
  isTradingSymbol, pairKey, isTradingPair, legacyKoruSymbol, parseSymbolInfo, quoteCoinOf, READ_ONLY_MARKET, samePair,
} from '../../../src/crossex/pair.ts';
import { leverageCheck, riskHeld } from '../../../src/crossex/pricing.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { koruQuote } from './crossex-funding.ts';

export function leverageBarrier(state: State, now: number) {
  const { account, leverageBlocked, revision } = state;
  // The executor checks ownership, residuals and outstanding jobs/orders on this exact revision.
  if (leverageBlocked !== null || !Number.isSafeInteger(revision) || revision < 0) {
    return leverageBlocked || '尚未核实账户和任务，请刷新';
  }
  if (!account?.uid || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请重新核对';
  return null;
}

export function pairLeverageDraft(state: State, pair: PairConfig, now: number) {
  const { account, market, bindingVersion, revision, leverageConflicts } = state;
  const legs = [pair.legA, pair.legB];
  const rows = legs.map((leg, i) => ({
    leg, ...legLeverageLimit(pair, i ? 'B' : 'A', i ? market.short : market.gate, account, now),
  }));
  const [a, b] = rows.map(r => r.limit?.approval);
  const conflicts = legs.some(leg => leverageConflicts?.[leg.symbol]?.length || leverageConflicts?.['*']?.length);
  const error = !isTradingPair(pair) ? READ_ONLY_MARKET :
    !state.activePair || !samePair(pair, state.activePair) || !bindingVersion || !state.configured
      ? pairLeverageErrors.changed :
    state.pendingLeverage ? '请先核实上次杠杆调整' :
    conflicts ? '其他组合占用本配对合约，请在账户与杠杆中核对' :
    leverageBarrier(state, now) || rows.find(r => r.error)?.error ||
    (account?.openBlocked && account.openBlocked !== pendingPeerLeverage && rows.some(r => r.limit?.held !== '0')
      ? pairLeverageErrors.margin : null);
  const done = !!a && !!b && [a, b].every(leg => leg.expectedLeverage === leg.leverage);
  const request = !error && !done && account && a && b ? {
    uid: account.uid, portfolioKey: pairKey(pair), bindingVersion, revision, maxPair: [a, b],
    ...(account.positionVersion && { positionVersion: account.positionVersion }),
  } : null;
  return { rows, error, done, request };
}

export function leverageDraft(state: State, venue: Venue, target: string, now: number, symbol?: string) {
  if (!isTradingVenue(venue) || (symbol !== undefined && !isTradingSymbol(venue, symbol))) {
    return { error: '该合约不支持调整杠杆', detail: '', request: null };
  }
  const { account, market, revision } = state;
  const effectiveSymbol = symbol && parseSymbolInfo(symbol) ? symbol : (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : '');
  const conflicts = state.leverageConflicts?.['*'] ?? state.leverageConflicts?.[effectiveSymbol];
  const blocked = state.pendingLeverage ? '请先核实上次杠杆调整' : conflicts?.join('；') || leverageBarrier(state, now);
  if (!account || blocked) return { error: blocked, detail: '', request: null };
  const marginIssue = (amount: string | null) => {
    if (!amount || !new D(amount).gt(0) || !new D(amount).gt(account.available)) return null;
    const peers = state.portfolio?.pairs.filter(row => !state.activePair || !samePair(row.pair, state.activePair)) ?? [];
    return leverageReserveConflict(effectiveSymbol, new D(amount).minus(account.available), peers) ??
      '可用保证金不足以降低杠杆';
  };
  const marginBlocked = account.openBlocked && account.openBlocked !== pendingPeerLeverage;
  const isLegacy = isLegacyVenue(venue) && effectiveSymbol === legacyKoruSymbol(venue);
  if (!isLegacy) {
    if (!effectiveSymbol) return { error: '请选择有效合约', detail: '', request: null };
    const expectedPosition = accountPosFor(account, effectiveSymbol);
    const expectedLeverage = accountLevFor(account, effectiveSymbol) ?? '';
    const valid = /^[1-9]\d{0,2}$/.test(target);
    let maxLev: string | null = null;
    let additionalIM: string | null = null;
    let tierErr: string | null = valid ? null : '目标杠杆须为 1 至 999 的整数';
    const q = market.gate.symbol === effectiveSymbol ? market.gate : market.short.symbol === effectiveSymbol ? market.short : null;
    const tiers = accountRisksFor(account, effectiveSymbol) ?? q?.rule?.tiers;
    const shares = new Decimal(riskHeld(account, effectiveSymbol, new D(expectedPosition).abs()).toFixed());
    const fail = (error: string) => ({ error, detail: '', request: null });
    if (venue === 'ASTER') {
      if (!currentAsterQuote(q, effectiveSymbol, now) || !tiers?.length) return fail(pairLeverageErrors.rules);
      if (!/^[1-9]\d{0,2}$/.test(expectedLeverage)) return fail(pairLeverageErrors.invalid);
      if (!shares.isZero()) {
        if (!q.mark || !Number.isSafeInteger(q.markAt) || q.markAt <= (q.bookSpec?.validAfter ?? 0) ||
            q.markAt > now + 1000 || now - q.markAt >= 12_000 || !fxRateForCoin(quoteCoinOf(effectiveSymbol), account.assetPrices)) {
          return fail(pairLeverageErrors.price);
        }
        try {
          const mark = new D(q.mark);
          if (!mark.isFinite() || !mark.gt(0)) return fail(pairLeverageErrors.price);
        } catch { return fail(pairLeverageErrors.price); }
        if (accountMaxLevFor(account, effectiveSymbol) === null) return fail(pairLeverageErrors.position);
      }
    } else if (!shares.isZero()) {
      if (!/^[1-9]\d{0,2}$/.test(expectedLeverage)) return fail(pairLeverageErrors.invalid);
      const posMax = accountMaxLevFor(account, effectiveSymbol);
      if (posMax === null) return fail(pairLeverageErrors.position);
      if (!q) {
        if (venue === 'HYPERLIQUID' || (valid && new Decimal(target).lt(expectedLeverage))) {
          return fail('请先切换到目标合约对应的行情');
        }
        if (posMax) {
          maxLev = new Decimal(posMax).toFixed();
          if (!tierErr && new Decimal(target).gt(maxLev)) tierErr = `目标杠杆超过当前档位上限 ${maxLev}×`;
        }
      } else {
        if (!tiers?.length || (q.ruleAt !== undefined && (!Number.isSafeInteger(q.ruleAt) || q.ruleAt > now + 1000 || now - q.ruleAt >= 30_000))) {
          return fail(pairLeverageErrors.rules);
        }
        const markFresh = q.markAt === undefined || (Number.isSafeInteger(q.markAt) && q.markAt <= now + 1000 && now - q.markAt < 12_000);
        let markPositive = false;
        if (q.mark && markFresh) {
          try {
            const mark = new D(q.mark);
            markPositive = mark.isFinite() && mark.gt(0);
          } catch { markPositive = false; }
        }
        if (!markPositive) {
          return fail(venue === 'HYPERLIQUID' ? '缺少主盘标记价或 USDC 估值，请刷新后核对杠杆' : '标记价缺失或过期，暂不能带仓调整杠杆');
        }
        if (!fxRateForCoin(quoteCoinOf(effectiveSymbol), account.assetPrices)) {
          return fail(venue === 'HYPERLIQUID' ? '缺少主盘标记价或 USDC 估值，请刷新后核对杠杆' : '缺少计价币折 USD 汇率，暂不能带仓调整杠杆');
        }
      }
    }
    if (!tierErr && tiers?.length && (shares.isZero() || q !== null)) {
      let notUsd = new Decimal(0);
      if (!shares.isZero() && q?.mark) {
        const fx = fxRateForCoin(quoteCoinOf(effectiveSymbol), account.assetPrices);
        if (fx) notUsd = shares.times(q.mark).times(fx);
      }
      const picked = pickTierForNotional(tiers, notUsd);
      const posMax = !shares.isZero() ? accountMaxLevFor(account, effectiveSymbol) : undefined;
      if (!picked || (venue === 'ASTER' && notUsd.lt(tiers[picked.tier - 1]!.min))) {
        return fail(pairLeverageErrors.tier);
      }
      const cap = posMax ? Decimal.min(picked.maxLeverage, posMax) : new Decimal(picked.maxLeverage);
      maxLev = cap.toFixed();
      if (new Decimal(target).gt(cap)) tierErr = `目标杠杆超过当前档位上限 ${maxLev}×`;
      if (!shares.isZero() && expectedLeverage && new Decimal(target).lt(expectedLeverage)) {
        additionalIM = notUsd.times(new Decimal(1).div(target).minus(new Decimal(1).div(expectedLeverage))).toFixed();
      }
    }
    const error = marginBlocked && !new D(expectedPosition).isZero() ? '账户保证金率不足，暂不能带仓调整杠杆' :
      tierErr ?? marginIssue(additionalIM) ?? (expectedLeverage === target ? '目标倍数与当前杠杆相同' : null);
    const detail = [
      maxLev ? `当前档位上限 ${maxLev}×` : (new Decimal(expectedPosition).isZero() ? '空仓，提交时核对首档上限' : '提交时核对当前持仓档位上限'),
      additionalIM && new Decimal(additionalIM).gt(0)
        ? '预计新增初始保证金 ' + new Decimal(additionalIM).toDecimalPlaces(4, Decimal.ROUND_CEIL).toFixed() + ' USD'
        : '',
    ].filter(Boolean).join(' · ');
    const request = error ? null : {
      venue, symbol: effectiveSymbol, leverage: target, uid: account.uid,
      expectedLeverage, expectedPosition, revision,
      ...(account.positionVersion && { positionVersion: account.positionVersion }),
    };
    return { error, detail, request };
  }
  const expectedPosition = account.positions[venue], expectedLeverage = account.leverage[venue];
  // In a custom pair KORU may be either leg, even when both contracts use the same venue.
  const quote = koruQuote(market, venue);
  if (!quote && !new Decimal(expectedPosition).isZero()) {
    return { error: '请先切换到目标合约对应的行情', detail: '', request: null };
  }
  const check = quote
    ? leverageCheck(quote, marginBlocked ? account : { ...account, openBlocked: null }, venue, target, now)
    : { error: /^[1-9]\d{0,2}$/.test(target) ? null : '目标杠杆须为 1 至 999 的整数', maxLeverage: null, additionalIM: null };
  const error = marginIssue(check.additionalIM) ?? check.error ?? (expectedLeverage === target ? '目标倍数与当前杠杆相同' : null);
  const detail = [
    !quote ? '空仓，提交时核对首档上限' : check.maxLeverage && '当前档位上限 ' + check.maxLeverage + '×',
    check.additionalIM && check.additionalIM !== '0' &&
      '预计新增初始保证金 ' + new Decimal(check.additionalIM).toDecimalPlaces(4, Decimal.ROUND_CEIL).toFixed() + ' USDT',
  ].filter(Boolean).join(' · ');
  const request = error ? null : { venue, leverage: target, uid: account.uid, expectedLeverage, expectedPosition, revision,
    ...(account.positionVersion && { positionVersion: account.positionVersion }) };
  return { error, detail, request };
}

export function canSettleLeverage(state: State, now: number) {
  const { pendingLeverage, account } = state;
  if (!pendingLeverage || !account || leverageBarrier(state, now) || account.at < pendingLeverage.requestedAt + 120000) return false;
  const sym = pendingLeverage.symbol ?? (isLegacyVenue(pendingLeverage.venue) ? legacyKoruSymbol(pendingLeverage.venue) : '');
  return Boolean(sym && accountLevFor(account, sym));
}
