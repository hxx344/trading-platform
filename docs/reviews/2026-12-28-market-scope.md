# 行情、量化与期权审查记录

此记录从初查版本开始，文件位置按当时源码标注。提交号指向本批交付历史。最终基线、回滚版本 `v0.401.0`、跨批复核和平台验收见[总记录](2026-12-28-platform-wide.md)。

基线 `018fd29b`（`v0.396.0`），2026-12-28。Windows 原生 Node v24.22.1，临时 SQLite、固定时钟、行情和交易所替身。本文记录作者自审及模块验证，独立审查、统一类型检查、浏览器、CI 与发布由总审查记录汇总。未接实盘、凭据或真实上游，替身测试不能证明交易所返回时序或生产负载。以下位置按基线行号和函数名定位。

## 第 1 批　期权（R3）

| 页面和状态 | 输入至存储、反馈与恢复 | 自审结果 |
| --- | --- | --- |
| 期权链、执行台、持仓、组合执行 | `OptionsPage.tsx` 选择到期日、模式、数量与限价，`options-form.ts` 生成请求。预览和计划经 `module-http.ts` 进入 `engine.createPlan`。确认携带计划号和请求号，`startTask` 按账户、忙闲、合约、净价与风险复核。买腿先行，平仓只减，先存关联号再调用 `client`。逐笔台账、策略跟踪和任务进度由 `options.sqlite` 持久化，状态接口返回当前任务与历史。 | 修复 M01。核对部分成交、拒绝、停止、写入失败、重启恢复、累计数量和 L205 声明。 |
| M50、手动自定义、AI 组合与定时开仓 | 预览按模式核对方向、到期日、风险、对冲比例和已有持仓，`runHedge` 只按已核实期权成交计算 BTC 永续差额。未决任务阻止新计划，重启进入 `reconcileOnce`。AI 组合按组平仓，提案能否重开依赖确认零成交。定时开仓按 ISO 周和 UTC 窗口持久化。 | 修复 M02。核对同号、防重复、到期日冲突、非重叠组、停服与定时关闭。未启动外部 AI。 |
| 询价、收益 | `OptionsRfq` 创建、确认和取消由 RFQ 编号与写入回执关联。交易结果未知时保留阻塞，按原号核对。成交归组后按开平仓明细及交割记录计收益，`performanceTick` 补读缺口，过期持仓不补采。 | 相关 HTTP 和收益回归通过。未改变询价约定及历史交割归属。 |

- **M01 · P0，已修复，已独立复核。** `src/options/engine.ts:2060–2150,2603–2610,2679–2689` 与 `src/options/orders.ts:171–176`。实盘跟价和 IOC 路径未接入恢复所用的逐笔核验，零成交终态还会跳过采样。替身复现原计划买 1，撤单时实成 1，委托历史暂报已撤 0，逐笔已报 1。修复前撤单后逐笔查询 0 次、继续补买 1，持仓 2、跟踪 1，任务报告完成。正确余量为 1 − 1 = 0。现以共同的 `orderHooks` 处理挂单、对手价、兜底和恢复，未满成终态须与按编号去重的逐笔对齐，补单前重查。冲突保留原单未决，禁止补发和后续卖腿。修复后两条买翼总共发 2 单，目标腿实仓 1，重启再核两次仍只记 1。部分成交 0.4 且明细齐全时仍只补 0.6。对应 `test/options.test.ts` 的撤单时、等待期、尾页失败、明细缺失及晚到成交用例。原 IOC 丢回执用例将明细故障准确注入到 IOC，原单明细故障另验不发 IOC。
- **M02 · P0，已修复，已独立复核。** `src/options/engine.ts:2345–2367` 的 `settleHedge` 原只在最终落盘前检查 120 秒期限。替身模拟 1 张 Put 按 50% 对冲，永续实成 −0.5 BTC，5 轮实时与历史查询均在窗内查无，最后读取空成交页时跨过 121 秒，修复前判未发送并结束。现对每轮查单起止及成交核对均验窗口，期间出现的真实证据照常记录。测试 `test/options-hedge.test.ts` 验证待核、重启只查原单、回报恢复后结成 0.5，永续总共只发 1 单，窗后确实漏发仍能正常结清。

Windows 执行 `node --test --test-concurrency=1 test/options.test.ts test/options-hedge.test.ts test/options-taker-boundary.test.ts test/options-custom.test.ts test/options-ai-reopen.test.ts`。首次 205 项中 203 通过，隔离 HTTP 的 INSERT 场景遇到本机连接重置，关联父测试一并失败。单独重跑该场景与新增回归 10/10，重跑整个 `test/options.test.ts` 89/89。其余 4 文件复用首轮通过结果。回退前必须按[期权模块](../options.md)停发并核清在途和真实持仓，无需数据迁移。

