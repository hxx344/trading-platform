# R2 独立代码审查记录：前端切页复用 `retain` 与 `memo` 消除 2s 无效重绘（战线 C）

- **日期**：2026-12-06
- **分支与基线**：`perf/web-retain-memo`（基于 `origin/main` `f846703f` / `v0.185.1`，合入至 `v0.186.0` 并发布为 `v0.186.1`；回滚版本：`v0.186.0`，执行 `sudo bash install.sh --version v0.186.0` 即可无损回滚，无需迁移配置或数据）
- **风险等级**：R2（前端展示态 `retain` 缓存与失效守卫、`useCoarseNow` 局部粗粒度时钟及非交易台 `memo` 优化；未改动 `src/*` 后端、资金执行、凭据鉴权、安装部署与数据库结构，严禁对实盘持仓/盘口/交易执行状态启用 `retain`，严禁对依赖父级 2s 刷新的交易台裸加 `memo`）
- **改动范围**：
  - 核心 Hook、路由壳与缓存辅助：`web/src/use-live-resource.ts`、`web/src/App.tsx`、`web/src/apyx-form.ts`、`web/src/options-iv-form.ts`
  - 公开/纸面展示页 `retain` 与诚实同步横幅：`web/src/ApyxPage.tsx`、`web/src/OptionsIv.tsx`、`web/src/NewsPage.tsx`、`web/src/MonitorMoves.tsx`、`web/src/fundingbook/FundingBookPage.tsx`
  - 消除 2s 无效重绘的 `memo` 与局部时钟：`web/src/AssetPositions.tsx`、`web/src/ReadTokenSettings.tsx`、`web/src/ondo/OndoPage.tsx`、`web/src/NativeSpreadDetails.tsx`
  - 回归单测与审查记录：`web/test/live-resource.test.mjs`、`web/test/fundingbook-form.test.mjs`、`test/apyx-page.test.ts`、`test/options-iv-form.test.ts`、`test/news-page.test.ts`、`docs/reviews/2026-12-06-perf-web-retain-memo.md`

## 一、独立审查结论（`research` 只读子代理，对照 `docs/code-review.md` D1–D7）

- **第一轮审查结论**：`P0 = 0`、`P1 = 0`、`P2 = 3`、`P3 = 1`。
  - **P2-1**：`useCoarseNow` 在页面进入后台（`document.hidden === true`）后仍保留 10s–60s 定时器，切回前台未即时对齐一次当前时间 → 已修复：抽离 `attachCoarseClock` 统一管理定时器，隐藏时立即 `clearInterval`，`visibilitychange` 切回可见与 `pageshow` 时立刻同步当前时间并重装周期。
  - **P2-2**：缺少 `useCoarseNow` 生命周期及 `useLiveResource` 返回值 `useMemo` 引用稳定性的自动化断言 → 已修复：在 `web/test/live-resource.test.mjs` 补齐后台停表、回前台即时同步、`pageshow` 与卸载清理及返回值 `useMemo` 契约测试。
  - **P2-3**：工作树基于落后版本需同步最新 `origin/main`（含 `v0.185.0` Apyx CoW 执行四页签与 `v0.185.1`） → 已修复：无损快进合入 `origin/main`（`f846703f`），解决 `web/src/ApyxPage.tsx` 与 `test/apyx-page.test.ts` 冲突，保留 `execLive` 无 `retain` 隔离及 `snap === null` 空安全保护。
  - **P3-1**：`ApyxPage.tsx` 内联判定 `staleAfterMs` 兜底值未复用共享辅助函数 → 已修复：在 `web/src/apyx-form.ts` 抽离并测试 `apyxStaleAfterMs`。
- **终审（第二轮独立复审）结论**：`P0 = 0`、`P1 = 0`、`P2 = 1`、`P3 = 1`（**满足 R2 合入条件，建议放行**）。
  - **P2（已处理）**：`web/test/live-resource.test.mjs:559` 的非 `memo` 红线守卫列表补充纳入同样依赖实时刷新或实时状态推导的 `OndoPage`、`MonitorPage`、`AssetPage`、`ChainArbPage`，避免误加裸 `memo`。
  - **P3（评估不阻塞）**：`NewsPage`、`MonitorMoves`、`FundingBookPage`、`OptionsIv` 在 `cached && status === 'loading' && !error` 时直接显示后台同步提示（`ApyxPage` `ETH RPC` 胶囊按 `syncingCached` 短暂置黄），有效期后首次例行轮询完成前会有短暂提示，不影响数据正确性与异常/过期告警；为保持公共渲染逻辑克制且不额外引入无意义的定时重绘而保留。

### 已核实的架构与红线约束

