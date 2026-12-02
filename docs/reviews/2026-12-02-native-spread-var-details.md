# 原生跨所接入 Variational、Var 筛选跳转与双边详情审查

2026-12-02，R3（在「交易中心 → 原生跨所套利」接入 `variational`（Var）作为第 4 家原生执行场所，复用共享 `VariationalSession`、`vr-token`/`vr-ll-token` 与 Python TLS 桥并提供会话内嵌配置；支持从「行情监控 → Var 标的筛选」对符合条件的 1:1 小时频加密永续直接跳转到 `#/native-spread/<SYMBOL>/<longVenue>/<shortVenue>` 并按资金费套利方向预填多空场所；新增 `GET /api/native-spread/details` 与 `NativeSpreadDetails.tsx` 双边标的详情面板对比开平仓/中价/目标数量滑点价差、资金费率（cycle/8h/annualized/下次结算/净费差）、CEX L2 盘口深度与 `$1k`/`$10k`/`$100k`/目标数量冲击 VWAP，对照 Var「OLP 询价分档（非 CLOB 订单簿）」、认证实时询价、`qty_limits` 与市场 OI/24h 成交量及持仓规格）。基线 `bff29f5`（`v0.150.0`），目标发布 `v0.151.0`，回滚版本 **`v0.150.0`**（不改 SQLite 表结构，保持历史库兼容基线 `v0.143.0`；因 `v0.150.0` 的 `parseNativeTicket` 仅接受 `binance`/`bybit`/`okx` 三所，回退前须先停止所有自动规则——尤其是含 `variational` 的规则与非 12 币种动态规则——并在任务进度与相关交易所核实清仓、结清在途与未决敞口后再切回旧版本）。

范围（相对 `bff29f5` / `origin/main`）：

- 连接器、执行器、会话与桥接：`src/connector.ts`、`src/live/variational.ts`、`scripts/variational-request.py`、`src/vendor/variational-market.{mjs,d.mts}`、`src/executor.ts`、`src/sim-venue.ts`、`src/contracts.ts`、`src/market/books.ts`、`src/native-spread/{rules,symbols,details}.ts`、`src/monitor/variational-{session,transport}.ts`、`src/service/{main,monitor,import-workbench,market-books,oil,oil-config}.ts`、`src/oil/{market,pushed,rules}.ts`、`src/var-screener/{feed,model}.ts`、`src/http.ts`、`scripts/dev-var-screener.ts`
- 前端界面与样式：`web/src/{App,NativeSpreadDetails,NativeSpreadPage,VarScreenerPage,MonitorVariationalSession}.tsx`、`web/src/{native-spread-form,monitor-variational}.ts`、`web/src/styles.css`
- 测试与文档：`test/{native-spread,native-spread-details,monitor-variational,http,oil-pushed,workspace-nav}.test.ts`、`web/test/native-spread-form.test.mjs`、[native-spread.md](../native-spread.md)、[var-screener.md](../var-screener.md)、[frontend.md](../frontend.md)、[live-results.md](../live-results.md)、本审查记录

两轮独立只读审查（每轮新开独立只读 `research` 子代理，上下文隔离；第 2 轮逐项复核第 1 轮全部 P0/P1/P2/P3 修复已闭环，结论为 **`0 P0 / 0 P1 / 4 P2 / 2 P3`**，达到 R3 合并门槛）：

