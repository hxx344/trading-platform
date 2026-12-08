# 代码审查记录：`dexspread` `l2_band` 宽哥实盘最终对齐（实扣毛费、乘性校验、过期 L2 与纯双轨解冻护栏）（R3）

- **日期**：2026-12-09
- **范围**：
  - 提交区间：`a65284da..3ef38b19`（变基到 `v0.232.0` `a65284da` 后的 `2b6e8788`、`3ef38b19`，对应审查时的 `588b7665..9183e45a` 即 `5cf725ff`、`9183e45a`；另含本审查文档提交）
  - 涉及文件：`docs/dexspread.md`、`docs/reviews/2026-12-09-dexspread-l2-gross-fee-guard.md`、`src/varlighter/arb-adaptive.ts`、`src/varlighter/backtest.ts`、`src/varlighter/engine.ts`、`src/varlighter/l2-arb.ts`、`src/varlighter/live.ts`、`test/dex-l2-arb.test.ts`、`web/src/varlighter/ArbAdaptivePanel.tsx`、`web/src/varlighter/VarLighterArb.tsx`、`web/src/varlighter/varlighter-arb-viz.ts`、`web/test/varlighter-arb-viz.test.mjs`
- **风险等级与审查方式**：R3（高风险，涉及实盘费率口径切换为交易所实扣毛费、发包前乘性含费净溢价门禁、过期 L2 帧过滤、纯减仓解冻护栏与粉尘残仓兜底收口、因果回测与前端拆解对齐）；首轮高深度独立只读审查（主档，审 `588b7665..5cf725ff`）+ 二轮轻量增量复审（`flash` 档，审 `5cf725ff..9183e45a`）。
- **回滚版本**：`v0.232.0`（`a65284da`，零 SQLite 表结构与既有状态键变更，回滚无需数据迁移）。

## 审查结论

### 首轮独立审查（高深度档）
- **统计**：P0 = 0，P1 = 2，P2 = 3，P3 = 1。
- **问题与修复处置（全部已在 `9183e45a` / 变基后 `3ef38b19` 修复闭环）**：
  1. **[P1-1] `live.ts` `liveSpreadProblem` `a_cheap` 乘性净边际公式偏差**：修正为与 `l2-arb.ts` `sliceNetEdgeBps` 代数严格等价的 `((ratio * qb.bid * (1 - bFee)) / (qa.ask * (1 + aFee)) - 1) * 1e4 + entryBaseline`，并新增 `-100 bps` 大基线、`+0.05 bps` 边界回归测试。
  2. **[P1-2] `arbConfig.enabled = false` 或移除配对/切档后存量 `l2_band` 切片被锁死**：新增 `isL2BandClip` / `hasL2BandHeld` 贯通 `cooldownMs`、`isRollingPair`、`wantsFastDepth`、`feesFor`/`feesOf`、`onDepth`、`evaluateSampleSteps`、`tradeDecision`（`arbClipPolicyFor`）、`gateOf` 与 `arbSnapshotFor(..., overrideL2)`；同时 `canTryOpen` 与 `canFlipOpen` 严格受 `l2BandActive && tradable` 门禁约束，绝不在非激活态新开或跨零翻仓。
  3. **[P2-1] `tryDowngradeFlipInAdvance` 翻仓降级纯平粉尘旧仓时缺少 `coversAllOld` 豁免**：对齐 `buildPlanFromExact`，在全覆盖旧粉尘双腿且满足 `perTradeUsd` 时豁免 `minBase`/`minQuote` 拦截。
  4. **[P2-2] 薄盘口粉尘残仓在翻仓开启态下无法自动回退纯减仓**：在 `evaluateSampleSteps` 与 `gateOf` 增加 `!unwindRes.ok && canFlipOpen && isDustUnwind` 自动回退（`takeFraction = 1, allowDustBelowMin = true`）及 `dustCovered` 双腿覆盖校验并补测。
  5. **[P2-3] `legFeeFor` 在 `l2_band` 下未尊重显式非空 `xyzFeeBps`**：修正为 `venue === 'xyz' && globalParams.xyzFeeBps !== null` 优先采用手动值，同时 `entropy` 始终忽略默认返佣净费 `0.2 bps` 取 HL 实扣毛费，与第 72.1 节一致并补测。
  6. **[P3-1] `arbSnapshotFor` 缓存未将实时费率纳入命中键**：加入 `feeKey`（含 `l2`/`std` 与双腿费率），`userFees` 快照刷新后即时失效旧缓存并补测。

