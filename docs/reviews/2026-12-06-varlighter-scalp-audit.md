# DEX 剥头皮、录制与推送调度核查（2026-12-06）

对照基线 `e9ab93b1`（`v0.194.0`），核读 9 个 Issue 正文及 18 条评论。本文的「可关闭」指修复或回归已在模块分支验证，待协调会话审查并合入。交易与行情均使用替身，数据库为一次性 SQLite。

## 逐项结论

| Issue | 状态 | 当前入口、测试与剩余验收 |
| --- | --- | --- |
| [#141](https://github.com/hxx344/trading-platform/issues/141) | 可关闭 | `orders.ts` 区分明确拒单、正常 IOC 未撮合与未知结果；`scalp-live.ts` 按配对持久化异常预算。HTTP 和 WS 都覆盖整批额度拒绝、保证金不足、400/422/429、暂停后重启和只减原仓。查询确认零成交不重复计错，有成交照常结算。公开脱敏回执可核实整批限流形状，本平台实际频率和地址额度仍待实测。 |
| [#135](https://github.com/hxx344/trading-platform/issues/135) | 可关闭 | 正式剥头皮交易器授权等待期间仅变更 master，已保存的意图撤回，HTTP/WS 均零发单。恢复原 master 后验证 vault 与签名。另从正式引擎的主槽下单测速、子账户平仓入口交错发送，同签名者在同毫秒、时钟回拨和切钥再切回时共用递增 nonce，不同签名者独立。`test/dex-scalp-live.test.ts` |
| [#137](https://github.com/hxx344/trading-platform/issues/137) | 可关闭 | `engine.updateDepth` 在两场所各录满 10 个盘口后，由设置入口启用实盘。替身成交后停策略仍保留持仓名额，平仓后恢复录制盘口。退订同步慢价、恢复逐笔、总开关重开均可从旧游标读到先断点后首价，重复操作不重复订阅。`test/dex-ticks.test.ts` |
| [#138](https://github.com/hxx344/trading-platform/issues/138) | 可关闭 | 同一生命周期契约驱动 Binance 和 Arcus，两源保留各自的协议、核价与倍率用例。目录失败与失效、握手/静默超时、跨配对共用、同价首条、时钟回拨、工作实例重建和迟到回调均有验证。Binance 的 100 毫秒数量变化节流、Arcus 数量缺失、旧库与长期只读分页由专属测试交叉覆盖。`test/dex-reference-contract.test.ts`、`test/dex-binance-ticks.test.ts`、`test/dex-arcus-ticks.test.ts`、`test/dex-ticks.test.ts` |
| [#96](https://github.com/hxx344/trading-platform/issues/96) | 离线验收已齐，待协调判定 | 普通推荐和自适应同时到期的同步读取、空闲 WAL 检查点均已修复。168 小时回放、三标的七源、录制恢复、导出、慢 ACK 与跟踪平仓已在 Windows 原生组合负载验证。同一测量提交的录制关闭、开启两组分别完成 5,050 次判断，均守住推送与确认预算，采样窗内累计丢弃均为零。[组合测量及复跑命令](2026-12-06-dex-mixed-load.md) |
| [#93](https://github.com/hxx344/trading-platform/issues/93) | 待验证产品需求 | 本地 `tools/varlighter/backtest.ts` 支持 grid；剥头皮 Worker 使用只读事务及受限区间，页面 `VarLighterArb.tsx` 保存当前一次回测的结果。缺可命名并持久化的实验、固定样本和预热区间指纹、代码/模型/费用版本、不可比区间及跨实验对照。现有逐笔和信号只覆盖实际保留下来的数据。 |
| [#111](https://github.com/hxx344/trading-platform/issues/111) | 待验证产品需求 | 双腿实盘的 `live.ts` 会自动按原编号恢复未决单，并对已知余量只减仓；手动 close 拒绝 stuck，DISMISS 用于人工核对后结束，尚有 stuck 仓则 resume 拒绝。缺面向 stuck 的原账户/未决单/剩余量预检、与预览版本绑定的确认和可幂等恢复的只减仓接管意图。`test/dex-live.test.ts` 覆盖已有恢复路径。 |
| [#112](https://github.com/hxx344/trading-platform/issues/112) | 待验证产品需求 | `lead-store.ts` 存 run、事件、网格并滚动清理，`src/dex/host.ts` 和只读 MCP 已支持按区间分析、有限事件和抽稀序列。`test/dex-lead.test.ts` 覆盖跨段、断线和真实分析 Worker。缺带 run/分段、算法/字段版本、单位、指纹及截断信息的有界导出包和独立离线复算入口。 |
| [#119](https://github.com/hxx344/trading-platform/issues/119) | 部分 | `RecordingPanel.tsx` 和 `recording.update` 已有总开关、分场所开关、币种名单、保存失败恢复和磁盘状态。`tick-store.ts` 仍固定保留 7 天，容量上限 20 GiB、磁盘剩余保护线 2 GiB。剩余为用户可设的有界保留期、缩短前按币种/来源预览影响、确认/取消及重启验证。 |

## 拒单、身份与录制恢复

- 在 `v0.194.0`，明确拒单和普通未成交都走 `done(0)` 清除连续错误。修复后，配置阈值为三次的回放中，初始开仓后最多发三笔被拒的增仓反手，每次间隔至少一秒。暂停跨重启保留，下一次反向信号只按原持仓余量平仓，手续费和订单归属守恒。持续拒绝平仓时，十次只减仓后转人工。本地授权查询、意图写盘持续失败也在增仓预算内；绑定变化及开仓守卫按各自流程退出。官方文档与公开交易所回执作为分类依据。[错误类型](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/error-responses) · [地址限额](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits) · [脱敏回执](https://github.com/freqtrade/freqtrade/issues/10960)
- 两种参考源实测均能在断线后、下一轮维护前因更新配对而重连。原实现把恢复的同价首条直接接在旧段之后。两者现于断线时标缺口，首条前先写断点。
- 同一套契约还复现了停用再启用且接收时钟回拨时，新价排在旧游标之前。两场所实盘优先级回归也复现了这类排序错误。修复将新观察到的接收时间行在写入线程内按库末行续编。生产者各自核对批号，保留重放原始主键的幂等语义。Var 仍按原来源时刻续录。已有历史中遗漏的断点和报价无法回填。

## 推送与推荐负载

测量使用 Windows 10.0.22631 x64、Intel Core i5-14600KF（20 个逻辑 CPU）、Node v24.22.1。基准提交为 `881bb296`，优化提交为 `7b78f73e`，逐组独立进程串行运行。每配对 4,320 行分钟样本，固定 72 小时，每侧盘口 5,000 档，手续费为 0、名义金额 100 美元。1/20/50 个配对分别使用 RH 与 Lighter 的 1+1、10+2、10+5 条深度腿。各配对共用订阅，符合每场所 10 个盘口上限。每组从正式 WS 消息进入引擎，断言有 101 × 配对数次判断，交易替身调用次数为零。

一次突发先跨过整个十分钟推荐缓存和一分钟错峰窗口，随后进行 100 轮热缓存突发。表中时间单位为毫秒。「排队等待」是入队的 `setImmediate` 因整批同步工作实际等候的时间。到期轮每组只有一个观测，分位数仅用于热缓存样本。读库计时包含把查询结果转换为运行时数据的时间。完整记录包括各阶段帧数、事件循环等待及推送回调 p95/p99/最大值、进程 CPU、采样 RSS 和 SQLite 含 WAL/SHM 字节数。[测量明细](2026-12-06-dex-push-baseline.csv)

| 配对数 | 场景 | 到期排队·修复前 | 到期排队·修复后 | 热缓存排队 p95 / p99·修复后 | 到期读库·修复后 |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | 空闲 | 50.05 | 18.64 | 0.16 / 0.39 | 7.14 |
| 1 | 持续信号被挡 | 55.57 | 30.07 | 0.37 / 0.69 | 9.76 |
| 1 | 一笔双腿持仓 | 66.21 | 24.02 | 0.35 / 0.56 | 9.54 |
| 20 | 空闲 | 1151.99 | 639.98 | 1.45 / 3.49 | 302.15 |
| 20 | 持续信号被挡 | 2154.43 | 376.02 | 3.26 / 4.04 | 193.76 |
| 20 | 一笔双腿持仓 | 1308.49 | 415.11 | 4.43 / 5.76 | 206.26 |
| 50 | 空闲 | 2722.05 | 1336.84 | 1.35 / 2.05 | 680.63 |
| 50 | 持续信号被挡 | 4557.26 | 956.09 | 7.92 / 10.06 | 509.15 |
| 50 | 一笔双腿持仓 | 3235.98 | 929.24 | 4.25 / 4.62 | 478.56 |

复现命令为 `node scripts/measure-dex-push.ts <1|20|50> 0 <idle|blocked|held>`。正常负载以整轮排队用时达到默认开仓信号至提交的 2,000 毫秒作为超限筛查，返回码 1。该筛查衡量单批同步任务是否用尽时间预算。实际交易所确认延迟属于此次离线测量的适用边界。修复前四组越线，修复后九组均未越线。`node scripts/measure-dex-push.ts 1 2100 idle` 在修复前后分别测到 2162.58 和 2134.44 毫秒，均返回 1。

双流推荐查询现在一次按主键定位抽样时刻，只取时段、乘数与两个公开金额档所需的价格。窗口和错峰仍在原时刻生效。对不等间隔、有断档和缺金额档的样本比较，两个金额档全时段/分时段的统计与原抽样后计算完全相同。Var 早期两表合并、通用样本导出和持仓开平逻辑沿用原入口。[等价性测试](../../test/dex-spread-hotpath.test.ts) · [基准脚本](../../scripts/measure-dex-push.ts)

## 实际验证与回滚

| Windows 原生命令或选集 | 结果 |
| --- | --- |
| `node --test test/dex-orders.test.ts` | 32 项通过。 |
| `node --test --test-concurrency=1 test/dex-scalp-live.test.ts test/dex-livekeys.test.ts test/dex-hyperliquid.test.ts` | 49 项通过；将空数组断言改为发单次数后，两个 master 用例单独复测通过。 |
| `node --test --test-concurrency=1 test/dex-ticks.test.ts test/dex-binance-ticks.test.ts test/dex-arcus-ticks.test.ts test/dex-reference-contract.test.ts` | 最终写入与回滚版本兼容路径共 62 项通过。 |
| `node --test --test-concurrency=1 test/dex-spread-hotpath.test.ts test/dex-live.test.ts test/dex-lead.test.ts test/dex-scalp.test.ts test/varlighter-local.test.ts web/test/varlighter-scalp-form.test.mjs` | 推荐读取优化前，157 项通过，覆盖原有持仓恢复、领先分析、回测及页面表单。 |
| `node --test --test-concurrency=1 test/dex-spread-hotpath.test.ts test/varlighter.test.ts` | 推荐读取优化后，99 项通过。 |
| `node --test --test-name-pattern '录制|backtest|回测' web/test/varlighter-form.test.mjs web/test/varlighter-arb-form.test.mjs` | 命令报告 4 项通过，涵盖录制状态及回测表单。 |
| 继承项目 `tsconfig.json` 的 `pnpm exec tsc -p` 局部检查、`git diff --check` | 本组改动入口及其依赖通过。全仓类型检查及固定差异独立审查由协调会话执行。 |

风险定级为 R3（剥头皮增仓暂停及双流推荐输入）和 R2（逐笔录制）。回滚基线为 `v0.194.0`，无需更改配置或数据库结构。旧版能读取已暂停的配对与原未决单号；恢复运行前应核对拒单原因及持仓。回滚后复用旧拒单策略、旧录制游标和旧推荐读法。此分支仅本地提交，待协调会话统一审查、合并和发布。
