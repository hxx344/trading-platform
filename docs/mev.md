# MEV 套利模块（以太坊主网 PBS 原子套利与同块反跑）

**状态：以太坊主网 V2（一期 + 二期 + 远端节点拆分，R3）实施完成，回滚基线 `v0.208.0`。** 此前 Base 主网 V1（v0.84.0 / v0.86.0 / v0.116.0）从未实盘部署执行合约；2026-12-08 切换为 **以太坊主网（chainId 1）**，目标部署形态为「**MEV 具体执行服务（`mev-worker`）独立运行在未来以太坊节点机（Reth minimal + Lighthouse）上，主平台 `trading-platform` 只做观察、告警汇聚与策略调度**」（同时兼容单机本地托管模式）。

## 1 范围与影响面（R3）

按 [code-review.md](code-review.md) 第 2 节定为 **R3**：升级链上执行合约（新增 `block.coinbase` 条件贿赂、Uniswap v4、Curve、Balancer v2、Morpho Blue / Balancer v2 零费闪电贷）、替换链下主网执行引擎（多 Builder 私有 Bundle、MEV-Share / Mempool 同块反跑、长尾池自动发现）、新增跨机控制协议与独立 `mev-worker` 服务及 systemd 安装脚本。

### 1.1 用户可见行为

- 导航「链上」工作区「MEV 套利」页（`#/mev`）全面切换至 **以太坊主网（chainId 1，Etherscan 链接）**。
- 支持两种部署形态，共用同一套页面视图与 6 个页签（概览 / 机会 / 交易 / 池子与代币 / 设置 / 部署指南）：
  1. **远端节点 Worker 模式（目标形态）**：主平台 `config.json` 配置 `mev: { mode: "remote", url, workerId? }`，`secrets.json` 仅存 `mev: { controlToken }`，**主平台不持任何热钱包私钥**；页面展示远端节点连接状态、协议版本、WS/IPC 订阅状态、Builder 健康度、净利/贿赂/Gas 分项，并负责风控/Builder/策略开关/白名单下发与启停调度。私钥录入/移除接口在远端模式返回 `409 remote_managed`。
  2. **本机托管模式（兼容单机/开发预览）**：沿用本机 `mev-wallet.json` 或 `--set-mev`，底层同步升级为以太坊主网 V2。
- **一期能力**：移除 OP Stack L1 数据费与 Base 硬编码，适配主网 12 秒出块；执行合约支持 `block.coinbase` 条件贿赂（严格仅从本次 WETH 利润支付，失败零成本回滚）；多 Builder 并发私有 Bundle 扇出（默认覆盖 Titan、beaverbuild、Flashbots Relay、rsync、BuilderNet，设置页可选启用 Quasar、Eureka、Builder+），私有模式下全部失败绝不滑落公开内存池；支持 WS/IPC `newHeads` + `logs` 增量更新与多协议池型（Uni v2/v3/v4、Sushi v2/v3、Pancake v2/v3、Curve StableSwap-NG/Crypto-NG/经典白名单、Balancer v2）及 Morpho Blue / Balancer v2 零费率外部闪电贷。
- **二期能力**：接入 Flashbots MEV-Share SSE 事件流 + `mev_sendBundle` 同块反跑；接入本地节点（Reth/Geth IPC/WS）`newPendingTransactions` + `eth_callBundle` / `eth_callMany` / `eth_simulateV1` 同块反跑（硬约束：反跑 Bundle 长度恒为 2 且目标交易恒在索引 0，绝不抢跑/夹击）；接入长尾池自动发现（默认关闭，发现新池前经 `eth_call` 买卖回环防蜜罐检测）。

### 1.2 代码位置与共享边界

