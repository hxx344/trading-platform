# 剥头皮 `trail` 退出与 `@bookTicker` 挂单量录制审查记录

- 日期：2026-12-04
- 分级：R3（新增实盘平仓状态机 `trail`、原地扩展 `ticks.sqlite` 表结构、扩展只读 `TicksView` / MCP 返回格式与前端配置校验）
- 基线提交：`dc66f87`（`origin/main` / `v0.173.0`）
- 回滚版本：`v0.173.0`（回滚前须先平掉全部 `trail` 实盘持仓，并将配置中的 `trail` 配对切回 `reverse`/`flip`/`mirror`/`hold`；`ticks.sqlite` 新增可空列直接兼容旧版）
- 目标版本：`v0.174.0`
- 设计参考：[dexspread.md](../dexspread.md)（第 30、35、45、58 节）、[varlighter.md](../varlighter.md)（第 11 节）、[frontend.md](../frontend.md)、[mcp.md](../mcp.md)

## 变更范围

- 后端核心：`src/varlighter/scalp.ts`、`src/varlighter/scalp-live.ts`、`src/varlighter/tick-store.ts`、`src/varlighter/recorder.ts`、`src/varlighter/binance-ticks.ts`、`src/varlighter/binance-scalp-feed.ts`、`src/varlighter/engine.ts`、`src/varlighter/views.ts`
- 前端与只读出口：`web/src/varlighter/varlighter-form.ts`、`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/VarLighterDetail.tsx`、`web/src/varlighter/VarLighterScalp.tsx`、`web/src/varlighter/varlighter.css`、`tools/mcp/readonly.ts`、`tools/varlighter/cache.ts`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/dex-scalp.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/varlighter-local.test.ts`、`test/mcp-readonly.test.ts`、`web/test/varlighter-form.test.mjs`、`web/test/varlighter-scalp-form.test.mjs`、`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、`docs/varlighter.md`、本文件

## 独立审查轮次

### 第 1 轮（两路独立只读子代理：后端/存储/状态机 + 前端/MCP/测试/文档）

- 后端路（R3 Backend Reviewer）结果：P0 `0` / P1 `2` / P2 `4` / P3 `0`。
  - **P1-1**：`src/varlighter/tick-store.ts` 中 `openTickReader` 仅在打开时读一次 `PRAGMA table_info(ticks)` 并固化 `NULL AS bid_qty, NULL AS ask_qty` 查询，写线程惰性迁移后长期缓存的 `TickReader` 仍返回全 `null` 挂单量。
    - 处置：**已修**。`openTickReader` 在 `!hasQty` 时于 `ticksAfter` 重查 `tableInfo`，检测到 `bid_qty`/`ask_qty` 后永久切换为 5 列语句，并在 `test/dex-ticks.test.ts` 补齐长缓存实例跨越原地迁移回归测试。
  - **P1-2**：`src/varlighter/scalp-live.ts` 的 `onLeadTick` 在 `busy === true` 时仅设 `reschedule = true` 返回，错过持仓 `trail` 在等待期先创新高再回撤的峰值更新。
    - 处置：**已修**。在 `busy === true` 分支对 `state === 'open' && !pending && exit === 'trail' && at >= retryAt` 同步调用 `updateAndCheckTrail(position, at)`（并保留 `maxHoldSec` 超时触发 `reschedule = true`），且在 `test/dex-scalp-live.test.ts` 补测 `busy` 内先创新高 `100.50` 再回撤 `100.40` 的场景。
  - **P2-1**：`src/varlighter/scalp-live.ts` 的 `finally` 在 `setImmediate(drive)` 前同时清零 `busy` 与 `reschedule`，存在 `isBusy() === false` 与 `idle()` 提前放行空窗。
    - 处置：**已修**。抽取共用 `finishCycle()` 并引入 `scheduled` 标记纳入 `isBusy()`、`idle()` 与 `manualClose` 检查，移除测试中的 `15ms` 定时等待。
  - **P2-2**：`src/varlighter/scalp.ts` 中 `parseScalpPairParams` 当输入残留 `trailBps` 时未在 `exit !== 'trail'` 下剥离该字段。
    - 处置：**已修**。保留对传入 `trailBps` 的数值范围校验，返回对象仅在 `exit === 'trail'` 时写入 `trailBps`。
  - **P2-3**：`src/varlighter/binance-ticks.ts` 的 `100ms` 同价量变节流使用墙钟 `now()`，NTP 回拨时会被误冻结。
    - 处置：**已修**。`tops` 改为保存单调时钟 `monoAt: monoNow()` 专门用于节流间隔，并在 `test/dex-binance-ticks.test.ts` 补测墙钟回拨 `-500ms` 场景。
  - **P2-4**：`test/dex-scalp.test.ts` 与 `test/dex-binance-ticks.test.ts` 缺 `trail` 断点/缺失回退、`end` 平仓以及 `0/0`、`0->正`、负量/非法串/倒挂直测用例。
    - 处置：**已修**。两份测试文件均已补全。
