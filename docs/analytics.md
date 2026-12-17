# 策略级归因分析、组合绩效与统一执行质量（`#/analytics`，R2，回滚版本 `v0.311.0`）

## 1. 范围与设计边界

本模块为平台补齐纯本地只读的组合级归因分析、风险调整绩效与跨策略执行质量监控层：

- **纯本地只读（0 阻塞外网请求）**：只读本进程 SQLite 账本（`asset.sqlite` 异步 `await asset.history()`、`executor-live.sqlite`、`oil-pnl.sqlite`）、各模块本地内存/视图快照与 DEX 本地 IPC（`DexForward.page(..., { noFetch: true })`，基于仓库统一 `anySignal` 有界超时 `1,500ms`，遵守 L206）；`overview()` 单次请求内对共享本地源与 DEX `live`/`maker` IPC 做请求级去重。
- **零主库表结构改动**：不修改任何现有交易主库或策略库迁移脚本，回滚无需迁移数据。
- **严守四进程隔离**：`src/service/analytics/**` 严禁导入 `src/varlighter/**`，所有 DEX 价差数据仅通过 `DexForward` IPC 读取。
- **诚实口径（不臆造、不补 0）**：任一模块账本未记录的分项（如手续费明细缺证、资金费、美元滑点、ACK 毫秒延迟）严格输出 `null`，并在 `dataQuality` 与 `notes` 中如实注明统计口径；纯模拟盘策略（`fundingbook`）显式标注 `paperOnly: true` 并排除在实盘合计之外。
- **会话专属权限**：所有 `/api/analytics/*` 路由均不在 `READ_TOKEN_ROUTES`，且处理器内部二次校验 `request.access === 'session'`，任何 scope 的只读令牌（`public` / `system` / `portfolio`）一律返回 `403`。

## 2. HTTP 接口契约

所有接口均仅支持已登录页面会话 `GET` 请求，拒绝未知或重复查询参数（`400 invalid_query`）：

| 路径 | 查询参数 | 说明 |
| --- | --- | --- |
| `GET /api/analytics/overview` | `range=7d\|30d\|90d\|all`（默认 `30d`） | 返回组合绩效、策略级归因拆解与执行质量完整聚合快照 |
| `GET /api/analytics/attribution` | `range=7d\|30d\|90d\|all`、`module=<模块键>`（可选） | 返回全部或指定单个策略模块的 PnL 归因与模拟/实盘偏差 |
| `GET /api/analytics/execution` | `range=7d\|30d\|90d\|all` | 返回跨策略执行质量明细与池化汇总 |
| `GET /api/analytics/export` | `kind=attribution\|daily\|execution`、`range=...`、`format=csv\|json`（默认 `csv`） | 下载 CSV 或 JSON 报表，带 `Content-Disposition: attachment`、`X-Analytics-Rows`、`X-Analytics-Truncated` 响应头 |

### 导出安全与上限

- **CSV 公式注入中和（`src/service/analytics/export.ts`）**：所有字符串单元格先做脱敏（`redactDiagnostic` + `redactClientAddresses` + 绝对路径剥离），再将内嵌 `\r\n`/`\r`/`\n` 折叠为空格以防跨行伪造；凡以 `=`、`+`、`-`、`@`、`\t`、`\r` 开头（含前导空白、Unicode 空白、BOM 或换行前缀）的字符串均前置单引号 `'` 并按 RFC 4180 双引号包裹。有限 JS 数值列按安全纯十进制字面量序列化（不含公式运算符，便于表格直接汇总）。
- **双上限防护**：CSV 与 JSON 导出均强制 **最多 2,000 行** 且 **UTF-8 字节数不超过 2 MiB**，触发截断时通过响应头 `X-Analytics-Truncated: 1` 及 JSON `truncated: true` 显式告知。
- **零敏感泄露**：不输出任何凭据、私钥、完整账户 UID、钱包地址或服务器绝对路径。

## 3. 各策略模块真实字段口径与缺失项

### 3.1 PnL 归因口径（`src/service/analytics/pnl-attribution.ts`）

统一记账符号约定：`grossPnlUsd` 为扣费/扣资金费前的已实现交易毛盈亏；`feesUsd` 为成本口径（正数表示支出，负数表示净返佣）；`fundingUsd` 为资金费净收支（正收负付）；`slippageUsd` 仅在账本直接记录美元滑点时输出；`netPnlUsd = grossPnlUsd + fundingUsd - feesUsd`（或取模块权威净值字段）。