| 位置 | 内容 |
| --- | --- |
| `src/eth/` | 以太坊主网共享基础设施（从 `src/apyx/` 下沉复用）：`http-pool.ts`（60s Keep-Alive）、`endpoints.ts`（URL/IPC 校验与 Builder 列表）、`builder-client.ts`（多 Builder `eth_sendBundle`/`eth_cancelBundle`/`eth_sendPrivateTransaction` + L213/L220 收敛）、`mev-share.ts`（动态监听池 SSE + `mev_sendBundle`）、`node-stream.ts`（Reth Unix IPC / WS 订阅 + IPC `RpcClient`） |
| `contracts/MevExecutor.sol` | 以太坊主网 V2 执行合约（Solidity 0.8.30，Cancun EVM）。编译产物入库为 `src/mev/executor-artifact.ts`，`test/mev-contract.test.ts` 核对源码与产物字节一致 |
| `src/mev/` | 主网 MEV 核心引擎：`chain.ts`（主网工厂/协议/代币地址）、`codec.ts`、`rpc.ts`、`pools.ts`、`cycles.ts`、`simulate.ts`（含 `eth_callBundle`/`eth_callMany`/`eth_simulateV1`）、`risk.ts`（绝对利润动态贿赂与风控）、`sender.ts`（多 Builder 私有发单与 L213/L220 规范链结清）、`backrun.ts`（MEV-Share 反跑）、`mempool.ts`（本地 Mempool 2-tx 反跑）、`discovery.ts`（长尾池防蜜罐发现）、`store.ts`、`engine.ts`、`setup.ts`、`views.ts`、`fake-chain.ts` |
| `src/mev-worker/` | 可独立运行在未来 Reth+Lighthouse 节点机的常驻进程：`protocol.ts`、`auth.ts`（HMAC-SHA256 + ±60s 时间窗 + 120s Nonce 防重放）、`config.ts`（`LoadCredential` 凭据读取，遵守 L211）、`server.ts`（HTTP 控制接口 + L204 原请求号回执权威）、`main.ts`（独立入口） |
| `src/service/mev-remote.ts`、`mev.ts`、`mev-config.ts`、`mev-setup.ts` | 主平台观察与策略调度面：支持 `remote`（转发鉴权请求、聚合健康与告警、处理 `MevWorkerOutcomeUnknown` 保留原 `requestId`）与 `local` 两种形态 |
| `web/src/mev/` | 前端六页签（主网 Etherscan、远端节点状态条、Builder 通道健康、贿赂/净利/Gas 指标、PBS/Backrun/长尾发现设置，以及内置交互式节点与 Worker 部署指南 `#/mev/deploy`） |
| `deploy/install-mev-worker.sh`、`deploy/trading-platform-mev-worker.service` | 面向未来 Reth+Lighthouse Linux 节点机的增量幂等一键安装脚本与 systemd 沙箱单元 |

不碰：ASTER 划转/ADL/接针、原油/海力士/金油、原生跨所、期权、Ondo、DEX 价差、资金费组合、资产账本、行情监控、快讯；`src/apyx/` 仅薄复用 `src/eth/` 保持零行为变更。

### 1.3 资金与凭据边界

- **热钱包（operator）**：在远端 Worker 模式下，私钥仅存于未来节点机 `/etc/mev-worker/secrets.json`（`root:root 0600`），通过 systemd `LoadCredential` 注入进程内存（遵守 L211，绝不经环境变量或命令行），**永不进入主平台磁盘、内存或接口响应**。热钱包只放 Gas，无合约提币权限。
- **Flashbots Builder 身份密钥**：Worker 自动生成独立零余额私钥（`mev-builder-id.json`，权限 `0600`）仅用于签发 `X-Flashbots-Signature`，绝不复用热钱包私钥。
- **所有者（owner）**：用户冷钱包地址，部署时写入合约不可变量，利润同笔交易直接转给 owner，合约不留余额。
- **控制面鉴权**：主平台 → Worker 仅允许 `https://` 或私网/Tailscale（`127.0.0.1`、`10/8`、`192.168/16`、`100.64/10`）`http://`；每次请求携带 `X-Mev-Protocol`、`X-Mev-Timestamp`、`X-Mev-Nonce`、`X-Mev-Signature`（HMAC-SHA256 + `timingSafeEqual`）。
- **合约硬不变量**：
  - `execute` 仅 `operator` 可调；超 `deadlineBlock` 回滚；非零 `bribeWei` / `bribeBps` 仅允许 `startToken == WETH`，且严格要求 `profit >= bribe + minProfit`，贿赂只来自本次套利利润的 WETH 解包，不留 ETH/ERC-20 余额。
  - 所有池子须经登记工厂校验（Uni v2/v3/Curve NG）或 Singleton 校验（Uni v4 `PoolManager` 且强制 `hooks == address(0)`、Balancer v2 `Vault.getPool`）或 `owner` 显式登记的 `approvedPool` 白名单；所有回调仅接受 `_expected` 锁定的当前交互合约；USDT 等非标准 ERC-20 使用先归零再精确授权的 `_safeApprove` 与低级 `_send`。
