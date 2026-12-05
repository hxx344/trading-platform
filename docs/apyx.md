# Apyx 监控（`apyx`）

独立只读监控以太坊主网 Apyx 2.0 协议的 **`apxUSD`**、**`apyUSD`**（ERC-4626 生息金库）、**Curve 双核心池深度与滑点**、**Morpho Blue 借贷池与 0% 费率闪电贷上限**、**Chainlink 官方封顶抵押净值（Capped CR）** 及 **STRC 永续合约对照**，实时计算脱锚/折溢价比率并记录独立历史曲线。

## 1 范围、定级与回滚

- **风险定级**：**R2（中风险）**——只读公开链上与行情采集、独立只读 SQLite 历史库、新增只读页面与接口，不涉及下单/平仓/划转/私钥/凭据、不触碰 `config.json`、`executor-live.sqlite`、`market` IPC、`import-helper` 或 `install.sh` / systemd 单元。
- **用户可见变化**：
  - 侧栏「链上」工作区新增独立页面「Apyx 监控」（`#/apyx`，位于「链上折价套利」之后）；
  - 服务端新增 `GET /api/apyx`、`GET /api/apyx/history`（纳入只读令牌 `public` 范围与 204 增量缓存）和 `POST /api/apyx/refresh`（须登录会话与 `x-pa-executor: 1`）；
  - 在数据目录按需生成独立只读缓存库 `apyx.sqlite`（不触碰主库 `executor-live.sqlite`）。
- **默认开关与不进「从工作台导入」**：
  - 生产服务（`src/service/main.ts` CLI 入口）默认开启；测试/替身按 `StartOptions.apyx` 可选装配，未传时不启动外网轮询。
  - 本模块仅访问以太坊公开只读 RPC、Morpho 公开只读接口与交易所公开行情，不依赖工作台数据或任何账户密钥，因此**不进入「从工作台导入」面板**，也不向 `config.json` 写入新键。
- **对照页面**：工作台没有同功能页面；按 [frontend.md](frontend.md)《页面开发规则》第 2 条复用 `.aster-desk` / `.aster-module` 面板体系（`.panel`、`.section-head`、`.connection`、`.table-wrap`、`table.data`、`StateViews.tsx`、`use-live-resource.ts`、`svg-plot.tsx`），零内联样式与脚本（满足页面 CSP）。
- **回滚版本**：**`v0.181.0`**（`sudo bash install.sh --version v0.181.0`）。本模块未改动 `config.json`、主库与安装脚本；回退后数据目录内遗留的 `apyx.sqlite` 会被旧版本自动忽略，再次升级可继续沿用。
- **本次不做**：
  - 不做链上/交易所下单、CoW/1inch 限价单签名或 STRC 自动对冲执行；
  - 不接入飞书告警推送与设置页模块开关；
  - 不在本批新增 `tools/mcp/` 专用工具（只读令牌 `public` 白名单已先开放 `/api/apyx` 与 `/api/apyx/history`，后续可直接接入）。

## 2 主网合约与数据源口径

### 2.1 以太坊主网核心合约（单次 Multicall3 `aggregate3` 同区块原子读取）

| 标的 / 合约 | 主网地址 | 读取项与单位 |
| --- | --- | --- |
| `apxUSD` | `0x98A878b1Cd98131B271883B390f68D2c90674665` | `totalSupply()`（18 位小数）、`balanceOf(MorphoBlue)`（可闪贷余额） |
| `apyUSD`（ERC-4626） | `0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A` | `totalSupply()`、`totalAssets()`、`convertToAssets(1e18)`（金库净值汇率，单位 `apxUSD/apyUSD`）、`balanceOf(MorphoBlue)` |
| `USDC` | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | `balanceOf(MorphoBlue)`（6 位小数，0% 费率可闪贷上限） |
| `Apyx Capped Collateralization Ratio` | `0x2037a5Eb67aa9B2FBF50042B724D8c4dB80F23b4` | Chainlink AggregatorV3 `latestRoundData()` 与历史 `getRoundData(roundId)`（8 位小数，封顶 `1.0` 的官方总抵押净值 TCV） |
| `STRC / USD`（Chainlink） | `0xf4d2076277fff631EFC4385Ab36b1f7734218d23` | `latestRoundData()`（8 位小数，美股收盘/盘中预言机价） |
| Curve `apxUSD / USDC` | `0x6F63deEDc9870D6c16FC644C6654748352cdc87c` | `coins(0/1)` 校验、`balances(0/1)`、`get_dy(int128,int128,uint256)` 计算现价（1k 小单）及买（投 `10k / 100k / 500k USDC`）/卖（出 `10k / 100k / 500k apxUSD`）含滑点均价（大额档位设 `allowFailure: true`，池子 revert 记为流动性不足） |
| Curve `apyUSD / apxUSD` | `0xe41be7B340f7c2EDA4DA1e99b42Ee1b228b526b7` | `coins(0/1)` 校验、`balances(0/1)`、`get_dy(int128,int128,uint256)` 计算市场汇率（1k 小单）及买（投 `10k / 100k / 500k apxUSD`）/卖（出 `10k / 100k / 500k apyUSD`）档位均价 |
| Morpho Blue 单例 | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | `market(bytes32)` 直读核心两池（`apyUSD/USDC`、`apyUSD/apxUSD`）链上供/借/可用流动性与利用率（GraphQL 故障或 2027-01-31 退场时兜底） |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | `aggregate3` 同区块原子聚合读取（遵循 L100，避免跨块口径错位） |

