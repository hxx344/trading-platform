# Apyx ERC-1271 代理金库冷热分权（`ApyxCowVault`）代码审查记录

- **日期**：2026-12-06
- **目标版本 / 回滚版本**：`v0.194.0` / **`v0.193.0`**（`bc5c2c55`，`sudo bash install.sh --version v0.193.0`；回退前须先停机并结清在途 CoW 挂单、平清 `apxUSD` 与 `STRCUSDT` 持仓，若已升至 `apyx-exec.sqlite` `v2` 则按 [apyx.md](../apyx.md) §8.4 归档迁移后再回滚）
- **风险等级**：**R3（高风险）** — 新增以太坊主网 ERC-1271 代理金库合约 `ApyxCowVault`、EIP-1271 签单与链上 `invalidateCowOrders`/`bumpOrderEpoch`/`emergencyPause` 交易执行、热钱包/金库配置边界、`apyx-exec.sqlite` `v1 -> v2` 迁移、`src/service/main.ts` 跨模块互斥与前端二次确认及 Owner Calldata 生成器。
- **审查方式**：先由协议核验员实证 CoW Mainnet OrderBook (`v2.390.4`) `eip1271` 挂单/撤单与主网合约实况，再经 **五轮完全独立红队安全审计**（每轮新开只读上下文隔离的审计员：R1 全量合约/后端/前端对抗审计 → R2 复核并深挖状态机/竞态 → R3 变基后全链路审查 → R4 增量复核 → R5 终审复核及 `[P2]` 收口验证）。
- **变更范围（基线 `origin/main = bc5c2c55`）**：
  - 新增：`contracts/ApyxCowVault.sol`、`contracts/test/ApyxMocks.sol`、`scripts/apyx-compile.ts`、`scripts/deploy-apyx-vault.ts`、`src/apyx/vault-artifact.ts`、`src/apyx/vault-deploy.ts`、`test/apyx-vault-contract.test.ts`、`docs/reviews/2026-12-06-apyx-cow-vault.md`
  - 修改：`src/apyx/cow-client.ts`、`src/apyx/cow-eip712.ts`、`src/apyx/exec-engine.ts`、`src/apyx/exec-store.ts`、`src/apyx/exec-types.ts`、`src/apyx/http.ts`、`src/apyx/wallet.ts`、`src/service/apyx.ts`、`src/service/main.ts`、`web/src/ApyxHistoryTab.tsx`、`web/src/ApyxPage.tsx`、`web/src/ApyxTradeTab.tsx`、`web/src/ApyxWalletTab.tsx`、`web/src/DomainTradeRecovery.tsx`、`web/src/apyx-exec-form.ts`、`web/src/styles.css`、`scripts/dev-apyx.ts`、`test/apyx-cow-eip712.test.ts`、`test/apyx-exec.test.ts`、`test/apyx-page.test.ts`、`docs/apyx.md`、`docs/frontend.md`

## 一、已核实内容

1. **CoW Protocol 主网 `eip1271` 实证与合约冷热分权（D1/D4）**：
   - 核实 CoW OrderBook API 仅对 ECDSA 订单开放离链 `DELETE /api/v1/orders` 与 `replacedOrder`，对 `eip1271` 返回 HTTP 400 `OnChainOrder`；`ApyxCowVault` 通过短 `validTo`（`<= 600s`）+ `invalidateCowOrders`（前置检查 `GPv2Settlement.filledAmount(uid) == 0`，防同块成交被覆写为 `2^256 - 1`）+ `bumpOrderEpoch`（O(1) 全局作废）+ `emergencyPause` 闭环处置。
   - `Ownable2Step` 永久禁用 `renounceOwnership()`；`operator` 在合约层零提币、零转账、零授权、零改护栏、零 `unpause()` 权限。`isValidSignature` 严格 `view`/STATICCALL 语义，锁死主网 `chainId == 1`、`GPv2Settlement` EIP-712 域、金库 `VaultOrderApproval` 域与 `orderEpoch`、EIP-2 低 `s`/`v ∈ {27, 28}`、`receiver == address(this)`、`USDC <-> apxUSD`、`feeAmount == 0`、`kind == sell`、`partiallyFillable == false`、`erc20` 余额类型及 `validTo` 窗口；买/卖价格护栏采用 `1e20` 整数交叉相乘校验（零 `1 wei` 舍入绕过），兼顾美股休市预言机合理长假陈旧与极端上限兜底；`approveRelayer` 兼容先归零再设额度的非标准代币并带 `nonReentrant`。
