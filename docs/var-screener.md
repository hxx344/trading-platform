# Var 标的筛选（`var-screener`）

## 外所费率与采样一致性（2026-12-28，R2）

外所监控读取和缓存过期计算同时检查结算期次。场所时钟略领先时可用 `fundingVenueAt` 区分跨期的新零值和被本机时间截平的旧费率，不延长五分钟有效期。

外所回退按单合约源时间、结算边界和盘口各自期限重算缓存。轮询写历史前先让旧缓存失效，使本轮费率进入当前采样桶。读失败仍沿用上次成功且未过期的数据，不回填推测的缺失值。涉及 `src/var-screener/{external-funding,model}.ts`，已存历史不重写。回退版本为 v0.401.0。

在 Variational Omni 全市场中持续采集各标的持仓量（OI）、三档点差与开休市状态，在页面查看期间按候选名单订阅 WebSocket 实时标记价，同步对比其他交易所永续资金费率、持久化积累 15 分钟桶历史资金费并评估资费稳定性与点差回本时间，筛出 **OI 与点差同时处于低位** 及具备稳定跨所费差的品种。

## 1 范围与定级

- 首次接入为 R2。迁移公开采集和原生目录到 market 为 R3，组件回退至 `v0.166.2`。[迁移审查](reviews/2026-12-04-architecture-public-observers.md)
- **历史资金费、资费稳定性与点差回本时间（R3，回滚版本 `v0.172.1`）**：[审查记录](reviews/2026-12-04-var-screener-funding-history.md)
  - **用户可见变化**：主列表新增「资费稳定（24h/3d/7d）」与「点差回本」两列及对应排序、筛选与历史窗口/回本口径/外所成交方式切换；展开行展示各外所点差/费率、回本拆解及 `SvgPlot` 历史资金费与净费差走势图。
  - **影响面**：在采集进程私有状态目录按需新增独立 SQLite 库 `var-screener.sqlite`（15 分钟桶、保留 8 天、不触碰主库 `executor-live.sqlite` 与 `config.json`）；增量扩展 `market`/`executor` 私有 IPC（`varScreener.fundingStats`、`varScreener.history`，保持 `OBSERVER_PROTOCOL = 1`）、`ReadViewCache` 204 路径与只读令牌 `public` 白名单。
  - **失败与回滚**：SQLite 打开或读写失败自动降级为内存记录并展示中文提示，不阻塞主筛选；新 `executor` 连到旧 `market`（返回 404）时主接口 `/api/var-screener` 保持 200、历史接口优雅降级返回 `501`，页面清除过期统计并保留实时回本估算。回退执行 `sudo bash install.sh --version v0.172.1`，无需修改配置，遗留 `var-screener.sqlite` 会被旧版本忽略。
  - **本次不做**：不调用外部历史结算接口回补冷启动前数据（Variational 无公开历史资金费接口，无法拼出同源历史费差）；无行情监控时仍维持空闲 120 秒休眠而不额外后台轮询 4 所。
- **首次打开与切页提速优化（v0.183.1，R2，回滚版本 `v0.183.0`）**：[审查记录](reviews/2026-12-06-var-screener-perf.md)
  - **会话只读 JSON 异步 gzip（`src/http.ts`）**：对浏览器会话的 `GET` 与 `isDisplayRead('POST', ...)` 200 应答（`>= 4 KiB`、客户端接受 `gzip` 且非 `CONTROL_HEADER === '1'` 交接）在 libuv 线程池执行异步 `gzip(level=4)`（并发上限 `MAX_SESSION_GZIPS = 8`，超限平滑退回原文；回调复查 `checkReply` 晚到拒绝时清理 `ReadViewCache` 且不带 `x-pa-read-version`），与 `ReadViewCache` 204/增量协商无缝协同；生产规模下 `/api/var-screener` + `/api/var-screener/funding-stats` 首屏传输体积由 ~1.87 MB 压至 ~264 KB（约 7 倍）。
  - **服务端热路径缓存与计算优化**：`VarScreenerHistory.statsOf()` 新增按窗口边界 `[minCutoffExclusive, maxCutoffInclusive]` 精确失效的每标的缓存与迭代三路 Quickselect 中位数（满 24h 600 标的未命中重建与命中耗时大幅降低）；`indexMonitorQuotes()` 按 `EXTERNAL_VENUE_META` 顺序直填 `byKey` 并消除冗余 Map 拷贝与排序；`funding-store.ts` 改用 `Float64Array` 排序与确定性 ASCII 排序；`feed.ts` 在快照更新时预计算 `listingLookupKey`。
  - **前端复用、降重渲染与按需分块**：`web/src/var-screener.ts` 导出 `varScreenerRetention` 与 `varFundingStatsRetention` 接入 `useLiveResource`（`App.tsx` 在模块关闭或鉴权失效时通过 `invalidateVarScreenerDisplay` 清空保留快照，超期切回立现缓存并提示后台同步）；`App.tsx` 用 `memo()` 包裹 `VarScreenerPage`；表格抽离 `memo` 行组件；`VarScreenerHistoryPanel` 改为 `lazy()` + `LazyBoundary` + `Suspense` 仅在展开行时按需加载。回退执行 `sudo bash install.sh --version v0.183.0`，无需改配置或迁库。
