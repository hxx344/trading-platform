# DEX 下单测速与实盘下单计时口径修正审查

2026-12-02，R3（修正下单测速与实盘遥测分段计时边界：`src/varlighter/orders.ts` 将 Entropy `tSendStart` 与 Lighter `tSendStart` 移至 `beforeSend()`/`signal.throwIfAborted()` 之后并去掉 WS 分支重复序列化，且将 Lighter `t0` 移至 `serial()` 队列外部以覆盖 nonce 排队耗时；`src/varlighter/order-bench.ts` 与 `src/varlighter/views.ts` 新增 `setupMs?: number | null` 记录并发基线/模式/`warm()` 启动预热耗时，并在每笔循环中把 `pauseAbortable(intervalMs)` 之后至 `trader.place()` 前的校验、算单与 `PRAGMA synchronous=FULL` 落盘 `prePlaceMs` 计入 `prepMs` 与 `totalMs`；`src/varlighter/live.ts` 与 `src/varlighter/engine.ts` 通过 `LiveDeps.monoNow` 将 `sendBatch` 中取凭据、绑定校验与 `saveLiveIntent` 落盘耗时 `prePlaceMs` 经 `apply(..., prePlaceMs)` 叠加至实盘订单 `prepMs` 与 `totalMs`，`resolvePending` 查单补录保持 `0`；`web/src/varlighter/VarLighterOrderBench.tsx` 展示 `启动预热`、`准备 P50` 与表头口径提示）。基线 `35c102a`（`v0.149.0`），目标发布 `v0.149.1`，回滚版本 `v0.149.0`（无 SQLite 表结构及配置键改动，只新增可选字段 `OrderBenchRunView.setupMs`，旧版 `v0.149.0` 直接忽略该字段无损回退）。

范围（相对 `35c102a` / `origin/main`）：

