# 跨所资金费套利监控与飞书告警（fundingArb，R2）

## 范围与回退

基于基线 `v0.287.1`（`9cbc2381`），功能基线 `3b98ab40`，审查修复 `ca0dc3d8`，文档与本记录见随后的提交。

- 后端与模块接入：`src/funding-arb/{types,snapshot,store,alerts,feed,http,module}.ts`、`src/service/funding-arb.ts`、`src/service/var-screener-directory.ts`、`src/service/observer-modules.ts`、`src/service/executor-main.ts`、`src/service/executor-routes.ts`、`src/service/http-server.ts`、`src/service/app.ts`、`src/service/types.ts`、`src/service/read-view.ts`、`src/cli-app.ts`、`src/cli-run.ts`。
- 前端与样式：`web/src/{FundingArbPage,FundingArbAlertsPanel}.tsx`、`web/src/funding-arb-form.ts`、`web/src/funding-arb.css`、`web/src/App.tsx`、`web/src/workspace-nav.ts`、`web/src/api.ts`、`web/src/api-types.ts`、`web/src/display-query.ts`。
- 测试、脚本与文档：`test/funding-arb.test.ts`、`test/funding-arb-alerts.test.ts`、`web/test/funding-arb-form.test.mjs`、`web/test/api.test.mjs`、`web/browser/funding-arb.test.mjs`、`scripts/dev-funding-arb.ts`、`scripts/test.ts`、`docs/funding-arb.md`、`docs/frontend.md`、`AGENTS.md`。

等级 **R2**：仅消费 12 家永续场所公开行情、写独立状态库 `funding-arb.sqlite`、提供只读页面与飞书 Card 2.0 监控告警；不触碰交易执行、私钥凭据、`asset.positions()` 私有持仓、`config.json`/`secrets.json`、安装脚本、systemd 单元、`market` IPC 协议或 `executor-live.sqlite`；`/api/funding-arb/*` 全部限制为 `request.access === 'session'` 且未开放给只读令牌。回滚版本 **`v0.287.1`**（`sudo bash install.sh --version v0.287.1`），旧版直接忽略数据目录下独立的 `funding-arb.sqlite`，无配置或主库迁移。

## 独立审查

### 首轮（独立子代理，范围 `9cbc2381..3b98ab40`）

结论：**P0：0，P1：2，P2：2，P3：2**，修复前不满足合并门槛。审查者独立核验通过的关键边界：全部 8 条 `/api/funding-arb/*` 路由鉴权与只读令牌 `403 read_only` 隔离；L214 重启后 `bootMaxBucketAt` 单调续录、`INSERT OR IGNORE`、异步分批恢复与损坏降级 `503 storage_unavailable`；L228 飞书 Card 2.0 迟滞武装、连续 2 轮反转防毛刺、休市/缺腿不触发不重武装、纯 `plain_text` 且 `<= 16 KiB`；前端懒加载、零内联样式与严格 CSP、1280×800 侧栏零滚动。

问题与处理：

