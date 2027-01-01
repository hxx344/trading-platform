import { test } from 'node:test';
import assert from 'node:assert/strict';
import { magmaFeed, magma, aster } from '../../test/crossex-aster-fixture.ts';
import { parsePlan } from '../../src/crossex/guards.ts';
import { DEFAULT_REBALANCE_CONFIG, pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { canDismissReceipt, canVerifyBatchStop, reviewBatchHint, routineMaker, taskMessage, taskPercent, taskQuantity, verifiedLeverageNotice } from '../src/crossex/crossex-display.ts';
import { compareDepth, evaluatePricing } from '../../src/crossex/pricing.ts';
import { taskCommands } from '../src/crossex/task-commands.ts';
import { displayBook, newestChange, rememberWithdrawals } from '../src/crossex/use-crossex-books.ts';
import {
  activePairOfDraft, additionDraft, matchesAddition, adlPhaseLabel, adlRankView, adlStopReasonLabel, koruQuote, allUnsettledConflicted, availableToClose, balanceBarrier, canArchiveMissing, canHandoffConflict, canSettleLeverage,
  checkRebalanceConfirmDrift, checkRemainingMargin, classifyRiskLevel, closeQuickAmounts, closeSwitchPatch, computeRemainingMargin, conflictResolveBarrier, confirmedRefusal, confirmMode, costTone,
  costUnavailableText, credentialsInputError, DEFAULT_DRAFT, entryDraft, estimateAmountDisplay, estimateDraftBatchUsd, estimateOpeningMargin, formatDecimal, formatFee, formatFeeSummary, formatFundingCountdown,
  formatMarginRate, gateRiskPct, historyModeLabel, historyPagePath, inferGateAvgPrice, legFundingInfo, leverageDraft, marginLegLabels, matchedBase, modeLabel,
  ownershipError, pausedChanges, pausedDraft, editScope, parseRebalanceConfigDraft, calibratedLegView, positionMetrics, positionRiskThermometer, previewLimits, rebalanceConfigSignature, rebalanceDraftDirty,
  positionRows, quoteView, rebalanceDraftFromConfig, refusalHint, remainingMargin, residualSummary,
  resolveConflictTarget, resolveConflictTargets, resumeHedgeScope, resumeScope, spreadTone, STATE_PATH, summarizeLegFunding,
  summary, switchToQuantityPatch, toClose, toPlan, truncatedReasonText, tryConvertAmountToShares, unmatchedReasonText,
} from '../src/crossex/crossex-form.ts';

test('CrossEx 只收起完整的杠杆回读成功通知，保留未决、未知、拦截与夹带告警', () => {
  const ok = 'BINANCE 杠杆已核实为 20 倍，其他场所未调整';
  for (const notice of [ok, 'GATE_FUTURE_KORU_USDT 杠杆已核实为 25 倍，其他合约未调整']) {
    assert.ok(verifiedLeverageNotice({ notice, pendingLeverage: null }));
    assert.equal(verifiedLeverageNotice({ notice, pendingLeverage: { requestId: 'new' } }), false);
  }
  for (const notice of [null, '未知 ' + ok, ok + '，存在未决委托', '执行账本暂不可写', '已切换组合，自动调仓需重新确认',
    'BINANCE 调整至 5 倍已受理，结果待核对。未调整其他合约', 'BINANCE 杠杆已核实为 0 倍，其他场所未调整']) {
    assert.equal(verifiedLeverageNotice({ notice }), false);
  }
});

test('双腿杠杆成功必须完整匹配当前两腿与有效倍数，旧成功不能替代当前未决提示', () => {
  const notice = '两腿杠杆已核实，BINANCE_FUTURE_1000PEPE_USDT 25×，OKX_FUTURE_PEPE_USDT 18×';
  const activePair = { legA: { symbol: 'BINANCE_FUTURE_1000PEPE_USDT' }, legB: { symbol: 'OKX_FUTURE_PEPE_USDT' } };
  assert.equal(verifiedLeverageNotice({ notice, activePair }), true);
  assert.equal(verifiedLeverageNotice({ notice, activePair, pendingLeverage: { requestId: 'new' } }), false);
  assert.equal(verifiedLeverageNotice({ notice, activePair: PAIR_PRESETS[0] }), false);
  for (const invalid of [notice + '，请核对残腿', notice + '\n', notice.slice(0, -1), '未决 · ' + notice,
    notice.replace('25×', '0×'), notice.replace('18×', '-1×'), notice.replace('18×', '1000×'),
    notice.replace('18×', '1.5×'), notice.replace('OKX_', 'UNKNOWN_'),
    notice.replace(activePair.legB.symbol, activePair.legA.symbol)]) {
    assert.equal(verifiedLeverageNotice({ notice: invalid }), false);
  }
});

test('CX-RECEIPT-RISK 仅同操作明确成功回执可关闭，一键平衡受理号不符、持仓未能核实与未知结果保留警示', () => {
  const pair = PAIR_PRESETS[0];
  const done = '双腿已一键平衡并核实持仓（只减平仓 10）';
  for (const text of [done, '双腿已一键平衡并核实持仓（补齐缺失腿 0.000001 股）']) {
    assert.ok(canDismissReceipt('balance', text, pair));
    assert.equal(canDismissReceipt('rebalance', text, pair), false);
  }
  for (const text of ['一键平衡受理号与已见委托不符，保留原号', '一键平衡受理回执无法匹配，保留原号',
    '一键平衡成交后持仓暂未能核实', '一键平衡拒绝与已见证据不符，保留原号', '一键平衡委托状态待核对，已保留原号',
    '已执行一键平衡（补齐缺失腿 10），仍有剩余残腿，可继续一键平衡', '两次读取结果不同', '已保存配对',
    done + '，保留原号', done.replace('10', '0'), done.replace('10', '1e2'), done.replace('10', '-1')]) {
    assert.equal(canDismissReceipt('balance', text, pair), false, text);
  }
  for (const [operation, text] of [['portfolio', '已保存配对'], ['leverage', '已核实当前杠杆，无需调整'],
    ['start', '已受理，将在每批发送前重新核对'], ['control', '已核对持仓与委托'], ['rebalance-config', '已关闭自动调仓']]) {
    assert.ok(canDismissReceipt(operation, text, pair));
    assert.equal(canDismissReceipt(operation, text + '，保留原号', pair), false);
  }
  assert.equal(canDismissReceipt('portfolio', '已停止全部计划，仍须按原号核对在途委托', pair), false);
  assert.equal(canDismissReceipt('control', '已暂停，在途批次仍须核对', pair), false);
  assert.equal(canDismissReceipt('rebalance', '调仓部分成交：GATE_FUTURE_KORU_USDT 买入 10 股', pair), false);
});

test('CX-REBALANCE-RECEIPT 只允许关闭同一请求与组合的完整调仓回执，文案不能消警', () => {
  const pair = PAIR_PRESETS[0];
  const message = '已核清调仓委托 9002（成交 2）';
  const verified = { pairKey: pairKey(pair), requestId: 'this-write', orderIds: ['9001', '9002'] };
  const dismiss = (proof, selected = pair) => canDismissReceipt('rebalance', message, selected, proof, 'this-write');
  assert.equal(dismiss(verified), true);
  assert.equal(dismiss(verified, PAIR_PRESETS[1]), false);
  assert.equal(dismiss(verified, { ...pair, ratio: '2' }), false);
  assert.equal(dismiss(undefined), false);
  for (const patch of [{ requestId: 'old' }, { pairKey: '' }, { orderIds: [] }, { orderIds: [''] },
    { orderIds: ['9002', '9002'] }, { orderIds: null }, { orderIds: [1] }]) {
    assert.equal(dismiss({ ...verified, ...patch }), false);
  }
  assert.equal(canDismissReceipt('rebalance', '委托已成交：GATE_FUTURE_KORU_USDT 买入 10 股', pair), false);
  assert.equal(canDismissReceipt('control', message, pair, verified, 'this-write'), false);
});

test('CrossEx 仅正常已回号且时限内账实一致的 Maker 收起长编号', () => {
  const now = 100000;
  const job = {
    plan: { action: 'open', short: 'BINANCE', mode: 'maker' }, status: 'running',
    updatedAt: now, validUntil: now + 86400000,
    message: 'Gate 普通 Maker 批内自动追价挂单，按已成交股数对冲',
    pending: { venue: 'GATE', side: 'BUY', tif: 'POC', text: 'pending' },
  };
  const owned = { GATE: '1.6', BINANCE: '-1.6', OKX: '0' };
  const state = { owned, account: { at: now, positions: owned }, pendingId: '123', pendingFill: '0' };
  assert.ok(routineMaker(job, state, false, now));
  assert.equal(routineMaker(job, state, true, now), false);
  assert.equal(routineMaker(job, state, false, now + 6000), false);
  for (const patch of [{ status: 'stopped' }, { status: 'paused' }, { status: 'review' }, { stopRequested: true },
    { updatedAt: now - 45000 }, { validUntil: now }, { updatedAt: now + 1 }, { validUntil: undefined },
    { ioc: {} }, { pendingHedge: {} }, { makerFilled: '1' }, { message: '回报待核' },
    { pending: { ...job.pending, side: 'SELL' } }, { pending: { ...job.pending, tif: 'IOC' } }]) {
    assert.equal(routineMaker({ ...job, ...patch }, state, false, now), false);
  }
  for (const patch of [{ account: null }, { accountError: '读取失败' }, { pendingId: null }, { pendingPositive: true },
    { pendingConflict: true }, { iocConflict: true }, { pendingFill: '0.01' }, { pendingLeverage: {} },
    { account: { at: now, positions: { ...owned, OKX: '-1' } } },
    { account: { ...state.account, positionsBySymbol: { BINANCE_FUTURE_EWY_USDT: '1' } } },
    { ownedBySymbol: { BINANCE_FUTURE_EWY_USDT: '1' } },
    { account: { at: now, positions: { ...owned, GATE: '1.5' } } }]) {
    assert.equal(routineMaker(job, { ...state, ...patch }, false, now), false);
  }
  const reverse = { ...job, plan: { ...job.plan, makerLeg: 'B', pair: PAIR_PRESETS[0] },
    pending: { ...job.pending, side: 'SELL', venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT' } };
  assert.ok(routineMaker(reverse, state, false, now));
  assert.equal(routineMaker({ ...reverse, genericRepair: { first: {} } }, state, false, now), false);
  assert.equal(routineMaker(reverse, { ...state, autoRecovering: true }, false, now), false);
  assert.equal(taskMessage(job, true), null);
  for (const message of ['等待首批检查', '盘口变化，已核清撤单，等待重挂']) {
    assert.equal(taskMessage({ ...reverse, message }, true), null);
    assert.equal(taskMessage({ ...reverse, message }, false), message);
    const warning = message + '，委托回报冲突';
    assert.equal(taskMessage({ ...reverse, message: warning }, true), warning);
  }
  assert.equal(routineMaker({ ...reverse, updatedAt: now - 5000, plan: { ...reverse.plan, korea: { maxNakedSec: 5 } } }, state, false, now), false);
  assert.equal(routineMaker({ ...reverse, pending: { ...reverse.pending, symbol: 'BINANCE_FUTURE_EWY_USDT' } }, state, false, now), false);
});

test('CrossEx 进度向下截断，24 位小数也不把未完成显示为已完成', () => {
  assert.equal(taskQuantity('40000000'), '40,000,000');
  assert.equal(taskQuantity('99999.999999999999999999999999'), '99,999.999999999999999999999999');
  assert.equal(taskQuantity('0.00000000000000000001'), '0.00000000000000000001');
  assert.deepEqual(taskPercent('1.6', '1000'), { label: '0.16%', value: 0.16 });
  assert.deepEqual(taskPercent('0.001', '1000'), { label: '<0.01%', value: 0.0001 });
  assert.deepEqual(taskPercent('999.9999', '1000'), { label: '99.99%', value: 99.99 });
  assert.deepEqual(taskPercent('0.999999999999999999999999', '1'), { label: '99.99%', value: 99.99 });
  assert.deepEqual(taskPercent('1000', '1000'), { label: '100%', value: 100 });
  assert.deepEqual(taskPercent('0', '0'), { label: '—', value: undefined });
});

const market = {
  gate: { venue: 'GATE', mark: '10', rule: { step: '0.1' } },
  short: { venue: 'BINANCE', mark: '10.01', rule: { step: '0.01' } },
};

test('加仓按开仓计划回填双腿、增量和条件，不带入原进度、实盘杠杆与授权', () => {
  const pair = PAIR_PRESETS[2];
  const korea = { maxDiscountBps: 0, maxPremiumBps: 3.5, maxNakedSec: 8 };
  const plan = { pair, action: 'open', mode: 'maker', makerLeg: 'B', qty: '7.5', slice: '2', intervalSec: 23,
    spreadBps: '0', slippageBps: '17', feeBps: '3.1', dividend: '0.05', korea, short: 'BINANCE',
    capital: '4532', legALeverage: '50', legBLeverage: '25', gateLeverage: '50', shortLeverage: '25' };
  const job = { id: 'a', plan, status: 'stopped', done: '6', startOwned: '4', autoResume: { until: 20000 } };
  const row = { key: pairKey(pair), revision: 5, pair, job, ownedA: '-10', ownedB: '27' };
  const draft = additionDraft(row, '42', 'original');
  assert.equal(draft.unit, 'quantity');
  assert.equal(draft.amount, '');
  assert.equal(draft.timed, true);
  assert.equal(draft.intervalSec, '23');
  assert.deepEqual(draft.conditions, { maxDiscountBps: '0', maxPremiumBps: '3.5', maxNakedSec: '8' });
  const account = { uid: '42', positionVersion: 'original', leverage: { BINANCE: '8' }, leverageBySymbol: { [pair.legB.symbol]: '4' },
    positionsBySymbol: { [pair.legA.symbol]: '-10', [pair.legB.symbol]: '27' } };
  const quotes = { gate: { ...market.gate, ...pair.legA }, short: { ...market.short, ...pair.legB } };
  assert.deepEqual(toPlan(draft, quotes, account, true), { ...plan, capital: DEFAULT_DRAFT.capital,
    gateLeverage: '8', shortLeverage: '4', legALeverage: '8', legBLeverage: '4' });
  for (const key of ['startOwned', 'done', 'autoResume', 'previewId', 'requestId']) assert.ok(!(key in draft));
  const state = { portfolio: { pairs: [row] }, activePair: pair, revision: 5, job };
  assert.ok(matchesAddition(draft, state, account));
  for (const patch of [{ revision: 6 }, { job: { ...job, id: 'b' } }, { autoRecovering: true },
    { rebalance: { pending: {} } }, { pendingConflict: true }, { portfolio: { pairs: [] } }]) {
    assert.equal(matchesAddition(draft, { ...state, ...patch }, account), false);
  }
  assert.equal(matchesAddition(draft, state, { ...account, uid: '99' }), false);
  assert.equal(matchesAddition(draft, state, { ...account, positionVersion: 'different' }), false);
  assert.equal(matchesAddition(draft, state, { ...account, positionVersion: undefined }), false);
  assert.equal(matchesAddition(additionDraft(row, '42'), state, account), false);
  assert.equal(matchesAddition(draft, state, { ...account, positionsBySymbol: { ...account.positionsBySymbol, [pair.legB.symbol]: '28' } }), false);
});

test('金额开仓折算为万亿数量后可原样回填，增量和单批上限遵守实盘数量精度', () => {
  const pair = { id: 'custom', ratioMode: 'qty', ratio: '0.001',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_PEPE_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'SHORT' } };
  const quotes = {
    gate: { ...pair.legA, mark: '0.000001', rule: { step: '1000' } },
    short: { ...pair.legB, mark: '0.001', rule: { step: '1' } },
  };
  const original = parsePlan(toPlan({ ...entryDraft(pair), amount: '1000000', sliceAmount: '1000' }, quotes, null));
  assert.equal(original.qty, '1000000000000');
  assert.equal(original.slice, '1000000000');
  const draft = additionDraft({ key: pairKey(pair), pair, ownedA: original.qty, ownedB: '-1000000000',
    job: { status: 'completed', plan: original } }, '42', 'original');
  assert.deepEqual(parsePlan(toPlan(draft, quotes, null)), original);
  const tiny = '0.000000000000000000000001';
  assert.equal(parsePlan(toPlan({ ...draft, slice: tiny }, quotes, null)).slice, tiny);
  for (const patch of [{ qty: '1000000000001' }, { slice: tiny + '1' }, { qty: 'NaN' }, { qty: '-1' }]) {
    assert.throws(() => toPlan({ ...draft, ...patch }, quotes, null), /请填写有效/);
  }
});

test('部分平仓后加仓只取本组开仓参数，旧账缺参数时留空，残腿、未决和除息仓不放行', () => {
  const pair = PAIR_PRESETS[1];
  const previousOpen = { mode: 'rpi', qty: '120', slice: '30', intervalSec: 24, spreadBps: '-2.8', slippageBps: '11', feeBps: '2', dividend: '0' };
  const plan = { ...previousOpen, action: 'close', short: 'OKX', mode: 'fok', qty: '3', slice: '3', spreadBps: '14' };
  const job = { id: 'closed', status: 'completed', plan };
  const row = { key: pairKey(pair), pair, ownedA: '117', ownedB: '-117', revision: 5, job };
  const restored = additionDraft({ ...row, job: { ...job, previousOpen } }, '42');
  assert.equal(restored.short, 'OKX');
  assert.equal(restored.mode, 'rpi');
  assert.equal(restored.qty, '120');
  assert.equal(restored.spreadBps, '-2.8');
  for (const source of [job, null]) {
    const empty = additionDraft({ ...row, job: source }, '42');
    assert.equal(empty.addition.restored, false);
    assert.equal(empty.qty, '');
    assert.equal(empty.amount, '');
    assert.throws(() => toPlan(empty, { ...market, short: { ...market.short, venue: 'OKX' } }, null), /股数/);
  }
  for (const patch of [{ pending: true }, { pendingLeverage: true }, { residual: true }, { dividendOwned: true },
    { ownedA: '0', ownedB: '0' }, { ownedA: '118' }, { ownedA: '-117' }, { key: pairKey(PAIR_PRESETS[0]) }]) {
    assert.equal(additionDraft({ ...row, ...patch }, '42'), null);
  }
  for (const patch of [{ status: 'paused' }, { status: 'running' }, { status: 'review' }, { pending: {} }, { ioc: {} },
    { pendingHedge: {} }, { hedgeCheck: {} }, { plan: { ...plan, pair: PAIR_PRESETS[0] } }, { plan: { ...plan, dividendMandate: {} } }]) {
    assert.equal(additionDraft({ ...row, job: { ...job, ...patch } }, '42'), null);
  }
});

test('Lighter 从价差或自定义进入默认普通挂单，双 FOK 和 Lighter RPI 不能生成委托', () => {
  const a = { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_TRUMP_USDC', side: 'LONG' };
  const b = { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_TRUMP_USDC', side: 'SHORT' };
  for (const [legA, legB] of [[a,b],[b,a]]) {
    const pair = { id: 'custom', legA, legB, ratio: '1', ratioMode: 'qty' };
    const quotes = { gate: { ...market.gate, ...legA }, short: { ...market.short, ...legB } };
    const draft = { ...entryDraft(pair), unit: 'quantity', qty: '20', slice: '20' };
    const account = { available: '1000', leverageBySymbol: { [a.symbol]: '3', [b.symbol]: '3' }, assetPrices: { USDC: '1' } };
    assert.equal(draft.mode, 'maker');
    assert.equal(toPlan(draft, quotes, account).mode, 'maker');
    assert.throws(() => toPlan({ ...draft, mode: 'fok' }, quotes, account), /不支持双 FOK/);
    assert.throws(() => toPlan({ ...draft, mode: 'rpi', makerLeg: legA === a ? 'A' : 'B' }, quotes, account), /不支持 RPI/);
    assert.equal(leverageDraft({}, 'LIGHTER', '10', 200, 'LIGHTER_FUTURE_TRUMP_USDT').request, null);
  }
});

test('两所只读合约可在任一腿查询，报价规则完整也不转换实盘草稿或杠杆请求', () => {
  for (const symbol of ['DERIBIT_FUTURE_BTC_USDC', 'KRAKEN_FUTURE_BTC_USD']) {
    const venue = symbol.split('_')[0], other = PAIR_PRESETS[0].legA, selected = { symbol, venue, side: 'SHORT' };
    for (const [legA, legB] of [[other, selected], [selected, other]]) {
      const pair = { id: 'custom', legA, legB, ratio: '1', ratioMode: 'qty' };
      const path = new URL(STATE_PATH('BINANCE', false, pair), 'http://localhost');
      assert.deepEqual(JSON.parse(path.searchParams.get('pair')), pair);
      const quotes = { gate: { ...market.gate, ...legA }, short: { ...market.short, ...legB } };
      assert.throws(() => toPlan({ ...DEFAULT_DRAFT, pair, unit: 'quantity', qty: '1' }, quotes, null), /仅供查看行情/);
      assert.equal(tryConvertAmountToShares({ ...DEFAULT_DRAFT, pair }, quotes, null, '100'), null);
      assert.equal(leverageDraft({}, venue, '10', 200, symbol).request, null);
      assert.equal(leverageDraft({}, 'GATE', '10', 200, symbol).request, null);
    }
  }
});

test('四所标记与费率按当前时刻、规格和结算口径降级，连续计费不虚构下次时刻', () => {
  const q = { markAt: 60_000, mark: '0.00000007', funding: '-0.000000001', nextFunding: 63_000 };
  for (const venue of ['DERIBIT', 'LIGHTER', 'ASTER', 'KRAKEN']) {
    const current = { ...q, venue };
    assert.equal(quoteView(current, 60_000).rate, '-0.0000001%');
    assert.equal(quoteView(current, 60_000).period, venue === 'DERIBIT' ? '8 小时' : venue === 'ASTER' ? '' : '1 小时');
    assert.equal(quoteView(current, 60_000).next, venue === 'DERIBIT' ? null : q.nextFunding);
    assert.equal(quoteView(current, 63_000).rate, venue === 'DERIBIT' ? '-0.0000001%' : '—');
    assert.equal(quoteView({ ...current, funding: null }, 60_000).rate, '—');
    assert.equal(quoteView({ ...current, bookSpec: { at: 30_000 } }, 60_000).rate, '—');
    assert.equal(quoteView(current, 72_000).rate, '—');
    assert.equal(quoteView(current, 58_999).rate, '—');
  }
});

test('只读盘口按完整规格核验，撤盘后拒绝回填，Lighter 请求时间不能替换新鲜 WS', () => {
  const spec = { at: 59_999, native: 'BTC', step: '0.0001', tick: '0.1', value: '1' };
  const ws = { at: 60_000, native: 'BTC', bids: [['100', '1']], asks: [['101', '1']] };
  for (const venue of ['DERIBIT', 'LIGHTER', 'ASTER', 'KRAKEN']) {
    const rest = { ...ws, at: 60_100, venue, bookSpec: spec, bookTimeSource: venue === 'LIGHTER' ? 'request' : undefined };
    assert.equal(displayBook(ws, rest, 61_000, 0, spec).book, venue === 'LIGHTER' ? ws : rest);
    assert.equal(displayBook(ws, rest, 61_000, 0, { ...spec, step: '1' }).source, '规格待确认');
    assert.equal(displayBook(ws, rest, 61_000, 0, { ...spec, native: 'ETH' }).book, null);
    assert.equal(displayBook(null, { ...rest, bookSpec: { ...spec, at: 30_000 } }, 61_000).book, null);
    assert.equal(displayBook(ws, rest, 61_000, 60_100, spec).book, null);
    assert.equal(displayBook(null, rest, 61_000, 60_100, spec).book, null);
    assert.equal(displayBook({ ...ws, at: 60_101 }, rest, 61_000, 60_100, spec).source, 'WS');
    assert.equal(displayBook(null, rest, 61_000).source, 'REST 回退');
  }
});

test('两套整盘不相加，各自与同一空腿按本批取价，差一最小单位不报均价或费用', () => {
  const gate = { at: 10000, bids: [['9', '2']], asks: [['10', '1'], ['11', '1']] };
  const hedge = { at: 10000, bids: [['12', '2']], asks: [['13', '2']] };
  const rpi = { at: 10000, bids: [['9.5', '2']], asks: [['10', '1.999999999999999999']] };
  const view = compareDepth(gate, rpi, hedge, '2', '10');
  assert.equal(view.ordinary.buyVwap, '10.500000000000');
  assert.equal(view.ordinary.width, '1052.63157895');
  assert.equal(view.regular.open.spreadBps, '1428.57142857');
  assert.equal(view.regular.close.spreadBps, '-3076.92307692');
  assert.equal(view.inclusive.open, null);
  assert.equal(view.inclusive.close.spreadBps, '-2692.30769231');
  assert.equal(view.fee, '0.089');
  assert.equal(view.pnl, '-5.089');
  const skewed = compareDepth({ ...gate, at: 7999 }, rpi, hedge, '2', '10');
  assert.equal(skewed.regular.close, null);
  assert.equal(skewed.fee, undefined);
  assert.equal(skewed.pnl, null);
  assert.equal(skewed.inclusive.close.shortVwap, '13.000000000000');
  assert.equal(compareDepth(null, null, hedge, '0', '10').short.sellVwap, undefined);
});

test('compareDepth 支持异标的按各自本批股数算对冲腿与对冲腿 Gate RPI 均价', () => {
  const legA = { at: 10000, bids: [['6.5', '1000']], asks: [['6.6', '1000']] };
  const legB = { at: 10000, bids: [['125', '200'], ['120', '1000']], asks: [['126', '200'], ['130', '1000']] };
  const rpiB = { at: 10000, bids: [['125.5', '200'], ['121', '1000']], asks: [['125.8', '200'], ['129', '1000']] };
  // legA=1000 股、legB/rpiB=150 股：不应按 1000 股吃进第二档，且不等股时不计算失真 1:1 价差/净额
  const view = compareDepth(legA, rpiB, legB, '1000', '4', '150', '150');
  assert.equal(view.ordinary.sellVwap, '6.500000000000');
  assert.equal(view.short.buyVwap, '126.000000000000');
  assert.equal(view.reference.buyVwap, '125.800000000000');
  assert.equal(view.regular.open, null);
  assert.equal(view.regular.close, null);
  assert.equal(view.inclusive.open, null);
  assert.equal(view.fee, undefined);
  assert.equal(view.pnl, null);
  // hedgeNext='0' / rpiNext='0' 时不报均价且不抛异常
  const zeroHedge = compareDepth(legA, rpiB, legB, '100', '4', '0', '0');
  assert.equal(zeroHedge.ordinary.buyVwap, '6.600000000000');
  assert.equal(zeroHedge.short.buyVwap, undefined);
  assert.equal(zeroHedge.reference.buyVwap, undefined);
  assert.equal(zeroHedge.regular.open, null);
});

test('推送不续期，普通盘只能回退到独立且新鲜的 REST，含 RPI 无替代', () => {
  const book = { at: 10000, bids: [['9', '2']], asks: [['10', '2']] };
  const rest = { ...book, at: 11000 };
  assert.equal(displayBook(book, rest, 15999).source, 'WS');
  assert.equal(displayBook(book, rest, 16000).book, rest);
  assert.equal(displayBook(book, null, 16000).book, null);
  assert.equal(displayBook(book, rest, 17000).book, null);
  assert.equal(displayBook(book, rest, 8999).book, null);
  const hl = { ...rest, venue: 'HYPERLIQUID', bookSpec: { native: 'para:EWY' } };
  const pushed = { ...book, native: 'para:EWY' };
  assert.equal(displayBook(pushed, hl, 11500).book, hl);
  assert.equal(displayBook(pushed, hl, 11500, 11000).book, null);
  assert.equal(displayBook({ ...pushed, native: 'xyz:EWY' }, hl, 16000).book, null);
  assert.equal(displayBook({ ...pushed, native: 'xyz:EWY' }, hl, 11500).book, null);
  assert.equal(displayBook(null, hl, 11500, 0, { native: 'xyz:EWY', at: 10900 }).book, null);
  assert.equal(displayBook(pushed, { ...hl, bids: [], asks: [], at: 0, withdrawnAt: 11000 }, 11500).book, null);
  assert.equal(displayBook(pushed, hl, 11500, 11000).book, null);
  assert.equal(displayBook({ ...pushed, at: 11100 }, hl, 11500, 11000).source, 'WS');
  const revoked = { at: 11000, bids: [], asks: [] };
  assert.equal(displayBook(revoked, rest, 11100).book, null);
  assert.equal(displayBook(null, rest, 11100, revoked.at).book, null);
  assert.equal(displayBook(book, rest, 11100, revoked.at).book, null);
  assert.equal(displayBook(revoked, { ...rest, at: 11100 }, 11100).book.at, 11100);
});

test('按较高标记价折算，切换单笔后不沿用分时参数，实盘不套用情景杠杆', () => {
  const draft = { ...DEFAULT_DRAFT, amount: '100', timed: false, intervalSec: '', slice: '' };
  const { qty, slice } = toPlan(draft, market, null);
  assert.equal(qty, '9.9');
  assert.equal(slice, qty);
  const plan = toPlan({ ...DEFAULT_DRAFT, slice: '2', intervalSec: '12', qty, unit: 'quantity' },
    market, { leverage: { GATE: '7', BINANCE: '3' }, available: '10000' });
  assert.equal(plan.slice, '2');
  assert.equal(plan.intervalSec, 12);
  assert.equal(plan.gateLeverage, '7');
  assert.equal(plan.shortLeverage, '3');
  assert.match(summary(plan), /每腿 9.9 股 KORU，每批最多 2 股，间隔 12 秒/);
});

test('仅同一原号已核实拒绝才使用白名单提示，不回显拼接输入和错误码错配的内容', () => {
  const text = '当前杠杆已变化，请重新核对';
  const rejected = new Error('原请求 this-id 已被拒绝，未派发。');
  const hint = refusalHint(409, 'precondition_failed', text);
  assert.match(confirmedRefusal('this-id', hint, rejected), /核对最新倍数/);
  for (const leg of ['Binance 对冲腿', 'OKX 挂单腿']) {
    const detail = leg + '总量与金额已核齐，中间成交进度未通过核验。请核对分段累计量、均价和金额，重复提交相同记录无法消除差异';
    const progress = refusalHint(409, 'precondition_failed', detail);
    assert.equal(confirmedRefusal('this-id', progress, rejected), rejected.message + detail + '。');
    assert.equal(confirmedRefusal('other', progress, rejected), null);
    assert.equal(refusalHint(409, 'precondition_failed', detail + ' fixture-secret'), undefined);
  }
  for (const value of [refusalHint(409, 'precondition_failed', text + ' fixture-secret'),
    refusalHint(409, 'precondition_failed', 'constructor'), refusalHint(400, 'precondition_failed', text),
    refusalHint(409, 'request_reused', text)]) {
    assert.equal(value, undefined);
    assert.equal(confirmedRefusal('this-id', value, rejected), null);
  }
  assert.equal(confirmedRefusal('different-id', hint, rejected), null);
  assert.equal(confirmedRefusal('this-id', hint, new Error('仍在核对原请求 this-id')), null);
});

test('CrossEx 争议保仓停止仅显示服务端确认的入口及对应原请求的拒绝原因', () => {
  for (const reviewBatch of ['pepe', 'precision']) {
    assert.equal(canVerifyBatchStop({ reviewBatch }), true);
    assert.match(reviewBatchHint({ reviewBatch }), /核实归属并停止.*不再续批/);
  }
  for (const reviewBatch of ['unsettled', undefined, 'unexpected']) {
    assert.equal(canVerifyBatchStop({ reviewBatch }), false);
  }
  for (const [reviewBlock, reason] of Object.entries({
    identity: /同量换仓/, amount: /合约单位/, progress: /分段成交/, conflict: /已有明确反证/,
    residual: /残腿/, orders: /原号、终态/, scope: /在途委托/,
  })) {
    assert.equal(canVerifyBatchStop({ reviewBatch: 'precision', reviewBlock }), false);
    assert.match(reviewBatchHint({ reviewBatch: 'unsettled', reviewBlock }), reason);
  }
  const position = '本批持仓身份已变化或缺失，已停止自动恢复，请人工核对原单与持仓';
  const reason = refusalHint(409, 'precondition_failed', position);
  const rejection = new Error('原请求 control-id 已被拒绝，未派发。');
  assert.match(confirmedRefusal('control-id', reason, rejection), /同量换仓.*持仓编号.*创建时间/);
  assert.equal(confirmedRefusal('other-id', reason, rejection), null);
  assert.equal(refusalHint(409, 'precondition_failed', position + ' fixture-secret'), undefined);
  for (const leg of ['首腿', '对冲']) {
    const text = leg + '原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓';
    const hint = refusalHint(409, 'precondition_failed', text);
    const rejected = new Error('原请求 control-id 已被拒绝，未派发。');
    assert.ok(hint.startsWith(leg + '原号迟到回报与结算记录冲突'));
    assert.match(confirmedRefusal('control-id', hint, rejected), /逐笔成交和实仓.*核实归属并停止/);
    assert.equal(confirmedRefusal('other-id', hint, rejected), null);
    assert.equal(refusalHint(409, 'precondition_failed', text + ' fixture-secret'), undefined);
  }
  for (const text of [
    '本批已有明确反证，请导出两腿原单与逐笔明细核对后人工交接',
    '两腿成交明细不完整，请核对原号、分页和查询时段后重试',
    '中间成交进度未核清，请核对分段数量、均价和累计金额',
    '缺少本组原号的旧均价证据，请补齐原单回报或人工交接',
    '两腿原单累计金额或成交均价不符，请逐笔核对后人工交接',
    '合约价格步长缺失或已变化，请核对原单成交时的合约规格',
  ]) {
    const hint = refusalHint(409, 'precondition_failed', text);
    const rejected = new Error('原请求 control-id 已被拒绝，未派发。');
    assert.equal(confirmedRefusal('control-id', hint, rejected), rejected.message + text + '。');
    assert.equal(confirmedRefusal('other-id', hint, rejected), null);
    assert.equal(confirmedRefusal('control-id', hint, new Error('仍在核对原请求 control-id')), null);
    assert.equal(refusalHint(409, 'precondition_failed', text + ' fixture-secret'), undefined);
    assert.equal(refusalHint(409, 'request_reused', text), undefined);
    assert.equal(refusalHint(500, 'precondition_failed', text), undefined);
  }
});

test('CrossEx 带仓停止确认期间复验组合、任务、账户绑定、版本与争议类型', async () => {
  const job = { id: 'stop-me', status: 'review', plan: { action: 'close', mode: 'maker', pair: magma } };
  const state = { activePair: magma, job, reviewBatch: 'precision', portfolio: {}, revision: 72,
    sessionScope: 'session', bindingVersion: 'original' };
  const latest = { current: { state } };
  let writes = 0;
  const commands = taskCommands({
    job, state, sessionScope: state.sessionScope, latest, activeKey: pairKey(magma),
    perform: work => work(), dialog: { isAlive: () => true },
    write: async (operation, body, stop) => {
      writes++;
      assert.equal(operation, 'control');
      assert.deepEqual(body, { action: 'stop', jobId: job.id, bindingVersion: 'original', revision: 72 });
      assert.equal(stop.confirmFirst, true);
      assert.equal(stop.visible(), true);
      for (const change of [
        { activePair: PAIR_PRESETS[0] }, { job: { ...job, id: 'other' } }, { job: { ...job, status: 'stopped' } },
        { bindingVersion: 'new' }, { sessionScope: 'other' }, { revision: 73 }, { reviewBatch: 'pepe' },
        { reviewBatch: 'unsettled' }, { reviewBlock: 'conflict' },
      ]) {
        latest.current.state = { ...state, ...change };
        assert.equal(stop.visible(), false);
      }
      latest.current = { state, unavailable: true };
      assert.equal(stop.visible(), false);
    },
  });
  await commands.control('stop');
  assert.equal(writes, 1);
});

test('CrossEx 显示平台熔断的真实拒绝原因和解除指引', () => {
  const messages = [
    '当日亏损熔断已触发，已暂停新开仓，请到总览页核对后手动解除',
    '当日亏损熔断状态无法读取，已暂停新开仓，平仓和减仓不受影响',
  ];
  for (const [index, text] of messages.entries()) {
    const hint = refusalHint(409, 'precondition_failed', text);
    assert.equal(hint, text + '。');
    const rejected = new Error('原请求 loss-' + index + ' 已被拒绝，未派发。');
    assert.equal(confirmedRefusal('loss-' + index, hint, rejected), rejected.message + hint);
  }
});

test('旧委托保持双 FOK，明确选择 RPI 进入预览、启动及继续确认，Binance 显示市价对冲、OKX 保持限价 IOC', () => {
  const draft = { ...DEFAULT_DRAFT, timed: false, qty: '5', unit: 'quantity' };
  const fok = toPlan(draft, market, null);
  assert.equal(fok.mode, undefined);
  assert.deepEqual(confirmMode(fok), {});
  assert.match(summary(fok), /双腿限价 FOK/);
  for (const mode of ['POC', 'Maker', null, ['maker']]) assert.throws(() => toPlan({ ...draft, mode }, market, null), /模式无效/);
  const owned = { GATE: '5', BINANCE: '-5', OKX: '0' };
  const plan = toPlan({ ...draft, mode: 'rpi', ...toClose({ owned }, 'BINANCE') }, market, null);
  assert.equal(plan.mode, 'rpi');
  assert.deepEqual(confirmMode(plan), { mode: 'rpi' });
  assert.match(summary(plan), /只减平仓.*卖出 Gate，买入 Binance\nGate RPI 挂单，Binance 按实际成交增量立即用市价单对冲（无保护限价）/);
  assert.match(summary(plan), /挂单前对冲滑点上限 10 bp（市价单不设限价）/);
  assert.match(previewLimits({ plan, pricing: { next: '5', gateLimit: '10', shortLimit: null, shortEstimate: '9.99' } }),
    /RPI 挂单价 10 USDT，Binance 市价立即对冲（当前吃单末档 9\.99 USDT，无保护限价）/);
  const job = { status: 'paused', plan, done: '0' };
  const account = { uid: '42', positions: owned, at: 10000, openOrders: [] };
  const state = { revision: 8, job, account, owned };
  assert.deepEqual(resumeScope(state, 10000), { uid: '42', remaining: '5', revision: 8, mode: 'rpi' });
  assert.equal(resumeScope({ ...state, job: { ...job, ioc: {} } }, 10000), null);

  // OKX retains LIMIT/IOC copy and mode labels; modeLabel distinguishes legacy Binance LIMIT vs MARKET pairs
  const okxMarket = { ...market, short: { venue: 'OKX', mark: '10.01', rule: { step: '0.01' } } };
  const okxOwned = { GATE: '5', BINANCE: '0', OKX: '-5' };
  const okxPlan = toPlan({ ...draft, short: 'OKX', mode: 'rpi', ...toClose({ owned: okxOwned }, 'OKX') }, okxMarket, null);
  assert.match(summary(okxPlan), /Gate RPI 挂单，OKX 按实际成交增量用限价 IOC 对冲/);
  assert.match(previewLimits({ plan: okxPlan, pricing: { next: '5', gateLimit: '10', shortLimit: '9.99', shortEstimate: '9.99' } }),
    /RPI 挂单价 10，OKX IOC 保护价 9\.99 USDT/);
  assert.equal(modeLabel('maker', 'BINANCE'), '普通 Maker + 市价');
  assert.equal(modeLabel('rpi', 'BINANCE'), 'RPI + 市价');
  assert.equal(modeLabel('maker', 'OKX'), '普通 Maker + IOC');
  assert.equal(modeLabel('rpi', 'OKX'), 'RPI + IOC');
  assert.equal(modeLabel('maker', 'BINANCE', 'MARKET'), '普通 Maker + 市价');
  assert.equal(modeLabel('maker', 'BINANCE', 'LIMIT'), '普通 Maker + IOC');
  assert.equal(modeLabel('fok', 'BINANCE'), '双 FOK');
  assert.equal(historyModeLabel({ mode: 'maker', shortVenue: 'BINANCE', fokRepair: 'full' }), '普通 Maker + FOK 补对冲');
  assert.equal(historyModeLabel({ mode: 'rpi', shortVenue: 'BINANCE', fokRepair: 'full' }), 'RPI + FOK 补对冲');
  assert.equal(historyModeLabel({ mode: 'maker', shortVenue: 'BINANCE', hedgeOrderType: 'MARKET', fokRepair: 'partial' }), '普通 Maker + 市价 · 含 FOK 补对冲');
  assert.equal(historyModeLabel({ mode: 'maker', shortVenue: 'BINANCE', hedgeOrderType: 'LIMIT', fokRepair: 'partial' }), '普通 Maker + IOC · 含 FOK 补对冲');
  assert.equal(historyModeLabel({ mode: 'rpi', shortVenue: 'BINANCE', hedgeOrderType: 'MARKET' }), 'RPI + 市价');
  assert.equal(historyModeLabel({ mode: 'fok', shortVenue: 'BINANCE' }), '双 FOK');
});

test('普通 Maker 分时开仓和平仓预览、启动、继续确认携带原模式，区分 Binance 市价与 OKX 限价 IOC', () => {
  const draft = { ...DEFAULT_DRAFT, mode: 'maker', slice: '3', intervalSec: '15', qty: '5', unit: 'quantity' };
  const owned = { GATE: '5', BINANCE: '-5', OKX: '0' };
  const account = { uid: '42', positions: owned, at: 10000, openOrders: [] };
  for (const action of ['open', 'close']) {
    const plan = toPlan({ ...draft, action }, market, null);
    assert.deepEqual(confirmMode(plan), { mode: 'maker' });
    assert.match(summary(plan), /Gate 普通 Maker 挂单，Binance 按实际成交增量立即用市价单对冲（无保护限价）\n.*每批最多 3 股，间隔 15 秒/);
    assert.match(previewLimits({ plan, pricing: { next: '3', gateLimit: '10', shortLimit: null, shortEstimate: '9.99' } }),
      /普通 Maker 挂单价 10 USDT，Binance 市价立即对冲（当前吃单末档 9\.99 USDT，无保护限价）/);
    const job = { status: 'paused', plan, done: '0', startOwned: '5' };
    assert.match(summary({ ...plan, slice: plan.qty, intervalSec: 33 }), /每批最多 5 股，间隔 33 秒/);
    const same = { ...plan, pair: { ratioMode: 'qty', ratio: '1',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'LONG' } } };
    assert.match(summary(same), /最低价差不适用/);
    assert.equal(pausedChanges({ ...job, plan: same }, { ...pausedDraft(job), intervalSec: '33', spreadBps: '8' }).fields.spreadBps, plan.spreadBps);
    assert.deepEqual(resumeScope({ revision: 8, job, account, owned }, 10000), { uid: '42', remaining: '5', revision: 8, mode: 'maker' });
    const edit = { ...pausedDraft(job), qty: '4', intervalSec: '60', spreadBps: '1.5' };
    assert.deepEqual(pausedChanges({ ...job, done: '1.2' }, edit), { fields: { ...edit, intervalSec: 60 }, remaining: '2.8' });
    assert.throws(() => pausedChanges(job, pausedDraft(job)), /修改/);
    assert.throws(() => pausedChanges({ ...job, done: '4' }, edit), /已完成/);
    for (const patch of [{ intervalSec: '3.5' }, { spreadBps: '' }, { slice: '5' }, { slippageBps: '501' }]) {
      assert.throws(() => pausedChanges(job, { ...edit, ...patch }));
    }
    for (const blocked of [{ pendingHedge: {} }, { hedgeCheck: {} }, { ioc: {} }, { stopRequested: true }]) {
      assert.equal(editScope({ revision: 8, job: { ...job, ...blocked }, account, owned }, 10000), null);
    }
  }
  const okxMarket = { ...market, short: { venue: 'OKX', mark: '10.01', rule: { step: '0.01' } } };
  const okxPlan = toPlan({ ...draft, short: 'OKX', action: 'open' }, okxMarket, null);
  assert.match(summary(okxPlan), /Gate 普通 Maker 挂单，OKX 按实际成交增量用限价 IOC 对冲/);
  assert.match(previewLimits({ plan: okxPlan, pricing: { next: '3', gateLimit: '10', shortLimit: '9.99', shortEstimate: '9.99' } }),
    /普通 Maker 挂单价 10，OKX IOC 保护价 9\.99 USDT/);
});

test('#281 通用 Maker / RPI 双向挂单仅按价差准入，预览与暂停参数一致', () => {
  const pair = {
    id: 'btc', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'SHORT' },
  };
  const pricing = { next: '10', nextB: '10', gateLimit: '100', shortLimit: '101' };
  for (const mode of ['maker', 'rpi']) for (const makerLeg of ['A', 'B']) {
    const plan = { ...DEFAULT_DRAFT, mode, makerLeg, pair, qty: '10', slice: '10', spreadBps: '50' };
    for (const action of ['open', 'close']) {
      const text = summary({ ...plan, action });
      assert.match(text, /挂单准入价差 50 bp/);
      assert.match(text, /最新盘口和滑点上限重算 IOC 限价，实际成交价差可能低于门槛/);
      assert.doesNotMatch(text, /最低价差/);
    }
    assert.match(previewLimits({ plan, pricing }), makerLeg === 'A' ? /IOC 试算限价 101 USDT/ : /IOC 试算限价 100 USDT/);
    const job = { plan, done: '0' };
    assert.throws(() => pausedChanges(job, { ...pausedDraft(job), spreadBps: 'abc' }), /挂单准入价差/);
    assert.match(summary({ ...plan, mode: 'fok' }), /最低价差 50 bp/);
    assert.match(summary({ ...plan, pair: undefined, makerLeg: 'A' }), /最低价差 50 bp/);
    assert.match(summary({ ...plan, pair: { ...pair, ratioMode: 'notional' } }), /最低价差不适用/);
  }
});

test('空输入、越界、组合切换期间的旧盘口均不生成计划', () => {
  for (const patch of [
    { amount: '' }, { amount: '1e5' }, { short: 'OKX' },
    { sliceAmount: '' }, { sliceAmount: '   ' }, { sliceAmount: '0' }, { sliceAmount: '-0' },
    { sliceAmount: '-1' }, { sliceAmount: '1e5' }, { sliceAmount: '10.123456789' }, { sliceAmount: '0.5' },
    { unit: 'quantity', qty: '5', slice: '0' }, { unit: 'quantity', qty: '5', slice: '' },
    { intervalSec: '1.5' }, { intervalSec: '86401' }, { spreadBps: '-10001' }, { slippageBps: '501' },
    { capital: '' }, { gateLeverage: '0' }, { dividend: '-1' }, { feeBps: '' },
  ]) assert.throws(() => toPlan({ ...DEFAULT_DRAFT, ...patch }, market, null), Error);
});

test('平仓使用本模块等股数量，残腿和外部持仓均不可用作本地持仓', () => {
  const owned = { GATE: '5', BINANCE: '-5', OKX: '0' };
  const state = { account: { positions: owned }, owned };
  const plan = toPlan({ ...DEFAULT_DRAFT, ...toClose(state, 'BINANCE') }, market, null);
  assert.equal(plan.qty, '5');
  assert.equal(plan.action, 'close');
  assert.equal(ownershipError(state, plan), null);
  assert.ok(ownershipError(state, { ...plan, qty: '5.1' }));
  assert.ok(ownershipError({ ...state, owned: { ...owned, BINANCE: '0' } }, plan));
  assert.equal(availableToClose(state, 'OKX'), '');
  for (const change of [{ GATE: '4' }, { OKX: '1' }, { GATE: '0', BINANCE: '0' }]) {
    assert.equal(availableToClose({ owned: { ...owned, ...change } }, 'BINANCE'), '');
  }
});

test('按配对归属比例向下取整，检查双腿共同步长、对冲腿最小量和整组快照', () => {
  const now = 1800000000000;
  const pair = PAIR_PRESETS[0];
  const owned = { GATE: '7.5', BINANCE: '-7.5', OKX: '0' };
  const account = { at: now, uid: '42', positions: owned, openOrders: [] };
  const gate = { ...market.gate, ruleAt: now, rule: { step: '0.1', min: '0.1' } };
  const short = { ...market.short, ruleAt: now, rule: { step: '0.25', min: '0.25' } };
  const row = { key: pairKey(pair), revision: 5, pair, job: null, ownedA: '7.5', ownedB: '-7.5' };
  const state = { owned, account, market: { gate, short }, activePair: pair, ownedPair: pair, revision: 5, portfolio: { pairs: [row] } };
  const amounts = (patch = {}) => closeQuickAmounts({ ...state, ...patch }, pair, now);
  assert.deepEqual(amounts(), { 25: '1.5', 50: '3.5', 100: '7.5' });
  assert.deepEqual(amounts({ market: { gate, short: { ...short, rule: { ...short.rule, min: '2' } } } }),
    { 25: '', 50: '3.5', 100: '7.5' });
  for (const patch of [{ account: null }, { account: { ...account, at: now - 6000 } }, { account: { ...account, at: now + 1 } },
    { account: { ...account, openOrders: [{}] } }, { account: { ...account, positions: { ...owned, BINANCE: '-7' } } },
    { accountError: 'offline' }, { pendingConflict: true }, { pendingLeverage: {} }, { rebalance: { pending: {} } },
    { revision: 4 }, { activePair: PAIR_PRESETS[1] }, { ownedPair: PAIR_PRESETS[2] }, { portfolio: { pairs: [] } },
    { market: { gate, short: { ...short, ruleAt: now - 30000 } } }, { market: { gate, short: { ...short, rule: null } } },
    { market: { gate: { ...gate, rule: { step: '0', min: '1' } }, short } },
    { market: { gate, short: { ...short, symbol: 'BINANCE_FUTURE_EWY_USDT' } } }]) assert.equal(amounts(patch), null);
  for (const change of [{ ownedB: '-9' }, { pending: true }, { residual: true }, { dividendOwned: true }, { revision: 6 }]) {
    assert.equal(amounts({ portfolio: { pairs: [{ ...row, ...change }] } }), null);
  }
});

test('比例平仓使用合约原生数量，1000PEPE 与 PEPE 双向换算，名义配对按实际持仓退出', () => {
  const now = 1800000000000;
  const fromPair = (pair, a, b, stepA, stepB, minB = stepB) => {
    const owned = { GATE: '0', BINANCE: pair.ratioMode === 'notional' ? a : '0', OKX: '0' };
    const ownedBySymbol = { [pair.legA.symbol]: a, [pair.legB.symbol]: b };
    const account = { at: now, uid: '42', openOrders: [], positions: owned, positionsBySymbol: ownedBySymbol };
    const gate = { ...pair.legA, ruleAt: now, rule: { step: stepA, min: stepA } };
    const short = { ...pair.legB, ruleAt: now, rule: { step: stepB, min: minB } };
    return closeQuickAmounts({ owned, ownedBySymbol, account, activePair: pair, market: { gate, short } }, pair, now);
  };
  const legA = { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' };
  const legB = { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' };
  const pair = { id: 'custom', ratioMode: 'qty', ratio: '1000', legA, legB };
  assert.deepEqual(fromPair(pair, '19', '-19000', '1', '500'), { 25: '4', 50: '9', 100: '19' });
  assert.deepEqual(fromPair({ ...pair, legA: legB, legB: legA, ratio: '0.001' }, '-19000', '19', '500', '1'),
    { 25: '4000', 50: '9000', 100: '19000' });
  for (const b of ['-18000', '19000', '0', 'NaN', 'bad']) assert.equal(fromPair(pair, '19', b, '1', '500'), null);
  for (const invalid of ['0', '-1', 'NaN', 'Infinity', '']) {
    assert.equal(fromPair(PAIR_PRESETS[2], '-100.3', '0.3', invalid, '0.1'), null);
    assert.equal(fromPair(PAIR_PRESETS[2], '-100.3', '0.3', '0.1', invalid), null);
  }
  assert.equal(fromPair(PAIR_PRESETS[2], undefined, '0.3', '0.1', '0.1'), null);
  assert.deepEqual(fromPair(PAIR_PRESETS[2], '-100.3', '0.3', '0.1', '0.1'), { 25: '', 50: '50.1', 100: '100.3' });
  assert.deepEqual(fromPair(PAIR_PRESETS[2], '-100.3', '0.3', '0.1', '0.1', '0.2'), { 25: '', 50: '', 100: '100.3' });
  const tiny = '0.000000000000000000000001';
  const amounts = fromPair(pair, '0.000000000000000000000004', '-0.000000000000000000004', tiny, tiny);
  assert.equal(amounts[25], tiny);
  const close = { ...entryDraft(pair), action: 'close', unit: 'quantity', qty: amounts[25], timed: false };
  assert.equal(parsePlan(toPlan(close, { gate: legA, short: legB }, null)).qty, tiny);
  assert.throws(() => toPlan({ ...close, qty: tiny + '1' }, { gate: legA, short: legB }, null), /请填写有效/);
});

test('杠杆确认绑定账本版本和该腿有符号股数，检查专属上限和降杠杆增量，不借用其他空腿行情', () => {
  const now = 1800000000000;
  const owned = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
  const tiers = [{ min: '0', max: '10000', leverage: '25' }];
  const short = { venue: 'BINANCE', mark: '10', markAt: now, ruleAt: now, rule: { tiers } };
  const account = { uid: '42', at: now, available: '502.69', openOrders: [], positions: owned,
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, risks: { BINANCE: [{ ...tiers[0], leverage: '20' }] } };
  const state = { revision: 9, owned, leverageBlocked: null, market: { ...market, short }, account };
  const draft = (target, patch = {}) => leverageDraft({ ...state, ...patch }, 'BINANCE', target, now);
  assert.deepEqual(draft('20').request, {
    venue: 'BINANCE', leverage: '20', uid: '42', expectedLeverage: '5', expectedPosition: '-151.8', revision: 9,
  });
  assert.match(draft('21').error, /风险档位/);
  assert.match(draft('1').detail, /1214\.4 USDT/);
  assert.match(draft('1').error, /可用保证金不足/);
  assert.ok(draft('2').request);
  assert.match(draft('20', { market: { ...market, short: { ...short, venue: 'OKX' } } }).error, /切换/);
  assert.equal(leverageDraft(state, 'OKX', '12', now).request.expectedPosition, '0');
  for (const patch of [
    { pendingLeverage: {} }, { leverageBlocked: '请先处理残腿' }, { leverageBlocked: undefined },
    { revision: undefined }, { account: { ...account, at: now - 6000 } }, { accountError: 'offline' },
  ]) assert.equal(draft('20', patch).request, null);
  for (const target of ['0', '5', '1e1', '1.2', '21', '1000']) assert.equal(draft(target).request, null);
});

test('Aster 带仓调杠杆按现价取档，拒绝缺价、错合约、过期标记和无效估值', async () => {
  const { feed, tier } = magmaFeed();
  tier.leverage_max = '10';
  const market = await feed.readPair(magma, true);
  const now = Date.now();
  const short = market.short;
  const [first] = short.rule.tiers;
  short.rule.tiers = [{ ...first, max: '50' }, { ...first, min: '50', leverage: '5' }];
  const account = { uid: '42', at: now, openOrders: [], available: '100', positionsBySymbol: { [aster]: '-100' },
    leverageBySymbol: { [aster]: '5' } };
  const draft = (quote, patch = {}) => leverageDraft({ revision: 9, leverageBlocked: null,
    market: { ...market, short: quote }, account: { ...account, ...patch } }, 'ASTER', '2', now, aster);
  const ok = draft(short);
  assert.equal(ok.request?.expectedPosition, '-100');
  assert.match(ok.detail, /上限 5×.*30 USD/);
  for (const patch of [{ mark: null }, { mark: '0' }, { mark: 'NaN' }, { markAt: now - 12000 }, { markAt: now + 1001 },
    { symbol: magma.legA.symbol }, { rule: null }, { bookSpec: undefined }, { ruleAt: now - 30000 },
    { bookSpec: { ...short.bookSpec, validAfter: short.markAt } }]) {
    const blocked = draft({ ...short, ...patch });
    assert.equal(blocked.request, null);
    assert.equal(blocked.detail, '');
    assert.ok(blocked.error);
  }
  assert.equal(draft(short, { assetPrices: { USDT: '0' } }).request, null);
  assert.equal(draft(short, { positionMaxLeverageBySymbol: { [aster]: null } }).request, null);
  assert.equal(draft(short, { available: '29' }).request, null);
});

test('人工核实未决杠杆允许已核对的持仓，查无委托仍须空仓，24 小时后不能归档', () => {
  const now = 1800000000000;
  const account = { uid: '42', at: now, openOrders: [], positions: { GATE: '0', BINANCE: '0', OKX: '0' }, leverage: { GATE: '21' } };
  const state = { account, absentAfter: now, pendingFill: '0', leverageBlocked: '请先核清在途批次、未决委托和残腿',
    job: { status: 'review', pending: { text: 'test' } } };
  const settle = { account, revision: 7, leverageBlocked: null, pendingLeverage: { requestedAt: now - 120000, venue: 'GATE', target: '25' } };
  const held = { ...account, positions: { GATE: '5', BINANCE: '-5', OKX: '0' } };
  assert.ok(canArchiveMissing(state, now));
  assert.equal(canArchiveMissing({ ...state, account: held }, now), false);
  assert.ok(canSettleLeverage(settle, now));
  assert.ok(canSettleLeverage({ ...settle, account: held }, now));
  assert.equal(canSettleLeverage({ ...settle, ...state }, now), false);
  for (const patch of [{ account: null }, { accountError: '断源' }, { account: { ...account, at: now - 6000 } }]) {
    assert.equal(canSettleLeverage({ ...settle, ...patch }, now), false);
    assert.equal(canArchiveMissing({ ...state, ...patch }, now), false);
  }
  assert.equal(canSettleLeverage({ ...settle, pendingLeverage: { ...settle.pendingLeverage, requestedAt: now - 119999 } }, now), false);
  for (const patch of [
    { absentAfter: null }, { absentAfter: now + 1 }, { absentAfter: now - 86400000 + 120000 },
    { account: { ...account, at: now - 1 } }, { account: { ...account, at: Number.NaN } },
    { account: { ...account, openOrders: [{}] } }, { account: { ...account, positions: { ...account.positions, OKX: '-0.1' } } },
    { job: { status: 'review', pending: null } }, { pendingFill: '0.1' }, { pendingId: '123' },
    { job: { ...state.job, plan: { mode: 'rpi' } } }, { job: { ...state.job, plan: { mode: 'maker' } } },
    { job: { ...state.job, ioc: {} } },
    { pendingPositive: true }, { pendingConflict: true },
  ]) assert.equal(canArchiveMissing({ ...state, ...patch }, now), false);
  // 满等待期且快照新鲜（now - account.at < 6000），但账户快照本身早于 absentAfter 时必须禁止归档（P2-7）
  assert.equal(canArchiveMissing({ ...state, absentAfter: now - 100, account: { ...account, at: now - 101 } }, now), false);
  assert.equal(canArchiveMissing({ ...state, absentAfter: now - 100, account: { ...account, at: now - 100 } }, now), true);
});

test('恢复计划按实际剩余等股数量确认，账号不可用、旧读数、未决或外部仓位禁止继续', () => {
  const now = 1800000000000;
  const owned = { GATE: '3.1', BINANCE: '-3.1', OKX: '0' };
  const account = { uid: '42', positions: owned, at: now, openOrders: [] };
  const job = { status: 'paused', plan: { ...DEFAULT_DRAFT, qty: '10.3' }, done: '3.1' };
  const state = { job, account, owned, revision: 3 };
  assert.deepEqual(resumeScope(state, now), { uid: '42', remaining: '7.2', revision: 3 });
  for (const change of [{ revision: undefined }, { revision: -1 }, { account: null }, { accountError: 'offline' }, { account: { ...account, at: now - 6000 } },
    { job: { ...job, pending: {} } }, { owned: { ...owned, GATE: '1' } }]) {
    assert.equal(resumeScope({ ...state, ...change }, now), null);
  }
});

test('STATE_PATH 按需附带 history=0 参数', () => {
  assert.equal(STATE_PATH('BINANCE'), '/api/crossex/state?short=BINANCE');
  assert.equal(STATE_PATH('OKX', true), '/api/crossex/state?short=OKX');
  assert.equal(STATE_PATH('BINANCE', false), '/api/crossex/state?short=BINANCE&history=0');
  assert.equal(STATE_PATH('OKX', false), '/api/crossex/state?short=OKX&history=0');
});

test('整笔新增持仓保证金按两腿标记价与杠杆分别计入，分批、起仓、部分成交和在途挂单不改变口径', () => {
  const now = 1800000000000;
  const plan = { ...DEFAULT_DRAFT, mode: 'maker', qty: '1000', slice: '200' };
  const state = {
    market: {
      gate: { ...market.gate, markAt: now, ruleAt: now },
      short: { ...market.short, markAt: now, ruleAt: now },
    },
    configured: true, account: { at: now, leverage: { GATE: '25', BINANCE: '20' }, assetPrices: { USDT: '0.99' } },
    owned: { GATE: '700', BINANCE: '-700', OKX: '0' },
    job: { plan, status: 'running', startOwned: '500', done: '200', pending: { qty: '200' } },
  };
  const expected = { legA: '407.5', legB: '508.0075', total: '915.5075', unit: 'USDT' };
  assert.deepEqual(estimateOpeningMargin(plan, state, now), expected);
  assert.equal(remainingMargin(state, now), null);
  const simulation = { ...state, configured: false, job: null, account: null };
  assert.deepEqual(estimateOpeningMargin({ ...plan, slice: '1000' }, simulation, now), expected);
  assert.equal(estimateOpeningMargin({ ...plan, action: 'close' }, state, now), null);
  assert.equal(estimateOpeningMargin({ ...plan, qty: '0.01' }, state, now), null);
  assert.equal(estimateOpeningMargin({ ...plan, gateLeverage: '21' }, state, now), null);
  assert.equal(estimateOpeningMargin(plan, { ...state, account: null }, now), null);
  assert.equal(estimateOpeningMargin(plan, { ...state, pendingLeverage: {} }, now), null);
  assert.equal(estimateOpeningMargin(plan, state, now + 6000), null);
  assert.equal(estimateOpeningMargin(plan, simulation, now + 12000), null);
  for (const patch of [{ mark: null }, { mark: 'NaN' }, { mark: '0' }, { ruleAt: now - 30000 },
    { symbol: 'BINANCE_FUTURE_EWY_USDT' }, { venue: 'OKX' }]) {
    const bad = { ...state.market, short: { ...state.market.short, ...patch } };
    assert.equal(estimateOpeningMargin(plan, { ...state, market: bad }, now), null);
  }
});

test('同所同标的同方向的两腿保证金按合约计价币区分，普通组合沿用短名称', () => {
  const leg = { venue: 'BYBIT', side: 'LONG' };
  const pair = { legA: { ...leg, symbol: 'BYBIT_FUTURE_BTC_USDT' }, legB: { ...leg, symbol: 'BYBIT_FUTURE_BTC_USDC' } };
  assert.deepEqual(marginLegLabels(pair), ['Bybit BTC/USDT 多', 'Bybit BTC/USDC 多']);
  assert.deepEqual(marginLegLabels(PAIR_PRESETS[0]), ['Gate KORU 多', 'BN KORU 空']);
});

test('通用组合按合约杠杆、USD 汇率和整笔名义配比向下取整，不能借用同场所其他合约行情', () => {
  const now = 1800000000000;
  const legA = PAIR_PRESETS[2].legA;
  const legB = { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_EWY_USDC', side: 'LONG' };
  const pair = { ...PAIR_PRESETS[2], legA, legB };
  const plan = { ...DEFAULT_DRAFT, pair, mode: 'maker', makerLeg: 'B', qty: '100', slice: '10',
    legALeverage: '10', legBLeverage: '5' };
  const gate = { ...legA, mark: '10', markAt: now, ruleAt: now, rule: { step: '1' } };
  const short = { ...legB, mark: '110', markAt: now, ruleAt: now, rule: { step: '1' } };
  const account = { at: now, leverageBySymbol: { [legA.symbol]: '10', [legB.symbol]: '5' }, assetPrices: { USDC: '0.99' } };
  const state = { market: { gate, short }, account, configured: true };
  // 主腿 1,000 USD，对冲腿 3,000 / (110 × 0.99) 向下取整至 27 股。
  assert.deepEqual(estimateOpeningMargin(plan, state, now), {
    legA: '100.75', legB: '590.265225', total: '691.015225', unit: 'USD',
  });
  assert.equal(estimateOpeningMargin(plan, { ...state, account: { ...account, assetPrices: {} } }, now), null);
  assert.equal(estimateOpeningMargin(plan, { ...state, market: { gate, short: { ...short, symbol: 'BYBIT_FUTURE_BTC_USDC' } } }, now), null);
  assert.equal(estimateOpeningMargin({ ...plan, qty: '1' }, state, now), null);
});

test('拆分剩余保证金计算与时效校验，结果与 remainingMargin 一致并随时间过期', () => {
  const now = 1800000000000;
  const quote = venue => {
    const gate = venue === 'GATE', bid = gate ? '9.99' : '10.01', ask = gate ? '10' : '10.02';
    return {
      venue, at: now, bid, ask, mark: '10', markAt: now, funding: '0.0001', nextFunding: now + 600000,
      bids: [[bid, '100000']], asks: [[ask, '100000']], ruleAt: now, capacity: null, capacityAt: now,
      error: null, capacityError: null, rule: {
        min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
        defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: gate ? '25' : '20' }],
      },
    };
  };
  const owned = { GATE: '1000', BINANCE: '-1000', OKX: '0' };
  const plan = {
    ...DEFAULT_DRAFT, action: 'open', short: 'BINANCE', qty: '2000', slice: '1000', intervalSec: 60,
    spreadBps: '-30', gateLeverage: '21', shortLeverage: '20',
  };
  const state = {
    market: { gate: quote('GATE'), short: quote('BINANCE') },
    account: {
      uid: '31415', at: now, available: '100000', equity: '100000',
      leverage: { GATE: '21', BINANCE: '20', OKX: '12' }, positions: owned, risks: {}, openOrders: [], openBlocked: null,
    },
    accountError: null,
    owned,
    job: { status: 'paused', plan, done: '1000', pending: null },
  };
  const computed = computeRemainingMargin(state);
  assert.ok(computed);
  assert.equal(computed.qty, '1000');
  const checked = checkRemainingMargin(computed, state, now);
  assert.deepEqual(checked, remainingMargin(state, now));
  assert.equal(checked.qty, '1000');
  assert.ok(Number(checked.margin) > 0);
  assert.deepEqual(checkRemainingMargin(computed, state, now + 5999), checked);
  assert.equal(checkRemainingMargin(computed, state, now + 6000), null);
  assert.equal(checkRemainingMargin(null, state, now), null);
  const waitState = { ...state, job: { ...state.job, plan: { ...plan, spreadBps: '100' } } };
  const computedWait = computeRemainingMargin(waitState);
  assert.ok(computedWait);
  assert.equal(evaluatePricing(computedWait.base, waitState.market, waitState.account, now).waitForSpread, true);
  const checkedWait = checkRemainingMargin(computedWait, waitState, now);
  assert.deepEqual(checkedWait, remainingMargin(waitState, now));
  assert.ok(checkedWait && Number(checkedWait.margin) > 0);
  assert.deepEqual(checkRemainingMargin(computedWait, waitState, now + 5999), checkedWait);
  assert.equal(evaluatePricing(computedWait.base, waitState.market, waitState.account, now + 6000).waitForSpread, false);
  assert.equal(checkRemainingMargin(computedWait, waitState, now + 6000), null);
  for (const mode of ['maker', 'rpi']) {
    const gateQuote = { ...quote('GATE'), rule: { ...quote('GATE').rule, supportRpi: true } };
    const marketState = {
      ...state,
      market: { gate: gateQuote, short: quote('BINANCE') },
      job: { ...state.job, plan: { ...plan, mode } },
    };
    const comp = computeRemainingMargin(marketState);
    assert.ok(comp);
    assert.equal(comp.base.pricing.shortLimit, null);
    assert.ok(comp.base.pricing.shortEstimate);
    const rem = checkRemainingMargin(comp, marketState, now);
    assert.ok(rem && rem.qty === '1000' && Number(rem.margin) > 0);
    assert.equal(checkRemainingMargin(comp, marketState, now + 6000), null);
  }
  for (const patch of [
    { job: null },
    { job: { ...state.job, status: 'stopped' } },
    { job: { ...state.job, pending: { text: 'pending' } } },
    { job: { ...state.job, ioc: { text: 'pending' } } },
    { job: { ...state.job, plan: { ...plan, action: 'close' } } },
    { account: null },
    { accountError: '断源' },
    { market: { ...state.market, short: quote('OKX') } },
    { owned: { ...owned, GATE: '900' } },
  ]) {
    assert.equal(computeRemainingMargin({ ...state, ...patch }), null);
  }
});

test('credentialsInputError 校验空白、非可见 ASCII 及超长密钥', () => {
  assert.equal(credentialsInputError('fixture-key', 'fixture-secret'), null);
  assert.equal(credentialsInputError('  key_1!~  ', '\tsecret-2\n'), null);
  assert.equal(credentialsInputError('a', 'b'.repeat(256)), null);
  for (const [key, secret] of [
    ['', 'secret'], ['key', ''], ['   ', 'secret'], ['key', '\t\n '],
    ['bad key', 'secret'], ['key', 'bad secret'], ['中文', 'secret'], ['key', 'secret\x7f'],
    ['key', 'secret\x00'], ['a'.repeat(257), 'secret'], ['key', 'b'.repeat(257)],
  ]) {
    assert.ok(credentialsInputError(key, secret));
  }
});

test('成交历史手续费、极小额、分币种汇总与差价损失格式化与配色口径', () => {
  assert.equal(formatDecimal('1234.56789', 4, { signed: true }), '+1,234.5679');
  assert.equal(formatDecimal('-0.5', 4, { signed: true }), '-0.5');
  assert.equal(formatDecimal('0', 4, { signed: true }), '0');
  assert.equal(formatDecimal('-0', 4, { signed: true }), '0');
  assert.equal(formatDecimal('0.0000004', 6, { minPrecision: 10 }), '0.0000004');
  assert.equal(formatDecimal('1e-12', 4, { signed: true }), '+0.000000000001');
  assert.equal(formatDecimal('-4e-11', 6), '-0.00000000004');
  assert.equal(formatDecimal('1e-25', 6, { signed: true }), '+1e-25');
  assert.equal(formatDecimal('0.00412345', 2), '0.00412');
  assert.equal(formatDecimal('bad', 4), '—');
  assert.equal(formatDecimal(NaN, 4), '—');
  assert.equal(formatDecimal(Infinity, 4), '—');
  assert.equal(formatFee('0.0322', 'USDT', '0.0005'), '0.0322 USDT (5 bp)');
  assert.equal(formatFee('-0.000325', 'USDT', '-0.0001'), '-0.000325 USDT (-1 bp)');
  assert.equal(formatFee('0.0000004', 'USDT'), '0.0000004 USDT');
  assert.equal(formatFee('1e-12'), '0.000000000001 未知币种');
  assert.equal(formatFee('0.02'), '0.02 未知币种');
  assert.equal(formatFee('0.02', '   '), '0.02 未知币种');
  assert.equal(formatFee('0.02', 'gt', 'bad'), '0.02 GT');
  assert.equal(formatFee('0'), '0');
  assert.equal(formatFee(undefined, 'USDT'), '—');
  assert.equal(formatFeeSummary({
    byCoin: { USDT: '0.05', GT: '0.02' }, complete: true, hasNonUsdt: true, hasUnknownCoin: false, unknownCoinAmount: null,
  }), '0.05 USDT + 0.02 GT');
  assert.equal(formatFeeSummary({
    byCoin: { USDT: '0.05', GT: '-0.02' }, complete: true, hasNonUsdt: true, hasUnknownCoin: false, unknownCoinAmount: null,
  }), '0.05 USDT - 0.02 GT');
  assert.equal(formatFeeSummary({
    byCoin: { USDT: '0.05' }, complete: true, hasNonUsdt: false, hasUnknownCoin: true, unknownCoinAmount: '0.02',
  }), '0.05 USDT + 0.02 未知币种');
  assert.equal(formatFeeSummary({
    byCoin: {}, complete: true, hasNonUsdt: false, hasUnknownCoin: true, unknownCoinAmount: null,
  }), '未知币种');
  assert.equal(formatFeeSummary({
    byCoin: { USDT: '0.05' }, complete: false, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null,
  }), '0.05 USDT（部分缺费）');
  assert.equal(formatFeeSummary({
    byCoin: {}, complete: false, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null,
  }), '—');
  assert.equal(formatFeeSummary({
    byCoin: {}, complete: true, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null,
  }), '0');
  assert.equal(formatFeeSummary({
    byCoin: {}, complete: true, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null,
  }, false), '—');
  assert.equal(costUnavailableText('missing-fee'), '缺少部分手续费');
  assert.equal(costUnavailableText('non-usdt-fee'), '含非 USDT 手续费');
  assert.equal(costUnavailableText('unknown-fee-coin'), '存在未知币种手续费');
  assert.equal(costUnavailableText('non-usdt-quote'), '非 USDT 计价，不折算合计成本');
  assert.equal(costUnavailableText(null), null);
  assert.equal(costTone('0.2'), 'down');
  assert.equal(costTone('-0.2'), 'up');
  assert.equal(costTone('0'), undefined);
  assert.equal(spreadTone('15'), 'up');
  assert.equal(spreadTone('-15'), 'down');
});

test('已有归属配对持仓继续开仓：matchedBase、ownershipError、带起仓的剩余保证金与恢复校验及 409 提示', () => {
  const now = 1800000000000;
  const bnOwned = { GATE: '2000', BINANCE: '-2000', OKX: '0' };
  const okxOwned = { GATE: '100', BINANCE: '0', OKX: '-100' };
  assert.equal(matchedBase({ GATE: '0', BINANCE: '0', OKX: '0' }, 'BINANCE'), '0');
  assert.equal(matchedBase(bnOwned, 'BINANCE'), '2000');
  assert.equal(matchedBase(bnOwned, 'OKX'), null);
  assert.equal(matchedBase({ GATE: '2000', BINANCE: '-1999', OKX: '0' }, 'BINANCE'), null);

  const openBn = toPlan({ ...DEFAULT_DRAFT, unit: 'quantity', qty: '1000', slice: '500' }, market, null);
  assert.equal(ownershipError({ account: { positions: bnOwned }, owned: bnOwned }, openBn), null);
  assert.equal(
    ownershipError({ account: { positions: okxOwned }, owned: okxOwned }, openBn),
    '当前持有 OKX 空腿持仓，请切回 OKX 或先平仓',
  );
  assert.equal(
    ownershipError({ account: { positions: bnOwned }, owned: bnOwned }, { ...openBn, short: 'OKX' }),
    '当前持有 Binance 空腿持仓，请切回 Binance 或先平仓',
  );
  const residual = { GATE: '2000', BINANCE: '-1500', OKX: '0' };
  assert.equal(ownershipError({ account: { positions: residual }, owned: residual }, openBn), '两腿持仓不匹配，请核对空腿场所及残腿');
  assert.equal(
    ownershipError({ account: { positions: { GATE: '2001', BINANCE: '-2000', OKX: '0' } }, owned: bnOwned }, openBn),
    '实仓与本模块持仓不符，请先核对',
  );

  // startOwned > 0 时的剩余保证金与恢复范围校验
  const quote = venue => {
    const gate = venue === 'GATE', bid = gate ? '9.99' : '10.01', ask = gate ? '10' : '10.02';
    return {
      venue, at: now, bid, ask, mark: '10', markAt: now, funding: '0.0001', nextFunding: now + 600000,
      bids: [[bid, '100000']], asks: [[ask, '100000']], ruleAt: now, capacity: null, capacityAt: now,
      error: null, capacityError: null, rule: {
        min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
        defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: gate ? '25' : '20' }],
      },
    };
  };
  const midOwned = { GATE: '2400', BINANCE: '-2400', OKX: '0' };
  const plan = {
    ...DEFAULT_DRAFT, action: 'open', short: 'BINANCE', qty: '1000', slice: '500', intervalSec: 60,
    spreadBps: '-30', gateLeverage: '25', shortLeverage: '20',
  };
  const state = {
    revision: 12,
    market: { gate: quote('GATE'), short: quote('BINANCE') },
    account: {
      uid: '31415', at: now, available: '100000', equity: '100000',
      leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, positions: midOwned, risks: {}, openOrders: [], openBlocked: null,
    },
    accountError: null,
    owned: midOwned,
    job: { status: 'paused', plan, done: '400', startOwned: '2000', pending: null },
  };
  const computed = computeRemainingMargin(state);
  assert.ok(computed);
  assert.equal(computed.qty, '600');
  const checked = checkRemainingMargin(computed, state, now);
  assert.deepEqual(checked, remainingMargin(state, now));
  assert.ok(checked && Number(checked.margin) > 0);
  assert.deepEqual(resumeScope(state, now), { uid: '31415', remaining: '600', revision: 12 });
  assert.equal(resumeScope({ ...state, owned: { GATE: '400', BINANCE: '-400', OKX: '0' }, account: { ...state.account, positions: { GATE: '400', BINANCE: '-400', OKX: '0' } } }, now), null);
  assert.equal(resumeScope({ ...state, job: { ...state.job, startOwned: '-1' } }, now), null);
  assert.equal(checkRemainingMargin(computeRemainingMargin({ ...state, job: { ...state.job, startOwned: '1900' } }), state, now), null);

  for (const text of [
    '两腿持仓不匹配，请核对空腿场所及残腿',
    '实际持仓与本次开仓进度不一致',
    '持仓状态已变化，请重新预览',
    '一键平衡预览失效，请重新预览',
    '当前状态不能继续等价差补对冲',
  ]) {
    assert.ok(refusalHint(409, 'precondition_failed', text));
  }
});

test('残腿摘要、旧版 v0.313.1 现场推断 resumeHedgeScope、一键平衡门禁与统一账户持仓统计', () => {
  const now = 1800000000000;
  const legacyOwned = { GATE: '175.8', BINANCE: '-174.8', OKX: '0' };
  const res = residualSummary(legacyOwned, 'BINANCE');
  assert.equal(res.kind, 'residual');
  assert.equal(res.pairedQty, '174.8');
  assert.equal(res.residualQty, '1');
  assert.equal(res.residualSide, 'long');
  assert.equal(res.excessVenue, 'GATE');
  assert.equal(res.missingVenue, 'BINANCE');

  const legacyJob = {
    id: '33a02615', status: 'review', done: '23', startOwned: '151.8', pending: null,
    plan: { ...DEFAULT_DRAFT, action: 'open', short: 'BINANCE', qty: '1000', slice: '1', gateLeverage: '25', shortLeverage: '20' },
    lastOrders: [
      { id: '2', venue: 'BINANCE', side: 'SELL', reduceOnly: false, qty: '1', filled: '0', average: null, status: 'REJECT' },
      { id: '1', venue: 'GATE', side: 'BUY', reduceOnly: false, qty: '1', filled: '1', average: '6.237', status: 'FILLED' },
    ],
  };
  assert.equal(inferGateAvgPrice(legacyJob), '6.237');

  const account = {
    uid: '31415', at: now, equity: '10000', available: '8000',
    initialMargin: '2000', maintenanceMargin: '500', initialMarginRate: '5', maintenanceMarginRate: '20',
    leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, positions: legacyOwned, openOrders: [], risks: {}, openBlocked: null,
    positionDetails: {
      GATE: { qty: '175.8', entryPrice: '6.237', markPrice: '6.25', notional: '1098.75', unrealizedPnl: '2.2854' },
      BINANCE: { qty: '-174.8', entryPrice: '6.240', markPrice: '6.25', notional: '1092.5', unrealizedPnl: '-1.748' },
    },
  };
  const state = {
    configured: true, revision: 9, owned: legacyOwned, account, accountError: null, job: legacyJob,
    market: { gate: { venue: 'GATE', mark: '6.25' }, short: { venue: 'BINANCE', mark: '6.25' } },
  };
  assert.deepEqual(resumeHedgeScope(state, now), { uid: '31415', residualQty: '1', revision: 9, gateAvgPrice: '6.237', mode: 'fok' });
  assert.equal(resumeHedgeScope({ ...state, job: { ...legacyJob, stopRequested: true } }, now), null);
  // Dual-FOK open job with remaining qty rejects resumeHedgeScope when Gate leverage drifted
  assert.equal(resumeHedgeScope({ ...state, account: { ...account, leverage: { ...account.leverage, GATE: '10' } } }, now), null);
  assert.equal(balanceBarrier(state, now, 'reduce'), null);
  assert.equal(balanceBarrier(state, now, 'hedge'), null);
  assert.match(balanceBarrier({ ...state, account: { ...account, openBlocked: '禁止开仓' } }, now, 'hedge'), /禁止开仓/);
  assert.equal(balanceBarrier({ ...state, account: { ...account, openBlocked: '禁止开仓' } }, now, 'reduce'), null);
  assert.match(balanceBarrier({ ...state, job: { ...legacyJob, status: 'running' } }, now, 'reduce'), /暂停或停止/);
  assert.match(balanceBarrier({ ...state, account: { ...account, at: now - 7000 } }, now, 'reduce'), /已过期/);
  assert.match(balanceBarrier({ ...state, account: { ...account, openOrders: [{ id: '1' }] } }, now, 'reduce'), /挂单/);
  assert.match(balanceBarrier({ ...state, pendingLeverage: { venue: 'GATE' } }, now, 'hedge'), /杠杆变更/);
  assert.equal(balanceBarrier({ ...state, pendingLeverage: { venue: 'GATE' } }, now, 'reduce'), null);

  // formatMarginRate: m > 0 & r <= 0 must render 0% / negative % rather than hiding behind '—'
  assert.equal(formatMarginRate('0', '100'), '0%');
  assert.equal(formatMarginRate('-0.125', '100'), '-12.5%');
  assert.equal(formatMarginRate('0', '0'), '—');

  // residualSummary abnormal states
  assert.equal(residualSummary({ GATE: '-1', BINANCE: '0', OKX: '0' }, 'BINANCE').kind, 'abnormal');
  assert.equal(residualSummary({ GATE: '5', BINANCE: '-2', OKX: '-3' }, 'BINANCE').kind, 'abnormal');

  const pm = positionMetrics(state, 'BINANCE');
  assert.equal(pm.hasMismatch, false);
  assert.equal(pm.pnlPartial, false);
  assert.equal(pm.notionalPartial, false);
  assert.equal(pm.imrText, '500%');
  assert.equal(pm.mmrText, '2,000%');
  assert.equal(pm.totalUnrealizedPnl, '0.5374');
  assert.equal(pm.totalNotional, '2191.25');

  // Missing OKX notional/mark while market.short is BINANCE sets notionalPartial=true & pnlPartial=true
  const partialState = {
    ...state,
    owned: { GATE: '10', BINANCE: '0', OKX: '-10' },
    account: {
      ...account,
      positions: { GATE: '10', BINANCE: '0', OKX: '-10' },
      positionDetails: { GATE: { qty: '10', notional: '62.5', unrealizedPnl: '1' } },
    },
  };
  const pmPartial = positionMetrics(partialState, 'OKX');
  assert.equal(pmPartial.notionalPartial, true);
  assert.equal(pmPartial.pnlPartial, true);
  assert.equal(pmPartial.hasMismatch, false);

  for (const extraHint of [
    '目标腿杠杆已变化，请重新预览一键平衡',
    '可用保证金不足以补齐缺失腿，请改用只减平仓模式',
    '目标价位流动性不足，FOK/IOC 未成交',
    '请重新确认执行模式',
    '单笔超过市价单上限，请调低每批股数',
    '对冲盘口深度不足以覆盖市价对冲',
    '市价对冲终态未确认，未再次对冲',
    'IOC 终态未确认，未再次对冲',
    'Gate 撤单终态未确认，请立即到 CrossEx 核对余单',
    '未查到原委托，禁止重发',
    '市价对冲与原挂单批次或方向不符',
    '执行模式与在途委托不符，请人工核对',
  ]) {
    assert.ok(refusalHint(409, 'precondition_failed', extraHint), extraHint);
  }

  // RPI job with explicit FOK balance pending order CAN archive-missing; without explicit FOK or on MARKET cannot
  const flatAccount = { ...account, positions: { GATE: '0', BINANCE: '0', OKX: '0' } };
  const rpiFokState = {
    account: flatAccount, absentAfter: now, pendingFill: '0',
    job: { status: 'review', plan: { mode: 'rpi' }, pending: { text: 'koru-br-1', tif: 'FOK' } },
  };
  assert.equal(canArchiveMissing(rpiFokState, now), true);
  assert.equal(canArchiveMissing({ ...rpiFokState, job: { ...rpiFokState.job, pending: { text: 'koru-r-1', tif: 'RPI' } } }, now), false);
  assert.equal(canArchiveMissing({ ...rpiFokState, job: { ...rpiFokState.job, pending: { text: 'koru-i-1', orderType: 'MARKET', tif: 'IOC' } } }, now), false);
});

test('冲突解困门禁、双未决顺序与冲突类 409 白名单提示', () => {
  const now = 1800000000000;
  const ioc = { venue: 'BINANCE', orderType: 'MARKET', tif: 'IOC', text: 'koru-i-1', price: '', qty: '10', side: 'SELL', reduceOnly: false };
  const pending = { venue: 'GATE', tif: 'POC', text: 'koru-m-1', price: '6.24', qty: '10', side: 'BUY', reduceOnly: false };
  const account = {
    uid: '61719534', at: now, openOrders: [], positionVersion: 'pv-1',
    positions: { GATE: '185.8', BINANCE: '-185.8', OKX: '0' },
  };
  const iocOnlyState = {
    revision: 262, account, accountError: null,
    pendingId: null, pendingConflict: false, iocId: '2245190878260224', iocConflict: true,
    conflictHandoffAfter: now,
    job: { id: 'j1', status: 'review', pending: null, ioc },
  };
  assert.equal(allUnsettledConflicted(iocOnlyState), true);
  assert.equal(conflictResolveBarrier(iocOnlyState, now, 'ioc'), null);
  assert.deepEqual(resolveConflictTarget(iocOnlyState, now, 'ioc'), {
    slot: 'ioc', intent: ioc, orderId: '2245190878260224', uid: '61719534', revision: 262,
    expectedGate: '185.8', expectedBinance: '-185.8', expectedOkx: '0', positionVersion: 'pv-1',
  });
  assert.equal(resolveConflictTargets(iocOnlyState, now).length, 1);
  // Non-flat positions cannot handoff-conflict
  assert.equal(canHandoffConflict(iocOnlyState, now), false);
  // Flat positions + >= conflictHandoffAfter + 0 open orders -> can handoff-conflict
  const flatState = { ...iocOnlyState, account: { ...account, positions: { GATE: '0', BINANCE: '0', OKX: '0' } } };
  assert.equal(canHandoffConflict(flatState, now), true);
  assert.equal(canHandoffConflict({ ...flatState, conflictHandoffAfter: now + 1 }, now), false);
  assert.equal(canHandoffConflict({ ...flatState, account: { ...flatState.account, at: now - 1 } }, now), false);
  assert.equal(canHandoffConflict({ ...flatState, account: { ...flatState.account, openOrders: [{ id: '1' }] } }, now), false);
  assert.equal(canHandoffConflict({ ...flatState, account: { ...flatState.account, at: now - 6000 } }, now), false);

  // Stale / openOrders / non-conflicted barriers
  assert.match(conflictResolveBarrier({ ...iocOnlyState, account: { ...account, at: now - 6000 } }, now, 'ioc'), /过期/);
  assert.match(conflictResolveBarrier({ ...iocOnlyState, account: { ...account, openOrders: [{ id: '1' }] } }, now, 'ioc'), /挂单/);
  assert.match(conflictResolveBarrier({ ...iocOnlyState, iocConflict: false }, now, 'ioc'), /无冲突标记/);

  // Dual-slot: pending must be resolved before ioc; mixed conflicted + non-conflicted keeps allUnsettledConflicted=false
  const mixedState = { ...flatState, pendingConflict: false, iocConflict: true, job: { id: 'j1', status: 'review', pending, ioc } };
  assert.equal(allUnsettledConflicted(mixedState), false);
  assert.equal(canHandoffConflict(mixedState, now), false);
  assert.match(conflictResolveBarrier(mixedState, now, 'ioc'), /先核清 Gate 挂单/);

  const bothConflicted = { ...mixedState, pendingConflict: true, pendingId: 'g-1' };
  assert.equal(allUnsettledConflicted(bothConflicted), true);
  assert.equal(canHandoffConflict(bothConflicted, now), true);
  assert.equal(conflictResolveBarrier(bothConflicted, now, 'pending'), null);
  assert.match(conflictResolveBarrier(bothConflicted, now, 'ioc'), /先核清 Gate 挂单/);
  assert.deepEqual(resolveConflictTargets(bothConflicted, now).map(t => t.slot), ['pending']);

  for (const msg of [
    '委托身份、数量或回执与本地记录不符，请人工核对',
    'CrossEx 已有委托或成交证据，不能按查无处理，请核对原委托',
    'CrossEx 返回了其他账户或委托的记录，请重新核对',
    '当前状态不能核实冲突委托，请刷新后重试',
    '冲突委托原号不符或已变化，请刷新核对',
    '该委托无冲突标记，请使用普通「核对订单与持仓」',
    '账户或任务状态已变化，请刷新后重新确认',
    '请先核清 Gate 挂单，再结清对冲冲突',
    '未查到该冲突委托，请核对原号或在外部全平后交接',
    '冲突委托尚未终态，请先到 CrossEx 确认成交或撤单',
    '实仓与该终态委托结清后的预期持仓不符，不能按终态结清，请核对或在外部全平后交接',
    '仅可在全部未决委托均处于冲突态时执行冲突交接',
    '尚未过 120 秒冲突观察等待期，请稍后再交接',
    '空仓现场早于 120 秒等待期结束时间，请刷新后重试',
    'IOC 与原挂单批次或方向不符',
    '挂单与计划模式或方向不符',
    '无法取得本机 CrossEx 账户锁，请检查 Linux 环境及同一 UID 的其他服务',
    '接管时账户已变化，停止核对',
    '服务正在停止，禁止追加委托',
    '已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓',
    // P1-12: guards.ts:48/50、archive-missing 6 条、verifyLeverage、service/ledger/client 静态与动态拒单
    '实际杠杆已变化，请重新预览',
    '实际杠杆已变化，请重新核对',
    '超出本模块可平股数',
    '未决原号不符、仍在等待期或已有受理证据，不能归档',
    '已超出委托查无核实窗口',
    '须同一专用账户三份合约全部空仓',
    '查无证据不完整或已变化',
    '归档前第二次空仓读数已过期，请重新核对',
    '归档前出现新证据，须再次核实原号',
    '杠杆原号或账户不符，或尚未过 120 秒核实等待期',
    '请先核对实际杠杆',
    '两次杠杆回读间隔不足',
    '请先在 CrossEx 确认跨所全仓和单向持仓模式',
    'CrossEx 持仓并非全仓',
    '持仓与实时杠杆不一致，请重新核对',
    'CrossEx 发送前检查未通过，请求未发出',
    'CrossEx 拒绝授权，请检查密钥、交易权限与时间',
    '已有其他 CrossEx 账户占用',
    '其他操作正在处理中，本次未派发',
    '请先等待当前批次完成',
    '请先暂停计划',
    '一键平衡状态已变化，拒绝重复发单',
    '请先处理当前任务',
    '杠杆变更结果待核对，暂不能开仓',
    '上次杠杆变更结果待核实，暂不能解绑或再次调整',
    '仍有归属持仓，不能移除连接或变更账户',
    '请先移除原连接',
    '执行账本已由其他实例接手',
    '委托证据尚未落盘，暂停变更',
    'GATE 杠杆未调整，CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金',
    'BINANCE 杠杆未调整，CrossEx 发送前检查未通过，请求未发出',
    'OKX 杠杆未调整，CrossEx 拒绝授权，请检查密钥、交易权限与时间',
    'GATE 盘口缺失或过期；账户现场已过期',
    'BINANCE 全仓合约规则或风险档位不可用、盘口或合约乘数不可用；BINANCE 标记价缺失或过期',
    '补齐股数低于最小委托量 0.5 股（含最低名义额），请改用只减平仓模式',
    '残腿股数低于合约最小委托量 0.1 股',
    'L205 名义配额不足（策略 crossex @ gate-crossex:mainnet:***9534）：上限 $10,000，已占用 $9,500，剩余 $500，本次申请 $1,000',
    'L205 名义配额不足（策略 crossex）：上限 $5,000，已占用 $4,000，剩余 $1,000，本次申请 $2,000',
    'L205 配额库不可用（fail-closed）：SQLITE_BUSY',
    'L205 安全阻断：oil 处于 degraded 状态（fail-closed）',
    'CrossEx KORUUSDT 存在跨策略 L205 冲突',
    '原生跨所套利活动规则占用（同 gate 账户 L205 隔离）',
  ]) {
    assert.ok(refusalHint(409, 'precondition_failed', msg), msg);
  }
  // 动态模板仍严守 L233 零拼接反射：尾随未知输入被拒，fail-closed 仅返固定文案绝不回显后缀
  for (const tampered of [
    'GATE 杠杆未调整，CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金 fixture-secret',
    'GATE 盘口缺失或过期；fixture-secret',
    '补齐股数低于最小委托量 0.5 股（含最低名义额），请改用只减平仓模式 fixture-secret',
    'L205 名义配额不足（策略 crossex）：上限 $5,000，已占用 $4,000，剩余 $1,000，本次申请 $2,000 fixture-secret',
    'L205 安全阻断：evil-module 处于 degraded 状态（fail-closed）',
  ]) {
    assert.equal(refusalHint(409, 'precondition_failed', tampered), undefined, tampered);
  }
  const failClosedHint = refusalHint(409, 'precondition_failed', 'L205 配额库不可用（fail-closed）：secret-token-xyz');
  assert.ok(failClosedHint);
  assert.equal(failClosedHint.includes('secret-token-xyz'), false);
});

test('持仓表按本组非零实仓去重，保留原合约单位，账户快照缺失和仅有归属单独待核', () => {
  const flat = { GATE: '0', BINANCE: '0.000', OKX: '-0' };
  const bn = 'BINANCE_FUTURE_1000PEPE_USDT', ok = 'OKX_FUTURE_PEPE_USDT';
  const gate = 'GATE_FUTURE_KORU_USDT', eth = 'BYBIT_FUTURE_ETH_USDT';
  const account = {
    positions: flat, positionsBySymbol: { [bn]: '30000', [ok]: '-30000000', [eth]: '0.0' },
    peerPositionsBySymbol: { [gate]: '8' },
  };
  const state = { account, owned: flat, ownedBySymbol: { [bn]: '30000', [ok]: '-30000000', [eth]: '0' } };
  assert.deepEqual(positionRows(state).held.map(row => [row.symbol, row.posQty, row.ownedQty]), [
    [bn, '30000', '30000'], [ok, '-30000000', '-30000000'],
  ]);
  assert.deepEqual(positionRows({ ...state, account: null }), {
    held: [], unconfirmed: [{ symbol: bn, ownedQty: '30000' }, { symbol: ok, ownedQty: '-30000000' }],
  });
  const mixed = positionRows({
    ...state, owned: { ...flat, GATE: '4', OKX: '-4' },
    account: { positions: { ...flat, GATE: '4' }, positionsBySymbol: { [gate]: '4', [eth]: '-0.00000001', [bn]: '0' } },
  });
  assert.deepEqual(mixed.held.map(row => [row.symbol, row.posQty, row.ownedQty, row.legacyVenue]), [
    [gate, '4', '4', 'GATE'], [eth, '-0.00000001', '0', undefined],
  ]);
  assert.deepEqual(mixed.unconfirmed, [
    { symbol: 'OKX_FUTURE_KORU_USDT', ownedQty: '-4' }, { symbol: bn, ownedQty: '30000' }, { symbol: ok, ownedQty: '-30000000' },
  ]);
  assert.deepEqual(positionRows({ account: { positions: flat }, owned: flat }), { held: [], unconfirmed: [] });
  const legacy = positionRows({ account: { positions: { ...flat, OKX: '-4' } }, owned: flat });
  assert.deepEqual(legacy.held.map(row => row.symbol), ['OKX_FUTURE_KORU_USDT']);
});

test('持仓名义摘要随明细撤下过期行情，已有账户标记价或名义金额优先', () => {
  const now = 100_000;
  const owned = { GATE: '2', BINANCE: '-2', OKX: '0' };
  const market = {
    gate: { venue: 'GATE', mark: '10', markAt: now },
    short: { venue: 'BINANCE', mark: '25', markAt: now - 11_999 },
  };
  const state = { now, owned, market, account: { positions: owned } };
  const at = time => positionMetrics(state, 'BINANCE', time);
  assert.equal(at(now).totalNotional, '70');
  assert.equal(quoteView(market.short, now + 1).expired, true);
  assert.equal(at(now + 1).totalNotional, '20');
  assert.equal(at(now + 1).notionalPartial, true);
  assert.equal(at(now + 12_000).totalNotional, null);
  market.short.bookSpec = { at: now - 30_000, value: '1' };
  assert.equal(at(now).totalNotional, '20');
  delete market.short.bookSpec;
  state.account.positionDetailsBySymbol = { BINANCE_FUTURE_KORU_USDT: { qty: '-2', markPrice: '11' } };
  state.account.positionDetails = { GATE: { qty: '2', markPrice: '12', notional: '23.99' } };
  for (const time of [now, now + 12_000]) {
    assert.equal(at(time).totalNotional, '45.99');
    assert.equal(at(time).notionalPartial, false);
  }
});

test('统一账户风险温度计：截图口径、空仓占位、负权益、保守取大、超过 100%、脏值与 openBlocked', () => {
  // 截图真实数值验证：901.61 / 370.84 / 127.96 (IMR 2.431, MMR 7.046) -> 保守取大 MMR 14.19%, IMR 41.14%
  const shot = positionRiskThermometer({
    equity: '901.61',
    initialMargin: '370.84',
    maintenanceMargin: '127.96',
    initialMarginRate: '2.431',
    maintenanceMarginRate: '7.046',
    openBlocked: null,
  });
  assert.equal(shot.mmr.pct, 14.19);
  assert.equal(shot.mmr.level, 'normal');
  assert.equal(shot.mmr.label, '安全');
  assert.equal(shot.mmr.atLimit, false);
  assert.equal(shot.imr.pct, 41.14);
  assert.equal(shot.imr.level, 'normal');
  assert.equal(shot.imr.label, '充裕');
  assert.equal(shot.overall, 'normal');
  assert.equal(shot.openBlocked, null);

  // 空仓占位值（9999.99 / 0 / 空串）直接返回 0%，不误报高危
  for (const rate of ['9999.99', '0', '', null, undefined, '-1']) {
    assert.equal(gateRiskPct('0', '1000', rate), 0);
  }
  assert.equal(gateRiskPct('0', '0', '0'), 0);

  // 保证金缺失、空串、畸形或负数返回 null，不显示 0% 假安全
  for (const bad of [undefined, null, '', '   ', '-0.01', 'NaN', 'abc', 'Infinity']) {
    assert.equal(gateRiskPct(bad, '1000', '2'), null);
  }
  const missingMmr = positionRiskThermometer({
    equity: '1000', initialMargin: '400', initialMarginRate: '2.5',
    maintenanceMargin: undefined, maintenanceMarginRate: undefined, openBlocked: null,
  });
  assert.equal(missingMmr.mmr.pct, null);
  assert.equal(missingMmr.mmr.level, 'unknown');
  assert.equal(missingMmr.overall, 'unknown');

  // 有保证金但 equity <= 0 / 缺失 / 非法时保守返回 100%
  for (const badEq of [undefined, null, '', '0', '-50', 'bad']) {
    assert.equal(gateRiskPct('10', badEq, '10'), 100);
  }

  // 直接比值与倒数口径保守取大；倒数非法时回退直接比值；倒数 <= 0 返回至少 100%
  assert.equal(gateRiskPct('600', '1000', '1.25'), 80);
  assert.equal(gateRiskPct('800', '1000', '2'), 80);
  assert.equal(gateRiskPct('500', '1000', 'bad'), 50);
  assert.equal(gateRiskPct('500', '1000', ''), 50);
  assert.equal(gateRiskPct('500', '1000', '0'), 100);
  assert.equal(gateRiskPct('500', '1000', '-0.5'), 100);
  // 封顶 999.99% 与 ROUND_HALF_UP
  assert.equal(gateRiskPct('2000', '100', '0.01'), 999.99);
  assert.equal(gateRiskPct('1.005', '100', null), 1.01);

  // 分段阈值边界：MMR 55 / 75 / 100，IMR 70 / 85 / 100
  assert.equal(classifyRiskLevel(54.99, 55, 75), 'normal');
  assert.equal(classifyRiskLevel(55, 55, 75), 'warn');
  assert.equal(classifyRiskLevel(74.99, 55, 75), 'warn');
  assert.equal(classifyRiskLevel(75, 55, 75), 'danger');
  assert.equal(classifyRiskLevel(69.99, 70, 85), 'normal');
  assert.equal(classifyRiskLevel(70, 70, 85), 'warn');
  assert.equal(classifyRiskLevel(84.99, 70, 85), 'warn');
  assert.equal(classifyRiskLevel(85, 70, 85), 'danger');
  assert.equal(classifyRiskLevel(null, 55, 75), 'unknown');

  // openBlocked 在低比率时至少升至 warn，触及 100% 时为 danger
  const blockedLow = positionRiskThermometer({
    equity: '1000', initialMargin: '100', maintenanceMargin: '50',
    initialMarginRate: '10', maintenanceMarginRate: '20', openBlocked: '风控限制',
  });
  assert.equal(blockedLow.overall, 'warn');
  assert.equal(blockedLow.openBlocked, '风控限制');

  const blockedLimit = positionRiskThermometer({
    equity: '1000', initialMargin: '900', maintenanceMargin: '1050',
    initialMarginRate: '1.11', maintenanceMarginRate: '0.95', openBlocked: '维持保证金率不高于 100%，禁止开仓',
  });
  assert.equal(blockedLimit.mmr.atLimit, true);
  assert.equal(blockedLimit.mmr.exceeded, true);
  assert.equal(blockedLimit.mmr.label, '强平线');
  assert.equal(blockedLimit.imr.label, '紧张');
  assert.equal(blockedLimit.overall, 'danger');

  // 保证金缺失（unknown）叠加 openBlocked 时至少升至 warn，不误留 unknown 或 normal
  const blockedUnknown = positionRiskThermometer({
    equity: '1000', initialMargin: undefined, maintenanceMargin: undefined,
    initialMarginRate: undefined, maintenanceMarginRate: undefined, openBlocked: '风控暂停',
  });
  assert.equal(blockedUnknown.mmr.level, 'unknown');
  assert.equal(blockedUnknown.imr.level, 'unknown');
  assert.equal(blockedUnknown.overall, 'warn');
});

test('资费明细与汇总：正收负付符号、倒计时、过期/结算中/缺字段/空仓/未选中空腿/错窗与差异提示', () => {
  const now = 1800000000000;
  const next = now + 3_723_000; // 1h 2m 3s
  assert.equal(formatFundingCountdown(next, now), '01:02:03');
  assert.equal(formatFundingCountdown(now - 500, now), '00:00:00');
  assert.equal(formatFundingCountdown(now + 90_061_000, now), '1天 01:01:01');

  const gateQ = { mark: '6.547', markAt: now, funding: '0.0001', nextFunding: next };
  const bnQ = { mark: '6.548303', markAt: now, funding: '0.0002', nextFunding: next };

  // 正费率：Gate 多付（负/down），Binance 空收（正/up）
  const gateLong = legFundingInfo('GATE', '615.8', '6.547', gateQ, now);
  assert.equal(gateLong.status, 'ok');
  assert.equal(gateLong.rateText, '+0.01%');
  assert.equal(gateLong.countdown, '01:02:03');
  assert.equal(gateLong.tone, 'down');
  assert.equal(formatDecimal(gateLong.estimatedFee, 4, { signed: true }), '-0.4032');

  const bnShort = legFundingInfo('BINANCE', '-615.8', '6.548303', bnQ, now);
  assert.equal(bnShort.status, 'ok');
  assert.equal(bnShort.rateText, '+0.02%');
  assert.equal(bnShort.tone, 'up');
  assert.equal(formatDecimal(bnShort.estimatedFee, 4, { signed: true }), '+0.8065');

  // 负费率反向：多收（正/up），空付（负/down）
  const gateNeg = legFundingInfo('GATE', '100', '10', { ...gateQ, funding: '-0.0003' }, now);
  assert.equal(gateNeg.rateText, '-0.03%');
  assert.equal(gateNeg.estimatedFee, '0.3');
  assert.equal(gateNeg.tone, 'up');
  const bnNeg = legFundingInfo('BINANCE', '-100', '10', { ...bnQ, funding: '-0.0003' }, now);
  assert.equal(bnNeg.estimatedFee, '-0.3');
  assert.equal(bnNeg.tone, 'down');

  // 零费率无红绿
  const zeroRate = legFundingInfo('GATE', '100', '10', { ...gateQ, funding: '0' }, now);
  assert.equal(zeroRate.rateText, '0%');
  assert.equal(zeroRate.estimatedFee, '0');
  assert.equal(zeroRate.tone, undefined);

  // 费率函数对零数量不做预估，持仓表在调用前已过滤空仓。
  const flatOkx = legFundingInfo('OKX', '0', undefined, gateQ, now);
  assert.equal(flatOkx.status, 'ok');
  assert.equal(flatOkx.rateText, '+0.01%');
  assert.equal(flatOkx.estimatedFee, null);
  assert.equal(flatOkx.note, '空仓');

  // 异常状态：未选中、过期、超前、缺失、畸形、结算中、缺标记价、持仓无效
  const unsel = legFundingInfo('OKX', '-10', undefined, null, now);
  assert.equal(unsel.status, 'unselected');
  assert.equal(unsel.note, '切至 OKX 查看');
  assert.equal(legFundingInfo('GATE', '10', '10', { ...gateQ, markAt: now - 12000 }, now).status, 'stale');
  assert.equal(legFundingInfo('GATE', '10', '10', { ...gateQ, markAt: now + 1001 }, now).status, 'stale');
  assert.equal(legFundingInfo('GATE', '10', '10', { ...gateQ, funding: null }, now).status, 'missing');
  assert.equal(legFundingInfo('GATE', '10', '10', { ...gateQ, funding: 'bad' }, now).status, 'missing');
  assert.equal(legFundingInfo('GATE', '10', '10', { ...gateQ, nextFunding: null }, now).status, 'missing');
  assert.equal(legFundingInfo('GATE', '10', '10', { ...gateQ, nextFunding: now }, now).status, 'settling');
  const noMark = legFundingInfo('GATE', '10', undefined, { ...gateQ, mark: null }, now);
  assert.equal(noMark.status, 'ok');
  assert.equal(noMark.estimatedFee, null);
  assert.equal(noMark.note, '缺标记价');
  const badQty = legFundingInfo('GATE', 'bad', '10', gateQ, now);
  assert.equal(badQty.estimatedFee, null);
  assert.equal(badQty.note, '持仓无效');

  // 汇总逻辑：同窗净额、错窗不相加、空仓、未选中空腿、实仓差异提示
  const posMatched = { GATE: '615.8', BINANCE: '-615.8', OKX: '0' };
  const same = summarizeLegFunding([gateLong, bnShort, unsel], posMatched, false, true);
  assert.equal(same.summary.kind, 'same-window');
  assert.equal(same.summary.tone, 'up');
  assert.equal(formatDecimal(same.summary.netFee, 4, { signed: true }), '+0.4033');
  assert.match(same.note, /本配对累计资金费与下期年化见「收益明细」/);
  const single = summarizeLegFunding([gateLong, bnShort, unsel], posMatched, false, false);
  assert.deepEqual(single.summary, same.summary);
  assert.match(single.note, /按当前实仓估算/);
  assert.doesNotMatch(single.note, /收益明细/);

  const diffBn = legFundingInfo('BINANCE', '-615.8', '6.548303', { ...bnQ, nextFunding: next + 120_000 }, now);
  const diff = summarizeLegFunding([gateLong, diffBn, unsel], posMatched, true);
  assert.equal(diff.summary.kind, 'diff-window');
  assert.equal(diff.summary.netFee, null);
  assert.match(diff.note, /结算时间不同/);
  assert.match(diff.note, /实仓与本模块有差异/);

  const flatSum = summarizeLegFunding([flatOkx], { GATE: '0', BINANCE: '0', OKX: '0' }, false);
  assert.equal(flatSum.summary.kind, 'flat');
  assert.equal(flatSum.note, '');

  const unselSum = summarizeLegFunding([gateLong, unsel], { GATE: '10', BINANCE: '0', OKX: '-10' }, false);
  assert.equal(unselSum.summary.kind, 'unselected');
  assert.equal(unselSum.summary.unselectedVenue, 'OKX');
  assert.match(unselSum.note, /OKX 资费未加载/);

  // 60_000 / 60_001 ms 同窗边界
  const bnEdgeSame = legFundingInfo('BINANCE', '-615.8', '6.548303', { ...bnQ, nextFunding: next + 60_000 }, now);
  const edgeSame = summarizeLegFunding([gateLong, bnEdgeSame, unsel], posMatched, false);
  assert.equal(edgeSame.summary.kind, 'same-window');
  assert.equal(formatDecimal(edgeSame.summary.netFee, 4, { signed: true }), '+0.4033');

  const bnEdgeDiff = legFundingInfo('BINANCE', '-615.8', '6.548303', { ...bnQ, nextFunding: next + 60_001 }, now);
  const edgeDiff = summarizeLegFunding([gateLong, bnEdgeDiff, unsel], posMatched, false);
  assert.equal(edgeDiff.summary.kind, 'diff-window');
  assert.equal(edgeDiff.summary.netFee, null);

  // partial 降级：单腿残仓及双腿中任一腿 stale/settling/missing 均不相加
  const singleLeg = summarizeLegFunding([gateLong, flatOkx], { GATE: '615.8', BINANCE: '0', OKX: '0' }, false);
  assert.equal(singleLeg.summary.kind, 'partial');
  assert.equal(singleLeg.summary.netFee, null);
  for (const degradedBn of [
    legFundingInfo('BINANCE', '-615.8', '6.548303', { ...bnQ, markAt: now - 12000 }, now),
    legFundingInfo('BINANCE', '-615.8', '6.548303', { ...bnQ, nextFunding: now }, now),
    legFundingInfo('BINANCE', '-615.8', '6.548303', { ...bnQ, funding: null }, now),
  ]) {
    const partial = summarizeLegFunding([gateLong, degradedBn, unsel], posMatched, false);
    assert.equal(partial.summary.kind, 'partial');
    assert.equal(partial.summary.netFee, null);
  }
});

test('historyPagePath、truncatedReasonText 与 unmatchedReasonText 输出准确且参数规范', () => {
  assert.equal(
    historyPagePath({ view: 'trades', venue: 'ALL', page: 2, pageSize: 50 }),
    '/api/crossex/history?view=trades&venue=ALL&page=2&pageSize=50',
  );
  assert.equal(
    historyPagePath({ view: 'pairs', venue: 'OKX', page: 1, pageSize: 20, refresh: true, bindingVersion: 'v1' }),
    '/api/crossex/history?view=pairs&venue=OKX&page=1&pageSize=20&refresh=1&bindingVersion=v1',
  );
  assert.equal(
    historyPagePath({ view: 'unmatched', venue: 'GATE', page: 3, pageSize: 100, loadMore: true }),
    '/api/crossex/history?view=unmatched&venue=GATE&page=3&pageSize=100&loadMore=1',
  );
  assert.match(truncatedReasonText('page-limit', true), /5 页/);
  assert.match(truncatedReasonText('page-limit', false), /50 页/);
  assert.match(truncatedReasonText('time-budget', true), /时限/);
  assert.match(truncatedReasonText('memory-cap', false), /10,000/);
  assert.match(truncatedReasonText('filter-mismatch', false), /未按合约过滤/);
  assert.match(truncatedReasonText('pagination-mismatch', false), /分页响应头/);
  assert.match(truncatedReasonText('no-progress', false), /无新增/);
  assert.match(truncatedReasonText('error', true), /重试/);
  assert.equal(unmatchedReasonText('truncated-boundary'), '历史截断，缺少关联委托');
  assert.equal(unmatchedReasonText('non-terminal'), '委托未结清或关联挂单');
  assert.equal(unmatchedReasonText('inconsistent'), '记录字段不一致');
  assert.equal(unmatchedReasonText('direction-mismatch'), '方向或只减不匹配');
  assert.equal(unmatchedReasonText('balance'), '独立调平或缺少同批补齐依据');
  assert.equal(unmatchedReasonText('unpaired'), '未能关联完整批次');
  assert.equal(unmatchedReasonText(undefined), '未能关联完整批次');
});

test('通用双腿组合 STATE_PATH、toPlan 1:3 名义配比、refusalHint 新提示与非 legacy 杠杆请求', () => {
  const ewyPreset = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  assert.ok(ewyPreset);
  assert.equal(STATE_PATH('BINANCE', true, ewyPreset), '/api/crossex/state?short=BINANCE&pair=bn-koru-gate-ewy-3x');
  assert.equal(STATE_PATH('BINANCE'), '/api/crossex/state?short=BINANCE');
  assert.equal(STATE_PATH('BINANCE', true, PAIR_PRESETS[0]), '/api/crossex/state?short=BINANCE&pair=gate-bn-koru-1x');
  assert.equal(STATE_PATH('OKX', false, PAIR_PRESETS[0]), '/api/crossex/state?short=OKX&history=0&pair=gate-okx-koru-1x');
  assert.equal(activePairOfDraft({ pair: PAIR_PRESETS[0], short: 'OKX' }).legB.venue, 'OKX');

  const now = 1800000000000;
  const ewyMarket = {
    gate: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', mark: '100', rule: { step: '0.1', tiers: [{ min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' }] } },
    short: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', mark: '50', rule: { step: '0.1', tiers: [{ min: '0', max: '100000', leverage: '25', maintenance: '0.02', deduction: '0' }] } },
  };
  const plan = toPlan({ ...DEFAULT_DRAFT, pair: ewyPreset, unit: 'quantity', qty: '10', slice: '10', timed: false }, ewyMarket, null);
  assert.equal(plan.pair?.id, 'bn-koru-gate-ewy-3x');
  assert.equal(plan.spreadBps, '0');
  assert.match(summary(plan), /BN KORU 空 \+ Gate EWY 多/);
  const exiting = { ...plan, action: 'close', korea: { takeProfitUsd: 12, maxNakedSec: 4 } };
  assert.match(summary(exiting, false), /净浮盈止盈 USD 12/);
  assert.doesNotMatch(summary(exiting, true), /净浮盈止盈 USD 12/);
  assert.match(summary(exiting, true), /退出条件已触发.*不再等待门槛/);
  assert.match(summary(exiting, true), /未对冲时限 秒 4/);

  const state = {
    configured: true,
    revision: 3,
    leverageBlocked: null,
    accountError: null,
    pendingLeverage: null,
    market: ewyMarket,
    owned: { GATE: '0', BINANCE: '-10', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '60' },
    account: {
      uid: '42', at: now, available: '100000', openBlocked: null, positionVersion: 'pv-1',
      leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
      positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-10', GATE_FUTURE_EWY_USDT: '60' },
      leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '25' },
      assetPrices: { USDT: '1' },
      openOrders: [], risks: {},
    },
  };
  assert.equal(ownershipError(state, plan), null);
  const lev = leverageDraft(state, 'GATE', '10', now, 'GATE_FUTURE_EWY_USDT');
  assert.equal(lev.error, null);
  assert.equal(lev.request?.symbol, 'GATE_FUTURE_EWY_USDT');
  assert.equal(lev.request?.leverage, '10');
  assert.match(refusalHint(409, 'precondition_failed', '调仓预览已失效，请重新预览') ?? '', /调仓预览已失效/);
  assert.match(refusalHint(409, 'precondition_failed', 'DERIBIT_FUTURE_EWY_USDC 杠杆未调整，CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金') ?? '', /DERIBIT_FUTURE_EWY_USDC/);
});

