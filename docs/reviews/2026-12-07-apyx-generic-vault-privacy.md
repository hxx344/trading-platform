# Apyx 通用无特征金库迁移与合约隐私隔离（做法 A）代码审查记录

- **日期**：2026-12-07
- **目标版本 / 回滚版本**：`v0.199.0` / **`v0.198.1`**（`049b837e`，`sudo bash install.sh --version v0.198.1`；数据库 schema 版本保持 `APYX_EXEC_SCHEMA_VERSION = 2` 不变，且不自动删除服务器既有 `apyx-vault-setup.json`/`apyx-vault-known.json`，但新旧金库合约地址与绑定文件格式隔离，旧主网 `ApyxCowVault` 由冷钱包手工退役，回滚 `v0.198.1` 可恢复旧部署向导与旧 CoW 合约支持，同时不影响已合入的 `ApyxFlashLoopVault` 循环贷模块）
- **风险等级**：**R3（高风险）** — 彻底移除公开仓库内全部 16 个旧 `ApyxCowVault` 合约源码、字节码产物、编译/部署脚本、创建证明、字节码 fixture 与一键部署向导；将实盘 CoW Vault 集成重构为基于外部私有仓库（`hxx344/vault-contracts`，私有不可公开）部署的通用无特征 `CowSignerVault`，引入强制 `expectedOwner` + `expectedCodeHash` 字节码指纹核验、自定义 EIP-712 域名/版本签名、隐私门控 `getState()`（服务端两批 5 RPC 同块锁定 `{ from: operator }`、浏览器端 `{ from: pin.owner }`）、三参 `approveRelayer(token, expectedAllowance, amount)` CAS 与 4 项静态护栏，并完整保留 `v0.197.0` 0 空档买单临期接力、`v0.197.1` 每档签名前链上重验/浏览器本机意图逐字节核对/首页分包以及 `v0.198.0`/`v0.198.1` `apyUSD` 循环贷模块。
- **审查方式**：采用 **跨仓库多轮完全独立上下文隔离 R3 只读审查**（每轮新开独立只读子代理）：
  - **私有合约仓库（`hxx344/vault-contracts`，最终提交 `e54a6d3`）**：3 轮独立 Solidity R3 安全审查（首轮 0 P0 / 0 P1 / 2 P2 / 4 P3 → 全部修复；第 2 轮复审 **0 P0 / 0 P1 / 0 P2** / 2 P3 → 顺手收口并推送 `7605631`；升级三参 `approveRelayer` CAS 与状态变更自动递增 `orderEpoch` 后第 3 轮 Diff 审查 **PASS：0 P0 / 0 P1 / 2 P2 测试覆盖建议** → 全部补齐实测并推送 `e54a6d3`）。
  - **公开平台仓库（`hxx344/trading-platform`）**：7 轮独立 R3 代码审查（`v0.196.3` 阶段 4 轮收口全部安全边界；变基 `v0.197.1` 后集成审查发现 3 P1 + 3 P2 + 3 P3 → 修复全部代码问题并变基对齐最新主线 `v0.198.1` `049b837e`；`v0.199.0` 独立复审确认其余问题与循环贷变基全部关闭，仅定位 `readLegacyDeployIdentity` 缺失 EIP-1559 密码学验签 1 P1 + 2 P3 → 完整恢复零字节码 EIP-1559 验签与篡改测试；最终独立终审 **PASS：0 P0 / 0 P1 / 0 P2 / 0 P3**）。
