# 合约价差原生跨所套利

## 配对分时加仓、挂单首腿与已结算费率（2026-12-29，R3）

- **操作与数量**　从配对表带入加仓，默认单次，可改为分时。多空方向与原账户保持锁定。每腿计划总量、每批上限、额度及成交进度只计新增量。预览、确认与规则进度分开标明底仓、增量、首批和加完后的目标。单次及分时加仓均可选择支持只挂单的多腿或空腿作首腿。另一腿只对冲已确认的净成交。
- **费率口径**　配对表与加仓区共用一份当前费差及合约价差已结算历史。默认近 24 小时，可选 7 天或 30 天。按单腿等名义、共同截止时间取空腿减多腿的已结算净累计，按 365 天简单年化。当前费差年化按各腿自身结算周期折算后相减。缺失、断档、过期或不支持时显示原因。这里只比较合约费率，不推算账户实收，也不作为发单条件。
- **范围**　修改 `src/native-contracts.ts`、`src/native-spread/{executor-runtime,execution-module,rules,records,timed,adl-guard,execution-price,funding,details}.ts`、`src/legs/{executor,pair-policy}.ts`、`src/live/hyperliquid-market.ts`、`web/src/native-spread/` 及定向测试。复用原生规则账本、双腿执行器、合约价差汇总读取及现有表格和表单。加仓挂单按实际被动报价复核签名期间的价格变动，Binance 与 Bybit 组合有执行深度时核对整批对冲深度，其他组合沿用对应的一档或询价保护。历史查询按合约键排序共享，显示仍按持仓方向，Hyperliquid 和 XYZ 的整点失效以源快照为准。页面只在有可查配对时订阅，手机共用纵向布局。无新路由、凭据、数据库迁移或独立下单路径。
- **失败与回滚**　启动时再次校验手动配对基线。规则接管后逐批核对同账户、方向、底仓加已配平量、唯一归属、限额、最小量及价差。临发时按初始数量与本批已核实成交核对两腿。分时计划遇未完成持仓刷新且确认未发送时等待。外部改仓或规则证据异常时暂停，已确认仓量冲突会停止追挂，保留原单核对及对冲收尾。追挂因持仓冲突停止后，如有达到最小下单额的对冲余量，须重读两腿实仓并核清成交差额，再决定能否补单。退回 `v0.403.1` 前停止相关计划，核清在途原单、对冲与实仓并保留账本。普通分时、梯度、整轮自动规则、ADL 减仓逻辑和各所挂单能力不变。

## 配对加仓与默认双向 ADL 自动平衡（2026-12-29，R3）

本节记录 v0.402.0 的配对与 ADL 行为。后续加仓可选分时和挂单交易所，详见上节及[本次审查](reviews/2026-12-29-native-increase.md)。

- **用户操作**　配对持仓表可带入加仓，锁定原合约、账户和多空方向。只填本次每腿新增量，预览核对原仓、增量和预计总量，再确认一次手动双腿委托。规则管理、持仓过期、共腿归属不清、双腿不等量或有在途任务时不能由该行加仓。原手动开平、分时和梯度规则沿用各自流程。
- **默认保护**　符合条件的自然配对与有明确归属的规则配对均自动双向巡检。盈利多腿发生单边外部减仓时买回多出的空仓，盈利空腿发生单边外部减仓时卖掉多出的多仓。沿用盈利与持仓变化推断或 ADL 标记、双所重读、规则暂停和三档保护限价，始终只减。盈利时在交易所手动单边减仓也可能触发。页面随现有持仓刷新展示各组实际监控状态和事件方向，缺失和陈旧数据不显示为正常保护。
- **影响范围**　修改 `src/native-contracts.ts`、`src/native-spread/{executor-runtime,adl-guard}.ts`、`src/dual-leg/native-portfolio.ts`、`src/native-spread/execution-module.ts`、`src/legs/{executor,native-adl-claims}.ts`、`src/service/{executor-capabilities,l205-wiring,local-l205}.ts`、`web/src/native-spread/` 的表单、委托校验和配对表、对应测试与模块索引。沿用表格和已有轮询，不增加行情订阅、图表或浏览器持久存储。替身验收 1280 和 390 两档。
- **交易检查**　加仓在双向持仓模式下也排除反向仓与同标的共腿。分时规则带入的底仓按活动规则归属监控。Gate 核对持仓乘数与下单步长，Variational 持久化原号类型。待核订单保留已观察成交下限，未决 ADL 的两腿同时纳入本地与跨模块账户互斥，交人工后须先确认才能解除。
- **原单核实前后**　首次巡检前也锁定旧库中误记完成但仍有待核原单的账户。核清只减成交后，只有双腿快照都晚于确认且对侧持仓已反映这笔减仓，才用新读数继续判断，避免缓存快照吞掉后续减仓。
- **失败与回退**　账户换绑、持仓变化、模式或合约不符、重合锁及归属不明阻止新增风险。双向只减均在发送前一并保存方向、原号和进度，按确认成交只补差额。查无和超时保留待核，有界核对后交人工。旧事件缺方向时沿用空腿减仓后卖多。回退 `v0.401.1` 前停止新增任务和巡检，按原号核清全部未决委托、敞口与规则并备份执行库。旧程序只认识卖多，严禁让它接管未决买空事件。
- **巡检与显示**　沿用 15 秒持仓刷新和手动刷新，基线有效期为两个刷新间隔加连接器调用超时。首次启动、断档或换绑后要先建立基线。表中显示「ADL 双向监控中」「ADL 待核仓」「ADL 处理中」或「ADL 不可用」。加仓入口仅开放给已核实、可手动操作的等量配对。双腿均按标的数量计算。加仓成交后等新持仓再操作。
- **验证记录**　见[配对加仓与双向只减审查记录](reviews/2026-12-29-native-pair-adl.md)。
- **范围外**　不新增实盘开关、自动补开仓或跨账户调仓，不更改其他套利模块、杠杆策略和交易所凭据。不新增交易所成交流或承诺 ADL 原因可由持仓快照唯一证明。仅用隔离替身，不运行实盘或部署服务器。

## 站内标签切换保留委托草稿（2026-12-28，R2，回滚 v0.398.1）

切去其他模块后点回「原生跨所套利」，或从普通入口 `#/native-spread` 返回，继续填写原来的合约、多空方向、数量和价格保护。分时、自动规则、资金费条件和金额梯度也保留，包括尚未填完的数字。直接带入配对或新资金费草稿时采用新输入，即使链接和上一次相同。关闭原生标签或刷新网页会清空草稿。

`App` 为当前网页保留一份 `NativeForm`。站内切页仍卸载交易页、释放订阅，返回时先读执行账户，再恢复表单或选用默认场所。草稿不进地址、浏览器存储或服务端。登录失效、模块不可用、执行服务代次或环境变化以及账户列表显示的标识或模式变化时丢弃旧草稿。原生交易页、交易账户页和资金费「持仓与分配」页中任一处读取原生账户状态被拒绝，也会丢弃草稿。

仅查看交易账户可以保留草稿。发起账户或共享 Variational 会话的保存、移除操作时就清空，即使写入回执丢失或后续验证取消也不恢复。脱敏标识只用于检测可见变化，无法独立证明账户相同。

