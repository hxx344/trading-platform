import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentSpread, workbenchPosition, positionMarks, pairName, itemStatus } from '../src/crossex/workbench-view.ts';
import { entryBasisView } from '../src/crossex/desk-insights.ts';
import { accountWindow, createReadClock, currentTaskAccount, routineMaker, taskMessage } from '../src/crossex/crossex-display.ts';
import { parseRoute } from '../src/route-parse.ts';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { pairLeverageDraft } from '../src/crossex/crossex-form.ts';
import { legLeverageLimit, pairLeverageErrors } from '../../src/crossex/pair-leverage.ts';
import { portfolioErrors } from '../../src/crossex/portfolio-policy.ts';
import { leverageConflicts, pendingPeerLeverage } from '../../src/crossex/leverage-conflicts.ts';
import { canHandoffConflict, canSettleLeverage, DEFAULT_DRAFT, jobRecovery, leverageDraft, ownershipError, refusalHint, STATE_PATH, summary, toPlan } from '../src/crossex/crossex-form.ts';
import { handoffReady, handoffVersion, matchesPortfolio, parsePortfolioLimits, portfolioLists, portfolioOccupied, portfolioQuote,
  sameHandoff, settledTask, showAccountHandoff } from '../src/crossex/portfolio-form.ts';