- **反夹击硬约束**：禁止任何抢跑或夹击。MEV-Share 与本地 Mempool 反跑构造的 Bundle 长度恒为 2，目标交易恒在索引 0，我方套利交易恒在索引 1 且不允许回滚。

### 1.4 失败时会怎样与怎么回滚

- **Bundle 竞争失败 / 状态变化**：私有 Bundle 被 Builder 丢弃，不消耗 Gas，不计入连续回滚熔断；任一 Builder 返回超时/5xx 等不确定结果时严格保留 `unknown`，按原哈希与主网规范链/finalized 祖先收敛（L213/L220），绝不静默滑落到公开内存池。
- **主平台断联**：远端 Worker 独立执行全部本地硬风控（日 Gas 预算、热钱包余额下限、连续回滚熔断、节点失联/滞后、定期合约复核）。默认 `maxControlDisconnectSec = 0`（自主续航，主平台重启升级不打断 Worker），设置页可选配 60–3600 秒失联死手开关自动降回观察模式。
- **回滚版本**：**`v0.208.0`**。回滚步骤：在页面停止实盘并等待在途单结清 → 主平台执行 `sudo bash install.sh --unset-mev`（清除旧版不认识的主网/远端字段；若曾启用过页面热钱包 `mev-wallet.json`，同步在设置页签移除）→ `sudo bash install.sh --version v0.208.0`；远端节点机执行 `sudo bash install-mev-worker.sh --uninstall`（保留配置与账本）。若已部署主网执行合约需停用，由冷钱包 `owner` 调用 `setOperator(address(0))`。

### 1.5 本次不做（单独登记）

- 实际租用独服并搭建 Reth + Lighthouse 节点本身（仅交付运行在该节点机上的 `mev-worker` 程序、IPC/WS/模拟接入能力与一键安装脚本）。
- Balancer v3 池型（待主网流动性和池接口实证后再扩）、Uniswap v4 非零自定义 Hook 池、借贷清算策略、跨链套利与 CEX-DEX 套利。
- 套利利润自动并入资产账本、只读 MCP 扩展新 MEV 写入接口。

## 2 以太坊主网合约地址（核心注册表）

以下以太坊主网（chainId 1）核心地址已从官方部署文档核对，入库前须在真实主网 RPC 上用 `node scripts/mev-fork-check.ts --rpc <mainnet-rpc>` 只读复验：

| 类别 | 名称 | 主网地址 |
| --- | --- | --- |
| 核心资产 | WETH | `0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2` |
| 核心资产 | USDC | `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` |
| 核心资产 | USDT | `0xdac17f958d2ee523a2206206994597c13d831ec7` |
| 基础设施 | Multicall3 | `0xca11bde05977b3631167028862be2a173976ca11` |
| 基础设施 | EIP-2935 历史区块哈希合约 | `0x0000f90827f1c53a10cb7a02335b175320002935` |
| 零费闪贷 | Morpho Blue | `0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb` |
| 零费闪贷 / DEX | Balancer v2 Vault | `0xba12222222228d8ba445958a75a0704d566bf2c8` |
| DEX 工厂 | Uniswap v2 Factory（30 bps） | `0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f` |
| DEX 工厂 | SushiSwap v2 Factory（30 bps） | `0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac` |
| DEX 工厂 | PancakeSwap v2 Factory（25 bps） | `0x1097053fd2ea711dad45caccc45eff7548fcb362` |
| DEX 工厂 | Uniswap v3 Factory（100/500/3000/10000） | `0x1f98431c8ad98523631ae4a59f267346ea31f984` |
| DEX 工厂 | SushiSwap v3 Factory（100/500/3000/10000） | `0xbaceb8ec6b9355dfc0269c18bac9d6e2bdc29c4f` |
| DEX 工厂 | PancakeSwap v3 Factory（100/500/2500/10000） | `0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865` |
| DEX Singleton | Uniswap v4 PoolManager | `0x000000000004444c5dc75cb358380d2e3de08a90` |
| DEX 视图 | Uniswap v4 StateView | `0x7ffe42c4a5deea5b0fec41c94c136cf115597227` |
| DEX 工厂 | Curve StableSwap-NG Factory | `0x6a8cbed756804b16e05e741edabd5cb544ae21bf` |
| DEX 工厂 | Curve TwoCrypto-NG Factory | `0x98ee851a00abee0d95d08cf4ca2bdce32aeaaf7f` |
| DEX 工厂 | Curve TriCrypto-NG Factory | `0x0c0e5f2ff0ff18a3be9b835635039256dc4b4963` |

