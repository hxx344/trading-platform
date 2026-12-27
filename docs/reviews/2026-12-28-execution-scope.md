# 2026-12-28 交易执行、账户与恢复专项

此记录从初查版本开始，文件位置按当时源码标注。提交号指向本批交付历史。最终基线、回滚版本 `v0.401.0`、跨批复核和平台验收见[总记录](2026-12-28-platform-wide.md)。

基线 `018fd29b`（`v0.396.0`）。资金链路按 R3 处理，固定提交和独立审查由总审查记录关联。此处为作者核查，不能替代隔离复审。Windows 原生 Node.js v24.22.1，临时 SQLite、受控时钟和替身交易所。未使用真实账户、凭据、网络交易、探针或服务器。页面路径记录源码追踪，浏览器验收另列。

## 覆盖清单

| 链路 | 入口、验证、写入、可见结果与恢复 | 状态 |
| --- | --- | --- |
| 公共双腿、四腿与人工追价 | `web/src/dual-leg/{trading-shared,order-confirm}` → `src/http-execution.ts` 的 `/api/preview`、`/api/confirm`、`/api/four-leg/*`、`/api/jobs/*`。会话、原号摘要、代次、账户与合约锁由 `src/legs/{acceptance,command-receipts}.ts` 约束。预览消费、任务、锁、事件与回执同事务。按 `order-placement.ts` 落意图和发送标志，再依 `order-reconciliation.ts` 核原号。任务详情读累计成交、锁和待核状态。重启接管不重发首腿，按已确认成交缺口补对冲，未决交人工。 | E1 已修，首审 E7 已修，增量复核见总记录 |
| 交易所连接器 | `src/live` 的 Binance、Aster、Bybit、OKX、Gate、Bitget 经典与 UTA、Hyperliquid 和 Lighter。按客户号或已知原交易所编号查询，核对标的、方向、累计量、分页和有效错误码。Variational 无客户号，不走自动查无分支，依受理编号、别名与成交争议证据推进。 | E2、E3 已修，Linux 专项待 CI |
| UID、L205、跨模块归属 | 交易页和规则的账户选择经账户绑定后，`src/service/{local-l205,l205-wiring,l205-arbiter}.ts` 解析场所、账户、标的和规则占用。`readExecutorQuotas` 联查任务与锁，包含带锁的人工处置任务。调平、执行和规则交接按归属及未决保护，重启从库重读。 | 已核查，定向 A |
| 原油 | `dual-leg/OilPage`、`oil-form`、`OilRules` → `src/oil/module-http.ts` 的市场、规则与公共预览确认。核对双侧方向、合约乘数和整步切片，`rules.ts`、`rule-live.ts` 驱动，任务落库并回显。另核 `pnl.ts` 资金费、已实现账本、采样窗口和 `OilPnl`。 | 已核查，定向 A，平台限制见下 |
| 海力士 | `HynixPage`、`HynixBalance` → `src/hynix/module-http.ts` 市场、状态、调平设置与公共交易。核对 `market.ts` 其他模块同标的方向、`sizing.ts` 十倍换股相对溢价、按名义匹配、规则重启及调平减仓交接。 | 已核查，定向 A、独立算例 |
| 金油 | `GoldOilPage`、`goldoil-form` → `src/goldoil/module-http.ts` 报价与公共预览。核对金价除以油价、非正分母、合约步长。`held.ts` 按历史任务与方向累加，未决标的单列。 | 已核查，定向 A、独立算例 |
| 原生跨所与 ADL | `NativeSpreadPage`、`native-spread-form` → `src/native-spread/{module-http,execution-module,order-policy}.ts`。核对 IOC、FOK、GTX、触发价带、盘口深度和时钟、梯度与定时规则，复用执行器任务与明细。`adl-guard.ts:1031–1060` 先查完其他原号，耗尽重试后现读对侧账户交人工。 | 已核查，定向 B，旧版接管需 CI |
| CrossEx | `CrossExPage`、`crossex-form` 和 `crossex-write` → `src/crossex/module.ts` 预览、调平、执行、状态和历史。核对 `pricing.ts` 联合步长，`portfolio-risk.ts` 跨组合占用，Maker、RPI 增量对冲与 WS 乱序。账本记录原号、剩余和未决。`execution.ts:606–651` 人工归档须两次核无、同 UID 空仓、间隔和提交时效，不续发原任务。 | 已核查，定向 B |
| 除息双组与四腿 | `use-exdiv-arb`、`use-bitget-koru` → `src/exdiv-arb/http.ts` 请求号与命令。核对单组、跨组、经典与 UTA、四腿共同步长、深度和资金预算。订单逐笔量费与累计对账，按原号核查，未决保留 UID 占用并可人工修复。 | E6、E8、E13 已修，定向 B、C、D、E |
| DEX 与 Var/Lighter | `VarLighterPage`、Maker 表单和账户明细 → `src/dex/{http,protocol}.ts` 版本化命令与状态 → `src/varlighter/engine.ts` 行情、模拟与实盘分流。核对双腿、剥头皮、分片、单与双 Maker。订单及进度先落库，按原号核量，撤单不明进入待核。双 Maker 查无另核挂单、原单成交窗和分片实仓，接管保留未决与人工状态。 | E4、E5、E9–E12、E14–E23 已修，定向 B、C、D、E、F、G、H。E24–E34 见总记录 |

