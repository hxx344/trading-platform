# CrossEx KORU 实盘解析、写边界修复与性能/交互优化

2026-12-17，R3。行为、写入限制、性能改动与回滚步骤见 [CrossEx 模块文档](../crossex.md)。回滚至 `v0.304.0`（或 `v0.303.1` / `v0.302.1`）前，须先停止活动任务并核清在途委托与未决杠杆；保留现有加密连接与执行账本，WAL 模式与追加索引向前向后兼容，版本回退不会撤销交易所已成交委托或已生效杠杆倍数。

## 范围与审查

- **代码范围**：`36bf84c5..dc18368f`（基于 `v0.304.0` 变基合入，共 22 个文件），覆盖 `src/crossex/{client,evidence,execution,ledger,market,module,pricing,service,types}.ts`、`src/service/rollback-rules.ts`、`web/src/{CrossExAccount.tsx,CrossExPage.tsx,crossex-form.ts,use-crossex.ts}`、`docs/crossex.md` 及 6 组后端/表单/回滚/浏览器测试。
- **首轮双路独立高深度 R3 审查**：在变基前基线 `0b7e3bfe..237a3493` 上由两名上下文隔离的只读高深度审查者分别按 D1–D7 核查后端执行与前端页面，检出 **P0 = 0、P1 = 2、P2 = 8**。
- **二轮增量复审**：针对 2 项 P1 与 8 项 P2 完成修复（变基前提交 `03b3df48`），由独立只读复审者核验 `237a3493..03b3df48` 及直接调用方与失败路径断言，确认 **P0 = 0、P1 = 0、P2 = 0**。
- **v0.304.0 变基交集复核**：主线前进至 `v0.304.0`（`36bf84c5`，带仓逐腿调整杠杆）后完成变基整合（`dc18368f`），另派独立只读增量复核者核查 9 个交集源码与测试文件（含 `positionMaxLeverage` 空值、`leverageCheck(Market | Quote)`、`readQuote` 单腿取价、`rejectAccepted`、`commanding` 优先级、`nextDelay` 未决杠杆门控、`banner.untilRevisionChanges` 与 `retained`/`History` 边界），结论 **P0 = 0、P1 = 0、P2 = 0**，满足 R3 合并门槛。

## 主要修复与审查闭环

