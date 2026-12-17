# Wave 1：只读 MCP 与 AI 每日汇报全模块补齐（mcp-daily）

2026-12-18，R3。最终发布回滚基线：`v0.308.0`（变基对齐最新 `origin/main` `bbd38340`；首次集成基线为 `v0.307.1` / `c0fd899f`，原研发分叉基线为 `v0.306.0` / `4541b008`）。本批 SQLite 零表结构变更（只读采集与记忆预算裁剪），v1/v2 日报存档完全向下兼容，回滚至 `v0.308.0` 无损。详见 [docs/mcp.md](../mcp.md) 与 [docs/daily-report.md](../daily-report.md)。

## 范围与方法

- 首轮独立只读审查：由 `verifier-core` 按 `docs/code-review.md` D1–D7、`docs/mcp.md` 第 9 节安全边界、`docs/frontend.md` 第 7 条及 `LESSONS.md`（L207、L215、L218）对研发分支 `swarm-mcp-daily-b85e544c` 差异区间 `4541b008..b15d9c60`（`R1_SHA=b15d9c60`）做完整审查。
- 二轮增量复审：由 `verifier-core` 对 `b15d9c60..6f9e5025`（`FIX1_SHA=6f9e5025`）逐条核验闭环并独立实跑全部类型、构建、门禁、19 套定向单测与 1280/390 浏览器验收。
- 主工作树合入与跨模块核对：在 `868a1711` 上无冲突 cherry-pick 至 `f83ff14b`（首版）与 `5408329a`（R3 修复），并核实：
  1. `src/crossex/service.ts` 完整保留主线 `v0.307.0/v0.307.1` CrossEx RPI 逻辑（`recoverRpi`/`iocEvidence` 等），仅新增纯同步本地只读快照 `readonlyState()`；
  2. `src/service/main.ts`、`src/http-operations.ts` 与已合入的 `alert-v2`/`fix-oil-mem` 洁净合并，双方语义无损；
  3. `alert-v2` 新增的 9 条 `/api/feishu-alerts/{console,policy,unacked,ack,fallback,fallback/test,fallback/remove}` 均不在 `READ_TOKEN_ROUTES` 且处理器内显式二次校验 `access === 'session'`，对只读令牌全部返回 403。
- 改动文件（`git diff --name-only 868a1711..5408329a`，共 49 个，零触碰 `src/service/feishu*`、`src/monitor/`、`deploy/`、`docs/{plan,live-results,frontend}.md`、`package.json`、`.github/`）：
  - 新增：`src/read-projections.ts`
  - 修改：`src/{read-token,read-redact,module-routes,http,http-operations}.ts`、`src/{crossex,exdiv-arb,cap-yt,funding-arb,token-regime,apyx,cex-wick}/*`、`src/service/{cap-yt,daily-report-wiring,main}.ts`、`src/daily-report/{schema,store,collector,delta,prompt,card}.ts`、`tools/mcp/{readonly,snapshot}.ts`、`web/src/{read-token-form.ts,ReadTokenSettings.tsx,daily-report-types.ts,DailyReportPage.tsx}`、`docs/{mcp,daily-report}.md`、`test/{read-token,mcp-readonly,crowdsec,cex-wick-setup,crossex-execution,exdiv-arb-executor,cap-yt,funding-arb,token-regime,apyx-exec-cow-positions,daily-report-collector,daily-report-delta,daily-report-card}.test.ts`、`web/browser/daily-report.test.mjs`

## 安全红线与两轮问题闭环（#29 -> #33 -> #34）

- **安全红线核验**：`/api/daily-report*`、除 `/api/asset/positions` 外全部 `/api/asset/*` 及全部写/刷新路由继续严格 403；新开放 13 条只读白名单路由均实现 0 外网请求、0 数据库写入与敏感原值脱敏（含 L215 委托/成交号与 `read-token.json` 别名表隔离）。

