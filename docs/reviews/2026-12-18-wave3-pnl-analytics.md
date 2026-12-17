# Wave 3：策略级归因分析、组合绩效与统一执行质量（w3-pnl-analytics）

2026-12-18，R2。回滚基线：**`v0.311.0`**（主工作树与 `origin/main` 分叉基线均为 `d17f5b14` / `v0.311.0`）。本模块为纯本地只读聚合层（0 阻塞外网请求、0 主库表结构改动、严守四进程隔离仅经 `DexForward` IPC 读 DEX）；全部 `/api/analytics/*` 路由会话独占（只读令牌全 scope 返回 403 且已登记至 `test/read-token.test.ts` 中心审计），CSV 导出严格中和公式注入并施加 2,000 行 / 2 MiB 双上限；前端 `#/analytics` 独立懒加载（`index.css` 精确 `44,601 B` 零增长）；回退至 `v0.311.0` 零迁移、完全无损。详见 [docs/analytics.md](../analytics.md)。

## 范围与方法

- 独立只读审查：由 `w3-verifier-app` 按 `docs/code-review.md` D1–D7、`docs/frontend.md` 第 7 条及 `LESSONS.md`（L206）对研发分支 `swarm-w3-pnl-analytics-e3d151b3` 进行两轮审查——首轮审查 `d17f5b14..01c11b69`（`R1_SHA=01c11b69`，#106 → #111 检出 0 P0 + 8 P1 + 2 P2），增量复审 `01c11b69..72b11fcd`（`FIX1_SHA=72b11fcd`，#115 → #116 批准，P0=0、P1=0、P2=0）。
- 主工作树合入与三路联合接线：
  - 在 `ee2e5e32`（已含 `w3-shared-primitives` + `w3-replay-sim`）之上 cherry-pick 至 `79134864`（首版，原 `01c11b69`）与 `8950787b`（R2 修复，原 `72b11fcd`），洁净合并共有接线文件（`src/service/{main,executor-modules}.ts` 同时挂载与关闭 `replaySim` 与 `analytics`；`web/src/{App.tsx,route-parse.ts,workspace-nav.ts,TerminalShell.tsx}` 同时保留 `#/analytics` 与 `#/replay`，共 33 个页面入口、全量开启 32 项两列导航；同步 `test/read-token.test.ts`、`web/test/live-resource.test.mjs`、`web/browser/sidebar.test.mjs`、`scripts/test-durations.json` 与 `docs/frontend.md`）。
  - **三路联合扩容（R1，`c6394666`）**：两路独立懒加载页叠加使 `web/dist/assets` 实测文件数增至 193 个（合计 4.59 MB << `MAX_TOTAL_BYTES` 16 MiB），触及旧上限 `MAX_ASSETS = 192`。经 `@coordinator` 批准（#119），沿用既有扩容惯例（`eaf50c43` 64→96、`8603197f` 96→192）新增最小独立提交 `c6394666`，将 `src/web-assets.ts:18` `MAX_ASSETS` 扩至 `256` 并同步 `test/web.test.ts:65-77` 边界测试，保持总大小上限与全部 CSP/文件名/普通文件/符号链接校验零变动。
- 实际改动文件（`git diff --name-only ee2e5e32..8950787b`，共 27 个；另 `c6394666` 2 个文件）：
  - 新增（14 个）：`docs/analytics.md`、`src/service/analytics/{execution-quality,export,http,legs-reader,pnl-attribution,portfolio-metrics,types,wiring}.ts`、`test/analytics.test.ts`、`web/browser/analytics.test.mjs`、`web/src/{AnalyticsPage.tsx,analytics-model.ts,analytics.css}`
  - 修改（13 个）：`docs/frontend.md`、`scripts/test-durations.json`、`src/service/{executor-modules,main}.ts`、`test/{read-token,workspace-nav}.test.ts`、`web/browser/sidebar.test.mjs`、`web/src/{App.tsx,TerminalShell.tsx,route-parse.ts,styles.css,workspace-nav.ts}`、`web/test/live-resource.test.mjs`

