# DEX 价差 VarLighter 全链路提速审查记录

- 日期：2026-12-06
- 分级：R2（不涉及交易下单执行、风控状态机、资金账本、鉴权凭据或既有表结构/列定义修改；新增 `events_kind_id` 只读索引、版本化内存缓存与前端按页签懒加载分块）
- 工作分支：`perf/varlighter-speedup`（基线提交 `1202f463` / `v0.184.0`）
- 回滚版本：合入发布时的上一正式版
- 设计参考：[dexspread.md](../dexspread.md)（第 62 节）、[varlighter.md](../varlighter.md)、[code-review.md](../code-review.md)

## 变更范围

- 后端核心：`src/varlighter/lead-streams.ts`、`src/varlighter/views.ts`、`src/varlighter/store.ts`、`src/varlighter/live.ts`、`src/varlighter/engine.ts`、`src/varlighter/entropy-cost.ts`
- 前端页面：`web/src/varlighter/VarLighterPage.tsx`、`web/src/varlighter/VarLighterLead.tsx`、`web/src/varlighter/varlighter-form.ts`、`web/src/varlighter/varlighter-lead-form.ts`、`web/src/varlighter/varlighter-order-bench-form.ts`、`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/VarLighterAccounts.tsx`、`web/src/varlighter/VarLighterScalp.tsx`、`web/src/varlighter/VarLighterDetail.tsx`、`web/src/varlighter/RecordingPanel.tsx`
- 单测与文档：`test/dex-lead.test.ts`、`test/dex-spread-hotpath.test.ts`、`test/dex-entropy-cost.test.ts`、`web/test/varlighter-form.test.mjs`、`docs/varlighter.md`、`docs/dexspread.md`、本文件
- 边界守恒：未修改 `src/read-view.ts`、`web/src/App.tsx`、`web/src/use-live-resource.ts`、`src/web-assets.ts`、`web/vite.config.ts`、`docs/frontend.md`、`package.json` 及任何非 VarLighter/DEX 文件。

## 独立审查轮次

### 第 1 轮（独立只读 R2 审查子代理）

- 结果：**P0 `0` / P1 `0` / P2 `3` / P3 `3`**。
- 已核实通过的维度：D1（24h 滑窗严格不等式与跨 UTC 日界、Entropy 切片/汇总与负费率守恒、`readiness()` 等价性）、D2（`PRAGMA data_version` 结合 `closedLiveRev` / `entropyFillRev`、失败事务安全性、`catalogVersion` 与 `<datalist>`/`useMemo` 引用稳定性）、D3（`tradeDecision`/`checkOpen`/`finish` 下单决策路径与视图缓存完全隔离、`LazyBoundary` `key={tab}` 重置与独立页签 30s 降频不阻塞）、D4（无新增写权限或内联 `style=`）。
- 问题与处置清单：
  - **[P2-1]（已登记，待合入阶段统筹）** `web/dist/assets/` 当前产物共计 **95 个文件**，距 `src/web-assets.ts` 硬上限 `MAX_ASSETS = 96` 仅余 1 个名额（主因 7 个懒加载页签拆分后 `lucide-react` 跨分块共享图标拆出约 14 个微小文件）。由于本次文件边界禁止改动 `src/web-assets.ts` 与 `web/vite.config.ts`，已先通过收口跨页签小工具函数至 `varlighter-form.ts` 消除 2 个共享表单分块并保住 `95 <= 96` 与 `dev-varlighter.ts` 正常启动；建议总指挥在合入多条并行前端优化分支时统筹评估上调 `MAX_ASSETS` 或在 `web/vite.config.ts` 归并 `lucide-react` 小图标分组。
  - **[P2-2]（已修）** `docs/dexspread.md` 第 62 节引用的本审查记录尚待创建 → 已按规范创建本文件。
  - **[P2-3]（已修）** 新增性能单测尚缺部分失败与边界场景：
    - `test/dex-lead.test.ts` 补齐 `flushBatch` 写盘抛错时不虚增内存计数且暴露 `storage.error`、`removeWatcher` 与 `pruneBatch`（`deleted > 0`）在 30s TTL 窗口内立即失效摘要缓存；
    - `test/dex-entropy-cost.test.ts` 补齐 `from > oldestTime` 纯内存切片、`to < nextTimeAfterTo` 命中扩展与 `to >= nextTimeAfterTo` 重查 SQLite、及第二连接写入触发 `PRAGMA data_version` 失效；
    - `test/dex-spread-hotpath.test.ts` 补齐第二连接写入平仓 `live_positions` 触发 `PRAGMA data_version` 失效并刷新 `state()`/`arb()`。
  - **[P3-1]（已修）** `src/varlighter/lead-streams.ts` `storageView()` TTL 判断增加 `t < storageSummaryCache.at` 防系统时钟回拨长期停滞刷新（同步在 `test/dex-lead.test.ts` 补单测）；记录跨批 `INSERT OR REPLACE` 最多在 30s TTL 内轻微高估 `totalGridPoints` 的自愈特性。
  - **[P3-2]（已修）** `src/varlighter/lead-streams.ts` `refCatalogSigs` 签名纳入 `e.baseAsset` 与 `e.quoteAsset`。
  - **[P3-3]（已修）** `web/src/varlighter/VarLighterPage.tsx` 独立页签 `!data` 降级提示改为 `failure ?? '网络离线'`，与有缓存分支口径一致。