| 模块键 | 数据来源（真实本地结构） | 已覆盖分项 | 诚实留空（`null`）与口径说明 |
| --- | --- | --- | --- |
| `oil` | `oilPnl.read({ range })` (`oil-pnl.sqlite`) | `grossPnlUsd` (`realized`), `feesUsd` (`-fee`), `fundingUsd` (`funding`), `netPnlUsd` | `slippageUsd`、`tradeCount`、`winRate` 为 `null`（交易所分笔流水不含回合胜率）；`all` 窗口受本地 90 天保留期限制按 `90d` 统计 |
| `hynix` / `goldoil` / `native-spread` | `executor-live.sqlite` (`jobs` 表，经 `marketOfSymbols` 归类) | `tradeCount`（已完成任务数） | 全部 PnL / 手续费 / 资金费 / 滑点 / 胜率为 `null`（执行库未独立归集已实现盈亏账本） |
| `crossex` | `crossEx.readonlyState()` (`job.batches`, `job.lastOrders`) | `tradeCount`（当前任务批次数 `job.batches`）, `feesUsd`（当前任务全部已成交回执均为 USD/USDT/USDC 计价时） | 全部 PnL / 资金费 / 滑点 / 胜率为 `null`（本地仅保留当前任务摘要；`job.done` 为股数字符串非笔数） |
| `cex-wick` | `cexWick.views.state()` + `history()`（分页最多 500 笔） | 实盘 `grossPnlUsd` (`realizedPnlUsd`), `feesUsd`, `netPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`shadow` vs `live`) | `fundingUsd`、`slippageUsd` 为 `null`（滑点 bps 见执行质量）；缺少成交均价证据的平仓不计入金额汇总 |
| `exdiv-arb` | `exdivArb.engine.stateView({ readonly: true })` (`positions` + `recentJobs`) | 实盘 `grossPnlUsd`（`pos.realizedPnlUsd` 为两腿未扣手续费毛价差）, 关联任务逐腿 `feeUsd` 齐全时的 `feesUsd` 与 `netPnlUsd = gross - fees`, `tradeCount`, 扣费净 `winRate` + `paperVsLive` (`shadow` vs `live`) | `fundingUsd`、`slippageUsd` 为 `null`；`ExDivJobLeg.filledQty` 为十进制字符串；任一实盘平仓缺少逐腿 `feeUsd` 时 `feesUsd`/`netPnlUsd`/净 `winRate` 如实留空（仅输出毛盈亏） |
| `apyx-exec` | `apyx.views.exec.stateView({ touch: false })` + `historyView()` | 实盘 `netPnlUsd` (`realizedPnlUsd`), `feesUsd` (`hedgeFeeUsd`), `grossPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`observe` vs `live`) | `feesUsd` 仅计 Binance STRC 对冲手续费（CoW/Kyber 盈余/燃气内嵌成交价）；`fundingUsd`、`slippageUsd` 为 `null` |
| `apyx-flash-loop` | `apyx.views.flashLoop.stateView()` + `historyView()` | 实盘 `netPnlUsd` (`realizedPnlUsdc`), `feesUsd` (`hedgeFeeUsdc`), `grossPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`observe` vs `live`) | USDC 按 1:1 折算 USD；链上 ETH Gas 未折算并入 `feesUsd`；`fundingUsd`、`slippageUsd` 为 `null` |
| `options` | `options.views.performance()` (`groups`) | `netPnlUsd` (`netPnl`), 开平仓/交割费完整时的 `feesUsd`/`grossPnlUsd`, `tradeCount`, `winRate` | 期权无永续资金费（`fundingUsd: null`），无滑点账本（`slippageUsd: null`），无模拟盘 |
| `fundingbook` | `fundingbook.views.state()` (`book`, `rounds[]`) | `grossPnlUsd` (`realized`), `feesUsd` (`fees`), `fundingUsd` (`funding`), `netPnlUsd`, `tradeCount` (`rounds.length`) | `paperOnly: true`（纯模拟盘自开账累计，非按窗口切片），**不计入实盘合计**；滑点与手续费合并在 `feesUsd` |
| `mev` | `mev.views.state()` (`transactions`, `opportunities`, `tokens`) | 成功交易 `tx.profitUsd` 链上已扣 `bribeEth`，按 `gross = profitUsd + bribeEth*px`、`fees = (feeEth + bribeEth)*px`、`net = profitUsd - feeEth*px` 保持 `gross - fees === net`（`reverted` 记 `gross=0, fees=feeEth*px, net=-fees`）；`paperVsLive` (`opportunities` vs `transactions`) | 无 WETH 现价时无法折算非零 Gas/Bribe，对应金额项为 `null`；`fundingUsd`、`slippageUsd` 为 `null` |
| `dex-live` | DEX IPC `GET live` (`noFetch: true`) | 按 `id` 合并去重 `trades` 与 `tradedMore: LivePosition[]` 并剔除零成交 `not_filled` 记录，输出 `netPnlUsd`, `feesUsd` (`a.feesUsd + b.feesUsd`), `grossPnlUsd`, `tradeCount`, `winRate` | `fundingUsd`、`slippageUsd` 为 `null`；当 `totals.trades` 大于视图保留数（最多 50 笔有成交）时标明截断 |
| `dex-scalp` | DEX IPC `GET scalp/profit?hours=<h>&points=0` | `grossPnlUsd`, `feesUsd`（扣返佣净费）, `netPnlUsd`, `tradeCount`, `winRate` | `fundingUsd`、`slippageUsd` 为 `null`；`all` 传 `hours=0` 查全量保留窗口（最多 90 天）；`scalp/telemetry` 最多保留 14 天（336h） |
| `dex-maker` | DEX IPC `GET maker` (`trades`) | 实盘 `grossPnlUsd`, `feesUsd`, `netPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`observe` vs `live`) | `fundingUsd`、`slippageUsd` 为 `null` |