- **更新后首次切入冷启动提速（v0.185.1，R2，回滚版本 `v0.185.0`）**：[审查记录](reviews/2026-12-06-var-screener-cold-start.md)
  - **主表优先不抢首屏带宽（`web/src/var-screener.ts`、`VarScreenerPage.tsx`）**：新增 `needsFundingStatsImmediately()`；`statsEnabled` 由 `hasData || needsFundingStatsImmediately(filters)` 决定，冷启动尚无主表数据且当前筛选/排序不依赖历史资金费统计时，先让 `/api/var-screener` 独占带宽完成主表（含实时「点差回本」）渲染，主表到位后再拉取 `/api/var-screener/funding-stats` 补全资费稳定列与历史统计指标；若当前筛选/排序已依赖历史统计（`stabilityDesc`/`histGapDesc`/`paybackBasis === 'history'`/`stabilityFilter !== 'all'`）则照常并发拉取。
  - **纯 HTTP 并行预加载 SHA-256 校验块（`web/src/read-view-client.ts`）**：无 `crypto.subtle` 的纯 HTTP 环境下在发起展示读请求时即并行预加载并复用 `ethers/crypto` 分块，消除首包正文收完后再串行多等 1 次往返的问题（失败自动重置可重试）。
  - **SQLite 7 天历史分批异步恢复与 24h 预热（`src/var-screener/funding-store.ts`、`src/var-screener/feed.ts`）**：打开已有 `var-screener.sqlite` 时先同步 O(log N) 读出 `bootMaxBucketAt`（保持 L214 立即生效）与起止时间，随后按 `(symbol, venue, bucket_at)` 联合主键键集分页，批次间让出事件循环，恢复完成后自动预热 `24h` 缓存。回退执行 `sudo bash install.sh --version v0.185.0`，无需改配置或迁库。
- **启动期间统计与跨桶写入（R2，回滚版本 `v0.287.0`）**：采集器启用 `asyncHydrate`。历史统计读与新行情写入都不再同步扫描余下历史。HTTP 与 IPC 返回格式不变，`/funding-stats` 与 `/screen` 等待完整索引，单对 `/history` 随时可以直查已提交的明细。`/screen` 等统计返回后再取主视图，确保桶数和持久化状态反映本次恢复结果，包括恢复失败后的降级原因。此改动不改数据库结构、配置或写入进程，回退无需迁库。启动期的处理和失败降级见第 3 节。
- **复用至「合约价差 → 资金费套利」（R2，回滚版本 `v0.226.0`）**：[审查记录](reviews/2026-12-09-perpetual-var-funding.md)
  - 独立页 `#/var-screener` 定位不变（继续承载 OI/三档点差双低筛选、全市场分位与原生目录投影）；同时将 `VarPairFundingHistoryChart` 与 `buildVarFundingPlotSeries` 抽离复用，供 `#/monitor` 合约价差「资金费套利」模式按需开启「含 Variational」后在同一张资金费机会表中联合展示 Variational 跨所组合、资费稳定性（`24h`/`3d`/`7d`）、点差回本、15 分钟桶走势图与方向保留的原生跨所跳转（详见 [monitor.md](monitor.md)）。回退执行 `sudo bash install.sh --version v0.226.0`，零配置/数据库迁移。
- 筛选器默认开启。可在设置页的模块开关中停用，或在 `config.json` 写 `"varScreener": false`。停用时结束采集、`/api/var-screener*` 返回 404、侧栏入口隐藏。
- **不进「从工作台导入」**：本模块仅访问 Variational 及各交易所公开免鉴权行情接口，不依赖工作台数据或任何账户密钥，无需导入向导。
- **对照页面**：工作台没有同功能页面；按 [frontend.md](frontend.md)《页面开发规则》第 2 条复用本服务 `.aster-module` 面板（`.panel` + `.section-head` + `.connection` + `.table-wrap` + `table.data` + `StateViews.tsx` + `use-live-resource.ts` + `svg-plot.tsx`）。
- 撤销首次接入可回滚至 `v0.148.0`（`sudo bash install.sh --version v0.148.0`）。本模块无账户密钥文件，独立历史库 `var-screener.sqlite` 仅作只读历史缓存；回退至 `v0.148.0` 前若 `config.json` 中显式写过 `"varScreener"` 字段，须先删除该键（旧版本 `exactKeys` 不认识该键）。
- market 通过私有 `varScreener` 操作组持有公开采集、期限和筛选视图。执行面保留 HTTP 与同代目录投影，仅在独立运行或旧同行降级时加载本地采集器。公开 REST 元数据继续使用共用解析器。

