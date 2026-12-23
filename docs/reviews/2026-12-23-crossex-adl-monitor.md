# CrossEx ADL 连续减仓与持仓监测

2026-12-23，R3。功能基线为 `52924dc2..057b31d9`。自审及两路隔离作者上下文的只读首审覆盖执行恢复和订阅监测。涉及 `src/crossex/{adl,adl-stream,adl-outcome,ledger,rebalance,service,private-stream,client,types}.ts`、`web/src/crossex/{CrossExAccount.tsx,use-crossex.ts,crossex.css}`、`test/crossex-{execution,ws}.test.ts`、`web/browser/crossex.test.mjs`、[模块文档](../crossex.md#adl-连续减仓与持仓监测2026-12-23r3)和模块索引。

## 交易边界与自审

- 按 Codex Security 在固定差异与直接调用路径核对资金链路。只读订单连接限定已授权组合的两腿、UID、任务、连接代次和授权时刻，旧回调失效，私有连接写接口不对外提供。原单详情、历史和两腿实仓检查均保留，排名只影响读取频率及预警。
- 既有 23 个 ADL 风控及退避常量逐项对照无改动。同 UID 锁、唯一写者、L205、双读时间和 L054 持仓覆盖、单批名义额、价差和深度护栏、市价只减与原号采证继续生效。确认后的新事件按最早一笔计时，逐笔核实后按唯一原号计入累计上限。
- 仅按原号核查市价单，先持久化证据，冲突保留 pending、撤权并转人工，不开放查无归档。单笔超时与待核通过不同阶段的通知键区分。深度、敞口和执行指标仅由已有行情、账户快照与已核清成交生成，不产生写入授权。

## 已复现问题及回放

| 场景 | 旧行为 | 验收 |
| --- | --- | --- |
| 首次同侧 3 + 4 股、倒序到达 | 同轮直接转人工 | 一笔只减 7 股，两腿各 18 股。双侧、同号异量、超十笔、过期、原号异常无委托 |
| 普通调仓检查后保护单丢失回执 | 替身时钟下等待 28.7 秒 | 下一轮直接按原号查，不重发 |
| 首次查单即冲突 | 已停止核查仍显示恢复中 | 立即撤权并保留冲突原号 |
| 待核先行通知 | 完成通知被同键去重，耗尽后缺少接管提醒 | 分开记录待核、完成和人工接管 |
| 第 30 批回执丢失 | 实仓配平仍判超批数 | 核清后配平或超限停批，均不发第 31 批 |

## 独立审查与修复

首审按执行恢复、通道监测两路并行核查。相同根因合并记录。第二、三轮各由新的独立审查者按相邻提交差异、直接调用方和对应测试复核，新增的核仓条件按 R3 深审。

| 级别 | 首审发现 | 修复与用例（`057b31d9..1bf67cd4`） |
| --- | --- | --- |
| P0 | 推送先到、历史补回更早成交，可能按较晚事件放行首单 | `earliestAdlAt` 统一准入、重启、退避、临发、绝对期限和面板时刻，不切换在途订单绑定。`reverse-age` 验证越窗零发单 |
| P1 | 需人工核对时旧持仓可能误显已配平，同量换仓可能显示错误估算 | `adlEstimates` 在撤权待核时隐藏，授权期间复用 `adlPositions` 校验身份和时间。`manual-stale` 与真实解析器的 WS 替身覆盖 |
| P1 | 原号读取、双读或批后核仓时新增同侧事件，按旧数量误停 | `retryIfQueued` 先核对身份与数量，再重新核实原号和两腿。`overlap` 覆盖四个时点、身份变化及异常数量 |
| P1 | 未授权的同侧 7 + 4 只报 7 | `observe` 按同侧合计，冲突保留待核提示。`manual-stale` 断言汇总 11、通知一次且零发单 |
| P2 | 两笔详情不足以证明并发上限及跨组冲突优先 | `detail-bounds` 五笔峰值 3，首组临时失败且后组矛盾时停批 |

| 级别 | 第二轮发现 | 修复与用例（`1bf67cd4..b1e0250c`） |
| --- | --- | --- |
| P1 | 同侧新增时若单腿更新滞后，合法旧量也被判冲突 | 按腿核实时间和精确旧量，只进入原有退避。首次旧仓核清发 7，批后旧仓按 3、4 续减。时间回退、错误数量、更新后仍为旧量或新增成交时间不符均停批。见 `overlap-first`、`overlap-post` |
| P1 | 首单在 89.9 秒发出，90.1 秒批后核仓仍被当作首单拒绝 | 临发和批后按账本已结批数检查，保留整轮与绝对时限。`post-over-window` 单批和拆批均核清配平 |
| P2 | 重启和临发用例未分别隔离具体拦截点 | `reverse-age` 在重启后调度前核对撤权，`post-over-window-delayed` 模拟临发回调到 90 秒，断言零发送、无遗留意图 |

第三轮复核确认上述问题均已关闭，未发现新增 P0、P1 或 P2。独立复审复用主任务实测，不将复核计作额外跑测。

## Windows 原生验收

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-reporter=dot test/crossex-execution.test.ts test/crossex-client.test.ts test/crossex-r3-hardening.test.ts test/crossex-refusal-contract.test.ts web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs` 通过。后续调整排名读取后复跑 ADL 定向用例，未影响的跨模块检查复用。
- `node --test --test-name-pattern=ADL test/crossex-execution.test.ts test/crossex-ws.test.ts test/crossex-client.test.ts test/crossex-r3-hardening.test.ts` 通过。覆盖断线、重连、撤销、旧推送、原单缺失、合并、独立调度、两侧滑点、过期盘口和末批结清。排名慢读用例适配项目 TS 目标后单独复跑通过。
- `node --test --test-name-pattern="CrossEx ADL" web/browser/crossex.test.mjs` 通过 2 项。Playwright 替身页验证 1280 / 390、断线降级、盘口估算、敞口、执行时刻、恢复和人工提示。截图时保留原光标，避免浏览器测试工具插入内联样式，断言不放宽。
- `node --test test/crossex-client.test.ts test/crossex-execution.test.ts test/crossex-r3-hardening.test.ts test/crossex-refusal-contract.test.ts` 在首审修复后 226 项通过。另验普通 WS 登录复用、断连、迟到、成交与撤单 13 项和 `test/crossex-auto-resume.test.ts` 23 项通过。
- 用 `node --test --test-name-pattern="ADL 高韧性" test/crossex-execution.test.ts` 先复现跨窗及滞后误停，修复后通过。最终 `node --test --test-name-pattern=ADL test/crossex-execution.test.ts test/crossex-ws.test.ts test/crossex-client.test.ts web/browser/crossex.test.mjs` 31 项全过。最后一轮只改 ADL 临发、核仓和对应测试，复跑类型检查、静态检查与该专项，复用未受影响的前端构建及其余回归。
- 未使用 WSL，未连接真实账户、交易所、飞书或服务器。真实订单推送先后次序、成交延迟与滑点待授权实盘核实。全量测试、Linux 和签名由主线 CI 与正式发布流程验收。

## 回滚

已核实 `v0.359.0`（`52924dc2`）为正式版且八项附件齐全。先关闭 ADL、核清未决委托和两腿归属，再保留配置与账本回退。无表结构迁移。
