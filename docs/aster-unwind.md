# ASTER 配对双边错价 GTX 拆单平仓

用于解决 ASTER 配对组同一主账户下两个子账号持有相反方向仓位（无论 A 多 B 空如 `XAGUSD1`，还是 A 空 B 多如 `XAUUSD1` / `CRCLUSD1`）时，双边市价平仓损耗过大、且直接同价对敲会被交易所自成交防卫（STP）取消的问题。

## 1. 范围与回滚

- **首发版本**：`v0.128.0`
- **回滚版本**：`v0.127.1`（`sudo bash install.sh --version v0.127.1`）
- **存储隔离**：任务、委托与幂等命令写入数据目录独立的 `aster-unwind.sqlite`，**不修改主库 `executor-live.sqlite` 结构**，也不修改 `config.json` 与 `secrets.json`。回退前在页面暂停并结束拆单任务、确认交易所已无 `unw-*` 挂单即可，无需迁移库或配置。
- **请求额度**：所有读取、挂单、撤单、查单与深度读取全部走 `priority: 'normal'`，绝不占用 `adlReserve`。

## 2. 报价与防自成交机制

### 2.1 剥离己方挂单深度（`stripOwnBook`）
每轮读取公开盘口 `GET /fapi/v3/depth?symbol=<合约>&limit=10` 后，按价格精确扣除当前本任务两侧未成交挂单（`quantity - filledQuantity`）的数量，再取剩余买一/卖一作为真实外部对手盘（`extBid` / `extAsk`），避免自己抬高或压低报价。

### 2.2 双边错价与库存偏移（`computeQuotes`）
- 全程仅下 `type: LIMIT`、`timeInForce: GTX`（Post-Only）只减仓限价单：
  - 双向持仓模式（`LONG` / `SHORT`）按 `positionSide` 减仓，不传 `reduceOnly`；
  - 单向持仓模式（`BOTH`）附带 `reduceOnly: 'true'`。
- **库存偏移与敞口上限**：设 `netShift = buyRemaining - sellRemaining`。
  - 平衡时（`netShift = 0`）：买单按 `extBid + improveTicks * tick`、卖单按 `extAsk - improveTicks * tick` 挂出，赚取盘口内侧价差。
  - 一侧领先成交或存在初始持仓差额时（如 `flatten` 模式下空侧仓位更多），按 `|netShift| / maxImbalanceQty` 比例让落后侧增加 `skewTicks` 向中间价推进、领先侧外退让位；当净偏移达到 `maxImbalanceQty` 时暂停领先侧挂单，单边挂单追平。
  - 每笔挂单量严格受 `min(clipQty, remaining, room, maxQuantity)` 限制（其中 `room` 保证单笔满成交也不突破 `maxImbalanceQty`）；尾部不足 `minNotional` 且在 `1.2 × clipQty` 与 `room` 内的碎单自动并入上一笔。
- **防自成交硬性约束**：
  1. 买价严格小于 `extAsk`，卖价严格大于 `extBid`；
  2. 双边同时存在时强制满足 `sellPrice - buyPrice >= minGapTicks * tickSize`（`minGapTicks >= 1`）；
  3. 每轮按 **Phase A（先撤冲突/过时挂单并确认终态）→ Phase B/C（校验间隔后再发新单）** 顺序执行；只要有撤单尚未结清或撤单途中发生新成交，本轮立即结束，绝不在旧现场或单边未知态下发新单；
  4. 任何一侧存在 `unknown` / `canceling` 委托时暂停双侧发新单。

### 2.3 改单迟滞（`shouldCancelOpenOrder`）
- 目标暂停、剩余量超允许敞口、踩到外部对手盘、与对侧价差小于 `minGapTicks` 或盘口反向移动时**立即撤单**；
- 盘口向有利方向拉开且未破安全边界时，需至少静置 `max(3000 ms, intervalMs)` 才撤旧追近，减少无意义撤挂权重。

## 3. 状态机、联动守卫与故障恢复

- **状态**：`running`、`pausing`、`paused`、`stopping`、`halted`、`completed`、`canceled`。同一配对同时最多 1 个未终结任务（由 `unwind_tasks_active_pair` 唯一索引兜底）。
- **自动撤单暂停条件**：
  - 配对被停用或不存在；
  - 配对触发 ADL 事件（`hasOpenAdl`）；
  - 检测到任何非本任务追踪的外部挂单（含人工挂单或遗留孤儿 `unw-*` 挂单）；
  - 连续 15 次因 `-5022` / `EXPIRED` 无法挂入盘口（防空转限流）；
  - 连续 5 次撤单失败或连续 60 秒因失租/断流无法发出撤单（达到上限后停止自动重发撤单与重复告警，保留每 30 秒只读查单，并在操作者点击「结束任务」后再次做一次有界核对）；
  - 未知委托超 120 秒仍未结清，或连续 2 次 `-2013` 查无（中间若遇实际读取失败归零重计）且 `openOrders` / `positionRisk` 复核发现持仓与预期不一致（L091/L093）；说明：`LIMIT + GTX` 不会立即吃单成交且任何后续滞后挂单均会被 `foreign` 检查拦截，故最小未创建核对窗采用 15 秒而非 60 秒；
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
