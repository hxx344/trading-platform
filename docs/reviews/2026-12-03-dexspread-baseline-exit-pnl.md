# R3 独立代码审查记录：实盘浮盈净额修复、持仓时间衰减与自适应出场演化、指数衰减加权基线

- **分支与基准**：`adaptive_exit_line_calculation`（变基对齐 `7735413`，`v0.158.3`）
- **拟发布版本 / 回滚目标**：`v0.159.0` / `v0.158.3`
- **风险定级**：R3（涉及 DEX 价差平仓触发条件、滚动基线追踪与实盘持仓估值口径）
- **改动范围**：
  - 后端：`src/varlighter/stats.ts`、`src/varlighter/strategy.ts`、`src/varlighter/engine.ts`、`src/varlighter/backtest.ts`、`src/varlighter/views.ts`
  - 前端：`web/src/varlighter/VarLighterLive.tsx`、`web/src/varlighter/varlighter-form.ts`
  - 测试：`test/varlighter.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-arb-adaptive.test.ts`、`web/test/varlighter-form.test.mjs`
  - 文档：`docs/dexspread.md`（第 20.2、47 节）、`docs/frontend.md`、`docs/varlighter.md`（第 4–5 节）

---

## 一、审查轮次与结论

### 第 1 轮独立只读审查（`research` 子代理，对照 `docs/code-review.md`）
- **结论**：`0 P0 / 0 P1 / 3 P2 / 1 P3`
- **P2 / P3 问题与处置**：
  1. **[P2-1] `src/varlighter/strategy.ts` 与 `src/varlighter/engine.ts` 非有限输入防呆**：已修复。`effectiveExitBps` 入口完整校验 `maxHoldMinutes > 0` 与 `Number.isFinite`、`baselineMedian`/`baseExitBps`/`at`/`openedAt`/`entrySpread`/`aFeeBps`/`bFeeBps`、`overrides.revertMinNetBps`/`revertSlippageBps`（仅在传值时校验）、`heldRatio`、`entryCostBps` 与末尾返回值；`engine.ts` `strategyOf` 约束 `aEntry > 0 && bEntry > 0 && Number.isFinite(aEntry) && Number.isFinite(bEntry)` 才计算比值，否则回退 `saved?.entrySpread ?? 0`。
  2. **[P2-2] 测试边界缺口**：已补齐并修复。覆盖 `RollingWindow.evict(now, false)` 使 `cachedSigma` 强制失效、`effectiveExitBps` 非法/非有限入参及缺 `entryCostBps` 兼容、自适应 `snap.ready === false` 回退开仓 `exitBps`、自适应单向收紧在 30% 时间衰减前触发实盘 `revert` 平仓、自适应回测 `bt.trades` 实际 `revert` 成交，以及第 2 轮复审发现的 `stop` 优先于衰减 `revert` 与衰减下宽点差防倒亏护栏真分支对照断言（`test/varlighter.test.ts`）。
  3. **[P2-3] 模块文档滞后**：已同步更新 `docs/dexspread.md`（第 20.2、47 节）、`docs/frontend.md`（第 762 行）与 `docs/varlighter.md`（第 4–5 节）及本审查记录。
  4. **[P3-1] `src/varlighter/stats.ts` `RollingWindow` 通用边界防御**：已修复。构造时 `!(rawDecay > 0 && rawDecay < 1)`（如极大 `halfLifeSamples` 舍入为 `1`）回退精确无权模式、`push` 忽略非有限 `time`/`value`、`weightedSigma` 等距时以 `sortedSeqs[left]! >= sortedSeqs[right]!` 对称选侧。

### 第 2 轮独立只读复审（`research` 子代理，仅看第 1 轮修复后的全量 `git diff HEAD`）
- **结论**：`生产与前端改动 PASS（0 P0 / 0 P1 / 0 代码 P2）`；指出 `test/varlighter.test.ts` 中 `stopAndRevert` 与 `wideLoss` 两处测试构造未真正进入衰减回归分支及本审查记录待补齐。随后已按复审建议修正这两处对照测试用例、写入本审查记录并完整重跑全部校验与 17 组定向测试全部通过。

---

## 二、合并前验证汇总（按最终代码定稿前后如实划分）

### 最终代码与测试定稿后实测
- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
- `pnpm build:web`（Vite 生产构建）：通过（exit 0）。
- `node deploy/component-digests.mjs .`：通过（exit 0；确认 `executor` 未导入 `src/varlighter/**`，已清理生成的临时 `.control/.dex/.executor/.market-sha256` 文件）。
- 17 个直接相关与关联测试文件（`test/{varlighter,dex-spread-hotpath,dex-arb-adaptive,dex-live,dex-fast-pipeline,dex-orders,dex-service,varlighter-local,asset-dex-spread,mcp-readonly,dex-ticks,dex-accounts,dex-scalp,dex-scalp-live}.test.ts` 与 `web/test/{varlighter-form,varlighter-arb-form,varlighter-arb-viz}.test.mjs`）：**385 项中 382 通过、0 失败**（`test/dex-service.test.ts` 中 3 项 Linux SQLite 文件锁用例在 Windows 下按平台预期跳过）。
- 变基至 `7735413`（`v0.158.3`）后额外运行并重验 `test/architecture.test.ts`、`pnpm check`、`pnpm build:web`、`node deploy/component-digests.mjs .` 与核心 DEX/前端套件全部通过。

### 前端源码定稿后、最终测试与文档补丁前的浏览器验收
- 通过 `scripts/dev-varlighter.ts --port 4745` 本地替身预览服务与内置 `browser` 子代理走查 `1280×800`（`#/varlighter`、`#/varlighter/ready`、`#/varlighter/arb`、`#/varlighter/detail/lighter:NVDA|entropy:NVDA`）及刷新后 `390×844`（`#/varlighter/ready`、`#/varlighter/arb`）：Console Error `0`、Page Error `0`、CSP 违规 `0`、无 `NaN`/`undefined` 占位、无页面级横向溢出（因预览数据不含在途实盘持仓，在途持仓行单元格交互与悬停提示另由 `web/test/varlighter-form.test.mjs` 与 `test/dex-spread-hotpath.test.ts` 覆盖）。走查结束后已停止预览进程。

### 本机未运行（交由 CI 与线上实测）
- 全仓 `pnpm test`、`deploy/test-install.sh` 与 Linux `systemd` 多组验收及 `test/dex-service.test.ts` 跳过的 3 项 Linux 库锁用例（由 GitHub Actions Ubuntu CI 执行）。
- 线上真实账户持仓与真实行情下 `SKHX` 等配对的实盘基线跟随、持仓衰减平仓及净浮盈展示核对。