### 二轮轻量增量复审（`flash` 档）
- **统计**：首轮 6 项问题全部验证闭环（**6/6 Passed**）；**P0 = 0，P1 = 0，P2 = 0，P3 = 2**（**满足合入与发布门槛**）。
- **已登记 P3（切档过渡态边缘观察，不阻断合入）**：
  1. **[P3-1]** `src/varlighter/engine.ts` `arbSnapshotFor` 的 `overrideL2 = true` 路径当前跳过 `arbSnapshots` 缓存，仅在「持有存量 `l2_band` 切片且用户临时把 `profile` 切到非 `l2_band`」的过渡期内触发；后续如需优化可按 `pair.key + l2Mode` 分键缓存。
  2. **[P3-2]** `src/varlighter/engine.ts` `gateOf` 同向 `l2Band` 分支在上述同一切档过渡态下未同步追加 `(!heldL2 || l2BandActive)` 展示门禁（实盘执行路径 `evaluateSampleSteps` 已严格拦截，不影响资金安全）。

## 已核实内容
1. `l2_band` 档位全链路（`engine.ts` 10 处费率入口、`live.ts` 4 处 `feeBpsOf` 记账/核算、因果回测与前端拆解）统一采用 Hyperliquid 交易所实扣毛费（`growthMode` 下不折入 `0.2 bps` 预期返佣；`xyz` 尊重显式手填 `xyzFeeBps`），`standard`/`thin_edge` 档位不受影响。
2. `l2_band` 成本底线与回测净利统一扣除单边毛费，发包前 `liveSpreadProblem` 采用精确未舍入 `entryBps` 与乘性含费净溢价公式，陈旧 L2 帧经 `isStaleBookVsTop` 安静跳过。
3. 纯减险平仓（`cross_unwind` / `rolling_unwind`）与新增风险（新开、`cross_zero_flip`）彻底解耦：关停 `liveSettings.on`、关闭 `arbConfig.enabled`、移除配对、单边方向配置、存在同配对 `stuck` 切片或跌破最小名义的粉尘残仓，均仍可通过反向轨道自动纯减仓收口，同时严禁在受限态新增敞口。

## 已运行验证
- `pnpm check`（变基到 `a65284da` 后重跑）：通过（0 TS 错误）。
- `pnpm build:web`（变基后重跑）：通过（`vite build` 耗时 `860ms`）。
- `node --test --test-reporter=dot test/dex-l2-arb.test.ts test/dex-l2-net-flip.test.ts test/dex-arb-adaptive.test.ts test/dex-rolling-inventory.test.ts test/dex-live.test.ts test/dex-margin-guardian.test.ts test/dex-entropy-cost.test.ts test/dex-service.test.ts test/varlighter.test.ts test/architecture.test.ts test/boundaries.test.ts web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs web/test/varlighter-form.test.mjs`（变基后重跑）：14 组共 `315` 项全通过（`0` 失败、`0` 跳过）。
- `scripts/dev-varlighter.ts`（`127.0.0.1:4733`）浏览器双视口实测（`1280×800` 与 `390×844`，前端代码未再变更）：零控制台错误、零未捕获异常、零失败接口、零横向溢出；验证因果回测 HTTP 200（`165 笔`）与「单边毛费 / 净轨底线」「单边毛费」「纯反向轨滚动减仓」及副标题文案，且顺手修复了首测中发现的 `0.1 bps` 单边毛费显示舍入误差。

## 未运行
- 真实交易所 `Hyperliquid io ⇄ xyz` 实盘账户撮合实测，以及 Linux systemd / 安装脚本与全仓 CI（本机为 Windows，交由主线 GitHub Actions 运行）。
