# 原生跨所套利展示相关套利仓位与执行账户资产审查

2026-12-02，R2（在「交易中心 → 原生跨所套利」`#/native-spread` 展示关联跨所套利仓位、未配平单腿敞口、原始持仓腿与执行账户资产，支持 Binance、Bybit、OKX、Variational 四所动态 1:1 加密永续合约、严格分离 `USDT`/`USD`/`USDC` 账户与持仓汇总、`跨币结算` 隔离、`POST /api/native-spread/refresh` 手动刷新及「带入平仓」一键回填，不改委托下单、对冲、划转或 SQLite 表结构）。基线 `f0ec0cc`（`v0.151.2`），目标发布 `v0.152.0`，回滚版本 **`v0.151.2`**（纯只读接口与展示增量，回退保留原有数据目录与账户绑定）。

范围（相对 `f0ec0cc` / `origin/main`）：

- 连接器、组合聚合、执行器与接口：`src/connector.ts`、`src/live/{binance,bybit,okx,values,variational}.ts`、`src/monitor/variational-transport.ts`、`src/vendor/variational-market.{mjs,d.mts}`、`scripts/variational-request.py`、`src/native-spread/{model,portfolio}.ts`、`src/executor.ts`、`src/http.ts`、`src/sim-venue.ts`、`src/simulation.ts`、`scripts/dev-monitor.ts`
- 前端界面与样式：`web/src/{NativeSpreadPage.tsx,native-spread-form.ts,api.ts,styles.css}`
- 测试与文档：`test/{native-spread,http,live-fake-binance,live-fake-bybit,live-fake-okx,monitor-variational}.test.ts`、`web/test/{api,native-spread-form}.test.mjs`、[native-spread.md](../native-spread.md)、[frontend.md](../frontend.md)、[live-results.md](../live-results.md)、本审查记录

两轮独立只读审查（每轮新开独立只读 `research` 子代理，上下文隔离；第 2 轮复核第 1 轮全部 `P1/P2/P3` 已闭环并收口仅剩的跨币名义展示细节，结论 **`0 P0 / 0 P1 / 0 P2 / 0 P3`**：

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1 | 本地开发期间 `origin/main` 已推进至 `v0.151.2`（`f0ec0cc`），旧基线比较会回退 `4h/8h` 周期放开、`StatsRejectionError`、`variationalBase` 及审查记录 | **已修**：完整变基至 `f0ec0cc`（`v0.151.2`）形成 `c019312`，保留全部 `v0.151.2` 实现与测试，并将回滚基线更新为 `v0.151.2` |
| R1 P2-1 | Binance 与 Bybit `nativePositions()` 仅按代码规则过滤，未调用 `connector.instrument()` 排除非加密 TradFi 永续 | **已修**：Binance 与 Bybit 均在 `nativePositions()` 对非零持仓合约并发校验 `connector.instrument()`，仅跳过显式 `基础币或永续合约身份不符` / `当前不可交易或不是 USDT 永续` 拒绝，保留 5xx/网络错误透传 |
| R1 P2-2 | `NativeSpreadPage.tsx` 用浏览器本地 `Date.now()` 判定 `slot.receivedAt` 陈旧度 | **已修**：`NativePortfolioView` 新增服务端时间戳 `now`（`emptyNativePortfolioView(now())` 与 `createNativePortfolio().view()` 输出），前端统一按 `portfolio.now` 判定 |
| R1 P3-1 | `createNativePortfolio.refresh()` 命中 `inFlight` 合流期间若新绑定未读账户，需等下一轮后台刷新 | **已修**：`await inFlight` 后检查 `hasUnreadSlot(syncSlots())`，若有全新未读槽位自动触发单次有界补读 |
| R1 P3-2 | Variational `nativePositions()` 建议对齐 `variationalBase` 16 字符上限；同币 `null` 浮盈亏渲染为 `— USDT` | **已修**：`src/live/variational.ts` 改用 `variationalBase`；`NativeSpreadPage.tsx` 提取 `moneyWithCurrency` 统一空值仅展示 `—` |
| R1 P3-3 | `optionalCash` / `optionalPositiveCash` 缺少独立科学计数法/溢出/截断边界单测 | **已修**：在 `test/native-spread.test.ts` 补齐 `1e60`、`1e59`、`1e-18`/`1e-19`、`'-0'`、空白/`null`、畸形输入与正数归一化全套断言，并补充四所 TradFi 跳过与 500 透传、`portfolio.now` 及并发补读单测 |
| R2 P3 | `NativeSpreadPage.tsx` 跨币结算分腿 `matchedNotional` 为 `null` 时仍拼接 `USDC`/`USDT` 后缀 | **已修**：第 2 轮复审后收口为统一调用 `moneyWithCurrency`，并完成终版编译构建与单测复核 |

