# CrossEx PEPE 带仓停止的 MCP 本地诊断

2027-01-02，R3。范围 `0b9e08ef..230c6d2d`，含 `src/crossex/{client,ledger,pepe-review,portfolio,service-command,service,stop-trace,types}.ts`、`src/read-projections.ts`、`tools/mcp/readonly.ts`、`test/crossex-generic-recovery-speed.test.ts`、`test/mcp-readonly.test.ts` 和模块文档。行为和回滚步骤见 [MCP](../mcp.md#crossex-带仓停止诊断2027-01-02r3) 及 [CrossEx](../crossex.md#pepe-带仓停止的本地诊断2027-01-02r3)。回滚目标为已签名的 `v0.437.4`，保留原账本和可忽略的附表。

## 审查范围与证据

- 两路独立只读首审分别核对执行与证据、只读接口与脱敏。首审区间 `85614dfa..4de7e09a`，同步原生跨所 Bitget 主线后为 `0b9e08ef..9b1e9f5e`。用 `git range-diff` 核对功能差异一致，只有模块索引一行调整到同类条目旁。
- 按固定提交检查权限与交易边界。Codex Security 的差异扫描入口未识别本地 Git 工作树，未生成扫描报告。用本地补丁风险审查和独立复核补充证据。`git diff --binary --full-index 0b9e08ef..230c6d2d` 的 SHA-256 为 `534175bd59ca495f371c1a69844f41e13727b2dd44e85ae07b63544b1ab523d3`。
- `module_state` 沿用 `portfolio` 的只读 GET。指定组合才读取原绑定、任务和批次的执行记录。未选组、选错组、身份不符不返回诊断。分腿投影只复制固定字段，校验十进制、计数和原因枚举，至多展示八条去标识的样本。缺金额不能从片段补证，缺失败记录不推断原因。
- 原号反证先于分页检查。两轮核单、实仓身份、并发读取收尾、同 UID 锁、写者和受理事务保留原条件。诊断只在明确复核已通过本地准入、命令拒绝已记录且仍为同一批次后写入。每组保留一条。写入中断可保留较早的诊断，按 `at` 辨认。附表不影响请求重放、账本版本或交易决定。

## 复核记录

首审未发现 P0、P1。五项 P2 在 `227a6c77` 补齐。

| 发现 | 处理和回归 |
| --- | --- |
| 未覆盖旧库打开后首次读取 | `CX-PEPE-STOP-MCP` 在刷新前查到 37,674 份片段，断言零新增请求、无附表、版本不变，再验证补齐后 50,000 份的合计。 |
| 原始反证先触发时换户和改额原因太宽 | `observe` 和 `stopEvidence` 在原拒绝点分类。用 `CX-PEPE-STOP-GUARD` 的换户和首腿改额分支核实。 |
| 动态工具列表覆盖提示 | `describeTool` 按令牌范围展示。MCP 组合测试分别验证 portfolio 和 public，清单字节预算照旧。 |
| 缺累计额的旧原单整段被忽略 | 只读的 `sameLocalFill` 可识别双方同时缺额。 `CX-PEPE-STOP-MCP-LEGACY` 同时验证单端缺额、错组和人工复核资格。 |
| 同页反证挡住了分页总数 | 先读取可用的分页计数，再照常处理原始证据。`CX-PEPE-STOP-GUARD` 核对同页反证优先，保留 1 行和声明总数 5。 |

独立增量复核 `9b1e9f5e..227a6c77` 确认上述五项闭环，新增一项 P2。同号满成原单返回零额或非法金额时，`null` 被当成字段缺省，误报为普通原单不符。用 `CX-PEPE-STOP-GUARD` 复现后在 `230c6d2d` 区分显式坏值与缺省，核对原号、拒绝交接、争议留存及重启后不再放行。

独立增量复审 `227a6c77..230c6d2d` 确认金额分类已闭环，未余 P0、P1 或 P2。逐笔、异号判断和拒绝路径保持原行为。

## 验收

- Windows 原生 `pnpm quality:plan --risk R3`、`pnpm check`、`pnpm quality:test --risk R3`、`pnpm build:web` 和差异检查。定向集涵盖 16 个文件，第二轮 584 项通过。MCP、只读令牌和架构 86 项通过，完整工具清单 13,384 字节，低于 14,500 字节上限。
- 最后一处金额分类变化后重跑 `pnpm check` 和 `node --test --test-name-pattern="CX-PEPE-(TENTH|STOP|ECHO)" test/crossex-generic-recovery-speed.test.ts`，9 项通过。无页面变更，复用构建和未受影响的测试结果。全量 Linux、浏览器与安装检查按固定候选 CI 验收。
- 只使用隔离数据和模拟交易所。无 SSH、实盘核验、部署或真实操作。旧版通用拒绝无法还原为某一条具体的交易所响应。

~~~quality
{"reviewed":"230c6d2dcf11acdac71b09e3fb36d5c6b55206bb","findings":[]}
~~~
