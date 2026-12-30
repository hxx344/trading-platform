import type { PairConfig, RebalanceConfig, RebalancePreview, Venue } from '../../../src/crossex/types.ts';
import { accountLevFor, accountPosFor, baseCoinOf, formatPairLabel, isLegacyVenue, koreaPair, isTradingPair,
  legacyKoruSymbol, pairKey, samePair } from '../../../src/crossex/pair.ts';
import { api } from '../api.ts';
import { canSettleLeverage, leverageDraft, num, pairLeverageDraft, sizeLabel, VENUE } from './crossex-form.ts';
import type { CrossExCommands } from './use-crossex-session.ts';

export function riskCommands(commands: CrossExCommands) {
  const {
    perform, state, account, unavailable, tradeInvalid, setRebalancePreview, revision, pairScope, latest,
    liveRebalancePreview, tradeDialog, serverNow, write, marketOnly, canDisarmAdl, canDisableRebalance, dialog, switchingShort, activePair, activeKey,
  } = commands;

  const getRebalancePreview = (pair: PairConfig, repair?: 'reduce' | 'hedge') => perform(async () => {
    if (!state || !account || unavailable || tradeInvalid() || !isTradingPair(pair)) return;
    setRebalancePreview(null);
    const token = revision.current;
    const res = await api<RebalancePreview>('/api/crossex/rebalance-preview', {
      body: { pair, repair, ...pairScope },
      timeoutMs: 25_000,
    });
    if (token !== revision.current || latest.current.unavailable) return;
    if (!res?.previewId || res.revision !== latest.current.state?.revision || !Number.isFinite(res.expiresAt) ||
        latest.current.state?.bindingVersion !== state.bindingVersion || latest.current.state?.account?.uid !== account.uid ||
        !res.metrics || !samePair(res.metrics.pair, pair) || res.metrics.repair !== repair ||
        (repair && res.metrics.reduceOnly !== (repair === 'reduce'))) {
      throw new Error('调仓预览已过期或状态变化，请重新预览');
    }
    setRebalancePreview(res);
  });

  const executeRebalance = () => perform(async () => {
    const rp = liveRebalancePreview;
    if (!rp || !state || !account || unavailable || !rp.metrics.orderQty || !rp.metrics.targetSymbol) return;
    const text = [
      `CrossEx 账户 ${account.uid} · 一键调仓对齐`,
      `组合：${formatPairLabel(rp.metrics.pair)}`,
      `委托：${rp.metrics.targetSymbol} ${rp.metrics.orderSide === 'BUY' ? '买入' : '卖出'} ${rp.metrics.orderQty} ${sizeLabel(baseCoinOf(rp.metrics.targetSymbol) ?? '标的单位')}${rp.metrics.reduceOnly ? '（只减）' : '（开仓）'} · 限价 IOC ${rp.metrics.limitPrice}`,
      `预计名义 $${num(rp.metrics.estimatedNotionalUsd, 0)}，当前偏离 ${num(rp.metrics.driftPct, 2)}%`,
    ].join('\n');
    if (!await tradeDialog.confirm(text, { title: '确认一键调仓对齐', confirmLabel: '确认发送调仓委托', tone: 'danger' })) return;
    const current = latest.current;
    if (tradeInvalid() || current.unavailable || current.rebalancePreview?.previewId !== rp.previewId ||
        current.state?.bindingVersion !== state.bindingVersion || current.state?.sessionScope !== state.sessionScope ||
        current.state?.account?.uid !== account.uid || current.state?.revision !== rp.revision || rp.expiresAt <= current.serverNow()) {
      setRebalancePreview(null);
      throw new Error('调仓预览已失效，请重新预览');
    }
    setRebalancePreview(null);
    await write('rebalance', { previewId: rp.previewId });
  });

  const saveRebalanceConfig = async (config: RebalanceConfig, pair: PairConfig): Promise<boolean> => {
    let saved = false;
    await perform(async () => {
      if (!state || !isTradingPair(pair) || (config.enabled && tradeInvalid())) return;
      // 关闭只沿用本组已保存规则，不能把过期时的编辑一并提交，也不能切换默认组合。
      const savedConfig = state.rebalance?.config;
      const disabling = config.enabled === false && savedConfig?.enabled;
      if (disabling ? !canDisableRebalance || !samePair(pair, activePair) : !account || unavailable) return;
      const next = disabling ? { ...savedConfig, enabled: false } : config;
      const result = await write('rebalance-config', { bindingVersion: state.bindingVersion, revision: state.revision, config: { ...next,
        maxEwyUsd: next.maxEwyUsd ?? null, maxDailyAddUsd: next.maxDailyAddUsd ?? null,
        minAvailableUsd: next.minAvailableUsd ?? null, maxCarryBps: next.maxCarryBps ?? null },
        ...(!disabling && { activePair: pair }) });
      saved = result === 'submitted';
    });
    return saved;
  };

  const toggleAdl = () => perform(async () => {
    const pair = state?.ownedPair;
    if (!state?.adl || !pair) return;
    const enable = !state.adl.enabled && !state.adl.restoring;
    if (enable ? unavailable || marketOnly : !canDisarmAdl) return;
    const positionVersion = account?.positionVersion;
    const message = [
      formatPairLabel(pair),
      enable && state.job?.plan.action === 'open' && (state.job.status === 'paused' || state.job.status === 'stopped')
        ? `开仓任务保持${state.job.status === 'paused' ? '暂停' : '停止'}，开启保护不会自动恢复开仓。` : '',
      enable && pair.ratioMode === 'notional' ? (koreaPair(pair) && state.rebalance?.config.indexTarget
        ? '按指数价计算目标数量。变更计价方式需重新授权。' : '按两腿标记价折算名义敞口。变更计价方式需重新授权。') : '',
      enable ? '逐笔核实授权后的 ADL 原单和双腿实仓，同侧最多合并 50 笔，按三档护栏拆批对多余一腿发送保护限价只减单（LIMIT/IOC），以限价封顶替代无保护市价扫穿。'
        : '停用后仍监测 ADL。在途保护单仍须按原号核对。',
      state.portfolio ? '授权仅对本组生效。共享合约的 ADL 按各组当前任务创建时间从早到晚分摊。原号不明或分摊涉及的任一组未授权，相关组合转人工核对。' : '',
      enable ? '护栏：首单 90 秒内准入，1/2/3 档单批上限 10,000 / 20,000 / 30,000 USD（扫单冲击限 12 / 25 / 50 bp，保护缓冲 5 / 8 / 15 bp，且不超合约 maxLimit 与安全深度 85%），最多 100 批，执行窗 300 秒（单事件 360 秒，同侧合并上限 50 笔 / 600 秒）；盘口点差与最优价偏离标记价限 100 bp。' : '',
      enable ? '空闲保护重启超过 30 秒也会复核。账户、历史委托和双腿持仓一致后自动恢复授权。停机期间发现新 ADL 转人工。正在处理的 ADL 仅在重启间隔 ≤30 秒、续接 ≤2 次且核实无冲突时继续。' : '',
      enable ? '深度不足或 IOC 未成交时自动升档或缩批，满成后回落 1 档控制滑点。订单 WS 断线重连，短暂的行情滞后、挂单滞留或部分成交将按原号核清后续跑。双侧 ADL、冲突证据、外部挂单、致命拒单、急停或超恢复预算时停下转人工。不会补仓或重启原任务。' : '',
    ].filter(Boolean).join('\n');
    if (!await (enable ? tradeDialog : dialog).confirm(message, { title: enable ? '确认开启 ADL 自动只减' : '停用 ADL 自动只减',
      confirmLabel: enable ? '确认开启实盘保护' : '确认停用', tone: 'danger' })) return;
    const current = latest.current;
    if ((enable ? tradeInvalid() || current.unavailable : !current.canDisarmAdl) || current.state?.bindingVersion !== state.bindingVersion ||
        current.state.revision !== state.revision || (enable && (!current.state.adl?.canArm || !positionVersion ||
        current.state.account?.positionVersion !== positionVersion))) throw new Error('持仓或任务已变化，请重新确认');
    await write('rebalance-config', { bindingVersion: state.bindingVersion, revision: state.revision,
      config: { adl: enable, pair: pairKey(pair), ...(enable ? { positionVersion, restoreIdle: true } : {}) } });
  });
  const reconcileRebalance = () => perform(async () => {
    if (!state || unavailable || !state.rebalance?.pending) return;
    await write('control', { action: 'reconcile-rebalance', jobId: 'rebalance' });
  });

  const leverage = async (venue: Venue, value: string, symbol?: string): Promise<boolean> => {
    let submitted = false;
    await perform(async () => {
      if (!state || !account || unavailable || tradeInvalid()) return;
      const { request, error, detail } = leverageDraft(state, venue, value, serverNow(), symbol);
      if (!request) throw new Error(error ?? '请核对最新账户和杠杆');
      const displaySym = symbol ?? (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : venue);
      const isLegacyLev = isLegacyVenue(venue) && displaySym === legacyKoruSymbol(venue);
      const question = [
        'CrossEx 账户 ' + request.uid + ' · ' + VENUE[venue] + ' ' + displaySym,
        '实仓 ' + request.expectedPosition + ' ' + (sizeLabel(baseCoinOf(displaySym) ?? '标的单位')) + '，杠杆从 ' + (request.expectedLeverage || '—') + '× 调至 ' + value + '×。',
        detail, '当前可用保证金 ' + num(account.available, 4) + (isLegacyLev ? ' USDT。' : ' USD。'),
        '只修改该合约的交易所杠杆，不改变持仓数量。实际保证金以交易所回读为准。',
      ].filter(Boolean).join('\n');
      if (!await tradeDialog.confirm(question, { title: '修改实盘杠杆', confirmLabel: '确认修改杠杆', tone: 'danger' })) return;
      const current = latest.current;
      const fresh = current.state && leverageDraft(current.state, venue, value, current.serverNow(), symbol);
      if (tradeInvalid() || current.unavailable || current.state?.bindingVersion !== state.bindingVersion ||
          fresh?.request?.uid !== request.uid || fresh.request.revision !== request.revision ||
          fresh.request.positionVersion !== request.positionVersion ||
          fresh.request.expectedPosition !== request.expectedPosition || fresh.request.expectedLeverage !== request.expectedLeverage) {
        throw new Error(fresh?.error ?? '账户、任务、持仓或杠杆已变化，请重新确认');
      }
      submitted = await write('leverage', request) === 'submitted';
    });
    return submitted;
  };

  const maxLeverage = () => perform(async () => {
    if (!state || marketOnly || unavailable || switchingShort || tradeInvalid()) return;
    const { request, error, rows } = pairLeverageDraft(state, activePair, serverNow());
    if (!request) throw new Error(error ?? '请核对两腿杠杆');
    const details = rows.map(({ leg, limit }) => {
      const { approval: a, unit, qty, base } = limit!;
      const change = a.expectedLeverage === a.leverage ? a.leverage + '× 已达标，跳过'
        : a.expectedLeverage + '× → ' + a.leverage + '×';
      return [VENUE[leg.venue] + ' · ' + a.symbol + ' · ' + (leg.side === 'LONG' ? '多' : '空'),
        '实仓 ' + a.expectedPosition + '，' + change,
        '最大总持仓约 ' + qty + ' ' + base + '，名义上限 ' + a.maxNotional + ' ' + unit].join('\n');
    });
    const question = ['CrossEx 账户 ' + request.uid, ...details,
      '按当前标记价估算数量。只调整杠杆，持仓数量不变。逐腿核实后再继续，失败时已生效的调整会保留。'].join('\n\n');
    if (!await tradeDialog.confirm(question, { title: '两腿调至上限杠杆', confirmLabel: '确认调整两腿杠杆', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state && pairLeverageDraft(current.state, activePair, current.serverNow());
    if (tradeInvalid() || current.unavailable || current.activeKey !== activeKey ||
        JSON.stringify(fresh?.request) !== JSON.stringify(request)) {
      throw new Error(fresh?.error || '账户、配对、持仓或上限已变化，请重新确认');
    }
    await write('leverage', request);
  });

  const settleLeverage = () => perform(async () => {
    const pending = state?.pendingLeverage;
    if (unavailable || !pending || !account || !canSettleLeverage(state, serverNow())) return;
    const { venue, target, requestId, symbol: pendingSym } = pending;
    const sym = pendingSym ?? (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : '');
    const observed = sym ? (accountLevFor(account, sym) ?? '') : '';
    const pos = sym ? accountPosFor(account, sym) : '0';
    const unit = sizeLabel(baseCoinOf(sym) ?? '标的单位');
    const prompt = '账户 ' + account.uid + ' 的 ' + (sym || VENUE[venue]) + ' 实仓 ' + pos + ' ' + unit + '，目标 ' + target + '×，当前读数 ' +
      observed + '×。\n仅在已到 CrossEx 核实最终杠杆，确认原请求不再执行后继续。将按现场结果结清原号，不再修改杠杆。\n原号 ' + requestId;
    if (!await dialog.confirm(prompt, { title: '核实未决杠杆', confirmLabel: '确认按现场杠杆结清', tone: 'danger' })) return;
    const current = latest.current;
    const curAcc = current.state?.account;
    if (current.unavailable || current.state?.bindingVersion !== state.bindingVersion || current.state.revision !== state.revision ||
        current.state.pendingLeverage?.requestId !== requestId || curAcc?.uid !== account.uid ||
        curAcc.positionVersion !== account.positionVersion || (sym && accountPosFor(curAcc, sym) !== pos) ||
        (sym && accountLevFor(curAcc, sym) !== observed) || !canSettleLeverage(current.state, current.serverNow())) {
      throw new Error('账户、任务、持仓或实际杠杆已变化，请重新核对');
    }
    await write('settle-leverage', { pendingRequestId: requestId, uid: account.uid, observed,
      revision: state.revision, positionVersion: account.positionVersion });
  });


  return {
    getRebalancePreview, executeRebalance, saveRebalanceConfig, toggleAdl, reconcileRebalance,
    leverage, maxLeverage, settleLeverage,
  };
}
