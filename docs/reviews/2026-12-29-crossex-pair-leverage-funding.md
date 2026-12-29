# CrossEx 配对杠杆与资金费

2026-12-29，R3。对应[配对杠杆与资金费](../crossex.md#当前配对两腿调至杠杆上限2026-12-29r3)。在独立工作树完成方案、实现、自审、隔离作者上下文的只读审查和两轮增量复核。交易执行另按 Codex Security 的固定差异评估核查。

## 审查范围

- 首审 `3a463b52..bf2f588a`，后端、页面与金额口径、交易安全三路。检查 `src/crossex/{pair-leverage,pair-leverage-command,service,portfolio,ledger,market}.ts`，`web/src/crossex/` 的委托入口、账户、配对杠杆、组合收益、表单、读写和计算，`web/src/styles.css`，对应接口、页面及浏览器测试、模块说明与索引。
- 增量复审 `bf2f588a..771c953b` 和 `771c953b..2b77657d`。仅审本轮改动、直接调用方与对应测试，含 `client.ts`、`types.ts`、`execution.ts` 的账户读取与核实。每轮由新审查者独立复核。未改路由、二次验证、账户绑定、凭据存储、订单执行或表结构。
- 对齐主线 `7bd89140` 后，功能、第一次和第二次修复提交分别为 `42ab865c`、`ffc4be51` 和 `740ae515`。对两边均有修改的 7 个文件核对基于共同基线的逐行变更，把配对杠杆面板保留在当前杠杆下方。其余文件与复审版本内容一致。再次检查合并后的页面和构建结果。

## 问题与处理

| 等级 | 触发及修复 | 验证 |
| --- | --- | --- |
| P0 | 等待规则期间换仓，先取规则再启动最后一次账户核对，首发与续发均适用 | `crossex-portfolio.test.ts` 两次取价窗口换仓，分别断言发出 0 次和 1 次 |
| P0 | 单组把截断列表当成空仓。首次修复拒绝截断，复审发现过滤未跟踪外仓，第二次修复对完整读取启用全合约解析。仅明确的其他组合份额可投影扣除 | 同文件采用真实客户端和替身响应，覆盖持仓、挂单分页反证，未跟踪合约、未知非零和无效数量，初读、腿间、自动和人工核实及恢复 |
| P0 | 展示周期表可能预热交易缓存。首轮隔离普通展示，复审补齐 KORU/EWY、除息与整点边界。按请求起点拒绝跨整点的迟到表 | `crossex-r3-hardening.test.ts` 固定时钟，展示和交易分开读取，4 小时切换为 1 小时，日净付 24 bp 超过 10 bp 阈值时拦截 |
| P1 | 人工结清后原号回执过期。新命令、原号结果和解除待核同事务更新，清理时保留两个编号 | `crossex-portfolio.test.ts` 人工结清、重启、原号直接重放与状态查询，另核对原有多组合命令裁剪用例 |
| P1 | 另一腿倍数可能在待核期改变。保存完整合约、目标和已执行动作，核实时按最新读数说明变化。复审补充待核中只说明派发前状态 | 同文件覆盖已跳过、已核实、轮询、自动与人工核实和重启，均不补发 |
| P1 | 混合 KORU 配对汇率跨档与规格撤销。前后端统一用完整配对和方向选档，等量传统组取较严估值，失效规格撤下标记估算 | `web/test/crossex-portfolio.test.mjs` 汇率 1.01 和 0.99、临界选档、撤销、恢复 |
| P1 | 费率来源跨期时仍给出单腿或合计预估。把周期数值校验和年化有效期分开，阻止失效后旧值重现 | `web/test/crossex-insights.test.mjs` 同一快照在周期表过期前、边界和过期后均保留累计，撤下跨期预估 |
| P2 | 明确拒绝丢失原因，确认中持仓变化缺页面覆盖，失效规格测试缺有效对照 | 保留固定安全原因和另一腿进度，浏览器确认框中改变持仓版本后零写入，规格正常与恢复均须生成有效确认 |

复审未遗留 P0、P1、P2。另核对登录和二次验证、只读边界、同 UID 写锁、凭据指纹、相同编号不同参数、跨组合冲突、首腿成功而次腿失败、急停和重启。人工结清恰遇账本裁剪的组合仅检查了事务代码，各操作分别有测试。

## 验收与回滚

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。第一轮修复运行 `node --test --test-concurrency=2`，含 `test/crossex-{client,portfolio,portfolio-account,portfolio-handoff,execution,refusal-contract,r3-hardening}.test.ts` 和 `web/test/crossex-{insights,form,portfolio,write}.test.mjs`，399 项通过。第二轮复跑受影响的 7 个文件，202 项通过，测试类型修正后单独复跑整点切换通过。
- 主线对齐后复跑表单、收益、组合、写入和拒绝契约 79 项。浏览器替身实走编号写路由，`web/browser/crossex-{portfolio,insights,venues,pairs,balance,orders,recovery}.test.mjs`，1280 和 390 两种宽度，30 项通过。确认、取消、刷新过期、两腿不同目标、累计净收付和净年化均有可见断言。各轮数目有重叠。
- 未启用 WSL、真实服务、交易账户、实盘写入和服务器更新。全量回归和 Linux 验收由正式发布 CI 执行。
- 回滚前停止发起操作，核清在途与杠杆待核状态，保留账本和配置。可退至已核实 9 个锁定附件的正式版 [v0.411.2](https://github.com/hxx344/trading-platform/releases/tag/v0.411.2)。回滚不会改变交易所已生效的杠杆。

## 首次发布门禁与测试补充

- `b1b556f9` 的 [v0.412.0 主线检查](https://github.com/hxx344/trading-platform/actions/runs/52506632296) 未通过。保留原标签，不作为回退版本。前三个失败分片的日志显示，WebSocket 替身把新增的公开周期查询记为未知请求，定价替身缺响应导致失败缓存提前重试。
- R1 自审仅补 `test/crossex-ws-fixture.ts`、`test/crossex-pricing.test.ts` 的 Binance 周期表响应与断言。保留未知请求、调用次数、发送时限和状态断言，另验证普通刷新只读一次周期表，强制刷新未复用展示数据。业务代码和前端产物不变。
- Windows 原生 `pnpm check` 通过。`node --test --test-concurrency=2` 运行定价、自动冲突、WS 撤单和 WS 对冲 4 个文件，263 项中 258 项首次通过。5 项时序敏感的对冲场景串行复跑通过 3 项，剩余 2 项改用独立临时目录串行复跑通过。全量以新发布提交的 Linux CI 为准。
- `8e16662a` 的[主线检查](https://github.com/hxx344/trading-platform/actions/runs/52508177356)中，先前报错的三个分片通过。等待第五分片期间，逐一检查独立替身，本地复现 `test/crossex-open-auto-recovery.test.ts` 的未知请求断言。该套件单独模拟交易所，未复用 WS 替身。R1 补充同一公开 GET 的固定响应，未放宽断言。修复前批间恢复场景因 `fundingInfo` 失败，修复后 `node --test --test-concurrency=1 test/crossex-open-auto-recovery.test.ts` 全部 4 项及 `pnpm check` 通过。保留 v0.412.1 标签，正式版使用后续经完整 CI 验证的新提交。