test('普通只减条件退出共用服务端语法，授权复述阈值、估费和执行边界，隔离手动与 KORU', () => {
  const pair = { id: 'custom', legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
    legB: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' }, ratioMode: 'qty', ratio: '1' };
  const draft = { ...DEFAULT_DRAFT, action: 'close', qty: '5', unit: 'quantity', timed: false, pair };
  const build = exit => toPlan({ ...draft, exit }, {gate: pair.legA, short: pair.legB}, null, true);
  assert.equal(build(undefined).exit, undefined);
  const plan = build({ days: 7, closeSpreadBps: '-3.0', netProfitUsd: '0', negativePeriods: '2' });
  assert.deepEqual(plan.exit, { days: 7, closeSpreadBps: '-3', netProfitUsd: '0', negativePeriods: 2 });
  const description = summary(plan, false, {exitUntil: Date.now() + 7 * 86400000});
  assert.match(description, /任一满足.*≥ -3 bp.*≥ 0 USD.*连续 2 期/);
  assert.match(description, /每腿 7.5 bp 估费/);
  assert.match(description, /授权 7 天，截至/);
  assert.match(description, /暂停、停止或待核时，均不能开启 ADL 自动只减/);
  for (const venue of ['LIGHTER', 'ASTER']) {
    const p = {...pair, legA: {...pair.legA, venue, symbol: venue + '_FUTURE_ETH_' + (venue === 'LIGHTER' ? 'USDC' : 'USDT')}};
    const buildRestricted = exit => toPlan({...draft, pair: p, mode: 'maker', exit}, {gate:p.legA, short:p.legB}, null, true);
    const exit = {days: 1, closeSpreadBps: '0', netProfitUsd: '3'};
    assert.deepEqual(buildRestricted(exit).exit, exit);
    assert.throws(() => buildRestricted({...exit, negativePeriods: '2'}), /缺少可核实的资金费结算周期/);
  }
  assert.doesNotMatch(description, /重启后同样续跑|重新开多/);
  for (const exit of [{days: 1}, {days: 2, closeSpreadBps: '1'}, {days: 1, negativePeriods: '1'},
    {days: 1, netProfitUsd: '-1'}, {days: 1, closeSpreadBps: '1e2'}]) assert.throws(() => build(exit));
  assert.throws(() => toPlan({ ...draft, action: 'open', exit: plan.exit }, {gate: pair.legA, short: pair.legB}, null));
  assert.throws(() => toPlan({ ...draft, pair: PAIR_PRESETS[0], exit: plan.exit },
    {gate: PAIR_PRESETS[0].legA, short: PAIR_PRESETS[0].legB}, null));
});

test('配对上限按合约与全户持仓选档，换汇、交界、同倍数连续档和步长均向下核算', () => {
  const now = 123456;
  const legA = { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDC', side: 'LONG' };
  const legB = { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'SHORT' };
  const pair = { legA, legB, ratioMode: 'notional', ratio: '1' };
  const tiers = [{ min: '0', max: '100', leverage: '22.5' }, { min: '100', max: '222', leverage: '10' },
    { min: '222', max: '500', leverage: '10' }, { min: '500', max: '1000', leverage: '5' }];
  const account = { uid: '27', at: now, assetPrices: { USDC: '0.8' }, positions: {},
    leverageBySymbol: { [legA.symbol]: '2', [legB.symbol]: '7' }, positionsBySymbol: { [legA.symbol]: '10', [legB.symbol]: '-2' },
    risksBySymbol: { [legA.symbol]: tiers } };
  const gate = { ...legA, mark: '12.5', markAt: now, ruleAt: now,
    rule: { step: '0.3', maxLimit: '1', tiers: [{ min: '0', max: '2000', leverage: '55' }] } };
  const short = { ...legB, mark: '50', markAt: now, ruleAt: now, rule: { step: '1', tiers } };
  const state = { configured: true, bindingVersion: 'v1', revision: 1, account, market: { gate, short },
    activePair: pair, leverageBlocked: null };
  const build = () => pairLeverageDraft(state, pair, now);
  assert.deepEqual(build().request.maxPair.map(p => [p.symbol, p.leverage, p.maxNotional]),
    [[legA.symbol, '22', '100'], [legB.symbol, '22', '100']]);
  account.positionMaxLeverageBySymbol = { [legA.symbol]: '10' };
  const limit = build().rows[0].limit;
  assert.deepEqual([limit.approval.maxNotional, limit.qty, limit.remaining], ['500', '49.8', '39.9']);
  account.peerPositionsBySymbol = { [legA.symbol]: '1' };
  assert.equal(build().request.maxPair[0].tier, 2);
  state.leverageConflicts = { [legB.symbol]: ['其他组合占用'] };
  assert.equal(build().request, null);
  delete state.leverageConflicts;
  account.positionMaxLeverageBySymbol[legA.symbol] = null;
  assert.equal(build().error, pairLeverageErrors.position);
  delete account.positionMaxLeverageBySymbol;
  delete account.assetPrices.USDC;
  assert.equal(build().error, pairLeverageErrors.price);
  assert.equal(legLeverageLimit(pair, 'B', gate, account, now).limit, null);
  assert.equal(legLeverageLimit(pair, 'B', { ...short, markAt: now - 12000 }, account, now).limit, null);
  assert.equal(legLeverageLimit(pair, 'B', { ...short, ruleAt: now - 30000 }, account, now).limit, null);
  assert.equal(legLeverageLimit(pair, 'B', short, account, now + 6000).limit, null);
  for (const reason of Object.values(pairLeverageErrors)) assert.ok(refusalHint(409, 'precondition_failed', reason));
});

test('混合 KORU 按 USD 换档，等量传统组合取较严估值，规格撤销时不展示旧数量或开放确认', () => {
  const now = 123456;
  const pair = PAIR_PRESETS.find(p => p.id === 'bn-koru-gate-ewy-3x');
  const tiers = [{ min: '0', max: '1000', leverage: '20' }, { min: '1000', max: '2000', leverage: '10' }];
  const quote = leg => ({ ...leg, mark: '100', markAt: now, ruleAt: now, rule: { step: '1', tiers } });
  const account = { uid: '17', at: now, positions: { BINANCE: '-10', GATE: '0' }, leverage: { BINANCE: '5', GATE: '5' }, risks: {},
    leverageBySymbol: { [pair.legA.symbol]: '5', [pair.legB.symbol]: '5' },
    assetPrices: { USDT: '1.01' } };
  const gate = quote(pair.legA), short = quote(pair.legB);
  const mixed = () => legLeverageLimit(pair, 'A', gate, account, now).limit;
  assert.deepEqual([mixed().unit, mixed().approval.leverage, mixed().qty], ['USD', '10', '19']);
  const traditional = PAIR_PRESETS.find(p => p.legA.symbol === 'GATE_FUTURE_KORU_USDT' && p.legB.symbol === gate.symbol);
  const conservative = () => legLeverageLimit(traditional, 'B', gate, account, now).limit;
  assert.equal(conservative().approval.leverage, '10');
  assert.equal(conservative().approval.unit, 'USD');
  account.assetPrices.USDT = '0.99';
  assert.equal(mixed().unit, 'USD');
  assert.equal(conservative().unit, 'USDT');
  assert.equal(conservative().qty, '10');
  assert.equal(conservative().approval.unit, 'USDT');
  const state = { configured: true, activePair: pair, bindingVersion: 'v', revision: 1, leverageBlocked: null, account };
  const build = patch => pairLeverageDraft({ ...state, market: { gate, short: { ...short, ...patch } } }, pair, now);
  assert.equal(build({}).request.maxPair[1].unit, 'USD');
  for (const invalid of [{ halted: true }, { error: '盘口或合约乘数不可用' }, { bookSpec: { at: now - 30000 } },
    { bookSpec: { at: now, validAfter: now } }]) {
    assert.equal(build(invalid).rows[1].limit, null);
    assert.equal(build(invalid).request, null);
  }
  assert.ok(build({ bookSpec: { at: now, validAfter: now - 1 } }).request);
});

test('CrossEx 全户和单组限额均要求明确的非负金额，拒绝多余精度及越界并发数', () => {
  const draft = { concurrency: '8', maxTotalUsd: '1000000000000.00', maxPairUsd: '0.00' };
  assert.deepEqual(parsePortfolioLimits(draft), { limits: { concurrency: 8, maxTotalUsd: '1000000000000', maxPairUsd: '0' } });
  assert.deepEqual(parsePortfolioLimits({ ...draft, concurrency: '1', maxPairUsd: ' 150.20 ' }).limits.maxPairUsd, '150.2');
  for (const concurrency of ['', '0', '-1', '1.1', '9', '10', 'Infinity']) {
    assert.match(parsePortfolioLimits({ ...draft, concurrency }).error, /组数/);
  }
  for (const name of ['maxTotalUsd', 'maxPairUsd']) {
    for (const raw of ['', ' ', '1.', '1.111', '1000000000000.01', '1e3', '-1', 'NaN', 'Infinity', '1,000']) {
      assert.match(parsePortfolioLimits({ ...draft, [name]: raw }).error, /名义限额/);
    }
  }
});

test('CrossEx 投影必须与合约、方向、配比和任务匹配，旧接口可保留独立任务', () => {
  const activePair = PAIR_PRESETS[0], key = pairKey(activePair);
  const state = { portfolio: {}, activePair, job: { plan: { short: 'BINANCE' } } };
  assert.equal(matchesPortfolio(state, key), true);
  for (const other of [PAIR_PRESETS[1], { ...activePair, ratio: '2' }, { ...activePair, ratioMode: 'notional' },
    { ...activePair, legB: { ...activePair.legB, side: 'LONG' } }]) {
    assert.equal(matchesPortfolio({ ...state, activePair: other }, key), false);
    assert.equal(matchesPortfolio({ ...state, job: { plan: { pair: other } } }, key), false);
  }
  assert.equal(matchesPortfolio({ ...state, activePair: undefined }, key), false);
  assert.equal(matchesPortfolio({ ...state, portfolio: undefined }, pairKey(PAIR_PRESETS[1])), true);
});

test('CrossEx 分组 KORU 查询和预览传完整双腿，保留原单组预览参数', () => {
  for (const pair of PAIR_PRESETS.slice(0, 2)) {
    const short = pair.legB.venue;
    const qs = new URL(STATE_PATH(short, false, pair, true), 'http://localhost').searchParams;
    assert.deepEqual(JSON.parse(qs.get('pair')), pair);
    assert.equal(qs.get('history'), '0');
    const draft = { ...DEFAULT_DRAFT, short, unit: 'quantity', qty: '1', timed: false };
    const market = { gate: pair.legA, short: pair.legB };
    assert.deepEqual(toPlan(draft, market, null, true).pair, pair);
    assert.equal(toPlan(draft, market, null).pair, undefined);
  }
});

test('Gate 普通 Maker 分批平仓默认说明重新开多，旧授权、不同账户和其他模式不扩大权限', () => {
  const plan = { action: 'close', mode: 'maker', short: 'BINANCE', qty: '20', slice: '10' };
  const job = { status: 'review', plan, validUntil: 20000, autoResume: { until: 20000 } };
  const mode = () => jobRecovery(job, 19999, true, 'account');
  assert.match(summary(plan), /规则明确拒单且零成交.*重新开多.*不计入已平股数/);
  assert.match(summary(plan, false, { recovery: mode() }), /只减仓平掉/);
  job.autoResume.restoreClose = { until: 20000, binding: 'account' };
  assert.equal(mode(), 'restore');
  assert.equal(jobRecovery(job, 19999, true, 'peer'), 'prior');
  assert.equal(jobRecovery(job, 20000, true, 'account'), 'none');
  job.autoResume.restoreClose.until--;
  assert.equal(mode(), 'prior');
  for (const patch of [{ mode: 'rpi' }, { mode: 'fok' }, { short: 'OKX' }, { slice: '20' }, { action: 'open' }]) {
    assert.doesNotMatch(summary({ ...plan, ...patch }), /重新开多/);
  }
});

test('CrossEx 通用分批本批残腿规则区分原授权、当前授权、已失效及只减平仓', () => {
  const portfolio = {};
  const pair = PAIR_PRESETS[0];
  const plan = { ...DEFAULT_DRAFT, pair, mode: 'maker', makerLeg: 'B', qty: '10', slice: '2' };
  const job = { plan, status: 'running', validUntil: 20000, autoResume: { generic: true, until: 20000 } };
  const mode = patch => jobRecovery({ ...job, ...patch }, 19999, false);
  assert.equal(mode({}), 'generic');
  assert.equal(mode({ autoResume: { until: 20000 } }), 'prior');
  assert.equal(mode({ plan: { ...plan, makerLeg: 'A' } }), 'prior');
  assert.equal(mode({ validUntil: 20001 }), 'none');
  assert.equal(mode({ stopRequested: true }), 'none');
  assert.equal(mode({ status: 'paused' }), 'none');
  assert.equal(jobRecovery({ ...job, status: 'review' }, 19999, true), 'generic');
  assert.equal(jobRecovery(job, 20000, false), 'none');
  const preview = summary(plan, false, { portfolio });
  assert.match(preview, /私有 WS.*确认撤单且零成交后，在 24 小时授权内持续追价/);
  assert.doesNotMatch(preview, /最多追价 8 次/);
  assert.match(summary(plan, false, { portfolio, job }), /核实零成交后最多追价 8 次/);
  const approved = { ...job, autoResume: { ...job.autoResume, continuousRepriceUntil: job.validUntil } };
  assert.match(summary(plan, false, { portfolio, job: approved }), /持续追价/);
  assert.match(summary(plan, false, { portfolio, job: { ...approved, validUntil: 20001 } }), /最多追价 8 次/);
  for (const patch of [{ mode: 'rpi' }, { action: 'close', mode: 'rpi' }, { slice: '10' }, { pair: PAIR_PRESETS[2] }]) {
    assert.match(summary({ ...plan, ...patch }, false, { portfolio }), /核实零成交后最多追价 8 次/);
  }
  assert.doesNotMatch(summary({ ...plan, makerLeg: 'A' }, false, { portfolio }), /持续追价/);
  assert.match(preview, /按原号核清本批实际成交.*优先补差.*至少 3 次.*至少 3 秒.*只减本批.*证据不全转人工/);
  assert.match(summary(plan, false, { portfolio, recovery: 'prior' }), /出现单腿时停下转人工/);
  assert.doesNotMatch(summary(plan, false, { portfolio, recovery: 'none' }), /补差|自动继续/);
  const close = summary({ ...plan, action: 'close' }, false, { portfolio });
  const pausedClose = { ...job, plan: { ...plan, action: 'close' }, status: 'paused', autoResume: undefined };
  assert.doesNotMatch(summary(pausedClose.plan, false, { portfolio, job: pausedClose }), /追价/);
  assert.match(close, /持续追价/);
  assert.doesNotMatch(close, /最多追价 8 次/);
  assert.match(close, /平仓补差只减仓/);
  assert.doesNotMatch(close, /优先补差/);
  for (const patch of [{ slice: '10' }, { pair: PAIR_PRESETS[2] }, { dividendMandate: {} }]) {
    assert.equal(mode({ plan: { ...plan, ...patch } }), 'none');
    assert.doesNotMatch(summary({ ...plan, ...patch }, false, { portfolio }), /优先补差/);
  }
  assert.doesNotMatch(summary({ ...plan, dividendMandate: {} }, false, { portfolio }), /追价/);
});

test('CrossEx 单批只减平仓按当次授权显示持续追价，不显示自动恢复或补差授权', () => {
  const plan = { ...DEFAULT_DRAFT, action: 'close', pair: PAIR_PRESETS[0], mode: 'maker', makerLeg: 'B', qty: '10', slice: '10' };
  const show = job => summary(plan, false, { portfolio: {}, job });
  const job = { plan, status: 'running', validUntil: 20000, singleCloseRepriceUntil: 20000 };
  for (const text of [show(), show(job)]) {
    assert.match(text, /在 24 小时授权内持续追价/);
    assert.doesNotMatch(text, /最多追价 8 次|自动继续|补差|重新开多/);
  }
  assert.match(show({ ...job, singleCloseRepriceUntil: undefined }), /最多追价 8 次/);
  assert.match(show({ ...job, validUntil: 20001 }), /最多追价 8 次/);
  assert.doesNotMatch(show({ ...job, status: 'paused' }), /持续追价/);
});

test('CrossEx 分组 KORU 只平本组已确认数量，拒绝残留的其他合约、实仓和错误归属', () => {
  const activePair = PAIR_PRESETS[0];
  const owned = { GATE: '3', BINANCE: '-3', OKX: '0' };
  const state = { activePair, portfolio: { pairs: [{ pair: PAIR_PRESETS[1], ownedA: '6' }] }, owned, account: { positions: owned } };
  const plan = { action: 'close', qty: '3', short: 'BINANCE' };
  assert.equal(ownershipError(state, plan), null);
  assert.match(ownershipError(state, { ...plan, qty: '3.1' }), /超出/);
  assert.match(ownershipError({ ...state, ownedPair: PAIR_PRESETS[1] }, plan), /归属/);
  assert.match(ownershipError({ ...state, ownedBySymbol: { [activePair.legA.symbol]: '1' } }, plan), /归属/);
  assert.match(ownershipError({ ...state, ownedBySymbol: { GATE_FUTURE_EWY_USDT: '0.01' } }, plan), /其他合约/);
  for (const symbol of ['GATE_FUTURE_EWY_USDT', activePair.legA.symbol]) {
    assert.match(ownershipError({ ...state, account: { positions: owned, positionsBySymbol: { [symbol]: '9' } } }, plan), /实仓/);
  }
});

test('组合未决保留提示，不把先前的核仓成功回执当成原因', () => {
  const row = { pair: PAIR_PRESETS[0], ownedA: '1', ownedB: '-1', reservedUsd: '0', pending: true };
  const matched = '实仓与账本一致';
  const historical = '上次核对时实仓与账本一致';
  for (const notice of [matched, historical, historical + '，原单待核', matched + '（存在残腿）', matched + '，仍待核对', '未核实：' + matched]) {
    const [item] = portfolioLists([{ ...row, notice }]).current;
    assert.equal(item.attention, true);
    assert.equal(item.issue, '未决');
    assert.equal(item.reason, notice === matched || notice === historical ? null : notice);
    assert.equal(item.row.notice, notice);
  }
});

test('组合列表按任务终态和精确归属分组，历史保留原行，不按进度和账户净仓隐藏', () => {
  const idle = { ownedA: '0.000', ownedB: '-0', reservedUsd: '0', job: null, saved: true };
  const active = ['running', 'paused', 'review'].map(status => ({ ...idle, job: { status, done: '1', plan: { qty: '1' } } }));
  const { current, history } = portfolioLists([idle, ...active]);
  assert.deepEqual(history, []);
  assert.deepEqual(current.map(item => item.job?.status), [undefined, 'running', 'paused', 'review']);
  assert.deepEqual(current.map(item => item.attention), [false, false, false, true]);
  for (const status of ['completed', 'stopped']) {
    const flat = { ...idle, job: { status } };
    const held = [{ ownedA: '0.00000000000001' }, { ownedB: '-12' }, { ownedA: '5', ownedB: '-5' }];
    const blocked = [{ pendingLeverage: true }, { pending: true }, { residual: true },
      ...['pending', 'ioc', 'pendingHedge', 'hedgeCheck'].map(key => ({ job: { status, [key]: {} } }))];
    const others = [{ dividendOwned: true }, { adl: true }, { rebalance: true }, { reservedUsd: '0.00001' }];
    const rows = [...held, ...blocked, ...others].map(patch => ({ ...flat, ...patch }));
    const result = portfolioLists([flat, ...rows, { ...flat, saved: false }]);
    assert.deepEqual(result.history, [flat, { ...flat, saved: false }]);
    assert.equal(result.history[0], flat);
    assert.equal(settledTask(flat.job), true);
    for (const patch of blocked.filter(patch => patch.job)) assert.equal(settledTask(patch.job), false);
    assert.equal(result.current.length, rows.length);
    result.current.forEach((item, index) => {
      assert.equal(item.row, rows[index]);
      assert.equal(item.row.job.status, status);
      assert.equal(item.job, null);
      assert.equal(item.held, index < held.length);
      assert.equal(item.attention, index >= held.length && index < held.length + blocked.length);
    });
  }
});

test('CrossEx 收藏组合只有空闲且空仓才可移除，过期或无时刻的价差不可用', () => {
  const row = { pair: PAIR_PRESETS[0], ownedA: '0', ownedB: '0', reservedUsd: '0', spreadBps: '0', at: 20000 };
  assert.equal(portfolioOccupied(row), false);
  assert.equal(portfolioOccupied({ ...row, job: { status: 'stopped' } }), false);
  for (const patch of [{ ownedA: '0.00001' }, { ownedB: '-5' }, { reservedUsd: '1' }, { adl: true }, { rebalance: true },
    { residual: true }, { pendingLeverage: true }, { pending: true }, { job: { status: 'completed', ioc: {} } }, { job: { status: 'stopped', pendingHedge: {} } },
    ...['running', 'paused', 'review'].map(status => ({ job: { status } }))]) {
    assert.equal(portfolioOccupied({ ...row, ...patch }), true);
  }
  assert.equal(portfolioQuote(row, 25999), 'fresh');
  assert.equal(portfolioQuote(row, 26000), 'stale');
  assert.equal(portfolioQuote(row, 18999), 'stale');
  assert.equal(portfolioQuote(row, 19000), 'fresh');
  assert.equal(portfolioQuote({ ...row, at: null }, 20000), 'missing');
  assert.equal(portfolioQuote({ ...row, spreadBps: null }, 20000), 'missing');
});

test('CrossEx 整户交接只展示给现场异常的多持仓组，复核期间不可换会话、绑定或异组版本', () => {
  const pairs = PAIR_PRESETS.slice(0, 2).map((pair, i) => ({
    key: pairKey(pair), pair, revision: i + 1, ownedA: '1', ownedB: '-1', reservedUsd: '0',
    job: { id: 'group-' + i, status: 'completed' },
  }));
  const state = { sessionScope: 's', bindingVersion: 'b', revision: 1, account: null, accountError: '实仓异常',
    portfolio: { version: 10, pairs }, activePair: pairs[0].pair };
  assert.ok(showAccountHandoff(state));
  assert.ok(sameHandoff(state, structuredClone(state)));
  assert.equal(handoffVersion(state), 10);
  const strict = { ...state, portfolio: { ...state.portfolio, handoffVersion: 0 } };
  assert.equal(handoffVersion(strict), 0);
  assert.equal(sameHandoff(strict, { ...strict, portfolio: { ...strict.portfolio, handoffVersion: 1 } }), false);
  const stopped = { ...pairs[0], pending: true, reservedUsd: '1', job: { status: 'review', stopRequested: true,
    plan: { short: 'BINANCE' }, pendingHedge: { gateFilled: '2' } } };
  const apply = patch => handoffReady({ ...state, portfolio: { pairs: [pairs[1], { ...stopped, job: { ...stopped.job, ...patch } }] } });
  assert.ok(apply({}));
  assert.equal(handoffReady({ ...state, portfolio: { pairs: [pairs[1], stopped] } }, pairs[1].key), false);
  for (const patch of [{ status: 'running' }, { stopRequested: false }, { autoResume: {} }, { ioc: {} }, { pending: {} }, { pendingHedge: null }]) {
    assert.equal(apply(patch), false);
  }
  const healthy = { ...state, accountError: null, account: { positions: { GATE: '1', BINANCE: '-1', OKX: '0' }, openOrders: [] } };
  assert.equal(showAccountHandoff(healthy), false);
  assert.equal(showAccountHandoff({ ...state, portfolio: { pairs: pairs.slice(1) } }), false);
  for (const patch of [{ pendingLeverage: true }, { pending: true }, { adl: true }, { rebalance: true },
    { job: { status: 'running' } }, { reservedUsd: '0.01' }]) {
    assert.equal(handoffReady({ ...state, portfolio: { pairs: [pairs[0], { ...pairs[1], ...patch }] } }), false);
  }
  for (const patch of [{ sessionScope: 's2' }, { bindingVersion: 'c' }, { revision: 3 },
    { portfolio: { version: 11, pairs } }, { portfolio: { version: 10, pairs: [pairs[0], { ...pairs[1], revision: 3 }] } }]) {
    assert.equal(sameHandoff(state, { ...state, ...patch }), false);
  }
});

test('CX-FLAT-HANDOFF 仅已核清的本组允许申请，旧版无标记、整户、有仓、同户未决、挂单或缺版本均禁用', () => {
  const [pair, peer] = PAIR_PRESETS;
  const key = pairKey(pair), job = { id: 'old', status: 'review', plan: { short: 'BINANCE', action: 'open' } };
  const row = { key, job, pair, pending: true, revision: 8, ownedA: '0', ownedB: '0', reservedUsd: '15' };
  const other = { ...row, pair: peer, key: pairKey(peer), pending: false, job: null, reservedUsd: '0' };
  const owned = { GATE: '0', BINANCE: '0', OKX: '0' };
  const state = { flatKoruHandoff: true, job, activePair: pair, revision: 8, owned,
    account: { openOrders: [], positions: owned }, portfolio: { handoffVersion: 10, pairs: [row, other] } };
  assert.ok(handoffReady(state, key));
  assert.equal(handoffReady(state), false);
  assert.equal(handoffReady(state, other.key), false);
  for (const patch of [{ flatKoruHandoff: undefined }, { pendingConflict: true }, { autoRecovering: true },
    { account: null }, { account: { ...state.account, openOrders: [{}] } }, { revision: 9 },
    { account: { ...state.account, positionsBySymbol: { BINANCE_FUTURE_ETH_USDT: '0.01' } } },
    { portfolio: { pairs: [row] } }, { job: { ...job, autoResume: {} } }]) {
    assert.equal(handoffReady({ ...state, ...patch }, key), false);
  }
  for (const patch of [{ pending: true }, { ownedB: '-1' }, { job: { status: 'review' } }, { adl: true }]) {
    const portfolio = { ...state.portfolio, pairs: [row, { ...other, ...patch }] };
    assert.equal(handoffReady({ ...state, portfolio }, key), false);
  }
});

test('CrossEx 分组快照缺失只凭本组冲突授权申请交接，仍需原号、期限和版本', () => {
  const state = { account: null, configured: true, accountError: '分组读取失败', portfolio: { pairs: [] },
    revision: 10, conflictUid: '31415', conflictHandoffAfter: 120000, iocConflict: true,
    job: { status: 'review', ioc: { text: 'cx-ioc' } } };
  assert.ok(canHandoffConflict(state, 120000));
  assert.equal(canHandoffConflict(state, 119999), false);
  for (const patch of [{ conflictUid: undefined }, { configured: false }, { portfolio: undefined }, { iocConflict: false },
    { revision: -1 }, { autoRecovering: true }, { job: null }, { account: { uid: '31415' } }]) {
    assert.equal(canHandoffConflict({ ...state, ...patch }, 120000), false);
  }
  const rebalance = { pending: { conflict: true, clientOrderId: 'cx-reb' } };
  assert.equal(canHandoffConflict({ ...state, rebalance }, 120000, true), false);
  assert.ok(canHandoffConflict({ ...state, job: null, rebalance }, 120000, true));
  assert.equal(canHandoffConflict({ ...state, job: null, rebalance }, 119999, true), false);
});

test('CrossEx 多组合拒绝只匹配 409 预设文案，不回显附加内容', () => {
  for (const text of Object.values(portfolioErrors)) {
    assert.equal(refusalHint(409, 'precondition_failed', text), text + '。');
    assert.equal(refusalHint(409, 'precondition_failed', text + ' unrelated'), undefined);
    assert.equal(refusalHint(403, 'precondition_failed', text), undefined);
  }
});

test('杠杆提示逐组合匹配完整合约，未决与任务只显示可信组合字段和原因', () => {
  const usdt = 'BYBIT_FUTURE_TRX_USDT', usdc = 'BYBIT_FUTURE_TRX_USDC';
  const pair = { ...PAIR_PRESETS[0], label: 'private label', ratio: '2.5', ratioMode: 'notional',
    legA: { venue: 'BYBIT', symbol: usdt, side: 'LONG' }, legB: { venue: 'OKX', symbol: 'OKX_FUTURE_TRX_USDT', side: 'SHORT' } };
  const owned = { GATE: '0', BINANCE: '0', OKX: '0' };
  const idle = { owned, activePair: pair };
  const plan = { pair, action: 'close' };
  const intent = { venue: 'BYBIT', symbol: usdt };
  for (const [patch, expected] of [
    [{ job: { plan, status: 'review', message: 'private reason' } }, '任务待核对'],
    [{ job: { plan, status: 'running' } }, '平仓任务执行中'],
    [{ job: { plan, pendingHedge: {} } }, '对冲尚未完成'],
    [{ job: { plan, ioc: intent } }, '委托未结清'],
    [{ inBatch: true }, '批次执行中'],
    [{ rebalance: { pending: { pair, intent } } }, '调仓委托未结清'],
    [{ adl: { incident: { status: 'checking', symbol: usdt } } }, 'ADL 减仓待核实'],
    [{ leverage: { ...intent, requestId: 'private number' } }, '杠杆变更待核实'],
    [{ ownedBySymbol: { [usdt]: '0.0001' } }, '持有该合约仓位'],
  ]) {
    const conflicts = leverageConflicts([{ ...idle, ...patch }]);
    assert.equal(conflicts[usdc], undefined);
    const [text] = conflicts[usdt];
    assert.equal(text, 'Bybit TRX/USDT 暂不能调杠杆，组合「Bybit TRX/USDT 多 + OKX TRX/USDT 空 · 名义 1:2.5」' + expected);
    assert.equal(refusalHint(409, 'precondition_failed', text), text + '。');
    for (const bad of [text + ' private', text.replace('Bybit', 'secret'), text.replace('TRX', 'TRX<script>')]) {
      assert.equal(refusalHint(409, 'precondition_failed', bad), undefined);
    }
    assert.equal(refusalHint(409, 'busy', text), undefined);
    assert.equal(refusalHint(403, 'precondition_failed', text), undefined);
  }
  assert.deepEqual(leverageConflicts([idle, { ...idle, job: { plan, status: 'stopped' } }]), {});
  const conflicts = leverageConflicts([{ ...idle, leverage: { venue: 'GATE' } }, { ...idle, ownedBySymbol: { [usdt]: '1' } },
    { ...idle, activePair: { ...pair, ratio: '3' }, job: { plan, status: 'paused' } }]);
  const now = 123456;
  const state = { revision: 2, leverageBlocked: null, leverageConflicts: conflicts, market: { gate: {}, short: {} },
    account: { uid: '1', at: now, positions: owned, leverage: { GATE: '5' }, openBlocked: pendingPeerLeverage,
      leverageBySymbol: { [usdc]: '5', [usdt]: '5' } } };
  assert.match(leverageDraft(state, 'GATE', '6', now).error, /Gate KORU.*杠杆变更待核实/);
  assert.match(leverageDraft(state, 'BYBIT', '6', now, usdt).error, /1:2.5.*持有该合约仓位；.*1:3.*任务已暂停/);
  assert.equal(leverageDraft(state, 'BYBIT', '6', now, usdc).request.symbol, usdc);
  assert.equal(canSettleLeverage({ ...state, pendingLeverage: { venue: 'GATE', requestedAt: 1 } }, now), true);
});

test('带仓调杠杆从两腿精确选取 KORU 行情，同交易所 EWY 不能替代，也保留真实保证金拦截', () => {
  const now = 123456;
  const quote = (venue, symbol, mark) => ({ venue, symbol, mark, markAt: now, ruleAt: now,
    rule: { tiers: [{ min: '0', max: '100000', leverage: '20' }] } });
  const koru = 'BINANCE_FUTURE_KORU_USDT';
  const gate = quote('BINANCE', koru, '100');
  const account = { uid: '1', at: now, positions: { GATE: '0', BINANCE: '-10', OKX: '0' },
    leverage: { BINANCE: '20' }, openBlocked: pendingPeerLeverage, available: '1000', risks: {} };
  for (const venue of ['GATE', 'BINANCE']) {
    const short = quote(venue, venue + '_FUTURE_EWY_USDT', '50');
    const state = { account, revision: 1, leverageBlocked: null, market: { gate, short } };
    const result = leverageDraft(state, 'BINANCE', '10', now, koru);
    assert.equal(result.error, null);
    assert.match(result.detail, /50 USDT/);
    assert.equal(result.request.expectedPosition, '-10');
    assert.match(leverageDraft({ ...state, account: { ...account, openBlocked: '维持保证金率不足' } },
      'BINANCE', '10', now, koru).error, /保证金率不足/);
  }
  const symbol = 'BYBIT_FUTURE_TRX_USDT';
  const state = { revision: 2, leverageBlocked: null, market: { gate: quote('BYBIT', symbol, '10'), short: gate },
    account: { ...account, available: '20', positionsBySymbol: { [symbol]: '10' }, leverageBySymbol: { [symbol]: '5' },
      assetPrices: { USDT: '1' } } };
  const change = () => leverageDraft(state, 'BYBIT', '2', now, symbol);
  assert.match(change().error, /可用保证金不足/);
  assert.equal(change().request, null);
  state.portfolio = { pairs: [{ pair: PAIR_PRESETS[1], reservedUsd: '30' }] };
  assert.match(change().error, /OKX KORU.*已预留保证金/);
  state.account.available = '30';
  assert.equal(change().request.symbol, symbol);
  state.account.openBlocked = '真实保证金保护';
  assert.equal(change().request, null);
  assert.match(change().error, /保证金率不足/);
});

test('Hyperliquid 主盘带仓调杠杆按目标 USDC 估值，缺价不可退回首档', () => {
  const symbol = 'HYPERLIQUID_FUTURE_PUMP_USDC', now = Date.now();
  const short = { symbol, venue: 'HYPERLIQUID', mark: '0.003', markAt: now,
    rule: { tiers: [{ min: '0', max: '1000000', leverage: '10' }] } };
  const state = { revision: 1, leverageBlocked: null, market: { gate: {}, short },
    account: { at: now, uid: '19', risks: {}, available: '1000', assetPrices: { USDC: '0.999' },
      positionsBySymbol: { [symbol]: '-10000' }, leverageBySymbol: { [symbol]: '5' } } };
  const change = () => leverageDraft(state, 'HYPERLIQUID', '2', now, symbol);
  assert.equal(change().request.symbol, symbol);
  assert.match(change().detail, /8.991 USD/);
  short.mark = null;
  assert.equal(change().request, null);
  short.mark = '0.003';
  state.account.assetPrices = {};
  assert.equal(change().request, null);
  assert.match(change().error, /USDC/);
});

test('工作台区分当前持仓与已完成任务，过期、共享或切组不套用整腿盈亏', () => {
  assert.deepEqual(parseRoute('#/crossex/detail'), { page: 'crossex' });
  assert.deepEqual(parseRoute('#/crossex'), { page: 'crossex' });
  const pair = PAIR_PRESETS[0];
  const a = pair.legA.symbol, b = pair.legB.symbol;
  const owned = { [a]: '172', [b]: '-172' };
  const account = { at: 12345, positionsBySymbol: owned, positionDetailsBySymbol: {
    [a]: { qty: '172', notional: '580.1', unrealizedPnl: '1.24' },
    [b]: { qty: '-172', notional: '-579.95', unrealizedPnl: '-1.98' },
  } };
  const state = { activePair: pair, account, ownedBySymbol: owned, owned: {}, market: { gate: {}, short: {} } };
  const row = { pair, key: pairKey(pair), ownedA: '172', ownedB: '-172', job: { status: 'completed' },
    reservedUsd: '0', holding: { at: account.at, fundingUsd: '3.0966' } };
  const [item] = portfolioLists([row]).current;
  const view = (s = state, now = account.at) => workbenchPosition(s, item, now, false);
  assert.equal(pairName(pair), 'KORU/USDT');
  assert.equal(itemStatus(item), '持仓中');
  assert.equal(item.job, null);
  assert.equal(view().status, '两腿已配平');
  assert.equal(view().funding, '3.0966');
  row.pnlUsd = '-0.74';
  const adjusted = view({ ...state, pnlCalibrations: { [a]: { status: 'adjusted', entryPrice: '3', unrealizedPnl: '2.65' } } });
  assert.equal(adjusted.pnl, '0.67');
  assert.equal(adjusted.pnlNote, '已校准');
  assert.equal(adjusted.legs[0].pnlNote, '已校准');
  const raw = view({ ...state, pnlCalibrations: { [a]: { status: 'unavailable' } } });
  assert.equal(raw.pnl, '-0.74');
  assert.equal(raw.pnlNote, '校准不可用');
  const partial = view({ ...state, account: { ...account, positionDetailsBySymbol: {} } });
  assert.equal(partial.pnl, '-0.74');
  assert.equal(partial.pnlNote, '组合记录');
  assert.deepEqual(view().legs.map(l => [l.notional, l.pnl]), [['580.1', '1.24'], ['579.95', '-1.98']]);
  for (const stale of [view(state, account.at + 6000), view({ ...state, activePair: PAIR_PRESETS[1] }),
    view({ ...state, ownedPair: PAIR_PRESETS[1] }),
    view({ ...state, account: { ...account, peerPositionsBySymbol: { [a]: '10' } } }),
    view({ ...state, account: { ...account, positionsBySymbol: { ...owned, [a]: '10' } } })]) {
    assert.notEqual(stale.status, '两腿已配平');
    assert.equal(stale.funding, undefined);
    assert.equal(stale.legs[0].pnl, null);
    assert.equal(stale.legs[0].notional, null);
  }
});

test('双腿持仓只使用本组成本参考，切组、快照过期、未决和账实不符时撤下，两腿标记价独立核算', () => {
  const pair = { legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' }, ratioMode: 'qty', ratio: '1' };
  const now = 100000, a = pair.legA.symbol, b = pair.legB.symbol;
  const owned = { [a]: '172', [b]: '-172' };
  const account = { at: now, positionsBySymbol: owned, peerPositionsBySymbol: { [a]: '56' },
    positionDetailsBySymbol: { [a]: { qty: '172', entryPrice: '9' }, [b]: { qty: '-172', entryPrice: '8' } } };
  const market = { gate: { ...pair.legA, mark: '3.5987', markAt: now }, short: { ...pair.legB, mark: '3.59401', markAt: now } };
  const state = { activePair: pair, account, ownedBySymbol: owned, owned: {}, market };
  const row = { pair, key: pairKey(pair), ownedA: '172', ownedB: '-172', reservedUsd: '0', entryBasis: null,
    entryBasisUnavailableReason: 'history-truncated', entryCostReference: {
      avgPriceA: '3.36', avgPriceB: '3.3684', spreadBps: '25', costAt: now - 1 } };
  const view = (s = state, r = row, at = now) => workbenchPosition(s, portfolioLists([r]).current[0], at, false);
  const marks = (pos, quotes = market) => positionMarks(pair, quotes, now, false, pos);
  assert.equal(entryBasisView(row, true).available, false, '组合对比不把成本参考当成实成');
  assert.equal(view().entry.costReference, true);
  assert.equal(view().entry.avgPairText, '3.36 / 3.3684');
  assert.equal(view().entry.spreadText, '+25 bp');
  assert.equal(marks(view()).spreadBps, '-13.03248395');
  assert.equal(view(state, { ...row, entryBasis: { avgPriceA: '3', avgPriceB: '3', spreadBps: '0' } }).entry.spreadText, '0 bp');
  for (const invalid of [view({ ...state, activePair: PAIR_PRESETS[0] }), view(state, row, now + 6000),
    view({ ...state, revision: 2 }, { ...row, revision: 3 }), view({ ...state, pendingConflict: true }),
    view(state, { ...row, pending: true }), view(state, { ...row, residual: true }),
    view({ ...state, account: { ...account, positionsBySymbol: { ...owned, [b]: '-171' } } })]) {
    assert.equal(invalid.entry.available, false);
    assert.equal(marks(invalid).spreadBps, undefined);
  }
  for (const noBasis of [view({ ...state, account: { ...account, at: now - 2 } }),
    view(state, { ...row, entryBasisUnavailableReason: 'repair-adjusted' }),
    view(state, { ...row, entryBasisUnavailableReason: 'missing-basis' })]) {
    assert.equal(noBasis.entry.avgPriceA, '—');
    assert.equal(marks(noBasis).spreadBps, '-13.03248395');
  }
  for (const invalid of [{ symbol: b }, { venue: 'GATE' }, { quoteCoin: 'USDC' }, { mark: 'bad' }, { mark: '0' },
    { markAt: now - 12000 }, { markAt: now + 1001 }, { halted: true }, { error: '不可用' },
    { bookSpec: { at: now, validAfter: now } }]) {
    const result = marks(view(), { ...market, gate: { ...market.gate, ...invalid } });
    assert.deepEqual(result.marks, [undefined, '3.59401']);
    assert.equal(result.spreadBps, undefined);
  }
  const skew = age => marks(view(), { ...market, gate: { ...market.gate, markAt: now - age } });
  assert.equal(skew(2000).spreadBps, '-13.03248395');
  assert.equal(skew(2001).spreadBps, undefined);
  assert.deepEqual(skew(2001).marks, ['3.5987', '3.59401']);
});

test('当前价差按真实多空方向与每币标记价比较，跨币、非等量及名义组合不拼价差', () => {
  const pair = { legA: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' }, ratioMode: 'qty', ratio: '0.001' };
  function spread(p, heldB = '1') {
    const market = { gate: { ...p.legA, mark: '0.00000808', markAt: 100 }, short: { ...p.legB, mark: '0.008', markAt: 100 } };
    const row = { pair: p, key: pairKey(p), ownedA: '-1000', ownedB: heldB, reservedUsd: '0' };
    const owned = { [p.legA.symbol]: row.ownedA, [p.legB.symbol]: heldB };
    const state = { activePair: p, market, owned: {}, ownedBySymbol: owned, account: { at: 100, positionsBySymbol: owned } };
    const pos = workbenchPosition(state, portfolioLists([row]).current[0], 100, false);
    return positionMarks(p, market, 100, false, pos).spreadBps;
  }
  assert.equal(spread(pair), '100.00000000');
  assert.equal(spread(pair, '1.000000000000000001'), undefined);
  assert.equal(spread({ ...pair, ratio: '1', ratioMode: 'notional' }, '1000'), undefined);
  const btc = { ...pair, ratio: '1', legA: { ...pair.legA, symbol: 'OKX_FUTURE_BTC_USDT' } };
  assert.equal(spread(btc, '1000'), undefined);
  assert.equal(spread({ ...btc, legB: { ...pair.legB, symbol: 'BINANCE_FUTURE_BTC_USDC' } }, '1000'), undefined);
  const edge = { ...pair, ratio: '1', legA: { venue: 'GATE', symbol: 'GATE_FUTURE_EDGE_USDT', side: 'SHORT' },
    legB: { ...pair.legB, symbol: 'BINANCE_FUTURE_EDGE_USDT' } };
  assert.equal(spread(edge, '1000'), undefined);
  const basis = { avgPriceA: '101', avgPriceB: '100', spreadBps: '100' };
  for (const source of [{ entryBasis: basis },
    { entryBasisUnavailableReason: 'history-truncated', entryCostReference: { ...basis, costAt: 100 } }]) {
    const entry = entryBasisView({ pair: edge, ownedA: '-1', ownedB: '1', ...source }, true, 100);
    assert.equal(entry.avgPairText, '101 / 100');
    assert.equal(entry.spreadText, '—');
  }
});

test('工作台数量配比按实仓精确核对，名义组合偏离、缺少或错组指标不宣称已配平', () => {
  const status = (pair, metrics) => {
    const owned = { [pair.legA.symbol]: '-10', [pair.legB.symbol]: '15' };
    const row = { pair, key: pairKey(pair), ownedA: '-10', ownedB: '15', reservedUsd: '0' };
    const state = { activePair: pair, account: { at: 100, positionsBySymbol: owned }, ownedBySymbol: owned, owned: {},
      market: { gate: {}, short: {} }, rebalance: { metrics } };
    return workbenchPosition(state, portfolioLists([row]).current[0], 100, false).status;
  };
  const pair = PAIR_PRESETS[2];
  const metrics = { pair, ready: true, needsRebalance: true, legAQty: '-10', legBQty: '15' };
  assert.equal(status(pair, metrics), '配比偏离');
  assert.equal(status(pair, null), '双腿持仓');
  assert.equal(status(pair, { ...metrics, ready: false }), '双腿持仓');
  assert.equal(status(pair, { ...metrics, pair: PAIR_PRESETS[3] }), '双腿持仓');
  assert.equal(status(pair, { ...metrics, legAQty: '-11' }), '双腿持仓');
  assert.equal(status({ ...pair, ratioMode: 'qty' }), '数量配比偏离');
  assert.equal(status({ ...pair, ratioMode: 'qty', ratio: '1.5' }), '两腿已配平');
});

test('工作台列表与行情图统一排除异标的及非等量比率，保留每个 PEPE 同单位价差', () => {
  const left = { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' };
  const right = { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' };
  const row = pair => ({ at: 5000, spreadBps: '17.33', pair });
  for (const pair of [{ legA: left, legB: right, ratioMode: 'qty', ratio: '1' }, { ...PAIR_PRESETS[0], ratio: '2' }]) {
    assert.equal(portfolioQuote(row(pair), 5000), 'missing');
    assert.equal(currentSpread(row(pair), 5000, false), null);
  }
  const pepe = { legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' }, ratioMode: 'qty', ratio: '1000' };
  assert.equal(portfolioQuote(row(pepe), 5000), 'fresh');
  assert.equal(currentSpread(row(pepe), 5000, false), '17.33');
  assert.equal(currentSpread(row(pepe), 11000, false), null);
});

function pepeMaker(makerLeg = 'B') {
  const pair = {
    legA: { venue: 'BINANCE', side: 'LONG', symbol: 'BINANCE_FUTURE_1000PEPE_USDT' },
    legB: { venue: 'OKX', side: 'SHORT', symbol: 'OKX_FUTURE_PEPE_USDT' },
    ratioMode: 'qty', ratio: '1000',
  };
  const now = 100000, owned = { GATE: '0', BINANCE: '0', OKX: '0' };
  const a = { venue: 'BINANCE', symbol: pair.legA.symbol, side: 'BUY', price: '0.0038512', qty: '50000' };
  const b = { venue: 'OKX', symbol: pair.legB.symbol, side: 'SELL', price: '0.000003852', qty: '50000000' };
  const pending = { text: 'cx-m-11111111-1111-4111-8111-111111111111', ...(makerLeg === 'A' ? a : b),
    orderType: 'LIMIT', tif: 'POC', reduceOnly: false };
  const job = { id: 'one', plan: { pair, mode: 'maker', makerLeg, action: 'open', short: 'OKX' }, status: 'running',
    updatedAt: now, validUntil: now + 60000, pending, message: '盘口变化，已核清撤单，等待重挂', lastOrders: [] };
  const row = { key: pairKey(pair), pair, ownedA: '2', ownedB: '-2000', job, pending: true, revision: 4, reservedUsd: '8' };
  const other = { ...row, pair: PAIR_PRESETS[0], key: pairKey(PAIR_PRESETS[0]) };
  const ownedBySymbol = { [pair.legA.symbol]: '2', [pair.legB.symbol]: '-2000' };
  const order = { ...pending, id: '123', filled: '0', terminal: false, status: 'OPEN', average: null, at: now };
  const account = { at: now, uid: '42', positions: owned, positionsBySymbol: ownedBySymbol, openOrders: [order] };
  const state = { activePair: pair, ownedPair: pair, job, owned, ownedBySymbol, revision: 4, account, market: { gate: {}, short: {} },
    portfolio: { pairs: [row, other] }, pendingId: '123', pendingFill: '0', pendingConflict: false, pendingPositive: false };
  return { pair, job, row, other, state, now, pending, account, order, ownedBySymbol, a, b };
}

test('组合挂单仅将本组同号、账实相符的正常 Maker 显示为在途，不能推断配平或放开占用', () => {
  const { pair, job, row, other, state, now, pending, account, order, ownedBySymbol } = pepeMaker();
  assert.ok(routineMaker(job, state, false, now));
  const [current, peer] = portfolioLists(state.portfolio.pairs, row).current;
  assert.equal(current.attention, false);
  assert.equal(itemStatus(current), '挂单在途');
  assert.equal(peer.attention, true);
  assert.equal(current.row.pending, true);
  assert.equal(portfolioOccupied(current.row), true);
  const position = workbenchPosition(state, current, now, false);
  assert.equal(position.confirmed, false);
  assert.equal(position.status, '挂单在途');
  const trade = { orderId: order.id, venue: pending.venue, symbol: pending.symbol, qty: '1' };
  assert.equal(routineMaker(job, { ...state, trades: [trade] }, false, now), false);
  assert.equal(routineMaker(job, { ...state, trades: [{ ...trade, symbol: 'OKX_FUTURE_MAGMA_USDT' }] }, false, now), true);
  assert.equal(routineMaker(job, { ...state, orders: [{ ...order, terminal: true }] }, false, now), false);
  assert.equal(routineMaker(job, { ...state, notice: '执行账本暂不可写' }, false, now), false);
  const unbalanced = { ...ownedBySymbol, [pair.legB.symbol]: '-1999' };
  assert.equal(routineMaker(job, { ...state, ownedBySymbol: unbalanced, account: { ...account, positionsBySymbol: unbalanced },
    portfolio: { pairs: [{ ...row, ownedB: '-1999' }] } }, false, now), false);
  for (const patch of [{ revision: 5 }, { residual: true }, { pendingLeverage: true }, { ownedB: '-2001' },
    { job: { ...job, id: 'two' } }, { job: { ...job, pending: { ...pending, text: 'cx-m-two' } } },
    { job: { ...job, status: 'paused' } }, { job: { ...job, pending: { ...pending, symbol: pair.legA.symbol } } }]) {
    assert.equal(routineMaker(job, { ...state, portfolio: { pairs: [{ ...row, ...patch }] } }, false, now), false);
  }
  for (const patch of [{ filled: '1' }, { terminal: true }, { text: 'cx-m-other' }, { id: '999' },
    { symbol: pair.legA.symbol }, { status: 'PARTIALLY_FILLED' }]) {
    assert.equal(routineMaker(job, { ...state, account: { ...account, openOrders: [{ ...order, ...patch }] } }, false, now), false);
  }
  for (const patch of [{ pendingPositive: true }, { pendingFill: '1' }, { pendingConflict: true }, { account: null },
    { pendingPositive: undefined }, { pendingConflict: undefined }, { autoRecovering: true },
    { activePair: other.pair }, { ownedPair: other.pair }, { rebalance: { pending: {} } },
    { adl: { incident: { status: 'checking' } } }, { historyError: '读取失败' }]) {
    assert.equal(routineMaker(job, { ...state, ...patch }, false, now), false);
  }
  for (const patch of [{ stopRequested: true }, { hedgeCheck: {} }, { genericRepair: { hedged: '1' } },
    { message: '委托回报冲突，请核对' }, { autoResume: { checkingConflict: true } }]) {
    const changed = { ...job, ...patch };
    assert.equal(routineMaker(changed, { ...state, job: changed, portfolio: { pairs: [{ ...row, job: changed }] } }, false, now), false);
  }
});

test('CX-FRESHNESS 请求耗时和服务端年龄各计一次，回拨、休眠与连续竞争不重置截止时间', () => {
  const { now, state, row } = pepeMaker();
  const fresh = { ...state, now, sessionScope: 'session', bindingVersion: 'binding',
    account: { ...state.account, at: now - 1300 } };
  const changing = '任务或账户正在变化，等待最新现场';
  const race = { ...fresh, account: null, accountError: changing, historyError: changing };
  let mono = 0, wall = 1_800_000_000_000;
  const clock = createReadClock(() => mono, () => wall);
  const started = clock();
  mono += 3200;
  wall += 3200;
  const first = accountWindow(null, fresh, row.key, started);
  const account = () => currentTaskAccount(fresh, now + (clock() - started));
  assert.equal(first.until - clock(), 1500);
  assert.equal(account(), fresh.account);
  const updating = accountWindow(first, race, row.key, clock());
  mono += 1499;
  wall -= 60000;
  assert.equal(updating.until - clock(), 1);
  assert.equal(account(), fresh.account);
  mono++;
  assert.equal(account(), null);
  assert.equal(accountWindow(updating, race, row.key, clock()).until, clock());
  const renewed = accountWindow(updating, { ...fresh, account: state.account }, row.key, clock());
  assert.equal(renewed.until - clock(), 6000);
  const other = accountWindow(updating, { ...race, bindingVersion: 'other' }, row.key, clock());
  assert.equal(other.until - clock(), 6000);
  const waiting = accountWindow(null, race, row.key, clock());
  wall += 6650; // 部分系统休眠期间 performance.now 不推进。
  assert.ok(accountWindow(waiting, race, row.key, clock()).until < clock());
  wall -= 6650;
  assert.ok(waiting.until < clock());
});

test('CX-RESUME-VIEW 仅同户同批且活单与零成交均核实的恢复提示可收起', () => {
  const message = '已恢复，将重新检查两腿';
  for (const mode of ['maker', 'rpi']) {
    const { job, state, row, account, order, now, pending } = pepeMaker();
    const batch = pending.text.slice(5);
    job.plan.mode = mode;
    if (mode === 'rpi') Object.assign(pending, { text: 'cx-r-' + batch, tif: 'RPI' });
    Object.assign(order, pending);
    job.message = message;
    job.genericRepair = { batch, binding: 'binding', pair: row.key, until: job.validUntil, hedged: '0', reduced: '0' };
    Object.assign(state, { now, bindingVersion: 'binding', sessionScope: 'a'.repeat(64), configured: true,
      historyLoaded: true, orders: [], trades: [] });
    const check = (expected, patch = {}, change = {}, at = now) => {
      const cur = { ...job, ...change };
      const view = { ...state, job: cur, portfolio: { pairs: [{ ...row, job: cur }] }, ...patch };
      const routine = routineMaker(cur, view, false, at);
      assert.equal(routine, expected, mode + ' ' + JSON.stringify({ patch, change, at }));
      assert.equal(taskMessage(cur, routine), expected ? null : cur.message);
      assert.equal(portfolioLists(view.portfolio.pairs, routine ? view.portfolio.pairs[0] : undefined).current[0].attention, !expected);
    };
    check(true);
    assert.equal(routineMaker(job, state, true, now), false);
    assert.equal(routineMaker(job, { ...state, portfolio: undefined }, false, now), false);
    check(false, {}, { message: message + '，另有委托待核' });
    check(false, {}, { message: '手动恢复完成，将重新检查两腿' });
    check(false, {}, {}, now + 6000);
    check(false, {}, { updatedAt: now - 45000 });
    for (const patch of [{ bindingVersion: 'changed' }, { configured: false }, { account: { ...account, uid: '' } },
      { pendingId: null }, { pendingFill: '1' }, { pendingPositive: true }, { pendingConflict: true },
      { account: { ...account, openOrders: [] } }, { historyLoaded: false }, { trades: [{ text: pending.text }] },
      { orders: undefined }, { trades: undefined }, { conflictUid: 'other' }, { bindingVersion: '' },
      { portfolio: { pairs: [{ ...row, job: { ...job, id: 'other' } }] } }]) check(false, patch);
    for (const change of [{ text: 'cx-m-other' }, { id: 'other' }, { filled: '1' }, { terminal: true },
      { status: 'UNKNOWN' }, { average: '1' }, { side: 'BUY' }, { rejection: '等待核对' },
      { executedAmount: '1' }, { at: now - 50000 }, { at: now + 6000 }, { at: undefined }]) {
      check(false, { account: { ...account, openOrders: [{ ...order, ...change }] } });
    }
    for (const change of [{ batch: 'other' }, { pair: 'other' }, { binding: 'other' }, { reduced: '1' }]) {
      check(false, {}, { genericRepair: { ...job.genericRepair, ...change } });
    }
    // 单批可以没有自动恢复记录，仍要凭当前活单和原号核实。
    check(true, {}, { genericRepair: undefined });
  }
});

test('CX-NEXT-MAKER PEPE 双向挂单在上批完成或核清撤余后进入下一批，拒绝、未知、冲突和过期仍警示', () => {
  for (const leg of ['A', 'B']) {
    const { job, row, state, now, pending, a, b } = pepeMaker(leg);
    const batch = '22222222-2222-4222-8222-222222222222';
    const maker = { ...pending, text: 'cx-m-' + batch, id: '121', at: now - 32000,
      filled: pending.qty, terminal: true, status: 'FILLED', average: pending.price };
    const other = leg === 'A' ? b : a;
    const hedge = { ...other, id: '122', at: now - 31000, text: 'cx-i-' + batch + '-0123456789abcdef', tif: 'IOC',
      filled: other.qty, reduceOnly: false, terminal: true, status: 'FILLED', average: other.price };
    const cancelled = { ...maker, status: 'CANCELLED', makerZero: 'cancel', filled: '0', average: null };
    const done = leg === 'A' ? '本批已完成（BN 1000PEPE 多 50000 / OKX PEPE 空 50000000），等待下一批'
      : '本批已完成（OKX PEPE 空 50000000 / BN 1000PEPE 多 50000），等待下一批';
    const cancel = (leg === 'A' ? 'BN 1000PEPE 多' : 'OKX PEPE 空') + ' 未成交（CANCELLED），等待下一批';
    job.batches = 1;
    job.done = row.ownedA = state.ownedBySymbol[a.symbol] = '50000';
    row.ownedB = state.ownedBySymbol[b.symbol] = '-50000000';
    job.nextAt = now - 120;
    job.genericRepair = { batch: pending.text.slice(5), hedged: '0', reduced: '0', beforeDone: job.done };
    const check = (message, lastOrders, expected, patch = {}) => {
      Object.assign(job, { message, lastOrders });
      const routine = routineMaker(job, { ...state, ...patch }, false, now);
      assert.equal(routine, expected, leg + ' ' + message + ' ' + JSON.stringify(patch));
      assert.equal(taskMessage(job, routine), expected ? null : message);
      assert.equal(portfolioLists([row], routine ? row : undefined).current[0].attention, !expected);
      assert.ok(row.pending && portfolioOccupied(row));
    };
    check(done, [hedge, maker], true);
    check(done, [{ ...hedge, orderType: 'MARKET', price: '' }, maker], true);
    check(cancel, [cancelled], true);
    check(done, [hedge, { ...maker, qty: String(Number(maker.qty) * 2), status: 'CANCELLED' }], true);
    check(done, [hedge, maker], false, { pendingId: null });
    check(done, [hedge, maker], false, { pendingId: maker.id });
    // CX-PRIOR-ID-TEST 排除当前挂单与整户历史的干扰，只让本次受理号与上批首腿终态发生冲突。
    const ledgerOnly = { account: { ...state.account, openOrders: [] }, orders: [], trades: [] };
    check(done, [hedge, maker], true, { ...ledgerOnly, pendingId: state.pendingId });
    check(done, [hedge, maker], false, { ...ledgerOnly, pendingId: maker.id });
    check(done, [hedge, maker], false, { pendingConflict: true });
    check(done, [hedge, maker], false, { pendingFill: '0.1' });
    check(done, [hedge, maker], false, { account: { ...state.account, at: now - 6000 } });
    check(cancel, [cancelled], false, { revision: row.revision + 1 });
    check(cancel, [{ ...cancelled, makerZero: undefined }], false);
    check(cancel, [{ ...cancelled, text: pending.text }], false);
    check(cancel, [{ ...cancelled, filled: '0.1' }], false);
    check(cancel.replace('CANCELLED', 'REJECT'), [{ ...cancelled, status: 'REJECT' }], false);
    check(cancel.replace('CANCELLED', 'UNKNOWN'), [cancelled], false);
    for (const message of [done + '，请核对', done.replace('多', '空'), done.replace('50000', '5e4'),
      done.replace('50000', '60000'), done.replace('50000', '0'), done.replace('BN ', 'Binance '), '上一批结果未知，等待下一批']) {
      check(message, [hedge, maker], false);
    }
    check(done, [], false);
    check(done, [{ ...hedge, status: 'REJECT' }, maker], false);
    check(done, [{ ...hedge, terminal: false }, maker], false);
    check(done, [{ ...hedge, text: hedge.text.replace(batch, pending.text.slice(5)) }, maker], false);
    job.genericRepair.batch = batch;
    check(done, [hedge, maker], false);
  }
});

test('CX-LEGACY-HISTORY 已解析旧 KORU 与 PEPE 同受理号不串单，客户号命中、身份缺失和活动单矛盾仍警示', () => {
  for (const leg of ['A', 'B']) {
    const { state, job, now, order } = pepeMaker(leg);
    const past = { venue: order.venue, id: order.id, text: 'koru-f-previous', status: 'FILLED', terminal: true,
      at: now - 10000, qty: '3', filled: '3', price: '10', average: '10', reduceOnly: false, side: 'BUY' };
    const trade = { id: '777', venue: past.venue, text: past.text, orderId: past.id, at: past.at, qty: '3', price: '10', side: 'BUY' };
    const routine = patch => routineMaker(job, { ...state, ...patch }, false, now);
    assert.equal(routine({ trades: [trade], orders: [past] }), true);
    for (const patch of [{ text: order.text }, { text: undefined }, { text: ' ' }, { venue: undefined }, { symbol: order.symbol }, { symbol: '' }]) {
      assert.equal(routine({ trades: [{ ...trade, ...patch }] }), false);
      assert.equal(routine({ orders: [{ ...past, ...patch }] }), false);
    }
    assert.equal(routine({ account: { ...state.account, openOrders: [past] } }), false);
    assert.equal(routine({ orders: [{ ...past, text: order.text, symbol: 'GATE_FUTURE_KORU_USDT' }] }), false);
  }
  const { state, job, now } = pepeMaker();
  const other = { ...job, plan: { ...job.plan, pair: PAIR_PRESETS[0] },
    pending: { ...job.pending, venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT' } };
  const old = { orderId: state.pendingId, venue: 'BINANCE', text: 'koru-f-previous' };
  const single = { ...state, portfolio: undefined, account: { ...state.account, openOrders: [] }, trades: [old] };
  assert.equal(routineMaker(other, { ...single, trades: [] }, false, now), true);
  assert.equal(routineMaker(other, single, false, now), false);
  const pair = { ...job.plan.pair, legB: { ...job.plan.pair.legB, venue: 'BYBIT', symbol: 'BYBIT_FUTURE_PEPE_USDT' } };
  const nonLegacy = { ...job, plan: { ...job.plan, pair }, pending: { ...job.pending, venue: 'BYBIT', symbol: pair.legB.symbol } };
  assert.equal(routineMaker(nonLegacy, { ...single, trades: [] }, false, now), true);
  assert.equal(routineMaker(nonLegacy, { ...single, trades: [{ ...old, venue: 'BYBIT' }] }, false, now), false);
});
