# ASTER 配对双边错价挂单拆单平仓（归档）

> 双边拆单随 ASTER 配对在 `v0.244.0` 一起下线（[../pair-removal.md](../pair-removal.md) 定案 A），本文 2026-12-09 从 `docs/aster-unwind.md` 原文移到这里，只作历史参考，不再维护。文中的代码（`src/aster/unwind*.ts`、`depth-stream.ts`、`PairUnwindPanel`、`unwind-form.ts`、`scripts/dev-aster-unwind.ts`）、`/api/aster/unwind/*` 接口、`aster-gtx` 回执域和拆单面板都已删除；数据目录里的 `aster-unwind.sqlite` 保留，新版本不打开。回退到下线前的版本时，回退预览仍按本文第 1 节与《历史成交汇总与终态补价》一节的回退要求检查这个库（`src/service/rollback-rules.ts` 的 `aster-unwind-hidden`、`aster-unwind-evidence`）。

用于解决 ASTER 配对组同一主账户下两个子账号持有相反方向仓位（无论 A 多 B 空如 `XAGUSD1`，还是 A 空 B 多如 `XAUUSD1` / `CRCLUSD1`）时，双边市价平仓损耗过大、且直接同价对敲会被交易所自成交防卫（STP）取消的问题。

## 1. 范围与回滚

- **首发版本**：`v0.131.0`（`v0.132.0` 新增按需 WS 盘口实时推送与 `HIDDEN` 隐藏单选项；`v0.134.0` 修复 0 成交撤单触发全量刷新、1-tick 盘口微抖动高频撤挂、持仓滞后与限流退避及提高默认进程权重下限；`v0.135.0` 升级 100ms 盘口 + 标记价 WS 合并流、标记价防毒流护栏、领先侧退后与比例追平、成交后即时追平与 1-tick 紧保护及阶梯持仓滞后退避；`v0.135.1` 记住表单上次设置的参数并按配对与合约隔离回填，支持「恢复默认」与切合约防串参）
- **回滚版本**：`v0.135.0`（`sudo bash install.sh --version v0.135.0`）
- **本次明确不做**：不接外部跨所价格源，公允价护栏仅消费 ASTER 合约原生 `markPrice`；不将撤单重挂改为 `PUT /fapi/v3/order` 改单。
- **存储隔离**：任务、委托与幂等命令写入数据目录独立的 `aster-unwind.sqlite`（结构版本保持 `1`，仅在 JSON 载荷中扩展可选字段 `config.timeInForce`、`config.markGuard`、`market.source`、`market.markPrice`、`market.markAt` 与 `order.timeInForce`），**不修改主库 `executor-live.sqlite` 结构**，也不修改 `config.json` 与 `secrets.json`。回退前在页面暂停并结束运行中的拆单任务（尤其是采用 `HIDDEN` 的任务）、确认交易所已无 `unw-*` 挂单即可，无需迁移库或配置。
- **请求额度**：所有读取、挂单、撤单、查单与 REST 兜底深度读取全部走 `priority: 'normal'`，绝不占用 `adlReserve`。未显式配置 `budget.limitPerMinute` 时，服务默认权重下限从 `600` 提至 `1200`（`adlReserve` 默认 `200`，常规可用 `1000`，仍受出口 IP `2100 / 2350` 硬上限保护）。

## 2. 盘口来源、报价与防自成交机制

