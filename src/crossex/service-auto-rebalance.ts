import { ContractError } from '../contracts.ts';
import { nyseMarketCloseInfo } from '../market/nyse-calendar.ts';
import type { Runtime } from './execution.ts';
import { D, requireTradingPair } from './guards.ts';
import { conflict } from './ledger.ts';
import type { Market } from './market.ts';
import { koreaPair, isLegacyKoruPair, pairKey } from './pair.ts';
import {
  computeRebalanceMetrics, closeWindow, hasCloseRemainder, executeRebalance, isDueAutoRebalance,
  MAX_CONSECUTIVE_ZERO_FILLS,
} from './rebalance.ts';
import type { Account, PairConfig } from './types.ts';
import type { ServiceClient, GuardL205 } from './service-access.ts';
import type { ServiceOptions } from './service.ts';

interface AutoRebalanceOptions {
  runtime: Runtime;
  client: ServiceClient;
  dividendDesk: ServiceOptions['dividendDesk'];
  latestAccount(): { account: Account } | null;
  warn(key: string, detail: string): void;
  guardL205Open: GuardL205;
}

// 这里只准备同步步骤。账户、行情和执行仍由 tick 在原有 try / finally 内依次等待。
export function prepareAutoRebalance(
  autoPair: PairConfig, { runtime, client, dividendDesk, latestAccount, warn, guardL205Open }: AutoRebalanceOptions,
) {
  const { book, market, now } = runtime;
  function plan() {
    requireTradingPair(autoPair);
    const reb = book.state.rebalance!;
    if (koreaPair(autoPair) && reb.authorization !== pairKey(autoPair)) {
      book.update(s => { s.rebalance!.config.enabled = false; s.notice = '请重新确认 KORU/EWY 自动调仓授权'; });
      return 'revoked' as const;
    }
    const tNow = now();
    const cooled = !reb.cooldownUntil || tNow >= reb.cooldownUntil;
    const closeInfo = nyseMarketCloseInfo(tNow);
    const inCloseWindow = closeWindow(autoPair, reb.config, tNow);
    const resetTarget = () => {
      const job = book.state.job;
      if (!job || job.status !== 'completed' || job.plan.action !== 'open' || !job.plan.dividendMandate?.balance ||
          !job.plan.pair || pairKey(job.plan.pair) !== pairKey(autoPair) || reb.authorization !== pairKey(autoPair) ||
          !closeWindow(autoPair, reb.config, now())) throw conflict('收盘配平授权或时段失效');
      const target = dividendDesk?.()?.reset(job.plan);
      if (!target) throw conflict('等待收盘净值');
      return target;
    };
    const underZeroFillLimit = (reb.consecutiveZeroFills ?? 0) < MAX_CONSECUTIVE_ZERO_FILLS;
    const windowDue = cooled && underZeroFillLimit && (
      reb.config.mode === 'close'
        ? inCloseWindow && (reb.lastAutoNyDate !== closeInfo.nyDate || hasCloseRemainder(book, autoPair, closeInfo.nyDate, tNow))
        : (reb.lastAutoAt === null || tNow - reb.lastAutoAt >= reb.config.intervalMin * 60_000)
    );
    if (!windowDue) return;
    if (autoPair.navQtyRatio) autoPair = { ...autoPair, navQtyRatio: resetTarget() };
    const autoRuntime: Runtime = {
      ...runtime,
      client: guard => client(guard, [autoPair.legA.symbol, autoPair.legB.symbol]),
    };
    const validCache = latestAccount();
    const cachedAcc = validCache
      && validCache.account.uid === book.state.binding!.uid
      && validCache.account.openOrders.length === 0
      && validCache.account.at <= tNow
      && tNow - validCache.account.at < 6000
      ? validCache.account
      : null;
    function readMarket() {
      return !isLegacyKoruPair(autoPair) && market.readPair
        ? market.readPair(autoPair, true)
        : market.read(autoPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
    }
    function dispatch(acc: Account, mkt: Market) {
      const metrics = computeRebalanceMetrics({
        pair: autoPair,
        owned: book.state.owned,
        ownedBySymbol: book.state.ownedBySymbol,
        account: acc,
        market: mkt,
        config: reb.config, daily: reb.daily,
        now: now(),
      });
      if (koreaPair(autoPair) && (metrics.cappedByRisk || (metrics.blockedReason && (!new D(metrics.legAQty).isZero() || !new D(metrics.legBQty).isZero())))) {
        warn('blocked', metrics.blockedReason ?? metrics.cappedReason ?? '调仓受限');
      }
      if (isDueAutoRebalance(reb, metrics, now(), book)) {
        const autoFence = runtime.killFence!();
        return executeRebalance(autoRuntime, autoPair, {
          auto: true,
          assertCanSend: () => {
            if (autoPair.navQtyRatio && resetTarget() !== autoPair.navQtyRatio) throw conflict('收盘净值已变化');
            if (runtime.killFence!() !== autoFence || !book.state.rebalance?.config.enabled ||
                (koreaPair(autoPair) && book.state.rebalance.authorization !== pairKey(autoPair))) {
              throw conflict('自动调仓已停用或服务正在停止，拒绝发单');
            }
          },
          checkL205: (n, reserve, p, singleMargin) => guardL205Open(p.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', n, reserve, p,
            singleMargin ?? (n !== null ? String(n) : undefined)),
        });
      }
    }
    function checkResult() {
      const result = book.state.rebalance?.lastResult;
      if (koreaPair(autoPair) && result && result.status !== 'aligned') warn('drift', '调仓后仍有偏离或未获成交，请检查持仓、当日限额与流动性');
    }
    return { autoRuntime, cachedAcc, readMarket, dispatch, checkResult };
  }

  function failed(error: unknown) {
    if (error instanceof ContractError && (error.code === 'loss_breaker_open' || error.code === 'loss_breaker_unknown')) {
      const message = error.message + '，自动调仓等待解除，未生成调仓委托';
      if (book.state.rebalance?.lastResult?.message !== message) {
        book.update(s => {
          if (!s.rebalance || s.rebalance.pending) return;
          s.rebalance.lastResult = { at: now(), status: 'skipped', message, symbol: autoPair.legA.symbol, auto: true };
        });
      }
    } else if (koreaPair(autoPair)) {
      warn('error', '调仓失败或待核对，请检查原单及持仓');
    }
  }
  return { plan, failed };
}
