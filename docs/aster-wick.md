# `aster-wick`：Aster 挂单接针 + Binance 同步对冲模块

> **风险等级：R3（高风险）** — 涉及 Aster / Binance 真实资金双边开平仓下单、账户凭据与并发写边界、独立状态库持久化及模块启停守卫。
> **回滚基线**：`v0.179.0`。

---

## 1. 背景与策略定位

基于 2026-12-05 对 Aster ∩ Binance 活跃加密永续合约的 7 天实证回测与毫秒逐笔核查：

- **结构性机会来源**：在中小市值活跃山寨币上，Binance 50 bps 盘口深度普遍是 Aster 的 5–10 倍。强平单或大额市价单频繁在 Aster 瞬间击穿 **80–900 bps**（上插针约占 62%、下插针约占 38%），而同期 Binance 价格平稳；抽检 45 起事件中 **98%（44/45）在 5 分钟内回归**。
- **核心机制**：在精选的 30–50 个高流动性对冲池标的上，以 **Binance 实时盘口 + 平滑基差** 为锚，在 **Aster** 上下两侧远档铺设 `GTX`（Post-Only）梯度接针限价单；一旦 Aster 用户流推送真实成交，**毫秒级在 Binance 同步对冲**锁住价差，随后在价差回归（或超时）时双边平仓落袋。
- **模块命名与入口**：
  - 模块标识：`asterWick`（目录 `src/aster-wick/`、路由 `#/aster-wick`、API `/api/aster-wick/*`、独立库 `aster-wick.sqlite`、交易请求域 `aster-wick`、订单前缀 `wk-` / `wh-`）。
  - 页面归属：左侧栏「交易中心（`trading`）」工作区，名称 **「Aster 接针」**。

---

## 2. R3 变更前对齐

### 2.1 要改变的用户可见行为

1. **新增交易页「Aster 接针」（`#/aster-wick`）**：
   - 首版同时交付 **影子观测模式（`shadow`）** 与 **实盘模式（`live`）**（默认 `stopped`，首次运行须在页面明确确认；支持先开影子模式零资金验证真实接针信号与模拟对冲滑点）。
   - 提供总控开关（启动 / 暂停接新单 / 急停全撤）、风险限额配置、自动选币池预览与手工黑白名单、实时挂单网监控、在途持仓管理（含人工强平与异常确认）、逐笔盈亏/延时遥测与盈利曲线。
2. **设置页与告警集成**：
   - 支持通过设置页「模块开关」（`disabledModules`）整体停用本模块（有在途挂单、持仓或待人工核对时返回 409 拒绝关闭）。
   - 复用「执行账户（`oil`）」中的 Binance 账户时，关闭 `oil` 模块前也会把本模块的忙碌状态纳入拦截。
   - 新增飞书告警分组「Aster 接针」，区分关键告警（对冲失败、裸露敞口转人工、熔断停机、WS 断连）与进度通知（接针成交、平仓汇总）。
3. **未配置或关闭时的零影响**：不配置 `asterWick` 块（或在页面未开启运行）时，既有划转、ADL、拆单平仓、原油/海力士/金油、原生跨所、DEX 价差等模块行为与 `v0.179.0` 完全一致。

### 2.2 影响面（目录与文件）

| 层面 | 新增文件 | 修改文件 |
| --- | --- | --- |
| **策略核心与执行** | `src/aster-wick/`（`types.ts`、`store.ts`、`binance-feed.ts`、`scanner.ts`、`quoter.ts`、`hedger.ts`、`unwinder.ts`、`engine.ts`、`http.ts`、`module.ts`） | 无（独立目录，不导入 `src/varlighter/*`） |
| **Aster 客户端最小扩展** | 无 | `src/aster/trading.ts`（显式 `reduceOnly?: boolean`、`placeMarket`、`getPositionMode`、`setLeverage`、`accountBalance`、`allOpenOrdersDetailed`、`allLimitRules`、`tickers24h`、`premiumIndex`、按前缀分发 WS 订单推送） |
| **Binance 客户端与 L205 隔离** | 无 | `src/live/binance.ts`（可选 `allowMultiplierCrypto` 放行同前缀 `1000*` 合约）；`src/service/oil.ts`（双向忙碌守卫）；`src/native-spread/order-policy.ts`（同账户活跃标的互斥校验） |
| **服务装配与配置** | `src/service/aster-wick-config.ts` | `src/service/module-config.ts`、`src/service/config.ts`、`src/service/executor-modules.ts`、`src/service/main.ts`、`src/service/feishu-alerts.ts`、`src/service/independent-trade-requests.ts`、`src/trade-request.ts`、`src/shell-view.ts`、`src/http.ts` |
| **前端页面** | `web/src/AsterWickPage.tsx`、`web/src/aster-wick-form.ts` | `web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`、`web/src/module-switch-form.ts`、`web/src/styles.css` |
| **本地预览、文档与测试** | `docs/aster-wick.md`、`scripts/dev-aster-wick.ts`、`test/aster-wick/*.test.ts` | `AGENTS.md`、`docs/frontend.md`、`scripts/test.ts` |