1. **第 1 轮（双路并行：后端安全与执行 + 前端与测试）**：检出 **`2 P0 / 2 P1 / 9 P2 / 3 P3`**（含部分由基线合并触发项）。
2. **第 2 轮（新开 `R3 Round-2 Independent Reviewer` 复核全量修复与边界）**：确认第 1 轮所有 P0、P1 与登记 P2/P3 均已正确闭环，无任何遗留或新引入 P0/P1，结论为 **`通过（0 P0 / 0 P1 / 4 P2 / 2 P3）`**。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P0-1 | `src/live/variational.ts` `slipHeadroom()` 浮点减法可能被向上 clamp 突破 `limitPrice` 发单，且零成交市价拒单未被自动规则识别为 `price_moved` | **已修**：`slipHeadroom()` 改用 `decimal.ts`（`sub`/`cmp`/`units` + `BigInt`）下取整至 `1e-6`、`< 1 bp` 返回 `null`；`place()` 抛出 `VenueError('not-sent', ..., { reasonCode: 'price_moved' })`；`src/executor.ts` 在首腿市价零成交 `price_moved` 时保留自动规则 `waiting` |
| R1 P0-2 | `NativeSpreadPage.tsx` 内联 `onClose` 与 `MonitorVariationalSession.tsx` 依赖数组导致 3 秒轮询重置正在输入的 Var token 表单；409 冲突判断误将 `account_busy` 当作 stale 重载 | **已修**：`NativeSpreadPage.tsx` 记忆化 `closeVarSession`；`MonitorVariationalSession.tsx` 用 `callbacks` ref 收口 effect 依赖仅 `[run]`；`monitor-variational.ts` `saveFailure()` 仅在 `code === 'session_conflict'` 时置 `reload: true` |
| R1 P1-1 | `variational.ts` 不支持撤单却在停腿路径不断无效调用 `cancel()` 且缺失有界 `attention` 超时兜底；写操作期间 `/me` 失败错抛 `'read-failed'` | **已修**：`ConnectorCapabilities.cancelable: false` 声明，`executor.ts` `progress()` 对 `cancelable === false` 跳过 `cancel()` 并在 `unresolvedGraceMs` 超时后升级 `'attention'`；`requireCreds(true)` `/me` 失败先 `session.report` 再抛 `'not-sent'` |
| R1 P1-2 | `variational-session.ts` + `service/main.ts` 更新 token 时未区分同钱包续期与切钱包/解绑，同钱包触发 `409 account_busy`，切钱包落盘前缺锁校验，后台 `onChange()` 同步异常可击穿轮询 | **已修**：`beforeSave` 引入 `willChangeBinding`，切钱包/解绑先验 SQLite `locks` 冲突再写盘，同钱包保持 `credentialEpoch` 且不触发 `409`/`onChange()`；`refresh()` 统一通过 `safeOnChange()` 隔离异常 |
| R1 P2/P3 (12 项) | 详情缺 Var 真实 `predicted_funding_rate`、数量/标的切换竞态、OKX `nextAt` 与永续/状态过滤、前端精度/图例/边框 CSS 变量与内联门控、P2-9 单测覆盖、`dev-var-screener.ts` 模拟桩与 `store.close()` | **全部已修**：`details.ts` 接入 `predicted_funding_rate`、共享 `probeQty`、OKX `ft ?? nt` 与 `settleCcy === 'USDT' && state === 'live'` 无 `expTime`；前端新增 `formatPriceText`、`debouncedSymbol`、`lastTrigger` ref、`setFormSynced`、`hasVarScreener`、`*` 深度不足图例及 CSS token 变量；补齐 4 个测试文件专项用例与 `dev-var-screener.ts` 退场清理 |
| R2 P2-1 | `src/executor.ts:2612-2622`（及 `:2221,:2286`）进入 `attention` 轮询或部分撤销路径时未复检 `capabilities.cancelable === false` | **评估登记，不阻塞 `v0.151.0`**：有 `budgets.cancelAttempts` 上界且 `variational.cancel()` 本地直接抛 `not-sent` 不发外部 HTTP，不影响资金/规则状态；仅会覆写超时说明文案，后续补入同门控 |
| R2 P2-2 | `noteAddress`/`update`/`remove` 直接调 `onChange?.()`（其中 `noteAddress` 位于 `requireCreds()` 的 `/me` `try/catch` 内部） | **评估登记，不阻塞 `v0.151.0`**：`beforeSave` 已提前拦截锁冲突且写入后极少失败，下轮 `refresh()` 通过 `safeOnChange()` 自动对齐；后续将 `noteAddress` 移出 `/me` `catch` 并统一异步同步异常隔离 |
| R2 P2-3 | `executor.ts` `planPair()`（`:994-1007`）与 `guardLead()`（`:1606-1619`）首轮 `Promise.all` 把 Variational 报价与 `readInstrument`/`readAccount`/`checkNativeRules` 并行，早于第二腿 `readQuote` | **评估登记，不阻塞 `v0.151.0`**：冷缓存超 `pairQuoteWindowMs`（1.5s）时只在发单前拒收 `409 quote_window`，无误下单或裸敞口风险；后续改为先校验前置再并发读双腿报价 |
| R2 P2-4 | `variational-session.ts:205-208` 若会话文件短暂缺失再以完全相同内容恢复，命中字段相等早退会跳过 `safeOnChange()` | **评估登记，不阻塞 `v0.151.0`**：仅影响文件被外力移走后原样放回的恢复窗口，下轮 token 刷新或重启即对齐；后续补 `wasDiskReady` 边沿触发 |
| R2 P3-1..2 | `details.ts:444-448` / `variational.ts:188` 元数据缓存为普通 `Map`（非 `cacheBounded`）；>8 位小数 `targetQty` 时 `indicative.qty` 未回传规整后数量 | **评估登记，不阻塞 `v0.151.0`**：单所主流标的有限、步长截断偏差仅限第 9 位以后极小尾数，保留至后续顺手收口 |

独立审查确认无误的核心边界与兼容性：

