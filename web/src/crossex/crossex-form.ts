import { currentAsterQuote } from '../../../src/crossex/aster-rules.ts';
import { pepeOpeningIssue } from '../../../src/crossex/pepe.ts';
import { EXIT_FUNDING_UNAVAILABLE, parseExit } from '../../../src/crossex/exit-conditions.ts';
import { koreaFields, parseKoreaRules } from '../../../src/crossex/korea.ts';
import { portfolioErrors } from '../../../src/crossex/portfolio-policy.ts';
import { legLeverageLimit, pairLeverageErrors } from '../../../src/crossex/pair-leverage.ts';
import { isLeverageConflict, leverageReserveConflict, pendingPeerLeverage } from '../../../src/crossex/leverage-conflicts.ts';
import type { Account, AdlRank, BalanceStrategy, HedgeOrderType, HistoryTruncatedReason, HistoryVenueFilter, HistoryView, Job, LegacyVenue, MakerLeg, OrderType, PairConfig, Plan, PortfolioRow, PositionDetail, PositionPnlCalibration, Preview, RebalanceConfig, ShortVenue, State, Venue } from '../../../src/crossex/types.ts';
import type { Quote } from '../../../src/crossex/market.ts';
import { isFokMode, isGenericLimitIoc, isJobFok, isMakerMode, isTradingVenue, LEGACY_VENUES, MAKER_MODES, makerQueueWaitMs, REST_FUNDING_MAX_AGE_MS, usesMarketHedge, usesQueuePricing } from '../../../src/crossex/types.ts';
import type { CostUnavailableReason, FeeSummary, UnmatchedReason } from '../../../src/crossex/history.ts';
import { computeLegBTargetQty, D, estimatePairBatchUsd, pairStep, pickTierForNotional, qtyForPairAmount } from '../../../src/crossex/pair-pricing.ts';
import {
  accountDetailFor, accountLevFor, accountMaxLevFor, accountPosFor, accountRisksFor,
  baseCoinOf, canAutoResume, canRepriceContinuously, canRestoreClose, canUseGenericMarketHedge, closeRestoreGrant, formatLegShort, formatPairLabel, fxRateForCoin, hasContinuousReprice, isLegacyExecution, isLegacyKoruPair, isLegacyVenue,
  hasLimitOnlyLeg, isTradingSymbol, pairKey, pairModeIssue, koreaPair, isTradingPair, legacyKoruPair, legacyKoruSymbol, ownedSymbolMap, PAIR_PRESETS, parseSymbolInfo, quoteCoinOf, READ_ONLY_MARKET,
  REBALANCE_LIMITS, residualInfoForPair, resolveMakerLeg, resolvePair, resolveRoleSpecs, samePair, signedFactor, supportsMinSpread, usesAnyMarketHedge, usesGenericMarketHedge, VENUE_NAME as VENUE, VENUE_SHORT_NAME,
} from '../../../src/crossex/pair.ts';
import { computePricing, evaluatePricing, leverageCheck, positionIM, qtyForAmount, type Pricing, type PricingBase } from '../../../src/crossex/pricing.ts';
export { estimatePairBatchUsd };
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatGroupedDecimalFast } from '../shared/fast-format.ts';

export { VENUE };
export const LEGACY_VENUE_LIST: readonly LegacyVenue[] = LEGACY_VENUES;
export const STATE_PATH = (short: ShortVenue, history = true, pair?: PairConfig, explicitPair = false) => {
  const qs = new URLSearchParams({ short });
  if (!history) qs.set('history', '0');
  if (pair) {
    const active = isLegacyKoruPair(pair) ? legacyKoruPair(short) : pair;
    const preset = PAIR_PRESETS.find(p => samePair(p, active));
    qs.set('pair', preset && !explicitPair ? preset.id : JSON.stringify(active));
  }
  return '/api/crossex/state?' + qs.toString();
};

// Exact matches only. A proxy's response may contain reflected input. Keep only our own hint
// until submitDomainTrade resolves this specific original as rejected.
const refusalHints = new Map([
  ...[
    ...Object.values(pairLeverageErrors),
    '除息实仓不能与普通任务混合开仓', '除息服务不可用', '除息任务归属已变化', '净值配平仅能由除息计划授权', '收盘配平授权或时段失效',
    '跨币挂单缺少 USDC 或 USDT 折 USD 实时估值，请刷新账户后重新预览',
    'Hyperliquid 不支持双 FOK，请使用 Maker + IOC', 'Hyperliquid 不支持 RPI 挂单，请使用普通 Maker 或切换至支持 RPI 的挂单腿',
    'Hyperliquid 主盘交易规格不可用', 'Hyperliquid 限价或数量超出合约规格',
    'Hyperliquid 超过单笔限价委托金额上限', 'Hyperliquid 低于开仓最低名义额',
    'Aster 不支持双 FOK，请使用 Maker + IOC', 'Aster 不支持 RPI 挂单，请使用普通 Maker 或切换至支持 RPI 的挂单腿',
    'Aster 交易规格不可用', 'Aster 限价或数量超出合约规格', 'Aster 低于开仓最低名义额', 'Aster 委托价超出标记价保护范围',
    'Lighter 下单请求额度不足，请等待额度恢复后重新核对',
    'Lighter 不支持双 FOK，请使用 Maker + IOC', 'Lighter 不支持 RPI 挂单，请使用普通 Maker 或切换至支持 RPI 的挂单腿',
    'Lighter 低于开仓最低名义额', 'Lighter 单笔限额不可用', 'Lighter 当前仅允许减仓', 'Lighter 限价或数量超出合约规格',
    '等待收盘净值', '收盘净值已变化', '除息授权不可用或已执行',
    '对冲方式仅支持限价 IOC 或市价', '请重新确认对冲方式', '仅普通 Maker 或 RPI 模式支持市价对冲',
    '除息任务暂不支持通用市价对冲，请使用限价 IOC',
    '旧版 Gate/Binance KORU 已默认市价对冲，无需单独开启', '旧版 Gate/OKX KORU 维持限价 IOC 对冲',
    '名义配比或 KORU/EWY 组合暂不支持市价对冲，请使用限价 IOC', 'PEPE 合约方向或数量配比不符',
    'Hyperliquid 不支持市价对冲，请使用限价 IOC', 'Lighter 不支持市价对冲，请使用限价 IOC',
    'Aster 不支持市价对冲，请使用限价 IOC', 'Deribit 不支持市价对冲，请使用限价 IOC',
    'Kraken 不支持市价对冲，请使用限价 IOC',
    '委托价超出交易所价格保护带（PERCENT_PRICE），委托已拒绝',
    '委托限价超出交易所价格保护带（-4016），委托已拒绝', '委托限价超出交易所价格保护带（-4024），委托已拒绝',
    '盘口对手价超出交易所价格保护带（-4131），市价委托已拒绝',
  ].map((s): [string, string] => [s, s + '。']),
  [READ_ONLY_MARKET, '当前组合仅供查看行情，未开放交易。'],
  ['对冲条件已变化', '对冲条件已变化，请重新核对盘口与剩余持仓。'],
  ['开仓任务或账户已变化，请刷新', '开仓任务或账户已变化，请刷新后核对当前专户和任务。'],
  ['成交页码无效', '成交页码无效，请返回第一页重新查询。'],
  ['账户连接版本已变化，请刷新后重新确认', '连接已更新，请刷新并重新确认账户。'],
  ['仅可更换同一 UID 的凭据', '请使用当前 UID 的密钥。'],
  ['专用账户须无 KORU 持仓', '请先核对专用账户中的 KORU 持仓。'],
  ['KORU 仍有挂单，请先核对', '请先核对 KORU 挂单。'],
  ['实际持仓与本模块成交不符，禁止操作外部仓位', '实际持仓与本模块记录不一致，请先核对。'],
  ['两腿持仓不匹配，请核对空腿场所及残腿', '两腿持仓不匹配，请核对空腿场所或先处理残腿。'],
  ['实际持仓与本次开仓进度不一致', '实际持仓与本次开仓进度不一致，请刷新核对。'],
  ['持仓状态已变化，请重新预览', '持仓状态已变化，请重新预览。'],
  ['账户或剩余股数已变化，请重新核对', '账户或剩余股数已变，请重新核对。'],
  ['暂停后任务已变化，请重新确认继续执行', '暂停后任务已更新，请核实最新进度再继续。'],
  ['暂停后账户或任务已变化，请重新核对', '账户或暂停任务已更新，请重新核对参数。'],
  ['仅可修改已暂停且委托、持仓均已核清的任务', '请等本批结束并核清委托与持仓后再修改。'],
  ['新总量须大于已完成数量，如需结束请停止任务', '新总量须大于已完成数量。如需结束，请停止任务。'],
  ['名义额或同向组合不支持修改最低价差', '最低价差仅适用于按数量配比的反向组合，请刷新任务后重试。'],
  ['当前杠杆已变化，请重新核对', '当前杠杆已变，请核对最新倍数。'],
  ['实际杠杆已变化，请重新核对', '杠杆读数已变，请重新核对。'],
  ['实际杠杆已变化，请重新预览', '实际杠杆已变化，请重新预览。'],
  ['预览失效，请重新核对账户和计划', '预览已失效，请重新预览。'],
  ['等待当前批次完成', '请等待当前批次完成再核对。'],
  ['成交或任务刚有变化，请等待至少 10 秒再交接', '请在最后一次任务变化 10 秒后再交接。'],
  ['尚未核实三个合约全部平仓', '请核实三个合约是否已全部平仓。'],
  ['无法完整证明原委托未创建，请保留原号并继续核对', '委托查无证据不足，请继续核对原号。'],
  ['委托结果未确认，请按原编号核对，未重发', '委托结果仍未确认，请继续核对原号。'],
  ['一键平衡预览失效，请重新预览', '一键平衡预览已失效，请重新预览。'],
  ['残腿持仓已变化，请重新预览一键平衡', '残腿持仓已变化，请重新预览。'],
  ['盘口条件已变化，请重新预览一键平衡', '盘口条件已变化，请重新预览。'],
  ['最新盘口已超出预览保护价，请重新预览一键平衡', '盘口已超出预览保护价，请重新预览。'],
  ['任务正在运行中，请先暂停或停止后再一键平衡', '请先暂停或停止任务后再一键平衡。'],
  ['存在未决委托，请先核对订单与持仓', '存在未决委托，请先核对订单与持仓。'],
  ['两腿持仓已平衡，无需操作', '两腿持仓已平衡，无需操作。'],
  ['杠杆变更结果待核对，暂不能开仓补齐', '杠杆变更结果待核对，暂不能开仓补齐。'],
  ['当前状态不能继续等价差补对冲', '当前状态无法继续补对冲，请刷新核对。'],
  ['未找到可续补对冲的残腿或首腿均价记录，请使用一键平衡处理', '未找到可续补对冲的残腿记录，请使用一键平衡。'],
  ['账户或未对冲残腿股数已变化，请重新核对', '账户或残腿股数已变，请刷新核对。'],
  ['任务状态已变化，请重新确认继续补对冲', '任务状态已更新，请重新确认继续补对冲。'],
  ['空腿实际杠杆已变化，请先核对杠杆或改用一键平衡', '空腿杠杆已变化，请先核对杠杆或改用一键平衡。'],
  ['存在残腿，可使用一键平衡、继续等价差补对冲，或到 CrossEx 处理至空仓后交接', '存在残腿，可使用一键平衡或继续等价差补对冲。'],
  ['委托身份、数量或回执与本地记录不符，请人工核对', '委托身份、数量或回执与本地记录不符（存在冲突标记时普通核对不会自动解除，请核实后使用「核实并结清冲突委托」或外部全平交接）。'],
  ['CrossEx 已有委托或成交证据，不能按查无处理，请核对原委托', 'CrossEx 返回了冲突或无法匹配的委托/成交证据，不能自动结清，请到 CrossEx 核对原委托。'],
  ['调仓预览已失效，请重新预览', '调仓预览已失效，请重新预览。'],
  ['存在在途任务或未决委托，暂不执行调仓', '存在在途任务或未决委托，暂不执行调仓。'],
  ['调仓委托结果未确认，请按原编号核对，未重发', '调仓委托结果仍未确认，后台会按原号继续核对，未重复发单。'],
  ['CrossEx 仍有挂单，请先核对', 'CrossEx 仍有挂单，请先核对。'],
  ['当前持仓与目标组合不匹配，请先平仓或切换回原组合', '当前持仓与目标组合不匹配，请先平仓或切换回原组合。'],
  ['未能读取组合两腿实时杠杆，请刷新核对', '未能读取组合两腿实时杠杆，请刷新核对。'],
  ['尚未核实全部合约已空仓', '尚未核实全部合约已空仓。'],
  ['存在在途任务或待核委托，暂不能预览调仓', '存在在途任务或待核委托，暂不能预览调仓。'],
  ['账户或持仓已变更，请重新预览', '账户或持仓已变更，请重新预览。'],
  ['专用账户须无未平 CrossEx 持仓', '专用账户须无未平 CrossEx 持仓。'],
  ['杠杆参数、合约或账户身份无效', '杠杆参数、合约或账户身份无效。'],
  ['标记价缺失或过期，暂不能带仓调整杠杆', '标记价缺失或过期，暂不能带仓调整杠杆。'],
  ['缺少计价币折 USD 汇率，暂不能带仓调整杠杆', '缺少计价币折 USD 汇率，暂不能带仓调整杠杆。'],
  ['非 legacy 合约委托不能写入 legacy 归属', '非 legacy 合约委托不能写入 legacy 归属。'],
  ['当前组合仅限查看，不支持一键平衡', '当前组合仅限查看，不支持一键平衡。'],
  ['名义配比组合请使用调仓卡片对齐', '名义配比组合请使用调仓卡片对齐。'],
  ['除息持仓请走除息流程处理', '除息持仓请走除息流程处理。'],
  ['PEPE 组合当前仅支持只减平仓，暂不能开仓补齐', 'PEPE 组合当前仅支持只减平仓，暂不能开仓补齐。'],
  ['当前组合与任务组合不一致，请刷新核对', '当前组合与任务组合不一致，请刷新核对。'],
  ['一键平衡预览与当前组合不匹配，请重新预览', '一键平衡预览与当前组合不匹配，请重新预览。'],
  ['持仓身份已变化，请重新预览一键平衡', '持仓身份已变化，请重新预览一键平衡。'],
  ['缺少计价币折 USD 汇率，请重新预览', '缺少计价币折 USD 汇率，请重新预览。'],
  ['非 legacy 合约冲突请使用通用对账核清', '非 legacy 合约冲突请使用通用对账核清。'],
  ['CrossEx 合约参数无效', 'CrossEx 合约参数无效。'],
  ['CrossEx 持仓保证金模式无效', 'CrossEx 持仓保证金模式无效。'],
  ['CrossEx 仅可撤销本任务的挂单', 'CrossEx 仅可撤销本任务的挂单。'],
  ['存在待核调仓委托，请先核对调仓', '存在待核调仓委托，请先核对调仓。'],
  ['运行中或持仓非空时不能切换默认调仓组合', '运行中或持仓非空时不能切换默认调仓组合。'],
  ['当前无待核调仓委托', '当前无待核调仓委托。'],
  ['调仓状态已变化或服务正在停止，拒绝发单', '调仓状态已变化或服务正在停止，拒绝发单。'],
  ['自动调仓已停用或服务正在停止，拒绝发单', '自动调仓已停用或服务正在停止，拒绝发单。'],
  ['请先核清原单和两腿归属持仓', '请先核清原单和两腿归属持仓。'],
  ['ADL 成交监测尚未就绪', 'ADL 成交监测尚未就绪，请刷新后重试。'],
  ['ADL 保护记录不符', 'ADL 保护记录不符，请按原号核查。'],
  ['持仓身份或时间不完整，无法开启 ADL 保护', '持仓身份或时间不完整，无法开启 ADL 保护。'],
  ['当前合约或账户禁止市价委托，委托已拒绝', '当前合约或账户禁止市价委托，未回落限价单，请人工处理。'],
  ['挂单腿仅支持主腿（A）或对冲腿（B）', '挂单腿仅支持主腿（A）或对冲腿（B）。'],
  ['仅 Maker 或 RPI 模式支持切换挂单腿', '仅 Maker 或 RPI 模式支持切换挂单腿。'],
  ['挂单身份已变化，不能撤单', '挂单身份已变化，不能撤单。'],
  ['当前执行模式冲突请使用通用对账或外部全平交接', '当前执行模式冲突请使用通用对账或外部全平交接。'],
  ['当前连接无法撤销挂单', '当前连接无法撤销挂单。'],
  ['请重新确认挂单腿', '请重新确认挂单腿。'],
  ['当前执行模式不支持自动等价差补对冲，请使用一键平衡或核对后处理', '当前执行模式不支持自动等价差补对冲，请使用一键平衡或核对后处理。'],
  // 批次一 #57 & #85 P2-1 rebalance / pair-pricing / generic-exec / parseRebalanceConfig 409/阻断/封顶文案
  ['当前偏离度在死区内，无需调仓', '当前偏离度在死区内，无需调仓。'],
  ['偏离度在死区内，无需调仓', '偏离度在死区内，无需调仓。'],
  ['当前组合空仓', '当前组合空仓，无需调仓。'],
  ['单腿持仓残缺，请先使用一键平衡处理残腿', '单腿持仓残缺，请先使用一键平衡处理残腿。'],
  ['当前持仓与所选组合不匹配，请先切换回对应组合', '当前持仓与所选组合不匹配，请先切换回对应组合。'],
  ['两腿标记价缺失或已过期，暂不计算调仓量', '两腿标记价缺失或已过期，暂不计算调仓量。'],
  ['对冲腿盘口或规则缺失或已过期', '对冲腿盘口或规则缺失或已过期。'],
  ['锚腿盘口或规则缺失或已过期', '锚腿盘口或规则缺失或已过期。'],
  ['对冲腿开仓容量已过期', '对冲腿开仓容量已过期。'],
  ['开仓容量不可用', '开仓容量不可用。'],
  ['触及单腿杠杆降档红线，已安全封顶', '触及单腿杠杆降档红线，已安全封顶。'],
  ['受对冲腿当前可开额度限制，已自动封顶', '受对冲腿当前可开额度限制，已自动封顶。'],
  ['受账户可用保证金限制，已自动封顶', '受账户可用保证金限制，已自动封顶。'],
  ['调仓配置须为对象', '调仓配置须为对象。'],
  ['自动调仓开关须为布尔值', '自动调仓开关须为布尔值。'],
  ['触发模式仅支持美股收盘或定时', '触发模式仅支持美股收盘或定时。'],
  ['超档位保护仅支持安全封顶（cap）或减锚腿对齐（trim_anchor）', '超档位保护仅支持安全封顶（cap）或减锚腿对齐（trim_anchor）。'],
  ['收盘前开启分钟须大于结束分钟', '收盘前开启分钟须大于结束分钟。'],
  ['组合参数无效', '组合参数无效。'],
  ['两条腿不能选择完全相同的合约', '两条腿不能选择完全相同的合约。'],
  ['配比模式仅支持同量（qty）或名义（notional）', '配比模式仅支持同量（qty）或名义（notional）。'],
  ['配比倍数格式无效', '配比倍数格式无效。'],
  ['缺少账户、对冲腿实时杠杆或风险档位，禁止加仓调仓', '缺少账户、对冲腿实时杠杆或风险档位，禁止加仓调仓。'],
  ['调仓委托身份、数量或回执与本地记录不符，请人工核对', '调仓委托身份、数量或回执与本地记录不符，请人工核对。'],
  ['调仓委托存在冲突证据，不能自动结清，请人工核对或在外部全平满 120 秒后交接', '调仓委托存在冲突证据，不能自动结清，请人工核对或在外部全平满 120 秒后交接。'],
  ['待核调仓委托原号不符、仍在等待期或已有受理证据，不能归档', '待核调仓委托原号不符、仍在等待期或已有受理证据，不能归档。'],
  ['仅可在待核调仓委托处于冲突态且满 120 秒时执行冲突交接', '仅可在待核调仓委托处于冲突态且满 120 秒时执行冲突交接。'],
  ['调仓方向、合约或只减属性已变化，请重新预览', '调仓方向、合约或只减属性已变化，请重新预览。'],
  ['合约规则缺失，请重新预览', '合约规则缺失，请重新预览。'],
  ['最新盘口已超出调仓预览保护价，请重新预览', '最新盘口已超出调仓预览保护价，请重新预览。'],
  ['单腿持仓残缺，请核对持仓并手动平仓或补齐', '单腿持仓残缺，请核对持仓并手动平仓或补齐。'],
  ['无法核实已有仓位或计划仓位的保证金档位', '无法核实已有仓位或计划仓位的保证金档位。'],
  ['任务已暂停、停止或被急停抢占，取消发单', '任务已暂停、停止或被急停抢占，已取消发单。'],
  ['委托状态已变化，拒绝发单', '委托状态已变化，拒绝发单。'],
]);
for (const message of [
  '账户、任务或持仓已变化，请重新确认杠杆', '请先切换到目标合约对应的空腿行情', '账户现场已过期，请重新核对',
  '开启 ADL 自动只减需要两腿均支持全仓',
  'Aster 交易规格或行情不可用，请刷新后重新确认', '合约规则或风险档位缺失或过期', '标记价缺失或过期', '账户保证金率不足，暂不能带仓调整杠杆', '实际持仓超出风险档位',
  '目标杠杆须为 1 至 999 的整数', '当前杠杆无效，请重新核对', '目标杠杆超过当前风险档位上限', '可用保证金不足以降低杠杆',
  '持仓杠杆上限无效，请刷新后核对',
  '请先核清在途批次、未决委托和残腿', '请先完成或停止当前任务，待核对任务须先核实', '两腿持仓不匹配，请先处理残腿',
  '超出本模块可平股数', '持仓方向异常，请到 CrossEx 人工核查', 'Binance 与 OKX 同时持有空仓，请到 CrossEx 人工核查',
  '缺少目标空腿场所，请先核对计划', '未找到对应任务记录，请刷新核对',
  '账户或任务已变化，请重新预览', '目标腿杠杆已变化，请重新预览一键平衡', 'Gate 实际杠杆已变化，请先核对杠杆或改用一键平衡',
  '杠杆变更结果待核对', '杠杆变更结果待核对，暂不能开仓', '上次杠杆变更结果待核实，暂不能解绑或再次调整',
  '条件仅限 Binance KORU 空与 Gate EWY 多 1:3', '仅允许修复原组合归属', '调仓布尔参数无效', '调仓账户或状态已变化，请重新确认组合与规则',
  '调仓数据过期或已离开交易窗口', '今日调仓尝试已达上限', '组合方向或归属不符', '调仓两腿标记价不同步',
  '指数价缺失，暂停指数调仓', '仅常规交易时段允许调仓', '日净资金费缺失或超上限，暂停加仓',
  '已按 EWY 总额或当日调仓新增上限封顶', '已按保护价和可用额度封顶', '持仓身份缺失，请刷新后重新核实', '最坏成交额超过档位或开仓容量', '预计可用保证金低于安全底线',
  '资金费缺失或超限', 'EWY 仓位或当日新增上限不足', '账户或开仓容量异常，不能补仓',
  '修复盘口或规则不可用', '缺口低于起订量，无法按此方式修复', '保护价内深度不足',
  '请重新确认执行模式', '请重新确认持续追价条件', '维持保证金率不高于 100%，禁止开仓', '初始保证金率低于 100%，禁止开仓',
  '账户现场已过期', '残腿股数不符合合约步长', '无法按当前滑点生成有效限价', '目标方向盘口深度不足以覆盖平衡股数',
  '单腿滑点上限内的深度不足，可适当调高滑点后重试', '实际可平仓位不足', '无法核实补齐所需保证金档位',
  '平仓原号冲突，请先核对原单及持仓并停止或交接', '条件退出残腿仅允许只减，请核对原仓',
  '条件退出只适用于普通配对的只减平仓', '条件退出任务运行、暂停、停止或待核时，均不能开启 ADL 自动只减',
  EXIT_FUNDING_UNAVAILABLE,
  '条件退出不可修改或续期，请停止后重新预览', '请重新确认条件退出期限及只减授权',
  '条件退出与 ADL 保护冲突，请先核实并手动处理 ADL', '条件退出前请先停用自动调仓并核清调仓与杠杆变更',
  '跨币条件退出缺少有效汇率，请核对后重新预览', '条件退出需要当前组合独占、身份完整且已核实的双腿持仓', '无法核实本轮双腿持仓起点与原单归属，不能授权条件退出',
  '可用保证金不足以补齐缺失腿，请改用只减平仓模式',
  'GATE 剩余开仓容量不足', 'BINANCE 剩余开仓容量不足', 'OKX 剩余开仓容量不足',
  'GATE 杠杆或委托名义额超出风险档位上限', 'BINANCE 杠杆或委托名义额超出风险档位上限', 'OKX 杠杆或委托名义额超出风险档位上限',
  '目标价位流动性不足，FOK/IOC 未成交', 'CrossEx 鉴权或账户权限受限，委托已拒绝', '可用保证金不足，委托已拒绝',
  '超出合约名义额或风险档位上限，委托已拒绝', '委托价格或数量不符合合约规则，委托已拒绝',
  '只减平仓数量、方向或价格不符，委托已拒绝', '合约或账户风控禁止开仓，委托已拒绝',
  'CrossEx 拒绝委托，请核对合约限制、持仓和可用保证金',
  'CrossEx 专户未获 RPI 做市权限，委托已拒绝，未切换模式', 'CrossEx 当前场所或合约不支持 RPI，未切换模式',
  'CrossEx 仅接受 RPI 限价委托，未切换模式',
  'CrossEx 发送前检查未通过，请求未发出', 'CrossEx 写入结果未知，请按原请求核对',
  'CrossEx 拒绝授权，请检查密钥、交易权限与时间', 'CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金',
  'CrossEx 查无核对须在委托发出 120 秒至 24 小时内完成，请检查时钟与响应时效',
  'CrossEx 返回的金额、价格或数量无效', 'CrossEx 列表不完整或格式异常', 'CrossEx 账户与请求不一致',
  'CrossEx 账户发生变化，请人工核对', '请先在 CrossEx 确认跨所全仓和单向持仓模式',
  '同一 CrossEx 合约返回多条持仓', 'CrossEx 持仓并非全仓', '持仓与实时杠杆不一致，请重新核对',
  'CrossEx 持仓专属风险档位无效', 'CrossEx 历史分页信息与返回结果不符',
  'CrossEx 临发校验失效，委托未发送', 'CrossEx 委托参数不合法，委托未发出', 'CrossEx 杠杆参数无效',
  'CrossEx 委托账户不一致', 'CrossEx 委托回报与原请求不一致', 'CrossEx 回报均价越过委托限价',
  'CrossEx 成交历史不完整', 'CrossEx 成交历史已满一页，无法排除截断', 'CrossEx 委托历史不完整',
  'CrossEx 仅可撤销本任务的 Gate 挂单', 'CrossEx 私有推送账户不符', 'CrossEx 仅限双 FOK 执行查无归档',
  'CrossEx 杠杆变更回执与请求不符，请核对实时杠杆',
  'CrossEx API 密钥格式无效', 'CrossEx 凭据文件格式或权限异常，已禁止访问', 'CrossEx 凭据变更无法确认，请重新核对连接状态',
  '单笔超过市价单上限，请调低每批股数', '对冲盘口深度不足以覆盖市价对冲',
  '对冲腿数量低于市价单最小名义额', '对冲腿数量不符合市价单最新规则', '对冲场所或模式不匹配', '对冲盘口或标记价无效',
  '市价对冲终态未确认，未再次对冲', 'IOC 终态未确认，未再次对冲',
  'Gate 撤单终态未确认，请立即到 CrossEx 核对余单', '未查到原委托，禁止重发',
  '市价对冲与原挂单批次或方向不符', 'IOC 与原挂单批次或方向不符', '挂单与计划模式或方向不符', '执行模式与在途委托不符，请人工核对',
  '拒绝与委托证据冲突，请核对原号', '存在本任务以外或身份不明的 KORU 挂单', '未确认成交后的持仓',
  'CrossEx 返回了其他账户或委托的记录，请重新核对',
  '请先暂停，等待当前批次完成', '请先等待当前批次完成', '请先暂停计划', '请先处理当前任务',
  '账本故障尚未恢复，不能启动或变更任务', '任务已变化，请刷新', '当前状态不能执行此操作',
  '开仓任务已变化，请刷新', '当前连接不支持成交补查',
  '本次开仓的成交与原单不一致，无法确认实际成本', '本次开仓的终态委托记录不全，无法确认实际成本',
  '本次开仓委托超过自动核对上限',
  '账户身份不符', '账户身份已变化', '成交回退或对冲量超出未配对数量',
  '委托结清核对中，请稍后刷新账户', '未决原号已变化，请重新核对', '私有读取尚未结束，保留未决委托', '未决委托或账本已变化，请重新核对',
  '委托拒绝与已见证据不符，保留原号', '委托受理回执无法匹配，保留原号', '受理号与已见委托不符，保留原号',
  '未取得本机 CrossEx 账户锁，请核查同 UID 服务后重新验证连接',
  '无法取得本机 CrossEx 账户锁，请检查 Linux 环境及同一 UID 的其他服务',
  '已有其他 CrossEx 账户占用', '连接或执行授权已变化',
  'CrossEx 私有通道未就绪，请检查权限与连接，未挂单', 'Gate 挂单身份已变化，不能撤单', '当前连接无法撤销 Gate 挂单',
  '原请求已封存，不得派发', '登录会话已变化，请重新确认', '须携带请求编号并明确确认操作',
  '一键平衡状态已变化，拒绝重复发单', '仍有归属持仓，不能移除连接或变更账户', '请先移除原连接', '杠杆参数或账户身份无效',
  '执行账本已由其他实例接手', '未找到待更新的命令记录', '委托证据尚未落盘，暂停变更',
  '接管时账户已变化，停止核对', '服务正在停止，禁止追加委托',
  '请重新核对 CrossEx 专用凭据，连接已失效',
  'CrossEx 请求失败，请核对账户、权限与网络', '全户巡检等待限频结束', 'CrossEx 读取超时或连接异常', 'CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单',
  'CrossEx 查询失败，请检查账户与权限', 'CrossEx 未能明确核实委托状态', 'CrossEx 挂单与终态矛盾', 'CrossEx 返回数据缺失或异常，无法确认结果',
  '已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓',
  '请先停止计划并查清全部在途委托', '两次空仓现场间隔不足',
  '全户实仓与交接后应保留的组合归属不符，请核实共享合约及其他仓位',
  '请先停止全部任务，关闭自动保护并核清原单、杠杆和在途委托',
  '未决原号不符、仍在等待期或已有受理证据，不能归档', '已超出委托查无核实窗口',
  '须同一专用账户三份合约全部空仓', '查无证据不完整或已变化',
  '归档前第二次空仓读数已过期，请重新核对', '归档前出现新证据，须再次核实原号',
  '杠杆原号或账户不符，或尚未过 120 秒核实等待期', '请先核对实际杠杆', '两次杠杆回读间隔不足',
  '当前状态不能核实冲突委托，请刷新后重试', '冲突委托原号不符或已变化，请刷新核对', '该委托无冲突标记，请使用普通「核对订单与持仓」',
  '账户或任务状态已变化，请刷新后重新确认', '持仓身份格式无效，请刷新后重新确认', '确认持仓格式无效，请刷新后重新核对',
  '请先核清 Gate 挂单，再结清对冲冲突', '未查到该冲突委托，请核对原号或在外部全平后交接', '冲突委托尚未终态，请先到 CrossEx 确认成交或撤单',
  '核实期间委托或账本已变化，请重新核对', '持仓身份已变化，请刷新后重新核实', '实仓与确认持仓不符，请刷新后重新核对',
  '实仓与该终态委托结清后的预期持仓不符，不能按终态结清，请核对或在外部全平后交接', '两次实仓回读间隔不足', '结清前第二次实仓读数已过期，请重新核对',
  '仅可在全部未决委托均处于冲突态时执行冲突交接', '尚未过 120 秒冲突观察等待期，请稍后再交接',
  '对冲原号、任务或证据已变化，不能按结果未知交接', '对冲交接期间原号或证据已变化，请重新核对',
  '原号已有委托回报，请按原号核对', '未能完整排除对冲原号的委托或成交，请保留原号并继续核对',
  '未取得核单后的完整空仓现场，请重新核对', '调仓交接参数不符', '待核调仓与 ADL 授权组合不符',
  '收盘调仓授权或时段已变化', '收盘调仓余量已变化',
  '空仓现场早于 120 秒等待期结束时间，请刷新后重试', '交接前第二次空仓读数已过期，请重新核对', '交接前状态或冲突证据已变化，请重新核对',
  '当日亏损熔断已触发，已暂停新开仓，请到总览页核对后手动解除',
  '当日亏损熔断状态无法读取，已暂停新开仓，平仓和减仓不受影响',
  'CrossEx KORUUSDT 存在跨策略 L205 冲突', 'L205 冲突检查缺少有效合约标的（fail-closed）',
  '执行器 locks 表存在无法解析的畸形合约锁（L205 fail-closed）',
  '执行器合约锁占用（含原油/海力士/金油在途或待人工处理任务）',
  '原油/海力士自动规则库不可用（L205 fail-closed）',
  '原油实盘自动规则启用或持有未结仓位/待核对任务（L205 隔离）',
  '海力士实盘自动规则启用或持有未结仓位/待核对任务（L205 隔离）',
  '原生跨所 locks 表存在无法解析的畸形合约锁（L205 fail-closed）',
  '原生跨所执行任务合约锁占用（L205 隔离）',
  'native_spread_rules 含非字符串记录（L205 fail-closed）',
  'native_spread_rules 存在缺少 symbol 的活动规则（L205 fail-closed）',
  '期权模块尚未启动成功，无法核实 Bybit 永续对冲占用（L205 fail-closed）',
  '期权对账异常且存在未决永续对冲（L205 fail-closed）',
  '资金费组合账本异常（L205 fail-closed）',
  'L205 配额检查模块键非法', 'L205 配额检查名义金额须为正有限数', 'L205 配额检查策略名义金额须为正有限数',
  'L205 配额预留模块键非法', 'L205 配额预留名义金额须为正有限数', 'L205 配额预留策略名义金额须为正有限数',
  ...Object.values(portfolioErrors),
]) refusalHints.set(message, message + '。');

