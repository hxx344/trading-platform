# CEX 接针（`cex-wick`，Gate + Bitget 双所并行接针 / Binance 对冲）

> **归档说明（2026-12-18）**：CEX 接针（`cex-wick`）模块已于 `v0.326.0` 彻底下线并从运行时、前端与接口移除（回滚基线 `v0.325.0`）。旧服务器 `config.json` 中的 `cexWick`、`disabledModules` 中的 `cexWick`/`cex-wick`、`secrets.json` 中的 `cexWickGate`/`cexWickBitget`/`cexWickBinance` 以及数据目录中的 `cex-wick*.sqlite`、`cex-wick-credentials.json`、`cex-wick-account.json` 均宽容保留不阻断升级；如需核对旧账本或紧急恢复可回退至 `v0.325.0`。本文仅作历史归档与回滚依据保留。

## 2026-12-18 常驻 Worker 等待与内存（R3）

- **目标**　执行器长时间运行时，每代接针 Worker 只保留一次退出订阅。照常每秒续约，退出、换代和停机都能立即结束等待。
- **范围**　仅改 `src/service/cex-wick.ts` 的常驻等待和 `test/cex-wick-thread.test.ts` 的隔离验证。同批优化的行情与执行器只读历史索引见 [运行指标](../observability.md)，不向 Worker 传递新数据。
- **失败与回滚**　验证无心跳返回时崩溃、停机以及正常换代。异常退出仍须核对挂单与占用，等到本代退出和清理完成才释放锁。若唤醒、续约或清理异常，按既有停机流程排空并核对在途状态，回退 `v0.319.0`，无需迁移数据。
- **边界**　不调整 Worker 数量、堆限制、报价链路、心跳周期、强退期限、账户隔离、下单和撤单对冲逻辑。

> 状态：**已下线归档**
> 等级：**R3 高风险**（跨所实盘 GTX 挂单/改单/撤单与市价对冲、双所凭据与账号复用 L205 隔离、新独立 SQLite 账本与录制库、旧 `aster-wick` 整模块下线及配置兼容）
> 回滚基线：`v0.258.2`（发布前以 `main` 最新正式标签核对为准；回滚命令 `sudo bash install.sh --version v0.258.2`）
> 前身归档：[docs/archive/aster-wick.md](aster-wick.md)（已于 `v0.259.0` 归档）

---

## 1. 背景与已定边界（2026-12-11 用户确认）

2026-12-10 对过去 72 小时全市场 405 个重合合约和 6 家主流交易所的实测表明：Aster 单所流动性太浅（活跃池仅 78 个 `>= $200k`，单针成交额中位数仅 `$1,277`，真实日收益上限约 `$15–$25/天`），而 Bitget 与 Gate 的可对冲山寨池分别是 Aster 的 4.7 倍与 3.0 倍、60 bps 插针单分钟成交额中位数达 `$50k–$83k`。同时历史逐笔回放暴露了旧影子模式的两处失真（无成交 `bookTicker` 虚空成交、对冲零延迟读取滞后 Binance 缓存把逆向选择算成盈利）。

用户明确决定将接针模块全面从 Aster 切换到 **Gate + Bitget**，四项关键边界已锁定：

1. **替换范围**：仅替换接针模块；全平台其他模块（资产账本 `src/asset/`、原生跨所价差 `native-spread`、行情监控等）对 Aster 的能力与基础设施（`src/live/aster*.ts`、`src/aster/*`）保持不变。
2. **账号与凭据来源**：Gate 与 Bitget 各自支持**独立专用密钥**或**复用平台已有账号（加 L205 同账号防冲突隔离）**；Binance 对冲腿继续支持复用 `oil` 或独立 `dedicated`。
3. **运行与风控模式**：Gate 与 Bitget **双所同时并行接针、统一对冲同一个 Binance 账户**，并支持按所独立开关与单所风控预算 + 全局总敞口/日亏上限。
4. **模块标识与清理**：启用彻底新模块名 **`cex-wick`（「CEX 接针」）**，直接删除旧 `aster-wick` 的源码、配置项、路由、页面、测试与开发脚本；对线上已有旧配置和旧数据文件做宽容忽略与零破坏保护，确保平滑升级与无损回滚。

---

## 2. R3 四项声明（行为、影响面、失败与回滚、不做事项）

### 2.1 用户可见行为变化

1. **新入口与导航**：侧栏「交易中心」移除「Aster 接针」（`#/aster-wick`），新增「CEX 接针」（`#/cex-wick`，子页签 `universe`/`settings`/`history`）；API 统一迁移至 `/api/cex-wick/*`；飞书告警组从「Aster 接针」改为「CEX 接针」（`cex-wick-fault`、`cex-wick-progress`）；交易请求域改为 `cex-wick`；只读令牌白名单改为 `/api/cex-wick/(telemetry|history)`；AI 每日汇报采集对应切换为 `cex-wick`。
2. **双所并行与独立控制**：
   - 支持同时配置 Gate 与 Bitget，或只配其中一家运行；
   - 页面提供「Gate 开关」「Bitget 开关」以及各自独立的保证金预算、单所最大名义敞口、单所最大挂单币数、费率与三档参数；
   - 两家交易所的扫描池、实时盘口/成交流、挂单网、平仓机相互故障隔离（单所 WS 断流或限频降级不影响另一所正常接针与平仓）。
