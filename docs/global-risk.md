# 全平台总览驾驶舱、跨策略风控聚合与一键全局急停（R3）

## 2026-12-28 总览缺失数据与账户水位（只读展示，按 R3 核验）

复审扩展至 `src/service/global-risk.ts` 与 `test/global-risk.test.ts`。原生跨所或运行中的期权在读取异常时同样标出缺失来源，旧版仅报策略异常的响应在总览按待核展示。只改数据完整性标记，不改风控阈值、策略或急停路由。失败时保留其他源和可用明细，回退 v0.401.0 后须单独核查两模块。

当资产非美元折算价、持仓来源或策略账户读取缺失时，顶部和分标的区域应区分已估价部分与未知净额。无告警来源和急停历史库未就绪不代表没有告警或记录。维护率和占用率分别标明含义，过期保证金不作为当前最高值。移动端用紧凑布局，保留急停入口、原确认和全部明细。

涉及 `web/src/overview/OverviewPage.tsx`、`overview.css` 和 `web/browser/portfolio-quality.test.mjs`，只使用已有响应。失败保留可见的上次快照及其生成时间，缺项明确标记待核，已估价部分的净额保留在标的明细上方。无交易命令、权限、阈值或结构变化，页面可随 v0.401.0 回退，回退后缺价与告警须从对应模块单独核对。

## 除息四腿独立急停与总览（2026-12-25，R3）

总览将 Bitget 跨所四腿的任务、待核及账本降级独立列示。全局急停向四腿引擎发出停止续批，阻断受理中的旧请求，复核原任务、委托与账本。未决、超时或降级不得回报已停，不自动平仓。涉及 src/service/{domain-assembly,cockpit-wiring,global-risk}.ts、src/exdiv-arb/bitget-koru/{engine,types,store}.ts、web/src/overview 及替身测试。

回退至 v0.380.0 前须先停增仓、核清在途委托和残腿并备份。旧版急停不会独立核实四腿，需在四腿页单独确认。


本文档定义交易平台的全平台风险总览驾驶舱（`#/overview`）、跨策略账户/标的/保证金/DeFi 敞口聚合以及一键全局急停（Kill Switch）的架构、接口契约、失败路径与回滚方案。

- **风险等级**：R3（直接涉及全平台策略暂停、在途委托撤销、资金风控聚合与独立状态库持久化）
- **回滚基线**：`v0.310.0`（独立新建 `risk-control.sqlite`，不修改主库 `executor-live.sqlite` 或任何既有模块库表结构，回退至 `v0.310.0` 零迁移、无损）

---

## CrossEx 持仓参考价与不完整估值（2026-12-24，R2）

总览只在存在策略归属仓位时读本地价格。已核对当前绑定且 UID 一致的 CrossEx 账户快照可提供 90 秒内的持仓单价，仍按策略归属数量计算。不开交易页时也可用后台合约行情。交易所、原生代码、倍率、资产类型及计价和结算币须匹配，股票报价有时间冲突时舍弃冲突字段。标记价有效时使用标记价，否则可用未交叉的双边盘口中间价，各自按来源时间限 30 秒。

订单参考价和换算价保留原有 30 分钟上限。资产持仓只允许新鲜且原生合约匹配的单价，OKX USDC 永续不得用于 X-Perps。无可用价格时显示完整合约及缺行情或缺换算价的原因。能估价的金额仍入总额，净额和受影响标的标为待核。账本证实同标的等量反向配平但估价不全时，单边估值不参与策略净额定级，至少预警。其他仓位、残腿和交易风险仍独立定级。

不新增联网读取，不改交易、归属、凭据及存储。可回滚到 v0.370.0，旧版可能遗漏参考价或将已配平仓位误判成单边仓。[验收与审查](reviews/2026-12-24-overview-upbit.md)

## 全局急停核实原任务与撤单终态（R3，#248）

- 双腿、期权和 DEX 下单测速发出停止请求后，急停等待原任务结清。仍有在途委托、待核、缺失证据或超时时，模块返回 `unknown`，不计已撤，整体 `allConfirmedStopped=false`，支持核对后重试。明确写入失败继续报 `failed`。
- `src/service/cockpit-wiring.ts` 在各模块原时限内有界复读，`src/legs/executor.ts` 提供全量未结委托、锁及原任务的只读核验，期权核对任务、未决委托和询价，定时停发尚未落盘时重试写入，询价明确拒撤即报失败，`src/varlighter/order-bench.ts` 和 `views.ts` 区分测速记录不可用与未配置凭据。离线接线测试见 `test/kill-switch-confirmation.test.ts`、`test/global-risk.test.ts`。
- 停止写入后最多核验 9 次，退避等待合计 6.35 秒，含读写仍受模块默认 8 秒上限约束。测速按原 `runId` 核实历史终态和当前账本。重试时即使 `active` 为空，仍要检查 `pending`、旧记录缺口及账本可用性。原单核实零成交或人工结清后可恢复空闲，保留历史未知和意外成交标记。
- 失败时保留已提交的停止意图与原有核单流程，人工处理残腿或未决委托。同号重放保留原回执，重试使用新号核实当前状态。回退到 `v0.358.0` 无需迁移，先在各模块核清挂单和在途任务，旧版可能将受理误报为已撤。
- 不改模块发单、撤单、对冲、自动恢复、锁释放或人工确认规则，不自动平仓，不更改权限、配置和数据库结构。

