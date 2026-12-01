# DEX 价差并发 IOC 深度动态缩量、漂移滑点护盾与平仓滑点修复审查

2026-12-02，R3（针对 `xyz:MU|entropy:MU` 实盘复盘 `lmx54orhf-1` 与 `0xde2f5bdd` 链上实证改进：新增 `feeds.ts` L1/L2 前 20 档深度暴露、`liveTopSizes` 旁路与 `effectiveBookDepth`/`mergeBookSideLevels`/`bookDepthNotional`，`live.ts` 并发 IOC 3 bps 带宽 80% 动态缩量、`L208` `stepFloor` 离散步长二次收紧、fail-closed 拦截、双核验前 `UNVERIFIED_PARALLEL_IOC_SLIP_CAP_BPS=30` 保底与 `commit`/`firstLegProblem` 共享深度复核；`arb-adaptive.ts` 默认 IOC 滑点上调至 `25/50 bps` 并加入 `22 + 2.5 * sigma` 抗漂移缓冲与 `85%/60%` 成交率/`>5%` 单腿率自适应；`live.ts` 回归平仓 `tight` 逻辑排除 `parallel_ioc` 与 `singleLeg` 持仓）。基线 `cb45ae4`（`v0.146.0`），目标发布 `v0.147.0`，回滚版本 `v0.146.0`（无 SQLite 表结构与配置键变更，保持 `DEFAULT_LIVE_SETTINGS.limits.slippageBps = 30` 与已存配置原样保留）。

范围（相对 `cb45ae4` / `origin/main`）：

- 后端行情与执行：`src/varlighter/{feeds,arb-adaptive,live,engine}.ts`
- 前端文案提示：`web/src/varlighter/varlighter-arb-form.ts`
- 测试与文档：`test/dex-arb-adaptive.test.ts`、[dexspread.md](../dexspread.md) 第 42 节、[live-results.md](../live-results.md)、本审查记录

两轮独立只读审查（每轮新开只读 `research` 子代理，上下文隔离；第 2 轮逐项核查第 1 轮全部问题已真实闭环，结论为 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**，达到 R3 合并门槛）：

1. **第 1 轮（相对 `cb45ae4` 全量差异与上下游调用链审查）**：结论为 **`0 P0 / 2 P1 / 2 P2 / 3 P3`**（退回修复）。
2. **第 2 轮（针对 2 P1、2 P2 与 P3-2 文档口径完成修订并复验后的独立复审）**：确认第 1 轮全部需修项已彻底关闭，无新增问题，结论为 **`通过（0 P0 / 0 P1 / 0 P2 / 0 P3）`**。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1-1 | `feeds.ts` `effectiveBookDepth` 当新鲜 L2 全部档位被更鲜缺量 BBO 吃穿且无 `topSz` 时返回 `unavailable` 而非 `stale`；`live.ts` `parallelDepthBudget` 未阻断非 `null` 快照退化态 | **已修**：`feeds.ts:212-217` 对 `levels.length === 0 \|\| !budget` 返回 `{ status: 'stale' }`；`live.ts:472-475` 对 `raw !== null && res.status !== 'ok'` 统一阻断，并补单测覆盖（`test/dex-arb-adaptive.test.ts:2976-2981, 2989-2993`） |
| R1 P1-2 | `commit()` 至 `sendBatch`/`beforeSend` 之间存在 `await deps.verifyEntropy`、`busy` 排队与查号异步窗口，`firstLegProblem` 仅核价与价差未复核深度 | **已修**：`live.ts:375, 505-525` 新增内存 `WeakMap` `parallelDepthTier` 与共用 `parallelDepthProblem`，覆盖 `commit()` 闭包与 `firstLegProblem`（`advance`、`busy` 与 `beforeSend`/`batchBeforeSend`），并补 `verifyEntropy` 等待期同价撤单单测（`test/dex-arb-adaptive.test.ts:3204-3228`） |
| R1 P2-1 | `L208` 按 `baseCap / qty` 等比缩放遭遇 `bMid < topPrice` 或粗 `sizeDecimals` 时不收敛，且原 `ratio!=1` 用例第一遍未触发 `overB` 分支 | **已修**：`live.ts:1691-1718` 改按 `stepFloor` 离散步长上限与 `bMid` 直接反算 `tighterUsd = Math.min(capUsdA, capUsdB)` 并校验 `>= minFloor`；补齐 `ratio=0.05` `overB`、`sizeDecimals=0` `overA` 收敛及 `< 1` 步拒单实测（`test/dex-arb-adaptive.test.ts:3131-3202`） |
| R1 P2-2 | `parallelDepthBudget` 最小下单额未对齐 `checkOpen` 的 `$10` 兜底 | **已修**：`live.ts:487, 1705` 统一采用 `Math.max(10, pair.a.market.minQuote, pair.b.market.minQuote)`，并补 `minQuote=0` 单测（`test/dex-arb-adaptive.test.ts:2995-3020`） |
| R1 P3-1 | 仅 `singleLegRate > 0.05`（而 `fillRate >= 0.85`）触发滑点加宽时缺少独立 `reasons` 文案 | **已知延后**：新增 `AdaptiveBreakdown` 字段会牵动 `arb-history.ts` 与前端图表解析，保留现有契约与最小影响面 |
| R1 P3-2 | `docs/dexspread.md` 放宽上限写为固定 `50 bps` 与审查文档待建 | **已修**：`docs/dexspread.md:1705` 对齐 `Math.min(signal.iocSlippageBps ?? settings.limits.slippageBps, settings.limits.slippageBps)` 并补齐本审查记录 |
| R1 P3-3 | `HyperliquidStream` 仅 `l2Book` 同价刷新且距上次 `record` 不足 10s 时 `quote.at` 不前进（偏向保守拒单） | **已知延后**：仅保守拒绝而不放行陈旧报价，不破坏资金与深度安全，保留现有行为 |

