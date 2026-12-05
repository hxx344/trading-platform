# Aster 接针（`aster-wick`）新模块审查记录

- 日期：2026-12-05
- 分级：R3（新增实盘交易模块、Aster 专用挂单/平仓与 Binance 同步对冲资金路径、同账户 L205 隔离、独立状态库 `aster-wick.sqlite` 与交易请求回执接口）
- 基线提交：`b3d0d71`（`v0.179.0`）
- 回滚版本：`v0.179.0`
- 目标版本：`v0.180.0`
- 设计参考：[aster-wick.md](../aster-wick.md)、[frontend.md](../frontend.md)

## 变更范围

- 后端核心：`src/aster-wick/{types,store,binance-feed,scanner,quoter,hedger,unwinder,engine,http,module}.ts`、`src/service/aster-wick-config.ts`
- 交易所连接器与执行入口接入：`src/aster/trading.ts`、`src/connector.ts`、`src/live/binance.ts`、`src/service/stream.ts`、`src/execution-entry-modules.ts`、`src/native-spread/{execution-module,executor-runtime,module}.ts`
- 服务配置、生命周期与路由注册：`src/service/{config,module-config,executor-modules,oil,feishu-alerts,independent-trade-requests,main}.ts`、`src/http.ts`、`src/shell-view.ts`、`src/trade-request.ts`
- 前端与预览：`web/src/{AsterWickPage.tsx,aster-wick-form.ts,App.tsx,route-parse.ts,workspace-nav.ts,module-switch-form.ts,domain-trade-requests.ts,DomainTradeRecovery.tsx,styles.css}`、`scripts/dev-aster-wick.ts`
- 测试与文档：`test/aster-wick.test.ts`、`test/{module-switch,workspace-nav,read-token}.test.ts`、`AGENTS.md`、`docs/{aster-wick.md,frontend.md,live-results.md}`、本文件

## 独立审查轮次

### 第 1 轮（2 个独立只读子代理分别审后端与前端/合约）

- 后端结果：P0 `6` / P1 `6` / P2 `5`；前端与合约结果：P0 `3` / P1 `6` / P2 `4`。
- **后端关键修复**：
  - **P0-1**：`wick_orders` 新增 `accounted_qty` 与事务内 `claimOrderFillDelta()`，在 `hedger.ts` / `unwinder.ts` 与 `wick_positions` 同事务记账杜绝跨重启重复对冲/重复平仓；冷启动补全孤儿单与数据库缺失活动单的 `queryOrder` 补对冲。
  - **P0-2**：`WickUnwinder` 在首次 `await` 前同步加 `inFlightPositions` 锁；统一 `handleAsterUnwindUpdate` 单入口记账并按 `max(0, min(binanceQty, asterClosedQty) - binanceClosedQty)` 计算 Binance 差额；不确定 Aster 平仓单先经 `reconcileUncertainAsterOrder` 核对再重试。
  - **P0-3**：`WickHedger` 部分/恢复成交立即同事务计入 `wick_positions`；`reconcileUnknownHedge` 严格遵守 L039/L091/L092/L093（满 `requestValidityMs` 10s + `!sawWorkingOrder` + 连续 2 次干净 `null` + `openOrders`/`positionRisk` 核验）；接入 `binanceMaxMarketQty` 上限与极小成交折零升级 `attention`。
  - **P0-4**：真实 Aster 用户流/REST 回报硬编码走 `mode = 'live'`；实盘运行或持有未平实盘仓位时拒绝切换影子模式。
  - **P0-5**：`WickQuoter` 新增 `mergeOrderMonotonic()` + 槽位 `opToken` 防止乱序 HTTP/WS 回退终态；`-2011` 后 `queryOrder` 不再吞错；新增 `reconcileStuckSlots()`；统一锚点距离与 15 bps 裸盘口保护。
  - **P0-6**：新增 fail-closed 的 `readLocalBinanceL205(store.db, binanceAccKey)` 精确解析 `locks` 与 `native_spread_rules`（`parsed.ticket?.symbol` 且涉及 Binance）；`createBinanceConnector.allOpenOrderSymbols` 合并普通单与条件单；每拍挂单前同步校验本地 L205；`busySymbols()` 实盘运行期覆盖 `universe.active`；在 `createNativeExecution`（`prepareNative` / `startNative` / `checkManualOwnership`）统一拦截原生跨所冲突；`config.ts` 拒绝 `dedicated` 与 `oil` 共用同一 Binance `accountId` 并在 `main.ts` 加账户进程锁。
  - **P1-1..P1-6 & P2-1..P2-5**：非阻塞单飞调度与 15s/5s 自适应对账权重控制；`(closed_at, id)` 复合 `PageCursor` 分页；串行 `lifecycleQueue` + `inFlightCommands` 并发合并与 4xx `rejected` 回执持久化 + 幂等 `drainPromise` + `dbClosed` 503 保护 + 强制 `expectedSessionId`；掉出选币池时回退 `aster.limitRule` + `binance.instrument` 与无深度直走市价强平；`accountBalance` 校验布尔 `canTrade`；`config.ts` 与 `oilSwitchBlockers` 禁止在 `asterWick` 复用 `oil` 时停用 `oil`；`dismissAttention` 保持 `netPnlUsd = null` 不污染连亏/胜率；WS 热订阅、乱序 `eventTime` 拦截、死连接看门狗、5s 预热、独立 10s 用户流稳定恢复、`${symbol}:${leverage}` 杠杆门禁与错误清洗。