## E1 · P0 · 查无后采信无效账户现场

- 基线 `src/legs/executor.ts:1605–1618,2143–2171`。普通单查无按应答时刻计数，收到空仓就判空，未核快照相对查单的先后、时效和持仓模式。追价人工确认虽检查时效，也未核持仓模式。
- 替身买入 1 桶 CL，成交已生效，回执丢失。第 121、126 秒查单暂时返回空，账户仍显示旧空仓。基线错误写入 `not-created`，首腿已成交 1 桶而对冲为 0。窗口内发起的查单也可能因迟到而被算作窗口外证据。人工确认可能在持仓模式已切换后结清未知策略。
- 修复后按原号查询的发起时间与上次查无应答时间校验观察窗和间隔。列表或原号核对后刷新账户，提交前复核绑定、快照起点、有效期、模式、持仓与挂单。有矛盾记录继续阻止判空。迟到的原单恢复后按实际成交仅对冲 1 桶，首腿和对冲各发送一次。策略人工确认失败时保留原号和锁，允许原请求号重核。
- 回归 `node --test --test-concurrency=2 --test-name-pattern="查无后账户证据|迟到空答|策略列表为空但" test/executor.test.ts test/chase.test.ts` 在修复前 8/8 失败，修复后 8/8 通过。完整定向 `node --test --test-concurrency=2 test/executor.test.ts test/chase.test.ts test/audit-exec-crossex-defects.test.ts` 130/130 通过。覆盖超时、接管、人工核单、取消、外部改仓、重复确认与账户换绑。
- 回退前暂停新增，按原单核清未决、残腿与实际仓位，保留原库和锁。无表结构变化，详见 [执行器](../executor.md)。

## E2 · P0 · 异常原号回报误作查无

- 基线 `src/live` 下 `aster.ts:74` 和 `binance.ts:206,215` 混用成功空正文与查无的 `null`，且未检查 `-2013` 附带成交。 `bybit.ts:356`、`okx.ts:271,396` 采信单元素 `[null]`，OKX 还误收带已成交订单行的 `51603`。 `lighter.ts:428–435` 把缺失、畸形或无关客户号过滤成空列表。 `gate.ts:347`、`bitget.ts:217`、`hyperliquid.ts:214` 直接按查无标签或状态返回空，未排除成交或委托证据，Bitget 经典还接受 HTTP 408。
- 后果是错误空读参与 E1 的原号连续查无计数，恰逢持仓尚未显示或外部回平时可误结清、释放保护或再发对冲。复用各场所严格拒单字段校验，验证精确查询的行结构和身份。带冲突信息或超时的响应均作读取失败，不累积查无。已有无冲突的明确错误码、空列表和按原号查到的正常委托不变。
- `node --test --test-concurrency=2 --test-name-pattern="原号证据" test/live-{aster,binance,bitget,bybit,gate,hyperliquid,lighter,okx}.test.ts`（花括号逐项展开）在修复前 14/14 失败，修复后 14/14 通过。去掉名称过滤共 208 项，194 通过，13 项需要 POSIX 权限而跳过，1 项 `test/live-okx.test.ts:611` 在 `src/live/setup.ts:96` 被 Linux 进程锁平台检查拒绝。保留现有断言交 Linux CI 补验。未运行任何外部交易和真实服务。
- 回滚与未决交接见 [执行器](../executor.md)，无表结构变化。

## E3 · P0 · 原单成交与零量撤单回执竞态

- 基线 `src/live/binance.ts:835`、`src/live/aster.ts:284` 将撤单接口返回的零量终态直接交给上层。委托在撤单与撮合竞态时已经成交而回执仍显示零量，可能遗漏对冲或错误重挂。
- 修复 `d31c86b0` 在 `src/connector.ts:135` 统一要求按原交易所编号、原绑定及委托身份再查。仅在零量撤单终态多查一次，无新增写请求。复查原号不符、超时、查无或时间倒退不结清，保留已受理编号。身份冲突维持隔离。较新的在途、部分成交与终态按原报告推进。Apyx 两条中止路径的编号落盘另见 `b53676d4`。
- `node --test --test-concurrency=2 --test-name-pattern="零成交撤单须按原交易所编号复核" test/live-binance.test.ts test/live-aster.test.ts` 修复前 10/10 失败，修复后通过。去掉名称过滤共 64 项，62 通过、2 项 POSIX 专项跳过。原委托明确未成交、非 IOC 保护和撤单已有成交仍保留对应断言。
- E1–E3 固定提交依次为 `65a18d41`、`17a6d453`、`d31c86b0`。回滚目标 `v0.401.0`，回滚前核清在途原单与残腿。

