# R3 独立代码审查记录：Var 标的筛选历史资金费、资费稳定性与点差回本时间

- **分支与基准**：`var_websocket_support`（已变基对齐 `36408b8`，`v0.172.1`）
- **拟发布版本 / 回滚目标**：`v0.173.0` / `v0.172.1`
- **风险定级**：R3（在采集进程私有状态目录按需新增持久化 `var-screener.sqlite`、扩展 `market`/`executor` 私有 IPC 与宿主能力声明、扩展只读令牌 `public` 白名单与 204 展示缓存）
- **改动范围**：
  - 后端存储与采集：`src/var-screener/funding-store.ts`（新增）、`src/var-screener/model.ts`、`src/var-screener/external-funding.ts`、`src/var-screener/feed.ts`
  - 跨进程 IPC、路由与权限：`src/market/observer-protocol.ts`、`src/market/observer-capabilities.ts`、`src/market/observer-data.ts`、`src/service/observer-bridge.ts`、`src/service/observer-modules.ts`、`src/service/var-screener.ts`、`src/service/observer-http.ts`、`src/read-view.ts`、`src/read-token.ts`
  - 前端：`web/src/var-screener.ts`、`web/src/VarScreenerHistoryPanel.tsx`（新增）、`web/src/VarScreenerPage.tsx`、`web/src/styles.css`
  - 替身、测试与文档：`test/var-screener-fake.ts`、`scripts/dev-var-screener.ts`、`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`test/market-observers.test.ts`、`docs/var-screener.md`、`docs/frontend.md`

---

## 一、审查轮次与结论

### 第 1 轮独立只读审查（`research` 子代理，对照 `docs/code-review.md` D1–D7）
- **结论**：`NEEDS_FIX（0 P0 / 4 P1 / 6 P2 / 3 P3）`
- **P1 问题与处置**：
  1. **`src/var-screener/funding-store.ts`（运行中 SQLite 故障降级后续写导致 `/history` 丢弃降级前桶）**：已修复。`history()` 内存回退分支改为始终以 `compactByPair` 为完整时间轴，按桶合并 `fullByPair` 补全降级后点差与费率，确保与 `/funding-stats` 样本数与统计完全一致，并补充真实外部连接 `DROP TABLE` 运行中降级单测。
  2. **`web/src/VarScreenerHistoryPanel.tsx`（切外所/切窗在途串展示旧曲线，本地空窗误回退顶部其他窗口统计）**：已修复。请求前立即 `setHistory(null)`，抽取纯函数 `resolveHistoryPanelState` 严格按 `(symbol, selectedVenue, hours)` 门控，仅同窗加载在途时用外层缓存占位，并补单测。
  3. **`web/src/var-screener.ts`（先按排序选 `focusVenue` 再过滤稳定度/回本上限导致排序改变命中集）**：已修复。先从 `scopedExternal` 筛出同时满足稳定度与回本上限的 `eligibleVenues`，再按排序从 `eligibleVenues` 选取 `focusVenue`，确保筛选与排序完全正交，并补单测。
  4. **`web/src/VarScreenerPage.tsx`（运行中 `market` 回退旧版 501 时保留过期稳定度缓存）**：已修复。通过 `resolveActiveFundingStats(statsLive.data, filters.historyWindow, statsUnsupported)` 门控，501 时立即清空主表旧稳定度与历史回本展示，并补单测。
- **P2 问题与处置**：
  1. `dropDb()` 与 `ensureDb()` 成功打开后递增 `cacheVersion` 并 `statsCache.clear()`，延迟打开改用 `ensureDb(true)`。
  2. `external-funding.ts` 对 Bybit 兜底 REST 盘口点差在解析与 `snapshot()` 缓存层均严格执行 60s 新鲜度剥离，同时保留 5 分钟内资金费率，并补单测。
  3. `comparePaybackAsc` 让完整成本对优先于缺失外所点差/费率的 `≥` 下界对，统一用于 `paybackAsc` 排序、行内焦点选取与顶部「最快回本」KPI，并补单测。
  4. 启动内存加载收窄至最大查询窗口 7 天（磁盘仍留 8 天）；`/api/var-screener/funding-stats` 支持可选 `venue` 与 `sufficient=0|1` 裁切参数并贯穿 IPC、HTTP 与只读令牌 `public` 白名单，防止大规模监控触发 512 KiB 413。
  5. `.var-hist-chart` 改为显式 `height: 200px`，移动端 `@media(max-width:760px)` 下 `.var-ext-detail-wrap` 设 `position: sticky; left: 0; max-width: calc(100vw - 44px)` 贴屏展示。
  6. 补齐全部 5 类回归测试（含 `market` 断连 503 vs 旧版 501、只读令牌不唤醒 WS `/prices` 与外所 REST），并回填 `docs/var-screener.md` 与 `docs/frontend.md`。
- **P3 处置**：消除 `parseFundingHistoryMeta` 重复调用；统一 `#vs-max-payback` 与 `sanitizeFilters` 下限至 `0.01–365`；`onFallbackUpdated` 加 `try/catch` 隔离。