## 总览只读聚合修正（R2，#249–#252、#261、#262）

- 资产补充按账户、清算范围、合约与方向识别独立仓位。已配置的持仓缓存拒绝、未采集、失败或陈旧时，总览标出缺口。保留的旧值带来源时间，健康空仓与未配置不告警。
- Gate 常规池正保证金且权益非正时按 100% 危险显示。同 UID 去重保留更严的有效风险，CrossEx 清算池独立。全量标的先定级再展示净额前 30 项，手动仓继续只计入金额。
- CrossEx 仅用同场所、同完整合约且时效可核实的价格估算归属。恢复补对冲时间不能替代成交时间。非 USDT 报价缺少有效换算价时报缺价。停止后按组合方向、配比和实际剩余归属提示残腿，配平或核实清零后解除。
- 范围限 `src/service/global-risk.ts`、`src/asset/positions-service.ts` 和 `src/crossex/service.ts` 的本地只读投影、`test/global-risk.test.ts`。不新增外网请求，不改变交易执行、账本、凭据、急停与页面接口。离线验证缺源、重复、陈旧、非正权益、截断、同所异合约及停机重启。
- 回滚到 `v0.358.0` 时无需迁移数据。旧版可能低估多账户敞口、漏报残腿与缺失，回滚后应同时核对资产、策略页和交易所仓位。

## 1. R3 变更前四项对齐

### 1.1 要改变的用户可见行为
1. **默认首页升级为「总览驾驶舱」（`#/overview`）**：
   - 在侧栏「总览与资产」工作区首位新增「总览驾驶舱」（`#/overview`），`#/`、空哈希与未知路径默认落到 `#/overview`；原有「运行状态」（`#/status`）完整保留且可直接进入。
   - 首屏 0 阻塞外网请求聚合展示：全平台资产净值与日变动（含数据新鲜度/缺失标记）、全部已启用策略运行健康度（运行中/暂停/异常/待人工残腿与在途任务计数）、跨策略分标的净 Delta（多空轧差）与总名义敞口、跨所保证金水位与维持保证金率、DeFi 借贷健康因子（如 Apyx Morpho LTV/HF）、未确认（Unacked）P0/P1 高危告警汇总、L205 冲突数（缺席时平滑降级）与近期急停记录。
2. **顶栏与移动端（`<=760px`）醒目「全局急停」快捷入口**：
   - 桌面顶栏、移动端底部 `mobile-quick` 快捷栏及总览页头部均提供醒目的「急停」入口。
   - 点击后懒加载弹出二次确认对话框，必须显式输入 `EMERGENCY-STOP` 方可激活提交（支持填写可选原因）。
   - 执行完成后逐模块明确展示真实确定结果（`paused` / `cancelled` / `idle` / `failed` / `unknown`），任一模块失败或超时明确标红告警并提供「仅重试失败/未知模块」或「全部重试」入口，绝不谎报全部已停止。

### 1.2 影响面
- **后端新增**：
  - `src/service/kill-switch.ts`：独立 SQLite `risk-control.sqlite` 落盘、幂等去重与并发有界超时全局急停协调器。
  - `src/service/global-risk.ts`：0 阻塞外网请求的只读总览快照与跨策略风险聚合器。
  - `src/service/cockpit-http.ts`：`GET /api/risk/overview`、`POST /api/risk/kill-switch`、`GET /api/risk/kill-switch/history` 路由模块（会话专属，只读令牌一律 403）。
  - `src/service/cockpit-wiring.ts`：集中封装执行服务各模块只读句柄与急停句柄装配，避免 `src/service/main.ts` 膨胀。
- **后端最小接线**：
  - `src/service/executor-modules.ts`：在 `SERVICE_MODULE_KEYS` 登记 `cockpit`。
  - `src/service/main.ts`：仅新增 `openCockpit(...)` 初始化、清单登记与停机 `close()`。
  - `src/asset/positions-service.ts` 与 `src/asset/store.ts`：暴露纯内存/本地只读 `cachedPositions()`（复用既有 `readSnapshot(..., { triggerRefresh: false })`，绝不触发外网刷新）。
- **前端新增与接线**：
  - 新增 `web/src/OverviewPage.tsx`、`web/src/overview-model.ts`、`web/src/overview.css`（懒加载独立 CSS）、`web/src/KillSwitchDialog.tsx`、`web/src/kill-switch-dialog.css`（按需点击懒加载，0 内联 `style=`）。
  - 更新 `web/src/workspace-nav.ts`、`web/src/route-parse.ts`、`web/src/App.tsx`、`web/src/TerminalShell.tsx`、`web/src/shell.css`。
- **测试与文档**：
  - `docs/global-risk.md`（本文档）、`test/global-risk.test.ts`、`web/browser/overview.test.mjs`，以及同步受默认页变化影响的既有路由/加载断言测试。

