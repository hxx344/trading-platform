# 期权写请求与跨所持仓快照核查

基线 `e9ab93b1`（v0.194.0）。本批负责 #13、#140 的离线复现与修复，以及 #142、#150 的需求核对。合并前的独立审查由协调会话完成。

## 变更前范围与回滚

- **期权写入（R3）**。核对 Bybit 创建、改单和撤单的拒绝分类、校时重发、委托身份及跟踪数量。校时接口失败时应保留原时间戳拒绝。改单回执与原委托冲突时应停止跟价、按原关联号核对，并用已有订单日志保存冲突。校时失败可在时钟恢复后重新发起任务，存在订单号冲突的未决委托须按原编号核实。
- **M50 永续对冲（R3）**。检查同一客户端的 BTCUSDT IOC 读取。如果早先已有匹配关联号的委托或成交，后一次空列表不能解除未决任务。重启后继续按原单查询，已见成交约束终态累计量，身份冲突须人工核实。旧版未决任务如保存了查到成交的提示，也须保留这份证据。回滚前必须核实未决永续单，v0.194.0 无法按新增证据约束结算。
- **资产持仓（R2）**。核对所有交易所与单所的等待接口、每日资产快照共用的三个读取槽位。目标是让同批排在后面的场所及时开始采样。单个场所读取失败、超时或被拒权仍通过现有状态和时间表达，各调用方沿用独立的等待期限。
- 可回退至 v0.194.0。拟议改动只涉及应用代码与替身，不迁移配置或数据库。若期权任务仍在运行，应先停止跟价并核对在途委托，保留 `options.sqlite` 的订单号、冲突标记和已记账数量。回退会恢复原来的排队和回执处理行为。
- #142 的两类实收返佣凭证、#150 的候选筛选快照，以及线上出现频次和交易所实际回包另行跟进。

### M50 永续复核后的修复范围（R3）

初版 `f4450893` 在此工作树对应 `54d0f720`。委托量为 0.5 BTC 时，身份吻合的 `Filled` 回报只报告累计 0.3 BTC，或成交明细可按关联号、合约、方向及成交编号归属 0.3 BTC 但缺交易所订单号，这两种情况都应立即把 0.3 BTC 写入 `options.sqlite`。前者仍须等可信终态，后者按成交编号去重。重启后少报的终态继续阻止新交易，身份相符且累计量足够的终态才可解除。订单身份或成交数量发生无法消解的冲突时保留待核对状态。

影响面为 M50 配套永续 IOC 的委托与成交读回、任务结算和恢复。误结算会低报用户须手动处理的永续持仓。可回退至本次修复前的 `582cd5e0`，正式版回退目标为 `v0.194.1`。回退前先核实未决永续单的实际成交，保留原 `options.sqlite`。历史上已结清且没有留存明细的任务，仍须凭交易所记录核实。

复现通过 Bybit 替身、实际 M50 引擎和 SQLite 运行。在初版上，重启后读到 `Cancelled/0` 和 `Cancelled/0.1` 时两项断言均失败，任务分别以未成交和部分成交 0.1 BTC 结束。修复后，在同样的回报下两笔各保留 0.3 BTC 并拦截新计划。同一委托随后报告撤单累计 0.30 BTC 时，两笔都自动结算为部分成交，每个场景只发送一次 IOC。重复成交编号、其他合约和反向成交明细均未计入。另行验证了缺成交编号、缺方向、缺下单量、累计超额和委托方向冲突时的恢复。

Windows 原生 Node 24.22.1 下，最终 `node --test test/options-hedge.test.ts` 通过 25 项，`pnpm exec tsc -p tsconfig.json` 通过。此前 `pnpm check` 通过，`node --test test/options-hedge.test.ts test/options-m50.test.ts` 通过 38 项。最后补充残缺字段的判断后重跑了永续测试和后端类型检查。前端与 M50 信号路径沿用此前结果。增量独立审查与发布由协调会话负责，实盘及外部通知未执行。

## 逐项结论

