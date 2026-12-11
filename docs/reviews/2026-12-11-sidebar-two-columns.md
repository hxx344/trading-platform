# 代码审查记录：左侧导航栏两列排布

- **日期**：2026-12-11
- **范围**：`origin/main..8a059329`（及测试补强增量提交）；涉及 `web/src/tokens.css`、`web/src/shell.css`、`web/src/styles.css`、`web/src/monitor.css`、`web/browser/sidebar.test.mjs`、`docs/frontend.md`
- **风险等级与审查方式**：R2（全局导航侧栏两列排布与响应式断点调整）；独立只读审查子代理（`flash` 档）
- **回滚版本**：`v0.263.0`（`fdd1ae24`）
- **结论**：**PASS**（P0 = 0，P1 = 0；P2 × 2 已同批修复并重测通过）

## 已核实内容

- 桌面展开两列（`264px`）、桌面折叠单列图标栏（`56px`）、移动端两列抽屉（`<=760px`）三态样式优先级与相互覆盖无回归；`updates.css` 的 `.update-nav`、`.nav-notice` 换行与抽屉 `z-index: 22/21` 层级均正确保持。
- 展开两列态激活指示条 `::before` 改至 `left: 0`（不侵入左列），折叠单列态维持 `left: -8px`，`focus-visible` 维持 `outline-offset: -2px`。
- 全仓核查未发现其他依赖旧侧栏宽度 `212px` 的断点；受影响的监控页刷新区（`styles.css` `912px -> 964px`）与详情双栏断点（`monitor.css` `1239px -> 1291px`、`1240–1399px -> 1292–1451px`）均已同步平移 `+52px`。
- 零内联 `style=`、零 `<script>`，符合严格 CSP；`docs/frontend.md` 已回填做法与回滚版本。

## 问题与处理

1. **`[P2]` `web/browser/sidebar.test.mjs` `/api/read-token` 渲染竞态与到期提示溢出断言缺口**
   - **处理**：`openSidebarPage` 在 `withTokenNotice` 为真时先等待 `[data-read-token-nav]` 挂载再执行布局测量，并对每个菜单项补充 `.nav-notice` 无横向溢出断言。
2. **`[P2]` `web/browser/sidebar.test.mjs` 折叠态、移动抽屉过渡与 `800×600` 滚动条场景断言缺口**
   - **处理**：折叠态补充 `workspaceLeft === 56`、`pageOverflow === 0` 与 `.nav-dot` 可见校验；移动抽屉打开后等待 `left === 0` 滑入完成；`800×600` 窄桌面补充 `navOverflowX === 0` 与全量菜单项无截断断言。
3. **`[P3]` Linux CI 无头 Chrome 字体宽度与行高余量实证**
   - **处理**：以本分支 Linux CI `web-browser` 分片实际运行结果核验。

## 已运行与未运行

- **已运行**：`pnpm check`；`pnpm build:web`；`node --test test/workspace-nav.test.ts`（3/3）；真实 Chrome 浏览器测试 `web/browser/sidebar.test.mjs`（2/2）、`web/browser/loading.test.mjs`（3/3）、`web/browser/monitor.test.mjs`（4/4）、`web/browser/asset.test.mjs`（7/7）；以及 1280×800 与 390×844 截图人工视觉复核。
- **未运行**：Windows 本机全量 `pnpm test`（Linux 平台语义交由分支 CI 验证）。