- 前端与 MCP 路（R3 Frontend MCP Reviewer）结果：P0 `0` / P1 `1` / P2 `2` / P3 `1`。
  - **P1**：`varlighter-form.ts`（`scalpBody`）、`varlighter-scalp-form.ts`（`parseScalpConfigForm`）在切出 `trail` 或切入 `hold`/`trail` 后仍校验已隐藏字段，且 `VarLighterDetail.tsx` / `VarLighterScalp.tsx` 未覆盖越界小数及 `exitBps` 复位，导致隐藏字段阻塞回测或保存。
    - 处置：**已修**。`scalpBody` 与 `parseScalpConfigForm` 按当前 `exit` 跳过不可用隐藏字段校验（实盘隐藏 `exitBps` 以 `triggerBps` 兜底，非 `trail` 省略 `trailBps`），`VarLighterDetail.tsx` 与 `VarLighterScalp.tsx` 切换 `exit` 时同步复位对应隐藏字段，并在 `web/test/*` 补齐边界用例。
  - **P2-1**：`VarLighterScalp.tsx` 切出 `trail` 保留合法非默认 `trailBps` 时，由于 `sameScalpConfigForm` 对原始表单整序列化对比，导致误报 `dirty` 且再切回时残留旧值。
    - 处置：**已修**。`sameScalpConfigForm` 对隐藏字段按 `exit` 归一化比对，`detectMatchingPresetId` 同步忽略隐藏的 `exitBps`，并在切出 `trail` 时重置 `trailBps: '6'`。
  - **P2-2**：`test/varlighter-local.test.ts` 与 `test/mcp-readonly.test.ts` 缺 5 列 `ticks` 与 `web/test/*` 模式切换隐藏字段测试。
    - 处置：**已修**。补充 `pull.ts` 3/5 列续拉、MCP `TicksView` 3/5 列端到端及前端隐藏字段边界测试。
  - **P3**：`VarLighterScalp.tsx:2` / `web/test/varlighter-scalp-form.test.mjs:2` 预设数注释、`tools/varlighter/cache.ts:21` / `docs/varlighter.md:156` 5 列注释及 `docs/frontend.md` 表述同步。
    - 处置：**已修**。

### 第 2 轮（独立只读复核子代理：`43c4962b`）

- 范围：第 1 轮全部修复与复验涉及的源码、测试、前端构建与文档。
- 结论：第 1 轮 8 项代码/测试/文档缺陷全部核实关闭（代码维度 P0 `0` / P1 `0` / P2 `0` / P3 `0`）；另发现 **P1（合入前版本基线漂移）** —— 本地原基于 `b6a5db5`（`v0.172.0`），`origin/main` 已前推至 `dc66f87`（`v0.173.0`，含 `binance-scalp-feed.ts` `handleTicker` 订阅确认与缺口恢复重构）。
  - 处置：**已修**。已完成向 `origin/main`（`dc66f87`）变基并解决 `src/varlighter/binance-scalp-feed.ts` 冲突（保留上游 `handleTicker` 订阅确认与缺口恢复流程，同时保留 `top`/`topAt` 可选 `bidQty`/`askQty` 解析），并将目标版本、回滚版本与文档统一对齐为 `v0.174.0` / `v0.173.0`。

### 第 3 轮（变基后独立只读复核子代理：`a980d657`）

- 范围：变基 `origin/main`（`dc66f87`）后的 `src/varlighter/binance-scalp-feed.ts` 与 `engine.ts` 合并正确性、全部 30 个变更文件范围与卫生、`v0.174.0` / `v0.173.0` 版本与回滚边界一致性。
- 结论：P0 `0` / P1 `0` / P2 `0` / P3 `1`（满足 R3 合并与发布门槛）。
  - 核实 `src/varlighter/binance-scalp-feed.ts` 完整保留上游 `SubscriptionRequest` 订阅确认、`quoteGaps` 过滤与 `RecoveryBook` 缺口恢复流程，同时无回归地附加可选 `bidQty`/`askQty`；上游 `v0.173.0`（`var-screener` 历史资金费与 `docs/frontend.md` 对应章节）未被误改。
  - P3 提示更新第 3 轮占位及「验证记录」中的 14 份测试 / `--port 4749` 端口记录；已在本轮审查记录中同步更新，不阻塞合入。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过（变基并完成版本口径调整后执行）。
- 前端构建：`pnpm build:web`（Vite 构建 `web/dist/`）通过（变基后执行）。
- 定向单测（Windows 本机，共 14 份文件）：`node --test --test-reporter=dot test/dex-scalp.test.ts test/dex-scalp-live.test.ts test/dex-scalp-stats.test.ts test/dex-scalp-telemetry.test.ts test/dex-ticks.test.ts test/dex-binance-ticks.test.ts test/dex-binance-scalp-feed.test.ts test/dex-arcus-ticks.test.ts test/dex-feed-latency.test.ts test/varlighter-local.test.ts test/mcp-readonly.test.ts test/architecture.test.ts web/test/varlighter-form.test.mjs web/test/varlighter-scalp-form.test.mjs` 全部通过（190 个用例点号全部通过，零失败，变基并更新版本号注释后执行）。
- 浏览器双视口验证：变基后重编 `pnpm build:web`，在 `node scripts/dev-varlighter.ts --port 4749` 下以 `playwright-cli` 验证 `1280×900` 与 `390×844` 宽度正常，详见 [frontend.md](../frontend.md) 末尾。
- 未运行：全仓 `pnpm test`、Linux `install.sh` / `systemd` 实机部署脚本及真实交易所实盘账户发单（其中全仓测试与 Linux 部署由 GitHub Actions CI 覆盖；真实 `NVDA`/`SNDK` 生产实盘 `trail` 表现与 2–3 天 `B`/`A` 挂单量磁盘占用增长待线上观察）。
