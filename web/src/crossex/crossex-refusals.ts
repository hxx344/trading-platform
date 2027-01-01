import { EXIT_FUNDING_UNAVAILABLE } from '../../../src/crossex/exit-conditions.ts';
import { portfolioErrors } from '../../../src/crossex/portfolio-policy.ts';
import { pairLeverageErrors } from '../../../src/crossex/pair-leverage.ts';
import { isLeverageConflict } from '../../../src/crossex/leverage-conflicts.ts';
import type { Venue } from '../../../src/crossex/types.ts';
import { READ_ONLY_MARKET, VENUE_NAME as VENUE } from '../../../src/crossex/pair.ts';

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
  ['持仓身份缺失或已变化，请重新预览一键平衡', '持仓身份缺失或已变化，请重新预览一键平衡。'],
  ['缺少计价币折 USD 汇率，请重新预览', '缺少计价币折 USD 汇率，请重新预览。'],
  ['非 legacy 合约冲突请使用通用对账核清', '非 legacy 合约冲突请使用通用对账核清。'],
  ['CrossEx 合约参数无效', 'CrossEx 合约参数无效。'],
  ['CrossEx 持仓保证金模式无效', 'CrossEx 持仓保证金模式无效。'],
  ['CrossEx 仅可撤销本任务的挂单', 'CrossEx 仅可撤销本任务的挂单。'],
  ['存在待核调仓委托，请先核对调仓', '存在待核调仓委托，请先核对调仓。'],
  ['请先绑定调仓账户', '请先绑定账户，再开启自动调仓。'],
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
  ['本批持仓身份已变化或缺失，已停止自动恢复，请人工核对原单与持仓',
    '本批持仓身份已变化或缺失，可能发生同量换仓。请人工核对两腿原单、持仓编号和创建时间，未核清前保留待核。'],
  ['首腿原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓',
    '首腿原号迟到回报与结算记录冲突，已停止自动恢复。请按原号核对逐笔成交和实仓，到任务区查看能否「核实归属并停止」。'],
  ['对冲原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓',
    '对冲原号迟到回报与结算记录冲突，已停止自动恢复。请按原号核对逐笔成交和实仓，到任务区查看能否「核实归属并停止」。'],
]);
for (const message of [
  '账户、任务或持仓已变化，请重新确认杠杆', '请先切换到目标合约对应的空腿行情', '账户现场已过期，请重新核对',
  '开启 ADL 自动只减需要两腿均支持全仓',
  'Aster 交易规格或行情不可用，请刷新后重新确认', '合约规则或风险档位缺失或过期', '标记价缺失或过期', '账户保证金率不足，暂不能带仓调整杠杆', '实际持仓超出风险档位',
  '目标杠杆须为 1 至 999 的整数', '当前杠杆无效，请重新核对', '目标杠杆超过当前风险档位上限', '可用保证金不足以降低杠杆',
  '持仓杠杆上限无效，请刷新后核对',
  '请先核清在途批次、未决委托和残腿', '请先完成或停止当前任务，待核对任务须先核实', '两腿持仓不匹配，请先处理残腿',
  '本批已有明确反证，请导出两腿原单与逐笔明细核对后人工交接',
  '两腿成交明细不完整，请核对原号、分页和查询时段后重试',
  '中间成交进度未核清，请核对分段数量、均价和累计金额',
  '缺少本组原号的旧均价证据，请补齐原单回报或人工交接',
  '两腿原单累计金额或成交均价不符，请逐笔核对后人工交接',
  '合约价格步长缺失或已变化，请核对原单成交时的合约规格',
  '两腿原单或逐笔成交未核清，保留待核，请核对成交数量、均价和金额',
  'Binance 对冲腿总量与金额已核齐，中间成交进度未通过核验。请核对分段累计量、均价和金额，重复提交相同记录无法消除差异',
  'OKX 挂单腿总量与金额已核齐，中间成交进度未通过核验。请核对分段累计量、均价和金额，重复提交相同记录无法消除差异',
  '两腿持仓身份或更新时间未核清，保留待核，请核对原仓',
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
  '开仓对冲拒单原号仍需核对，已停止补发', '临发前已出现该对冲原号的回报，请人工核对',
  '本批开仓对冲拒单原号已达上限，请人工核对', '开仓对冲拒单记录无法核实，请人工核对原号',
  'KORU 拒单原号仍需核对，已停止补发',
  '本批 KORU 拒单原号已达上限，请人工核对',
  'KORU 拒单记录无法核实，请人工核对原号',
  '本批拒单原号记录缺失，请人工核对并在外部全平后交接',
  '该原号已按零成交入账，不能重复结算，请人工核对并在外部全平后交接',
  '原号成交超出当前可归属残腿，请人工核对', '原号成交后的持仓身份或更新时间无法确认',
  '原号核零记录已变化，不能重复结算', '拒单原号仍需人工核对，不得重复结算',
  '原号核零或反证记录中断，不能按零成交重复结算', '原号核零记录与本次确认不符，不能重复结算',
  '原号逐笔身份或时间不符', '原号逐笔不完整或与终态矛盾，请人工核对', 'CrossEx 原号逐笔分页不完整',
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
  '一键平衡原号或持仓依据已变化，请重新核实',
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
  '原生跨所 ADL 未结清，双腿合约占用（L205 隔离）',
  '原生跨所人工接管后原委托或持仓仍待核实（L205 隔离）',
  'native_spread_rules 含非字符串记录（L205 fail-closed）',
  'native_spread_rules 存在缺少 symbol 的活动规则（L205 fail-closed）',
  '自动补齐无法核实保证金档位', '自动补齐可用保证金不足', '自动补齐额度无法核实', '自动补齐剩余开仓容量不足',
  '自动补齐超出持仓或风险档位杠杆上限', '自动补齐时原批次配比已变化', '自动补齐时首腿持仓杠杆超限',
  '自动补齐缺少计价币汇率或保证金币种', '自动补齐时账户、合约、行情或杠杆已变化', '自动补齐超出原批次或杠杆待核对',
  '自动补齐数量低于最小名义额', '自动修复的合约、行情或数量规则不符', '自动修复的数量规则不符（最小量或步长）',
  '单腿修复条件已变化', '自动修复期间账本已变化',
  '期权模块尚未启动成功，无法核实 Bybit 永续对冲占用（L205 fail-closed）',
  '期权对账异常且存在未决永续对冲（L205 fail-closed）',
  '资金费组合账本异常（L205 fail-closed）',
  'L205 配额检查模块键非法', 'L205 配额检查名义金额须为正有限数', 'L205 配额检查策略名义金额须为正有限数',
  'L205 配额预留模块键非法', 'L205 配额预留名义金额须为正有限数', 'L205 配额预留策略名义金额须为正有限数',
  '核仓时原单或任务已变化，请重新核对',
  '盘口与所选合约不匹配', '原生合约与除息授权不一致', '确认后价格步长已变更',
  '除息退出归属、深度或共同步长不足', '除息退出无法为余批保留双腿最小量', '除息退出无法在当前双腿上限和步长内配对',
  '缺少计价币汇率，无法计算对冲腿数量', '对冲数量与确认预览不符',
  '首腿本批名义额超过未对冲上限，请降低每批上限', '本批后名义偏离超过 2%，请调整数量或先对齐持仓',
  '平仓后剩余仓位低于起订量，请调整数量或全部退出', '两腿标记价时间差超过 2 秒', '两腿盘口时间差超过 2 秒',
  '目标合约盘口不匹配', '当前仍有挂单，请先核对', '残腿数量格式无效',
  '补齐数量不符合合约步长，请改用只减平仓模式', '残腿数量不符合合约步长',
  '目标方向盘口深度不足以覆盖平衡数量', '缺少计价币折 USD 汇率或保证金币种，请改用只减平仓模式', '未能读取目标腿实时杠杆',
  '行情或合约规则不可用，请核对', '挂单腿未确认支持 RPI', '对冲腿不支持市价单或缺少市价上限', '缺少计价币折 USD 实时估值，请核对',
  '单笔超过限价单上限，请调低每批股数', '无法按最小价位生成有效的 Gate 挂单价',
  '可用保证金不足（含剩余计划和最坏成交浮亏）', '行情与委托组合不一致',
  '对冲场所不匹配', '对冲腿数量或保护价不符合最新规则', '原保护价内对冲深度不足',
  '空腿账户风险或杠杆已变化', '对冲数量超出实际可平空仓', '对冲腿开仓容量不足',
  '对冲腿风险档位或杠杆已变化', '无法核实对冲腿保证金档位', '对冲腿可用保证金不足',
  '两腿标记价未同步', '等待组合净浮盈或贴水达到退出条件，缺数据不触发',
  '等待 KORU 贴水达标', '等待 EWY 溢价达标', '等待日净资金费达标',
  '缺少基差、深度或资金费周期', '等待扣除进场成本、退出手续费及一天资金费后收益达标',
  '本次确认已满 24 小时或时钟异常，已暂停。继续执行须重新确认',
  '平衡模式仅支持只减平仓（reduce）或补齐缺失腿（hedge）', '滑点上限须为 0 至 500 bp 的有效数值',
  '空腿仅支持 Binance 或 OKX', '执行模式仅支持双 FOK、普通 Maker 或 RPI',
  '须指定开仓或平仓', '间隔须为 1 至 86400 秒的整数', '总股数和每批股数须大于零且每批不超总量',
  '预览较多，请稍后重试', '账户或任务有变更，请重新预览', '请先停止或核对当前任务',
  '请先等待当前操作或恢复账本', '残腿方向已变化，请重新预览', '无法生成一键平衡报价',
  '须确认封存的原请求操作及编号', '不可核对其他会话或操作', '原请求仍在处理中，暂不能封存',
  '账户连接已变化，请刷新后重试', '尚未连接专用 Gate CrossEx 账户', '账户连接或服务状态已变化，请重试',
  '当前连接不支持分页查询历史记录', '连接已变化，请刷新',
  '私有连接重建期间任务、账户或委托状态已变化', '当前连接无法重建私有通道',
  '重连后私有通道或账户不符', '重连核对期间私有推送已变化，请核对原单',
  ...Object.values(portfolioErrors),
]) refusalHints.set(message, message + '。');

