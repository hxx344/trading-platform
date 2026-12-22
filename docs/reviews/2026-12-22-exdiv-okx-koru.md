# 2026-12-22 除息套利 OKX 原生 3× EWY Maker + 1× KORU Taker 双腿交易

## 范围与交付边界

R3。功能区间原基线 `4e305cec..48413aee`（`f6044e67`、`17d114ef`、`48413aee`），对齐主线 `v0.354.1`（`f109c9c8`）后对应 `f109c9c8..6899847d`（`e3c9a34f`、`8c98fe43`、`6899847d`，`range-diff` 仅首笔在 `docs/frontend.md` 与 `web/src/route-parse.ts` 保留双方相邻行，后两笔完全一致）。模块方案、四要素、启用与回滚步骤见 [除息套利](../exdiv-arb.md)。安装脚本、服务器部署、实盘白名单与 CI 工作流均不在本次范围。

- 后端核心：`src/exdiv-arb/okx-koru/` 下 `types.ts`、`okx-client.ts`、`okx-market.ts`、`okx-accounts.ts`、`pricing.ts`、`store.ts`、`engine.ts`（独立 SQLite `exdiv-okx-koru.sqlite` WAL+FULL、独立 0600 专户文件 `exdiv-okx-account.json` + L207 文件身份核验、支持复用 `native`/`oil` 全仓账户、同 UID 写锁、L205 跨模块互斥与配额）。
- 服务装配与安全：`src/exdiv-arb/` 下 `http.ts`、`module.ts`、`scheduler.ts`；`src/service/` 下 `exdiv-arb.ts`、`domain-assembly.ts`、`main.ts`、`independent-trade-requests.ts`、`l205-wiring.ts`、`native-accounts-assembly.ts`、`feishu-alerts.ts`、`security-wiring.ts`；`src/security/step-up.ts` 与离线调试桩 `scripts/dev-exdiv-arb.ts`。
- 前端页签：`web/src/exdiv-arb/` 下 `ExDivOkxKoruTab.tsx`、`use-okx-koru.ts`、`okx-koru-form.ts`、`exdiv-arb-form.ts`、`ExDivArbPage.tsx`、`exdiv-arb.css`；`web/src/route-parse.ts`、`web/src/api.ts`、`web/src/shared/pending-trade-labels.ts`（零内联样式、CSP 合规、密钥仅存内存且保存/切页/卸载清零）。
- 离线替身、测试与文档：`test/helpers/fake-okx-koru.ts`、`test/exdiv-okx-koru-{client,engine,rebalance,wiring}.test.ts`、`test/{security-audit,read-token,exdiv-arb-executor}.test.ts`、`web/test/{okx-koru-form,api}.test.mjs`、`web/browser/exdiv-okx-koru.test.mjs`、`docs/{exdiv-arb,frontend,module-index}.md`。完整文件清单可用 `git diff --name-only f109c9c8..6899847d` 核对。

## 审查与修复

主任务自审服务装配、只读令牌 403 边界、Step-Up 四类操作注册、凭据权限与 L207 校验、L205 跨模块互斥与配额、L039/L093/L233/L234 原号核单与失败恢复。独立审查均新开隔离作者上下文的只读审查代理，采用高深度推理档位，共完成三轮审查（首轮双线全审、二轮双线增量复核、三轮收口增量复核），最终清零全部 P0/P1/P2 问题。

### 首轮独立只读审查（`4e305cec..f6044e67`）

后端与前端分两条独立只读审查线，共识别 3 项 P0、12 项 P1、13 项 P2，全部于修复提交 `17d114ef`（变基后 `8c98fe43`）闭环：

