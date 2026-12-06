# Apyx 代理金库一键部署与极简冷钱包操作台代码审查记录

- **日期**：2026-12-06
- **目标版本 / 回滚版本**：`v0.196.0` / **`v0.195.0`**（`d109ffd9`，`sudo bash install.sh --version v0.195.0`；本次未改动 `contracts/ApyxCowVault.sol`、`apyx-wallet.json` 格式、`apyx-exec.sqlite` 表结构（维持 `v2`）、`apyx.sqlite`、`config.json`、`secrets.json` 与部署脚本，可零迁移直接回退 `v0.195.0`）
- **风险等级**：**R3（高风险）** — 新增以太坊主网 `ApyxCowVault` 一键部署交易规划/白名单二次硬锁签名/广播/5 分钟同 Nonce 加价重发/自动转正状态机、暂存私钥文件（`apyx-vault-setup.json` `0o600`）生命周期与 L207 删密核验、前端零依赖 EIP-6963 浏览器钱包直签适配器与 Safe Transaction Builder v1.0 JSON 导出。
- **审查方式**：采用 **三轮完全独立前后端双轨 R3 只读审查**（每轮分别新开只读后端审查员与只读前端审查员，上下文隔离）：第 1 轮全量对抗审查 → 修复并补全失败回归测试 + 浏览器验收 → 第 2 轮逐项关闭核验与并发/L207/竞态深挖 → 二次收口并补齐并发与异步删盘测试 → 第 3 轮终审核验通过 R3 合并门槛（后端 `P0=0, P1=0, P2=0`，前端 `P0=0, P1=0` 并将终审指出的 2 处 3 行级边界 P2 一并收口），随后快进同步 `origin/main`（`d109ffd9` / `v0.195.0`）并复用 `insecurePage` 识别 Tailscale 链路，全部检查在最终代码上重跑通过。
- **变更范围（基线 `origin/main = d109ffd9`）**：
  - 新增：`web/src/eth-browser-wallet.ts`、`web/src/ApyxVaultDeployWizard.tsx`、`web/src/ApyxVaultOwnerPanel.tsx`、`docs/reviews/2026-12-06-apyx-vault-one-click-deploy.md`
  - 修改：`src/apyx/contracts.ts`、`src/apyx/abi.ts`、`src/apyx/wallet.ts`、`src/apyx/exec-engine.ts`、`src/apyx/http.ts`、`web/src/apyx-exec-form.ts`、`web/src/ApyxWalletTab.tsx`、`web/src/ApyxPage.tsx`、`web/src/DomainTradeRecovery.tsx`、`web/src/styles.css`、`scripts/dev-apyx.ts`、`test/apyx-abi.test.ts`、`test/apyx-exec.test.ts`、`test/apyx-page.test.ts`、`docs/apyx.md`、`docs/frontend.md`

## 一、已核实内容

1. **合约冷热分权与主网部署白名单硬锁（D1/D4）**：
   - `ApyxCowVault` 构造函数 `(owner_, operator_, config_)` 不使用 `msg.sender`，由 Operator 热钱包代付 Gas 发起 `CREATE` 部署零合约特权；`signVaultDeployment` 独立读取 `deserializeVaultGuardConfig(setup.guardConfig)` 并硬断言 `chainId=1`、`to=null`、`value=0`、`data === encodeVaultDeploymentData(owner, operator, guardConfig)`、`CREATE(operator, nonce)`、`gasLimit <= 5_500_000n`、`0 <= maxPriorityFeePerGas <= maxFeePerGas` 与最坏部署费 `<= 0.25 ETH`。
   - 暂存态独立存于 `apyx-vault-setup.json`（`0o600` 原子替换），`walletAddress()` 覆盖暂存 Operator 自动纳入 `src/service/main.ts` 跨模块互斥，同时 `configured` 保持 `false`；上链核验字节码与所有权后原子转正为 `v0.194.0` 精确白名单键格式的 `apyx-wallet.json` 并删除暂存文件，同步写入零私钥的 `apyx-vault-known.json` 供重录零 Gas 沿用。
2. **状态机失败恢复、L093/L095/L204/L207 边界与鉴权（D2/D3/D4）**：
   - 新增 5 个 `/api/apyx/exec/vault/*` 路由全部经 `execRoute` 强制登录会话（只读令牌返回 `403`）、`x-pa-executor: 1` 与严格 `exactKeys` 白名单；`/vault/deploy` 纳入 `apyxTradeRequests` 编号幂等恢复，部署前先原子落盘含 `requestId/subject/payloadHash` 的暂存文件，重启自动补录 `apyx_commands` 防止丢回执或误记 `rejected`，且在途广播期间严禁并发请求抢写 `accepted`。
   - 历史金库扫描与二次核验全路径 fail-closed；`pollVaultSetup` 同批次比对 Nonce、排除不完整读取、整批 RPC 抛错归零缺码计数；全部读写与异步写盘出口均先执行 `ensureStagedSetupOnDisk` 核验磁盘删密吊销（L207）与停机守卫。