## E4 · P0 · 查单失败后错误认领外部成交或空仓结单

- 基线 `src/varlighter/live-recovery.ts:68–77`、`live.ts:2020–2051`、`scalp-live.ts:1472–1492`。原单回报丢失且过了等待窗，查单失败，其他操作在同一合约增仓。原逻辑会按净差把未成交原单登记为成交，双腿会误发对冲、剥头皮可误触发平仓。Lighter 或 RH 还可能把查单失败后的未变净仓当作零成交。
- 修复 `6d76e927` 统一两条恢复路径。原号成交才入账；仅查询发起已过原有效窗、明确查无、其后新读原账户净仓未变且没有反证时才允许按无成交收尾。活动、身份及超量矛盾或实读仓差以可选字段 `absenceBlocked` 随在途原号保存，后续空读、外部回平和重启不能抹去。核查前后保留绑定、账户时效、同标的在途互斥和人工接管。到期前不额外查账户，原有后台对账遇在途即退出，无法观察到两次读数间出现又消失的外部操作。
- 4 个原号未知与外部仓差场景修复前均失败；加测超量回报后重启、空读也曾错误清除原号。修复后 `node --test --test-concurrency=2 test/dex-live.test.ts test/dex-l2-net-flip.test.ts test/dex-scalp-live.test.ts` 166/166 通过。模拟部分成交 0.4 后只回补余下 0.6，继续验证迟到成交、并发减仓、净额反手及相同原号，不降级为仅验证待核状态。回滚步骤见 [DEX 价差](../dexspread.md)。

## E5 · P0 · DEX 原号查无或终态与回报内容矛盾

- 基线 `src/varlighter/orders.ts:716,767,1172–1208`、`entropy-exec.ts:870`、`lighter-private.ts:708–741`。Hyperliquid 查无附带原单、报满成交却有剩余、拒单却有成交。Lighter 精确查单分页未完或仅返回其他客户号，或 REST 与 WS 报已成零量、拒单有成交、撤销零量却有金额。错误结论可进入空读判定或直接被计为成交，导致少对冲或多对冲。
- 修复 `5336a87a` 复用查询结果，严格原号身份检查阻止矛盾及截断响应，保留冲突证据，推送不缓存矛盾终态。未要求验原单身份的旧列表匹配语义保持不变。9 个故障样例修复前均失败，修复后通过。定向 C 首跑 146/147，活动单零量有金额被改成冲突。追加 `b0d41a50` 修正为仅检查终态的金额矛盾，活动单沿用 `active:true`，保留原断言后 147/147 通过。回滚见 [DEX 价差](../dexspread.md)。

## E6 · P0 · 四腿第三次查无跨窗迟到

- 基线 `src/exdiv-arb/bitget-koru/order-runner.ts:864` 以接收时刻计算窗口。替身委托 10 股，回执丢失，第三次查单于第 119 秒发起，第 121 秒才返回空。模拟实际成交还未反映至账户时，原逻辑错误归档 `cleared`。未创建的对照也提前结清。
- 修复 `4e94e9ce` 取查单开始与当前时间中较早者，原 120 秒、三次查无和独立挂单持仓核验不变。两例先红后绿，下一次窗后查单分别按原号记账 10 股和核清 0 股，发单均仅一次。回滚见 [除息套利](../exdiv-arb.md)。

## E7 · P1 · 首审指出单向账户反向仓位未参与判空

- `src/legs/executor.ts:1616,2173–2183`，委托开多、回执不明、同合约只剩空头 1 时，核对多头仍为零。普通查无与追价人工确认均可误结清。修复 `5c8d7bf2` 要求单向模式另一侧为零，普通委托记录 `positionMismatchAt` 且反仓消失后不自动清除，人工确认拒绝并保持原号和锁。双向分仓仍允许另一方向独立持有。
- 两个单向用例修复前均失败，两个双向对照始终通过。修复后连同 E1、E6 的定向 14/14 通过。回滚见 [执行器](../executor.md)。其余独立审查增量以总记录为准。

## E8 · P1 · 并行 Maker 兜底复查错误延续查无次数

