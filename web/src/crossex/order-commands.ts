import { EXIT_DAY } from '../../../src/crossex/exit-conditions.ts';
import type { BalancePreview, BalanceStrategy, Preview } from '../../../src/crossex/types.ts';
import { isMakerMode, usesMarketHedge } from '../../../src/crossex/types.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import { accountPosFor, baseCoinOf, formatPairLabel, isLegacyExecution, isLegacyKoruPair, koreaPair, resolveMakerLeg,
  samePair, usesGenericMarketHedge } from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { api } from '../api.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { activePairOfDraft, balanceBarrier, confirmMode, matchesAddition, num, previewLimits, sizeLabel, summary,
  VENUE } from './crossex-form.ts';
import type { CrossExCommands } from './use-crossex-session.ts';

export function orderCommands(commands: CrossExCommands) {
  const {
    perform, deny, estimate, account, revision, latest, draft, state, activeKey, activePair, setPreview,
    livePreview, activeRow, tradeDialog, tradeInvalid, write, executionGrants, pairScope, setBalancePreview,
    liveBalancePreview, dialog, unavailable, serverNow,
  } = commands;

  const getPreview = () => perform(async () => {
    if (deny || !estimate?.plan || !account) return;
    const token = revision.current;
    const response = await api<Preview>('/api/crossex/preview', { body: { plan: estimate.plan }, timeoutMs: 25000 });
    if (token !== revision.current || latest.current.unavailable || draft.closeBasis !== latest.current.closeBasis) return;
    if (!response?.previewId || response.account.uid !== latest.current.state?.account?.uid ||
        latest.current.state?.bindingVersion !== state?.bindingVersion ||
        latest.current.state?.revision !== state?.revision || latest.current.activeKey !== activeKey ||
        !samePair(response.plan.pair ?? activePairOfDraft({ short: response.plan.short }), activePair) ||
        response.plan.action !== draft.action ||
        JSON.stringify(response.plan.exit) !== JSON.stringify(estimate.plan.exit) ||
        (response.plan.exit && (!Number.isSafeInteger(response.exitUntil) ||
          response.exitUntil !== response.expiresAt - 30_000 + response.plan.exit.days * EXIT_DAY ||
          !response.account.positionVersion || !new D(response.plan.feeBps).eq(estimate.plan.feeBps) ||
          !new D(response.plan.qty).eq(estimate.plan.qty) || !new D(response.plan.slice).eq(estimate.plan.slice))) ||
        (response.plan.mode ?? 'fok') !== draft.mode ||
        resolveMakerLeg(response.plan) !== (isMakerMode(draft.mode) ? draft.makerLeg : 'A') ||
        (response.plan.hedgeOrderType ?? 'ioc') !== (estimate.plan.hedgeOrderType ?? 'ioc') ||
        !Number.isFinite(response.expiresAt)) {
      throw new Error('预览与当前账户、组合、挂单腿、对冲方式或执行模式不一致，请重新预览');
    }
    if (draft.action === 'close' && (response.account.positionVersion !== latest.current.state?.account?.positionVersion ||
        (draft.closeBasis && (draft.closeBasis.positionVersion !== (response.account.positionVersion ?? null) ||
          !new D(response.plan.qty).eq(draft.qty))))) throw new Error('平仓预览与当前持仓或数量不一致，请重新核对');
    if (draft.addition && (!latest.current.state || latest.current.deny ||
        !matchesAddition(draft, latest.current.state, response.account) || !new Decimal(response.plan.qty).eq(estimate.plan.qty))) {
      throw new Error('加仓预览与当前持仓或本次增量不一致，请重新核对');
    }
    if (response.pricing.errors.length && !response.pricing.waitForSpread) throw new Error(response.pricing.errors.join(' · '));
    setPreview(response);
  });

  const start = () => perform(async () => {
    if (!livePreview || deny) return;
    const { previewId, plan, expiresAt } = livePreview;
    const planPair = plan.pair ?? activePairOfDraft({ short: plan.short });
    const base = plan.action === 'open'
      ? new D(isLegacyKoruPair(planPair) ? livePreview.account.positions.GATE : accountPosFor(livePreview.account, planPair.legA.symbol)).abs()
      : new D(0);
    const unit = sizeLabel(baseCoinOf(planPair.legA.symbol) ?? '标的单位');
    const message = [
      `CrossEx 账户 ${livePreview.account.uid} · ${isLegacyKoruPair(planPair) ? 'KORU/USDT' : formatPairLabel(planPair)}`,
      summary(plan, false, { portfolio: state?.portfolio, exitUntil: livePreview.exitUntil }),
      ...(draft.addition ? ['本次加仓 ' + plan.qty + ' ' + unit + '。' + (activeRow?.adl ? '启动后本组 ADL 保护会解除，需重新核对开启。' : '')] : []),
      ...(base.gt(0) ? ['当前持仓 ' + base.toFixed() + ' ' + unit + (isLegacyKoruPair(planPair) ? '，完成后每腿合计 ' : '，完成后主腿合计 ') + base.plus(plan.qty).toFixed() + ' ' + unit + '。'] : []),
      previewLimits(livePreview),
      isMakerMode(plan.mode)
        ? (isLegacyExecution(plan)
          ? (usesMarketHedge(plan)
            ? '盘口变化时批内自动撤单核实并追价重挂，单批可能多次挂单并对冲。Gate 成交后 Binance 立即发送市价对冲（无保护限价），成交价随盘口波动；未足额成交、深度不足或零头不足起订时，可能留下单腿敞口。'
            : '盘口变化时批内自动撤单核实并追价重挂，单批可能多次挂单和对冲。IOC 未足额成交或零头不足起订时，可能留下单腿敞口。')
          : koreaPair(planPair) ? '部分成交后撤余单，按原号核清后限价 IOC 对冲，未足额可能留下残腿。'
          : usesGenericMarketHedge(plan)
            ? '单笔挂单最长 45 秒，超时或停止时撤余核单。首腿成交后对冲腿立即发送市价单（无保护限价），成交价随盘口波动；未足额成交、深度不足或零头不足起订时，可能留下单腿敞口。'
            : '单笔挂单最长 45 秒，超时或停止时撤余核单。IOC 未足额成交或零头不足起订时，可能留下单腿敞口。')
        : '两腿依次发送，可能只成交一腿。',
      plan.exit ? '关闭页面不会停止条件退出。到期不发新批次。' : '每批按最新盘口定价。确认后 24 小时内有效，超时暂停。关闭页面不会停止任务。',
    ].join('\n');
    if (!await tradeDialog.confirm(message, { title: '确认实盘' + (draft.addition ? '加仓' : plan.action === 'open' ? '开仓' : '平仓'), confirmLabel: '确认发送实盘委托', tone: 'danger' })) return;
    const current = latest.current;
    // 确认可能先于到期定时器返回，上一帧的 deny 不能代表此刻的账户时效。
    const now = current.serverNow();
    const fresh = current.state && currentTaskAccount(current.state, now);
    if (tradeInvalid() || current.preview?.previewId !== previewId || current.deny || current.unavailable ||
        !fresh || fresh.uid !== livePreview.account.uid || expiresAt <= now) {
      setPreview(null);
      throw new Error('预览已失效或行情条件变化，请重新核对');
    }
    await write('start', { previewId, ...confirmMode(plan), ...executionGrants(plan), ...(plan.exit && { exitUntil: livePreview.exitUntil }) });
  });

  const getBalancePreview = (strategy: BalanceStrategy, slippageBps: string) => perform(async () => {
    if (!state || !account || unavailable) return;
    const isLegacy = isLegacyKoruPair(activePair);
    const barrier = balanceBarrier(state, serverNow(), strategy, draft.short, isLegacy ? undefined : activePair);
    if (barrier) throw new Error(barrier);
    const trimmed = slippageBps.trim();
    if (!/^\d{1,4}(?:\.\d{1,8})?$/.test(trimmed) || new Decimal(trimmed).lt(0) || new Decimal(trimmed).gt(500)) {
      throw new Error('平衡滑点上限须为 0 至 500 bp 的有效数值');
    }
    const normalizedSlippage = new Decimal(trimmed).toFixed();
    const token = revision.current;
    const { balanceScope } = latest.current;
    setBalancePreview(null);
    const body = isLegacy
      ? { strategy, slippageBps: normalizedSlippage, short: state.job?.plan.short ?? draft.short, ...pairScope }
      : { strategy, slippageBps: normalizedSlippage, pair: activePair, ...pairScope };
    const response = await api<BalancePreview>('/api/crossex/balance-preview', {
      body,
      timeoutMs: 25000,
    });
    if (token !== revision.current || latest.current.unavailable) return;
    const currentState = latest.current.state;
    if (!response?.previewId || latest.current.balanceScope !== balanceScope || currentState?.bindingVersion !== state.bindingVersion ||
        response.account?.uid !== account.uid || response.account.uid !== currentState?.account?.uid ||
        response.account.positionVersion !== account.positionVersion || response.account.positionVersion !== currentState.account.positionVersion ||
        response.revision !== currentState?.revision || !Number.isFinite(response.expiresAt) ||
        response.strategy !== strategy || response.reduceOnly !== (strategy === 'reduce') ||
        (!isLegacy && (!response.pair || !samePair(response.pair, activePair) || !response.symbol)) ||
        !new Decimal(response.slippageBps).eq(normalizedSlippage)) {
      throw new Error('一键平衡预览与当前账户、任务版本或策略不一致，请重新预览');
    }
    setBalancePreview(response);
  });

  const executeBalance = () => perform(async () => {
    const bp = liveBalancePreview;
    if (!bp || !state || !account || unavailable) return;
    const matchesPosition = () => {
      const current = latest.current.state?.account;
      return current?.uid === bp.account.uid && current.positionVersion === bp.account.positionVersion;
    };
    if (!matchesPosition() || latest.current.balancePreview?.previewId !== bp.previewId) {
      setBalancePreview(null);
      throw new Error('一键平衡预览已失效或持仓已变化，请重新预览');
    }
    const targetPair = bp.pair ?? activePair;
    const isLegacy = !bp.pair || isLegacyKoruPair(bp.pair);
    const barrier = balanceBarrier(state, serverNow(), bp.strategy, bp.shortVenue, isLegacy ? undefined : targetPair);
    if (barrier) {
      setBalancePreview(null);
      throw new Error(barrier);
    }
    const quoteCoin = bp.quoteCoin ?? 'USDT';
    const marginCoin = isLegacy ? 'USDT' : 'USD';
    const unit = isLegacy ? '股' : (baseCoinOf(bp.symbol ?? targetPair.legA.symbol) ?? '份');
    const excessUnit = isLegacy ? '股' : (baseCoinOf(bp.residualSymbol ?? targetPair.legA.symbol) ?? '份');
    const modeText = bp.strategy === 'reduce'
      ? '只减平掉多余腿（推荐，不占开仓保证金）'
      : '补齐缺失腿（新开仓，受保证金与风险档位约束）';
    const pairLabel = isLegacy ? 'KORU/USDT' : formatPairLabel(targetPair);
    const residualText = isLegacy
      ? (bp.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[bp.shortVenue] + ' 空头多余 ') + bp.residualQty + ' ' + excessUnit
      : VENUE[bp.residualVenue] + (bp.residualSide === 'long' ? ' 多头多余 ' : ' 空头多余 ') + bp.residualQty + ' ' + excessUnit;
    const tifNote = bp.tif === 'IOC'
      ? 'IOC 允许在保护限价内部分成交，未成交余量自动撤单；若仍有残腿可继续一键平衡。'
      : 'FOK 未全额成交会自动撤单，不留部分成交零头。';
    const message = [
      'CrossEx 账户 ' + bp.account.uid + ' · ' + pairLabel + ' 双腿一键平衡',
      '平衡方式：' + modeText,
      '残腿：' + residualText,
      '本次委托：' + VENUE[bp.venue] + ' ' + (bp.side === 'BUY' ? '买入' : '卖出') + ' ' + bp.qty + ' ' + unit + (bp.reduceOnly ? '（只减）' : '（开仓）') + ' · 限价 ' + bp.tif,
      '保护限价 ' + bp.limitPrice + ' ' + quoteCoin + '（盘口最差价 ' + bp.worstPrice + ' ' + quoteCoin + '，滑点上限 ' + bp.slippageBps + ' bp）',
      ...(bp.requiredMargin && bp.requiredMargin !== '0'
        ? ['预计所需保证金 ' + num(bp.requiredMargin, 2) + ' ' + marginCoin + '（可用 ' + num(bp.account.available, 2) + ' ' + marginCoin + '）'] : []),
      tifNote + '请核实后确认发送实盘平衡委托。',
    ].join('\n');
    if (!await dialog.confirm(message, { title: '确认双腿一键平衡', confirmLabel: '确认发送一键平衡委托', tone: 'danger' })) return;
    const current = latest.current;
    if (current.unavailable || !current.state || current.state.bindingVersion !== state.bindingVersion ||
        !matchesPosition() || current.balancePreview?.previewId !== bp.previewId ||
        bp.expiresAt <= current.serverNow() || current.state.revision !== bp.revision) {
      setBalancePreview(null);
      throw new Error('一键平衡预览已失效或状态已变化，请重新预览');
    }
    const freshBarrier = balanceBarrier(current.state, current.serverNow(), bp.strategy, bp.shortVenue, isLegacy ? undefined : targetPair);
    if (freshBarrier) {
      setBalancePreview(null);
      throw new Error(freshBarrier);
    }
    await write('balance', { previewId: bp.previewId });
  });


  return { getPreview, start, getBalancePreview, executeBalance };
}
