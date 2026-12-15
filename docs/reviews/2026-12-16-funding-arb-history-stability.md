# 跨所资金费优先回补当前屏、显式回补状态与跨周期已结算稳定度

2026-12-16，R2。基线 `f773bcb9`（v0.289.0），功能提交 `096e56f5`，修复提交 `ae7c6367`。回退至 v0.289.0 无需迁移数据或配置。

范围包括 `src/vendor/perpetual-funding-history-service.mjs`、`src/funding-arb/{types,settled,feed,alerts}.ts`、`web/src/FundingArbPage.tsx`、`test/perpetual/funding-history.test.mjs`、`test/funding-arb{,-alerts}.test.ts`、`web/browser/funding-arb.test.mjs` 和模块文档。仅涉及共享永续历史调度顺序、跨所资金费历史回补优先级、显式回补状态、跨周期已结算稳定度、页面展示与监控告警，无交易执行、凭据鉴权、存储结构或部署变更。

## 独立审查

首轮由独立只读子代理核查 `f773bcb9..096e56f5`（R2 级别），结论为可合并（P0: 0、P1: 0、P2: 2、P3: 2）。全部 4 项均已闭环修复（代码与测试在 `ae7c6367`，文档同步在后续文档提交）：

- **P2-1** `computeSettledPairStability` 在较慢腿末笔结算早于 `end` 使对齐区间 `[tStart, tEnd]` 左移时，未复核扩展段内是否存在未修复的结算缺口。修复在 `src/funding-arb/settled.ts` 中新增 `lastTimeAtOrBefore`，对实际积分跨越的 `(left, tEnd]` 区间通过 `hasSettlementGap(settlementGaps(records, schedule), left, tEnd)` 复核，命中缺口时返回 `null` 回退本地采样，并补充缺口触发与补齐恢复的失败路径测试。
- **P2-2** `readBatch` 整批返回 400 进入逐对隔离时清空了同批全部 `entry.data`，使同批原本健康的组合短暂闪回 `pending`（「回补中」）。修复在 `status === 400 && batch.length > 1` 时保留未过期既有缓存（仍由 `isFresh`/`matches` 拦截过期数据），仅在单对 400 或非 400 错误时清除并标 `batchError`，并补充多对 400 隔离保护单测。
- **P3-1** 同步更新 `docs/funding-arb.md` 第 4.1 节与第 9 节，使其与 300 腿工作集上限、六档 8:1 调度、`settledStatus` 及跨周期已结算稳定度一致。
- **P3-2** 在 `web/src/FundingArbPage.tsx` 中，当 `stability?.sufficient` 为假时省略自选卡与详情 KPI 的「本地 15 分钟采样」来源前缀，避免与上方 `回补中` / `暂不支持结算` 产生歧义。

第二名独立只读子代理增量复审 `096e56f5..ae7c6367` 及直接调用方与新增失败路径测试，确认 3 项代码修复均真闭环且无回归，P0/P1/P2/P3 均为 0，无需升级深审。

## 验证

- Windows 原生 `pnpm check` 与 `pnpm build:web` 均在修复后通过。
- 单元测试：
  - 修复后执行 `node --test --test-reporter=dot test/funding-arb.test.ts test/funding-arb-alerts.test.ts` 全部通过（含自选/当前屏插队、300 腿工作集上限、`onWake` 唤醒、`settledStatus` 全部状态、跨周期错位/抖动/换周期/翻号/12h 回退、左移缺口复核、多对 400 隔离保留健康缓存与告警来源标注）。
  - 复用基线 `096e56f5` 通过的 `test/perpetual/funding-history.test.mjs`、`test/monitor-perpetual-funding.test.ts`、`web/test/perpetual/scanner-data-feed.test.mjs`、`web/test/funding-arb-form.test.mjs`、`test/architecture.test.ts`、`test/web-css.test.ts`（`ae7c6367` 未触及共享历史服务、表单、架构依赖或样式表）。
- 浏览器验收：修复后基于最新 `web/dist` 执行 `node --test --test-reporter=dot web/browser/funding-arb.test.mjs` 通过，覆盖 1280×800 与 390×844 下 `回补中` 徽章、`历史不足`、`暂不支持结算`、7d `已结算 8h · 21 期` 高稳定、详情 KPI 联动、严格 CSP 与零横向溢出；复用基线通过的 `web/browser/loading.test.mjs`。
- 未运行：真实交易所接口、生产服务器实际冷启动回补耗时与 Linux 完整 CI（由原子推送后主线 CI 与发布工作流门禁执行）。