## 第 2 批　行情、资金费与币种筛选（R2）

| 页面与操作 | 从输入到反馈 | 自审结果 |
| --- | --- | --- |
| 行情监控、原油、海力士、金油比、Anthropic、分所历史与提醒 | 交易所、区间和告警阈值由 `web/src/monitor` 传入 `/api/monitor` 下的 quote、exchanges、funding、alerts 接口。源价按各腿时间和闭合区间拼接，历史在 `monitor.sqlite`，缺失与过期显示断点，告警规则另存。 | 检查刷新与缓存、K 线对齐、导向和小时结算。海力士若两腿小时率为 0.04% 和 0.01%，以两腿等名义合计，做空净率为 (0.04% − 0.01%) ÷ 2 = 0.015%。无单腿补零。 |
| 合约价差、发现机会、资金费排行、年化与深度复核、模拟仓 | 行情采集按字段合并 WS 与 REST，`perpetual-spreads.ts` 同单位换算，盘口价差、费差及覆盖送至列表、排行和深度复核。固定顺序不改变有效报价。模拟仓独立保存。 | M03。验证分钟内跨结算、倒计时晚到与重连。原生资金费保护由 `src/service/main.ts` 的 `fundingQuote` 接 `src/native-spread/funding-guard.ts`，未修改私有保护或订单路径。 |
| 跨所资金费套利、交易所矩阵、详情、自选、提醒、跟踪及多腿求解 | 状态、详情与刷新由 `/api/funding-arb` 读快照。周期统一后算费差、成本、基差和深度，历史、跟踪与告警按标的和场所保留。多腿按可用资金、保证金与共同收益时间点求协方差，缺共同样本时排除，缺成本降级。 | M03、M04。复核现货占位、持有窗口、成本完整性、多腿组合、收益和容量排序。未调用外部告警。 |
| Var 筛选、观察列表、历史和回本 | `/api/var-screener` 以标的归一后查询快照，关联外所、盘口与费率。watch、funding-stats、history 使用持久化观察配置及分桶记录。 | M03–M05。只撤失效合约，缺失成本不达成完整回本筛选。历史正常桶不重写。 |
| 资金费组合的设置、行情、轮次、模拟账本与持仓对照 | `/api/fundingbook` 按所、账户和合约选择来源，历史覆盖与风险模型就绪后规划。确认按轮次，持仓对照只读，模拟账本以结算水位防止重复计费。 | M06。独立调用 `paper.accrueFunding`，数量 ±2、价格 100、费率 −0.0005，现金变化 −数量 × 价格 × 费率为 +0.1 和 −0.1。旧水位与未来样本排除，复读入账 0。页面方向与截图另见总审查。 |
| 币种阶段雷达、单币详情、采样、自选、标签、解锁及告警 | `/api/token-regime` 的 state、detail、search、sampling 与配置使用各所行情、K 线、OI、费率和补录事件。已闭合桶和当前桶分开，样本缺口随来源状态返回。 | M03。核对监控与公开回退、当前费率和价格独立、缺数据、历史采样、链上替身与通知冷却。未验证真实链上数据覆盖。 |

- **M03 · P1，已修复。** `src/vendor/perpetual-spreads.ts` 的 `normalizedFunding8h`、`src/funding-arb/{snapshot,venue-matrix}.ts`、`src/var-screener/external-funding.ts` 和 `src/token-regime/{clients,feed,perp}.ts` 原只看普通新鲜期，倒计时单独更新时，旧费率可进入下一期排行和筛选。Bybit 替身每小时 0.001，8 小时值 0.008，简单年化 0.001 × 24 × 365 = 8.76，即 876%。只剩 1 秒到期时仍可见，跨期后原先继续显示 876%，应为空。新增 `perpetual-funding-period.ts` 按费率和倒计时各自时钟识别首个已知结算边界，同时约束读取、快照和缓存。新费率先到保留，重连时仅有新倒计时不得恢复旧费率，真实零值正常恢复。未知时间不猜测结算。
- **M04 · P1，已修复。** `external-funding.ts` 币安解析已读取单行时间却丢弃于输出，`snapshot.ts` 继而以场所更新时刻续期。BTC 新鲜、ETH 已 299999 ms 时再前进 2 ms，原 ETH 仍出现。现按单行源时间计算费率和盘口各自期限，旧 ETH 剔除，新 BTC 保留，套利快照沿用同一时间。未提供单行时间的来源仍按既有响应时刻。
- **M05 · P1，已修复。** `external-funding.ts` 的 `pollAll` 原到 finally 才清缓存，`feed.ts` 的 `recordFundingBucket` 提前读取旧快照。预热空表后本轮历史回调为空，随后读取已有 BTC、ETH。现于历史回调前失效缓存，连续两轮 0.001 → −0.001 分别入当轮，不改既存历史。
- **M06 · P1，已修复。** `src/fundingbook/engine.ts` 的 `state` 原复用上次采集的当前费率与价格，同合约跨期、变价或停源仍报 8.76。现按当前同一合约的内存行情刷新展示，8.76 → 到期为空 → 新费率 0 → −4.38 → 停源为空。无新增历史查询和外部读取，轮次及已结算账本保持原值。