- 后端执行与测速：`src/varlighter/{orders,order-bench,live,engine,views}.ts`
- 前端展示与预览：`web/src/varlighter/VarLighterOrderBench.tsx`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/{dex-orders,dex-order-bench,dex-live}.test.ts`、[dexspread.md](../dexspread.md) 第 43 节、本审查记录
- 提交：`fcc9cba`、`f860e74` 与本条审查记录提交

两轮独立只读审查（每轮新开只读 `research` 子代理，上下文与作者隔离；第 2 轮逐项核查第 1 轮全部问题已真实闭环，结论为 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**，达到 R3 合并门槛）：

1. **第 1 轮（相对 `origin/main` `35c102a` 的 `fcc9cba` 差异与上下游调用链审查）**：结论为 **`0 P0 / 0 P1 / 1 P2 / 2 P3`**（补齐测试缺口与守卫收紧）。
2. **第 2 轮（针对增量差异 `fcc9cba..f860e74` 及第 1 轮全部问题闭环情况的独立复审）**：确认第 1 轮 P2 与两条 P3 已全部闭环，无新增缺陷，结论为 **`通过（0 P0 / 0 P1 / 0 P2 / 0 P3）`**。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P2 | `test/{dex-orders,dex-order-bench,dex-live}.test.ts` 对新增计时口径缺少几处失败/回退分支断言：Lighter WS `sendTx` 返回 `unavailable` 回退 HTTP、`serial()` 排队后被 `beforeSend` 拦下 `notSent` 并重置 `nonce`；测速 `trader.place` 抛错 / `unknown` 带计时、`setup` 被中止 `setupMs === null`；实盘 `placeBatch` 部分 `unknown` 后由 `resolvePending` 补录不叠加 `prePlaceMs` 及未传 `monoNow` 兼容边界 | **已修（`f860e74`）**：三组测试文件补齐全部失败、回退、中止与兼容边界断言并重跑全绿（`164/164`） |
| R1 P3-1 | `web/src/varlighter/VarLighterOrderBench.tsx:540` 仅检查 `run.setupMs !== null && run.setupMs !== undefined`，若脏历史写入非数字或 `NaN` 会显示「启动预热 —」 | **已修（`f860e74`）**：收紧为 `typeof run.setupMs === 'number' && Number.isFinite(run.setupMs)` |
| R1 P3-2 | `test/dex-live.test.ts:2920` 用例注释写「双腿并发平仓」，实际调用 `openMode: 'parallel_ioc'` 并发开仓 | **已修（`f860e74`）**：更正注释为并发开仓（`parallel_ioc`），并随同补充并发平仓部分 `unknown` + `resolvePending` 校验 |

独立审查确认无误的核心边界与兼容性：

- **发送与未知结果不变量（L039/L212）**：`EntropyExecStream.postAction` 与 `LighterPrivateStream.sendTx` 在 `!sendAttempted` 前异常/中止保持 `notSent`，进入 `socket.send` 后异常或断线一律 `unknown` 绝不回退 HTTP 重发；`unavailable` 回退 HTTP 时显式重置 `tSendStart = null` 并在重过 `beforeSend` 后重新打点，确保 `prepMs` 与 `httpMs` 分界在 WS 与 HTTP 下严格一致。
- **队列、落盘与间隔隔离**：Lighter `t0` 移至 `serial()` 外部后各变量均为单次调用局部状态，并发多笔互不串扰且超时/拦截均可正确计数等待耗时与重置 `nonce`；`order-bench.ts` 的 `tProbeStart` 位于 `pauseAbortable(intervalMs)` 之后、`setupMs` 与每笔独立、且 `prePlaceMs` 覆盖落盘但不双算发单后保存结果；`live.ts` 中仅 `sendBatch` 累加 `prePlaceMs`，`resolvePending` 保持 `0`。
- **回滚与执行面隔离**：未修改 SQLite 表结构、`liveRuntime`/`liveSettings`/`orderBenchPending` 等状态键；回滚至 `v0.149.0` 时旧版自动忽略历史里的 `setupMs` 字段。未增加任何 `src/service/*` 导入。

已运行：

- 在最终代码提交 `f860e74` 上实测通过：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
  - `pnpm build:web`：Vite 8.2.2 构建（2160 modules）通过（exit 0，构建于 `VarLighterOrderBench.tsx` 最终版 `f860e74` 之后）。
  - `node --test test/dex-orders.test.ts test/dex-order-bench.test.ts test/dex-live.test.ts web/test/varlighter-form.test.mjs`：**164 项全部通过**（0 失败，0 跳过）。
  - 第 2 轮独立复审同时实测 `test/dex-arb-adaptive.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-livekeys.test.ts`、`test/agent-proof.test.ts`、`test/varlighter.test.ts` 共 **111 项全部通过**。
- 在第 1 轮代码提交 `fcc9cba` 之前完成并通过（`src/` 逻辑在 `f860e74` 未再修改）：
  - `node deploy/component-digests.mjs .`（`EXECUTOR_HAS_VARLIGHTER=false`）。
  - `scripts/dev-varlighter.ts --port 4739` 本地预览服务下的浏览器验收（`1280×900` 与 `390×844` 双视口静态、`390` 横向滚动不溢出及结清旧记录后实发 2 笔 Entropy NVDA 测速，0 条 Console/CSP 报错；第 2 轮 `f860e74` 仅收紧 `VarLighterOrderBench.tsx:540` `typeof`/`Number.isFinite` 守卫后已重过 `pnpm check` 与 `pnpm build:web`，未再重启浏览器）。

未运行：

- 全仓 `pnpm test`、Linux 安装测试 `deploy/test-install.sh` 与真实 `systemd` 验收（Windows 本机不适用 POSIX 权限/服务语义，交由分支与主线 GitHub Actions Ubuntu CI 运行）。
- 线上服务器更新后的真实交易所下单测速 `setupMs`/`prepMs` 与实盘 `prepMs` 实测。
