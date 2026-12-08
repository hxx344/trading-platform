# 审查记录：io ⇄ xyz L2 穿档动态算量与连续净库存 1:1 轨道套利（第 68 节）

- **日期**：2026-12-09
- **等级**：R3（涉及实时双边 L2 穿档算量、`HyperliquidStream` `l2Book fast:true`、单钱包 `placeBatch`、顺序 `wide_ioc` 宽滑点追单与残仓强平、连续净库存部分滚动减仓状态机、24/7 基线降级及旧版本配置回滚边界）
- **审查方式**：R3 首轮高深度独立只读审查（`pro` 档，审 `origin/main..cf879ab3`）→ 全量修复 1 P0、5 P1、5 P2 并补齐失败路径回归测试（`673419cd`）→ 二轮增量独立只读复审（`flash` 档，审 `cf879ab3..673419cd` 差异、全部闭环清单及 4 项共享契约直接调用方）通过
- **回滚版本**：`v0.224.2`（`fe706139`，亦兼容 `v0.224.1` `fcc191bb`；未修改 SQLite 表结构与 `config.json` 格式。回滚前先在页面将自适应档位切回 `'standard'` 或 `'thin_edge'` 并保存——`persistableArbConfig()` 自动剥离新增 `l2*` 字段使 `ARB_CONFIG_KEY` 严格回到旧版 24 键白名单，并平清持仓后即可无损降级）
- **改动范围**：设计提交 `8c23fff8`、功能基线 `1408750a`、首轮修复 `ec3ba70e`、CI 纠偏 `54a6c078`（含原基线 `cf879ab3` / `673419cd` / `aaa8ff26` 变基到 `origin/main` `v0.224.2`），共 17 个代码/配置/测试文件（新增 `src/varlighter/l2-arb.ts`、`test/dex-l2-arb.test.ts`；修改 `src/varlighter/{feeds,arb-adaptive,arb-history,backtest,engine,live,views}.ts`、`web/src/varlighter/{VarLighterArb,ArbAdaptivePanel}.tsx`、`web/src/varlighter/{varlighter-arb-form,varlighter-arb-viz}.ts`、`web/src/varlighter/varlighter.css`、`scripts/test-durations.json` 及 `web/test/*`）

## 问题与处置

### 首轮 R3 独立审查结论（1 P0、5 P1、5 P2，已全部修复并复审闭环）

- **[P0-1][已修复并复审闭环] `l2_band` 开仓路径整块跳过 `liveSpreadProblem`，宽限价下可能以倒挂或塌缩价差成交**
  - **位置**：`src/varlighter/live.ts:1081-1102,1130,2050-2053,2075-2077`
  - **处置**：在 `liveSpreadProblem` 中仅对 `l2Band` 豁免标准模式的 `4 × slippageBps` 惩罚，保留双腿实时价差重算、`deviation < check.entryBps` 与 `buyA - sellA >= check.stopBps`（`COST_BLOCK`）护栏，并在 `prepare()`、`commit()` 闭包与 `firstLegProblem()` 全量开启；在 `test/dex-l2-arb.test.ts` 新增 `verifyEntropy` 期间价差塌缩（并发与顺序两条路径）0 委托拦截并 `not_filled` 退出的失败测试。

- **[P1-1][已修复并复审闭环] `backtest.ts` 未收窄 `confirmed` 字符串即调用 `openEconomics` 导致运行期 `TypeError` 崩溃**
  - **位置**：`src/varlighter/backtest.ts:294-305`
  - **处置**：移除不安全类型断言，仅在 `typeof confirmed !== 'string'` 分支内计算 `openEconomics` 与 `l2Econ`（按双边往返费率校验）；在 `test/dex-l2-arb.test.ts` 补齐 `'切片名义不足'` 与 `'缺少决策或逐腿报价时间证据'` 拦截测试。

- **[P1-2][已修复并复审闭环] `strategyOf` 按剩余比例缩放导致全平台已平仓详情名义/收益率归零及单腿 `remainingFrac` 偏差**
  - **位置**：`src/varlighter/engine.ts:2272-2299,4106`、`src/varlighter/live.ts:416-421`
  - **处置**：`strategyOf(position, activeRemaining = true)` 与 `live.ts` `remainingFrac` 对有成交两腿均取最小剩余比，修复 `first: 'b'` 半平 B 腿后的在持剩余名义口径；核查 `engine.ts` 全量 19 处 `strategyOf` 调用，活跃风控/估值保持默认 `activeRemaining = true`，已平仓明细 `liveTradeOf` 显式传 `false` 保留原始开仓名义与 `netBps`；新增两项回归断言覆盖。

- **[P1-3][已修复并复审闭环] `exactPlan` 触发余额缩量时非 1 乘数未复用 `quantizePairQty` 对齐数量比例**
  - **位置**：`src/varlighter/l2-arb.ts:154`、`src/varlighter/live.ts:1992`
  - **处置**：导出并复用 `quantizePairQty`，确保 `ratio !== 1` 或缺失精度在缩量后仍严格维持配对比例；在 `test/dex-l2-arb.test.ts` 覆盖 `ratio = 2` 同池余额缩量测试（`qA = 0.5, qB = 1`）。

- **[P1-4][已修复并复审闭环] `l2_band` 下 `inventoryMode` 仍可存为 `'discrete'` 引起页面展示与实盘/回测执行语义分裂**
  - **位置**：`src/varlighter/arb-adaptive.ts:221,664`、`src/varlighter/engine.ts:4026`、`web/src/varlighter/varlighter-arb-form.ts:186,248`、`web/src/varlighter/VarLighterArb.tsx:442-449`
  - **处置**：前后端读取、计算与提交统一将 `l2_band` 的 `inventoryMode` 归一化为 `'rolling'`，UI 同步禁用下拉选择并提示原因，补齐前后端单测与浏览器验证。