test('双向选 Maker：toPlan、confirmMode、modeLabel、summary、previewLimits、resumeScope、resumeHedgeScope 与 refusalHints', () => {
  const ewyPreset = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  const legacyBn = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x');
  const ewyMarket = {
    gate: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', mark: '100', rule: { step: '0.1', supportRpi: false, tiers: [{ min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' }] } },
    short: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', mark: '50', rule: { step: '0.1', supportRpi: true, tiers: [{ min: '0', max: '100000', leverage: '25', maintenance: '0.02', deduction: '0' }] } },
  };
  const planFok = toPlan({ ...DEFAULT_DRAFT, pair: ewyPreset, mode: 'fok', makerLeg: 'B', unit: 'quantity', qty: '10', slice: '10', timed: false }, ewyMarket, null);
  assert.equal('makerLeg' in planFok, false);
  const planRpiB = toPlan({ ...DEFAULT_DRAFT, pair: ewyPreset, mode: 'rpi', makerLeg: 'B', unit: 'quantity', qty: '10', slice: '10', timed: false }, ewyMarket, null);
  assert.equal(planRpiB.makerLeg, 'B');
  assert.deepEqual(confirmMode(planRpiB), { mode: 'rpi', makerLeg: 'B' });
  assert.deepEqual(confirmMode({ mode: 'maker', makerLeg: 'A' }), { mode: 'maker' });

  assert.equal(modeLabel('maker', 'BINANCE', undefined, 'A', legacyBn), '普通 Maker + 市价');
  assert.equal(modeLabel('maker', 'BINANCE', undefined, 'B', legacyBn), '普通 Maker + IOC');
  assert.equal(modeLabel('maker', 'BINANCE', undefined, 'A', PAIR_PRESETS.find(p => p.id === 'bn-koru-bn-ewy-3x')), '普通 Maker + IOC');

  assert.match(summary(planRpiB), /Gate EWY 多 RPI 挂单.*BN KORU 空 按实际成交限价 IOC 对冲/);
  assert.match(summary(planRpiB), /锚定 BN KORU 空/);
  const limitsText = previewLimits({
    plan: planRpiB,
    pricing: { next: '10', nextB: '60', gateLimit: '99.8', shortLimit: '49.99', shortEstimate: '99.9' },
  });
  assert.match(limitsText, /Gate EWY 多 60 股（RPI 挂单价 49\.99 USDT）/);
  assert.match(limitsText, /BN KORU 空 IOC 保护价 99\.8 USDT/);

  const now = 1800000000000;
  const st = {
    configured: true,
    revision: 5,
    accountError: null,
    pendingLeverage: null,
    owned: { GATE: '0', BINANCE: '-5', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-5', GATE_FUTURE_EWY_USDT: '30' },
    account: {
      uid: '42', at: now, available: '100000', openBlocked: null,
      leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
      positions: { GATE: '0', BINANCE: '-5', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '-5', GATE_FUTURE_EWY_USDT: '30' },
      leverageBySymbol: { BINANCE_FUTURE_KORU_USDT: '20', GATE_FUTURE_EWY_USDT: '25' },
      assetPrices: { USDT: '1' },
      openOrders: [], risks: {},
    },
    job: {
      id: 'j1', status: 'paused', done: '5', startOwned: '0', pending: null, ioc: null, stopRequested: false,
      plan: planRpiB, lastOrders: [],
    },
  };
  assert.deepEqual(resumeScope(st, now), { uid: '42', remaining: '5', revision: 5, mode: 'rpi', makerLeg: 'B' });
  assert.equal(resumeHedgeScope(st, now), null);
  assert.equal(computeRemainingMargin(st), null);
  assert.match(refusalHint(409, 'precondition_failed', '请重新确认挂单腿') ?? '', /挂单腿/);

  // 非 legacy 冲突禁用结清按钮，且 canHandoffConflict 检查 positionsBySymbol 全空仓
  const conflictState = {
    ...st,
    conflictHandoffAfter: now - 1000,
    pendingConflict: true,
    owned: { GATE: '0', BINANCE: '0', OKX: '0' },
    account: {
      ...st.account,
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '1' },
    },
    job: {
      ...st.job,
      status: 'review',
      pending: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'BUY', qty: '30', price: '50', reduceOnly: false, tif: 'RPI', text: 'cx-r-11111111-1111-4111-8111-111111111111' },
    },
  };
  assert.match(conflictResolveBarrier(conflictState, now, 'pending') ?? '', /通用对账或外部全平交接/);
  assert.equal(canHandoffConflict(conflictState, now), false);
  assert.equal(canHandoffConflict({
    ...conflictState,
    account: { ...conflictState.account, positionsBySymbol: { BINANCE_FUTURE_KORU_USDT: '0', GATE_FUTURE_EWY_USDT: '0' } },
  }, now), true);
  const unknown = {
    ...conflictState, bindingVersion: 'binding', pendingId: null, pendingPositive: false, pendingFill: '0',
    pendingConflict: false, conflictHandoffAfter: null, unknownIocHandoffAfter: now,
    account: { ...conflictState.account, positionsBySymbol: {} },
    job: { ...conflictState.job, pending: { ...conflictState.job.pending,
      tif: 'IOC', text: 'cx-i-11111111-1111-4111-8111-111111111111-1234567890abcdef' } },
  };
  assert.equal(canHandoffConflict(unknown, now), true);
  assert.equal(canArchiveMissing(unknown, now), false);
  for (const change of [
    { unknownIocHandoffAfter: now + 1 }, { pendingConflict: true }, { pendingPositive: true }, { pendingId: '2' },
    { job: { ...unknown.job, pending: { ...unknown.job.pending, orderType: 'MARKET' } } },
    { job: { ...unknown.job, ioc: unknown.job.pending } }, { account: conflictState.account },
    { bindingVersion: '' }, { conflictHandoffAfter: now }, { rebalance: { pending: {} } }, { autoRecovering: true },
  ]) assert.equal(canHandoffConflict({ ...unknown, ...change }, now), false);
});

