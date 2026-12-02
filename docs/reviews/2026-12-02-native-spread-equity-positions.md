# 原生跨所套利展示股票与 ETF 永续持仓及单腿明细审查

2026-12-02，R2（排查 `v0.152.0` 服务未展示手工股票永续套利仓位及明细字段不足的问题：放宽四所 `nativePositions()` 仅在无合约过滤 `symbols === undefined` 时收录股票/ETF 与其他 USDT/USDC 线性永续并排除专用大宗合约 `CL`/`BZ`/`XAU`；补充 `leverage`、`liquidationPrice`、`updatedAt`、`venueSymbol`、`assetClass` 与 `tradableNative` 明细字段，严格按 `(assetClass, canonicalBase)` 隔离跨所配对；默认展开「各账户持仓明细」并显示折叠指示箭头；同时保持 `connector.instrument()`、下单、预览与自动规则严格限制为 1:1 加密线性永续）。基线 `37d9972`（`v0.152.0`），目标发布 `v0.152.1`，回滚版本 **`v0.152.0`**（或 **`v0.151.2`**，纯只读持仓展示与接口读数增量，无 SQLite 表结构或执行状态机改动）。

范围（相对 `37d9972` / `origin/main`）：

- 符号与连接器：`src/connector.ts`、`src/native-spread/symbols.ts`、`src/live/{values,binance,bybit,okx,variational}.ts`、`src/sim-venue.ts`
- 组合聚合与前端界面：`src/native-spread/portfolio.ts`、`web/src/{NativeSpreadPage.tsx,native-spread-form.ts,styles.css}`
- 测试与文档：`test/native-spread.test.ts`、`web/test/native-spread-form.test.mjs`、[native-spread.md](../native-spread.md)、本审查记录

两轮独立只读审查（每轮新开只读 `research` 子代理，上下文与作者隔离；第 2 轮结论为 **`0 P0 / 0 P1 / 2 P2 / 1 P3`**，随后作者已将两项 `P2` 与一项 `P3` 一并修复并通过终版编译与测试验证）：

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1-1 | `src/live/variational.ts` 对 `perpetual_future` 允许 `knownEquityTickerOf`（`*STOCKUSDT`/`*XUSDT`）覆盖，导致与股票同名的加密永续（如 `STX`、`USDE`、`CAT`、`QNT`、`BB`、`C`）错分为 `equity` | **已修**：`perpetual_future` 仅依 `inst.kind` 与 `stats` 分类，不再调用 `knownEquityTickerOf` 覆盖；同步在 Binance（`isExplicitCoinPerp`）、Bybit（`isExplicitCryptoType`）、OKX（`instCategory === '1' \| '2'`）阻断静态股票表覆盖显式加密合约 |
| R1 P1-2 | `src/live/bybit.ts` 无过滤 `nativePositions()` 放行 `symbolType === undefined` 为 `tradableNative: true`，与 `bybit.instrument()` 拒绝缺失 `symbolType` 矛盾 | **已修**：对齐 `bybit.instrument()` 要求 `typeof meta.symbolType === 'string'` 且在 `''`/`crypto`/`innovation` 内；缺失 `symbolType` 降级为 `assetClass: 'other'`、`tradableNative: false` 而保留可见 |
| R1 P2-1 | Variational `nativePositions()` 冷缓存未预热 `stats` 且 `wantedSet` 分支未校验 `inst.kind`/`stats` | **已修**：抽取共享 `refreshStatsCache` 单飞预热；`wantedSet` 与 `instrument()` 一致严格校验 `crypto + perpetual` 并上抛异常；无过滤读仓在 `stats` 不可用或未收录时降级 `tradableNative: false` 而不丢仓 |
| R1 P2-2 | Variational `dedupKey` 与 `portfolio.ts` `matchedEntries` 及 `NativeSpreadPage.tsx` key 粒度不一致 | **已修**：Variational `swap`/`perpetual_cfd` 在 `venueSymbol` 附加 `-SWAP`/`-CFD` 并按 `${assetClass}:${venueSymbol}:${symbol}:${side}` 查重；前端 React `key` 补齐 `accountId` 与 `venueSymbol` |
| R1 P2-3 | 缺少 Bybit 省略 `symbolType`、`BRK.B`/`01810`、OKX `BB`、Variational 重名与多合约并存用例 | **已修**：均在 `test/native-spread.test.ts` 补齐并验证通过 |
| R2 P2-1 | `refreshStatsCache()` 单飞请求直接绑定首个调用方 `AbortSignal`，首个取消可能连带失败或被误吞，且跟进方自身取消无法及时中断 | **已修**：参照 `src/live/binance.ts` 引入 `untilStatsAborted` 与 `{ read, owner }` 重试机制，实现首尾调用方取消语义完全隔离 |
| R2 P2-2 | 缺少 `wantedSet` 在 `stats` 500 时严格拒绝、`statsFlight` 并发取消隔离与 Binance `CATUSDT` / Bybit `COINUSDT` 显式加密防覆盖用例 | **已修**：已在 `test/native-spread.test.ts` 补齐上述 3 组断言 |
| R2 P3-1 | `refreshStatsCache()` 缓存命中未校验 `time >= expiresAt - STATS_CACHE_TTL_MS` 防时钟回拨 | **已修**：补齐与三家 CEX 及 `rules` 缓存一致的时钟回拨区间判断 |