- **明确不改**：`src/control/main.ts`、主执行库 `executor-live.sqlite` 结构、`deploy/install.sh` 与 systemd 单元、`src/dex/*`、`src/varlighter/*`。

### 2.3 失败表现与回滚方案

- **回滚基线**：`v0.179.0`（`sudo bash install.sh --version v0.179.0`）。
- **回滚步骤与数据影响**：
  1. 回滚前在 `#/aster-wick` 点击「急停全撤」并结清全部在途持仓（或在两所手动确认无 `wk-*` 挂单与未平山寨仓位）；
  2. 若 `config.json` 中写入了 `asterWick` 配置块，回退前移除该块（`v0.179.0` 严格校验未知顶层键）；
  3. 数据目录中的独立库 `aster-wick.sqlite` 可保留或删除，旧版完全不读取，**主库 `executor-live.sqlite` 与其余模块零迁移、零受损**。
- **典型失败降级**：
  - `aster-wick.sqlite` 损坏 → 仅本模块降级不可用并告警，不影响主服务启动与划转/ADL/原生跨所。
  - Aster 或 Binance WS 断线/快照超期 → 毫秒内停止挂新单并尝试撤回活动 `wk-*` 挂单。
  - 对冲结果未知或失败 → 冻结开新单、保留未决持仓并标 `attention` + 飞书高优告警，有界复核后由人工确认处置。

### 2.4 本期明确不做

- 不做跨所自动资金划转。
- 不做 Hyperliquid / Lighter 对冲（首版仅对冲 Binance U 本位标准 / Portfolio Margin 账户）。
- 不做美股 RWA、前 10 大币高频贴盘做市。
- 不首版开放只读 MCP 接口（所有写接口仅接受登录页面会话，只读令牌一律返回 403）。

---

## 3. 已确认的 5 项设计决策

1. **Aster 账户**：采用独立专用 Aster 账户（`secrets.json` `accounts.<name>`，由 `config.json` `asterWick.asterAccount` 引用），配置加载阶段硬校验不得与 `transferPairs` 复用同一账户或 `signer`。
2. **Binance 账户**：支持复用 `oil` 中的 Binance 账户（默认，自动走 Portfolio Margin `/papi/v1/um` 或 Standard `/fapi/v1` 并开启四道 L205 隔离），也支持在 `asterWick.binanceAccount` 指定独立 Binance 凭据。
3. **首版交付范围**：一次交付 `shadow`（零发单实盘行情模拟）与 `live`（实盘），默认 `stopped`。
4. **回归平仓默认方式**：默认 **方案 A（Aster `GTX reduceOnly` Maker 优先，成交后 Binance IOC 秒跟；超时或强平降级方案 B 双边 IOC）**，可在页面切换。
5. **`1000*` 倍数合约**：默认放行两所同名同倍率加密永续（如 `1000SHIBUSDT`、`1000PEPEUSDT`），并强制校验两所实时中间价偏差 `<= 2%`。

---

## 4. 账户、配置与 L205 同账户隔离

### 4.1 配置结构（`config.json` 与 `secrets.json`）

`config.json` 可选顶层块 `asterWick`：

```json
"asterWick": {
  "asterAccount": "wick",
  "binanceSource": "oil",
  "binanceAccountId": "optional-explicit-uid"
}
```

- `asterAccount`（必填）：引用 `secrets.json` `accounts` 中的专用 Aster 账户名（不能与 `transferPairs` 重复，也不能与 `transferPairs` 共用 `signer`）。
- `binanceSource`（可选，默认 `'oil'`）：`'oil'` 复用 `oil` 配置的 Binance 账户；`'dedicated'` 使用 `secrets.json` 中 `asterWickBinance`（`{ accountId, accountMode, apiKey, apiSecret }`）独立账户。
- 不配置 `asterWick` 时，模块处于未配置态，不打开 `aster-wick.sqlite`，不启动额外 WS 流。

### 4.2 L205 四道防线（复用 `oil` Binance 账户时）

