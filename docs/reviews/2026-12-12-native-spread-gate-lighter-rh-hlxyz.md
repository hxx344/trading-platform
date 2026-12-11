# 审查记录：原生跨所接入 Gate / Lighter / Lighter RH / Hyperliquid XYZ 与机会表导入

- **日期**：2026-12-12
- **风险等级**：R3（新增 4 个实盘可下单场所与 4 份服务端 `0600` 凭据文件、与「CEX 接针」Gate 双向互斥、Lighter WASM 签名器下沉至 Layer 0 并纳入 `executor`/`dex` 指纹、新增三结算币 `USDG` 账本与 4 条回滚阻断规则）
- **基线提交（`R1_SHA`）**：`bd97a8ce`（对比基线 `b667fcf5`）
- **修复提交（`FIX1_SHA`）**：`0a394936`
- **发布目标版本**：`v0.268.0`（回滚基线 `v0.267.1`）

## 1. 首轮 R3 独立审查（双路高深度只读审查）

| 审查路径 | 结论 | P0 | P1 | P2 | P3 |
| --- | --- | --- | --- | --- | --- |
| 后端、部署、打包与回滚（`b667fcf5..bd97a8ce`） | 需修复后复核 | 0 | 3 | 2 | 0 |
| 前端、机会表/Var 导入与符号目录（`b667fcf5..bd97a8ce`） | 需修复后复核 | 0 | 2 | 2 | 1 |

### 发现与处置清单

| 编号 | 级别 | 位置 | 问题摘要 | 处置与测试证据 |
| --- | --- | --- | --- | --- |
| B-P1-1 | P1 | `src/live/lighter.ts:306-394, 722-732` | 查单全量翻页历史委托且零成交/历史成交无界翻页，单市场超 1,000 笔后永久报 `read-failed` | 已修复（`0a394936`）：`findRawOrder` 改用 `/api/v1/accountOrders?account_index=...&client_order_indexes=...` 精确查单；`isZero(filledQuantity)` 跳过 `/api/v1/trades`；`fillsForOrder` 按倒序时间窗 `orderAnchorMs - 5min` 早停，10 页仍在窗口内仍 fail-closed。`test/live-lighter.test.ts` 已补齐零成交、深历史早停、窗口内满页拒信、损坏结构与游标循环断言。 |
| B-P1-2 | P1 | `src/live/gate.ts:815-855` | `nativePositions()` 对 `/futures/usdt/positions` 任意目录外/交割合约仓位强求 `catalog.get` 抛错拖垮全量持仓 | 已修复（`0a394936`）：先计算 `canonicalBase`/`symbol`、过滤专用商品与 `wanted`，对目录外 `!meta` 单条安全跳过。`test/live-gate.test.ts` 已加入 `BTC_USDT_20261225` 交割合约验证全量与过滤读取通过。 |
| B-P1-3 | P1 | `src/service/main.ts:1046-1057` | `exdivArb.otherWallets` 对主盘 Hyperliquid 仍读 `credentials()`，过期或保存中存在互斥绕过窗口 | 已修复（`0a394936`）：改为 `...hyperliquidAccount.addresses()`，与 `hlXyzAccount.addresses()` 保持一致。 |
| F-P1-1 | P1 | `web/src/native-spread-form.ts:57-234` | 机会表与 Var 筛选导入未拦截非主 CEX 重名股票代码的 `crypto` 合约（如 `CVX`/`STX`/`PURR`），与后端解析拒绝口径不一致 | 已修复（`0a394936`）：新增 `isEquityCollidingCrypto`，在 `nativeOpportunity`、`checkNativeLeg`、`varScreenerNativeHref`、`prepareVarNativeSpreadImport` 四处加密分支统一拦截并保留主 CEX 与已核对股票通道。`web/test/native-spread-form.test.mjs` 已补齐回归断言。 |
| F-P1-2 | P1 | `web/src/NativeSpreadDetails.tsx:282` | 跨币结算标题硬编码 `跨币结算（USDC / USDT）`，未适配 `USDG` | 已修复（`0a394936`）：改为动态 `跨币结算（${data.long.settleAsset} / ${data.short.settleAsset}）`。 |
| B-P2-1 | P2 | `src/service/cex-wick.ts:1914`、`src/service/main.ts:591` | `cex-wick` 托管降级态 `gateIdentities()` 仅传 `apiKey` 遗漏 `accountId` | 已修复（`0a394936`）：托管项补上 `userId: config.gate.accountId`。 |
| B-P2-2 | P2 | `test/live-lighter.test.ts` | 缺少 Lighter 账户文件 POSIX `0600` 与符号链接拒载测试 | 已修复（`0a394936`）：补齐 POSIX `0600`/`0644`/符号链接守卫单测（Windows 跳过，由 Linux CI 实跑验证）。 |
| F-P2-1 | P2 | `web/src/native-spread-form.ts:30-35, 57-74, 190-234` | `aster:MEME/AI` 排除项与 `prepareVarNativeSpreadImport`/`nativeOpportunity` 币种、倍率、quanto、下架时间守卫补齐 | 已修复（`0a394936`），`web/test/native-spread-form.test.mjs` 已补测。 |
| F-P2-2 | P2 | `scripts/dev-var-screener.ts:105-117, 174-180` | 替身 `NVDAUSDT` 缺 `assetClass: 'equity'`、`lighterSimFor` 缺 `2^48 - 2` 上界 | 已修复（`0a394936`）。 |
| F-P3-1 | P3 | `web/src/NativeSpreadPage.tsx:990` | `hl-xyz` 折叠栏缺 7 天授权临期预警 | 已采纳（`0a394936`）：复用 `hlExpiryNote(info, Date.now())`。 |

## 2. 二轮增量复审（`bd97a8ce..0a394936`）

- **结论**：通过，放行合并（0 P0、0 P1、0 P2；仅 1 处 `src/live/lighter.ts:5` 顶部旧注释 P3 已顺手修正）。
- **关联面核查**：已确认 `fillsForOrder` 在 `orderAnchorMs === null` / 时间戳缺失 / 乱序成交下安全退回有界全扫与 10 页 fail-closed；`src/` 已无 `/accountInactiveOrders` 残留；`gate.ts` `account()` 与 `nativePositions()` 隔离无回归；`isEquityCollidingCrypto` 不影响已核对股票及三大主 CEX / Variational。

## 3. 验证记录

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- 定向后端与前端回归测试：`test/architecture.test.ts`、`test/live-{gate,lighter,hyperliquid}.test.ts`、`test/dex-lighter-signer.test.ts`、`test/native-spread-{venues,hyperliquid,details,funding}.test.ts`、`test/native-spread.test.ts`、`test/cex-wick-setup.test.ts`、`test/rollback-preview.test.ts`、`test/http.test.ts`、`test/read-token.test.ts`、`test/read-view.test.ts`、`test/perpetual/*.test.mjs`、`web/test/perpetual/*.test.mjs`、`web/test/native-{venue-account,spread-form}.test.mjs` 全部通过（本机 Windows 跳过的 POSIX `0600` 权限测试与 WASM 签名编译测试以 Linux CI 为准）。
- 浏览器验收：在本地替身服务（`scripts/dev-var-screener.ts`）上验证 1280×800 与 390×844 宽度，4 处新场所账户卡片校验/保存/脱敏/移除、Lighter/RH DEX 价差独立子账户警示、`USDT/USDG` 跨币结算预览均正常，0 控制台报错、0 横向溢出。
- 实盘待验证清单已登记至 [docs/live-results.md](../live-results.md)。
