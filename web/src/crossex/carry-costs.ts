import type { Book, Quote } from '../../../src/crossex/market.ts';
import { limitOrderIssue } from '../../../src/crossex/limit-orders.ts';
import { fxRateForCoin, quoteCoinOf, samePair } from '../../../src/crossex/pair.ts';
import { D, walkBook } from '../../../src/crossex/pair-pricing.ts';
import type { PairConfig, State } from '../../../src/crossex/types.ts';
import { carryRequest } from './carry-history.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { feeRates } from './entry-costs.ts';
import type { MakerBooks } from './maker-advice.ts';
import { validBook } from './use-crossex-books.ts';

type Rate = ReturnType<typeof feeRates>[number];

function oneLeg(q: Quote, book: Book, qty: InstanceType<typeof D>, rate: Rate, now: number, long: boolean) {
  const rule = q.rule;
  if (!rule || q.error || q.halted || !Number.isSafeInteger(q.ruleAt) || q.ruleAt > now + 1000 || now - q.ruleAt >= 30_000 ||
      (book.native && book.native !== q.bookSpec?.native) || (q.bookSpec && !(q.bookSpec.at <= now + 1000 && now - q.bookSpec.at < 30_000))) return '等待合约规则刷新';
  if (!validBook(book) || !book.bids.length || book.at > now + 1000 || now - book.at >= 6000 ||
      book.at <= Math.max(q.bookSpec?.validAfter ?? 0, q.withdrawnAt ?? 0)) return '盘口已过期或撤回';
  if (!new D(rule.step).gt(0) || !qty.mod(rule.step).isZero() || !qty.gte(rule.min) || !qty.lte(rule.maxLimit)) {
    return '请核对最小量、步长与单笔限额';
  }
  const ask = new D(book.asks[0][0]), bid = new D(book.bids[0][0]);
  if (!ask.gt(bid) || book.asks.some(([p], i) => i && !new D(p).gt(book.asks[i - 1][0])) ||
      book.bids.some(([p], i) => i && !new D(p).lt(book.bids[i - 1][0]))) return '盘口档位异常';
  const buy = walkBook(book.asks, qty), sell = walkBook(book.bids, qty);
  if (!buy || !sell) return '双向深度不足';
  if (rule.minNotional !== null && !(long ? buy : sell).value.gte(rule.minNotional)) return '低于最小名义额';
  if (q.venue === 'ASTER' && !(q.markAt <= now + 1000 && now - q.markAt < 6000)) return '标记价待刷新';
  const issue = limitOrderIssue(q, qty.toFixed(), buy.last.toFixed(), !long, 'BUY') ||
    limitOrderIssue(q, qty.toFixed(), sell.last.toFixed(), long, 'SELL');
  if (issue) return issue;
  if (!rate.bps || rate.source === '模拟' || rate.source === '假设' || rate.role !== 'taker') return '缺少可核实的吃单费率';
  return {
    qty: qty.toFixed(), rate: rate.bps.toFixed() + ' bp（' + rate.source + '）',
    mid: ask.plus(bid).div(2).times(qty),
    fee: buy.value.plus(sell.value).times(rate.bps).div(10_000),
    loss: buy.value.minus(sell.value),
  };
}

// 普通盘静态情景，每腿同量一买一卖。fok 只用于向 feeRates 选择双吃单角色，不构造交易计划。
export function carryCosts(state: State, pair: PairConfig, books: MakerBooks | null, quantity: string, meanPercent: number | null) {
  if (!quantity.trim()) return '输入数量后试算往返成本';
  if (!/^\d{1,18}(\.\d{1,18})?$/.test(quantity.trim()) || !new D(quantity.trim()).gt(0)) return '请输入有效的正数';
  if (!books?.a || !books.b || Math.abs(books.a.at - books.b.at) > 2000) return '等待同步的双腿盘口';
  const now = books.time;
  const account = currentTaskAccount(state, now);
  if (!state.configured || !account) return '等待账户与费率更新';
  if ((state.activePair && !samePair(state.activePair, pair)) || !carryRequest(pair, state.market, now)) return '合约待核对';
  const coin = quoteCoinOf(pair.legA.symbol);
  const fx = fxRateForCoin(coin, account.assetPrices);
  if (!fx) return '缺少有效折算汇率';
  try {
    const rates = feeRates(state, pair, { mode: 'fok', feeBps: '' }, now);
    const qty = new D(quantity.trim());
    const a = oneLeg(state.market.gate, books.a, qty, rates[0], now, pair.legA.side === 'LONG');
    if (typeof a === 'string') return 'A 腿 · ' + a;
    const b = oneLeg(state.market.short, books.b, qty.times(pair.ratio), rates[1], now, pair.legB.side === 'LONG');
    if (typeof b === 'string') return 'B 腿 · ' + b;
    const fee = a.fee.plus(b.fee).times(fx), loss = a.loss.plus(b.loss).times(fx);
    const total = fee.plus(loss);
    const nominal = a.mid.plus(b.mid).div(2).times(fx);
    const daily = meanPercent !== null && Number.isFinite(meanPercent) ? nominal.times(meanPercent).div(100) : null;
    const days = daily?.gt(0) && total.gt(0) ? total.div(daily) : null;
    return { a, b, fee, loss, total, nominal, coin, fx, daily, days };
  } catch {
    return '请核对盘口、数量和费率';
  }
}
