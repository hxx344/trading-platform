# R3 审查记录：原生跨所套利支持 1:1 股票与 ETF 永续（#native-spread）

- **日期**：2026-12-02
- **风险等级**：R3（实盘四所订单路由与合约资格校验、`Instrument.assetClass` 契约、`PlaceOptions` / `OrderLookupOptions.expectedAssetClass`、Variational TLS 请求白名单扩展）
- **回退基线**：`v0.152.1`（`e6cca69`；SQLite 结构未变更，兼容 `v0.143.0` 基线；回退前须停止所有未结束的股票/ETF 自动规则并结清股票/ETF 持仓与合约锁）

## 一、改动摘要与影响面

1. **四所 1:1 股票/ETF 永续严格准入与隔离**：
   - 新增 `verifiedEquityUnderlyingOf`（[src/native-spread/symbols.ts](../../src/native-spread/symbols.ts)）、扩展 `Instrument.assetClass?: 'crypto' | 'equity'`（`src/contracts.ts`）与 `PlaceOptions` / `OrderLookupOptions.expectedAssetClass`（`src/connector.ts`），并在 `src/executor.ts` 执行 `planPair()` 时阻断跨资产类别配对（`asset_class_mismatch` HTTP 409），下单与查单透传 `expectedAssetClass`。
   - Binance（`TRADIFI_PERPETUAL` + 核对 1:1）、Bybit（`symbolType` 为 stock/etf + `underlyingTicker` 1:1 一致 + `deliveryTime === '0'`）、OKX（`instCategory === '3'`、`ctMult === 1`、`ruleType === 'normal'`、无到期日并按 `ctVal * ctMult` 换算）及 Variational（`perpetual_rwa_future` + `equity`/`etf` 白名单、`rwaKindCache` / `resolvedSpecs` 有界缓存与单次 `400/404/422` `equity <-> etf` 重试）均拒绝非 1:1 别名、盘前、指数、外汇、商品、现货/swap 及 `perpetual_cfd`。
   - `scripts/variational-request.py` 与 `src/monitor/variational-transport.ts` 同步将 `perpetual_rwa_future.kind` 白名单扩展至 `('commodity', 'equity', 'etf')`；`src/vendor/variational-market.mjs` 仅在只读询价错误附加整型 `httpStatus`。
2. **双边详情、持仓平仓与筛选导入**：
   - `src/native-spread/details.ts` 接入 Variational 公开 RWA `/funding/v2?instrument_type=perpetual_rwa_future`、`assetClass` 与 CEX 拒单原因告警；`src/native-spread/portfolio.ts` 与 `src/sim-venue.ts` 按 `(assetClass, canonicalBase)` 隔离组合与规则并放行同为 1:1 `equity` 双腿手动平仓。
   - `src/var-screener/model.ts`、`src/var-screener/feed.ts`、`web/src/native-spread-form.ts`、`web/src/NativeSpreadPage.tsx` 与 `web/src/NativeSpreadDetails.tsx` 支持股票/ETF 分类（避开已知加密同名代码）、`EQUITY:` 监控前缀导入、`#/var-screener` 跳转链接与详情文案更新。

## 二、多轮独立只读审查与闭环记录

1. **第 1 轮独立审查（`research`，结论：`P0: 0, P1: 2, P2: 4, P3: 0`，未通过）**：
   - **R1 P1-1（已闭环）**：`src/live/variational.ts` `account()` 读 `statsCache` 未校验 `STATS_CACHE_TTL_MS` 且冷启动 `'any-tradable'` 下丢弃省略 `kind` 的已核对 1:1 `perpetual_rwa_future` 持仓。已补齐 TTL 检查并在白名单校验后保留省略 `kind` 持仓，同时补充冷启动回归测试。
   - **R1 P1-2（已闭环）**：文档及回退说明仍写仅限加密永续且缺审查记录。已更新 `docs/native-spread.md`、`docs/var-screener.md`、`docs/frontend.md`、`docs/live-results.md` 及本文档。
   - **R1 P2-1（第 1 轮改用透传 `expectedAssetClass`，第 2 轮收口正常路径与查单）**：在 `PlaceOptions` / `OrderLookupOptions` 透传 `expectedAssetClass`。
   - **R1 P2-2（已闭环）**：`src/var-screener/model.ts` `KNOWN_ETF` / `KNOWN_EQUITY` 补全非加密同名冲突代码（如 `BRKB`、`XIAOMI`、`NVDL`），并在 `test/var-screener.test.ts` 验证 `BRKB` 等仍被 1:1 原生校验拦截。
   - **R1 P2-3（已闭环）**：`src/native-spread/details.ts` `getInstrumentCached` 将非中止异常转为 `warnings` 展示 CEX 拒单原因，并补充 `test/native-spread-details.test.ts` 测试。
   - **R1 P2-4（已闭环）**：补齐 OKX `ctVal=0.1` + Binance 手动开平与自动规则全流程单测、CEX+CEX 详情/拒单单测、`pnpm build:web` 与 `1280×800` / `390×844` 浏览器验收。