### 1.3 失败路径与回滚方案
1. **急停失败与超时（Fail-Closed / 绝不谎报）**：
   - 每个策略模块均在独立有界超时（默认 `8,000 ms`）下并发执行，互不阻塞；使用 `anySignal` 或独立 `AbortController` + 清理定时器（严格遵守 L206，禁止 `AbortSignal.any()`）。
   - 单个模块抛错返回 `failed`，超时或返回不可判定应答（如 DEX `DexOutcomeUnknown`）返回 `unknown`。
   - 仅当**全部**模块均非 `failed` 且非 `unknown` 时，`allConfirmedStopped` 才为 `true`、`status` 为 `completed`；只要存在任一 `failed` 或 `unknown`，整体明确标记为 `partial` 或 `failed` 且 `allConfirmedStopped = false`。
   - 触发前严格校验 `confirmPhrase === 'EMERGENCY-STOP'` 与 `requestId` 合法性；拒绝前不写入任何会驱动后续轮询的指令（守 L229）。
   - 同一 `requestId` 仅限原登录会话内并发或重放返回同一执行结果（单飞 + 持久化回执，不同载荷或跨会话复用均返回 `409 request_reused`，守 L204/L212）；若上次急停中途进程崩溃遗留 `in_progress` 行，重启打开库时自动收敛为 `unknown`，避免永久卡死。
   - 若 `risk-control.sqlite` 异常不可写，急停作为减险动作仍照常执行（绝不因审计库写故障阻塞停机），并在返回体与 P0 告警中明确标出 `persisted: false` 与错误摘要。
2. **总览读取降级**：
   - 单模块快照读取抛出异常时隔离捕获，将该模块标为 `error` 并在 `risk.dataQuality.partial` 与 `missingSources` 中诚实暴露，绝不把缺失数据当成零敞口或零风险（守 L228）。
   - **跨策略与资产缓存去重口径**：`asset.cachedPositions()` 仅用于补齐策略未上报的交易所敞口，按 `(venue, baseSymbol, side)` 去重以防重复叠加；若同一交易所下存在多个独立账户持有同标的同向仓位，策略已上报一侧时资产缓存侧同向仓位会保守去重，细粒度多账户核对请以资产页与对应策略页为准。
   - 若 L205 仲裁接口 `/api/risk/l205` 未接入，返回 `available: false` 与平滑降级提示，不报错、不刷屏 404。
3. **回滚至 `v0.310.0`**：
   - 执行标准回退流程切换回 `v0.310.0` 即可，无需修改 `config.json`、`secrets.json` 或迁移任何数据库。
   - 数据目录残留的 `risk-control.sqlite` 不被旧版本读取，可直接保留备查或人工删除。

### 1.4 本次不做（单独登记）
- **不自动市价强平已开对冲持仓**：一键全局急停的语义为「立即暂停全部自动策略 + 撤销在途挂单 + 阻止自动恢复」，不自动对既有双腿/对冲持仓发起市价强平（防止极端滑点、拆腿或误平人工仓位）；残腿与持仓由操作员核对后在各模块专属页面逐一处理。
- **不替代独立 L205 仲裁器写路径**：L205 账户/标的占用锁与配额设置由独立的 `/api/risk/l205*` 模块负责，总览聚合快照只读并在缺席时降级；同页的额度表单直接调用该模块，见 [loss-breaker.md](loss-breaker.md)。
- **不向只读令牌开放 `/api/risk/*`**：总览与急停涉及全平台资金与风险控制，只读令牌（无论 `public`、`system` 或 `portfolio` 范围）一律返回 `403 read_only`。

---

## 2. 接口契约

所有路由挂载于 `cockpit` 模块，均位于 `src/http.ts` 会话鉴权之后，且处理器内部二次校验 `request.access === 'session'`：

| 接口 | 方法 | 权限与请求头 | 说明 |
| --- | --- | --- | --- |
| `/api/risk/overview` | `GET` | 仅登录会话（只读令牌 `403`），不接受查询参数 | 返回全平台资产摘要、策略健康矩阵、跨策略风险聚合（净 Delta / 保证金 / DeFi HF）、未确认高危告警、L205 摘要与近期急停记录；0 阻塞外网请求 |
| `/api/risk/kill-switch` | `POST` | 仅登录会话 + `x-pa-executor: 1` + `application/json`（只读令牌 `403`） | 请求体 `{ confirmPhrase: "EMERGENCY-STOP", requestId, reason?, modules? }`；执行全平台并发有界超时急停、落盘 `risk-control.sqlite`、立即触发 `bypassPolicy: true` 的 P0 飞书/备用通道告警 |
| `/api/risk/kill-switch/history` | `GET` | 仅登录会话（只读令牌 `403`），可选 `?limit=1..50` | 读取近期急停事件明细 |

---

## 3. 全局急停覆盖范围