// 有限枚举：杠杆调整被交易所/发送前检查明确拒绝（service.ts:855）及单腿行情错误（pricing.ts:62-70 + market.ts:273-283）。
const LEVERAGE_REJECT_REASONS = [
  'CrossEx 发送前检查未通过，请求未发出',
  'CrossEx 拒绝授权，请检查密钥、交易权限与时间',
  'CrossEx 拒绝调整杠杆，请核对风险档位和可用保证金',
] as const;
const MARKET_ERROR_ATOMS = [
  '缺少单笔上限，仅供查看行情',
  '全仓合约规则或风险档位不可用',
  '盘口或合约乘数不可用',
  '标记价不可用',
] as const;
const QUOTE_ERROR_ISSUES: string[] = [
  '盘口缺失或过期', '规则缺失或过期', '标记价缺失或过期', '开仓容量不可用', '开仓容量过期',
];
for (let mask = 1; mask < (1 << MARKET_ERROR_ATOMS.length); mask++) {
  QUOTE_ERROR_ISSUES.push(MARKET_ERROR_ATOMS.filter((_item, idx) => (mask & (1 << idx)) !== 0).join('、'));
}
for (const venue of Object.keys(VENUE) as Venue[]) {
  for (const reason of LEVERAGE_REJECT_REASONS) {
    refusalHints.set(`${venue} 杠杆未调整，${reason}`, `${VENUE[venue]} 杠杆未调整，${reason}。`);
  }
  for (const issue of QUOTE_ERROR_ISSUES) {
    refusalHints.set(`${venue} ${issue}`, `${VENUE[venue]} ${issue}。`);
  }
}

const BALANCE_MIN_OPEN_RE = /^补齐股数低于最小委托量 (\d{1,18}(?:\.\d{1,12})?) 股（含最低名义额），请改用只减平仓模式$/;
const BALANCE_MIN_CLOSE_RE = /^残腿股数低于合约最小委托量 (\d{1,18}(?:\.\d{1,12})?) 股$/;
const L205_MODULES_SRC = 'oil|hynix|goldoil|native-spread|apyx|exdiv-arb|crossex|options|fundingbook';
const L205_MASKED_ACC_SRC = '(?:[a-z0-9-]+:(?:mainnet|simulated):)?(?:\\*|\\*\\*\\*[A-Za-z0-9_-]{0,4}|0x[0-9a-fA-F]{4}\\.\\.\\.[0-9a-fA-F]{4})';
const L205_USD_SRC = '\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?';
const L205_QUOTA_RE = new RegExp(
  `^L205 名义配额不足（(策略 (?:${L205_MODULES_SRC})|账户 ${L205_MASKED_ACC_SRC}|策略 (?:${L205_MODULES_SRC}) @ ${L205_MASKED_ACC_SRC})）：上限 \\$(${L205_USD_SRC})，已占用 \\$(${L205_USD_SRC})，剩余 \\$(${L205_USD_SRC})，本次申请 \\$(${L205_USD_SRC})$`,
);
const L205_TTL_RE = /^L205 配额预留 TTL 须在 1 ms 至 \d{1,12} ms 之间$/;
const L205_STORE_FAIL_RE = /^L205 配额(?:库不可用|读取失败)（fail-closed）：/;
const L205_PROVIDER_ERR_RE = new RegExp(`^L205 提供方 (?:${L205_MODULES_SRC}) (?:声明了空标的（fail-closed）$|读取失败（fail-closed）：)`);
const L205_SAFETY_BLOCK_RE = new RegExp(`^L205 安全阻断：(?:${L205_MODULES_SRC}) 处于 (?:degraded|unknown|error) 状态（fail-closed）$`);
const L205_NATIVE_RULE_RE = /^原生跨所套利活动规则占用（同 [a-z0-9-]{1,32} 账户 L205 隔离）$/;
const L205_FB_POS_RE = /^资金费组合账户 [A-Za-z0-9_.:-]{1,64} 持有 [A-Za-z0-9_:-]{1,32} 活跃仓位（qty=-?\d+(?:\.\d+)?）$/;
const L205_FB_RUN_RE = /^资金费组合正在求解\/执行 [A-Za-z0-9_.:-]{1,64} 的 [A-Za-z0-9_:-]{1,32} 调仓$/;
const L205_EXDIV_DB_RE = /^除息套利状态库不可用（fail-closed）：/;
const L205_OPT_DEGRADED_RE = /^期权对账异常且存在未决永续对冲单（/;
const L205_SHARED_BINANCE_RE = /^[A-Z0-9_:-]{1,32} 正在「(?:Apyx 脱锚执行|除息套利)」中使用(?:同一 )?Binance 账户(?:对冲或挂单|持仓或待核对异常)（L205 隔离）$/;