for (const venue of ['GATE', 'BINANCE', 'OKX'] as const) {
  const reason = ' 持仓编号或创建时间已变化，已停止自动恢复，请人工核对后继续';
  refusalHints.set(venue + reason, VENUE[venue] + reason + '。');
}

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
  for (const suffix of [
    '剩余开仓容量不足',
    '杠杆或委托名义额超出风险档位上限',
    '杠杆或委托名义额超出计划总仓位风险档位',
    '总仓位超出风险档位',
    '杠杆无效',
    '持仓杠杆上限无效，请刷新后核对',
    '须使用通用双腿定价',
    '请使用通用调仓而非 legacy 一键平衡',
  ] as const) {
    if (!refusalHints.has(`${venue} ${suffix}`)) {
      refusalHints.set(`${venue} ${suffix}`, `${venue} ${suffix}。`);
    }
  }
}
const QUOTE_ERROR_SET = new Set(QUOTE_ERROR_ISSUES);

const BALANCE_MIN_OPEN_RE = /^补齐(?:股数|数量)低于最小委托量 (\d{1,18}(?:\.\d{1,24})?)(?: 股)?（含最低名义额），请改用只减平仓模式$/;
const BALANCE_MIN_CLOSE_RE = /^残腿(?:股数|数量)低于合约最小委托量 (\d{1,18}(?:\.\d{1,24})?)(?: 股)?$/;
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
const L205_CROSSEX_SYM_RE = /^CrossEx ([A-Z0-9_:-]{1,40}) 存在跨策略 L205 冲突$/;
const L205_SHARED_BINANCE_RE = /^[A-Z0-9_:-]{1,32} 正在「(?:Apyx 脱锚执行|除息套利)」中使用(?:同一 )?Binance 账户(?:对冲或挂单|持仓或待核对异常)（L205 隔离）$/;

