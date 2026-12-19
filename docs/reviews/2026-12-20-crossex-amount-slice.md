# CrossEx 委托面板按金额分批折算与总量/单批提示分离 R3 审查记录

- **日期**：2026-12-20
- **风险等级**：R3（直接决定 CrossEx 实盘分时开仓按金额折算模式下的每批数量 `plan.slice`、总量与单批提示展示、实时盘口预览锁定以及切股数/切平仓状态同步）
- **覆盖区间**：`966f4bda..6dd297fd`（`v0.331.0` 之上，含功能基线 `9d191c74` 与首审修复 `6dd297fd`）
- **发布版本**：`v0.332.0`
- **回滚基线**：`v0.331.0`（`966f4bda`）。本次改动仅涉及 CrossEx 前端表单折算、页面提示与文档测试，不改 `src/crossex/*` 后端契约、`Plan` 载荷字段或 SQLite 表结构；回退执行 `sudo bash install.sh --version v0.331.0` 并刷新页面即可恢复旧版委托面板，无需停仓、改配置或迁移数据。

## 审查轮次与结论

| 轮次 | 范围 | 结论 | 发现与处置 |
| --- | --- | --- | --- |
| 第 1 轮独立只读审查 | `966f4bda..9d191c74` | CHANGES_REQUESTED（P0: 0 / P1: 4 / P2: 1 / P3: 1） | 发现传统 KORU 切换过渡期缺双腿 `symbol` 校验、传统切 B 腿挂单单位与提示错用 `isLegacyPair`、切股数/切平仓受小额总量封顶污染、`Positions` 卡片填平仓未同步分批股数，以及部分测试缺口与显式 `pair` 转发细节；全部在 `6dd297fd` 修复关闭 |
| 第 2 轮独立增量复审 | `9d191c74..6dd297fd` | **PASS**（P0: 0 / P1: 0 / P2: 0 / P3: 0） | 全部首轮 4 项 P1、1 项 P2 与 1 项 P3 逐项核实关闭，核对全部 `switchToQuantityPatch` / `closeSwitchPatch` 调用点无遗漏，无新问题或回归，无需升级深审 |

## 已关闭发现

| 级别 | 位置 | 问题与修复 | 关闭提交 |
| --- | --- | --- | --- |
| P1 | `web/src/crossex/crossex-form.ts`、`web/src/crossex/use-crossex.ts` | `marketMatchesDraft` 传统分支与 `use-crossex.ts` 的 `switchingShort` 未核对双腿 `symbol`，从 `Gate/BN EWY` 切回 `Gate/BN KORU` 的过渡帧可能误用旧盘口标价折算。已补齐双腿 `symbol` 一致性校验。 | `6dd297fd` |
| P1 | `web/src/crossex/CrossExPage.tsx`、`web/src/crossex/crossex-form.ts` | 传统 KORU 组合切换对冲腿挂单（`isLegacyPair && !isLegacyExecution`）时，金额标签、单位与 `estimateAmountDisplay` 仍按 `isLegacyPair` 走传统分支，显示 `USDT` 且在 `stepB > stepA` 时隐藏挂单腿单批股数。已统一按 `isLegacyExecution` 对齐执行口径（显示 `主腿 USD` 并展示挂单腿股数）。 | `6dd297fd` |
| P1 | `web/src/crossex/crossex-form.ts` | `closeSwitchPatch` 与 `switchToQuantityPatch` 在未预览时直接读取已被小额总金额封顶的 `plan.slice`，会污染切股数/切平仓后的每批股数。已改为仅在预览中沿用 `preview.plan.slice`，未预览时按 `sliceAmount` 独立折算且不覆写 `draft.sliceAmount`。 | `6dd297fd` |
| P1 | `web/src/crossex/CrossExAccount.tsx`、`web/src/crossex/CrossExPage.tsx` | 持仓卡片点击「填入平仓计划」仅切 `action: 'close'` 与 `qty`，未同步按金额模式折算出的每批股数。已接入 `closeSwitchPatch` 统一同步平仓方向与每批股数。 | `6dd297fd` |
| P2 | `web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs` | 补齐通用等股（`qty`）模式提示、多位小数/空白输入边界、4 项 P1 回归单测，以及浏览器端 2 秒轮询改价预览冻结、未封顶切股数与持仓卡片「填入平仓计划」端到端断言。 | `6dd297fd` |
| P3 | `web/src/crossex/crossex-form.ts` | `estimateAmountDisplay` 内部将显式传入的 `pair` 同步转发至草稿上下文，消除显式传参与默认草稿组合漂移的隐患。 | `6dd297fd` |

## 关键行为取舍与安全边界

- **后端契约与落盘零变更**：仅在前端 `web/src/crossex/crossex-form.ts` 将 `sliceAmount`（默认 `'5000'`，传统执行 `USDT`、通用及 B 腿挂单执行主腿 `USD`）按与总金额一致的标记价、步长与下界规则折算为 `plan.slice`；`单次` 模式保持整笔不分批，`按股数` 与 `只减平仓` 保持股数输入不变。
- **总量与单批提示严格分离**：总金额行下方仅展示总量（主腿与挂单腿总股数），每批上限行下方展示单批上限对应股数；预览激活期间（`preview.plan` + `preview.pricing`）严格冻结为预览快照，常规 2 秒后台轮询刷新盘口不改变预览提示与提交数量。
- **跨模式切换不污染**：`sliceAmount` 与 `slice` 分开保存；切 `按股数` 或切 `只减平仓`（含持仓卡片「填入平仓计划」）时，未预览按未受小额试单总量封顶的独立折算结果回填 `slice`，保留原 `sliceAmount` 以便切回按金额模式。

## 验证证据

- **在 `6dd297fd` 已通过**：
  - `pnpm check`
  - `pnpm build:web`
  - `node --test --test-reporter=dot web/test/crossex-form.test.mjs`（25/25 通过）
  - `node --test --test-reporter=dot web/browser/crossex.test.mjs`（同一构建产物 `web/dist/` 下 16 项既有场景全量通过 + 新增第 17 项「CrossEx 按金额分批折算、总量/单批提示分离、预览锁定与金额股数切换，1280 / 390」在测试脚本修正后定向复跑通过，确认零水平溢出、零内联 `style=` 与零 CSP 报错）
- **未运行**：真实 Gate CrossEx 账户实盘下单与 `probes/`（未获实盘授权，已用本地替身后端与单元测试覆盖）；全仓 `pnpm test` 与 Linux 专项交由主线发布 CI 执行。