- 首审定位 `src/exdiv-arb/bitget-koru/order-runner.ts:293–297,825,845–869`。并行 Maker 使用合法任务编号、客户号、挂单角色、场所与两组进度。丢回执后连续两轮查无，第三轮首查 500，撤余已关闭或超时、复查又为空，原逻辑仍把本轮算成第三次查无，错误归档。迟到成交的对照也显示撤余前数据库仍保留两次查无。
- `7dd3319e` 在兜底撤余前同步清零并保存旧计数。本轮复查仍空保留待核，后续须重新连续三次干净核查。复查见原单真实成交时仍核对逐笔并记入 10 股，只发一次。用 `--test-name-pattern="并行 Maker 原号核查首读失败"` 运行 `test/exdiv-bitget-koru-orders.test.ts` 修复前 3/3 失败，修复后完整文件 30/30 通过。回滚见 [除息套利](../exdiv-arb.md)。

## E9 · P0 · 异常订单页掩盖原单、活动单累计成交回退

- 首审定位 `src/varlighter/orders.ts:749,775–778,1188,1217,1247–1276`、`entropy-exec.ts:987`、`live.ts:2027–2061` 和 `scalp-live.ts:1489–1501`。Lighter 或 RH 返回本单后带下一页游标、终态缺量或尾随坏行，轮询后续空页可抹去首轮原单。另一条路径是已见活动单成交 0.4，但随后按撤销零量结清。两者都可能漏对冲或错误释放。
- `3db41390` 保留异常页反证和已核身份的累计成交下界。Lighter 与 RH 在下一次轮询前同步写入反证，双腿及剥头皮把最高已见量保存在原在途单。活动单不提前入账，低于下界的终态不结清。脚本依次给出 0.4、重启查无、活动单 0.2、终态 0、终态 0.3，期间不重发或对冲。原号核清 0.4 后只对冲一次 0.4。
- `--test-name-pattern="DEX 查单反证跨轮保护|DEX 累计下界"` 配合 `test/{dex-orders,dex-live,dex-scalp-live}.test.ts`（逐项展开）先 18/18 失败、后 18/18 通过。8 文件首跑 298/300。两项既有 Entropy 整体请求断言揭示额外回调，`27730f98` 将其限于 Lighter 与 RH，原断言不变，连同上述用例 20/20 通过。

## E10 · P0 · 多子账户方向相反时汇总净仓掩盖原分片仓差

- 首审定位 `src/varlighter/live.ts:1987–1997,2016–2041`。`engine.ts:1564–1567` 已按配置现读全部分片，`accounts.ts:595–604` 已提供逐号持仓，但恢复只取汇总。原号在子账户 202 卖出，201 多 1、202 空 1，合计为零；原持仓全部换到另一分片同样可造成总账未变。原逻辑可错误结清和重新下单。
- `6c4f05b3` 先核原分片、完整快照与其他引擎占用，按各腿所在子账户的剩余持仓逐号比对，仍保留原总账核验。缺绑定、缺分片明细、同标的跨引擎归属不明均不得靠合计判空。复用现有读取，无新增交易所请求。跨号抵消写入反证，重启后再次平仓也不释放。原号迟到核清后只按确认量对冲。
- `--test-name-pattern="DEX 逐分片核单"` 配合 `test/dex-live.test.ts`，采用真实分片解析和离线 HTTP 替身，主网和 RH 各覆盖 5 个异常、同号空仓和同号原仓。修复前 10 失败、4 个对照通过，修正用例所取 RH 配对后 14/14 通过。E9–E10 回滚到 `v0.401.0` 前须先停新增和核清原号，详见 [DEX 价差](../dexspread.md)。

## E11 · P0 · Maker、ADL 与双 Maker 未保存原号已见量

- 二审定位 `src/varlighter/maker-engine.ts:1842–1916,1932–1948,2057–2123,2916–2986`、`double-maker.ts:1184–1205,1244–1308,1551–1589,1650–1661`、`orders.ts:1599–1613,1651–1659`。快腿委托 1，Lighter 截断页有原号累计 0.4，下一次报已撤 0。原来普通快腿和 ADL 都会再发 1，双 Maker 的 IOC 也能被错误结清，过期后的账户净仓和不足量逐笔又可抹去原号反证。补查同一交易器的撤前、撤后读单和强平减险，均有回报信息只存在于文本或进程内的问题。
- `a598e2bd` 在 Lighter、RH 的挂单、查询及撤余核单路径保留身份相符行的已见量。双 Maker 在下次请求前按原号保存反证，不把待核下界计入已确认库存。空仓、逐笔只见 0.3 或迟到的 0 均不可核销已见 0.4。原号逐笔 0.4 与对应实仓相符时恢复。正常零量在簿单仍可在签名期限后凭多次查无和新鲜的完整挂单、成交及实仓证据归档。
- `c340eace` 在普通快腿、ADL 和强平原在途单中保留原号、发出时间、数量、已见下界和已知分片。下界落库失败先补写，原号终态不足时不清单。普通快腿在重启、过期三空和人工尝试解除后仍须核实原号，随后 0.4 只入账一次。ADL 核清 0.4 时仅再减 0.6，未核清不做增补。ADL 和强平的未决量在签名期限内不能人工解除，期满后仍须双腿实仓配平并显式人工确认。分片编号留在私有快照。
- 名称过滤 `--test-name-pattern="Maker 待核下界"`，涉及 `test/{dex-orders,varlighter-double-maker-safety,varlighter-m2-alo-shield}.test.ts`。13 个连接器及双 Maker、7 个普通快腿及减险用例均分批先失败后通过。回滚前按 [DEX 价差](../dexspread.md) 先核清在途和残腿。