1. `[P1]` `web/src/FundingArbPage.tsx`（机会榜与详情页 KPI 两处）将本身已是 `0–100` 口径的 `sameDirPct` 再次乘以 `100`，导致渲染出 `10000%`。**已修复**：改为直接输出 `${sameDirPct.toFixed(0)}%`，并在 `web/browser/funding-arb.test.mjs` 断言出现 `同向 100%` 且不包含 `10000%`。
2. `[P1]` `web/src/FundingArbAlertsPanel.tsx` 在保存告警配置遇到 `409 stale_revision` 后，点击「载入最新配置」调用 `alertsRes.refresh()` 随即读取旧闭包 `alertsRes.data`，导致草稿与 `baseRevision` 停在旧版本。**已修复**：改为直调 `api<FundingArbAlertsView>(FUNDING_ARB_ALERTS_PATH)`、`alertsRes.commit(fresh)` 并同步 `draft` 与 `baseRevision`，并在 `web/browser/funding-arb.test.mjs` 补齐 409 冲突 → 载入最新配置 → 同步 revision #2 → 再次保存 #3 的端到端用例。
3. `[P2]` `src/funding-arb/feed.ts` 对空已结算记录的缓存命中误标为 `'ready'`；且历史记录覆盖短于 3d/7d 时仍按完整 72h/168h 分母摊薄年化。**已修复**：缓存 `coverageFrom`，空记录缓存命中保持 `'partial'` 与原因文案；当 `coverageFrom > windowStart` 时保留累计值 `sumPct` 并将对应 `ann3d`/`ann7d` 置为 `null`（UI 渲染为 `—`），`coverageFrom > now - 168h` 时保持 `status = 'partial'`，并补充单测。
4. `[P2]` `web/src/funding-arb-form.ts` 对 `variational` 股票腿调用 `verifiedEquityBase('variational', ...)` 始终返回 `null`，导致 Variational 股票配对无法生成原生跨所跳转链接。**已修复**：对齐 `web/src/native-spread-form.ts`，对 `variational` 股票腿改用 `knownEquityTickerOf(ticker) === ticker`，并同步修正 `scripts/dev-funding-arb.ts` 中 `rh-lighter` 结算币为 `USDG`，补齐 `AAPL` 正例与 `FAKEEQ` 反例单测。
5. `[P3]` `src/funding-arb/snapshot.ts` 的 4 所公开 REST 回退硬编码计价币为 `'USDT'`，覆盖了 Binance/Bybit 的 `USDC` 合约。**已修复**：按 `item.venue === 'hyperliquid' || item.symbol.endsWith('USDC') ? 'USDC' : 'USDT'` 识别并补单测。
6. `[P3]` `src/funding-arb/feed.ts` 在 `anySignal` 中混用 `AbortSignal.timeout(...)`（不符合 L206），且 `web/test/api.test.mjs` 的 `queryPaths` 漏了 `/api/funding-arb/refresh`。**已修复**：改用 `anySignal([signal, stopController.signal], timeoutMs)` 并补齐 `queryPaths` 覆盖。

### 二轮增量复核（独立子代理，范围 `3b98ab40..ca0dc3d8`）

结论：**PASS（P0：0，P1：0，P2：0，P3：0）**。6 项首轮问题全部核验闭环；同时核实 `ann3d/ann7d === null` 时下游 `FundingArbPage.tsx` 通过 `fmtAnnPct` 渲染为 `—` 无 `NaN` 或误导、`alertsRes.commit(fresh)` 经 `live-resource` 取消在途轮询且安全处理卸载与 401、`variational` 股票识别与 `native-spread-form.ts` 及 `VENUE_SETTLE_ASSET` 一致，无新引入回归。

## 验证

- **Windows 本机验证（均基于最新代码 `ca0dc3d8` 通过）**：
  - `pnpm check`：通过（后端、前端、脚本、测试零 TypeScript 错误）；
  - `pnpm build:web`：通过（`FundingArbPage` 与 `FundingArbPage-*.css` 独立懒加载，首屏 `styles.css` 未改动）；
  - 单元与契约测试：`node --test --test-reporter=dot test/funding-arb.test.ts test/funding-arb-alerts.test.ts web/test/funding-arb-form.test.mjs web/test/api.test.mjs test/web-css.test.ts test/any-signal.test.ts` 全部通过（以及架构/路由/只读令牌回归 `test/architecture.test.ts`、`test/executor-modules.test.ts`、`test/workspace-nav.test.ts`、`test/read-view.test.ts`、`test/read-token.test.ts` 通过）；
  - 真实无头浏览器验收：`node --test web/browser/loading.test.mjs web/browser/sidebar.test.mjs web/browser/funding-arb.test.mjs` 9/9 通过（首屏包体积满足 `<= 600 KB` 解压 / `<= 170 KB` gzip，28 项侧栏在 `1280×800` 零纵向滚动，`1280×800` 与 `390×844` 零横向溢出、零内联样式、零 CSP 报错，`同向 100%` 与 409 冲突重载端到端通过）。
- **Linux / 安装与全套 CI 验证**：Windows 本机不执行 POSIX/Linux 安装与 systemd 脚本，全量 `check`、`lint`、`test`、`web-browser`、`install` 与 `watch` 均以 GitHub Actions 分支 CI 与主线 CI 结果为准（运行号见发布提交）。
- **未在真实生产环境直接验证**：真实交易所 12 所在线联调、真实飞书群机器人投递外观与长期 7 天实盘样本积累，待生产升级后按常规监控观察。
