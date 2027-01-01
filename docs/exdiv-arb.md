# `exdiv-arb`：美股 ETF 除息套利模块（路径 A / B / C 与 Bitget 50× 跨所四腿 + 海力士护盾）

## 四腿专户保存与原号交接（R3，回滚 v0.438.3）

- 专户原样保存保留凭据版本。未决占用时先校验再写入，已发生版本变化的旧单通过人工核单同户只读复核，按原号与原任务核实成交后结算一次。新凭据不取得原单的撤余、重发或补差授权。
- `clients.ts` 在换密钥人工核单时先逐页提取普通挂单原始反证，再执行原有字段、分页和重复校验。经典 Bitget、统一账户、Binance、OKX 均按各自字段和数量单位识别原号。Binance 人工复核先读普通单再读策略单，日常查询保留并行。整页中的高成交量、相反方向和其他同号冲突须在后续解析或网络失败前保存。单个字段缺失只阻止本次结清，后续仍可按原号核单。重启后低于已见成交量继续待核，回写异常仍按账本锁停处理。此步骤不授权撤单、入账或解除隔离。用 `test/exdiv-bitget-koru-orders.test.ts` 和客户端替身覆盖缺项、多行、后续请求中断和重启复查。
- OKX 按 `post_only` / `ioc` 原生委托类型和单向、双向持仓方向核对挂单。终态后列表仍滞留同号、缺少方向或未读全时保持待核，列表更新后重新点击“全部账户原号核单”。换密钥的旧单已有归属或回执冲突时，在交接区选择“登记原单冲突，保留隔离”和对应专户，核对原号后确认。登记只关联任务、请求号和冲突原号，重复提交不重记。未决委托、持仓、隔离和新单限制全部保留。
- 影响 `src/exdiv-arb/bitget-koru/{accounts,clients,engine,order-runner,store,types}.ts`、`web/src/exdiv-arb/{ExDivBitgetKoruTab.tsx,use-bitget-koru.ts,bitget-koru-form.ts}`、`test/exdiv-bitget-koru-*.test.ts` 和 `web/browser/exdiv-bitget-koru.test.mjs`。UID、账户模式、持仓模式或原任务不符、成交低于下限、仍挂单、查无和读取失败均保留待核并说明缺项，保留核对记录。自动恢复继续执行原版本校验。
- 不调整开平策略、订单限额、资金划拨或同 UID 互斥。回退前停新增，备份账本与专户配置，核清原号、残腿及所有凭据换绑中的任务。

## 统一账户空列表交接（2027-01-01，R3）

四腿双读交接、查无归档和锁内核仓在最后一次等待后按合约复查同一绑定的实仓记录。明确空列表、只有其他合约、目标数量为零都须核对。若无法证明空仓晚于已见实仓，整批不改归属，保留待核原因、只减标记及未决原号。后续新读数仍可按原条件通过，明确空列表不增加资产请求。