2. **第 2 轮独立审查（`research`，结论：`P0: 0, P1: 2, P2: 1, P3: 1`，未通过）**：
   - **R2 P1-1（已闭环）**：`src/live/variational.ts` `place()` 在 `loadTradableListing()` 成功时未校对 `expectedAssetClass` 且直接覆写 `resolvedSpecs`。已增加 `writeCache = expectedAssetClass === undefined`，不匹配时非 `reduceOnly` 以 `VenueError('not-sent')` 拒绝，`reduceOnly` 严格按 `expectedAssetClass` 构造合约并禁用 `allowCryptoFallback`，`catch` 内直接重抛 `VenueError('not-sent')`。
   - **R2 P1-2（已闭环）**：`src/live/variational.ts` `query()` 将无 TTL 的 `resolvedSpecs` 置于 `expectedAssetClass` 之前且在 `'any-tradable'` 下遇 `StatsRejectionError` 直接报错阻断旧单恢复。已调整为 `expectedAssetClass` 优先，`'any-tradable'` 遇 `loadTradableListing` 异常统一降级保留 `'any-tradable'`。
   - **R2 P2-1（已闭环）**：`src/live/variational.ts` `account()` 在 `statsCache` 过期后不再回退读 `resolvedSpecs`，统一按 `'any-tradable'` 核对并由 `seenPositions` 兜底冲突；`matchesOrderInstrument()` 对 `inst.kind` 做 `.toLowerCase()` 归一化并拒绝 `perpetual_future` 携带非空非 `'crypto'` 的 `kind`。
   - **R2 P3-1（已闭环）**：更新 `src/connector.ts` 中 `NativePositionAssetClass` 与 `tradableNative` 注释。
3. **第 3 轮独立审查（`research` `pro`，结论：`PASS`，`P0: 0, P1: 0, P2: 1, P3: 1`）**：
   - 核实 **R2 P1-1 / R2 P1-2 / R2 P2-1 / R2 P3-1** 与 `test/native-spread.test.ts` 第 2 轮回归用例（错类 `place` 拒绝且不污染 `resolvedSpecs`、`reduceOnly` 锁定 `expectedAssetClass`、过期 `statsCache` `account()` 保仓、大写 `kind` 接受与 `perpetual_future` 非法 `kind` 拦截、`query()` `expectedAssetClass` 覆盖及下架 `StatsRejectionError` 恢复）全部 `[CLOSED]`。
   - 非阻塞遗留项（已确认 `P0=0, P1=0`，不阻塞本次合入）：
     - `P2`：`test/native-spread.test.ts` 可补充 `QNTUSDT` `reduceOnly` 传 `expectedAssetClass: 'equity'` 拒绝校验及 `perpetual_future` 大写 `'CRYPTO'` / `perpetual_rwa_future` 非法 `kind` 校验对称用例。
     - `P3`：`src/live/variational.ts` `askIndicative()` 的 `altSpec` / `cryptoSpec` 重试当前在 `ShapeError` 字段校验前更新 `rwaKindCache`/`resolvedSpecs`，可延后至校验通过后提交缓存。

## 三、验证与验收结论

- **最终代码验证（最后一次编辑后实测通过）**：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 0。
  - 12 个定向测试文件（`test/native-spread.test.ts`、`test/native-spread-details.test.ts`、`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`test/live-binance.test.ts`、`test/live-bybit.test.ts`、`test/live-variational.test.ts`、`test/executor.test.ts`、`test/http.test.ts`、`web/test/native-spread-form.test.mjs`、`web/test/native-spread-requests.test.mjs`、`web/test/api.test.mjs`）：**145/145 全部通过**（0 失败，0 跳过）。
  - `pnpm build:web`（2163 模块，耗时 446ms）与 `node deploy/component-digests.mjs .`：在源码冻结后通过（退出码 0；随后仅调整了 `test/native-spread.test.ts`，临时 `.sha256` 文件已清理）。
- **早先同轮前端/跨平台定向核查（第 1/2 轮仅改后端 `src/connector.ts`、`src/live/variational.ts` 与单测，前端/Python 脚本未再变动）**：
  - Playwright 双视口验收（`1280×800` 桌面与 `390×844` 移动，基于 `scripts/dev-var-screener.ts`）：核对 `#/var-screener` 清空筛选后展示 `INTC`/`EIDO`/`BTC` 跳转链接并排除 `XAU`/`US500`，保存测试 `vr-token` 后 `#/native-spread/INTCUSDT/variational/binance` 显示 OLP 报价/资金费、`步长 0.1`、无非加密阻塞警告，完成 `20 INTC` 开仓并验证 `带入平仓` 可用；`overflowX: false`、`inlineNonChartCount: 0`、无 JS/CSP 错误（仅未挂载桩路由 `/api/update`、`/api/host`、`/api/read-token`、`/favicon.ico` 404）。
  - Windows 上跳过的 Linux 相关检查：`test/monitor-variational.test.ts` 20/22 通过（Python 白名单检查通过，2 项 POSIX `0o600` 文件权限断言因 NTFS `0o666` 未过）；`test/live-okx.test.ts` 19/20 通过（`服务启动（OKX 账户）` 因 Linux `holdAccountLocks` 限制按预期拒绝）；`deploy/test-install.sh` 与 `deploy/test-platform-systemd.sh` 未在 Windows/WSL 执行，交由 `main` 上 GitHub Actions Ubuntu CI 实测验收。
- **待实盘确认项**：见 [docs/live-results.md](../live-results.md) 第 6 节（真实 Variational OLP `perpetual_rwa_future` 询价成交、三家 CEX 1:1 股票/ETF 实盘下单与减仓回执字段实测）。