| 级别 | 发现与处理 | 核验 |
| --- | --- | --- |
| P0 | Post-Only 在途部分成交时提前入账 `filledSz` 导致撤单异常或重启后重复/漏记账（`B-P0-1`）。引入 `bookedFilledSz` / `bookedFee` 增量入账，终态与 `reconcile` 均按增量同事务入账 | `engine.ts`、`store.ts`，`exdiv-okx-koru-engine.test.ts` |
| P0 | `reconcile()` 先读持仓再查单导致 L091 滞后空仓误抹零或绕过 L233 交接（`B-P0-2`）。在全部 `queryOrder`/`readOrderFills` 完成后重读新鲜挂单与持仓，远端归零不自动清账 | `engine.ts`，`exdiv-okx-koru-engine.test.ts` |
| P0 | 整单长任务共用单一超时信号导致多批撤单/对冲被中止（`B-P0-3`）。改用 `withPhaseSignal`（基于 `anySignal`）为下单、撤单、L234 核清、对冲各自提供独立有界超时 | `engine.ts`，`exdiv-okx-koru-engine.test.ts`、`any-signal.test.ts` |
| P1 | `long_short_mode` 只减平仓在 L234 滞留核查中回显 `reduceOnly=false` 误判（`B-P1-1`）；自动/手动调仓拿 UID 锁前未复核配置与持仓修订号（`B-P1-2`）；全平 KORU 尾单 IOC 耗尽重试后静默标 `completed`（`B-P1-3`）；双腿残仓缺指数价 `reconcile` 误清 `attention`（`B-P1-4`）；跨 UID 调 `reconcile`/`handoff` 缺归属校验（`B-P1-5`）；`openExDivArb` 未接通主引擎贴水兑现进度（`B-P1-6`）；`native-accounts-assembly` 缺 OKX 占用与降级保护（`B-P1-7`）。全部完成代码修复与专项回归测试 | `engine.ts`、`exdiv-arb.ts`、`native-accounts-assembly.ts`，`exdiv-okx-koru-{engine,rebalance,wiring}.test.ts` |
| P1 | 确定性 400/409 未落 `trade_requests.state=rejected`（`F-P1-1`）；`ExDivOkxKoruTab` 表单草稿被轮询覆盖及仅保存费率冲掉未保存调仓草稿（`F-P1-2`/`F-P1-5`）；只读令牌写拒绝与专户表单校验未对齐（`F-P1-3`）；单腿 `ewyQty=0, koruQty>0` 时前端禁用平仓按钮（`F-P1-4`）。全部修复并补齐表单与浏览器用例 | `engine.ts`、`use-okx-koru.ts`、`okx-koru-form.ts`、`ExDivOkxKoruTab.tsx`，`okx-koru-form.test.mjs`、`exdiv-okx-koru.test.mjs` |
| P2 | 覆盖 `resetDedicatedAccount` 并发互斥、L093 查单异常重置连续查无与已受理单禁止判 `not_created`、L233 `handoff` 备注写 `job.summary`、`bindingUid` 回执脱敏与内部 `l205Claims` 保留原 UID、409 中文指引全覆盖等 13 项 P2 全部修复并验证 | `okx-accounts.ts`、`engine.ts`、`okx-koru-form.ts`、`ExDivOkxKoruTab.tsx`，对应单测 |

### 二轮独立只读增量复核（`f6044e67..17d114ef`）与收口修复（`48413aee` / 变基后 `6899847d`）

二轮双线增量复核确认首轮全部发现已关闭，并进一步检出 2 项 P0、3 项 P1、4 项 P2、1 项 P3；本地 `pnpm lint:ts` 另拦下 1 处 `as unknown as` 违规。全部于 `48413aee`（变基后 `6899847d`）收口：