### 2.1 按需 WS 盘口/标记价合并流、剥离己方深度（`stripOwnBook`）与多级回退
- **按需合并流（`depth-stream.ts`）**：仅当存在 `running` 拆单任务时，优先按合约连接合并流 `wss://fstream.asterdex.com/stream?streams=<合约小写>@depth10@100ms/<合约小写>@markPrice@1s`（任务暂停、停止或结束后自动断连）。沿用 30 秒 `LIST_SUBSCRIPTIONS` 应用层保活与 95 秒无响应（含深度静默）重连；一旦收到错误、断线或畸形帧**立即清空内存盘口与标记价快照**。若 100ms 合并流在首帧深度超时（`5000 ms`，仅收到标记价不清除该计时器）或无深度连续失败 2 次，自动切换回 `wss://fstream.asterdex.com/ws/<合约小写>@depth10@500ms`。
- **主用与兜底**：若当前连接健康且最近一帧深度本地接收时间距今 `<= 3000 ms`，直接采用 WS 快照（`market.source = 'ws'`）并将该轮公开 `depth` REST 权重降为 0；标记价优先消费 WS `markPrice@1s` 快照（本地接收距今 `<= 5000 ms`）。断线、重连中或深度快照超过 3000 ms 自动回退 REST `GET /fapi/v3/depth?symbol=<合约>&limit=10`（`market.source = 'rest'`）。
- **双通道急撤唤醒与节流**：每次收到 WS 盘口或标记价更新后，在内存中用当前挂单执行 `stripOwnBook`（仅对可见单）+ `computeQuotes` + `shouldCancelOpenOrder(..., oppositeWantPrice = null, minRestMs = ∞)` 预判：仅当触发**立即/快速撤单条件**（对手一档贴近/穿过、与对侧实际在途挂单间距不足、目标暂停/完成、剩余量超允许敞口、逆向偏离穿越 `markPrice`、盘口逆向偏离 ≥ 2 tick、真实成交后即时退让/追平，或满 `fastRestMs = 500 ms` 的紧保护 1-tick 逆向偏离/落后侧 ≥ 2 tick 追价）时立即唤醒撤单（不因对侧未下达的理论新价或均衡无成交态 1-tick 微抖动唤醒，仅限流退避期内不唤醒；持仓滞后退避期间若仍有活动挂单照常响应急撤保护）；若命中每任务 150 ms 冷却窗口，则通过 `scheduleWsWake` 合并调度剩余冷却时长的单次尾随定时器，绝不丢弃急撤信号或落入 `intervalMs` 长睡；均衡无成交态的 1-tick 盘口微抖动与 1-tick 有利追价仍受 `minRestMs = max(3000 ms, intervalMs)` 节流。
- **Phase A 对侧理论价检查与 0 成交隔离**：Phase A 仅当对侧当前无实单或本轮确定撤单且打算下新单时，才核查对侧理论新价与本侧旧单的 `minGapTicks` 间距，避免对侧不改单时误撤；仅当真实发生新成交或 `-2013` 恢复路径时才清空 `lastSceneReadAt` 触发全量 `refreshScene`（其中 0 成交 `-2013` 与手工结束路径不刷新 `lastFillAt`），0 成交普通撤单、`-2011`/WS 抢先结清与 HTTP 200 `EXPIRED` 均不刷新持仓、不中断同轮补挂；成交后持仓/挂单未即时落盘时按 `[500, 1500, 3000] ms` 阶梯退避重刷（无论滞后重试当轮还是退避等待期内，只要场上仍有活动挂单，WS 急撤与 Phase A 保护性撤单照常放行，仅拦截 Step 5 发新单直至持仓核实完成），命中额度或限流错误（含 `HTTP 403/418/429`、`-1003/-1015`）时 `running` 任务退避 `5000 ms`（限流撤单不计入 5 次失败次数、共享 60 秒持续无法撤单停机上限；人工暂停/恢复/结束立即清退避）。
- **发单前 WS 新鲜度复核**：Phase A 撤单结束后进入 Phase B/C 发新单前，复核当前 WS 深度与标记价快照代次及连接状态：若 WS 断线失效或盘口/标记价逆向移动、踩穿对手盘、可用敞口收窄，立刻放弃本轮旧价发单并通过 `scheduleWsWake` 唤醒重算（冷却期内亦安排 ≤ 150 ms 尾随重试）。
- **己方深度扣除边界**：
  - `GTX`（可见挂单）须先经 `stripOwnBook` 按价格精确扣除当前本任务未成交挂单（`quantity - filledQuantity`）数量，再取外部买一/卖一（`extBid` / `extAsk`）；
  - `HIDDEN`（隐藏单）不会进入交易所公开深度，读取公开盘口后**跳过 `stripOwnBook` 扣减**，避免误把同价位外部对手流动性扣掉。