独立审查确认无误的核心边界与兼容性：

- **1:1 加密执行边界零放宽**：`parseNativeTicket`、`isOrderSymbol`、四所 `connector.instrument()` / `connector.place()` 及 `createNativeRules` 均保持 1:1 加密线性永续限制；`tradableNative` 仅在四所确认为可执行 1:1 加密永续时置 `true`，`canCloseManually` 额外校验 `assetClass === 'crypto'`、无运行中规则与 OKX 保证金模式一致，股票/ETF/其他/未上市或目录缺失标的均禁止带入下单或自动规则。
- **跨所股票归一化与隔离**：Binance（`TRADIFI_PERPETUAL`/`EQUITY`）、Bybit（`stock`/`ETF` 与 `marketRegion`/`underlyingTicker`、`AMDSTOCKUSDT -> AMD`、`BRKBUSDT -> BRK.B`、`XIAOMIUSDT (01810) -> XIAOMI`）、OKX（`instCategory: '3'` 与 `ctVal * ctMult` 换算）与 Variational（`perpetual_rwa_future` 与 `stats` 识别）均在同 `(assetClass, canonicalBase)` 内配对，彻底隔离同名加密/股票误配；`CL`/`BZ`/`XAU` 专用大宗商品一律排除。
- **前端样式与 CSP 合规**：`web/src/{NativeSpreadPage.tsx,native-spread-form.ts,styles.css}` 零内联 `style=`、`<style>` 或 `<script>`；`<details className="native-raw-details" open>` 展示折叠箭头及资产标签、原合约名、杠杆倍数、强平价与北京时间更新时刻（缺省展示 `—`）。

已运行：

- **终版类型检查、构建与单元回归**（最后一次源码修改后在 Windows 本机实测全部通过）：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（0 错误）。
  - `pnpm build:web`（`vite build --config web/vite.config.ts`）：通过（`built in 604ms`）。
  - `node --test --test-reporter=dot test/native-spread.test.ts test/native-spread-details.test.ts test/http.test.ts test/live-binance.test.ts test/live-bybit.test.ts test/live-variational.test.ts test/var-screener.test.ts test/var-screener-page.test.ts web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs web/test/api.test.mjs`：**106/106 全部通过**。
  - `node --test --test-reporter=dot "--test-name-pattern=^((?!服务启动).)*$" test/live-okx.test.ts`：**19/20 通过**（仅 `服务启动（OKX 账户）` 因 Windows 无 Linux 进程锁按预期抛出 `实盘模式只在 Linux 上运行（按账户加进程锁）`）。
- **浏览器双视口验收**（`1280×800` 与 `390×844` 在临时本地预览后端实测通过，0 控制台/页面报错、0 整页横向溢出，`AMD`/`NVDA` 股票配对展示与禁用平仓、`BTCUSDT` 1:1 带入、8 条原始持仓明细默认展开与折叠箭头均正常；第 1 轮审查后仅在 `NativeSpreadPage.tsx` 两处表格行 React `key` 中补充 `accountId` 并经终版 `pnpm check`、`pnpm build:web` 与单测覆盖，未再重开浏览器复截）。

未运行：

- Windows 平台限制跳过的 Linux 用例（`holdAccountLocks`）与全仓 `pnpm test` / `deploy/test-install.sh` / `deploy/test-platform-systemd.sh`（推送 `main` 与标签 `v0.152.1` 后交由 GitHub Actions Ubuntu CI 全量验收）。
- 真实 Binance、Bybit、OKX 与 Variational 实盘账户上的股票/ETF 永续持仓读取。