### 第 2 轮（新开独立只读子代理，复核增量修复与文档）

- 结果：**PASS**（本轮新增 P0 `0` / P1 `0` / P2 `0` / P3 `0`）。
- 逐项核实第 1 轮 P2-2、P2-3、P3-1、P3-2、P3-3 均已修复闭环；第 1 轮 P2-1（`web/dist/assets` 95/96 名额余量）受严格文件边界限制保留并已在本文件与交接记录中登记，留待合入主线阶段统筹；全部 23 个变更文件均严格落在允许边界内，文档链接、尺寸实测、回滚标注及新增边界单测全部复核通过。

## 验证记录（均为最终源码修改后实际执行）

- **类型检查**：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- **前端构建**：`pnpm build:web` 通过；`VarLighterPage-z0FexnZ6.js` 降至 **`48.70 kB`（gzip `17.24 kB`）**（优化前 `368.98 kB` / gzip `108.00 kB`，主分块减小 86.8%），7 个子页签分块按需懒加载，`web/dist/assets` 合计 `95` 个文件（未触及 `MAX_ASSETS = 96` 上限）。
- **核心与回归单测（Windows 本机 `node --test --test-reporter=dot` 全部通过）**：
  - `test/dex-lead.test.ts`、`test/dex-entropy-cost.test.ts`、`test/dex-spread-hotpath.test.ts`、`web/test/varlighter-form.test.mjs`、`web/test/varlighter-arb-form.test.mjs`、`web/test/varlighter-arb-viz.test.mjs`、`web/test/varlighter-scalp-form.test.mjs`
  - `test/dex-live.test.ts`、`test/varlighter.test.ts`、`test/dex-arb-adaptive.test.ts`、`test/dex-service.test.ts`、`test/dex-fast-pipeline.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-scalp.test.ts`、`test/dex-scalp-stats.test.ts`、`test/dex-scalp-telemetry.test.ts`、`test/dex-scalp-profit.test.ts`
  - `test/dex-orders.test.ts`、`test/dex-order-bench.test.ts`、`test/dex-accounts.test.ts`、`test/dex-keys.test.ts`、`test/dex-livekeys.test.ts`、`test/dex-lighter-signer.test.ts`、`test/dex-hyperliquid.test.ts`、`test/dex-ticks.test.ts`、`test/dex-arcus-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/dex-feed-latency.test.ts`、`test/dex-low-latency-ws.test.ts`、`test/dex-trade-commands.test.ts`、`test/varlighter-local.test.ts`、`test/asset-dex-spread.test.ts`、`test/chain-arb-dex.test.ts`、`test/chain-arb-dex-sim.test.ts`
  - `test/mcp-readonly.test.ts`、`test/architecture.test.ts`、`test/web-css.test.ts`
- **浏览器双视口实测（`node scripts/dev-varlighter.ts --port 4741`，无头 Chromium `1280×800` 与 `390×844`）**：
  - 总览初始仅加载 `VarLighterPage-z0FexnZ6.js`（搜索过滤 29 → 3 → 29 行与排序交互正常），访问全部子页签后 7 个独立分块均按需加载；
  - 冷进入 `#/varlighter/lead`：`VarLighterLead-*.js` 与 `/api/varlighter/state`、`/api/varlighter/lead`、`lead/analyze` 并行挂载无瀑布；常规 2s 轮询自动切为 `/api/varlighter/lead?compact=1`（`4,135 B` vs 完整目录 `9,106 B`，实测缩减 54.6% 且触发 `catalogVersion` 变化时自动重拉完整目录），9 个 `<datalist>` 正常填充；
  - 冷进入 `#/varlighter/scalp` 7 秒观察期：`/api/varlighter/scalp` 约 2s 正常刷新 3 次，期间 `/api/varlighter/state` 仅首屏拉取 1 次（已退频至 30s）；
  - 桌面 `1280×800` 全部 8 个页签与移动 `390×844` 5 个核心页签均为 `overflowPx = 0`、`nonChartStyledCount = 0`、零 `ErrorBoundary` 兜底、零 `pageerror`、零 `/api/varlighter/*` 请求失败或 HTTP 错误（已立即停止 4741 预览服务）。
- **未运行 / 平台限制**：
  - 全套 `pnpm test`、`deploy/test-install.sh` 及 Windows 受限断言（`test/read-token.test.ts:339` `0o600`、`test/web.test.ts:49` `symlinkSync`）交由后续合入后 Linux CI 验证。
