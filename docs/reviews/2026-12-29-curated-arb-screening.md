# 跨所套利三板块默认高 FDV、低波动、双腿强流动精选筛选

2026-12-29，R2。改动覆盖跨所资金费套利（`#/funding-arb` 机会榜与多腿求解）、合约价差（`#/monitor?monitor=perpetual`）与资金费率排行（`#/monitor?monitor=perpetual&perpView=funding-ranking`）三处只读筛选与展示，复用共享契约 `src/vendor/perpetual-curated.ts`，无下单执行、凭据、配置迁移或 SQLite 表结构变更。可前后端一并回退至已核实正式附件的 [v0.402.0](https://github.com/hxx344/trading-platform/releases/tag/v0.402.0)（`32639b71`）。

## 范围和基线

- 功能基线：`32639b71..24a93fe8`；首轮修复增量：`24a93fe8..b4f2f324`；复审 P2 细化：`b4f2f324..a2f822f8`。
- 后端与共享层：`src/vendor/perpetual-curated.ts`、`src/vendor/perpetual-funding-stability.ts`、`src/vendor/perpetual-fundamentals.mjs`、`src/vendor/perpetual-market-metrics-service.mjs`、`src/monitor/perpetual.ts`、`src/service/{monitor,funding-ranking,remote-monitor}.ts`、`src/funding-arb/{types,http,feed,multi-leg-types,multi-leg-solver}.ts`、`src/read-token.ts`、`src/security-audit.ts`。
- 前端页面与表单：`web/src/funding-arb/{funding-arb-form.ts,FundingArbPage.tsx,funding-arb-multi-leg-form.ts,FundingArbMultiLeg.tsx}`、`web/src/monitor/{funding-ranking-form.ts,FundingRanking.tsx}`、`web/src/monitor-perpetual/{perpetual-truth.ts,perpetual-scanner-sort.ts,PerpetualScannerRowCells.tsx,PerpetualScannerTable.tsx,MonitorPerpetual.tsx,perpetual-preferences.ts}` 及配套样式。
- 文档回填：`docs/funding-arb.md`、`docs/monitor.md`、`docs/frontend.md`、`docs/module-index.md`。
- 边界说明：`qfex` 与 `backpack` 尚未接入本仓库；本次不改 `资金费组合`（`#/fundingbook`）、下单执行、凭据或服务器部署。

## 审查与闭环

首轮独立只读审查隔离作者上下文核查 `32639b71..24a93fe8`，未发现 P0，提出 6 条 P1、5 条 P2 与 2 条 P3，全部在 `b4f2f324` 中修复并补齐失败路径测试：

| 等级 | 问题摘要与修复 | 验证 |
| --- | --- | --- |
| P1-1 | 合约价差 `screen-meta` / `varMetrics` 缺时效校验且旧 `screen-meta` 盖过实时指标。新增 `isFreshTimestamp` / `readFreshScreenMetaMetric` / `readVarMetricUsd(..., now)` 并改为实时 `scannerAmountValue` 优先。 | `web/test/perpetual/truth-filters.test.mjs` 覆盖过期 `metrics`/`token-regime`/Variational 与实时覆盖旧 `screenMeta`。 |
| P1-2 | `token-regime` 仅有 OI/成交额无估值时误置 `fundamentalsStatus.ready = true`。`resolveFundamentalsStatus` 仅计 `effectiveValuationUsd(item) !== null`，前后端横幅改为 `!ready \|\| Boolean(error)`。 | `test/perpetual-curated.test.ts` 验证仅 OI/成交额时 `ready: false, count: 0` 且保留上游错误。 |
| P1-3 | Variational `24h`/`3d` 窗口采样在 30d 精选下未严检 `'7d'` 且单元格硬编码 `7d采样`。筛选与排序均严检 `varStatsWindow === '7d'`，开启 `allowVarSampled` 自动切 `'7d'`，单元格动态渲染真实窗口。 | `web/test/perpetual/truth-filters.test.mjs` 覆盖 `24h`/`3d`/`7d`/`null` 与排序降级。 |
| P1-4 | `funding-arb` `excludeFlipped` 遗漏死区现值或过期费率下的历史负均值组合。两条过滤路径同步要求 `dominantDir === 'positive' && (historyMeanAnn ?? stability.meanDiff) > 0` 与有限 `stdDiff >= 0`。 | `test/perpetual-curated.test.ts` 验证死区 `NEG` 与过期 `STALE` 负均值均被精选拒放。 |
| P1-5 | `hl-spot` / `hl-staked` 未列入 `OI_UNSUPPORTED_VENUES` 导致 `spotPerp` 误拒强成交额期现组合。已补齐集合并同步 `docs/funding-arb.md`。 | `test/perpetual-curated.test.ts` 验证强量 `ETH:hl-spot->binance` 放行、薄量 `SOL` 拒绝与关闭按量核验时严格拒绝。 |
| P1-6 | 资金费排行离线快照回退未对 `category !== 'all'` fail-closed 且 `excludeVenues` 剔除截断行后仍标 `live`。已补齐 `category` fail-closed（空行与 `unavailable`/`connecting`）及剔除截断行降级 `partial`。 | `test/perpetual-curated.test.ts` 验证离线 `category` 与 `excludeVenues` 回退状态。 |
| P2-1~5 / P3-1~2 | 修正 `FundingRanking` 分段类名 `scanner-var-seg`；`parseStateQuery` 补齐 34 键白名单与重复键 400 校验；`metricsRev` 覆盖磁盘加载/驱逐/恢复及 `fundamentalsStatus` 缓存键与 `exp - 1` 边界；多腿视图与只读令牌补齐 `fundamentalsStatus` 投影与横幅；补齐 `rwa` 与 `defaultIds` 保护及失败路径测试。 | `test/perpetual-curated.test.ts`、`test/perpetual/{fundamentals,market-metrics}.test.mjs`、`web/test/perpetual/truth-filters.test.mjs`。 |

次轮隔离上下文的独立增量复审仅查 `24a93fe8..b4f2f324`、全部 13 项修复与 6 处共享契约直接调用方（含 `funding-arb-form`、`read-token`、`tools/mcp/*` 与扫描器调用链），结论为 **P0 = 0、P1 = 0、无回归、无需升级深审**，另提 2 条低风险 P2（均已在 `a2f822f8` 中顺手修复）：
- Stage 1 `evaluateCuratedPreFilter` 对 Variational 缺单指标改返 `unknown` 交 Stage 2 统一归类 `missing`（已补 `truth-filters.test.mjs` 断言）。
- `docs/monitor.md` 精确区分离线快照 `unavailable`/`connecting` 与 `partial` 触发条件。

## 检查与限制

Windows 原生执行（未用 WSL）：
- `b4f2f324`：`node scripts/check.mjs`（5/5 通过）、`node scripts/lint-ts.mjs`（生产 1408 / 测试 675 文件 0 违规）、`vite build`（1.76s）、`git diff --check`、20 组前后端单测（含 `test/perpetual-curated.test.ts`、`test/perpetual/{fundamentals,market-metrics}.test.mjs`、`test/monitor-perpetual-metrics.test.ts`、`test/funding-arb*.test.ts`、`test/market-funding-ranking.test.ts`、`test/read-token.test.ts`、`test/security-audit.test.ts`、`web/test/funding-*.test.mjs`、`web/test/perpetual/*.test.mjs`）全通过；5 组 Playwright 浏览器端到端验收（`funding-arb`、`funding-arb-multi-leg`、`monitor-loading-stability`、`monitor-loading-ranking`、`monitor-loading-scanner`）全通过。
- `a2f822f8`（仅改 `perpetual-truth.ts`、`truth-filters.test.mjs`、`docs/monitor.md`）：复跑 `node scripts/check.mjs`、`node scripts/lint-ts.mjs`、`vite build`、`git diff --check`、`web/test/perpetual/truth-filters.test.mjs` 与 `web/browser/monitor-loading-stability.test.mjs` 均通过；未改动的后端与其余套件复用 `b4f2f324` 等价结果。
- `v0.403.0`（`747fb240`）主线 CI 拦截两处遗漏兼容项并已另做修复提交发版 `v0.403.1`（不移动 `v0.403.0` 标签）：1) `src/monitor/perpetual.ts` 对 `fundamentalsClient.get` 增加函数存在性守卫以兼容仅注入部分方法的测试替身（`test/perpetual/alert-integration.test.mjs` 通过）；2) `web/browser/funding-arb-portfolio.test.mjs` 将机会榜跳转详情的默认窗口断言同步为 `720`（30d 精选默认窗口，替代旧 `24` 小时默认；已通过）。本笔修复后复跑 `node scripts/check.mjs`、`node scripts/lint-ts.mjs`、`git diff --check`、`test/perpetual/alert-integration.test.mjs` 与 `web/browser/funding-arb-portfolio.test.mjs` 全通过。
- 未运行：全量 `pnpm test`、Linux 专项测试（由 `v0.403.1` 主线 CI 覆盖）、真实交易所实盘请求与服务器部署（由用户自行更新服务器）。