## 3 远端节点与独立 Worker 部署指南（面向 Reth + Lighthouse 独服）

> 页面内置同款交互式指南（支持填入节点 IP / 端口 / `owner` / IPC 路径后实时生成并一键复制命令，绝不收集私钥或控制令牌）：运行态见 **MEV 套利 → 部署指南（`#/mev/deploy`）**，未启用或远端等待连通态直接内嵌在 `#/mev` 页面内。

### 3.1 硬件、节点软件与网络基线

- **双平面分工**：未来以太坊节点机独立运行 `trading-platform-mev-worker`（本地保管热钱包私钥、走 `reth.ipc` 模拟、多 Builder 私有发单与二期反跑）；主平台只存控制令牌，负责观察、飞书告警与参数调度，**主平台零私钥**。
- **节点软件**：执行层 **Reth 2.5+ `--minimal` 模式**（约 500–700GB，支持 `eth_callBundle`/`eth_callMany`/`eth_simulateV1` 与 `txpool`），共识层 **Lighthouse**（Checkpoint 快速同步）。同步完成前也可先填外部专用 HTTPS 主网 RPC 过渡。
- **服务器基线**：独立 NVMe ≥ 1TB、32GB+ 内存、4C+ AMD CPU（如 Hetzner AX41 / OVH RISE-S）；地域优先法兰克福、赫尔辛基或美东就近 Titan / Beaver / Flashbots 等主流 Builder。
- **私网互联**：节点机与主平台加入同一 Tailscale 私网，Worker 仅监听 Tailscale IP（如 `100.x.y.z:4735`），禁止对公网暴露控制端口。

### 3.2 五步部署流程

1. **准备两把钱包与私网**：新建专用热钱包（仅转入 `0.05–0.2 ETH` 主网 Gas，不存其他资产），另备冷钱包地址作不可变 `owner` 接收套利净利；确认主平台与节点机 Tailscale 互通。
2. **节点机准备 Reth（minimal）+ Lighthouse**（暂用外部专用 HTTPS RPC 可跳过本步）：

```bash
# 1) 生成执行层与共识层共享 JWT（仅首次）
sudo install -d -m 750 /var/lib/reth /var/lib/lighthouse
openssl rand -hex 32 | sudo tee /var/lib/reth/jwt.hex >/dev/null
sudo chmod 640 /var/lib/reth/jwt.hex

# 2) 执行层：Reth 2.5+ minimal 模式（开放 IPC + debug/txpool）
reth node --chain mainnet --minimal \
  --datadir /var/lib/reth \
  --authrpc.addr 127.0.0.1 --authrpc.port 8551 --authrpc.jwtsecret /var/lib/reth/jwt.hex \
  --ipcpath /var/lib/reth/reth.ipc \
  --http --http.addr 127.0.0.1 --http.port 8545 --http.api eth,net,web3,debug,txpool \
  --ws --ws.addr 127.0.0.1 --ws.port 8546 --ws.api eth,net,web3,debug,txpool

# 3) 共识层：Lighthouse Checkpoint 快速同步
lighthouse bn --network mainnet \
  --datadir /var/lib/lighthouse \
  --execution-endpoint http://127.0.0.1:8551 \
  --execution-jwt /var/lib/reth/jwt.hex \
  --checkpoint-sync-url https://mainnet.checkpoint.sigp.io
```

3. **节点机一键安装并启动 `trading-platform-mev-worker`**：

```bash
b=$(curl -qfsSL --proto '=https' --max-time 60 https://github.com/hxx344/trading-platform/releases/download/v0.383.0/bootstrap.sh) && [ "$(printf '%s\n' "$b" | sha256sum)" = '7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac  -' ] && bash -c "$b" -- install-mev-worker.sh \
  --listen 100.x.y.z:4735 \
  --owner 0x<冷钱包收款地址> \
  --worker-id eth-node-01 \
  --ipc-path /var/lib/reth/reth.ipc \
  --reth-group reth \
  --rpc-url http://127.0.0.1:8545 \
  --ws-url ws://127.0.0.1:8546
```