3. **凭据与复用模式**：
   - **Bitget**：可在向导中一键选择「复用平台已有 Bitget 账户（`<data>/bitget-account.json`）」或录入独立专用密钥（强制校验 UID ≠ 平台 Bitget 账户）；复用时接入主线程 L205 裁决器，与 `native-spread` 双向互斥同标的，并在 `bitgetAccount.beforeChange` 阻止有活跃接针仓位/挂单时更换或移除账户。
   - **Gate**：支持录入独立专用密钥（`<data>/cex-wick-credentials.json`），并预留 `platform` 复用接口（待平台未来新增 Gate 执行账户时直接复用同套 L205 框架）；远端 L205 扫描自动排除账户内非 `t-cw*` 挂单与外部持仓。
   - **Binance**：继续支持复用 `oil`（主线程 L205 裁决）或独立 `dedicated`（独立密钥 + 主机账户锁）。
4. **影子模式真实度修复（Day 1 内置）**：
   - 影子接针与影子 Maker 平仓**唯一由公开真实逐笔成交**（Gate `futures.trades` / Bitget `trade`）按方向性穿价与实际成交量触发，彻底移除 `@bookTicker` 无成交触发；
   - 影子对冲新增 `shadowHedgeDelayMs`（默认 `75ms`）模拟真实往返延迟，延迟结束后取新到达的 Binance 实时盘口再加 `shadowHedgeSlipBps`（默认 `2 bps`）结算，并记录 `triggerBinMid`、`postDelayBinMid` 与 `adverseSelectionBps`；
   - 手续费口径补齐接针腿开仓 Maker 费 + 平仓（Maker/Taker）费（默认 VIP0：Gate/Bitget Maker `0.02%`，Taker Gate `0.05%` / Bitget `0.06%`，可按 VIP 等级配置）。
5. **默认参数按历史实测校准**：
   - 默认 `minVol24hUsd: 50_000`（不再因 `$200k` 误杀主力中小型插针币），保留盘口深度与点差底线防空盘；
   - 默认三档距离 `tierA: 70 bps / $1,000`、`tierB: 80 bps / $600`、`tierC: 100 bps / $350`（规避 10–50 bps 负期望区与 `$1,500` 极端脱锚尾部风险）。

### 2.2 完整影响面与待改文件清单

> 不动：`src/aster/*`、`src/live/aster*.ts`（仅改 3 处过时注释）、`src/asset/*`、`deploy/install.sh`、`deploy/component-digests.mjs`（自动通过 `main.ts` 依赖图将 `src/cex-wick/*` 归入 `executor` 指纹）、`scripts/test.ts`（自动 `globSync` 发现）。

| 类别 | 动作 | 文件清单 |
| --- | --- | --- |
| 后端核心（删除） | 整目录删除（22 个） | `src/aster-wick/{account,aster-feed,binance-feed,claims,engine,hedger,http,module,order-detail,pnl,quoter,recorder,recording-codec,recording-store,recording-worker,scanner,setup,store,types,unwinder,worker-main,worker-protocol}.ts` |
| 后端核心（新建） | 双所适配层（9 个） | `src/cex-wick/venues/{types,gate-rest,gate-feed,gate-private,gate-adapter,bitget-rest,bitget-feed,bitget-private,bitget-adapter}.ts` |
| 后端核心（新建） | 策略引擎与存储（21 个） | `src/cex-wick/{types,store,account,setup,pnl,claims,binance-feed,scanner,quoter,hedger,unwinder,engine,order-detail,recorder,recording-codec,recording-store,recording-worker,worker-protocol,worker-main,http,module}.ts` |
| 服务装配（替换） | 删旧建新（4 → 4） | `src/service/aster-wick{,-config,-thread,-claims}.ts` → `src/service/cex-wick{,-config,-thread,-claims}.ts` |
| 服务装配（修改） | 原地改造（16 个） | `src/service/{module-config,config,executor-modules,main,feishu-alerts,independent-trade-requests,daily-report-wiring,rollback-rules,rollback-preview}.ts`、`src/{trade-request,shell-view,http,read-view}.ts`、`src/daily-report/collector.ts`、`src/native-spread/execution-module.ts`、`src/apyx/{l205-coordinator,exec-engine,flash-loop-engine}.ts`（注释同步） |
| 前端（替换与修改） | 删 3 建 3 + 改 6 | 删 `web/src/{AsterWickPage,AsterWickSetup}.tsx`、`web/src/aster-wick-form.ts` → 建 `web/src/{CexWickPage,CexWickSetup}.tsx`、`web/src/cex-wick-form.ts`；改 `web/src/{App,route-parse,workspace-nav,domain-trade-requests,styles}.{ts,tsx,css}`、`web/test/domain-trade-requests.test.mjs` |
| 开发脚本与测试 | 删旧建新 + 更新基线 | `scripts/dev-aster-wick.ts` → `scripts/dev-cex-wick.ts`；`scripts/test-durations.json`；删 `test/aster-wick*.test.ts` 与旧 fixture → 建 `test/cex-wick{,-venues,-feeds,-orders,-recording,-setup,-claims,-thread}.test.ts`；更新 **`test/architecture.test.ts`（Worker 入口白名单）** 及 12 个跨模块测试（`apyx`/`config-retired-pairs`/`daily-report-collector`/`feishu-alerts`/`module-routes`/`module-switch`/`monitor`/`read-token`/`read-view`/`rollback-preview`/`service`/`web`/`workspace-nav`） |
| 文档 | 归档 + 新建 + 同步 | `docs/aster-wick.md` → `docs/archive/aster-wick.md`；完善 `docs/cex-wick.md`；更新 `AGENTS.md`、`README.md`、`docs/frontend.md`、`docs/feishu-alerts.md`、`docs/live-results.md` |

