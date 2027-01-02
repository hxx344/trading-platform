# 模块文档与经验索引

[2026-12-28 全平台审查与发布验收](reviews/2026-12-28-platform-wide.md) 按页面列出业务链路、后台服务、问题编号、性能复测和各批独立审查记录。

先按模块名称查文档，再按改动涉及的操作找经验条目。跨模块改动取各部分的并集。例如修改 CrossEx 对冲逻辑，除 CrossEx 专项外，还须查下单、撤单、盘口、恢复和账户归属等相关场景。新增模块在此登记，历史说明留在对应模块文档。

## 开发前必读

| 改动涉及 | 先读 |
| --- | --- |
| 合约价差资金费套利的分批一挂一吃回本、整笔深度、24h 净排序与回本上限 | [分批挂吃回本](monitor.md#合约价差分批挂吃回本) · [审查与验收](reviews/2027-01-02-perpetual-funding-payback.md) |
| 合约价差发现机会的交易入口、回本时间、做多与做空交易所 | [组合筛选](monitor.md#合约价差的交易入口回本时间与多空交易所筛选2027-01-02r2) · [审查与验收](reviews/2027-01-02-perpetual-opportunity-filters.md) |
| CrossEx 工作台与双通道对比的盘口校时、慢请求和断流回退 | [盘口校时](crossex.md#慢请求后的盘口校时2027-01-02r2) · [回归与审查](reviews/2027-01-02-crossex-book-clock.md) |
| CrossEx 只减市价对冲分段均价、旧版拒绝重查与停发 | [分段核验](crossex-repair.md#只减市价对冲的分段均价复核2027-01-02r3) · [审查与跨版本回放](reviews/2027-01-02-crossex-segment-precision.md) |
| CrossEx 独立合约只减争议隔离、未入账对冲复核与诊断 | [CrossEx](crossex.md#独立合约的只减争议隔离与未入账对冲复核2027-01-02r3) · [原号与补差](crossex-repair.md#只减平仓市价对冲待核2027-01-02r3) · [MCP 诊断](mcp.md#只减对冲待核诊断2027-01-02r3) · [审查与回归](reviews/2027-01-02-crossex-pending-close.md) |
| CrossEx 同户另一组委托冲突、切组核对与未分仓实仓参考 | [CrossEx](crossex.md#同户委托冲突与全户实仓核对2027-01-02r3) · [审查与回归](reviews/2027-01-02-crossex-peer-orders.md) |
| CrossEx 执行拒单与多配对保证金/调仓/平衡风控、原生跨所接管未决与 ADL 账户锁及连接器读途吊销、双通道工作台校时与 409 契约、MCP 多配对对账 | [CrossEx](crossex.md#跨所执行多配对保证金与调仓风控收口2027-01-02r3) · [原生跨所](native-spread.md#账户接管未决隔离读途凭据吊销与工作台校时门禁2027-01-02r3) · [前端工作台](frontend.md#2027-01-02-跨所套利双通道校时在途写入保护与拒绝提示收口r3回滚-v04393) · [MCP 对账](mcp.md#crossex-多配对组合持仓与冲突对账2027-01-02r3) · [审查与验收](reviews/2027-01-02-crossex-native-audit.md) |
| 原生跨所配对的 ADL 待核仓原因 | [原生跨所](native-spread.md#adl-待核仓原因2027-01-02r3) |
| CrossEx 残腿整步只减、共享腿 ADL 等待、自动调仓临发过期、PEPE 与 KORU 人工核单分页 | [CrossEx](crossex.md#残腿整步只减共享腿等待与人工逐笔复核2027-01-02r3) · [原号与补差](crossex-repair.md) · [审查与回归](reviews/2027-01-02-crossex-repair.md) |
| CrossEx 全合约成交精度、旧争议保仓停止、原单阻塞提示和当前残腿 | [CrossEx](crossex.md#合约成交精度与争议批次保仓停止2027-01-02r3) · [原号与补差](crossex-repair.md) · [本地诊断](mcp.md#crossex-带仓停止诊断2027-01-02r3) |
| 原生跨所 Bitget 平多平空、旧任务原号复核 | [单向平仓与升级复核](native-spread.md#bitget-单向平仓与升级复核2027-01-02r3) · [执行器](executor.md) |
| 人工接管、追价拒绝、急停历史未结和旧登录原号 | [执行器](executor.md#追价拒绝与已接管委托复核r3回滚-v04383) · [交易回执](trade-requests.md#跨登录的回执隔离r3回滚-v04383) |
| Maker 分片、MEV 同号轮查、期权永续与 RFQ、专户旧版核单和共享 STRC 冻结 | [DEX](dexspread.md) · [MEV](mev.md) · [期权](options.md) · [除息套利](exdiv-arb.md) · [Apyx](apyx.md) |
| Bitget 统一账户空仓交接、CrossEx KORU 拒后中断与补记、CI 耗时追踪 | [四腿](exdiv-arb.md) · [原生跨所](native-spread.md) · [CrossEx](crossex.md) · [CI](ci.md) · [审查与回归](reviews/2027-01-01-koru-recovery-ci.md) |
| 资产账本 Bitget 总资产估值同步与原生跨所账户只读复用（`asset:bitget` / `native-spread:bitget`，UTA 净权益+资金账户与经典全子账户估值、链上充值核验复用、资产页 Bitget 卡片一键复用与设置页统一管理，R3，回滚 `v0.435.0`） | [资产账本 Bitget 复用](asset.md#bitget-总资产估值同步与原生跨所账户只读复用2026-12-31r3回滚版本-v04350) · [跨模块复用](global-risk.md#7-gate-双池保证金展示与跨模块-api-互通复用r3--v03260) · [前端入口](frontend.md#2026-12-31-资产账本-bitget-总资产估值同步与跨所一键复用r3回滚-v04350) · [审查与验收](reviews/2026-12-31-asset-bitget-reuse.md) |
| 跨所套利统一页签、通道切换、持仓与任务汇总、双通道对比 | [页面入口](frontend.md#跨所套利统一工作台r3) · [原生跨所](native-spread.md#跨所套利统一工作台r3) · [CrossEx](crossex.md#跨所套利统一工作台r3) · [审查与验收](reviews/2026-12-31-unified-arbitrage.md) |
| CrossEx 双侧订单簿、本组挂单余量、首批拟挂价、市价对冲逐档估算和手机布局 | [CrossEx](crossex.md#双侧订单簿与市价范围) · [审查与验收](reviews/2026-12-31-crossex-ladder.md) |
| Top 100 现货与链上原生币/包装币/LST 折价及「砸盘 vs 超发」归因监控（`#/onchain-discount`，独立 `onchain-discount.sqlite`、Multicall3/Solana 供给、按需 Mint 二跳取证与飞书迟滞告警，R2，回滚 `v0.432.1`） | [链上折价与超发监控](onchain-discount.md) · [前端入口](frontend.md) · [首版审查](reviews/2026-12-31-onchain-discount.md) · [实盘修复审查](reviews/2026-12-31-onchain-discount-live-fixes.md) |
| 全平台说明精简、实盘委托预览、行情与盈亏口径 | [前端说明](frontend.md#全平台说明精简2026-12-31r2) · [CrossEx](crossex.md#实盘委托预览) · [审查与验收](reviews/2026-12-31-concise-ui.md) |
| 开发质量、共享能力、架构决策、测试选择、审查和候选发布 | [质量治理](quality.md) · [CI 与验收](ci.md) · [审查](code-review.md) · [发布](release.md) |
| CrossEx 历史已实现资金费、跨组合查询、同号冲突隔离与待核期间的账单刷新 | [配对历史资金费](crossex.md#配对历史资金费) · [审查与验证](reviews/2026-12-30-crossex-settled-bills.md) |
| CrossEx 残腿与一键平衡的持仓身份、逐笔金额、KORU 拒后核单及只减冷却、调度、历史分页与工作台时效 | [维护入口与联合验收](crossex.md#残腿持仓身份成交核对与工作台时效2026-12-30r3) · [原号核对与暂停撤权](crossex.md#koru-原号核对与暂停撤权) · [手动核平交接](crossex.md#手动只减核平后的人工交接p1cx-flat-balance) |
| CrossEx 分阶段拆分通用执行、恢复与组合风险、服务调度和历史、工作台刷新、连续挂撤与待核回执 | [维护入口](crossex.md#分阶段拆分执行与服务及工作台提示2026-12-30r3) · [审查与验收](reviews/2026-12-30-crossex-refactor.md) |
| CrossEx 未决 IOC 人工全平交接、部分成交撤余、残腿与尾量、ADL 和调仓保护、账户写入与命令账 | [CrossEx](crossex.md#未决交接残腿修复与调仓保护2026-12-30r3) · [原号与补差](crossex-repair.md) |
| CrossEx 通用双腿执行行情、挂单保活中断、首腿核仓与补差及只减回退的原号复核 | [CrossEx](crossex.md#通用双腿挂单保活与残腿核对2026-12-30r3) |
| CrossEx 新挂单复核、PEPE 市价、快速成交价差与 MCP 诊断 | [CrossEx](crossex.md#新挂单复核pepe-市价与快速成交参考2026-12-30r3) · [只读诊断](mcp.md#crossex-自动复查诊断2026-12-30r3) |
| CrossEx 1000PEPE 市价均价截短、迟到逐笔与普通 Maker 资产通知 | [成交复核和挂单保护](crossex.md#pepe-市价成交复核与普通-maker-资产通知2026-12-31r3) · [只读诊断](mcp.md#crossex-自动复查诊断2026-12-30r3) · [审查](reviews/2026-12-31-crossex-pepe-confirm.md) |
| CrossEx 1000PEPE 六位截短和旧满成争议的人工停止 | [带仓停止](crossex.md#pepe-六位均价与带仓停止2027-01-01r3) · [原号核对](crossex-repair.md#同批对冲的统计冲突) · [审查](reviews/2027-01-01-crossex-pepe-stop.md) |
| CrossEx PEPE 带仓停止、MCP 按组合查询本批留存逐笔和复核失败 | [只读诊断](mcp.md#crossex-带仓停止诊断2027-01-02r3) · [CrossEx](crossex.md#pepe-带仓停止的本地诊断2027-01-02r3) · [审查与验收](reviews/2027-01-02-crossex-mcp-review.md) |
| CrossEx 满成对冲的同毫秒中间进度、带仓停止和待核出口 | [进度复核](crossex.md#pepe-带仓停止的毫秒内进度2027-01-02r3) · [审查与验收](reviews/2027-01-02-crossex-pepe-progress.md) |
| CrossEx PEPE 分段均价截短与完整毫秒末端的判定 | [完整边界](crossex.md#pepe-带仓停止的完整毫秒边界2027-01-02r3) · [17 个进度回放](reviews/2027-01-02-crossex-pepe-boundary.md) |
| CrossEx 普通 Maker 分批开仓同价排位、原量复核与撤单原因 | [CrossEx](crossex.md#分批开仓保留排位与零成交撤单原因2026-12-30r3) · [只读诊断](mcp.md#crossex-自动复查诊断2026-12-30r3) · [审查与回放](reviews/2026-12-30-crossex-maker-queue.md) |
| CrossEx 统一工作台入口、多组合对比与带参直达 | [统一工作台入口](crossex.md#统一工作台入口2026-12-30r3) |
| CrossEx 组合工作台、手机委托、成交历史图和实时一档 | [工作台与行情](crossex.md#统一交易工作台和按需成交行情2026-12-30r3) · [USDT 与 USDC 双腿历史价差](crossex.md#usdt-与-usdc-双腿历史价差2026-12-30r2) |
| 合约价差带入 CrossEx、在售目录缺腿和手动重查 | [合约价差](monitor.md#crossex-交易入口) · [CrossEx](crossex.md#从合约价差核对在售合约2026-12-30r2) · [审查和验证](reviews/2026-12-30-crossex-entry-check.md) |
| CrossEx 账户手续费、退出估算、缩量对冲与执行质量、历史净费差 | [CrossEx](crossex.md#账户费用对冲执行与历史资金费2026-12-30r3) · [账户费用](crossex-cost.md) · [路由拒单](crossex-repair.md) · [历史资金费](crossex-carry.md) · [集成验收](reviews/2026-12-30-crossex-integration.md) |
| CrossEx 通用双腿首轮对冲误杀修复与可选市价对冲（R3，回滚 `v0.422.0`） | [CrossEx](crossex.md#通用双腿首轮对冲误杀修复与可选市价对冲2026-12-30r3回滚版本-v04220) · [审查与验收](reviews/2026-12-30-crossex-generic-market-hedge.md) |
| 原生规则暂停改参、批量暂停开仓、分时挂单、未配平单腿，CrossEx 通用条件退出 | [原生跨所](native-spread.md)、[CrossEx](crossex.md)、[回退预览](update.md) · [审查与验证](reviews/2026-12-30-dual-desk-controls.md) |
| CrossEx 三栏工作台、手机组合卡、双腿价格与开仓价差走势 | [CrossEx](crossex.md#三栏工作台与手机组合卡2026-12-30) · [审查与验收](reviews/2026-12-30-crossex-workbench.md) |
| CrossEx 当前组合筛选、已结束任务与历史组合切换 | [CrossEx](crossex.md#当前组合与历史组合2026-12-30r2) |
| CrossEx 双腿持仓的开仓均价、成本参考、开仓价差与当前标记价差 | [持仓口径](crossex.md#双腿持仓的开仓价差与当前价差) · [审查与验证](reviews/2026-12-31-crossex-position-spreads.md) |
| 合约价差独立入口（左侧栏「市场与机会」`#/perpetual`、共享运行监控开关状态机、旧 `?monitor=perpetual#/monitor` 深链无痕重定向，R2，回滚 `v0.418.0`） | [docs/frontend.md](frontend.md#合约价差独立入口perpetual2026-12-30r2回滚版本-v04180)、[docs/monitor.md](monitor.md#合约价差独立入口2026-12-30r2回滚版本-v04180) · [审查与验收](reviews/2026-12-30-perpetual-nav-and-crossex-entry-basis.md) |
| CrossEx 组合工作台开仓加权实际成交价差与两腿均价展示（账本基数 + 连续成交双证据核验与 fail-closed 降级，R2，回滚 `v0.418.0`） | [docs/crossex.md](crossex.md#组合开仓实际价差与两腿均价展示r2回滚版本-v04180) · [审查与验收](reviews/2026-12-30-perpetual-nav-and-crossex-entry-basis.md) |
| 原生开平价差、金额折算、净收益与规则复制，CrossEx 费率、组合收益和行内操作，双腿参数模板 | [原生跨所](native-spread.md)、[CrossEx](crossex.md) · [审查与验证](reviews/2026-12-30-dual-desk-insights.md) |
| CrossEx 拒单原因与首腿连续不明拒单暂停 | [CrossEx](crossex.md#拒单原因与连续拒单暂停2026-12-30r3) · [审查与验收](reviews/2026-12-30-crossex-reject.md) |
| Alpha 老币二次窒息洗盘补充池（`>180d`，<=20 槽、K 线先行短路）与非 EVM（Sui/Solana）轻量晋级标注「非 EVM 需人工复核」（R2，回滚 `v0.414.1`） | [docs/token-regime.md](token-regime.md#alpha-老币二次窒息洗盘补充池与非-evm-轻量晋级2026-12-30r2回滚版本-v04141) · [审查与验收](reviews/2026-12-30-alpha-control-old-nonevm.md) |
| CrossEx 通用双腿普通 Maker 挂单降频、原地保活与自动恢复提速（R3，回滚 `v0.414.1`） | [CrossEx](crossex.md#通用双腿挂单降频与自动恢复提速2026-12-30r3回滚版本-v04141) · [审查与验收](reviews/2026-12-30-crossex-generic-recovery-speed.md) |
| Binance Alpha 45–90 天新币高控盘自动追踪（四桶控盘穿透、7 红线/6 硬门槛排雷、`#/token-regime` 猎手板块与默认关闭的入池飞书提醒，R2，回滚 `v0.412.2`） | [docs/token-regime.md](token-regime.md#binance-alpha-4590-天高控盘追踪2026-12-29r2回滚版本-v04122)、[docs/frontend.md](frontend.md) |
| CrossEx Aster USDT 永续、Bybit 双向挂单与 IOC 对冲（R3，回滚 `v0.415.0`） | [CrossEx](crossex.md#aster-usdt-永续双腿交易2026-12-30r3) · [审查与验收](reviews/2026-12-30-crossex-aster.md) |
| CrossEx 字号、任务卡、委托预览与风险提示 | [CrossEx](crossex.md#页面字号与任务提示2026-12-29r2) · [审查与验收](reviews/2026-12-29-crossex-display.md) |
| CrossEx 当前持仓明细、归属差异与资费摘要 | [CrossEx](crossex.md#当前持仓只列非零实仓2026-12-29r2) |
| CrossEx 已有配对加仓、开仓参数回填和部分平仓后复用（R3） | [CrossEx](crossex.md#已有配对加仓与参数回填2026-12-29r3) · [审查与验证](reviews/2026-12-29-crossex-add.md) |
| PEPE 跨所导入、1000PEPE 份数与基础币、双向配比和手动仓（R3） | [监控](monitor.md#pepe-排行交易入口2026-12-29r3)、[原生套利](native-spread.md#pepe-交易单位2026-12-29r3)、[CrossEx](crossex.md#pepe-配比与价差2026-12-29r3) |
| CrossEx Hyperliquid 主盘跨所交易、限价与名义上限、双向选腿、价差预设与资金利用率对比（R3） | [CrossEx](crossex.md#hyperliquid-主盘跨所交易2026-12-29r3) · [合约价差](monitor.md#crossex-交易入口) · [资金费多腿](funding-arb.md#多腿求解的-crossex-对比范围2026-12-29r3) |
| 永续监控 6 项数据完备性补齐（Lighter/rh-Lighter/Aster 单边 OI、rh-Lighter/Entropy 整点倒计时、全所加密 `identityVerified`、Binance `USD1`/Bybit TradFi 费率、Lighter 后台 REST 盘口、防限流辅助 `ticker/<id>` 分片，R2，回滚 `v0.404.1`） | [docs/monitor.md](monitor.md#永续监控数据完备性与防限流补齐2026-12-29r2回滚版本-v04041)、[docs/funding-arb.md](funding-arb.md#跨所套利精选默认筛选高-fdv低波动与双腿强流动性2026-12-29r2回滚版本-v04020) |
| 跨所套利三板块精选筛选（`#/funding-arb` 机会榜与多腿求解、合约价差、资金费率排行默认高 FDV / 低波动 / 双腿强流动预设、`screen-meta`、OI 未披露按量核验、Variational 7d 采样降级与一键全市场切换，R2，回滚 `v0.402.0`） | [docs/funding-arb.md](funding-arb.md#跨所套利精选默认筛选高-fdv低波动与双腿强流动性2026-12-29r2回滚版本-v04020)、[docs/monitor.md](monitor.md#合约价差与资金费率排行精选默认筛选2026-12-29r2回滚版本-v04020) |
| 双腿保证金与强平预警、原生 ADL 和规则通知、CrossEx 组合通知 | [飞书通知](feishu-alerts.md)、[原生跨所](native-spread.md)、[CrossEx](crossex.md) · [审查与验收](reviews/2026-12-30-dual-desk-alerts.md) |
| 任何页面（新模块页面、已有页面改版） | [docs/frontend.md](frontend.md)《页面开发规则》 |
| 全平台筛选、排序和时间窗记忆（8 个工作区，R2，回滚 `v0.406.0`） | [覆盖清单、时间与账户边界](frontend.md#全平台筛选记忆) |
| 行情与机会列表的本机筛选记忆、临时跳转和重置（R2，回滚 `v0.405.0`） | [页面规则与覆盖列表](frontend.md#行情与机会列表的筛选记忆)、[合约价差](monitor.md)、[资金费套利](funding-arb.md) |
| 登录到期后重新打开或刷新首页、静态资源失权 | [登录表单与权限](security-audit.md#到期后重新打开登录页2026-12-30r3)、[页面入口](frontend.md#登录过期后打开首页) · [审查与验收](reviews/2026-12-30-login-expiry.md) |
| 24 小时持久交易模式（覆盖日常交易、调杠杆与策略参数）、顶栏锁定、方式记忆、分级二次校验、2FA、登录保护与操作审计（R3，回滚 `v0.429.2`） | [docs/security-audit.md](security-audit.md#24-小时持久交易模式覆盖调杠杆与策略参数及顶栏锁定2026-12-30r3) |
| 新模块接入、范围与决策 | [docs/plan.md](plan.md) |
| 执行器语义 | [docs/executor.md](executor.md) |
| 原生跨所 4/6/8 腿单所保证金对冲资金费率套利求解器（`#/funding-arb` 多腿求解页签、`GET /api/funding-arb/multi-leg`、配比、保守净额、达标筛选、五维评分与单所波动减震，R2，回滚 `v0.397.0`） | [docs/funding-arb.md](funding-arb.md#多腿求解的配比和达标筛选)、[docs/frontend.md](frontend.md#跨所资金费套利监控页funding-arbr2回滚版本-v02871) |
| 五大中性套利升级（RWA 休市日历/1:1 映射/`onlyIsolated` 逐仓护栏，资金费 `dualPositive`/`varZeroRwa`/`91-9` 期现腿/`50-50` 双所分仓，原生跨所 DEX `automation.funding`/首腿 `Alo-PostOnly+IOC`/`:00..:04` 防踩踏，DEX M2 泛化 HL `Alo` + Lighter `1..4` 子号 `160 tx/min` + BBO 微切片 + `:58:30–:01:30` 防毒 + `litLease` 双 Maker 反马丁硬帽，双端 ADL 极速只减、HyperEVM `HyperLend` E-Mode + `Spot USDC` 热备盾双层告警与 `external-arb` 期现校准/全子号合并/马丁标注/Variational `SettlementPool` 自动发现；R3，回滚 `v0.385.0`） | [docs/dexspread.md](dexspread.md#95-中性套利微观执行升级rwa-休市日历与逐仓护栏m2-泛化-hl-alo--lighter-多子号分片整点防毒护盾litlease-双-maker-与-adl-极速只减2026-12-25r3回滚版本-v03850)、[docs/funding-arb.md](funding-arb.md#双边正费率var-0-rwa-专筛919-期现合成腿与双-dex-5050-抗-adl-分仓2026-12-25r3回滚版本-v03850)、[docs/native-spread.md](native-spread.md#dex-自动资金费规则整点防踩踏首腿-alopost-onlyioc-与-adl-极速只减2026-12-25r3回滚版本-v03850)、[docs/asset.md](asset.md#hyperevm-hyperlend-e-mode-健康度与-spot-usdc-热备盾双层告警2026-12-25r3回滚版本-v03850)、[docs/analytics.md](analytics.md#外部套利期现净利校准全子号树合并马丁挂单标注与-variational-结算池自动发现2026-12-25r3回滚版本-v03850) |
| 四腿经典账户增仓保证金、双组对冲额度、核单释放与 Hyperliquid 成交页完整性 | [docs/exdiv-arb.md](exdiv-arb.md) |
| CrossEx 当前配对两腿一键调整、上限杠杆与最大持仓数量和金额 | [模块说明](crossex.md#当前配对两腿调至杠杆上限2026-12-29r3) · [审查与验证](reviews/2026-12-29-crossex-pair-leverage-funding.md) |
| CrossEx 分组合约杠杆调整与冲突提示 | [docs/crossex.md](crossex.md#按合约核对跨组合杠杆冲突2026-12-29r3) |
| CrossEx 多配对在线、分仓与共享腿、全户额度、原号恢复及急停 | [docs/crossex.md](crossex.md#同-uid-多配对持仓并发执行与共享合约r32026-12-26) |
| CrossEx 组合收益、OKX 分钟费率、逐期账单与历史持仓核对、首批成本和委托前后对照 | [模块说明](crossex.md#组合收益首批成本与委托对照2026-12-28r2) · [累计资金费与下期年化](crossex.md#当前配对两腿调至杠杆上限2026-12-29r3) · [下期杠杆年化](crossex.md#下期杠杆年化2026-12-30r2) · [费率时效与账单口径](crossex.md#配对历史资金费) · [收益审查](reviews/2026-12-28-crossex-insights.md) · [费率与账单审查](reviews/2026-12-30-crossex-funding-display.md) |
| CrossEx 通用双腿挂撤、查单、对冲与自动复核提速 | [docs/crossex.md](crossex.md#通用双腿挂撤查单对冲与自动复核提速2026-12-28r3回滚版本-v03980) |
| CrossEx 挂单腿建议、对冲买卖点差与滑点内首批深度 | [docs/crossex.md](crossex.md#挂单腿建议2026-12-28r2) |
| CrossEx 通用普通 Maker 分批开仓零成交后持续追价与授权范围 | [docs/crossex.md](crossex.md#普通-maker-分批开仓持续追价2026-12-28r3回滚版本-v03950) |
| CrossEx 普通 Maker 单批与分批只减平仓零成交后持续追价 | [CrossEx](crossex.md#普通-maker-只减平仓持续追价2026-12-29r3) |
| CrossEx Maker 批次截止、通用组合价差准入与总览估值 | [docs/crossex.md](crossex.md) |
| 币种雷达回拨、分所 OI 回补与阶段告警重试，资金费混合卡去重 | [docs/token-regime.md](token-regime.md)、[docs/funding-arb.md](funding-arb.md) |
| 领先测速事件截断与 Morpho 空池手动刷新 | [docs/dexspread.md](dexspread.md)、[docs/apyx.md](apyx.md) |
| 日报和期权 AI 停服清理，独立 MEV Worker 安装失败回滚 | [docs/daily-report.md](daily-report.md)、[docs/mev.md](mev.md) |
| CrossEx KORU 普通 Maker 满成已配平后的挂单回报冲突自动核对与续批 | [docs/crossex.md](crossex.md#koru-已满成挂单冲突自动复核2026-12-24r3) |
| CrossEx KORU 分批平仓只减拒单后回补 Gate、按实际已平股数续批 | [docs/crossex.md](crossex.md#koru-分批平仓只减被拒后回补-gate2026-12-27r3) |
| CrossEx KORU 只减平仓单腿遭合约规则拒绝后的复查间隔与限制提示 | [docs/crossex.md](crossex.md#koru-平仓单腿规则拒绝后快速复查2026-12-24r3) |
| DEX 价差引擎的行情采样、历史与回测、账户、剥头皮报表和总览 | [引擎拆分第一批](dexspread.md#引擎拆分第一批2027-01-01r3) |
| DEX M2 原号核单、紧急平仓、逐仓复核和 ADL 尾差 | [docs/dexspread.md](dexspread.md) 第 99 节 |
| DEX 双边被动挂单临发重验盘口、查无委托按签名期限与账户证据归档 | [docs/dexspread.md](dexspread.md#97-双边被动挂单临发重验盘口与查无委托归档2026-12-27r3回滚版本-v03921) |
| CrossEx 一键平衡发送前重验盘口、规则、标记价与开仓容量 | [docs/crossex.md](crossex.md#一键平衡发送前重验2026-12-27r3回滚版本-v03910) |
| CrossEx 持仓区各腿保险基金池容量、Gate 同池推断与同池压力（只读） | [docs/crossex.md](crossex.md#adl-池子容量展示2026-12-23r2) |
| CrossEx 双腿一档开平价差、中间价差与小时收盘走势 | [docs/crossex.md](crossex.md#双腿价差走势2026-12-23r2)、[docs/monitor.md](monitor.md#m-5c-小时收盘缓存与缺口回补) |
| CrossEx ADL 极速触发、连续减仓、三档保护限价与高韧性提效降本 | [docs/crossex.md](crossex.md#crossex-adl-极速触发连续减仓与保护限价提效降本2026-12-23r3) |
| CrossEx KORU 分批开仓暂停与停止收尾的多币种保证金审计 | [docs/crossex.md](crossex.md#koru-分批开仓暂停与停止收尾的多币种保证金审计2026-12-23r3) |
| CrossEx 全部成交、近期成交和开仓成本中的对侧补齐 | [docs/crossex.md](crossex.md#koru-对侧补齐的历史配对2026-12-22r2) |
| CrossEx 单腿平衡未实现盈亏校准（MWA 成本漂移只读校准与 fail-closed 降级） | [docs/crossex.md](crossex.md#crossex-单腿平衡未实现盈亏校准2026-12-22r2) |
| CrossEx 分批开仓对冲前有界补读、零头等待、残腿立即补齐与退避 | [docs/crossex.md](crossex.md#分批开仓减少残腿与加快回补2026-12-22r3) |
| CrossEx 分批开平仓自动恢复、先补齐后减仓的单腿处理、自动续跑授权与重启续跑 | [docs/crossex.md](crossex.md#crossex-分批开平仓自动恢复自动处理单腿与重启续跑2026-12-22r3) |
| KORU 分批开仓重挂、批末及原号复查期间资产更新，核实配平后按原间隔续批 | [docs/crossex.md](crossex.md#koru-分批开仓核仓遇到资产更新2026-12-22r3) |
| CrossEx ADL 空闲授权跨重启复核、停机成交与停用 | [docs/crossex.md](crossex.md#adl-空闲授权重启复核2026-12-23r3) |
| CrossEx ADL 首次多笔合并、独立快查、只读推送与持仓监测 | [docs/crossex.md](crossex.md#adl-连续减仓与持仓监测2026-12-23r3) |
| CrossEx 暂停或停止开仓后手动开启 ADL 自动只减，保持原任务不续开 | [docs/crossex.md](crossex.md#暂停或停止开仓后手动开启-adl-自动只减2026-12-23r3) |
| CrossEx ADL 两层排名、成交核查、授权高韧性自适应拆批市价只减保护与超短自动恢复 | [docs/crossex.md](crossex.md#高韧性自适应拆批与超短自动恢复改造2026-12-23r3回滚-v03560) |
| KORU 普通 Maker 满成后逐笔与资金补读并发、按同组已对冲量核实净差 | [docs/crossex.md](crossex.md#koru-满成后逐笔与资金补读并发2026-12-22r3) |
| KORU 分批开仓部分成交后资金快照失效、旧委托推送、撤余后原号复查与差额对冲 | [docs/crossex.md](crossex.md#koru-分批开仓部分成交后复查对冲2026-12-22r3) |
| CrossEx 暂停后修改开平仓参数、KORU 普通 Maker 开平仓排位、Binance 原生一档保护撤单、开仓撤单期间的零成交旧活单复查、跟踪核仓时挂单列表提前返回撤单终态、分批开仓撤单查无与满成并发、KORU 分批开仓暂停条件、撤单期间原号暂时读不到、委托与私有推送自动复查记录、跨所多币种保证金、单一 USDT 快速额度、对冲前补读及自动续批、分批开仓滞后非终态回报兼容、批间无害推送回声与无敞口异常有界自动恢复 | [docs/crossex.md](crossex.md) |
| ASTER 配对整体下线（v0.244.0：划转、ADL、拆单、导入与配置兼容、回滚；原说明归档） | [docs/pair-removal.md](pair-removal.md)，归档 [docs/archive/aster-pairs.md](archive/aster-pairs.md)、[docs/archive/aster-unwind.md](archive/aster-unwind.md) |
| CrossEx 双腿对照与任务提示分级、盘口显示档位、合约价差入口、KORU/EWY 名义组合条件交易与修复、双腿盘口与委托页、跨所全仓通用双腿与 KORU 分时开平仓、九所行情（Deribit、Kraken 只读）、Aster USDT 及 Lighter USDC 永续 Maker 与 IOC 交易及七所执行深度换算、OKX X-Perps 与 Bybit USDC、Hyperliquid 存量合约识别与分市场核对、Gate 小数张与 Bybit 50 档增量盘口、按金额分批与总量/单批提示、开仓草稿与进度的每腿及合计保证金估算、双边可选 Maker 挂单腿与 RPI 智能默认、自动调仓、专用账户、同 UID 锁、双 FOK、普通 Maker 与 RPI 常驻 WS 挂撤及批内自动追价、Gate 多 KORU 对 Binance 等股空的普通 Maker 买一排位与开仓进度追价、Post-Only 拒单识别、连续触价有界重挂与普通 Maker 私有连接中断后的原号复核及重连、Gate 成交触发 Binance 市价对冲（含参考价回显兼容）、异步核仓、开仓同毫秒中间仓位与跨批迟到推送核验、已结清委托 `open_orders` 滞留识别与有界重试、已结清延迟推送与 WS 空载荷撤单回执兼容、OKX 限价 IOC、REST 核对、冲突委托人工结清与外部全平交接、补对冲、一键平衡与残腿交接 | [docs/crossex.md](crossex.md) |
| CEX 接针（已下线归档，旧配置与历史库静默兼容；原 `aster-wick` 一并归档） | 归档 [docs/archive/cex-wick.md](archive/cex-wick.md)、[docs/archive/cex-wick-recording.md](archive/cex-wick-recording.md)、[docs/archive/aster-wick.md](archive/aster-wick.md) |
| 除息套利（A/B/C 自动匹配 CrossEx 专户，TQQQ/SQQQ 同所与跨所净盈亏比、收盘净值配平和飞书提醒；及 Bitget 50× + 对手所 Binance/OKX 跨所 KORU 除息四腿 + 海力士保证金护盾、Binance 与 Bitget 可换挂单方开平、两组并行分批与动态偏离上限、同合约增量市价对冲、联合压力、三所事件与流水对账子引擎 `src/exdiv-arb/bitget-koru/*`、凭据池 `exdiv-bitget-koru-accounts.json` v1、独立库 `exdiv-bitget-koru.sqlite` v1、L205 单组配额预留与续期、旧 OKX 账本隔离及 `#/exdiv-arb/bitget-koru` 页签） | [docs/exdiv-arb.md](exdiv-arb.md)、[docs/frontend.md](frontend.md) |
| 原油双腿 | [docs/oil.md](oil.md) |
| 海力士双腿交易 | [docs/hynix.md](hynix.md) |
| 金油双腿交易（XAU 对 CL / BZ） | [docs/goldoil.md](goldoil.md) |
| 原生跨所交易工作台、持仓与规则速查、手机行情与委托导航 | [工作台](native-spread.md#原生跨所交易工作台2026-12-31r2) · [审查与验收](reviews/2026-12-31-native-workbench.md) |
| 合约价差原生跨所套利（交易账户 Bitget 经典与统一账户 UTA、双腿工作区、站内标签切换保留委托草稿、动态限价、深度与步长保护、快速推进、手动、自动规则与持仓归属、Binance 开仓持仓限额与 -2027 自动降杠杆） | [docs/native-spread.md](native-spread.md) |
| 原生跨所配对加仓与默认双向 ADL 自动平衡（R3） | [docs/native-spread.md](native-spread.md#配对加仓与默认双向-adl-自动平衡2026-12-29r3) |
| 原生跨所配对分时加仓、挂单首腿与已实现资金费率（R3） | [docs/native-spread.md](native-spread.md#配对分时加仓挂单首腿与已结算费率2026-12-29r3) |
| 原生跨所 ADL 只减仓的原单核对、未决推进与旧库补核 | [docs/native-spread.md](native-spread.md#adl-只减仓的原单核对与未决推进2026-12-27r3回滚版本-v03910) |
| 期权 Greeks | [docs/options.md](options.md) |
| Var / Lighter 价差回归（Lighter RH 与主网，采集、基线、回测、模拟盘、实盘准备） | [docs/varlighter.md](varlighter.md) |
| 通用 DEX 价差（Var/Lighter 推广为任意两腿、Entropy 等新场所、自定义配对与乘数） | [docs/dexspread.md](dexspread.md)、[docs/varlighter.md](varlighter.md) |
| MEV 套利（Base 同链 DEX 原子套利：执行合约、热钱包、发送与结清、页面启用与 `--set-mev`） | [docs/mev.md](mev.md) |
| 资金费组合（多所多账户资金费套利：采集、求解、路径规划、模拟盘） | [docs/fundingbook.md](fundingbook.md) |
| 跨所资金费套利监控（全市场 12 所任意两腿稳定度、回本天数、开平仓基差、4/6/8 腿单所保证金对冲求解器、自选跟踪与飞书告警） | [docs/funding-arb.md](funding-arb.md) |
| 行情监控（含合约价差双腿视图与优先核对、海力士溢价监控与告警） | [docs/monitor.md](monitor.md) |
| Apyx 监控与 CoW Swap 实盘执行（`apxUSD`/`apyUSD` 监控、24/7 理论 CR、以太坊主网 CoW 限价单与 Binance `STRCUSDT` 对冲） | [docs/apyx.md](apyx.md) |
| Cap Pendle `YT-stcUSD` 监控（复用资产 EVM 地址、官方累计 `$CAP`、Pendle 钱包历史、底息回执核验与持久进度、仅 Binance USDⓈ-M 自动空单与手动登记、Binance 空单净收支缓存与增量核对、Total TVL 达标扩容与分段释放、现在卖出锁定利润与持有到期预计奖励、盈亏和成本、持有到期的 CAP 持平价与全网 YT 临界规模、逐日卖出净收益与最高点、24 小时套保覆盖率、到期稀释测算、资金费率与 `#/cap-yt/dump` 主力充币 Upbit 进度/盘面监控） | [docs/cap-yt.md](cap-yt.md) |
| 链上折价套利（链上买入对 Gate 现货或永续） | [docs/chain-arb.md](chain-arb.md) |
| EQN 快讯、行情监控「异动行情」页签 | [docs/news.md](news.md) |
| Var 标的筛选（OI 与点差双低扫描、WS 实时状态与标记价） | [docs/var-screener.md](var-screener.md) |
| 币种阶段与见顶见底研判（初筛雷达、Alpha 45–90 天高控盘追踪、四维持续追踪、6 阶段可解释状态机、三联同步叠图与飞书异动告警） | [docs/token-regime.md](token-regime.md) |
| 资产账本 | [docs/asset.md](asset.md) |
| 共享账户与双腿在途开仓额度 | [docs/l205-arbiter.md](l205-arbiter.md)、[docs/executor.md](executor.md) |
| 离线录制、回放、延迟撮合与残仓估值 | [docs/replay-sim.md](replay-sim.md) |
| 灾备备份、快照发布和恢复演练 | [docs/backup.md](backup.md) |
| SQLite 离线瘦身、解包与退役接针录制清理 | [docs/funding-arb.md](funding-arb.md#操作与回退)、[docs/monitor.md](monitor.md#结算归档无损压缩r32026-12-24) |
| 策略级绩效归因、已平本金效率、逐腿成交与原油共仓核对、外部与链上套利自动同步（ANT 跨场所 / Apyx 链上+STRC 对冲、钱包首笔回补、Ethereum 与 BSC 跨链成本、LP 及 Morpho 借还核对）及执行质量（`#/analytics`） | [docs/analytics.md](analytics.md) |
| 平台级当日亏损熔断（`#/overview`，开仓闸门、当日已实现净额）与 L205 额度表单 | [docs/loss-breaker.md](loss-breaker.md)、[docs/l205-arbiter.md](l205-arbiter.md) |
| 全平台总览驾驶舱、Gate 双池保证金（统一/经典 + CrossEx）与跨模块兼容 API 互通复用（`credential-reuse.json`、`#/settings`） | [docs/global-risk.md](global-risk.md) |
| 系统更新、确认前的服务与策略影响预览、`trading-platform-update.*` 单元、`update-helper.ts` | [docs/update.md](update.md)、[策略健康度口径](global-risk.md#41-不计入的模拟模块与手动仓位) |
| 只读 MCP 接入、执行器分钟采样 `runtime_metrics`、只读接口令牌、增量历史与持仓风险、资金费机会、执行质量和策略诊断 | [docs/mcp.md](mcp.md) |
| AI 每日汇报（复用无头 `agy`、独立飞书日报机器人、资产净值日变动与飞书卡片） | [docs/daily-report.md](daily-report.md) |
| 副服务器巡检（main-watch）、心跳推送、`install-watch.sh` | [docs/watch.md](watch.md) |
| 崩溃兜底、依赖巡检与运维告警、服务器状态 `/api/host`、四进程 CPU 与 GC 历史、后台巡检与在途任务数、读索引 | [docs/observability.md](observability.md) |
| CrowdSec 拦截统计、只读采集单元与 `GET /api/crowdsec` | [docs/crowdsec.md](crowdsec.md) |
| 真实账户上已核实与待实测的事项 | [docs/live-results.md](live-results.md)、[docs/plan.md](plan.md) 第 6 节 |
| 新模块的启用与数据迁移（一律做进设置页「从工作台导入」面板及其命令行，不要求用户手改 `config.json`） | [docs/module-import.md](module-import.md) |
| 设置页「模块开关」（开启、关闭已配置的模块，`disabledModules`，正忙时拒绝关闭） | [docs/module-switch.md](module-switch.md) |

## 按改动取用经验

涉及同账户持仓、CrossEx 增量对冲或 Apyx 共用账户时，先查 [账户归属与未决恢复](../AGENTS.md#账户归属与未决恢复)，再查下表的通用操作。表内编号对应 [经验索引](../LESSONS.md#索引)。根据具体场景定位条目并核对现行实现。更新条目时按 [记录规则](../LESSONS.md#记录规则) 同步维护映射。

| 改动涉及 | 条目 |
| --- | --- |
| 下单、平仓、对冲、执行状态机 | L039 L054 L084 L091 L092 L093 L095 L100 L110 L212 |
| CrossEx 多组合调杠杆、共享保证金、未决原号保留、只减步长、分段均价与新批补差冷却 | L039 L084 L205 L212 |
| 原生跨所配对加仓、ADL 双向只减、核单与快照交错 | L039 L054 L084 L205 L212 L238 |
| Bitget 四腿分批、外仓识别、急停查撤与旧 OKX 账本隔离 | L039 L054 L084 L089 L093 L205 L207 L212 L233 L234 |
| 调度、轮询、恢复、页面读写竞争与空闲 WAL 检查点 | L049 L089 L091 L202 |
| 资产与 Cap YT 共用持仓快照、平仓重开后的本轮成交统计 | L049 L091 |
| 撤单、改挂和订单链路延时统计 | L203 |
| 行情、盘口新鲜度与慢请求校时、价差保护、链上与交易所数量步长、同所 REST 与 WS 数量换算 | L100 L208 |
| 按金额或数量阈值分档取价（报价档、深度档） | L210 |
| 外部接口的历史读取与分页、“查无”判定、[Bitget UTA 当前策略单与普通挂单](native-spread.md#bitget-统一账户当前策略单2026-12-31r3) | L039 L093 L212 |
| [原生跨所自选挂单方、Bitget 逐笔核单、执行速度和手动调平](native-spread.md#选择挂单方bitget-成交明细与手动调平2026-12-31r3)、[执行器](executor.md) | L039 L054 L084 L091 L092 L093 L095 L205 L207 L212 |
| [Bitget UTA 交易核仓](native-spread.md#bitget-统一账户交易核仓2026-12-31r3)、全账户与指定合约读取、[四腿空仓复核](exdiv-arb.md#bitget-统一账户r3回滚-v03760) | L039 L054 L093 L205 L207 L212 L233 |
| CrossEx 补齐后的历史配对、同腿回退与跨合约同号成交 | L212 |
| 行情录制重启续写、历史分批恢复与首采、来源时间与增量读取游标 | L214 |
| 从工作台导入、读别的进程的 SQLite、备份 | L063 |
| root 运行的安装脚本与助手、服务可写的交接目录 | L201 |
| 跨进程转发交易写入、更新后核对在途请求 | L204 |
| 中止信号组合、长驻进程的请求超时、Worker 退出与心跳等待 | L206 |
| 交易所只读凭据、权限撤销后的缓存与恢复 | L209 |
| 只读令牌等靠删除文件吊销的凭据、root 脚本删除服务在写的文件 | L201 L207 |
| 只读令牌导出交易所订单、成交和流水中的私有引用 | L215 |
| 经环境变量、命令行或文件把凭据交给服务，同账户子进程的隔离 | L207 L211 |
| MEV 回执、重组、连续回滚和跨日结算 | L213 |
| Apyx 金库部署、EOA 授权与 Operator 跨操作共用 nonce | L207 L213 |
| Apyx 通用金库代码哈希核验、冷钱包与 Safe 签名、订单授权与迁移 | L216 |
| 用现价对参考价的涨跌外推更新较慢的值（Apyx 实时理论 CR、定价锚） | L217 |
| 浏览器直连外部只读源、纯 Safe 只读 RPC 与生产 CSP | L218 |
| 抵押借贷休市/预警降杠杆 LTV 求解与行情断源区分 | L219 |
| 多 RPC / 多节点故障转移广播的结果聚合与在途收敛 | L213 L220 |
| Morpho 原子循环贷单例余额、折价判档、计息后合仓额度与减仓路由精确输入 | L221 |
| 链上双轨 RBF 按 (operator, nonce) 分组、死 nonce 阻断与良性重组收敛 | L213 L222 |
| 多 RPC/WS 高水位防毒化三层同步自愈与无时间戳锚点保护 | L208 L213 L223 |
| Kyber 碎单合仓、双资产账本、整仓对冲与重组回滚 | L093 L213 L224 |
| CoW 终局盈余、Morpho 本金及撤押净售出、直接还款与链重组核账 | L213 L225 |
| 多所并行接针（已下线归档；复用平台账户与不可原地改单历史经验） | L205 L207 L226 |
| 双腿分档开平仓、最小量拆分、按委托数量询价 | L100 L227 |
| 保证金守卫迟滞、远端心跳与快照时效、滚动告警缺口 | L228 |
| 人工强平、急停与撤单并发，未受理请求的状态与原号重试 | L229 |
| 跨所资金费已结算历史、换腿比较与告警恢复 | L228 L230 |
| 资金费规则的费率连接、结算切换与原请求重试，Lighter 公共行情握手与订阅首包、资金费矩阵失效行 | L231 |
| 全市场历史资金费归档、空窗复查、旧档与近期缺口并存 | L232 |
| 市价单参考价回显校验、委托冲突人工双读结清与外部全平交接、前端 409 拒绝提示 | L233 |
| 跟踪核仓时尚未结清的撤单、已结清委托 `open_orders` 索引滞留识别、有界重试与独立重试预算、专户缺失和并发反证、多行资产和全币种推送、跨所全户保证金与折算风险、分批核仓遇资产更新与持仓滞后 | L234 |
| 批量行情请求、正文大小、单项失败隔离和跨批告警 | L235 |
| 执行器停下后自动核清续跑、自动补齐或减仓、授权撤销与降级再升级 | L236 |
| 合约价差带入 CrossEx、原生与在售目录差异、计价币与结算币、原生币名、行情目录换约、主盘规则冲突、Aster 首次缓存与在途撤查 | L237 |