- 终端会交互提示输入热钱包私钥（不回显）与控制令牌（留空自动生成 64 位随机令牌并仅显示一次），写入 `root:root 0600` 的 `/etc/mev-worker/secrets.json` 并由 systemd `LoadCredential` 注入内存；自动化场景可加 `--key-stdin` 从标准输入传两行（私钥、令牌或空行）。
- 首次未部署 V2 执行合约时**省略 `--executor`**，待接入主平台后直接在页面点击「部署执行合约」（由节点机本地签名广播）；已有合约可传 `--executor 0x...`。若暂用外部 RPC 过渡，去掉 `--ipc-path` / `--reth-group` 并将 `--rpc-url` 改为专用 `https://` 地址即可。

4. **主平台绑定远端节点（主平台零私钥）**：

```bash
b=$(curl -qfsSL --proto '=https' --max-time 60 https://github.com/hxx344/trading-platform/releases/download/v0.383.0/bootstrap.sh) && [ "$(printf '%s\n' "$b" | sha256sum)" = '7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac  -' ] && bash -c "$b" -- install.sh --set-mev-remote \
  --mev-worker-url http://100.x.y.z:4735 \
  --mev-worker-id eth-node-01
```

- 终端交互粘贴第 3 步生成的控制令牌（不回显；自动化可用 `--mev-token-stdin`）。公网域名须使用 `https://`，仅本机/私网/Tailscale 允许 `http://`。

5. **在「MEV 套利」页部署合约、核对观察模式并开启实盘**：
   - 刷新 `#/mev` 确认顶栏为「远端 · 在线」；未预设 `--executor` 时确认热钱包已到账 Gas 后点「部署执行合约」。
   - 自动进入观察模式后，在「概览」核对合约 5 项不可变量通过、主网区块无滞后、热钱包余额与 PBS Builder 健康度；按需在「设置」开启 MEV-Share / Mempool 反跑与长尾发现，确认无误后再点击「开始实盘」。

### 3.3 日常运维、升级、排障与卸载

#### 独立 Worker 安装失败恢复（#277，R3）

- `deploy/install-mev-worker.sh` 切换前单独记录 systemd 运行状态和启用方式。无法确认原状态时停止切换。升级失败时恢复原单元、配置、密钥和 `current`，按原先的持久启用、临时启用或禁用状态恢复启动策略，只有原先运行的服务才重新启动。
- 首次安装失败时先核实候选已停止且禁用，删除新单元并重载后再次核对单元已不存在。退出清理时显式返回核对结果，区分安装失败和回滚失败。恢复未完成时安装仍失败，保留私有备份并提示人工核对。`deploy/test-install.sh` 第 8 部分用离线替身分别在重启和健康检查处注入失败，核对六种原状态与首次安装。
- 成功安装仍启用并重启服务，不改变热钱包、链上执行、远端控制协议与卸载行为。回退至 `v0.381.0` 无需迁移数据。回退前先停实盘并核清在途交易，使用旧安装器时另行核对开机启动策略。

```bash
# 1) 节点机增量幂等升级（代码/配置未变化时自动跳过不重启，失败自动原子回滚）
b=$(curl -qfsSL --proto '=https' --max-time 60 https://github.com/hxx344/trading-platform/releases/download/v0.383.0/bootstrap.sh) && [ "$(printf '%s\n' "$b" | sha256sum)" = '7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac  -' ] && bash -c "$b" -- install-mev-worker.sh

# 2) 仅轮换控制令牌（不动节点机热钱包私钥），再在主平台重跑 --set-mev-remote 粘贴新令牌
NEW_TOKEN=$(openssl rand -hex 32)
printf '%s\n' "$NEW_TOKEN" | sudo bash install-mev-worker.sh --control-token-stdin

# 3) 服务状态、最近日志、健康探活与主网 18 合约只读核验
sudo systemctl status trading-platform-mev-worker
sudo journalctl -u trading-platform-mev-worker -n 60 --no-pager
curl --noproxy '*' -fsS http://100.x.y.z:4735/healthz
node /opt/mev-worker/current/scripts/mev-fork-check.ts --rpc http://127.0.0.1:8545

# 4) 解绑与卸载（保留配置与账本；需彻底停用合约由冷钱包 owner 链上调用 setOperator(address(0))）
sudo bash install.sh --unset-mev          # 主平台执行
sudo bash install-mev-worker.sh --uninstall # 节点机执行
```