## 2 上游接口与数据口径

### 2.1 Variational 公开数据源

2026-12-02 实测 Variational Omni 公开接口后确定的混合采集分工：

| 来源 | 地址 | 频率/方式 | 返回内容与已知限制 |
| --- | --- | --- | --- |
| 公开统计 REST | `https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats` | 每轮完成后至少等 30 秒 | 全量标的（实测 597 个，含永续 `perpetual` 与差价/指数 `swap`）的 `open_interest.{long_open_interest, short_open_interest}`（单边交易者 USDC 持仓）、`base_spread_bps`、`quotes.{updated_at, base, size_1k, size_100k}`、`mark_price`、`volume_24h`、`funding`、`contract_type`；平台总 `open_interest` 为双边（交易者 + OLP）；边缘缓存约 30–60 秒；低流动性标的 `size_100k.bid` 可能为负数（实测如 `-0.002021`），解析为无效（`null`，界面显示 `—`） |
| 市场状态 WS | `wss://omni-ws-server.prod.ap-northeast-1.variational.io/market_status` | 常驻一条公开 WS | 连接即推全量状态数组 `[[symbol, "open" \| "closed"], ...]`，实时区分开盘与休市标的 |
| 标记价 WS | `wss://omni-ws-server.prod.ap-northeast-1.variational.io/prices` | 按需公开 WS（有页面查看时连接，空闲 120 秒休眠并清理实时价缓存） | 仅推送标记价与指数价，不含 OI 与买卖价；需按类别传入合约编码（加密 `perpetual_future` 设 `funding_interval_s: 3600`；美股/ETF/商品/指数 `perpetual_rwa_future` 对应 `kind: equity \| etf \| commodity \| index`）；永久订阅哨兵 `BTC` 防止空退订断线；`pricing.timestamp` 重复推送去重，格式非法、缺失时区或超前本机 `> 60` 秒的 `tick` 帧直接丢弃（绝不回退 `receivedAt` 绕过新鲜度门控，L228）；收到 `unsupported instrument:` 时清除确认态按候选编码顺延并在耗尽后加入 1 小时黑名单；退订、断线与休眠时立即清除旧实时价，单标的超过 60 秒无有效推送（或时间戳超前 >5 秒）降级 `pending` 并同步失效 `directory()` 缓存，仅在 `pricesWs.active && pricesWs.state === 'open'` 门控下对外展示 |

B2 Var 公共行情解析供筛选器、实盘连接器与原生价差详情共用。快照记录本地接收时刻 `fetchedAt`，各档报价保留上游带时区的 `updated_at`。缺失、无效或超前接收时刻超过 60 秒的报价时间记为 `null`。OI 和成交额以美元计，持仓任一方向缺失时总 OI 为 `null`。资金费率保留年化小数，结算周期以秒计。Base 点差优先取 `base_spread_bps`，缺失或无效时用 Base 买卖报价计算。三档买卖报价分别校验，倒挂或非正价只使该档失效。旧调用仍可从 `src/var-screener/model.ts` 导入解析函数与类型。[公开元数据解析](../src/vendor/variational-stats.ts)

说明：实测 `wss://omni-ws-server.prod.ap-northeast-1.variational.io` 仅开放 `/events`、`/portfolio`、`/prices`、`/market_status` 四条路径（非官方 `/quotes/simple` 已下线），故采用 REST 与双 WS 混合采集。

### 2.2 其他交易所永续资金费率（`src/var-screener/external-funding.ts`）

- **双层数据源优先级**：
  1. **优先复用行情监控（`source: 'monitor'`）**：market 在 executor 行情监控订阅有效时复用同一份合约报价，独立运行时从本地监控读取。汇总最多 **11 家交易所**（`Binance`、`Bybit`、`OKX`、`Bitget`、`Gate`、`Hyperliquid`、`Lighter`、`Aster`、`Kraken`、`rh-Lighter`、`Entropy`），并自动停止兜底轮询；仅采纳 `comparable !== false`、`delisting !== true` 且 `fundingAt` 在 5 分钟内（且不超前本机 5 秒以上）的报价。
  2. **按需公开 REST 兜底（`source: 'public_rest'`）**：当 `monitor.perpetual` 未配置或未运行时，在页面活跃查看期间按 45 秒周期（扣除本轮耗时、严格短于 60 秒盘口 TTL）并行拉取 **Binance**（`/fapi/v1/premiumIndex` + `/fapi/v1/fundingInfo`）、**Bybit**（`/v5/market/tickers?category=linear`）、**Gate**（`/api/v4/futures/usdt/contracts`）与 **Hyperliquid**（`POST /info` `metaAndAssetCtxs`）；无人查看空闲 120 秒后随 WS `/prices` 一起休眠并中止在途请求。
