# 合约价差并列原生跨所入口与动态 USDT 永续审查

2026-12-02，R3（在「行情监控 → 合约价差」机会表与展开详情页签中将「原生套利」与「导入 CrossEx」并列展示，点击前实时复核可用性与盘口新鲜度、阻止触发图表弹窗并在跳转时剥离 `?monitor=perpetual`；监控筛选新增「原生三所」预设，交易页 `NativeSpreadPage.tsx` 改为可编辑合约输入框 + 常用 12 币种 `<datalist>`；后端 `src/native-spread/`、`src/contracts.ts`、`src/executor.ts`、`src/market/books.ts` 与 Binance/Bybit/OKX 三所实盘连接器扩展至三所共同支持的 1:1 加密资产 USDT 线性永续合约，按各所公开目录元数据动态校验并拦截 RWA/股票永续、盘前、临近下架、`LUNA` 别名与倍数前缀合约，动态规则缓存改用有界 LRU/过期淘汰 `cacheBounded`，同时严格隔离 `src/oil/pushed.ts` 与 `okx.ledger`/`pnlPositions` 专用合约列表）。基线 `b056fad`（`v0.149.1`），目标发布 `v0.150.0`，回滚版本 `v0.149.1`（无 SQLite 表结构迁移，保持 `v0.143.0+` 兼容；因 `v0.149.1` 的 `parseNativeTicket` 仅接受原 12 币种白名单，回退前须停止所有自动规则尤其是新增动态合约规则，并在任务进度与两家交易所结清持仓及在途单）。

范围（相对 `b056fad` / `origin/main`）：

- 标的、契约、执行与模拟：`src/native-spread/symbols.ts`、`src/native-spread/model.ts`、`src/contracts.ts`、`src/executor.ts`、`src/sim-venue.ts`、`scripts/dev-monitor.ts`
- 交易所连接器与盘口：`src/live/instrument-ids.ts`、`src/live/values.ts`、`src/live/binance.ts`、`src/live/bybit.ts`、`src/live/okx.ts`、`src/market/books.ts`
- 前端界面与入口：`web/src/native-spread-form.ts`、`web/src/NativeSpreadImportButton.tsx`、`web/src/MonitorPage.tsx`、`web/src/MonitorPerpetual.tsx`、`web/src/NativeSpreadPage.tsx`、`web/src/perpetual.css`
- 测试与文档：`test/native-spread.test.ts`、`web/test/native-spread-form.test.mjs`、[native-spread.md](../native-spread.md)、[frontend.md](../frontend.md)、本审查记录

两轮独立只读审查（每轮新开只读 `research` 子代理，上下文与作者隔离；第 2 轮逐项核查第 1 轮全部 P1/P2/P3 问题已真实闭环，结论为 **`0 P0 / 0 P1 / 1 P2 / 3 P3`**，达到 R3 合并门槛）：

1. **第 1 轮（相对 `b056fad` 全量工作区差异与上下游调用链审查）**：结论为 **`0 P0 / 1 P1 / 2 P2 / 4 P3`**。
2. **第 2 轮（新开独立审查子代理核查第 1 轮闭环与增量回归风险）**：确认第 1 轮 P1、两条 P2 与四条 P3 已全部闭环，无新增阻断缺陷，结论为 **`通过（0 P0 / 0 P1 / 1 P2 / 3 P3）`**。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1 | `src/live/{binance,bybit,okx}.ts` 与 `src/native-spread/symbols.ts` 在 `isNativeSymbol` 路径缺少后端 RWA/股票永续、盘前/临近下架、倍数前缀与 OKX `LUNA`→`LUNA2` 别名拦截，存在经 `NativeSpreadPage.tsx` 自由输入框或接口绕过前端扫描器校检的风险 | **已修**：`EXCLUDED_NATIVE_BASES` 纳入 `'LUNA'`，新增 `!/^(?:10{3,7}|1M)[A-Z]/` 拦截倍数前缀；仅在 `isNativeSymbol` 分支按各所公开接口严检（Binance `PERPETUAL`/`underlyingType === 'COIN'`/`underlyingSubType` 数组无盘前及 TradFi/`deliveryDate === 4133404800000`；Bybit `symbolType` 限 `''`/`crypto`/`innovation`、无 `isPreListing`、`deliveryTime === 0`、无 `marketRegion`/`underlyingTicker`；OKX `instCategory` 限 `'1'`/`'2'`、`ruleType === 'normal'`、无 `expTime`），专用合约路径保持不变 |
| R1 P2-1 | `src/live/okx.ts` `ledger()` 仍调用受 `nativeSpreads` 控制的 `instrumentId(symbol)`，偏离 `pnlPositions` 与文档中账本仅限专用合约列表的约定 | **已修**：改为 `VENUE_EXECUTION_SYMBOLS.okx.includes(symbol) ? okxInstrumentId(symbol, false) : null`，拒绝动态原生合约账单读取 |
| R1 P2-2 | 缺少 `cacheBounded` 淘汰/pin 边界、三所拒收非加密/盘前/下架/`LUNA`/倍数、`okx.ledger` 隔离及 Binance/Bybit 动态 `account`/`place`/`query`/`cancel` 单测 | **已修**：`test/native-spread.test.ts` 与 `web/test/native-spread-form.test.mjs` 补齐上述全部真实断言与回归用例 |
| R1 P3-1..4 | Binance `knownDynamicSymbols` 容错与容量上限（`256` 未减 pinned 且保留失败标的）、`checkNativeLeg` 未显式核对 `collateralCurrency !== 'USDT'`、`MonitorPerpetual.tsx` 顶部 `原生跨所套利` 链接未剥离 `?monitor=...`、`docs/frontend.md` 误写“阻止触发行展开跳转” | **已修**：`binance.ts` 引入 `MAX_CACHED_RULES = 256`、`forgetDynamicSymbol` 与 `256 - pinnedReadSymbols.size` 上限；`checkNativeLeg` 补 `collateralCurrency !== 'USDT'`；`MonitorPerpetual.tsx` 顶部链接在左键无修饰点击时通过 `withoutMonitorLink` 剥离监控参数（保留中键/修饰键默认行为）；同步更正 `docs/frontend.md` 语义为阻止整行点击打开图表弹窗 |
| R2 P2 / P3 | 第 2 轮复审指出 1 项低风险测试覆盖余量（Binance 刷新失效后 `forgetDynamicSymbol` 二次重读、动态上限 `250` 驱逐、OKX 动态 `account`/`query`/`cancel` 及左键事件触发）与 3 项非阻断 P3（Bybit 后缀 `SHIB1000`；三所 `quote()` 未拦 `nativeSpreads: false`；`docs/frontend.md` 历史 M-5c 旧描述） | **记录评估，不阻塞本批**：`SHIB1000` 在 Binance/OKX 无对应合约会被对侧 `instrument()` 自动拒绝；`executor.ts` 下单前双检 `nativeSpreads` 与 `instrument()`，无资金/错误下单风险；保留到后续日常完善 |