3. **前端浏览器钱包安全边界、CSP 零内联与打包隔离（D4/D5/D7）**：
   - `web/src/eth-browser-wallet.ts` 绝不渲染 EIP-6963 `info.icon`（全量改动零 `<img>`、零 `style=`、零 `<script>`）；`sendBrowserTx` 与 `fetchBrowserTxReceiptOnce` 每次实时校验主网 `0x1`、目标地址、calldata、非空 `expectedFrom` 与 `.trim()` 后的冷热冲突拦截 `rejectFrom`，回执轮询具备单次超时 + 总时限 + `AbortSignal` 竞态。
   - 高级 14 项工具改参/切方法/在途旧响应按 `advDraftSeqRef` 严控防陈旧载荷导出；`ApyxVaultDeployWizard` 与 `ApyxVaultOwnerPanel` 均在二次确认后做全字段防漂移复核，浏览器部署拿到合约地址先持久化再 5×3s 退避重试 `/vault/stage/adopt` 并提供切页恢复按钮；`deploy/component-digests.mjs` 核实仅 `executor` 组件指纹变化，`control`/`market`/`dex` 零变更。

## 二、三轮双轨独立 R3 审查发现与处置

| 轮次 | 轨道 | 级别 | 位置 | 摘要与处理 |
| --- | --- | --- | --- | --- |
| 第 1 轮 | 后端 | **P0** | `src/apyx/exec-engine.ts` | `deployVault` 命中历史合约后二次核验失败未 fail-closed 导致滑落发新部署 → 已改为抛 `502 rpc_incomplete` 中止并补回归 |
| 第 1 轮 | 后端 | **P1**（4 条） | `exec-engine.ts` / `wallet.ts` | `findExistingVaultContract` 传输错转 `502 rejected` 及非十六进制 `eth_getCode` fail-closed；`requestId/subject/payloadHash` 落盘与 `syncStagedDeployCommands` 崩溃恢复；`pollVaultSetup` 同批 Nonce 与 `codeVerified && owner===null` 保护（L093）；禁止两文件并存 + `setupWallet` 无条件删暂存 + `ensureStagedSetupOnDisk` 删密核验（L207） → 全部修复并补回归 |
| 第 1 轮 | 后端 | **P2**（5 条） | `wallet.ts` / `exec-engine.ts` / `http.ts` / `test/apyx-exec.test.ts` | `signVaultDeployment` 独立反序列化 `setup.guardConfig` + 优先费/字段断言；`validTradeRequestId` 对齐 128 位；`parseGuardConfigInput` 键白名单与非字符串互斥金额拦截；`/vault/stage` 与 `/vault/stage/rpc` 补 `exactKeys`；明拒回滚移出广播 `try/catch`、`adoptStagedVault` 查 `otherWallets()`、`updateVaultSetupRpc` 清缺码计数、`pollVaultSetup` 回调补 `closed` 守卫与全套测试 → 全部收口 |
| 第 1 轮 | 前端 | **P0** | `web/src/ApyxVaultOwnerPanel.tsx` | 高级 14 项工具改参数未清空旧 `advReply` 致导出陈旧 Safe JSON → 已收敛统一 `updateAdvDraft`/`updateAdvGuard` 清空旧载荷并补浏览器校验 |
| 第 1 轮 | 前端 | **P1**（3 条） | `ApyxVaultOwnerPanel.tsx` / `ApyxVaultDeployWizard.tsx` / `eth-browser-wallet.ts` | `canSignOwnerTx`/缺 `owner`/空 `pendingOwner`/高级 `deploy` 失败默认拒绝；切多钱包立即清 `walletConn`、签名前实时重读与弹窗后全字段防漂移；`PendingBrowserTxRecord` 按 `operatorAddress`/`vaultAddress` 作用域隔离、`contractAddress` 先持久化 + 5×3s 重试 `/vault/stage/adopt`、恢复与关闭跟踪按钮 → 全部修复 |
| 第 1 轮 | 前端 | **P2**（4 条）/ **P3**（3 条） | `ApyxVaultDeployWizard.tsx` / `ApyxVaultOwnerPanel.tsx` / `eth-browser-wallet.ts` / `styles.css` / `test/apyx-page.test.ts` | `submitDomainTrade` `accepts` 比对新 `deploy.hash`；`apxUSD` 余额预设完整 18 位；vault/owner 切换同步与首读护栏；向导多钱包下拉与 401 `onExpired()`；`waitForBrowserTxReceipt` 单次超时 + `globalThis` + 单元测试；`.apyx-inline-dd` `min-width:0`、动态护栏摘要、下载提示与 `onNotice` 上报 → 全部收口 |
| 第 2 轮 | 后端 | **P1**（2 条）/ **P2**（3 条） | `exec-engine.ts` / `wallet.ts` / `test/apyx-exec.test.ts` | `syncStagedDeployCommands` 跳过 `inFlightCommands` 防在途广播被并发抢写 `accepted`；补全 `deployVault` 回滚、`stageVaultDeploy` 异步出口与 `stageVaultDeploy`/`setupWallet` 入口 L207 核验；`pollVaultSetup` 整批 RPC 抛错清零缺码计数（L093）；`readApyxVaultSetup` EIP-55 小写规范化；异步点补 `closed \|\| draining` 守卫并新增并发与异步删盘回归 → 全部收口 |
| 第 2 轮 | 前端 | **P1**（2 条）/ **P2**（4 条）/ **P3**（1 条） | `ApyxVaultOwnerPanel.tsx` / `ApyxVaultDeployWizard.tsx` / `eth-browser-wallet.ts` / `test/apyx-page.test.ts` | 新增 `advDraftSeqRef` 防异步旧 `fetchCalldata` 覆写新草稿；「关闭跟踪」同步中止 `pollAbortRef` 与 `checkAbortRef` 立即释放 `busy`；`handleOperatorDeploy` 补护栏/节点复核与 `executeOwnerAction` 入口前锁快照 + 下拉 `disabled`；`fetchBrowserTxReceiptOnce` 预中止早退与主网强校验；`rejectFrom` 统一 `.trim()`；`hasOnchainGuard` 判据与切金库重置；提示去重、静止失败文案与精确折价格式化 → 全部收口 |
| 第 3 轮 | 双轨终审 | 后端 `P0=0, P1=0, P2=0, P3=2`；前端 `P0=0, P1=0, P2=2, P3=1` | `web/src/ApyxVaultOwnerPanel.tsx` | 第 2 轮全部 12 项均核验关闭并通过 R3 合并门槛；终审指出的 2 处 3 行级前端边界 P2（广播新交易前同步中止 `checkAbortRef`、Safe 导出路径回写前复核 `dialog.isAlive()` 与 `isIdentityStillMatch()`）已顺手收口；余下 3 项非阻塞 P3 留作后续优化参考 |