Windows 原生 `node --test --test-concurrency=2`。初轮 209/209。后续组合 332/333，单独复跑 `test/fundingbook-http.test.ts:11` 仍在 `src/data-dir.ts:36` 目录 fsync 触发 Windows EPERM，未到业务断言。其余最终 33 个文件 492/492，下列路径直接接上述命令。含第一批的询价、收益及客户端补充检查。

```text
test/market-funding-ranking.test.ts test/funding-arb.test.ts test/funding-arb-economics.test.ts test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts test/funding-arb-alerts.test.ts test/funding-arb-liquidity.test.ts test/funding-arb-strategies.test.ts test/funding-arb-tracking.test.ts test/funding-arb-basis-store.test.ts test/var-screener.test.ts test/var-screener-page.test.ts test/monitor-perpetual-funding.test.ts test/monitor-perpetual-depth.test.ts test/monitor-perpetual-quality.test.ts test/monitor-perpetual.test.ts test/fundingbook-engine.test.ts test/fundingbook-holdings.test.ts test/fundingbook-parts.test.ts test/fundingbook-solver.test.ts test/token-regime-alerts.test.ts test/token-regime-dex.test.ts test/token-regime-onchain.test.ts test/token-regime-perps.test.ts test/token-regime-sampling.test.ts test/token-regime.test.ts test/replay-quant-audit-token-regime.test.ts test/options-iv.test.ts test/options-iv-math.test.ts test/options-rfq.test.ts test/options-m50.test.ts test/options-performance.test.ts test/options-client-writes.test.ts
```

监控补充 170/171，`test/monitor-perpetual-paper.test.ts:82` 在 Windows 读取文件模式 0666，预期 POSIX 0600。两处平台差异保留原断言，待 Linux CI 核对。

```text
test/monitor-oil.test.ts test/monitor-hynix.test.ts test/monitor-goldoil.test.ts test/monitor-anthropic.test.ts test/monitor-funding.test.ts test/monitor-funding-history.test.ts test/monitor-exchanges.test.ts test/monitor-alerts.test.ts test/monitor-indicators.test.ts test/monitor-candle-cache.test.ts test/monitor-control.test.ts test/monitor-display.test.ts test/monitor-shared-reads.test.ts test/monitor-perpetual-metrics.test.ts test/monitor-perpetual-price.test.ts test/monitor-perpetual-paper.test.ts test/monitor-related.test.ts test/monitor-web.test.ts
```

## 第 3 批　快讯、异动与离线研究室

| 页面与操作 | 从输入到反馈 | 自审结果 |
| --- | --- | --- |
| 快讯、异动 | `NewsPage.tsx`、`NewsList.tsx` 以币种或关键词筛选。主频道经 `/api/news` 读取推送与 REST 核对，异动经 `/api/news/moves` 按需轮询。服务按编号与标题时间去重，只存内存，首屏主频道上限 100，异动合计 200。 | M07。验证失败保留、退避、限流、静默重连、过大应答、来源链接和关闭。重启从 REST 补页，无离线持久消息承诺。 |
| 研究室的离线回放、参数、历史与导出 | `ReplayPage.tsx` 选择数据集、策略、下单量、延迟和费用。通过 `/api/replay/datasets`、`run`、`runs` 载入录制、校验参数、按接收时间模拟并持久化报告。支持明细及 JSON、CSV 导出。 | 追踪 `format`、`recorder`、`datasets`、`strategies`、`engine`、`store`、`http`。验证同钟因果序、两腿步长、过期拒单、成交深度、期末残腿、乘数、费用、数据缺口、记录上限与异常中止。未见需要调整的计算。 |

