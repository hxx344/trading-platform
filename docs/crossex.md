# CrossEx · 通用跨所全仓执行与自动调仓

## KORU 专户核仓复查（2026-12-22，R3）

见[专户缺失、并发反证和重连的隔离回放与审查记录](reviews/2026-12-22-koru-account-recheck.md)。

- 运行中的 Gate 普通 Maker 多、Binance 等股市价空分批开仓，遇到专户明细短暂缺失时先停止追加，有活单先撤核。仅在原号、成交与对冲、完整挂单、实仓归属、单一 USDT、保证金、盘口风控和执行权限重新核清后按原余量继续。任务记录保留脱敏的来源、字段、初始异常及复查结果。
- 排查批前、跟踪与撤单并发、对冲、重挂与批末、已有复查、重连和恢复，核对 RPI、双 FOK、通用双腿等相邻入口。涉及 `src/crossex/{client,maker-state,rpi,open-retry,execution,generic-exec,types,service}.ts`、相关测试、模块索引与审查记录。
- 同轮出现身份、币种、价格、负债、保证金或仓位等反证时保留拦截。读写不明、超过预算、授权或人工控制变化不再追加。回滚先停止新增并按原号核清委托、成交、双腿和账本，保留数据及配置，退回 `v0.351.10`。
- 不猜测截图的具体缺失项，不补写历史原因，不唤醒已暂停、停止、重启或待核任务，不增加实盘或其他模式的下单权限，不修改服务器。

### 排查清单与继续条件

| 入口 | 复查方式与停止条件 |
| --- | --- |
| 启动、批间与重连 | 已确认且在运行的上述分批任务，批前缺资产明细走同进度最多 8 次的原退避。批前复查标记独立于可选持仓摘要，重读前复核上一组原号。即使资产完整，批间持仓编号缺失或变化、未核实推送、挂单过滤或缺页、过期、授权或额度失效均不得继续。重连仍须原连接符合断线条件。 |
| 普通跟踪、被成交或撤单打断的跟踪 | 原始 `accounts.assets` 为空、缺行或缺字段先撤核。同轮所有字段都检查。仅账户 GET 暂时失败时，须同轮取得完整空挂单、杠杆和相符实仓，无未审查的档位、成交和其他异常。列表已先返回零成撤单时仍须同号同时间撤单推送、过滤前唯一、主动撤单和原号终态。 |
| 查撤、在途成交及对冲 | 已知受理号的 Gate 跟踪、撤核补查或 Binance 市价对冲查询暂时失败、查无，复用原查单次数。原号必须最终核实，按已确认增量记账。备用挂单列表仅用于查撤。真正的写入结果不明、对冲前无法核定预算、残腿、成交矛盾均不自动续挂。 |
| 重挂、批末与已有复查 | 缺失时复用本批最多两次独立复查。复核末张挂单和最多五笔对应对冲，核对整批各原号已结清合计，再新读行情容量与完整专户。部分资产推送中的零可用余额或负债、并发查到的杠杆冲突、异常档位、持仓换号、外部挂单和容量不足都保留拦截。复查中再遇缺失、冲突或预算耗尽则中止。 |
| 其他模式和恢复 | RPI、平仓、单批、OKX、空腿挂单、双 FOK、通用双腿与补对冲沿用各自时限和权限。补充共用读失败分类、双 FOK 首腿原号查询及重启核对记录。自动调仓、一键平衡、人工结清和外部全平不增加重发或自动恢复条件。 |

任务记录沿用最近十条委托与私有推送复查记录。记录固定接口名、字段和失败类型，不写账户标识、具体金额、请求或响应原文。资产权益或保证金明细与汇总金额不符时，没有可信的跨时读取证明，按冲突处理。截图中的旧提示无法区分这些情形。

## KORU 分批开仓委托与私有推送复查（2026-12-22，R3）

见[隔离回放与审查记录](reviews/2026-12-22-koru-private-recheck.md)。

- Gate 普通 Maker 多、Binance 等股市价空的运行中分批开仓，遇到可核实的同号零成旧委托、同身份同量旧仓位，先撤核，再按原号、专户完整挂单、实仓归属与风控有界复查。通过后按原批剩余量、报价和限频规则继续。任务记录保留时间、具体原因和复查结果。
- Gate 主动撤单期间，按原号查询暂时超时、网络故障或短暂查无时，在原有查单预算内继续核对。须在撤单回执后重新核清原号终态，并独立复查成交和账户。协议、身份或成交反证不能借读取重试解除。保留原始原因与中止原因，重启只显示上次复查记录。
- 影响 `src/crossex/{client,maker-state,rpi,types}.ts`、`web/src/crossex/CrossExProgressPanel.tsx`、`test/crossex-ws.test.ts`、`web/browser/crossex.test.mjs`、模块索引与审查记录。任务附加可选诊断记录，不存交易所原文，不作为授权或成交依据。
- 原号、数量、成交、持仓身份、风险或授权有冲突，读写未核清，复查期间再出异常或次数耗尽时暂停或待核。回滚前停止新增，按原号核清委托、对冲及双腿归属，保留账本和配置，回退到已核实附件的正式版 `v0.351.9`。
- 不自动唤醒已暂停、停止、重启或待核任务。不扩展单批、平仓、RPI 和其他组合的续挂权限。不改变交易锁、撤单查无或真实断线的授权条件。

每批最多两次独立复查，共用原有的批次时限、已用额度、追价和限频计数。连接仍健康时原地复查。原号重新核实末张 Gate 委托及对应的最多五笔 Binance 市价对冲，同时核对本批各次重挂与对冲合计。只有本地主动撤单并已确认回执的撤余、或已核实满成才可继续。原号暂时查不到只允许继续查询，不构成未成交证明。遇到早于首次撤单超过一秒的撤单终态，或终态后更新的活单，保留反证。无论查询先后均不得用更早或同毫秒的零成交活单重复撤单。

持仓推送必须有同场所、同持仓编号和创建时间、同数量的更新交易所快照作为证据。滞留挂单先核对同期风险和身份，列表不完整、核仓时持仓换号或复查中出现新冲突即拦截。对冲只处理已确认的成交增量。复查完成后仍要重读行情、容量和账户并通过临发检查。

在“任务记录”展开“委托与私有推送复查记录”可查当前任务最近十条异常。按时间倒序保留来源、原因及结果。开始复查后中断的记录显示未完成，重启后仍需人工核实。诊断写入失败不阻断已发委托的查撤，也不允许据此自动重挂。旧任务缺少原始记录时无法补录。

## KORU 分批开仓自动复查（2026-12-21，R3）

见[暂停路径、故障回放与审查记录](reviews/2026-12-21-koru-open-retry.md)。

- 范围为 Gate 多 KORU、Binance 或 OKX 等股空，开仓总量大于每批上限。覆盖双 FOK、Gate 普通 Maker / RPI 和切换到空腿挂单的通用路径。首次确认仍须通过原预览与账户校验。
- 运行中遇到临时读取故障、盘口过期或不同步、深度或滑点暂不满足、临发前行情失效，且无在途与未决证据时，任务显示原因、复查次数和等待时间。首腿明确因触价或流动性被拒、双 FOK 首腿原号零成撤销核清后也可重新试算。每次按原间隔与 1、2、4、8、15、30、30、30 秒取较长值，同一进度合计最多 8 次。仍失败转暂停，配对有进展或人工重新确认后重计。原最低价差等待保持不变。
- 每次重读账户、行情与风险，按已配对进度计算余量，重走权限、同 UID 锁、单写者与配额检查。批内已有订单时保留原单、成交、挂单与实仓核对，触价次数、重连和补对冲原有上限不变。人工暂停、急停、停机、重启、授权过期不自动唤醒。身份、原号、写入、账本、持仓、杠杆、保证金、额度、合约规则异常及残腿继续暂停或待核。
- 影响 `src/crossex/{open-retry,execution,generic-exec,rpi,pricing,pair,pair-pricing,market,maker-market,client,types,service}.ts` 及对应隔离测试。平仓、单批、名义组合、除息、自动调仓和一键平衡不增加自动复查。共享 REST 客户端拒绝带错误标记的矛盾委托回执。回滚先停任务，按原号核清在途及实仓，退回 `v0.351.8`，保留账本和原授权边界，人工确认后再继续。

| 执行阶段 | 可以自动处理 | 保留暂停或待核 |
| --- | --- | --- |
| 启动、继续、调参 | 仅已确认且仍在运行的任务按原调度复查 | 预览、确认、24 小时授权、账户绑定、写者、锁、配额、停机重启、人工控制及未决账本 |
| 首批及批间 | 无在途时复查账户读超时、临时 HTTP 错误、盘口断源、容量暂时读不到、行情过期或不同步、深度和滑点。低于最低价差仍按原间隔等待 | 账户过期或时钟异常、挂单及实仓不符、风险和额度不足、无效合约乘数或规则、专户推送变化 |
| 挂单、批内追价 | 纯行情变化或明确同步 Post-Only 触价。续挂在原批次内最多另等 1、2、4 秒，保留已成交量和批次限制。无活动单时短暂核仓读取失败最多补读两次。上述普通 Maker 分批开仓须按原号独立复查，与私有推送复查共用每批两次上限，严格复查中再遇缺失即中止 | 触价、追价、重连或批次上限，归属、风控、协议或证据冲突。活动单跟踪失败先撤查 |
| 撤单和断线 | 保留原号追查、滞留挂单复核、普通 Maker 有限重连及下节的撤单与满成并发处理 | 写入结果未知、主动撤单前异常结束、原号查无或成交不一致，不能凭撤单回执重挂 |
| 双 FOK 首腿 | 已知受理号的临时查单失败在原三次查询内重读。明确流动性拒绝或有受理号、原号终态零成且无相反证据时才可复查下一轮 | 请求无回执、部分成交、未知拒因、成交证据不符。既有在途按原号核对 |
| 对冲、补对冲及结束 | 按成交增量对冲，复用双 FOK 已有的价差、深度与拒单等待。挂单列表和仓位滞后按原限制重读 | 真实残腿、补对冲授权、对冲失败或结果不明、最终持仓无法核实，禁止借首腿复查追加 |

空腿 Maker 切换到通用执行路径。同步拒单须有明确触价标签，已受理的零成拒单还须有一致的受理号和精确拒因。本地主动撤余收到成功回执并核清原号零成交后，沿用正常间隔。提前自行结束、撤单回执不明或只查到相似拒因时暂停。所有发出的批内触价拒单都计入发送限频。成交和持仓变化同时到达时，先保留全部候选证据，再按原号核实。

### 并发读取与回退

一次查询中只要有已知风险，就不能用补读覆盖。批间有同轮行情，可用已读到的余额或持仓专属档位否决重试。批内或批末独立核仓缺少同轮定价时，若失败的并发查询已返回余额或专属档位，保留待核。没有这些待核数据的纯临时失败仍可补读。

刷新保护数据后若 WS 盘口失效而回退 REST，按腿保留本轮较低的容量与原时间。容量接口临时不可用时，已读到的两腿规则和合约规格仍须与回退盘口或有效缓存核对。合约、规则或乘数冲突时停止，复用缓存不延长有效期。涉及 `open-retry.ts`、`rpi.ts`、`maker-market.ts`、`market.ts` 和隔离测试。沿用上述范围、回滚版本及原号核对流程。

## KORU 分批开仓撤单与满成并发（2026-12-21，R3）

见[第九批回放、独立审查与验证记录](reviews/2026-12-21-koru-cancel-filled.md)。

- 用户可见行为。运行中的 Gate 普通 Maker 开多 KORU、Binance 等股市价开空，撤单明确返回找不到原单时，按原号复查。仅在确认本张全部成交、本批已足额配对、无挂单且双腿实仓与归属一致后，按原间隔进入下一批。区分撤单查无、超时和其他异常的暂停提示。
- 影响范围。限 `src/crossex/{client,maker-state,rpi}.ts`、`test/crossex-{client,ws}.test.ts`、本页、模块索引及审查记录。保留原号、累计成交与并发读取核验，不根据撤单回执或账户数量推断成交。
- 失败与回滚。零成交或部分成交撤余、读写异常、私有数据冲突、断线及人工停止不能借此继续。查不清保留原号待核，真实成交只按核实的增量对冲。停止新增，核清在途原单、对冲与两腿归属后保留账本，可回退至已发布的 `v0.351.7`，无配置和数据库迁移。
- 范围外。不改变下单、限频、价差、批量、风控、同 UID 锁及授权时限，不自动恢复已暂停或待核任务，不扩大到平仓、RPI、双 FOK 或其他组合。

