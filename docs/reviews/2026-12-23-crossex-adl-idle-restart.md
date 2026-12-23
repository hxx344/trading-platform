# CrossEx ADL 空闲授权重启复核

2026-12-23，R3。功能基线 `72ec3f87..5de8ba25`。范围包括 `src/crossex/{adl,service,types}.ts`、`web/src/crossex/{CrossExAccount.tsx,use-crossex.ts}`、`test/crossex-execution.test.ts`、`web/browser/crossex.test.mjs`、[模块文档](../crossex.md#adl-空闲授权重启复核2026-12-23r3)和模块索引。独立只读规划后按 Codex Security 检查交易边界，作者自审，另由两路隔离作者上下文的独立审查分别核对持仓与历史证据、服务时序与授权确认。

## 复现与边界

- 原版直接调用 `evaluateAdlRestart`、`applyAdlRestart`。空闲或已核清后即使只停 3 秒也撤权。进行中 `checking`、`pending` 在其他条件满足时允许 30,000 ms，30,001 ms 或第 3 次拒绝。
- 只有在新版开启确认中明确提交 `restoreIdle: true` 才取得空闲重启复核资格。旧客户端、已撤销、未开启和进行中的事件都不会通过该路径取得权限。以进行中的原事件为单位保留原有短重启限制、首单、整轮、绝对时限及恢复预算。
- 启动先持久化撤权，候选只留在内存。核对 UID、绑定、账户锁、凭据、唯一写者、L205、原任务、组合和计价，补查历史并间隔双读仓位。失败保留停用状态。停用或急停后，旧请求无法重新授权。空闲恢复本身不下单、不恢复开仓、不改变原任务。
- 逐项对比基线与候选的 23 个 `ADL_*` 风控和退避常量相同。正常恢复仍需新的有效 ADL 及原号、历史、持仓、盘口和临发检查才能只减。停机成交和迟到旧成交不得自动追单。

## 首审与增量复审

首审同因合并共两项 P1、四项 P2。修复提交 `5de8ba25..bf2aefdc`，新增 `src/crossex/ledger.ts` 的停用标记处理。复审仅限本次增量、直接调用路径和对应断言。

| 级别 | 问题与证据 | 处理与失败回放 |
| --- | --- | --- |
| P1 | 已结原号从历史消失，双读实仓一致仍恢复。新增用例先复现首查漏单时错误授权 | `verifyIdleAdl` 按每个查询窗口双向比对。首查丢失、复查丢失、空读和数量矛盾均停用 |
| P1 | 最后一次历史查询截至 95,300 ms，账户回包 95,500 ms。再重启时可能跳过中间 95,400 ms 的成交 | 初次确认和重启均保存实际历史截止时间，授权生效时间单列。两种场景均在第二次启动跨日补查，未授权且没有追加委托 |
| P2 | 本任务前的同合约 ADL 误挡恢复 | 使用与常规监测相同的任务创建时间、双腿范围。回放同时检查任务前成交与滑出查询窗口的已知原号 |
| P2 | 上次事件仍为 `review` 时重新开启后，重启静默停用 | 保留待核事件，显示本次授权不能跨重启和重启后停用原因。另核实保护打断 Maker 后，停止前的授权不跨越停止 |
| P2 | 超出常规 24 小时查询范围的停机成交只显示通用失败 | 对停机新成交、缺失或矛盾原号分别保存固定的人工核查提示，断言页面字段和通知，不透传上游错误 |
| P2 | 急停时 SQLite 写锁冲突，未及恢复就重启可能复用旧授权 | 手动停用和急停撤权失败时写入本次授权的独立停用标记。双连接 `BEGIN IMMEDIATE` 隔离回放覆盖两种情况。若账本与标记均不可写，仅能在当前进程阻断，须在重启前人工核查 |

第二轮复审确认上述六项修复，提出一项 P2。普通轮询在半天后漏掉已知原号仍推进历史起点，若接着停机超过一天，重启时可能不再覆盖该原号。回放先复现错误恢复，随后在 `bf2aefdc..bb978c90` 复用 `coversKnownAdl`，只有窗口内已知原号齐全才推进。用例覆盖齐全和缺失两种分支，断言重启时实际查询的起点、授权状态与委托数。

第三轮独立复核 `bf2aefdc..bb978c90`，确认历史补查范围、授权与账本代次及上述断言。P0、P1、P2 均已清零。增量复审复用主任务的实测结果，未重复计数。

## Windows 原生验证

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --cached --check` 通过。首次检查指出测试辅助函数超出 TS 编译目标且新增拒绝文本未覆盖，已改用普通 Promise 和既有拒绝文本，重跑通过。
- `node --test test/crossex-execution.test.ts test/crossex-auto-resume.test.ts test/crossex-client.test.ts test/crossex-r3-hardening.test.ts test/crossex-refusal-contract.test.ts web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs` 基线 305 项通过，首审修复后扩至 309 项通过。覆盖跨日、重复重启、上一事件已核清、停机及迟到成交、双读时效、同量换仓、锁和凭据变化、急停与停用、旧版请求、30 秒边界及第三次拒绝。
- `node --test --test-name-pattern=ADL test/crossex-ws.test.ts` 6 项通过。`node --test --test-name-pattern="CrossEx ADL" web/browser/crossex.test.mjs` 3 项通过，首审修复后均复跑通过。Playwright 使用替身检查 1280 和 390 宽度、用户确认、请求字段、复核中停用、结果提示及布局。
- 首审修复后另跑 `node --test --test-name-pattern="ADL 空闲|ADL 抢占空腿" test/crossex-execution.test.ts` 10 项通过。最后一次修改只影响历史检查与测试，重跑 `pnpm check`、`pnpm lint:ts`、差异检查和 `node --test --test-name-pattern=ADL test/crossex-execution.test.ts test/crossex-ws.test.ts test/crossex-client.test.ts` 39 项通过，复用其余已通过的回归与前端构建。
- 未连接真实交易所、账户或飞书，未重启服务器、未部署、未使用 WSL。真实网络恢复耗时与交易所历史保留范围未实测。全量、Linux 专项与签名校验由正式发布的主线 CI 及标签工作流验收。

## 回滚

`v0.360.0`（`72ec3f87`）为已核实八项附件的正式版。先停用自动只减，核清原号、残腿和双腿归属，再保留配置和账本回退。只增可选字段，无数据库结构变更。
