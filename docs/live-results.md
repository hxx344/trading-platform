# 实盘记录

用户在服务器上运行后导出的结果（只读导出数据库、飞书发件箱与服务日志），这里只记结论；原始导出不入库，账户号与地址不写入本文件。时间为北京时间。

## 活跃待实测分级总览表（v0.392.2）

截至 `v0.392.2`，下表共登记 **71 项**：其中 **61 项为活跃待实测**，**10 项为已下线归档项（不再执行）**。为避免高风险实盘验证与纯只读/实网观测混杂，按风险与资金边界分为三档：

- **P0（30 项｜实盘资金/下单/授权/对冲）**：涉及真实资金下单、链上授权、双腿对冲、nonce/滑点保护或 L205 同账户隔离；离线替身已覆盖协议与失败路径，**必须等用户显式实盘授权后按最小资金/最小张数分批验收**。
- **P1（13 项｜私有账户只读/凭据鉴权/零成交探针/返佣对账）**：涉及真实账户私有只读接口、凭据续期、只读令牌脱敏、账本去重、双周返佣对账或远价零成交测速；**不产生主动建仓敞口**，可在用户接入真实只读/专用凭据后优先销项。
- **P2（18 项｜生产实网行情/逐笔录制/长跑遥测/模拟盘观测）**：纯公开行情流、代理连通性、磁盘增长、事件循环延迟或模拟盘参数校准；**无需实盘资金授权**，升级生产服务器后经页面与只读 MCP 直接观测即可回填消项。

> 第 55 项起为 v0.306.0 之后新增的主要核验项，结论仍以替身测试为准；CrossEx KORU 已实盘运行，但未按下表逐项留证，因此不销项。`docs/mev.md` 等模块文档内未建档的核验项，实测时按同一口径追加。

| # | 级别 | 待实测条目（对应下文小节） | 所属模块 | 替身/自动化覆盖 | 为何需等线上/用户授权 | 建议最小资金验收步骤 |
| --- | :---: | --- | --- | --- | --- | --- |
| 1 | **P0** | OKX 执行（O5，`oil.md` 第 10 节） | 原油/海力士（`oil`） | 已覆盖（`test/live-okx*.test.ts`） | 真实 OKX `clOrdId` 查单、51603 保留期、PostOnly 拒单与 50011 限频无法离线复现 | 最小 1 张 `CL/BZ` 开平各 1 笔，核对查单、撤单延迟与 `bills-archive` |
| 2 | **P1** | 只读 MCP（`mcp.md` 第 5 节，v0.69.0） | 只读 MCP（`mcp`） | 已覆盖（`test/mcp-readonly.test.ts`、`test/read-token.test.ts`） | 需真实线上数据核对 512 KiB 体量、跨机 Tailscale 访问与零明文泄露 | **0 资金**：签发短期令牌经 Tailscale 调全量只读工具核对脱敏与体积后吊销 |
| 3 | **P0** | 对冲腿本地追价（O8，`oil.md` 第 13 节，v0.65.0） | 原油（`oil`） | 已覆盖（`test/oil-chase.test.ts`） | 需真实盘口核实 PostOnly 追价成交率与 10s 超时 IOC 补齐及 `openOrders` 表现 | Binance/OKX 最小 1 桶开平 1 笔选“本地追价”，核对 2s 改价与超时补齐 |
| 4 | **P2** | 行情监控金油比（M-2f，`monitor.md`，v0.74.0） | 行情监控（`monitor`） | 已覆盖（`test/monitor-goldoil.test.ts`） | 开发机访问 Binance 451，需服务器实网确认 `exchangeInfo`/K 线缺口与飞书告警 | **0 资金**：部署后在 `#/monitor` 金油比页核对三腿合约、15s 对齐并测 1 档阈值告警 |
| 5 | **P0** | 期权 M50 均线择边（`options.md`，v0.99.0） | 期权（`options`） | 已覆盖（`test/options-m50.test.ts`、`web/browser/m50.test.mjs`） | 需真实 Bybit 账户核实非周日期权限价单受理、保证金偏差与换边减仓 | 先 0 资金核对 08:15 UTC MA50 信号，再以最小张数卖 1 笔并测 1 次 reduceOnly 平仓 |
| 6 | **P0** | M50 同时开 BTC 永续（`options.md`，v0.137.0） | 期权（`options`） | 已覆盖（`test/options-m50.test.ts`、`test/options-hedge.test.ts`） | 需核实真实 Bybit 统一账户权限字段与期权+BTC 永续 IOC 同步成交及差额补仓 | 先查只读 `query-api` 与 `BTCUSDT` 规格，再以最小仓位执行 1 笔带永续开仓 |
| 7 | **P1** | DEX 价差场所账户只读（`dexspread.md` §12.13，v0.101.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-accounts.test.ts`、`test/dex-keys.test.ts`） | 需真实持仓态核对 HL `unifiedAccount` 与 Lighter RH USDG 资金口径及密钥热撤 | **0 下单**：`--set-dex-keys` 录入后对照三所官网核验余额/持仓，再测移除降级 |
| 8 | **P0** | DEX 价差实盘下单（`dexspread.md` §13，v0.102.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-live.test.ts`、`test/dex-orders.test.ts`、`test/dex-lighter-signer.test.ts`） | 真实 WASM 签名、`sendTx` nonce、`cloid` 查单、低于最小额只减仓与单腿回补须实盘核验 | 在 `#/varlighter/ready` 设最小额（`$20–$50`）跑 1 笔双腿开平并核对签名器摘要 |
| 9 | **P1** | DEX 价差账户资产与历史（`dexspread.md` §14，v0.108.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-accounts.test.ts`、`test/dex-entropy-cost.test.ts`） | 需真实成交样本核实 Lighter 费用单位、`pnl` 口径、`positionFunding` 正负号与限流余量 | **0 新增资金**：小额实盘产生首笔成交后在 `#/varlighter/accounts` 逐笔对照官网 |
| 10 | **P1** | DEX 价差账户并入资产账本（`asset.md`，v0.110.0） | 资产账本（`asset`） | 已覆盖（`test/asset-dex-spread.test.ts`、`test/asset-sources-lighter-account.test.ts`） | 需真实主网/RH/HL 账户验证 `total_asset_value` 折算与同地址跨模块去重不双算 | **0 下单**：接入凭据后于 `#/asset` 点「刷新资产」核对总权益与零明文地址残留 |
| 11 | **P0** | Lighter 私有 WS 与实盘执行优化（`dexspread.md` §19，v0.113.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-live*.test.ts`、`test/read-token-dex.test.ts`） | 需真实 Lighter 私有订单流、1× 紧平衡缩量、2 bps A 腿窄滑点与并发只减平仓验证 | 设 `1×` 最小额开平 2–3 笔，核对 WS 终态延迟、1500ms 回退与 MCP 脱敏 |
| 12 | **P2** | DEX 价差一档改取盘口与下单路径去阻塞（`dexspread.md` §20，v0.114.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-spread-hotpath.test.ts`、`test/lighter-book-top.test.ts`） | 需生产行情流长跑观测盘口重订频次、事件循环延迟与每小时清理对确认 P90 影响 | **0 新增资金**：结合观察或既有运行，对比 `/api/host` 延迟与 `#/varlighter/ready` 执行质量 |
| 13 | **P0** | DEX 价差执行质量（`dexspread.md` §23，v0.118.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-live.test.ts`、`test/dex-orders.test.ts`） | 先发 Entropy 腿、第二腿等待/经济边界放宽与回归平仓保利须由真实成交滑点评估 | `lighter\|entropy` 或 `rh\|entropy` 最小额跑 5–10 笔，核对 `single_leg` 率与净盈亏 |
| 14 | **P2** | DEX 价差开仓刹车与新鲜度（`dexspread.md` §24，v0.119.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-live.test.ts`、`test/varlighter.test.ts`） | 需真实安静/高波市场校准 15s 报价年龄、300ms 静默与 60s 100bp 波幅暂停阈值 | **0 新增资金**：经 `skipStats` 观察真实市场拦截占比后再决定是否微调阈值 |
| 15 | **P2** | DEX 价差对冲腿静默期满复判（`dexspread.md` §25，v0.121.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-spread-hotpath.test.ts`、`test/dex-live.test.ts`） | 需真实行情统计 `scheduled/traded/gone/blocked` 分布以评估 300ms 复判收益与负载 | **0 新增资金**：经只读 MCP `varlighter(view="state"\|"live")` 观测 `sources.push.recheck` |
| 16 | **P1** | 只读 MCP 领先接口与下单测速（`dexspread.md` §26，v0.122.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-order-bench.test.ts`、`test/dex-lead.test.ts`、`test/read-token-dex.test.ts`） | 远价 `far_ioc` 测速需真实主网签名，对比 HL 统一/标准模式延时与 Lighter 零成交撤单 | **零成交探针**：在 `#/varlighter/order-bench` 跑 5 笔 300bp 偏离 `far_ioc` 并查 MCP 体量与脱敏 |
| 17 | **P2** | Lighter 一档加订 ticker（`dexspread.md` §28，v0.125.0） | DEX 价差（`varlighter`） | 已覆盖（`test/lighter-book-top.test.ts`、`test/dex-lead.test.ts`） | 需生产服务器实网核对 ticker 领先毫秒数、时钟对齐及推送增多后的 `onTop` 负载 | **0 资金**：部署后经只读 MCP `varlighter` 对照延迟与事件循环指标 |
| 18 | **P0** | DEX 价差阶段 1 快速下单通道（`dexspread.md` §29，v0.126.0/126.1） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-fast-pipeline.test.ts`、`test/dex-low-latency-ws.test.ts`） | Entropy WS 已测 10/10；Lighter WS `sendtx` 修正 `tx_info` 对象后待实网复测 | RH/主网 `NVDA` 跑 3–5 笔远价 IOC 核实 `wsSendHits/wsSendFallbacks` 并观测长跑 RSS/WAL |
| 19 | **P2** | DEX 价差实盘逐笔一档录制（`dexspread.md` §30，v0.127.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-ticks.test.ts`、`test/dex-tick-retention.test.ts`） | 需服务器美股盘中实跑核对每日行数、7 天库体积离 20 GiB 距离与 `dropped=0` | **0 资金**：开启录制 24h 后经 MCP `view=state/ticks/signals` 核对写入与磁盘增速 |
| 20 | **P2** | 逐笔录制的 Binance 合约参考腿（`dexspread.md` §36，v0.139.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-binance-ticks.test.ts`、`test/dex-reference-contract.test.ts`） | 开发机连不上 Binance，需服务器代理环境验证 `fapi`/`fstream` 连通、5% 核价与占库比 | **0 资金**：开启 Binance 参考腿后查 `sources.record.binance` 连通状态与 `view=ticks(leg=binance)` |
| 21 | **P2** | 逐笔录制开关与 Var 腿分钟轮询落库（`dexspread.md` §46，v0.158.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-ticks.test.ts` + 浏览器预览） | 需服务器带真实 Var 登录态验证 60s 落库、开关重启持久与分场所即刻断连 | **0 资金**：在 `#/varlighter` 切换总开关与 Var/Binance 子开关，重启 DEX 服务后查 `view=ticks` |
| 22 | **P2** | 逐笔录制按币种名单（`dexspread.md` §50，v0.164.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-ticks.test.ts` + 浏览器预览） | 需生产多币环境验证升级迁移名单、Lighter 名额满载降级 `stats` 与不拖慢实盘 | **0 资金**：核对升级后 `settings.symbols`，增删 1 个非实盘币验证 `tick`/`stats` 切换 |
| 23 | **P2** | 逐笔录制的 Arcus 参考腿（`dexspread.md` §48，v0.161.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-arcus-ticks.test.ts` + 公开报文探测） | 需生产代理环境验证 `api.arcus.xyz` 长连、`K` 前缀核价与磁盘共享限额占比 | **0 资金**：单独开关 Arcus 参考腿，经 `view=state` 与 `view=ticks(leg=arcus)` 观察 24h |
| 24 | **P2** | DEX 价差止损持续确认（`dexspread.md` §31，v0.133.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-live.test.ts`、`test/dex-spread-hotpath.test.ts`） | 需工作日真实行情统计插针过滤率与确认多亏基点，以决定 1000ms 时限是否调整 | **0 新增资金**：随运行经 `sources.push.stopConfirm` 核对工作日样本与滑点 |
| 25 | **P0** | XYZ 场所接入与自适应套利（`dexspread.md` §37，v0.141.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-arb-adaptive.test.ts`、`test/dex-l2-arb.test.ts`、`test/dex-hyperliquid.test.ts`） | 涉及真实 HL `xyz\|entropy` 并发 IOC、代理核对、`growthMode` 费率与共享保证金去重 | 最小额（`$20–$50`）在 `xyz\|entropy` 开平 1 轮，核对 `growthMode` 日志与回滚演练 |
| 26 | **P0** | XYZ 新增：Hyperliquid 同所批量下单与并发 IOC 不追单（v0.145.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-l2-arb.test.ts`、`test/dex-live-net-close.test.ts`） | 需真实 `/exchange` 验证 `placeBatch` 同块相邻 `oid` 率与 `parallelHedgeLimit` 回补滑点 | `xyz\|entropy` 最小额开平 3–5 笔，核对 `placeBatch` 返回与单腿净损益 |
| 27 | **P0** | XYZ 新增：并发 IOC 实时深度动态缩量与 50 bps 漂移护盾（v0.147.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-arb-adaptive.test.ts`、`test/dex-l2-arb.test.ts`） | 需在薄盘口美股（`MU` 等）核实自动缩量降单腿率与 50 bps 下双边滑点与回归全成率 | 薄盘口标的小额实盘 5 笔，对照日志缩量记录与回归平仓一次全成率 |
| 28 | **P0** | XYZ 新增：同连行情 `src` 门禁、同钱包 `placeBatch` 与 72h 中轴（§77，v0.252.1） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-feed-latency.test.ts`、`test/dex-l2-arb.test.ts`、`test/dex-rolling-inventory.test.ts`） | 需生产网络核对共享 WS `deliveryLagMs`、同钱包 `placeBatch` 并发及单片减仓零成交退回 | 先 0 资金观测跨开收盘 72h 中轴与延迟，再最小额测同钱包 `placeBatch` 与减仓 |
| 29 | **P0** | XYZ 新增：`xyz↔entropy` 高飞行延迟与美股开盘高波防御（§79，v0.255.1） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-l2-net-flip.test.ts`、`test/dex-l2-arb.test.ts`） | 需厚盘与高滑点标的同场实盘验证分层抬轨、`4–10 bps` 迁移与 22:30 5s 波幅门禁 | 升级后先核对迁移键与开盘拦截日志，再小额同场对照 `NVDA`/`SNDK` 抬轨与 `l2FlipBlocked` |
| 30 | **P0** | 原生跨所套利核心与金额梯度（`native-spread.md`，v0.144.0/v0.271.0） | 原生跨所（`native-spread`） | 已覆盖（`test/native-spread*.test.ts`） | 涉及 Binance/Bybit/OKX/Var 真实首次开平、梯度询价、部分成交对冲、断线恢复与跨币结算 | 主流 USDT 对以最小额（`$20–$50`）跑手动开平 + 2 档梯度各 1 轮，核对对账与恢复 |
| 31 | **P1** | 原生跨所新增：相关套利仓位与执行账户资产只读核对（v0.152.0） | 原生跨所（`native-spread`） | 已覆盖（`test/native-spread-details.test.ts`、`test/asset-sources-*.test.ts`） | 需四所真实账户验证 PM/联合保证金、Bybit 翻页、OKX `ctVal` 及 Var CF 过墙与 401 清槽 | **0 下单**：在 `#/native-spread` 连接四所只读快照对照各所官网权益/持仓 |
| 32 | **P0** | 原生跨所新增：Aster 与 Bitget 场所（`native-spread.md`，v0.207.0） | 原生跨所（`native-spread`） | 已覆盖（`test/live-aster.test.ts`、`test/live-bitget.test.ts`、`test/native-spread-venues.test.ts`） | 需真实 Aster/Bitget 账户核对模式拒收、IOC/市价回执、查无码与跨模块账户互斥 | 先在 `#/native-accounts` 测只读绑定与冲突拦截，再用最小单量开平 1 笔并核对结算倒计时 |
| 33 | **P0** | 原生跨所新增：Hyperliquid 场所（`native-spread.md`，v0.205.0） | 原生跨所（`native-spread`） | 已覆盖（`test/live-hyperliquid.test.ts`、`test/native-spread-hyperliquid.test.ts`） | 需专用 HL 子账户验证 `vaultAddress` 下单、`cloid` 查单、HIP-3 `io:` 保证金与 5% 保护价 | 专用子账户转入小额 USDC（`$50`），最小量跑 1 笔对 CEX 开平与移除回退预览 |
| 34 | **P0** | 原生跨所新增：1:1 股票与 ETF 永续原生跨所交易（v0.153.0） | 原生跨所（`native-spread`） | 已覆盖（`test/native-spread-venues.test.ts` + 公开目录核对） | 需实盘确认 Var `perpetual_rwa_future` 认证询价、OKX `ctVal` 折算与美股休市拒单行为 | 美股开盘时段选 1 只高流动性标的最小股数开平 1 笔，休市时段测安全拒绝 |
| 35 | **P1** | Variational `vr-ll-token` 自动续期（M-3d-3，`monitor.md`，v0.148.0） | 行情监控（`monitor`） | 已覆盖（`test/monitor-variational.test.ts`） | 需生产服务器经 Python 桥实测 `POST /api/auth/refresh` 过 Cloudflare 与滑动续期 | **0 资金**：页面录入真实 `vr-token`/`vr-ll-token` 对，连续观察 2 小时日志无 403 |
| 36 | **P0** | Entropy 单边剥头皮实盘（`dexspread.md` §45，v0.157.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-live.test.ts`、`test/dex-scalp.test.ts`） | 需实盘验证全链路滑点、2× IOC 反手部分成交对账、`409 pair_busy` 互斥与日亏 `halt` | 设最小单笔额与低日亏上限开启单币剥头皮，观察 3–5 笔并演练 1 次 `DISMISS` |
| 37 | **P0** | 剥头皮新增：独立账户 `entropy_scalp` 与 Binance 美股领先源（§49，v0.162.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-live.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/dex-entropy-cost.test.ts`） | 需全新独立钱包验证非统一模式 fail-closed、跨账户隔离、500bp 护栏与分账户返佣 | 独立钱包小额入金切非统一模式，先核对 `#/varlighter/accounts` 去重再跑 2 笔小单 |
| 38 | **P0** | 剥头皮新增：使用 Hyperliquid 子账户（§51，v0.165.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-hyperliquid.test.ts`、`test/dex-scalp-live.test.ts`） | 需主账户建子账户后验证 `vaultAddress` HTTP/WS 下单及共用 API 钱包零 nonce 冲突 | 录入子账户设小额限额，同时触发双腿与剥头皮各 1 笔确认无 nonce 拒单 |
| 39 | **P0** | 剥头皮新增：反手未成交后不再等待 1 秒（§52，v0.166.1） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-live.test.ts`） | 需实盘确认连续 IOC 没对上时按地址限流余量、连续拒单暂停边界与 `iocMiss` 文案 | 随小额剥头皮实盘观察 `flip` 重试间隔与限流计数，触限即回退间隔 |
| 40 | **P2** | 剥头皮新增：订单延时拆分与发单前后盘口记录（§53，v0.167.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-stats.test.ts`） | 需实盘攒满样本后量测 `GET /api/varlighter/scalp` 耗时、200 笔写盘与 MCP 裁剪 | **0 新增资金**：复用既有剥头皮样本，核对 `quotes`/`sendToMatchMs` 与 `prepMs` P90 |
| 41 | **P2** | 剥头皮新增：延时观测（§55，v0.169.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-feed-latency.test.ts`） | 需生产网络在盘中与休市实测 Binance `bookTicker` `T`、校时 RTT 与 `pingRttMs` | **0 资金**：盘中/休市各读一次 `leadFeed.lag` 与 `entropyExec.pingRttMs` 并对照 `prepMs` |
| 42 | **P2** | 剥头皮新增：Binance 领先流多路竞速、无压缩直连与延时拆分（§56，v0.171.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-binance-scalp-feed.test.ts`、`test/dex-low-latency-ws.test.ts`） | 需服务器实网验证 3 路直连、`dedupDropped` 递增、08:00 UTC 尖峰拆分与按需断连 | **0 资金**：开关总开关核对 `connections=3→0`，08:00 UTC 读 `exchangeQueueMs`/`wireAdjustedMs` |
| 43 | **P2** | 剥头皮新增：全链路下单与链路延时按时间范围查询（§57，v0.172.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-telemetry.test.ts`） | 需长跑 7–14 天实测 `hours=168/336` 主线程耗时、`varlighter.sqlite` 盘容与首日回填 | **0 资金**：升级首日核对 `#/varlighter/scalp` 覆盖提示，7 天后测长周期查询耗时 |
| 44 | **P1** | 剥头皮新增：3 项执行偏差修复与 Entropy T3 返佣拆账（§59，v0.175.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-live.test.ts`、`test/dex-entropy-cost.test.ts`） | 需实网核实 3s 提前 ping 降跳过率与双周 HYPE 实领 80% 返佣拆账口径 | **0 新增资金**：双周结算后在 `#/varlighter/ready` 逐笔对账实领 HYPE 与 `skipStats` |
| 45 | **P1** | 剥头皮新增：Entropy 130% 返佣口径与负净费率（§60，v0.176.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-entropy-cost.test.ts`、`test/dex-scalp-profit.test.ts`） | 需双周自返 80%+推荐人链下全返 50% 到账对账及高频日返前现金支出观察 | **0 新增资金**：到账后核对 130% 返佣率并对比 `todayNetUsd` 与 `todayNetBeforeRebateUsd` |
| 46 | **P1** | 剥头皮新增：返佣对账凭证（#142，`varlighter.md` §14） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-rebate-ledger.test.ts`） | 需首期真实到账录入核销（2%/$0.01 容差）并验证 `coveredFromMs` 覆盖起点语义 | **0 新增资金**：到账后在 `#/varlighter/ready` 录入真实期次/交易哈希核验「已核对」 |
| 47 | **P0** | Apyx CoW Swap 实盘执行与 Binance `STRCUSDT` 自动对冲（`apyx.md` §6，v0.185.0） | Apyx（`apyx`） | 已覆盖（`test/apyx-exec*.test.ts`、`test/apyx-cow-eip712.test.ts`、`test/apyx-l205-hedger.test.ts`、`test/apyx-wallet-finality.test.ts`） | 涉及以太坊主网真实热钱包/金库授权、CoW EIP-712 挂撤、链上回执核验与 Binance `STRCUSDT` 对冲及 L205 | 独立小额钱包先测 1 次小额授权+0 撤销，再以 `-15%` 折价 `$500` 观摩 2 轮挂撤，最后小额闭环 1 笔 |
| 48 | **P2** | 逐笔录制的交易所时间（`dexspread.md` §63，v0.187.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-ticks.test.ts` + 周六 14m 实测） | 已有周六清淡 14m 样本，仍缺工作日美股活跃时段 `t − src` 重测与补行/关键帧核实 | **0 资金**：工作日美股盘中抽查 `/api/varlighter/ticks` 分位与日磁盘增量 |
| 49 | **P2** | 逐笔录制交易所时间：仍待实测——未成交单上链时刻与交易所口径回测（§64/§65，v0.190.0/192.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-scalp-chain.test.ts`、`test/dex-ticks.test.ts`） | 需线上被拒 IOC 单验证 `coverage.miss` 查单留存期、补查停顿与按 `src` 重放成交率校准 | **0 新增资金**：产生新实盘单后查 `summary.chain` 并在页面对 NVDA 跑 2 种撮合取价回测 |
| 50 | **P1** | Entropy 远价 ALO 挂撤测速与预测挂单即时撤单（`dexspread.md` §26.6/§66.11，v0.230.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-order-bench.test.ts`、`test/dex-maker-paper.test.ts` + 浏览器验收） | `far_alo_cancel` 需主网私有签名挂撤（300bp 零成交意向），顺核模拟盘撤单与 MCP `oid` 脱敏 | **零成交探针**：在 `#/varlighter/order-bench` 跑 3–5 笔 300bp/300ms ALO 挂撤并核对 MCP `acct-*` |
| 51 | **P1** | EVM 钱包 Zerion 免费档（`asset.md`，v0.247.0） | 资产账本（`asset`） | 已覆盖（`test/asset-sources-zerion.test.ts`、`test/asset-evm-wallets.test.ts` + 浏览器验收） | 需真实免费 Key 验证实际日、月与高级请求限额、无效 Key 401 及多链 DeFi 估值 | **0 资金**：先测无效 Key 拒收，再配免费 Key 抽样 1 个含 DeFi 借贷的地址核对净值与响应头 |
| 52 | **P2** | 预测挂单利润放大优化（`dexspread.md` §66.12，v0.250.0） | DEX 价差（`varlighter`） | 已覆盖（`test/dex-maker-signal.test.ts`、`test/dex-maker-paper.test.ts`） | 纯模拟盘策略，需在生产实时行情流连续观察 2–4h 核对锁归属、平仓留利与打穿率 | **0 资金**：升级后经 `varlighter(view="maker"\|"maker_telemetry")` 观察 2–4 小时并回填 |
| 54 | **P0** | 原生跨所接入 Gate / Lighter / Lighter RH / Hyperliquid XYZ（`native-spread.md`，v0.268.0） | 原生跨所（`native-spread`） | 已覆盖（`test/live-gate.test.ts`、`test/live-lighter.test.ts`、`test/live-hyperliquid.test.ts`、`test/native-spread-venues.test.ts`） | 涉及四所真实账户保存核验、`quanto_multiplier`/WASM 签名、48-bit 查单、地址互斥与一键带入 | 先在 `#/native-accounts` 完成四所绑定与互斥拦截，再各用最小单量跑 1 笔开平与机会表带入 |
| 55 | **P0** | CrossEx 原生 ADL 自动只减与重启恢复（`crossex.md`，v0.352.0/v0.391.2） | CrossEx（`crossex`） | 已覆盖（`test/crossex-*.test.ts`） | 真实 ADL 无法主动触发，须在自然发生时核对事件、原单与两侧减仓量 | **0 新增资金**：发生 ADL 后保留事件与原单记录，核对没有重复减仓 |
| 56 | **P0** | CrossEx 一键平衡、拒单后补对冲与通用四所/KORU 市价对冲回报（`crossex.md`，v0.314.0/v0.391.2/v0.423.0） | CrossEx（`crossex`） | 已覆盖（`test/crossex-*.test.ts`、`test/crossex-generic-market-hedge.test.ts`） | 须真实专户确认拒单原因字段、非 Binance（Gate/OKX/Bybit）通用市价 IOC 成交回显（L233）、`RISK_CHECK_MARKET_FORBIDDEN` 与仓位传播延迟 | 持仓失配时以最小差额测试 1 次一键平衡；首次启用非 Binance 通用市价对冲以最小量开平 1 笔核对回显与原号 |
| 57 | **P0** | CrossEx 多组合并发与共享合约分仓（`crossex.md`，v0.392.0） | CrossEx（`crossex`） | 已覆盖（`test/crossex-*.test.ts`） | 须真实专户确认同账户并发成交时的持仓归属与保证金占用 | 两个最小组合同时开平各 1 轮，核对分仓数量与交易所净仓 |
| 58 | **P0** | DEX 双边 ALO 挂单临发重验、失配撤单与查无归档（`dexspread.md` §97，v0.392.2） | DEX 价差（`varlighter`） | 已覆盖（`test/varlighter-double-maker-safety.test.ts`） | 实盘总开关关闭中；须真实账户核对撤单竞态、成交回报延迟与归档查询 | 用户授权后以单币最小额运行，核对每次撤单、对冲和未决归档 |
| 59 | **P0** | Bitget 跨所四腿并行开平（`exdiv-arb.md`，v0.368.0/v0.378.0） | 除息套利（`exdiv-arb`） | 已覆盖（`test/exdiv-bitget-koru-*.test.ts`） | 须真实主号与对手号确认挂单成交、市价对冲和统一账户保证金 | 用户授权后最小数量开平 1 轮，核对四腿数量与手续费 |
| 60 | **P0** | 原生跨所分时开平仓与 DEX 自动资金费（`native-spread.md`，v0.308.0/v0.337.0/v0.386.0） | 原生跨所（`native-spread`） | 已覆盖（`test/native-spread*.test.ts`） | 须真实账户核对首腿 Post-Only、部分成交对冲与资金费结算 | 单一配对最小额分 2 批开平 1 轮 |
| 61 | **P0** | apyUSD 循环贷主网小额试单（`apyx.md`，v0.325.0） | Apyx（`apyx`） | 已覆盖（`test/apyx-*.test.ts`） | 涉及真实金库授权、链上单块开平与回执核对 | 用户授权后以页面允许的最小额开平 1 轮 |
| 62 | **P1** | 自动备份与恢复演练（`backup.md`，v0.309.0） | 部署（`deploy`） | 已覆盖（`test/backup*.test.ts`） | 服务器尚未启用，须用户以 root 执行 | **0 资金**：执行 `sudo bash install.sh --enable-backup`，确认首个备份与状态正常 |