1. **专用合约硬黑名单**：永久排除 `CL`、`BZ`、`SKHY`、`SKHYNIX`、`XAU`、`ANT`、`USDT`、`LUNA` 及所有 `TRADIFI_PERPETUAL` / 美股 ETF。
2. **外部持仓与挂单实时排除**：每轮选币与每次挂新单前，同步检查 Binance `positionRisk`、`openOrders`、`executor-live.sqlite` 的 `locks` 表（含 `attention`）与 `native_spread_rules(ended=0)`；只要某标的被外部持有或锁定，立即排除出接针池。
3. **反向防撞拦截**：`native-spread` 开单/开规则前校验 `asterWick.busySymbols()`；设置页关闭 `oil` 模块前由 `oilSwitchBlockers` 校验 `asterWick.busy()`，忙碌时返回 409。
4. **单双向模式自适应**：复用 `createBinanceConnector` 的 `dualSidePosition` 缓存，单向模式传 `reduceOnly`、双向模式传 `positionSide` 且不传 `reduceOnly`。

---

## 5. 核心策略引擎与风控

- **自动选币（`Scanner`）**：每 5 分钟（扣除耗时，L049）并发扫描两所合约目录、24h 成交额、资金费率与 50 档深度；验证中间价一致 `<= 2%`、Aster 24h 量 `>= 30 万`、Binance 24h 量 `>= 1000 万`、A/B 档 50 bps 深度与吃单滑点、实时基差 `<= 30 bps`、资金费率不过热且未临近结算，并叠加 L205 隔离，产出最多 35（上限 50）个活跃标的。
- **挂单网与动量撤单（`Quoter`）**：直连 Binance `wss://fstream.binance.com/stream` `@bookTicker`（新鲜度 `<= 1500 ms`，使用 `anySignal` 遵守 L206），维护 5 分钟 EMA 平滑基差（限幅 `[-25, +25] bps`）。A 档默认 `±80/130/220 bps`（`2000/3000/3000` 美元），B 档默认 `±120/220/350 bps`（`800/1200/1500` 美元），一律 `GTX` Post-Only；严格 Phase A 先撤后补、逆向逼近急撤 vs 有利远离惰性节流；单币 1s `>= 30 bps` / 5s `>= 80 bps` 或 BTC 1m `>= 150 bps` 时撤销近档进入冷却。
- **即时对冲（`Hedger`）**：Aster 用户流 `wk-*` 推送快路径 + 3 秒 REST 对账兜底；按单币单飞锁计算精确十进制净差额（`src/decimal.ts`，L208）；发单前先落库 `wick_hedges(status='inflight')`（L095/L212）；L084 减险 3 级通道（35 bps IOC → 80 bps IOC → 盘口点差 `< 150 bps` 时 MARKET 兜底）；未知结果按原 `clientOrderId` 有界轮询并结合查单后最新持仓核验（L039/L091/L092/L093），超时或超限置 `attention` + `halted` + 飞书加急告警。
- **回归平仓（`Unwinder`）**：价差收窄至 `<= exitTargetBps`（默认 15 bps）或收回 `>= 75%` 偏离、持仓满 `maxHoldMinutes`（默认 20 分钟）或临近付息结算前 5 分钟自动触发；默认方案 A（Aster `GTX reduceOnly` 追价 → 成交即刻 Binance IOC 跟平，超 120s 降级双边 IOC），支持切换方案 B（双边 IOC）及页面手动一键强平。
- **全局熔断与停服恢复**：总在途名义上限 40,000 美元、最大活跃持仓币数 6、当日亏损上限 300 美元（`halted`）、连续 3 笔净亏自动暂停 15 分钟、单币裸露 `> 500` 美元持续 `> 5s` 立即 `halted`；`SIGTERM` 优雅 `drain` 撤清 `wk-*` 并最多等 5s 确认在途对冲；冷启动绝不自动 `running`，先核验 `inflight`/`unknown` 对冲单并清理孤儿 `wk-*`。

---

## 6. 独立存储（`aster-wick.sqlite`）

WAL 模式、`schema_version = 1`，不改动 `executor-live.sqlite`：

1. `wick_config`：键值配置 JSON + `revision` + `updated_at`
2. `wick_orders`：Aster `wk-*` 接针与平仓挂单全量记录
3. `wick_positions`：接针仓位状态机与实盘/影子盈亏记录
4. `wick_hedges`：Binance `wh-*` 对冲/平仓逐笔执行与幂等恢复表
5. `wick_telemetry`：端到端延时与事件采样（保留 14 天定期清理）
6. `wick_commands`：交易请求幂等回执表（接入 `/api/trade-requests/v1/*`，L204）

