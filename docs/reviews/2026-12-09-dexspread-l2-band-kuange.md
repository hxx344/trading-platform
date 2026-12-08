# 代码审查记录：`dexspread` `l2_band` 宽哥 1:1 对齐（R3）

- **日期**：2026-12-09
- **范围**：
  - 提交区间：`018feb6d..ad53144d`（基线 `v0.230.1` `018feb6d` 上的 `31293b8f`、`c9585492`、`ad53144d` 及其与本审查文档提交）
  - 涉及文件：`docs/dexspread.md`、`docs/reviews/2026-12-09-dexspread-l2-band-kuange.md`、`scripts/test-durations.json`、`src/varlighter/arb-adaptive.ts`、`src/varlighter/backtest.ts`、`src/varlighter/engine.ts`、`src/varlighter/l2-arb.ts`、`src/varlighter/live.ts`、`src/varlighter/margin-guardian.ts`、`src/varlighter/store.ts`、`src/varlighter/views.ts`、`test/dex-l2-arb.test.ts`、`test/dex-l2-net-flip.test.ts`、`web/src/varlighter/ArbAdaptivePanel.tsx`、`web/src/varlighter/VarLighterArb.tsx`、`web/src/varlighter/VarLighterLive.tsx`、`web/src/varlighter/varlighter-arb-form.ts`、`web/src/varlighter/varlighter-form.ts`、`web/test/varlighter-arb-form.test.mjs`、`web/test/varlighter-form.test.mjs`
- **风险等级与审查方式**：R3（高风险，涉及 `l2_band` 常规平仓路径屏蔽、`limits.maxOpen` 配对去重、多片 `closingBy` 协调锁定与一枪跨零反向翻仓状态机及故障恢复、`l2PreSendGuard` 发包前二次价差开关及前后端与回测联动）；首轮高深度独立只读审查（`pro` 档）+ 二轮轻量增量复审（`flash` 档）+ 三轮轻量增量终审（`flash` 档）。
- **回滚版本**：`v0.230.1`（`018feb6d`，零 SQLite 表结构与既有状态键变更；如曾将 `l2PreSendGuard` 显式设为 `false`，回滚前在自适应页改回默认开启或切换档位即可无损回滚）。

## 审查结论

### 首轮独立审查（`pro` 档）
- **统计**：P0 = 2，P1 = 4，P2 = 4，P3 = 2。
- **阻塞与改进处置（均已在 `c9585492` 修复闭环）**：
  1. **[P0-1] `cross_zero_flip` 修复后晋升新仓继承 `singleLeg: true`**：`live.ts` `settleL2NetExec` 显式重置 `pNew.singleLeg = false`，并用 `hadSingleLeg` 把过零前的单腿修复计数与事件准确记入 `closedTargets` / `runtime.singles[symbol]`。
  2. **[P0-2] 异精度尾差判定与 `settleL2NetExec` 未守恒分摊并误删载体单**：`live.ts` `settle` 改为双侧紧步长错配判定，并在 `settleL2NetExec` 改为两阶段分摊（Pass 1 预计算全部 `allocs` 与实际 `revA`/`revB`、`isReverse`；非跨零且任一侧存在 `>= step * 0.99` 未吸收残余时转 `stuck` 阻止 `deleteLive`，否则 Pass 2 由末笔分配 100% 吸纳残余成交额与手续费）。
  3. **[P1-1] 对侧规划 `maxOrderUsd` 仍按单笔 `clipUsd` 封顶导致持仓 `>= 1` 片后无法一枪跨零翻仓**：`engine.ts` 与 `backtest.ts` 将新开上限与对侧减仓/翻仓上限拆解，`canFlipOpen` 时 `maxOrderUsd` 放宽至 `Math.min(currentOldUsd + Math.min(clipUsd, maxPairNotionalUsd), perTradeUsd)` 并校验 `revNotionalUsd`。
  4. **[P1-2] `cross_zero_flip` 在 `autoSizeByBalance` 缩量、`hedgeQuietMs`、风控或 `liveSpreadProblem` 拦截时直接跳过未降级纯平旧仓**：`live.ts` 在 `prepare`、`commit`（`tryCommitDowngrade`）与发单前 `step: 'a'`（`tryDowngradeFlipInAdvance`）对仅开新反向受限的场景无感降级为 `cross_unwind`（`reduceOnly: true`）。
  5. **[P1-3] `cross_unwind` 取整忽视另一腿存量上限**：在 `l2-arb.ts` 新增 `quantizeBoundedPairQty`，约束 `min(rawA, maxA, maxB / ratio)` 并退步长防超额 `reduceOnly` 拒单，核对 `engine.ts` 与 `live.ts` 全部调用点。
  6. **[P1-4] 分支落后最新主线接口与文档节号**：变基同步至最新主线，将文档顺延为第 71 节并按精简表单与新签名适配 `l2PreSendGuard` 开关与 `maxClipsPerPair` 隐藏逻辑。
  7. **[P2-1] `rollbackTargetLock` 误删快照外层属性**：`live.ts` 修正为正确恢复/清除 `item.pos.closingBy`。
  8. **[P2-2] 多片 `cross_unwind` 末片留存 `< minOrderUsd` / `< minQuote` 粉尘**：`engine.ts` 新增末片粉尘校验，留足 `keepBufferUsd` 或回退整片边界。
  9. **[P2-3] `gateOf` 持仓后未评估对侧轨道**：`engine.ts` `gateOf` 在 `l2Band && oppDir && openClips.length > 0` 时评估对侧减仓与降级可行性。
  10. **[P2-4] 测试掩盖与回归缺口**：移除 `clipUsd` 人为放大掩盖，补齐 P0/P1/P2/P3、孤儿 `closingBy` 恢复与回测 `bt.open` 断言。
  11. **[P3-1] & [P3-2]**：删除 `engine.ts` 中 `clearPendingStop(pair.key)` 冗余死代码；`live.ts` 对无 `closedTargets` 时发生过的单腿修复保留 `runtime.singles` 与事件统计。