const DYNAMIC_LEVERAGE_REJECT_RE = /^([A-Z0-9_]+) 杠杆未调整，(CrossEx (?:发送前检查未通过，请求未发出|拒绝授权，请检查密钥、交易权限与时间|拒绝调整杠杆，请核对风险档位和可用保证金))$/;
const REBALANCE_DEPTH_RE = /^(对冲腿|锚腿)盘口在滑点保护价 (\d{1,18}(?:\.\d{1,12})?) 内深度不足（可成交 (\d{1,18}(?:\.\d{1,12})?) \/ 需 (\d{1,18}(?:\.\d{1,12})?)）$/;
const REBALANCE_PARAM_RANGE_RE = /^调仓参数 (windowStartBeforeCloseMin|windowEndBeforeCloseMin|intervalMin|minDriftPct|minDeltaUsd|forceDeltaUsd|slippageBps) 超出合法范围（(\d{1,10}(?:\.\d{1,6})?)–(\d{1,10}(?:\.\d{1,6})?)）$/;
const REBALANCE_FX_MISSING_RE = /^缺少 ([A-Z0-9]{1,16}|计价币) 折 USD 实时估值，已暂停调仓计算$/;
const REBALANCE_REDUCE_MIN_RE = /^建议减仓量 (\d{1,18}(?:\.\d{1,12})?) 低于最小下单量 (\d{1,18}(?:\.\d{1,12})?)$/;
const REBALANCE_TIER_CAP_RE = /^加满将进入第 (\d{1,4}) 档（上限 (\d{1,6}(?:\.\d{1,4})?)×，当前 (\d{1,6}(?:\.\d{1,4})?)×），已按安全缓冲封顶$/;
const REBALANCE_ADD_MIN_RE = /^封顶后可加量 (\d{1,18}(?:\.\d{1,12})?) 低于最小下单量 (\d{1,18}(?:\.\d{1,12})?)$/;
const TARGET_LEV_EXCEEDS_TIER_RE = /^目标杠杆 ([1-9]\d{0,2})× 超过当前档位上限 (\d{1,6}(?:\.\d{1,4})?)×$/;
const LOWER_LEV_MARGIN_SHORT_RE = /^可用保证金不足以降低杠杆：需补约 (\d{1,18}(?:\.\d{1,4})?)，当前 (-?\d{1,18}(?:\.\d{1,4})?)$/;
const OWNED_SYM_MISMATCH_RE = /^实际持仓（([A-Z0-9_]{1,40})）与本模块成交不符，禁止操作外部仓位$/;
const OPEN_FX_MISSING_RE = /^缺少 ([A-Z0-9]{1,16}|计价币) 折 USD 实时估值，暂不支持(?:异标的)?开仓$/;
const PAIR_LEG_INVALID_RE = /^(主腿|对冲腿) (参数无效|交易所不受 CrossEx 支持|合约代码与交易所不匹配|方向须为做多或做空|暂不支持该行情计价币)$/;
const PAIR_RATIO_RANGE_RE = /^配比倍数须在 0 到 (\d{1,6}) 之间$/;
const VENUE_ENUM_SRC = 'GATE|BINANCE|OKX|BYBIT|HYPERLIQUID|DERIBIT|LIGHTER|ASTER|KRAKEN';
const PAIR_LABEL_SRC = `(?:${VENUE_ENUM_SRC}) [A-Z0-9_]{1,32}`;
const UNSUPPORTED_VENUE_PAIR_RE = new RegExp(`^(主腿|对冲腿) 交易所 (${VENUE_ENUM_SRC}) 暂未接入公开盘口行情，暂不支持选择或交易$`);
const UNSUPPORTED_VENUE_MARKET_RE = new RegExp(`^(${VENUE_ENUM_SRC}) 暂未接入公开盘口行情，暂不支持预览与下单$`);
const UNSUPPORTED_VENUE_CATALOG_RE = new RegExp(`^交易所 (${VENUE_ENUM_SRC}) 暂未接入公开盘口行情，暂不支持查询或交易$`);
const PAIR_BATCH_MIN_RE = /^无法按每批上限拆分，主腿每批至少 (\d{1,18}(?:\.\d{1,12})?) 股（含双腿最小量与最低名义额）$/;
const PAIR_POS_MAX_LEV_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 持仓杠杆上限无效，请刷新后核对$`);
const PAIR_TOTAL_TIER_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 总仓位超出风险档位或杠杆无效$`);
const PAIR_ISOLATED_COIN_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 仅支持逐仓模式，账户未检测到对应保证金币种 ([A-Z0-9]{1,16})$`);
const PAIR_MARGIN_SHORT_RE = /^可用保证金不足（含剩余计划、手续费与最坏浮亏）：需约 (\d{1,18}(?:\.\d{1,12})?)，当前 (-?\d{1,18}(?:\.\d{1,12})?)$/;
const PAIR_MAKER_CLAMP_MIN_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 夹紧挂单价后低于最低名义额要求，请增大每批股数$`);
const PAIR_MAKER_PRICE_FAIL_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 无法计算安全 Maker 挂单价$`);

function singlePartRefusalHint(part: string): string | undefined {
  const exact = refusalHints.get(part);
  if (exact) return exact;
  if (isLeverageConflict(part)) return part + '。';
  let m = DYNAMIC_LEVERAGE_REJECT_RE.exec(part);
  if (m) return `${m[1]} 杠杆未调整，${m[2]}。`;
  m = BALANCE_MIN_OPEN_RE.exec(part);
  if (m) return `补齐股数低于最小委托量 ${m[1]} 股（含最低名义额），请改用只减平仓模式。`;
  m = BALANCE_MIN_CLOSE_RE.exec(part);
  if (m) return `残腿股数低于合约最小委托量 ${m[1]} 股。`;
  m = REBALANCE_DEPTH_RE.exec(part);
  if (m) return `${m[1]}盘口在滑点保护价 ${m[2]} 内深度不足（可成交 ${m[3]} / 需 ${m[4]}）。`;
  m = REBALANCE_PARAM_RANGE_RE.exec(part);
  if (m) return `调仓参数 ${m[1]} 超出合法范围（${m[2]}–${m[3]}）。`;
  m = REBALANCE_FX_MISSING_RE.exec(part);
  if (m) return `缺少 ${m[1]} 折 USD 实时估值，已暂停调仓计算。`;
  m = REBALANCE_REDUCE_MIN_RE.exec(part);
  if (m) return `建议减仓量 ${m[1]} 低于最小下单量 ${m[2]}。`;
  m = REBALANCE_TIER_CAP_RE.exec(part);
  if (m) return `加满将进入第 ${m[1]} 档（上限 ${m[2]}×，当前 ${m[3]}×），已按安全缓冲封顶。`;
  m = REBALANCE_ADD_MIN_RE.exec(part);
  if (m) return `封顶后可加量 ${m[1]} 低于最小下单量 ${m[2]}。`;
  for (const suffix of ['，且锚腿可减量不足起订量', '，已按策略改为减锚腿对齐'] as const) {
    if (part.endsWith(suffix)) {
      const prefix = part.slice(0, -suffix.length);
      if (prefix === '触及风险红线') return `${prefix}${suffix}。`;
      const mappedPrefix = singlePartRefusalHint(prefix);
      if (mappedPrefix) {
        const cleanPrefix = mappedPrefix.endsWith('。') ? mappedPrefix.slice(0, -1) : mappedPrefix;
        return `${cleanPrefix}${suffix}。`;
      }
    }
  }
  m = TARGET_LEV_EXCEEDS_TIER_RE.exec(part);
  if (m) return `目标杠杆 ${m[1]}× 超过当前档位上限 ${m[2]}×。`;
  m = LOWER_LEV_MARGIN_SHORT_RE.exec(part);
  if (m) return `可用保证金不足以降低杠杆：需补约 ${m[1]}，当前 ${m[2]}。`;
  m = OWNED_SYM_MISMATCH_RE.exec(part);
  if (m) return `实际持仓（${m[1]}）与本模块成交不符，禁止操作外部仓位。`;
  m = OPEN_FX_MISSING_RE.exec(part);
  if (m) return `缺少 ${m[1]} 折 USD 实时估值，暂不支持开仓。`;
  m = PAIR_LEG_INVALID_RE.exec(part);
  if (m) return `${m[1]} ${m[2]}。`;
  m = PAIR_RATIO_RANGE_RE.exec(part);
  if (m) return `配比倍数须在 0 到 ${m[1]} 之间。`;
  m = UNSUPPORTED_VENUE_PAIR_RE.exec(part);
  if (m) return `${m[1]}交易所 ${VENUE[m[2] as Venue]} 暂未接入公开盘口行情，暂不支持选择或交易。`;
  m = UNSUPPORTED_VENUE_MARKET_RE.exec(part);
  if (m) return `${VENUE[m[1] as Venue]} 暂未接入公开盘口行情，暂不支持预览与下单。`;
  m = UNSUPPORTED_VENUE_CATALOG_RE.exec(part);
  if (m) return `交易所 ${VENUE[m[1] as Venue]} 暂未接入公开盘口行情，暂不支持查询或交易。`;
  m = PAIR_BATCH_MIN_RE.exec(part);
  if (m) return `无法按每批上限拆分，主腿每批至少 ${m[1]} 股（含双腿最小量与最低名义额）。`;
  m = PAIR_POS_MAX_LEV_RE.exec(part);
  if (m) return `${m[1]} 持仓杠杆上限无效，请刷新后核对。`;
  m = PAIR_TOTAL_TIER_RE.exec(part);
  if (m) return `${m[1]} 总仓位超出风险档位或杠杆无效。`;
  m = PAIR_ISOLATED_COIN_RE.exec(part);
  if (m) return `${m[1]} 仅支持逐仓模式，账户未检测到对应保证金币种 ${m[2]}。`;
  m = PAIR_MARGIN_SHORT_RE.exec(part);
  if (m) return `可用保证金不足（含剩余计划、手续费与最坏浮亏）：需约 ${m[1]}，当前 ${m[2]}。`;
  m = PAIR_MAKER_CLAMP_MIN_RE.exec(part);
  if (m) return `${m[1]} 夹紧挂单价后低于最低名义额要求，请增大每批股数。`;
  m = PAIR_MAKER_PRICE_FAIL_RE.exec(part);
  if (m) return `${m[1]} 无法计算安全 Maker 挂单价。`;
  return undefined;
}

function dynamicRefusalHint(text: string): string | undefined {
  if (!text || text.length > 512) return undefined;
  const single = singlePartRefusalHint(text);
  if (single) return single;
  let m = L205_QUOTA_RE.exec(text);
  if (m) return `跨策略 L205 名义配额不足（${m[1]}）：上限 $${m[2]}，已占用 $${m[3]}，剩余 $${m[4]}，本次申请 $${m[5]}，请调低规模或在总览风控核对配额。`;
  if (L205_TTL_RE.test(text)) return '跨策略 L205 配额预留参数无效，请刷新页面后重试。';
  if (text.length <= 320 && L205_STORE_FAIL_RE.test(text)) return '跨策略 L205 配额库暂不可用（fail-closed），请检查服务存储状态后再试。';
  if (text.length <= 320 && L205_PROVIDER_ERR_RE.test(text)) return '跨策略 L205 状态核查异常（fail-closed），请到总览风控核对关联模块状态。';
  if (L205_SAFETY_BLOCK_RE.test(text)) return '跨策略 L205 安全阻断（关联模块处于异常或未知状态），请到总览风控核对。';
  if (L205_NATIVE_RULE_RE.test(text)) return '同账户原生跨所套利规则正在占用（L205 隔离），请先核对原生跨所规则。';
  if (L205_FB_POS_RE.test(text)) return '资金费组合在同账户持有冲突仓位（L205 隔离），请先核对资金费组合持仓。';
  if (L205_FB_RUN_RE.test(text)) return '资金费组合正在同账户执行调仓（L205 隔离），请等待完成后再试。';
  if (text.length <= 320 && L205_EXDIV_DB_RE.test(text)) return '除息套利状态库不可用（L205 fail-closed），请核对除息套利服务状态。';
  if (text.length <= 320 && L205_OPT_DEGRADED_RE.test(text)) return '期权模块对账异常且存在未决对冲（L205 fail-closed），请先核对期权状态。';
  if (L205_SHARED_BINANCE_RE.test(text)) return '关联策略正在共享账户占用该合约（L205 隔离），请到总览风控核对。';
  if (text.includes('；')) {
    const parts = text.split('；');
    if (parts.length >= 2 && parts.length <= 12) {
      const mapped: string[] = [];
      for (const part of parts) {
        const hint = singlePartRefusalHint(part);
        if (!hint) return undefined;
        mapped.push(hint.endsWith('。') ? hint.slice(0, -1) : hint);
      }
      return mapped.join('；') + '。';
    }
  }
  return undefined;
}

const EXACT_CODE_REFUSAL_HINTS: Readonly<Record<string, { status: number; text: string; hint: string }>> = {
  request_reused: {
    status: 409,
    text: '请求编号已被其他操作使用',
    hint: '请求编号已被其他操作使用，请刷新后重新发起。',
  },
  preview_failed: {
    status: 409,
    text: '无法核实 CrossEx 账户或市场数据，请检查页面状态',
    hint: '无法核实 CrossEx 账户或市场数据，请检查页面状态。',
  },
  balance_preview_failed: {
    status: 409,
    text: '无法核实 CrossEx 账户或盘口数据，请检查页面状态',
    hint: '无法核实 CrossEx 账户或盘口数据，请检查页面状态。',
  },
  rebalance_preview_failed: {
    status: 409,
    text: '无法核实 CrossEx 账户或调仓行情数据，请检查页面状态',
    hint: '无法核实 CrossEx 账户或调仓行情数据，请检查页面状态。',
  },
  busy: {
    status: 503,
    text: '原请求仍在处理中，请稍候核对',
    hint: '原请求仍在处理中，请稍候核对。',
  },
};

export function refusalHint(status: number, code: string | undefined, text: string) {
  if (status === 409 && code === 'precondition_failed') return dynamicRefusalHint(text);
  if (code) {
    const matched = EXACT_CODE_REFUSAL_HINTS[code];
    if (matched && matched.status === status && matched.text === text) return matched.hint;
  }
  return undefined;
}

export function confirmedRefusal(requestId: string, hint: string | undefined, error: unknown) {
  // resolveOriginal emits this exact message only for a rejected receipt. Any other outcome
  // (including a missing or mismatched receipt) must retain the domain's recovery prompt.
  return hint && error instanceof Error && error.message === '原请求 ' + requestId + ' 已被拒绝，未派发。'
    ? error.message + hint : null;
}
export type Draft = Omit<Plan, 'dividendMandate' | 'intervalSec' | 'mode' | 'makerLeg' | 'korea' | 'exit'> & {
  exit?: { days: 1 | 3 | 7; closeSpreadBps?: string; netProfitUsd?: string; negativePeriods?: string };
  closeBasis?: { pct: 25 | 50 | 100; fingerprint: string; positionVersion?: string | null };
  addition?: Pick<PortfolioRow, 'key' | 'revision' | 'ownedA' | 'ownedB'> & {
    uid: string; jobId?: string; restored: boolean;
    // 跨组时先等目标组快照。null 表示首次快照就没有交易所持仓标识。
    positionVersion?: string | null; invalidated?: boolean;
  };
  conditions?: Partial<Record<keyof NonNullable<Plan['korea']>, string>>;
  mode: NonNullable<Plan['mode']>;
  makerLeg: MakerLeg;
  unit: 'quantity' | 'amount';
  amount: string;
  sliceAmount: string;
  timed: boolean;
  intervalSec: string;
  pair?: PairConfig;
};

export const DEFAULT_DRAFT: Draft = {
  action: 'open', short: 'BINANCE', mode: 'fok', makerLeg: 'A', unit: 'amount', amount: '500000', sliceAmount: '5000', qty: '',
  timed: true, slice: '1000', intervalSec: '60', spreadBps: '0', slippageBps: '10',
  capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
};

export const shareUnit = (base: string) => base === 'KORU' || base === 'EWY';
const quantityLabel = (base: string) => shareUnit(base) ? '股 ' + base : base;
export const sizeLabel = (base: string) => shareUnit(base) ? '股' : base;

export function entryDraft(pair?: PairConfig): Draft {
  if (!pair) return DEFAULT_DRAFT;
  const short = pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE';
  return { ...DEFAULT_DRAFT, pair, short, mode: hasLimitOnlyLeg(pair) ? 'maker' : DEFAULT_DRAFT.mode, shortLeverage: short === 'OKX' ? '12' : '20', amount: '' };
}

export function activePairOfDraft(draft: Pick<Draft, 'pair' | 'short'>): PairConfig {
  return draft.pair && !isLegacyKoruPair(draft.pair) ? draft.pair : legacyKoruPair(draft.short);
}

export function canAddToPair(row: PortfolioRow): boolean {
  const { pair, job } = row;
  if (!isTradingPair(pair) || pairKey(pair) !== row.key || row.pending || row.residual || row.pendingLeverage ||
      row.dividendOwned || (job && (job.plan.dividendMandate || !samePair(resolvePair(job.plan), pair) ||
        (job.status !== 'completed' && job.status !== 'stopped') || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck))) return false;
  const a = new D(row.ownedA).times(signedFactor(pair.legA.side));
  const b = new D(row.ownedB).times(signedFactor(pair.legB.side));
  return a.gt(0) && b.gt(0) && (pair.ratioMode !== 'qty' || a.times(pair.ratio).eq(b));
}

// 从已受理的数量计划重建表单。旧金额已经折算，不能按今天的价格反推或复用上一组的输入。
export function additionDraft(row: PortfolioRow, uid: string, positionVersion?: string | null): Draft | null {
  if (!canAddToPair(row)) return null;
  const { job, pair, key, revision, ownedA, ownedB } = row;
  const source = job?.plan.action === 'open' ? job.plan : job?.previousOpen;
  const draft: Draft = {
    ...entryDraft(pair), unit: 'quantity', timed: false, sliceAmount: '',
    addition: { uid, key, revision, ownedA, ownedB, jobId: job?.id, restored: !!source, positionVersion },
  };
  if (!source) return draft;
  const { qty, slice, intervalSec, mode, hedgeOrderType, spreadBps, slippageBps, feeBps, dividend, korea } = source;
  const resolvedMakerLeg = resolveMakerLeg(source);
  return {
    ...draft, mode: mode ?? 'fok', makerLeg: resolvedMakerLeg, qty, slice,
    ...(hedgeOrderType === 'market' && canUseGenericMarketHedge(pair, mode, resolvedMakerLeg) ? { hedgeOrderType: 'market' as const } : {}),
    timed: new D(qty).gt(slice) || intervalSec > 1, intervalSec: String(intervalSec),
    spreadBps, slippageBps, feeBps, dividend,
    ...(korea && koreaPair(pair) && { conditions: Object.fromEntries(Object.entries(korea).map(([k, v]) => [k, String(v)])) }),
  };
}

export function matchesAddition(draft: Draft, state: State, account: Account): boolean {
  const base = draft.addition;
  if (!base) return true;
  const pair = activePairOfDraft(draft);
  const row = state.portfolio?.pairs.find(r => r.key === base.key);
  return !base.invalidated && base.positionVersion === (account.positionVersion ?? null) &&
    draft.action === 'open' && account.uid === base.uid && pairKey(pair) === base.key &&
    !!state.activePair && samePair(state.activePair, pair) && (!state.ownedPair || samePair(state.ownedPair, pair)) &&
    !!row && canAddToPair(row) && row.revision === base.revision && row.job?.id === base.jobId &&
    state.revision === base.revision && state.job?.id === base.jobId && !state.rebalance?.pending &&
    !state.pendingLeverage && !state.pendingConflict && !state.iocConflict && !state.autoRecovering &&
    row.ownedA === base.ownedA && row.ownedB === base.ownedB &&
    new D(accountPosFor(account, pair.legA.symbol)).eq(base.ownedA) &&
    new D(accountPosFor(account, pair.legB.symbol)).eq(base.ownedB);
}

/**
 * 与后端 P1-14 同口径的本批名义 USD 估算：
 * 同标的同计价币 1:1 双向组合（含 legacy makerLeg='A'/'B'）按单边计一次，避免双扣 2×；
 * 异标的或非 1:1 比例组合按两腿折算 USD 合计。
 */
export function estimateDraftBatchUsd(
  pair: PairConfig,
  legAQty: string | null | undefined,
  market: State['market'],
  account: Account | null,
): number | null {
  if (!legAQty) return null;
  const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
  const fxB = fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
  return estimatePairBatchUsd(pair, legAQty, market.gate.mark, market.short.mark, fxA, fxB);
}

export const koreaCaps = {
  maxEwyUsd: 'EWY 持仓上限 USD', maxDailyAddUsd: '每日新增上限 USD',
  minAvailableUsd: '保留可用保证金 USD', maxCarryBps: '日净付上限 bp',
} as const;
export interface RebalanceConfigDraft {
  forceDeltaUsd: string;
  maxEwyUsd: string;
  maxDailyAddUsd: string;
  minAvailableUsd: string;
  maxCarryBps: string;
  indexTarget: boolean;
  regularOnly: boolean;
  mode: RebalanceConfig['mode'];
  intervalMin: string;
  minDriftPct: string;
  minDeltaUsd: string;
  slippageBps: string;
  tierGuard: RebalanceConfig['tierGuard'];
}

export interface RebalanceDraftEnvelope {
  draft: RebalanceConfigDraft;
  syncedSig: string;
  syncedCfg: RebalanceConfig;
  serverUpdated: boolean;
  dirty: boolean;
}

export function rebalanceConfigSignature(cfg: RebalanceConfig): string {
  return JSON.stringify([
    cfg.mode,
    cfg.intervalMin,
    cfg.minDriftPct,
    cfg.minDeltaUsd, cfg.forceDeltaUsd, cfg.windowStartBeforeCloseMin, cfg.windowEndBeforeCloseMin,
    cfg.maxEwyUsd, cfg.maxDailyAddUsd, cfg.minAvailableUsd, cfg.maxCarryBps, cfg.regularOnly, cfg.indexTarget,
    cfg.slippageBps,
    cfg.tierGuard,
  ]);
}

export interface RebalanceConfirmSnapshot {
  cfgSig: string;
  enabled: boolean;
  pair: PairConfig;
}

export interface RebalanceLiveGuardState {
  cfgSig: string;
  enabled: boolean;
  pair: PairConfig;
  busy: boolean;
  unavailable: boolean;
  configured: boolean;
}

/** L091 / #85 P2-5：确认弹窗返回后用最新 ref 状态二次核对，防止弹窗期间 2s 轮询变更规则/组合被旧值覆盖。 */
export function checkRebalanceConfirmDrift(
  before: RebalanceConfirmSnapshot,
  after: RebalanceLiveGuardState,
): string | null {
  if (after.busy || after.unavailable || !after.configured) {
    return '确认期间服务状态或连接已变化，已取消提交，请刷新核对后再试。';
  }
  if (after.cfgSig !== before.cfgSig || after.enabled !== before.enabled) {
    return '确认期间服务端调仓规则或开关已变更，已取消提交，请核对最新规则后重试。';
  }
  if (!samePair(after.pair, before.pair)) {
    return '确认期间所选组合已切换，已取消提交，请重新核对后再试。';
  }
  return null;
}

export function rebalanceDraftFromConfig(cfg: RebalanceConfig): RebalanceConfigDraft {
  return {
    mode: cfg.mode,
    forceDeltaUsd: String(cfg.forceDeltaUsd),
    maxEwyUsd: String(cfg.maxEwyUsd ?? ''), maxDailyAddUsd: String(cfg.maxDailyAddUsd ?? ''),
    minAvailableUsd: String(cfg.minAvailableUsd ?? ''), maxCarryBps: String(cfg.maxCarryBps ?? ''),
    indexTarget: !!cfg.indexTarget, regularOnly: !!cfg.regularOnly,
    intervalMin: String(cfg.intervalMin),
    minDriftPct: String(cfg.minDriftPct),
    minDeltaUsd: String(cfg.minDeltaUsd),
    slippageBps: String(cfg.slippageBps),
    tierGuard: cfg.tierGuard,
  };
}

export function rebalanceDraftDirty(draft: RebalanceConfigDraft, cfg: RebalanceConfig): boolean {
  const initial = rebalanceDraftFromConfig(cfg);
  return (Object.keys(initial) as (keyof RebalanceConfigDraft)[]).some(k => initial[k] !== draft[k]);
}

function parseRebalanceNumber(
  raw: string,
  title: string,
  limits: { min: number; max: number },
  integer = false,
): { value: number } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: `请填写${title}（允许范围 ${limits.min} 至 ${limits.max}）` };
  const pattern = integer ? /^\d{1,6}$/ : /^\d{1,10}(?:\.\d{1,6})?$/;
  if (!pattern.test(trimmed)) {
    return { error: `${title}须为有效${integer ? '整数' : '正数'}（允许范围 ${limits.min} 至 ${limits.max}）` };
  }
  const numVal = Number(trimmed);
  if (!Number.isFinite(numVal) || numVal < limits.min || numVal > limits.max) {
    return { error: `${title}须在 ${limits.min} 至 ${limits.max} 之间` };
  }
  return { value: numVal };
}

/** 严格解析并校验自动调仓草稿（P2-2：空值/非法值/越界一律显式报错，严禁静默截断为下限）。 */
export function parseRebalanceConfigDraft(
  draft: RebalanceConfigDraft,
  base: RebalanceConfig,
  enabled: boolean,
): { config: RebalanceConfig } | { error: string } {
  if (draft.mode !== 'close' && draft.mode !== 'interval') return { error: '触发模式无效' };
  if (draft.tierGuard !== 'cap' && draft.tierGuard !== 'trim_anchor') return { error: '超档保护方式无效' };
  const intervalMin = parseRebalanceNumber(draft.intervalMin, '间隔（分钟）', REBALANCE_LIMITS.intervalMin, true);
  if ('error' in intervalMin) return intervalMin;
  const minDriftPct = parseRebalanceNumber(draft.minDriftPct, '最小偏离（%）', REBALANCE_LIMITS.minDriftPct);
  if ('error' in minDriftPct) return minDriftPct;
  const minDeltaUsd = parseRebalanceNumber(draft.minDeltaUsd, '最小调仓（USD）', REBALANCE_LIMITS.minDeltaUsd);
  if ('error' in minDeltaUsd) return minDeltaUsd;
  const force = parseRebalanceNumber(draft.forceDeltaUsd, '独立触发金额', REBALANCE_LIMITS.forceDeltaUsd);
  if ('error' in force) return force;
  const limits: Partial<RebalanceConfig> = {};
  for (const k of Object.keys(koreaCaps) as (keyof typeof koreaCaps)[]) {
    if (!draft[k].trim()) continue;
    const result = parseRebalanceNumber(draft[k], koreaCaps[k], REBALANCE_LIMITS[k]);
    if ('error' in result) return result;
    limits[k] = result.value;
  }
  const slippageBps = parseRebalanceNumber(draft.slippageBps, 'IOC 滑点（bp）', REBALANCE_LIMITS.slippageBps);
  if ('error' in slippageBps) return slippageBps;
  return {
    config: {
      enabled,
      mode: draft.mode,
      windowStartBeforeCloseMin: base.windowStartBeforeCloseMin,
      windowEndBeforeCloseMin: base.windowEndBeforeCloseMin,
      intervalMin: intervalMin.value,
      minDriftPct: minDriftPct.value,
      minDeltaUsd: minDeltaUsd.value,
      forceDeltaUsd: force.value, ...limits, regularOnly: draft.regularOnly, indexTarget: draft.indexTarget,
      slippageBps: slippageBps.value,
      tierGuard: draft.tierGuard,
    },
  };
}

export function availableToCloseForPair(state: Pick<State, 'owned' | 'ownedBySymbol'>, pair: PairConfig): string {
  if (isLegacyKoruPair(pair)) return availableToClose(state, pair.legB.venue as ShortVenue);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const legAQty = new Decimal(ownedMap[pair.legA.symbol] ?? '0');
  const expectedSign = signedFactor(pair.legA.side);
  if (legAQty.isZero() || legAQty.times(expectedSign).lte(0)) return '';
  return legAQty.abs().toFixed();
}

export function genericOwnershipError(
  state: State,
  pair: PairConfig,
  action: 'open' | 'close',
  qty: string,
): string | null {
  const { account } = state;
  if (!account) return null;
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const tracked = new Set<string>([...Object.keys(ownedMap), pair.legA.symbol, pair.legB.symbol]);
  for (const sym of tracked) {
    const owned = new Decimal(ownedMap[sym] ?? '0');
    const actual = new Decimal(accountPosFor(account, sym));
    if (!actual.eq(owned)) return `实仓与本模块记录不一致（${sym}），请先核对订单与持仓`;
  }
  for (const [sym, raw] of Object.entries(ownedMap)) {
    if (sym === pair.legA.symbol || sym === pair.legB.symbol) continue;
    if (!new Decimal(raw).isZero()) {
      return `当前持有其他合约仓位（${sym}），请先切回对应组合或平仓后再开新组合`;
    }
  }
  const legA = new Decimal(ownedMap[pair.legA.symbol] ?? '0');
  const legB = new Decimal(ownedMap[pair.legB.symbol] ?? '0');
  if (!legA.isZero() && legA.times(signedFactor(pair.legA.side)).lt(0)) {
    return `${pair.legA.symbol} 方向与所选组合相反，请核对组合方向`;
  }
  if (!legB.isZero() && legB.times(signedFactor(pair.legB.side)).lt(0)) {
    return `${pair.legB.symbol} 方向与所选组合相反，请核对组合方向`;
  }
  if (action === 'close') {
    const avail = legA.abs();
    if (avail.isZero() || new Decimal(qty).gt(avail)) return '超出本模块主腿可平股数';
  }
  return null;
}

export function matchedBase(owned: State['owned'], short: ShortVenue): string | null {
  const long = new Decimal(owned.GATE);
  const hedge = new Decimal(owned[short]).negated();
  const other = new Decimal(owned[short === 'BINANCE' ? 'OKX' : 'BINANCE']);
  return long.gte(0) && hedge.eq(long) && other.isZero() ? long.toFixed() : null;
}

export function availableToClose(state: Pick<State, 'owned'>, short: ShortVenue) {
  const base = matchedBase(state.owned, short);
  return base && new Decimal(base).gt(0) ? base : '';
}

export function ownershipError(state: State, plan: Pick<Plan, 'short' | 'pair' | 'action' | 'qty'>) {
  const pair = resolvePair(plan);
  if (state.portfolio) {
    if (!state.activePair || !samePair(state.activePair, pair) || (state.ownedPair && !samePair(state.ownedPair, pair))) {
      return '持仓归属与当前组合不符，请先核对';
    }
    // state 已按本组投影。第三合约余量和共享腿分量不符都必须保留，不能自行扣减或认领。
    const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
    const positions = state.account?.positionsBySymbol ?? {};
    const symbols = new Set([...Object.keys(owned), ...Object.keys(state.ownedBySymbol ?? {}), ...Object.keys(positions)]);
    for (const symbol of symbols) {
      const qty = new Decimal(owned[symbol] ?? '0');
      const recorded = state.ownedBySymbol?.[symbol];
      if (recorded != null && !qty.eq(recorded)) return '本组合约归属数量不一致，请先核对';
      if (symbol !== pair.legA.symbol && symbol !== pair.legB.symbol && !qty.isZero()) return '本组仍有其他合约持仓，请核对归属';
      if (positions[symbol] != null && !qty.eq(positions[symbol])) return '实仓与本组持仓不符，请先核对';
    }
  }
  if (!isLegacyKoruPair(pair)) return genericOwnershipError(state, pair, plan.action, plan.qty);
  const { account, owned } = state;
  if (!account) return null;
  for (const venue of LEGACY_VENUES) {
    if (!new Decimal(account.positions[venue]).eq(owned[venue])) return '实仓与本模块持仓不符，请先核对';
  }
  const base = matchedBase(owned, plan.short);
  if (plan.action === 'open') {
    if (base !== null) return null;
    const other: ShortVenue = plan.short === 'BINANCE' ? 'OKX' : 'BINANCE';
    if (availableToClose(state, other)) {
      return '当前持有 ' + VENUE[other] + ' 空腿持仓，请切回 ' + VENUE[other] + ' 或先平仓';
    }
    return '两腿持仓不匹配，请核对空腿场所及残腿';
  }
  if (!base || new Decimal(plan.qty).gt(base)) return '超出本模块可平股数';
  return null;
}

export function closeFingerprint(state: State, pair: PairConfig, row?: PortfolioRow) {
  if (row) return JSON.stringify([pairKey(pair), state.account?.uid, state.bindingVersion, row.revision, row.job?.id, row.ownedA, row.ownedB]);
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  return JSON.stringify([pairKey(pair), state.account?.uid, state.bindingVersion, state.revision, state.job?.id,
    owned[pair.legA.symbol], owned[pair.legB.symbol]]);
}

// A row is a draft source, never a substitute for the selected pair's live position and rules.
export function rowCloseDraft(state: State, row: PortfolioRow): Draft | null {
  if (!state.portfolio?.pairs.includes(row) || !state.account?.uid || !canAddToPair(row)) return null;
  const qty = new D(row.ownedA).abs().toFixed();
  return { ...entryDraft(row.pair), action: 'close', unit: 'quantity', qty, slice: qty, timed: false,
    closeBasis: { pct: 100, fingerprint: closeFingerprint(state, row.pair, row),
      positionVersion: state.activePair && samePair(state.activePair, row.pair) ? state.account.positionVersion ?? null : undefined } };
}

// 快捷比例只填主腿计划。名义组合平仓按两腿实际归属比例折回对冲腿，不能用当前标记价反算。
export function closeQuickAmounts(state: State, pair: PairConfig, now: number) {
  const { account, job, market: { gate, short } } = state;
  if (!account?.uid || state.accountError || !Number.isSafeInteger(account.at) || !(account.at <= now && now < account.at + 6000) ||
      !Array.isArray(account.openOrders) || account.openOrders.length || state.pendingLeverage || state.rebalance?.pending || state.autoRecovering ||
      state.pendingConflict || state.iocConflict || !isTradingPair(pair) ||
      (state.ownedPair && !samePair(state.ownedPair, pair)) || (state.activePair && !samePair(state.activePair, pair)) ||
      (job && (job.plan.dividendMandate || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck ||
        (job.status !== 'completed' && job.status !== 'stopped')))) return null;
  const legacy = isLegacyKoruPair(pair);
  const current = (q: Quote, leg: PairConfig['legA']) => q.venue === leg.venue &&
    (q.symbol === leg.symbol || (legacy && !q.symbol)) && Number.isSafeInteger(q.ruleAt) && q.ruleAt <= now && now < q.ruleAt + 30_000;
  if (!gate.rule || !short.rule || !current(gate, pair.legA) || !current(short, pair.legB)) return null;
  try {
    const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
    const a = new D(owned[pair.legA.symbol] ?? '0').times(signedFactor(pair.legA.side));
    const b = new D(owned[pair.legB.symbol] ?? '0').times(signedFactor(pair.legB.side));
    const minA = new D(gate.rule.min), minB = new D(short.rule.min);
    const stepA = new D(gate.rule.step), stepB = new D(short.rule.step);
    if (![a, b, minA, minB, stepA, stepB, new D(pair.ratio)].every(n => n.isFinite() && n.gt(0)) ||
        !a.mod(stepA).isZero() || !b.mod(stepB).isZero() || (pair.ratioMode === 'qty' && !a.times(pair.ratio).eq(b))) return null;
    if (ownershipError(state, { action: 'close', pair, short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', qty: a.toFixed() })) return null;
    if (state.portfolio) {
      const row = state.portfolio.pairs.find(r => r.key === pairKey(pair));
      if (!row || !samePair(row.pair, pair) || row.revision !== state.revision || row.job?.id !== job?.id ||
          row.residual || row.pending || row.pendingLeverage || row.dividendOwned ||
          !new D(row.ownedA).eq(owned[pair.legA.symbol]!) || !new D(row.ownedB).eq(owned[pair.legB.symbol]!)) return null;
    }
    const step = pairStep(pair, gate.rule.step, short.rule.step);
    const amount = (pct: number) => {
      const qa = a.times(pct).div(100).div(step).floor().times(step);
      const qb = qa.eq(a) ? b : b.times(qa).div(a).div(stepB).floor().times(stepB);
      if (qa.gt(1e12) || qa.dp() > 24 || qa.lt(minA) || qb.lt(minB) ||
          (qa.lt(a) && (a.minus(qa).lt(minA) || b.minus(qb).lt(minB)))) return '';
      return qa.toFixed();
    };
    return { 25: amount(25), 50: amount(50), 100: amount(100) };
  } catch { return null; }
}

export function leverageBarrier(state: State, now: number) {
  const { account, leverageBlocked, revision } = state;
  // The executor checks ownership, residuals and outstanding jobs/orders on this exact revision.
  if (leverageBlocked !== null || !Number.isSafeInteger(revision) || revision < 0) {
    return leverageBlocked || '尚未核实账户和任务，请刷新';
  }
  if (!account?.uid || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请重新核对';
  return null;
}

export function pairLeverageDraft(state: State, pair: PairConfig, now: number) {
  const { account, market, bindingVersion, revision, leverageConflicts } = state;
  const legs = [pair.legA, pair.legB];
  const rows = legs.map((leg, i) => ({
    leg, ...legLeverageLimit(pair, i ? 'B' : 'A', i ? market.short : market.gate, account, now),
  }));
  const [a, b] = rows.map(r => r.limit?.approval);
  const conflicts = legs.some(leg => leverageConflicts?.[leg.symbol]?.length || leverageConflicts?.['*']?.length);
  const error = !isTradingPair(pair) ? READ_ONLY_MARKET :
    !state.activePair || !samePair(pair, state.activePair) || !bindingVersion || !state.configured
      ? pairLeverageErrors.changed :
    state.pendingLeverage ? '请先核实上次杠杆调整' :
    conflicts ? '其他组合占用本配对合约，请在账户与杠杆中核对' :
    leverageBarrier(state, now) || rows.find(r => r.error)?.error ||
    (account?.openBlocked && account.openBlocked !== pendingPeerLeverage && rows.some(r => r.limit?.held !== '0')
      ? pairLeverageErrors.margin : null);
  const done = !!a && !!b && [a, b].every(leg => leg.expectedLeverage === leg.leverage);
  const request = !error && !done && account && a && b ? {
    uid: account.uid, portfolioKey: pairKey(pair), bindingVersion, revision, maxPair: [a, b],
    ...(account.positionVersion && { positionVersion: account.positionVersion }),
  } : null;
  return { rows, error, done, request };
}

export function leverageDraft(state: State, venue: Venue, target: string, now: number, symbol?: string) {
  if (!isTradingVenue(venue) || (symbol !== undefined && !isTradingSymbol(venue, symbol))) {
    return { error: '该合约不支持调整杠杆', detail: '', request: null };
  }
  const { account, market, revision } = state;
  const effectiveSymbol = symbol && parseSymbolInfo(symbol) ? symbol : (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : '');
  const conflicts = state.leverageConflicts?.['*'] ?? state.leverageConflicts?.[effectiveSymbol];
  const blocked = state.pendingLeverage ? '请先核实上次杠杆调整' : conflicts?.join('；') || leverageBarrier(state, now);
  if (!account || blocked) return { error: blocked, detail: '', request: null };
  const marginIssue = (amount: string | null) => {
    if (!amount || !new D(amount).gt(0) || !new D(amount).gt(account.available)) return null;
    const peers = state.portfolio?.pairs.filter(row => !state.activePair || !samePair(row.pair, state.activePair)) ?? [];
    return leverageReserveConflict(effectiveSymbol, new D(amount).minus(account.available), peers) ??
      '可用保证金不足以降低杠杆';
  };
  const marginBlocked = account.openBlocked && account.openBlocked !== pendingPeerLeverage;
  const isLegacy = isLegacyVenue(venue) && effectiveSymbol === legacyKoruSymbol(venue);
  if (!isLegacy) {
    if (!effectiveSymbol) return { error: '请选择有效合约', detail: '', request: null };
    const expectedPosition = accountPosFor(account, effectiveSymbol);
    const expectedLeverage = accountLevFor(account, effectiveSymbol) ?? '';
    const valid = /^[1-9]\d{0,2}$/.test(target);
    let maxLev: string | null = null;
    let additionalIM: string | null = null;
    let tierErr: string | null = valid ? null : '目标杠杆须为 1 至 999 的整数';
    const q = market.gate.symbol === effectiveSymbol ? market.gate : market.short.symbol === effectiveSymbol ? market.short : null;
    const tiers = accountRisksFor(account, effectiveSymbol) ?? q?.rule?.tiers;
    if (venue === 'ASTER') {
      const fail = (error: string) => ({ error, detail: '', request: null });
      if (!currentAsterQuote(q, effectiveSymbol, now) || !tiers?.length) return fail(pairLeverageErrors.rules);
      if (!/^[1-9]\d{0,2}$/.test(expectedLeverage)) return fail(pairLeverageErrors.invalid);
      if (!new D(expectedPosition).isZero()) {
        if (!q.mark || !Number.isSafeInteger(q.markAt) || q.markAt <= (q.bookSpec?.validAfter ?? 0) ||
            q.markAt > now + 1000 || now - q.markAt >= 12_000 || !fxRateForCoin(quoteCoinOf(effectiveSymbol), account.assetPrices)) {
          return fail(pairLeverageErrors.price);
        }
        try {
          const mark = new D(q.mark);
          if (!mark.isFinite() || !mark.gt(0)) return fail(pairLeverageErrors.price);
        } catch { return fail(pairLeverageErrors.price); }
        if (accountMaxLevFor(account, effectiveSymbol) === null) return fail(pairLeverageErrors.position);
      }
    }
    if (!tierErr && tiers?.length) {
      const shares = new Decimal(expectedPosition).abs();
      let notUsd = new Decimal(0);
      if (!shares.isZero() && q?.mark) {
        const fx = fxRateForCoin(quoteCoinOf(effectiveSymbol), account.assetPrices);
        if (fx) notUsd = shares.times(q.mark).times(fx);
      }
      if (venue === 'HYPERLIQUID' && !shares.isZero() && !notUsd.gt(0)) tierErr = '缺少主盘标记价或 USDC 估值，请刷新后核对杠杆';
      const picked = tierErr ? null : pickTierForNotional(tiers, notUsd);
      const posMax = !shares.isZero() ? accountMaxLevFor(account, effectiveSymbol) : undefined;
      if (venue === 'ASTER' && (!picked || notUsd.lt(tiers[picked.tier - 1]!.min))) {
        return { error: pairLeverageErrors.tier, detail: '', request: null };
      }
      if (picked) {
        const cap = posMax ? Decimal.min(picked.maxLeverage, posMax) : new Decimal(picked.maxLeverage);
        maxLev = cap.toFixed();
        if (new Decimal(target).gt(cap)) tierErr = `目标杠杆超过当前档位上限 ${maxLev}×`;
        if (!shares.isZero() && expectedLeverage && new Decimal(target).lt(expectedLeverage)) {
          additionalIM = notUsd.times(new Decimal(1).div(target).minus(new Decimal(1).div(expectedLeverage))).toFixed();
        }
      }
    }
    const error = marginBlocked && !new D(expectedPosition).isZero() ? '账户保证金率不足，暂不能带仓调整杠杆' :
      tierErr ?? marginIssue(additionalIM) ?? (expectedLeverage === target ? '目标倍数与当前杠杆相同' : null);
    const detail = [
      maxLev ? `当前档位上限 ${maxLev}×` : (new Decimal(expectedPosition).isZero() ? '空仓，提交时核对首档上限' : ''),
      additionalIM && new Decimal(additionalIM).gt(0)
        ? '预计新增初始保证金 ' + new Decimal(additionalIM).toDecimalPlaces(4, Decimal.ROUND_CEIL).toFixed() + ' USD'
        : '',
    ].filter(Boolean).join(' · ');
    const request = error ? null : {
      venue, symbol: effectiveSymbol, leverage: target, uid: account.uid,
      expectedLeverage, expectedPosition, revision,
      ...(account.positionVersion && { positionVersion: account.positionVersion }),
    };
    return { error, detail, request };
  }
  const expectedPosition = account.positions[venue], expectedLeverage = account.leverage[venue];
  // In a custom pair KORU may be either leg, even when both contracts use the same venue.
  const quote = koruQuote(market, venue);
  if (!quote && !new Decimal(expectedPosition).isZero()) {
    return { error: '请先切换到目标合约对应的行情', detail: '', request: null };
  }
  const check = quote
    ? leverageCheck(quote, marginBlocked ? account : { ...account, openBlocked: null }, venue, target, now)
    : { error: /^[1-9]\d{0,2}$/.test(target) ? null : '目标杠杆须为 1 至 999 的整数', maxLeverage: null, additionalIM: null };
  const error = marginIssue(check.additionalIM) ?? check.error ?? (expectedLeverage === target ? '目标倍数与当前杠杆相同' : null);
  const detail = [
    !quote ? '空仓，提交时核对首档上限' : check.maxLeverage && '当前档位上限 ' + check.maxLeverage + '×',
    check.additionalIM && check.additionalIM !== '0' &&
      '预计新增初始保证金 ' + new Decimal(check.additionalIM).toDecimalPlaces(4, Decimal.ROUND_CEIL).toFixed() + ' USDT',
  ].filter(Boolean).join(' · ');
  const request = error ? null : { venue, leverage: target, uid: account.uid, expectedLeverage, expectedPosition, revision,
    ...(account.positionVersion && { positionVersion: account.positionVersion }) };
  return { error, detail, request };
}

export function canSettleLeverage(state: State, now: number) {
  const { pendingLeverage, account } = state;
  if (!pendingLeverage || !account || leverageBarrier(state, now) || account.at < pendingLeverage.requestedAt + 120000) return false;
  const sym = pendingLeverage.symbol ?? (isLegacyVenue(pendingLeverage.venue) ? legacyKoruSymbol(pendingLeverage.venue) : '');
  return Boolean(sym && accountLevFor(account, sym));
}

export function canArchiveMissing(state: State, now: number) {
  const { job, account, absentAfter } = state;
  const pending = job?.pending;
  const fokPending = !!pending && isJobFok(job?.plan?.mode, pending);
  return job?.status === 'review' && !job.ioc && fokPending &&
    Number.isFinite(absentAfter) && absentAfter !== null &&
    !state.pendingId && !state.pendingPositive && !state.pendingConflict && state.pendingFill === '0' &&
    now >= absentAfter && now < absentAfter - 120000 + 86400000 &&
    !!account && !state.accountError && Number.isSafeInteger(account.at) &&
    account.at >= absentAfter && now >= account.at && now < account.at + 6000 && account.openOrders.length === 0 &&
    LEGACY_VENUES.every(v => new Decimal(account.positions[v]).isZero());
}

export type ConflictSlot = 'pending' | 'ioc';
export interface ResolveConflictTarget {
  slot: ConflictSlot;
  intent: NonNullable<Job['pending']>;
  orderId: string | null;
  uid: string;
  revision: number;
  expectedGate: string;
  expectedBinance: string;
  expectedOkx: string;
  positionVersion?: string;
}

export function allUnsettledConflicted(state: State): boolean {
  const job = state.job;
  if (!job || job.status !== 'review') return false;
  const hasPending = Boolean(job.pending), hasIoc = Boolean(job.ioc);
  if (!hasPending && !hasIoc) return false;
  return (!hasPending || state.pendingConflict) && (!hasIoc || Boolean(state.iocConflict));
}

export function conflictResolveBarrier(state: State, now: number, slot: ConflictSlot): string | null {
  const { job, account } = state;
  if (!job || job.status !== 'review') return '当前状态不能核实冲突委托';
  if (job.plan && !isLegacyExecution(job.plan)) return '当前执行模式冲突请使用通用对账或外部全平交接';
  const intent = job[slot];
  const hasConflict = slot === 'ioc' ? Boolean(state.iocConflict) : state.pendingConflict;
  if (!intent || !hasConflict) return '该委托无冲突标记';
  if (slot === 'ioc' && job.pending) return '请先核清 Gate 挂单，再结清对冲冲突';
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return '尚未核实账户和任务，请刷新';
  if (!account?.uid || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请刷新';
  if (account.openOrders.length > 0) return 'KORU 仍有挂单，请先到 CrossEx 撤单后刷新';
  return null;
}

export function resolveConflictTarget(state: State, now: number, slot: ConflictSlot): ResolveConflictTarget | null {
  if (conflictResolveBarrier(state, now, slot)) return null;
  const job = state.job!, account = state.account!;
  const intent = job[slot]!;
  return {
    slot,
    intent,
    orderId: slot === 'ioc' ? (state.iocId ?? null) : state.pendingId,
    uid: account.uid,
    revision: state.revision,
    expectedGate: account.positions.GATE,
    expectedBinance: account.positions.BINANCE,
    expectedOkx: account.positions.OKX,
    ...(account.positionVersion !== undefined ? { positionVersion: account.positionVersion } : {}),
  };
}

export function resolveConflictTargets(state: State, now: number): ResolveConflictTarget[] {
  const out: ResolveConflictTarget[] = [];
  for (const slot of ['pending', 'ioc'] as const) {
    const target = resolveConflictTarget(state, now, slot);
    if (target) out.push(target);
  }
  return out;
}

export function canHandoffConflict(state: State, now: number, rebalance = false): boolean {
  const { account, job, unknownIocHandoffAfter } = state;
  const after = unknownIocHandoffAfter ?? state.conflictHandoffAfter;
  if (state.autoRecovering) return false;
  if (unknownIocHandoffAfter != null) {
    if (rebalance || !state.bindingVersion || state.conflictHandoffAfter != null || state.rebalance?.pending ||
        job?.status !== 'review' || !job.pending || job.ioc || !isGenericLimitIoc(job.pending) || isLegacyExecution(job.plan) ||
        state.pendingConflict || state.pendingId || state.pendingPositive || state.pendingFill !== '0' ||
        state.pendingLeverage || (account && !account.positionsBySymbol)) return false;
  } else if (rebalance) {
    const pending = state.rebalance?.pending;
    if (!pending?.conflict || !pending.clientOrderId || state.job?.status === 'running' || state.job?.pending || state.job?.ioc) return false;
  } else if (!allUnsettledConflicted(state) || state.rebalance?.pending ||
      (state.job?.pending && !state.job.pending.text) || (state.job?.ioc && !state.job.ioc.text)) return false;
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return false;
  if (after == null || !Number.isSafeInteger(after) || now < after) return false;
  // 共享仓位已外部平掉时分组读数可能不可得。绑定 UID 只用于显式申请交接，空仓由服务端重新双读。
  if (!account) return Boolean(state.configured && state.portfolio && state.conflictUid);
  if (!account?.uid || state.accountError) return false;
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return false;
  if (account.at < after) return false;
  if (account.openOrders.length > 0) return false;
  if (!LEGACY_VENUES.every(v => new Decimal(account.positions[v]).isZero())) return false;
  return Object.values(account.positionsBySymbol ?? {}).every(q => new Decimal(q).isZero());
}

export type ResidualSummary =
  | { kind: 'matched'; pairedQty: string; shortVenue: ShortVenue | null }
  | { kind: 'abnormal'; reason: string }
  | {
    kind: 'residual';
    pairedQty: string;
    residualQty: string;
    residualSide: 'long' | 'short';
    excessVenue: LegacyVenue;
    missingVenue: LegacyVenue;
    shortVenue: ShortVenue;
  };

export function residualSummary(positions: Record<LegacyVenue, string>, fallbackShort?: ShortVenue): ResidualSummary {
  const gate = new Decimal(positions.GATE);
  const bn = new Decimal(positions.BINANCE);
  const okx = new Decimal(positions.OKX);
  if (gate.lt(0) || bn.gt(0) || okx.gt(0)) {
    return { kind: 'abnormal', reason: '持仓方向异常，请到 CrossEx 人工核查' };
  }
  if (!bn.isZero() && !okx.isZero()) {
    return { kind: 'abnormal', reason: 'Binance 与 OKX 同时持有空仓，请到 CrossEx 人工核查' };
  }
  const shortVenue: ShortVenue | null = !bn.isZero() ? 'BINANCE' : !okx.isZero() ? 'OKX' : (fallbackShort ?? null);
  if (!shortVenue) {
    if (gate.isZero()) return { kind: 'matched', pairedQty: '0', shortVenue: null };
    return { kind: 'abnormal', reason: '缺少目标空腿场所，请先核对计划' };
  }
  const shortAbs = new Decimal(positions[shortVenue]).negated();
  const diff = gate.minus(shortAbs);
  if (diff.isZero()) {
    return { kind: 'matched', pairedQty: gate.toFixed(), shortVenue: gate.gt(0) ? shortVenue : null };
  }
  if (diff.gt(0)) {
    return {
      kind: 'residual',
      pairedQty: shortAbs.toFixed(),
      residualQty: diff.toFixed(),
      residualSide: 'long',
      excessVenue: 'GATE',
      missingVenue: shortVenue,
      shortVenue,
    };
  }
  return {
    kind: 'residual',
    pairedQty: gate.toFixed(),
    residualQty: diff.negated().toFixed(),
    residualSide: 'short',
    excessVenue: shortVenue,
    missingVenue: 'GATE',
    shortVenue,
  };
}

export function inferGateAvgPrice(job: Job): string | null {
  if (job.pendingHedge && new Decimal(job.pendingHedge.gateAvgPrice).gt(0)) {
    return job.pendingHedge.gateAvgPrice;
  }
  const wantSide = job.plan.action === 'open' ? 'BUY' : 'SELL';
  const wantReduce = job.plan.action === 'close';
  const gateOrder = (job.lastOrders ?? []).find(o =>
    o.venue === 'GATE' && o.side === wantSide && o.reduceOnly === wantReduce &&
    new Decimal(o.filled).gt(0) && o.average !== null && new Decimal(o.average).gt(0),
  );
  return gateOrder?.average ?? null;
}

export function resumeHedgeScope(state: State, now: number) {
  const { job, account } = state;
  if (!job || !isLegacyExecution(job.plan) || !['paused', 'review'].includes(job.status) || job.pending || job.ioc || job.stopRequested ||
      !account?.uid || state.accountError || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000 ||
      account.openOrders.length) return null;
  for (const v of LEGACY_VENUES) {
    if (!new Decimal(account.positions[v]).eq(state.owned[v])) return null;
  }
  const res = residualSummary(state.owned, job.plan.short);
  const expectedSide = job.plan.action === 'open' ? 'long' : 'short';
  if (res.kind !== 'residual' || res.shortVenue !== job.plan.short || res.residualSide !== expectedSide) return null;
  const gateAvgPrice = inferGateAvgPrice(job);
  if (!gateAvgPrice) return null;
  if (job.plan.action === 'open') {
    if (state.pendingLeverage || account.openBlocked) return null;
    if (!new Decimal(account.leverage[job.plan.short]).eq(job.plan.shortLeverage)) return null;
    if (isFokMode(job.plan.mode) && new Decimal(job.done).plus(res.residualQty).lt(job.plan.qty) &&
        !new Decimal(account.leverage.GATE).eq(job.plan.gateLeverage)) return null;
  }
  return { uid: account.uid, residualQty: res.residualQty, revision: state.revision, gateAvgPrice, mode: job.plan.mode ?? 'fok' };
}

export function balanceBarrier(state: State, now: number, strategy: BalanceStrategy, fallbackShort?: ShortVenue, pair?: PairConfig): string | null {
  if (!state.configured) return '请先连接专用 CrossEx 账户';
  const { account, job } = state;
  if (!account || state.accountError) return '等待有效的账户快照';
  if (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000) return '账户现场已过期，请刷新';
  if (!job) return '未找到对应任务记录，请刷新核对';
  if (state.balanceCloseReview) return '平仓原号冲突，请先核对原单及持仓并停止或交接';
  if (strategy === 'hedge' && (job.plan.exit || job.conditionalExit)) return '条件退出残腿仅允许只减，请核对原仓';
  const targetPair = pair ?? resolvePair(job.plan);
  const isLegacy = isLegacyKoruPair(targetPair);
  if (account.openOrders.length > 0) return isLegacy ? 'KORU 仍有挂单，请先核对' : '当前仍有挂单，请先核对';
  if (job.status === 'running') return '请先暂停或停止当前任务后再一键平衡';
  if (job.pending || job.ioc) return '存在未决委托，请先核对订单与持仓';
  if (state.rebalance?.pending) return '存在待核调仓委托，请先核对调仓';
  if (!isLegacy) {
    if (!isTradingPair(targetPair)) return '当前组合仅限查看，不支持一键平衡';
    if (targetPair.ratioMode !== 'qty') return '名义配比组合请使用调仓卡片对齐';
    const hasDividend = Boolean(job.plan.dividendMandate || state.portfolio?.pairs.some(row => samePair(row.pair, targetPair) && row.dividendOwned));
    if (hasDividend) return '除息持仓请走除息流程处理';
    if (strategy === 'hedge' && pepeOpeningIssue(targetPair)) return 'PEPE 组合当前仅支持只减平仓，暂不能补齐缺失腿';
    const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
    for (const leg of [targetPair.legA, targetPair.legB]) {
      if (!new Decimal(accountPosFor(account, leg.symbol)).eq(ownedMap[leg.symbol] ?? '0')) {
        return '实仓与本模块持仓不符，请先核对';
      }
    }
    if (strategy === 'hedge' && state.pendingLeverage) return '杠杆变更结果待核对，暂不能补齐缺失腿';
    if (strategy === 'hedge' && account.openBlocked) return account.openBlocked;
    const res = residualInfoForPair(ownedMap, targetPair);
    if (res.kind === 'abnormal') return res.reason;
    if (res.kind === 'matched') return '两腿持仓已平衡，无需操作';
    return null;
  }
  for (const v of LEGACY_VENUES) {
    if (!new Decimal(account.positions[v]).eq(state.owned[v])) return '实仓与本模块持仓不符，请先核对';
  }
  if (strategy === 'hedge' && state.pendingLeverage) return '杠杆变更结果待核对，暂不能补齐缺失腿';
  if (strategy === 'hedge' && account.openBlocked) return account.openBlocked;
  const res = residualSummary(state.owned, job.plan.short ?? fallbackShort);
  if (res.kind === 'abnormal') return res.reason;
  if (res.kind === 'matched') return '两腿持仓已平衡，无需操作';
  return null;
}

export function formatMarginRate(rate?: string | null, margin?: string | null): string {
  if (!rate || !margin) return '—';
  try {
    const m = new Decimal(margin), r = new Decimal(rate);
    if (!m.isFinite() || m.lte(0) || !r.isFinite()) return '—';
    return formatDecimal(r.times(100).toFixed(), 1) + '%';
  } catch { return '—'; }
}

export type RiskLevel = 'normal' | 'warn' | 'danger' | 'unknown';

export interface RiskTrack {
  pct: number | null;
  level: RiskLevel;
  label: string;
  atLimit: boolean;
  exceeded: boolean;
  warnAt: number;
  dangerAt: number;
}

export interface RiskThermometerView {
  mmr: RiskTrack;
  imr: RiskTrack;
  overall: RiskLevel;
  openBlocked: string | null;
}

const RISK_LEVEL_RANK: Record<RiskLevel, number> = {
  normal: 0,
  unknown: 1,
  warn: 2,
  danger: 3,
};

/**
 * 将 Gate CrossEx 倒数口径（权益 / 保证金）换算为风险占用百分比（保证金 / 权益 × 100%）。
 * - 保证金缺失、非有限或为负时返回 null，避免脏数据误显 0% 安全。
 * - 空仓（margin === 0）直接返回 0，避免 Gate 占位值（0、9999.99、空串）误报高危。
 * - 有保证金但权益缺失、非有限或 <= 0 时保守返回 100%。
 * - 同时取直接比值与倒数换算的较大值（保守口径），ROUND_HALF_UP 保留 2 位小数，封顶 999.99%。
 */
export function gateRiskPct(
  margin?: string | null,
  equity?: string | null,
  reciprocalRate?: string | null,
): number | null {
  if (margin == null || margin.trim() === '') return null;
  let m: InstanceType<typeof Decimal>;
  try { m = new Decimal(margin); } catch { return null; }
  if (!m.isFinite() || m.lt(0)) return null;
  if (m.isZero()) return 0;

  if (equity == null || equity.trim() === '') return 100;
  let e: InstanceType<typeof Decimal>;
  try { e = new Decimal(equity); } catch { return 100; }
  if (!e.isFinite() || e.lte(0)) return 100;

  const direct = m.div(e).times(100);
  let inv: InstanceType<typeof Decimal> | null = null;
  if (reciprocalRate != null && reciprocalRate.trim() !== '') {
    try {
      const r = new Decimal(reciprocalRate);
      if (r.isFinite()) inv = r.lte(0) ? new Decimal(100) : new Decimal(100).div(r);
    } catch { /* ignore malformed reciprocalRate and fall back to direct ratio */ }
  }
  const combined = inv ? Decimal.max(direct, inv) : direct;
  return Decimal.min(999.99, Decimal.max(0, combined)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

export function classifyRiskLevel(pct: number | null, warnAt: number, dangerAt: number): RiskLevel {
  if (pct === null || !Number.isFinite(pct)) return 'unknown';
  if (pct >= dangerAt) return 'danger';
  if (pct >= warnAt) return 'warn';
  return 'normal';
}

function buildRiskTrack(
  pct: number | null,
  warnAt: number,
  dangerAt: number,
  labels: { normal: string; warn: string; danger: string; limit: string; unknown: string },
): RiskTrack {
  const level = classifyRiskLevel(pct, warnAt, dangerAt);
  const atLimit = pct !== null && pct >= 100;
  const exceeded = pct !== null && pct > 100;
  const label = atLimit ? labels.limit : labels[level];
  return { pct, level, label, atLimit, exceeded, warnAt, dangerAt };
}

export function positionRiskThermometer(account: Pick<
  Account,
  'equity' | 'initialMargin' | 'maintenanceMargin' | 'initialMarginRate' | 'maintenanceMarginRate' | 'openBlocked'
>): RiskThermometerView {
  const mmrPct = gateRiskPct(account.maintenanceMargin, account.equity, account.maintenanceMarginRate);
  const imrPct = gateRiskPct(account.initialMargin, account.equity, account.initialMarginRate);
  const mmr = buildRiskTrack(mmrPct, 55, 75, {
    normal: '安全',
    warn: '注意',
    danger: '高危',
    limit: '强平线',
    unknown: '待核实',
  });
  const imr = buildRiskTrack(imrPct, 70, 85, {
    normal: '充裕',
    warn: '偏高',
    danger: '紧张',
    limit: '已满',
    unknown: '待核实',
  });
  let overall: RiskLevel = RISK_LEVEL_RANK[mmr.level] >= RISK_LEVEL_RANK[imr.level] ? mmr.level : imr.level;
  const openBlocked = account.openBlocked?.trim() || null;
  if (openBlocked) {
    if (mmr.atLimit || imr.atLimit) overall = 'danger';
    else if (RISK_LEVEL_RANK[overall] < RISK_LEVEL_RANK.warn) overall = 'warn';
  }
  return { mmr, imr, overall, openBlocked };
}

export type LegFundingStatus = 'ok' | 'unselected' | 'stale' | 'missing' | 'settling';

export interface LegFundingInfo {
  venue: Venue;
  status: LegFundingStatus;
  rate: string | null;
  rateText: string;
  nextFunding: number | null;
  countdown: string | null;
  estimatedFee: string | null;
  tone: 'up' | 'down' | undefined;
  note: string | null;
}

// 只显示本合约可核对的标记和费率。Deribit 以 8 小时为报价口径，连续计费。
export function quoteView(quote: Pick<Quote, 'venue' | 'mark' | 'markAt' | 'funding' | 'nextFunding' | 'bookSpec' | 'fundingAt' | 'intervalHours'>, now: number) {
  const spec = quote.bookSpec;
  const expired = !Number.isSafeInteger(quote.markAt) || quote.markAt <= 0 || quote.markAt > now + 1000
    || now - quote.markAt >= 12000 || Boolean(spec && (now - spec.at >= 30_000 || quote.markAt <= (spec.validAfter ?? 0)));
  const continuous = quote.venue === 'DERIBIT';
  const hourly = quote.venue === 'KRAKEN' || quote.venue === 'LIGHTER';
  // OKX 的费率按分钟计算，独立于秒级标记价，沿用 readMark 的源时间上限。
  const maxAge = quote.venue === 'OKX' ? REST_FUNDING_MAX_AGE_MS : 20_000;
  const priorPeriod = quote.venue === 'OKX' && quote.intervalHours && quote.nextFunding && quote.fundingAt !== undefined
    && quote.fundingAt < quote.nextFunding - quote.intervalHours * 3600000;
  const fundingCurrent = quote.fundingAt === undefined || (Number.isSafeInteger(quote.fundingAt)
    && quote.fundingAt > 0 && quote.fundingAt <= now + 1000 && now - quote.fundingAt < maxAge && !priorPeriod);
  const next = !expired && fundingCurrent && !continuous && quote.nextFunding && Number.isSafeInteger(quote.nextFunding) && quote.nextFunding > now
    ? quote.nextFunding : null;
  const rate = !expired && quote.funding && /^-?\d+(?:\.\d+)?$/.test(quote.funding) && (continuous || next !== null)
    ? formatDecimal(new Decimal(quote.funding).times(100).toFixed(), 8) + '%' : '—';
  const period = continuous ? '8 小时' : hourly ? '1 小时' : '';
  return { expired, continuous, next, rate, period };
}

export function formatFundingCountdown(nextFunding: number, now: number): string {
  const totalSec = Math.floor(Math.max(0, nextFunding - now) / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return days > 0 ? `${days}天 ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