- **变更范围（基线 `origin/main = 049b837e`，`v0.198.1`）**：
  - 删除（16 项）：`contracts/ApyxCowVault.sol`、`contracts/test/ApyxMocks.sol`、`scripts/apyx-compile.ts`、`scripts/deploy-apyx-vault.ts`、`src/apyx/vault-artifact.ts`、`src/apyx/legacy-deploy.ts`、`src/apyx/legacy-vault-deploy.ts`、`src/apyx/vault-proof.ts`、`web/src/ApyxVaultDeployWizard.tsx`、`test/apyx-vault-contract.test.ts`、`test/apyx-deploy-nonce.test.ts`、`test/apyx-legacy-deploy.test.ts`、`test/apyx-vault-proof.test.ts`、`test/fixtures/apyx-vault-v0.196.0-runtime.hex`、`test/fixtures/apyx-vault-v0.196.2-init-prefix.hex`（另将 `src/apyx/vault-deploy.ts` 重构并重命名为 `src/apyx/vault-codec.ts`）
  - 新增：`docs/reviews/2026-12-07-apyx-generic-vault-privacy.md`
  - 修改：`src/apyx/{contracts,cow-client,cow-eip712,exec-engine,exec-store,exec-types,http,vault-codec,wallet}.ts`、`web/src/{ApyxPage,ApyxTradeTab,ApyxVaultOwnerPanel,ApyxWalletTab,DomainTradeRecovery}.tsx`、`web/src/{apyx-exec-form,apyx-vault-binding,apyx-vault-intent}.ts`、`web/src/styles.css`、`web/browser/loading.test.mjs`、`scripts/dev-apyx.ts`、`test/{apyx-cow-eip712,apyx-exec,apyx-page,apyx-wallet-finality}.test.ts`、`docs/{apyx,frontend}.md`、`AGENTS.md`、`LESSONS.md`

## 一、已核实内容

1. **公开仓库零旧 CoW 合约特征泄露与私有合约边界**：
   - `src/`、`web/src/`、`web/dist/`、`scripts/`、`contracts/` 中彻底清零 `ApyxCowVault` 源码、字节码（`VAULT_CREATION_CODE`/`VAULT_RUNTIME_CODE`/`VAULT_LEGACY_RUNTIME_HASH`）、编译部署脚本与一键部署向导；`web/browser/loading.test.mjs`（3/3）守住首页延迟分包加载 `apyx-vault-intent.ts` 且 `web/dist` 零 `ApyxCowVault` 产物。
   - 私有合约仓库 `hxx344/vault-contracts` 经 `gh repo view` 核实 `isPrivate: true`（`visibility: PRIVATE`，最新提交 `e54a6d3`），内含零硬编码地址、零 `immutable`、关闭 CBOR metadata 的 `CowSignerVault.sol`（支持三参 `approveRelayer` CAS 与有效 `pause`/`unpause`/`emergencyPause`/`setOperator` 自动递增 `orderEpoch`）与 `MorphoLoopVault.sol`（含 `docs/morpho-loop-integration.md` 对接文档供循环贷后续迁移）。
2. **两批 5 RPC 同块锁定读取 + 隐私读接口 + 字节码指纹与协议强核验（D1/D4）**：
   - `readOnchainVaultWalletState` 在两批同块锁定 5 条 JSON-RPC 中读取状态：第 1 批读 `eth_chainId` 与 `Multicall3.aggregate3`（8 项公开余额/授权/区块头），锁定十六进制 `blockTag` 后第 2 批在同块并发读 `eth_getTransactionCount`、`eth_getCode` 与独立 `{ from: operator } getState()`（避免进入 Multicall3 导致 `msg.sender === MULTICALL3` 触发 `NotAuthorized()`）；浏览器 `verifyWalletVault` 与 `verifyCowOrphanApproval`（Operator 轮换历史块确定性 `NotAuthorized` 回退）以冷钱包 `expectedOwner` 读取 `getState()`。
   - 精确核验 `keccak256(eth_getCode) === expectedCodeHash`（先验 `eth_chainId === 1n` 与偶数十六进制）、主网 CoW `settlement`/`vaultRelayer`/`cowDomainSeparator`、`USDC(6)/apxUSD(18)` 币对、自定义 EIP-712 `domainSeparator`、冷热分权及强制 `expectedOwner`。
   - `setupWallet` 绑定通用金库无条件 fail-closed；`planVaultOperatorTx` 同批复验 `eth_chainId === 1n` 与 `eth_getCode` 指纹；`readLegacyDeployIdentity` 对历史升级库 `apyx_unlocated_deploys` 执行零字节码依赖的完整 EIP-1559 密码学哈希重建（`encodeSignedTransaction` + `keccak256(raw) === hash`）与签名人恢复（`recoverDigestAddress === from`），杜绝盲信未验签 RPC 字段。
