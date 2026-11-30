# ASTER 配对双边错价挂单拆单平仓

用于解决 ASTER 配对组同一主账户下两个子账号持有相反方向仓位（无论 A 多 B 空如 `XAGUSD1`，还是 A 空 B 多如 `XAUUSD1` / `CRCLUSD1`）时，双边市价平仓损耗过大、且直接同价对敲会被交易所自成交防卫（STP）取消的问题。

## 1. 范围与回滚

- **首发版本**：`v0.131.0`（`v0.132.0` 新增按需 WS 盘口实时推送与 `HIDDEN` 隐藏单选项；`v0.134.0` 修复 0 成交撤单触发全量刷新、1-tick 盘口微抖动高频撤挂、持仓滞后与限流退避及提高默认进程权重下限）
- **回滚版本**：`v0.133.0`（`sudo bash install.sh --version v0.133.0`）
- **本次明确不做**：不新增贴近标记价（Mark 锚定）报价模式，也不将撤单重挂改为 `PUT /fapi/v3/order` 改单。
- **存储隔离**：任务、委托与幂等命令写入数据目录独立的 `aster-unwind.sqlite`（结构版本保持 `1`，仅在 JSON 载荷中扩展可选字段 `config.timeInForce`、`market.source` 与 `order.timeInForce`），**不修改主库 `executor-live.sqlite` 结构**，也不修改 `config.json` 与 `secrets.json`。回退前在页面暂停并结束运行中的拆单任务（尤其是采用 `HIDDEN` 的任务）、确认交易所已无 `unw-*` 挂单即可，无需迁移库或配置。
- **请求额度**：所有读取、挂单、撤单、查单与 REST 兜底深度读取全部走 `priority: 'normal'`，绝不占用 `adlReserve`。未显式配置 `budget.limitPerMinute` 时，服务默认权重下限从 `600` 提至 `1200`（`adlReserve` 默认 `200`，常规可用 `1000`，仍受出口 IP `2100 / 2350` 硬上限保护）。

## 2. 盘口来源、报价与防自成交机制

### 2.1 按需 WS 盘口推送、剥离己方深度（`stripOwnBook`）与 REST 兜底
- **按需盘口流（`depth-stream.ts`）**：仅当存在 `running` 拆单任务时，按合约按需连接公开深度流 `wss://fstream.asterdex.com/ws/<合约小写>@depth10@500ms`（任务暂停、停止或结束后自动断连）。沿用 30 秒 `LIST_SUBSCRIPTIONS` 应用层保活与 95 秒无响应重连；一旦收到错误、断线或畸形帧**立即清空内存快照**。
- **主用与兜底**：若当前连接健康且最近一帧本地接收时间距今 `<= 3000 ms`，直接采用 WS 快照（`market.source = 'ws'`）并将该轮公开 `depth` REST 权重降为 0；断线、重连中或快照超过 3000 ms 自动回退 REST `GET /fapi/v3/depth?symbol=<合约>&limit=10`（`market.source = 'rest'`）。
- **急撤唤醒与节流**：每次收到 WS 盘口更新后，在内存中用当前挂单执行 `stripOwnBook`（仅对可见单）+ `computeQuotes` + `shouldCancelOpenOrder(..., oppositeWantPrice = null, minRestMs = ∞)` 预判：仅当触发**立即撤单条件**（对手一档贴近/穿过、与对侧实际在途挂单间距不足、目标暂停/完成、剩余量超允许敞口或盘口逆向偏离 ≥ 2 tick）时立即唤醒撤单（不因对侧未下达的理论新价或 1-tick 微抖动唤醒，仅限流退避期内不唤醒；持仓滞后退避期间若仍有活动挂单照常响应急撤保护）；若命中每任务 250 ms 冷却窗口，则通过 `scheduleWsWake` 合并调度剩余冷却时长的单次尾随定时器，绝不丢弃急撤信号或落入 `intervalMs` 长睡；1-tick 盘口微抖动、良性波动或有利追价仍受 `minRestMs = max(3000 ms, intervalMs)` 节流。
- **Phase A 对侧理论价检查与 0 成交隔离**：Phase A 仅当对侧当前无实单或本轮确定撤单且打算下新单时，才核查对侧理论新价与本侧旧单的 `minGapTicks` 间距，避免对侧不改单时误撤；仅当真实发生新成交或 `-2013` 恢复路径时才清空 `lastSceneReadAt` 触发全量 `refreshScene`，0 成交普通撤单、`-2011`/WS 抢先结清与 HTTP 200 `EXPIRED` 均不刷新持仓、不中断同轮补挂；成交后持仓未即时落盘时按 `3000 ms` 退避重刷持仓（期间若场上仍有挂单，WS 急撤与 Phase A 保护性撤单仍正常放行，仅拦截 Step 5 发新单直至持仓核实完成），命中额度或限流错误（含 `HTTP 403/418/429`、`-1003/-1015`）时 `running` 任务退避 `5000 ms`（限流撤单不计入 5 次失败次数、共享 60 秒持续无法撤单停机上限；人工暂停/恢复/结束立即清退避）。
- **发单前 WS 新鲜度复核**：Phase A 撤单结束后进入 Phase B/C 发新单前，复核当前 WS 快照代次与连接状态：若 WS 断线失效或盘口逆向移动/踩穿对手盘/可用敞口收窄，立刻放弃本轮旧价发单并通过 `scheduleWsWake` 唤醒重算（冷却期内亦安排 ≤ 250 ms 尾随重试）。
- **己方深度扣除边界**：
  - `GTX`（可见挂单）须先经 `stripOwnBook` 按价格精确扣除当前本任务未成交挂单（`quantity - filledQuantity`）数量，再取外部买一/卖一（`extBid` / `extAsk`）；
  - `HIDDEN`（隐藏单）不会进入交易所公开深度，读取公开盘口后**跳过 `stripOwnBook` 扣减**，避免误把同价位外部对手流动性扣掉。