export function legFundingInfo(
  venue: Venue,
  signedQty: string,
  detailMark: string | undefined,
  quote: Pick<Quote, 'mark' | 'markAt' | 'funding' | 'nextFunding' | 'bookSpec' | 'fundingAt' | 'intervalHours'> | null,
  now: number,
): LegFundingInfo {
  if (!quote) {
    return {
      venue, status: 'unselected', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '切至 ' + VENUE[venue] + ' 查看',
    };
  }
  const staleOkx = venue === 'OKX' && quote.nextFunding !== null && quote.nextFunding > now
    && quoteView({ ...quote, venue }, now).next === null;
  if (staleOkx || !Number.isFinite(quote.markAt) || quote.markAt <= 0 || quote.markAt > now + 1000 || now - quote.markAt >= 12000) {
    return {
      venue, status: 'stale', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '行情过期',
    };
  }
  if (quote.funding === null || quote.nextFunding === null || !Number.isFinite(quote.nextFunding)) {
    return {
      venue, status: 'missing', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '待刷新',
    };
  }
  let rate: InstanceType<typeof Decimal>;
  try { rate = new Decimal(quote.funding); } catch {
    return {
      venue, status: 'missing', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '待刷新',
    };
  }
  if (!rate.isFinite()) {
    return {
      venue, status: 'missing', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '待刷新',
    };
  }
  if (quote.nextFunding <= now) {
    return {
      venue, status: 'settling', rate: null, rateText: '—', nextFunding: null, countdown: null,
      estimatedFee: null, tone: undefined, note: '结算中',
    };
  }
  const rateText = formatDecimal(rate.times(100).toFixed(), 6, { signed: true }) + '%';
  const countdown = formatFundingCountdown(quote.nextFunding, now);
  let qty: InstanceType<typeof Decimal>;
  try { qty = new Decimal(signedQty); } catch {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '持仓无效',
    };
  }
  if (!qty.isFinite()) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '持仓无效',
    };
  }
  if (qty.isZero()) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '空仓',
    };
  }
  const rawMark = detailMark ?? quote.mark;
  if (!rawMark) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '缺标记价',
    };
  }
  let mark: InstanceType<typeof Decimal>;
  try { mark = new Decimal(rawMark); } catch {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '缺标记价',
    };
  }
  if (!mark.isFinite() || mark.lte(0)) {
    return {
      venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
      estimatedFee: null, tone: undefined, note: '缺标记价',
    };
  }
  // 正收负付：多仓正费率付资费（负），空仓正费率收资费（正）
  const cashflow = qty.negated().times(mark).times(rate).toFixed();
  return {
    venue, status: 'ok', rate: rate.toFixed(), rateText, nextFunding: quote.nextFunding, countdown,
    estimatedFee: cashflow, tone: spreadTone(cashflow), note: null,
  };
}

