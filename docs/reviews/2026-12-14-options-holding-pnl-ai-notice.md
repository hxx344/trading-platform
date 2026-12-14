# 期权收益页当前持仓盈亏与 AI 提案导航提示（R2）

## 范围与回退

基于基线 `v0.282.0`（`760bbcdc`），提交区间 `origin/main..984bc617`（功能基线 `46526d5d`，审查修复 `984bc617`）。

- 后端：`src/options/performance.ts`（`expiryRange`、每组 `expiryPnl`、按币种 `holdings`）、`src/options/engine.ts`（收益视图带出 `holdings`）、`src/options/ai-service.ts`（`notice()`）、`src/options/module-http.ts` 与 `src/service/options.ts`（`GET /api/options/ai/notice`）。
- 页面：`web/src/OptionsPerformance.tsx`、`web/src/options-form.ts`（`expiryBound`）、`web/src/options-types.ts`、`web/src/options-ai-form.ts`、`web/src/options-ai-types.ts`、`web/src/OptionsAi.tsx`、`web/src/OptionsPage.tsx`、`web/src/App.tsx`、`web/src/TerminalShell.tsx`。
- 测试与文档：`test/options-performance.test.ts`、`test/options-custom.test.ts`、`test/options-form.test.ts`、`test/options-ai-form.test.ts`、`test/options-ai-service.test.ts`、`test/options-ai-http.test.ts`、`docs/options.md`。

等级 R2：只读展示与一个只读接口，不触及下单、采样、纳入统计、配置与库结构；算错会显示错误数字。新接口不在只读令牌表里（403），与其余 `/api/options/ai*` 一致。回滚版本 **`v0.282.0`**（`760bbcdc`），无配置或数据迁移，直接装回即可。

## 独立审查

### 首轮（`/review`，独立子代理，范围 `origin/main..46526d5d`）

结论：**P0：0，P1：0，P2：2，P3：4**。已核实无问题的内容：`expiryRange` 的取点与无上限判定、`base` 口径（已实现 − 剩余仓位分摊开仓费 − 剩余权利金）、交割证据部分退役后按剩余腿推算、跨到期日置空、既有 `markToMarketPnl` 表达式与采样、纳入统计路径未变、收益缓存失效键对新字段仍然充分、新接口对只读令牌答 403、`/api/options/performance` 新增字段只有聚合金额（L215 不触发）、页面对旧服务缺字段的兼容。

问题与处理：

1. `[P2]` 导航圆点与「新提案」标记没有时效出口：读取失败时沿用上次结果，AI 页签执行或忽略提案后最长滞后 30 秒（D2，L089）。**已修复**：三处读取都加 `clearOnError`，读不到就不显示；`OptionsAiPane` 订阅同一路径，最新提案的编号、状态或是否过期变化时立即重读。浏览器核对：分析完成后约 2 秒出现，忽略后随即消失。
2. `[P2]` 测试没覆盖交割证据部分退役，页面侧判定无测试（D6）。**已修复**：`test/options-custom.test.ts` 的跨到期日账本用例补 `expiryPnl` 与 `holdings` 断言；`bound()` 移到 `options-form.ts` 的 `expiryBound` 并补断言；`optionsAiNoticeText` 补断言。
3. `[P3]` 到期日不同的多组相加前不先合并同一到期日的组合，同到期日的对冲被算成两侧无上限。**已修复**：按到期日分桶合并后再相加，新增用例。
4. `[P3]` 平仓提案只判「有跟踪组合」，目标组已不在跟踪时仍提示。**已修复**：复用 `evaluateProposalLive` 的目标判定，新增断言。
5. `[P3]` `expiryPnl` 只按台账剩余数量推算，到期后交割记录到达前仍显示。**登记为已知限制**：`buildPerformance` 不带当前时间，不为此改接口；页面说明与 `docs/options.md` 已写明。
6. `[P3]` 浮动盈亏旁不显示估值时间。**已修复**：标题后带最近一次持仓读取时间。

### 二轮增量复核（独立子代理，范围 `46526d5d..984bc617`）

结论：**PASS（P0：0，P1：0，P2：0，P3：1）**。六条逐条核为闭环：同一路径三处订阅共用一个 store 条目与同一个 `clearOnError`，`refresh` 对所有订阅者生效；`OptionsAiPane` 的重读只在提案编号、状态或是否过期变化时触发，首次加载不多读，无请求风暴；分桶合并的新用例手算一致（6SEP 桶 198 / −9802，13SEP 桶 399 / −94601，合计 597 / −104403）；`notice()` 的平仓目标判定与 `evaluateProposalLive` 逐条一致。无需升级深审的新分支。

- `[P3]` 平仓目标判定在 `notice()`、`evaluateProposalLive` 与 `markCloseExecuted` 三处各写一份，日后可能分叉。**登记，未改**：当前一致，抽公共函数留待下次改动这段逻辑时一起做。

## 验证

- 已运行（Windows 本机）：
  - `pnpm check`：通过。
  - `pnpm build:web`：通过。
  - `node --test test/options-performance.test.ts test/options-custom.test.ts test/options-form.test.ts test/options-ai-form.test.ts test/options-ai-service.test.ts test/options-ai-http.test.ts test/read-token.test.ts test/web-css.test.ts`：99 通过。
  - 替身后端 `scripts/dev-options-ai.ts` 浏览器验收，`1280×800` 与 `390×844`：收益页两行统计与展开的组合详情，牛市看涨价差（0.1 BTC，100000 / 106000）显示浮动盈亏 `$-29`、到期最高盈利 `$571`、最大亏损 `$-29`，与手算一致；整页横向溢出为 0；侧栏期权图标圆点、悬停文字与「AI 提案」页签的“新提案”随提案出现与消失；控制台只有替身缺失接口（`/api/update`、`/api/host`、`/api/read-token`）的 404。
  - 分支 CI（`gh workflow run ci.yml --ref claude/floating-pnl-option-proposals-ee8469`）：`46526d5d` 与 `984bc617` 两次均通过（运行 49257448201、49258630606）。
- 未运行：
  - 真实 Bybit 账户。到期盈亏不含交割手续费，真实交割后与页面数字的差额待线上核对。
  - 跨到期日组合、无上限一侧与多组持仓的页面形态没有替身场景，只由单元测试覆盖。