### 2.2 挂单方式（`GTX` / `HIDDEN`）、双边错价与库存偏移（`computeQuotes`）
- 全程仅下 `type: LIMIT` 只减仓限价单，支持按任务选择 `timeInForce`：
  - **`GTX`（默认，Post-Only）**：仅当交易所支持 `GTX` 时可用；进入盘口即吃单会被 `-5022` / `EXPIRED` 免费拒单，零 Taker 手续费风险。
  - **`HIDDEN`（隐藏单）**：仅当 `exchangeInfo.timeInForce` 明确包含 `HIDDEN` 时允许预览与下单；盘口不可见可减少被抢跑压价，但**与 `GTX` 互斥且无交易所级 Post-Only 保护**——发单在途数十到数百毫秒内若盘口跳穿挂单价，会直接按对手盘吃单成交（`FILLED` / `PARTIALLY_FILLED`）并计入平仓进度、跳过同轮旧现场另一侧发单。若发生结果未知（`unknown` / `-2013`），`openOrders + positionRisk` 双重复核看到持仓下降会立即 `halted` 转人工，不会误判未创建。
  - 双向持仓模式（`LONG` / `SHORT`）按 `positionSide` 减仓，不传 `reduceOnly`；
  - 单向持仓模式（`BOTH`）附带 `reduceOnly: 'true'`。
- **库存偏移、领先侧外退与标记价防毒流护栏**：设 `netShift = buyRemaining - sellRemaining`。
  - 平衡时（`netShift = 0`）：买单按 `extBid + improveTicks * tick`、卖单按 `extAsk - improveTicks * tick` 挂出，赚取盘口内侧价差。
  - 一侧领先成交或存在初始持仓差额时（如 `flatten` 模式下空侧仓位更多），按 `|netShift| / maxImbalanceQty` 比例让落后侧增加 `boost` tick 向中间价推进、领先侧按 `improveTicks - boost` 对称外退（允许退至外部盘口后排排队，不再强制夹紧在 `0`）；当净偏移达到 `maxImbalanceQty` 时暂停领先侧挂单，单边挂单追平。
  - **标记价防毒流（`markGuard`，默认开启）**：若当前存在新鲜实时 `markPrice`，均衡及领先侧挂单价不得穿越 `markPrice`（买单 `< markPrice`、卖单 `> markPrice`；当 `markPrice <= extBid` 或 `markPrice >= extAsk` 时暂停对应侧均衡及领先侧挂单，落后侧允许守在 `extBid`/`extAsk` 防死锁）；当回退至 500ms 流或 REST 兜底导致无实时 `markPrice` 时，自动退化为盘口中点软上限约束报价不跨过盘口中线；关闭 `markGuard` 时仅按外部盘口报价。
  - 每笔挂单量严格受 `min(clipQty, remaining, room, maxQuantity)` 限制（其中 `room` 保证单笔满成交也不突破 `maxImbalanceQty`）；尾部不足 `minNotional` 且在 `1.2 × clipQty` 与 `room` 内的碎单自动并入上一笔。
- **防自成交硬性约束**：
  1. 买价严格小于 `extAsk`，卖价严格大于 `extBid`；
  2. 双边同时存在时强制满足 `sellPrice - buyPrice >= minGapTicks * tickSize`（`minGapTicks >= 1`）；
  3. 每轮按 **Phase A（先撤冲突/过时挂单并确认终态）→ Phase B/C（校验最新盘口与间隔后再发新单）** 顺序执行；只要有撤单尚未结清或撤单途中发生新成交，本轮立即结束，绝不在旧现场或单边未知态下发新单；
  4. 任何一侧存在 `unknown` / `canceling` 委托时暂停双侧发新单。