export interface FundingSummary {
  kind: 'flat' | 'same-window' | 'diff-window' | 'unselected' | 'partial';
  netFee: string | null;
  tone: 'up' | 'down' | undefined;
  unselectedVenue: Venue | null;
}

export function summarizeLegFunding(
  legs: readonly LegFundingInfo[],
  positions: Record<LegacyVenue, string>,
  hasMismatch: boolean,
  showPairEarnings: boolean,
): { summary: FundingSummary; note: string } {
  const activeLegs = legs.filter(leg => {
    try {
      if (!isLegacyVenue(leg.venue)) return false;
      const q = new Decimal(positions[leg.venue]);
      return q.isFinite() && !q.isZero();
    } catch { return false; }
  });
  const suffix = [
    hasMismatch ? '当前实仓与本模块有差异，资费按实仓估算' : null,
    showPairEarnings ? '本配对累计资金费与下期年化见「收益明细」' : '按当前实仓估算，实际资金费以入账为准',
  ].filter(Boolean).join(' · ');
  if (activeLegs.length === 0) {
    return {
      summary: { kind: 'flat', netFee: null, tone: undefined, unselectedVenue: null },
      note: '',
    };
  }
  const unselected = activeLegs.find(leg => leg.status === 'unselected') ?? null;
  if (unselected) {
    return {
      summary: { kind: 'unselected', netFee: null, tone: undefined, unselectedVenue: unselected.venue },
      note: VENUE[unselected.venue] + ' 资费未加载，切至该空腿查看 · ' + suffix,
    };
  }
  if (activeLegs.length === 2) {
    const [a, b] = activeLegs;
    if (a.estimatedFee !== null && b.estimatedFee !== null && a.nextFunding !== null && b.nextFunding !== null) {
      if (Math.abs(a.nextFunding - b.nextFunding) <= 60_000) {
        const netFee = new Decimal(a.estimatedFee).plus(b.estimatedFee).toFixed();
        return {
          summary: { kind: 'same-window', netFee, tone: spreadTone(netFee), unselectedVenue: null },
          note: '正收负付（按实仓 × 标记价 × 当前单期费率，仅代表最近同窗结算）· ' + suffix,
        };
      }
      return {
        summary: { kind: 'diff-window', netFee: null, tone: undefined, unselectedVenue: null },
        note: '两腿结算时间不同，按各腿单期分别估算 · ' + suffix,
      };
    }
  }
  return {
    summary: { kind: 'partial', netFee: null, tone: undefined, unselectedVenue: null },
    note: '正收负付（按实仓 × 标记价 × 当前单期费率估算）· ' + suffix,
  };
}

