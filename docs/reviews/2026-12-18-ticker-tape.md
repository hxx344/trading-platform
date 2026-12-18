# 工作台底部实时行情滚动条（ticker-tape）

2026-12-18，R2（新增会话只读聚合接口 `/api/ticker-tape`、外壳能力声明与工作台全局底部滚动条，零写路径、零交易边界改动）。回滚基线：**`v0.321.1`**（`249be77f`；变基前审查基线为 `v0.319.0` / `a9eebb86`）。本批不触碰数据库表结构、配置文件格式、交易执行器、鉴权写入逻辑或服务器部署脚本，回退至 `v0.321.1` 零数据迁移、完全无损。实现与行为口径见 [docs/frontend.md](../frontend.md)「工作台底部行情滚动条」节。

## 范围与方法

- 独立只读审查（隔离作者上下文，按 [docs/code-review.md](../code-review.md) D1–D7、[docs/frontend.md](../frontend.md) 及 [LESSONS.md](../../LESSONS.md) L049/L089/L206 执行两轮审查）：
  - 首轮审查（原基线 `a9eebb86..b4da499e`，无冲突变基后对应 `249be77f..1b919a80`）：检出 **P0 = 0、P1 = 1、P2 = 6**。
  - 增量复审（新开独立只读复审子代理，覆盖修复区间 `b4da499e..dc1531e8`，无冲突变基后对应 `1b919a80..5e1d66d0`）：逐条核对 7 项问题闭环、调用方回归与真实组件集成测试，确认 **P0 = 0、P1 = 0、P2 = 0** 放行。
- 代码与测试改动文件（`git diff --name-only 249be77f..5e1d66d0`，共 23 个，不含本审查记录）：
  - 新增（7 个）：`src/ticker-tape.ts`、`src/service/ticker-tape.ts`、`web/src/TickerTape.tsx`、`web/src/ticker-tape.css`、`test/ticker-tape.test.ts`、`web/test/ticker-tape.test.mjs`、`web/browser/ticker-tape.test.mjs`。
  - 修改（16 个）：`src/service/main.ts`、`src/http-operations.ts`、`src/http.ts`、`src/read-view.ts`、`src/shell-view.ts`、`web/src/TerminalShell.tsx`、`web/src/App.tsx`、`web/src/use-live-resource.ts`、`web/src/main.tsx`、`web/src/tokens.css`、`web/src/shell.css`、`web/src/topbar-status.css`、`test/read-view.test.ts`、`web/browser/loading-fixture.mjs`、`web/browser/loading.test.mjs`、`docs/frontend.md`。

## 审查结论与问题闭环

- **已核实无回归项**：
  - **鉴权与隐私边界（D4）**：`GET /api/ticker-tape` 置于会话鉴权之后，只读令牌一律 `403 read_only`，拒绝任何查询参数返回 `400 invalid_query`，未装配返回 `404`；聚合器仅纯内存同步读取公开行情与跨市场参考指标，零外网调用、零凭据/账户余额/持仓泄露；`/api/shell` 顶层可选 `tickerTape?: boolean` 让未装配后端零请求零控制台 404 噪音。
  - **缓存与时效协议（D1/D2）**：已登记至 `src/read-view.ts` `displayGets`，响应不含请求时刻 `generatedAt`，数据未变时稳定命中 `ReadViewCache` `204` 与增量补丁；前端经 `parseTickerTapeView` 强校验载荷并用 `useCoarseNow` + `isTickerItemStale` 在本地时钟二次复核陈旧与超前时间戳（L049）。
  - **前端隔离与无障碍（D3/D7）**：`TickerTape` 独立 `memo` + 独立 5 秒 `useLiveResource` 轮询（不引起 `App` 重渲染），严格 CSP 下零内联 `style=` 与 `<script>`、零第三方依赖，支持 `prefers-reduced-motion: reduce` 静态降级、悬停/聚焦/切后台/手动暂停、收起恢复及移动端/短屏自适应，且不触碰首屏包体预算。