### 2.3 改单迟滞（`shouldCancelOpenOrder`）
- 目标暂停、剩余量超允许敞口、踩到外部对手盘、与对侧实际挂单（或本轮将挂出的对侧新价）价差小于 `minGapTicks`、逆向偏离下挂单价已穿越 `markPrice`、或盘口逆向偏离 **≥ 2 tick** 时**立即撤单**（含 WS 推来触发立刻唤醒）；
- 当挂单创建早于最近一次真实成交（`lastFillAt > createdAt`）时，落后侧向目标追价与紧保护态 1-tick 逆向退让均**立即撤单**（0 ms，绕过 `minRestMs`）；
- 当存在未平剩余净偏差（`netRemainingShift !== 0`）或处于最近 `15000 ms` 成交保护期内，1-tick 逆向偏离与落后侧 ≥ 2 tick 追价仅需静置 `fastRestMs = 500 ms` 即可改价；
- 均衡且超出成交保护期的 1-tick 盘口微抖动或有利拉开仍需静置 `max(3000 ms, intervalMs)` 才撤旧改价，兼顾追平响应与权重控制。

## 3. 状态机、联动守卫与故障恢复

- **状态**：`running`、`pausing`、`paused`、`stopping`、`halted`、`completed`、`canceled`。同一配对同时最多 1 个未终结任务（由 `unwind_tasks_active_pair` 唯一索引兜底）。
- **自动撤单暂停条件**：
  - 配对被停用或不存在；
  - 配对触发 ADL 事件（`hasOpenAdl`）；
  - 检测到任何非本任务追踪的外部挂单（含人工挂单或遗留孤儿 `unw-*` 挂单）；
  - 连续 15 次因 `-5022` / `EXPIRED` 无法挂入盘口（防空转限流）；
  - 连续 5 次撤单失败或连续 60 秒因失租/断流无法发出撤单（达到上限后停止自动重发撤单与重复告警，保留每 30 秒只读查单，并在操作者点击「结束任务」后再次做一次有界核对）；
  - 未知委托超 120 秒仍未结清，或连续 2 次 `-2013` 查无（中间若遇实际读取失败归零重计）且 `openOrders` / `positionRisk` 复核发现持仓与预期不一致（L091/L093）；说明：`LIMIT + GTX` 不会立即吃单成交且任何后续滞后挂单均会被 `foreign` 检查拦截，故最小未创建核对窗采用 15 秒而非 60 秒（对 `HIDDEN` 而言，即使发生瞬间吃单，`positionRisk` 持仓也会下降并触发人工核对暂停，若挂出未成仍可在 `openOrders` 查到，同样安全）；
  - 任一子账号在同合约新开双向对锁持仓；
  - 遇到不可恢复的交易拒单（如保证金或权限异常）。
- **服务停机与重启**：
  - 停服 `drain` 阶段立即禁止发新单并尽可能撤销在途 `unw-*` 挂单，任务置为 `paused`；
  - 服务重启后自动把残留 `prepared` 记为 `not-sent`、`sending` 记为 `unknown`、把 `running` 降为 `pausing` 并自动核对撤销遗留挂单，**绝不自动恢复发单**，需操作者在页面确认后手动点击「继续运行」。

## 4. 接口与权限

所有接口均在登录校验与 `x-pa-executor: 1` 检查之后，**不加入只读 MCP 令牌白名单**（只读令牌访问返回 403），且任何响应均对账户地址做末 4 位打码（`***xxxx`）：