- **失败隔离与防猜测规则**：
  - Binance `fundingInfo` 缓存 10 分钟（容忍最旧 1 小时且优先保留已拉到的 `fundingInfo` 即使同轮 `premiumIndex` 失败）；若 `fundingInfo` 不可用且无 1 小时内有效缓存，拒绝猜测默认 8h 周期并对 Binance 本轮报失败。
  - Bybit 跳过未进入 `verifiedEquityTicker` 的 `*STOCKUSDT`/`*STOCKUSDC`；Gate 排除 `EDGE_USDT`（Base 上的 Definitive）、`is_pre_market`、`in_delisting: true` 与非 `crypto` 的 `contract_type`；Hyperliquid 校验 `collateralToken === 0` 并跳过 `isDelisted` 与含 `:` 的 HIP-3 合约。
  - 单所响应上限 `4 MB`、`anySignal` 绑定 10 秒超时；返回 `418`/`429` 按 `Retry-After`（5–120 秒，默认 60 秒）进入单所冷却；`451` 地域受限或超时只降级该所并提示中文原因，不阻塞其余交易所与 Var 主统计。
- **统一年化口径与命名空间隔离**：
  - 所有单期费率统一折算为年化小数：`annualized = rate × (8760 / intervalHours)`（校验 `|rate| < 1`、`0 < intervalHours <= 168`、`|annualized| < 100`），与 Variational `fundingAnnualized` 同口径对比；`diff = ext.annualized - varAnnualized`（`> 0` 对应 `多Var/空外所`，`< 0` 对应 `空Var/多外所`）。
  - **加密与股票/ETF 严格命名空间隔离**：Var `crypto` 映射到 `crypto:<normalizeCryptoBase>`（兼容 `1000PEPE`/`kPEPE`、`kraken:XBT -> BTC`、`gate/okx:LUNA -> LUNA2`）；Var `equity`/`etf` 仅按 `equity:<SYMBOL>` 匹配监控 `EQUITY:<SYMBOL>` 或 `src/vendor/perpetual-equities.mjs` 的 `verifiedEquityTicker`；`commodity`（如 `XAU`）、`index`（如 `US500`）与 `other` 返回 `null` 不按代码瞎猜匹配。同所多计价币按 `USDT > USDC > USD > USDG > USD1`、较新时间戳与合约名字典序去重，每所每标的至多一条。
  - **外所盘口点差与公开吃单费率**：`monitor` 模式下对 `bid`/`ask` 严格执行 60 秒新鲜度校验（`bidAskAt`）计算一档 `spreadBps`，并复用 `src/vendor/perpetual-fees.ts` 的 `resolveTakerFee`（含 15 分钟元数据新鲜度）折算单边公开普通档 `takerFeeBps`；`public_rest` 兜底模式下仅对 Bybit 保留响应时间戳 `respTime`（缺失时取请求发起时刻，拒绝超前 >5 秒）解析 60 秒内有效的 `bid1Price`/`ask1Price` 点差（超 60 秒自动剥离旧点差但保留 5 分钟内资金费率），Binance / Gate / Hyperliquid 加密永续给出已核实公开费率且不编造点差。

## 3 历史统计、资费稳定性与点差回本口径

- **24h 内存滚动统计（`src/var-screener/history.ts`）**：纯内存环形缓冲，每个标的按不短于 60 秒的步长写入当前总 OI 与三档点差，保留最近 24 小时（最多 1440 个样本点），服务重启后重新积累。
  - 时间和 OI 保留双精度。三档点差按上游四位小数分别存入 `Int32Array`，缺档单独标记。额外小数、越界值或标记冲突会使相应列回到双精度。偶数样本先还原两项再求均值。每轮统一裁剪所有标的，包含已不在快照中的标的。
- **双低综合分**：在全市场有效基准池（开市或状态未知、OI 与选中口径点差均有效）内，分别按总 OI 升序和选中档位/口径点差升序计算百分位排名（0–100，越低越靠前）：
  - `双低分 = 100 − (OI 全市场分位 + 点差全市场分位) / 2`（0–100 分，越高表示 OI 与点差同时处于越低位置）。