- **公开 RPC 故障转移**：内置公开以太坊 RPC 列表（`ethereum-rpc.publicnode.com`、`eth.llamarpc.com`、`1rpc.io/eth`、`eth.drpc.org`），支持通过环境变量 `APYX_ETH_RPC_URL`（仅允许 `https://`）指定首选节点；错误文案脱敏不暴露自定义 URL。单节点超时 8 秒，429/5xx 进入冷却并顺延切换。
- **Morpho Blue 公开 GraphQL（`https://blue-api.morpho.org/graphql`）**：拉取以太坊主网抵押品或借贷资产命中 `apxUSD`/`apyUSD` 的全部市场，按 `marketId` 去重，提供 `borrowApy`/`supplyApy`、预言机价与新市场发现；请求失败时降级使用同区块直读的链上 `Morpho.market(bytes32)` 数据，不阻断主视图。
- **STRC 永续合约对照**：优先复用本服务已运行的 `monitor.perpetual` 中 `STRC` 实时报价（核对盘口 60 秒、资金费 5 分钟新鲜度）；未配置行情监控时公开读取 Binance `STRCUSDT`（`premiumIndex` + 10 分钟缓存 `fundingInfo`，缺失时拒绝猜测 8h 周期；418/429 冷却、451 地域受限优雅降级）。

### 2.2 核心比率与口径说明

- **`apxUSD / 链上 CR`**（核心脱锚比率）：`apxUSD 现货中间价 / Capped CR`（`apxUsdc.spotMidPrice / cappedCr`）。
  - 历史参考带（2026-07-30 至 12-05，128 天实证）：平稳期中位数 **`0.9896`**、全期中位数 **`0.9865`**、压力期中位数 **`0.9775`**、P5 极端线 **`0.9432`**；`≤ 0.94` 标为高关注接针区。
- **`apxUSD / 休市估算实时锚（β=0.80）`**：当链上 CR 预言机超过 2 小时未更新（美股休市或周末）且存在有效 STRC 永续现价与 Chainlink `STRC/USD` 基价时，额外给出 `CR × (1 + 0.80 × (STRC_perp / STRC_oracle − 1))` 作为休市参考估算，**不覆盖**官方链上 CR 与主脱锚比率。
- **`apyUSD 市场汇率 / 金库净值`**：`Curve(apyUSD/apxUSD) / convertToAssets(1e18)`，反映因 20 天解锁冷却期导致的二级市场折溢价。
- **`apyUSD 隐含美元价 / 官方 NAV`**：`(Curve_apyUSD_in_apx × Curve_apxUSD_in_USDC) / (CR × convertToAssets(1e18))`，反映 `apyUSD` 相对底层官方净值的综合折价。
- **`apxUSD / (STRC / 100)`**：对照指标，仅用于观察现金缓冲阻尼与 STRC 对冲基差。
- **Morpho 预言机偏离**：用 `BigInt` 按 `10^(36 + loanDecimals − collateralDecimals)` 换算链上预言机价，并对照现货市场价给出偏离百分比。

## 3 历史存储与轮询节流

- **独立库 `apyx.sqlite`**（`src/apyx/store.ts`）：存放于执行服务数据目录，WAL 模式 + `synchronous=NORMAL` + `busy_timeout=2000`：
  - `oracle_rounds`：按 `round_id` 持久化 Chainlink CR（`0x2037...23b4`）全历史轮次；启动后按有界小批次（每批 50 轮 Multicall3、最多 25 批、批间 200ms 退避、遇到 `aggRoundId === 1` 停止，防止跨 phase 越界）增量回补。
  - `apyx_samples`：按 **5 分钟桶**落盘核心比率、`apxUSD`/`apyUSD`/CR/STRC 价格、Curve 池 USDC 余额与 Morpho 核心池利用率/借款 APY，磁盘保留 **90 天**并每小时清理 + `PASSIVE` checkpoint。
  - 遵守 L214：启动记录 `bootMaxBucketAt`，不覆写已落盘历史桶、拒绝时钟回拨；任何建库或读写异常自动降级为内存缓冲并标明 `storage.degraded`。