- `GET /api/aster/unwind/state?pairId=<配对>`：返回可用状态、候选双边反向持仓合约、当前活动任务、委托明细与近期历史任务。
- `GET /api/aster/unwind/<任务编号>/orders`：只读分页列出某个任务的逐笔委托，仅登录会话可读，见下文《已结束任务的逐笔委托查看》。
- `POST /api/aster/unwind/preview`：拉取实时规则、持仓、挂单与深度，校验无现有挂单后生成 30 秒有效预览（`previewId`）。
- `POST /api/aster/unwind/start`：校验 `{ requestId, previewId }`，幂等落盘并启动任务。
- `POST /api/aster/unwind/:id/pause` / `resume` / `cancel`：按具体任务编号校验 `{ requestId }` 执行幂等控制。
- [统一回执查询](../trade-requests.md) 使用 `aster-gtx` 域和 `start`、`pause`、`resume`、`cancel` 操作名。受理时在 `aster-unwind.sqlite` 同事务保存命令与原登录会话摘要，任务清理后仍能凭命令回执核对受理。旧命令沿用原请求摘要检查，经原会话和原参数重放后可补齐查询证据。守卫继续检查主执行器租约。新版页面按 v1 别名提交这些操作。浏览器会话存储不可用时，仍可对已选定的任务暂停或结束；原号可在当前页面核对。

## 5. 待实测项

真实账户上线后的核对清单见 [live-results.md](../live-results.md)《待实测：ASTER 双边挂单平仓（GTX）》。

### 2026-12-06 拆单成交证据与撤挂回放（R3，回滚基线 `v0.194.0`）

回放覆盖两个配对共用 signer、盘口微抖和越界、部分成交后的场景滞后与限流。自动结清查无原单时，最新实际持仓须与账本预期相等。委托缺少成交均价时仍保留已成交数量，金额、均价和依赖两腿价格的收益待补证。回退前停止活动任务并核对其原单。旧版能打开含新增证据标记的任务，但会按旧口径展示金额缺证的记录。共用 signer 的请求预算与撤单延迟见[逐项验收记录](../reviews/2026-12-06-aster-ledger-audit.md)。

### 历史成交汇总与终态补价（R3）

升级时从拆单库保留的原始委托分批重算旧任务的成交金额。启动时及每轮处理活动任务后，最多读取 12 个待核任务、合计 256 条原单。某腿有成交但均价缺证或原单尚未核完时，页面保留成交数量，该腿金额、均价及依赖它的收益显示为待核对。进度和汇总在同一 SQLite 事务落盘，中断后续算，写入失败间隔 60 秒再试。

推送及下单、撤单、查单响应可以为同一已结委托补价。交易所单号、客户端编号、账户、合约、方向、持仓方向、委托量、累计成交量和终态均须相符。原单缺价时可补齐这一成交量的第一笔均价。有原始价格时间时，严格更晚的回报可以修订均价，同价也推进这个时间。WS 使用订单或事务时间 `T`，REST 使用订单更新时间 `updateTime`。只有消息投递时间或委托创建时间的回报不能给已有均价排序。旧单已有均价但缺少来源时间时，继续保留该价，主机写入时间及同量同价的重放都无法证明原价来自哪一刻。

复核基点 `41d2e284` 的 R3 改动涉及历史汇总、活动原单的成交回报和重启保护性撤单。每次成交或修价按同一原单前后的差额，在同一 SQLite 事务中更新任务的数量、已知金额及缺价笔数。分批核查已读过该原单时同步更新游标小计，尚未读到时由后续分批读取新值。旧库仅有「缺价」标记时，继续隐藏该腿金额，直到核清缺价笔数。重启撤单只读取未结委托，单个历史任务损坏或写入失败时保留原记录并独立重试。页面与命令回执共用任务汇总，价格修订保留原结清时间和重试状态。

回退至 `v0.195.0` 前停止活动任务、核对原单并备份 `aster-unwind.sqlite`。SQLite 仍为第 1 版，旧程序可能按旧口径展示缺少价格证据的收益。超过原有 90 天保留期的已清理历史及真实交易所历史补查另行处理。

### 已结束任务的逐笔委托查看（v0.200.0，R2，回滚版本 v0.199.1）

历史拆单表每行增加「展开」，在表下方分页列出该任务在 `aster-unwind.sqlite` 中保存的原委托，用来核对两腿累计成交由哪些 `clientOrderId` 组成。接口和页面只读本地拆单库，不联系交易所，不撤单、补单、重试或写入任何业务状态。