- **M07 · P2，已修复，R2。** `src/news/eqn.ts:96–120`、`src/news/feed.ts:128`。REST 原仅校验时间可解析，替身把 7 号记录时间置于明日，比 8 号早进入队列却在排序中置顶，服务显示成功。现沿用推送的 5 分钟未来偏差上限，REST 过滤异常行而不改写时间。整页异常保留上次有效时间与内容，并报错。合法空页、偏差 299999 ms 和下一轮恢复照常工作。

快讯与回放首轮 `node --test --test-concurrency=2 test/news-feed.test.ts test/news-page.test.ts test/replay-sim.test.ts test/replay-quant-audit-replay-var.test.ts` 共 53/55。回放的两项 `test/replay-sim.test.ts:377,818` 在 Windows 临时目录联接清理时 ENOTEMPTY，无法确认完整断言结果，交 Linux CI 复核。修复后快讯两文件 30/30。第 2、3 批回退至 v0.401.0，无结构迁移，回退会恢复旧的时效风险。

## 第 4 批　独立复审后的增量整改

期权整改基线为 `c82e2adf`，资金费与雷达整改基线为 `0fa00f5c`。

基于复审时各模块源码定位。保留原测试中的资金约束和单原号采样合并要求，在故障注入后先验证失败，再验证修复。以下是作者增量自审，独立复核与最终兼容性结果见总审查。

| 复审项 | 故障证据及影响 | 整改及验证 |
| --- | --- | --- |
| M08 · P0，期权缺字段明细，R3 | `src/options/engine.ts:2543–2589,2687–2699`。原号已成交 1 的记录缺 `execFee`，台账解析失败只留见单标志。随后逐笔空页和撤单零回报触发补买 1，替身仓位为 2，授权数量仅 1。 | `c82e2adf`。缺费、空白费、明细未能入账时保留原号待核证据，未齐明细不能用于估算费用或解除未决。日志记录已见成交编号和数量，跨空页与重启，缺编号则不能凭数量猜测配对。完整明细补齐并与原单一致后只记 1。 |
| M09 · P0，期权撤单与慢采样，R3 | `engine.ts:2593–2607,2644–2649,2694–2699`。收益采样在撤单前取得空页并阻塞。撤单时实成 1，历史暂报零，释放旧页原本会把已成订单按零结束。 | `c82e2adf`。恢复时先等旧页收齐，再由有界查询独立核实实时委托、历史及新逐笔。旧采样在途时并发请求仍严格为 1，全部结束后总计 2。迟到成交先于历史时维持待核，原号回报恢复后只计 1。 |
| M10 · P1，结算源时截平，R2 | `src/vendor/perpetual-exchanges.mjs:351–370` 把 Bitget 独立结算应答时间当作盘口时间。`perpetual-stream.mjs:322,386` 把不同场所时刻截至同一接收毫秒，`perpetual-funding-period.ts:7–12` 只比较严格晚到。T−1 秒费率 0.001，周期 1h，结算推进到 T+1h 后仍显示 0.008/8h、年化 876%。 | Bitget 缓存独立保留结算接口时间。Bybit 等时刻和接收时钟截平时按已知结算边界撤旧。仅把比较改成含等号会同时误撤刚到的真实零值，新增反例确认后保留 `fundingVenueAt`，只在已校验的 5 秒容差内用于判断期次，原始 5 分钟时效不变。快照、矩阵、Var 和雷达均沿用同一依据，异常未来时钟不能续期。 |
| M11 · P1，雷达跨期只读，R2 | `src/token-regime/feed.ts:628–675,1066–1082,1124–1135,1178,1351`。结算前 1 秒发布后不再轮询，详情已撤，雷达仍把两所费率 0.002 与 0 合并成中位数 0.001、年化 109.5%、费差 219 个百分点，保留极端费率和费差标签。 | 只为普通有效期内会跨结算的行暂存各所费率与期限。缓存截止于首个边界前 1 ms，按未到期来源重算中位数、年化、费差、场所数、标签、强度、排序与候选数。第一所到期后中位数与年化均为零、无费差，第二所到期后费率缺失，价格仍为 5。未新增上游读取或历史点。 |