1. **`retain` 白名单与私有/实盘隔离**：仅在 `ApyxPage`（`/api/apyx`、`/api/apyx/history?range=...`）、`OptionsIv`（`/api/options/iv?currency=...&window=...`）、`NewsPage`（`/api/news`）、`MonitorMoves`（`/api/news/moves`）与 `FundingBookPage`（`/api/fundingbook/state`）5 处无私密持仓或下单盘口的公开/纸面读路径启用 `retain`。已核实 `ApyxPage` 的 `execLive`（`/api/apyx/exec/state`）与 `ApyxHistoryTab`、`OptionsIv` 的 `AlertsDrawer`（`/api/options/iv/alerts`）、`FundingBookPage` 的历史轮次读取（`PlanTab`）、`AssetPositions`、`NativeSpreadDetails` 及 `OndoPage` 均未启用 `retain`。
2. **统一失效守卫与时钟保护**：`web/src/App.tsx` 通过 `RETAINED_MODULES` 在模块关闭、`shell.generation` 换代与 `readAccessDenied`（401/403/404/423）时统一作废对应缓存并终止在途请求；各 `retention.fresh(view, now)` 均校验 `at <= now` 防止本机时钟落后导致过期缓存被免检复用。
3. **写后一致与 StrictMode 清理（L089）**：`FundingBookPage.tsx` 在配置保存、立即规划、模拟盘重置成功后立即通过 `live.commit(next)` 刷新并作废在途 GET；组件写途中卸载或卸载后写完成（含失败）时通过 `mountedRef` / `pendingWritesRef` 清理与二次 `invalidateFundingBookDisplay(null, true)` 阻止旧规划回写。
4. **`memo` 边界与局部时钟正确性**：仅对纯展示或已脱离 2s `shell` 心跳依赖的组件包 `memo`（`StatusPage`、`FeishuAlertsPage`、`AssetPositions`、`ApyxPage`、`SettingsPage`、`ReadTokenSettings`、`NativeSpreadDetails`、`MemoOndoRewards`），交易台与 `OndoPage` 外层保持非 `memo`；全部 Hooks 均位于条件 `return` 之前；零内联 `style=` 与 `<style>`/`<script>` 注入。

## 二、验证汇总

### 已运行（Windows 本机，最新代码编辑与合入同步后）

- **类型检查**（最终编辑后）：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过，退出码 0。
- **前端构建**（最终编辑后）：`pnpm build:web`（Vite 8.2.2，456 ms，2201 模块）通过，退出码 0。
- **受影响单元测试**（最终编辑后）：
  - `node --test --test-reporter=dot web/test/live-resource.test.mjs web/test/fundingbook-form.test.mjs web/test/api.test.mjs web/test/svg-plot-geometry.test.mjs test/apyx-page.test.ts test/apyx.test.ts test/apyx-exec.test.ts test/options-iv-form.test.ts test/options-iv.test.ts test/news-page.test.ts test/ondo-rewards.test.ts test/var-screener-page.test.ts test/monitor-display.test.ts test/architecture.test.ts test/boundaries.test.ts test/contract.test.ts`：137 项用例全部通过（0 失败）。
- **本地替身双视口浏览器验收**（`127.0.0.1:4744`，基于最新 `web/src` 构建产物；其后仅追加 `web/test/live-resource.test.mjs` 红线测试项）：
  - `dev-apyx.ts`：`#/apyx`（`24h` ↔ `7d` 0 额外请求）、切往 `#/apyx/trade`（`v0.185.0` 新页签）及 `#/status` 后返回 `#/apyx` 首帧即现图表（`hasChart=true`、`hasLoading=false`、`0` 次冗余 `/api/apyx`）；`1280×800` 与 `390×844` 零横向溢出、`inlineStyles=0`、`#/status` 同过，零 `pageerror`/CSP/业务异常状态。
  - `dev-options-iv.ts --with-desk`：`#/options/iv` 切换 `BTC` ↔ `ETH`、`90天` ↔ `30天` 与 `#/options` 往返均秒开复用且 `0` 次重复 `/api/options/iv`；展开关闭重开 `AlertsDrawer`（`details.iv-alerts-panel`）触发 2 次独立 `GET /api/options/iv/alerts`（未残留缓存）；`1280×800` 与 `390×844` 零横向溢出、`inlineStyles=0`，零 `pageerror`/CSP/异常状态。
  - `dev-fundingbook.ts`：`#/fundingbook` 与 `#/status` 往返首帧直出且 `0` 次重复拉取；`settings` 修改安全距离 `5 → 6` 保存并立即切离再回立即显示 `sigma="6"`（无旧规划残留）；`paper/reset` 正常并返回无误；`1280×800` 与 `390×844` 零横向溢出、`inlineStyles=0`，零 `pageerror`/console/CSP 报错。
  - `dev-monitor.ts --seed-native`：`#/feishu-alerts` 在 3.2s 内 DOM 变更 `feishuMutations=0`（完全消除 2s `/api/shell` 重绘）；`#/native-spread/ETHUSDT/binance/bybit` 正常渲染 `.ns-details-panel`；`1280×800` 与 `390×844` 零横向溢出、零 `pageerror`/CSP 报错（替身未挂载的执行详情接口按预期返回 404/503）。
  - `dev-ondo.ts`：`#/ondo` 表格及 `#/settings` 正常渲染，2.6s 内 `#/settings` DOM 变更 `settingsMutations=0`；`1280×800` 与 `390×844` 零横向溢出、零 `pageerror`/CSP 报错。

### 未在本机运行

- 全量 `pnpm test` 与 Windows 上已知不兼容/跳过的 POSIX 用例（如 `test/fundingbook-http.test.ts` 的 `EPERM fsync`、`test/web.test.ts` 的非管理员 `symlinkSync EPERM`、`test/read-token.test.ts` 的 POSIX `0600` 权限检查）、Linux `install.sh` / systemd 验收及四路性能优化并行分支合入后的统一全量 CI，交由总指挥统一合入后在 Ubuntu CI 验证。
