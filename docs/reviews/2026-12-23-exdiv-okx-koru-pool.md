# 2026-12-23 除息套利 OKX 原生 1:3 多账户 40× 甜点档凭据池与全局单令牌轮转调度

## 范围与交付边界

R3。基于最新主线 `v0.358.2`（`c629dfab`），功能与修复提交区间 `c629dfab..c9218329`（`7917325c`、`4bc5e733`、`667d4531`、`c9218329`）。二期 R3 四要素（用户可见行为、影响面、失败路径与回滚方案、范围外事项）见 [除息套利](../exdiv-arb.md)。安装脚本、服务器部署、实盘白名单与 CI 工作流均不在本次范围。

- 后端多账户池与调度：`src/exdiv-arb/okx-koru/` 下 `types.ts`、`okx-accounts.ts`、`okx-client.ts`、`pricing.ts`、`store.ts`、`pool-scheduler.ts`、`order-runner.ts`、`engine.ts`（`exdiv-okx-account.json` v1/v2 无损迁移、0600 原子改名落盘与每次签名前 L207 文件身份复核、最多 16 专户 + 可选 `native`/`oil` 全仓复用、SQLite `exdiv-okx-koru.sqlite` `user_version=2` 单事务无损迁移、默认单号 EWY 935/950 股 40× 甜点档与 KORU 50,000 股 20× 硬帽、全局单令牌水位均衡轮转、`pause_all`/`isolate_faulty` 故障隔离、按 UID 与原 `clOrdId` 独立恢复、SMP 安全串行收盘调仓与池级/单号只减平仓）。
- 服务装配、安全与路由：`src/exdiv-arb/http.ts`、`src/security/step-up.ts`、`src/service/{exdiv-arb,l205-wiring,native-accounts-assembly,security-wiring}.ts`（新增 4 条 `wallet_credential` Step-Up 路由、只读令牌 403、多 UID 有序跨进程锁与 L205 全池活跃账户互斥及单号配额校验）。
- 前端面板：`web/src/exdiv-arb/` 下 `OkxKoruPoolPanel.tsx`、`OkxKoruPreviews.tsx`、`ExDivOkxKoruTab.tsx`、`use-okx-koru.ts`、`okx-koru-form.ts`、`exdiv-arb.css` 与 `web/src/shared/pending-trade-labels.ts`（零内联 `style=`、零 `<script>`、严格 CSP、1280px/390px 零横向溢出、多账户总览与预演逐户分摊/跨档确认）。
- 离线替身、测试与文档：`test/helpers/fake-okx-koru.ts`、`test/exdiv-okx-koru-{pool,wiring}.test.ts`、`test/{read-token,security-audit}.test.ts`、`web/test/okx-koru-form.test.mjs`、`web/browser/exdiv-okx-koru.test.mjs`、`docs/{exdiv-arb,frontend,module-index}.md`。完整文件清单可用 `git diff --name-only c629dfab..c9218329` 核对。

## 审查与修复

主任务自审凭据脱敏与 L207 校验、SQLite v2 迁移与回滚边界、多 UID 有序锁、Step-Up/只读令牌门控、单令牌互斥与硬帽裁剪、前端 CSP 与双视口排版。独立审查全程使用隔离作者上下文的只读审查子代理，共完成四轮审查（首轮双线高深度全审、二轮双线高深度增量复核、三轮后端高深度增量复核、四轮补丁定向复核），最终清零全部 P0/P1/P2 问题。

### 首轮独立只读审查（`c629dfab..7917325c`）

后端与前端分两条高深度独立审查线，共识别 **2 项 P0、10 项 P1、12 项 P2**，全部于修复提交 `4bc5e733` 闭环并补齐失败路径回归测试（`T9`–`T16` 及双视口浏览器套件）：

