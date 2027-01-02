# CrossEx 只减争议隔离与未记账对冲复核

2027-01-02，R3。基线 `12a86429`，首审 `6d2535d1`，增量 `641efddc`、`247aef5d`、`089fc667`。详见[组合隔离](../crossex.md#独立合约的只减争议隔离与未入账对冲复核2027-01-02r3)、[原号与补差](../crossex-repair.md#只减平仓市价对冲待核2027-01-02r3)和[只读诊断](../mcp.md#只减对冲待核诊断2027-01-02r3)。

## 影响与复现

旧版 `ownership` 先因同户任一委托冲突拒绝分仓，未区分是否共用合约。替身中 MAGMA 首腿已记、普通 Maker 的只减市价对冲 5 枚仍在途，导致合约完全不同的 PEPE 也取不到分组账户。修复前 `CX-CLOSE-ISOLATE` 返回组合委托冲突。修复后冲突组原号、账本及任务状态不变，独立组可经正常检查手动恢复。已暂停任务没有被自动启动。

同毫秒的模拟逐笔为 2、2、1，两笔 2 同价，原号有 2 枚的独立分段均价和金额。旧算法无法唯一确定分段里的成交编号，原额与逐笔总额相符仍停发。新算法只对可互换的整笔核算分段金额，其他分段与终额仍须逐项核准。本次只读 MCP 仅见未记账状态、成交下限和片段数量，未取得真实旧单全部逐笔价量。此用例验证可复现的误报，不能据此认定该实盘原号符合补记条件。

- `src/crossex/` 中 `portfolio-account`、`portfolio`、`batch-rules`、`service-access`、`service-views` 核对本次查看的合约、同户绑定、停发批次与仓量范围。保护同号、挂单、共享腿、全户保证金、风险限额和账户写锁。
- `fill-progress`、`evidence-facts`、`evidence-merge` 核算分段与反证。`pepe-review`、`batch-terminal`、`ledger`、`service-command`、`service`、`types` 将预演与正式入账分开。人工确认绑定版本和原号，间隔至少三秒重查两腿原单、规则、完整分页逐笔和原仓身份，提交时仍须账户无挂单。仅补记未入账原对冲，已记首腿、审计、停发和撤权同事务处理。保留残余仓位和历史争议，重复请求不产生新成交。
- `src/read-projections.ts` 和选定组只读快照按白名单保留核算诊断，排除账户及原号标识。`web/src/crossex/` 的 `CrossExProgressPanel`、`crossex-display`、`task-commands` 提供原号确认和变更拦截。

## 独立审查与修复

**发布后补记**　`v0.439.6` 的按组只读诊断暴露了一条遗漏的 P1 路径。实际分段为前一毫秒两笔异价共 4 枚，均价截到四位，旧核验会写入硬冲突，复核入口随之消失。原模拟用例只覆盖同价分笔互换。后续用 `CX-MAGMA-SEGMENT` 验证旧拒绝落盘后的升级与保仓停止，见[分段复核回放](2027-01-02-crossex-segment-precision.md)。

首审在两个独立只读上下文分别核对分仓及分段、人工复核及事务边界。按 Codex Security 的固定差异评估检查 `12a86429..6d2535d1` 和直接调用。以下 P0/P1 在修复前均用 Windows 替身复现，增量针对 `6d2535d1..641efddc`。

| 等级和编号 | 失败条件及修复 | 回归 |
| --- | --- | --- |
| P0 CX-CLOSE-RETRY | 查单见到新的 4 枚分段后断流，重启预演把新分段覆盖。改为把未记账的新回报并回待核原号，已记首腿沿用原反证表。 | 错额重试仍拒绝，同额重试可核验，旧 2 枚与新 4 枚均在。 |
| P0 CX-CLOSE-FENCE | 看到改价时账本拒写，原先只拒绝本次请求。未记账原单使用既有未落盘保护及重启标记。 | SQLite 故障注入使反证事务失败。恢复写入和重启后，干净回报都不能消除否决。 |
| P1 CX-CLOSE-ECHO | 第二轮补费用或同额精确均价时，整单对象不相同会永久误锁。每轮单独核实量价额与身份，另比对逐笔、时间和已知费用。 | 第二轮补手续费或提高同额均价精度均可通过，改价改额仍拒绝。 |
| P1 CX-CLOSE-VIEW | 主组空闲时，首次读未建账组合缺选择或借用并行预览。把查看配对传到本次账户读取，按配对合并请求。 | 并行查看共享与独立组合，只有独立组能分仓，读历史时结论相同。 |
| P1 CX-CLOSE-SOURCE | 仅凭别组分段金额可通过等价判断。现在须有本组同一受理号的独立量价额证明。 | 别组、缺号、缺时间、旧证据缺失或异号均不能授权。 |
| P2 步长及旧单 | 只检查非空步长时无效值也可通过。改为核有效步长，补未记账旧单的缺步长精度正反例。 | `CX-CLOSE-PROGRESS` 与 `CX-CLOSE-LEGACY` 覆盖零、非法步长、真实可复现精度差及单纯争议位。 |

首轮增量的只读复核确认表中未记账、分仓和可选字段的修复与断言有效。在已记账后收到的分段上另发现 P1 `CX-CLOSE-LATE` 和同根因 `CX-CLOSE-SOURCE` 的另一条调用路径。原有逐笔先到时，本组分段证明生成过晚，会先判定缺证。别组分段先到时又可能错误生成本组证明。两条路径均通过替身复现。

`src/crossex/evidence.ts` 在别组分段送交核算前去掉证明资格。`src/crossex/evidence-facts.ts` 将当条原号能独立证明的分段带入同一次核算。`CX-CLOSE-LATE` 在实际批次完成后模拟本组、别组各两种顺序。本组保留原有核仓及恢复检查，别组缺证保持争议。四种情况下均仅有原来的两次模拟发单。

第二次独立复审只核对 `641efddc..247aef5d` 和直接调用。上述四种用例的结论成立，另有 P1 `CX-CLOSE-SOURCE` 未完全解决。模拟别组先报、本组再报同值、三笔逐笔后到，未记账和已记账原单均会把证明和金额一同去重。第三轮后暂停原做法，经独立只读规划重新确定证明规则。金额去重只负责保留已知值，分段证明则必须从一条本组已核原号的完整回报独立取得。

`247aef5d..089fc667` 在 `evidence-facts.ts`、`evidence-merge.ts` 共用单行判断。本组有同额回报时可补来源，不覆盖错额、异号、硬冲突或恢复权限。新增 `CX-CLOSE-MIXED` 覆盖同批、拆次、字段缺失、错误累计额、重放、已有争议，`CX-CLOSE-LATE` 增加两种混合顺序。同样的两项断言加载上版两个模块均失败，修复后通过。

最终独立复核只检查 `247aef5d..089fc667` 的数值与来源判断、直接调用方和回归断言。确认同值完整回报可补来源，别组只提供反证，已有待核和撤权不变，六种顺序的发单次数均未增加。P0、P1 和 P2 未决项均为零。

## 实际验证

Windows 原生，隔离的 SQLite、模拟私有流及交易所响应。完成 `pnpm quality:plan --risk R3`，首审及第一轮修复分别运行 `pnpm quality:test --risk R3`（每次 16 个文件）。扩大回归包含执行、恢复、归属、MCP 与令牌投影。增量 8 个相关测试文件 400 项通过。已记账路径修复后再验六个文件 128 项通过。混合时序修复后同一组六个文件 129 项通过，修正一处测试字面量类型后再验两项混合顺序。四次功能提交均完成 `pnpm check`、`pnpm lint:ts` 和差异检查。不同轮次的用例有重叠。

- `test/crossex-notice.test.ts` 覆盖独立与共享合约、原号重复、超量、非只减、仍在运行、缺页和争议挂单。独立组只能在模拟人工确认后进入运行，另一组未被记账。
- `test/crossex-fill-precision.test.ts` 与 `test/crossex-generic-recovery-speed.test.ts` 覆盖分段互换、同量异价、分段金额矛盾、原号失查、缺笔、换成交号、同量换仓、原仓不符、复核中并发改价、写失败、重启和命令重放。执行表补记一笔，含首腿的两笔保留复核记录，模拟发单次数不增加、无撤单请求。复用未改动的 `crossex-precision-maker`、`crossex-evidence-facts`、`crossex-portfolio-account`、`crossex-portfolio` 及 `crossex-auto-resume` 的相关场景。
- `pnpm build:web` 通过。Playwright 使用构建产物和替身页面，`web/browser/crossex-review-stop.test.mjs` 的两项覆盖 1280 / 390 宽度，核对原号、数量、确认、取消和状态变化拒绝提交。另在配对、组合、切组、确认、委托、风险等页面通过 48 项，ADL、平衡和历史通过 14 项。增量未修改前端，复用构建和浏览器结果。

## 未运行与回退

未运行真实交易所接口、交易命令、探针、服务器部署或 WSL。仅按请求用已配置的只读 MCP 核对平台账本投影。Linux 全量、安装、巡检和发布签名由候选及正式工作流验收。无数据库结构迁移。回退前停止派单并撤销授权，按原号复核原单、当前实仓和剩余敞口，备份最新账本后退至 [v0.439.5](https://github.com/hxx344/trading-platform/releases/tag/v0.439.5)，已核实成交不得被旧备份覆盖。已确认该版为不可变正式版，九份附件齐全。

~~~quality
{"reviewed":"089fc667e794173d6322acad72e4242ace8c5149","findings":[{"id":"CX-CLOSE-RETRY","severity":"P0","cause":"pending-review-progress-overwrite","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-CLOSE-RETRY 原号复核断流后新分段与既有分段都保留，重启不可绕过错额"},{"id":"CX-CLOSE-FENCE","severity":"P0","cause":"pending-review-evidence-write-failure","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-CLOSE-FENCE 复核见改价却无法落盘时拒绝重试，重启后仍保留原号与否决"},{"id":"CX-CLOSE-ECHO","severity":"P1","cause":"optional-fill-metadata-as-conflict","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-CLOSE-ECHO 第二轮补全手续费或提供同额精确均价不构成改价反证"},{"id":"CX-CLOSE-VIEW","severity":"P1","cause":"unbound-portfolio-view-selection","file":"test/crossex-notice.test.ts","title":"CX-CLOSE-VIEW 主组空闲时并行首次查看按本次请求的合约判断，不能借用另一组的选择"},{"id":"CX-CLOSE-SOURCE","severity":"P1","cause":"unverified-segment-amount-source","file":"test/crossex-fill-precision.test.ts","title":"CX-CLOSE-SOURCE 别组、缺原号或缺时间的分段金额只能否决，不能证明同价分笔可互换"},{"id":"CX-CLOSE-LATE","severity":"P1","cause":"settled-fill-progress-proof-order","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-CLOSE-LATE 已记账后本组分段与逐笔先后次序不影响核额，别组只能否决"}]}
~~~