test('按金额折算分批、切换补丁与总量/单批提示分离（含失败路径与预览锁定防漂移）', () => {
  const ewyPreset = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  const legacyBn = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x');
  assert.ok(ewyPreset && legacyBn);

  // 1. 传统 KORU 金额分批折算、超总量封顶、单次忽略 sliceAmount，以及 legacy 切 BN Maker（!isLegacyExecution）
  const legacyTimed = toPlan({ ...DEFAULT_DRAFT, amount: '100', sliceAmount: '25', timed: true }, market, null);
  assert.equal(legacyTimed.qty, '9.9');
  assert.equal(legacyTimed.slice, '2.4');
  const legacyCapped = toPlan({ ...DEFAULT_DRAFT, amount: '100', sliceAmount: '500', timed: true }, market, null);
  assert.equal(legacyCapped.qty, '9.9');
  assert.equal(legacyCapped.slice, '9.9');
  const legacySingle = toPlan({ ...DEFAULT_DRAFT, amount: '100', sliceAmount: '', timed: false }, market, null);
  assert.equal(legacySingle.qty, '9.9');
  assert.equal(legacySingle.slice, '9.9');
  const legacyMakerB = toPlan({
    ...DEFAULT_DRAFT, mode: 'maker', makerLeg: 'B', amount: '100', sliceAmount: '25', timed: true,
  }, market, null);
  assert.equal(legacyMakerB.qty, '10');
  assert.equal(legacyMakerB.slice, '2.5');
  assert.throws(
    () => toPlan({ ...DEFAULT_DRAFT, amount: '100', sliceAmount: '0.5', timed: true }, market, null),
    /每批上限金额过小/,
  );

  // 2. 通用双腿（BN KORU 空 + Gate EWY 多 1:3）金额分批、失败路径与非 USDT 缺汇率 fail-closed
  const ewyMarket = {
    gate: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', mark: '6.5', rule: { step: '0.1', tiers: [{ min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' }] } },
    short: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', mark: '130', rule: { step: '0.1', tiers: [{ min: '0', max: '100000', leverage: '25', maintenance: '0.02', deduction: '0' }] } },
  };
  const ewyDraft = {
    ...DEFAULT_DRAFT, pair: ewyPreset, mode: 'maker', makerLeg: 'B', unit: 'amount',
    amount: '2000', sliceAmount: '100', timed: true,
  };
  const ewyPlan = toPlan(ewyDraft, ewyMarket, null);
  assert.equal(ewyPlan.qty, '307.6');
  assert.equal(ewyPlan.slice, '15.3');
  assert.throws(
    () => toPlan({ ...ewyDraft, sliceAmount: '0.5' }, ewyMarket, null),
    /每批上限金额过小/,
  );
  assert.throws(
    () => toPlan({ ...ewyDraft, sliceAmount: '-0' }, ewyMarket, null),
    /每批上限金额必须大于 0/,
  );
  const usdcPair = {
    ...ewyPreset,
    id: 'bn-koru-hl-ewy-usdc',
    legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', side: 'LONG' },
  };
  const usdcMarket = {
    gate: ewyMarket.gate,
    short: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', mark: '130', rule: { step: '0.01' } },
  };
  const usdcDraft = { ...ewyDraft, pair: usdcPair };
  const usdcPlan = toPlan(usdcDraft, usdcMarket, null);
  assert.equal(usdcPlan.qty, '307.6');
  assert.equal(usdcPlan.slice, '15.3');
  // legA 为 USDC 且无汇率时 fail-closed
  const legAUsdcPair = {
    ...ewyPreset,
    id: 'hl-ewy-usdc-bn-koru',
    legA: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SHORT' },
  };
  const legAUsdcMarket = {
    gate: usdcMarket.short,
    short: ewyMarket.gate,
  };
  assert.equal(tryConvertAmountToShares({ ...ewyDraft, pair: legAUsdcPair }, legAUsdcMarket, null, '100'), null);
  assert.throws(() => toPlan({ ...ewyDraft, pair: legAUsdcPair }, legAUsdcMarket, null), /计价币汇率/);

  // 3. 金额 → 股数 / 平仓切换补丁（含未预览不截断、预览沿用锁定、单次不灌总量、失效不清空、盘口切换错配防误算）
  assert.deepEqual(
    switchToQuantityPatch(ewyDraft, ewyMarket, null, null),
    { unit: 'quantity', qty: '307.6', slice: '15.3' },
  );
  // 未预览且 sliceAmount > amount（超总量封顶场景）：切按股数/切平仓保留独立折算的每批上限，不被较小开仓试算总量截断
  const smallOpenDraft = { ...ewyDraft, amount: '100', sliceAmount: '5000', timed: true };
  const smallOpenPlan = toPlan(smallOpenDraft, ewyMarket, null);
  assert.equal(smallOpenPlan.qty, '15.3');
  assert.equal(smallOpenPlan.slice, '15.3');
  assert.deepEqual(
    switchToQuantityPatch(smallOpenDraft, ewyMarket, null, null),
    { unit: 'quantity', qty: '15.3', slice: '769.2' },
  );
  // 预览锁定时切按股数沿用 preview.plan 快照
  assert.deepEqual(
    switchToQuantityPatch(smallOpenDraft, ewyMarket, null, { plan: smallOpenPlan, pricing: { next: '15.3', nextB: '2.2' } }),
    { unit: 'quantity', qty: '15.3', slice: '15.3' },
  );
  // 单次模式切按股数：slice 从 sliceAmount 折算，不误用总量 307.6
  const singleEwyPlan = toPlan({ ...ewyDraft, timed: false }, ewyMarket, null);
  assert.equal(singleEwyPlan.slice, '307.6');
  assert.deepEqual(
    switchToQuantityPatch({ ...ewyDraft, timed: false }, ewyMarket, null, { plan: singleEwyPlan, pricing: { next: '307.6', nextB: '46.1' } }),
    { unit: 'quantity', qty: '307.6', slice: '15.3' },
  );
  // sliceAmount 无效时仍折算 qty 并保留原 slice 兜底
  assert.deepEqual(
    switchToQuantityPatch({ ...ewyDraft, sliceAmount: '0', slice: '42' }, ewyMarket, null, null),
    { unit: 'quantity', qty: '307.6', slice: '42' },
  );
  // 切换组合过渡期盘口错配（含同所异标切回传统 KORU，如 GATE/BINANCE 仍持 EWY 盘口）不误算且拒绝生成计划
  assert.equal(tryConvertAmountToShares(ewyDraft, market, null, '100'), null);
  assert.deepEqual(
    switchToQuantityPatch({ ...ewyDraft, slice: '42' }, market, null, null),
    { unit: 'quantity', qty: '', slice: '42' },
  );
  const sameVenueEwyMarket = {
    gate: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', mark: '130', rule: { step: '0.1' } },
    short: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', mark: '130', rule: { step: '0.1' } },
  };
  const partialShortEwyMarket = {
    gate: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', mark: '10', rule: { step: '0.1' } },
    short: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', mark: '130', rule: { step: '0.1' } },
  };
  for (const staleLegacyMkt of [sameVenueEwyMarket, partialShortEwyMarket]) {
    assert.equal(tryConvertAmountToShares(DEFAULT_DRAFT, staleLegacyMkt, null, '100'), null);
    assert.throws(() => toPlan(DEFAULT_DRAFT, staleLegacyMkt, null), /等待当前组合的盘口/);
  }

  // 开仓 → 只减平仓 & 持仓面板「填入平仓计划」：同步独立折算 slice，不被小额开仓封顶污染，不覆写 sliceAmount，异空腿不误算
  const ewyOwnedState = {
    market: ewyMarket,
    account: null,
    owned: { GATE: '0', BINANCE: '-200', OKX: '0' },
    ownedBySymbol: { BINANCE_FUTURE_KORU_USDT: '-200', GATE_FUTURE_EWY_USDT: '30' },
  };
  const closePatch = closeSwitchPatch(ewyOwnedState, smallOpenDraft, ewyPreset);
  assert.deepEqual(closePatch, { action: 'close', unit: 'quantity', qty: '200', slice: '769.2' });
  assert.equal('sliceAmount' in closePatch, false);

  const legacyOwnedState = {
    market,
    account: null,
    owned: { GATE: '200', BINANCE: '-200', OKX: '0' },
    ownedBySymbol: {},
  };
  const legacySmallOpen = { ...DEFAULT_DRAFT, amount: '100', sliceAmount: '5000', timed: true };
  // 同空腿 Positions.fillClose：同步 5000 USDT -> 499.5 股（不被 amount=100 截成 9.9，也不留旧默认 1000）
  assert.deepEqual(
    closeSwitchPatch(legacyOwnedState, legacySmallOpen, legacyBn, 'BINANCE'),
    { action: 'close', unit: 'quantity', qty: '200', pair: undefined, short: 'BINANCE', slice: '499.5' },
  );
  // 异空腿 Positions.fillClose（当前选 BINANCE 盘口，实际持仓在 OKX）：切正 OKX，不拿 BINANCE 盘口误算 slice
  const okxOwnedState = {
    market,
    account: null,
    owned: { GATE: '200', BINANCE: '0', OKX: '-200' },
    ownedBySymbol: {},
  };
  const okxClosePatch = closeSwitchPatch(okxOwnedState, legacySmallOpen, legacyBn, 'OKX');
  assert.deepEqual(okxClosePatch, { action: 'close', unit: 'quantity', qty: '200', pair: undefined, short: 'OKX' });
  assert.equal('slice' in okxClosePatch, false);

  // 4. estimateAmountDisplay：总量与单批严格分离、legacy 切 BN Maker（stepB > stepA）、通用等股、缺汇率降级与预览锁定零漂移
  const liveView = estimateAmountDisplay({
    draft: ewyDraft,
    pair: ewyPreset,
    market: ewyMarket,
    account: null,
    preview: null,
    plan: ewyPlan,
    pricing: { next: '15.3', nextB: '2.2' },
  });
  assert.equal(liveView.totalLead, '当前总计主腿');
  assert.equal(liveView.totalQty, '307.6');
  assert.equal(liveView.totalUnit, '股 KORU');
  assert.equal(liveView.totalSuffix, '（挂单腿总计约 46.1 股 EWY，按 1:3 名义）。实际金额随成交价变化。');
  assert.equal(liveView.batchLead, '当前每批上限折算主腿');
  assert.equal(liveView.batchQty, '15.3');
  assert.equal(liveView.batchSuffix, '，单批挂单腿 2.2 股 EWY。');

  // 传统 KORU 切 BN Maker（isLegacyPair && !isLegacyExecution）且 stepB > stepA：展示主腿与挂单腿实际股数 nextB
  const stepDiffMarket = {
    gate: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', mark: '10', rule: { step: '0.01' } },
    short: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', mark: '10', rule: { step: '0.1' } },
  };
  const legacyMakerBDraft = {
    ...DEFAULT_DRAFT, mode: 'maker', makerLeg: 'B', amount: '100', sliceAmount: '25.5', timed: true,
  };
  const legacyMakerBPlan = toPlan(legacyMakerBDraft, stepDiffMarket, null);
  assert.equal(legacyMakerBPlan.qty, '10');
  assert.equal(legacyMakerBPlan.slice, '2.5');
  const legacyMakerBView = estimateAmountDisplay({
    draft: legacyMakerBDraft,
    pair: legacyBn,
    market: stepDiffMarket,
    account: null,
    preview: null,
    plan: legacyMakerBPlan,
    pricing: { next: '2.5', nextB: '2.5' },
  });
  assert.equal(legacyMakerBView.totalLead, '当前总计主腿');
  assert.equal(legacyMakerBView.totalSuffix, '（挂单腿总计 10 股 KORU，按 1:1 等股）。实际金额随成交价变化。');
  assert.equal(legacyMakerBView.batchLead, '当前每批上限折算主腿');
  assert.equal(legacyMakerBView.batchQty, '2.5');
  assert.equal(legacyMakerBView.batchSuffix, '，单批挂单腿 2.5 股 KORU。');

  // 通用等股组合（!isLegacyPair && ratioMode === 'qty'）+ P3 显式传入与 draft.pair 不同的 pair 契约自洽
  const customQtyPair = {
    id: 'custom-ewy-1x',
    label: 'Gate EWY 多 + BN EWY 空',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_EWY_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: 1,
  };
  const customQtyPlan = toPlan({ ...DEFAULT_DRAFT, pair: customQtyPair, amount: '2600', sliceAmount: '650', timed: true }, sameVenueEwyMarket, null);
  assert.equal(customQtyPlan.qty, '20');
  assert.equal(customQtyPlan.slice, '5');
  const customQtyView = estimateAmountDisplay({
    draft: { ...DEFAULT_DRAFT, amount: '2600', sliceAmount: '650', timed: true },
    pair: customQtyPair,
    market: sameVenueEwyMarket,
    account: null,
    preview: null,
    plan: customQtyPlan,
    pricing: { next: '5', nextB: '5' },
  });
  assert.equal(customQtyView.totalLead, '当前总计主腿');
  assert.equal(customQtyView.totalUnit, '股 EWY');
  assert.equal(customQtyView.totalSuffix, '（对冲腿总计 20 股 EWY，按 1:1 等股）。实际金额随成交价变化。');
  assert.equal(customQtyView.batchSuffix, '，单批对冲腿 5 股 EWY。');

  // legB 为 USDC 且缺汇率时，总计约估严格 fail-closed 回退配比说明
  const usdcView = estimateAmountDisplay({
    draft: usdcDraft,
    pair: usdcPair,
    market: usdcMarket,
    account: null,
    preview: null,
    plan: usdcPlan,
    pricing: { next: '15.3', nextB: undefined },
  });
  assert.equal(usdcView.totalSuffix, '（挂单腿按 1:3 名义自动配算）。实际金额随成交价变化。');
  assert.equal(usdcView.batchSuffix, '。');

  // 预览锁定期间：即使实时盘口标记价暴涨暴跌，展示仍完全锚定 preview 快照不漂移
  const mutatedMarket = {
    gate: { ...ewyMarket.gate, mark: '25' },
    short: { ...ewyMarket.short, mark: '60' },
  };
  const lockedView = estimateAmountDisplay({
    draft: ewyDraft,
    pair: ewyPreset,
    market: mutatedMarket,
    account: null,
    preview: { plan: ewyPlan, pricing: { next: '15.3', nextB: '2.2' } },
    plan: ewyPlan,
    pricing: { next: '15.3', nextB: '9.9' },
  });
  assert.equal(lockedView.totalLead, '预览锁定总计主腿');
  assert.equal(lockedView.totalQty, '307.6');
  assert.equal(lockedView.totalSuffix, '（挂单腿按 1:3 名义逐批配算）。实际金额随成交价变化。');
  assert.equal(lockedView.batchLead, '预览锁定每批上限主腿');
  assert.equal(lockedView.batchQty, '15.3');
  assert.equal(lockedView.batchSuffix, '，首批挂单腿 2.2 股 EWY。');

  // 超总量封顶与尾批首批调整提示
  const cappedView = estimateAmountDisplay({
    draft: { ...DEFAULT_DRAFT, amount: '100', sliceAmount: '500', timed: true },
    pair: legacyBn,
    market,
    account: null,
    preview: null,
    plan: legacyCapped,
    pricing: { next: '9.9' },
  });
  assert.equal(cappedView.batchSuffix, '（已按总量封顶，等效单次）。');
  const adjustedView = estimateAmountDisplay({
    draft: { ...DEFAULT_DRAFT, amount: '13', sliceAmount: '8', timed: true },
    pair: legacyBn,
    market,
    account: null,
    preview: null,
    plan: { ...legacyTimed, qty: '1.3', slice: '0.8' },
    pricing: { next: '0.7' },
  });
  assert.equal(adjustedView.batchSuffix, '（首批 0.7 股）。');

  // 表单无效（plan=null）时降级占位不抛错
  const emptyView = estimateAmountDisplay({
    draft: ewyDraft,
    pair: ewyPreset,
    market: ewyMarket,
    account: null,
    preview: null,
    plan: null,
    pricing: null,
  });
  assert.equal(emptyView.totalQty, '—');
  assert.equal(emptyView.batchQty, '—');
});