| 模块键 | 策略模块 | 急停动作 | 确定结果口径 |
| --- | --- | --- | --- |
| `oil-rules` | 原油 / 海力士自动规则 | 停用全部已启用实盘规则（`disable`）并停止观察规则（`stop`） | 规则库不可用或任一停用失败即标 `failed` |
| `native-spread` | 原生跨所自动规则 | 对全部未结束规则调用 `stopNative`（带派生 `requestId`） | 全部已停标 `paused`，任一失败标 `failed` |
| `executor-jobs` | 执行器未结束双腿任务 | 对 `executor.unfinished()` 逐一 `requestStop` | 原任务已结清且无未结束任务、锁和未结委托方可确认，未清标 `unknown` |
| `apyx-exec` | Apyx 脱锚执行（CoW/Kyber） | 运行/暂停/待自动恢复/有在途买单时调用 `emergencyCancel` | 进入 `halted` 且撤单完成标 `cancelled`，不可用/抛错标 `failed` |
| `apyx-flash-loop` | Apyx 循环贷（Morpho） | 运行/暂停时调用 `stop`；待自动恢复时调用 `cancelAutoResume` | 确认停机标 `paused`，不可用/抛错标 `failed` |
| `crossex` | CrossEx 跨所全仓 | 活动任务调用 `control(action: 'stop')` 并中止 RPI 挂单 | 账本阻塞或失败标 `failed` |
| `exdiv-arb` | 除息套利 | 关闭全部已启用自动规则与 KORU 自动调仓 | 降级或失败标 `failed`；存在在途任务时如实提示 |
| `options` | Bybit 期权 | 关闭定时自动开仓（`autoOpen: false`）、停止活动任务并撤销活动 RFQ | 任务、全账委托和询价未结清标 `unknown`，未启动或明确写失败标 `failed` |
| `mev` | MEV 套利 | 实盘态调用 `mev.views.stop` 退回观察模式 | 确认退回观察标 `paused`，失联/超时标 `unknown`/`failed` |
| `dex` | DEX 价差（IPC 转发，若启用） | 经 `dex.forward.page` 关闭实盘/剥头皮/挂单/自适应套利并全局暂停（遵守四进程隔离，不导入 `src/varlighter/`） | 按原 `runId` 停止下单测速，活动或待核测速、应答丢失、超时标 `unknown` |

---

## 4. 统一风险水位分级规则

| 级别 | 资产与数据新鲜度 | 策略健康 | 保证金与 DeFi 健康因子 | 告警与急停 |
| --- | --- | --- | --- | --- |
| `danger` | 资产读取故障 | 任一策略 `error` / `attention`（残腿或待人工核对）或熔断 `halted` | 维持保证金率 `>= 75%`、保证金使用率 `>= 85%`、触发保证金守卫、DeFi `HF <= 1.15` 或投影 LTV 达紧急减仓线 | 存在未确认 `P0` 告警、L205 活跃冲突、或最近一次急停为 `partial`/`failed` |
| `warn` | 资产数据陈旧或部分缺失、跨策略数据存在缺口 | 存在暂停/非正常停机或未决在途任务 | 维持保证金率 `>= 55%`、保证金使用率 `>= 70%`、DeFi `HF <= 1.30` 或投影 LTV 超过常态安全目标或预言机偏斜 | 存在未确认 `P1` 告警 |
| `normal` | 正常 | 正常或空闲 | 均在安全阈值内 | 无高危待确认告警 |

### 4.1 不计入的模拟模块与手动仓位

- 模拟、观察、影子运行的模块仍列在健康度矩阵里，灰显并标“不计入”（`simulated: true`），不进入 `strategySummary` 的各项计数，也不参与策略定级；`strategySummary.simulated` 是这类模块的个数。判定口径：Apyx 脱锚与循环贷为观察模式、未 `halted` 且无实盘仓、无实盘挂单、无在途链上交易（`pendingApproves`/`pendingVaultTxs`/`pendingFinalityTxCount` 及循环贷实盘 `prepared`/`inflight` 交易）、无读取或链上/钱包错误（含循环贷 `wallet.lastError`，循环贷另需链上健康因子正常且未陈旧）；MEV 非实盘且无故障、无非手动停机（`haltReason` 为空或「用户停止」）、无未结链上交易或预留 Gas；资金费组合始终是模拟组合。仍有实盘残留、真实停机或链上未决时照常计入并保留保证金/守卫/错误告警。
- 影子、观察模式下的挂单、持仓、规则和任务一律不计未决、待人工或敞口；除息套利只统计 `mode !== 'shadow'` 的仓位、规则和任务。
- 原生跨所在页面标记为手动的未配对仓位（`unmatched[].manual === true`），仍计入分标的净 Delta 和总敞口，在 `symbolExposures[].manualNetUsd` 单列，但敞口定级按扣除手动部分后的净额计算，也不计入“未配对/待核”。资产账本缓存同所同向的仓位照常去重（`hyperliquid` `xyz` 匹配 `hl-xyz`/`xyz`、`io` 匹配 `entropy`/`hyperliquid`、`rh-lighter` 匹配 `rh-lighter`/`rh`），不会把手动或策略仓位重复计入。
- 原油、海力士、金油与原生跨所的双腿执行任务在人工点击「已人工处理，释放合约」后，`status` 保留为 `attention` 供审计与绩效回溯，同时落盘 `acknowledgedAt` 并释放合约锁；总览仅将未确认、仍持锁或存在孤儿追价策略（`acknowledgedAt` 为空、`locked === true` 或 `strategyPending === true`）的 `attention` 任务计入待人工，且未结束与持锁任务不受最近 20 条上限截断。原生跨所总览卡片在存在待核项时列出「单腿 / 规则 / 任务」明细，原生跨所页顶部同步展示待人工提醒与一键定位入口。

---

## 5. 验证与回归清单