| 级别 | 发现与处理 | 核验 |
| --- | --- | --- |
| P0 | `BE-P0-1`：`runPoolRebalanceExecution` 在 `isolate_faulty` 下若 `reduce_long_ewy` 中途异常隔离，未设置 `hasReduceExecuted` 导致同主号（`mainUid`）或未知 `mainUid` 后续 `add_long_ewy` 反向发单触发 SMP。改为减仓发单前即置位屏障，并对同 `mainUid` 或未知 `mainUid` fail-closed 拦截 | `engine.ts`，`exdiv-okx-koru-pool.test.ts`（`T9`） |
| P0 | `BE-P0-2`：`handoff()` 清空 `ledgerBlocked` 未校验其余 `attention`/阻塞账户，导致写盘故障后跨号过早解封。持久化 `ledgerBlockedUids` 与内存集合，仅当零未决单、零他号 `attention`、零 L234 屏障且受阻 UID 清空后才全局解封 | `types.ts`、`store.ts`、`engine.ts`，`exdiv-okx-koru-pool.test.ts`（`T10`） |
| P1 | `BE-P1-1`/`FE-P1-4`：一期 `native`/`oil` 槽位首单崩盘恢复与编辑/停用兼容，及 `orphan-*` 只读态禁用操作；`FE-P1-2`：`readyAccountCount` 排除已达帽（`capped`）账户；`BE-P1-2`：`executeOpen` 故障承接剩余批次追加增量 `checkL205Quota`；`BE-P1-3`/`BE-P1-4`：`evaluateAutoRebalance` 完整评估后检查 `pause_all` 且放行 L084 只减调仓、`previewRebalance` 尾读最新 `positionRevision`；`BE-P1-5`：`executeRebalance` 逐户校验 `tierCrossRequiresConfirm` 与 `projectedEwyQty` 防跨档绕过；`BE-P1-6`：6 处凭据文件写删路径补齐 `assertWriter` 与落库失败磁盘回滚；`FE-P1-1`：移除 `window.blur`/`visibilitychange` 误清密钥并更新 `docs/frontend.md`；`FE-P1-3`：`PreviewSyncTracker` 改用严格单调 `>` 防预演被旧轮询误作废 | `okx-accounts.ts`、`engine.ts`、`store.ts`、`use-okx-koru.ts`、`okx-koru-form.ts`、`OkxKoruPoolPanel.tsx`，`exdiv-okx-koru-pool.test.ts`（`T11`–`T16`）、`okx-koru-form.test.mjs`、`exdiv-okx-koru.test.mjs` |
| P2 | 覆盖调仓 0 成交/部分成交防误标 `completed`、批间截止时间与 `post_only` 有界重挂、`store.ts` 查单补选 `uid`、4 条池路由字段白名单与 `/account/dedicated` 错误脱敏、批间基差/费率缺失 fail-closed、平仓预演传递 `effectiveMaxEwyShares`、390px 作用域栏高度与 409 中文指引等 12 项 P2 全部修复 | `engine.ts`、`store.ts`、`http.ts`、`ExDivOkxKoruTab.tsx`、`OkxKoruPreviews.tsx`、`exdiv-arb.css`，`T11A`/`T16A`–`T16C`、`wiring.test.ts`、`exdiv-okx-koru.test.mjs` |

### 二轮独立只读增量复核（`7917325c..4bc5e733`）与收口修复（`667d4531`）

- 前端增量复核结论：**通过（P0=0、P1=0、P2=0）**，登记 1 项非阻塞 P3 提示（见下文）。
- 后端增量复核确认首轮全部 P0/P1 根因关闭（P0=0），在新改动中检出 **2 项 P1、3 项 P2**，全部于 `667d4531` 修复并补齐 `T17`/`T18`：

| 级别 | 发现与处理 | 核验 |
| --- | --- | --- |
| P1 | `R2-P1-1`：自动收盘调仓 0 成交/失败未推进 `lastAutoNyDate` 且缺重试冷却与上限，可能每 4s 无限重试。引入 `autoFailNyDate`/`autoFailCount`、`90s` 冷却与当日 `3` 次上限，达限推 `exdiv-arb-fault` 告警停试；SMP 阻断自动补多亦推进当日标记 | `types.ts`、`store.ts`、`engine.ts`，`exdiv-okx-koru-pool.test.ts`（`T17`） |
| P1 | `R2-P1-2`：`collectBlockedScopeUids()` 与 `handoff()` 通配符展开误将无关 `flat`/`unavailable` 账户纳入 `ledgerBlockedUids` 导致无法解封死锁。收敛为仅覆盖 `activeJob`、非空仓/带屏障账户、未决单 UID 与非空主账本 `bindingUid`，并为 5 处未标 UID 的 `commitOrBlockLedger` 补齐显式作用域 | `engine.ts`，`exdiv-okx-koru-pool.test.ts`（`T18A`） |
| P2 | `R2-P2-1`：`executeOpen` 增量 L205 捕获块排除 `503 l205_store_unavailable` 防误吞为 `quotaCapped`；`R2-P2-2`：`saveDedicated` `onCommitted` 异常磁盘回滚补齐 `assertWriter` 守卫；`R2-P2-3`：`readLedgerState` 对旧库缺失 `ledgerBlockedUids` 兜底对齐 `['*']` | `engine.ts`、`okx-accounts.ts`、`store.ts`，`exdiv-okx-koru-pool.test.ts`（`T18A`–`T18C`） |

