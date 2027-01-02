import type { Control, PortfolioRow, State } from '../../../src/crossex/types.ts';
import { isMakerMode, isMarketOrder, MAKER_MODES } from '../../../src/crossex/types.ts';
import { baseCoinOf, canAutoResume, formatLegShort, formatPairLabel, isLegacyExecution, resolveMakerLeg, resolvePair,
  resolveRoleSpecs, usesAnyMarketHedge } from '../../../src/crossex/pair.ts';
import { api } from '../api.ts';
import { scopedStopQuestion } from '../domain-trade-requests.ts';
import { canVerifyBatchStop, reviewBatchHint } from './crossex-display.ts';
import { canArchiveMissing, canHandoffConflict, conflictResolveBarrier, type ConflictSlot, resolveConflictTarget,
  editScope, pausedChanges, type PausedDraft, resumeHedgeScope, resumeScope, sizeLabel, summary, VENUE,
} from './crossex-form.ts';
import { handoffReady, handoffVersion, heldRows, matchesPortfolio, sameHandoff } from './portfolio-form.ts';
import type { CrossExCommands } from './use-crossex-session.ts';

export function taskCommands(commands: CrossExCommands) {
  const {
    perform, state, serverNow, unavailable, job, dialog, latest, write, sameRunningRow, switchingPair, tradeInvalid,
    activeKey, executionGrants, tradeDialog, sessionScope, account,
  } = commands;

  const savePlan = (draft: PausedDraft) => perform(async () => {
    const scope = state && editScope(state, serverNow());
    if (unavailable || !job || !state || !scope) throw new Error('请先核对暂停任务和最新账户');
    const { fields, remaining } = pausedChanges(job, draft);
    const text = [
      '账户 ' + scope.uid + ' · 任务 ' + job.id,
      '已完成 ' + job.done + '，剩余 ' + scope.remaining + ' → ' + remaining,
      '原计划\n' + summary(job.plan, job.exitTriggered, { portfolio: state.portfolio, recovery: 'none', job }),
      '修改后\n' + summary({ ...job.plan, ...fields }, job.exitTriggered, { portfolio: state.portfolio, recovery: 'none' }),
      '保存后保持暂停，继续实盘需另行确认。',
    ].join('\n\n');
    if (!await dialog.confirm(text, { title: 'CrossEx · 核对任务参数', confirmLabel: '确认保存', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state && editScope(current.state, current.serverNow());
    if (!dialog.isAlive() || current.unavailable || !fresh || fresh.jobId !== scope.jobId ||
        fresh.bindingVersion !== scope.bindingVersion || fresh.uid !== scope.uid || fresh.revision !== scope.revision ||
        fresh.remaining !== scope.remaining || current.state?.sessionScope !== state.sessionScope) {
      throw new Error('暂停后账户或任务已变化，请重新核对');
    }
    await write('control', { action: 'edit-plan', ...scope, ...fields });
  });

  const control = (action: Exclude<Control, 'edit-plan' | 'resolve-conflict' | 'handoff-conflict'>, pauseRow?: PortfolioRow) => perform(async () => {
    if (pauseRow && (action !== 'pause' || !state?.portfolio?.pairs.includes(pauseRow) || !sameRunningRow(pauseRow, pauseRow))) return;
    const job = pauseRow ? pauseRow.job : switchingPair ? null : state?.job;
    if (!job) return;
    if (action === 'archive-missing') {
      if (unavailable || !state || !job.pending || !canArchiveMissing(state, serverNow())) return;
      const pendingText = job.pending.text;
      const text = '任务 ' + job.id + '\n原号 ' + pendingText +
        '\n仅在已到 CrossEx 确认该委托从未创建、三个 KORU 合约均已空仓且没有挂单后继续。服务会复核并记录人工归档，不会补发委托。';
      if (!await dialog.confirm(text, { title: '归档查无委托', confirmLabel: '确认从未创建并归档', tone: 'danger' })) return;
      const current = latest.current;
      if (current.unavailable || current.state?.job?.id !== job.id || current.state.job.pending?.text !== pendingText ||
          current.state.bindingVersion !== state.bindingVersion || !canArchiveMissing(current.state, current.serverNow())) {
        throw new Error('未决委托或账户现场已变化，请重新核对');
      }
      await write('control', { action, jobId: job.id, pendingText });
      return;
    }
    if (action === 'resume' && tradeInvalid()) return;
    const resume = action === 'resume' && state ? resumeScope(state, serverNow()) : null;
    if (action === 'resume' && !resume) throw new Error('请重新核实账户和剩余数量');
    const resumeHedge = action === 'resume-hedge' && state ? resumeHedgeScope(state, serverNow()) : null;
    if (action === 'resume-hedge' && !resumeHedge) throw new Error('请重新核实账户、残腿股数与杠杆状态');
    const flatKoru = action === 'handoff' && state?.flatKoruHandoff;
    const groupHandoff = flatKoru || (action === 'handoff' && state?.portfolio && heldRows(state).length > 1);
    const reviewClose = job.status === 'review' && job.plan.action === 'close' && job.plan.mode === 'maker' &&
      !isLegacyExecution(job.plan) && (action === 'handoff' || action === 'stop');
    const batchStop = action === 'stop' && job.status === 'review' && state && canVerifyBatchStop(state);
    const pendingClose = batchStop && state.reviewBatch === 'pending-close';
    if (pendingClose && (!job.pending || !state.pendingConflict || !state.pendingId || job.ioc || state.autoRecovering)) {
      throw new Error('待核委托已变化，请刷新后重新核对');
    }
    if (action === 'stop' && job.status === 'review' && (state?.reviewBatch || state?.reviewBlock) && !batchStop) {
      throw new Error(reviewBatchHint(state));
    }
    const reviewStop = reviewClose || batchStop;
    if (groupHandoff && !handoffReady(state!, activeKey)) throw new Error('请先停止全部任务，关闭自动保护并核清原单、杠杆和在途委托');
    const body = groupHandoff
      ? { action, jobId: job.id, version: handoffVersion(state!), bindingVersion: state!.bindingVersion, revision: state!.revision }
      : resume
      ? { action, jobId: job.id, ...resume, ...executionGrants(job.plan) }
      : resumeHedge
        ? { action, jobId: job.id, uid: resumeHedge.uid, residualQty: resumeHedge.residualQty, revision: resumeHedge.revision, mode: resumeHedge.mode }
        : { action, jobId: job.id, ...(reviewStop && { revision: state!.revision }),
            ...(batchStop && { bindingVersion: state!.bindingVersion }),
            ...(pendingClose && { pendingText: job.pending!.text, pendingId: state.pendingId }) };
    const label = {
      pause: '暂停', resume: '继续实盘', 'resume-hedge': '继续等价差补对冲',
      stop: pendingClose ? '核实补记并停止' : reviewStop ? '核实归属并停止' : '停止任务', reconcile: '核对订单与持仓', handoff: '确认外部全平',
    }[action];
    const maker = isMakerMode(job.plan.mode) && MAKER_MODES[job.plan.mode].label;
    const jobPair = resolvePair(job.plan);
    const { makerSpec: jobMakerSpec } = resolveRoleSpecs(jobPair, resolveMakerLeg(job.plan));
    const jobMakerLabel = isLegacyExecution(job.plan) ? 'Gate' : formatLegShort(jobMakerSpec);
    const what = job.autoResume && action === 'pause' && job.status !== 'running' ? '停止自动恢复。未决委托和单腿须人工核对，核清后可继续。'
      : batchStop ? formatPairLabel(jobPair) +
        (pendingClose ? '\n仅补记已成交的只减对冲 ' + VENUE[job.pending!.venue] + ' ' +
          (job.pending!.side === 'BUY' ? '买入 ' : '卖出 ') + job.pending!.qty + ' ' + (baseCoinOf(job.pending!.symbol!) ?? '') +
          '\n原号 ' + job.pending!.text + ' · 订单号 ' + state.pendingId + '\n任何证据不符都保留待核。' : '') +
        (state.reviewBatch === 'precision' ? '\n旧记录可能缺少冲突来源，停止任务不会消除历史争议。' : '') +
        '\n请先核对两腿成交和持仓。系统将按原号复查逐笔成交，间隔至少 3 秒核对两次实仓和挂单。全部一致后永久停止本任务，保留现有仓位和争议记录。不会下单、撤单或平仓。' +
        '\n本组不再续批，ADL 自动只减和自动调仓将关闭。请自行管理剩余仓位。'
      : reviewClose && action === 'stop' ? job.message + '\n请先按原号核对成交和两腿实仓。确认后系统将核实本组持仓归属并停止任务，保留现有仓位。'
      : resume ? '账户 ' + resume.uid + (isLegacyExecution(job.plan) ? ' · 每腿剩余 ' : ' · 主腿剩余 ') + resume.remaining + ' ' + sizeLabel(baseCoinOf(jobPair.legA.symbol) ?? '标的单位') + '。继续执行原计划，有效期重新计为 24 小时，仍有单腿成交风险。\n' + summary(job.plan, job.exitTriggered, { portfolio: state?.portfolio })
      : resumeHedge ? '账户 ' + resumeHedge.uid + ' · 未对冲残腿 ' + resumeHedge.residualQty + ' 股（参考 Gate 成交均价 ' + resumeHedge.gateAvgPrice + ' USDT）。\n恢复后将按每 2 秒自动巡检 ' + VENUE[job.plan.short] + ' 盘口，待价差与深度达标后用 FOK 自动补对冲，有效期重新计为 24 小时。' + (canAutoResume(job.plan) ? '补齐并核清后自动继续剩余批次。' : maker ? maker + ' 任务补齐残腿后会自动暂停，不会自动挂出下一笔 ' + maker + ' 委托。' : '在残腿完全配平前不会开启新批次。')
        : flatKoru ? formatPairLabel(jobPair) + (state?.flatKoruBalance ? '\n原仓身份仍需人工核对。' : '\n旧批次缺少拒单原号记录。') +
          '只减委托 ' + job.lastOrders[0].text +
          ' 已入账。请先到 CrossEx 核对原单和成交，确认全户无仓位、无挂单且全部任务停稳满 10 秒。服务将间隔 3 秒复查两次全户空仓，只终止本组计划，不会下单或重复入账。'
        : groupHandoff ? formatPairLabel(jobPair) + '\n仅在已人工平掉本组份额、全部任务停稳满 10 秒且没有挂单后确认。共享合约请保留其他组的持仓。服务将间隔 3 秒核对两次全户实仓，仅清除本组归属并终止本组计划。不会下单。'
        : action === 'handoff' ? '仅在已人工平掉全部归属合约仓位，且任务最后更新已满 10 秒后确认。服务将间隔 3 秒复查空仓，核实后清除本模块持仓并终止原计划。此操作不会下单。'
          : action === 'reconcile' ? (maker ? '如本任务仍有 ' + jobMakerLabel + ' ' + maker + ' 挂单，将尝试撤销余单。' : '') + '按原编号查询委托并与实际持仓核对。此操作不会补单、平仓或清除本地持仓。'
            : '停止追加新批次。' + (maker ? '将尝试撤销 ' + jobMakerLabel + ' ' + maker + ' 余单，撤单期间仍可能成交并触发' + (usesAnyMarketHedge(job.plan) ? '市价' : ' IOC ') + '对冲。' : '当前批次可能继续发出对冲腿。') +
              '已有仓位不会自动平仓。' + (job.plan.exit ? '条件退出授权结束，须重新预览。' : action === 'pause' ? '核实后可继续。' : '此任务不能恢复。');
    const confirm = (original?: string) => (resume ? tradeDialog : dialog).confirm(scopedStopQuestion(original, (pauseRow ? formatPairLabel(pauseRow.pair) + '\n' : '') + '任务 ' + job.id + '\n' + what), {
      title: 'CrossEx · ' + (flatKoru ? (state?.flatKoruBalance ? '只减全平交接' : '旧批次全平交接') : groupHandoff ? '本组外部平仓交接' : label),
      confirmLabel: flatKoru ? '确认全平并永久停止' : groupHandoff ? '确认仅交接本组' : action === 'handoff' ? '确认已全平并交接' : '确认' + label,
      tone: action === 'resume' || action === 'resume-hedge' || action === 'stop' || action === 'handoff' ? 'danger' : 'default',
    });
    // 自动恢复会在确认期间切换任务状态。暂停和停止对这几种状态的含义相同，由服务端复核。
    const same = (current: State | null) => pauseRow
      ? dialog.isAlive() && current?.sessionScope === sessionScope && current?.bindingVersion === state?.bindingVersion &&
        !!current?.portfolio?.pairs.some(r => sameRunningRow(r, pauseRow))
      : dialog.isAlive() && current?.job?.id === job.id &&
      current.bindingVersion === state?.bindingVersion && current.sessionScope === sessionScope && matchesPortfolio(current, activeKey) &&
      (!reviewStop || current.revision === state?.revision) &&
      (!pendingClose || (current.pendingConflict && current.pendingId === state.pendingId &&
        current.job.pending?.text === job.pending!.text && !current.job.ioc && !current.autoRecovering)) &&
      (!batchStop || (!latest.current.unavailable && current.reviewBatch === state.reviewBatch && canVerifyBatchStop(current))) &&
      (current.job.status === job.status || (Boolean(job.autoResume) && (action === 'pause' || action === 'stop') &&
        ['running', 'paused', 'review'].includes(current.job.status)));
    if (action === 'stop' || action === 'pause') {
      await write('control', body, {
        target: action + '/' + job.id + (reviewStop ? '/review/' + state!.revision : ''), confirmFirst: true,
        checkFirst: !!pauseRow || !!pendingClose, confirm,
        visible: () => same(latest.current.state), current: async () => same(await api<State>(latest.current.path)),
      }, pauseRow);
    } else if (await confirm()) {
      const current = latest.current;
      if (current.unavailable || !current.state || !same(current.state)) throw new Error('任务状态已变化，请重新核对');
      if (action === 'handoff' && (!state || !sameHandoff(state, current.state) ||
        state.flatKoruHandoff !== current.state.flatKoruHandoff || state.flatKoruBalance !== current.state.flatKoruBalance ||
        (groupHandoff && !handoffReady(current.state, activeKey)))) throw new Error('组合或账户已变化，请重新核对');
      if (resume) {
        const fresh = resumeScope(current.state, current.serverNow());
        if (tradeInvalid() || current.state.bindingVersion !== state?.bindingVersion || resume.uid !== fresh?.uid ||
            resume.remaining !== fresh.remaining || resume.revision !== fresh.revision ||
            resume.mode !== fresh.mode || resume.makerLeg !== fresh.makerLeg ||
            resume.hedgeOrderType !== fresh.hedgeOrderType) {
          throw new Error('账户、任务或剩余股数已变化，请重新核对');
        }
      }
      if (resumeHedge) {
        const fresh = resumeHedgeScope(current.state, current.serverNow());
        if (current.state.bindingVersion !== state?.bindingVersion || resumeHedge.uid !== fresh?.uid ||
            resumeHedge.residualQty !== fresh?.residualQty || resumeHedge.revision !== fresh?.revision ||
            resumeHedge.mode !== fresh?.mode) {
          throw new Error('账户、任务或残腿股数已变化，请重新核对');
        }
      }
      await write('control', body);
    }
  }, action === 'pause' || action === 'stop');

  const resolveConflict = (slot: ConflictSlot) => perform(async () => {
    if (unavailable || !state || !job) return;
    const target = resolveConflictTarget(state, serverNow(), slot);
    if (!target) throw new Error(conflictResolveBarrier(state, serverNow(), slot) ?? '请刷新最新账户快照后再核实');
    const label = slot === 'ioc'
      ? VENUE[target.intent.venue] + (isMarketOrder(target.intent) ? ' 市价对冲' : ' IOC 对冲')
      : VENUE[target.intent.venue] + ' 委托';
    const text = [
      'CrossEx 账户 ' + target.uid + ' · 任务 ' + job.id,
      '冲突委托：' + label + ' ' + (target.intent.side === 'BUY' ? '买' : '卖') + ' ' + target.intent.qty + ' 股',
      '原号 ' + target.intent.text + ' · 订单号 ' + (target.orderId ?? '待核实'),
      '当前实仓：Gate ' + target.expectedGate + ' / Binance ' + target.expectedBinance + ' / OKX ' + target.expectedOkx + ' 股（无挂单）。',
      '服务将按原号核查交易所终态，并间隔 3 秒做两次独立实仓复核；仅当终态回报完整且实仓与结清后预期持仓精确一致时才入账并解除冲突。不会撤单、补单或平仓。',
    ].join('\n');
    if (!await dialog.confirm(text, { title: '核实并结清冲突委托', confirmLabel: '确认核实并结清', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state ? resolveConflictTarget(current.state, current.serverNow(), slot) : null;
    if (current.unavailable || current.state?.bindingVersion !== state.bindingVersion ||
        current.state.job?.id !== job.id || !fresh ||
        fresh.uid !== target.uid || fresh.revision !== target.revision ||
        fresh.intent.text !== target.intent.text || fresh.positionVersion !== target.positionVersion ||
        fresh.expectedGate !== target.expectedGate || fresh.expectedBinance !== target.expectedBinance ||
        fresh.expectedOkx !== target.expectedOkx) {
      throw new Error('账户、任务或实仓已变化，请重新核对');
    }
    await write('control', {
      action: 'resolve-conflict', jobId: job.id, slot, pendingText: target.intent.text,
      uid: target.uid, revision: target.revision,
      expectedGate: target.expectedGate, expectedBinance: target.expectedBinance, expectedOkx: target.expectedOkx,
      ...(target.positionVersion !== undefined ? { positionVersion: target.positionVersion } : {}),
    });
  });

  const handoffConflict = (rebalance = false) => perform(async () => {
    if (unavailable || !state || !canHandoffConflict(state, serverNow(), rebalance)) return;
    const pendingText = rebalance ? state.rebalance?.pending?.clientOrderId : job?.pending?.text;
    const iocText = rebalance ? undefined : job?.ioc?.text;
    const jobId = rebalance ? 'rebalance' : job?.id;
    const uid = account ? account.uid : state.conflictUid;
    if (!uid || !jobId || (!pendingText && !iocText)) return;
    const rev = state.revision;
    const texts = [pendingText, iocText].filter(Boolean).join(' / ');
    const unknown = state.unknownIocHandoffAfter != null;
    const text = [
      'CrossEx 账户 ' + uid + (rebalance ? ' · 调仓委托' : ' · 任务 ' + jobId),
      (unknown ? '对冲原号 ' : '冲突原号：') + texts,
      ...(!account ? ['账户分仓读数不可用。请先在 CrossEx 核实本组平仓结果及其他组合应保留的份额。'] : []),
      unknown ? '请确认已在 CrossEx 核对原号，撤清全部挂单，手动平掉本组全部仓位并保留其他组份额。'
        : state.conflictUid || heldRows(state).length > 1
        ? '仅在原委托无法按终态结清、已撤清挂单且本组份额已平至 0 股并满 120 秒观察期后继续。共享合约须保留其他组合份额。'
        : '仅在确认原委托无法按终态结清、已在 CrossEx 撤清全部挂单并将全部归属合约平至 0 股且满 120 秒观察期后继续。',
      unknown ? '服务将按原号查询三次，核查委托与成交历史，并间隔至少 3 秒复核两次实仓。通过后永久停止原计划，撤销本组自动授权，不补发。成交结果仍未知，不记为零成交。'
        : '服务将间隔 3 秒做两次空仓复核，通过后清空本组持仓归属与冲突记录并永久停止原计划。此操作不会下单，也不会伪造委托成交记录。',
    ].join('\n');
    if (!await dialog.confirm(text, { title: unknown ? '对冲结果未知，确认外部全平交接' : '冲突已在外部全平交接',
      confirmLabel: unknown ? '确认全平并永久停止' : '确认已全平并交接', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state;
    if (current.unavailable || !fresh || !sameHandoff(state, fresh) || fresh.job?.id !== job?.id ||
        fresh.conflictHandoffAfter !== state.conflictHandoffAfter || fresh.conflictUid !== state.conflictUid ||
        fresh.unknownIocHandoffAfter !== state.unknownIocHandoffAfter ||
        fresh.account?.uid !== account?.uid ||
        (rebalance ? fresh.rebalance?.pending?.clientOrderId !== pendingText :
          fresh.job?.pending?.text !== pendingText || fresh.job?.ioc?.text !== iocText) ||
        !canHandoffConflict(fresh, current.serverNow(), rebalance)) {
      throw new Error('账户、任务或冲突状态已变化，请重新核对');
    }
    await write('control', {
      action: 'handoff-conflict', jobId, uid, revision: rev,
      ...(unknown && { unknownIoc: true, bindingVersion: state.bindingVersion }),
      ...(state.portfolio && { version: handoffVersion(state) }),
      ...(pendingText !== undefined ? { pendingText } : {}),
      ...(iocText !== undefined ? { iocText } : {}),
    });
  });

  return { savePlan, control, resolveConflict, handoffConflict };
}
