# CrossEx 1000PEPE 六位均价与带仓停止

2027-01-01，R3。功能范围 `7f6c407a..e676b31b`。涉及 src/crossex 的成交证据、批次核仓、专户分组、任务控制和状态投影，web/src/crossex 的确认、进度与拒绝提示，以及两份单测、浏览器验收和[执行说明](../crossex.md#pepe-六位均价与带仓停止2027-01-01r3)。回滚基准为已正式发布的 `v0.437.1`。回滚前停发、核清原号和各组实仓、备份账本及配置。不改表结构，旧版没有本次人工核验入口。

## 诊断与边界

- 本地脱敏历史显示第十批 50,000 份的对冲累计额为 194.7962326 USDT，均价字段为 0.003895。独立金额折算为 0.003895924652。用两档模拟逐笔重现旧版误判，旧版仅处理七位截短。历史无触发帧，不能据此断定那次争议只由精度引起。
- 旧版停止在核验前因批次在途而拒绝。现在只对可独立复现六位差异的单张普通挂单和单张满成市价对冲提供人工停止。绑定原任务、组合、连接与版本，在同户写锁下两轮复核原号、逐笔、累计、仓位和挂单。无权通过取消、补单或平仓修正结果。
- 已确认的反证持续否决，单纯缺证可重查。人工受理和永久停止同事务写入，保留原始执行和争议记录、原组仓位及其他组份额。不会凭数量相符续批或绕开普通恢复流程。

## 独立审查与失败路径

两路隔离作者上下文的只读审查分别覆盖成交证据和带仓停止。首审 `b1f017c6..35ffdb49`，增量复查 `35ffdb49..b943a59c`。主线变更后 git range-diff 确认两项补丁依次等同于 `f8dfa2c7` 和 `688979cb`。第三轮复查 `688979cb..84f70811` 后暂停原方案，独立只读重新规划并在模块文档区分截短证明、金额反证与缺证，随后复核 `84f70811..c0ddb408`。重新规划后两路均通过，未遗留 P0、P1 或 P2。

| 等级 | 情况 | 处理与验证 |
| --- | --- | --- |
| P1 | 六位截短误停和已配平批次无法停止 | SIX、STOP 重现原始精度和重启死锁，复核重复回执、原争议保留与零新增派单 |
| P0 | 另一个页面已读到减仓或外部挂单，旧快照可能提交 | STOP-RACE 同仓号变动、并发挂单和账户解析失败均否决当次停止。另用内存替身核对杠杆读取超时 |
| P1 | 同额精确回声先到、拼接来源或结清后严格核额丢失 | TENTH、SOURCE 核对两序、缺项、跨组、错额和七位精确值，缺额查单仍保留严格金额反证 |
| P1 | 等价回声新增账本写入误触版本门禁 | ECHO 验证精确均价结清、六位回声在逐笔前中后三种时序。另用内存替身核对反序、普通写入和新严格约束仍受拦截 |
| P1 | 未验证分段均价、成交早于任务或仓位、明确反证被下一次查询覆盖 | STOP-PREFIX、STOP-GUARD 校验累计量、额外精度、同毫秒边界、身份和时序，重启后再次拒绝 |
| P1 | 分页、并发错误或字段清洗掩盖同号改量，缺证又可能永久拦截 | STOP-RAW 前后两序、超量缺价缺时、跨轮换号、重启重试、缺数量或原单账户均按证据强度核对。同户部分事实只用于否决 |
| P2 | 三种精度混合到达的顺序差异 | SOURCE 中六位、精确和十位舍入的六种排列均通过 |

交付整理前后的 `c0ddb408` 和 `5b8362aa` 具有相同 Git 树 `cb9dff7d01d9b9fc27e1c98f166b5900723dab9b`。主线更新后的独立复核覆盖 `7f6c407a..e676b31b`，与前一版功能提交比较，只有主线已包含的 historyRows 参数类型 ReadWatch 不再出现在差异中。核过 PEPE 与 KORU 两条读取和账本写入的隔离、共享签名和浏览器测试依赖，没有新增 P0、P1 或 P2。

## 验收与交易边界

- Windows 原生运行 pnpm check、pnpm quality:plan --risk R3、pnpm quality:test --risk R3、pnpm build:web 和定向 Node 测试。重新规划后 PEPE 10 项通过，浏览器替身核对 1280 与 390 宽度、确认文案、绑定版本、按钮可用性和零额外写入。主线更新前最终定向集通过。更新后再次执行 pnpm check、pnpm build:web 和上述浏览器用例，均通过，定向集与新候选完整 CI 在发布前核验。
- 固定差异 git diff --binary --full-index 的 SHA256 为 `741beba836393896d877db55dedeb79e1b6f749883777eb50bee20f951bad421`。Codex Security 差异扫描器未识别本机 Git 工作树，未生成自动扫描结论。按本地补丁风险清单和独立审查核对了 HTTP 登录与交易确认、请求号重放、命令白名单、同 UID 锁、唯一写者、持仓归属及失败保护。没有新增外部写入接口或凭据输出。本地审查结论仅适用于上述差异。
- 完整用例与 Linux 专项交由候选 CI。未使用 WSL，未操作真实交易所、更新服务器或进行实盘验收，未改动现场任务。仅在候选检查通过后发布。

~~~quality
{
  "reviewed": "e676b31b2663241f9dc84b35899bfed366b91e67",
  "findings": [
    {"id":"CX-PEPE-SIX","severity":"P1","cause":"pepe-truncated-hedge-average","file":"test/crossex-evidence-facts.test.ts","title":"CX-PEPE-SIX 六位截短仅认满成市价原号、独立金额和精确逐笔，错价错额及缺证仍拦截"},
    {"id":"CX-PEPE-STOP","severity":"P1","cause":"legacy-batch-stop-deadlock","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP 旧争议重启后仅明确确认并双读原单逐笔和实仓才永久停止，不改仓不重发"},
    {"id":"CX-PEPE-TENTH","severity":"P1","cause":"pepe-terminal-ordering","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-TENTH 第十批六位均价与同额精确回声不误停，后续计划仍须重新核验"},
    {"id":"CX-PEPE-STOP-RACE","severity":"P0","cause":"concurrent-portfolio-snapshot","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-RACE 并行全户读取看见同仓号减仓或外部挂单，旧快照不得停止"},
    {"id":"CX-PEPE-STOP-PREFIX","severity":"P1","cause":"ignored-progress-averages","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-PREFIX 逐笔需核到保存的每个累计量及各精度均价，不能拆开同毫秒成交"},
    {"id":"CX-PEPE-STOP-VETO","severity":"P1","cause":"nonpersistent-trade-contradiction","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-GUARD 同量换仓、原号或逐笔反证、缺页与复核期间变化都不能交接"},
    {"id":"CX-PEPE-STOP-TIME","severity":"P1","cause":"unbounded-trade-time","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-GUARD 同量换仓、原号或逐笔反证、缺页与复核期间变化都不能交接"},
    {"id":"CX-PEPE-SOURCE","severity":"P1","cause":"synthetic-terminal-price","file":"test/crossex-evidence-facts.test.ts","title":"CX-PEPE-SOURCE 双精度不能拼接缺项、跨组或无号回报，严格核额贯穿结清前后"},
    {"id":"CX-PEPE-EXACT","severity":"P1","cause":"lost-exact-amount-after-settlement","file":"test/crossex-evidence-facts.test.ts","title":"CX-PEPE-SOURCE 双精度不能拼接缺项、跨组或无号回报，严格核额贯穿结清前后"},
    {"id":"CX-PEPE-FAILED-READ","severity":"P0","cause":"concurrent-portfolio-read-failure","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-RACE 并行全户读取看见同仓号减仓或外部挂单，旧快照不得停止"},
    {"id":"CX-PEPE-STOP-RAW","severity":"P1","cause":"raw-trade-facts-dropped","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-RAW 同页改量、跨轮换号和过早成交先于其他错误留存，缺项补齐可重试"},
    {"id":"CX-PEPE-STOP-MISSING","severity":"P1","cause":"missing-trade-marked-disputed","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-RAW 同页改量、跨轮换号和过早成交先于其他错误留存，缺项补齐可重试"},
    {"id":"CX-PEPE-RETAIN","severity":"P1","cause":"missing-lookup-amount-erased-veto","file":"test/crossex-evidence-facts.test.ts","title":"CX-PEPE-SOURCE 双精度不能拼接缺项、跨组或无号回报，严格核额贯穿结清前后"},
    {"id":"CX-PEPE-ECHO","severity":"P1","cause":"redundant-echo-revision","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-ECHO 精确均价先结清，核仓期间六位同额回声早于逐笔或穿插到达均不改版本"},
    {"id":"CX-PEPE-STOP-PART","severity":"P1","cause":"incomplete-trade-veto-loss","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-RAW 同页改量、跨轮换号和过早成交先于其他错误留存，缺项补齐可重试"},
    {"id":"CX-PEPE-STOP-UID","severity":"P1","cause":"missing-user-misclassified","file":"test/crossex-generic-recovery-speed.test.ts","title":"CX-PEPE-STOP-RAW 同页改量、跨轮换号和过早成交先于其他错误留存，缺项补齐可重试"}
  ]
}
~~~
