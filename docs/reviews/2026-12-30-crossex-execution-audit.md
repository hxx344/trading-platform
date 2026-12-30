# CrossEx 双腿执行等待与残腿原号审查

2026-12-30，R3。从 `v0.429.1`（`3f6e4a7a`）起，两路独立只读首审固定到 `3feee4bf`，增量修复为 `eb588919` 和 `3e2fcae6`。调度独立提交 `3d420754`，增量修复 `a2c68307`。最终功能提交 `51b42248` 已完成独立复核和本地整组验收。本次代码差异中未闭环的 P0、P1、P2 均为 0。下文另列旧版本清单，明确区分本次修复与保留的既有行为。范围见 [CrossEx](../crossex.md#通用双腿挂单保活与残腿核对2026-12-30r3)。涉及 `src/crossex/{client,evidence,execution,generic-exec,ledger,maker-market,market,portfolio,portfolio-account,portfolio-risk,service,types}.ts`、`test/crossex-{auto-resume,client,generic-recovery-speed,portfolio-adl,portfolio-repair,pricing}.test.ts` 及模块文档和索引。原号与关账规则见 [CrossEx 修复](../crossex-repair.md)。

## `v0.429.1` 基线问题与修复

| 编号 | 基线触发、后果和修复 |
| --- | --- |
| P0 CX-REFRESH | `generic-exec.ts:714,1485` 保活读数慢，成交、停发或变价无法打断，甚至在原截止后续期。改为在读取前安装唤醒，原截止与授权期取早，迟到读取不能回写共享账户与保护快照。 |
| P0 CX-FILL | `client.ts:1580` 首腿 10 报满成但只给末笔 2，后到撤单可能按 2 结清。满成保留 10 的下限，只按原号核清后记账。 |
| P0 CX-PENDING | `evidence.ts:381,548` 和 `service.ts:551` 只跟踪补差，自动回退可能漏掉回号前逐笔或同户在途读取。回退与补差共同保留反证，矛盾时保持未决，重启不再减仓。 |
| P0 CX-LATE | `ledger.ts:842` 本批历史遗漏只减回退，部分成交后迟到反证不能阻断续跑。按任务、组合、绑定和批次纳入回退，保留已入账量，去重并撤销冲突授权。 |
| P0 CX-ID | `ledger.ts:908` 和 `generic-exec.ts:866` 未拦截回退复用同合约首腿或前一片受理号，可能重复入账。核验同场所、同合约和原号，排除手动平衡与跨合约裸同号。 |
| P0 CX-REFUSED | `generic-exec.ts:958` 回退同步拒绝后未保留原号供迟到反证核验。拒绝原号纳入核查，见反证撤权，不改已记持仓。 |
| P1 CX-QUOTE | `market.ts:662,793–804` 不使用资金费的执行仍等 OKX 独立费率，可能错过有效盘口、留下单腿。仅实时数量配比的普通执行按需略过无关请求，纯只减才可省开仓容量，条件退出、除息、预览和展示保持原读法。 |

## 独立首审与复核范围

两路均审查 `3f6e4a7a..3feee4bf`。一路跟踪首腿从受理、委托和逐笔回报、同户共享读取到对冲及本批关账，另一路核查行情、保活、账户复核、限频与截止。以下位置按首审提交 `3feee4bf` 标注。两项 P0、两项 P1 和一项 P2 进入 FIX1。

| 编号 | 首审发现与复核要求 |
| --- | --- |
| P0-1 | `evidence.ts:266,367–381` 同 UID 另一组合已读到首腿满成，本组仍可能按少量撤单结清。首腿已结后到本批关账前出现反证也可能继续发单。待核时须保留原号，已结时须保留已记成交、标记争议并阻止追加。别组只提供否决依据。 |
| P0-3 | `client.ts:1567–1601` 通用双 FOK 首腿定向查受理号返回满成但缺 UID，或同 UID 下方向冲突，后到的较低成交可能掩盖反证。必须保留冲突，不据此入账或自动继续。 |
| P1-2 | `client.ts:1580–1598` 非定向读取遇到另一合约相同受理号，首腿可能误判身份冲突，无法精确撤余。仅排除可明确归属其他合约的裸同号，不得放宽原客户号命中、定向查询或合约不明时的校验。 |
| P1-核仓 | `generic-exec.ts:475–504` 首次读取很慢，剩余时间只够最后一次常规复查，提前唤醒会过早用完机会。须在原预算内保留最后可行的复核，持续滞后不得放行。 |
| P2-限频 | `generic-exec.ts:1533,1584` 保活中遇限频时零成交终态仍可中断等待，造成提前查询。须保留退避，同时不能阻塞实成、停发、变价和到期处理。 |

### FIX1 处理和验证（`3feee4bf..eb588919`）

- P0-1。`evidence.ts` 的同户读取与路由仅向本批首腿提供反证，`service.ts` 转交已返回的读取，`generic-exec.ts` 在结算、发对冲及修复前核查，`ledger.ts` 仅保留本批去重逐笔。无自动授权的单批也阻止追加，异户、异号及其他批次不受影响。
- P0-3 和 P1-2。`client.ts` 的 `classify` 与 `candidateAliases` 保留定向详情的身份或方向冲突，排除非定向、明确其他合约且未命中客户号的裸同号。在 `3feee4bf` 上复现同户首腿反证、定向身份冲突、异合约同号和无授权单批等五例。修后 `node --test --test-name-pattern='^同户别组先见|^首腿已结后|^双 FOK 首腿定向|^通用挂单回号前后|^单批首腿|^首腿正常回声|^双 FOK 回号前已结束|^RPI 页面先后' test/crossex-portfolio-adl.test.ts test/crossex-client.test.ts` 通过 9/9。
- P1-核仓。仅 `executePairBatch` 首腿传入持仓提示的 `readAccountAfterGenericSettled` 提前补查。先确认下次常规复查仍能落在 3000 毫秒预算内。提前读取本身过慢时保留原定时点，重读前复查限频。首读 2400 毫秒时查询时点从 0、2410 改为 0、2650、2650。首读 2100 毫秒、提前补读耗时 300 毫秒时从 0、2110 改为 0、2110、2850、2850。重复时点是临发核仓。两例均从只发首笔待核恢复到两笔配平。限频至 2950 毫秒可以完成，限频至 3010 毫秒或补读耗时 900 毫秒越窗时仍只发首笔、待核。
- P2-限频。`resolvePendingOrder` 通过 `submitAndWait` 的保活回调把同单终态和限频复核传给 `executePairBatch`。零成交终态遇新限频时查询回包从 5 改为 115 毫秒，不限频仍为 5 毫秒。正成交、停发、变价和到期仍中断慢读。
- 以上两例使用 `node --test --test-reporter=spec --test-name-pattern='保活期间新到限频|持仓唤醒保留三秒' test/crossex-generic-recovery-speed.test.ts`，修改前 0/2，修改后 2/2，去掉标题过滤后 12/12。均为虚拟时钟。

### FIX1 独立复审和 FIX2 处理（`eb588919..3e2fcae6`）

复审 `3feee4bf..eb588919` 发现以下三项。P0 定向详情和 P1 持仓预算与首审同根因，沿用同一回归标题。

- P0-3。空白及无效 UID 仍被当作有效异户排除。`client.ts` 在通用首腿定向详情中只排除有效异户，未知身份只能否决，不能认领受理号。补空串、非法字符串、数值和无客户号候选。
- P1 关账。首腿已存争议时，在途二腿按原号核清、两腿同量仍会覆盖人工核对提示。`evidence.ts`、`execution.ts` 的 `markRestart` 及 `generic-exec.ts` 的两条关账路径均保留争议和停发。覆盖授权、单批、达到目标量、SQLite 重启及无未决复查。以上两项用 `node --test --test-name-pattern='^二腿同量核清|^双 FOK 首腿定向' test/crossex-portfolio-adl.test.ts` 从 0/2 到 2/2。
- P1 核仓。首读 1400 毫秒、推送 1410 毫秒、抢读耗时 300 毫秒，FIX1 仍漏掉 2900 毫秒末次。`readAccountAfterGenericSettled` 逐轮保留原定时点。2800 毫秒同步时读数为 0、1410、2450、2900、2900，末次为临发核仓。限频至 2600 毫秒仍查 2900 毫秒，已到 2950 毫秒才查时不重读，3020 毫秒才同步不放行。

另有 P1 满成回执顺序问题。FIX1 的 `pnpm quality:test --risk R3` 在持仓唤醒和持仓滞后两项失败。完整满成回执后先撤，替身返回相斥的撤单终态，触发待核。用 `node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=spec --test-name-pattern='持仓唤醒保留|持仓滞后等待' test/crossex-generic-recovery-speed.test.ts` 在 FIX1 复现 0/2。`client.place` 经 `EvidenceWatch.observeFilledAck` 通知 `submitAndWait`，仅本单新鲜完整的健康 WS 满成回执先查原号，核实满成时从先撤后查变为仅查。查无和矛盾仍撤余待核，部分成交、残缺、到期、限频和停发不延后撤单。回执本身不能入账。FIX2 的 `pnpm check` 和 `pnpm lint:ts` 通过，回执、原号与预算定向 13/13，保活与核仓文件 13/13 含上述两例。

### 第三轮独立复核（`eb588919..3e2fcae6`）

- P0-3 在 `3e2fcae6` 仍有遗漏，随后重新对齐方案。受理号详情返回 404 后，定向 `history_orders` 进入 `exact` 路径，空白或非法 UID 仍可能被视为可信异户而遗漏反证。本轮重新核对身份规则，覆盖 `cx-m/r/f`、`cx-i/h` 和带批号及子单后缀的 `cx-br`。查单详情、详情查无后的定向历史及查无归档的定向历史都须核验原 UID。原客户号或已知受理号命中但 UID 缺失或无效时，只能保留反证，不能据此认领、入账或证明零成交。受理号尚不明确时，先按候选号保留，后续同号才合并。有效异户仍排除。下单、撤单和已核户的非定向回报允许协议约定的省略，显式无效 UID 不能认作有效异户。同批迟到反证也要核对身份。
- P2。`service.ts:2405–2413` 的 `automaticCheck` 异常路径仍会用泛化提示覆盖首腿争议消息。

### FIX3 原号来源与兼容性（`a2c68307..51b42248`）

- P0-3。定向历史过去与写入回执共用 `exact`，无法区分哪些来源允许省略账户。现由 `client.ts` 的 `historyRows` 为 `lookup` 和 `proveMissing` 传入独立的 `history` 来源。`orderUid` 统一用于 `classify`、`candidateAliases`、查单结果校验和 `evidence.ts` 的迟到回报。KORU 与手动平衡沿用原范围。
- P2。`service.ts` 首次自动核对失败后再读 `disputedFirstMessage`。若有同批首腿争议就保留具体提示，无争议时保留连续拒单或普通重启提示。
- 兼容取舍。旧客户端用例在 `3d420754` 上 93/94，第 4 种拒因场景中，普通挂单推送报 `REJECT`、原号查单报 `FAIL`，原断言未处理终态冲突。账本未保留足够字段证明两份零成交终态等价，故保留严格核验。此时较旧版增加人工核对，不借用另一状态的拒因，也不自动重挂。原九种场景仍断言拒因、重挂标记与未决委托，异状态还要求 `validateReport` 抛出终态不一致且原号不变。新增实际 `executePairBatch` 替身回放两种先后顺序，重启前后均保留原号待核，零入账，无自动授权，只发原单一次。
- 对照 `3d420754`，来源身份与首轮复查新增六例由 0/6 到 6/6。加双向异终态用例后，`node --test --test-name-pattern='^普通挂单推送与|^迟到首腿反证|^服务重启首次自动核对|^详情查无后定向历史|^通用三种首腿|^通用双 FOK 查无归档|^通用回执和非定向投影' test/crossex-portfolio-adl.test.ts` 通过 7/7，`node --test --test-reporter=spec test/crossex-client.test.ts` 通过 94/94。

独立复审 `a2c68307..51b42248` 确认定向委托历史 UID 校验和服务首次自动复核提示均已修复。P0-3 的详情身份与历史来源分别由 CX-FOK-IDENTITY 和 CX-ORDER-HISTORY 回归覆盖。该增量未遗留 P0、P1 或 P2。

## 性能与失败路径

下表对比 `3f6e4a7a` 与 `3feee4bf` 的执行行情读取，未重测后续修复的整段延迟。Windows 原生 Node v24.22.1、临时 SQLite 和网络替身。用 `performance.now()` 从账本准备完毕、创建运行时之前累计计时，分别在第一笔和第二笔模拟 `place` 通过临发检查后取值。OKX 与 Gate 的 KORU 双 FOK 每腿 0.1。用 Node `registerHooks` 对 `git diff --name-only 3f6e4a7a..3feee4bf -- src/crossex` 列出的文件加载 `git show 3f6e4a7a:<文件>`，其余输入相同。复用 pricing 测试中“通用首单”里的 `run('fok', 'open', fault)`，无故障和 `funding-rate` 各每版 20 轮，两版各预热一次，交替交换先后顺序。P50 为中位数，P95 为升序第 19 项。采样起止 CPU 为 8% 和 10%，采样时后台另有定向测试。先前高负载串行结果波动较大，舍弃其比值。

| 公开接口场景 | 首笔 P50 / P95，毫秒 | 第二笔累计 P50 / P95，毫秒 |
| --- | --- | --- |
| 正常 | 12.70 / 14.56 → 10.82 / 15.47 | 60.18 / 69.23 → 60.80 / 65.53 |
| 每次 OKX 资金费等待 120 毫秒后失败 | 134.41 / 141.06 → 9.22 / 10.40 | 290.05 / 310.28 → 45.51 / 49.19 |

各组均完成 20/20，首轮公开请求 9 → 8，累计 18 → 16。无故障时没有一致提速。慢费率样本首笔及第二笔累计中位数分别改善约 14.6 倍和 6.4 倍。未计入用户预览、授权、网络排队或真实撮合，不代表实盘结果，不能证明百倍提速。

以下使用虚拟时钟，独立于上述墙钟数据。盘口过期对照在同一替身中切换行情读取参数。挂单保活对照以 `ade71c81` 为旧执行器基线，加载修复前后实现，均用隔离账户与模拟成交。

- 双腿盘口已有 5 秒，费率再耗 1.2 秒。仅首轮慢时原版零发暂停，仅对冲轮慢时原版一笔待核。优化后两例均两笔完成。真实过期到 6 秒或首轮容量失败时仍零发，第二轮容量失败时只发首笔并待核。
- Binance 1000PEPE 普通 Maker 对 OKX PEPE 限价 IOC，比例 1:1000。第 4000 毫秒开始保活，10 毫秒后成交，原号与账户各模拟 5 毫秒。保活 120 毫秒满成、1500 毫秒满成、1500 毫秒部分成交、1500 毫秒满成且成交 100 毫秒后对侧深度跌至 1000，推送至 IOC 由 120、1500、1500 毫秒和未发变为各 10 毫秒。四个原号可核实样本首轮配平 3/4 → 4/4，残腿待核 1/4 → 0/4。部分成交仅撤余一次，对冲 400 万，其余各 1000 万。单独的原号查无仍待核。
- 停发或变价时撤单时点 6500 → 4010 毫秒，原截止 45000 → 6000 毫秒，授权先到 6500 → 4500 毫秒。持仓滞后遇有效推送时首次补读 250 → 10 毫秒，仍滞后保留 750 和 1500 毫秒复核。只减与补差完整终态仅提前第二次原号查询，查无时末次仍在 750 毫秒，断线、限频、残缺帧不抢查。

## v0.426.0 清单与 v0.429.1、FIX1 对照

以清单为线索核对已发版 `v0.429.1` 和 FIX1 `eb588919`，两版均存在以下分支。行号取自后者。前 11 条在 Windows Node 24 中调用生产方法，以内存数据及隔离替身回放，末 6 条仅查源码。未读取实盘画面或账户。这些结果只说明触发条件和后果，不能估算实际发生率。以下等级沿用原清单。P1 #1、#2 已单独修改，调度独立审查发现的保护性暂停问题也已修复并复核。其余 15 条保留原规则或待后续处理，不列入已修复项。其中 #3、#4 仍要求有效的原号终态证据，不能因外部仓位归零或时间仅差 1 毫秒就放行。

| 等级 | 11 项回放与版本边界 | 源码 |
| --- | --- | --- |
| P1 #1 | 有活跃残腿时，同向共享合约的别组可抢先进入。挂单 45 秒加撤单 3 秒为名义窗口，不能当作阻塞上限。 | `portfolio-risk.ts:131–141` |
| P1 #2 | `cx-br` 只减回退排普通队。并发上限为 1 或 3 且其他组占满时，每轮 6001 毫秒，三轮零发送却消耗三次减仓机会，第四轮撤权。`cx-i`、`cx-h` 已豁免。 | `portfolio-risk.ts:144–161` |
| P1 #3 | 对冲未知 200 秒、三次查无，外部全平仍不可交接。普通 IOC 查无不满足 FOK 归档或冲突交接条件，不能推断零成交。 | `execution.ts:366–397,610–615,694–696` |
| P1 #4 | 已成 3000/10000，撤单终态早 1 毫秒拒核，原号回报追上才通过。满成另有容差。 | `evidence.ts:630–634,665–670` |
| P2 | 零头 700 × 0.0038469 低于 5，回退 70 万不整步。40 轮核仓 80 次，零发单，累计 1860850 毫秒。 | `generic-exec.ts:2467,2505,2568` |
| P2 | 三批各部分成交并回减，`done` 从 1 万增至 2 万、3 万，仍因进度重复停下。 | `generic-exec.ts:639,1751` |
| P2 | 平仓三笔各部分成交 1 万，减仓次数耗尽，余 1 万裸多。 | `generic-exec.ts:601,1004,2459,2639` |
| P2 | 只减意图落盘后，明确拒绝或确认未发仍耗次数。前置检查不扣。 | `generic-exec.ts:981–1053` |
| P2 | 仅结构化 WS 错误 100004 或 100007 在 3 秒内查 13 次、撤 1 次。普通 `Error` 在第 0、1、2 秒重撤。 | `client.ts:104,1482`、`generic-exec.ts:751,880` |
| P3 | 已配平 99000/100000，余量低于最小 2000，空转 40 次，零发单。 | `pair-pricing.ts:488`、`auto-resume.ts:767` |
| P3 | 零成交挂单缺均价，同毫秒别单均价可能造成进度倒退误判。错开 1 毫秒正常。 | `evidence.ts:35–55,139,361,656` |

| 等级 | 6 项静态核对，未回放 | 源码 |
| --- | --- | --- |
| P2 | 同组 ADL 发生时普通调仓或杠杆尚未决会撤权待核，先核清可继续。ADL 自身保护单另有保权快查。 | `adl.ts:2208,2361,2433` |
| P2 | 普通收盘首笔部分成交即写 `lastAutoNyDate`，当天不续。文档约定每日一次，KORU、EWY、NAV 另有复核。 | `rebalance.ts:608,963–1006,1568` |
| P2 | 调杠杆和换凭据独占写时会阻塞含残腿在内的新一轮执行，已发单不抢停。换凭据成功撤销旧绑定的续跑和 ADL 授权。 | `portfolio.ts:184,504–548` |
| P3 | 手动终态零成交累加 `consecutiveZeroFills`，到 5 阻断自动。直接拒单另作处理。 | `rebalance.ts:973–990,602` |
| P3 | 后台 ADL 满成沿用 `zeroFillStreak` 和 `partialStreak`，同步正常路径清零。 | `service.ts:2442`、`rebalance.ts:913`、`adl.ts:1157,1566` |
| P3 | 部分忙碌错误没有命令账。杠杆等已有拒绝记录，同一在途请求的 503 不应覆盖原记录。 | `portfolio.ts:518,531,535` |

### 共享合约调度（`3e2fcae6..3d420754`）

`node --test --test-reporter=spec test/crossex-portfolio-repair.test.ts` 使用隔离 SQLite、虚拟时钟和实际 `runAutoResume`。最初两个并发条件分别列项，修改前 7 项中 5 项失败。将两种并发合并到一个固定标题后，用 Node `registerHooks` 仅加载 `eb588919` 的 `portfolio-risk.ts` 对照，原版 2/6，修改后 6/6。`pnpm exec tsc --noEmit --pretty false` 和 `node --test --test-reporter=dot test/crossex-portfolio.test.ts test/crossex-portfolio-adl.test.ts test/crossex-multi-pair.test.ts` 均通过。

- P1 #1。Gate ETH 同向共享，另一腿分别为 Binance 和 Bybit。修复组距下一轮 0 或 250 毫秒，原号已核清，`unsettled` 仍为假。`enter` 让共享腿新开仓等待修复，配平后即使冷却也放行。两组同时修复互斥，不互等。未决、ADL、停发、账本故障和平仓保持原优先级。
- P1 #2。普通名额满载，并发 1 测 A 腿、默认 3 测 B 腿。`dispatch` 只对持有执行权且本批落盘、绑定授权与方向数量均相符的回退放行。两例均从排队 3 次、复核 3 次、发送 0 次、耗尽 3 次额度撤权，变为不排队、复核和发送各 1 次、只减 1 次、核仓归零，保留 15 秒冷却。手动、伪造、错号及撤权不获优先。单独将临发复核拖慢 6001 毫秒仍拦截 3 次，零发送并转人工。

### 调度独立审查与修复（`3d420754..a2c68307`）

P1-1（CX-REPAIR-HALTED）。ADL 监测写入失败可使执行器仅在内存停发。`3d420754` 的 `portfolio-risk.ts` 仅检查账本阻塞标记，仍让这个组合为共享腿修复让行。`service.ts:2380–2403` 的 `tick` 因而无法进入恢复分支、撤销授权和保存暂停。模拟另一组残腿退避 30 秒，写入恢复和重启后均仍为 `running`。

`portfolio.ts` 的轮询准入改将 `engine.dispatchBlocked()` 传给 `risk.enter`，同时考虑内存停发与账本阻塞。仅跳过对等待修复组的礼让，仍须等待已有执行者、账户独占写及未决委托，不赋予发单权。命令入口仍沿用原判断。`node --test test/crossex-portfolio-repair.test.ts` 通过 7/7，写入恢复及重启后均为 `paused`、无自动授权，零发单。

独立增量复审 `3d420754..a2c68307` 确认调度 P1-1 闭环，调度范围内无未处理的 P0、P1 或 P2。调度文件 7/7、关联用例 30/30、类型检查通过。若回退，须先确认暂停已落盘，核清共享合约上各组原号与持仓归属，按下节流程回到 `v0.429.1`。

## 验证与回退

- `3feee4bf` 基线。首次类型检查发现泛型推断为 `never`，修正后 `pnpm check` 两个项目、14 项架构和 3 项契约通过。`pnpm lint:ts`、`pnpm build:web`、`pnpm quality:test --risk R3` 16 个文件通过，定向集无完整计数。历史浏览器 5/5，上游修正的截断提示再验 1/1。
- 按固定差异新增标题运行四个测试文件，15/15 通过。重放可在 Windows 上以 `node --test --test-name-pattern='保活在途|保活异步|保活中收到|持仓滞后等待|通用首单|通用执行行情|Aster 启动|通用首腿已报|补差和只减|修复 IOC|自动只减回退|自动只减部分|回退单不得|回退原号同步|只减回退单' test/crossex-auto-resume.test.ts test/crossex-generic-recovery-speed.test.ts test/crossex-portfolio-adl.test.ts test/crossex-pricing.test.ts` 核对。补充回归在 `3feee4bf` 上通过 555/555。命令为 `node --test --test-concurrency=3 --test-reporter=spec`，传入 `test/crossex-{ws-cancel,ws-evidence,ws-residual,portfolio-account,ws-hedge,ws-capacity,ws-positions,r3-hardening,hedge-quality,generic-market-hedge,exec-r3-audit}.test.ts` 展开的 11 个文件。各批测试有重叠，不累计独立用例数。
- `3d420754` 上 `pnpm quality:test --risk R3` 整组复跑通过，FIX1 的两项失败已转绿。`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check` 均通过。
- 最终功能提交 `51b42248` 的 `pnpm quality:test --risk R3` 整组、`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check` 均通过。补充 16 文件回归通过 658/658，期间只补了本组之外的两个测试文件。用 `node --import=./scripts/test-stdout-guard.mjs --test --test-concurrency=4 --test-reporter=spec`，传入 `test/crossex-{generic-market-hedge,ws-cancel,ws-evidence,ws-settlement,ws-hedge,ws-fills,hedge-quality,r3-hardening,auto-conflict,portfolio-account,portfolio-handoff,open-auto-recovery,portfolio-ledger,ws-positions,ws-residual,exec-r3-audit}.test.ts` 展开的 16 个文件。
- 本记录截至候选提交前的审查与本地验证。Linux 候选预验、正式主线 CI 与签名发布按各自提交及工作流结果核验。
- 不接真实账户、探针或线上服务。回退至已核实签名和 9 件锁定附件的 [v0.429.1](https://github.com/hxx344/trading-platform/releases/tag/v0.429.1) 前停止所有任务，核清在途原号、两腿实仓及各组合归属，处理残腿或完成人工交接，备份账本和配置。无数据库迁移，不带未决订单降级。

~~~quality
{"reviewed":"51b42248d8b6e06cbfd18d42140f15094021eac7","findings":[
{"id":"CX-REFRESH","severity":"P0","cause":"crossex-refresh-deadline","file":"test/crossex-generic-recovery-speed.test.ts","title":"保活异步读取不能越过原始截止、确认期限、停发或变价，晚到成功不能使已过期挂单续期"},
{"id":"CX-FILL","severity":"P0","cause":"order-evidence-contradiction","file":"test/crossex-portfolio-adl.test.ts","title":"通用首腿已报满成但只有末笔量，重启前后均不得按较少成交的撤单结清"},
{"id":"CX-PENDING","severity":"P0","cause":"crossex-reduction-read-fence","file":"test/crossex-portfolio-adl.test.ts","title":"自动只减回退结算等同户私有读取，回号前逐笔和矛盾满成跨重启禁止少记及再减"},
{"id":"CX-LATE","severity":"P0","cause":"crossex-late-reduction-evidence","file":"test/crossex-portfolio-adl.test.ts","title":"自动只减部分成交后迟到逐笔按原号去重，跨重启遇反证撤权且保留已记减量"},
{"id":"CX-ID","severity":"P0","cause":"batch-order-alias","file":"test/crossex-portfolio-adl.test.ts","title":"回退单不得复用本批首腿或上一片受理号，跨合约同号与手动平衡不归入回退"},
{"id":"CX-REFUSED","severity":"P0","cause":"crossex-reduction-refusal","file":"test/crossex-portfolio-adl.test.ts","title":"回退原号同步拒绝后收到反证须撤权，重复回声不改变实际持仓和未决原号"},
{"id":"CX-QUOTE","severity":"P1","cause":"crossex-unused-market-dependency","file":"test/crossex-pricing.test.ts","title":"通用首单和对冲不等无关 OKX 资金费，任何一腿开仓容量失败仍拦截，纯只减不读容量"},
{"id":"CX-PEER-FIRST","severity":"P0","cause":"crossex-first-leg-peer-evidence","file":"test/crossex-portfolio-adl.test.ts","title":"同户别组先见首腿满成只可否决少报，回号前和回号后都保留原单，异户或异号不串单"},
{"id":"CX-FOK-IDENTITY","severity":"P0","cause":"crossex-first-leg-detail-identity","file":"test/crossex-portfolio-adl.test.ts","title":"双 FOK 首腿定向回报缺账户或同号错向纳入持久冲突，后到较少成交的终态不能结清"},
{"id":"CX-OTHER-CONTRACT","severity":"P1","cause":"crossex-projected-order-scope","file":"test/crossex-portfolio-adl.test.ts","title":"通用挂单回号前后遇同号异合约仍可按原号撤余，同客户号及身份不明继续阻断"},
{"id":"CX-WAKE-BUDGET","severity":"P1","cause":"crossex-position-retry-budget","file":"test/crossex-generic-recovery-speed.test.ts","title":"持仓唤醒保留三秒预算内最后一次复查，慢读和限频不能缩短观察或越窗抢查"},
{"id":"CX-FIRST-DISPUTE","severity":"P1","cause":"crossex-first-leg-dispute-closure","file":"test/crossex-portfolio-adl.test.ts","title":"二腿同量核清不能覆盖本批首腿争议，重启和无在途复查都保留人工核对"},
{"id":"CX-FILLED-ACK","severity":"P1","cause":"crossex-filled-ack-cancel-order","file":"test/crossex-generic-recovery-speed.test.ts","title":"首腿满成下单回执先查原号，查无仍撤余，矛盾终态待核，残缺或停发不延后撤单"},
{"id":"CX-REPAIR-ENTER","severity":"P1","cause":"crossex-residual-shared-entry","file":"test/crossex-portfolio-repair.test.ts","title":"核清原号后共享腿新开仓让出自动修复机会，退避期间也不能插入长挂单"},
{"id":"CX-REPAIR-QUEUE","severity":"P1","cause":"crossex-rollback-dispatch","file":"test/crossex-portfolio-repair.test.ts","title":"并发 1 和默认 3 的发单名额占满时仍即时只减本批残腿"},
{"id":"CX-REPAIR-HALTED","severity":"P1","cause":"crossex-protective-pause-admission","file":"test/crossex-portfolio-repair.test.ts","title":"共享腿残腿退避期间 ADL 写入失败的运行组可落盘暂停，重启不续跑"},
{"id":"CX-ORDER-HISTORY","severity":"P0","cause":"crossex-history-source-identity","file":"test/crossex-portfolio-adl.test.ts","title":"详情查无后定向历史严核首腿账户，丢回执、同行和重启后少报均按原号处理"}
]}
~~~
