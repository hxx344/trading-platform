# Apyx KyberSwap DSLO 并行通道与 apyUSD/USDC 双标的 R3 独立审查记录

- **日期**：2026-12-08
- **目标版本与回滚基线**：目标正式版 **`v0.213.0`**，软件回滚基线 **`v0.212.1`**（`99f68f20`）。
- **变更范围与双仓基线**：
  - **私有合约仓 `hxx344/vault-contracts`（`D:\vault-contracts`，commit `5df714c`）**：
    - `contracts/CowSignerVault.sol`（v3，15,850 / 24,576 B，0 immutables，0 CBOR，0 硬编码地址）：支持 CoW + KyberSwap DSLO 双协议 ERC-1271 静态护栏验签、主/副标的（`apxUSD`/`apyUSD`）双价格守卫、最高协议费率上限、白名单 `approveSpender`/`revokeAllSpenderApprovals`、链上硬撤 `cancelProtocolOrders`/`advanceProtocolNonce` 与原子 `emergencyPause`；
    - `contracts/test/VaultMocks.sol`、`scripts/deploy-tool.ts`、`test/cow-signer-vault.test.ts`（18/18 VM 单测通过）。
  - **公开仓 `trading-platform`（原审查基线 `5e056f20` + R3 整改 `2a483738`，变基至 `v0.212.1` 后合并为 `2acf1893`，严格零 Solidity 源码/字节码/私有合约哈希）**：
    - 后端与脚本：`src/apyx/{contracts,vault-codec,wallet,exec-types,exec-store,kyber-eip712,kyber-client,kyber-finality,kyber-engine,hedger,exec-engine,http,alerts,flash-loop-types,cow-client}.ts`、`scripts/{apyx-rollback-config,dev-apyx}.ts`；
    - 前端与冷钱包：`web/src/{apyx-exec-form,apyx-vault-binding,apyx-vault-intent}.ts`、`web/src/{apyx-vault-shared,ApyxVaultOwnerPanel,ApyxTradeTab,ApyxWalletTab,ApyxHistoryTab,ApyxPage}.tsx`；
    - 测试与文档：`test/apyx-kyber-{eip712,finality,engine}.test.ts`、`docs/apyx.md`（§13）、本审查记录。
- **风险等级**：**R3（高风险）** — 涉及私有金库合约升级、双通道共享资金与并发成交状态机、EIP-2935 终局与深重组回滚、Binance `STRCUSDT` L205 对冲联动、离线回滚脚本及冷钱包本地编码/链上核验。
- **审查方式与结论**：
  - **第 1 轮（双轨高深度独立只读 R3 审查，基线 `5e056f20` + 私仓 `5df714c`）**：
    - 合约与后端轨：`CowSignerVault.sol` **0 P0 / 0 P1 / 0 P2**（仅 `deploy-tool.ts` 1 项可选 P3）；公开仓隐私门禁 §8.12 **通过**；后端检出 **3 P0 / 8 P1 / 5 P2 / 3 P3**。
    - 前端与冷钱包轨：隐私门禁 §8.12 与生产 CSP **通过**；检出 **1 P0（同后端 P1-4）/ 4 P1 / 4 P2**。
  - **第 2 轮（轻量独立只读增量复审，区间 `5e056f20..2a483738`）**：
    - 结论：**PASS** — **P0 = 0、P1 = 0、P2 = 0、P3 = 1**（非阻塞审计关联提示），隐私门禁 §8.12 **通过**，全部首轮 18 项问题确认真实闭环。

## 一、首轮发现与二轮闭环清单

