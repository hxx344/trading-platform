# 剥头皮实盘 3 项执行偏差修复与 Entropy T3 返佣口径审查记录

- 日期：2026-12-04
- 分级：R3（修改实盘开平仓门禁、共享 Hyperliquid 限价取整函数 `limitPrice`、及实盘手续费/返佣入账口径）
- 基线提交：`5e6cddd`（`v0.174.0`，自 `b6a5db5` 变基对齐）
- 回滚版本：`v0.174.0`
- 目标版本：`v0.175.0`
- 设计参考：[dexspread.md](../dexspread.md)（第 59 节）、[frontend.md](../frontend.md)

## 变更范围

- 后端核心：`src/varlighter/feeds.ts`、`src/varlighter/binance-scalp-feed.ts`、`src/varlighter/plan.ts`、`src/varlighter/live.ts`、`src/varlighter/order-bench.ts`、`src/varlighter/entropy-cost.ts`、`src/varlighter/scalp-live.ts`、`src/varlighter/views.ts`、`src/varlighter/engine.ts`
- 只读 MCP：`tools/mcp/readonly.ts`
- 前端与预览：`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/varlighter-order-bench-form.ts`、`web/src/varlighter/VarLighterScalp.tsx`、`web/src/varlighter/VarLighterLive.tsx`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/varlighter.test.ts`、`test/dex-live.test.ts`、`test/dex-order-bench.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-entropy-cost.test.ts`、`test/mcp-readonly.test.ts`、`web/test/varlighter-scalp-form.test.mjs`、`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、`docs/live-results.md`、本文件

## 独立审查轮次

### 第 1 轮（独立只读子代理，覆盖全部 7 个 R3 维度）

- 结果：P0 `0` / P1 `1` / P2 `5`。
- **P1**：`src/varlighter/engine.ts` `latestScalpFeeSnapshot()` 在独立剥头皮钱包（`keys.entropy_scalp.master` 未设）尚未同步出自身 `userFees` 快照时，回退借用了无关主 `entropy` 钱包的快照；且子账户回退 `master` 快照时继承了主账户的 `referralDiscount`（Hyperliquid 推荐折扣不适用于子账户）。
  - 状态：**已修**。独立剥头皮钱包只读自身快照，缺失时回退目录费率；仅当显式声明了 `keys.entropy_scalp.master` 时才在首轮同步前借用 `master` 快照且强制 `referralDiscount: 0`。补充三态隔离回归单测。
- **P2-1**：`src/varlighter/scalp-live.ts` `executeSignal` 的 `flip` 分支 `nextPlan` 遗漏 `grossFeeBps` 与 `rebateRate`。
  - 状态：**已修**。补齐 `nextPlan.grossFeeBps` / `nextPlan.rebateRate` 并在单测断言。
- **P2-2**：`src/varlighter/engine.ts` `scalpBacktest` 默认费率仍走固定 `entropyFeeBps`（`0.2 bps`），与实盘 `scalpFeeOf(market)` 分叉。
  - 状态：**已修**。`scalpBacktest` 缺省费率优先复用 `scalpFeeOf(market).rate.netFeeBps`（目录未知时回退原逻辑）。
- **P2-3**：`src/varlighter/order-bench.ts` `computeProbeOrder` 仍使用 `significant(rawLimit, 5)`，在 `up = false` 时仍可能向上舍入半格。
  - 状态：**已修**。改用 `roundHyperliquidPrice(rawLimit, priceDecimals, false)`，同步更新 `test/dex-order-bench.test.ts` 旧舍入断言（`176.64 → 176.63`）。
- **P2-4**：`src/varlighter/entropy-cost.ts` `entropyExchangeFeeBps` 缺少对非有限 `referralDiscount`/`stakingDiscount` 的 `Number.isFinite` 防御；`src/varlighter/scalp-live.ts` `normalizeSummary` 在缺省 `netBeforeRebateUsd` 且已有 `rebateUsd` 时未按 `netUsd - rebateUsd` 保持守恒。
  - 状态：**已修**。两处均已补齐防御与回归单测。
- **P2-5**：缺少 `beforeSend` 阶段 `streamAt` 超期拦截/反手降级、部分平仓+人工结清（`dismiss`）与 `flip` 部分/零新腿守恒、`binance-scalp-feed` 全断重连/退订重订重置 `prevTop` 单测，以及文档回填。
  - 状态：**已修**。全部单测与文档均已补齐。

### 第 2 轮（新开独立只读子代理，复核第 1 轮 P1/P2 修复与文档一致性）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `0`；另记 1 条非阻塞 P3 备忘：`normalizeSummary` 对手改畸形 JSON 缺失 `grossFeesUsd` 但含 `rebateUsd > 0` 的理论分支，真实升级与写盘不可达）。
- 逐项核实关闭：`latestScalpFeeSnapshot` 独立钱包不借主账户、子账户回退主账户强制 `referralDiscount: 0` 与自有快照优先的三态隔离；`flip` `nextPlan` 保留 `grossFeeBps`/`rebateRate`；`scalpBacktest` 默认费率复用 `scalpFeeOf`；`order-bench.ts` 改用 `roundHyperliquidPrice(..., false)` 且单测更新至 `176.63`；`entropyExchangeFeeBps` 非有限折扣防御与 `normalizeSummary` `netUsd - rebateUsd` 守恒；新增全部单测均实触生产分支，文档与 27 文件变更范围一致且无残留临时文件，满足 R3 合并门槛。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过。
- 组件隔离：`node deploy/component-digests.mjs .` 通过（已清理临时 `.*-sha256` 文件），`test/architecture.test.ts` 通过，执行面零改动。
- 定向单测（Windows 本机）：`test/varlighter.test.ts`、`test/dex-live.test.ts`、`test/dex-order-bench.test.ts`、`test/dex-arb-adaptive.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-entropy-cost.test.ts`、`test/dex-scalp.test.ts`、`test/dex-scalp-stats.test.ts`、`test/dex-scalp-telemetry.test.ts`、`test/mcp-readonly.test.ts`、`test/read-redact.test.ts`、`test/architecture.test.ts`、`web/test/varlighter-scalp-form.test.mjs` 全部通过。
- 浏览器双视口验收（`node scripts/dev-varlighter.ts --port 4743`，`1280×800` 与 `390×844`）：`#/varlighter/scalp` 与 `#/varlighter/ready` T3 拆账、非 growth 10×、旧行兼容与账户筛选均核验通过，两视口均零横向溢出、零内联 `style=`、零 console/pageerror/CSP 报错。
- 未在 Windows 本地执行：全套 `pnpm test` 与 Linux 平台安装/systemd 验收（交由 Linux CI 主线门禁验证）；生产服务器实盘跳过率、3s 静默保活与双周实领 HYPE 返佣对账（已登记 [live-results.md](../live-results.md)）。