- **历史资金费持久化（`src/var-screener/funding-store.ts`，`var-screener.sqlite`）**：
  - 内存按[共享历史索引](../src/core/compact-history.ts)保存桶号、两腿年化和原始费差。正常八天窗口含清理余量扩到 774 桶，仍可按需增长。不重算旧库费差。恢复时用有序数组读取，降级时按相同口径从内存读取。
  - 存放于采集进程私有状态目录（拆分模式在 `market` 状态目录，独立/旧同行模式在 `executor` 目录）。已有库启动时立即打开，按主键分批恢复最近 7 天的时间轴。默认每批最多扫描 4,096 行，过期、非有限值和启动后新增的行也计入扫描上限。无库时延迟至首条有效样本写入时建库。
  - 按 **15 分钟桶**落盘同轮有效的 `(Var, 外所)` 年化费率、带符号净费差 `diff_ann = ext_ann - var_ann`、Var 三档点差及外所点差/费率，磁盘保留 **8 天**并每小时清理过期桶及 `PASSIVE` checkpoint。
  - 遵守 L214。重启后不覆写 `<= bootMaxBucketAt` 的旧桶，运行中拒绝时钟回拨。恢复期间，新桶立即落盘并单独按标的、交易所和桶时间去重，允许同桶补录其他对。历史扫描只接纳启动水位及之前的记录，结束后将新桶顺序追加到旧时间轴，防止覆盖旧桶或重复计数。
  - 异步模式下，首写和每小时清理只安排一条后台清理任务。先完成预热并响应统计，再按 `idx_pair_funding_bucket` 时间索引分批取过期记录的联合主键，每批最多删除 2,048 行，批次间让出事件循环。清理期间再次触发时采用最新截止时间，关停或降级时取消余下批次，重启后首写继续清理。仅在恢复历史索引期间暂缓自动检查点，首批删除前恢复 SQLite 的 1,000 页阈值，让积压清理产生的 WAL 随各批提交逐步回写，避免下一桶集中承担。首次或多批清理时跳过主动检查点，顺延到常规小时清理。
  - 恢复期间的统计请求共用一次恢复任务，按各自窗口与筛选条件计算。实时请求在恢复完成后取当前桶，显式指定时刻的查询仍使用原时刻。恢复结束后继续同步命中统计缓存。读取明细与聚合都跳过无效费率。恢复中若 SQLite 故障，丢弃不完整的旧历史，保留本次启动后已接受的新桶及点差明细；恢复完成后故障则保留完整内存时间轴。降级会立即失效统计缓存，`/history` 与 `/funding-stats` 的同窗口样本数一致。关闭采集时取消恢复并结束等待中的查询。
- **资费稳定性（`24h` / `3d` / `7d`）**：全部均值、中位数、标准差与 IQR 均基于带符号费差 `diff_ann`（严禁用 `mean(|d|)` 高估震荡标的）；±0.5% 年化死区内的抖动不计方向翻转；主导方向门槛 `|meanDiff| >= 1%`（否则为 `flat` 且 `sameDirPct = null`）。冷启动样本门控：`24h` 须 `>= 16` 桶且跨度 `>= 4h`，`3d` 须 `>= 48` 桶 / `>= 12h`，`7d` 须 `>= 96` 桶 / `>= 24h`，不足统一标为 `insufficient`（样本不足）。样本充足时分档：`high`（高稳：同向 `>= 90%`、翻转 `<= 1` [7d `<= 2`]、`|meanDiff| >= 5%`、`std <= 0.6*|meanDiff|`）、`medium`（较稳：同向 `>= 75%`、翻转 `<= 4` [7d `<= 6`]、`|meanDiff| >= 3%`）、其余 `low`（易翻）。若当前即时方向与历史主导方向相反，界面标红「已反转」。
- **点差回本时间（`web/src/var-screener.ts`）**：
  - 吃单模式（默认）：`totalCostBps = varSpreadBps + extSpreadBps + 2 * extTakerFeeBps`（Var 0 手续费；开+平穿过完整点差 `1×`，外所吃单开+平付 `2×`）；挂单 0 费模式：`totalCostBps = varSpreadBps`。
  - 统一 `8760` 小时/年：`paybackHours = (totalCostBps / 10000) / (absGapAnnualized / 8760) = totalCostBps * 0.876 / absGapAnnualized`。支持「即时费差」与「历史均值（仅样本充足时计算）」两种收益口径；费差 `<= 0.01%/年` 显示 `∞`；吃单模式下缺外所点差或费率时按已知项算下界并前缀 `≥` 与中文标注（`仅含Var点差` / `未含外所点差` / `未含外所费率`），排序与顶部「最快回本」KPI 优先完整成本对，且吃单模式下开启 `maxPaybackDays` 回本上限筛选时严格要求 `complete === true`（拒绝缺失外所成本的下界误命中）。（零库表/配置契约变更，可无损回滚 `v0.392.1` / `v0.391.2`。）

## 4 服务端与接口

executor 使用原 [模块清单](../src/service/executor-modules.ts) 挂载 HTTP、功能开关与权限。启用后以私有 IPC 长连接声明采集。market 持有 `varScreener` 操作组，运行公开轮询、开休市与按需实时价、他所费率和筛选视图。监控暂停或未配置时，沿用按需公开 REST，独立排行保活不算监控运行。停用、停服或 IPC 声明断开时清除旧状态并取消采集。market 接收的声明与操作参数是公开读取选项、关注的标的和有界限流期限。[行情操作组](../src/market/observer-data.ts) · [执行面观察装配](../src/service/observer-modules.ts)

原生跨所同步读取执行面投影。market 按统计快照分批发布完整目录，再发布同一快照的状态与实时价更新，保留原 `fetchedAt`、三档报价与已确认的 RWA 类型。首份快照未收齐、连接换代或统计超过 10 分钟时，标的列表使用内置目录并标为 `static`，详情和连接器继续按需直读公开统计。预览和实盘继续独立核验认证盘口与账户。

