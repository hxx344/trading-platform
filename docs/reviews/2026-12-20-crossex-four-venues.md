# CrossEx 四所公开行情接入

2026-12-20，R3。主线 `68607123`，可回滚到 [v0.335.0](https://github.com/hxx344/trading-platform/releases/tag/v0.335.0)，已确认正式版和 8 件附件。先暂停新增任务并核清在途委托、持仓与残腿。无需数据迁移。旧版无法选择这四所，仍有显式非法杠杆合约可能回退到 KORU 的问题。

## 范围与核对口径

`src/crossex/` 的 types、pair、catalog、market、public-adapter、linear-books、lighter、kraken、book-spec、books、maker-market、guards、generic-exec、rebalance、service、client，`web/src/crossex/` 的选择器、双盘口、状态、账户与调仓展示，CrossEx 前后端及浏览器测试。只读选择复用现有登录和 SSE，不加交易接口或配置。未变更持仓归属、原号查撤、未决核对、同 UID 锁和唯一写者。

从 [CrossEx 合约目录](https://api.gateio.ws/api/v4/crossex/rule/symbols) 筛选在售永续，按完整代码、报价币和原生规格逐条对照。核对当天新增 1,086 个，另保留 Gate 1,032、Binance 810、OKX 828、Bybit 910、Hyperliquid 326，合计 4,992 个。数量随上下市变化。逐条对照覆盖目录，逐档推送和费用另行抽样。

| 交易所 | 匹配 | 核对依据与样本 |
| --- | ---: | --- |
| Deribit | 160/160 | [USDC 线性永续](https://support.deribit.com/hc/en-us/articles/31424969384605-Linear-Perpetual)、[聚合频道](https://docs.deribit.com/subscriptions/orderbook/bookinstrument_namegroupdepthinterval)、[资金费规则](https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications)。拒绝反向合约。BTC、EWY、1000SHIB 实取盘口为标的数量。正指数 `1.0e4` 解为 10,000，连续结算不显示虚构时点。 |
| Lighter | 180/180 | [WS 协议](https://docs.lighter.xyz/api/websocket)、[资金费](https://docs.lighter.xyz/trading/funding)。BTC:1、ETH:0、SOL 公开盘口。交易端上限为空保留空值。当前小时预估仅来自有效 market_stats，核对上一期已结算。REST 逐单盘口无源时刻，标注请求时间。 |
| Aster | 553/553 | [v3 行情](https://github.com/asterdex/aster-skills-hub/blob/main/skills/aster-api-market-data-v3/SKILL.md)。核对 USDT 保证金和报价、LOT_SIZE 和 PRICE_FILTER。BTC、币安人生和牛来实取，包含 5 个中文合约。 |
| Kraken | 193/193 | [Unified WS](https://docs.kraken.com/exchange/api-reference/unified-ws/book)、[校验和](https://docs.kraken.com/exchange/guides/websockets/book-checksum-v2)、[线性多抵押合约](https://support.kraken.com/articles/4844359082772-linear-multi-collateral-derivatives-contract-specifications)。核对 PF_XBTUSD、ETH、FLOKI、PEPE、AAPLX，12 个负精度标的按原生数量增量换算。FLOKI 同价位 53,419 批对应 53,419,000 币，校验和先按原值计算。 |

## 审查与处理

首审固定 `ab9a1a90..18cc90d4`，由隔离的行情、交易边界和页面三路独立只读审查。主线同期发布 v0.335.0，按规则无冲突同步，`git range-diff` 确认原功能及首修分别等同 `f6229130` 和 `4f658815`。两路复审只看 `f6229130..4f658815`，再次复审只看 `4f658815..d28614d3`。第三轮发现跨窗口序号相同或较高的旧缓存仍可覆盖新盘，暂停原方案、独立只读重新规划后，按合约保存本轮起点，在合并与展示两处隔离上期帧，末轮检查 `d28614d3..e5d89e34`。按 Codex Security 固定差异风险检查，在本地追查外部输入至解析、执行和写出，核对凭据及账户边界。插件扫描器未能识别非裸工作树，未产生托管报告，使用 Windows Git 确认基线与变更范围。未使用 Daybreak。

- P0　杠杆命令显式传入非法合约会误用旧三所 KORU。仅缺省值兼容旧命令，空值、数组、错所等均拒绝。`test/crossex-execution.test.ts` 核对零写入。`test/crossex-r3-hardening.test.ts` 核对四所预览、开平计划、调仓、客户端发单和调杠杆拦截。
- P1　Deribit 与 Aster 保留 REST 和 WS 序号，拒绝重放及撤盘后回填。首次复审复现序号在 6 秒到期时使原先被拒的快照重新生效，改以新快照源时刻区分重置，覆盖 5,999、6,000、6,899 毫秒和新基线。见 `test/crossex-books.test.ts` 与 `web/test/crossex-form.test.mjs`。
- P1　明确关市、规格失效与增量错序不得沿用旧深度。坏增量撤销界限涵盖源时间允许领先的 1 秒。Lighter 100 单同价不完整页不证明撤盘，旧资金费不能由新标记续期。见四所盘口测试、`test/crossex-kraken.test.ts`、`test/crossex-lighter.test.ts` 以及前端 20 秒边界断言。
- P2　后续请求清理过期响应并保留在途合并。只读组合说明持仓摘要范围，账户净值单位一致，混合组合补验 Gate 在 B 腿时的独立 RPI 撤销、持仓单位和回切。账户读取失败时同样显示标的单位。
- P2 登记　既有 `service.ts` 命令摘要仅含顶层字段，复用同一调仓配置请求号、只改嵌套组合或开关时可能回放旧的成功回执。不会应用新配置或开放交易。后续单独处理嵌套稳定摘要与旧账本回执兼容性。

末轮独立复核两所、两个方向、连续三次断流和新基线推进，共 24 组内存回放通过。P0、P1 已清零，遗留 P2 仅上列调仓摘要。

## 验证与限制

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check`。同步后 `node --test test/crossex*.test.ts web/test/crossex*.test.mjs` 560 项通过。首轮失败的 Aster 强刷复用规格、Deribit 盘口与标记时效测试已修正。首次增量复验表单与 Kraken 41 项，最后一次复验页面 36 项，含跨窗口同号、较高旧序号和再次断流。
- `web/browser/crossex.test.mjs` 受影响的 10 个场景，生产包、隔离账户、Chrome 1280 与 390，含四所双向选择、五档、资费、断流恢复、切换及原五所交易保护。最终复跑受影响的双盘口、持仓及新增场景。无横向溢出及 CSP 异常。
- 使用公开 BTC 永续数据主动断开四所连接后均重新收到新盘口。另在生产包 Chrome 与未绑定账户的隔离替身上通过真实目录选择两组 BTC，1280 和 390 双向换腿，共 8 腿，逐项比对五档价格和数量、源时刻、标记与费用。实测曾出现 Lighter WS 断流、Deribit REST 过期，随后恢复。该公开浏览器实测在主线同步和最后序号边界修正前完成，未对全部合约逐个跑浏览器。
- 最终 `e5d89e34` 复验 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、36 项表单与 3 个浏览器场景通过。公开 BTC 再接入页面的序号和盘口选择函数，主动断开后 Deribit、Aster、Kraken、Lighter 分别收到 35、61、47、63 个不同源时刻的可用推送，均未给出交易规则。
- 未用 WSL、真实账户、真实交易服务或服务器，未下单。Linux 全量、签名、摘要和附件锁定由正式版工作流把关。
