# DEX 价差下单热路径提速改造审查

2026-12-26，R3。变基前审查范围 `7a2dfed8..ff771d87`（`R1_SHA=9e2fc470` → `FIX1_SHA=8c4388ef` → `FIX2_SHA=ff771d87`；变基至 `bb720039` 后对应 `dd55eb9a` → `e91e3d3a` → `49a40cb7` → `e1f30fda` → `77e2a517`）。三轮独立只读 R3 审查已达成 **`PASS`（P0=0，P1=0，P2=0）**。`v0.390.3`（`77e2a517`）主线 CI 仅因 `warm-worker.ts` 2 处 `as unknown as` 触发 `pnpm lint:ts` 而未完成正式发布，`v0.390.4`（`d956ae86`）被并行 `funding-arb` 会话占用且基于 `77e2a517` 继承同一阻断；补修已在 `src/varlighter/stats.ts` 原生下沉 `snapshot()` / `static fromSnapshot()` 消除全部强转，经终轮审查 **`PASS`** 后并按 P2 消除 `.push(...arr)` 展开栈风险（本地全绿），目标发布版本更新为 **`v0.390.5`**。上线后回滚版本仍为 **`v0.390.2`**（`bb720039`；原设计基线 **`v0.390.1`** / `7a2dfed8`），无数据库结构迁移与配置格式变更。

## 涉及路径与风险

- 源码（仅限 `src/varlighter/*`，11 个文件）：新增 `warm-worker.ts`；修改 `agent-proof.ts`、`engine.ts`、`entropy-exec.ts`、`lighter-private.ts`、`live-send.ts`、`live.ts`、`livekeys.ts`、`orders.ts`、`stats.ts`、`store.ts`。
- 测试（6 个文件）：新增 `test/dex-hotpath-speedup.test.ts`；登记 `test/architecture.test.ts` 静态 Worker 白名单；同步更新 `test/dex-arb-adaptive.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-ticks.test.ts`、`test/varlighter.test.ts`。
- 文档：[docs/dexspread.md](../dexspread.md) §96 与本文件。
- 风险红线（均已核对未破坏）：`L039`、`L049`、`L054`、`L084`、`L089`、`L091`、`L095`、`L100`、`L206`、`L207`、`L209`、`L211`、`L212`。未放宽风控阈值，未改变未开实盘 300 市场 `market_stats` 订阅分层、`saveLiveIntent` 的 `synchronous=FULL` 语义、前端页面、回测、`MakerEngine`、`entropy_scalp` 及 `recording` 行为。

### 三项确认边界

1. 真实异步执行器（`orders.ts`、`entropy-exec.ts`、`lighter-private.ts`）在 `beforeSend` 前有前置 `await`，故 `postSend` 通过 `onDispatched` 严格后置到 `socket.send` / `fetchImpl` 实际发出之后（`individual` 双腿模式延至末腿发出后触发一次，未发包/拦截/抛错由 `finally` 兜底且抛错已隔离），且 `beforeSend` 自动 fail-safe 回退完整复核。
2. `withSyncSnapshot` 对同进程 `write` / `set` / `remove` 同栈立即失效（`finally` 恢复外层作用域），跨进程直接删 `live-keys.json` 在退出本同步栈后的下一次调用边界生效。
3. `warm-worker.ts` / `engine.ts` 失败按单调时钟 `5s → 10s → 20s → 40s → 60s` 有界指数退避（L089 取消不计失败、到期重入、成功清零），`pendingTerminations` `Set` 在 `close()` 全量等待在途终止，`reply.op` 双覆盖 `ok: true` 与 `ok: false` 失配拒绝（兼容未传 `op` 的旧替身）。

## 三轮审查时间线与闭环矩阵

- **首审 `7a2dfed8..9e2fc470`（`R1_SHA=9e2fc470`）**：**`CHANGES_REQUIRED`**（P0=0，P1=1，P2=6，P3=5）。
- **增量复审 1 `9e2fc470..8c4388ef`（`FIX1_SHA=8c4388ef`）**：**`PASS_WITH_P2`**（P0=0，P1=0，P2=2，P3=4）。
- **增量复审 2 `8c4388ef..ff771d87`（`FIX2_SHA=ff771d87`）**：**`PASS`**（P0=0，P1=0，P2=0，P3=3 遗留跟踪项，本次 diff 无新缺陷）。