## 4 验证与待实测

- 离线单测覆盖：合约 EVM（Cancun，含 coinbase 贿赂、Uni v2/v3/v4、Curve、Balancer v2、Morpho/Balancer 闪贷、USDT 授权、恶意回调）、`src/eth/`、一期主网引擎/风控/多 Builder 发单与 L213/L220 结清、二期 MEV-Share/Mempool 反跑（含反夹击顺序不变量）与长尾防蜜罐发现、双平面远端 HMAC 鉴权/防重放/断联容错与 L204 原号回执、前端表单与双视口浏览器验收。
- Linux CI 覆盖：`deploy/package.sh`、`.mev-worker-sha256`、`deploy/test-install.sh`（第 8 部分：`--set-mev-remote` 与 `install-mev-worker.sh` 幂等安装/卸载/凭据脱敏）。
- **待主网与未来节点机实测后回填**：
  - 真实主网 RPC 上运行 `node scripts/mev-fork-check.ts --rpc <mainnet-rpc>` 的全协议只读核对结果；
  - Reth minimal + Lighthouse 节点就绪后的 `reth.ipc`、`eth_callBundle`/`eth_callMany`/`eth_simulateV1` 真实延迟、Quasar/Eureka/Builder+ 连通性、以及真实小额部署与 Bundle 上链命中率。

## 5 历史版本回滚记录（Base V1）

以下条目保留供系统更新只读回退预览（`src/service/rollback-rules.ts`）跨版本核对：

- **v0.84.0 / v0.86.0（Base V1 与页面启用 `mev-wallet.json`）**：回退到早于 v0.84.0 前先停实盘并执行 `sudo bash install.sh --unset-mev`；回退到早于 v0.86.0 前如用页面启用过热钱包，在设置页签移除 `mev-wallet.json`。
- **1.10 更多池子与代币（v0.116.0，R3）**：旧版代币白名单上限 24 个，回滚前先在页面把白名单减到 24 个以内并确认保留 USDC。
- **v0.196.2（链上审计与停止回执）**：回退前停实盘，等写锁释放，按原号核对停止回执；回退前先停实盘，回退后仍需人工重新确认启动。

## 远端快照与告警交接（2026-12-12，#162、#163，R3）

心跳换实例即撤销上个实例的快照，拒收与心跳实例不一致的引擎快照。仅有钱包或部署状态时可以继续准备，读取失败显示在准备页，不能据此启动实盘。

- 远程模式分开记录心跳与完整状态。只有本轮有效的完整状态能刷新业务数据，超过 15 秒标为陈旧。心跳成功但快照失败时显示降级原因，持续 30 秒单独告警，完整恢复才解除。失联、状态不可用和过期时禁止开始实盘，停止和核对入口保留。
- Worker 的状态读取只返回未确认告警。主平台按告警键通过原通知事务去重入队，再用现有签名协议提交实例号和已接收的告警 ID 到 `POST /worker/v1/alerts/ack`。这只确认主平台入队，不表示飞书已送达。网络或入队失败后可再次读取。Worker 只在本次进程内保存最近 64 条待交接及 256 个近期键，溢出有日志与累计告警，重启前需核对未确认项。
- 范围为 `src/mev-worker/{server,protocol}.ts`、`src/service/mev-remote.ts`、`test/mev-worker-remote.test.ts`。沿用 v1 鉴权、签名、写回执和交易风控，不改私钥、交易账本或链上逻辑。旧节点仍按旧协议一次性返回告警，建议先升级主平台再升级节点。
- 回退至 v0.269.2 前先停实盘并核清在途交易、告警和两端配置。主平台和 Worker 配套回退，旧版无法确认新告警。

## 区块时效（2026-12-16，R3）

