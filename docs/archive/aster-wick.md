# `aster-wick`：Aster 挂单接针 + Binance 同步对冲模块（已于 v0.259.0 下线归档）

> **归档说明**：Aster 接针模块（`aster-wick`）已于 `v0.259.0` 整体下线并由 Gate + Bitget 并行接针模块 `cex-wick` 替换（详见 [docs/archive/cex-wick.md](cex-wick.md)，`cex-wick` 亦已于 `v0.322.0` 下线归档）。本文档仅作为历史记录与兼容回滚依据保留。

### 接针原单状态与来源时间（R3，回滚基线 `v0.195.0`）

已成交 1、委托量 4 的原单先报撤销、后报仍活动时，若将旧撤销配上新时间，重启后的手动强平可跳过原单并再发 3。此次修复涉及 Aster 原单回报合并、活动委托快照、撤单回报和接针 SQLite 恢复。目标是在状态矛盾时保留原编号和已核实的累计成交，只有原账户的终态覆盖冲突、且成交已入账时才按剩余仓位继续。验证限于 Windows 离线替身。回退前停用接针，在原账户核实双所挂单、持仓与在途成交，结清后备份接针数据库，再切回 `v0.195.0`。

同量回报按交易所的状态时间合并。活动和终态同刻且同量时，两个到达顺序都继续核对原单。新回报的数量低于已见累计时，保留已见成交量和对应价格，按新矛盾的时刻等待核实。查单、活动列表、撤单返回和推送都走同一判断。已有交易所状态时间时，发起撤单只改变档位的等待状态。强平在发送前再次检查同仓原单、排队的回报和剩余数量。

增量迁移只把未平实盘仓位关联的旧平仓撤销、过期和拒绝记录标为待查，保留原编号、来源时间和记账数据。由原账户回报重新证实后，才释放相应余量。SQLite 的 `user_version` 仍为 1，旧版不能接手续做待查委托。[离线复核记录](reviews/2026-12-06-aster-ledger-audit.md)

### 2026-12-06 成交与撤单核验（R3，回滚基线 `v0.194.0`）

本批影响接针开仓、回归平仓、撤单改挂与冷启动。Binance 原单回执、已记账数量和金额、对应仓位增量须一起提交。Aster 分笔回报按原单累计成交额记账，平仓费用按该单发送时的委托类型估算。任何查无都保留原编号，待取得终态与成交证据后才能替换或继续平仓。

独立复核要求补齐账户归属、平仓原单与历史补价的边界。换绑及启动恢复须核对未记账原单的账户，遇到身份矛盾保留原账本。手动强平与自动平仓都须先核实库中同仓的未结委托。Aster 回报须匹配客户编号、已知交易所编号、标的、方向、持仓模式及原始数量；缺价也要先保留最高已见成交量。已平仓的同量补价只修正原账本与盈亏。故障或证据不足时保留原编号供原账户恢复，回退仍按下述 `v0.194.0` 的停机结清流程执行。本次接针复核与配对拆单历史修复独立验证。

原单分别保存最高累计成交量、该数量的均价来源时间和可采信的交易所状态时间。早于已见活动状态的同量撤单终态不能释放余量；只有对应原单的可信终态且成交已记账，才允许发送替代平仓单。普通评估占用同一仓位时，手动强平应明确返回可重试，受理状态须能从账本核实。已结束委托的同量更价若只写到原始回报，冷启动须按原单重放至原仓位和日盈亏。保留旧账和原编号供恢复，回滚基线仍为 `v0.194.0`。

写入失败时回滚整笔结算，按原编号查回。旧库已有成交但无法确认逐单记账或费率来源时保留历史并转人工核对。回退到 `v0.194.0` 前停用接针，核对并结清双所挂单、仓位和在途回执，保留独立 SQLite 库及备份。旧版不能安全接管本批尚未核实的委托。历史详情产品需求和实盘验证另行跟踪。故障注入与满标的回放见[逐项验收记录](reviews/2026-12-06-aster-ledger-audit.md)。