| 轮次 | 级别 | 位置与问题 | 状态 | 闭环说明 |
| --- | --- | --- | --- | --- |
| R1 | P1 | `live.ts:1893` `flushPostSendFor` 早于真实执行器前置 `await` 与 `socket.send` 写入 | 已关闭 | `FIX1` 下沉至 `orders.ts`/`entropy-exec.ts`/`lighter-private.ts` 的 `onDispatched`（WS `socket.send` 返回后 / HTTP `fetchImpl` 发起后、等待响应前，抛错隔离），`finally` 兜底 |
| R1 | P2 | `live.ts:4043-4080` `sameSyncPrepare` 遗漏 `snapshot`/`accountMode`/`positions`/`externalBlock`/`venueProblem` | 已关闭 | `FIX1` 补齐引用与条件核对；`FIX2` 再补 `bidSz`/`askSz`（`live.ts:4049-4075`） |
| R1 | P2 | `live.ts` `stateEpoch` 6 处漏增点 | 已关闭 | `FIX1` 全部补齐 `bumpStateEpoch()` |
| R1 | P2 | `agent-proof.ts:68-72` + `engine.ts:1343` 后台补核同步抛错未隔离 | 已关闭 | `FIX1` `tryAcquireSync`/`refreshProof` 增加 `try/catch` 隔离 |
| R1 | P2 | `engine.ts` 预热失败无有界退避；`warm-worker.ts` 仅跟踪单个 `lastTerminate` | 已关闭 | `FIX1` 增加 `5s→60s` 单调指数退避（L089 不计失败）与 `pendingTerminations` `Set` 全量等待 |
| R1 | P2 | `live.ts:1820` + `livekeys.ts:259-267` 跨进程删文件与同栈快照边界未明示 | 已关闭 | `FIX1` 代码注释与 `FIX2` 后 §96 均已明确该边界并补齐嵌套/抛错/remove/跨 await/嵌套突变测试 |
| R1 | P2 | 测试魔法调用数 `=== 4` 与 `warm-worker`/交错测试缺口 | 已关闭 | `FIX1` 移除魔法数并补异步 `onDispatched` 门控测试；`FIX2` 对齐 Test 12 标题与实测范围 |
| R1 | P3 | `gapMs` 追平注释、`fastToken.deadlineAt`、`cross_zero_flip` `memo`、`reply.op`（`ok: true`）、`NotSentError` 回滚后仍记信号事件 | 4 关闭 / 1 登记 | 前 4 项 `FIX1` 已闭合；`live.ts:4274` 登记为跟踪项 |
| FIX1 | P2 | `live-send.ts:45-51` `individual` 双腿在首腿发出即触发 `onDispatched` | 已关闭 | `FIX2` 用 `Set<number>` + `fired` 延至 `dispatched.size === orders.length` 后触发一次（`live-send.ts:29-61`） |
| FIX1 | P2 | `test/dex-hotpath-speedup.test.ts` Test 12 名实不符及 HTTP/`placeBatch`/`individual` 单测缺口 | 已关闭 | `FIX2` 补齐 Test 11 `bidSz`、Test 12 `wrongErrOp`/`readLastLiveAt`/真实范围注释、Test 13 `individual`/`placeBatch`/HTTP `fetchImpl` 门控与同步抛错测试 |
| FIX1 | P3 | `warm-worker.ts` `ok: false` 路径未校验 `reply.op`、`sameQuote` 未比 `bidSz`/`askSz`、`docs/dexspread.md` §96 未同步边界 | 已关闭 | 前 2 项 `FIX2` 闭合；第 3 项随本次 §96 回填闭合 |

## 量化 I/O 指标

来源：`test/dex-hotpath-speedup.test.ts` 离线替身实测日志（`FIX2_SHA`）：

- `onTop -> place` 热路径：`liveNetSince=0`、`lstatAtPlace=1`、`sha256AtPlace=0`、`writesBeforePlace=1`（`saveLiveIntent` 唯一一次发前 `synchronous=FULL` fsync），`syncMs=16.80ms`（前两轮 `14.17ms–20.67ms`）。
- 外围 `onDepth` 链：`lstatAfterOnDepth=9`、`sha256AfterOnDepth=2`（本次未扩范围，供后续评估）。

## 组件摘要对比

对比基线 `7a2dfed8` 与 `FIX2_SHA`（`ff771d87`）；未跟踪的 `lighter-signer.wasm` / `wasm_exec.js` 两端对称以固定占位符参与哈希，临时 worktree 与 `.*-sha256` 零残留：

| 组件 | 状态 | 文件数变化 | SHA256 摘要（基线 → 当前） |
| --- | --- | --- | --- |
| `control` | SAME | 28 → 28 | `a8da90a9…715bbc` |
| `executor` | SAME | 776 → 776 | `749b6914…8c720` |
| `market` | SAME | 159 → 159 | `b79e461b…e5c8a` |
| `dex` | CHANGED | 112 → 113 | `e85fe185…46690` → `a78c58f0…cf66176` |
| `mev-worker` | SAME | 46 → 46 | `d845f0ff…9f325` |

## 验收与未运行项