const DYNAMIC_LEVERAGE_REJECT_RE = /^([A-Z0-9_]+) 杠杆未调整，(CrossEx (?:发送前检查未通过，请求未发出|拒绝授权，请检查密钥、交易权限与时间|拒绝调整杠杆，请核对风险档位和可用保证金))$/;
const REBALANCE_DEPTH_RE = /^(对冲腿|锚腿)盘口在滑点保护价 (\d{1,18}(?:\.\d{1,12})?) 内深度不足（可成交 (\d{1,18}(?:\.\d{1,12})?) \/ 需 (\d{1,18}(?:\.\d{1,12})?)）$/;
const REBALANCE_PARAM_RANGE_RE = /^调仓参数 (windowStartBeforeCloseMin|windowEndBeforeCloseMin|intervalMin|minDriftPct|minDeltaUsd|forceDeltaUsd|slippageBps) 超出合法范围（(\d{1,10}(?:\.\d{1,6})?)–(\d{1,10}(?:\.\d{1,6})?)）$/;
const REBALANCE_FX_MISSING_RE = /^缺少 ([A-Z0-9]{1,16}|计价币) (?:折 USD 实时估值(?:，已暂停调仓计算)?|估值)$/;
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
const PAIR_BATCH_MIN_RE = /^无法按每批上限拆分，主腿每批至少 (\d{1,18}(?:\.\d{1,24})?) 股（含双腿最小量与最低名义额）$/;
const LEGACY_BATCH_MIN_RE = /^无法按每批上限拆分，每批至少 (\d{1,18}(?:\.\d{1,24})?) 股（含最低名义额）$/;
const PAIR_STEP_MULTIPLE_RE = /^每批与剩余(?:主腿数量须为 |股数须为共同步长 )(\d{1,18}(?:\.\d{1,24})?) 的正整数倍$/;
const PAIR_OPEN_FX_CALC_RE = /^缺少 ([A-Z0-9]{1,16}|计价币) 折 USD 实时估值，无法安全折算开仓金额（请先连接账户或刷新）$/;
const PAIR_QUOTE_ISSUE_RE = new RegExp(`^(${PAIR_LABEL_SRC}) (.+)$`);
const PAIR_RPI_UNSUPPORTED_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 不支持 RPI 挂单，请切换挂单腿或改选普通 Maker \\/ 双 FOK$`);
const PAIR_LIMIT_PRICE_FAIL_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 无法按当前滑点生成有效限价$`);
const PAIR_NO_MARKET_ORDER_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 当前合约不支持市价单或缺少市价上限$`);
const PAIR_MAX_MARKET_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 单笔超过市价上限 (\\d{1,18}(?:\\.\\d{1,24})?)，请调低每批数量$`);
const PAIR_LEAD_MAX_LIMIT_RE = /^主腿单笔超过限价上限 (\d{1,18}(?:\.\d{1,24})?)$/;
const PAIR_LEG_MAX_LIMIT_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 单笔超过限价上限 (\\d{1,18}(?:\\.\\d{1,24})?)，请调低每批数量$`);
const PAIR_CALC_BELOW_MIN_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 计算量 (\\d{1,18}(?:\\.\\d{1,24})?) 低于最小下单量 (\\d{1,18}(?:\\.\\d{1,24})?)，请适当增大本批金额$`);
const PAIR_BOOK_DEPTH_SHORT_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 盘口深度不足以覆盖 (\\d{1,18}(?:\\.\\d{1,24})?) 股$`);
const PAIR_SLIPPAGE_EXCEEDED_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 吃单滑点超出 (\\d{1,4}(?:\\.\\d{1,8})?) bp 上限$`);
const PAIR_LEV_TIER_EXCEEDED_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 杠杆 ([1-9]\\d{0,2})× 超过当前档位上限 (\\d{1,6}(?:\\.\\d{1,4})?)×，请先调低杠杆$`);
const PAIR_CAPACITY_SHORT_RE = new RegExp(`^(${PAIR_LABEL_SRC}) 可开额度不足（剩余 (-?\\d{1,18}(?:\\.\\d{1,12})?)）$`);
const PAIR_SPREAD_BELOW_RE = /^(?:当前|末档)价差 (-?\d{1,12}(?:\.\d{1,4})?) bp 低于目标 (-?\d{1,12}(?:\.\d{1,8})?) bp$/;
const PARAM_KEY_RANGE_RE = /^请核对参数范围和小数格式（(qty|slice|spreadBps|slippageBps|capital|gateLeverage|shortLeverage|legALeverage|legBLeverage|feeBps|dividend)）$/;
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
  if (m) return part + '。';
  m = BALANCE_MIN_CLOSE_RE.exec(part);
  if (m) return part + '。';
  m = REBALANCE_DEPTH_RE.exec(part);
  if (m) return `${m[1]}盘口在滑点保护价 ${m[2]} 内深度不足（可成交 ${m[3]} / 需 ${m[4]}）。`;
  m = REBALANCE_PARAM_RANGE_RE.exec(part);
  if (m) return `调仓参数 ${m[1]} 超出合法范围（${m[2]}–${m[3]}）。`;
  m = REBALANCE_FX_MISSING_RE.exec(part);
  if (m) return part + '。';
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
  if (
    LEGACY_BATCH_MIN_RE.test(part)
    || PAIR_STEP_MULTIPLE_RE.test(part)
    || PAIR_OPEN_FX_CALC_RE.test(part)
    || PAIR_RPI_UNSUPPORTED_RE.test(part)
    || PAIR_LIMIT_PRICE_FAIL_RE.test(part)
    || PAIR_NO_MARKET_ORDER_RE.test(part)
    || PAIR_MAX_MARKET_RE.test(part)
    || PAIR_LEAD_MAX_LIMIT_RE.test(part)
    || PAIR_LEG_MAX_LIMIT_RE.test(part)
    || PAIR_CALC_BELOW_MIN_RE.test(part)
    || PAIR_BOOK_DEPTH_SHORT_RE.test(part)
    || PAIR_SLIPPAGE_EXCEEDED_RE.test(part)
    || PAIR_LEV_TIER_EXCEEDED_RE.test(part)
    || PAIR_CAPACITY_SHORT_RE.test(part)
    || PAIR_SPREAD_BELOW_RE.test(part)
    || PARAM_KEY_RANGE_RE.test(part)
  ) {
    return part + '。';
  }
  m = PAIR_QUOTE_ISSUE_RE.exec(part);
  if (m && QUOTE_ERROR_SET.has(m[2])) return `${m[1]} ${m[2]}。`;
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
  if (L205_CROSSEX_SYM_RE.test(text)) return text + '。';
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