- **双节奏调度（遵循 L049）**：页面活跃查看期间（`touch: true`，120 秒窗口）每 **30 秒**轮询（扣除请求耗时）；无人查看时降为每 **5 分钟**低频采样维持历史曲线连续性。所有定时与网络请求使用 `src/any-signal.mjs` 的 `anySignal`（L206）。

## 4 服务端接口与页面

- **HTTP 接口（`src/apyx/http.ts`，须登录，接入 `ReadViewCache` 204 缓存）**：
  - `GET /api/apyx`：返回完整实时快照（含协议与预言机、Curve 双池与深度滑点、Morpho 市场与闪电贷余额、STRC 永续对照、核心比率与各源健康状态）；会话访问 `touch: true`，只读令牌 `public` 范围以 `touch: false` 纯内存读取。
  - `GET /api/apyx/history?range=24h|7d|30d|90d|all`：返回下采样后（最多 720 点）的 5 分钟采样序列与链上 CR 历史轮次序列（纯读本地库/内存，只读令牌 `public` 范围放行）。
  - `POST /api/apyx/refresh`：须登录会话与 `x-pa-executor: 1`（只读令牌 403），单飞触发受 10 秒冷却约束的即时采集并返回最新快照。
- **页面（`web/src/ApyxPage.tsx`，`#/apyx`）**：
  - 顶部状态胶囊 + 4 格核心 KPI + 3 视图 `SvgPlot` 历史走势（核心比率 / 链上 CR 全历史与价格对照 / Morpho 利用率与借款 APY）+ 协议预言机与比率对照双栏 + Curve 双池滑点梯队表 + Morpho 借贷池与闪电贷上限 + STRC 多所永续对照 + 折叠合约与口径说明。
  - 本地离线替身预览：`pnpm build:web; node scripts/dev-apyx.ts --port 4739`。

## 5 验证记录

- **本机验证（Windows）**：
  - TypeScript 全量检查（`tsc -p tsconfig.json`、`tsc -p web/tsconfig.json`）与 Vite 生产构建（`pnpm build:web`）通过；
  - 组件指纹核查（`node deploy/component-digests.mjs .`）：`src/apyx/*` 与 `src/service/apyx.ts` 仅归属 `executor`，未改动 `market`/`control`/`dex` 指纹；
  - 单元测试：`test/apyx-abi.test.ts`（13 个选择器及 `aggregate3`/`RoundData`/`MorphoMarket` 与 `ethers` 逐字节校验）、`test/apyx.test.ts`（RPC 429 故障切换与脱敏、`$500k` revert、`coins()` 失配、Morpho GraphQL 降级链上兜底、STRC 监控复用与 Binance 451/缺周期、SQLite L214 重启单调与损坏库降级、STRC/Morpho 过期不污染历史、Chainlink 多批/中断/空批续做、空闲 0–30s 唤醒）、`test/apyx-page.test.ts`（图表长窗口动态断线、价格图严格有序无折返与横轴钳制、真实 `createExecutorServer` + `ReadViewCache` 204 + CSRF + 只读令牌 `public` 边界与 `touch: false`）、`test/architecture.test.ts`、`test/read-view.test.ts`、`test/workspace-nav.test.ts`、`web/test/api.test.mjs`、`test/read-token.test.ts`（白名单）与 `test/executor-modules.test.ts` 全部通过；
  - 双视口浏览器验收（`node scripts/dev-apyx.ts --port 4739`）：`1280×800` 与 `390×844` 均零横向溢出、零 console/pageerror/CSP 报错、零非 tooltip 内联 `[style]`，7 大区块、三组 `SvgPlot` 曲线与五档区间、悬停提示、双击刷新冷却和折叠合约清单均核验通过。
- **独立审查**：详见 [2026-12-05-apyx.md](reviews/2026-12-05-apyx.md)。
- **未在本机运行（交由 Linux CI 与线上核验）**：全量 `pnpm test` 与 Ubuntu `deploy/test-install.sh` / systemd 验收，以及生产服务器长期运行下的 90 天 `apyx.sqlite` 体积与真实公网 RPC 连续稳定性。
