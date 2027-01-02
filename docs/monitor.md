# Monitor 模块：实施方案 v1.0

## 合约价差分批挂吃回本

2027-01-02，R2。合约价差的资金费套利模式在「深度 / 回本」列显示分批回本与 24h 净估算，点击查看多挂空吃、空挂多吃两个方案。假设开仓和平仓都分批，挂单腿保持不变，另一腿每批吃一档，等盘口补量再继续。按单腿等名义比较，列表取往返成本较低的方案。默认单腿 2 万 U 的整笔 50 档吃单只用来核验容量和冲击。整笔核验中、过期或深度不足时独立提示，仍可计算分批回本。「仅看深度已通过」仍要求目标金额的有效核验。

- 分批往返成本 = 2 ×（单次 Maker 费率 + 单次 Taker 费率）+ 吃单腿一整档买卖点差 + 跨计价币时两腿的换汇点差。点差按买卖中间价折算为百分比。Maker 默认按 0.02% 假设，Taker 沿用合约公开费率或账户覆盖值。在「监控工具与设置 → Maker / Taker 手续费与滑点」可按平台分开填写，支持 0，沿用浏览器偏好与导入导出。未计挂单赚取价差、排队时间、额外滑点、分批期间行情变化或基差收敛。
- 按有效的当前资金费率分别折算到 8 小时，空减多。正差时回本小时 = 往返成本 ÷ 8h 费差 × 8。24h 净 = 8h 费差 × 3 − 往返成本。点击列头按分批 24h 净排序，缺项双向置后。回本时间筛选比较未舍入的小时数。标记价、失效或缺边的盘口、双腿时间相差超过 5 秒、缺少有效手续费、资金费或换汇数据时不推算。没有双边盘口的 Variational 保留独立点差回本，设置分批回本上限时排除。
- 优先核对卡片同步分批回本标签。卡片入选的双腿吃单预算、持有期情景的逐次结算、ROC 的「回本 / 收益」、价格套利模式和实际执行各自保持原口径。不新增行情请求或订单行为。可回退至 [v0.440.0](https://github.com/hxx344/trading-platform/releases/tag/v0.440.0)，旧版忽略本机 Maker 费率，无需迁移。

## 合约价差的交易入口、回本时间与多空交易所筛选（2027-01-02，R2）

`#/perpetual` 的「发现机会」在资金费套利和价格套利两种排行中共用以下条件。首次使用均不限，条件取交集，在历史补读、排序、按币种聚合和分页前筛选全部组合。优先核对卡片和首行预览随结果更新。全部报价、独立资金费率排行和手动配对不受影响。

- **交易入口**紧邻工具栏的交易所选择。按原生、CrossEx 或任一入口可用筛选，沿用行内按钮的方向、合约身份、只减仓、行情时效和当前模式的资金费检查。CrossEx 未启用时隐藏该选项，只支持查看行情的组合不算 CrossEx 可用。筛选不会请求在售目录或发单，点击仍须核对目录，入口可用仅表示可以带入合约。
- **回本时间**在「筛选」中可选不超过 3、7、14 天或自定义正数天，支持小数。资金费套利按[分批挂吃回本](#合约价差分批挂吃回本)筛选，可叠加「30天稳健」。价格套利沿用「回本 / 收益」列，按扣除往返手续费和滑点预算的净价差及按名义金额加权的当前资金费估算，假设退出价差归零，净价差已覆盖成本计 0 天。两种模式均按未舍入的小时数比较，缺少可比较的估算或不回本时不通过上限筛选。
- **做多交易所、做空交易所**可分别指定，沿用工具栏的交易所范围和 Variational 开关。链接指定的方向只覆盖当次查看对应的腿，编辑单腿仅保存该腿。切换条件恢复实时排行并回到第一页。收起面板仍显示已选条件，点击可重新展开。

沿用本机 `market-monitor:perpetual-scanner:v1` 和偏好导入导出，旧偏好缺少新字段时按不限处理。全部清除、重置全部筛选和切全市场会清空这些条件。未改动行情采集、交易权限、下单和服务器数据，可回退至 [v0.439.8](https://github.com/hxx344/trading-platform/releases/tag/v0.439.8)。

## 合约价差独立入口（2026-12-30，R2，回滚版本 v0.418.0）

「合约价差」已从「行情监控」（`#/monitor`）的子页签拆为左侧栏「市场与机会」下的独立入口 `#/perpetual`（见 [frontend.md](frontend.md#合约价差独立入口perpetual2026-12-30r2回滚版本-v04180)）。独立页复用相同的 `/api/monitor/state` 与 `/api/monitor/perpetual/control`「运行监控」开关状态机及代次核对逻辑，不改动后端接口与采集器；旧书签及站外深链 `?monitor=perpetual...#/monitor`、`#/monitor?monitor=perpetual...`（含图表、持仓跟踪与资金费率排行参数）在路由层无痕规范化至 `#/perpetual`。回滚至 `v0.418.0` 无需配置或数据迁移。

## PEPE 排行交易入口（2026-12-29，R3）

合约价差和稳定资金费排行复用同一组双向导入校验。仅在 Binance 1000PEPE 和 OKX PEPE 的原始代码、币名、计价、倍率与时效匹配时带入[原生套利](native-spread.md#pepe-交易单位2026-12-29r3)或 [CrossEx](crossex.md#pepe-配比与价差2026-12-29r3)。榜单只传合约和方向，交易页自行核对目录、账户和盘口。缺失或冲突时保留禁用原因。采集、排名和历史窗口不变。回滚按两个交易模块的流程核清后退至 `v0.408.1`。

## 永续监控数据完备性与防限流补齐（2026-12-29，R2，回滚版本 v0.404.1）

针对「稳定资金费排行」与三板块精选筛选中出现的 OI 未披露、结算倒计时缺失、主流加密货币类型显示 `?`、部分合约公开费率缺项、Lighter/rh-Lighter 无法后台自动验深度与一档挂单量为空 6 类信息缺口，在不改实盘下单、凭据边界与 SQLite 表结构的前提下一次补齐：

1. **Lighter / rh-Lighter / Aster 单边持仓量（OI）**：`src/vendor/perpetual-metrics-reader.mjs` 复用 `orderBookDetails` 输出 `open_interest × (mark_price ?? last_trade_price)`（不重乘 `multiplier`，`lighter` 按 `USDC`、`rh-lighter` 按 `USDG`）；Aster 接入 `GET /fapi/v1/openInterest?symbol=<SYM>`（5 分钟桶缓存），以全量批量 `GET /fapi/v1/premiumIndex` `markPrice` 为主、`ticker/24hr` `lastPrice` 降级回退，观测时间取 OI 与价格的较早者防返青，且缓存淘汰优先清除过期项（默认容量提至 1200）。`src/vendor/perpetual-curated.ts` 的 `OI_UNSUPPORTED_VENUES` 缩减为仅保留无合约 OI 的现货合成腿 `hl-spot`、`hl-staked`（保留 `allowUnsupportedOiByVolume` 契约兼容）。
2. **`rh-Lighter` 与 `Entropy` 整点倒计时**：`src/vendor/perpetual-additional-exchanges.mjs` 在携带有效资金费率时补齐整点 `nextFundingAt`（`rh-lighter` 按消息时间、`entropy` 按接收时间），费率置空时同步清空倒计时。
3. **主流加密货币类型识别（`C` 而非 `?`）**：在 `discoverMarkets` / `discoverLinearContracts` / `discoverAdditionalMarkets` 按各所官方字段严格 fail-closed 输出 `identityVerified: true`（Bybit 按 `symbolType` 且排除 `marketRegion`/`underlyingTicker`/`isPreListing`，Gate 按 `contract_type` 与 `is_pre_market === false`，OKX 按 `instCategory` 1/2 与 `ruleType === 'normal'`，Bitget 按 `isRwa === 'NO'`，Aster 按 `underlyingType === 'COIN'` 且 `symbolType !== 1`，Hyperliquid 原生宇宙，Lighter 按 `funding_premium_multiplier === 100`，rh-Lighter 按白名单加密且不与乘数冲突，Kraken 收紧为 `!isolated`），并由 `ROW_META_KEYS` 与 `additional-exchanges.quote()` 透传；RWA/股票/Pre-market/未核实/隔离合约保持 `false`。
4. **公开 Taker 费率补齐**：`src/vendor/perpetual-fees.ts` 新增 Binance `USD1` 永续公开活动费率 `0.04%`（保持非币种独立合约返回缺失）；`src/vendor/perpetual-contracts.mjs` 对 Bybit `stock`/`ETF` 线性永续返回 VIP0 `0.055%`（`innovation` 维持 `0.11%`，其他未知类别仍为 `null`，账户覆盖仍最高优先）。
5. **Lighter / rh-Lighter 后台自动深度复核**：`REST_DEPTH_EXCHANGES` 与 `AUTO_DEPTH_VERIFY_EXCHANGES` 纳入 `lighter`、`rh-lighter`。后台自动车道走 `GET /api/v1/orderBookOrders?market_id=<id>&limit=250` 并聚合至 50 档（校验 `market_index`、空盘/交叉盘、显式时间戳有效性；上游省略时间戳时回退 `receivedAt`）；手动单次估算仍保留短连 WS `order_book/<id>` 且不复用 250 单后台缓存以保证大额估算完整度。
6. **Lighter / rh-Lighter 一档挂单量（节流隔离）**：主连接保持纯 `market_stats/all`（`rh-lighter` 补齐 `afterSnapshot: 'subscribed/market_stats'`）；`ticker/<market_id>` 独立运行于 `auxiliary: true` 辅助分片连接（仅订阅 `comparable !== false` 合约，主流币优先；`lighter` 40/片 × 最多 5 片、`250ms`/条，`rh-lighter` 40/片 × 最多 3 片、`300ms`/条，串行错峰 `startDelayMs` 零突发；静默不断线、不计入主在线/错误、遇 429/20558/1008 触发主机级 120s–300s 退避、断线清空陈旧 `bidSize`/`askSize`；活跃加密币防 1.5s 内滞后 `market_stats` 覆盖，股票合约仅同价补量不改 `equityEvidence`）。
- **回滚**：无配置与存储结构变更，可直接回滚至 [v0.404.1](https://github.com/hxx344/trading-platform/releases/tag/v0.404.1)（`f4bd47c0`）。

## 合约价差与资金费率排行精选默认筛选（2026-12-29，R2，回滚版本 v0.402.0）

为使「合约价差」（`#/monitor?monitor=perpetual`）与「资金费率排行」（`#/monitor?monitor=perpetual&perpView=funding-ranking`）打开即聚焦高 FDV、低波动、双腿强流动标的，复用共享契约 `src/vendor/perpetual-curated.ts` 实现统一默认精选预设与一键「全市场」切换，不改底层行情采集协议、私有下单边界或 SQLite 表结构。

- **零网络筛选元数据接口**：新增 `GET /api/monitor/perpetual/screen-meta`（已纳入 `read-token` 显式只读路由与 `security-audit` 鉴权校验），同步聚合 CoinGecko 基本面（含 `marketCapRank` / `fdvUsd` / `marketCapUsd`）、永续市场指标缓存及 `tokenRegime` 回退快照，不触发任何上游网络请求。
- **资金费率排行服务端预筛**：`GET /api/monitor/perpetual/funding-ranking` 支持 `preset`、`excludeVenues`、`category`、`minFdvUsd`、`maxRank`、`minVolume24h`、`minOi`、`allowUnsupportedOiByVolume` 参数（严格拒绝未知与越界参数），在 Top-30 截断**之前**执行精选过滤（默认 `preset=curated`，排除 `kraken`，满足 Top 100 或 FDV `>= $1B`，24h 成交额 `>= $5M` 且 OI `>= $5M`；对 `lighter`、`rh-lighter`、`aster` 默认按量核验并标记 `oiFallback` / `OI 未披露 · 按量核验`，可一键切全市场或关闭按量放行；离线历史快照缺少无法验证的筛选字段如 `category`/FDV/成交额/OI 时 fail-closed 返回空行并将状态置为 `unavailable`/`connecting`，仅在 `excludeVenues` 剔除截断行后仍有剩余行时将 `live` 降级为 `partial`）。
- **合约价差两段式预筛与年化波动率**：`src/vendor/perpetual-funding-stability.ts` 新增年化标准差 `stdAnnPercent`（精选默认 `<= 10%`）；前端扫描器在资金费套利与价差模式下均默认启用「精选：高FDV低波强流动」，先基于 `screen-meta` 做零网络两段预筛再发起批量历史与指标补读，实时新鲜指标优先于 `screen-meta` 回退且校验时间戳新鲜度，Variational 采样回退严格按 `7d` 窗口口径核验并动态标示窗口；浏览器偏好版本升至 `v3` / `v6`，平滑迁移旧默认配置并支持一键切换「全市场」。
- **场所范围与回滚**：当前未接入 `qfex` 与 `backpack`（代码库无对应连接器）；默认排除 `kraken`。可直接回滚至 [v0.402.0](https://github.com/hxx344/trading-platform/releases/tag/v0.402.0)（`32639b71`），无需迁移。

## 合约价差筛选记忆（2026-12-29，R2，回滚 v0.405.0）

打开「发现机会」时，首次渲染就按浏览器已保存的交易所、币种、类别、范围、预设和排序筛选，并恢复资金费套利、价格套利或全部报价视图和筛选面板开合。手动配对的合约搜索单独保存。重置沿用原条件范围，保留自选与屏蔽组合。固定排行、暂停详情和页码仍只在当前页面有效。

带 `symbol` 的链接临时按该币种查看排行，放开仅自选和原开仓价差范围，沿用原有的最小值 0。链接中的多空方向也只在当次查看生效。直接打开链接不改写原偏好。手动改一项时，只记住这项。开仓价差的上下限分别保存，其他临时条件仍显示到本次查看结束。更换搜索币种会同时解除链接限定的多空方向。切换工作区或离开页面后恢复本机选择，浏览器后退仍可回到未经编辑的原链接。未选组合就打开「创建价差图表」时，用 `perpView=new-chart` 区分空图表和带合约的图表，便于后退和前进。资金费率排行的预设独立保存。详见[各页筛选记忆](frontend.md#行情与机会列表的筛选记忆)。

## 结算切换时的费率时效（2026-12-28，R2）

二审补充先到的新倒计时与随后迟到的上期费率。已知倒计时来源时刻、结算点和周期时，以费率源时是否达到本期起点区分新旧，不以两条消息在本机的接收先后判定。上期数据至多保留到边界前 1 ms。没有独立倒计时证据的旧快照和按周期推算的下次结算时间只使用明确给出的边界，不反推上一次结算。保留新期真实零值、乱序保护及既有时效上限。范围为共享期次判断和行情、套利、筛选、组合、雷达回归，无执行或存储格式改动。

复审补齐 Bitget 行情与结算接口独立返回、Bybit 同毫秒增量。保留原始时钟，已明确切至下一期时不以相同的接收时间为旧费率续期。验证倒计时先到、后到和实际零值。涉及 `src/vendor/perpetual-funding-period.ts`、`perpetual-exchanges.mjs`、`perpetual-stream.mjs` 及资金费排行测试。

交易所时钟在允许偏差内领先本机时，`fundingVenueAt` 仅作判断期次的可选证据。五分钟普通时效仍按 `fundingAt`，不能凭时间领先延长。行情、资金费套利快照与矩阵、Var 筛选和币种阶段共用此口径。缺少该字段的旧快照沿用原始有效时钟。

合约价差和资金费排行按费率与结算倒计时各自的源时间判断。已知结算时刻一到，上期费率退出当前差值和排行。仅倒计时前移不刷新费率，新费率先到也不用等待倒计时跟上。零费率有效。无明确结算时刻时仍按原时效判断。历史回看不拿当前时间重判。涉及 `src/vendor/perpetual-{spreads,funding-period}.ts`，不改私有下单保护或持久化格式。回退版本为 v0.401.0。

## 行情流式 IPC 预检退避、深度复核信号透传与会话/跨稳定币修复（2026-12-27，R2）

- **流式 IPC 预检与首帧前断流退避**（`src/market/server.ts`、`src/market/ipc.ts`、`src/service/remote-monitor.ts`）：`createMarketServer` 在完成 `group.stream` 存在性校验与同步占锁预检后再刷出 `200` 响应头（`system.epoch` 保持立即刷头），使 `400/404/409/503` 以真实 HTTP 状态码与 JSON 返回；`ipc.ts` 对非 `200` 响应不置 `online`；`remote-monitor.ts` 在未收首帧即断流（含同步 `downDuringOpen`）时统一经 `waitRetry()` 指数退避（200ms–3000ms）后再重连。
- **后台 2 万 U 深度复核中止信号透传**（`src/monitor/perpetual.ts`、`src/monitor/perpetual-depth-verify.ts`、`src/service/remote-monitor.ts`）：将 12 秒单次超时与 `reset()` 中止信号全链路组合透传至 `readFx` 与 `readBackgroundBooks`（远程模式经 `anySignal([stop.signal, signal])`），中止或超时后立即释放 `busy` 槽位。
- **Var 会话无 `vr-ll-token` 地址落盘与磁盘异常提示**（`src/monitor/variational-session.ts`）：`update()` 无条件持久化 `/me` 已核验钱包地址以支持无存量绑定下的重启自动恢复；运行期 `!diskReady && refreshProblem` 时在 `view()` 与 `tradingView()` 显式透出文件异常原因。
- **跨稳定币秒级持续性覆盖 `USD1` / `USDG`**（`src/monitor/perpetual-persistence.ts`）：`STABLE_QUOTES` 补齐 `USD1` 与 `USDG`，与价差筛选及汇率采集集合对齐。
- **回滚**：无配置与数据库结构变更，可直接回滚至 `v0.392.1`。

## 合约价差排行与优先核对的阅读顺序（2026-12-27，R2）

「发现机会」的资金费套利和价格套利首批结果立即显示。默认每 15 秒按最新结果重排一次，「固定顺序」保留当前排列，「立即重排」随时按现有排序条件重新排一次。切回自动模式、切换筛选或排序、行情流换代时重新取序。固定状态仅在当前页面内有效。点击行左侧的勾选框仍可暂停列表查看一个组合。恢复时自动模式重新取序，固定模式保留同一轮行情中仍合格的组合位置。

行情、深度和历史补齐继续更新。页面仅记住已显示的顺序，按币种、双腿方向、合约及上市身份匹配新结果。分组代表行和优先核对卡片在仍合格时保留，失效即撤下，空位由其他合格组合补入。右侧预览跟随本页实际首行。过期、断线和只读快照仍沿用原有提示与限制。筛选、评分、采集和交易入口未改，浏览器保存的上次首页仍取实际排名。回滚到 [v0.391.2](https://github.com/hxx344/trading-platform/releases/tag/v0.391.2) 无需迁移。

## 资金费排行重开与增量读取（2026-12-26，R2）

合约价差的资金费套利列表在监控权限与启用代次核对后，先显示同一浏览器、相同条件下的上次首页和匹配统计。只读快照显示北京时间、当时待补数量和更新状态，不供核对、下单、提醒或深度验证使用。切换条件、收到不同代次的行情或发现候选已撤销时移除。已收到有效行情但一直没有结果时，最多再等 3 秒就回到正常进度视图。

浏览器分别在 IndexedDB 保存历史窗口和筛选用市场指标，每类最多 20,000 对，按变更写入。恢复需匹配浏览器缓存代次、行情流、规范组合、目录身份、两腿上市时间与结算周期。按方向保存的 7 天和 30 天已结算门槛判断只在原条件相同时复用。当前费率、累计正负、截止时间、盘口和深度仍按现行逻辑核验。历史汇总已覆盖可见列和优先核对时，展开详情才需要原始结算记录。

完整全目录归档只在两腿有结算计划、回补完成且窗口有效时返回可选的 `nextRefreshAt`，取两腿下次刷新与共同有效期中最早的时间。旧版或无计划按原有周期复查。服务端的结算采集、读写限制和 SQLite 结构不变。超时、损坏、缺项或无存储权限时走常规读取，退出、过期或拒读撤销本地缓存。回滚到 [v0.387.0](https://github.com/hxx344/trading-platform/releases/tag/v0.387.0) 后旧页面不读取新增缓存，无需迁移。

## 资金费排行采集和读取提速（2026-12-26，R2）

合约价差页与跨所资金费共用的只读历史采集先补近期，减少首次取得 30 天稳健指标的等待。筛选时按合约复用市场指标，按组合核对两腿的共同截止时间。已就绪的匹配项可以先显示，待采集、过期、缺口、上市不足与方向切换沿用原判定。桌面与手机继续使用同一张排行表和原来的偏好。

范围包括 `perpetual-funding-*`、`settlement-collector.ts`、行情进程与本地读取器的能力协商、`perpetual-scanner-data*` 和页面订阅。按 11 所与 14,542 个候选的规模验证首批可用、全部读取、重入复用与阻塞恢复。外部失败继续退避，不能用空页、截短结果或旧合约推断已补齐。保留旧读取协议、数据格式、盘口时效、凭据和交易执行边界。可直接回滚至 [v0.386.1](https://github.com/hxx344/trading-platform/releases/tag/v0.386.1)，无需迁移。

浏览器把成交额、持仓量与结算历史分开读取。首批保留原排序的 30 对。服务确认支持后，纯历史用 `historyKeys` 传币种和双腿键，每次至多 240 对、120 份不同合约及 16 KiB。服务先校验所有组合，再按合约去重，分组调用原有读取器。反向组合共享历史，按实时方向、上市代次及有效期核对净额和稳定度。普通请求仍限 30 对，旧版服务不启用大批次。

全目录归档独立采集，待补项不会占住后续组合的登记位置。未完成项按规模每 3–20 秒复查，未指定下次刷新时间的已完成历史按 5 分钟复查。按需采集保留最多 360 份待补合约的预算，市场指标维持 30 秒刷新。合约换代、读取被拒或行情流切换时失效。

## 结算归档无损压缩（R3，2026-12-24）

范围、操作与失败恢复见[资金费历史无损压缩与旧录制清理](funding-arb.md#资金费历史无损压缩与旧录制清理r32026-12-24)。`settlement-store.ts` 与归档读写按合约和时间段处理压缩块，单点冲突、时间范围、前后锚点、缺口修复和游标提交继续共用同一份数据。保留未转换的普通库读写。公开缓存仍用兼容 gzip。压缩、校验或提交失败不推进断点。回退 `v0.366.0` 前须停服解包。不改交易所请求、交易判断及现有采样口径。

2026-11-13 用户决定：工作台原有的各模块都要在本仓库里具备（不在工作台上替换）。Monitor（行情监控）按下面的批次接入，只在 `config.json` 配置了 `monitor` 时启用；未配置时服务行为不变。

对照的工作台代码：`modules/monitor`（工作台提交 `7745181` 时的内容）。工作台 Monitor 的功能编号 M01–M14 沿用。

## 当前状态（v0.41.0）

- 已发布：M-1（Anthropic 价差）随 v0.12.0；v0.15.0 起在设置页「从工作台导入」里启用。M-2a（原油价差）随 v0.20.0。M-2b（海力士溢价）随 v0.21.0。M-2c（多交易所对比）随 v0.23.0。M-2d（已结算资金费历史与多空资金费图）随 v0.24.0。M-2e（技术指标）随 v0.25.0。M-2d-3（对比表各交易所的结算历史）随 v0.27.0，M-2 完成。
- M-3a（原油与海力士阈值告警、飞书出站队列、页面告警面板与测试消息）随 v0.29.0；替身后端与替身机器人验证，未接真实飞书。
- M-3b（从工作台导入告警档位与行情告警机器人 `feishuMonitor`）随 v0.30.0；替身文件与替身机器人验证，未接真实工作台与飞书。
- M-3c（各市场的监控开关：关闭后停采集、停告警，保留配置与历史）随 v0.31.0；替身行情验证。
- M-3d-1（Var 行：公开行情与预测资金费、页面保存的会话 token 与认证标记价）随 v0.33.0；替身 Variational 验证，未接真实账户。
- M-3d-2（从工作台导入 Var token）随 v0.34.0；替身文件验证，未接真实工作台。M-3 完成。
- M-4a（合约价差采集器：11 家交易所永续合约公开盘口，SSE 增量，只在内存）随 v0.36.0；替身交易所验证，并在开发机上对真实交易所做过 20 秒冒烟（见 M-4a 实施记录）。页面与导入见下一条。
- 原油 O7（v0.59.0）：采集器的 Binance 合约发现另收 `TRADIFI_PERPETUAL`（工作台排除），合约价差页因此多出 Binance 的 RWA 合约；原油页、海力士页的盘口与自动开平仓优先用采集器的买一卖一，见 [oil.md](oil.md) 第 12 节。
- M-4b（合约价差页面；从工作台导入时一并启用）随 v0.37.0；替身合约行情上浏览器走查（见 M-4b 实施记录）。
- M-5a（展开组合详情：按金额校验盘口、平仓收益测算；跨计价币排名；手动配对）随 v0.38.0；替身交易所验证（见 M-5a 实施记录）。
- M-5b1（市场指标：成交额与持仓量列；所需资本与 ROC；列选择；表头排序）随 v0.39.0；替身交易所验证（见 M-5b1 实施记录）。
- M-5b2（资金费历史：24h / 7天 / 30天实际资金费列与详情；汇总接口；范围筛选；成交额、持仓量与历史列的全量排序）随 v0.40.0；替身交易所验证（见 M-5b2 实施记录）。
- M-5c（成交价历史与价差图表：图表工作区、两腿成交价与价差、资金费稳定度、可分享的图表链接）随 v0.41.0；替身交易所验证（见 M-5c 实施记录）。
- M-5d1（手续费与滑点设置、持有期情景、资金费模式的未来 24h 情景）随 v0.42.0；替身交易所验证（见 M-5d1 实施记录）。
- M-5d2（质量采样与质量依据：质量列、「质量依据」页签、价差趋势、读取说明）随 v0.43.0；替身交易所验证（见 M-5d2 实施记录）。
- M-5e1（模拟与手工持仓跟踪：平仓页签的登记、持仓跟踪工作区、数据目录 `perpetual-paper-positions.json`）随 v0.44.0；替身交易所验证（见 M-5e1 实施记录）。
- M-5e2（从工作台导入持仓记录：导入面板勾选项与 `--monitor-paper`、待载入文件 `perpetual-paper-positions.import.json`）随 v0.45.0；替身导入验证（见 M-5e2 实施记录）。
- M14（原油、海力士详情的成交标记与关联交易）随资产账本 A-5 做完（见「M14：成交标记与关联交易」节），版本号随 A-5 发布时填写。
- 「异动行情」页签（EQN 价格异动、OI 价格异动、大幅波动、美股重大行情）随 v0.72.0，不属于 Monitor 采集器，不受监控开关控制，见 [news.md](news.md)。
- M-2f（金油比：Binance XAU ÷ WTI / 布伦特标记价，报价、15 分钟 K 线、页面与阈值告警，从工作台导入时自动补上）随 v0.74.0；替身行情验证，未接真实 Binance（见「M-2f」节）。
- M-2g（金油比补齐，对照原油、海力士详情，分 G-a–G-e 五小批）：G-a（配置了原油监控即带上金油比）随 v0.78.0，其余未开始（见「M-2g」节）。
- M-2h（海力士溢价的报价与小时线改读 Binance `SKHYUSDT` / `SKHYNIXUSDT`，已存的 Hyperliquid 小时线自动重新回补）随 v0.123.0；替身行情验证，真实 Binance 只核对过公开 K 线接口（见「M-2h」节）。
- M-5f 接入组合自选、屏蔽、提醒与报价健康，见文末《合约价差工作台功能补齐》。
- 股票与 ETF 合约跨所配对（SOXL 等约 300 只，9 家交易所），见文末《股票类合约跨所配对》。
- M-1 没做：股数从交易中心同步、概览卡片与告警（均线 / 布林带 / Z-score 随 M-2e 补上，成交标记随 A-5 / M14 补上）。

## 批次

| 批次 | 内容 | 风险 | 状态 |
| --- | --- | --- | --- |
| M-1 | Anthropic 价差（M03）：Binance、Hyperliquid（xyz:ANT、io:ANTH）、Lighter RH 四条腿的报价与 15 分钟 K 线，每股口径溢价；只读公开接口，无凭据、无告警 | R2 | 完成（Linux CI 通过），随 v0.12.0 发布 |
| M-2 | 原油价差与海力士行情（M01、M02），分 M-2a–M-2e 五小批（见下文），Var 腿先降级为“未接入” | R2 | M-2a 已发布（v0.20.0），M-2b 已发布（v0.21.0），M-2c 已发布（v0.23.0），M-2d 已发布（v0.24.0），M-2e 已发布（v0.25.0），M-2d-3 已发布（v0.27.0），M-2f 金油比已发布（v0.74.0），M-2g 金油比补齐分五小批（G-a v0.78.0） |
| M-3 | 告警规则、飞书通知、监控开关、Var 会话 token（M09–M12），分 M-3a–M-3d 四小批（见下文） | R3 | M-3a 完成（v0.29.0），M-3b 完成（v0.30.0），M-3c 完成（v0.31.0），M-3d-1 完成（v0.33.0），M-3d-2 完成（v0.34.0） |
| M-4 | 永续全市场报价（M04：11 家交易所公共 WS、SSE 增量），分 M-4a（采集器与接口）、M-4b（页面与导入） | R2 | 完成（M-4a v0.36.0，M-4b v0.37.0） |
| M-5 | 依赖 M04 的页面（M05–M08），分 M-5a–M-5f 小批（M-5b、M-5d 再拆两批，见「M-5」节） | R2 | M-5a（v0.38.0）、M-5b1（v0.39.0）、M-5b2（v0.40.0）、M-5c（v0.41.0）、M-5d1（v0.42.0）、M-5d2（v0.43.0）、M-5e1（v0.44.0）、M-5e2（v0.45.0）、M-5f 完成 |
| M-6 | M14（原靠 iframe 桥接宿主，需重新设计） | 完成 | M14 随资产账本 A-5 完成（见「M14」节） |

## M-1：Anthropic 价差

**配置**

```json
"monitor": { "anthropic": {} }
```

- `monitor.anthropic` 可带 `shares: { "outstanding": 13.116, "diluted": 17.68 }`（十亿股）；不写用这两个默认值。默认股数：2026-11 由上线时的假设 12.7 / 16.7 改为 13.116 / 17.68。流通取 Binance 调整合约时引用的 S-1/A 股数 13,116,075,288；完全稀释 17.68 是第三方测算，与 io:ANTH ÷ xyz:ANT 的实时比值（约 17.67）吻合，招股书原文未核对。`config.json` 里写了 `shares` 的服务不受影响；没写的升级后按新值换算，历史 K 线存的是各腿原始价，图表随之整体按新股数重算。Binance 腿改读 ANTUSDT 之后（见下文同名小节）只有 `diluted` 参与换算（io:ANTH 与 Lighter RH），`outstanding` 仍按原规则校验和保存，但不再用于任何换算。校验与工作台一致：`1 ≤ outstanding ≤ diluted ≤ 100`。
- 配置了 `monitor`（或 `oil`、`asset`）时 `pairs` 可以省略。
- 不需要任何密钥。
- 启用方式：在设置页「从工作台导入」里点「读取工作台」，勾选「启用行情监控」后导入（命令行：`sudo bash install.sh --import-workbench --monitor`），写入的就是上面这一段（默认股数），已启用时保留现有设置；方案见 [module-import.md](module-import.md)。手写 `config.json` 后执行 `sudo bash install.sh` 仍可用，作为备选；改股数仍在 `shares` 里改。

**代码**

- `src/vendor/anthropic-market.mjs`（附 `.d.mts`）：复制自工作台 `modules/monitor/modules/anthropic/market.mjs`（提交 `35ebb94`），两个请求函数 `requestBinance`、`requestInfo` 从 `modules/monitor/modules/oil/binance.mjs`（`8470785`）、`hyperliquid.mjs`（`c534894`）内联进来，其余不改。每股换算、合约发现、分页、限流冷却都在这个文件里。
- `src/monitor/store.ts`：独立库文件 `monitor.sqlite`（数据目录内，自带建表、WAL），不给主库加迁移。表：`anthropic_candles(time, binance, xyz, io, rh)` 每个 15 分钟时段一行；`monitor_state(key, json, updated_at)` 存最近一次成功的报价、K 线轮的取数时刻与各腿错误。
- `src/monitor/anthropic.ts`：采集与读取。启动时从库里读回 K 线与上次报价（标为快照）；之后两条循环各自跑。
- `src/service/monitor.ts`、`src/service/monitor-config.ts`：配置解析、接线（同 `oil.ts` 的做法）。

**采集规则**（与工作台相同，数值写在 vendor 文件里）

| 项 | 间隔 | 单次请求超时 | 失败行为 |
| --- | --- | --- | --- |
| 报价 | 10 秒一轮，四条腿并发，每腿一个请求 | 10 秒 | 失败的腿记原因，其余腿照常；四腿全失败时本轮作废，保留上次报价并标为快照；不在轮内重试，下一轮再读 |
| K 线 | 每分钟检查一次各腿的 SQLite 进度，15 分钟收盘后才读取新增区间，带上一根核对迟到修改 | 15 秒 | 失败的腿保留已保存的收盘价与进度，下轮单独重试 |

- 限流：Binance 返回 429 后 60 秒、418 后 120 秒内不再发 Binance 请求（报价与 K 线共用）；Lighter RH 返回 429、405 或代码 23000 后 60 秒内不发请求，K 线每轮最多 4 页（每页 500 根）。Binance 报价约每分钟 6 次，历史 K 线在新收盘或补缺时另外读取。
- 同一循环的两轮不重叠：上一轮结束后才计时下一轮。
- 首次采集从 50 天前开始（Hyperliquid 只给最近约 5000 根）；保存最多 400 天，超出的行在每轮写入时删除。
- 响应大小：Lighter RH 单个响应超过 2 MiB 拒绝读取。

**数据时效**

- 报价带 `fetchedAt`（本机成功取到的时刻）。公开接口不给标记价的来源时间，所以新鲜度只按本机接收时刻判断：最近一次成功的报价距今超过 35 秒，或是启动时从库里读回的，接口标 `status: "snapshot"`，页面按陈旧显示并写明时刻；否则 `live`。
- K 线只存已收盘的时段，缺失的腿为空，页面断线不补。

**接口**（都要登录，只读）

- `GET /api/monitor/state`：`{ markets: ["anthropic"], anthropic: { shares } }`；没配置 `monitor` 时 404（页面据此不显示入口）。
- `GET /api/monitor/anthropic/quote` 返回各腿标记价、资金费、错误及采集时间。尚待首次采集时返回 503 `not_ready`。尚无报价且已确认采集失败时返回 503 `quote_unavailable` 及采集器记录的简短原因。已有报价带 `status`、`staleAfterMs`、`lastAttemptAt`、`lastError`。
- `GET /api/monitor/anthropic/candles?days=<1–400>` 返回最近若干天的 K 线与完整覆盖范围（`coverage`）。无 `days` 返回全部，参数非法返回 400。尚待首次采集时返回 503 `not_ready`，已有失败原因且仍无历史时返回 503 `candles_unavailable`。原油与海力士的报价、K 线采用同一规则。页面显示失败原因并按原周期重试，浏览器缓存保留实际采集时间。

**页面**

- 地址 `#/monitor`，标签“行情监控”，只在 `/api/monitor/state` 有应答时显示。
- 对照工作台 `modules/monitor/app/anthropic-panel.tsx`（`35ebb94`）与 `spread-chart.tsx`（`4be9aa4`）：对比合约切换（xyz:ANT / io:ANTH / Lighter RH）、状态行、股数说明、四格读数（当前溢价、两边每股价、区间平均）、走势图（溢价率 / 每股价差 / 每股价格三个标签与时间范围）、近期观察表、如何比较、数据来源与覆盖范围。文案沿用工作台。
- 走势图用本仓库的 `svg-plot.tsx` 画。本批不做：成交标记（依赖资产账本的成交，后随 A-5 / M14 补上）；股数从交易中心同步（本服务用配置里的股数）。
- 样式：`web/src/monitor.css` 复制自工作台 `modules/monitor/app/globals.css`（`77f3cf2`）里这个页面用到的规则，每条选择器前加 `.monitor-desk ` 限定范围（具体取法见下面的实施记录）。

**测试**

- 工作台 `modules/monitor/tests/anthropic-market.test.mjs` 里只依赖行情模块的用例原样搬到 `test/monitor-anthropic.test.ts`（每股换算、腿失败、分页、限流冷却、响应大小、旧快照兼容）。
- 新增：存储的写入、读回与保留期；采集循环的快照标记；配置解析；三个接口的鉴权、404、503 与参数校验；页面换算函数与 vendor 文件结果一致。

**回滚**：`sudo bash install.sh --version v0.11.0`，回退前先删掉 `config.json` 里的 `monitor`（旧版本不认识这个键，配置检查会不通过）。主库不变；`monitor.sqlite` 留在数据目录里，旧版本不读它，删掉只丢 K 线历史（可从交易所重新回补最近约 50 天）。

### M-1 实施记录（与上文不同或补充的地方）

- **K 线的新鲜度**按已核实的收盘边界计算。启动读回和整轮读取失败时标为 `snapshot`。下一次应到的收盘再迟到 615 秒也转为快照。命中数据库保留原采集时间。单腿进度独立保存，RH 每轮最多 4 页，下轮从已核实的最后一页续读。
- **库打不开**：`monitor.sqlite` 打不开时服务照常启动，stderr 记一行原因，不注册行情监控的读取，三个接口与没配置时一样 404，页面不显示入口；运行状态接口多一个 `monitor` 段（`available`、`error`、`anthropic` 的最近取数时刻与错误）。`--check-config` 的单行精简摘要中列出「行情监控」模块名。
- **`days` 参数**：只认 `1–400` 的十进制整数（上限即保留期 `ANTHROPIC_RETENTION_DAYS`），其余 400 `invalid_days`。
- **导入**：`src/service/import-workbench.ts` 写配置时，“有别的模块就可以不写 `pairs`”改为按 `MODULE_KEYS`（`oil`、`options`、`monitor`、`asset`）判断，导入不会删掉已有的 `monitor` 段。
- **页面读取**：报价每 10 秒、K 线每 60 秒，都走 `useLiveResource`；K 线按所选范围加 21 天读（`days=28`、`days=51`，“全部”不带 `days`），与工作台相同；切换范围时，已读到且覆盖新范围的数据先留在图上。尚无数据的 503 按“正在获取”显示，不当作失败。读取超时：报价 10 秒，K 线 30 秒（完整 400 天约几 MB）。
- **页面外观**：照工作台 Hub 里嵌入显示的 Anthropic 详情，所以不渲染工作台的顶栏（工作台 `.hub-content .topbar { display: none }`），外层用本服务的顶栏与标签；工作台的 `<main>` 换成 `.monitor-main`（页面本身在服务的 `<main>` 里）。图表切换、范围、对比合约、来源展开都用页面内状态，不存浏览器偏好（工作台存在 localStorage）。
- **样式**：`web/src/monitor.css` 是按规则编号从工作台 `globals.css` 取出、加前缀生成的（规则顺序、数值不改）：`body` 规则作用在 `.monitor-desk` 本身；`.hub-content`、`.monitor-detail` 祖先去掉；本页不渲染的部分（顶栏、资金费、告警、交易所对比等）不取；`@keyframes spin` 与 `styles.css` 里的完全相同，不重复。另加三处：`design-tokens.css`（`9ca6f68`）的令牌放在 `.monitor-desk` 上；工作台页面靠 Tailwind preflight 的几条（清零外边距、按钮透明背景、标题继承字号）；本页在 ASTER 外壳（`.aster-desk .focused-desk`）里，`aster.css` 的 `.page-heading` 规则和 `styles.css` 的 `.svg-plot` 颜色、提示框边框也会命中，文件末尾按工作台的值复位。
- **示例配置**：`deploy/config.example.json` 加了 `monitor` 段；`deploy/test-install.sh` 里只用示例 ASTER 部分的那一步同时去掉 `monitor`，免得安装测试去读交易所行情。
- **本地预览**：`scripts/dev-monitor.ts`（`pnpm build:web; node scripts/dev-monitor.ts [--port 4731]`）用替身行情（`test/monitor-fake.ts`）、模拟执行器和临时数据目录跑页面，不走 `startService`（不加账户锁、不写环境标记），Windows 上也能跑；不联网。
- **测试**：`test/monitor-anthropic.test.ts`（vendor 行为，14 个）、`test/monitor.test.ts`（存储、采集、配置、导入、HTTP 层与两个整服务用例，9 个）、`test/monitor-web.test.ts`（页面数据规则，6 个）、`test/web.test.ts` 补 `#/monitor` 路由。两个整服务用例（`startService`）与仓库原有服务进程用例一样，在 Windows 上因数据目录 fsync 报 EPERM 跑不了，需在 Linux（CI）上验证。

**本批没做**：成交标记（后随 A-5 / M14 补上）、均线 / 布林带 / Z-score、股数从交易中心同步、概览卡片与告警（M-3）。

### Binance 腿改读 ANTUSDT（v0.80.3）

**背景（2026-11-23 用 Binance 公开接口核实）**：Binance 在 2026-11-17 把按“每 10 亿流通股估值”报价的 `ANTHROPICUSDT` 结算下线（`status: SETTLING`，最后一根有成交的 15 分钟 K 线开于 08:45 UTC，标记价停在 1252.337），同日上线按股报价的 `ANTUSDT`（`TRADIFI_PERPETUAL`，06:00 UTC 上线，成交 K 线从 10:30 UTC 起）。两者相差的系数正好是流通股数 13.116（十亿）。旧合约的报价接口仍然应答那个冻结的价格，所以升级前页面上 Binance 腿看起来有数，实际已不变。

**用户可见的变化**

- Binance 腿的报价、K 线、资金费与页面外链都改读 `ANTUSDT`，1 单位 = 1 股，与 xyz:ANT 同口径，不再除以流通股数。页面“如何比较”与来源说明同步改写。
- 已保存的历史不丢：2026-11-17 09:00 UTC 之前的 Binance 收盘价除以 13.116 换成每股口径；从那一刻起的 Binance 收盘清空，由新合约重新读取。09:00–10:30 UTC 这一个半小时两个合约都没有成交，Binance 腿留空。
- 持仓归类：Binance 的 `ANTUSDT` 持仓在行情监控的关联持仓和资产账本的每日持仓变化里归入 ANT（基础名 `ANT` 只在 Binance 上算 Anthropic，与各交易所通用的 `ANTHROPIC` 并列）。其他交易所的同名 `ANT` 合约不归入，仍在其他持仓里；两处用同一张表 `VENUE_ONLY_BASES`（`src/asset/daily-positions.ts`、`web/src/monitor-related.ts`）。
- 只读观察合约 `VENUE_READ_SYMBOLS.binance` 与下单页的只读入口由 `ANTHROPICUSDT` 改为 `ANTUSDT`；ANT 仍然只读，不能下单。

**做法**

- `src/vendor/anthropic-market.mjs`：`ANTHROPIC_LEGS.binance` 改为 `ANTUSDT`、`sharesPerUnit: 1`；报价与 K 线批次的应答带 `binanceSymbol`；`validateAnthropicCandles` 只认当前四个合约名，浏览器里按旧合约缓存的 K 线校验不过即重新读取。
- `src/monitor/anthropic.ts`：
  - 采集端只在应答的 `binanceSymbol` 是 `ANTUSDT` 时采用 Binance 腿。若行情服务仍读取旧合约，页面显示“行情服务读取的不是当前 Binance 合约，等待其更新”，其余三条腿照常。v0.80.3 至 v0.92.0 的行情服务曾向 v0.80.2 及更早的采集端返回每股价，旧端可能再次除以流通股数。下文的 IPC 修复关闭了这个窗口。
  - K 线轮次记录（`monitor_state` 的 `anthropic.candles`）多一个 `binance: "ANTUSDT"` 标记。启动时没有这个标记，就在内存里用 `rebaseBinanceCandles` 换算读回的行，把 Binance 腿的进度退回切换时刻，并让下一轮成功的写入整表重写（同一事务里写入标记）。不直接改库：写入失败时库保持原样，下次启动重新换算。
  - 换算只对切换时刻之前、且不小于 400 的价格做除法（旧合约历史最低 1221，新口径约 90），所以重复换算、中途失败重来的结果相同。
  - 保存的报价没有 `binanceSymbol` 时，读回只保留其余三条腿。

**影响面与回滚（按 R3 处理：改写 `monitor.sqlite` 已有行）**

- 只动 `monitor.sqlite` 的 `anthropic_candles` 与两条状态记录，都是可从交易所重新回补的行情缓存；不涉及资金、凭据、下单与主库。
- 回滚版本 v0.80.2：`sudo bash install.sh --version v0.80.2`，不需要改配置。旧版本会把库里已换算的每股价格再除以流通股数，Binance 腿的历史价差在回滚期间是错的（新读到的也只是结算后冻结的价格）；需要正确的旧口径历史时删掉 `monitor.sqlite`，由旧版本重新回补约 50 天。旧版本写入时会去掉标记，再升级回来时重新换算，数值不受影响。
- 完全失败时的表现：Binance 腿显示为缺失并给出原因，其余三条腿的报价照常显示；溢价都以 Binance 为基准，所以没有 Binance 数据的时段不出溢价和图表点。

**没做**

- Lighter RH 仍读 `ANTHROPIC`（按完全稀释估值报价，仍在交易）。RH 另有按股报价的 `ANT`，是否换过去未定。
- 50 天以外、此前从未采集过的 Binance 历史不回补：`ANTUSDT` 的成交 K 线只从上线那天开始。切换前旧历史里原有的 Binance 缺口同样补不回来。2026-11-17 09:00–10:30 UTC 的空档会被缺口修复每小时重问一次，直到滚出 400 天保留期，请求量可忽略。
- 导入面板仍显示“流通股 X 十亿”（这个数已不参与换算）；`--check-config` 现已精简为单行模块名摘要，不再输出股数明细。
- `config.json` 里照旧示例写了 `shares: { 12.7, 16.7 }` 的部署不会自动拿到新默认值，io:ANTH 与 Lighter RH 仍按 16.7 换算（与 17.68 差约 5.9%），需要手动改成 17.68 或删掉 `shares`。
- 旧行情服务 + 新执行服务的几秒里，下单页的 ANT 只读观察（`/api/observe?symbol=ANTUSDT`）会被行情服务拒绝，行情服务更新后恢复。

**Anthropic 行情 IPC 的混合版本保护（#77）**

采集端通过 `monitor.anthropic.ANTUSDT.quote` 和 `monitor.anthropic.ANTUSDT.candles` 请求每股报价与收盘，并继续核对回包合约名。新版行情服务对原来的两个操作只提供 xyz、io 和 Lighter RH 三腿，Binance 报价为空，K 线回包省略 Binance 收盘与覆盖进度，原因显示“Binance 腿暂停，采集端须更新以读取 ANTUSDT 每股报价”。旧采集端因此不能把新的每股行情写入旧单位的缓存。

安装时任一进程先重启、单独升级或回退到 v0.92.0 时，每次请求都按以上约定处理。新版采集端连到 v0.92.0 或更早的行情服务时，只有服务明确回复不识别新操作才改用原操作。原操作有 `ANTUSDT` 标记时可以使用每股价，缺少标记时保留其他三腿。两端恢复后，Binance 从已核实的检查点补齐。

本次修复的回滚目标 v0.92.0 已识别每股口径。若两端都退回历史版本，v0.80.3 至 v0.92.0 的行情服务与 v0.80.2 及更早的采集端仍有上述旧协议缺陷。跨越合约切换回退到 v0.80.2 或更早时，旧程序也无法解释已保存在库中的每股历史，须使用该旧版本升级前的行情库备份才能按当时口径查看。
- `ANTUSDT` 的 `exchangeInfo` 是否满足实盘适配器的合约校验未在真实账户上验证；解析失败只影响这一个只读合约。
- 模拟执行器里 `ANTUSDT` 的示例价格仍是 410.5，未按真实价位调整。

## M-2：原油价差与海力士行情

对照的工作台代码：`modules/monitor`（工作台 `31242e0` 时的内容，各文件的最后提交号写在对应小批里）。工作台把原油与海力士做成 Hub 里的两张卡片和各自的详情页；本服务在「行情监控」页顶部加市场切换（只列出配置了的市场），每个市场一个详情，外观照工作台详情页。

| 小批 | 内容 | 状态 |
| --- | --- | --- |
| M-2a | 原油价差：Binance BZUSDT / CLUSDT 标记价报价与 15 分钟 K 线、详情页（价差 / 价格对比） | 已发布（v0.20.0） |
| M-2b | 海力士溢价：Hyperliquid xyz:SKHY（ADR）/ xyz:SKHX（普通股）报价与 1 小时 K 线、详情页（溢价率 / 美元价差 / 价格对比） | 已发布（v0.21.0）；数据来源自 M-2h 起改为 Binance |
| M-2h | 海力士溢价的报价与 1 小时 K 线改读 Binance `SKHYUSDT` / `SKHYNIXUSDT`（平台实际交易的合约） | 已发布（v0.123.0） |
| M-2c | 多交易所对比：原油（Hyperliquid、Bybit、Binance、Lighter、OKX、Bitget；Variational 显示“未接入”）与海力士（Hyperliquid、Bybit、Binance、OKX、Bitget、Gate）的同所两腿价差与资金费年化 | 已发布（v0.23.0） |
| M-2d | 资金费：原油 Binance 已结算资金费（4 小时）与海力士 Hyperliquid 小时资金费历史、多空资金费图 | 已发布（v0.24.0）；对比表各交易所结算历史另成 M-2d-3，已发布（v0.27.0） |
| M-2e | 技术指标：7 日均线、20 日布林带、Z-score（Anthropic、原油、海力士三个市场一起补） | 已发布（v0.25.0） |

不做：工作台的四腿资金费对冲模拟、成交标记与相关持仓（依赖资产账本的成交，后随 A-5 / M14 补上）、告警（M-3）、工作台的原油日线任务与旧的 Hyperliquid 原油行情。

**配置**：`monitor` 下每个市场一个键，`{}` 表示启用，至少一个：`"monitor": { "anthropic": {}, "oil": {}, "hynix": {} }`。`anthropic` 从 M-2 起可以不写（只看原油也行）；`oil`、`hynix` 不带任何字段。

**从工作台导入**：勾选「启用行情监控」时写入当时已有的全部市场；已启用时保留现有各市场的设置（Anthropic 股数等），只补上缺少的市场，补了就算“已加入”，一个都不缺才“跳过”。

**接口**：`GET /api/monitor/<市场>/quote`、`GET /api/monitor/<市场>/candles?days=<1–400>`，含义与 M-1 相同；没配置这个市场时 404；`/api/monitor/state` 的 `markets` 列出配置了的市场。

**存储**：同一个 `monitor.sqlite`，每个市场一张 K 线表（`oil_candles(time, brent, wti)`、`hynix_candles(time, adr, ordinary)`），最近一轮的状态仍在 `monitor_state`（键 `oil.quote`、`oil.candles` 等）。只加表，不改 M-1 的表。

**回滚**：回到 v0.20.0 前删掉 `monitor.hynix`，回到 v0.19.0 前再删掉 `monitor.oil`（旧版本的配置检查不认识）；只剩 `monitor: {}` 时连同 `monitor` 一起删。新表留在 `monitor.sqlite` 里，旧版本不读。

### M-2a：原油价差

对照：`modules/oil/binance.mjs`（`8470785`）、`spread.mjs`（`568a20d`）、`intraday.mjs`（`89f26e5`）、`lib/oil-history.ts`、`lib/oil-chart-config.ts`（`89f26e5`）、`lib/exchange-service.ts` 的 `parseBinanceQuote`（`c4c7910`）、`app/oil-panel.tsx`（`9c652bc`）、`app/spread-chart.tsx`（`4be9aa4`）。

**代码**

- `src/vendor/oil-market.mjs`（附 `.d.mts`）：复制上面三个 `.mjs` 里报价校验、价差、15 分钟 K 线配对 / 回补 / 窗口与图表行的部分，不改逻辑；日线快照、`marketFromExchangeQuote`（工作台交易所对比的接口形状）不带。
- `src/monitor/oil.ts`：采集与读取，结构同 `anthropic.ts`（启动读回、两条循环、快照标记、日志去重）。报价读法照工作台 `parseBinanceQuote`：两个合约的 `premiumIndex` 与 `fundingInfo`，两腿的源时刻相差超过 15 秒或不在本机时间前 120 秒到后 60 秒内拒收；资金费周期或下次结算时刻缺一项时两腿资金费都置空（价格照用）。工作台每次读全市场的 `premiumIndex` 和合约目录 `exchangeInfo`（共享给交易所对比），这里只读两个合约（`?symbol=`），不读合约目录。
- `src/monitor/store.ts` 加 `oil_candles` 表和对应的读写（同一事务写行、保留期裁剪与轮次状态）。

**采集规则**

| 项 | 间隔 | 单次请求超时 | 失败行为 |
| --- | --- | --- | --- |
| 报价 | 10 秒一轮：两个 `premiumIndex` 与一个 `fundingInfo` 并发 | 10 秒 | 任一价格请求失败本轮作废，保留上次报价（超过 35 秒标为快照）并记原因；`fundingInfo` 失败只让资金费为空；不在轮内重试 |
| K 线 | 每分钟检查 SQLite，15 分钟收盘后续读新增区间并重核前一根。首次从 2026-04-01 09:00 UTC 起按保留期分段回补 | 15 秒 | 失败保留已提交的行和分段进度 |

- 限流沿用 Anthropic 与原油共享的 Binance 冷却。HTTP 429 后冷却 60 秒，418 后冷却 120 秒。原油已有完整数据时，每次新增收盘通常只向两条腿各读一次。
- 保留 400 天（同 Anthropic），超出的行每轮写入时删除；响应大小上限同 M-1（8 MiB）。
- 报价超过 35 秒或启动时读回标为 `snapshot`。K 线启动读回、最近一轮失败、下一次收盘迟到超过 615 秒，或最近共同收盘落后超过一天时标为快照。

**页面**：照工作台原油详情：状态行、四格读数（当前价差、布伦特、WTI 标记价、区间平均价差）、走势图（价差 / 价格对比两个标签，1 周 / 1 月 / 全部）、近期观察（每日最后一根共同 K 线，6 天）、如何比较、数据来源与覆盖范围。价差 = 布伦特 − WTI（USDT / 桶），按十进制精确相减（`spread.mjs`）。图表与 Anthropic 共用一个组件（从 `MonitorPage.tsx` 移到 `MonitorChart.tsx`，标签由各市场的图表配置给出）。不做：多空资金费图（M-2d）、指标（M-2e）、成交标记。

**测试**：vendor 文件的报价校验、价差精度、K 线配对与分页校验；采集的快照标记、限流共用、读回与写入失败；配置解析与导入补市场；接口 404 / 503 / 400；页面数据规则。

### M-2a 实施记录（与上文不同或补充的地方）

- **配置**：`monitor` 改为按市场分段，`{ "anthropic": {…}, "oil": {} }` 任配其一或都配；`oil` 不带设置（写别的键或非对象时配置检查报“monitor.oil 无效（不带设置，写 {}）”），一个市场都不写时报“monitor 须至少配置一个市场”。M-1 的 `{ "anthropic": {} }` 照常可用。
- **接口**：`/api/monitor/state` 返回 `{ markets, anthropic }`（只配原油时 `anthropic` 为 `null`）；`/api/monitor/oil/quote`、`/api/monitor/oil/candles?days=` 规则同 Anthropic（未配置 404 “本服务没有配置原油行情监控”，先于参数检查；尚无数据 503；`days` 只认 1–400）。报价应答比工作台多 `status`、`staleAfterMs`、`lastAttemptAt`、`lastError`；K 线应答多 `lastAttemptAt`、`lastError`，窗口读取带 `windowDays` 与完整历史的 `coverage`。运行状态的 `monitor` 段多一个 `oil`（报价与 K 线的最近时刻、行数与错误），没配的市场为 `null`。
- **报价时刻**：`fetchedAt` 用两腿源时刻中较早的一个（工作台用读取完成的本机时刻），新鲜度按它算，页面状态行显示的也是它。
- **限流共用**：`openMonitor` 建一个 Binance 冷却交给两个采集器；`createAnthropicMonitor` 多一个可选的 `gate` 参数，不传时照旧自建。
- **三组 K 线的缺口处理**共用收盘区间规则。刚收盘的缺腿在随后一至三分钟内可重读该根。旧缺口每小时限读一段，每段最多 96 根，游标轮转以免永久缺口挡住后面的数据。行、成功覆盖的区间和补缺游标一起提交，写库失败后重试同段。
- **K 线写入**：只写与内存相比新增或变化的行；读回失败（行在、轮次记录缺失或校验不过）时下一轮成功后整表重写。保留期裁剪在内存里同样做，内存与库保持一致；写入失败时内存不前进，下一轮重读重写。
- **导入**：「启用行情监控」现在写入所有市场 `{ "anthropic": {}, "oil": {} }`；已启用的配置缺市场时补上缺的（已有市场的设置原样保留，预览写“补上 原油价差，已有的…保留现有设置”），都齐了才显示“已启用，保留现有设置”；现有 `monitor` 段无效时不改动并在预览里说明。导入面板该行列出写入后的市场。
- **页面**：配置了两个以上市场时，页面顶部显示市场标签（照工作台 Hub 的 `hub-market-nav`），只挂载当前市场的面板（切换时新面板立即读取，范围与图表标签回到默认）；选中的市场记在浏览器 `localStorage`（`monitor:market:v1`，读写失败时只是不记），其余页面状态仍不存偏好。原油面板的报价快照提示与 K 线快照提示附带服务最近一次失败的原因。走势图与 Anthropic 共用 `web/src/MonitorChart.tsx`，图表配置多一个 `modes`（Anthropic 三个标签，原油只有价差 / 价格对比），没有溢价率标签的市场提示框也不显示溢价率。K 线同样按所选范围加 21 天读，为 M-2e 的指标预热留好窗口。
- **样式**：市场标签的规则取自工作台 `globals.css`（`77f3cf2`）的 Hub 标签部分，追加在 `monitor.css` 末尾；原油面板其余部分与 Anthropic 用同一组规则，没有新增。
- **本地预览**：`scripts/dev-monitor.ts` 同时启用两个市场；替身行情（`test/monitor-fake.ts`）新增 BZUSDT / CLUSDT 的 `premiumIndex`、`fundingInfo` 与 15 分钟 K 线（上市 30 天，价差在 2.5–5.5 之间缓慢摆动），可让单腿、资金费或整体返回 429 / 500。
- **测试**：新增 `test/monitor-oil.test.ts`（10 个：vendor 价差精度、K 线配对 / 分页 / 续读补缺口 / 窗口，报价解析，采集的快照标记、续读起点、失败与恢复、Binance 冷却与 Anthropic 共用，读回失败整表重写与写入失败下一轮补写，永久缺口每小时补读，配置与接口）；`test/monitor-web.test.ts` 加 3 个原油页面数据规则；`test/import-modules.test.ts` 改写行情监控导入用例（全新、补市场、已齐、只有原油、无效配置、超出大小）。

**本批没做**：海力士（M-2b）、多交易所对比（M-2c）、多空资金费（M-2d）、指标（M-2e）、成交标记（后随 A-5 / M14）、概览卡片与告警（M-3）。`deploy/config.example.json` 仍只带 `anthropic`。

**回滚**：`sudo bash install.sh --version v0.19.0`，回退前从 `config.json` 删掉 `monitor.oil`（只配了原油时删掉整个 `monitor`）；`monitor.sqlite` 里的 `oil_candles` 表旧版本不读。

### M-2b：海力士溢价

> 本节的数据来源（Hyperliquid `allMids` 与 1 小时 K 线、5000 根上限、不经过 Binance 冷却）自 v0.123.0 起由「M-2h」节取代；页面、接口、存储与缺口补读规则不变。

对照：`modules/monitor` 的 `lib/market.ts`、`lib/quote-service.ts`、`lib/market-service.ts`（`8470785`）、`lib/market-validation.ts`（`c534894`）、`app/dashboard.tsx`（`9c652bc`）、`app/spread-chart.tsx`（`4be9aa4`）。

**代码**

- `src/vendor/hynix-market.mjs`（附 `.d.mts`）：复制上面几个文件里 xyz dex `allMids` 报价解析、1 小时 K 线请求 / 校验 / 配对 / 续读起点、价格换算校验，页面与服务共用。与原文件不同的地方写在文件头：只存两腿收盘价（`time, adr, ordinary`），正股 ÷ 10、价差、溢价率读取时算；请求函数接收 fetcher / 超时 / 本机时刻；工作台随包的 `archive.json` 基线不带，首次从上市首个整点（2026-07-10 14:00 UTC）回补，起点不早于 Hyperliquid 保留的最近 5000 根；续读起点多一个 `full` 开关；资金费（`metaAndAssetCtxs`）不读，随 M-2d。
- `src/monitor/hynix.ts`：采集与读取，结构同 `oil.ts`（启动读回、两条循环、快照标记、日志去重、写入失败内存不前进、读回失败整表重写、旧缺口每小时补读）。不经过 Binance 冷却。
- `src/monitor/store.ts` 加 `hynix_candles` 表和对应的读写。

**采集规则**

| 项 | 间隔 | 单次请求超时 | 失败行为 |
| --- | --- | --- | --- |
| 报价 | 10 秒一轮：一个 `{type:'allMids', dex:'xyz'}` | 5 秒（同工作台） | 失败本轮作废，保留上次报价（超过 35 秒标为快照）并记原因；不在轮内重试 |
| K 线 | 每分钟检查 SQLite，整点收盘后两腿并发续读，带上一根核对。首次从上市首个整点回补，最多 5000 根，旧缺口按上文规则轮转 | 10 秒 | 任一腿读取失败，保留已存的 K 线与进度 |

- 报价时刻：`allMids` 不带源时刻，`fetchedAt` 用收到应答的本机时刻（同工作台），新鲜度按它算。
- Hyperliquid 每分钟约 6 次报价，小时 K 线在新收盘或补缺时读取。429 记为“接口限流（HTTP 429）”。
- 保留 400 天，实际受 Hyperliquid 只给最近 5000 小时（约 208 天）限制：更早的小时一旦存下就保留到 400 天，缺口补读不早于最近 5000 根。
- 报价超过 35 秒转为快照。小时 K 线在下一次整点收盘迟到超过 615 秒时转为快照。

**页面**：照工作台海力士详情：状态行、四格读数（当前溢价率、ADR、正股 ÷ 10、区间平均溢价率）、走势图（溢价率 / 美元价差 / 价格对比，1 周 / 1 月 / 全部，默认全部）、近期观察（每日最后共同小时，6 天）、如何比较（1 股正股 = 10 份 ADR）、数据来源与覆盖范围。不做：多空资金费图（M-2d）、指标（M-2e）、成交标记。

### M-2b 实施记录（与上文不同或补充的地方）

- **配置**：`monitor.hynix` 不带设置（写别的键或非对象时报“monitor.hynix 无效（不带设置，写 {}）”），可单独配置。运行状态的 `monitor` 段多一个 `hynix`（报价与 K 线的最近时刻、行数与错误）。
- **接口**：`/api/monitor/hynix/quote`、`/api/monitor/hynix/candles?days=` 规则同原油（未配置 404 “本服务没有配置海力士行情监控”，先于参数检查；尚无数据 503；`days` 只认 1–400）；应答多出的字段同原油。
- **K 线**：只收两腿同一已收盘整点都有的小时（工作台 `alignCandles`），读回时再校验整点、递增、不晚于轮次时刻与价格为正。替身行情缺某小时（任一腿没有成交）时该小时不存，页面按缺口断开。
- **缺口补读**：只在 Hyperliquid 仍保留的最近 5000 根里找缺口（更早的读不回来，不让每小时一轮白读 5000 根）；补读那一轮写入成功才算补过，写入失败下一轮照样补读（原油同样改为写入成功后才推迟下一次补读）。
- **日志**：K 线读取失败的日志不再重复“K 线读取失败”字样（Anthropic、原油一起改）。
- **导入**：「启用行情监控」写入 `{ "anthropic": {}, "oil": {}, "hynix": {} }`；已启用的配置缺海力士时补上，规则同 M-2a。
- **页面**：市场标签多一个“海力士”，默认范围“全部”、默认标签“溢价率”（同工作台）；快照提示附带服务最近一次失败的原因；K 线按所选范围加 21 天读（为 M-2e 预热）。来源说明按本服务改写：不提资金费，写明 Hyperliquid 只给最近 5000 小时、本服务存在 `monitor.sqlite` 保留 400 天。
- **本地预览**：`scripts/dev-monitor.ts` 同时启用三个市场；替身行情新增 xyz dex 的 `allMids` 与 SKHY / SKHX 1 小时 K 线（上市 30 天，溢价在 2–8% 之间缓慢摆动），可让单腿或整体返回 429 / 500，可指定缺失的小时。
- **测试**：新增 `test/monitor-hynix.test.ts`（9 个：报价换算与拒收、K 线配对 / 续读起点 / 5000 根下限 / 行校验，采集的快照标记与续读，失败与恢复、429，读回与写入失败，永久缺口每小时补读、补读轮写入失败下一轮照样补读，配置与接口，页面数据规则）；`test/import-modules.test.ts` 行情监控导入用例补海力士。

**本批没做**：多交易所对比（M-2c）、资金费（M-2d）、指标（M-2e）、成交标记（后随 A-5 / M14）、概览卡片与告警（M-3）。`deploy/config.example.json` 仍只带 `anthropic`。

**回滚**：`sudo bash install.sh --version v0.20.0`，回退前从 `config.json` 删掉 `monitor.hynix`（只配了海力士时删掉整个 `monitor`）；`hynix_candles` 表旧版本不读。

### M-2c：多交易所对比

对照：`modules/monitor` 的 `lib/exchange-service.ts`（`c4c7910`）、`lib/exchange-quotes.ts`（`568a20d`）、`lib/oil-cex.ts`（`1fdb6e8`）、`lib/oil-dex.ts`（`8470785`）、`modules/oil/hyperliquid.mjs`（`c534894`）、`app/exchange-comparison.tsx`（`568a20d`）、`hooks/use-exchange-quotes.ts`（`8470785`）。工作台的原油与海力士都有这张表（海力士的对比交易所带 Gate、不带 Lighter），这一批两个市场一起做；批次表原写的“原油含 Gate”按工作台更正为 Gate 只在海力士。

**做法：按需读取，不后台轮询**（同工作台）。页面打开对比表时每个交易所各自每 15 秒请求一次服务；服务收到请求才去读那一家，结果 5 秒内各页面共用，同一结果同时只有一个请求在途。没人看页面时不发任何请求。

**接口**：`GET /api/monitor/<oil|hynix>/exchanges/<交易所>`，返回该交易所一行（两腿价格、币种、口径、资金费率与周期、下次结算、时间口径）；未配置该市场或该市场不支持这家时 404，读取失败 503（`code: exchange_unavailable`，`message` 是固定中文原因，不带上游内容）。

**各交易所来源**

| 交易所 | 原油 | 海力士 | 请求（每次读取） |
| --- | --- | --- | --- |
| Hyperliquid | xyz:BRENTOIL / xyz:CL 的 `metaAndAssetCtxs`（xyz） | 采集器的 `allMids` 报价 + `metaAndAssetCtxs` 资金费（只接实时报价） | 1 个（两个市场共用 5 秒） |
| Binance | 采集器的报价（不额外请求） | SKHYUSDT / SKHYNIXUSDT `premiumIndex` + `fundingInfo`（15 秒） | 0 / 2–3 个 |
| Bybit | BZUSDT / CLUSDT | SKHYUSDT / SKHYNIXUSDT | 合约信息 2 个（60 秒） + `tickers` 2 个 |
| OKX | BZ / CL-USDT-SWAP | SKHY / SKHYNIX-USDT-SWAP | 合约 2（60 秒）+ 标记价 2 + 资金费 2（15 秒） |
| Bitget | BZUSDT / CLUSDT | SKHYUSDT / SKHYNIXUSDT | 合约 2（60 秒）+ 行情 2 + 资金费 2（15 秒） |
| Lighter | `orderBookDetails` 目录（60 秒）+ 只读 WebSocket `market_stats` 快照 | — | 目录 0–1 个 + 1 个连接（最长 9 秒） |
| Gate | — | `contracts/<合约>` 2 个 | 2 个 |
| Variational | “未接入”（需要登录会话） | — | 不请求 |

v0.68.0 起，Binance 海力士行和原油卡片在采集器有同一次推送的标记价与资金费时不再读 `premiumIndex`，`fundingInfo` 与 xyz `metaAndAssetCtxs` 在行情进程内共用，见文末《行情服务内的共享读取》。

**超时、重试与失败**：每个 HTTP 请求 10 秒超时，不重试；失败的结果不缓存，下一次请求重新读。合约目录与资金费的应答先核对信封与合约行（HTTP 200 带错误码也算失败），核对过才缓存。合约目录 60 秒有效，过期后重读失败时 10 分钟内沿用旧目录。资金费读不到时只缺资金费（年化显示“—”并标“资金费缺失”），价格照常。Binance 与采集器共用同一个 429/418 冷却（60 / 120 秒），冷却内不发请求。应答大于 8 MiB 时放弃。服务停止时在途请求与 Lighter 连接立即中止。

**页面**：原油与海力士详情页图表下方各一张“交易所实时对比”表，布局照工作台；时间按 UTC 显示。

### M-2c 实施记录（与上文不同或补充的地方）

- **代码**：`src/vendor/exchange-comparison.mjs`（附 `.d.mts`）复制上面各文件的合约表、各所解析与校验、价差与资金费年化、Lighter 快照订阅，页面与服务共用，与原文件的差别写在文件头；`src/monitor/exchanges.ts` 是读取与缓存；`src/service/monitor.ts` 在配置了原油或海力士时建读取器，与采集器共用 Binance 冷却，停止时一起停。
- **与工作台的差别**：按合约逐个请求，不拉整个市场的列表（工作台读 Bybit、OKX、Bitget 全市场，单次几百 KB），Bybit 两次 `tickers` 应答的时间差超过 15 秒视为不同步；Binance 海力士不读 `exchangeInfo`（合约状态以 `premiumIndex` 能否返回为准）；Hyperliquid 两个市场用同一个校验，下次结算按下一个整点推算并标“推算”；原油 Hyperliquid 行情没有源时刻，用收到应答的时刻（页面标“采集时间”）。
- **日志**：每个交易所的失败按原因去重记一次，恢复记一次；JSON 解析失败只记错误类型，不记应答片段；采集器还没有报价（“尚未取得…报价，后台正在采集”）不记失败。
- **页面**：年化是纯文本，不能点开结算历史（随 M-2d）；四腿对冲模拟和 Hub 摘要不做；Variational 行固定“未接入”。
- **本地预览**：替身行情新增 Bybit、OKX、Bitget、Gate、Lighter（含 WebSocket 替身，可设为无应答或拒绝）的应答，各交易所价格在同一走势上加小幅偏移；xyz `metaAndAssetCtxs` 带原油与海力士合约。
- **测试**：新增 `test/monitor-exchanges.test.ts`（12 个：各交易所解析与页面校验、年化公式手算核对（海力士 10 份、两腿周期不同、资金费名义价不同、缺腿为空）、5 秒缓存与并发去重、失败不缓存与日志去重、合约目录沿用与 10 分钟上限、HTTP 200 错误码应答不进缓存、Binance 冷却与资金费缺失、采集器来源与未就绪、Hyperliquid 资金费缺失与快照、Lighter 拒绝 / 超时 / 停止、停止中止在途请求、原因文本不带上游内容、接口 401 / 404 / 503 / 200）。

**本批没做**：资金费历史与多空资金费图（M-2d）、指标（M-2e）、Variational、告警（M-3）。真实交易所未验证（本机访问部分交易所受地区限制）。

**回滚**：`sudo bash install.sh --version v0.22.0`，不用改配置（没有新配置字段、没有新表）。

### M-2d：已结算资金费

对照：`modules/oil/binance-funding-history.mjs`（`8470785`），`modules/monitor` 的、`lib/hynix-funding-history.ts`（`8470785`）、`lib/hynix-funding-analysis.ts`（`8bc3bee`）、`app/settled-funding-panel.tsx`（`8bc3bee`）、`app/oil-funding-panel.tsx` 与 `app/hynix-funding-panel.tsx` 的面板配置。工作台的原油与海力士详情页都有这块“多空价差资金费”，这一批两个市场一起做。

**做法：后台采集，存进 `monitor.sqlite`**（同 K 线）。每个市场的采集器多一个循环，每 5 分钟一轮：

| 市场 | 来源 | 结算周期 | 每轮请求 |
| --- | --- | --- | --- |
| 原油 | Binance `GET /fapi/v1/fundingRate`（BZUSDT、CLUSDT 各一路，每页 1000 条，最多 500 页） | 4 小时（结算时刻须落在 4 小时格点后 60 秒内，`rateType` 只收 `Regular`） | 每腿 1 个起 |
| 海力士 | Hyperliquid `POST /info` `{type:'fundingHistory'}`（xyz:SKHY、xyz:SKHX，每次最多 500 条，翻到空页为止，最多 100 页） | 1 小时（时刻取整点） | 每腿 1 个起 |

首次从第一次结算读起（原油 2026-04-01 12:00 UTC，海力士 2026-07-10 15:00 UTC），最多保留 400 天。之后每 5 分钟检查，两腿已有应到结算时沿用原采集时间。下次结算已过 1 分钟便从上次已查终点的下一毫秒继续。当前结算仍缺的腿按 5 分钟重试，历史缺口每小时补一个结算周期，先补最近 7 天里的缺口，再轮流复查其余缺口。已查为空的回补段也保存检查点。页面保留单腿与断点，超过应到时刻约 16 分钟仍缺最新共同结算时标为快照。

**分段回补**：一轮最多读一段时间范围：海力士 60 天（Hyperliquid `fundingHistory` 每次权重 20、每 20 条另加 1，每 IP 每分钟 1200；60 天两腿约 300），原油不分段（Binance 每页 1000 条约 167 天，400 天只要几个请求）。没读到当前时刻时接口标 `complete: false`，下一轮从这一段的终点续读（这一段没有结算也照样往前走），页面显示“正在分段回补，已到 …”，区间终点取已有的最后一次结算。海力士从首个结算回补到现在约需 3 轮（15 分钟），满 400 天约 7 轮。

**计算**（同工作台）：做空价差的净费率 = (A 腿 − B 腿) ÷ 2（两腿等名义金额），小时费率 = 净费率 ÷ 周期小时数；区间累计 = 各结算之和；累计年化 = 累计 ÷（共同结算次数 × 周期小时数）× 8760。只计两腿都有费率的结算，覆盖不全时页面标出缺少多少次。

**超时、重试与失败**：原油每个请求 15 秒、海力士 10 秒超时，不在本轮重试，下一轮（5 分钟后）再读；原油走与报价、K 线共用的 Binance 429/418 冷却。读取失败或写库失败时保留已有数据，页面标“快照”并给原因，日志按原因去重记一次、恢复记一次。

**接口**：`GET /api/monitor/<oil|hynix>/funding`，返回全部已存结算（原油 `{time, brent, wti}`、海力士 `{time, adr, ordinary}`，费率为小数）、`fetchedAt`、`status`（`live` / `snapshot`）、`complete`、周期小时数、覆盖范围与最近一次失败原因；还没有任何结算时 503：首轮还在进行为 `code: not_ready`，上一轮失败为 `code: funding_unavailable`（`message` 带失败原因，原因是固定中文短句，不带上游内容）；未配置该市场时 404。

`monitor.sqlite` 的 `oil_funding`、`hynix_funding` 保存已有的归整行，`monitor_state` 保存采集时间、分段进度及缺口重试位置。执行端在 `funding_facts` 与 `funding_reads` 同一事务保存每个合约的原始毫秒、费率、Binance 特殊结算标记和确实查完的区间。升级后继续展示已有归整行，原始历史随实际查询逐步补入。

**页面**：原油与海力士详情页在交易所对比表下方加“多空价差资金费”面板：区间累计年化与累计资金费读数、小时费率 / 累计资金费 / 累计年化三种曲线、覆盖说明、刷新按钮、计算口径与数据来源；时间范围与上方价差图共用。原油面板另有“当前预估”（按报价里两腿的当前资金费率，等数量 / 等名义两种口径）。

### M-2d 实施记录（与上文不同或补充的地方）

- **代码**：`src/vendor/settled-funding.mjs`（附 `.d.mts`）复制上面各文件的读取、配对、校验与区间分析，服务与页面共用，与原文件的差别写在文件头；`src/monitor/funding.ts` 是两个市场共用的采集、续读、写库与快照；`oil.ts`、`hynix.ts` 各加第三个循环。
- **与工作台的差别**：工作台把结算写成归档 JSON 并带元数据快照，这里只存行（`monitor.sqlite`）；工作台每次请求都按需读，这里后台每 5 分钟读、页面只读服务；工作台的 `analyzeFundingWindow` 与 `retainFundingRows` 没复制（页面直接用区间分析，保留由写库时按 400 天裁剪）。
- **启动**：库里的结算读回时按同一规则校验，读不回（缺轮次记录或校验不过）时记一行日志，下一轮成功后整表重写。
- **页面**：每 5 分钟读一次接口（超时 30 秒）；首轮还在进行（503 `not_ready`）时显示“正在载入”，首轮失败（503 `funding_unavailable`）显示服务给的原因；接口失败与校验失败的文字分开；刷新按钮只在请求进行中禁用；“全部”区间从首个结算起，超过 400 天保留期后从保留的最早结算起（不把裁掉的部分算成缺失）；原油“当前预估”的口径选择存浏览器本地（读写失败不影响显示）。
- **本地预览**：替身行情新增 Binance `fundingRate`（4 小时）与 Hyperliquid `fundingHistory`（每次最多 500 条）应答，可设某腿某时刻缺失或整体无应答；`scripts/dev-monitor.ts` 把海力士上市时间设为真实的 2026-07-10，打开后前 10 分钟能看到分段回补。
- **测试**：新增 `test/monitor-funding.test.ts`（8 个：配对规则、续读起点与合并、区间分析手算核对、采集 / 存储 / 快照 / 重启续读（原油每腿 1 个请求；海力士 3 段，空段 1 个、其余 3 + 2 个请求）、80 小时前的缺口只在每小时整轮补读、分段回补（空段照样前进、未完成标记）与 7 天缺口范围、失败处理（500 去重与恢复、429 冷却、写库失败后重写、读回失败整表重写）、接口 404 / 401 / 503 两种 / 200 与页面校验、区间起止）。
- **审查**：记录见 [docs/reviews/2026-11-14-monitor-m2d.md](reviews/2026-11-14-monitor-m2d.md)；首轮失败页面一直“载入中”、海力士整轮回补的请求权重随历史增长两条 P2 已修。

原油双腿图遇到 Binance `Special` 或非四小时常规结算时保留上次快照，交易所对比仍展示逐笔原始结算。接口每次返回全部归整行（海力士 400 天约 9600 行）。真实交易所未验证。

**本批没做**：对比表各交易所的结算历史（M-2d-3）、指标（M-2e）、四腿资金费对冲模拟、告警（M-3）。

**回滚**：`sudo bash install.sh --version v0.23.0`，不用改配置（没有新配置字段；新表旧版本不读）。

### M-2e：技术指标

对照：`lib/indicators.ts`（`8bc3bee`）、`app/spread-chart.tsx`（`4be9aa4`）的指标部分、`lib/anthropic-history.ts` 与 `lib/oil-chart-config.ts`（`35ebb94`）的指标窗口、`app/globals.css`（`77f3cf2`）的指标样式。工作台三个市场的走势图都有这三项，这一批一起补。

**做法：只改页面**，服务与接口不变。K 线本来就按所选范围多读 21 天（M-1、M-2a、M-2b 已留好），指标先在读到的全部 K 线上算，再按所选范围截取，所以“1 周”的第一根也有完整的 20 日窗口；“全部”读的是完整历史，开头 20 天没有布林带与 Z-score。

**指标**（同工作台）：

| 指标 | 窗口 | 规则 |
| --- | --- | --- |
| 7 日均线 | 7 个自然日的 K 线：原油、Anthropic 672 根 15 分钟，海力士 168 小时 | 含当前已收盘的一根 |
| 20 日布林带 | 20 个自然日：原油、Anthropic 1920 根，海力士 480 小时 | 中轨 = 窗口均值，上下轨 = 均值 ± 2 倍总体标准差 |
| 20 日 Z-score | 同布林带 | （当前值 − 中轨）÷ 标准差；标准差为 0 时留空 |

窗口必须连续：遇到缺口或无效值时两个窗口都从头累计，不足一个窗口时留空。切换溢价率 / 价差标签时按该标签的口径重新计算；价格标签不显示指标。

**页面**：价差走势图在标签下方加“技术指标”开关（7 日均线、布林带 · 20 日、Z-score · 20 日，默认全开）、最新读数（Z-score 带“高于 +2σ / 低于 −2σ / 位于 ±2σ 内 / 等待 N 根 / 窗口无波动”状态）；主图叠加布林带区域、上下轨、中轨与均线；Z-score 打开时图下方另有 Z-score 小图（±2σ 区域与参考线，与主图同步悬停）；最后是“指标怎么看”说明。开关按市场存在浏览器本地（`monitor:chart:<anthropic|oil|hynix>:v1`，Anthropic 各对比腿共用；读写失败时按默认全开）。

**同时修**（M-2b 登记的 P3）：海力士“历史行情存在 N 处缺口”与原油“缺少 N 根共同 15 分钟 K 线”改为只数所选范围内显示的 K 线，不再把范围之前多读的 21 天算进去。

### M-2e 实施记录（与上文不同或补充的地方）

- **代码**：`src/vendor/indicators.mjs`（附 `.d.mts`）复制 `calculateIndicators`，只去掉类型、改为接收任意带 `time` / `premium` / `spread` 的行；`web/src/MonitorChart.tsx` 照工作台加开关、读数、图层、Z-score 小图与说明；三个市场的图表配置多 `periods`、`bars`、`preferenceKey`；`monitor-history.ts` 新增 `rangeGaps`（范围内缺口数与缺少的根数）与 `savedToggles`。
- **与工作台的差别**：工作台把图表标签与开关一起存偏好，这里标签仍是页面状态（与资金费面板共用范围，不共用标签），只存开关；说明文字的“先使用完整历史计算”在 1 周 / 1 月下改为“连同所选范围之前多读的 21 天一起计算”（本服务按范围读），“全部”下写“使用完整历史计算，开头不足一个窗口的部分留空”；成交标记与成交面板不做。
- **测试**：新增 `test/monitor-indicators.test.ts`（6 个：手算均线 / 布林带 / Z-score 与零波动、缺口与无效值重置窗口、各市场窗口根数与 15 分钟序列遇小时步长重置、按范围加 21 天读与完整历史在范围内结果一致、缺口只数显示范围、开关读取的缺省与损坏处理）；`test/monitor-hynix.test.ts` 的提示用例改为按显示范围。
- **审查**：记录见 [docs/reviews/2026-11-14-monitor-m2e.md](reviews/2026-11-14-monitor-m2e.md)。

**本批没做**：成交标记（后随 A-5 / M14）、对比表各交易所的结算历史（M-2d-3）、告警（M-3）。

**回滚**：`sudo bash install.sh --version v0.24.0`，不用改配置（只改页面）。

### M-2d-3：对比表各交易所的结算历史

对照：`lib/exchange-funding-history.ts`（`1fdb6e8`）、`lib/exchange-funding-analysis.ts`（`8470785`）、`lib/exchange-funding-cex.ts`（`ee3942c`）、`lib/exchange-funding-service.ts`（`1fdb6e8`）、`app/exchange-funding-history.tsx`（`7896143`）、`app/globals.css`（`77f3cf2`）第 7–10 行。工作台在对比表里点某一家的年化，展开这一家两腿最近 60 天的实际结算；这一批照做。

页面展开某一家时每 5 分钟请求一次服务。执行端先读每个合约在 `monitor.sqlite` 的原始结算和已查区间，通过行情服务补齐最近 60 天的未查区间。遇到应到结算或历史缺口时只复查缺失的时段，失败时每条腿保留自己上次的记录、采集时间和覆盖范围。Binance 原油与 Hyperliquid 海力士直接复用双腿采集器已查的原始历史，两个进程重启后继续使用同一份记录。

两次确认的结算之间，面板沿用数据库里的原采集时间。可确定结算周期的合约在下次应结算 1 分钟后补尾段；缺少周期且最近三段实际间隔不一致时，每 5 分钟检查尚未查询的尾段。面板的过期提示按各腿应结算时间计算。60 天从已查询的最新终点倒推，采集时间取实际回包，翻页耗时不会挤掉窗口最早的记录。

**接口**：`GET /api/monitor/<oil|hynix>/exchanges/<交易所>/funding-history`，返回 `{exchange, monitorId, currency, fetchedAt, status, reason, left, right, rows}`：`left` / `right` 是两腿的合约、采集时间、错误与实际查询覆盖（`coverage`，读不到时为 `null`），`rows` 是两腿各自的结算（`time, leftRate, rightRate`，同一时刻只有一腿时另一腿为 `null`，不按时间桶配对）。未配置该市场、该市场不支持这家（Variational、海力士的 Lighter、原油的 Gate）时 404；两腿都读不到且没有上次结果时 503（`code: funding_history_unavailable`，`message` 是固定中文原因）。

**各交易所来源**（全部公开接口，不需要密钥）

| 交易所 | 接口 | 翻页 |
| --- | --- | --- |
| Binance | `/fapi/v1/fundingRate` | `startTime` 往后，每页 1000 |
| Bybit | `/v5/market/funding/history` | `endTime` 往前，每页 200 |
| OKX | `/api/v5/public/funding-rate-history`（取 `realizedRate`） | `after` 往前，每页 400 |
| Bitget | `/api/v2/mix/market/history-fund-rate` | `pageNo`，每页 100 |
| Hyperliquid | `info` 的 `fundingHistory` | `startTime` 往后，每页 500，最多 10 页 |
| Lighter | `/api/v1/fundings`（目录与对比表共用，费率是百分点并带付款方向） | 按 25 天一段 |
| Gate | `/api/v4/futures/usdt/funding_rate` | `to`（秒）往前，每页 100，最多 32 页 |

CEX 对比读取最多 32 页。共享的原油 Binance、海力士 Hyperliquid 采用上文双腿采集器的分页规则。

**超时、重试与失败**（L039、L093：“查无”必须排除读取不完整）：每个请求 10 秒超时、不重试，整次读取 60 秒截止，服务停止时立即中止。任何一页失败、页数到上限、某页不前进或超出所查范围，这条腿整条算失败，不声明覆盖；交易所返回空页才算“查过，没有结算”。一腿失败时保留这条腿上次的记录与覆盖（覆盖随 60 天窗口收缩），并在这条腿上标错误；两腿都失败时有上次结果就返回它（`status: snapshot`，原因“历史结算费率暂时更新失败，保留上次成功记录。”，15 秒后再试），没有就 503，这个失败同样保留 15 秒（页面每 30 秒重试，不会每次都重读 60 天）。Binance 与采集器共用 429/418 冷却。失败按原因去重记日志，恢复记一次。

**页面**：对比表的做空 / 做多年化变成按钮，点开在表下方显示这一家按该方向的结算历史（再点同一个按钮或点“收起”关闭，焦点回到原按钮）：快捷区间（最近 7 / 30 / 60 天）与自定义开始、结束（UTC，含开始不含结束，最长 60 天）、每条腿的原始费率累计、本方向收付累计与结算次数、覆盖说明（已查询 / 部分覆盖 / 未知）、结算明细表（每页 200 条，翻页）。

### M-2d-3 实施记录（与上文不同或补充的地方）

- **代码**：`src/vendor/exchange-funding-history.mjs`（附 `.d.mts`）复制上面各文件的解析、校验、翻页、合并与区间统计，页面与服务共用；`src/monitor/exchanges.ts` 加 `fundingHistory`（缓存、截止、失败快照与日志）；`src/http.ts` 加接口；`web/src/MonitorFundingHistory.tsx` 是面板，`web/src/MonitorExchanges.tsx` 把年化改成按钮。
- **与工作台的差别**：不接 Variational（没有 `availability` 字段）、Aster 与 Bitget USDC；时间按 UTC 显示与输入（工作台是北京时间）；合并逻辑抽成 `mergeFundingHistory`；Lighter 目录由读取器注入（与对比表共用 60 秒缓存）；Bitget 的 `productType` 固定 `USDT-FUTURES`；没有进度回调。页面首次读取可能要十几秒（海力士小时结算回补 60 天要翻十几页），所以客户端等 75 秒，没数据且出错时每 30 秒重试。
- **本地预览**：替身行情为 Binance（海力士）、Bybit、OKX、Bitget、Gate、Lighter、Hyperliquid（原油）加历史结算接口，按各所周期（Hyperliquid、Lighter 1 小时，Binance 4 小时，其余 8 小时）生成，费率按交易所与合约各自一条曲线，可按 `交易所:合约` 设为失败（`historyDown`）。
- **测试**：新增 `test/monitor-funding-history.test.ts`（11 个：整理超过 200 条不截断与上限 / 冲突 / 非法值、各所解析与信封（OKX 实际费率、Binance Special、Lighter 方向、秒级时间）、快照校验与页面只认本服务支持的交易所、区间统计（UTC 输入、含头不含尾、覆盖说明）、两腿合并（一腿失败保留、窗口收缩、增量起点）、翻页（空历史、超大页、不前进、页数上限、单页失败）、替身上各交易所两腿 60 天、5 分钟缓存与并发去重与增量、一腿 / 两腿失败与快照与恢复日志、停止中止与 Binance 冷却、接口 401 / 404 / 503 / 200）。整次读取 60 秒截止与停止走同一个中止信号，测试只覆盖停止，没有实际等 60 秒。
- **审查**：记录见 [docs/reviews/2026-11-14-monitor-m2d3.md](reviews/2026-11-14-monitor-m2d3.md)。

**本批没做**：Variational、四腿资金费对冲模拟、告警（M-3）。真实交易所未验证（本机访问 Binance 返回 451）。

**回滚**：`sudo bash install.sh --version v0.26.0`，不用改配置（没有新配置字段、没有新表）。

### M-2f：金油比（v0.74.0）

对照（工作台 `modules/monitor`，只读）：`lib/gold-oil.ts`、`lib/gold-oil-service.ts`（`61eaae1`），`app/gold-oil-panel.tsx`、`lib/monitor-alerts.ts`（`584ebc8`），`app/gold-oil-svg-chart.tsx`、`server/gold-oil/alerts.mjs`、`lib/gold-oil-analysis.ts`（`8470785`）。风险 R2：只读公开行情，新增一张表和一个配置键，告警复用 M-3a 的出站队列。

**范围**：行情监控新增「金油比」标签。Binance `XAUUSDT` 与 `CLUSDT`（WTI）、`BZUSDT`（布伦特）三个永续合约的标记价，页面可在 CL / BZ 之间切换；采集、存储、两个读取接口、页面、阈值告警，从工作台导入时自动补上。

**口径**：

- 金油比 = XAU 标记价 ÷ 油标记价，单位「桶/盎司」；黄金「USDT/盎司」，油价「USDT/桶」。
- 报价：三腿 `premiumIndex` 标记价（优先用共享的 `binanceMarks` 一次读回，失败再逐个读）。任意两腿的源时间相差超过 15 秒时整轮不采用，保留上次报价并写明原因；源时间早于 75 秒前或超前 5 秒以上的拒收（与告警端的容差一致，工作台为 1 秒）。报价时刻取三腿中最早的一个。
- 合约：三个合约各一条，`TRADING`，`contractType` 为 `PERPETUAL` 或 `TRADIFI_PERPETUAL`（Binance 把 XAU 等 RWA 合约标为后者，同原油 O7），USDT 计价与保证金；不符时不采集并保留已存数据。
- 刷新：报价每 30 秒，K 线每 60 秒检查；超过 75 秒没有新报价，页面显示为快照，告警暂停判断。
- 时间范围：1 天 / 1 周（默认）/ 1 月 / 全部；K 线 15 分钟标记价收盘（`markPriceKlines`，只取已收盘的）。

**采集与存储**（`src/monitor/goldoil-market.ts` 纯解析、`src/monitor/goldoil.ts` 采集器）：

- 历史起点 = 三个合约 `onboardDate` 中较晚者，向上取整到 15 分钟；与保留期（400 天）取较晚者。每轮从上次写到的位置往后补，每段最多 14 天（同原油 `OIL_CANDLE_WINDOW_MS`），三腿各自分页后按时刻合并：`limit` 取区间内的根数（最多 1500），一页即可读完一段；满页时从最后一根往后续读，超过 3 页仍未读完按读取不完整报错。报价与 K 线两轮同时读合约目录时合并为一次请求。
- 表 `goldoil_candles(time, xau, wti, brent)`，缺腿存 NULL；数据与覆盖状态在同一事务写入。只有黄金且至少一条油腿的时段进图，缺口保留、画图时断开，不插值。
- 报价与 K 线的检查点存 `monitor_state`（`goldoil.quote`、`goldoil.candles`）；重启后先作为快照读回，下一轮成功后恢复实时。
- 公开行情进程（R3 拆分后）新增 `monitor.goldoil.quote|listing|candles` 三个读取；执行服务经 `remote-monitor` 调用，与原油共用 Binance 冷却。

**接口**：`GET /api/monitor/goldoil/quote`、`GET /api/monitor/goldoil/candles?days=N`（同原油：未配置 404、首轮前 503、关闭监控 423、带 `known` 时走块编码）；告警 `GET|POST /api/monitor/goldoil/alerts`、`POST …/alerts/test`；开关 `POST /api/monitor/goldoil/control`。只读令牌与 MCP 同原油：只放行 `/api/monitor/goldoil/alerts`，MCP `monitor` 工具的市场改为 `oil|goldoil|hynix`。

**配置**：`monitor.goldoil`，不带设置（写 `{}`）。设置页「从工作台导入」在启用行情监控时自动补上（说明文字与 ImportPanel 的市场名称同步）。

**告警**：`AlertMarket` 增加 `goldoil`，两个指标 `clRatio`（金油比 XAU / CL）、`bzRatio`（金油比 XAU / BZ），阈值须大于 0 且不超过 1e6，最多 50 档，默认冷却 30 分钟、回差 0.5，批量生成默认 50–80、步长 5；只判 75 秒内的实时报价，比值由各腿重新计算。飞书文案以「【金油比阈值告警】」开头，报价行列出黄金、WTI、布伦特与两个比值及报价时刻。工作台的金油比告警档位不导入（M-3b 只导原油与海力士），需在页面上重新设置。

**页面**（`web/src/MonitorGoldOil.tsx`、`web/src/monitor-goldoil.ts`）：CL / BZ 切换；四个读数（金油比、黄金、所选油价、区间变化）；「金油比」与「标记价格」两个视图（价格视图上下两张图共用悬停）；均值参考线；区间速览表；如何计算；数据来源。不用内联样式，样式在 `monitor.css` 的 `goldoil-*`。

**后置**（本批不做，只登记）：Bybit 变体、资金费面板与历史多空资金费、月度金油比、15 分钟明细表、交易所对比、技术指标、成交标记。交易所对比、资金费、技术指标、成交标记与关联交易排进 M-2g（见下节）。

**回滚**：`sudo bash install.sh --version v0.73.0`。v0.73.0 的 `parseMonitorConfig` 拒绝未知键（报「monitor 无效：不支持的字段：goldoil」），回退前须先从 `config.json` 删去 `monitor.goldoil`；只配了金油比时删去整个 `monitor`。`goldoil_candles` 表与 `monitor_state` 里的 `goldoil.*`、`control.goldoil`、`alerts.goldoil` 等记录留着无害，旧版本不读。

### M-2f 实施记录（与上文不同或补充的地方）

- **与工作台的差别**：工作台按所选油种各存一份历史；这里一张表同时存 WTI 与布伦特，页面切换不重新读取。缺口提示把所选油腿或黄金为空的时段也算作缺失。工作台只认 `PERPETUAL`，这里另收 `TRADIFI_PERPETUAL`（同原油 O7）。窗口读取总带 `windowDays` 与全量 `coverage`，与原油一致。工作台最近一轮采集出错即暂停告警；本服务只看报价是否在 75 秒内且为实时（与原油相同），某一轮失败但上次报价仍在 75 秒内时照常判断。
- **错误文案**：`goldOilError` 把两腿不同步、源时间过旧、合约不符、上架时间无效翻成中文，其余沿用 `oilError`。
- **测试**：新增 `test/monitor-goldoil.test.ts`（7 个：合约校验与上架起点、报价时间差与过期、K 线校验配对与缺口、采集器写入读回与重启快照、配置与接口及只读令牌 / MCP、告警判断与飞书文案、页面数据的统计缺口与断线）；更新导入、开关、状态键顺序相关的既有断言。
- **浏览器**：替身后端 `scripts/dev-monitor.ts`，headless Chromium 在 1280 与 390 宽度走 CL / BZ、两个视图、四个范围、添加并保存告警档位；无横向溢出、无 CSP 报错。390 宽度下范围按钮原先被挤成竖排，已改为标题区换行。
- **未实测**：Binance `XAUUSDT` 的合约类型与真实接口未在本机核对（本机访问 Binance 返回 451），登记在 [live-results.md](live-results.md)。

### M-2g：金油比补齐（对照原油、海力士详情）

2026-11-21 用户要求：行情监控里的金油要参考原油、海力士做。两件事：已启用行情监控的服务升级后看不到金油比标签；金油比详情缺原油、海力士详情已有的功能。分批做，每批单独发版。

| 小批 | 内容 | 风险 | 状态 |
| --- | --- | --- | --- |
| G-a | 配置了 `monitor.oil` 的服务自动带上金油比，不用改 `config.json` | R2 | 本批 |
| G-b | 金油比图加技术指标（7 日均线、20 日布林带、Z-score）；详情页右栏「关联交易」（同一交易所 XAU 与 CL / BZ 反向各一笔时配对，算开仓 / 当前金油比与组合盈亏） | R2 | 未开始 |
| G-c | 交易所实时对比：各所 XAU ÷ CL / BZ 与资金费年化（Binance、Bybit、OKX、Bitget、Hyperliquid xyz），含各所结算历史 | R2 | 未开始 |
| G-d | 多空资金费面板：Binance `XAUUSDT` 与 `CLUSDT` / `BZUSDT` 已结算资金费 | R2 | 未开始 |
| G-e | 成交标记与「套利成交」：资产账本的成交读取加 `XAU`（金油任务的油腿与原油任务共用 CL / BZ，归属规则先在 asset.md 写清） | R2 | 未开始 |

**G-a 范围**：

- **原因**：M-2f 只在 `config.json` 写了 `monitor.goldoil` 时启用。从工作台导入只在「启用行情监控」那一步补上缺的市场，已启用行情监控的服务升级到 v0.74.0 后不会自己加，行情监控里没有「金油比」标签；交易中心的金油页随 `oil` 执行账户自动出现，两边不一致。
- **做法**：`parseMonitorConfig` 在有 `oil`、没写 `goldoil` 时视同写了 `goldoil: {}`（金油比读的就是原油用的 Binance `CLUSDT` / `BZUSDT`，另加 `XAUUSDT`）。`config.json` 不改写。不想要的可在金油比标签的「运行监控」开关关掉（M-3c，保留数据，重启后仍关闭）。
- **从工作台导入**：已有 `oil` 时不再把 `goldoil` 写进 `config.json`，面板照常列出「金油比」；没有 `oil` 时仍随其他缺的市场一起补上。
- **影响面**：只改配置解析与导入计划；采集、接口、告警、开关沿用 M-2f。升级后首次启动从三个合约的共同上架时间回补金油比 K 线（每段 14 天，三腿各一页），之后每 30 秒读报价、每 60 秒读 K 线，与原油共用 Binance 冷却。只配了海力士、Anthropic 或合约价差的服务不变。
- **回滚**：`sudo bash install.sh --version v0.77.0`，不用改配置：旧版本不再隐含金油比，没写 `monitor.goldoil` 的服务回到没有金油比标签；已存的 `goldoil_candles` 与 `goldoil.*` 状态留着，再升级回来时接着用。回到 v0.74.0 之前的规则不变（见 M-2f 回滚）。
- **测试**：`test/monitor-goldoil.test.ts` 配置用例补「`oil` 隐含 `goldoil`、只配海力士不带」；`test/import-modules.test.ts` 只配原油时不写 `goldoil`、面板列出金油比。

### M-2h：海力士溢价改读 Binance（v0.123.0）

2026-11-29 用户要求：把海力士走势图的图线改成用 Binance 的价格，范围确认为“图线和实时报价都改”。

**原因**：平台的海力士双腿任务在 Binance 成交（`SKHYUSDT` 对 `SKHYNIXUSDT`），监控页的图线与读数却取自 Hyperliquid（`xyz:SKHY` / `xyz:SKHX`）。两所之间有持续的基差：2026-11-28 08:00 UTC 图上是 40.57%，同一时段 Binance 小时收盘折算约 42.4%，07:05 的出场成交加权溢价 42.596%，差的 2 个百分点几乎都在 ADR 一腿。图线、阈值告警与实际成交对不上。

**定级**：R2。只改公开行情的读取来源、监控库里一张历史表的内容与页面文案；不涉及下单、凭据、部署激活与库结构（`hynix_candles` 表结构不变）。

**范围**

| 项 | M-2h 之前 | M-2h |
| --- | --- | --- |
| 当前报价、四格读数、阈值告警（M-3a）、MCP `/api/monitor/hynix/quote` | Hyperliquid xyz dex `allMids` 中间价 | Binance `SKHYUSDT` / `SKHYNIXUSDT` 标记价（`/fapi/v1/premiumIndex`，行情服务里优先取共享采集的标记价） |
| 走势图小时线、近期观察、区间均值、技术指标 | Hyperliquid 1 小时 K 线收盘价，最多最近 5000 根 | Binance `/fapi/v1/klines` 1 小时成交价 K 线收盘价，从上市首个整点起全部可读 |
| 多交易所对比表的 Hyperliquid 行（M-2c） | 取采集器的主报价 | 采集器另读一份 Hyperliquid `allMids`，只放内存，只给这一行用 |
| 已结算资金费（M-2d） | Hyperliquid 小时资金费 | 不变 |

- 换算不变：正股 ÷ 10、价差、溢价率读取时按两腿价格算。
- K 线用成交价 K 线，不用标记价 K 线：图线要对得上成交；当前报价用标记价，同原油与金油比。
- `FIRST_FULL_HOUR`（2026-07-10 14:00 UTC）不变。Binance `SKHYUSDT` 的第一根小时线是 15:00，14:00 这一小时成为固定缺口，由每小时一次的缺口补读轮转处理，不影响其余小时。

**代码**

- `src/vendor/hynix-market.mjs`：`SOURCE` 改为 `Binance`；新增 `parseHynixBinanceQuote`（合约名、两腿源时间距本机时刻 −120 秒 / +60 秒以内、两腿相差不超过 15 秒、标记价为正；`fetchedAt` 取较早一腿的源时间）、`hynixKlinePage`（一页 K 线：范围内递增的整点、每根恰好一小时、收盘价为正）、`pairHynixKlines`（两腿同一小时都有才收）。Hyperliquid 的报价解析保留并标 `source: 'Hyperliquid'`，另有 `validateHyperliquidHynixQuote`；Hyperliquid K 线请求保留给仍按旧操作读取的旧版执行端。
- `src/monitor/market-readers.ts`：`hynixBinanceQuote`、`hynixBinanceCandles`（每页 1500 根、每腿最多 8 页，范围不超过 401 天），都经过与原油共用的 Binance 冷却（429 冷却 60 秒、418 冷却 120 秒）。
- `src/market/monitor-data.ts`、`src/service/remote-monitor.ts`：新操作 `monitor.hynix.binance.quote`、`monitor.hynix.binance.candles`；旧操作 `monitor.hynix.quote`（对比行仍用）与 `monitor.hynix.candles` 保留。
- `src/monitor/hynix.ts`：主报价与小时线改读 Binance；每轮报价同时读 Hyperliquid 对比报价，两者各自失败、各自记日志；K 线轮次记录改存 `hynix.candles.binance`。
- `src/monitor/alerts.ts`、`src/service/monitor-config.ts`、`src/service/import-modules.ts`、`web/src/MonitorHynix.tsx`、`web/src/monitor-hynix.ts`：文案改为 Binance。

**采集规则（取代 M-2b 的表）**

| 项 | 间隔 | 单次请求超时 | 失败行为 |
| --- | --- | --- | --- |
| 报价 | 10 秒一轮：两腿标记价（共享采集有 6 秒内的标记价时不发请求，否则两个 `premiumIndex`），同时一个 Hyperliquid `allMids` 给对比行 | Binance 10 秒，Hyperliquid 5 秒 | 失败本轮作废，保留上次报价并记原因；Binance 冷却期间不发请求 |
| K 线 | 每分钟检查，整点收盘后两腿并发续读，带上一根核对。首次从上市首个整点（保留期 400 天以内）回补，约 3 页每腿 | 15 秒 | 任一腿读取失败，保留已存的 K 线与进度 |

- 报价时刻改为 Binance 标记价自带的源时间（原先是收到 `allMids` 的本机时刻），新鲜度与告警的 30 秒限制都按它算。
- 错误文案：429 / 418 记为“接口限流（HTTP nnn）”，451 记为“服务器所在地区被拒绝访问（HTTP 451）”。
- 保留 400 天不变，不再受 Hyperliquid 5000 根限制。

**已存历史的切换**

- 升级后第一次启动：库里有小时线、有旧轮次记录 `hynix.candles`、没有 `hynix.candles.binance` 时，记一行日志“海力士 K 线来源改为 Binance：已存的 N 小时 Hyperliquid 历史将由 Binance 小时线重新回补”，页面在回补完成前显示“尚未取得”。第一轮成功的 Binance 读取在同一个事务里整表重写 `hynix_candles` 并写下新轮次记录；读取失败时旧行原样留着，下一轮再试。
- 整表回补那一轮读到空结果时按失败处理（L093）：旧行不清、进度不推进，下一轮再读。
- 旧轮次记录 `hynix.candles` 不删不改。库里存着的上一次 Hyperliquid 报价（`hynix.quote`）读不回，启动时记一行“海力士上次报价无法读回，等待新报价”，约 10 秒后被新报价覆盖。

**版本不一致时**

- 执行端先升级、行情服务还是旧版：新操作回“未知公开行情操作”，海力士报价与 K 线显示读取失败并保留已有数据，行情服务升级后自动恢复。不回退到旧操作：旧操作给的是 Hyperliquid 价格，会把两个来源混进同一张表。
- 行情服务先升级、执行端还是旧版：旧操作照常应答，页面仍是 Hyperliquid 口径，直到执行端升级。

**回滚**：`sudo bash install.sh --version v0.122.0`，不用改配置，通常也不用动数据。旧版本启动时用旧轮次记录 `hynix.candles` 里的时刻校验全表：新版本只要写入过收盘晚于那个时刻的小时，旧版本就记“海力士 K 线历史无法读回，将重新回补”并从 Hyperliquid 整表重写（最近 5000 小时）。再升级回来同理：旧版本写入过晚于 `hynix.candles.binance` 里时刻的小时，新版本读回失败后由 Binance 整表重写。例外是另一版本没有写入过更晚的小时（同一个整点内升级又回滚，或跨整点后的读取一直失败）：校验通过，表里留着另一来源的历史，之后只有最近的小时被新来源覆盖。遇到这种情况，停服务后清空 `hynix_candles` 并删掉 `monitor_state` 里 `hynix.candles` 与 `hynix.candles.binance` 两行，再启动即从头回补。

**测试**：`test/monitor-hynix.test.ts` 改为 Binance 口径并新增五个用例（Binance 主报价的解析与拒收、Binance 小时线分页校验与配对、来源切换时整表重写且旧轮次记录保留、整表回补读到空结果时不清旧行、行情服务两个新操作的分发与范围校验）；`test/monitor-shared-reads.test.ts` 新增一个（共享采集的两腿标记价可用时不读 `premiumIndex`，缺一腿或过期时照旧读取）；采集用例核对小时线是 Binance 收盘价、Hyperliquid 只读对比报价不读 K 线；失败用例补 Binance 冷却一分钟内不再请求、对比报价不受冷却影响。`test/monitor-alerts.test.ts` 告警文案；`test/monitor-fake.ts` 的 Binance 替身补 `SKHYUSDT` / `SKHYNIXUSDT` 1 小时 K 线，可按腿或整体失败、可指定缺失小时。

**验证**：替身行情下的类型检查、页面构建与浏览器核对（1280 / 390）；测试在分支 CI 上跑。真实 Binance 只核对过公开接口：`/fapi/v1/klines` 两个合约的 1 小时线可读、`SKHYUSDT` 首根在 2026-07-10 15:00 UTC；2026-11-28（周六）17:50 UTC 两个合约 `premiumIndex` 的 `time` 与本机时钟相差不到 2 秒，周末标记价照常刷新，报价不会因源时间过旧被拒收。真实服务升级后的整表回补尚未在线上核对。

**告警阈值**：已保存的海力士溢价阈值是按 Hyperliquid 读数设的，Binance 读数高约 2 个百分点，升级后接近阈值的档位可能立即触发一次。发布时线上没有启用的海力士告警档位。

## M14：成交标记与关联交易（随资产账本 A-5）

工作台的 M14 靠 iframe 桥接向宿主（工作台外壳）要资产账本的持仓与成交。本服务自带资产账本，所以改成直接读本服务的接口：
`GET /api/asset/fills?market=oil|hynix` 和 `GET /api/asset/positions`。服务端读取与 `fill_cache` 表见 [asset.md](asset.md) 的 A-5 节。
Anthropic 详情的成交标记不做（A-5 范围外，登记在 asset.md）；关联交易随 v0.57.0 补上逐腿持仓（见下文「详情页右侧栏」）。

**对照**（工作台提交 `7745181`）：

- 成交标记：`modules/monitor/app/spread-chart.tsx` 的 TradeMark / TradePanel，规则来自以下文件（改写成 TypeScript 放在 `web/src/monitor-trades.ts`）：
  - `modules/oil/trades.mjs`、`trade-decimal.mjs`、`trade-markers.mjs`；
  - `lib/trade-summary.ts`、`lib/hynix-trades.ts`、`lib/oil-chart-config.ts`；
  - 宿主 `src/hub-fills.ts` 的 fillItems。
- 关联交易：`app/related-positions.tsx` 与 `cycle-evidence.tsx`，规则来自 `lib/related-pairs.ts` 和宿主 `src/hub-positions.ts`，改写后放在 `web/src/monitor-related.ts`。
- 样式：`app/globals.css` 第 32、395–404、406–424、431–447 行，复制到 `web/src/monitor.css` 末尾。

**页面**：

- 原油、海力士详情的价格图（价差、溢价率、美元价差模式，价格对比模式不画）按成交所在的 K 线画 ▲入场 / ▼出场 / ◆调仓 / ●成交：
  - 原油按 15 分钟 K 线，用绝对价差；海力士按小时 K 线，用溢价率；海力士的美元价差模式用 usd 值。
  - 坐标轴与时间范围会放宽，把标记包进去。
- 图下是「套利成交」面板：同日连续分批的入场 / 出场汇总、其余事件列表、点选后的逐笔明细。
- 详情页右侧栏是「关联交易」面板（工作台的 `related-positions.tsx` panel 版式，位置见下文「详情页右侧栏」）：
  - 同一交易所两腿各一笔且方向相反时，显示开仓 / 当前 / 平仓价差、价差变化与组合盈亏（未实现 + 本轮 cycle 已实现、手续费、资金费、净额）；
  - 其下逐笔持仓与本轮 cycle 依据；
  - 底部链接到 `#/positions`。
- 当前价差取自同页「多交易所对比」各交易所的读数（原油取价差，海力士取溢价率），与工作台宿主的 oilSpreads / hynixSpreads 相同。
  为此 `ExchangeComparison` 加了 `onSpreads`，照工作台 `exchange-comparison.tsx` 的同名回调。

**读取节奏**：

- 成交：读取成功且有范围在读（pending）时每 5 秒跟读一次，连续最多 36 次后回到每 5 分钟；读取失败或不再 pending 立即回到每 5 分钟；每次例行读取重新计数。计数规则同工作台 `createFillsPoller`（FILLS_FOLLOW_UP_MS / FILLS_MAX_FOLLOW_UPS / FILLS_REFRESH_MS），写成纯函数 `followUpStep`；例行周期从最后一次读取起算（工作台从启动起固定每 5 分钟，与跟读并行）。
- 某范围回应 `FILLS_PERMISSION`（连接不是只读 Key，资产账本已停读并清缓存）时，成交面板状态行不计入「部分账户失败」，改显示「该连接不是只读 Key，成交已停止读取，请在资产页更换为只读 Key」（`FILLS_PERMISSION_TEXT`）。
- 持仓：每 60 秒读一次；cycle 在读或读取失败时每 25 秒一次（工作台 POSITIONS_FOLLOW_UP_MS）。
- 两者失败时都保留上次数据并注明。服务没有资产账本（404）时：
  - 成交面板只显示一行说明，图上不画标记；
  - 关联交易显示「本服务没有配置资产账本」。

**与工作台的差别**：

- 只有本服务一个来源，来源名固定为「资产账本」，所以「（来源 n）」区分不会出现。
  数据来自本服务自己的接口，不再逐字段校验来源格式（工作台校验 iframe 消息）。
- Anthropic 详情按交易所列出逐腿持仓。v0.62.1 起资产账本可读取 Hyperliquid 的 `xyz:ANT`、`io:ANTH`。执行归属和跨所组合盈亏见 [asset.md](asset.md) 的范围记录。
- 工作台的前台失活停止跟读改由 `use-live-resource.ts` 的暂停（页面隐藏）处理。
- 已知口径（与工作台一致，不改）：`relatedSpreadPairs` 只按「来源 | 交易所」分组，不分账户。同一交易所两个账户各持一腿、方向相反时，也会被当成一对算价差与组合盈亏。

**详情页右侧栏**（v0.57.0）：

- A-5 时关联交易放在图表下方（M-1 起本服务去掉了工作台的 `.monitor-detail` 两栏）。v0.57.0 照工作台 `monitor-hub.tsx` 恢复两栏：Anthropic、原油、海力士详情的主栏是原来的整页，右栏是关联交易；合约价差页不变（工作台也是整宽）。
- 版式组件是 `MonitorRelated.tsx` 的 `DetailLayout`，三个面板各自包一层；原油、海力士右栏的当前价差仍取同页对比表的读数。
- Anthropic 的关联交易：`RELATED_SYMBOLS.anthropic` 同工作台（`ANTHROPIC`、`IOANTH`、`XYZANT`），只列逐腿持仓与本轮 cycle，不配对（`pairedMarket`）；有持仓时注明 ANT 组合不合计的原因（见上文「与工作台的差别」）。
- 工作台侧栏里的告警摘要（`monitor-detail-side.tsx`）本服务没有，告警设置仍在主栏。
- 样式在 `web/src/monitor.css` 末尾，文件里注明了出处与行号：
  - 右栏取工作台现行的 312px（`c84ba27`；`7745181` 时是 clamp(380px, 32vw, 480px)）。本服务还有 212px 的左侧导航，宽右栏会让主栏更窄。
  - 工作台在视口 1100px 处转单栏，两栏时主栏最窄约 665px；本服务改在视口 1239px 及以下转单栏（主栏不足约 660px），单栏时关联交易排在整页之后。
  - 视口 1240–1399px（主栏 660–820px）时，概览改两列、Anthropic 工具栏换行，规则取自工作台 1100px / 700px 断点。
  - 海力士对比表（`table-layout:fixed`，六列）主栏不足约 730px 时会裁掉最后一列的资金费按钮（改版前视口 800–950px 就有）。781px 以上给表格最小宽度 740px，对比框在自身内横向滚动。
- 验证：替身后端（`scripts/dev-monitor.ts`，持仓接口在浏览器里拦截换成假数据：Binance 的 CL / BZ 一对与 ANTHROPICUSDT 一笔），无头浏览器 800、1239、1240、1280、1400、1600、1920 与 390 宽度看了三个详情页：两栏与单栏的切换点正确，右栏显示配对、组合盈亏、逐腿持仓与 cycle，Anthropic 显示注明与逐腿持仓；页面无横向溢出、无页面错误，主栏内没有被裁的内容（海力士对比表在框内滚动）。未与运行中的工作台并排截图。

**测试**：

- `test/monitor-trades.test.ts`：照工作台 oil-trade-markers.test.mjs，加海力士小时 K 线、分批汇总、本服务响应摊平。
- `test/monitor-related.test.ts`：持仓挑选与 90 秒旧值、同所配对、海力士溢价率、未配对原因、cycle 合计与 loading；Anthropic 三个合约的匹配与不配对。

## M-3：告警与飞书（分批）

工作台的 M09–M12 分四小批接入，顺序与风险：

| 小批 | 内容 | 风险 | 状态 |
| --- | --- | --- | --- |
| M-3a | 原油（价差、布伦特、WTI）与海力士（ADR 溢价率）阈值告警，经本服务已有的飞书出站队列发送；页面告警面板；测试消息 | R3 | 完成（v0.29.0） |
| M-3b | 从工作台导入告警规则与行情监控的飞书机器人（设置页「从工作台导入」与 `--monitor-alerts`） | R3 | 完成（v0.30.0） |
| M-3c | 各市场的监控开关（停采集、停告警，保留数据） | R2 | 完成（v0.31.0） |
| M-3d | Variational 会话 token 与 Var 腿（对比表里原是“未接入”），分两小批：M-3d-1 公开行情、预测资金费、页面保存 token 与认证标记价；M-3d-2 从工作台导入 token | R3 | M-3d-1 完成（v0.33.0），M-3d-2 完成（v0.34.0） |

## M-3a：原油与海力士阈值告警

对照工作台：`modules/monitor/server/oil/config.mjs`、`server/oil/monitor.mjs`（原油）、`server/alert-engine.mjs`、`server/alert-service.mjs`、`server/feishu.mjs`（海力士）、`app/alert-settings.tsx`、`lib/monitor-alerts.ts`、`lib/alert-grid.ts`（页面），工作台提交 `31242e0`。

**规则**（两个市场共用一套，同工作台原油的做法；工作台海力士的规则在 M-3b 导入时换算成这一套）：

- 一档 = 名称、指标、方向（向上 ≥、向下 ≤、双向穿越）、阈值、冷却（分钟）、回差、开关；另有市场级的总开关。
- 原油指标：价差（布伦特 − WTI，USDT/桶，可为负）、布伦特价格、WTI 价格（须大于 0）；最多 50 档，名称 60 字，冷却 0–10080 分钟，回差 0–100 万。默认三档“价差 3 / 4 / 5 USDT”向上、冷却 30 分钟、回差 0.1，总开关关闭。
- 海力士指标：ADR 溢价率（%，−100 至 10000）；最多 20 档，名称 40 字，冷却 0–1440 分钟，回差 0–100 个百分点。默认没有档位，总开关关闭。
- 同一指标、方向、阈值不能重复；编号、名称（不含换行）、数值都在服务端校验。
- 判定：满足阈值时一次越线只提醒一次；越线后须先离开阈值超过回差才算结束，再次越线且距上次提醒超过冷却才再提醒。双向穿越每侧各算各的越线、共用冷却；保存后每侧都按“已提醒过”起算，不会因为当前已在某一侧而立即提醒。数值比较带浮点容差（同工作台）。
- 改档：指标、方向、阈值、回差、开关都没变的档保留越线状态，其余从头算。总开关关闭或没有机器人时照样跟踪越线，但不发送（打开后若仍在越线中且未提醒过，下一轮发送）。

**取数**：每 10 秒读一次采集器的最新报价，只用实时报价：状态 `live`，原油报价时刻在 90 秒内、海力士获取时刻在 30 秒内（同工作台），也不能超前 5 秒以上。原油采集器的报价超过 35 秒没更新就已标为快照（`QUOTE_STALE_MS`），所以原油实际按 35 秒停判，90 秒只是兜底。报价过期或无效时本轮不判断，面板显示原因。原油用 Binance 标记价，价差按十进制相减（同页面）。

**发送：写进飞书出站队列**（`notify.sqlite`，ASTER 告警用的同一个队列与机器人 `secrets.json` 的 `feishu`）。触发的档合成一条消息入队，入队成功就记为“已提醒”（开始算冷却），之后由队列负责送达：失败按 5 秒起翻倍、最长 5 分钟退避重试，消息保留 7 天；队列每次最多把 10 条消息合成一帖。与工作台的区别：工作台发送失败时不记为已提醒，60 秒后若仍满足条件再发；这里入队后一定会重试到送达，所以飞书长时间不可用时，恢复后会收到迟到的提醒，消息里带报价时刻。入队失败（`notify.sqlite` 写不进）时不记为已提醒，60 秒后再试；越线在此期间结束则不再补发，提示随之清除。

**消息**：

```
【原油阈值告警】价差 4（向上穿越）：价差 4.0123 ≥ 4 USDT/桶；…
布伦特 66.1234 · WTI 62.1111 · 价差 4.0123 USDT/桶（Binance BZUSDT / CLUSDT 标记价，报价时刻 2026-11-14T08:00:00.000Z）
```

海力士同样两行：第一行各档的溢价率与阈值，第二行 ADR、正股 ÷ 10、每份价差与获取时刻（Hyperliquid xyz:SKHY / xyz:SKHX）。队列每条消息只保留 1500 字：同一轮触发的档太多时，第一行放不下的档合成“另有 N 档”，报价行始终完整；面板记录里保留全部档位。

**测试消息**：面板“发送测试消息”直接发一帖到同一个机器人（不经队列，10 秒超时），立刻显示成功或失败原因；两个市场合计每分钟最多一次。没有机器人时提示到 `secrets.json` 填写 `feishu`（M-3b 起优先用 `feishuMonitor`，可从工作台导入）。

**存储**：`monitor.sqlite` 已有的 `monitor_state` 表，键 `alerts.oil`、`alerts.hynix`，值是 `{version, revision, config, states, events}`（`events` 最近 100 条：触发时刻、各档数值与阈值、队列消息编号；测试消息记成功或失败）。**不加表、不改表**。写库失败时暂停判断和新提醒（内存里已有的“已提醒”保留，不会因此重复提醒），面板显示原因，日志每次故障只记一次；之后每轮先重试写入，写成功即恢复。故障期间开始又结束的越线不补报。

**重启时是“至少一次”**：入队（`notify.sqlite`）与记为已提醒（`monitor.sqlite`）是两个库，不在一个事务里。入队后、写库前进程退出，或写库一直失败期间重启，重启后同一次越线会再提醒一次；不会漏报。

**已保存的值读不出来**（文件损坏，或回滚后遇到新版本写的格式）：按默认配置（总开关关闭）启动，面板提示；后台检查和测试消息都不写库，原值留在文件里，直到页面保存一次才覆盖。

**接口**（写操作同其它页面写操作，须带页面请求标记）：

- `GET /api/monitor/<oil|hynix>/alerts`：`revision`、`config`、机器人是否已配置、最近检查与最近有效报价时刻、当前数值、原因、最近 100 条记录（告警的送达状态从队列读：已排队 / 已发送 / 重试中（带原因）/ 已超出保留期）。
- `POST /api/monitor/<oil|hynix>/alerts`：`{revision, config}`，版本不符 409（`stale_revision`），校验失败 400，写库失败 503；返回同上。
- `POST /api/monitor/<oil|hynix>/alerts/test`：`{}`；一分钟内再发 429，没有机器人 400，发送失败 503（带飞书返回的错误码）。
- 未配置该市场时 404，没有配置行情监控时 404。

**页面**：原油、海力士详情页在“近期观察”上方加“飞书告警梯度”折叠面板，照工作台 `alert-settings.tsx`：冷却 / 回差说明、按范围批量生成档位、逐档编辑、总开关、保存 / 放弃修改并重载、发送测试消息、最近检查与服务器当前数值、最近发送记录。面板每 10 秒刷新，编辑中不覆盖草稿，保存会让之前发出的读取失效（L089）。时间按北京时间显示（同工作台）。

**影响面（R3）**：

- 飞书：新增的消息走 ASTER 告警同一个机器人与队列；告警多时与 ASTER 事件合帖发送。不改队列的重试、合帖与保留规则；`feishu.ts` 只追加两处：`notify` 返回入队的消息编号（未配置机器人时为 `null`），新增按编号读送达状态。
- 凭据：只读 `secrets.json` 已有的 `feishu`，不写、不在接口或日志里返回地址与签名密钥。
- 数据库：只用 `monitor.sqlite` 已有的键值表；不碰主库、执行器、划转、ADL、原油执行。
- 进程：多一个每 10 秒的同步检查（读内存报价、写一行 SQLite），不发网络请求；测试消息才发一次网络请求。

**回滚**：装回上一版（`sudo bash install.sh --version <上一版>`），不用改配置。旧版不读 `alerts.*` 键，留在库里无害；已入队未送达的告警消息旧版照样会发出（队列表结构不变）。

**超时与失败**：测试消息 10 秒超时、不重试；队列沿用原有规则。检查本身不发请求，异常记日志（按原因去重），下一轮继续。

## M-3b：从工作台导入告警档位与机器人

对照工作台：`modules/monitor/server/oil/config.mjs`（原油档位与旧百分比档的换算）、`server/alert-engine.mjs`（海力士 `alerts.json`）、`server/notification-store.mjs`（统一的行情告警机器人 `notifications.json`），工作台提交 `31242e0`。

**来源**（`<工作台数据目录>/modules/monitor/` 下三个文件，以该目录属主身份、不带环境变量的子进程读取；只读普通文件，符号链接不跟随，每个最多 1 MiB）：

- `oil/monitor.json`：档位格式与本服务相同，照搬。旧的百分比价差档（`spreadPercent`）照工作台读取时的做法改为同数值的绝对价差档、关闭，名称加「（原百分比）」；换算后与已有档条件相同的不导入。
- `hynix/alerts.json`：方向 above / below / both 对应 gte / lte / both；各档没有单独设置冷却与回差时带上面板统一的值；冷却由秒换算为分钟；方向与阈值都相同的后一档不导入（本服务不允许重复）。
- `notifications.json`：工作台行情监控唯一的飞书机器人。地址为空且有两个待选机器人（原油、海力士各一个）时说明“尚未在工作台选定”，不导入。

转换后按页面保存的同一套校验检查，不通过时该市场不导入并给出原因；文件缺失、不是 JSON、不是普通文件各给原因，不带文件内容。

**写入**：

- 档位不直接改 `alerts.<市场>`（运行中的服务每 10 秒会写回自己的值），而是由 `src/monitor/import-writer.ts` 以数据目录属主身份写入 `monitor.sqlite` 的待应用键 `alerts.<市场>.import`。行情监控启动时和每轮检查开始时应用：整体替换档位与总开关（版本加一，越线状态从头算：单向档导入时已在越线中会提醒一次，双向档按“已提醒过”起算），历史里记一条“已导入”；新值与删除待应用键在同一事务里，所以只应用一次。待应用的值无效，或写入超过 10 分钟仍未应用（配置改动失败、或当时该市场没在运行）时丢弃并记日志，不会在以后启用该市场时盖掉届时的档位；写库失败时面板显示原因，每轮重试。只给本服务配置里有的市场写档位，没有的市场标明原因、不写。
- 机器人写入 `secrets.json` 的新字段 `feishuMonitor`（格式同 `feishu`）。有它时行情告警发往这个机器人，入单独的出站队列 `notify-monitor.sqlite`（重试、合帖与保留规则同 `notify.sqlite`）；没有时仍发 `feishu`（同 M-3a）。之前入 `feishu` 队列的告警，送达状态仍从原队列读。ASTER 告警与定时摘要不变。
- 顺序：账本（若选了）→ 档位 → 配置与密钥。档位写入失败时配置不变、整次请求失败（已写入的账本保留）；只换档位（机器人相同或没有）时配置不变、不重启，行情监控 10 秒内换上新档位；机器人有变化时照常写配置、检查、重启，失败时恢复配置，已写入的档位保留并在消息里说明。

**入口**：

- 设置页「从工作台导入」：预览在行情监控下列出两个市场的档位数、启用数、总开关、说明与机器人；勾选「同时导入告警档位与机器人」（行情监控已启用且这次不改它时可勾；这次会启用行情监控或补上市场时，须同时勾选那一项，因为请求会带上 `monitor` 并重启服务）。工作台没有 Monitor 模块时显示“工作台没有 Monitor 模块”，不报错。页面请求新增 `monitorAlerts: true`，须和 `monitor: true` 一起发。
- 命令行：`sudo bash install.sh --import-workbench --monitor-alerts`（隐含 `--monitor`，安装脚本传入数据目录）。旧版本包报“不支持 --monitor-alerts”。

**页面**：告警面板说明用的是 `feishuMonitor` 还是 `feishu`；发送记录里导入显示为“已导入 · 从工作台导入 N 档（总开关开 / 关），替换了原有档位”。

**影响面（R3）**：

- 凭据：`secrets.json` 新增可选字段 `feishuMonitor`；地址与签名密钥不进接口、结果文件、日志与命令行输出（只有市场、档数与原因）。
- 数据库：`monitor.sqlite` 只多两个待应用键与一种历史记录；新增 `notify-monitor.sqlite`（只在有 `feishuMonitor` 或文件已存在时打开）。主库、执行器、划转、ADL、原油执行不变。
- 导入流程：`import-helper.ts` 与命令行在账本之后、配置之前多写一步档位；配对、原油、期权、资产账本的导入不变。
- 工作台的行情告警不受影响：导入后两边都会发，确认后在工作台关掉总开关。

**回滚**：先从 `secrets.json` 删掉 `feishuMonitor`（v0.29.x 按白名单读密钥，多出字段会拒绝启动），再 `sudo bash install.sh --version v0.29.2`。v0.29.x 忽略待应用键与“已导入”记录；发往 `feishuMonitor` 的那些发送记录，旧版会拿编号去 `notify.sqlite` 查，面板上的送达状态可能对不上（只影响显示）；`notify-monitor.sqlite` 留在数据目录，其中未送达的告警不再发送。在本版里只删掉 `feishuMonitor` 时，告警改回 `feishu`，`notify-monitor.sqlite` 里残留的消息 7 天后清除，7 天内再加回会补发。

**超时与失败**：读取子进程与写入子进程各 30 秒超时，不重试，失败给原因；应用失败每 10 秒随检查重试。

**本批没做**：状态页不显示 `notify-monitor.sqlite` 的队列状态；导入的档位在工作台运行期间不自动同步（再导一次即替换）。

## M-3c：监控开关

对照工作台 `modules/monitor/server/monitor-control.mjs`（M11）与 `app/monitor-hub.tsx` 的「运行监控」开关。

**开关**：每个配置了的市场（Anthropic、原油、海力士）一个开关，存在 `monitor.sqlite` 的 `monitor_state`（键 `control.<市场>`，值 `{ version: 1, enabled, revision }`），重启后保留；没有记录时按开启。`config.json` 的 `monitor` 仍决定有哪些市场，开关只决定已配置的市场是否运行。

- `POST /api/monitor/<市场>/control`，请求体 `{ enabled, revision }`（须带页面请求标记）。`revision` 是页面上次读到的版本号，不一致时 409 `control_conflict`；已经是目标状态时原样返回（丢失应答后的重试无害）；先写入再生效，写入失败 503 `control_unsaved`，开关不变。字段不对 400 `invalid_control`，未配置的市场 404。
- `GET /api/monitor/state` 多一项 `controls`（各市场 `{ market, enabled, revision, error }`），状态页的 `monitor` 也带同一份。
- 保存值无法读取时按开启运行，`error` 给出原因（页面显示）；在页面点一次开关会保存为关闭并覆盖坏记录，需要运行时再点一次开启。

**关闭后**：该市场的采集循环在当前一轮结束后不再进入下一轮（每秒检查一次是否重新开启）；服务启动时已关闭的市场不跑首轮。原油、海力士的自动告警检查跳过（不判断阈值、不发飞书）。该市场 `/api/monitor/<市场>/…` 下的所有接口（报价、K 线、资金费、多交易所对比与结算历史、告警读取与保存、测试消息）回 423 `monitor_disabled`，所以关闭期间也不会按需去交易所读对比数据。历史 K 线、资金费记录、告警档位与发送记录都保留；重新开启后采集从断点继续补齐（K 线按各采集器原有的回补规则）。关闭期间从工作台导入的告警档位照常在 10 秒内换上（只换档位，不判断阈值）。重新开启后，告警按最近一笔未过期的报价恢复判断（关闭较久时要等采集器取得新报价），各档位按关闭前保存的越线状态比较（关闭期间导入过档位则从头判断，同页面保存），关闭期间越过的档位可能立即告警一次（仍受冷却时间限制）。关闭的市场下不存在的路径也回 423（不区分 404）。

**页面**：市场标签行右侧「运行监控」开关（`role="switch"`，文字 已开启 / 已关闭 / 保存中… / 重试切换），只有一个市场时标签行只显示开关。关闭时面板换成提示“××监控已关闭，行情采集、自动告警已暂停。配置和历史数据已保留，可通过上方开关重新开启。”（Anthropic 没有自动告警，只写“行情采集已暂停”），告警设置随面板一起隐藏。切换成功后立即显示服务返回的开关；被其他页面改过（409）或结果未知（超时、断网）时重新读取状态并提示核对。旧服务不返回 `controls` 时页面不显示开关。另一页面关闭时，本页最长 60 秒（状态读取间隔）后才换成提示，期间面板读取显示 423 的原因。

**影响面**：只涉及行情监控的采集、告警与读取接口；不碰交易、划转与 `notify.sqlite`。

**回滚**：`sudo bash install.sh --version v0.30.0`，不用改配置。v0.30.0 不认识 `control.*` 记录，所有已配置的市场照常运行；记录留在 `monitor.sqlite`，再升级回来时恢复各开关。

**本批没做**：开关不进飞书定时摘要；不支持定时开关。

## M-3d：Variational 腿与会话 token

对照工作台 `modules/monitor`（提交 `8470785`）：`lib/variational-api.ts`（token 到期解析、固定只读接口、拒绝与拦截的区分）、`lib/variational-market.ts`（认证标记价与公开预测资金费的解析）、`lib/oil-dex.ts` 的 `parseVariationalOilQuote` 与 `createOilDexReader` 里的 Var 部分（公开行情与认证行情的取舍、token 轮换）、`server/variational-session.mjs`（token 文件与更新）、`server/variational-transport.mjs` 与 `server/variational-request.py`（经 Python 标准库发请求）、`app/variational-session.tsx`（表单）、`app/exchange-comparison.tsx` 的 Var 行。

### M-3d-1：公开行情、预测资金费与页面保存的 token

**用户可见的变化**：原油「交易所实时对比」里 Variational 不再是“未接入”。

- 不填 token 也有价格：公开接口 `omni-client-api…/metadata/stats` 的 BZ / CL 标记价（没有行情时间，标“采集时间”）；预测资金费来自公开接口 `omni.variational.io/api/funding/v2`（年化小数，按 `资金费周期 ÷ 一年秒数` 换成每期费率，下次结算时间来自接口）。两者都不带 token。
- 填了有效 token：价格改用认证接口 `/api/quotes/indicative`（`qty = 1` 的标记价，带源时间，两腿时间相差超过 15 秒作废）。认证失败（只有 HTTP 401 且 `x-omni-auth: r` 才算 token 被拒）时本行退回公开价格，表单显示“会话已失效”；被 Cloudflare 拦截或网络失败不算 token 失效，显示“认证行情暂不可用”，同样退回公开价格。
- Var 行的身份格下多一个「更新 Var token」按钮，展开表单（照工作台 `variational-session.tsx`）：状态（尚未配置 / 已配置 / 已过期 / 会话已失效 / 认证行情暂不可用）、token 声明的到期时间与最近保存时间（UTC，同本页）、密码框、保存、刷新配置。token 只在密码框里，不进页面状态与浏览器存储；保存成功后清空输入框。
- Var 的年化不能点开结算历史（工作台同样没有：公开接口没有可核实的历史实际结算费率），格内是纯文本，说明里写明原因。海力士没有 Var 行，不变。

**接口**（都在登录检查之后，原油监控关闭时同其它原油接口回 423）：

- `GET /api/monitor/oil/exchanges/variational`：同其它交易所的一行。
- `GET /api/monitor/oil/exchanges/variational/session`：`{ available, configured, revision, expiresAt, updatedAt, status, error }`，不含 token。
- `POST /api/monitor/oil/exchanges/variational/session`（须带页面请求标记；工作台是 PUT，本服务的写接口统一用 POST）：请求体只能是 `{ token, revision }`。`revision` 与当前不一致 409（`session_conflict`）；token 格式不对、已过期或 30 秒内到期 400；距上次验证不足 3 秒 429；先用新 token 读一次 `/api/me`，Variational 确认有效（应答里带未过期的 token）才保存，否则 400 / 502 并说明“原配置未修改”；写文件失败 503，原配置保留。保存后下一次读取（页面每 15 秒）即用新 token，不用重启。

**存放**：数据目录 `monitor-variational-session.json`（`{ version: 1, revision, token, updatedAt }`，服务账户 600，先写临时文件再改名）。启动时文件过大、权限不是 600、内容无效时不读它（日志说明，状态显示“尚未配置”并带原因），Var 行照常用公开价格；页面保存一次即覆盖。与工作台相同不加密（资产账本的 vr-token 加密存放在库里，防的是库文件单独外泄；这里是单独的 600 文件）。资产账本里保存的 vr-token 与这里互不相干，各存各的（同工作台）。

**请求**：`omni.variational.io` 的三个接口经 `python3 -I -B scripts/variational-request.py` 发出（照工作台：标准库 HTTP 客户端，token 只经标准输入传入，不跟随重定向，只回传状态、三个应答头与 2 MB 以内的正文，出错只给退出码），`metadata/stats` 走本服务原有的 Node 请求。每个请求 10 秒超时、不重试；结果 5 秒内各页面共用（同其它交易所），认证行情按 token 版本分开缓存；没人看页面时不发请求。本机没有 `python3` 时认证行情与预测资金费不可用（公开价格照常），原因显示在本行。

**token 轮换与在途读取**（L089）：读取开始时记下 token 版本，读完发现版本已变（页面刚保存了新 token）就丢掉这次结果重读，最多两次，之后用公开价格；旧版本的读取结果不会把新 token 标成“已失效”。

**日志**：token、Cookie 与应答正文不进日志、接口错误与页面；失败按原因去重记一次，恢复记一次（同其它交易所）。保存 token 记一行“已更新 Var token（版本 N，声明到期 …）”。

**影响面（R3）**：

- 凭据：新增页面写入的会话凭据文件；token 只发往 `omni.variational.io` 的 `/api/me` 与 `/api/quotes/indicative`（固定路径、固定请求体，传输脚本再核对一遍），公开接口不带 token。v0.82.0 起 Var / Lighter 模块也只读这个文件，用同一个 token 询价，询价请求体的白名单从「BZ、CL，数量 1」放宽为三种逐字段重建的合约写法与正的十进制数量，见 [varlighter.md](varlighter.md) 第 1 节《Var token 询价》。vr-token 是网页会话凭据，本服务只发只读请求。
- 新增 `python3` 子进程（资产账本的 Var 余额已在用同样的做法），一次读取通常四个（两腿认证标记价、两腿预测资金费），token 轮换重读时认证读取最多四轮（有上限），各 10 秒内结束。子进程只拿到 `PATH`（同资产账本），服务环境里的代理设置不用于 Var 请求。
- 读取接口、缓存与日志沿用 M-2c；不碰交易、划转、通知队列、`monitor.sqlite` 与配置格式。

**失败与回滚**：读取失败只影响 Var 这一行。回滚 `sudo bash install.sh --version v0.32.0`，不用改配置；旧版本不读 `monitor-variational-session.json`，Var 行回到“未接入”，文件留在数据目录（不再需要时手动删除）。

**本批不做（登记）**：从工作台导入 token（M-3d-2）；token 到期前的飞书提醒；Var 进原油价差主图与告警（工作台也只在对比表里用）。

**测试计划**：解析（公开行情、认证标记价、预测资金费的手算核对、过期与不同步）；token 文件（权限、坏文件、原子写、版本冲突、过期、3 秒限频、`/api/me` 不确认时不保存）；传输脚本（白名单外的路径与请求头被拒、token 不出现在输出与错误里、超时与中止）；读取器（无 token 走公开、认证成功、401 被拒退回公开并标“已失效”、拦截不标失效、轮换中途丢弃旧结果）；接口（登录、请求标记、409 / 400 / 429 / 423）；页面（表单状态、保存清空输入、Var 年化不可点）。

**实施记录（v0.33.0）**：

- 数据规则 `src/vendor/variational-market.mjs`（复制工作台 `lib/variational-market.ts` 与 `lib/variational-api.ts`，差别写在文件头）；`exchange-comparison.mjs` 的原油对比加入 Var，`exchange-funding-history.mjs` 把 Var 排除在结算历史外（`supportsFundingHistory`）。
- 传输 `src/monitor/variational-transport.ts` 与 `scripts/variational-request.py`（逐字复制工作台脚本，只改说明），`deploy/package.sh` 把脚本打进发布包。
- token 文件 `src/monitor/variational-session.ts`；读取器 `src/monitor/exchanges.ts` 的 `readVariational`（认证价与公开资金费并行，资金费失败只空出年化）；接口在 `src/http.ts`。
- 页面：`web/src/MonitorExchanges.tsx` 的 Var 行与 `web/src/MonitorVariationalSession.tsx` 表单，见 [frontend.md](frontend.md)《行情监控页：Var 行与 token 表单》。
- 测试 `test/monitor-variational.test.ts`（解析、token、认证请求、读取器含轮换、token 文件、传输与真实 `python3` 脚本的拒绝路径、接口、页面数据规则）；`scripts/dev-monitor.ts` 接上替身 Variational。
- 与计划的差别：无。

### M-3d-2：从工作台导入 Var token

**用户可见的变化**：设置页「从工作台导入」的预览多一行“Var token”：工作台有没有 token、它声明的到期时间（UTC）、本服务现有 token 的到期时间、能否导入及原因；行情监控一节多一个勾选项“同时导入 Var token”。命令行 `sudo bash install.sh --import-workbench --monitor-variational`（可与 `--monitor-alerts` 同用）。只导入 token 时不重启，行情监控下一次读取（页面每 15 秒）即用导入的 token；同时启用或补全行情监控时照常改配置并重启。

**来源**：工作台 `<工作台数据目录>/modules/monitor/variational-session.json`（`server/variational-session.mjs` 写入，`monitor-services.mjs` 传入的目录即 `modules/monitor`，与 M-3b 读的告警文件同一目录）。照 M-3b：由以该目录属主身份、空环境运行的子进程读取，只读普通文件（符号链接不跟随），另加工作台自己的两条拒读规则：超过 16 KiB、权限不是 600。内容须是 `{ version: 1, token }` 且 token 能解析出到期时间；已过期或 30 秒内到期不导入。不联网验证（导入时 Variational 可能拦截服务器；读取器下一次用它时自然会标出“会话已失效”）。

**取舍**（导入替换本服务现有 token 的规则）：本服务没有 token、现有 token 文件无效（不包括只在内存里被 Variational 拒绝的判定，写入方看不到）或已过期 → 导入；与工作台的是同一个 token → 跳过（“已是同一个 token”）；本服务的 token 有效且声明到期不早于工作台的 → 跳过（“本服务的 token 更新”，页面保存过新的就不被旧的盖掉）；否则导入并替换。预览按导入前读到的状态给出结论，只比较到期时间（token 本身只有写入子进程同时看到两边），到期相同时写“多半是同一个 token”；写入时由写入子进程按当时文件再判断一次，结果与提示以写入子进程的实际判断为准。

**写入**：token 经标准输入交给以数据目录属主身份、空环境运行的 `src/monitor/variational-import-writer.ts write`（同 M-3b 的 `import-writer.ts`），它复核 token、按上面的规则判断，写 `monitor-variational-session.json`（600，先写临时文件再改名，`revision` 取现有文件的版本 + 1）。现有文件是符号链接、不是普通文件或不归服务账户时拒绝写入；判断之后、改名之前文件被别人换过（页面刚保存）时放弃写入并提示重试。顺序：账本 → 档位 → token → 配置；token 写失败时前面已写的保留、配置不改。token 不进导入结果、日志与命令行输出，结果里只有到期时间与原因。

**运行中的服务换上 token**：`variational-session.ts` 原只在启动时读文件；改为每次取用 token（读取器）和读状态（页面）时比较文件的设备号、inode、修改时间与大小，变了就重读一次，内容有效且与内存中的不同才换上（无效或被删掉时保留内存中的，日志记一次）。换上的 token 版本号若不大于内存中的，取内存版本 + 1：读取器按版本号共享结果，不同 token 不能共用一个号（导入在文件被删后写的是 1）。页面保存前先重读一次，等 Variational 期间落地的导入被这次保存以更大的版本号盖过；保存记下的是自己写的文件（取自写入句柄），之后别人换上的文件照样会被重读。页面自己保存时不触发重读。导入只写 token 文件、不改配置时不重启服务。

**页面请求**：`POST /api/import` 新增 `monitorVariational: true`，须和 `monitor: true` 一起发（同 `monitorAlerts`）；本服务配置没有原油监控（`monitor.oil`）时跳过并说明。

**影响面（R3：凭据）**：root 导入助手与安装脚本多读一个工作台凭据文件并写本服务一个凭据文件，读写各在降权子进程里完成，token 只经管道在内存中传递；`variational-session.ts` 多了按文件变化重读。不碰交易、划转、`monitor.sqlite`、配置格式与读取器的请求。

**失败与回滚**：读不到或不合格时只跳过 Var token，其它所选内容照常导入。回滚 `sudo bash install.sh --version v0.33.0`：旧版本不认 `monitorVariational` 与 `--monitor-variational`，已导入的 token 文件格式不变，旧版本启动时照常读取。

**测试计划**：来源读取（缺失、权限不是 600、过大、符号链接、坏 JSON、过期）；取舍规则（无 token、同一个、本服务更新、本服务过期）；写入子进程（复核、拒写符号链接与他人文件、版本 + 1、600）；会话按文件变化重读（导入后换上、无效文件不换、页面保存不重读）；导入助手与命令行的接线、请求校验；`deploy/test-install.sh` 的参数检查；页面勾选与请求体。

**实施记录（v0.34.0）**：照上文实现。页面：导入面板行情监控一节下加 Var token 表（`#importVariationalTable`）与勾选项（`#importVariationalPick`），版式照同一面板的告警档位表，时间按 UTC 显示（与原因文字、对比表一致）；勾选 token 时请求体自动带上 `monitor: true`。独立审查（后端、页面两路）无 P0/P1，P2 与 P3 的处理见 `docs/reviews/2026-11-14-monitor-m3d2.md`。剩余已知限制：写入子进程的“改名前复核”与改名之间仍有微秒级窗口，没有跨进程锁；落在这个窗口里时，页面刚保存的 token 会被导入的盖掉（日志里有两次写入，重新保存即可）。

### M-3d-3：vr-ll-token 自动续期（v0.148.0）

**用户可见的变化**：

- 「更新 Var token」表单新增可选密码框「自动续期 vr-ll-token（可选，约 7 天有效）」，用于填写从 `omni.variational.io` 浏览器 Cookie 复制的长期续期凭证。
- 状态栏增加自动续期状态（未配置 / 已启用 / vr-ll-token 已失效 / 自动续期暂不可用）、最近续期时刻（UTC）与（当响应 `Set-Cookie` 给出 `Max-Age`/`Expires` 时）`vr-ll-token` 到期时间；留空提交会清除旧 `vr-ll-token` 并关闭自动续期。
- 已启用自动续期时显示「立即续期」按钮，可手动触发一次 `POST /api/monitor/oil/exchanges/variational/session/refresh`。
- 后台在 `vr-token` 到期前 120 秒或读取器报告 `rejected`（401 且 `x-omni-auth: r`）时自动调用 `POST /api/auth/refresh` 换发新 `vr-token` 并落盘；DEX 价差服务的每 15 秒推送只读 `monitor-variational-session.json` 中的 `token`（从不携带 `llToken`），因此原油对比与 DEX 价差询价同步跨过 1 小时过期期。

**接口**（与 M-3d-1 同在登录检查与 `x-pa-executor` 校验之后，原油监控关闭时回 423）：

- `POST /api/monitor/oil/exchanges/variational/session`：请求体扩展为 `{ token, revision, llToken? }`。`vr-ll-token` 按不透明字符串校验（16–4096 字符，拒收整段 Cookie 或 `vr-ll-token=` 前缀）；`/api/me` 校验通过后同时提取并校验以太坊地址（优先 `/api/me` 返回的 `address`，其次 `vr-token` JWT 载荷中的 `address` / `sub`），写入同一 600 文件。
- `POST /api/monitor/oil/exchanges/variational/session/refresh`：请求体只能是 `{ revision }`，用于手动触发一次续期（版本不符 409、未配置 `vr-ll-token` 400、3 秒限频 429、失效 400、拦截或暂不可用 502），返回当前 `VariationalSessionView` 加 `rotated`。

**传输与存放（R3）**：

- `src/monitor/variational-transport.ts` 与 `scripts/variational-request.py` 对等开放 `POST /api/auth/refresh`：仅该路径允许 `Origin: https://omni.variational.io`、可选 `Vr-Connected-Address` 与最多 16 KiB 固定白名单 Cookie（`vr-token`、`vr-ll-token`、`vr-ll-token-<小写地址>`、`vr-connected-address`），POST 请求体必须为空（Python 传 `data=b""` 保证 `Content-Length: 0`）；响应只透传名以 `vr-token=`、`vr-ll-token=` 或 `vr-ll-token-0x<40位>=` 开头的 `Set-Cookie`（最多 6 条）。原有 `/api/me`、`/api/quotes/indicative`、`/api/funding/v2` 白名单与请求头限制完全不变。
- `monitor-variational-session.json` 保持 `version: 1`，新增可选字段 `llToken`、`address`、`llUpdatedAt`、`llExpiresAt`、`lastRefreshedAt`；`src/redact-diagnostic.ts` 同时对诊断日志中的 `vr-ll-token` 与 `vr-ll-token-0x...` 打码；密钥不进视图响应、日志、报错文本、React 状态、浏览器存储或 DEX IPC 推送。
- 后台续期循环在 `src/service/monitor.ts` 注册进 `monitorLoops`，中止信号统一用 `anySignal`（L206），并在写盘前经同一串行队列与文件身份比对（`expect`）确保用户同时手动保存或删除文件（L089、L207）时不会覆盖或复活。

**失败路径与回滚**：

- 服务端处于 28 秒换发窗之外而 200 返回同一 `vr-token` 时不计错误，按剩余时间等到临近 28 秒窗再尝试（进入窗口后每 5 秒重试）；若携带已过期的旧 `vr-token` 被拒（401），自动退避为仅带 `vr-ll-token` 再试一次。
- Cloudflare 拦截（403 / `cf-mitigated: challenge` / HTML）或网络异常不标 `vr-ll-token` 失效，只记 `unavailable` 并退避（拦截固定停 5 分钟，一般失败按 30s→60s→120s→300s 退避）；非拦截 401 标为 `rejected` 后停止后台重试，等待页面重新保存。
- **回滚**：`sudo bash install.sh --version v0.147.0`，无需迁移数据或改配置；`v0.147.0` 的 `readVariationalSessionFile` 仅读取 `version`、`revision`、`token`、`updatedAt` 并忽略新增可选字段。

**本次不做（登记）**：

- 工作台导入（`import-monitor-variational.ts`）暂不接入 `vr-ll-token`；资产账本已自 v0.163.1 起直接复用本节的共享 Var 会话（见 [asset.md](asset.md)《Variational 复用共享会话》）。
- 真实线上 `omni.variational.io/api/auth/refresh` 的服务器连通性、1 小时 token 实际换发窗口与 `vr-ll-token` 滑动续期行为待实测，登记于 [live-results.md](live-results.md)。

**实施记录（v0.148.0）**：已按上述设计实现并完成本地类型检查、构建、定向单测（不含依赖 Linux `0o600` 的 Windows 平台权限断言）与替身后端浏览器 1280/390 验收，经三轮独立审查闭环，详情见 [2026-12-02-var-token-auto-refresh.md](reviews/2026-12-02-var-token-auto-refresh.md)。

## M-4：合约价差（永续全市场报价）

对照工作台 `modules/monitor/server/perpetual-service.mjs`、`modules/monitor/modules/perpetual/`（交易所适配、采集策略）与 `app/perpetual-panel.tsx`（工作台提交 `c84ba27`）。工作台的 M04 是其后 M05–M08（质量、机会、纸面、告警等）的数据源，这里只搬报价本身，其余留给 M-5。

### M-4a：采集器与接口

**Lighter 公共行情重订阅（2026-12-26，R2，回滚 v0.386.1）**

合约价差与跨所资金费共用的 Lighter 主网行情改走只读连接。原来首次定时退订仅等待 800 毫秒，可能打断慢首包。现在收到有效订阅快照 3 秒后才开始下一轮确认，心跳和空帧不能触发退订。每轮独立等待全量快照，超过 45 秒的等待在下次健康检查时触发重连，个别品种的增量更新不能延长等待。保留静默超时、退避重连和断线清退。报价健康记录可用的握手状态码和关闭码。涉及 `src/vendor/perpetual-exchanges.mjs` 和 `src/monitor/perpetual-feed.ts`，不改账户连接、交易、执行时效和配置。

**范围**：`config.json` 的 `monitor.perpetual: {}`（不带设置）启用。服务端采集器 `src/monitor/perpetual.ts` 移植 `createPerpetualService` 的核心：
- 每 5 分钟按交易所发现一次合约目录（失败 30 秒后重试，同一家的重试不叠加；失败只在首次记一行日志，恢复前不再重复，恢复时记一行）。目录签名变化时（合约身份、乘数、频道）换一代订阅：旧一代的连接与重连计时一起作废，身份变了的旧报价剔除；只有下架、费率、分类字段变化时不重订阅，只更新报价上的元数据。
- 每份订阅计划一条 WebSocket：20 秒连接超时，断线指数退避重连（5 秒起、最长 60 秒，加抖动），心跳，看门狗（45 秒没有消息或只有心跳就重连），同一主机的辅助请求共享每分钟预算（Hyperliquid 遇错误时退避），带 `snapshot` 的计划另按间隔走 REST 盘口快照（8 秒超时）。
- 解析结果按字段各自的时间合并为每合约一条报价（`mergePerpetualQuote`，资金费更新不会刷新旧盘口），每秒提交一次。
- 每秒对所有读者广播一帧增量（`createPerpetualChangedPatch`，帧带 `baseSequence`），只含变化的合约；读者积压时下一帧改发全量，积压超过 4 MB 断开。

交易所适配原样复制到 `src/vendor/`：`perpetual-exchanges.mjs`、`perpetual-kraken.mjs`、`perpetual-additional-exchanges.mjs`、`perpetual-collection-policy.mjs`、`asset-identity.mjs`，以及摘自 `perpetual-service.mjs` 的合并与增量函数 `perpetual-stream.mjs`。每个文件头注明来源提交；类型声明另写在 `.d.mts`。共 11 家：Binance、Bybit、OKX、Bitget、Gate、Kraken、Hyperliquid、Lighter、Aster、Lighter RH、Entropy。

**接口**（GET，只校验登录 cookie）：
- `/api/monitor/perpetual/quote`：整张表，同工作台 `quote`（`{ schemaVersion, monitorId: 'perpetual', streamId, sequence, status, generatedAt, staleAfterMs, exchanges, quotes, storageError: null }`）。
- `/api/monitor/perpetual/summary`：概要，同工作台 `summary`（含 `available: true`），多一个 `running`。
- `/api/monitor/perpetual/stream`：SSE。首帧为 `retry: 5000` 加全量（已有读者时取共享基线），之后每秒一帧 `{ type: 'patch', baseSequence, patches, removed, … }`；请求头带 `Accept-Encoding: gzip` 时整条流 gzip（同步刷新）。帧格式与工作台相同，M-4b 的页面照搬工作台的 `lib/perpetual-feed.ts` 消费。

未配置时 404。M-3c 开关同样适用：`POST /api/monitor/perpetual/control`；关闭后上面三个接口返回 423，提示“合约价差监控已关闭，行情采集已暂停；开启后重新采集”。状态页 `monitor.perpetual` 给出运行状态、报价数、读者数、连接数、各交易所状态与重连次数，并附 `summary`。

**开关与生命周期**：采集器不按“轮”跑，而是由自己的计时器和连接驱动。`monitorLoops` 为它起一个循环，每秒看一次开关：开启时 `start()`，关闭时 `stop()`。`stop()` 结束所有读者的流、关闭连接、清空报价，并换新的流编号，再次开启时从空表开始采集，不显示几小时前的价格。服务停止时同样 `stop()`。

**与工作台的差异**：
- 不持久化。工作台把报价存进 `market.sqlite`，重启后先显示旧报价；本服务只放在内存里，重启或关闭开关后从空表开始。因此不建库、不改库结构，`storageError` 恒为 null。
- 不搬：质量采样、资金费与价格历史、市场指标、扫描器数据、合约告警、纸面交易、深度与平仓估算、汇率、诊断指标。这些属于 M05–M08，留给 M-5。
- WebSocket 用 Node 自带的（支持自定义请求头，例如 Gate 的 `X-Gate-Size-Decimal`），不用 `ws` 包。它与 `fetch` 共用全局 dispatcher：服务环境设了 `NODE_USE_ENV_PROXY=1` 加 `HTTPS_PROXY` 时，REST 与 WebSocket 一起走代理（开发机上比对过连接去向：直连 443 的连接减少、代理端口的连接相应增加）；没设时直连。工作台用的是 `ws` 加 `https-proxy-agent`。
- 日志写标准错误（进 journal），只记合约列表失败与恢复：每家首次失败记一行，恢复前不重复记（旧一代连接照常出报价时也不重复），恢复记一行。连接断开、协议错误与重连次数不进日志（重连频繁，会刷屏），看状态页 `monitor.perpetual` 各交易所的 `error`、`lastProtocolError` 与重连次数。
- `perpetual-exchanges.mjs` 有两处修正：OKX 改连 443 端口；OKX 推送的 `notice` 消息（例如“8443 端口即将停用”）不再当作订阅失败。工作台 c84ba27 会因此不断重建 OKX 连接，始终拿不到 OKX 行情。

**影响面（R2）**：新增只读的公开行情采集，以及 `/api/monitor/perpetual/*` 接口。启用后常驻约 20 条 WebSocket，有持续的网络流量和 CPU 占用。没有凭据，不碰交易、划转、告警、`monitor.sqlite` 的结构与配置里的其他字段。未配置 `monitor.perpetual` 时什么都不启动。

**回滚**：`sudo bash install.sh --version v0.35.0`。如果配置里写了 `monitor.perpetual`，回滚前要先删掉这一项（只配了合约价差时删掉整个 `monitor`），否则 v0.35.0 会因为不认识这个键而拒绝 `monitor` 配置。开关记录 `control.perpetual` 留在 `monitor.sqlite`，旧版本会忽略它。

**测试计划**：替身交易所加替身 WebSocket（`test/monitor-perpetual.test.ts`），覆盖：发现与订阅；合并为每合约一条；控制消息回复；请求头与二进制类型；在线状态与概要；断线退避重连；消息无效时重连；合约列表失败；目录换代时剔除旧报价并重新订阅；停止后清空、不再重连、换流编号，再启动；停止时还在进行的合约发现在重启后才返回时丢弃（两种返回顺序）；旧一代断线后挂着的重连计时作废；合约列表失败只记首次与恢复；接口方面覆盖整表、概要、SSE 首帧与增量（序号连续，带 gzip 与不带；先到的与中途加入的读者按工作台 feed 规则拼回的表与服务端一致，含目录换代后的 `removed`；积压读者跳过增量、可写后发全量，超过 4 MB 断开；未运行时流立即结束；`Accept-Encoding` 的 `q=0`），未配置 404，关闭后 423 并结束读者的流，重新开启；配置解析与 `--check-config` 摘要；导入不补上 perpetual。交易所适配本身的解析正确性沿用工作台的测试，不在本仓库重复。

**本批没做**：页面（M-4b）；从工作台导入时启用（M-4b，随页面一起，避免导入后有采集却看不到）；持久化；M05–M08。只配了 `monitor.perpetual` 时，行情页现有的提示把它当作“没有配置行情监控”，M-4b 加标签后已能看到页面。

### M-4a 实施记录（v0.36.0）

照上文实现。启用方式暂时只能手写配置：在 `config.json` 的 `monitor` 里加 `"perpetual": {}`，然后执行 `sudo bash install.sh`。M-4b（v0.37.0）起「从工作台导入」一并启用。

在开发机上对真实交易所做过 20 秒冒烟。OKX、Gate、Bitget、Kraken、Aster、Hyperliquid、Lighter RH、Entropy 都能实时采集，每家报价数基本等于合约数（Hyperliquid 179 个合约中取到 81 条）。Binance（HTTP 451）、Bybit（403）、Lighter WebSocket（400，restricted jurisdiction）被开发机出口所在地区封锁，部署机能否连通取决于所在地区。


### M-4b：合约价差页面与导入

**2026-12-21 双腿视图（R2）**　发现机会沿用 CrossEx 多空标识。优先核对按现有结果最多列出三个币种，每个组合并列展示两腿、费后估算、手续费与滑点、资金费对照和盘口时间。资金费模式分开显示未来 24 小时估算与过去 24 小时已结算费差。缺失、过期和读取失败保留原状态，断开时不会把快照标成实时。

窄屏可从优先核对直接定位筛选和排行。定位不选择组合、不暂停报价、不请求分钟走势。主动选择组合仍暂停列表。保留原有采集、筛选、排序、分组、历史采样、图表断线、交易跳转和导入限制。回滚至 v0.347.0，无数据迁移。

**对照**：工作台 `modules/monitor/app/perpetual-panel.tsx`、`perpetual-scanner-parts.tsx`、`hooks/use-perpetual-feed.ts`、`lib/perpetual-{types,feed,display,spreads,fees,fx,scanner}.ts`、`app/perpetual.css`、`app/perpetual-scanner.css`（提交 `c84ba27`）。

**范围**：
- 行情页加「合约价差」标签（名称同工作台 `lib/monitors.ts`），排在海力士之后；开关同其它市场。只配了 `monitor.perpetual` 时也能看到页面。
- 面板照工作台「发现机会」工作区的排版：标题“合约价差套利”与刷新按钮；工具栏（价格套利 / 资金费套利 / 全部报价三个视图、交易所多选、币种搜索、RWA / 加密 / 类别）；状态行（连接状态、组合或报价数、在线平台数、更新时间）；排名表与分页（每页 30 条）；全部报价表；“更多筛选与排序设置”里的价差排序、报价口径、平台组合。
- 排名表只保留单靠报价能算出来的列：类型、组合、资金费率、资金费差、年化、报价、开仓价差（毛价差，附按公开 taker 费率估算的净价差）、报价时间。
- 数据：照搬工作台的 feed（SSE 增量 + 断线时 20 秒快照轮询、序号校验、源时间时钟、每 20 秒刷新一次显示）与排名函数，原样复制，文件头注明来源；只有读取的 hook 改写：地址改为 `/api/monitor/perpetual/stream|quote`，快照读取走 `api.ts`（401 转登录、423 显示服务给的原因），页面隐藏时轮询放慢到 30 秒（同工作台独立打开时的行为）。
- 筛选与类别存浏览器 `localStorage`（键名同工作台 `market-monitor:perpetual:v1` 与 `market-monitor:perpetual-scanner:v1`，格式兼容）；视图与页码不存。写回全部筛选字段（`{ version: 2, ...filters }`），本页不用的（自选、屏蔽、跨计价币）读进来后按关闭处理、原样写回。
- 从工作台导入：行情监控补上 `monitor.perpetual`（与其它市场一样不需要密钥），预览写明“11 家交易所永续合约公开盘口，常驻约 20 条 WebSocket，报价只在内存”。已有配置没有它时同样补上；不想要可在行情页用开关关闭，或从 `config.json` 删掉。

**不搬**（属于 M05–M08，留给 M-5）：成交额、持仓量、所需资本、ROC、已结算资金费历史、质量列与质量依据、组合展开详情、价差图表与持仓跟踪工作区、自选与屏蔽、范围筛选、列选择与表头排序、跨计价币（汇率）、报价健康、机会提醒、手动组合。

**影响面（R2）**：只加页面与导入的一个市场；后端接口沿用 M-4a。导入后部署机多出常驻采集（见 M-4a 影响面）。

**回滚**：`sudo bash install.sh --version v0.36.0`，不用改配置（M-4a 已认识 `monitor.perpetual`；导入补上的这一项 v0.36.0 照常运行，只是没有页面）。

**测试计划**：导入补上 perpetual 的预览与结果文字、已有时保留；feed 与排名是原样复制，沿用工作台的测试，不在本仓库重复。浏览器在 `scripts/dev-monitor.ts`（加替身合约行情）上 1280 与 390 宽度走一遍：三个视图切换、交易所多选、搜索、翻页、价差排序与报价口径切换、关闭再开启开关、刷新后记住所选；无横向溢出（表格在自己的框内滚动）、无 CSP 报错。

#### M-4b 实施记录（v0.37.0）

按上面的计划实现，差别与补充：

- 页面 `web/src/MonitorPerpetual.tsx`、样式 `web/src/perpetual.css`、零件 `web/src/perpetual-scanner-parts.tsx`、读取 hook `web/src/use-perpetual-feed.ts`；排版、样式过滤方式与浏览器验证见 [frontend.md](frontend.md) 的「行情监控页：合约价差」。
- 开关刚打开的那一秒采集器还没启动，服务立即关掉 SSE；照搬的 feed 要 20 秒（快照）/ 30 秒（流）后才重试。hook 在服务回答 `unavailable` 期间每 3 秒重连并立即显示，开关重开后约 6–8 秒出数据。
- 导入：`planMonitor` 不再跳过 `perpetual`，预览写“合约价差（11 家交易所永续合约的公开盘口，常驻约 20 条 WebSocket，报价只在内存，不写数据库）”。已有 `anthropic`、`oil`、`hynix` 的配置再导入时补上 `perpetual: {}`，其余保留；测试 `test/import-modules.test.ts`、`test/monitor-perpetual.test.ts`（配置与导入）与相关导入测试的“已完整”配置随之加上 `perpetual`。
- 替身：`test/perpetual-fake.ts` 供 `scripts/dev-monitor.ts` 用；费率元数据放在合约目录里（同真实交易所模块：`takerFee*` 随目录进入报价，不随行情更新）。
- 跨计价币默认关闭（同工作台），CEX 用 USDT、DEX 用 USDC 计价时 CEX↔DEX 组合为空；跨计价币需要汇率，属 M-5。

## M-5：合约价差的其余功能（M05–M08）

对照工作台 `modules/monitor` 的 `server/perpetual-*.mjs`、`app/perpetual-*.tsx` 与 `lib/perpetual-*.ts`（提交 `c84ba27`）。按依赖与存储拆成六小批，每批都只在配置了 `monitor.perpetual` 时生效：

| 小批 | 内容（工作台对应） | 新增存储 | 依赖 |
| --- | --- | --- | --- |
| M-5a | 采集器内的按需盘口服务：成交校验（depth）、平仓测算（exit）、现货汇率（fx）；页面的组合展开详情、跨计价币、手动配对（M07） | 无 | M-4 |
| M-5b1 | 市场指标（market-metrics、metrics-reader）：成交额、持仓量列；所需资本与 ROC（含设置）；列选择；表头排序（只开放报价能算的列） | `perpetual-cache.sqlite` 的 `contract_metrics_cache` | M-4 |
| M-5b2 | 资金费历史与汇总（funding-history、funding-reader、scanner-data）：24h / 7天 / 30天实际资金费列与展开详情的已结算资金费；范围筛选；成交额、持仓量与历史列的全量排序 | 同一文件的 `funding_history_cache` | M-5b1 |
| M-5c | 价格历史与价差图（price-history、price-reader、图表工作区；资金费稳定度读 M-5b2 的资金费历史） | 同一文件的 `price_history_cache` | M-5b2 |
| M-5d1 | 手续费与滑点预算设置、持有期情景（含资金费模式下展开详情的未来 24h 情景），只改页面 | 浏览器本地存储（同工作台键） | M-5a |
| M-5d2 | 质量采样与质量依据（quality：含 CoinGecko 与多空比请求）、质量列、价差趋势 | 同一文件的 `quality_samples` | M-5b1（缓存库、列与排序框架）、M-5d1 |
| M-5e1 | 模拟与手工持仓跟踪（paper）：展开详情「平仓与跟踪」的登记、持仓跟踪工作区 | 数据目录 `perpetual-paper-positions.json`（同工作台的单文件） | M-5a |
| M-5e2 | 从工作台导入持仓记录（设置页面板与命令行） | 同上 | M-5e1 |
| M-5f | 组合自选与屏蔽、报价健康、后台净价差提醒 | 合约提醒记录 | M-5a（汇率） |

### M-5a：按需盘口、跨计价币与手动配对

**对照**：工作台 `server/perpetual-depth.mjs`、`lib/perpetual-{execution,exit,fx,fees,types,manual-pairs}.ts`、`hooks/use-perpetual-fx.ts`、`app/perpetual-{execution,exit,manual-pairs}.tsx` 与其 css、`app/perpetual-panel.tsx` 的行展开部分（提交 `c84ba27`）。

**范围**：
- 服务：把工作台的按需盘口服务（`createPerpetualExecutionService`）放进合约价差采集器，报价与合约目录直接取采集器内存。接口 `POST /api/monitor/perpetual/depth`（两腿按金额读公开盘口，估算成交均价与价差）、`POST /api/monitor/perpetual/exit`（按登记的开仓数量与价格估算现在平仓的净收益）、`GET /api/monitor/perpetual/fx`（USDC、USD1、USDG 对 USDT 取 Gate 现货一档，USD 取 Kraken USDTUSD）。须登录，POST 带页面请求标记；关闭开关时 423，采集器未运行时 503，参数无效 400，合约身份已变 409，上游限流 429，其它上游失败 502；拒绝都带服务的原因。
- 页面：排名行末加展开按钮。展开时冻结当前快照、排名与页码并停掉行情连接（时钟照走，报价按时过期），页签「成交与持有」（按金额校验盘口）、「平仓与跟踪」（只有测算）、「各平台报价」（同币种各平台报价）；两腿有下架安排时显示下架提示。筛选、翻页、切换视图或「收起并恢复」都会收起。
- 跨计价币：「更多筛选与排序设置」加「计价币范围」（仅相同计价币 / 跨计价币 · 按现货汇率校正），选跨计价币时每 60 秒读一次汇率，排名按汇率换算，状态行下方显示汇率时间与每条汇率的来源时间与买卖价。
- 手动配对：「监控工具与设置」里加手动配对（自选两个合约与换算倍数，独立算双向价差），只存浏览器 `localStorage`（键 `market-monitor:perpetual-manual-pairs:v1`，同工作台）。

**不搬**（留给后续小批）：质量依据页签与质量列（M-5d）、持有情景与价差趋势（M-5b/M-5d）、价差图表按钮（M-5c）、平仓页签里的登记与持仓跟踪工作区（M-5e）、提醒、手续费设置。

**影响面（R2）**：服务端新增三个只读接口，都按需访问交易所公开接口：盘口查询全站最多同时缓存 10 个市场、请求有全局速率预算（工作台原值），汇率结果缓存 60 秒；不写数据库、不碰账户与凭据。Lighter / RH Lighter / Kraken 的盘口经 WebSocket 读取（Node 自带 WebSocket，随 `NODE_USE_ENV_PROXY` 走代理）；这三家的真实 WebSocket 盘口路径只在替身上走过（替身拒绝连接），登记为待实测（[plan.md](plan.md) 第 6 节）。页面只在展开详情时多一次手动查询。

**回滚**：`sudo bash install.sh --version v0.37.0`，不用改配置（没有新增配置与存储）。

**测试计划**：工作台 `tests/perpetual-execution.test.mjs`（从 `server/perpetual-depth.mjs` 导入）、`perpetual-exit.test.mjs`、`perpetual-manual-pairs.test.mjs` 移植为 `test/perpetual/{execution,exit}.test.mjs`、`web/test/perpetual/manual-pairs.test.mjs`（只改导入路径）；本仓库补采集器与接口测试（未运行 503、参数 400、身份变化 409、POST/GET 方法、未配置 404、关闭后 423、停止后再启动换新的查询服务）、Node WebSocket 适配器、页面与服务端两份 lib 的一致性。浏览器在替身后端（`test/perpetual-fake.ts` 加替身盘口与汇率）上 1280 与 390 宽度走一遍展开、校验、平仓测算、各平台报价、收起恢复、跨计价币与汇率详情、手动配对增删。

#### M-5a 实施记录（v0.38.0）

按上面的计划实现，差别与补充：

- 工作台 `lib/perpetual-{types,fx,fees,execution,exit}.ts` 原样复制到 `src/vendor/`（发布包不含 `web/src`，服务端要用就得放在 `src`）；`server/perpetual-depth.mjs` 复制为 `src/vendor/perpetual-depth.mjs`，只改导入路径，并把默认的 `ws` 库换成 `NodeWebSocket`：继承本仓库已有的 ws 兼容适配 `src/vendor/node-ws.mjs`（`binaryType = 'arraybuffer'`，文本帧与二进制帧都以 `Buffer` 交付，原文件的 `String(raw)` 照常解码），选项取工作台 `PerpetualWebSocket` 的 `maxPayload` 8 MB 与握手 20 秒。页面直接从 `src/vendor` 引入 types、fx、fees、execution 与 exit（早先 `web/src/` 另有 types、fx、fees 的副本并由测试比对，已删除，见下文 M-5d 的「单份来源」）。
- 汇率按需读取：工作台在服务端每 60 秒常驻刷新一次汇率（供机会列表的 `peekFx`）；本批只有页面要汇率，改为请求时读、缓存 60 秒，常驻刷新留到 M-5f 需要 `peekFx` 时再加。
- 页面：`web/src/PerpetualExecution.tsx`、`PerpetualExit.tsx`、`PerpetualManualPairs.tsx`、`use-perpetual-fx.ts`；请求走 `api()`（带页面请求标记，401 转登录，失败显示服务给的原因）。平仓测算的输入字段与默认值同工作台模拟仓位（展开时快照的多腿卖一、空腿买一，1000 USDT），去掉登记方式切换与登记按钮。
- 样式：三份组件 css 原样复制；`perpetual.css` 按新增的类重新过滤（展开列、详情行、页签、汇率提示），末列恢复为展开按钮后，M-4b 删去的 `th:last-child` 规则也照工作台保留。补了一段：工作台的监控模块在 iframe 里，详情按 `100vw` 限宽；本服务左侧有导航栏，改为按表格容器宽度（容器查询 `100cqw`），否则 1280 宽度下详情右侧被裁掉。
- 手续费与滑点预算用工作台默认值（`defaultQualityBudget`：公开 taker 费率、0.10% 滑点），可调的设置面板属 M-5d1。

### M-5b1：市场指标、所需资本与 ROC、列选择与表头排序

**2026-12-20 后台预热（R2，回滚 v0.340.0）**　运行合约监控后，即使没有浏览器打开页面，服务也会准备成交额与持仓金额。每 10 秒按连接有效的最新目录和报价挑选跨所同币合约，没有符合条件的合约时每秒重看。有效标记价也可用于排队，候选入选仍需实际双边盘口。优先准备当前 8h 费差较大的币种，费差只用于调度。监控关闭后中止采集。

- `perpetual-warmup.ts` 生成计划，复用市场指标服务。最多保存 4,096 条预热索引，主动登记热缓存仍限 500 条。预热一般只存内存，页面登记时接手结果或在途请求。沿用主机间隔、并发、限流冷却和每轮 30 次上限，默认 3 个并发中为前台保留 1 个。行情进程负载过高时暂停预热。单合约接口仍需按交易所限速轮转。
- 报价通过 `metricsIdentity` 携带合约面值等市场指标身份，目录变化随推送撤下旧筛选。换代后不接受早于上市或身份变更的来源数据。按主机保存限流截止时间，恢复时独立于最近 500 条登记读取。沿用原缓存库，旧版会忽略专用冷却记录。
- 启用全市场结算归档时由已有归档负责历史。未启用归档时，历史热缓存不超过 96 腿才会每分钟额外登记至多 12 对当下费差较大的组合，为页面留出容量。用户选择的其余历史窗口仍按需读取。
- 不增加浏览器后台订阅，不预取账户、执行盘口或订单。切回时的复用条件详见[合约价差工作台工具](frontend.md#合约价差工作台工具)。原有按页面登记的说明为此前版本行为。

**拆分**：工作台的资金费历史、市场指标与汇总接口合计约 3,000 行（服务端约 1,450、页面约 1,700），一次搬完不利于审查与验收，按功能拆成 b1（指标、资本、列与排序框架）与 b2（资金费历史、汇总接口与范围筛选、依赖汇总数据的全量排序）。b1 不需要汇总接口：成交额与持仓量只读当前页 30 个组合，排序只开放报价能算的列。

**对照**：工作台 `server/perpetual-{market-metrics,metrics-reader,store}.mjs`、`lib/perpetual-{market-metrics,market-metrics-feed,contract-data-feed,capital,scanner-sort,scanner-filters,funding-history}.ts`、`lib/read-activity.ts`、`hooks/use-perpetual-market-metrics.ts`、`server/capital-metrics.mjs`（project-aggregation 仓库根）、`app/perpetual-scanner-parts.tsx` 的指标单元格、`app/perpetual-panel.tsx` 的列菜单、表头排序、资本与 ROC 部分（提交 `c84ba27`）。

**范围**：
- 服务：采集器内建一个市场指标服务（工作台 `createPerpetualMarketMetricsService` 与读取器原样复制），跨开关启停复用：开关打开时启动、关闭时停止（中止在途请求并写回缓存），页面读过的合约每 30 秒刷新 24h 成交额与持仓金额，各交易所限速、限流退避与失败退避同工作台。接口 `POST /api/monitor/perpetual/metrics`（至多 30 个组合，返回各腿的成交额、持仓金额、来源与时间）：须登录、带页面请求标记；关闭开关 423，采集器未运行 503，组合无效 400。
- 缓存：数据目录新增 `perpetual-cache.sqlite`（工作台的 `publicCache` 写法：`contract_metrics_cache(id, updated_at, payload)`，gzip JSON，至多 5000 行，WAL、`busy_timeout=100`），只有服务进程写；与 `monitor.sqlite` 分开，指标写入不和告警、开关、导入争锁。打不开时只用内存，接口带 `storageError`。b2、M-5c、M-5d 在同一文件加表。
- 页面：「显示列」菜单与「恢复默认列」（列偏好沿用 `market-monitor:perpetual-scanner:v1` 的 `columns`，b1 只列出已实现的列，没实现的列保留在存储里）；成交额、持仓量两列（多空两腿，点按钮弹出来源与时间，过期标灰）；所需资本、ROC 两列与详情行的资本说明；「监控工具与设置」加 ROC 杠杆、保证金缓冲、持有小时（键 `market-monitor:perpetual-capital-assumptions:v1`）；表头排序（键 `market-monitor:perpetual-scanner-sort:v1`），b1 可排资金费差、年化、报价（分多空腿，跨计价币按汇率）、开仓价差、所需资本、ROC；存储里是 b2 才有的排序列时按默认排序显示、不改存储。报价时间列照工作台默认隐藏，可在「显示列」打开。

**不搬**（b2 及以后）：资金费历史三列与展开详情的已结算资金费、范围筛选面板、成交额与持仓量与历史列的排序（要对全部候选组合读指标，靠汇总接口）、质量列（M-5d）。

**影响面（R2）**：新增一个只读接口与常驻的按需采集：只采页面读过的合约（缓存至多 500 个，按最近访问淘汰），每家交易所串行、间隔 350 ms，每秒至多 30 次读取，多数交易所走批量行情接口；新增一个可丢弃的缓存库文件。不碰凭据、交易、划转与 `monitor.sqlite`。

**回滚**：`sudo bash install.sh --version v0.38.0`，不用改配置；旧版本不读 `perpetual-cache.sqlite`，留在数据目录无害，可手动删除。

**测试计划**：移植工作台 `tests/perpetual-{market-metrics,metrics-reader,market-metrics-feed,scanner-sort,cache-store}.test.mjs` 与 `tests/capital-metrics.test.mjs`（只改导入；缓存库测试改测本仓库的缓存模块）；本仓库补采集器与接口测试（未运行 503、组合无效 400、未配置 404、关闭 423、开关重开后继续用同一缓存、停止时写回）、缓存库打不开时退化为内存。浏览器在替身后端（替身指标接口）1280 与 390 宽度走一遍列菜单、指标列与悬停、资本与 ROC 设置、表头排序与刷新后记住。

#### M-5b1 实施记录（v0.39.0）

按上面的计划实现，差别与补充：

- 工作台 `server/perpetual-market-metrics.mjs`（指标服务）复制为 `src/vendor/perpetual-market-metrics-service.mjs`（同目录已有 `lib/perpetual-market-metrics.ts` 的复制，改名避免同名）；`metrics-reader.mjs`、`capital-metrics.mjs`、`lib/perpetual-{market-metrics,funding-history}.ts` 原样复制到 `src/vendor/`，`.mjs` 配 `.d.mts` 类型声明。
- 缓存库：`src/monitor/perpetual-cache.ts`，表与写法同工作台 `publicCache`；本批只建 `contract_metrics_cache`。打不开（如路径被目录占用、磁盘只读、文件损坏）时服务照常启动，指标只存内存，日志写明原因，指标接口的每个回复带 `storageError`（页面在表格上方提示）；文件损坏不会自动重建，停服务后删掉该文件即可（只丢缓存的公开数值）。
- 接口：`POST /api/monitor/perpetual/metrics`（带页面请求标记），请求体 `{ pairs }` 至多 30 组；采集未运行返回 503「合约价差采集未运行，开启后再读取市场指标」，请求格式错误 400，其它错误 500。页面把服务给的原因放在提示里。
- 停止：关闭开关时中止在途请求并写回缓存；服务进程退出时 `settleMonitor` 至多等 2 秒让写回完成，再关闭数据库。
- 页面：`web/src/use-perpetual-market-metrics.ts`（请求走 `api()`，401 转登录）；`read-activity.ts` 为独立页版本（页面隐藏时读取间隔至少 30 秒、离线停读，不接宿主的读取活动）；`lib/perpetual-{capital,scanner-sort,scanner-filters,contract-data-feed,market-metrics-feed}.ts` 复制到 `web/src/`，只改导入路径（服务端也用的文件从 `src/vendor/` 引入）。
- 排序：表头排序只开放报价能算的六列（资金费差、年化、报价、价差、所需资本、ROC）；存储里若是成交额、持仓量或历史列（工作台写入的），本批按默认排序显示、不改存储，b2 开放后自动生效。排序需要汇率时按需读取汇率并提示缺失。
- 替身：`test/perpetual-fake.ts` 加指标接口（Binance、Bybit、Hyperliquid 给数值，OKX 与 Lighter 抛错以展示“更新失败”）。
- 测试：工作台缓存库测试不移植（测的是工作台的 store），改由 `test/monitor-perpetual-metrics.test.ts` 测本仓库缓存模块，同文件覆盖采集器启停与重开读缓存、服务层缓存打不开时只存内存、接口的 401/403/503/400/404/423。
- 常驻采集：页面读过的合约登记后不会因页面关闭或闲置而过期，重启后从缓存库读回最近的 500 个继续采；只有关闭合约价差开关才停。频率有上限：批量行情接口每 30 秒一轮，Binance 持仓与 OKX K 线按 5 分钟分桶缓存，每家交易所串行、间隔 350 ms。
- 下架组合：服务端对含已到下架时间的腿的批次整批返回 400（工作台规则，原样保留）；页面不为这类行请求指标（下架时间提前 5 秒算，抵消页面时钟与服务端到达时刻的差；单元格显示“已下架”），避免整页指标失败。目录变化导致报价被删、页面快照还没更新的短暂窗口里仍可能整批失败一轮，60 秒后重试恢复；展开详情冻结期间行不更新，这种失败会持续到收起。
- 401：指标读取在登录失效后仍按 60 秒间隔重试（面板在登录提示后面不卸载），重新登录后自动恢复；与汇率读取（401 后停）不同，是有意的。
- 停机：`settleMonitor` 排在告警的最终写入之后，最坏 20 + 5 + 2 秒，仍在 systemd 默认 30 秒停止时限内；通常关闭开关时写回已开始，这里立即返回。
- Lighter 与 Aster 的持仓金额口径工作台标为待核实，显示“暂无数据”，同工作台。

### M-5b2：资金费历史、汇总接口与范围筛选

**2026-12-21 批量读取修复（R2，回滚 v0.344.2）**

合约价差的普通筛选请求、当前页市场指标和结算历史按每批至多 30 对、JSON 正文至多 16 KiB 读取。页面只提交币种、双腿键和可用的上市时间，目录指纹保留在浏览器缓存中。服务继续按最新目录校验整批，公共 HTTP 限制不变。

浏览器先量 UTF-8 字节数。单次登记的分片共用原来的 12 秒期限，串行读取。400、413 将多对请求对半拆开，直到分片成功或定位到单对。收到 413 后收紧本次订阅的字节预算。30 对最多 59 次尝试。单对失败保留独立退避，其他成功片可用。限流和网络失败停止后续分片，拒绝访问仍清除缓存。切页和停用中止未完成读取。

筛选按当前订阅的指标和各历史窗口分别记录请求失败，其他批次成功不清除告警。组合失效时，同一条腿的独立有效响应优先于合成失败，来源时间仍按原值核验。见 [L235](../LESSONS.md#l235) 和[页面行为](frontend.md#合约价差工作台工具)。无需迁移配置或数据库。

只筛金额时，若某个登记对单独校验失败，页面从同币种原有候选中补读尚未覆盖的合约。失败的备选对保留各自的重试时间，不能算作已经覆盖。需要结算历史时仍逐对读取。当前页单独读取指标或历史时，只刷新到期的合约，其他组合能提供待采集数据时跳过仍在退避的失败对。

**2026-12-20 更新，R2，回滚 v0.339.0**　合约价差的前台 SSE 只合并 200 毫秒内的连续帧。首帧和手动刷新直接显示，默认约 1 秒一次的源端广播、断线时 20 秒快照轮询、后台 30 秒降频和源时间有效期均独立。下文的 20 秒显示间隔和单批队列为旧版行为。

筛选只用成交额或持仓金额时，先用两腿都未覆盖的有效组合登记，再补其余合约。服务器仍逐对校验，结果按合约键用于完整的有向筛选，不按名称跨场所复用。涉及历史时保留全部去重组合，按双腿共同截止时间算净累计。同一份回复的合约记录只需识别一次结算缺口。

v0.386.1 及之前的浏览器同时只发一个请求，每次最多 30 对。按基础行情排名首次登记，逐对保存进度与 3 秒重试时间，等待期间可继续登记其他组合。最多同时保留 180 对未完成的登记，给两个 500 腿热缓存及其他页面读取留空间。额度用满时等前面的任务释放，连续 20 分钟没有进展的单项延后 5 分钟再试。已完成的指标与历史分别保持 30 秒和 5 分钟的重读周期，排队会增加等待时间。缓存优先保留近期未完成项。批量指标返回后，采集器可间隔 25 毫秒继续消化已经命中的数据，每轮最多 30 次，冷读仍遵循原主机间隔、并发和退避。

页面条件、估算口径和详情见[合约价差工作台工具](frontend.md#合约价差工作台工具)。无账户、接口权限、数据库结构或配置变化。

**2026-12-17 更新**　跨所资金费套利启用时，永续采集器改用 [全目录归档](funding-arb.md#42-全市场归档与回补进度r32026-12-17)，下文 500 份热缓存与 32 天裁剪仅描述原路径。执行器在数据目录单独打开 `funding-settlements.sqlite`，不随 `perpetual-cache.sqlite` 清理。行情进程只按已核对的目录代读公开接口。停采时中止在途任务，服务关闭时释放数据库。备份时保留此文件及未检查点的 WAL。回滚至 v0.294.0 可保留新库。

执行端 `settlement-collector.ts` 从完整目录恢复任务，`settlement-store.ts` 在同一事务内保存合约代次、实际结算毫秒与小数费率、覆盖断点、Bitget 页游标、缺口和退避。归档不设保留天数。近期回补按场所扩窗，普通追溯每次 4 天，Kraken 最多 32 天，Bitget 每次一个编号页；编号页按时间去重，漂移后从头定位。未披露上市日的时间窗口经重复空读及相邻窗口探测后记为接口受限，编号页需再次复核，次日再探。不会将接口边界前的历史用零填充。结算时刻后保留 1 分钟发布宽限。长停机后先恢复近期再接回旧档。边界处缺口由相邻真实结算的节奏识别并单独回补。独立库打不开时回落原缓存服务并在面板报错，写入失败不前移断点。

归档诊断沿用原断点和结算表，另表 `settlement_gap_info` 记录预期缺口和分段复查进度。明细由执行器分页读取，手动重试只提交当前合约失败任务的优先级提示。Kraken 线性美元 PF 合约的计提开始时间平移一小时后按相对费率归档，详见[来源及限制](funding-arb.md#42-全市场归档与回补进度r32026-12-17)。可保留原库回滚 v0.299.0。

扫描器按合约的资金费周期和下次结算时间调度。报价缺少周期时可用近期连续三段一致的实际间隔判断，仍无法判断时每 5 分钟检查。已经到期的结算缺失时重试对应时段，每小时轮流复查已分页历史中的缺口。最近 32 天分段进度和限流退避可跨重启恢复。详情、稳定度和汇总筛选均按应结算时刻判断过期，两腿共同统计截止仍取各自实际查询终点的较早值。

**对照**：工作台 `server/perpetual-{funding-history,funding-reader,scanner-data,store}.mjs`、`lib/exchange-funding-cex.ts`、`lib/perpetual-{scanner-data,scanner-data-feed,funding-history-feed}.ts`、`hooks/use-perpetual-{funding-history,scanner-data}.ts`、`app/perpetual-scanner-filters.tsx`、`app/perpetual-panel.tsx`（范围筛选、历史列、展开详情的 `FundingHistory`、全量排序）与 `perpetual-scanner.css`（提交 `c84ba27`）。

**范围**：
- 旧版按需服务（v0.386.1 及之前）：采集器内建资金费历史服务（工作台 `createPerpetualFundingHistoryService` 与读取器原样复制），与 M-5b1 的指标服务同样随开关启停、跨开关复用：页面读过的合约（缓存至多 500 个）每秒调度一次，每家交易所同时只有一个请求（两次之间至少 350 ms）、全部交易所合计同时至多 3 个，先读最近 4 天再每次向前回补 4 天、回补到 32 天，之后按结算周期增量刷新；429/418 按 `Retry-After` 退避该交易所。未核实的合约返回“不支持”。汇总接口（`createPerpetualScannerDataService`）一次校验至多 30 个组合，登记到两个服务并返回指标与 24h / 3天 / 7天 / 30天净累计。
- 读取器依赖：工作台 `lib/exchange-funding-cex.ts` 原样复制为 `src/vendor/perpetual-funding-cex.ts`（本仓库 M-2d 的 `exchange-funding-history.mjs` 去掉了 Aster、Bitget USDC、合约白名单与进度回调，这里都要用）；Lighter 解析复用 `exchange-funding-history.mjs` 的 `parseLighterFundingHistory`（与工作台同函数逐字一致）。
- 缓存：`perpetual-cache.sqlite` 加 `funding_history_cache` 表（同 M-5b1 的写法）。
- 接口：`POST /api/monitor/perpetual/funding-history`、`POST /api/monitor/perpetual/scanner-data`（带页面请求标记）；未运行 503，组合无效 400，其它 500；缓存打不开时回复带 `storageError`。
- 页面：工具栏「筛选」按钮与范围筛选面板（成交额、持仓量、开仓价差、资金费差、年化、24h / 7天 / 30天实际资金费，存储键 `market-monitor:perpetual-scanner-ranges:v1`，首次从旧的最小价差 / 最小资金费差迁移，默认开仓价差 ≥ 0）；筛选与排序状态行（候选数、匹配数、待采集、缺失或过期）；24h / 7天 / 30天实际资金费三列（列菜单补齐到 15 列）；展开详情的已结算资金费累计；成交额、持仓量与三个历史列开放表头排序（排序和筛选覆盖全部候选组合，由汇总接口分批补齐）。

**不搬**（后续批次）：价差图表与资金费稳定度（M-5c）、质量列（M-5d）、自选与屏蔽及机会提醒（M-5f）。

**影响面（R2）**：新增两个只读接口与常驻的按需历史采集，会访问 Binance、Bybit、OKX、Bitget、Aster、Gate、Hyperliquid、Lighter、RH Lighter 的公开资金费历史接口；启用范围筛选或按成交额、持仓量、历史排序时，汇总接口会为全部候选组合（不只当前页）登记采集，单次 30 组、按页面节奏分批。不碰凭据、交易与 `monitor.sqlite`。

**回滚**：`sudo bash install.sh --version v0.39.0`，不用改配置；旧版本不读新表，留在缓存库无害。

**测试计划**：移植工作台 `tests/perpetual-{funding-history-feed,funding-reader,scanner-data-feed,scanner-data,scanner-filters}.test.mjs`、`tests/exchange-funding-cex.test.mjs`（只改导入），`perpetual-funding-history.test.mjs` 中依赖工作台整体服务的用例改测本仓库采集器；本仓库补采集器与接口测试（未运行 503、组合无效 400、历史就绪、停止写回、重开读缓存、汇总接口返回指标与净累计）。替身补资金费历史接口，浏览器走查范围筛选、历史列、全量排序与展开详情。

#### M-5b2 实施记录（v0.40.0）

按上面的计划实现，差别与补充：

- 复制：工作台 `server/perpetual-funding-history.mjs`、`perpetual-funding-reader.mjs`、`perpetual-scanner-data.mjs` 分别复制为 `src/vendor/perpetual-{funding-history-service,funding-reader,scanner-data-service}.mjs`（与同目录已有的 `lib/` 复制区分），`lib/exchange-funding-cex.ts` 复制为 `perpetual-funding-cex.ts`，`lib/perpetual-scanner-data.ts` 复制到 `src/vendor/`（去掉对页面 `perpetual-spreads` 的类型导入，改为结构相同的本地类型）；只改导入，`.mjs` 配 `.d.mts`。
- 采集器：两项服务与 M-5b1 的指标服务一起随开关启停，停止时并行写回；读取器请求间隔 350 ms。`fundingHistory` 选项可单独注入 `fetchImpl`（替身与测试用），默认用采集器的 `fetchImpl`。缓存库打不开时，两个接口与指标接口一样在回复里带“只存内存”的 `storageError`，服务日志与提示文案改为“市场指标与历史资金费只存内存”。
- 接口：`POST /api/monitor/perpetual/funding-history`（`{ pairs }`）与 `POST /api/monitor/perpetual/scanner-data`（`{ pairs, metrics, historyHours }`，`historyHours` 只认 24 / 72 / 168 / 720）；503 文案分别为「…开启后再读取历史资金费」「…开启后再读取筛选数据」。
- 页面：两个 hook 照 M-5b1 的写法走 `api()`（401 转登录，其它失败显示服务给的原因）；范围存储改为渲染前同步读取（工作台在挂载后读，所以多一个 ready 标志），跨标签页同步同工作台。
- 下架组合：汇总接口对含已到下架时间的腿的批次整批 400（工作台规则），页面不为这类组合请求汇总数据；需要这些数据的范围条件把它们计为“缺失或过期”，而不是一直“待采集”。资金费历史接口不拒绝下架合约，页面照常读取当前页全部行。
- 指标单元格：范围或排序需要成交额、持仓量时取汇总数据，汇总里还没有的腿退回当前页指标读取的数值（工作台此时只取汇总数据，单元格会短暂显示“采集中”）。
- 默认范围：首次打开从旧的最小价差（资金费模式为最小资金费差）迁移，默认「开仓价差 ≥ 0」生效，筛选状态行常显；负价差组合从此默认不显示（与工作台一致），点「全部清除」后不再恢复。
- 样式修正：`monitor.css` 的两条 `td small` 规则改用 `:where(.monitor-desk)`。工作台是 `td small`（特异度 0,0,2），面板自己的 `.perp-detail small`、`.perp-funding-history-time` 等规则能覆盖它；加 `.monitor-desk` 前缀后升到 0,1,2，宽度 ≤ 1100px 时把详情的结算截止时间、各平台报价表的小字整个隐藏，桌面宽度下字号与左边距也被改大（M-4b 起就有）。
- 替身：`test/perpetual-fake.ts` 加 Binance、Bybit（8 小时）与 Hyperliquid（1 小时）的资金费历史，费率按交易所、币种与时间确定，OKX 与 Lighter 抛错以展示“更新失败”。
- 测试：工作台 `perpetual-funding-history.test.mjs` 中测工作台整体服务的用例不移植，改由 `test/monitor-perpetual-funding.test.ts` 覆盖本仓库采集器（未运行 503、组合无效 400、历史就绪与净累计、停止写回、新采集器先读缓存）、汇总接口（指标与净累计、参数无效 400）、缓存表（与指标表互不覆盖、坏行按缺失）与两条路由的 401/403/404/503/400/423。
- 旧版回补节奏（v0.386.1 及之前）：首批读最近 4 天（24h 列很快就绪），之后每次 tick 向前回补 4 天，单个合约约 8 次请求（约 8–10 秒）补齐 32 天，期间 7 天、30 天列显示“采集中”或“历史不足”；每家交易所同一时刻只有一个请求、每秒调度一次，所以范围或排序覆盖全部候选组合时，首轮大约按每家交易所每秒一个请求逐个合约补齐，页面显示“待采集 N · 自动补齐中”。已到下架时间的组合不进汇总，历史列退回逐页读取的已结算记录。

### M-5c：成交价历史与价差图表

**对照**：工作台 `server/perpetual-price-history.mjs`、`perpetual-price-reader.mjs`、`lib/perpetual-price-history.ts`、`lib/perpetual-chart-state.ts`、`lib/perpetual-funding-stability.ts`、`hooks/use-perpetual-price-history.ts`、`app/perpetual-chart.tsx`、`perpetual-chart.css` 与 `app/perpetual-panel.tsx`（工作区导航、`selectChart` / `openChart` / `leaveChart`、组合单元格与行点击、详情按钮、图表 URL 状态）（提交 `c84ba27`）。

**范围**：
- 服务：采集器内建成交价历史服务（工作台 `createPerpetualPriceHistoryService` 与读取器原样复制），与 M-5b 的两项服务同样随开关启停。只为页面读过的两腿采集：每次读取把两腿的租约延长 10 分钟，租约内每秒调度，全部交易所合计同时至多 2 个请求、同一主机两次之间至少 350 ms；先读最近 72 小时，再向后增量、向前回补到 30 天；429/418 退避该主机。支持 Binance、Aster、Bybit、Gate（USDT）、OKX、Bitget、Hyperliquid 的小时 K 线，其余平台与未核实的计价币返回“不支持”。
- 缓存：`perpetual-cache.sqlite` 加 `price_history_cache` 表（同 M-5b 的写法）。
- 接口：`POST /api/monitor/perpetual/price-history`（`{ pair: { base, longKey, shortKey }, days: 3 | 7 | 30 }`，带页面请求标记）；未运行 503，组合或窗口无效 400，其它 500；缓存打不开时回复带 `storageError`。
- 页面：合约价差面板加「发现机会 / 创建价差图表」工作区导航；排名表的组合单元格、整行（交互元素除外）与展开详情的「创建价差图表 · 资金费稳定度」按钮进入图表；图表组件（价差、两腿成交价、累计资金费、日净资金费、3 / 7 / 30 天稳定度、实际结算记录）按需加载；图表的组合与窗口写进地址栏查询参数，可复制链接、刷新后恢复、浏览器前进后退切换。

**不搬**：持仓跟踪工作区（M-5e）、价差趋势与质量依据（M-5d）。

**影响面（R2）**：新增一个只读接口与按需采集，打开图表时访问所选两腿交易所的公开 K 线接口（上面 7 家），离开图表 10 分钟后停止。不碰凭据、交易与 `monitor.sqlite`。

**回滚**：`sudo bash install.sh --version v0.40.0`，不用改配置；旧版本不读新表，留在缓存库无害；旧版本不认图表查询参数，打开这类链接会停在机会列表。

**测试计划**：移植工作台 `tests/perpetual-{price-reader,price-history,price-feed,chart-state,funding-stability}.test.mjs`（只改导入，`price-feed` 改名为 `price-history-feed`；`perpetual-price-history.test.mjs` 中依赖工作台整体服务与 HTTP 的用例改测本仓库采集器）；本仓库补采集器、缓存表与接口测试。替身补 Binance、Bybit、Hyperliquid 的小时 K 线，浏览器走查开图、交换多空、窗口切换、复制链接、刷新恢复、前进后退与返回。

#### M-5c 实施记录（v0.41.0）

按上面的计划实现，差别与补充：

- 复制：工作台 `server/perpetual-price-history.mjs`、`perpetual-price-reader.mjs` 复制为 `src/vendor/perpetual-price-{history-service,reader}.mjs`（只改导入，配 `.d.mts`）；`lib/perpetual-price-history.ts` 拆成两份：校验与类型复制到 `src/vendor/perpetual-price-history.ts`（服务端与页面共用），页面轮询部分放 `web/src/perpetual-price-history-feed.ts`（读取活动用本仓库独立页版 `read-activity.ts`）。`perpetual-chart-state.ts`、`perpetual-funding-stability.ts` 与 `PerpetualChart.tsx`、`perpetual-chart.css` 复制到 `web/src/`，只改导入；图表组件加 `onExpired` 属性传给两个 hook（401 转登录）。
- 采集器：`priceHistory` 选项可单独注入 `fetchImpl`（替身与测试用），默认用采集器的 `fetchImpl`；停止时与指标、资金费历史并行写回。缓存库打不开时的提示文案改为“市场指标、历史资金费与成交价历史只存内存”。503 文案「合约价差采集未运行，开启后再读取成交价历史」。
- 地址：本仓库页面用 hash 路由，图表状态沿用工作台的查询参数（`monitor=perpetual&perpView=chart&chartBase&chartLong&chartShort&chartDays`），放在 `#/monitor` 之前；行情监控页先认 `?monitor=` 再用上次保存的标签，浏览器前进后退时按地址里的 `?monitor=` 切回对应市场（工作台 `monitor-hub.tsx` 的 popstate 同步）；切到别的市场或离开图表时连同 `monitor` 一起去掉图表参数（工作台离开图表保留 `?monitor=perpetual`，那是它的标签状态；本仓库标签存在本地，留着会把这个浏览器标签页固定在合约价差），见 `web/src/monitor-link.ts`。从图表直接点导航去别的页面时参数留在地址上，回到行情监控会重新打开该图表。链接里的合约无效时显示空态与「选择套利组合」。
- 按需加载失败：图表分块加载失败（页面开着时服务升级、旧分块已不存在，或网络中断）时，`LazyBoundary` 就地显示“加载失败，请刷新页面”和刷新按钮，不再让整页卸载。
- 门控：图表工作区时机会列表的读取（汇率、全量排名、汇总数据、市场指标、资金费历史、手动配对）暂停，与工作台一致。
- 替身：`test/perpetual-fake.ts` 加 Binance、Bybit 与 Hyperliquid 的小时 K 线，收盘价由报价基准、交易所偏移与正弦波动生成；Lighter、OKX 不提供，图表显示“不支持”或“更新失败”。
- 测试：`web/test/perpetual/monitor-link.test.mjs` 覆盖图表地址与 hash 路由并存（保留 `#/monitor`、离开时去掉参数、无效链接）；`test/monitor-perpetual-price.test.ts` 覆盖采集器（未运行 503、窗口 / 组合无效 400、两腿就绪、停止写回、新采集器先读缓存、缓存不可用提示）、缓存表（与资金费表互不覆盖、坏行按缺失）与路由的 401/403/404/503/400/423。

#### M-5c 小时收盘缓存与缺口回补

重开价差图、交换多空、切换 3 / 7 / 30 天或刷新页面时，每条腿复用同一份已收盘记录。浏览器按目录给出的完整合约身份保存最多 100 份公开小时线，先从内存或 IndexedDB 恢复，并将恢复的曲线标为「上次缓存」。两腿的合约身份都得到当前目录确认后才读取。上次的采集时间、收盘时间和原币种随数据保留。

页面调用 `POST /api/monitor/perpetual/price-history` 时在 `knownBlocks` 里按完整合约身份传已有的 UTC 日块版本。后端每次续租两腿并返回各腿的状态、覆盖区间和完整区块清单。相同区块省略收盘记录，有变化时发送新增、修订和移出的小时。基准版本已从服务端淘汰时重发受影响的日块。省略 `knownBlocks` 的调用继续收到原有的 `points` 完整快照。等待回补时每 3 秒查询进度，就绪后每分钟续租，轮询不变的数据只交换版本和状态。

服务端缓存重建时，页面按小时保留同一合约仍在 30 天内、尚未重新扫到的旧记录。两段之间可以有缺口，同一天的新旧记录也各自保留原始版本和采集时间。图表标记「上次缓存」，新扫描到的时段以服务端给出的记录为准。读取被拒绝、市场关闭或移除时清除所选两腿的浏览器缓存，临时服务故障时仍可查看已有记录。

采集器优先读取新收盘并回查上一个小时。最近 30 天已经扫过但缺少小时线时，每次只重查一段连续缺口，最长 24 小时。相邻成功修补至少间隔 5 分钟，一轮成功结束后等 6 小时再查仍然缺失的时段。请求失败时保留游标，按原短退避重试。完成的轮次游标和下次可查时间存入现有缓存库，重启后继续。交易所仍没有记录的小时保留断线。回滚可执行 `sudo bash install.sh --version v0.70.0`。

#### M-5b2 / M-5c 结算缺口与同名合约重上（R2，回滚版本 `v0.287.0`）

合约价差的历史排行、范围筛选、展开详情和稳定度图按同一规则核对结算。每条腿按真实结算时间推断历史周期，连续四笔等距的记录可确认一段周期。交界处参考相邻周期，最近一次切换尚未满四笔时，结合已公布的周期和下一次结算时间识别末段。短历史没有可确认的周期时参考相邻间隔。仅推断已见记录之间的缺口。额外结算计入实际收支，不能抵消常规时点漏掉的一笔。以分钟为单位比较间隔，按稳定的秒和毫秒偏移判断缺口归属，累计保留原始时间和真实零费率。

窗口仍取两腿共同截止的左开右闭区间。读取和回补统一优先采用同一代实时报价中有效的结算周期与下次结算时刻，缺项沿用目录值。缺口两侧的秒级偏移一致时优先采用相邻值。24 / 72 / 168 / 720 小时窗口中任一腿缺少中间结算时，该腿累计和双腿净累计为空，状态为 `partial`，不用于该列的数值排名或范围匹配。图表保留原始记录与完整日，不计算缺失日的净额、整体稳定度和累计曲线。初次回补到 32 天或已确认的上市时间后，采集器按历史周期轮流修补，单次不超过 4 天，间隔至少 1 小时。空读继续保留缺口，取得实际记录后重新判断。

服务端在既有缓存的 JSON 中单独保存目录确认的 `listedAt`。八项合约身份不变，上市时间两次均有效且不同时，只清除对应腿的历史和进度。读缓存、后台调度、分页进度、最终应答和重启恢复均核对代次。未提供、非法或未来时间不覆盖已确认值。首次补齐上市时间后，资金费只保留该时刻起的结算，价格只保留该时刻之后的小时收盘。报价按目录观察时刻校验并增量同步上市时间，保留原报价时间。页面同时作废所有使用换代腿的排行汇总和在途请求，隔离内存与 IndexedDB 日块，阻止上代尚未重扫的 K 线回流。报价暂缺日期时，价格页可以接受历史服务从磁盘恢复的新上市时间。

只涉及公开行情、可重建缓存和展示，无配置或数据库结构迁移。恢复 `v0.287.0` 后旧版会忽略新增字段，重新采用旧版的缺口与身份判断。Var 筛选的 15 分钟采样恢复见 [Var 标的筛选](var-screener.md)。

### M-5d1：手续费与滑点设置、持有期情景

**对照**：工作台 `app/perpetual-fee-settings.tsx`、`app/perpetual-holding.tsx`、`lib/perpetual-opportunity.ts` 与 `app/perpetual-panel.tsx`（`qualityBudget` 的存储与跨标签页同步、`fundingScenarios`、执行页签的持有情景、详情证据段的未来 24h 情景、手续费设置面板）（提交 `c84ba27`）。

**范围**（只改页面，不动服务）：
- 手续费与滑点设置：排名表下方的面板，按交易所覆盖 taker 费率、设置双腿往返滑点，「恢复」回到公开费率与默认 0.10%；存进浏览器本地存储（键 `market-monitor:perpetual-quality-budget:v1`，与工作台相同），其它标签页改动时跟随。预算用于排名的扣费价差、平仓测算与手动配对（M-5a 起用默认值）。
- 持有期情景：展开详情「执行」页签在成交校验下方显示，选持有小时数（1 / 4 / 8 / 24 / 72 / 168，资金费模式默认 24、其余 8）与退出残余价差，估算扣费后结果；组件按需加载。
- 资金费排序时，展开详情的证据段多一行「未来 24h 资金费 · 未来 24h 扣费后」（退出价差按入场价差估算）。

**不搬**：质量列、质量依据页签、价差趋势（M-5d2）；机会提醒（同样用预算，留到提醒批次）。

**影响面（R2）**：只改页面；改了 taker 覆盖或滑点后，排名顺序、平仓测算与手动配对的扣费价差随之变化。不碰服务、凭据、交易与数据库。

**回滚**：`sudo bash install.sh --version v0.41.0`，不用改配置；旧版本不读这个存储键，留在浏览器里无害。

**测试计划**：移植工作台 `tests/perpetual-{fees,opportunity,funding}.test.mjs`（只改导入）；替身后端浏览器走查持有情景切换小时数、资金费模式的 24h 情景、设置的修改、存储、刷新保留与恢复，1280 与 390 宽度。

#### M-5d1 实施记录（v0.42.0）

按上面的计划实现，差别与补充：

- 复制：`lib/perpetual-opportunity.ts` 复制为 `web/src/perpetual-opportunity.ts`（未改动）；`perpetual-fee-settings.tsx`、`perpetual-holding.tsx` 复制为 `web/src/PerpetualFeeSettings.tsx`、`PerpetualHolding.tsx`，去掉 `"use client"`、导入改为本地 `.ts`。
- 存储：预算在渲染前同步读取（工作台挂载后读），写回格式同工作台（`{ version: 2, ... }`），只在与已存的值不同时写回（首次渲染不会盖掉其它标签页刚存的新值）；存储事件只认这个键（清空事件忽略，同工作台）。其它标签页改了预算时同本页修改一样收起展开的行（工作台不收起，展开行冻结的排名会与平仓测算、持有情景用两套预算）。
- 持有情景外套 `LazyBoundary`（M-5c 引入），分块加载失败时就地提示刷新。
- 测试：三份移植测试 21 项通过（`web/test/perpetual/{fees,opportunity,funding}.test.mjs`）。

### M-5d2：质量采样与质量依据

**对照**：工作台 `server/perpetual-quality-service.mjs`、`perpetual-quality-history.mjs`、`perpetual-fundamentals.mjs`、`perpetual-positioning.mjs`、`perpetual-positioning-summary.mjs`、`server/perpetual-store.mjs`（`quality_samples`）、`server/perpetual-service.mjs`（质量服务的启停与 `quality` 动作）、`server/monitor-services.mjs`（`PERPETUAL_COIN_IDS`、`COINGECKO_DEMO_API_KEY`）、`lib/perpetual-quality.ts`、`lib/perpetual-quality-cache.ts`、`lib/perpetual-quality-feed.ts`、`hooks/use-perpetual-quality.ts`、`app/perpetual-trend.tsx` 与 `app/perpetual-panel.tsx`（`QualityCell`、`PositioningOverviewCard`、`QualityEvidence`、质量列、「质量依据」页签、价差趋势、`perp-quality-caption`）（提交 `c84ba27`）。

**范围**：
- 服务：采集器内建质量服务（工作台 `createPerpetualQualityService` 与四个依赖模块原样复制），随开关启停、跨开关复用。每分钟从当前报价取一次排名样本（至多 1000 个组合），保留 24 小时，算价差与资金费的稳定度、报价收敛统计；CoinGecko 市值 / FDV 在后台按当前全部可比币种刷新（每分钟检查一次，币种目录缓存 24 小时、行情缓存 30 分钟，每批至多 250 个 id；键可选，无键走公开限额），没人打开页面也照常；Binance、Bybit、OKX、Bitget、Gate 的公开多空账户比只查页面 3 分钟内读过的组合，按交易所退避。页面请求只读缓存的结果。
- 缓存：`perpetual-cache.sqlite` 加 `quality_samples` 表（每分钟一行 gzip JSON，保留 24 小时、至多 1440 行，同工作台），重启后恢复样本。
- 接口：`POST /api/monitor/perpetual/quality`（带页面请求标记）；未运行 503，请求无效 400，其它 500；缓存打不开时回复带 `storageError`。
- 页面：排名表「质量」列（列选择里可开）；展开详情「质量依据」页签（质量判断、多空比概览、基本面、稳定度与收敛统计）；「执行」页签的价差趋势；排名表下方质量资料的读取说明与错误提示。

**不搬**：机会提醒（M-5f）。

**影响面（R2）**：新增一个只读接口和常驻的分钟采样（只用内存中的报价）；开启期间常驻访问 CoinGecko（全部可比币种，缓存过期才请求），按页面读过的组合访问 5 家交易所的公开多空比接口。页面的元素重置改为 `:where`，合约价差整页的边框与内边距随之对齐工作台（见实施记录）。不碰凭据（CoinGecko 键可选、只读环境变量）、交易与 `monitor.sqlite`。

**回滚**：上一版本的 `sudo bash install.sh --version <上一版本>`，不用改配置；旧版本不读新表，留在缓存库无害。

**测试计划**：移植工作台 `tests/perpetual-{quality,quality-service,quality-cache,quality-feed,fundamentals,positioning,positioning-summary}.test.mjs`（只改导入；依赖工作台整体服务与 HTTP 的用例改测本仓库采集器）；本仓库补采集器、缓存表与接口测试。浏览器走查质量列、质量依据页签、价差趋势与读取说明，1280 与 390 宽度。

#### M-5d2 实施记录（v0.43.0）

按上面的计划实现，差别与补充：

- 复制：工作台 `perpetual-quality-service.mjs`、`perpetual-quality-history.mjs` 复制到 `src/vendor/`（只改导入路径），`perpetual-fundamentals.mjs`、`perpetual-positioning.mjs`、`perpetual-positioning-summary.mjs`、`lib/perpetual-quality.ts`、`lib/perpetual-spreads.ts` 原样复制；三个 `.mjs` 补了类型声明（`.d.mts`）。页面的 `perpetual-quality-cache.ts`、`perpetual-quality-feed.ts`、`PerpetualTrend.tsx` 复制到 `web/src/`（类型改从 `src/vendor/perpetual-quality.ts` 导入，去掉 `"use client"`）；`QualityCell`、`PositioningOverviewCard`、`QualityEvidence` 与其常量从 `perpetual-panel.tsx` 搬到 `web/src/PerpetualQuality.tsx`。
- 服务：`src/monitor/perpetual.ts` 的质量服务随监控开关启停，开关反复切换时复用同一实例与样本；工作台在事件循环 p99 超过 80ms 或 CPU 超过 160% 时推迟 CoinGecko 与多空比请求（`shouldDeferAuxiliary`），本仓库采集器没有这两项负载指标，固定为不推迟；工作台诊断接口里的质量指标未搬。缓存库打不开时工作台不建质量服务，本仓库照建、只存内存。
- `perpetualQualityEnv` 读取 `PERPETUAL_COIN_IDS`（JSON，币种到 CoinGecko id 的覆盖）与 `COINGECKO_DEMO_API_KEY`。两项均可省略，映射无效时忽略并记录一行日志。修改 `/etc/trading-platform/environment` 后，用当前版本的安装脚本执行 `sudo bash install.sh --version "$(cut -d' ' -f1 /opt/trading-platform/current/VERSION)"`，安装器会重新生成 `/opt/trading-platform/market.env`。只改这两项时，仅重启行情服务。键只进 CoinGecko 请求头，不进日志、错误、接口回复与状态页。命令行导入与页面导入只读取代理白名单，CoinGecko 密钥只交给行情服务。
- 缓存：`perpetual-cache.sqlite` 加 `quality_samples`（`loadQualitySamples` / `saveQualitySample`）；缓存库打不开时质量服务照常运行、样本只存内存，接口回复带 `storageError`，页面读取说明下方显示。
- 接口：两种已知的请求校验错误（组合无效、超过 30 个）回 400，其它异常回 500（工作台的 HTTP 层把动作抛出的错误都回 400）；带页面请求标记与登录，同其它合约价差接口；未配置 404，关闭 423，未运行 503。
- 页面：`use-perpetual-quality.ts` 按本仓库的 `api()` 改写（12 秒超时，401 时转登录，失败时把服务给的原因加进提示），回复格式校验同工作台；只在排名视图、展开详情或工具面板打开、或开了「质量」列时请求。质量单元格点击直接打开该行的「质量依据」页签；价差单元格的提示带「较 1h 均值 … bp」。价差趋势外套 `LazyBoundary` 与按需加载。
- 样式基线：`monitor.css` 的元素重置原写成 `.monitor-desk *`（特异度一个类），又在合约价差各样式文件之后加载，压过了这些文件里所有单类规则的内边距、外边距与边框（M-4b 起就如此，质量依据各卡片最明显）；工作台用 Tailwind v4，重置在 `@layer base` 里，任何非层规则都胜过它。改为 `:where(.monitor-desk) *`（特异度 0）。只换这一行、其余不变，前后各构建一次对比计算样式：Anthropic、原油、海力士三页唯一变化是 `td small` 的 `margin-left: 9px` 恢复生效；合约价差页（排名、展开后四个页签、工具面板、范围筛选、全部报价，1280 与 390）每个状态有 16–32 个类变化，都是工作台同名规则重新生效——面板左右内边距（1280 为 20px、390 为 16px）、刷新与视图按钮和搜索框的 1px 边框、工作区导航下边线、展开详情提示条的内边距与上边线、已结算资金费的分隔线、成交校验 / 平仓测算卡片的内边距与边框、手动配对卡片的边框与上下外边距、范围筛选字段区的分隔线与间距、全部报价表外框、合约行小字左缩进 9px。展开详情里「创建价差图表 · 资金费稳定度」按钮因此带边框，与工作台相同（同为 `perp-refresh`）。
- 替身：`test/perpetual-fake.ts` 加 CoinGecko 与多空比替身（BTC、ETH 有基本面；Binance、Bybit 有多空比；OKX 无数据；DEX 显示未接入）。
- 测试：移植 `test/perpetual/{quality,quality-service,fundamentals,positioning,positioning-summary}.test.mjs` 与 `web/test/perpetual/{quality-cache,quality-feed}.test.mjs`（只改导入；`quality-service` 里一处用例把工作台的报价表读写换成本仓库的 `saveContractMetrics` / `loadContractMetrics`，见文件头）；工作台依赖其整体 HTTP 的用例（如“quality POST retains shared HTTP authentication”）不搬，由 `test/monitor-perpetual-quality.test.ts` 改测本仓库采集器、缓存表与接口。
- 启动时的空分钟：本仓库关闭时清空报价、重启后不恢复报价（工作台从 `market.sqlite` 恢复），恢复样本结束时取的那一分钟是空样本，第一个有效样本要等下一分钟；不影响统计（这段时间本来就没有报价）。
- 单份来源：`perpetual-spreads.ts`、`perpetual-fees.ts`、`perpetual-types.ts`、`perpetual-fx.ts` 只保留 `src/vendor/` 一份，页面与页面测试直接从 `src/vendor/` 导入（早先 `web/src/` 另有一份内容相同的副本，已删除）；更新工作台版本时只换这一份。

### M-5e1：模拟与手工持仓跟踪

**对照**：工作台 `server/perpetual-paper-service.mjs`、`server/perpetual-paper-store.mjs`、`lib/perpetual-paper.ts`、`server/perpetual-service.mjs`（paper 的建立、启停、`paper.check()` 与 `paper` 动作）、`server/monitor-services.mjs`（打开 `perpetual/paper-positions.json`）、`app/perpetual-paper.tsx`、`app/perpetual-paper.css`、`app/perpetual-exit.tsx`（「模拟仓位 / 手工登记已有持仓」与登记按钮）、`app/perpetual-panel.tsx`（「持仓跟踪」工作区、`perpView=positions`、登记后切到持仓跟踪）、`lib/polling.ts`、`lib/read-activity.ts`（提交 `c84ba27`）。

**范围**：
- 服务：采集器内建持仓跟踪服务（工作台三个文件原样复制）。至多 20 个活动、100 个已结束（保留 30 天）；开启期间每分钟用内存中的买卖一估算每个活动持仓的净收益（报价新鲜、两腿连接在线、来源时间相差不超过 5 秒才算有效），记最差观测、目标触达与超时，5 分钟一个采样点（活动至多 288 个、结束后压到 12 个）。不读交易账户、不下单、不联网；资金费只用手工登记的净额，跨结算时点提示核对。
- 存放：数据目录 `perpetual-paper-positions.json`（工作台为 `<模块数据>/perpetual/paper-positions.json`，格式相同，`{ version: 1, revision, positions }`，1 MB 上限，600，先写临时文件再改名，写入串行、按 `revision` 乐观并发）。启动时同步读取并按工作台的 `validatePerpetualPaperState` 校验；文件坏了或过大时持仓跟踪不可用（页面写明原因），不覆盖原文件。
- 接口：`GET /api/monitor/perpetual/paper`（读）与 `POST`（`create` / `update` / `close` / `delete`，带页面请求标记）；状态码沿用工作台（无效 400、版本冲突或登记编号复用 409、记录不存在 404、写盘失败或不可用 503），其余同其它合约价差接口（未配置 404、关闭 423）。登记带 `requestId`，丢失应答后重试得到同一条记录。
- 页面：工作区导航加「持仓跟踪」（地址 `perpView=positions`）；展开详情「平仓与跟踪」页签恢复「模拟仓位 / 手工登记已有持仓」切换、目标净收益、最长持有时间、开仓时间与登记按钮，登记成功后切到持仓跟踪；持仓跟踪工作区：活动持仓卡片（当前一档估算、费用、资金费核对提示、最差观测、核验平仓盘口）、更新资金费与参数、登记平仓、停止跟踪、已结束记录与分页、删除；每 5 秒读一次，写入时让在途读取失效（L089），版本冲突时保留输入并可载入最新版本。

**不搬**：工作台 `hubChanged()`（工作台外壳的跨模块刷新通知，本仓库没有）；从工作台导入持仓记录（M-5e2）；机会提醒（M-5f）。

**影响面（R2）**：新增一个写本地文件的接口（只写数据目录里这一个 JSON，服务进程是唯一写者），与交易、凭据、`config.json`、`monitor.sqlite` 无关；常驻的分钟观测只读内存报价。页面新增一个工作区，平仓页签多出登记表单。

**回滚**：`sudo bash install.sh --version v0.43.0`，不用改配置；旧版本不读 `perpetual-paper-positions.json`，文件留在数据目录无害，再升级时原样读回。

**测试计划**：移植工作台 `tests/perpetual-paper.test.mjs`（只改导入；依赖工作台 HTTP 的用例改测本仓库接口）；补采集器接入（启停、分钟观测、连接在线判定）、存放（同步读取、坏文件不可用且不覆盖、原子写）、接口（登录、请求标记、状态码、关闭 423）。页面在替身后端上走查：登记模拟与手工持仓、切到持仓跟踪、更新资金费、登记平仓、停止、删除、两页面版本冲突，1280 与 390。


#### M-5e1 实施记录（v0.44.0）

按上面的计划实现，差别与补充：

- 复制：工作台 `lib/perpetual-paper.ts` 原样复制到 `src/vendor/`，`perpetual-paper-service.mjs`、`perpetual-paper-store.mjs` 只改导入路径，补了 `.d.mts`（`getQuote` 用采集器自己的报价类型，同 `perpetual-depth.d.mts`）。exit、fees、spreads、types 四个已有副本核对过与工作台一致。
- 存放：`src/monitor/perpetual-paper-store.ts` 同步打开（`statSync` / `readFileSync`，不建目录也不建文件，文件不存在即空状态）；保存照工作台（校验、1 MB 上限、写 `.tmp`（600）后改名、失败删临时文件），另外写之前先删掉残留的 `.tmp`，免得它的宽权限经改名带到正式文件。坏文件或过大：持仓跟踪不可用，原因写在页面上（「持仓记录无法读取，请修复或恢复 perpetual-paper-positions.json。」），日志记一行，原文件不动，监控其余部分照常启动。
- 服务：`src/monitor/perpetual.ts` 建采集器时一并建持仓服务，随开关启停（停止纳入 `settled()` 的等待），停了可以再启动（工作台从不重启），持仓状态在采集器生命周期里保留；连接在线判定同工作台（该交易所有 `readyState === 1` 的连接）；`paper.check()` 挂在广播计时器上（服务内部按分钟节流）。采集器没在运行时写入回 503「合约价差采集未运行，开启后再登记或修改持仓」（工作台仍允许写；这里只会出现在启动空档或正在停止，开关关掉时接口先回 423），读取不拦，回 `running: false`。分钟观测写盘失败不打断广播，日志在开始失败和恢复时各记一行（工作台不记）；持仓服务的 `metrics()` 没接到状态页（本仓库没有工作台的诊断动作）。持仓跟踪属于合约价差监控，开关关掉时接口回 423，页面换成关闭提示，记录也看不到（文件不动，开启后照常读回）。
- 接口：服务给的 400 / 404 / 409 / 503 原样回（code 依次为 `invalid_request` / `not_found` / `conflict` / `unavailable`）；平仓计算器的输入检查抛的是不带状态的普通 Error，按工作台回 400；其它异常回 500「持仓记录处理失败」。报错格式为本仓库的 `{ code, message }`（工作台为 `{ error }`）。
- 页面：`PerpetualPaper.tsx` 与 `PerpetualExit.tsx` 的请求改走 `api()`（写入带页面请求标记，401 转登录，失败显示服务原因，409 照旧标记冲突）；去掉 `hubChanged()`；盘口测算用 `React.lazy` 加 `LazyBoundary`。轮询复制工作台 `lib/polling.ts` 为 `web/src/polling.ts`，宿主读权限按本服务独立打开的语义固定（同 `read-activity.ts`）。打开持仓跟踪时行情推送暂停（工作台的 `marketActive`）；工作区地址带 `?monitor=perpetual&perpView=positions`，回到「发现机会」或进入空的图表工作区时去掉（本页的链接规则，`monitor-link.ts` 的 `perpetualWorkspaceLink`，建在工作台的 `perpetualWorkspaceUrl` 上）；登记成功切到持仓跟踪不改地址，同工作台。
- 测试：移植 `test/perpetual/paper.test.mjs`（15 项，只改导入；依赖工作台 HTTP 的一项删去；其中两项存放用例只验证工作台的异步存放副本）与 `web/test/perpetual/polling.test.mjs`（去掉 quote-service 的三项）；`monitor-link.test.mjs` 加持仓跟踪地址；新增 `test/monitor-perpetual-paper.test.ts`（存放的空、坏、过大、原子写与 600 权限、残留临时文件、目录不可写时不改文件与内存；写盘失败与恢复各记一行日志；采集器启停、分钟观测、连接断开时观测无效；接口的登录、请求标记、各状态码、未配置 404、关闭 423、`requestId` 重试幂等）。

### M-5e2：从工作台导入持仓记录

**用户可见的变化**：设置页「从工作台导入」的预览多一行“合约价差持仓记录”：工作台有多少活动 / 已结束的记录、本服务已有多少、其中多少是新的、能否导入及原因；行情监控一节多一个勾选项“同时导入持仓记录”。命令行 `sudo bash install.sh --import-workbench --monitor-paper`（须和行情监控一起导入，可与 `--monitor-alerts`、`--monitor-variational` 同用）。只导入持仓记录时不改配置、不重启：运行中的服务在下一次检查（约 1 秒内；采集关闭时在下次开启时）载入；同时启用或补全行情监控时照常改配置并重启，服务启动时载入。

**来源**：工作台 `<工作台数据目录>/modules/monitor/perpetual/paper-positions.json`（`server/perpetual-paper-store.mjs`，`monitor-services.mjs` 传入 `modules/monitor/perpetual`）。照 M-3d-2：由以 `modules/monitor` 目录属主身份、空环境运行的子进程读取，只读普通文件（符号链接不跟随），不超过 1 MB（工作台自己的上限）；不是凭据，不要求 600。内容须通过工作台的 `validatePerpetualPaperState`。没有文件 → “工作台没有持仓记录”。

**取舍**（合并规则）：按记录 `id` 合并，本服务已有（含待载入的）同一 `id` 跳过（重复导入幂等）；已结束且超过 30 天保留期的不导入（服务下一次检查也会删掉）；导入记录的 `requestId` 与本服务已有的冲突时去掉它的 `requestId` / `requestFingerprint`（只用于工作台页面的重试幂等）。合并后活动超过 20 个或已结束超过 100 个时整批不导入并说明（不挑一部分，免得用户以为全部到了）；没有新记录时跳过（“本服务已有这些记录”）。

**写入（保持唯一写者）**：本服务的 `perpetual-paper-positions.json` 只由服务进程写（M-5e1）。导入不碰它：记录经标准输入交给以数据目录属主身份、空环境运行的 `src/monitor/perpetual-paper-import-writer.ts write`，它复核内容、读主文件与已有待载入文件按上面的规则预检，写待载入文件 `perpetual-paper-positions.import.json`（600，先写临时文件再改名；已有待载入文件时与之合并）。`inspect` 只输出计数与 `id`（预览算“新的有几条”用）。顺序：账本 → 档位 → token → 持仓记录 → 配置；写失败时前面已写的保留、配置不改。

**服务载入**：
- 认领：每次载入先把待载入文件改名为 `perpetual-paper-positions.import.loading.json`，之后的读取、删除、改名都只对它做。这样载入期间写入方新放的待载入文件是另一个文件，不会被这次载入删掉或改名（审查 P2），留给下一次载入；重复的记录按 `id` 跳过。中断留下的认领文件优先于新的待载入文件处理。
- 启动时：`openPerpetualPaperStore` 读完主文件后，依次处理中断留下的认领文件和待载入文件（各至多一次）。每个都按同一规则合并（先去掉已结束超过 30 天的记录，`revision` + 1），写主文件后删除。
- 运行中：采集器在广播计时器上看到待载入或认领文件时，先停持仓服务（排空写入队列），再合并、写主文件、删除认领文件，然后用存放的新状态重建持仓服务，并按原状态启动；期间的页面写请求等它完成。采集关闭时不载入，下次开启时载入。
- 载入时超限（导入后页面又登记了持仓）或文件无效：不合并，认领文件改名为 `perpetual-paper-positions.import.rejected.json` 保留（已有同名的覆盖），日志记一次原因，主文件不变。
- 写主文件失败（如磁盘满）或认领失败：不改名，文件保留，日志记一次；同一文件在服务重启前不再重试，重启后再载入。删除认领文件失败时同样等到重启（记录已在主文件里，再载入时都跳过）。在此之前，新的导入也留着不载入。

**页面请求**：`POST /api/import` 新增 `monitorPaper: true`，须和 `monitor: true` 一起发（同 `monitorVariational`）；本服务配置没有合约价差（`monitor.perpetual`）且本次也不补上时跳过并说明。

**影响面（R3：唯一写者边界）**：root 导入助手与安装脚本多读工作台一个文件，降权子进程多写本服务数据目录一个待载入文件；服务进程多了载入待载入文件并重建持仓服务的路径。主文件仍只有服务进程写。不碰交易、划转、凭据、`monitor.sqlite`、配置格式。

**失败与回滚**：读不到或不合格时只跳过持仓记录，其它所选内容照常导入。回滚 `sudo bash install.sh --version v0.44.0`：旧版本不认 `monitorPaper` 与 `--monitor-paper`，也不读待载入文件（留在数据目录无害，再升级时载入）；已载入的记录在主文件里，格式不变。

**测试计划**：来源读取（缺失、过大、符号链接、坏 JSON、校验失败）；合并规则（新记录、同 id 跳过、过期已结束不导入、requestId 冲突去掉、超限整批不导入、无新记录跳过）；写入子进程（复核、拒写符号链接与他人文件、与已有待载入文件合并、600）；服务载入（启动时载入、运行中载入并重建、采集关闭时不载入、超限改名保留、载入期间的写请求等待）；导入助手与命令行的接线、请求校验；`deploy/test-install.sh` 的参数检查；页面勾选与请求体。

#### M-5e2 实施记录（v0.45.0）

按上面的计划实现，差别与补充：

- 存放：合并规则（`planPerpetualPaperImport` / `mergePerpetualPaperImport`）放在 `src/monitor/perpetual-paper-store.ts`，写入方与服务载入共用。计数不含已结束超过 30 天的记录（服务下一次检查也会删掉），但它们的 `id` 仍算“本服务已有”，免得同一记录被再导入；合并时先去掉它们，`requestId` 冲突只对照留下的记录。
- 载入：每次先把待载入文件改名为 `perpetual-paper-positions.import.loading.json` 认领（审查 P2：原先读完再删，删到的可能是写入方刚换上的新文件）。结果分三种：载入（条数、没有可载入时的原因、是否删掉认领文件）、改名为 rejected（超限或无效）、暂不载入（写主文件或认领失败，保留文件，服务重启后再试）。不能删、不能改名、不能写的文件记为 `stuck`，同一文件在重启前不再每秒重试，日志只记一次。打开时依次处理中断留下的认领文件和待载入文件，`opened` 是结果数组，`src/service/monitor.ts` 逐条记日志。
- 采集器：`start()` 先看有没有待载入文件，有就由载入流程在合并后启动重建的持仓服务；广播计时器上载入与 `check()` 在同一条链里，不并行。`stop()` 在载入进行中时等它结束再停下它建的服务（除非已再次开启），并纳入 `settled()`。页面写入在载入进行中时等它结束，再交给重建的服务。`adoptPending` 抛出的异常按“暂不载入”记日志。
- 写入方：`inspect` / `write` 读主文件和待载入文件时，先去掉待载入文件里主文件已有 `id` 的记录再计数（审查 P3）。`write` 用 `mergePerpetualPaperImport(主文件, 待载入 + 新记录)` 模拟服务载入，通过才写；待载入文件的 `revision` 每写一次加一。
- 导入助手与命令行：版本检测照 M-3d-2，看已装版本的源码里有没有 `readWorkbenchPaper`。页面与命令行的结果行以写入方实际写入的条数为准，与预览不一致时也照实说明。
- 页面：勾选项“同时导入持仓记录”与“同时导入 Var token”按是否须同时勾选启用或补全行情监控，分别写“随行情监控一起重启后载入 / 生效”或“不重启服务”（审查 P3）。
- 测试：`test/monitor-paper-import.test.ts`，覆盖来源读取、合并规则、写入方、服务打开时载入、认领、写主文件失败、过期与计数、计划、导入助手、命令行；`test/monitor-perpetual-paper.test.ts`，覆盖采集器载入，以及载入挂起时的页面写入、停止与重开；`test/import-form.test.ts`，覆盖请求体与确认框；`deploy/test-install.sh`，覆盖 `--monitor-paper` 的参数检查。审查记录见 `docs/reviews/2026-11-15-monitor-m5e2.md`。

<a id="market-service"></a>

## 公开行情进程与交易执行（R3，v0.67.0）

此版本将公开盘口订阅和行情历史回补交给独立的本机服务。用户会话、账户推送、私有订单与成交查询、风控和实际发送继续由执行面负责。行情服务重启期间，原委托按原交易所编号核对。新单只采用仍在有效期内且身份匹配的报价，独立取得的新鲜交易所报价也须通过发送检查。

影响面包括行情监控、原油与海力士和 Ondo 的公开行情、组件安装激活和回滚。替身验收将在订单已受理后中断行情进程，核对旧单、迟到行情和恢复后的新报价。首次切换涉及执行程序升级，需要一次有序重启。回退目标为 v0.66.0。账户锁、凭据以及执行账本继续归执行服务所有。

### 行情监控的读取与恢复

永续合约目录每份 HTTP 应答最多读取 8 MiB。行情服务按响应头及解压后的实际字节检查，超限时取消本次读取。Bitget 的 USDT 或 USDC 产品目录只要有一份超限，采集器就保留上轮两个产品的目录、报价和订阅，30 秒后重试。单个产品暂时返回 HTTP 错误时仍可采集另一产品。Binance 和 Aster 的可选资金费附表失败时，合约目录照常更新。Bybit 每页最多收下请求的 1,000 条合约，续页游标最多 4,096 个字符，异常页使本轮目录刷新失败。这项读取变更可用 `sudo bash install.sh --version v0.194.0` 回滚。

行情监控开关、页面和 SSE 接口继续使用原地址。开启合约监控后，行情服务负责发现 11 家交易所的合约、订阅和重连，并向执行服务发送目录及报价。关闭监控会取消订阅，最后一个订阅关闭后释放交易所连接。详情页请求公开深度时只传合约身份，仓位、成本和手续费在执行端估算。Variational 的公开行情与预测资金费由行情服务读取，保存 token、验证私有会话和读取认证标记价由执行服务处理。

Anthropic 的每条腿用自己最后持久化的收盘记录决定回补起点。原油与海力士的 K 线和双腿结算资金费也从现有检查点续读。执行服务计算需要补齐的时间窗口，行情服务完成该窗口的多腿并发读取、分交易所分页、限流和收盘检查。执行服务合并回包并写入原有的 `monitor.sqlite`。合约指标、资金费和成交价历史沿用 `perpetual-cache.sqlite`，纸面持仓沿用原 JSON 文件。行情进程重启时，上次已经提交的历史记录继续作为下轮的起点。

页面可保留最后一次观测的价格。执行用买一和卖一分别追踪提供该侧行情的交易所连接与原始时间，取两侧较早时间判龄。断开盘口连接会立即撤销那条连接提供的盘口；行情服务断连或更换后，两侧都须收到有效的新行情才能重新作为推送盘口使用。没有交易所时间的行情只用于展示。三组监控报价在行情服务断开后标为快照，历史回补和 IPC 接收不会刷新盘口时间。

`test/market-monitor.test.ts` 在本机套接字上核对了多页 K 线与结算记录、从已落盘的检查点重开、私有 token 的传递范围、合约身份校验与盘口深度估算。断连覆盖了同一交易所的盘口连接关闭但另一条行情连接在线、行情服务替换后重放旧价、没有来源时间的报价，以及恢复后的新盘口。这些检查使用替身交易所。

原油 15 分钟 K 线每次向行情进程提交最多 14 天，单腿至多 1,344 根已收盘 K 线。执行服务把该段的记录与下一段起点在同一事务内写进 `monitor.sqlite`，然后继续下一段。交易所确认的空段也会推进起点，单腿记录保留到另一腿补齐。分页、连接或写入失败后从最后提交处继续，日常刷新续读新收盘并复核上一根，小时轮只请求一个旧缺口。回补尚未完成，或最近一天没有同时收盘的双腿记录时，图表显示快照。Bitget 只支持页码，执行服务每次领取一页已核验的结算记录，先把连续覆盖范围更新到原有合约缓存，再请求下一页。行情进程重启后按已保存覆盖决定待补区间，交易所仍可能需要从第一页读取以定位旧区间。

断连后，海力士的 Hyperliquid 对比行在执行端直接使用已存报价，保留价格和原时间并清空实时资金费，先前缓存的在线对比行也会失效。Variational 的公开资金费继续区分访问被拦截、传输缺少 Python 和请求超时。以上情形由 `test/market-monitor.test.ts` 的本机套接字测试覆盖。

## 行情服务内的共享读取（R2，v0.68.0）

原油卡片、原油与海力士的交易所对比和合约监控采集器都在同一个行情进程里，此前各自读同样的公开接口。`src/monitor/shared-reads.ts` 让它们共用三项读取，页面内容、告警口径和接口不变。回退目标为 v0.67.1，配置和数据不用改。

2026-12-06 补验了两个生命周期。单次原油读取取消时，会立即结束对共享 `fundingInfo` 的等待，其他读者仍可取到结果。行情服务关闭时中止共享请求及金油 `exchangeInfo` 读取。资产账本的公共报价独立使用 12 秒超时，超过 2 MiB 会取消正文并重新读取下一份有效响应。[行情共享测试](../test/monitor-shared-reads.test.ts)、[资产共享测试](../test/asset-shared-reads.test.ts)

- **Binance 资金费周期表**（`fundingInfo`）：原油卡片和海力士对比行共用一份，60 秒内不重复请求（v0.306.0 起由 15 秒延长至 60 秒以节省共享资金费桶配额），同时到达的读取合并为一次。普通读取失败（如 500）不保留，下一次读取重新请求；触发 HTTP 403 时进入独立资金费 WAF 冷却期（见文末）。
- **Hyperliquid xyz 合约上下文**（`metaAndAssetCtxs`）：Anthropic 卡片和两个市场的对比行共用同一份应答及其收到时刻。各读取方自己声明能接受多旧的应答：Anthropic 卡片 2 秒，对比行 5 秒（与原来的缓存时长相同）。被交易所拒绝时，各读取方照原来的路径失败。
- **Binance 标记价与资金费**（代替 `premiumIndex`）：原油卡片和海力士对比行先看合约监控采集器有没有这个合约的推送。只有同时满足下面的条件才使用推送，否则照旧读 `premiumIndex`：不在 Binance 429/418 冷却内；合约乘数为 1；标记价的来源时刻在 6 秒内且不晚于本机时间；资金费率和下次结算时刻齐全，并且与标记价来自同一次推送。两条腿必须都满足，不混用推送和 REST。合约监控没有开启时没有推送，行为与 v0.67.0 相同。

上面的结果只用于监控页面和告警。原油、海力士自动开平仓的盘口来源见 [oil.md](oil.md) 第 12 节，这次没有改。

**有意没有合并的读取**

- Bybit、OKX、Bitget、Gate、Lighter 的对比行仍然自己读 REST：这些行的解析依赖各所的合约元数据（合约面值、报价币种、结算周期），采集器的推送不带这些字段，换过去不等价。
- 采集器发现合约时读的 `fundingInfo` 和 `exchangeInfo`（在 `src/vendor` 的采集器里）、海力士结算资金费历史、合约指标读取器、Lighter 与 Gate 的合约目录各有自己的缓存和失败处理，重复请求的频率是分钟级，这次不动。
- Anthropic 卡片没有改用采集器数据：它需要指数价和两腿同一时刻的上下文，采集器是否给出等价字段没有核实。

**测试**：`test/monitor-shared-reads.test.ts`（资金费周期表共用与失败不保留；推送在 6 秒内时代替 `premiumIndex` 且结果与直读一致，七种不满足条件的情形和冷却期内回退；xyz 上下文按 2 秒和 5 秒各自判断、被拒时的状态）。这些检查使用替身交易所，没有连接真实 Binance 和 Hyperliquid。

## 多交易所对比的公开报价缓存

原油和海力士的多交易所对比按市场与交易所，在现有的 `monitor.sqlite` 中各保留一份最近核实的公开报价。记录包含双腿合约、计价币、价格、价格口径，以及取得的预测资金费、结算时间和资金费来源时间。价差、溢价和年化仍从这份双腿报价计算。相同观测只写一次，同一来源时间的修订可以更新。Binance 原油与 Hyperliquid 海力士的价格继续直接用主采集器已保存的报价。

重新打开服务后，首次查看可先看到标为“旧”的快照，后台共享一次双腿读取。正常运行时，15 秒内各页面共用同一轮公开报价。来源过期、行情连接断开或刷新失败时保留原时间，页面按快照展示。监控关闭期间接口仍回 423，重新开启后重新核实。仅有人查看的交易所触发读取。

Variational 的公开标记价和公开预测资金费可以保存。凭据可用时优先请求认证标记价，此类报价只在当前会话版本的内存中短时复用。认证不可用时使用公开报价，必要时显示已有公开快照。执行盘口和告警继续读取各自的采集源。回退至 v0.70.2 后，原版本会忽略新增的状态键。

## 三组价差图的浏览器 K 线缓存

Anthropic、原油、海力士的价差图会在当前站点的浏览器中保存已收盘的各腿行情。打开监控、回到该市场或刷新页面时，已有行情先按采集时间显示。浏览器每分钟向平台核对分段版本，未变化的历史不占用 K 线回包，新增收盘、早期缺口和同一时刻的价格修订会更新图表。平台仍从原有的 `monitor.sqlite` 恢复原始记录。

1 周和 1 月窗口各包含额外 21 天的指标预热。最近一分钟内平台已确认行情正常且尚未跨过原生收盘时刻时，缩小范围或切回已经看过的市场会直接使用缓存。手动刷新、重新载入网页、故障后的重试和到期检查都会向平台核实。扩大范围时先保留原图，区间均值和日期仍按当前实际展示的范围计算，缺少的历史到达后一起切换。停采、离线或读取失败时，页面显示已保存数据的来源时间。监控已关闭、没有配置或会话失效时隐藏对应图表。报价和盘口继续按各自的实时路径读取。

现有 `GET /api/monitor/<市场>/candles` 与 `days` 参数仍返回原格式。页面带 `known` 参数时，服务按固定 UTC 周匹配缓存，返回原窗口的元数据及变更记录。原油以最后共同收盘为窗口终点，Anthropic 的换算继续使用当前服务配置的股数。可回退至 v0.70.0，配置和历史库均可沿用。

## 合约价差工作台功能补齐

对照工作台 `7745181` 的 `modules/monitor/app/perpetual-panel.tsx` 与永续合约服务。本次按 R3 实施。使用入口为“行情监控 → 合约价差”，复用现有盘口、历史图表和持仓跟踪。机会列表补齐组合自选、屏蔽、报价健康与后台净价差提醒；服务端保存的工作台提醒规则通过设置页与命令行导入。

行情提醒由执行服务持有，生产行情沿用拆分服务的边界。导入失败须可重试并保留已保存的数据。回退目标为 v0.102.0，旧版继续读取原有配置与持仓记录。

自选、双向组合屏蔽和列设置可在「监控工具与设置 → 迁移浏览器偏好」从原浏览器复制。服务端提醒规则在「设置 → 从工作台导入」载入。机会提醒在页面关闭后继续运行，每次观察和投递前都核对两腿当前连接与盘口时间。规则可查看近 24 小时投递状态及人工核对记录。报价健康展示行情进程的连接、报价时效和负载。

## 股票类合约跨所配对

**本轮修订范围（R2，回滚 v0.139.0）**：核对清单生成前确认 Bybit 目录已取完。对按每股配对的实时行情，排名在已有的新鲜度与币种核对后检查每股口径冲突，保留具体组合和报价依据供复核。影响限于监控排名和清单维护，无配置或数据迁移。

**起因**：合约价差页的排名里没有 SOXL。采集器把各所标为股票、ETF、RWA 的合约都归成平台独立标的（如 `GATE:STOCKS:SOXL`），只有 Bybit 上的 SNDK、NBIS、GPRO、IONQ 与 rh-Lighter、Entropy 手工核对过的名单按 `EQUITY:<代码>` 配对；Bitget 的 RWA 合约在发现阶段就丢弃。SOXL 在 Binance、Bybit、OKX、Bitget、Gate、Aster、Lighter、rh-Lighter 都有永续，却配不出任何组合。

**用户可见的变化**：合约价差页的价格套利、资金费套利排名里多出股票与 ETF 的跨所组合（本次核对通过 301 只），类别为「股票」；港股、韩股、A 股显示各所常用的名字（XIAOMI、SKHYNIX）；一腿在 rh-Lighter 或 Entropy 的组合仍显示为「未分类」（这两处的合约目录不带类别字段，沿用原样）。Bitget 多采约 270 个股票合约的盘口。没有通过核对的合约照旧只在「全部报价」里单独一行。

**做法**

- 一个合约归到 `EQUITY:<代码>` 需要两个条件同时成立，任一不成立就保持隔离：
  1. 该所当前的官方目录仍把它标为股票类：Binance `TRADIFI_PERPETUAL` 且 `underlyingType` 为 `EQUITY`、`HK_EQUITY`、`KR_EQUITY`、`CN_EQUITY`；Bybit `symbolType` 为 `stock` 或 `ETF`、有 `marketRegion`、`underlyingTicker` 与核对时记下的一致且不是预上市；Aster `symbolType=1`、`underlyingSubType` 含 `STOCK` 或 `ETF` 且不含 pre-launch；OKX `instCategory=3`、`ruleType=normal`、`ctMult=1`、合约名就是「`ctValCcy`-结算币-SWAP」；Gate `contract_type=stocks` 且 `is_pre_market=false`；Bitget `isRwa=YES` 且在 USDT 合约目录里；Lighter 与 rh-Lighter `funding_premium_multiplier=50`、`multiplier=1`、`quote_multiplier=1`。Entropy 的目录没有类别字段，只有条件 2（见已知局限）。
  2. （交易所，合约名）在核对清单 `src/vendor/perpetual-equities.mjs` 里。清单按合约放行，不按代码：同一只股票后来新上的别的计价币合约（如 Bitget 的 USDC 合约）不在清单里，保持隔离，重新核对后才配对。
- 清单由 `scripts/perpetual-equities.mjs` 生成：读 9 家交易所的公开目录与价格（买卖一档的中间价；Lighter、rh-Lighter 的目录接口不带盘口，用标记价），按代码分组。一个代码要进清单，须在给出官方类别**和**上市地区的交易所（Binance、Bybit、Aster）有记录、各所标注的地区一致、至少两家交易所的价格相对中位数偏离不超过 3%（只有两个报价时，以较低价格为基准，较高价格最多是它的 1.03 倍）；只有通过的那几个合约进清单。每股口径不一致（按 0.1 股、按市值计价）或同名不同标的会远超 3%。
- 归并规则：Bybit 的官方 `underlyingTicker` 是分组依据。与加密货币重名的代码（Bybit 的 `AMDSTOCK`、`BBX` 分别对应 `AMD`、`BB`）按它归并，别的交易所用同一个合约代码（Binance、Aster 的 `BBX`）时归到同一组；Bitget 的 `STOCK` 后缀同样处理。是否同一标的仍由价格决定。港股、韩股、A 股的官方代码是数字（小米 `01810`、海力士 `000660`），页面上的名字改用各所最常用的写法；Bybit 的行在清单里另记官方代码（`XIAOMIUSDT=XIAOMI=01810`），运行时按它确认合约没有换标的。两组不同的标的落到同一个名字时都不放行。各所写法不同、Bybit 的合约代码也对不上的同一只股票，在生成脚本的 `ALIASES` 里人工登记到官方代码，同样要过价格核对；目前一条：Binance、OKX、Gate 的 `GIGADEV` 与 Bybit、Bitget 的 `GIGADEVICE`（`03986`）。
- Bitget 的 RWA 合约没有股票、商品、指数的区分字段，只收清单里的，其余照旧不收。rh-Lighter 与 Entropy 原有的手工名单（每股、加密、Pre-IPO）优先，清单只补充它们没列的合约。rh-Lighter 的 SPCX 从 Pre-IPO 名单移出：该所现在把它放在 RWA 资金费档（`funding_premium_multiplier=50`，Pre-IPO 是 1），Binance、Bybit、Aster 都标为已上市美股且每股价格一致。SHEIN 只有 Bybit 一家给出类别与地区（港股 `00625`），rh-Lighter 上仍留在 Pre-IPO 名单保持隔离，其余五家按清单配对。
- 原有四只 Bybit 美股的手工路径同样只认 `<代码>USDT` 这一个合约。
- 配对后的合约形状与原有四只 Bybit 美股一致（`assetClass: 'equity'`、`multiplier: 1`、`contractUnit: '每股'`）。Aster 的 RWA 吃单费率对配对后的股票合约照旧适用。
- 代码位置：`classifyMarketIdentity` 里的 `equityIdentity`（`src/vendor/perpetual-exchanges.mjs`）、rh-Lighter 与 Entropy 的发现（`src/vendor/perpetual-additional-exchanges.mjs`）。页面没有改动。

**核对结果（2026-11-29 20:51 UTC，周日美股休市，合约照常交易）**：Binance 231、Bybit 297、Aster 126、OKX 219、Bitget 269、Gate 284、Lighter 63、rh-Lighter 36、Entropy 14 个合约，合计 301 只，每只至少两家。其中 28 只只有「Bybit 加一家不带地区字段的交易所」两个合约，同名不同标的只靠这一次价格比对排除。另有 87 个代码至少两家有、但三家锚点交易所都没给出类别与地区，没有核对（多为商品、外汇、指数，也有 SBUX、MS、BIDU 等股票），脚本运行时会列出。唯一未通过的是 ANTA：Bybit 的 ANTA 是美股 Antalpha（约 1.23），Gate 的 ANTA 约 10.48，是另一个标的，两边都保持隔离。随后用 `--check` 复跑，清单无增减。用改后的代码对真实公开目录跑合约发现：SOXL 在 8 家交易所的 9 个合约归到 `EQUITY:SOXL`，各组都至少有两家可配对（rh-Lighter 实际配对 35 个，SHEIN 按上面的规则隔离）。

**维护**：交易所新上的股票合约不会自动配对，页面上表现为“全部报价里有、排名里没有”。重新核对：

```bash
node scripts/perpetual-equities.mjs --check   # 只看与现有清单的差异；需要代理时前面加 NODE_USE_ENV_PROXY=1
node scripts/perpetual-equities.mjs           # 重写清单，随后跑 test/perpetual/equities.test.mjs
```

生成器读取 Bybit 时逐页检查返回码和游标。目录最多 20,000 条、100 页，恰好达到上限且游标为空时算取完。游标循环、格式异常或到限仍有下一页时，两种模式都会报告页数和原因并退出，原清单保留。

**运行时每股口径复核**

- 清单里的合约如出现可验证的目录冲突，例如 Bybit 的官方标的或 Lighter 的乘数变化，在「全部报价」显示当前目录依据，暂停进入跨所排名。相同合约名换成普通加密类别也须重新核对。后续目录重新符合原有每股规格时可恢复。
- 排名先执行原有的在线、新鲜度、两腿最多相差 5 秒、跨币种必须有有效汇率等检查。股票盘口的买卖区域分离且中间价之比达到 `√1.5`（约 1.225）时启动复核。这个值是 1:1 和 3:2 拆股在对数比例上的中点，只用于触发核对。盘口不全时只使用能实际交叉的买卖报价。按标记价排名时，触发依据改用两腿标记价。
- 优先采用各所股票行情附带的指数或预言机价。没有该字段时，盘口排名参考标记价，标记价排名参考双边盘口中间价。参考与参与比较的各侧须由同一条市场记录实际确认，或在场所源时钟上确定更晚。Lighter 主网与 RH 的盘口保留微秒，毫秒和秒级字段按整个时间区间比较。来源区间重叠时，同值重放不会获得新记录的证明；同一字段收到不同值则显示已见价格并暂停组合，直到确定更晚的记录到达。无源时间或旧快照无法证明大价差，恢复需越过该字段留下的水位。
- 各所分别判断先后。盘面的新鲜度仍看较老的一侧，跨所同步仍按本机收包上限核对 5 秒窗口。股票 SSE 增量传递各字段的观测依据。换算为同一计价币后，两所参考价在清单采用的 3% 范围内，盘口大价差也能进入排名。
- 证据不足或参考价也脱离同一每股口径时，只暂停这两个合约的组合。排名旁的「每股报价口径待复核」统计类别与多空方向筛选前的组合，展开后可看到合约、观察倍数以及缺少或冲突的依据。下一轮有效报价回到复核门槛以下，或后续同步的独立参考价重新吻合，即恢复排名。价格证据无法单独确认发生过公司行动。上述判断同样适用于资金费排名。

**已知局限**

- 清单来自单次采样。运行时无法仅凭价格辨认名字和类别都未变、价格又接近的换标情形。生成器上一次核对在周日，美股交易时段复跑仍待实测。
- Entropy 的目录没有标的类别字段。手工的 Pre-IPO 隔离优先，即使误入核对清单也不会按每股配对。其它每股合约沿用清单，运行时用独立的价格证据核对显著偏离。
- 美股休市时各所股票合约的盘口是否照常更新没有逐所实测；盘口停更的一腿按采集器原有的新鲜度规则处理，这里没有另加判断。
- 不在范围内：商品、外汇、指数、Pre-IPO 合约仍按平台隔离；Kraken 的股票合约（`tradfi` 行）仍不采集；Hyperliquid 原生市场没有股票；各所代码写法不同、Bybit 的合约代码又对不上、`ALIASES` 里也没登记的同一只股票，只有同名的几家互相配对（漏配，不是错配）。同一家公司的不同证券分开成组：海力士的 `SKHYNIX`（韩国本地股，Binance 标 `KR_EQUITY`，约 885）与 `SKHY`（Binance 标 `EQUITY`，约 125）各自组内配对，互不配对。
- 股票合约的吃单费率只有 Bitget、Aster、Lighter、rh-Lighter、Entropy 有来源，其余交易所的净价差按费率未知处理，同原有的四只美股。

**测试**：`test/perpetual/equity-catalog.test.mjs` 通过离线目录和独立临时文件核对分页、清单生成、归组、命名、边界与 Pre-IPO 优先级。`test/perpetual/equities.test.mjs` 核对真实适配器的分类、乘数、独立合约及已发布清单格式。`test/perpetual/equity-units.test.mjs` 覆盖目录字段变化、拆股与换口径、可保留的价差、缺失与过期的参考价、汇率换算、增量排名和复核恢复。

**影响面（R2）**：只改公开合约目录的归类与 Bitget 的采集范围，不碰凭据、下单与数据库结构。其它模块按交易所合约名读采集器的盘口（原油、海力士、金油），不依赖这里的标的命名。回滚：`sudo bash install.sh --version v0.127.1`，不需要改配置；回滚后这些合约恢复为平台独立标的，升级期间对股票组合登记的持仓跟踪记录可能因合约身份变化而无法继续估算（未实测），届时删除后重建。

## CrossEx 交易入口

合约价差、资金费排行的入口统一打开 [CrossEx 工作台](crossex.md#统一工作台入口2026-12-30r3)。带合约跳转保留已核对的两腿和方向，即使已有其他在线组合也不会替换带入的选择。手机直达委托区，只读场所直达盘口。跳转不发起交易，目录核对失败时仍可停留在原页重查。

启用 CrossEx 后，合约价差工作区显示直达入口。价格套利、资金费套利的机会表和组合详情可将已核对的同标的等量合约按当前多空方向带入 [CrossEx](crossex.md)。只读场所标注「CrossEx 行情」。Aster USDT 永续可作任一腿，带入后默认普通 Maker 与限价 IOC。Hyperliquid 主盘可作多腿或空腿，按 USDC 结算币还原跨所合约。点击交易入口时先核对行情时效和 [CrossEx 在售目录](crossex.md#从合约价差核对在售合约2026-12-30r2)。目录缺腿时在原组合旁提示缺少的场所和合约，点击重查可重新核验。通过后按原方向跳转，到达后复核目录。监控金额、费率、目标价和账户信息不随链接传递。

CrossEx 稳定资金费与价差预设默认选择 Binance、Bybit、OKX 和 Gate。在预设菜单勾选「含 Hyperliquid」可将主盘加入这两种预设，并启用跨币换算。保留手选范围、搜索、自选和原生跨所入口。

### 主盘合约结算身份（2026-12-24，R3）

- **行为**　Hyperliquid 主盘的 INIT 等合约按监控目录保留计价币和 USDC 结算币。经 CrossEx 在售目录复核后可导入主盘双腿交易。Kraken 等场所的原生币名、结算币、对手币和合约类型也随目录传给入口核对。
- **范围**　修改 `src/vendor/perpetual-stream.mjs` 及类型声明、`src/monitor/perpetual-feed.ts` 的目录换代处理，覆盖采集、增量帧、导入及浏览器测试。沿用原页面、行情时钟、历史价格键和目录复核。
- **失败与回滚**　身份变更撤下旧报价，等待新行情。缺少 Hyperliquid 结算证据、分市场、错标的、倍率不符或报价过期时拒绝带入。无需迁移数据，核清在途任务后可退回已发布的 `v0.369.0`。
- **范围外**　不增加交易场所或交易权限，不改账户、委托、自动规则、跨币折算或采集频率。

远程订阅者先撤下旧合约，再接收新目录。同一推送间隔内完成换约时，即便价格相同也同步新合约的盘口、标记价和资金费时间。[审查和回放记录](reviews/2026-12-24-crossex-contract-identity.md)

## 原生跨所交易入口

支持的同标的 USDT 永续组合可在机会列表或展开详情中带入原生交易页。切换到交易页后重新读取两所可成交盘口。手动和按阈值自动开平仓见 [原生跨所套利](native-spread.md)。

## Bitget 批量快照的资金费结算时间（R2）

Bitget 只有 BTC、ETH、SOL 三个合约走 WebSocket，其余合约靠每 5 秒一次的 `tickers` 批量快照。`tickers` 带资金费率，不带下次结算时间，这些合约在合约价差页的结算倒计时一直显示「待更新」。

批量快照现在同时读取 `current-fund-rate`（不带 `symbol`，一次返回该产品全部合约的 `nextUpdate` 与 `fundingRateInterval`），用它补上下次结算时间，周期也以它为准（合约目录的 `fundInterval` 只在它缺失时使用）。结算时间表每分钟重读一次，表内最早的结算时间已过时每次快照都重读，直到交易所给出新一期。已过的结算时间不写入报价。该接口失败时沿用上一份结算时间表，盘口与费率照常更新。

只多一个公开只读请求，不碰凭据、下单与数据库。回滚到 `v0.206.0` 不需要改配置。[实现](../src/vendor/perpetual-exchanges.mjs) · [测试](../test/perpetual/bitget-funding-schedule.test.mjs)

## 合约价差「资金费套利」可选并入 Variational 与资费稳定性（R2）

在保留独立 `#/var-screener`（OI + 三档点差双低筛选与原生目录投影）的前提下，合约价差页的「资金费套利」模式（`view === "rank" && filters.sortBy === "funding"`）在 `modules.varScreener === true` 时提供「含 Variational」可选开关（默认关闭，偏好持久化于 `tp:perpetual-var-funding:v1`）：

- **纯前端按需合成（零后端/IPC/SQLite/配置改动）**：仅在开启时轮询 `/api/var-screener`（20 秒）与 `/api/var-screener/funding-stats?window=24h|3d|7d`（60 秒，主表优先不抢首屏）；价差模式与关闭开关时零额外请求。
- **命名空间与口径**：严格复用 1:1 加密缩放归一（兼容 `1000PEPE`/`kPEPE`）与已核对 1:1 股票/ETF（`EQUITY:<SYM>`），排除商品/指数/其他/Swap/休市/过期/下架合约；Variational 无实时盘口 WS，不伪造买卖一档，`spreadPercent = NaN`、`netSpreadPercent = null`，默认 `spread.min="0"` 在开启时自动清除（用户自定义范围则展示提示与一键清除）；资金费率跨币（USDC 对 USDT 等稳定币）自动放行并标「跨币结算」。
- **稳定性、点差回本与详情曲线**：支持 `24h`/`3d`/`7d` 稳定度窗口、`全部/样本充足/较稳+/仅高稳` 筛选、「仅看含 Var」开关与 `fundingStability` 表头排序（按当前行方向对齐 `orientedMeanDiffAnn`/`orientedMeanDiff8hPct`，识别「历史反向」「已反转」，非 Var 行与缺稳定度行升降序均置底）；正费差方向展示 Var 点差回本（吃单口径）；点击/展开 Var 行显示 Variational 统计卡、点差回本/稳定度拆解及复用的 15 分钟桶 `SvgPlot` 历史曲线，提供方向保留的「原生套利」跳转。
- **后端 400 隔离**：`partitionMetricPairsForBackend` 彻底剥离 `variational:*` 防止污染 `/api/monitor/perpetual/{quality,funding-history,metrics,scanner-data}`，按需用未下架的 11 所真实报价水合辅助腿（单所外所标 `unsupported`）；`PerpetualChart` 直接拦截 `variational:` 链接。
- **审查与回滚**：[审查记录](reviews/2026-12-09-perpetual-var-funding.md) · 纯前端变更无配置或数据库迁移，回滚至 `v0.226.0`（`sudo bash install.sh --version v0.226.0`）。

## 永续公开行情低延迟无压缩 WS、写时复制合并与无损 `quotePatches` 进程间增量流（R2，回滚基线 `v0.242.0`）

针对现网 4 核机器上 `trading-platform-market` 持续连接 11 所 35 条 WebSocket（约 `7,931 msg/s`、`5,330` 份报价）时单进程占用约 `73%` 单核 CPU（占整机平台总 CPU 过半）及 1Hz 全量 JSON 跨进程序列化引起的主进程事件循环 P99 毛刺，做以下零语义变更的 R2 热路径减负：

- **默认启用无 `permessage-deflate` 低延迟客户端（[low-latency-ws.ts](../src/live/low-latency-ws.ts)、[perpetual-feed.ts](../src/monitor/perpetual-feed.ts)）**：
  - 扩展 `src/live/low-latency-ws.ts` 支持握手自定义 `headers`（严格校验 RFC token 头名、拒绝 CRLF/`\0` 与保留 WS 握手头，命中 `NODE_USE_ENV_PROXY=1` 代理时原样透传给原生 `WebSocket`）、`0x2` 二进制单帧与分片帧独立 `Buffer` 拷贝、`binaryType` 及 `addEventListener`/`removeEventListener`（含 `{ once }` 与离线测试桩回退），导出兼容构造签名的 `LowLatencyWebSocket` 作为 `createPerpetualFeed` 默认 `WebSocketImpl`。
  - 彻底省去 35 条公开行情连接逐帧 `zlib` 解压与滑动窗口内存开销；同时对裸 `'pong'` / `'ping'` 心跳帧走快路径免去异常驱动的 `JSON.parse` 抛错，对 `Buffer` 载荷直转 UTF-8 避免二次拷贝。
- **报价解析与合并零冗余分配（[perpetual-exchanges.mjs](../src/vendor/perpetual-exchanges.mjs)、[perpetual-additional-exchanges.mjs](../src/vendor/perpetual-additional-exchanges.mjs)、[perpetual-stream.mjs](../src/vendor/perpetual-stream.mjs)）**：
  - `quote()`、`bybitTickerQuote()` 与 `rh-lighter` `market_stats` 改用模块级静态字段表直写，消除逐帧 `Object.entries` / `flatMap` 中间数组分配。
  - `mergePerpetualQuote` 改为写时复制（`ensureWritable()`）：无字段与时间戳推进时零对象分配直接返回原引用；同价但来源时间推进时仍以 0ms 误差更新 `bidAt` / `askAt` / `bidAskAt`（遵守 L049，绝不套用浏览器 SSE 的 5 秒节流）。`perpetual-feed.ts` 按场所 `catalogRev` 跳过目录未变周期内的重复 `withMarketMetadata` 扫描，目录排序改用 ASCII `<`/`>` 替代 `localeCompare`。
- **1Hz 进程间无损增量流与滚动升级回退（[monitor-data.ts](../src/market/monitor-data.ts)、[remote-monitor.ts](../src/service/remote-monitor.ts)）**：
  - `market` 新增 `monitor.perpetual.capabilities`（返回 `{ quotePatches: 1 }`）与 `monitor.perpetual.quotePatches` 流，同时完整保留 `monitor.perpetual.quotes` 全量流。每个 `quotePatches` 订阅者独立维护已发报价与 `bookTimes` 基线，经 `diffIpcPerpetualQuote` / `applyIpcPerpetualQuote` 仅传输变化字段、被移除的可选字段（`unset`）、下架键（`removed`）及单连接断线导致的 `bookTimes -> null` 失效，跨进程字节体积下降约 `74%`。
  - `createRemoteMonitor` 在每个 IPC 连接 `epoch` 建流前探测一次 `capabilities`：连旧版 `v0.242.0` 及以前 `market`（返回未知操作错误）或热回滚重启后自动回退订阅 `monitor.perpetual.quotes`，实现新旧守护进程任意先后重启零中断。
- **审查与回滚**：详见 [审查记录](reviews/2026-12-09-platform-cpu-optimization.md)。零配置、零 SQLite 结构与 systemd 变更，回滚直接执行 `sudo bash install.sh --version v0.242.0`。

## Binance 资金费 HTTP 403 防护与永续行情盘口清理/事件循环降延迟（R2，回滚基线 `v0.306.0`）

针对线上 `v0.306.0` 运行态暴露的两个问题做 R2 止血与性能治理，不改动交易执行、配置项、对外 API 协议及 SQLite 结构版本号：

1. **原油与全市场 Binance 资金费 HTTP 403 WAF 根因修复（[binance-funding-guard.ts](../src/monitor/binance-funding-guard.ts)、[market-readers.ts](../src/monitor/market-readers.ts)、[shared-reads.ts](../src/monitor/shared-reads.ts)、[exchanges.ts](../src/monitor/exchanges.ts)、[settlement-collector.ts](../src/monitor/settlement-collector.ts)、[monitor-data.ts](../src/market/monitor-data.ts)）**：
   - **根因**：Binance USDS-M 永续 `GET /fapi/v1/fundingRate` 与 `GET /fapi/v1/fundingInfo` 共用独立 IP 限流桶：`limit <= 200` 为 `500 次/5 分钟`，`limit > 200` 骤降至 `100 次/5 分钟` 并触发滚动 5 分钟 WAF HTTP 403。`settlement-collector` 后台高频以 `limit=1000` 扫描全市场约 600 个 Binance 合约且遇 403 不触发整主机冷却，叠加 `oilQuote` 每 10 秒重试未冷却的 `fundingInfo`（原 15 秒 TTL），导致 403 窗口持续被续期，`monitor.oil.fundingError` 持续报 `Binance HTTP 403`。
   - **修复**：
     - 全进程共享 `createBinanceFundingGuard`：所有发往 `fapi.binance.com/fapi/v1/fundingRate` 且 `limit > 200` 的请求自动收口至 `limit=200`；若首页恰好返回 200 条则按 `startTime = lastFundingTime + 1` 无损续页凑齐原请求页长，任一续页失败或游标停滞即 fail-closed 报错（不返回残页，遵守 L093）。
     - 独立于全局 429/418 `gate` 的资金费 403 WAF 冷却（最低 300 秒、按 `Retry-After` 限幅至 900 秒）：冷却期内拒绝资金费与 `fundingInfo` 出网请求（不阻塞 `premiumIndex` 报价与 `klines` K 线），并在非 2xx 应答立即取消未读响应体。
     - 5 分钟滚动请求预算：后台归档（`perpetual-funding-reader`）上限 `300 次/5 分钟`（触顶本地退避 429），全进程总上限 `460 次/5 分钟`，为原油资金费与 `fundingInfo` 预留 `200 次/5 分钟` 余量。
     - `shared-reads.ts` 将 `FUNDING_INFO_TTL_MS` 由 15 秒延长至 60 秒；`settlement-collector.ts` 遇 HTTP 403 立即将整主机冷却至少 300 秒并持久化至 `settlement_hosts`。
2. **永续行情过期/缺失盘口优先补查与清理、`market` 事件循环降延迟（[perpetual-feed.ts](../src/monitor/perpetual-feed.ts)、[perpetual.ts](../src/monitor/perpetual.ts)、[server.ts](../src/market/server.ts)、[ipc.ts](../src/market/ipc.ts)、[monitor-data.ts](../src/market/monitor-data.ts)）**：
   - **盘口补查与清理**：Hyperliquid / Entropy 共享 `poll()` 改为按「缺失盘口 → 过期盘口（最老优先）→ 老化盘口」分级调度并对刚查过的空盘口设短冷却，避免空盘口饿死过期盘口并消除 `maxPerMinute` 双定时器唤醒；`observe()` 定期清理已过 `delistingAt` 的下架合约、在线场所超过 10 分钟完全无盘口/标记价/资金费更新的死报价与超期 `sides` 证明（保留仍有新鲜标记价或资金费的合约，兼容资金费套利口径）；`connection.dispose()` 同步清理 `state.funding` 避免旧连接费率观测复活；`refresh()` 无论是否换代均剔除不在目录或已过下架时间的旧报价。
   - **事件循环 p99 减负**：`observe()` 大批量脏报价（>256 条）在常规周期按每批 256 条经 `setImmediate` 分片发布，避免单回合同步 diff + `JSON.stringify` 数千条报价拉高 p99；`venues` 仅在状态变更或 5 秒健康采样更新时推送；合约目录签名改用无 replacer 浅过滤 + SHA-256（64 字节摘要替代数 MB 字符串），5 分钟多所发现错峰 2 秒启动；热路径消除 `sides` 无效对象创建及 `[...connections]` 中间数组分配。
- **影响面与回滚**：改动范围限于只读行情监控、资金费归档调度与本地缓存，无配置项与数据库迁移，可随时直接回滚至 `v0.306.0`（`sudo bash install.sh --version v0.306.0`）。回归测试见 [oil-funding-guard-and-mem.test.ts](../test/oil-funding-guard-and-mem.test.ts)。

## 合约报价索引和结算检查减负（2026-12-24）

`src/monitor/perpetual.ts` 将随订阅更新的报价索引提供给 `src/vendor/perpetual-{scanner-data,price-history,funding-history,market-metrics}-service.mjs` 的同步校验。兼容原快照来源，保持各入口原有的目录、合约身份和输入限制。筛选和市场指标仍校验下架时间，价格和费率历史沿用原先的校验范围。停止、重置、移除沿用原索引清理，不保留第二份快照。`src/monitor/settlement-collector.ts` 仅记结算条款，`src/vendor/funding-schedule.ts` 和 `perpetual-funding-history.ts` 减少临时数组。保留上市代次、结算窗口、缺口、报价时效和过期语义。错误与缺档仍显示缺失，禁止推断费率为零。不改调度、数据库、交易和告警。随[运行指标更新](observability.md)回滚到 v0.365.1。

## 合约价差真实性筛选、2 万 U 往返深度与秒级持续性（R2，2026-12-25，回滚基线 `v0.383.0`）

针对合约价差机会中常见的薄盘口、宽点差、盘口偏离标记价、下架/只减仓、同名异币假价差与短时脉冲问题，围绕资金费套利与单腿 `>= 20,000 USDT` 场景增加端到端真实性治理，仅涉及只读行情、筛选、内存环与受控后台公共深度，不改动交易执行、账户凭据与 `perpetual-cache.sqlite` 结构：

- **一档量、只减仓与同名异币异常熔断（`perpetual-contracts.mjs`、`perpetual-exchanges.mjs`、`perpetual-kraken.mjs`、`perpetual-additional-exchanges.mjs`、`perpetual-stream.mjs`、`perpetual-spreads.ts`）**：
  - 全量 11 所实时行情补齐可选一档挂单量 `bidSize` / `askSize` 并统一换算为标的数量（OKX 仅在目录验证 `linear + ctValCcy === base + ctMult === 1` 时换算，否则 fail-closed 为 `null`；Gate 按 `quanto_multiplier`、倍数字母合约按 `multiplier` 换算；Bybit 仅价不带量时清空旧量）。SSE 增量对一档量采用 `15%` 相对变化节流，IPC 无损流保持原样。
  - 新增 `reduceOnly` / `reduceOnlyAt`（Gate `in_delisting`/`delisting_time`、Bitget `limitOpenTime` 并把 `-1` 归一为 `null`），在筛选、秒级持续性与优先核对中识别只减仓合约。
  - `perpetual-spreads.ts` 补充单腿点差、标记价偏离、一档金额字段及可选守卫过滤（默认全关保持兼容），并对非美股加密标的引入同名异币异常价差熔断（两所价差与标记价同时显著背离或极端倍差时自动拦截并通过 `anomalyReviews()` 提示）。
- **同快照往返深度估算与双通道后台 2 万 U 自动复核（`perpetual-estimates.mjs`、`perpetual-depth.mjs`、`perpetual-depth-verify.ts`、`monitor-data.ts`、`remote-monitor.ts`、`monitor/http.ts`）**：
  - `estimateDepthPair` 在同一次 50 档公开盘口快照上零额外请求模拟立即反向平仓（`roundTrip`），给出平仓价差/滑点、盘口往返损耗、双腿 taker 费、往返总摩擦成本、资金费回本小时数与 24h 扣往返净估算。
  - `createPerpetualExecutionService` 拆分为 `manual`（保持原 60/min）与隔离的 `background` 通道（20/min、并发 1、2s 间隔、仅限 `REST_DEPTH_EXCHANGES`、绝不后台轮询 WS-only 场所），复用目录已验证 `contractSize` 省去元数据请求，跨通道仅共享成功盘口缓存且绝不复用对方通道失败结果，遇 429 对后台通道至少退避 60 秒。
  - 新增 `createPerpetualDepthVerifyService` 与 `POST /api/monitor/perpetual/depth-verify`（单次最多 12 对、默认 `20,000 USDT`、内存即答并续租、每轮最多核验 1 对、90s 有效/45s 刷新/不足 120s 冷却/错误 60s–300s 指数退避、CPU 高负载延后），默认自动预热 CrossEx 4 所（`binance`、`bybit`、`okx`、`gate`）前 6 组正资金费机会；IPC 通过 `capabilities.backgroundBooks === 1` 协商并在旧版行情进程上优雅降级。
- **秒级持续性环与资金费就绪度（`perpetual-persistence.ts`、`perpetual-quality.ts`）**：
  - `createPerpetualPersistence` 维护有界 1 秒环（最多 300 对 × 180 秒，纯内存无落盘），随 `broadcastTimer` 观测并严格遵守断连/陈旧/超 5 秒偏斜/缺拍/合约换代即断连（L100），通过 `/api/monitor/perpetual/quality` 的 `shortTerm` 暴露给前端。
  - `evaluateFundingReadiness` 综合目标规模往返深度、秒级持续性、微观盘口健康度及 24h/7d 已实现费差并标注疑似单期脉冲。
- **前端预设、真实性防线与优先核对（`web/src/monitor-perpetual/`）**：
  - 新增 `market-monitor:perpetual-truth:v1` 偏好（第 9 项，兼容旧 8 项工作台导入导出）、紧凑预设菜单（`CrossEx · 2万U 资金费/价差` 默认 4 所，可勾选 `含 Hyperliquid` 联动跨币换算，未启用 CrossEx 时零泄露并保留 `全所 · 2万U 资金费`）、筛选面板内「真实性与流动性防线」、`深度 / 回本` 列（v3→v4 迁移）与排序、详情页 2 万 U 默认与往返摩擦卡片，以及桌面表格详情区 `overflow-y: auto` 纵向滚动修复。
- **审查与回滚**：详见 [审查记录](reviews/2026-12-25-perpetual-opportunity-truth.md)。零配置与数据库结构迁移，回滚直接执行 `sudo bash install.sh --version v0.383.0`。

## 合约价差聚焦 30 天稳健资金费套利（R2，2026-12-25，回滚基线 `v0.384.0`）

针对合约价差机会以长期稳定资金费差套利为核心的需求，将全新浏览器默认入口聚焦至「资金费套利 + 30 天稳健」，并在不改变下单执行、凭据、配置与 `perpetual-cache.sqlite` 结构的前提下，将 3/7/30 天已结算稳定度前后端统一与全量筛选排序闭环打通：

- **前后端单一稳定度真源与 `scanner-data` 双向缓存（`src/vendor/perpetual-funding-stability.ts`、`src/vendor/perpetual-scanner-data.ts`、`src/vendor/perpetual-scanner-data-service.mjs`、`src/vendor/perpetual-funding-history-service.mjs`、`src/monitor/settlement-collector.ts`、`src/monitor/settlement-store.ts`）**：
  - 将稳定度分析核心迁入 `src/vendor/perpetual-funding-stability.ts`（前端 `web/src/monitor-perpetual/perpetual-funding-stability.ts` 纯重导出），新增零日序列数组分配的双向聚合 `analyzeFundingStabilityPair` 与多因素综合稳健排序分 `fundingStabilityRankScore`（优先完整 30 天高正收益日占比、低连负天数、低累计资金费回撤，再结合 7 天正收益日占比与 30 天日均净费）。
  - `POST /api/monitor/perpetual/scanner-data` 支持可选布尔项 `stability`（非布尔返回 400），为 `72/168/720` 小时窗口附带双向 `CanonicalWindowStability`；内部以不可变腿对象 `WeakMap` 缓存窗口结果，经 `projectFreshness` 按实时时钟重算时效与超前截止（L049），并在腿出错或队列满时将 `pending` 同步收敛为 `error` 避免无限轮询。
  - `settlement-collector` 内存缓存默认上限从 `128` 扩至 `512`，新增 9 天快速覆盖路径与 `read(input, { clone?: boolean })` 只读视图（写时复制保护引用不变性），`settlement-store.verifiedRecords()` 严格升序快路径减少大批量读取开销。
- **前端默认聚焦、严格门槛与偏好兼容（`web/src/monitor-perpetual/perpetual-truth.ts`、`use-perpetual-preferences.ts`、`perpetual-scanner.ts`、`perpetual-scanner-sort.ts`、`perpetual-scanner-data-feed.ts`、`perpetual-shortlist.ts`、`perpetual-preferences-transfer.ts`）**：
  - 全新浏览器（本地不存在旧版 `perpetual:v1` 与 `perpetual-truth:v1`）默认进入「资金费套利」，自动开启「30天稳健」严格门槛（30 天正收益日 `≥ 80%`、7 天正收益日 `≥ 70%`、30 天最长连续负收益 `≤ 2` 天、30 天累计资金费回撤 `≤ 0.15%`、30 天/7 天/当前 8h 净资金费差均 `> 0`），按 `30天稳健` 降序排列；老用户升级自动完成 `PerpetualTruthPreferences` v1→v2 与 `ScannerPreferences` v4→v5 迁移，保留既有模式、列隐藏设置与 8 项工作台导入导出兼容。
  - 严格 fail-closed：未满 30 天新合约（`partial`）、结算缺口、Kraken 末笔缺失、过期/失败与 Variational 均在开启「30天稳健」时自动排除；正在回补的组合显示「待补齐」计数并在空态提供一键「暂闭30天稳健」出口。开启「30天稳健」且勾选「当前 8h 费差 > 0」时，在向后端请求 30 天历史前预先过滤非正方向，降低后端历史队列负载。
  - `PerpetualScannerDataCache` 新增 `stabilityAttempted` 状态，支持从已缓存的 720h 非稳定度槽位立即升级补拉稳定度而不等待 5 分钟刷新周期，同时对失败请求保持 60 秒退避。
  - `优先核对` 短名单在开启「30天稳健」时改为以 30 天已结算净资金费扣除往返摩擦成本与盘口跨价进行覆盖评估并按稳健分排序，解决日均约 `+0.07%` 的长期稳健组合因单日收益低于往返成本而无法入选短名单的问题；`perpetual-quality.ts` 同步纳入 30d/7d 稳定度权重。
- **界面交互与双视口适配（`MonitorPerpetual.tsx`、`PerpetualToolbar.tsx`、`PerpetualScannerFilters.tsx`、`PerpetualScannerTable.tsx`、`PerpetualScannerRowCells.tsx`、`PerpetualStatusNotices.tsx`、`PerpetualShortlist.tsx`、`spread-monitor.css`）**：
  - 页签重排为「资金费套利 / 价格套利 / 全部报价」，工具栏新增一键「30天稳健」开关并随门槛动态显示摘要；筛选面板新增「30天资金费稳健门槛」独立区块与「恢复严格默认」按钮；表格新增「30天稳健」列（展示 30d 正收益日占比、日均净费、7d/3d 占比、最长连负与最大回撤，点击直达 30 天稳定度图表）。
- **审查与回滚**：详见 [审查记录](reviews/2026-12-25-perpetual-funding-stability.md)。零配置与数据库结构迁移，回滚直接执行 `sudo bash install.sh --version v0.384.0`。