3. **运行期确定性违例熔断、升级库非阻塞异常隔离与全链路 L207 删盘吊销（D2/D3/D4）**：
   - `readOnchainVaultWalletState` 准确区分瞬态 RPC 错误与确定性违例（`codeHashMismatch`、`codeMissing`、`stateReadUnauthorized`——覆盖 `RpcError.code === 3`、`message` 与 `RpcError.data` 中的 `0xea8e4eb5`）；`checkRiskAndMaybeHalt` 在低 ETH 与瞬态报错之前优先对确定性违例触发 `triggerHalt`。
   - 全仓 6 处私钥签名入口（`approveToken`、`executeVaultOperatorTx`、`runRecoverOnBoot`、`submitExitSellOrderForPosition`、`syncBuyLadder`、`cancelOrderBatch`）与 `updateWalletRpc` 全部统一走 `requireActiveWalletOnDisk()`：删除磁盘 `apyx-wallet.json` 后立即经 `purgeRevokedWalletMemory()` 清空全部内存私钥及展示态、递增 `walletEpoch` 拒签并触发实盘熔断（前置至 STRC 冷却之前）；`executeVaultOperatorTx` 含 `insertVaultTx(rec, true)` 与 `beginWalletBroadcast` 均纳入 `try/catch` 严格遵守 `options.throwOnError`，不中断 `pause`/`stop`/`emergencyCancel`/`runRecoverOnBoot`。
4. **前端本机 6 元组绑定、防篡改边界与 `v0.198.1` 循环贷兼容性**：
   - 前端移除 `ApyxVaultDeployWizard` 及状态卡未核验裸复制金库地址按钮（入金地址复制统一经 `copyFundingAddress` 复核），改为 `profile.json` 导入（10 项敏感键拒收、深度 ≤ 16、体积 ≤ 64 KB、切档重置 `expectedOwner`）、`tp:apyx:vault-binding:v2` 6 元组固定（仅恢复模式留空 Operator 时保持核对卡片可见并提示补填，完整固定后提供「重设本机核对」）、4 项静态护栏表单、全 13 项 Owner Calldata 与三参 `approveRelayer` 本机/服务端逐字节核验；`stateReadUnauthorized` 恢复通道下支持由钱包节点以 `{ from: pin.owner }` 核实 `onchainPendingOwner` 后直签 `acceptOwnership`。
   - 完整保留 `v0.197.0` 0 空档买单接力、`v0.197.1` 每档签名前链上重验与 `v0.198.0`/`v0.198.1` 全部 `ApyxFlashLoopVault` 循环贷 5 页签功能（零回归）。

## 二、多轮独立 R3 审查发现与处置

| 轮次 | 范围 | 级别 | 摘要与处理 |
| --- | --- | --- | --- |
| 私有第 1–2 轮 | `D:\vault-contracts` (`7605631`) | 0 P0 / 0 P1 / 2 P2 → **0 P0 / 0 P1 / 0 P2** | 对齐 Morpho 虚拟份额上取整与高 LTV 严格降杠杆、回调精确绑定、补齐 `deploy-tool.ts` 参数校验与拒绝全零 `cowDomainSeparator` |
| 私有第 3 轮 | `D:\vault-contracts` (`e54a6d3`) | **PASS**（0 P0 / 0 P1 / 2 P2 测试建议） | 移植三参 `approveRelayer` CAS（`AllowanceChanged`）与 `pause`/`unpause`/`emergencyPause`/`setOperator` 自动递增 `orderEpoch`，补全真实 ERC-1271 签名失效、CAS 错误参数解码与结算后缩额单测 |
| 公开第 1–4 轮 | `trading-platform`（`v0.196.3` 阶段） | 逐轮收敛至 **0 P0 / 0 P1** | 确定性违例优先熔断、全 6 处签名入口 L207 删盘吊销与 `!this.wallet` 先于 STRC 冷却、`setupWallet` fail-closed、`resetWallet` 阻塞未结对冲、`profile.json` 安全解析 |
| 公开第 5 轮（集成审查） | `trading-platform`（变基 `v0.197.1`） | 0 P0 / 3 P1 / 3 P2 / 3 P3 | (1) 恢复升级库 `apyx_unlocated_deploys` 解封并将 `insertVaultTx` 纳入 `throwOnError` 保护；(2) 移除状态卡未核验裸复制按钮、修复仅恢复模式留空 Operator 隐藏核对卡片死胡同；(3) 变基对齐 `origin/main` `049b837e`（`v0.198.1`）完整保留循环贷；(4) 修复 `stateReadUnauthorized` 下 `acceptOwnership` 钱包直签、Operator 轮换后历史孤儿单 `expectedOwner` 回退、文档笔误、`expectedAllowanceRaw` `< 2^256`、`invalidateOrders` 前置 `> 50` 拦截及测试旧名清理 |
| 公开第 6 轮（复审） | `trading-platform`（`8ea266e0`） | 0 P0 / 1 P1 / 0 P2 / 2 P3 | 确认第 5 轮其余问题及 `v0.198.1` 变基零回归、私有仓 100% 一致；定位 `readLegacyDeployIdentity` 缺失 EIP-1559 密码学验签 1 P1 与 2 P3 → 完整恢复零字节码 EIP-1559 哈希重建与签名人恢复、`keccak256` `intentHash`、篡改单测并修复 2 项 P3 |
| 公开第 7 轮（终审） | `trading-platform`（最终差异） | **PASS（0 P0 / 0 P1 / 0 P2 / 0 P3）** | 确认最后 1 项 P1 与 2 项 P3 全部彻底关闭，无新引入缺陷，放行发布 `v0.199.0` |

