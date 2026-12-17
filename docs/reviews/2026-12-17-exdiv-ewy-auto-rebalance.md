# 除息套利 KORU/EWY 仅 EWY 侧实盘自动调仓与开仓口径修正（R3）

2026-12-17，R3。首轮由两路独立高深度只读审查者分别核对后端资金/状态机与前端交互/HTTP 契约（覆盖功能基线提交 `1faae543`，`origin/main..1faae543`）；闭环修复并打增量提交 `45b884a0` 后，由两路全新独立只读复审者按增量复审规范核对 `1faae543..45b884a0`、共享契约直接调用方及对应失败路径测试（后端含新增安全分支按护栏升级高深度复审，前端走轻量复审）。发布前变基同步 `v0.301.0`（`9686a1e9`）主线，`git range-diff` 确认两笔补丁完全一致（变基后对应提交 `490228d4`、`a3f8f2b6`）。复审闭环后为 **0 P0 / 0 P1 / 0 P2**（留存 1 条非阻塞 P3 归类建议）。回滚版本为 `v0.301.0`，步骤与兼容边界见 [除息套利说明](../exdiv-arb.md)。

## 文件范围

- 后端核心与服务接线：`src/exdiv-arb/{types,store,pricing,market-feed,koru-monitor,executor,scheduler,http}.ts`、`src/service/{main,feishu-alerts}.ts`。
- 前端与离线替身：`web/src/{api.ts,DomainTradeRecovery.tsx,exdiv-arb-form.ts,ExDivArbPage.tsx,styles.css}`、`scripts/dev-exdiv-arb.ts`。
- 测试与文档：`test/exdiv-arb-{pricing,koru-monitor,executor,rebalance}.test.ts`、`web/test/{api,exdiv-arb-form}.test.mjs`、`docs/{exdiv-arb,frontend}.md`。
- 明确未改：`EXDIV_SCHEMA_VERSION = 1`（零 DDL）、`executor-live.sqlite`、`src/live/binance.ts`、`src/exdiv-arb/hl-xyz-client.ts`、`deploy/install.sh`、`web/src/domain-trade-requests.ts`。

## 首轮双路独立审查与增量复审闭环

首轮双路独立高深度审查共发现 **1 P0 / 10 P1 / 8 P2 / 3 P3**（后端 1 P0 / 5 P1 / 5 P2；前端与契约 0 P0 / 5 P1 / 3 P2 / 3 P3），全部在 `a3f8f2b6`（原 `45b884a0`）闭环修复并通过双路全新增量复审确认（0 P0 / 0 P1 / 0 P2）。