test('对冲交接、调仓与修复保护的拒绝提示须精确匹配错误码和全文', () => {
  for (const text of [
    '对冲原号、任务或证据已变化，不能按结果未知交接', '对冲交接期间原号或证据已变化，请重新核对',
    '开仓对冲拒单原号仍需核对，已停止补发', '本批开仓对冲拒单原号已达上限，请人工核对',
    '开仓对冲拒单记录无法核实，请人工核对原号',
    'KORU 拒单原号仍需核对，已停止补发',
    '本批 KORU 拒单原号已达上限，请人工核对',
    'KORU 拒单记录无法核实，请人工核对原号',
    '本批拒单原号记录缺失，请人工核对并在外部全平后交接',
    '该原号已按零成交入账，不能重复结算，请人工核对并在外部全平后交接',
    '原号已有委托回报，请按原号核对', '未能完整排除对冲原号的委托或成交，请保留原号并继续核对',
    '未取得核单后的完整空仓现场，请重新核对', '调仓交接参数不符', '待核调仓与 ADL 授权组合不符',
    '收盘调仓授权或时段已变化', '收盘调仓余量已变化',
    '同户组合正在处理残腿，本次未派发。请等修复完成或先停用自动修复',
  ]) {
    assert.equal(refusalHint(409, 'precondition_failed', text), text + '。');
    assert.equal(refusalHint(409, 'precondition_failed', text + ' fixture-secret'), undefined);
    assert.equal(refusalHint(409, 'request_reused', text), undefined);
    assert.equal(refusalHint(503, 'precondition_failed', text), undefined);
  }
});

