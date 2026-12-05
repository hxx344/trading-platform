# R2 独立代码审查记录：Var 标的筛选更新后首次切入冷启动提速

- **日期**：2026-12-06
- **版本与回滚基线**：`v0.185.1`（回滚版本 `v0.185.0`，执行 `sudo bash install.sh --version v0.185.0`，无配置与数据库结构迁移）
- **风险等级**：R2（首屏请求分阶段加载、纯 HTTP 下 SHA-256 兜底分块并行预加载、服务端 SQLite 7 天历史分批异步恢复与 24h 统计预热；不触碰资金执行、凭据鉴权、安装激活、数据库表结构与 `OBSERVER_PROTOCOL`）
- **改动范围**：
  - 服务端异步恢复与预热：`src/var-screener/funding-store.ts`、`src/var-screener/feed.ts`
  - 前端主表优先与纯 HTTP 预加载：`web/src/var-screener.ts`、`web/src/VarScreenerPage.tsx`、`web/src/read-view-client.ts`
  - 单测与文档：`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`test/read-view.test.ts`、`docs/var-screener.md`、`docs/frontend.md`、`docs/reviews/2026-12-06-var-screener-cold-start.md`

## 一、独立审查结论（`research` 只读子代理，对照 `docs/code-review.md` D1–D7）

- **第一轮结论**：`P0 = 0`、`P1 = 1`、`P2 = 2`、`P3 = 2`。
  - 全部 1 条 P1、2 条 P2 与 1 条服务端 P3 已修复并补齐回归单测；剩余 1 条前端 P3（切页返回命中 `retain` 时因 `useLiveResource` 在 `useEffect` 中读缓存产生的 1 帧稳定度列重算）为保持公共 `use-live-resource.ts` 零改动而接受不阻塞。
- **第二轮（增量复审）结论**：`P0 = 0`、`P1 = 0`、`P2 = 0`、`P3 = 1`（**可合入**）。
  - 复核确认 `dropDb()` 中途/运行期/同步恢复状态收口完整无回归、第 8 段中途删表测试在 Node.js `TimersList(1)` FIFO 语义下跨平台确定有效、文档与链接准确；唯一 P3（`test/read-view.test.ts:183` 注释措辞）已同步收紧。

### 已核实的正确项

1. **L214 构造期同步水位与 `stats()` / `record()` 屏障（`src/var-screener/funding-store.ts`、`src/var-screener/feed.ts`）**：构造期仅执行走覆盖索引 `idx_pair_funding_bucket` 的 `SELECT MAX(bucket_at)` 与 `SELECT MIN(bucket_at) WHERE bucket_at >= ?`，`bootMaxBucketAt` 在首批异步恢复前即阻止老桶/同桶覆写；`stats()` 与新桶 `record()` 均经 `finishHydrateSync()` 补齐完整历史，全库早于 7 天时不启动无效恢复且保留 L214 拦截。
2. **键集分页计划与收敛（`src/var-screener/funding-store.ts`）**：`hydrateFirstStmt` 与 `hydrateNextStmt`（`(symbol, venue, bucket_at) > (?, ?, ?) AND +bucket_at >= ? LIMIT ?`）均按联合主键顺序扫描且无临时 B-tree 排序；行数整除 `chunkRows` 或存在非有限行时正常收敛、无漏重或死循环；`close()` / `dropDb()` 清理全部定时器并调用 `.unref?.()`。
3. **纯 HTTP 并行预加载 `ethers/crypto`（`web/src/read-view-client.ts`）**：有 `crypto.subtle` 时不触发下载；无 `crypto.subtle` 时在 `readDisplayView` 入口以 `void loadFallbackSha256().catch(() => {})` 重叠下载且不泄露未捕获 rejection，失败时重置 `fallbackSha256 = null` 允许重试。
4. **首屏主表优先判定（`web/src/var-screener.ts`、`web/src/VarScreenerPage.tsx`）**：对照 `src/var-screener/analytics.ts` 全量 19 个筛选/排序项，`needsFundingStatsImmediately()` 准确覆盖所有依赖历史资金费统计的组合（`stabilityDesc`、`histGapDesc`、`paybackBasis === 'history'`、`stabilityFilter !== 'all'`）；默认口径下主表先独占首屏带宽，主表到位后自动补拉 `/api/var-screener/funding-stats` 且不误报 501。

### 第一轮问题清单与处置

| 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- |
| P1 | `src/var-screener/funding-store.ts` | 异步恢复进行中（`hydrating === true`）遇 SQLite 异常触发 `dropDb()` 时，未清空已加载入内存的半截前缀（`compactByPair` / `fullByPair` / `bucketCounts`），可能产出截断统计或在截断序列后追加新桶 | 已修复：`dropDb()` 在 `stopHydrate()` 前记录 `droppedMidHydrate = hydrating`，为真时清空三处内存容器再由 `recomputeBounds()` 归零；恢复完成后的运行期降级（`hydrating === false`）继续完整保留内存历史 |
| P2 | `test/var-screener.test.ts`、`test/read-view.test.ts` | 缺少「首批落地后再损坏触发中途降级（含后续批次与并发 `history()`）」「行数整除批次」「全库超 7 天仍保 L214」「恢复中 `history()`」「24h 预热命中验证」及纯 HTTP 中断无未捕获 rejection 用例 | 已修复：补齐全部边界与失败路径回归测试，并以条件轮询替代固定短等待避免定时粒度抖动 |
| P2 | `docs/var-screener.md`、`docs/frontend.md` | 审查记录文件尚未落盘，且 `docs/var-screener.md:18` 措辞未区分实时「点差回本」与仅依赖历史统计的「资费稳定」列 | 已修复：修正 `docs/var-screener.md:18` 描述并落盘本审查记录 |
| P3 | `src/var-screener/funding-store.ts` | 恢复完成仅在 `bucketCounts.size === 0` 时调 `recomputeBounds()`（边界非有限行被跳过时边界可能滞留）；`ensureDb()` 末尾无条件返回 `true` | 已修复：恢复完成无条件调用 `recomputeBounds()`，并补边界非有限行回归测试；`ensureDb()` 改为 `return db !== null` |
| P3 | `web/src/VarScreenerPage.tsx` | 默认筛选切回命中 `retain` 缓存时，`useLiveResource` 在 `useEffect` 内恢复 `data` 导致首帧 `statsEnabled === false`、次帧再启 `statsLive` 多一次筛选计算 | 已评估不阻塞：不增加网络请求也不误报错误，为控制 R2 改动面不触碰公共 `use-live-resource.ts` |

## 二、验证汇总

### 已运行（Windows 本机）

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过（P1/P2/P3 修复后复验）。
- 页面构建：`pnpm build:web`（Vite 8.2.2，1.03 s）通过（修复后复验）。
- 单元测试（P1/P2/P3 修复后复验，全部通过）：
  - `node --test --test-reporter=dot test/var-screener.test.ts test/var-screener-page.test.ts test/read-view.test.ts test/market-observers.test.ts test/architecture.test.ts web/test/live-resource.test.mjs web/test/api.test.mjs`
- 本地替身双视口浏览器验收（`node scripts/dev-var-screener.ts --port 4736` 与合入 `v0.184.1` 10 列精简版后的 `--port 4737`）：
  - `1280×800` 默认冷启动：`/api/var-screener` 先完成主表渲染，随后 `/api/var-screener/funding-stats?window=24h` 补齐 `ALT1`（`高稳`、`2.2 天`）与 `BTC`（`高稳 / 已反转`、`8.5 天`），均返回 HTTP 200 + `content-encoding: gzip`。
  - `stabilityDesc` 排序冷启动刷新：主表与统计并发加载 HTTP 200，`ALT1` 排第 1。
  - 展开 `ALT1` 懒加载 `VarScreenerHistoryPanel` 与 `SvgPlot`（`svg=1` → 收起 `svg=0`）；切至 `#/status` 再切回 `#/var-screener` 瞬现 8 行零骨架屏。
  - `1280×800` 与 `390×844` 两视口均零 console/pageerror/CSP 报错、零非图表 `[style]`、零整页横向溢出。

### 未在本机运行

- Windows 本机跳过的 POSIX 文件权限（`test/read-token.test.ts`）、符号链接（`test/web.test.ts`）、全套分片回归与 Ubuntu `install.sh` / systemd 验收交由 GitHub Actions Ubuntu CI 验证。
- 生产服务器升级后真实冷启动耗时与 SQLite 7 天库异步恢复表现待用户更新至 `v0.185.1` 后观察。
