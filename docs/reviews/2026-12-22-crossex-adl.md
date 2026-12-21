# CrossEx ADL 监测和对侧只减

2026-12-22，R3。自审和隔离作者上下文的只读首审覆盖 `51de2c61..68b67be4`，执行与账户、页面和配置分别核查。两轮由新审查者分别复核 `68b67be4..2a26d175`、`2a26d175..26c0c646`，仅检查增量、直接调用方和对应测试。

范围包括 `src/crossex/{adl,client,ledger,rebalance,service,types}.ts`、`web/src/crossex/{CrossExAccount.tsx,crossex-form.ts,crossex.css,use-crossex.ts}`、`test/crossex-{client,execution,ws}.test.ts`、`web/browser/crossex.test.mjs`、[模块说明](../crossex.md)和[索引](../module-index.md)。回滚前停用保护和任务，核清保护单、在途原单、残腿和账本归属，保留配置与数据库，退回已确认有正式附件的 `v0.351.11`。无表结构迁移。

## 资金和权限边界

- 逐腿排名仅提示。核查专户 UID、完整合约、方向、ADL 标记、原号终态、累计量和来源时间。历史缺页、身份变化、冲突或未决不得触发保护单。双读仓位、空挂单和中间历史检查均通过后，按步长向下取整并限制在实际缺口和本次减量内。对手一档 10 bp 内深度不足则转人工。
- 核对 `module.ts`、`security/step-up.ts`、`service.ts` 和 `service/l205-wiring.ts`。沿用登录、编号写、加强验证、同 UID 锁、唯一写者与平仓归属检查。保护授权限当前账户、任务、组合、计价方式及持仓。发单前一次落盘事件归属和只减 IOC 原号，保留原有查撤和未决核对路径。回执丢失、部分成交、重启均不自动重发。
- 固定 Gate 客户端签名路径。检查只读投影、页面和通知不传递原始私有报文或凭据。Codex Security 自动差异审查在主工作树和独立工作树都未能解析 Git HEAD，未生成报告。按相同范围执行本地代码审查、独立复核和替身验证。

## 首审和增量修复

以下 E 指 `test/crossex-execution.test.ts`，W 指 `test/crossex-ws.test.ts`。行号对应各轮结束时的提交。

| 级别 | 首审问题 | `2a26d175` 修复和回放 |
| --- | --- | --- |
| P0 | ADL 到达后同批迟建客户端可继续开仓 | `service.ts` 固定批次中断代次，拦住即时对冲，仍允许原号查撤。E4967、W6646 |
| P0 | 第二笔或同号成交变化可被旧历史覆盖，先到的推送可能遗漏 | `client.ts` 和 `adl.ts` 核实推送并记录反证，首笔入账前就覆盖批次双腿。E4906、E4945、W6576、W6609 |
| P0 | 指数和标记价切换可沿用原授权 | `service.ts` 和 `adl.ts` 绑定计价口径，变更撤权，页面确认展示口径。E4986 |
| P0 | 事件后迟到的普通调仓确认恢复追加 | `service.ts` 检查账户、组合和账本版本。E4838 |
| P1 | 允许旧的持仓更新时间 | `adl.ts` 按腿比对授权、两次核实及成交后时间。E4906 |
| P1 | ADL 旧回执覆盖新状态 | `use-crossex.ts` 令提示随账本版本失效。浏览器 ADL 用例中断已开启的保护 |
| P2 | 私有流、全平显式零仓覆盖不足 | 新增签名历史、原号、重放和全平核实。W6576、W6609、E5019 |
| P2 | 启用核仓期间监测变为不可用 | `service.ts` 在核仓后重验监测时效。E4945 |

增量复审发现下列 3 个问题，先在 `2a26d175` 加断言复现，再在 `26c0c646` 验证修复。

- P0。暂停时首腿已成交，ADL 历史缺页仍可让即时对冲发出第 4 单。`adl.ts` 的异常证据中断不再依赖任务运行状态。E4988 断言只发 3 单。
- P1。第一次核仓滞后时，后续读取可能接受对侧时间倒退并发出第 3 单。`adl.ts` 保留已核实两腿的时间下界。E4906 的 `lag-regression` 保持 2 单，正常滞后仍能补读。
- P1。ADL 停用普通自动调仓后仍显示开启成功。`use-crossex.ts` 对所有调仓配置回执按账本版本失效。浏览器 ADL 用例验证开关和旧提示均更新。

第三轮只读复审逐项核对中断代次、跨次时间下界、回执显示及失败断言。上述问题均已闭环，未发现新增 P0、P1 或 P2。

## 检查

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。
- 最终 `node --test --test-name-pattern=ADL test/crossex-execution.test.ts test/crossex-client.test.ts test/crossex-ws.test.ts` 14 项通过。含原号丢失、重复事件、身份变化、急停、重启、双侧异常、过期盘口、估值与深度、显式零仓。
- `node --test web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs` 48 项通过。构建后 `node --test --test-name-pattern="ADL|自动调仓规则折叠态" web/browser/crossex.test.mjs` 2 项通过，覆盖 1280 和 390 宽度、授权、撤销、配置漂移与旧回执。
- 前序客户端、执行和私有流回归 571 项，双腿、R3 加固与 RPI 回归 144 项，首轮修复期间客户端、执行、双腿及 R3 加固 206 项通过。范围有重叠，未变路径复用，增量重验受影响用例。
- 未接实盘专户、未发真实委托或通知，真实回报字段和全平后是否返回带时间的零仓仍待实盘授权核实。未用 WSL，未运行服务器入口或部署。全量测试、Linux 与签名由正式推送后的主线 CI 及发布工作流验收。
