# CrossEx 分批开仓无敞口异常自动恢复审查记录

2026-12-22，R3。基线为已发布正式版 `v0.352.2`（`f4056943`），实际提交范围 `f4056943..f68470b5`（功能基线 `5974d2bd`，首审修复 `f68470b5`）。先独立只读规划并写入[模块说明](../crossex.md)，再改 `src/crossex/{client,evidence,execution,generic-exec,ledger,maker-market,maker-state,open-retry,pair-pricing,pair,rpi,service,types}.ts` 与 `test/crossex-open-auto-recovery.test.ts`，同步更新[模块索引](../module-index.md)。无配置、数据库 schema、鉴权、前端页面或安装部署脚本变更。

## 现场证据与适用范围

现场截图显示运行中的 `KORU 分批开仓`（`Gate / Binance · 普通 Maker + 市价`，已配对 `2463 / 9000` 股、起仓 `1000` 股、已入账净敞口 `0` 股）暂停并提示：`GATE 委托推送字段、原号或成交证据校验失败，Gate 撤单复查时原单回报与已见证据不符或查询未确认，余单已核实，计划暂停`。根因为 Gate 私有 `usertrades` 先于非终态 WS/REST `order` 回报到达，使 `pendingFill` 先前推进，旧 `validateReport` 对非终态滞后回报按成交倒退拒绝，撤单收尾复查再次命中同一滞后活单后停机。此外，分批开仓在批间无害私有推送回声、批内零进展瞬时读失败及已结清批末市场波动/触价退避耗尽时也会把无仓位风险任务打进 `paused`。

本次自动恢复严格限定于**运行中**的等股分批开仓任务（`splitOpenPlan(plan)`：`action === 'open' && qty > slice && ratioMode === 'qty' && !dividendMandate`）。单批开仓（`qty === slice`）、名义金额比例配对（`ratioMode === 'notional'`）、平仓、除息指令（`dividendMandate`）、自动调仓与一键平衡均保持原行为；已处于 `paused` / `stopped` / `review` 的任务及服务重启恢复绝不自动唤醒。

## 准入与熔断边界

| 链路 | 允许有界自动恢复 | 必须暂停或转人工核查（`paused` / `review`） |
| --- | --- | --- |
| 跟踪与撤单期间滞后回报 | 仅 `splitOpenPlan` 的非终态（`!order.terminal`）回报：身份与原号一致、`filled <= pendingFill`、委托通道自身时间/成交单调且无均价冲突时，跳过新增记账与重复对冲；撤单收尾保持活跃态按既有预算继续等待终态 | 任何终态回报 `filled < pendingFill`、委托通道自身时间/成交倒挂或均价冲突（持久化 `pendingOrderRegressed`）、原号/合约/方向/只减属性不符、撤单预算耗尽仍未见权威足量终态 |
| 批间私有推送与重试计数 | 同身份同量同杠杆 `position` 回声、命中 `settledMakerGroup` 的已结清 `order` 重复终态、单一 `USDT`（附属币为零且无维持保证金额外占用）估值微调并单调收紧 `idleAvailable`（跨同绑定 WS 重连继承，批前与批后按 6 秒窗口收紧可用额）；任一批有实际配对推进（`delta > 0`）后重置 `openRetry` 计数 | 多币种或负债账户估值变动、维持保证金突增、可用保证金跌破下一批最低所需、非任务仓位变动、未知原号委托推送、账户 UID 或绑定变化 |
| 批内零进展读错与单次查单抖动 | 仅本批尚未发出新原号、无未决对冲且 `done === lastVerifiedDone` 时，纯瞬时空闲核仓读错转有界恢复（同进度最多 8 次），经 `prepareSyntheticIdleRecovery` 延后至连接、风控与排队全部通过后再提交 `verified` 与 `pushChecks`，并强制携带 `accountCheck` 屏障至下一批重验 `recheckMakerGroup` 与全量账户；跟踪循环容忍连续 1 次查单超时/404 | 部分成功读取已暴露 `assetIssue` 或 `partialReadRisk`（立即置 `idleReadBlocked` 熔断）、连续第 2 次查单失败、已有在途原号或本批进度已变化、同进度连续恢复满 8 次 |
| 批末已结清市场异常 | 仅原号已权威终态结清、本批成交已完整入账并完成对冲、无残腿与未决证据时，`Post-Only` 连续退避耗尽、发单前市价点差/波动超限、连续触价冷却耗尽转 `openRetry` 退避续跑（同进度最多 8 次） | 撤单未核清、存在未对冲成交或残腿、对冲失败、风控额度不足、同进度连续重试满 8 次 |

## 固定差异独立审查

