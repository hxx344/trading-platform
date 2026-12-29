# CrossEx 更新重载合约目录定向查询与瞬态恢复审查

2026-12-30，R2 中风险（只读公共合约目录查询、缓存、503/504 错误映射与前端深链入口恢复）。代码范围为 `4130c297..f7511330`（基线提交 `4d522f4e`，首轮修复 `b55d2516`，复审收敛 `f7511330`）。可回滚到 [v0.416.0](https://github.com/hxx344/trading-platform/releases/tag/v0.416.0)，已核实为九项附件齐全且锁定的正式版，无需数据迁移。

## 改动范围

- 后端：`src/crossex/catalog.ts`、`src/crossex/service.ts`、`src/crossex/module.ts`。
- 前端：`web/src/crossex/crossex-entry.ts`、`web/src/crossex/CrossExPage.tsx`。
- 测试与文档：`test/audit-exec-crossex-defects.test.ts`、`web/test/crossex-entry.test.mjs`、`web/browser/crossex-pairs.test.mjs`、`docs/crossex.md`。

## 独立审查与闭环记录

1. **首轮独立只读审查**（原基线 `77285a93`，变基至 `origin/main` `v0.416.0` 为 `4d522f4e`）：
   - 发现 P0: 0、P1: 1、P2: 4、P3: 2，并提示 `origin/main` 已前移至 `v0.416.0`。
   - 变基对齐 `origin/main`（`4130c297`），完整保留 Aster `limitOnlyVenue` 目录过滤与页面提示，回滚基线更新为 `v0.416.0`。
   - `b55d2516` 逐条修复全部 P1/P2/P3：（1）P1 改用 `EntryRetryState` 跟踪 `triggeredError`，消除自动重试在途切后台回前台时的重复排程与打断竞态；（2）P2-1 显式区分 `offline` 与无错误 `paused`，避免断网/后台重载闪现参数核对错误页；（3）P2-2 引入模块顶层稳定常量 `CLEAR_CATALOG_ON_ERROR` 并收紧 `resolveEntry` 条件，避免旧无效 200 遮蔽手动重试后的 503；（4）P2-3 为 `q`（`<= 128`）、`rawSymbols`（`<= 256`）、单合约（`<= 80`）与日志 `mode`（`<= 120`）增加硬上限；（5）P2-4 补全定向过滤、过期缓存拒回落 503、全量重试/Abort、在途切后台、立即重试取消定时器与 stale 转 503 回归用例；（6）P3-1 上游 `?symbols=` 改用字面逗号逐项编码对齐 `market.ts`，P3-2 同新鲜时优先返回更晚刷新的定向快照。
2. **第二轮独立只读增量复审**（范围 `4d522f4e..b55d2516`）：
   - 核验首轮 P1、全部 4 项 P2、2 项 P3 及 `v0.416.0` Aster 保留项均已闭环，判定 P0: 0、P1: 0、P2: 1（P3: 1），满足 R2 合并门槛。
   - `f7511330` 按复审建议同批收敛剩余 1 项 P2 与 1 项 P3：`retryNow()` 保留 `triggeredError: catalogError` 并将 `resumingInterruptedRetry` 覆盖 `attempts === 0`，消除手动重试在途切后台的双驱动竞态；终态错误断网时保持原错误面板。最终 **P0: 0、P1: 0、P2: 0**。

## 验收与限制

在 Windows 原生环境使用替身与隔离数据验收（未使用 WSL）：

1. `b55d2516`：`pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web`、`node --test --test-reporter=dot test/audit-exec-crossex-defects.test.ts test/crossex-multi-pair.test.ts test/crossex-r3-hardening.test.ts test/crossex-aster.test.ts web/test/crossex-entry.test.mjs`、`node --test --test-reporter=dot web/browser/crossex-pairs.test.mjs web/browser/monitor-loading-spread.test.mjs web/browser/crossex-venues.test.mjs` 全部通过（覆盖 1280×800 与 390×844 零横向溢出与零 CSP/控制台错误）。
2. `f7511330`（仅改动 `web/src/crossex/CrossExPage.tsx`）：复跑 `pnpm check`（5/5）、`pnpm lint:ts`（0 违规）、`pnpm build:web` 及 `web/browser/crossex-pairs.test.mjs`、`web/browser/monitor-loading-spread.test.mjs` 全部通过；后端单测与 `crossex-venues.test.mjs` 复用 `b55d2516` 同代码验证结果。
3. 未运行项：全量 `pnpm test`、Linux 专项测试及签名发布交由主线 `ci.yml` 与 `release.yml` 门禁完成；未连接真实交易账户，未部署至生产服务器。