## E12 · P0 · 原号反证写入失败被当成网络故障

- 二审定位 `src/varlighter/live.ts:2065–2071,2097–2105,2287,3089`。既有在途查单看见 0.4，更新内存后 SQLite 第一次写入失败。相同回报不再产生差异，进程重启丢失下界，后续迟到的零量终态可错误结清。
- `5d2ace42` 将待补写反证和未保存的新意图区分。写入失败不进入网络失败的账户兜底，本轮退出及下轮推进前均先补写，成功后再移除标志。单次、持续中断及查单直接回报 3 个用例先失败后通过。持续写入失败期间查询数保持 1，恢复写盘后重启原号回报 0、0.4，仅补对冲一次 0.4。断电且磁盘持续不可写无法保证尚未提交的信息可从本地恢复。

## E13 · P1 · 四腿量价冲突后撤余窗口仍保留两次查无

- 二审定位 `src/exdiv-arb/bitget-koru/order-runner.ts:945–960`。并行 Maker 合法委托 10 股、价格 100，发单丢回执，连续两轮查无。第三轮详情同客户号但价格 101 或数量 11，另带未确认交易所号 995。原来只清空内存计数，撤余请求内重读 SQLite 仍有两空，重启可误接续。
- `4f3ca914` 先保存待核原因及零计数，再以原客户号撤余，不采信 995 或冲突量价。2 个用例先失败后通过，撤余时读库确认原委托仍为 10 股、100，账本和已成交均为 0。核实原单后记 10 股，仍只发一笔。回滚前按 [除息套利](../exdiv-arb.md) 核对两组在途与归属。

## E14 · P0 · 人工解除实仓核验期间原号反证变化

- 三审定位 `src/varlighter/maker-engine.ts:4628–4737,4847–4913,4938–4987`。人工解除已过有效期的未决单，先挂起快腿实仓读取。同期 `reconcileLive` 在原号上新增 0.4 已见量，再让旧请求读到双腿零仓。因原号、状态均未变，原先会错误解除。ADL 和强平同一对象的下界从 0.2 增至 0.4 也可误放行。
- `c340eace` 在远端请求前固定在途对象、原号、发出时刻、量、分片与反证等值，在最后一次读取后同步重验各自的持有人、成交和挂撤状态。原号核查仍按慢腿客户号并发推进。3 个回归修前均未拒绝，修后均为 409 `pair_busy`，原号、0.4 和账户占用仍在。普通快腿继续要求按原号核清，稳定的 ADL、强平允许重新发起有效期后的人工双腿核验。

## E15 · P1 · 连续写入失败令减仓停留在发送中，丢失先前分片成交

- 三审定位 `src/varlighter/maker-engine.ts:1871–1925,2190–2200,2907–3015,3389–3487`。向真实隔离 SQLite 的实盘状态写入点持续注入 `SQLITE_BUSY`。普通快腿、ADL、强平在回调或直接回报首次看见 0.4 后，写入与补写都失败。原实现可能让发送中或减仓中状态阻止后续人工接手。若第二分片失败，首片成交也可能只在局部数组中。ADL 事件已写入、发单前意图尚未入库的中断还会在重启后卡在减仓中。
- `c340eace` 让本次请求独立记住写入失败，即便连接器吞错后仍回报已成，也不把本轮当作核清。反证、已确认成交与持仓进度一起补写，失败期间保留原号和残腿，不补查或换号。普通快腿待核，ADL 和强平转人工。两分片各 0.5，编号 101 的分片在编号 102 发单前已入账，第二片 0.4 待核。恢复后第一片仍只有一条 0.5 成交。
- `c340eace` 补反方向 ADL 的首次入库、发单前、未知回报和分片成交写入。快腿被动减 0.6，慢腿核清 0.2，初始两侧各 1 时，账面慢腿剩 0.8、快腿剩 0.4，未决量不补记。有效期取真实发单的慢腿场所。重启若仅有减仓事件而无在途原号，也交人工核对而不重发。
- 10 个普通快腿及减险、4 个反向 ADL 持续写入故障用例，以及 1 个重启用例均先失败后通过。原地恢复前先拒绝解除，恢复后先补写，再按有效期和双腿实仓核验处理。回滚限制同 [DEX 价差](../dexspread.md)，持续写入中断期间若进程退出仍不能保证恢复未提交数据。