test('P2-7 & #57：全量 409/503 refusalHints 对齐与错误码严格隔离（防反射输入污染）', () => {
  // P2-7 非 precondition_failed 专用状态码仅命中精确文案
  assert.match(refusalHint(409, 'request_reused', '请求编号已被其他操作使用') ?? '', /请求编号已被其他操作使用/);
  assert.equal(refusalHint(409, 'request_reused', '当前杠杆已变化，请重新核对'), undefined);
  assert.match(refusalHint(409, 'preview_failed', '无法核实 CrossEx 账户或市场数据，请检查页面状态') ?? '', /市场数据/);
  assert.match(refusalHint(409, 'balance_preview_failed', '无法核实 CrossEx 账户或盘口数据，请检查页面状态') ?? '', /盘口数据/);
  assert.match(refusalHint(409, 'rebalance_preview_failed', '无法核实 CrossEx 账户或调仓行情数据，请检查页面状态') ?? '', /调仓行情数据/);
  assert.match(refusalHint(503, 'busy', '原请求仍在处理中，请稍候核对') ?? '', /仍在处理中/);
  assert.equal(refusalHint(409, 'busy', '原请求仍在处理中，请稍候核对'), undefined);
  assert.equal(refusalHint(503, 'busy', '原请求仍在处理中，请稍候核对 + injected'), undefined);

  // #57 新增静态 409/阻断文案
  const batch1Static = [
    '当前偏离度在死区内，无需调仓',
    '缺少账户、对冲腿实时杠杆或风险档位，禁止加仓调仓',
    '调仓委托身份、数量或回执与本地记录不符，请人工核对',
    '调仓委托存在冲突证据，不能自动结清，请人工核对或在外部全平满 120 秒后交接',
    '待核调仓委托原号不符、仍在等待期或已有受理证据，不能归档',
    '仅可在待核调仓委托处于冲突态且满 120 秒时执行冲突交接',
    '调仓方向、合约或只减属性已变化，请重新预览',
    '合约规则缺失，请重新预览',
    '最新盘口已超出调仓预览保护价，请重新预览',
    '单腿持仓残缺，请核对持仓并手动平仓或补齐',
    '无法核实已有仓位或计划仓位的保证金档位',
    '任务已暂停、停止或被急停抢占，取消发单',
    '委托状态已变化，拒绝发单',
  ];
  for (const text of batch1Static) {
    assert.ok(refusalHint(409, 'precondition_failed', text), `缺少静态提示: ${text}`);
  }

  // #57 新增动态 409 文案
  const batch1Dynamic = [
    '仅供查看行情，未开放交易',
    '主腿 暂不支持该行情计价币',
    '对冲腿盘口在滑点保护价 130.5 内深度不足（可成交 12.5 / 需 20）',
    '锚腿盘口在滑点保护价 6.45 内深度不足（可成交 5 / 需 10）',
    '主腿 交易所 DERIBIT 暂未接入公开盘口行情，暂不支持选择或交易',
    'DERIBIT 暂未接入公开盘口行情，暂不支持预览与下单',
    '交易所 KRAKEN 暂未接入公开盘口行情，暂不支持查询或交易',
    '无法按每批上限拆分，主腿每批至少 2.5 股（含双腿最小量与最低名义额）',
    'GATE EWY 持仓杠杆上限无效，请刷新后核对',
    'BINANCE KORU 总仓位超出风险档位或杠杆无效',
    'HYPERLIQUID EWY 仅支持逐仓模式，账户未检测到对应保证金币种 USDC',
    '可用保证金不足（含剩余计划、手续费与最坏浮亏）：需约 1200.5，当前 800.2',
    'GATE EWY 夹紧挂单价后低于最低名义额要求，请增大每批股数',
    'BINANCE KORU 无法计算安全 Maker 挂单价',
  ];
  for (const text of batch1Dynamic) {
    assert.ok(refusalHint(409, 'precondition_failed', text), `缺少动态提示: ${text}`);
    assert.equal(refusalHint(409, 'precondition_failed', text + ' <script>'), undefined, `必须拒绝拼接后缀: ${text}`);
  }
});

