# Bitget 四腿并行开平与市价对冲验收

2026-12-24，R3。交付基线 `e7a63233`（v0.377.0）。回滚前先停止新增挂单，逐户核清所有在途原号、成交差额、归属和残腿，保留账本及凭据备份，确认无本次市价未决后再使用 [v0.377.0](https://github.com/hxx344/trading-platform/releases/tag/v0.377.0)。旧版没有并行任务的恢复语义。

## 范围与审查方法

- 范围包括 `src/exdiv-arb/bitget-koru/` 的账户适配、合约规格、定价、费用、风险、持仓、执行与账本，`web/src/exdiv-arb/` 的表单、确认与进度，离线开发替身、模块测试、浏览器和模块文档。交易账户导入、旧 OKX 兼容和权限边界不变。
- 实施会话与验收隔离。首审按执行恢复、交易所契约及页面两路独立只读检查，基线 `33e14715..5184a940`。首修和复审为 `5184a940..f910100f`。开发期间主线增加 Bitget 统一账户，用户明确授权保留双方能力并解决冲突。变基后功能和首修分别为 `79e1fd77`、`076023cc`。集成范围另审，独立复核受影响的调用点与失败用例。
- 资金边界按 Codex Security 固定差异检查。复核账户归属、预览绑定、双组额度、查撤、原号持久化和重启，不操作真实账户或更改线上服务。

## 首审与增量处理

下表路径省略 `src/exdiv-arb/bitget-koru/` 与 `test/exdiv-bitget-koru-`。完整用例名见对应测试。

| 级别 | 触发与影响 | 修复和离线核验 |
| --- | --- | --- |
| P0 | 另一组先读到挂单，迟到的异号或拒绝回执留下活动单 | `order-runner.ts` 仅按已核实原号查撤，保留冲突。见 `parallel.test.ts` 两种回执及末笔成交 |
| P0 | 挂单列表的累计量高于滞后终态，误判零成交 | `engine.ts` 和 `order-runner.ts` 保存累计下界，逐笔与撤余后再核对。见 `parallel.test.ts`、`orders.test.ts` 的 3 股反证、屏障和重启 |
| P0 | 市价单核验耗尽 Maker 的撤单时间 | `order-runner.ts` 留出有界查撤与复查时间。见 `orders.test.ts` 慢请求 |
| P0 | 重启只剩委托意图，首次查询失败后活动单无人撤余 | 取得写权和账户锁后按原号查撤，仍查无则保持待核。见 `engine.test.ts` 两所首次查无、查询异常和持续查无 |
| P0 | 只按第一档估值漏掉多档越限，或一跳涨价就无法对冲 | `pricing.ts`、`execution.ts`、`engine.ts` 和 `paired-runner.ts` 逐档检查，双方为允许的价格变化预留额度，并按保守金额切批。见 `depth.test.ts` |
| P0 | Binance 市价最低名义按盘口误放过标记价不足的增量 | `pricing.ts` 和 `paired-runner.ts` 按标记价核对，同一原单小额累计，不上取整。见 `parallel.test.ts` |
| P0 | 合约处于交易中但已限制开多或开空 | `market.ts` 和 `execution.ts` 按方向筛选，挂单时复查，保留只减。见 `market.test.ts`、`parallel.test.ts` |
| P1 | Bitget 合法小写 usdt 导致订单无法核实 | `clients.ts` 仅对币种做大小写规范化，错误币种仍拒绝。见 `clients.test.ts` |
| P1 | 可用保证金为零时配平仓位被开仓额度挡住 | `parallel.ts` 在只减时保留用户限额，不要求新增保证金。见 `parallel.test.ts` 零可用与存量护盾 |
| P0 | 拒单后才看到同号活单，追价前可能漏撤 | 在 `c3a86429` 中补上同户完整身份匹配、撤余与冲突留存。见 `parallel.test.ts` 的逆序和跨合约迟到原单 |
| P0 | 价格恰等于允许滑点时，浮点误差把可用深度判成零 | `execution.ts` 使用十进制整数比较。见 `depth.test.ts` 和 `pricing.test.ts` 的买卖边界，104 涨至 104.26 可对冲，104.27 停发并保留未配平量 |

## 统一账户整合与恢复复核

- 对 `076023cc..c3a86429` 独立复审，分订单归属和交易所契约两路。核对 V3 合约规格、委托方向、逐笔和账户实际杠杆，两组首单发出前按完整组合共同复核。覆盖 `src/service/domain-assembly.ts` 传递的凭据版本、独立账户与导入账户，保留同号异主阻断。见 `uta.test.ts`、`market.test.ts`、`clients.test.ts` 和 `parallel.test.ts`。
- 上轮逆序拒单与滑点边界两项已复核。集成审查发现人工核单的并发读可能在持仓先失败时提前返回，迟到的挂单回报以旧副本覆盖下一笔入账（P0）。启动待接管账户长期没有匹配凭据时，定时刷新和告警可能一直被跳过（P1）。另一项 P0 是统一账户用最后一档上限估算容量，可能把当前杠杆不能到达的档位也计入。暂停合入，经独立只读补规划重新约定单笔证据收集和监控的先后次序，同时重订统一账户的可开上限。
- 核单按同一原单的完整读取周期处理。先保留当前与相邻原号的有效反证，再处理持仓失败。挂单列表不能作为直接入账的依据。待接管凭据不足时保留原单，退出锁后仅在有效状态下继续行情、其他账户与告警观察。
- 统一账户按实际杠杆可用的连续档位计算开仓容量，预览、实际发单、试算和压力同口径，不修改账户杠杆。核对 [Bitget 统一账户下单说明](https://www.bitget.com/zh-CN/docs/uta/websocket/private/Place-Order-Channel)、[经典合约订单](https://www.bitget.com/docs/catalog/classic-contract-trade/classic-contract-trade) 和 [Binance USDⓈ-M 合约过滤器](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/common-definition)。

- 最后增量 `c3a86429..43b34e24` 由独立审查者按以上三项复核。`order-runner.ts:883–914`、`engine.ts:3648–3665` 限定挂单分页回调的有效期并逐笔重读，核对查撤对象，重启后仅记一次。`engine.ts:3955–3983,4012–4031` 保留错版凭据的待接管原号，缺户时清除失效流水，失租仍阻断。`pricing.ts:606–625` 统一可开上限。见 `engine.test.ts`、`orders.test.ts`、`uta.test.ts`、`pricing.test.ts` 的交错返回、重启、连续错版与分档限仓断言。
- 合入范围 `e7a63233..43b34e24` 共 36 个文件，含 `src/service/domain-assembly.ts` 及 `scripts/dev-exdiv-arb.ts`。复审确认全部问题已修复，未决 P0、P1 均为零，无待登记 P2。

## 验收

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check`。集成版运行 `node --test --test-timeout=90000 --test-reporter=spec test/live-bitget.test.ts test/exdiv-bitget-koru-*.test.ts test/l205-arbiter.test.ts test/native-spread-venues.test.ts web/test/native-venue-account.test.mjs web/test/funding-arb-portfolio.test.mjs web/test/bitget-koru-form.test.mjs`，325 通过，5 项 POSIX 权限用例留给 Linux。桌面及手机浏览器四腿、账户与资金费率 12 项通过，复跑四腿 2 项通过。复看设置、开平预览和分组进度截图。
- 独立离线替身对经典和统一账户分别跑两种挂单所、单合约及两份护盾。延迟一组的回执后另一组仍可发单。偏离上限 1350、恢复 340、单批 3000 USD 时，开平过程中按替身参考价重算的最大绝对偏离为 1349.6745 USD。两方向带仓切换后，旧预览失效，先平 40% 再全平。
- 同一笔挂单成交 5、8、17.98 股，对侧三次等量市价对冲，未等整单成交。KORU 零成交时另一组已成 13.74 股但回执迟到，对冲后跨所净差额为零。拒单后迟到的已核同号活单实际撤销，冲突待核。多档越帽和错误方向限仓均为零发单，反向限制和只减正常。
- [集成版 Linux 预验](https://github.com/hxx344/trading-platform/actions/runs/51529766834) 在 `c3a86429` 通过，含五片单测、五片浏览器和常规安装验收。未使用 WSL，未操作真实交易所、凭据、实盘服务、探针或服务器，不保证市价单的最终成交价。正式发布由主线同版本 CI 和签名工作流把关。

- 最后增量在 Windows 原生复跑 `pnpm check` 和 `node --test` 对应模块，执行与原单、并行 130 项，深度 11 项，定价与统一账户 42 项，共 183 项通过。页面输入未变，复用上一轮构建与浏览器结果。独立替身设置当前杠杆 25× 时拒绝超过 500 USD 的开仓，零发单。改为 5× 时开仓成功，恢复到 25× 后可只减退出。
- [最终候选 Linux 预验](https://github.com/hxx344/trading-platform/actions/runs/51531247294) 在 `43b34e24` 通过。19 项成功，含五片单测、五片浏览器及常规安装验收，另有三项按工作流条件跳过。未涉及安装与部署激活逻辑，未触发完整 systemd 验收。
