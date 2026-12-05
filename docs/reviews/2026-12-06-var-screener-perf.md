# R2 独立代码审查记录：Var 标的筛选首次打开与切页提速优化

- **日期**：2026-12-06
- **版本与回滚基线**：`v0.183.1`（回滚版本 `v0.183.0`，执行 `sudo bash install.sh --version v0.183.0`，无配置与数据库迁移）
- **风险等级**：R2（浏览器会话只读 HTTP 响应异步 gzip、服务端行情/历史统计缓存、前端资源保留与组件懒加载；不触碰资金执行、凭据鉴权、安装激活、数据库表结构与 `OBSERVER_PROTOCOL`）
- **改动范围**：
  - 服务端传输与热路径：`src/http.ts`、`src/var-screener/history.ts`、`src/var-screener/external-funding.ts`、`src/var-screener/funding-store.ts`、`src/var-screener/feed.ts`
  - 前端缓存复用与渲染：`web/src/var-screener.ts`、`web/src/use-live-resource.ts`、`web/src/App.tsx`、`web/src/VarScreenerPage.tsx`
  - 单测与文档：`test/read-view.test.ts`、`test/control-transport.test.ts`、`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`docs/var-screener.md`、`docs/frontend.md`

## 一、独立审查结论（`research` 只读子代理，对照 `docs/code-review.md` D1–D7）

- **结论**：`P0 = 0`、`P1 = 0`、`P2 = 4`、`P3 = 2`（全部 4 条 P2 与 2 条 P3 已在同批修复并重过类型检查、前端构建与全部受影响单测）。

### 已核实的正确项

1. **`src/http.ts` 会话只读 JSON 异步 gzip**：仅在鉴权与 CSRF 检查后对 `GET` 与 `isDisplayRead('POST', ...)` 且客户端接受 gzip 的 200 应答启用；写操作、204、`CONTROL_HEADER === '1'` 交接与 `< 4 KiB` 严格排除；`MAX_SESSION_GZIPS = 8` 有界回退且回调首行无条件递减；`lateRefusal` 拒绝时清理 `readViews` 并使用原始头回复，不泄漏 `x-pa-read-version` / `x-pa-read-base` / `content-encoding`。
2. **`src/var-screener/history.ts`**：三路迭代 Quickselect（中位取三枢轴）与偶数中位数计算覆盖全相等/升序/降序/含 `null`；`statsOf` 窗口区间 `(minCutoffExclusive, maxCutoffInclusive]` 在滑出与时钟回拨时精确失效，`record()` 写入/裁剪清空缓存，返回值浅拷贝隔离外部修改。
3. **`external-funding.ts` / `funding-store.ts` / `feed.ts`**：`indexMonitorQuotes` 按 `EXTERNAL_VENUE_META` 顺序直填 `byKey` 与原排序语义一致；`normalizeCryptoBase` 快速短路不漏合法缩放币；`funding-store.ts` `Float64Array` 与 ASCII 排序保持 15m 同桶确定性；`feed.ts` 同步预计算 `listingExtKeys` 与 `extKeyByBase`。
4. **前端复用、降重渲染与按需分块**：`memo(VarScreenerPage)` 与行级 `memo` 无陈旧闭包或倒计时漏刷；`VarScreenerHistoryPanel` 经 `lazy()` + `LazyBoundary` + `Suspense` 按需加载且零内联样式，满足 CSP。

### 问题清单与处置

| 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- |
| P2 | `web/src/VarScreenerPage.tsx` | `localRestStale` 被 `syncingCached` 吸收成死代码，非缓存态断线/拉取失败超期胶囊未转 `amber` | 已修复：纳入 `localRestStale \|\| status === 'offline' \|\| error !== null`，并在非缓存离线态统一展示离线提示条 |
| P2 | `web/src/App.tsx`、`web/src/use-live-resource.ts` | 首次 `/api/shell` 未完成即切入页面或服务重启换代（`generation` 变化）时保留缓存清理不完整 | 已修复：与 `observeMonitor` 对齐，在 `!enabled` / `readAccessDenied` 无条件清理，并在 `generation` 变更时通过 `invalidateVarScreenerDisplay(null, true)` 刷新 |
| P2 | `test/read-view.test.ts`、`test/var-screener-page.test.ts` | 缺少展示读 POST gzip、>=4 KiB gzip 增量补丁还原、16 并发突发恢复及 `varFundingStatsRetention`/401 停重试测试 | 已修复：补齐全部单测并通过 |
| P2 | `docs/var-screener.md`、`docs/frontend.md` | 文档引用本审查记录文件 | 已修复：落盘本文件 |
| P3 | `src/http.ts`、`src/var-screener/feed.ts` | `reply.text ?? ''`、`gzip()` 同步异常回减计数与 `parsedExtKeys` 先算后赋 | 已修复 |
| P3 | `web/src/VarScreenerPage.tsx` | 3 秒有效复用期内切回后首次例行刷新可能短暂闪现同步提示条 | 已修复：同步提示条仅在距上次接收超过 `2 × VAR_SCREENER_REFRESH_MS`（6 秒）的过期缓存刷新时展示 |

## 二、验证汇总

### 已运行（Windows 本机）

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过（修复后复验）。
- 页面构建：`pnpm build:web`（Vite 8.2.2，581 ms）通过，`VarScreenerPage` 主块 50.0 kB、`VarScreenerHistoryPanel` 懒加载块 8.8 kB（修复后复验）。
- 组件依赖指纹：`node deploy/component-digests.mjs .` 通过（修复前核验，无跨组件泄漏且 `.control-sha256` 未变；生成的本地摘要文件已清理）。
- 单元测试（修复后复验，全部通过）：
  - `node --test --test-reporter=dot test/read-view.test.ts test/control-transport.test.ts test/market-observers.test.ts test/var-screener.test.ts test/var-screener-page.test.ts test/architecture.test.ts web/test/live-resource.test.mjs web/test/api.test.mjs`
  - `node --test --test-reporter=dot --test-name-pattern "白名单|gzip|ETag|压缩" test/read-token.test.ts`
- 本地替身双视口浏览器验收（`node scripts/dev-var-screener.ts --port 4735`，P2/P3 文案与缓存失活微调前执行）：`1280×800` 与 `390×844` 均验证 `/api/var-screener` 与 `/api/var-screener/funding-stats` 返回 `content-encoding: gzip`、`VarScreenerHistoryPanel` 展开前未加载且展开 `ALT1` 后按需加载并渲染 5 所卡片与 `SvgPlot`、切至 `#/status`（1s）与 `#/settings`（4.5s）再切回均无白屏骨架屏；两视口零 console/pageerror/CSP 报错、零非图表 `[style]` 属性、零整页横向溢出。

### 未在本机运行

- 本机 Windows 跳过的 POSIX 文件权限（`test/read-token.test.ts` `0600`）、符号链接（`test/web.test.ts`）、全套分片回归与 Linux `install.sh` / systemd 验收交由 GitHub Actions Ubuntu CI 运行验证。
- 生产环境线上真实 WAN 打开耗时与 gzip 实际传输大小待用户升级服务器后观察。