### 2.2 挂单方式（`GTX` / `HIDDEN`）、双边错价与库存偏移（`computeQuotes`）
- 全程仅下 `type: LIMIT` 只减仓限价单，支持按任务选择 `timeInForce`：
  - **`GTX`（默认，Post-Only）**：仅当交易所支持 `GTX` 时可用；进入盘口即吃单会被 `-5022` / `EXPIRED` 免费拒单，零 Taker 手续费风险。
  - **`HIDDEN`（隐藏单）**：仅当 `exchangeInfo.timeInForce` 明确包含 `HIDDEN` 时允许预览与下单；盘口不可见可减少被抢跑压价，但**与 `GTX` 互斥且无交易所级 Post-Only 保护**——发单在途数十到数百毫秒内若盘口跳穿挂单价，会直接按对手盘吃单成交（`FILLED` / `PARTIALLY_FILLED`）并计入平仓进度、跳过同轮旧现场另一侧发单。若发生结果未知（`unknown` / `-2013`），`openOrders + positionRisk` 双重复核看到持仓下降会立即 `halted` 转人工，不会误判未创建。
  - 双向持仓模式（`LONG` / `SHORT`）按 `positionSide` 减仓，不传 `reduceOnly`；
  - 单向持仓模式（`BOTH`）附带 `reduceOnly: 'true'`。
- **库存偏移与敞口上限**：设 `netShift = buyRemaining - sellRemaining`。
  - 平衡时（`netShift = 0`）：买单按 `extBid + improveTicks * tick`、卖单按 `extAsk - improveTicks * tick` 挂出，赚取盘口内侧价差。
  - 一侧领先成交或存在初始持仓差额时（如 `flatten` 模式下空侧仓位更多），按 `|netShift| / maxImbalanceQty` 比例让落后侧增加 `skewTicks` 向中间价推进、领先侧外退让位；当净偏移达到 `maxImbalanceQty` 时暂停领先侧挂单，单边挂单追平。
  - 每笔挂单量严格受 `min(clipQty, remaining, room, maxQuantity)` 限制（其中 `room` 保证单笔满成交也不突破 `maxImbalanceQty`）；尾部不足 `minNotional` 且在 `1.2 × clipQty` 与 `room` 内的碎单自动并入上一笔。
- **防自成交硬性约束**：
  1. 买价严格小于 `extAsk`，卖价严格大于 `extBid`；
  2. 双边同时存在时强制满足 `sellPrice - buyPrice >= minGapTicks * tickSize`（`minGapTicks >= 1`）；
  3. 每轮按 **Phase A（先撤冲突/过时挂单并确认终态）→ Phase B/C（校验最新盘口与间隔后再发新单）** 顺序执行；只要有撤单尚未结清或撤单途中发生新成交，本轮立即结束，绝不在旧现场或单边未知态下发新单；
  4. 任何一侧存在 `unknown` / `canceling` 委托时暂停双侧发新单。

### 2.3 改单迟滞（`shouldCancelOpenOrder`）
- 目标暂停、剩余量超允许敞口、踩到外部对手盘、与对侧实际挂单（或本轮将挂出的对侧新价）价差小于 `minGapTicks` 或盘口逆向偏离 **≥ 2 tick** 时**立即撤单**（含 WS 推来触发立刻唤醒）；
- 仅逆向偏离 1 tick（未踩穿对手盘且满足防自成交间距）或盘口向有利方向拉开时，需至少静置 `max(3000 ms, intervalMs)` 才撤旧改价，减少无意义撤挂权重。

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
- `POST /api/aster/unwind/preview`：拉取实时规则、持仓、挂单与深度，校验无现有挂单后生成 30 秒有效预览（`previewId`）。
- `POST /api/aster/unwind/start`：校验 `{ requestId, previewId }`，幂等落盘并启动任务。
- `POST /api/aster/unwind/:id/pause` / `resume` / `cancel`：按具体任务编号校验 `{ requestId }` 执行幂等控制。

## 5. 待实测项

真实账户上线后的核对清单见 [live-results.md](live-results.md)《待实测：ASTER 双边挂单平仓（GTX）》。