### 已下线归档待实测项（10 项，记录保留、不再执行）

以下 10 项对应模块已整体下线，下方原始小节仅作历史与回滚参照，不再计入活跃待实测：

| 归档类别 | 原待实测条目（下方小节） | 下线版本与替代 |
| --- | --- | --- |
| ASTER 双边挂单平仓（3 项） | `v0.131.0` GTX 拆单、`v0.132.0` WS 盘口+HIDDEN 隐藏单、`v0.135.0` 100ms 合并流与防毒流 | `v0.244.0` 随 ASTER 配对整体下线（[pair-removal.md](pair-removal.md)、[archive/aster-unwind.md](archive/aster-unwind.md)） |
| Aster 接针（6 项） | `v0.180.0–v0.246.0` 主清单、`v0.239.0` 原生改单、`v0.240.0` Binance 3 路竞速、`v0.241.0` 工作线程、`v0.245.0` 预算铺网与杠杆降档、`v0.246.0` 复用原油 L205 裁决 | `v0.259.0` 整体下线（[archive/aster-wick.md](archive/aster-wick.md)） |
| CEX 接针（1 项） | `v0.259.0` Gate + Bitget -> Binance 接针（原第 53 项） | `v0.326.0` 彻底下线归档（[archive/cex-wick.md](archive/cex-wick.md)、[archive/cex-wick-recording.md](archive/cex-wick-recording.md)） |

---

## 2026-11-13 第一次实盘（v0.4.x → v0.9.0）

导出时刻 2026-11-13 20:12，服务版本 0.9.0。期间服务启动 14 次（升级与导入），每次都正常退出、正常启动；页面导入 5 次（配对与原油执行账户各经 root 导入助手完成）。

### ASTER 保证金平衡（配对 `xau`，plan.md 步骤 5；已下线（v0.244.0），记录保留）

ASTER 配对已在 v0.244.0 整体下线（[pair-removal.md](pair-removal.md)），本节只作记录。

- 参数：差额门槛 1000 USD1，单次 300–20000，转出侧保留 0，冷却 10 秒，检查间隔 5 秒；ADL 自动减仓开启，单批上限 5000 USDT。
- 11-13 04:17 启用（04:29 停用后重新启用一次），到导出时一直运行。
- 划转 93 笔（11-13 04:18–20:03），全部结清，没有结果未知、没有接管恢复：A→B 43 笔、B→A 50 笔，单笔 500.6–2888.0 USD1；相邻两笔最短间隔 10.5 秒（冷却 10 秒生效）。
- 时延：发送到回执中位 115 ms、最长 432 ms；发送到结清中位 194 ms、最长 4.6 秒。
- **结算依据全部是“交易所回执成功”，回执都不带交易编号**（备注“回执未带交易编号”），也没有用到流水核对。
- ADL：历史扫描从 04:29 连续覆盖到导出时（约 15.7 小时），没有 ADL 事件、没有减仓批次。
- 飞书：31 条全部发出、没有失败。04:28 与 04:39 两条“保证金平衡受阻（差额未超过门槛）”是 v0.4.4 修复前的误报，升级后没有再出现。
- 日志没有限流（429/403）、请求权重超限或 nonce 拒绝。
- **用户推送频繁断开**：两个子账户各断开 139 次，间隔中位约 6 分钟（10%–90% 分位 4–12 分钟），日志只有“连接出错”，没有更具体的原因；每次自动重连。推送只用来更快拿到 ADL 证据，断开期间 ADL 照常按定时读取成交历史判断，划转不受影响。原因见下文《用户推送断开的原因》，v0.10.0 修复。