## E16 · P0 · 自动三空核销丢失新反证，写入受阻时遗漏已见更高成交

- `src/varlighter/maker-engine.ts:1935–1944,2006–2037`。第三次查无后挂起实仓读取，原号回调新增 0.4，下一个零仓响应原可清掉该号。另一路写入失败时，原单先出现 0.4，再返回有效终态 1，随后迟到的 0.4 仍可被结算。
- `c340eace` 在最后一次读取后核对同一持有人、原号、账户、委托量、发送时间、连续次数、末次查无时刻及新反证。写入失败时更高已见量仅保留下界。后到 0.4 不能入账，按原号核清 1 才记一次，稳定三空与干净基线仍可解除。

## E17 · P0 · 人工解除失败提前释放占用，普通快腿确认失败遗漏订单补写

- `src/varlighter/maker-engine.ts:1503–1530,5067–5119`。人工完成双腿核验后让最后一次写入失败，普通、ADL 与强平都可出现 API 报错而内存占用已消失。另在 `1996–1998,2231–2237`，直接成交或原号查到成交后写入中断，补写只剩快照，订单行仍在途。
- `c340eace` 在候选状态结算整批归档。仅在订单、运行时漏斗、成交和快照共同提交后发布。失败保留原号、仓位与关注，人工重试须重新核仓，不在后台补办解除。真实已确认的普通订单与成交允许一起补写。开仓和被动平仓恢复后，订单行、剩余量与成交核对一致，没有第二笔对冲。

## E18 · P0 · ADL 与强平同时持有同一配对的减仓权

- `src/varlighter/maker-engine.ts:2973–3361,3396–3646,3680–3720`。任一方向 ADL 已发 0.6 时，止损、超时或手动平仓可能再发 1。反向时序中，强平撤单或分片等待期间发生 ADL，也能继续按旧量发新号。
- `c340eace` 在减仓入口、撤单、读仓与选择分片后重验未决 ADL、撤单阶段强平持有人和在途原号。冲突只接收已发回报，被动量按事件去重，已成分片单独记账，实际残量交人工。初始双腿各 1，快腿被动 0.6、慢腿被动 0.3、慢腿原号已成 0.2 后，实余应为 0.5 / 0.4。两分片首片已成 0.5、快腿再被动 0.3 后，保留慢腿 0 与快腿 0.2，不发第二片。7 项故障先失败后通过，含跨重启检查。

## E19 · P1 · 补写清仓后重连任务未释放，写入中断时断线窗口丢失

- `src/varlighter/maker-engine.ts:2885–2944`。补写删掉最后一笔仓位和订单后，内部任务同步完成，已结束的 Promise 被重新赋作在途。新单重连补查为 0 次。若写入仍受阻，一次性重连调用也会直接丢弃。
- 任务赋值后由外层等待，结束时核对相同引用再解锁。写入受阻或核查在途时合并最早断线时刻，成功提交后异步补读。先断线 100 秒再断 5 秒，恢复后只补查一次并从 105 秒前开始。清仓后新单断线 90 秒，仍从 95 秒前查起。

## E20 · P1 · 第四笔部分成交写入失败缺少人工提示，原号查明绕过重试上限

- `src/varlighter/maker-engine.ts:2035–2046,2291–2307`。慢腿已成 1，快腿连续核实 0、0、0、0.4。第四笔双写失败后，补写得到剩余 0.6 却无关注，改为立即原号查询核清时甚至可发第五笔。第三次之后重启，未决不加次数但第四次核清后也仍停在 3。
- 普通 Maker 沿用 `LIVE_HEDGE_MAX_RETRIES=4`。直接回报和查明原号合用结算，未核单不递增，达到上限时持仓提示、人工关注、数量及订单一起保存。恢复后保留占用，界面告警含残余 0.6，仅可人工交接。

## E21 · P0 · 配置或停止命令最外层回滚后丢失实盘占用与待补写成交

- `src/varlighter/maker-engine.ts:1026–1030,4531–4564,4580–4588,4617–4625`，关联 `store.ts:978–984`。外层命令事务嵌套实盘写入，内部回调返回就发布归档。被动平仓终写受阻后，恢复写入并让最外层在回调后抛错，设置和急停两条路径都提前释放双账户占用，数据库仍显示原号在途。
- `c340eace` 修复 E19–E21。仅最外层命令事务成功后发布实盘快照和清空待补写队列。回滚前后占用均与原始在途状态一致，磁盘仍保留旧订单和仓位。恢复后连续核单两次，成交只有 1 条、数量 1，订单已成且双腿清零。E16–E21 回滚至 `v0.401.0` 前暂停新增，完成补写并按原号核清。若持续写入失败时整机失电，尚未提交的内存证据仍需人工核对。

