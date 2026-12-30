import { OrderRejected } from './client.ts';
import { requireLeverageReady, requireTradingPair } from './guards.ts';
import { conflict, type Book, type Ledger } from './ledger.ts';
import type { Market, MarketFeed } from './market.ts';
import { accountLevFor, isLegacyKoruPair, limitOnlyVenue, pairKey } from './pair.ts';
import { legLeverageLimit, otherLegResult, pairLeverageErrors as errors, type LegLeverageLimit, type PairLeverageProgress } from './pair-leverage.ts';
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
  accept(receipt: Receipt, change: (s: Ledger, at: number) => void): Receipt;
  progress(receipt: Receipt): void;
  reject(message: string, notice: string): never;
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
  const readAccount = () => client(undefined, symbols).account(undefined, undefined, { requireComplete: true });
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
          (limitOnlyVenue(leg.venue) && market.isBookCurrent?.(q) === false)) {
        throw conflict(errors.rules);
      }
      const { limit, error } = legLeverageLimit(pair, i ? 'B' : 'A', q, account, at);
      if (!limit || error) throw conflict(error ?? errors.rules);
      if (account.openBlocked && limit.held !== '0') throw conflict(errors.margin);
      return limit.approval;
    });
    if (canonical(plan) !== canonical(expected)) throw conflict(errors.changed);
    return plan;
  };
  // 取价期间可能有同量换仓或新增挂单。账户核查必须最后发起。
  const quotes = await readMarket();
  const account = await readAccount();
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
    const pairProgress: PairLeverageProgress = { symbol: other.symbol, target: other.leverage,
      status: other.expectedLeverage === other.leverage ? 'skipped' : index ? 'verified' : 'unsent' };
    const otherResult = pairProgress.status === 'unsent' ? other.symbol + ' 未派发'
      : '本腿派发前 ' + otherLegResult(pairProgress, snapshot.account) + '，当前倍数请复核';
    const pending = (requestedAt: number): Pending => ({
      venue, symbol, target, requestId, requestedAt, additionalMargin: '0', pairProgress,
    });
    const message = describe(leg) + ' 待核实，' + otherResult;
    // 首腿与命令受理共用同一落盘时刻，后续腿才有各自较晚的请求时间。
    const receipt = index ? progress(message, pending(now())) : ctx.accept({ message }, (draft, at) => {
      if (!draft.activePair && !draft.job) draft.activePair = pair;
      draft.leverage = pending(at);
      draft.notice = message;
    });
    try {
      await client(() => {
        if (book.state.leverage?.symbol !== symbol) throw conflict(errors.changed);
        check(snapshot.quotes, snapshot.account, snapshot.expected, index + 1);
      }, symbols).setLeverage(venue, target, symbol);
    } catch (error) {
      if (!(error instanceof OrderRejected)) return receipt;
      const reason = error.message === 'CrossEx 发送前检查未通过，请求未发出' ||
        error.message === 'CrossEx 拒绝授权，请检查密钥、交易权限与时间'
        ? error.message : 'CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金';
      const notice = symbol + ' 杠杆未调整，' + reason + '。' + otherResult;
      if (!index) return ctx.reject(reason, notice);
      return progress(notice);
    }
    // 发送回执不能证明实际倍数。重新读取两腿实仓和倍数，下一腿还须有本轮新规则。
    const next = changes[index + 1];
    const refreshed = next ? await readMarket().catch(() => null) : null;
    const after = await readAccount();
    // 旧仓快照可能先于 ADL 到达。保留原请求交给事件投影双读，不能清除末腿或再派发。
    if (book.state.adl?.incident?.status === 'checking') return receipt;
    requireLeverageReady(book.state, after, now());
    const current = book.state.leverage;
    if (current?.requestId !== requestId || current.symbol !== symbol ||
        after.at < current.requestedAt || accountLevFor(after, symbol) !== target) return receipt;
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