切回不会恢复预览、确认框或自动提交。须重新预览并确认，流程仍会核对实际账户。待核请求继续按[原编号](#交易请求原号核对)处理。未改执行器、交易接口或持久化格式，可回退到 v0.398.1，无需迁移数据。

## Binance 开仓按持仓限额自动降杠杆（2026-12-28，R3）

**行为。** 手动、自动规则及分时计划每笔确认后的原生开仓，首腿发送前检查 Binance 账户该合约的杠杆和最大名义额。按双向持仓合计与本笔未成交量计算，取标记价、卖一及计划价格界限的较高值估算，调档前另核对新增保证金与双腿实际仓位，额度够用就保留原倍数，不足时在账户档位中选择能容纳开仓的最高倍数，只降不升。降杠杆可能增加保证金占用，任务结束后保留调整结果。预览与确认提示该行为，预览不写交易所。首腿或对冲腿明确收到 -2027 时自动重新核算并降档，核实后才换新委托号继续，已成交部分仅补净缺口。可恢复的拒单无需人工介入。

**涉及范围。** 修改 `src/connector.ts`、`src/live/binance.ts`、`src/legs/` 双腿执行与容量计算、`src/native-spread/` 规则和执行接线、`web/src/native-spread/NativeSpreadPage.tsx` 现有确认提示、相关替身测试和执行器文档。普通与统一账户使用相应的 U 本位接口。任务和事件沿用现有 SQLite JSON，持锁落盘调档目标和原单依据后才发送，回读确认，重新校验原有委托保护和两边账户。新确认的规则保存调档授权，旧规则后续开仓仍预检额度，额度不足时不发首腿，也不代改杠杆。调档请求如遇时间戳拒绝，校时后再次核实倍数、模式和额度。对冲拒绝后重新读取 Binance 卖一。

**重试保护。** 规则每次开仓都比对首次确认的反向持仓和持仓模式。首腿签名期间盘口更新时再次核算额度和调档后所需保证金。首腿仅有明确零成交的 -2027 且调档已核实，重新检查遇到报价失效、价格或预算越界时按空批处理，自动规则继续等候。若对冲拒单时首腿还在挂单，先撤余单并按原号核清撤单期间新增的成交，再按净缺口调档补单。

**故障及回滚。** 首腿前无可用档位、保证金不足或账户无法核实，拦截开仓。调档结果不明只回读，不盲写。订单结果不明继续核对原号。停止、失租和接管限制照旧。每个任务最多调档三次，原有对冲次数上限继续生效，无法安全补齐时保留真实敞口和合约锁。退回已发布的 `v0.398.2` 前停止新开仓，核清在途调档和原委托，保留原库。旧版不会自动恢复该拒单，软件回滚不改变交易所已生效的倍数。

**范围外。** 不重放已经终结的旧任务，不自动升杠杆、不切换保证金模式、不转账、不扩大开仓计划、不擅自反向交易。平仓、ADL、其他交易所及非原生模块维持原行为。不开通独立的调杠杆接口。

## ADL 只减仓的原单核对与未决推进（2026-12-27，R3，回滚版本 v0.391.0）

修复 [#292](https://github.com/hxx344/trading-platform/issues/292) 与 [#293](https://github.com/hxx344/trading-platform/issues/293)。

- **用户可见行为**：
  - 每笔只减仓单在发送前就以 `sending` 尝试加 `awaiting_reconcile` 状态一起落盘。进程在受理后、写回前中断，重启后先按原号查单，核清成交后只补差额。查无达到上限仍转人工，不重发。
  - 事件里只要还有 `sending` 或 `unknown` 原单，就不会续发，也不会记为完成。核清后累计减仓超过目标的转人工。
  - 周期巡检按未决状态取事件，每轮最多 20 条并轮转，单条失败不影响其他事件。页面的待处理数覆盖全部未决事件，未决事件排在前面（最多展示 100 条），再列最近事件。
  - 每次启动后补查一次旧库：带未决原单却已完成的事件，以及带 `sending` 且未人工确认的转人工事件，改为只核对。核清后仍有剩余的转人工，不自动续发。已人工确认的转人工事件不再处理。
  - 重读现场后可减数量小于剩余目标时，目标同步收紧并落盘，后续只减不增，持仓快照滞后也不会按旧目标多减。
  - 同一事件有多笔未决原单时逐笔核对。一笔查到上限后继续核其余原单，仍有核不清的才转人工，并列出单号。
  - 事件立案超过 60 秒后续发，会重读空腿持仓，取立案值与现场值中较大者计算可减数量。空腿账户读不到时不发单，达到上限转人工。
- **影响面**：`src/native-spread/adl-guard.ts` 与 `test/native-adl-recovery.test.ts`。表结构不变，事件 JSON 只新增可选字段 `reconcileOnly`。
- **失败路径与回滚**：查单失败或查无按原有次数上限转人工；执行账户变更时转人工并保留原单。回滚到 v0.391.0 前先确认没有 `awaiting_reconcile` 事件，旧版本不认识 `reconcileOnly`，核清后可能对历史事件续发。
- **需要人工留意**：旧库补核的事件会重新锁住同标的、同交易所的交易与自动减仓，核清或人工确认后解除。停机期间空腿再次下降的部分不会自动补减，重启后请核对双腿持仓。未决事件记录若损坏，相关交易保持禁止。
- **范围外**：不改 ADL 识别条件、三档限价和重试次数。未接真实账户验证。

## DEX 自动资金费规则、整点防踩踏、首腿 Alo/Post-Only+IOC 与 ADL 极速只减（2026-12-25，R3，回滚版本 v0.385.0）

针对原生跨所套利此前「`automation.funding` 仅限 6 家 USDT CEX」、「整点结算后主动市价平仓易遇抢跑踩踏滑点」、「纯双 Taker 摩擦偏高缺少首腿被动挂单 + IOC 对冲」以及「单边逼空触发交易所 ADL 被动减仓时缺少对侧极速同步只减」四项能力缺口，实际落地做法与边界如下：

- **用户可见行为与实际落地做法**：
  1. **策略 2B — 放开六大 DEX `automation.funding`、进场基差–费率回本期门禁、`:00..:04` 平仓防踩踏与多期负费率退出**：
     - 放开 `hyperliquid`、`hl-xyz`、`lighter`、`rh-lighter`、`variational`、`aster` 六大 DEX 场所绑定 `automation.funding` 自动资金费规则（保留跨结算币种 `USDC`/`USDG`/`USDT` 核验与已核对 1:1 加密/股票/ETF 支持）。
     - `src/native-spread/funding-guard.ts` 落地 `evaluateFundingPayback`（`maxPaybackHours` 回本期门禁，正基差与正净费率共振直接放行）、`evaluateSettlementCloseFreeze`（整点结算后 `[00m00s..04m00s] UTC` 主动市价/Taker 平仓防踩踏冻结，**按 L084 对人工急停 `stop`、强平减险、ADL 紧急 `reduceOnly` 与被动挂单 100% 豁免**）、`advanceNegativeFundingStreak`（`2..6` 期连续负净费率确认防单期毛刺）与 `detectFundingLegSwitch` 换腿信号。
  2. **策略 2B — 首腿 `Alo / Post-Only`（`firstLegMaker`）+ 对冲腿 `IOC` 执行模式**：
     - `src/live/hyperliquid.ts`（复用 `hyperliquid-signing.ts` 既有 `'Alo'` 与 `cancelByCloidAction`）、`src/live/aster.ts`（`GTX Post-Only`）、`src/legs/executor.ts` 与 `src/native-spread/{order-policy,execution,execution-price,rules}.ts` 支持 `firstLegMaker`；当做多腿不支持只挂单（如 Lighter / Variational）而做空腿支持时，`nativeMakerLeadIsShort` 自动路由空腿为被动首腿、多腿为 `0bp`/RFQ IOC 对冲腿。
  3. **策略 5B — 双腿监控 ADL 被动减仓识别与对侧极速 `reduceOnly` IOC 同步只减**：
     - 新增 `src/native-spread/adl-guard.ts`（`NATIVE_ADL_TIERS` `20/35/65 bp` 三档保护限价、`classifyExternalAdlEvent`、`planNativeAdlReduction`、`createNativeAdlGuard`）并接入 `executor-runtime.ts` 周期持仓巡检与鉴权路由 `POST /api/native-spread/adl/acknowledge`（独立表 `native_adl_incidents`，不改 `MIGRATIONS`）：按 `jobs` 表 `$.legs[0/1]` 精确核查本机在途任务（L205）、加单飞互斥锁防双倍减仓、剥离 `native_manual_positions` 人工独立多头底仓并兼容 `one-way`/`hedge`（`positionSide: 'LONG'`）持仓模式，重读两所实时持仓核实盈利空头腿被动减仓（L054）后，暂停同配对规则（含 `working` 规则阻断与 `startNative` 门禁）并立即向对侧多头派发三档 `reduceOnly: true` IOC。
  4. **前端与降级兼容**：`web/src/native-spread/{NativeSpreadPage.tsx,native-spread-form.ts,native-spread-requests.ts,native-spread.css}` 同步落地表单、校验与状态展示；`records.ts` 降级信封剥离新增顶层键并将旧版读取置为 `review` fail-closed。
- **影响面与实际改动文件**：
  - 后端：`src/native-contracts.ts`、`src/legs/executor.ts`、`src/live/{hyperliquid,aster}.ts`、`src/native-spread/{adl-guard,funding-guard,rules,records,execution,execution-price,executor-runtime,order-policy,module-http}.ts`。
  - 前端：`web/src/native-spread/{NativeSpreadPage.tsx,native-spread-form.ts,native-spread-requests.ts,native-spread.css}`。
  - 测试与登记：`test/native-spread-dex-funding-alo.test.ts`、`test/live-{hyperliquid,aster}.test.ts`、`scripts/test.ts`。
- **失败路径与有界恢复（L039/L054/L084/L091/L092/L095/L205/L207/L212/L228/L231）及回滚版本**：
  - **账户隔离、凭据核验与费率期次守卫（L205/L207/L231）**：严格保持执行器唯一写者、同 UID 锁、L205 在途开仓额度与规则仓位归属核对（核实无本机在途减仓任务后才判定外部 ADL）；Variational 会话与各所动态凭据在每次发单前重读核验吊销状态（L207）；资金费触发强制校验在线费率源时效与当前结算期（L231）。
  - **先落盘后发单、原号有界核查与防重复对冲（L039/L054/L091/L092/L095/L212）**：首腿 `Alo`/`Post-Only` 与对冲腿发送前在同一同步事务内落盘意图、`clientOrderId`/`cloid` 及已对冲进度（L095、L212）；明确的 Post-Only 触盘拒单按零成交安全恢复等待，但超时、查无、撤单回执或持仓变化绝不能单独证明未成交——撤单后必须按原号有界复查并在最后一次异步查询后重读账户现场（L039、L054、L091、L092），仅对已证实的新增净成交差额补发对冲腿 IOC；未核清严格转入待核/人工（`review`/`attention`）并保留合约锁，严禁盲目重发。
  - **紧急减险独立预算与有界停机（L084/L228）**：人工急停、强平减险与 ADL 对侧三档保护限价 `reduceOnly` IOC 具备独立有界重试上限，不受开仓额度、开仓价差或 `:00..:04` 整点冻结约束（L084）；重试耗尽仍未完全平齐的残余敞口停在待人工确认状态，绝不反向新开仓；风险告警与恢复依赖最新有效账户快照（L228）。
  - **回滚版本**：**`v0.385.0`**（`19a45cbc`）。回退前先停止所有启用 DEX 资金费条件、`firstLegMaker` 及 ADL 自动只减的规则，在任务进度与各交易所核实结清在途 Post-Only 挂单、原单与双腿仓位，备份执行账本与配置后切回 `v0.385.0`（旧版遇到新规则扩展字段按暂停核对 fail-closed 处理，不会误发单）。
- **范围外事项**：
  - 不接触真实账户私钥与未经授权的实盘入口（全部通过离线替身验收）；
  - 不修改 `src/crossex/**`、`src/varlighter/**` 或 `src/live/hyperliquid-signing.ts`；
  - 跨所保证金失衡仅提示告警，不自动执行跨链桥提币或链外资金划转；
  - 服务器生产部署由用户自行更新。

## 原生跨所双腿工作区（2026-12-21，R2）

`#/native-spread` 及带入组合的入口沿用 CrossEx 双腿对照。顶栏可定位行情、委托、持仓、资产、规则和任务。窄屏在委托及行情标题间互跳，定位只移动焦点和滚动位置，保留原委托草稿和确认记录。交易账户配置仍在独立页面。

双边详情并列显示开仓、平仓毛价差与净资金费差。两腿分列展示原币买一、卖一、合约规格、持仓、费率、来源和北京时间。切换合约等待输入稳定时撤下原合约报价。旧报价及跨币结算直接提示，未配平、待核对与异常处理入口保留。订单簿仍按 5 / 10 档查看，缺档显示「—」，Variational 保留询价档、认证状态和数量限制。

离线、暂停、恢复读取中或刷新失败时，详情保留上次数据及其时间，标明更新状态并淡化价差摘要。详情重新读到有效数据后恢复常规显示，任一腿的旧报价标识仍然生效。

仅修改展示及页内定位。请求、预览与确认、持仓归属、下单和恢复逻辑不变。回滚至已发布的 v0.347.0，无配置或数据迁移。

## 原生跨所执行提速与步长保护（R3，回退基线 v0.336.1）

**行为。** 对 Binance 与 Bybit 的原生配对，用新鲜的同窗双边深度检查整批可成交数量和价格。Binance、Bybit、OKX、Gate、Aster 和 Bitget 之间的自动规则按本轮实际毛价差阈值反算首腿限价，受触发价、预览价的滑点上限、价格步长和额度共同约束。Binance 或 Bybit 的首腿按单步敞口、对冲步长、最小数量和开仓最小名义额判断能否配平。有风险时要求 FOK（整笔立即成交或取消）。已确认的 FOK 规则不会降为 IOC，数量步长变化后需人工复核。受理、首腿回报、规则结清后及时推进。普通 Binance / Bybit 规则在双侧深度新鲜时按推送唤醒，间隔至少 100 毫秒，单规则高频唤醒的重新预览间隔至少 1 秒。分时计划仍按单调时钟计间隔，持续 30 秒策略沿用原连续性检查。任务卡直接显示委托方式、价格和已核实的零成交结果，区分等待下一次机会和需要人工核对。新原生任务将本次委托的 prepared 记录及 sending 标记放入同一 FULL 同步事务，提交成功后才允许连接器发送。事务失败整笔回滚，提交后崩溃仍按 sending 未知走原号核查。

**范围与文件。** 涉及 src/native-spread/ 的规则、执行政策、盘口与调度，src/legs/ 受理、委托和执行器，src/contracts.ts、src/connector.ts、src/live/ 的两所连接器、模拟场所、执行入口、服务接线及通知，web/src/dual-leg/ 和原生页面的现有任务表及确认文案、对应测试。沿用现有响应与窄屏表格，不增加页面轮询、URL 参数或浏览器持久状态。

**失败与回退。** 行情断流或乱序撤销缓存，保留原序号和撤盘时间，恢复时要求更新的独立快照。账户返回后重新选同连接最新完整盘口，单侧增量不刷新另一侧。最多同时维护 32 条深度连接和 256 个标的来源，达到连接上限使用 REST，达到跟踪上限暂停新标的，闲置 45 秒后回收。深度、价差、时效不足不发首腿。保留双腿账户和身份核验、唯一写者、同 UID 锁、先落盘后发送、原号查撤、已成交按净缺口对冲和异常人工交接。不能确认的委托不重发。无表迁移；旧在途任务沿用原请求。回退前停止规则，核实所有委托与持仓，尤其须先结清 FOK 委托（旧版无法验证 FOK 回报），备份原库与配置再切回 v0.336.1。

**范围外。** 不接管或自动清理存量残腿，不改实盘账户、杠杆、费率、非原生模块的下单策略或服务器。速度按同一替身输入衡量，实际成交受盘口变化和交易所影响。毛价差不计手续费和资金费，市价对冲无法锁定最终成交价。详见[审查、故障回放与离线延迟测量](reviews/2026-12-20-native-execution.md)。

## Var 首腿报价过期时期限内重新取价（R3，回退基线 v0.318.0）

**行为。** 含 Variational 腿的原生跨所任务，首腿发送前检查遇到盘口过期（`quote_stale`）时不再立即结束批次，而是保留任务并记下原因，下一轮重新询价、重新核对账户与保护价，报价恢复即照常发送。到任务期限仍未满足时按"超过最长执行时间，未发送"结束，分时与自动规则照零成交空批次重排。Var 询价时间戳在安静的 RWA 股票盘口会滞后，旧行为让分时平仓频繁出现失败批次和告警（如 AAPLUSDT 任务 `10630b51`，Var 盘口 11681 毫秒）。

**影响面与文件。** 只改 `src/legs/executor.ts` 首腿发送前的重试判断（限原生跨所 `market === 'native'` 且含 Variational 腿，两腿任一盘口过期均适用），补 `test/native-spread.test.ts` 用例。过期盘口仍不发送；纯 CEX 任务与原油四腿（含 Var 同所腿）保持过期即结束。Var 连接器把超过 30 秒的询价判为读取失败，原本就会重试；本次补上 10–30 秒这段。不改报价有效期（10 秒）、同窗时长、对冲腿和调平路径。

**失败与回退。** 重试只发生在首腿零委托离开本进程之前，每轮重新取价并经过全部发送守卫，不延长报价有效期。回退到 v0.318.0 无库与配置迁移，回退后恢复过期即失败。审查记录见 [2026-12-18-var-quote-stale-retry](reviews/2026-12-18-var-quote-stale-retry.md)。

**范围外。** 不放宽 Var 报价时间戳的判定口径，不改分时计划的批间间隔与重排逻辑。

## 去除开平仓路径非安全阻塞门槛（R3，回退基线 v0.316.0）

**行为。** 清理原生跨所手动、自动、金额梯度与分时开平仓路径上不影响资金与合约安全的脆性拦截，减少任务空转与误转「需人工核对」：
- **目录动态限额兼容**：首腿、对冲腿及延迟对冲前的合约复核不再因无害的 `catalogVersion` 哈希波动（如 Variational 每 30 秒刷新的 OLP 动态 `min_qty`/`max_qty`、各所限额或 `minNotional` 变动）直接报错；仍强制拦截 `contractSize`、`assetClass`、Gate 乘数（`quantityStep`）及首腿 `quantityStep` 变化，其余目录更新按当前实际委托量校验数量/价格步长及开仓 `minNotional`（平仓继续跳过 `minNotional`），首腿市价 IOC 另核对 `priceBound` 与最新 `tickSize` 对齐，Gate 延迟对冲对已成交首腿仅核对乘数与身份不误做下单量校验。
- **分时动态限额适配**：分时计划在批间与二次预览仅强约束方向、共同步长 `step` 及既有账户/持仓/模式绑定，不再对 `minQuantity`/`maxQuantity`/`minNotional` 做整块全等锁死；运行中按实时合约目录更新内存限额（不改写落盘 `timedGrid`），交易所临时收紧单批上限时自动在用户 `maxQuantity` 内按新上限拆单续做，临时收紧至当前余量不可拆而原基线仍可拆时暂候恢复，不锁死规则。
- **静默盘口服务端时间戳**：Binance 公开盘口 `readPublicBook` 由 `/fapi/v1/ticker/bookTicker`（上次顶档变价时间 `time`）切换为 `/fapi/v1/depth?limit=5`（校验买盘/卖盘非空、价格顺序与非交叉，取服务端消息输出时间 `E`，缺省回退 `T`）；Gate 盘口 `order_book` 优先取服务端当前时刻 `current`（缺省回退 `update`），避免美股/冷门永续静默数秒即触发 `quote_window` 空转或 `quote_stale`，同时完整保留 L100 双窗与 10 秒盘口时效校验。
- **零发单瞬态失败不锁规则**：对所有确认零委托离开本进程的瞬态失败（`guardLead` 的超时/读盘失败/临时数量区间/开仓最小名义额/价格步长不齐、`beforeSend` 的停发/到期/账户快照过期、Variational 临发动态数量越界或非拒签的临时统计读错、重启前未发单的 `accepted` 任务）统一标记 `pre_send_transient` / `native_pre_send`；全部原生自动规则（含固定数量、金额梯度与分时）在零成交的 `native_quote`、`native_pre_send`、`native_price_rejected`、`native_not_created` 下恢复等待/持仓态，建单前瞬态错误同样保留等待；分时零成交冷却上限封顶 15 秒（有实成交仍按完整 `intervalSec`）；金额梯度与分时预览在 `step` 不变且限额微变时最多自动重算 2 次。
- **Variational 自动首腿保护价泛化**：常规自动规则与金额梯度在 `longVenue === 'variational'` 时沿用分时模式的阈值反算保护价（锁定空腿价格，与 `slippageBps` 向内取严），避免保护价紧贴当前询价触发 0 bp 滑点拒发。

**影响面与文件。** 涉及 `src/connector.ts`、`src/live/{public-books,gate-market,variational}.ts`、`src/legs/{pair-policy,executor}.ts`、`src/native-spread/{order-policy,execution,executor-runtime,rules}.ts` 及对应单测。不改 SQLite 表结构、`src/native-spread/records.ts` 持久化结构、L205 冲突仲裁与前端页面。

**失败路径与回退。** 账户绑定/凭据/会话变化、`contractSize`/`assetClass`/`quantityStep`/Gate 乘数变化、外部改仓、持仓模式变化、外部活动委托、未标明价格原因的交易所拒单、分时非 IOC 撤单（`native_non_ioc`）、回报 `unknown` 超时、单边残腿、对冲被拒、以及部分成交后按原基线无法再拆的余量，全部继续严格进入 `review` 或 `attention` 并保留必要合约锁。旧版若读取到新 `endCode`（`native_pre_send`）会按未知结束码转 `review`（fail-closed），不会误续单。回退前先停止在途规则并核实两所委托与实际仓位，保留账本与配置切回 `v0.316.0`。

**范围外。** 不改海力士调平 `guardRebalance`、`cex-wick`、原油/金油专用策略、跨所同窗时长（1500ms）、账户快照有效期（10s）与 Variational `MIN_LEAD_SLIPPAGE`（1 bp）；不接入真实账户下单验证。

## 分时开仓与分时平仓（R3，回退基线 v0.307.2）

**行为。** 在双腿委托分别发起分时开仓或分时平仓。每腿填总数量、每批上限、最短间隔（1–86400 秒）、该方向的毛价差阈值及价格保护，开仓另填本计划每腿开仓额度。预览展示第一批，确认后由服务端持续运行。每一批独立判断，开仓要求空买一相对多卖一的毛价差不低于阈值，平仓要求空卖一相对多买一的毛价差不高于阈值。价差不达标时保持等待，不消耗计划量，不因等待时间结束。每批两腿结清后才计间隔，按实际配平成交继续，完成本方向后结束。停止不撤回已受理批次。

**影响面与文件。** 复用原生自动规则账本、会话预览、原请求号、合约占用、二次预览及双腿执行。涉及 `src/native-contracts.ts`、`src/native-spread/{timed,order-policy,execution,executor-runtime,records,rules}.ts`、`web/src/{NativeSpreadPage.tsx,native-spread-form.ts,native-spread-requests.ts}` 和对应执行、表单与浏览器测试。工作台 `7745181` 无同页，沿用本平台原生交易工作区和 CrossEx 的分时委托操作。分腿锁定初始底仓，平仓只减且两腿各自须足够覆盖全部计划。按共同步长为余单预留最小量，每批按实际量询价并重新检查账户、持仓与保护价。

**失败与回退。** 价格变化、短暂断流和确认无成交的价格保护拒绝保留进度，等待新报价。两腿不等、成交不明、账户或持仓变化、余量无法按最小数量拆分时转人工核对。原表保存方向、进度及最早下批时间，重启先核对原任务，不追发错过的批次。回退前停止分时任务并核实两所委托和实际仓位，交接剩余仓位，保留账本和配置切回 v0.307.2。旧版只见暂停核对或在途停止，不按原整轮逻辑开平。

**范围。** 不改现有单次与整轮规则，不自动反向，不调整杠杆或保证金，不与资金费、金额梯度或持续 30 秒触发组合。不接入真实账户验证。

**拒单与未知回执。** 在 `src/live/` 下的原生连接器、`src/connector.ts`、`src/legs/executor.ts` 与对应替身测试区分明确的价格拒绝、保护单零成交和受理未知。仅在首腿已确认未成交且无对冲成交时，允许分时计划遇到明确价格拒绝后继续等待。已受理但尚无终态的委托先按原号核查，结果不明、普通拒绝或对冲腿异常不推断为价差问题。回退保留原始委托记录。

**持续执行的边界。** 服务每 5 秒发起一轮普通规则检查，实际间隔还受上轮查询耗时影响。进程内用单调时钟计最短间隔，重启按落盘的下批时间恢复剩余等待。首腿发出前最后一次检查遇到行情切换、过期或临时询价失败，只有确定未发才继续等。已知的自成交保护、强平等非 IOC 撤单交人工。价格错误和成交、受理证据或委托身份冲突时保留原单核查。已经转人工后才查到的价格保护拒单会在任务详情补充核查结果，仍保留人工交接。

**Variational 首腿。** 原有开平仓以触发时盘口锁定界限。分时模式在固定另一腿价格后，按用户价差阈值反算 Var 可以接受的最差价格，再按用户保护基点向内取较严界限。最新询价相对保护价仍须至少有 1 bp 的空间。不足时不发送，继续等待。沿用 v0.307.2 的原单身份与拒单数量核对，`rejected`、零成交且 `reject_reason` 明确为 `Max slippage exceeded` 时保留价格拒单标记。`src/vendor/variational-market.mjs` 识别的下单 HTTP 400/422 明确拒绝，只有原因完整匹配同一提示才作价格拒单处理。未核实的字段形式不猜测，超过核对时限转人工的任务也不自动解锁。

## 资金费条件（R3，v0.292.0）

[跨所资金费](funding-arb.md)可通过短时内存草稿带入固定数量、单轮、价差和费差条件。页面需重新预览并确认启动。既有规则默认无资金费条件。仅支持 Binance、Bybit、OKX、Bitget、Gate、Aster 两所 1:1 USDT 加密永续，不与金额梯度组合。测算不改变交易所杠杆。

执行器的 `automation.funding` 同时校验开仓最低年化、退出最高年化（百分点）和费差退出时允许的最大平仓价差（百分数）。启动绑定行情合约身份和上市时刻。开仓和费差退出在规则观察、异步预览后受理事务内分别复核，要求已连接的同一合约、120 秒内费率、30 秒内盘口、有效周期和下一结算。费差退出仍受价格上限约束。按原定价差平仓无需等待费率恢复。订单与持仓继续由原有单写者管理。

涉及 `native-contracts.ts`、`native-spread/{funding-guard,execution,records,rules}.ts`、`monitor/perpetual.ts`、`service/main.ts` 和原生表单。存盘时用 `fundingGuard` 保留规则条件，旧版只看到暂停核对或在途停止。回退 v0.291.0 前核实在途任务，停用资金费规则，平仓或明确人工接管，停服备份后回退。离线测试不替代交易所实测。

## Gate 数量与动态 OKX 发单核验（R3，回退基线 v0.287.0）

**行为。** Gate 的预览、开平仓、对冲、成交、规则持仓和风险额度统一按基础币计算。每张 0.0001 BTC 的合约，委托 0.001 BTC 发 10 张。动态 OKX 在首腿发送前参与双腿账户复核，签名写请求每次发出前重新核实原账户、模式、凭据版本与签名密钥，包含校时后的重试。

**影响面与文件。** 处理 [#199](https://github.com/hxx344/trading-platform/issues/199) 和 [#198](https://github.com/hxx344/trading-platform/issues/198)。修改 `src/live/{gate-market,gate,okx}.ts`、`src/connector.ts`、`src/legs/{order-placement,order-reconciliation,executor}.ts`、`src/native-spread/{details,order-policy,rules,records}.ts`、`src/service/main.ts` 和 `test/live-{gate,okx}.test.ts`。Gate 的交易目录改用 `gt-base-` 版本，执行器面值为 1，原始每张乘数保留在数量步长中。交易所张数、原始面值仍用于持仓详情与接口换算。无需迁移数据库。

**目录与历史记录。** 预览和展示继续使用行情缓存，首腿和对冲发单前强制复核 Gate 目录，乘数变化时停止发单。查询和撤单按原委托保存的步长和价格精度核对，不要求当前目录仍可交易。旧任务即使此前显示已配平也要核对实际仓位。缺少基础币标记的旧规则保留已记录数量并显示未核实，在途任务按原号核对后转人工，禁止用历史成交推算新持仓。

**失败与回退。** 旧 Gate 任务保留原始委托，继续按原账户和原号查询、撤单。旧规则不按新口径累计成交或恢复自动发单，数量或乘数不能确认时暂停核对。OKX 发出后丢失应答继续按原号核对，禁止改用新账户重发。回退前停用相关规则，核实并结清委托和持仓，保留主库与配置再切换到 v0.287.0。该版本仍有上述风险，回退期间停用原生 Gate 和动态 OKX 交易。

**范围。** 不重写历史委托或按比例推断存量仓位，不调整其他交易模块的 Gate 数量口径、原油静态托管方式或账户权限。使用离线 HTTP 替身验证，不接入真实账户。

## 按金额分档开平仓（v0.271.0，R3，回退基线 v0.269.2）

**行为。** 在原生跨所的自动开平仓中保留默认固定数量模式，另选「金额梯度」。参考 [Astro FF 梯度示例](https://github.com/astro-btc/Astro/blob/main/Docs/STEP.md) 的累计额度与分档开清思路，独立实现。每档填开仓下限、减仓上限、每腿累计额度。第 1 档减到零，其他档减到上一档。预览按两所报价和共同数量步长向下换算固定的数量目标。每次开仓还按当档总额和单笔金额限制可加数量，跌价不放大已确认数量，涨价不单独触发减仓。先看是否减仓，再看是否加仓，每个双腿任务结清后才计算下一笔。按实际配平成交量累计，清零计一轮，允许同轮反复加减仓。可显式选择持续循环，运行中可切到只平不开，沿原价差条件逐步减到零后结束。

**影响面与文件。** 修改 `src/native-contracts.ts`、`src/native-spread/{ladder,rules,records,executor-runtime,execution,order-policy,module-http}.ts` 与执行器提供的市场读取、预算核对。沿用预览、规则占用、账户基线、报价时效、原号核对、写者事务和首腿成交后对冲。前端沿用本站 `web/src/NativeSpreadPage.tsx`、表单与 `styles.css`，工作台没有对应梯度表单。覆盖模拟交易、重启、兼容、竞态、表单及浏览器验证。

**失败和回退。** 账户持仓或合约不匹配、成交不明或两腿不等暂停核对。额度或最小开仓量不足不阻断减仓。只平不开与立即停止均不撤回已受理任务，立即停止将余仓交给人工。规则沿用原表，梯度单独存储，旧版对等待与持仓中的梯度规则只允许人工核对，在途规则核对原任务后停止。常规回退先停止梯度规则，核实两所委托及仓位，结清在途和余仓再切回 v0.269.2，保留账本和原配置。

**范围。** 不接管已有仓位，不改变其他交易模块、杠杆、保证金、结算币和手续费口径。不推测 Astro 闭源止损算法，不改变对冲机制。参数变化仍需重新预览和确认。

**金额口径。** 允许 1–10 档。三列严格递增，每档开仓阈值高于减仓阈值。用初次预览两腿较高的卖一与多腿保护价中的最大值换算，累计数量向下取整到共同步长。每次开仓按已达标的最高档，受本档确认数量和最新两腿较高卖一折算的金额上限共同限制。把整档额度按本次数量占加仓后数量的比例分给单笔，再与单笔上限取小，写入任务。开仓下限按两腿买一预估，余量不够则暂不补仓。对冲随首腿实成交进行，实际成交金额可能超出估算。减仓按达到条件的最低档退到上一档，单笔数量按初始换算价和单笔上限确定，不受开仓下限和后续价格涨跌限制。

**拆单和额度。** 每腿按自己的买一与交易所最小名义额核算。开仓任务保存上下限，发首腿前按两所最新买一复核下限、卖一和保护价复核上限，任一不符就不发首腿。减仓和已成交后的对冲不受开仓额度限制。价格下跌也不会扩大初次换算的单笔数量上限。按所需总笔数给后续每笔留出最小量，降档后还要能完整拆分余仓。例如最小量 3、单笔上限 4、待平数量 9 时，每笔平 3。部分成交形成无法按两所共同最小量与单笔上限拆分的持仓时转人工核对。

**运行与交接。** 首笔按第一档试算。每次执行重取实际委托量的盘口，按原毛价差复核。Variational 按各档可减数量询价，优先判断减仓。持续 30 秒选项同样作用于加仓，切换档位或委托量重新计时。默认 1 轮，最多 100 轮，持续循环须显式勾选。只平不开沿用停止接口，带 `closeOnly: true` 并绑定原请求号，空仓直接结束。已请求立即停止的规则会拒绝切换。在途加仓若由旧版接管，旧版可能只记录最后一笔成交量，规则会标为持仓未核实。须按两所实际数量交接，不能用该记录作为累计仓位。无需迁移配置和数据库。跨币种按各自报价的数值比较，不做汇率换算。

**按量询价。** Variational 先按可减数量判断各档减仓。若没有减仓动作，再从最高档向下按预览数量上限与剩余仓位确定询价量。新价格使委托量跨过步长时，按新数量重新报价。每档每轮最多尝试三个不同的开仓数量，遇到数量循环或仍未稳定则跳过该档。只有报价数量与计算后的实际下单数量相等才判断开仓价差。后续询价不刷新原减仓观察的时间。

## 原生跨所入口与基础规则

入口包括：
- 「行情监控 → 合约价差 → 原生跨所套利」及机会表与展开详情中的「原生套利」入口（`.scanner-trade-entries` / `.perp-detail-actions`），「监控工具与设置」提供「原生三所」筛选预设；
- 「市场与机会 → Var 标的筛选」（`#/var-screener`）标的列表「跨所」入口与展开卡「去原生跨所」链接（`#/native-spread/<SYMBOL>/<longVenue>/<shortVenue>`，支持 1:1 加密永续及存在已核对 1:1 CEX 匹配外所费率的股票/ETF 永续，且在 `modules.nativeSpread` 启用时展示，按资金费套利有利方向预填多空场所）；
- 交易中心「原生跨所套利」（`#/native-spread`）使用可编辑合约输入框（保留常用 12 币种 `<datalist>` 建议，占位例含 `BTCUSDT / INTC`）与「双边标的详情」工作区。新增交易工作区沿用平台双腿委托的预览、确认和任务进度；手动模式可分别开仓、平仓，自动模式按用户确认的数量、开平阈值和轮数在执行服务运行。配对的买卖场所、开平阈值和额度设计参考 [Astro 的配对说明](https://github.com/astro-btc/Astro/blob/main/SDK-API.md)。

本次为 R3。复用「设置 → 从工作台导入」中的原油执行账户、原生签名连接器和唯一写者，以 Binance、Bybit、OKX 与 **Variational（`variational`）** 四所原生跨所为基础，放开共有 **1:1 加密资产永续及已核对 1:1 股票/ETF 永续合约** 的预览、手动/自动下单、双边详情与持仓「带入平仓」：
- **四所严格 1:1 股票/ETF 准入与跨类拦截**：
  - `Instrument` 新增可选 `assetClass?: 'crypto' | 'equity'`（不持久化改动 SQLite 表结构，旧版专用合约不写该字段），`executor.planPair()` 强制拦截 `asset_class_mismatch`（HTTP `409`），`native/portfolio` 与 `details` 严格隔离 `'crypto'` 与 `'equity'`。
  - **Binance**：仅放行 `TRADIFI_PERPETUAL` 且 `underlyingType` 属于 `EQUITY`/`HK_EQUITY`/`KR_EQUITY`/`CN_EQUITY`、`verifiedEquityBase('binance', symbol) === base`、无盘前/商品/外汇/指数后缀、`deliveryDate === 4133404800000`；显式 `PERPETUAL + COIN` 不被股票白名单覆盖，`BRKBUSDT`（`BRK.B !== BRKB`）等非 1:1 别名保持拦截。
  - **Bybit**：仅放行 `symbolType`（大小写不敏感）为 `stock`/`etf`、`Boolean(marketRegion)`、`underlyingTicker === verifiedEquityUnderlyingOf('bybit', symbol)`、`!isPreListing`、`deliveryTime === '0'` 且 `verifiedEquityBase('bybit', symbol) === base` 的 1:1 合约；`AMDSTOCKUSDT`、`BRKBUSDT`、`xstocks`/`mstocks` 继续拒绝。
  - **OKX**：仅放行 `instCategory === '3'`、`ruleType === 'normal'`、无交割时间、`Number(ctMult) === 1` 且 `verifiedEquityBase('okx', instId) === base` 的合约（按 `ctVal * ctMult` 换算标的数量，支持非 1 面值如 `0.1`），`instCategory === '4'` 与 `pre_market` 继续拒绝。
  - **Variational**：仅放行 `contract_type === 'perpetual'` 且 `knownEquityTickerOf(base) === base` 的 `equity`/`etf` 标的（映射 `perpetual_rwa_future` + `kind: 'equity' | 'etf'`）；优先采用 WS `/prices` 实测 `confirmedKey` 确认的 `confirmedRwaKind`（解决如 `SPCX` 名称似 ETF 但 OLP 实为 `kind: 'equity'` 的分类差异），若缺省并在 OLP 询价遇到非拒签/非拦截 `400`/`404`/`422` 时对 `equity <-> etf` 做**单次重试**并写入有界 `rwaKindCache`（上限 256，绝不跨 `perpetual_rwa_future <-> perpetual_future`）；传输层 `scripts/variational-request.py` 与 `src/monitor/variational-transport.ts` 同步允许 `kind: 'etf'`；L084 `reduceOnly` 平仓从执行器 `PlaceOptions.expectedAssetClass`（`order/query` 同步传入）明确锁定资产类别、统计缓存暂不可用时不阻断平仓，仅在未传 `expectedAssetClass` 的冷启动旧记录上允许同名加密/股票安全回退；`account()` 与 `query()`（L212）均兼容 `perpetual_rwa_future` 与省略 `kind` 的已核对 RWA 持仓并校验 `statsCache` TTL。
- 界面建议列表保留 BTC、ETH、SOL、XRP、DOGE、ADA、AVAX、LINK、LTC、BCH、DOT、SUI；继续严格排除专用合约（`CL`、`BZ`、`SKHY`、`SKHYNIX`、`XAU`、`ANT`）、`USDT` 本身、倍数代币（`1000PEPE` 等）、非 1:1 股票别名（`AMDSTOCKUSDT`/`BRKBUSDT`/`QNTXUSDT` 等）、未核对股票、商品/外汇/指数、`swap`/`perpetual_cfd`、盘前与下架中合约；不修改 SQLite 表结构，旧版本 `v0.143.0` 仍兼容读取历史库。两腿按相同的基础币数量换算各所下单数量；当一边为 Variational（USDC 结算）对另一边 CEX（USDT 结算）时，界面与详情明确提示 `跨币结算` 保证金与计价币种差异（不做自动汇率换算）。每次预览核对交易目录、两腿盘口与账户。倍数代币、非 1:1 股票别名、自动划转和杠杆变更另行评估。

Variational（`variational`）的实盘连接器与双边详情优先复用筛选器的目录数据。各自回退到公开 `/metadata/v2/stats` 时，与筛选器使用同一解析器读取资产类别、标记价和结算周期。可交易性仍由原生跨所业务与连接器核对，认证询价沿用共享的 `VariationalSession`。[Var 公共行情解析](../src/vendor/variational-stats.ts)

- 复用共享 `VariationalSession`（`vr-token` + `vr-ll-token`，通过 Python TLS 桥 `scripts/variational-request.py` 请求 `omni.variational.io`），「原生跨所」页面与合约监控共用会话存储；同钱包更新 token 保留 `credentialEpoch`，切换钱包前在 `beforeSave` 校验 SQLite `locks` 锁冲突。会话文件无效时交易凭据立即不可用，执行器保留被未结束任务锁占用的账户登记。原样恢复有效文件后，执行器重新同步该会话的账户登记并沿用原凭据代次；
- 保存、移除或钱包核验完成后，本地登记异常会在会话响应中显示 `accountSync`（`retrying` 或 `failed`），会话状态仍按文件和认证结果判定。服务在每次同步失败后分别等待 1、5、15 秒再尝试，成功后清除提示，重试耗尽后可通过重新保存触发同步。重试使用当前会话和原执行器锁检查，日志和提示只显示固定文本。此修复可回退到 `v0.171.1`，沿用当前会话文件和执行库。
- 下单通过 OLP 认证询价与市价单接口（`POST /api/orders/new/market`），声明 `capabilities.cancelable = false`；加密永续发给 `/api/quotes/indicative` 的合约编码固定为 `{ underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 }`（对应 `P-<SYMBOL>-USDC-3600`），已核对 1:1 股票/ETF 永续发送 `{ underlying, instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'equity' | 'etf' }`（不因市场实际资金费结算周期 `1h`/`4h`/`8h` 拒绝交易）；详情 `/api/funding/v2` 按标的类别分别传入 `instrument_type=perpetual_future` 或 `perpetual_rwa_future`（均严格无 Cookie 传参，L207）；`slipHeadroom()` 基于 `decimal.ts` 定点整数下取整至 `1e-6`，低于 `1 bp` 直接拒发并抛出 `VenueError('not-sent', ..., { reasonCode: 'price_moved' })`，绝不向上突破 `limitPrice`；`requireCreds(true)` 在写路径 `/me` 请求失败时记录认证结果并抛出 `'not-sent'`，钱包地址返回后从当前会话复核凭据和绑定；
- 执行器 `src/legs/executor.ts` 仅对支持撤单的场所调用撤单接口、计入重试预算并写入撤单事件。Variational 委托需要收尾时继续按原交易所编号核对。超过 `unresolvedGraceMs` 仍无终态时，任务转 `attention`，保留收尾原因和合约锁，后续核对仍记录迟到成交。自动规则在首腿市价零成交且 `reasonCode === 'price_moved'` 时恢复 `waiting`。

含 Variational 的手动与自动配对在预览和首腿发送前，先并发读取两腿账户、合约规则和 Var 认证询价，再决定沿用首份询价还是只补取一次，然后取 CEX 盘口。`v0.307.1` 起，首份询价按其来源时间与接收时间中较早者计龄，超过同窗的一半（默认 750 毫秒）即补询，把另一半留给随后的 CEX 读取；此前按“询价返回到前置读取结束”的等待时长与整个同窗比较，等待 0.75–1.5 秒时会沿用旧询价，再加上 CEX 读取耗时就跨窗，手动预览反复报“两腿盘口时间相差超过 1500 毫秒”。跨窗拒绝信息附带两腿接收与来源时间的实际差值，便于判断哪一腿滞后；这一调整可回退到 `v0.307.0`。执行器仍按原始来源时间和接收时间检查新鲜度与同窗（默认 1500 毫秒），并核对连接代次。取得新报价后，对过期的账户快照补读一次，再核对仓位、活动委托及盘口。账户快照使用对应步骤的证据时效上限（默认 10 秒）。首腿实际发送时再次检查账户快照的有效期与报价时效。任务到期或证据失效时拒绝发单。此 R3 调整可回退到 `v0.171.1`，保留现有配置与执行账本。生产发生频次与真实行情延时见 [#130](https://github.com/hxx344/trading-platform/issues/130)。

Variational 连接器在准备发送市价单后重新读取磁盘会话，核对有效期、token、钱包和凭据代次。文件变更或认证被拒绝时按未发送归类。文件保存或移除期间仍核对磁盘身份，同一修订的迟到查询不得清除明确的认证拒绝。若同钱包完成 token 更新，后续尝试使用新会话重新读取保护价。回退到 `v0.171.1` 可复用当前配置及账本，已发或发送结果不明的委托仍须按原任务核对。

会话文件内容、权限与身份从同一次打开取得，接纳前再核对路径。启动时从账本恢复已登记钱包及凭据代次。短时读取冲突时停用交易凭据并保留账户登记，下一次读取会重新核对原文件。同钱包的新会话可继续原任务。普通保存和自动续期更换钱包时，写盘窗口暂停接受该钱包的新任务，最后一次任务锁检查通过后才提交。若登记尚未同步，旧钱包的预览无法确认新任务。含 Var 的配对在交易所首腿实际发送前核对两腿动态绑定。外部导回同一份已被拒绝的交易凭据时继续保留认证拒绝。

账户时效从开始取样时刻和返回的快照时间中取较早者。Var 先读活动委托，再读持仓，使查询间的成交可以反映在持仓中。含 Var 的交互预览允许服务读取至多 55 秒，网页等待 60 秒。请求断开或超时会停止读取，预览未完成时不会留下可确认的记录。普通两家 CEX 的网页预览等待 30 秒。

Variational 每次账户核对都按标的从头读取委托，再取持仓。跨页结果要两次读到相同的编号集合和状态，活动委托的合约身份也须相同。同一创建时刻的行可以重排。单页最多请求 100 条；有明确总数时，每个标的最多同时读取 4 页。整轮委托分页最长 120 秒，并服从调用方的更短时限。活动委托最多 5,000 条。较早的账户读取晚于同标的新读取完成时，要求重读。

持仓应答明确还有后页、相关活动委托或持仓类别损坏时，开仓检查失败。全量持仓页排除专用商品。精确查询和按标的历史均支持翻页；已匹配的原编号须与回报身份一致，两个查询都已读完才可判定查无。RFQ 数量必须能按原值表示为最多 12 位整数、8 位小数，应答须回显相同数量。旧格式可以省略类别，显式空值不能用于报价或结算。[审查与回退](reviews/2026-12-06-variational-account-evidence.md)

会话路径出现循环链接或目录被普通文件替换时，交易页提示修复路径，交易凭据立即停用。每次使用仍核对路径身份，同一故障只记录一次。修复路径后按原钱包、原凭据代次重新登记。可回退至 v0.194.0。

Variational 回报保存原编号字段。同一笔回报给出的 RFQ 编号、订单编号可以关联。旧流水只有编号文本时，核对该操作的发送和受理时间、账户、合约、方向与委托量。三个可能的编号字段都须有记录证明其归属。缺少证明时保留原号和锁，等候后续流水。取消或过期须有明确累计成交量。真实 `/api/orders/v2` 各状态的回报都不带累计成交字段。查单读到原始状态 `rejected`（如 Omni 的 “Max slippage exceeded”）且累计数量字段一个也没有时，按零成交终态结清委托（v0.307.2）：在收尾等待期内读到的，首腿任务以「首腿未成交」失败、不发对冲腿并释放锁，自动规则无结束码转复核；对冲腿被拒时不补发，任务转人工并注明敞口；已超时转人工的任务只结清委托，仍保持人工核对与锁，确认后释放。下单即时回执同形的拒单没有实盘样本，只保存原号，等查单确认。带损坏数量或非零成交均价的拒单仍判读取失败；终态 `failed`、`canceled`、`expired` 及在途的 `pending` 等缺量时仍判核对失败，保留原号继续核对。部分成交须给出大于零且小于委托量的累计成交，并有成交均价。全额成交（`cleared`/`filled`/`settled`）且回显匹配委托量，或携带正累计成交量时，若未提供 `execution_price`/`avg_price`/`fill_price`（缺省或 `null`），可取回报 `price` 作为成交均价；显式成交均价字段损坏或为空串（`''`）时不回退。已归属的正成交量即使遇到无关坏行也可先落库，执行器按此量对冲，独立查到有效终态后结案。[恢复条件和回退说明](reviews/2026-12-06-variational-account-evidence.md) · [成交价回退修复审查](reviews/2026-12-07-variational-cleared-price.md)

「双边标的详情」（`GET /api/native-spread/details` 与 `NativeSpreadDetails.tsx`）提供双所并发快照对比（350ms 标的防抖 + 400ms 数量防抖，每 5 秒轮询并支持手动刷新）：
- **价差对比**：开仓毛价差、平仓毛价差、中间价差、按目标数量的估算成交价差（CEX L2 吃单 VWAP 对照 Variational 认证 `indicative`）、盘口陈旧标记及 `跨币结算` 提示；
- **资金费对比**：两腿当前/预测单期费率（Variational 取 `predicted_funding_rate`，OKX `nextAt` 取 `fundingTime ?? nextFundingTime` 并校验 `settleCcy === 'USDT' && state === 'live'` 与无交割时间）、周期（1h/4h/8h）、折算 8h 与年化、下次结算时间，以及自动按多空方向计算的净资金费差与净收/净付方向；
- **盘口深度与买卖点差**：CEX 展示 L2 前 5 档（可展开前 10 档，无边框 `.text-button`）、`$1k`/`$10k`/`$100k`/目标数量吃单 VWAP 与 bps 冲击（前 20 档深度不足以完全成交时标注 `*` 及图例说明）；Variational 明确标注 **「OLP 询价分档（非 CLOB 订单簿）」**，展示公开三档报价（`Base`、`1k`、`100k`）、登录后按同 `probeQty` 并发拉取的认证实时询价（`indicative`）与 `qty_limits` 可交易上下限/步长，以及 Var 市场开休市状态、总 OI 与 24h 成交量、双方合约规格与当前绑定账户持仓。

「跨所配对持仓」的资金费差（`v0.184.0`，`GET /api/native-spread/funding` 与 `src/native-spread/funding.ts`）一次读取全部配对两腿的资金费，只走公开接口，不读盘口、账户与认证询价：
- **查询**：`pairs` 为逗号分隔的 `合约:做多交易所:做空交易所`，最多 40 组；合约须是 1:1 加密或股票/ETF 线性永续，两腿交易所不同，不允许重复项或其它参数，否则 400。需要登录会话，只读令牌不可访问（会触发对外读取）。
- **来源**：CEX 腿先用行情监控里不超过 120 秒的资金费；没有时 Binance 读 `premiumIndex`（周期取 `fundingInfo`，缓存 10 分钟，不在表内按 8 小时），Bybit 读 `tickers`，OKX 读 `funding-rate`（周期取两次结算时间之差）。Variational 读公开的 `/funding/v2`（不带会话凭据，股票/ETF 用 `perpetual_rwa_future`），失败时回退 Var 标的筛选的统计快照。
- **口径与限制**：每腿给出单期费率、周期、折算 8 小时与年化；配对的 `net8h`、`netAnnualized` 为空腿减多腿，`direction` 为 `earn` / `pay` / `flat`。任一腿读不到时该腿与净值为空，不影响其它配对。成功结果按「交易所:合约」缓存 45 秒，失败不缓存；一次查询同时读取的腿不超过 6 条（Binance 各腿另外共用一次 `fundingInfo` 下载，失败后 30 秒内不重试），整次查询 15 秒到点后未读完的腿留空返回。Var 标的筛选的统计快照超过 10 分钟不采用，非永续或未通过 1:1 核对的股票/ETF 不读。显示的是当前（预测）费率，不是已结算的资金费收支。

### 执行账户资产与相关套利仓位（`v0.152.0` / `v0.152.1`）

`#/native-spread` 页面展示「执行账户资产」与「相关套利仓位」（`v0.183.0` 起页面重排：四格汇总在页面上方，其下是「双边标的详情」与「双腿委托」并排的交易工作区，再往下是「相关套利仓位」和「执行账户资产」明细，见 [frontend.md](frontend.md)《原生跨所套利：页面重排为交易工作区》；数据来自 `src/dual-leg/native-portfolio.ts` 挂载于 `GET /api/native-spread/state` 的 `portfolio` 字段，支持头部「刷新持仓与资产」触发 `POST /api/native-spread/refresh`，手动刷新带 2 秒节流与并发去重，未读新绑定自动旁路节流，不改动任何执行或下单状态机）：
- **四所全量只读覆盖（含股票/ETF 与其他永续）**：并发读取 Binance（`/fapi/v3/positionRisk` + `/fapi/v3/account` 或 Portfolio Margin `/papi/v1/account` + `/papi/v1/balance` + `/papi/v1/um/positionRisk`）、Bybit（`/v5/position/list` 按 `limit=50` 分页 + `/v5/account/wallet-balance`）、OKX（`/api/v5/account/positions?instType=SWAP` 按 `ctVal * ctMult` 换算并计算 `quantity * markPrice` + `/api/v5/account/balance`）及 Variational（`/api/positions` + `/api/portfolio?compute_margin=true`，其中 `equity = balance` 不重复叠加 `upnl`）。账户全量持仓展示模式排除原油 `CLUSDT`/`BZUSDT` 与金油 `XAUUSDT` 专用商品合约，但保留全部加密线性永续、**股票/ETF 永续**（优先依据各所官方目录字段与 Variational 有界单飞预热的 `/metadata/v2/stats` 分类并辅以 `perpetual-equities.mjs` 归一化 `canonicalBase`，如 Bybit `AMDSTOCKUSDT` → `AMD`、Bybit `XIAOMIUSDT (01810)` → `XIAOMI`、`BRKB` → `BRK.B`、Binance `TRADIFI_PERPETUAL` / `EQUITY`、OKX `instCategory: '3'`、Variational `perpetual_rwa_future` 股票/ETF）及其他 USDT/USDC 永续，同时显式加密类别（`PERPETUAL`+`COIN`、`symbolType` 为 `''`/`crypto`/`innovation`、OKX `instCategory: '1'`/`'2'`、Variational `perpetual_future` 且无股票类目信号）不被股票别名表误覆盖；Binance 单合约步长差异及 Bybit 缺失 `symbolType`（与 `instrument()` 一致保持不可交易）均安全降级为 `other` 不拖垮或静默丢弃持仓，HTTP 500 与网络故障仍严格上抛（Variational 公开 `stats` 异常仅在无过滤读仓时降级 `tradableNative: false`）。
- **跨资产类别隔离与详细持仓字段**：四所同时返回 `venueSymbol`（Variational `swap` / `perpetual_cfd` 带 `-SWAP` / `-CFD` 区分同标的不同合约形态）、`canonicalBase`、`assetClass`（`crypto` / `equity` / `other`）、`tradableNative`、`leverage`、`liquidationPrice` 与 `updatedAt`；跨所配对严格限制在同 `(assetClass, canonicalBase)` 内（如 `equity:USDE` 不与 `crypto:USDE` 混配）；「带入平仓」及自动规则自 **`v0.153.0`** 起同时支持 `assetClass === 'crypto'` 与 `'equity'` 下双腿均为 `tradableNative === true` 的已核对 1:1 合约配对（非同名别名如 `AMDSTOCKUSDT`/`BRKBUSDT`、未核对股票及 `other` 品类仍保持 `tradableNative: false` 仅展示持仓、禁用「带入平仓」与自动规则）。「各账户持仓明细」带明确折叠箭头（`v0.183.0` 起默认收起），展示资产类别、交易所原合约名、杠杆倍数、强平价及更新时间。
- **三币种严格分离与跨币结算隔离**：账户权益按 `USDT`（Binance 普通单币）、`USD`（OKX、Bybit 及 Binance 联合/组合保证金）与 `USDC`（Variational）分列汇总，持仓名义额与未实现盈亏按 `USDT` 与 `USDC` 分离汇总，缺失未实现盈亏时保留 `null`（不伪造 `0`）；配对优先匹配未结束自动规则，RH Lighter 按标的区分股票与数字资产。合约目录缺失时仍按 RH 原合约名、场所与方向保护不可交易的规则腿。缺对腿的规则仓位保持未配平，不能标成手动。已匹配过规则的仓位可继续拆分展示，关联组合禁用手动带入平仓。其余持仓按确定性自然配对合并跨所多空腿，多组配对拆腿时不重算总持仓汇总；当多空分属 `USDC` 与 `USDT`（如 Variational 对 Binance/Bybit/OKX）时标记 `crossSettlement: true`（界面显示 `跨币结算`），组合总名义/盈亏置 `null` 而保留分腿 `matchedNotional` 与 `matchedUnrealizedPnl`。
- **故障域隔离、L207 吊销清槽与平仓保护**：每所余额与持仓各有独立槽位与失败时间戳（单侧失败不影响另一侧与历史快照）；`credentialVersion` 变更或 Variational 会话撤销 / `available() === false` 时立即清除对应槽位；运行中的自动规则占用组合、非已核对 1:1 可交易原生永续合约（如非同名股票别名或其它品类）或 OKX 持仓 `marginMode` 与绑定 `accountMode` 不一致时保留可见但禁用「带入平仓」按钮；其余可平配对支持一键「带入平仓」（切换手动平仓并回填标的、多空场所与配对量），终态任务与账户变更置脏并在后台循环触发刷新。

**回退说明（`v0.153.0`）**：本次 R3 改动不修改 SQLite 表结构，回退基线为 **`v0.152.1`**（历史库兼容基线仍为 `v0.143.0`）。因 `v0.152.1` 及更早版本连接器与预览校验拒绝股票/ETF 永续下单且屏蔽「带入平仓」，回退前必须先停止所有股票/ETF 与 `variational` 自动规则，在任务进度与各交易所核实并结清在途股票/ETF 单与跨所股票持仓（避免遗留锁定资源导致旧版拒绝平仓），再通过系统更新切回 `v0.152.1`（保留数据目录与账户配置，非 1:1 股票持仓在旧版恢复只读展示）。真实账户四所 1:1 股票/ETF 永续下单及 Variational `perpetual_rwa_future` OLP 实盘成交表现待生产账户验证，详见 [实盘记录](live-results.md)。

自动开仓看空腿买一相对多腿卖一的溢价，自动平仓看空腿卖一相对多腿买一的溢价，两者均为百分比毛价差。达到开仓下限或平仓上限后重新预览，在确认过的账户上执行。实际成交后按已确认成交量对冲。回报未知沿原客户订单号核对，残余风险转人工。规则、轮数、持仓与任务共用执行器账本。每次触发在同一 SQLite 事务内受理双腿任务并写入规则的在途记录，任何一步失败都会整体回滚。使用模块独有的附加表，v0.143.0 可照常打开原主库。首腿发送前再次核对两腿名义额，任一腿超过开仓预算时等下次机会。首腿已有成交时，对冲腿按市价成交，实际名义额可能超过当时估算。盘口移动或 IOC 零成交的任务在确认两腿均无成交后恢复等待。持仓或执行账本无法核对时，页面保留原因和任务编号，持仓标为待核对。页面中的等量持仓为上次核对记录；主动停止后，实际持仓交由用户在两家交易所核对。关闭浏览器不影响已启动规则。页面刷新后按原请求编号查询手动委托或规则的受理结果。

C2 将即时开仓判断接入生产规则与离线回放。生产先核验两腿盘口的新鲜度、连接代次和时间窗，再按原始价格精度判断是否达到开仓阈值。触发时将本轮多腿卖一和空腿买一交给二次预览作为价格界限。持续 30 秒策略用于离线回放，行情失效、任一腿换代或采样断档时重新计时。C2 可回退至 `v0.159.2`，保留当前配置和执行账本。[开仓判断](../src/native-spread/strategy.ts) · [离线回放](../test/native-spread-strategy-replay.test.ts)

自动开平仓的「开仓触发」默认即时，也可在预览前选择「持续 30 秒」。两腿盘口符合阈值后按单调时钟计时，并持续核对交易所来源、盘口时效和连接代次。相同盘口重传不延长有效期，乱序、报价中断、停发或重启后重新计时。检测到系统时钟向后校准时，持续窗口清空，等待两腿的新报价通过校验再开始累计。二次预览如遇时钟校准则作废该次触发。两种开仓方式共用二次预览、持仓核对、额度复核、任务受理和结清流程。持续开仓在写入任务前再次检查两个时钟的报价期限，任一到期就继续等新报价。选择随预览保存，沿原请求编号找回配置或受理结果。[策略与回退审查](reviews/2026-12-03-architecture-strategy.md)

**回退到 `v0.165.0`**。常规回退前先停止持续规则，等待在途任务结清，核实两所活动订单和实际持仓，处置未决敞口。保留当前 SQLite 与账户配置。若新版无法启动，旧版会按原任务号继续核对已受理的工作，并在结清后停止该规则。等待或持仓的持续规则在旧版显示「人工核对」，通过「停止」结束后释放规则归属。规则终结且任务锁释放后，使用原生持仓的「带入平仓」核对实际可平量并按原流程减仓。任务仍待人工核对时，保留任务锁，先通过任务详情和交易所核实原委托、成交及剩余敞口。再次升级时，旧版已结束的规则仍保持结束。[同库回退场景](reviews/2026-12-03-architecture-strategy.md)

本次改版（`v0.151.0`）回退基线为 `v0.150.0`（历史库兼容基线仍为 `v0.143.0`）。因 `v0.150.0` 的 `parseNativeTicket` 与执行器仅接受 Binance、Bybit、OKX 三所，回退前须先停止所有自动规则（尤其是含 `variational` 的规则与 12 币种之外的动态合约规则），在任务进度与各交易所核实并结清在途单、两腿持仓及未决敞口，再在系统更新中选择旧版本 `v0.150.0`。保留数据目录。真实账户按所的成交及恢复结果待实测。

常规 CI 的 `check` 作业固定从 `v0.165.0`、`v0.166.0` 和 `v0.269.2` 的 Git 提交提取源码与 `package.json`，核对对象与版本，再用模拟交易所和临时 SQLite 执行三套同库矩阵。梯度矩阵覆盖等待、持仓、在途三种状态在旧版接管和再次升级后的行为。日志列出每个子场景。夹具缺失、错误、用例跳过或未执行都会使专项检查失败。Windows 或 Linux 本地已有三个 Git 对象时，可用 `node scripts/test-native-rollback.ts` 离线复现。普通本地测试缺少对应的 `TP_NATIVE_ROLLBACK_SOURCE`、`TP_NATIVE_ROLLBACK_166_SOURCE` 或 `TP_NATIVE_ROLLBACK_269_SOURCE` 时可跳过对应矩阵。用 `node --test --test-reporter=spec test/native-spread-strategy.test.ts` 查看跳过原因。[CI 配置](../.github/workflows/ci.yml) · [专项检查](../scripts/test-native-rollback.ts)

手动恢复历史主库前，先停止服务并撤下原生执行账户。恢复后在无下单账户的页面停止未结束规则，核对所有在途任务、交易所实际持仓、成交与轮数，再接回账户。软件升级与版本回退保留当前执行账本。

### 未配平单腿的手动持仓标记

「未配平单腿敞口」表的每行有「标记为手动」/「取消标记」按钮，用来确认这条单腿是有意保留的，不再计入待核。只改记录，不下单。
- **存储**：模块专用表 `native_manual_positions`，主键为（`account_key`、`venue_symbol`、`side`、`margin_mode`），另存确认时的未配对数量 `quantity`、操作会话和时间。`account_key` 是服务端的完整账户键，页面只看到打码账户。只有当前已绑定账户的记录会生效，换绑账户后旧记录不再匹配。
- **口径**：`unmatched` 每项新增 `manual` 和 `manualStale`。未配对数量不超过确认数量且没有活跃规则占用时 `manual: true`；超过确认数量时 `manualStale: true`（页面显示「加仓后需重新确认」，同时提供「按当前数量重新确认」和「取消标记」），这种情况仍算待核。活跃规则即使对侧仓位为 0（单腿残仓）也会归属到该规则的 `ruleId`，不视为手动仓位。`summary.unmatchedCount` 只数非手动条数，日报和变化提醒随之变化；`summary.manualCount` 是已标记的条数。
- **失效与收紧**：每次刷新持仓后在单写者租约围栏下检查。全部绑定账户完整且无错误读取时，按当前未配对余量校对：余量归零（平仓、反向或已被配对消化）或已被活跃规则接管（`ruleId !== null`）时删除标记，减仓时把已确认 `quantity` 同步收紧到当前余量，防止后续再加仓或规则停止后被旧标记掩盖。若部分账户本次读取失败，只对无错误账户按总持仓清理或收紧；读取失败的账户不删标记。
- **接口**：`POST /api/native-spread/manual-position`，请求体 `{ venue, accountId（打码值）, venueSymbol, side, marginMode?, manual }`，需要登录会话，只读令牌和缺少执行器头的请求被拒，写入受单写者围栏保护（失锁返回 503 `writer_lost`）。打码账户和当前绑定不一致时返回 409 `native_account_changed`。标记（`manual: true`）要求当前全部绑定账户的持仓快照完整（否则返回 409 `native_portfolio_incomplete`），且该单腿须在当前未配平列表中且没有规则占用（否则返回 409 `native_manual`）；取消标记（`manual: false`）不受快照不完整限制。成功返回最新的 `/api/native-spread/state` 内容。
- **回滚**：旧版本不读这张表，可直接回退，无需迁移；回退后单腿重新全部计入待核。回滚版本 v0.319.1。
- **影响面与范围外**（R3：模块状态库新增表）：只影响组合视图口径、日报未配对计数和全平台总览，不改下单、平仓、对冲、恢复和规则触发。标记接口不要求二次认证（只改展示口径，不动资金）；不提供批量标记。

## 交易请求原号核对

Var 仅在备用规格的询价回显、数量、价格和数量限制均通过校验后缓存该规格。按原委托号查询时，以应答明确提供的类别及结算资产核对请求。历史回报可以省略类别，显式冲突会中止本次确认，仍可按原号重新查询。

原生双腿确认、自动规则启停可在掉答或刷新后按原编号核对。兼容请求形态和持久受理规则见[交易请求回执 v1](trade-requests.md)。

[原生执行模块](../src/native-spread/execution-module.ts)提供订单政策和手工持仓归属校验。它在核心创建后绑定同一执行器的账户变更、任务结单、停止发送及关闭通知，并注册执行域中的启停回执。未启用自动规则或规则库打不开时，旧原生任务仍可按原记录恢复及结算。接线的直接回退版本为 `v0.169.0`，保留当前执行 SQLite 和账户配置。

## Hyperliquid 场所（`v0.205.0`，R3）

原生跨所把 Hyperliquid 作为第五个可下单场所（场所标识 `hyperliquid`，USDC 结算），可与 Binance、Bybit、OKX、Variational 任意一腿配对；Var 标的筛选的「跨所」跳转同时认 Hyperliquid 腿（[var-screener.md](var-screener.md) 第 5 节）。

### 用户可见行为

- **账户录入**：原生跨所页新增「Hyperliquid 账户」卡片，填交易账户地址（主账户或子账户）、子账户时再填所属主账户地址，以及主账户授权的 **API 钱包私钥**。保存前向 Hyperliquid 核对三件事：API 钱包确实授权给该主账户（`userRole`）、子账户确实挂在该主账户名下、授权未过期（`extraAgents` / `webData2`）。任何一项不能确认都不保存。私钥只写入数据目录下 600 权限的 `hyperliquid-account.json`（原子改名写入），接口与页面只回显掩码地址、授权到期时间和状态，不回显私钥；日志、错误与事件里不出现私钥。地址在页面视图和日志里打码；执行器 `accounts` 表与账户绑定事件按账户键记完整地址，与其他场所相同。API 钱包不能提币，建议用独立子账户，与 DEX 价差模块的 Entropy 账户分开。
- **可交易合约**：
  - 加密：主盘 USDC 永续，合约名与标的同名（`BTC`、`ETH`…），未下架。`kPEPE` 这类千倍合约名不是大写标的，天然排除。
  - 股票 / ETF：只接受 `src/vendor/perpetual-equities.mjs` 已核对 1:1 的 HIP-3 合约。当前目录里只有 Entropy `io:` 盘（AAPL、CRCL、DRAM、EWY、GOOGL、GPRO、INTC、IONQ、META、MU、NBIS、NVDA、SNDK、XIAOMI）。标的是已知股票代码而目录里没有对应 HIP-3 合约时，Hyperliquid 腿不可用，不会退到主盘同名加密合约。HIP-3 盘须以 USDC 作保证金，否则合约核验不通过。
- **下单**：Hyperliquid 没有市价单。首腿（IOC 限价，价格界限来自预览）原样发出；对冲腿（市价）换成「对手价外加 5% 保护」的 IOC 限价单。价格按 Hyperliquid 规则取整（最多 5 位有效数字、小数不超过 `6 − szDecimals` 位，整数恒可）；合约目录给执行器的价格步长按「标记价 × 1.25」所在的量级算，价格上穿一个量级时步长仍合法。每笔请求带 `expiresAfter`（发出后 30 秒），过期后交易所不再受理；执行器按 45 秒的请求有效期判断「未送达」。本机时钟须有 NTP 同步（误差在 15 秒内）。
- **详情、资金费、持仓资产**：双边标的详情读 `l2Book` 深度与 `metaAndAssetCtxs` 的标记价、预言机价和每小时资金费；「相关套利仓位」「执行账户资产」读 `clearinghouseState`（主盘与已核对的 HIP-3 盘），权益按 USDC 分列，与 USDT 腿配对时标 `跨币结算`。

### 影响面

- 资金：新增一个可下真实订单的场所。Hyperliquid 腿的仓位、保证金在用户自己的 Hyperliquid 账户里，本服务不划转资金、不改杠杆和保证金模式。
- 凭据：新增一份服务端私有文件 `hyperliquid-account.json`。只有执行进程读写；从磁盘删除该文件即吊销，连接器每次读写前都核对文件身份（L207），文件不在或被换过就停用并清空内存里的私钥。
- 唯一写者：Hyperliquid 账户登记在执行器 `accounts` 表（`venue = 'hyperliquid'`），与 Variational 相同走 `registerAccount` / `unregisterAccount`；账户有未结束任务时拒绝更换或移除。不新增表、不改库结构。
- 共享代码：`Venue` 联合类型加一项；签名与 msgpack 编码从 `src/varlighter/hyperliquid.ts` 挪到 `src/live/hyperliquid-signing.ts`（执行面不得依赖 `src/varlighter/`），原文件改为转出，DEX 价差的签名行为不变（对拍向量不动）。keccak256 与 secp256k1 原语（`addressOf`、`signDigest`、`recoverDigestAddress`）从 `src/aster/eip712.ts` 挪到 0 层的 `src/core/secp256k1.ts`，`src/live/` 才能引用而不违反分层（`test/architecture.test.ts`）；`src/aster/eip712.ts` 保留 Aster 专用摘要并转出这些原语，既有调用方不变。
- 原有四所的下单、查单、撤单路径不改。

### 失败与回滚

- 发送前失败（凭据不可用、合约核验失败、盘口读不到、价格不合规则）一律 `not-sent`，不发单。
- 交易所明确拒绝（应答 `status: err`、单笔 `error`、HTTP 400/422/429）记 `rejected`；IOC「无法立即成交」同属此类，零成交。
- 超时、断线、5xx、读不懂的应答记 `uncertain`，不重发；执行器沿原客户订单号（`cloid`）查单。
- 查单：`orderStatus` 答 `unknownOid` 才算「查无」，仍须过了请求有效期并累计多次才判未送达（L039、L212）。成交量取「委托量 − 剩余量」并与 `userFillsByTime` 里该订单号的成交合计核对，两者不一致、成交页满额或读取失败时按读取失败处理，不采信任何一边（L093）。成交均价由逐笔成交按整数最小单位加权。
- 部分成交的 IOC 应答不直接采信，按「已受理」落库后走查单确认。
- **回滚到 `v0.204.0`**（更早版本同理）：旧版 `parseBinding` 不认 `hyperliquid`，库里留着该场所的账户或任务时旧版读到会报错。回退前必须：停止所有含 Hyperliquid 的自动规则；在任务进度与 Hyperliquid 上核实并结清在途单和两腿持仓；在页面移除 Hyperliquid 账户（移除后 `accounts` 表不再有该行）。然后在系统更新里切回 `v0.204.0`，保留数据目录。`hyperliquid-account.json` 旧版不读，可留可删。回退预览（[update.md](update.md)）的判定：`hyperliquid-account.json` 还在，或执行器 `accounts` 表仍有 Hyperliquid 账户行（文件可能是在账户正忙时被直接删掉的），给阻断项；两者都没有才报兼容；读账户行失败时一律给「无法确认」并指向页面人工核对。
- **已知限制**：主盘加密合约按「合约名与标的同名」认定与对手所 1:1，没有跨所身份或标记价偏离核对，与原有四所的同名假设相同。新标的首次配对前先在双边标的详情里对一眼两所的标记价。
- **手工替换账户文件**：账户有未结束任务时不要手工替换或删除文件——连接器要求内存里的凭据版本与执行器登记的一致，登记在账户正忙时会被拒，Hyperliquid 腿随即不可查单、不可下单，在途任务只能转人工。账户空闲时：启动读到的文件版本低于执行器登记过的版本，或运行中发现文件被换成另一份（内容不同，或删除后再放回）时，凭据版本抬到已见过和已登记的版本之上；运行中被换成内容相同、版本号更低的旧备份时内存版本不降；内容相同而版本号更高时内存跟上并重新登记。只要内存版本与文件里的版本不一致，就把内存版本按 600 权限、临时文件改名写回文件（启动后到进程拿到写入租约、完成账户同步之前不写文件），之后重启不再变化。写回失败时页面账户卡片提示「凭据版本尚未写回文件」，至多每 5 秒重试一次，持续失败请在页面重新保存。启动时读到同地址、同版本号但私钥不同的文件不会抬版本（内存里没有旧内容可比），请改用页面保存。

### 本次不做

- trade.xyz（`xyz:`）等其他 HIP-3 盘：未进已核对目录，重跑 `scripts/perpetual-equities.mjs` 核对后才放开。
- 自动划转、杠杆与保证金模式设置、主盘与 HIP-3 盘之间的资金调拨、`dexAbstraction` 开关。
- 挂单（GTC / 只挂单）与本地追价；只发 IOC。
- WebSocket 下单与盘口推送；Hyperliquid 腿的盘口按需走 REST。
- 测试网。
- 真实账户实测：全部结论来自替身交易所，登记在 [live-results.md](live-results.md) 待实测。
- 行情监控「合约价差机会」带入原生跨所的入口：仍只认原有场所，未加 Hyperliquid。

### 实际做法与验证

- 代码位置：连接器 `src/live/hyperliquid.ts`（下单、查单、撤单、账户与持仓）、合约与盘口 `src/live/hyperliquid-market.ts`、账户文件 `src/live/hyperliquid-account.ts`、签名 `src/live/hyperliquid-signing.ts`；页面 `web/src/NativeHyperliquidAccount.tsx` 与 `web/src/native-hyperliquid.ts`；接口 `GET/POST /api/native-spread/hl-account`、`POST /api/native-spread/hl-account/remove`（会话与 CSRF 保护，只读令牌不可访问）。
- 客户订单号：执行器的 `pa1-<24 位十六进制>-<腿>[r<n>]` 一一映射为 Hyperliquid 的 16 字节 `cloid`（`0xa1…`），查单与撤单都按它定位。
- 测试：`test/live-hyperliquid.test.ts`（替身 `/info` 与 `/exchange`，覆盖下单各应答分类、未送达、查单核对、撤单、授权核对与账户文件；账户文件 3 项依赖 POSIX 权限位，Windows 跳过，只在 CI 执行）、`test/native-spread-hyperliquid.test.ts`（合约映射、详情、资金费、账户接口鉴权）、`web/test/native-hyperliquid.test.mjs`、`web/test/native-spread-form.test.mjs`。
- 浏览器（`node scripts/dev-var-screener.ts --port 4735` 替身，1280 与 390 宽度）：账户卡片展开、格式不合提示、授权被拒提示、保存成功后场所由「未绑定」变为可选且已绑定账户数加一、到期前提醒、移除确认框与移除后恢复未配置；`#/native-spread/BTCUSDT/binance/hyperliquid` 与 `#/native-spread/ETHUSDT/hyperliquid/variational` 直开能带入两腿；两个宽度下整页无横向溢出，控制台只有替身未提供的 `/api/update`、`/api/host`、`/api/read-token` 404。替身筛选数据里没有 Hyperliquid 外所费率行，筛选页到 Hyperliquid 的跳转方向由 `web/test/native-spread-form.test.mjs` 覆盖。

## Bitget 统一账户空仓复核（R3，回滚 v0.379.1）

- 原生跨所与总览遇到 Bitget UTA [当前仓位](https://www.bitget.com/zh-CN/docs/catalog/trading/position-management) 成功返回空对象或仅含 `list: null` 的对象时，向同一账户补查一次[账户资产](https://www.bitget.com/legacy-docs/uta/account/Get-Account)。只有新回报明确给出零持仓价值、零初始和维持保证金，且浮动盈亏无反证时才显示空仓。正常列表不增加请求，权益仍按 USDT 展示，缺失的保证金比例不补零。
- 改动限于 `src/live/bitget.ts` 的读取与校时辅助逻辑、原生全账户查询和 `test/live-bitget.test.ts`。复核沿用同一次读取的取消信号和起始时间，按实际校时往返分别核对两份回报时间。资产时间不得早于持仓时间，空仓回报须晚于同一 UID 和凭据版本已见的非空持仓。此快照还供手动标记清理、海力士关联持仓和风险汇总使用，故缺少证据、出现矛盾、绑定变化或请求失败时继续报错，保留旧持仓及原时间。
- 空仓复核将交易所时间顺序与经过时长分开核对。用校时采样和单调耗时确定交易所时间范围，非空持仓时间超前时保留可信的较晚时间，下次签名重新校时。若读取期间系统时间跳变、来源时间缺失或明显失真，保留已知时间下界，自收到实仓起用单调时钟隔离 30 秒。隔离期间发起的查询不能用于确认空仓，过期后须重新取得两份有效回报。
- 经典账户、指定标的查询、交易前核仓、四腿策略与委托恢复仍按原格式严格读取。未更改交易权限、锁、下单、存储或配置。需回滚时停新增并核清在途任务后退回 v0.379.1，空对象将恢复报错。

## Bitget 统一账户支持（R3，回滚 v0.376.0）

- 交易账户页核实并保存时自动识别经典或统一账户（UTA），显示核实的账户类型。保持 USDT 合约单向、全仓和现有可交易合约范围。
- 改动 `src/live/bitget-account.ts`、`bitget-uta.ts`、`bitget.ts`、交易账户页面及对应测试。仅保存核实允许根据经典接口明确的 40085 转查 V3。账户文件记录核实结果，旧文件按经典读取。UTA 依据 [Bitget 账户设置](https://www.bitget.com/docs/catalog/account/account-settings) 的 `uta_mgt`、`uta_trade`、读写类型、白名单、UID 和 `one_way_mode` 核实，U 本位下单固定 `crossed`。余额以 `usdtEquity` 汇总，USDT 币种明细独立展示。版本变化使旧绑定失效，UID、锁和执行器原号不变。四腿接线见 [除息套利](exdiv-arb.md)。
- UID、权限、IP、持仓模式或保证金模式不符时拒绝相应操作。查单、成交或分页不完整时保留待核，写入不跨版本重试。回滚前停止新增、核清原单和残腿，移除 UTA 绑定再退回 v0.376.0。
- 不自动改交易所设置、不开通双向或逐仓执行、不更改资产页只读账户、执行器或数据库结构。

## Aster 与 Bitget 场所（`v0.207.0`，R3）

原生跨所新增两个可下单场所：Aster（场所标识 `aster`）与 Bitget（`bitget`），都是 USDT 结算的线性永续，可与其余场所任意一腿配对。接入方式与 Hyperliquid 相同：只进 `VENUES`，不进 `CEX_VENUES`，原油、海力士、金油模块看不到它们。

### 用户可见行为

- **账户录入**：原生跨所页新增「Aster 账户」与「Bitget 账户」卡片。
  - Aster 填交易账户地址（`user`）、API 钱包地址（`signer`）与 API 钱包私钥，走 Aster Pro API v3 的 EIP-712 签名。
  - Bitget 填 API Key、Secret 与 Passphrase（经典账户需要合约订单读写及持仓读取权限，UTA 需要交易读写与账户管理权限）。
  - 保存前向交易所核对凭据可用、账户可交易、持仓模式为单向。不能确认就不保存。
  - 密钥只写入数据目录下 600 权限的 `aster-account.json`、`bitget-account.json`，接口与页面只回显掩码与状态。
- **可交易合约**：USDT 线性永续里与标的 1:1 的加密合约，以及 `perpetual-equities.mjs` 已核对的股票 / ETF 合约。倍数合约、USD1 / USDC 计价合约、未核对的 RWA 合约不可交易。
- **下单**：首腿发 IOC 限价单，对冲腿发市价单（或带保护价的 IOC 限价），减仓带 reduce-only。不挂单、不追价。
- **机会表入口**：「合约价差机会」里一腿在 Aster 或 Bitget 的组合可以带入原生跨所。

### 影响面

- 资金：新增两个可下真实订单的场所。仓位与保证金留在用户自己的交易所账户，本服务不划转资金、不改杠杆和保证金模式。
- 凭据：新增两份服务端私有文件，只有执行进程读写；删除文件即吊销，连接器每次读写前核对文件身份（L207）。
- 唯一写者：账户登记在执行器 `accounts` 表（`venue = 'aster'` / `'bitget'`），有未结束任务时拒绝更换或移除。不新增表、不改库结构。
- 与现有 Aster 模块的隔离：原生跨所的 Aster 账户不得与 ASTER 配对、接针、拆单使用的账户或 API 钱包相同（拆单会撤掉同账户里不属于它的挂单，共用 API 钱包会争抢签名序号）。保存时拒绝重复；原生保存与接针配置都在首个异步等待前预占地址，双方检查活动与预占地址，直至写入和登记结束。v0.244.0 起配对与拆单已下线，配对的三个账户仍留在 `secrets.json` 并照旧计入这份互斥清单（[pair-removal.md](pair-removal.md)）。
- 共享代码：`Venue` 联合类型加两项；Aster 的签名与客户端从 `src/aster/` 挪到 `src/live/`（执行面分层要求），原文件转出，既有调用方不变。
- 原有场所的下单、查单、撤单路径不改。

### 失败与回滚

- 发送前失败一律 `not-sent`；交易所明确拒绝记 `rejected`；超时、断线、5xx、读不懂的应答记 `uncertain`，不重发，沿原客户订单号查单。
- 「查无」须过了请求有效期并累计多次才判未送达（L039、L212），成交量与成交明细不一致时按读取失败处理（L093）。
- **回滚到 `v0.206.1`（或 `v0.206.0`）**：旧版 `parseBinding` 不认这两个场所。回退前停止含 Aster / Bitget 的自动规则，核实并结清在途单和两腿持仓，在页面移除两个账户，再切回旧版并保留数据目录。回退预览在账户文件还在或 `accounts` 表仍有对应行时给阻断项。

### 本次不做

- 自动划转、杠杆与保证金模式设置。
- 挂单（GTC / 只挂单）与本地追价，WebSocket 下单与盘口推送。
- Bitget 和 Aster 双向持仓。
- 真实账户实测：结论来自替身交易所，登记在 [live-results.md](live-results.md) 待实测。
- 从工作台导入这两所的执行凭据；Var 标的筛选直接跳到 Aster / Bitget 组合。
### 实际做法（`v0.207.0`）

- **场所登记**（`src/contracts.ts`）：`VENUES` 加 `aster`、`bitget`，`ACCOUNT_MODES` 都是 `one-way`；新增 `VENUE_SETTLE_ASSET`，合约目录的结算币、详情的结算币与页面的跨币提醒都从它取。两所不进 `CEX_VENUES`，因此不走公共推送盘口（`pushed-books.ts` 返回空），自动规则对它们按非 CEX 场所节流逐次读 REST 盘口。
- **合约名**（`src/live/native-symbols.ts`）：Aster 是 `<标的>USDT`；Bitget 已核对的股票 / ETF 是 `<代码>STOCKUSDT`，其余 `<标的>USDT`。行情监控的 Bitget 普通加密合约行现在带 `assetClass: 'crypto'` 与身份来源，机会表带入时能通过 `checkNativeLeg`。
- **Aster**（`src/live/aster-signing.ts`、`aster-client.ts`、`aster-market.ts`、`aster-account.ts`、`aster.ts`）：
  - 签名与客户端从 `src/aster/` 原样下沉，`src/aster/eip712.ts`、`client.ts` 只转出，既有调用方不变。
  - 原生跨所用自己的客户端与权重预算（每分钟 600），不占 ASTER 配对的预算；账户与 API 钱包与配对、接针、拆单分开后 nonce 队列互不相干。
  - 保存时核对 `canTrade`、单向持仓、多资产模式关闭（读不到多资产状态时不阻止）；`user`、`signer` 与密钥文件里任何 ASTER 账户或接针页面凭据相同就回 409 `aster_account_reserved`，运行中发现冲突则停用该账户。原生账户从首次检查前到登记结束公开预占地址，接针也沿用自己的 `pendingAddresses`，双方读取未经冲突过滤的活动与预占地址，因此两个方向的核验、取锁和写盘交错都必有一方拒绝。
  - 只下 IOC 限价单或市价单（`positionSide: 'BOTH'`），客户订单号最长 36 位，请求有效期 120 秒；资金费周期取自 `fundingInfo`，没列出的合约报空，不按 8 小时猜。
- **Bitget**（`src/live/bitget-signing.ts`、`bitget-market.ts`、`bitget-account.ts`、`bitget.ts`）：
  - V2 经典合约、V3 统一账户接口，产品 `USDT-FUTURES`；HMAC-SHA256 签名，时间戳须在服务器时间 30 秒内，连接器按服务器时间校对后签名，请求有效期 40 秒。
  - 保存时读 API Key 信息：须有合约下单权限；带提现权限给警告不拒绝；`hedge_mode` 明确拒绝，经典接口明确返回 40085 时按统一账户重新核对 UID、IP、权限和持仓模式，读不出持仓模式按暂时无法核实处理。账户标识是 Bitget 的 `userId`。
  - 下单固定全仓、单向、IOC，不带 `tradeSide`；`clientOid` 是执行器订单号去掉短横线后的可逆映射（只含字母数字）。下单应答只当「已受理」，成交一律查单确认，均价取逐笔成交加权。股票 / ETF 除已核对合约名与 RWA 标记外，还要求目录 `baseCoin` 等于核对时的官方标的；持仓发现目录标的不符时按实际标的展示并保持不可执行。
  - 只有明确的查无错误码（V2 的 40109、43001，V3 的 25204）算查无；交易所答成功但内容为空按读取失败处理。HTTP 或信封 429 的写应答不能证明订单未执行，按 `uncertain` 核对。成交明细按 V2 的 `endId` / `idLessThan` 或 V3 的 `cursor` 最多读 20 页，恰好满页会再读一页确认结束，游标不前进、明细重复、后续页失败或超过上限都按读取失败；活动委托兼容 `state` / `status`，两字段同时存在却不一致时拒绝。
- **账户接口**（`src/native-spread/module-http.ts`）：`GET /api/native-spread/{aster,bitget}-account` 返回打码视图，`POST` 同路径保存，`POST …/remove` 移除；写请求须登录并带会话头，只读令牌一律 403。账户有未结束任务时更换或移除回 409 `account_busy`。
- **服务接线**（`src/service/main.ts`）：两个连接器进执行器的连接器表，启动时按账户文件登记或注销 `accounts` 行（`syncNativeVenueAccount`）；任一账户已配置即启用原生跨所。详情与资金费经 `venueMarkets` 读两所的盘口、标记价与资金费。
- **回退预览**（`src/service/rollback-rules.ts`）：`native-aster`、`native-bitget` 两条规则，口径同 `native-hyperliquid`。
- **页面**（`web/src/NativeVenueAccount.tsx`、`native-venue-account.ts`）：两张账户卡片共用一个表单组件，输入值只留在输入框里；下单表单选了未配置的 Aster / Bitget 时提示并给出展开按钮。Var 标的筛选到原生跨所的跳转仍只到 CEX 与 Hyperliquid。
- **测试**：`test/live-aster.test.ts`、`test/live-bitget.test.ts`（替身交易所：签名、合约核验、下单各应答分类、未送达、查单、100/101 笔成交分页与分页上限、撤单、账户核对与账户文件；依赖 POSIX 权限位的账户文件用例 Windows 跳过，只在 CI 执行）、`test/aster-wick-setup.test.ts`（原生账户与接针双向保存交错）、`test/native-spread-venues.test.ts`（合约名、详情、资金费、账户接口鉴权、模拟场所走单）、`test/rollback-preview.test.ts`、`web/test/native-venue-account.test.mjs`。

## Gate、Lighter、Lighter RH 与 Hyperliquid XYZ 场所（`v0.268.0`，R3）

原生跨所新增 4 个可下单场所：Gate（`gate`，USDT 结算）、Lighter 主网（`lighter`，USDC 结算）、Lighter RH（`rh-lighter`，USDG 结算）与 Hyperliquid XYZ（`hl-xyz`，trade.xyz HIP-3 盘，USDC 结算），可与其余 7 所任意一腿配对；同步放开行情监控「合约价差机会表」对非 USDT 场所（Hyperliquid、Lighter、Lighter RH）与 Gate 的一键带入，并扩充 Var 标的筛选「跨所」对手场所清单。四所均只进 `VENUES`、不进 `CEX_VENUES`，原油、海力士、金油模块看不到它们。

### 用户可见行为

- **账户录入**：原生跨所页新增 4 张账户卡片，各自保存于数据目录下 `0600` 权限独立文件（`gate-account.json`、`lighter-account.json`、`rh-lighter-account.json`、`hl-xyz-account.json`），页面与接口只回显掩码标识与状态：
  - **Gate**：API Key + Secret，经典 USDT 永续单向持仓账户；保存前核对鉴权、单向持仓（拒绝双向 `in_dual_mode` 与统一账户），并严格互斥「CEX 接针」已配置的 Gate 账户（UID 或 API Key 任一冲突即返回 409 `gate_account_reserved`）。
  - **Lighter 主网（`lighter`，chainId 304）与 Lighter RH（`rh-lighter`，chainId 466324）**：主网/RH 各自独立的 `accountIndex`、`apiKeyIndex`（4..254，RH 另排除 157）与 80 位十六进制 API 私钥；保存前校验 WASM 签名器就绪、私钥可签鉴权令牌、账户存在且 API 公钥有效。页面强提示使用与「DEX 价差」不同的独立子账户（不做跨服务拦截）。
  - **Hyperliquid XYZ（`hl-xyz`）**：独立子账户（交易账户地址、可选主账户地址、API 钱包私钥），保存前核对 `userRole`、子账户归属、授权未过期与 `xyz` 盘可用，且与「除息套利」的 Hyperliquid signer 及现有原生 `hyperliquid` 账户互斥，避免共用钱包争抢 nonce。
- **可交易合约**：
  - **Gate**：1:1 加密 USDT 线性永续（排除 `1000*` 倍数合约、`EDGE_USDT` 等同名异标、盘前与下架）与 `perpetual-equities.mjs` 已核对 1:1 股票/ETF（`<代码>_USDT`）。
  - **Lighter / Lighter RH**：1:1 加密永续（`funding_premium_multiplier === 100`，排除主网 `AI` 与倍数合约）与已核对 1:1 股票/ETF（`funding_premium_multiplier === 50 && multiplier === 1 && quote_multiplier === 1`，排除 Pre-IPO）。
  - **Hyperliquid XYZ**：仅放行 `perpetual-equities.mjs` 已核对 1:1 的 `xyz:` USDC 抵押（`collateralToken === 0`）股票/ETF 永续（合约名 `xyz:<代码>`），不与主盘加密或 `io:` Entropy 混淆。
- **下单与撤单语义**：
  - **Gate**：首腿 IOC 限价、对冲腿市价（`price: '0', tif: 'ioc'`），按 `quanto_multiplier` 整数张数换算；客户订单号压缩为可逆 `t-a1<16-char-b64url><leg>[r<n>]`（≤25 字节，符合 Gate 28 字节上限），支持查单与撤单。
  - **Lighter / Lighter RH**：使用下沉至 `src/core/lighter-signer.ts` 的 WASM 签名器签发 IOC 滑点保护市价单（`orderType: 1, timeInForce: 0, orderExpiry: 0`，`capabilities.cancelable = false`）；`ClientOrderIndex` 采用确定性 48-bit 哈希映射并在查单时交叉核验市场、方向与数量；签名有效期约 10 分钟，`requestValidityMs` 固定为 11 分钟。
  - **Hyperliquid XYZ**：复用 Hyperliquid EIP-712 / msgpack 签名与 IOC 限价（对冲腿对手价外加 5% 保护），目标 DEX 固定为 `xyz`。
- **三结算币账本与机会表入口**：
  - 结算币种与持仓/余额汇总扩展为 `USDT` / `USDC` / `USDG`（以及账户级 `USD`）；任意两腿结算币不同均标注 `跨币结算`。
  - 行情监控「合约价差机会表」一键带入按 `VENUE_SETTLE_ASSET` 核验各场所实际结算币，放行 Hyperliquid（主盘 + `entropy`）、Gate、Lighter、Lighter RH；Var 标的筛选对手所扩充支持 Gate、Bitget、Aster、Lighter、Lighter RH。

### 影响面

- **资金**：新增 4 个真实资金可下单场所；本服务不自动划转资金、不修改杠杆或保证金模式。
- **凭据**：新增 4 份服务端 `0600` 私有账户文件，均按 L207 每次读写前核对文件身份，删除文件即吊销；私钥/Secret 不进日志、错误文案、接口响应或前端包。
- **唯一写者**：4 所账户登记在执行器 `accounts` 表（`venue` 为 `gate` / `lighter` / `rh-lighter` / `hl-xyz`），有未结束任务时拒绝更换或移除；不新增表、不改 SQLite 表结构。
- **分层与打包指纹**：Lighter WASM 签名器下沉至 Layer 0（`src/core/lighter-signer.ts` 与 `src/core/lighter-signer/`），`src/varlighter/lighter-signer.ts` 保留纯转出；`deploy/component-digests.mjs` 将签名器文件同时计入 `executor` 与 `dex` 指纹，仍严禁执行面导入任何 `src/varlighter/*`。
- **既有 7 所下单/查单/撤单路径不改**（`hyperliquid` 仅抽离共用辅助供 `hl-xyz` 复用，原有主盘与 `io:` 行为不变）。

### 失败与回滚

- 发送前失败一律 `not-sent`；交易所明确拒绝记 `rejected`；超时、断线、5xx、429 写应答或不可解析应答记 `uncertain`，不重发，沿原客户订单号查单；查无须过请求有效期并累计确认（L039、L212），成交明细与订单状态冲突按 `read-failed` 处理（L093）。
- **回滚到 `v0.267.1`**：旧版 `parseBinding` 不认 `gate`、`lighter`、`rh-lighter`、`hl-xyz`。回退前必须停止所有含这 4 所的自动规则，在任务进度与交易所核实结清在途单与持仓，并在页面移除对应账户，再切回 `v0.267.1`（保留数据目录与主库）。`src/service/rollback-rules.ts` 新增 `native-gate`、`native-lighter`、`native-rh-lighter`、`native-hl-xyz` 四条阻断规则：账户文件存在或 `accounts` 表仍有行即阻断回退。

### 本次不做

- 自动划转、杠杆/保证金模式修改、挂单（GTC/Post-Only）与本地追价、WebSocket 下单或推送盘口进执行器。
- Gate 统一账户（Unified Account）与双向持仓；与「CEX 接针」复用同一 Gate 账户。
- 跨进程拦截「DEX 价差」服务的 Lighter / RH 账户（仅在页面强提示独立子账户）。
- 真实账户实盘验证（结论来自替身交易所，登记在 [live-results.md](live-results.md) 待实测）。

### 待改与新增文件清单

- **地基与签名器**：`src/core/lighter-signer.ts`、`src/core/lighter-signer/SHA256SUMS`、`src/varlighter/lighter-signer.ts`、`scripts/build-lighter-signer.sh`、`deploy/package.sh`、`deploy/component-digests.mjs`、`.gitignore`、`.github/actions/setup/action.yml`、`.github/workflows/{ci,release}.yml`、`test/architecture-graph.ts`、`scripts/perpetual-equities.mjs`、`src/vendor/perpetual-equities.mjs`、`src/vendor/perpetual-additional-exchanges.mjs`、`src/contracts.ts`、`src/connector.ts`、`src/dual-leg/{native-portfolio,pushed-books}.ts`、`src/sim-venue.ts`、`src/live/native-symbols.ts`。
- **连接器与账户**：`src/live/gate-{market,account}.ts`、`src/live/gate.ts`、`src/live/lighter-{market,account}.ts`、`src/live/lighter.ts`、`src/live/hyperliquid-{market,account}.ts`、`src/live/hyperliquid.ts`。
- **业务接线与回滚**：`src/native-spread/{details,funding,module-http,module}.ts`、`src/service/{main,rollback-rules,rollback-preview}.ts`。
- **前端与替身**：`web/src/{native-venue-account,NativeVenueAccount,native-hyperliquid,NativeHyperliquidAccount,native-spread-form,NativeSpreadPage}.ts(x)`、`scripts/dev-var-screener.ts`。
- **测试与文档**：`test/live-{gate,lighter,hyperliquid}.test.ts`、`test/native-spread-{venues,hyperliquid}.test.ts`、`test/rollback-preview.test.ts`、`web/test/native-*.test.mjs`、`scripts/test.ts`、`docs/{native-spread,update,live-results}.md`、`README.md`。

## 独立「交易账户」模块与 OKX 页面账户配置（`v0.269.0`，R3）

把原本堆在原生跨所页顶部的 8 张账户配置卡片独立收拢为侧栏「交易中心 → 交易账户」（`#/native-accounts`）模块，并新增 **OKX 下单账户**页面录入；原生跨所页顶部精简为已绑定账户概览条与「管理交易账户」快捷入口。

### 用户可见行为

- **独立「交易账户」模块（`#/native-accounts`、可选聚焦 `#/native-accounts/<venue>`）**：
  - 归属左侧导航「交易中心」工作区，排在「原生跨所套利」之后，始终可见（首次未配置任何账户时也能直接进入配置）。
  - 统一展示全部 11 个原生跨所场所，分为「CEX 执行账户」（Binance、Bybit、OKX）与「外部永续与链上场所」（Variational、Hyperliquid、Aster、Bitget、Gate、Lighter、Lighter RH、Hyperliquid XYZ）两组。
  - **OKX 页面账户**：未由 `config.json` 的 `oil` 静态托管时，可在页面填写 API Key、Secret、Passphrase 与保证金模式（全仓 `cross` 默认 / 逐仓 `isolated`）；保存前向 OKX `/api/v5/account/config` 实时核验 UID、权限（仅允许读取与交易，拒绝提现权限）、账户模式（`acctLv` 为 2 或 3，`posMode` 为单向或双向）与 IP 白名单，通过后以 `0600` 权限原子写入 `<data>/okx-account.json` 并立即注册到执行器，无需重启服务。
  - **静态 CEX 托管保护**：若 `config.json` 的 `oil` 已配置 OKX（含 `oil` 在 `disabledModules` 中暂时关闭的情况），OKX 卡片显示为只读托管状态（展示掩码 UID、保证金模式与所属模块），页面与 `POST /api/native-spread/okx-account` / `/remove` 返回 `409 okx_managed_by_oil`，避免与原油、海力士、金油共用账户冲突。Binance 与 Bybit 展示当前工作台导入/执行配置的只读托管状态，未绑定时提供直达 `#/settings` 的入口。
  - **原生跨所页精简**：`#/native-spread` 顶部移除 8 张厚重配置卡片和 8 路常驻 10 秒轮询，改为简洁的已绑定场所状态条与「管理交易账户」跳转按钮；下单面板选中未绑定场所时提示并直达 `#/native-accounts/<venue>` 自动展开对应卡片。

### 影响面

- **凭据与鉴权**：新增服务端私有文件 `<data>/okx-account.json`（`0600`、原子改名写盘、基于 `createVenueAccountStore` 每次读写前执行 L207 文件身份核对，删文件即吊销）；`apiSecret` 与 `passphrase` 仅存磁盘与内存签名路径，不进入接口视图、日志、错误文案或前端包；`/api/native-spread/okx-account` 写与删接口严格要求登录会话与 `x-pa-executor` 头，只读令牌一律 `403`；新增只读接口 `GET /api/native-spread/cex-accounts` 仅返回 Binance/Bybit/OKX 的掩码 UID 与托管状态。
- **执行器与唯一写者**：不修改 SQLite 表结构；仅在 `!okxManagedByOil` 时挂载动态 `okxConnector`（避免与 `oil.connectors` 触发 `duplicate_connector`），并为 `createOkxConnector` 增加可选 `available?: () => boolean` 钩子以在删文件后立即停用；若存在 `marketClient`，动态 `okxConnector` 同样复用 `useMarketBooks`；`syncNativeVenueAccount` 扩展透传 `accountMode`（OKX 使用 `'cross' | 'isolated'`，其余场所沿用 `'one-way'`）；`startWired` 将 `okxAccount` 纳入 `enableNativeSpreads` 判定，与既有页面录入场所口径一致（生产默认开启 `varScreener` 时首次保存 OKX 免重启即用）。
- **不改变既有交易路径**：`oil`、`hynix`、`goldoil` 与已有 8 所下单、查单、撤单及原有 `/api/native-spread/*-account` 接口路径不变。

### 失败与回滚

- **失败行为**：OKX 明确拒绝（密钥/签名/口令无效、权限不符、未绑 IP、账户级别或持仓模式不符）返回 400/422 不落盘；网络超时、5xx 或 429 返回 503「暂时无法核实」不落盘；切换保证金模式、换 Key 或移除时若执行器 `locks` 存在未结束任务锁，返回 `409 account_busy`；已由 `config.oil` 托管时写/删返回 `409 okx_managed_by_oil`。
- **回滚到 `v0.268.0`**：旧版不读取 `okx-account.json`，若未在 `config.oil` 中配置 OKX 则无 OKX 连接器。回退前先停止所有含 OKX 的原生自动规则，在任务进度与 OKX 上核实并结清在途单和两腿持仓，在「交易账户」页移除页面配置的 OKX 账户（通过工作台导入/原油配置托管的 OKX 账户不受影响，无需移除），再切回 `v0.268.0` 并保留数据目录。`src/service/rollback-rules.ts` 新增 `native-okx-account` 阻断规则：仅当 `okx-account.json` 存在或非 `oil` 托管下 `accounts` 表仍有 OKX 账户行时阻断，不误拦 `config.oil` 托管用户。

### 待改与新增文件清单

- **后端**：`src/live/okx-account.ts`（新增）、`src/live/okx.ts`、`src/native-spread/{module-http,module}.ts`、`src/service/{main,rollback-rules,rollback-preview}.ts`。
- **前端与替身**：`web/src/NativeAccountsPage.tsx`（新增）、`web/src/{native-venue-account,NativeVenueAccount,NativeSpreadPage,route-parse,workspace-nav,App,styles}.ts(x|css)`、`scripts/dev-var-screener.ts`。
- **测试与文档**：`test/live-okx-account.test.ts`（新增）、`test/{native-spread-venues,workspace-nav,rollback-preview}.test.ts`、`web/test/native-venue-account.test.mjs`、`scripts/test.ts`、`docs/{native-spread,frontend}.md`、`README.md`。

## 原生跨所规则、详情与资金费审计加固（R3，基线 `v0.326.1`）

- **用户可见行为**：
  - 原生详情页 OKX 持仓按已核验 `contractSize` 换算为基础币数量（面值未确认时置 `null` 并提示告警），并通过 `positionStatus`（`ok` / `unbound` / `unavailable` / `error`）与 `formatNativeLegPosition` 严格区分正常空仓 `0` 与 `读取失败`，避免读取异常误显 `0`。
  - 交易账户卡片（`NativeVenueAccount.tsx`）仅将非 408 的 4xx 且带错误码视为明确拒收，5xx / 408 / 无错误码统一置 `needsReload=true` 要求刷新复核。
  - 原生非分时规则不再豁免 `native_non_ioc`，统一转人工 `review`；非 CEX 规则在 `holding` 等待平仓时对墙钟回拨免疫（结合单调钟且仅在 `elapsed >= 0` 节流，终结/复核/关闭时清理 `lastVarPollAt`）。
  - 资金费接口 `binanceInterval()` 的共享 `/fapi/v1/fundingInfo` 下载改用独立超时并按调用方 `signal` 竞速，单请求中止或超时不再写入 30 秒空表负缓存。
- **影响面与改动文件**：`src/native-spread/{rules,details,funding}.ts`、`web/src/native-spread/{NativeSpreadDetails.tsx,native-spread-form.ts,NativeVenueAccount.tsx,native-venue-account.ts}` 及对应单测。零 SQLite 表结构变更。
- **失败路径与回滚版本**：OKX 合约面值缺失、账户读取失败、连接器不可用与非 4xx 账户写操作均 fail-closed 提示；无持久化迁移，可直接回滚至 `v0.326.1`（`3729d78e`）。
- **范围外事项**：不改动服务层路由装配、其他策略模块及浏览器端外部 API 契约。

## 2026-12 活动规则账户归属保护、同 UID 轮换与读路径加速（R3，回滚版本 `v0.392.2`）

- **用户可见行为**：
  - 当 `native_spread_rules` 存在未结束规则（`ended = 0`，含 `holding` / `waiting` / `review` 阶段合约锁已释放）时，移除该场所账户或切换至不同 UID / 账户模式将被拦截并返回 `409 account_busy`，防止活动规则持仓失去 L205 隔离与 ADL 基线保护。
  - 在无在途合约锁（`locks`）时，允许同一 `(venue, environment, accountId, accountMode)` 进行同 UID API Key / 会话轮换（`credentialVersion` 单调递增），规则后续分批与自动平仓采纳新凭据版本而不误抛 `native_binding` 卡入 `review`。
  - 平台 L205 与本地 L205 读取器优先按 `rule.principals[].accountKey` 锁定规则实际持仓账户，ADL 巡检亦保留并纳管活动规则持仓对的基线。
  - **零迁移读路径与公开盘口单飞微缓存（R2，Perf #7a / #8a）**：`nativeStateView()` 直接复用 `executor.recentJobs(20, 'native')`（内存增量 `JobHistory` + 活跃/持锁任务合并）消除三路临时 B-Tree 排序；`JobHistory` 与 `summary-modules.ts` `oilJobCounts`、`adl-guard.ts` 的 `operations.remoteId` 与近期完结任务检查均采用内存 `rowid` 水位增量索引（零 `executor-live.sqlite` 迁移）；`details.ts` 仅对无私密数据的公开行情/盘口拉取层按 `(venue, symbol)` 增加 singleflight 与 `300 ms` 微缓存（单请求中止互不污染，失败不负缓存），各请求 `quantity` 在本地逐档精确计算 VWAP，`nativePreview` 与实盘下单继续直连实时盘口。
- **影响面与待改文件**：`src/service/{native-accounts-assembly,l205-wiring,local-l205,summary-modules}.ts`、`src/live/venue-account-store.ts`、`src/legs/{executor,job-history}.ts`、`src/native-spread/{rules,adl-guard,executor-runtime,details}.ts` 及 `test/{native-*,l205-*,executor*}.test.ts`。零 `executor-live.sqlite` 表结构迁移。
- **失败路径与回滚版本**：`native_spread_rules` 记录损坏或缺少标识时按 L205 fail-closed 阻断换绑/删号与跨模块同账户开仓；凭据版本回退、跨 UID 换绑或在途锁占用均返回 409；零 schema 变更，可无损回滚至 `v0.392.2`（兼容 `v0.392.1` / `v0.391.2`）。
- **范围外事项**：不修改 `src/store.ts`、前端 `web/src/*` 及 `scripts/test.ts`。