1. **实盘解析与冲突证据（client / evidence / execution）**：区分可选字段空串/`null`（`absent()`）与非法取值，避免 Gate 实盘 `""`/`null` 误报 `parseOrder`/`parseAccount`/`positionMaxLeverage` 异常；按参数冲突（`paramConflict`）与编号冲突（`idConflict`）拆分同号复查证据，`POST` 迟到冲突 `order_id` 持久化 `{ conflict: true }`，防止把真实成交或错配同号误判为未发出；`candidateAccount` 用 `finally` 保证 `openOrdersDone` 状态一致；历史接口增加 4000 ms 有界超时。
2. **调倍同号幂等与在途可见性（P1-1 闭环，service / ledger）**：首审指出 `leverage` 提前写 `accepted`、遇 `OrderRejected` 改写 `rejected` 时，在途期间若无优先守卫可能被并发状态查询看到非单调翻转。修复后在 `status()`/`seal()`/`command()` 均优先检查 `commanding?.requestId === requestId`，未结束前返回在途状态；确定被拒时通过 `book.rejectAccepted(...)` 在单事务内清除未决杠杆、写入提示并更新命令记录，未知异常继续保留未决杠杆与原受理回执。
3. **按需加载历史与折叠态失败提示（P1-2 闭环，service / web）**：首审指出 `historyLoaded` 误按请求意图而非真实成功赋值，且历史接口失败或未加载时折叠摘要仍显示 `委托 0 · 成交 0` 并隐藏挂单数。修复后仅在历史查询成功时置 `historyLoaded = true`，失败透传 `historyError`；折叠摘要区分「未加载」「加载失败」并始终保留当前挂单数。
4. **行情时效、对冲延迟与轮询调度（market / pricing / execution / service）**：采用 HTTP `Date + 999` 与 `Age` 扣减校正上游时钟并用请求起点 `start - ageMs` 上界封顶（P2-1）；缓存 TTL 与来源时刻 `res.at` 解耦；对冲腿与逐腿调倍改用单腿 `readQuote(venue, { fresh: true, capacity: false, funding: false })` 与 `checkHedge`/`leverageCheck(Market | Quote)`，省去无关合约/资金费/对腿请求；`waitOwned` 补齐成交后仓位回读滞后重试；`service` 增加按需 `history=0|1`（`inBatch || pending || review` 时强制读历史）、`inflightStates` 单飞合并、`wake()` 事件唤醒与动态休眠（仅在 `leverage && !active(book.state)` 时纳入未决杠杆定时器）。
5. **SQLite 惰性建库与写边界（ledger / service）**：只读路径不再提前落盘创建空账本且补齐 `closed` 守卫；启用 `WAL + synchronous=FULL + busy_timeout=0`、预编译语句、`idx_executions_jobId` 与事务异常显式 `ROLLBACK`；`saveEvidence` 失败时触发 `onBlock -> wake()`（P2-2）；`pruneCmds` 改用 `ORDER BY rowid DESC` 防墙钟回拨误剪并保留最近拒绝记录（P2-3）；`verifyReconcile` 收敛为单事务并在恢复后清理 `.hold` 文件；解绑与换钥失败路径与 `reads.begin()` 密钥代次失效全部补齐。
6. **前端交互与状态边界（web）**：拆分 1Hz 倒计时 `evaluatePricing` 与静态重算 `computePricing`；`switchingShort` 与 `loadingHistory` 独立计数，切换历史折叠保留 30 秒内预览（P2-4）；异常/离线/停用响应立即清空 `retained` 且不压制超过 12 秒陈旧横幅（P2-5）；杠杆输入框在 `vm.busy` 期间禁用并仅在提交成功且草稿未改时清空（P2-6）；`CredentialsForm` 与后端 ASCII 可见字符校验对齐；补齐后端与浏览器失败路径回归测试（P2-7/8）。
7. **回滚预览与文档对齐**：`src/service/rollback-rules.ts` 覆盖至 `v0.304.0`，与 `test/rollback-preview.test.ts` 及 `docs/crossex.md` 一致。

## 本地安全核查

核对 `36bf84c5..dc18368f` 涉及的鉴权、凭据与资金执行边界：`module.ts` 维持登录态与带号写入校验，只读与历史接口均在登录校验之后；`service.ts` `reason()` 仅透传白名单中文业务提示，不向页面或日志泄露密钥、签名与原始内部错误；`reads.begin()` 在凭据绑定/轮换/解绑时递增代次拦截迟到旧读取；`history=0` 仅跳过未展开时的历史委托/成交展示，在 `inBatch || pending || review` 恢复或执行边界始终强制读取完整历史证据；本地写边界、执行租约、同 UID 锁与单腿只减兜底均未被放宽。未发现引入的可报告安全问题。

## 验收

- **Windows 原生检查（全部针对变基后工作树 / `dc18368f` 实际执行）**：
  - `pnpm check` 通过。
  - `pnpm build:web` 通过。
  - 8 组定向单测全部通过：`node --test test/crossex-client.test.ts test/crossex-pricing.test.ts test/crossex-execution.test.ts test/crossex-setup.test.ts test/rollback-preview.test.ts web/test/crossex-form.test.mjs test/module-switch.test.ts web/test/rollback-preview-form.test.mjs`。
  - 浏览器端到端验收通过：`node --test web/browser/crossex.test.mjs` 4/4 通过，覆盖 1280×800 与 390×844 视口下的开平/恢复/残腿/陈旧保护、带仓逐腿调倍、连接换版与未决杠杆核实、历史失败与未加载态、展开保预览、确认窗过期及切腿 500/403/401 清空快照。
- **未运行**：
  - 未连接真实 Gate CrossEx 实盘账户、未发送真实委托或调倍、未向生产服务器部署。
  - 涉及 POSIX 符号链接与完整 Linux 环境行为的测试（如 Windows 上非管理员触发 `EPERM` 的 `test/web.test.ts` 与全套 Linux 回归）由分支 CI 与主线 CI 在 Ubuntu runner 上验证。
