# 行情、双腿与资金费组合核查

2026-12-06，起点 `e9ab93b1`（v0.194.0），本地分支 `codex/audit-20261206-markets`。待协调会话独立审查。逐项读取 #14、#61、#65、#72、#73、#74、#103、#105、#106 的正文和评论。

## 变更前的边界

R3 涉及专用商品规格与资产来源共享读取的准入。基础资产与 XAU、CL、BZ 不符时拒绝该合约的规格，影响见 [金油模块](../goldoil.md)。资产层仅合并可识别的公共报价查询，带额外查询参数的请求按原地址、参数和调用方信号独立转交。未知查询仍由上游处理。回退至 v0.194.0 即恢复原准入条件，无库表或配置迁移。三所真实挂牌参数、历史账单归属和多账户规划起点另行核实。

R2 涉及行情的取消、目录生命周期、资金费组合的盘口时效、历史读取间隔及回补检查点。停服或配置变化时丢弃在途读数，恢复后从最后成功的检查点续读。回退目标同为 v0.194.0。

### 资金费组合增量复核（R2，基线 `f925e64f`）

已上市合约的资金费历史返回空段时，求解器可能把缺失的结算计作零费率。拟分别记录查询进度与待补范围，保留近期采集并按受影响窗口撤下年化。小时价读取器按本次目录倍率把合约价格折为每个基础资产单位的价格，现有库按基础资产拼接小时点。同名合约换代或参考来源变更时，新旧点的交界可能形成虚假小时收益。拟把采集进度和风险输入绑定到合约身份，重启后继续核对。

影响限于公开历史缓存、资金费年化与模拟规划的可用性。若回退至 `v0.195.0`，先停采并保留完整的 `fundingbook.sqlite` 备份，模拟账本、参数和规划历史须一并保留。旧版仍用原采集口径。交易所的实际发布延迟与换代时刻需另凭线上资料核实。

在 Windows 上用同一组离线替身加载基线的引擎、统计和 SQLite 存储，四个反例全部触发。30 天中缺两天时仍给出 1.344% 年化，完整数据应为 1.44%。八小时周期的一笔结算延迟超过两小时时，仍显示约 1.3867% 的短期年化。原报价恒为 100，目录倍率从 1 改为 10 后，旧版重启仍将 BTC 纳入风险，随后同一小时序列出现 100 和 10。仅改基础资产也会留下原 BTC 序列。作为对照，原报价随倍率从 100 涨至 1000 时，两次归一化的单价均为 100。

修复后，缺口按腿和 UTC 日持久化，普通采集和旧段重试轮换。一次只补回当日部分预期结算时，受影响年化继续空缺。替身覆盖了上市前、八小时低频空档、周期调整、零费率延迟发布、重启后先补后面的旧缺口，以及完整数据恢复后年化回到 1.44%。小时价、资金费和进度按目录身份核对。同名倍率、基础资产或参考来源变化后，缺少新数据时风险模型撤下该标的，取得足量同代小时点后自动恢复。首次接管匿名库、回滚采集后再升级的用例均保留原模拟持仓、参数与历史轮次。[引擎回归](../../test/fundingbook-engine.test.ts)、[采集器接线回归](../../test/market-monitor.test.ts)

Windows 原生离线回归共 64 项通过，含资金费引擎 45 项、统计与存储等 11 项、目录 5 项、行情接线 3 项。真实场所的历史深度、延迟分布与换代时间仍待实测。独立复核及发布由协调会话处理。

## 逐项结论

