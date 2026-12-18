# 全平台总览驾驶舱、跨策略风控聚合与一键全局急停（R3）

本文档定义交易平台的全平台风险总览驾驶舱（`#/overview`）、跨策略账户/标的/保证金/DeFi 敞口聚合以及一键全局急停（Kill Switch）的架构、接口契约、失败路径与回滚方案。

- **风险等级**：R3（直接涉及全平台策略暂停、在途委托撤销、资金风控聚合与独立状态库持久化）
- **回滚基线**：`v0.310.0`（独立新建 `risk-control.sqlite`，不修改主库 `executor-live.sqlite` 或任何既有模块库表结构，回退至 `v0.310.0` 零迁移、无损）

---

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
- **不替代独立 L205 仲裁器写路径**：L205 账户/标的占用锁与配额设置由独立的 `/api/risk/l205*` 模块负责，总览驾驶舱仅做只读兼容展示与缺席降级。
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
| `executor-jobs` | 执行器未结束双腿任务 | 对 `executor.unfinished()` 逐一 `requestStop` | 有停止请求成功标 `cancelled`，任一失败标 `failed` |
| `cex-wick` | CEX 接针（Gate/Bitget→Binance） | 运行/暂停/有挂单时调用 `emergencyCancel`（停开新单 + 全撤挂单 + 撤 Maker 平仓单） | 出现 `cancel_pending` 或撤单残余明确标 `failed` |
| `apyx-exec` | Apyx 脱锚执行（CoW/Kyber） | 运行/暂停/待自动恢复/有在途买单时调用 `emergencyCancel` | 进入 `halted` 且撤单完成标 `cancelled`，不可用/抛错标 `failed` |
| `apyx-flash-loop` | Apyx 循环贷（Morpho） | 运行/暂停时调用 `stop`；待自动恢复时调用 `cancelAutoResume` | 确认停机标 `paused`，不可用/抛错标 `failed` |
| `crossex` | CrossEx 跨所全仓 | 活动任务调用 `control(action: 'stop')` 并中止 RPI 挂单 | 账本阻塞或失败标 `failed` |
| `exdiv-arb` | 除息套利 | 关闭全部已启用自动规则与 KORU 自动调仓 | 降级或失败标 `failed`；存在在途任务时如实提示 |
| `options` | Bybit 期权 | 关闭定时自动开仓（`autoOpen: false`）、停止活动任务并撤销活动 RFQ | 未启动降级或任一停单/撤 RFQ 失败标 `failed` |
| `mev` | MEV 套利 | 实盘态调用 `mev.views.stop` 退回观察模式 | 确认退回观察标 `paused`，失联/超时标 `unknown`/`failed` |
| `dex` | DEX 价差（IPC 转发，若启用） | 经 `dex.forward.page` 关闭实盘/剥头皮/挂单/自适应套利并全局暂停（遵守四进程隔离，不导入 `src/varlighter/`） | 遇 `DexOutcomeUnknown` 或超时明确标 `unknown` |

---

## 4. 统一风险水位分级规则

| 级别 | 资产与数据新鲜度 | 策略健康 | 保证金与 DeFi 健康因子 | 告警与急停 |
| --- | --- | --- | --- | --- |
| `danger` | 资产读取故障 | 任一策略 `error` / `attention`（残腿或待人工核对）或熔断 `halted` | 维持保证金率 `>= 75%`、保证金使用率 `>= 85%`、触发保证金守卫、DeFi `HF <= 1.15` 或投影 LTV 达紧急减仓线 | 存在未确认 `P0` 告警、L205 活跃冲突、或最近一次急停为 `partial`/`failed` |
| `warn` | 资产数据陈旧或部分缺失、跨策略数据存在缺口 | 存在暂停/非正常停机或未决在途任务 | 维持保证金率 `>= 55%`、保证金使用率 `>= 70%`、DeFi `HF <= 1.30` 或投影 LTV 超过常态安全目标或预言机偏斜 | 存在未确认 `P1` 告警 |
| `normal` | 正常 | 正常或空闲 | 均在安全阈值内 | 无高危待确认告警 |

### 4.1 不计入的模拟模块与手动仓位

- 模拟、观察、影子运行的模块仍列在健康度矩阵里，灰显并标“不计入”（`simulated: true`），不进入 `strategySummary` 的各项计数，也不参与策略定级；`strategySummary.simulated` 是这类模块的个数。判定口径：CEX 接针 `mode !== 'live'` 或 `observeOnly` 且无实盘仓；Apyx 脱锚与循环贷为观察模式、未 `halted` 且无实盘仓、无实盘挂单、无在途链上交易（`pendingApproves`/`pendingVaultTxs`/`pendingFinalityTxCount` 及循环贷实盘 `prepared`/`inflight` 交易）、无读取或链上/钱包错误（含循环贷 `wallet.lastError`，循环贷另需链上健康因子正常且未陈旧）；MEV 非实盘且无故障、无非手动停机（`haltReason` 为空或「用户停止」）、无未结链上交易或预留 Gas；资金费组合始终是模拟组合。仍有实盘残留、真实停机或链上未决时照常计入并保留保证金/守卫/错误告警。
- 影子、观察模式下的挂单、持仓、规则和任务一律不计未决、待人工或敞口；CEX 接针无实盘残留的影子模式不上报保证金水位，停用的交易所不计。除息套利只统计 `mode !== 'shadow'` 的仓位、规则和任务。
- 原生跨所在页面标记为手动的未配对仓位（`unmatched[].manual === true`），仍计入分标的净 Delta 和总敞口，在 `symbolExposures[].manualNetUsd` 单列，但敞口定级按扣除手动部分后的净额计算，也不计入“未配对/待核”。资产账本缓存同所同向的仓位照常去重（`hyperliquid` `xyz` 匹配 `hl-xyz`/`xyz`、`io` 匹配 `entropy`/`hyperliquid`、`rh-lighter` 匹配 `rh-lighter`/`rh`），不会把手动或策略仓位重复计入。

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
   - `src/asset/store.ts` 提供 `overviewSnapshot()`（同一次只读快照事务合并账本与最新单日变动，按 `PRAGMA data_version`、本进程写序号与北京时间日期失效）及 `cachedOverviewPositions()`（零缓存 O(1) 返回、跳过周期历史查库）。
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
