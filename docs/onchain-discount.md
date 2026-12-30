# Top 100 链上折价与「砸盘 vs 超发」归因监控（`#/onchain-discount`）

2026-12-31 新增，风险等级 **R2**，回滚版本 **`v0.430.8`**。工作台无对应页面，挂载于独立平台「链上」工作区（紧随「链上折价套利」之后），命令行入口默认启用，可在「设置 → 模块开关」经 `disabledModules`（键名 `onchainDiscount`）停用，停用前若飞书告警仍在开启态将被 fail-closed 拦截。

## 1. 定位与边界

- **纯只读公开采集**：不读取任何交易所 API 密钥、私钥或个人钱包凭据，不执行下单或链上广播；与依赖充值地址模拟的 [链上折价套利](chain-arb.md) 互补，专攻主网停链、跨链桥暂停、充值关闭期间（如 2026-12-30 Bittensor 被盗导致的以太坊 `wTAO` 极端折价）的实时发现与归因。
- **独立存储与无损回退**：数据保存在数据目录独立库 `onchain-discount.sqlite`（复用 `src/core/sqlite-base.ts` WAL 托管底座），不改动执行器主库。回退至 `v0.430.8` 时，若曾在模块开关关闭过本模块，须先重新开启或从 `config.json` 的 `disabledModules` 移除 `onchainDiscount`；残留的 `onchain-discount.sqlite` 会被旧版本静默忽略，无需迁移。
- **范围外**：本版不接入实盘自动下单对冲、不改动 `global-risk.ts` 总览驾驶舱和 `daily-report` 日报汇总。

## 2. 标的覆盖与公允锚价口径

1. **内置精选注册表（`src/onchain-discount/registry.ts`）**：显式核对链、合约地址、精度（`decimals`）与锚定现货币，覆盖高频包装币、跨链桥币与 LST：
   - 跨链/包装：`wTAO`（Ethereum `0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44`，精度 `9`，锚定 `TAO`）、`WBTC`（ETH / ARB）、`cbBTC`（ETH / Base）、`tBTC`、`BTCB`（BSC）、`ETH (BSC)`、`wSOL (Wormhole)`；
   - 质押币 LST：`stETH`（Rebase 1:1）、`wstETH`（`stEthPerToken()`）、`rETH`（`getExchangeRate()`）、`cbETH`（`exchangeRate()`）、`weETH`（`getRate()`）、`wBETH`（`exchangeRate()`）、`sfrxETH`（`convertToAssets(1e18)`）、`sAVAX`（Avalanche `getPooledAvaxByShares(1e18)`）、`JitoSOL`（Solana SPL Stake Pool 原生二进制解码）、`mSOL` / `BNSOL`（Sanctum SOL 赎回率）；
   - 稳定币：`USDT`、`USDC`、`USDe`（默认主表隐藏，勾选「含稳定币」一键切入，锚价固定 `$1.00`）。
2. **Top 100 自动发现**：每 30 分钟拉取 CoinGecko Top 150 市值榜与各链合约目录，按精确 `coinId` 匹配自动纳入 Ethereum / Solana / Base / Arbitrum / BSC / Avalanche 主链上的 Top 100 原生代币，并跳过已由精选表管理的包装/质押币。非精选 EVM/Solana 标的在采样时从链上核实真实 `decimals`（不可读则 fail-closed）。支持页面手动新增最多 50 条自定义 EVM/Solana 监控标的（不含需白名单汇率合约规格的汇率型 LST）。
3. **现货与公允锚价**：
   - 并行读取 Binance / OKX / Gate / Bybit 公开现货全市场 ticker（过滤 24h 成交额 `< $100k` 僵尸盘），取多所中位数并自动剔除偏离中位数 `>5%` 的单所插针报价；
   - 汇率型 LST 公允价 = `现货基准价 × 链上权威兑换汇率`，**读不到有效汇率时严格 fail-closed，绝不回退 1:1 假锚价**；
   - 折价率口径：`discountPct = ((fairPriceUsd - onchainPriceUsd) / fairPriceUsd) * 100`（正值 = 链上折价，负值 = 链上溢价）。

## 3. 「砸盘 vs 超发」三层取证与 Fail-Closed 归因机

