# 总览已确认待人工任务排噪与原生跨所定位审查

2026-12-21，R2。功能及修复范围 `3c3d1512..ed927398`（原评审基线 `aafa6472..0619e1ce` 无冲突变基对齐主线 `v0.342.0`，主线新增改动仅涉 `analytics` 与 `cap-yt`、与本次文件零重叠）。回滚到已成功发布的正式版 `v0.341.1`（或 `v0.341.0`），无需调整配置或迁移数据库。

## 范围

- `src/legs/executor.ts`、`src/native-spread/executor-runtime.ts`、`src/service/global-risk.ts`：总览任务状态查询补充 `acknowledgedAt`、`locked`、`strategyPending`，并集保留 `final = 0` 未终结与持锁任务避免超 `LIMIT 20` 漏报；原生概览直接复用 `executor.recentJobStatuses(20, 'native')`；`countJobs()` 按严格 fail-closed 口径排除已确认且解锁、无孤儿策略的 `attention` 历史任务；原生跨所总览摘要附带来源拆分（单腿/规则/任务）。不改下单、平仓、锁写入或库表结构。
- `web/src/native-spread/NativeSpreadPage.tsx`、`web/src/native-spread/native-spread.css`、`web/src/dual-leg/oil-form.ts`：原生跨所页顶部新增待人工处理提醒条与分区定位按钮（仅存在待处理项时展示），对齐前端 `pendingAttentionJobCount` 与 `jobActions()` 在“已解锁但明确未确认”防御态下的一致性。
- `docs/global-risk.md`、后端定向测试（`test/global-risk.test.ts`、`test/executor.test.ts`、`test/native-spread.test.ts`、`test/oil-form.test.ts`）及浏览器测试（`web/browser/native-accounts.test.mjs`、`web/browser/overview.test.mjs`）。

## 审查

作者自审后，首轮独立只读审查者检查变基前基线 `aafa6472..d35705a3`（对应变基后 `ee8a8721`），结论为 P0 = 0、P1 = 0，提出 4 项 P2 与 1 项 P3。修复提交 `0619e1ce`（对应变基后 `ed927398`）。

- P2-1（已修复）。防御态下若存在“已解锁但 `acknowledgedAt` 为空/非正”的 `attention` 任务，总览与页面顶部会计入待人工，而旧 `jobActions()` 仅看 `locked` 会将其折叠且隐藏确认按钮。`JobFlags` 增加可选 `acknowledgedAt?: number | null`，在显式未确认时同样放行 `acknowledge`（保持省略该字段的旧调用方不变），并补齐 `test/oil-form.test.ts` 与浏览器双视口用例。
- P2-2（已修复）。`isAcknowledgedAttentionJob()` 与 `NativeSpreadPage.tsx` 的 `pendingAttentionJobCount` 改用严格类型校验（`typeof acknowledgedAt === 'number' && Number.isFinite(acknowledgedAt) && acknowledgedAt > 0 && locked === false && strategyPending === false`），缺字段、原始数字标志或 `NaN` 均 fail-closed 计入待人工；`test/global-risk.test.ts` 已补测。
- P2-3（SQL 去重已修复；日报统计登记延后）。`nativeOverviewStateView()` 改为直接调用 `executor.recentJobStatuses(20, 'native')`，消除与 `executor.ts` 重复的孤儿策略子查询。关联观察项 `src/service/daily-report-wiring.ts`（`summarizeJobs`）暂登记延后：日报 `buildExecutionReview` 将 `attention` 与 `failed` 合并作历史异常成交（`abnormal_fill`）复盘，已人工确认的当日异常成交本身仍属复盘范围；后续若需细分，应拆出独立字段而非在日报中隐藏历史异常。
- P2-4（已修复）。`recentJobs()` 将 `if (addedActive) views.sort(...)` 移到四腿同行 `peer` 补齐之后，确保超限补齐的同行腿按 `createdAt` 降序；`test/executor.test.ts` 补齐 `goldoil`、`hynix`、`market = undefined`、未终结 `final = 0` 超限及四腿单腿持锁超限同行补齐测试；`web/browser/native-accounts.test.mjs` 补齐未配平单腿按钮定位断言。
- P3（已修复）。移除 `NativeSpreadPage.tsx` 中 `<section aria-label="待人工处理提醒">` 上冗余的 `role="region"`。

第二名独立只读审查者仅复核 `d35705a3..0619e1ce` 与直接调用方，确认上述已修复 P2 与 P3 均已关闭，无新增 P0、P1、P2 或 P3，复核通过。

## Windows 原生验证

功能基线（`d35705a3`）、P2 修复（`0619e1ce`）及变基对齐 `origin/main` 后的 `ed927398` 均在 Windows 原生环境通过 `pnpm check`、`pnpm run lint:ts`、`pnpm build:web` 与 `git diff --check`。

```powershell
node --test --test-reporter=dot test/oil-form.test.ts test/global-risk.test.ts test/executor.test.ts test/native-spread.test.ts test/goldoil.test.ts test/four-leg.test.ts test/hynix.test.ts test/summary.test.ts
node --test --test-reporter=dot web/browser/native-accounts.test.mjs web/browser/overview.test.mjs
```

浏览器验收覆盖 1280×800 与 390×844 双视口，确认已确认历史 `attention` 任务与手动仓位不触发待人工提醒、存在未配平单腿/待核规则/未确认任务（含已解锁异常态）时顶部提醒与定位按钮可用、无横向溢出、无内联样式且无 CSP 报错。全量 `pnpm test` 与 Linux 专项交由主线 GitHub Actions Linux CI 验收；未触碰真实交易所写操作或生产服务器。
