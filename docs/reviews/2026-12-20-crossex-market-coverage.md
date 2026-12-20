# CrossEx 五所行情核对与执行深度修复

2026-12-20，R3。功能区间 `dc8d98ac..1c26d8a3`，可回退至 [v0.334.1](https://github.com/hxx344/trading-platform/releases/tag/v0.334.1)。回退前暂停新任务，核清未决订单和残腿。没有配置或账本迁移，旧版无法提供本次行情修复。

## 范围与公开证据

涉及 `src/crossex/` 的 market、book-spec、books、maker-market、catalog、pair、types 和 execution、generic-exec、rpi、rebalance 的临发保护，以及 `web/src/crossex/` 的盘口、组合选择、状态请求和持仓展示。未改变交易协议、订单写入、账户归属或未决恢复。

在 Windows 上只读核对 [CrossEx 合约目录](https://api.gateio.ws/api/v4/crossex/rule/symbols) 与原生市场。以下为当时可选代码的目录对照，逐笔推送和 REST 另做抽样。

| 行情源 | 可选代码 | 结果 |
| --- | ---: | --- |
| Gate | 1,032 | 线性合约均能匹配，校验小数张标志及正乘数。BTW 的 CrossEx 和原生 WS 在同一源毫秒、同一价位均为 2.1 张，按 100 换算为 210 BTW。 |
| Binance | 810 | USDT 768、USDC 42。核对原生代码与步长，推送保持 20 档，显式不符的 REST 标识和 WS 交易对被拒。 |
| OKX | 828 | USDT 556 条用 SWAP。USDC 272 条原路径报 51001，改用唯一 X-Perps。BTC 与 EWY 的到期后缀不同，合约族、面值币和换算后步长均能核实。BTC USDC 两路同毫秒均为 4,745 张，按 0.0001 换算为 0.4745 BTC。 |
| Bybit | 910 | USDT 847 条含 6 条盘前连续交易合约，单独核对了这 6 条的盘口、标记价和费率。USDC 63 条均为 BASEPERP，价格与数量步长匹配。原生保留 50 档，CrossEx 公开订阅拒绝 20 档，按其支持的 1 档读取。 |
| Hyperliquid | 326 | 按空标签、xyz、para、io 获取唯一原生代码。原始 524 条单笔上限均为空，仅恢复现有格式支持的 326 条只读行情。禁止猜测上限和跨 DEX 回退。 |

合计 3,906 条，匹配遗漏为 0。继续排除共享合约解析器不接受的代码，包括 Hyperliquid 带冒号的别名、大小写特殊的代码与 Binance 非 ASCII 名称。Deribit、Lighter、Aster、Kraken 仍未接入，回归验证显式拒绝。未将目录比对当作逐合约可成交性验证。

## 独立审查与处理

首审以 `dc8d98ac..fb627cae` 为基线，按执行与页面分开，使用独立只读上下文和本地补丁风险评估。首次增量复审只看 `fb627cae..74c69d49`，最终增量复审只看 `74c69d49..1c26d8a3` 及直接调用点。最终独立复核确认 P0、P1 均闭环，P2 登记一项。

- P0-1　换规后旧 REST 盘口可能被新面值重新换算。按合约独立记录规格和失效时刻，应用到 REST、独立短腿、执行 WS 和发送前检查。复审发现缓冲中尚未消费的源时刻可能领先，最终将撤销界限延至本机观察时刻加允许的 1 秒时差。旧帧、同刻和只更新标记价都无法恢复深度。
- P0-2、P1-3　容量或风险接口失败不能掩盖已观察的面值变化。依据请求次序和来源时间拒绝迟到或高 Age 的冲突规格，重新确认后等待新源时刻。覆盖 `test/crossex-ws.test.ts` 与 `test/crossex-multi-pair.test.ts` 的交错回包、临发拒绝与首腿已成交处置。
- P0-8　调仓按双腿估值，非目标腿可以没有深度，仍须保证标记价属于当前原生合约。计算前与临发前各校验一次，名义配比对冲借用首腿标记价时同样复核。见 `test/crossex-r3-hardening.test.ts` 与执行行情测试。
- P1-4、P1-5　页面按完整合约保留 WS 及 REST 规格证据。冲突停显，断流不能恢复旧盘。Gate 规格变化同时撤销 RPI，普通空盘单独撤销。Hyperliquid 可信空侧保留源时刻，较早推送不能复活。见 `test/crossex-books.test.ts`、`web/test/crossex-form.test.mjs`。
- P1-6、P1-7　持仓表与汇总按完整 KORU 代码匹配标记价和资金费率。显式选择传统组合时按当前空腿附上预设，防止载入先前保存的其他组合。
- P2　调仓和通用开仓对冲的标记价临发回调尚无对应的持久化专项用例。本轮另用 Windows Node 24 内存替身核验。在调仓待发落盘后改变非目标腿规格，临发拦截一次、发单为零、待发清空。在名义开仓替身中模拟首腿成交但均价为空，并在对冲落盘后使首腿标记价失效，仅首腿有成交，任务保留待核对且未重发。两条实验通过。真实下单的 `client.ts` 要求正成交具备正均价。登记后续将两条变体纳入长期回归。

## 验证

- Windows 原生运行 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check`。
- `node --test test/crossex*.test.ts web/test/crossex*.test.mjs`。中途发现静态拒绝提示遗漏和同毫秒冲突用例未等到新时刻，已补齐提示及失败断言。最终 539 项全部通过。
- `web/browser/crossex.test.mjs` 受影响的 7 项场景在 1280 和 390 宽度通过，涉及双盘口、真实页面路由与替身账户、切腿失败、资费、组合目录、双边 Maker 及分批折算。
- 公开 WS 抽样主动断开后，五所 11 路均恢复更新。另验 Bybit BTC USDC 和 OKX EWY USDC 的重连。用公开行情与隔离账户复核 OKX BTC USDC 对 Hyperliquid BTC USDC、Binance BTC USDT 对 Bybit BTC USDC 的浏览器显示及限制。执行行情只读核验 Gate/OKX KORU、Gate/Bybit BTW、Binance/OKX BTC USDC。
- 未运行 WSL、实盘和真实账户。未连接或部署用户服务器。Linux 全量和正式版签名校验由发布工作流执行。
