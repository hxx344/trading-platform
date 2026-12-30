import { randomUUID } from 'node:crypto';
import { hedgeAudit, readKoruAccount, requireCloseRestore, verifyRestorePositions } from './auto-resume-koru-audit.ts';
import type { CloseAttempt } from './auto-resume-policy.ts';
import { MAX_REDUCES, TRIES_PER_STRATEGY } from './batch-budget.ts';
import { makerBase } from './client.ts';
import { executeAcceptedBalance, type Runtime } from './execution.ts';
import { D, requireBalanceReady, requireCurrent, requireJobWindow, requireOwned, residualInfo, type ResidualState } from './guards.ts';
import { conflict, emptyEvidence, rememberCloseZero, type Ledger } from './ledger.ts';
import { checkKoruResidualIdentity, koruDispatchGuard, requireKoruHedge, requireKoruReduction } from './koru-basis.ts';
import { settleKoruRepair } from './koru-settlement.ts';
import { watchCloseEcho } from './maker-state.ts';
import type { Quote } from './market.ts';
import { logCheck } from './open-retry.ts';
import { closeRestoreGrant, legacyKoruSymbol, splitKoruOpen } from './pair.ts';
import { belowHedgeMinimum, priceBalance } from './pricing.ts';
import { autoCloseSource } from './service-balance-position.ts';
import { usesKoruOpenRecovery, type Account, type BalancePreview, type BalanceStrategy, type Intent, type Plan } from './types.ts';

type Restore = { qty: string; prior: Account };
type Residual = Extract<ResidualState, { kind: 'residual' }>;
type Target = Residual['reduceOrder'] | Residual['hedgeOrder'];
interface KoruRepair {
  local: Residual;
  strategy: BalanceStrategy;
  target: Target;
  restoreQty?: string;
}

// 每轮平仓先只减。只有刚核清的规则拒单才能在本轮再走一次等量买开。
function koruStrategy(opening: boolean, auto: { tries?: number }, restore?: Restore): BalanceStrategy {
  if (restore) return 'hedge';
  return opening && Math.floor((auto.tries ?? 0) / TRIES_PER_STRATEGY) % 2 === 0 ? 'hedge' : 'reduce';
}

function checkKoruBalance(state: Ledger, plan: Plan, account: Account, now: () => number, repair: KoruRepair) {
  const { local, strategy, target, restoreQty } = repair;
  const info = requireBalanceReady(state, account, now(), strategy, plan.short);
  if (info.residualQty !== local.residualQty || info.excessVenue !== local.excessVenue || info.shortVenue !== plan.short) {
    throw conflict('残腿方向或场所与任务不符');
  }
  const planned = target.venue === 'GATE' ? plan.gateLeverage : plan.shortLeverage;
  if (strategy === 'hedge' && !new D(account.leverage[target.venue]).eq(planned)) throw conflict('补齐腿实际杠杆已变化');
  if (restoreQty && !new D(account.leverage[plan.short]).eq(plan.shortLeverage)) throw conflict('空腿实际杠杆已变化');
  return info;
}

function priceKoruRepair(quote: Quote, account: Account, now: () => number, plan: Plan, repair: KoruRepair) {
  const { local, strategy, target, restoreQty } = repair;
  if (restoreQty && (quote.venue !== 'GATE' || quote.symbol !== legacyKoruSymbol('GATE') || quote.halted ||
      !quote.bid || !quote.ask || !new D(quote.bid).gt(0) || !new D(quote.ask).gt(quote.bid) ||
      !quote.mark || !new D(quote.mark).gt(0))) throw conflict('平仓回补合约或盘口不符');
  return priceBalance(quote, {
    strategy, side: target.side, reduceOnly: target.reduceOnly, qty: local.residualQty,
    slippageBps: plan.slippageBps, feeBps: plan.feeBps,
  }, now(), account);
}

