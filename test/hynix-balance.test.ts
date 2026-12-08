// SK hynix leg balance (docs/hynix.md section 7): the notional gap of the two legs, its level against the settings and
// the one order that levels it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContractError } from '../src/contracts.ts';
import { DEFAULT_BALANCE_SETTINGS, balanceLevel, baseToContracts, offsetCrossVenuePositions, pairBalance, parseBalanceAlert, parseBalanceSettings, parseBalanceSettingsPatch, parseBalanceThresholds, rebalanceOrder, rebalanceStillFits, type HeldContract, type PairBalance } from '../src/hynix/balance.ts';

const adr = (long: string, short: string, price = '125.74'): HeldContract => ({ symbol: 'SKHYUSDT', long, short, price, contractSize: '1' });
const ordinary = (long: string, short: string, price = '843.6'): HeldContract => ({ symbol: 'SKHYNIXUSDT', long, short, price, contractSize: '1' });
const RULES = { SKHYUSDT: { contractSize: '1', quantityStep: '0.01', minQuantity: '0.01' }, SKHYNIXUSDT: { contractSize: '1', quantityStep: '0.001', minQuantity: '0.001' } };
const paired = (value: PairBalance) => { assert.equal(value.status, 'paired'); return value as Extract<PairBalance, { status: 'paired' }>; };

test('两腿名义：差额按较大一腿计百分比；空头较大时净空，减仓减空头腿、加仓加多头腿，数量向下取整不越过平衡点', () => {
  // Long 61.5 ordinary at 843.6 = 51881.4; short 430.28 ADR at 125.74 = 54103.4072.
  const balance = paired(pairBalance(adr('0', '430.28'), ordinary('61.5', '0')));
  assert.equal(balance.long.notional, '51881.4');
  assert.equal(balance.short.notional, '54103.4072');
  assert.equal(balance.gap, '2222.0072');
  assert.equal(balance.netSide, 'short');
  assert.equal(balance.percent.slice(0, 6), '4.1069');
  assert.equal(balanceLevel(balance, DEFAULT_BALANCE_SETTINGS), 'rebalance');
  assert.equal(balanceLevel(balance, { ...DEFAULT_BALANCE_SETTINGS, hardPercent: '4' }), 'hard');
  assert.equal(balanceLevel(balance, { ...DEFAULT_BALANCE_SETTINGS, rebalancePercent: '4.2' }), 'ok');
  assert.equal(balanceLevel(balance, { ...DEFAULT_BALANCE_SETTINGS, minGapUsdt: '3000' }), 'ok');
  // 2222.0072 ÷ 125.74 = 17.671…: 17.67 ADR closes of the short; ÷ 843.6 = 2.6339…: 2.633 ordinary more of the long.
  assert.deepEqual(rebalanceOrder(balance, 'reduce', RULES), { symbol: 'SKHYUSDT', side: 'short', action: 'close', quantity: '17.67' });
  assert.deepEqual(rebalanceOrder(balance, 'add', RULES), { symbol: 'SKHYNIXUSDT', side: 'long', action: 'open', quantity: '2.633' });
  // Neither order crosses the balance point at these prices.
  assert.ok(17.67 * 125.74 <= 2222.0072 && 2.633 * 843.6 <= 2222.0072);
});

test('两腿名义：多头较大时净多；合约乘数计入名义；相等时无需调平；差额不足最小下单量时说明原因', () => {
  const balance = paired(pairBalance(adr('100', '0', '40'), { ...ordinary('0', '0.9', '400'), contractSize: '10' }));
  assert.deepEqual([balance.long.notional, balance.short.notional, balance.gap, balance.netSide, balance.percent], ['4000', '3600', '400', 'long', '10']);
  assert.deepEqual(rebalanceOrder(balance, 'reduce', RULES), { symbol: 'SKHYUSDT', side: 'long', action: 'close', quantity: '10' });
  assert.deepEqual(rebalanceOrder(balance, 'add', { ...RULES, SKHYNIXUSDT: { contractSize: '10', quantityStep: '0.001', minQuantity: '0.001' } }), { symbol: 'SKHYNIXUSDT', side: 'short', action: 'open', quantity: '0.1' });
  const level = paired(pairBalance(adr('10', '0', '40'), ordinary('0', '1', '400')));
  assert.deepEqual([level.gap, level.netSide, level.percent], ['0', null, '0']);
  assert.deepEqual(rebalanceOrder(level, 'reduce', RULES), { error: '两腿名义金额已相等，无需调平' });
  const small = paired(pairBalance(adr('10', '0', '40'), ordinary('0', '1', '399.9')));
  assert.match((rebalanceOrder(small, 'reduce', { ...RULES, SKHYUSDT: { contractSize: '1', quantityStep: '0.01', minQuantity: '1' } }) as { error: string }).error, /不足 SKHYUSDT 最小下单量 1/);
  assert.equal(balanceLevel(small, DEFAULT_BALANCE_SETTINGS), 'ok');
});