撤单请求已绑定原交易所编号时，仅识别明确的 `TRADE_ORDER_NOT_FOUND_ERROR`。WS 须是已关联的 `cancel_order` 回执，代码为 `100001` 或 `100005`，载荷为空。REST 撤单须返回 400、404 或 422。两者都不接受额外业务字段，不解析或显示交易所错误正文。代码和标签含义见 Gate [私有 WS](https://www.gate.com/docs/developers/crossex/ws/zh_CN/) 与 [CrossEx REST](https://www.gate.com/docs/developers/crossex/zh_CN/)。

该回执只能触发原有撤后复查，不能授权重挂。最后一次撤单返回后再按原号查到 `FILLED`，且与已见终态一致，双腿均已结清、本批配对量达到原目标，才可能进入下一批。重新核实专户挂单、实仓与风险，期间收到其他异常、断线、人工暂停、停止或急停，仍按原保护处理。下一批保留临发检查。旧提示没有区分回执类型，不能据此还原具体错误码。

核验包括撤单回执前暂留的原单终态、每笔对冲的推送和查单终态。冲突在本批保留。对冲单号须唯一，合计成交量须与对应挂单相等。专户挂单按过滤前的完整列表核对，其他合约的挂单也会阻止本次续批。按最新可用盘口、风险档位和推送收紧后的可用余额复核剩余计划的保证金，结清与续批分别判断。

## KORU 跟踪核仓与主动撤单并发（2026-12-21，R3）

见[复现、独立审查和回滚记录](reviews/2026-12-21-koru-tracking-cancel.md)。

- 用户可见行为。Gate 普通 Maker 开多、Binance 等股市价对冲时，若跟踪账户恰遇逆价撤单，挂单列表短暂返回本单零成交撤单终态，先按原号核实。核清后重新读取账户和实仓，再按计划剩余量判断是否重挂。跟踪失败时区分挂单、账户读取、持仓及风险核验异常。
- 影响范围。限 `src/crossex/{client,maker-state,rpi}.ts`、`test/crossex-ws.test.ts` 的隔离回放、本页、模块索引和审查记录。保留在途读取中的风险限制。挂单列表和私有撤单推送均不能证明未成交，不能据此结清或重发。
- 失败与回滚。只处理本地已主动撤单、身份完整且私有回报一致的单笔记录。外单、冲突、未知结果、持续滞留、归属或风险异常均阻止自动重挂。原号未核清则保留待核。停新增并核清原单、对冲及两腿持仓后保留账本，回退至正式版 `v0.351.6`，无配置和数据迁移。
- 范围外。不改开仓参数、执行时限、增量对冲算法、写者及同 UID 锁，不为平仓、RPI 或其他组合新增恢复权限。已待核对的任务不自动继续。

这里的撤单仍未结清，不能当成上一批已结清委托的索引滞留。按合约过滤前，跟踪请求返回的原始挂单列表就必须只有一行，且与新鲜的私有零成交撤单推送逐项一致，包括原号、方向、合约、委托量、限价和更新时间。逆价保护发出首次撤单前，若已收到交易所零成交撤单推送，包括挂单回号前或查单途中收到的推送，早于或同毫秒的零成交活单不能触发首次撤单或授权重挂。

该请求只用于检查风险和归属，不能增加可用额度或证明空挂单。等待撤单回执、原号详情和并行读取结束，结清落盘后才比对先前记录。即使核实零成交，也禁用撤前快照，重新读取挂单与实仓。此时若已结清的同单仍在列表，沿用最多五次的有界读取。迟到成交按核实增量对冲，本批不再自动重挂。

## KORU 普通 Maker 开仓撤单与旧回报核对（2026-12-21，R3）

- 用户可见行为。暂停编辑后仍需单独确认继续。Gate 普通 Maker 买入 KORU、Binance 等股市价做空时，撤单期间同号零成交旧活单晚于更新的零成交撤单推送到达，按原号复查。只有核实终态、无挂单、实仓及归属一致且新盘口满足计划才可按剩余量继续。真实查单或回报异常保留暂停并标明出错环节。
- 影响范围。限 `src/crossex/rpi.ts`、`src/crossex/maker-state.ts` 的本批撤余和核验，`test/crossex-ws.test.ts` 的隔离回放、本页、模块索引和审查记录。覆盖最低价差从 0 到 1 bp、间隔从 5 到 1 秒的改参恢复。
- 失败与回滚。旧活单不能用于记账、撤单或授权重挂。查无、超时、成交迹象或冲突不得按此例外续挂。核不清保留原号待核，已证实的增量仍按原流程对冲。回退前停新增、核清在途委托和两腿持仓，保留账本，回退至已发布的 `v0.351.2`，无数据迁移。见[回放与审查记录](reviews/2026-12-21-koru-cancel-ordering.md)。
- 范围外。不改价差、批次间隔、授权、账户锁、对冲数量和通用回报校验。不自动恢复已暂停任务，不扩展到平仓、RPI、双 FOK 或其他组合。

在私有通道健康、委托身份和限价一致、无逐笔及成交迹象时，识别比有效 `CANCELLED` 零成交推送严格更早的 `NEW` 或 `OPEN` 零成交回报。旧活单时间不得早于本张挂单意图落盘前 1 秒，账户刷新不改变这个下界。旧读占用既有核验次数，不能据此发起或重复撤单。若本地尚未发起撤单，核清后暂停。已发起撤单则保留原号等回执后复查，仍须通过私有并行读取的结清检查。即使查清零成交也须重读账户后才能续挂。复查若出现实际成交，按核实的增量处理，本批不再自动续挂。

## Gate 普通 Maker 触价重挂与断线重连（2026-12-21，R3）

- **用户可见行为**　Gate 做多 KORU、Binance 等股市价做空的普通 Maker 开仓，保留每轮首挂后最多 3 次快速重挂。连续 4 张都是明确的 Post-Only 触价拒单且各自发出后 2 秒内核清零成交，显示等待提示，5 秒后核验原单、挂单、账户、双腿实仓与盘口，按本批剩余量重新报价。每批最多等 2 次，连续 12 张均触价则核对后暂停。混有普通撤单的轮次不额外续轮。
- **改动范围**　按 [Gate CrossEx 拒单说明](https://www.gate.com/docs/developers/crossex/) 识别 Gate POC 的 `label: ORDER_POC_IMMEDIATE, message: …` 格式，只保留安全代码。涉及 `src/crossex/{client,maker-state,rpi,types}.ts`、`test/crossex-{client,rpi,ws}.test.ts`、模块索引及审查记录。沿用原任务授权、同 UID 写锁、逐单额度预留、先落盘再发单和成交增量对冲。
- **私有连接**　同一开仓组合只对明确网络断开或心跳超时尝试重连。批内最多一次，连续运行期间最多两次，批间也计入。断线先按原号查撤并处理已证实成交，不重复记账。新连接须验证同一 UID，按原号复核末张 Gate 委托与其 Binance 对冲，随后核实无挂单、两腿实仓和开仓条件。保留批内已用额度、已成交量、原时限和重挂预算。另涉及 `src/crossex/{private-stream,service,execution}.ts`。
- **失败与回滚**　原因不明、风控拒绝、FAIL、超窗、撤单中及未核实的回报不触发触价等待。写入回执超时、协议错误、私有数据失效、查单异常和停机区分提示，禁止借重连继续。原单冲突、挂单异常或账实不符时中止并要求核对。手动暂停、停止、急停或重启不自动续单。回退至已发布的 `v0.346.1` 前先停止活动任务并核清在途委托、挂单及双腿持仓，保留账本和凭据，无数据迁移。
- **范围外**　不自动唤醒已经暂停的任务，不改价差、滑点、保证金和批次硬上限，不给 RPI、平仓、其他组合、同步写拒单或对冲单增加等待轮次，不切换下单模式。

私有通道在登录和订阅完成后才可能自动重连。只认异常关闭码 `1006`、明确的网络错误码或漏收心跳响应，任何未收回执的写入都优先否决。重新登录仅尝试一次，失败后不循环建连。每次最多复查末张 Gate 单和 5 笔对应的市价对冲，超出上限或明细不齐时停止自动续做。连接中断前的风险限制、已扣额度、持仓身份与已结清证据继续生效，原连接的推送不能授权新委托。两批间断线前收到尚未核验的推送，或重连时原有非零持仓的编号、创建时间不符或缺失，均阻止自动续挂。撤单会中断连续触价计数，恢复单以原批次满 180 秒为撤余期限，已成交部分继续按原规则对冲。相关替身还覆盖 `test/crossex-r3-hardening.test.ts` 与后台任务提示的 `test/crossex-refusal-contract.test.ts`。旧版只保留归类后的原因，历史截图中的具体拒因、断线类型无法追溯。见[复现与独立审查](reviews/2026-12-21-crossex-koru-retry.md)。

## 任务监控与双腿对照（2026-12-21，R2）

- 采用用户选定的双腿对照稿。组合、任务、持仓、盘口与委托、账户和历史在同一页定位，保留预览、草稿、推送和历史懒加载。传统等股任务显示已配对和已入账净敞口，通用任务显示主腿成交及目标配比。按任务合约列出本模块、实仓和整笔预计新增保证金。
- 仅改 `web/src/crossex/` 展示、相关测试和文档。已核实的杠杆成功通知收进最近操作，明确的日常挂单收起原号。撤单待核、未决、过期、残腿和冲突在首屏保留提示及原有处理入口。未核清的实际敞口不以入账数替代。异常和未知通知不按成功隐藏。
- 不改服务、账户权限、请求、执行或恢复流程。读取失败保留上次快照提示，不据此放行操作。回滚至已发布的 v0.345.2，无数据迁移，升级前按原流程停止任务并核清原单和持仓。

操作记录仅展示当前账本最近一条杠杆核实成功通知，不另存交易数据。普通 Maker 和 RPI 须在执行中、已回号、任务授权和挂单均在时限内、合约和方向一致、账户新鲜且全部已知合约账实一致、没有冲突或成交迹象时才允许收起原号。普通在途提示仍保留实际敞口待核及防重复下单提醒。暂停或停止后仍有挂单时明确标注撤销结果待核实，不从普通在途状态推断撤单成功。任务标题保留原计划，腿卡按当前委托显示实际类型，等待补对冲时标明 FOK。详情、执行参数和任务记录只读，不增加轮询。

## KORU 开仓成交与迟到仓位核对（2026-12-21，R3）

见[复现、独立审查与回滚](reviews/2026-12-21-crossex-position-lag.md)。

- **行为**　Gate 普通 Maker 或 RPI 开仓、Binance 市价对冲时，区分本笔成交同毫秒的中间仓位和上一批已结清的旧仓位。只有身份、时间、方向和成交区间均有证据时才允许继续核对。持仓编号变化、仓量异常与陌生或矛盾的委托推送分别提示。
- **范围**　限 `src/crossex/{client,maker-state}.ts` 的私有持仓时间、推送核验和错误原因，`test/crossex-ws.test.ts` 的隔离回放，本页、模块索引及审查记录。旧帧不能证明已成交、增加余额或解除风险上限。实仓未对齐时仍须按原号及现有有界账户回读核实。
- **失败与回滚**　新时间的仓量回退、同量换仓、第三腿、外单、未决或持续不一致仍阻断后续批次。停止任务并核清两腿实仓、在途委托及残腿后保留账本，回退至已发布的 `v0.345.0`，无配置或数据库迁移。
- **范围外**　不改动下单量、报价、账户锁、撤单、只减、OKX、双 FOK、通用组合及恢复授权。已有待核对任务仍须执行「核对订单与持仓」，核实后按原计划状态人工决定是否继续，不自动重发或改写归属。

满成回报与同一腿的中间仓位可能使用相同毫秒时间。只接受本次新增成交区间内部、未相对已见仓位回退、目标数量已记入账本的中间值。此时禁用本张单的快速授权，保留已有委托证据，回读实仓和挂单。跨批旧帧还须在 6 秒内、属于上一笔同腿全成单的数量区间，且本批开始时已读到同一编号、同一创建时间、更新时间严格晚于旧帧且覆盖该成交的交易所实仓。仅本机采样时间晚于旧帧不能作为依据。上述判断不依赖页面显示的数量。

**审查补充**　`src/crossex/rpi.ts` 的结清入口和 `maker-state.ts` 共用本张原单的满成证据。退回 REST 核查时，原先看到的满成终态继续约束后续 WS 和 REST 回报。状态、数量或均价矛盾时记下冲突，保留未决并停止续批。两腿结清后仍按各自满成时间识别滞后，防止另一条腿更晚的时间掩盖本腿新发生的回退。范围外事项与回滚步骤同上。

## 开仓预计占用保证金（2026-12-21，R2）

- 开仓委托和任务进度条下方分别展示整笔计划预计新增的持仓初始保证金，列出两腿和合计。草稿取当前输入或已锁定的预览数量，任务取原计划总量，挂单在途也能查看。估算不计起仓，不随已配对量递减。原有剩余计划含缓冲需求仍单独显示，未决时继续隐藏。
- 复用 `src/crossex/pricing.ts` 的持仓初始保证金公式，按每腿标记名义额除以计划杠杆，另加名义额的 0.075%。按整笔数量、配比、汇率和对冲腿步长试算。实际分批取整、价格和成交量会影响最终占用。
- 估算、预览和全仓保证金面板中的计划金额统一按执行方式标注单位。传统 KORU 按 USDT，通用双腿（含 KORU 切换至 B 腿挂单）按 USD。保证金明细中两腿简称相同时补充合约计价币。见[审查与验收](reviews/2026-12-21-crossex-opening-margin.md)。
- 仅在 `web/src/crossex/` 的表单、委托与进度组件及样式中展示。数据过期、合约不符、杠杆未核实或缺少汇率时显示「—」。只减平仓隐藏。保留既有预览、挂单预留、资金校验与执行流程，无新增请求或持久化。回滚到 `v0.344.4` 无需迁移。

## KORU 开平仓排位、提前撤单与暂停编辑（2026-12-21，R3）

- 用户行为。仅 Gate 多 KORU、Binance 等股空的 Gate 普通 Maker 调整追价。开仓买一上方一跳，平仓卖一下方一跳，优先保排位。按批间隔的 10% 等待，最短 1.2 秒、最长 6 秒，再加已配对比例乘以 2 秒，之后按原保护界限争取成交。Binance 原生最优价仅作不利撤单信号。交易继续使用原执行深度、账户、限频与临发检查，已成交增量立即市价对冲。
- 暂停后可在任务内修改开仓或平仓总量、每批上限、间隔、最低价差与滑点。新总量包含已成交量，按剩余量校验。保存不改变原任务、已成交归属、记录和授权时间，保持暂停，须另行确认继续。锁定账户、组合、方向、模式、挂单腿、杠杆和条件规则。
- 范围。修改 src/crossex 下的 types、pricing、rpi、maker-market、service 与原生行情订阅，web/src/crossex 任务监控、表单与写请求，对应离线测试、回放、浏览器与模块索引。排位与提前撤单不扩展到 RPI、FOK、其他组合。沿用既有拒单策略，不改 SQLite 同步、对冲单类型、费率或账户接入。
- 失败与回滚。原生行情断线、乱序及过期不能授权交易，继续由原执行行情保护。撤单须按原号核清，未决与冲突禁止盲目续单。编辑遇到账实不符、在途、旧修订或校验失败保留原计划。无需迁移，回滚前停止任务并核清委托、双腿实仓和归属，保留账本与连接，可退至已发布的 v0.347.0。

首次发送计时，撤单重挂不重置。并列最优保留原单，同侧报价等于上一张成交或撤销的价格时先保价，避免追自己的残影。平仓初始卖价取卖一减一档、买一加一档、整批对冲末档乘最低价差比率向上取整三者最大值。追价时退回后两项的保护下界，始终只减。开仓继续按下节的硬上限约束。进度等待只控制主动提价或降价，危险偏移撤单无需等候。

原生行情使用 Binance USDⓈ-M 公共流 `koruusdt@bookTicker`，只接收目标合约时序递增、买卖价量有效、交易与事件时间距接收不足 500 毫秒且领先不超过 100 毫秒的帧。开仓在原生买一低于挂价乘最低价差比率时撤，平仓在原生卖一乘该比率高于挂价时撤。旧于执行深度的帧无效。原生信号不能用于放宽价差、触发追价或决定对冲数量。撤后须核清原单，等执行深度不早于撤单信号再重新定价。两腿成交、对冲回报优先。

「任务监控」暂停后选「修改参数」，编辑后点「保存参数」，核对原计划、新计划和剩余数量，再点「确认保存」。名义额和同向组合不适用最低价差。服务端按任务号、账本修订、绑定版本、UID、模式、挂单腿和原剩余量校验，重新读取账户与盘口。新总量必须大于已完成数量，平仓余量不得超过归属实仓。保存与命令回执一同提交，原号重试不重复生效。旧确认失效，点击「继续执行」才会按新计划重新授权。

原生行情订阅随每张挂单使用当前连接，批内重连后继续有效。重连和连续触价等待仍只适用于原有开仓模式。回号前已部成时记住逆价，优先对冲后再撤余。慢核仓与撤单并发时，若部成推送被撤单终态覆盖，按原号补查，凭核实的成交增量对冲。保留原单意图直至核仓审计和撤后查单均完成。

提前撤单时的并行补查和常规查单遵守同一失败规则。开仓或平仓任一原号补查异常，本批即失去自动续挂和重连资格。仍按原号核清并对冲已证实增量，核清后暂停，持续查不到时保留原号待人工核对。

补充边界。暂停编辑也可用于通用双腿。为防编辑后原本匹配的数量被单腿取整破坏，`pair-pricing.ts` 按配比和双腿步长计算主腿可精确配对的数量，覆盖金额换算、余量和尾批。只有反向数量组合能修改最低价差。`generic-exec.ts` 只在确定首腿未发出或明确拒绝且无成交证据时清本轮 KORU/EWY 对冲检查，未知结果继续拦截。原生行情在挂单临发前可否决不利价格，已发送待回号时记住撤单需求，核实原号后撤。核仓期间有真实增量仍先对冲，核仓失败不续挂。

详见[独立审查、成本与成交时间对照](reviews/2026-12-21-crossex-koru-pace-edit.md)。

## KORU 普通 Maker 开仓报价与速度反馈（2026-12-21，R3，旧版基准）

见[独立审查、错失卖单场景与延迟回放](reviews/2026-12-21-crossex-koru-queue.md)。以下 600 毫秒与仅限开仓的说明为 v0.346.0 基准，当前以本页开平仓排位一节为准。

- **用户行为**　仅 Gate 普通 Maker 多 KORU、Binance 市价空同数量 KORU 的开仓。首次以买一上方一档争取排位，按整批对冲末档、最低价差与 Gate 卖一封顶。已经领先或并列买一时不随空腿单独上涨，真实被抢时跟价，双腿已配对进度落后时恢复原积极报价。缩短重挂与下一批读取空窗，保留批间隔和全部撤挂限频。
- **影响面与文件**　预览与首单、跟踪、续挂、临发复核共用定价，改动 `src/crossex/{pricing,types,rpi,maker-market}.ts`、`test/crossex-{pricing,rpi,ws}.test.ts`、本页、模块索引与审查记录。验收使用同盘口、同来单的隔离替身，比较已配对量、价格和等待，不把盘口试算当作实盘速度证据。
- **失败与回滚**　不利偏移、穿价、深度和风险失效仍优先撤单。账户、限额或报价失效不得发单，未核清原单、对冲或残腿不得续挂。停止计划、核清所有在途委托与双腿实仓，保留账本，回滚至已发布的 `v0.344.3`。无持久化或配置迁移。
- **范围外**　不改 RPI、平仓、双 FOK、OKX 或其他组合的策略，不改权限、配额、增量对冲、恢复或用户授权时间。不连接实盘，不代升级服务器。

**实际口径**　首挂取 Gate 买一向下对齐后加一档、卖一下方一档、Binance 整批可卖末档按最低价差倒推的最高买价三者最低值。并列买一保留原单，只有严格更高的买价才构成被抢。重挂时买一仍等于上一张的价格，先按该价封顶以免追撤单残影。开仓起订量、试算、续挂和临发核对使用对应的挂价。保护撤单独立比较原硬上限，深度不足、穿价、保护失效或风险异常均不能因保排位而延后处置。

每批从首次发送开始计时，进度只认本批已核对的 Binance 对冲股数占本批目标股数的比例。经过 600 毫秒加该比例乘以 2 秒，恢复按原硬上限积极报价，直到本批结束。例如无成交为 600 毫秒，已对冲一半为 1.6 秒。该时间仅触发重估，仍须满足账户和行情时效、最小驻留与追价防抖。成交核对和即时对冲优先。部分成交撤余并核清后，并行读取实仓与新行情，保留容量刷新、消耗扣减和临发守卫。下一批到时若推送已过期，直接读取含规则、容量、标记与深度的新快照。实际成交速度取决于卖单限价、数量和排位，不能由挂价或回放保证。

主动追价前按剩余计划复核容量、档位和保证金，无法续挂则保留仍然安全的订单。模拟释放本张未成交部分冻结的保证金只用于判断是否值得撤单，不用于下单。并行预取的推送或 REST 盘口在核仓后失效时，补读一次。普通 Maker 与 RPI 共用的续挂试算在每次取盘后重新应用推送的余额及杠杆约束，并同步记录账户修订号，避免补盘期间收紧的风险限制漏检。

## Binance KORU 空与 Gate EWY 多 1:3 交易完善（R3，2026-12-20）

- **用户行为**　名义组合按批保护授权、成交后复核配比，部分成交撤余核清并对冲，残腿提供限价补齐和只减入口。收盘调仓按实际缺口续调，明确双阈值和独立金额触发。目标预设新增组合持仓、基差、费用、除息假设、条件开平与止盈，新增自动行为默认关闭，预览确认后才执行。
- **影响范围**　src/crossex 的 types、pair、guards、pair-pricing、generic-exec、rebalance、market、client、service 与组合计算，src/service/domain-assembly 通知接线，web/src/crossex、单测和浏览器替身。沿用现有 SQLite JSON、UID 锁、同一写者、预览和原号证据。通用名义修复覆盖相同执行分支，保持原等股执行器独立。
- **故障与回退**　行情过期、归属异常、资料不齐不授权新增风险，结果未知只核原号，冲突保留原证据。失败停止追加并告警。回退到已发布 v0.343.0 前，停计划和自动调仓，核清所有在途、残腿和调仓原单，完成平仓或人工交接，禁止在旧版本恢复新条件计划。
- **范围外**　不转账、不改杠杆、不代开自动交易、不连接实盘、不部署服务器。永续分红以对应结算为准，模型与假设不入实收。

### 首次正式发布补验

v0.344.0 的主线浏览器测试仍期望超出 2% 偏离的金额通过，发布门禁未通过，该标签没有正式包。v0.344.1 在 `web/browser/crossex.test.mjs` 同时验证拒绝和通过两种金额，`src/service/rollback-rules.ts` 与 `test/rollback-preview.test.ts` 仅收录正式包并验证跨版本人工核清提示。交易行为和偏离门槛保持不变。回退目标仍为 v0.343.0。

### 实现及核验口径

按两腿完整合约、方向和名义比例识别组合。同步标记价相差不超过 2 秒，有效期 12 秒。单批首腿上限按标记价、委托价与卖出时买一价三者最高值并折美元计，开仓试算和成交后按全仓标记名义核对 2% 偏离。Maker 与 RPI 使用私有成交唤醒、按原号撤余、终态和账本归属核清、限价 IOC 对冲的串行流程。零成交核清后最多连续追价 8 次。未知委托、冲突、超时、封顶及未对齐进入待核。时间限制只约束发单与撤单控制，网络和交易所延迟仍会产生敞口。持久化每批起点和授权上限，不能仅凭两腿都有仓位结案。

只减退出支持按比例预填，反向挂单全成时沿用本批授权主腿数量。缺腿先核清原号、停止任务，再独立预览补齐或只减。可核实原持仓身份时才允许手动调仓或修复，两种操作不互相回落，按预览限量限价确认 IOC。开仓条件每批同时满足，退出条件任一满足后锁定只减方向。净浮盈按两腿未实现收益加持仓资金费、减持仓手续费，缺失不猜测，已平部分不计入。基差和费率按主腿名义计 bp，收益空间另扣入场盘口与手续费、预计退出手续费、一天净资金费。除息穿透估算、公告录入和实收隔离，特殊资金费混合结算时不重复入账。

自动调仓开关绑定当前账户版本和组合，变更后须重新确认。默认沿用标记价，可选指数价目标。常规时段按美东日历含半日市，手动只减修复保留。触发为金额与偏离同时满足，或独立金额达标。EWY 总额及当日调仓新增额、可用保证金底线、日净付上限可留空。按美东日期用已成交股数乘买入保护价累计调仓新增额。每轮限一笔，成交后重新按账户和行情核对，仍偏离则冷却并只在授权窗口内续调，每日自动尝试最多 48 次。封顶、异常及暂停通过既有通知通道限频告警，未配置通知不影响交易保护。

## 合约价差入口与委托页简化（2026-12-20，R3，回滚 v0.338.0）

- **用户可见行为**　启用 CrossEx 后，合约价差工作区提供直达入口，机会表及详情可按原方向带入同标的双腿。只读组合标为行情。导入不带金额、预览和授权。CrossEx 首屏突出方向、价差、盘口与委托，收起预设、费用和规则明细，保留风险、未决与任务处理。
- **影响面**　对照工作台 project_aggregation 7745181 的 modules/monitor/lib/crossex-import.ts、modules/crossex/src/App.tsx 和 relayout.css。改动 web/src 下 monitor、monitor-perpetual、路由与标签、App、crossex 页面、草稿初始化及样式，src/crossex/catalog.ts 与 types.ts 补充 Hyperliquid 分市场标识，相关单测、浏览器测试与文档。入口与直链共用原生映射和同名排除规则（src/live/native-symbols.ts、native-spread-form.ts、entry-identity.ts）。
- **失败与回滚**　过期、倍率、场所或身份无法确定时阻止导入。落地核对在售目录，失败提供重试与返回，绝不静默换腿。切换时复用原盘口及预览失效保护。停止新任务、核清在途与残腿后按原升级流程回到 v0.338.0，无配置和数据迁移。
- **范围外**　不更改执行、归属、凭据、锁、限额、计费、风控与预览确认流程，不为只读场所开通交易，不连接真实账户或部署服务器。

**实际做法**　地址为 `#/crossex/<多腿完整合约>/<空腿完整合约>`。仅按完整代码、同标的、不同场所恢复数量比 1:1 的组合，A 做多、B 做空。监控点击时复核原生合约、分类、倍率、计价和结算、上下架状态与价格时效，资金费模式额外复核两腿费率。拒绝将 OKX USDC 永续映射到 X-Perps，Hyperliquid 因单笔上限缺失，导入仅开放主盘行情，现盘规格缺失、过期或变为分市场时隐藏盘口。切换 KORU 空腿时清除旧组合，按当前场所显示对冲方式。通用持仓明确 KORU 摘要范围，确认和恢复使用标的单位。落地按标的读一次目录，再订阅原有状态与双盘口。导入金额留空，原 `#/crossex` 不带参数时仍用既有初始值。

普通盘同标的、同计价币、等量多空组合在金额留空时展示买一卖一的参考价差，填入后展示本批均价差、即开即平净额及适用的 RPI 对比。沿用盘口来源、过期、撤盘和双腿时差限制。异币不展示未换汇价差，深度不足不退回一档试算。保留持仓、任务与风险状态，手机可用「去委托」直接定位。只对原 KORU 执行模式展示股息情景。详见[审查记录](reviews/2026-12-20-crossex-spread-entry.md)。

## 四所只读行情（2026-12-20，R3，回滚 v0.335.0）

- **用户可见行为**　Deribit、Lighter、Aster 和 Kraken 的在售永续可在任一腿搜索、选择，查看原生盘口、标记和资金费信息。双盘口复用页面、轮询和 SSE，按来源时间淘汰旧值。缺项留空，异币不假设平价。含新增所的组合仅供查看。
- **影响面**　`src/crossex/` 下 types、pair、catalog、market、book-spec、books、原生适配器与 service、guards、maker-market、generic-exec、rebalance、client 等直接相关交易入口，`web/src/crossex/` 双腿选择、深度、资费及操作限制，相关单测、浏览器测试、模块索引及审查记录。保持原五所执行范围。
- **失败与回滚**　身份、线性合约规格、源时刻或增量连续性无法确认时拒用相应行情，重新取证。撤盘后不回填旧行情。停新增任务，核清在途和残腿后按原流程退至 `v0.335.0`，四所将不再可选，无账本或配置迁移。
- **范围外**　不为四所启用实盘、调杠杆或自动调仓，不修改未决查核、归属、锁、风控阈值和凭据。使用公开只读数据及隔离替身，禁止实盘与服务器部署。

公开接口按完整 CrossEx 合约匹配原生在售合约，核对币种、数量步长与价格档位。页面展示前五档，盘口 6 秒、标记价 12 秒、规格 30 秒失效，断流后可回退到未撤销的有效 REST。执行订阅、预览、恢复发单、杠杆、调仓和客户端写入仍限定原五所，既有查单、撤单和待核对入口保留。

| 行情 | 实际换算和恢复 | 资金费 |
| --- | --- | --- |
| Deribit USDC | 线性 `BASE_USDC-PERPETUAL`，原生 amount 已为标的数量，核对 contract_size。按 change_id 接收不分组 20 档快照 | current_funding 为当前 8 小时口径，连续结算，无下一离散时点 |
| Lighter USDC | 主网活跃 perp 代码与 market_id 双重匹配。逐单剩余量按价合并，满 100 单舍末价，REST 无源时刻，显示经 Date/Age 收紧的请求时间。推送首帧后按 begin_nonce 和 nonce 接续，取 last_updated_at 微秒 | 最新 market_stats 的 current_funding_rate 由百分数转为小数，整点等上一期落定。没有有效推送时不以历史费率填补 |
| Aster USDT | v3 在售线性永续，含中文标的。按 LOT_SIZE 和 PRICE_FILTER 核对，推送核对完整 20 档频道、交易对、T 与 u | 使用 premiumIndex 费率及下一结算点 |
| Kraken USD | 仅 Multi-M 线性永续 PF，BTC 对应 XBT。Unified WS 首次核对 instrument，按原始十进制文本逐帧校验 10 档 CRC32，再将负数量精度的批数还原到币数。REST 取 serverTime，数量已展开 | 当前小时的 relativeFundingRate 和下一整点，不以绝对金额或下期预测替代 |

Deribit 与 Aster 各自对比同一合约 REST 和 WS 的原生序号，断流时保留已确认撤盘，只有源时间跨过旧盘窗口的新快照才可重置序号。Lighter 预估按推送时间独立保留不足 20 秒，REST 标记另标请求时间。只读组合中持仓摘要仍限原账户跟踪范围。调整杠杆时，仅省略合约才兼容原三所 KORU，指定错误合约直接拒绝。详见[四所公开数据与审查记录](reviews/2026-12-20-crossex-four-venues.md)。

## 五所行情与执行深度核对（2026-12-20，R3，回滚 v0.334.1）

核对了 3,906 个可选代码。发生规格冲突、变化或恢复时，执行端的撤销时刻覆盖行情源允许领先的 1 秒，随后等新盘口与标记价。调仓估值复核两腿标记价，非目标腿允许无盘口。详见[公开样本、失败用例与三轮独立审查](reviews/2026-12-20-crossex-market-coverage.md)。

- **用户可见行为**　Bybit USDC 按原生 `PERP` 代码订阅。OKX USDC 按原生 X-Perps 合约族动态选取唯一在售合约。Hyperliquid 按 CrossEx 的 DEX 标识订阅，缺单笔上限时开放只读行情，继续禁止交易。Binance 拒绝错标的回包。双腿切换时沿用同一合约的撤盘时间，异币种不展示未经换汇的价差与净额。
- **影响面与待改文件**　`src/crossex/{market,books,maker-market,catalog,types}.ts`、`web/src/crossex/` 盘口、目录和错误提示、对应 CrossEx 测试、本文、模块索引、经验及审查记录。状态与执行共享原生 REST 解析，页面 WS 与执行 WS 保持独立。执行 WS 的 Gate、OKX 原始张数按对应合约乘数换算，Bybit 使用支持的单档频道。
- **失败与回滚**　合约身份不唯一、规格过期、缺档或错序时停止使用相应数据。保留交易保护、深度、时差和风控限制，不用旧帧填补未知规格。异常时停止新任务，核清在途状态，按原流程回退至 `v0.334.1`。无数据迁移，旧版存在原行情问题。
- **范围外**　不改变交易写入、账户权限、持仓归属、未决恢复及符号格式，不新增交易所。验证用公开数据和隔离替身，不接真实账户、不发单、不部署服务器。

首审补充范围包括 `book-spec.ts`、`execution.ts`、`generic-exec.ts`、`rpi.ts` 与 `rebalance.ts` 的合约规格记录及发送前校验。独立记录每个合约已知的最新规格，回退 REST、独立短腿及已取到的报价都要核对变化时间，规则或容量同时失败不能丢掉规格证据。前端含 `CrossExAccount.tsx`，隔离持仓行合约与切腿状态。回滚与原有范围外事项不变。

公开核对使用 [Gate CrossEx 合约目录](https://www.gate.com/docs/developers/crossex/en/) 与 [OKX 原生合约规范](https://www.okx.com/docs-v5/en/)。2026-12-20 的 OKX USDC 目录 272 条均匹配唯一 `FUTURES`、`ruleType=xperp`、`settleCcy=USD` 的线性合约。按 `BASE-USD_UM_XPERP` 查族，再核对未到期、面值币、步长、最小数量与价格步长，盘口、标记价和资金费均用返回的完整 `instId`。Bybit USDC 使用 `BASEPERP`。Hyperliquid 依据合约 `tag` 精确区分主盘、xyz、para、io，同一原生代码优先显示源时间较新的 20 档。单笔上限为空时保留空值，执行规则仍校验失败。现有代码格式外的合约和未接入交易所不开放。

## Gate 小数张与 Bybit 盘口恢复（2026-12-20，R3，回滚 v0.334.0）

已在 BTW 公开行情验证三个盘口、标记价与资金费。Gate 规格丢失和恢复时分别撤销旧深度，恢复后仅接收更新的源时刻。详见[复现、独立审查与验证记录](reviews/2026-12-20-crossex-gate-bybit-books.md)。

- **用户可见行为**　Gate 普通盘与含 RPI 盘分别按原生合约乘数换算，支持小数张。Bybit 恢复标记价、资金费和普通盘，页面在首个快照后持续显示更新的 50 档。状态试算和执行复核仍分别要求新鲜的行情。
- **影响面与待改文件**　`src/crossex/market.ts` 的原生公开 REST 读取供状态、预览、执行与调仓复用。`src/crossex/books.ts` 和 `bybit-book.ts` 仅服务页面。`src/crossex/pair-pricing.ts` 在通用双腿试算、预览及首腿发单前补齐双腿 2 秒时差校验，防止等待价差掩盖其他阻断项。同步更新 `test/crossex-books.test.ts`、相关定价测试、本文、模块索引、经验与审查记录。
- **失败与回滚**　规格无效或变化时清除旧盘。Bybit 缺快照、序列中断或坏增量时停止展示该盘并重新同步，保留撤盘证据。普通盘仅可回退至仍有效且晚于撤盘的 REST。保留 6 秒盘口、12 秒标记价与双腿 2 秒时差保护。出现异常先停止新任务并核清在途状态，按原流程回退至 `v0.334.0`，无需数据迁移，旧版本会重现行情限制。
- **范围外**　不改账户、权限、交易写入、订单恢复、独立执行 WS、手续费、仓位或阈值。公开行情核验不接账户，不执行实盘操作，不部署服务器。
- **首审后补充**　`src/crossex/generic-exec.ts` 在首腿和对冲腿各自发送前复核本次报价期限。首腿过期不发，对冲腿按首腿成交后重读的行情和账户复核，过期保留首腿成交并转待核对，沿用已有原号与未决处置。仅价差不足时才等待，有其他错误先提示。页面保留 Gate 规格变化和 Bybit 坏帧的撤销时间，拒绝较旧的 WS 和 REST。补充盘口、定价及 `test/crossex-multi-pair.test.ts` 失败路径，回滚与范围外事项同上。

## CrossEx 委托面板按金额分批与总量/单批提示分离（2026-12-20，R3，回滚 v0.331.0）

- **用户可见行为**　（1）在 `#/crossex` 委托面板的「开仓 + 按金额折算 + 分时」模式下，「每批上限」输入框同步切换为按金额填写（与上方参考金额严格按执行链路保持同口径：传统 KORU 执行链路为每腿 `USDT`，通用双腿及传统 KORU 切换对冲腿挂单链路为主腿 `USD`，默认 `5000`），前端按与总金额相同的标记价与步长规则折算为主腿 `plan.slice`；切回「按股数」、点击委托面板「只减平仓」或持仓面板「填入平仓计划」时，自动把金额草稿折算后的每批股数同步带入股数模式（不受较小开仓试算总金额封顶污染，且保留原金额草稿供切回恢复），「单次」模式不校验每批输入也不把总量写入分批股数。（2）修正参考金额下方提示将总量主腿与单批挂单腿混写的误读：按 `isLegacyExecution` 拆分为「总计折算提示」（总参考金额下方，明确标出总计主腿/每腿股数及通用链路挂单/对冲腿总计约估股数）与「单批折算提示」（分时每批上限下方，明确标出每批上限折算主腿/每腿股数、单批/首批挂单或对冲腿实际股数 `nextB`，以及按总量封顶等效单次或尾批均衡调整后的首批股数）。
- **影响面与待改文件**　纯前端与测试/文档改动，限 `web/src/crossex/{crossex-form.ts,use-crossex.ts,CrossExPage.tsx,CrossExAccount.tsx}`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、本页、`docs/module-index.md` 与 `docs/reviews/` 审查记录。**零后端代码、零 `Plan`/HTTP 契约、零 SQLite DDL 与账本变更**：后端继续以固定主腿股数 `plan.qty`/`plan.slice` 执行步长、最小下单量、深度与恢复校验。
- **失败路径与回滚版本**　（1）金额分时模式下，空串、空白、负数、`0`/`-0`、科学计数法或超位小数立即拒绝并提示「每批上限金额」错误；折算结果小于 1 个步长时明确拦截并提示「每批上限金额过小，无法折算有效股数，请适当提高每批上限金额」；非 USDT 计价币缺少折 USD 实时汇率时严格 fail-closed（不默认汇率 `1`），总计对冲/挂单腿约估在缺汇率或行情错配时降级为配比文字说明。（2）切组合过渡期盘口尚未切齐（含同所异标切回传统 KORU，如 `GATE/BINANCE` 仍持 EWY 盘口）时，`marketMatchesDraft`、`tryConvertAmountToShares` 与 `useCrossEx` `switchingShort` 同时校验双腿 `symbol`，避免用旧组合标记价误算股数或放行预览。（3）实盘预览锁定（`livePreview`）期间，总量与单批提示严格读取锁定快照 `preview.plan` / `preview.pricing`，不随实时标记价漂移。（4）超总量封顶沿用 `Decimal.min(slice, qty)` 并在单批提示明确标出「已按总量封顶，等效单次」，但未预览切股数或切平仓时仍从 `sliceAmount` 独立折算以免被较小开仓试算金额截断；低于最低名义额仍由下游定价校验阻断预览与发单。（5）**回滚目标为 `v0.331.0`（`966f4bda`）**：纯前端改动，无数据、配置或账本迁移，按标准升级流程直接回退即可。
- **范围外事项**　不改动后端执行器、定价引擎、风控/杠杆/调仓/历史逻辑与 `Plan` 字段结构；不将「只减平仓」改为按金额输入（平仓仍锁定按本模块实仓股数）；不自动用现价反算覆盖用户既有金额草稿；不做服务器部署，真实账户交互留待上线后核实。

## CrossEx 委托面板双边可选 Maker 挂单与 RPI 智能默认（2026-12-20，R3，回滚 v0.329.3）

- **用户可见行为**　（1）在 `#/crossex` 任意双腿组合（含 `BN KORU 空 + Gate EWY 多 (1:3)`、`BN KORU 空 + HL EWY 多 (1:3)`、`Gate KORU 多 + BN/OKX KORU 空 (1:1)` 及自定义组合）选择 `Maker + IOC` 或 `RPI + IOC` 时，委托面板直接提供「挂单腿（Maker）」一键切换器，显示两条腿简称，无需点「+ 自定义」互换两腿或折算倒数比例；默认保持 `'A'`，完全兼容既有行为、存量任务与历史数据。（2）预览保护价、试算挂单价、批次股数、角标（选 `legB` 时不再误标 `+ 市价`）、实盘确认弹窗与任务进度同步反映所选挂单腿与 IOC 对冲腿。（3）`RPI + IOC` 模式下任一腿支持 `supportRpi` 时按钮即保持可点；若当前挂单腿不支持 RPI 而另一腿支持，点击 `RPI + IOC` 时自动切至支持 RPI 的那条腿（并在「挂单腿」中禁用不支持 RPI 的一侧并给出说明）。（4）传统 KORU 组合（`Gate KORU 多 + BN/OKX KORU 空` 1:1）保持 `makerLeg === 'A'` 走既有 `koru-` / `rpi.ts`（含私有 WS 0ms 追价与 Binance 市价对冲）零变化；切为 `makerLeg === 'B'`（如 `BN KORU 空` 挂单）及全部非 legacy 组合统一走 `cx-` 通用链路（45s TTL 挂单 + REST 核单 + 超时/停止撤单 + 限价 IOC 对冲，并在界面明确提示）。
- **影响面与待改文件**　后端限 `src/crossex/{types,pair,guards,pair-pricing,generic-exec,execution,service,history}.ts`、`src/read-projections.ts`、`src/service/rollback-rules.ts`（新增 `CROSS_EX_MAKER_LEG_IN = 'v0.330.0'` 手动核清规则）；前端限 `web/src/crossex/{crossex-form,use-crossex,CrossExPage,CrossExAccount}`；测试限 `test/crossex-{multi-pair,history}.test.ts`、`test/rollback-preview.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`（既有 `test/crossex-refusal-contract.test.ts` 未改且回归通过）；文档限本页、`docs/module-index.md` 与 `docs/reviews/` 审查记录。**零 SQLite DDL 变更**：`Plan` 新增可选字段 `makerLeg?: 'A' | 'B'`（仅在 `isMakerMode(mode) && makerLeg === 'B'` 时显式写入，缺省视为 `'A'`），发单前随 `job.plan` 与精确 `job.pending` 同事务落盘。同步修复并加固：`service.ts` 拆分 `needsLegacyRecovery()` 与有界退避的 `needsGenericMakerRecovery()`（`cx-` 挂单最长重试 10 轮、指数退避 3–30 秒且持锁期间最短 30 秒并纳入 SIGTERM 排空）、`generic-exec.ts` 撤单走 `runtime.cancelMaker`（单轮最多重试 3 次，非身份冲突瞬时失败不永久吞撤）、`applyGenericTerminal` 原子推进 `legA` `job.done` 与 `job.batches`、`isPairCleanlyMatched` 对 `qty` 模式严格零漂移并对 `notional` 模式拦截未足额对冲、`estimatePairBatchUsd` 统一 `start` 与 `executePairBatch` L205 双腿配额估算且前置拒绝转 `paused` 不再触发 `halted = true`、`types.ts` `usesMarketHedge` 排除 `makerLeg === 'B'` 及非 legacy 1:1 组合、`history.ts` 修复 `cx-` UUID 切片、非 `GATE` Maker 与 `cx-f-` 识别（历史自动配对范围仍仅覆盖 1:1 等量批次）。不改动 `src/crossex/{rpi,maker-state,maker-market,client,ledger,evidence,books,market,catalog,rebalance,credentials,module}.ts`、`src/service/{l205-wiring,global-risk}.ts`、鉴权与 Step-Up。
- **失败路径与回滚版本**　（1）严守 L039/L205/L212：`plan.qty`/`plan.slice`/`job.done`/`job.startOwned`/`pricing.next`/`pricing.gateLimit` 始终锚定 `pair.legA`（`nextB`/`shortLimit` 始终锚定 `pair.legB`），`applyGenericTerminal` 按真实成交的 `legA` 推进 `job.done`（确保 `legAOwned === startOwned + done` 且对冲结算后 REST 滞后不丢进度）；挂单腿成交后若对冲腿拒单/部分成交/规则或容量（按 `fxSecond`）不足/行情过期，保留已入账实仓并转 `review` 拦截续挂与普通 `reconcile` 误放行，平仓双腿均归零时正常收尾。（2）`parsePlan` 拒绝非法 `makerLeg` 及非 Maker 模式下传 `'B'`；`start`/`resume` 经 `confirmMakerLeg` 强校验确认参数与 `plan.makerLeg` 一致；`resume-hedge` 与 `verifyResolveConflict` 对 `!isLegacyExecution(plan)` 明确拒绝（前端同步隐藏无效冲突结清按钮并补齐 `canHandoffConflict` 全合约空仓检查），引导至通用对账、一键平衡（legacy KORU）或外部全平满 120 秒交接。（3）`cancelMaker` 强校验写租约、账户锁、凭据指纹、`job.pending` 全字段、`pendingId === orderId` 与 `!pendingIdentityConflict`；`cx-` 撤单失败或超时不代表未成交，有界重试并按原号 `lookup`。（4）`OrderRejected` 保留 `job.pending`（L212）时转 `review` 而非 `running`；`makerPx` 按 `tick` 保守取整；`mark` 校验 `> 0`。（5）**回滚目标为 `v0.329.3`（`523ce129`）**：无 DDL 迁移；只要不存在 `makerLeg === 'B'` 的在途/暂停/待核对任务及 `cx-` 未决委托即可无损回退，`rollback-rules.ts` 登记 `CROSS_EX_MAKER_LEG_IN` 提示回退前先停止并核清。
- **范围外事项与待实盘核实**　不将 `generic-exec.ts` 升级为 `rpi.ts` 的私有 WS 0ms 追价与市价对冲；不做非 legacy 链路的 `resume-hedge` 自动补对冲；不做服务器部署。非 `GATE` 场所（如 `BINANCE`/`OKX`/`DERIBIT`/`HYPERLIQUID`）在 Gate CrossEx 上对 `POC`/`RPI` 挂单的真实 `support_rpi`、拒单标签与撤单时延留待上线后以最小量实盘核实。

## 通用跨所双腿组合与精简自动调仓合入（2026-12-19，R3，回滚 v0.328.5）

- **用户可见行为**　（1）CrossEx 扩展为通用双腿跨所执行模块，支持 Gate CrossEx 上线的 9 家永续所（`GATE`、`BINANCE`、`OKX`、`BYBIT`、`HYPERLIQUID`、`DERIBIT`、`LIGHTER`、`ASTER`、`KRAKEN`，不含 Bitget）任意 `live` 合约自由组合、双向选择（`LONG`/`SHORT`）及配比模式（同标的 `qty` 等量或异标的 `notional` 多倍名义配比，如 1:3），自动读取并标注 `support_cross`（全仓优先；手动选择 `support_cross: false` 逐仓合约如 `HYPERLIQUID_FUTURE_EWY_USDC` 时允许下单并提示「仅逐仓、不与全仓互抵」）。页面顶部内置 6 组全仓常用一键预设（Gate/BN KORU 1:1、Gate/OKX KORU 1:1、BN KORU 空 + Gate EWY 多 1:3、BN KORU 空 + BN EWY 多 1:3、BN KORU 空 + OKX EWY 多 1:3、BN KORU 空 + Deribit EWY 多 1:3）与「+ 自定义」实时搜索选择器（独立 `GET /api/crossex/catalog` 缓存 10 分钟，不拖慢状态轮询）。（2）将 `exdiv-arb` 的 EWY-KORU 调仓能力精简合入 CrossEx 单页：在「当前持仓与调仓」卡片内直观展示名义偏离度、建议调仓量及距单腿杠杆降档红线的安全余量，提供「一键立即对齐」（30 秒只读预览 + 二次确认）与「自动调仓开关」（支持美股收盘前窗口每日一次自动适配 13:00 ET 半日市，或定时检查；触发杠杆降档红线时默认 `cap` 安全封顶并提示，可选 `trim_anchor` 减锚腿对齐）。（3）贯彻轻松流畅体验：选完组合自动带出默认配比/建议杠杆/滑点与模式；不支持 RPI 的挂单腿自动隐藏/禁用 RPI 选项；非单 USDT（含 USDC）账户温和降级回 REST 账户核验；高级参数（分时、最低价差、手续费/股息假设、冲突人工结清）默认折叠；持仓卡片支持一键全平（锁定 `reduceOnly: true`）。（4）完全兼容线上存量 `GATE +785.8 / BINANCE -785.8` 与 `crossex-koru.sqlite` 账本及历史记录，原组合继续走 `koru-` 前缀与 `owned`，新组合走 `cx-` 前缀与 `ownedBySymbol`，自动调仓走独立前缀 `cx-reb-`。
- **影响面与待改文件**　新增 `src/market/nyse-calendar.ts`（自 `src/exdiv-arb/calendar.ts` 抽离美股交易日/半日市纯函数，原文件改为 re-export 保持零行为变更）、`src/crossex/{pair,pair-pricing,catalog,generic-exec,rebalance}.ts`、`web/src/crossex/{CrossExPairBar,CrossExRebalanceCard}.tsx`；修改 `src/crossex/{types,ledger,guards,market,books,maker-market,maker-state,client,pricing,execution,rpi,history,service,module}.ts`、`src/security/step-up.ts`（登记 `/api/crossex/rebalance` 与 `/api/crossex/rebalance-config`）、`src/read-projections.ts`、`src/service/{global-risk,l205-wiring,rollback-rules}.ts`、`web/src/api.ts`、`web/src/crossex/{CrossExPage,CrossExAccount,CrossExMarket,crossex-form,use-crossex,use-crossex-books,crossex.css}` 及对应单测/浏览器验收。**零 SQLite DDL 变更**（延续 `crossex-koru.sqlite`、`crossex-koru-credentials.json` 与 `gate-crossex` UID 锁）；不改动 `src/exdiv-arb/{executor,koru-monitor,store,scheduler,types}.ts`、`src/crossex/credentials.ts`、`src/service/gate-margin-cache.ts`、`src/read-token.ts` 与 `src/service/module-config.ts`。
- **失败路径与回滚版本**　（1）**资金安全底线不变量**：严格保留账户隔离、同 UID 锁、唯一写者、发单前落盘意图、按原号核对（超时/查无/撤单回执不单独判未成交）、平仓强制 `reduceOnly: true`、基本盘口时效/滑点/深度/步长/限额保护、防并发双发/防重复记账、不暴露凭据与 Step-Up 校验。（2）**跨币种 USDT/USDC fail-closed**：非 USDT 计价币（如 `USDC`）依赖 `accounts.assets` 返回的新鲜正值折 USD 汇率，缺失或异常时阻断异标的开仓、名义配比试算与自动调仓，但仍放行按该腿自身股数的 `reduceOnly` 平仓以保障可逃生。（3）**杠杆降档红线与 `openBlocked`**：开仓与加仓调仓同时核验 `positionMaxLeverage` 与目标风险档位 `tiers`（保留 `0.98` 安全缓冲），账户触发 `openBlocked` 时严禁任何加仓；自动调仓超红线默认 `cap` 安全封顶并提示，仅用户显式选 `trim_anchor` 才以 `reduceOnly: true` 减锚腿。（4）**调仓未决与互斥**：`cx-reb-` 复用 `inBatch` 与正常开平仓/调杠杆/急停强互斥；发单前落盘 `rebalance.pending`，未知/超时严禁盲目重发，仅按原号 `lookup` 核对（支持独立 `reconcile-rebalance` 人工核对入口）；急停抢占时同步关闭 `rebalance.config.enabled` 并经 `assertCanSend` 拦截在途发单。（5）**非预期 WS/合约**：目录保留全量 9 所 `live` 永续合约并标注 `supportCross`（全仓优先排序，手动选 `support_cross: false` 逐仓合约如 `HYPERLIQUID_FUTURE_EWY_USDC` 时允许下单并提示「仅逐仓，不与全仓互抵」）；`support_rpi !== true` 硬拒 RPI 且不静默切换模式；非 GATE/BINANCE/OKX 场所的公共 WS 若不可用则温和降级至 REST 盘口回退（仅双 FOK / 调仓可用）。（6）**跨模块隔离**：`global-risk.ts` 改为遍历 `ownedBySymbol` 解析真实 base 资产（防止 EWY 误计 KORU 敞口），`l205-wiring.ts` 扩展支持多合约 `symbols` claim 隔离与配额分摊。（7）**回滚目标为 `v0.328.5`（commit `80f6978a`）**：只要账本仅持有旧 3 个 KORU 合约、无 `cx-` 在途任务/调仓未决且关闭自动调仓，即可无损直接回退；若存在非 KORU 持仓、新格式未决任务或开启中的自动调仓，由 `rollback-rules.ts` 阻断并提示先平仓/结清。
- **范围外事项与待实盘核实**　不运行真实实盘命令与网络 probes；以下 2 项真实账户/线上协议边界留待上线后以最小量实盘核实：`BYBIT`/`HYPERLIQUID`/`DERIBIT`/`LIGHTER`/`ASTER`/`KRAKEN` 在 `wss://api.gateio.ws/ws/crossex/public` 的具体深度频道支持情况（当前保守采用动态订阅 + REST 回退），以及 CrossEx `GET /crossex/accounts` `assets[]` 对 `USDC` 的真实 `price` 与手续费币种回包字段（当前严格校验正有限十进制，缺失则保守禁用异标的开仓/调仓）。不改动 `exdiv-arb` 原有 KORU/EWY 监控与执行器代码（建议迁入 CrossEx 实盘运行后由用户关闭 `exdiv-arb` 中的 KORU 自动调仓开关）；不做跨所资金划转或自动改杠杆；不做服务器部署。

## 已结清延迟推送、WS 空载荷撤单回执与满成跨通道时间偏移修复（2026-12-19，R3，回滚 v0.328.2）

- **用户可见行为**　（1）修复普通 Maker（`POC`）与 `RPI` 在 Gate 满成暂留（`creditOnly` / 撤单暂留）期间，因刚结清的 Binance 市价对冲单或前期已结清单收到延迟/乱序私有 WS 推送而被误判 `pendingConflict = true` 进而打入 `review` 的缺陷：对已结清满成单（`FILLED` 且 `filled === qty`）在 10 秒跨通道时钟偏移窗（且不超过 `Math.max(known.at, Date.now()) + 1000`）内到达的合法 `usertrades` 逐笔成交、已结清单在 10 秒窗内到达的完全一致终态重复 `order` 推送、同毫秒（`past.at <= known.at`）非终态旧推（含 `NEW`/`OPEN` 省略或空字符串 `executed_qty` 及仅带 `client_order_id` 的合法 `order` 帧）均按历史重复帧静默忽略（不触发 `wake()` / `revision++`），不再误写 `pendingConflict` 或干扰在途对冲。（2）修复私有 WS `command`（`place_order` / `cancel_order`）收到空字符串 `payload: ""` 时被误判为身份冲突（`identityConflict: true`）的问题：将 `payload: ""` 按无载荷处理，消除撤单与满成竞态下 Gate 返回 `code: '100001'` / `TRADE_ORDER_NOT_FOUND_ERROR` + `payload: ""` 导致的误冲突，同时让 `place_order` 明确拒单（`100001/100002/100005/100006` + `payload: ""`）正常归类为 `OrderRejected`。（3）修复活单终态（含 `creditOnly`/暂留形态与撤单终态）收到稍晚 `create_time` 的同单 `usertrades`、同毫秒非终态乱序旧推或完全一致的重复终态推送时被误判冲突或破坏 `reports`/`dispatch`/`credit` 的问题：正常路径在 10 秒跨通道时间偏移窗内放行无冲突的满成校验与 `fetched` 复核；活单槽对同毫秒无矛盾非终态旧推、同毫秒完全一致终态重复推及满成终态 10 秒窗内完全一致重复推静默忽略，保留原 `prior` 引用、`gateAt` 与 `revision` 稳定（非满成终态如 `CANCELLED` 收到更晚时间戳的一致终态推则同步更新 `reports` 以对齐 `pendingUpdate` 并继续走 REST 严格回查）；暂留单结清改用值等价核验替代严格对象引用比对。
- **影响面与待改文件**　纯后端修复，限于 `src/crossex/{client,evidence,maker-state,rpi}.ts`、回归测试 `test/crossex-{client,ws}.test.ts`，以及本页、`docs/module-index.md` 与[审查记录](reviews/2026-12-19-crossex-settled-conflict.md)。`evidence.ts` 新增共享常量 `FULL_FILL_TIME_SKEW_MS = 10_000` 供三处统一口径，该 `validateReport` 的无冲突满成 10 秒跨通道偏移容忍同步适用于共用的双 FOK `resolvePending`（不改动双 FOK 的查无归档、候选机制或冲突解困协议）。不改 SQLite 表结构（无 DDL 迁移）、不改 `Plan`/`State` 公共契约、`cmd.hash`、HTTP 路由、鉴权/Step-Up、只读投影脱敏字段、`web/src/crossex/*` 及其他业务模块。
- **失败路径与回滚版本**　（1）严守 fail-closed 与 L212/L205：非 `NEW`/`OPEN`（包括 `PARTIALLY_FILLED`/`FILLED`/`CANCELLED`/`FAIL`/`REJECT`）缺少或空字符串 `executed_qty`，以及 `NEW`/`OPEN` 携带非零或畸形 `EXECUTION_FIELDS`，一律继续抛错拦截；仅在 `raw.text` 缺失或为空且 `raw.client_order_id === watch.intent.text` 时接受 `client_order_id`，`text` 不一致或两者均缺失继续拒绝。（2）已结清 `known` 收到 `past.at > known.at` 的非终态 `order`、状态/成交量/均价任一矛盾的终态 `order`、非满成终态（如 `CANCELLED` 零成交或部分成交）的 `fact.at > known.at` `usertrades`、累计逐笔超 `known.filled`（且 `tradeMatches` 校验失败前绝不污染 `fills` 缓存）、同 `transaction_id` 字段矛盾、超 10 秒偏移窗或超未来 1 秒时钟的推送，以及同毫秒且 `filled === known.filled` 但均价与终态矛盾的 `PARTIALLY_FILLED`，仍一律触发 `pendingConflict = true` 阻断自动结清。（3）WS `command` 收到非空错误字符串、数字、数组、参数或 `order_id`/`user_id` 矛盾对象仍立即写 `identityConflict = true`；`place_order` 收到任意非空字符串仍写 `identityConflict = true`，`100004`/`100007` 即使 `payload: ""` 仍抛 `OrderEvidence` 保留原号。（4）`validateReport` 在 `pendingConflict === true`（未传 `allowConflict`）、`CANCELLED`/部分成交 `order.at < pendingUpdate`、或无 `allowConflict` 时满成时间偏移超过 10 秒，一律继续拒绝；活单槽在终态后收到 `order.at > prior.at` / 超量 / 同量均价矛盾的非终态帧或任意矛盾终态帧一律写 `conflict = true`，收到超 10 秒偏移或严格更旧时间戳（`order.at < prior.at`）的旧 `OPEN` 推仍禁用流回退 REST 查单。（5）回滚目标为 **`v0.328.2`**（基线 `5a4372a7`，无 DDL 与配置迁移）；回滚前须停止所有运行中/暂停/待核对的 CrossEx 任务，核清全部 `job.pending`/`job.ioc`、挂单与双腿实仓/残腿，保留原账本与凭据目录即可回退。
- **范围外事项**　生产环境未落盘原始私有 WS JSON 帧，无法事后将线上订单 `2245425742497536` 唯一归因至上述第一类或第二类单一子因，本次将源码中已核实的三类真实缺陷一并修复；不改动双 FOK 的查无归档/候选/冲突解困协议、`resolve-conflict` / `handoff-conflict` 协议、账户锁与写租约、前端页面、其他交易模块及服务器部署。

## Post-Only 拒单识别、有界入场重挂与安全错误码留存（2026-12-19，R3，回滚 v0.328.0）

- **用户可见行为**　（1）识别 Gate CrossEx 普通 Maker（`POC`）与 `RPI` 委托的明确 Post-Only 触价拒单标签（`ORDER_POC_IMMEDIATE`、`POC_FILL`、`POST_ONLY_REJECT`、`ORDER_WOULD_TAKE` 及对应 `TRADE_ORDER_POC_*` / `TRADE_POST_ONLY_REJECT` 变体；终态 `parseOrder` 兼容 JSON 对象/字符串、纯代码与 `LABEL: ...` 前缀形式，同步 HTTP/WS 写路径仅做精确标签匹配），统一归类为「触及盘口对侧，Post-Only 挂单未挂出」且永不回显交易所原始错误正文。（2）当已受理的 `POC`/`RPI` 挂单在发单后 2 秒内（校验 `0 <= now() - placedAt <= 2000`）以 `state: 'REJECT'`、0 成交且命中上述明确 Post-Only 标签结束时，与入场触价 `CANCELLED` 共用同一有界入场重挂机制（短退避重报价重挂，连续最多 3 次，第 4 次核对并暂停为「连续触价拒单」；超过 2 秒或撤单期间暂停并给出明确原因），始终不切换模式。（3）终态 `FAIL`/`REJECT` 委托在 `Order` 中新增可选安全枚举码 `rejectionCode`（仅保留已匹配白名单的标签，或严格符合 `/^[A-Z]+(?:_[A-Z]+){1,7}$/` 且长度 ≤ 64、无数字无自由文本的原始 `label`），在页面「委托记录」状态列备注与 `rpi.ts` 拒单暂停提示中透出（如 `代码：ORDER_XXX`），便于后续直接定位未覆盖的交易所拒单原因。
- **影响面与待改文件**　后端限 `src/crossex/{types,client,rpi}.ts` 与 `src/read-projections.ts`（`Order` 透出可选 `rejectionCode`），前端限 `web/src/crossex/CrossExAccount.tsx`（状态列备注拼接安全错误码，零布局/样式变更），测试限 `test/crossex-client.test.ts`、`test/crossex-rpi.test.ts`、`test/read-token.test.ts`，文档限本页、`docs/module-index.md` 与[审查记录](reviews/2026-12-19-crossex-post-only-rejection.md)。不改 SQLite 表结构（无 DDL 迁移）、不改 `Plan` / HTTP 路由 / 鉴权 / Step-Up / 脱敏字段集合、不改 `execution.ts` 与 `isFatalOrderRejection` 语义。
- **失败路径与回滚版本**　（1）严格 fail-closed：任何未识别的 `REJECT`（包括无 `reason` 或无匹配标签）、`FAIL`（即使携带 Post-Only 标签）、`hadFill > 0`、`withdrawing === true`、鉴权/保证金/名义额/规则/只减/风控拒单，均维持 0 重试立即核对暂停且不切换模式。（2）`POST_ONLY_REJECTION` 与 `NON_FATAL_REJECTION` 保持不同文案且 `orderRefusal` 返回 `fatal: true`，同步 HTTP/WS 写路径禁止前缀匹配（杜绝 `LIQUIDITY_LABELS` 被前缀误命），同时仅在 `orderType !== 'MARKET' && isMakerTif(tif)` 时匹配 Post-Only 标签，确保 `FOK`/`IOC`/市价对冲路径零影响、永不误重试；同步 HTTP 400/422 或 WS `place_order` 的 Post-Only 拒单仅显示明确中文原因并暂停，不自动重发；未知同步写入错误仍保持结果未知。（3）`SAFE_REJECTION_CODE` 拒绝纯大写无下划线字符串、含数字串、标点及长文本，杜绝密钥、UID、订单号或原始 `message` 泄露。（4）回滚目标为 **`v0.328.0`**（基线 `e038294b`，无 DDL/配置迁移）；回滚前须停止所有运行中/暂停/待核对的 CrossEx 任务，核清全部 `job.pending`/`job.ioc`、挂单与双腿实仓/残腿，保留原账本与凭据目录即可回退。
- **范围外事项**　不改动 `src/crossex/pricing.ts` 的 0 bp 挂价规则（`up(ask) - tick` 属用户指定价差下的预期行为）；不改动同步 `OrderRejected` 首次发单重试；不改变双 FOK、`resume-hedge`、一键平衡及其他模块；历史订单 `2245258926629632` 的原始 `row.reason` 未保存在本地状态或日志中，无法事后追溯具体字符串；除 `ORDER_POC_IMMEDIATE` 外其余 Post-Only 别名留待真实 Gate CrossEx 实盘核实。

## 全局急停抢占、L205 双腿配额与 Maker/恢复链路加固（2026-12-19，R3，回滚 v0.327.0）

- **用户可见行为**　（1）全局一键急停触发时，CrossEx 立即同步递增内存急停抢占代次并触发 `stopMaker()` 撤单，随后以完整在途口径（`working`、`commanding`、`inBatch`、`pendingId`、`iocId`、`pendingConflict`、`iocConflict`、`pendingLeverage`、`job.pending`、`job.ioc`）判定状态：凡存在在途批次、在途命令、未决委托、身份冲突或待核杠杆，一律 fail-closed 返回 `unknown` 而绝不误报 `idle` 或 `cancelled`；急停前已进入但尚未派发的在途 `start`/`balance`/`resume`/`resume-hedge`/`leverage` 写命令在 `accept()`、L205 预留及临发校验前被立即中止，保证零追加下单与零杠杆变更。（2）CrossEx 开仓前 L205 配额检查与预留改用多腿接口 `checkOrderQuota` / `reserveOrderQuota`，同时校验 `gate` 与 `gate-crossex` 两套账户/策略账户上限，且 `module:crossex` 仅按单边名义额计一次（不 2× 双扣），释放时一次性原子释放全部腿预留。（3）去除 `acquireRecoveryLock()` 仅限 Maker 未决的窄门禁，统一允许 `reconcile`、`archive-missing`、`handoff`、`resolve-conflict`、`handoff-conflict`、`settle-leverage`、`automaticCheck`、`recoverMaker` 及 `refreshLeverage` 在旧写者退出后按原持久化 UID 重取本机账户锁（不切换账号，也不自动 `resume`）。（4）普通 Maker / RPI 私有 WS 收到非 USDT 币种（如 `GT`/`BTC`）或借币字段的 `asset` 帧时，平仓模式直接忽略，开仓模式仅放弃 WS 保证金快判并回退 REST 账户检查（清除 `funds`、置 `assetDisabled = true`），不再误置 `streamDisabled = true` 致 0ms 不利撤单失明或错误暂停批次；`position` 频道对早于当前基线（`at < base.at` 或无活单期 `at < lastSettledAt`）且仓位落在 `[batchStartOwned, initial]` 区间内、身份/杠杆/模式均合法的历史迟到帧静默忽略（仅保留仍在 6 秒窗内的实时杠杆上限收紧），不再误判外部持仓触发 `review`。（5）开仓模式将 Gate 与空腿已耗开仓容量（`gateCapacityUsed`/`shortCapacityUsed`）提升至批次级并保留至 `capacityAt` 真正前移，且上张子单有成交时下一子单强制刷新 `protection`；`maker-market.ts` 在 `feed.protection()` 瞬时失败返回 `undefined` 时保留仍在真实硬有效期内的既有 `protection`。（6）开仓模式禁止复用 `baseHasOpenOrder === true` 的账户基线（改走单次干净 REST 核仓），并在同张活单 `refresh` 后出现新部分成交时按增量核算保证金占用，消除跨子单复用导致的 `trackingAccount` 少扣与 `dispatch` 双扣。
- **影响面与待改文件**　限于 `src/service/cockpit-wiring.ts`、`src/service/l205-wiring.ts`、`src/crossex/{service,maker-state,maker-market,rpi}.ts`、对应回归测试 `test/{global-risk,l205-arbiter,crossex-execution,crossex-ws}.test.ts` 与本页。不改 SQLite 表结构、`Plan`/`State` 公共契约、`cmd.hash`、HTTP 路由、鉴权/Step-Up、只读投影脱敏字段、`src/crossex/{market,books,history}.ts`、`web/src/crossex/*` 及其他业务模块。`CockpitWiringInput['crossEx']` 新增可选 `preemptInFlight?()` 方法，兼容既有单测替身；`ExecutionPrices.read` 新增可选 `forceProtection` 尾参，默认 `false`。
- **失败路径与回滚版本**　（1）全局急停期间若已有风险写命令正在等待交易所回包，急停同步抢占并按 `commanding === true` 返回 fail-closed（`unknown` 或 `control(stop)` 冲突 `failed`），被抢占命令在落盘前或临发 `beforeSubmit` 守卫处中止且回滚未决槽，绝不发出实盘委托；若账本阻塞仍先执行内存抢占再返回 `failed`。（2）L205 任一腿（`gate` 或 `gate-crossex`）超限或存储不可用均整笔事务回滚拒绝，零孤儿预留。（3）`acquireRecoveryLock()` 在旧写者仍持锁或 UID 变更时仍 fail-closed 拒单并释放误取锁，`start`/`resume`/`resume-hedge`/`balance`/`leverage` 永不静默重取锁。（4）私有 WS 真正的非 `asset` 协议损坏帧（如畸形 `position_id`）仍置 `streamDisabled = true` 触发快速暂停退出；越界/新时间戳回退/身份冲突/杠杆或模式漂移的 `position` 帧仍立即置 `changedPosition = true` 转入 `review`；`asset` 降级期间有效 USDT 帧的可用额收紧仍持续生效。（5）`feed.protection()` 瞬时失败且 `capacityAt` 未前移时，批次级已耗容量持续扣减并拦截超容量下单；既有 `protection` 满 30 秒规则或 6 秒容量硬超时仍回退全量 REST 读取。（6）回滚目标为 **`v0.327.0`**（基线 `1ac4d095`，无 DDL 与配置迁移）；回滚前须停止所有运行中/暂停/待核对的 CrossEx 任务，核清全部 `job.pending`/`job.ioc`、挂单与双腿实仓/残腿，保留账本与凭据目录即可回滚。
- **范围外事项**　不改动 `src/crossex/{market,books,history}.ts`、`web/src/crossex/*`、`src/service/{global-risk,gate-margin-cache}.ts`、`src/read-redact.ts`、日报与分析模块、双 FOK 采证与候选协议、以及服务器部署；本次仅用隔离数据、替身与本地单测验收。

## 双 FOK 回号前成交证据持久候选（2026-12-19，R3，回滚 v0.327.0）

- **用户可见行为**　默认双 FOK（含延迟补对冲与一键平衡 FOK）在落盘委托意图、交易所订单号尚未返回期间，若页面私有读取或 REST 核对先收到同 UID、同合约方向且参数匹配的仅号（无 `text`/`client_order_id`）成交或委托记录，即使该轮读取在 `POST /orders` 回号前已完整结束或进程重启，也随本笔未决意图持久化为有界候选（每笔意图上限 2048 条去重候选，未绑定前不提前认领成交或阻断查无归档）。首次可信绑定同订单号时在同一次账本写入中原子合并同号候选并丢弃其他订单号候选；其他 UID、其他订单号及方向/合约/原号等参数矛盾的记录绝不归入本意图。合并后若精确查单返回与早到成交矛盾的零成交、较小数量或更旧时间的终态，一律拒绝结清并保留未决原号与核对入口，不重发订单；仅新鲜且不小于已见成交下限的可信终态方可结清。
- **影响面与待改文件**　仅限 `src/crossex/{client,evidence,execution}.ts`、对应测试 `test/crossex-{client,execution}.test.ts` 与本页（同步更新下文双 FOK 说明）。无 SQLite 表结构变更（复用既有 `PendingEvidence.pendingAliases` 字段）、不改 `Plan` 契约、`cmd.hash`、HTTP 路由、鉴权/Step-Up、只读投影、脱敏规则、普通 Maker/RPI 路径及前端页面。
- **失败路径与回滚版本**　（1）候选写入失败时沿用既有 `saveEvidence` 故障闭环：保留内存证据、置位 `blocked` 阻止派发/结清/归档并落盘 `.hold` 标记，崩溃重启后自动置位 `pendingConflict = orderEvidence = true`。（2）去重候选超 2048 上限时立即闭环失败（置位 `pendingIdentityConflict = pendingConflict = orderEvidence = true`），阻断自动结清、拒单清槽与查无归档，保留原号与人工冲突处置入口。（3）明确拒单（`OrderRejected`）或查无归档（`archive-missing`）清除 `job.pending` 时同步重置 `emptyEvidence()`，防止未绑定候选残留。（4）同批存在两个可信原号候选时仍保持不先到先占，未回齐读取跨重启仍经 `pendingReads` 置位冲突。（5）回滚目标为 **`v0.327.0`**（基线 `1ac4d095`，无 DDL 与配置迁移，`v0.327.0` 已具备 `pendingAliases` 读取与合并能力）；回滚前须停止活动任务并核清全部在途委托与双腿持仓/残腿，保留账本与凭据目录即可回滚。
- **范围外事项**　不改动普通 Maker / RPI / IOC / 市价对冲的执行与采证逻辑、`classify` 对 FOK 身份冲突仅阻断查无归档的既有口径、`resolve-conflict` / `handoff-conflict` / `archive-missing` 协议、账户锁与写租约、前端页面及其他模块；真实账户与实盘撮合留待生产验证，本次仅以离线真实 `client → privateReads → execution` 接线与替身验收。

## 当前持仓面板风险温度计与资费明细（2026-12-19，R2，回滚 v0.326.1）

- **用户可见行为**　在 `#/crossex` 的「当前持仓情况 · 跨所全仓统一账户」面板内新增两项纯前端只读展示：（1）**统一账户风险温度计**：保留上方 Gate 原生倒数口径 `IMR`/`MMR` 文本不变，同时将其换算为 0%–100% 越接近 100% 风险越高的正向占用条——`维持保证金率 · 强平风险`（`MM / 净值`，`<55%` 安全、`55–<75%` 注意、`>=75%` 高危、`>=100%` 强平线）与 `初始保证金占用率 · 满仓风险`（`IM / 净值`，`<70%` 充裕、`70–<85%` 偏高、`>=85%` 紧张、`>=100%` 已满），使用纯 SVG 渐变与阈值刻度（零内联 `style=`）并配 `role="meter"` 无障碍读数；超出 100% 时明确标注「已超过 100%（按实际与倒数口径保守取大）」，存在 `openBlocked` 时整体至少提示为注意并在含「保证金率」字样时标注其指原生倒数口径。（2）**资费明细与同窗净预估**：持仓表新增「资金费率 / 下次结算」（原始费率不着色，附结算时刻与 1Hz 倒计时）和「单期预估资费」（按正收负付 `-signedQty × mark × rate` 计算，绿收红付）；两腿均有有效预估且结算时间差 ≤ 60 秒时展示「同窗单期净预估」，错窗则分别列示；未选中空腿仅提示切至对应场所查看（不跨腿重复渲染提示），行情过期/缺字段/已过结算点分别降级为 `行情过期`、`待刷新`、`结算中`。移动端（≤ 700px）在持仓表上方显示横向滑动提示。
- **影响面与待改文件**　纯前端改动，限于 `web/src/crossex/{crossex-form.ts,CrossExAccount.tsx,crossex.css}`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs` 与本页（不改 `src/crossex/`、`src/service/`、SQLite、鉴权、执行状态机或外部请求）。
- **失败路径与回滚版本**　风险换算严格镜像 `src/service/gate-margin-cache.ts` 的 `computeGateRiskPct`：保证金缺失/非有限/为负时返回 `null`（「待核实」，不误显 0% 安全），空仓（保证金为 `0`）直接返回 `0%`，有保证金但权益缺失/非有限/`<= 0` 时保守返回 `100%`，并取直接比值与倒数换算的较大值（`ROUND_HALF_UP` 保留 2 位小数，封顶 `999.99%`）；资费严格按 `state.market.short.venue` 匹配已拉取行情（不按表单草稿错配），标记价过期（`markAt` 缺失/未来 >1s/陈旧 >=12s）、缺失或过结算点均不渲染陈旧预估。回滚目标为 **`v0.326.1`**（基线 `3729d78e`，纯前端无数据迁移，直接回退即可）。
- **范围外事项**　不额外拉取各交易所 `fundingIntervalHours`（不折算年化或跨周期累加），不额外请求未选中空腿行情，不接入未公开的已结累计资金费接口，不改变上方原生倒数 `IMR`/`MMR` 文本口径。见[审查记录](reviews/2026-12-19-crossex-position-risk-funding.md)。

## 已结清委托 `open_orders` 索引滞留的严格识别与有界重试（2026-12-19，R3，回滚 v0.326.0）

- **用户可见行为**　（1）普通 Maker（`mode: 'maker'`）与 RPI（`mode: 'rpi'`）在单笔或整批成交/撤单刚结清后（含批次收尾核仓 `settleAccountBeforeExit`、批内追价重挂间隙 `readIdleAccount`、活单周期跟踪 `nextTrack`、REST 查得终态后立即对冲 `readPositions`、以及 `reconcile` 经 `recoverMaker` 结清在途单后的复核），若 Gate CrossEx `GET /crossex/open_orders` 因读写最终一致性短暂滞留刚结清的本任务订单（未终态 `OPEN`/`PARTIALLY_FILLED` 或字段完全一致的终态 `FILLED`/`CANCELLED`），系统不再首读即误报「存在本任务以外或身份不明的 KORU 挂单」并把已齐平任务打入 `review`，而是自动按 `[0, 150, 350, 600, 900]` ms（最多 5 次、累计 2 秒）有界重读，待 `open_orders` 真正清零（或仅剩当前合法活单）后继续执行或正常完成批次。（2）若 5 次重试后该已结清订单仍滞留，明确报错「已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓」转入 `review`，前端 409 拒单白名单同步展示该提示。（3）任何本任务以外的外部挂单、身份/参数/数量/时间戳/终态不符的可疑记录或超过 10 秒时间窗的旧结清记录，均维持 0 重试立即拦截。
- **影响面与待改文件**　后端限 `src/crossex/{client,rpi,execution}.ts`，前端限 `web/src/crossex/crossex-form.ts`，测试限 `test/crossex-{client,rpi,ws}.test.ts` 与 `web/test/crossex-form.test.mjs`，文档限本页、`docs/module-index.md` 与 `docs/reviews/2026-12-19-crossex-settled-open-order-lag.md`。不改 SQLite 表结构、`Plan`/`State`/`Runtime` 公共契约、HTTP 路由与鉴权/Step-Up、只读投影与脱敏字段。`client.ts` 新增导出 `TerminalOpenOrdersError`（沿用原错误消息 `'CrossEx 挂单与终态矛盾'`，保持现有调用方零变化）；`rpi.ts` 在 `executeMaker` 维护批级 `settledInBatch`（覆盖 WS 与非 WS 双路径，不受 `lastOrders` 20 条淘汰影响），将 `applyReport` 的 `remember`/`onSettled` 回调后移至 `book.update` 原子落盘成功之后，并在 `liveAccount` 中基于 `book.state.job?.pending?.text` 动态解析真实活单 `activeMaker` 以消除 REST 终态清 `pending` 后进 `hedge()` 的 `!watch` 竞态；`recoverMaker` 返回本轮刚结清列表供 `verifyReconcile` 经 `readAccountAfterSettled` 复用同一严格识别与有界重试逻辑。
- **失败路径与回滚版本**　（1）严守 L054 与 fail-closed：命中滞留已结清单时**绝不静默过滤放行、绝不更新 `fast` 账户基线或调用 `checkRest`/`refresh`**，仅允许重读直至看到真正干净的 `open_orders`；`confirmedAccount` 保持持仓滞后（`[0, 150, 350]` ms，最多 3 次）与已结清挂单滞留（`[0, 150, 350, 600, 900]` ms，单次调用累计最多 5 次）两个独立有界计数，任一耗尽或遇 `rt.stopping()`（含退避唤醒后二次检查）立即报错中止并转入 `review`。（2）`matchesSettledOpenOrder` 强验 10 秒单调时间窗（`rt.now() >= settledAt && rt.now() - settledAt <= 10_000`）、`settled.terminal === true`、非空 `id`/`text` 精确相等、`venue`/`side`/`reduceOnly`/`orderType`/`tif`（要求 `settled.tif` 非空以拦截未通过 `common` 校验的异常行）/`qty`/`price` 全字段一致、`open.at <= settled.at`、`0 <= open.filled <= settled.filled`；若滞留单为终态则追加要求 `status`/`filled`/`average` 全等，若为未终态则校验合法未终态枚举、`filled === 0` 时 `average === null`、`filled === settled.filled` 时均价与终态一致、且限价单均价不越限价；同时禁止同批次多个合法活单共存；常驻 WS 收到已验真全成 `terminalPush`（`FILLED` 且 `filled === qty`）暂缓清 `job.pending` 进 `hedge()` 回退 `readPositions` 期间，亦允许按同口径识别完全一致的 `FILLED` 终态滞留（非全成 `CANCELLED` 暂留单保持 0 重试）。任一条件不符即判定为陌生/矛盾挂单，0 重试立即拦截。（3）实时活单存在时，先执行 `rememberEvidence(watch, openOrders)`（对 `TerminalOpenOrdersError` 亦补齐采证且避免实客户端重复采证）再判定滞留，不丢失任何成交或身份冲突证据。（4）回滚目标为 **`v0.326.0`**（基线 `302113eb`，无 SQLite DDL 与配置迁移）；回滚前须停止所有运行中/暂停/待核对的 CrossEx 任务，核清全部 `job.pending`/`job.ioc`、挂单与双腿实仓/残腿，保留原账本与凭据目录即可回退。
- **范围外事项**　不改动双 FOK 与一键平衡的 `waitOwned`（继续见非空 `openOrders` 立即中止）、不放宽 `verifyResolveConflict`/`verifyHandoffConflict`/`verifyMissing`/`verifyLeverage`/`verifyHandoff` 与 `executeBatch` 启动前零挂单 0 重试硬约束、不改动前端轮询过期保护逻辑与页面布局、不改动其他交易模块及服务器部署。真实 Gate CrossEx `GET /crossex/open_orders` 在成交/撤单后的最大索引滞留时长分布留待发布后线上观测确认。见[审查记录](reviews/2026-12-19-crossex-settled-open-order-lag.md)。

## 普通 Maker / RPI 批内 WS 快速撤单重挂追价（2026-12-18，R3，回滚 v0.323.0）

- **用户可见行为**　（1）普通 Maker（`mode: 'maker'`，`LIMIT/POC`）与 RPI（`mode: 'rpi'`，`LIMIT/RPI`）在单批执行期间改为由 CrossEx 公共 WS 盘口推送（`order_book_20` / `order_book_5` / `mark_price`）直接驱动评估，不再依赖每 1 秒定时轮询才发现盘口变化。（2）区分两类价格偏移：**不利偏移/穿价/风控或深度失效**（当前挂价不再满足最低价差、触及或越过 Gate 对侧一档、空腿深度/滑点/保证金/杠杆/风险档位/容量不满足）**0ms 防抖立即撤单**（即使保护信息到达刷新窗也不延迟撤单；深度不足与硬风控并发时一律优先归类为 `risk`）；**有利/跟随追价**（当前挂价仍安全但落后于最新最优允许挂价）经最小驻留（300ms）与稳定性防抖（150ms）后撤单重挂，吸收瞬时 1 tick 抖动并保护盘口排队位置。（3）**批内追价与批次间隔解耦**：每张 Gate 挂单仍保持不可变 `(text, price, qty)` 与独立批次 UUID；撤单经 REST 确认终态并核清所有已成交增量对冲后，若本批仍有可下单余量（含 0 成交改价或部分成交后续追），直接在本批内经 WS 快速重挂追价，不再退出等待 `plan.intervalSec`（默认 60 秒）。仅当整批完成、批内余量不足最小委托量需并入下一批，或已有成交后结束本批时，才按 `plan.intervalSec` 等待下一批。（4）单张有效挂单最长驻留 `MAKER_TTL_MS` 由 `12` 秒提升至 `45` 秒（严格小于 L205 配额 60 秒默认有效期），期间由后台每 2 秒刷新账户与规则/容量，价格未偏离时不强制每 12 秒硬撤丢队列；批内因空腿瞬时深度或滑点不足撤单后，零挂单状态下由公共 WS 事件驱动平滑等待恢复（最长 15 秒，双腿 WS 新鲜时 0ms 立即评估，单腿落后需 REST 回退时对账户/盘口 REST 均按 ≥ 500ms 限流，并在私有流禁用或断线时立即暂停退出），恢复即重挂；遇入口 Post-Only 触价即撤（0 成交且 2 秒内 `CANCELLED`）允许最多连续 3 次短退避重挂，超过或静置/部分成交后意外撤单立即暂停。（5）前端同步提示与实盘确认文案，页面布局、表单字段与 `job.batches` 统计保持不变。
- **影响面与待改文件**　后端限 `src/crossex/{types,maker-market,pricing,maker-state,rpi,execution}.ts`，前端限 `web/src/crossex/{CrossExPage.tsx,use-crossex.ts}`，对应测试 `test/crossex-{pricing,rpi,ws}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`，以及本页、`docs/module-index.md` 与 `docs/reviews/2026-12-18-crossex-auto-chase.md`。不改 SQLite 表结构（无 DDL 迁移）、不改 `Plan` 契约与 `cmd.hash`、不改 HTTP 路由与鉴权/Step-Up、不改 `history.ts` 1:N 批次配对规则、不改只读投影字段与 `read-redact.ts`。批内每张 Gate 子单独立生成全新 `orderBatchId`（`koru-m-<uuid>` / `koru-r-<uuid>`），并按单批硬上限（最多 40 张子单、单批最长 180 秒）、相邻下单间隔（≥ 250ms）与 10 秒滑动窗口（最多 20 次 Gate 下单，占 CrossEx 100 次/10 秒限频 ≤ 20%）限流；重挂节流睡眠与盘口事件等待使用独立唤醒通道（`wakeStopWait` / `wakeBookWait`），高频公私 WS 推送不会提前打断最小重挂间隔或退避窗口；L205 开仓配额改为在批内逐子单按实时名义额预留、仅在 `!pending && !ioc` 时释放。
- **失败路径与回滚版本**　（1）严守 WS-5：任何非全成终态（含 0 成交追价撤单）绝不仅凭 WS 推送放行下张挂单，必经 `finishOrder` 的 REST `lookup` 与 `reads.settle` 确认终态后方可续挂。（2）成交与增量对冲始终绝对优先于追价：只要存在待查成交、逐笔、未对冲缺口、在途对冲或尚未确认 `orderId`，禁止触发跟随追价并取消防抖定时器；Binance 市价对冲仅在保护信息到达刷新窗且当前深度无法覆盖整笔待对冲量时补刷一次保护规则，正常 0ms 对冲路径无额外 REST 开销。（3）批级常驻 `makerState` 全程保留 6 秒独立时钟的 WS 余额/杠杆收紧（RISK-1/RISK-8）、`blockedByRead`、持仓身份（WS-2）、已结清订单集合（WS-6）与累计借记；发单后 0–2 秒未冻结挂单基线（`!baseHasOpenOrder`）在 `trackingAccount` 中显式扣减未成交挂单 `orderIM`、已成交 Gate 占用、非 `direct` 路径已成交空腿占用及累计借记，并通过 `orderStartRevision` 区分发单前/后资产样本，做到既不虚增可用保证金也不双扣；仅在 0 成交、私有流健康无冲突且基线未满 3 秒时复用账户基线（并必经 `restrict` 过滤），任何部分成交均强制 REST 核对实仓；无活跃挂单期间（撤挂间隙与盘口等待）持续拦截外部仓位与矛盾帧；临发 `nextGuard` 优先识别报价或账户快照满 6000ms 过期并安全重报价（最多 3 次），不将其误判为持仓冲突。（4）任何硬风控/账户/规则拒否（保证金不足、`openBlocked`、杠杆或风险档变化、外部仓位/挂单、L205 冲突、剩余低于起订量、24 小时授权到期、明确拒单 `FAIL`/`REJECT`/`OrderRejected`）、WS 断流或私有流禁用（`!streamHealthy`）、撤单未确认、对冲未足额或身份冲突，均立即停挂并按既有语义暂停或转入 `review` 保留原号与 `pendingHedge`；子单间隙进程崩溃因 `inBatch === true`，重启后 `markRestart` → `reconcile` 核实空挂单与双腿实仓后转 `paused`，绝不自动续挂。（5）回滚目标为 **`v0.323.0`**（基线 `cf78fd9f`，无 SQLite DDL 与配置迁移）；回滚前须停止所有运行中/暂停/待核对的普通 Maker 与 RPI 任务，核清全部 `job.pending`/`job.ioc`、挂单与双腿实仓/残腿，保留原账本与凭据目录即可回滚。见[审查记录与本地延迟实测](reviews/2026-12-18-crossex-auto-chase.md)。
- **范围外事项**　不引入 REST `PUT /crossex/orders/{order_id}` 原地改价接口；不改动双 FOK 执行与定价、OKX 限价 IOC 对冲口径、Binance 市价对冲口径、`resume-hedge` 自动补对冲、`balance` 一键平衡、`resolve-conflict`、`handoff-conflict`、杠杆调整、账户绑定/UID 锁/写租约、只读令牌与脱敏字段、其他交易模块及服务器部署。

## 市价对冲参考价兼容与委托冲突人工解困（2026-12-18，R3，回滚 v0.319.1）

- **用户可见行为**　（1）按首次实盘观测结果回填协议口径：Gate CrossEx 对 `BINANCE_FUTURE_KORU_USDT` `type: "MARKET"`、`time_in_force: "IOC"` 委托在 `GET /orders/{id}`、`GET /history_orders` 与私有 WS 中会回显交易所填充的非零参考价（实测 `price: "6.241"` 而 `executed_avg_price: "6.24"`，其余 `attribute: "COMMON"`、`position_side: "NONE"`、`reduce_only: "false"` 与字符串 `user_id` 均符合预期）；客户端校验 `price` 为合法非负十进制后将其统一归一为 `Order.price = ""`，不再误判为委托冲突。（2）当在途委托已落盘 `pendingConflict` / `iocConflict`（包括 `v0.318.2` 遗留卡死任务）时，保持后台自动恢复与普通「核对订单与持仓」永不静默清除冲突，但在页面提供两个独立的高危人工解困入口：**「核实并结清冲突委托」**（`resolve-conflict`，须原号查得权威匹配终态单、0 挂单，并经间隔 ≥3 秒两次独立新鲜账户回读核实三腿实仓与结清后预期持仓精确一致，免平仓保留配对仓位恢复账户）与**「冲突已在外部全平交接」**（`handoff-conflict`，仅在全部未决委托均处于冲突态、距最后任务更新及发单满 120 秒，且经间隔 ≥3 秒两次独立读取确认 0 挂单、三腿均 0 股时，原子清空归属并永久停止任务）。（3）前端补全冲突与证据类拒单白名单提示，不再仅显示“原请求已被拒绝，未派发”；全部未决处于冲突态时隐藏无效的普通核对按钮并直接给出准确处置引导。
- **影响面与待改文件**　仅限 CrossEx 模块后端 `src/crossex/{types,client,evidence,rpi,execution,service}.ts`、只读投影 `src/read-projections.ts`（可选透出整数时间戳 `conflictHandoffAfter`）、前端 `web/src/crossex/{crossex-form.ts,use-crossex.ts,CrossExAccount.tsx}`、对应单测/WS/浏览器测试 `test/crossex-{client,ws,rpi,execution}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、本页、`docs/module-index.md`、`docs/reviews/` 及必要的经验条目。不改 SQLite 表结构（无 DDL 迁移）、不新增 HTTP 路由（复用受 `session` 鉴权、`numberedTradeWrite` 与 Step-Up 保护的 `POST /api/crossex/control`）、所有新控制命令参数均采用扁平标量以保持 `cmd.hash` 完整覆盖与旧命令重放兼容。
- **失败路径与回滚版本**　（1）协议校验仍严格拦截 `LIMIT` 伪装 `MARKET`、非法 `time_in_force`（`FOK`/`POC`/`RPI`）、负价或畸形 `price`、0 成交附带非零 `EXECUTION_FIELDS`、超量成交、`attribute !== 'COMMON'`、非 `NONE` 持仓方向、错误 `user_id`/`side`/`reduce_only`。（2）`resolve-conflict` 绝不撤单、绝不重发；若存在 Gate 挂单则强制先核清 Gate 挂单再结清对冲冲突；若原单查无、非终态、仍报 `OrderEvidence`、实成低于已见下限或与 `pendingPositive` 矛盾、存在挂单、实仓与操作员确认值或预期结清仓位不符、`positionVersion` 漂移、两次读取间隔不足 3 秒、或核实期间并发新证据推高 `revision`，均直接拒绝并完整保留冲突态；若结清后存在残腿则保持 `review` 并按 `inferPendingHedge` 补全待补上下文，解锁一键平衡与 `resume-hedge`。（3）`handoff-conflict` 严禁在存在非冲突未决单、未满 120 秒、存在挂单、任一腿非空仓、双读间隔不足 3 秒、原号不符或并发新证据变化时放行，且永不向 `lastOrders`/`executions` 写入假成交或假零成交。（4）`pendingIdentityConflict` 下自动撤单拦截与全部既有机崩溃/`.hold` 保护不变量不变。回滚目标为 **`v0.319.1`**（亦无 SQLite DDL 变化，兼容从 `v0.318.2` 直接升级及回滚；回滚前停止活动任务并核清在途委托、挂单与残腿，保留原账本与凭据文件）。
- **范围外事项**　不改动 OKX 限价 IOC、双 FOK 定价与执行策略、常规 `reconcile` 语义、后台 `tick()` 恢复策略、只读令牌权限、`read-redact.ts` 脱敏字段集合、其他交易模块及服务器部署。见[审查记录](reviews/2026-12-18-crossex-market-price-conflict-recovery.md)。

## Gate 成交直接触发 Binance，仓位与资产异步核对（2026-12-18，R3，回滚 v0.318.1）

**复核补充**　跟踪、撤余和临发回查共用已见风险限制。每次读取都先记录收紧，校验通过的完整快照才可重新建立预算。临发按最新标记价复算挂单及原有仓位的不利变化。在途空腿先到实仓时只核对它是否落在原号允许的范围内，实际入账仍等该单成交；Gate 新增量单独记入待查下限。涉及同节文件及 `maker-market.ts` 的执行标记价读取。范围外与回滚条件不变。

每笔已核实的 Binance 对冲在本批保留成交时刻和估算占用。跟踪请求记录开始时的已对冲笔数，回包时扣除等待期间的新增占用。资产推送按来源时间扣除同毫秒和之后的已用额度。Gate 的档位校验包含本批尚未计入挂前快照的全部数量。只减不消耗开仓额度。

- **行为**　普通 Maker（POC）和 RPI 选 Binance 时，开仓、加仓与只减平仓按本张 Gate 挂单已核实的累计成交计算增量。收到身份完整、无冲突的私有 `order` 后，若挂前实仓、档位、双腿预算、实时行情及连接仍有效，先落盘原号与进度，直接经 CrossEx 发 Binance 市价对冲。成交到达时无需等候仓位、资产或已在途的常规跟踪读取。逐笔和仓位单独到达只触发原单核查。
- **范围**　涉及 `src/crossex/{execution,rpi,maker-state,pricing}.ts` 的单批授权、发单、在途跟踪与收尾，相关测试 `test/crossex-ws.test.ts`、模块索引与审查记录。保留同 UID 写者、挂前实仓和持仓身份、单一 USDT 开仓条件、规则与风险档、容量、逐档深度与同帧消耗。预留 Gate 本批占用，并扣除本批已经消耗的 Binance 预算。只减不得越过本批开始时已验证的可平空仓扣除已平量。已收到的收紧和冲突立即生效，预算估算不能用于结清。
- **异步核查与失败**　异步推送晚于市价单时无法追溯拦截已发委托。异常阻断继续发单并撤核挂单。无完整授权、断流、仅逐笔或有疑点时保留原号和 REST 回查。只有确定没有进入 WS 写入时才可改走 REST 下单。未知、部分成交、拒绝、零头不追单，保留未决或残腿。重启只按原号核查与撤余。旧读取不能释放新额度，批次结束或进入下一批前须核清所有相关读取及两腿实仓。
- **回退与范围外**　未修改账户绑定、数据库结构、OKX 限价 IOC、双 FOK、手动补对冲、一键平衡和页面。回退前停止任务，查核 Gate 原单、Binance 市价单、撤余、实仓与残腿并完成人工交接，保留原账本与连接文件，再退至 `v0.318.1`。只用隔离数据与模拟交易所验收，不部署服务器。

下文为各版本的执行规则。Binance 市价对冲优先遵循本节。账户授权有效期仍为 6 秒，预留不足且可能重复计入挂单冻结资金时，按已对上实仓的最新账户重算。完整私有推送仍可用于结清。只缺仓位或资产时，在对冲之后最多等候 65 毫秒，再用 REST 严格核对。两腿仓位可能分次更新，允许对本批范围内的滞后数量有限次重读，只有精确一致才可完成。见[审查记录与本地延迟实测](reviews/2026-12-18-crossex-async-hedge.md)。

## 普通 Maker / RPI 模式 Binance 对冲腿改用市价单（2026-12-18，R3，回滚 v0.316.0）

- **行为**　在「普通 Maker（`mode: 'maker'`）」与「RPI（`mode: 'rpi'`）」模式下，当空腿为 `BINANCE` 时，Gate 挂单核实新成交后立即向 Binance 发送 `type: 'MARKET'` 市价单等股对冲（优先复用常驻私有 WS `place_order`，确定未进入 WS 写入时回退 REST `POST /orders`；请求体不传 `price`，显式传 `time_in_force: 'IOC'`，`position_side: 'NONE'`，平仓双腿只减）。空腿为 `OKX` 时维持原有 `LIMIT/IOC` 保护价对冲；双 FOK（`mode: 'fok'` 或缺省）、残腿延迟补对冲 `resume-hedge`（`FOK`）及双腿一键平衡 `balance`（`FOK`）全部不变。
- **影响面**　仅限 `src/crossex/{types,client,evidence,ledger,guards,pricing,rpi,execution,history,service}.ts`、`src/read-projections.ts`、`src/read-redact.ts`、`web/src/crossex/{crossex-form.ts,CrossExPage.tsx,CrossExAccount.tsx,CrossExMarket.tsx,use-crossex.ts}`、对应单元/WS/浏览器测试及本文档（含模块索引）。无 SQLite 表结构变更、`Plan` 契约与命令摘要不变（由 `isMakerMode(plan.mode) && plan.short === 'BINANCE'` 派生）；`Intent` / `Order` 增加可选 `orderType?: 'LIMIT' | 'MARKET'`，复用 `job.ioc`、`iocEvidence` 与 `koru-i-<批次 UUID>-<16 位十六进制后缀>`；只读投影同步透出 `plan.mode`、`tif`、`job.ioc` 及 `iocId` / `iocFill` / `iocPositive` / `iocConflict`（其中 `iocId` 与 `ioc.clientOrderId` 均纳入 L215 订单引用脱敏）；保留常驻 WS/UID 锁、写租约、会话隔离与原号核对边界。
- **定价、风控与历史**　规划与挂单追踪阶段对 Binance 挂单模式按 `max_market_size`（`maxMarket`）约束单批上限，仍以 Binance 普通深度、滑点上限和最低价差限制 Gate 挂单价并执行追踪撤改，保证金估算同步计入高价侧 `orderIM`/费用/容量/跨档与低价侧 `slippageBps` 浮亏缓冲（`Pricing.shortLimit = null`，新增 `shortEstimate` 表示当前吃单末档参考价）。Gate 成交后发 Binance 市价对冲前，不再受原保护价或价差门槛拦死，但仍强验盘口/规则/标记价/开仓容量时效、执行盘口深度覆盖（WS `order_book_20` / REST 100 档回退）与同帧已耗深度扣除（`usedDepth`）、步长/`min`/`maxMarket`/开仓 `minNotional`、平仓不超实仓空头、以及开仓 `openBlocked`/杠杆/本批累计容量（`capacityUsed`）/风险档/含缓冲可用保证金（含 WS 实时限制收紧）；若挂单期间 `maxMarket` 动态缩小，允许在 10 秒即时窗口内有界连续拆片补齐。回报解析、WS 订单推送（`pushedOrder`）与证据校验严格区分 `MARKET` 与 `LIMIT`，兼容 Binance/CrossEx 对 `MARKET` 回显的空/`0`/等于成交均价的 `price` 及 `IOC`/`GTC`/空 `time_in_force`，拒绝 `FOK`/`POC`/`RPI` 或异常 `price` 混入。历史分析对 Binance 市价对冲按原号无损配对并区分标注，同时兼容升级前旧 `BINANCE LIMIT/IOC` 历史、纯 `FOK` 延迟补对冲（`fokRepair: 'full'`）与 `MARKET + FOK` 混合补对冲批次（`fokRepair: 'partial'`），未验证或缺失原号的市价单绝不滑入时间猜配。
- **失败与回滚**　市价对冲前任一校验失败均零单拦截，撤余单并将未对冲残腿记入 `pendingHedge` 转入 `review`；市价单发单失联或 WS 写入异常保留 `job.ioc` 与原号跨重启核对，永不重发、禁止 `cancel` 与双 FOK `archive-missing`；拒单或部分成交仅按终态实成记账、不自动追单，残腿留 `pendingHedge` 供一键平衡或 `resume-hedge` 处置；重启恢复同时兼容升级前遗留的在途 `BINANCE LIMIT/IOC` 单。回退 `v0.316.0` 前须停止所有普通 Maker / RPI 任务（含暂停与待核对），核清全部 `job.pending` / `job.ioc` 与双腿持仓/残腿，保留连接与账本即可回退。
- **待实测边界**　基于官方 Gate CrossEx SDK（`CrossexOrderRequest` / `CrossexOrder`）与 WS `place_order` 协议设计；真实 CrossEx 专户在 `BINANCE_FUTURE_KORU_USDT` 经 WS 与 REST 提交 `{ type: 'MARKET', time_in_force: 'IOC' }`（省略 `price`）的受理结果，以及 `GET /orders/{id}`、`GET /history_orders`、私有 WS `order` / `usertrades` 实际回显的 `price`、`attribute` 与 `time_in_force` 取值，留待首次最小量实盘核实并回填。

## 挂单与增量对冲的常驻 WebSocket（2026-12-18，R3，回滚 v0.315.0）

- **用户行为**　普通 Maker 与 RPI 的分时开仓、加仓和只减平仓沿用原计划。Gate 挂撤和 Binance 或 OKX 反向限价 IOC 优先经同一专户的 [CrossEx WebSocket](https://www.gate.com/docs/developers/crossex/ws/zh_CN/) 发送。接到完整可信的原单成交后，在账户、仓位和行情都已核实的情况下直接处理增量。统计从本机接收推送到 IOC 写入，受理、撮合和实仓到达时间分别看待。
- **范围与文件**　限 `src/crossex/` 的 `private-stream`、`client`、`service`、`execution`、`rpi`、`market`、类型、执行行情与账户证据辅助模块，必要的定价和采证逻辑、`test/crossex-*`、本页、模块索引及审查记录。按 UID 和绑定版本隔离，保留同 UID 锁、写租约、临发检查和原号落盘。执行深度与标记价独立于页面。按 [CrossEx REST](https://www.gate.com/docs/developers/crossex/zh_CN/) 预取账户模式、风险档、规则和容量，来源时间决定有效期。币种可用余额不能替代账户可用保证金。
- **失败与回退**　只在确定未进 WS 写入时允许同意图走 REST。写入抛错、断开或超时均只核原号。成交累计与逐笔去重，串行扣除已对冲量，在途禁止再发。缺帧、过期、乱序、掉线及撤单收尾按原号查核、撤余、回补现场。冲突、未决、IOC 未足额或不可交易残腿保留证据交接，重启只核查与精确撤余。回退前停止任务并核清两腿原号、成交、撤余、残腿与归属，保留原账本和凭据目录，退至 `v0.315.0`。
- **范围外**　默认双 FOK、手动授权补对冲、常驻持仓、一键平衡、其他账户和页面保持现状。无实盘验收、服务器部署、凭据迁移或数据库结构迁移。

**第三轮复审后的时效方案**　把能否放行和是否必须收紧分开判断。账户授权仍须有与最新完整快照、原单成交和实仓一致的推送。只用于收紧开仓的余额、杠杆上限按各自来源时刻计算 6 秒，不随 REST 基线平移。读取完成后重新判断跟踪和 IOC，两条路径共用限制。未核实的持仓归属冲突不随时钟解除。改动限 `maker-state.ts` 的时间判定、调用处及 `test/crossex-ws.test.ts`。原有双 FOK、只减和手工交接保持原路径，失败时撤余并保留待核，回退仍按本节的 `v0.315.0` 步骤。

放宽同一来源的限制还须满足两个条件。新帧通过完整的时序、账户与仓位语义校验，且私有推送链路仍可用于核验。零仓但持仓价值非零、早于有效快照或已失效链路中的事件只能收紧，不能清掉已有上限。无法核实则按原号回查或撤余，保留待核敞口。

## 普通 Maker 挂单 + 空腿 IOC（2026-12-18，R3，回滚 v0.314.0）

- **行为**　在「双腿委托」中保留默认双 FOK 和 RPI，新增普通 Maker。按 [CrossEx 下单接口](https://www.gate.com/docs/developers/crossex/zh_CN/) 在 Gate KORU 永续发 `LIMIT/POC` 只挂单，开仓买入，平仓卖出。Binance 或 OKX 按已核实的成交增量发反向 `LIMIT/IOC`，平仓双腿只减。支持单次、分时和在同向归属持仓上继续开仓。预览、启动与继续都核对原模式，缺省旧计划仍走双 FOK。
- **影响面**　普通 Maker 与 RPI 共用下文的定价、逐批风控、私有流、增量对冲和撤核流程。仅 RPI 要求合约支持 RPI 和专户做市权限。普通 Maker 只用普通盘口，以空腿整批末档和最低价差限制挂价，同时与 Gate 对侧最优价至少隔开一个有效价位，不按自己挂出的同侧报价追价。历史按 `koru-m-<批次 UUID>` 对应 `POC`、`koru-r-<批次 UUID>` 对应 `RPI`，两者都按同批 `koru-i-<批次 UUID>-<16 位十六进制后缀>` 汇总 IOC。缺少终态、原号或委托类型证据时不猜配。
- **失败与回滚**　拒绝后不换模式，未核清的挂单和对冲保留原号并停止追加。重启先取得原 UID 锁，只查撤，不重发或按双 FOK 查无归档。身份冲突须到 CrossEx 手工核对。退回 v0.314.0 前须停止所有普通 Maker 任务（含暂停任务），核清全部委托、成交和双腿归属，处理残腿，保留连接与账本。旧版无法识别普通 Maker 任务，不能用其继续或核对这些任务。
- **文件与边界**　改动 `src/crossex/{types,guards,client,pricing,rpi,execution,evidence,ledger,service,history}.ts`、`web/src/crossex/` 委托、任务与历史组件、表单及请求逻辑、对应 `test/`、`web/test/` 和 `web/browser/` 测例与本文档。不更改费率假设、默认参数、账户权限、库结构或其他模块。真实 POC 撮合、拒单、撤单与私有事件时序留待专户实测。

历史中，双腿均有本模块旧式 `koru-<UUID>` 原号的时间配对标为双 FOK。缺少原号和委托类型时，只要存在挂单模式记录、委托窗口截断或关联逐笔标为 Maker，就保留为未配对，不计入配对成本。

### 挂单成交后的即时对冲

同一计划按 UID 和连接版本复用已登录的私有 WS。分时间隔只约束下一张 Gate 挂单。每批先核对三腿实仓、挂单、账户模式、杠杆与规则。执行器独立订阅 CrossEx 公共 `order_book_20`（Gate、Binance）、`order_book_5`（OKX）和 `mark_price`。优先用 1 秒内的全量普通盘口，按股数逐档核价。规则、档位和开仓容量在跟踪中提前更新，标记价、容量、账户、规则仍分别受 12、6、6、30 秒上限约束。缺失时用原执行 REST 行情与精确私有读取。页面盘口与历史不提供执行报价。

`place_order` 与 `cancel_order` 按频道及请求号关联。撤单只使用已核清的 Gate 交易所号。下单回执须与原号一致，750 毫秒无回执即退役连接并回查。完整订单推送须核对 UID、交易所、合约、订单号、原始 `text`、下单类型、方向、单向模式、只减、限价、数量、累计量和时刻。逐笔、仓位只触发核查。已核清的累计量串行记账，Gate 终态推送先保留意图，直到在途 IOC 和并发证据核清。

仓位更新须覆盖成交时间且与三腿账本一致。开仓快速核验仅用于已对上账户总额的单一 USDT 专户，资产事件也须覆盖成交，取原账户预算扣除新增初始保证金与权益损失、更新后净值减初始保证金、币种可用余额的最小值。其他账户或证据不足时新读账户。成交详情或账户推送允许短暂等候（每项最多 65 毫秒），缺失或过期走 REST。只减平仓不要求新增保证金。

账户先读到本单新增成交、或收到尚未核对的逐笔编号时，也会唤醒原单查询。逐笔与累计量可能重叠，不相加。若等待账户期间同一原单的累计量或更新时间已超过并行查询结果，且身份一致、证据无冲突，按原号再查。撤单只被受理时也按核实到的增量继续对冲。

**成交与时序核验**　同毫秒的旧资产不能证明新成交已入账。仅从 REST 确认的新增成交须重新读取账户，未满量的终态须按原号复核。临发时再看最新盘口，上一笔 IOC 吃过的同帧深度不能重复使用。账户读取期间出现变化时重核或撤余，发现外部仓位、同量换仓或已结 IOC 回报冲突时停止追加。无 `text` 但带订单号的早到逐笔先作为候选保留，明确拒绝也不能清除尚未核清的成交。结清前交接已经绑定的逐笔编号，避免迟到更正被当成重复推送。

本次与 v0.314.0 合并保留常驻持仓和一键平衡。双 FOK 首腿成交后仍可自动等价差补对冲。普通 Maker 和 RPI 均先用限价 IOC 即时对冲，异常停止后核清原单和两腿实仓，残腿进入待核。仅在用户另行确认「继续等价差补对冲」后，才允许原批次用 FOK 补齐，补齐后任务完成或暂停，不自动续挂。补对冲和一键平衡的显式 FOK 委托沿用 FOK 核对流程。普通 Maker 不会因缺少 RPI 权限而降级。

本轮修复覆盖账户先于推送显示全成、逐笔先于原单详情、末次撤单查询中新成交及慢撤单回执。持仓变化只触发核查。无法用本单成交解释、身份冲突、报价不合格或未核清时停止并保留待核，不能盲补。范围还包括 `test/crossex-execution.test.ts` 及必要的执行经验记录。回滚前停掉普通 Maker 和相关待补任务，核清全部原号和仓位再退回 v0.314.0。

**合并复审后的撤单方案**　原先从等待起点判断新成交，可能错过查单至等待之间的变化。现以每次原号查询发起时的累计下限、逐笔数及已结束的撤单次数为准，新证据立即触发重查。撤单串行且最多三次，查询期间结束的撤单须在重试或结清前再核原号。撤单返回前，精确详情核实的增量仍可按实仓对冲，但保留挂单原号。收尾只查不撤，限制额外核查次数，未核清留待人工核对。撤单回报和推送使用同一套采证规则，同账户同号异原号、异委托类型等身份冲突落账，阻止继续撤单、对冲和结清。待补页面展示本轮目标和剩余量，历史用批次汇总多笔对冲并标注实际 FOK 补单。影响文件和回退条件同上。

## 对冲拒单等价差自动补对冲、常驻持仓监控与双腿一键平衡（2026-12-18，R3，回滚 v0.313.1）

- **行为**　（1）双 FOK 模式下，将价差余量按 25% / 75% 倾斜分配给第二腿（对冲腿），并在 Gate 首腿实际成交后以首腿实际均价与当前空腿盘口重算对冲保护价；若对冲前价差/深度暂不满足，或空腿返回同步 400/422 流动性拒单或终态零成/非致命拒单（如 FOK 流动性不足 `REJECT`/`CANCELLED`/`FAIL`），任务不再直接卡死，而是持久化 `job.pendingHedge` 进入非阻塞待补对冲状态，持续按 2 秒周期（连续未成交退避至 30 秒，满 10 次连续拒单或连续 10 次盘口不可用停入 `review`）等待价差回归后按防零头分片 `FOK` 自动补对冲，期间绝不开启新批次；授权满 24 小时后停入 `review` 保留 `pendingHedge`，可点击「继续等价差补对冲」（须显式确认原模式 `mode`；RPI 任务补齐残腿后自动转 `paused`，不自动续挂新 RPI）重新授权 24 小时。（2）连接 CrossEx 专用账户后，主页面常驻展示「当前持仓情况」面板，汇总跨所全仓统一保证金指标（净值、可用保证金、初始/维持保证金及初始/维持保证金率、已配对/残腿/实仓不符告警与总未实现盈亏/名义价值）与三腿持仓明细（杠杆、实仓/本模块归属、开仓均价、标记价、名义价值、未实现盈亏、强平价），可选字段采用容错解析。（3）存在已归属且与实仓一致的残腿、无在途未决委托且非运行中时，提供带 30 秒预览与二次确认的「双腿一键平衡」：默认 `reduce`（对多余腿发 `reduce_only=true` 的 `FOK` 平仓，不占新增开仓保证金与最低名义额），可切换 `hedge`（对缺失腿开仓补齐，完整校验可用保证金、风险档位、开仓容量、未决杠杆、目标腿杠杆漂移与 L205 配额），实际发单限价按最新盘口向安全方向收紧；并兼容直接解救 `v0.313.1` 遗留的残腿 `review` 任务（一键平衡及从 `lastOrders` 推断 Gate 均价继续等价差补对冲）。
- **影响面**　限于 `src/crossex/{types,client,pricing,guards,execution,rpi,ledger,history,service,module}.ts`、`src/security/step-up.ts`（登记 `/api/crossex/balance`）、`src/read-projections.ts`、`web/src/api.ts`（将 `/api/crossex/balance-preview` 登记为只读预览查询）、`web/src/crossex/{crossex-form.ts,use-crossex.ts,CrossExAccount.tsx,CrossExPage.tsx,crossex.css}`、对应单测、浏览器测试与文档。历史分析支持 `koru-f-`/`koru-h-` 以及 `koru-r-`/`koru-h-` 跨分钟延迟与分片补对冲按批次精确配对，并将 `koru-br-`/`koru-bh-` 一键平衡腿排除在时间猜测配对之外。不修改 SQLite 表结构（无 DDL 迁移），不弱化原号查单、未知结果禁重发、UID 账户锁与写租约边界。
- **失败与回滚**　未知 POST、回包丢失或证据冲突仍严格保留 `job.pending` 进入 `review`，绝不自动重发；致命拒单（鉴权、保证金不足、超名义额、风控禁止、只减冲突、杠杆或实仓漂移、未对冲量低于空腿起订量）立即转入 `review` 展示白名单原因，不暴露交易所原始错误文本。`pause` 立即停止自动补对冲轮询，`stop` / Kill Switch 置位 `stopRequested` 并停止自动补对冲，重启 `markRestart` 永不自动下单。回退 `v0.313.1` 前须停止任务、核清在途未决委托并平齐/交接残腿，保留账本与连接即可回退；`v0.313.1` 可安全忽略 `ledger.payload` 中多余的 `pendingHedge` 可选字段。
- **文件与待实测**　改动范围同上；真实 Gate CrossEx 账户的 `/positions` 扩展字段（`entry_price`/`upnl`/`liq_price` 等）与实盘 FOK 拒单 `reason` 字段及自动补对冲回报留待专户实测。

## 统一开仓与平仓语义（支持已有归属配对持仓继续开仓，2026-12-18，R3，回滚 v0.309.0）

- **行为**　取消开仓必须从空仓起步的限制，前后端统一为「开仓」与「只减平仓」，不区分建仓与加仓。账户空仓，或已有本模块已归属、与实仓一致且与目标空腿等股配对的持仓时，均可发起新的开仓计划（双 FOK 与 RPI + IOC 均适用）。`plan.qty` 始终表示本次计划开平的增量股数；开仓时名义价值、风险档位、最大杠杆（含持仓 `max_leverage` 上限）及持仓 IM/MM 按「已有持仓 + 本次开仓」合并计算，挂单 IM、剩余开仓容量与开仓所需可用保证金（含跨档增量 MM）仅针对本次新增。仍拦截外部仓位、残腿、另一空腿持仓与未决杠杆期间开仓；首次绑定账户、移除连接、`archive-missing` 与 `handoff` 仍保持三腿全空硬约束。
- **影响面**　仅限 CrossEx 模块 `src/crossex/{types,guards,pricing,service,execution,rpi}.ts`、`web/src/{crossex-form.ts,use-crossex.ts,CrossExPage.tsx,CrossExAccount.tsx,CrossExMarket.tsx}`、对应单测与浏览器测试及文档。不改 SQLite 表结构、`Plan` 契约、命令幂等摘要、客户端/账本实现或其他交易模块。
- **失败与回滚**　新建非零底仓开仓任务时在 `Job` 持久化可选字段 `startOwned`（旧任务缺省视为 `0`），每批临发、暂停/继续与 RPI 跟踪均严格核对 `owned.GATE === startOwned + done` 及总仓位不超过 `startOwned + plan.qty`。发单前任一校验失败均零单拒绝，在途异常进入 `review` 停止追加，重启不自动续开。回退 `v0.309.0` 前须停止或完成活动开仓任务并核清在途与未决委托（含未决杠杆），保留账本与连接即可回退；回退后已有持仓仍可只减平仓与调杠杆，仅恢复为不允许带仓开仓。
- **文件与待实测**　改动范围同上；真实账户带仓继续开仓（含跨档与 RPI 跟踪）的实盘回报留待专户实测。

## Gate RPI 挂单 + 空腿 IOC（2026-12-18，R3，回滚 v0.306.0）

- **行为**　默认双 FOK。可显式选择 Gate KORU 限价 RPI 挂单，按已核实增量在 Binance 或 OKX 用普通限价 IOC 等股对冲。开平仓均先预览再确认，平仓双腿只减。专户无权限不降级。按新鲜普通盘口、最低价差和滑点定价，改价先撤核。任务区单列挂单、未决对冲与残腿，沿用单页表格和手机单栏，不新增图表或持久化页面偏好。
- **影响面**　仅 CrossEx 专户、计划、试算、签名客户端、私有事件与账本、执行调度、成交历史和原交易中心页面。保留 UID 锁、租约、会话和原号核对。旧计划没有模式时继续双 FOK。含 RPI 深度仅供参考。
- **失败与回滚**　停止新增时撤核本任务的挂单，结果未知保留双腿证据，不盲补。重启只撤核不续开，失租后由新写者接管。断网、失租或无法确认撤单时，须在 CrossEx 按原号核实、撤余单并处置实际敞口。回退前必须停止任务、核清两腿全部在途与归属并完成交接，保留账本，才可退回 v0.306.0。旧版无法管理 RPI 活单。
- **文件与边界**　涉及 `src/crossex/{types,client,guards,pricing,market,execution,ledger,evidence,service,history}.ts`、新增 RPI 执行与私有流、`web/src/` CrossEx 表单和面板、`test/` 与 `web/` 对应测例及审查记录。不改其他交易模块，不开通做市权限。真实私有推送、实盘撮合与撤单时序留待专户实测。

### RPI 执行与恢复

委托发出后，页面读取、私有推送和 REST 核对可能先于交易所订单号返回。RPI 与 IOC 分别按本次委托保存归一化候选，跨页面刷新和重启保留。首次绑定订单号时在同一次写入中合并同号证据，丢弃其他候选。无关历史不算本单受理。每笔意图最多保留 2048 条去重候选，超限或证据写入失败且重启后不能还原时，身份视为不可信，禁止自动撤单与结清，须立即到 CrossEx 核对。双 FOK 亦在保持同批多候选不先到先占的前提下，按本笔委托持久化仅号匹配候选（见上文《双 FOK 回号前成交证据持久候选》）。

若曾按「停止任务」，停止意图随账本保留，即使转入待核或重启，核清后也不会重新开放继续执行。新写者暂时取不到原 UID 锁时会重试。成交证据缺失或冲突仍禁止结清，只有重新确认唯一订单身份且存活才允许精确撤余。订单身份冲突还会阻断自动撤单，须立即到 CrossEx 核实。关停时已有人工核对最多等待 15 秒，与服务排空共享时限。

在「双腿委托」选择 RPI，再预览、确认。开始和继续时服务端要求明确确认原模式。旧页面无法用双 FOK 确认语义启动或恢复 RPI。只接受 [CrossEx 合约规则](https://api.gateio.ws/api/v4/crossex/rule/symbols?symbols=GATE_FUTURE_KORU_USDT) 明确支持 RPI 的 Gate 合约。使用 CrossEx LIMIT，首腿 RPI，空腿 IOC。专户需获 RPI 做市权限。拒绝时暂停，不切换模式。单次和分时均可能多次撤挂。

取空腿普通盘覆盖整批的末档，要求在滑点内。开仓以卖出保护价除以最低价差对应的比率限制 Gate 买价，平仓以买入保护价乘以该比率限制 Gate 卖价，按 tick 向安全方向取整且不穿 Gate 普通对侧一档。对冲限价同时守住挂单时的界限、最新滑点与最低价差。成交量按股数累计，正常情况下约每秒用余单和未套保总量复查盘口、规则、持仓与空腿保证金。单张最多挂 12 秒，需改价也先撤核，只有核清订单和持仓后才按计划间隔算下一张。

挂单前须登录 [CrossEx 私有 WebSocket](https://www.gate.com/docs/developers/crossex/ws/en/)，确认 `order`、`usertrades`、`position` 与 `asset` 订阅。成交触发核对，空闲约 500 毫秒检查一次，活动报告超过 1.5 秒时按原号查核。成交编号去重，逐笔与委托累计量只取下限的较大值。精确原单累计量才可记账，Gate 未达终态也按差额入账。每次使用同一 UID 的三腿实仓重新核对，仅放行本任务精确匹配的活单。已成未对冲量向下取空腿步长，不超本张数量。未套保约 2 秒即请求撤余，成交后仍在即时窗口内的可交易量须经价格、深度、时效与账户复核才可对冲。IOC 按终态实成记账，零成、部分成交或未知均停止追加。两腿失衡须核对并人工处置。

暂停、停止与私有流中断会触发撤核，已成交增量仍可即时对冲。服务关停只撤核，不新开对冲。上述时限约束本地动作，网络和交易所回报延时仍可能令余单继续成交。撤单回执不结清，必须再查原号终态。首腿和在途 IOC 各自保存意图、成交下限、时间、冲突和逐笔证据。重启只撤核，不能按双 FOK 的查无路径归档。自动核对后还存在未决时，按原号低频复核，仅对精确确认存活的本任务挂单尝试撤销，页面可手动「核对订单与持仓」。原号长期查不到或证据冲突时保留待核，不用空仓推断未创建。

历史以 `koru-r-<批次 UUID>` 对应 `koru-i-<批次 UUID>-<随机后缀>`。仅在同批有一笔 Gate 及同一场所的 IOC 终态、方向、只减、股数均匹配时，按成交金额汇总加权均价与各币种手续费。关联不全时保留单腿明细，不参与按时间猜配。

## 本次开仓成交自动补查（2026-12-21，R2，回滚 v0.349.0）

当前等量、同标的同计价币的开仓任务完成后，任务卡自动核对本次的逐笔成交、实际价差、差价损失和手续费。保留账户近期窗口及全部成交页，不把起仓、其他任务或独立调平单当成本次成交。

页面打开且账户可用时，`CrossExOpeningHistory` 自动请求登录会话专用的 `GET /api/crossex/opening-history`。近期成交可跳转到任务卡，每页查看 50 笔本次成交。原有账户窗口仍限 100 条，「全部成交」的场所筛选和分页保持独立。

`ledger.ts` 按当前任务编号读取执行账本，上限 10,000 笔原单。`opening-history.ts` 分两腿按合约、订单号或唯一原号匹配，逐单核对已成交量。每腿每种记录最多 50 页，每页 100 条，每次请求每腿最多 5 页，12 秒后不再发起下一页。查齐一腿即停止回翻该腿。逐笔缺费时优先使用已结清原单的手续费，必要时再查历史委托。成交不全时标明暂计，费用缺失或币种不可合计时不展示 USDT 总成本。差价损失用买入金额减卖出金额，返佣保留负号，费用只计一次。

差价损失保留双腿共同的计价币，包括 USDC，不换算成 USDT。限价单逐笔成交越限、历史委托与原单的数量、类型、有效方式或限价冲突时停止汇总。市价单不比较参考价。

`service.ts` 合并同一版本的并发读取，独立缓存空闲 10 分钟后重新查询。「全部成交」的普通过期不会清除开仓补查。绑定、任务或凭据失效时拒绝旧结果。短查询遇延迟入账时页面 5 秒后自动复查一次，遇分页异常或失败展示原因和重新补查入口。跨页记录不写入交易证据，不改动下单、恢复、权限或库结构。核清未决后可按原流程回退至 `v0.349.0`。

## 历史成本与实仓残腿（2026-12-21，R2，回滚 v0.346.1）

「近期成交」和「全部成交」共用历史配对批次与费用摘要。近期委托和逐笔成交各读一页，最多各 100 条。任一页可能截断时说明受影响的记录范围，可点「查看全部成交」按需加载更早记录。分页未完成、读取失败或快照过期时仍提示相应原因。

历史记录仅说明配对成本的统计范围。未计入的成交记录可包含关联委托缺失、活动挂单、独立调平单等，按成交组计数，同一委托的多笔成交可合成一组，截断尾部组数包含在总数内。相关手续费单列，缺费时明确说明。历史批次计价币不同时不汇总加权价差，明细差价损失沿用各自的计价币。「全部成交」的「未计入配对成本」明细保留原因和订单号，接口仍用 `view=unmatched`。切换明细或筛选时若普通读取失败，控件和表格一并恢复到上次成功的快照。

「当前持仓情况」独立展示实仓和本模块归属的核对结果。历史缺页、历史记录笔数及任务完成状态均不决定实仓残腿。此次只改页面展示，保留原有配对、成本、执行和核仓逻辑，回退无需迁移数据。

## 全部成交与翻页（2026-12-19，R3，回滚 v0.327.0）

- **行为**　在「账户记录 · KORU」新增第 4 个标签「全部成交」，按需拉取（不接入 2 秒状态轮询）。首次点击后按 Gate / Binance / OKX × 委托 / 成交共 6 条流独立分页请求（`symbol=<VENUE>_FUTURE_KORU_USDT&page=<1..N>&limit=100`），每批每条流最多加载 5 页并设总时长与总行数上限；提供「刷新最新」「继续加载更早记录」、子视图切换（逐笔成交明细 / 双腿配对明细 / 未配对单腿）、场所筛选（全部 / Gate / Binance / OKX）、每页条数（20 / 50 / 100）及翻页（首页 / 上一页 / 下一页 / 末页）。顶部 4 项汇总基于已加载全部场所记录，并按流显式展示未完整原因、跨页重叠、缓存过期或 `openOrders` 未纳入提示；原有「当前挂单」「近期委托」「近期成交」行为不变，仅在「近期成交」页脚追加跳转提示。
- **影响面与待改文件**　`src/crossex/{types,client,history,service,module}.ts` 新增 `historyPage`、按场所截断尾部选项 `truncatedTailByVenue`、有界多页编排与单槽会话级缓存，以及仅限登录会话的 `GET /api/crossex/history`（不加入 `src/read-token.ts` 只读令牌投影）；`web/src/crossex/{CrossExAllTrades.tsx,CrossExAccount.tsx,CrossExPage.tsx,crossex-form.ts,crossex.css}` 新增按需加载的「全部成交」组件与样式；补齐 `test/crossex-{client,history,execution}.test.ts`、`web/test/crossex-form.test.mjs` 与 `web/browser/crossex.test.mjs`。不改动 `parseOrder` / `parseTrade` / `koru` / `lookup` / `proveMissing` / `client.history()` / `execution.ts` / `rpi.ts` / `evidence.ts` / `ledger.ts`、2 秒 `/api/crossex/state` 轮询或 SQLite 表结构。
- **失败路径与回滚**　`historyPage` 经受锁 `client()` 构造以保留 UID 锁与凭据指纹核验，但不传入 `watch`（不进入 `privateReads` 队列，不占用 `MAX_ALIASES`）；每次缓存命中均实时复检磁盘凭据指纹与 `bindingVersion`，在 `setup`（含同 UID 换钥与解绑）、`beginStop`、`close`、空闲 10 分钟驱逐或 CrossEx 鉴权失败时清空缓存并推进 `historyEpoch` 丢弃在途结果。Gate 鉴权失败（401/403）中止全部流、清空缓存并返回 HTTP 502（`crossex_auth_failed`），避免前端误判平台会话过期；单流超时、限流、5xx 或解析异常保留已拉取页与健康流，标记该流 `truncatedReason: 'error'` 且支持继续加载重试；`refresh=1` 全流失败时保留旧缓存与原 `loadedAt`。分页停止按严格顺序校验：过滤不符（`filter-mismatch`）→ 分页头异常（`pagination-mismatch`）→ 空页核对 `total` → 跨页去重无进展（`no-progress`）→ 不满百条核对 `total` → 满百条受批次/上限/时限约束（`page-limit` / `time-budget` / `memory-cap`）。跨场所截断不全时按场所独立应用 5 秒截断尾部保护，避免已完结场所掩盖未完结场所尾单。无 DDL 与配置迁移，停任务并核清在途与未决后可直接退回 `v0.327.0`。
- **范围外与待实测边界**　不改 `history.ts` 原有按裸 `order.id`/`trade.id` 建表配对逻辑（跨所 ID 是否全局唯一待真实账户验证）；不传入含义存在歧义的 `from`/`to` 参数，也不在未经实测前把 `limit` 放大到 1000；不覆盖资金费率、股息或跨日账户净值盈亏。真实 Gate CrossEx `history_orders?symbol=...&page=2&limit=100` 的过滤生效情况、排序方向、分页响应头及最长留存周期均待实盘核验。

## 成交历史手续费与差价损失（2026-12-18，R3，回滚 v0.305.0）

- **行为**　在「账户记录 · KORU → 近期成交」新增配对执行成本汇总条（已配对批数与股数、差价损失与加权实际价差、分币种实收手续费、合计执行成本）、双腿配对明细表（每笔等股开/平配对的双腿均价、实际价差 bp、差价损失、两腿手续费与合计成本），并保留逐笔成交明细表补充手续费、费率、Maker/Taker 角色与关联订单号。挂单、近期委托及任务详情的委托表同步新增手续费列。
- **影响面**　`src/crossex/{types,client,service}.ts` 在 `Order` / `Trade` 扩展可选展示字段并透传原始 100 条历史页的截断标记；新增纯十进制统计模块 `src/crossex/history.ts`；`web/src/{CrossExAccount.tsx,crossex-form.ts,crossex.css}` 承接格式化、汇总与明细展示；补齐客户端、服务、纯计算、表单与双视口浏览器测试。不修改执行状态机、证据归并、SQLite 表结构、路由鉴权、凭据锁或实盘风控决策。
- **失败与回滚**　`parseOrder` 在 `filled === '0'` 时维持原有 `EXECUTION_FIELDS` 强拦截；已成交委托与逐笔成交的可选费用/币种/费率/角色字段采用永不抛错的容错解析，不阻断 `lookup` 实盘结清，也不令 `proveMissing` / `excludeTrades` 误判。历史页满 100 条或分页头与原始条数不符时在过滤 KORU 前置位截断标记，委托页、成交页及筛选后 0 行窗口均提示截断；无委托佐证的截断尾部逐笔组及活动挂单（`openOrders`）关联逐笔禁自动配对；缺费、净额非零的非 USDT 币种或币种未知的非零费用均不猜成 USDT 或当 0 处理（同已知非 USDT 币种正负返佣抵消归零不阻断，未知币种保持粘性阻断），极小非零额永不折叠为 0，合计执行成本降级为空并显式标注原因。无配置与数据库迁移，停任务并核清在途与未决后可直接退回 `v0.305.0`。
- **口径与待实测边界**　沿用盘口试算方向（开仓买 Gate 卖空、平仓卖 Gate 买空）：实际价差为 `(卖出金额 − 买入金额) ÷ 买入金额 × 10000`（正为有利），差价损失为 `买入金额 − 卖出金额`（正为损失、负为收益）；手续费按交易所原符号保留（正为扣费、负为 Maker 返佣）并按币种分列；全部配对均齐全且均为 USDT 时，合计执行成本为 `差价损失 + 配对 USDT 手续费`。单腿多笔拆分按委托聚合，逐笔残缺时回退至终态委托且不累加残缺逐笔费；双腿配对按同方向、等股、`-1 秒至 +30 秒` 窗口做非交叉最优匹配，未配对单腿不计入配对成本。仅统计单页最近 100 条委托与成交，不覆盖资金费率、股息或跨日盈亏。真实 Gate CrossEx 账户的实盘手续费符号、返佣、非 USDT 点卡扣费及落账时延待真实成交核验。

## 双盘口实时对照（2026-12-18，R3，回滚 v0.304.1）

- **行为**　在交易中心的 CrossEx 页面同时展示 Gate 普通深度、含 RPI 的完整深度和所选空腿的普通深度。按同一草稿或预览本批股数显示买卖一档与数量、点差、双向均价和开平价差，保留普通盘费用与净额。含 RPI 盘仅作参考，两盘数量不相加。
- **影响面**　后端按需共享交易所公共 WebSocket，登录会话经同源 SSE 读取。React 仅在盘口区刷新，沿用现有表格、主题与手机布局，不增加持久化选项。账户和状态仍按原周期读取。行情流不接入预览、委托、临发复核、保证金、风控、授权或持仓逻辑。
- **失败与回滚**　源数据过期、断线、乘数不明或深度不足时停止相关计算，普通盘只允许明确标注的新鲜 REST 回退，含 RPI 缺失留空。切腿不拼接旧盘。退回 v0.304.1 无配置或数据迁移，按既有流程先核清在途与未决。
- **文件与范围**　`src/crossex/` 公共行情解析、订阅与模块路由，相关路由契约，`web/src/` CrossEx 盘口、样式和只读计算，定向测试、浏览器替身及文档。工作台 project_aggregation@7745181 无对应双盘口。双盘口版本只增加了 RPI 深度展示，后续挂单模式见[执行与恢复](#rpi-执行与恢复)。

### CrossEx 能否主动吃 RPI

[Gate 公告](https://www.gate.com/zh/announcements/article/102876)及[原生 API 支持范围](https://www.gate.com/docs/developers/apiv4/zh_CN/)列出经典账户、统一单币种与跨币种账户。原生永续单笔限价 FOK 可传 `rpi_taker_access=true`，默认关闭，开启后整笔初始等待 20 毫秒，不锁定价格或数量。[CrossEx REST 下单](https://www.gate.com/docs/developers/crossex/zh_CN/)与[CrossEx WS 下单](https://www.gate.com/docs/developers/crossex/ws/zh_CN/)均未列出这个吃单参数。`time_in_force=RPI` 与 FOK 是分开的选项，[KORU 规则](https://api.gateio.ws/api/v4/crossex/rule/symbols?symbols=GATE_FUTURE_KORU_USDT)的 `support_rpi=true` 指支持 RPI 下单，费率字段也不能证明主动吃单资格。双 FOK 与新模式空腿 IOC 均走普通主动成交深度，不能把 RPI 深度计作可成交量。只核对公开资料与行情，未通过实单推断内部路由。

2026-12-18 00:39:12.423（北京时间），[Gate 永续 WS](https://www.gate.com/docs/developers/futures/ws/en/#rpi-order-book-notification) 两个频道的 KORU_USDT 同一更新号 `2001278021`，按当时每张 0.1 股换算如下。这是公开快照样本，不能证明成交。

| Gate 盘口 | 卖一（USDT × 股） | 买 151.8 股均价 | 卖 151.8 股均价 |
| --- | ---: | ---: | ---: |
| 普通 | 6.715 × 17.8 | 6.716636 | 6.709818 |
| 含 RPI | 6.714 × 1,489.4 | 6.714000 | 6.712117 |

### 页面行情来源与时效

仅在有页面订阅时连接 [Gate](https://www.gate.com/docs/developers/futures/ws/en/) 的 `futures.order_book` 与 `futures.rpi_order_book` 各 100 档，以及 [Binance](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/ws-streams/public) 的 `koruusdt@depth20@100ms` 或 [OKX](https://www.okx.com/docs-v5/en/#order-book-trading-market-data-ws-order-book-channel) 的 `books5`。这些频道只用全量帧，取源时间 `t`、`T`、`ts`，Gate 与 OKX 另取公开合约规格换算张数。只显示可见档位，单向不足整批时不以部分数量推算。点差按买卖一档之差除以中间价，开平价差仍按卖出与买入的整批均价计算。

原生 Gate 合约规格、普通 REST 深度和两路 WS 握手都指定 [小数张协议](https://www.gate.com/docs/developers/apiv4/en/) `X-Gate-Size-Decimal: 1`。按 `quanto_multiplier` 换算一次。规格变化后两路各等新帧。原生 Bybit [50 档推送](https://bybit-exchange.github.io/docs/v5/websocket/public/orderbook) 在各连接内用快照建盘，按 `u` 接续增量，`seq` 只比较先后。数量为零时删除该价格，其他数量覆盖原值，合并后每侧最多 50 档。重新收到快照时整个替换，缺包或合并后无效则撤盘重连。SSE 仍只发布完整视图。

Bybit [REST 盘口](https://bybit-exchange.github.io/docs/v5/market/orderbook) 使用 `result.ts`，不以响应时间补缺。[标记价和资金费](https://bybit-exchange.github.io/docs/v5/market/tickers) 要求匹配 linear 合约。无损 JSON 解析后接受数值 0 及其原始文本 `"0"` 两种成功码。通用双腿试算和预览拒绝过期或时差超过 2 秒的行情，只有价差一项未达标才能等待。

`GET /api/crossex/books?short=BINANCE|OKX` 限登录页面，最多 32 个读者，按组合每秒最多推送 5 次。普通盘断源时独立回退到状态快照的普通 REST 深度，含 RPI 不回退。超过当前时间 1 秒或已满 6 秒的盘口不可用，两腿相差超过 2 秒不报该组价差。两套 Gate 盘异步到达，各列标注本地源时刻，不能把相邻帧的差额都归因于 RPI。比较共用 `pricing.next` 和同一份空腿，试算过期时仍显示实时档位，暂停整批计算。账户、任务、规则、标记价、资金费与实盘所需 REST 复核保持原流程。

有效预览期间对照面板按预览返回的首批股数计算，否则按当前试算本批计算。临发仍由执行器按当时余量和规则复核。已确认更新的全量快照出现空侧或无效深度时立即撤销该盘，仅接受源时间更新的行情。断开推送保留校时与已撤销时刻，避免刷新较慢的状态快照重新显示旧盘。

## 逐腿带仓调整杠杆（2026-12-17，R3，回滚 v0.303.1）

- 行为。允许专户在无活动任务、在途或未决委托、挂单及残腿时逐腿手动调杠杆。三腿实仓须与账本一致，确认对应账户、账本版本、目标合约、带符号股数和原倍数。按该腿实际持仓与新鲜标记价计算名义额，优先使用账户专属档，降杠杆需有足够可用保证金覆盖新增持仓 IM。变更后重读实际倍数、账户初始保证金和可用额。
- 影响面。只修改 CrossEx 的杠杆操作、账户显示及未决核实。保留空仓设置、同 UID 换钥、持仓禁止解绑与原号幂等。未决期间禁止开仓、再次修改和解绑，可按现有归属和双腿保护只减平仓。账户与任务变化后须重新确认。
- 失败与回滚。明确拒绝显示原因，未知结果保留原号，重启也只回读。非目标结果满 120 秒后，人工确认原请求结束并间隔至少 3 秒两次核对同账户、仓位和倍数再结清。回滚前停止任务、核清全部在途委托和未决杠杆，保留原账本和连接，按现有安装流程回到 v0.303.1。回滚代码不会恢复交易所倍数。
- 文件与范围。`src/crossex/{service,execution,guards,client,types,pricing}.ts`、`web/src/{CrossExAccount.tsx,use-crossex.ts,crossex-form.ts}`、相关 CrossEx 定向测试与浏览器替身。无需迁移数据，不自动改杠杆或调整仓位。实际档位、能否带仓变更和保证金以交易所读数为准，真实账户结果待实测。
- 补充核验。持仓回报带有 `max_leverage` 时，取它与适用档位上限中的较低值。无效的持仓上限只阻止该腿调倍，不影响只减平仓。若交易所返回持仓编号或创建时间，则用两腿身份摘要补充本地账本版本核验，防止相同股数的新仓沿用旧确认。无新增持久化字段，失败与回滚步骤同上。

## 初次接入

2026-12-17，R3。模块接入基线与回滚版本 v0.302.1。对照工作台 project_aggregation@7745181 的 modules/crossex/src/TradingTerminal.tsx、PositionsPanel.tsx 和 v0.213.0 的旧版说明。工作台没有这套 KORU 分时委托，沿用独立平台的交易终端布局。v0.214.0 已移除的代码、配置、凭据、任务与数据库全部隔离。

## 行为和影响面

独立入口 #/crossex。默认只看公开行情与风险试算，无需导入。专用 Gate CrossEx 账户由登录用户在该页新建连接。Gate 多 KORU，Binance 或 OKX 空同数量的 USDT 永续。只经 CrossEx 下单，单向持仓、跨所全仓。实盘需预览和明确确认，单次或按股数与间隔分批开仓、只减平仓。默认本金 10 万、每边 50 万 USDT 只用于试算，实盘检查实际可用余额与杠杆。股息差为假设，分开列出资金费、成交费与价差。

执行进程复用平台会话、写入租约、模块生命周期、模块开关及请求编号。固定专用账户同时只运行一个任务；开仓可在空仓或本模块已有同空腿等股配对持仓上发起，平仓限本模块成交且与现场相符的数量。禁止在其他终端共用同一账户交易这三个合约。公开数据按需采集，服务端临发前重新检查深度、步长、滑点、价差、分档、容量、时效与账户。单个 React 页面用双腿数值表、批次进度、显式状态提示和可收起的明细，移动端按证据与操作顺序排列，隐藏暂停页面刷新，失败保留旧值并禁用执行。

## 故障与回滚

每腿发送前先持久化意图和唯一标识，双 FOK 首腿没有全成证据不得开第二腿。FOK 异常部分成交时记下实际数量，残腿、归属异常、未知结果均停止追加批次。按原号查询并核对现场，禁止盲目重发。重启不自动续开，保留持仓和在途信息。暂停或停止不抛弃在途订单，不会自动平仓。服务或网络中断时可在 Gate CrossEx 人工核对并处理实际风险。回退前停止计划、核清未决委托和两腿，完成平仓或人工交接，移除连接。若曾关闭模块，先在设置重新开启以移除新开关键 `crossExKoru`，再用现有安装器退回 v0.302.1。保留独立数据，旧版本不管理新仓。回滚预览发现新凭据文件或 `crossex-koru.sqlite` 任一个就会提示状态待核实，包括已移除连接但仍有账本的情况。旧 `crossex.sqlite` 不触发此检查。

## 文件与边界

src/crossex/ 公共行情与试算、私有客户端和专用凭据、任务账本、调度与路由；src/service/、src/shell-view.ts 及模块契约和组件归属；web/src/ 页面、路由、请求和开关；定向测试、浏览器替身与模块文档。不迁移历史账户、不接原生账户、不做转账、自动改杠杆或其他标的。验收限公开源和私有替身，生产账户权限、实单和实际股息待用户核实。

## 使用

1. 在「交易中心 → CrossEx」选 Binance 或 OKX 空腿（或任意通用双腿组合）。金额模式以两腿较高标记价（通用双腿以主腿标记价及计价币折 USD 汇率）折算总股数与分时每批上限股数，按步长向下取整，不按 EWY 或杠杆 ETF 倍率放大。预览锁定总股数与每批上限股数，成交金额随价格变化。单次相当于每批上限为总股数。分时每批尽量取满，同时给所有余单预留起订量。
2. 「连接账户」中录入单独的 Gate CrossEx Key 和 Secret。账户须为跨所全仓、单向持仓，三份 KORU 永续无挂单、无持仓。新模块默认可用，不必编辑配置或导入工作台，旧 `crossex`、`disabledModules` 中的旧键和 `secrets.gate` 仍拒绝加载。新建、换钥及移除连接必须匹配表单打开时的 `bindingVersion`。这是随机版本号，与密钥无关，同 UID 换钥也会更新。计划暂停或有待核实操作时只能为原 UID 换钥，保留原任务和未决记录。服务属主以 0600 原子写入 `crossex-koru-credentials.json`，在每个写请求临发前重新读文件，页面和日志均不展示密钥。
3. 在「账户与杠杆」选择合约，输入目标倍数，核对实仓股数、当前倍数和保证金后点「修改杠杆」。例如 Gate 多 151.8 股、Binance 空 151.8 股、OKX 无仓时，选 Binance，从 5× 调到 20×，只请求修改 Binance。若交易面板选中了 OKX，先将空腿切回 Binance 以取得对应标记价。正在执行、暂停或待核对的任务要先处理，确认时请看页面提示的具体原因。账户页订单和成交各从最近 100 条筛选三个 KORU 合约，不能据此判断未知委托未成交。
4. 「预览实盘」核实账户、数量、方向、时效和每批保护价。预览仅在原会话 30 秒内有效，必须再次确认才建立任务。价差低于门槛时按间隔等待。每批完成和现场核对后开始计时，间隔 1 至 86400 秒。每次确认或明确继续的授权有效期为 24 小时，到期后不能再发送下一批首腿。切页或刷新不影响服务器调度。
5. 等待期间可暂停、继续、停止。启动请求仍在等待响应时，只要页面已核实任务，就能暂停或停止，二者互斥。继续执行需要新鲜账户快照，确认 UID 和每腿剩余股数后服务再核实一次。读取失败不会禁用暂停或停止。停止后可用「填入平仓计划」平掉已建的配对数量。平仓必须匹配原空腿、实际与本地数量一致、总量不超本模块剩余数量，两个委托都用 `reduce_only=true`。部分平仓后若余仓不足双腿最小委托量，须重新选择数量或全平。不依赖开仓容量与可用余额。只减仍需有效合约规则、时效、足量深度及价差保护。

### 杠杆校验与未决处理

页面和服务端共用十进制校验。修改前按所选合约重新取规则与标记价，再读账户。校验 UID、账本版本 `revision`、持仓股数 `expectedPosition`（多为正、空为负）及原倍数 `expectedLeverage`，临发复核时只允许账本新增本次意图。旧页面缺少版本与股数的请求仅允许三腿全部空仓。仓位名义额为绝对股数乘该腿标记价，采用账户专属档，未返回专属档时才用公开档。空仓腿用首档。带仓腿要求账户未触发保证金率限制，调低时新增初始保证金为名义额乘以（1 / 目标倍数 − 1 / 原倍数），可用额不足时拒绝。

[CrossEx 杠杆接口](https://www.gate.com/docs/developers/crossex/zh_CN/) 受理后，服务回读实际杠杆和账户保证金。结果未知时只回读，重启或换号也不会重发。没有活动任务时约每 30 秒核对一次，账户、挂单和归属符合要求且已到目标倍数才自动结清。未决期间只减平仓按当前归属、实际仓位和实时价格保护执行，平仓不会清除未决杠杆。

若实际倍数仍与目标不同，至少等 120 秒并到交易所核实原请求已结束，再选「核实未决杠杆」。服务核验原号和当前账本版本，间隔至少 3 秒两次确认同 UID、三腿无挂单、完整配对或全空、持仓与当前归属一致且目标腿实际倍数均与确认值一致，按现场值结清，记录原号和时间。

## 行情与试算

公开源使用 [Gate CrossEx API](https://www.gate.com/docs/developers/crossex/) 的 `symbols`、`risk_limits` 和 `open_capacity`。只认 `GATE_FUTURE_KORU_USDT`、`BINANCE_FUTURE_KORU_USDT`、`OKX_FUTURE_KORU_USDT`。未出现在低容量清单中只表示未低于披露阈值，不能据此确认无限可开。清单断源或所选方向记录缺金额禁止开仓。实时盘口与标记价、资金费取各所公共接口。Gate 原站张数乘 `quanto_multiplier`，OKX 张数乘 `ctVal`，CrossEx 数量和币安深度已是股数。公开盘口不是 CrossEx 成交承诺。

委托时两腿深度按实际本批股数逐档取价，显示 VWAP 与手续费假设，按最末档、滑点和 tick 分配保护价。开平都以（卖价 − 买价）÷ 买价计算。盘口和开仓容量有效期 6 秒，盘口间隔最多 2 秒，标记价 12 秒，规则 30 秒，账户自发起读取算 6 秒。每次实盘取新数据。按[账户规则](https://www.gate.com/zh/help/crossex/functional/49325/crossex-account-rules)逐腿计算再相加，挂单 IM 为限价名义额乘以（1 / 杠杆 + 0.075% × 2），持仓 IM 为标记名义额乘以（1 / 杠杆 + 0.075%），持仓 MM 为标记名义额乘以（维持率 + 0.075%）减速算额。挂单和持仓指标按计划总量显示。另列开仓所需可用保证金，按剩余计划分别取每腿挂单 IM 与「增量持仓 IM、增量 MM 两者较大值加成交费预留」的较高值，再计入该腿最坏成交浮亏，最后两腿相加。成交费预留取假设费率与 0.075% 的较大值，实际手续费以交易所为准。优先使用账户持仓专属风险档。跨档按总仓位新档 MM 减已有仓位原档 MM。首腿成交后以同一算法仅检查本批空腿新增需求。以两腿分别 50 万 USDT、Gate 25 倍、Binance 20 倍和测试样例档位计算，挂单 IM 46,500、持仓 MM 17,000。两边若实际只有 5 倍，挂单 IM 201,500，10 万本金不足。

每股股息差为手输假设，默认零，不并入往返交易净额。[Gate 分红规则](https://www.gate.com/zh/help/crossex/functional/103152)不代表已确认 KORU 本次派息。[Binance KORU 豁免](https://www.binance.com/zh-TC/support/faq/detail/7ced719b5e9a4859a1864c2fe657309f)和 [OKX 杠杆 ETF 现金分红豁免](https://www.okx.com/zh-hans/help/corporate-actions-handling-mechanism)单独说明。资金费与价格跳空不重复算作股息。

## 执行和恢复

执行进程通过 `/api/crossex/state` 和 `/preview` 提供登录会话内读取。变更通过版本化交易入口的 `setup`、`leverage`、`settle-leverage`、`start` 和 `control`。按原号先查回执，再校验会话、操作与规范化参数摘要，调换字段顺序不改变请求身份。只读令牌不能调用。每个专用 UID 持有 Linux 本机 `gate-crossex` 账户锁，发送前同时重验主执行器租约。锁不能阻止其他机器或交易所页面操作，外部平掉再开回相同数量也无法仅靠数量识别，因此要求专户。

独立 `crossex-koru.sqlite` 同步记录任务、归属、未决意图、终态回报和请求回执。默认模式的 Gate 首腿和空腿均为限价 FOK，`POST /orders` 的受理响应不是成交。核对交易所号和原始 `text`、身份、方向、数量、价格与成交终态。若回包丢失则按原号查单，必要时用精确历史查询。每轮最多 3 次。记录交易所号、累计成交下限和最大 `update_time`。同量非终态也推进时间，跨重启拒绝更旧的终态、累计量回退、零成交却带正值或无效末次成交信息的回报。页面只显示未决原号、已知成交下限和净敞口待核提示，待核部分不计入已确认持仓。核对不到终态时保留未决，用户可重复只读核对，不能直接撤销本地记录或用空仓推断未创建。

双 FOK 模式下，Gate 足量成交后，在首腿发送起 10 秒内复读持仓与对冲盘口，按原保护价校验当批深度、最新空腿风险档、已持数量和保证金。暂停或停止仍允许完成该批已成首腿的即时对冲，不再发新批次。第二腿拒绝、未足额成交或超窗即停止，显示实际残腿。重启只核对，不自动补发。外部处理后须单独确认「已在外部全平」，要求无未决、距最近任务变化至少 10 秒，并间隔至少 3 秒两次新读均无 KORU 挂单且三个合约全空，方可终止原计划和清除本地归属。普通核对不会清除归属。

### 原号核对与两种人工处理

- 页面向执行服务发出请求后，先查平台请求编号。其他编号并发冲突会记录明确拒绝，同号在处理时继续等待。无记录或会话、操作不匹配返回 `unknown`，存储读取失败返回 `unavailable`。页面只对已核实拒绝显示预设的处理建议。用户可确认「封存未到达的原号」，通过 `/api/crossex/seal` 写入该号的拒绝记录，拦住迟到请求。已受理或仍在处理的命令不会被改写。封存不撤销任务、不处理交易所委托。
- 执行服务已记录交易所委托意图、始终无法核实是否创建时，先在 CrossEx 按委托原号核查。仅双 FOK 且确定从未创建、已无仓无挂单，才在意图落盘满 120 秒至 24 小时内选择「归档查无委托」。服务按任务和原号复核两轮，每轮要求详情明确查无、精确原号历史为空、发出时间前后各 120 秒内该合约成交记录完整且可排除原号，并从同一 UID 新读三份合约空仓无挂单，两次账户读取至少间隔 3 秒。查询错误、分页可能截断、时间异常均不通过。已见受理号、委托或成交证据禁止走查无归档。成功后记录原号与两次读数时间并停止任务，不补发、不清除其他已确认成交。已有归属仓位仍须单独「已在外部全平」交接。

账户和历史读取期间若账本版本变化，整组重读一次。再次变化则隐藏旧账户和历史，等下次刷新。返回时账户快照满 6 秒同样失效。调度写库连续失败会拦截新委托，每 3 秒重试写保护状态。恢复后在途批次进入待核对，其他执行中任务转暂停，均须人工处理，不自动继续。

### 证据、连接与暂停授权

第三轮重新对齐的 R3 范围限 `src/crossex/` 的私有读取、证据分类、执行和服务调度，以及对应客户端和执行测试。原始响应与已解析数据共用身份和成交判定。其他 UID 不入账，身份冲突只阻止查无归档。身份匹配的超量成交、买价超限或卖价低于限价，保留正成交信号与冲突，不采用无效数量。空原号按缺失处理。每批私有读取以起始可信订单号为准，先按原号找出唯一候选，再核查只含订单号的记录。多个可信候选不能靠先后顺序选定。

读取按 UID 和任务隔离，在响应到达时核对当时的未决意图。换钥验证若账户响应缺失 UID，只采纳挂单本身明确匹配原 UID 的记录。结清终态、采纳明确拒绝或归档前，短暂拦住新私有读取，最多等 6 秒收齐同一任务已经发起的挂单、历史委托和成交读取，再同步复核。不等余额、公开行情或后续刷新。暂停和停止仍可操作。首腿发出后 10 秒的对冲时限不延长。超时或有反证时保留未决，不补发，按已有待核对流程处理。回滚前仍须核清委托和持仓。

订单详情、精确历史、持仓查询中的挂单、页面订单和逐笔成交共用一份未决记录。以 UID、任务和委托原号为范围，同 UID 换钥不影响此前发起的读取。即使其他并行请求失败或同页其他行损坏，也会先记录匹配行，页面仍报告相应读取错误。若部分身份字段冲突，不能据此认定委托号或数量。归档在写入前同步复验原任务、原号与查无条件。

同一委托逐笔按成交编号跨刷新和重启去重。成交下限取累计量、末次量和逐笔合计的最大可信值，时间取最大委托更新时间和成交时间，两项独立推进。只有成交价或金额等正证据时，须再取得明确有成交的可信终态。迟到的拒绝、不同受理号和早于已知证据的回报均不能清账。同一成交编号回报矛盾、同页有多个可信的候选委托号、成交超量等无法可靠计量时，隐藏数量并禁止结清。须到交易所核实并处置风险，页面不能覆盖这些冲突。

证据写库失败时保留在内存，停止派发、结清和归档。恢复时先将证据和保护状态一并提交。执行目录可写时另建仅针对该原号、不含账户数据的空文件 `crossex-koru-<原号摘要>.hold`，提交恢复后移除。若恢复前进程中断，重启见标记会保留冲突，不能用空快照解锁。如果整个目录也不可写，内存中的新增证据可能在进程中断时丢失，必须人工核查交易所，不能凭本地记录推断未成交。回滚前保留原目录，先核清未决和持仓。

连接和换钥先在同一账本事务记录 UID、预期凭据摘要、新连接版本和原号受理结果，再替换凭据文件。事务失败不改文件。若文件替换未成功，读取不匹配的凭据会被拒绝，按新版本用原 UID 重新验证，不能重放原号改写。

页面用 `sessionScope` 区分登录会话，仅查询和处理本次登录的待核原号。重新登录不删除其他会话原号，也不重发旧请求。缺少会话标识的旧编号保守归入首次遇到它的登录。「继续执行」同时确认并复验暂停时的账本版本 `revision`，同一毫秒内再次暂停也要重新确认。草稿总量试算与已启动任务分开，任务按原计划和已成交进度估算每腿剩余股数、开仓所需保证金，盘口或账户失效、订单未决时不显示该估算。

### 实盘解析、冲突证据与性能加固（v0.304.1，R3）

- **行为与影响面**：范围限于 `src/crossex/`、`src/service/rollback-rules.ts`、`web/src/` CrossEx 页面组件及对应测试。
  1. `parseOrder` / `parseAccount` 将 Gate CrossEx 实盘空字符串 `""` 与 `null`（含持仓 `max_leverage`）视为可选字段缺省，保留对非零值、类型错误和无效文本的拦截。
  2. 同一 `text` 出现第二个字段匹配但 `order_id` 不同的 FOK 委托，或 `POST /orders` 迟到返回不同 `order_id` 时，持久化 `pendingConflict = true`（保留原 `pendingId` 与成交下限），防止误按 0 成交结清；异方向/异场所/非 FOK 等外部单仍仅阻断 `archive-missing`。
  3. 成交后若 `positions` 快照仍精确等于成交前旧持仓（UID 匹配、无挂单、未过期），在对冲 10 秒窗口内（上限 `started + 8500ms`）与对冲后做短退避重读；出现任何外部异常仓位立即中止。
  4. `leverage` 遇明确拒单时在同一事务清除未决杠杆并将 `commands` 回执覆写为 `rejected`；`bind()` / 解绑在停机或写凭据失败时不再返回假受理；同 UID 换钥在存在未决委托时经 `ReadBatch` 采证而不因冲突挂单阻断换钥；`reconcile` 合并为单事务提交；Gate 首腿未发出即明确拒单且双腿仍匹配时重置 `inBatch = false`。
  5. `openLedger` 改为惰性建库（无文件且无写命令时不创建 `crossex-koru.sqlite`，避免未用 CrossEx 的实例触发回滚误报）；启用 `WAL + synchronous=FULL + busy_timeout=0`、预编译语句、`executions(jobId)` 索引与安全裁剪，重启落盘 `.hold` 冲突后清理残留标记文件。
  6. 公开行情分离缓存 TTL 与数据时间戳（处理 HTTP `Date` 整秒截断与 `Age`）；对冲复核与调杠杆改为按腿/按需读取（`leverageCheck` 支持单腿 `Quote` 并跳过对腿、容量与资金费）；`GET /api/crossex/state` 支持 `history=0|1`（有在途/未决/`review` 时服务端强制拉历史采证），非在途并发读做 single-flight 合并，历史接口超时收窄至 4 秒避免拖垮账户快照新鲜度；调度循环改为事件唤醒 + 动态休眠；前端切换空腿/页签保留快照不整页卸载，并拆分纯定价计算与 1Hz 时效校验。
- **失败模式与回滚**：惰性建库打开失败时关闭句柄并保留内存 `bindingVersion`；表裁剪排除当前 `job.id` 与 `leverage.requestId`；WAL 与新增索引完全向后兼容，可正常停机退回 `v0.304.0` / `v0.303.1`（含未决杠杆时先按上文「逐腿带仓调整杠杆」步骤核清），退回 `v0.302.1` 沿用上文「故障与回滚」步骤。

## v0.345.2 开仓与历史核对修复（R3）

src/crossex 的 guards、pair-pricing、generic-exec 及配额入口在首腿前核实开仓所需汇率和美元额度，缺失则拒绝或暂停且零发单。保留只减平仓、成交后对冲复核、原单待核及 UID 锁。bybit-book 保留裸数字盘口精度。历史两处明细按实际场所、计价币和标的列示。不改变费率、策略阈值与订单协议。异常按 [执行器回退步骤](executor.md#v03452-回归修复范围r3) 核清后回退 v0.345.1。