- 静态与类型门禁：`pnpm check`、`pnpm run lint:ts`（0 违规）、`pnpm build:web`。
- 后端与架构单测：`test/global-risk.test.ts`（含并发急停幂等、重复 `requestId` 冲突、部分模块失败/超时不谎报、`risk-control.sqlite` 落盘与崩后 `in_progress` 收敛、只读令牌全 403、P0 `bypassPolicy: true` 告警、跨策略净 Delta/保证金/DeFi HF 聚合、缺失源与 L205 缺席降级）、`test/architecture.test.ts`、`test/workspace-nav.test.ts`、`test/read-token.test.ts`、`test/web.test.ts`。
- 浏览器双视口验收：`web/browser/overview.test.mjs`（1280×800 与 390×844 双视口，含总览驾驶舱渲染、L205 兼容与降级、桌面顶栏与手机 `mobile-quick` 急停弹窗输入 `EMERGENCY-STOP` 闭环、部分失败标红与重试、0 横向溢出、0 内联 `style=`、0 CSP/控制台报错）。

---

## 6. 总览加载性能优化与缓存一致性（R2）

- **风险等级**：R2（只读投影、读缓存、DEX 只读解耦与前端静态入口/预取优化；不修改任何交易执行/撤单/急停写路径语义、鉴权会话边界或数据库表结构）
- **回滚基线**：`v0.322.0`（无 schema 迁移，直接回退即恢复原路径）

### 6.1 后端极速只读投影与热路径零阻塞
1. **各策略/监控模块 O(1) 轻投影**：
   - `token-regime`、`funding-arb`、`cap-yt`、`monitor`、`fundingbook`、`mev`、`exdiv-arb`、`apyx-exec`、`apyx-flash-loop`、`native-spread`、`oil`/`hynix`/`goldoil`、`oil/rules`、`legs/executor` 均新增或复用总览专用轻量只读方法（`overviewStatus()` / `overviewState()` / `overviewView()` / `recentJobStatuses()`），跳过历史 K 线回算、全量候选池扫描、secp256k1 签名验证与逐条 N+1 任务查库。
2. **资产快照与最新单日变动合并（单事务）**：
   - `src/asset/daily-changes.ts` 提供 `readLatestDailyChange()`，仅读取窗口内最新有效快照与前一日基准并精确复用 `assetMeasures`（与 `readDailyChanges().days[0]` 数值完全一致），避免全量解析 90 天快照、现金流和持仓归因；并修复 `global-risk.ts` 此前用 `days.at(-1)` 在倒序数组中误取最旧一日的缺陷。
   - `src/asset/store.ts` 提供 `overviewSnapshot()`（同一次只读快照事务合并账本与最新单日变动，按 `PRAGMA data_version`、本进程写序号与北京时间日期失效）及 `cachedOverviewPositions()`（冷缓存核对本地配置，跳过周期历史查库）。
3. **L205 / 告警 / 急停只读热路径零写盘**：
   - `L205Arbiter.snapshot()` 移除同步 `DELETE` 过期预留写盘（所有读 SQL 均按 `expires_at > ?` 过滤，写路径照常懒清理），零活跃预留时短路 N+1 `SUM` 查询，跳过总览不需要的账号列表构造，缓存 `accountRefOf()` 哈希与 `l205-wiring.ts` 预编译语句。
   - `alert-policy.ts` 缓存未确认高危告警计数与列表（写入与 `PRAGMA data_version` 变化时立即失效）；`kill-switch.ts` 内存维护近期历史并按 `PRAGMA data_version` 懒同步。
4. **DEX 只读 IPC 解耦与单飞微缓存**：
   - DEX 服务新增 `GET overview-summary` 纯内存摘要路由（返回全部活动仓位，不截断、不扫描密钥文件与大账本），`cockpit-wiring.ts` 优先调用并在 404 时平滑回退 `report-summary`。
   - `cockpit-wiring.ts` 维护 DEX 非阻塞快照缓存（`3s` 后台刷新 TTL、`15s` 硬过期上限、`30s` 无人访问自动停表 `.unref()`），`fetchedAt` 锚定在发起 IPC 前（`startedAt`，守 L049），严格遵守 L206（禁用 `AbortSignal.any()`）与 L228（超期或刷新失败立刻丢弃陈旧快照并诚实标为 `error` + `missingSources`）。
   - `GET /api/risk/overview` 采用单飞合并 + `1s` 微缓存（按采集起点 `sampledAt` 计时，保留原始 `generatedAt` 守 L049），调用 `killSwitch` 前后同步失效总览缓存、递增 `dexEpoch` 并中止在途 DEX IPC 刷新（杜绝急停前慢返回回写覆盖，守 L089）。
   - `domain-assembly.ts` 启动时非阻塞预热 `host.read()`，避免首屏 `/api/host` 等待 120ms CPU 采样窗口。