独立审查确认无误的核心边界与兼容性：

- **标的隔离与 `oil/pushed.ts` 安全边界**：`CL`、`BZ`、`SKHY`、`SKHYNIX`、`XAU`、`ANT`、`USDT` 与 `LUNA` 均被 `EXCLUDED_NATIVE_BASES` 拒绝；`DEDICATED_OKX_IDS`、`VENUE_READ_SYMBOLS`、`VENUE_EXECUTION_SYMBOLS` 与 `src/oil/pushed.ts` 保持原样；OKX `pnlPositions`/`ledger` 与 Binance/Bybit 账本查询均未扩大到动态标的。
- **执行器与回滚兼容**：`src/executor.ts` `recentJobs(limit, 'native')` 改用部分索引条件 `json_extract(json, '$.market') = 'native'` 覆盖全部动态标的，不改动 SQLite 表结构，可安全回退到 `v0.149.1`（停规则与清仓前提见 [native-spread.md](../native-spread.md)）。
- **前端合规**：无新增内联样式或静态 CSP 违规；`NativeSpreadImportButton` 与 `NativeSpreadPage.tsx` 一律在点击瞬间经 `readNow()` 实时复检并抑制整行点击冒泡。

已运行：

- 在全部源码、文档（除本审查记录外）与测试最终落盘后实测通过：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（exit 0）。
  - `pnpm build:web`（`vite build --config web/vite.config.ts`）：Vite 8.2.2 构建 2161 modules 通过（453ms，exit 0）。
  - `node --test --test-reporter=dot test/native-spread.test.ts test/live-binance.test.ts test/live-bybit.test.ts test/oil-pushed.test.ts test/oil-pnl.test.ts test/http.test.ts test/workspace-nav.test.ts web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs web/test/perpetual/crossex-import.test.mjs`：**97 项全部通过**（0 失败）。
- 同版源码下 Windows 平台实测结果（含 POSIX 平台限定失败，交由 Ubuntu CI 验证）：
  - `node --test --test-reporter=dot test/live-okx.test.ts test/live-wiring.test.ts`：**26/30 通过**；`test/live-okx.test.ts` 19/20 通过，1 项因 Windows 无 Linux 进程锁预期失败（`服务启动（OKX 账户）：... 实盘模式只在 Linux 上运行（按账户加进程锁）`）；`test/live-wiring.test.ts` 7/10 通过，3 项因 Windows 无 Linux 文件属主检查/进程锁及目录 `fsync` 权限 (`EPERM`) 预期失败。
- 在第 1 轮审查修复之前于 `scripts/dev-monitor.ts --port 4739` 本地模拟服务完成两轮 1280×800 与 390×844 浏览器验收并全部通过（含禁用点击不跳转、「原生三所」筛选 `3 / 5`、`ARBUSDT` `Bybit↔Binance` 导入 `#/native-spread/ARBUSDT/bybit/binance` 与下单确认 `POST /api/confirm` 200 任务 `631d252c` 完成、`.scanner-trade-entries` `inline-grid` 列宽不溢出邻近列、`390×844` 主体宽 `380px` 零横向溢出、0 Console/PageError/CSP 报错）；R1 P3 后续只微调了顶部工作区链接左键剥离 `?monitor=...` 与 `collateralCurrency` 校验，未重开浏览器复跑，已由 `pnpm check`、`pnpm build:web` 与单测覆盖。

未运行：

- 真实实盘账户对动态 USDT 线性永续标的的端到端下单、撤单、规则运行与回退恢复实测。
- 全仓 `pnpm test`、`deploy/test-install.sh`、`deploy/test-platform-systemd.sh` 及 Linux 环境 `test/live-okx.test.ts` / `test/live-wiring.test.ts`（Windows 本机不跑 WSL，推送 `main` 与标签 `v0.150.0` 后由 GitHub Actions Ubuntu CI 执行验收）。
