# CrossEx 未决交接、残腿、调仓和 ADL 保护审查

2026-12-30，R3。范围为[上轮执行审查清单](2026-12-30-crossex-execution-audit.md#v04260-清单与-v04291fix1-对照)余下 15 项。P1 #1、#2 已在上轮处理，不计入本次。变更范围与失败路径见[跨所执行](../crossex.md#未决交接残腿修复与调仓保护2026-12-30r3)和[原号交接与部分撤单](../crossex-repair.md#原号交接与部分撤单首审补强r32026-12-30)。

## 基线与审查范围

| 阶段 | 固定差异 | 审查范围 |
| --- | --- | --- |
| 首审 | `ff21fae2..0febc4f5` | 以正式版 `v0.430.0` 为基线，分路查原号及交接、调仓及杠杆、残腿及查撤。 |
| FIX1 | `0febc4f5..c02c0ea0` | 只复核首审修复、相关调用与回归断言。续调持仓身份、部分撤单反证和无受理号查撤仍有遗漏，进入 FIX2。 |
| FIX2 | `c02c0ea0..b2d5c8fd` | 复核续片联读失败、各段累计成交和无受理号截止。 |
| 候选测试补充 | `77ab3c5a..80bd311c` | 仅修改两项替身测试，按 R1 独立复核。生产代码仍为 `b2d5c8fd`，本批按 R3 验收。 |

首审和增量复核使用与作者上下文隔离的只读审查，独立核对固定本地差异。Codex Security 宿主提示 `Review changes requires a non-bare Git worktree with a resolvable HEAD.`。通过 `git rev-parse` 核对主树与开发树均为有效工作树且能解析 HEAD 后，在 Windows 原生环境按上述区间做本地独立审查和隔离回放。未使用 Daybreak。FIX2 的两路独立复核分别检查 A4 的逐段金额、旧记录、迟到与重启，以及 B1 联读失败清除余量与 C1 无受理号截止。两路均复用对应回归，各自对限定差异执行 `git diff --check`，确认原问题闭环，未发现新增 P0、P1 或 P2。

功能和测试共 32 个文件，以下路径均相对仓库根目录。加本审查记录共 33 个文件。

- `src/crossex/{adl,auto-resume,client,evidence,execution,generic-exec,ledger,pair-leverage-command,pair-pricing,portfolio-policy,portfolio-risk,portfolio,rebalance,service,types}.ts`
- `test/crossex-{book-r3-audit,client,generic-recovery-speed,multi-pair,original-orders,portfolio-adl,portfolio-repair,portfolio,r3-hardening}.test.ts`
- `web/src/crossex/{CrossExProgressPanel.tsx,crossex-form.ts,use-crossex.ts}`、`web/test/crossex-form.test.mjs`、`web/browser/crossex-portfolio.test.mjs`
- `docs/crossex.md`、`docs/crossex-repair.md`、`docs/module-index.md`

## 原清单的 15 项

下表沿用原清单等级。序号与[模块说明](../crossex.md#未决交接残腿修复与调仓保护2026-12-30r3)一致。测试列使用 `test/crossex-*.test.ts` 中的文件名主体和行号，定位到 FIX2 提交。

| 序号与原等级 | 触发条件、处理和保护 | 回归 |
| --- | --- | --- |
| 1 · P1 #3 | 通用 `cx-i-` 限价 IOC 对冲结果未明。外部全平后可单独确认交接，永久停止原计划，保留原号和未知结果。 | `original-orders:180,217,244,270`、`generic-recovery-speed:1197` |
| 2 · P1 #4 | 部分成交撤单终态早于末笔成交 1 毫秒，仅按可信原号和完整逐笔交叉核验。回放 3000/10000 只对冲一次 3000。 | `original-orders:392,435,442,455,474,490`、`generic-recovery-speed:1252` |
| 3 · P2 | 补差 700 × 0.0038469 的名义额 2.69283 低于最低要求 5，回退 70 万又不整步。两向均不可交易时保留残腿转人工，暂缺行情仍可重读。只减不套用开仓最低名义额。 | `multi-pair:3320` |
| 4 · P2 | 部分成交回减后，只在配平且净进度超过批次起点时清除原地回退次数。连续三批净进度各增 1 万仍需至少 15 秒冷却。 | `multi-pair:3343` |
| 5 · P2 | 平仓只减有实成就按已核净敞口重算，下一片不重用原整量。四笔依次为 4、3、2、1 万，分片上限仍生效。 | `multi-pair:3360`、`portfolio-adl:757` |
| 6 · P2 | 未发或明确拒绝且排除反证后，仅退回随本次意图落盘的预扣。未知、终态核零及不能证明本笔预扣的旧记录保留次数。连续三次未获受理即停自动修复。 | `multi-pair:3392`、`portfolio-repair:333` |
| 7 · P2 | WebSocket 撤单超时 `100004` 或网络错误 `100007` 时只查撤原号。最多撤三次，相隔至少 1 秒，身份冲突不重撤。 | `multi-pair:3514,3521,3531,3544` |
| 8 · P3 | 两腿配平且 99000/100000 的剩余 1000 低于可交易批量 2000，暂停自动续跑，保留实际进度。 | `multi-pair:3438` |
| 9 · P3 | 零成交缺均价仅取本单证据。同毫秒别单均价不污染本单，同号矛盾仍拒绝。 | `original-orders:515` |
| 10 · P2 | 同组 ADL 遇未决普通调仓按原号最多快查 10 轮。杠杆未决时核验原请求、ADL 详情和历史，两次核实投影后持仓及目标杠杆，再重新评估只减，不续调另一腿。 | `portfolio:1481,1485,1489,1528` |
| 11 · P2 | 普通收盘首笔实成登记当日。仅当前写者当场核清原号和实仓后可在同日窗口冷却 60 秒继续，首笔 4 成 1 时最多再发 3。 | `book-r3-audit:535,539,544,548` |
| 12 · P2 | 同户存在已授权且未配平的通用残腿时，退避期间也拒绝新调杠杆及更换凭据，旧杠杆核实、停发和人工交接仍可用。 | `portfolio-repair:57` |
| 13 · P3 | 手动调仓终态零成交不增加自动熔断计数，也不清除已有退避。 | `book-r3-audit:553` |
| 14 · P3 | 后台原号查实 ADL 保护单满成，记账事务同时清零连续零成交和部分成交计数，不重复只减。 | `portfolio:1561` |
| 15 · P3 | 忙碌时可确定未派发的拒绝按请求号、会话与载荷入账，重放不重复派发。同号在途仍返回 503，不能改写最终决定。 | `portfolio:1589` |

## 授权和证据边界

- **未知对冲交接**　仅处理通用双腿 `job.pending` 的 `cx-i-` 限价 IOC。发出至少 120 秒、无受理或冲突等证据且用户已确认本组在外部全平后，按原号三次查无，两轮均检查发送时刻前后各 120 秒的完整委托和成交历史。核对同一 UID、账户绑定、任务及账本版本，两份新鲜现场相隔至少 3 秒，均须无挂单、本组空仓且保留别组归属。原号等待与历史读取不能单独证明零成交。超过 24 小时也不推断原单未创建，交易所历史留存期未作保证。保留原意图、发送及核仓时刻，撤销本组续跑、调仓和 ADL 授权。已有冲突交接和 FOK 查无归档规则不变。
- **部分撤单**　只允许原号查询给出的同账户、同合约、同方向、有效限价部分成交撤单终态，比末笔完整逐笔早 1 毫秒。逐笔须有交易所委托号、成交号和真实量价。去重重算每段累计数量与金额，核对均价和限价，不拆分同毫秒成交凑量。撤单回执、孤立推送、数量相同或时间只差 1 毫秒均不足以放行。身份不清、读数在途、缺逐笔、冲突和旧账本无法证明时序时仍待核。
- **执行与额度**　发单前先落盘意图与进度。唯一写者、同 UID 锁、L205 占用、余额和保证金预留、盘口时效、深度、数量步长及限额不变。通用补差和只减共用每批 6 片上限，同一进度自动恢复最多 40 次，原地回退最多 3 次。续调仅限原腿、原方向、原只减属性和剩余量，限价只收紧，每轮最多 5 片、每日最多 48 次。无权限、过窗、进死区、变向、身份缺失或变化、人工干预和重启均不能恢复余量。KORU/EWY、净值配平沿用原规则。
- **ADL**　先核原单和双腿归属。保护量不超过事件投影与实际敞口允许的只减量，不以本来存在的偏差扩额。首单准入 90 秒，拆批耗时上限 300 秒，总批数上限 100。单批按原三档分别不超过 1 万、2 万、3 万美元。冲突、超时、撤权或核仓失败不会放行新单。
- **权限**　交接仍要求 `standard` 范围的独立二次校验，24 小时交易模式不代替。校验前不执行业务写入，校验后的重放沿用原请求号和正文。只显示与状态码、错误码和指定文本精确匹配的拒绝提示，不透传任意错误或凭据。

## 固定基线首审和 FIX1

首审问题按 A、B、C 三路归并。A3 与 B4 指向同一处共享仓位身份缺失，合计 1 项 P0、5 项 P1、4 项 P2。下表位置按 `c02c0ea0` 标注。FIX2 对应项另列，避免将尚有遗漏的 FIX1 当成最终验收。

| 编号 | 问题与 FIX1 修正 | 位置和失败断言 |
| --- | --- | --- |
| A1 · P1 | 单批 IOC 在 `running` 时未收集同户别组反证。改为意图落盘后即观察，别组只可否决。 | `evidence.ts:406`，`original-orders:310` 验证重启后仍不能交接。 |
| A2 · P1 | 提交可能早于在途历史分页。按绑定共享读取和失败计数，最多等 6 秒，失败或新反证保留原号。 | `ledger.ts:170,180,566,881`、`service.ts:1628,3269`、`evidence.ts:601`，`original-orders:332,356` 覆盖同组、跨组、失败、超时及无关记录。 |
| A3、B4 · P1 | 投影扣减别组持仓后可能失去原身份依据。扣减前逐一检查所有非零持仓的编号、创建时间及双读版本。 | `service.ts:496`、`execution.ts:630`，`original-orders:381` 验证缺号、坏号、同量换号均拒绝，全户空仓可无版本。 |
| A4 · P1 | 早期金额或均价矛盾可能被后续空值覆盖。保留每个累计量对应的金额和矛盾标记。 | `client.ts:1637`、`evidence.ts:125`、`ledger.ts:38,62`、`types.ts:388`、`execution.ts:396`，`original-orders:392` 验证重启仍保留反证。 |
| A5 · P2 | 原交接页面只覆盖二次校验成功。增加输错密码、取消校验、重新确认与原号重放。 | `web/browser/crossex-portfolio.test.mjs:156`，错误和取消均不得交接或封存。 |
| B1 · P0 | 仅凭同量实仓可能把首笔 4 成 1 的剩余 3 发到外部换开的新仓。首发、成交后、冷却期状态页及续片重读均核对两腿编号、创建时间和版本。 | `rebalance.ts:602–620,1328,1469–1485`、`service.ts:803,2608`，`book-r3-audit:508` 比对同量换仓及恢复原号。 |
| B2 · P1 | 首腿受理与请求取时相差 1 毫秒会误撤权，ADL 期间返回的旧仓又可能提前清杠杆。首腿共用受理时刻，任一腿回读遇 ADL 检查均保留原请求。 | `pair-leverage-command.ts:86–118`、`service.ts:1359–1367,2377–2380`，`portfolio:1481,1485` 覆盖首末腿丢回执与并发回读。 |
| B3 · P2 | 丢回执后当场按原号查实部分成交仍漏续。正常与丢回执共用同一委托号、成交、实仓核验回调。 | `rebalance.ts:1060,1092–1104,1471,1566,1643`，`book-r3-audit:513` 覆盖立即核清、错号、回读失败、后台核清。 |
| C1 · P2 | 重撤反复延长 3 秒窗口。改用首次撤单与挂单截止中的较早者计时。 | `generic-exec.ts:798–810,921–946`，`multi-pair:3515` 覆盖每次撤单耗时 1250 毫秒，3 秒到期时不再重撤。 |
| C2 · P2 | 撤后查单忽视限频。每次查单前检查读退避及剩余时间，解限后重新检查。 | `generic-exec.ts:837–850`，`multi-pair:3525` 验证限频跨窗只保留首查首撤，窗口内解限才再查。 |

## FIX1 增量复核与 FIX2

- **A4 · P1**　只比最终金额不能排除较早部分成交的矛盾。`evidence.ts:44,655,670` 与 `ledger.ts:38` 为每个已见累计量保存金额和最早、最晚时刻。`partialCancelMatchesTrades` 逐段比对完整逐笔，覆盖终态先到、同毫秒分组、早期金额错误、回报倒退、旧版记录及重启损坏。见 `original-orders:435,442,455,474`。只对申请 1 毫秒例外的原单使用这项校验。
- **B1 · P0**　市场读取失败会让并行账户读数中的换仓证据失效。`rebalance.ts:1327–1335` 在联读失败时撤销当前会话持有的同一份余量，未发过的首笔仍走原流程。`book-r3-audit:548` 的「收盘续调盘口和账户联读失败即放弃余量，任一返回顺序中换号或缺号后恢复均不得重发」覆盖两种先后、缺号、换号、账户失败、冷却期状态页失败和普通首发。`c02c0ea0` 回放中，外部换仓后恢复原持仓号仍会再发 3，修复后只发首笔 4。
- **C1 · P2**　一直没有受理号时，首撤尚未发生，查单也应受当前挂单截止后 3 秒的上限约束。`generic-exec.ts:800–805,843–851,921–944` 在每次新查前核对截止。`multi-pair:3544` 回放中，8 秒截止场景的查询由 17 次降至 16 次。7500 毫秒发起、8250 毫秒才回来的终态可核实。最后才取得受理号时，仅允许原号无冲突且从未尝试撤单时保护性首撤一次，未核清保留原号。

## 检查证据和交付边界

所有本地验证均在 Windows 原生环境用隔离账本、替身账户和测试时钟完成。未接实盘、未运行探针、未使用 WSL 或部署服务器。以下不同轮次与选集存在交集，不累计通过数。

| 阶段 | 已验证 |
| --- | --- |
| `0febc4f5` | `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check`、`pnpm quality:test --risk R3` 均通过。首轮拒绝提示契约指出新增文案缺失，补齐精确映射后契约及防反射测试通过。`test/security-audit.test.ts` 的交易模式和任务控制 2 项通过。`web/browser/crossex-portfolio.test.mjs` 的未知对冲交接与满额组合切换 2 项通过，核查 1280 和 390 宽度及原号正文重放。另行复验 `portfolio-adl` 104/104、`execution` 138/138，仅对应这一基线。 |
| `c02c0ea0` | `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 均通过。`pnpm quality:test --risk R3` 16 文件通过，19:56:28 至 20:00:31，dot 报告 669 个通过标记。原号与客户端 105/105，部分撤单原号定向 1/1，调仓与杠杆 18/18，通用执行与多组合 47/47，撤余及限频定向 22/22。浏览器未知交接 1/1，补验错误密码、取消校验、重新确认和原正文重放。 |
| `b2d5c8fd` | `pnpm check`、`pnpm lint:ts`、`git diff --check` 通过。部分撤单定向 8/8、原号与客户端 110/110、收盘续调与手动调仓 6/6、查撤上限及限频 4/4。前端输入未变，复用 FIX1 构建和浏览器结果。`pnpm quality:test --risk R3` 16 文件通过，20:05:43 至 20:09:51，dot 报告 676 个通过标记。 |
| `80bd311c` | `pnpm check`、`pnpm lint:ts`、`git diff --check` 通过。`node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=spec test/crossex-r3-hardening.test.ts` 26/26 通过，未跳过。仅补两项单测，复用未变生产代码和页面的上述结果。 |

定向选择覆盖 `test/crossex-{book-r3-audit,client,generic-recovery-speed,multi-pair,original-orders,portfolio-adl,portfolio-repair,portfolio,execution}.test.ts`、`test/{l205-arbiter,mcp-readonly,read-token,trading-faults,analytics-ledger,audit-exec-crossex-bench}.test.ts` 和 `web/test/crossex-form.test.mjs`。用 `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=spec` 指定文件与上述场景的 `--test-name-pattern` 可复跑故障用例。浏览器通过 `node --test --test-reporter=spec --test-name-pattern="对冲结果未知时确认全平交接" web/browser/crossex-portfolio.test.mjs` 复验。

### 首次候选预验与测试复核

[候选 77ab3c5a 的首次运行](https://github.com/hxx344/trading-platform/actions/runs/52747227239/job/163254907310) 中，`test (2)` 分片有两项沿用旧条件的断言失败。两项均在 Windows 隔离回放复现，以下行号定位到 `80bd311c` 的 `test/crossex-r3-hardening.test.ts`。

- 第 2091 行「R3 #88 P1-1: resolvePendingOrder 在 pause/preemptInFlight/lookupFailed/SIGTERM drain 后走真实定时退避，不发生 0ms 查单风暴」。原断言按重撤延长窗口期望 11 查，实为 6 查。改为核对急停后 0、1000、2000 毫秒撤余，0 至 2500 毫秒每 500 毫秒查一次，3000 毫秒保留原号待核、零进度且不重发。暂停和 SIGTERM 另验逐次退避和原号。
- 第 3040 行「Lighter 非共享组合手动与自动调仓按最坏价格封顶、复核并预留，两腿互换同样生效」。原时钟为纽约 03:00，窗外只发手动单。保留该时钟核对自动不发单、不占额度，手动按限价 101.05 预留 990.29 美元。另在纽约 15:50 以对应组合授权验证两腿互换，自动和手动各 9.8，限价分别 101.1 和 101.05，预留分别 990.78 和 990.29 美元。

独立复核 `77ab3c5a..80bd311c` 的暂停、急停、SIGTERM 与两方向窗口内外的断言，未发现阻断问题。该增量只改测试，未更改下单条件、时限或资金保护。

本记录截至修订后候选预验前。Linux 全量与专项由新候选 CI 复验，正式版主线、标签及签名发布按相应门禁另行核验。回滚至 [v0.430.0](https://github.com/hxx344/trading-platform/releases/tag/v0.430.0) 前停发，逐笔核清在途原号、ADL、杠杆、调仓和各组实仓，处理残腿或完成人工交接，再备份账本与配置。旧版不得恢复已交接任务或重建本次会话的收盘余量。

## 质量登记

沿用原清单两项 P1，另登记本次首审的 1 项 P0 和 5 项 P1。A3 与 B4 合并，同一根因在 FIX2 补强的回归见上文。

~~~quality
{"reviewed":"80bd311c3a8e68987e3fd649abe593ec3c43c1bc","findings":[
{"id":"CX-IOC-HANDOFF","severity":"P1","cause":"crossex-unknown-ioc-handoff","file":"test/crossex-generic-recovery-speed.test.ts","title":"首腿成交后 cx-i 对冲超时，自动核对和重启均只查原号，200 秒后人工双读交接不重发"},
{"id":"CX-PARTIAL-TIME","severity":"P1","cause":"crossex-partial-cancel-trade-time","file":"test/crossex-generic-recovery-speed.test.ts","title":"原号部分撤单早末笔 1 毫秒，去重逐笔齐全才按 3000 对冲一次"},
{"id":"A1","severity":"P1","cause":"crossex-ioc-peer-evidence","file":"test/crossex-original-orders.test.ts","title":"单批 IOC 在 running 时同户别组已见活单或逐笔，转待核并重启仍不可交接"},
{"id":"A2","severity":"P1","cause":"crossex-history-page-read-fence","file":"test/crossex-original-orders.test.ts","title":"IOC 交接提交等在途历史分页，本组和同绑定跨组迟到逐笔可否决，失败保留原号，无关行可交接"},
{"id":"A3-B4","severity":"P1","cause":"crossex-shared-position-identity","file":"test/crossex-original-orders.test.ts","title":"IOC 交接投影前逐腿核对共享及同伴仓位身份，缺一、全缺、坏号和同量换号均拒绝，全户全空可无版本"},
{"id":"A4","severity":"P1","cause":"order-evidence-contradiction","file":"test/crossex-original-orders.test.ts","title":"部分撤单逐段比对金额，1500@10 与多段递增均可核清，终态先到也不能遗漏更早回报"},
{"id":"B1","severity":"P0","cause":"crossex-close-position-identity","file":"test/crossex-book-r3-audit.test.ts","title":"收盘续调须绑定首发、成交后与续片时两腿持仓身份和版本，同量换仓或缺失后恢复原号也不能续调"},
{"id":"B2","severity":"P1","cause":"crossex-pair-leverage-adl-fence","file":"test/crossex-portfolio.test.ts","title":"两腿上限杠杆首腿或末腿丢失回执，递增时钟下 ADL 仍按原请求双读核清且不再派发杠杆"}
]}
~~~
