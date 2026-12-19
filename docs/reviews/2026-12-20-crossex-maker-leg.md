# CrossEx 委托面板双边选 Maker 与 RPI 智能默认 R3 审查记录

- **日期**：2026-12-20
- **风险等级**：R3（涉及双腿挂单/对冲腿角色切换、任务落盘字段 `Plan.makerLeg`、撤单守卫与 `cx-` 未决原单后台恢复）
- **覆盖区间**：`523ce129..4f06f59a`（`v0.329.3` 之上，含 `9cae199c`、`a47eafb3`、`4f06f59a`）
- **发布版本**：`v0.330.0`
- **回滚基线**：`v0.329.3`（`523ce129`，无 SQLite DDL 变更；回滚前需确认不存在 `makerLeg === 'B'` 的在途/暂停/待核对任务及 `cx-` 未决委托，`src/service/rollback-rules.ts` 已登记 `crossex-maker-leg-b` 手动核清规则）

## 审查轮次与结论

| 轮次 | 范围 | 结论 | 发现与处置 |
| --- | --- | --- | --- |
| 第 1 轮独立只读审查 | `523ce129..9cae199c` | CHANGES_REQUESTED（P0: 0 / P1: 4 / P2: 6 / P3: 4） | 核心 P1/P2 已在 `a47eafb3` 关闭 |
| 第 2 轮独立增量复审 | `9cae199c..a47eafb3` | **PASS**（P0: 0 / P1: 0 / P2: 2 / P3: 4） | 全部 P1 与首轮 P2 核实关闭；遗留 2 项 P2 与 2 项 P3 在 `4f06f59a` 收口，另 2 项低风险 P3 见下方登记 |
| 第 3 轮独立增量复审 | `a47eafb3..4f06f59a` | **PASS**（P0: 0 / P1: 0 / P2: 0 / P3: 0） | 全部收口项核实关闭，无新问题或回归 |

## 已关闭关键发现

| 级别 | 位置 | 问题与修复 | 关闭提交 |
| --- | --- | --- | --- |
| P1 | `src/crossex/generic-exec.ts` | `isPairCleanlyMatched` 未拦截 `qty` 轻微漂移及 `notional` 未足额对冲/残腿。已改为 `qty` 严格零漂移（`allowRatioDrift: false`），`notional` 拦截未成交或部分成交 `cx-[ih]-` 及无对冲的已成交 `cx-[mrf]-`。 | `a47eafb3` |
| P1 | `src/crossex/generic-exec.ts` | `legA` 成交进度 `job.done` 与 `job.batches` 未随终态原子落盘。已在 `applyGenericTerminal` 同事务内原子推进（按 `sym === pair.legA.symbol && filled > 0` 与 `isGenericHedgeText(order.text)`），并在 `reconcileGenericPending` 完成收尾。 | `a47eafb3` |
| P1 | `src/crossex/service.ts`、`src/crossex/generic-exec.ts` | `cx-` 长驻挂单缺少独立后台有界退避撤单与排空保护，单轮瞬时撤单失败会中断撤单。已拆分 `needsLegacyRecovery()` 与 `needsGenericMakerRecovery()`（最长 10 轮、指数退避 3–30 秒且持锁期间最短 30 秒，排除身份/证据冲突并纳入 SIGTERM 排空），`resolvePendingOrder` 最多有界重试 3 次撤单。 | `a47eafb3` |
| P1 | `src/crossex/pair-pricing.ts`、`src/crossex/service.ts`、`src/crossex/generic-exec.ts` | `start` 与 `executePairBatch` L205 双腿名义配额口径不一致，且前置拒绝会抛异常置 `halted = true`。已抽离共享 `estimatePairBatchUsd`，前置 `requirePlan`/L205 拒绝转 `paused`，保留 `job.pending`/`job.ioc` 的拒绝转 `review`。 | `a47eafb3` |
| P2 | `src/crossex/generic-exec.ts`、`src/crossex/execution.ts`、`src/crossex/history.ts`、`web/src/crossex/*` | 补齐 `requirePlan(..., job.startOwned ?? '0')`、`conflictResolveBarrier` 拦截非 legacy 并隐藏无效按钮、`canHandoffConflict` 校验全合约空仓、`makerPx` 按 `tick` 保守取整、`mark > 0` 校验、`history.ts` 优先 `cx-f-` 与同币校验、`selectRpi` 缺 `rule` 守卫、`use-crossex.ts` 文案与 `makerLeg` 复核。 | `a47eafb3` |
| P2 | `src/crossex/service.ts` | `needsGenericMakerRecovery()` 未纳入 `MAX_GENERIC_RECOVERY_ATTEMPTS` 预算判断，导致耗尽后 SIGTERM 排空与 `tick()` 口径不一致。已抽离 `hasGenericRecoveryBudget()` 并统一由 `needsGenericMakerRecovery()` 与 `needsRecovery()` 复用。 | `4f06f59a` |
| P2 | `test/crossex-multi-pair.test.ts` | 清理死变量 `svcCancelHits`/`svcStopAfterPlace`，并将 `openCrossEx.tick()` 恢复回归测试扩展为 3 个子场景：3 次瞬时撤单失败后自动结清、错配订单号 `900002` 触发 `pendingIdentityConflict` 拦截撤单、持续失败满 10 轮（33 次 `cancel`）后停止后台重试。 | `4f06f59a` |
| P3 | `src/crossex/generic-exec.ts`、`docs/crossex.md` | `resolvePendingOrder` 捕获 `cancelMaker` 的 `ContractError`（租约/锁/指纹/身份不匹配）时立即中止本轮剩余重试；文档补充持锁期间退避最短 30 秒。 | `4f06f59a` |