### 二轮轻量增量复审（`flash` 档）
- **统计**：首轮 11 项问题全部验证闭环（**11/11 Passed**）；**P0 = 0，P1 = 0**；新识别 2 项边界 P2 与 1 项文档公式细节 P3（均已在 `ad53144d` 修复）：
  1. **[P2-1]** `live.ts` `prepare`/`commit` 翻仓降级纯平旧仓改为传入 `settings.limits.perTradeUsd`，避免被开仓时历史名义 `oldTotalNotionalUsd` 错压 `scale` 而少平或留下粉尘（新增回归 `C1`）。
  2. **[P2-2]** `engine.ts` `blockOf` 新增可选 `l2Targets` 参数，使 `gateOf` 在评估 `oppRes.plan.aQty > oldTotalA + stepA / 2` 翻仓分支时透传目标切片集合 `targetIds`（新增回归 `C2`）。
  3. **[P3]** `docs/dexspread.md` §71.1 同步公式为 `maxOrderUsd = Math.min(currentOldUsd + Math.min(clipUsd, maxPairNotionalUsd), perTradeUsd)`。

### 三轮轻量增量终审（`flash` 档）
- **统计**：**P0 = 0 / P1 = 0 / P2 = 0 / P3 = 0**（**满足合入与发布门槛**）。
- 逐项核实 `c9585492..ad53144d` 四处修复（`P2-1`、`P2-2`、`P3` 与 `test/dex-l2-net-flip.test.ts` `C1`/`C2` 用例）及与 `v0.230.0`（`511fa7a5`）和 `v0.230.1`（`018feb6d`）的变基合并（`engine.ts` `commitArbConfig` 保留 `stagedLive?.write()`/`apply()` 与 `writeDexChange`、`docs/dexspread.md` 顺延第 70/71 节）均准确无误。

## 已核实内容
1. `l2_band` 档位下常规平衡持仓（`!clip.singleLeg`）严格跳过 `revert`、`stop` 与 `timeout` 并清空 `pendingStops`，只靠对侧轨道 `rolling_unwind` 减仓/翻仓；同时保留 `singleLeg` 自动收口、`MarginGuardian` 跨所减仓、用户 `manual` 平仓与 `halt` 保护，`standard`/`thin_edge` 与回测同步无回归。
2. 解除 `l2_band` 下 `maxClipsPerPair` 限制并实现 `limits.maxOpen` 配对去重，支持连续同向微单加仓、多片 `cross_unwind`（`reduceOnly: true`）与单笔 `cross_zero_flip`（`reduceOnly: false`）；不改动 SQLite 表结构，覆盖 `pre-send`、`apply(slotA)`、`settleL2NetExec` 与孤儿 `closingBy` 的故障恢复、两阶段守恒分摊及受限降级纯平闭环。
3. `l2PreSendGuard` 默认 `true`，非 `l2_band` 与默认值由 `persistableArbConfig()` 自动剥离确保回滚兼容；关闭后跳过 `prepare`/`commit`/`firstLegProblem` 三处 `liveSpreadProblem`，保留 `quoteProblem`、`requireGrowthMode`、余额/限额、`stale-book` 与 `MarginGuardian`。

## 已运行验证
- `pnpm check`：通过（0 TS 错误）。
- `pnpm build:web`：通过（`vite build` 耗时 `759ms`）。
- `node --test web/test/varlighter-arb-form.test.mjs web/test/varlighter-form.test.mjs web/test/varlighter-arb-viz.test.mjs`：`32/32` 通过（`0` 失败、`0` 跳过）。
- `node --test --test-reporter=dot test/dex-l2-arb.test.ts test/dex-l2-net-flip.test.ts test/dex-rolling-inventory.test.ts test/dex-margin-guardian.test.ts test/dex-live.test.ts test/dex-fast-pipeline.test.ts test/dex-arb-adaptive.test.ts test/dex-orders.test.ts test/dex-spread-hotpath.test.ts test/dex-service.test.ts test/architecture.test.ts test/boundaries.test.ts test/memory-footprint.test.ts`：13 组共 `243` 项全通过（`0` 失败）。
- `scripts/dev-varlighter.ts`（`127.0.0.1`）无头 Chromium 双视口实测（`1280×800` 与 `390×844`）：展开高级参数确认隐藏「单配对最大切片数」、切换 `l2PreSendGuard` 开关并保存同步均 HTTP 200、`#/varlighter/arb` 与 `#/varlighter/ready` 零控制台错误、零 CSP 违例、零横向溢出（`BROWSER_VERIFY_OK`）。

## 未运行
- 真实交易所 `Hyperliquid io ⇄ xyz` 实盘账户撮合实测，以及 Linux systemd / 安装脚本与全仓 CI（本机为 Windows，交由分支与主线 GitHub Actions 运行）。