- **接口**：`GET /api/aster/unwind/<任务编号>/orders?limit=<1–100，默认 50>&cursor=<上一页的 nextCursor>`，只接受登录会话（路由内要求 `access === 'session'`，未登录 401），不进只读令牌白名单与 MCP（令牌访问 403）。应答含交易所单号，将来若要对令牌开放须先去掉它（`test/read-token.test.ts` 断言这条路径不在白名单）。接口不限制任务状态：进行中的任务也能按编号读取（应答 `final: false`），这时逐笔合计只统计到首页上界那一刻、任务汇总是实时值，两数可能暂时不一致；页面只在历史表提供入口。
- **分页**：按 `created_at DESC, rowid ASC` 排序，与历史成交重算的游标顺序相同。首页记下该任务当时最大的 `rowid` 作为上界，游标 `<createdAt>-<rowid>-<上界>` 携带它，翻页期间新增的委托不会挤入或打乱已列出的集合；要看新委托就回到首页。每页最多 100 条。
- **应答**：`task`（与状态视图相同的任务汇总投影）、`final`、`total`（上界内的委托数）、`limit`、`retentionDays`（90）、`nextCursor`（末页为 `null`）、`orders` 与 `legTotals`。每条委托含 `clientOrderId`、交易所单号 `orderId`、打码账户、腿、方向、持仓方向、挂单方式、限价、数量、累计成交、成交均价、终态、是否已结算、撤单与查单次数、`exhausted`、`fillReportAt`、备注及准备、发送、创建、更新时间。旧记录缺少的 `fillReportAt`、`exhausted` 返回 `null`，不补默认值。
- **逐笔合计**：`legTotals` 对上界内的全部委托按腿给出委托数、有成交笔数、累计成交量、未结清笔数和缺均价笔数；委托超过 20000 笔时返回 `null` 并在 `legTotalsNote` 说明未汇总。页面把逐笔合计与任务汇总的 `filledQty` 并列显示，对不上时提示「两数不一致」并原样显示两个数，不做修正。
- **不可用**：任务不存在或已超过 90 天保留期被清理时返回 404 `unwind_task_unavailable`；拆单库未打开为 503 `unwind_unavailable`，委托记录损坏为 503 `unwind_task_corrupt`。页面把这三种显示为「逐笔委托不可用」，不显示成没有委托；任务存在但确实没有委托时才显示「该任务没有委托记录」。有成交但均价缺失的委托显示「未知」，未记录发送时间、交易所单号也显示「未知」。
- **页面**：`web/src/PairUnwindPanel.tsx` 的 `TaskOrdersView`，展开时才读取，`useLiveResource` 取 `intervalMs: null` 只读一次，收起即取消订阅，翻页换一个地址读取一次，不轮询。表格放在 `.table-scroll` 内，390 宽度下只在自身框内横向滚动；新增样式在 `web/src/styles.css` 本模块小节，只用设计令牌。
- **测试**：`test/aster-unwind-orders.test.ts` 覆盖超过一页、同时间按 `rowid` 排序且无重复无漏项、不串任务、翻页期间新增委托不进入上界、部分成交后取消与缺均价、任务不存在与清理后不可用、翻页参数越界、未登录与只读令牌拒绝、账户打码，以及全程没有交易所请求。
- **本地预览**：`pnpm build:web; node scripts/dev-aster-unwind.ts [--port 4763]`，预置两条已结束任务（一条 56 笔委托、一条逐笔合计与汇总故意不一致），交易接口全部拒绝。浏览器验收见 [reviews/2026-12-07-issue-evidence-views-and-summary.md](../reviews/2026-12-07-issue-evidence-views-and-summary.md)。
- **回滚**：回退到 `v0.199.1` 只会去掉这个只读入口，拆单库结构不变（仍为第 1 版），无需迁移。