- `lastOkAt` 记录 RPC 通信状态。`lagging` 在每次读取状态、启动核对结束及交易决策时按当前时间判定。区块时间必须有效且距当前 0 至 24 秒。未来时间、过期区块、节点高度回退、账户尚未核对或账户快照与块头高度不一致时，拒绝新启动与新交易。重复应答保留原块时间，追平后须重新核对账户。同高度换哈希时清除旧分叉的池状态。
- 区块时间还必须不晚于该块首次应答时间。引擎在进程内按当前最高高度和哈希记住首次观测，同高度切换分叉、回退再追平都不续期。同哈希的时间戳矛盾时拒绝交易。每个高度最多保留 16 个哈希，超限后该高度只核对旧单，直到更高块到来才重建记录。
- 常规套利的 8 秒报价窗口仍从轮询开始计算。常规套利、MEV-Share 和本地 Mempool 反跑在签名前均重查区块高度、哈希与时效，本地反跑在已签名 Bundle 的异步模拟后再次核对。已提交的 Bundle 仍沿用原投递窗口。
- 区块滞后期间保留原实盘会话和在途账本，迟到的新块与同高度重组仍核对回执。RPC 持续失联的 60 秒停机规则不变。回退至 **v0.287.0** 前停实盘、核清在途交易，主平台与 Worker 配套回退，无配置或账本迁移。
- 涉及 `src/mev/{engine,risk,backrun,mempool}.ts`，本地与 Worker 共用执行引擎。`test/mev-engine.test.ts` 与 `test/mev-backrun.test.ts` 用替身节点覆盖停块、回退、重组、异步过期与旧单结清。不改链上合约、广播结果归类、部署与控制协议。真实节点延迟仍待实测。

## 结清状态守卫、非归档占号恢复、目录/发现收敛与页面写门禁（2026-12-19，R3）

- **用户可见行为**：
  - 慢 Builder/RPC 回调晚于链上结清或观察回执返回时不再把已结清记录改回 `sent`/`unknown`，也不再把已有区块回执的行误标 `expired`。
  - 非归档节点在同 nonce 积压多笔过期私有 Bundle 时，慢轮询轮转探测历史 `deferredExpired` 哈希并自 `finalized.number` 向下指数回退查占号，不再因盲查 `low=0` 遇 `missing trie node` 而长期锁死发单。
  - Curve NG 粉尘/暂停池在 `balances` 已读通但 `get_dy` 返回 `0n` 或单池回滚时按不可报价空池跳过，不再中止整轮 `refreshDirectory()`；长尾池发现异步回调在入池前重核发现开关与白名单代次，已关停或移出白名单的代币不再写回 `tokens` 表。
  - 无 `requestId` 停止实盘仍校验并透传 `liveSession`（过期会话返回 `409 stale`、不误停新实盘）；远端 Worker 写接口携带 `requestId` 时强制要求非空 `x-mev-trade-subject`（缺失返回 `400 invalid_request`）。
  - 页面离线与拉取失败统一纳入 `refreshFailed` 阻断全部非停机写入口并在启动确认后重核（停止实盘入口始终保留）；启动确认改为全字段快照比对；今日利润全缺价显示 `—`、部分缺价显式标注 `（部分）` 与缺价资产。
- **影响面与改动文件**：`src/mev/{store,sender,backrun,pools,discovery,engine}.ts`、`src/service/mev.ts`、`src/mev-worker/server.ts`、`web/src/mev/{mev-form.ts,MevPage.tsx,MevSetup.tsx}` 及对应测试 `test/mev-{engine,backrun,setup,worker-remote}.test.ts`、`web/test/mev-form.test.mjs`。
- **失败路径与回滚版本**：沿用既有 SQLite 表结构、私钥隔离与控制协议，无配置或库迁移；`get_dy` `success=true` 但解码畸形仍计 `unread` 触发刷新重试；状态窗外历史占号无法证实则继续保留预留待核。回滚基线为 **v0.326.1**（回滚前先停实盘并核清在途交易，主平台与 Worker 配套回退）。
- **范围外**：不修改链上合约、`src/security/step-up.ts` 与其他业务模块。

## MEV-Share 拒收熔断、反跑模拟块号锁定、节点流假在线防护与暂存停止回执查询（R3，回滚版本 `v0.392.1`）

