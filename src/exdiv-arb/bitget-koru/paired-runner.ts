import { anySignal } from '../../any-signal.mjs';
import { OrderOwnerConflict } from '../../connector.ts';
import { add, cmp, floorToStep, isZero, mul, sub } from '../../decimal.ts';
import type { ResolvedAccountCredentials } from './accounts.ts';
import { checkSendQuote, depthBudget, legRule, orderPrice, withinSlippage } from './execution.ts';
import { executeSingleOrder, freezeOwner, sleepAbortable, validateOriginal, withPhaseSignal, type OrderRunnerDeps } from './order-runner.ts';
import { runGroups, scaleLeg, type Pair, type Risk } from './parallel.ts';
import { findLegQuote, minimumPrice, numberToDecimal, validateOrderAgainstSpec } from './pricing.ts';
import { KORU_SYMBOL, type BitgetKoruConfig, type BitgetKoruJob, type BitgetKoruMarketView,
  type BitgetKoruOrderRecord as Order, type BitgetKoruPreviewLeg as Leg } from './types.ts';

interface Runtime {
  job: BitgetKoruJob;
  jobHex12: string;
  batches: Leg[][];
  sliceUsd: number;
  cfg: BitgetKoruConfig;
  deps: OrderRunnerDeps;
  signal: AbortSignal;
  risk: () => Risk;
  market: () => BitgetKoruMarketView;
  blocked: () => boolean;
  checkLease: () => void;
  checkContinue: () => void;
  read: (legs: Leg[], signal: AbortSignal) => Promise<void>;
  account: (leg: Leg, qty: string) => ResolvedAccountCredentials;
  project: (legs: Leg[]) => void;
  verify: () => Promise<void>;
}

