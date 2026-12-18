# Cap YT 页面四分区子路由布局重构（R2）

## 范围与回退

基于主线基线 `v0.320.0`（`94147db1`；首轮功能基线 `9c2b6959`、增量修复 `2d8b3418` 与复审微修 `368864bf` 原基于 `v0.319.0` / `a9eebb86`，变基至 `94147db1` 后依次为 `6fbc695f`、`50135444`、`fc485f91`，中间主线提交未触及 Cap YT 或前端共享文件），文档与本记录见随后提交。

- 页面与路由：`web/src/cap-yt/{CapYtPage.tsx,CapYtHedgePlanPanel.tsx,CapYtAlertsPanel.tsx,cap-yt-form.ts,cap-yt-hedge-plan.ts,cap-yt.css}`、`web/src/route-parse.ts`、`web/src/App.tsx`。
- 测试与文档：`test/web.test.ts`、`test/workspace-nav.test.ts`、`web/test/cap-yt-form.test.mjs`、`web/test/cap-yt-hedge-plan.test.mjs`、`web/browser/cap-yt.test.mjs`、`docs/cap-yt.md`、《页面前端》`docs/frontend.md`。

等级 **R2**：前端布局重组、URL 哈希子路由（`#/cap-yt`、`#/cap-yt/hedge`、`#/cap-yt/market`、`#/cap-yt/alerts`）、状态提升与按需轮询；不改动任何后端接口、SQLite 表结构、凭据或实盘交易逻辑，但页面聚合口径、L089 草稿写回或 R3 过期隐藏出错会静默展示错误配置或旧对冲建议。回滚版本 **`v0.319.1`**（`1d876cab`），零配置或数据库迁移，旧版可直接兼容运行。

## 独立审查

### 首轮（独立只读子代理，隔离作者上下文，范围 `a9eebb86..9c2b6959`）

结论：**P0：0，P1：1，P2：4，P3：2**（阻塞，待修复 P1 后增量复审）。

已核实通过的核心项：
- `route-parse.ts` 仅 `import type { CapYtTab }`，生产包 `index-*.js` / `index-*.css` 未拉入任何 Cap YT 运行时代码或样式；4 子路由与未知子路径回落、单模块顶部标签去重与子路由记忆正常；
- `capYtDisplayAt`、`summarizeCapYtHedgePositions`、`summarizeCapYtHedgeAction`、`decodeHedgePlanDrafts` 与 `createCapYtSnapshotReceiver` 在价格失效、自动持仓过期、本地库降级、空钱包及迟到 POST 场景下，同步撤下 KPI #4 动作、对冲页签徽标、建议方案与空单合计行；
- `histRes` 按 `tab === 'market'` 启停轮询，健康抽屉 `Escape` 监听与 `refreshAbortRef` 清理完整；零 42 位用户 EVM 地址泄露、零业务组件内联 `style=`、零 `!important`、全部 CSS 令牌均已定义且压过 `aster.css` 特异性。