### 6.2 前端首屏消瀑布与切页零白屏
- **默认首页静态直连入口**：`App.tsx` 将 `OverviewPage` 静态合入主入口（保留 `KillSwitchDialog` 按需懒加载），消除首屏 3 个异步懒加载串行请求（`OverviewPage.js`、`overview-model.js`、`OverviewPage.css`）。
- **路由门控启动预取**：`main.tsx` 在 React 挂载前并行预取 `/api/shell`，且仅当当前哈希路由为默认总览页（`page === 'overview'`）时并行预取 `/api/risk/overview`，彻底消除 `/api/shell → /api/risk/overview` 串行瀑布，同时保持其他路由（如 `#/news`）请求集合零额外开销。
- **切页瞬时呈现**：`live-resource.ts` / `use-live-resource.ts` 新增 `peek()` / `prefetch()` 与 `overviewRetention`（跨页面切换保留上一帧总览快照，切回 `#/overview` 首帧即渲染并后台同步最新快照；会话代际变更、只读/未登录报错或执行急停后立即失效）。

---

## 7. Gate 双池保证金展示与跨模块 API 互通复用（R3 · `v0.326.0`）

- **风险等级**：R3（涉及跨模块凭据引用边界、2FA / Step-Up 敏感配置接口、Gate 统一/经典账户与 CrossEx 双池维持保证金率倒数换算，以及后台只读轮询与 L207/L209 缓存失效）
- **回滚基线**：`v0.325.0`（新增独立引用文件 `<dataDir>/credential-reuse.json`，不修改 `asset.sqlite`、`executor-live.sqlite` 或任何既有库表结构，回退至 `v0.325.0` 零迁移、无损）

### 7.1 要改变的用户可见行为
1. **总览驾驶舱（`#/overview`）「跨所保证金水位与维持保证金率」新增 Gate 双池展示**：
   - 同时独立展示 **Gate 常规保证金**（`venue: 'gate'`，自动识别统一账户多币种/组合保证金或经典 USDT 永续合约账户并标出模式）与 **Gate CrossEx 保证金**（`venue: 'gate-crossex'`，独立清算池，绝不与 `gate` 互相去重）。
   - `GET /api/risk/overview` 仍严格保持 **0 外网阻塞请求**：`gate` / `gate-crossex` 保证金由 `cockpit` 后台只读缓存维护，CrossEx 页面活跃拉取时直接复用内存账户快照，避免重复轮询。
   - **IMR / MMR 统一换算口径**：Gate 统一账户与 CrossEx 原生返回倒数口径（`权益 / 保证金`，空仓时可能返回 `0`、`9999.9900` 或空串）；总览表统一换算为「保证金 / 权益 × 100%」（越接近 `100%` 越接近强平），与同表其他交易所一致，并在卡片旁明确标注口径差异；`#/crossex` 专属页保留 Gate 原生口径不变。
   - 展示复用来源（如「复用 CrossEx」或「复用资产只读」）、打码 UID 以及权限不足/异常诊断与 `#/settings` 跳转入口。
