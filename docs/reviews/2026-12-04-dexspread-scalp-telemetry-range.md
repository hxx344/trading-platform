# 剥头皮全链路下单与链路延时按时间范围查询审查记录

- 日期：2026-12-04
- 分级：R3（新增 `varlighter.sqlite` 两张遥测表、接入 `scalp-live.ts` 旁路回调、扩展只读令牌白名单）
- 基线提交：`1033b58`（`v0.171.1`）
- 回滚版本：`v0.171.1`
- 目标版本：`v0.172.0`
- 设计参考：[dexspread.md](../dexspread.md)（第 57 节）、[frontend.md](../frontend.md)

## 变更范围

- 后端核心：`src/varlighter/scalp-telemetry.ts`（新增）、`src/varlighter/store.ts`、`src/varlighter/scalp-live.ts`、`src/varlighter/binance-scalp-feed.ts`、`src/varlighter/entropy-exec.ts`、`src/varlighter/views.ts`、`src/varlighter/engine.ts`、`src/dex/host.ts`、`src/read-token.ts`
- 只读 MCP：`tools/mcp/readonly.ts`
- 前端与预览：`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/VarLighterScalp.tsx`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/dex-scalp-telemetry.test.ts`（新增）、`web/test/varlighter-scalp-form.test.mjs`、`test/read-token.test.ts`、`test/mcp-readonly.test.ts`、`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、`docs/live-results.md`、本文件

## 独立审查轮次

### 第 1 轮（两路独立只读子代理：后端/存储/安全 + 前端/MCP/测试）

- 后端路结果：P0 `0` / P1 `1` / P2 `3` / P3 `4`。
  - **P1**：`engine.ts` 的 `link.firstFeedInWindowAt` / `firstExecInWindowAt` 命中 `res=3600` 整点桶时直接取整点 `bucketAt`，会早于 `earliestFeedAt` / `telemetrySince`。
    - 状态：**已修**。`store.ts` 新增 `earliestScalpLinkInRange`（走 `res=60` 索引 `scalp_link_hist_metric`），`engine.ts` 按分钟索引合并内存增量并补充非整点跨整点回归单测。
  - **P2-1**：`engine.ts` `nextTelemetryFlush` 在 `scalpTrader.isBusy()` 时仍推进 60 秒。
    - 状态：**已修**。改为仅在 `!scalpTrader?.isBusy()` 实际执行刷盘时推进。
  - **P2-2**：`test/dex-scalp-telemetry.test.ts` 缺少缓存命中/过期/时钟回拨失效、写盘与回填失败隔离、停服刷盘及 `flip` 其余分支测试。
    - 状态：**已修**（经第 2 轮复核补实全部真实引擎失败路径与调用计数断言）。
  - **P2-3**：`docs/dexspread.md` 第 57 节尚未回填，且工作区根目录残留 4 个临时 `.*-sha256` 文件。
    - 状态：**已修**。清理 4 个临时文件并回填全部模块文档。
  - **P3-1 / P3-2 / P3-3**：`logTelemetryError` 改用 `monoNow()`；`toStoredScalpOrder` 保留未知用途归入 `unknownRole`；`pruneScalpLinkHist` 改为分批清理并让出事件循环。
    - 状态：**均已修**。
- 前端与 MCP 路结果：P0 `0` / P1 `0` / P2 `5` / P3 `3`。
  - **P2-1**：顶部概览卡在新服加载或非 404 报错期静默回退展示内存 `latencyStats.p50TotalMs`（口径不同）。
    - 状态：**已修**。同步派生 `isLegacyTelemetry`，仅旧服 404 时回退内存口径；新服部分覆盖时同步标注「（部分覆盖）」，并消除 404 1 帧警告闪烁、明确失败态表内文案。
  - **P2-2**：`handleManualClose` / `handleDismiss` 显式调用 `telemetryRefresh()` 与 `orderActivityKey` effect 叠加触发重复请求。
    - 状态：**已修**。移除两处手动 `telemetryRefresh()`，且 `orderActivityKey` effect 通过 `telemetryPathRef` 在同帧切档时跳过重复刷新。
  - **P2-3**：MCP `view="scalp_telemetry"` 禁止 `limit=0` 且 `limit=200` 缺 90 KiB 预算裁剪。
    - 状态：**已修**。放开 `scalp_telemetry` `limit=0`（其余视图保持 `min=1`），新增 `projectScalpTelemetryView` 在 90 KiB 预算内截短最旧订单并标 `ordersTrimmedForSize`。
  - **P2-4**：前端/只读令牌/MCP 测试缺口（常量一致断言、空态、互斥/下界、90 KiB 裁剪、真实引擎脱敏）。
    - 状态：**已修**。全部补齐。
  - **P2-5**：文档回填与清理临时 `.*-sha256`。
    - 状态：**已修**。
  - **P3**：`parseScalpTelemetryView` 补检 6 个嵌套 `link` 分布对象。
    - 状态：**已修**。

