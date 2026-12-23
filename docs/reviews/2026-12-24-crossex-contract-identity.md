# 合约价差带入 CrossEx 的合约身份

2026-12-24，R3。固定功能差异 `ba73fbaf..04191d8b`。改动 [报价元数据](../../src/vendor/perpetual-stream.mjs)及其[类型](../../src/vendor/perpetual-stream.d.mts)、[目录换代](../../src/monitor/perpetual-feed.ts)、[监控文档](../monitor.md#主盘合约结算身份2026-12-24r3)和下列三份测试。已核对回滚版 `v0.369.0` 为正式版且八件附件齐全。无配置或存储格式变更，回退前按既有流程核清在途交易。

## 复现和自审

- 旧版的 Hyperliquid 目录带 USDC 结算币，经过合并的报价没有该字段。原有手填报价测试通过，新的目录、推送、增量测试及同名换结算币测试在修复前失败。新实现从匹配的目录补充原生币名、结算币、对手币和合约类型，随增量撤回，保留原报价时间。
- [入口回放](../../web/test/crossex-entry.test.mjs)覆盖 INIT、BTC、HYPE、PURR、千倍合约、分市场排除与 Kraken 的 XBT。复核价格和资金费模式、盘口和标记价、双向链接。结算冲突或缺失时 Hyperliquid 仍拒绝带入，未放宽同名异物、目录唯一性、时效和只读校验。
- [采集回放](../../test/monitor-perpetual.test.ts)确认同名同计价合约换结算币时撤销旧盘口。Bybit 更换原生标的时不继承待广播费率，同合约正常更新周期仍沿用已有规则。未修改历史价格键、账户、委托、自动规则或权限。
- [浏览器回放](../../web/browser/monitor-loading.test.mjs)从列表和展开详情点击，按当前行的多空顺序还原两个完整代码。资金费反向用例清空开仓价差下限并指定正费差，保证选中负开仓价差那一行。另用现有 [CrossEx 落地测试](../../web/browser/crossex.test.mjs) 验证主盘只读、分市场冲突和缺规格时隐藏盘口。

## 独立审查与修复

首审在隔离上下文按 R3 只读核对固定功能差异，提出两项 P1，无 P0、P2。增量 `04191d8b..ca6627b1` 限于两处实现和对应测试。两个失败场景均先在修复前复现，再验证修复。

1. 同一 5 秒确认窗口内发生同价换约时，增量帧可能保留旧合约的时间。Kraken 的 XBT 与 BTC 都对应 BTC，目录切换时同价的过期盘口可能被当成有效报价。`diffPerpetualQuote` 在目录身份、历史身份或上市时间变化时发送所有变动的字段时间。入口测试回放 INIT 同价换结算币，确认盘口、标记价拒绝过期报价，增量拼出的报价与完整快照一致。
2. 远程订阅者曾在新目录到达后继续读到旧合约，直至下一批报价。`refresh` 先按每批 256 条的现有机制发送删除，再发布目录。采集测试使用 120 毫秒观察周期和远程订阅替身，确认新目录到达时旧快照已清空，首笔新行情前没有旧盘口、标记价和费率可用。

另一位独立审查者只复核上述增量、直接调用方和测试，两项 P1 均已闭环，无新增 P0、P1、P2。复审回放两种增量补丁及六类身份变化，在同步和定时观察模式下核实 519 份旧报价分三批撤回。自审另以 513 份报价回放，撤回批次为 256、256、1，首批新目录到达时旧报价为零。

## 验证

Windows 原生 Node 24.22.1。以下检查均通过。

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check`。
- 功能基线运行 `node --test --test-concurrency=3`，251 项通过。原生策略的三套归档矩阵默认跳过，另跑 `node scripts/test-native-rollback.ts` 全部通过。定向文件如下。

```text
test/monitor-perpetual.test.ts test/market-funding-ranking.test.ts test/funding-arb.test.ts
test/market-monitor.test.ts test/monitor-shared-reads.test.ts test/monitor-perpetual-funding.test.ts
test/monitor-perpetual-price.test.ts test/native-spread-strategy.test.ts
test/perpetual/price-history.test.mjs test/perpetual/equity-units.test.mjs test/perpetual/scanner-data.test.mjs
web/test/crossex-entry.test.mjs web/test/crossex-spread.test.mjs web/test/native-spread-form.test.mjs
web/test/perpetual/scanner-data-feed.test.mjs
```

- 生产构建和替身 HTTP 服务，Playwright 1280×800 与 390×844 共 4 项通过。未见 CSP 错误、页面横向溢出或 CrossEx 写请求。
- 增量修复后复用未变的页面构建，重新运行类型和静态检查、上述 4 项浏览器验收，以及采集、资金费排行、远程订阅、共享读取、价格历史、股票单位、CrossEx 入口、筛选数据订阅 8 份测试，152 项通过。
- 额外用内存目录与盘口走解析、合并、IPC、快照与链接还原。BTC 在 Binance、Bybit、OKX 的 USDT/USDC 以及 Gate、Aster、Hyperliquid、Lighter、Kraken、Bitget 共 12 份样例，跨所双向 126 组。86 组准确带入，其余 40 组含 Bitget 或 OKX USDC-SWAP，按原限制拒绝。

未连接真实交易所或账户，未操作服务器。Linux 全量验证与签名由正式发布流程执行。