market 和 executor 在各自私有状态目录使用同名 `var-screener-retry-at` 文件。接管时 market 取两个目录中有效限流期限的较晚值。确认 HTTP 429 后，market 从 `Retry-After` 的秒数或 GMT 日期算出截止时间，原子写入自身目录，再经 IPC 立即同步到 executor。正常停止 executor 时，释放采集答复回传最终有效截止时间。两端继续接受旧文件格式，忽略过期、损坏或超过当前时间 120 秒的截止。存储失败时，采集进程在内存中等待。WS 与 24 小时统计在切换采集进程后重新积累。

即使 market 已写入截止后被强制终止、来不及发送 IPC，当前安装器也会在旧采集启动前取回该文件中的期限。只回退 market 时，安装器将期限写入执行目录内的 `var-screener-retry-at-handoff`。仍在运行的 executor 开始本地采集或重新向 market 交接时取两份有效期限的较晚值。回退到 `v0.166.2` executor 时，安装器先停止原执行进程。有新版 market 采集来源时，先确认其采集已经结束并取回期限。安装器再合并执行目录的有效期限，写入旧版可读的 `var-screener-retry-at`。此前已单独回退 market 时，仍会合并执行目录内的交接文件。用当前或更新的 `install.sh --version v0.166.2` 回退。`v0.166.2` 自带的安装器只能使用已同步到执行目录的期限。

组件可回退到 `v0.166.2`。旧 executor 启动本地筛选，新 market 等待启用声明。已配置行情套接字的新 executor 只在同代旧同行明确返回未知操作时恢复本地采集，并在切换到新同行前关闭它。断开、超时或协议不兼容时返回 503 并回退原生目录，连接恢复后重新声明。无套接字的独立运行直接使用本地筛选。

- **后台采集（`src/var-screener/feed.ts`）**：
  - REST 每轮完成后等待 30 秒再开始下一轮，单次请求由 `src/any-signal.mjs` 的 `anySignal` 绑定 10 秒超时。遇到 429 时，重试还须等到 `Retry-After` 指定的时刻（5–120 秒，默认 30 秒）。失败时保留本次运行中上次成功的快照与中文原因。
  - 页面读写（`view({ touch: true })` / `setWatch`）触发 `touchViewer()` 唤醒 `/prices` WS 与兜底多所 REST，空闲 120 秒休眠；显式关注列表（最多 20 个标的）2 分钟未续期时回退到按默认双低规则自动挑出的前 20 个开市标的。
- **HTTP 接口（`src/service/observer-http.ts` 声明路由，`src/http.ts` 校验权限）**：
  - `GET /api/var-screener`：支持 `?onlyOpen=0|1`（仅开市）、`?compact=0|1`（精简名称并每标保留最高费差或指定外所 1 所），以及执行面后过滤 `?symbol=<SYM>`（单标全量，保留全部 11 所外所并由执行面目录附带三档原始买卖报价 `quotes` 与 `confirmedRwaKind`）、`?venue=<已接入外所>`、`?category=<类别>`；页面会话读唤醒按需流并接入 `src/read-view.ts` 204/增量协商；只读令牌（`src/read-token.ts` `public` 范围）以 `touch: false` 读取当前内存快照，不触发任何外部请求。
  - `GET /api/var-screener/screen`：执行面基于全量未压缩视图与历史资金费统计运行共享 `src/var-screener/analytics.ts`（`filterAndRankVarScreener`），支持全部页面筛选条件、排序、双口径点差回本与稳定度评估、分页（`limit=0–200` 默认 `30`、`offset`、`includeVenues=0|1`），`limit=0` 仅返回状态与全市场 KPI（<2 KiB）；保持 `OBSERVER_PROTOCOL = 1` 不改 `market` IPC，旧版 `market` 下历史统计缺失时优雅降级并保留实时筛选与回本；只读令牌（`public` 范围）以 `touch: false` 纯本地只读。
  - `GET /api/var-screener/funding-stats`：支持 `?window=24h|3d|7d`（默认 `24h`）及可选裁切参数 `venue=<已接入外所>`、`sufficient=0|1`、`symbol=<SYM>`、`grade=high|medium|medium_plus|low|insufficient`、`limit=0–2000`、`offset`；接入 204 缓存与只读令牌 `public` 白名单，纯读内存缓存不触发外网请求；连接旧版 `market`（IPC 返回 404）时优雅返回 `501 unsupported`，正常断链返回 `503`。
  - `GET /api/var-screener/history`：支持 `?symbol=<SYM>&venue=<VENUE>&hours=24|72|168`（默认 `24`）；返回单对 15 分钟桶完整时序点与详细统计（含 IQR 与极值），接入 204 缓存与只读令牌 `public` 白名单（允许参数 `['symbol', 'venue', 'hours']`），纯读本地库/内存不触发外网请求；旧版 `market` 返回 `501`。
  - `POST /api/var-screener/watch`：须带会话与 `x-pa-executor: 1`；接收 `{ symbols: string[] }`（最多 20 个 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/` 且剥离 `-PERP`/`-SWAP` 后非空，与 `VALID_WATCH_SYMBOL` 一致），同步 `/prices` 实时监控名单并返回 `{ watching, limit }`；前端 `web/src/api.ts` 已将其纳入只读查询类 POST 白名单（不误报写操作状态未知）。
  - **只读 MCP 接入**：`tools/mcp/var-screener.ts` 提供 `var_screener` 工具（`overview`/`screen`/`detail`/`funding_stats`/`history` 五视图，连旧服自动回退），`snapshot` 工具新增 `market.var_screener` 组；详见 [mcp.md](mcp.md) 第 9 节。

## 5 页面（`#/var-screener`）

