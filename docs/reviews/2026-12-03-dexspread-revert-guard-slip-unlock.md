# DEX 价差防倒亏回归平仓、打破 4× 滑点自锁与顺序保利升级审查

2026-12-03，R3（针对近期 DEX 价差实盘「成交少且亏损多」问题：在不回退 `v0.145.0–v0.155.0` 的 HL 合批、`parallelHedgeLimit`、`parallelDepthBudget` 实时盘口缩量、`25–50 bps` 抗漂移护盾、`parallel_ioc`/`singleLeg` 宽滑点回归平仓与分段计时的前提下，新增触发前防倒亏 `revert` 净利护栏、打破 `4 × effSlip` 入场阈值自锁及顺序保利 `1 bps` 安全退回/冷却/`closing(revert)` 升级与 UI 手动强平支持）。基线 `a430a9d`（`v0.155.0`），目标发布 `v0.156.0`，回滚版本 `v0.155.0`（无 SQLite 表结构与配置键变更）。

范围（相对 `a430a9d` / `origin/main`）：

- 后端策略与执行：`src/varlighter/{strategy,arb-adaptive,live,engine}.ts`
- 前端交互与纯函数：`web/src/varlighter/{varlighter-form.ts,VarLighterLive.tsx}`
- 测试与文档：`test/{dex-live,dex-arb-adaptive}.test.ts`、`web/test/varlighter-form.test.mjs`、[dexspread.md](../dexspread.md) 第 23/42/44 节、本审查记录

两轮独立只读审查（每轮新开隔离的 `research` 只读子代理，对照 `docs/code-review.md` 与 `LESSONS.md` `L039`/`L049`/`L054`/`L084`/`L089`/`L091`/`L092`/`L093`/`L095`/`L100`/`L110`/`L202`/`L208`/`L212` 核查源码、测试与调用链；第 2 轮确认第 1 轮全部代码 P2 与 P3 已闭环，结论为 **`PASS（0 P0 / 0 P1 / 0 代码 P2 / 2 P3）`**）：

1. **第 1 轮（相对 `7a7d305` `v0.154.0` 全量差异审查）**：结论为 **`0 P0 / 0 P1 / 5 P2 / 1 P3`**（先处置 P2 并变基到最新 `origin/main` `a430a9d` `v0.155.0`）。
2. **第 2 轮（针对 `a430a9d` 基线上全量 P2/P3 修复的独立复审）**：确认第 1 轮 5 项 P2 中 4 项代码/测试/工作区项及 1 项 P3 口径注释已彻底关闭，第 5 项文档与审查记录在本轮审查通过后立即补齐，代码层面 **`0 P0 / 0 P1 / 0 P2 / 2 P3`**（达到 R3 合并门槛）。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P2-1 | `web/src/varlighter/VarLighterLive.tsx:361-366, 398` 仍硬编码 `state === 'open'`，导致后端放开的 `closing(revert)` 手动强平在页面隐藏按钮且确认弹窗竞态失效 | **已修**：在 `web/src/varlighter/varlighter-form.ts` 导出 `canManualClosePosition`，同步用于 `VarLighterLive.tsx` 按钮展示、点击前置检查与确认回调守卫，并在 `web/test/varlighter-form.test.mjs` 补齐 9 态单测 |
| R1 P2-2 | `src/varlighter/live.ts:602-612` `revertCloseBlock` 缺报价或行情信息时 fail-open，`advance()` `!tight` 路径未校验 `room < 0` 净利底线，且非紧路径缺少退回冷却门槛 | **已修**：`revertCloseBlock` 统一校验内存冷却并对 `!a \|\| !b` / `!qa \|\| !qb` 返回明确拒绝原因（fail-closed）；`advance()` 对 `!tight` 的非单腿零平仓成交 `revert` 同样按 `room < 0` 调 `abortRevertToOpen`（5s/20s 冷却）并补单测 |
| R1 P2-3 | `src/varlighter/live.ts:1351` `escalated` 仅覆盖 `tight === true`，`parallel_ioc`/`singleLeg` 在 `sendBatch` 在途升级为 `stop`/`manual` 时会把 `retryAt` 覆写为 `+5000 ms` | **已修**：`sendBatch` 前记录 `wasRevert`，将 `escalated` 改为 `wasRevert && position.closeReason !== 'revert'`，并补 `parallel_ioc` 在途升级立即重试单测 |
| R1 P2-4 | `live.ts` `requestClose` 写库前修改状态且未在异常时回滚及保留冷却；缺少 5s 冷却、`2× unknown -> resolvePending -> abortRevertToOpen`、写库失败回滚及 `arb-adaptive` 负费/`NaN previous` 单测 | **已修**：抽出共享事务状态迁移与回滚辅助函数 `saveCloseTransition` 统一包裹 `abortRevertToOpen` 与 `requestClose`，并在 `test/dex-live.test.ts`（第 5–8 子用例）与 `test/dex-arb-adaptive.test.ts` 补齐全部边界单测 |
| R1 P2-5 | 清理 `component-digests` 产生的 `.*-sha256` 临时文件、变基到最新 `origin/main` 并回填 `docs/dexspread.md` 与 `docs/reviews/` | **已修**：临时文件已删并无冲突变基到 `a430a9d`（`v0.155.0`），已补充 `docs/dexspread.md` 第 23/42 节交叉引用、第 44 节及本审查记录 |
| R1 P3 | `strategy.ts`（`2 bps` 触发缓冲）与 `live.ts`（`1 bps` / `0 bps` 执行底线）注释口径未明晰对齐 | **已修**：于 `strategy.ts` 与 `live.ts` 对应行补充口径说明注释 |
| R2 P3-1 | `live.ts` `requestClose` 与 `engine.ts` `isCloseEvalClip` 未提前跳过 `finishPending` 持仓（若结算写库恰在恢复瞬间触发，`signalClose` 可能写一条冗余 `平仓信号` 事件，实际 `advance()` 仍优先结算且不重复下单） | **已登记（不阻塞）**：保持极简清晰状态机，无资金或下单风险 |
| R2 P3-2 | `web/src/varlighter/VarLighterPage.tsx` 总览孤儿表未从 `PositionSummary` 获取 `closeReason`，暂未展示 `closing(revert)` 手动平仓（需在「实盘准备」页或退回 `open` 后手动平仓） | **已登记（不阻塞）**：避免改动 `PositionSummary` 前后端视图结构，维持小影响面 |