### 2.3 失败情形、升级兼容与回滚

| 情形 | 后果与处理 |
| --- | --- |
| 旧服务器 `config.json` 残留 `asterWick` 或 `disabledModules` 含 `asterWick`/`aster-wick`、`secrets.json` 残留 `asterWickBinance` | **宽容接受并静默忽略**（同 `ondo`/`pairs` 规则），不阻断启动，也不再每次打印历史下线提示 |
| 数据目录残留 `aster-wick.sqlite` / `aster-wick-recording.sqlite` / `aster-wick-credentials.json` | 新版本不修改、不删除；启动时对 `aster-wick.sqlite` 做一次只读检查，若存在未平实盘持仓/未结对冲则推告警提醒人工结清，不阻塞 `cex-wick` 启动 |
| Gate 与 Bitget 同时持有同一 `symbol` 对冲到同一 Binance 账户 | `WickHedger` 按 `symbol` 单飞串行对冲并按 `positionId` 记账；Binance 远端 L205 外部持仓核对时汇总两所活跃实盘仓位的净对冲量，防止互判为“未知外部持仓” |
| Bitget 复用平台账户时原生跨所与接针冲突，或尝试更换/移除平台 Bitget 账户 | 主线程 L205 裁决器按 `(venue, accountId, symbol)` 互斥；`checkExternalNativeConflict` 拦截冲突；`bitgetAccount.beforeChange` 在 `cex-wick` 有活跃挂单/持仓/未核实时返回 409 拒绝变更 |
| 单所（如 Gate）WS 断流、429 限频或账号鉴权失效 | 仅降级/暂停该单所接针并撤该所挂单，另一所（Bitget）不受影响；若 Binance 对冲腿异常或全局日亏触发，则双所同时冻结新开并按原安全状态机处理 |
| 浏览器缓存了旧 `#/aster-wick` 路由或旧 `aster-wick` 交易请求回执 | `#/aster-wick` 回落至默认页 `#/status`；`domain-trade-requests` 安全丢弃未知域回执不报错 |

**回滚步骤**（回滚到 `v0.258.2`）：
1. 在 `#/cex-wick` 执行「急停全撤」并结清 Gate / Bitget / Binance 全部实盘挂单与持仓；
2. 若在 `config.json` 手工配置了 `cexWick` 托管块（以及 `secrets.json` 的 `cexWick*`），先删除对应块（旧版不认识 `cexWick` 会导致 `--check-config` 失败；`rollback-rules.ts` 同步加入前置阻断提示）；
3. 执行 `sudo bash install.sh --version v0.258.2`。原 `executor-live.sqlite` 结构未变，`aster-wick*` 文件完整保留，`cex-wick*` 新文件会被旧版自动忽略。

### 2.4 本次不做、单独登记的事项

- 不新建全平台级 `<data>/gate-account.json`（目前平台尚无其他 Gate 合约执行模块）；`cex-wick` 预留 `gate.source = 'platform'` 扩展位，当前默认走 `dedicated` 专用密钥。
- 不做双边 Maker 做市改造（10–35 bps 高频价差属于另一套库存做市模型，不在本模块范围）。
- 不清理服务器磁盘上历史遗留的 `aster-wick*.sqlite` 与 `aster-wick-credentials.json`（保留供回滚或人工手动清理）。

---

## 3. 核心架构设计

### 3.1 `CatchVenueAdapter` 统一适配层

`Scanner` / `Quoter` / `Unwinder` / `Engine` 全部面向 `CatchVenueAdapter` 接口，屏蔽双所协议差异：

- **统一数据口径**：策略层一律使用规范符号 `BASEUSDT`、**基币数量（base qty）** 与 USDT 价格；所有挂单/仓位/盘口缓存键统一为 `(venue, symbol)`（字符串键 `gate:WIFUSDT` / `bitget:WIFUSDT`）。
- **订单号规范**：
  - Gate：`t-cwc<ts36><rand>`（接针）、`t-cwu<ts36><rand>`（平仓），满足 Gate APIv4 `text` 须以 `t-` 开头且 `<= 28` 字节。
  - Bitget：`cwc<ts36><rand>`（接针）、`cwu<ts36><rand>`（平仓），纯字母数字 `<= 32` 字符，与原生跨所 `pa1*` 严格隔离。
  - Binance 对冲：`cwh<ts36><rand>`（开仓对冲）、`cwx<ts36><rand>`（平仓对冲）。