| 级别 | 发现与处理 | 核验 |
| --- | --- | --- |
| P0 | `RB2-P0-1`：`runSingleIocOrder` 非终态撤单分支在 `syncOrderDetailAndFills` 抛错后仍误执行 `bookOrderFillDeltaInTx`，把未同步成交的订单写成终态导致 `reconcile` 漏单。引入 `synced` 标志，异常或 51603 时重置 `order.status = 'uncertain'` 并落盘、跳过终态入账 | `engine.ts:1898-1948`，`exdiv-okx-koru-engine.test.ts`（注入 fills 500 并验证 `reconcile` 补记 15 张） |
| P0 | `RB2-P0-2`：撤单前瞬时 DB 写错触发 `memoryLedgerBlocked` 后，`runSinglePostOnlyOrder` 完成撤单仍返回 `'settled'` 放行后续新单。在 `runSinglePostOnlyOrder` / `runSingleIocOrder` 入口与返回 `'settled'` 前强制校验 `memoryLedgerBlocked`，全部 8 处调用方统一抛 500 `ledger_blocked` 停发续单 | `engine.ts:1355-1357, 1561-1563, 1725-1727, 1990-1992`，`exdiv-okx-koru-engine.test.ts`（撤单=1、发单=1） |
| P1 | `RB2-P1-1`：`src/service/exdiv-arb.ts` `getDiscountRealizedPct` 未检查 `!holdingsStale && market.quoteFresh`。补齐双新鲜度门控 | `src/service/exdiv-arb.ts:219-227`，`exdiv-okx-koru-wiring.test.ts`（覆盖 `quoteFresh=false` 与 48h `holdingsStale=true`） |
| P1 | `RF2-P1-1`：单腿 KORU 残仓（`ewyQty=0, koruQty>0`）按比例退出（`fullClose=false`）在 `executeClose` 被跳过静默 0 单完成。扩展兜底条件为 `pv.fullClose \|\| isZero(targetEwyClose)` 并按 `min(koruEstCloseQty, curPos.koruQty, remainingRemoteKoru)` 真实下达只减 KORU IOC 买单 | `engine.ts:4206-4299`，`exdiv-okx-koru-engine.test.ts`（验证 50% 退出真实发单 5 张） |
| P1 | `RF2-P1-2`：`parseOkxKoruFeeDraft` 与 `isOkxKoruConfigDraftDirty` 缺少单测。补齐全部边界与合并脏态单测 | `web/test/okx-koru-form.test.mjs:297-380` |
| P2/P3/lint | 收口 `RF2-P2-1`（确定性 409 记账与 5 个修复/交接按钮禁用 `Boolean(activeJob)`）、`RF2-P2-2`（`source` 切换修订号基线保护）、`RB2-P2-1`（`reconcile` 移除循环前冗余查询）、`RB2-P2-2`（自动调仓拿锁后校验 `latestConfig.revision !== config.revision`）、`RB2-P3-1`（移除 `previewOpen` 重复校验）及 `numField` 映射类型消除 `as unknown as` | `engine.ts`、`use-okx-koru.ts`、`ExDivOkxKoruTab.tsx`，`pnpm lint:ts` 0 违规 |

### 三轮独立只读增量复核（`17d114ef..48413aee`）

新开独立只读审查代理逐项核验上述 11 项关闭证据及全部 8 处下单调用方，未发现任何新增 P0/P1/P2/P3 问题，最终结论：**准予合入（P0=0、P1=0）**。

## 验收与回滚

- Windows 原生检查（禁止 WSL）：变基至 `v0.354.1`（`6899847d`）后 `pnpm build:web`、`pnpm check`（5/5 架构/契约检查）、`pnpm lint:ts`（1272 生产文件、562 测试文件、0 违规）全部通过。
- 定向单测与集成测试：`48413aee` 上受影响 16 个测试文件共 359 项 + `test/any-signal.test.ts` 10 项 = 369/369 通过（其中 OKX 原生 1:3 四套专项共 42 项全过）；变基至 `6899847d` 后针对交集影响面重跑 `exdiv-okx-koru-wiring`、`workspace-nav`、`security-audit`、`read-token`、`okx-koru-form`、`api` 与浏览器回归（`exdiv-okx-koru`、`sidebar`）全部通过。
- 离线浏览器验收：`web/browser/exdiv-okx-koru.test.mjs`、`web/browser/exdiv-cross.test.mjs` 与变基后的 `web/browser/sidebar.test.mjs` 全通过，覆盖 1280px 桌面端与 390px 移动端，0 控制台/页面报错、0 CSP 违规、0 非空内联 `style`、0 横向溢出，验证隐藏 CrossDesk、专户密钥清零及开/调/平/恢复闭环。
- 未验证项与范围声明：全部测试基于离线替身与隔离 SQLite 完成，未连接真实 OKX 主网账户、未实盘下单、未发真实飞书通知、未操作远端服务器；Windows 上不适用的 Linux 进程抽象套接字锁（`test/live-okx.test.ts`）、POSIX 目录 `fsync`（`test/service.test.ts`）与全量 `pnpm test` 交由主线 GitHub Actions Linux CI 门禁验证。
- 回滚版本：`v0.354.1`（`f109c9c8`，已核实为非草稿正式版且 8 个签名附件齐全；原开发基线为 `v0.354.0`）。若需回滚：先停止 `#/exdiv-arb/okx-koru` 自动调仓并确认无在途任务，按原 `clOrdId` 核清远端挂单与持仓，保留 `exdiv-okx-koru.sqlite` 与 `exdiv-okx-account.json` 审计留档，再切回 `v0.354.1` 产物（不影响主 CrossEx 数据库）。