## 三、验证证据

- **已运行（变基 `origin/main = d109ffd9` 并完成全部末次代码修改后）**：
  - `git diff --check`：退出码 `0`
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：退出码 `0`
  - `pnpm build:web`（`vite v8.2.2`，`web/dist` 共 107 个静态文件，远低于 `MAX_ASSETS = 192`）：退出码 `0`
  - `node --test --test-reporter=dot test/apyx-abi.test.ts test/apyx-alerts.test.ts test/apyx-cow-eip712.test.ts test/apyx-exec.test.ts test/apyx-page.test.ts test/apyx-vault-contract.test.ts test/apyx.test.ts web/test/page-transport.test.mjs`：全部通过（0 失败，0 跳过；含新增一键部署原语/状态机/R3 回归/二轮并发与 L207 回归及 `eth-browser-wallet.ts` 完整单测）
  - `node --test --test-isolation=none --test-reporter=dot test/executor-modules.test.ts test/architecture.test.ts test/module-switch.test.ts test/feishu-alerts.test.ts`：全部通过（0 失败）
  - 临时目录隔离运行 `node deploy/component-digests.mjs`：仅 `executor` 指纹变化，`control` / `market` / `dex` 指纹不变
  - 真实无头 Chromium 双视口浏览器验收（`scripts/dev-apyx.ts --port 4749 --unconfigured` 与 `--port 4748`，`1280×800` 与 `390×844`；在收口 2 处 3 行级非布局边界 P2 与同步 `insecurePage` 前完成主交互全流程复跑）：覆盖未配置 → 一键生成热私钥 → 暂存 → 一键部署 → 自动转正、模拟 EIP-6963 钱包（含 `data:` 图标）自动切主网 → 授权/转入/全额提取 3 笔直签 → Safe JSON 导出 → 展开 14 项工具验证 P0 改参清载荷与 P1 空 `pendingOwner` 禁签 → 紧急锁定后展示醒目 `unpause` 解锁条；双视口均零 console/pageerror/CSP 报错、零内联 `[style]`、零 `<img>`、零横向溢出
- **未运行**：
  - 本机为 Windows，依赖 Linux POSIX 权限/符号链接的测试套件与 `deploy/test-install.sh` / `deploy/test-platform-systemd.sh`（交由主线 Ubuntu CI 验证）
  - 真实以太坊主网合约一键部署广播、真实浏览器硬件钱包插件（MetaMask / Rabby / Ledger / Safe App）主网实测

### 后续发现的逃逸缺陷

后续核实，接入未验证实际创建交易及当前九项护栏，冷钱包与 Safe 直接采用服务端返回的调用数据。修复、针对性回归及独立复核见[金库安全修复审查](2026-12-06-apyx-vault-security.md)。