| Issue | 状态 | 当前证据与剩余验收 |
| --- | --- | --- |
| [#13](https://github.com/hxx344/trading-platform/issues/13) | 可关闭 | 已读正文和两条评论。原有 RFQ、跟价与发送前守卫用例覆盖部分校时场景。本批直接验证同一委托的两次 POST 业务字段完全相同，签名时间按校时结果更新。再次 10002、校时失败、发送前取消和重发结果未知均在限定次数内结束。改单 110001 后撤单再读到成交，先前已记 0.5，最终累计和跟踪各为 1，台账保留两笔各 0.5 的成交。 |
| [#140](https://github.com/hxx344/trading-platform/issues/140) | 离线验收完成，生产影响待验证 | 已读正文和最新等待接口评论。冷读的故障、修复和 HTTP 入口均已验证，时间见下表。真实账户发生日期、频次及线上影响尚无观测。 |
| [#142](https://github.com/hxx344/trading-platform/issues/142) | 需求待验证 | 当前按账户哈希保存成交与费率快照，分别计算预期自返 80% 和预期推荐返还 50%。实领 HYPE 数量与领币价格在页面内存中，现有导出只含后端成本数据。领取时间、原币及价格依据、分来源的到账进度、结算期成交覆盖与指纹、凭证去重和更正记录均待实现。仍需两期、两账户及缺价或部分到账样本验证，也需分别核实两笔收款与邀请关系。 |
| [#150](https://github.com/hxx344/trading-platform/issues/150) | 需求待验证 | 当前可按币种筛选当期 60–210 天候选，缺少双边报价时点差可为 null。每 15 分钟落盘、保留 90 天的是期限结构指标。固定筛选条件、逐合约原始候选、计算版本与完整性的保存和导出、按合约重放及两日对照仍缺。新增、退出、缺失三种用户场景尚待验证。 |

## #140 冷启动时间线

用真实 `createPositionsService`、内存 SQLite、替身权限与持仓接口、Node 模拟时钟，所有范围在第 0 秒入队。表中时间单位为秒，箭头两端为实际开始和完成时刻。两条 Binance 慢合约各读 10 秒，OKX SWAP 自身读 3 秒，公共等待上限为 12 秒。

| 实现 / EAPI 耗时 | Binance UM、PM-UM | Binance CM、PM-CM | EAPI | OKX SWAP | OKX FUTURES | 每日 / 全所 / 单查 OKX 返回 |
| --- | --- | --- | --- | --- | --- | --- |
| 基线 / 0 秒 | 0→10 | 0→0 | 0→0 | 0→3 | 3→3 | 10 / 10 / 3 |
| 基线 / 10 秒 | 0→10 | 0→0 | 0→10 | 10→13 | 10→10 | 12 / 12 / 12 |
| 修复 / 0 秒 | 0→10 | 3→3 | 3→3 | 0→3 | 3→3 | 10 / 10 / 3 |
| 修复 / 10 秒 | 0→10 | 3→3 | 3→13 | 0→3 | 3→3 | 12 / 12 / 3 |

修复后四个调用方共享七次范围读取，峰值为三路。慢 EAPI 场景中，12 秒时 OKX 持仓保留第 3 秒的采样时间。期权在等待读取接口显示 `loading`、`fetchedAt=null`，每日采样为 `stale` 且没有采样时间，第 13 秒的后续查询取到持仓。缺失组的归因保持未知，有证据的部分保留其金额。

真实本机 HTTP 另复现了单查 Binance 先到的顺序。仅做轮流排队仍会被已在途的三条慢读占满。多所配置下先来的单所调用现在最多占两路，另一所可以开始读取。会话、只读令牌、调用方断连、授权世代失效、凭据更换均经过替身测试。币安期权拒权会清空旧样本，其他合约沿用原有的错误状态和带原时间的历史持仓。

## 另外核实的执行缺陷

- **校时失败却重发**。原客户端收到校时 HTTP 503 时，只要正文报告成功并带有效时间戳，仍会再次发送。修复后校时还需 HTTP 成功，失败保留首次 10002 的明确拒绝。
- **改单回执身份未核对**。替身在同一关联号下返回另一个交易所订单号时，原引擎继续跟价并可按随后读到的旧单终态进入卖腿。现在复用委托身份核对，保留原订单号与冲突编号，已记的 0.5 继续保留，卖腿等待人工核对。
- **M50 永续重启误判未下单**。替身已经成交 0.5 BTC，原程序在完整成交列表、委托前页、成交前页或旧提示留有证据时，重启后遇完整空读均结算为 `not_sent`。现在每页先保存证据和可信的量，重叠分页按成交编号去重，拒绝低于已见数量的终态。相同成交编号的数量冲突会持续待核对。单个 IOC 在恢复中只发送过一次。已在旧版错误结清且缺乏原始证据的历史任务，仍须结合交易所记录核实。

## 实际审阅范围与运行证据

- 期权路径从 `web/src/OptionsPage.tsx` 的方案与确认，经过 `src/options/module-http.ts`、`src/service/options.ts` 到 `client.ts` 的签名写入和分页，以及 `orders.ts`、`engine.ts`、`hedge.ts` 的 GTC、IOC、RFQ、永续恢复与 `store.ts` 的 SQLite 记账。核对了 `src/live/http.ts` 的发前守卫、发后未知分类和 `src/options/listing.ts` 的完整分页。
- 资产路径涵盖 `web/src/AssetPositions.tsx`、`src/asset/http.ts`、`store.ts`、`positions-catalog.ts`、`positions-service.ts`、`positions-readers.ts`、`position-snapshots.ts` 和 `daily-positions.ts`。成交历史另用 `fills-service.ts` 的分所串行队列。需求证据取自 `src/varlighter/{store,entropy-cost,scalp-profit}.ts`、`web/src/varlighter/{VarLighterLive.tsx,varlighter-form.ts}`，以及 `src/options/{iv-math,iv-monitor,iv-store,iv-http}.ts` 和 `web/src/OptionsIv.tsx`。
- Windows 原生 Node 24.22.1，pnpm 11.25.0。`node --test test/options.test.ts test/options-hedge.test.ts test/market-options.test.ts` 共 79 项通过。调整成交数量累加和校时 HTTP 判定后，`node --test test/options-client-writes.test.ts test/options-hedge.test.ts test/market-options.test.ts` 共 39 项通过。最后调整永续提示与旧格式识别用的字符串后，重跑命中这两条路径的 7 项，全部通过。
- `node --test test/asset-positions-service.test.ts test/asset-positions-store.test.ts` 共 44 项通过。只读令牌的实际 HTTP 投影及多客户端断连 2 项通过。日归因文件 `test/asset-daily-changes.test.ts` 的 34 项已在本批前次检查通过，后续调整仅涉及发起持仓读取的顺序。
- 两项需求的既有能力用例共 6 项通过，覆盖 Entropy 多账户与返佣拆算、页面实收试算，以及 IV 筛选、候选计算与摘要重启恢复。五个受影响测试入口及其源码依赖按仓库 TypeScript 编译选项做局部检查，通过。
- 当前批次待协调会话在固定提交上完成独立审查与全仓类型检查。生产账户、资金操作和部署均未执行。页面代码没有改动，本批验收到本机 HTTP、业务服务和 SQLite 层。

可单独复跑上述故障序列与需求证据。

```powershell
node --test --test-name-pattern='期权改单遇到' test/options.test.ts
node --test --test-name-pattern='永续下单应答丢失|M50 永续保留' test/options-hedge.test.ts
node --test --test-name-pattern='冷启动的慢币安期权|持仓 HTTP 在 Binance' test/asset-positions-service.test.ts test/asset-positions-store.test.ts
node --test --test-name-pattern='真实持仓投影|HTTP 客户端断连中断 /api/asset/positions' test/read-token.test.ts
node --test --test-name-pattern='Entropy T3 自返|多账户隔离与汇总|cost sorting prefers|filterCandidates 按方向|iv-store：重启单调续录|buildCurrencyMetrics 正确聚合' test/dex-entropy-cost.test.ts web/test/varlighter-form.test.mjs test/options-iv-form.test.ts test/options-iv.test.ts test/options-iv-math.test.ts
```