| 等级与编号 | 发现位置与问题 | 修复与验证（`1b919a80..5e1d66d0`） |
| --- | --- | --- |
| P1-1 | `src/service/ticker-tape.ts` 以非法窗口 `'24h'` 调用 `ivSource.view('BTC', '24h')`，接入真实 `createOptionsIvMonitor` 时抛出 `ContractError(400)`（合法 `IV_WINDOWS` 为 `'7d' \| '30d' \| '90d' \| '365d'`），导致 BTC/ETH DVOL 与 Deribit 现货回退在线上静默丢失 | 收紧接口参数类型为 `IvWindow` 并改用 `'7d'`，同时在 `test/ticker-tape.test.ts` 新增接入真实 `createOptionsIvMonitor` 实例的集成测试验证 DVOL 与 spot 回退均正常产出 |
| P2-1 | `collectPerpetualItems` 同交易所下未固定计价币优先级、未按 `symbol` 打破平局，且未过滤 `quote.ask < quote.bid` 的倒挂/交叉盘口 | 增加 `QUOTE_PRIORITY`（`USDT > USDC > USD > USDG`）、`symbol` 字典序兜底及 `quote.ask >= quote.bid` 守卫，并补单测覆盖 |
| P2-2 | `collectVarFallbackItems` 过滤 `row.marketStatus !== 'open'`，在 WS 启动或重连首帧为 `'unknown'` 时丢失有效回退行情 | 放宽为仅剔除 `row.marketStatus === 'closed'`，兼容 `'open'` 与 `'unknown'`，并补单测覆盖 |
| P2-3 | `web/src/TickerTape.tsx` 状态分支将 `paused` 置于 `!live.data`/`!hasItems` 之前（无数据时显示指向隐藏按钮的文案），且暂停态未体现全陈旧/部分陈旧状态（L049） | 调整判定顺序为无数据/空态优先，暂停态同步区分 `暂停`、`暂停·部分旧`、`暂停·陈旧` 及对应状态点色调，并补浏览器测试覆盖 |
| P2-4 | `web/src/TerminalShell.tsx` 在滚动条收起或后端未启用时仍挂载 `<TickerTape>`，残留 5 秒 `useCoarseNow` 定时器与 `visibilitychange` 监听 | 改为条件挂载 `{!tickerHidden ? <TickerTape ... /> : null}`，收起或未启用时彻底卸载并释放定时器和事件监听 |
| P2-5 | `web/src/App.tsx` 单次 `/api/shell` 更新可能多次调用 `invalidateTickerTapeDisplay(null, true)` | 合并为单一 `useLayoutEffect`，以局部 `reloadTicker` 去重后最多触发一次失效重载 |
| P2-6 | `web/src/shell.css` 短屏媒体查询中 `html{scroll-padding-bottom}` 选择器特指度低于 `html:has(.app-shell.ticker-collapsed)`，收起态短屏底部留白未被清零 | 短屏规则同步提升为 `html,html:has(.app-shell.ticker-collapsed)` 清零 `scroll-padding-bottom` |

## 已运行（基于变基后 `5e1d66d0`，Windows 原生环境，未使用 WSL）

- `pnpm check`：通过（exit 0）。
- `pnpm run lint:ts`：通过（生产文件 1,213 个、测试文件 524 个，0 违规，`as unknown as 15/15`，遗留 `any 1/1`）。
- `pnpm build:web`：通过（`2,367 modules`，构建耗时 909 ms，首屏入口 `index-*.js` gzip 37.32 kB 符合预算）。
- 后端与前端单元测试（`node --test --test-reporter=dot test/ticker-tape.test.ts web/test/ticker-tape.test.mjs test/read-view.test.ts test/architecture.test.ts test/web-css.test.ts web/test/live-resource.test.mjs test/http.test.ts`）：**97/97 通过**（含真实 `createOptionsIvMonitor` 集成、鉴权 403/400/404、`ReadViewCache` 204/增量补丁、架构零 `node:*` 边界与 CSS 令牌守护）。
- 无头 Chromium 浏览器验收（`web/browser/ticker-tape.test.mjs`、`web/browser/loading.test.mjs`、`web/browser/overview.test.mjs`、`web/browser/cap-yt.test.mjs`、`web/browser/sidebar.test.mjs`、`web/browser/session.test.mjs`）：**27/27 通过**（覆盖 `1280×800`、`390×844`、`390×420` 视口、严格 CSP 零违规、零 `pageerror`/`console.error`、零水平溢出、零内联 `[style]`、暂停/过期/收起恢复/点击跳转、`prefers-reduced-motion` 及首屏加载预算）。

## 未运行

- Linux 环境全量 `pnpm test`、全量 `pnpm run test:web-browser`、安装与 systemd 验收（交由发布后主线 CI `ci.yml` 覆盖）。
- 生产 Linux 服务器真实行情源实盘联动（由用户正式版发布后自行升级核对）。