独立审查确认无误的核心安全边界与兼容性：

- **深度 fail-closed 与实盘并发不变量**：仅作用于 `openMode === 'parallel_ioc'`；双腿获真实 L1/L2 深度核验前严格封顶 `UNVERIFIED_PARALLEL_IOC_SLIP_CAP_BPS = 30`；L2 过期、`pending` 无新鲜 BBO、L2 被吃穿且无一档挂单量、深度低于 `$10`、或提交/`verifyEntropy`/发包前深度退化均 fail-closed 拦截。`sequential` 模式开仓与顺序未单腿回归平仓保利逻辑完整保留，`parallel_ioc` 与 `singleLeg` 持仓回归平仓退出 `5 bps` 钳位。
- **向后兼容与无损回滚（`v0.146.0`）**：未修改 SQLite 表结构、`liveSettings` / `liveExec*` / `arbConfig` 键字段与 `DEFAULT_LIVE_SETTINGS.limits.slippageBps = 30`；默认 `minIocSlippageBps = 25` / `maxIocSlippageBps = 50` 仍在 `v0.146.0` 合法范围内。

已运行：

- 最终源码版本验证通过：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
  - `pnpm build:web`：Vite 8.2.2 构建（2156 modules）通过（exit 0；`web/` 自此次通过后未再修改）。
  - 10 组零跳过 DEX 与前端单测（`test/dex-arb-adaptive.test.ts`、`test/dex-live.test.ts`、`test/dex-orders.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-fast-pipeline.test.ts`、`test/varlighter.test.ts`、`test/lighter-book-top.test.ts`、`web/test/varlighter-arb-form.test.mjs`、`web/test/varlighter-arb-viz.test.mjs`、`web/test/varlighter-form.test.mjs`）：通过（exit 0，零失败零跳过；第 2 轮独立复审同时实测 `dex-arb-adaptive` 21 项、`varlighter`/`dex-live`/`dex-spread-hotpath`/`dex-fast-pipeline`/`dex-service` 206 项、`lighter-book-top`/`dex-orders`/`dex-hyperliquid`/`varlighter-local` 58 项、`web/test/varlighter-*.mjs` 30 项通过）。
  - `test/dex-service.test.ts`：exit 0，Windows 下通过 9 项、按 `process.platform === 'win32'` 跳过 3 项 Linux 库锁用例（以 Linux CI 为准）。

未运行：

- 全仓 `pnpm test`、Linux `install.sh` / `systemd` 服务验收、Windows 跳过的 3 项 `test/dex-service.test.ts` Linux 库锁用例（随主线推送由 GitHub Actions Ubuntu CI 核验）。
- 真实 Hyperliquid 账户（`xyz|entropy`）实盘环境下的动态缩量、50 bps 抗漂移护盾与回归平仓实测（待实盘项已登记于 [live-results.md](../live-results.md)）。