| Issue | 状态 | 当前证据及未完成项 |
| --- | --- | --- |
| [#14](https://github.com/hxx344/trading-platform/issues/14) | 可关闭 | Anthropic 已有停止守卫。新增用例先完成 Binance 报价和 K 线、停服、再释放其余腿。检查内存、SQLite、错误日志，重新打开监控后先显示原快照、成功轮后恢复实时。原有单腿失败仍按腿降级。见 `test/monitor.test.ts`。 |
| [#61](https://github.com/hxx344/trading-platform/issues/61) | 可关闭 | `test/fixtures/oil-service-books.ts` 经 `startService → prepareOil → openMonitor` 覆盖未配置、监控打不开、本机和独立行情客户端。原油、海力士都验了推送、停采、过期、异常回退与来源时刻。两者预览及原油任务发送前独立复核，写请求数为零。单独把 getter 固化为启动时快照、移除原油参数、移除海力士参数，三次都让本机和 IPC 两个场景因错误使用 REST 而失败。 |
| [#65](https://github.com/hxx344/trading-platform/issues/65) | 可关闭 | 2 MiB + 1 字节时取消流，两名调用者收到失败，下一次读取成功。Hyperliquid 账户来源和通用报价同轮只发一次公共 GET，账户 POST 各自发送，保留源观测时间。修复原油单读者迟迟不能取消、金油目录停服仍占用请求，以及带额外查询参数的 CoinGecko URL 进入公共合并。见 `test/{monitor-shared-reads,asset-shared-reads,asset-sources-hyperliquid}.test.ts`。 |
| [#72](https://github.com/hxx344/trading-platform/issues/72) | 部分 | 六种场景、三档规模、参考结果、SQL 和延迟阈值已进入默认测试。预算的独立评审、目标 CI 运行待协调会话完成。 |
| [#73](https://github.com/hxx344/trading-platform/issues/73) | 可关闭 | 在正式适配器覆盖异常规格后，协调会话另于 16:49:52（北京时间）取得三所公开 XAU 产品行，逐所核对数量单位、步长、状态、合约类型和上市时间，三项离线规格回归通过。OKX 目录没有独立的 USDT 名义下限字段。真实下单与账户权限未测。[金油模块第 6 节](../goldoil.md) |
| [#74](https://github.com/hxx344/trading-platform/issues/74) | 需求待验证 | `src/service/oil.ts` 给账户合计和金油任务净持有，`src/goldoil/held.ts` 保留未知成交标记，`OilPage.tsx` 与 `OilPnl.tsx` 提示 CL/BZ 含金油油腿。缺少按策略追溯成交、手续费、资金费和未分配金额的视图。仍需共用及独立账户的脱敏样例，核对部分成交、跨任务平仓、手工成交、缺账单和未知成交。 |
| [#103](https://github.com/hxx344/trading-platform/issues/103) | 可关闭 | `perpetualSource`、`createPerpetualMonitor`、实际历史读取器以及独立行情的本机 IPC 用例验证了结算费率、已收盘小时边界、重复行、前后时钟偏差和断线盘口。修复了停采仍读取、同主机同类并发请求间隔失效和迟到应答推进回补检查点。目录、单读者取消、停采与恢复、页面与组合共享限速均有回归。外部场所可提供的历史深度仍待实测。 |
| [#105](https://github.com/hxx344/trading-platform/issues/105) | 需求待验证 | `src/asset/positions-service.ts` 可只读取得持仓，`src/service/fundingbook.ts` 只装配公开行情，`src/fundingbook/engine.ts` 从模拟账本规划。仍缺稳定账户别名、模式、权益、可用保证金、快照时效及合约规格到规划起点的绑定。需两场所脱敏快照与部分失败样例，逐项对平。 |
| [#106](https://github.com/hxx344/trading-platform/issues/106) | 部分 | `openFundingBook → SQLite → 只读令牌 HTTP → MCP module_state` 已验空库、关闭/未配置、缺风险、权限拒绝、脱敏及写操作拒绝。51 轮中最近 50 个编号连续，能按编号读取第 1 轮，未知编号返回不可用。列表仍没有跨页接口，整段历史的分页验收待产品确认。 |

## 资金费组合六项 P1 的修复验证

固定起点 `014e3b3e`，R3。范围包括公开行情目录与历史 RPC、资金费采集窗口、SQLite 迁移、模拟账本结息和估值。失败恢复和回滚见[模块文档](../fundingbook.md)。本增量待独立审查。

| 复现场景 | Windows 本地替身与 SQLite 验证 |
| --- | --- |
| Bybit 九天窗口中少一个时点，Lighter 13 点缺失而 14 点已入库 | 基线给出 1.38667%，修复后撤下年化，补回后为 1.44%。13 点落在两小时重读区之前时，保留原仓和原游标，三天后逐笔结息，重复规划不重记。 |
| 七天统计窗口，带未结息持仓暂停八天 | 重启后回补至持仓游标。另以 102 天跨过日常清理期限，核实缺口、已收到的 14 点和最终总额。 |
| 历史读取失败后移出 BTC | 无缺口行时亦保留原现金、持仓、费用和轮次。恢复后先计两笔资金费，再生成原合约的平仓步骤。 |
| 回滚后只有一条旧格式进度 | 旧 Bybit 资金费写入只重采该腿，Lighter 原缺口和 BTC 小时价仍在。单独重写 BTC 小时价时，Bybit 资金费与 ETH 小时价保留。 |
| 单位与合约代码相同，已确认的上市日变化 | 冷启动即撤下旧风险输入，原 721 个小时价和 90 条费率不再参与。暂缺日期保留前次证据。本地和独立行情进程都拒绝换代期间的旧应答。 |
| Lighter 同名盘由编号 1 换到 2 | 原仓的估价与浮盈转为未知，不按 90,000 计费、结算或平仓。重启仍保留原账。编号 1 恢复后按 100,000 平仓；旧无身份账本只从已有的原合约绑定恢复。 |

资金费引擎、统计与模拟账本、求解器三个测试文件共 79 项通过。收紧损坏持仓字段的校验后，重跑相关旧库与恢复场景 5 项通过。行情进程接线 13 项通过，增加 Lighter 实际采集入口用例后单独执行该用例与在途 RPC，两项通过。另跑采集器及资金费排名的目录换代回归 5 项，通过后端 `tsc -p tsconfig.json --pretty false` 和 `git diff --check`。资金费 HTTP 正常入口在原生 Windows 首先遇到目录 fsync 的 EPERM，改用仅限目录 fsync 和空账户锁的测试替身后 1 项通过。该用例保留真实回环 HTTP 与 SQLite。

把四个资金费实现文件切换为固定基线的 Git 对象，运行同一套新断言。九日年化、区外漏行、八天回补、移出失败腿、局部迁移、冷库上市日和换编号估值七项全部复现失败。公开接口历史深度和真实发布时间仍须由外部证据核实。已落账的旧轮次不会自动改写。

## 审阅范围

- 行情与监控覆盖 `market/monitor-data`、`service/monitor`、`monitor/{anthropic,goldoil,market-readers,perpetual,perpetual-feed,shared-reads}`、公共资金费和价格历史读取器。核对了本机与跨进程启动、目录身份、数据来源时间、两边盘口的时间和在线状态、分页、取消与重启。
- 双腿覆盖 `service/{main,oil}` 的接线，`dual-leg/{pushed-books,market-reader}`、原油与海力士行情入口、关联规则、预览与提交前的盘口复核，及 `legs/{job-history,executor}`、`goldoil/held`、原油总盈亏、三所公开合约规格。Linux 账户锁、外部连接器和私有服务在专项服务用例中用替身隔离。
- 资金费组合覆盖 `service/fundingbook`、`fundingbook/{engine,store,http}`、只读路由及 MCP。另核对 `news/{feed,eqn}` 的推送代际、REST 补读及停服，`market/funding-ranking-data` 和 `funding-ranking/{rank,checkpoint}` 的时效、排名与快照恢复，运行对应已有离线测试。

## 金油归属查询的离线基线

Windows 10.0.22631，Intel Core i5-14600KF，Node 24.22.1，SQLite 3.53.4。以真实模拟成交生成记录结构，每 100 条任务插入 1 条金油，其余为原油。每条金油有两条操作，金油任务每五条中一条平仓。非金油背景只生成任务行。仓位网络读取使用固定替身，调用与 `GET /api/goldoil/state` 共用的 `goldoilViews().state()`。每次读取都与独立累加器核对逐任务截零、未知成交、归属数量和最近 20 个编号。

每个单元格为 p50 / p95，单位 ms，每个场景采样 20 次。冷读和重启重开执行器与 SQLite 连接，运行期间保持操作系统文件缓存。

| 历史任务数 | 冷读 | 热读 | 新增任务 | 修改旧成交 | 旧成交转为未知及恢复 | 重启 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 21.73 / 28.62 | 11.83 / 18.39 | 11.85 / 16.75 | 4.21 / 6.78 | 3.57 / 6.39 | 11.62 / 17.70 |
| 10,000 | 90.73 / 118.51 | 16.61 / 20.46 | 10.11 / 15.59 | 5.26 / 8.62 | 8.23 / 11.59 | 70.87 / 115.54 |
| 100,000 | 902.54 / 1489.24 | 37.32 / 42.26 | 33.05 / 60.96 | 39.58 / 56.38 | 27.57 / 42.01 | 734.91 / 971.64 |

10 万档冷读 / 热读 p95 的事件循环等待为 1489.31 / 43.57 ms，进程堆增量为 15.89 / 4.27 MiB，每次读取最多执行 2105 / 104 条 SQL。新增任务最多 107 条，旧成交或状态变化最多 106 条。事件循环指标测的是查询前排队到下一次 `setImmediate` 的间隔，SQL 计数覆盖同步 `get` 和 `all`。生产任务占比、操作数、历史成交与硬件差异都会影响延迟。

默认 CI 每场景采样 5 次，冷读和重启 p95 预算为 5000 ms，热读及三种增量为 1000 ms。增量 SQL 上限为 160 条，冷读与重启的上限为 160 加每条金油任务 2 条。预算用于发现数量级或重复查询的回退，仍待协调会话独立审查。完整复现在本机 PowerShell 运行：

```powershell
$env:GOLDOIL_SCALE_FULL = '1'
node --test test/goldoil-scale.test.ts
```

## 验证与回退

核心差异固定在 `e9ab93b1..cc3e71fb`。作者在 Windows 原生 PowerShell、独立临时数据库及替身 HTTP / WebSocket 上验证。测试涉及网络时，只允许回环 HTTP 和本机 IPC。后端 `pnpm exec tsc -p tsconfig.json --pretty false` 通过。

第一组 198 项通过。以名称略过 `monitor.test.ts` 中 2 项需要 Linux 服务进程的测试。

```powershell
node --test --test-concurrency=2 --test-skip-pattern='服务进程' test/monitor.test.ts test/asset-shared-reads.test.ts test/asset-sources-hyperliquid.test.ts test/monitor-shared-reads.test.ts test/market-monitor.test.ts test/monitor-goldoil.test.ts test/monitor-perpetual-funding.test.ts test/monitor-perpetual-price.test.ts test/fundingbook-engine.test.ts test/perpetual/funding-reader.test.mjs test/perpetual/funding-cex.test.mjs test/perpetual/price-reader.test.mjs test/perpetual/funding-history.test.mjs
```

第二组 121 项通过，包含三档规模的常规 5 次采样，及原油/海力士的四种服务启动场景。略过一项需要 Linux 账户进程锁的 OKX 服务测试。

```powershell
node --test --test-concurrency=1 --test-skip-pattern='服务启动（OKX 账户）' test/oil-pushed.test.ts test/dual-leg-market-reader.test.ts test/hynix.test.ts test/goldoil.test.ts test/goldoil-instruments.test.ts test/live-binance.test.ts test/live-bybit.test.ts test/live-okx.test.ts test/news-feed.test.ts test/market-funding-ranking.test.ts test/goldoil-scale.test.ts
```

下列定向检查分别通过 2、2、1、4 项。前两行含对已运行用例的复查及一个新增的同名合约换代用例，计数不与上两组简单相加。

```powershell
node --test --test-name-pattern='Binance 已返回|单腿失败只标出' test/monitor.test.ts
node --test --test-name-pattern='资金费组合直连采集器|在途历史读跨过同名合约' test/market-monitor.test.ts
node --test --test-name-pattern='资金费组合通过真实模块' test/mcp-readonly.test.ts
node --test --test-name-pattern='STRC 行情优先|STRC 缺 mark|行情监控的资金费新鲜|外所盘口点差新鲜度' test/apyx.test.ts test/native-spread-funding.test.ts test/var-screener.test.ts
```

固定代码之外分别做了七次临时故障注入。#61 的三种错误接线均使本机与 IPC 的推送断言失败。#103 分别移除价格时效判断、运行/目录检查、调用方中止信号、采集器停服信号，四次都触发直连接线用例的断言失败。每次均按原字节恢复，没有把变体提交。

作者自查的 P1 包括专用商品在错误基础资产下仍接受规格、部分盘口连接已断但报价仍被组合采用、以及重置或改参数后迟到历史可能推进成功覆盖。对应修复分别位于 `src/live/{binance,bybit}.ts`、`src/monitor/perpetual.ts`、`src/fundingbook/engine.ts`。P2 包括原油读取取消延迟、金油目录生命周期、同主机并发历史请求挤在一起、公共报价查询的准入与上述回归缺口。独立审查和统一 CI 由协调会话收口。

回退版本为 v0.194.0。数据库、配置与任务格式兼容，可直接按原版本恢复。回退会恢复较宽松的商品规格检查和此前的读取时序，已有历史中的未知成交须继续保留。#73 后续核对了三所公开目录，账户交易与账单未实测。Linux 与浏览器按统一集成记录验收。