- **Gate 适配器（新建，复用 `src/vendor/gate.mjs` 签名）**：
  - 符号与张数：`BASEUSDT ↔ BASE_USDT`；下单 `size = ±round(baseQty / quanto_multiplier)`（正数买、负数卖）；向规则层暴露 `qtyStep = quanto_multiplier`、`minQty = order_size_min * quanto_multiplier`；
  - 下单：`tif: 'poc'`（GTX Post-Only）、`tif: 'ioc'`、`reduce_only: true`；支持 `PUT /futures/usdt/orders/{id}` 改单、`batch_orders` 批量；
  - 账户预检：`GET /api/v4/futures/usdt/accounts` 提取 `user` UID、要求单向持仓 `in_dual_mode === false`、核验账户类型与可用保证金；
  - 公开 WS：`wss://fx-ws.gateio.ws/v4/ws/usdt`，订阅 `futures.book_ticker`（仅 EMA 基差）与 `futures.trades`（影子真实撮合；`size > 0` → `isBuyerMaker = false`，`size < 0` → `isBuyerMaker = true`）；
  - 私有 WS：同端点 HMAC-SHA512 鉴权，订阅 `futures.orders` + `futures.usertrades`，严格按 `t-cw` 前缀过滤。
- **Bitget 适配器（复用 `src/live/bitget-{signing,account,market}.ts`）**：
  - 复用签名、时钟同步、账户权限校验（`coow` + `cpor`/`cpow`、拒 UTA `40085`、要求 `one_way_mode`）及 `<data>/bitget-account.json`；
  - 新建接针专用扫描与下单封装：支持 `1000*` 倍数合约（仍强校验两所价格偏差 `<= maxPriceDivergencePct` 防 `1000PEPE`/`PEPE` 错配）、`force: 'post_only'`、`POST /api/v2/mix/order/modify-order`、`batch-place-order`/`batch-cancel-orders`、`set-leverage`、`orders-pending` 分页查单；
  - 公开 WS：常驻 `wss://ws.bitget.com/v2/ws/public`（`USDT-FUTURES`），订阅 `books1`（仅 EMA 基差）与 `trade`（影子真实撮合），带 30s ping/pong 与看门狗；
  - 私有 WS：`wss://ws.bitget.com/v2/ws/private`，订阅 `orders`，严格按 `cw` 前缀过滤（不干扰原生跨所 `pa1*`）。

### 3.2 跨所同币种对冲与 L205 多账号裁决

- **L205 占用键**：统一升级为 `(venue, accountId, symbol)`：
  - 当 `binanceSource === 'oil'` 时，Gate 与 Bitget 对同一 `symbol` 的 Binance 占用在 `src/service/cex-wick-claims.ts` 中维护引用来源集合 `{ gate, bitget }`，两所均释放后才归还 `binance:<oilUid>:<symbol>`；
  - 当 `bitget.source === 'platform'` 时，Bitget 接针申请 `bitget:<bitgetUid>:<symbol>`，与 `native-spread` 的 Bitget 规则及 `locks` 双向互斥；
  - 仍保留 `oilSwitchBlockers` 与 `apyx.peerBusySymbols` 联动，新增 `bitgetAccount.beforeChange` 守卫。
- **Binance 对冲队列**：`WickHedger` 按 Binance `symbol` 串行队列执行，允许 `gate:X` 和 `bitget:X` 独立建仓、互不覆盖；远端未归属持仓核对汇总两所在 `symbol` 上的全部活跃实盘净对冲量。

### 3.3 费率、配置与独立数据库

- **费用口径（`src/cex-wick/pnl.ts`）**：
  - `totalFees = catchOpenFee + catchCloseFee + binanceOpenFee + binanceCloseFee`；
  - 优先采用交易所回报真实手续费，回退使用仓位创建时快照的 `venue.makerFeeRate` / `venue.takerFeeRate` 与 `BINANCE_TAKER_FEE_RATE (0.0004)`；平仓时 `GTX` 按 `makerFeeRate`、`IOC`/`MARKET` 按 `takerFeeRate` 计费。
- **影子真实度修复**：
  - `handleVenueBookTicker` 与 `WickUnwinder` 彻底移除任何触发影子成交的调用；
  - 影子开仓与平仓仅由公开逐笔成交 `handleVenueTrade` 按方向穿价和 `min(remaining, trade.qty)` 触发；
  - 影子对冲经 `sleepWithSignal(config.shadowHedgeDelayMs, signal)`（默认 `75ms`）后读取 `receivedAt >= triggerAt` 的最新 Binance WS 报价（超时回退 REST/当前最新价），再叠加 `shadowHedgeSlipBps`（默认 `2 bps`），并在遥测与录制里落盘 `adverseSelectionBps`。