| 等级与编号 | 触发与影响 | 修复与失败路径验证（`b15d9c60..6f9e5025` / `5408329a`） |
| --- | --- | --- |
| P1-1 | `public`-only 令牌访问 `funding-arb/{state,detail}` 仍暴露 `rows[].watchedId`、`kpi.watchlistCount`/`watchlistAlertCount`、`tracking.stats(group==='watch')` 等私有自选信息 | `!includePortfolio` 时彻底剔除上述全部私有自选计数、状态、匹配列表与 `watch` 组追踪统计；`test/funding-arb.test.ts` 与 `test/read-token.test.ts` 补齐负向断言 |
| P1-2 | `public` 路由 `/api/token-regime/detail` 大量公开链上地址/`txHash` 命中 `HEX_RUN` 写入共享 `read-token.json` 别名表（可 FIFO 驱逐 `portfolio` 别名），且 `dex`/`valuation.latest` 缺少白名单投影 | 公开链上地址与 `txHash` 改为非标识 `shortHex`（不写入共享别名表），`transfers` 上限 60、`dex`/`valuation.latest` 改为显式字段白名单；仅用户填写的 `unlocks[].recipientAddress` 保留别名脱敏；单测断言 `aliases.length` 增量为 0 |
| P1-3 | MCP `module_state(funding_arb)` 以小写正则校验驼峰 `sort` 枚举致全部合法排序被拒；`backfill` 缺 `gapPage` 传 `symbol` 必 400 | `sort` 改为 6 项精确枚举白名单，补齐 `gapPage` 并与 `parseBackfillQuery` 组合校验对齐；`test/mcp-readonly.test.ts` 覆盖合法与非法组合回归 |
| P1-4 | 日报接线 `projectFundingArb` 读不存在的 `economics.paybackDays`；`buildExecutionReview` 读不存在的 `scalpStats?.trades` 致剥头皮低成交率复盘成死代码 | 对齐真实运行时字段（`r.cost.paybackDays` 回退 `economics.paybackHours/24`；`scalpStats?.ordersSent ?? scalpStats?.historyTrades`），修正测试夹具为真实结构并覆测 |
| P1-5 | 新增白名单路由缺逐路由 E2E 0 外网请求 / 0 DB 写入断言 | `funding-arb`、`cap-yt`、`token-regime`、`exdiv-arb`、`apyx/flash-loop` 全部补齐 HTTP E2E 0 外网/0 写库/scope 与脱敏断言 |
| P2 组合 | `readTokenApyxFlashLoopView` `wallet.onchain` 直接透传；`test/mcp-readonly.test.ts` `strc.priceUsd` 夹具口径偏差；6 个 `http.ts` 文件头注释过时 | `wallet.onchain` 改为显式白名单投影；夹具修正为 `strc.markPrice` 并断言 `strc.price`；同步 6 个 `http.ts` 文件头注释与 `docs/mcp.md` §11.1 |

二轮增量复审确认 P0=0、P1=0、P2=0。

## 已运行

- **独立复审实测（`swarm-mcp-daily-b85e544c` / `6f9e5025`）**：
  - `pnpm check`：0 报错；`pnpm build:web`：通过（2331 modules，`index.css` 51.21 kB）；`node scripts/lint-ts.mjs`：0 违规（1110/498，114/114，2/2）。
  - 19 套定向单测 408/408 通过；`web/browser/daily-report.test.mjs` + `crowdsec.test.mjs` 7/7 通过（1280/390 截图目视无溢出/无内联样式）；`git diff --check` 0 异常。
- **主工作树 Wave 1 全量联合回归（`868a1711..5408329a`，合入全部 5 个 Wave 1 分支后）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1115 个、测试文件 504 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 2529 ms）。
  - `pnpm build:web`：通过（2333 modules，609 ms，`index.css` 51.21 kB）。
  - 18 套联合回归单测（`architecture`、`lint-ts`、`ci-workflow-guard`、`backup`、`oil-funding-guard-and-mem`、`alert-governance`、`feishu-alerts`、`read-token`、`mcp-readonly`、`daily-report-{collector,delta,card}`、`crossex-{execution,rpi}`、`funding-arb`、`token-regime`、`cap-yt`、`exdiv-arb-executor`）：389/389 通过（退出码 0）。
  - `TP_WEB_TEST_DIST=web/dist node --test web/browser/feishu-alerts.test.mjs web/browser/daily-report.test.mjs web/browser/crowdsec.test.mjs`：9/9 通过（1280 与 390 双视口，5916 ms）。

## 未运行

- 真实无头 `agy` 拉起生成日报、真实飞书日报 Webhook 外发、真实交易所/链上接口下 MCP 实盘连测。
- Linux GitHub Actions 完整 CI、`install`/`watch`/`platform-systemd` 验收（本地 Windows PowerShell 5.1 禁 WSL，待主线推送后由 CI 执行）。