- **用户可见行为**：
  - **MEV-Share 确定性拒收与连续拒收熔断闭合**：`submitMevShareBackrunBundle` 对 Relay 返回的 `-32000` `"simulation failed: execution reverted"` / `"bundle reverted"` / `"Target block is in the past"` / `"invalid bundle"` 等应用层确定性拒绝复用 `isDeterministicBuilderRpcReject` 归类为 `'rejected'`，经 `backrun.ts` 透传 `rejected: true` 正常计入 `SEND_REJECT_LIMIT = 3` 连续拒收熔断与 `builder_summary_json`；`"already known"` / `"nonce too low"` 等不确定措辞继续保持 `'unknown'`。
  - **MEV-Share 反跑模拟锁定 `head.number`**：`backrun.ts` 构造模拟目标时将 `block` 由 `'latest'` 锁定为 `toQuantity(head.number)`，避免模拟期间节点推进至 `N + 1` 时混用新块状态与旧块 `baseFee` / `targetBlock`。
  - **节点流 `onConnected` 订阅发送失败防假在线**：`src/eth/node-stream.ts` 在 `onConnected` 每次调用 `sendJson` 发送订阅后立即校验 `if (!ok || activeHandle !== handle) return;`，防止底层连接并发关闭或 `send` 同步抛错触发 `handleLoss` 降级 `http_fallback` 后又被尾部 `setState('connected', null)` 覆盖为假在线并抹除 `lastError`。
  - **写锁繁忙期间 `live-stop` 原号查询回退读暂存回执**：`mevStopReceipts` 暴露只读 `pendingStatus(requestId, subject)`，当 `mev.sqlite` 写锁繁忙导致停止实盘回执暂存、客户端随即查询 `tradeRequestStatus('live-stop', requestId, subject)` 且主库返回 `unknown`（或暂不可读）时，按同一 `subject` 归属回退返回暂存的 `accepted` 回执。
  - **SQLite WAL 日志尺寸上限**：`mev.sqlite` 打开连接时设置 `PRAGMA journal_size_limit = 67108864`（64 MiB）。
- **影响面与待改文件**：`src/eth/{mev-share,node-stream}.ts`、`src/mev/{backrun,store}.ts`（`src/mev/store.ts` 仅补 `PRAGMA journal_size_limit = 67108864`）、`src/service/{mev,mev-stop-receipts}.ts` 及测试 `test/chain-quant-audit-fixes.test.ts`、`test/mev-{backrun,stop-receipts}.test.ts`、文档 `docs/mev.md`。
- **失败路径与回滚版本**：不确定 Relay 错误保持 `'unknown'` 继续按原哈希核对；订阅发送失败保持 `http_fallback` 并按退避重连；异 `subject` 查询暂存停止回执仍返回 `unknown`，补记库锁冲突时 fail-closed 返回 `unavailable`。零库表 schema 与配置契约改动，回滚基线为 **`v0.392.1`**（同时无损兼容 `v0.391.2`；回滚前先停实盘并核清在途交易，主平台与 Worker 配套回退）。
- **范围外**：不修改 `contracts/MevExecutor.sol`、远端 HMAC 协议、前端 `web/src/mev/**` 或 `scripts/test.ts`。

## 过期哈希的独立轮询（R3，回滚 v0.438.3）

- 非归档节点即使不能按哈希获取交易线索，仍逐批核完整个同 nonce 队列的回执。src/mev/sender.ts 分开维护回执和占号查询进度，test/mev-engine.test.ts 覆盖多种队列长度、节点缺失及恢复。
- 缺规范链、最终性或费用证据时保留原哈希和费用预留，停止新增后可在交易记录核查并恢复节点取证。不得因查无、过期或重启再广播。沿用原交易日、重组和费用处理，不改签名、策略和上链参数。回退前停实盘核清在途，主平台和 Worker 配套回退。
- 人工交接覆盖 `src/mev/{engine,views,http}.ts`、交易页及替身。交易页从未结账本单独列出原号，不受最近 60 笔限制。登录后在观察模式选择目标，导出带审计编号的待核记录，供节点维护人员按钱包、nonce、候选哈希、区块和回执逐项核查。仅提取已有证据，不调用签名或广播，不切换模式，不改账、不释放费用。目标或账户变化时拒绝，远端无证据、快照过期均不得宣称安全。主平台和 Worker 同步升级后可查看完整交接信息，不增加远端控制命令。
- 在「MEV 套利 → 交易 → 待核交易交接」下载 JSON。文件名中的交接编号对应安全审计中的 `POST /api/mev/transactions/<UUID>/review`。同号候选仅取本页快照，超过 512 笔每分钟轮换一页，并标出数量和范围。记录只表示待核。恢复历史节点读取后，保持观察模式等待原号自动核清。