- **独立库与凭据文件**：
  - `<data>/cex-wick.sqlite`（`user_version = 1`，全表含 `venue` 列，仓位列通用化为 `catch_*`）；
  - `<data>/cex-wick-recording.sqlite`（`RecordingVenueCode: 0=binance, 1=gate, 2=bitget`）；
  - `<data>/cex-wick-credentials.json`（`0o600` 原子写 + L207 指纹校验）与 `<data>/cex-wick-account.json`；
  - 可选 `config.json` 托管块 `cexWick`，对应 `secrets.json` 键名 `cexWickGate`、`cexWickBitget`、`cexWickBinance`（避开旧 CrossEx 禁用的顶层 `gate` 键）。

---

## 4. 分阶段实施与验证计划

为遵守单会话 `<200k` 规范，后续编码在新开的干净会话中按 4 个阶段推进（全部完成后打基线 commit `R1_SHA`，再另开独立审查与发布会话）：

### 编码阶段 1：双所适配器（Gate & Bitget）
- 实现 `src/cex-wick/venues/{types,gate-rest,gate-feed,gate-private,gate-adapter,bitget-rest,bitget-feed,bitget-private,bitget-adapter}.ts`。
- 验收：`pnpm check` + `test/cex-wick-venues.test.ts`（离线替身覆盖签名、Gate 正负张数与 `quanto_multiplier`、Bitget `post_only`/改单、`1000*` 偏差拦截、双所 `isBuyerMaker` 映射、WS 断连静默重连与私有前缀过滤）。

### 编码阶段 2：`src/cex-wick/` 核心引擎、影子修复与独立 Worker
- 实现 `src/cex-wick/` 全部核心模块、SQLite 存储、影子录制压缩与 Worker 线程协议。
- 验收：`pnpm check` + `test/cex-wick{,-feeds,-orders,-recording,-setup}.test.ts`（覆盖：纯 `bookTicker` 穿价 0 成交、真实 `trade` 方向与部分量撮合、75ms RTT 后取新 Binance 价与 `adverseSelectionBps`、双所同币种并发接针串行对冲、单所故障隔离、冷启动与未结对冲恢复）。

### 编码阶段 3：服务装配、多所 L205 隔离与移除 `aster-wick`
- 新建 `src/service/cex-wick{,-config,-thread,-claims}.ts`，接入 `main.ts`/`config.ts`/告警/日报/只读视图/回滚规则；实现 Bitget 复用双向 L205 与 `beforeChange` 守卫；兼容忽略旧 `asterWick` 配置与文件；删除 `src/aster-wick/`、`src/service/aster-wick*.ts` 及旧测试；更新 `test/architecture.test.ts` Worker 白名单。
- 验收：`pnpm check` + 定向测试 `cex-wick-claims`/`cex-wick-thread`/`architecture`/`config-retired-pairs`/`service`/`feishu-alerts`/`module-routes`/`module-switch`/`read-token`/`read-view`/`rollback-preview`/`daily-report-collector`/`apyx`。

### 编码阶段 4：前端页面、文档归档与浏览器验收
- 新建 `web/src/{CexWickPage,CexWickSetup}.tsx`、`web/src/cex-wick-form.ts`、`scripts/dev-cex-wick.ts`、`web/test/cex-wick-form.test.mjs`、`web/browser/cex-wick.test.mjs`（删旧 `AsterWick*` 与 `dev-aster-wick.ts`）；更新路由、导航、样式与测试；归档 `docs/aster-wick.md` 至 `docs/archive/aster-wick.md` 并同步 `AGENTS.md`/`README.md`/`docs/frontend.md`/`docs/feishu-alerts.md`/`docs/live-results.md`/`scripts/test-durations.json`。
- 验收：`pnpm check` + `pnpm build:web` + `web/test/cex-wick-form.test.mjs` + `scripts/dev-cex-wick.ts` 离线启动/接口冒烟 + `web/browser/cex-wick.test.mjs`（无头 Chrome 1280×800 与 390×844 双视口全流程验收，零控制台/CSP 报错与零横向溢出）。

---

## 5. 待在真实账户上实测核对的事项（同步登记至 `docs/live-results.md`）

1. **Gate USDT 永续接口实盘语义**：经典账户 vs 统一账户判定、全仓杠杆 `POST /futures/usdt/positions/{contract}/leverage?leverage=0&cross_leverage_limit=N`、`tif: 'poc'` 穿盘拒单错误码、`PUT /futures/usdt/orders/{id}` 改单行为，以及 `futures.orders`/`futures.usertrades` 推送字段与 `text` 截断。
2. **Gate 合约乘数与精度**：含小数 `quanto_multiplier`（如 `0.1`/`10`/`1000`）与 `X-Gate-Size-Decimal` 的真实张数步长对齐。
3. **Bitget 永续 GTX 与改单语义**：`force: 'post_only'` 穿盘拒单码、`modify-order` 对 `clientOid`/`orderId` 的影响、`wss://ws.bitget.com/v2/ws/private` `orders` 频道真实延时与费用字段（`feeDetail`）。
4. **Bitget 复用平台账户双向 L205**：与 `native-spread` 共用 `<data>/bitget-account.json` 时，核实 `pa1*` 与 `cw*` 互不误认、同标的 409 拦截与 `beforeChange` 保护。
5. **修准后影子 vs 小额实盘校准**：跑满 24–72h 影子后用小额实盘核对 Gate/Bitget 真实排队率与 `adverseSelectionBps`，微调默认距离（70/80/100 bps）与 `shadowHedgeDelayMs`。