export function koruQuote(market: State['market'], venue: LegacyVenue): Quote | null {
  const { gate, short } = market;
  const exact = [gate, short].find(q => q.venue === venue && q.symbol === legacyKoruSymbol(venue));
  if (exact) return exact;
  // 旧版本的固定 KORU 快照两腿都没有 symbol。
  if (gate.symbol || short.symbol || gate.venue !== 'GATE' || (short.venue !== 'BINANCE' && short.venue !== 'OKX')) return null;
  return venue === 'GATE' ? gate : venue === short.venue ? short : null;
}

export interface CalibratedLegView {
  entryPrice: string | undefined;
  rawEntryPrice: string | undefined;
  unrealizedPnl: string | undefined;
  rawUnrealizedPnl: string | undefined;
  calibrated: boolean;
  pnlDelta: string | undefined;
  repairRealizedPnl: string | undefined;
  repairCount: number;
  unavailableReason: string | undefined;
}

export function calibratedLegView(
  detail: PositionDetail | undefined,
  cal: PositionPnlCalibration | undefined,
): CalibratedLegView {
  if (cal?.status === 'adjusted' && cal.entryPrice !== undefined && cal.unrealizedPnl !== undefined) {
    return {
      entryPrice: cal.entryPrice,
      rawEntryPrice: detail?.entryPrice,
      unrealizedPnl: cal.unrealizedPnl,
      rawUnrealizedPnl: detail?.unrealizedPnl,
      calibrated: true,
      pnlDelta: cal.pnlDelta,
      repairRealizedPnl: cal.repairRealizedPnl,
      repairCount: cal.repairCount,
      unavailableReason: undefined,
    };
  }
  return {
    entryPrice: detail?.entryPrice,
    rawEntryPrice: undefined,
    unrealizedPnl: detail?.unrealizedPnl,
    rawUnrealizedPnl: undefined,
    calibrated: false,
    pnlDelta: undefined,
    repairRealizedPnl: undefined,
    repairCount: cal?.repairCount ?? 0,
    unavailableReason: cal?.status === 'unavailable' ? (cal.reason ?? '单腿校准暂不可用，已按交易所原值展示') : undefined,
  };
}

const legacyPositionVenues = new Map(LEGACY_VENUES.map(v => [legacyKoruSymbol(v), v] as const));

// 只从本组账户快照取实仓。行情选腿、杠杆配置和其他组份额都不是持仓证据。
export function positionRows({ account, owned, ownedBySymbol }: Pick<State, 'account' | 'owned' | 'ownedBySymbol'>) {
  const ownership = ownedSymbolMap(owned, ownedBySymbol);
  const symbols = [...Object.keys(ownership), ...Object.keys(account?.positionsBySymbol ?? {})].sort();
  const held: { symbol: string; posQty: string; ownedQty: string; legacyVenue: LegacyVenue | undefined }[] = [];
  const unconfirmed: { symbol: string; ownedQty: string }[] = [];
  // 原有 KORU 快照可能只有按场所的字段。按完整合约合并后保留 Gate 在前的展示顺序。
  for (const symbol of new Set([...legacyPositionVenues.keys(), ...symbols])) {
    const ownedQty = ownership[symbol] ?? '0';
    const posQty = account && accountPosFor(account, symbol);
    if (posQty != null && !new Decimal(posQty).isZero()) {
      held.push({ symbol, posQty, ownedQty, legacyVenue: legacyPositionVenues.get(symbol) });
    } else if (!new Decimal(ownedQty).isZero()) {
      unconfirmed.push({ symbol, ownedQty });
    }
  }
  return { held, unconfirmed };
}

// 明细和摘要共用账户读数。账户缺字段时，只用仍有效的本合约行情补估。
export function positionValuation(qty: string, detail: PositionDetail | undefined, quote: Quote | null | undefined, now: number) {
  const view = quote && quoteView(quote, now);
  const mark = detail?.markPrice ?? (view && !view.expired ? quote?.mark : null);
  const notional = detail?.notional ?? (mark ? new Decimal(qty).abs().times(mark).toFixed() : null);
  return { view, mark, notional };
}

export function positionMetrics(state: State, fallbackShort?: ShortVenue, now = state.now) {
  const { account, owned, market, job } = state;
  const shortHint = job?.plan.short ?? fallbackShort;
  const residual = residualSummary(owned, shortHint);
  const accountResidual = account ? residualSummary(account.positions, shortHint) : null;
  const venuesList: LegacyVenue[] = ['GATE', 'BINANCE', 'OKX'];
  const hasMismatch = Boolean(account && venuesList.some(v => !new Decimal(account.positions[v]).eq(owned[v])));
  let pnlSum = new Decimal(0), pnlCount = 0, activeCount = 0;
  let rawPnlSum = new Decimal(0), rawPnlCount = 0;
  let calibratedRepairCount = 0;
  let calibrationDeltaSum = new Decimal(0);
  let calibrationRealizedSum = new Decimal(0);
  let hasCalibrationRealized = false;
  let calibrationUnavailableReason: string | null = null;
  let notionalSum = new Decimal(0), notionalCount = 0;
  for (const v of venuesList) {
    const qty = account ? account.positions[v] : owned[v];
    if (new Decimal(qty).isZero()) continue;
    activeCount++;
    const symbol = legacyKoruSymbol(v);
    const detail = account ? accountDetailFor(account, symbol) : undefined;
    const cal = state.pnlCalibrations?.[symbol];
    const leg = calibratedLegView(detail, cal);
    if (leg.unrealizedPnl !== undefined) {
      try {
        const u = new Decimal(leg.unrealizedPnl);
        if (u.isFinite()) { pnlSum = pnlSum.plus(u); pnlCount++; }
      } catch { /* ignore */ }
    }
    if (detail?.unrealizedPnl !== undefined) {
      try {
        const rawU = new Decimal(detail.unrealizedPnl);
        if (rawU.isFinite()) { rawPnlSum = rawPnlSum.plus(rawU); rawPnlCount++; }
      } catch { /* ignore */ }
    }
    if (leg.calibrated) {
      calibratedRepairCount += leg.repairCount;
      if (leg.pnlDelta !== undefined) {
        try {
          const d = new Decimal(leg.pnlDelta);
          if (d.isFinite()) calibrationDeltaSum = calibrationDeltaSum.plus(d);
        } catch { /* ignore */ }
      }
      if (leg.repairRealizedPnl !== undefined) {
        try {
          const r = new Decimal(leg.repairRealizedPnl);
          if (r.isFinite()) { calibrationRealizedSum = calibrationRealizedSum.plus(r); hasCalibrationRealized = true; }
        } catch { /* ignore */ }
      }
    } else if (leg.unavailableReason && !calibrationUnavailableReason) {
      calibrationUnavailableReason = leg.unavailableReason;
    }
    const { notional: legNotional } = positionValuation(qty, detail, koruQuote(market, v), now);
    if (legNotional !== null) {
      try {
        const n = new Decimal(legNotional);
        if (n.isFinite()) { notionalSum = notionalSum.plus(n); notionalCount++; }
      } catch { /* ignore */ }
    }
  }
  const totalUnrealizedPnl = activeCount === 0 ? '0' : pnlCount > 0 ? pnlSum.toFixed() : null;
  const rawTotalUnrealizedPnl = activeCount === 0 ? '0' : rawPnlCount > 0 ? rawPnlSum.toFixed() : null;
  const totalNotional = activeCount === 0 ? '0' : notionalCount > 0 ? notionalSum.toFixed() : null;
  return {
    residual,
    accountResidual,
    hasMismatch,
    totalUnrealizedPnl,
    rawTotalUnrealizedPnl,
    calibratedRepairCount,
    calibrationDelta: calibratedRepairCount > 0 ? (calibrationDeltaSum.isZero() ? '0' : calibrationDeltaSum.toFixed()) : null,
    calibrationRepairRealized: calibratedRepairCount > 0 && hasCalibrationRealized
      ? (calibrationRealizedSum.isZero() ? '0' : calibrationRealizedSum.toFixed())
      : null,
    calibrationUnavailableReason,
    pnlPartial: activeCount > 0 && pnlCount > 0 && pnlCount < activeCount,
    totalNotional,
    notionalPartial: activeCount > 0 && notionalCount > 0 && notionalCount < activeCount,
    imrText: formatMarginRate(account?.initialMarginRate, account?.initialMargin),
    mmrText: formatMarginRate(account?.maintenanceMarginRate, account?.maintenanceMargin),
  };
}

export function marginLegLabels(pair: PairConfig) {
  const legs = [pair.legA, pair.legB];
  const labels = legs.map(formatLegShort);
  if (labels[0] !== labels[1]) return labels;
  return legs.map(({ venue, symbol, side }) =>
    `${VENUE_SHORT_NAME[venue]} ${baseCoinOf(symbol)}/${quoteCoinOf(symbol)} ${side === 'LONG' ? '多' : '空'}`);
}

// 只估算整笔计划新增的持仓 IM。已有仓位、挂单冻结和剩余计划的资金缓冲另列。
export function estimateOpeningMargin(plan: Plan, state: State, now: number) {
  const { market, account } = state;
  if (plan.action !== 'open' || state.pendingLeverage || state.accountError || (state.configured && !account)) return null;
  if (account && (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000)) return null;
  const pair = resolvePair(plan), legacy = isLegacyExecution(plan);
  const { gate: a, short: b } = market;
  if (isLegacyKoruPair(pair)) {
    if (koruQuote(market, 'GATE') !== a || koruQuote(market, plan.short) !== b) return null;
  } else if (a.symbol !== pair.legA.symbol || b.symbol !== pair.legB.symbol) return null;
  if (a.venue !== pair.legA.venue || b.venue !== pair.legB.venue || !a.rule || !b.rule || !a.mark || !b.mark) return null;
  if ([a, b].some(q => q.error || q.halted || quoteView(q, now).expired || !Number.isSafeInteger(q.ruleAt)
    || q.ruleAt <= 0 || q.ruleAt > now + 1000 || now >= q.ruleAt + 30_000)) return null;
  const fxA = legacy ? '1' : fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
  const fxB = legacy ? '1' : fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
  if (!fxA || !fxB) return null;
  try {
    const levA = new D(plan.legALeverage ?? plan.gateLeverage), levB = new D(plan.legBLeverage ?? plan.shortLeverage);
    if (account && (!levA.eq(accountLevFor(account, pair.legA.symbol) ?? '0')
      || !levB.eq(accountLevFor(account, pair.legB.symbol) ?? '0'))) return null;
    const qtyA = new D(plan.qty), markA = new D(a.mark), markB = new D(b.mark);
    const stepA = new D(a.rule.step), stepB = new D(b.rule.step);
    if (![qtyA, markA, markB, levA, levB, stepA, stepB].every(n => n.isFinite() && n.gt(0))
      || !qtyA.mod(stepA).isZero() || (legacy && !qtyA.mod(stepB).isZero())) return null;
    const qtyB = legacy ? qtyA : computeLegBTargetQty(pair, qtyA, markA, markB, new D(fxA), new D(fxB), b.rule.step);
    if (!qtyB.isFinite() || !qtyB.gt(0)) return null;
    const legA = positionIM(qtyA.times(markA).times(fxA), levA);
    const legB = positionIM(qtyB.times(markB).times(fxB), levB);
    return { legA: legA.toFixed(), legB: legB.toFixed(), total: legA.plus(legB).toFixed(), unit: legacy ? 'USDT' : 'USD' };
  } catch { return null; }
}

/** Only a synchronized, reconciled pair can describe the next batch of this exact job. */
export function computeRemainingMargin(state: State): { qty: string; base: PricingBase } | null {
  const { job, account, market } = state;
  if (!job || !isLegacyExecution(job.plan) || job.plan.action !== 'open' || !['running', 'paused'].includes(job.status) ||
      job.pending || job.ioc || !account || state.accountError || market.short.venue !== job.plan.short ||
      ownershipError(state, job.plan)) return null;
  return {
    qty: new Decimal(job.plan.qty).minus(job.done).toFixed(),
    base: computePricing(market, job.plan, account, job.done, job.startOwned ?? '0'),
  };
}

export function checkRemainingMargin(
  computed: { qty: string; base: PricingBase } | null,
  state: State,
  now: number,
): { qty: string; margin: string } | null {
  if (!computed || !state.account) return null;
  const pricing = evaluatePricing(computed.base, state.market, state.account, now);
  if (pricing.expiresAt <= now || (pricing.errors.length && !pricing.waitForSpread) || !pricing.requiredMargin) return null;
  return { qty: computed.qty, margin: pricing.requiredMargin };
}

export function remainingMargin(state: State, now: number) {
  return checkRemainingMargin(computeRemainingMargin(state), state, now);
}

const CREDENTIAL_PATTERN = /^[\x21-\x7e]{1,256}$/;

export function credentialsInputError(key: string, secret: string): string | null {
  const k = key.trim(), s = secret.trim();
  if (!k || !s) return '请填写 Gate API Key 和 Secret';
  if (!CREDENTIAL_PATTERN.test(k) || !CREDENTIAL_PATTERN.test(s)) return 'CrossEx API 密钥仅支持可见 ASCII 字符，长度 1 至 256';
  return null;
}

export function pausedDraft({ plan }: Job) {
  const { qty, slice, spreadBps, slippageBps, intervalSec } = plan;
  return { qty, slice, intervalSec: String(intervalSec), spreadBps, slippageBps };
}
export type PausedDraft = ReturnType<typeof pausedDraft>;

export function editScope(state: State, now: number) {
  const job = state.job;
  if (!job || job.stopRequested || job.pendingHedge || job.hedgeCheck || state.rebalance?.pending ||
      state.pendingLeverage || state.pendingConflict || state.iocConflict) return null;
  const scope = resumeScope(state, now);
  return scope && { ...scope, jobId: job.id, bindingVersion: state.bindingVersion };
}

export function pausedChanges(job: Job, draft: PausedDraft) {
  const spread = spreadTerms(job.plan);
  const qty = field(draft.qty, '总量', 0, 1e12);
  const slice = field(draft.slice, '每批上限', 0, 1e12);
  const remaining = new Decimal(qty).minus(job.done);
  if (!remaining.gt(0)) throw new Error('新总量须大于已完成数量，如需结束请停止任务');
  if (!new Decimal(slice).gt(0) || new Decimal(slice).gt(qty)) throw new Error('每批上限须大于零且不超过总量');
  const fields = {
    qty, slice, intervalSec: Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)),
    spreadBps: spread ? field(draft.spreadBps, spread.label, -10000, 10000) : job.plan.spreadBps,
    slippageBps: field(draft.slippageBps, '滑点上限', 0, 500),
  };
  if (Object.entries(fields).every(([key, v]) => new Decimal(v).eq(job.plan[key as keyof PausedDraft]))) {
    throw new Error('请先修改任务参数');
  }
  return { fields, remaining: remaining.toFixed() };
}

export function resumeScope(state: State, now: number) {
  const { job, account } = state;
  if (!job || job.plan.exit || job.conditionalExit || job.status !== 'paused' || job.pending || job.ioc || !account?.uid || state.accountError ||
      !Number.isSafeInteger(state.revision) || state.revision < 0 ||
      !Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000 ||
      account.openOrders.length) return null;
  if (job.plan.action === 'open') {
    if (state.pendingLeverage || account.openBlocked) return null;
    const base = new Decimal(job.startOwned ?? '0');
    const pair = resolvePair(job.plan);
    const legAQty = isLegacyExecution(job.plan)
      ? new Decimal(state.owned.GATE)
      : new Decimal(ownedSymbolMap(state.owned, state.ownedBySymbol)[pair.legA.symbol] ?? '0').abs();
    if (base.lt(0) || !legAQty.eq(base.plus(job.done))) return null;
  }
  const remaining = new Decimal(job.plan.qty).minus(job.done);
  if (!remaining.gt(0) || ownershipError(state, { ...job.plan, qty: remaining.toFixed() })) return null;
  return { uid: account.uid, remaining: remaining.toFixed(), revision: state.revision, ...confirmMode(job.plan) };
}

// Preserve the original request and receipt shape for FOK, including plans from earlier versions.
export function confirmMode(plan: Pick<Plan, 'mode' | 'makerLeg' | 'hedgeOrderType'>): {
  mode?: 'maker' | 'rpi';
  makerLeg?: 'B';
  hedgeOrderType?: 'market';
} {
  if (isFokMode(plan.mode)) return {};
  if (!isMakerMode(plan.mode)) throw new Error('委托模式无效，请重新核对');
  return {
    mode: plan.mode,
    ...(plan.makerLeg === 'B' ? { makerLeg: 'B' as const } : {}),
    ...(plan.hedgeOrderType === 'market' ? { hedgeOrderType: 'market' as const } : {}),
  };
}

export function toClose(state: Pick<State, 'owned'>, short: ShortVenue): Partial<Draft> {
  return { action: 'close', unit: 'quantity', qty: availableToClose(state, short) };
}

function field(text: string, title: string, low: number, high?: number, integer = false) {
  const value = text.trim();
  if (!(integer ? /^\d{1,12}$/ : /^-?\d{1,12}(\.\d{1,8})?$/).test(value)) throw new Error('请填写有效的' + title);
  if (new Decimal(value).lt(low) || (high !== undefined && new Decimal(value).gt(high))) {
    throw new Error(title + (high === undefined ? '不能小于 ' + low : '须在 ' + low + ' 至 ' + high + ' 之间'));
  }
  return value;
}

