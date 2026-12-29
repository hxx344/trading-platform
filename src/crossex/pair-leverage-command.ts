import { OrderRejected } from './client.ts';
import { requireLeverageReady, requireTradingPair } from './guards.ts';
import { conflict, type Book, type Ledger } from './ledger.ts';
import type { Market, MarketFeed } from './market.ts';
import { accountLevFor, isLegacyKoruPair, pairKey } from './pair.ts';
import { legLeverageLimit, pairLeverageErrors as errors, type LegLeverageLimit } from './pair-leverage.ts';
import { canonical, type EngineHooks } from './portfolio.ts';
import { unsettled } from './portfolio-risk.ts';
import type { Account, CrossExClient, Receipt } from './types.ts';

type Approval = LegLeverageLimit['approval'];
type Pending = NonNullable<Ledger['leverage']>;
interface Context {
  book: Book;
  hooks: EngineHooks;
  market: MarketFeed;
  now(): number;
  client(guard?: () => void, symbols?: readonly string[]): CrossExClient;
  checkActive(): void;
  accept(receipt: Receipt, change: (s: Ledger) => void): Receipt;
  progress(receipt: Receipt): void;
  reject(message: string): never;
}

// 一次确认、一个原号、至多一个未决目标。仅本次调用可在回读成功后接续下一腿。
export async function executePairLeverage(ctx: Context, body: Record<string, unknown>, requestId: string) {
  const { hooks, book, market, now, client } = ctx;
  const pair = hooks.selection();
  const revision = book.revision;
  if (!pair || pairKey(pair) !== body.portfolioKey || pair.legA.symbol === pair.legB.symbol ||
      !book.state.binding || book.state.binding.uid !== body.uid || body.bindingVersion !== book.state.bindingVersion ||
      body.revision !== revision || !Array.isArray(body.maxPair) || body.maxPair.length !== 2) throw conflict(errors.changed);
  requireTradingPair(pair);
  const legs = [pair.legA, pair.legB];
  const symbols = legs.map(l => l.symbol);
  const readMarket = () => isLegacyKoruPair(pair)
    ? market.read(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true)
    : market.readPair!(pair, true);
  const readAccount = () => client(undefined, symbols).account();
  const check = (quotes: Market, account: Account, expected: unknown, writes: number) => {
    ctx.checkActive();
    hooks.validate('leverage', body, false);
    const at = now();
    const selected = hooks.selection();
    if (!selected || pairKey(selected) !== body.portfolioKey || book.revision !== revision + writes ||
        book.state.bindingVersion !== body.bindingVersion || book.state.binding?.uid !== body.uid ||
        account.positionVersion !== body.positionVersion || unsettled(book.state) ||
        (writes ? book.state.leverage?.requestId !== requestId : !!book.state.leverage)) throw conflict(errors.changed);
    requireLeverageReady(book.state, account, at);
    const plan = legs.map((leg, i) => {
      const q = i ? quotes.short : quotes.gate;
      if (market.isMarkCurrent?.(q) === false ||
          ((leg.venue === 'HYPERLIQUID' || leg.venue === 'LIGHTER') && market.isBookCurrent?.(q) === false)) {
        throw conflict(errors.rules);
      }
      const { limit, error } = legLeverageLimit(leg, q, account, at);
      if (!limit || error) throw conflict(error ?? errors.rules);
      if (account.openBlocked && limit.held !== '0') throw conflict(errors.margin);
      return limit.approval;
    });
    if (canonical(plan) !== canonical(expected)) throw conflict(errors.changed);
    return plan;
  };
  const [quotes, account] = await Promise.all([readMarket(), readAccount()]);
  const plan = check(quotes, account, body.maxPair, 0);
  const changes = plan.filter(leg => leg.expectedLeverage !== leg.leverage);
  if (!changes.length) return ctx.accept({ message: '已核实两腿均为上限杠杆，无需调整' }, () => {});

  const describe = (leg: Approval) => leg.symbol + ' ' + leg.leverage + '×';
  function progress(message: string, pending: Pending | null = null) {
    const receipt = book.progressLeverage(requestId, message, pending);
    ctx.progress(receipt);
    return receipt;
  }
  let snapshot = { quotes, account, expected: plan };
  for (const [index, leg] of changes.entries()) {
    const { symbol, leverage: target } = leg;
    const venue = legs.find(l => l.symbol === symbol)!.venue;
    const other = plan.find(p => p.symbol !== symbol)!;
    const pairProgress = other.expectedLeverage === other.leverage ? describe(other) + ' 已达标，跳过'
      : index ? describe(other) + ' 已核实' : other.symbol + ' 未派发';
    const pending: Pending = { venue, symbol, target, requestId, requestedAt: now(), additionalMargin: '0', pairProgress };
    const message = describe(leg) + ' 待核实，' + pairProgress;
    const receipt = index ? progress(message, pending) : ctx.accept({ message }, draft => {
      if (!draft.activePair && !draft.job) draft.activePair = pair;
      draft.leverage = pending;
      draft.notice = message;
    });
    try {
      await client(() => {
        if (book.state.leverage?.symbol !== symbol) throw conflict(errors.changed);
        check(snapshot.quotes, snapshot.account, snapshot.expected, index + 1);
      }, symbols).setLeverage(venue, target, symbol);
    } catch (error) {
      if (!(error instanceof OrderRejected)) return receipt;
      if (!index) return ctx.reject('CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金');
      return progress(pairProgress + '，' + symbol + ' 调整被拒绝，请核对风险档位和可用保证金');
    }
    // 发送回执不能证明实际倍数。重新读取两腿实仓和倍数，下一腿还须有本轮新规则。
    const next = changes[index + 1];
    const [after, refreshed] = await Promise.all([readAccount(), next ? readMarket().catch(() => null) : null]);
    requireLeverageReady(book.state, after, now());
    if (after.at < pending.requestedAt || accountLevFor(after, symbol) !== target ||
        book.state.leverage?.requestId !== requestId || book.state.leverage.symbol !== symbol) return receipt;
    const verified = describe(leg) + ' 已核实';
    if (!next) {
      const both = plan.every(p => accountLevFor(after, p.symbol) === p.leverage);
      return progress(both ? '两腿杠杆已核实，' + plan.map(describe).join('，')
        : verified + '，另一腿杠杆已变化，请重新核对');
    }
    const expected = plan.map(p => p.symbol === symbol ? { ...p, expectedLeverage: target } : p);
    try {
      if (!refreshed) throw conflict(errors.rules);
      check(refreshed, after, expected, index + 1);
      snapshot = { quotes: refreshed, account: after, expected };
    } catch {
      return progress(verified + '，' + next.symbol + ' 未派发，请重新核对两腿持仓、规则和杠杆');
    }
  }
  throw conflict(errors.changed);
}