### 第 2 轮独立只读复审（新开 `research` 子代理）
- **结论**：`PASS（0 P0 / 0 P1 / 0 P2 / 2 P3）`
- 全部 4 项 P1、6 项 P2、3 项 P3 已逐条核实关闭，未引入新缺陷。
- 本轮新提 P3-1（`src/service/observer-modules.ts` 移除未使用的 `FundingHistoryWindow` 类型导入）已顺手清理；P3-2（`#vs-max-payback` 空框手输 `"0.5"` 键入前导 `"0"` 的受控草稿态优化，不影响预设与步进）留作后续低优先级改进。

---

## 二、验证汇总

### 最终源码定稿后实测（Windows 本机）
- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过。
- `pnpm build:web`（Vite 生产构建）：通过。
- `node deploy/component-digests.mjs .`：通过（`src/var-screener/funding-store.ts` 仅归属 `market`，无泄漏至 `executor`，已清理临时 `.*-sha256` 文件）。
- 定向单元测试：
  - `test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`test/read-view.test.ts`、`test/module-routes.test.ts`、`test/module-host-capabilities.test.ts`、`test/architecture.test.ts`：**82/82 通过**；
  - `test/market-observers.test.ts`：**6/6 通过**；
  - `test/read-token.test.ts` `--test-name-pattern "白名单"`：**1/1 通过**（`test/read-token.test.ts` 的 POSIX `0o600` 权限用例在 Windows NTFS 上预期跳过/由 Linux CI 覆盖）；
  - `test/executor-modules.test.ts`、`test/var-cooldown-handoff.test.ts`：第 2 轮复审已实测通过。
- 双视口浏览器验收（`node scripts/dev-var-screener.ts --port 4735`，初验 + 修复后增量复验）：
  - `1280×800` 与 `390×844` 全程 **0** console error / pageerror / CSP 错误，**0** 非图表内联 `[style]`；
  - 核验 5 状态胶囊、历史窗口 `24h`/`3d`/`7d`、回本收益口径与外所成交方式切换、筛选与排序正交、`ALT1` 三档稳定度（高稳/较稳/易翻）与 `≥` 缺失标注、`BTC` 方向 `已反转`、`MCD` `样本不足`、`.var-hist-chart` 固定高度 `200px` 与三线 `SvgPlot` 渲染、`390×844` 下整页宽度 `380px` 无横向溢出且展开历史面板贴屏 `346.4px`。

### 未在本机运行（交由 Linux CI 与线上实测）
- 全量 `pnpm test`、Linux `deploy/test-install.sh`、`deploy/test-platform-systemd.sh` 多组 systemd 验收与 POSIX 权限语义（由 GitHub Actions Ubuntu CI 运行）。
- 真实生产线上 `market` 连续 7 天 15 分钟桶持久化占用与 11 所实时流稳定性。