### 3.2 组合绩效口径（`src/service/analytics/portfolio-metrics.ts`）

- 数据源：`asset.sqlite` 的 `history().trend`（以 `adjusted` 表内净值口径剔除已记账出金影响），按服务端北京时间 `today` 切分 `7d` / `30d` / `90d` / `all`。
- 累计收益：需窗口内至少 2 个快照；起始表内净值非正时收益率百分比返回 `null`。
- 最大回撤：按历史滚动高点计算 `drawdownUsd <= 0` 与 `drawdownPct <= 0`，并记录最大回撤峰日、谷日与恢复日（未恢复为 `null`）。
- 年化夏普 / 索提诺比率：按 365 日历年（`Rf = 0`、`MAR = 0`）计算；**有效日收益样本数 `< 3` 时严格返回 `null` 并在 `annualizedNote` 注明当前样本数**；样本期波动率为 0 或无负收益日（下行波动率为 0）时同样诚实返回 `null` 而非 `Infinity`。

### 3.3 执行质量口径（`src/service/analytics/execution-quality.ts`）

- 聚合各策略真实记录的执行遥测：双腿执行库 `jobs`/`operations`（成交率、部分成交、卡单、残腿 `attention` 与对照预览盘口估算滑点；无 ACK 毫秒时间戳故延迟留空）、`cex-wick`（往返延迟 `roundTripMs`、实际滑点 `actualSlipBps`、残腿占比）、`apyx-exec`（Binance 对冲 `ackAt - sentAt` 延迟与成交/部分/未知状态）、`apyx-flash-loop`/`mev`/`options`/`exdiv-arb`/`crossex` 与 DEX IPC（`live`、`scalp/telemetry`、`maker`）。
- 跨策略汇总的延迟 `p50`/`p95` 与平均滑点基于各模块池化的原始样本计算；无遥测字段的模块绝不补 0 参与稀释。

## 4. 前端页面与回滚

- 路由：`#/analytics`，归属「总览与资产」工作区，名称「绩效归因」，总是显示。
- 独立懒加载：`web/src/AnalyticsPage.tsx`（经 `memo` 包裹）+ `web/src/analytics-model.ts` + `web/src/analytics.css`，复用 `SvgPlot`（`tooltip={() => null}` + 联动读数条，保证 0 内联 `style=` 与零新增 npm 依赖，`index.css` 0 增长）。
- **回滚**：无数据库结构、配置格式或 systemd 单元改动，直接按常规升级流程切回基线版本 `v0.311.0` 即可完整回滚。
