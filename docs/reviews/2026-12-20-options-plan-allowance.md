# 期权确认弹窗净价限制改为「允许让步（USD / %）」R3 审查记录

- **日期**：2026-12-20
- **风险等级**：R3（直接决定期权开仓与平仓实盘提交的 `minNetIncomeUsd` / `maxNetCostUsd` 净价限制、自然语言底线预览与确认防线）
- **覆盖区间**：`93ebcf2b..6f551f32`（`v0.330.0` 之上，含功能基线 `ae2b5370` 与首审修复 `6f551f32`）
- **发布版本**：`v0.331.0`
- **回滚基线**：`v0.330.0`（`93ebcf2b`）。本次改动仅涉及前端弹窗/表单与文档测试，不改 `src/options/*`、`src/service/options.ts` 后端校验契约或 `options.sqlite` 表结构；回退执行 `sudo bash install.sh --version v0.330.0` 并刷新页面即可恢复旧版确认框，无需停仓、改配置或迁移数据。

## 审查轮次与结论

| 轮次 | 范围 | 结论 | 发现与处置 |
| --- | --- | --- | --- |
| 第 1 轮独立只读审查 | `e629ad74`（变基至 `93ebcf2b` 后对应 `ae2b5370`） | CHANGES_REQUESTED（P0: 0 / P1: 1 / P2: 2 / P3: 1） | 核实核心换算、取整方向、确认复位、在途锁死与 CSP 均正确；发现 1 项 P1（主线已升至 `v0.330.0`，需变基并同步回滚版本）、2 项 P2 与 1 项 P3，全部在 `6f551f32` 修复 |
| 第 2 轮独立增量复审 | `ae2b5370..6f551f32` | **PASS**（P0: 0 / P1: 0 / P2: 0 / P3: 0） | 全部首轮 P1/P2/P3 逐项核实关闭，真实引擎 `reserveNet` 闭环测试与移动端断言有效，无新问题或回归 |

## 已关闭发现

| 级别 | 位置 | 问题与修复 | 关闭提交 |
| --- | --- | --- | --- |
| P1 | `docs/options.md` | 审查期间 `origin/main` 已推进至 `v0.330.0`（`93ebcf2b`），文档仍写回滚版本 `v0.329.3`。已将分支无冲突变基至 `origin/main`（`93ebcf2b`），并将 `docs/options.md:527,543` 两处回滚基线同步更新为 `v0.330.0`。 | `6f551f32` |
| P2 | `web/src/options/options.css` | `@media (max-width:760px)` 中 `#planAllowance{font-size:16px}` 位于文件前段，被后方 `font:14px var(--mono)` 层叠覆盖，导致 390px 移动端输入框仍为 14px。已移除前段旧规则，并在基础样式之后的底部 `@media (max-width:760px)` 块补充 `.options-desk #planAllowance{font-size:16px}`。 | `6f551f32` |
| P2 | `test/options-form.test.ts`、`web/browser/options-taker.test.mjs` | 缺少（a）勾选确认后再编辑输入或点快捷预设清确认、（b）`>100%`（`101%`）在浏览器端禁用提交、（c）390px 视口 `getComputedStyle(input).fontSize === '16px'` 断言、（d）`startBody` 输出直连真实 `createOptionsEngine` / `reserveNet` 的净支出开仓、净收入平仓与跨零翻号平仓契约测试。已在两份测试文件中完整补齐。 | `6f551f32` |
| P3 | `web/src/options/OptionsPlanDialog.tsx`、`web/src/options/options.css` | `takerOn` 提示文案误写“突破下面的成交底线”（实际成交底线在提示段上方）、`!plan` 分支未复位 `allowance`/`unit`/`taker`、`options.css` 两处硬编码 `4px`/`6px` 圆角。已改为“突破上面的成交底线”、补齐 `!plan` 状态复位并将圆角统一为 `var(--radius-sm)`。 | `6f551f32` |

## 关键行为取舍与安全边界

- **后端契约零变更**：保留 `minNetIncomeUsd`（开仓）与 `maxNetCostUsd`（平仓）字段与后端 `reserveNet` / `takerPreflight` / `optionsViews.start` 校验，由 `web/src/options/options-form.ts` 的 `resolvePlanAllowance()` 唯一换算并同时驱动页面自然语言底线预览（`#planFloor`）与 `startBody()` 提交载荷。
- **取整方向与精度**：`floorNet4()` 对换算净额按 4 位小数向更宽松侧（净额向下 / 平仓净支出向上）收敛，消除 IEEE-754 尾差且最大上浮偏差小于后端 `EPSILON (1e-9)`。
- **防误操作联锁**：`%` 档位以 `|baseNetUsd|` 为基准、上限 `100%`，并在 `|baseNetUsd| < 1e-4` 的近零净额组合中自动禁用 `%`；切换 `USD`/`%` 自动归零、切换对手价自动复位为 `0 USD`、任何让步编辑/预设/单位/模式切换均清除二次确认勾选；`pending || sending` 期间锁死全部控件以保持重试 `requestId` 指纹一致。

## 验证证据

- **在 `6f551f32` 全部通过**：
  - `pnpm check`
  - `node --test --test-reporter=dot test/options-form.test.ts test/options-ai-form.test.ts web/test/options-form.test.mjs`
  - `pnpm build:web`
  - `node --test --test-reporter=dot web/browser/options-taker.test.mjs`
  - `node --test --test-reporter=dot web/browser/m50.test.mjs`
  - `node --test --test-reporter=dot web/browser/options-custom.test.mjs`
  - `node --test --test-reporter=dot web/browser/options-ai-multi-group.test.mjs`
- **未运行**：真实 Bybit 主网账户实盘下单（未获实盘授权，已用本地替身后端与真实 `createOptionsEngine` 契约测试覆盖）；全仓 `pnpm test` 与 Linux 专项交由主线发布 CI 执行。