## 首审发现与增量闭环（#106 -> #111 -> #115 -> #116）

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`01c11b69..72b11fcd` / `8950787b`） |
| --- | --- | --- |
| P1-1 | `src/service/analytics/wiring.ts` 同步调用 `asset.history()` 漏 `await`（真实 `AssetStore.history()` 返回 `Promise`），且 `portfolio-metrics.ts` 将数值型 `Period.missingValues` 误按 `=== true` 判定，致生产组合绩效永久不可用且缺价日漏标 | `wiring.ts` 放宽为 `Promise<unknown>` 并经 `await boundedLocalRead(...)` 捕获异常降级；`portfolio-metrics.ts` 识别 `(typeof item.missingValues === 'number' && item.missingValues > 0) || item.missingValues === true`；补异步 `Promise`、缺价日与拒收降级回归 |
| P1-2 | `pnl-attribution.ts` 用 `finiteNum` 解析 `exdiv-arb` `ExDivJobLeg.filledQty`（真实类型为 `string`），致手续费永久 `null` | 改用 `parseDecimalNum(l.filledQty)` 并以字符串 `'10'` 覆盖单测 |
| P1-3 | `pnl-attribution.ts` + `execution-quality.ts` 将 `dex-live` `LiveView.tradedMore`（真实为 `LivePosition[]`）误当 `boolean`，且将 `trades` 中零成交 `not_filled` 计入成交笔数与残腿分母 | 按 `id` 合并去重 `trades` 与 `tradedMore`，剔除零成交 `not_filled`，按 `totals.trades > allTraded.length` 判定截断，修正 `residualLegRate` 与 `outcomes.total` 分母；补真实 `LivePosition[]` 回归 |
| P1-4 | `pnl-attribution.ts` 将 `fundingbook` `StateView.rounds`（真实为数组）误用 `finiteNum` 解析，致笔数永久缺失 | 改为 `Array.isArray(raw.rounds) ? raw.rounds.length : null` 并更新单测与浏览器夹具 |
| P1-5 | `pnl-attribution.ts` 将 `crossex` 股数字符串 `Job.done` 当作批次数 | 改为读取数值型 `finiteNum(job.batches)` 并在 `notes` 注明为当前任务已完成批次数 |
| P1-6 | `pnl-attribution.ts` 将 `exdiv-arb` 未扣手续费的 `pos.realizedPnlUsd` 当净盈亏并反推毛盈亏，致毛/净双双虚高且胜率失真 | 将 `realizedPnlUsd` 记为 `grossPnlUsd`，逐腿 `feeUsd` 完整时扣减得 `netPnlUsd = gross - fees` 并按净收益计胜率；缺费时诚实留空 `feesUsd`/`netPnlUsd`/净胜率；补扣费翻转胜率与缺费留空回归 |
| P1-7 | `pnl-attribution.ts` 将链上已扣 `bribeEth` 的 `mev` `tx.profitUsd` 再减 `feeEth + bribeEth`，导致贿赂双重扣除 | `success` 交易还原 `gross = profitUsd + bribeUsd`、`fees = feeUsd + bribeUsd`、`net = profitUsd - feeUsd`（守恒 `gross - fees === net`）；`reverted` 计 `gross = 0`、`fees = feeUsd`、`net = -feeUsd`；缺 WETH 现价留空；补含贿赂与回滚回归 |
| P1-8 | `src/service/analytics/types.ts` 注释含 `AbortSignal.any(` 字面量致 `test/any-signal.test.ts` 失败（违 L206） | `boundedLocalRead` 复用 `src/any-signal.mjs` 的 `anySignal` 并清除禁用字面量，`test/any-signal.test.ts` 9/9 通过 |
| P2-1 | `test/read-token.test.ts` 中心路由表未登记 `/api/analytics/*` | 将 `src/service/analytics/http.ts` 与 4 条 `/api/analytics/*` 路由纳入中心只读令牌审计表 |
| P2-2 | `overview()` 并行调归因与执行质量时重复读取本地源与 DEX IPC | 在 `wiring.ts` 为单次 `overview()` 请求建立共享读取去重（`readLegs`、模块内存视图、`cexWick` 首页及 DEX `live`/`maker` IPC）并补去重计数断言 |

增量复审确认 P0=0、P1=0、P2=0（#116）。

## 已运行

- **独立复审实测（`swarm-w3-pnl-analytics-e3d151b3` / `72b11fcd`，#116）**：
  - `pnpm check`、`pnpm run lint:ts`（生产 1156 / 测试 515，0 违规）、`pnpm build:web`（`index.css` 44.60 kB 零增长，`AnalyticsPage` 懒加载 JS 21.85 kB / CSS 5.70 kB）、7 套单测 92/92 通过、3 套浏览器验收 9/9 通过（首屏 gzip 116,759 B <= 170 kB，1280/390 0 溢出 0 内联样式，截图目视核验通过）、`git diff --check 01c11b69..72b11fcd` 通过。
- **主工作树三路终态联合回归（`d17f5b14..c6394666`，含 `w3-shared-primitives` + `w3-replay-sim` + `w3-pnl-analytics` + `MAX_ASSETS=256`）**：
  - `pnpm check`：通过（exit 0）。
  - `pnpm run lint:ts`：通过（生产文件 1172 个、测试文件 518 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2324 ms）。
  - `pnpm build:web`：通过（2356 modules；`index.css` 精确 `44,601 B` / gzip `8.70 kB` 零增长；`AnalyticsPage` JS `21.85 kB` / CSS `5.70 kB`、`ReplayPage` JS `40.40 kB` / CSS `5.22 kB`；合计 193 个静态文件、4.59 MB）。
  - 10 套联合定向单测（`analytics` / `replay-sim` / `shared-primitives` / `workspace-nav` / `architecture` / `read-token` / `any-signal` / `web-css` / `web/test/live-resource.test.mjs` 114/114 + `executor-modules` 21/21）：**135/135 全部通过**（0 失败、0 跳过）。
  - `node --test test/web.test.ts`：**13/14 通过**（含 `MAX_ASSETS=256` 边界与真实 `web/dist` 加载核验；唯一失败为 Windows 非管理员 `symlinkSync EPERM` 既有限制）。
  - 5 套联合浏览器验收（`$env:TP_WEB_TEST_DIST='web/dist'; node --test --test-timeout=90000 web/browser/{analytics,replay,sidebar,loading,overview}.test.mjs`）：**14/14 全部通过**（0 失败、0 跳过，耗时 14.22 s；首屏冷启动 gzip `116,978 B <= 170 kB`；32 项两列侧栏 1280×800 零纵向滚动条与零横向溢出；1280/390 零内联 `style=`、零 CSP 报错；CSV/JSON `download.saveAs` 导出验证通过）。
  - `git diff --check`：通过（exit 0）。

## 未运行

- Linux POSIX `symlinkSync` 拒绝用例、`0o600` 文件权限与 `systemd` 实机验收及全量 Linux `pnpm test`（当前为 Windows PowerShell 5.1 本机环境，交由随后的分支 CI 与 `v0.312.0` 主线 Linux CI 全量验收）。