期权修复前，`test/options.test.ts` 的「同号实成」「撤前在途」「成交多次 503」三个断言均失败。修复后含既有零成交、分页、缺失及冲突场景 12/12。Windows 原生 `node --test --test-concurrency=2 test/options.test.ts test/options-hedge.test.ts test/options-taker-boundary.test.ts test/options-custom.test.ts test/options-ai-reopen.test.ts test/options-rfq.test.ts test/options-performance.test.ts test/options-client-writes.test.ts` 首轮 256/259。两项收益等待超时、一项本地 HTTP 连接重置，三项独跑 3/3，整文件重跑 `test/options.test.ts` 91/91，其余七文件复用首轮通过结果。R3 回滚与停发核对要求见[期权模块](../options.md)。

Bitget 时间表与 Bybit 等时钟两项先失败，误撤新零值的反序算例也先失败。雷达监控与纯 REST 两组均先复现陈旧聚合。调整后的新边界定向 6/6，另有跨所快照、Var 缓存 2/2。初轮扩大检查 267/268，`test/market-funding-ranking.test.ts:83` 本机 IPC 等待超时。核对 `018fd29b..origin/main` 在 `src/funding-arb` 变更的 feed 和 multi-leg 文件，仍使用现有快照与判龄接口，新时钟字段可选且不修改求解规则。

最终重跑 `node --test --test-concurrency=2 test/market-funding-ranking.test.ts test/perpetual/bitget-funding-schedule.test.mjs test/monitor-perpetual.test.ts test/monitor-perpetual-depth.test.ts test/monitor-perpetual-funding.test.ts test/monitor-perpetual-quality.test.ts test/funding-arb.test.ts test/var-screener.test.ts test/fundingbook-engine.test.ts test/token-regime.test.ts test/token-regime-alerts.test.ts test/token-regime-perps.test.ts test/token-regime-sampling.test.ts test/replay-quant-audit-token-regime.test.ts test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts` 共 284/284，包含上轮超时的 IPC 用例。此结果基于本工作树合并远端前的实现。未访问交易所、真实凭据、线上行情或生产存储。R2 部分可回退至 v0.401.0，无存储结构变更。

## 第 5 批　行情二审迟到费率（R2）

- **M12 · P1，基于 `0fa00f5c` 复现。** `src/vendor/perpetual-stream.mjs:284,356,389` 分字段保序使较新的旧期费率仍可更新上一条报价。`src/vendor/perpetual-funding-period.ts:16–20` 又把倒计时的本地接收时刻与费率时间比较，导致结算边界被忽略。用 `test/market-funding-ranking.test.ts` 的 Bybit 采集替身在 T 收到旧费率，周期为 1 小时，结算点 S = T + 1 秒。仍在 T 收到源时为 S 的倒计时，指向 S + 1 小时。T + 500 ms 时才收到源时为 T + 500 ms 的旧期增量 0.002。其简单年化为 0.002 × 24 × 365 = 17.52。修复前 S 时仍上榜，跨所快照保留失效腿，Var 筛选与组合仍显示上期费率，币种雷达保留过期的 219 个百分点费差。五条路径均先复现失败。
- 共享判断改为用有效倒计时证据、下次结算和周期确定本期起点。费率的有效场所源时早于本期起点时，到该点立即过期，与两条消息本机收取顺序无关。S 前 1 ms 仍可展示上期最后更新，S 的真实零费率能恢复，旧包重放不改值，仍在原时效上限后退出。
- 定向首轮 11/11。第一次扩大回归 274/286，发现仅有推算的下次结算、没有独立倒计时来源时，反推上一边界会误撤合法旧快照，影响历史归档、Var 和 Hyperliquid。保留原有断言，收窄到有独立有效倒计时证据的路径。缺少此证据时仍按明确给出的下次结算和普通时效判定。无配置或存储变更。
- 最终 Windows 原生 `node --test --test-concurrency=2 test/market-funding-ranking.test.ts test/funding-arb.test.ts test/var-screener.test.ts test/fundingbook-engine.test.ts test/token-regime-perps.test.ts test/perpetual/bitget-funding-schedule.test.mjs test/monitor-perpetual.test.ts test/monitor-perpetual-depth.test.ts test/monitor-perpetual-funding.test.ts test/monitor-perpetual-quality.test.ts test/token-regime.test.ts test/token-regime-alerts.test.ts test/token-regime-sampling.test.ts test/replay-quant-audit-token-regime.test.ts test/funding-arb-multi-leg-solver.test.ts test/funding-arb-multi-leg-http.test.ts` 通过 286/286。旧快照、真实零值、跨时钟、乱序、五分钟截止、重连、缓存和多腿求解均纳入。未改变策略、交易执行、私有盘口保护或历史账本，回滚参考[行情模块](../monitor.md)。