- **已运行（Windows 原生）**：
  - `R1_SHA`（`9e2fc470`）：`pnpm check` 通过（`tsc` 0 错误、`architecture.test.ts` 5/5）；`pnpm build:web` 通过（`2453 modules`，`1.13s`）；46 个受影响测试文件 **855 通过 / 7 跳过 / 0 失败**（`dex-hotpath-speedup.test.ts` 修复 TS 后复跑 8/8 通过）。
  - `FIX1_SHA`（`8c4388ef`）：`pnpm check` 通过；复用 `R1` `pnpm build:web`（`web/` 未改）；12 个 R3 关联测试文件 **406/406 通过**（0 失败 / 0 跳过）。
  - `FIX2_SHA`（`ff771d87`）：`pnpm check` 通过（exit 0，`architecture.test.ts` 5/5）；复用 `R1` `pnpm build:web`（`web/` 未改）；`test/dex-orders.test.ts` 与 `test/dex-low-latency-ws.test.ts` **51/51 通过**；`test/dex-hotpath-speedup.test.ts` 与 `test/dex-live.test.ts` **127/127 通过**（`31.79s`）。
- **未运行 / CI 阻断与补修验证**：
  - `v0.390.3`（`77e2a517`）主线 CI（`51955205289`）中 `platform-plan`、`watch (fresh/upgrade)`、`install (1+3+4/2+7+9/5/6/8)`、`test (1/3/4/5)`、`web-browser (1–5)` 及 Release（`51955205083`）的 `build` 全绿；仅 `check`（`TypeScript 静态质量门禁`）与 `test (2)`（`test/lint-ts.test.ts:276`）因同一根因 `src/varlighter/warm-worker.ts:197,225` 的 2 处 `as unknown as`（基线上限 `0`）失败，Release 随 `wait-ci.ts` 退出未完成正式发布。
  - `v0.390.5` 补修与终轮审查 **`PASS`**（`#72` / `#75`）：将 `SerializedSortedBlock` / `SerializedRollingWindow` / `SerializedBaselineTracker` 与 `snapshot()` / `static fromSnapshot()` 原生下沉至 `src/varlighter/stats.ts`（`stats.ts:22-56,484-535,597-631`），`warm-worker.ts` 移除内部强转与重复映射，净删 `138` 行（`+11/-149`；终轮前 `stats.ts` `+129/-4`、两文件净 `-13`；补循环追加后 `stats.ts` `+132/-4`、两文件合计 `+143/-153` 净 `-10`），零 `as unknown as` / `as any` / `@ts-ignore`、未放宽基线。终轮只读复审 `#72` 结论 **`PASS`**（P0=0 / P1=0 / P2=1 / P3=3），其 P2（`stats.ts:514-527` 4 处 `.push(...arr)` 展开栈风险）已按 `#75` 改为循环追加；实测 `150_000` 元素 `RollingWindow.snapshot()/fromSnapshot()` 冒烟通过（`STACK_150K_OK 150000 0 35.5824`），本地 `pnpm lint:ts`（生产 1367 / 测试 629，0 违规，`as unknown as 15/15`，遗留 `any 1/1`）、`pnpm check`（5/5）与 `node --test test/lint-ts.test.ts test/dex-hotpath-speedup.test.ts`（**20/20 通过**；前版 4 文件联合回归 **45/45 通过**）。
  - 未运行：真实交易所接口、实盘服务入口、探针与服务器部署（本次全程使用离线替身与隔离数据验收）；`v0.390.5` 主线全量 CI 与正式签名 Release 待推送后验收。

## 登记 P3 与测试限制

1. `src/varlighter/live.ts:1773-1777`：`sendBatch` 以 `stateEpoch` 覆盖 `batchFast.epoch`（当前 3 处 `applyTargetLock` 无外部副作用，安全；未来若 `beforeCommit` 引入外部回调须改由 `applyTargetLock` 显式推进代次）。
2. `src/varlighter/live.ts:4274`：`saveLiveIntent` 抛 `NotSentError` 回滚草稿后，`finally` 仍写「实盘开仓信号」事件（与改前一致，排查易混淆）。
3. 黑盒测试边界：`test/dex-hotpath-speedup.test.ts` 未在 `engine.ts` 注入 `createWarmRunner` 钩子，因此 `trackerDroppedAt` / `warmArbSnapshotAsync` 在途 L089 交错与退避时钟阶梯未在引擎黑盒层直接注入覆盖（已由静态审查核对源码逻辑）。

## 回滚说明

- 远端主线已推进至 `v0.390.2`（`bb720039`，`cap-yt`）、未过 CI 的 `v0.390.3`（`77e2a517`）及并行 `funding-arb` 占用且基于 `77e2a517` 的 `v0.390.4`（`d956ae86`）。遵循 `docs/release.md` 不强推、不移动或删除已推送标签 `v0.390.3` / `v0.390.4`。本批以新版本 **`v0.390.5`** 原子推送发布，**上线后回滚版本仍为 `v0.390.2`**（`bb720039`；原设计基线为 `v0.390.1` / `7a2dfed8`），`v0.390.3` 与 `v0.390.4` 不可作为回滚基准。
- 本次改动不涉及 SQLite 表结构迁移或配置格式变更，若异常可直接回退至 `v0.390.2`。