| 编号与定级 | 位置与问题 | 处理与复审验证 |
| --- | --- | --- |
| B-P0-1 (P0) | `executor.ts`：全账户币安实仓归属校验缺失，`sync-remote`、`reconcilePosition` 无任务分支与 KORU 调仓未排除同账户共享币安合约他仓（如路径 C `EWYUSDT`）、跨仓在途任务及 `oil` 外部占用，且 `checkBinanceRemotePosition` 未拒绝 `local <= 0` | 抽取 `checkExclusiveBinancePosition` 接入全部入口及提交事务内双重复核，`checkBinanceRemotePosition` 强制要求 `local1 > 0 && local2 > 0`；共享合约拒绝不误标 `attention`；`test/exdiv-arb-rebalance.test.ts` 覆盖 5 类共享合约与 `local<=0` 失败路径，高深度复审确认闭环 |
| B-P1-1 (P1) | `executor.ts`：`reconcilePosition` 核实 `open` 两腿终态成交直接转 `open` 未合仓、丢失 `initialLeg2NotionalUsd` | 新增可选 `ExDivJob.openLeg2IndexPrice` 与 `findOpenPositionForMerge(..., excludePositionId)`，抽取 `mergeOpenPositionIntoPrimary` 在单事务内原子合仓并关闭清零临时仓；`test/exdiv-arb-executor.test.ts` 验证合仓与单批两路径，复审闭环 |
| B-P1-2 (P1) | `executor.ts`：调仓首笔 `slice === 1` 缺少 `quoteValidUntil` 与 `previewExpiresAt` 准入与发单前复核 | 冻结双腿最旧 `quoteValidUntil` 并在 `executeRebalance`、准入事务、`slice===1` 及 `beforeSend` 全链 fail-closed 校验；`test/exdiv-arb-rebalance.test.ts` 覆盖 4 组过期场景，复审闭环 |
| B-P1-3 (P1) | `executor.ts`：`runRebalanceSlices` 第 2..N 笔拆单未逐笔复核实盘模式、自动开关与配置版本 | `rebalanceSliceBlockReason` 在每笔拆单前与 `beforeSend` 重读 `settings`/`config`（减多 `reduceOnly` 遵循 L084 不因配置修订中断）；`test/exdiv-arb-rebalance.test.ts` 覆盖正反对照，复审闭环 |
| B-P1-4 (P1) | `executor.ts`：`markMismatchAttention` 未校验仓位哈希未变及无并发在途任务，迟到快照可覆盖已更新仓位 | 事务内核对 `latest.status === 'open'`、`hashPayload(latest) === expectedPositionHash` 且无重叠在途任务，否则返回 `{ marked: false }` 放弃标注；`test/exdiv-arb-rebalance.test.ts` 覆测，复审闭环 |
| B-P1-5 (P1) | `executor.ts`：`syncPositionFromRemote` 与 `reconcilePosition` 缺 `pendingConfirmations` 在途去重、`position_busy` 毒化 `trade_requests` 及事务外写回执 | 接入 `pendingConfirmations`、`recordIfDeterministicContractError` 豁免 `position_busy`、全分支复读与 `recordAccepted` 收进单事务；`test/exdiv-arb-rebalance.test.ts` 并发闸门实测通过，复审闭环 |
| F-P1-1 (P1) | `ExDivArbPage.tsx`：配置保存后旧轮询快照倒灌覆盖表单，保存期间新编辑未保护（L089） | 接入 `useLiveResource` `commit` 原地提交快照，草稿同步与冲突横幅改单调 `>`，增 `rebalanceDraftSeqRef`/`settingsDraftSeqRef`；浏览器复验确认保存后勾选态与版本号持久不倒灌，复审闭环 |
| F-P1-2 (P1) | `ExDivArbPage.tsx`：调仓提交失败/409 后未清预览与刷新、背景修订变化不作废预览、确认前缺防双击锁 | `confirm()` 前加同步 ref 防重锁与 `busyKey`，提交及 `catch` 均清预览、递增序列并 `void refresh()`，按 `(settings/config/position).revision` 自动作废旧预览，复审闭环 |
| F-P1-3 (P1) | `ExDivArbPage.tsx`：预览 20s 倒计时直接用服务端 `expiresAt` 减本机时钟（违反 `docs/frontend.md:268`） | `open`/`close`/`rebalance` 三处预览统一改按收包时刻计算 `localExpiresAt = Date.now() + Math.max(0, expiresAt - createdAt)`，浏览器复验倒计时正常递减，复审闭环 |
| F-P1-4 (P1) | `ExDivArbPage.tsx`：多笔拆单调仓沿用 15s 默认超时易切断正常执行 | `preview/rebalance` 显式设 `timeoutMs: 30_000`，`rebalance` 写提交显式设 `timeoutMs: 60_000`，核对 `api.ts` 透传生效，复审闭环 |
| F-P1-5 (P1) | `docs/frontend.md:1408`：回滚版本号笔误写成 `v0.295.0` | 更正并与变基后主线统一对齐为 `v0.301.0`，复审闭环 |
| B-P2-1~5 / F-P2-1~3 (P2) | 部分平仓与 `sync-remote` 未缩放 `initialLeg2NotionalUsd`；跑满 `maxSlicesPerRound` 误记 `completed` 与死参数 `effectiveCapUsd`；`pricing.ts` 路径 A 深贴水二腿名义按标称 `ratio` 估算；`main.ts` 双模块串行 `drain` 挤压 30s 停机预算；`stateView().recentJobs` 截断 40 条可能漏未决任务；`onSave`/`onSyncRemote` 缺失败刷新与防重锁；后端/前端边界测试缺口 | 全部修复：等比缩放 `initialLeg2NotionalUsd`、跑满拆单归类 `partial_stopped` 并删死参数、`pricing.ts` 路径 A 按指数价换算 `effectiveRatio`、`main.ts` 合并 `apyx.drain` 与 `exdivArb.drain` 为单一并发步骤、`recentJobs` 去重并入 `listInFlightJobs()`、补齐前端防重锁与 `catch` 刷新及全部后端/前端边界单测，两路复审全部确认闭环 |
| F-P3-1~3 (P3) | 按钮文案「基于 vX」统一、所有预览过期停 `setInterval`、流水表标题与列名微调 | 全部在 `a3f8f2b6` 一并收口 |
| 复审 P3 (非阻塞) | `executor.ts:2725-2729`：同时触发上限截断（`cappedAtUsd !== null`）且中途被停发（`!fullyFilled`）时，`outcome` 仍优先归类为 `partial_capped`（`job.message` 同时包含截断与停发原因，不影响资金与账本） | 登记留存，不阻塞合并 |

## 验证

- **Windows 原生（基于最终修复源码）**：
  - `pnpm check`：通过（0 错误）；
  - `pnpm build:web`：通过（Vite 生产构建 825ms，零报错）；
  - 定向单测：`node --test --test-reporter=dot test/exdiv-arb-pricing.test.ts test/exdiv-arb-koru-monitor.test.ts test/exdiv-arb-executor.test.ts test/exdiv-arb-rebalance.test.ts web/test/exdiv-arb-form.test.mjs web/test/api.test.mjs test/architecture.test.ts test/web-css.test.ts web/test/domain-trade-requests.test.mjs` **157 / 157 通过**；
  - 关联单测：`test/feishu-alerts.test.ts` 与 `test/trade-request-main.test.ts` **17 / 19 通过**（2 项为 Windows 既有跳过用例，0 失败）；
  - `git diff --check`：通过。
- **浏览器离线替身验收（`scripts/dev-exdiv-arb.ts`，`http://127.0.0.1:4742`）**：
  - 首轮基线 `1faae543` 完成 `1280×800` 与 `390×844` 双视口全流程验收（自动调仓设置保存、EWY 单腿预览与确认执行、仓位 `135 → 145.05` 更新、「分批冷却（秒）」与「EWY 调仓」标签，0 `console.error`、0 `pageerror`、0 外域请求、0 内联 `[style]`、0 横向溢出）；
  - 修复提交 `45b884a0` 后重跑 `1280×800` 定向复验：验证「保存自动调仓设置（基于 v0 → 基于 v1）」勾选态跨轮询不倒灌、20s 本地倒计时正常递减、单腿调仓成功落账、「最近执行流水 / 委托明细」表头更新，仍为 0 报错 / 0 内联 `[style]` / 0 外域请求 / 0 横向溢出。
- **未运行（本地）**：真实 Binance 实盘账户下单、真实飞书通知通道与服务器升级部署（Linux 全量单测、安装测试与浏览器验收交由 GitHub Actions CI 把关）。
