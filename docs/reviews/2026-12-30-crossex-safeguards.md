# CrossEx 持仓身份、成交核对与工作台时效审查

**2027-01-02 补记**　P1 逃逸缺陷 `CX-BOOK-CLOCK`。账户时效计入请求耗时后，盘口也把这段耗时当成长期时差。原有回归覆盖快照生成后的延迟，遗漏了生成前的慢读。见[盘口校时复现和修复](2027-01-02-crossex-book-clock.md)。

**2026-12-30 · R3 · 可重新预验，候选全量与正式 CI 另核**

首次 [Linux 预验](#第一次候选预验)失败后，已完成 7 笔增量修复和独立复核。功能提交 `74bcc6b320fabcdbbf43ff7d9a188f5475dfdab3` 的 P0、P1 均已闭环，类型检查、静态检查、页面构建通过。重新构建后，两个受影响的浏览器文件通过 20/20。

## 固定范围和审查方式

实施前的[原始 14 项约定](../crossex.md#预期行为与失败路径)与[首审后的增量约束](../crossex.md#首轮独立审查后的增量约束)覆盖下单、对冲、只减、旧账恢复和页面写入。原号核清、同 UID 单写、停发、登录和二次验证的限制均须保留。

| 范围 | 固定差异 | 独立审查状态 |
| --- | --- | --- |
| 首审 | 原差异 `549f4b71..903b153207adebe6cac6edaba4ddd4348e80105b`，移入交付基线后对应 `e8a9fafe..ec04a8cd3b6b14b1c210da87128e718553f7a403` | 6 个隔离会话中 5 个完成。持仓审查提交阶段意见后因平台中断未完成。首审有阻断。 |
| 第二轮 | `ec04a8cd..ad5d1b1f98b147ef941ce0a4f344e83b454d5030` | 8 个新会话中 7 路完成。金额组复现矛盾均价仍发出对冲单后会话结束，未作通过结论，另行独立重核。 |
| 第三轮 | `ad5d1b1f..7a3811ce4cf8c1d25046ef95fff09bb7403643c5`，17 笔，69 个文件 | 旧库交接及原预算问题通过专项复核。因仍有 P0/P1，按[审查标准第 6 节](../code-review.md#6-流程)暂停并独立核对方案，后批误停等问题转入下一阶段。 |
| 第四轮 | `7a3811ce..e8ab28252b1c52b63b9615aef0968e53a70a9344`，17 笔，45 个文件 | [专项复核](#第四轮独立复核)发现拒单、金额、KORU 和手动平衡四组问题。 |
| 第五轮 | `e8ab2825..e83525ca7167fa5a03e4b9cd88f43f50be5644ef`，10 笔，29 个文件 | [新增回归入口](#第五阶段的修复与回归入口)已登记。独立复核仍有阻断，转入第六阶段。 |
| 第六阶段首批 | `e83525ca..a205534f6027f7c7785686a0d6ae7053566d2561`，16 笔，34 个文件 | [增量复核与专项回放](#第六阶段首批修复与回归入口)分项登记，满成冲突、断线重连与批间配平仍有遗漏。 |
| 第七阶段首批 | `a205534f..f4ea2639e82559f0f3fd5de089966950ab75bdd2`，5 笔，16 个文件 | [专项复核](#第七阶段首批修复与回归入口)与联合回放分别记录。 |
| 第七阶段第二批 | `f4ea2639..c9687b62d1a4f6be6e78035ed1d270c767ea343b`，4 笔，11 个文件 | 复核重启、重连、分片成交、跨笔余仓与暂停后的迟到原单。 |
| 第七阶段第三批 | `c9687b62..cb4096a73c9dfb7134bb971506ba184e0c60e040`，4 笔，8 个文件 | [新增问题和复核结果](#第七阶段第二批与第三批修复)分列，两项首笔空腿问题和两处测试替身移交首个候选前的最后一批。 |
| 首个候选前的最后一批 | `cb4096a7..1f6f2aa05d2f9f2e6fa3f458a5369bca988b938d`，3 笔，6 个文件 | [独立增量复核](#首个候选前的最后一批修复与独立复核)通过，未新增阻断。 |
| 首次预验后 | `9ed1a970..74bcc6b320fabcdbbf43ff7d9a188f5475dfdab3`，7 笔，12 个文件 | [修复与增量复核](#首次预验后的修复与增量复核)覆盖 4 个失败单测分片、一键平衡和 PEPE 浏览器回放，以及拒绝提示。 |

交付基线为已确认签名的 `v0.430.4`（`e8a9fafebd9429069179262ec6aae07aeece3b43`）。`e8a9fafe..74bcc6b3` 共 127 笔、122 个文件，包括 42 个后端源文件、17 个前端源文件、60 个测试或替身文件、2 个模块文档和本审查记录。前两阶段 43 笔移入最新基线时，已按共同祖先逐字节核对[历史资金费](2026-12-30-crossex-settled-bills.md)和[普通 Maker 排位](2026-12-30-crossex-maker-queue.md)两次主线新增与本批重叠的 8 个文件。

- 文档为[模块约定](../crossex.md)和[模块索引](../module-index.md)。
- 首腿及账本类型涉及 [batch-first.ts](../../src/crossex/batch-first.ts)、[batch-terminal.ts](../../src/crossex/batch-terminal.ts)、[types.ts](../../src/crossex/types.ts)。
- 服务、持仓和页面回放涉及 [crossex-execution.test.ts](../../test/crossex-execution.test.ts)、[crossex-portfolio.test.ts](../../test/crossex-portfolio.test.ts)、[crossex-portfolio.test.mjs](../../web/browser/crossex-portfolio.test.mjs)。

## 原始问题与回归入口

原始 14 项包括 6 项 P0、3 项 P1 和 5 项 P2。每行列出问题、处理函数与对应顶层测试。P0、P1 的主用例另按[质量登记规则](../quality.md#审查记录与度量)保留完整标题。P2 在表中登记。

| 编号 | 风险与修复要求 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-POS-REPAIR | 同量不足以证明仍是原仓。按原批核对合约、持仓编号、创建时间和共享份额，缺证停发。 | [`verifyBatchPositions`](../../src/crossex/batch-positions.ts#L114) | [平仓残腿同量换号后重启不得只减新空仓或共享腿](../../test/crossex-portfolio.test.ts#L311)<br>[共享腿只减不碰其他组，补差新建空腿部分成交后重启只补剩余](../../test/crossex-portfolio.test.ts#L538) |
| P0 CX-POS-KORU | 关闭回补时，只减也要留存目标原仓。换仓后即使读回旧号也不能续发。 | [`requireKoruReduction`](../../src/crossex/koru-basis.ts#L457) | [关闭回补后重启也不得只减同量换号的空仓](../../test/crossex-ws-residual.test.ts#L140)<br>[确认只减目标已换仓后，迟到的原仓快照跨重启不能恢复自动发单](../../test/crossex-ws-residual.test.ts#L156) |
| P0 CX-POS-BALANCE | 旧式一键平衡从弹窗到服务临发都比对预览身份，绕过页面仍须拦截。 | [`legacyBalancePosition`](../../src/crossex/service-balance-position.ts#L37)<br>[`executeBalance`](../../web/src/crossex/order-commands.ts#L126) | [旧式一键平衡只减与补齐均拒绝预览后或临发前同量换仓](../../test/crossex-balance-identity.test.ts#L111)<br>[只减与补齐在弹窗前后均核验预览持仓身份](../../web/test/crossex-write-balance.test.mjs#L6)<br>[旧式一键平衡预览与确认期间同量换仓或丢失身份均不发单](../../web/browser/crossex-balance-position.test.mjs#L88) |
| P0 CX-FILL-AMOUNT | 原号逐笔去重后与已成量、均价和累计金额核对，满成、撤余及结清后矛盾均停发。 | [`tradeAmountConflict`](../../src/crossex/evidence-facts.ts#L148)<br>[`validateReport`](../../src/crossex/evidence.ts#L586) | [普通 Maker 满成逐笔与原号均价冲突时禁止发出 98 份对冲，重启保留原单](../../test/crossex-amount-hedge.test.ts#L567)<br>[普通时序部分撤余按已成数量核对逐笔，均价矛盾不发 49 份对冲](../../test/crossex-amount-hedge.test.ts#L575)<br>[首腿结清后迟到逐笔补齐才出现冲突，保留原账和争议且不发对冲](../../test/crossex-amount-hedge.test.ts#L587) |
| P0 CX-HEDGE-VETO | 同步拒绝前的无客户号候选与拒后原号成交均能否决再次开空，不能据此认领成交。 | [`checkKoruVeto`](../../src/crossex/koru-hedge-veto.ts#L101) | [KORU 同步拒单前的无客户号逐笔阻止换号再次开空](../../test/crossex-koru-veto.test.ts#L890)<br>[KORU 无早到候选时拒后迟到原号成交跨重启阻止补发](../../test/crossex-koru-veto.test.ts#L904)<br>[KORU 已拒原号的反证不覆盖另一笔在途，后者核清后恢复原争议](../../test/crossex-koru-veto.test.ts#L1120) |
| P0 CX-KORU-RETRY | 只减迟到核清或入账后核仓中断，沿用原号冷却和计次。配平再清本批补齐窗口。 | [`settleKoruRepair`](../../src/crossex/koru-settlement.ts#L12)<br>[`clearMatchedKoruRepair`](../../src/crossex/koru-settlement.ts#L127) | [只减回执丢失重启后须等满冷却再开仓，新批拒单仍先补齐](../../test/crossex-auto-resume.test.ts#L1775)<br>[KORU 只减入账后核仓中断，重启保留原号和冷却，核实配平后清理残腿](../../test/crossex-auto-resume.test.ts#L1814)<br>[KORU 相同进度连续只减等待 15 秒和 30 秒，第二笔人工核单与重启不能重置次数](../../test/crossex-auto-resume.test.ts#L1836) |
| P1 CX-SCHEDULER | 未绑定的旧配置不续权。连续两次等待均为 60 秒，账户读取和取价次数均为零。 | [`nextDelay`](../../src/crossex/service-scheduler.ts#L86) | [未绑定账户拒绝启用自动调仓，重启残留配置有界等待且允许关闭](../../test/crossex-setup.test.ts#L78) |
| P1 CX-HISTORY | 分别保留委托和成交总数。已报 105 条时，累计 100、103 或去重后不足均不完整，足 105 条才放行。 | [`applyPage`](../../src/crossex/service-history-pages.ts#L81) | [委托与成交分页沿用已报总数，缺头空页或短页不能误报完整](../../test/crossex-service-boundaries.test.ts#L56) |
| P1 CX-FRESHNESS | 账户时效计入 HTTP 等待。延迟返回、读竞争、切页和唤醒不能延长 6 秒截止时间。 | [`createReadClock`](../../web/src/crossex/crossex-display.ts#L91)<br>[`accountWindow`](../../web/src/crossex/crossex-display.ts#L111) | [请求耗时和服务端年龄各计一次，回拨、休眠与连续竞争不重置截止时间](../../web/test/crossex-portfolio.test.mjs#L604)<br>[账户读数延迟 6650 毫秒返回时仍需关注，下次读取在途不续期，1280 / 390](../../web/browser/crossex-pairs.test.mjs#L197)<br>[账户剩余时效到点即禁用预览，切历史、唤醒和迟到旧账户不能续期](../../web/browser/crossex-portfolio-confirm.test.mjs#L159) |
| P2 CX-RESUME-VIEW | 已手动恢复的普通 Maker 和 RPI 只有本单、同户、有效活单且零成交时显示在途。 | [`routineMaker`](../../web/src/crossex/crossex-display.ts#L216) | [手动恢复后普通 Maker 与 RPI 的本单活单显示在途，缺失活单仍警示，1280 / 390](../../web/browser/crossex-pairs.test.mjs#L243)<br>[仅同户同批且活单与零成交均核实的恢复提示可收起](../../web/test/crossex-portfolio.test.mjs#L638) |
| P2 CX-REBALANCE-RECEIPT | 以本次请求、组合和已核实的订单签发回执。未知、部分成交与待核仓提示不允许按成功关闭。 | [`recordRebalance`](../../src/crossex/service-command.ts#L103)<br>[`canDismissReceipt`](../../web/src/crossex/crossex-display.ts#L40) | [零成、部分、原号不符、待核仓、偏离与续片拒绝均不签发成功回执](../../test/crossex-rebalance-receipt.test.ts#L149)<br>[一键调仓仅完整核仓后允许关闭，零成与部分成交保留警示](../../web/browser/crossex-recovery-receipt.test.mjs#L7) |
| P2 CX-RECOVERED | 找回旧号只更新原回执，当前提交才可清理对应草稿。 | [`saveRebalanceConfig`](../../web/src/crossex/risk-commands.ts#L53)<br>[`leverage`](../../web/src/crossex/risk-commands.ts#L104) | [只有本次提交可清除调仓与杠杆草稿，旧号、取消和作用域失效均保留](../../web/test/crossex-write-drafts.test.mjs#L19)<br>[调仓规则找回旧号保留新草稿，保存期间的后续编辑也不覆盖](../../web/browser/crossex-recovery-drafts.test.mjs#L40)<br>[杠杆核实旧号后重开设置仍保留新合约与倍数，本次提交才清空](../../web/browser/crossex-recovery-drafts.test.mjs#L403) |
| P2 CX-LEV-UNIT | 结清单腿杠杆时显示实际合约单位，股票仍显示股。 | [`settleLeverage`](../../web/src/crossex/risk-commands.ts#L156) | [单腿杠杆结清确认按合约原始单位展示 PEPE、1000PEPE 与股票实仓](../../web/test/crossex-write-drafts.test.mjs#L30)<br>[账户面板与未决确认按实际合约展示股票和 PEPE 数量，1280 / 390](../../web/browser/crossex-recovery-drafts.test.mjs#L438) |
| P2 CX-GUARD-TEST | 把临发确定未送出和结果未知分开。模拟端收单为零，分别检查预扣释放与保留原号。 | [`firstSubmission`](../../src/crossex/batch-first.ts#L25) | [首腿意图落盘后临发盘口失效，WS 和 REST 明确未发时暂停并释放本批预扣](../../test/crossex-refactor-replay.test.ts#L463)<br>[首腿意图落盘后临发盘口失效，模拟交易所收单为零，重启仍能核对原号](../../test/crossex-refactor-replay.test.ts#L545) |

## 第二阶段的修复与回归入口

以下 30 项包括 16 项 P0、7 项 P1 和 7 项 P2。升级时发现的交接问题列入第三阶段。

### P0 资金与持仓

| 编号 | 风险与修复要求 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-POS-FILL-TIME | 撤余终态晚于成交，不能用终态时间追认新仓。逐笔可收紧建仓上限，缺数量不能推定已成交。 | [`recordOpeningTime`](../../src/crossex/batch-positions.ts#L77)<br>[`createdAfterFill`](../../src/crossex/batch-positions.ts#L94) | [完整逐笔早于新仓即拒绝首轮及重启后补单，不能以撤余时间追认](../../test/crossex-refactor-replay.test.ts#L345)<br>[新开首腿首次核仓失败或创建时间晚于成交不得追认](../../test/crossex-portfolio.test.ts#L490) |
| P0 CX-POS-REVOKE | 撤权不能跳过首轮核仓。仍可对已成交的原仓及时减险，换号后停止。 | [`hedgeSubmission`](../../src/crossex/batch-hedge.ts#L129)<br>[`verifyBatchPositions`](../../src/crossex/batch-positions.ts#L114) | [暂停或停止后只对原持仓及时减险，同量换号不得发送首轮只减单](../../test/crossex-refactor-replay.test.ts#L375) |
| P0 CX-POS-EPOCH | 同户按合约记录换仓。并发读到新号后，旧快照不能恢复授权，其他合约变化互不影响。 | [`observePositions`](../../src/crossex/portfolio-risk.ts#L65)<br>[`positionSeen`](../../src/crossex/portfolio-risk.ts#L49) | [并发读到共享腿换号后旧快照不得批准首轮或修复，对其他合约换号不误拦](../../test/crossex-portfolio.test.ts#L418)<br>[全平后合法新开只认首次仓号，核仓先见异号再读回原号不得增空](../../test/crossex-portfolio.test.ts#L446)<br>[同户逐合约保留持仓换号代次，首次观察、同仓增减和归零不换代](../../test/crossex-position-epoch.test.ts#L114) |
| P0 CX-VETO-READ | 挂单原始页上的原号反证即使只出现一次也须保留，覆盖重读、手动续等和重启。 | [`koruVetoWatch`](../../src/crossex/evidence.ts#L144)<br>[`readKoruAccount`](../../src/crossex/auto-resume-koru-audit.ts#L122) | [对冲与补齐重读挂单列表时保留仅出现一次的原号成交反证](../../test/crossex-koru-veto.test.ts#L596)<br>[KORU 手动继续等价差确认时一次原号挂单须停发，无反证仍可续等](../../test/crossex-koru-veto-balance.test.ts#L135)<br>[KORU 用户选择继续等价差后重启，恢复读取一次原号挂单仍须停发](../../test/crossex-koru-veto.test.ts#L730) |
| P0 CX-VETO-ZERO | 已回号并按零成交入账后保留原号。迟到成交停止补发，不能重复结算，原样回声不误拦。 | [`rememberKoruRefusal`](../../src/crossex/koru-hedge-veto.ts#L46)<br>[`applyFokTerminalDraft`](../../src/crossex/execution.ts#L147) | [回号后已核零的拒单收到迟到成交不得换号补发或重复入账](../../test/crossex-koru-veto.test.ts#L671)<br>[KORU 已核零的原样回声和其他合约同号成交不妨碍正常补齐](../../test/crossex-koru-veto.test.ts#L743) |
| P0 CX-VETO-UID | 同 UID 换凭据、重启或另有在途都不能清除旧争议。旧账缺原号索引或候选 UID 为空时不能放行。 | [`checkKoruVeto`](../../src/crossex/koru-hedge-veto.ts#L101)<br>[`markRestart`](../../src/crossex/execution.ts#L89) | [同一 UID 换凭据并重启后仍能按旧拒单号否决重复卖出](../../test/crossex-koru-veto-balance.test.ts#L159)<br>[KORU 旧账本仅有拒单或补齐次数，丢失原号索引时重启不得按旧仓恢复](../../test/crossex-koru-veto.test.ts#L810)<br>[KORU 同合约无客户号候选的空白 UID 不能证明属于别户](../../test/crossex-koru-veto.test.ts#L880)<br>[KORU 同户换凭据不能抹去另一张在途单遮住的旧拒单争议](../../test/crossex-koru-veto.test.ts#L846) |
| P0 CX-VETO-REDUCE | 将拒单反证覆盖到手动和自动只减、平仓补齐及买开回补，拒绝不能单独证明未受理。 | [`isKoruRepair`](../../src/crossex/koru-hedge-veto.ts#L18)<br>[`executeAcceptedBalance`](../../src/crossex/execution.ts#L1245) | [手动只减和平仓补齐均保留早到候选及拒后迟到原号](../../test/crossex-koru-veto-balance.test.ts#L208)<br>[KORU 平仓只减和买开回补在 HTTP 422 前收到无客户号成交，重启不再自动发单](../../test/crossex-koru-veto.test.ts#L610)<br>[KORU 开仓补齐连续失败转自动只减，拒前候选和拒后迟到均阻止再次卖出 Gate](../../test/crossex-koru-veto.test.ts#L645) |
| P0 CX-AMOUNT-ORDER | 先到的累计金额与分次到达的同号逐笔跨结清保留，补齐后矛盾则停止补差。 | [`retainFillEvidence`](../../src/crossex/batch-budget.ts#L80)<br>[`settledReport`](../../src/crossex/evidence-facts.ts#L169) | [核清前后先报的累计金额须与迟到末笔核对，真实冲突不得补发对冲](../../test/crossex-amount-hedge.test.ts#L480)<br>[同一成交号数量和价格分开跨结清回报，补齐后才否决矛盾均价](../../test/crossex-amount-hedge.test.ts#L507)<br>[核清前后已报金额跨重启保留，末笔补齐后只允许无争议的补差](../../test/crossex-amount-hedge.test.ts#L532) |
| P0 CX-AMOUNT-KORU | Gate 首腿结清前保留完整证据，预估、正式报价和临发重查。快速 Maker 与 IOC 也按原号核对。 | [`applyFokTerminalDraft`](../../src/crossex/execution.ts#L147)<br>[`requireGateAmountClear`](../../src/crossex/execution.ts#L957) | [Gate 核清后才补齐逐笔，冲突阻止临发且重启不再恢复](../../test/crossex-amount-koru.test.ts#L336)<br>[快速 Maker 满成或活单增量与逐笔均价冲突时不能确认成交或发出 IOC](../../test/crossex-amount-koru.test.ts#L398)<br>[快速对冲自身的逐笔冲突保留 IOC 原号，一致时只入账一次](../../test/crossex-amount-koru.test.ts#L422) |
| P0 CX-AMOUNT-FLOOR | 逐笔未齐也要核对已知金额下限。超过可解释上限时拦截，合法均价和金额舍入仍可通过。 | [`tradeAmountConflict`](../../src/crossex/evidence-facts.ts#L148) | [已见逐笔金额超出终态可解释上限，不得按偏低均价发出 98 份对冲](../../test/crossex-amount-hedge.test.ts#L521)<br>[缺价及缺量只核已知金额下限，允许均价与金额各自的合法截断](../../test/crossex-evidence-facts.test.ts#L257) |
| P0 CX-KORU-GUARD | 取价到意图落盘后的临发窗口核对分仓、全户共享总量及换号记录。数量暂时不齐只阻止当次发送。 | [`koruDispatchGuard`](../../src/crossex/koru-basis.ts#L378)<br>[`executeHedgeTick`](../../src/crossex/execution.ts#L962) | [对冲和补空意图落盘后复核全户，换号撤权，数量不同只阻止当次发送](../../test/crossex-auto-resume.test.ts#L2011)<br>[只减、回补和补空取价时全户已换仓，读回原号和重启也不能放行](../../test/crossex-ws-residual.test.ts#L1440)<br>[KORU 临发按全户核实共享腿总量，其他合约换号不撤销本批授权](../../test/crossex-auto-resume.test.ts#L2119) |
| P0 CX-KORU-BOTH | 本批续补及配平后进入新批前复核多空两腿。原仓缺证或换号停止续跑，归零后真实新开可通过。 | [`requireKoruHedge`](../../src/crossex/koru-basis.ts#L446)<br>[`checkKoruResidualIdentity`](../../src/crossex/koru-basis.ts#L427) | [分批增仓后重启核对已有空腿，换号或多仓缺证均不得补空](../../test/crossex-ws-residual.test.ts#L1141)<br>[双 FOK 对冲零成后续发须核对原多仓和原空仓，换号停发且重启不重新授权](../../test/crossex-auto-resume.test.ts#L1941)<br>[平仓只减入账后剩余空仓已换号，即使配平也不得继续下一批](../../test/crossex-auto-resume.test.ts#L1969)<br>[双 FOK 正常归零后新仓使用新编号，首读与次批加仓都不误撤权](../../test/crossex-auto-resume.test.ts#L2103) |
| P0 CX-RETRY-PROGRESS | 按核清后的净进度和缺口切换预算，同进度只减最多三次，反复重启不重置次数。 | [`beginRecoveryCheck`](../../src/crossex/batch-budget.ts#L181)<br>[`runAutoResume`](../../src/crossex/auto-resume.ts#L139) | [开仓 IOC 同步和重启后核清的零头均计入同进度三次只减，第二次等满 30 秒](../../test/crossex-auto-resume.test.ts#L1400)<br>[迟到核清后按新缺口补齐，同一缺口只减核零和反复重启保留尝试窗口](../../test/crossex-auto-resume.test.ts#L1441) |
| P0 CX-RETRY-LEGACY | 旧版在途只减先按原号核清。已入账但核仓中断时也检查预扣和批次，缺证转人工并撤销续开。 | [`holdUnprovenRepair`](../../src/crossex/koru-settlement.ts#L40)<br>[`clearMatchedKoruRepair`](../../src/crossex/koru-settlement.ts#L127) | [旧版或错批只减先核清原号，缺少预扣依据后撤销续开并交人工](../../test/crossex-auto-resume.test.ts#L1556)<br>[旧版只减已入账但核仓中断，重启核实配平后也不能绕过缺证保护](../../test/crossex-auto-resume.test.ts#L1591) |
| P0 CX-BALANCE-STALE | 账户一返回就记录持仓代次。其他会话已见换仓时，即使旧仓号回流也不能确认一键平衡。 | [`balancePosition`](../../src/crossex/service-previews.ts#L54)<br>[`legacyBalancePosition`](../../src/crossex/service-balance-position.ts#L37) | [其他会话已观察换仓，回读原持仓号不能恢复只减或补齐授权](../../test/crossex-balance-identity.test.ts#L174)<br>[其他组合观察的通用腿换仓只影响该合约，平衡临发复核扣除其他组归属和预留](../../test/crossex-position-epoch.test.ts#L143) |
| P0 CX-PREVIEW-GUARD | 临发按最新挂单、目标杠杆和可用保证金重算补齐风险。只减保留独立减险路径。 | [`legacyBalance`](../../src/crossex/service-balance.ts#L154)<br>[`guardDispatch`](../../src/crossex/service-balance.ts#L231) | [平衡临发按新挂单、目标杠杆和可用保证金复核，缺保证金仍可只减](../../test/crossex-balance-identity.test.ts#L252) |

### P1 时序与恢复

| 编号 | 风险与修复要求 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P1 CX-POS-SKEW | 只对有完整逐笔证明的合法 1 毫秒撤余时差使用末笔时钟，建仓仍不能晚于成交。 | [`recordOpeningTime`](../../src/crossex/batch-positions.ts#L77)<br>[`partialCancelMatchesTrades`](../../src/crossex/evidence-facts.ts#L250) | [可信撤余查单早逐笔一毫秒仍可核实新仓，超过逐笔则拒绝](../../test/crossex-refactor-replay.test.ts#L365)<br>[部分撤单时差 1 毫秒还须核实每段量价，迟到新编号、改价或遗漏证明均不能放行](../../test/crossex-evidence-facts.test.ts#L197) |
| P1 CX-VETO-LOCAL | 临发已明确拦截时，新号不能认领无客户号候选，也不能覆盖旧拒单争议。 | [`hedgeDispatch`](../../src/crossex/execution.ts#L246)<br>[`executeAcceptedBalance`](../../src/crossex/execution.ts#L1245) | [临发已明确拦截的新号不能因无客户号候选遮住旧拒单争议](../../test/crossex-koru-veto.test.ts#L697)<br>[KORU 本地未发仅消耗一次补齐检查，重启不误判为遗失交易所拒单](../../test/crossex-koru-veto.test.ts#L712) |
| P1 CX-KORU-WAIT | 双 FOK 等待价差和 Maker、RPI 撤零续挂保留原仓依据，刷新风险读数时不丢原始仓位。 | [`captureKoruFill`](../../src/crossex/koru-basis.ts#L257)<br>[`makerRiskView`](../../src/crossex/maker-state.ts#L62) | [双 FOK 空仓首成交等价差时保存原仓，换仓不得补空，同仓可只减](../../test/crossex-auto-resume.test.ts#L1914)<br>[Maker 和 RPI 撤零续挂保留双腿身份，同仓只减，重启换仓禁止补空](../../test/crossex-ws-residual.test.ts#L1168) |
| P1 CX-RETRY-LATE-ZERO | 补空同步核零和迟到核零只按该原号计一次。连续三次后转只减。 | [`settleKoruRepair`](../../src/crossex/koru-settlement.ts#L12)<br>[`recordKoruRejection`](../../src/crossex/auto-resume-koru.ts#L86) | [自动补空同步或跨重启核零均按原号计一次，连续三次后只减](../../test/crossex-auto-resume.test.ts#L1485)<br>[KORU 只按预扣原号结算，核零退一次，人工平衡与最小量零头不触发冷却](../../test/crossex-evidence-koru.test.ts#L89) |
| P1 CX-PREVIEW-ORDER | 同会话只允许最新平衡预览落地，旧请求晚返回不得覆盖，其他会话独立。 | [`saveBalance`](../../src/crossex/service-previews.ts#L58) | [同会话旧平衡预览晚返回不能顶掉新预览，其他会话互不覆盖](../../test/crossex-balance-identity.test.ts#L228) |
| P1 CX-BALANCE-COMPLETE | 首次核仓、延迟重读、人工核对与重启均要求持仓和挂单列表完整。 | [`readKoruSettlement`](../../src/crossex/execution.ts#L341)<br>[`verifyReconcile`](../../src/crossex/execution.ts#L355) | [一键平衡成交后首次、延迟、人工和重启核仓均拒绝截断的持仓或挂单](../../test/crossex-balance-identity.test.ts#L283) |
| P1 CX-FRESH-CONFIRM | 确认返回、新号存妥、二次验证后按原号重放前都要重查时效。只撤未发新号，已发待核与停发命令保留。 | [`submitDomainTrade`](../../web/src/domain-trade-requests.ts#L216)<br>[`api`](../../web/src/api.ts#L56) | [二次验证通过时账户已过期不得重放，现场新鲜才沿用原号启动，1280 / 390](../../web/browser/crossex-portfolio-confirm.test.mjs#L90)<br>[开仓确认或新号保存时账户过期均不提交，刷新后可正常启动，1280 / 390](../../web/browser/crossex-portfolio-confirm.test.mjs#L44)<br>[新号保存后拒发仅撤本次新号，原号仍可查，已发结果未知继续待核](../../web/test/crossex-confirm.test.mjs#L78)<br>[账户在停发确认时过期仍可暂停、停止和全部急停](../../web/browser/crossex-portfolio-confirm.test.mjs#L133) |

### P2 测试与提示

| 编号 | 风险与修复要求 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P2 CX-AMOUNT-FIXTURE | 金额对照提供真实分腿身份，逐笔时钟与建仓时间一致。只有版本摘要仍不放行。 | [`verifyBatchPositions`](../../src/crossex/batch-positions.ts#L114) | [补差须核实真实持仓身份，仅有版本摘要不允许发单](../../test/crossex-amount-hedge.test.ts#L497)<br>[核清前后已报金额跨重启保留，末笔补齐后只允许无争议的补差](../../test/crossex-amount-hedge.test.ts#L532) |
| P2 缩量撤权后人工核查 | 缩量子单存在成交冲突且自动授权已撤时，改走人工核对，断言原号保留、未计对冲且没有追加订单。 | [`reconcileGenericPending`](../../src/crossex/batch-settlement.ts#L256) | [缩量子单普通撤单结算等待别组历史，零成或部成低于累计、去重逐笔均保留原号](../../test/crossex-portfolio-adl.test.ts#L1076) |
| P2 CX-GUARD-TRANSPORT | WS 与 REST 均回放模拟交易所收单后断线。持续查无时保留 606 美元预扣和原号，重启不重发。 | [`firstSubmission`](../../src/crossex/batch-first.ts#L25) | [WS 和 REST 首腿收单后断线且持续查无，保留 606 美元预扣，重启只查原号不重发](../../test/crossex-refactor-replay.test.ts#L502)<br>[首腿临发盘口仍有效，WS 和 REST 均在意图落盘后收单并只对冲实际成交量](../../test/crossex-refactor-replay.test.ts#L489) |
| P2 CX-RETRY-TINY | 低于补齐最小量的零头只减未成交不累计为补齐失败，后续成交不额外触发重开冷却。 | [`createKoruRecovery`](../../src/crossex/auto-resume-koru.ts#L116)<br>[`settleKoruReduction`](../../src/crossex/koru-settlement.ts#L50) | [零头只减连续四次未成交也不算补齐失败，第五次成交不加重开冷却](../../test/crossex-auto-resume.test.ts#L1349) |
| P2 CX-DRAFT-RETURN | 保存途中改回服务器旧值也视作用户编辑。草稿按组合保留，换绑定或登录会话时清除。 | [`CrossExRebalanceCard`](../../web/src/crossex/CrossExRebalanceCard.tsx#L42) | [调仓规则丢回执后填回原值，刷新和旧号恢复保留草稿直到本次保存](../../web/browser/crossex-recovery-drafts.test.mjs#L155)<br>[保存途中填回原值也保留，主动载入后继续跟随服务端](../../web/browser/crossex-recovery-drafts.test.mjs#L201)<br>[原值草稿只在同一组合恢复，切换绑定或登录会话均清除](../../web/browser/crossex-recovery-drafts.test.mjs#L238) |
| P2 CX-RECEIPT-BOTH | 调仓逐片确认两腿原仓，只有实际核仓通过才签发可关闭的成功回执。 | [`verifiedSlicePositions`](../../src/crossex/rebalance.ts#L1287) | [手动调仓核仓须核对两腿原仓身份，零仓新开和正常分片可确认](../../test/crossex-rebalance-receipt.test.ts#L127)<br>[本次各切片按原号全成且核仓对齐才签发成功回执，重启不重发](../../test/crossex-rebalance-receipt.test.ts#L140) |
| P2 CX-ADL-NOTICE | 计价改变导致自动只减撤权后，原组合保留重新授权提示。核实保护恢复或持仓退出后清除。 | [`useReceipts`](../../web/src/crossex/use-crossex-session.ts#L20) | [计价变更的重新授权警示随原组合保留，重新开启保护后清除](../../web/browser/crossex-recovery-drafts.test.mjs#L345)<br>[更换账户绑定或登录会话均不沿用原组合的重新授权警示](../../web/browser/crossex-recovery-drafts.test.mjs#L383) |

## 第三阶段的修复与回归入口

以下 23 项包含 15 项 P0 和 8 项 P1。

| 编号 | 本次处理与验收条件 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-POS-INITIAL | 取价前开始观察首腿，旧快照不得让换仓后的委托进入发送队列。 | [`watchFirstPositions`](../../src/crossex/batch-positions.ts#L45) | [首腿取价前锁定目标腿，迟到旧快照不能批准同量换仓后的首单](../../test/crossex-portfolio.test.ts#L327)<br>[首腿意图落盘后空腿曾出现持仓，WS 和 REST 临发都撤权并释放预扣](../../test/crossex-refactor-replay.test.ts#L431) |
| P0 CX-POS-PARTIAL | 共享腿只返回编号或创建时间时，已知字段的变化仍能否决首轮只减和重启补差。 | [`observePositions`](../../src/crossex/portfolio-risk.ts#L65) | [共享腿异号缺建仓时间或时间变化缺编号，旧读数不能授权首轮只减](../../test/crossex-portfolio.test.ts#L424)<br>[重启补差保留共享腿单字段反证，其他合约缺字段不误拦](../../test/crossex-portfolio.test.ts#L428) |
| P0 CX-KORU-GUARD-PLAN | 计划首腿、续挂及 IOC 临发核对原仓，不依赖自动恢复授权。 | [`koruDispatchGuard`](../../src/crossex/koru-basis.ts#L378) | [首腿、双 FOK 对冲与挂单 IOC 临发遇换号均停发，独立于自动续跑](../../test/crossex-koru-lifecycle.test.ts#L57) |
| P0 CX-KORU-GUARD-NEXT | 上一批已配平，下一批仍须核对原仓和更新时间。 | [`checkKoruResidualIdentity`](../../src/crossex/koru-basis.ts#L427) | [首批配平后先验原仓和更新时间，换号或缺证不得平下一批](../../test/crossex-koru-lifecycle.test.ts#L155) |
| P0 CX-KORU-WAIT-FIRST | 首次核仓等待期间发生换号，不能只凭最后一次读数追认。 | [`captureInitial`](../../src/crossex/koru-basis.ts#L237) | [空仓首成交等待核仓时换号，不得按最后读数重新建立原仓依据](../../test/crossex-koru-lifecycle.test.ts#L174)<br>[待核首腿重启只在原号成交与首仓时间相符时恢复，不得凭重启现场追认新仓](../../test/crossex-koru-lifecycle.test.ts#L418) |
| P0 CX-KORU-BOTH-PARTIAL | 空腿部分成交后，重启只能对已核实的原仓补余量。 | [`captureKoruFill`](../../src/crossex/koru-basis.ts#L257) | [空仓起开后部分空腿已经成交，重启换号不得再卖，原仓只补余量](../../test/crossex-koru-lifecycle.test.ts#L826) |
| P0 CX-KORU-GUARD-RESTORE | 只减时 Gate 换号，撤销买开回补授权。重启后仍不得回补，只允许减掉已核实的原空腿。 | [`revokeGate`](../../src/crossex/koru-basis.ts#L348) | [只减取价或排队时 Gate 换号永久撤销回补，重启只可减原空腿](../../test/crossex-koru-lifecycle.test.ts#L104) |
| P1 CX-KORU-WAIT-QUOTE | 首次可信核仓即留证。随后行情刷新失败或过期不能抹掉原仓依据。 | [`waitOwned`](../../src/crossex/execution.ts#L915) | [第五次核仓成功即保存首仓，随后刷新盘口失败或过期可按原仓恢复](../../test/crossex-koru-lifecycle.test.ts#L381) |
| P0 CX-VETO-PENDING | 报价失败或预览被替换时，未完成的账户读仍可能带回原号反证。 | [`accountWithKoruVeto`](../../src/crossex/evidence.ts#L165) | [被替换的预览或提前失败的行情仍须等账户反证返回才允许补发](../../test/crossex-koru-veto-reads.test.ts#L358) |
| P0 CX-VETO-CREDENTIAL | 同户换凭据失败时保留原号成交反证，异户对照不得误拦。 | [同户换凭据](../../src/crossex/service.ts#L872) | [同户换凭据核验失败也须保留原号成交，异户和空页可正常重试](../../test/crossex-koru-veto-reads.test.ts#L395) |
| P0 CX-VETO-BEFOREID | 回号前见到错客户号候选，受理号匹配时阻断核零。候选本身不能证明成交。 | [`checkKoruVeto`](../../src/crossex/koru-hedge-veto.ts#L101) | [回号前同户同合约错客户号成交须在受理号一致时拦截核零](../../test/crossex-koru-veto.test.ts#L190) |
| P0 CX-VETO-LEGACY-MANUAL | 旧手动核零记录缺反证索引时停止补发，仍保留合规的全平交接路径。 | [`hasUnindexedKoruZero`](../../src/crossex/koru-hedge-veto.ts#L23) | [旧库手动补齐或只减核零后丢失索引须停止补发并允许全平交接](../../test/crossex-koru-veto-reads.test.ts#L472) |
| P1 CX-VETO-DECIMAL | 合法小数零可视为核零回声，缺失或损坏的累计量不能由末笔零替代。 | [`checkKoruVeto`](../../src/crossex/koru-hedge-veto.ts#L101) | [查单与历史的等值小数零回声不阻止合法补齐](../../test/crossex-koru-veto.test.ts#L462) |
| P0 CX-AMOUNT-AVG | 同号同量先后报均价 `9.97`、`10` 且省略累计金额，原回放仍发出 `SELL 10@9.971`。冲突须停发，正常增量和合法舍入可结清。 | [`conflictingAverages`](../../src/crossex/evidence-facts.ts#L43) | [Gate 临发前同号终态均价冲突，省略累计金额也不按 9.971 卖出](../../test/crossex-amount-koru.test.ts#L264)<br>[普通部分撤余同量均价冲突不对冲，正常增量和舍入仍按原号结清](../../test/crossex-amount-hedge.test.ts#L432)<br>[快速 Maker 同量均价矛盾时禁止发 IOC，成交递增时按实际数量对冲](../../test/crossex-amount-koru.test.ts#L375) |
| P0 CX-BALANCE-FLAT | 空腿曾建仓或原仓曾归零，旧快照不能恢复预览授权。 | [`balanceEpochs`](../../src/crossex/service-balance-position.ts#L13) | [空腿曾建仓或原仓曾归零，迟到旧读数不能恢复补齐和只减授权](../../test/crossex-balance-settlement.test.ts#L202) |
| P0 CX-BALANCE-SAME-TIME | 同毫秒按请求起点区分新旧，旧请求不能覆盖较新风险和归零证据。 | [`laterAccount`](../../src/crossex/portfolio-risk.ts#L109) | [同毫秒旧请求晚到不能覆盖较新挂单、杠杆、保证金和归零证据](../../test/crossex-balance-settlement.test.ts#L232) |
| P1 CX-BALANCE-LEGACY-COMPLETE | Maker B 旧式平衡在人工或重启核仓时也必须拒绝截断列表。 | [`readKoruSettlement`](../../src/crossex/execution.ts#L341) | [B 腿挂单任务的旧式平衡人工和重启核仓均拒绝截断列表](../../test/crossex-balance-settlement.test.ts#L269) |
| P1 CX-BALANCE-AFTER | 成交后核两腿。包括非交易腿在内，原仓换号或缺证时保留原号待核。 | [`verifyManualBalance`](../../src/crossex/service-balance-position.ts#L283) | [手动平衡成交后原仓换号或丢失身份，首次、人工和重启核仓均保留原号](../../test/crossex-balance-settlement.test.ts#L296) |
| P0 CX-RETRY-BOOKED | 旧库的累计只减量和次数不能替代本批预扣、原号与冷却时间。 | [`koruRepairBudgetIssue`](../../src/crossex/koru-settlement.ts#L98) | [旧版只减已入账仍有累计量和次数，错批或缺预扣不能在核仓后续开](../../test/crossex-auto-resume.test.ts#L2148)<br>[核满冷却或人工重新确认后，首腿发出前重启仍可使用有效授权](../../test/crossex-auto-resume.test.ts#L2259) |
| P1 CX-RETRY-LEGACY-ZERO | 旧版自动补空缺原号计次标记时只核原单，第三次核零后不得再次卖开。 | [`settleKoruRepair`](../../src/crossex/koru-settlement.ts#L12) | [旧版第三笔自动补空未标记原号，重启仅查原号，核零后不再卖开](../../test/crossex-auto-resume.test.ts#L2178) |
| P1 CX-DRAFT-STALE | 另一端改动规则后，本地改回原值仍保留草稿并提示更新，避免误判授权。 | [`updateDraft`](../../web/src/crossex/CrossExRebalanceCard.tsx#L143) | [编辑期间另一端更新调仓规则，填回旧值仍保留草稿和更新提示](../../web/browser/crossex-recovery-drafts.test.mjs#L85) |
| P1 CX-FRESH-REVOKE | 到期重绘后仍可撤销同组同代授权。不能启用新规则、夹带草稿或以核单解除停发。 | [`canReplay`](../../web/src/crossex/use-crossex-session.ts#L192) | [停用确认期间账户到期重绘仍能撤销 ADL 和自动调仓，过期不能重新开启](../../web/browser/crossex-revoke.test.mjs#L52)<br>[二次验证后只允许同一授权代次的过期撤权按原号重放](../../web/browser/crossex-revoke.test.mjs#L154)<br>[过期只能按原号查询回执，不能通过结清待核调仓解除停发](../../web/browser/crossex-revoke.test.mjs#L104) |
| P1 CX-FLAT-HANDOFF | 旧版只减已核清且确已全平时，允许显式双读交接，只终止原计划。 | [`canHandoffFlatKoru`](../../src/crossex/portfolio-handoff.ts#L117) | [旧版只减原号核清且本账已平，重启只停发，显式双读交接才终止](../../test/crossex-auto-resume.test.ts#L1649)<br>[未等满、同户私读在途、异户、滞后或不完整账户、挂单、非平和版本变化都保留待核](../../test/crossex-auto-resume.test.ts#L1702)<br>[已平旧批次逐组交接，普通空仓无入口，版本变化作废，二次验证后按原号提交，1280 / 390](../../web/browser/crossex-portfolio-confirm.test.mjs#L309) |

### 旧库交接复核

P1 CX-FLAT-HANDOFF 的独立复审范围是 `ad5d1b1f..0d2cf8f0`，集成后的 `713c646a` 与被审提交的文件树相同。旧版缺少拒单索引，自动只减虽已全成入账且账面已平，原批次仍占用账户。修复后，[页面](../../web/src/crossex/portfolio-form.ts#L77)只允许申请本组交接。[服务](../../src/crossex/portfolio-handoff.ts#L243)核对原单执行记录，任务停稳满 10 秒后，间隔至少 3 秒两次核实全户无仓、无挂单。仅终止目标计划，保留成交与核对记录。

- D1–D7 独立复核通过正常 2/2、反例 24/24、[页面门禁](../../web/test/crossex-portfolio.test.mjs#L320) 3/3 和解析器正常 1/1、异常 9/9。1280 和 390 宽度的[交接回放](../../web/browser/crossex-portfolio-confirm.test.mjs#L309)包含 403 二次验证与原号提交。
- 原 `v0.430.2` 的 `br`、`brpost` 两份已平只减库各 8 个反例均拒绝，覆盖版本变化、挂单、列表截断与迟到持仓。正常双读交接后重启，观察 90 秒无续单。

## 第四阶段的修复与回归入口

第三轮暂停后对齐了三项要求。每次从空仓转为非空仓，保留首次读数。私有读取从发起时登记，收到原始页时再按原号检查反证。冲突候选只能否决，不能认领成交或恢复授权。以下 22 项包含 14 项 P0、6 项 P1 和 2 项 P2，记录已提交的处理及回归入口。

| 编号 | 拦截条件和正常对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-POS-SEGMENT | 通用组合归零重开以第一份非空读数为准。首读缺证或已换号，后续读数不能补授。 | [`verifyBatchPositions`](../../src/crossex/batch-positions.ts#L114) | [全平后首个非空仍为旧仓号，后续换仓不得对冲或重启补单](../../test/crossex-refactor-replay.test.ts#L233)<br>[直接新开或合法沿用旧号均可对冲，首报不全、换号、丢字段或再次过零则停发](../../test/crossex-refactor-replay.test.ts#L251)<br>[全平后逐合约固定首个非空回报，后报不得改写起点或补造完整证据](../../test/crossex-position-epoch.test.ts#L28) |
| P0 CX-KORU-SEGMENT | KORU 按合约逐腿固定首个非空仓号，先见复用旧号再换号时不得续发。 | [`positionIssue`](../../src/crossex/koru-basis.ts#L361) | [全平重开逐腿固定首次非空回报，首见旧号后换仓或补证不得放行](../../test/crossex-koru-lifecycle.test.ts#L313) |
| P0 CX-KORU-PRIVATE | 私有推送触发的 IOC 临发也要核对新到全户反证，原仓不增加重复查询。 | [`guardHedge`](../../src/crossex/rpi.ts#L1903) | [私有快路 IOC 临发核对全户换号及数量反证，原仓不增加查仓](../../test/crossex-koru-lifecycle.test.ts#L197) |
| P0 CX-VETO-PREVIEW-EARLY | 首次拒单前已发起的旧预览也可能返回原号反证，读取结束前不得盲目补发。 | [`accountWithKoruVeto`](../../src/crossex/evidence.ts#L165) | [首次拒单前启动的旧预览在返回前后都能阻止重复补空](../../test/crossex-koru-veto-reads.test.ts#L165) |
| P0 CX-VETO-RAW | 受理号返回前遇错客户号，保留原始成交线索。受理号吻合可否决核零，不能据此入账。 | [`conflictObservation`](../../src/crossex/client.ts#L1604) | [回号前错客户号委托的原始成交线索按受理号否决核零](../../test/crossex-koru-veto.test.ts#L384) |
| P0 CX-VETO-DECIMAL-INVALID | 累计量写作小数零也须核查其他执行字段，异常数据不能当成无争议核零。 | [`koruZeroExecution`](../../src/crossex/client.ts#L501) | [小数零与无效执行字段并存时历史解析失败仍须停止补发](../../test/crossex-koru-veto.test.ts#L479) |
| P0 CX-VETO-LEGACY-H | 旧库对冲已核零、尚未计次且查单省略 FOK 时，按本批原号识别并停止补发。 | [`hasUnindexedKoruZero`](../../src/crossex/koru-hedge-veto.ts#L23) | [旧库对冲核零后尚未记次且查单省略 FOK 时重启停止补发](../../test/crossex-koru-veto.test.ts#L758) |
| P0 CX-VETO-MAKER-B-PREVIEW | B 腿挂单后，一键平衡按实际组合路由观察早期预览，避免同步拒单后漏掉反证。 | [`koruVetoWatch`](../../src/crossex/evidence.ts#L144) | [挂单腿为 B 的任务走旧式一键平衡时保留早期预览反证](../../test/crossex-koru-veto-reads.test.ts#L243) |
| P0 CX-VETO-MAKER-B-LEGACY | B 腿旧任务重启单独核查本批手动核零索引，不能拿通用计次或上批委托替代。 | [`markRestart`](../../src/crossex/execution.ts#L89) | [挂单腿为 B 的旧库手动补齐核零后缺少索引须停止补发](../../test/crossex-koru-veto-reads.test.ts#L254) |
| P0 CX-BALANCE-AFTER-OPEN | 分次补齐首次建仓后固定身份，重启只允许继续补原仓的缺口。 | [`openedPosition`](../../src/crossex/service-balance-position.ts#L220) | [分次补齐首次建仓后固定仓号，重启仅能补原仓剩余量](../../test/crossex-balance-settlement.test.ts#L407) |
| P0 CX-BALANCE-AFTER-ZERO | 后续平衡单核零只能清理本单，不得丢失上一笔已核实的余仓身份。 | [`applyFokTerminalDraft`](../../src/crossex/execution.ts#L147) | [后续平衡单核零保留已证余仓，重启后不能沿用换仓前的归属](../../test/crossex-balance-settlement.test.ts#L541) |
| P0 CX-AMOUNT-UNTIMED | 缺失或错误时间戳不能消除同量均价冲突，也不能作为认领成交的依据。 | [`averageEvidence`](../../src/crossex/evidence-facts.ts#L83) | [Gate 同量矛盾均价缺失或带错时间，核单前及临发前都不得按争议价卖出](../../test/crossex-amount-koru.test.ts#L162)<br>[普通部分撤余核对缺时标的累计均价，仍允许正常增量和舍入](../../test/crossex-amount-hedge.test.ts#L364)<br>[快速 Maker 无时间同量矛盾推送不能靠原号补读后发出 IOC](../../test/crossex-amount-koru.test.ts#L196) |
| P0 CX-AMOUNT-REORDER | 累计量前进后仍要核对旧进度的迟到改价，重复回声不能算作新成交。 | [`retainFillEvidence`](../../src/crossex/batch-budget.ts#L80) | [普通挂单进度前进后旧累计量改价仍停发，重复回声不影响正常对冲](../../test/crossex-amount-hedge.test.ts#L378)<br>[本批已结清的中间进度跨重启只否决改价，不把回声计作新成交](../../test/crossex-amount-hedge.test.ts#L414)<br>[旧账本原有最新均价进入反证，缺失均价的后续进度不能覆盖它](../../test/crossex-evidence-facts.test.ts#L131) |
| P0 CX-AMOUNT-KORU-PRECISION | 快速 Maker 与 RPI 重启后，按已见更高精度均价核对部分成交及撤余逐笔。 | [`reportAverages`](../../src/crossex/evidence-facts.ts#L121) | [快速 Maker 与 RPI 重启后仍按较细均价核对部分成交及撤余逐笔](../../test/crossex-amount-koru.test.ts#L212) |
| P1 CX-RETRY-NEXT-REJECT | 冷却结束后新批首腿同步拒单，不把上批已核清只减误判为缺证，不重置同进度次数。 | [`priorReductionCleared`](../../src/crossex/koru-settlement.ts#L82) | [只减冷却结束后新批 Gate 同步拒单，重启复核不把上批原号当作缺证](../../test/crossex-auto-resume.test.ts#L2280)<br>[新批拒单后不重置已有份额与同一进度的减仓次数](../../test/crossex-auto-resume.test.ts#L2341)<br>[仅换批号不能证明上笔已核清，缺证、撤权或新单未决都不续发](../../test/crossex-auto-resume.test.ts#L2375) |
| P1 CX-KORU-ZERO-TIME | 零成交撤单不能推进已有仓位的成交时间，也不能覆盖原暂停原因。 | [`applyMakerTerminalDraft`](../../src/crossex/rpi.ts#L170) | [已有仓位零成交撤单不产生新的成交时间，保留原暂停原因](../../test/crossex-koru-lifecycle.test.ts#L263) |
| P1 CX-KORU-SHORT-RECOVER | 首次空腿迟到核清时，比对本批原号、发送时刻和首仓，不能按重启读数追认。 | [`firstKoruShortAt`](../../src/crossex/koru-basis.ts#L165) | [首次空腿原号跨重启核清，只有原仓证据完整才续批或补齐余量](../../test/crossex-koru-lifecycle.test.ts#L462)<br>[Maker 和 RPI 首次空腿 IOC 迟到只按同批发送时间核实，新仓与缺证均转人工](../../test/crossex-koru-lifecycle.test.ts#L706) |
| P1 CX-BALANCE-AFTER-PERSIST | 挂单或另一腿数量滞后时也记录换仓反证。旧仓号回流不能消除待核。 | [`observeManualBalance`](../../src/crossex/service-balance-position.ts#L230) | [挂单或数量滞后不能掩盖换仓反证，重启回流原号仍待核](../../test/crossex-balance-settlement.test.ts#L459) |
| P1 CX-BALANCE-REJECT-REPREVIEW | 临发明确未发送时保留已核实余仓的观察起点，只允许对原仓重新预览。 | [`pendingBalance`](../../src/crossex/service-balance.ts#L267) | [分次只减临发未发后恢复上次观察起点，只允许原仓重试](../../test/crossex-balance-settlement.test.ts#L500) |
| P1 CX-FRESH-SEAL | 手动封存和已绑定账户的设置在确认时重查时效与目标。首次未绑定配置保留原号核查入口。 | [`canSeal`](../../web/src/crossex/use-crossex-session.ts#L270) | [账户满 6000 毫秒时无论是否重绘都不封存，5999 毫秒确认仅封存原号一次](../../web/browser/crossex-seal.test.mjs#L86)<br>[确认期间更换账户绑定、登录会话或原号所属操作都不提交](../../web/browser/crossex-seal.test.mjs#L136)<br>[已有账户的连接与组合限额在确认瞬间到期不得提交](../../web/browser/crossex-seal.test.mjs#L159) |
| P2 CX-FIXTURE-CLOCK | 同一用例多次建仓只切换当前模拟时钟，用例结束恢复时钟。 | [`mockCrossExClock`](../../test/crossex-positions-fixture.ts#L9) | [同一用例多次建夹具只切换活动时钟，下一用例恢复原时钟](../../test/crossex-execution.test.ts#L238) |
| P2 CX-KILL-FENCE | 按模拟成交生成持仓身份，先确认慢读已进入，再核对急停后的零发单。 | [`koruPositionHistory`](../../test/crossex-positions-fixture.ts#L21) | [慢 adlAccount() 占用 commanding 时急停 preemptInFlight() 立即同步停止计划，单批/平仓 FOK 与 executeHedgeTick 严守 killFence 零发单](../../test/crossex-exec-r3-audit.test.ts#L803) |

## 第四轮独立复核

各项结论仅覆盖对应差异。拒单、金额、KORU 和手动平衡四组问题移交第五阶段。

| 范围 | 独立复核区间 | 结果与直接复查点 |
| --- | --- | --- |
| 通用持仓 | `bc50038f..44070c3c` | 14 项内存对照通过。[全户首个非空仓](../../src/crossex/portfolio-risk.ts#L58)与[批次核仓](../../src/crossex/batch-positions.ts#L153)共用同一观察起点。 |
| 恢复预算 | `0363d468..b01ee82a` | 2 项正常、26 项拒绝和 3 项未决对照通过。核查[上一笔只减已结清的条件](../../src/crossex/koru-settlement.ts#L82)及[后批恢复](../../src/crossex/auto-resume.ts#L264)。 |
| 工作台 | `5ed468e4..2ff6fbb2` | 专项复核通过。分别核对[封存确认](../../web/src/crossex/use-crossex-session.ts#L270)和[撤权重放](../../web/src/crossex/use-crossex-session.ts#L192)的时效与目标。 |
| 浏览器与执行替身 | `7a3811ce..a679419a`、`7a3811ce..0b94ce17` | 两组测试复核通过，未新增 P0、P1 或 P2。`missing-identity` 场景的 KORU 提示误报另行修复。 |
| **拒单** | `055fa2ce..e0855308` | 核零前部分执行字段及无客户号迟到回报仍可能漏检。须从[早期预览](../../src/crossex/service-previews.ts#L299)、[平衡确认](../../src/crossex/service.ts#L895)、[续等](../../src/crossex/auto-resume.ts#L179)追到[原始页反证](../../src/crossex/koru-hedge-veto.ts#L101)，核对是否保留原号、是否重发。 |
| **金额** | `33693140..01fc8cd8` | 旧账中间进度和多次舍入仍有遗漏。按原号复查[迟到回报](../../src/crossex/evidence.ts#L192)、[预估](../../src/crossex/execution.ts#L1083)、[正式报价](../../src/crossex/execution.ts#L1103)和[临发](../../src/crossex/execution.ts#L1118)，区分真实冲突与合法精度差。 |
| **KORU** | `909c3b61..f57e5428` | 首次补空丢回执或核仓异常时，仍需核实[原号恢复](../../src/crossex/execution.ts#L419)和[首次空腿身份](../../src/crossex/koru-basis.ts#L165)。核清前不得换号补发，核清后不能重复记账。 |
| **手动平衡** | `ea1bdfa5..90e4225c` | 核仓依据落盘与空仓交接仍有遗漏。检验[已核余仓](../../src/crossex/service-balance-position.ts#L230)跨重启不丢，复查[全平交接](../../src/crossex/portfolio-handoff.ts#L243)保留其他组归属和原号记录。 |

## 第五阶段的修复与回归入口

以下 7 项 P0、2 项 P1 和 2 项 P2 按 `e83525ca` 的代码及测试登记。相邻路径的后续处理见[第六阶段首批修复](#第六阶段首批修复与回归入口)。

| 编号 | 拦截条件和正常对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-VETO-BEFORE-ZERO | 核零前曾出现异常执行字段，后到的零成交回报不能消除这份反证。异号、无冲突的委托仍单独判断。 | [`koruZeroExecution`](../../src/crossex/client.ts#L501) | [回号前及核零前后同原号的非法执行字段均阻止换号补发](../../test/crossex-koru-veto.test.ts#L509)<br>[KORU 核零前同号早到或缺时间的异常委托只作反证，异号和正常有成交委托隔离](../../test/crossex-koru-veto.test.ts#L550) |
| P0 CX-VETO-LATE-CANDIDATE | 同步拒绝前发起的读取在拒后才返回时，按派发时刻和原参数筛选无客户号候选。匹配只阻止补发，不能认领成交。 | [`checkKoruVeto`](../../src/crossex/koru-hedge-veto.ts#L101) | [同户无客户号的候选成交在同步拒绝前后返回均保留原号待核](../../test/crossex-koru-veto-reads.test.ts#L194)<br>[KORU 拒后重启收到无客户号候选只作反证，已知受理号不接收异号](../../test/crossex-koru-veto.test.ts#L1054)<br>[KORU 旧预览拒后返回异户、异合约、过早或不同客户号的委托时正常补齐](../../test/crossex-koru-veto-reads.test.ts#L223) |
| P0 CX-AMOUNT-LEGACY | 旧账中间进度只按带时标且可精确还原均价的累计金额补证。重启后仍须核对此前同量改价。 | [`averageEvidence`](../../src/crossex/evidence-facts.ts#L83) | [旧库中间累计金额可证的改价在部分撤余前后都阻止对冲，同价及合法舍入仍入账一次](../../test/crossex-amount-hedge.test.ts#L275)<br>[旧库待核原号重启后仍能识别早前累计量改价，不入账或重发](../../test/crossex-amount-hedge.test.ts#L296)<br>[旧库直接结算也交接可精确还原的中间均价，无时标金额与损坏记录不能补证](../../test/crossex-evidence-facts.test.ts#L67) |
| P0 CX-AMOUNT-ROUND-CHAIN | 同一累计量的每种精度都须与新回报相符。相邻两次舍入合法，不能推定首尾一致。 | [`averageUpdate`](../../src/crossex/evidence-facts.ts#L52)<br>[`reportAverages`](../../src/crossex/evidence-facts.ts#L121) | [同量均价的相邻舍入不传递，乱序到达仍阻止按争议价对冲](../../test/crossex-amount-hedge.test.ts#L310)<br>[结清后重启仍按旧库中间均价和本批结算量的各精度约束补差](../../test/crossex-amount-hedge.test.ts#L341) |
| P0 CX-KORU-SHORT-MISSING | 首次建空已成交但账户读取失败或数量落后时，保留首单关联。核清前不消耗补齐次数，也不能误转只减。 | [`recordKoruShortCheck`](../../src/crossex/koru-basis.ts#L203)<br>[`awaitingKoruShort`](../../src/crossex/koru-basis.ts#L215) | [首次空腿核清后读失败或数量落后不算补齐失败，重启按原号确认后只补余量](../../test/crossex-koru-lifecycle.test.ts#L646) |
| P0 CX-BALANCE-EARLY | 查原号期间读到的首仓也须保留。重启后不能把同量新仓或共享腿中其他组的仓位算入本单。 | [`watchManualBalance`](../../src/crossex/service-balance-position.ts#L151)<br>[全户读取](../../src/crossex/portfolio.ts#L174) | [查原号期间已观察到首仓，核仓断线重启不得认领同量新仓](../../test/crossex-balance-settlement.test.ts#L576)<br>[手动补齐查单期间其他组合已有相同数量空仓，不得用全户总量认领本单首仓](../../test/crossex-balance-settlement.test.ts#L756) |
| P0 CX-BALANCE-CONFIRM-PERSIST | 确认或临发发现换仓时，先保存反证。拒绝后重启，即使旧号回流也没有原授权。 | [`watchManualBalance`](../../src/crossex/service-balance-position.ts#L151)<br>[`observeManualBalance`](../../src/crossex/service-balance-position.ts#L230) | [确认及临发换仓反证先落盘，拒绝重启后旧号回流仍停发](../../test/crossex-balance-settlement.test.ts#L639) |
| P1 CX-KORU-SHORT-REPAIR | Maker 或 RPI 核零后，自动补空的首笔 FOK 丢回执时按原号恢复。核对批次和真实成交时刻，避免重复入账。 | [`firstKoruShortAt`](../../src/crossex/koru-basis.ts#L165)<br>[`verifyKoruShort`](../../src/crossex/koru-basis.ts#L224) | [Maker 和 RPI 核零后自动 FOK 首次建空，仅按原批次和实际成交时间认仓](../../test/crossex-koru-lifecycle.test.ts#L755)<br>[首次自动补空 FOK 按原号跨重启核实，RPI 和双 FOK 均不重复入账](../../test/crossex-auto-resume.test.ts#L1163) |
| P1 CX-FLAT-BALANCE | 手动只减全成入账、已平且无在途时，原仓待核可按本组版本双读交接。旧账缺直接依据时还需单批计划和受理记录。 | [`manualFlatBalance`](../../src/crossex/portfolio-handoff.ts#L88)<br>[`canHandoffFlatKoru`](../../src/crossex/portfolio-handoff.ts#L117) | [手动只减核平后缺旧仓依据或已见换仓，只能按本组版本双读交接并保留原号](../../test/crossex-balance-settlement.test.ts#L819)<br>[旧账分批无直接依据、异任务回执、末笔不符、原号缺失或有成交反证均不能交接](../../test/crossex-balance-settlement.test.ts#L854)<br>[单组确认须等满、验证版本和同户范围，二读异户、挂单、截断或有仓均保持待核](../../test/crossex-balance-settlement.test.ts#L958)<br>[只减核平待核提示原仓身份，版本变化或取消不提交，二次验证后单独终止，1280 / 390](../../web/browser/crossex-portfolio-confirm.test.mjs#L312) |
| P2 CX-KORU-IDENTITY-HINT | 首次核仓缺少身份与已观察到换仓应分别提示，两者都停发。 | [`positionIssue`](../../src/crossex/koru-basis.ts#L361) | [CrossEx 分批开仓替身缺少持仓身份时仅保留首腿，不自动补空或恢复交易](../../web/browser/crossex-revoke.test.mjs#L222) |
| P2 CX-PENDING-OVERLAP | 修正替身首批身份。第二批进入模拟发单回调后才并发读状态，提前结束或等待 10 秒仍未进入即报错。 | [`expectSecondPost`](../../test/crossex-exec-r3-audit.test.ts#L173) | [通用双腿与旧 KORU 分批 Maker/RPI 第 1 批成交后第 2 批 place 在途重叠 state() 再遇 ORDER_POC_IMMEDIATE 清空 pending 零死锁](../../test/crossex-exec-r3-audit.test.ts#L145) |

## 第六阶段首批修复与回归入口

`a205534f` 包含 4 项 P0、6 项 P1 和 2 项 P2。下表按独立原因登记。已核对 16 笔提交的来源、增删和合并点。金额、ADL、前置核单及补证的增量复核通过，相邻路径见[首个候选前的最后一批复核](#首个候选前的最后一批修复与独立复核)。

| 编号 | 拦截条件和正常对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-VETO-FIELDS | 缺状态或累计量也要先核对显式执行字段。非法末笔阻止核零补发。单独的受理号或正成交线索继续按原号核查。 | [`checkExecutionFields`](../../src/crossex/client.ts#L483)<br>[`koruZeroExecution`](../../src/crossex/client.ts#L501) | [缺状态和累计量的非法执行字段在回号前后均阻止核零补发](../../test/crossex-koru-veto.test.ts#L321)<br>[KORU 六项执行字段按同一标准核验缺省、零值、非法数字和单独正成交线索](../../test/crossex-koru-veto.test.ts#L362) |
| P0 CX-AMOUNT-TERMINAL | 满成回报省略累计量时，按原委托满量核对各精度均价。末笔量不能代替累计量，旧库恢复和迟到逐笔也要复查。 | [`cumulativeAverage`](../../src/crossex/evidence-facts.ts#L75)<br>[`terminalAmountConflict`](../../src/crossex/evidence-facts.ts#L132) | [普通 Maker 与 FOK 满成省略累计量仍按全部均价核单，两序及合法舍入对照](../../test/crossex-amount-hedge.test.ts#L224)<br>[Gate 仅给末笔量的满成原始回报按委托满量核对，不能按末笔量或争议均价开空](../../test/crossex-amount-koru.test.ts#L143)<br>[旧库单独或混合保存的满成均价重启后不能被补金额的回报覆盖](../../test/crossex-amount-hedge.test.ts#L259)<br>[均价只绑定显式累计量或满量，活单与撤余末笔不提供累计量证明](../../test/crossex-evidence-facts.test.ts#L25) |
| P0 CX-KORU-FIRST-SEEN | 数量未齐时按本批原号保存全户首次非空身份。后续读数追平或重启不能消除异号、缺证或再次归零的反证。 | [`observeKoruShort`](../../src/crossex/koru-basis.ts#L120)<br>[`matchesFirstShort`](../../src/crossex/koru-basis.ts#L152) | [首次建空数量未齐就固定首份非空身份，核清后重启只接受同一仓](../../test/crossex-koru-lifecycle.test.ts#L521)<br>[原号查无时全户读数不能代替终态，先见异号不得在核清后重认](../../test/crossex-koru-lifecycle.test.ts#L603) |
| P0 CX-MANUAL-TRUNCATED | 手动平衡严格核仓时，持仓或挂单截断仍保留同户已见的有效非零仓位反证。缺行不能视作归零，也不能据此确认归属。 | [`keepPositionVetoes`](../../src/crossex/client.ts#L896)<br>[`readContext`](../../src/crossex/portfolio-account.ts#L219)<br>[`watchManualBalance`](../../src/crossex/service-balance-position.ts#L151) | [截断回包保留手动平衡原仓反证，缺行和同仓均须完整重读](../../test/crossex-balance-settlement.test.ts#L1009)<br>[审计提前拒绝截断回包时仅保留同户有效非零持仓字段，不能认领未知归属](../../test/crossex-balance-settlement.test.ts#L1067) |
| P1 CX-VETO-BOUND-ECHO | 仅同任务在途或已核零原号的受理号、时间和执行证据一致时，才能排除无客户号回声对旧拒单的误报。重复成交或身份歧义仍停发。 | [`boundKoruEcho`](../../src/crossex/client.ts#L1610)<br>[`checkKoruVeto`](../../src/crossex/koru-hedge-veto.ts#L101) | [已绑定补单的无客户号回声只核对本单且不能掩盖歧义或重复成交](../../test/crossex-koru-veto.test.ts#L970)<br>[KORU 补单核零前后已绑定的无客户号回声不误伤旧拒单，迟到成交仍须停发](../../test/crossex-koru-veto.test.ts#L1026) |
| P1 CX-KORU-STOP-BASIS | 暂停或停止分批任务时保留本批原仓证据。已发首腿仍须核原单并检查保护价内的对冲，不能自动授权下一批。 | [`prepareJobTransition`](../../src/crossex/service-control.ts#L167) | [暂停或停止只核在途原批，首次建空可核清，已换仓不放行下一批](../../test/crossex-auto-resume.test.ts#L737) |
| P1 CX-KORU-MANUAL-RESUME | 人工补空确认时绑定本批两腿。配平后仍要核对原仓，不能因清除待补标记而丢掉依据或扩大授权。 | [`confirmKoruHedge`](../../src/crossex/koru-basis.ts#L71)<br>[`requireKoruHedge`](../../src/crossex/koru-basis.ts#L446) | [旧账本手动补空保留确认时两腿身份，配平后核实原仓才续批](../../test/crossex-auto-resume.test.ts#L772) |
| P1 CX-BALANCE-SOURCE | 自动平仓回补与只减随原号保存来源。撤权或重启后只核原单，核零、迟到争议或来源不明时仍停发。 | [`autoCloseSource`](../../src/crossex/service-balance-position.ts#L99)<br>[`stoppedAutoReduction`](../../src/crossex/service-balance-position.ts#L273) | [自动平仓回补撤权后仅核原号，重启区分已成、核零和缺失来源](../../test/crossex-ws-residual.test.ts#L762) |
| P1 CX-KORU-CONFLICT-BASIS | 满成冲突复查须核对本批原号、绑定、成交与原空腿。两次完整核仓一致才保留原仓依据，不新增补单权限。 | [`conflictBasis`](../../src/crossex/auto-conflict.ts#L60)<br>[`checkMakerConflict`](../../src/crossex/auto-conflict.ts#L84) | [满成冲突重启双读后只沿用本批原空腿，缺证、异号或错批不得续单](../../test/crossex-auto-conflict.test.ts#L100) |
| P1 CX-KORU-BETWEEN | 上一批已核清且配平后出现换仓或缺号，暂停并撤权。手动继续仍要复核，下一批已成交或仍在途则保留待核。 | [`settledKoruOpenBasis`](../../src/crossex/execution.ts#L1375)<br>[`executeBatch`](../../src/crossex/execution.ts#L1447) | [已核完批后换仓暂停并撤权，重启和手动继续不能认领新仓](../../test/crossex-ws-margin.test.ts#L915)<br>[批间缺号后原仓证据恢复仍须手动确认，重新核对通过才续批](../../test/crossex-ws-margin.test.ts#L954)<br>[下一批首腿已成交后临发换仓仍须待核，不能按已结批暂停](../../test/crossex-ws-margin.test.ts#L1002) |
| P2 CX-KORU-PUSH-TIME | 区分缺少交易所更新时间和更新落后，两者均拦截跨批下单。 | [`koruDispatchGuard`](../../src/crossex/koru-basis.ts#L378) | [跨批前持仓快照丢失交易所时间时暂停且不发下一腿](../../test/crossex-ws-positions.test.ts#L563) |
| P2 CX-PENDING-HISTORY | 第二批首腿即第三笔请求在途时，核对实际委托类型、有效方式（TIF）、订单与成交历史返回值及读取次数。 | [`trackOverlap`](../../test/crossex-exec-r3-audit.test.ts#L192) | [通用双腿与旧 KORU 分批 Maker/RPI 第 1 批成交后第 2 批 place 在途重叠 state() 再遇 ORDER_POC_IMMEDIATE 清空 pending 零死锁](../../test/crossex-exec-r3-audit.test.ts#L145) |

### 专项复核与单独对照

- 金额与真实成交冲突分别核对[撤单查无后发现同量异价](../../test/crossex-ws-cancel.test.ts#L569)、[双 FOK 人工解困](../../test/crossex-execution.test.ts#L3792)和 [RPI 确认版本](../../test/crossex-rpi.test.ts#L1725)。同量异价仍须拒绝，新的成交证据落盘后旧确认失效。双 FOK、RPI 两处测试补证和合并结果已复核。
- 以[核仓滞后与截止时间](../../test/crossex-execution.test.ts#L2919)、[ADL 双读零仓](../../test/crossex-execution.test.ts#L6143)、[对冲被拒后的 Gate 缺证与换仓](../../test/crossex-auto-resume.test.ts#L303)区分替身缺少真实时间或仓号与生产拒绝路径。预检已缺身份时[首腿零发单](../../test/crossex-ws-hedge.test.ts#L284)，首腿已成时仍须核对[临发前减仓](../../test/crossex-ws-hedge.test.ts#L523)。
- 独立提交中的定向结果包括执行字段 61 项（含 768 种组合）、拒单 232 项、金额 202 项、人工解困 2 项、手动截断 19 项和在途读史 2 项。各集输入和覆盖范围不同，分开记录。

## 第七阶段首批修复与回归入口

`f4ea2639` 中的 5 笔提交均已独立复核。已平交接的核零、方向、命令保留三项，以及自动截断、撤权后的原号来源、已入账补单回声通过专项复核。定向回执和余仓继承各有一种时序或字段组合未覆盖。联合回放另发现人工交接误拦和成交替身不一致，见[后续修复](#第七阶段第二批与第三批修复)。

| 编号 | 拦截条件和正常对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-VETO-DIRECTED | 定向回执、原号详情和查无后的历史回退出现身份冲突时，只保留反证和成交线索，不能绑定新编号或采信量价。 | [`classify`](../../src/crossex/client.ts#L1673) | [定向回执和原号查单的身份冲突只作反证，重启也不能核零补发](../../test/crossex-koru-veto.test.ts#L226) |
| P0 CX-MANUAL-INHERIT | 下一笔查单时，上一笔余仓仍在，迟到的异号证据应同时否决两笔。核零或重启不能恢复原授权，正常全平或补齐仍须核对原号。 | [`watchManualBalance`](../../src/crossex/service-balance-position.ts#L151)<br>[`discardManualBalance`](../../src/crossex/service-balance-position.ts#L142) | [上一笔余仓的迟到换仓反证不能被下一笔核仓或重启覆盖](../../test/crossex-balance-settlement.test.ts#L1096)<br>[手动平衡查原号已见首仓或归零后核零，重启不得恢复上一笔余仓授权](../../test/crossex-balance-settlement.test.ts#L1159) |
| P0 CX-KORU-TRUNCATED | 补空、回补和只减都要等完整核仓。截断列表中已见的同户异号须保留到重启，缺行不能证明归零。 | [`watchKoruVeto`](../../src/crossex/koru-basis.ts#L497)<br>[`vetoed`](../../src/crossex/koru-basis.ts#L488) | [补空、回补和只减的截断列表只可否决，重启不可绕过异号](../../test/crossex-ws-residual.test.ts#L35)<br>[只减下单前两腿都在截断列表也要等完整核仓，重启只减一次](../../test/crossex-ws-residual.test.ts#L104) |
| P1 CX-VETO-SETTLED-ECHO | 补单已入账但本批未结清时，按任务、绑定、组合及原号查执行账。仅剔除量价、时刻等证据一致的重复回报，新增逐笔仍核查。 | [`rememberKoruSettlement`](../../src/crossex/koru-hedge-veto.ts#L63)<br>[`settledEcho`](../../src/crossex/koru-hedge-veto.ts#L73) | [补单入账至关账前只排除已核实的无客户号回声](../../test/crossex-koru-veto.test.ts#L1199) |
| P1 CX-FLAT-ZERO | 分次只减期间有核零单时，按执行账逐笔核对受理号、原意图和终态，覆盖最近 20 笔以外的原号。迟到成交仍阻断交接。 | [`verifiedZeros`](../../src/crossex/portfolio-handoff.ts#L64)<br>[`settledBalanceTail`](../../src/crossex/ledger.ts#L1053) | [分次手动只减夹一笔已核零，须逐笔核对原意图、受理号和执行账才能交接](../../test/crossex-balance-settlement.test.ts#L1278)<br>[超过最近二十笔的核零和余仓原号仍须逐笔匹配，漏掉首个索引时不得交接](../../test/crossex-balance-settlement.test.ts#L1333)<br>[副组交接二读的原始挂单页出现同号成交，后续空页与重启不能消除反证](../../test/crossex-balance-settlement.test.ts#L1349) |
| P1 CX-FLAT-CLOSE | 平仓首腿卖出后买回全部空腿也可申请交接。核清只减方向和原号、两次读到全户空仓后，只终止对应组合。 | [`fullReduction`](../../src/crossex/portfolio-handoff.ts#L56)<br>[`canHandoffFlatKoru`](../../src/crossex/portfolio-handoff.ts#L117) | [平仓首腿已卖出，手动买回全部空腿后只终止对应组合并保留换仓反证](../../test/crossex-balance-settlement.test.ts#L1379) |
| P1 CX-FLAT-PRUNE | 裁剪命令时为各组未结任务保留最近一条已受理的平衡回执。旧账已经丢失回执且缺少直接依据时不能补造记录或交接。 | [未结任务回执保留](../../src/crossex/ledger.ts#L639)<br>[`settledBalanceTail`](../../src/crossex/ledger.ts#L1053) | [未结任务保留已受理的手动平衡回执，已丢失且无直接依据的旧账拒绝交接](../../test/crossex-balance-settlement.test.ts#L1406) |

## 第七阶段第二批与第三批修复

`f4ea2639..cb4096a7` 共 8 笔、16 个文件。独立复核已通过满成冲突重启、跨笔迟到异号、重连提前报错、分片补齐终态、同一原仓冲突双记后的人工交接、定向 POST 缺 UID，以及暂停或人工补对冲期间的截断观察。以下按独立原因登记 5 项 P0 和 4 项 P1，首笔空腿在途期间的两条相邻路径由首个候选前的最后一批修复。

| 编号 | 拦截条件和正常对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-KORU-PAUSE-RECOVERY | 暂停待核任务时撤销自动恢复，仍按原批保留两腿依据。换仓后重启或读回旧号不能补空，同仓也须明确确认。 | [`pauseRecovery`](../../src/crossex/service-control.ts#L157)<br>[`revokeJobResume`](../../src/crossex/koru-basis.ts#L18) | [待核暂停只撤权，换号重启和旧号回流都不能补空，同仓须明确确认](../../test/crossex-auto-resume.test.ts#L916) |
| P0 CX-KORU-CONFLICT-RESTART | 满成冲突核清前后，同户完整读取发现换仓或缺证时立即落盘撤权。重启后即使读回原号，也不能自动续批。 | [`observeMakerConflict`](../../src/crossex/auto-conflict.ts#L37)<br>[`checkMakerConflict`](../../src/crossex/auto-conflict.ts#L84) | [满成冲突核清前后见到换仓立即撤权，重启读回原号也不得续批](../../test/crossex-auto-conflict.test.ts#L156) |
| P0 CX-MANUAL-LATE | 上一笔读取在下一笔核仓完成后才返回，按腿追溯同批连续余仓。迟到异号仍须持久化，已平或新开仓的腿与旧读数分开。 | [`residualRoot`](../../src/crossex/service-balance-position.ts#L66)<br>[`watchManualBalance`](../../src/crossex/service-balance-position.ts#L151) | [下一笔核仓后才返回的异号仍否决同批余仓，重启不能续减](../../test/crossex-balance-settlement.test.ts#L1436) |
| P0 CX-KORU-RECONNECT | 批间重连或账户读取提前报错时，换仓或缺号也须撤权。旧号回流和重启不能续批，同仓正常完成。 | [`executeBatch`](../../src/crossex/execution.ts#L1447)<br>[批前拒绝处理](../../src/crossex/execution.ts#L1717) | [批间重连换仓或缺号须撤权，旧号回流重启不续批，同仓正常完成](../../test/crossex-ws-margin.test.ts#L804) |
| P0 CX-KORU-PLAN-TRUNC | 暂停或人工继续等价差后，沿用原批依据核对截断页。已见异号只能作反证，迟到原单核清和重启都不能恢复授权。 | [`watchKoruVeto`](../../src/crossex/koru-basis.ts#L497) | [暂停和人工补对冲期间截断列表先见异号，重启不得误认原仓或续发](../../test/crossex-auto-resume.test.ts#L857) |
| P1 CX-KORU-PLAN-LATE | 暂停或停止后核实迟到空腿，须核对首见仓号与原单。人工确认补对冲后，同仓核清才可继续剩余批次。 | [`observeKoruShort`](../../src/crossex/koru-basis.ts#L120)<br>[`verifyKoruShort`](../../src/crossex/koru-basis.ts#L224) | [暂停或停止的原批迟到核空只认首见仓号，核清后不自动续发](../../test/crossex-auto-resume.test.ts#L954)<br>[人工继续等价差后首次空腿数量滞后或原号迟到，同仓核清后仅续剩余批次](../../test/crossex-auto-resume.test.ts#L1002) |
| P1 CX-KORU-BETWEEN-SLICES | 挂单首腿与分片对冲、撤余及补齐均已结清时，按执行账核实配平进度。批间换仓或缺号须暂停撤权，不能卡在待核。 | [`settledKoruOpenBasis`](../../src/crossex/execution.ts#L1375) | [挂单对冲部分成交撤余再自动补齐，批间换仓或缺号暂停撤权，同仓可续批](../../test/crossex-ws-margin.test.ts#L857) |
| P1 CX-FLAT-INTEGRATED | 末笔与上笔余仓同时记录同一原仓冲突，核平后仅允许双读确认并人工终止。若只有上笔记录冲突或两份身份不符，仍须待核。 | [`manualFlatBalance`](../../src/crossex/portfolio-handoff.ts#L88) | [同一原仓异号双记后只准人工终止，仅上笔冲突或摘要不符仍待核](../../test/crossex-balance-settlement.test.ts#L925) |
| P1 CX-VETO-POST-UID | 定向 POST 回执含执行事实时须核对 UID。缺户不能认领成交或确认核零，仅返回受理号时仍按原号查单。 | [`orderUid`](../../src/crossex/client.ts#L1661)<br>[`classify`](../../src/crossex/client.ts#L1673) | [定向回执含执行事实须核户，缺户裸回号仍可按原号查单](../../test/crossex-koru-veto.test.ts#L286) |

原判为手续费显示异常误拦的[合法成交回放](../../test/crossex-koru-veto.test.ts#L550)，复核发现替身对同一订单同一数量给出了不同均价。`75eb4ce5` 保留异常手续费输入 `fee: '1e0'`，仅将推送均价与查单均价对齐。原号均价冲突仍须停发。

## 首个候选前的最后一批修复与独立复核

`cb4096a7..1f6f2aa0` 共 3 笔、6 个文件。两处旧测试替身和两项生产修复均通过独立增量复核，未发现新增阻断。已对照三笔来源与集成差异，末笔与独立复核的 `5513a01b` 补丁一致。

| 编号 | 触发条件、处理与对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-KORU-PLAN-GATE | 首笔空腿在途或已入账待核时，保留全户读取中出现的 Gate 换仓反证。旧号回流与重启都不能据此结批或继续下单，同仓仍按原单核实。 | [`observeKoruShort`](../../src/crossex/koru-basis.ts#L120)<br>[`watchKoruVeto`](../../src/crossex/koru-basis.ts#L497) | [空腿在途见 Gate 换仓，旧号回流后重启不能结批或恢复剩余计划](../../test/crossex-auto-resume.test.ts#L1050) |
| P1 CX-KORU-PAUSE-HEDGE | 暂停时保留已发自动补空的原号、原批首腿与派发时刻。回执迟到仍只核原单，同仓结清后保持暂停，换号或缺证继续待核。 | [`revokeJobResume`](../../src/crossex/koru-basis.ts#L18)<br>[`hedgeToCheck`](../../src/crossex/koru-basis.ts#L104)<br>[`verifyManualBalance`](../../src/crossex/service-balance-position.ts#L283) | [自动补空发出后暂停，迟到原号只核原仓，换号或缺证均不得结批续发](../../test/crossex-auto-resume.test.ts#L1102) |
| P2 CX-RECONCILE-ROLLBACK | 原替身返回全空快照，触发另一次撤权写入，版本从 13 变为 14。`0168e179` 先核实首批，再模拟第二批空腿滞后，定向注入回执写入失败，核对版本、持仓及整份落盘账本不变。 | [`verifyReconcile`](../../src/crossex/execution.ts#L355) | [CrossEx verifyReconcile 单事务原子回滚：commands 插入失败时 inBatch 与 job.status 保持不变](../../test/crossex-execution.test.ts#L2862) |
| P2 CX-MANUAL-WAIT-FIXTURE | 旧替身仅给持仓数量，缺少本批首腿原单。`7c6cb776` 按同批模拟成交构造两腿，空页且无反证时可续等，缺首腿或见原号挂单时仍拒绝。 | [`manual`](../../test/crossex-koru-veto-balance.test.ts#L17) | [KORU 手动继续等价差确认时一次原号挂单须停发，无反证仍可续等](../../test/crossex-koru-veto-balance.test.ts#L135) |

[全户持仓观察](../../src/crossex/portfolio.ts#L169)先记录同批反证。[暂停](../../src/crossex/service-control.ts#L161)与[计划状态切换](../../src/crossex/service-control.ts#L231)保留原单核对依据并撤销续跑权限。[普通首单核实](../../src/crossex/execution.ts#L205)和 [RPI 结算](../../src/crossex/rpi.ts#L230)记录首次建空关联，[恢复核仓](../../src/crossex/execution.ts#L419)复核原仓及成交时间。撤权前的自动补单不能仅凭订单前缀被当作人工续补。

## 第一次候选预验

候选提交 `9ed1a970575ba9ede162a9277d9dae71ad836a2a` 仅在 `1f6f2aa0` 上加入审查记录。[Linux 预验](https://github.com/hxx344/trading-platform/actions/runs/52803673133)自动重试后仍有 4 个后端测试分片和 1 个浏览器分片失败。以下记录首个候选的失败现场。

| 分片 | 观察结果 |
| --- | --- |
| [test (1)](https://github.com/hxx344/trading-platform/actions/runs/52803673133/job/163449284626) | [补空临发复核](../../test/crossex-auto-resume.test.ts#L2011)中，`koru-bh-` 发现 Gate 换仓后仍保留自动恢复授权。人工继续后复查[上批原单与最近的零成交原号](../../test/crossex-ws-evidence.test.ts)，两条拒绝路径应暂停却进入待核。 |
| [test (2)](https://github.com/hxx344/trading-platform/actions/runs/52803673133/job/163449284531) | [Maker 与 RPI 撤单仅受理且 IOC 未知](../../test/crossex-rpi.test.ts)的两例重启后应暂停，[停止后迟到成交](../../test/crossex-rpi.test.ts#L963)应核清后停止，[旧版 Binance LIMIT/IOC](../../test/crossex-rpi.test.ts#L1581)应结清。四例均停留在待核。 |
| [test (3)](https://github.com/hxx344/trading-platform/actions/runs/52803673133/job/163449283920) | [两批开仓与加仓的加权均价回放](../../test/crossex-portfolio-entry.test.ts#L919)缺少持仓身份，第二批预览因前一任务尚未核清而被拒绝。 |
| [test (5)](https://github.com/hxx344/trading-platform/actions/runs/52803673133/job/163449284303) | 双 FOK 的[读取早于回号](../../test/crossex-execution.test.ts#L4559)和[回号早于读取结束](../../test/crossex-execution.test.ts#L4646)两处替身缺少 Gate 原仓依据，先触发持仓身份校验，未到预期残腿断言。 |
| [web-browser (4)](https://github.com/hxx344/trading-platform/actions/runs/52803673133/job/163449284658) | [旧式一键平衡](../../web/browser/crossex-balance-position.test.mjs#L88)拦截同量换仓和缺证后，合法补仓等待“双腿已一键平衡并核实持仓”提示 6 秒超时。 |
| [web-browser (2)](https://github.com/hxx344/trading-platform/actions/runs/52803673133/job/163449285019) | PEPE 状态异步读取与关闭时序冲突，重试通过。 |

Windows 原生定向复现 19 项中 11 项失败（含父测试），浏览器 14 项中 1 项失败。复现结果与 Linux 分片分别记录，不能累加。

## 首次预验后的修复与增量复核

`9ed1a970..160609d0` 新增 398 行、删除 60 行，逐笔核对来源和集成差异一致。7 个测试文件保留原有 275 个静态题名，新增 5 个可识别题名。6 笔均已通过独立增量复核，未发现新增 P0、P1 或 P2。

| 编号 | 触发条件、处理与对照 | 代码入口 | 顶层回放 |
| --- | --- | --- | --- |
| P0 CX-KORU-GUARD-AUTO | 自动补空意图落盘后，发现 Gate 换仓须在保存反证时一并撤权。未发单临发拦截，已发单只核原号。旧号回流与重启均不得续批。 | [`watchKoruVeto`](../../src/crossex/koru-basis.ts#L497)<br>[`stopPlan`](../../src/crossex/koru-basis.ts#L335) | [自动补空临发或在途见 Gate 换号即撤权，旧号回流只核已发原单](../../test/crossex-auto-resume.test.ts#L2056) |
| P1 CX-KORU-IOC-FIRST | 单批 Maker 或 RPI 须保留首次 IOC 原号及派发时间。IOC 先核清时仍等 Gate 挂单终态，不能凭撤单受理结批。缺发送依据、错原号或同量新仓均保持待核。 | [`send`](../../src/crossex/rpi.ts#L85)<br>[`firstKoruShortAt`](../../src/crossex/koru-basis.ts#L165)<br>[`verifyKoruShort`](../../src/crossex/koru-basis.ts#L224) | [单批双原号先核清 IOC 仍须等首腿终态，缺发送依据、错原号或同量新仓不得结清](../../test/crossex-rpi.test.ts#L771) |
| P1 CX-POS-BALANCE-MANUAL | 旧批换仓撤权后，新手动平衡只按本次确认、原号、账户绑定和两腿身份核仓。确认前再换仓不发单，成交后再换仓保留原号待核，核仓中断后仍可人工复查。旧自动授权保持撤销。 | [`requireManualOrder`](../../src/crossex/execution.ts#L901)<br>[`waitOwned`](../../src/crossex/execution.ts#L915)<br>[`verifyReconcile`](../../src/crossex/execution.ts#L355) | [旧批换仓撤权后按新手动原号核仓，确认前后再换仓仍拒绝](../../web/browser/crossex-balance-position.test.mjs#L30)<br>[手动平衡成交后原仓换号或丢失身份，首次、人工和重启核仓均保留原号](../../test/crossex-balance-settlement.test.ts#L296) |
| P2 CX-FOK-IDENTITY-FIXTURE | 双 FOK 客户端替身按首笔成交创建 Gate 仓号并推进时钟至终态。保留矛盾回报、重启去重和残腿停发断言。 | [`realClientFixture`](../../test/crossex-execution.test.ts#L4394) | [CrossEx 双 FOK 真实接线：回号前已结束读取的无 text 成交阻断矛盾 0/1 终态清未决，仅新鲜足量终态可结清](../../test/crossex-execution.test.ts#L4559)<br>[CrossEx 双 FOK 真实接线：回号先于读取结束、回号前重启去重、候选超限与落盘失败闭环拦截](../../test/crossex-execution.test.ts#L4646) |
| P2 CX-ENTRY-IDENTITY-FIXTURE | 开仓与加仓替身按每腿成交建立仓号，加仓沿用原仓并更新时刻。核对两批四单、加权均价和实际价差。首腿缺仓号时只能记录首腿。 | [`entryFixture`](../../test/crossex-portfolio-entry.test.ts#L815) | [端到端 openCrossEx 两批真实开仓/加仓自动产出加权开仓均价与实际价差](../../test/crossex-portfolio-entry.test.ts#L919)<br>[端到端 openCrossEx 首腿成交缺少 Gate 仓号时保留待核，禁止对冲和加仓](../../test/crossex-portfolio-entry.test.ts#L911) |
| P2 CX-PEPE-POLL-CLOSE | PEPE 浏览器替身关闭页面前，先等待在途状态请求读完并交回响应，再关闭浏览器和服务。 | [`pepeSite`](../../web/browser/crossex-pairs.test.mjs#L8) | [PEPE 分批挂单按当前回号显示，保留规则、原号及账实差异，1280 / 390](../../web/browser/crossex-pairs.test.mjs#L138) |

P1 CX-KORU-BETWEEN 还覆盖[手动继续后原号复查被拒](../../test/crossex-ws-evidence.test.ts#L341)。[复查前批原号](../../src/crossex/execution.ts#L1447)遇冲突时，[核对执行账](../../src/crossex/execution.ts#L1375)的任务、绑定、最近一组原单和累计进度。仅在执行账能证明上一批已结清且配平时暂停，原号不符或证据不全仍待核。两种情况均撤权，不自动追加委托。

[撤单后的双原号恢复](../../test/crossex-rpi.test.ts#L771)还核对缺证、错号和同量换仓的拒绝结果。外部全平导致首仓反证写入时，[人工交接](../../test/crossex-rpi.test.ts#L1904)须拒绝旧版本，刷新后按正确原号双读确认。

[手动一键平衡](../../src/crossex/service-balance.ts#L248)明确标注本次手动来源，[自动修复](../../src/crossex/auto-resume-koru.ts#L247)仍走原批核对。[成交后复核](../../src/crossex/execution.ts#L1245)重新核对双腿与原单。对已经核清的手动原号，即使重启后也可沿用本次确认依据核账，不恢复自动续跑或新发单权限。未决原单仍按原批处理。

`160609d0..74bcc6b3` 两行增量已通过独立复核，补齐了 [CX-POS-BALANCE-MANUAL 的拒绝提示](../../web/src/crossex/crossex-refusals.ts#L235)。[执行器](../../src/crossex/execution.ts#L402)仅更正重启核账的注释。工作台精确匹配“一键平衡原号或持仓依据已变化，请重新核实”，附加文字、标点或前缀均不命中。[拒绝提示契约](../../test/crossex-refusal-contract.test.ts#L41)通过 3/3。

## 已运行检查与预验范围

| 检查对象 | 可核实的结果 |
| --- | --- |
| 首审和第二轮联合回归 | 首审类型、静态检查和构建通过，7 个浏览器文件 56/56。`pnpm quality:test` 失败 4 项，涉及金额一致对照两项、[已见正成交标记](../../test/crossex-execution.test.ts#L1923)与[缩量撤权](../../test/crossex-portfolio-adl.test.ts#L1076)。第二轮 Windows 33 个文件中 36 项失败，抽取 6 项在 `v0.430.4` 均通过，确认[首腿失联后的重启续跑](../../test/crossex-auto-resume.test.ts#L533)出现回退。后续回归按各阶段功能提交分别核对。 |
| 与主线兼容 | `ad5d1b1f` 的 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。普通 Maker、资金费和共用 API 补测 84/84。 |
| 工作台 | 第二轮 9 个浏览器文件 65/72。补齐分腿身份和核零历史后，覆盖原 7 项失败的 6 个文件 49/49（`bfba791e`）。`5ed468e4` 的撤权与草稿组合 18/18。后续浏览器复验见下表。 |
| `7a3811ce` | `pnpm check` 和 `pnpm lint:ts` 通过。4 份独立原版 SQLite 旧库回放 13/13，KORU 旧库由最初 3/5 恢复至 5/5。该结果只对应第三阶段。 |
| `e8ab2825` | `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。较早的 `ab8b41e2` 已通过 RPI、持仓与生命周期等 242/242 项。Windows 联合质量集记录 26 项失败，因测试卡住主动停止。补测 689 项中 16 项失败。13 个浏览器文件通过 91/92，失败项为[缺少持仓身份的提示](../../web/browser/crossex-revoke.test.mjs#L222)。 |
| `e83525ca` | `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。页面、急停、手动交接与确认时效专项 16/16。13 个浏览器文件 93/93。另在 19 个文件中定向复跑 193 项，156 项通过、37 项失败。 |
| `a205534f` | `pnpm check` 和 `pnpm lint:ts` 通过。覆盖原 37 项失败的 21 个文件通过 380/380，另补测 19 个文件通过 328/328。Windows 质量集 47 个文件共 2,552 项，失败标记 5 项（含父测试），涉及成交替身均价、单事务回滚和人工恢复空页。 |
| `f4ea2639` | 隔离旧库通用 13/13、KORU 5/5、延迟回放 2/2。版本化与重放每路各 8 项反例、两组额外只读对照（5 项与 4 项）均通过。另有 7 个文件定向回放通过 232/247，15 项失败含父测试。 |
| `c9687b62` | `pnpm build:web` 通过。原批首次见仓、暂停和停止、断线、分片及迟到异号等 11 个文件通过 341/341。 |
| `cb4096a7` | `pnpm check`、`pnpm lint:ts` 及全范围 116 笔提交署名核对通过。8 个文件定向回放 287/287，覆盖 `f4ea2639` 的 15 项失败。余额结算、拒单、满成冲突、跨所保证金 4 个文件完整回放 540/540，浏览器增量 18/18。 |
| `1f6f2aa0` | `pnpm check`、`pnpm lint:ts` 通过。9 个文件定向 201/201，0 跳过、0 取消。额外 5 组换仓、4 组 KORU 授权与只减原仓检查均通过。原生旧库按下方 7 次调用复验 20/20。 |
| `cfd07eaa` | 首次预验后前 4 笔的 4 个文件定向回放 41/41。 |
| `6f04cf1d` | 9 个文件定向回放 103/103，覆盖首个候选 4 个失败单测分片的全部失败题名。RPI、跨所保证金原号复查与组合加权均价 3 个文件完整回放 235/235。 |
| `160609d0` | 11 个文件定向回放通过 178/178，隔离旧库复验 20/20。两个浏览器文件通过 19/20，一键平衡和 PEPE 原失败均已通过。[KORU/EWY 恢复可见性时的调仓按钮](../../web/browser/crossex-pairs-import.test.mjs#L200)禁用断言曾失败，未改动用例单独复跑 2/2。 |
| `74bcc6b3` | `pnpm check`、`pnpm lint:ts`（0 违规）、`pnpm build:web` 通过。拒绝提示契约 3/3。重新构建后完整串行回放 `crossex-pairs` 和 `crossex-balance-position`，20/20 通过，含原一键平衡、PEPE 及 KORU/EWY 场景。 |

各定向集有重叠，分别记录，不累计。首次预验前按顶层题名核对[单事务回滚](../../test/crossex-execution.test.ts#L2862)、[手动继续等价差](../../test/crossex-koru-veto-balance.test.ts#L135)、[核零前同号早到](../../test/crossex-koru-veto.test.ts#L550)，覆盖 47 个文件质量集中的全部 3 个根因、5 项失败。另核对 [CX-KORU-PLAN-GATE](../../test/crossex-auto-resume.test.ts#L1050)、[CX-KORU-PAUSE-HEDGE](../../test/crossex-auto-resume.test.ts#L1102) 与 [CX-FLAT-INTEGRATED](../../test/crossex-balance-settlement.test.ts#L925)。

### 旧库复现

以下命令复现 `1f6f2aa0` 的旧库回放，须在项目外隔离回放程序的根目录运行。程序与旧版 SQLite 样本不随仓库分发。

```powershell
$sha = '1f6f2aa05d2f9f2e6fa3f458a5369bca988b938d'
foreach ($mode in 'bare','fresh','manual','control') {
  node accept-delivery.mjs check $sha $mode
  if ($LASTEXITCODE -ne 0) { throw "旧库回放失败 $mode" }
}
node koru-old/handoff-http.mjs check $sha versioned
node koru-old/handoff-http.mjs check $sha refusals
node koru-old/handoff-delay.mjs check $sha versioned
```

### 仓库内定向复现

在仓库根目录使用 Windows 原生 Node、隔离账本和替身交易所运行。命令按风险分组，供重新验证。浏览器回放在构建后运行，核对 1280 和 390 宽度的操作、请求次数与原号。

```powershell
node --test test/crossex-rpi.test.ts test/crossex-ws-evidence.test.ts test/crossex-portfolio-entry.test.ts
node --test --test-name-pattern="CX-KORU-GUARD|双 FOK 真实接线|端到端.*openCrossEx|单批双原号先核清 IOC|撤单仅受理且 IOC 未知|停止后撤单受理|跨版本兼容恢复" test/crossex-auto-resume.test.ts test/crossex-execution.test.ts test/crossex-portfolio-entry.test.ts test/crossex-rpi.test.ts
node --test --test-name-pattern="CX-KORU-BETWEEN|人工继续后首次核仓暂缺|自动复查必须核对最近的零成交原号" test/crossex-ws-evidence.test.ts test/crossex-ws-margin.test.ts
node --test test/crossex-balance-settlement.test.ts test/crossex-koru-veto.test.ts test/crossex-auto-conflict.test.ts test/crossex-ws-margin.test.ts
node --import=./scripts/test-stdout-guard.mjs --test --test-name-pattern="CX-KORU-PLAN-GATE|CX-KORU-PAUSE-HEDGE|CX-FLAT-INTEGRATED" test/crossex-auto-resume.test.ts test/crossex-balance-settlement.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-portfolio.test.ts test/crossex-position-epoch.test.ts test/crossex-refactor-replay.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-balance-identity.test.ts test/crossex-balance-settlement.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-auto-resume.test.ts test/crossex-ws-residual.test.ts test/crossex-koru-lifecycle.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-koru-veto.test.ts test/crossex-koru-veto-reads.test.ts test/crossex-koru-veto-balance.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-amount-hedge.test.ts test/crossex-amount-koru.test.ts test/crossex-evidence-facts.test.ts test/crossex-ws-settlement.test.ts
node --import=./scripts/test-stdout-guard.mjs --test --test-name-pattern="缩量子单普通撤单结算|原始或已解析的同单成交超量" test/crossex-portfolio-adl.test.ts test/crossex-execution.test.ts
node --import=./scripts/test-stdout-guard.mjs --test --test-name-pattern="CX-FIXTURE-CLOCK|CX-KILL-FENCE|CX-PENDING-OVERLAP" test/crossex-execution.test.ts test/crossex-exec-r3-audit.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-auto-conflict.test.ts test/crossex-ws-margin.test.ts test/crossex-ws-positions.test.ts test/crossex-ws-reconnect.test.ts
node --import=./scripts/test-stdout-guard.mjs --test --test-name-pattern="verifyReconcile 单事务原子回滚|手动继续等价差确认时一次原号挂单|核零前同号早到" test/crossex-execution.test.ts test/crossex-koru-veto-balance.test.ts test/crossex-koru-veto.test.ts
node --import=./scripts/test-stdout-guard.mjs --test --test-name-pattern="CX-AMOUNT-AVG|CX-KORU-GUARD|CX-KORU-PRIVATE" test/crossex-ws-cancel.test.ts test/crossex-ws-hedge.test.ts
node --test --test-concurrency=1 --test-name-pattern="双 FOK 冲突解困|resolve-conflict 失败路径" test/crossex-execution.test.ts test/crossex-rpi.test.ts
node --import=./scripts/test-stdout-guard.mjs --test test/crossex-setup.test.ts test/crossex-service-boundaries.test.ts test/crossex-rebalance-receipt.test.ts
node --test test/crossex-refusal-contract.test.ts
node --import=./scripts/test-stdout-guard.mjs --test web/test/crossex-confirm.test.mjs web/test/crossex-form.test.mjs web/test/domain-trade-requests.test.mjs
node --import=./scripts/test-stdout-guard.mjs --test web/test/crossex-portfolio.test.mjs web/test/crossex-write-balance.test.mjs web/test/crossex-write-drafts.test.mjs web/test/crossex-revoke.test.mjs
```

最终增量的两个浏览器文件按以下命令串行复验。

```powershell
pnpm build:web
node --test --test-concurrency=1 --test-timeout=90000 --test-reporter=spec web/browser/crossex-pairs.test.mjs web/browser/crossex-balance-position.test.mjs
```

首次预验前的 13 文件联合浏览器回放使用以下命令。

```powershell
pnpm build:web
node --test --test-concurrency=2 --test-timeout=90000 --test-reporter=spec web/browser/crossex-balance-position.test.mjs web/browser/crossex-balance.test.mjs web/browser/crossex-pairs.test.mjs web/browser/crossex-portfolio.test.mjs web/browser/crossex-recovery-drafts.test.mjs web/browser/crossex-recovery-receipt.test.mjs web/browser/crossex-recovery.test.mjs web/browser/crossex-insights.test.mjs web/browser/crossex-adl.test.mjs web/browser/crossex-revoke.test.mjs web/browser/crossex-seal.test.mjs web/browser/crossex-adl-ranks.test.mjs web/browser/crossex-orders.test.mjs
```

本地定向验收仅覆盖对应提交与用例。未连接实盘，未部署服务器。第一次候选预验未通过，本轮结论仅允许对修复后的候选重新预验。Linux 全量测试交由候选 CI 执行，正式 CI、远端版本与签名发布结果另行核验。

## 停发与回退

遇到无法排除重复成交、换仓误操作、只减预算丢失、过期写入或旧账无法安全交接时，先停发并保留现场。不得用查无、超时、撤单回执或两腿数量相等替代原号核清。

1. 逐户暂停新委托、自动恢复和调仓。核对所有在途客户号、受理号、累计成交和逐笔，保留冲突证据、命令回执、预扣与冷却记录。
2. 核实全户两腿身份、共享份额与残腿归属，记录人工交接结果。未决项保持待核，禁止清账、换号补发或绕过交接。
3. 备份原账本、配置与审查证据，核实可恢复后再回退至已确认签名的 `v0.430.4`（`e8a9fafebd9429069179262ec6aae07aeece3b43`）。实施前方案中的 `v0.430.2` 保留为原始对照和旧库样本。
4. 旧版仍有本批修复前的资金风险，可能无法辨认新增证据。未核清或无法恢复的任务继续停发，禁止自动续跑。待原号、持仓、残腿、账户锁与交接均核实后，由人工重新确认。

## 回归登记

以下按 `74bcc6b3` 登记 72 项 P0 和 43 项 P1 的主用例。另有 23 项 P2 在各阶段表内登记。登记检查验证题名和入口，实际运行结果与独立复核范围见上文。

~~~quality
{
  "reviewed": "74bcc6b320fabcdbbf43ff7d9a188f5475dfdab3",
  "findings": [
    {"id":"CX-POS-REPAIR","severity":"P0","cause":"residual-position-identity","file":"test/crossex-portfolio.test.ts","title":"CX-POS-REPAIR 平仓残腿同量换号后重启不得只减新空仓或共享腿"},
    {"id":"CX-POS-KORU","severity":"P0","cause":"koru-reduction-identity","file":"test/crossex-ws-residual.test.ts","title":"CX-POS-KORU 关闭回补后重启也不得只减同量换号的空仓"},
    {"id":"CX-POS-BALANCE","severity":"P0","cause":"legacy-balance-preview-identity","file":"test/crossex-balance-identity.test.ts","title":"CX-POS-BALANCE 旧式一键平衡只减与补齐均拒绝预览后或临发前同量换仓"},
    {"id":"CX-FILL-AMOUNT","severity":"P0","cause":"terminal-fill-amount","file":"test/crossex-amount-hedge.test.ts","title":"CX-FILL-AMOUNT 普通 Maker 满成逐笔与原号均价冲突时禁止发出 98 份对冲，重启保留原单"},
    {"id":"CX-HEDGE-VETO","severity":"P0","cause":"koru-hedge-refusal-evidence","file":"test/crossex-koru-veto.test.ts","title":"CX-HEDGE-VETO KORU 同步拒单前的无客户号逐笔阻止换号再次开空"},
    {"id":"CX-KORU-RETRY","severity":"P0","cause":"koru-reduction-cooldown","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-RETRY 只减回执丢失重启后须等满冷却再开仓，新批拒单仍先补齐"},
    {"id":"CX-SCHEDULER","severity":"P1","cause":"unbound-rebalance-wakeup","file":"test/crossex-setup.test.ts","title":"CX-SCHEDULER 未绑定账户拒绝启用自动调仓，重启残留配置有界等待且允许关闭"},
    {"id":"CX-HISTORY","severity":"P1","cause":"pagination-total-continuity","file":"test/crossex-service-boundaries.test.ts","title":"CX-HISTORY 委托与成交分页沿用已报总数，缺头空页或短页不能误报完整"},
    {"id":"CX-FRESHNESS","severity":"P1","cause":"account-response-deadline","file":"web/test/crossex-portfolio.test.mjs","title":"CX-FRESHNESS 请求耗时和服务端年龄各计一次，回拨、休眠与连续竞争不重置截止时间"},
    {"id":"CX-POS-FILL-TIME","severity":"P0","cause":"position-opened-after-fill","file":"test/crossex-refactor-replay.test.ts","title":"CX-POS-FILL-TIME 完整逐笔早于新仓即拒绝首轮及重启后补单，不能以撤余时间追认"},
    {"id":"CX-POS-REVOKE","severity":"P0","cause":"revoked-batch-first-hedge","file":"test/crossex-refactor-replay.test.ts","title":"CX-POS-REVOKE 暂停或停止后只对原持仓及时减险，同量换号不得发送首轮只减单"},
    {"id":"CX-POS-EPOCH","severity":"P0","cause":"portfolio-position-observation","file":"test/crossex-portfolio.test.ts","title":"CX-POS-EPOCH 并发读到共享腿换号后旧快照不得批准首轮或修复，对其他合约换号不误拦"},
    {"id":"CX-VETO-READ","severity":"P0","cause":"koru-account-read-veto","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-READ 对冲与补齐重读挂单列表时保留仅出现一次的原号成交反证"},
    {"id":"CX-VETO-ZERO","severity":"P0","cause":"koru-zero-terminal-veto","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-ZERO 回号后已核零的拒单收到迟到成交不得换号补发或重复入账"},
    {"id":"CX-VETO-UID","severity":"P0","cause":"koru-veto-account-scope","file":"test/crossex-koru-veto-balance.test.ts","title":"CX-VETO-UID 同一 UID 换凭据并重启后仍能按旧拒单号否决重复卖出"},
    {"id":"CX-VETO-REDUCE","severity":"P0","cause":"koru-reduce-refusal-evidence","file":"test/crossex-koru-veto-balance.test.ts","title":"CX-VETO-REDUCE 手动只减和平仓补齐均保留早到候选及拒后迟到原号"},
    {"id":"CX-AMOUNT-ORDER","severity":"P0","cause":"settled-fill-amount-retention","file":"test/crossex-amount-hedge.test.ts","title":"CX-AMOUNT-ORDER 核清前后先报的累计金额须与迟到末笔核对，真实冲突不得补发对冲"},
    {"id":"CX-AMOUNT-KORU","severity":"P0","cause":"koru-first-leg-amount","file":"test/crossex-amount-koru.test.ts","title":"CX-AMOUNT-KORU Gate 核清后才补齐逐笔，冲突阻止临发且重启不再恢复"},
    {"id":"CX-AMOUNT-FLOOR","severity":"P0","cause":"partial-trade-amount-floor","file":"test/crossex-amount-hedge.test.ts","title":"CX-AMOUNT-FLOOR 已见逐笔金额超出终态可解释上限，不得按偏低均价发出 98 份对冲"},
    {"id":"CX-KORU-GUARD","severity":"P0","cause":"koru-dispatch-position-epoch","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-GUARD 对冲和补空意图落盘后复核全户，换号撤权，数量不同只阻止当次发送"},
    {"id":"CX-KORU-BOTH","severity":"P0","cause":"koru-recovery-both-legs","file":"test/crossex-ws-residual.test.ts","title":"CX-KORU-BOTH 分批增仓后重启核对已有空腿，换号或多仓缺证均不得补空"},
    {"id":"CX-RETRY-PROGRESS","severity":"P0","cause":"koru-net-progress-budget","file":"test/crossex-auto-resume.test.ts","title":"CX-RETRY-PROGRESS 开仓 IOC 同步和重启后核清的零头均计入同进度三次只减，第二次等满 30 秒"},
    {"id":"CX-RETRY-LEGACY","severity":"P0","cause":"legacy-reduction-charge-proof","file":"test/crossex-auto-resume.test.ts","title":"CX-RETRY-LEGACY 旧版或错批只减先核清原号，缺少预扣依据后撤销续开并交人工"},
    {"id":"CX-BALANCE-STALE","severity":"P0","cause":"balance-position-epoch","file":"test/crossex-balance-identity.test.ts","title":"CX-BALANCE-STALE 其他会话已观察换仓，回读原持仓号不能恢复只减或补齐授权"},
    {"id":"CX-PREVIEW-GUARD","severity":"P0","cause":"balance-live-risk-guard","file":"test/crossex-balance-identity.test.ts","title":"CX-PREVIEW-GUARD 平衡临发按新挂单、目标杠杆和可用保证金复核，缺保证金仍可只减"},
    {"id":"CX-POS-SKEW","severity":"P1","cause":"partial-cancel-fill-clock","file":"test/crossex-refactor-replay.test.ts","title":"CX-POS-SKEW 可信撤余查单早逐笔一毫秒仍可核实新仓，超过逐笔则拒绝"},
    {"id":"CX-VETO-LOCAL","severity":"P1","cause":"undispatched-koru-veto-origin","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-LOCAL 临发已明确拦截的新号不能因无客户号候选遮住旧拒单争议"},
    {"id":"CX-KORU-WAIT","severity":"P1","cause":"koru-wait-position-basis","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-WAIT 双 FOK 空仓首成交等价差时保存原仓，换仓不得补空，同仓可只减"},
    {"id":"CX-RETRY-LATE-ZERO","severity":"P1","cause":"koru-late-zero-count","file":"test/crossex-auto-resume.test.ts","title":"CX-RETRY-LATE-ZERO 自动补空同步或跨重启核零均按原号计一次，连续三次后只减"},
    {"id":"CX-PREVIEW-ORDER","severity":"P1","cause":"balance-preview-race","file":"test/crossex-balance-identity.test.ts","title":"CX-PREVIEW-ORDER 同会话旧平衡预览晚返回不能顶掉新预览，其他会话互不覆盖"},
    {"id":"CX-BALANCE-COMPLETE","severity":"P1","cause":"balance-settlement-completeness","file":"test/crossex-balance-identity.test.ts","title":"CX-BALANCE-COMPLETE 一键平衡成交后首次、延迟、人工和重启核仓均拒绝截断的持仓或挂单"},
    {"id":"CX-FRESH-CONFIRM","severity":"P1","cause":"account-age-at-dispatch","file":"web/browser/crossex-portfolio-confirm.test.mjs","title":"CX-FRESH-CONFIRM 二次验证通过时账户已过期不得重放，现场新鲜才沿用原号启动，1280 / 390"},
    {"id":"CX-POS-INITIAL","severity":"P0","cause":"first-order-position-window","file":"test/crossex-portfolio.test.ts","title":"CX-POS-INITIAL 首腿取价前锁定目标腿，迟到旧快照不能批准同量换仓后的首单"},
    {"id":"CX-POS-PARTIAL","severity":"P0","cause":"partial-shared-position-veto","file":"test/crossex-portfolio.test.ts","title":"CX-POS-PARTIAL 共享腿异号缺建仓时间或时间变化缺编号，旧读数不能授权首轮只减"},
    {"id":"CX-KORU-GUARD-PLAN","severity":"P0","cause":"koru-plan-position-guard","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-GUARD 首腿、双 FOK 对冲与挂单 IOC 临发遇换号均停发，独立于自动续跑"},
    {"id":"CX-KORU-GUARD-NEXT","severity":"P0","cause":"koru-next-batch-identity","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-GUARD 首批配平后先验原仓和更新时间，换号或缺证不得平下一批"},
    {"id":"CX-KORU-WAIT-FIRST","severity":"P0","cause":"koru-first-position-observation","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-WAIT 空仓首成交等待核仓时换号，不得按最后读数重新建立原仓依据"},
    {"id":"CX-KORU-BOTH-PARTIAL","severity":"P0","cause":"koru-partial-short-identity","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-BOTH 空仓起开后部分空腿已经成交，重启换号不得再卖，原仓只补余量"},
    {"id":"CX-KORU-GUARD-RESTORE","severity":"P0","cause":"koru-revoke-restore-on-replacement","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-GUARD 只减取价或排队时 Gate 换号永久撤销回补，重启只可减原空腿"},
    {"id":"CX-KORU-WAIT-QUOTE","severity":"P1","cause":"koru-position-before-quote-refresh","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-WAIT 第五次核仓成功即保存首仓，随后刷新盘口失败或过期可按原仓恢复"},
    {"id":"CX-VETO-PENDING","severity":"P0","cause":"koru-read-lifetime","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-PENDING 被替换的预览或提前失败的行情仍须等账户反证返回才允许补发"},
    {"id":"CX-VETO-CREDENTIAL","severity":"P0","cause":"koru-credential-rotation-read","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-CREDENTIAL 同户换凭据核验失败也须保留原号成交，异户和空页可正常重试"},
    {"id":"CX-VETO-BEFOREID","severity":"P0","cause":"koru-ack-candidate-conflict","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-BEFOREID 回号前同户同合约错客户号成交须在受理号一致时拦截核零"},
    {"id":"CX-VETO-LEGACY-MANUAL","severity":"P0","cause":"legacy-manual-zero-index","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-LEGACY-MANUAL 旧库手动补齐或只减核零后丢失索引须停止补发并允许全平交接"},
    {"id":"CX-VETO-DECIMAL","severity":"P1","cause":"koru-zero-quantity-format","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-DECIMAL 查单与历史的等值小数零回声不阻止合法补齐"},
    {"id":"CX-AMOUNT-AVG","severity":"P0","cause":"same-quantity-average-conflict","file":"test/crossex-amount-koru.test.ts","title":"CX-AMOUNT-AVG Gate 临发前同号终态均价冲突，省略累计金额也不按 9.971 卖出"},
    {"id":"CX-BALANCE-FLAT","severity":"P0","cause":"balance-flat-state-transition","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-FLAT 空腿曾建仓或原仓曾归零，迟到旧读数不能恢复补齐和只减授权"},
    {"id":"CX-BALANCE-SAME-TIME","severity":"P0","cause":"balance-same-millisecond-risk","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-SAME-TIME 同毫秒旧请求晚到不能覆盖较新挂单、杠杆、保证金和归零证据"},
    {"id":"CX-BALANCE-LEGACY-COMPLETE","severity":"P1","cause":"legacy-maker-b-settlement","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-LEGACY-COMPLETE B 腿挂单任务的旧式平衡人工和重启核仓均拒绝截断列表"},
    {"id":"CX-BALANCE-AFTER","severity":"P1","cause":"manual-balance-post-fill-identity","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-AFTER 手动平衡成交后原仓换号或丢失身份，首次、人工和重启核仓均保留原号"},
    {"id":"CX-RETRY-BOOKED","severity":"P0","cause":"koru-booked-reduction-cooldown","file":"test/crossex-auto-resume.test.ts","title":"CX-RETRY-BOOKED 旧版只减已入账仍有累计量和次数，错批或缺预扣不能在核仓后续开"},
    {"id":"CX-RETRY-LEGACY-ZERO","severity":"P1","cause":"legacy-auto-hedge-zero-count","file":"test/crossex-auto-resume.test.ts","title":"CX-RETRY-LEGACY-ZERO 旧版第三笔自动补空未标记原号，重启仅查原号，核零后不再卖开"},
    {"id":"CX-DRAFT-STALE","severity":"P1","cause":"concurrent-rule-draft-edit","file":"web/browser/crossex-recovery-drafts.test.mjs","title":"CX-DRAFT-STALE 编辑期间另一端更新调仓规则，填回旧值仍保留草稿和更新提示"},
    {"id":"CX-FRESH-REVOKE","severity":"P1","cause":"revoke-after-account-expiry","file":"web/browser/crossex-revoke.test.mjs","title":"CX-FRESH-REVOKE 停用确认期间账户到期重绘仍能撤销 ADL 和自动调仓，过期不能重新开启"},
    {"id":"CX-FLAT-HANDOFF","severity":"P1","cause":"legacy-flat-reduction-handoff","file":"test/crossex-auto-resume.test.ts","title":"CX-FLAT-HANDOFF 旧版只减原号核清且本账已平，重启只停发，显式双读交接才终止"},
    {"id":"CX-POS-SEGMENT","severity":"P0","cause":"generic-first-held-segment","file":"test/crossex-refactor-replay.test.ts","title":"CX-POS-SEGMENT 全平后首个非空仍为旧仓号，后续换仓不得对冲或重启补单"},
    {"id":"CX-KORU-SEGMENT","severity":"P0","cause":"koru-first-held-segment","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-SEGMENT 全平重开逐腿固定首次非空回报，首见旧号后换仓或补证不得放行"},
    {"id":"CX-KORU-PRIVATE","severity":"P0","cause":"koru-private-ioc-account-veto","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-PRIVATE 私有快路 IOC 临发核对全户换号及数量反证，原仓不增加查仓"},
    {"id":"CX-VETO-PREVIEW-EARLY","severity":"P0","cause":"pre-refusal-preview-read","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-PREVIEW-EARLY 首次拒单前启动的旧预览在返回前后都能阻止重复补空"},
    {"id":"CX-VETO-RAW","severity":"P0","cause":"pre-ack-raw-order-evidence","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-RAW 回号前错客户号委托的原始成交线索按受理号否决核零"},
    {"id":"CX-VETO-DECIMAL-INVALID","severity":"P0","cause":"invalid-zero-execution-fields","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-DECIMAL-INVALID 小数零与无效执行字段并存时历史解析失败仍须停止补发"},
    {"id":"CX-VETO-LEGACY-H","severity":"P0","cause":"legacy-unindexed-koru-hedge-zero","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-LEGACY-H 旧库对冲核零后尚未记次且查单省略 FOK 时重启停止补发"},
    {"id":"CX-VETO-MAKER-B-PREVIEW","severity":"P0","cause":"maker-b-balance-refusal-read","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-PREVIEW-EARLY 挂单腿为 B 的任务走旧式一键平衡时保留早期预览反证"},
    {"id":"CX-VETO-MAKER-B-LEGACY","severity":"P0","cause":"maker-b-legacy-balance-zero","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-LEGACY-MANUAL 挂单腿为 B 的旧库手动补齐核零后缺少索引须停止补发"},
    {"id":"CX-BALANCE-AFTER-OPEN","severity":"P0","cause":"manual-balance-first-opening-identity","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-AFTER-OPEN 分次补齐首次建仓后固定仓号，重启仅能补原仓剩余量"},
    {"id":"CX-BALANCE-AFTER-ZERO","severity":"P0","cause":"manual-balance-zero-residual-identity","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-AFTER-ZERO 后续平衡单核零保留已证余仓，重启后不能沿用换仓前的归属"},
    {"id":"CX-AMOUNT-UNTIMED","severity":"P0","cause":"untimed-order-average-veto","file":"test/crossex-amount-koru.test.ts","title":"CX-AMOUNT-UNTIMED Gate 同量矛盾均价缺失或带错时间，核单前及临发前都不得按争议价卖出"},
    {"id":"CX-AMOUNT-REORDER","severity":"P0","cause":"out-of-order-progress-average","file":"test/crossex-amount-hedge.test.ts","title":"CX-AMOUNT-REORDER 普通挂单进度前进后旧累计量改价仍停发，重复回声不影响正常对冲"},
    {"id":"CX-AMOUNT-KORU-PRECISION","severity":"P0","cause":"koru-maker-progress-average-precision","file":"test/crossex-amount-koru.test.ts","title":"CX-AMOUNT-REORDER 快速 Maker 与 RPI 重启后仍按较细均价核对部分成交及撤余逐笔"},
    {"id":"CX-RETRY-NEXT-REJECT","severity":"P1","cause":"koru-prior-reduction-next-rejection","file":"test/crossex-auto-resume.test.ts","title":"CX-RETRY-NEXT-REJECT 只减冷却结束后新批 Gate 同步拒单，重启复核不把上批原号当作缺证"},
    {"id":"CX-KORU-ZERO-TIME","severity":"P1","cause":"koru-zero-cancel-fill-time","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-ZERO-TIME 已有仓位零成交撤单不产生新的成交时间，保留原暂停原因"},
    {"id":"CX-KORU-SHORT-RECOVER","severity":"P1","cause":"koru-first-short-restart-basis","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-SHORT-RECOVER 首次空腿原号跨重启核清，只有原仓证据完整才续批或补齐余量"},
    {"id":"CX-BALANCE-AFTER-PERSIST","severity":"P1","cause":"manual-balance-lag-veto-retention","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-AFTER-PERSIST 挂单或数量滞后不能掩盖换仓反证，重启回流原号仍待核"},
    {"id":"CX-BALANCE-REJECT-REPREVIEW","severity":"P1","cause":"manual-balance-rejected-preview-basis","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-REJECT-REPREVIEW 分次只减临发未发后恢复上次观察起点，只允许原仓重试"},
    {"id":"CX-FRESH-SEAL","severity":"P1","cause":"manual-seal-account-expiry","file":"web/browser/crossex-seal.test.mjs","title":"CX-FRESH-SEAL 账户满 6000 毫秒时无论是否重绘都不封存，5999 毫秒确认仅封存原号一次"},
    {"id":"CX-VETO-BEFORE-ZERO","severity":"P0","cause":"invalid-fields-before-zero-evidence","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-DECIMAL-INVALID 回号前及核零前后同原号的非法执行字段均阻止换号补发"},
    {"id":"CX-VETO-LATE-CANDIDATE","severity":"P0","cause":"late-unbound-preview-candidate","file":"test/crossex-koru-veto-reads.test.ts","title":"CX-VETO-PREVIEW-EARLY 同户无客户号的候选成交在同步拒绝前后返回均保留原号待核"},
    {"id":"CX-AMOUNT-LEGACY","severity":"P0","cause":"legacy-intermediate-average","file":"test/crossex-amount-hedge.test.ts","title":"CX-AMOUNT-LEGACY 旧库中间累计金额可证的改价在部分撤余前后都阻止对冲，同价及合法舍入仍入账一次"},
    {"id":"CX-AMOUNT-ROUND-CHAIN","severity":"P0","cause":"nontransitive-average-rounding","file":"test/crossex-amount-hedge.test.ts","title":"CX-AMOUNT-ROUND-CHAIN 同量均价的相邻舍入不传递，乱序到达仍阻止按争议价对冲"},
    {"id":"CX-KORU-SHORT-MISSING","severity":"P0","cause":"first-short-account-read-failure","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-SHORT-MISSING 首次空腿核清后读失败或数量落后不算补齐失败，重启按原号确认后只补余量"},
    {"id":"CX-BALANCE-EARLY","severity":"P0","cause":"manual-first-account-during-lookup","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-EARLY 查原号期间已观察到首仓，核仓断线重启不得认领同量新仓"},
    {"id":"CX-BALANCE-CONFIRM-PERSIST","severity":"P0","cause":"manual-pre-dispatch-position-conflict","file":"test/crossex-balance-settlement.test.ts","title":"CX-BALANCE-CONFIRM-PERSIST 确认及临发换仓反证先落盘，拒绝重启后旧号回流仍停发"},
    {"id":"CX-KORU-SHORT-REPAIR","severity":"P1","cause":"automatic-first-short-order-link","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-SHORT-REPAIR Maker 和 RPI 核零后自动 FOK 首次建空，仅按原批次和实际成交时间认仓"},
    {"id":"CX-FLAT-BALANCE","severity":"P1","cause":"manual-flat-reduction-handoff","file":"test/crossex-balance-settlement.test.ts","title":"CX-FLAT-BALANCE 手动只减核平后缺旧仓依据或已见换仓，只能按本组版本双读交接并保留原号"},
    {"id":"CX-VETO-FIELDS","severity":"P0","cause":"missing-status-invalid-execution","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-FIELDS 缺状态和累计量的非法执行字段在回号前后均阻止核零补发"},
    {"id":"CX-AMOUNT-TERMINAL","severity":"P0","cause":"implicit-full-quantity-average","file":"test/crossex-amount-hedge.test.ts","title":"CX-AMOUNT-TERMINAL 普通 Maker 与 FOK 满成省略累计量仍按全部均价核单，两序及合法舍入对照"},
    {"id":"CX-KORU-FIRST-SEEN","severity":"P0","cause":"first-short-identity-before-full-size","file":"test/crossex-koru-lifecycle.test.ts","title":"CX-KORU-FIRST-SEEN 首次建空数量未齐就固定首份非空身份，核清后重启只接受同一仓"},
    {"id":"CX-MANUAL-TRUNCATED","severity":"P0","cause":"manual-truncated-position-observation","file":"test/crossex-balance-settlement.test.ts","title":"CX-MANUAL-TRUNCATED 截断回包保留手动平衡原仓反证，缺行和同仓均须完整重读"},
    {"id":"CX-VETO-BOUND-ECHO","severity":"P1","cause":"bound-retry-echo-as-old-refusal","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-BOUND-ECHO 已绑定补单的无客户号回声只核对本单且不能掩盖歧义或重复成交"},
    {"id":"CX-KORU-STOP-BASIS","severity":"P1","cause":"inflight-plan-basis-after-stop","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-STOP-BASIS 暂停或停止只核在途原批，首次建空可核清，已换仓不放行下一批"},
    {"id":"CX-KORU-MANUAL-RESUME","severity":"P1","cause":"manual-hedge-basis-after-match","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-MANUAL-RESUME 旧账本手动补空保留确认时两腿身份，配平后核实原仓才续批"},
    {"id":"CX-BALANCE-SOURCE","severity":"P1","cause":"revoked-automatic-close-source","file":"test/crossex-ws-residual.test.ts","title":"CX-BALANCE-SOURCE 自动平仓回补撤权后仅核原号，重启区分已成、核零和缺失来源"},
    {"id":"CX-KORU-CONFLICT-BASIS","severity":"P1","cause":"full-fill-recheck-short-basis","file":"test/crossex-auto-conflict.test.ts","title":"CX-KORU-CONFLICT-BASIS 满成冲突重启双读后只沿用本批原空腿，缺证、异号或错批不得续单"},
    {"id":"CX-KORU-BETWEEN","severity":"P1","cause":"between-batch-position-pause","file":"test/crossex-ws-margin.test.ts","title":"CX-KORU-BETWEEN 已核完批后换仓暂停并撤权，重启和手动继续不能认领新仓"},
    {"id":"CX-VETO-DIRECTED","severity":"P0","cause":"directed-order-identity-conflict","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-DIRECTED 定向回执和原号查单的身份冲突只作反证，重启也不能核零补发"},
    {"id":"CX-MANUAL-INHERIT","severity":"P0","cause":"manual-residual-late-identity","file":"test/crossex-balance-settlement.test.ts","title":"CX-MANUAL-INHERIT 上一笔余仓的迟到换仓反证不能被下一笔核仓或重启覆盖"},
    {"id":"CX-KORU-TRUNCATED","severity":"P0","cause":"automatic-truncated-position-veto","file":"test/crossex-ws-residual.test.ts","title":"CX-KORU-TRUNCATED 补空、回补和只减的截断列表只可否决，重启不可绕过异号"},
    {"id":"CX-VETO-SETTLED-ECHO","severity":"P1","cause":"settled-repair-echo-before-close","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-SETTLED-ECHO 补单入账至关账前只排除已核实的无客户号回声"},
    {"id":"CX-FLAT-ZERO","severity":"P1","cause":"manual-flat-intermediate-zero","file":"test/crossex-balance-settlement.test.ts","title":"CX-FLAT-ZERO 分次手动只减夹一笔已核零，须逐笔核对原意图、受理号和执行账才能交接"},
    {"id":"CX-FLAT-CLOSE","severity":"P1","cause":"manual-flat-close-side","file":"test/crossex-balance-settlement.test.ts","title":"CX-FLAT-CLOSE 平仓首腿已卖出，手动买回全部空腿后只终止对应组合并保留换仓反证"},
    {"id":"CX-FLAT-PRUNE","severity":"P1","cause":"manual-flat-receipt-pruning","file":"test/crossex-balance-settlement.test.ts","title":"CX-FLAT-PRUNE 未结任务保留已受理的手动平衡回执，已丢失且无直接依据的旧账拒绝交接"},
    {"id":"CX-KORU-PAUSE-RECOVERY","severity":"P0","cause":"pending-recovery-basis-after-pause","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-PAUSE-RECOVERY 待核暂停只撤权，换号重启和旧号回流都不能补空，同仓须明确确认"},
    {"id":"CX-KORU-CONFLICT-RESTART","severity":"P0","cause":"cleared-maker-conflict-restart-identity","file":"test/crossex-auto-conflict.test.ts","title":"CX-KORU-CONFLICT-RESTART 满成冲突核清前后见到换仓立即撤权，重启读回原号也不得续批"},
    {"id":"CX-MANUAL-LATE","severity":"P0","cause":"successive-residual-late-identity","file":"test/crossex-balance-settlement.test.ts","title":"CX-MANUAL-LATE 下一笔核仓后才返回的异号仍否决同批余仓，重启不能续减"},
    {"id":"CX-KORU-RECONNECT","severity":"P0","cause":"between-batch-reconnect-revocation","file":"test/crossex-ws-margin.test.ts","title":"CX-KORU-RECONNECT 批间重连换仓或缺号须撤权，旧号回流重启不续批，同仓正常完成"},
    {"id":"CX-KORU-PLAN-TRUNC","severity":"P0","cause":"paused-plan-truncated-observation","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-PLAN-TRUNC 暂停和人工补对冲期间截断列表先见异号，重启不得误认原仓或续发"},
    {"id":"CX-KORU-PLAN-LATE","severity":"P1","cause":"paused-plan-late-first-short","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-PLAN-LATE 暂停或停止的原批迟到核空只认首见仓号，核清后不自动续发"},
    {"id":"CX-KORU-BETWEEN-SLICES","severity":"P1","cause":"completed-split-hedge-identity-change","file":"test/crossex-ws-margin.test.ts","title":"CX-KORU-BETWEEN 挂单对冲部分成交撤余再自动补齐，批间换仓或缺号暂停撤权，同仓可续批"},
    {"id":"CX-FLAT-INTEGRATED","severity":"P1","cause":"same-original-position-double-conflict","file":"test/crossex-balance-settlement.test.ts","title":"CX-FLAT-INTEGRATED 同一原仓异号双记后只准人工终止，仅上笔冲突或摘要不符仍待核"},
    {"id":"CX-VETO-POST-UID","severity":"P1","cause":"execution-post-missing-uid","file":"test/crossex-koru-veto.test.ts","title":"CX-VETO-POST-UID 定向回执含执行事实须核户，缺户裸回号仍可按原号查单"},
    {"id":"CX-KORU-PLAN-GATE","severity":"P0","cause":"gate-change-while-first-short-pending","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-PLAN-GATE 空腿在途见 Gate 换仓，旧号回流后重启不能结批或恢复剩余计划"},
    {"id":"CX-KORU-PAUSE-HEDGE","severity":"P1","cause":"paused-automatic-hedge-receipt","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-PAUSE-HEDGE 自动补空发出后暂停，迟到原号只核原仓，换号或缺证均不得结批续发"},
    {"id":"CX-KORU-GUARD-AUTO","severity":"P0","cause":"automatic-hedge-veto-without-revocation","file":"test/crossex-auto-resume.test.ts","title":"CX-KORU-GUARD-AUTO 自动补空临发或在途见 Gate 换号即撤权，旧号回流只核已发原单"},
    {"id":"CX-KORU-IOC-FIRST","severity":"P1","cause":"single-batch-first-ioc-before-maker-terminal","file":"test/crossex-rpi.test.ts","title":"单批双原号先核清 IOC 仍须等首腿终态，缺发送依据、错原号或同量新仓不得结清"},
    {"id":"CX-POS-BALANCE-MANUAL","severity":"P1","cause":"manual-settlement-after-original-revocation","file":"web/browser/crossex-balance-position.test.mjs","title":"CX-POS-BALANCE-MANUAL 旧批换仓撤权后按新手动原号核仓，确认前后再换仓仍拒绝"}
  ]
}
~~~