test('P1-14：estimateDraftBatchUsd 对同标的 1:1 双向组合按单边计一次（与 makerLeg=B 后端同口径），异标的 1:3 按双腿合计', () => {
  const legacyPair = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x');
  const crossPair = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  const sameMkt = {
    gate: { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', mark: '10' },
    short: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', mark: '10.1' },
  };
  // 同标的 1:1 双向（100 股）：单边较大值为 1010 USD，严禁误算 2010 USD（2×）
  assert.equal(estimateDraftBatchUsd(legacyPair, '100', sameMkt, null), 1010);

  // 异标的 1:3 名义（100 股 KORU @ $10 = $1000，对冲 3× EWY = $3000 -> 合计 $4000）
  const crossMkt = {
    gate: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', mark: '10' },
    short: { venue: 'GATE', symbol: 'GATE_FUTURE_EWY_USDT', mark: '50' },
  };
  assert.equal(estimateDraftBatchUsd(crossPair, '100', crossMkt, null), 4000);
});

test('P2-2：自动调仓草稿严格校验（空值/非法值/越界显式报错不静默截断）与脏态检测', () => {
  const base = { ...DEFAULT_REBALANCE_CONFIG };
  const initial = rebalanceDraftFromConfig(base);
  assert.equal(rebalanceDraftDirty(initial, base), false);
  assert.equal(rebalanceDraftDirty({ ...initial, minDriftPct: '3.5' }, base), true);

  const valid = parseRebalanceConfigDraft({ ...initial, mode: 'interval', intervalMin: '30', minDriftPct: '2.5', minDeltaUsd: '100', slippageBps: '25' }, base, true);
  assert.ok('config' in valid);
  assert.equal(valid.config.enabled, true);
  assert.equal(valid.config.intervalMin, 30);
  assert.equal(valid.config.minDriftPct, 2.5);

  for (const [label, patch] of [
    ['空偏离', { minDriftPct: '' }],
    ['空白间隔', { intervalMin: '   ' }],
    ['小数间隔', { intervalMin: '15.5' }],
    ['间隔低于下限', { intervalMin: '1' }],
    ['偏离越上限', { minDriftPct: '999' }],
    ['负数滑点', { slippageBps: '-1' }],
    ['科学计数法', { minDeltaUsd: '1e3' }],
  ]) {
    const res = parseRebalanceConfigDraft({ ...initial, ...patch }, base, false);
    assert.ok('error' in res, `${label} 必须报错而非静默截断`);
  }
});

test('#85 P2-5：checkRebalanceConfirmDrift 拦截确认弹窗期间规则/开关/组合/状态漂移（L091）', () => {
  const pairA = PAIR_PRESETS[0];
  const pairB = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  assert.ok(pairA && pairB);
  const cfg1 = { ...DEFAULT_REBALANCE_CONFIG };
  const cfg2 = { ...DEFAULT_REBALANCE_CONFIG, minDriftPct: cfg1.minDriftPct + 1 };
  const before = { cfgSig: rebalanceConfigSignature(cfg1), enabled: false, pair: pairA };
  const stable = { cfgSig: rebalanceConfigSignature(cfg1), enabled: false, pair: pairA, busy: false, unavailable: false, configured: true };

  assert.equal(checkRebalanceConfirmDrift(before, stable), null);
  assert.match(checkRebalanceConfirmDrift(before, { ...stable, cfgSig: rebalanceConfigSignature(cfg2) }) ?? '', /规则或开关已变更/);
  assert.match(checkRebalanceConfirmDrift(before, { ...stable, enabled: true }) ?? '', /规则或开关已变更/);
  assert.match(checkRebalanceConfirmDrift(before, { ...stable, pair: pairB }) ?? '', /组合已切换/);
  assert.match(checkRebalanceConfirmDrift(before, { ...stable, busy: true }) ?? '', /服务状态或连接已变化/);
  assert.match(checkRebalanceConfirmDrift(before, { ...stable, unavailable: true }) ?? '', /服务状态或连接已变化/);
  assert.match(checkRebalanceConfirmDrift(before, { ...stable, configured: false }) ?? '', /服务状态或连接已变化/);
});

test('KORU 标记价和资金费按完整代码查两腿，切到异标的不借用同所 BTC 价格', () => {
  const other = {
    gate: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', mark: '50000' },
    short: { venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', mark: '51000', funding: '0.003' },
  };
  assert.equal(koruQuote(other, 'OKX'), null);
  assert.equal(koruQuote(other, 'GATE'), null);
  const owned = { GATE: '5', BINANCE: '0', OKX: '-5' };
  assert.equal(positionMetrics({ owned, market: other }).totalNotional, null);
  const exact = { venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', mark: '10' };
  assert.equal(koruQuote({ ...other, short: exact }, 'GATE'), exact);
  assert.equal(koruQuote(market, 'GATE'), market.gate);
});

test('Gate 规格撤销界限同时约束 RPI，普通盘空侧不撤销独立的 RPI 盘', () => {
  const memory = {}, symbol = 'GATE_FUTURE_BTW_USDT';
  const quote = { symbol, venue: 'GATE', bookSpec: { value: '100', validAfter: 11000 }, withdrawnAt: 11300 };
  rememberWithdrawals(memory, quote, 11500);
  rememberWithdrawals(memory, { ...quote, bookSpec: { value: '100', validAfter: 10000 } }, 11600);
  assert.equal(memory[symbol], 11300);
  const rpiAt = memory['RPI:' + symbol];
  assert.equal(rpiAt, 11000);
  const rpi = at => displayBook({ at, bids: [['10', '1']], asks: [['11', '1']] }, null, 11600, rpiAt);
  assert.equal(rpi(10000).book, null);
  assert.equal(rpi(11000).book, null);
  assert.equal(rpi(11001).source, 'WS');
  const old = { at: 15000, bids: [['10', '1']], asks: [['11', '1']] };
  const wsSpec = { at: 10000, value: '1' }, restSpec = { at: 14000, value: '0.1' };
  assert.equal(displayBook(old, { ...quote, bookSpec: restSpec }, 15500, 14000, wsSpec).book, null);
  assert.equal(displayBook(old, null, 17500, 14000, wsSpec, restSpec).book, null);
  assert.equal(displayBook(old, null, 17500, 14000, restSpec, restSpec).source, 'WS');
});

test('Deribit 和 Aster 撤盘或断线后，时间更新但序号较旧的 REST 不得回填', () => {
  for (const venue of ['DERIBIT', 'ASTER']) {
    const spec = { native: 'BTC', at: 59_900, value: '1' };
    const change = { at: 60_000, id: '9007199254740993', empty: false };
    const ws = { at: change.at, native: 'BTC', change, bids: [['100', '1']], asks: [['101', '1']] };
    const rest = { ...ws, at: 60_001, venue, bookSpec: spec, change: { ...change, at: 60_001, id: '9007199254740992' } };
    const display = (w, q, seen) => displayBook(w, q, 60_300, 0, spec, spec, seen).book;
    assert.equal(display(ws, rest), ws);
    assert.equal(display(null, rest, change), null);
    const empty = { ...ws, bids: [], asks: [], change: { ...change, empty: true } };
    const seen = newestChange(60_200, empty.change, rest.change);
    assert.equal(display(empty, rest), null);
    assert.equal(display(null, { ...rest, change }, seen), null);
    const lagging = { ...rest, at: 60_900, change: { ...rest.change, at: 60_900 } };
    for (const now of [65_999, 66_000, 66_899]) {
      const retained = newestChange(now, seen, lagging.change);
      assert.equal(retained, seen);
      assert.equal(displayBook(null, lagging, now, 60_000, spec, spec, retained).book, null);
    }
    const reset = { ...rest, at: 66_001, change: { ...rest.change, at: 66_001 } };
    assert.equal(displayBook(null, reset, 66_200, 60_000, spec, spec, seen).book, reset);
    assert.equal(newestChange(66_200, reset.change, seen), reset.change);
    for (const id of ['9007199254740991', lagging.change.id]) {
      const current = { ...reset, change: { ...reset.change, id } };
      const received = newestChange(66_200, seen, current.change, current.change);
      assert.equal(received.epochAt, current.at);
      const rerender = newestChange(66_200, received, lagging.change);
      assert.equal(rerender.id, id);
      const show = (w, q, epoch = rerender) => displayBook(w, q, 66_200, 60_000, spec, spec, epoch).book;
      assert.equal(show(current, lagging), current);
      assert.equal(show(null, lagging), null);
      assert.equal(show(lagging, current), current);
      assert.equal(show(lagging, null), null);
      assert.equal(show(current, { ...lagging, change: { ...lagging.change, empty: true } }), current);
      const advanced = { ...current, at: 66_002, change: { ...current.change, at: 66_002, id: '9007199254740992' } };
      const after = newestChange(66_200, rerender, advanced.change);
      assert.equal(after.epochAt, current.at);
      assert.equal(show(null, lagging, after), null);
      assert.equal(show(null, advanced, after), advanced);
    }
    assert.equal(newestChange(66_200, seen, { ...rest.change, at: 65_999 }), seen);
    assert.equal(newestChange(66_200, seen, { ...rest.change, at: 66_000 }).epochAt, 66_000);
    const updated = { ...rest, change: { ...rest.change, id: '9007199254740994' } };
    assert.equal(display(null, updated, seen), updated);
    assert.equal(display(ws, { ...rest, halted: true }), null);
    assert.equal(display(ws, { ...rest, bookSpec: undefined }), null);
  }
});

test('OKX 分钟费率与标记分别计时，过期、跨期和未来时刻不展示', () => {
  const now = 1_798_576_811_000;
  const q = { venue: 'OKX', mark: '0.0000037263', markAt: now, funding: '0.0000346',
    fundingAt: now - 22_000, nextFunding: now + 3600000 };
  for (const age of [20_000, 22_000, 60_000, 119_999]) {
    const view = quoteView({ ...q, fundingAt: now - age }, now);
    assert.equal(view.rate, '0.00346%');
    assert.equal(view.next, q.nextFunding);
  }
  assert.equal(legFundingInfo('OKX', '-1', '123', q, now).estimatedFee, '0.0042558');
  for (const extra of [{ intervalHours: 1, nextFunding: now + 3590000 }, { fundingAt: now - 120000 }]) {
    const leg = legFundingInfo('OKX', '-1', '123', { ...q, ...extra }, now);
    assert.equal(leg.status, 'stale');
    assert.equal(leg.nextFunding, null);
    assert.equal(leg.estimatedFee, null);
  }
  for (const update of [{ fundingAt: now - 120_000 }, { fundingAt: now + 1001 }, { nextFunding: now },
    { intervalHours: 1 }, { markAt: now - 12_000 }, { bookSpec: { at: now - 30_000 } }, { venue: 'LIGHTER' }, { venue: 'BINANCE' }]) {
    const view = quoteView({ ...q, ...update }, now);
    assert.equal(view.rate, '—');
    assert.equal(view.next, null);
  }
});

test('Lighter 新标记不能延长旧 WS 预估有效期', () => {
  const q = { venue: 'LIGHTER', mark: '100', markAt: 39_500, funding: '0.000123', fundingAt: 20_000, nextFunding: 60_000 };
  assert.equal(quoteView(q, 39_999).rate, '0.0123%');
  const expired = quoteView(q, 40_000);
  assert.equal(expired.expired, false);
  assert.equal(expired.rate, '—');
  assert.equal(expired.next, null);
});

test('单腿平衡未实现盈亏校准：positionMetrics 与 calibratedLegView 的校准态、降级态及无单腿原态', () => {
  const baseState = {
    owned: { GATE: '5684.9', BINANCE: '-5684.9', OKX: '0' },
    market,
    account: {
      positions: { GATE: '5684.9', BINANCE: '-5684.9', OKX: '0' },
      positionDetails: {
        GATE: { qty: '5684.9', entryPrice: '6.660078', markPrice: '6.276', notional: '35678.43', unrealizedPnl: '-2183.4463' },
        BINANCE: { qty: '-5684.9', entryPrice: '6.671653', markPrice: '6.276693', notional: '35682.37', unrealizedPnl: '2245.3077' },
      },
    },
  };
  // 1. 无单腿平衡时与原逻辑完全一致
  const plain = positionMetrics(baseState, 'BINANCE');
  assert.equal(plain.totalUnrealizedPnl, '61.8614');
  assert.equal(plain.rawTotalUnrealizedPnl, '61.8614');
  assert.equal(plain.calibratedRepairCount, 0);
  assert.equal(plain.calibrationDelta, null);
  assert.equal(plain.calibrationUnavailableReason, null);
  assert.deepEqual(calibratedLegView(baseState.account.positionDetails.GATE, undefined), {
    entryPrice: '6.660078', rawEntryPrice: undefined,
    unrealizedPnl: '-2183.4463', rawUnrealizedPnl: undefined,
    calibrated: false, pnlDelta: undefined, repairRealizedPnl: undefined, repairCount: 0, unavailableReason: undefined,
  });

  // 2. 校准态：主值切换为精准未实现盈亏，保留交易所原值与偏移
  const adjustedState = {
    ...baseState,
    pnlCalibrations: {
      GATE_FUTURE_KORU_USDT: {
        status: 'adjusted',
        entryPrice: '6.673735',
        unrealizedPnl: '-2261.0863',
        pnlDelta: '-77.64',
        repairRealizedPnl: '-2.4',
        repairCount: 1,
        cancelledQty: '200',
        mode: 'reverse',
      },
    },
  };
  const adj = positionMetrics(adjustedState, 'BINANCE');
  assert.equal(adj.totalUnrealizedPnl, '-15.7786');
  assert.equal(adj.rawTotalUnrealizedPnl, '61.8614');
  assert.equal(adj.calibratedRepairCount, 1);
  assert.equal(adj.calibrationDelta, '-77.64');
  assert.equal(adj.calibrationRepairRealized, '-2.4');
  assert.equal(adj.calibrationUnavailableReason, null);
  const gateLeg = calibratedLegView(baseState.account.positionDetails.GATE, adjustedState.pnlCalibrations.GATE_FUTURE_KORU_USDT);
  assert.equal(gateLeg.calibrated, true);
  assert.equal(gateLeg.entryPrice, '6.673735');
  assert.equal(gateLeg.rawEntryPrice, '6.660078');
  assert.equal(gateLeg.unrealizedPnl, '-2261.0863');
  assert.equal(gateLeg.rawUnrealizedPnl, '-2183.4463');

  // 3. 降级态：fail-closed 退回交易所原值并输出原因
  const degradedState = {
    ...baseState,
    pnlCalibrations: {
      GATE_FUTURE_KORU_USDT: {
        status: 'unavailable',
        repairCount: 1,
        reason: '存在在途成交或待核委托，已按交易所原值展示',
      },
    },
  };
  const deg = positionMetrics(degradedState, 'BINANCE');
  assert.equal(deg.totalUnrealizedPnl, '61.8614');
  assert.equal(deg.calibratedRepairCount, 0);
  assert.equal(deg.calibrationUnavailableReason, '存在在途成交或待核委托，已按交易所原值展示');
  assert.equal(calibratedLegView(baseState.account.positionDetails.GATE, degradedState.pnlCalibrations.GATE_FUTURE_KORU_USDT).unavailableReason, '存在在途成交或待核委托，已按交易所原值展示');

  // 4. [R2 P2-3] 多腿混合态（一腿 adjusted、另一腿 unavailable）：校准总浮盈、原值对照与降级原因同时保留
  const mixedState = {
    ...baseState,
    pnlCalibrations: {
      GATE_FUTURE_KORU_USDT: adjustedState.pnlCalibrations.GATE_FUTURE_KORU_USDT,
      BINANCE_FUTURE_KORU_USDT: {
        status: 'unavailable',
        repairCount: 1,
        reason: '对侧实仓与本模块记录不一致，已按交易所原值展示',
      },
    },
  };
  const mixed = positionMetrics(mixedState, 'BINANCE');
  assert.equal(mixed.totalUnrealizedPnl, '-15.7786');
  assert.equal(mixed.rawTotalUnrealizedPnl, '61.8614');
  assert.equal(mixed.calibratedRepairCount, 1);
  assert.equal(mixed.calibrationUnavailableReason, '对侧实仓与本模块记录不一致，已按交易所原值展示');

  // 5. [R2 P2-3] 仅 extraSymbols 存在校准：不影响 KORU 三腿汇总，单腿视图仍生效
  const ethSym = 'GATE_FUTURE_ETH_USDT';
  const ethDetail = { qty: '10', entryPrice: '2966.6667', markPrice: '2800', notional: '28000', unrealizedPnl: '-1666.667' };
  const extraOnlyState = {
    ...baseState,
    pnlCalibrations: {
      [ethSym]: {
        status: 'adjusted',
        entryPrice: '3000',
        unrealizedPnl: '-2000',
        pnlDelta: '-333.333',
        repairRealizedPnl: '-20',
        repairCount: 1,
        cancelledQty: '2',
        mode: 'full',
      },
    },
  };
  const extraMetrics = positionMetrics(extraOnlyState, 'BINANCE');
  assert.equal(extraMetrics.totalUnrealizedPnl, '61.8614');
  assert.equal(extraMetrics.calibratedRepairCount, 0);
  assert.equal(extraMetrics.calibrationDelta, null);
  assert.equal(extraMetrics.calibrationUnavailableReason, null);
  const ethLeg = calibratedLegView(ethDetail, extraOnlyState.pnlCalibrations[ethSym]);
  assert.equal(ethLeg.calibrated, true);
  assert.equal(ethLeg.entryPrice, '3000');
  assert.equal(ethLeg.rawEntryPrice, '2966.6667');
  assert.equal(ethLeg.unrealizedPnl, '-2000');
  assert.equal(ethLeg.rawUnrealizedPnl, '-1666.667');
});

test('adlRankView 明确展示各所上游刻度方向、次高危与两层综合风险分级', () => {
  // Gate 1 最高（与 BN 方向相反）：2 为次高危，配 CrossEx 4/5 显示「偏高危」
  const gate2 = adlRankView({ symbol: 'GATE_FUTURE_KORU_USDT', exchange: '2', internal: '4', highest: false });
  assert.equal(gate2.level, 'warn');
  assert.equal(gate2.badge, '偏高危');
  assert.equal(gate2.detailTone, 'warn');
  assert.equal(gate2.summaryText, '上游 2/5（1最高·次高危） · CrossEx 4/5');

  const gate1 = adlRankView({ symbol: 'GATE_FUTURE_KORU_USDT', exchange: '1', internal: '5', highest: true });
  assert.equal(gate1.level, 'danger');
  assert.equal(gate1.badge, '极高危');
  assert.equal(gate1.detailTone, 'danger');
  assert.equal(gate1.summaryText, '上游 1/5（1最高·最高档） · CrossEx 5/5');

  const gate5 = adlRankView({ symbol: 'GATE_FUTURE_KORU_USDT', exchange: '5', internal: '2', highest: false });
  assert.equal(gate5.level, 'safe');
  assert.equal(gate5.badge, '低风险');
  assert.equal(gate5.summaryText, '上游 5/5（1最高·偏低） · CrossEx 2/5');

  // Binance 4 最高：同为「上游 2」+ CrossEx 4/5 时为中等，避免与 Gate 2 混淆
  const bn2 = adlRankView({ symbol: 'BINANCE_FUTURE_KORU_USDT', exchange: '2', internal: '4', highest: false });
  assert.equal(bn2.level, 'normal');
  assert.equal(bn2.badge, '中等 · 内部靠前');
  assert.equal(bn2.detailTone, 'normal');
  assert.equal(bn2.summaryText, '上游 2/4（4最高·中等） · CrossEx 4/5');

  const bn1 = adlRankView({ symbol: 'BINANCE_FUTURE_KORU_USDT', exchange: '1', internal: '5', highest: false });
  assert.equal(bn1.level, 'safe');
  assert.equal(bn1.badge, '低风险 · 内部靠前');
  assert.equal(bn1.summaryText, '上游 1/4（4最高·偏低） · CrossEx 5/5');

  const bn3 = adlRankView({ symbol: 'BINANCE_FUTURE_KORU_USDT', exchange: '3', internal: '2', highest: false });
  assert.equal(bn3.level, 'warn');
  assert.equal(bn3.badge, '上游次高危');
  assert.equal(bn3.summaryText, '上游 3/4（4最高·次高危） · CrossEx 2/5');

  const bn4 = adlRankView({ symbol: 'BINANCE_FUTURE_KORU_USDT', exchange: '4', internal: '2', highest: true });
  assert.equal(bn4.level, 'danger');
  assert.equal(bn4.badge, '上游最高危');
  assert.equal(bn4.summaryText, '上游 4/4（4最高·最高档） · CrossEx 2/5');

  // OKX / Bybit 5 最高
  const okx4 = adlRankView({ symbol: 'OKX_FUTURE_KORU_USDT', exchange: '4', internal: '4', highest: false });
  assert.equal(okx4.level, 'warn');
  assert.equal(okx4.badge, '偏高危');
  assert.equal(okx4.summaryText, '上游 4/5（5最高·次高危） · CrossEx 4/5');

  const bybit0 = adlRankView({ symbol: 'BYBIT_FUTURE_ETH_USDT', exchange: '0', internal: '1', highest: false });
  assert.equal(bybit0.level, 'safe');
  assert.equal(bybit0.badge, '低风险');
  assert.equal(bybit0.summaryText, '上游 0/5（5最高·偏低） · CrossEx 1/5');

  // 未知刻度场所保留原值，不编造刻度方向
  const unknownHigh = adlRankView({ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: '3', internal: '4', highest: false });
  assert.equal(unknownHigh.level, 'normal');
  assert.equal(unknownHigh.badge, '内部靠前');
  assert.equal(unknownHigh.summaryText, '上游 3 · CrossEx 4/5');

  const unknownLow = adlRankView({ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: '1', internal: '2', highest: false });
  assert.equal(unknownLow.level, 'normal');
  assert.equal(unknownLow.badge, null);
  assert.equal(unknownLow.summaryText, '上游 1 · CrossEx 2/5');
});

test('adlStopReasonLabel 与禁止市价单拒绝文案映射覆盖全部熔断与停批原因', () => {
  assert.equal(adlStopReasonLabel(undefined), null);
  assert.equal(adlStopReasonLabel('unknown-code'), null);
  assert.equal(adlStopReasonLabel('unsupported'), '不支持只减保护单');
  assert.equal(adlStopReasonLabel('rejected'), '拒单停批');
  assert.equal(adlStopReasonLabel('spread'), '点差熔断');
  assert.equal(adlStopReasonLabel('mark-dev'), '偏离标记价熔断');
  assert.equal(adlStopReasonLabel('depth'), '深度/冲击熔断');
  assert.equal(adlStopReasonLabel('dust'), '余量低于最小下单量');
  assert.equal(adlStopReasonLabel('notional-cap'), '单批名义超限');
  assert.equal(adlStopReasonLabel('max-batches'), '已达最大批数');
  assert.equal(adlStopReasonLabel('timeout'), '超时停批');
  assert.equal(adlStopReasonLabel('partial'), '部分成交达上限');
  assert.equal(adlStopReasonLabel('zero-fill'), '零成交达上限');
  assert.equal(adlStopReasonLabel('double-adl'), '双侧 ADL 冲突');
  assert.equal(adlStopReasonLabel('lag-timeout'), '实仓快照滞后超限');
  assert.equal(adlStopReasonLabel('transient-exhausted'), '自动恢复次数耗尽');
  assert.equal(adlStopReasonLabel('restart-limit'), '重启续接超限');
  assert.equal(adlStopReasonLabel('cap'), '已达事件上限');
  assert.equal(adlStopReasonLabel('zero-gap'), '剩余缺口已归零');
  assert.equal(adlStopReasonLabel('book'), '盘口不可用');
  assert.equal(adlStopReasonLabel('stale-mark'), '标记价或汇率过期');
  assert.equal(adlStopReasonLabel('conflict'), '原单或持仓冲突');
  assert.equal(adlStopReasonLabel('manual-reconcile'), '核清后已停批');
  assert.equal(adlPhaseLabel(undefined), null);
  assert.equal(adlPhaseLabel('unknown'), null);
  assert.equal(adlPhaseLabel('verifying'), '核实中');
  assert.equal(adlPhaseLabel('waiting-book'), '等待盘口恢复');
  assert.equal(adlPhaseLabel('waiting-lag'), '等待实仓更新');
  assert.equal(adlPhaseLabel('reconciling-pending'), '核对在途原单');
  assert.equal(adlPhaseLabel('restarting'), '短时重启复核中');
  assert.equal(adlPhaseLabel('merging'), '合并同侧 ADL 中');
  assert.match(refusalHint(409, 'precondition_failed', '当前合约或账户禁止市价委托，委托已拒绝') ?? '', /未回落限价单/);
});

test('balanceBarrier 支持通用数量配比组合并拦阻名义配比/PEPE开仓/持仓不一致', () => {
  const now = 1_700_000_000_000;
  const qtyPair = {
    id: 'magma', legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' }, ratioMode: 'qty', ratio: '1',
  };
  const baseState = {
    configured: true,
    owned: { GATE: '0', BINANCE: '0', OKX: '0' },
    ownedBySymbol: { BYBIT_FUTURE_MAGMA_USDT: '120', BINANCE_FUTURE_MAGMA_USDT: '-110' },
    account: {
      at: now, openOrders: [],
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      positionsBySymbol: { BYBIT_FUTURE_MAGMA_USDT: '120', BINANCE_FUTURE_MAGMA_USDT: '-110' },
    },
    job: { id: 'j1', status: 'review', pending: null, ioc: null, plan: { pair: qtyPair, short: 'BINANCE' } },
  };
  assert.equal(balanceBarrier(baseState, now, 'reduce', 'BINANCE', qtyPair), null);
  assert.equal(balanceBarrier(baseState, now, 'hedge', 'BINANCE', qtyPair), null);
  const exitState = { ...baseState, job: { ...baseState.job, plan: { ...baseState.job.plan, exit: { days: 1 } } } };
  assert.match(balanceBarrier(exitState, now, 'hedge', 'BINANCE', qtyPair), /条件退出.*只减/);
  assert.equal(balanceBarrier(exitState, now, 'reduce', 'BINANCE', qtyPair), null);
  for (const strategy of ['hedge', 'reduce']) {
    assert.match(balanceBarrier({ ...baseState, balanceCloseReview: true }, now, strategy, 'BINANCE', qtyPair), /原号冲突/);
  }
  assert.match(balanceBarrier({ ...baseState, account: { ...baseState.account, positionsBySymbol: { BYBIT_FUTURE_MAGMA_USDT: '121', BINANCE_FUTURE_MAGMA_USDT: '-110' } } }, now, 'reduce', 'BINANCE', qtyPair) ?? '', /实仓与本模块持仓不符/);
  const notionalPair = { ...qtyPair, ratioMode: 'notional' };
  assert.match(balanceBarrier(baseState, now, 'reduce', 'BINANCE', notionalPair) ?? '', /调仓卡片/);
  const pepePair = {
    id: 'pepe', legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' }, ratioMode: 'qty', ratio: '1000',
  };
  const pepeState = {
    ...baseState,
    ownedBySymbol: { BINANCE_FUTURE_1000PEPE_USDT: '2', OKX_FUTURE_PEPE_USDT: '-1000' },
    account: { ...baseState.account, positionsBySymbol: { BINANCE_FUTURE_1000PEPE_USDT: '2', OKX_FUTURE_PEPE_USDT: '-1000' } },
  };
  assert.equal(balanceBarrier(pepeState, now, 'reduce', 'OKX', pepePair), null);
  assert.equal(balanceBarrier(pepeState, now, 'hedge', 'OKX', pepePair), null);
  const pepeBadPair = { ...pepePair, ratio: '1' };
  const pepeBadState = { ...pepeState, ownedBySymbol: { BINANCE_FUTURE_1000PEPE_USDT: '2', OKX_FUTURE_PEPE_USDT: '-1' }, account: { ...pepeState.account, positionsBySymbol: { BINANCE_FUTURE_1000PEPE_USDT: '2', OKX_FUTURE_PEPE_USDT: '-1' } } };
  assert.match(balanceBarrier(pepeBadState, now, 'hedge', 'OKX', pepeBadPair) ?? '', /仅支持只减平仓/);
});

test('通用双腿可选市价对冲：toPlan / confirmMode / modeLabel / summary / previewLimits 与 409 提示完整一致', () => {
  const magmaPair = {
    id: 'bybit-bn-magma-1x',
    label: 'Bybit MAGMA 多 + BN MAGMA 空 (1:1)',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const now = 1798000600000;
  const quote = (venue, symbol, px) => ({
    venue, symbol, quoteCoin: 'USDT', at: now, bid: px, ask: String(Number(px) + 0.0002), mark: px, markAt: now,
    funding: '0.0001', nextFunding: now + 3600_000,
    bids: [[px, '5000']], asks: [[String(Number(px) + 0.0002), '5000']],
    ruleAt: now, capacity: null, capacityAt: now, error: null, capacityError: null,
    rule: {
      min: '1', step: '1', minNotional: '5', tick: '0.0001', maxLimit: '100000', maxMarket: '50000',
      defaultLeverage: '5', supportRpi: false, supportCross: true,
      tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: '20' }],
    },
  });
  const mkt = {
    gate: quote('BYBIT', magmaPair.legA.symbol, '0.5000'),
    short: quote('BINANCE', magmaPair.legB.symbol, '0.5010'),
  };
  const iocPlan = toPlan({
    ...DEFAULT_DRAFT, pair: magmaPair, short: 'BINANCE', mode: 'maker', makerLeg: 'A',
    unit: 'quantity', qty: '100', slice: '100', timed: false, slippageBps: '200',
  }, mkt, null);
  assert.equal('hedgeOrderType' in iocPlan, false);
  assert.deepEqual(confirmMode(iocPlan), { mode: 'maker' });
  assert.equal(modeLabel(iocPlan.mode, iocPlan.short, undefined, iocPlan.makerLeg, magmaPair, iocPlan.hedgeOrderType), '普通 Maker + IOC');

  const mkPlan = toPlan({
    ...DEFAULT_DRAFT, pair: magmaPair, short: 'BINANCE', mode: 'maker', makerLeg: 'A', hedgeOrderType: 'market',
    unit: 'quantity', qty: '100', slice: '100', timed: false, slippageBps: '200',
  }, mkt, null);
  assert.equal(mkPlan.hedgeOrderType, 'market');
  assert.deepEqual(confirmMode(mkPlan), { mode: 'maker', hedgeOrderType: 'market' });
  assert.equal(modeLabel(mkPlan.mode, mkPlan.short, undefined, mkPlan.makerLeg, magmaPair, mkPlan.hedgeOrderType), '普通 Maker + 市价');
  assert.match(summary(mkPlan), /立即市价对冲（无保护限价）/);
  assert.match(summary(mkPlan), /挂单前对冲滑点上限 200 bp/);
  const limitsText = previewLimits({
    previewId: 'p-1', expiresAt: now + 30_000, plan: mkPlan, account: null,
    pricing: {
      errors: [], waitForSpread: false, expiresAt: now + 6000, next: '100', nextB: '100', batches: 1, step: '1',
      gateLimit: '0.5000', shortLimit: null, shortEstimate: '0.5010', worstBps: '20',
      open: null, close: null, gate: null, short: null, orderIM: null, positionIM: null, positionMM: null,
      requiredMargin: null, roundTripFee: null, roundTripPnl: null, dividendPnl: '0',
    },
  });
  assert.match(limitsText, /市价立即对冲（当前吃单末档 0\.5010 USDT，无保护限价）/);

  // 409 新增拒单文案全覆盖
  for (const msg of [
    '请重新确认对冲方式',
    'Aster 不支持市价对冲，请使用限价 IOC',
    'Hyperliquid 不支持市价对冲，请使用限价 IOC',
    '委托限价超出交易所价格保护带（-4016），委托已拒绝',
    '盘口对手价超出交易所价格保护带（-4131），市价委托已拒绝',
  ]) {
    assert.equal(refusalHint(409, 'precondition_failed', msg), msg + '。');
  }
});