---

## 7. 接口与前端页面

- **API（`/api/aster-wick/*`，须登录，写接口强制 `x-pa-executor: 1` 与 `requestId`，只读令牌拒绝）**：
  - `GET /api/aster-wick/state`
  - `GET /api/aster-wick/universe`
  - `GET /api/aster-wick/history?before=&limit=&mode=`
  - `GET /api/aster-wick/telemetry?hours=24`
  - `POST /api/aster-wick/config`
  - `POST /api/aster-wick/start`
  - `POST /api/aster-wick/pause`
  - `POST /api/aster-wick/stop`
  - `POST /api/aster-wick/emergency-cancel`
  - `POST /api/aster-wick/positions/:id/unwind`
  - `POST /api/aster-wick/positions/:id/dismiss`
- **页面（`#/aster-wick`，`web/src/AsterWickPage.tsx`）**：4 个子页签（运行总览、选币与挂单网、参数与风控、流水与收益），零内联样式/脚本，独立纯函数校验模块 `web/src/aster-wick-form.ts`，独立本地预览脚本 `scripts/dev-aster-wick.ts`。

---

## 8. 实际实现回填与上线前现场核实清单

### 与初版设计的实际微调项

1. **事务级成交去重与状态机防覆盖**：`wick_orders` 新增 `accounted_qty` 列并通过 `claimOrderFillDelta()` 与 `wick_positions` 同事务记账；`WickUnwinder.evaluatePosition` 在 `await aster.depth` 之后事务内重读状态，拒绝在 `hedging` 阶段强平，且 `checkAndFinalizeClosed` 在确认残留 Maker 终态后才原子落库 `closed`，避免迟到推单或并发对冲改写账本。
2. **撤单/停机竞态闭环**：`WickQuoter` 以 `cancelAllEpoch` + `inFlightOps` 同时追踪在途发单与在途撤单；`WickEngine.stop()` 若仍有未确认终态的实盘挂单则保持 `paused` 继续补撤与兜底对账；`pause()` / `stop()` 拒绝覆盖 `halted`（含异步撤单窗口内并发触发的熔断停机）。
3. **L205 双向实时隔离**：`readLocalBinanceL205` 在每拍挂单前同步读取 `locks` 与 `native_spread_rules`（读取 `ticket.symbol` 且涉及 Binance，读库或解析异常时 fail-closed 全撤）；`createBinanceConnector.allOpenOrderSymbols` 合并普通挂单与条件单；反向碰撞检查下沉到 `createNativeExecution`（覆盖 `prepareNative`、`startNative` 与 `/api/confirm`）；`config.ts` 与 `oilSwitchBlockers` 禁止在 `asterWick` 复用 `oil` 时单独停用 `oil`，并禁止 `dedicated` 与 `oil` 共用同一 Binance `accountId`。
4. **自适应 REST 权重与游标分页**：REST 对账在流健康且无实盘持仓时降频至 15 秒（降级或持仓时 5 秒），基差/影子盘口每 15 秒轮询 5 币，常规运行权重约 200–250/分钟；历史接口 `/api/aster-wick/history` 采用 `(closed_at, id)` 复合 `PageCursor` 分页；所有 4xx 业务拒绝（含实盘预检失败）均持久化为 `rejected` 命令回执以解除前端 `DomainTradeRecovery` 挂起。

### 首版实盘上线前的现场核实清单

1. **配置与账户边界**：在服务器 `config.json` 与 `secrets.json` 配置独立专用 Aster 账户（独立地址与独立 API signer，绝不与划转配对共用）并确认 Aster 合约账户已设为单向持仓模式（One-Way / `BOTH`）；复用 `oil` Binance 账户时确认 `oil` 模块开启，独立账户时补充 `asterWickBinance` 密钥。
2. **先跑影子观测（24–72 小时）**：升级并重启后进入 `#/aster-wick`，先以 `shadow` 模式核对自动选币池、L205 隔离清单、Binance 直连 WS 延迟与 Aster 用户流稳定性，确认无频繁断流或基差异常。
3. **小额实盘首测**：调低参数（如单档 `50–100` 美元、`maxTotalNotionalUsd = 500`、`maxActiveSymbols = 2`）勾选确认启动 `live`，核对首笔接针 `wk-c*` → Binance `wh-*` 同步对冲延迟、实际滑点与方案 A `wk-u*` Maker 回归平仓全链路后再逐步放量。