2. **后端状态机、冷启动恢复与 L205 隔离（D2/D3/D4）**：
   - 严格区分 `eoa`（`eip712`）与 `vault`（`eip1271`）双模式且禁止静默降级；`POST /api/apyx/exec/wallet/approve` 在 Vault 模式下返回 `403 vault_owner_only`；`ApyxManager.walletAddress()` 与 `tradingAddress()` 同时纳入 `src/service/main.ts` 对 MEV / Aster-Wick 的跨模块钱包互斥检查。
   - Operator 链上交易严格白名单签名（`chainId=1`、`value=0`、`to=vault`、`emergencyPause`/`bumpOrderEpoch`/`invalidateCowOrders`）并经 `vaultTxQueue` 串行互斥与 L213 规范块哈希核验；`apyx-exec.sqlite` `v1 -> v2` 幂等迁移保留历史记录并按钱包/金库隔离在途跟踪与 `STRCUSDT` L205 占锁。
3. **前端二次确认、鉴权与打包隔离（D4/D5/D7）**：
   - `/api/apyx/exec/*` 全部对只读令牌返回 `403`，POST 受 `x-pa-executor: 1` 与 `requestId` 幂等回执保护；私钥与自定义 RPC URL 绝不进入日志、HTTP 应答、SQLite 或页面产物。
   - `#/apyx/wallet` 禁用热钱包授权并提供纯只读 Owner/Safe Calldata 生成器（保留完整 8 位小数精度）；`#/apyx/trade` 弹窗列出 `Vault`/`Owner`/`Operator`/`Binance` 与护栏摘要并在确认返回后执行状态防漂移复核；全部 `.apyx-*` 样式采用设计令牌，零内联 `style=` 与 `<script>`；`deploy/component-digests.mjs` 验证改动仅影响 `executor` 组件指纹，`control` / `market` / `dex` 指纹不变。

## 二、五轮红队审计发现与处置（P0=0, P1=0, P2=0）

| 轮次 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- |
| 第 1 轮 | **P0** | `contracts/ApyxCowVault.sol` / `vault-deploy.ts` / `apyx-exec-form.ts` | `allowSellOrders=true` 时未强校验跨边护栏隔离且默认卖限 `0.90 < 0.92` 可被盗用对敲洗空 → 已修复：三端强校验 `ownerMinSellPrice > ownerMaxBuyPrice` 且 `minSellCrRatioBps > 10000 - minBuyDiscountBps`（默认 `0.94`），补齐 PoC 与 400 轮 Fuzz 不变量 |
| 第 1 轮 | **P0** | `src/apyx/exec-engine.ts` | Vault `eip1271` 订单收到 CoW API `cancelled` 后仅凭 30s 即放行重挂 → 已修复：禁止仅凭 30s 放行，须实查 `GPv2Settlement.filledAmount === 2^256-1` 或等待 `validTo + 60s` 权威核清并补回归 |
| 第 1 轮 | **P0** | `src/apyx/exec-engine.ts` | `handleVaultTxFailure` 误匹配 `'low_eth'` 导致 `0 < ethWei < worstFeeWei` 未 fail-closed 冻结 → 已修复：改配 `'low_eth_gas'`/`'gas_too_high'` 与余额单调节流，补失败回归 |
| 第 1 轮 | **P0** | `src/apyx/exec-engine.ts` | `submitExitSellOrderForPosition` 未与 `unwindPosition` 串行且异步刷新后未复核状态 → 已修复：新增 `enqueuePositionWork` 按仓位串行锁与刷新后二次复核，补并发回归 |
| 第 1 轮 | **P1**（6 条） | `exec-engine.ts` / `wallet.ts` / `main.ts` / `deploy-apyx-vault.ts` / `apyx-exec-form.ts` / `ApyxTradeTab.tsx` | `runRecoverOnBoot` 分页扫描含已成交孤儿单、`expectedOwner` 强读链校验与持久化、`main.ts` 补 `tradingAddress()` 互斥、`oracleValid` 对齐合约边界与 `!== true` 阻断、观察单归属与活动 UID `<=50` 过滤/防漂移/`accepts` 收敛、`guardDraftFromVaultState` 保留 8 位小数 → 已全部修复并补单测 |
| 第 1 轮 | **P2**（3 条） | `docs/apyx.md` / `exec-engine.ts` / `ApyxCowVault.sol` | 文档回填、`submitExitSellOrderForPosition` 改用精确 `BigInt` 限价与微尘拦截（`<0.001 apxUSD`）、文档补充 `approveRelayer` 有界授权风控警示 → 已全部处理 |
| 第 2 轮 | **P0** | `src/apyx/exec-store.ts` / `exec-engine.ts` | `recordOnchainLateFillAttention` 未推进 `accountedApxRaw` 致 `dismissPosition` 后重启死循环熔断，且孤儿 `sell_apx` 漏建 `attention` 仓位 → 已修复：同事务回写 `accountedApxRaw` 并为孤儿/超额 `sell_apx` 强制建 `attention` 仓位，补双回归 |
| 第 2 轮 | **P1**（3 条） | `src/apyx/exec-engine.ts` / `wallet.ts` | `syncBuyLadder` 延迟失败禁止覆写 `'canceling'` 与 `cancelRequestedAt`；新增 `vaultTxQueue` 串行 Vault Operator 交易且 `setupWallet` 先校验通过再落盘；`checkApproveReceipt` 增 `eth_getTransactionByHash` 淘汰机制防丢单永久卡死 → 已全部修复并补回归 |
| 第 2 轮 | **P2**（2 条）/ **P3**（1 条） | `http.ts` / `wallet.ts` / `exec-engine.ts` / `docs/apyx.md` / `ApyxWalletTab.tsx` | 补齐 `exactKeys` 与 400/403 参数校验、`refreshWalletOnchainState` `force` 刷新与 `minEthGas` 门槛、修正 `invalidatedDigests` 符号/文件清单/UI `0.94` 示例并对齐回滚基线 → 已全部修复 |
| 第 3 轮 | **P1** | `src/apyx/exec-engine.ts` | `setupWallet` / `updateWalletRpc` / `resetWallet` 与在途 `runRecoverOnBoot` / `refreshWalletOnchainState` 缺 `walletEpoch` 代际隔离 → 已修复：维护递增 `walletEpoch` 并在全部异步恢复/轮询写回前校验，补跨代次回归测试 |
| 第 4 轮 | **P1** | `src/apyx/exec-engine.ts:1469-1472` | `recoverOnBoot` 接力等待分支唤醒后缺 `bootRecovered || walletEpoch === awaitedEpoch` 退出判断，且 `runTick` 缺 `mode === 'live' && !bootRecovered` 兜底 → 已修复并补 `3A`/`3B` 双调用方接力回归测试 |
| 第 5 轮 | **P2**（2 条）/ **P3**（1 条） | `src/apyx/exec-engine.ts` / `test/apyx-exec.test.ts` / `docs/apyx.md` | R4 `[P1]` 核实关闭；新增 `recoverOnBoot` 入口 `signal.aborted \|\| this.closed` 早退、`lastAttemptedRecoveryEpoch` 防错序/三代换代重跑、`3C`/`3D` 测试与文档 `57/57` 同步 → 全部收口并经 R5 复核关闭；仅余 1 条 `[P3]` 建议（`3C` 断言精确度，不阻塞合入） |

