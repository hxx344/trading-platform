# `exdiv-arb`：美股 ETF 除息套利模块（路径 A / B / C）

> **状态**：已实现（含 R3 双路审查与闭环修复）
> **风险等级：R3（高风险）** — 涉及 Binance TradFi 永续与 Hyperliquid HIP-3（`xyz:`）真实资金双腿开平仓下单、账户凭据与并发写边界、L205 同账户跨模块隔离及独立状态库持久化。
> **回滚基线**：`v0.256.0`（`sudo bash install.sh --version v0.256.0`）。

---

## KORU 12/29 事件与单次调仓计划（R3，回滚版本 v0.285.0）

> 已按本节实现，尚未发布；独立审查与发布另行进行。与方案有出入的地方记在《实际做法》小节。

### 背景与数字来源

- KORU（Direxion 3 倍做多韩国）12/14 持有 2,832,553 股 EWY，占净值 54.6%，份额 111,298,482（[Direxion 持仓文件](https://www.direxion.com/holdings/KORU.csv)）。EWY 12/15 每股派 $16.081677，其中普通收益 $5.981802、短期资本利得 $10.099875（[iShares](https://www.ishares.com/us/products/239681/ishares-msci-south-korea-capped-etf)）。KORU 因此收到约 4,555 万美元，须在 12/29 的收益分配中派出。
- 每股推算：全额转派约 $0.41；只转派普通收益部分约 $0.15。12/29 前份额每增加 10%，每股金额少约 9%。Direxion 在美东 12/28 收盘后公布实际数，币安是否免调以临近公告为准。两者公布前本事件的金额都是推算。
- KORU 每个美股收盘按净值重置一次 3 倍敞口。两次收盘之间 `KORU 价格 = 上次收盘价 ×（1 + 3r）`，r 为 EWY 自上次收盘以来的涨跌，所以按上次收盘价配好的股数对冲在下一次收盘前不漂移。币安指数价核对：12/11 收盘到 12/14 收盘 EWY −2.03%、KORU −6.13%，与 3 倍相差 5bp。
- 12/24 纽交所 13:00 提前收盘（[纽交所日历](https://www.nyse.com/trade/hours-calendars)），12/25 休市，26–27 日周末。12/24 13:00 到 12/28 16:00（美东）之间没有重置，这段时间建仓只需在 12/28 收盘后调一次。
- 北京时间对照：锚定收盘 12/25 02:00，调仓收盘 12/29 05:00，切价前最后一次资金费结算 12/29 08:00，切价 12/29 09:00。
- 先例：MUU 12/10（分红 3.67%）的合约贴水在美东 12/9 16:00 收盘后才出现，切价前一小时到 −308bp，19:00 那期资金费 −80bp。所以建仓要早于 12/28 收盘。

### 行为

1. **新增内置事件** `seed-a-koru-ewy-2026-12-29`：路径 A，空 `KORUUSDT`、多 `EWYUSDT`，倍数 3，除息日 2026-12-29，切价美东 12/28 20:00。`leg1.dividendUsd` 取保守情景 0.15，新字段 `dividendHighUsd` 取 0.41。`seeded_v4` 只补入这一条，已有事件、规则、持仓都不动；库里已有同路径、同除息日、同双腿的事件时不重复插入。
2. **推算金额标记**：路径 A、B 事件带 `dividendHighUsd` 即视为「金额为推算」。榜单与预览显示「推算」徽标和高低两档净收益（复用路径 C 的 `netYieldHighBp` 展示）。实盘手动开仓与启用实盘自动规则须勾选「金额未经发行方公告」确认，和「豁免未核实」确认并列，互不替代。用户按公告改写金额并清空 `dividendHighUsd` 后标记消失。门槛与告警一律按 `leg1.dividendUsd`（保守值）计算。
3. **调仓计划** `event.rebalancePlan`（仅路径 A，本期只有 KORU 事件自带）：
   - `leverage`：带符号的日内倍数，KORU 为 3，反向基金为负数。
   - `anchorCloseUtcMs`：锚定收盘，美东 12/24 13:00。`rebalanceCloseUtcMs`：调仓收盘，美东 12/28 16:00。
   - `anchor`、`rebalance`：两次收盘的双腿价格，各含来源（`index` 自动采集或 `manual` 人工录入）与采集时刻。
   - `autoRebalance`：是否在调仓窗口自动执行，默认关闭。
4. **阶段**（按服务器时钟，页面显示倒计时）：

   | 阶段 | 时间 | 行为 |
   | --- | --- | --- |
   | 锚定前 | 早于锚定收盘 | 拒绝按本事件开仓，原因写明此时建仓需要多于一次调仓 |
   | 建仓期 | 锚定收盘后 2 分钟至调仓收盘前 10 分钟 | 允许开仓，对冲腿数量 = `|L| × 首腿实际成交量 × 锚定 KORU 价 ÷ 锚定 EWY 价` |
   | 冻结 | 调仓收盘前 10 分钟至收盘后 2 分钟 | 暂停新开仓，等调仓价落定 |
   | 调仓窗口 | 调仓收盘后 2 分钟起 | 采集调仓价，给出每个持仓的目标数量与差额；可手动预览执行，开启自动时在收盘后 2–30 分钟内执行。此后新开的仓直接以调仓收盘价为锚，记为无需调仓 |
   | 调仓后 | 至切价及平仓 | 比例锁定，平仓沿用现有流程 |

   缺锚定价时建仓期拒绝开仓；缺调仓价时不生成调仓预览。两者都可在页面人工录入（`POST /events/:id/rebalance-plan`，带 `requestId`）。采集到的价格写在事件上；持仓开仓时把所用的锚定价、倍数和目标数量抄到自己的 `hedgePlan` 字段，之后改事件上的锚定价不影响已有持仓。已执行过调仓的持仓不再接受调仓价改动。

   开仓配比的改动点只有一处：现有开仓按 `首腿成交额 × 事件倍数 ÷ 预览参考价` 算对冲数量，带计划的事件改为上表的锚定价公式，其余路径不变。预览里的对冲腿名义额相应显示为按锚定价换算后的数值。

   自动规则：带计划的事件把 `entryLeadMinutes` 上限从 3 天放宽到 7 天，并与建仓期取交集，其余门槛不变。调仓计划的倍数和两个收盘时刻计入 `autoEntryTerms`，采集到的价格不计入，避免自动采价后规则被判为需要复核。
5. **调仓目标**：`新目标 = 旧目标 ×（1 + L·r）÷（1 + r）`，r 为 EWY 调仓收盘价相对锚定价的涨跌，旧目标是开仓时记录在持仓上的 `|L| × 首腿数量 × 锚定价比`。差额 = 新目标 − 当前对冲腿数量，正数加仓、负数只减仓，按合约步长取整。差额名义低于 `max(最小下单额, 对冲腿名义的 0.2%)` 时不下单，记为「偏差低于下限」并视同完成。
6. **交叉校验**：用 KORU 指数价复核 `KORU 调仓价 ÷ 锚定价` 与 `1 + L·r` 的偏差。超过 150bp 时自动调仓拒绝执行并告警，手动预览须额外确认。`1 + L·r ≤ 0.05` 时一律拒绝（基金已接近归零，公式失效）。
7. **调仓执行**：新任务类型 `rebalance`，只含对冲腿一条委托（`legIndex 2`），IOC 限价加滑点保护，接口为 `POST /preview/rebalance` 与 `POST /rebalance`（后者带 `requestId`）。
   - 预览只接受 `positionId`，要求持仓为 `open`，并对差额本身检查最小下单额（现有检查只在开仓预览做）。
   - 受理与开平仓走同一条路：`idempotentReplay`、事务内复核预览未过期、`positionHash` 未变、`checkUnsettled`、账户归属与 `checkSharedBinance`，然后落库任务和订单号、`revision` 加一、写回执，之后才发单。加仓的合约已属本模块占用，远端核仓沿用开仓时对自有合约的豁免。
   - 发单与核单复用 `sendLeg`、`applyReport`、`queryLegStatus` 和 15 秒时限，结果未知不重发。
   - 成交后在同一事务内更新 `leg2Qty`：加仓按数量加权更新 `leg2EntryPrice`，减仓保留均价并把已实现盈亏累计到持仓新字段 `rebalanceRealizedUsd`，平仓结算时并入 `realizedPnlUsd`。
   - `checkUnsettled` 已经会因在途任务拦住同事件的开平仓，调仓任务在途期间同样生效。
   - `reconcilePosition` 与 `recoverInFlight` 现在默认每个任务两条腿、且 `reduceOnly` 与平仓一致，需要为 `rebalance` 单腿任务补分支：核清后按实际成交改 `leg2Qty`，不动首腿。
   - `http.ts` 的交易请求操作表与写路径表各加一项 `rebalance`。
8. **部分成交与重试**：按实际成交更新持仓，计划保持「待调仓」并显示余量，可再次预览执行。自动模式最多尝试 3 次，仅限明确拒绝、确认零成交或部分成交后的余量。结果未知不重试，持仓转待核对。
9. **跟踪**（状态接口新增 `planView`，页面新增「单次调仓」区块）：当前阶段与倒计时；两次收盘价及来源；EWY 自锚定以来涨跌、KORU 理论价、KORU 合约价相对理论价的偏离（即贴水）和币安溢价指数；每个持仓的两腿数量、目标数量、差额（股数、美元、占比）、「若现在收盘」的预计调仓量、两腿浮动盈亏；按公开结算费率估算的累计资金费。
10. **收益预估**：高低两档金额各算一行，毛收益减去开仓成本（已开仓用持仓记录的成交均价，否则按盘口估）、预计调仓手续费、平仓成本、已发生与预计的资金费，以及开仓时合约相对理论价的贴水，给出按首腿名义的 bp 与美元。持仓目前不记录手续费和资金费，这两项都按设置里的费率和公开结算费率估算，页面标明是估算值。
11. **告警**（飞书「除息套利」组）：进度类（`exdiv-arb-progress`）为锚定价或调仓价已采集、调仓完成或无需调仓、KORU 贴水超过阈值（默认 50bp）；高优先级（`exdiv-arb-fault`）为调仓失败或结果未知、调仓窗口内未完成、交叉校验超限、价格采集失败。现有故障与进度告警没有去重，本次新增的按状态触发的几类（贴水、窗口未完成、采集失败）用 `alert_dedup` 限频，避免每 15 秒一轮重复推送。

### 实际做法（编码后回填）

行为各条按上文实现，下面只记落点、文档里没写到的细节和与上文有出入的地方。

- **代码落点**　`rebalance.ts` 放纯函数：`planPhase`、`planEntryBase`、`planOpenBlock`、`hedgeTargetQty`、`rebalancedTargetQty`、`planDelta`、`planCrossCheck`、`planBelowFloor`、`planTheoPrice`、`normalizePlanPrice`。目标数量、差额和归零保护用 `src/decimal.ts` 的定点整数运算，浮点只用于展示和阈值比较。执行器新增 `saveRebalancePlan`、`buildRebalancePreview`、`runRebalance`、`confirmRebalance`、`capturePlanPrice`、`settlePlanPositions`、`evaluateRebalancePlans`、`planViews`、`evaluatePlanAlerts`。调度器不改：计划评估挂在 `evaluateAutoRules` 开头（不要求配置了自动规则），状态类告警挂在 `evaluateOpportunityAlerts` 开头。
- **阶段边界**　锚定收盘后的 2 分钟归入「锚定前」并标 `settling`，页面显示「落定中」。调仓窗口是调仓收盘后 2–30 分钟，30 分钟后为「调仓后」；手动调仓入口在两个阶段都可用，自动调仓只在窗口内。
- **开仓**　带计划的事件在预览与首腿成交后两处都按 `floorToStep(|L| × 首腿数量 × 收盘价比)` 算对冲数量。预览把所用的倍数、两腿收盘价和阶段记进 `hedgeBase`，受理事务内与首腿发送前各复核一次，变了就拒绝（`plan_changed`）或不发首腿。新增护栏：按收盘价换算的对冲名义与「倍数 × 首腿名义」的比值不在 0.5–2 之间时拒绝开仓（`plan_ratio_implausible`），用来挡住录错的收盘价。调仓收盘后新开的仓以调仓收盘价为锚，`hedgePlan.status` 记 `not_needed`。自动规则对带计划的事件只在建仓期开仓，调仓收盘后的新开仓只留给手动。
- **调仓目标**　旧目标不直接用开仓时存下的数值，而是按持仓当前的首腿数量和抄录的锚定价重算，部分平仓后两腿仍然对得上。差额按合约步长向零取整：加仓不多买，减仓不多卖。
- **预览不写库**　「偏差低于下限视同完成」由调度轮标记（`hedgePlan.status = done`，备注写明差额与下限）；预览遇到低于下限只返回 409 `below_rebalance_floor`。人工改写调仓价后，尚未执行过调仓、只是被判为低于下限的持仓回到待调仓并按新价重新判定。
- **受理与锁定**　调仓受理时在同一事务里落库任务与订单号、`revision` 加一、把所用的调仓收盘价写进 `hedgePlan.rebalance`（此后事件上再改价不影响这笔持仓）、`jobs` 加一，自动来源同时 `autoAttempts` 加一。交叉校验超限而未确认返回 400 `cross_check_confirm_required`。`rebalance-plan`（保存收盘价与自动开关）也登记进交易请求操作表与写路径表，和 `rebalance` 一样有幂等回执。
- **核单与恢复**　`recoverInFlight` 把在途调仓任务连同持仓转待核对。`reconcilePosition` 的单腿分支按 `受理时的对冲腿数量 ± 累计成交` 重算 `leg2Qty`，重复核单结果相同。任务里落库为 `pending` 的腿（发单前中断，从未发出）核单时也按原订单号查一次，交易所没有可归属的成交才按零成交核清；不这样做的话这类任务只能靠「解除异常」，会把仍在场上的持仓一起丢掉。核清后不直接把计划标为完成，由下一轮调度或再次预览收口。
- **带计划的事件不能改交易条件**　页面编辑这类事件时路径、日期、交易腿、配比和切价时刻被锁定（409 `plan_event_locked`），金额、备注和启停照常可改。
- **新增设置项** `planDiscountAlertBp`（默认 50，0 为关闭，范围 0–2000）：合约价相对理论价的贴水超过它时发进度提醒。
- **告警限频**　贴水、交叉校验超限、自动调仓已停止各 60 分钟一次，窗口内未完成、价格采集失败各 30 分钟一次，都走 `alert_dedup`。
- **收益预估的口径**　有实盘持仓按实盘合计，否则按模拟盘合计，都没有时按默认名义额做未开仓测算。未开仓测算的预计资金费从最早可建仓的时刻（锚定收盘后 2 分钟）起算。「开仓贴水损益」是开仓成交价相对当时理论价的差乘以首腿数量。
- **「已跨过下一个收盘」的提示**　按调仓收盘后 24 小时近似，不查交易日历。
- **页面倒计时**　用状态接口返回的服务器时刻（每 5 秒刷新），不用浏览器时钟。
- **替身后端**　`scripts/dev-exdiv-arb.ts` 加了模块内的虚拟时钟：启动参数 `--phase pre|entry|frozen|rebalance|post`，或登录后访问 `GET /api/exdiv-arb/dev/phase?to=<阶段>` 切换。这条路由只在替身脚本里注册，正式服务没有。替身里预览的「剩余秒数」是拿虚拟时钟的过期时刻减浏览器时钟，数值无意义，服务端仍按 20 秒过期。

清单外改动的文件与理由：

- `web/src/api.ts`、`web/test/api.test.mjs`：`POST /preview/rebalance` 是只读预览，须登记进查询类 POST 的名单，否则会被当成写请求要求回执。
- `web/src/DomainTradeRecovery.tsx`：新增的两个操作名 `rebalance`、`rebalance-plan` 需要中文标签，页面刷新后恢复在途请求时才显示得出来。
- `.claude/launch.json`：新增 `exdiv-arb-preview`，供浏览器验收启动替身后端。
- `src/service/exdiv-arb.ts` 在清单内但没有改动：它已经支持注入时钟。

### 影响面

- 只影响带 `rebalancePlan` 的事件。其余路径 A、B、C 事件的开仓配比、平仓、自动规则与测算不变；`dividendHighUsd` 为空时确认门禁不出现。
- 独立库仍是 JSON 列，`user_version` 不变。新增 meta 键 `seeded_v4`，事件、持仓、任务、规则与设置的 JSON 增加可选字段（事件 `dividendHighUsd`、`rebalancePlan`，持仓 `hedgePlan`、`rebalanceRealizedUsd`，任务 `hedgeBase`、`rebalance`，规则 `confirmEstimatedDividend`，设置 `planDiscountAlertBp`），任务 `action` 增加 `rebalance`。
- 行情采集新增三类公开读取：`premiumIndex` 里的指数价（现在只取标记价）、币安指数价 1 分钟线（取收盘前最后一根的收盘价）与资金费历史。不新增账户权限，不改账户与凭据。
- 阶段判定用引擎注入的时钟。调度器自身用系统时钟计间隔，不影响阶段。
- 涉及文件：`src/exdiv-arb/{types,calendar,pricing,market-feed,executor,store,http}.ts`、新增 `src/exdiv-arb/rebalance.ts`（纯函数：阶段、目标数量、交叉校验）、`src/service/exdiv-arb.ts`、`web/src/{ExDivArbPage.tsx,exdiv-arb-form.ts}` 与样式、`scripts/dev-exdiv-arb.ts`、`test/exdiv-arb-*.test.ts`、`web/test/exdiv-arb-form.test.mjs`、本文与审查记录；另有四个清单外的文件，理由见《实际做法》末尾。不改主库、其他模块、安装脚本与 systemd 单元。

### 失败与回滚

- 锚定价或调仓价采集失败：对应阶段拒绝开仓或不生成调仓预览，高优先级告警，等人工录入。不用过期或估算的价格下单。
- 调仓委托被拒或零成交：持仓保持原数量和 `open`，计划保持待调仓，可重新预览。对冲比例暂时偏离，页面持续显示差额。
- 调仓结果未知：按原订单号有界核单，仍不确定则持仓转 `attention`、保留合约占用并告警，不重发，核清前不能平仓。
- 进程在调仓途中重启：`recoverInFlight` 把未终结的调仓任务转待核对，处理方式同开平仓。
- 调仓窗口内没有完成（未开自动、行情过期、账户不可用）：高优先级告警，手动调仓入口一直可用到平仓。
- 金额低于保守值或币安未免调：属于策略风险，不由程序兜底。页面在公告前一直显示「推算」和两项确认。
- 回滚：先关闭自动规则与自动调仓，确认没有未终结的调仓任务，核清持仓，备份独立库，执行 `sudo bash install.sh --version v0.285.0`。旧版忽略新增字段：已有持仓按库里记录的两腿数量平仓，数量仍然正确；新开仓回到按现价固定 3 倍配比；调仓累计的已实现盈亏不计入旧版的平仓结算，需人工补记。
- 旧版（v0.285.0）读到新数据时的表现，已对照旧版源码核对：
  - 新增字段一律被忽略。旧版保存设置时会丢掉 `planDiscountAlertBp`，再升级回来时取默认值 50；旧版保存自动规则会丢掉 `confirmEstimatedDividend`，再升级后实盘规则需重新勾选。
  - 已终结的 `rebalance` 任务只出现在执行流水里，旧页面把它显示成「平仓」，不影响持仓与结算。
  - 未终结的 `rebalance` 任务旧版处理不了：启动时 `recoverInFlight` 会把它和持仓转待核对，但旧版 `reconcilePosition` 按两条腿、`reduceOnly` 与平仓一致来核，加仓单会一直停在待核对，减仓单报 409 `position_changed`，只能靠「解除异常」，而解除会把仍在场上的持仓标为已关闭。所以回滚前必须先在新版里把调仓任务核清，这一步不能省。
  - 旧版不认识 `rebalancePlan`：KORU 事件在旧版里是普通路径 A 事件，任何时刻都能按现价 3 倍配比开仓，也不会提示调仓。回滚后如仍持有本事件的仓位，调仓只能人工在交易所完成。

### 本次不做

- 多次调仓（跨多个收盘的每日再平衡）和早于锚定收盘的建仓。
- 跨所对冲，以及 Hyperliquid `xyz:KORU` 上的任何交易。
- 自动抓取 Direxion 公告金额或币安豁免公告。
- 持仓期内对冲标的自身除息时对 r 的修正（本窗口内 EWY 没有除息）。
- 持仓跨过 12/29 收盘后的再次漂移，只提示不处理。
- 页面上新建或编辑调仓计划的日期与倍数，本期只随内置事件提供，页面只能改两次收盘价和自动开关。

### 验证

编码阶段实际做了的：`pnpm check` 与 `pnpm build:web` 通过；浏览器用替身后端走了锚定前、建仓期（模拟盘开仓）、冻结、调仓窗口（人工录入调仓价、交叉校验超限确认、模拟盘调仓）、调仓后（开启自动调仓开关）与设置页，1280px 看了前四个阶段，390px 看了调仓窗口、调仓后和设置页，页面无横向溢出，控制台没有 CSP 报错（只有替身后端不提供的外壳接口 404）。测试按下列各条写在 `test/exdiv-arb-rebalance.test.ts` 与 `web/test/exdiv-arb-form.test.mjs`，只在 GitHub CI 上运行。真实账户上没有做任何验证。

- 纯函数：阶段判定（含 12/24 提前收盘与冬令时）、目标数量与差额取整、反向倍数、交叉校验与归零保护。
- 执行器：建仓期按锚定价配比、调仓加仓与减仓、低于下限不下单、部分成交后余量、结果未知不重发并转待核对、同请求重放、过期持仓版本、与平仓任务互斥、同账户外部占用拦截、调仓途中重启恢复、自动调仓只执行一次且超过 3 次停止、影子模式。
- 状态库：旧库升级只补入 KORU 一条，已有同身份事件不重复，带持仓的事件不被改写。
- 页面：替身后端覆盖五个阶段，1280px 与 390px 检查，无 CSP 报错。
- `pnpm check`、`pnpm build:web`，推分支后在 GitHub CI 跑定向与全量测试。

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
