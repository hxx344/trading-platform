# 合约价差原生跨所套利

入口包括：
- 「行情监控 → 合约价差 → 原生跨所套利」及机会表与展开详情中的「原生套利」并列入口（与「导入 CrossEx」同列 `.scanner-trade-entries` / `.perp-detail-actions`），「监控工具与设置」提供「原生三所」筛选预设；
- 「市场与机会 → Var 标的筛选」（`#/var-screener`）标的列表「跨所」入口与展开卡「去原生跨所」链接（`#/native-spread/<SYMBOL>/<longVenue>/<shortVenue>`，仅 1:1 加密永续且存在可用 CEX 配对、同时 `modules.nativeSpread` 已启用时展示，按资金费套利有利方向预填多空场所）；
- 交易中心「原生跨所套利」（`#/native-spread`）使用可编辑合约输入框（保留常用 12 币种 `<datalist>` 建议）与「双边标的详情」工作区。新增交易工作区沿用平台双腿委托的预览、确认和任务进度；手动模式可分别开仓、平仓，自动模式按用户确认的数量、开平阈值和轮数在执行服务运行。配对的买卖场所、开平阈值和额度设计参考 [Astro 的配对说明](https://github.com/astro-btc/Astro/blob/main/SDK-API.md)。

本次为 R3。复用「设置 → 从工作台导入」中的原油执行账户、原生签名连接器和唯一写者，并在原 Binance、Bybit、OKX 三所基础上新增 **Variational（`variational`）** 作为第 4 家原生跨所执行场所（共有标的为四所中任意两所支持的 1:1 加密资产永续合约，Cex 侧仍为 `exchangeInfo` / `instruments-info` / `instruments` 动态校验与加载的 USDT 线性永续）。界面建议列表保留 BTC、ETH、SOL、XRP、DOGE、ADA、AVAX、LINK、LTC、BCH、DOT、SUI；明确排除已独立接入的专用合约（`CL`、`BZ`、`SKHY`、`SKHYNIX`、`XAU`、`ANT`）、`USDT` 本身，拒绝倍数代币、别名合约、非 USDT（CEX 侧）计价、RWA（如 Binance `TRADIFI_PERPETUAL`）及下架中合约；`src/oil/pushed.ts` 与各所历史持仓/账本专用列表保持不变，动态目录缓存采用有界淘汰（`cacheBounded`）。两腿按相同的基础币数量换算各所下单数量；当一边为 Variational（USDC 结算）对另一边 CEX（USDT 结算）时，界面与详情明确提示 `跨币结算` 保证金与计价币种差异（不做自动汇率换算）。每次预览核对交易目录、两腿盘口与账户。倍数代币、RWA、自动划转和杠杆变更另行评估。

Variational（`variational`）接入口径如下：
- 复用共享 `VariationalSession`（`vr-token` + `vr-ll-token`，通过 Python TLS 桥 `scripts/variational-request.py` 请求 `omni.variational.io`），「原生跨所」页面与合约监控共用会话存储；同钱包更新 token 保留 `credentialEpoch` 且不误触发 `409 account_busy`，切换钱包或移除绑定前在 `beforeSave` 校验 SQLite `locks` 锁冲突，`safeOnChange()` 隔离后台刷新同步回调异常；
- 下单通过 OLP 认证询价与市价单接口（`POST /api/orders/new/market`），声明 `capabilities.cancelable = false`；加密永续发给 `/api/quotes/indicative` 的合约编码固定为 `{ underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 }`（对应 Variational `P-<SYMBOL>-USDC-3600` 标识），不因市场实际资金费结算周期（`1h`/`4h`/`8h`）拒绝交易；`slipHeadroom()` 基于 `decimal.ts` 定点整数下取整至 `1e-6`，低于 `1 bp` 直接拒发并抛出 `VenueError('not-sent', ..., { reasonCode: 'price_moved' })`，绝不向上突破 `limitPrice`；`requireCreds(true)` 在写路径 `/me` 身份读取失败时先标记会话不可用再抛出 `'not-sent'`；
- 执行器 `src/executor.ts` 对 `capabilities.cancelable === false` 的场所跳过 `progress()` 中的无效 `cancel()` 调用，并在有界 `unresolvedGraceMs` 超时后升级为 `'attention'` 人工介入；自动规则在首腿市价零成交且 `reasonCode === 'price_moved'` 时恢复 `waiting`。

「双边标的详情」（`GET /api/native-spread/details` 与 `NativeSpreadDetails.tsx`）提供双所并发快照对比（350ms 标的防抖 + 400ms 数量防抖，每 5 秒轮询并支持手动刷新）：
- **价差对比**：开仓毛价差、平仓毛价差、中间价差、按目标数量的估算成交价差（CEX L2 吃单 VWAP 对照 Variational 认证 `indicative`）、盘口陈旧标记及 `跨币结算` 提示；
- **资金费对比**：两腿当前/预测单期费率（Variational 取 `predicted_funding_rate`，OKX `nextAt` 取 `fundingTime ?? nextFundingTime` 并校验 `settleCcy === 'USDT' && state === 'live'` 与无交割时间）、周期（1h/4h/8h）、折算 8h 与年化、下次结算时间，以及自动按多空方向计算的净资金费差与净收/净付方向；
- **盘口深度与买卖点差**：CEX 展示 L2 前 5 档（可展开前 10 档，无边框 `.text-button`）、`$1k`/`$10k`/`$100k`/目标数量吃单 VWAP 与 bps 冲击（前 20 档深度不足以完全成交时标注 `*` 及图例说明）；Variational 明确标注 **「OLP 询价分档（非 CLOB 订单簿）」**，展示公开三档报价（`1k`/`10k`/`100k` 规模级别）、登录后按同 `probeQty` 并发拉取的认证实时询价（`indicative`）与 `qty_limits` 可交易上下限/步长，以及 Var 市场开休市状态、总 OI 与 24h 成交量、双方合约规格与当前绑定账户持仓。

### 执行账户资产与相关套利仓位（`v0.152.0` / `v0.152.1`）

`#/native-spread` 页面上方展示「执行账户资产」与「相关套利仓位」（数据来自 `src/native-spread/portfolio.ts` 挂载于 `GET /api/native-spread/state` 的 `portfolio` 字段，支持头部「刷新持仓与资产」触发 `POST /api/native-spread/refresh`，手动刷新带 2 秒节流与并发去重，未读新绑定自动旁路节流，不改动任何执行或下单状态机）：
- **四所全量只读覆盖（含股票/ETF 与其他永续）**：并发读取 Binance（`/fapi/v3/positionRisk` + `/fapi/v3/account` 或 Portfolio Margin `/papi/v1/account` + `/papi/v1/balance` + `/papi/v1/um/positionRisk`）、Bybit（`/v5/position/list` 按 `limit=50` 分页 + `/v5/account/wallet-balance`）、OKX（`/api/v5/account/positions?instType=SWAP` 按 `ctVal * ctMult` 换算并计算 `quantity * markPrice` + `/api/v5/account/balance`）及 Variational（`/api/positions` + `/api/portfolio?compute_margin=true`，其中 `equity = balance` 不重复叠加 `upnl`）。账户全量持仓展示模式排除原油 `CLUSDT`/`BZUSDT` 与金油 `XAUUSDT` 专用商品合约，但保留全部加密线性永续、**股票/ETF 永续**（优先依据各所官方目录字段与 Variational 有界单飞预热的 `/metadata/v2/stats` 分类并辅以 `perpetual-equities.mjs` 归一化 `canonicalBase`，如 Bybit `AMDSTOCKUSDT` → `AMD`、Bybit `XIAOMIUSDT (01810)` → `XIAOMI`、`BRKB` → `BRK.B`、Binance `TRADIFI_PERPETUAL` / `EQUITY`、OKX `instCategory: '3'`、Variational `perpetual_rwa_future` 股票/ETF）及其他 USDT/USDC 永续，同时显式加密类别（`PERPETUAL`+`COIN`、`symbolType` 为 `''`/`crypto`/`innovation`、OKX `instCategory: '1'`/`'2'`、Variational `perpetual_future` 且无股票类目信号）不被股票别名表误覆盖；Binance 单合约步长差异及 Bybit 缺失 `symbolType`（与 `instrument()` 一致保持不可交易）均安全降级为 `other` 不拖垮或静默丢弃持仓，HTTP 500 与网络故障仍严格上抛（Variational 公开 `stats` 异常仅在无过滤读仓时降级 `tradableNative: false`）。
- **跨资产类别隔离与详细持仓字段**：四所同时返回 `venueSymbol`（Variational `swap` / `perpetual_cfd` 带 `-SWAP` / `-CFD` 区分同标的不同合约形态）、`canonicalBase`、`assetClass`（`crypto` / `equity` / `other`）、`tradableNative`、`leverage`、`liquidationPrice` 与 `updatedAt`；跨所配对严格限制在同 `(assetClass, canonicalBase)` 内（如 `equity:USDE` 不与 `crypto:USDE` 混配）；「带入平仓」及自动规则仍严格仅限 `assetClass === 'crypto' && tradableNative` 的 1:1 加密原生合约（股票/ETF 配对仅展示并禁用「带入平仓」），`connector.instrument()` 与下单路径保持零放宽。「各账户持仓明细」默认展开并带明确折叠箭头，展示资产类别、交易所原合约名、杠杆倍数、强平价及更新时间。
- **三币种严格分离与跨币结算隔离**：账户权益按 `USDT`（Binance 普通单币）、`USD`（OKX、Bybit 及 Binance 联合/组合保证金）与 `USDC`（Variational）分列汇总，持仓名义额与未实现盈亏按 `USDT` 与 `USDC` 分离汇总，缺失未实现盈亏时保留 `null`（不伪造 `0`）；配对优先匹配未结束自动规则，再按确定性自然配对合并跨所多空腿，多组配对拆腿时不重算总持仓汇总；当多空分属 `USDC` 与 `USDT`（如 Variational 对 Binance/Bybit/OKX）时标记 `crossSettlement: true`（界面显示 `跨币结算`），组合总名义/盈亏置 `null` 而保留分腿 `matchedNotional` 与 `matchedUnrealizedPnl`。
- **故障域隔离、L207 吊销清槽与平仓保护**：每所余额与持仓各有独立槽位与失败时间戳（单侧失败不影响另一侧与历史快照）；`credentialVersion` 变更或 Variational 会话撤销 / `available() === false` 时立即清除对应槽位；运行中的自动规则占用组合、非 1:1 加密原生可执行合约（含股票/ETF）或 OKX 持仓 `marginMode` 与绑定 `accountMode` 不一致时保留可见但禁用「带入平仓」按钮；其余可平配对支持一键「带入平仓」（切换手动平仓并回填标的、多空场所与配对量），终态任务与账户变更置脏并在后台循环触发刷新。

**回退说明（`v0.152.1`）**：本次为纯只读持仓展示增量（不改数据库结构与下单执行状态机），回退基线仍为 **`v0.151.2`**（或 **`v0.152.0`**）。可在系统更新直接切回，保留原有数据目录与账户配置。

自动开仓看空腿买一相对多腿卖一的溢价，自动平仓看空腿卖一相对多腿买一的溢价，两者均为百分比毛价差。达到开仓下限或平仓上限后重新预览，在确认过的账户上执行。实际成交后按已确认成交量对冲。回报未知沿原客户订单号核对，残余风险转人工。规则、轮数、持仓与任务共用执行器账本。每次触发在同一 SQLite 事务内受理双腿任务并写入规则的在途记录，任何一步失败都会整体回滚。使用模块独有的附加表，v0.143.0 可照常打开原主库。首腿发送前再次核对两腿名义额，任一腿超过开仓预算时等下次机会。首腿已有成交时，对冲腿按市价成交，实际名义额可能超过当时估算。盘口移动或 IOC 零成交的任务在确认两腿均无成交后恢复等待。持仓或执行账本无法核对时，页面保留原因和任务编号，持仓标为待核对。页面中的等量持仓为上次核对记录；主动停止后，实际持仓交由用户在两家交易所核对。关闭浏览器不影响已启动规则。页面刷新后按原请求编号查询手动委托或规则的受理结果。

本次改版（`v0.151.0`）回退基线为 `v0.150.0`（历史库兼容基线仍为 `v0.143.0`）。因 `v0.150.0` 的 `parseNativeTicket` 与执行器仅接受 Binance、Bybit、OKX 三所，回退前须先停止所有自动规则（尤其是含 `variational` 的规则与 12 币种之外的动态合约规则），在任务进度与各交易所核实并结清在途单、两腿持仓及未决敞口，再在系统更新中选择旧版本 `v0.150.0`。保留数据目录。真实账户按所的成交及恢复结果待实测。

手动恢复历史主库前，先停止服务并撤下原生执行账户。恢复后在无下单账户的页面停止未结束规则，核对所有在途任务、交易所实际持仓、成交与轮数，再接回账户。软件升级与版本回退保留当前执行账本。