| 轨道 | 级别 | 位置 | 问题摘要 | 修复与二轮复核状态 |
| --- | --- | --- | --- | --- |
| 后端 | **P0-1** | `src/apyx/kyber-engine.ts` | `eth_getLogs` 未分片且游标可越过确认边界、过期订单归档未验 `remainingRaw` 守恒 | **已关闭**：100 块分片扫描、按 `kyberProvisionalHedgeEnabled` 封顶游标、归档前强制 `finalizedBlock.hash` 守恒核验（失配 fail-closed 标 `attention` + 停机） |
| 后端 | **P0-2** | `src/apyx/kyber-engine.ts`、`exec-store.ts` | `matchedCanonical && !conservationOk` 误走深重组平空路径导致裸多 | **已关闭**：新增 `markKyberConservationMismatch` 区分规范链守恒失配与真重组，失配时保留既有 STRC 空单仅标 `attention` + 停机 |
| 后端 | **P0-3** | `src/apyx/exec-engine.ts` | 跨协议同 nonce RBF 可能互相吞噬，急停双通道串行抢 nonce | **已关闭**：收紧 `rbfPriorityAllowed` 隔离 CoW 与 Kyber（仅 `emergency_pause` 可覆盖全通道）；v3 急停双通道活单改发单笔原子 `emergency_pause` |
| 后端 / 前端 | **P1-4 / FE P0-1** | `src/apyx/http.ts` | `/api/apyx/exec/vault/owner-calldata` `exactKeys` 漏放行 `vaultVersion` | **已关闭**：将 `vaultVersion` 加入可选白名单键 |
| 后端 | **P1-1 ~ P1-3, P1-5 ~ P1-8** | `kyber-engine.ts`、`exec-store.ts`、`exec-engine.ts`、`scripts/apyx-rollback-config.ts` | 全量成交经 Step 2 终局验证；碎单仅 `atOrBelowFinalized` 合仓并回填 `position_id`、重组扣减缓冲；重启恢复 Kyber `reorg_reverted` 与预对冲；`validFrom`/`expiredAt` 耦合；`resetWallet` 拦 Kyber 活单/待终局/碎单；`syncBuyLadder` 硬撤早退与余额扣 CoW；回滚脚本拒静默降级活资产 | **全部关闭**：逐项落地并补齐定向回归测试 |
| 后端 | **P2-1 ~ P2-5** | `exec-engine.ts`、`kyber-engine.ts`、`wallet.ts` | `computeLiveBlockers` 异钱包 Kyber 单与按份额授权（`kyberSharePct=100` 不误阻断）；替换撤单重置 `cancelRequestedAt`；高频/钱包轮询含 Kyber；`apyUSD` CoW 按含息全价算漂移；`feeByTx` 过滤 USDC 封顶；`parseGuardConfigV3Input` 省略副标的默认 `0/0/false` | **全部关闭** |
| 前端 | **FE P1-1 ~ P1-4** | `apyx-vault-binding.ts`、`apyx-vault-intent.ts`、`apyx-exec-form.ts`、`ApyxVaultOwnerPanel.tsx`、`ApyxTradeTab.tsx` | 独立节点实读 `indepVaultVersion`（含 L089 清零）防离线降级；v2/v3 护栏草稿同步与整块替换、半零副标的拦截；`encodeVaultIntent` 白名单 `spender`、撤权归一化 `expectedAllowance=0` 与 v2/v3 边界强校；Kyber 硬撤门控与弹窗后 L091 防漂移复核 | **全部关闭** |
| 前端 | **FE P2-1 ~ P2-4** | `ApyxTradeTab.tsx`、`ApyxWalletTab.tsx`、`apyx-exec-form.ts` | `baseAsset` 展示、`provisional_hedging` 隐藏手动仅平空单、`apyTierPreviews` 接力旧单、碎单明细与持仓 KPI 拆分、Vault Tx 涉及订单文案与 `0` 副标的显示未启用、`liveStartConfirmText` 与 `vaultReadyChecklist` 覆盖 Kyber/`apyUSD` | **全部关闭** |

## 二、验证记录

- **私仓合约（`D:\vault-contracts` `5df714c`）**：`node scripts/compile.ts`、`pnpm check`、18/18 合约 VM 测试通过。
- **主仓类型检查与构建（`2a483738`）**：`pnpm check` 通过、`pnpm build:web` 通过。
- **主仓定向与全量 Apyx 单元测试（`2a483738`）**：
  - `test/apyx-kyber-eip712.test.ts`、`test/apyx-kyber-finality.test.ts`、`test/apyx-kyber-engine.test.ts`（含 R3 回归用例）全部通过；
  - `test/apyx-exec.test.ts`（99/99）、`test/apyx-page.test.ts`、`test/apyx-l205-hedger.test.ts`、`test/apyx-wallet-finality.test.ts`、`test/apyx-abi.test.ts`、`test/apyx-alerts.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-cow-eip712.test.ts`、`test/apyx.test.ts`、`test/apyx-flash-loop-*.test.ts` 全部零回归通过；
  - `web/browser/loading.test.mjs`（生产 CSP）全部通过。
- **浏览器双视口验收（`docs/frontend.md` §7）**：基于 `5e056f20` 在 `1280×800` 与 `390×844` 覆盖 `/#/apyx/trade`、`/#/apyx/wallet`、`/#/apyx/history` 通过（0 控制台报错、0 未捕获异常、0 HTTP 5xx、0 横向溢出）。
- **验证限制注明**：本机为 Windows，直连 `limit-order.kyberswap.com` 存在网络超时，且 Linux systemd/安装脚本测试不在本机跑，均以 GitHub Actions Linux CI 及后续生产服务器实测为准。