---

## 6. 免 API 观察模式（`observeOnly`，`v0.261.0`）

> 等级：**R3 高风险**（涉及实盘/模拟执行门禁、无凭据冷启动与热升级生命周期、未结清实盘账本保护、Worker 线程隔离）
> 回滚基线：`v0.260.1`（回滚命令 `sudo bash install.sh --version v0.260.1`；不改 SQLite 表结构，无需数据迁移）

### 6.1 行为与交互

- **开箱即观察**：未配置 `config.json` 的 `cexWick` 托管块、且磁盘不存在 `cex-wick-credentials.json` 时，`cex-wick` 自动以**免 API 观察模式（`observeOnly: true`、`liveReady: false`）**挂载 Gate + Bitget 公开行情与 Binance 公开行情，直接进入完整的 `#/cex-wick` 工作台（总览、选币与挂单网、参数与风控、历史与录制），无需任何交易所 API 密钥或 `oil` Binance 即可启动 `shadow` 模拟盘、查看选币与挂单网、采集盘口/逐笔录制。
- **按需热升级与平滑退回**：总览提示条与「参数与风控 → 账户与凭据管理」提供「接入实盘账户」入口，核验并保存凭据后热切换为实盘就绪模式；移除凭据（`reset`）后自动平滑退回免 API 观察模式。
- **场馆健康态与日报口径**：模拟盘与免 API 观察模式下，场馆健康状态仅依据公开 WS 行情判定，不再因未连私有流误报异常；未启动且当日模拟成交为 0 的空闲观察态在 AI 每日汇报中标记为 `disabled`，活跃模拟盘正常纳入汇报。

### 6.2 多层安全门禁与 Fail-Closed

1. **五层实盘拦截**：免 API 观察模式在前端（锁定「启动实盘」与「清零恢复实盘」）、服务层（`views.start`）、引擎层（`WickEngine.start`）、存储层（`openWickStore(..., { shadowOnly: true })` 拒绝任何 `mode = 'live'` 订单/仓位/对冲写入）、对冲/连接器层（`binanceBinding = null`、`credentials` 回调抛出 `409 live_credentials_required`）逐层硬拦截，物理杜绝任何私有接口调用或实盘下单。
2. **保护已有账本与账号绑定**：`observeOnly` 不写 `cex-wick-account.json`、不写或覆盖 `wick_ledger_account`；冷启动遇到旧持久化状态为 `live` 时强制停在 `stopped` 并展示 `recoveryNotice.kind = 'blocked'` 提示。
3. **异常 Fail-Closed（绝不静默降级为观察）**：磁盘存在损坏或冲突的 `cex-wick-credentials.json`、`config.json` 托管配置失效，或本地 `cex-wick.sqlite` 存在未结清实盘持仓/挂单/对冲/待核对记录（`inspectUnsettledWickDb`）时，拒绝进入观察模式，保留 `CexWickSetupPanel` 引导人工修复或结清。
4. **Worker 崩溃隔离**：观察态 Worker 崩溃时跳过私有撤单（`cancelConfiguredVenueOrders`）与实盘账本核查，不触发账户锁或 L205 占用。

## 7. 选币深度探测限速与 429 退避（v0.265.2，R2）

- **问题**：Bitget `/api/v2/mix/market/merge-depth` 单 IP 限频为 20 req/s（与同机其他模块共享），原先 `scanner.ts` 对最多 140 个候选标的以 4 并发无间隔直发且遇到 429 零重试直接排除，导致大面积候选币因 `HTTP 429` 掉出候选池。
- **实现**：
  - 按场馆配置探测策略（`VENUE_DEPTH_PROBE_POLICY`）：Bitget 默认 2 并发、最小发车间隔 110ms（约 9 req/s，为同 IP 其他请求留足余量）、最多 3 次指数退避重试（基数 600ms，上限 4s）；Gate 默认 4 并发、无额外发车延迟、最多 2 次指数退避重试（基数 500ms）。
  - 单场馆共享基于单调时钟的 `DepthRequestPacer`：正常请求按 `minIntervalMs` 错峰发车；任一并发请求收到 429 后立即推进同场馆全局 `cooldownUntil`，所有并行 worker 同步礼让，避免限频雪崩；非 429 错误立即失败不重试，`AbortSignal` 中止时立刻释放定时器退出。
  - 前端 `POST /api/cex-wick/start` 写请求超时由默认 15s 提高至 45s（小于 Worker 120s 写超时），避免首次限速扫描触发前端早超时。
- **回滚**：`sudo bash install.sh --version v0.265.1`（无库结构或配置格式变化，可直接回退）。