test('两腿名义：没有持仓、单腿、同向、同一合约双向都不算成对；不成对按硬上限处理', () => {
  assert.deepEqual(pairBalance(adr('0', '0'), ordinary('0', '0')), { status: 'none' });
  assert.equal(balanceLevel({ status: 'none' }, DEFAULT_BALANCE_SETTINGS), 'ok');
  const single = pairBalance(adr('0', '430.28'), ordinary('0', '0'));
  assert.equal(single.status, 'unpaired');
  assert.match((single as { reason: string }).reason, /只有单腿/);
  assert.equal(balanceLevel(single, DEFAULT_BALANCE_SETTINGS), 'hard');
  assert.match((pairBalance(adr('0', '430.28'), ordinary('0', '61.5')) as { reason: string }).reason, /方向相同/);
  assert.match((pairBalance(adr('1', '430.28'), ordinary('61.5', '0')) as { reason: string }).reason, /同时持有多头与空头/);
});

test('平衡设置：调平线 0.1 起且低于硬上限，硬上限不超过 50，最小差额 0–100000，最多两位小数，不收多余字段；补丁支持单改阈值、单改开关或全量', () => {
  assert.deepEqual(parseBalanceThresholds({ rebalancePercent: '2.0', hardPercent: '5', minGapUsdt: '50.50' }), { rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50.5' });
  assert.deepEqual(parseBalanceSettings({ rebalancePercent: '2.0', hardPercent: '5', minGapUsdt: '50.50' }), { rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50.5', alertEnabled: true });
  assert.deepEqual(parseBalanceSettings({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50', alertEnabled: false }), { rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50', alertEnabled: false });
  assert.equal(parseBalanceAlert({ enabled: true }), true);
  assert.equal(parseBalanceAlert({ enabled: false }), false);
  assert.deepEqual(parseBalanceSettingsPatch({ alertEnabled: false }), { alertEnabled: false });
  assert.deepEqual(parseBalanceSettingsPatch({ rebalancePercent: '2.0', hardPercent: '5', minGapUsdt: '50.50' }), { thresholds: { rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50.5' } });
  assert.deepEqual(parseBalanceSettingsPatch({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50', alertEnabled: false }), { thresholds: { rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50' }, alertEnabled: false });

  const refused = (value: unknown) => assert.throws(() => parseBalanceSettings(value), (error: unknown) => error instanceof ContractError);
  refused({ rebalancePercent: '0.05', hardPercent: '5', minGapUsdt: '50' });
  refused({ rebalancePercent: '5', hardPercent: '5', minGapUsdt: '50' });
  refused({ rebalancePercent: '2', hardPercent: '50.01', minGapUsdt: '50' });
  refused({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '100000.01' });
  refused({ rebalancePercent: '2.001', hardPercent: '5', minGapUsdt: '50' });
  refused({ rebalancePercent: 2, hardPercent: '5', minGapUsdt: '50' });
  refused({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '-1' });
  refused({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50', extra: 1 });
  refused({ rebalancePercent: '2', hardPercent: '5' });
  refused({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50', alertEnabled: 'false' });

  const refusedPatch = (value: unknown, codeName: string) => assert.throws(() => parseBalanceSettingsPatch(value), (error: unknown) => error instanceof ContractError && error.code === codeName);
  refusedPatch({}, 'missing_field');
  refusedPatch({ rebalancePercent: '2', alertEnabled: false }, 'missing_field');
  refusedPatch({ alertEnabled: 'no' }, 'invalid_value');
  refusedPatch({ alertEnabled: null }, 'invalid_value');
  refusedPatch({ alertEnabled: false, extra: 1 }, 'unknown_field');
  refusedPatch(null, 'invalid_shape');
  assert.throws(() => parseBalanceAlert({ enabled: 1 }), (error: unknown) => error instanceof ContractError && error.code === 'invalid_value');
  assert.throws(() => parseBalanceAlert({}), (error: unknown) => error instanceof ContractError && error.code === 'missing_field');
});

test('发送前复核：确认张数的名义不超过当前差额 1.5 倍且合约、方向仍对得上时才算相容', () => {
  // 4000 against 3600: gap 400, so 600 of notional is the limit on either leg.
  for (const [net, other] of [['short', 'long'], ['long', 'short']] as const) {
    const balance = pairBalance(net === 'short' ? adr('0', '100', '40') : adr('100', '0', '40'), net === 'short' ? ordinary('9', '0', '400') : ordinary('0', '9', '400'));
    const fits = (method: 'reduce' | 'add', symbol: string, side: 'long' | 'short', quantity: string) => rebalanceStillFits(balance, method, { symbol, side, quantity }, '1');
    assert.deepEqual([fits('reduce', 'SKHYUSDT', net, '10'), fits('reduce', 'SKHYUSDT', net, '15'), fits('reduce', 'SKHYUSDT', net, '15.01')], [true, true, false], net);
    assert.deepEqual([fits('add', 'SKHYNIXUSDT', other, '1'), fits('add', 'SKHYNIXUSDT', other, '1.5'), fits('add', 'SKHYNIXUSDT', other, '1.501')], [true, true, false], net);
    // The method now points at the other contract or the other side: the net direction changed since the preview.
    assert.deepEqual([fits('reduce', 'SKHYNIXUSDT', other, '0.1'), fits('add', 'SKHYUSDT', net, '1'), fits('reduce', 'SKHYUSDT', other, '1'), fits('add', 'SKHYNIXUSDT', net, '0.1')], [false, false, false, false], net);
  }
  // The contract size counts: 0.15 × 10 × 400 = 600.
  const sized = pairBalance(adr('100', '0', '40'), { ...ordinary('0', '0.9', '400'), contractSize: '10' });
  assert.deepEqual(['0.15', '0.151'].map(quantity => rebalanceStillFits(sized, 'add', { symbol: 'SKHYNIXUSDT', side: 'short', quantity }, '10')), [true, false]);
  const order = { symbol: 'SKHYUSDT', side: 'long', quantity: '0.01' } as const;
  assert.equal(rebalanceStillFits(pairBalance(adr('10', '0', '40'), ordinary('0', '1', '400')), 'reduce', order, '1'), false);
  assert.equal(rebalanceStillFits(pairBalance(adr('0', '0'), ordinary('0', '0')), 'reduce', order, '1'), false);
  assert.equal(rebalanceStillFits(pairBalance(adr('10', '0', '40'), ordinary('0', '0')), 'reduce', order, '1'), false);
});

test('跨所同合约抵扣：纯跨所全额/部分抵扣、不同合约乘数换算、四腿同所保护、Stage 1 优先、混合持仓与原油双合约通用', () => {
  const HYNIX = ['SKHYUSDT', 'SKHYNIXUSDT'] as const;
  // Pure cross-venue hedge (screenshot scenario): Binance long 150 ADR vs Variational short 150 ADR -> both 0 residual.
  const pure = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '150', short: '0' }, SKHYNIXUSDT: { long: '0', short: '0' } } },
    { venue: 'variational', holdings: { SKHYUSDT: { long: '0', short: '150' } } },
  ]);
  assert.deepEqual(pure[0]!.residual.SKHYUSDT, { long: '0', short: '0' });
  assert.deepEqual(pure[0]!.offsets, [{ symbol: 'SKHYUSDT', side: 'long', baseQuantity: '150', counterparty: 'variational' }]);
  assert.deepEqual(pure[1]!.residual.SKHYUSDT, { long: '0', short: '0' });

  // Partial cross-venue hedge: Binance long 150 vs Bybit short 100 -> Binance keeps long 50 residual.
  const partial = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '150', short: '0' } } },
    { venue: 'bybit', holdings: { SKHYUSDT: { long: '0', short: '100' } } },
  ]);
  assert.deepEqual(partial[0]!.residual.SKHYUSDT, { long: '50', short: '0' });
  assert.deepEqual(partial[0]!.offsets, [{ symbol: 'SKHYUSDT', side: 'long', baseQuantity: '100', counterparty: 'bybit' }]);
  assert.deepEqual(partial[1]!.residual.SKHYUSDT, { long: '0', short: '0' });

  // Contract size conversion (e.g. OKX contractSize = 0.1: 1500 contracts = 150 base units against Binance 150 contracts).
  assert.equal(baseToContracts('150', '0.1'), '1500');
  assert.equal(baseToContracts('150', '1'), '150');
  assert.equal(baseToContracts('0', '0.1'), '0');

  // Four-leg same-venue pairs on Binance and Bybit NEVER cross-net against each other.
  const fourLeg = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '100', short: '0' }, SKHYNIXUSDT: { long: '0', short: '10' } } },
    { venue: 'bybit', holdings: { SKHYUSDT: { long: '0', short: '100' }, SKHYNIXUSDT: { long: '10', short: '0' } } },
  ]);
  assert.deepEqual([fourLeg[0]!.sameVenuePaired, fourLeg[1]!.sameVenuePaired], [true, true]);
  assert.deepEqual(fourLeg[0]!.offsets, []);
  assert.deepEqual(fourLeg[1]!.offsets, []);
  assert.deepEqual(fourLeg[0]!.residual.SKHYUSDT, { long: '100', short: '0' });
  assert.deepEqual(fourLeg[1]!.residual.SKHYUSDT, { long: '0', short: '100' });

  // Stage 1 priority: Bybit <-> Variational unpaired cross hedge resolves first and does not touch Binance same-venue pair.
  const staged = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '0', short: '10' }, SKHYNIXUSDT: { long: '1', short: '0' } } },
    { venue: 'bybit', holdings: { SKHYUSDT: { long: '150', short: '0' } } },
    { venue: 'variational', holdings: { SKHYUSDT: { long: '0', short: '150' } } },
  ]);
  assert.deepEqual(staged[0]!.offsets, []);
  assert.deepEqual(staged[0]!.residual.SKHYUSDT, { long: '0', short: '10' });
  assert.deepEqual(staged[1]!.residual.SKHYUSDT, { long: '0', short: '0' });
  assert.deepEqual(staged[2]!.residual.SKHYUSDT, { long: '0', short: '0' });

  // Stage 2 mixed holdings: Binance same-venue (short 10 ADR / long 1 ordinary) + cross-venue (short 150 ADR) vs Variational long 150 ADR.
  const mixed = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '0', short: '160' }, SKHYNIXUSDT: { long: '1', short: '0' } } },
    { venue: 'variational', holdings: { SKHYUSDT: { long: '150', short: '0' } } },
  ]);
  assert.deepEqual(mixed[0]!.residual.SKHYUSDT, { long: '0', short: '10' });
  assert.deepEqual(mixed[0]!.residual.SKHYNIXUSDT, { long: '1', short: '0' });
  assert.deepEqual(mixed[0]!.offsets, [{ symbol: 'SKHYUSDT', side: 'short', baseQuantity: '150', counterparty: 'variational' }]);

  // Hedge-mode dual-sided on Binance (+150 ADR, -10 ADR, +1 ordinary) vs Variational -150 ADR -> Stage 1 leaves -10 ADR / +1 ordinary (recomputed sameVenuePaired = true).
  const hedgeMode = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '150', short: '10' }, SKHYNIXUSDT: { long: '1', short: '0' } } },
    { venue: 'variational', holdings: { SKHYUSDT: { long: '0', short: '150' } } },
  ]);
  assert.equal(hedgeMode[0]!.sameVenuePaired, true);
  assert.deepEqual(hedgeMode[0]!.residual.SKHYUSDT, { long: '0', short: '10' });
  assert.deepEqual(hedgeMode[0]!.residual.SKHYNIXUSDT, { long: '1', short: '0' });
  assert.deepEqual(hedgeMode[0]!.offsets, [{ symbol: 'SKHYUSDT', side: 'long', baseQuantity: '150', counterparty: 'variational' }]);

  // Hedge-mode + four-leg coexistence (dual-sided on SKHYUSDT): Stage 1 nets Binance vs Variational, recomputes Binance as sameVenuePaired, so Stage 2 must NOT touch Bybit's four-leg pair.
  const hedgePlusFourAdr = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '10', short: '150' }, SKHYNIXUSDT: { long: '0', short: '1' } } },
    { venue: 'bybit', holdings: { SKHYUSDT: { long: '0', short: '20' }, SKHYNIXUSDT: { long: '2', short: '0' } } },
    { venue: 'variational', holdings: { SKHYUSDT: { long: '150', short: '0' } } },
  ]);
  assert.equal(hedgePlusFourAdr[0]!.sameVenuePaired, true);
  assert.deepEqual(hedgePlusFourAdr[0]!.residual, { SKHYUSDT: { long: '10', short: '0' }, SKHYNIXUSDT: { long: '0', short: '1' } });
  assert.deepEqual(hedgePlusFourAdr[0]!.offsets, [{ symbol: 'SKHYUSDT', side: 'short', baseQuantity: '150', counterparty: 'variational' }]);
  assert.deepEqual(hedgePlusFourAdr[1]!.offsets, []);
  assert.deepEqual(hedgePlusFourAdr[1]!.residual, { SKHYUSDT: { long: '0', short: '20' }, SKHYNIXUSDT: { long: '2', short: '0' } });

  // Hedge-mode + four-leg coexistence (dual-sided on second symbol SKHYNIXUSDT): Stage 1 runs across ALL symbols before Stage 2 runs on ANY symbol.
  const hedgePlusFourOrd = offsetCrossVenuePositions(HYNIX, [
    { venue: 'binance', holdings: { SKHYUSDT: { long: '10', short: '0' }, SKHYNIXUSDT: { long: '15', short: '1' } } },
    { venue: 'bybit', holdings: { SKHYUSDT: { long: '0', short: '20' }, SKHYNIXUSDT: { long: '2', short: '0' } } },
    { venue: 'variational', holdings: { SKHYNIXUSDT: { long: '0', short: '15' } } },
  ]);
  assert.equal(hedgePlusFourOrd[0]!.sameVenuePaired, true);
  assert.deepEqual(hedgePlusFourOrd[0]!.residual, { SKHYUSDT: { long: '10', short: '0' }, SKHYNIXUSDT: { long: '0', short: '1' } });
  assert.deepEqual(hedgePlusFourOrd[0]!.offsets, [{ symbol: 'SKHYNIXUSDT', side: 'long', baseQuantity: '15', counterparty: 'variational' }]);
  assert.deepEqual(hedgePlusFourOrd[1]!.offsets, []);
  assert.deepEqual(hedgePlusFourOrd[1]!.residual, { SKHYUSDT: { long: '0', short: '20' }, SKHYNIXUSDT: { long: '2', short: '0' } });

  // Generic contract pair compatibility: Oil [CLUSDT, BZUSDT] cross-venue netting works with the same pure function.
  const oil = offsetCrossVenuePositions(['CLUSDT', 'BZUSDT'], [
    { venue: 'binance', holdings: { CLUSDT: { long: '20', short: '0' }, BZUSDT: { long: '0', short: '0' } } },
    { venue: 'bybit', holdings: { CLUSDT: { long: '0', short: '20' }, BZUSDT: { long: '0', short: '0' } } },
  ]);
  assert.deepEqual(oil[0]!.residual.CLUSDT, { long: '0', short: '0' });
  assert.deepEqual(oil[0]!.offsets, [{ symbol: 'CLUSDT', side: 'long', baseQuantity: '20', counterparty: 'bybit' }]);
});