## E22 · P0 · 普通 ALO 平仓与 ADL 并发多发减仓单

- `c340eace` 的 `src/varlighter/maker-engine.ts:1473–1477,2133–2165,2183–2192,2255–2280`。两侧各 1，人工强平等待撤单，慢腿 ALO 成交 0.4 后正在选快腿分片，快腿同刻被动减 0.4。原逻辑再发 0.4 后余量变为 0.6 / 0.2，实际应留 0.6 / 0.6。反向顺序也会让 ADL 在已有平仓增量或快腿原号时重复发慢腿。
- `5d495cc2` 双向重验减仓持有人，先核已发原号，再单独扣实际未配对慢腿量，快照可选字段 `manualSlowClosedQty` 不作快腿成交或平仓盈亏。累计 0.4，重启后重放并新增 0.1，累计只扣 0.5。已发快腿查明 0.2 的路径仅记 0.2 成交。人工解除前后核对账号、两腿实仓和完整分片，单号、漏片、异向相抵、同号及换号有独立断言。无 ADL 时等待撤单不阻断普通增量对冲。
- T4 对照。双腿各 1，先快腿被动 0.6，慢腿原号挂起时再被动 0.4，慢腿原号全成 0.6，剩 0 / 0.4。快腿下一事件 0.1 后为 0 / 0.3，人工关注和原号去重跨重启保留。回滚到 `v0.401.0` 前须先核完在途和待交接量。

## E23 · P0 · 原号累计成交与唯一逐笔回放相加，多发一笔快腿

- `5d495cc2` 的 `src/varlighter/maker-engine.ts:2405–2453,2820–2860,2978–3014,3054,3504`。委托 2，订单更新先报成交 1，快腿已对冲 1，写入中断后重连回放同一笔成交。原实现直接在累计 1 上加逐笔 1，快腿实际发出 [1, 1]，正确应只有 [1]。普通重启同样可复现。512 条编号轮转后，首笔重放还能再增加 0.1。两个独立增量各成交 1，价格 100 和 120，原实现把第二次的累计均价 110 当作第二笔价格，持仓错误显示 105。
- `15474b27` 分开保存逐笔计量、金额和已入账金额。原号聚合、已知累计和唯一逐笔用最大可信下界。旧快照保留累计与已对冲量，从零重建逐笔证据。重合时按原号复核，查不清或确认量回退时不释放，不因这次补查撤掉正常在簿单，重查间隔仍为 1,500 毫秒。满 512 条后不逐出旧编号，新增量须有同号累计或完整去重窗口支持。快腿按未入账金额与数量计价，逐笔补齐后只校正本原号完整在手的开仓，已结算交易不重算。
- 独立对照覆盖同笔回放、第二笔真实成交、旧快照、外号与反向交易、截断历史和原号已成 1 后报 0。低量终态不允许人工解除。核对 `test/varlighter-dex-risk-r3-audit.test.ts` 的 #106 和 #110，将实时持仓代替原单累计量、固定旧交易所单号及错误成交方向的替身校正为原号回报，保留原断言。修复后两笔入账总额 220、均价 110。回滚至 `v0.401.0` 前暂停新增，补写并核清重合成交。重连窗口、归属和精度的后续复核见总记录 E24–E33。

## 复现与限制

以下为不同时间的定向检查，重叠用例不相加。各行使用 `node --test --test-concurrency=2`，将名称逐个补成 `test/<名称>.test.ts`。基线故障复现与修复后的命令使用相同测试和替身。