按 `docs/code-review.md` 执行 R3 隔离上下文审查：首审使用高深度档独立只读审查功能基线 `f4056943..5974d2bd`；修复后使用增量只读复审员核查 `5974d2bd..f68470b5`、直接调用方及失败路径断言。

| 审查轮次与区间 | 检出问题 | 修复与回归验证 |
| --- | --- | --- |
| 首审 `f4056943..5974d2bd`（只读子代理 `657c5c26`） | `P1-1` `merge()` 未单独跟踪委托通道时间/成交单调性与均价一致性，真实委托通道倒挂可能被 `usertrades` 高水位掩盖；`P3-2` 倒挂状态需跨重启持久化 | `f68470b5` 在 `PendingEvidence` 新增 `pendingOrderUpdate` / `pendingOrderFill` / `pendingOrderAvg` / `pendingOrderRegressed`，经 `withOrderAvgs` 识别倒挂与均价冲突后永久禁用滞后放宽并拒绝活单，同时保留权威足量终态 `reconcile` 结清契约 |
| 同上 | `P1-2` 单一 `USDT` 估值推送收紧的 `idleAvailable` 在 `RPI`/`OKX` WS 重连时未继承，且批前未消费该收紧值；`P2-1` 未拦截维持保证金突增 | `f68470b5` 在 `service.ts` 将 `sameBindingLink.idleAvailable` 继承与 `usesKoruOpenRecovery` 解耦，在 `execution.ts` 批前与批后统一按时效窗口收紧可用额，并在 `maker-state.ts` 纳入 `equity - maintenanceMargin` 及 `mmExtra > 0` 失败闭合 |
| 同上 | `P1-3` 空闲核仓瞬时读错未拦截部分成功读取中的 `partialReadRisk`，`recheckMakerGroup` 未通过时未向下一批强制传递 `accountCheck` 屏障，且提前恢复了 `link.verified` | `f68470b5` 新增 `idleReadBlocked` 熔断、向 `advanceOrWaitOpen` 传递 `!idleGroupChecked` 屏障，并改为 `prepareSyntheticIdleRecovery` 分阶段延后至排队成功后提交（失败或满 8 次经 `abortIdleRecovery` 安全落账暂停） |
| 同上 | `P2-2` 滞后非终态放宽谓词未严格收口至 `splitOpenPlan`；`P2-3` 缺少上述失败路径回归；`P3-1` `rpi.ts` 撤单收尾滞后活单可能覆盖已确认 `verified` 引用 | `f68470b5` 将三处谓词统一收口至 `splitOpenPlan(plan)`（`generic-exec.ts` 保留 `!!korea` 原语义），固定 `if (!verified) verified = o`，并在 `test/crossex-open-auto-recovery.test.ts` 补齐 6 组失败路径与单批边界回归 |
| 增量复审 `5974d2bd..f68470b5`（只读子代理 `28b0a863`） | 逐项核验 `P1-1..3`、`P2-1..3`、`P3-1..2` 闭环清单、共享契约调用方与失败路径测试 | 全部问题已闭环，新增问题 `P0 = 0`、`P1 = 0`、`P2 = 0`（仅 1 项保守 fail-closed 的非阻塞 `P3` 附注），满足 R3 合入门槛 |

## 验证与回滚

- Windows 原生已运行并通过：
  - `pnpm check`（通过）
  - `pnpm lint:ts`（0 违规）
  - `pnpm build:web`（通过）
  - `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot test/crossex-open-auto-recovery.test.ts`（正向恢复 + 失败路径阻断回归全部通过）
  - `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot test/crossex-client.test.ts test/crossex-multi-pair.test.ts test/crossex-r3-hardening.test.ts`（全部通过）
  - `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot test/crossex-execution.test.ts`（全部通过）
  - `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot test/crossex-rpi.test.ts`（全部通过）
  - `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot --test-name-pattern="全户|跨所|多币|逐币|空闲核仓|批间完整资产|ADL|重连" test/crossex-ws.test.ts`（全部通过）
- 未在本地运行：全量 `pnpm test`、Linux 安装与 systemd 验收（遵守本机禁止 WSL 与实盘探针规则，由正式发布 SHA 的主线 `ci.yml` 与 `release.yml` 把关并核验签名附件）。
- 回滚版本：已核实正式版 [v0.352.2](https://github.com/hxx344/trading-platform/releases/tag/v0.352.2)。回滚前先暂停运行中的开仓任务，核对双腿实仓、挂单与账本无未决敞口；`PendingEvidence.pendingOrderRegressed` 为可选布尔字段，回滚后旧版本读取账本完全兼容。
