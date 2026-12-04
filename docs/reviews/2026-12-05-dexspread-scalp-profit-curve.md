# 剥头皮盈利曲线与 90 天平仓流水持久化审查记录

- 日期：2026-12-05
- 分级：R3（新增 `varlighter.sqlite` 平仓流水表 `scalp_trades`、挂载 `scalp-live.ts` `onFinished` 旁路持久化、扩展只读令牌白名单）
- 基线提交：`d6ab483`（`v0.176.0`）
- 回滚版本：`v0.176.0`
- 目标版本：`v0.177.0`
- 设计参考：[dexspread.md](../dexspread.md)（第 61 节）、[frontend.md](../frontend.md)、[mcp.md](../mcp.md)

## 变更范围

- 后端核心：`src/varlighter/scalp-profit.ts`（新增）、`src/varlighter/store.ts`、`src/varlighter/views.ts`、`src/varlighter/engine.ts`、`src/dex/host.ts`、`src/read-token.ts`
- 只读 MCP：`tools/mcp/readonly.ts`
- 前端与预览：`web/src/svg-plot-geometry.ts`、`web/src/svg-plot.tsx`、`web/src/varlighter/ScalpProfitPanel.tsx`（新增）、`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/VarLighterScalp.tsx`、`web/src/varlighter/varlighter.css`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/dex-scalp-profit.test.ts`（新增）、`web/test/varlighter-scalp-form.test.mjs`、`test/read-token.test.ts`、`test/mcp-readonly.test.ts`、`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、本文件

## 独立审查轮次

### 第 1 轮（两路独立只读子代理：后端/存储/安全 + 前端/CSP/MCP/测试）

- **后端/存储/安全路结果**：P0 `0` / P1 `0` / P2 `3` / P3 `4`。
  - **P2-1**：`src/varlighter/scalp-profit.ts` 的 `toStoredScalpTrade` 在仅缺 `grossFeesUsd` 或仅缺 `rebateUsd` 其中之一的残缺记录上无法保持 `grossFeesUsd - rebateUsd === feesUsd` 守恒。
    - 状态：**已修**。改为当仅有一项有限时用 `feesUsd` 互补推导另一项（`grossFeesUsd = feesUsd + rebateUsd` 或 `rebateUsd = grossFeesUsd - feesUsd`），并在 `buildLegacyScalpProfitView` 同步采用一致推导，补充单测覆盖。
  - **P2-2**：`test/dex-scalp-profit.test.ts` 缺少 `store.scalpTradesRecentDesc`、`dbTruncated=true` 引擎路径、`mergePendingScalpTrades(..., truncated=true)`、`buildScalpProfitSeries` 空数组/`withoutTop5Usd`/`medianHoldMs`/`byReason`、`downsampleScalpProfitPoints` `budget >= 8` 返前峰谷及 60s 补写再次失败保留后停服落盘测试。
    - 状态：**已修**。全部补齐真实断言与计数校验。
  - **P2-3**：`docs/dexspread.md` 第 61 节、`docs/mcp.md` 与本审查记录尚未回填。
    - 状态：**已修**。已补齐全部文档及回滚说明（`v0.176.0`）。
  - **P3-1 / P3-2 / P3-3 / P3-4**：`hours === 0` 时 `from` 取 `Math.min(earliestTradeAt, time)` 防 NTP 回拨出现 `from > to`；`scalpTradesSince` 仅在 `store.setState` 成功后赋值；`byReason` 改用 `Map` + `Object.create(null)` 防原型链键碰撞；拆出独立 `scalpProfitErrorLogMono` 日志节流。
    - 状态：**均已修**。
- **前端/CSP/MCP/测试路结果**：P0 `0` / P1 `0` / P2 `3` / P3 `2`。
  - **P2-1**：`ScalpProfitPanel.tsx` 切换时间窗/标的时因 `useLiveResource` 立即返回 `data: null`，原 `switching` 分支为死代码且每次切档闪跳 `<TableEmpty>`。
    - 状态：**已修**。新增 `cachedView` 状态缓存最近一次匹配视图，切档加载中保持旧完整视图并显示「切换中…」，新窗口请求报错时清回告警而不伪装展示旧窗口曲线。
  - **P2-2**：`mergeScalpProfitPairs` 与后端 `availablePairs` 未过滤升级前非 `binance:*|entropy:*` 旧领先源键（如 `rh:SNDK|entropy:SNDK`），选中后会触发 `/api/varlighter/scalp/profit` HTTP 400。
    - 状态：**已修**。后端 `availablePairs` 用 `parseScalpPairKey` 过滤、前端 `mergeScalpProfitPairs` 用 `parseScalpClientPair` 过滤，并补充回归单测。
  - **P2-3**：`web/test/varlighter-scalp-form.test.mjs` 的 `legacyLive` 未实际触发同毫秒合并分支，且缺少 `bandPath(step=true)` 跨零/`null`/单点/变量 `lower`/`step=false` 及 `buildScalpProfitPlotModel` 边界单测。
    - 状态：**已修**。全部补齐。
  - **P3-1 / P3-2**：对齐 `scripts/dev-varlighter.ts` 预览 `SCALP_LIVE_SUMMARY_KEY` 与 18 笔跨 18 天流水；`test/mcp-readonly.test.ts` 将 `scalp_profit` 拆出 30/30 限速循环并补 `lead_analyze` `hours: 169` 上界回归断言。
    - 状态：**均已修**。

### 第 2 轮（新开独立只读子代理，复核第 1 轮全部修复差异与文档）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `0` / P3 `2`）。
- 逐项核实第 1 轮全部 6 项 P2 与 6 项 P3 均已关闭且有真实测试覆盖；核实 `docs/dexspread.md` 第 61 节、`docs/frontend.md`、`docs/mcp.md` 与本审查记录引用路径和代码常量一致，满足 R3 合并门槛。
- 2 条 P3 顺手收尾：空态文案优先处理 `switching` 并用 `view?.symbol` 替代 `selectedSymbol`；将文档中补写周期与 Windows `0o600` 权限限制表述改为精确措辞。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过。
- 定向单测（Windows 本机）：`node --test --test-reporter=dot test/dex-scalp-profit.test.ts web/test/varlighter-scalp-form.test.mjs test/mcp-readonly.test.ts test/dex-scalp-live.test.ts test/dex-scalp-telemetry.test.ts test/varlighter.test.ts test/architecture.test.ts` 全部通过；`test/read-token.test.ts` 21/22 通过（仅 POSIX `0o600` 文件权限断言因 Windows 不支持权限位未通过，以 Linux CI 为准）。
- 浏览器双视口验证（`node scripts/dev-varlighter.ts --port 4758`，`1280×900` 与 `390×844`）：主图与水中回撤副图同步渲染与悬停联动、6 档时间窗与 `14/30 天/全部` 覆盖提示、配对筛选、「叠加毛盈亏」全部通过；两视口均零整页横向溢出、面板非浮层 `[style]` 为 `0`、零 console/pageerror/CSP 报错。
- 未在 Windows 本地执行：全套 `pnpm test` 及 `test/read-token.test.ts` 的 POSIX `0o600` 权限用例（交由 Linux CI 分支及主线门禁验证）。