## 三、验证证据

- **已运行（本机 Windows，最终源码稳定后实跑）**：
  - `D:\vault-contracts`（提交 `e54a6d3`，`gh repo view` 核实 `visibility: PRIVATE`）：`pnpm compile`、`pnpm check`、`pnpm test`（**14/14 通过**，含真实 `@ethereumjs/vm` 字节码卫生、隐私门控、三参 `approveRelayer` CAS、状态转换自动递增 `orderEpoch`、跨精度模糊测试、Morpho 虚拟份额与高 LTV 紧急降杠杆）
  - 跨仓真实 EVM 一致性校验（部署真实 `D:\vault-contracts\contracts\CowSignerVault.sol` 至 `@ethereumjs/vm` 并直连 `trading-platform` 的两批同块 `readOnchainVaultWalletState` / `signVaultCowOrder` / `buildVaultOwnerCalldata` / `parseVaultProfileJson`）：**100% 字节一致通过**
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 `0`
  - `pnpm build:web`（`vite`）：退出码 `0`
  - `node --test --test-reporter=dot test/apyx-exec.test.ts`：**60/60 通过**（含 `v0.197.0` 接力、`v0.197.1` 每档重验、升级库 `apyx_unlocated_deploys` EIP-1559 验签解封与防篡改、Operator 轮换历史孤儿单回退、全 6 处 L207 删盘吊销）
  - `node --test --test-reporter=dot test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx-backfill-budget.test.ts test/apyx-cow-eip712.test.ts test/apyx-page.test.ts test/apyx-wallet-finality.test.ts test/apyx.test.ts test/architecture.test.ts test/read-view.test.ts web/test/page-transport.test.mjs`：全部通过（0 失败）
  - `node --test --test-reporter=dot test/apyx-flash-loop-contract.test.ts test/apyx-flash-loop-engine.test.ts test/apyx-flash-loop-infra.test.ts test/apyx-flash-loop-page.test.ts`：全部通过（`v0.198.1` 循环贷零回归）
  - `node --test --test-isolation=none --test-reporter=dot test/executor-modules.test.ts`：通过
  - `node --test --test-timeout=90000 web/browser/loading.test.mjs`：**3/3 通过**（首页延迟分包与 `web/dist` 零 `ApyxCowVault`）
  - 实机 Chromium 浏览器双视口验收（`node scripts/dev-apyx.ts --port 4748`，`1280×800` 与 `390×844`）：完成首轮全流程（未固定拦截 → `profile.json` 6 元组绑定 → 三参 `approveRelayer` 逐字节核对与中性 `Vault · approveRelayer` Safe JSON → 13 动作/无 `deploy`/4 静态护栏 → `#/apyx/trade` 接力与中性标签）及终版增量复测（移除未核验裸复制按钮、仅恢复模式留空 Operator 保留核对卡片与补填/重设闭环、5 页签含 `#/apyx/flash-loop` 共存），两视口均零横向溢出、零非图表 `[style]`、零 console/pageerror/CSP 报错
  - `git diff --check origin/main`：退出码 `0`
- **未运行**：
  - 本机为 Windows，不运行 Linux POSIX 权限测试、bash 安装脚本（`deploy/test-install.sh`）与 systemd 验收（交由主线推送后的 Ubuntu CI 验证）
  - 真实以太坊主网冷钱包部署、CoW OrderBook 主网发单与 Binance `STRCUSDT` 实盘闭环