- **[P1-5][已修复并复审闭环] 非 `l2_band` 档位落盘 7 个 `l2*` 扩展字段，破坏 `v0.224.1` 降级回滚**
  - **位置**：`src/varlighter/arb-adaptive.ts:115-123,226-231`、`src/varlighter/engine.ts:5022,5240`
  - **处置**：新增 `persistableArbConfig()`，当 `profile !== 'l2_band'` 时剥离全部 7 个 `l2*` 字段；核查 `commitArbConfig` 与 `setPairMode` 两处 `ARB_CONFIG_KEY` 写点均已接入，并在 `test/dex-l2-arb.test.ts` 对照 `v0.224.1` 精确 24 键白名单测试通过。

- **[P2-1..P2-5][已修复并复审闭环] 底价对齐、同轮强平抢跑、`rolling_unwind` 升级退避、回测全时段与失败路径覆盖**
  - `minOrderFloorUsd`（`arb-history.ts:221`、`engine.ts:4023`）与 `arbMinOrderFloorUsd`（`varlighter-arb-form.ts:299`、`VarLighterArb.tsx`、`ArbAdaptivePanel.tsx`）统一按 `l2_band ? l2MinOrderUsd : 15` 计算；
  - `engine.ts:3122` 增加 `!pendingSignal` 避免 `confirmMs > 0` 时普通 `revert` 抢跑 `chosenUnwind`；
  - `live.ts:1472,1491` 扩展 `wasGentle` 涵盖 `rolling_unwind`；
  - `backtest.ts:163-167,171` 对齐跨时段 `smoothed` 与 `ALL_REGIMES` 24/7 回测；
  - `test/dex-l2-arb.test.ts` 补齐 `a_cheap` 穿档、`HyperliquidStream` 超时 `tick()` 与 `onclose` 重连保持 `fast: true`、`wide_ioc` 第二腿 `unknown` 重启 `resolvePending`（L039）及 `partialClose` 紧急升级强平全数验证。

### 二轮与三轮增量复审结论

- **二轮增量复审（`cf879ab3..673419cd`，`flash` 档）**：通过（P0: 0，P1: 0，P2: 0）。
- **分支 CI 回归纠偏（`8c7daff3..aaa8ff26`）与三轮增量复审（`flash` 档）**：
  - 首轮分支 CI（`48138800053`）除 `test (4)` 外（`check`、`lint`、`install 1-8`、`watch`、`web-browser 1/2` 与其余 5 个测试分片）全部通过；`test (4)` 在 `test/varlighter.test.ts:3160` 检出旧版 `v0.111.2` `stuck` 部分平仓记录期望 `strategyOf().notionalUsd` 保持原开仓额（`200.8`）不缩放。
  - 修复（`aaa8ff26`）：将 `engine.ts` 的 `strategyOf(position)` 完全还原至 `origin/main` 口径，新增独立 `remainingNotionalOf(position)` 供 `signedNetNotionalOf` 与 `arbView().openClipNotional` 使用，避免影响旧版持仓视图与全平台已平仓详情；本地 `pnpm check`、`pnpm build:web` 及含 `test/varlighter.test.ts` 在内的 228 项相关测试全通过。
  - 三轮 `flash` 只读增量复审（`8c7daff3..aaa8ff26`）核验 `strategyOf` 与 `origin/main` 完全一致、`remainingNotionalOf` 调用口径一致，**P0 = 0，P1 = 0，P2 = 0，满足合并门槛**。
- **[P3][不阻塞登记] `web/src/varlighter/ArbAdaptivePanel.tsx:98` `buildArbConfigBounds`**
  - **说明**：保留 `inventoryMode: config.inventoryMode ?? 'discrete'` fallback；该字段仅作透传且不被下游消费、服务端 `config` 已归一化，不影响行为与安全。

## 验证结果与未运行边界

- **本地已实测通过**：
  - `pnpm check`（0 错误）；
  - `pnpm build:web`（构建无警告报错，零内联 `style=` 符合 strict CSP）；
  - `node --experimental-strip-types --test test/dex-l2-arb.test.ts`（7/7 全通过）；
  - 受影响后端回归集（`dex-arb-adaptive`、`dex-rolling-inventory`、`dex-live`、`dex-orders`、`dex-fast-pipeline`、`dex-hyperliquid`、`dex-low-latency-ws`、`dex-feed-latency`、`architecture`、`boundaries` 共 199 项源码定稿后全通过）；
  - 前端单测（`web/test/varlighter-arb-form.test.mjs`、`web/test/varlighter-arb-viz.test.mjs` 共 4 项全通过）；
  - Chromium 无头浏览器实机验收（`scripts/dev-varlighter.ts` `http://127.0.0.1:4749/#/varlighter/arb`，覆盖 `1280×800` 与 `390×844`）：宽哥保守 `$300 / $2,000` 预设与 `$1,500 / $10,000` 提示、7 项 `l2_band` 控件、库存模式锁定 `rolling`、HTTP 200 保存与地板 `底 12` 更新、回测跑通、0 `pageerror` / 0 CSP 违规 / 0 API 异常与 0 横向溢出。
- **未运行（交由 CI 或实盘前受控小额验证）**：
  - 全仓 `pnpm test` 其余模块分片及 Linux 专属行为（交由 GitHub Actions 分支与主线 CI 验证）；
  - 真实交易所账户 Hyperliquid `io ⇄ xyz` 线上撮合、`l2Book fast:true` 实盘帧率与滑点表现。