### 三轮与四轮独立只读增量复核（`4bc5e733..667d4531` → `667d4531..c9218329`）

- 三轮后端高深度复核确认 `R2-P1-1`/`R2-P1-2`/`R2-P2-2`/`R2-P2-3` 闭环（P0=0、P2=0），仅检出 1 处局部 P1（`R3-P1-1`）：`executeOpen` 遇到 `503 l205_store_unavailable` 直接 `throw err` 跳过任务终态落盘，会遗留 `status='running'` 僵尸任务并在重启时误锁全部参与账户为 `attention`。
- 提交 `c9218329` 在 `throw err` 前将 `job` 收敛为 `failed`/`stopped`、清空令牌字段并在同一 `store.transaction` 内经 `commitOrBlockLedger(..., job.participantUids)` 持久化 `upsertJob` 与 `updateTradeRequestResponse`，随后原样向上抛出 503，并在 `T18B` 补齐终态、幂等重放与新建引擎重启无误锁断言。
- 四轮独立只读补丁复核确认 `[R3-P1-1]` 彻底闭环、无回归且全文件其余 `checkL205Quota` 均在任务入库前执行，最终结论：**准予合入与正式发布（P0=0、P1=0、P2=0）**。

### 登记的非阻塞 P3 备忘

1. `web/src/exdiv-arb/okx-koru-form.ts` `calcAccountRebalanceAdvice` 仅作前端提示展示的 0.01 股浮点四舍五入，与后端 `BigInt` 精确计算在边界存在至多 0.01 股展示尾差；实际调仓预演与发单统一以后端 `BigInt` 结果为准。
2. `T17` 覆盖自动调仓失败 90s 冷却与当日 3 次上限，`T9` 覆盖 SMP 方向切换屏障；`blockAddPlanForSmp` 在 `auto=true` 分支推进 `lastAutoNyDate` 已通过代码逐行复核。

## 验收与回滚

- Windows 原生检查（禁止 WSL）：
  - `c9218329` 上执行 `node scripts/check.mjs`（5/5 架构与契约检查通过）、`node scripts/lint-ts.mjs`（0 违规）、`test/exdiv-okx-koru-pool.test.ts`（`T1`–`T18` 全过）与 `test/exdiv-okx-koru-engine.test.ts`（全过）。
  - `667d4531` 上执行 10 个受影响测试文件（`exdiv-okx-koru-{pool,client,engine,rebalance,wiring}`、`security-audit`、`read-token`、`any-signal`、`l205-arbiter`、`okx-koru-form`）全过。
  - `4bc5e733`（前端最终形态，`667d4531`/`c9218329` 未触及 `web/`）上执行 `pnpm build:web`、12 个受影响测试文件（含 `web-css`、`api`）与 Playwright 1280px/390px 双视口浏览器验收（`web/browser/exdiv-okx-koru.test.mjs` 4/4、`web/browser/exdiv-cross.test.mjs`）全过：0 控制台/页面报错、0 CSP 违规、0 非空内联 `style`、0 横向溢出。
- 未验证项与平台分工：全部测试基于离线替身与隔离 SQLite 完成，未连接真实 OKX 主网账户、未实盘下单、未发真实飞书通知、未操作远端服务器；Windows 上跳过的 Linux 抽象套接字跨进程锁、POSIX 目录 `fsync`/文件权限及全量 `pnpm test` 交由主线 GitHub Actions Linux CI 门禁验收。
- 回滚版本：`v0.358.2`（`c629dfab`，已核实为非草稿正式版且 8 个签名附件齐全）。若需回滚：先停止 `#/exdiv-arb/okx-koru` 自动调仓并确认无在途任务，按各账户 `clOrdId` 核清远端挂单与持仓，归档备份 `exdiv-okx-koru.sqlite*` 与 `exdiv-okx-account.json` 后再执行 `sudo bash install.sh --version v0.358.2`（`v0.358.2` 对 `user_version > 1` 严格 fail-closed，物理防脑裂）。
