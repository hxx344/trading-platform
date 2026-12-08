# 代码审查记录：合约价差资金费模式可选并入 Variational 与资费稳定性

- **日期**：2026-12-09
- **风险等级**：R2（纯前端按需合成，零后端/IPC/SQLite/配置变更）
- **基线与回滚版本**：`v0.226.0`（`151d4b4f`）
- **结论**：第 1 轮 `CHANGES_REQUESTED` → 修复后第 2 轮增量复审 **`PASS`**

## 变更范围

- 新增：`web/src/perpetual-variational.ts`、`web/src/PerpetualVarDetail.tsx`、`web/test/perpetual/variational-funding.test.mjs`
- 修改：`web/src/MonitorPerpetual.tsx`、`web/src/MonitorPage.tsx`、`web/src/VarScreenerHistoryPanel.tsx`、`web/src/PerpetualChart.tsx`、`web/src/NativeSpreadImportButton.tsx`、`web/src/native-spread-form.ts`、`web/src/perpetual-scanner-filters.ts`、`web/src/perpetual-scanner-parts.tsx`、`web/src/perpetual-scanner-sort.ts`、`web/src/perpetual.css`、`web/src/var-screener.ts`、`web/test/native-spread-form.test.mjs`、`scripts/dev-monitor.ts`

## 第 1 轮独立审查发现与处置

1. **`[P1]` `partitionMetricPairsForBackend` 未排除即将/已到期下架的 11 所辅助腿**（`web/src/perpetual-variational.ts`）
   - **修复**：新增 `{ now?, includeVarHelpers? }` 选项，在索引同币种辅助外所腿时排除 `delisting === true` 及 `delistingAt <= now`，无健康同行时写入 `unsupportedExtKeys` 避免向 `/api/monitor/perpetual/{metrics,scanner-data}` 触发 HTTP 400。
2. **`[P1]` `scannerPairs` 传给 `selectScannerPairs` 时丢失真实 `PerpetualQuote` 元数据**（`web/src/MonitorPerpetual.tsx`）
   - **修复**：按 `exchange:symbol` 建立 `quoteByKey`，用真实报价水合 `scannerPartition.backendPairs` 后再传给 `selectScannerPairs`，保留 D2 缓存指纹失效语义。
3. **`[P2]` 仅历史资金费筛选/排序时仍为 Var 外所腿派发辅助配对**（`web/src/MonitorPerpetual.tsx`）
   - **修复**：`scannerPartition` 传入 `includeVarHelpers: scannerRequirements.metrics`，仅在需要成交额/持仓量时补齐外所辅助配对。
4. **`[P2]` 边界单测补齐**
   - **修复**：将纯函数 `buildVarFundingPlotSeries` 迁入 `web/src/var-screener.ts` 并由 `VarScreenerHistoryPanel.tsx` 重导出；补齐下架辅助腿排除、`includeVarHelpers: false`、缺稳定度 Var 行排序置底、`diffSign = -1` 符号翻转及 `prepareVarNativeSpreadImport` 对带点股票/`hyperliquid + NVDA` 的拒绝单测。
5. **`[P3]` 体验与无障碍细节**
   - **修复**：为 Var 详情区 `tablist` 补充键盘左右/Home/End 导航；高级设置排序下拉切入 `funding` 时同步触发默认 `spread.min="0"` 清理；`varModeActive` 下的 `emptyMessage` 区分单所/双所提示；`buildVarQuote` 最小周期兜底 `Math.max(0.001, ...)`；此外浏览器验收中发现展开详情进入 `paused` 时未冻结 `varMetrics`，已同步冻结至 `inspection.varMetrics`（`activeVarMetrics`）。

## 第 2 轮增量复审与验证

- 第 2 轮独立只读复审逐项确认 5 类问题全部闭环、无新引入 P0/P1/P2 回归，结论 **`PASS`**。
- 实测：`pnpm check`（exit 0）、`pnpm build:web`（exit 0，零内联样式）、`web/test/perpetual/variational-funding.test.mjs`、`web/test/native-spread-form.test.mjs`、`web/test/perpetual/scanner-{filters,sort,data-feed}.test.mjs`、`web/test/perpetual/preferences-transfer.test.mjs`、`test/var-screener.test.ts`、`test/var-screener-page.test.ts` 全数通过；`scripts/dev-monitor.ts --with-var-screener` 离线双视口（`1280×800`、`390×844`）浏览器验收通过，0 `console.error` / `pageerror` / CSP 违例、0 `[style]` 属性、0 `/api/monitor/perpetual/*` 400 与 `variational:` 泄漏、0 移动端横向溢出。