### 第 2 轮（新开独立只读子代理，复核修复差异）

- 结果：生产代码（后端/前端/MCP/只读令牌）与文档均确认关闭（P0 `0` / P1 `0`），但检出 `test/dex-scalp-telemetry.test.ts` 末尾失败隔离与停服刷盘用例存在三处未实际触达 `engine` 异常分支的空测（P1），以及本审查记录文件尚未落盘（P2）。
- 处置：
  - **P1**：重写 `test/dex-scalp-telemetry.test.ts` 真实引擎用例，通过 `engine.loop()` 驱动真实 `binanceScalpFeed` WS + Entropy BBO + `POST scalp/close`，以显式计数断言 `orderWriteFailures === 1`（`pendingOrderWrites` 暂存不阻断平仓并立即失效缓存、60s 刷盘补写落库）、`histWriteFailures === 1`（`PendingLinkHist` 失败保留重试零重复计数 + 停服 `finally` 刷出当前未结束分钟且分钟/整点表总样本均精确为 2）、`backfillCalls === 1`（预置 `SCALP_LIVE_OPEN_MISSES_KEY` 触发真实回填抛错仍正常启动 200）；并在 `createScalpTrader` 回调测试中补齐 `flip` 部分成交分支。
  - **P2**：创建本审查记录文件。

### 第 3 轮（新开独立只读子代理，复核第 2 轮 P1/P2 修复）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `0`）。
- 核实 `test/dex-scalp-telemetry.test.ts`（`8/8` 通过）真实覆盖 `createScalpTrader` 全 6 条结算回调路径、真实 `engine.loop()` 的 `upsertScalpOrder` 失败暂存与补写、`pendingLinkHist` 实时合并与 `mergeScalpLinkHist` 失败保留及停服 `finally` 刷出当前分钟（`res=60` 与 `res=3600` 均精确为 2、零重复计数）以及 `backfillScalpOrders` 启动抛错隔离；核实本审查记录与 `docs/dexspread.md`、`docs/frontend.md`、`docs/live-results.md` 引用路径与改动范围一致，满足 R3 合并门槛。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过（`688ms`）。
- 组件隔离：`node deploy/component-digests.mjs .` 通过（已清理临时 `.*-sha256` 文件），`test/architecture.test.ts` 通过。
- 定向单测（Windows 本机）：`node --test --test-reporter=dot test/dex-scalp-telemetry.test.ts web/test/varlighter-scalp-form.test.mjs test/dex-feed-latency.test.ts test/dex-scalp-stats.test.ts test/dex-binance-scalp-feed.test.ts test/architecture.test.ts test/dex-scalp-live.test.ts test/mcp-readonly.test.ts` 全部通过；`test/read-token.test.ts` 20/21 通过（仅 POSIX `0o600` 文件权限断言按 Windows 限制跳过，以 Linux CI 为准）。
- 浏览器双视口验证（`node scripts/dev-varlighter.ts --port 4759`，`1280×900` 与 `390×844`）：依次切换 `1 小时 / 6 小时 / 1 天 / 3 天 / 7 天 / 14 天` 均 HTTP 200 且汇总、链路拆解、顶卡脚注、明细行同步更新，`14 天` 正常展示 `记录始于 11/24 18:09`；两视口均零整页横向溢出、面板 `[style]` 为 `0`、零 console/pageerror/CSP 报错。
- 未在 Windows 本地执行：全套 `pnpm test` 及 `test/read-token.test.ts` 的 POSIX `0o600` 权限用例（交由 Linux CI 主线门禁验证）；生产服务器 14 天长期体积与查询耗时观察（已登记 [live-results.md](../live-results.md)）。