## 用户推送断开的原因（2026-11-13 复现）

在开发机上用公开行情流 `wss://fstream.asterdex.com/ws/btcusdt@forceOrder`（没有成交，几乎不推消息，和空闲的用户推送一样）同时开几条连接对照，约 25 分钟：

| 连接 | 客户端发送 | 结果 |
| --- | --- | --- |
| 原生 WebSocket，什么都不发（和 v0.9.0 一样） | 无（交易所 ping 由运行时自动回 pong） | 每 250–470 秒被断开一次，代码 1006，前面先报“连接出错” |
| `ws` 库，每 20 秒发 ping 帧 | ping 帧 | 连续 1380 秒（23 分钟）后断开 1 次（1006），其余时间不断 |
| 原生 WebSocket，每 30 秒发 `LIST_SUBSCRIPTIONS` 请求（另测 18 分钟，同时开一条什么都不发的对照） | 应用层文本消息，交易所回 `{"id":n,"result":[…]}` | 18 分钟全程不断；同期对照连接在 469 秒、247 秒各被断开一次（1006） |

结论：ASTER 推送服务器在**客户端一段时间（约 4–7 分钟）没有发送任何数据**时断开连接；只回 pong 不算。实盘的间隔中位约 6 分钟与此一致，不是网络路径问题。

修复（v0.10.0，`src/service/stream.ts`）：连上后每 30 秒发一条 `{"method":"LIST_SUBSCRIPTIONS","id":n}`（Node 自带的 WebSocket 不能主动发 ping 帧，改用交易所支持的请求消息，回复按 `id` 识别、不当作推送事件；回复格式只在公开行情流上核实过，用户推送上如果回的是别的格式（例如错误对象），照样算连接活着、不断开，只在日志记一次“保活应答格式不同”）；收到过回复后 95 秒没有任何消息就判定连接无响应并重连；断开原因带上关闭代码与已连接时长，页面「运行状态」和「日志」都能看到。服务器上的效果待用户升级后从日志确认（断开次数应接近 0；如仍按 4–7 分钟断开，再改为 `ws` 库发 ping 帧）。

### 原油（oil.md O1d）

两个任务都在 11-13 18:25–18:26 完成，均为开仓，每腿 1 桶；导出里没有平仓任务（平仓如在本服务之外完成，不在这份记录里）。

| 任务 | 两腿 | 预览可成交价 | 成交 | 用时 |
| --- | --- | --- | --- | --- |
| Binance 同所做多价差 | 多 BZUSDT、空 CLUSDT | BZ 93.16 / CL 87.14，价差 6.02 | BZ 1 桶 @ 93.16、CL 1 桶 @ 87.14，价差 6.02 | 约 3 秒 |
| BZUSDT 跨所 | Binance 多、Bybit 空 | 93.16 / 93.15 | 两边各 1 桶 @ 93.15 | 约 3 秒 |

- 两腿按顺序下：Binance 市价单发送时应答“结果未知”，约 1 秒后对账为全部成交，再下第二腿；Bybit 市价单在下单应答里就是全部成交。
- 第二个任务的 Binance BZ 腿基线为 1 桶（第一个任务留下的多仓），对账按基线正确判断新增成交。
- 合约规则（服务读取的目录）：Binance `BZUSDT` 1 张 = 1 桶，价格步长 0.01，数量步长与最小数量 0.01，最小名义 5 USDT，市价单最多 30000；Bybit `BZUSDT` 已上架，统一账户、单向持仓，同样 1 张 = 1 桶、步长 0.01、最小名义 5 USDT，市价单最多 3000。

## 2026-11-14 原油平仓实测（oil.md O1d 收尾）

用户在页面上做平仓，两笔任务都在 02:04 完成，每腿 1 桶；两腿成交、持仓回读与飞书消息均正常，没有转人工、没有结果未知遗留。数据来源：只读导出 `executor-live.sqlite`（jobs/operations/events）、`notify.sqlite` 发件箱与服务日志。至此 oil.md 第 6 节“通过本服务平仓（含同所平价差与跨所平仓）”实测完成，原油模块第一批（O1a–O1d）全部结束。

| 任务 | 两腿 | 预览可成交价 | 成交 | 用时 |
| --- | --- | --- | --- | --- |
| Binance 同所平价差（平掉多 BZ、空 CL） | 买 CLUSDT、卖 BZUSDT | BZ 93.19 / CL 87.45，价差 5.74 | CL 1 桶 @ 87.47、BZ 1 桶 @ 93.21，价差 5.74 | 约 2 秒 |
| BZUSDT 跨所平仓（Binance 平多、Bybit 平空） | Binance 卖、Bybit 买 | 93.21 / 93.19，价差 0.02 | Binance 1 桶 @ 93.21、Bybit 1 桶 @ 93.19，价差 0.02 | 约 3 秒 |

- 下单方式与开仓一致：两腿顺序下，Binance 以保护价 IOC 限价单发出，两腿应答都是结果未知、约 1 秒后对账为全部成交再下第二腿；Bybit 市价单在下单应答里就是全部成交。
- 基线正确：同所平仓时 BZ 腿基线为 2 桶（同所与跨所开仓各留下 1 桶多仓），跨所平仓时为 1 桶，对账按基线判断新增成交无误。
- 平仓单带 `reduceOnly`、按持仓方向减仓，成交后两腿仓位回到零（同所）或对应减少（跨所）。
- 飞书：每个任务确认与完成各一条，四条全部即时发出，没有失败。

## 待实测：OKX 执行（oil.md 第 10 节，O5）

连接器只在替身 OKX 上验证过（`test/live-fake-okx.ts`）。以下要在真实账户上用最小数量确认，结果回填本节与 [oil.md](oil.md) 第 10 节：

- 下单回执后立即按 `clOrdId` 查单：是否偶尔答 51603 或仍是 `live`（替身假定立即可查）。
- 撤单受理到查单变 `canceled` 的延迟（替身覆盖了“受理后仍 live、下一次读到已撤销”）。
- 只挂单会吃单时的表现：是创建后被撤（`cancelSource` 31，按过期），还是下单回执直接 `sCode` 拒绝。
- `/api/v5/trade/order` 对已撤销、已成交委托的保留期（超过后 51603，执行器的结果未知核对依赖它）。
  - 若超过保留期 OKX 回的是 `code 0` 空数组而不是 51603：连接器按读取失败处理，结果未知的委托查不到结果。执行器在观察窗后 60 秒把任务转为待人工处理（“委托超过观察窗仍无法确认”）；首腿仍有挂单时先撤单，撤 5 次仍未确认也转待人工处理。所以不会无限挂起，但会多出本可自动结清的人工处理。
  - 处理办法：到 OKX 的历史委托或成交记录按 `clOrdId`（客户订单号去掉连字符）核对这笔委托，按实际成交处理两腿敞口，再在原油页 / 海力士页的任务上点“已人工处理，释放合约”。实测确认是空数组时，再决定是否把这种情况按查无（51603）处理。
- `bills-archive` 的实际 `type`/`subType`（资金费 173/174，成交 2、强平 5、ADL 9、大宗 14）与入账延迟。
- `/api/v5/account/config` 的 `perm`、`ip`、`acctLv`、`posMode` 实际取值；四个合约（`CL-USDT-SWAP`、`BZ-USDT-SWAP`、`SKHY-USDT-SWAP`、`SKHYNIX-USDT-SWAP`）的 `instId` 与 `ctVal`。
- 每次账户快照每个合约 8 个请求（活动委托、6 类策略委托、持仓）是否触发 50011 限频。
- 部署机与 OKX 的时钟偏差（写请求前同步，超过 5 分钟拒绝），`expTime` 过期时 OKX 回的错误码，以及撤单是否认 `expTime`。

## 待实测：只读 MCP（mcp.md 第 5 节，v0.69.0）

只在替身执行进程与本机回环上验证过。以下要在真实服务器上确认，结果回填本节与 [mcp.md](mcp.md) 第 7 节：

- 在设置页生成令牌，从另一台机器的 Claude Code 经 Tailscale 调用全部七个工具，应答里没有未打码的地址、UID 或 API 密钥后缀。
- 真实数据下各接口应答是否超过 512 KiB（尤其 `/api/state`、`/api/logs`），超过时调整工具的默认条数。
- 吊销后客户端立即得到 401；飞书到期提醒在拨近到期时各发一次。

## 待实测：对冲腿本地追价（oil.md 第 13 节，O8，v0.65.0）

只在模拟交易所与替身后端上验证过。以下要在真实 Binance（以及 OKX）账户上用最小数量确认，结果回填本节与 [oil.md](oil.md) 第 13 节：

- 两腿组合对冲腿选“本地追价”：首腿成交后对冲腿只挂单挂在同侧最优价，盘口变化 2 秒后改价重挂，补齐后任务完成。
- 对冲追价时限到期：撤单后剩余按市价 IOC 补齐；撤单刚确认时 `openOrders` 是否仍列着这笔委托（执行器已按本任务委托放行）。
- 默认 10 秒的时限在真实盘口下是否合适（对冲延迟与挂单成交率）。

## 待实测：行情监控金油比（monitor.md「M-2f」，v0.74.0）

只在替身 Binance（`test/monitor-fake.ts`）上验证过，本机访问 Binance 返回 451。部署后确认，结果回填本节与 [monitor.md](monitor.md) 的 M-2f 实施记录：

- `exchangeInfo` 里 `XAUUSDT`、`CLUSDT`、`BZUSDT` 的 `contractType`（实现接受 `PERPETUAL` 与 `TRADIFI_PERPETUAL`）、`baseAsset`、`onboardDate`；不符时金油比页显示「合约类型、状态或计价资产不符」。
- 三腿 `premiumIndex` 的 `time` 是否通常在 15 秒内对齐；若经常显示「三条腿的报价时间相差超过 15 秒，本轮不采用」，需调整口径。
- `markPriceKlines` 对 `XAUUSDT` 的历史深度与缺口；首次回补从三个合约较晚的上架时间起，看页面「全部」范围的起点与缺口提示。
- 设一档金油比告警，越线后飞书是否收到「【金油比阈值告警】」及报价行格式。

## 待实测：期权 M50 均线择边（options.md「M50 均线择边」，v0.99.0）

只在替身 Bybit（`test/options-fake.ts`）与替身后端浏览器上验证过。以下要在真实服务器与 Bybit 账户上用最小数量确认，结果回填本节与 [options.md](options.md)：

- 经行情服务读 Bybit `index-price-kline`（linear BTCUSDT 日线）的真实返回：行顺序、当天未收盘一根、`time` 字段作来源时间；08:15 UTC 后页面信号与手算 MA50 一致。
- 首次 M50 开仓由用户在页面确认：单腿卖出、非周日到期的期权限价单被接受，保证金占用与预览估算的偏差。
- 换边：平仓（reduceOnly 买回）后再开反方向；持有到期后交割退役，次日提示开仓；飞书每天最多一条建议。

## 待实测：M50 同时开 BTC 永续（options.md「M50 同时开 BTC 永续」，v0.137.0）

只在替身 Bybit（`test/options-fake.ts`）与替身后端浏览器上验证过。以下要在真实 Bybit 账户上用最小数量确认，结果回填本节与 [options.md](options.md)：

- 期权密钥 `query-api` 的 `ContractTrade` 取值是否为 `Order`、`Position`；统一账户只列 `Derivatives` 时方案会被拒绝，需要按真实返回调整权限判断。
- `BTCUSDT` 永续的 `position/list`（单向模式的 `positionIdx`、空仓时的 `side`）、`instruments-info`（`status`、数量与价格步长）、`order/realtime` 与 `order/history` 对已撤 IOC 单的返回，以及 `execution/list` 按 `orderLinkId` 查询的返回是否带 `category`。
- 首次带永续的 M50 开仓：IOC 限价单被接受并成交，任务卡片的成交数量、均价与 Bybit 一致；已有同向持仓时只补差额。
## 待实测：DEX 价差场所账户只读（dexspread.md 第 12.13 节，v0.101.0）

只在替身应答与真实 systemd 的一次性 runner 上验证过，没有接过真实账户。用户在服务器上执行 `sudo bash install.sh --set-dex-keys` 录入后确认，结果回填本节与 [dexspread.md](dexspread.md)：

- 实盘准备页「场所账户」变为已就绪，「账户资金」里三个场所的可用余额、权益、持仓数与各场所官方页面一致。
- Lighter RH 的保证金是否就是 USDG 余额；Hyperliquid 统一账户模式下按盘 `io` 读到的保证金是否等于可用于 Entropy 的资金（**2026-11-27 已在主网公开接口核实无持仓及部分样本**：`io` 盘保证金币种确为 USDC；`unifiedAccount` 模式下可用资金与权益存放在统一账本 `spotClearinghouseState` 的 USDC 中，`clearinghouseState(dex: 'io')` 无持仓时返回 `0.0`、有持仓时 `withdrawable` 也常为 `0.0`，`v0.108.1` 已改为按 `userAbstraction` 分流读取，见 [dexspread.md](dexspread.md) 第 15 节。**仍待实测**：`unifiedAccount` 在存在 `io` 盘活跃持仓——尤其逐仓与明显浮盈亏——时，`spotClearinghouseState` 的 `total`、`total - hold`、`tokenToAvailableAfterMaintenance` 与 `io` 盘 `accountValue`/`unrealizedPnl` 的真实对账口径是否完全一致；Lighter RH 仍待实测）。
- 录入、修改、移除时只有 DEX 价差服务重启，其他页面不断线；手动删除 `keys.env` 后一分钟内准备页显示账户已停用。

## 待实测：DEX 价差实盘下单（dexspread.md 第 13 节，v0.102.0）

没有在任何真实账户上下过单：签名与请求格式只对拍过官方 SDK 的向量与替身应答。用户在实盘准备页录入凭据、用最小限额打开实盘后确认，结果回填本节与 [dexspread.md](dexspread.md)：

- Entropy：IOC 限价单被接受并成交；HIP-3 资产编号正确；`orderStatus` 按 cloid 能查到 `io` 盘的订单；只减仓单在低于最小金额时是否被接受。
- Lighter 主网与 RH：签名器产出的交易被 `sendTx` 接受（chainId 304 / 466324）；市价 IOC 的最差价口径；`accountOrders` 的应答字段（`status`、`filled_base_amount`、`filled_quote_amount`）与查单令牌格式；`nextNonce` 在连续下单时的行为；每分钟 60 次限流下的余量。
- Lighter：按客户订单号读 `accountOrders` 是否可用、能否读到已终结（成交、取消、过期）的订单；账户持仓里的合约名与行情目录的 `symbol` 是否一致（对账与「按持仓变化量判定成交」都靠它）。
- Entropy：IOC 被撤销后 `orderStatus` 里的 `sz` 是否等于未成交的剩余量。
- Lighter：一笔交易结果不明时 `nextNonce` 是否已计入它（同账户多笔持仓时会不会撞 nonce）；签出交易的 `ExpiredAt` 与交易所判过期的时钟是否一致。
- 两个场所是否接受低于最小金额的只减仓单（决定回补与平仓剩余量会不会转人工）。
- 两腿：第二腿按第一腿实际成交量对冲后，两边账户持仓与页面记录一致；跟随模拟盘平仓后两边持仓回到零；手续费与页面净盈亏的偏差。
- 单腿：第二腿不成交时第一腿被只减仓平掉；飞书收到单腿、停止、需要人工处理的告警。
- 实盘成交价相对模拟盘同一笔的差距（Lighter 标准账户 300 毫秒吃单延迟的影响）。
- 发布包里的 `lighter-signer.wasm` 在服务器上摘要核对通过（准备页「下单凭据」里没有签名器不可用的提示）。

## 待实测：DEX 价差账户资产与历史（dexspread.md 第 14 节，v0.108.0）