- **前端关键修复**：
  - **P0-1**：`pause` / `stop` / `emergency-cancel` / `unwind` 全部传入 `ScopedTradeStop`；后端 4xx 落盘 `rejected` 回执，避免 `DomainTradeRecovery` 死锁。
  - **P0-2**：`doStart` 确认弹窗后重核 `dialog.isAlive()`、`writeBusyRef`、`liveErrorRef` 与 `configRevision`/`status`/`sessionId`/`haltReason`/`liveStartBlocker`，附带 `clearHalt`、`expectedRevision`、`expectedSessionId`。
  - **P0-3**：`SettingsTab` 引入 `{ rev, cfg }` 草稿基线、修订冲突提示条、`liveError` 禁用与在途编辑保留 `dirty`。
  - **P1-1..P1-6 & P2-1..P2-3**：`HistoryTab` 复合字符串游标、`AbortController` + 代次防竞态、单次去重、401 登出、错误提示条、`.vl-chart.small` 固定高度与空态文案对齐；`aster-wick-form.ts` 严格校验无效标的/数量上限/长度/`sumUsd <= maxSide * 2`/`shrinkTriggerBps < tierBBps1`、`liveTodayStats` 日亏拦截、保留小数精度；禁用实盘中切影子；`doForceUnwind` 强平前新鲜复核；统一 `.vl-seg` + `aria-pressed`、修正 `Metric` 色调、危险红框 `.aw-metric-danger`、可控 `<details>` 与服务端时钟 `data.at`。

### 第 2 轮（新开独立只读子代理，复核第 1 轮修复与新增路径）

- 结果：P0 `4` / P1 `6` / P2 `5`（第 1 轮前端 P0/P1 与后端 P0-6 L205 全部确认关闭）。
- **全部已修**：
  - **P0-1**：`WickQuoter` 增加 `cancelAllEpoch`、`inFlightOps`、`slot.pendingCancel`，`placeSlotInner` 落盘后若在途期间发生撤单立即补撤，`reconcileAll` 每拍复核 `cancelAllEpoch`，`stepOnce` 对 `paused`/`halted` 残留挂单持续兜底清撤。
  - **P0-2**：`WickUnwinder.evaluatePosition` 在 `await aster.depth` 后事务内重读校验再转 `unwinding`；`checkAndFinalizeClosed` 确认残留 Maker 终态后再事务内原子收口 `closed`；`applyUnwindReportInternal` 永不将 `closed` 回退为 `unwinding`。
  - **P0-3**：`forceUnwind` / `evaluatePosition` / `checkAndFinalizeClosed` 与前端按钮全面禁止对 `hedging` 强平；`checkNakedExposureWatchdog` 改按剩余净腿 `sub(remAster, remBin)` 计算裸露敞口。
  - **P0-4**：`pause()` / `stop()` 拒绝 `halted` 状态并清空 `lossCooldownUntil`；前端在 `halted` 时禁用「停止」按钮。
  - **P1-1..P1-6 & P2-1..P2-5**：冷启动满额恢复的 `hedging` 仓位自动晋级 `hedged`；`cancelSlot` 保留 `unknown` 10s 保护且 `reconcileStuckSlots` 允许卡滞 `canceling` 经 2 次干净 `-2013` 释放；实盘预检非 `ContractError` 异常包装为 `409 preflight_failed` 落盘 `rejected` 回执；`BinanceBookFeed` 用 `Map<WsLike, string[]>` 同步热订阅列表保证重连不丢币；`reconcileUnknownHedge` 多仓聚合净仓核验且同标的有兄弟异常/在途对冲时 fail-closed；`start()` 先扫池启流再置运行态且 `start('shadow')` 拦截未终结实盘挂单；新增 `store.bindOrderPosition` 防覆写 `filled_qty`、`equityCurve` 剔除 `net_pnl_usd IS NULL`、补全异步 `.catch(...)` 与 `急停全撤` 按钮禁用态对齐。