独立审查确认无误的核心边界与兼容性：

- **D1 币种与精度语义**：账户权益按 `USDT` / `USD` / `USDC` 分列，`byPositionCurrency` 从去重 `rawLegs` 按 `USDT` / `USDC` 分列且不重算拆分；`crossSettlement: true` 组合将 `notional`/`unrealizedPnl` 置 `null` 并保留分腿匹配明细；缺失盈亏传播 `null`；Variational `equity = balance` 不重复叠加 `upnl`。
- **Variational 四文件白名单与 L207 清槽**：`GET /api/portfolio?compute_margin=true` 在 `src/vendor/variational-market.{mjs,d.mts}`、`src/monitor/variational-transport.ts`、`scripts/variational-request.py` 完全对齐；凭据移除、401 失效或 `unregisterAccount` 立即清槽。
- **鉴权、脱敏与 CSP**：`POST /api/native-spread/refresh` 经登录态、Host 与 `x-pa-executor` 校验，拒绝只读 Bearer 令牌（403 `read_only`），响应脱敏 `accountId`；页面 DOM `[style]` 属性数为 `0`，无脚本内联。

已运行：

- **终版类型检查、构建与单元回归**（最后一次代码修改后在 Windows 本机实测全部通过）：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（0 错误）。
  - `pnpm build:web`（`vite build --config web/vite.config.ts`）：通过（`built in 711ms`，0 外部化告警）。
  - `node --test --test-reporter=dot test/native-spread.test.ts test/native-spread-details.test.ts test/http.test.ts test/live-binance.test.ts test/live-bybit.test.ts test/var-screener.test.ts test/var-screener-page.test.ts web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs web/test/api.test.mjs`：**105/105 全通过**。
  - `node --test --test-reporter=dot "--test-name-pattern=传输|白名单" test/monitor-variational.test.ts`：**6/6 通过**（含真实 Python `variational-request.py` 白名单验证）。
- **双视口浏览器验收**（在 `node scripts/dev-monitor.ts --seed-native --port 4749` 替身后端完成）：`1280×800` 与 `390×844` 下三币种分列、跨币结算 `KAITOUSDT`、`ETHUSDT` 单腿敞口、展开 5 条原始腿、点击「刷新持仓与资产」（HTTP `200`）及 `BTCUSDT`「带入平仓 → 预览 → 确定发送 → 清仓同步」全部通过；桌面表格宽度 `1008px === 1008px` 无裁切、手机宽度 `380px <= 390px` 零整页溢出、DOM `[style]` 为 `0`。

未运行：

- Windows 平台限制跳过的 Linux 用例：`test/live-okx.test.ts` 的 `holdAccountLocks` 与 `test/monitor-variational.test.ts` 的 2 处 POSIX `0o600` 权限断言（推送分支与主线后由 GitHub Actions Ubuntu CI 全量实测验收）。
- 真实 Binance（普通单币 / 联合 / 组合保证金）、Bybit、OKX（含 TradFi 合同过滤与 `ctVal`）与 Variational 账户的实盘只读接口核对。