表头的标记价排序、反向排序和「更多筛选」开合也会[在本机记住](frontend.md#行情与机会列表的筛选记忆)。排序下拉框同步显示当前表头和方向。重置或选择任一下拉排序会清除表头覆盖。

- **入口**：侧栏「市场与机会 → Var 标的筛选」（位于「快讯」之后），`GET /api/shell` 返回 `modules.varScreener: true` 时显示。
- **分类修正与 `nativeBases()`（`src/vendor/variational-stats.ts`、`src/var-screener/feed.ts`）**：`classifyAsset` 修正误分类——将 `DIA` 从 `KNOWN_ETF` 移除并收窄 `Trust`/`Fund` 正则使 `TWT`/`GIGGLE` 保持 `'crypto'`，扩充企业法律后缀（`Incorporated|S.p.A.|A/S|Oyj|N.V.|PBC|& Co.`）及非冲突白名单代码（如 `BRKB`/`XIAOMI`/`NVDL`）使 `BSP`/`JPM`/`NVO`/`NOK`/`TXN` 等准确识别为 `'equity'`/`'etf'`；`listingDetail()` 透传 `/prices` WS 实测确认的 `confirmedRwaKind`（`P-RWA/EQY-*` → `'equity'`，`P-RWA/ETF-*` → `'etf'`）；`nativeBases()` 额外按 24h 成交额排序补充已核对 1:1 股票/ETF 永续，同时保持 `cryptoBases()` 仅含加密永续；`scripts/variational-request.py` 与 `src/monitor/variational-transport.ts` 同步允许 `perpetual_rwa_future` 携带 `kind: 'etf'`。
- **能力**：页头 5 个状态胶囊（REST 统计更新时间、开休市 WS、按需实时价 WS、他所资金费来源与可用所数、历史资金费落盘/降级状态）；4 格 KPI 摘要（含已匹配他所数量、当前最大跨所费差、最快点差回本与较稳以上标的数量）；筛选区支持搜索、Base/1k/100k 点差档位、当前/24h 中位口径、资产类别、合约类型、他所资金费筛选（`全部` / `仅有他所费率` / 11 个指定交易所）、多列排序（含「跨所资金费差」「点差回本」「资费稳定度」「历史均值费差」）、历史资金费窗口（`24h`/`3d`/`7d`）、回本收益口径（`即时费差`/`历史均值`）、外所成本方式（`吃单 Taker`/`挂单 0费`）、资费稳定度筛选、回本上限（天及快捷预设）、总 OI 上下限与点差上限及快捷预设、最低 24h 成交额与三条质量开关；表格新增第 11/12 列展示「资费稳定」与「点差回本」（含 `已反转` 红色警示与缺项 `≥` 标注），展开行内由 `VarScreenerHistoryPanel.tsx` 展示各外所明细卡与基于 `SvgPlot` 的历史资金费与净费差三线图（>30 分钟自动断线、切换外所/窗口立即清空旧数据防串读）。当 `modules.nativeSpread` 启用且标的为 1:1 加密永续或通过 `knownEquityTickerOf` 核对的 1:1 股票/ETF 永续（其中股票/ETF 必须至少匹配一家已核对 1:1 的 `binance`/`bybit`/`okx` 外部费率），主行展示「跨所」入口且展开卡片中可点击「去原生跨所」跳转至 `#/native-spread/<SYMBOL>/<longVenue>/<shortVenue>`，按资金费套利有利方向自动预填多空场所（未启用 `nativeSpread`、非 1:1 股票别名、未核对股票、商品/指数或 `swap` 标的隐藏跳转入口）。
- **跨所跳转认 Hyperliquid（v0.205.0，随原生跨所 Hyperliquid 场所，R3，回滚版本 `v0.204.0`）**：「跨所」与「去原生跨所」的可选外所加上 `hyperliquid`。加密标的匹配 `venue: 'hyperliquid'`、合约名与标的同名的行；股票 / ETF 的 Hyperliquid 行在筛选数据里以 `venue: 'entropy'`、`symbol: 'io:<代码>'` 出现，只有通过已核对 1:1 目录（`verifiedEquityBase`）且代码与标的一致时才映射成 `hyperliquid` 腿，其余 `entropy` 行不给跳转。方向仍按资金费有利一侧预填；展开卡片里点某一外所时，按该行的场所或映射后的场所匹配。实现在 `web/src/native-spread-form.ts` 的 `varScreenerNativeHref`，详见 [native-spread.md](native-spread.md)「Hyperliquid 场所」。
- **页面精简（v0.184.1，R2，回滚版本 `v0.184.0`）**：只改展示，接口、筛选与排序逻辑、轮询和关注列表同步不变。[审查记录](reviews/2026-12-06-var-screener-simplify.md)
  - 页头只留一枚汇总胶囊（`数据正常` 或 `异常：<数据源>`，待机不算异常），点击展开原来的五项状态。
  - KPI 四格各留一个关键数字：命中标的、最快点差回本、最大跨所费差、资费较稳以上。
  - 筛选区常显搜索、排序、资产类别、他所资金费、总 OI 上限、点差上限和「仅看开市」；其余条件收进「更多筛选」，折叠时按钮显示偏离默认值的项数。
  - 表格由 12 列减为 10 列：序号并入标的列，24h 点差中位并入点差列副行，他所各所费率只在展开明细里显示。分位、多空 OI、三档点差、实时价漂移、结算周期和回本成本改为单元格悬停提示。`已反转`、`报价较旧`、`休市` 与缺项 `≥` 标注仍在主行。
  - 口径说明改为页尾可折叠的一段。
- **本地预览**：`pnpm build:web; node scripts/dev-var-screener.ts --port 4735`（使用 `test/var-screener-fake.ts` 预置 4 天模拟历史桶与替身双边盘口数据，支持直接从 `#/var-screener` 查看曲线/回本并跳转 `#/native-spread` 演练与浏览器验收，不连真实外网）。

## 6 验证记录

- **类型检查与构建**：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过；`pnpm build:web`（Vite 构建 `web/dist`）通过。
- **组件依赖隔离**：`node deploy/component-digests.mjs .` 通过，无 `src/varlighter/` 或非 `src/` 依赖进入执行面指纹。
- **单元测试（Windows 本机）**：`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`test/read-view.test.ts`、`test/news-page.test.ts`、`web/test/api.test.mjs` 共 52 项全部通过；`test/read-token.test.ts` `--test-name-pattern "白名单"` 通过；`v0.151.0` 新增 `web/test/native-spread-form.test.mjs` 对「Var 筛选跳原生跨所」方向计算及空/股票/未支持所边界的覆盖全部通过。覆盖 REST 负数 100k 过滤、24h 中位数、WS `/market_status` 与 `/prices`（退订/断线/休眠清除旧价、晚到退订帧丢弃、`unsupported` 降级、首次 `open` 单次订阅）、多所年化换算与命名空间隔离、Binance `fundingInfo` 缺失拒绝猜 8h 及失败缓存保留、418/429/451 降级、热切换、`ReadViewCache` 204 与 `< 1 MiB` / `?compact=1` `< 512 KiB`、以及鉴权/CSRF/只读令牌 `touch: false`。
- **双视口浏览器验收**：在 `node scripts/dev-var-screener.ts --port 4735` 替身服务上完成 `1280×800` 与 `390×844` 实测（页头 4 胶囊与 4 KPI 含「有他所费率」「最大费差 33.9% (ALT1/BN)」、`ALT1` 5 所展开/收起卡片网格与 `MCD`/`EIDO` 股票/ETF 匹配、`#vs-ext-venue` 与 `#vs-sort` 筛选排序及「恢复默认」、`390×844` 下 2×2 KPI、`html/body` 宽度 `380px` 无整页溢出且 `.table-wrap` 独立滚动；零 console/pageerror/CSP 错误，零 `[style]` 属性）。`v0.151.0` 增量复验同时确认 `BTC`/`ETH` 显示跳转链接而 `EIDO`/`MCD`/`XAU`/`DIS`/`US500` 等无跳转入口，展开 `BTC` 后点击 `去原生跨所` 直接跳入 `#/native-spread/BTCUSDT/binance/variational` 并完整加载双边详情与 Var 会话表单。
- **独立审查与 Linux CI**：经两轮独立只读 R2 审查，第 2 轮结论为 **P0 = 0、P1 = 0**，全部 P2/P3 已在同批关闭并复验，详情见 [2026-12-02-var-screener.md](reviews/2026-12-02-var-screener.md)；`v0.151.0` 原生跨所跳转与双边详情另经 R3 两轮独立审查（第 2 轮 **P0 = 0、P1 = 0**），详情见 [2026-12-02-native-spread-var-details.md](reviews/2026-12-02-native-spread-var-details.md)。本机 Windows 跳过的全套 Linux 语义单测与安装测试交由 GitHub Actions Ubuntu CI 运行验证；真实 Variational 与四所生产网络延迟、451 实际可用性待服务器上线后观察。