> **风险等级：R3（高风险）** — 涉及 Aster / Binance 真实资金双边开平仓下单、账户凭据与并发写边界、独立状态库持久化及模块启停守卫。
> **回滚基线**：首版模块基线 `v0.179.0`；页面凭据录入与动态激活（第 9 节）基线 `v0.185.1`；服务重启自动恢复（第 11 节）基线 `v0.188.0`。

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
   - 自 `v0.186.0` 起改为在 `#/aster-wick` 页面内直接录入、更换与移除账户凭据并启停（同 `MEV`，不进设置页「模块开关」与 `disabledModules`）；若曾在 `v0.180.0–v0.185.1` 将 `asterWick` 加入 `disabledModules`，升级前须先从 `disabledModules` 移除。
   - 复用「执行账户（`oil`）」中的 Binance 账户时，关闭 `oil` 模块前也会把本模块的启用与忙碌状态纳入拦截。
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
  "binanceSource": "oil"
}
```

- `asterAccount`（必填）：引用 `secrets.json` `accounts` 中的专用 Aster 账户名（不能是已下线 ASTER 配对引用的账户——`config.json` 的 `pairs` 保留供回退，见 [pair-removal.md](pair-removal.md)——也不能与这些账户共用 `signer`；可以是同一主钱包名下新开的子账号，见第 10 节）。
- `binanceSource`（可选，默认 `'oil'`）：`'oil'` 复用 `oil` 配置的 Binance 账户；`'dedicated'` 须同时填写 `binanceAccount`（`{ accountId, accountMode, credentialVersion }`）并在 `secrets.json` 中配 `asterWickBinance`（`{ apiKey, apiSecret }`）。
- **页面直接录入（v0.186.0 起，默认推荐）**：不要求修改 `config.json` 与 `secrets.json`，见第 9 节。当 `config.json` 配置了 `asterWick` 时，以 `config.json` 为托管优先（页面只读）。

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
- **全局熔断与停服恢复**：总在途名义上限 40,000 美元、最大活跃持仓币数 6、当日亏损上限 300 美元（`halted`）、连续 3 笔净亏自动暂停 15 分钟、单币裸露 `> 500` 美元持续 `> 5s` 立即 `halted`；`SIGTERM` 优雅 `drain` 撤清 `wk-*` 并最多等 5s 确认在途对冲，**保留持久化运行意图不覆写**；冷启动先核验 `inflight`/`unknown` 对冲单并清理孤儿 `wk-*`，核验与预检全部干净时按停机前状态自动恢复（见第 11 节）。

---

## 6. 独立存储（`aster-wick.sqlite`）

WAL 模式、`schema_version = 1`，不改动 `executor-live.sqlite`：

1. `wick_config`：键值配置 JSON + `revision` + `updated_at`
2. `wick_orders`：Aster `wk-*` 接针与平仓挂单全量记录
3. `wick_positions`：接针仓位状态机与实盘/影子盈亏记录
4. `wick_hedges`：Binance `wh-*` 对冲/平仓逐笔执行与幂等恢复表
5. `wick_telemetry`：端到端延时与事件采样（保留 14 天定期清理）
6. `wick_commands`：交易请求幂等回执表（接入 `/api/trade-requests/v1/*`，L204）
7. `wick_runtime_state`：单行持久化运行意图（`desired_status`/`desired_mode`/账户身份三元组/原因/连亏冷却截止时间；随 v0.189.0 增量补建，保持 `schema_version = 1` 向后兼容 `v0.188.0`）

---

## 7. 接口与前端页面

- **API（`/api/aster-wick/*`，须登录，写接口强制 `x-pa-executor: 1` 与 `requestId`，只读令牌拒绝）**：
  - `GET /api/aster-wick/state`（不进 `ReadViewCache`，保持实时读取；内部 `dailyClosedStats` 与 `listActivePositions` 按 `positions` 写版本号与 UTC 日起点缓存，事务回滚失效）
  - `GET /api/aster-wick/universe`
  - `GET /api/aster-wick/history?before=&limit=&mode=`（纳入展示读 `ReadViewCache` 204/增量协商）
  - `GET /api/aster-wick/positions/:id/orders?leg=aster|binance&after=&limit=&mode=`（已结束仓位的双腿委托只读明细，见第 12 节）
  - `GET /api/aster-wick/telemetry?hours=24`（纳入展示读 `ReadViewCache` 204/增量协商；存储层预编译 SQLite 语句并按「遥测汇总」与「已平仓权益曲线」两层写版本号 + 窗口滑出边界缓存）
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
5. **只读热路径与前端请求收敛**：`openWickStore()` 初始化阶段全量预编译静态 SQLite 语句，并以分表写版本号、事务回滚失效与时间下界标记缓存 `dailyClosedStats` 与两层 `telemetrySummary`；前端 `AsterWickPage` 将 `/telemetry?hours=24` 订阅改为 `enabled: state !== null && tab === 'overview'`（保留 v0.186.0 未配置向导态隔离）并按页签决定是否并发刷新 `refreshAll`，消除非概览页签的冗余遥测查询与概览页手动刷新串行等待。

### 首版实盘上线前的现场核实清单

1. **配置与账户边界**：在服务器 `config.json` 与 `secrets.json` 配置独立专用 Aster 账户（独立地址与独立 API signer，绝不与划转配对共用）并确认 Aster 合约账户已设为单向持仓模式（One-Way / `BOTH`）；复用 `oil` Binance 账户时确认 `oil` 模块开启，独立账户时补充 `asterWickBinance` 密钥。
2. **先跑影子观测（24–72 小时）**：升级并重启后进入 `#/aster-wick`，先以 `shadow` 模式核对自动选币池、L205 隔离清单、Binance 直连 WS 延迟与 Aster 用户流稳定性，确认无频繁断流或基差异常。
3. **小额实盘首测**：调低参数（如单档 `50–100` 美元、`maxTotalNotionalUsd = 500`、`maxActiveSymbols = 2`）勾选确认启动 `live`，核对首笔接针 `wk-c*` → Binance `wh-*` 同步对冲延迟、实际滑点与方案 A `wk-u*` Maker 回归平仓全链路后再逐步放量。

---

## 9. 页面直接录入与动态激活（v0.186.0，R3）

- **回滚基线**：`v0.185.1`（`sudo bash install.sh --version v0.185.1`）。不改动 `deploy/install.sh`、systemd 单元与 `executor-live.sqlite` 结构。
- **常驻入口与模块开关对齐**：`src/service/module-config.ts` 中 `asterWick` 改为 `kind: 'block'`（与 `mev` 一致），不再进入设置页「模块开关」显示“未配置 / 先导入”。左侧栏「交易中心 → Aster 接针」始终可见；未配置账户时整页展示账户配置向导，**不创建 `aster-wick.sqlite`、不连 WS、不占账户锁**。
- **凭据存储与安全边界**：
  - 页面提交至 `POST /api/aster-wick/setup`（移除走 `POST /api/aster-wick/setup/reset`），请求体限 16 KiB，强制登录会话 + `x-pa-executor: 1`，只读令牌一律 403，且不写入 `wick_commands` 与日志。
  - 凭据以 `0o600` 原子临时文件（`O_CREAT | O_EXCL | O_NOFOLLOW` + `fsync` + `rename`）保存在服务数据目录 `aster-wick-credentials.json`（与 `mev-wallet.json` 同构），读取校验普通文件、无符号链接、16 KiB 上限及 POSIX 600 权限与属主，启动与移除时清扫遗留 `.tmp`。
  - 冲突防线：校验私钥推导的 `signer !== user`，与 `secrets.accounts` 全部钱包/signer、原生跨所 Aster 账户及 `MEV` 热钱包双向防撞；接针 `pendingAddresses` 与原生账户的保存期预占都在首个异步等待前生效，双方读取活动与预占地址，覆盖两个方向的核验、取锁和写盘交错。`binanceSource === 'dedicated'` 时拒绝与 `oil` 共用 `accountId` 或 `apiKey`；`config.json` 已有 `asterWick` 时托管优先（页面接口返回 `409 managed`）。
  - 跨账户旧库保护：非秘密元数据 `aster-wick-account.json` 记录上次活跃账户；若 `aster-wick.sqlite` 仍有未平实盘持仓、`attention`、未终结实盘挂单或未结清对冲，禁止直接切换到不同账户（允许重录原账户恢复结清）。
  - L207 吊销核验：非托管模式下每次 `start()` 前核验磁盘凭据文件仍在，手工删除文件后拒绝启动新会话且不回写内存旧凭据。
- **常驻管理器与动态隔离（`src/service/aster-wick.ts`）**：
  - 按代次（`generation`）在共享 `AsterClient`（共用出口 IP 权重预算）上动态创建 `AsterTradingConnector`、按代次拉起/终止 Aster `runUserStream` 与主机账户锁 `holdAccountLocks`。
  - 激活后无需重启立即生效 L205 本地 SQLite 隔离、`native-spread` 反向冲突拦截、`oilSwitchBlockers` 与 `DomainTradeRecovery`。
  - 热更换与移除须在引擎空闲（`stopped`，或零实盘持仓/挂单/对冲/待核对的 `halted`）时执行，经同步原子守卫 `tryBeginDeactivate()` 封闭与并发 `start`/`config` 的竞态。
  - 录入、更换与移除均推送脱敏的飞书进度通知（仅含首尾脱敏地址，不含任何私钥或 API 密钥）；非 HTTPS 且非本机/Tailscale 地址打开页面时表单顶部展示明文风险提醒。
- **回滚到 `v0.185.1`**：先在页面停止策略；若不想在服务器保留页面录入的私钥文件，在「参数与风控 → 账户与凭据管理」点击「移除账户凭据」后再回退。`v0.185.1` 及更早版本忽略 `aster-wick-credentials.json` 与 `aster-wick-account.json`；使用 `config.json` 托管的不受影响。

---

## 10. 账户地址文案与冲突报错（v0.186.2，R1）

- **回滚基线**：`v0.186.1`。只改文案与报错文本，接受与拒绝的判定不变，不改凭据文件、状态库与接口字段。
- **起因**：页面栏名写「Aster 主钱包地址（user）」，用户想用配对所在主钱包名下的子账号时填了主钱包地址，被 `shared_wallet` 拒绝，报错又只说“已被其他账户或模块使用”，看不出撞了谁、该填什么。
- **`user` 的含义**：实际下单账户自己的地址。配对的多侧、空侧子账号也是各自用子账号地址作 `user`、各自的 API 钱包签名（`src/aster/trading.ts`）。所以接针可以用**同一主钱包名下新开的子账号**：填该子账号的地址与单独授权给它的 API 钱包。冲突校验只比对地址本身（`secrets.json` `accounts` 的全部 `user` 与 `signer`、MEV 热钱包、Apyx 钱包），不查所属主钱包。
- **仍然拒绝**：主钱包自己的地址（配对的主账户已登记在 `accounts`）、配对已在用的多侧或空侧子账号、任何已登记账户在用的 API 钱包。
- **改动**：
  - 栏名改为「Aster 账户地址（user）」，提示写明可填独立钱包或子账号地址、不填主钱包地址；相关校验文案同步把「主钱包地址」改为「账户地址」。
  - `shared_wallet` 与 `shared_signer` 的报错指出撞上的是哪一项（如「ASTER 账户「main」的账户地址」「MEV 热钱包」）并给出子账号的填法。归属由 `AsterWickSetupConflicts.describeAddress` 提供（`src/service/main.ts`），只在已判定冲突后用于拼文案，不参与判定；未提供时退回通用说法。保存时与启动时的校验共用同一文案。
- **待实测**：同一主钱包名下第三个子账号实盘跑接针尚未在真实账户上验证（子账号间保证金隔离、单向持仓模式、用户流），按第 8 节清单先影子后小额核对，结果回填 [live-results.md](live-results.md)。

---

## 11. 服务更新与重启自动恢复（v0.189.0，R3）

### 11.1 R3 变更前对齐

- **用户可见行为**：
  1. 持久化模块最新运行意图（`stopped` / `shadow` / `running` / `paused` / `halted`，含 `mode`、暂停/停机原因及连亏冷却截止时间）。
  2. 服务升级或重启（含 `SIGTERM` 优雅停机与异常退出后重启）后，冷启动先完成全部未结对冲恢复、交易所 `wk-*` 遗留挂单撤清与 DB 实盘挂单查单；确认账户身份三元组一致、L207 凭据文件有效、无异常且实盘预检通过后，自动恢复停机前的 `shadow` / `running` / `paused` 状态并推送飞书进度通知。
  3. 页面运行总览顶部展示「服务重启已自动恢复」或「重启自动恢复已拦截」提示（`recoveryNotice`），可点「知道了」收起，人工执行任一启停操作后服务端自动清空；实盘启动确认弹窗同步告知重启自动恢复与异常拦截规则。
- **影响面**：`src/aster-wick/types.ts`、`src/aster-wick/store.ts`、`src/aster-wick/engine.ts`、`src/aster-wick/quoter.ts`、`src/service/aster-wick.ts`、`src/service/feishu-alerts.ts`、`web/src/AsterWickPage.tsx`、`web/src/AsterWickSetup.tsx`、`web/src/aster-wick-form.ts`、`scripts/dev-aster-wick.ts`、`test/aster-wick.test.ts`、`test/aster-wick-setup.test.ts`。不改动 `src/aster-wick/http.ts`、`src/control/main.ts`、`executor-live.sqlite` 与 `deploy/install.sh`。
- **失败表现与回滚方案**：
  - 回滚基线：**`v0.188.0`**（`sudo bash install.sh --version v0.188.0`）。
  - `wick_runtime_state` 以增量 `CREATE TABLE IF NOT EXISTS` 建在 `aster-wick.sqlite` 内，**保持 `PRAGMA user_version = 1` 不变**；回滚至 `v0.188.0` 时旧版完全忽略该表，零报错、无需改配置或删库。
  - 任意安全门禁不通过（存在 `attention` / 未结对冲 / 未确认实盘挂单 / L207 凭据失效 / 停机窗口成交 / 今日实盘已触日亏上限 / 实盘预检失败 / 跨账户配置变更）均 fail-closed 降级为 `halted`、`paused(live)` 或 `stopped`，覆写持久化防再次重启幽灵自启，并推送 `aster-wick-fault` 告警。
- **本期明确不做**：不新增独立“禁用重启自动恢复”配置开关；不跳过冷启动账本核验、停机窗口成交拦截或实盘预检；不在 `initialize()` 内阻塞等待完整选币池扫描。

### 11.2 实际做法与安全边界

1. **写入时机与 `drain()` 隔离**：`start`、`pause`（在发起异步撤单前先落盘 `paused`，并在页面连亏冷却期提供「取消自动恢复」按钮）、`stop`（在发起异步撤单前先落盘 `paused`/`stopped`，防止撤单途中遇 `SIGTERM`/崩溃重启复活 `running`）、`emergencyCancel`（在发起异步撤单前即落盘 `halted`）、`enterHalted`、`handlePositionClosed`（连亏暂停）与冷却到期切回运行时（带 `lifecycleActive === 0` 互斥与 `lifecycleGeneration` 递增）同步写入 `wick_runtime_state`；`beginStop()` / `drain()` 绝不覆写运行意图，且 `WickQuoter.cancelSlotInner` 按订单自身 `order.mode` 决定是否发交易所撤单。
2. **账户身份绑定与凭据变更清零**：`wick_runtime_state` 绑定 `(asterAccountId, binanceSource, binanceAccountId)`；冷启动三元组不匹配时丢弃旧意图并覆写落地态。页面 `setup()` 写入凭据后与 `reset()` 删除凭据后均调用 `clearWickRuntimeState(dir)`（文件不存在时不建库），且 `setup()` 派生的新代次显式传 `allowAutoResume: false` 兜底，确保新录入、更换或移除后重录的账户绝不自动启动。
3. **有界冷启动预检、严密未决挂单拦截与两阶段恢复**：
   - L207 磁盘凭据校验覆盖冷启动外部调用之前、各阶段与预检每次退避重试之前；失效立即停机，绝不复用已吊销的内存密钥发签名请求。
   - 冷启动遗留挂单撤单失败、`-2011` 后查单失败、DB 活动实盘单查回非终态且补撤未达终态、或预检期间异步触发 `halted`/`attention`/新成交时，一律按 L091 拦截自动恢复并落盘安全终态。
   - `initialize()` 阶段仅执行账本核验与轻量化实盘预检（`allOpenOrdersDetailed` 首次失败且需恢复实盘时有界补读 1 次；`getPositionMode` / `accountBalance` / `dedicated` Binance `preflight` 区分硬拒绝不重试 vs 瞬时网络故障按 `[1s, 2s]` 退避最多 3 次，单次 `anySignal([signal], 8s)`，收到 `signal` 中止时立刻退出且**保留原持久化意图不覆写**）。
   - 恢复成功后立即启动 Binance WS（订阅活跃持仓 + `BTCUSDT`）并置 `lastScanAt = 0`，选币池刷新与杠杆确认在暴露引擎后由 `stepOnce` 首拍后台非阻塞推进（扫描失败带 15s 退避；连亏冷却到期切回运行时无条件同步完整选币池至 WS）；实盘冷启动给予 15s `asterStreamWarmupUntil` 预热窗口，用户流连上前绝不挂新单也不误报断流故障，超时未连即转入正常断流保护与告警。
4. **待实测**：真实服务器上执行页面「系统更新」触发执行面重启后的影子/实盘自动恢复与真实 Aster 用户流衔接（本机以替身与单测验证）。

---

## 12. 已结束仓位的双腿委托明细（v0.200.0，R2，回滚版本 v0.199.1）

对应 issue #149。历史页原来只有仓位汇总，复核多次接针、部分成交和费用缺证时只能查库。本节只加只读查看，不改引擎的下单、对冲与记账逻辑，不改表结构（`user_version` 仍为 1），也不加只读令牌或 MCP 权限。

- **接口**：`GET /api/aster-wick/positions/:id/orders?leg=aster|binance&after=&limit=&mode=`，与本模块其他接口放在同一个 `requireSession` 之后，只读令牌返回 403 `read_token_forbidden`；不在 `ReadViewCache` 展示读列表里，也不在只读令牌白名单里。实现在 `src/aster-wick/order-detail.ts`，由 `WickEngine.positionOrdersView` 与 `AsterWickViews.positionOrders` 转发。
  - `leg` 必填：`aster` 读 `wick_orders`（`catch` 接针、`unwind` 回归平仓），`binance` 读 `wick_hedges`（`hedge` 对冲、`unwind` 平仓对冲）。`mode` 可选，给出且与仓位模式不符时按不可用处理；无论是否给出，都只返回与仓位同模式的委托。
  - 分页：按 `(下单时间, 原委托编号)` 升序的键集游标，`after` 为上页返回的 `nextAfter`（形如 `<毫秒>.<clientOrderId>`），`limit` 默认 20、上限 100。Aster 腿按 `created_at`，Binance 腿按 `sent_at`；翻页期间新下的委托只会出现在游标之后，不重复；下单时间早于当前游标、事后才补绑到该仓位的委托不会出现在本次翻页里（合计按全量计算，仍会计入），重新打开详情即可看到。
  - 仓位不存在（含将来被保留策略清理）或模式不符返回 404 `position_unavailable`；仓位未结束返回 409 `position_open`；接针数据库已关闭返回 503。
- **响应**：`{ position, leg, items, nextAfter, totals, gaps }`。
  - `items[]`：`role`、`clientOrderId`、`venueOrderId`（Aster 交易所编号或 Binance `remoteId`）、`side`、`orderType`、`price`、`qty`、`tier`/`attempt`、`placedAt`、`reportAt`（Aster 为成交回报或状态时间，Binance 为回执时间）、`closedAt`、`status`、`terminal`、`needsStatusCheck`、`filledQty`、`avgPrice`、`filledNotional`、`accountedQty`、`accountedNotional`、`accounting`、`feeUsd`、`feeSource`、`error`。
  - 缺证不补零：已成交但无均价时 `filledNotional = null`；旧账没有逐单记账金额时 `accountedNotional = null`、`accounting = 'unknown'`；零成交是确定的 `'0'`。Binance 腿不保存逐单已记账数量，`accountedQty = null`。
  - `terminal`：Aster 委托须已关闭、状态为成交/撤销/过期/拒绝且不在待查（`needsStatusCheck`）；Binance 为 `filled`/`partial`/`canceled`/`rejected`。`inflight`、`unknown` 和待查委托一律不算结清。
  - `feeSource`：`estimated`（Binance 按 taker 费率对成交金额估算，即账本现有 `fee_usd`）、`simulated`（影子模拟）、`not_recorded`（Aster 委托没有逐单费用列，仓位费用按委托类型估算后只记在汇总里）、`missing`（已成交但无费用）、`no_fill`。
  - `totals[]`：该腿每个角色的委托数、成交数量合计、已记账数量合计、成交金额合计（有一笔缺证即为 `null`，并给出缺证笔数）、未终态与未完成记账笔数，以及对比的仓位字段（`asterQty`/`asterClosedQty`/`binanceQty`/`binanceClosedQty`）和 `matches`。Aster 用已记账数量对比，Binance 用成交数量对比。合计按该腿全部委托计算，不受分页影响。
  - `gaps[]`：对不上的两个数、缺均价、未确认终态、记账未完成和缺费用证据的中文说明。
- **页面**：「流水与收益」页签的历史已平仓位表新增「委托」列，点「查看委托」在表下打开只读详情，再点「收起」或「关闭」收回；切换模式筛选也会关闭。详情分 Aster 腿、Binance 腿两块，各自先列角色合计与仓位汇总并排的对平表（对不上时显示两个数），再列委托分页表，「加载更多委托」按游标续读。打开时各腿只读一次，不轮询；关闭、切页签或离开页面时中止在途请求。表格放在 `.table-wrap` 内横向滚动，沿用 `.aw-table`、`Badge`、`Callout`、`TableEmpty`，未新增样式。
- **验证**：`test/aster-wick-orders.test.ts` 覆盖同刻多笔分页与翻页中追加、模式与仓位隔离、多次接针和部分成交的合计对平、缺均价与缺费用显示未知、零成交、待查终态、仓位不存在/模式不符/未结束、参数越界和只读令牌拒绝。浏览器验收见 [reviews/2026-12-07-issue-evidence-views-and-summary.md](reviews/2026-12-07-issue-evidence-views-and-summary.md)。
- **回滚**：回到 `v0.199.1` 即可，无数据迁移；旧版不认识该路由，返回 404。

---

## 13. 影子实时行情撮合与单币静默新鲜度拆分（R3，回滚基线 `v0.225.0`）

### 13.1 R3 变更前对齐

- **要改变的用户可见行为**：
  1. **影子观测（`shadow`）改为 Aster 公开 WebSocket 实时撮合**：新增 `AsterPublicFeed` 订阅候选池标的的 `@aggTrade` 与 `@bookTicker`，毫秒级判定影子挂单成交（买单看成交价严格穿价或同价卖方主动吃单 `m !== false`、或卖一压穿；卖单对称），并按每币节流刷新 EMA 基差，消除原先 35 秒 REST 抽样盲区；同时对影子挂单校验即时 Aster 盘口模拟 GTX `-5022` 拒单（且不消耗 REST 刷新预算），避免基差偏离时产生假成交。REST 轮询 `pollShadowAndBasis` 保留为 WS 覆盖不足时的兜底。
  2. **拆清 Binance WS 连接保活与单币盘口静默容忍**：全局 WS 及所属分片断流保护仍沿用 `bookFreshnessMs`（默认 `1500 ms`，单调时钟与墙钟双期限校验），断线或重连立即清空受影响分片缓存并触发 `wsOutageGuarded`；在全局流与所属分片均新鲜的前提下，单币允许无盘口变动的最长静默时间由新增配置 `symbolBookFreshnessMs`（默认 `60_000 ms`，范围 `5_000–300_000 ms`）约束，避免中小山寨币清淡时段因 1.5 秒无变动被每秒反复全撤并耗尽刷新配额。实盘对冲仅第 1 轮优先用 WS 缓存，第 2/3 轮重试（含市价兜底点差门禁前）强制直读实时 REST 盘口。
  3. **实盘语义零妥协**：`AsterPublicFeed` 仅用于影子虚拟撮合与节流 EMA 基差更新，**绝不**在 `live` 模式触发虚拟成交，也**绝不**替代或干扰真实 Aster 用户流、撤单/对冲状态机与资金账本；在 `pause`、`stop`、`emergencyCancel`、`enterHalted`、连亏暂停与 `drain` 时均停止连接避免空转。
- **影响面**：
  - 新增：`src/aster-wick/aster-feed.ts`、`test/aster-wick-feeds.test.ts`
  - 修改：`src/aster-wick/types.ts`、`src/aster-wick/binance-feed.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/hedger.ts`、`src/aster-wick/unwinder.ts`、`src/aster-wick/engine.ts`、`test/aster-wick.test.ts`、`docs/aster-wick.md`
  - 明确不改：`aster-wick.sqlite` 表结构（`PRAGMA user_version = 1` 不变）、`web/` 页面与表单（`validateWickConfigDraft` 已通过 `...base` 透传后端配置）、`deploy/install.sh`、systemd 单元、其他交易模块。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.225.0`（`sudo bash install.sh --version v0.225.0`）。无数据库迁移，旧版加载 `wick_config` 时忽略多余键 `symbolBookFreshnessMs`；回滚前若在实盘运行，先急停撤单并结清在途实盘持仓。
  - **典型失败降级**：`AsterPublicFeed` 断连、业务行情静默超时（独立于 `LIST_SUBSCRIPTIONS` 控制应答）、订阅列表为空、保活发送失败或收到协议错误时清空缓存并按 L206 `anySignal` 指数退避重连，期间 `pollShadowAndBasis` 自动回退 REST 兜底，不影响实盘下单与风控；`BinanceBookFeed` 任一分片断连或静默超限时立即清缓存并触发断流保护撤单。
- **本期明确不做与未实测项**：
  - 明确不做：不在前端表单新增 `symbolBookFreshnessMs` 输入框；不修改默认挂单偏离档位（A 档 ±80 bps / B 档 ±120 bps）与动量撤单阈值；不将 `AsterPublicFeed` 纳入实盘强制断流停机门禁。
  - 尚未在线上实测：`data.st !== 1` 与真实 Aster 生产环境 WS `@aggTrade` 的 `m`/`a` 字段及生产环境长期运行表现，须在线上影子模式升级后观察首轮日志与成交记录核验。

### 13.2 实际落地与审查结论

- **实际做法**：
  - `src/aster-wick/aster-feed.ts` 实现直连 `wss://fstream.asterdex.com/stream?streams=<sym>@bookTicker/<sym>@aggTrade` 的 `AsterPublicFeed`（每连接 ≤ 80 标的 / 160 流），具备 L100 单调乱序过滤、combined stream 前缀一致性核验、正数成交量校验、30s `LIST_SUBSCRIPTIONS` 保活与独立业务静音 95s 看门狗、空订阅/协议错/发送失败 L206 `anySignal` 指数退避重连、23h50m 例行轮换与热订阅/缩容防复活保护。
  - `src/aster-wick/quoter.ts` 新增 `handleAsterBookTicker`（10s 节流 EMA 基差 + 影子穿盘成交）、`handleAsterAggTrade`（纯影子方向性成交判定，不更新 EMA、绝不触碰实盘）、共享竞态保护 `tryFillShadowSlot` 及不消耗 REST 配额的影子 GTX `-5022` 保护；`pollShadowAndBasis` 在 Aster WS 盘口新鲜时跳过 REST `depth` 轮询以节省权重。
  - `src/aster-wick/binance-feed.ts` 新增 `getFreshBook(symbol, streamMaxAgeMs, symbolMaxAgeMs)`，多分片下为每片注入 `BTCUSDT` 心跳金丝雀并独立核验所属分片与全局流的单调+墙钟双期限，断连立即清空受影响分片缓存；`quoter.ts`、`hedger.ts`（第 1 轮用 WS 缓存，第 2/3 轮重试强制实时 REST `binance.quote()`）与 `unwinder.ts` 均切至该接口。
  - `src/aster-wick/engine.ts` 将 `asterFeed` 生命周期接入启动、扫描热更新、冷却恢复以及 `pause`/`stop`/`emergencyCancel`/`enterHalted`/连亏暂停/`drain` 全路径，同时保持实盘模式下零虚拟成交、零断流停机干扰的硬隔离。
- **验证与独立审查**：两轮独立 R3 审查已通过（基线 `00d54e51`，修复 `e79d3674`），详见 [reviews/2026-12-09-aster-wick-shadow-freshness.md](reviews/2026-12-09-aster-wick-shadow-freshness.md)。

---

## 14. 影子模式自动实盘录制与影子平仓委托补记（R2，回滚基线 `v0.233.0`）

### 14.1 变更前对齐（行为、影响面、失败与回滚）

- **要改变的用户可见行为**：
  1. **影子模式（`shadow`）默认自动开启实盘录制**：启动影子观测、冷启动自动恢复影子或连亏冷却到期恢复影子时，自动同步开启实盘数据录制，将可用于策略复盘与参数优化的四类数据落盘至独立库 `aster-wick-recording.sqlite`：
     - 双所 BBO 盘口（Binance + Aster 买一/卖一价与量；价变必录，价不变仅盘口量变化 ≥25% 且间隔 ≥500ms 才录，另每 60s 写关键帧，按 L214 单调游标与断档占位行记录连续性；自第 19 节起改为压缩分块存储，记录内容不变（见 19.3））；
     - Aster 全量 `@aggTrade` 逐笔成交（含成交价、量、`isBuyerMaker` 与 `aggTradeId`）；
     - 完整选币扫描快照（每轮候选池 A/B 档评分、24h 量、50bps 深度、滑点、基差、资金费与淘汰原因）；
     - 策略决策与微结构事件流（`wick_spike` 40bps 插针 5s 峰值聚合窗口、`momentum_cancel`、`quote_place`/`quote_cancel`/`quote_gtx_reject`/`quote_budget_skip`、`shadow_fill`、`shadow_hedge`、`shadow_unwind_trigger`、`shadow_close`、`ws_outage`）。
  2. **配置与页面**：新增 `shadowRecordingEnabled`（默认 `true`）与 `shadowRecordingRetentionDays`（默认 `7`，范围 `1–30` 天）；总览页新增「影子实盘录制」卡片（展示录制状态、库大小/磁盘可用、写入与丢弃计数、近 24h 事件/选币 JSONL 导出与服务器 `sqlite3 .backup` 命令提示）；设置页新增对应开关与保留天数；`GET /api/aster-wick/recording/{summary,sessions,export}` 三个只读接口严格沿用会话鉴权（只读令牌返回 `403 read_token_forbidden`）。
  3. **实盘零开销硬隔离**：仅 `status === 'shadow' && mode === 'shadow'` 开启录制；`live` 模式从不打开/创建 `aster-wick-recording.sqlite`，不启动录制线程，不写入任何录制数据；切换至 `live`、暂停、停止、急停、异常停机与 `drain` 均刷新并关闭录制会话。
  4. **修复影子平仓委托明细漏记**：修复影子模式平仓时 Aster `unwind` 委托未填 `exchangeOrderId`/`reportAt`/`statusAt`/`accountedAt`，以及未在 `wick_hedges` 写入影子 Binance `unwind` 对冲单的问题，使「流水与收益 → 查看委托」两腿对平完整一致。
- **影响面**：
  - 新增：`src/aster-wick/recording-store.ts`、`src/aster-wick/recording-worker.ts`、`src/aster-wick/recorder.ts`、`test/aster-wick-recording.test.ts`
  - 修改：`src/aster-wick/types.ts`、`src/aster-wick/aster-feed.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/hedger.ts`、`src/aster-wick/unwinder.ts`、`src/aster-wick/engine.ts`、`src/service/aster-wick.ts`、`src/aster-wick/http.ts`、`web/src/aster-wick-form.ts`、`web/src/AsterWickPage.tsx`、`scripts/dev-aster-wick.ts`、`docs/aster-wick.md`
  - 明确不改：`aster-wick.sqlite` 与 `executor-live.sqlite` 表结构（零库迁移）、`deploy/install.sh`、systemd 单元、其他模块；录制模块 100% 自包含于 `src/aster-wick/`，不引用 `src/varlighter/*`（保持 `deploy/component-digests.mjs` 边界）。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.233.0`（`sudo bash install.sh --version v0.233.0`）。无交易主库迁移；旧版忽略 `wick_config` 中的 `shadowRecordingEnabled`/`shadowRecordingRetentionDays`，磁盘上的 `aster-wick-recording.sqlite` 保留且不干扰运行（可按需手工删除）。
  - **故障降级**：录制写入在独立 `node:worker_threads` 线程（`env: {}` 零凭据继承，`maxOldGenerationSizeMb: 192`）执行；写入失败、队列满（books 100k / trades 50k / events 10k / scans 64）、库大小超 `8 GiB` 或磁盘可用低于 `2 GiB`（10% 迟滞）或 Worker 崩溃（30s 退避重启）均仅降级丢弃并写 L214 断档占位，绝不抛错或阻塞影子撮合与风控。
- **本期明确不做**：
  - 不在实盘模式开启录制；不在浏览器内提供高频 `books`/`trades` 整库下载（由服务器 `sqlite3 .backup` 离线分析）；不改变 `aster-wick.sqlite` 表结构。

### 14.2 实际落地与审查结论

- **实际做法**：
  - `src/aster-wick/recording-store.ts` 实现独立 SQLite 库（`PRAGMA auto_vacuum = INCREMENTAL` + WAL、`WITHOUT ROWID` 复合主键 `rec_books`/`rec_agg_trades`、L214 单调游标 `k = recv_ms * 1000 + seq` 含重启读库尾续写与断档 `NULL` 占位行、60s 按主键范围分批清理过期数据与增量回收、按在用页 + WAL 统计的 8 GiB / 2 GiB 磁盘迟滞保护、短连接只读查询与 keyset 分页导出、`scans` `IN (...)` 批量查询限 200 条）。
  - `src/aster-wick/recording-worker.ts` 与 `src/aster-wick/recorder.ts` 实现零主线程磁盘 I/O 异步落盘、价变/量变节流与断流/退订感知的 60s 关键帧、失败批次已缓冲首行 L214 回标断档、40bps 插针 5s 峰值窗口聚合、10s 噪声事件节流与 Worker（`env: {}`、`execArgv: []`）异常自愈。
  - `src/aster-wick/unwinder.ts` 影子平仓事务按未平余量防重补齐 Aster `unwind` 委托的 `exchangeOrderId: shadow-<clientOrderId>`、`reportAt`/`statusAt`/`accountedAt`，并在余量 `> 0` 时写入对应影子 Binance `unwind` 记账行到 `wick_hedges` 并经 `accrueFill` 累加（`pnl.ts` 从仓位字段计算费用，无重复扣费）。
  - 前端 `web/src/AsterWickPage.tsx` 与 `web/src/aster-wick-form.ts` 新增总览录制卡片、状态徽章、近 24h 事件/选币 JSONL 导出与设置页开关/保留天数表单。
- **验证与独立审查**：两轮独立 R2 审查已通过（基线 `5a708227`，修复 `438b1dcc`），详见 [reviews/2026-12-09-aster-wick-shadow-recording.md](reviews/2026-12-09-aster-wick-shadow-recording.md)。

---

## 15. 均衡扩容与聚焦 L1（C 档标的池、L2/L3 按零停用与动态基差恢复，R3，回滚基线 `v0.235.0`）

### 15.1 R3 变更前对齐

- **要改变的用户可见行为**：
  1. **新增 C 档中小盘标的与池扩容**：`WickTier` 由 `'A' | 'B'` 扩展为 `'A' | 'B' | 'C'`，新增 `tierCMinDepth50BpsUsd`（默认 `$3,000`，范围 `[1_000, 5_000_000]`）、`tierCMaxSlip500Bps`（默认 `15 bps`，范围 `[1, 150]`）与 `tierC` 三档梯度配置；`maxSymbols` 上限由 `50` 放宽至 `80`（默认 `60`，适配 Aster 单连接 80 币 / Binance 单连接 180 流）；选币扫描 `computeDepthMetrics` 补算 `$500` 滑点 `slip500Bps`，`probeLimit` 扩至 `max(maxSymbols * 2, 140)`，预探测排序改为双所对数活跃度加权避免超高成交量蓝筹挤出 Aster 活跃中小盘，C 档打分系数 `0.7`。
  2. **允许 L2/L3 与 C 档 T1 填 `0` 禁用并默认「均衡扩容 · 聚焦 L1」**：
     - 校验规则放开 A/B/C 三档中第 2、3 档 `notionalUsd` 允许为 `0`（表示禁用该档挂单，A/B 第 1 档仍须在 `[20, 50_000]`，C 档第 1 档允许为 `0` 表示整档禁用 C 档且须同时将 C 档第 2、3 档置 `0`；三档 `bps` 仍严格递增、三档 `L1 bps` 均须大于 `shrinkTriggerBps`）；运行中将某档由正数改为 `0` 后，`reconcileAll` 在下一拍自动撤销该槽位已有挂单（保持 Phase A 严控先撤后挂纪律与未终结挂单名义额计入上限）。
     - 默认配置 `DEFAULT_WICK_CONFIG` 调整为「均衡扩容 · 聚焦 L1」：`maxSymbols=60`、`minAsterVol24hUsd=50_000`、`minBinanceVol24hUsd=3_000_000`、`tierA`（深度 ≥ `$35,000` / 5k 滑点 ≤ `10 bps`，L1 `60 bps` `$1,500`、L2/L3 `$0`、单侧上限 `$3,000`）、`tierB`（深度 ≥ `$8,000` / 2k 滑点 ≤ `18 bps`，L1 `80 bps` `$600`、L2/L3 `$0`、单侧上限 `$1,500`）、`tierC`（深度 ≥ `$3,000` / 500 滑点 ≤ `15 bps`，L1 `100 bps` `$300`、L2/L3 `$0`、单侧上限 `$600`）、`leverage=5`、`momentum1sBps=45`、`momentumCooldownSec=8`。60 币 × 双边 × 单档上限 120 张挂单，避开交易所 200 单上限并显著降低非接针保证金锁死。
  3. **动态基差暂停恢复（失联闭环）与配置保存即时重扫**：
     - `UniverseScanner.scan()` 在深度探测完成后记录 `scannedAt`，杜绝探测前/中 WS 样本覆盖探测后的 `basisPaused` 判定；`WickQuoter` 在既有 `>=10s` 节流的 `observeAsterMid` 上记录最近 3 次有符号基差样本。
     - 动态暂停采用**失联闭环（fail-closed）与对称迟滞**：无论是扫描暂停还是连续 3 次（跨越 ≥20s，绝不被 1–5 秒单次插针误伤）超过 `maxLiveBasisBps` 触发的动态暂停，一旦锁存，在无新鲜样本或样本过期（>120s）时均保持暂停，仅当扫描后连续 2 次（间隔 ≥10s、且在 120s 内新鲜）实测基差回归 `<= maxLiveBasisBps * 0.8` 才解除暂停恢复挂单（新一轮扫描刷新后由新扫描状态接管）。REST 基差兜底轮询每批 8 币并优先刷新已暂停标的；`universeView` 同步展示新鲜动态基差与实时暂停状态。
     - `saveConfig` 在涉及选币参数或 C 档开关变更时将 `lastScanAt` 归零，避免保存扩容配置后白等完整 `scanIntervalSec`（5 分钟）才重扫；`ensureLeverages` 增加在途去重与 120s 失败退避，防止低杠杆上限小币反复冲击接口或饿死其余标的。
  4. **旧库静默安全兼容与页面一键预设**：
     - 仅在 `store.getConfig()` 读取未含 `tierC` 的旧库行时开启兼容回填，默认将 `tierC` 三档金额置为 `0`（**存量实盘/影子升级后默认不静默启用 C 档**，完整保留用户原有 A/B 档、成交额与杠杆配置）；若旧库同时存在极端 `shrinkTriggerBps = 100` 且缺 `tierC`，仅在该旧库读取路径自动抬高默认 `tierC.L1` 至 `shrinkTriggerBps + 10`（正常 `saveConfig` 严格拒绝越界参数）。
     - 前端「选币与挂单网」新增 C 档筛选按钮与徽章；「参数与风控」新增 C 档门槛与梯度输入（C 档 T1 支持填 `0` 整档禁用）、L2/L3 填 `0` 禁用提示，以及**「填入：均衡扩容 · 聚焦 L1」**一键填入草稿按钮（同时将 `shrinkTriggerBps` 预填为 `25`，版本冲突时禁用，须手动点「保存配置」才提交）。
- **影响面**：
  - 后端：`src/aster-wick/types.ts`、`src/aster-wick/store.ts`、`src/aster-wick/scanner.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/engine.ts`
  - 前端与预览：`web/src/aster-wick-form.ts`、`web/src/AsterWickPage.tsx`、`scripts/dev-aster-wick.ts`
  - 测试与文档：`test/aster-wick.test.ts`、`test/aster-wick-feeds.test.ts`、`docs/aster-wick.md`
  - 明确不改：`aster-wick.sqlite` 与 `aster-wick-recording.sqlite` 表结构（`PRAGMA user_version = 1` 不变）、实盘对冲/平仓账本状态机（`hedger.ts`/`unwinder.ts`）、`deploy/install.sh`、systemd 单元及其他交易模块。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.235.0`（`sudo bash install.sh --version v0.235.0`）。零库迁移；回滚后旧版加载 `wick_config` 时忽略 `tierC*` 额外键，但须注意：**全新安装默认写入**或**旧库手动保存**了 `maxSymbols > 50` 或 A/B 档 L2/L3 为 `0` 的配置后，直接回滚旧版 `v0.235.0` 会因旧版 `normalizeWickConfig` 校验 `[1, 50]` / `[20, 50_000]` 拒绝读取配置——因此回滚前须先在页面将 `maxSymbols` 调回 `<= 50` 且恢复 A/B 档 L2/L3 `>= 20`（或急停后按备份恢复 `wick_config`），实盘回滚前须先急停撤单并结清在途实盘持仓。
  - **故障降级**：C 档标的依然受同价校验（`<=2%`）、L205 同账户隔离、单币/总名义敞口、免费保证金率（`minAsterFreeMarginRatio`）及 Binance 实时滑点门禁约束；若动态基差样本过期（>120s）或无新样本，已暂停标的保持 fail-closed 暂停直至 2 次连续温和样本或下一轮扫描确认恢复。
- **本期明确不做与未实测项**：
  - 明确不做：不新增其他 Perp DEX（Hyperliquid / Lighter / Paradex 等）接针接入；不修改实盘对冲三轮滑点与平仓状态机；不修改数据库 Schema。
  - 尚未在线上实测：60 币并发 L1 挂单在真实 Aster 账户上的挂单上限余量、杠杆批量设置耗时与真实 48 小时接针成交表现，须升级后先在影子模式观察并核对录制数据。

### 15.2 实际落地与审查结论

- **实际做法**：
  - `src/aster-wick/types.ts`、`src/aster-wick/store.ts` 扩展 `WickTier = 'A' | 'B' | 'C'` 与 `tierC*` 配置，默认配置切换为「均衡扩容 · 聚焦 L1」（60 币、A/B/C 档仅 L1、5x 杠杆、动量 45bps/8s）；`readTierProfile` 放行 L2/L3=0 与 C 档 T1=0（要求 C 档 L2/L3 同为 0）；仅 `store.getConfig()` 传 `{ allowLegacyDefaults: true }`，确保旧库升级后默认禁用 C 档（`[0, 0, 0]`）不静默扩至薄深度小币，正常 `saveConfig` 严检全部边界。
  - `src/aster-wick/scanner.ts` 补算 `$500` 滑点、对数活跃度预探测排序（`probeLimit = max(maxSymbols * 2, 140)`）、深度探测后取值 `scannedAt`、C 档 T1=0 跳过分类，以及 `excluded` 优先保留 `l205` 与非 `volume` 淘汰项再截断 120 条。
  - `src/aster-wick/quoter.ts`、`src/aster-wick/engine.ts` 实现 L2/L3 归零热撤单（含 `inFlight` `pendingCancel` 锁存与未终结挂单名义额计入 `sideNotionalAccum`）、按扫描纪元 fail-closed 锁存与 0.8x 对称迟滞恢复的动态 `basisPaused`、每批 8 币且优先已暂停标的的 REST 兜底轮询、`universeView()` 实时基差刷新、`saveConfig` 选币/C 档开关变更即时归零 `lastScanAt`，以及 `ensureLeverages` 在途去重与 120s 失败退避。
  - `web/src/aster-wick-form.ts`、`web/src/AsterWickPage.tsx` 与 `scripts/dev-aster-wick.ts` 补齐 C 档筛选/徽章、C 档配置与 0 禁用校验、冲突时禁用的「填入：均衡扩容 · 聚焦 L1」预设按钮（含 `shrinkTriggerBps=25`）。
- **验证与独立审查**：两轮独立 R3 审查已通过（首轮基线 `9d723a07`、修复 `b77add4d`，二轮 0 P0 / 0 P1 / 0 P2 / 0 P3），详见 [reviews/2026-12-09-aster-wick-balanced-l1.md](reviews/2026-12-09-aster-wick-balanced-l1.md)。

---

## 16. 实盘提速与原生改单（有界并发、优先级调度、批量发改单与整币全撤，R3，回滚基线 `v0.238.0`）

### 16.1 R3 变更前对齐

- **要改变的用户可见行为**：
  1. **Aster 客户端分级优先调度与接针专用有界并发**：将 `AsterClient` 按 `signer` 的全量串行锁升级为三级优先级调度队列（`adl > urgent > normal`，`urgent` 仅提升本地发包排队优先度、绝不占用 `adlReserve` 预算）与可配置的单 `signer` 最大并发数 `maxConcurrentPerSigner`（默认 `1`，并通过 `setSignerConcurrency(signer, limit)` 按 `signer` 动态调整，确保划转、ADL、配对拆单与原生跨所零回归）；`aster-wick` 在拿到独立 `signer` 主机锁后将其并发度设为 `4`（停用/换账户时自动恢复为 `1`），显著降低动量急撤排队阻塞与 60 币铺网耗时。
  2. **盘口调价与方案 A 追价改用原生改单（只改价不改量）**：
     - 挂单过远惰性追价（`too_far`）在 `filledQty === '0'` 且改价后名义金额偏差不超阈值（±25%）且满足单侧上限与最小名义额时，改用 `PUT /fapi/v3/order`（批量凑齐 `>= 2` 笔时用 `PUT /fapi/v3/batchOrders`，单批最多 5 笔），减少一半请求与撤后补挂空窗；不满足改单条件时退回原撤单重挂。
     - 挂单偏近往外退档（`too_close`，且非 `btcCrash` tier-1 与非裸盘口越界）先尝试只改价不改量改单，若被拒绝（含 `-5022`）、`-2011`/`-2013` 或超时/不确定，立即在同轮降级补发紧急 `DELETE` 真撤单，绝不滞留危险近档。
     - 动量急撤、`handleBookTick` 缩距急撤、`btcCrash` 退档、WS 断流、移出池、L205 阻断、保证金保护、停机/急停均严格走真撤单。
     - 方案 A 平仓 Maker 追价（`WickUnwinder.stepSchemeAMaker`）在 `filledQty === '0'` 且待平数量与原单一致时走 `PUT /fapi/v3/order` 无缝追价，拒单自动降级撤单、不确定转原单核验。
  3. **批量铺网、整币全撤、快速补挂与平仓 WS 盘口优先**：
     - `WickQuoter.reconcileAll` 改为分阶段收集 + 有界并发 + 5 单分批（`POST /fapi/v3/batchOrders` / `PUT /fapi/v3/batchOrders`，单笔仍走单接口省权重），`batchOrders` `beforeSend` 在单 SQLite 事务内原子落库并按子项逐笔收敛部分成功/部分失败。
     - 整币撤单（双侧且活动接针单 `>= 2`）仅在确认该币不存在活动实盘持仓与未终结 `wk-u*` 平仓单时才调用 `DELETE /fapi/v3/allOpenOrders`（仅受理提示，仍由 WS / `reconcileStuckSlots` 逐单确认终态），防止误伤在途平仓单。
     - `WickEngine.runLoop` 支持可中断的快速唤醒（50ms 防抖合并），当 Aster WS 收到 `wk-c*` 终态撤单或刚完成 Phase A 撤单时立即触发下一拍补挂；`WickUnwinder.evaluatePosition` 优先读取 `AsterPublicFeed` 新鲜实时盘口，缺失或过期时再回退 REST `aster.depth`。
     - 补齐 L203 撤单全程耗时统计（同一原单跨限流重试保留首次发起时间）。
- **影响面**：
  - 传输与连接器：`src/live/aster-client.ts`、`src/aster/trading.ts`
  - 接针引擎与存储：`src/aster-wick/types.ts`、`src/aster-wick/store.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/unwinder.ts`、`src/aster-wick/engine.ts`
  - 服务装配：`src/service/aster-wick.ts`
  - 测试与文档：`test/aster.test.ts`、`test/live-aster.test.ts`、`test/aster-wick.test.ts`、`docs/aster-wick.md`、`docs/live-results.md`
  - 明确不改：`src/live/binance.ts`、`src/chain-arb/binance-streams.ts`（Portfolio Margin `/papi/v1/um/order` 不支持 Binance `ws-fapi`）、`src/aster/transfer.ts`、`src/aster/unwind.ts`、`executor-live.sqlite`、`web/` 页面、`deploy/install.sh` 与 systemd 单元。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.238.0`（`sudo bash install.sh --version v0.238.0`）。
  - **库迁移与兼容性**：仅向 `wick_orders` 增量补列 `price_at INTEGER`（`PRAGMA user_version = 1` 不变），旧版 `v0.238.0` 读取现有库零报错；回滚前若在实盘运行，先急停撤单并结清在途实盘持仓。
  - **典型失败降级**：
    - `PUT` 改单遇到 `-5022` 拒单或 `uncertain`：`too_close` 与平仓追价自动降级真撤单或查单核验，`too_far` 保留旧安全单并交兜底对账核验；
    - `batchOrders` 部分失败或返回数组长度不匹配：按子项独立分类落账，未知/不匹配项锁槽转 `awaitingCancelTerminal` 由 `reconcileStuckSlots` 有界收敛；
    - 实盘若观察到同 `signer` 并发触发网关 `-1022` 乱序拒单，可随时将 `aster-wick` 的 `maxConcurrentPerSigner` 降回 `1` 并保留优先级队列、原生改单与 `batchOrders` 收益。
- **本期明确不做与未实测项**：
  - 明确不做：不做 Binance 对冲切 `ws-fapi`（不兼容 Portfolio Margin `/papi/v1/um/order`）；不做改单修改 `quantity`（守住原单数量身份不变量）；不改动前端页面与表单。
  - 尚未在线上实测：真实 Aster Futures v3 对 `PUT /fapi/v3/order`、`POST|PUT /fapi/v3/batchOrders`、`DELETE /fapi/v3/allOpenOrders` 在 `GTX` 穿盘时的确切错误码与 WS `ORDER_TRADE_UPDATE` 推送，以及单 `signer` 4 并发在真实网关 100-nonce 滑动窗口下的 `-1022` 稳定性，须在实盘小额首测时核验并回填 [live-results.md](live-results.md)。

### 16.2 实际落地与审查结论

- **实际做法**：
  - `src/live/aster-client.ts`、`src/aster/client.ts` 将原 `signerQueues` 串行 Promise 链替换为按 `signer` 独立的 `SignerScheduler`（`adl > urgent > normal` 三车道，支持入队前 `AbortSignal` 摘除且不消耗 `RequestBudget`），新增 `maxConcurrentPerSigner`（默认 `1`）、`setSignerConcurrency(signer, limit)` 与 `resetSignerConcurrency(signer)`；`src/aster/trading.ts` 新增 `modifyLimit`、`placeBatchLimit`（1–5 笔）、`modifyBatchLimit`（1–5 笔）、`cancelAllOpenOrders`（`urgent` 车道），以及 `cancelOrder` 的 `urgent` 选项，批量回报按子项独立分类并逐项核验 `clientOrderId`/`symbol` 身份。
  - `src/aster-wick/types.ts`、`src/aster-wick/store.ts` 为 `wick_orders` 增量补列 `price_at INTEGER`（`PRAGMA user_version = 1` 不变），修复 `stmtUpsertOrder` 的 `ON CONFLICT DO UPDATE` 补齐 `price`/`anchor_price`/`target_bps`/`price_at` 持久化；`src/aster-wick/quoter.ts` 的 `mergeOrderMonotonic` 与 `recordWickOpenSnapshot` 实现无偏移的价格时间戳单调合并（`authoritativePrice` 用 `>=` 保护同毫秒改单价、禁止同时间戳合成 `unknown` 降级已确认终态，旧帧/无时间戳快照不回退已改价格且成交量继续单调累加）。
  - `src/aster-wick/quoter.ts` 将 `reconcileAll` 改造为分阶段收集 + 有界并发（4）+ 5 单批量（`placeBatchLimit` / `modifyBatchLimit`），在 `placeSlotInner`/`placeBatchSlots`/`modifySlotInner`/`modifyBatchSlots` 的预过滤与 `beforeSend` 中复核实时盘口、同侧动量冷却、规划后新触发的 `btcCrash` 及安全距离，`placeBatchSlots` 在单 SQLite 事务内原子落库，预过滤跳过的危险改单立即并行发起 `urgent` 真撤；`too_far` 及非 `btcCrash`/非裸盘口越界的 `too_close` 满足只改价条件（`filledQty === '0'`、名义漂移 `<= ±25%`、按 `Math.max` 守住单侧上限与最小名义额）时原地改单，`too_close` 改单失败或 `too_far` `uncertain` 查单仍为旧价时主动降级真撤，`VenueError('not-sent')` 不污染惰性安全单；整币撤单仅在 `canCancelAllOnSymbol` 放行且活动接针单 `>= 2` 时调用 `cancelAllOpenOrders`，`cancelAll` 随后短等 WS 并有界 `queryOrder` 收敛终态且支持 `repeatCooldownMs` 防刷；在 `observeCatchReport` 中统一记录在途 WS 撤单的 L203 全链路耗时并触发 `onSlotReleased`。
  - `src/aster-wick/unwinder.ts` 优先消费 `AsterPublicFeed` 新鲜盘口（缺失或过期回退 ≤1Hz 节流缓存的 REST `aster.depth`），方案 A 追价在零成交且数量不变时走 `modifyLimit`，成功与 `missing` 查单回报统一经 `handleAsterUnwindUpdate` 入 `reportQueues` 串行落库，并发 WS 终态与 `VenueError('not-sent')` 均不降级终态。
  - `src/aster-wick/engine.ts`、`src/service/aster-wick.ts` 接入 `canCancelAllOnSymbol`、`onSlotReleased` 触发 50ms 防抖可中断 `runLoop` 提前唤醒、`stepOnce` paused/halted 带 5s 冷却巡检、`getAsterBook` 注入 `WickUnwinder`，并在拿到独立 `signer` 主机锁期间将该 `signer` 并发度设为 `4`（停用/换账户时经 `resetSignerConcurrency` 自动恢复默认值）。
- **验证与独立审查**：三轮独立 R3 审查已全部通过（基线 `f4cd656e`、首轮修复 `6bb65e52`、二轮收口 `3a91e8a3`，终审 0 P0 / 0 P1 / 0 P2 / 0 P3），详见 [reviews/2026-12-09-aster-wick-live-speed.md](reviews/2026-12-09-aster-wick-live-speed.md)。

---

## 17. Binance 多路无压缩竞速、按 u 去重与纯量变快路径（R2，回滚基线 v0.239.0）

针对接针实盘最关键的「Binance 领先价格发现 → Aster 毒流急撤（`quoter.handleBookTick`）」与「Aster 成交 → Binance 零 REST 实时盘口对冲（`hedger`）」两条热路径，消除原生 WebSocket 协商 `permessage-deflate` 的解压长尾抖动、单边缘节点拥塞/24h 轮换触发全仓误撤单以及纯挂单量变动引起的主线程空转：

- **公共直连低延迟传输抽离（遵守组件摘要边界）**：
  - 将零依赖无压缩 RFC 6455 客户端与有界滚动分位数窗口迁入 `src/live/low-latency-ws.ts` 与 `src/live/latency-window.ts`（`src/varlighter/low-latency-ws.ts`、`src/varlighter/latency-window.ts` 保留纯重导出），既让 `aster-wick` 直接启用无 `permessage-deflate`、`TCP_NODELAY`、TCP Keep-Alive 与预解析 IP SNI 直连（`NODE_USE_ENV_PROXY=1` 命中代理时自动回退标准 `WebSocket`），又严格保持 `deploy/component-digests.mjs` 禁止 `executor` 依赖 `src/varlighter/*` 的组件摘要边界。
- **单分片 3 路多 IP / 多入口并行竞速与热订阅同步**：
  - 生产环境每个订阅分片默认建立 `3` 条并行连接（自定义单测 `wsFactory` 未显式指定 `connections` 时默认 `1` 路保持确定性兼容），5 分钟缓存 `resolveHostIps('fstream.binance.com')` 的多边缘 IPv4 并在 `WickEngine.initialize()` 期间后台预热；并行副本轮转 `wss://fstream.binance.com/stream?streams=` 与 `wss://fstream.binance.com/market/stream?streams=`（备用入口建连或首帧前失败自动回退主 `/stream` 入口）。
  - 单分片 `<= 180` 币种动态增删时对所有已打开副本同步下发 `SUBSCRIBE` / `UNSUBSCRIBE`；处于 `CONNECTING` 握手途中的副本记录初始 URL 订阅快照并在 `open` 时自动补齐增量差集，退避重连中的副本直接读取分片最新 `symbols`，已退订币种的在途残留帧按 `shard.symbolSet` 立即丢弃。
- **按订单簿 `u` 单调去重与受限慢副本保活**：
  - 按 `data.u`（订单簿 `updateId`）执行严格单调递增去重（`u <= lastUpdateId` 计入 `dedupDropped` 并丢弃；无 `u` 载荷回退按 `eventTime` 防倒退）。全局流新鲜度（`lastMessageMono` / `lastMessageAt` / `stableSince`）**仅在通过去重并推进盘口状态的有效帧上更新**，防止慢连接吐出缓冲历史旧帧伪装全局流鲜活（L100）；被去重丢弃的帧仅在紧跟领跑帧 `1.5s` 实时窗口内（`monoAt - prevTick.monoAt <= 1500ms` 且 `prevTick.eventTime - eventTime <= 1500ms`）才将该副本看门狗时间戳更新至 `prevTick.monoAt` 上界，既保护健康备份连接不被 15 秒看门狗误杀，又确保严重滞后的僵尸连接按期被踢除重连。
- **单路故障隔离（避免单连接抖动触发全撤保护）**：
  - 单个副本发生 `error`、`close`、协议错误帧或 15 秒看门狗静默超时时，只要同分片仍有至少 1 条健康活跃副本，仅单独关闭并指数退避重连该故障副本，**不清空** `books` / `lastUpdateId` / `samples` 缓存，也**不触发** `onOutage` 与 `wsOutageGuarded` 急撤全部在挂接针单；仅当某分片的最后一条健康副本也失联或超时时才立即清空该分片盘口并触发断流保护。
- **纯量变快路径与 OHLC 平台动量桶**：
  - 当新帧买一价 `b` 与卖一价 `a` 均未变化（仅买一/卖一挂单量 `B`/`A` 变化）时计入 `priceUnchangedTicks`，直接复用既有 `mid` 与 `spreadBps` 刷新盘口新鲜度、以 O(1) 原地延长 50ms OHLC 动量桶尾部时间戳并回调 `onQtyHeartbeat`（影子录制照常采样），**跳过**十进制中价/点差重算、动量窗口遍历以及 `quoter.handleBookTick` 6 槽位撤单扫描；`getMomentum` 按 250ms 惰性刷新窗口衰减，确保横盘量变后突发 1s 急拉仍能毫秒级触发动量撤单，且 `BTCUSDT` 60s 暴跌熔断在横盘满 60 秒后准时解除。
- **延迟分拆观测与回滚**：
  - `BinanceFeedHealth` 新增 `targetConnections`、`transport`（`direct` / `native`）、`dedupDropped`、`priceUnchangedTicks`、`exchangeQueueMs`（`E - T` 交易所排队耗时 P50/P90）与 `rawLagMs`（`receivedAt - (T ?? E)` 到达滞后 P50/P90），并在 `#/aster-wick` 顶部状态徽章与总控栏展示。本批不改 SQLite 表结构、不改 `config.json` 与 systemd 单元，回滚可直接执行 `sudo bash install.sh --version v0.239.0`。
- **独立审查**：两轮独立 R2 审查全部通过（基线 `39cdf6f3`、修复 `16333811`，终审 0 P0 / 0 P1 / 0 P2 / 0 P3），详见 [reviews/2026-12-09-aster-wick-binance-ws-racing.md](reviews/2026-12-09-aster-wick-binance-ws-racing.md)。

---

## 18. 接针引擎移入进程内工作线程（R3，v0.241.0，回滚基线 `v0.240.0`）

### 18.1 为什么做、做成什么样

- 现状：接针引擎、Aster 用户流、Binance 对冲与执行器、ASTER 配对划转与 ADL、原油、期权、资产账本等共用执行进程的一个事件循环。2026-12-09 线上 `host_status`（采样精度 20 ms）显示执行进程事件循环延迟均值 20.7 ms、p99 40 ms、最大 146 ms，即扣掉采样精度后平时多卡 < 1 ms，p99 多卡约 20 ms，最长一次约 126 ms。接针成交刚好碰上主线程忙时，对冲发单会被整段推迟。
- 目标：把接针的**热路径**（Aster 用户流 → `WickHedger` → Binance IOC，以及 `WickQuoter` 撤改挂、两路公开行情）整体搬进执行进程内的一个 `node:worker_threads` 工作线程，拥有独立事件循环；执行进程主线程只保留账户身份、锁、页面路由与跨模块隔离。不改 systemd、安装器、组件指纹与独立服务拓扑。
- 预期收益（如实）：平均对冲延时基本不变；去掉的是主线程偶发卡顿带来的 p99 约 20 ms、最长百毫秒级的尾部。网络往返（服务器到 Binance 东京机房）与 Aster 成交推送耗时不受影响，它们才是对冲延时的大头。工作线程自身事件循环延迟另行上报，上线后用来对比。

### 18.2 切分边界

一代引擎（`runOneGeneration` 内的连接器、`WickEngine`、用户流、冷启动核验、`runLoop`、`drain`）按身份决定落在哪里：

| 身份 | 引擎所在 | 理由 |
| --- | --- | --- |
| `binanceSource = 'dedicated'`（专用 Binance 账户） | **工作线程** | 不与原油、原生跨所、Apyx 共账户，没有 L205 跨模块同步判定 |
| `binanceSource = 'oil'`（复用原油 Binance） | **工作线程**（v0.241.0–v0.245.0 留在主线程） | v0.246.0 起 L205 由主线程裁决方统一判定：工作线程先申请、获准后才挂单，原生跨所与 Apyx 照旧同步查主线程持有的占用，见第 22 节。v0.245.0 及以前留在主线程，是因为跨线程镜像在检查与下单之间有空窗 |

页面换绑在两种身份间切换时，沿用现有「代」机制：旧代完整 `drain` 并退出（工作线程等 `exit` 事件）后才起新代，同一时刻只有一个引擎、一个库写者。

**主线程保留**：`openAsterWick` 的身份解析、页面录入凭据与 `setup`/`reset`、`holdAccountLocks`（抽象套接字，跨线程同样排他）、地址冲突检查（`otherAddresses`、`asterWalletAddresses`）、模块开关、`/api/aster-wick/*` 路由与 CSRF、只读令牌、飞书告警发送、服务停止时的 `drain` 编排。

**工作线程拥有**：`aster-wick.sqlite` 与录制库的唯一写连接、`WickEngine` 全部组件、自己的 `AsterClient`（只服务接针专用 signer，并发度 4）与 `AsterTradingConnector`、Binance 连接器、Aster 用户流、Binance/Aster 公开 WS、录制子线程。

### 18.3 线程间协议（`MessagePort`，结构化克隆）

- **启动**：`workerData` 只带身份所需的 Aster/Binance 凭据、账户绑定、状态目录、`allowAutoResume`（额度在线程内自建，见 18.4）；`env` 只带代理变量（`proxyEnvOnly()`，`NODE_USE_ENV_PROXY` 与 `HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY` 及其小写），`execArgv: []`（Node 24 原生类型擦除），凭据不进环境变量与命令行（L207/L211）。`resourceLimits.maxOldGenerationSizeMb` 设 384。
- **主线程 → 工作线程（请求/应答，带序号与超时）**：页面读视图（`universe`、`history`、`telemetry`、`recording*`、`positionOrders`）、页面写命令（`saveConfig`、`start`、`pause`、`stop`、`emergencyCancel`、`forceUnwindPosition`、`dismissPosition`）、`tryBeginDeactivate`（在工作线程内原子判定并置 `draining`，主线程等应答）、`beginStop`、`drain`。读视图超时 10 秒返回 503；写命令发出后应答丢失按 L204 返回结果未知，页面按原请求号查询（写命令本就带 `requestId` 幂等）。
- **工作线程 → 主线程（推送）**：
  - 状态镜像：`stateView`、`busy()`、`busySymbols()`、`isHalted()`、`deactivationBlockers()`、用户流连接状态、工作线程事件循环延迟（均值 / p99 / 最大），状态变化时立即推送，另每秒一次兜底。主线程的同步接口（`views.state`、`busy`、`busySymbols`、`oilSwitchBlockers`、服务器状态）读镜像。专用账户身份下 `usesOilBinance()` 为假，镜像滞后不影响 L205。
  - 日志与告警：转交主线程 `hooks.log` / `hooks.notify`。
  - 就绪：冷启动核验完成后发 `ready`，主线程此后才把写命令转发过去（保持「核验完成前不暴露写路由」）。
- **`tradeRequestStatus`**（同步接口）：主线程对 `aster-wick.sqlite` 开一条只读连接（WAL，按 L063 只读、不建表、不写），只查命令表。

### 18.4 工作线程的 Aster 请求额度

（配对与拆单已在 v0.244.0 下线：`WICK_WORKER_BUDGET` 只剩 `limitPerMinute = 1800`；主线程共享客户端的 `budget.limitPerMinute`（默认 1200）全部按普通优先级使用，车道只剩 `urgent` 与 `normal`，用它的只剩复用原油 Binance 身份的接针与工作线程崩溃后的撤单清理。见 [pair-removal.md](pair-removal.md) 第 5 节第 3 步。）

原方案让工作线程与主线程共用一份放在共享内存里的 `RequestBudget`（`SharedRequestBudget`），理由是保护 ASTER 配对的 ADL 预留。配对功能已停用，不再需要 ADL 预留，按用户决定改为各用各的额度，不新增共享内存额度：

- 工作线程的 `AsterClient` 用自己独立的 `RequestBudget`（`WICK_WORKER_BUDGET`，`src/aster-wick/worker-protocol.ts`）：`limitPerMinute = 1800`、`adlReserve = 0`。交易所按出口 IP 计每分钟 2400 权重，1800 给主线程的拆单、原生跨所等留出余量。
- 两份额度都照常按交易所回报的出口 IP 权重（`X-MBX-USED-WEIGHT-1M`，`observe`）在 `IP_CEILING`（2100）处让行，所以两边合计仍受出口 IP 实际用量约束，只是不再在本进程内精确合计。
- 限流冷却两边互通：工作线程额度因 429/418 进入冷却时发 `cooldown` 消息，主线程把同一截止时刻写进自己的额度；主线程额度进入冷却时（每秒检查一次）同样转给工作线程。转来的冷却不再回传。这样一边被限流，另一边不会继续打满同一出口 IP 而把 429 升级成 418 封禁。
- 主线程的 `RequestBudget`、`src/service/main.ts` 的预算构造、`AsterClient` 的预算类型均不改。配对模块本身的代码这次不动（下线另议）。

### 18.5 工作线程异常退出

- 工作线程 `error`/`exit`（含内存超限）而非受控 `drain` 时，主线程：
  1. 立即把镜像置为「接针不可用」，`busy()` 返回阻断原因，模块开关与换绑拒绝；
  2. 用主线程的 `AsterClient` 与接针 Aster 凭据，对镜像里最后一次已知有活动挂单的每个标的发 `DELETE /fapi/v3/allOpenOrders`（专用账户，不会误伤其他模块；`wk-u*` 平仓单一并撤掉，由下次冷启动按持仓重建），失败按 L206 有界重试并告警；
  3. 飞书加急告警「Aster 接针工作线程异常退出，已撤挂单，请核对持仓」，阶段置 `error`，**不自动重启**，与现在引擎异常「降级停用」一致；用户在页面重新启用时走正常冷启动核验（`inflight`/`unknown` 对冲单核验、孤儿 `wk-*` 清理）；`config.json` 托管的身份没有页面入口，与原先主线程降级停用一样，需重启服务。
- 在途 Binance 对冲单随线程消失时，`wick_hedges(status='inflight')` 已在发出前落库（L095），冷启动按原 `clientOrderId` 核验，语义不变。

### 18.6 影响面（待改文件）

- 新增：`src/aster-wick/worker-protocol.ts`（消息类型与校验）、`src/aster-wick/worker-main.ts`（工作线程入口：建连接器、引擎、用户流、消息循环、事件循环延迟采样）、`src/service/aster-wick-thread.ts`（主线程侧：起线程、请求/应答、状态镜像、异常撤单）、`test/aster-wick-thread.test.ts` 及 `test/fixtures/` 下的替身。
- 修改：`src/service/aster-wick.ts`（把一代引擎抽成「引擎句柄」接口，按身份选主线程或工作线程实现）、`src/aster-wick/engine.ts`（状态变化回调，供工作线程推镜像）、`src/aster-wick/store.ts`（只读账本读取）、`src/aster-wick/scanner.ts`（L205 读取抽成共用函数）、`src/aster-wick/http.ts`（读路由改为等待）、`scripts/test-durations.json`、`test/architecture.test.ts`、`docs/aster-wick.md`、`docs/live-results.md`。
- 明确不改：`aster-wick.sqlite` 与录制库表结构（零迁移）、对冲/平仓/撤改挂状态机、`deploy/`（systemd、安装器、组件指纹）、`web/` 页面、其他交易模块（含配对）、`src/service/main.ts` 与 `src/live/aster-client.ts`（主线程额度）、复用原油 Binance 时的全部行为。`deploy/` 未改，但 `src/varlighter/proxy-env.ts` 改为重导出 `src/live/proxy-env.ts`，DEX 服务的组件指纹随之变化，升级到本版时 DEX 服务会重启一次。

### 18.7 失败表现与回滚

- **回滚基线**：`v0.240.0`（`sudo bash install.sh --version v0.240.0`）。无库迁移、无部署改动；实盘时先在页面急停撤单并结清在途持仓再回滚。
- **典型失败**：工作线程起不来（类型擦除加载失败）→ 本代失败、模块降级停用并告警，不影响执行进程其他模块；消息应答超时 → 读视图 503、写命令结果未知按原号查；接针与主线程同时用量偏高 → 两边都在交易所回报的出口 IP 权重到 2100 时让行，通常表现为请求被本地额度拒绝而非被交易所封禁。前提是交易所在应答里回报 `X-MBX-USED-WEIGHT-1M`；两份本地上限合计最高约 3900，每个线程在两次回报之间不计入对方新发的权重，存在约一个往返的滞后，靠 2100 到 2400 之间的余量与有界并发吸收。
- **观测**：状态视图新增 `thread: 'worker' | 'main'` 与工作线程事件循环延迟，用来确认收益；`live-results.md` 登记待实测项：实盘对冲 `prepMs` 与 `roundTripMs` 的 p99 升级前后对比、线程异常退出撤单演练。

### 18.8 本期不做

- 复用原油 Binance 身份的工作线程化（需要跨线程 L205 预留协议，单独立项）。
- 拆成独立 systemd 服务（可做到发版与崩溃隔离，但要动安装器、凭据交付与 systemd 验收，改动大得多）。
- 工作线程异常后自动重启。
- Binance 对冲改走 `ws-fapi`（Portfolio Margin 不支持，第 16 节已排除）。

### 18.9 实际做法（回填）

- **请求额度**：工作线程用独立 `RequestBudget`（`WICK_WORKER_BUDGET`：每分钟 1800、ADL 预留 0），不与主线程共享，原因见 18.4；主线程额度、`src/service/main.ts` 与 `src/live/aster-client.ts` 未改。
- **身份分流**：`openAsterWick` 按身份选择 `runWorkerGeneration`（`binanceSource = 'dedicated'`）或原 `runOneGeneration`（`'oil'`，未改）。测试注入连接器、`fetch`、套接字或时钟时这些对象不能跨线程，仍走主线程；`engineThread: 'main'` 可强制主线程，`spawnEngineWorker` 供测试替换线程。
- **工作线程**：`src/aster-wick/worker-main.ts` 的 `runWickWorker` 负责一代引擎的冷启动核验、`runLoop`、命令分发、状态镜像（状态变化即推、另每秒兜底、每条命令应答前先推）、事件循环延迟（20 ms 精度，10 分钟窗口）与排空；`buildWickWorkerEngine` 在线程内建立自己的 `AsterClient`（独立额度、接针 signer 并发 4）、`AsterTradingConnector`、Binance 连接器、Aster 用户流和 `WickEngine`。页面录入凭据的文件指纹随 `workerData` 传入，开始与挂单前在线程内核对（L207）。正常排空以 0 退出，初始化或运行失败先排空再以 3 退出并发 `failed`，带接针标记但 `workerData` 不完整时以 2 退出，其他退出码、`terminate` 都按崩溃处理。线程内额度为 `WorkerRequestBudget`（`RequestBudget` 子类，冷却上报主线程、转来的冷却不回传）。`WickEngine` 只新增 `onStateChange` 回调（状态字段改为访问器）。外部持仓与委托的 L205 读取抽成 `readVenueBinanceL205`（`src/aster-wick/scanner.ts`），主线程与工作线程共用。
- **主线程桥**：`src/service/aster-wick-thread.ts` 的 `WickEngineThread` 按 `wickWorkerOptions()` 起线程：`env` 只带代理变量（`src/live/proxy-env.ts`，由 `src/varlighter/proxy-env.ts` 迁来并保留重导出），`execArgv: []`、`maxOldGenerationSizeMb: 384`；读视图 10 秒、停用判定 10 秒、写命令 120 秒无应答分别返回 503、视为拒绝、返回 503 `result_unknown`（页面按原请求号核对，L204），线程退出时在途写命令同样按结果未知返回。`src/aster-wick/http.ts` 的读路由改为等待结果。
- **编号写入核对**：`tradeRequestStatus` 在工作线程身份下（含启动中、排空中与崩溃后）经 `openWickLedgerReader`（`src/aster-wick/store.ts`，只读、不建库不建表不写）按请求号查命令表，会话摘要不符时不显示回执，与 `WickEngine.command` 一致。
- **换绑与停用**：`setup`/`reset` 先置 `mutating`，再由工作线程内 `tryBeginDeactivate` 原子判定并置 `draining`；被拒或无应答时旧代照常运行；判定请求超时后并未撤回，若工作线程晚些时候判定成功（只在引擎空闲时成立），旧代会排空退出，随后按原身份再起一代，结果无害。随后等工作线程 `exit` 才释放账户锁、写库或起新代。停止时线程 30 秒内未退出则 `terminate` 并按崩溃处理。服务停止期间按收到停止的时刻计：线程最迟在停止后 10 秒被结束，整个崩溃撤单（列单、撤单、复核与补撤）在停止后 15 秒截止，截止后不再发任何请求；停止前已在进行的等待或撤单同样收紧到这两个时刻。执行进程其余模块排空最多 20 秒，`onStopped` 的通知发送（最多 5 秒）与收尾随后进行，余量约 5 秒以上，整体落在 systemd `TimeoutStopSec=30` 内；截止前没发出的撤单由下次冷启动核验清理孤儿 `wk-*` 挂单。
- **崩溃处置**：对镜像中的挂单与实盘持仓标的、只读账本中未结束的实盘挂单标的、主线程 `GET openOrders` 列出的标的逐一发 `DELETE /fapi/v3/allOpenOrders`（主线程 `AsterClient`、接针凭据、临时并发 4，每标的最多 3 次；列单、撤单与复核共用一个总时限，平时 45 秒、首次撤单即使超时限也照发；服务停止期间按上条在停止后 15 秒截止，截止后连首次撤单也不再发），再复核一次挂单，复核仍有的标的在时限内、仍按提高后的并发再补撤一次（补撤失败的标的写进告警），然后发「【Aster 接针加急】」告警，阶段置 `error`、不自动重启。处置期间与之后 `busy()` 分别返回处置中原因与本地账本未结清项，模块开关据此拒绝关闭。
- **状态视图**：`views.state()` 新增 `thread`（`worker` | `main`）与 `workerLoopDelayMs`（主线程身份为 `null`），页面未改。
- **测试**：`test/aster-wick-thread.test.ts`（同线程替身与真实 `worker_threads` 夹具：转发、错误码保留、镜像先于应答、初始化失败、超时与结果未知、强制结束、入口在空环境可加载、启动参数不完整以 2 退出、环境变量只带代理键、独立额度与冷却互通、只读账本、崩溃撤单与不重启、停止超时按崩溃、页面换绑与移除凭据握手、崩溃撤单期间移除凭据等撤单结束、复核补撤、超时限后首次照发而重试截断、服务停止按停止时刻截止且截止后不再发送、主线程较长冷却不被较短冷却吞掉、原油身份留在主线程），夹具在 `test/fixtures/`；`test/architecture.test.ts` 的 Worker 入口基线加入 `src/service/aster-wick-thread.ts -> src/aster-wick/worker-main.ts`。生产用的 `buildWickWorkerEngine` 需要真实交易所，单测只覆盖入口加载，留待实盘验证。
- **与方案的差异**：崩溃撤单在镜像标的之外，还并入只读账本与交易所挂单列表，避免镜像滞后漏撤；请求额度由共享内存改为工作线程独立额度（18.4，配对已停用）；`views.state()` 的新字段只加在接针状态里，没有进「服务器状态」。
- **独立审查**：三轮独立 R3 审查（首轮高深度、二轮按完整 R3 审独立额度方案、三轮轻量增量），终审 P0、P1、P2 为 0，P3 已收口，详见 [reviews/2026-12-09-aster-wick-worker-thread.md](reviews/2026-12-09-aster-wick-worker-thread.md)。

---

## 19. 影子录制存储压缩：分块列式存储、常态 1Hz 采样与插针全量（R2，回滚基线 `v0.241.0`）

> 19.1 与 19.2 记录 `v0.242.0` 的做法。其中「常态每秒一行、插针前后逐笔、逐笔额度」已在 `v0.243.1` 撤回，现行行为以 19.3 为准；压缩分块存储沿用。

### 19.1 变更前对齐（行为、影响面、失败与回滚）

- **背景与实测**：用 60 个币种 10 分钟的真实公开行情（Binance `@bookTicker` 435.9 万帧、Aster `@bookTicker` 43.8 万帧、Aster `@aggTrade` 5974 笔）回放 `v0.240.0` 的录制器，落库 76.4 万行盘口与 5974 行成交，库体积 45.06 MB，折合约 6.2 GB/天、约 59 字节/行。`8 GiB` 上限不到一天半就会写满，保留 7 天无从谈起。同一批行原样保留、只换编码（列式差分 + zstd）实测最多省到约 12 倍，其中盘口挂单量占压缩后体积的一半；要省 100 倍必须同时减少行数。
- **要改变的用户可见行为**：
  1. **盘口常态改为每腿每秒至多一行、只记价格**：每次 1Hz 刷新时，每条腿只落这一秒内最新的买一/卖一价（与上一行相同则不落），`bidQty`/`askQty` 为 `null`；60s 关键帧同样只记价格。原先「价变必录、量变 ≥25% 且间隔 ≥500ms 录」的逐笔盘口不再常态保留。
  2. **插针前后保留逐笔盘口**：Aster 买一/卖一或成交价穿过 Binance 锚定价 ≥40bps（即 `wick_spike` 的判定），或该币种出现 `momentum_cancel`、`shadow_fill`、`shadow_hedge`、`shadow_unwind_trigger`、`shadow_close` 事件时，该币种两条腿从触发前 2 秒到最后一次触发后 3 秒的每一次价变都落库，并带挂单量（同价位取该行落库前最新的量）。为此盘口行比收到时间晚约 2–3 秒入库。
  3. **逐笔盘口有额度**：全量行按令牌桶计数，容量 1 万行、每秒回补 10 行（约 86 万行/天）；额度用尽时该窗口退回每秒一行，避免行情持续触发判定时体积回到原样。真实插针一次约几百行，线上影子成交为每小时个位数到十几次，正常不会触到额度。
  4. **存储格式**：盘口与成交不再一行一条 SQLite 记录，而是每 5 分钟窗口一个压缩分块（`rec_chunks`），另有每腿索引 `rec_chunk_legs`。导出接口 `GET /api/aster-wick/recording/export?table=books|trades` 的字段、L214 游标 `k`、断档行与分页语义不变；单次请求最多解码 1 MiB 压缩数据（约 8 个窗口、40 分钟），超出时提前返回 `hasMore: true` 与 `nextAfter`，所以一页可能少于 `limit` 行。服务器上用 `sqlite3` 直接查 `rec_books`/`rec_agg_trades` 只能看到升级前的旧行，新数据须经导出接口读取。
  5. **不变**：Aster `@aggTrade` 逐笔成交全量保留；选币扫描快照与事件流（`rec_universe_*`、`rec_events`、`rec_sessions`）的内容与表结构不变；配置项、页面、鉴权、实盘零开销隔离、`8 GiB`/`2 GiB` 保护与保留天数不变。
- **影响面**：
  - 新增：`src/aster-wick/recording-codec.ts`
  - 修改：`src/aster-wick/recording-store.ts`、`src/aster-wick/recorder.ts`、`test/aster-wick-recording.test.ts`、`docs/aster-wick.md`
  - 明确不改：`aster-wick.sqlite` 与 `executor-live.sqlite`、撮合与风控路径、`recording-worker.ts`、`http.ts`、页面、`deploy/install.sh` 与 systemd 单元。录制库 `PRAGMA user_version = 1` 不变，只新增两张表。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.241.0`（`sudo bash install.sh --version v0.241.0`）。旧版不认识 `rec_chunks`/`rec_chunk_legs`，会忽略它们并继续往 `rec_books`/`rec_agg_trades` 写；分块数据留在库里但旧版不清理、导出也看不到，再次升级后恢复可读并按保留期清理。再次升级时每腿游标取新旧两处尾值的较大者继续，导出按 `k` 归并两处的行。
  - **升级时的旧数据**：旧行不迁移，继续可导出，按保留期逐日过期并由增量回收归还空间。升级时库若已写满 `8 GiB`，要等旧行过期到 90% 以下才恢复写入；想立刻恢复，可把保留天数临时调小，或停止影子后删除 `aster-wick-recording.sqlite`。
  - **故障降级**：编码或写入失败整批回滚并按 L214 回标断档，与原先一致。窗口合并失败只记日志，该窗口保持若干小分块仍可读，本进程内不再重试它，不影响后续窗口。无法用定点列还原的行（指数记法、同腿小数位不一致、超过 15 位有效数字、单边报价）整腿按原文存放，保证导出与写入逐字一致。
- **本期明确不做**：不压缩 `rec_events` 与 `rec_universe_items`。回放样本不含策略报单，无法量出线上这两类的占比；`quote_place`/`quote_cancel` 受 `maxRestRefreshPerMin` 约束，极端情况下每天可到百万行，届时会成为录制库的主要体积，须先看线上「影子实盘录制」卡片的写入计数再定。

### 19.2 实际落地与审查结论

- **实际做法**：
  - `src/aster-wick/recording-codec.ts`：一个分块装一个窗口内所有腿的行。每腿的 `k`（新毫秒只记毫秒差，同毫秒记序号差）、来源时间相对接收时间的偏移、买一价差分、买卖价差的差分、挂单量、成交编号差分各成一列，全部用变长整数，再整体 zstd 压缩。价格与数量按该腿统一的小数位换算成整数，写入前校验能逐字还原，否则整腿按 JSON 原文存。按腿读取时其余腿只移动读指针、不构造行。
  - `src/aster-wick/recording-store.ts`：每批写入按 `k` 所在窗口各落一个小分块（zstd 3 级，写入即持久）；60s 维护把已过去 10 秒以上的窗口内所有分块合并成一个封存分块（zstd 19 级），一次最多 4 个窗口，停机积压随后几轮补齐。保留期按整窗口删除分块及其索引；旧表的清理、L214 续写、空间保护沿用原逻辑。汇总计数取自每腿索引的行数。
  - `src/aster-wick/recorder.ts`：价变帧先进每腿队列，1Hz 刷新时把早于 2 秒的部分定稿：落在逐笔窗口内的全部入批，其余只取最新一帧。断流与退订先定稿再标断档，停止录制时全部定稿。
- **实测（Windows 本机回放上述 10 分钟样本，旧版与新版各跑一遍）**：库体积 45,064,192 → 421,888 字节（106.8 倍；锚定基差按 0 计时 425,984 字节、105.8 倍），其中分块数据 301,791 字节（149 倍），其余约 12 万字节是空库的表与索引页、会话配置等一次性开销，不随时间增长。盘口行 763,694 → 55,307，成交 5,974 行不变。折合约 58 MB/天，7 天约 0.4 GB。样本经本机代理采集，Aster 帧比 Binance 晚到数秒，10 分钟内判出 64 次插针，远多于线上，逐笔额度在样本内被用尽；线上额度有余时体积更小。单窗口合并最长 355 ms（录制线程内），导出 BTCUSDT Binance 腿全量 8 ms。
- **独立审查**：一路独立 R2 只读审查，P0、P1、P2 为 0；P3 中队列满时的断档位置、退订前定稿、逐笔窗口向前扩展已修，导出单次解码预算由 4 MiB 降到 1 MiB（本机单腿解码一个封存分块 1.5–1.8 ms，单页约 15 ms），详见 [reviews/2026-12-09-aster-wick-recording-compression.md](reviews/2026-12-09-aster-wick-recording-compression.md)。
- **已知近似**：`/recording/summary` 的盘口与成交行数按分块计，跨过统计起点的分块整块计入，每腿最多多计约 5 分钟的行。
- **尚未在线上实测**：真实服务器上的日增量、事件与选币快照的占比、旧库过期回收的耗时，须升级后看「影子实盘录制」卡片核对。

### 19.3 改为无损：恢复逐笔盘口与挂单量（v0.243.1，R2，回滚基线 `v0.241.0`）

- **为什么改**：19.1 的常态每秒一行会丢掉 40bps 以下的小针、Binance 常态逐笔（动量撤单阈值无法用别的参数重算、看不到两所先后）、插针前后较长的过程和常态挂单量，这些都是之后优化实盘策略要用的。用户决定录制内容与 `v0.241.0` 完全一致，只保留压缩存储。
- **现行行为（覆盖 19.1 第 1–3 条与 19.2 中录制器的描述）**：
  - `src/aster-wick/recorder.ts` 的采样还原为 `v0.241.0` 的做法（第 20 节对插针判定的数值化改动保留）：价变必录，价不变时挂单量变化 ≥25% 且间隔 ≥500ms 才录，每 60s 关键帧，行在收到时即进入待写批次（不再延迟 2–3 秒），没有逐笔额度。19.2 审查里对录制器的三处修复随之不再存在。
  - 存储仍是 19.1 第 4 条与 19.2 的压缩分块，导出与 L214 语义不变。
  - 窗口合并改为有上限：一个窗口的未封存小分块按写入顺序合并，每个封存分块最多约 10 万行，一个窗口可以有多个封存分块；已封存的分块不再重读，迟到的行单独封存。这样合并时的内存与窗口内的行数无关。
- **实测（Windows 本机，60 个币种 10 分钟真实公开行情：Binance `@bookTicker` 376.7 万帧、Aster `@bookTicker` 35.2 万帧、`@aggTrade` 4032 笔；`v0.241.0` 与本版各回放一遍）**：
  - 库体积 38,498,304 → 3,477,504 字节（11.07 倍），折合约 5.55 GB/天 → 约 0.50 GB/天，7 天约 3.5 GB。
  - 两版各写入盘口 648,559 行、成交 4,032 行；按 180 条腿逐行比对两版导出的 652,591 行（含断档行），字段全部一致。
  - 回放中单次维护（含合并）最长 1.2 秒，单批写入最长 35 ms；导出 BTCUSDT Binance 腿 9,533 行共 4 页，单页最长 22 ms。
  - 在与生产相同的 192 MB 堆上限线程里，把 10 分钟积压的 588 个未封存分块一次合并为 9 个封存分块，用时 2.1 秒，未超限。
  - 封存前的小分块约为封存后的 2 倍体积（每秒一个分块，每腿一条索引），所以录制库里最近几分钟的数据占用偏大，合并后回落。
- **失败与回滚**：首选回滚到 `v0.241.0`（`sudo bash install.sh --version v0.241.0`）：它忽略分块表，照旧写旧表，录制内容与本版相同。`v0.242.0`、`v0.243.0` 也能读本版写的库，但会回到每秒采样，并把保留期内每个有多个封存分块的窗口整窗重新合并（每分钟 4 个窗口，无行数上限）；整窗合并在 192 MB 堆上限下是否够用没有实测，所以不建议回到它。
- **仍未在线上实测**：服务器上的日增量、合并耗时、事件与选币快照的占比。

---

## 20. Aster 公开流低延迟直连、三路防毒化前置去重与影子模式批量事务减负（R2，回滚基线 `v0.242.0`）

在不触碰实盘下单/撤单/对冲/平仓状态机与 `PRAGMA synchronous=FULL` 持久性边界的前提下，消除接针模块在高频行情与影子模式运行下的工作线程（`dedicated`）或主进程（`oil`）CPU 与同步写盘抖动：

- **`AsterPublicFeed` 默认接入无压缩低延迟 WS（[aster-feed.ts](../src/aster-wick/aster-feed.ts)）**：默认 `wsFactory` 切换为 `src/live/low-latency-ws.ts` 的 `createLowLatencyWs`（无 `permessage-deflate`、`TCP_NODELAY`，代理或离线测试桩环境自动回退原生 `WebSocket`）；分片连接元数据缓存 `chunkSet: Set<string>` 以 O(1) 判断动态订阅差集，`Buffer` 载荷直转 UTF-8。
- **`BinanceBookFeed` 三路竞速防毒化前置去重（[binance-feed.ts](../src/aster-wick/binance-feed.ts)）**：先对 `b`/`a`/`B`/`A` 做轻量非负十进制正则与 `Number(b) <= Number(a)` 有限性校验，随即对另外 2 条备份连接的重复帧（`u <= prevU` 或无 `u` 时 `eventTime < prevTick.eventTime`）在调用 `4 × decimal()` BigInt 缩放之前直接完成看门狗续期与 `dedupDropped` 丢弃；同时严格保持 `lastUpdateId.set(symbol, updateId)` 仅在 `decimal()` 与 `bid <= ask` 完整通过后写入，杜绝畸形超大 `u` 帧毒化高水位锁死后续正常行情（L100 / L223）。
- **槽位元组索引、数值热路径与 L205 查询缓存（[quoter.ts](../src/aster-wick/quoter.ts)、[recorder.ts](../src/aster-wick/recorder.ts)、[scanner.ts](../src/aster-wick/scanner.ts)）**：
  - `WickQuoter` 维护按币种聚合的 6 槽位元组 `slotsBySymbol`，在高频 `handleBookTick`、`handleAsterBookTicker`、`handleAsterAggTrade` 与整币撤单检查中跳过字符串拼键哈希查找与十进制字符串往返转换；`WickRecorder` 尖峰检测改用纯数值基点计算并惰性构造 `shadowStateMeta`。
  - `readLocalBinanceL205` 按 `DatabaseSync` 实例 `WeakMap` 缓存预编译语句并有界缓存（512 条）活动 `native_spread_rules` 的币种解析结果，遇到缺 `symbol` 或损坏 JSON 的活动 Binance 规则仍严格 fail-closed 抛错停机。
- **影子模式批量 SQLite 事务与页缓存扩容（[quoter.ts](../src/aster-wick/quoter.ts)、[store.ts](../src/aster-wick/store.ts)）**：
  - 纯 `mode === 'shadow'` 下 `>= 2` 笔挂单或撤单合并进单次 `this.store.tx(...)` 提交后再更新内存槽位（`mode === 'live'` 实盘路径一字不改），避免影子重挂 6 槽位触发 6 次独立 autocommit `fsync` 阻塞事件循环；`aster-wick.sqlite` 页缓存由 `-256`（256 KB）提升至 `-2048`（2 MB，L202），`PRAGMA synchronous=FULL` 保持不变。
- **审查与回滚**：详见 [reviews/2026-12-09-platform-cpu-optimization.md](reviews/2026-12-09-platform-cpu-optimization.md)。零表结构与配置变更，回滚可直接执行 `sudo bash install.sh --version v0.242.0`。

---

## 21. 单档精简、保证金预算铺网与杠杆自适应降档（R3，回滚基线 `v0.244.0`）

### 21.1 R3 变更前对齐

- **要改变的用户可见行为**：
  1. **彻底移除 T2 / T3 挂单档位（只保留每币买卖单档）**：
     - `WickTierProfile` 从 3 元组 `levels` 收缩为单档 `{ bps, notionalUsd, maxSymbolSideUsd }`，前端「参数与风控」砍掉 12 个冗余的 T2 / T3 偏离与金额输入框，总览与选币池活动挂单展示去掉多余的 `T1` 档位后缀；
     - 后端配置加载 `normalizeWickConfig` 兼容旧版 3 档 `levels` JSON（升级后自动取 `levels[0]` 并忽略 `levels[1]/[2]`），历史 `wick_orders.tier`（可能含 2/3）及委托明细、录制记录保持完全只读兼容。
  2. **实盘按保证金预算从高分币铺网 + 滞回有序收缩**：
     - 铺单前结合 Aster 账户净权益、最低保留可用保证金比例（`minAsterFreeMarginRatio`）、进场/留存双阈值缓冲（4% / 2% 滞回带）、实盘持仓占用及在途/未终结挂单占用（L091），计算可用挂单保证金预算；
     - 按选币池评分（白名单优先 + `score` 降序）依次分配名额，额度用满即停（不让低分小币插队，也不超挂）；轻度跌破红线时按新余额快照的缺口仅从最低分币有序收缩，避免“一口气全挂 → 破红线 → 一口气全撤 → 再全挂”震荡；极端不足（低于红线一半或余额缺失/长时失联）仍 fail-closed 全撤保护；
     - 挂单保证金口径默认按单向持仓单侧口径 `max(买, 卖) / effectiveLeverage`，当交易所回报的 `totalOpenOrderInitialMargin` 显示按双边冻结（实测 ≥ 1.5x 本地单侧估算）或遭遇 `-2019` 保证金不足拒单时，自动切换为双边保守口径 `(买 + 卖) / effectiveLeverage` 自校准。
     - 影子模式（`shadow`）不受实盘账户保证金预算与 `marginGuarded` 阻塞。
  3. **目标杠杆自适应降档**：
     - 实盘调用 `POST /fapi/v3/leverage` 时，严格区分**明确杠杆超限拒单**（`-4028` / `-2027` / 含杠杆字样的 `-1130`）与**瞬时或非杠杆错误**（超时、断网、5xx、429/418、本地限流、鉴权/无效合约）；
     - 仅在明确杠杆超限时按确定性阶梯（`[target, 15, 10, 8, 5, 4, 3, 2, 1]` 中小于 `target` 的递减值）自动降档并缓存该币有效杠杆，照常参与挂单并按**该币实际有效杠杆**扣减保证金预算；瞬时错误仅短退避重试同一目标杠杆，绝不误降成 1x。
  4. **前端开放 `minAsterFreeMarginRatio` 配置与可观测性**：
     - 「参数与风控 → 全局风控与熔断」开放「Aster 最低保留可用保证金 (%)」（10%–90%）输入与校验；
     - 「运行总览」展示挂单保证金预算占用与降档币数，「选币与挂单网」展示每币有效杠杆（含降档标记）与预算状态（正常挂单 / 预算已满 / 预算收缩 / 杠杆确认中）。
- **影响面**：
  - 连接层：`src/aster/trading.ts`
  - 接针核心：`src/aster-wick/types.ts`、`src/aster-wick/scanner.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/engine.ts`
  - 前端与预览：`web/src/aster-wick-form.ts`、`web/src/AsterWickPage.tsx`、`scripts/dev-aster-wick.ts`
  - 测试与文档：`test/aster-wick.test.ts`、`test/aster-wick-feeds.test.ts`、`test/aster-wick-orders.test.ts`、`docs/aster-wick.md`
  - 明确不改：`aster-wick.sqlite` 与 `aster-wick-recording.sqlite` 表结构（保持 `PRAGMA user_version = 1`）、对冲/平仓账本状态机（`hedger.ts`/`unwinder.ts`）、工作线程协议（`worker-protocol.ts`）、`deploy/install.sh`、systemd 单元及其他交易模块。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.244.0`（`sudo bash install.sh --version v0.244.0`）。
  - **回滚兼容提醒**：`v0.244.0` 强制校验 `wick_config` 中的 `tierA/B/C.levels` 为 3 元素数组。若在新版中保存过配置（或新建库），回滚前须：
    1. 在页面点击「急停全撤」并结清全部在途实盘持仓，确认两所无遗留 `wk-*` 委托；
    2. 备份 `aster-wick.sqlite`；
    3. 删除新版单档配置行：`sqlite3 <dataDir>/aster-wick.sqlite "DELETE FROM wick_config WHERE id = 1;"`（`v0.244.0` 启动会自动重建其默认配置，历史仓位/委托/对冲/遥测与账户绑定不受影响），或还原升级前备份；
    4. 安装 `v0.244.0` 后在页面核对参数再启动。
  - **典型失败降级**：
    - 实盘余额缺失或净权益 `<= 0` → fail-closed 停挂并撤回接针挂单；余额连续 `> 120s` 未刷新 → 冻结新铺单保留既有单保护；超过 `> 300s` 失联 → fail-closed 收缩撤清接针挂单（平仓腿不受影响）；
    - 运行期若 `restoreCatchSlot` 意外复活旧版多档（`tier !== 1`）遗留实盘原单 → 立即 `onHaltRequired` fail-closed，不覆盖 L1 槽位；
    - 杠杆设置遇超时/限流/鉴权等非超限错误 → 不降档、按退避重试且屏蔽该币挂单直至确认。
- **本期明确不做与未实测项**：
  - 明确不做：不新增 `/fapi/v3/leverageBracket` 等未实测接口；不改动实盘对冲/平仓账本与工作线程协议；不提供每币独立手工杠杆配置。
  - 尚未在线上实测：Aster 生产环境 `/fapi/v3/accountWithJoinMargin` 的 `totalOpenOrderInitialMargin` 真实冻结口径（单侧 vs 双边）、小币 `POST /fapi/v3/leverage` 超限返回的确切错误码，以及 10x 杠杆下多币预算铺网的实盘表现，须上线后观察状态卡片与日志核实并回填 [live-results.md](live-results.md)。

### 21.2 实施回填与首轮审查加固（`v0.245.0`）

- **单档模型与旧库兼容**：`WickTierProfile` 收拢为 `{ bps, notionalUsd, maxSymbolSideUsd }`，`normalizeWickConfig` 保留旧版三档 `levels[0]` 自动迁入及旧库缺省禁用 C 档，`restoreCatchSlot` 检测到旧版 `tier !== 1` 活动单复活时立即 `onHaltRequired` 停机，`order-detail.ts` 与历史页继续只读兼容历史 `tier = 1/2/3` 委托。
- **保证金预算铺网与防震荡闭环**：
  - 干净余额快照（无在途/未终结实盘挂单且 `lastQuoteMutationAt < reqStartedAt`）上同步计算 `otherMarginDragUsd`（吸收抵押品折价、非 `wk-*` 委托等未受控占用），从 `baseEnter` / `baseRetain` 中扣除；
  - `quoteMarginFactor`（`1 | 2`）自校准要求干净快照且具备足够双边敞口（`2 -> 1` 需 `localTwoSided >= 1.6 * localSingleSided` 且差额 `>= $50`），防止单边撤单期误回退；
  - 轻度越线触发的 `allOpenOrders` / `pendingCancel` 异步收缩经 `pendingTrimSlotKeys` 跟踪，仅在全部收缩槽位终结后通过 `onBudgetTrimSettled` 记下 `lastBudgetTrimAt` 并触发快速余额刷新，期间及 `reqStartedAt <= lastBudgetTrimAt` 的旧快照不二次压低 `snapRetainCapUsd`。
- **杠杆自适应降档并发与生命周期安全**：`ensureLeverages` 按 `symbol` 单维去重，外层与候选阶梯每步及落缓存前检查中止/停机/模式/目标杠杆变更/凭据有效性，`refreshUniverse` 排除在途持仓标的，`start('live')` 清空旧缓存与退避记录。
- **审查记录**：[docs/reviews/2026-12-09-aster-wick-single-tier-margin-budget.md](reviews/2026-12-09-aster-wick-single-tier-margin-budget.md)（首轮 11 项全部修复，二轮增量复审 `PASS`）。

---

## 22. 复用原油 Binance 的接针也移入工作线程：主线程统一裁决 L205 占用（R3，v0.246.0，回滚基线 `v0.245.0`）

> 状态：**已实施**（v0.246.0）。方案 2026-12-09 经用户确认（22.10 四项均按推荐执行），在 ASTER 配对下线（v0.244.0）与单档精简（v0.245.0）发布后编码；`src/service/main.ts` 未改。实际做法与方案的差异见 22.11。

### 22.1 现状，以及第 18 节为什么没做

- v0.241.0 起，`binanceSource = 'dedicated'` 的一代引擎在工作线程运行；`'oil'` 仍走主线程 `runOneGeneration`（`src/service/aster-wick.ts` 的 `usesWorker` 对 oil 返回假）。
- 主线程的 L205 互判今天靠「同一事件循环里同步执行」成立，共四处：
  1. **原生跨所 → 接针**：`checkExternalNativeConflict`（`src/service/main.ts`）在预览、规则启动、手动确认时同步读 `asterWick.busySymbols()`；接针启动中（`isStarting()`）直接返回 409。确认与规则启动的检查，和写入 `locks`、`native_spread_rules` 在同一个同步回调里完成（`src/legs/acceptance.ts` `confirmInTransaction`、`src/native-spread/rules.ts` `start`），中间没有 `await`。
  2. **Apyx → 接针**：`peerBusySymbols` 读 `asterWick.busySymbols()`；接针启动中或降级时另加 `STRCUSDT`。
  3. **接针 → 原生与 Apyx（每拍）**：`WickEngine.tick` 第 7 步同步调用 `readLocalL205Blocked()`（读执行器库的 `locks` 和 `native_spread_rules(ended=0)`，并上 Apyx `busySymbols()`），随后同步取 `this.universe.active` 交给 `quoter.reconcileAll`。读库失败按 fail-closed 撤掉全部挂单。
  4. **接针 → 外部（每轮选币）**：`l205Check` 异步读 Binance 持仓与挂单（`readVenueBinanceL205`），再并上同一份本地读取。
- 真正兜底的是 `busySymbols()`：实盘 `running` 时它包含**整个 `universe.active`**。标的只要在选币池里，原生跨所与 Apyx 就开不了仓；不在选币池里，接针就不会挂单。两边都在同一线程里串行判定，所以不会出现「这边检查通过、对方随后也通过」。
- 第 18 节没做的原因：如果工作线程只推送镜像，主线程读到的 `busySymbols` 会滞后。典型交错是：工作线程装入新一轮选币结果（含 X）→ 镜像还没送到 → 原生确认 X 通过并写锁 → 工作线程这一拍读本地 L205 时锁还没提交，或用的是更早那次读取 → 两边在同一 Binance 账户的同一合约上同时下单。

### 22.2 方案：主线程统一裁决，工作线程先申请、获准后再启用

核心不变式（实盘模式）：**工作线程只在主线程已记入「接针占用」的标的上挂单、持仓或对冲；主线程只在标的不属于「接针占用」时放行原生跨所与 Apyx。** 两种判定都在主线程同步执行，仍然串行。

1. **占用集合 `claims`（主线程，`src/service/aster-wick.ts`）**：复用原油 Binance、运行在工作线程的那一代引擎对应一份集合。元素是 Binance 合约名（`XXXUSDT`），与 `checkExternalNativeConflict` 的归一化方式相同。
2. **申请（工作线程 → 主线程）**：在以下四个时刻，工作线程把还没获准的标的发给主线程申请，拿到答复后才生效。被拒的标的移出 `universe.active`，记入 `excluded`（类别 `l205`，原因用主线程给的文案）。
   - 装入选币结果时（`refreshUniverse` 中 `this.universe = snap` 之前），仅限 `mode = 'live'`；
   - 页面启动实盘时（`start` 置 `running` 之前，`engine.ts` 约 1858 行）；
   - 冷启动自动恢复实盘时（约 958 行）；
   - 连亏冷却到期自动恢复时（约 2522 行）。这一处在 `tick` 里，改为：发出申请后本拍仍保持 `paused`，收到答复后的下一拍再置 `running`。
   影子模式不在 Binance 下单，所以不申请；影子模式每拍仍用主线程推来的本地 L205 集合（第 5 条）排除被占的标的，与现在一致。
3. **裁决（主线程，同步）**：对申请的每个标的依次检查 `readLocalBinanceL205(executorDb, 原油账户键)` 和 Apyx `busySymbols()`，命中任一就拒绝；否则立即加入 `claims`，再回复。读库抛错时整批拒绝（fail-closed）。裁决时不查交易所；外部持仓与挂单仍由选币轮的 `readVenueBinanceL205` 负责，与现在相同。
4. **释放（工作线程 → 主线程）**：工作线程在每拍末尾算出「仍需持有」的集合：实盘 `running` 时的 `universe.active`，加上**报价槽仍有任何活动**（有挂单、正在发送 `inFlight`、等待撤单终态或待撤）、有实盘持仓、有待人工核对仓位、有未记账委托的标的。已获准、但不在这个集合里的标的才发 `release`。释放来得晚只会多挡一会儿。
   - 注意：现有的 `quoter.listSlotSummaries()` 会跳过 `order = null` 的槽，所以正在发送的下单不计入 `busySymbols()`。今天这一点被「`running` 时整个选币池都算占用」掩盖了，但在 `pausing` 期间仍有一个很小的空窗：选币池已经不算占用，下单还在途。新方案的释放条件必须改用新增的「槽有任何活动」判定，顺带补上这个空窗。
5. **每拍的本地 L205 改由主线程推送**：主线程每 250 ms 同步读一次 `readLocalBinanceL205`，并上 Apyx `busySymbols()`；每次裁决后也立即读一次。集合有变化就推送 `l205Local`，没变化时每秒发一次心跳。工作线程每拍用最近一次收到的集合代替 `readLocalL205Blocked()`。**超过 3 秒没有收到推送，或推送带有读库错误时，按现在读库失败的方式处理：撤掉全部挂单，本拍不挂单。** 这一层只是兜底，用来防范绕过裁决直接写锁的路径（见 22.4 R10）；真正的隔离靠第 2–4 条。
   - 不采用「每拍向主线程请求并等待应答」：那样主线程一卡顿，工作线程的挂单节拍就跟着变慢，而消除这类卡顿正是工作线程化的目的。对冲热路径（用户流 → `WickHedger` → Binance IOC）在两种做法下都不经过主线程。
   - 主线程如果发现 `claims` 与本地 L205 有交集（说明有路径绕过了裁决），记日志并发一次飞书告警。
6. **主线程的同步接口**（原油身份、工作线程运行时）：
   - `busySymbols()` 返回 `claims` 与镜像 `busySymbols` 的并集。镜像只作补充，按不变式它应当是 `claims` 的子集。
   - `isStarting()`、`isStartingOrDegraded()` 的定义不变（`stage === 'starting' || mutating`，后者再加 `'error'`）。`stage` 只在处理 `ready` 消息时置为 `'ready'`，并与初始化 `claims` 在同一段同步代码里完成。因此 `ready` 之前，原生跨所一律返回 409 `aster_wick_starting`，Apyx 一律加挡 `STRCUSDT`，与现在相同。
   - `oilSwitchBlockers()`：原油身份下仍始终返回第一条阻断原因（不变）；后面的明细改为与 `busy()` 取自相同来源（镜像、崩溃处置中、崩溃后账本未结清），不再只看 `engine`。
7. **冷启动**：工作线程在冷启动核验期间就可以申请（自动恢复实盘时需要）。`ready` 消息附带「强制占用」：本地账本里实盘持仓、待人工核对仓位和未记账委托所在的标的。这些仓位已经存在，主线程不裁决，直接并入 `claims`；若与本地 L205 冲突，只告警、不拒绝（现状下这类冲突同样存在，由人工处理）。
8. **退出与崩溃**：
   - 受控排空退出（换绑、移除凭据、服务停止）：换绑和移除凭据要求 `tryBeginDeactivate` 通过，也就是没有持仓、挂单和在途委托，此时清空 `claims`。服务停止时进程随即结束。
   - 初始化或运行失败（退出码 3，已排空）和崩溃（未排空）：`claims` **原样冻结**，不随镜像清空。崩溃处置（18.5、18.9）撤单并复核到 Aster 挂单为零后，把 `claims` 收缩为只读账本中仍未结清的实盘标的（持仓、待人工核对、未记账委托，包括对冲处于 `inflight`/`unknown` 的仓位）。复核失败则保持冻结。下一代冷启动在 `ready` 时用新的强制占用和申请结果替换（拍板点 1）。
   - 对比现状：主线程的原油引擎出错后 `engine = null`，`busySymbols()` 立刻变成空集，账本里的持仓标的不再受保护。新方案在这一点上更严格。
9. **凭据**：原油 Binance 的 `apiKey`/`apiSecret` 与专用身份一样，只通过 `workerData`（结构化克隆）交给工作线程，不进环境变量和命令行（L207/L211）。`workerData` 新增 `binanceSource`。原油凭据在服务启动时从 `secrets.json` 读入，运行中不换（现在的主线程引擎也是启动时取定）。编码时要核实：原油凭据导入是否一定伴随服务重启；如果不是，导入后要让接针换代。
10. **请求权重与下单频率**：现在主线程上的接针已经使用自己的 `createBinanceConnector` 实例（与原油、原生、Apyx 的连接器不是同一个）。Binance 侧没有本地权重额度，IP 权重和账户下单频率（每账户每 10 秒 300 单、每分钟 1200 单）都由交易所统一计数。移入工作线程后这些都不变：出口 IP 和账户相同，合计用量也与现在相同。`dualSidePosition` 缓存本来就由各连接器各自维护。Aster 侧沿用 18.4 的工作线程独立额度与冷却互通。
11. **oil 与 dedicated 互相换绑**：沿用「代」机制，旧代排空并 `exit` 后才起新代。oil → dedicated：旧代退出前已通过停用判定，此时 `claims` 已为空，新身份不使用 `claims`。dedicated → oil：`mutating` 期间 `pendingUsesOil` 使 `usesOilBinance()` 和 `isStarting()` 都为真，新代 `ready` 之前原生跨所一律返回 409。
12. **主线程模式只留给测试**：注入连接器、`fetch`、时钟等的测试仍在主线程运行。主线程引擎也改用同一套申请/释放接口，只是同步裁决（`Promise.resolve`）。这样两种线程跑的是同一份引擎代码，测试也是同一套。

### 22.3 线程间协议的新增消息（`src/aster-wick/worker-protocol.ts`）

| 方向 | 消息 | 内容 | 语义 |
| --- | --- | --- | --- |
| 工作 → 主 | `claim` | `id`、`symbols[]`、`reason`（`scan`/`start`/`autoResume`/`cooldownResume`） | 申请占用；主线程按到达顺序同步裁决 |
| 主 → 工作 | `claimReply` | `id`、`granted[]`、`denied[{symbol, reason}]` | 获准的标的在发出答复前已进入 `claims` |
| 工作 → 主 | `release` | `symbols[]` | 幂等；对未持有的标的不做任何事 |
| 主 → 工作 | `l205Local` | `seq`、`at`、`symbols[]`、`error` | 有变化即推，另每秒一次心跳；工作线程超过 3 秒没收到即视为过期 |
| 工作 → 主 | `ready`（扩展） | 原有 `mirror` 加 `forcedClaims[]` | 主线程同步合并后才置 `stage = 'ready'` |

- `MessagePort` 每个方向各自保序，所以同一工作线程先发的 `claim` 一定先于后发的 `release` 被处理。
- 申请超时：工作线程最多等 5 秒。超时按全部被拒处理（不装入），并立即对这批标的发 `release`；因为保序，主线程即使迟到地批准了，也会紧接着释放。迟到的 `claimReply` 按 `id` 丢弃。
- 同一时刻只允许一个申请在途。选币 5 分钟一次，启动和恢复很少发生，不影响吞吐，还能省去去重。

### 22.4 竞态逐项分析

记号：C 是主线程裁决工作线程的申请；N 是原生跨所在主线程的同步检查与写锁、写规则；A 是 Apyx 的同步检查。

- **R1 原生确认 X 与接针申请 X**：两者都在主线程同步执行，只有两种顺序。N 在前：`locks` 已在同一事务里写入，C 读到后拒绝。C 在前：X 已在 `claims` 里，N 的 `checkExternalNativeConflict` 拒绝。
- **R2 原生规则启动与申请**：规则启动的检查和 `INSERT native_spread_rules` 在同一个同步回调里，分析同 R1。规则之后自己开仓时不再查接针，但规则行 `ended=0` 会让 C 拒绝 X。
- **R3 原生预览通过后、确认前，接针拿到了 X**：确认时 `checkManualOwnership` 再同步检查一次，原生被拒。
- **R4 Apyx 与申请**：A 读 `busySymbols()`（含 `claims`），C 读 Apyx `busySymbols()`，都在主线程里串行。Apyx 只交易 `STRCUSDT`。
- **R5 主线程卡顿**：申请和释放被推迟，选币结果晚装入；已获准标的的挂单和对冲不受影响。超过 5 秒按 22.3 视为被拒，下一轮再申请。`l205Local` 超过 3 秒没到则撤单并停挂，主线程恢复后下一次推送即解除。线上偶发停顿最长约 146 ms，远低于阈值。
- **R6 释放在途时原生检查 X**：主线程还没处理 `release`，X 仍在 `claims` 里，原生被拒。这只是多挡，安全。
- **R7 工作线程释放 X 后又马上需要 X**：必须重新申请；如果原生在这期间拿到了 X，申请被拒。工作线程发 `release` 时，X 已满足：没有任何槽活动、没有持仓、没有未记账委托、不在运行中的选币池里。此后只有重新获准才会再碰 X。
- **R8 镜像滞后**：持仓只可能出现在已获准的标的上，而持仓存在期间释放条件不成立，所以 `claims` 始终覆盖持仓，镜像滞后不影响判定。
- **R9 申请的答复丢失（线程崩溃）**：主线程可能已经批准，`claims` 里多出 X，只会多挡；随崩溃处置按 22.2 第 8 条收缩。
- **R10 绕过裁决的写锁路径**：例如手动调平（`plan.rebalance`）在 `checkPairOwnership` 里跳过了 `checkManualOwnership`，不经过接针互判；原油、海力士、金油任务也不查接针，靠专用合约硬黑名单兜底。现状下这类锁由接针每拍同步读库发现，滞后一拍；新方案由 `l205Local` 推送发现，滞后不超过 250 ms 加一拍。两种做法都不是严格互斥，但新方案在 X 已被占用时还会告警（22.2 第 5 条）。手动调平是否纳入裁决见拍板点 3。
- **R11 外部持仓与挂单（用户直接在交易所下单）**：与现状相同，只在选币轮异步发现，不是同步互斥。
- **R12 启动期间**：`ready` 之前原生一律返回 409，Apyx 加挡 `STRCUSDT`。`ready` 与初始化 `claims` 在同一段同步代码里完成，不存在「已经 ready、`claims` 却还是空的」时刻。
- **R13 暂停与停止**：`pausing` 期间选币池不再计入「仍需持有」，但仍有活动的槽会保留占用，直到撤单终态。现状下选币池在状态切换时立即不算占用；新方案对已撤干净的标的同样在一拍内释放，对原生跨所用户来说，只是最多晚一拍加一次消息往返。
- **R14 换绑**：见 22.2 第 11 条。同一时刻只有一代引擎，`claims` 只属于原油身份的当前这一代。

### 22.5 要改变的用户可见行为

1. 复用原油 Binance 的接针也在工作线程运行：状态视图 `thread` 显示 `worker`，`workerLoopDelayMs` 有值。对冲尾部延时的预期收益与 18.1 相同。
2. 实盘模式下，新一轮选币结果要等主线程答复后才生效，通常只晚不到 1 ms，主线程卡顿时晚相应时长。被主线程拒绝的标的出现在「排除」列表，类别 L205，原因如「执行器合约锁占用」「原生跨所套利规则占用」「Apyx 占用」。
3. 暂停或停止实盘后，原生跨所在接针选币池标的上解除阻挡的时间，由「状态切换当刻」改为「该标的挂单撤干净后的一拍内」。
4. 接针引擎降级或工作线程崩溃后，原生跨所继续被挡在接针占用过的标的上，直到撤单复核完成后收缩为账本里仍未结清的标的（现状是降级当刻全部放开）。
5. 主线程超过 3 秒没把本地 L205 推给工作线程时，接针撤掉全部挂单、暂停挂新单，推送恢复后自动继续。
6. 不变：原生跨所和 Apyx 的报错文案与错误码、`oil` 关闭拦截、专用身份的全部行为、影子模式行为、配置格式、页面、库结构。

### 22.6 影响面（待改文件清单）

- `src/aster-wick/engine.ts`：新增依赖 `l205Claims`（`claim(symbols, reason, signal)`、`release(symbols)`、`localBlocked()`；最后一个返回最近一次收到的集合，或「过期／出错」），替换 `readLocalL205Blocked`。在 22.2 第 2 条列出的四个时刻加申请；`tick` 末尾计算「仍需持有」并释放；冷却恢复改为先申请、下一拍再切换。`busySymbols()` 语义不变。
- `src/aster-wick/quoter.ts`：新增「槽有任何活动」的标的列表（含 `inFlight`、`awaitingCancelTerminal`；`pendingCancel` 不计入，见 22.11）。
- `src/aster-wick/worker-protocol.ts`：22.3 的消息与校验；`WickWorkerData.binanceSource`；`ready` 附带 `forcedClaims`。
- `src/aster-wick/worker-main.ts`：原油身份建引擎时，接上经消息实现的 `l205Claims`；`l205Check` 使用 `readVenueBinanceL205` 与最近一次 `l205Local` 的并集。
- `src/service/aster-wick-thread.ts`：处理 `claim`/`release`；按 22.2 第 5 条定时推送 `l205Local`；转交 `forcedClaims`。
- `src/service/aster-wick.ts`：`usesWorker` 对原油身份放行；`claims` 的保存、裁决、崩溃冻结与收缩；工作线程原油身份下 `busySymbols`/`oilSwitchBlockers` 的取值；主线程引擎改用同步版 `l205Claims`。
- `src/aster-wick/store.ts`：只读账本读取增加「未结清的实盘标的」（如果现有 `crashLedgerBlockers` 用的读取给不出标的）。
- 测试：`test/aster-wick-claims.test.ts`（新增）、`test/aster-wick-thread.test.ts`、`test/aster-wick.test.ts`、`test/fixtures/wick-fake-engine.ts`（见 22.7、22.11）。`test/aster-wick-setup.test.ts` 实际不需要改。
- 文档：本节回填、`docs/live-results.md` 待实测项、`docs/reviews/` 审查记录。
- **明确不改**：`src/service/main.ts`（`checkExternalNativeConflict`、Apyx `peerBusySymbols`、`openAsterWick` 入参都沿用；编码时若发现必须改，就在配对下线发布后的 `main.ts` 上改）、`src/native-spread/*`、`src/apyx/*`、`src/service/oil.ts`、`aster-wick.sqlite` 与执行器库结构（零迁移）、`deploy/`、`web/`，以及对冲、平仓、撤改挂状态机。

### 22.7 测试计划（在 GitHub CI 上运行；本机只做 `pnpm check` 与构建）

- **同线程替身**（确定性地构造 22.4 的交错）：原生确认先于申请 → 申请被拒；申请先于原生确认 → 原生返回 409；规则启动与申请的两种顺序；Apyx 与申请的两种顺序；释放在途时原生被拒、处理后放行；释放后重新申请、被原生抢先而被拒；申请超时后补发释放、迟到答复被丢弃；`ready` 前原生返回 409、`ready` 后强制占用生效。
- **真实 `worker_threads` 夹具**：原油身份走工作线程；`workerData` 带原油凭据，`env` 只有代理键；`l205Local` 心跳停 3 秒后撤单停挂、恢复后继续；主线程裁决时读库抛错 → 整批拒绝。
- **释放条件**：报价槽正在发送（`order = null`、`inFlight`）时不释放；撤单等终态期间不释放；有持仓或未记账委托时不释放；回归 `pausing` 期间在途下单的空窗。
- **崩溃**：强制结束线程后 `claims` 冻结、原生被挡；撤单复核为零后收缩为账本未结清标的；复核失败时保持冻结；下一代 `ready` 后替换。
- **换绑**：oil → dedicated、dedicated → oil 期间原生跨所与 `oil` 关闭的拦截；`oilSwitchBlockers` 的明细来自镜像。
- **回归**：现有 `test/aster-wick*.test.ts`、`test/apyx-l205-hedger.test.ts`、原生跨所与模块开关测试不改断言即可通过；主线程模式（测试注入）走同步版接口，原有 L205 用例不变。
- 生产用的 `buildWickWorkerEngine` 依赖真实交易所，单测只验证入口能加载。上线后在 `live-results.md` 登记待实测项：原油身份对冲 `prepMs`/`roundTripMs` 的 p99 升级前后对比、申请往返耗时、崩溃撤单演练。

### 22.8 失败表现与回滚

- **回滚基线**：`v0.245.0`（`sudo bash install.sh --version v0.245.0`）。无库迁移、无部署改动、无配置变化。实盘回滚前在页面急停撤单，并结清在途持仓。
- **典型失败**：
  - 申请一直超时或被拒 → 选币池为空，接针不挂单（失败即阻断），页面「排除」列表给出原因；
  - `l205Local` 推送停止 → 撤单并停挂，主线程恢复后自动继续；
  - 工作线程崩溃 → 执行 18.5 的撤单与告警，`claims` 冻结，原生跨所在这些标的上被挡，直到复核后收缩或下一代冷启动；
  - 主线程裁决逻辑本身有缺陷 → 最坏情况与 22.1 描述的跨线程空窗相同，即同账户同合约两边同时下单。所以 22.7 的交错测试是合并门槛，首轮独立审查按 R3 高深度档进行（唯一写者与资金边界）。

### 22.9 本期不做

- 手动调平纳入接针裁决（R10，见拍板点 3）。
- 原油、海力士、金油任务查接针占用（靠专用合约硬黑名单，现状不变）。
- 用户直接在交易所下单的同步互斥（与现状相同，只在选币轮发现）。
- 工作线程崩溃后自动重启、拆成独立服务（同 18.8）。

### 22.10 拍板点（2026-12-09 用户确认：四项均按推荐执行）

1. **崩溃或降级后，占用何时放开**：推荐 B「撤单复核为零后，收缩为账本里仍未结清的标的」。保守的 A 是「整份占用冻结到下一代冷启动」，代价是用户不重启接针时，原生跨所会一直被挡在原选币池约 35 个标的上。
2. **每拍本地 L205 怎么取**：推荐「主线程每 250 ms 推送，超过 3 秒没收到就撤单停挂」。备选「每拍向主线程请求并等待」，更接近现在的逐拍同步，但主线程卡顿会拖慢挂单节拍（两种做法下对冲路径都不受影响）。
3. **手动调平是否纳入接针裁决**：推荐本期不改，单独登记。它是现状就有的绕过路径；如果纳入，接针运行时就无法对选币池里的标的做调平。若要纳入，就在 `checkPairOwnership` 中对 `plan.rebalance` 也调用接针检查，这属于原生跨所的行为变化。
4. **是否保留「原油身份留在主线程」的运行开关**：推荐不保留，出问题按 22.8 回滚版本。保留开关意味着生产上要长期维护两条路径的验证。

### 22.11 实际做法（回填）

- **引擎侧接口**（`src/aster-wick/claims.ts`）：`WickL205Claims` 有 `claim`、`release`、`localBlocked` 三个方法，替换原来的 `readLocalL205Blocked`。只有原油身份的引擎带它；专用身份不带，行为不变。
- **引擎**（`src/aster-wick/engine.ts`）：
  - 引擎记一份 `grantedClaims`，即它认为已获准的标的。申请经一条串行链发出，同一时刻只有一笔在途，答复前不释放任何标的。
  - 四个申请时刻：
    - `refreshUniverse`：扫描返回后、装入前申请，限实盘运行中，或调用方显式给出原因（启动）。
    - `start('live')`：扫描后对当时的 `universe.active` 再申请一次。扫描可能因已有扫描在途被跳过，或失败后沿用旧选币池。
    - 冷启动自动恢复实盘：置 `running` 之前申请。此时选币池通常为空，首轮扫描再申请。
    - 连亏冷却到期：`cooldownResumeClaimed`。首拍只发申请并保持 `paused`，答复后，同一生命周期代的下一拍才置 `running`。
  - 被拒的标的移出 `universe.active`，记入 `excluded`，类别 `l205`，原因用主线程文案。
  - **挂单门槛**（比方案多加的一层）：实盘每拍把选币池里未获准的标的并入 `blockedSymbols`，因此报价器只会在已获准的标的上挂单。这些标的在运行中每 5 秒最多补申请一次。即使释放与使用之间出现交错，也不会在未获准的标的上挂单。
  - **释放**：每拍结束时调用 `releaseUnneededClaims`。仍需持有的标的为：实盘运行中的选币池、等待冷却恢复的选币池、`quoter.activeSlotSymbols()` 中任何槽有活动的标的（有挂单、`inFlight`、等待撤单终态），以及账本里的实盘持仓、待人工核对仓位、未记账委托、未终结实盘委托和 `inflight`/`unknown` 实盘对冲。申请在途、生命周期命令执行中、存储已关闭时都不释放。
  - `busySymbols()` 在实盘模式下改用 `activeSlotSymbols()`，补上 `pausing` 期间下单仍在途的空窗。
  - `activeSlotSymbols()` 不计 `pendingCancel`（首轮审查 P1）：这个标记只会和 `inFlight` 或 `order` 一起置上，单独计入没有增量；而 `cancelAll` 置上后，撤单终态时并不复位它，计入会让暂停、停止、急停、断流或推送过期撤单后的标的永远不释放。`hasUnsettledLiveSlots()` 计入它是 v0.245.0 以前就有的口径（只影响保证金校准跳过本轮），本期不动，另行登记。
  - 每拍的本地 L205 改读 `localBlocked()`。读数过期或出错时撤掉全部挂单、本拍不挂单，日志只在状态切换时记一次。
  - `adoptForcedClaims()` 在冷启动结束、通知主线程 `ready` 之前调用，返回账本未结清标的与有活动的槽所在的标的，并记为已获准。
- **主线程裁决**（`src/service/aster-wick-claims.ts` 的 `WickClaimArbiter`，每个管理器一个，只服务原油身份）：
  - `decide`：同步读 `readLocalBinanceL205(执行器库, 原油账户键)`，并上 Apyx 的 `busySymbols()`。命中就拒绝，否则立即持有。读库抛错时整批拒绝。
  - `ready(forced)`：新一代持有的标的整体替换为「冷启动期间获准的标的 + 强制占用」，强制占用与本地 L205 有交集时只告警。
  - `shrinkTo`：收缩为账本未结清的标的，由 `openWickLedgerReader().unsettledLiveSymbols()` 只读给出，读不了就保持冻结。
  - `localSnapshot`：给每次推送用。占用与本地 L205 有交集时记日志，并对每个标的发一次飞书告警。
- **线程桥**（`src/service/aster-wick-thread.ts`）：
  - 处理 `claim`、`release`。答复发出后立即推一次 `l205Local`。
  - 每 250 ms 读一次本地 L205，有变化就推，没变化时每秒发一次心跳。推送内容是 `[合约, 原因]` 对，不只是方案表里的合约名，工作线程选币时直接用这些原因。
  - 处理 `ready` 时，在同一段同步代码里依次完成：裁决方接收强制占用，然后执行管理器的 `onReady`（写最近账户、开放写入路由、`stage = 'ready'`）。原来 `ready.then` 的异步置位改到这里。
- **工作线程**（`src/aster-wick/worker-main.ts`）：
  - `WorkerClaimsClient` 负责 5 秒申请超时：超时后按全部被拒处理，并立即补发 `release`。迟到的答复按编号丢弃。停止时，在途的申请按被拒处理并释放。
  - 本地 L205 读数超过 3 秒没有更新就视为过期，乱序到达的旧推送忽略。
  - `workerData` 新增 `binanceSource`，原油凭据只经 `workerData` 传入。
  - 原油身份的选币 `l205Check` 是 `readVenueBinanceL205` 与最近一次推送的并集；推送过期时选币失败，按现有的 15 秒退避重试。
- **管理器**（`src/service/aster-wick.ts`）：
  - `usesWorker` 对两种身份都放行，只有测试的 `engineThread: 'main'` 或注入对象时留在主线程。主线程模式的原油引擎接同一个裁决方，申请同步答复。
  - `busySymbols()` 在原油身份下（含 `pendingUsesOil`）是镜像或主线程引擎的集合，并上裁决方持有的标的。
  - `oilSwitchBlockers()` 的明细改为与 `busy()` 同源。
  - 受控退出（退出码 0 或 3）后立即按账本收缩。退出码 3 也属于已排空：方案写的是冻结，但退出码 3 之后不会有崩溃处置，也不会自动起下一代，冻结会一直挡到下次重启，所以改为与退出码 0 一样收缩。
  - 崩溃时 `cancelAccountOrders` 返回 `clean`，只有复核列表为空才收缩；复核失败或仍有挂单时保持冻结。
  - 启动专用身份那一代时清空裁决方；页面移除凭据成功后也清空。
- **原油凭据会不会运行中更换**（22.2 第 9 条的核实）：原油凭据从 `secrets.json` 的 `exchanges.binance` 在服务启动时读入。「从工作台导入」写入密钥会改配置并重启服务（`docs/module-import.md` 第 4 条），所以运行中不会更换，不需要额外换代。
- **测试**：
  - `test/aster-wick-claims.test.ts`：裁决方与 22.4 交错，即 R1、R2、R4、R6/R7、读库失败、R12 强制占用（下一代 `ready` 整体替换冻结的旧占用）与告警、崩溃收缩；工作线程客户端的串行、超时补释放并按序回放、停止、过期与乱序；新消息的格式校验。
  - `test/aster-wick-thread.test.ts` 新增 6 项，用的是同线程替身（`runWickWorker` 在本线程运行，消息经结构化克隆），不是真实 `worker_threads`：原油身份走工作线程且凭据只在 `workerData`、就绪前 409、强制占用、申请拒绝释放与推送；读库失败整批拒绝并随推送送达；崩溃冻结后按复核结果收缩或保持；运行失败（退出码 3）后收缩；独立与原油互相换绑；线程桥的变化即推、心跳重发、答复后补推与退出停推。
  - `test/aster-wick.test.ts` 新增 8 项：释放条件与 `pausing` 空窗、账本各类未结项（实盘持仓、待人工核对、待记账成交、在途对冲）挡住释放、强制占用与运行选币池保持、只在获准标的挂单与补申请、推送过期撤单停挂、冷却恢复先申请后切换、实盘启动按 `start` 申请且重启自动恢复后按 `scan` 申请、扫描申请期间读代际变化不采用该轮结果；以及报价器 `cancelAll` 撤单终态后不再计入占用（P1 回归）。
  - 测试里的同步判定（`nativeCheck`）照抄 `src/service/main.ts` 的 `checkExternalNativeConflict` 接针部分，两处改动时要一起改。
  - **未覆盖、留待实测**：真实 `worker_threads` 下的原油身份（生产 `buildWickWorkerEngine` 依赖真实交易所）、推送心跳停 3 秒的真实时序、主线程 250 ms 读库的耗时。

---

## 23. Aster 流动性底线、成本收益比平仓与影子按量撮合（R3，回滚基线 `v0.247.0`）

### 23.1 背景与问题复盘

2026-12-09 23:54–23:55 线上影子观测出现两笔非必要亏损：
1. `ZKUSDT`（`-$9.22`，持仓整 20 分，`+74.9 → +125.1 bps`）：Aster 24h 成交额仅约 `$6.4` 万（近 6h 60/74 根 5 分钟 K 线零成交），却因仅按 Binance 深度分档被评为 A 档 `$1,500`；入场由 Aster 单笔 `$5.60` 成交触发影子全额 `$1,500` 成交；入场 54 秒后 Aster 成交价即回归至 `+13.3 bps`，但平仓回归只盯空荡的 `astAsk`（`+100–125 bps`），方案 A 买单从未触发，满 20 分钟后 `hardTimeout` 强切双边 IOC 按 `+125.1 bps` 割肉。
2. `BABYUSDT`（`-$8.47`，持仓 17 分 3 秒，`+80.8 → +211.3 bps`）：Aster 24h 成交额仅约 `$9.9` 万（44/74 根 5m 零成交、卖一 50 bps 深度 `$481`、点差 `54.5 bps`、卖二后断档 `+210 bps`），却被评为 B 档 `$600`；`23:55:00` 结算前 5 分钟为省约 `6.2 bps`（`$0.37`）资金费触发 `fundingExit` 强切双边 IOC，扫穿 `+211.3 bps` 真空卖一，损失为资金费的 23 倍。

### 23.2 R3 变更前对齐

- **要改变的用户可见行为**：
  1. **选币与挂单加 Aster 流动性硬底线、Aster 侧分档封顶及实时点差保护**：
     - 选币门槛提高默认 `minAsterVol24hUsd`（`$50,000 → $200,000`，兼容旧库保留既有值），新增可配置项 `minAsterDepth50BpsUsd`（默认 `$1,200`，范围 `[200, 500_000]`）、`maxAsterSpreadBps`（默认 `35` bps，范围 `[5, 300]`）与 `minAsterTrades24h`（默认 `300`，范围 `[0, 100_000]`）；
     - 深度探测后除 Binance 档位判定外，再按 Aster 24h 成交额、50 bps 深度与点差对 A/B 档向下封顶降档（A 档需 Aster 24h `>= max(minAsterVol24hUsd, 500k)`、深度 `>= max(minAsterDepth50BpsUsd, tierA.notionalUsd * 3)`、点差 `<= min(maxAsterSpreadBps, 20)`；B 档对应 `200k` / `tierB.notionalUsd * 3` / `30` bps），并修正评分公式避免最薄僵尸盘口居首；
     - 挂单期读 Aster 公开 WS 实时点差：超 `max(maxAsterSpreadBps * 1.5, 50)` bps 急撤在挂单，超 `maxAsterSpreadBps` 暂停新挂；单笔挂单名义额按 `entry.asterDepth50BpsUsd * 0.4` 封顶。
  2. **资金费强平改按成本收益比判定**：
     - 结算前 `preFundingCloseMin` 窗口内，净付资金费 `fundingCostBps = netRate * 100 >= 5` 时不再直接置 `forcedIoc = true`；
     - `maker_first` 下在 `makerExitSpreadBps <= max(targetExitSpreadBps, fundingCostBps * 0.8)` 时先被动挂 Maker 平仓；仅当 `fundingCostBps > iocExtraCostBps * 1.2`（其中 `iocExtraCostBps = max(0, takerExitSpreadBps - max(0, exitTargetBps)) + 4`）、盘口点差健康（`<= max(maxAsterSpreadBps, 40)`）且处于 `bilateral_ioc` 或距结算 `<= 60s` 时，才允许升级双边 IOC。
  3. **回归口径、分级超时退场与影子 Maker 平仓**：
     - 拆分 `takerExitSpreadBps` 与 `makerExitSpreadBps`；`maker_first` 下任一口径达到 `targetExitSpreadBps` 即触发方案 A `GTX` Maker 平仓，并通过 `computeMakerUnwindPrice` 施加价格护栏（严格 Post-Only，宽点差时在护栏内向 Binance 公允价靠拢而不追坏价）；
     - 超时退场分 3 阶段：未满 `maxHoldMinutes` 时 `makerUnwindTimeoutSec` 仅在盘口健康且吃单不亏时降级 IOC；满 `maxHoldMinutes` 先进入 `makerUnwindTimeoutSec` 积极 Maker 宽限期；宽限期满后盘口健康且吃单价差在上限内才转 IOC，极端真空盘口发 `fault` 告警并继续积极 Maker 扩展窗口（默认 `max(makerUnwindTimeoutSec * 3, 300)` 秒），扩展期满仍未成则**实盘撤单转 `attention` + `halted`**（避免真空裸市价爆损）、**影子按当前 BBO 收口**；**人工强平（`forced=true`）始终绕过全部盘口保护立即可用**；
     - 影子模式在 Maker 阶段改为真实落库虚拟 `GTX` 平仓单（不再按 `astAsk`/`astBid` 瞬时吃单割肉），由 `AsterPublicFeed` `@aggTrade`/`@bookTicker`（及 REST 深度兜底）按对手成交量触发 Maker 成交与 Binance 影子平仓，重启或切 IOC 时原子撤清未终结虚拟平仓单。
  4. **影子撮合受对手成交量约束**：
     - `@aggTrade`、`@bookTicker` 与 REST 深度兜底统一传入真实对手可用量，按 `commonQtyStep` 截断部分成交并过滤低于 `minQty` / `minNotional`（兜底 `$5`）的灰尘成交；修复影子终态防回退与撤单合并 DB 最新快照，保证 `wick_orders` / `wick_hedges` / `wick_positions` / `pnl.ts` / `order-detail.ts` 零缺口。
- **影响面**：
  - `src/aster-wick/types.ts`、`src/aster-wick/scanner.ts`、`src/aster-wick/quoter.ts`、`src/aster-wick/unwinder.ts`、`src/aster-wick/hedger.ts`、`src/aster-wick/engine.ts`、`web/src/aster-wick-form.ts`、`docs/aster-wick.md`、`test/aster-wick.test.ts`、`test/aster-wick-feeds.test.ts`、`test/aster-wick-orders.test.ts`、`test/aster-wick-recording.test.ts`。
  - **明确不改**：`aster-wick.sqlite` 与 `aster-wick-recording.sqlite` 表结构（`PRAGMA user_version = 1` 不变）、`src/aster-wick/store.ts`、`src/aster-wick/order-detail.ts`、`src/aster-wick/pnl.ts`、`src/aster-wick/http.ts`、`src/aster-wick/worker-protocol.ts`、`web/src/AsterWickPage.tsx`、`deploy/*`。
- **失败表现与回滚方案**：
  - **回滚基线**：`v0.247.0`（`sudo bash install.sh --version v0.247.0`）。无数据库迁移，`v0.247.0` 的 `normalizeWickConfig` 自动忽略新增的 3 个配置键；实盘回滚前须急停全撤并结清双所在途持仓。
  - **典型失败降级**：Aster 公开 WS 缺失时，挂单点差守卫不误杀，平仓回退 1Hz 节流 REST `depth(5)`；极端真空盘口下实盘不会无脑市价扫穿，扩展积极 Maker 期满自动撤单并 `escalateAttention` + 飞书告警交人工核对，人工一键强平始终畅通；影子模式重启遇到残留未终结虚拟平仓单自动标 `canceled` 不阻塞后续结清。
- **本期明确不做与待实测项**：
  - 明确不做：不在 `AsterWickPage.tsx` 新增 3 个流动性参数输入框（表单通过 `...base` 无损透传，仍支持 `/api/aster-wick/config` 调整，并将「均衡扩容」预设的 `minAsterVol24hUsd` 同步更新为 `200000`）。
  - 尚未在线上实测：新流动性门槛在真实线上 Aster 全市场下的入选币种数与接针频次、方案 A 宽点差靠拢定价在真实 Aster 盘口上的 Maker 成交率，以及真空超时保护的线上表现，须升级后观察影子观测与录制数据核对。

### 23.3 实际落地细节与测试覆盖

- **选币与挂单保护**（`src/aster-wick/types.ts`、`scanner.ts`、`quoter.ts`、`web/src/aster-wick-form.ts`）：
  - `WickConfig` 新增 `minAsterDepth50BpsUsd`（默认 `1200`）、`maxAsterSpreadBps`（默认 `35`）、`minAsterTrades24h`（默认 `300`），并将默认 `minAsterVol24hUsd` 与前端「均衡扩容」预设同步升至 `200000`。
  - `scanner.ts` 的 `computeDepthMetrics` 增算 `spreadBps`，24h 成交笔数过滤受白名单豁免，深度/点差硬过滤连白名单一并拦截；深度探测后按 Aster 侧 24h 成交额/50bps 深度/点差对 A/B 档向下封顶降档，并改写 `score` 避免最薄僵尸盘口排在最前。
  - `quoter.ts` 的 `reconcileAll` 在读取实时 Aster WS BBO 时执行两档点差保护（超 `max(maxAsterSpreadBps * 1.5, 50)` bps 急撤，超 `maxAsterSpreadBps` 暂停新挂），并将单笔挂单名义额按 `entry.asterDepth50BpsUsd * 0.4` 封顶。
- **平仓口径、资金费成本收益比与分级超时**（`src/aster-wick/unwinder.ts`、`engine.ts`）：
  - 导出 `computeMakerUnwindPrice`，统一实盘与影子 Maker 平仓定价护栏（绝不突破 `allowedMakerSpreadBps`，保持 Post-Only，宽点差且滞后 Binance 超 25 bps 时向公允价靠拢，积极模式识别本方已独居买一/卖一或超前滞后 BBO 时不再自我竞价，仅在首次入场或对手加入同档时前移 1 tick）。
  - 资金费窗口内仅当 `makerExitSpreadBps <= max(targetExitSpreadBps, fundingCostBps * 0.8)` 触发被动 Maker 避险；仅当 `iocBookHealthy` 且 `fundingCostBps > iocExtraCostBps * 1.2`（`bilateral_ioc` 或距结算 `<= 60s`）才升级 IOC；未满 `maxHoldMinutes` 的 `maker_timeout_ioc` 要求同时满足 `reverted` 且 `takerExitSpreadBps <= targetExitSpreadBps + 10`，绝不绕过资金费成本收益比门禁。
  - 超时按三阶段收敛：`hardTimeout` 触发时将宽限期起点锚定为实际开始挂主动 Maker 的 `at`，避免重启后直接跳过宽限期；宽限期满后若盘口健康且 Taker 价差在 `maxTimeoutIocSpreadBps` 内才升级 IOC，否则发一次 `fault` 告警进入 `max(makerUnwindTimeoutSec * 3, 300)` 秒扩展积极 Maker 窗口，期满后实盘撤单转 `attention`，影子按 `vacuum_timeout_close` 收口；人工 `forceUnwind` 始终绕过盘口守卫。
  - 影子模式 `maker_first` 落地真实虚拟 `GTX` 平仓单（经 `engine.ts` 接入 `asterFeed` `@aggTrade` / `@bookTicker` 与 REST 深度兜底），`executeShadowIoc` 与 `cancelMakerOrder` 均经 `reportQueues` 串行防止并发双平，影子灰尘收口门槛按 `min(15, openNotionalUsd * 0.1)` 比例封顶避免小额部分建仓被半仓静默截断，自动收口时将部分成交虚拟平仓单标为 `canceled` 以满足 `checkAndFinalizeClosed` 与 `order-detail` 零缺口校验。
- **影子按量撮合与对账一致**（`src/aster-wick/quoter.ts`、`hedger.ts`）：
  - `@aggTrade`、`@bookTicker` 与 `pollShadowAndBasis` 统一传入真实对手可用量，按 `commonQtyStep` 向下取整部分成交并过滤 `< minQty` / `< max(minNotional, $5)` 灰尘成交；修复 `mergeOrderMonotonic` 防影子同毫秒回调重开终态，撤单合并 DB 最新快照，并将影子对冲 `remoteId` 绑定为 `shadow-${clientOrderId}`。
- **测试覆盖**：
  - `test/aster-wick-feeds.test.ts` 新增 4 组综合用例（覆盖选币流动性硬底线/降档/评分/Quoter 宽点差急撤与深度封顶、BABYUSDT 6.2 bps vs +211 bps 拒扫与高资金费升级、分口径回归/`computeMakerUnwindPrice`/三级超时真空保护/人工强平绕过/影子 Maker 完整生命周期与 `order-detail` 对账、影子按量撮合/灰尘过滤/同毫秒撤单终态保真与双腿对账）。
  - 同步更新 5 处既有测试夹具；`pnpm check`、`pnpm build:web` 及 `test/aster-wick*.test.ts`（`aster-wick.test.ts` 66/66、`aster-wick-feeds.test.ts` 17/17、`aster-wick-orders.test.ts` + `aster-wick-recording.test.ts` 20/20）全部通过。