// 归属持仓和金额折算后的数量可能超过普通手填框的位数。加仓和平仓沿用 parsePlan 数量范围。
function quantityField(draft: Draft, key: 'qty' | 'slice', title: string) {
  if (!draft.addition && draft.action !== 'close') return field(draft[key], title, 0);
  const value = draft[key].trim();
  if (!/^\d{1,18}(?:\.\d{1,24})?$/.test(value) || new D(value).gt(1e12)) throw new Error('请填写有效的' + title);
  return value;
}

function marketMatchesDraft(
  draft: Pick<Draft, 'short' | 'pair' | 'mode' | 'makerLeg' | 'hedgeOrderType'>,
  market: State['market'],
): { pair: PairConfig; isLegacy: boolean; error: string | null } {
  const pair = activePairOfDraft(draft);
  const isLegacy = isLegacyExecution({ pair, short: draft.short, mode: draft.mode, makerLeg: draft.makerLeg });
  if (!isTradingPair(pair)) return { pair, isLegacy, error: READ_ONLY_MARKET };
  const modeIssue = pairModeIssue(pair, draft.mode, draft.makerLeg, undefined, isLegacy ? undefined : draft.hedgeOrderType);
  if (modeIssue) return { pair, isLegacy, error: modeIssue };
  if (isLegacy) {
    if (market.short.venue !== draft.short || market.gate.venue !== 'GATE' ||
        (market.gate.symbol && market.gate.symbol !== legacyKoruSymbol('GATE')) ||
        (market.short.symbol && market.short.symbol !== legacyKoruSymbol(draft.short))) {
      return { pair, isLegacy, error: '等待当前组合的盘口' };
    }
    return { pair, isLegacy, error: null };
  }
  if ((market.gate.symbol ? market.gate.symbol !== pair.legA.symbol : market.gate.venue !== pair.legA.venue) ||
      (market.short.symbol ? market.short.symbol !== pair.legB.symbol : market.short.venue !== pair.legB.venue)) {
    return { pair, isLegacy, error: '等待所选组合的最新盘口' };
  }
  return { pair, isLegacy, error: null };
}

export function tryConvertAmountToShares(
  draft: Pick<Draft, 'short' | 'pair' | 'mode' | 'makerLeg'>,
  market: State['market'],
  account: Account | null,
  rawAmount: string | undefined,
): string | null {
  const value = (rawAmount ?? '').trim();
  if (!/^\d{1,12}(\.\d{1,8})?$/.test(value)) return null;
  if (!new Decimal(value).gt(0)) return null;
  const { pair, isLegacy, error } = marketMatchesDraft(draft, market);
  if (error) return null;
  const qty = isLegacy
    ? qtyForAmount(market, value)
    : qtyForPairAmount(market, pair, value, account?.assetPrices);
  return qty && new Decimal(qty).gt(0) ? qty : null;
}

export function switchToQuantityPatch(
  draft: Draft,
  market: State['market'],
  account: Account | null,
  preview?: Preview | null,
): Partial<Draft> {
  const qty = preview?.plan.qty ?? tryConvertAmountToShares(draft, market, account, draft.amount) ?? '';
  const slice = (preview && draft.timed ? preview.plan.slice : null)
    ?? tryConvertAmountToShares(draft, market, account, draft.sliceAmount)
    ?? draft.slice;
  return { unit: 'quantity', qty, slice };
}

export function closeSwitchPatch(
  state: Pick<State, 'owned' | 'ownedBySymbol' | 'market' | 'account'>,
  draft: Draft,
  pair: PairConfig,
  pairedShort?: ShortVenue | null,
): Partial<Draft> {
  const isTargetLegacy = pairedShort ? true : isLegacyKoruPair(pair);
  const targetShort = pairedShort ?? draft.short;
  const targetPair = pairedShort ? legacyKoruPair(pairedShort) : pair;
  const base: Partial<Draft> = isTargetLegacy
    ? { ...toClose(state, targetShort), ...(pairedShort ? { pair: undefined, short: pairedShort } : {}) }
    : { action: 'close', unit: 'quantity', qty: availableToCloseForPair(state, pair) };
  if (draft.action === 'open' && draft.unit === 'amount') {
    const sameTarget = samePair(activePairOfDraft(draft), targetPair) && (!pairedShort || draft.short === pairedShort);
    if (sameTarget) {
      const convertedSlice = tryConvertAmountToShares(
        { ...draft, pair: targetPair, short: targetShort }, state.market, state.account, draft.sliceAmount,
      );
      if (convertedSlice) return { ...base, slice: convertedSlice };
    }
  }
  return base;
}

export interface AmountDisplay {
  totalLead: string;
  totalQty: string;
  totalUnit: string;
  totalSuffix: string;
  batchLead: string;
  batchQty: string;
  batchUnit: string;
  batchSuffix: string;
}

function positiveQtyText(value: string | null | undefined): string | null {
  if (value == null || value === '' || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const d = new Decimal(value);
  return d.isFinite() && d.gt(0) ? value : null;
}

export function estimateAmountDisplay(input: {
  draft: Draft;
  pair: PairConfig;
  market: State['market'];
  account: Account | null;
  preview: Preview | null;
  plan: Plan | null | undefined;
  pricing: Pricing | null | undefined;
}): AmountDisplay {
  const { draft, pair, market, account, preview, plan, pricing } = input;
  const locked = Boolean(preview);
  const activePlan = preview?.plan ?? plan ?? null;
  const activePricing = preview?.pricing ?? pricing ?? null;
  const effectiveMode = activePlan?.mode ?? draft.mode;
  const maker = isMakerMode(effectiveMode);
  const makerLeg: MakerLeg = maker ? (activePlan ? resolveMakerLeg(activePlan) : draft.makerLeg) : 'A';
  const effectiveShort = activePlan?.short ?? draft.short;
  const scopedDraft = { ...draft, pair, short: effectiveShort, mode: effectiveMode, makerLeg };
  const isLegacyExec = isLegacyExecution({ pair, short: effectiveShort, mode: effectiveMode, makerLeg });
  const notionalPair = !isLegacyExec && pair.ratioMode === 'notional';
  const legBRole = maker && makerLeg === 'B' ? '挂单腿' : '对冲腿';
  const baseA = baseCoinOf(pair.legA.symbol) ?? 'KORU';
  const baseB = baseCoinOf(pair.legB.symbol) ?? pair.legB.symbol;
  const legALabel = isLegacyExec ? '每腿' : '主腿';
  const totalLead = `${locked ? '预览锁定' : '当前'}总计${legALabel}`;
  const totalQty = activePlan?.qty ?? '—';
  const totalUnit = quantityLabel(baseA);
  const batchLead = locked ? `预览锁定每批上限${legALabel}` : `当前每批上限折算${legALabel}`;
  const batchQty = activePlan?.slice ?? '—';
  const batchUnit = totalUnit;

  if (!activePlan) {
    return {
      totalLead, totalQty, totalUnit, totalSuffix: '。实际金额随成交价变化。',
      batchLead, batchQty, batchUnit, batchSuffix: '。',
    };
  }

  const nextA = positiveQtyText(activePricing?.next);
  const nextB = positiveQtyText(activePricing?.nextB);
  let totalSuffix = '。实际金额随成交价变化。';
  if (!isLegacyExec) {
    const ratioLabel = notionalPair ? `按 1:${pair.ratio} 名义` : `按 1:${pair.ratio} ${shareUnit(baseA) ? '等股' : '数量'}`;
    const singleBatchExact = Boolean(nextA && nextB && new Decimal(nextA).eq(activePlan.qty));
    if (singleBatchExact) {
      totalSuffix = locked
        ? `（${legBRole} ${nextB} ${quantityLabel(baseB)}，${ratioLabel}）。实际金额随成交价变化。`
        : `（${legBRole}总计${notionalPair ? '约 ' : ' '}${nextB} ${quantityLabel(baseB)}，${ratioLabel}）。实际金额随成交价变化。`;
    } else if (locked) {
      totalSuffix = `（${legBRole}${ratioLabel}逐批配算）。实际金额随成交价变化。`;
    } else {
      let totalB: string | null = null;
      const { error } = marketMatchesDraft(scopedDraft, market);
      const stepB = market.short.rule?.step;
      if (!error && stepB) {
        try {
          if (pair.ratioMode === 'qty') {
            const b = computeLegBTargetQty(pair, new Decimal(activePlan.qty), new Decimal(1), new Decimal(1), new Decimal(1), new Decimal(1), stepB);
            if (b.isFinite() && b.gt(0)) totalB = b.toFixed();
          } else {
            const markA = positiveQtyText(market.gate.mark);
            const markB = positiveQtyText(market.short.mark);
            const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
            const fxB = fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
            if (markA && markB && fxA && fxB) {
              const b = computeLegBTargetQty(
                pair, new Decimal(activePlan.qty), new Decimal(markA), new Decimal(markB),
                new Decimal(fxA), new Decimal(fxB), stepB,
              );
              if (b.isFinite() && b.gt(0)) totalB = b.toFixed();
            }
          }
        } catch {
          totalB = null;
        }
      }
      totalSuffix = totalB
        ? `（${legBRole}总计${notionalPair ? '约 ' : ' '}${totalB} ${quantityLabel(baseB)}，${ratioLabel}）。实际金额随成交价变化。`
        : `（${legBRole}${ratioLabel}自动配算）。实际金额随成交价变化。`;
    }
  }

  let capNote = '';
  if (locked) {
    if (new Decimal(activePlan.slice).gte(activePlan.qty)) capNote = '（等效单次）';
  } else {
    const rawSlice = tryConvertAmountToShares(scopedDraft, market, account, draft.sliceAmount);
    if (rawSlice && new Decimal(rawSlice).gt(activePlan.qty)) capNote = '（已按总量封顶，等效单次）';
    else if (new Decimal(activePlan.slice).gte(activePlan.qty)) capNote = '（等效单次）';
  }

  const firstBatchAdjusted = Boolean(nextA && !new Decimal(nextA).eq(activePlan.slice));
  let batchSuffix: string;
  if (isLegacyExec) {
    batchSuffix = firstBatchAdjusted ? `（首批 ${nextA} 股）${capNote}。` : `${capNote}。`;
  } else if (firstBatchAdjusted) {
    batchSuffix = `（首批主腿 ${nextA} ${sizeLabel(baseA)}${nextB ? `，${legBRole} ${nextB} ${quantityLabel(baseB)}` : ''}）${capNote}。`;
  } else if (nextB) {
    batchSuffix = `，${locked ? '首批' : '单批'}${legBRole} ${nextB} ${quantityLabel(baseB)}${capNote}。`;
  } else {
    batchSuffix = `${capNote}。`;
  }

  return { totalLead, totalQty, totalUnit, totalSuffix, batchLead, batchQty, batchUnit, batchSuffix };
}

function resolveSlice(
  draft: Draft,
  market: State['market'],
  pair: PairConfig,
  isLegacy: boolean,
  account: Account | null,
  amountMode: boolean,
  qty: string,
): string {
  if (!draft.timed) return qty;
  if (amountMode) {
    const sliceAmt = field(draft.sliceAmount ?? '', '每批上限金额', 0);
    if (!new Decimal(sliceAmt).gt(0)) throw new Error('每批上限金额必须大于 0');
    const converted = isLegacy
      ? qtyForAmount(market, sliceAmt)
      : qtyForPairAmount(market, pair, sliceAmt, account?.assetPrices);
    if (!converted || !new Decimal(converted).gt(0)) {
      throw new Error('每批上限金额过小，无法折算有效股数，请适当提高每批上限金额');
    }
    return Decimal.min(converted, qty).toFixed();
  }
  const slice = quantityField(draft, 'slice', '每批上限');
  if (!new Decimal(slice).gt(0)) throw new Error('每批股数必须大于 0');
  return Decimal.min(slice, qty).toFixed();
}

export function toPlan(draft: Draft, market: State['market'], account: Account | null, explicitPair = false): Plan {
  const { action, short } = draft;
  const { pair, isLegacy, error } = marketMatchesDraft(draft, market);
  if (error) throw new Error(error);
  const amountMode = action === 'open' && draft.unit === 'amount';
  if (draft.exit && (action !== 'close' || isLegacy)) throw new Error('条件退出只适用于普通配对的只减平仓');
  if (isLegacy) {
    const qty = amountMode
      ? qtyForAmount(market, field(draft.amount, '每腿参考金额', 0))
      : quantityField(draft, 'qty', '每腿股数');
    if (!qty || !new Decimal(qty).gt(0)) throw new Error(amountMode ? '无法折算股数，请核对标记价、步长和金额' : '每腿股数必须大于 0');
    const slice = resolveSlice(draft, market, pair, true, account, amountMode, qty);
    const intervalSec = draft.timed ? Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)) : 1;
    return {
      action, short, ...(explicitPair ? { pair } : {}), ...confirmMode({ mode: draft.mode, makerLeg: draft.makerLeg }), qty, slice, intervalSec,
      spreadBps: field(draft.spreadBps, '最低价差', -10000, 10000),
      slippageBps: field(draft.slippageBps, usesMarketHedge(draft) ? '挂单前对冲滑点上限' : isMakerMode(draft.mode) ? '对冲滑点上限' : '单腿滑点上限', 0, 500),
      capital: account ? DEFAULT_DRAFT.capital : field(draft.capital, '模拟本金', 0.00000001),
      gateLeverage: account?.leverage.GATE ?? field(draft.gateLeverage, 'Gate 模拟杠杆', 1, undefined, true),
      shortLeverage: account?.leverage[short] ?? field(draft.shortLeverage, '空腿模拟杠杆', 1, undefined, true),
      feeBps: field(draft.feeBps, '手续费率', 0, 10000),
      dividend: field(draft.dividend, '每股股息差', 0),
    };
  }
  const qty = amountMode
    ? qtyForPairAmount(market, pair, field(draft.amount, '主腿参考金额', 0), account?.assetPrices)
    : quantityField(draft, 'qty', '主腿股数');
  if (!qty || !new Decimal(qty).gt(0)) {
    throw new Error(amountMode ? '无法折算股数，请核对标记价、步长与计价币汇率' : '主腿股数必须大于 0');
  }
  const slice = resolveSlice(draft, market, pair, false, account, amountMode, qty);
  const spread = spreadTerms({ ...draft, pair });
  const intervalSec = draft.timed ? Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)) : 1;
  const exit = draft.exit && parseExit({
    days: draft.exit.days,
    ...(draft.exit.closeSpreadBps && { closeSpreadBps: draft.exit.closeSpreadBps }),
    ...(draft.exit.netProfitUsd && { netProfitUsd: draft.exit.netProfitUsd }),
    ...(draft.exit.negativePeriods && { negativePeriods: /^[2-7]$/.test(draft.exit.negativePeriods) ? Number(draft.exit.negativePeriods) : NaN }),
  }, pair);
  const rules = koreaPair(pair) && draft.conditions ? parseKoreaRules(Object.fromEntries(
    Object.entries(draft.conditions).filter(([, value]) => value.trim() !== '').map(([key, value]) => {
      if (!/^\d{1,11}(?:\.\d{1,6})?$/.test(value)) throw new Error('组合条件请填写有效非负数字');
      return [key, Number(value)];
    })), action) : undefined;
  const levA = (account ? accountLevFor(account, pair.legA.symbol) : undefined) ?? field(draft.gateLeverage, '主腿杠杆', 1, undefined, true);
  const levB = (account ? accountLevFor(account, pair.legB.symbol) : undefined) ?? field(draft.shortLeverage, '对冲腿杠杆', 1, undefined, true);
  const marketHedge = usesGenericMarketHedge({ ...draft, pair });
  return {
    action,
    short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
    pair,
    ...(rules && Object.keys(rules).length ? { korea: rules } : {}),
    ...(exit && { exit }),
    ...confirmMode({ mode: draft.mode, makerLeg: draft.makerLeg, ...(marketHedge ? { hedgeOrderType: 'market' as const } : {}) }),
    qty,
    slice,
    intervalSec,
    spreadBps: spread ? field(draft.spreadBps, spread.label, -10000, 10000) : '0',
    slippageBps: field(draft.slippageBps, marketHedge ? '挂单前对冲滑点上限' : isMakerMode(draft.mode) ? '对冲滑点上限' : '单腿滑点上限', 0, 500),
    capital: account ? DEFAULT_DRAFT.capital : field(draft.capital, '模拟本金', 0.00000001),
    gateLeverage: levA,
    shortLeverage: levB,
    legALeverage: levA,
    legBLeverage: levB,
    feeBps: field(draft.feeBps, '手续费率', 0, 10000),
    dividend: field(draft.dividend, '每股股息差', 0),
  };
}

const zhMaxFormatters = new Map<number, Intl.NumberFormat>();

function getZhMaxFormatter(digits: number): Intl.NumberFormat {
  let fmt = zhMaxFormatters.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: digits });
    zhMaxFormatters.set(digits, fmt);
  }
  return fmt;
}

export function num(value: string | number | undefined | null, digits = 4): string {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  const d = Number.isInteger(digits) && digits >= 0 && digits <= 20 ? digits : 4;
  const normalized = Math.abs(parsed) < 0.5 * 10 ** -d ? 0 : parsed;
  if (typeof value === 'string' && value.length >= 16 && normalized !== 0 && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) {
    const text = getZhMaxFormatter(d).format(value.trim() as `${number}`);
    return text === '-0' ? '0' : text;
  }
  return formatGroupedDecimalFast(normalized, 0, d, getZhMaxFormatter(d));
}

export function formatDecimal(
  value: string | number | undefined | null,
  digits = 4,
  opts: { signed?: boolean; minPrecision?: number } = {},
): string {
  if (value == null || value === '') return '—';
  let d: InstanceType<typeof Decimal>;
  try { d = new Decimal(value); } catch { return '—'; }
  if (!d.isFinite()) return '—';
  if (d.isZero()) return '0';
  const abs = d.abs();
  const sign = d.isNegative() ? '-' : opts.signed ? '+' : '';
  let rounded: InstanceType<typeof Decimal>;
  if (digits > 0 && abs.lt(new Decimal(10).pow(-digits))) {
    if (-abs.e > 18) return sign + abs.toSignificantDigits(3).toExponential();
    const needed = Math.max(-abs.e + 2, opts.minPrecision ?? 0);
    rounded = d.toDecimalPlaces(Math.min(needed, 20));
    if (rounded.isZero()) return sign + abs.toSignificantDigits(3).toExponential();
  } else {
    rounded = d.toDecimalPlaces(digits);
    if (rounded.isZero()) {
      if (-abs.e > 18) return sign + abs.toSignificantDigits(3).toExponential();
      rounded = d.toDecimalPlaces(Math.min(-abs.e + 2, 20));
      if (rounded.isZero()) return sign + abs.toSignificantDigits(3).toExponential();
    }
  }
  const [intRaw, fracRaw] = rounded.abs().toFixed().split('.');
  const intPart = intRaw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fracPart = fracRaw ? fracRaw.replace(/0+$/, '') : '';
  return sign + intPart + (fracPart ? '.' + fracPart : '');
}

export function formatFee(fee?: string | null, coin?: string | null, feeRate?: string | null): string {
  if (fee == null || fee === '') return '—';
  let d: InstanceType<typeof Decimal>;
  try { d = new Decimal(fee); } catch { return '—'; }
  if (!d.isFinite()) return '—';
  const amountText = formatDecimal(fee, 6);
  if (amountText === '—') return '—';
  const normCoin = typeof coin === 'string' ? coin.trim().toUpperCase() : '';
  const coinText = normCoin ? ' ' + normCoin : d.isZero() ? '' : ' 未知币种';
  let rateText = '';
  if (feeRate != null && feeRate !== '') {
    try {
      const rateDec = new Decimal(feeRate);
      if (rateDec.isFinite()) {
        rateText = ` (${formatDecimal(rateDec.mul(10_000).toFixed(), 2)} bp)`;
      }
    } catch { /* ignore invalid rate */ }
  }
  return amountText + coinText + rateText;
}

export function formatFeeSummary(fee: FeeSummary, emptyZero = true): string {
  const items: Array<{ text: string; negative: boolean }> = [];
  for (const [coin, amount] of Object.entries(fee.byCoin)) {
    const formatted = formatDecimal(amount, 6);
    if (formatted === '—') continue;
    if (formatted.startsWith('-')) {
      items.push({ text: `${formatted.slice(1)} ${coin}`, negative: true });
    } else {
      items.push({ text: `${formatted} ${coin}`, negative: false });
    }
  }
  if (fee.hasUnknownCoin) {
    if (fee.unknownCoinAmount !== null) {
      const formatted = formatDecimal(fee.unknownCoinAmount, 6);
      if (formatted !== '—') {
        if (formatted.startsWith('-')) {
          items.push({ text: `${formatted.slice(1)} 未知币种`, negative: true });
        } else {
          items.push({ text: `${formatted} 未知币种`, negative: false });
        }
      } else {
        items.push({ text: '未知币种', negative: false });
      }
    } else {
      items.push({ text: '未知币种', negative: false });
    }
  }
  if (!items.length) return fee.complete ? (emptyZero ? '0' : '—') : '—';
  const joined = items.map((item, idx) =>
    idx === 0
      ? (item.negative ? '-' : '') + item.text
      : (item.negative ? ' - ' : ' + ') + item.text,
  ).join('');
  return joined + (fee.complete ? '' : '（部分缺费）');
}