- **资金安全与状态机**：`slipHeadroom()` 使用 `decimal.ts` 与 `BigInt` 严格下取整，绝不向上突破用户确认滑点界限；Variational `cancelable: false` 在主流程跳过无效撤单并经 `unresolvedGraceMs` 有界转人工，且市价零成交 `price_moved` 保持自动规则 `waiting`。
- **账户隔离与唯一写者**：SQLite 执行器 `locks` 在换绑/移除前先校验冲突；同钱包 token 更新无 `409 account_busy` 误报；不新增或修改 SQLite 表结构，兼容 `v0.143.0+` 与 **`v0.150.0` 回退**。
- **前端与安全**：全部新增样式走 `tokens.css` 与 `styles.css`，零非图表内联 `style=`、零 CSP 报错、3s 轮询不再重置 Var token 输入；`OLP 询价分档（非 CLOB 订单簿）` 与 `跨币结算` 提示明确展示。

已运行：

- **类型检查与构建**（全部源码与测试最终落盘后实测通过）：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过。
  - `pnpm build:web`（`vite build --config web/vite.config.ts`）：通过（`built in 423ms`）。
- **核心单元测试**：
  - 全部源码与测试落盘后实测通过 11 个核心测试文件（`test/{native-spread,native-spread-details,http,workspace-nav,var-screener,var-screener-page,oil-pushed,live-binance,live-bybit}.test.ts`、`web/test/{native-spread-form,native-spread-requests}.test.mjs`），0 失败；
  - `node --test --test-reporter=dot --test-name-pattern="beforeSave|remove|Var token 表单|同钱包" test/monitor-variational.test.ts`：通过；
  - 第 2 轮独立审查同步在 Windows 实测 `node --test test/native-spread.test.ts test/native-spread-details.test.ts test/monitor-variational.test.ts web/test/native-spread-form.test.mjs`：50/52 通过，仅 `test/monitor-variational.test.ts:223,250` 两项断言 POSIX `0o600`（`384`）在 Windows NTFS 下返回 `438`（`0o666`）预期失败（由 Ubuntu CI 实测）。
- **增量浏览器验收（`scripts/dev-var-screener.ts --port 4735`，`1280×800` 与 `390×844`）**：
  - `pageErrors: []`、`cspErrors: []`、`otherConsoleErrors: []`、`unexpectedHttpErrors: []`（仅 dev 预览未挂载全局 `/api/host` 路由返回 4 次预期 404）；
  - Var 筛选 `BTC`/`ETH` 跳转与 `EIDO`/`MCD`/`XAU`/`DIS`/`US500` 等无跳转、展开 `BTC` 三所跳转 `#/native-spread/BTCUSDT/binance/variational`；
  - 双边详情展示 Var 年化 `+10.95%`（真实 `predicted_funding_rate`）、无边框 `.text-button`（`borderTopWidth: "0px"`, `borderTopStyle: "none"`，`5 -> 10` 档切换）、`0.5 BTC` 目标滑点、`200 BTC` 显示 `* 表示当前前 20 档深度不足以完全成交该规模` 图例；
  - Var token 在 3s 轮询中保留未清空、保存后展示脱敏地址与认证 `0.5 BTC` 实时询价及 `qty_limits`、二次弹窗确认移除；`binance/bybit` `0.05 BTC` 模拟开仓完成 `预览双腿委托 -> 确认双腿委托 -> 确定发送` 并在 `执行任务` 达成双腿 `0.05 / 0.05` `已完成` 终态；
  - 桌面与移动端四个视口/页面 `badStyles: 0`、`overflowX: 0`。

未运行：

- 真实账户连接 Variational（`omni.variational.io` + `vr-token`/`vr-ll-token`）与三所 CEX 的实盘市价开平仓、USDC/USDT 实际资金核算及超时人工介入演练。
- 全仓 `pnpm test`、`deploy/test-install.sh`、`deploy/test-platform-systemd.sh` 及 Linux 环境 POSIX `0o600`/进程锁测试（推送分支与主线后由 GitHub Actions Ubuntu CI 实测验收）。

## 逃逸缺陷（合并后补记）

- **2026-12-02 逃逸缺陷**：`v0.151.0` 在 `src/live/variational.ts`、`src/var-screener/feed.ts` 与 `web/src/native-spread-form.ts` 误将合约标识固定字段 `funding_interval_s: 3600`（`P-<SYMBOL>-USDC-3600`）当作市场实际资金费结算周期过滤条件（`fundingIntervalS !== 3600`），导致 Variational 线上占绝大多数的 `28800s`（8h，含 `BTC` 等全部 12 个主流币）与 `14400s`（4h）加密永续在预览交易时报错「`BTC 资金费周期 (28800s) 暂不支持原生交易`」，并从补全列表和 Var 筛选跳转入口隐藏。成因还包含 `test/var-screener-fake.ts` 与 `test/native-spread.test.ts` 将 `BTC-PERP` / `KAITO-PERP` 替身数据写为 `3600s` 而遮蔽该缺陷。已在 `v0.151.2` 移除这 3 处误拒并将替身主币恢复为 `28800s`。
