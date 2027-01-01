# PEPE 带仓停止与中间进度复核

2027-01-02，R3。实际范围 `d2d0114e..638695d4`。回滚目标为已发布且有完整附件的 `v0.438.0`，须先停止写入并核清在途、备份账本，不得在旧版继续未决任务。未引入迁移。

## 故障边界

按组合只读诊断显示，原号逐笔总量和金额已齐，首轮 Binance 对冲腿停在中间进度。旧逻辑只在毫秒结束时校验一次。遇到同一毫秒内已回报部分累计量，反复核对相同逐笔不可能到达这一进度。旧诊断没有返回实际中间量，测试使用同样的六笔量价和两组时间构造中间进度，不能据此断言线上进度的具体值。

- `src/crossex/pepe-review.ts` 只在原有旧争议人工停止分支核验。未采用成交号大小、返回顺序、价格或持仓猜测成交先后。按毫秒顺序遍历，在边界内只允许数量强制纳入或排除的整笔。所有分段都要前后相容，无法证明仍待核。只有独立原金额和全量逐笔精确相等才核验截短值。整组核验不变。
- `src/crossex/{client,types,ledger,evidence-merge,evidence-facts,evidence,batch-budget}.ts` 只为指定合约的市价对冲单保留明示的中间金额作为反证。人工核单遇到新进度使旧确认失效。断流时保留，重试必须一并核实。重复同额不增加版本。归属、实仓身份、批次、UID 写锁、两轮完整读取及间隔、原号去重、并发否决和原历史记录保留。不会再发单、撤单、平仓或续批。
- `src/read-projections.ts` 仅在原有按组只读权限内展示至多八条数值进度。缺失、非法值不回显。前端 `web/src/crossex/crossex-refusals.ts` 只对对应原请求已明确拒绝的固定理由展示交易腿。另涉及 `docs/{crossex,mcp,module-index}.md` 和下述测试。

## 独立审查与处理

首轮两位独立只读审查者检查 `f60f410c..0228690c`，分别核查资金与原号保护及用户恢复入口。增量独立复核 `0228690c..acc757ce` 只看本轮修复、直接使用方和测试。同步主线后分别对应 `e4e0aa8b` 和 `4ade1104`，`git range-diff` 仅测试定位上下文变化，三笔功能修改合并的稳定 patch-id 均为 `623571a59828e91dfa835c69572e9badc071add9`。最后独立复核 `4ade1104..638695d4` 结论为 P0、P1、未闭环 P2 均为零。

| 级别与编号 | 原因和核验 |
| --- | --- |
| P1 CX-PEPE-STOP-TIED | 原核验忽略同毫秒内进度。旧版隔离回放拒绝，修复后整条服务流程重启、停止、重复确认均不增加发单。歧义、拆笔、跨组、改号、换仓、两轮不一致均拒绝。 |
| P1 CX-PEPE-STOP-AMOUNT | 初版只核中途均价，未独立保留原行累计金额。先在错额样例复现，再补齐在途、已结、核单断流和跨轮反证。核对 PENDING、AMOUNT 和 LOOKUP。 |
| P1 CX-PEPE-STOP-TAIL | 规范化去掉均价尾零后不能按实际显示位数判断截短。只比对精确段均价固定向下截取六位或七位的结果，其他精度约束逐项核验。AMOUNT 验证去尾零与五位错价。 |
| P2 缺证遮住另一项反证 | 先检查所有可确定的分段，无法确定则最后拒绝，明确矛盾会跨重启保留。AMOUNT 同时注入缺证和错价。 |
| P2 分段状态歧义 | 已结整批冲突但未定位的分段标记为未知，原额不覆盖。MCP 只读断言覆盖 true、false、null 和非数值过滤。 |

按 Codex Security 补丁风险规程在本地核对固定差异与直接调用方，复核入口权限、旧凭据与任务版本隔离、金额与精度、回放幂等、重启、断流和失败后留痕。差异扫描插件未识别本地 Git 工作树，未产生扫描结果。采用独立只读代码复核和本地测试，未启用云端安全服务。同步后固定差异 SHA-256 为 `9afcb791abffefd5fe93385d56a1975138936a78329edd11c4eac290a1f76103`。

## 验证

Windows 原生运行 `pnpm quality:plan --risk R3`、`pnpm quality:test --risk R3`、`pnpm check`、`pnpm build:web` 和 `git diff --check`。增量仅修改只读三态后重验 10 项停止测试及类型检查。主线同步后重跑下列后端、构建、类型和浏览器验收，结果均通过。

- `test/crossex-generic-recovery-speed.test.ts` 与 `test/crossex-evidence-facts.test.ts` 的 `CX-PEPE-` 共 18 项，包含新增的分页、重启、核单、并发、换仓及金额反证。
- `web/test/crossex-form.test.mjs` 同一原号拒绝提示及注入反例通过，后续未改白名单。Playwright `web/browser/crossex-pairs.test.mjs` 的 PEPE 待核任务在 1280 和 390 宽度验证取消、确认、版本与绑定、未核清时不展示错误出口、无交易所订单。
- 仅使用此前授权的按组只读诊断和隔离替身。未运行真实服务、交易操作、SSH 或部署。全量 Linux、安装与浏览器分片按固定候选 CI 核验。

~~~quality
{"reviewed":"638695d434e1eb397b7e888f107f5c89492c6c7a","findings":[{"id":"CX-PEPE-STOP-TIED","severity":"P1","cause":"whole-millisecond-boundary-only","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-TIED 同毫秒仅认可由整笔数量唯一确定且前后相容的进度，拒绝歧义与跨轮变化"},{"id":"CX-PEPE-STOP-AMOUNT","severity":"P1","cause":"omitted-intermediate-execution-amount","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-AMOUNT 独立分段金额只能否决，均价尾零按固定精度核验，缺证不能遮住反证"},{"id":"CX-PEPE-STOP-TAIL","severity":"P1","cause":"normalized-price-precision-loss","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-AMOUNT 独立分段金额只能否决，均价尾零按固定精度核验，缺证不能遮住反证"}]}
~~~