2. **设置页（`#/settings`）新增「跨模块兼容 API 复用」配置面板**：
   - 仅当目标消费模块未配置独立 API 时，允许从后端静态白名单内的兼容源模块选择复用：
     - `overview:gate`（默认 `auto`：`crossex` → `asset:gate`，可选 `off` / `crossex` / `asset:gate`）
     - `overview:gate-crossex`（默认 `auto`：`crossex` → `asset:gate`，可选 `off` / `crossex` / `asset:gate`）
     - `asset:gate`（默认 `off`，可选 `off` / `crossex` / `native-spread:gate`，须弹窗二次风险确认 `confirmTradeKeyRead: true`；资产账本独立连接始终优先）
     - `asset:hyperliquid`（默认 `off`，可选 `off` / `native-spread:hyperliquid` / `native-spread:hl-xyz`，仅读取公开 `0x` 交易账户地址，绝不接触私钥；资产账本独立连接始终优先）
     - `asset:bitget`（2026-12-31 R3 扩展，回滚 `v0.435.0`：默认 `off`，可选 `off` / `native-spread:bitget`，须弹窗二次风险确认 `confirmTradeKeyRead: true`；复用原生跨所 Bitget 账户仅发只读 GET 用于资产估值同步与链上折价充值核验，资产账本独立连接始终优先，且可在 `#/asset/connections` Bitget 卡片一键触发开启；详细设计见 [docs/asset.md](asset.md#bitget-总资产估值同步与原生跨所账户只读复用2026-12-31r3回滚版本-v04350) 与 [审查与验收](reviews/2026-12-31-asset-bitget-reuse.md)）
   - 面板只读展示平台内置静态复用关系（原油配置共享、全局共享 Variational 会话）及策略间交易密钥隔离说明。
3. **资产连接页（`#/asset`）提示互通状态**：
   - 当 Gate、Hyperliquid 或 Bitget 启用了跨模块复用且未保存独立连接时，连接卡片清晰标注「已互通」并在说明中标明复用来源，隐藏无关的断开独立连接按钮，提供直达 `#/settings` 的调整链接；未连接时提供前往设置页配置复用的引导（Bitget 在原生跨所可用时另提供卡片内一键复用按钮）。

### 7.2 影响面与待改文件
- **后端新增**：
  - `src/service/credential-reuse.ts`：静态白名单校验、`<dataDir>/credential-reuse.json`（`0o600` 原子写、仅存模块 ID 引用、零密钥零完整 UID 落盘、L207 文件身份校验）及动态只读解析器。
  - `src/service/gate-margin-cache.ts`：Gate 统一/经典账户与 CrossEx 双池后台低频只读缓存、倒数口径换算（`computeGateRiskPct`）、CrossEx 实时快照共享、L206/L207/L209 保护。
- **后端修改**：
  - `src/crossex/service.ts`：缓存最近一次有效 `Account` 快照并暴露只读 `latestAccount()` 及按磁盘复检（L207）的 `readCredentialsForReuse()`。
  - `src/live/hyperliquid-account.ts`：暴露只读 `publicAddress()`（仅返回公开 `0x` 交易账户地址与版本，绝不暴露私钥）。
  - `src/asset/{types,ledger-read,sync,positions-service,store}.ts`：支持可选 `credentialFallback` 内存动态回退（零 `asset.sqlite` 写入或 DDL 变更），并暴露只读 `readGateCredentialForReuse()`（仅读资产自有连接，杜绝循环引用）。
  - `src/service/global-risk.ts`：`VenueMarginItem` 新增可选只读元字段（`accountMode`、`reuseSource`、`uidMasked`、`permissionDenied`），接入 `gateMargins` 并在内部仅按 `uidHash` 与 `native-spread:gate` 去重（绝不把 `uidHash` 输出到 HTTP）。
  - `src/service/cockpit-http.ts`、`src/service/cockpit-wiring.ts`、`src/service/module-registry.ts`、`src/service/domain-assembly.ts`、`src/security/step-up.ts`：挂载会话专属 `GET /api/credential-reuse` 与 `POST /api/credential-reuse`（纳入 `EXACT_WALLET_CREDENTIAL` 二次认证保护；只读令牌一律 `403`），升级 `cockpit` 模块声明为带 `run`/`beginStop` 的后台受管循环。
- **前端新增与修改**：
  - 新增 `web/src/settings/credential-reuse-form.ts`、`web/src/settings/CredentialReusePanel.tsx`、`web/src/settings/credential-reuse.css` 并挂载至 `web/src/settings/SettingsPage.tsx`。
  - 更新 `web/src/overview/{overview-model.ts,OverviewPage.tsx,overview.css}` 与 `web/src/asset/AssetConnections.tsx`。
- **测试与文档**：
  - 新增 `test/credential-reuse.test.ts`、`test/gate-margin-cache.test.ts`、`web/test/credential-reuse-form.test.mjs`，扩展 `test/global-risk.test.ts`、`test/read-token.test.ts`、`test/security-audit.test.ts`、`test/asset-sync.test.ts`、`test/asset-positions-service.test.ts`、`web/browser/credential-reuse.test.mjs`；同步更新 `docs/module-index.md` 与 `docs/frontend.md`。

### 7.3 失败路径与回滚方案
1. **超时与并发保护（L206）**：
   - 所有 Gate 外部只读请求均使用 `src/any-signal.mjs` 的 `anySignal([stopSignal], 8_000)` 组合取消与 8 秒超时，严禁 `AbortSignal.any()`；每槽位维护单飞锁防止重复并发。
2. **凭据吊销与轮换（L207）**：
   - 每次读取均核对源凭据版本/文件指纹；一旦源凭据被删除、轮换或复用开关切为 `off`，`snapshot()` 同步清空内存保证金缓存与模式探测缓存，绝不残留旧账户数据。
3. **鉴权与权限拒绝（L209）**：
   - 遇 HTTP 401/403 或 `INVALID_KEY` / `INVALID_CREDENTIALS` / `INVALID_SIGNATURE` / `FORBIDDEN` / `IP_FORBIDDEN` / `ACCOUNT_LOCKED` 时，先在 `auto` 模式下自动尝试下一兼容候选源；若全部候选源均失败，立即将缓存中的全部数值字段清为 `null`，设置 `permissionDenied: true`、`level: 'danger'` 与明确中文诊断，并退避 120 秒。
4. **未开通 CrossEx、经典逐仓与上游故障**：
   - `gate-crossex` 仅在所有候选均返回未开通（`CROSSEX_ACCOUNT_NOT_EXIST` / 404）且无鉴权拒绝、无瞬态故障时静默标为未开通；主源 401/403 不会被备源 404 吞成未开通，且采样 `updatedAt` 锚定请求发起时刻（L049）；CrossEx 活跃快照严格更新恢复时同步复位既有拒绝态。
   - Gate 经典期货账户总权益优先采用 `total + unrealised_pnl`，初始/维持保证金保守取全仓与逐仓/委托保证金较大值，避免逐仓仓位下全仓零值掩盖高保证金占用；Bybit UTA `accountIMRate`/`accountMMRate` 恒按小数比无条件乘以 100 换算百分比。
   - HTTP 429 / 5xx / 网络超时保留上次同版本有效快照，超 90 秒标 `stale: true`（`warn`），并按 60 秒 → 120 秒退避。
5. **非白名单绑定与风险确认拦截**：
   - 任意未知消费端、非法源或禁止的策略交易写复用均返回 `400 invalid_reuse_binding`；`asset:gate` 或 `asset:bitget` 启用交易密钥只读缺少 `confirmTradeKeyRead: true` 返回 `400 confirm_required`；只读令牌访问 `/api/credential-reuse` 一律 `403 read_only`。
   - 若 `<dataDir>/credential-reuse.json` 损坏、超限或为符号链接，安全降级为全部可选复用关闭（`off`）并在设置页暴露异常提示，不阻塞服务启动。
6. **无损回滚至 `v0.325.0`**：
   - 直接切换回 `v0.325.0` 即可；数据目录中残留的 `credential-reuse.json` 不被旧版本读取，既无库表迁移也不影响任何已有配置或密钥。

### 7.4 范围外事项
- 不支持任意策略间自动共享下单交易密钥（例如 CrossEx、原生跨所、除息套利之间严禁自动互通写密钥，避免账户模式冲突、API 钱包 nonce 冲突与 L205 持仓归属混淆）。
- 不修改 `asset.sqlite` 数据库结构，动态复用绝不向 `connections` 表写入任何明文或密文凭据。
- 不向只读令牌开放 `/api/credential-reuse`（GET/POST 均返回 `403`）。
- 不更改 `#/crossex` 页面原有的 Gate 倒数保证金率展示口径。

---

## 8. DEX 双边/预测挂单急停闭环与反向合约资产敞口折算（2026-12-27，R3，回滚版本 v0.392.2）

### 8.1 要改变的用户可见行为
1. **全局急停覆盖 DEX `double-maker` 与免会话冲突 M2 `maker` 撤清确认（P0-2）**：
   - 触发全局急停时，`cockpit-wiring.ts` 同步读取 `GET double-maker`，若 `double-maker` 已启用或存在活跃/未决委托，发送 `POST double-maker/config { enabled: false }` 驱动在簿开仓单立即撤销，并通过 `confirmStopCount` 轮询确认无残留活跃/未决委托；未撤清或超时一律报 `status: 'unknown'`（`allConfirmedStopped = false`）。
   - 当 `GET maker` 超时/失败（`makerMissing === true`）或缺少会话字段时，急停改调免浏览器 `sessionId` 冲突的 `POST maker/stop { emergency: true }`（不再误调 `POST maker/config { on: false }` 触发 409 `session_conflict`），且等待实盘撤单完成并轮询确认实盘活跃挂单与 `pendingReconcilePairs` 清零，未撤清报 `unknown`。
2. **总览驾驶舱纳入 DEX M2 `maker`、`double-maker` 与 `order-bench`（P0-2）**：
   - `GET /api/risk/overview` 从 DEX `overview-summary` / `report-summary` 聚合 M2 实盘 `maker`、`double-maker` 与 `order-bench` 的运行态、熔断态、在途/待核委托计数（`pendingCount`）、待人工/单腿/ADL 异常计数（`attentionCount`）及双腿实盘名义敞口（观察盘模式不计入实盘敞口）。
3. **资产持仓兜底分支的反向合约 USD 名义额折算与缺失标记（Quant P1-10，L228）**：
   - `global-risk.ts` 在消费 `cachedAssetPositions` 补齐未被自动策略占用的交易所持仓时，严格核验 `notionalCurrency` 是否为 USD/稳定币口径；对 Bybit `inverse` 等币本位反向合约（`quantityUnit === 'USD'`，`notionalCurrency` 为标的币种），采用 `|quantity| × contractSize` 的真实 USD 名义额，或按有效的 USD 口径 `markPrice` 折算；若既非 USD 名义额又无法折算为 USD，则调用 `exposure.markMissing(sym)` 将该标的标为 `partial: true`（至少 `warn`），绝不把标的币数量误作美元名义额。

### 8.2 影响面与待改文件
- `src/service/cockpit-wiring.ts`（DEX 急停 `double-maker` 关停轮询确认与 `maker/stop` 免会话冲突急停路径，严守不导入 `src/varlighter/**`）。
- `src/service/global-risk.ts`（DEX `maker` / `doubleMaker` / `orderBench` 只读聚合与资产兜底分支 `notionalCurrency` / 反向合约 USD 折算及 `markMissing`）。
- `src/varlighter/{engine,maker-engine,maker-paper}.ts` 与 `src/dex/host.ts`（`overviewSummary` / `reportSummary` 补充字段、`maker/stop` 应急停机与撤单等待、`double-maker/config` 关停即时驱动撤单）。
- `test/{kill-switch-confirmation,global-risk}.test.ts` 与 `docs/{global-risk,dexspread,varlighter}.md`。

### 8.3 失败路径与回滚版本
- **失败路径**：DEX 任一子策略停机写入失败报 `failed`；IPC 应答丢失、`GET maker` / `GET double-maker` 持续不可达、或在有界轮询窗口内仍有在途/待核实盘挂单未撤清时一律报 `unknown`（`allConfirmedStopped = false`）；资产反向合约缺 USD 数量与 USD 标记价时诚实记入 `exposure.markMissing(sym)`，不静默填 0。
- **回滚版本**：**`v0.392.2`**（同时兼容 `v0.392.1` 与 `v0.391.2`）。不修改 `risk-control.sqlite`、`asset.sqlite`、`varlighter.sqlite` 表结构，也不修改 `config.json` / `secrets.json` 键集合，可直接无损回退。

### 8.4 范围外事项
- 全局急停不自动对 DEX 已成交持仓发起市价强平，仅关停自动策略并撤销在簿挂单。
- 不新增外网请求，`GET /api/risk/overview` 保持 100% 本地内存/IPC 有界只读。