修改共享读取器 `src/live/bitget-positions.ts` 和 `test/exdiv-bitget-koru-{uta,orders}.test.ts`，同步核验[原生跨所](native-spread.md#bitget-统一账户交易核仓2026-12-31r3)。不改变下单、外仓基数、账户锁、确认次数或旧 OKX 账本。回退到 `v0.437.1` 前停发、逐号核清在途和各户实仓，保留旧账和隔离，旧版暂停相关空仓交接与归档。

## 旧 OKX 交接与修复核对（2026-12-29，R3）

升级检查及离线核查仅在只读库上进行。通过 src/exdiv-arb/bitget-koru/legacy.ts、离线脚本与隔离测试列出需人工复核的交接、残腿修复和订单证据缺口。历史某一时刻标为 flat、撤销或已记成交都不能证明远端已结清。无法读取、日志未合并或证据不足继续保留隔离和账户占用。本次不恢复已删除的执行器，不写历史账，不自动解除隔离。可回退 v0.402.0，保留旧库及全部原号，未核清前仍禁用相应增险。

使用停写且已合并日志的独立副本，在仓库根目录运行 `node scripts/audit-legacy-okx.ts <副本目录> [证据.json]`。不传证据先列全量订单和交接、修复任务的 SQLite 行号，按同一份副本的 orders 与 jobs 表 rowid 回查。输出不含明文账户、原号、原始错误或交易数据。发现隔离、缺证或未匹配证据退出 2，读取失败退出 1。退出 0 仅表示本次未检出差异，任何结果都不授权解封。

证据文件是从独立保存的原始请求和交易所记录整理的 JSON 数组。每项用字符串 uid、clOrdId、instId、side、ordId、status、filledSz、fee 标识账户、原单、合约、方向、交易所号、终态和带符号费用。传入原请求实际 expTime、交易所最后更新时间 updatedAt、窗口后取证时间 checkedAt、再读实仓时间 positionAt，均为同源毫秒时间戳。fills 是完整逐笔数组，逐项包含 tradeId、ordId、ts、fillSz、fillPx、fee。openOrders 为该户该合约挂单数，position 和 external 是同一时点带符号的实仓与已独立证明的外仓基数，数量和费用均为十进制字符串。工具检查旧逐笔、已记费、交易所更新时间和原号唯一性。签名前后若有负时钟偏差，实际 expTime 可能早于本地发送时间加 35 秒，工具保守列为待核。工具不核实文件来源，也不能从旧库发送时间推定真实到期或外仓。缺明细、时钟偏差不明、历史覆盖不全或仍有归属余量时继续保留原库和通配占用。

## 2026-12-28 · 冲突详情撤余前持久化（R3 二审整改）

- 并行 Maker 的原号查询返回方向、标的、价格或数量冲突时，立即中断连续查无，将待核状态和冲突原因写入原单。已授权的撤余须在该记录落盘后进行。不会采用冲突回报中的编号、成交量或价格，也不能沿用此前空答判定未创建。保留原号核清后的逐笔入账与既有归属冲突禁撤保护。
- 范围 `src/exdiv-arb/bitget-koru/order-runner.ts` 与 `test/exdiv-bitget-koru-orders.test.ts`。不改授权、查无次数、预算、价格限制或表结构。写入失败保留人工处理与锁，禁止补发。回退 `v0.401.0` 前先停新增、核清原号与实仓。

## 2026-12-28 · 并行 Maker 的查无连续性（R3 首审整改）

- 四腿按原任务号、原客户号和 Maker 场所授权撤余。丢失下单回执后人工核单，任何原号查询失败都要在发起下一次网络操作前重置查无计数并落盘。同轮允许按原授权撤余并核实迟到成交，但首查失败后即使撤单报告已关闭或超时、复查为空也不能累加本轮查无。后续只认独立、连续的干净查询。
- 范围 `src/exdiv-arb/bitget-koru/order-runner.ts`、`test/exdiv-bitget-koru-orders.test.ts`。失败保留待核、锁与成交下界，禁止重发。不改变撤余授权、等待窗、次数、价格、下单方式或表结构。回退 `v0.401.0` 前暂停新增并核清全部在途与实仓。

## 2026-12-28 · 四腿人工核单的查无观察窗（R3）

- 当观察窗内发起的原号查询跨窗返回空结果时，仍显示原单待核。用于判定未创建的最后一次查无须在原观察窗已结束后发起。仍须连续三次查无、没有原单反证，并核实挂单、持仓、账户归属与原任务账本。查到委托后继续按原号与逐笔回报核量，不补发。
- 影响 `src/exdiv-arb/bitget-koru/order-runner.ts` 以及 `test/exdiv-bitget-koru-orders.test.ts`。不变更观察窗长度、查无次数、交易量、价格、开平策略或落盘格式。回滚 `v0.401.0` 前暂停新增，先按原号核清全部未决和实仓，保留 UID 锁、原订单、历史和残腿记录。

## 2026-12-25 · 经典账户保证金、核单释放与成交页完整性（R3）

- #291 四腿增仓按经典账户各合约的实际全仓杠杆、档位和账户名义上限共同核算，覆盖零仓。Binance standard 使用[合约配置](https://developers.binance.com/docs/derivatives/usds-margined-futures/account/rest-api/Symbol-Config)，Bitget classic 使用[单合约账户](https://www.bitget.com/legacy-docs/classic/contract/account/Get-Single-Account)。本金、压力、预览、持锁首批、追价和成交后增量对冲使用相同约束。Bitget 经典合约设置遇明确限流时在原有读取期限内退避 1.05 秒并仅补读一次，不重试发单。缺失、过期、绑定改变、超出连续档位或可用保证金不足时停增，留存原号、成交与残腿，杠杆读取失败不单独阻挡只减。
- 同一 Binance standard 账户的私有分档随余额与合约配置重新核对。实仓表明逐仓时禁用该标的全仓额度。两组增量对冲同时核算同户在途市价余量和余额读取开始后新记的成交，避免重复占用同一笔可用余额。经典账户在每次增仓授权时都收紧同一任务的剩余额度。按本任务已入账量、保守单价、实际杠杆和费用计算已占用金额，只对新增占用扣费，并与当次可用额取较小值。实仓已更新但余额滞后时不重复授权，正常扣款和旧仓不重复扣费。
- #290 核单取得多户 UID 锁后，任务初始化、首次落盘及后续处理均在释放范围内。首次写入失败不发单、不清未决，存储恢复后可在同进程重试。交接在获锁前构造任务，执行受理在释放保护内构造任务，只减收尾刷新同批持锁的对手账户。
- #280 路径 C 的 Hyperliquid 成交页有无效条目时保留有效成交下界，不能拿残缺页确认查无或推进空读核销。满页先核验并保留可证成交，再拆窗按稳定成交编号去重，每个满页仅由自己的后代窗口核实。跨页缺号或回报冲突时保留待核，同一成交号取较小的可证实数量，任一冲突版本的缺号副本都不另计。
- 涉及 `src/exdiv-arb/bitget-koru/{clients,types,pricing,execution,stress,engine,market,paired-runner}.ts`、`hl-xyz-client.ts` 和离线替身及测试。不调整交易所设置、PM 模型、旧 OKX 账目、归属或重发策略。回退到 `v0.381.0` 前停止新增，按原号核清订单与残腿并备份，旧版须暂停受影响增仓及查无核销。

## 四腿急停核实与旧账证据（2026-12-25，R3）

在独立引擎增加本地只读摘要并接入全局急停，原号核查、减险、账户锁仍归原模块。对旧 OKX 人工交接、修复或存在证据缺口的历史保留隔离及通配占用，不再指引退到旧执行器结清。涉及 bitget-koru/{legacy,engine,types}.ts、总览装配、旧账与并发停止测试。不更写旧库，不认领外仓。

回退至 v0.380.0 前须先停增仓、核清在途委托和残腿并备份。旧版不具备本节保护，须独立核对四腿与旧账。


## 人工核单、重启观察及统一账户可开档位（R3，基线 c3a86429，回滚 v0.377.0）

- 人工 L039 原号核查在持有 UID 锁时按笔重读最新委托。达到查无观察窗后，并发读取有界的挂单和持仓，两个请求都结束才允许核下一笔或释放锁。仅在本次挂单读取期间逐页检查 UTA 异主，读取成功先保存同任务邻单、经典同号挂单和较高累计成交反证，再处理持仓错误。任一查询失败、同号异主或出现原单反证均保留待核，列表不直接记账，禁止按旧快照撤单、补单或释放占用。
- 重启待核单缺原凭据或绑定版本不符时保留接管队列。释放 UID 锁后重新检查写权、停止、账本锁停、运行任务和写操作状态，通过后允许刷新行情、可用账户及独立风险告警。流水窗口内账户不齐时旧账单失效。原凭据恢复后才允许按授权原号查撤，失租继续阻断。
- 统一账户只按当前合约已核实的实际杠杆，从首档到第一个不支持该杠杆的档位之前确定连续可开上限。已有名义和新增预算合并检查，本金、压力试算、预览与首批共同复核使用同一上限。没有可用档位或需降低账户杠杆时禁止新增，两组零发单，不自动调杠杆。首档上限 500 USD、最高 50×，次档上限 1200 USD、最高 5× 时，25× 账户已有 400 USD 就不能再新增 702.10 USD。实际杠杆为 5× 时才可在其余检查通过后跨档。原有仓位的只减退出仍按原规则。见 [Bitget 当前杠杆的仓位梯度限制](https://www.bitget.com/zh-CN/docs/uta/websocket/private/Place-Order-Channel)。
- 影响 `src/exdiv-arb/bitget-koru/{order-runner,engine,pricing,execution,stress}.ts` 和对应离线恢复与资金检查测试。保持下单、归属、账户导入和同 UID 锁规则，不改交易所账户、页面或数据库结构。回退前停止新增、核清所有原单及残腿并备份账本和配置。

## 并行开平与 Bitget 统一账户集成（R3，基线 e7a63233，回滚 v0.377.0）

- 经典与统一账户沿用原绑定，均可在 Binance 挂单或 Bitget 挂单。两组共享完整的增仓预检，统一账户使用 V3 合约规格、实际杠杆与分档，压力试算与下单一致。首批资金不足时两组都不发单。
- 本次整合涉及 `src/service/domain-assembly.ts`、`src/exdiv-arb/bitget-koru/{accounts,clients,economics,engine,execution,market,order-runner,paired-runner,pricing,stress,types}.ts`、V3 离线替身和委托、引擎、账户交叉测试。V3 市价单不传价格或有效期，查询和逐笔按原客户号核对。单向全仓沿用统一账户原有限制。
- 预览、发单及撤余前复核凭据版本、来源、账户类型和 UID，写操作复核唯一写权。密钥摘要仅在进程内比对，原单只记录非敏感绑定字段。接管缺凭据或写权时保留原单，恢复原绑定后才能继续查撤。异主冻结到人工核实，写盘失败的兜底查单也禁止撤异主。回退前停增、核清全部在途及残腿，备份账本和配置，再恢复 v0.377.0。
- 不改原生交易账户管理、资金费率、旧 OKX 业务、授权或真实账户设置。只做隔离替身和浏览器验收，不连接实盘。

## Bitget 统一账户（R3，回滚 v0.376.0）

- 2026-12-31 交易核仓（R3）。`src/exdiv-arb/bitget-koru/clients.ts` 与 `engine.ts` 按[原生跨所的证据要求](native-spread.md#bitget-统一账户交易核仓2026-12-31r3)核实空仓，绑定原账户，首次读取统一账户仓位或对时失效时独立校时，仅在两种空结构下补读资产。并发取得的余额不能代替补读。证据不足时阻止放行，未决继续核对。保持外仓归属、同 UID 锁、双读交接和原号保护。无委托、存储和凭据格式变更。回退前暂停新增、核清原单及持仓，再退回 `v0.430.7`。
- 交接写入前、解除待核前、并发挂单读取完成后仍须核对原绑定与实仓记录。`clients.ts`、`engine.ts` 和 `order-runner.ts` 传递本次核仓的复核函数，传输阶段信号结束后按上层操作的取消信号继续检查。期间收到矛盾实仓或凭据失效时保留归属和未决，不清账、不放行。
- 四腿各交易所共用的人工原号核查在按查无归档前检查本次人工核查是否已取消。取消后保留待核，重置连续查无次数，不触发撤单。已授权的收尾、撤余和真实成交入账仍沿用单笔独立预算。

- 2026-12-31 更新（R3）。[当前策略单](native-spread.md#bitget-统一账户当前策略单2026-12-31r3)与原生跨所共用 `src/live/bitget-uta.ts`。替身使用官方数组响应，目标合约有策略挂单时继续拦截，读取不完整不得放行。无策略、下单或持仓归属变更。本次回退前暂停新增并按原号核清两组在途委托，回滚至 `v0.430.5`。

- 四腿导入交易账户和独立录入均支持 UTA。通过 `src/service/domain-assembly.ts`、`src/exdiv-arb/bitget-koru/{accounts,types,engine,clients,order-runner,store,execution,market}.ts` 传递已核实的账户类型，复用原生跨所的 V3 适配，覆盖核实、余额、持仓、挂单、下撤查单、逐笔和流水。
- 账户归属、可用保证金、持仓或委托信息无法核清时不增仓，未知订单保留原号。四腿原单 JSON 持久化同号异主标记，重启、查询异常或查无均不得解除，完整核实原单后才能撤余。UTA 全仓按 USD 有效权益 `effEquity` 扣 `imr` 估计可用量，以 `mmr` 为维持保证金。按 [Bitget 的流水枚举](https://www.bitget.com/docs/uta/enum) 区分合约资金费与 RWA 用户现金股息。账户池 JSON 固定类型，持锁核仓拒绝目标逐仓实仓，预览与批前先按实际杠杆限定 V3 可开档位，再计算初始保证金，缺数据时拦增仓。模式变化不绕过持仓、未决与 UID 锁。回退前核清并解除 UTA 绑定。旧专用凭据无 UTA 标记仍使用经典接口。
- 不变更策略、标的、对手所、授权、存储表或交易所账户设置。

## Binance 与 Bitget 两组并行开平（R3，基线 e7a63233，回滚 v0.377.0）

- Binance 对手账户默认在 Binance 只挂单，Bitget 按同合约已核实新增成交等股数市价对冲。可交换挂单所与市价所。开仓仍是 Bitget 多 KORU、空海力士，平仓反向只减归属。一次预览确认后，KORU 和海力士分别分时推进，SKHYNIX 与 SKHY 共享护盾额度。页面保存角色、偏离上限及恢复阈值（初始 5000、2000 KORU 等值 USD），显示实际角色、进度与暂停原因。真实市价单没有成交限价。
- 影响 `src/exdiv-arb/bitget-koru/` 下的类型、配置与摘要、行情规则、费用测算、分批、风控、调度、查撤、增量入账、客户端及存储，`web/src/exdiv-arb/`、开发替身、表单、浏览器及后端测试。沿用既有鉴权、唯一写者、同 UID 锁和 L205，按原任务原号保存意图、委托及成交证据。偏离按单侧存量和实成动态重算，计入未结委托最坏余量及双方可用保证金，领先组暂停不阻塞补对冲。
- 盘口或保证金不足、外部挂单、停止、失租、未决或重启时停增，持有写权时按原号查撤，无法核清或有残腿时保留锁和人工核对入口，禁止盲重发。并发入账必须在事务内读取最新归属。回退前停新任务，逐单查撤核清两组全部原单、残腿及外仓，备份独立库和配置后恢复 v0.377.0，不用旧版本处理新增市价在途单。
- 不修改旧 OKX 对手路径、导入来源、调仓与修复授权，不变更杠杆、转账、部署或实盘验证。离线覆盖双向角色开平、撤单末笔与未知恢复、并行风险和账户归属、预览失效及双视口操作。

### 并行开平的实际口径

- 仅在 Binance 对手路径启用。旧配置由已有 JSON 默认值补齐，保存要求挂单所为 Binance 或 Bitget 且 `0 ≤ resumeDeviationUsd < maxDeviationUsd`。开仓拒绝混入有仓的 OKX 户，整组平仓要求两所同品种股数配平。指定单户、非配平或旧对手仓位保留原先逐腿只减预览。新路径平仓拒绝旧式显式委托类型，换角色或阈值后须重新预览。调仓和修复仍单独授权。
- 每组按预览中的共同步长分批，上一批核清后各自等待。KORU 单批金额按 Bitget 腿和市价腿较高的单位预算计算。市价成交无硬限价。参考名义按两所中价均值换算总股数，因此预览按单批上限可能多拆一批。护盾组内按配置依次处理 SKHYNIX 和 SKHY，各合约只对冲同品种。试算假定挂单在本方一档全部成交，市价腿按同一份盘口逐档计入冲击，实际前后腿分别按挂单和吃单费率估算。
- 偏离按归属股数乘两所中价均值计算，`D = K − (SKHYNIX + SKHY) / r`。开 K、平护盾增加 D，其他两种减少 D。挂单侧显示实成，限制按两所归属形成的上下界再计入未成交挂单余量。未结市价已包含在两侧差额内，不得预支对侧尚未核实的成交。开仓上限取设置值与两侧较小可用保证金除以 `max(1,r) × max(5%, lagDropPct)` 的较小值，恢复线按相同比例收紧。这里采用配置的滞后跌幅，压力试算和交易前滞后护栏另取 5%、配置跌幅、预期派息率和单股派息折算比例中的最大值。两项检查同时生效。L084 配对只减采用用户上限与恢复线，零可用保证金不拦截退出，仍受真实可减量、共同规格和深度限制。领先组只向下裁至共同步长且预留最小尾量，额度不足暂停，落后组可穿过中线。无可行余量时停发待核。纯 KORU 倍数 0 不计算偏离，已有护盾须恢复目标倍数再配对平仓。
- 市价腿保留预览时的一档锚点，按十进制整数交叉相乘判断买卖滑点边界，等于上限允许成交。预计名义额和费用按滑点内盘口逐档计算。总计划大于单次深度时，余量按已见最高档估算，每笔仍要求足量深度。开仓两腿均提前按锚点上方允许滑点内的最高合法价预留，单批、硬帽、IM、手续费预算、L205 与本金试算按此检查。挂前、存续、增量市价前均复核，拒绝超预留或超滑点追价。Binance 市价最低名义按标记价校验，缺价停发。低于最小量的部成只在同一原单内累积，终态仍不足则保留残腿。方向限仓按实际新增方向检查，兼容无过滤器或 NONE，允许只减。
- 每张挂单按原号、逐笔与已入账量一致的累计成交串行发市价差额，市价意图记录来源挂单号。Maker 存续时复核双边盘口、对侧深度、保证金与挂单身份。正常零成交或已配平部成停止后续挂单，另一组仍按真实门禁处理撤余前的末笔。急停、失租及硬故障禁止新单。重启先标待核，调度首轮重新取原 UID 锁，只查撤遗留并行原单和核记实成，不续发、补单或解除待核。仍需人工原号核单、确认残腿与交接。未改 SQLite 版本。
- 同一任务核仓和 L234 屏障见到原号与全字段相符的更高累计成交时立即存下界，逐笔返回后复核该下界。列表不直接入账，累计高于已核终态时立即转待核。先见挂单再收到拒单或异号回执时，冻结新增、只按已核原号查撤并核末笔，保留冲突。先拒单再见活单时，追价前核仓、另一合约屏障、重启或人工原号核查会接管本任务已授权且全字段匹配的挂单，禁止借用陌生委托或追价。每笔人工核单前重读最新委托，防止旧快照覆盖上一笔核查时发现的成交下界。挂单新增权限到期不截断独立的有界查撤预算。重启仅剩已授权挂单意图且首查无结果时，持锁验明原账户和写权后按原客户号查撤并复查，查无保留待核。
- 此节取代下文早期版本关于 Binance 配对开平顺序、费率和调度的描述。独立平台沿用现有四腿页签与样式，工作台无对应页面。

## 四腿从交易账户导入（R3，回滚 v0.375.0）

- 「账户与凭据池管理」按交易所显示当前可用的交易账户和打码 UID。Bitget 主号和 Binance 对手号可确认替换，保留独立录入。导入只引用原交易账户，单号替换后清除四腿原专用凭据，导入不会发单。
- 涉及 `src/exdiv-arb/bitget-koru/{accounts,engine,store,types}.ts`、`scripts/dev-exdiv-arb.ts`、`web/src/exdiv-arb/` 账户面板、表单、操作及对应测试。复用现有登录会话、凭据二次验证和请求号。工作台 `7745181` 无对应页面，沿用独立平台账户卡片。
- Bitget 对应原生账户，Binance 对应已启用的托管账户，标准或统一模式跟随来源。四腿状态提供 `accounts.trading`，导入沿用两条账户写接口，提交 `source`、`importId` 与 `requestId`。服务重启或所选账户变化后需重新选择。独立录入保持原接口。交易权限仍由交易所复核。
- 账本锁停、来源撤销、核验时换号或任一所涉账户有模块持仓、待核或未决单时拒绝导入。绑定、对应空仓记录的账户来源和受理回执在同一事务写入。清理旧专用凭据失败不撤销已受理绑定，旧凭据不参与签名。页面提示后可在检查目录权限、核清仓单后重新导入清理。
- 回退前停止新任务、核清委托和仓位并备份配置与账本，按原流程切回 v0.375.0。无需迁移，回退不会恢复已清除的专用凭据。
- 范围外包括资产账本只读凭据导入、交易账户管理、交易执行和恢复策略、真实账户验证与服务器部署。

## 四腿决策、结算与分时执行（R3，基线 016db3e6，回滚 v0.373.0）

- 先统一盘口与持有期试算，再加入联合压力及安全量、交易所事件与飞书、持仓和反向退出及派息对账。页首展示决策数据与双边曲线。一次人工预览确认仅授权当前任务的分批清单及时间间隔。Maker 成交尽早按原号核清，未成交仍保留挂单时限，停止时查撤核余。
- 涉及 `src/exdiv-arb/bitget-koru/` 定价、行情、事件、账户流水、引擎、委托及类型，`src/exdiv-arb/http.ts`、`src/service/exdiv-arb.ts`、`web/src/exdiv-arb/` 和相应单测与浏览器替身。沿用会话权限、确认摘要、唯一写者、UID 锁、L205、独立库及现有通知队列。
- 缺价、过期、深度或流水证据不全须明确标记。人工核实派息条款，不用公告猜测入队。未知成交、失租、持仓冲突停止续发，保留原号及待核，不自动重启任务。保留只减和人工交接。回退前停止续批，逐户核清原单、残腿和挂单，备份库及配置后优先回退合入前正式版 v0.374.2。原始开发基线 v0.373.0 保留为备选。见[独立审查及离线测速](reviews/2026-12-24-exdiv-four-leg-desk.md)。
- 不自动决定开平仓、不转账或改杠杆，不并发裸发委托，不操作真实账户和服务器。测速用同一离线立即成交替身，独立报告全批及首腿至对冲发出时间。

### 决策页和执行口径

1. `economics.ts` 逐档消耗开仓、反向退出深度，KORU 和护盾使用各所共同步长。按跨所中价收敛假设计入入场净支出、反向冲击、往返费用和截至快照后 1 小时的结算成本。试算支持指定持有小时数。每股金额优先，否则按 Bitget 中价和比例估算。净收益除以总本金，入场上限和盈亏平衡率按 Bitget KORU 中价名义折算。后续结算沿用当前费率，不保证实际到账或成交。
2. `stress.ts` 以实际选定的两个账户测试 KORU 双向冲击及海力士 ±2% 的九种组合。下行取 5%、设置和派息幅度的最大值。外仓保守占用，未到账股息不抵风险。结合可用资金、双向深度、步长、上限与分档 IM/MM 估算可追加量。缺少账户 MM 时保留试算，不给联合上限。估算不替代持锁后逐批校验。
3. `market.ts`、`monitor.ts` 读取 Bitget 最近 10 条英文公告标题、OKX 公司行动和三所合约状态与结算周期。只提醒和标记变更，不据此推断账户入队。快照前 60 / 5 分钟、只减、费用、风险和到账通过既有飞书队列去重。只读查询不会投递通知。
4. `portfolio.ts` 分离模块归属持仓与账户账单。退出按同场所同合约合计量消耗一次深度。快照前 30 秒留最后一次无外仓的归属估计，跨快照账本版本不一致时留待核。前后各 24 小时按分钟核对账户 USDT 流水，展示最新 60 条及合计。仅将 Bitget 的显式现金股息类型列为账户实收，其他类型或账单不全人工核实。资金费、实收不并入模块退出净额。监测状态存独立库已有 meta 表，图表仅保留本次进程采样。
5. 开平仓按 KORU 单侧名义分批，间隔为上一批核清后的最短等待时间。0 为连续，非零范围 0.1 至 3600 秒。预览摘要包含批次清单和间隔。分时任务落盘后返回任务号，按原请求号和作业查询进度。等待中仍保留锁、续租并可急停。每批复读，异常不追赶漏过的批次。Maker 受理后立即查原号，满成核逐笔，部成先撤余再核差额，首次无成交时在剩余时间充足时最多追加两次核对，仍无成交保留原等待。批间监测沿用持锁核仓，若读到外仓增加会保留其下限并停发。重启停止续批，转人工核清。

## Bitget 四腿复核修复（R3，发布基线 v0.371.2，回退版本 v0.371.1）

- 页面与执行约定：开平按 KORU 单边名义分批、按已核清成交配套，调仓只减多余量，补腿须单独预览。停止续批仍按原号撤余核单。已过快照、盘口过期、可用保证金不足、全仓维持保证金缓冲不足、身份或持仓不明时禁止新增风险。只减保持独立入口，交接不得自动认领外仓。
- 影响范围：`src/exdiv-arb/bitget-koru/` 的预览、定价、订单、账户、市场与持久化，`src/service/exdiv-arb.ts` 与旧 OKX 状态检查，`web/src/exdiv-arb/` 的确认与表单，开发替身、模块单测、浏览器用例和审查记录。保留现有鉴权、唯一写者、UID 锁、L205 及只读限制。
- 失败与回退：在途或证据冲突保留账本、锁与待核提示，禁止盲重发。旧 OKX 有未决或未平时保留隔离。回退前停增仓，核清所有账户、挂单、残腿与在途请求，备份状态及配置，再回退 v0.371.1。旧版有本次审查发现的风险，回退后禁止恢复四腿实盘。
- 落地规则：每次开平只接受一次预览和一个请求号。按 Bitget 单边 KORU 限价和共同步长切批，只有对手所时按该侧计算。先核清 KORU，零成交不建护盾，部分成交按实成配套后停止。每批后核对实仓、挂单和账本，有残腿不得标为完成。调仓只减差额，单独选择补腿才会增仓。条款确认、账户归属版本、对手账户或精确委托清单变化须重新预览。
- 交接与恢复：未决前冻结外仓基数，原号累计成交与逐笔不一致保留待核。单户确认的 `sync_remote` 只能下调原归属，不能认领外仓。旧版 `exdiv-okx-koru.sqlite` 在启动时只读检查，旧账本异常、有仓或有未决时保留 EWY/KORU 占用并挡住四腿 OKX 增仓。遇到历史交接或残腿修复时，即使本地已平也保持隔离。保留原库并按账户、合约、订单原号核对接受窗口结束后的权威终态、逐笔与已记累计成交、外仓基数和成交之后的实仓及挂单。缺少任一证据均不下调归属。旧库不能提供这些证明，本版没有自动解封入口，禁止用旧版修复、交接或删除原库解除占用。
- 继续执行条件：持锁核验在入场、追价和批间复查均保留已见外仓下限。若刚减仓且读数仍高于已核实归属，只把超过减仓前持仓的部分记为新增外仓。只减实成入账时同步写入账户可选字段 `reductionPending`，整批实仓和挂单核验通过后清除。中途异常或重启后仍等待 L233 核对，即使账面已归零也保留占用。核清前禁止再次减仓。停止与发单分开处理，急停重试须重新核对当前任务并显式确认。

- 范围外：不替用户处置实仓，不改杠杆、持仓模式或划转资金，不接入实盘做验证，不部署服务器。

## 2026-12-24 · 替换单所 OKX KORU 为 Bitget 50× 跨所四腿 + 海力士保证金护盾（R3，回滚版本 `v0.367.0`）

- **用户可见行为**：
  - 完整移除旧单所 OKX `KORU − 3×EWY` 专页与执行模块（`src/exdiv-arb/okx-koru/*`、`#/exdiv-arb/okx-koru`、`ExDivOkxKoruTab` / `OkxKoruPoolPanel` / `OkxKoruPreviews`、`exdiv-okx-koru.sqlite` 接线与旧测试），在 `#/exdiv-arb` 中替换为独立页签 **「Bitget 50× 四腿」**（`#/exdiv-arb/bitget-koru`）；原有 `exdiv-arb` 事件日历、`cross-desk`、`koru-monitor`（Direxion `KORU.csv` 穿透监控）与既有页签保持不变。
  - **四腿跨所收息 + 同所全仓海力士护盾**：
    - Bitget 端（50× 档至 $100 万，≤$20 万 75×）：腿 1 **多 `KORUUSDT`**（切价补息 +D，**严禁在 Bitget 做空 `KORUUSDT`**）；腿 3 **空海力士**（默认名义比例 `1.5× Q_KORU`，支持 `split_50_50` 拆分 `SKHYNIXUSDT` + `SKHYUSDT`、`skhynix_only` 或 `skhy_only`，双合约独立计档锁甜点档）。
    - 对手所端（支持 **Binance 单号**（`standard`/`portfolio-margin`）或 **OKX 单号/最多 16 专户池**）：腿 2 **空 `KORUUSDT` / `KORU-USDT-SWAP`**（豁免不扣息）；腿 4 **多海力士**（按基础股数与 Bitget 同合约严格 1:1 匹配，海力士全局净敞口 = 0）。
  - **关键风控与实盘安全边界**：
    - **Bitget 派息队列与条款强门禁**：实盘开仓/加仓前必须显式核实并确认 `KORUUSDT` 在现金股息结算队列内、填写快照时间（如美东收盘 05:00 或盘后 09:00 UTC+8）、结算口径（`estimated` / `announced`）、预期派息率与 `reduce-only` 窗口；条款任一字段修改会递增 `termsRevision` 并清除旧确认，未确认/不匹配/处于只减窗口时阻断实盘开仓（只减平仓与减险修复按 L084 不受阻断）。
    - **除息瞬时 -5% 滞后防爆仓护栏**：实时计算双边分档 IM / MM、可容忍跟踪偏离 %，以及 `(Bitget 权益 − MM) / Q_KORU` 与扣减 `-5%` 切价冲击后的剩余缓冲；默认硬护栏 `(Bitget 权益 − MM) / Q_KORU >= 7.5%`（页面可调，安全下限 `6.0%`，冲击跌幅下限 `5.0%`），低于阈值告警并拦截继续开仓/加仓。
    - **甜点档硬帽与 L205 共用账户保护**：默认 Bitget 单合约 ≤$200k、BN/OKX 海力士单合约 ≤$200k、BN KORU ≤$250k、OKX KORU ≤50,000 股；实时识别外部存量仓位（如 CrossEx 的 BN KORU 空单），计入分档与可用保证金，绝不认领或误平外部仓位；注册 `l205Claims()` 覆盖 `bitget` / `binance` / `okx` 真实 UID，并在在途与 `attention` 期间持锁。
    - **Maker 优先四腿分批与残腿语义**：优先 Post-Only 挂单（尤其占总名义 60% 的海力士腿）+ 有界追价 + 部成撤余零挂单 L234 屏障，再按新鲜双边盘口完成配套对冲（Post-Only 追价后可选 IOC 滑点保护）；发单前同步落盘意图与 23 位确定性 `bk1...` `clOrdId`；超时/查无/撤单回执绝不单独判未成交，按 L039/L093/L212 核清或转 `attention` 锁住涉及合约等待人工确认；提供 `reduceOnly` 只减分批平仓、跨所同品种净敞口监控（KORU / SKHYNIX / SKHY / 总名义偏差）、残腿一键修复预览确认与 L233 ≥3s 双读人工交接（`handoff`）。
    - **实时行情、资金费陷阱与资金配比试算**：实时展示三所 `KORU` / `SKHYNIX` / `SKHY` 盘口深度、跨所基差、资金费率（含除息前冬令时 08:00 UTC+8 负资金费陷阱告警）、各所档位 IM/MM、输入总本金（如 `$60,000`）自动输出 Bitget / 对手所推荐配资比例、安全最大 `Q_KORU`、四腿往返费用与预计净 ROI。
  - **安全与权限**：20 条 `/api/exdiv-arb/bitget-koru/*` 路由（1 GET + 19 POST）全部对 `read-token` 返回 403，且 `/api/exdiv-arb/state` 剥离 `bitgetKoru` 字段；14 条写/凭据路由按 Step-Up `live_start` / `force_unwind` / `emergency_stop` / `wallet_credential` 分级（`open`/`close`/`stop`/`rebalance` 归 `trade` 档）；全部写操作强制 `requestId` 幂等回执。
- **影响面与待改文件**：
  - **删除旧模块与旧测试（22 文件）**：`src/exdiv-arb/okx-koru/*`（9 文件）、`test/exdiv-okx-koru-{client,engine,pool,rebalance,wiring}.test.ts`、`test/helpers/fake-okx-koru.ts`、`web/src/exdiv-arb/{ExDivOkxKoruTab.tsx,OkxKoruPoolPanel.tsx,OkxKoruPreviews.tsx,okx-koru-form.ts,use-okx-koru.ts}`、`web/test/okx-koru-form.test.mjs`、`web/browser/exdiv-okx-koru.test.mjs`。
  - **新增后端隔离子模块与测试**：`src/exdiv-arb/bitget-koru/{types,store,pricing,accounts,market,clients,order-runner,engine}.ts`（独立库 `<dataDir>/exdiv-bitget-koru.sqlite` `user_version=1` 与凭据文件 `<dataDir>/exdiv-bitget-koru-accounts.json` v1，0600 原子写 + L207 核验）、`test/helpers/fake-bitget-koru.ts`、`test/exdiv-bitget-koru-{pricing,clients,engine,pool,wiring}.test.ts`。
  - **修改平台与服务接线**：`src/exdiv-arb/{http,module,scheduler}.ts`、`src/service/{exdiv-arb,domain-assembly,l205-wiring,independent-trade-requests,main}.ts`、`src/security/{step-up,step-up-scope}.ts`、`scripts/dev-exdiv-arb.ts`、`test/{read-token,security-audit,workspace-nav}.test.ts`。
  - **新增与修改前端**：新增 `web/src/exdiv-arb/{bitget-koru-form.ts,use-bitget-koru.ts,BitgetKoruPreviews.tsx,BitgetKoruAccountsPanel.tsx,ExDivBitgetKoruTab.tsx}`、`web/test/bitget-koru-form.test.mjs`、`web/browser/exdiv-bitget-koru.test.mjs`；修改 `web/src/exdiv-arb/{ExDivArbPage.tsx,exdiv-arb-form.ts,exdiv-arb.css}`、`web/src/{api.ts,route-parse.ts}`、`web/src/shared/pending-trade-labels.ts`、`web/test/api.test.mjs`。
  - **文档**：更新 `docs/{exdiv-arb,frontend,module-index}.md`，新增独立审查记录 `docs/reviews/2026-12-24-exdiv-bitget-koru.md`。
  - **明确不改**：`src/live/{bitget,bitget-market,bitget-account,binance,okx,native-symbol-rules}.ts`（零扩散影响现有实盘模块）、`src/crossex/*`（保留 `gate-okx-koru-1x`）、`src/exdiv-arb/{calendar,cross-desk,executor,koru-monitor,store,types}.ts`、`exdiv-arb.sqlite`、`executor-live.sqlite`、`config.json`、`deploy/install.sh` 与历史审查记录 `docs/reviews/2026-12-22-exdiv-okx-koru.md`、`docs/reviews/2026-12-23-exdiv-okx-koru-pool.md`。
- **失败路径与回滚版本（回滚版本 `v0.367.0`，基线 `9a7b8016`）**：
  - `exdiv-bitget-koru.sqlite` 损坏或 `user_version > 1` → 仅降级 `bitget-koru` 子引擎（503 `exdiv_bitget_koru_degraded`）并向 L205 上报 fail-closed，不拖垮 `exdiv-arb` 主模块与 CrossEx。
  - 未确认派息队列/条款变动/处于 `reduce-only` 窗口 → 硬拒绝开仓/加仓，L084 只减与减险修复不受阻断。
  - `(Bitget 权益 − MM) / Q_KORU < minBitgetLagBufferPct` 或 `-5%` 冲击后低于 MM → 告警并硬拦截继续开仓/加仓；试图在 Bitget 开空 `KORUUSDT` → 双层硬拒单。
  - 凭据文件 L207 篡改/非 0600/删档 → 立即清空内存密钥并拒单，有持仓/未决单的 UID 继续保留 L205 占仓声明；存在 `activeJob` 时拒改凭据文件。
  - 远端存在外部存量仓位（L205）→ 计入档位与保证金占用，但只减与修复严格封顶于 `moduleOwnedQty` 与同侧实仓，绝不误平外部仓；对冲失败、超时未知单、成交量冲突或 L234 滞留异常 → 保留意图与锁并转 `attention`，需 `reconcile` / `repair` / L233 双读 `handoff` 人工闭环。
  - 发单后 SQLite 写盘失败置 `ledgerBlocked=true` → 任何故障策略下锁停全模块并告警。
  - **回滚步骤**：先停用在途任务、在 `#/exdiv-arb/bitget-koru` 只减平清全部四腿仓位并核清 `attention` 与远端零挂单；保留所有运行库、配置与备份，不得回到旧执行器处置旧账。按本文顶部的回退基线执行。
- **范围外事项**：
  - 不自动调整三所杠杆倍数、保证金模式或持仓模式，不执行跨所或主/子账户间自动划转；
  - 不开放只读令牌访问 `/api/exdiv-arb/bitget-koru/*`；
  - 不改动 `src/live/*` 全局连接器准入规则、`src/crossex/*`、`deploy/install.sh`；
  - 全程以替身与隔离临时库验收，不触碰真实账户下单、`probes/` 或服务器部署，禁止 WSL。
- **实施与验收回填（2026-12-24，提交 `68f7f307` → `4eded469` → `d369a5f9`）**：
  - 已完整删除旧 `src/exdiv-arb/okx-koru/*`、旧前端组件及旧测试（22 文件，净减逾 22k 行），在 `src/exdiv-arb/bitget-koru/` 内落地独立子引擎与三所薄适配器（不改 `src/live/*` 全局准入规则）；
  - 接线同步覆盖 `src/exdiv-arb/{http,module,scheduler}.ts`、`src/service/{exdiv-arb,domain-assembly,l205-wiring,independent-trade-requests,main,native-accounts-assembly,security-wiring}.ts`、`src/security/{step-up,step-up-scope}.ts` 与 `scripts/dev-exdiv-arb.ts`；L205 provider #5 接入 `exdivBitgetKoruReserveQuotaGroup` 单组原子配额预留（按单边名义额计额）与 `claim.environment`、`engineUsesOilBinance` 独立归因；
  - 经两轮独立只读 R3 审查 + 增量复审 + 终审闭环全部 8 项 P0 与 26 项 P1（详见 [审查记录](reviews/2026-12-24-exdiv-bitget-koru.md)）；`pnpm check`、`pnpm lint:ts`（0 违规）、`web` `tsc`、`pnpm build:web`、定向/回归单测 145/145 与无头 Chrome 1280/390 验收通过。

---

## 2026-12-23 · OKX 原生 1:3 二期（历史已替换，保留记录）：多账户 40× 甜点档凭据池与全局单令牌轮转调度（R3，回滚版本 `v0.358.2`）

- **用户可见行为**：
  - **多账户 40× 甜点档凭据池（无损兼容一期单户）**：扩展 `exdiv-okx-account.json`（上限 16 个专户）支持录入、命名标签、启用/停用、凭据轮换与移除多个 OKX 原生全仓（`cross`）主/子账户 API Key，并支持可选接入平台既有非只读全仓 `native`（`okx-account.json`）/`oil`（`config.oil`）OKX 账户；仅配 1 个账户时与一期行为完全兼容。保存时逐号向 `/api/v5/account/config` 核验真实 UID、`mainUid`、全仓模式（`cross`）、持仓模式（`posMode`）、仅 `read_only,trade` 权限与 IP 白名单，按真实 UID 跨来源严格去重；全池凭据 0600 原子改名落盘 + 每次签名前 L207 文件身份复核；每个启用 UID 按字典序独立持有进程锁与 Linux 抽象套接字跨进程锁并各自执行 L205 跨模块合约互斥与配额检查；严禁资产总账只读 OKX Key；前端与日志仅显示标签与打码 UID/API Key。
  - **单号股数硬帽（锁死 EWY 第 2 档 40× 甜点档）**：支持池级默认与单号覆写硬帽，默认单号 EWY 持仓上限 `935` 股（预留 `15` 股给跨日美股收盘 1:3 补多缓冲，严防越过 `950` 股第 2 档 40× 红线跌落 20×）、KORU 空单上限 `50,000` 股（20× 红线）。开仓单批裁剪精确满足总计划剩余额度、单批上限与单号「当前持仓 + 在途 + 本批 <= 单号股数硬帽」，达帽账户自动标满额移出本轮开仓轮转。收盘补多调仓若将触碰 `950` 股跨档线，自动调仓始终硬顶在 `950` 股并推 `exdiv-arb-fault` 告警；手动调仓默认硬顶拦截（`rebalanceBlockAboveTierLine=true`），关闭硬顶后也须显式勾选确认（`confirmCrossTier950=true` 且纳入请求幂等摘要），绝不静默跨档。
  - **全局单令牌轮转分时调度（Round-Robin Token Scheduler）与故障隔离**：全池共享唯一执行令牌，严禁多账户同秒并发挂 EWY Maker 抢买一或同毫秒并发扫 KORU Taker；任一时刻全池最多 1 个账户挂 1 批 `EWY-USDT-SWAP` Post-Only 限价单，待该号本批成交核清（含部成撤余、L039/L093/L212/L233/L234 零挂单屏障）并由**同一账户**完成 1/3 新鲜指数名义 `KORU-USDT-SWAP` 限价 IOC 对冲、经过批间冷却（`sliceIntervalSec`）与行情/指数/基差/资金费门控复核后，按「当前已建仓水位最低优先」将令牌切换给下一个健康、未满帽且保证金充足的账户继续下一批。单号出现残腿、超时未知待核或保证金告警时立即标 `attention` 冻结续批并推飞书高优告警，支持配置「任意账户异常即暂停全池（`pause_all`，默认保守）」或「隔离故障号、其余健康账户继续轮转（`isolate_faulty`）」；进程重启按各号 UID 与原确定性 `clOrdId` 独立核清在途单，绝不跨账号混账。美股收盘 1:3 调仓（含 12/24 半日市及 `2026-12-29 09:00 UTC+8` 切价门控，强制先串行减多并 L234 归零再串行加多）、池级按比例分批只减/一键全平、单号独立只减/残腿修复/L233 人工交接全部走全局单令牌串行执行，杜绝同主号下跨子账户反向挂单触发 OKX 自成交保护（SMP）。
  - **前端面板升级（`#/exdiv-arb/okx-koru`）**：新增「多账户池与甜点档总览」区与多账户明细表，汇总全池总 EWY/KORU 股数与名义额、全池合计 IM/MM 与综合有效杠杆、当前持令牌活跃账户与轮转进度、故障隔离策略切换，逐行展示各号标签、打码 UID、EWY 股数/硬帽余量（如 `935/950 股 · 40× 档`）、KORU 股数（`20× 档`）、IM/MM 缓冲率、1:3 配平偏差、状态徽标与单号启停/只减/残腿修复/L233 人工交接入口；开/平/调预演确认（`requestId` 幂等）清晰展示池级目标在各启用账户间的分摊、预计封顶股数与所处杠杆档位；严守零内联 `style=`、零 `<script>`、严格 CSP 与 1280px/390px 双视口零横向溢出。
- **影响面与待改文件**：
  - **后端核心与模块化拆分**：修改 `src/exdiv-arb/okx-koru/{types,okx-client,okx-accounts,pricing,store,engine}.ts`，新增 `src/exdiv-arb/okx-koru/{order-runner,pool-scheduler}.ts`；`<dataDir>/exdiv-okx-koru.sqlite` 升级至 `user_version=2`（单事务无损迁入一期单账户持仓/未决单/L234 屏障至按真实 UID 隔离的 `pool_accounts`、`account_positions` 与 `orders.uid`，同时维护 `ledger_state` 汇总镜像）；`<dataDir>/exdiv-okx-account.json` 兼容一期 v1 单户与二期 v2 凭据池。
  - **服务装配与安全接线**：`src/exdiv-arb/http.ts`（新增 4 条池管理路由与按 `accountId` 路由参数）、`src/security/step-up.ts`、`src/service/{l205-wiring,native-accounts-assembly,exdiv-arb,security-wiring}.ts`。
  - **前端、测试与文档**：修改 `web/src/exdiv-arb/{ExDivOkxKoruTab.tsx,use-okx-koru.ts,okx-koru-form.ts,exdiv-arb.css}`，新增 `web/src/exdiv-arb/{OkxKoruPoolPanel.tsx,OkxKoruPreviews.tsx}`，`web/src/shared/pending-trade-labels.ts`；升级 `test/helpers/fake-okx-koru.ts`，新增 `test/exdiv-okx-koru-pool.test.ts`，扩展 `test/{exdiv-okx-koru-wiring,security-audit,read-token}.test.ts`、`web/test/okx-koru-form.test.mjs`、`web/browser/exdiv-okx-koru.test.mjs`；更新 `docs/{exdiv-arb,frontend,module-index}.md` 并归档 `docs/reviews/` 独立 R3 审查记录。
  - **明确不改**：`exdiv-arb.sqlite` 表结构与 `EXDIV_SCHEMA_VERSION=1`、`executor-live.sqlite`、`src/live/okx.ts`、`src/exdiv-arb/{executor,store,cross-desk}.ts`、`src/crossex/*`、`src/varlighter/*`、`config.json`、`deploy/install.sh`。
- **失败路径与回滚方案（回滚版本 `v0.358.2`）**：
  - `exdiv-okx-koru.sqlite` 损坏或 `user_version > 2` → 仅降级 OKX 1:3 子引擎（返回 503 `exdiv_okx_degraded`）并向 L205 上报 `accountKey='*'` fail-closed，不影响 CrossEx 与主服务其他模块。
  - 凭据池文件触发 L207 删档/篡改/非 600 权限 → 立即清空全池专户内存密钥，所有签名前复核抛 409 `okx_account_revoked` 零发单，已有持仓或未决单的 UID 仍保持 L205 占仓声明；存在 `activeJob` 时拒改凭据文件（409 `job_in_progress`）。
  - 多 UID 按字典序加锁遇冲突 → 自动回滚释放已占锁并抛 409 `uid_lock_busy` 零发单；任一参与 UID 命中 L205 跨模块冲突或配额不足 → 零发单并释放全部配额预留。
  - 发单后 SQLite 落盘失败置 `memoryLedgerBlocked=true` → 任何故障策略下均立即锁停全池并告警；单号残腿、对冲重试耗尽、未知超时、L234 滞留异常或保证金告警 → 故障号立转 `attention` 并经两阶段 `pending_alert_handoffs` + `notifyOnce` 推 `exdiv-arb-fault` 告警，`pause_all` 下停全池，`isolate_faulty` 下仅隔离故障号继续健康号轮转。
  - 进程崩溃重启 → 仅对存在未决单或崩溃时持令牌的 UID 标 `attention`（缺持令牌记录时 fail-closed 标全参与号），其余已齐平健康账户保持 `open`；零自动发单/撤单，须按账户与原 `clOrdId` 人工 `reconcile`/`repair`/`handoff`。
  - **回滚步骤**：先在 `#/exdiv-arb/okx-koru` 关闭收盘自动调仓开关、停止在途任务，将全池所有账户的 `EWY-USDT-SWAP`/`KORU-USDT-SWAP` 持仓只减平清并核清全部 `attention` 与远端零挂单；确认全池空仓无未决后，归档移走 `<dataDir>/exdiv-okx-koru.sqlite*`（若已落盘 v2 多号凭据文件亦归档 `<dataDir>/exdiv-okx-account.json`），再执行 `sudo bash install.sh --version v0.358.2`（`v0.358.2` 对 `user_version > 1` 严格 fail-closed，物理杜绝带多号持仓误回滚脑裂；主库、`exdiv-arb.sqlite` 与 `config.json` 零迁移无损回退）。
- **范围外事项**：
  - 不自动修改 OKX 杠杆倍数、全仓/逐仓保证金模式或单双向持仓模式；
  - 不执行跨交易所或主/子账户间的自动资金划转；
  - 不对只读令牌开放 `/api/exdiv-arb/okx-koru/*`（含新增 4 条池管理路由统一 403）；
  - 不修改 CrossEx、Binance/HL 旧实盘状态机、`src/live/okx.ts` 与 `deploy/install.sh`；
  - 不在开发与验证阶段连接真实 OKX 实盘账户或向线上服务器同步/部署代码。

---

## 资金费周期与已授权持仓减险（#267、#274、#283，R3，回滚 v0.358.0）

- 行为。币安只有在有效的资金费周期目录中缺项时才采用 8 小时。目录失效或周期非法时单期费率与盘口、指数仍按各自时效展示，日化成本不可用，启用日化成本阈值时暂停自动加多。旧原生任务核单以原始动作区分开仓和只减。CrossEx 到期只减退出按带仓调杠杆契约核查，仅有杠杆结果待核时允许使用原授权退出。
- 影响面。限于 `src/exdiv-arb/{types,market-feed,pricing,koru-monitor,executor,cross-desk}.ts`、`test/exdiv-arb-*.test.ts`、`web/src/exdiv-arb/` 的表单格式、机会榜、收益标签与对应测试。沿用单腿文字展示未知周期，隐藏无法计算的持仓成本和收益，保留既有布局与接口编号。
- 失败与回退。查无次数、观察窗、双腿实仓及挂单、原账户与合约独占任一不满足均保留待核。专户失锁、账本故障、未决委托或授权不符时不交接退出。保留杠杆原号，禁止重复派发。回退前停用自动规则和调仓，核清未决委托、杠杆及归属持仓后回退到 `v0.358.0`（基线 `e77e1a26`），无需迁移配置与账本。
- 范围外。不开启旧原生实盘入口，不改变新开仓、手动确认、授权及同账户保护，不操作真实账户或服务器。

### 离线复现与处理

- #267。原生回放中，冷启动 `fundingInfo` 返回 503 时旧版本继续加多，目录到期也仍报 45 bp。现在从目录请求发起算 10 分钟，失败或非法数据不沿用旧表，下次重新读取。单期 EWY 净付 5 bp、KORU 为零，4 小时日化 90 bp，超过 75 bp 时告警并拦截自动加多。有效 8 小时日化 45 bp。每笔加多在发送前重查启用的日化护栏，后续拆单重取双腿。只减保持原条件。正式服务继续禁用旧原生实盘入口。
- #274。旧原生核单在实仓核对前与写入事务内使用同一动作。双币安腿须等两份数量规则返回后再读原账户快照，避免沿用等待前的仓位和挂单。平仓或 EWY 减多须有对应只减子单才按 `close` 检查，开仓和加多仍按 `open`。离线核实无关模块故障时，0.01 股步长的实仓差 0.005 股可收敛，差 0.0051 股、同标的有挂单、凭据或占用变化均不收敛。
- #283。用 CrossEx 真实服务逻辑、临时账本和模拟交易所确认，旧版杠杆先核实可退出，仍待核则到期静默跳过。现在按 `l205Claims()` 核对同 UID 锁及账本后走原有预览、交接和只减流程。失锁时保留开仓交接记录，规则显示原因。恢复后两种核实顺序都只发一组退出单，暂停、重启和重复调度不重建任务。以上不代表生产账户发生过同类事件。

## 2026-12-22 · OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利（R3，回滚版本 `v0.354.0`）

- **用户可见行为**：
  - 在 `#/exdiv-arb` 新增独立页签 **「OKX 原生 1:3」**（`#/exdiv-arb/okx-koru`，进入该页签时隐藏 CrossEx 实盘面板防误操作，原有 CrossEx 实盘、Shadow 模拟盘与旧实仓核对页签行为不变）。
  - **OKX 原生全仓账户**：支持在页面录入专用 OKX 主/子账户 API Key（`<dataDir>/exdiv-okx-account.json`，0600 原子落盘 + L207 每次读写文件身份核验，保存前通过 `/api/v5/account/config` 核验 UID、仅 `read_only,trade` 权限、严格 IP 白名单、`acctLv` 2/3 与持仓模式），或显式切换复用平台既有全仓 `native`（`okx-account.json`）/`oil`（`config.oil`）OKX 账户；仅允许全仓 `cross` 模式，明确提示资产账本只读 OKX 凭据不可下单。
  - **实时双腿行情与成本试算**：直接读取 OKX 公开 `instruments`、`market/books`（20 档）、`market/index-tickers`（底层 `EWY-USDT` / `KORU-USDT` 指数价，保留保守来源时间戳）与 `public/funding-rate`（8h 周期，±1% 上限）；严格对齐实查合约规格（`EWY-USDT-SWAP`: `ctVal=1, ctMult=1, lotSz=0.01, minSz=0.01, tickSz=0.01, lever=50, maxMktSz=1400, maxLmtAmt=20000000, groupId=4, instCategory=3`；`KORU-USDT-SWAP`: `ctVal=1, ctMult=1, lotSz=0.01, minSz=0.01, tickSz=0.001, lever=20, maxMktSz=47000, maxLmtAmt=20000000, groupId=4, instCategory=3`）；支持页面配置实际账户 Maker/Taker 费率（默认 groupId=4 普通档 `2 bp / 5 bp`）实时试算往返总成本、进场贴水与日化净资金费。
  - **分时拆批开仓（3× EWY Maker 买 + 1× KORU Taker 卖）**：预览确认经 `requestId` 幂等提交并受 Step-Up 保护；首腿在 `EWY-USDT-SWAP`（75% 组合名义）下 `post_only` 限价买单，支持买一排位、有界追价与 Post-Only 被拒（`cancelSource=31`）重挂；每批确认新增成交（含部分成交撤余核清与 L234 挂单列表滞留有界核清）后，秒级按双腿新鲜指数价换算 1/3 名义量向 `KORU-USDT-SWAP` 发带滑点保护的限价 IOC 卖单对冲空腿（缺新鲜指数价 fail-closed，绝不回退 `mid`/`markPrice`）。
  - **只减平仓（reduceOnly）**：支持一键带入全仓退出与按比例/数量分批平仓；首腿在 `EWY-USDT-SWAP` 挂只减 `post_only` 卖单，成交核清后秒级向 `KORU-USDT-SWAP` 发带滑点保护的只减限价 IOC 买单；遵循 L084 不受开仓切价窗口与开仓 L205 配额阻断。
  - **美股收盘 EWY 单腿调仓与残腿/未决修复**：复用美东交易日历自动适配常规 `16:00 ET`、半日市（`12/24 13:00 ET`）及 `2026-12-29 09:00 UTC+8` 切价门控，按双腿新鲜指数价核算 `3 × Q_KORU × P_idx,KORU − Q_EWY × P_idx,EWY` 的 EWY 单腿调仓（手动预览确认 + 默认关闭的自动开关；跌市减多放行、涨市加多受名义/倍数/可用保证金/贴水与资金费四道护栏保护）；提供残腿与未决任务的原号核单（`reconcile`）、限价补齐（`hedge_fill`）、只减修复（`reduce_residual`）及 L233 间隔 ≥3 秒两次零挂单独立复核人工交接（`handoff`）。
- **影响面与待改文件**：
  - **新增后端隔离目录**：`src/exdiv-arb/okx-koru/{types,okx-client,okx-market,okx-accounts,pricing,store,engine}.ts`、独立状态库 `<dataDir>/exdiv-okx-koru.sqlite`（`WAL` + `synchronous=FULL` + `user_version=1`，确定性 25 位 `ek1...` `clOrdId`）与独立凭据 `<dataDir>/exdiv-okx-account.json`（0600 权限）。
  - **最小接入修改**：`src/exdiv-arb/{http,scheduler}.ts`、`src/service/{exdiv-arb,domain-assembly,l205-wiring,native-accounts-assembly,feishu-alerts,security-wiring}.ts`、`src/security/step-up.ts`、`scripts/dev-exdiv-arb.ts`。
  - **前端与测试文档**：新增 `web/src/exdiv-arb/{ExDivOkxKoruTab.tsx,okx-koru-form.ts,use-okx-koru.ts}`、`test/helpers/fake-okx-koru.ts`、`test/exdiv-okx-koru-{client,engine,rebalance,wiring}.test.ts`、`web/test/okx-koru-form.test.mjs`、`web/browser/exdiv-okx-koru.test.mjs`；修改 `web/src/{route-parse.ts,api.ts}`、`web/src/exdiv-arb/{ExDivArbPage.tsx,exdiv-arb-form.ts,exdiv-arb.css}`、`test/{security-audit,read-token}.test.ts`、`docs/{exdiv-arb,frontend,module-index}.md`。
  - **明确不改**：`exdiv-arb.sqlite` 表结构与 `EXDIV_SCHEMA_VERSION=1`、`executor-live.sqlite`、`src/live/okx.ts`、`src/exdiv-arb/{executor,store,cross-desk}.ts`、`src/crossex/*`、`src/varlighter/*`、`config.json`、`deploy/install.sh`。
- **失败路径与回滚方案（回滚版本 `v0.354.0`）**：
  - `exdiv-okx-koru.sqlite` 损坏或 `user_version > 1` → 仅降级 OKX 1:3 子引擎（返回 503 `exdiv_okx_degraded`）并向 L205 上报 fail-closed，不影响 CrossEx 与主服务其他模块。
  - 缺新鲜指数价、双腿盘口过期或时间窗差超限、非全仓模式、L207 凭据失效、同 UID 进程锁冲突、远端存在未归属实仓/挂单或与 `native-spread`/`oil` 触发 L205 冲突 → 一律 fail-closed 零发单。
  - 发单前先在 `BEGIN IMMEDIATE` + `synchronous=FULL` 事务落盘意图与确定性 `clOrdId` 并核验主写者租约；发单前落盘失败零发单；发单后写盘失败立即置 `ledgerBlocked=true` 停发新单并告警。
  - 超时/5xx/回报畸形/身份冲突一律记 `uncertain` 绝不盲目重发，按原 `clOrdId` 查单与 `trade/fills` 分页核验（L039/L093：满观察窗且连续 ≥3 次无反证查无才判未建单）；撤单后 `orders-pending` 滞留刚结清本单按 L234 严格全字段短窗有界重读，陌生挂单或矛盾 0 重试转 `attention`。
  - 首腿已有成交但对冲受阻、重试耗尽、指数失联或服务重启存在未决订单 → 立即停发续批、仓位与任务标 `attention`、保留 L205 与同 UID 锁、推送 `exdiv-arb-fault` 飞书高优告警（经两阶段 `pending_alert_handoffs` + `notifyOnce` 幂等交接）。
  - **回滚步骤**：先在 `#/exdiv-arb/okx-koru` 关闭收盘自动调仓开关、停止在途任务并核清所有 `attention` 与 OKX `EWY-USDT-SWAP`/`KORU-USDT-SWAP` 持仓与挂单，确认无在途后执行 `sudo bash install.sh --version v0.354.0`；旧版完全不读取 `exdiv-okx-koru.sqlite` 与 `exdiv-okx-account.json`，主库、`exdiv-arb.sqlite` 与 `config.json` 零迁移无损回退。
- **范围外事项**：
  - 不自动修改 OKX 杠杆倍数或全仓/逐仓保证金模式；
  - 不执行跨所或主/子账户间自动资金划转；
  - 不对只读令牌开放 `/api/exdiv-arb/okx-koru/*` 路由（统一 403）；
  - 不修改 CrossEx、Binance/HL 旧实盘状态机与 `src/live/okx.ts` 既有契约；
  - 不在开发与验证阶段连接真实 OKX 实盘账户或向线上服务器同步/部署代码。

---

## 2026-12-21 · CrossEx 专属实盘与收盘配平（R3）

- **用户行为**　现有 A、B、C 事件与规则匹配 CrossEx 在售永续合约。比较同所、跨所双空，同标的收息和除息前反向资金费组合。按真实深度、步长、费率周期、往返费、预计退出和失败损失展示股数、净收益及盈亏比。飞书仅提醒达到条件的组合。SQQQ/TQQQ 使用最新交易日收盘净值，除息前最后收盘扣除已核实分配。收盘配平单独授权，默认关闭。
- **影响范围**　`src/exdiv-arb/` 的事件、规则、报价、调度、告警、HTTP 与旧执行闸口，`src/service/{domain-assembly,exdiv-arb}.ts` 接入同一 CrossEx 实例，`src/crossex/` 的市场、计划、双腿定价、发单复核和调仓，`web/src/exdiv-arb/` 与相关测试。沿用已有 JSON、编号回执、CrossEx 专户锁、配额与唯一账本。
- **失败与回滚**　目录不能唯一匹配、跨期旧值、账户变化、旧授权、缺腿、旧实仓或未决均阻断新开，不回落到原生下单。旧实仓只保留原号核对及人工交接，不自动改归属。回滚先停用两模块自动授权，核清在途、退出新增组合并关闭旧直连自动规则，确认无未决后按标准流程回退至 v0.349.0。旧版有直连能力，不得带启用的实盘规则回滚。
- **范围外**　不扩展 CrossEx 实盘白名单，不认领外部仓，不复用旧实盘授权，不直接接入 Bitget、bStocks 或推断 TQQQX 代码映射，不操作真实账户和服务器。下文原生执行流程仅用于描述旧记录与历史版本。

### R3 复审后调整

退出资格由持仓的开仓授权序号和除息库的交接记录共同证明。最近任务可能被手动减仓覆盖，不能据此恢复资格。`cross-desk.ts` 在同一事务内校验原序号并写入退出序号，随后才提交 CrossEx。已交接的分批退出沿用原任务，停止后即使手动减仓或重启也不再新建。交接结果不明时沿原号核对。报价按事件独立取齐后立即评价，共用 `cross-pricing.ts` 的实际截止时间安排优先级。补测同类宽窗口慢源和持仓交接，范围与回滚同上。

### 运行与核对

1. 在 `#/crossex` 配置专户，进入 `#/exdiv-arb/desk` 选事件。默认监控，未绑定专户可查看公开行情。每轮约 3 秒，前序请求未完成时不并发启动下一轮。只用十分钟内在售目录的唯一精确代码，按 CrossEx 可交易市场过滤。双腿盘口最多 6 秒且相差不超过 2 秒，标记、规格、资金费分别限 12、30、120 秒。任一必要数据缺失、过期或时序不符即撤掉达标标记。
2. 在事件里核实本期的金额及结算条款，涉及 Bybit 豁免或 Gate 每股净入账时单独确认。设好费率、额度和风控。实盘规则保存前确认专户、方向、组合、每批和累计上限。旧规则自动参与匹配和测算，原授权不迁移。换户、修改参数或事件后重新核对。排名变化只改变推荐，不会自动把已授权策略换到别的交易所。
3. 规则未指定时，入场窗口从切价前 180 分钟开始，最迟切价前 5 分钟结束，特殊分红按更早的开仓限制执行。通常切价后 15 分钟退出。反向资金费组合提前 60 分钟退出，且不计分红。手动单自行在 CrossEx 平仓。停用或删除自动规则会停止自动退出，手动停止退出任务后不自动重启，请核清余仓。
4. TQQQ/SQQQ 双空可单独授权收盘配平。按纽约交易日历含提前收市，在实际收盘后 3 小时内等待 ProShares 同日净值，按两份基金每股净值之比重算 B 股数。除息前最后交易日先扣两边确认分配。偏离达到 0.5% 且差额达到 10 USD 才考虑调整，变化超过入场比值 30% 时停下核查拆分等事项。只调 B 腿，部分成交须重读实仓。通用调仓只可关闭此授权。未决、急停、净值迟到或额度不足时保留核对。
5. 机会提醒走已有飞书通知队列，默认开启且需平台已配置机器人。只取每个事件当轮达标的最高净盈亏比组合，以事件及截止时间去重 4 小时。入队失败只在下一次仍然达标时使用最新组合重试，交接确认失败沿用原号。提醒是行情条件，账户、配额和成交条件仍在预览和发送时核对。

### 测算口径与风险

- 同所及跨所双空按各腿可下单步长计算。A 路径按指数价和倍数折算，普通 B 按名义比，C 路径仅匹配同标的 `xyz` 与 Binance。收息及反向费差要求同股共同步长。实际数量偏离目标超过 1% 时阻断开仓。
- 单批默认按 A 腿 500 USD、上限 2,000 USD，双腿各按进出盘口深度估算。净收益为事件毛额减入场基差、退出摩擦、两腿往返手续费、资金费和配平预留。默认单边费率 7.5 bp，双空配平预留 5 bp。资金费为正代表支出，按当前费率延续到预计退出，考虑各腿结算时间和已知特殊窗口。实际费率、到账、流动性、币种汇率和成交价均可能变化。
- 净盈亏比为预计净收益除以压力损失。压力情景假设事件收益为零、资金费只付不收、交易成本不计有利净抵扣，另加 A 腿名义 30 bp。该情景不覆盖全部尾部风险。提醒默认最低净收益 60 bp，最低净盈亏比 1 倍。自动规则另按自身最低净收益和单期资金费限额执行。两笔 FOK 顺序发出，无法保证两腿同时成交。发现残腿、回执不明、数量变更或风险条件冲突时按原号核对，禁止重复发单。

### 以下为历史版本记录

> **状态**：已实现（含 R3 双路审查与闭环修复）
> **风险等级：R3（高风险）** — 涉及 Binance TradFi 永续与 Hyperliquid HIP-3（`xyz:`）真实资金双腿开平仓下单、账户凭据与并发写边界、L205 同账户跨模块隔离及独立状态库持久化。
> **回滚基线**：`v0.256.0`（`sudo bash install.sh --version v0.256.0`）。

---

## 行情真实采样时效与告警可靠交接修复（#239、#240，R3，回滚版本 v0.326.1）

- **要改变的用户可见行为**：
  - **严格保留盘口与指数真实采样/来源时间（#239）**：`market-feed.ts` 并行请求 Binance `depth`、`premiumIndex` 与可选 `ticker/24hr` 时，按各必需响应各自的发起/到达时刻与交易所来源时间（`depth.E`/`depth.T`、`premiumIndex.time`、Hyperliquid `l2Book.time` 与 `metaAndAssetCtxs` 采样时间）取保守最早值写入 `receivedAt` 及分项时间戳（`bookReceivedAt` / `indexReceivedAt` / `bookSourceTimeMs` / `indexSourceTimeMs`）；可选 `ticker/24hr` 延迟或失败绝不再重写、延后盘口或指数的 `receivedAt`，且交易所领先本机时钟的来源时间不能延长 TTL。所有调仓、开仓预览、确认、拆单刷新及 `beforeSend` 门禁统一按该保守时间判龄，在 `maxQuoteAgeMs=3000` 等合法配置下，任一延迟或过期样本均 fail-closed 零发单。
  - **跨库告警持久交接与幂等去重（#240）**：KORU 监控（含 30 天阶梯稀释封存）、机会提醒及调仓护栏告警改为两阶段交接：先在 `exdiv-arb.sqlite` 的 `meta.pending_alert_handoffs` 落盘带稳定 `deliveryKey` 的待交接记录，再通过 `notifier.notifyOnce(deliveryKey, text, category)` 与通知库 `outbox`/`once` 同事务幂等入队，确认不抛错后再在同一事务内写 `alert_dedup` 冷却并清除待交接项。明确关闭/无机器人策略：模块内 `alertOpportunityEnabled=false` 或过切价活动结束（`now >= cutoffUtcMs`）时丢弃未交接的机会/监控待发项且零入队；平台飞书类别关闭或未配置机器人时由 `notifyOnce` 幂等记日志/抑制后按已交接封存冷却，避免每轮无限重试。
- **影响面与待改文件**：
  - 后端与接线：`src/exdiv-arb/{types,market-feed,pricing,koru-monitor,store,executor}.ts`、`src/service/exdiv-arb.ts`、`src/service/domain-assembly.ts`（零 DDL 变更，保持 `EXDIV_SCHEMA_VERSION = 1`，复用既有 `meta` 表与 `notifier.notifyOnce`，不修改 `src/service/feishu.ts`）。
  - 测试与文档：`test/exdiv-arb-rebalance.test.ts`、`test/exdiv-arb-koru-monitor.test.ts` 及本文档。
- **失败路径与回滚至 `v0.326.1`**：
  - 必需响应延迟、源时间过期或时间戳畸形 → 判陈旧或报错拒单，自动与手动调仓及后续拆单均零发单。
  - 通知库 `outbox` 写入失败 → `notifyOnce` 回滚且不写 `alert_dedup`，保留待交接记录，恢复或重启后以同 `deliveryKey` 补交；`outbox` 入队成功后但 `alert_dedup` 写入失败或崩溃 → 重启重放同 `deliveryKey` 命中 `once` 幂等去重（`outbox` 严格仅 1 条）并补写冷却。
  - **回滚步骤**：停用自动规则与调仓，确认无在途任务后执行 `sudo bash install.sh --version v0.326.1`；`EXDIV_SCHEMA_VERSION` 保持 `1`，旧版自动忽略 `meta.pending_alert_handoffs` 与新增可选时间戳字段，无需数据迁移。
- **明确不做**：不改动 `src/service/feishu.ts` 公共契约（留给独立任务）、不扩大默认 `maxQuoteAgeMs`、不更改前端布局或发单状态机。

---

## KORU/EWY 仅 EWY 侧实盘自动调仓与开仓口径修正（R3，回滚版本 v0.301.0）

- **要改变的用户可见行为**：
  - **仅 EWY 侧实盘自动/手动单腿调仓**：面向 `KORUUSDT` 空单 + `EWYUSDT` 多单的 `live` 实盘持仓（不做 `shadow` 调仓分支），新增美股收盘前窗口自动调仓（默认关闭，须在机会榜「KORU 实物穿透监控」面板保存开启，自动适配 `12/24` 等 `13:00 ET` 提前收盘，休市日与过 `2026-12-29` 切价不运行，按美东日期 `nyDate` 每天最多自动完成一轮）与手动「预览 → 确认」一键单腿调仓入口。
  - **严格指数价与非对称护栏（减险放行、加仓设闸）**：目标仓位严格以双腿新鲜币安 `indexPrice` 核算 `3 × Q_KORU × P_idx,KORU - Q_EWY × P_idx,EWY`（缺新鲜指数价 fail-closed 拒单，绝不回退 `mid`/`markPrice`）；死区内跳过。跌市减多 `EWYUSDT`（`reduceOnly: true`）永远放行；涨市加多 `EWYUSDT` 受三道硬护栏限制（EWY 名义/初始倍数上限、币安可用保证金底线、可选高贴水兑现/高日化合成资金费暂停），触顶仅停加多并推飞书高优告警（不标仓位 `attention`，也不锁死当日 `nyDate`，待人工补保证金或调高上限后同窗口可继续执行）。
  - **发单前实仓交叉核对、全账户共享合约归属校验与异常恢复**：发单前强制校验目标仓位所用币安合约在全账户内唯一归属（无其他活跃实盘仓位如路径 C `EWYUSDT` 共用合约、无跨 `positionId` 在途实盘任务、无外部 `oil` L205 冲突，且本地双腿数量均 `> 0`），并读取币安真实 `positionRisk` 与 `openOrders` 交叉核对；共享合约冲突时按 `blocked_multi_pos` / `blocked_l205`（手动 409 `multiple_open_positions` / `external_conflict`）拒绝且绝不误标 `attention`；实仓失配、存在远端挂单或反向仓时在事务内校验仓位哈希未变且无并发在途任务后零发单标 `attention`、保留 L205 锁并推 `exdiv-arb-fault`。调仓拆单逐笔及 `beforeSend` 复核盘口新鲜度、预览有效期、实盘模式、自动开关与配置版本（减多按 L084 仅在切出实盘或关闭自动开关时停发），跑满单轮最大拆单数仍有余量记 `partial_stopped`。补齐实盘 `attention` 恢复闭环：`reconcilePosition` 与 `syncPositionFromRemote` 均接入 `pendingConfirmations` 并发幂等复用且全部分支事务内落盘回执（`position_busy` 绝不写永久 `rejected`）；`reconcilePosition` 无未决任务分支校验币安合约唯一归属并重查实仓，有未决 `open` 任务核实两腿成交时自动合入同事件主仓并按 `openLeg2IndexPrice` 补全 `initialLeg2NotionalUsd`；部分平仓与 `syncPositionFromRemote` 按实仓变更等比缩放 `initialLeg2NotionalUsd`。
  - **开仓口径修正与合仓**：路径 A 净收益计入 `leg1` 相对 `indexPrice` 贴水成本 `entryBasisBp = max(0, (indexPrice - mid) / mid * 10000)`，并按指数价换算有效二腿名义比例 `effectiveRatio` 核算 `notionalLeg2Usd`、二腿手续费、滑点与资金费；路径 A 开仓预览与实盘二腿对冲在双腿有新鲜 `indexPrice` 时严格按 `1 : ratio` 指数价名义对齐；自动规则新增分批建仓冷却 `sliceCooldownSeconds`；同 `(eventId, mode)` 成功完成的开仓自动合入单条活跃 `open` 主仓位（精确十进制累加数量、加权均价、记录 `initialLeg2NotionalUsd`、递增 `revision` 作废旧预览，逐笔审计保留于 `jobs`/`job_legs`；开仓转 `attention` 仍独立隔离）。`stateView().recentJobs` 合并全部在途/异常任务，防止超过 40 条历史任务时漏显未决任务。
- **影响面与涉及文件**：
  - 后端核心：`src/exdiv-arb/{types,store,pricing,market-feed,koru-monitor,executor,scheduler,http}.ts`（零 DDL 变更，保持 `EXDIV_SCHEMA_VERSION = 1`，新增配置/运行态落盘至 `meta` 表 `koru_rebalance_config`、`koru_rebalance_state` 及既有 JSON 扩展字段）。
  - 服务接线：`src/service/main.ts`（将 `apyx.drain()` 与 `exdivArb.drain()` 合并为单一并发排空步骤并前移至 `notifier.flush()` 之前，独立记录异常且避免双模块串行停机超时逼近 `TimeoutStopSec=30`）、`src/service/feishu-alerts.ts`（补充告警说明文案）。
  - 前端与替身：`web/src/{api.ts,DomainTradeRecovery.tsx,exdiv-arb-form.ts,ExDivArbPage.tsx,styles.css}`、`scripts/dev-exdiv-arb.ts`。
  - 测试与文档：`test/exdiv-arb-{pricing,koru-monitor,executor,rebalance}.test.ts`、`web/test/{api,exdiv-arb-form}.test.mjs`、`docs/exdiv-arb.md`、`docs/frontend.md`。
  - 明确不改：`executor-live.sqlite`、`src/live/binance.ts`、`src/exdiv-arb/hl-xyz-client.ts`、`deploy/install.sh` 及其他交易模块。
- **失败路径与回滚至 `v0.301.0`**：
  - 缺新鲜 `indexPrice` / 盘口过期 / 实仓接口失败 → fail-closed 拒单。
  - 多笔拆单 IOC 途中任一笔超时/5xx/`uncertain` → 立即停发后续拆单，使用独立超时按原 `clientOrderId` 有界核单；仍未知则按 `rebalanceStart` + 已确认成交幂等记账、标 `attention`、保 L205 锁、锁当日 `lastAutoNyDate` 并发 `exdiv-arb-fault`。重启 `recoverInFlight` 对未决 `rebalance` 任务同样只查不发转 `attention`。
  - 旧库已存在多条活跃 live `KORU/EWY` `open` 仓位时，调仓 fail-closed 拒绝（`multiple_open_positions`）不标 `attention`，待先平仓归并；新开仓合入最老主仓。
  - **回滚步骤**：页面关闭 KORU 自动调仓开关，核清在途调仓任务与 `attention` 仓位，直接执行 `sudo bash install.sh --version v0.301.0`；`EXDIV_SCHEMA_VERSION` 保持 `1`，旧版忽略新增 `meta` 键与扩展字段，无需迁移库结构或配置。
- **明确不做**：
  - 不做 `shadow` 模式的自动/手动 EWY 调仓；
  - 不自动减空或止盈 `KORUUSDT`（触及加多护栏时仅停加多并发飞书提醒，交由人工决定）；
  - 不自动修改币安杠杆倍数、保证金模式或划转资金；
  - 不在启动时强行合并旧库既有的多条历史 `open` 仓位行。

## KORU 实物穿透监控与飞书提醒（R2，回滚版本 v0.293.0）

- **行为与边界**：新增只读模块 `src/exdiv-arb/koru-monitor.ts`，周期性拉取 Direxion 官方 `KORU.csv`（限 `256 KiB`、拦截非 CSV/HTML、仅累加实物 `EWY` 排除 `EWY SWAP` 腿），结合 2026-12-14 锁定股息池（`2,832,553 × $16.081677 ≈ $4,555.22 万`，基线流通股 `111,298,482`）与币安 `KORUUSDT`/`EWYUSDT` 盘口及指数价，实时计算份额稀释率、毛/保守穿透每股估值（扣 `60–100 bp` 费率与净投资赤字；优先币安新鲜指数价，缺席回退 CSV 隐含净值）、永续贴水与兑现进度、合成 `空 1x KORU + 多 3x EWY` 单期/日化净资金费成本，以及美股收盘前（常规 `16:00 ET`、平安夜等提前收盘日 `13:00 ET`）按双腿新鲜币安 `indexPrice` 核算的 `EWY` 调仓建议（缺新鲜指数价时返回 `index_unavailable`，绝不回退 `mid`/`markPrice`）。**严守纯观察边界**：估算结果绝不写回 `events.leg1.dividendUsd` 或自动触发实盘开仓；内置种子 `seed-a-koru-ewy-2026-12-29`（`seeded_v4` 补入，不修改任何既有事件）保持 `leg1.dividendUsd = 0`，待 12/28 官宣后人工录入。
- **独立刷新与 5 类飞书提醒**：`scheduler.ts` 拆为并发双循环，KORU 持仓独立刷新（成功 30 分钟冷却、失败 5 分钟退避、单飞合并、`anySignal` 10 秒超时、保留上次有效快照并落盘 `meta.koru_holdings_cache`），绝不阻塞 15 秒主行情与自动规则循环。受 `settings.alertOpportunityEnabled` 与 2026-12-29 切价时刻门控（切价后全静默），在既有 `exdiv-arb-progress` / `exdiv-arb-fault` 通道发送 5 类提醒：① 贴水起跑建仓（贴水 `-50` 至 `-250 bp`、保守收益 `>= 150 bp`、稀释 `< 30%`、4h 去重）；② 贴水吃满止盈（兑现 `>= 85%`、4h 去重）；③ 合成资金费飙升（单期 `>= 25 bp` 或日化 `>= 75 bp`、走 `exdiv-arb-fault`、4h 去重）；④ 份额显著稀释（`10/15/20/30/50%` 阶梯、30d 去重、跨多档仅发最高档并封存低档防回落误报）；⑤ 美股收盘前 `45–2` 分钟窗口 `EWY` 指数价调仓建议（`|$50| ∧ |2%|` 或 `>= $500`、实盘优先、24h 去重）。
- **页面与影响面**：`web/src/ExDivArbPage.tsx` 机会榜页签顶部新增只读「KORU 实物穿透监控」4 格卡片（复用现有 `/api/exdiv-arb/state`，不新增 HTTP 路由或浏览器外域直连、零内联样式）。涉及文件：`src/exdiv-arb/{types,calendar,store,market-feed,koru-monitor,executor,scheduler}.ts`、`src/service/feishu-alerts.ts`、`web/src/{ExDivArbPage.tsx,exdiv-arb-form.ts,styles.css}`、`scripts/dev-exdiv-arb.ts`、`test/exdiv-arb-{koru-monitor,executor}.test.ts`、`web/test/exdiv-arb-form.test.mjs` 及本文与 [frontend.md](frontend.md)。不改动实盘开平仓状态机、凭据与 L205 锁边界及 `EXDIV_SCHEMA_VERSION = 1`。
- **失败与回滚**：`KORU.csv` 拉取失败或解析异常时保留上次有效快照并标明错误/陈旧（失败超 2h 或无新快照超 36h 判陈旧，自动暂停依赖 CSV 的提醒，不影响盘口资金费告警与其他事件监控）；损坏的 `meta.koru_holdings_cache` 启动时静默忽略。回滚直接执行 `sudo bash install.sh --version v0.293.0`，旧版忽略 `meta` 中的 `seeded_v4` 与 `koru_holdings_cache`，无库结构与配置迁移成本。

## Binance 开仓首腿发送前复核（#217，R3，回滚版本 v0.287.0）

- **行为**　路径 A/B 的实盘开仓首腿在读取持仓模式后、每次提交订单前同步复核账户身份、设置修订、除息条件、豁免状态和截止时间。自动开仓另核实事件与规则仍启用、规则版本和建仓窗口仍有效。时间戳被拒后的校时重发执行同一检查。
- **预览和账户**　开仓首腿还要核对原预览与原双腿盘口的有效期，自动单按原报价复核收益和资金费门槛。对冲、平仓的每次 Binance 写入同样核对账户和凭据，撤权后不再发送。平仓首腿未发出时保留原仓，已有敞口而无法对冲时转人工并锁定合约，开仓时限不阻断减险。
- **影响面与文件**　`src/exdiv-arb/executor.ts`、`test/exdiv-arb-executor.test.ts` 及本文。复用 Binance 连接器的 `beforeSend`。路径 C 在解析首腿合约后也复核预览、原报价及开仓条件，HL 连接器、签名和订单有效期机制不变。调用方取消、订单号、核单和对冲时限不变。已成交后的对冲和平仓不套用开仓条件。模拟盘和数据库不变。
- **失败与回滚**　发出前失效则放弃首腿，明确时间戳拒绝后失效则不重发。已经发出且结果不明的请求仍保留原号核单，无法确认时锁定并转人工。回退前暂停自动开仓，核清在途订单与持仓，保留当前账本，恢复 `v0.287.0`。旧版缺少最后一道复核。

## 2026-12-14 除息金额和交易窗口校准（R3）

- **行为**　按美东除息前一自然日 20:00 计算默认切价。路径 C 分开记录发行方估算和用户按币安公告录入的每股金额，只有后者为正才允许新开仓和机会提醒。纳入币安 16:00 至 20:00 的整点普通资金费及 19:30 起的只减仓，明确标注估算范围。补入 TSLL、BITO 观察事件，不据上期分红开仓。
- **影响范围**　独立库 JSON 和一次性种子校准、监控、手动和自动预览与受理、首腿发送、模拟盘记账。保护人工修改、已删除事件及在途任务，保留已有持仓的核单、对冲与退出路径。不变更其他模块、账户或场所配置。
- **失败与回滚**　缺金额、错过窗口或交易条件变化后未复核时拒绝新开。升级事务失败不写完成标记。升级前备份独立库，回退前停用自动规则，核清订单、持仓和未决任务并另存最新库，再执行 `sudo bash install.sh --version v0.278.0`。旧版忽略新字段且按旧口径计费，需逐条复核事件和规则，不能用旧备份覆盖后续成交。
- **涉及文件**　`src/exdiv-arb/{calendar,types,store,pricing,executor,hl-xyz-client}.ts`、`web/src/{ExDivArbPage.tsx,exdiv-arb-form.ts}`、对应样式、`scripts/dev-exdiv-arb.ts`、`test/exdiv-arb-*.test.ts`、`web/test/exdiv-arb-form.test.mjs` 及本文和审查记录。暂不自动抓取公告或推断实际到账。

### 本期事件与录入

| 标的 | 美东除息日或观察日 | 参考口径（美元/股） |
| --- | --- | --- |
| EWY、EWT | 12 月 15 日 | [iShares 11 月 10 日资本利得估算](https://www.ishares.com/us/capital-gains-distributions)分别为 9.08–11.10、4.66–5.70，不含普通股息 |
| EWZ、EWJ、XLE | 12 月 15 日、15 日、21 日 | 分别沿用往期参考 1.03、1.15、0.40，均待核 |
| URNM | 12 月 17 日 | [Sprott 10 月 31 日年末估算](https://sprottetfs.com/media/gd4eydrl/sprott-etfs-2026-estimated-year-end-distributions.pdf)三项均为 0 |
| TSLL/TSLA、BITO/BTC | 12 月 29 日、23 日 | [Direxion](https://www.direxion.com/etf-distributions) 和 [ProShares](https://www.proshares.com/resources/distributions/dividends-in-proshares-crypto-funds-and-OILK) 计划窗口，先按零金额观察，核对本期公告后填写路径 A 分红 |

[币安美股合约规则](https://www.binance.com/en/support/faq/detail/7ced719b5e9a4859a1864c2fe657309f)规定平台估算一般提前 4–12 小时公告，与发行方实派之间的差额不补。路径 C 使用「编辑」中的 `binanceDividendUsd` 单独录入，空白待核，零表示公告为零。均只观察，不触发开仓或机会告警。修改日期、路径或标的时页面清空该值。交易条件变化或缺少币安公告时，已启用规则只保留原有退出能力，补全金额并核对、重存后才能按新条件开仓。条件未变的 A/B 旧规则沿用。启用规则须携带榜单返回的 `entryTerms` 作为 `expectedEntryTerms`，与当前交易条件不同则拒绝保存。停用不受此限制。更换交易条件或停用规则后，未核实标的的实盘豁免确认须重新勾选。自动预览采用规则指定的退出延迟。

路径 C 同标的、非豁免的币安腿在 15:30 ET 调频，16:00–20:00 ET 共 5 个普通整点。19:30 至 20:01 ET 只减仓，20:00 先普通后特殊，20:01 恢复。平台提前 20 秒停止新开，冬令时北京时间 08:29:40，夏令时 07:29:40。开仓首腿解析合约后重读事件、豁免和规则状态，并将 HL 委托有效期限制在截止前。此缓冲不能保证第二腿一定成交。自定义切价不能推迟交易所截止。已成交的首腿仍继续核单对冲，失败时转人工处理。路径 A/B 假设分红腿豁免，沿用各自普通周期和原有未核实提醒。

## 首腿发出后的执行不随调用方取消（全量审查 P1，R3，回滚版本 v0.281.0）

**行为**

- 首腿下单仍用调用方的信号，所以关页或停机发生在发单前时照旧不发单。首腿发出后分三个阶段，各有自己的 15 秒时限（`SETTLE_TIMEOUT_MS`），都不跟随调用方信号：首腿结果不确定时的核单；对冲腿的下单（含重试，从首腿确认成交后起算）；对冲腿结果不确定时的核单。前一阶段再慢也不占后一阶段的额度。原先页面断开或服务停止会把已成交首腿的对冲腿一并取消，仓位转人工时是单腿裸露。
- 引擎新增 `settled()`，返回时所有进行中的执行已结束。服务停机（`src/service/exdiv-arb.ts` `drain`）在关库前等它，最多 15 秒（`EXECUTION_DRAIN_MS`）。

**影响面**

- 只涉及路径 B、C 的实盘双腿执行；模拟盘、预览与监控不变。手动与自动规则走同一执行函数，一并生效。
- 页面断开后请求方收不到应答，执行结果以任务与仓位记录为准（页面重新打开即可看到）。
- 停机最多多等 15 秒（主服务的 systemd 停止超时是 30 秒）。三个阶段都走满时执行会超过这个等待，届时未结束的执行按原有恢复逻辑处理（重启后转人工核对）。

**失败与回滚**

- 对冲阶段时限内仍未成交或结果不确定：走原有路径，仓位转人工、保留同账户占用并告警。
- 回滚到 v0.281.0 即恢复原行为，无库结构与配置变更。

**不做**：不改首腿发单前的取消语义，不改对冲腿的重试次数与滑点保护，不引入重启后自动续发对冲腿。

**测试**：`test/exdiv-arb-executor.test.ts`「实盘双腿：首腿发出后调用方取消…」「实盘双腿：首腿下单与核单耗时不占对冲腿的时限…」。

## 交易执行修复（R3，#182、#183、#184）

远端查仓和挂单不占用本地事务。返回后，在写入交易意图的同一事务内再次检查共享账户的合约占用。自动开仓以本次预览获取的双腿深度和受理时刻重新计算净收益、负资金费与开仓窗口。任一条件不再满足即不发单，下轮重新评估，平仓沿用原有减险条件。

路径 C 的 `src/exdiv-arb/hl-xyz-client.ts` 用十进制数量核对 IOC 提交和成交历史。核单先以原始 `cloid` 和合约校验订单，再逐笔核对成交的合约和返回的各项订单号。委托 10、终态成交 9.99 按实际部分成交对冲。只有确认原委托量与剩余量相等且成交历史完整，才可判定撤单零成交。遇到活动单、身份矛盾或历史截断时保留原单待查，禁止据此对冲。等待远端查仓期间变更开仓设置，旧预览在写入任务前失效。

- **行为**　双腿任务受理后，未结任务继续占用同模式、同事件或共用合约的开仓额度。发送后写库失败时停止后续下单，按原订单号保留已知成交，核清前阻止手动与自动重复开仓。平仓按持仓记录的账户、路径、场所、合约和反向委托执行。活跃持仓或未决任务存在时，禁止删除事件和更换交易身份，仍可修改备注等非交易字段。手动和自动平仓都要核对持仓版本与两腿剩余数量，过时的确认需要重新预览。
- **影响范围和文件**　限于 `src/exdiv-arb/executor.ts` 的预览、准入、执行、核单和恢复，`src/exdiv-arb/store.ts`、`src/exdiv-arb/types.ts` 的独立状态与幂等回执，`test/exdiv-arb-executor.test.ts` 和本文档。沿用独立库的 JSON 与元数据，不改其他模块或主库。
- **失败与回滚**　持久化中断时优先将原任务转为待核对，若写入仍失败，原有在途意图继续阻止新开仓，待恢复后只核原单。未知成交不释放持仓归属。旧版已有事件被改过时，仍以持仓原始交易腿为准。回退前停用自动规则，核实并结清所有未决任务、持仓和挂单，备份独立库，执行 `sudo bash install.sh --version v0.269.2`。旧版本不执行新增保护。
- **旧库兼容**　除息模块同一时间每个场所只使用一个账户。活跃持仓或在途任务继续禁止切换来源和更换独立凭据。按场所在独立库 `meta` 中保存账户摘要，后续每次准入、委托及核单均校验归属。旧版本没有保存该摘要，升级时为已有未结仓位沿用当时受保护的账户。若此前绕过平台直接更换过磁盘凭据，旧库无法追溯原账户。检测到不符时拒绝操作，须恢复原账户后再核对。
- **本次不做**　不自动补发结果未知的委托，不改人工处置流程、交易参数、页面或交易所接口。离线验证覆盖真实 SQLite 临时库故障注入、重启、同账户多持仓及多会话并发，不连接真实账户。

## 1. 背景、范围与三条套利路径

利用美股 ETF 除息时二级市场按分红金额 `$D` 向下跳空、而部分加密衍生品永续合约**豁免一次性特别股息资金费调整**的规则差异，构建 Delta 中性组合捕获扣除资金费、滑点与手续费后的净除息价差。

本模块统一收口三条路径：

| 路径 | 名称与原理 | 腿 1（收益腿 / 做空） | 腿 2（对冲腿） | 名义配比与净 Beta | 代表标的（2026-12 已核实） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **路径 A** | Binance 站内单向杠杆 ETF + 底层对冲 | Short Binance 豁免杠杆 ETF（`N`） | 正向杠杆：`Long` 底层永续（`k·N`）<br>反向杠杆：`Short` 底层永续（`k·N`） | `1 : k`（`k` 为标称日倍数 `2`/`3`），净 Beta = 0 | `MUU/MU`、`TSLL/TSLA`、`TZA/IWM`、`TMF/TLT(或TBT)`、`KORU/EWY`、`BITO/BTC`；观察：`NVDL/NVDA`、`AMDL/AMD`、`MSTU/MSTR` |
| **路径 B** | Binance 站内正反杠杆 ETF 双空零 Delta | Short Binance 反向杠杆 ETF（`N`） | Short Binance 正向杠杆 ETF（`r·N`） | 同倍 `1 : 1`（`TMF/TBT` 为 `1 : 1.5`），净 Beta = 0；**双向同吃除息 + 资金占用减半** | `SOXS+SOXL`（12/29）、`SQQQ+TQQQ`（12/23）、`TMF+TBT`（12/23 & 12/29）；高赔率观察：`NVD+NVDL`（12/29）、`SKDD+SKUU`、`DAMD+AMDL` |
| **路径 C** | 跨所 1:1 规则套利（HL 免调 vs BN 实收） | Short Hyperliquid `xyz:<SYM>`（无特别股息扣费，仅付常规小时资金费） | Long Binance `<SYM>USDT`（1x 常规 ETF，实收全额特别股息资金费 `+D/M`） | `1 : 1` 严格同标的，**零杠杆复利误差**，标注 `跨币结算`（USDC vs USDT） | `URNM`（12/17）、`EWZ`（12/15）、`EWY`（12/15）、`EWJ`（12/15）、`EWT`（12/15）、`XLE`（12/21）、`SMH`（12/21） |

- **模块标识与入口**：
  - 模块标识：`exdivArb`（后端目录 `src/exdiv-arb/`、服务接线 `src/service/exdiv-arb.ts`、HTTP 前缀 `/api/exdiv-arb/*`、页面路由 `#/exdiv-arb`、独立库 `exdiv-arb.sqlite`、交易请求域 `exdiv-arb`、客户订单号前缀 `xd-`）。
  - 侧栏工作区：左侧栏「交易中心（`trading`）」工作区，名称 **「除息套利」**，常驻显示。
- **默认开关与启用方式**：
  - 常驻挂载为**只读监控与测算模式**（零资金、不自动下单），不进设置页「模块开关」与 `disabledModules`（同 `asterWick` / `fundingbook` / `mev`），无需修改 `config.json` 即可查看日历、实时净收益与飞书提醒；
  - 实盘交易默认关闭，须在 `#/exdiv-arb` 页面内明确选择/录入账户凭据并确认风控提示后方可执行（同时支持 `shadow` 影子模式零资金演练）。
  - **不进「从工作台导入」面板**：工作台（`project-aggregation`）无除息套利功能，无历史数据需迁移。
- **对照的工作台页面**：
  - 工作台无对应页面；按 [frontend.md](frontend.md)《页面开发规则》第 2 条，沿用本服务已有「原生跨所套利」（`NativeSpreadPage.tsx`）与「Aster 接针」（`AsterWickPage.tsx`）的面板骨架、表格、预览确认弹窗与 CSS 令牌，不新增设计体系或内联样式。

---

## 2. R3 变更前对齐（四项必备）

### 2.1 要改变的用户可见行为

1. **新增交易页「除息套利」（`#/exdiv-arb`）**，分 4 个核心视图区块：
   - **除息机会榜与日历（路径 A / B / C 筛选）**：
     - 日历[在本机记住](frontend.md#行情与机会列表的筛选记忆)路径、时间过滤和排序。手动新增事件仍按当前所选路径初始化，事件草稿不随筛选保存。
     - 内置 2026-12 已核实的高优先级事件与常态化季/半年模板，支持页面内手动**新增 / 编辑 / 停用**事件（填写标的、路径、发行商公告精确每股派息 `$D`、除息日、核验状态与备注）；
     - 自动按美东冬/夏令时（EST/EDT）推算美股夜盘除息切换时刻（美东前一日 `20:00 ET` → 冬令时 `09:00 UTC+8` / 夏令时 `08:00 UTC+8`）与倒计时；
     - 实时计算并展示：理论毛跳空 `D/P`（路径 B 为双腿加权和）、相对美股收盘基准的已定价折价、预计穿越资金费结算次数与当前预测资金费率、按目标名义额估算的双边 L2 吃单滑点与手续费、**预估净收益率（bp / %）** 及双边 24h 成交额/OI 容量；
     - 排序可切换「按净收益」（默认）与「按时间临近」（未过切价的按距切价由近到远，已过切价的排在后面、越近越前）；资金费按各腿持仓方向直接写明「空单/多单 收 / 付 x bp/周期」并附原始费率，成本拆解中的持仓期资金费净额标明收或付及预计结算期数（机会榜按计划建仓窗口 `max(now, 切价 - entryLeadMinutes)` 起算，手动开仓预览按此刻立即建仓起算）；
     - **规则豁免安全门禁**：路径 A/B 按设置中的「Binance 分红豁免名单」（`settings.exemptSymbols`）区分「豁免已核实」与「豁免未核实」，对后者实盘下单与启用实盘自动规则前强制要求二次确认。名单默认是 Binance 最初列明的 11 个杠杆 ETF，可在「账户与设置」页增删（逗号或空格分隔，自动补 `USDT`、去重，最多 200 个）。事件的豁免状态在读取时按当前名单重新判定，所以增删后榜单、预览、手动下单与自动规则门禁立即按新名单生效；移出名单的合约会恢复为“未核实”，已保存但未勾选人工确认的实盘自动规则在下一次下单时被拦截。回滚：先在页面把名单改回默认 11 个并重新保存一次被加入名单影响过的事件，再回退程序。旧版本会信任事件里已存的豁免状态，并在下一次保存设置时丢弃 `exemptSymbols`（重新升级后回到默认 11 个）。手动下单在执行时按重读的事件状态再次判定，预览后名单被缩小时旧预览同样需要人工确认；
     - **内置事件升级**　`seeded_v3` 一次性刷新未编辑且未删除的内置事件，补入未重复的两组观察事件。旧切价恰好等于前一交易日 20:00 ET 时按新默认重算，其他自定义时刻沿用。活跃持仓和未决任务沿用原事件。旧规则保留升级前的交易条件，变化后须复核。
     - **手动建仓 / 平仓**：选择某条机会后填入名义额与滑点保护，走「预览（实时双腿盘口 VWAP、各腿数量步长/最小额/HL 5 位有效数字取整、L205 冲突检查、跨币结算提示）→ 用户确认 → `requestId` 幂等提交」；首腿 IOC 限价成交后按实际成交比例秒级对冲二腿，支持一键按已建仓位带入平仓；
     - **定时 / 条件自动规则（按事件独立开关）**：支持为单个除息事件配置入场窗口（如除息切换前 `N` 小时）、最低净收益率阈值（bp）、预测资金费上限、分批笔数与拆单间隔，以及除息切换后自动退出条件（如切换后延迟 `M` 分钟或价差收敛达到 `>= X% × D` 时自动分批平仓）；
   - **持仓、任务进度与异常核对**：
     - 展示本模块归属的活跃组合持仓、在途/历史双腿任务、逐腿原始订单回报、预计/实际盈亏归因（价差收益 − 资金费 − 手续费）；
     - 遇到结果未知或残余单边敞口时，冻结该事件自动开仓、保留合约锁并标 `attention`，提供「重新查单核对」与「人工已处置确认」入口；
   - **账户与告警设置**：
     - Binance 账户支持「复用 `oil` 执行账户（默认，受 L205 四道隔离保护）」或「页面录入专用 Binance 账户（`exdiv-binance-account.json`，600 权限）」；
     - Hyperliquid `xyz:` 账户（仅路径 C 实盘需要）支持页面录入交易地址（主/子账户）+ API 钱包私钥（`exdiv-hl-account.json`，600 权限），保存前在线校验 `userRole`、`extraAgents` 有效期、`dex: 'xyz'` 保证金状态及 signer 唯一性；
     - 飞书告警接入 `feishu-alerts` 新分组「除息套利」：分高优告警（对冲失败、单边敞口转人工、资金费异常飙升、凭据失效）与机会/进度通知（临近除息且净收益超阈值、建仓/平仓完成）。
2. **未开启实盘时的零影响**：未录入账户或未启动实盘下单时，模块仅运行只读行情/费率测算，与原油、海力士、金油、原生跨所、Aster 接针、Apyx、DEX 价差等既有模块完全无写交互。

### 2.2 影响面（目录与文件）

| 层面 | 新增文件 | 修改文件 |
| :--- | :--- | :--- |
| **后端模块核心** | `src/exdiv-arb/`（`types.ts`、`calendar.ts`、`pricing.ts`、`market-feed.ts`、`hl-xyz-client.ts`、`store.ts`、`executor.ts`、`scheduler.ts`、`accounts.ts`、`http.ts`、`module.ts`） | 无（独立业务目录，严禁导入 `src/varlighter/*`，符合 `test/architecture.test.ts` 分层约束） |
| **Binance / HL 底层最小复用** | 无 | `src/live/binance.ts`（如需放行已配置的 TradFi 杠杆 ETF 白名单外合约，采用显式可选参数，不改变 `native-spread` 默认白名单）；`src/live/hyperliquid-signing.ts` 与 `src/live/hyperliquid-account.ts` 只读复用，不改既有签名逻辑 |
| **服务接线与 L205 隔离** | `src/service/exdiv-arb.ts` | `src/service/executor-modules.ts`、`src/service/main.ts`（模块注册、`oilSwitchBlockers`、双向 `peerBusySymbols`、`checkExternalNativeConflict`、优雅停机）、`src/service/feishu-alerts.ts`、`src/service/independent-trade-requests.ts`、`src/trade-request.ts`、`src/shell-view.ts`、`src/http.ts` |
| **前端页面** | `web/src/ExDivArbPage.tsx`、`web/src/exdiv-arb-form.ts` | `web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`、`web/src/styles.css` |
| **替身预览、文档与测试** | `docs/exdiv-arb.md`、`scripts/dev-exdiv-arb.ts`、`test/exdiv-arb-*.test.ts`、`web/test/exdiv-arb-form.test.mjs` | `AGENTS.md`、`docs/frontend.md`、`scripts/test.ts` |

- **明确不改**：主执行库 `executor-live.sqlite` 表结构、`src/legs/executor.ts` / `src/native-spread/` 核心状态机、`deploy/install.sh` 与 systemd 单元、`src/control/main.ts`、`src/varlighter/*`、`src/dex/*`。

### 2.3 失败表现与回滚方案

- **典型失败与安全降级**：
  - `exdiv-arb.sqlite` 损坏或结构版本高于当前支持版本 → fail-closed，仅停用本模块（HTTP 返回 503 `exdiv_degraded`、保留 `oilSwitchBlockers` 保护）并告警，不影响主服务及其他模块启动。
  - 行情/盘口/费率过期（默认 `25s`，可配 `3–120s`）或任一腿缺少 L2 深度 → 拒绝预览与自动触发，榜单保留旧值并标明「陈旧」。
  - 进程崩溃后重启若存在未终结的 `pending`/`running` 任务或 `closing` 持仓 → 启动自检 `recoverInFlight(true)` 自动转为 `attention`、保留 L205 合约锁并发送飞书高优告警。
  - 首腿下单返回超时/网络中断/5xx → 记为 `uncertain` **绝不重发**，持久化订单号后按原 `clientOrderId`/`cloid` 有界查单与成交核对（L039/L093/L212）；若确认成交则按实际成交量对冲二腿，超宽限期仍无法收敛则标 `attention`、保留锁并推飞书高优告警。
  - 首腿已成交但二腿对冲失败 → 按 L084 仅对明确拒绝或交易所确认撤单执行独立有限重试（每次尝试保留独立 `job_legs` 审计行），耗尽后立刻冻结该事件并推飞书高优告警等待人工处置。
  - 部分平仓 → 仅按双腿实际成交量扣减持仓并保持 `status = 'open'` 与 L205 锁，直到剩余仓位全部结清。
  - 账户文件缺失、被替换或权限异常（L207）→ 立即停用对应交易所写能力并清空内存密钥；存在活跃实盘持仓/在途任务时禁止变更或移除对应账户凭据（409 `account_busy`）；只读令牌访问任何接口一律返回 `403`。
- **回滚方案（回滚至 `v0.256.0`）**：
  1. 回滚前在 `#/exdiv-arb` 停用所有自动规则，核实并结清所有在途双腿任务与两所对应仓位；
  2. 执行 `sudo bash install.sh --version v0.256.0`；
  3. 数据目录中的 `exdiv-arb.sqlite`、`exdiv-binance-account.json`、`exdiv-hl-account.json` 旧版完全不读取，可保留备份或手工删除；**`config.json` 与 `executor-live.sqlite` 无任何结构变更，无需迁移即可直接回滚**。

### 2.4 本期明确不做（单独登记）

- 不做跨所自动资金划转（Binance USDT ↔ Hyperliquid USDC 及 HL 主盘 ↔ `xyz:` 独立保证金划转由用户自行调拨）。
- 不做交易所杠杆倍数与全仓/逐仓保证金模式自动修改。
- 不做自动抓取第三方非官方股息预测站并直接驱动实盘下单（避免类似 `TSLL` 12/10 误报导致亏损；所有实盘事件金额 `$D` 与除息日均以内置核验表或用户依据官方公告确认后的记录为准）。
- 不做挂单做市（GTX/ALO 追价）；首版双腿统一走可控滑点的 IOC 限价单。
- 不首版开放只读 MCP 工具（待模块实盘运行稳定后再按需补充）。
- 真实账户实盘成交与资金费实测结果在上线前均以离线替身测试覆盖，实盘表现后续补录至 [live-results.md](live-results.md)。

---

## 3. 核心架构与数据设计

### 3.1 独立数据库（`exdiv-arb.sqlite`）

- 开启 `WAL` + `busy_timeout = 2000` + `PRAGMA user_version = 1`（读到更高版本直接抛错拒绝）。
- 核心表：
  1. `events`：除息事件定义（`id`, `path: 'A'|'B'|'C'`, `title`, `exDate`, `cutoffUtcMs`, `leg1Venue`, `leg1Symbol`, `leg1Side`, `leg1DividendPerShare`, `leg2Venue`, `leg2Symbol`, `leg2Side`, `leg2Ratio`, `leg2DividendPerShare`, `exemptionStatus: 'verified'|'unverified'`, `sourceNote`, `enabled`, `updatedAt`）。
  2. `auto_rules`：每个事件对应的可选自动策略参数与运行状态（入场窗口、最小净收益 bp、最大资金费 bp、目标名义额、分批数、退出延迟/收敛目标、当前状态 `idle|armed|entering|holding|exiting|done|attention|stopped`）。
  3. `jobs` & `job_legs`：每次预览确认或自动触发生成的双腿执行任务，**先落盘意图与订单号再发单**，逐腿记录 `clientOrderId`、`exchangeOrderId`、`requestedQty`、`filledQty`、`avgPrice`、`status`、`errorCode`、`updatedAt`。
  4. `positions`：本模块归属的已建组合净持仓（按事件与双腿标的跟踪已开/已平数量与估算资金费/手续费）。
  5. `trade_requests`：写请求 `requestId` 幂等回执表（同 payload 重放返回原结果，不同 payload 拒绝，409 冲突保护）。
  6. `alert_dedup`：飞书机会/告警限频记录（重启保留）。

### 3.2 关键计算与时区口径

1. **美股夜盘除息切换时间（`cutoffUtcMs`）**：
   - 美东时间（`America/New_York`）前一自然日 `20:00`（借助 `Intl.DateTimeFormat` 动态识别 EST UTC-5 与 EDT UTC-4，不硬编码 `+13h` 或 `+12h`），周一除息对应周日夜盘。
2. **预期净收益率口径（分母统一为总占用名义额或腿 1 名义额并双口径明示）**：
   - **毛跳空（以腿 1 名义额 `N` 为基准）**：
     - 路径 A：`D1 / P1`（底层为常规股/ETF 且不恰逢同日除息；若底层同日除息则自动扣除 `k · D2 / P2` 或标警）；
     - 路径 B：`D1 / P1 + r · (D2 / P2)`（双空同日除息时双腿收益叠加）；
     - 路径 C 按 `r × D / P_BN` 估算。币安特殊费率为 `-D/M`，多头每股收入 D，标记价 M 与结算名义额中的 M 相消。按币安中价估数量，HL 腿不另记分红。币安金额待核时只给参考情景。模拟仓仅按建仓时录入的金额和币安实际模拟数量，在持仓跨过结算时计入一次。
   - **扣减项**：
     - 路径 C 基差成本按 `(BN_mid - HL_mid) / HL_mid` 估算，假设退出时基差收敛。保本每股金额按总成本和币安腿名义比例反推，最低为 0。
     - 普通资金费按 `(建仓, 平仓]` 统计，HL 每小时，币安按合约间隔，路径 C 用上述 5 个小时结算点替换窗口内的常规点。窗口内观测到 1h 时暂按恢复至 8h 估算后续次数。当前单期费率仅用于外推，实际费率会随调频和行情变化。
     - 双边吃单滑点（按目标名义额吃 L2 订单簿 VWAP）+ 可配置的 Taker 费率（默认 BN `4 bp` / HL `4.5 bp`，按开平双程 × 实际总名义额计）。
3. **Hyperliquid `xyz:` 独立适配器（`src/exdiv-arb/hl-xyz-client.ts`）**：
   - 仅依赖 `src/live/hyperliquid-signing.ts`（L1 签名 + msgpack）与 `src/live/hyperliquid-account.ts` 校验原语，**不导入 `src/varlighter/*`**；
   - 动态读取 `perpDexs` 定位 `dex: 'xyz'` 索引与 `metaAndAssetCtxs({ dex: 'xyz' })` 计算 `hip3AssetId = 100000 + dexIndex * 10000 + assetIndex`；
   - 下单严格执行 5 位有效数字与 `6 - szDecimals` 小数位取整、IOC 限价保护与 `expiresAfter` 最长 30 秒、`cloid` 双向映射，查单核对 `orderStatus` + `userFillsByTime`（L039/L093/L212）；
   - 保证金余额严格读 `clearinghouseState({ user, dex: 'xyz' })`（不与主盘或 `io:` 混算）。

### 3.3 L205 同账户并发与多腿锁隔离

- 复用 `oil` Binance 账户时，完整接入现有 L205 四道防线：
  1. 本模块暴露 `busy()` 与 `busySymbols()`（同时包含路径 A/B 活跃任务与持仓的**两条腿合约名**），接入 `oilSwitchBlockers`、`checkExternalNativeConflict`、`asterWick` 与 `apyx` 互斥探测；
  2. 本模块每次预览与发单前，反向检查 `executor-live.sqlite` 活动锁、`native_spread_rules`、`asterWick` 活跃标的及账户当前 `openOrders`/`positionRisk`，发现外部占用同标的即拒绝开仓；
  3. 路径 C 的 Hyperliquid API 钱包保存时校验其 `signer` 地址不与 `native-spread` 的 `hyperliquid-account.json` 重复，避免跨模块 nonce 争抢。

---

## 4. 实施阶段与验证计划

按 [AGENTS.md](../AGENTS.md)《会话拆分与子代理分级》分阶段推进：

1. **阶段 1（本会话 — 调研与定案）**：产出本方案文档 `docs/exdiv-arb.md`，与用户确认范围、R3 等级及关键设计选项。
2. **阶段 2（编码与本地自测）**：
   - 后端：`src/exdiv-arb/*`、服务接线 `src/service/exdiv-arb.ts` 与 L205 隔离、飞书告警组、单元测试与故障注入测试（覆盖 ABC 三路径测算、冬/夏令时切换、豁免门禁、首腿部分成交按比例对冲、二腿失败/超时 `uncertain` 恢复、L205 冲突拦截、只读令牌 403、SQLite 损坏/高版本 fail-closed）。
   - 前端：`web/src/ExDivArbPage.tsx`、`web/src/exdiv-arb-form.ts` 及纯函数单测、替身后端 `scripts/dev-exdiv-arb.ts`。
   - 验收：`pnpm check`、`pnpm build:web`、定向单测、替身后端无头浏览器 1280px / 390px 截图与零 CSP 报错验收，打功能基线提交（`R1_SHA`）。
3. **阶段 3（独立审查与发布）**：
   - 按 [code-review.md](code-review.md) 启动独立只读高深度 R3 审查子代理核查 `origin/main..R1_SHA`，闭环全部 P0/P1/P2 后增量复审，记录落盘 `docs/reviews/<日期>-exdiv-arb.md`，推送 `main` 并按需走正式发布与 CI 核实。

## R3 加固记录（2026-12 审计闭环，回滚版本 `v0.327.0`）

- **用户可见行为**：
  - 缺失或非法 Binance `stepSize`/`tickSize` 时预览与发单直接 fail-closed 报错（`503 missing_symbol_rule`），`floorStep`/`roundTick` 改用精确十进制并支持科学计数法（如 `1e-5`）；
  - Binance 订单回报缺失或非法 `filledQuantity` 一律落 `uncertain`，不再误判为零成交撤单；
  - KORU/EWY 实盘加多严格纳入平台 L205 名义配额仲裁（预览只读校验、确认原子预留并在 `finally` 释放、自动调仓映射 `blocked_l205`，减多 `reduceOnly` 豁免）；
  - 下调 `maxSingleNotionalUsd` 后仍允许通过页面或全局急停停用既有高额自动规则（`enabled: false`）；
  - `reconcilePosition` 对连续 ≥3 次确认查无（`-2013` / `unknownOid` 且零成交证据）且超过 120s 有效期的异常腿叠加实仓与零挂单核对实现有界收敛；`syncPositionFromRemote` 允许收口已终结或有界查无的 `attention` 任务并恢复 `open`；
  - Hyperliquid API 钱包过期期间仍允许 `/info` 查单核对，活跃持仓期间允许同 `(address, master)` 轮换新 API 钱包；`reconcileOrder` 对 `unknownOid` 仍扫描成交历史捞回下界、对超 2000 条成交按有界时间窗口二分分页去重，并支持全部终态部分成交状态；
  - 自动平仓对超 `min(sliceNotionalUsd, maxSingleNotionalUsd)` 的合并大仓按片分批平仓并保留防残余尘埃守卫，实盘 Leg 2 部分成交允许有界补单汇总；路径 B/C 开仓预览按首腿取整后的实际名义计算二腿；
  - `stateView().positions` 合并 `listActivePositions()` 不受 100 条截断影响；KORU 自动调仓仅 `completed` 锁 `lastAutoNyDate`，`partial_capped`/`partial_stopped` 走 `lastBlockedCheck` 并支持调参后同日续调且对 `partial_stopped` 发 `exdiv-arb-fault` 告警；
  - `saveSettings`、`saveKoruRebalanceConfig`、`saveAutoRule`、`dismissPosition` 业务写入与 `trade_requests` 回执置于同一 `store.transaction`；前端自动规则保存/删除补请求序号与即时 `commit()` 防止清脏后闪回旧值。
- **影响面与改动文件**：`src/exdiv-arb/{types,executor,hl-xyz-client,accounts,market-feed,koru-monitor}.ts`、`web/src/exdiv-arb/{use-exdiv-arb.ts,exdiv-arb-form.ts,ExDivDeskTab.tsx,ExDivArbPage.tsx,ExDivKoruPanel.tsx,shared.tsx}`、`deploy/{install.sh,test-platform-systemd.sh}` 及对应单测。
- **失败路径与回滚版本**：单腿/双腿未决、精度规则缺失、L205 配额超限、远端存在活动挂单、资金费率缺失或空目录均 fail-closed 拦截且零裸露重发；回滚基线为 `v0.327.0`（无 SQLite DDL 变更，新增 `notFoundChecks`/`lastNotFoundAt` 位于既有 `job_legs.json` 字段，完全向后兼容）。
- **范围外事项**：不改动平台装配层（`cockpit-wiring.ts`/`l205-wiring.ts`/`feishu.ts`），不改变实盘策略盈利口径与手工审批边界。

## 路径 C 数量精度（R3）

src/exdiv-arb/market-feed.ts 与 executor.ts 在行情、预览、执行及恢复时拒绝缺失或异常的 HL 数量精度，发单前复核精度和格式化后的价量与预览一致。恢复先等目录返回，再取实仓和挂单，连续查无且满足其余核销条件时仍要求实仓精确相等。目录无效、持仓存在任何差异时继续待核。保留原单证据、头寸与对冲保护，不改路径 A/B、存储与密钥。暂停自动执行并按原号核清在途后可回退 v0.345.1。

## 2026-12 双子库 L205 互锁、实盘解除核验与托管围栏加固（R3，回滚版本 `v0.392.2`）

- **用户可见行为**：
  - 主除息引擎（`exdiv-arb.sqlite`）与 Bitget 50× 四腿子引擎（`exdiv-bitget-koru.sqlite`）在 L205 仲裁中按独立子归属（`subOwner`）互锁：共用 `oil` Binance 账户时，任一引擎持仓、在途或状态库降级均阻断另一引擎在同标的开仓、`sync-remote` 全户实仓认领及 L039 查无实仓反证，防止跨子库自豁免吞仓。
  - 实盘（`mode === 'live'`）的 `attention` 仓位调用 `dismissPosition`（「解除异常」）前，强制核验无未决在途腿（否则返 `409 unsettled_job`），并在实盘快照适配就绪或经 HTTP 请求时核实远端零活动挂单与目标方向零实仓（否则返 `409 remote_open_orders` / `409 remote_position_exists`），防止远端仍有实仓/挂单时提前释放共享账户 L205 锁。
  - 当设置页通过 `disabledModules` 停用 `oil` 模块时，`configuredOilAccounts` 只读身份继续透传至除息与 L205 装配层，保持 `legacyOkxBlocker` 与 `bitgetKoruDegradedReason` / `degradedReason` 的 L205 fail-closed 围栏生效，同时不注入已停用 `oil` 模块的交易密钥，严禁以停用模块凭据发起新开仓。
  - **独立状态库热路径索引与 WAL 托管防护（R2，Perf #7c）**：`exdiv-arb/store.ts`、`exdiv-arb/bitget-koru/store.ts` 与 `crossex/ledger.ts` 统一接入 `openManagedSqlite`（`journal_size_limit = 64 MiB`、`temp_store = FILE`，保留 `exdiv-bitget-koru` 与 `crossex` 的 `synchronous = FULL` 金融级落盘语义与原 `user_version`），并为在途任务与活动委托查询补齐 `CREATE INDEX IF NOT EXISTS` 复合/部分索引，消除 `SCAN` 与临时排序 B-Tree。
- **影响面与待改文件**：`src/exdiv-arb/{executor,http,store}.ts`、`src/exdiv-arb/bitget-koru/store.ts`、`src/service/{exdiv-arb,domain-assembly,main,l205-wiring,l205-arbiter}.ts` 及 `test/{exdiv-*,l205-*,native-*}.test.ts`。
- **失败路径与回滚版本**：任一子库损坏、远端快照不可读、仍存在未决委托或远端非空仓/挂单时均 fail-closed 拒绝操作并保留原有锁与 `attention` 状态；零表结构破坏，可无损回滚至 `v0.392.2`（兼容 `v0.392.1` / `v0.391.2`）。
- **范围外事项**：不修改前端 `web/src/*`、`src/asset/*`、`src/store.ts` 及 `config.json` / `secrets.json` 顶层结构。
