# 2026-12-17 前端五批次优化与大型页面拆包

## 范围与回滚

- **整体定级与基线**：R2（变基整合上游 `v0.302.0` 的 `ExDivArb` KORU/EWY 实盘调仓及 `v0.301.0` 的 `FundingArb` 更新；最新代码提交区间 `origin/main` `571acb46` .. `b5c158d1`）。按 [页面前端实施方案](../frontend.md#首次打开与切页v0730r2) 顺序完成五个批次，**回滚版本：`v0.302.0`**（`571acb46`，纯前端资源与静态常量边界拆分，回退不改配置、数据库结构或 systemd 单元）。
- **五个批次提交**：
  1. `125626c0` 入口瘦身：下沉纯路由/场所/请求号契约（`src/{trade-request,core/venues,live/native-symbol-rules}.ts`、`web/src/native-pair-route.ts`），拆出 `web/src/*.css` 模块样式表并保持原有级联顺序，懒加载 `UpdateDialog.tsx` 与 `updates-dialog.css`（并同步迁入 `v0.302.0` 新增的 `.exdiv-koru-*` 至 `exdiv-arb.css`）。
  2. `451fadbf` 渲染隔离与缓存：外壳/侧栏/页签 `useMemo` + `memo` 隔离 2s 轮询；`ExDivOpenPreviewBox` / `ExDivClosePreviewBox` / `ExDivRebalancePreviewBox` 独立 1s 倒计时（保留 `localExpiresAt` 时差保护）及可见性感知 `useCoarseNow` / `startCoarseClock` 改造；高频列表/衍生计算 `useMemo` 与 `Intl` 格式化器缓存；`<details>` 折叠大表按需挂载；完整保留 `v0.301.0` `LiquidityLine`、偏好持久化与 `OptionsRfq` 非 `memo`。
  3. `edbba1c5` 表单稳定键、防重入、请求号持久、无障碍与公用去重：`NativeLadder` / `FundingBookPage` / `ApyxTradeTab` 内部 `clientKey` 剥离与脏状态单测、`OilRules` / `SettingsPage` 同步 `useRef` 锁、`PerpetualExit` `newRequestId` 持久重试、`apyx-exec-form.ts` 正数半入舍入及单测、表格行键盘访问与 `.table-wrap` 包装、删除未使用导出并合并 `readTradeRequest`。
  4. `94a6e40e` 样式收敛：14 份 CSS 文件收敛硬编码颜色至语义令牌（69→41）、清除除 `[hidden]` 与 `prefers-reduced-motion` 外全部 `!important`（39→7）、消除跨文件重复规则，并按《页面开发规则》第 3 条登记沿用工作台样式的改动，补足移动端 `.table-wrap` 最小宽度。
  5. `b5c158d1` 大页拆分与交互收口：`CexWickPage.tsx`（229 行）拆为 `web/src/cex-wick/` 共享块及 4 个 `lazy()` 路由页签分块（`!payload` 时预取当前路由分块）；`TokenRegimePage.tsx`（508 行）、`ExDivArbPage.tsx`（含 `v0.302.0` KORU/EWY 实盘调仓、按实仓同步恢复与同步 `busyRef` 锁）、`OptionsPage.tsx`（713 行）与 `MonitorPerpetual.tsx`（759 行）分别拆为子模块目录；修复 `CexWickPage` `LazyBoundary` 提示类与 `<details>` 受控 `open`；回填 `docs/frontend.md`。
- **已排除误报与延后项**：
  - 按交接清单排除项未改 `use-perpetual-feed.ts` 后台降频、`OptionsPage.tsx` 既有提交检查以外路径、JSX `style=`、数字解析与 `api.ts` 封装；未放松 `web/browser/loading.test.mjs` 入口预算阈值（`<= 600,000 B` 解压 / `<= 170,000 B` gzip）。
  - **延后 R3 项（本次未改动）**：Apyx 循环贷与代理金库重构与竞态修复（`ApyxLoopVaultPanel.tsx`、`ApyxFlashLoopTab.tsx`、`apyx-flash-loop-form.ts` 拆分与 `ApyxVaultOwnerPanel.tsx` `handleVerifyReadOnlyRpc` 只读核验竞态保护）按 R3 边界与会话体积约定延后至独立高风险会话处理。

## 独立审查与闭环

1. **首轮双路独立只读审查（变基前基线 `78f7ce46..f1bb7279`，轻量档 `flash`）**：
   - 分 `origin/main..9415fe46` 与 `9415fe46..f1bb7279` 两路并行核查。两路均给出 **P0 = 0、P1 = 0、P2 = 0**。
   - 共提出 4 条 P3 建议：① `<details>` 懒挂载补 `open` 受控同步；② `CexWickPage` `LazyBoundary` 改用 `callout error`；③ `docs/frontend.md` 区分 批次 3 去重归属与 `CexWickPage` 首屏预取口径；④ `ExDivArb` 5 秒 `openBlocked` 刷新与 1 秒预览框说明（保持实时 `Date.now()` 与服务端校验）。另提醒上游 `origin/main` 已推进至 `v0.302.0`。
2. **变基整合与高深度增量复审（`571acb46..b5c158d1`，主模型高深度档 `inherit`）**：
   - 变基合入 `v0.301.0`/`v0.302.0` 全部前端与文档改动至 `b5c158d1`，顺手闭环上述前 3 条 P3，并将 `ExDivRebalancePreviewBox` 独立 `useCoarseNow(1_000)` 与 `busyRef` 锁完整覆盖 `ExDivArb` 调仓与实仓同步入口。
   - 独立复审员确认 **P0 = 0、P1 = 0、P2 = 0**，仅 1 条 P3 建议（`docs/frontend.md:50-51` 批次 1 单文件数字同步为最终构建口径 `index.js 108,944 B` / 入口 CSS `51,214 B` / gzip `9,912 B`），已随本审查记录一并更新文档关闭。

## 验证

- **入口字节对比（`web/dist` 生产构建，Vite 8.2.2，2,321 模块，产物共 172 份 < 192 上限）**：
  - 基线（`v0.300.0` `78f7ce46`）：总解码 `583,535 B` / gzip `154,951 B`（`index.js` `179,423` / `59,375` gz，`index.css` `192,601` / `28,971` gz，`vendor-react` `189,525` / `58,938` gz，`vendor-icons` `21,749` / `7,471` gz，`rolldown-runtime` `237` / `196` gz）。
  - 全部五批并合入 `v0.302.0` 后（`b5c158d1`）：总解码 **`371,669 B`** / gzip **`113,402 B`**（降幅 **36.3%** / gzip **26.8%**；`index-B2-RWjcR.js` `108,944` / `36,885` gz，`index-ClNZro2E.css` `51,214` / `9,912` gz，其余共享运行时与第三方包保持不变，且未增加额外首屏分块）。
- **已运行检查（全部在变基后 `b5c158d1` 代码定型后执行）**：
  - `pnpm check`：通过（退出码 0）。
  - `pnpm build:web`：通过（495 ms，172 份产物）。
  - 单元测试：`test/web-css.test.ts`、`test/architecture.test.ts`、`test/workspace-nav.test.ts`、`test/boundaries.test.ts`、`test/exdiv-arb-{pricing,executor,rebalance}.test.ts`、`test/funding-arb.test.ts`、`test/trade-request-{contract,main}.test.ts`、`test/native-spread{,-venues}.test.ts`、`web/test/*.test.mjs`、`web/test/perpetual/*.test.mjs` 全部通过（退出码 0）。
  - `test/web.test.ts`（`TP_WEB_TEST_DIST`）：13/14 通过（含产物体积上限、CSP、登录、分包隔离与懒加载静态引用检查）；第 51 行 symlink 拒绝检查因本机 Windows 非管理员权限报预期 `EPERM` 失败，待 Linux CI 核实。
  - 无头 Chrome 浏览器验收（`1280×800` 与 `390×844`，严格 CSP，零控制台/页面报错与零横向溢出）：`pnpm test:web-browser` 21 组 126/126 全通过；`verify-wave-ab.mjs`（`dev-exdiv-arb.ts` 四页签含 KORU 调仓设置与 EWY 预览、分批冷却、最近执行流水）、`verify-chainarb-update.mjs`（`#/chain-arb` 与懒加载 `UpdateDialog`）及 `verify-batch2-clocks.mjs`（1 秒倒计时与资讯筛选）全部通过。
- **未运行**：Windows 本机无法通过非提权 `symlinkSync`（交 Linux `ci.yml` 覆盖），且未在真实交易所账户执行实盘下单/调仓，仅通过替身后端与 `dev-exdiv-arb.ts` 验收。
