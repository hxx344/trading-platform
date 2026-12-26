# Apyx 钱包历史、Morpho 借还与跨链成本

2026-12-26 · R2 · 只读采集、独立归因库和页面。可退回已发布的 `v0.388.1`，旧程序忽略新增的记录和游标字段，回退后的旧估算利息不能用作对账依据。

## 范围和方法

功能基线 `b80d6505..0107fa89`，增量 `0107fa89..81adc7ce`、`81adc7ce..5045d6b7` 和 `5045d6b7..035146a8`。作者对照旧核算、协议事件、重放和导出自审。独立审查者各用隔离上下文，只读固定差异及直接相关调用和断言。

- `src/service/analytics/external-arb/` 中的 sync、schedule、store、types、ethereum-sync、wallet-evidence、wallet-history、wallet-page、wallet-receipts、bsc-history、wallet-ledger、morpho-interest、attribution，以及 `src/service/analytics/export.ts`。
- `web/src/analytics/ExternalArbPanel.tsx`、`web/browser/analytics.test.mjs`、`test/analytics-external-arb.test.ts` 和 `test/analytics-wallet-history.test.ts`。
- [模块说明](../analytics.md)与[索引](../module-index.md)。无交易写入、凭据、授权或部署变更。

旧算法按钱包把稳定币收入和支出抵扣，包含非借还、结清后流出和可能缺失的期初余额。截图差额可由 1,595,690.54 − 1,513,947.29 + 80,000.00 = 161,743.25 复现。回归以隔离账本证明只靠旧缓存不能认定利息。新账按目标市场和借款人的整数份额重放，结清后才确认该周期利息。跨链结转要求唯一的同钱包双端证据，LP 部分撤回按份额分摊。

## 独立审查与修复

| 编号 | 核查结果与处置 | 回归场景 |
| --- | --- | --- |
| P1-1 | 81adc7ce 按撤回份额释放 LP 本金 | USDC 分批退出，按实际时段计入 |
| P1-2 | 81adc7ce 直接换币保留来源成本 | apxUSD 换 apyUSD 后卖出 |
| P1-3 | 81adc7ce 校验重叠、分页和重读。复审复现缺普通交易后费用归零、跨源截断漏记后续借款。5045d6b7 核对交易身份、Gas 和全部已见未提交记录的出现次数 | 空页、单块满页、限流、重启、方法与顺序冲突、还款先满页、LP 超过两轮回执预算 |
| P1-4 | 81adc7ce 借还与钱包进度不齐时标记待核，净额与费用留空，混合交易另列利息 | 直接借款缺事件、跨时段、日志缺失、混合兑换及 JSON 导出 |
| P1-5 | 81adc7ce 按交易续读 BSC。复审发现近期密集成交会在新一轮卡住，5045d6b7 核对重叠时间和哈希后复用回执 | 101 笔近期成交跨批，后续连续两轮无重复抓取 |
| P1-6 | 81adc7ce 拒绝编号重复、身份冲突和同块顺序不明 | 有日志编号的重复与无编号的同额拆单 |
| P1-7 | 81adc7ce 隔离无关奖励及无活动钱包。复审发现活跃钱包的无关借款可阻断结清，5045d6b7 区分直接 USDT 借还 | 无关空投、同钱包另借 USDT 后结清目标 USDC |
| P1-8 | 81adc7ce 约束原始币种、数量及方向 | 重复消息、不同钱包、混币与相差 1 wei |
| P2-A | 81adc7ce BSC 未折算 BNB Gas，标注部分口径 | BSC 交易的覆盖提示 |

第三轮在 P1-3 中复现两种情况。转账先于普通交易返回时，后补的交易序号改变了原流水摘要。空 methodId 对应的 input 方法变化也可能漏检。暂停原方案后独立复核设计并在模块文档记录新契约。035146a8 将原始流水次数、可补属性与账本投影分开，分页重叠和跨轮续读使用相同的原始字段和方法解析。新增测试覆盖跨源补齐、同块顺序冲突、拆单数量不足、空方法和选择器的同轮与跨轮变化。

重新对齐后的独立增量审查核对了 ethPage 和原 syncEthereumAddress 两条调用路径，在 Windows 原生复跑 6 项测试，并用内存库验证缺页、冲突与恢复。P1-3 的两项续读问题均关闭。合计无遗留 P0、P1 或 P2。

## 验证证据

Windows 原生、隔离 SQLite、替身网络和浏览器。功能基线 107 项归因测试通过。首次并行验收的移动端刷新等待超时，单独复跑通过。

- `81adc7ce` 通过 `pnpm check`、`pnpm build:web`、112 项归因测试、`node --test web/browser/analytics.test.mjs` 两项。核对 1280 / 390 宽度的钱包同步、结清明细、待核状态和时段选择。
- `5045d6b7` 通过 `pnpm check`、`node --test test/analytics-wallet-history.test.ts` 14 项及 `node --test --test-concurrency=3` 展开 `test/analytics*.test.ts` 共 116 项。前端输入未变，复用上轮构建与浏览器结果。
- `035146a8` 通过 `pnpm check` 和相同命令的 119 项归因回归，其中 17 项钱包专项。前端输入未变，构建和浏览器结果复用上轮通过的版本。
- 未用 WSL。全量验收及签名由发布提交的主线 CI 和发布工作流把关。没有读取真实服务或用户服务器，未核实该钱包的具体利息和成本。首次同步耗时、历史来源可用性以及无法关联的跨链或多仓流水需以升级后显示的进度及待核提示为准。