function recordKoruIntent(
  s: Ledger, now: () => number, intent: Intent, exhausted: boolean, repair: KoruRepair, ruleIssue?: string,
) {
  const { strategy, restoreQty } = repair;
  if (restoreQty) {
    const grant = requireCloseRestore(s, restoreQty);
    grant.sent = grant.done === s.job!.done ? grant.sent + 1 : 1;
    grant.done = s.job!.done;
    logCheck(s.job!, now(), ruleIssue + '，只减仓委托已拒绝', '尝试买开 Gate 回补 ' + restoreQty + ' 股');
  }
  s.inBatch = true;
  s.job!.pending = intent;
  s.pendingAt = now();
  Object.assign(s, emptyEvidence());
  s.job!.message = restoreQty ? '买开 Gate 回补 ' + restoreQty + ' 股，核对委托'
    : strategy === 'hedge' ? '自动补齐缺失腿，核对委托' : '自动减掉多出的一腿，核对委托';
  s.job!.updatedAt = now();
  // 先计次再发送。回执丢失后由原号核对补记成交时，也不能漏掉减仓次数。
  if (s.job!.plan.action === 'open') {
    const auto = s.job!.autoResume!;
    if (strategy === 'hedge') auto.koruHedge = intent.text;
    else {
      auto.reduces = (auto.reduces ?? 0) + 1;
      auto.koruReduction = { text: intent.text, batch: auto.koruBasis!.text, reason: exhausted ? 'exhausted' : 'dust' };
    }
  } else s.job!.autoCloseSource = autoCloseSource(s, intent);
}

function recordKoruRejection(s: Ledger, now: () => number, message: string, intent: Intent) {
  if (s.job?.pending?.text !== intent.text) throw conflict('自动修复原号已变化，请核对');
  rememberCloseZero(s);
  delete s.job.autoCloseSource;
  settleKoruRepair(s.job, intent, false, now());
  s.job!.pending = null;
  s.pendingAt = null;
  Object.assign(s, emptyEvidence());
  if (s.job!.autoResume) s.job!.message = message;
  s.job!.updatedAt = now();
}

function recordKoruFill(s: Ledger, now: () => number, restoreQty?: string) {
  const a = s.job!.autoResume!;
  if (restoreQty) logCheck(s.job!, now(), '只减被拒后买开 Gate 回补 ' + restoreQty + ' 股',
    '已核实成交，平仓进度保持 ' + s.job!.done + ' 股');
  // 核清的只减回退已在核仓事务写入等待时间，剩余敞口和零头仍立即处理。
  a.nextAt ??= now();
}

interface KoruGuards {
  checkLock: () => void;
  authorized: () => boolean;
  alive: () => boolean;
  reserveHedge: (amount: number, margin: string) => (() => void) | void;
  countTry: () => void;
  giveUp: (reason: string) => void;
}