1. **常驻供给层（每 60 秒）**：EVM 各链经 Multicall3 单次批量读取区块号、区块时间、`totalSupply()`、非精选标的 `decimals()`、LST 汇率及可选 `paused()`（主 RPC 区块头过期时自动切备用 RPC，全部过期则清空汇率/块号 fail-closed）；Solana 经单次非批量 `getMultipleAccounts` 直接解码 82 字节 SPL Token/Token-2022 Mint 账户（总供给 + 精度）与 SPL Stake Pool 账户（兼容免费公共 RPC 无索引接口限制）。链上价格按链分批查询 DexScreener `tokens/v1/{chain}` 并对漏配或低流动性标的补跑 GeckoTerminal `tokens/multi?include=top_pools` 回退。原始总供给以 `BigInt` 整数字符串入库并在有界回看窗口（15m: `[15m,30m]`、1h: `[1h,2h]`、24h: `[24h,30h]`）内缩放计算增幅（L208），避免停机数日后误把旧快照当作急性跳变。
2. **按需 Mint 与二跳转出日志取证层**：仅当区块新鲜且折价 `>= 1.5%`（且 DEX 池深 `>= $10k`）或供给出现跳变（`15m >= 0.5%` / `1h >= 1.0%` / `24h >= 3.0%`）或人工触发单币复查时，对 EVM 目标从最新区块倒序分片执行 `eth_getLogs` 扫描近 1 小时 `Transfer(0x0 -> to, value)` 与 Burn 日志（单轮上限 8 个标的、每标的分片限 5 片并支持 RPC 限流动态折半，截断时优先覆盖最近突发增发区块），并对 Top 3 铸造接收地址自首次 Mint 块起按分片扫描二跳转出（排除 `to=0x0` 销毁），计算 `mintedSoldRatio`（精准捕获「跨链桥铸入 wTAO 立即转出砸 DEX」链路）。
3. **6 状态 Fail-Closed 归因（`src/onchain-discount/attribution.ts`）**：
   - `overmint`（疑似超发）：固定上限原生币 `1h >= 1.5%` / `24h >= 2%`，或一般代币 `1h >= 5%`（可配）/ `24h >= 10%` / 极端跳变 `>= 20%`；冷启动时即便无历史 SQLite 基线，若 `eth_getLogs` 已抓到巨额 Mint 也可即刻预警；
   - `mint_and_dump`（增发+砸盘）：折价 `>= 1.5%` + 供给/Mint 显著增加（`1h >= 1%` 或 `24h >= 3%` 或 `mintUsd / 池深 >= 25%`）+ DEX 卖压或新铸造地址迅速转出（`mintedSoldRatio >= 30%`）；
   - `rate_anomaly`（LST 汇率/合约异常）：LST 链上汇率 24h 回撤 `> 0.3%` 或合约 `paused() === true`；
   - `dump`（纯砸盘折价）：**必须全部满足硬门禁**——折价 `>= 1.5%` + CEX 现货可靠（非仅 CoinGecko 兜底）+ 新鲜总供给且存在 `>=1h` 历史基线且 `1h < 0.5%` / `24h < 1.5%` + EVM Mint 日志扫描完整无截断且 `mintUsd / 池深 < 10%` + DEX 确有放量卖压；
   - `inconclusive`（折价·待核实）：存在任一证据缺口（冷启动无基线、RPC 超时/过期、日志截断、仅 CG 兜底、LST 汇率不可读或流动性不足）时，**禁止误判为纯砸盘**，明列 `missingEvidence`；
   - `normal`（正常锚定）。

## 4. 飞书告警、HTTP 权限与页面入口

- **飞书告警**：默认关闭（`enabled: false`），复用 `monitorRobot` 出站通道与 `src/core/alert-hysteresis.ts` 迟滞防抖（触发线/恢复线分离、连续 2 帧新鲜样本才确认恢复、断源缺数 `stale_ignored` 绝不误恢复，L228）；活跃期间若归因升级（如 `dump` → `mint_and_dump` / `overmint`），**自动突破冷却期立即发送红卡**。告警分类在「飞书告警」页归入独立分组 `onchain-discount`（`onchain-discount-fault` 高危、`onchain-discount-progress` 恢复）。
- **HTTP 接口与只读令牌**：
  - `GET /api/onchain-discount/state`、`GET /api/onchain-discount/detail?id=&range=`：会话与 `public` 只读令牌均可访问（只读令牌走白名单短地址投影，0 别名表污染，0 外网请求）；
  - `GET /api/onchain-discount/alerts` 与 6 条 `POST` 写路由（`/refresh`、`/sampling`、`/targets/{save,delete}`、`/alerts/{config,test}`）：仅限已登录会话（只读令牌返回 403），已全量登记于 `src/security/write-route-policy.ts`。
- **页面**：`#/onchain-discount`（单币深链 `#/onchain-discount/<id>`），含 5 源健康条、KPI 卡片、筛选与偏好记忆（`tp.filters.onchainDiscount.v1`）、Top 100 折价与归因主表、单币详情面板（折价率 + `totalSupply` 阶梯双联 `SvgPlot`、近期 Mint 与二跳转出表、多所现货与 DEX 池明细）、自定义标的表单与飞书告警面板。零内联样式，支持 1280 桌面与 390 移动双视口。