### 第 3 轮（新开独立只读子代理，复核第 2 轮修复）

- 结果：P0 `1` / P1 `2` / P2 `3`（第 2 轮 P0-2、P0-3、P1-1、P1-3、P1-4、P1-5、P1-6 均确认关闭）。
- **全部已修**：
  - **P0-1**：`WickQuoter.cancelSlot` 同样纳入 `trackOp(inFlightOps)` 确保 `cancelAll()` 等待已在途撤单完成；`WickEngine.stop()` 若仍有未确认终态实盘挂单则保持 `paused` 继续补撤对账，绝不进入 `stopped`。
  - **P1-1**：`cancelSlotInner` 的 `beforeSend` 遇到 `status === 'unknown'` 不再覆写为 `'canceling'`，且 `-2011` + `-2013` 判定同时检查 `order.status === 'unknown' || latestDb.status === 'unknown'`；修正对应单测分别真正覆盖 `unknown` 干净 `null` 与已知单 `ECONNRESET`。
  - **P1-2**：`pause()` / `stop()` 引入 `assertNotInterrupted(myGen)`，在每次 `await` 后复核 `halted` 与 `lifecycleGeneration`，杜绝并发 `enterHalted()` 被覆盖。
  - **P2-1..P2-3**：`checkAndFinalizeClosed` 非 `missing` 终态撤单同步落盘 `closedAt`；`start()` 将在途持仓标的并入 `feed.setSymbols(...)`；`ensureLeverages` 补挂 `.catch(...)`；补齐平仓期裸露看门狗、并发 `halted` 防覆盖与 `stop()` 挂单保护的真实回归测试。

### 第 4 轮（新开独立只读子代理，最终 R3 放行复核）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `2`）。
- 第 4 轮指出的 2 条 P2 已在提交前顺手补齐：
  - **P2-1**：`test/aster-wick.test.ts` 中 `quoter3` 改为全 6 槽同时在途撤单并断言 `secondRes.failed === 0`，消除测试空转。
  - **P2-2**：`WickQuoter.cancelAll` 增加有界 3 轮 `inFlightOps` 等待与尾扫确认，消除双并发 `cancelAll` 紧跟 `placeSlot` 时的提前返回。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过。
- 组件边界：`node deploy/component-digests.mjs .` 通过（临时 `.*-sha256` 文件已清理）。
- 定向单测（Windows 本机）：`test/aster-wick.test.ts`（16/16 覆盖全部 R3 故障路径）、`test/native-spread.test.ts`、`test/module-switch.test.ts`、`test/workspace-nav.test.ts`、`test/feishu-alerts.test.ts`、`test/live-binance.test.ts`、`test/aster-unwind.test.ts`、`test/trade-request-contract.test.ts`、`test/trade-request-main.test.ts`、`test/trading-module-manifest.test.ts`、`test/trading-module-http.test.ts`、`test/executor-modules.test.ts` 全部通过。
- 浏览器双视口验收（`node scripts/dev-aster-wick.ts --port 4739`，`1280×900` 与 `390×844`）：四个页签交互、`.vl-seg` 筛选、`<details>` 展开收起、黑名单非法标的拦截、`<EquityChart>` 高度与移动端布局均通过，两视口零横向溢出、零内联 `[style]`、零 console/pageerror/CSP 报错。
- 未在 Windows 本地执行：Linux 全量 `pnpm test`、POSIX 权限/锁测试、`deploy/test-install.sh` 与 systemd 验收（交由推送后的 GitHub Actions Linux CI 门禁完整验证）；真实 Aster 与 Binance 实盘账户的小额端到端实测（已登记 [live-results.md](../live-results.md) 与 [aster-wick.md](../aster-wick.md) 第 8 节）。