// 一轮保持同一计划、绑定和停发检查。平仓回补复用本轮拒绝原因，但重新核对账户和取价。
export function createKoruRecovery(runtime: Runtime, plan: Plan, binding: string, guards: KoruGuards) {
  const { book, now, market, client } = runtime;
  const { checkLock, authorized, alive, reserveHedge, countTry, giveUp } = guards;
  const close: CloseAttempt = { restoring: false, backoff: 0 };

  async function settleResidual(restore?: Restore): Promise<void> {
    const checkPosition = koruDispatchGuard(runtime, giveUp);
    const restoreQty = restore?.qty;
    const auto = book.state.job!.autoResume!;
    const opening = plan.action === 'open';
    const api = client();
    // 同账户的其他读取可能在等待或取价期间触发限频。读取和临发共用同一连接的截止时间。
    function checkCloseBackoff() {
      if (opening) return;
      close.backoff = api.readBackoff?.() ?? 0;
      if (close.backoff > 0) throw conflict('接口限频');
    }
    checkCloseBackoff();
    let strategy = koruStrategy(opening, auto, restore);
    const local = residualInfo(book.state.owned, plan.short);
    if (local.kind !== 'residual') throw conflict(local.kind === 'abnormal' ? local.reason : '两腿持仓已平衡，等待复查');
    if (opening && local.residualSide === 'short') return giveUp('开仓任务的空腿多于多腿，不属于正常分批单腿');
    if (restoreQty) {
      checkLock();
      requireCloseRestore(book.state, restoreQty);
      if (local.residualSide !== 'short' || local.residualQty !== restoreQty || local.shortVenue !== plan.short) {
        throw conflict('残腿方向或场所与任务不符');
      }
    }
    // 低于最小量直接只减时，不计为补齐次数耗尽后的回退。
    const exhausted = opening && strategy === 'reduce';
    let target = strategy === 'reduce' ? local.reduceOrder : local.hedgeOrder;
    const readTarget = async (target: Target) => {
      if (market.readQuote) return market.readQuote(target.venue, { fresh: true, capacity: !target.reduceOnly, funding: false });
      const snap = await market.read(local.shortVenue, true);
      return target.venue === 'GATE' ? snap.gate : snap.short;
    };
    const closeGrant = !opening && closeRestoreGrant(book.state.job!, binding);
    const auditOpen = !!restoreQty || (strategy === 'hedge' && usesKoruOpenRecovery(plan) && splitKoruOpen(plan));
    if (!restore && (auditOpen || closeGrant) && !runtime.link) {
      // A restarted process must subscribe before reading the recovery snapshot.
      try { await runtime.prepareMaker?.(); }
      catch (error) {
        if (opening) {
          if (alive()) countTry();
          throw error;
        }
        // 失败只禁止买开。保留正常只减出口，不能在拒单后补订阅追认本轮授权。
      }
      if (!alive()) return;
    }
    const audit = auditOpen || closeGrant ? hedgeAudit(runtime, checkLock) : undefined;
    if (restore) {
      const meta = makerBase(restore.prior);
      if (meta?.assetIssue) throw conflict(meta.assetIssue.reason);
      if (restore.prior.openBlocked) throw conflict(restore.prior.openBlocked);
    }
    // 与账户并行预取减仓腿盘口。零头改为减仓时无需再等一轮行情。
    const reduceQuote = opening && strategy === 'hedge' ? readTarget(local.reduceOrder).catch(() => undefined) : undefined;
    const [quoteRead, accountRead] = await Promise.allSettled([
      readTarget(target), readKoruAccount(api, book, plan, { audit, auditOpen, trackClose: !!closeGrant }),
    ]);
    if (!alive()) return;
    if (accountRead.status === 'rejected') {
      checkPosition(undefined, target.reduceOnly);
      throw accountRead.reason;
    }
    let account = accountRead.value;
    // 盘口失败或下一轮读回旧号都不能抹去本次已核实的换仓，也不能切换策略继续修复。
    requireCurrent(account, now());
    checkKoruResidualIdentity(book, account, now(), giveUp);
    checkPosition(account, target.reduceOnly);
    if (quoteRead.status === 'rejected') throw quoteRead.reason;
    let quote = quoteRead.value;
    if (opening && strategy === 'hedge' && belowHedgeMinimum(quote, plan, local.residualQty, plan.slippageBps)) {
      const reducing = await reduceQuote;
      if (!alive()) return;
      checkPosition(account, true);
      if (!reducing) throw conflict('零头低于补齐腿最小委托量，减仓腿盘口读取失败');
      strategy = 'reduce';
      target = local.reduceOrder;
      quote = reducing;
    }
    requireOwned(book.state, account, now());
    if (opening && strategy === 'reduce' && (auto.reduces ?? 0) >= MAX_REDUCES) {
      return giveUp('同一进度已达自动减仓次数上限');
    }
    let release: (() => void) | void = undefined;
    const before = { ...book.state.owned };
    const repair = { local, strategy, target, restoreQty };
    const price = () => priceKoruRepair(quote, account, now, plan, repair);
    let view: BalancePreview, intent: Intent;
    try {
      if (target.reduceOnly) requireKoruReduction(book.state, account, target.venue);
      if (strategy === 'hedge' && audit) account = audit.verify(account);
      if (strategy === 'hedge') requireKoruHedge(book.state, account);
      if (restore) verifyRestorePositions(book.state, restore, account);
      const info = checkKoruBalance(book.state, plan, account, now, repair);
      const quoted = price();
      if (quoted.errors.length || !quoted.qty || !quoted.limitPrice || !quoted.worstPrice || !quoted.estimatedNotional) {
        throw conflict(quoted.errors[0] ?? '无法生成单腿处理报价');
      }
      if (strategy === 'hedge') {
        if (restoreQty && quoted.qty !== restoreQty) throw conflict('回补委托须等于本批残腿股数');
        const worst = D.max(quoted.limitPrice, quote.mark!, target.side === 'BUY' ? quote.ask! : quote.bid!);
        const amount = Number(worst.times(quoted.qty).toFixed(2, D.ROUND_UP));
        if (!Number.isFinite(amount) || amount <= 0) throw conflict('自动补齐额度无法核实');
        release = reserveHedge(amount, quoted.requiredMargin ?? String(amount));
      }
      view = {
        previewId: randomUUID(), expiresAt: now(), revision: book.revision, strategy, venue: target.venue, side: target.side,
        qty: quoted.qty, reduceOnly: target.reduceOnly, tif: 'FOK', limitPrice: quoted.limitPrice, worstPrice: quoted.worstPrice,
        slippageBps: plan.slippageBps, estimatedNotional: quoted.estimatedNotional, requiredMargin: quoted.requiredMargin,
        residualSide: info.residualSide, residualVenue: info.excessVenue, shortVenue: info.shortVenue,
        residualQty: info.residualQty, account,
      };
      intent = {
        tif: 'FOK', venue: target.venue, side: target.side, qty: quoted.qty, price: quoted.limitPrice,
        reduceOnly: target.reduceOnly, text: (strategy === 'reduce' ? 'koru-br-' : 'koru-bh-') + randomUUID(),
      };
    } catch (error) {
      // 零头只减报价或本地检查失败，下轮重新核对最小量，不累计补齐失败。
      if (!opening || strategy === 'hedge' || exhausted) countTry();
      throw error;
    }
    let sent = false;
    try {
      book.update(s => recordKoruIntent(s, now, intent, exhausted, repair, close.ruleIssue));
      sent = true;
      const revision = book.revision;
      if (closeGrant && runtime.link?.closeFeed) watchCloseEcho(runtime.link, intent);
      const outcome = await executeAcceptedBalance(runtime, view, intent, before, () => {
        if (!alive() || book.revision !== revision || book.state.job?.pending?.text !== intent.text) {
          throw conflict('任务或委托状态已变化，不再处理单腿');
        }
        requireJobWindow(book.state.job, now());
        checkPosition(account, target.reduceOnly);
        if (restoreQty && !closeRestoreGrant(book.state.job, binding)) throw conflict('平仓回补授权已撤销');
        checkCloseBackoff();
        requireOwned(book.state, account, now());
        if (target.reduceOnly) requireKoruReduction(book.state, account, target.venue);
        if (strategy === 'hedge') audit?.beforeSend(account);
        const current = price();
        if (market.isBookCurrent?.(quote) === false || current.errors.length || current.qty !== intent.qty ||
            current.limitPrice !== intent.price) throw conflict('单腿处理条件已变化');
      }, message => {
        if (runtime.link?.closeEcho?.text === intent.text) delete runtime.link.closeEcho;
        book.update(s => recordKoruRejection(s, now, message, intent));
      });
      const filled = !new D(before[target.venue]).eq(book.state.owned[target.venue]);
      if (outcome.status === 'pending') throw conflict(outcome.message);
      if (!filled) {
        if (!opening) countTry();
        if (!opening && intent.reduceOnly) {
          if (closeGrant && !book.state.job!.autoResume?.koruBasis?.gate) {
            throw conflict('GATE 持仓编号或创建时间已变化，已撤销回补，仅可减原空仓');
          }
          close.ruleIssue = outcome.ruleIssue;
          if (close.ruleIssue && alive() && closeRestoreGrant(book.state.job!, binding) &&
              local.residualSide === 'short' && intent.venue === 'BINANCE' && intent.qty === local.residualQty) {
            close.restoring = true;
            return settleResidual({ qty: local.residualQty, prior: account });
          }
        }
        throw conflict(outcome.message);
      }
      if (!authorized()) return;
      book.update(s => recordKoruFill(s, now, restoreQty));
    } finally {
      if (release && (!sent || (!book.state.job?.pending && !book.state.job?.ioc))) {
        try { release(); } catch { /* best effort */ }
      }
    }
  }

  return { settleResidual, close };
}