export function historyPagePath(params: {
  view: HistoryView;
  venue: HistoryVenueFilter;
  page: number;
  pageSize: 20 | 50 | 100;
  refresh?: boolean;
  loadMore?: boolean;
  bindingVersion?: string;
}): string {
  const qs = new URLSearchParams();
  qs.set('view', params.view);
  qs.set('venue', params.venue);
  qs.set('page', String(params.page));
  qs.set('pageSize', String(params.pageSize));
  if (params.refresh) qs.set('refresh', '1');
  if (params.loadMore) qs.set('loadMore', '1');
  if (params.bindingVersion) qs.set('bindingVersion', params.bindingVersion);
  return `/api/crossex/history?${qs.toString()}`;
}

export function truncatedReasonText(reason: HistoryTruncatedReason | null, hasMore: boolean): string {
  if (reason === 'page-limit') return hasMore ? '本批已达 5 页上限，可继续加载' : '已达单流 50 页硬上限';
  if (reason === 'time-budget') return hasMore ? '本批已达查询时限，可继续加载' : '查询超时已停止';
  if (reason === 'memory-cap') return '已达内存缓存上限（10,000 条/类）';
  if (reason === 'filter-mismatch') return '接口未按合约过滤，已停止翻页';
  if (reason === 'pagination-mismatch') return '分页响应头异常，已停止翻页';
  if (reason === 'no-progress') return '翻页无新增记录，已停止翻页';
  if (reason === 'error') return hasMore ? '本页请求失败，可继续加载重试' : '请求失败已停止';
  return '未完整加载';
}

export function unmatchedReasonText(reason: UnmatchedReason | undefined): string {
  if (reason === 'balance') return '独立调平或缺少同批补齐依据';
  if (reason === 'truncated-boundary') return '历史截断，缺少关联委托';
  if (reason === 'non-terminal') return '委托未结清或关联挂单';
  if (reason === 'inconsistent') return '记录字段不一致';
  if (reason === 'direction-mismatch') return '方向或只减不匹配';
  return '未能关联完整批次';
}

export function costUnavailableText(reason: CostUnavailableReason | null): string | null {
  if (reason === 'missing-fee') return '缺少部分手续费';
  if (reason === 'non-usdt-quote') return '非 USDT 计价，不折算合计成本';
  if (reason === 'non-usdt-fee') return '含非 USDT 手续费';
  if (reason === 'unknown-fee-coin') return '存在未知币种手续费';
  return null;
}

export function costTone(value: string | null | undefined): 'up' | 'down' | undefined {
  if (value == null || value === '') return undefined;
  try {
    const d = new Decimal(value);
    if (!d.isFinite() || d.isZero()) return undefined;
    return d.gt(0) ? 'down' : 'up';
  } catch { return undefined; }
}

export function spreadTone(value: string | null | undefined): 'up' | 'down' | undefined {
  if (value == null || value === '') return undefined;
  try {
    const d = new Decimal(value);
    if (!d.isFinite() || d.isZero()) return undefined;
    return d.gt(0) ? 'up' : 'down';
  } catch { return undefined; }
}

export function modeLabel(
  mode: Plan['mode'],
  short?: ShortVenue,
  hedgeOrderType?: OrderType,
  makerLeg?: MakerLeg,
  pair?: PairConfig,
  planHedgeType?: HedgeOrderType,
) {
  if (isMakerMode(mode)) {
    const market = hedgeOrderType === 'MARKET'
      || (hedgeOrderType === undefined && usesAnyMarketHedge({ mode, short: short ?? 'BINANCE', pair, makerLeg, hedgeOrderType: planHedgeType }));
    return MAKER_MODES[mode].label + (market ? ' + 市价' : ' + IOC');
  }
  return isFokMode(mode) ? '双 FOK' : '未知模式';
}

export function historyModeLabel(pair: {
  mode?: Plan['mode'];
  shortVenue?: Venue;
  hedgeOrderType?: OrderType;
  fokRepair?: 'full' | 'partial';
}) {
  if (!pair.mode) return '';
  if (pair.fokRepair === 'full' && isMakerMode(pair.mode)) {
    return MAKER_MODES[pair.mode].label + ' + FOK 补对冲';
  }
  const legacy = pair.shortVenue === 'OKX' || pair.shortVenue === 'BINANCE' ? pair.shortVenue : undefined;
  const base = modeLabel(pair.mode, legacy, pair.hedgeOrderType ?? (legacy ? undefined : 'LIMIT'));
  return pair.fokRepair === 'partial' ? base + ' · 含 FOK 补对冲' : base;
}

type RecoveryMode = 'generic' | 'restore' | 'prior' | 'none';

// 旧任务的自动核对授权不包含通用残腿处理。展示已有任务时只认本次确认窗口的授权。
export function jobRecovery(job: Job, now: number, recovering: boolean, binding?: string): RecoveryMode {
  if ((!recovering && job.status !== 'running') || job.stopRequested || !job.autoResume ||
      job.autoResume.until !== job.validUntil || !(now < job.validUntil) || !canAutoResume(job.plan)) return 'none';
  if (binding && closeRestoreGrant(job, binding)) return 'restore';
  return !isLegacyExecution(job.plan) && job.autoResume.generic === true ? 'generic' : 'prior';
}

export function genericResidualRule(plan: Plan) {
  return '按原号核清本批实际成交，' + (plan.action === 'open'
    ? '优先补差。连续至少 3 次补差失败且持续至少 3 秒后，只减本批多出的份额。'
    : '平仓补差只减仓。') + '证据不全转人工核对。';
}

function recoverySummary(plan: Plan, mode: RecoveryMode) {
  if (mode === 'none' || !canAutoResume(plan)) return [];
  const residual = !isLegacyExecution(plan) ? mode === 'generic' ? genericResidualRule(plan) : '出现单腿时停下转人工。'
    : plan.action === 'open' ? '出现单腿先按滑点上限补齐，连续 3 次补不上再只减仓平掉。'
    : mode === 'restore' && canRestoreClose(plan)
      ? '先只减 Binance 空仓。若合约规则明确拒单且零成交，将尝试在 Gate 按差额重新开多，受滑点上限约束。回补占用保证金，可能产生手续费，不计入已平股数。'
      : '出现单腿时只减仓平掉。';
  return ['中断后按原号核清并自动继续，服务重启后同样续跑。' + residual];
}

export function spreadTerms(plan: Pick<Plan, 'pair' | 'short' | 'mode' | 'makerLeg' | 'hedgeOrderType' | 'dividendMandate'>) {
  if (!supportsMinSpread(resolvePair(plan))) return null;
  if (isMakerMode(plan.mode) && !isLegacyExecution(plan)) {
    return {
      label: '挂单准入价差',
      admissionOnly: true,
      hint: usesGenericMarketHedge(plan)
        ? '价差门槛与挂单前滑点上限仅用于挂单定价。首腿成交后直接市价对冲（无保护限价），实际成交价差可能低于门槛。'
        : '价差门槛仅用于挂单定价。首腿成交后按最新盘口和滑点上限重算 IOC 限价，实际成交价差可能低于门槛。',
    };
  }
  return { label: '最低价差', admissionOnly: false, hint: '' };
}

export function makerRepriceHint(plan?: Plan | null, job?: Job) {
  if (!plan || (job && job.status !== 'running' && !job.autoResume && canRepriceContinuously(plan))) return '';
  const continuous = job ? hasContinuousReprice(job) : canRepriceContinuously(plan);
  return continuous ? '，确认撤单且零成交后，在 24 小时授权内持续追价' : '，核实零成交后最多追价 8 次';
}

export function exitSummary(plan: Plan, exitUntil?: number) {
  const rules = plan.exit;
  if (!rules) return [];
  const terms = [
    rules.closeSpreadBps !== undefined && '首批可成交平仓价差 ≥ ' + rules.closeSpreadBps + ' bp',
    rules.netProfitUsd !== undefined && '整组估算净收益 ≥ ' + rules.netProfitUsd + ' USD',
    rules.negativePeriods && '双腿已结算净资金费连续 ' + rules.negativePeriods + ' 期为负',
  ].filter(Boolean);
  return [
    '条件退出 · 任一满足即触发，余批不再等条件。' + terms.join('，或'),
    ...(rules.netProfitUsd !== undefined ? ['按本轮整组持仓的可成交深度估算，计入已收付资金费和实际手续费，平仓按每腿 ' + plan.feeBps + ' bp 估费。实际成交收益可能不同。'] : []),
    '条件退出任务运行、暂停、停止或待核时，均不能开启 ADL 自动只减。正常完成后须重新核实剩余持仓和开启资格。',
    '授权 ' + rules.days + ' 天' + (exitUntil ? '，截至 ' + new Date(exitUntil).toLocaleString() : '') +
      '。触发后最多执行 24 小时且不超过授权期限。暂停或重启后须重新预览。已成交部分仍尝试只减对冲，残腿转人工。',
  ];
}

export function summary(plan: Plan, exitTriggered = false,
  { portfolio, recovery = canRestoreClose(plan) ? 'restore' : portfolio ? 'generic' : 'prior', job, exitUntil }: { portfolio?: State['portfolio']; recovery?: RecoveryMode; job?: Job; exitUntil?: number } = {}) {
  const opening = plan.action === 'open';
  const maker = isMakerMode(plan.mode) && MAKER_MODES[plan.mode].label;
  if (!isLegacyExecution(plan)) {
    const p = resolvePair(plan);
    const spread = spreadTerms(plan);
    const makerLeg = resolveMakerLeg(plan);
    const { makerSpec, hedgeSpec } = resolveRoleSpecs(p, makerLeg);
    const baseA = baseCoinOf(p.legA.symbol) ?? p.legA.symbol;
    const marketHedge = usesGenericMarketHedge(plan);
    const chase = !plan.dividendMandate && (koreaPair(p) || portfolio)
      ? `（私有 WS 监测成交，撤余核清后对冲${makerRepriceHint(plan, job)}）` : '（单笔最长 45 秒）';
    return [
      `${opening ? '开仓' : '只减平仓'} · ${formatPairLabel(p)}`,
      maker
        ? `${formatLegShort(makerSpec)} ${maker} 挂单，${formatLegShort(hedgeSpec)} ${marketHedge ? '按实际成交立即市价对冲（无保护限价）' : '按实际成交限价 IOC 对冲'}${chase}`
        : '双腿限价 FOK',
      `主腿 ${plan.qty} ${quantityLabel(baseA)}${makerLeg === 'B' ? `（锚定 ${formatLegShort(p.legA)}）` : ''}，每批最多 ${plan.slice} ${sizeLabel(baseA)}，间隔 ${plan.intervalSec} 秒`,
      ...(koreaPair(p) ? ['开仓偏离容限 2%，未对冲时限从挂单起算，超时撤余核单。', ...(exitTriggered ? ['退出条件已触发，恢复后继续只减，不再等待门槛。'] : []), ...Object.entries(plan.korea ?? {}).filter(([key]) => !exitTriggered || key.startsWith('maxNaked')).map(([k, v]) => koreaFields[k as keyof typeof koreaFields] + ' ' + v)] : []),
      `配比方式：${p.ratioMode === 'notional' ? `按名义 1:${p.ratio}` : `按${shareUnit(baseA) ? '等股' : '数量'} 1:${p.ratio}`}${spread ? `，${spread.label} ${plan.spreadBps} bp` : '，最低价差不适用'}，${marketHedge ? `挂单前对冲滑点上限 ${plan.slippageBps} bp（市价单不设限价）` : `滑点上限 ${plan.slippageBps} bp`}`,
      ...exitSummary(plan, exitUntil ?? job?.conditionalExit?.until),
      ...(spread?.hint ? [spread.hint] : []),
      ...recoverySummary(plan, recovery),
    ].join('\n');
  }
  const marketHedge = usesMarketHedge(plan);
  return [
    opening ? '开仓 · 买入 Gate，卖出 ' + VENUE[plan.short]
      : (canRestoreClose(plan) && recovery !== 'prior' ? '分批平仓' : '只减平仓') + ' · 卖出 Gate，买入 ' + VENUE[plan.short],
    maker
      ? 'Gate ' + maker + ' 挂单，' + VENUE[plan.short] + (marketHedge ? ' 按实际成交增量立即用市价单对冲（无保护限价）' : ' 按实际成交增量用限价 IOC 对冲')
      : '双腿限价 FOK',
    '每腿 ' + plan.qty + ' 股 KORU，每批最多 ' + plan.slice + ' 股，间隔 ' + plan.intervalSec + ' 秒',
    '最低价差 ' + plan.spreadBps + ' bp，' + (marketHedge
      ? '挂单前对冲滑点上限 ' + plan.slippageBps + ' bp（市价单不设限价）'
      : (maker ? '对冲' : '单腿') + '滑点上限 ' + plan.slippageBps + ' bp'),
    ...(usesQueuePricing(plan) ? [
      `优先在${opening ? '买一上方' : '卖一下方'}一档排队，未成交时 ${makerQueueWaitMs(plan) / 1000} 秒后重估追价。Binance 原生最优价可提前触发保护撤单。`,
    ] : []),
    ...recoverySummary(plan, recovery),
  ].join('\n');
}

export function previewLimits({ plan, pricing }: Preview) {
  const maker = isMakerMode(plan.mode) && MAKER_MODES[plan.mode].label;
  if (!isLegacyExecution(plan)) {
    const p = resolvePair(plan);
    const makerLeg = resolveMakerLeg(plan);
    const { makerSpec, hedgeSpec } = resolveRoleSpecs(p, makerLeg);
    if (maker) {
      const qMaker = quoteCoinOf(makerSpec.symbol) ?? 'USD';
      const qHedge = quoteCoinOf(hedgeSpec.symbol) ?? 'USD';
      const makerQty = makerLeg === 'A' ? pricing.next : (pricing.nextB ?? '—');
      const makerPx = makerLeg === 'A' ? (pricing.gateLimit ?? '—') : (pricing.shortLimit ?? '—');
      if (usesGenericMarketHedge(plan)) {
        return `预览首批 ${formatLegShort(makerSpec)} ${makerQty} ${sizeLabel(baseCoinOf(makerSpec.symbol) ?? makerSpec.symbol)}（${maker} 挂单价 ${makerPx} ${qMaker}），${formatLegShort(hedgeSpec)} 市价立即对冲（当前吃单末档 ${pricing.shortEstimate ?? '—'} ${qHedge}，无保护限价）。`;
      }
      const hedgePx = makerLeg === 'A' ? (pricing.shortLimit ?? '—') : (pricing.gateLimit ?? '—');
      const limitLabel = spreadTerms(plan)?.admissionOnly ? 'IOC 试算限价' : 'IOC 保护价';
      return `预览首批 ${formatLegShort(makerSpec)} ${makerQty} ${sizeLabel(baseCoinOf(makerSpec.symbol) ?? makerSpec.symbol)}（${maker} 挂单价 ${makerPx} ${qMaker}），${formatLegShort(hedgeSpec)} ${limitLabel} ${hedgePx} ${qHedge}。`;
    }
    const qa = quoteCoinOf(p.legA.symbol) ?? 'USD';
    const qb = quoteCoinOf(p.legB.symbol) ?? 'USD';
    return `预览首批主腿 ${pricing.next} ${sizeLabel(baseCoinOf(p.legA.symbol) ?? p.legA.symbol)}，${formatLegShort(p.legA)} 限价 ${pricing.gateLimit ?? '—'} ${qa}，${formatLegShort(p.legB)} 限价 ${pricing.shortLimit ?? '—'} ${qb}。`;
  }
  if (maker && usesMarketHedge(plan)) {
    return '预览首批 ' + pricing.next + ' 股，Gate ' + maker + ' 挂单价 ' + pricing.gateLimit +
      ' USDT，' + VENUE[plan.short] + ' 市价立即对冲（当前吃单末档 ' + (pricing.shortEstimate ?? '—') + ' USDT，无保护限价）。';
  }
  return '预览首批 ' + pricing.next + ' 股，Gate ' + (maker ? maker + ' 挂单价 ' : '限价 ') + pricing.gateLimit +
    '，' + VENUE[plan.short] + (maker ? ' IOC 保护价 ' : ' 限价 ') + pricing.shortLimit + ' USDT。';
}

export type AdlRankLevel = 'danger' | 'warn' | 'normal' | 'safe';

export interface AdlRankView {
  level: AdlRankLevel;
  badge: string | null;
  upstreamText: string;
  internalText: string;
  summaryText: string;
  detailTone: 'danger' | 'warn' | 'normal';
}

const ADL_UPSTREAM_SCALES: Partial<Record<Venue, {
  readonly scale: readonly string[];
  readonly maxValue: string;
  readonly direction: string;
  readonly mediumEnd: number;
}>> = {
  GATE: { scale: ['1', '2', '3', '4', '5'], maxValue: '5', direction: '1最高', mediumEnd: 2 },
  BINANCE: { scale: ['4', '3', '2', '1', '0'], maxValue: '4', direction: '4最高', mediumEnd: 2 },
  OKX: { scale: ['5', '4', '3', '2', '1', '0'], maxValue: '5', direction: '5最高', mediumEnd: 3 },
  BYBIT: { scale: ['5', '4', '3', '2', '1', '0'], maxValue: '5', direction: '5最高', mediumEnd: 3 },
};

const ADL_STOP_REASON_LABELS: Readonly<Record<string, string>> = {
  unsupported: '不支持只减保护单',
  rejected: '拒单停批',
  spread: '点差熔断',
  'mark-dev': '偏离标记价熔断',
  depth: '深度/冲击熔断',
  dust: '余量低于最小下单量',
  'notional-cap': '单批名义超限',
  'max-batches': '已达最大批数',
  timeout: '超时停批',
  partial: '部分成交达上限',
  'zero-fill': '零成交达上限',
  'double-adl': '双侧 ADL 冲突',
  'lag-timeout': '实仓快照滞后超限',
  'transient-exhausted': '自动恢复次数耗尽',
  'restart-limit': '重启续接超限',
  cap: '已达事件上限',
  'zero-gap': '剩余缺口已归零',
  book: '盘口不可用',
  'stale-mark': '标记价或汇率过期',
  conflict: '原单或持仓冲突',
  'manual-reconcile': '核清后已停批',
};

const ADL_PHASE_LABELS: Readonly<Record<string, string>> = {
  verifying: '核实中',
  'waiting-book': '等待盘口恢复',
  'waiting-lag': '等待实仓更新',
  'reconciling-pending': '核对在途原单',
  restarting: '短时重启复核中',
  merging: '合并同侧 ADL 中',
};

export function adlStopReasonLabel(reason?: string): string | null {
  if (!reason) return null;
  return ADL_STOP_REASON_LABELS[reason] ?? null;
}

export function adlPhaseLabel(phase?: string): string | null {
  if (!phase) return null;
  return ADL_PHASE_LABELS[phase] ?? null;
}

/** 将两层 ADL 原始档位换算为带刻度方向与综合风险分级的纯展示视图（不改变核仓与下单）。 */
export function adlRankView(rank: AdlRank): AdlRankView {
  const venue = parseSymbolInfo(rank.symbol)?.venue;
  const spec = venue ? ADL_UPSTREAM_SCALES[venue] : undefined;
  const idx = spec ? spec.scale.indexOf(rank.exchange) : -1;
  const internalNum = /^[1-5]$/.test(rank.internal) ? Number(rank.internal) : 0;
  const internalHigh = internalNum >= 4;
  const internalText = `CrossEx ${rank.internal}/5`;

  let upstreamLevel: AdlRankLevel | 'unknown' = 'unknown';
  let upstreamText = `上游 ${rank.exchange}`;
  if (spec && idx >= 0) {
    if (rank.highest || idx === 0) {
      upstreamLevel = 'danger';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·最高档）`;
    } else if (idx === 1) {
      upstreamLevel = 'warn';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·次高危）`;
    } else if (idx <= spec.mediumEnd) {
      upstreamLevel = 'normal';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·中等）`;
    } else {
      upstreamLevel = 'safe';
      upstreamText = `上游 ${rank.exchange}/${spec.maxValue}（${spec.direction}·偏低）`;
    }
  } else if (rank.highest) {
    upstreamLevel = 'danger';
    upstreamText = `上游 ${rank.exchange}（最高档）`;
  }

  let level: AdlRankLevel = 'normal';
  let badge: string | null = null;
  let detailTone: AdlRankView['detailTone'] = 'normal';
  if (upstreamLevel === 'danger') {
    level = 'danger';
    badge = internalHigh ? '极高危' : '上游最高危';
    detailTone = 'danger';
  } else if (upstreamLevel === 'warn') {
    level = 'warn';
    badge = internalHigh ? '偏高危' : '上游次高危';
    detailTone = 'warn';
  } else if (upstreamLevel === 'normal') {
    level = 'normal';
    badge = internalHigh ? '中等 · 内部靠前' : '中等';
  } else if (upstreamLevel === 'safe') {
    level = 'safe';
    badge = internalHigh ? '低风险 · 内部靠前' : '低风险';
  } else if (internalHigh) {
    level = 'normal';
    badge = '内部靠前';
  }

  return {
    level,
    badge,
    upstreamText,
    internalText,
    summaryText: `${upstreamText} · ${internalText}`,
    detailTone,
  };
}