- A 共 226 项，225 通过。仅 `test/oil.test.ts:196` 隔离用例被 `src/data-dir.ts:36` 的 Windows 目录同步权限错误 EPERM 阻止，留 Linux CI 验证。文件为 `l205-arbiter l205-cex-exec-audit oil oil-chase oil-form oil-pnl oil-rules oil-rules-live hynix hynix-balance hynix-rebalance hynix-rules goldoil goldoil-instruments`。
- B 共 1,586 项，1,583 通过、0 失败。3 项旧版双向接管未设置 `TP_NATIVE_ROLLBACK_269_SOURCE`、`TP_NATIVE_ROLLBACK_SOURCE`、`TP_NATIVE_ROLLBACK_166_SOURCE`，保留原测试交 CI。文件为 `dex-scalp-live exdiv-arb-executor exdiv-arb-pricing exdiv-arb-cross exdiv-bitget-koru-clients exdiv-bitget-koru-orders exdiv-bitget-koru-pricing exdiv-bitget-koru-depth exdiv-bitget-koru-uta exdiv-bitget-koru-parallel exdiv-bitget-koru-engine native-adl-recovery native-execution-fast native-spread-clock native-spread-dex-funding-alo native-spread-funding native-spread-ladder native-spread-strategy native-spread-strategy-replay native-spread-timed crossex-pricing crossex-history crossex-auto-conflict crossex-auto-resume crossex-multi-pair crossex-portfolio-handoff crossex-rpi crossex-ws-cancel crossex-ws-hedge crossex-ws-residual crossex-ws-settlement crossex-ws-evidence crossex-exec-r3-audit crossex-ws-adl crossex-ws-capacity crossex-execution crossex-ws-chase`。
- C 共 147 项，最终 147 通过。文件为 `dex-orders varlighter-dex-risk-r3-audit varlighter-m2-alo-shield varlighter-lighter-shards-double-maker varlighter-double-maker-safety exdiv-bitget-koru-orders execution-cross-check`。独立预期直接按 101 预算、价格 4 与乘数 2.5 对应 9.9 张，累计对冲 0.4、0.8、0.8、1.3，ADR 42 比普通股 400 溢价 5%，金油比 2500/80 为 31.25，共同步长 0.06 和 0.04 取 0.12，12 bps 预算向下取档，时钟前后跳变超过 250 ms 隔离原盘口。
- E5–E7 与独立对照合并复现 `node --test --test-concurrency=2 --test-name-pattern="反向持仓证据|查无跨窗迟到|DEX 原号反证|独立算例" test/executor.test.ts test/chase.test.ts test/exdiv-bitget-koru-orders.test.ts test/dex-orders.test.ts test/execution-cross-check.test.ts`。修复前 13 失败、6 通过，修复后 19/19 通过。真实交易所的延迟、手续费等级、生产分片、网络重连和历史接管不在本地离线结论内。
- D 首审整改后九文件合验 370/370 通过，文件为 `dex-orders dex-live dex-l2-net-flip dex-scalp-live varlighter-dex-risk-r3-audit varlighter-m2-alo-shield varlighter-lighter-shards-double-maker varlighter-double-maker-safety exdiv-bitget-koru-parallel`。
- E 二审整改后分批通过。连接器及双 Maker 用 `dex-orders varlighter-double-maker-safety varlighter-lighter-shards-double-maker` 110/110。普通快腿与 ADL 用 `varlighter-m2-alo-shield varlighter-dex-risk-r3-audit` 39/39。双腿恢复用 `--test-name-pattern="DEX 原号反证写盘故障|DEX 累计下界|DEX 逐分片核单|查单暂时不明|重开 DEX 账本后恢复并发减仓" test/dex-live.test.ts` 24/24。四腿用 `exdiv-bitget-koru-orders` 32/32。
- F 三审整改用 `--test-name-pattern="人工解除等待实仓时|连续写入失败|ADL 事件已入库" test/varlighter-m2-alo-shield.test.ts` 覆盖 18 项新增回归。完成后两套合验 `varlighter-m2-alo-shield varlighter-dex-risk-r3-audit` 57/57 通过。
- G 按批筛选 `test/varlighter-m2-alo-shield.test.ts`，含 #106、#110、#114 的组合同时指定 `test/varlighter-dex-risk-r3-audit.test.ts`。定向筛选分别为  `--test-name-pattern="快腿三空终验|快腿连续写入失败|0.4 后迟到|人工解除等待实仓时"`、`--test-name-pattern="人工解除最终提交故障|快腿终态补存|快腿连续写入失败|#106|#110|#114|P0-5 & P0-6"`、`--test-name-pattern="减仓互斥"`、`--test-name-pattern="被动平仓已确认|重连请求合并|第四次部分成交补写"`。E17、E18 和 E19–E21 完成后分别合验 `varlighter-m2-alo-shield varlighter-dex-risk-r3-audit`，依次为 65/65、72/72、79/79。
- H `test/varlighter-m2-alo-shield.test.ts` 先用 `--test-name-pattern="ALO 平仓互斥|慢腿归零后仅余快腿"` 验 E22 和 T4，7/7 通过。E23 用 `--test-name-pattern="逐笔与聚合重合"` 验证 9 个同号量价及失败场景，#106 和 #110 单独运行 `--test-name-pattern="#106|#110" test/varlighter-dex-risk-r3-audit.test.ts` 通过。两批各合验 `node --test --test-concurrency=2 test/varlighter-m2-alo-shield.test.ts test/varlighter-dex-risk-r3-audit.test.ts`，依次为 86/86、95/95。仅用 Windows 原生隔离 SQLite 和连接器替身，未接触真实服务、密钥或交易账户。