独立审查确认无误的核心边界与兼容性：

- **`v0.145–v0.155` 完整保留**：`placeBatch`、`parallelHedgeLimit`、`parallelDepthBudget`/`parallelDepthProblem`、`DEFAULT_ARB_CONFIG` `25/50 bps` + `driftBuffer`、`parallel_ioc`/`singleLeg` 盈利 `revert` 的 `wide` 滑点、`monoNow`/`prePlaceMs`，以及 `v0.154–v0.155` 的飞书告警与模块开关均完整保留、无冲突。
- **防倒亏、自锁解除与防抖一致**：`strategy.ts` 触发前防倒亏仅约束 `'revert'`，不拦 `stop`/`timeout`/`manual`；`live.ts` `hasCloseFill` 扣除 `flatten` 成交量避免误关保利；`arb-adaptive.ts` `effSlip` 封顶 `+0.75 bps`（最多 `+3 bps` 入场门槛）、`slipSamples >= 6`、惩罚系数减半及 `NaN`/`Infinity` 全守卫；`engine.ts` 在冷却抑制 `revert` 期间用 `{ kind: 'hold' }` 喂入 `settleStopAfter` 消除刷库并维持 `pendingStops` 防插针窗口。

已运行：

- 最终代码与测试版本验证通过：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
  - `pnpm build:web`：Vite 8.2.2 构建（2168 modules，`412ms`）通过（exit 0；`web/` 源码自此次通过后未再改动）。
  - 14 份 DEX 与前端测试文件（`test/{dex-orders,dex-live,dex-arb-adaptive,varlighter,dex-spread-hotpath,dex-fast-pipeline,dex-service,dex-hyperliquid,dex-order-bench,agent-proof}.test.ts` 与 `web/test/{varlighter-form,varlighter-arb-form,varlighter-arb-viz,api}.test.mjs`）：通过（exit 0；其中 `test/dex-service.test.ts` 在 Windows 下按平台跳过 3 项 Linux 库锁用例，交由 Ubuntu CI 核验）。

未运行：

- 独立浏览器预览截图验收（前端仅在既有「平仓」按钮增加 `closing(revert)` 布尔放行与 1 行参数提示文案，已由 `canManualClosePosition` 单测与 `pnpm build:web` 覆盖）。
- 全仓 `pnpm test`、Linux `install.sh` / `systemd` 与 `test/dex-service.test.ts` 跳过的 3 项库锁用例（由 GitHub Actions 分支与主线 CI 执行）。
- 线上真实账户升级 `v0.156.0` 后的实盘成交与滑点观测。