## 8. 多所实盘对冲与撤单后的保证金预算（#181、#169，R3）

- **行为**　Gate 和 Bitget 共用 Binance 时，单向账户会把反向对冲净额抵消。两所同时启用，或启用一所时另一所仍有实盘仓位、挂单、待记账成交或未决对冲，必须核实同一 Binance 账户为双向持仓（Hedge Mode）。实盘启动、重启恢复、冷却恢复、切换场馆均受此约束。单所仍可用单向账户，影子撮合不受影响。全撤后，仅有空槽残留的撤单标志不应继续阻断保证金保护期间的保留预算快照。
- **范围**　`src/service/cex-wick.ts` 的页面凭据接入，`src/cex-wick/{engine,hedger,unwinder,quoter}.ts` 的实盘预检、场馆开关、对冲发送及撤单状态，`test/cex-wick{,-thread}.test.ts` 的离线回归。本次不改配置与数据库结构。
- **存量仓位**　冷启动在订阅私有回报前冻结双所反向仓位所在标的的自动解仓，继续撤回遗留挂单、核清在途 Binance 原单、补记接针侧平仓回报。核实 Binance 多、空剩余量及账户模式后才按最新账本补平差量。账户单向、数量不符或无法核实时，保留原始成交和对冲账本，将对应仓位标记为待核对，阻止自动逐笔解仓。
- **急停与恢复**　冷却恢复在预检和占用核查返回后重查暂停状态、停机代数及停止信号。急停可立即中断自动恢复，预检成功或失败都不能覆盖已落盘的异常停机。急停通过请求去重和会话校验后，在等待撤单前暂停报价，清除冷却，持久化撤单待核对状态。已停止或异常停机的会话保持原状态。任一路撤单异常、未确认撤清时不报告全撤成功，暂停期间仍对账和减险。手动启动在入队时记录停机代数，急停前排队或撤单尚未完成时收到的启动请求失效。核对后须手动启动。
- **保证金时效**　余额预检与后台刷新共用各自场馆的请求序号。正在使用的实盘场馆读到有效的新余额就按现行配置更新保护，不等交易权限、其他场馆、Binance 或持仓与挂单明细。后续预检失败也保留该保护。候选场馆在配置保存后才应用，已处理的读数不重复应用。持仓与挂单保证金明细只补充同一序号的当前读数，不能覆盖更新的余额。
- **故障与回滚**　模式不明、账户不符或单向共用时，拒绝新增风险，保留撤单、原编号核对及已有持仓减险入口。恢复同一未结账本的凭据允许先接入以便核对，启动仍须预检。出现旧版已净额抵消的双所仓位须核对真实双腿及原委托，禁止根据本地分仓自动补仓。回退前先停止接针，确认实盘委托与持仓已妥善处理，再执行 `sudo bash install.sh --version v0.269.2`。旧版缺少本节限制，单向账户只启用一所。
- **暂缓事项**　不自动切换 Binance 账户模式，不改平仓只减仓语义，不实现跨场馆净仓分摊。未连接真实交易所验证，不据旧 Aster 行为推断当前保证金系数或资金损失。

## 9. 小额首笔成交后的续对冲与停机后的撤单巡检（全量审查 P1，R3，回滚版本 v0.281.0）

**行为**

- 续对冲（`src/cex-wick/hedger.ts` `processCatchFill`）：接针单首笔成交低于 Binance 最小下单量时仍按原样转人工并停机。此后撤单落地前同一张接针单继续成交，只要这个仓位是因「低于 Binance 最小下单门槛」（数量不够最小下单量，或一笔未发且名义额不够最小名义额）转人工的，且还没发过任何对冲单（`binanceQty`、`binanceClosedQty`、`catchClosedQty` 均为 0 且没有对冲记录），就恢复为 `hedging` 并按累计未对冲量对冲，清掉原来的转人工原因。对冲成功后另发一条「已自动补对冲，请勿再手工平掉该零碎仓位」的告警，撤回此前要求人工平清的指令。原先这类后续成交只累加数量、不对冲，接针腿会裸露到人工处理。
- 撤单巡检（`src/cex-wick/engine.ts` `sweepWhileHalted`）：实盘 `halted` 后每 5 秒（`RECONCILE_DEGRADED_MS`）跑一次实盘对账，然后重撤报价器槽位里的接针单、账本上仍活动但没有槽位的遗留接针单，以及平仓原单。平仓器统一从账本核对仍在跟踪和已放弃跟踪的委托，按第 10 节保护人工强平。仍有未确认的挂单时写日志并带上最近一次错误，数量变化或满一分钟才再写一次。

**影响面**

