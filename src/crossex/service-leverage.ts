import type { EngineHooks } from './portfolio.ts';
import { OrderRejected } from './client.ts';
import { pickTierForNotional } from './generic-exec.ts';
import { currentAsterQuote } from './aster-rules.ts';
import { mainHyperliquidQuote } from './limit-orders.ts';
import { D, isFlat, requireLeverageReady } from './guards.ts';
import { conflict, type Command, type Ledger, type Book } from './ledger.ts';
import type { MarketFeed } from './market.ts';
import {
  accountLevFor, accountMaxLevFor, accountPosFor, accountRisksFor, fxRateForCoin, isLegacyVenue, isVenue,
  legacyKoruSymbol, isTradingSymbol, READ_ONLY_MARKET, quoteCoinOf,
} from './pair.ts';
import { leverageCheck } from './pricing.ts';
import { isTradingVenue, type Account } from './types.ts';
import type { ServiceClient } from './service-access.ts';
import type { CommandJournal } from './service-command.ts';

interface LeverageOptions {
  book: Book;
  hooks: Pick<EngineHooks, 'guardLeverageMargin' | 'validate' | 'selection'>;
  market: MarketFeed;
  now(): number;
  client: ServiceClient;
  assertNotPreempted(): void;
}

// 单腿杠杆先核规则与持仓，再由连接器临发重验同一份证据。
export function prepareLeverage(
  { book, hooks, market, now, client, assertNotPreempted }: LeverageOptions,
  s: Ledger, body: Record<string, unknown>, cmd: Command, journal: CommandJournal,
) {
  const { accept } = journal;
  const venue = isVenue(body.venue) ? body.venue : undefined;
  if (venue && !isTradingVenue(venue)) throw conflict(READ_ONLY_MARKET);
  const target = body.leverage;
  const requestedSymbol = body.symbol === undefined && venue && isLegacyVenue(venue)
    ? legacyKoruSymbol(venue) : typeof body.symbol === 'string' ? body.symbol : undefined;
  if (!venue || !requestedSymbol || !isTradingSymbol(venue, requestedSymbol) ||
      typeof target !== 'string' || !/^[1-9]\d{0,2}$/.test(target) || !s.binding || body.uid !== s.binding.uid) {
    throw conflict('杠杆参数、合约或账户身份无效');
  }
  const isLegacyLev = isLegacyVenue(venue) && requestedSymbol === legacyKoruSymbol(venue);
  const revision = book.revision;
  const legacyFlat = body.revision === undefined && body.expectedPosition === undefined && isFlat(s.owned, s.ownedBySymbol);
  const targetQuote = !isLegacyLev && market.readQuoteBySymbol
    ? market.readQuoteBySymbol(requestedSymbol, 'LONG', { fresh: true, capacity: false, funding: false })
    : market.readQuote
      ? market.readQuote(venue, { fresh: true, capacity: false, funding: false })
      : market.read(venue === 'OKX' ? 'OKX' : 'BINANCE', true);
  const withQuote = (quote: Awaited<typeof targetQuote>) => {
    const guardMargin = hooks.guardLeverageMargin(requestedSymbol);
    const accountRead = client(undefined, [requestedSymbol]).account();
    const confirm = (account: Account) => {
      const liveLev = accountLevFor(account, requestedSymbol) ?? '';
      const livePos = accountPosFor(account, requestedSymbol);
      const checkLeverage = (dispatch: boolean) => {
        assertNotPreempted();
        hooks.validate('leverage', body, false);
        const at = now();
        requireLeverageReady(book.state, account, at);
        if ((!legacyFlat && (body.revision !== revision || body.expectedPosition !== livePos)) ||
            body.positionVersion !== account.positionVersion || book.revision !== revision + Number(dispatch) ||
            (dispatch && book.state.leverage?.requestId !== cmd.requestId)) {
          throw conflict('账户、任务或持仓已变化，请重新确认杠杆');
        }
        if (!liveLev || !/^[1-9]\d{0,2}$/.test(liveLev)) throw conflict('当前杠杆无效，请重新核对');
        if (body.expectedLeverage !== liveLev) throw conflict('当前杠杆已变化，请重新核对');
        let additionalMargin = '0';
        if (isLegacyLev) {
          const { error, additionalIM } = leverageCheck(quote, account, venue, target, at);
          if (error && additionalIM) guardMargin(new D(additionalIM).minus(account.available));
          if (error) throw conflict(error);
          additionalMargin = additionalIM ?? '0';
        } else {
          const q = 'short' in quote ? (venue === 'GATE' ? quote.gate : quote.short) : quote;
          if (account.at > at || at >= account.at + 6000) throw conflict('账户现场已过期，请重新核对');
          if (!q.rule || q.ruleAt > at + 1000 || at >= q.ruleAt + 30_000 ||
              (venue === 'HYPERLIQUID' && (q.symbol !== requestedSymbol || !mainHyperliquidQuote(q) || market.isBookCurrent?.(q) === false)) ||
              (venue === 'ASTER' && (!currentAsterQuote(q, requestedSymbol, at) || market.isBookCurrent?.(q) === false)) ||
              (venue === 'LIGHTER' && (q.symbol !== requestedSymbol || q.venue !== venue || !q.bookSpec?.lighter ||
                market.isBookCurrent?.(q) === false))) throw conflict('合约规则或风险档位缺失或过期');
          const shares = new D(livePos).abs();
          let notionalUsd = new D(0);
          if (!shares.isZero()) {
            if (account.openBlocked) throw conflict('账户保证金率不足，暂不能带仓调整杠杆');
            if (!q.mark || !new D(q.mark).gt(0) || q.markAt > at + 1000 || at >= q.markAt + 12_000) {
              throw conflict('标记价缺失或过期，暂不能带仓调整杠杆');
            }
            const fx = fxRateForCoin(quoteCoinOf(requestedSymbol), account.assetPrices);
            if (!fx) throw conflict('缺少计价币折 USD 汇率，暂不能带仓调整杠杆');
            notionalUsd = shares.times(q.mark).times(fx);
          }
          const tiers = accountRisksFor(account, requestedSymbol) ?? q.rule.tiers;
          const picked = pickTierForNotional(tiers, notionalUsd);
          if (!picked) throw conflict('实际持仓超出风险档位');
          const posMax = shares.isZero() ? undefined : accountMaxLevFor(account, requestedSymbol);
          if (posMax === null) throw conflict('持仓杠杆上限无效，请刷新后核对');
          const maxLev = posMax ? D.min(picked.maxLeverage, posMax) : new D(picked.maxLeverage);
          if (new D(target).gt(maxLev)) throw conflict(`目标杠杆 ${target}× 超过当前档位上限 ${maxLev.toFixed()}×`);
          if (!shares.isZero() && liveLev && new D(target).lt(liveLev)) {
            const addIM = notionalUsd.times(new D(1).div(target).minus(new D(1).div(liveLev)));
            additionalMargin = addIM.toFixed();
            if (new D(account.available).lt(addIM)) {
              guardMargin(addIM.minus(account.available));
              throw conflict(`可用保证金不足以降低杠杆：需补约 ${addIM.toFixed(2)}，当前 ${new D(account.available).toFixed(2)}`);
            }
          }
        }
        if (new D(additionalMargin).gt(0)) guardMargin();
        return additionalMargin;
      };
      const additionalMargin = checkLeverage(false);
      if (liveLev && new D(liveLev).eq(target)) {
        return { receipt: accept({ message: '已核实当前杠杆，无需调整' }, draft => { draft.leverage = null; draft.notice = null; }) };
      }
      const levLabel = isLegacyLev ? venue : requestedSymbol;
      const notice = levLabel + ' 调整至 ' + target + ' 倍已受理，结果待核对。未调整其他合约';
      const receipt = accept({ message: notice }, (draft, at) => {
        if (!draft.activePair && !draft.job && body.portfolioKey !== undefined) draft.activePair = hooks.selection();
        draft.leverage = { venue, ...(isLegacyLev ? {} : { symbol: requestedSymbol }), target, additionalMargin,
          requestedAt: at, requestId: cmd.requestId };
        draft.notice = notice;
      });
      const send = () => client(() => checkLeverage(true)).setLeverage(venue, target, requestedSymbol);
      function failed(error: unknown) {
        if (error instanceof OrderRejected) {
          const msg = levLabel + ' 杠杆未调整，' + error.message;
          book.rejectAccepted(cmd.requestId, msg, draft => { draft.leverage = null; draft.notice = msg; });
          journal.rejected();
          throw conflict(msg);
        }
        return receipt;
      }
      return { receipt, send, failed, result: () => ({ ...receipt, message: book.state.notice ?? notice }) };
    };
    return { accountRead, confirm };
  };
  return { targetQuote, withQuote };
}