问题与处理：
1. `[P1]` `CapYtAlertsPanel.tsx:92-100,106-164` & `CapYtPage.tsx:160-161,1233-1242`：告警写操作并发锁与 `alerts.commit` 留在随子页签卸载的面板内部，且版本同步用 `!==` 而非单调比较，跨页签在途保存时易发生旧 GET 倒灌或解锁重入。**已修复**（`2d8b3418`）：将 `alertsRes`（`enabled: tab === 'alerts'`）、并发写锁、代次 `alertsOpSeqRef`、`handleAlertsSave`/`handleAlertsReload`/`handleAlertsTest` 上提至父页 `CapYtPage`，写成功立即 `commit` 中止在途旧 GET，同步与 `remoteChanged` 均采用单调版本 `>`，并补充跨页签在途保存锁、单调防回滚及真实 409 冲突恢复浏览器失败路径测试。
2. `[P2]` `cap-yt-form.ts:191-202`：`buildCapYtHealthItems` 对 `positionsStatus === 'unconfigured'` 直接归 `muted`，忽略了 `sources.positions` 过期或初始未同步状态。**已修复**（`2d8b3418`）：仅在 `posHealth.ok && !posHealth.error && !assetStatus.positionsError` 时归 `muted`，并补齐单测。
3. `[P2]` `CapYtPage.tsx:362-368,850-853`：`setState` 函数式更新器内嵌套调用另一 `setState`，且部分写回调缺 `mounted.current` 守卫。**已修复**（`2d8b3418`）：移除所有嵌套副作用并统一补齐 `mounted.current` 守卫。
4. `[P2]` `web/browser/cap-yt.test.mjs:519-528` & `web/test/cap-yt-form.test.mjs`：390px 四页签循环未等待异步内容就绪即验布局，且缺少 L089/409 及部分边界单测。**已修复**（`2d8b3418`）：四页签逐一等待真实内容就绪，并补全单测与浏览器失败路径用例。
5. `[P2]` `docs/cap-yt.md`、`docs/frontend.md` 与审查记录待同步。**已修复**：本批文档提交同步完成。
6. `[P3]` `CapYtHedgePlanPanel.tsx` / `CapYtPage.tsx` 补齐 `role="tabpanel"`、`aria-controls`、`aria-labelledby`；`LiveCapQty` 复用父页单 1s 时钟；`route-parse.ts` 补顶部路由注释。**已修复**（`2d8b3418`）。

### 二轮增量复审（新独立只读子代理，范围 `9c2b6959..2d8b3418`）

结论：**P0：0，P1：0，P2：2，P3：1**（无需升级深审，**有条件放行**；原 P1 与首轮代码 P2/P3 全部闭环，直接调用方与共享契约核对无回归）。

本轮补充建议与处理（已一并于 `368864bf` 修复并复测通过）：
1. `[P2]` `CapYtPage.tsx:474-475,510-511`：`alertsRes.commit(...)` 应置于 `if (!mounted.current) return;` 之后（跨顶层路由卸载时避免旧实例污染全局单例 `store`），并先经 `parseCapYtAlertsView` 校验。**已修复**（`368864bf`）。
2. `[P2]` `web/browser/cap-yt.test.mjs:479-526`：在放行挂起的旧 GET 前先断言 `commit` 已立即回填面板数据，并等待旧 GET handler 结束、校验 `已开启 · 6 项` 胶囊未被覆盖及 `finally` 释放句柄。**已修复**（`368864bf`）。
3. `[P3]` `CapYtAlertsPanel.tsx:80-84`：低版本迟到 GET 下右上角状态胶囊改用 `editor.baseConfig` 避免短暂闪回旧开关状态。**已修复**（`368864bf`）。

## 验证

- 已运行（Windows 原生，变基至 `94147db1` 后在最终代码 `fc485f91` 上复测通过）：
  - `pnpm check`（`fc485f91` 通过）
  - `pnpm build:web`（`fc485f91` 通过，生产构建无报错）
  - `node --test test/workspace-nav.test.ts test/web-css.test.ts web/test/cap-yt-form.test.mjs web/test/cap-yt-hedge-plan.test.mjs web/test/cap-yt-alerts-form.test.mjs`（36/36 通过）
  - `node --test --test-name-pattern="页面地址" test/web.test.ts`（1/1 通过）
  - `node --test web/browser/cap-yt.test.mjs`（`fc485f91` 2/2 通过：桌面 `1280×800` 与移动 `390×844` 全四页签、双进度条、健康抽屉、成本编辑、对冲方案原地子表切换、手动对冲抽屉与 `tfoot` 合计行、告警跨页签 L089 在途锁定/单调保护/409 冲突恢复、R3 价格与持仓过期同步隐藏、空地址引导态、严格 CSP 零内联样式与零水平溢出、零 42 位用户地址泄露）
  - `node --test web/browser/loading.test.mjs web/browser/sidebar.test.mjs`（`fc485f91` 7/7 通过，核验首屏入口分块预算与外壳导航无回归）
- 未运行：
  - `test/web.test.ts` 中的 POSIX symlink 拒绝用例（Windows 非管理员权限下 `symlinkSync` 报 `EPERM`，由 Linux 主线 CI 覆盖）；
  - 完整全仓 `pnpm test` 与真实账户/实盘数据验收（由正式发布主线 CI 门禁把关）。