- 撤单巡检只在实盘运行。续对冲的判断不区分模式，但影子单在停机时同步撤掉，实际只在实盘发生。
- 续对冲只放开「低于最小下单门槛」这一种来源。规则或账户核验失败、读盘口失败、发单前中止、冷启动发现的裸露仓位等其他来源，以及已有对冲、平仓进度或对冲记录的转人工仓位，仍只累加数量并保持转人工，不自动下单。
- 续对冲按账本累计量下单，不读接针场所的实际持仓。人工若已在场内平掉此前的零头，Binance 会多对冲这部分，上限是 Binance 最小下单门槛（最小数量或最小名义额对应的数量）。
- 引擎保持 `halted`，停机原因不变，不会因续对冲恢复报价。
- 巡检只做对账与撤单：不恢复报价，不主动推进平仓，不改 `halted` 状态与停机原因。撤销回报里带出的成交按原路径入账，仓位仍在平仓中的会按已成交量配平 Binance 腿。凭据文件被移除或改写后不再发请求（L207）。对账查到的成交照常进入对冲流程。

**失败与回滚**

- 续对冲失败（Binance 拒单、规则读取失败）时走原有路径：仓位转人工并告警。
- 巡检中的对账或撤单失败只记日志，下一轮重试；`drain` 等待在途巡检的方式与原有对账相同（共用 `reconcileInFlight`）。
- 回滚到 v0.281.0 即恢复原行为，无库结构与配置变更。

**不做**

- 不改首笔小额成交转人工并停机的保守处理，不做跨接针单的零头合并对冲，续对冲前不读场内实际持仓。
- 停机后不自动平仓、不自动恢复运行。

**测试**：`test/cex-wick.test.ts`「首笔成交低于 Binance 最小下单量转人工后…」「首笔成交数量够但名义额低于 Binance 最小名义额…」「实盘停机时全撤失败…」「实盘停机后报价器已不记得的遗留接针单…」。

## 10. 凭据吊销与停机后平仓原单重撤（#218、#219，R3）

- **配置交接**　保存配置时分别保留原账户和候选账户的平台 Bitget 文件指纹。等待账户锁后、失败恢复旧配置和启动进程前复核对应指纹与账户。指纹缺失、文件变更或身份不符时不启动旧账户，保留页面配置供重新核实。
- **行为**　页面凭据或复用的 Bitget 文件被移除、替换、改写或权限异常时，停止用旧凭据发出新的私有请求，提示人工核对挂单与两腿持仓。停机期间，未确认撤回的平仓单按原号重撤。10 秒保护期只从本地下单、改单或撤单尝试计算，收到重复回报、部分成交或查单结果都不延长保护期。巡检和人工强平互斥。
- **范围与文件**　`src/cex-wick/{engine,quoter,unwinder,hedger,worker-main}.ts` 的实盘发送、巡检、冷启动与 Worker 装配，`src/service/cex-wick.ts` 的主线程装配及崩溃清理，`src/cex-wick/venues/types.ts` 的杠杆设置发送回调，`src/cex-wick/venues/bitget-rest.ts` 和 `src/live/binance.ts` 的校时后凭据复验。Gate 在异步规则加载后通过装配的凭据回调核验。Bitget 分批全撤逐批复验，前批已发、后批失败时整次撤单结果待核对。Binance 时间戳明确被拒后若校时期间凭据变更，原请求保持拒绝，读请求失败，不再跨身份重试。
- **私有推送**　`src/cex-wick/venues/{gate,bitget}-private.ts` 在 Gate 两个频道分别发送订阅前、Bitget 登录前和登录成功后订阅订单前，均读取当前凭据并核对建连时的身份。凭据失效或变更时中止本次握手，不上报连接就绪。已订阅的成交回报仍按原路径入账。
- **分批挂单与对冲重试**　Bitget 批挂按标的分组，逐个 HTTP 请求复核全撤状态、盘口和凭据，仅落库本次发送的订单。Binance 明确拒绝时间戳后，同号重试仍须核验凭据和在途原单。由 `src/cex-wick/store.ts` 在原行记录最近一次发送时间，避免校时重试被当成下一档对冲，也避免提前确认未知单未成交。
- **人工强平**　停机首轮撤单或后续巡检仍在核对该仓平仓原单时，强平请求返回 `unwind_busy`，不写受理回执，待撤单完成后可用同一请求编号重试。`unwinder.ts` 在异步查单和等待盘口后、修改仓位和强平标志前再次核对原单、撤单和仓位状态，避免暂停期间的轮询继承未受理的强平指令。
- **失败与回滚**　发送前被拦截不确认原单已撤，已发但未确认的请求保留原账本，继续接收并按累计量记账。进程内按原号记最近操作时间，重启后保留 SQLite 原单创建时间和累计成交，冷启动仍独立按原号查撤。无库结构与配置变更。回退前停用接针，核实场内挂单、成交及两腿持仓，再执行 `sudo bash install.sh --version v0.287.0`。旧版缺少本节保护。
- **不做**　不恢复报价，不放开 `attention` 仓位的自动交易权限，不改交易所账户授权或撤回已经发出的网络请求。真实场馆回执与历史损失未核实。
- **离线验证**　`test/cex-wick{,-orders,-thread,-venues}.test.ts` 和 `test/live-binance.test.ts` 覆盖异步准备、挂单列表读取、分批挂撤单及重试期间撤权，平仓撤单失败后持续回报、原号重撤、重启核对，以及强平和急停撤单两种先后顺序。POSIX 权限变化在非 Windows 环境执行。