// 同一品种的 Maker 和增量对冲由一个循环串行核清。两组仅共用写者、序号和同步风险检查。
export async function executePairs(run: Runtime) {
  const { job, jobHex12, cfg, deps } = run;
  let seq = 0;
  // 从意图落盘前至最后一笔原号核清，始终保留两边各自未入账的风险。
  const reserved = new Map<Pair, { qty: string; start: number }>();
  const quote = (leg: Leg, qty: string) => {
    const q = findLegQuote(run.market(), leg.venue, leg.symbol);
    const price = orderPrice(q, leg.side, leg.orderType);
    if (!price) throw new Error(`${leg.venue}:${leg.symbol} 缺少可执行报价`);
    checkSendQuote(leg, qty, price, q, deps.now(), cfg.maxBookAgeMs, cfg.maxSpreadBps, cfg.maxSlippageBps, true);
    if (leg.symbol === KORU_SYMBOL && (leg.venue === 'bitget' || leg.orderType === 'market')) {
      const cost = leg.orderType === 'market' ? depthBudget(q, leg.side, qty, leg.limitPrice, cfg.maxSlippageBps).amount : mul(qty, price);
      if (cmp(cost, numberToDecimal(run.sliceUsd)) > 0) throw new Error('挂单或市价深度成本超过单批上限');
    }
    return price;
  };
  const guard = (pair: Pair, qty: string, intent: boolean) => {
    run.checkContinue();
    const risk = run.risk();
    if (risk.room(pair.maker) + 1e-8 < (intent ? 0 : Number(qty) * risk.unit(pair.maker.symbol))) {
      throw new Error('发送前动态偏离额度不足');
    }
    for (const leg of [pair.maker, pair.hedge]) {
      quote(leg, qty);
      run.account(leg, qty);
    }
    if (!pair.maker.reduceOnly) projectRemaining();
  };
  const projectRemaining = () => {
    const projected: Leg[] = [];
    for (const [active, reservation] of reserved) {
      for (const l of [active.maker, active.hedge]) {
        const booked = add(...job.orders.slice(reservation.start)
          .filter(o => o.symbol === l.symbol && o.venue === l.venue).map(o => o.bookedFilledQty));
        const left = sub(reservation.qty, booked);
        if (!isZero(left)) projected.push(scaleLeg(l, left));
      }
    }
    run.project(projected);
  };

  const hedgeDelta = async (pair: Pair, maker: Order, terminal: boolean, signal: AbortSignal) => {
    const leg = pair.hedge;
    const linked = job.orders.filter(o => o.makerClOrdId === maker.clOrdId);
    if (linked.some(o => o.status !== 'filled' || cmp(o.bookedFilledQty, o.qty) !== 0)) {
      throw new Error(`${leg.symbol} 存在在途、未决或未全成市价单，禁止重复对冲`);
    }
    const due = sub(maker.bookedFilledQty, add(...linked.map(o => o.bookedFilledQty)));
    if (isZero(due)) return;
    if (cmp(due, '0') < 0) throw new Error('已对冲量超过挂单实成');
    // 增量不足最小金额时继续合并同张挂单的实成。实际发单前仍以最新行情再校验一次。
    await run.read([leg], signal);
    const spec = legRule(run.market(), leg);
    const qty = floorToStep(due, spec.quantityStep);
    const q = findLegQuote(run.market(), leg.venue, leg.symbol);
    const minimum = minimumPrice(q, leg.orderType, orderPrice(q, leg.side, leg.orderType) ?? '0');
    if (isZero(qty) || validateOrderAgainstSpec(qty, minimum, spec)) {
      if (!terminal) return; // 等待同单下一笔实成，永不超额取整。
      throw new Error(`${leg.symbol} 市价尾差 ${due} 不足最小成交量，须人工核对`);
    }
    const check = () => {
      signal.throwIfAborted();
      run.checkContinue();
      run.account(leg, qty);
      const price = quote(leg, qty);
      if (!leg.reduceOnly) {
        // 同标的串行。其他组已落盘而未核清的市价单，须在检查和临发两处一并占用本户额度。
        const projected = [scaleLeg(leg, qty)];
        for (const order of job.orders) {
          if (order.accountId !== leg.accountId || order.symbol === leg.symbol || order.reduceOnly
            || order.orderType !== 'market' || !['intent', 'working', 'partially_filled', 'uncertain'].includes(order.status)) continue;
          const other = [...reserved.keys()].find(p => p.hedge.symbol === order.symbol && p.hedge.accountId === order.accountId);
          if (!other) throw new Error('同户在途市价单缺少配对预算，禁止继续对冲');
          const left = sub(order.qty, order.bookedFilledQty);
          if (!isZero(left)) projected.push(scaleLeg(other.hedge, left));
        }
        run.project(projected);
      }
      return price;
    };
    const price = check();
    const account = run.account(leg, qty);
    const result = await executeSingleOrder(deps, {
      job, jobHex12, role: leg.role, seq: seq++, attempt: 0, account, makerClOrdId: maker.clOrdId,
      symbol: leg.symbol, side: leg.side, orderType: 'market', price, qty, reduceOnly: leg.reduceOnly, signal,
      beforeSendGuard: check, checkLedgerBlocked: run.blocked,
    });
    if (result.status !== 'settled' || cmp(result.order.bookedFilledQty, qty) !== 0) {
      throw new Error(result.message ?? `${leg.symbol} 市价未足额对冲，已成交 ${result.order.bookedFilledQty}/${qty}`);
    }
    if (terminal && cmp(qty, due) < 0) throw new Error(`${leg.symbol} 尚余 ${sub(due, qty)} 股不足市价步长，请核对残腿`);
  };

  const prepare = (pair: Pair, signal: AbortSignal) => run.read([pair.maker, pair.hedge], signal);
  const prepared = new Set<Leg>();
  const next = async (pair: Pair, signal: AbortSignal) => {
    // 首次使用刚完成的统一预检。护盾的下一合约和后续委托重新读取。
    if (prepared.size < 2 && !prepared.has(pair.maker) && !job.orders.length) {
      prepared.add(pair.maker);
      return;
    }
    await prepare(pair, signal);
  };
  const send = async (pair: Pair, qty: string, signal: AbortSignal, hardStop: AbortSignal) => {
    const leg = pair.maker;
    const maxAttempts = Math.min(100, Math.max(1, deps.maxChaseAttempts));
    let clipped = false;
    const currentSeq = seq++;
    reserved.set(pair, { qty, start: job.orders.length });
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt) {
          await sleepAbortable(Math.min(500, deps.chaseWaitMs), signal);
          await prepare(pair, signal);
        }
        signal.throwIfAborted();
        guard(pair, qty, false);
        const price = quote(leg, qty);
        const account = run.account(leg, qty);
        const result = await executeSingleOrder(deps, {
          job, jobHex12, role: leg.role, seq: currentSeq, attempt, account, symbol: leg.symbol,
          side: leg.side, orderType: 'post_only', price, qty, reduceOnly: leg.reduceOnly, signal,
          hedgeSignal: hardStop,
          waitMsBeforeCancel: Math.min(deps.chaseWaitMs, 30_000), checkLedgerBlocked: run.blocked,
          beforeSendGuard: () => {
            signal.throwIfAborted();
            guard(pair, qty, true);
            if (cmp(quote(leg, qty), price) !== 0) throw new Error('发送前挂单报价已变化');
          },
          onMakerUpdate: async (maker, terminal, budget) => {
            const allowed = anySignal([hardStop, budget]);
            await hedgeDelta(pair, maker, terminal, allowed);
            if (terminal || signal.aborted) return 'cancel';
            await prepare(pair, allowed);
            if (signal.aborted) return 'cancel';
            run.checkContinue();
            if (run.risk().room(leg) < -1e-8) { clipped = true; return 'cancel'; }
            const remaining = sub(qty, maker.bookedFilledQty);
            if (isZero(remaining)) return 'cancel';
            const makerRule = legRule(run.market(), leg);
            if (validateOrderAgainstSpec(remaining, price, makerRule)) return 'cancel';
            // 挂单存续期间持续确认对侧仍能接下全部余量与此前不足一步的尾差。
            const covered = add(...job.orders.filter(o => o.makerClOrdId === maker.clOrdId).map(o => o.bookedFilledQty));
            const unhedged = sub(qty, covered);
            quote(pair.hedge, unhedged);
            run.account(pair.hedge, unhedged);
            if (!leg.reduceOnly) projectRemaining();
            const current = quote(leg, remaining);
            if (!withinSlippage(current, price, cfg.maxSlippageBps)) return 'cancel';
            return 'keep';
          },
        }).catch(async err => {
          // 受理后写盘异常不应留下无限期挂单。只用本次已落库的确定性客户号查撤，
          // 不在账本锁停下采用结果、解除占用或补发。写权或身份已失效时交给接管者。
          const original = job.orders.slice(reserved.get(pair)!.start).findLast(o =>
            o.symbol === leg.symbol && o.accountId === account.accountId && o.orderType === 'post_only');
          if (run.blocked() && original && !original.ownerConflict && ['working', 'partially_filled', 'uncertain'].includes(original.status)) {
            const client = deps.getClient(account.venue);
            const ref = { symbol: leg.symbol, clOrdId: original.clOrdId, ordId: null };
            const mode = account.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard';
            const beforeSend = () => {
              if (original.ownerConflict) throw new Error('原单归属冲突，禁止撤单');
              deps.assertWriter?.();
              deps.beforeCancel?.(account);
            };
            beforeSend();
            const query = () => withPhaseSignal(deps.settleTimeoutMs, sig =>
              client.queryOrder(account.credentials, ref, sig, mode));
            try {
              const known = await query();
              if (known && !known.terminal) {
                validateOriginal(original, known, account);
                beforeSend();
                await withPhaseSignal(deps.settleTimeoutMs, sig =>
                  client.cancelOrder(account.credentials, ref, { signal: sig, mode, beforeSend })).catch(cancelError => {
                    if (cancelError instanceof OrderOwnerConflict) throw cancelError;
                  });
                await query();
              }
            } catch (fallbackError) {
              if (fallbackError instanceof OrderOwnerConflict) freezeOwner(deps, account, job, original);
            }
          }
          throw err;
        });
        if (result.status === 'rejected') {
          if (result.postOnlyRejected && attempt + 1 < maxAttempts) continue;
          if (!hardStop.aborted) await run.verify();
        }
        if (result.status !== 'settled') {
          if (result.status === 'attention' || result.status === 'uncertain') job.status = 'attention';
          throw new Error(result.message ?? '挂单未核清');
        }
        if (!signal.aborted && !isZero(result.order.bookedFilledQty)) await run.verify();
        return { filled: result.order.bookedFilledQty, clipped };
      }
      throw new Error('超过追价次数');
    } finally { reserved.delete(pair); }
  };
  await runGroups({ job, batches: run.batches, now: deps.now, save: () => deps.store.upsertJob(job),
    signal: run.signal, checkLease: run.checkLease, risk: run.risk, market: run.market, prepare: next, send });
}
