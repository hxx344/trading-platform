# CrossEx 盘口档数/折算均价、对冲腿 Gate RPI 与未持久化组合杠杆读取 R2 审查记录

- **日期**：2026-12-20
- **风险等级**：R2（只读盘口推送、定价展示字段与账户实时杠杆查询合约范围，不改变下单/平仓/锁/账本写入边界）
- **覆盖区间**：`77103bf0..4b1c3429`（`v0.329.2` 之上；变基前审查提交为 `caf737a3..38e928c2`，变基零冲突）
- **发布版本**：`v0.329.3`
- **回滚基线**：`v0.329.2`（`77103bf0`，无数据结构或配置变化，直接回退即可）

## 审查轮次与结论

| 轮次 | 范围 | 结论 | 发现与处置 |
| --- | --- | --- | --- |
| 第 1 轮独立只读审查 | `caf737a3..51c17314` | CHANGES_REQUESTED（P0: 0 / P1: 1 / P2: 2 / P3: 0） | 见下表，已在 `38e928c2` 全部关闭 |
| 第 2 轮独立增量复审 | `51c17314..38e928c2` | **APPROVED**（P0: 0 / P1: 0 / P2: 0 / P3: 0） | 全部 3 项核实关闭，无新发现 |

## 发现与修复清单

| 级别 | 位置 | 问题与修复 | 状态 |
| --- | --- | --- | --- |
| P1 | `src/crossex/pricing.ts`、`web/src/crossex/CrossExMarket.tsx` | 非 1:1 自定义等股（`qty`）组合或不等量 `rpiQty`/`hedgeQty` 时，`compareDepth` 仍用不同股数总额相除计算 1:1 价差与净额导致失真。已收紧 `compareDepth` 仅当 `longQty.eq(qty) && hedgeQty.eq(qty)` 时计算 `trade()`，并在 `CrossExMarket.tsx` 将 1:1 开平价差与费用净额块收紧至 `showSpreadRows`（legacy 或 `qty` 1:1 多空组合）。 | 已关闭（`38e928c2`） |
| P2 | `web/src/crossex/CrossExMarket.tsx` | `showRpiB` 或 `notionalPair` 场景下，Gate 含 RPI 与普通盘时差 > 2s 会误触发“两腿相差超过 2 秒，已隐藏对应价差”。已将 `skew` 收敛为 `showSpreadRows && (regular.skew || (showRpiA && inclusive.skew))`。 | 已关闭（`38e928c2`） |
| P2 | `web/test/crossex-form.test.mjs`、`test/crossex-multi-pair.test.ts` | 补齐 `compareDepth` 不等量与零量边界单测、`books.ts` Gate 位于 `legB` 时 RPI 撤盘 `withdrawn.rpi` 隔离测试，以及未持久化 `activePair` 下 `leverage` 命令与 `rebalancePreview` 的 `trackedSymbols` 透传测试。 | 已关闭（`38e928c2`） |

## 验证证据

- 本地 Windows 原生：`pnpm check`、`pnpm build:web`、`node --test test/crossex-multi-pair.test.ts test/crossex-books.test.ts test/rollback-preview.test.ts web/test/crossex-form.test.mjs`、`node --test test/crossex-execution.test.ts`、`node --test web/browser/crossex.test.mjs`（15/15，含 1280/390 布局与零内联样式检查）全部通过；复审员另行核验 `pnpm lint:ts` 通过。
- 未运行：真实 Gate CrossEx 账户与 `probes/`；全量 Linux 测试交由主线发布 CI 把关。
