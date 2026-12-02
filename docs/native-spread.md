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

自动开仓看空腿买一相对多腿卖一的溢价，自动平仓看空腿卖一相对多腿买一的溢价，两者均为百分比毛价差。达到开仓下限或平仓上限后重新预览，在确认过的账户上执行。实际成交后按已确认成交量对冲。回报未知沿原客户订单号核对，残余风险转人工。规则、轮数、持仓与任务共用执行器账本。每次触发在同一 SQLite 事务内受理双腿任务并写入规则的在途记录，任何一步失败都会整体回滚。使用模块独有的附加表，v0.143.0 可照常打开原主库。首腿发送前再次核对两腿名义额，任一腿超过开仓预算时等下次机会。首腿已有成交时，对冲腿按市价成交，实际名义额可能超过当时估算。盘口移动或 IOC 零成交的任务在确认两腿均无成交后恢复等待。持仓或执行账本无法核对时，页面保留原因和任务编号，持仓标为待核对。页面中的等量持仓为上次核对记录；主动停止后，实际持仓交由用户在两家交易所核对。关闭浏览器不影响已启动规则。页面刷新后按原请求编号查询手动委托或规则的受理结果。

本次改版（`v0.151.0`）回退基线为 `v0.150.0`（历史库兼容基线仍为 `v0.143.0`）。因 `v0.150.0` 的 `parseNativeTicket` 与执行器仅接受 Binance、Bybit、OKX 三所，回退前须先停止所有自动规则（尤其是含 `variational` 的规则与 12 币种之外的动态合约规则），在任务进度与各交易所核实并结清在途单、两腿持仓及未决敞口，再在系统更新中选择旧版本 `v0.150.0`。保留数据目录。真实账户按所的成交及恢复结果待实测。

手动恢复历史主库前，先停止服务并撤下原生执行账户。恢复后在无下单账户的页面停止未结束规则，核对所有在途任务、交易所实际持仓、成交与轮数，再接回账户。软件升级与版本回退保留当前执行账本。