## 保留登记（低风险 P3）

1. `src/crossex/generic-exec.ts` / `web/src/crossex/CrossExAccount.tsx`：`job.batches` 在 0 成交 `cx-i-` 撤单时仍沿用既有语义递增，UI 显示为 `已结成交单 N 笔`（后续整理进度文案时再对齐）。
2. `web/src/crossex/CrossExAccount.tsx`：`isLegacyPair && !isLegacy` 处于 `review && !unsettled && residual.isZero()` 时未展示额外 Callout，且 `!isLegacyPair` 下的 `'全部归属合约'` 文案分支不可达（后续 UI 清理时收敛）。

## 行为取舍与待实盘核实

- **行为取舍**：传统 KORU 1:1 组合保持 `makerLeg === 'A'` 走既有 `koru-` / `rpi.ts`（私有 WS 0ms 追价 + Binance 市价对冲）零变化；当切换为 `makerLeg === 'B'`（如 `BN KORU 空` 挂单）时，统一改走 `cx-` 通用链路（45s TTL 挂单 + REST 核单 + 有界撤单 + 限价 IOC 对冲，无 WS 追价与市价对冲），界面角标与提示同步反映。
- **待上线后以最小量实盘核实**：非 `GATE` 场所（`BINANCE`/`OKX`/`DERIBIT`/`HYPERLIQUID` 等）在 Gate CrossEx 上对 `POC`/`RPI` 挂单的真实 `support_rpi`、拒单标签与 REST 撤单时延。

## 验证证据

- **在 `4f06f59a` 已通过**：`pnpm check`；`node --test --test-reporter=dot test/crossex-multi-pair.test.ts`（12/12）；`test/rollback-preview.test.ts`。
- **在 `a47eafb3` 已通过（相关文件未再变动）**：`pnpm build:web`；`test/crossex-history.test.ts`、`test/crossex-refusal-contract.test.ts`、`test/read-token.test.ts`、`web/test/crossex-form.test.mjs`（24/24）；`web/browser/crossex.test.mjs` 定向复测（`CrossEx 委托面板双边选 Maker`、`CrossEx 冲突死循环解困` 2/2）。
- **在 `9cae199c` 已通过（未再变动的既有链路）**：`test/crossex-{books,client,pricing,setup,rpi,execution,ws}.test.ts` 及全量 `web/browser/crossex.test.mjs`（16/16）。
- **未运行**：真实 Gate CrossEx 账户与 `probes/`；全量 `pnpm test` 与 Linux 专项交由主线发布 CI 执行。