## 三、验证证据

- **已运行（末次代码编辑后）**：
  - `git diff --check origin/main..HEAD`：退出码 `0`
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 `0`
  - `pnpm build:web`（`vite v8.2.2`，`✓ 2210 modules transformed`）：退出码 `0`
  - `node --test test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx-cow-eip712.test.ts test/apyx-exec.test.ts test/apyx-page.test.ts test/apyx-vault-contract.test.ts test/apyx.test.ts`：**66/66 通过**（0 失败，0 跳过；含 `test/apyx-vault-contract.test.ts` 10/10 合约/Fuzz/Invariant/PoC、`test/apyx-page.test.ts` 9/9）
  - `node --test --test-reporter=dot test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx-cow-eip712.test.ts test/apyx-exec.test.ts test/apyx-page.test.ts test/apyx-vault-contract.test.ts test/apyx.test.ts test/architecture.test.ts test/module-switch.test.ts test/feishu-alerts.test.ts test/mev-contract.test.ts` 与 `node --test --test-isolation=none --test-reporter=dot test/executor-modules.test.ts`：全部退出码 `0`
  - 临时目录隔离运行 `node deploy/component-digests.mjs`：仅 `executor` 指纹变化，`control` / `market` / `dex` 指纹不变
  - 离线替身无头 Chromium 浏览器双视口验收（`node scripts/dev-apyx.ts --port 4748` 与 `--port 4749 --unconfigured`，`1280×800` 与 `390×844`）：`ALL PLAYWRIGHT VERIFICATION CHECKS PASSED!`（覆盖模式切换、Vault/Operator/Owner 资产展示、Owner Calldata 生成与跨边校验拦截、二次确认、`invalidateCowOrders`/`bumpOrderEpoch`/`emergencyPause` 与历史展开；两视口零横向溢出、零非图表 `[style]`、零 console/pageerror/CSP 报错）
- **未运行**：
  - 本机全量 `pnpm test` 中依赖 Linux POSIX 权限/符号链接行为的套件（Windows 不具备 POSIX `0o600` 校验语义，如 `test/read-token.test.ts:335`，及 `deploy/test-install.sh` / `deploy/test-platform-systemd.sh` 交由主线 Ubuntu CI 验证）
  - 真实以太坊主网合约部署与交易广播、真实 CoW Protocol Mainnet `POST /api/v1/orders` (`eip1271`) 与 `GPv2Settlement` 结算、真实 Binance `STRCUSDT` 实盘对冲（待上线后按 [live-results.md](../live-results.md) 实测回填）

### 后续发现的逃逸缺陷

后续核实，暂停和恢复、Operator 轮换及非零授权更新缺少代次或当前额度约束。原有测试也未覆盖手工绑定后的资金入口。修复、针对性回归及独立复核见[金库安全修复审查](2026-12-06-apyx-vault-security.md)。