主网、RH 与 Entropy 各字段的证据日期、币种、未知口径和离线回归见[账户字段证据](reviews/2026-12-06-venues-audit.md#账户字段证据)。Lighter 成交角色未知时，仅当 maker 与 taker 两个字段都为零才记录零手续费。Entropy 成交的非零费用缺少币种、以其他币种收取或缺已实现盈亏时，累计净额留空，其他可核对分项照常展示。

只在替身接口上验证过，没有连过真实交易所历史接口。用户在实盘准备页录入凭据并在「账户资产」页签查看真实账户后核对，结果回填本节与 [dexspread.md](dexspread.md)：

- Lighter 主网与 RH `/api/v1/trades` 中 `taker_fee` / `maker_fee` 非零时的真实单位（ppm 费率 vs 计价币金额，当前仅 `0` 记为 `0`，非零暂置空）。
- Lighter 主网与 RH `/api/v1/pnl` 的 `timestamp` 单位（秒/毫秒）、`start_timestamp`/`end_timestamp` 请求单位与 `trade_pnl` 归属口径（当日分桶 vs 累计）。
- Lighter `/api/v1/positionFunding` 中 `change` / `payment` 的正负号是否与页面「正=净收、负=净付」一致，以及真实账户每分钟 60 次限流下余额（60s）+ 历史（180s）+ 下单并发的余量表现。
- Lighter 主网与 RH 成交的 `bid_account_pnl` / `ask_account_pnl`（v0.111.2 起作为每笔已实现盈亏）：单位是否为计价币金额、是否已扣手续费、开仓成交是否为 0，与 Lighter 前端同一笔成交的已实现盈亏核对。
- Entropy `userFillsByTime` 与 `userFunding` 在高频账户下 3 页窗口内的截断提醒与 `io:` 盘过滤表现。

## 待实测：DEX 价差账户并入资产账本（asset.md，v0.110.0）

只在替身接口与 `scripts/asset-demo.ts --with-dex-spread` 上验证过，尚未连接真实 Lighter 主网、Lighter RH 与 Entropy 账户。录入真实凭据并在资产页点击「刷新资产」后确认，结果回填本节与 [asset.md](asset.md)：

- Lighter 主网只读接口 `https://mainnet.zklighter.elliot.ai/api/v1/account?by=index&value=<id>&active_only=true` 的真实字段（`accounts[0].total_asset_value` 与 `accounts[0].l1_address`，接口仅读取 `total_asset_value` 而不读取 `collateral`）与按 USDC/USD 折算后的「DEX 价差」行估值与官网账户权益一致。
- 当同一个 Hyperliquid 主账户地址或同 L1 地址的 Lighter RH 账户（含名下子账户编号）同时出现在「资产 → 交易所连接」与「DEX 价差」中时，资产同步及随后连接均自动完成去重而不双算总额，且全页明细与数据库无明文钱包地址或账户编号残留。

## 待实测：Lighter 私有 WS 与实盘执行优化（dexspread.md 第 19 节，v0.113.0）

只在替身 WS / REST 接口与本地预览上验证过，尚未连过真实 Lighter 主网 / RH 私有订单流与紧平衡资金实盘。用户开启实盘并产生开平仓或拦截记录后核对，结果回填本节与 [dexspread.md](dexspread.md)：

- Lighter 主网（`wss://mainnet.zklighter.elliot.ai/stream`）与 Lighter RH（`wss://api.rh.lighter.xyz/stream`）私有频道 `account_all_orders/{accountIndex}`：验证认证 `auth` token 订阅首包、实际成交/撤单终态推送延迟，以及 1500 ms 超时无感回退 `320 ms / 200 ms` REST 轮询时的限流余量。
- 余额紧平衡自适应缩量与保证金倍率上限（`exec.autoSizeByBalance`、`exec.maxLeverage`）：核实 `1×` 下可用余额略低于 `perTradeUsd`（例如 `499 USDG` vs `500`）按 `floor(minAvailable * 0.95)` 自动下单成功；如启用 `maxLeverage > 1`（`1–5`），核实在各交易所手动设置 ≥ 该倍率的合约杠杆后，按 `可用余额 × 倍率 × 95%` 开仓与多笔同时持仓时对冲腿不因保证金不足拒单或单边爆仓。
- A 腿窄滑点（默认 `2 bps`）与实时价差二次复核：统计真实成交率、`not_filled` 30s 短冷却与真实 `orders[].slippageBps`（对比此前 `30 bps` 全局滑点的改善幅度），核实 `liveSkipStats` 日级分桶准确反映拒单分布。
- 并发只减仓平仓：实测 `closing` 状态同时发出 A/B 两条 `reduceOnly: true` 平仓单后的双腿完成耗时与部分未成交退避表现。
- 只读 MCP `/api/varlighter/live`、`/api/varlighter/entropy-cost` 与 `symbol?points=0`：在真实只读令牌下确认返回字段、脱敏（无 `clientId` 泄露身份、无账号明文）及返回体不再被 100 KiB 截断。

## 待实测：DEX 价差一档改取盘口与下单路径去阻塞（dexspread.md 第 20 节，v0.114.0）

只在替身行情流、本地预览与单元测试上验证过；一档来源的差别来自主网公开行情流的只读实测，没有连过真实账户下单。上线后核对，结果回填本节与 [dexspread.md](dexspread.md)：

- 第一腿成交率：订阅了盘口的 Lighter 腿改用盘口最优价后，对比升级前后实盘页「执行质量」里的第一腿未成交率与开仓 A 腿的逆向滑点（同样的 `openLegASlippageBps`）。
- 推送判断的负载：启用几个主网热门市场时，`/api/host` 的事件循环延迟与 DEX 价差服务的 CPU 占用；实盘准备页「按推送判断」次数的增幅（预计是原来的数倍）。
- 盘口退回：实盘准备页「采集状态」里 Lighter 盘口重订的次数与原因，是否出现「盘口没有跟上一档的变化，重新订阅」，出现的频率；冷门市场上有没有 `market_stats` 与盘口长期报不同买卖价、每组新价或持续错位都触发重订的情况。
- 预热与清理：服务重启后总览「基线预热中」持续多久；每小时样本清理期间订单确认耗时（「执行质量」的发单到确认 P90）有没有抬高。
- 「未开仓」原因与真实情况是否一致：到线被挡的行写的原因，对照实盘事件与 `skipStats`。
- 只读 MCP：真实只读令牌下 `state` 的 `gate`、`live` 的 `marks`、`tradedMore`、`outcomes`、`breakdown` 返回正常，返回体没有被 100 KiB 截断，不含账户标识。

## 待实测：DEX 价差执行质量（dexspread.md 第 23 节，v0.118.0）

只在替身交易所与单元测试上验证过，没有连过真实账户下单。上线后核对，结果回填本节与 [dexspread.md](dexspread.md)：

- 先发 Entropy 腿：`lighter|entropy`、`rh|entropy` 配对上，对比升级前后实盘页「执行质量」里开仓第一腿的未成交率与逆向滑点；Entropy 第一腿成交后 Lighter 第二腿的成交率。
- 第二腿等待：单腿（`single_leg`）次数是否下降；重试补上的那些笔，第二腿实际成交价离第一次限价多远、等了多久；`hedgeAbortBps` 提前放弃出现的频率，以及放弃时回补第一腿的实际滑点。
- 第二腿经济边界：逐单记录里第二腿限价离预期价超过 `limits.slippageBps` 的笔数（这些是经济边界放宽的），它们开仓后的净额是否仍为正。
- 回归平仓保利：回归平仓前两次按收紧限价的成交率；一条腿先成交、另一条按原滑点平掉的次数与这些笔的净额；对比升级前后回归平仓的平均净额。
- 重试间隔：默认 500 毫秒下 Lighter 发单限流余量（一笔开仓最多 8 笔第二腿）。

## 待实测：DEX 价差开仓刹车与新鲜度（dexspread.md 第 24 节，v0.119.0）

只在替身行情与单元测试上验证过，没有连真实账户。上线后核对：

- 默认 15 秒开仓报价年龄在安静市场的拦截频率；Lighter 盘口与 Entropy `l2Book` 同价确认是否足以让正常机会通过，不能用放宽平仓报价来迁就开仓。
- 默认 300 毫秒对冲腿静默期减少第一腿未成交与逆向滑点的幅度；高活跃配对是否被长期挡住。
- 60 秒 100 基点波幅暂停与 10 分钟 3 次漏单暂停的触发原因、实际暂停时长和恢复后的成交情况。
- 默认 2 秒信号延迟在服务器负载高、风控读取慢时的拦截情况；需要时再按实测调整，不直接关闭。
- 可选动量过滤开启后的拦截与成交改善，默认仍关闭。

## 待实测：DEX 价差对冲腿静默期满复判（dexspread.md 第 25 节，v0.121.0）

只在替身行情与单元测试上验证过，没有连真实账户。上线后经只读 MCP 的 `varlighter`（`view=state` 的 `sources.push.recheck`，`view=live` 的跳过统计与成交）核对：

- `scheduled`、`traded`、`gone`、`blocked` 的比例：`gone` 占绝大多数说明价差撑不过 300 毫秒静默期，再评估信号质量而不是放宽静默；`traded` 有一定占比时看这些笔的第二腿成交率与单腿次数。
- 复判后开仓的第一腿（Entropy）成交率、第二腿滑点，与此前先发 Lighter 腿时 `canceled-too-much-slippage` 的比例对比。
- 高活跃配对上复判的频率与 DEX 价差服务的事件循环延迟（每个配对同一时刻最多一个定时器）。

## 待实测：只读 MCP 领先接口与下单测速（dexspread.md 第 26 节，v0.122.0）

只在替身交易所、离线样本库、本地预览与单元测试上验证过，尚未连过真实主网交易所下单测速或线上令牌联调。上线后核对，结果回填本节与 [dexspread.md](dexspread.md)：

- **Entropy 统一账户 vs 标准模式下单延时对照**：先在 `unifiedAccount` 模式下对 `NVDA` 跑一轮 5–10 笔 `far_ioc` 测速，再于 Hyperliquid 切换为 Standard（`default`/`disabled`）模式并将资金划入 `io` 盘后按同参数跑一轮对照，记录 `infoRttMs`、`httpMs`、`totalMs` 与冷热首单差值，核实此前实盘 647–851 ms 延时中有多少来自统一账户模式。
- **Lighter 主网 / RH 远价 IOC 实测**：核实买一向下偏离 300 bps 的 IOC 买单在两个场所上是否稳定经私有 WS 确认 `canceled-*` 零成交、`confirmSource` 与 `httpMs`/`totalMs` 表现，以及与实盘订单的耗时一致性。
- **线上只读 MCP**：在真实只读令牌下核实 `varlighter(view="lead")`、`varlighter(view="lead_analyze", symbol="NVDA")` 与 `varlighter(view="order_bench")` 返回体体积在 100 KiB / 512 KiB 上限内，且不含任何账户地址、编号或私钥片段。

## 待实测：Lighter 一档加订 ticker（dexspread.md 第 28 节，v0.125.0）

只在本机公共行情（主网 BTC/ETH/NVDA、RH BTC）与单元测试上验证过，没有在服务器与真实账户上核对。上线后经只读 MCP 的 `varlighter` 核对：

- 服务器上 ticker 相对盘口的领先是否与本机实测（中位 29–45 毫秒）一致；RH 上除 BTC 外的市场 ticker 是否正常推送、是否带 `last_updated_at`；各市场上 ticker 与盘口的 `last_updated_at` 是否同一时钟，盘口批次的值是否不小于批内最后一次一档变化的撮合时间。
- 一档变化变多后，`view=live` 跳过统计里「对冲腿静默期」的次数与 `sources.push.recheck` 各项相对升级前的变化；开仓次数与第一腿成交率的净变化。
- DEX 价差服务的事件循环延迟与 `onTop` 判断耗时是否因推送变多而上升。
- 领先测量页里 Lighter 新出现的交易所时间差是否合理。


## 待实测：DEX 价差阶段 1 快速下单通道（[dexspread.md](dexspread.md) 第 29 节，v0.126.0 / v0.126.1）

已实测进展与待复测项：

1. **Entropy 持久化 WS 下单通道（`EntropyExecStream`）**：2026-11-29 已在标准模式（`disabled`）下完成 `NVDA` 10 笔实测，`WS 10 / HTTP 0` 全走 WS（公共基线 `39 ms`、提交 P50 `664 ms`，冷热首单 `607 ms / 679 ms`），主耗时为交易所撮合确认；断线降级 HTTP 的线上偶发场景待长跑观察。
2. **Lighter / RH 私有 WS `jsonapi/sendtx`**：2026-11-29 `v0.126.0` 在 RH `NVDA` 测得 WS 往返 `8–10 ms`，但因 `data.tx_info` 误传为 JSON 字符串被交易所连续 3 笔拒单（`21501: invalid tx info`）；`v0.126.1` 已改为 JSON 对象，待更新服务器后复测提交成功率、`wsSendHits`/`wsSendFallbacks` 与端到端成交确认表现。
3. **预热与主循环去阻塞收益**：`trading-platform-dex.service` 在多币对活跃+领跑测速同时开启时的 RSS 内存占用、事件循环延迟及 30 秒空闲 `PASSIVE` WAL 检查点耗时待长跑观测。


## 待实测：DEX 价差实盘逐笔一档录制（[dexspread.md](dexspread.md) 第 30 节，v0.127.0）

只在替身行情、临时目录里的真实 SQLite 与单元测试上验证过，没有在服务器上跑过。上线后经只读 MCP 的 `varlighter` 核对，结果回填本节与 [dexspread.md](dexspread.md) 第 30 节：

- `view=state` 的 `sources.record`：`on` 为真、`legs` 等于启用配对的腿数、`written` 持续增长、`dropped` 为 0、`error` 为空。
- 美股盘中每条腿每天的实际行数与 `bytes` 的增长速度，7 天保留下库的大小离 20 GiB 上限有多远；`pending` 是否长期接近 0（工作线程跟得上）。
- 录制上线前后 DEX 价差服务的事件循环延迟、`onTop` 判断耗时与内存占用有没有变化。
- `view=ticks` 读出的一档与同一时刻 `view=samples` 的 `aBid0`/`aAsk0`/`bBid0`/`bAsk0` 是否一致；`view=signals` 的条数与 `view=live` 跳过统计、`sources.push.recheck` 是否对得上。
- 服务重启前后的缺口有多长（停止时最后不到一秒的行可能丢，重启后第一条由每秒核对补上）。

## 待实测：逐笔录制的 Binance 合约参考腿（[dexspread.md](dexspread.md) 第 36 节，v0.139.0）

只在单元测试与替身连接上验证过；开发机连不上 Binance，真实工作线程只走到「目录请求超时」这条失败路径。上线后经只读 MCP 的 `varlighter` 核对，结果回填本节与 [dexspread.md](dexspread.md) 第 36 节：

- 服务器能否连上 `fapi.binance.com` 与 `fstream.binance.com`（经不经代理）：`view=state` 的 `sources.record.binance` 里 `connected`、`catalogAt`、`error`。
- `pairs`、`matched`、`symbols` 是否与在录配对相符；对上的合约是不是同一个标的，有没有该录的配对被 5% 核价挡掉（日志里的「不录」）。
- `view=ticks`、`leg=binance` 每个合约每天的行数、`dropped` 是否为 0、`ticks.sqlite` 的增长速度，Binance 腿占库的比例（它与两条腿共用 20 GiB 上限，写满时两条腿也停写）。
- 服务器经代理出网时，工作线程里的行情连接是否走了代理。
- 这条腿与两腿在本机接收时间上的对齐情况，和领先测速（`view=lead_analyze`）对同一标的给出的领先延迟是否一致。
- 工作线程多一条连接后服务的内存与 `/api/host` 事件循环延迟有没有变化。

## 待实测：逐笔录制开关与 Var 腿分钟轮询落库（[dexspread.md](dexspread.md) 第 46 节，v0.158.0）

只在单元测试、替身预览端（`dev-varlighter.ts`）与无头浏览器开关交互上验证过，尚未在真实服务器上带实时 Var 行情与登录态 token 跑过。上线后经 `#/varlighter` 页面与只读 MCP `varlighter` 核对并回填本节：

- 在 `#/varlighter` 切换 `逐笔录制总开关` OFF→ON 与单独关闭再打开 `Var` / `Binance 参考腿` 后，`POST /api/varlighter/recording` 的开关状态经 DEX 服务重启是否仍持久保留，且关闭总开关后工作线程退出、重新开启后恢复写入前是否正常带断点且无额外 `dropped`。
- 开启「仅采集」且规格一致的含 Var 配对后，实际登录态 `TokenQuote`（同代码取最小 `qty`）与公开 `metadata/stats` 回退在 `view=ticks`（`leg=a` 或逆序对 `leg=b`）写下的时间戳是否严格按 60 秒轮询源时刻递增、`60s flush` 未多出假关键帧且 `dropped` 保持为 0。
- `Binance 参考腿` 在关闭分场所开关时是否立即断连，且仅含 Var 的配对是否正常驱动 Binance 参考腿核价与入库。

## 待实测：逐笔录制按币种名单（[dexspread.md](dexspread.md) 第 50 节，v0.164.0）

只在单元测试、替身预览端（`dev-varlighter.ts`）与浏览器交互上验证过，尚未在真实服务器上跑过。上线后核对：

- 升级后 `sources.record.settings.symbols` 是否等于升级前在录配对的币种，事件里是否有一条「逐笔录制改为按币种名单…」，DEX 服务重启后名单是否保持。
- 每个币种改为在所有上架场所录之后，`venueLegs`、每日写入行数与 `ticks.sqlite` 增长相对升级前的变化，是否仍远离 20 GiB 停写线。
- 升级前后对比 Lighter 主网与 RH 两个行情流的盘口订阅数与流量、推送判断与下单链路延时、录制的 `pending` 与 `dropped`：迁移出的币种会自动占用原本空着的盘口名额，确认没有拖慢实盘；如有影响，关对应场所的录制开关或移出币种。
- 加入一个从未启用过配对的币种后，`view=ticks` 能否读到它在各场所的逐笔；Lighter 名额用满时排在后面的币种是否标 `stats` 且仍约每秒有一档；实盘新启用一个配对占走名额时，名单末位的币种是否从 `tick` 降为 `stats`、表里是否留下断点，停用后是否恢复。不属于任何配对的币种按 [dexspread.md](dexspread.md) 50.1「怎么读」拼配对键读取。
- 停用一个在名单里的配对后该币种是否继续录；把在用配对的币种移出名单后是否停录而实盘盘口订阅与下单不受影响。

## 待实测：逐笔录制的 Arcus 参考腿（[dexspread.md](dexspread.md) 第 48 节，v0.161.0）

已在开发机直接实测公开 `GET https://api.arcus.xyz/v1/markets` 与 `wss://api.arcus.xyz/v1/ws` `bbo`/`ping`/`unsubscribe` 报文协议，录制逻辑目前仅在单元测试、替身连接与无头浏览器开关验收上跑过。上线后经 `#/varlighter` 与只读 MCP `varlighter` 核对并回填本节：

- 生产环境经代理访问 `api.arcus.xyz` 时工作线程中的 `fetch` 与 `WebSocket` 是否稳定连通：`view=state` 的 `sources.record.arcus` 里 `connected`、`catalogAt`、`error`、`matched` 与 `symbols`。
- 美股与大宗标的一档变化密度、仅 `size` 变化过滤效果、`K` 前缀合约（`KPEPE-USD`、`KBONK-USD`）核价与 `view=ticks`（`leg=arcus`）增量续拉及空侧断点的实际分布；与 Binance 参考腿及 DEX 双腿共享 20 GiB / 2 GiB 停写限额的库增长比例。
- 仅开 `Arcus 参考腿` 时工作线程退避重启恢复，以及单独关闭/开启 `Arcus 参考腿` 后 `pair_ref_sources` 写入与 `Binance 参考腿` 互不影响的表现。
## 待实测：DEX 价差止损持续确认（[dexspread.md](dexspread.md) 第 31 节，v0.133.0）

只在单元测试、替身后端的本地预览与周末逐笔录制的离线核对上验证过。上线后经只读 MCP 的 `varlighter` 核对，结果回填本节与 [dexspread.md](dexspread.md) 第 31 节：

- `view=state` 的 `sources.push.stopConfirm`：`recovered` 占 `pending` 的比例（被过滤的插针有多少），`confirmed` 后实际平仓价相对触线时多亏了多少基点。
- 确认是靠连续确认还是靠 3 倍总时长上限达成的大致比例（同价不推的冷门腿会常拖到上限），上限是否需要调。
- 实盘事件里「止损线触及后 N 毫秒内恢复，不平仓」的分布；有没有确认期间价差持续恶化、1 秒后以更差价格止损的情形，据此决定 1000 毫秒是否要调。
- 工作日行情下按第 31.6 节同样方法复核对冲腿静默期与 Entropy 第一腿滑点（周末只有 6 笔真实开仓）；若把 `openLegASlippageBps` 调到 3，核对首腿成交率与开仓偏离的变化。

## 待实测：ASTER 双边挂单平仓（GTX，[aster-unwind.md](archive/aster-unwind.md)，v0.131.0；已下线（v0.244.0），记录保留）

拆单已随 ASTER 配对在 v0.244.0 下线（[pair-removal.md](pair-removal.md)），本节及其 v0.132.0、v0.135.0 两小节不再实测，只作记录。

只在替身交易所（含跨子账号 STP 校验）与单元测试上验证过，尚未在真实 ASTER 账户上实盘挂单平仓。上线后先用小单量核对，结果回填本节与 [aster-unwind.md](archive/aster-unwind.md)：

- **GTX 与只减仓参数**：双向持仓（`LONG` / `SHORT`）不带 `reduceOnly`、单向持仓（`BOTH`）带 `reduceOnly=true` 的 `LIMIT + GTX` 委托在 `XAGUSD1` 上被交易所正常接受；触及对手盘时交易所是否稳定返回 `-5022` 或立即 `EXPIRED`。
- **剥离己方深度与用户推送**：`ORDER_TRADE_UPDATE` 实时推送对 `unw-*` 限价成交与撤单的到达延时（能否在下一轮 3s 轮询前触发快速追平），以及 `-2011` 撤单查重在部分成交后撤单场景下的终态核对。
- **多轮平仓实现价差**：在欧美白银时段用小单跑数批 `XAGUSD1` 拆单，核对页面展示的双边成交均价、实现价差与账户 `positionRisk`/成交流水的一致性，以及 120s 出口 IP 请求权重余量（确认不挤占保证金划转与 ADL 预留）。

### v0.132.0 新增待实测（WS 盘口推送 + HIDDEN 隐藏单）

- **按需盘口 WS 保活与回退**：核实服务器日志中 `wss://fstream.asterdex.com/ws/<symbol>@depth10@500ms` 的 30 秒 `LIST_SUBSCRIPTIONS` 保活稳定性（长跑无每 4–7 分钟 1006 断连）、启动/暂停时的即时建连/断连状态，以及触发急撤后的实际撤单响应延迟与 `GET /fapi/v3/depth` REST 权重节省幅度。
- **`HIDDEN` 隐藏单实盘行为**：用极小单量在 `XAGUSD1` 实测 `LIMIT + HIDDEN` 委托回报、实际 Maker / Taker 费率及撮合优先级（对比公开 `GTX` 的成交速度与是否出现发单在途跳穿吃单）。

### v0.135.0 新增待实测（100ms 合并流、标记价防毒流与成交追平提速）

- **`depth10@100ms` + `markPrice@1s` 合并流稳定性与回退**：实盘验证 `wss://fstream.asterdex.com/stream?streams=<symbol>@depth10@100ms/<symbol>@markPrice@1s` 在 `XAGUSD1` 等合约上的首帧到达时间、长跑保活与无深度时自动回退 `@depth10@500ms` 的真实表现。
- **标记价防毒流触发率与实盘实现价差**：对比开启/关闭 `markGuard` 在白银高波动时段的买/卖单暂停频率、单边成交后即时追平与紧保护 1-tick 撤单带来的平均平仓实现价差改善幅度（及撤挂权重余量）。

## 待实测：XYZ 场所接入与自适应套利（[dexspread.md](dexspread.md) 第 37 节，v0.141.0）

- **并发 IOC 与代理核对**：在真实 Hyperliquid 双腿（`xyz|entropy`）及跨所配对（`lighter|xyz`）上极小单量核实 `parallel_ioc` 双腿并发 IOC 成单延时、双边滑点分布，以及复用 `agent-proof.ts`（`checkEntropy` / `agentProofs` 60 秒缓存 + 后台 30 秒补核）在并发/顺序发单下的实盘表现与 `settle` 补救路径。
- **非 `growthMode` 目录与费率**：核实 `xyz` 目录 `growthMode === 'enabled' / 'disabled'` 与 `deployerFeeScale` 的实盘返回值、10× 费率拦截日志及与后台 `xyzFeeBps` 覆盖的账单对账。
- **`unifiedAccount` 共享保证金与曲线去重**：在真实同一地址下同时持有 `io` 与 `xyz` 仓位/挂单时，核实现货 USDC `token === 0` 可用额对半分配、HL-Lighter `committedSinceRead` 扣减及 `sharedMarginWith` 曲线去重统计精度。
- **回滚前平清演练与只读接口**：确认平清全部 `xyz` 仓位及在途切片后回滚至 `v0.140.0` 的完整性；核实开启 `portfolio` 只读令牌后 `GET /api/varlighter/arb` 的响应体积（< 512 KiB）。

### v0.145.0 新增待实测（Hyperliquid 同所批量下单与并发 IOC 不追单）

- **Hyperliquid 跨子盘单次批量下单**：在真实账户上验证 `xyz|entropy` `parallel_ioc` 开仓与双腿并发平仓经 `placeBatch` 单次 `/exchange`（含 WS `post`）同时发送 `xyz:*` 与 `io:*` 订单的成单延时、同块相邻 `oid` 率及部分成交/拒单下的 `statuses` 返回。
- **`parallelHedgeLimit` 单腿回补收敛**：实盘观察 `parallel_ioc` 出现单腿未成交且对手盘跳穿经济边界或直接平第一腿等价边界时，立即停止追高并 `reduceOnly` 平掉已成交腿的实际滑点与单腿净损益表现。

### v0.147.0 新增待实测（并发 IOC 实时深度动态缩量与 50 bps 漂移护盾）

- **薄盘口自动缩量触发与成交质量**：在 `xyz:MU|entropy:MU` 等美股薄盘口标的上核对 `实盘开仓信号…（实时盘口缩量：A … / B … 美元）` 与盘口不足拦截日志的触发比例，以及缩量后 `openB` 部分成交/单腿率下降幅度。
- **50 bps 漂移护盾下双边滑点与回归平仓**：在手动将页面「实盘限额 → 滑点保护」与「自适应最大保护 IOC 滑点」上调至 `50 bps` 后，统计单笔开仓两腿实际滑点分布与 `parallel_ioc` 回归平仓一次全成率（确认不再发生 `closeB` 首轮 5 bps 滑点落空追价）。

### v0.252.1 新增待实测（同连行情与 `src` 延迟门禁、同钱包 `placeBatch` 并发纠偏、72h 连续中轴，[dexspread.md](dexspread.md) 第 77 节）

- **共享 Hyperliquid WS 与 `src` 到达延迟门禁**：在生产服务器真实网络下观察 `entropy`（`io:*`）与 `xyz`（`xyz:*`）复用单条 `wss://api.hyperliquid.xyz/ws` 后的双腿 `deliveryLagMs`、双腿偏斜 `|lagA - lagB|` 分布、静默夜盘 0 误杀表现，以及持续慢流（`>= 2500 ms`）主动重连日志触发率。
- **同钱包 `placeBatch` 并发 IOC 与单片减仓保护**：在页面 `#/varlighter/arb` 一键同步宽哥并发参数（`openMode: 'parallel_ioc'`、`10–25 bps`、`minEntryBps: 5.5`）后，用极小单量核实 `keys.xyz` 与 `keys.entropy` 显式填同一签名钱包时的开仓、`l2NetExec` 及单片 `rolling_unwind` 均走单次 `placeBatch`，以及单片减仓遇盘口回撤或零成交时无损退回 `open`（不触发 50–300 bps 强平）的真实账单净损益。
- **72h / 12h 半衰期连续中轴跨美股开收盘稳定性**：连续观察 `xyz:NVDA|entropy:NVDA` 等标的跨美股盘前、正盘开盘（09:30 NY）与收盘边界时的 `valueForL2` 中轴平滑度，以及出现历史亏损触发正值 `telemetryAdjBps` 后存量仓位按未惩罚纯减仓轨正常平清、不误反手新开的表现。

### v0.255.1 新增待实测（`xyz↔entropy` 高飞行延迟与美股开盘高波防御，[dexspread.md](dexspread.md) 第 79 节）

- **分层抬轨分化效果**：在 `xyz:NVDA|entropy:NVDA`（低滑点厚盘）与 `xyz:SNDK|entropy:SNDK`（高滑点/连亏）同场实盘中核对 `NVDA` 继续维持 `l2Band ~4 bps` 灵敏开仓，而连亏或超额飞行滑点（`ewmaSlippageBps > 2.8`）标的即时抬高开仓/翻仓轨、同时 `l2UnwindBand*` 保持未惩罚基线正常减仓不锁死。
- **`4–10 bps` 收敛与倒挂成交拦截**：确认升级启动后 `L2_PARALLEL_IOC_SLIP_MIGRATED_KEY` 将原 `10–25 bps` 预设平滑迁为 `4–10 bps`，在 `httpMs = 700–1050 ms` 下开仓倒挂单笔亏损显著下降且低 `fillRate` 不再盲目放大滑点追价。
- **惩罚期禁翻仓与 5 秒短窗波幅门禁**：核实 `l2FlipBlocked` 激活后仅通过 `cross_unwind`/`rolling_unwind` 平回零仓不再连续跨零反手挨打；美股 22:30 开盘短窗单腿急跳期间新开仓被 `5 秒中间价波幅过大` 暂缓且窗口滑过后自动恢复，存量持仓纯减仓零阻断（`L084`）。

## 原生跨所套利待实测

v0.271.0 的金额梯度已完成模拟验证。实盘仍待核实不同委托量的 Variational 询价、两所部分成交后的剩余数量、只平不开与断线重启后的逐档减仓。

待核实 Binance、Bybit、OKX 与 Variational 原生账户上的首次开平仓、部分成交后的实际对冲与断线恢复；针对 Variational 新增场所，另需实测 OLP 市价开平仓与实际成交滑点（含 `< 1 bp` `slipHeadroom` 拒绝发单路径）、运行中 `vr-token`/`vr-ll-token` 后台刷新与同钱包更新衔接、`cancelable: false` 场所超时转人工核对流程、以及 Variational（USDC）对三所（USDT）跨币结算保证金与实际收益口径。交易规则与操作入口见 [原生跨所套利](native-spread.md)。

已实测（2026-12-18，v0.307.1）：Variational 市价平仓单的保护价只比买一低约 0.1%。查单先回 `pending`，超过 60 秒仍无终态，任务转人工；Omni 页面最终显示 Rejected，原因为 “Max slippage exceeded”，零成交，两所仓位未变。期间平台读到的 `pending` 行没有任何累计成交字段（报「缺少可核对的累计成交数量」），与 12-07 实测的全额成交行一致。v0.307.2 起查单读到无累计字段的 `rejected` 按零成交结清：在 60 秒收尾等待期内读到时任务自动以首腿未成交结束；像这次 `pending` 超过等待期的，仍先转人工，拒单到达后委托显示零成交，人工确认即可释放。待核实：该拒单行的原始状态拼写（页面显示 Rejected，原始 JSON 未导出，若实际为 `failed` 等则本修复不生效）；`/api/orders/new/market` 即时回执里拒单的字段形态；`failed`、`canceled`、`expired` 的真实字段形态。

### v0.152.0 新增待实测（相关套利仓位与执行账户资产只读核对）

只在四所替身与模拟账户验证过，部署后在真实账户连接 `#/native-spread` 核对以下只读返回与口径：

- **Binance**：普通单币种（`USDT`、`usdt: null`）、联合保证金（`multiAssetsMargin: true`，总权益按 `USD` 与 `usdt` 分项）及组合保证金（`portfolio-margin` 经 `/papi/v1/account` + `/papi/v1/balance` + `/papi/v1/um/positionRisk`）全量读取的字段映射、`notional` 正负取值及与 Binance 页面权益/可用余额一致。
- **Bybit**：统一账户 `/v5/position/list` `settleCoin=USDT&limit=50` 多页游标翻页与 `/v5/account/wallet-balance` 字段对齐（总权益 `USD` 与 `coin=USDT` 权益/浮盈亏，以及缺钱/缺权时的报错降级）。
- **OKX**：`/api/v5/account/positions?instType=SWAP` 全量读取下含非加密 TradFi 合约（如美股/商品永续 `instCategory` 跳过而不阻断加密腿）、含 `ctVal` 张数换算（`quantity * markPrice` 与官方一致）及跨全仓/逐仓保证金模式混持时的错配提示与禁手平表现；`/api/v5/account/balance` 与官方账面一致。
- **Variational**：经 Python 桥调用 `GET /api/portfolio?compute_margin=true` 与 `GET /api/positions` 是否稳定通过 Cloudflare，核实 `balance`（含 `upnl` 与子账户总净权益）、`margin_usage` 与实时仓位 `qty`/`value`/`upnl` 是否与 Omni 官网账户余额及持仓完全一致；验证失效 `401 x-omni-auth: r` 触发立即清槽。

### v0.207.0 新增待实测（原生跨所 Aster 与 Bitget 场所，[native-spread.md](native-spread.md)「Aster 与 Bitget 场所」）

以下结论都只在替身交易所上验证过，真实账户用最小数量实测后把结果记在这里。

- **Aster 账户核对**：真实账户上 `canTrade`、持仓模式与多资产模式的返回形态，以及读多资产模式需要的 API 钱包权限；多资产模式打开时保存是否被拒绝。
- **Aster 下单**：IOC 限价单与市价单 `RESULT` 应答的真实字段；客户订单号 36 位上限；请求有效期 120 秒是否覆盖 nonce 窗口；`-4061`（持仓方向不符）按明确拒绝处理是否正确。
- **Aster 股票合约**：`symbolType` 与 `underlyingSubType` 的实际取值，已核对股票合约能否通过合约核验并成交。
- **Aster 资金费周期**：`fundingInfo` 没列出的合约，详情与资金费差是否如实显示为空。
- **Bitget 账户核对**：经典合约账户的权限码、`posMode` 字段是否总返回；升级账户能否稳定返回 40085 并切至 V3 核实，UTA 实户的单向持仓字段、策略委托、游标、全仓权益与手续费方向待核实；带提现权限的 Key 是否出现警告。
- **Bitget 下单**：`clientOid` 只含字母数字的 30 余位编号是否被接受；IOC 下单应答形态；部分成交与完全未成交时查单与成交明细是否一致；`reduceOnly: YES` 的减仓在单向持仓下是否按预期；活动委托实际返回 `state` 还是 `status`，百笔以上成交的 `endId` / `idLessThan` 分页是否连续。
- **Bitget 查无与重复**：查无错误码 43001、重复 `clientOid`（45034、50060、43118）与无单可撤（22001、43004）的真实返回；`/api/v2/public/time` 的 `serverTime` 字段。
- **Bitget 股票合约**：`<代码>STOCKUSDT` 合约在休市时段的下单拒绝码与盘口形态。
- **跨所组合**：Aster / Bitget 对 Binance、Bybit、OKX（同为 USDT）与对 Variational、Hyperliquid（USDC，跨币提醒）的手动开平仓、自动规则与持仓归属。
- **账户隔离**：原生跨所的 Aster 账户与 ASTER 配对、接针、拆单账户相同时保存被拒；接针页面录入原生跨所账户时被拒；两个方向同时保存时也只有一方能成功。
- **回退**：移除两个账户后切回 `v0.206.1` 的回退预览是否放行；留有账户或任务时是否给出阻断项。
- **Bitget 资金费结算时间**（[monitor.md](monitor.md)）：合约价差页 Bitget 腿的下次结算倒计时与交易所页面一致，1 小时、4 小时、8 小时周期的合约各看一个。
### v0.205.0 新增待实测（原生跨所 Hyperliquid 场所，[native-spread.md](native-spread.md)「Hyperliquid 场所」）

只在替身 `/info`、`/exchange` 上验证过，没有用真实账户下过单。部署后用专用子账户与最小数量确认：

- **账户核对**：`userRole` 对 API 钱包返回的主账户、`subAccounts` 对子账户归属、`extraAgents` / `webData2` 的授权到期时间是否与页面一致；授权过期或被撤销后连接器是否停用并在页面提示。
- **IOC 下单应答**：全成、部分成交、「无法立即成交」、价格或数量不合规则各自的 `statuses` 形态；子账户经 `vaultAddress` 下单、`expiresAfter` 过期被拒的实际报错文本。
- **查单口径**：`orderStatus` 里 `sz` 是否为剩余量、`origSz` 是否为委托量；按 `cloid` 查不到时是否稳定返回 `unknownOid`；`userFillsByTime` 是否包含 HIP-3（`io:`）成交、是否带 `cloid`，单页上限与翻页。
- **HIP-3 股票永续**：`io:` 盘在统一账户与标准模式下的保证金来源（是否需先把 USDC 划入该盘）、逐仓限制、休市时段下单的应答，以及 `clearinghouseState` 按盘读取的权益相加是否与官网账户总权益一致。
- **对冲腿保护价**：对手价外加 5% 的 IOC 在薄盘口上的实际成交滑点；盘口 REST 读取延时对首腿价格界限的影响。
- **跨币结算**：Hyperliquid（USDC）对 Binance / Bybit / OKX（USDT）配对的保证金占用与收益口径；与 Variational（USDC）配对时页面不再提示跨币。
- **回退**：移除账户后切回 `v0.204.0` 的回退预览是否放行；留有 Hyperliquid 账户或任务时是否给出阻断项。

### v0.153.0 新增待实测（1:1 股票与 ETF 永续原生跨所交易）

已在 Variational 公开 `/metadata/v2/stats` 与 WS `/prices` 及三家 CEX 公开合约目录上核对元数据字段，但尚未连接真实交易账户下过真实股票/ETF 订单。部署后用最小数量确认：

- **Variational `perpetual_rwa_future`**：认证询价（`/api/quotes/indicative`）、下单（`/api/orders/new/market`）、持仓读取（`/api/positions`，含可能省略 `kind` 字段的美股/ETF 行）与查单（`/api/orders/v2`）在 `kind: 'equity'`（如 `INTC`、`SPCX`）与 `kind: 'etf'`（如 `QQQ`、`EIDO`）上的实盘表现；美股休市时段下单与 `400/404/422` 单次切换重试行为。
- **CEX 1:1 股票/ETF 永续**：Binance `TRADIFI_PERPETUAL`（美/港/韩/A 股标的市场交易时段及步长精度）、Bybit `stock`/`ETF`（`underlyingTicker` 与 `minOrderQty`）及 OKX `instCategory: '3'`（含 `ctVal !== 1` 如 `0.1` 的张数折算）跨所双腿开仓、手动「带入平仓」与 `reduceOnly` 自动规则闭环成交。

## 待实测：Variational `vr-ll-token` 自动续期（[monitor.md](monitor.md)「M-3d-3」，v0.148.0）

只在替身 `omni.variational.io`（`test/monitor-fake.ts`）、本机 Windows 进程与替身后端浏览器上验证过，尚未在真实服务器上用真实 Variational 会话实测。部署后在页面写入一对真实 `vr-token` 与 `vr-ll-token`，从日志与页面状态确认以下事项：

- 服务器经 `python3 -I -B scripts/variational-request.py` 调用 `POST https://omni.variational.io/api/auth/refresh` 是否通过 Cloudflare（不返回 `403 cf-mitigated: challenge`），以及是否需要携带或轮换其它 Cookie。
- 当前 1 小时过期口径的 `vr-token` 实际提前多少秒允许换发新 token（目前预设提前 120 秒试探、28 秒窗内每 5 秒重试）。
- `POST /api/auth/refresh` 是否在 `Set-Cookie` 中返回新的 `vr-ll-token`（滑动续期），或保持原 7 天有效期直到到期。

## 待实测：Entropy 单边剥头皮实盘（[dexspread.md](dexspread.md) 第 45 节，v0.157.0）

- 线上实盘开启 `sndk_balanced` / `nvda_conservative_rev` 后，`prePlaceMs` + HTTP 下单全链路实际延迟及真实吃单滑点与 72 小时 700ms 逐笔回测结果的偏差（按 `trades` 遥测字段核对）。
- `flip` 模式下 2× IOC 反手单在盘口流动性不足时出现部分成交、未满旧仓平仓与刚平完未建满新仓三种分支的真实成交回报与对账精度。
- 同一 Entropy 合约在双腿实盘、`orderBencher` 测速与单边剥头皮三者之间动态切换/平仓时的跨模块互斥（`409 pair_busy`）与共享 `expectedEntropy`/`committedEntropy` 对账稳态（含 `unifiedAccount` 与 `halt` 触发门槛）。
- 日亏上限触发 `halt`、`DISMISS` 人工结清卡住持仓及 `dex-live` 飞书分类告警在真实运行中的推送时机与去重表现。

### v0.162.0 新增待实测（独立剥头皮账户 `entropy_scalp` 与 Binance 美股永续领先源，[dexspread.md](dexspread.md) 第 49 节）

- **主钱包非统一账户切换与 `entropy_scalp` 独立隔离**：将主钱包上的 `io` 与 `xyz` 均切换为非统一账户（`disabled`/`default`），并接入全新独立钱包 `entropy_scalp` 后，在 `#/varlighter/accounts`、资产账本与 `readiness` 上核实三者余额、`marginSummary`、未计重复去重及双腿实盘不受剥头皮占用/互斥影响。
- **`entropy_scalp` fail-closed 与实盘剥头皮**：在真实账户上验证切换为非统一模式后开新仓/反手解锁、错切回 `unifiedAccount` 或重址时立即阻止开仓/反手且 `reduceOnly` 平仓与 `DISMISS` 不受阻断，以及从旧版切换后的遗留非 Binance 仓位转 `stuck` + `halt` 人工结清流程。
- **Binance `TRADIFI_PERPETUAL` 美股永续领先源与多账户费用**：在美股盘前/盘中/休市阶段核实 `fapi/v1/exchangeInfo`（`underlyingType: 'EQUITY'`、`USDT` 优先）、`fstream` `@bookTicker` 与 `topAt` 对齐及 500 bps 跨边护栏，并核对 `#/varlighter/ready` 与只读 MCP `varlighter(view="entropy_cost", account="all"|"entropy"|"entropy_scalp")` 的按账户返佣统计精度。

### v0.165.0 新增待实测（剥头皮账户使用 Hyperliquid 子账户，[dexspread.md](dexspread.md) 第 51 节）

- **子账户下单**：主账户累计成交额满 10 万美元并创建子账户后，录入子账户地址、所属主账户与主账户授权的 API 钱包，核实 `userRole` 对子账户返回 `subAccount` 与 `data.master`、带 `vaultAddress` 的 IOC 单在 `io` 盘被受理并成交（HTTP 与 WS 两条下单通道）、`orderStatus` 按子账户地址能查到。
- **子账户的账户模式与读数**：`userAbstraction`、`clearinghouseState`（`dex: io`）、`userFees` 与 `userFillsByTime` 按子账户地址的返回是否与独立钱包同构；子账户是否能独立保持非统一模式（`disabled` / `default`），与主账户模式是否互相影响。
- **与主 Entropy 共用 API 钱包**：双腿实盘与剥头皮同时下单时共用 nonce 计数器，核实没有 nonce 冲突导致的拒单。

### v0.166.1 新增待实测（剥头皮反手未成交后不再等待 1 秒，[dexspread.md](dexspread.md) 第 52 节）

- **反手重发节奏与请求额度**：`flip` 配对在真实账户上连续 IOC 没对上时，核实两次反手发单的间隔、实际成交率与按地址的额度余量。已核对公开的整批 `status: err` 限流回执，尚无本平台生产限流样本。明确拒单按配对计连续失败，反手至少等一秒，达到阈值暂停新风险。WS 未识别的错误按未知核对原单。分类与恢复见 [DEX 价差第 52.5 节](dexspread.md#525-持续拒单的暂停边界r3回滚版本-v01940)。
- **`iocMiss` 标记**：核实真实应答里 IOC 没对上的文字仍是 `Order could not immediately match…`（2026-12-04 实盘记录如此）；文字变了标记不再出现，反手退回 1 秒等待。

### v0.167.0 新增待实测（剥头皮订单延时拆分与发单前后盘口记录，[dexspread.md](dexspread.md) 第 53 节）

- **新字段取值**：真实订单的 `quotes`（发单与回报时刻 Entropy、Binance 一档）是否都取得到，零成交订单的 `path` 是否有 7 格左右（回报约 0.7 秒）；行情流的内存历史在回报时刻是否仍覆盖发单时刻。
- **撮合时刻与时钟偏差**：`sendToMatchMs`、`matchToAckMs` 的分布是否与 2026-12-04 手工对出的约 450–550 毫秒、约 210 毫秒一致；本机时钟与 Hyperliquid 区块时间的偏差未校正，出现负值或与 `httpMs` 对不上时先查服务器对时。
- **读取耗时**：页面停在剥头皮页签轮询或只读 MCP 读 `view=scalp` 时，`scalpView` 每 10 秒做一次成交时刻查询与一次汇总，和发单在同一线程；在成交历史攒满 200 笔后量一次 `GET /api/varlighter/scalp` 的耗时，并对比页面开着与关着时 `prepMs` 的 P90。
- **只读应答体积**：真实订单记录的单条字节数，默认 `view=scalp`（15 笔、省略逐笔盘口）与带 `symbol` 时各自实际给出的笔数（`tradesTrimmedForSize` 有没有出现）。
- **写入量**：`scalpLiveHistory` 每次平仓整份重写、`scalpLiveOpenMisses` 每次开仓零成交整份重写，订单记录变大后单次写盘耗时有没有拖慢下一次发单（看 `prepMs` 的 P90 有没有上升）。
- **`stats` 口径**：`miss.fillableAtMs` 只按一档价格估计、不看挂单量，用它估「早到 N 毫秒能多成交多少」之前，先和真实成交率对一遍；回测默认下单延迟（700 毫秒）等 `sendToMatchMs` 攒出分布后再校准。

### v0.169.0 新增待实测（剥头皮延时观测，[dexspread.md](dexspread.md) 第 55 节）

- **Binance 行情到达延迟**：`leadFeed.lag` 的 `rawMs`、`clock.offsetMs` 与 `adjustedMs` 在美股盘中与休市时段各读一次；真实 `bookTicker` 是否都带 `T`（`rawMs.n` 是否接近行情条数），`fapi/v1/time` 在服务器上是否读得到（`clockError`），`clock.rttMs` 多大（它的一半是时钟差的误差上限；每次探测先读一遍建连、只给第二遍计时，量级应与 `pingRttMs` 相近，明显偏大说明连接没有被复用）。
- **下单连接往返**：`entropyExec.pingRttMs` 的中位与 P90，和下单测速的 `infoRttMs`（2026-11-30 至 12-03 四次为 23、39、43、123 毫秒）对比；P90 明显高于中位时再查线路与服务器位置。
- **对发单的影响**：行情回调多了一次样本写入，升级前后对比 `prepMs` 的 P90。

### v0.171.0 新增待实测（Binance 领先流多路竞速、无压缩直连与延时拆分，[dexspread.md](dexspread.md) 第 56 节）

- **直连无压缩与 3 路竞速**：在生产服务器上确认 `leadFeed.transport === 'direct'`、`leadFeed.connections === 3`（启用至少一个配对后），观察 `dedupDropped` 是否随 3 路收包稳定递增，以及慢连接是否能平稳维持在线不因去重而每 90 秒重连。
- **尖峰归因拆分**：在 08:00 UTC 整点结算脉冲与美股盘中时段读取 `leadFeed.lag.exchangeQueueMs`（`E−T`）与 `wireAdjustedMs`（`本机−E`），核实 100–260ms 尖峰主要落在币安内部排队还是网络链路、3 路竞速是否明显削平 P90。
- **按实盘按需开 WS**：关掉剥头皮总开关且无持仓后核实 `leadFeed.targetConnections === 0`、`subscribedCount === 0`、`connected === false`，而候选题与参数配置仍可正常显示与保存；在有活跃持仓但总开关关闭时核实对应合约仍持续接收行情直至平仓结束。

### v0.172.0 新增待实测（剥头皮全链路下单与链路延时按时间范围查询，[dexspread.md](dexspread.md) 第 57 节）

- **长周期查询耗时与库体积**：线上持续运行 7–14 天后，实测 `GET /api/varlighter/scalp/telemetry?hours=168` 与 `hours=336` 在主线程的响应耗时，核实 `scalp_orders` 与双分辨率 `scalp_link_hist` 在 `varlighter.sqlite` 中的磁盘增长是否在预期内（满载约 12–17 MB）且不影响发单 `prepMs` P90。
- **升级首日回填与覆盖提示**：核实从 `v0.171.1` 升级后首次打开 `#/varlighter/scalp` 时，历史成交与零成交开仓单已幂等回填进 `scalp_orders`、切换 `7 天 / 14 天` 时诚实显示「全量记录始于 …」与顶卡「（部分覆盖）」、以及新下单后 15 秒轮询与活动指纹刷新及时呈现。

### v0.175.0 新增待实测（剥头皮实盘 3 项执行偏差修复与 Entropy T3 返佣拆账，[dexspread.md](dexspread.md) 第 59 节）

- **静默 `bbo` 跳过率与 3s 提前保活**：升级后观察 `binance:NVDAUSDT|entropy:NVDA` 的 `skipStats.byReason['行情不可用']` 是否从升级前高占比（529/529）显著回落，以及 `HyperliquidStream` 的 3s 静默提前 `ping` 在低波动夜间时段是否维持连续连接段而不触发 Hyperliquid 限流或假死漏判。
- **纯量变过滤与 5 位有效数字外向限价**：核实 Binance `@bookTicker` 纯挂单量变化不再引起冷却解除后的延迟追单、到期平仓由 `onHeartbeat` 正常唤醒，以及 Hyperliquid 委托 `limit_px` 严格外向取整后的 IOC 成交率变化。
- **Entropy T3 返佣实领对账**：在下一期双周 HYPE 返佣发放后，用 `#/varlighter/ready`「Entropy 实际成本与返佣核对」面板将实领 HYPE 折算返佣率与 `expectedTier3RebateUsd`（80% 返佣 / `0.1728 bps` 单边净费率）逐笔核对，确认子账户实际是否享有相同 T3 返佣比例及推荐折扣归零口径。

### v0.176.0 新增待实测（Entropy 130% 返佣口径与负净费率，[dexspread.md](dexspread.md) 第 60 节）

- **T3 自返 80% + 推荐人 T4 全返 50% 实领对账**：在下一期双周返佣发放并收到推荐人链下全返后，分别核对自领 HYPE 与 `expectedSelfRebateUsd`（80%）、推荐人实转金额与 `expectedReferrerRebateUsd`（50%），以及合计返佣率是否符合 130%（Growth Mode 单边净 `-0.2592 bps` / 往返 `-0.5184 bps`）；同时确认剥头皮钱包在 Entropy 侧已正确绑定推荐人 T4 邀请码。
- **延迟返佣现金流与 `dailyLossUsd` 观察**：在高频交易日对比当日 `todayNetUsd`（含 130% 预期返佣）与 `todayNetBeforeRebateUsd`（实时实扣 USDC 后净值）及账户可用余额变化，确认是否存在微亏高频刷量导致返前现金支出显著超出日亏上限的情况，再决定是否增加独立的返前日亏提醒。

### #142 新增待实测（返佣对账凭证，[varlighter.md](varlighter.md) 第 14 节）

- **首期实领逐笔录入**：下一期双周返佣与推荐人全返到账后，在 `#/varlighter/ready`「返佣对账凭证」按真实结算期保存期次、分别录入自返与推荐返还的金额、币种、交易哈希与领币价，核实状态是否落在「已核对」，并据此复核 2% / 0.01 美元容差、结算期起止时刻（含时区）与「实扣 − 实收 = 实际净成本」是否与账户余额变化一致。
- **覆盖起点**：升级前已在采集的账户没有 `coveredFromMs`，升级后第一轮成功且游标推进的同步把那一轮起点（上次游标减 1 分钟）记为覆盖起点。核实：升级后开始、期末已过的结算期显示「成交已采全」；升级前开始的结算期仍显示「期初覆盖未知」；若中途回退到 v0.202.0 再升级，覆盖起点从再升级后重新计起，此前开始的期回到「期初覆盖未知」。

## 待实测（已归档）：Aster 接针（[archive/aster-wick.md](archive/aster-wick.md)，v0.180.0–v0.246.0，已在 v0.259.0 下线）

> 原 `aster-wick` 模块已于 `v0.259.0` 整体下线并替换为基于 Gate + Bitget 的 `cex-wick`（见文末《待实测：CEX 接针》）；以下原待实测小节保留供历史回滚参照。

只在替身 Aster/Binance 连接器、本地替身预览服务与自动化故障注入测试上验证过，尚未在真实服务器和真实资金账户上实测。部署后按以下清单逐项确认，结果回填本节与 [archive/aster-wick.md](archive/aster-wick.md) 第 8 节（历史归档）：

- **同一主钱包名下的子账号（v0.186.2，[archive/aster-wick.md](archive/aster-wick.md) 第 10 节）**：在配对所在主钱包下新开第三个子账号并单独授权 API 钱包，页面「Aster 账户地址（user）」填该子账号地址，确认能通过冲突校验并完成初始化；核对该子账号与配对两个子账号保证金互不影响、单向持仓模式预检通过、用户流与 `wk-*` 挂单只落在该子账号，且配对的划转与 ADL 不把它当作自己的账户。
- **影子观测阶段**：确认直连 Binance `wss://fstream.binance.com/stream` `@bookTicker` 热订阅/退订在 35 币规模下的到达延迟与 24h 重连连续性；确认 Aster `/fapi/v1/exchangeInfo`、`24hr`、`premiumIndex` 与 50 档深度扫描耗时及真实权重消耗（预期常规 200–250/分钟，不挤占划转/ADL 配额）。
- **L205 隔离实测**：复用 `oil` 的 Binance 账户时，确认外部已有持仓、普通/条件委托、执行器 `locks` 及活跃原生跨所规则标的均准确进入「被自动隔离 / 剔除的标的」清单，且原生跨所预览/启动/确认在同一标的被 `aster-wick` 占用时稳定返回 409。
- **小额实盘端到端**：先将每档金额调低至 50–100 美元、总名义上限 500 美元启动实盘，核对 Aster 单向持仓预检、`GTX` `-5022` 拒单频次、真实接针成交后 `ORDER_TRADE_UPDATE` 推送延时与 Binance 同步对冲（PM `/papi/v1/um` 或标准 `/fapi/v1`）往返 P50/P90 及滑点，以及方案 A Aster `GTX reduceOnly` 回归平仓与超时降级双边 IOC 的真实成交表现。
- **实盘提速与原生改单（[archive/aster-wick.md](archive/aster-wick.md) 第 16 节）**：在小额实盘核实真实 Aster Futures v3 对 `PUT /fapi/v3/order`、`POST /fapi/v3/batchOrders`、`PUT /fapi/v3/batchOrders` 与 `DELETE /fapi/v3/allOpenOrders` 的回执与 `GTX` 穿盘错误码、WS `ORDER_TRADE_UPDATE` 改价推送行为，以及接针专用 `signer` 在 `maxConcurrentPerSigner = 4` 并发发包下是否触发网关 `-1022` 乱序拒单。

## 待实测：Apyx CoW Swap 实盘执行与 Binance STRCUSDT 自动对冲（apyx.md 第 6 节，v0.185.0）

只在替身主网 RPC、替身 CoW OrderBook API、替身 Binance 连接器、ethers v6 签名逐字节对拍、本地替身预览与故障注入测试上验证过，尚未在真实以太坊主网热钱包与真实 Binance 账户上下单。部署后按以下清单用小额确认，结果回填本节与 [apyx.md](apyx.md) 第 6 节：

- **24/7 理论 CR 与 Hyperliquid 公开兜底**：核实监控页「实时理论 CR」与 Apyx 官网 Redemption Value 的偏差，以及服务器在 Binance 公开接口受限或未开 `monitor.perpetual` 时正确展示 `Hyperliquid 公开`（`xyz:STRC` 1h 资金费）。
- **热钱包与有界授权**：在 `#/apyx/wallet` 录入小额独立以太坊主网热钱包（确认 `apyx-wallet.json` 权限 `0600`）并配置稳定主网 RPC；对官方 `GPv2VaultRelayer` 发起一笔小额有界 `USDC` 授权与一次 `0` 撤销，核实 EIP-1559 Gas 估算、`checkApproveReceipt`（含 `eth_chainId` 与规范块校验）及链上授权余额刷新一致。
- **Binance `STRCUSDT` 实盘合约规则与 L205**：在真实 `oil` Binance 账户（PM 或标准账户）下核实 `STRCUSDT` 的真实 `exchangeInfo`（`tickSize`、`quantityStep`、`minQuantity`、`minNotional`、`contractType`）与 `bookTicker` 点差，以及 `nativePositions` / `allOpenOrderSymbols` 与 `native-spread`、`aster-wick` 的双向 L205 隔离。
- **CoW 主网限价单挂单、改价与撤单**：先以极深折价（如 `-15%`，单档 `$500`）启动实盘观察 2–3 轮 180s 短有效期滚动挂单，核实 CoW API 接受 EIP-712 `GPv2Order` 与 `OrderCancellations` 批量零 Gas 撤单、30s 保护窗内不双挂、到期后 `validTo + 60s` 链上 `GPv2Settlement.filledAmount` 核验正常。
- **小额实盘闭环**：实盘成交一笔后核对 CoW 正盈余全额入仓、Binance `STRCUSDT` 自动开空对冲成交价与滑点，以及回归或手动退出 `apxUSD → USDC` 卖单成交后的 `reduceOnly` 自动平空与已实现盈亏统计。

## 待实测：逐笔录制的交易所时间（[dexspread.md](dexspread.md) 第 63 节，v0.187.0）

### 已核实（2026-12-05 19:13–19:27 UTC，服务器升级到 v0.187.0 后的头 14 分钟，周六、行情清淡）

数据全部取自服务器录制，经只读接口 `/api/varlighter/ticks` 读出；样本只有 14 分钟，工作日活跃时段需重量一次。

- 升级任务 19:13:24 UTC 完成，其后的问题日志里没有逐笔录制线程的三种报错；升级前的行照常可读，升级后 `leg=b` 与 `leg=binance` 的页都是 6 列。
- Entropy 腿（`entropy:NVDA`，535 行带 `src`）`t − src`：最小 156、p10 207、p25 226、p50 266、p75 328、p90 431、p99 636、最大 742 毫秒。单峰在 200–300 毫秒，右侧拖尾到 700 毫秒，没有负值；按 2 分钟分段的中位数在 223–296 毫秒之间。
- Binance 腿（`binance:NVDAUSDT`，2213 行带 `src`）`t − src`：p50 4、p90 23、p99 108、最大 190 毫秒，与第 55 节 `rawMs`（p50 2.9、p90 3.9）同一量级。服务器时钟与 Binance 撮合时间相差只有几毫秒，所以 Entropy 的 266 毫秒基本不是时钟差，是区块时间到推送抵达的真实滞后。
- 与此前反推的对照：实盘下单耗时（发出到应答，p50 约 730 毫秒）已含应答回程，回测等效延迟反推为 850–900 毫秒，即行情比下单应答再晚 100–150 毫秒；实测行情滞后中位 266 毫秒，量级相符，差额对应应答回程，这一点是推断，没有单独量过。
- 这 14 分钟里带 `src` 之后的行全部带 `src`，没有碰到每秒核对补的行或关键帧，这一项未验证。

### 已核实：成交订单的发单到上链（2026-12-06 读取，订单发于 2026-12-05，上链时刻落库之前）

取自服务器 `GET /api/varlighter/scalp` 的 `stats`（[dexspread.md](dexspread.md) 第 53.3 节，按自编号对成交明细），`binance:NVDAUSDT|entropy:NVDA`，506 笔订单里成交 393 笔：

- `sendToMatchMs`（区块时间减本机发单时刻）：p50 528、p90 629、最大 1438 毫秒。
- `matchToAckMs`（本机收到应答减区块时间）：p50 231、p90 317、最大 839 毫秒；与 `sendToMatchMs` 相加同 `httpMs`（p50 755、p90 913）对得上，也与 Entropy 行情滞后（p50 266）同量级。
- 所以回测交易所口径下的 `latencyMs`，按成交订单看中位约 530 毫秒、P90 约 630 毫秒；此前按 600 毫秒反推，落在两者之间。
- 这只是成交的订单。没成交的 113 笔（开仓单里占三分之一）没有上链时刻，到得晚的订单更容易对不上，所以这组数偏乐观，偏多少要等下面的补查结果。

### 仍待实测

- 没成交订单的上链时刻（[dexspread.md](dexspread.md) 第 65 节，v0.192.0）：升级后看 `scalp/telemetry` 的 `summary.chain`。要核对的：`coverage.miss` 有多少查到了（交易所对一天前被拒的 IOC 订单留不留得住，没有实测过）；`sendToChainMs.miss` 与 `filled` 的差；成交订单里来源为查单（`chainSource: status`）的时刻是否与成交明细一致（确认 `statusTimestamp` 就是上链区块时间）；问题日志里有没有「剥头皮订单上链时刻」开头的报错；补查期间主循环有没有可见的停顿（两条同步读的耗时没有量过）。
- `sources.record` 的 `written`、`dropped` 在升级前后的对比，以及 `ticks` 表确有 `src_ms` 列（这次只从读出的页有 6 列间接确认）。
- 每秒核对补的行与 60 秒关键帧是否确实没有 `src`；一天下来库的增长是否与估计的每币种 3–4 MiB 相符。
- 按 `src` 对齐两条腿重放实盘开仓、反手单时，预测成交率是否回到实盘的 31% 附近（决定回测是否改成按交易所时间取价）。原先的 146 笔都在升级之前，那段录制没有 `src`，做不了；要等升级后有新的实盘单（剥头皮总开关 2026-12-06 为关）。
- 工作日美股时段重量一次 Entropy 腿 `t − src`，看行情密集时滞后与拖尾是否变大。
- 回测的交易所口径（[dexspread.md](dexspread.md) 第 64 节，v0.190.0）只在单测、替身页面和 21 分钟周六录制上验证过：升级后在页面对 NVDA 用两种「撮合取价」各跑一次，核对结果说明里的带区块时间行占比与滞后中位数；有新的实盘单后，找出让回测成交率对上实盘的 `latencyMs`（反推约 600 毫秒，未直接量过）。

## 待实测：Entropy 远价 ALO 挂撤测速与预测挂单对冲腿即时撤单（[dexspread.md](dexspread.md) §26.6、§66.11，v0.230.0）

只在替身 Hyperliquid/Entropy 交易所、本地预览（`scripts/dev-varlighter.ts`）、无头 Chrome 浏览器验收与单元测试上验证过，尚未连过真实 Entropy 主网账户执行 `far_alo_cancel` 挂撤测速。服务器升级后核对，结果回填本节与 [dexspread.md](dexspread.md)：

- **Entropy `far_alo_cancel` 实机挂撤延迟与链上时间拆解**：在 `#/varlighter/order-bench` 选 `Entropy` + `远价 ALO 挂撤`（默认偏离 `300 bps`、驻留 `300 ms`、先跑 `3–5` 笔），核实 `resting` 挂单受理耗时（`placeAckMs`）、`cancelByCloid` 撤单受理耗时（`cancelAckMs`）、`POST /info orderStatus` 返回的 `inner.timestamp` 与 `wrapper.statusTimestamp` 覆盖率（`chainCoverage`）是否稳定达到 100%、是否存在时钟偏移告警，以及零意外成交与零残留 `pending`。
- **模拟盘 4 项延迟参数校准**：对比实测给出的 `makerCalibration`（`simPlaceLatencyMs`、`simCancelLatencyMs`、`simFillNotifyMs`）与 Lighter / RH 实测 IOC P50（对应 `simHedgeLatencyMs`），核实当前预测挂单模拟盘配置的延时参数是否偏低或偏高，再按实测值人工校准。
- **只读 MCP 与 `oid` 脱敏**：在真实只读令牌下核对 `varlighter(view="order_bench")` 返回的 `far_alo_cancel` 记录包含挂撤统计与 `makerCalibration`，且 `probes[].oid` 均已匿名映射为 `acct-*`、与 `entropy-cost` 映射一致且无明文订单号泄露。
- **预测挂单对冲腿边际失效即时撤单与挂单期漂移观察**：升级后观察预测挂单模拟盘 `varlighter(view="maker")` 的 `cancelReason`（对冲腿边际失效触发频次）、订单 `note` 中的「挂单期漂移 ±Y.YY bps」分布，以及已平仓胜率与毛盈亏较升级前（`28.7%` / `-$13.07`）的改善幅度。

## 待实测（已归档）：Aster 接针实盘提速与原生改单（[archive/aster-wick.md](archive/aster-wick.md) 第 16 节，v0.239.0，已在 v0.259.0 下线）

只在替身 Aster Futures v3 接口与单元测试上验证过，尚未连过真实 Aster 账户实盘下单。上线后先以小额单档实盘核对，结果回填本节与 [archive/aster-wick.md](archive/aster-wick.md) 第 16 节：

- **v3 原地改单与批量发改单真实回执**：核实 `PUT /fapi/v3/order`、`POST /fapi/v3/batchOrders`、`PUT /fapi/v3/batchOrders` 在 `GTX` 穿盘时的真实错误码（`-5022` vs 立即 `EXPIRED`）、改价成功后 WS `ORDER_TRADE_UPDATE` 是否带最新 `p`/`T` 且不触发价位回退，以及 `DELETE /fapi/v3/allOpenOrders` 后 WS 终态到达延时与 `settleAllOpenCanceledSlots` 收敛速度。
- **单 `signer` 4 并发网关窗口稳定性**：在 60 币多档铺网与行情急撤高峰下观察日志中是否出现 `-1022`（签名/nonce 乱序拒单）或 `429` 限流；如遇 `-1022` 可先将接针 `signer` 并发度回调至 `2` 或 `1`（保留三车道优先级、原生改单与 `batchOrders` 收益）。
- **改单与平仓追价真实延时**：对比升级前后 `aster-wick` 遥测中的 L203 撤单全链路耗时、60 币铺网首轮完成耗时及方案 A Maker 追价改单成交表现。

## 待实测（已归档）：Aster 接针 Binance 多路无压缩竞速与纯量变快路径（[archive/aster-wick.md](archive/aster-wick.md) 第 17 节，v0.240.0，已在 v0.259.0 下线）

只在本地多路替身 WebSocket、无头浏览器预览与单元测试上验证过，尚未在生产服务器真实外网出口下观测多边缘 IP 竞速表现。服务器升级后在 `#/aster-wick` 页面与接口 `GET /api/aster-wick/state` 的 `feedHealth` 中核对并回填本节：

- **直连无压缩 3 路建连与边缘节点去重率**：确认生产环境下 `feedHealth.transport === "direct"`、`activeConnections / targetConnections` 稳定保持 `3 / 3`（含 `/stream` 与 `/market/stream` 混合直连或自动回退），以及 `dedupDropped` 随行情推送稳定递增且慢副本不触发 15 秒看门狗重连。
- **交易所排队与网络到达延迟分拆**：在欧美高波动时段记录 `feedHealth.exchangeQueueMs`（`E - T` P50/P90）与 `feedHealth.rawLagMs`（`receivedAt - T` P50/P90），对照单路升级前的对冲 `wsDelayMs` 与逆向滑点分布。
- **单路轮换零误撤与纯量变快路径占比**：长跑 24 小时确认单条 Binance 边缘连接满 24h 断开重连期间 `outageCount` 不增加、`wsOutageGuarded` 不误触发全仓撤单，并核对 `priceUnchangedTicks` 过滤比例及高波动期进程事件循环延迟表现。

## 待实测（已归档）：Aster 接针引擎移入进程内工作线程（[archive/aster-wick.md](archive/aster-wick.md) 第 18 节，v0.241.0，已在 v0.259.0 下线）

只在替身引擎、同线程替身工作线程、真实 `worker_threads` 夹具与单元测试上验证过，尚未在真实服务器和真实资金账户上运行。部署后按以下清单确认，结果回填本节与 [archive/aster-wick.md](archive/aster-wick.md) 第 18 节：

- **线程归属与收益**：专用 Binance 身份启动后页面状态的 `thread` 为 `worker`、复用原油 Binance 时为 `main`；对比升级前后实盘对冲 `prepMs` 与 `roundTripMs` 的 p99 与最大值，并对照「服务器状态」里执行进程事件循环延迟与接针状态里的 `workerLoopDelayMs`（均为 20 ms 采样精度）。
- **独立请求额度**：接针铺网高峰期间工作线程独立额度（每分钟 1800）与原生跨所同时用量时（主线程拆单已在 v0.244.0 下线），日志中没有 Aster 429/418，两边都在交易所回报的出口 IP 权重接近 2100 时让行。
- **线程异常退出演练**：在影子或极小额实盘下让工作线程异常退出（例如临时调低堆上限复现内存超限），确认主线程对镜像、账本与交易所挂单列出的标的发出整币撤单、飞书收到「【Aster 接针加急】」、阶段停在 `error` 不自动重启，页面重新录入后冷启动核验正常。
- **代理出口**：服务环境配置了 `NODE_USE_ENV_PROXY=1` 与 `HTTPS_PROXY` 时，接针工作线程的 Aster/Binance REST 与 WebSocket 同样经代理出网（交易所回报的出口 IP 权重与执行进程其他模块一致，绑定代理出口 IP 的 Binance 专用 Key 签名正常）。
- **停止与换绑**：服务停止、页面停止后换绑账户时，工作线程在限时内排空退出（日志无「未在限时内退出」，服务停止 30 秒内完成、无 SIGKILL），账户锁随线程退出释放，新代只在旧线程退出后启动。

## 待实测（已归档）：Aster 接针单档精简、保证金预算铺网与杠杆自适应降档（[archive/aster-wick.md](archive/aster-wick.md) 第 21 节，v0.245.0，已在 v0.259.0 下线）

只在替身 Aster Futures v3 接口、本地预览页面与单元测试上验证过，尚未连过真实 Aster 实盘账户运行。服务器升级后在 `#/aster-wick` 页面与服务日志中核对并回填本节与 [archive/aster-wick.md](archive/aster-wick.md) 第 21 节：

- **挂单保证金真实冻结口径与系数自校准**：核实生产环境 `/fapi/v3/accountWithJoinMargin` 返回的 `totalOpenOrderInitialMargin` 与 `totalPositionInitialMargin` 字段数值，确认单向持仓下挂单是按单侧 `max(买, 卖)/lev`（`1x`）还是双边 `(买+卖)/lev`（`2x`）冻结，以及高并发铺网期 `quoteMarginFactor` 自校准与 `otherMarginDragUsd` 是否稳定、无 `-2019` 拒单与 30 秒周期震荡。
- **小币自适应杠杆降档**：将目标杠杆设为 `10x`（或更高）观察小盘币 `POST /fapi/v3/leverage` 返回的实际错误码（`-4028` / `-2027` / `-1130` 或交易所直接截断回显），确认仅杠杆上限拒单自动降档、选币池「有效杠杆」列准确展示降档徽章，且瞬态限流/超时不误降档。
- **预算铺网与轻度收缩表现**：核实运行总览与选币池中的「预算占用 / 上限」「预算已满」「预算收缩」与实盘可用保证金占比一致；模拟持仓占满部分保证金后仅收缩低分尾部币种、高分头部币种挂单与在途平仓腿不受影响。

## 待实测（已归档）：复用原油 Binance 的接针移入工作线程与主线程 L205 裁决（[archive/aster-wick.md](archive/aster-wick.md) 第 22 节，v0.246.0，已在 v0.259.0 下线）

只在同线程替身、真实 `worker_threads` 夹具与单元测试上验证过，尚未在真实服务器上以原油身份运行。升级后在 `#/aster-wick` 页面、服务器状态与服务日志中核对，并回填本节与 [archive/aster-wick.md](archive/aster-wick.md) 第 22.11 节：

- **对冲尾部延时**：状态视图 `thread` 显示 `worker`、`workerLoopDelayMs` 有值。对比升级前后原油身份对冲的 `prepMs`、`roundTripMs` 的 p99，确认主线程卡顿不再推迟对冲发单。
- **申请往返耗时**：实盘启动和每轮选币时，选币结果从扫描完成到生效只多出不到数毫秒，主线程卡顿时多出相应时长。日志里没有「主线程 5 秒内未裁决同账户占用」，也没有「同账户 L205 占用推送已中断」。
- **主线程 250 ms 读库耗时**：裁决方每 250 ms 读一次执行器库的 `locks` 与活动原生跨所规则（`readLocalBinanceL205`）。用 `workerLoopDelayMs` 与服务器状态的主线程事件循环延迟对比升级前后，确认 p99 没有可见上升；若有，改为只在锁表或规则变化时读取。
- **双向隔离**：执行器合约锁、活动原生跨所规则和 Apyx 所在的标的，出现在「排除」列表里，类别 L205，原因文案正确。接针选币池里的标的，原生跨所的预览、启动和确认稳定返回 409。暂停或停止实盘后，挂单撤干净的标的在一拍内解除阻挡。
- **崩溃撤单演练**：在影子模式或极小额实盘下让原油身份的工作线程异常退出。确认撤单处置期间原生跨所仍被挡在原占用标的上；复核无挂单后，只剩账本未结清的标的仍被挡；飞书收到「【Aster 接针加急】」，阶段停在 `error`，不自动重启。
- **冲突告警**：手动调平等绕过裁决的路径在接针占用的标的上写锁时，飞书收到一次「【Aster 接针 L205 冲突】」，接针在该标的上停挂新单。

## 待实测：EVM 钱包 Zerion 免费档（[asset.md](asset.md)《EVM 钱包地址资产扫描》，v0.247.0）

目前只用官方文档、替身 Zerion、单元测试与 1280/390 浏览器验收核对，未使用真实 Zerion API Key。服务器配置免费 Key 后回填：

- **配额与高级请求上限**：核对 `RateLimit-Org-Day-Limit`、`RateLimit-Org-Day-Remaining` 等响应头及 Dashboard 用量，确认具体套餐的日、月及高级明细限额。若遇 429，核对共享冷却及标准 Portfolio 可用性，比较四链净值、类型合计和借款口径。
- **Key 验证行为**：确认 `GET /v1/chains/` 对无效、过期或撤销 Key 返回 401，有效 Key 的应答保持 `data` 数组结构；若行为不同，调整保存前的验证与固定报错。
- **估值抽样**：选取同时有钱包代币、DeFi 存款与借款的地址，核对净值、借款负值、无价代币及四条链明细与 Zerion 页面一致；只记录结论，不把完整地址或 Key 写入本文件。

## 待实测：预测挂单利润放大优化（[dexspread.md](dexspread.md) §66.12，v0.250.0）

只在本地单元测试（`dex-maker-signal`、`dex-maker-paper` 等）上验证过，尚未在生产服务器真实实时流上连续观察。升级后通过 `varlighter(view="maker")` 与 `varlighter(view="maker_telemetry")` 观察 2–4 小时并回填本节：

- **同标的开仓锁归属**：确认 AAPL / NVDA / SNDK 在 `lighter` 点差更窄时，开仓锁稳定归属 `lighter:*|entropy:*` 而不再被宽点差 `rh` 反向锁死。
- **平仓留利与超时占比**：对比优化前基线（开仓平均 `+3.00 bps`、平仓吐回 `-2.35 bps`、毛利 `+0.65 bps`），核实平仓回吐是否明显收窄，且 `max_hold` 强平占比与平均持仓时长未失控抬升。
- **改挂打穿占比与小时净利**：核实 `filled_during_cancel` 占比是否较优化前（`29%`）下降，以及返佣前/后每小时净盈亏是否同步放大。

## 待实测：CEX 接针（已于 v0.326.0 下线归档，[archive/cex-wick.md](archive/cex-wick.md)）

> 该模块已于 `v0.326.0` 彻底下线归档，本节仅保留供历史回滚参照，不再执行。

只在替身 Gate APIv4 / Bitget V2 / Binance 连接器、本地双所预览服务 `scripts/dev-cex-wick.ts` 与自动化单元测试上验证过，尚未连过真实 Gate / Bitget / Binance 实盘资金账户。上线后先开模拟盘并再小额单档实盘核对，结果回填本节与 [cex-wick.md](cex-wick.md)：

- **Gate & Bitget 实时 WS 推送与鉴权链路**：核实 Gate USDT 永续 `futures.book_ticker` / `futures.trades` / `futures.orders` / `futures.usertrades` 与 Bitget V2 私有订单/成交推流在真实网络与代理环境下的断连恢复与心跳保活；核对 Gate `t-cw` / Bitget `cw` 前缀委托撤单与部分成交回执归集一致性。
- **Day-1 模拟盘校准与真实费率口径**：开启模拟盘 24h 后在 `#/cex-wick/history` 核实真实 `trade` 触发（确认盘口价差抖动不误触模拟成交）、`shadowHedgeDelayMs=75ms` 延时后 Binance `mid` 测算的 `avgAdverseSelectionBps`，以及扣减 VIP0 4 腿费率（Gate Maker 0.02% / Taker 0.05%，Bitget Maker 0.02% / Taker 0.06%，Binance Taker 0.04%）后的净盈亏表现。
- **多所 L205 同账户防撞与 Bitget 平台复用守卫**：若启用了 `复用平台 Bitget 账户`，核对 `native-spread` 与 `cex-wick` 对相同 Bitget 合约的双向 409 拦截、`beforeChange` 移除/替换平台 Bitget 账户保护，以及共享 `oil` Binance 时 `Apyx STRCUSDT` 与原生跨所占用的隔离清单。
- **小额实盘端到端**：Gate 与 Bitget 各以单档 `$50–$100`、总名义 `$500` 启动小额实盘，核对两所 PostOnly/GTX 拒单率、实际对冲 P50/P90 往返延时与滑点、回归平仓成效及「急停全撤」清理完整性。

## 待实测：原生跨所接入 Gate / Lighter / Lighter RH / Hyperliquid XYZ（[native-spread.md](native-spread.md)，v0.268.0）

只在替身 Gate APIv4 / Lighter / Lighter RH / Hyperliquid `xyz` 盘口与私有接口、替身页面及自动化测试上验证过，尚未连过真实资金账户。升级后用最小单笔数量核对并回填本节与 [native-spread.md](native-spread.md)：

- **Gate（USDT 经典账户单向持仓）**：验证保存密钥时 UID、只读/永续权限、非统一账户与非双向持仓核验；核对首腿 IOC 限价与对冲腿市价（`price: '0', tif: 'ioc'`）按 `quanto_multiplier` 整数张数成交、短客户订单号 `t-a1…` 查单与撤单、以及与「CEX 接针」配置同一 UID/Key 时的双向 400 拦截。
- **Lighter（USDC 主网）与 Lighter RH（USDG Robinhood Chain）**：验证独立子账户 + 专用 API 密钥编号（4–254，RH 避开 157）录入与 WASM 签名器签发 IOC 滑点保护市价单（`orderType: 1, timeInForce: 0, orderExpiry: 0`）；核对 48-bit `ClientOrderIndex` 查单、11 分钟请求有效期内查无确认、以及 `USDG` 账本展示与跨币结算提示。
- **Hyperliquid XYZ（`xyz:` HIP-3 股票/ETF 永续，USDC）**：验证独立子账户与专用 API 钱包（含与 Hyperliquid 主盘、`exdiv-arb` 的地址互斥）保存与授权到期提示；核对已核对 1:1 股票合约（如 `xyz:NVDA`）的盘口、仓位、IOC 下单与对冲腿 5% 保护价成交。
- **机会表一键带入**：在行情监控「合约价差」与「Var 标的筛选」中验证 Hyperliquid（主盘 + `io:` 股票）、Gate、Lighter、Lighter RH 行的一键带入方向、币种校验与排除标的拦截。
