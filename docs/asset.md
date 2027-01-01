# Asset 模块：实施方案 v1.0

## Bitget 总资产估值同步与原生跨所账户只读复用（2026-12-31，R3，回滚版本 v0.435.0）

针对资产账本 Bitget 卡片原本仅支持独立录入只读密钥做链上折价充值核验、无法复用原生跨所（`native-spread`）已有 Bitget 账户且不计入资产明细的问题，按 R3 扩展如下：

- **用户可见行为**：
  1. **Bitget 总资产估值同步（独立只读与跨模块复用一致支持）**：Bitget 接入资产账本交易所模式（`mode: 'bitget'`），参与资产明细、交易所资产汇总与每日快照。统一账户（UTA）读取 `GET /api/v3/account/assets` 顶层 USD 净权益（`accountEquity`，含现货、杠杆、合约与未实现盈亏，不重复累加分项）并叠加 `GET /api/v3/account/funding-assets` 资金账户折算美元；经典账户读取 `GET /api/v2/account/all-account-balance` 各子账户折合 USDT 估值并按 USDT/USD 汇率换算美元。首次连接/复用同步原位升级已有手动 `Bitget` 行，无原行时自动新增；断开时保留旧值，不改既有历史快照。
  2. **原生跨所 Bitget 账户跨模块只读复用**：在 `设置 → 跨模块兼容 API 复用`（`#/settings`）新增来源 `native-spread:bitget`（原生跨所 · Bitget 交易 API）与消费端 `asset:bitget`（资产账本 · Bitget 估值同步与充值核验，默认 `off`，须 `confirmTradeKeyRead: true` 二次确认）。复用仅在资产账本未配置独立 Bitget 连接时动态生效，绝不将密钥写入 `asset.sqlite`，同时驱动 Bitget 资产估值同步与链上折价充值地址核验（`chain-arb`）。
  3. **资产页 Bitget 卡片一键复用**：当资产账本未配置独立 Bitget 连接、原生跨所已配置 Bitget 账户且复用配置文件正常时，Bitget 卡片除前往设置页引导外，直接提供「一键复用原生跨所账户」按钮，点击后弹出交易密钥只读复用二次确认弹窗，经 `/api/credential-reuse`（含 Step-Up/2FA 防护）启用互通并立即刷新账本视图。
- **影响面与待改文件**：
  - 跨模块复用与装配：`src/service/credential-reuse.ts`、`src/service/domain-assembly.ts`。
  - Bitget 权限分层、估值与充值核验：`src/asset/sources/bitget-deposit.ts`、`src/asset/sources/bitget.ts`（新增）、`src/asset/wallet-deposit-source.ts`、`src/asset/bitget-deposit-proof.ts`。
  - 资产账本与同步：`src/asset/{types,asset-values,views,source-ledger,seed,source-import,ledger-read,sync,store}.ts`。
  - 前端与缓存失效：`web/src/shared/read-view-client.ts`、`web/src/settings/{credential-reuse-form.ts,CredentialReusePanel.tsx}`、`web/src/asset/{asset-connection-form.ts,asset-format.ts,asset.css,AssetPage.tsx,AssetConnections.tsx}`。
  - 测试与文档：`test/{credential-reuse,asset-bitget-deposit-proof,asset-sync,asset-values,asset-http,global-risk}.test.ts`、`web/test/{credential-reuse-form,asset-connection-form}.test.mjs`、`web/browser/credential-reuse.test.mjs`、`docs/{asset,global-risk,module-index,frontend}.md`。
- **失败路径与有界恢复（L207 / L209）及回滚版本**：
  - **独立连接与复用权限边界**：资产账本独立录入的 Bitget 连接仍强制要求只读 Key（UTA 拒绝 `read-and-write`、经典仅放行只读权限白名单），HTTP 入口无法注入交易密钥放行标记；复用 `native-spread:bitget` 时仅发只读 GET，仍强制核对 `expectedUid`、UTA `uta_mgt` 读权与 `accountMode === 'unified'`（拒绝 `hybrid`/`upgrading`/`switching` 及 `40085`/`25245` 模式错配），绝不跨版本回退。
  - **独立连接优先与 L207 吊销**：独立连接存在时（即使密文损坏或主密钥缺失）绝不静默降级回退到复用源；原生跨所 `bitget-account.json` 删档、轮换、切模式、复用关闭或配置损坏时，即时撤销全部已发充值证明并停止复用同步。
  - **L209 拒权与 429 共享限流**：Bitget 估值同步与充值核验共用 429 退避窗及拒权时钟 `deniedAt`（独立连接走 `historyGeneration`，外部复用走有界内存代次）；任一侧收到 `401`/`403`/拒权错误码立即作废已发证明并拒绝早于拒绝时刻的旧缓存响应，错误文案不泄露任何密钥、Passphrase 或 UID。
  - **经典账户权限不足与错误兜底**：原生跨所经典账户若未勾选钱包/现货读权，访问 `all-account-balance` 或充值地址接口会触发 `40014` 权限拒绝并明确展示错误、保留旧值，不写假 0。
  - **回滚版本**：**`v0.435.0`**（`6895d400`）。零 SQLite DDL 变更；`credential-reuse.json` 在 `asset:bitget` 为 `off` 时不写入该键，关闭后回滚旧版无感兼容（若未关闭直接回滚，旧版会按安全降级暂停复用并在设置页点击「按当前配置恢复保存」即可恢复）。审查与回归见 [审查与验收](reviews/2026-12-31-asset-bitget-reuse.md)。
- **范围外事项**：
  - 不接入 Bitget 实时持仓与历史成交查询（`/api/asset/positions`、`/api/asset/fills` 与 MCP 保持现有 7 所范围）；
  - 不允许 `asset:bitget` 反向向策略或总览保证金暴露凭据，不放宽策略间写密钥隔离与 `READ_TOKEN_ROUTES`；
  - 不修改工作台导入白名单（`connectionExchange('bitget')` 维持返回 `null`）。

## 工作台导入前的 Aster 账号目录校验（2026-12-28，R3）

复核扩展至 `aggregateAster` 读取的余额明细。明细须为可读取的数组，缺失、坏行或不可用数值均在准备阶段报错，不能在替换后才让账本页报错。覆盖导入失败保留原模拟连接的断言，空明细数组仍合法。回退和权限边界同下。

隔离演示账本的账号标识为 `aster-1`，导入能写入，随后持仓和成交共用的账号目录却不可读。对 `src/asset/import.ts` 的共同准备阶段补齐现有连接格式、名称、数量与唯一性校验。错误只报字段，不输出内容，写入前拒绝，现有账本及连接不变。验证 CLI 导入、模块导入、原样演示账本持仓与成交及原凭据拒绝规则，涉及 `test/asset-{fixture,import,positions-store,sync}`。不放宽凭据解析、不自动修复存量数据、不重编用户账号。回退 v0.401.0 无需迁移，旧版导入前须另查账号格式。

## 持仓和成交缓存遇时钟回拨（2026-12-28，R2，回退 v0.401.0）

当本机采样时间晚于当前时间，`/api/asset/positions`、每日快照与 `/api/asset/fills` 对已缓存的数值保留原时间并标为过期。再次访问时按原权限和账户代次重新读取，避免因旧时钟的下一次刷新时间而长期不再采样。每个范围仍只允许一次在途刷新，重读失败遵守既有退避。交易所自身的成交时间偏差容忍不变。

成交查询在拒权后记录本轮退避起点，恢复 SQLite 错误缓存时沿用原写入时间 `updated_at`。回拨跨过起点后可立即按原流程复核权限，仍拒权则重新退避，不能复用已撤销的成交明细。

涉及 `src/asset/{positions-service,fills-service,daily-positions}.ts` 与三组测试。回拨跨过已读游标时，从 85 天窗口新左端重读，包含重启后从 SQLite 恢复的游标。回拨前的错误退避按原起点重排，新的失败照常退避。即使持仓未变，也取消未来周期、拒绝迟到结果并重算资金费和净额。每日归因不使用未来的周期现金流。不改交易、权限验证、账本格式或保留期。回退时如发生时钟校正，需复核显示的采样时间及历史覆盖范围。

## HyperEVM HyperLend E-Mode 健康度与 Spot USDC 热备盾双层告警（2026-12-25，R3，回滚版本 v0.385.0）

针对跨链循环基差与期现对冲策略对「HyperEVM（`chainId = 999`）`HyperLend` 同币负债内生对冲净敞口核算」及「Ethereum/Arbitrum `Aave v3` 健康度联动 HyperCore `Spot USDC` 热备盾秒级补保提醒」的监控需求，实际落地做法与边界如下：

- **用户可见行为与实际落地做法**：
  1. **HyperEVM（`chainId = 999`）`HyperLend` E-Mode 只读采集与内生 Delta 核算**：
     - 新增 `src/asset/sources/evm-rpc.ts` 与 `src/asset/sources/hyperevm-hyperlend.ts`：服务端有界超时 JSON-RPC `Multicall3.aggregate3` 同块原子读取区块高度/时间戳、`Pool.getUserAccountData`、`getUserEMode`、`kHYPE`/`wstHYPE` 汇率、`ProtocolDataProvider.getUserReserveData` 及同地址钱包 HYPE 系余额（BigInt 精确缩放 L208，零浏览器直连 L218）。
     - 精确核算 `(kHYPE/wstHYPE 折合多头 - WHYPE 同币负债)` 的净链上 HYPE Delta 敞口（识别 E-Mode 同币种负债内生抵消）；陈旧区块、断源或核心子调用残缺一律标记 `stale`/`unavailable` fail-closed（L219）。
  2. **跨链 `Aave v3` `HF` + HyperCore `Spot USDC` 热备盾 + HL 空腿距强平缓冲双层告警**：
     - 新增 `src/asset/sources/aave-health.ts`（Ethereum `chainId = 1` / Arbitrum `chainId = 42161` `Aave v3` `getUserAccountData`）与 `src/asset/spot-shield-guardian.ts`，合并同 `0x` 账号的 `Aave v3` `HF`、`HyperLend` `HF`、HyperCore `spotClearinghouseState`（扣除 `hold` 后的可用 `Spot USDC`）与 `clearinghouseState`（空腿距 `liquidationPx` 百分比缓冲），基于 `createAlertHysteresis`（L228）运行双层迟滞护盾与飞书 Card 2.0 告警：
       - **第一层（L1 内部秒级补保层）**：空腿距 `liquidationPx` 缓冲 `< 10%` P0 高优 / `< 12%` P1 预警 / `>= 15%` 恢复，同账号有可用 `Spot USDC` 时精确到美元输出 `usdClassTransfer` `Spot -> Perp` 建议额；
       - **第二层（跨链热备水位与借贷 HF 调平层）**：`Spot USDC < 5%`（`>= 7%` 恢复）、`HF < 1.18` 零撤押直还（`>= 1.25` 恢复）或 `HF > 1.55` 耦合 HL 缺热备增借（`<= 1.45` 恢复）时，输出跨链借还与 Relay / Across / CCTP 调平建议。
     - 新增会话专属只读接口 `GET /api/asset/spot-shield?refresh=0|1`（未登录 `401`、只读 API 令牌 `403`、未配置 `404`、非法参数 `400`，对外仅输出 4 位地址尾号与单向摘要 ID）；`#/asset` 新增总览侧栏摘要卡与「跨链热备盾」子页（`AssetSpotShield.tsx`，原生 `<progress>` 水位条，零内联 `style=`）。
- **影响面与实际改动文件**：
  - 后端：`src/asset/sources/{evm-rpc,hyperevm-hyperlend,aave-health}.ts`、`src/asset/{spot-shield-guardian,views,sync,store,http}.ts`、`src/service/module-registry.ts`。
  - 前端：`web/src/asset/{AssetSpotShield.tsx,AssetPage.tsx,asset.css}`。
  - 测试与登记：`test/asset-hyperlend-spot-shield.test.ts`、`scripts/test.ts`。
- **失败路径与有界恢复（L049/L089/L207/L209/L218/L219/L220/L228）及回滚版本**：
  - **断源与零风险严格区分（L219/L228）**：RPC 超时、限流或节点异常一律在有界时限内中止并显式标记 `stale` / `error`，与「零持仓/零风险」物理隔离，绝不静默当成安全值放行，也不会在断源期间误清除已触发的风险告警。
  - **迟滞防抖、鉴权与 CSP 边界（L049/L089/L207/L209/L218）**：双层告警触发与解除均要求跨过恢复迟滞线且具备新的有效快照证据（L228），不以轮询间隔冒充数据时效（L049），账本换代或重新同步使在途旧响应失效（L089）；全部链上读取均由服务端执行，前端零外部节点直连（L218）；新增只读 HTTP 接口强制经过与 `src/asset/http.ts` 一致的登录会话鉴权，连接断开或凭据吊销即时生效（L207、L209），日志与响应不回显任何凭据或私有 RPC 密钥。
  - **回滚版本**：**`v0.385.0`**（`19a45cbc`）。不破坏 `asset.sqlite` 既有表结构与账本记录，切回 `v0.385.0` 即可无损恢复原资产账本视图。
- **范围外事项**：
  - 本次仅落地只读健康度监控、飞书告警与精确调平金额建议，不接触任何私钥，不自动签名发送 L1 `usdClassTransfer`、链上借还或跨链桥提币划转；
  - 服务器生产部署由用户自行更新。

## 跨窗口重导入与每日变化（2026-12-16，R3，回滚 v0.287.0）

- 行为与范围：编辑、出金、资金流、连接管理和原表导入操作绑定所见账本。另一窗口或独立进程替换账本后，即使毫秒时间、项目编号与期次编号相同，也拒绝旧草稿；切代卸载表单与历史明细。历史列表与明细核对同一代（#210），冲突时主动重读，不循环重试。每日变化按全账本一次去重和配对后分配到快照区间；历史列表复用数字格式并跳过无关外壳刷新。
- 影响面与文件：`src/asset/` 的 import、source-import、sync-lock、writes、store、views、http、daily-changes 与 cash-flows，`web/src/` 的 AssetPage、AssetTrend 与 asset-format，资产定向测试和 `web/browser/asset.test.mjs`。沿用 SQLite 读事务和持锁写事务，不改表结构。
- 失败与回滚：过期版本返回 409，不写资产、快照或审计流水，不自动重放；明细不匹配不展示。前后端一起回退 v0.287.0，原库可读，无需迁移。回退后失去跨窗口保护，重新导入后应刷新所有标签页再编辑。
- 不在本批处理同一代内多人同时编辑的逐行冲突、交易执行或服务器部署。统一构建与浏览器验收由集成会话完成。

**实现与兼容性**

- `state`、`ledger`、`history`、`period`、`withdrawals`、`daily-changes` 和 `cash-flows` 随同一读事务返回 `generation`。它是 `import-info` 原文的 SHA-256，包含每次工作台替换时新生成的 UUID。原表实际应用时也在同一事务更新该 UUID，保留工作台导入时间。旧库没有 UUID 时沿用原文摘要，下一次导入自然换代。日常编辑与同步不换代。
- 资产页表单 POST 在原有 JSON 顶层增加 `generation`，HTTP 层分离后其余字段仍由原校验器严格检查。取锁事务比较所见版本，每次写事务再核对同一份导入记录与租约。原表预览、已导入和重复出金即使无需写库也在返回前复核。已导入账本收到缺失、无效或过期版本时返回 409 `reimported`。旧页面需重新加载。无草稿的 `sync`、全局 Variational 会话沿用原契约。
- 账本状态或明细任一先换代时，旧保存及同步应答失效，避免打断新账本的读取。页面按账本版本及来源切换重建表单，出金、每日波动和流水也只接受匹配版本。期次查询同时传编号和版本，服务端在查行前核对版本，页面接收时再次核对编号与版本。冲突关闭面板并触发重读，切换、关闭或卸载时取消在途读取。未导入、404 和已知空明细分别提示。历史行不计算当前同步徽标，历史列表以稳定参数使用 React.memo，金额格式按地区和精度复用。
- 每日报告按全账本取最高修订、排除作废，再判定内部转账。沿用同日唯一双边配对、跨日或重复候选待配对的口径。按日期二分分配到（上一观测日，当前观测日]，保留窗口前最后一份快照与原有求和顺序。

2026-11-13 用户决定：工作台原有的各模块都要在本仓库里具备（不在工作台上替换）。Asset（资产账本）按下面的批次接入，只在 `config.json` 配置了 `asset` 时启用；未配置时服务行为不变。

对照的工作台代码：`modules/asset`（最后修改提交 `0014655`）。工作台 Asset 的功能编号 A01–A15 沿用。

v0.100.0 起，「链上折价套利」可使用这里保存的 OKX 只读连接。账本核对 API 权限、币种网络、合约地址和充提条件，向行情服务提供最长有效 60 秒的币链目录。更换或删除连接会使已有目录失效。操作方式见 [链上折价套利](chain-arb.md)。

v0.101.1 起，Gate 路线还使用已保存的 Gate 连接核对目标网络、充值费和最低充值量。只有公开行情、币链身份及整笔模拟支持正净收益时才查询。执行服务仅签名读取钱包的费用与充值地址接口，Gate 可能在首次查询时分配地址。传给扫描器的字段限于币种、链、最低额和有效期。断开、换凭据或收到明确拒权会撤销旧结果。

v0.101.2 起，Gate 和 OKX 给执行服务的只读模拟提供实际充值地址。OKX 从当前目录对应的账户和网络选取唯一选中地址，核对目录完整合约与充值接口返回的末六位，排除需附言的记录。Gate 仅使用同一份有效充值证明中的链专属地址。地址只留在执行服务内存及所选链的模拟 RPC 请求，签名交易所接口中的其他账户资料不会进入估算或通知。

Bitget 连接位于「交易所连接」，支持独立只读连接（选择经典或统一账户，填写 API Key、Secret、Passphrase，服务端验证权限后加密保存）或跨模块只读复用原生跨所 Bitget 账户；自 2026-12-31 起同时承担 Bitget 总资产估值同步（计入资产明细与净值）与链上折价充值地址核验（见上方《Bitget 总资产估值同步与原生跨所账户只读复用》及[链上折价套利](chain-arb.md)）。

## 当前状态（v0.19.0）

- 已发布：A-1 只读账本随 v0.12.0；v0.15.0 起在设置页「从工作台导入」里启用并导入账本；A-2 本地写入（编辑手动资产、汇率、出金、资金流）随 v0.16.0；A-3/A-4（凭据加密存放、交易所连接与同步、行情与汇率自动更新、从工作台导入连接）随 v0.19.0，尚未用真实交易所账户读取过。
- 进行中：A-5（持仓与成交，见下文 A-5）。
- 进行中：A-6 的原表导入（A08，见下文 A-6）；A14 交易凭据导出不迁移（见批次表）。
- 下文 A-1 一节是当时只读批次的记录；写入入口、去掉只读提示等以 A-2 一节为准。

## 批次

| 批次 | 内容 | 风险 | 状态 |
| --- | --- | --- | --- |
| A-1 | 只读账本与计算口径：库结构、每日快照、账本读取、资产走势（A10）、日变化归因（A12）、出金与现金流的只读展示；从工作台导入历史数据的命令 | R2 | 完成（Linux CI 通过），随 v0.12.0 发布 |
| A-2 | 本地写入：手工资产（A06）、汇率（A07）、出金（A09）、现金流（A11）、同步锁 | R3 | 完成，随 v0.16.0 发布（见下文 A-2） |
| A-3 | 凭据与中心化交易所余额同步（A01、A02：Binance、Bybit、OKX、Gate）、行情与汇率自动更新 | R3 | 完成，随 v0.19.0 发布（见下文 A-3/A-4） |
| A-4 | 其余数据源（Aster 多账户 A03、Hyperliquid、Lighter RH、Variational A15） | R3 | 与 A-3 同批，v0.19.0 |
| A-5 | 持仓与成交（A04、A05） | R2（`fill_cache` 新表按数据库结构归 R3，回滚见下文 A-5） | 进行中（见下文 A-5） |
| A-6 | 原表导入（A08） | R3 | 进行中（见下文 A-6） |
| — | 交易凭据导出（A14） | — | 不迁移：工作台只把只读密钥导出给交易中心的只读账本；本仓库没有这个账本，原油盈亏直接读执行账户，资产与交易同在一个进程 |

## A-1：只读账本与计算口径

**配置**

```json
"asset": {}
```

- 本批没有选项，也不需要密钥；`asset` 只接受空对象，写了别的字段配置检查报错。配置了 `asset`（或 `oil`、`monitor`）时 `pairs` 可以省略（v0.244.0 起 `pairs` 随 ASTER 配对下线，接受并忽略，不再必填）。解析在 `src/service/asset-config.ts`，`--check-config` 摘要的「模块」列表会包含“资产账本”。

**数据**

- 独立库文件 `asset.sqlite`（数据目录内，导入命令建表并开 WAL），不给主库加迁移。
- 表与工作台 `ledger.sqlite` 同形，去掉 `owner` 一列（本服务只有一个使用者）：`assets(id, data)`、`settings(key, value)`、`snapshots(date, data)`（每个北京时间日期一行；工作台导入前的示例记录以 `archive-…` 为键，也在这张表里）。工作台的 `connections`（加密凭据）、`sync_locks`、`auth_attempts`、`fill_cache` 本批不建。
- 本批服务只读这个库（只读方式打开，第一次读取时才打开；文件不存在或导入还没提交时按“未导入”应答），不写；库里的数据全部来自导入。

**从工作台导入历史数据**

推荐在设置页「从工作台导入」里点「读取工作台」，勾选「导入资产账本」并选择工作台用户后导入：一次完成启用 `asset` 与导入账本，不用手改 `config.json`，也不用处理文件权限；命令行为 `sudo bash install.sh --import-workbench --asset [--asset-owner <用户>]`。方案（读取与写入身份、顺序与失败行为）见 [module-import.md](module-import.md)。两种方式都按下面的导入规则执行。

备选：手工运行导入命令（工作台账本在 `<工作台数据目录>/modules/asset/ledger.sqlite`）：

```
sudo -u trading-platform node /opt/trading-platform/current/src/asset/import.ts --from <工作台数据目录>/modules/asset/ledger.sqlite --owner <工作台用户名> --data-dir /var/lib/trading-platform
```

- 以只读方式打开工作台的库，把指定用户的 `assets`、`snapshots` 和页面用到的 `settings` 复制进 `asset.sqlite`，一个事务内整体替换（三张表先清空再写入，别的用户、源库里已删掉的设置都不会残留）。复制的设置按白名单：`source-ledger`（原表数据：起始快照与原表各期次，账本、历史与日变化都以它为基准，**缺了就拒绝导入**）、`initialized`、`fx`、`fx-status`、`withdrawals`、`cash-flow-audit-v1`、`aster-accounts`、各交易所的 `-status`、`last-attempt`。凭据（`connections`）不读也不导入。
- 账户标识不导入：`aster-accounts` 只留 `id`、`name`、`value`、`details`、`updatedAt`、`includeSpot`、`configured`、`lastSync`、`error`、`scope`（去掉钱包地址 `walletAddress` 与密钥尾号 `label`）；各交易所 `-status` 只留 `configured`、`lastSync`、`error`、`scope`（去掉 `label`）。
- 写入前先把要导入的内容全部读出并校验：JSON 能解析、资产与快照的基本字段、`fx` 为正数、`cash-flow-audit-v1` 按工作台的审计规则校验、`source-ledger` 有起始快照；资产、快照与设置里任何一层出现凭据类字段名（`apiKey`、`apiSecret`、`secret`、`privateKey`、`passphrase`、`vrToken`、`walletAddress`、`encrypted`、`credential(s)`、`signer`、`apiSecretKey`、`secretKey`、`password`、`mnemonic`、`seedPhrase`、`accessToken`、`authToken`，不分大小写，也不管中间的下划线与连字符）就拒绝导入，报错只写字段名、不带内容。各交易所状态与 Aster 账号的报错原文（`error`）里的钱包地址与 64 位十六进制串导入时隐去。资产行、快照、出金备注与资金流记录里的文字（包括自己填的“账户标识”）原样导入，页面显示的内容与工作台相同。任何一项不通过都不动已有的 `asset.sqlite`，命令输出“导入失败，未改动已有数据：<原因>”并以 1 退出。
- `--data-dir` 须是绝对路径，按服务同样的规则拒绝工作台数据目录；`--from` 不能是本服务自己的 `asset.sqlite`。
- 重复执行以最新一次为准；导入时刻、源文件名、用户与条数记在 `settings` 的 `import-info`。成功时输出资产、快照与设置的条数。
- 服务运行中也可以执行（WAL），页面下次读取就是新数据，不用重启。
- 手工运行命令时，需要运行命令的账号（`trading-platform`）能读到工作台的库文件（经设置页或 `install.sh` 导入时由 root 导入器以库的属主身份读取，不受此限）；读不到时由 root 把 `ledger.sqlite`（连同同目录的 `ledger.sqlite-wal`，有的话）复制到该账号能读的位置再导入。
- 留在快照里的 `positions`（持仓记录）不去掉：其中 `scopes[].generation` 是工作台对凭据密文算的单向摘要（只用来判断凭据是否换过，不能还原凭据），`account` 是工作台给账户起的编号，`accountName` 是页面上显示的账户名，都不是凭据；日变化的持仓影响要用到它们。

**计算口径**

- 从工作台 `modules/asset/lib`（`0014655`）复制到 `src/asset/`，文件头注明来源路径、提交号与改动：
  - 原样：`types.ts`、`asset-values.ts`、`performance-metrics.ts`、`cash-flows.ts`、`daily-positions.ts`、`positions-decimal.ts`。
  - 计算不改，只去掉 `owner` 与工作台的库封装（改用 `query.ts` 的最小接口）：`withdrawals.ts`、`snapshot-history.ts`、`daily-changes.ts`。
  - 只取用到的部分，留下的函数不改：`positions-cycle.ts`（只留 `cash-flows.ts` 用到的十进制运算）、`positions-types.ts`（只留复制文件用到的类型）、`seed.ts`（只留 `seedLedger`，原表数据一律来自导入的 `source-ledger`，没有示例数据兜底）、`source-ledger.ts`（项目名规则与示例标记；不引入 zod，`SourceLedger` 类型手写）、`aster-accounts.ts`（只留 `readAsterAccounts`）。
  - 工作台 `store.ts` 的 `readLedger`、`cash-flow-store.ts` 的 `loadCashFlows`、`app/api/history/route.ts` 的期次明细改写在 `src/asset/store.ts`：没有 `owner`，不做初始化；本服务不存凭据，各交易所连接与 Aster 账号一律显示“未配置”。页面上原来在浏览器里算的合计、分交易所合计、走势、月度与年化指标，用同样的工作台函数在 `src/asset/views.ts` 里算好随接口返回。
- 工作台 `modules/asset/tests` 里覆盖这些文件的用例搬到 `test/asset-*.test.ts`（`asset-values`、`performance-metrics`、`withdrawals`、`cash-flows`、`snapshot-history`、`daily-changes` 六个文件，66 个用例），期望值不改，作为口径没变的证据。为适配去掉 `owner` 改写或去掉的部分：
  - `snapshot-history`：去掉“不同用户的快照互不可见”一例（本库没有 `owner`）；建表与插入语句去掉 `owner` 列。
  - `daily-changes`：两个用户改成两个库；去掉其中“别的用户 / 缺少用户”的断言。
  - `cash-flows`：工作台的 `saveCashFlow`（带同步锁与 `owner`）本批没有，第一个用例改为同样的“解析 → `amendCashFlows` → 写设置”三步，去掉别的用户的检查。
  - `withdrawals`：出金登记表单的 zod 校验（`withdrawalSchema`）属于 A-2，没搬；该例只保留北京时间午夜的日期检查。
  - `positions-decimal.test.ts` 依赖工作台服务端的持仓读取，没搬。

**接口**（都要登录，只读）

- `GET /api/asset/state`：是否已导入、导入时刻与来源（文件名、用户）、资产条数、日快照的条数与日期范围、导入前记录条数；没配置 `asset` 时 404（页面据此不显示入口）。
- `GET /api/asset/ledger`：资产列表（按估值从高到低，已登记的新增出金并入出金行，同工作台）、汇率、合计、交易所 / 积分 / 出金小计与分交易所合计（对照工作台 `app/api/ledger/route.ts` 的只读部分与 `dashboard.tsx` 里的计算）。
- `GET /api/asset/history`：原表期次与每日快照、走势、月度表现与年化指标（对照 `app/api/history/route.ts` 与 `asset-trend.tsx`）。历史与本次快照的 `dataKind` 一起返回（示例 `example`、个人 `personal`、未导入 `null`）。导入原表不会改变工作台导入时间，前端同时核对两份响应的 `generation`、`importedAt` 和 `dataKind`，一致后才并列展示金额与走势。
- `GET /api/asset/period?id=<期次编号>&generation=<账本版本>`：一份记录的资产明细（对照 `app/api/history/route.ts` 带 `id` 的读取）。编号格式不对 400，账本版本冲突 409，同版本没有这份记录 404。切换账本版本时清空已打开的期次明细，避免相同编号的历史记录沿用上一本账的内容。
- `GET /api/asset/daily-changes`：近 90 天的日变化归因（对照 `app/api/daily-changes/route.ts`）。
- `GET /api/asset/withdrawals`、`GET /api/asset/cash-flows`：只读列表（资金流含有效记录、全部审计版本与作废记录）。
- 还没导入时这些接口返回 200 与空数据并标明 `imported: false`，不报错。库读取出错时返回 500 `asset_unreadable` 并带原因（库内数据格式无效时只说明需要重新导入，不带内容）；这时“资产”标签照常显示。审查记录见 [reviews/2026-11-13-asset-a1.md](reviews/2026-11-13-asset-a1.md)。

**一次应答读同一份账本**（issue #11，A-1 审查登记的建议项）

- 问题：一次应答由多条 SELECT 拼成（先读 `import-info`，再分别读资产、设置、连接、快照），没有包在同一读事务里。另一个进程（「从工作台导入」）恰好在两条之间提交整体替换时，同一应答会混有新旧两代：导入时刻属于旧账本，资产或历史已经是新账本。
- 做法：`store.ts` 在服务原有连接之外，另开一个只读连接（`db.ts` 的 `snapshot` 模式，`busy_timeout` 1 秒，同服务连接），读接口（state、ledger、history、period、daily-changes、withdrawals、cash-flows，以及写入后返回的账本视图）都经 `db.ts` 的 `snapshot()`：`BEGIN` 后在同一个同步调用里依次读 `import-info` 和该接口的全部查询，然后 `COMMIT`。WAL 下读事务看到的是第一条查询时已提交的状态，期间别的连接照常提交，不等待；事务从不跨 `await`，也不在共享写连接上持锁，不卡交易循环。同步阶段出错时先 `ROLLBACK` 再抛出，`store.ts` 还会关掉这个只读连接，下次读取重新打开；事务提交后组装应答时出的错不涉及事务，连接保留。
- 拷来的读取函数（`readLedger`、`readSnapshotHistory`、`readDailyChanges`、`loadCashFlows`、`readPeriodRows`）是 async 的，但它们在第一次 `await` 之前就把全部查询发出（`Promise.all`）。`readPeriodRows` 原来分两次 `await` 读，改为同时发出。读取事务结束后再发出的查询直接报错（`SNAPSHOT_CLOSED`），不会读到更新的状态；以后改这些函数时，查询要在第一次 `await` 之前全部发出。
- 写入（A-2 起的编辑、同步、导入原表）仍在服务连接上、同步锁里读写，不变；写入提交后再经只读连接读应答，能看到刚写的内容。
- 库结构不变，没有数据迁移；回退到之前的版本照常读库。
- 测试：`test/asset-store.test.ts` 两例。一例用两套可区分的账本 A（alice）与 B（bob），在每个接口读完 `import-info`、发出下一条查询之前由另一连接提交 B，要求应答整份等于 A、下一次读取整份等于 B（去掉读事务时这一例失败）；另一例验证 `import-info` 损坏时读取报错且事务释放（随后的导入立即可见），`snapshot()` 结束后发出的查询报错、抛错时回滚、事务进行中另一连接可以提交且本事务看不到它。

**页面**

- 地址 `#/asset`，标签“资产”，只在 `/api/asset/state` 有应答时显示；页面在 `.aster-module` 之外，自带 `.asset-desk` 外壳。
- 对照工作台 `modules/asset/app/dashboard.tsx`、`asset-trend.tsx`、`daily-changes.tsx`、`withdrawals-panel.tsx`、`cash-flows-panel.tsx`（`0014655`）：三个子页“资产总览”（六格汇总、资产变化走势与年化 / 当月指标（v0.77.0 起，工作台为上月）、每月表现、每日波动与资金流标注、资产明细表（全部 / 自动更新 / 手动维护筛选，交易所行可展开分项）、分交易所合计）、“历史记录”、“出金记录”。
- 与工作台不同的地方：历史记录的“查看明细”在表格上方原位展开一个面板（工作台是弹窗）；每日波动在展开时才读取；资金流只列记录与审计历史，没有登记表单。
- 页面顶部固定提示：本批只读，数据停留在导入时刻（写明时刻与工作台用户），同步与编辑尚未接入。所有写入入口（同步、添加资产、改汇率、记出金、登记资金流、连接交易所）本批不显示。没导入时显示空状态和导入命令。
- 走势图用本仓库的 `svg-plot.tsx`。v0.76.0 起只在作图时抽稀（`web/src/asset-format.ts` 的 `trendPlotPoints`）：首末快照跨度超过 60 天每 3 天一点、超过 180 天每 7 天一点，区间以最新快照为终点，每段取最新的完整快照（全不完整时取最新一份），首份快照保留；点仍是真实快照，不取均值，入金等台阶不被抹平。区间变化、月度表现与年化指标照旧按全部快照计算，标题右侧注明当前粒度。
- 当月资产变化年化（v0.77.0 起，`src/asset/performance-metrics.ts` 的 `calculateAnnualizedReturns`）：取北京时间本月的首末快照（即每月表现里本月那一行），首末间隔至少 7 天才折算，按实际天数单利年化；新月份不到 7 天时只显示提示，不沿用上月。工作台原为上一个自然月、至少 25 天。
- 走势图样式：`web/src/asset.css` 复制自工作台 `modules/asset/app/globals.css` 里这些页面用到的规则，每条选择器前加 `.asset-desk ` 限定范围（详见 [frontend.md](frontend.md)《资产页》）。

**测试**

- 搬来的口径用例（见上）。新增：`asset-import`（只取指定用户、白名单与去掉标识、整体替换与换用户、校验失败不改动且报错不带内容、凭据字段检查、命令行退出码）、`asset-store`（未导入的空应答、导入后各接口的内容、服务先启动后导入与再次导入、导入记录损坏、`asset` 配置解析）、`asset-http`（未登录 401、没配置 404、未导入与导入后的应答、期次 400 / 404、读取失败 500；服务进程装配一例只在 Linux 上运行）、`asset-format`（页面文案规则），`web.test.ts` 补 `#/asset` 路由。测试用的工作台库由 `test/asset-fixture.ts` 生成（假数据）。
- 本地看页面：`pnpm build:web` 后执行 `node scripts/asset-demo.ts --data-dir <空目录的绝对路径> [--port 4730]`，它用同一份假数据生成工作台库、导入，再以模拟交易所起服务；登录链接在 `<数据目录>/access-url`，打开 `http://127.0.0.1:4730/#/asset`。

**回滚**：`sudo bash install.sh --version v0.11.0`，回退前先删掉 `config.json` 里的 `asset`（旧版本不认识这个字段，配置检查会失败）。主库不变；`asset.sqlite` 留在数据目录里，旧版本不读它。工作台的库只被只读打开，不受影响。

## A-2：本地写入（编辑、汇率、出金、资金流）

2026-11-13 用户要求：资产页做到与工作台一样的交易所同步、行情与汇率更新、编辑与出金登记。分两次发布：A-2（本节，本地写入）先发，A-3/A-4（下一节，凭据与同步）随后。

- 等级 R3（账本写入、并发锁、与导入的竞争）。回滚版本 v0.15.0：本批不改 `config.json` 格式；`asset.sqlite` 只新增 `sync_locks` 表与新的设置值，v0.15.0 只读 `assets`、`settings`、`snapshots`，回退后照常读取（回退后页面看到的是本批写入后的数据，不会回到导入时刻）。
- 影响面：`src/asset/`（库打开方式、新增写入与锁）、`src/http.ts`（资产写接口）、`src/service/main.ts`（装配）、资产页与其样式、文档与测试。划转、ADL、原油、期权、行情监控不变。

**对照的工作台代码**（`modules/asset`，`0014655`）：`lib/store.ts` 的 `withLock`、`snapshot`、`editAsset`、`editFx`、`saveWithdrawal`、`deleteWithdrawal`；`lib/sync-lock.ts`；`lib/cash-flow-store.ts` 的 `saveCashFlow`；`lib/validation.ts` 的 `editSchema`、`fxSchema`、`withdrawalSchema`、`withdrawalIdSchema`、`editValue`；`app/api/ledger|withdrawals|cash-flows/route.ts`；页面 `app/dashboard.tsx` 的编辑与汇率弹窗、`withdrawals-panel.tsx`、`cash-flows-panel.tsx` 的登记表单。

**库与锁**

- 服务改为读写打开 `asset.sqlite`（仍是首次用到且文件存在时才打开；文件不存在 = 未导入，写接口回 409“尚未导入资产账本”）。打开时 `CREATE TABLE IF NOT EXISTS sync_locks(id INTEGER PRIMARY KEY CHECK(id = 1), expires INTEGER NOT NULL, token TEXT NOT NULL)`（单用户，去掉 `owner` 列，固定一行）。库文件或其 `-wal`/`-shm` 不归服务账户、SQLite 报不可写（READONLY / PERM / CANTOPEN）时，读接口照常（退回只读打开），写接口回 409 并说明“资产库不可写……请把它们改回服务账户所有（chown）并可写后重试”；打开时碰上导入正在写（BUSY）同样只读打开，但写接口报“资产正在更新，请稍后重试”，下一次写入重新打开。服务连接的 `busy_timeout` 为 1 秒（node:sqlite 同步等待，会挡住同进程的 ADL 与划转），导入连接仍为 5 秒。
- 同步锁照搬工作台 `sync-lock.ts`：每次取锁一个随机令牌，TTL 120 s、每 30 s 续期、最长持有 600 s；忙时报“资产正在更新，请稍后重试”（409）；每次写入在一个 `BEGIN IMMEDIATE` 事务里先核对令牌未过期才写，否则报“资产更新超时或已被其他操作接替，本次结果未保存”。随机数用 `node:crypto`。
- **与导入的竞争**（工作台没有这一情形）：取锁时记下 `settings.import-info` 的原值，每次写入事务里同时核对它没变；导入在锁持有期间整体替换了账本时，本次写入作废并报“资产账本刚被重新导入，本次修改未保存，请刷新后重试”。导入本身不取锁（导入写入是单个事务，替换后旧锁令牌照常过期）。
- 每次写入后照工作台 `snapshot()` 写当天（北京时间）的日快照 `snapshots(date='YYYY-MM-DD')`，口径用已复制的 `snapshotValues`、`configuredExchanges`、`embeddedWithdrawals`；A-2 时本服务没有持仓缓存，快照不带 `positions`；自 A-5 起经持仓缓存的 `peek` 带 `positions`（不发起读取，见 A-5 节）。

**写接口**（下表列业务字段，另须附本页读取的 `generation`；都要登录；沿用现有 POST 的页面请求标记与 JSON 检查；本服务只有 POST，删除与修改也用 POST；输入严格校验、拒绝未知字段，规则与工作台 zod 规则逐条相同，不引入 zod；成功都返回新的 `/api/asset/ledger` 应答）：

| 接口 | 工作台对照 | 输入 |
| --- | --- | --- |
| `POST /api/asset/assets/edit` | `PATCH /api/ledger`（编辑资产） | `{id:'row-<n>', quantity:0–1e15, price:0–1e9 或 null}`；交易所行拒绝（“交易所资产由只读接口维护”）；`market` 行只改数量；数量大于 0 时须有单价 |
| `POST /api/asset/fx` | `PATCH /api/ledger`（汇率） | `{fx: 0 < fx ≤ 1000}`，状态记为手动 |
| `POST /api/asset/withdrawals/add`、`/edit` | `POST`/`PATCH /api/withdrawals` | `{id:UUID, date:'YYYY-MM-DD', amount: >0、≤1e12、最多两位小数, note: ≤200 字}`；日期不早于原表基准日、不晚于北京时间今天；重复提交同一编号同内容视为成功；上限 2000 条 |
| `POST /api/asset/withdrawals/delete` | `DELETE /api/withdrawals` | `{id:UUID}` |
| `POST /api/asset/cash-flows` | `POST /api/cash-flows` | 工作台 `parseCashFlow` 的输入（已复制在 `cash-flows.ts`），返回资金流列表 |

- 报错照工作台 `api.ts` 的 `failure`：校验错误 400“输入格式不正确，请检查数值和连接信息”；业务错误原文 400；锁忙 / 被接替 / 被导入替换 409；库错误 503“服务暂时不可用，已保留上次数据，请稍后重试”，不回显 SQL。
- 写入成功后 `GET` 读接口立刻反映（同一连接）。

**页面**（照 `dashboard.tsx`、`withdrawals-panel.tsx`、`cash-flows-panel.tsx` 排版，样式从工作台 `globals.css` 复制，规则同 [frontend.md](frontend.md)）

- 去掉“只读”提示；非交易所行（手动维护、`market`）的“编辑”笔形按钮（“新增出金记录”行点了跳到出金子页）、USD / CNY 格的笔形按钮、出金子页的“登记出金”与每行编辑 / 删除、每日波动里资金流面板的“登记资金流”与每条“修改/作废”，均照工作台。工作台是弹窗，本页用原位展开面板（同 A-1 的做法）：编辑面板在资产明细表上方，汇率面板在汇总格下方，出金的登记与删除确认在出金表上方，资金流表单在资金流列表上方。
- 全页同一时间只发一笔写入（照工作台 `mutate()`）：写入时各写入按钮禁用；成功后面板关闭、页面顶部显示“已保存”4 秒，账本应答直接成为当前值，状态、历史、出金、每日波动与资金流随即重读；失败原位显示原因、输入保留；409 或结果未知（超时、断网、5xx）、以及成功但应答无法解析时，账本也重读一遍，让页面显示库里实际的数据；401 转登录。写入超时 20 秒（锁内写入比读取慢）。
- 出金与资金流的编号在打开表单时生成（`newRequestId()`，页面在 http 下没有 `crypto.randomUUID`），重试沿用同一编号，应答丢失后再点保存不会记两笔。
- 汇率面板说明改为“汇率自动更新尚未接入，这里设置的值会一直使用”（工作台写的是“下一次自动获取成功后会覆盖”）；按钮“使用此汇率”。
- 交易所行在本批仍显示导入时的估值（同步属 A-3），顶部提示、交易所合计与出金页脚注相应说明；提示还写明重新导入会覆盖本页做过的修改。

**测试**：校验规则逐条（边界与未知字段）、锁（忙、过期接替后写入作废、续期、释放只删自己的锁）、导入替换后写入作废、各写接口的成功与失败（含 CSRF 标记缺失 403、未导入 409、库只读 409）、日快照内容。工作台 `tests` 里覆盖这些函数的用例搬过来，期望值不改。页面表单没有单元测试（工作台对应面板也没有），靠无头浏览器走查：编辑（含“数量大于零时，请填写单价”的报错）、汇率（含越界 400）、出金登记 / 修改 / 删除、资金流登记与作废。

## A-3/A-4：凭据、交易所同步、行情与汇率（v0.19.0）

- 等级 R3（凭据存放、外部调用、导入凭据）。回滚版本：A-2 发布的版本；新增的 `connections` 表与密钥文件旧版本不读。
- **数据源**（全部只读，照工作台 `lib/exchanges.ts`、`okx.ts`、`gate.ts`、`hyperliquid.ts`、`rh-lighter.ts`、`variational*.ts`、`fx.ts`）：Binance、Bybit、OKX、Gate、Aster（最多 10 个 API Pro 钱包账号，可选含现货）、Hyperliquid 与 Lighter RH（只填钱包地址）、Variational（vr-token，经 `python3 -I` 标准库脚本读取，本机没有 python3 时该源报“客户端不可用”）；行情 CoinGecko（VIRTUAL/USDT/USDC，失败退 Coinbase），人民币汇率 Coinbase（失败退 Frankfurter ECB，7 天内）。每次请求 12 s 超时（Var 经 python3 读取为 20 s，子进程整体 23 s）、不重试（下一分钟再读）；失败只标该行“同步失败 · 保留旧值”。签名复用 `src/vendor` 的 Binance、Bybit 传输层，补拷工作台 `server/exchange-transport` 的 OKX、Gate；Aster 签名用本仓库 `src/aster/eip712.ts`，不引入 ethers 运行时依赖。
- **同步**：`POST /api/asset/sync` 照 `refresh()`：30 s 内重复请求直接返回当前账本；取锁后各源并行，凭据在读取期间被换掉的源不写结果；最后写日快照。页面打开且可见时每 60 s 触发一次（照 `refresh-loop.ts`），另有“刷新资产”按钮。页面等待同步 80 s（同工作台）；极慢的网络下服务端同步可能更久（例如 10 个 Aster 账号分 4 轮），页面先报“同步失败”，服务端随后照常写入，期间再点刷新得到 409（正在同步），下一分钟的自动同步会读到结果。服务端另有后台定时同步（`src/asset/module.ts` 的 `runAssetAutoSync`）：启动 30 s 后开始，每 5 分钟走一次同一个 `sync`（同一把跨进程租约锁与 30 s 节流，页面打开时不会重复读外部接口）；锁忙、未导入、只读、重导入等账本状态静默跳过，其他失败脱敏后记一行日志并按 2×/4×/8× 退避、封顶 30 分钟，成功后恢复 5 分钟；停机时通过 `beginStop` 触发 `AbortSignal` 立即中止在途 HTTP / Python / EVM 读取而不误记失败状态；停用资产账本模块时不挂循环。这样总览的“同步时间超过 2 小时”只在外部源真的持续读不到时出现，不再依赖有人打开资产页。
- **凭据存放**：AES-256-GCM 加密存在 `asset.sqlite` 的 `connections(exchange, encrypted, updated_at)`，附加数据为连接名（如 `binance`、`aster:<账号编号>`）；密钥是数据目录里的 `asset-credential.key`（64 位十六进制，600，服务账户），服务第一次保存连接或导入连接时生成。与工作台相同，密钥与库在同一台机器的同一账户下，防的是库文件单独外泄；接口与日志只给出连接名与密钥尾号，不回显凭据。
- **连接管理**：`POST /api/asset/connections`（连接 / 更新，先实测读取成功才保存，失败什么都不改）、`/connections/delete`（断开，保留旧值）、`/aster-accounts/add|edit|delete`，规则照工作台 `connect`、`disconnect`、`connectAsterAccount`、`deleteAsterAccount`。
- **从工作台导入连接**：导入资产账本时，读取子进程（以工作台库属主身份）同时读工作台 `<DATA_DIR>/modules/asset/config.json` 的 `credentialKey` 与该用户的 `connections`，解密后经管道交给写入子进程，以本服务的密钥重新加密写入；预览只列有连接的交易所名。工作台密钥缺失或解密失败时只导入账本、不导入连接，并在结果里写明。重新导入时连接以工作台为准整体替换。
- **重新导入的识别**：`import-info` 带每次导入随机生成的 `importId`；同步与连接写入在租约事务里比对整段 `import-info`，读取外部接口期间账本被重新导入时，旧同步什么都不写、返回 409（`reimported`）。只比对导入时刻时，同一毫秒内的两次导入无法区分。
- **代码**：`src/asset/sync.ts`（连接、断开、Aster 账号、同步，照工作台 `store.ts`）、`src/asset/credentials.ts`（密钥文件与 AES-GCM）、`src/asset/sources/*`（数据源读取）；页面 `web/src/AssetConnections.tsx`、`web/src/asset-refresh-loop.ts`，做法见 [frontend.md](frontend.md)《资产页同步与交易所连接》。测试 `test/asset-sync.test.ts`、`test/asset-credentials.test.ts`、`test/asset-sources-*.test.ts`，外部读取全部替换，不连网。
- **回滚**：`sudo bash install.sh --version v0.18.0`，配置不用改；`connections` 表与 `asset-credential.key` 旧版本不读，回退期间资产页不同步，再升级回来连接照常可用；v0.19.0 同步时写进 `aster-accounts` 的钱包地址（不是凭据）在旧版本的账本接口里会原样返回给页面。
- 未纳入：Variational 连接诊断（`/api/connections/variational-test`）、持仓与成交（A-5）、交易凭据导出与原表导入（A-6）。
- **Gate 错误诊断（v0.29.1，与工作台不同）**：真实账户上 Gate 总资产接口返回过 HTTP 500 与本程序未收录的 `label`，页面只显示固定代号 `API_CODE_UNKNOWN`，看不出真实错误码。现在未收录的 `label` 只要是纯大写字母单词以下划线连接、3–40 个字符（密钥、签名、地址、网址与句子都不是这个形状），就原样显示在诊断里（如 `HTTP 500 · SOME_LABEL`）供反馈；其余形状仍只显示 `API_CODE_UNKNOWN`，`message` 等字段照旧不显示。补收录文档里的 `SERVER_TIMEOUT`、`FAILED_RETRIEVE_ASSETS`；5xx 的诊断加上“请稍后重试”。回滚 `sudo bash install.sh --version v0.29.0`，不用改配置。审查记录见 [reviews/2026-11-15-gate-unlisted-label.md](reviews/2026-11-15-gate-unlisted-label.md)。

### 同步内共用公开价格（v0.68.0，R2）

- 一轮同步里，多个数据源会各自读同一个公开价格地址：Gate、Hyperliquid、Variational 和行情各读一次 CoinGecko，汇率和行情回退各读一次 Coinbase，每个 Bybit 钱包按币种读现货价。`src/asset/sources/shared-reads.ts` 把这些读取合并：同一地址在一轮同步里只请求一次，同时到达的读取等同一个应答。
- 共享公开 GET 包括 CoinGecko `simple/price`、Coinbase `exchange-rates`、Bybit 现货 `tickers` 与 Frankfurter 的 USD/CNY 参考汇率。账户请求按原有权限和签名流程单独读取。
- 不同同步轮次可复用收到后 30 秒内的有效报价。有来源时间的行情同时受上游有效期约束，到期即重新获取。交易所即使返回 HTTP 200，只要正文是限流、错误或缺少报价，下一次请求也会重读。同一地址共享在途请求，单个调用方取消只结束自己的等待。最多保留 64 个地址，单份保留上限 128 KiB，应答超过 2 MiB 时读取失败。
- 有上游时间的价格使用上游时刻，Coinbase 等缺少上游时刻的报价保留首次实际获取时间。使用公开价格折美元的账户估值采用余额与所用报价中较早的时间，连接状态仍记录本轮同步时间。
- 三个数据源原来各带自己的 `ids=` 参数，现在统一用 `quotes.ts` 的 `COINGECKO_QUOTES`（VIRTUAL、USDT、USDC 三个币），各源只取自己需要的币，解析和失败回退不变。
- Binance 持仓读取用的合约目录（10 分钟缓存）和 Aster 的 `exchangeInfo` 没有与执行器共用：它们在不同进程、用不同的解析和有效期。
- 测试：`test/asset-shared-reads.test.ts`，以及 `test/asset-sources-{gate,hyperliquid,variational}.test.ts` 里更新后的地址。回退 v0.67.1 不用改配置或数据。

## A-5：持仓与成交（A04、A05）

**范围**

- 服务端持仓读取与缓存：只用资产已保存的连接，只读，保留只读权限校验；新增 `GET /api/asset/positions`，含本轮盈亏（cycle）。
- 成交读取与缓存：`asset.sqlite` 新增 `fill_cache` 表；新增 `GET /api/asset/fills?market=oil|hynix`。Anthropic（ANT）市场与归属不迁移，登记为未做。
- 页面：资产工作区新增「持仓」页（总览与资产）；行情监控原油、海力士详情的价格图加成交标记，并加「关联持仓」（含本轮盈亏）。
- 每日快照（`daily-positions.ts` 的口径）用持仓缓存的 peek 写入 `positions`，peek 不发起读取。
- 不含：A08（下一批）、A14（不迁移，见批次表）、工作台的成交诊断接口与指标。

**对照的工作台文件（`project-aggregation` 提交 `7745181`；资产库与 `0014655` 相同）**

- 后端（`modules/asset/` 下）：`lib/hub-positions.ts`、`lib/positions-readers.ts`、`lib/positions-catalog.ts`、`lib/positions-values.ts`、`lib/positions-decimal.ts`、`lib/positions-types.ts`、`lib/positions-cycle.ts`、`lib/positions-cycle-readers.ts`、`lib/positions-history.ts`、`lib/positions-evidence.ts`、`lib/hub-fills.ts`、`lib/hub-fills-readers.ts`、`lib/hub-fills-replay.ts`、`lib/hub-fills-types.ts`、`lib/daily-positions.ts`、`lib/store.ts`（断开连接清成交缓存）、`drizzle/0002_fill_cache.sql`；Variational 持仓（`lib/variational-python-client.ts`、`scripts/variational-diagnostic.py`）与 RH Lighter 持仓（`lib/rh-lighter.ts`）。
- 接口：`app/api/hub/positions`、`app/api/hub/fills` 的路由（参数校验与 400/503 文案）。
- 页面：`src/TradingPositions.tsx` 与 `src/trading-center.css`（持仓页）；`modules/monitor/app/related-positions.tsx`、`spread-chart.tsx`、`oil-panel.tsx` 及其依赖（关联持仓、成交标记）。

**改动范围**

- 新文件：`src/asset/positions-*.ts`、`src/asset/fills-*.ts`（逐个复制并在文件头注明来源与差异）。
- 修改：`src/asset/db.ts`（`fill_cache` 表）、`import.ts`（导入时清空）、`sync.ts`（断开连接清缓存、快照带持仓）、`writes.ts`（快照 peek）、`store.ts`（服务生命周期）、`src/http.ts`（两个接口）、`sources/variational-python.ts`、`sources/rh-lighter.ts`、`scripts/variational-balance.py`；页面 `web/src/` 新增持仓页、改行情监控原油与海力士详情、`workspace-nav.ts`；测试与 `scripts/test.ts`。

**`fill_cache` 迁移与旧版本兼容**

- 结构：`fill_cache(account, scope, revision, data, updated_at, PRIMARY KEY(account, scope))`，即工作台表去掉 `owner` 列。服务以 `service` 方式打开库时 `CREATE TABLE IF NOT EXISTS`，与 A-3 加 `connections` 表相同；导入的新库直接带这张表。
- 缓存内容可丢：表缺失、读不出或写失败只让下一次冷读取改为完整读取历史；凭据换了（revision 不同）的行在读取时删除；断开连接与重新导入时一并删除。
- 旧版本：v0.53.0 及以前不认识这张表，也不会读写它；回滚后表留在库里不影响账本，重新升级后按 revision 校验继续使用。

**回滚**

`sudo bash install.sh --version v0.53.0`。不需要处理数据：`fill_cache` 只是缓存，旧版本忽略它；每日快照里多出的 `positions` 字段旧版本读取时忽略（工作台快照本就带这个字段）。

### A-5 实施记录（与上文不同或补充的地方）

- **后端**（提交 `3945481`）：
  - 按上文「改动范围」逐个复制，文件头注明了来源与差异；
  - 持仓服务与成交服务由 `createAssetStore` 持有，测试与示例可以注入 `positions` / `fills` 选项，替换交易所读取；
  - 每日快照通过 `peek` 取持仓缓存。
- **页面**：
  - 持仓页见 [frontend.md](frontend.md)《持仓页与成交标记（Asset A-5）》及[只读账户筛选与临时定位](frontend.md#全平台筛选记忆)；
  - 原油、海力士详情的成交标记、套利成交面板与关联交易见 [monitor.md](monitor.md)《M14：成交标记与关联交易》；
  - 页面里「关联持仓」的标题沿用工作台 `related-positions.tsx` 的实际文案「关联交易」。
- **与工作台的差别**：
  - 只有本服务一个来源（工作台汇总多个 Asset 项目），来源名固定为「资产账本」，所以去掉了来源筛选和「（来源 n）」区分；
  - 页面直接读本服务接口，代替 iframe 桥接；
  - 关联交易 A-5 时放在图表下方；v0.57.0 起照工作台放在详情页右侧栏，Anthropic 也有（见 monitor.md《M14》的「详情页右侧栏」）。
- **与工作台不同的安全口径**（审查后修改）：持仓快照的只读权限校验失败（Binance 任一写权限或缺读权限、Bybit `readOnly≠1`、OKX `perm≠read_only` 或 config 不是单条）时：
  - 读取器抛带类型的 `PositionsPermissionError`（`code` 为 `POSITIONS_PERMISSION`，文案仍是 `POSITIONS_FAILED`）；
  - 成交刷新随即中止，不再用该凭据读 85 天历史，并删除该凭据在 `fill_cache` 里所有市场、所有范围的行；同一凭据（同一 revision）其它市场、其它范围的内存条目同时作废并清空历史与游标，之后它们遇到网络失败也不会把旧成交写回；
  - 该范围回应 `status: 'error'`，配固定文案 `FILLS_PERMISSION`，不回显上游内容，与网络失败的 `FILLS_FAILED` 区分；监控页成交面板据此提示到资产页更换只读 Key；
  - 持仓页对权限校验失败的 Key 仍显示上次完整持仓快照，本轮盈亏中的成交与账单随该凭据的权限作废；
  - Aster、Variational、Lighter 没有权限接口，不走这条路径；
  - 工作台 `hub-fills.ts` 第 189–192 行把它当普通快照失败，仍会读历史。
- **Binance 请求权重估算**（按读取器实际发出的请求估算，未在真实账户上实测）：
  - 本轮盈亏首次回溯 85 天时，每个持仓约 455。已有完整历史后只补缺口与最近十分钟，见下节；
  - 成交冷读：约 130 / 范围；之后的增量读取远小于此；
  - 持仓页：每 5 秒一次读接口，服务端缓存命中时为 0，缓存过期后约 5；
  - 这些都按出口 IP 计。与原油执行账户、同机的工作台共用出口 IP 时三者叠加，持仓多时注意 Binance 每分钟权重上限。
- **没做（登记）**：
  - Anthropic（ANT）的成交读取、执行归属与关联持仓合计：`fillsQueryMarket` 只接受 `oil` / `hynix`；Anthropic 详情的关联交易只列逐腿持仓。
  - A08 留到下一批；A14 不迁移。
- **测试**：
  - 后端：`test/asset-fills.test.ts`、`asset-positions-*.test.ts`、`positions.test.ts`；
  - 页面纯函数：`test/monitor-trades.test.ts`、`test/monitor-related.test.ts`；
  - 导航与路由：`test/workspace-nav.test.ts`、`test/web.test.ts`；
  - 所有交易所读取都换成替身。

### 持仓盈亏的历史增量读取

Binance、Bybit 和 OKX 的持仓页用实时账户快照确定当前方向和数量，随后从资产库重放本轮成交与资金账单。原油、海力士成交标记也会留下完整的原始成交。交易所接口、账户、凭据版本、产品范围和合约一致时，两处可以复用同一段记录。成交面板仍最多保存每组最近 2,000 笔供展示恢复，持仓盈亏可以回放更早的开仓。

`asset_history_windows` 在建库或服务首次以可写方式打开旧库时创建。每条记录包含一个连续毫秒区间和通过检查的原始字段，以 UTC 日期分段。完整读到空段也可复用。每次刷新都重查最近十分钟及尚未覆盖的区间，最新的成交查询保留开放上界，以发现交易所时钟略快的成交。Bybit 逐合约保留同毫秒成交顺序及结算流水。OKX 找到开仓时会读完该时间戳的分页。同合约反向腿仍参与资金费归属判断。

上游失败、游标异常或单段写盘失败时，下次从已完成的区间续读。成交面板发现同一笔成交的价格等固定字段冲突时，删除该组展示缓存与两条记录各自所在的原始区间，刷新时向交易所重新核对。争议发生前已发出的权限查询仍对当时的授权有效。更换或断开只读连接、从工作台重新导入账本，会在同一事务中清理旧账户历史。

打开资产库后，首次使用某个账户、凭据版本的私有历史前，服务先通过交易所权限接口确认只读。原油、海力士、各产品范围与持仓页共享同一次并发核验。成功后恢复已存成交、历史游标和刷新时间。持仓接口单独断网时，仍可按游标补成交，开平仓方向标为未知。首次核验遇到网络错误时，成交列表保持空，历史请求等到下次确认权限后发起。

已保存连接的持仓、成交或余额刷新发现只读权限被拒时，立即作废先前排队及在途的读取，清空该凭据在各市场的成交和游标，再尝试在一个事务中清除展示缓存与原始区间。SQLite 只读或写锁超时会使旧行留在库中。此时新打开的市场、空闲后重新加载的面板与重启后的服务仍须取得交易所的正面核验才能使用这些行。更换凭据按新版本独立核验，试连候选凭据失败保留已保存连接。回退可运行 `sudo bash install.sh --version v0.69.1`，该版本忽略原始历史表。

### Cap YT 的 Binance 空单流水（R2，回滚 v0.390.1）

[Cap YT](cap-yt.md#231-binance-空单历史净收支) 轮询使用内部 `capYtPositions` 入口。仅调度 Binance 普通与组合保证金 USDⓈ-M，无需读取其他交易所目录、币本位或期权。专用请求不触发整户逐仓成交统计，普通持仓页仍可复用完整的已验快照。CAPUSDT 多空两侧均参与核账，返回给监控页的自动仓位只含 CAPUSDT 和 CAPUSDC 空单。最近 45 秒有需求且通过只读检查的 Binance 实时采样才触发本期 CAPUSDT 成交与资金费回放，空仓也读取。原有持仓接口、账本和日快照不返回该字段。每次账户修订、权限失效、持仓数量或均价变动都撤下旧汇总。普通与组合保证金只采用当前唯一有效产品范围，换模式后无法核实的账单不跨范围拼接。

已验权的新鲜持仓可以直接启动核对。同账户修订和保证金模式下，资产库使用单独的 `cap-yt:cash:v1` 来源存储已核状态、流水指纹、近期证据和采样时刻，不计作交易所覆盖。仓位签名和原始分段一致时，不满 60 秒的汇总可原时刻复用。后续从已核区间的下一毫秒起，按原规则补齐缺段并复核最近 10 分钟。最近 10 分钟即使只有刚平仓的成交，也保存已核对的事件依据。切换保证金模式时逐笔核对另一模式已见的流水，不拼接金额。成交争议会撤销相关汇总。若清理遇写锁，在资产库旁按账户修订摘要建立独立的 `.cap-disputed-*` 目录，用空文件记录待清理的产品范围、展示槽和成交时间。重开后先清理再重查，事务成功才移除对应标记。资产库父目录不可写、标记不可读取或待清理记录无法落盘或移除时，暂停复用并在下次读取时重试。可读的空标记子目录无需写入，单独缺少该子目录的写权限不会阻止读取。进程内保留未写成的标记。若数据库和目录均无法写入，进程退出前未能持久化的争议无法跨进程保留。原始记录缺失、冲突、账户切换或撤权时不采信旧值。没有可用汇总时仍优先利用本地原始分段。

成交与资金费每个窗口并行请求，任一路拒权优先处理。BNB 手续费只补所需分钟的公开开盘价，按跨度最多 1,000 分钟合批，单轮最多 12 次，已核稳定段无需重新换算。缺价和重复分钟均不插值。沿用历史分页、请求间隔、85 天内的缺段补齐与最近 10 分钟重查。仅将 Binance CAPUSDT 两类线性产品的现有缓存保留到 180 天，覆盖完整活动，早期缺口超过 85 天显示待核。单次采集 45 秒内结束，持续采样时同仓位最短每分钟重查，失败最短间隔 20 秒，仓位变化触发重查。无新凭据、写权限或表结构，回退后旧缓存清理恢复原窗口。

### 关联交易与成交回放共用持仓采样

资产页、监控关联交易和成交回放读取 Binance、Bybit、OKX 时，同一账户、凭据版本和产品范围共用一份完整的只读持仓采样。资产库的 `asset_position_snapshots` 每个账户和产品范围保留最近一份，记录实际查询起止时刻。验明当前凭据仍为只读后，采样开始后五秒内可复用，重复请求可等待同一次在途读取。历史成交、开平仓反推和本轮盈亏沿用实际采样时刻。执行器从自己的交易账户读取当前现场。

服务重启后先核验权限。最近一天内已超过五秒的持仓可按原时间显示为过期，同时后台重新采样。只读权限核验失败时，冷启动页面继续等待有效数据。更换或断开连接、重新导入及明确拒权会清理对应快照。旧库或只读库无法写缓存时仍可读取交易所。新增表只存归一化持仓字段，回退到 v0.70.2 可直接读取原账本。

在浏览器中，从正在同步的资产页切到持仓或行情监控时，若同步结束与新页面的读取交错，页面会在原时限内向服务再核对一次。账本、持仓或历史读取失败后，只有已有结果的项目才提示保留旧值。

### 每日套利仓位归因（v0.62.1）

- 资产刷新沿用现有同步节流，余额与持仓并行读取。持仓复用原有缓存与并发上限，资产同步最多等持仓请求 12 秒。本轮成交统计在后台完成，编辑资产等写入只取已有持仓缓存。
- 持仓最多同时读取三个范围。不同交易所轮流取得空位，所内按入队顺序读取。已配置多个交易所时，仅查询单所的调用最多占两个槽位，另一所稍后发起查询也能开始读取。每日采样、会话与只读令牌共用同一批在途请求。截止时尚未读到的范围保留缺失标记，后台完成后可再次查询。回退 v0.194.0 会恢复原有排队顺序，账本无需迁移。
- 每两份快照按合约标的归入原油、海力士、ANT 或其他持仓，单腿也归入对应标的。Hyperliquid 使用资产里保存的钱包地址读取 `xyz`、`io` 永续仓位，按合约全名识别原油、海力士和 ANT，并保留交易所采样时间。中心化交易所的 ANT 按基础名 `ANTHROPIC` 或 `ANT` 识别（v0.80.3 起 Binance 上的 `ANT` 也算：Binance 在 2026-11-17 把 `ANTHROPICUSDT` 换成 `ANTUSDT`，见 [monitor.md](monitor.md)「Binance 腿改读 ANTUSDT」）；旧快照里 Binance 的 `ANTUSDT` 持仓随之从其他持仓改归 ANT，其他交易所的同名合约不变。两处目前提供浮盈亏，按快照内可核实的结算币价格折 USD，显示为部分贡献。
- 已配置范围读取失败、持仓快照缺失、换连接以及重复采样时保留未知。已平仓或本轮盈亏不可比时只计能核对的部分。旧快照已有的持仓按新规则归类，缺少覆盖记录的组保留未知。资产总额、资金流和出金沿用现有口径。
- 回滚版本为 v0.62.0。快照增加可选的持仓覆盖标记，旧版本可继续读取。

### 每日波动识别币安期权

- 定级 R3。持仓服务复用资产账本已保存并核验的币安只读连接，向 `eapi.binance.com` 发送固定的签名 GET 请求。[币安期权持仓接口](https://developers.binance.com/en/docs/catalog/core-trading-derivatives-trading-options/api/rest-api/trade#option-position-information-user_data)
- 「每日波动与来源」在持仓影响里单列「币安期权」。按两份快照的浮盈亏变化折算 USD，同一笔贡献只计一次。两份快照均确认空仓时，浮盈亏变化为零。平仓、到期结算和费用需要单独的流水证据，当前以有持仓快照支持的金额显示为「部分」。
- 期权实时持仓只复用当前账本句柄和本轮授权下的内存样本。重开账本或重新授权后以新的期权请求恢复。每日历史继续保存在账本快照中。
- 持仓读取和每日快照沿用现有缓存与凭据版本校验。币安、Bybit 和 OKX 的样本须在原读取所用的只读授权有效时才可作为日快照的有效样本。已明确拒权的授权重新核验通过后，以新采样恢复，落盘缓存的读取也受最近拒权时间约束。间隔内缺少可比的期权样本时显示 `—`，包括首次采样、历史快照缺失、读取失败、数据过期或换连接。折算价取通过时效校验的币安钱包明细或同一快照的独立报价证据。币安钱包明细保留实际折算价时间，包括零余额。同步失败保留的明细和过期报价视为缺汇率。期权的覆盖情况独立于其他持仓组。资产总额仍由钱包汇总计算。
- 回滚可运行 `sudo bash install.sh --version v0.167.0`，沿用原配置和数据库。旧版本会把已有的期权快照纳入「其他持仓」，重新升级后会按期权范围识别。

**Hyperliquid 的 USDC/USD 报价随快照保存**（issue #63）

- 问题：Hyperliquid 的总额由 USDC 余额按当时的 USDC/USD 报价折算，但报价只用在总额上，没有留在行里。余额明细读取失败或明细里没有 USDC 时，归因找不到兑 USD 价格，只能记为未知；而明细里的价格本身也没有独立时效。
- 做法：`sources/hyperliquid.ts` 的读取结果带回本次折算用的报价证据 `quote`：`coin`（`USDC`）、`usd`（报价，不写死 1）、`source`（`CoinGecko / USD`，或 CoinGecko 失败时的 `Coinbase / USD（获取时间）`）、`at`（报价源给出的时间；Coinbase 没有，用获取时间）、`receivedAt`（收到报价的时间）。`sync.ts` 把它存进该资产行（`types.ts` 的 `Asset.quote`），随行进入当天快照；同步失败保留旧值时连同旧证据一起保留，新读取没有报价时去掉旧证据，不会留下与余额不对应的报价。
- 归因（`daily-positions.ts`）只信 `hyperliquid` 模式行自带的证据，并且只用当前这份快照里的证据，不跨快照借用，也不拿现价回填历史；同一快照里其他交易所的 USDC 计价持仓，在本行明细没有 USDC 价格时也可以用这份已核对时效的报价。证据要通过格式校验（`quoteOf`：币种、正的有限报价、来源、可解析的两个时间），且按持仓采样时刻（`fetchedAt`，缺失时用快照时间）核对时效：报价源时间晚于收到时间不超过 60 秒、早于收到时间不超过 15 分钟，收到时间与持仓采样相差不超过 5 分钟。任一不满足就把这一行当作没有兑 USD 价格（结果为未知，不按 0 计）；证据存在且币种相符时，它代替这一行的明细价格。没有证据的旧快照和其他交易所的行沿用原来的明细口径。Hyperliquid 行带了报价而报价已不新鲜时（例如上次同步 5 分钟以后手动编辑或登记出金重写了当天快照），这一行不再改用明细价格，持仓变化显示为未知。
- 换连接、重复或倒序的采样仍不可比，有报价也不变。
- 库结构不变。行与快照的 JSON 增加可选的 `quote` 字段，旧版本忽略它；回退后旧版本会把行里的旧 `quote` 原样留着，升级回来时它因时间对不上持仓采样而不被采用。
- 测试：`test/asset-sources-hyperliquid.test.ts`「the USDC/USD quote of the total comes back with its source and times even when no detail row holds USDC (#63)」；`test/asset-sync.test.ts`「Hyperliquid keeps the USDC/USD quote of each read with its row and daily snapshot; a read without one drops it (#63)」；`test/asset-daily-changes.test.ts` 中 4 例：明细失败时按非 1 报价折算且只计一次；缺失、过期、错位或格式错误的证据保持未知，旧快照照旧；有效报价不让换连接和重复、倒序采样变得可比；证据经快照存取往返后来源与时间不变，损坏的被丢弃。

### 资产变化图下的每日盈亏柱形图（完整日变化，R2，回滚 v0.298.0）

- 资产总览的折线保留所选区间的完整走势，下方柱形图按首末可计算日单独铺开。两图按北京时间联动。上图底部的蓝线标记下图放大的区间，下图标注自己的起止日期和区间内最大的增加、减少金额。工作台没有这张柱形图，沿用平台的 `SvgPlot`。
- 口径：用 `/api/asset/history` 已返回的走势（每个日期一份快照）在页面上相减，柱高 = 当日调整后资产 − 前一日调整后资产，与「剔除出金影响」折线和「每日波动」同口径：出金加回，入金未剔除，所以不等于投资收益。
- 相邻两天估值完整时才画柱，增加用 `--positive`，减少用 `--destructive`。两份记录相隔多日时单独显示间隔和跨期差额。任一份估值缺失时跳过计算，「每日波动」仍给出已知金额并标「部分」。
- 折线按 3 天或 7 天取样时，柱形图仍按日绘制。零变化保留短线。中间没有快照、跨日后的首份快照或估值缺失导致的不可比日保留日期并画斜纹。仅一天可比时柱居中，整个区间不可比时保留上图及其日期轴，下面说明原因。
- 默认上图读末笔快照，下图读末个可计算日并标日期。点上图范围较早或较晚的快照，下图不会吸附到边界。点下图没有快照的日期，金额显示「—」，方向键移动到相邻的已有快照。
- `web/src/asset-format.ts` 的 `dailyProfitBars` 沿用原计算，`dailyBarWindow` 提取显示区间与日历缺口。测试见 `test/asset-format.test.ts`、`web/browser/asset.test.mjs`。接口和账本无变化，回退无需迁移。

### 资产走势双线对照（R2，回滚 v0.290.0）

资产总览默认看近 90 天。图上方显示区间末笔快照的表内总额、实际持有和累计出金，单位为 USD，保留两位小数。悬停、点选、方向键和 Home / End 可联动查看快照，再点同一天、按 Esc 或切换区间可退出选中状态。「查看记录」仍跳到历史记录。

蓝色实线表示表内总额，紫色虚线表示实际持有。平滑仅用于连接取样点，不产生新估值。两线的间距代表累计出金，出金变化处共同约束切线，避免首次出金前出现虚假差额。纵轴包含未取样日的极值，千位缩写损失精度时按原金额显示。原有历史接口、账本、区间变化、月度表现与年化计算保持不变。

## A-6：原表导入（A08）

原表导入面板加载失败时可以取消，下一次既定同步按原节奏恢复。预览需要完整的摘要与指纹；回包不完整时面板保留文件选择入口，用户可重选同一文件。

2026-11-16 开工。把工作台资产页「导入原表数据」搬过来：账本还是示例数据时，选一份由《资产统计.xlsx》生成的 JSON，先预览、再确认导入；导入前备份数据库。A14 不迁移（见批次表）。

- **等级 R3**（账本整体替换、数据库备份）。
- **对照的工作台代码**（`modules/asset/`，提交 `7745181`，这些文件与 `0014655` 相同）：
  - `lib/import-ledger.ts`（`importPlan`、`importLedger`）、`lib/source-ledger.ts`（`IMPORT_MAX_BYTES`、`parseSource` 及其 zod 规则）；
  - `app/api/import/route.ts`（`POST /api/import {source, apply}`）、`lib/api.ts`（请求体上限、`failure` 的报错口径）；
  - `app/import-ledger-dialog.tsx`（预览与确认弹窗）、`app/dashboard.tsx`（示例数据提示里的「导入原表数据」按钮，弹窗打开时暂停自动刷新）、`app/globals.css` 第 114 行（`.import-notice`、`.import-summary`）；
  - `scripts/import-workbook.py`（把原表转成 JSON；工作台由用户在命令行手动运行，服务端不调用它）。
- **范围**：
  - 服务端：`POST /api/asset/import`，在全局登录与页面请求标记检查之后，请求体上限 5 MB（单独放宽，其余接口仍是 16 KB）；规则照 `importLedger`：
    - 不能导入示例；
    - 同一份文件（sha256 指纹与上次导入相同）直接返回当前账本；
    - 账本已不是示例数据时拒绝（工作台判定：`source-ledger` 的 `source` 不是示例标记）；
    - 预览只返回摘要；应用时先备份数据库，再在一个事务里替换资产、写设置、把旧快照归档（`archived: true`，不进资产曲线）并写当天快照。
  - 页面：资产页示例数据提示里加「导入原表数据」，原位展开导入面板（本页的弹窗都改成原位面板），文案、摘要与按钮照工作台。
  - 脚本：`scripts/import-workbook.py` 照搬，仍由用户手动运行（需要 `openpyxl`），随安装包发布。
- **并发**：导入的预览与应用都在同步锁（`sync_locks`）里进行，同工作台 `withLock`。
  - 导入期间，A-2 的写入与 A-3 的同步取锁时得到 409「资产正在更新」；反过来，它们持锁时导入同样得到 409。
  - 写入时同样核对 `import-info`：备份与写入之间，账本被「从工作台导入」整体替换时，本次导入什么都不写（409）。
  - 页面上导入面板打开期间，跳过每分钟的自动同步（同工作台 `importOpenRef`）。
- **影响面**：
  - `src/asset/`：新增导入模块，补全 `source-ledger.ts` 的 `parseSource`，`store.ts` 加导入方法；
  - `src/http.ts`：新接口与它的请求体上限；
  - 资产页与样式、`deploy/package.sh`（打包脚本）、文档与测试。
  - 库结构不变：只新增设置键 `source-import-hash`，以及数据目录下的 `asset-backups/`（导入前的备份，只留最近 5 份）。
  - 划转、ADL、原油、期权、监控不变。
- **回滚**：
  - 代码：`sudo bash install.sh --version v0.54.0`，不用改配置。旧版本照常读取导入后的账本，归档快照沿用已有的 `archived` 口径，`source-import-hash` 旧版不读。
  - 数据（撤销某次导入，会丢掉导入之后的所有变化，见实施记录）：停服务后，用 `asset-backups/before-import-<编号>.sqlite` 覆盖 `asset.sqlite`，并删除同目录的 `asset.sqlite-wal`、`-shm`，再启动。命令写在实施记录里。


### A-6 实施记录

- **服务端**（`src/asset/source-import.ts`、`source-ledger.ts` 的 `parseSource`、`store.ts` 的 `importSource`、`src/http.ts`）：
  - `parseSource` 把工作台的 zod 规则逐条手写：未知字段丢弃、项目与类别去空白、`future`/`rowSum`/`difference` 按 `startedAt` 重算，结果按 schema 的键序构造，指纹（`sha256(JSON.stringify(解析结果))`）与工作台对同一文件算出的相同；起始快照、行合计、三条必有资产等台账规则与报错原文照搬。
  - `importPlan` 照搬（只把「现在」改成注入的时钟）：保留已同步的交易所余额、手动修改与当前汇率。
  - 接口 `POST /api/asset/import`，请求体 `{generation, source, apply, fingerprint?}`，多余字段 400。预览返回 `{preview: true, summary, fingerprint}`；应用与「同一份文件已导入」返回账本视图加 `{preview: false, alreadyImported, import: {summary, backupName} | null}`（账本视图本身已有 `summary`，导入摘要放在 `import` 下）。
  - 报错：超过 5 MB 413「导入文件不能超过 5 MB」；格式不对 400 `invalid_input`；示例文件、账本已有原表数据等工作台的拒绝 400 `asset_rejected`（原文）；账本版本有变 409 `reimported`；文件与预览时不同 409 `import_changed`；锁被占 409 `busy`；备份失败 503 `backup_failed`。
  - 备份：`<数据目录>/asset-backups/before-import-<uuid>.sqlite`。目录 0700（不能是符号链接，已存在而权限更宽时收紧到 0700），先以 0600 独占创建临时文件 `.partial-<uuid>.sqlite`，再用 node:sqlite 的在线备份 `backup()` 从单独的只读连接一步复制完（`rate: -1`；复制在线程池里进行，事件循环照常运转，ADL、划转等循环不被卡住；分步复制时别的连接在两步之间写一次源库就会从头重来，写得频繁时没有上限，审查实测 24 MB 的库每 5 毫秒写一次 8 秒都没完成），复制件改为普通日志模式（单个文件，没有 -wal/-shm），`PRAGMA quick_check` 通过并 fsync 后才改名为正式的 `before-import-<uuid>.sqlite`，再对目录 fsync；任一步失败删掉临时文件、返回备份失败，账本不动。进程在复制中途退出留下的 `.partial-*` 不算备份、不占保留名额，下一次导入备份前清掉。导入在备份完成后才进入写入事务。导入成功后只保留按修改时间最新的 5 份 `before-import-*.sqlite`，更早的删除（目录里其他文件不动；导入失败时不清理）。
  - 写入在同步锁租约的事务里：再核对 `source-ledger` 仍是预览时那份、`import-info` 未变（`lease.write`），然后替换资产、写 `source-ledger`、`source-import-hash`、`fx`、`fx-status`、`last-attempt='0'`，旧快照与示例的原表期全部归档为 `archive-<批次>-<序号>`，最后用 `saveSnapshot` 写当天快照。
- **页面**（`web/src/AssetImport.tsx`、`AssetPage.tsx`、`asset.css` 末节）：示例数据提示文案与「导入原表数据」按钮照工作台；点开后在提示下方原位展开面板，标题、说明、文件框、摘要块、帮助文字、「取消 / 导入并保留已有修改」照 `import-ledger-dialog.tsx`；客户端先查 5 MB 与 JSON 格式。请求走页面的写入器（同一时间只有一个写入或同步，401 回登录，409 与 5xx 后重读账本），超时按连接接口的 60 秒。面板挂载期间跳过自动同步、「刷新资产」按钮置灰（`web/src/asset-import-gate.ts`：面板挂载时占用、卸载时释放，所以关闭、切到别的标签、账本不再是示例而收起，任何一种离开都恢复同步；切换标签与打开交易所连接时面板关闭）。成功与重复导入的提示条文案照工作台的 toast。
- **脚本**：`scripts/import-workbook.py` 照搬，只加了头部说明、缺参数时的用法提示，默认输出改为当前目录的 `imported-ledger.json`（工作台写进自己源码树的 `lib/`）。随安装包发布到 `<安装目录>/current/scripts/`（默认安装目录 `/opt/trading-platform`，页面上按这个口径写），服务端不调用：它要 `openpyxl`，服务器上没有也不该为此装；用户复制到自己电脑上运行，再在页面选择输出文件。
- **与工作台的差异**：
  - 应用必须带预览返回的指纹，文件在预览后变了就 409（工作台只凭重新发送的内容）；
  - 备份用 node:sqlite 的在线备份分步复制并做完整性检查，目录 `asset-backups/`，只留最近 5 份（工作台 `db.backup()` 到 `.data/backups/` 后再 chmod，不清理）；备份失败明确 503 且不写入；
  - 写入事务里再核对一次源账本与 `import-info`，挡住备份与写入之间的「从工作台导入」；
  - 请求体字段严格校验；弹窗改为原位面板；面板里多一行说明导入文件从哪来。
- **撤销某次导入**（默认目录，root 执行）。注意：用备份覆盖会回到导入前的那一刻，导入之后的所有变化都会丢掉，包括同步来的余额、交易所连接与凭据的增删、出金与资金流登记、手动修改；只在导入本身有误、且之后没有需要保留的变化时这样做：
  ```bash
  systemctl stop trading-platform
  cd /var/lib/trading-platform
  cp asset-backups/before-import-<编号>.sqlite asset.sqlite && rm -f asset.sqlite-wal asset.sqlite-shm
  chown trading-platform: asset.sqlite && chmod 600 asset.sqlite
  systemctl start trading-platform
  ```
- **备份实测**（本机，Node 24.15，49 MB 的库，一步复制含完整性检查，各 3 次）：无并发写入 0.23–0.32 秒，期间 5 毫秒定时器最长间隔 8–21 毫秒；另一连接每 5 毫秒写一次时 0.29–0.45 秒完成（期间写入 32–57 次照常提交），最长间隔 17–35 毫秒（含主线程上的 quick_check 与这些写入本身）；备份文件均为 0600。对照：同一库用 `VACUUM INTO` 要 0.25–0.39 秒且全程阻塞事件循环；分步复制（每步 256 页）在持续写入下 20 秒内完成不了（测试里改回分步复制即超时失败）。
- **只靠浏览器验收、与工作台相同的行为**：
  - 自动同步暂停的判断接在 `AssetPage.tsx` 的 refresh 回调里（`startRefreshLoop` 的定时器直接调用它），这段接线没有单元测试，靠替身后端浏览器走查验收（面板一直打开 66 秒无自动同步；切到别的标签后 60 秒时同步照常发出）；`asset-import-gate.ts` 的占用与释放有单元测试。
  - 关掉面板后不立即同步，要等下一次每分钟的定时器或页面事件（重新可见、聚焦、恢复联网）才同步，与工作台相同。
- **测试**：`test/asset-source-import.test.ts`（解析规则；预览不写；应用后的资产、设置、归档与当天快照，备份文件权限与内容；同一文件再导入；示例文件、已有原表数据、指纹不符、缺指纹、多余字段的拒绝都不写；备份目录不可用时不写且锁已释放；锁被占时预览与应用都 409；导入与编辑同时发起时编辑被拒；HTTP 的登录顺序与页面标记 403、5 MB 上限、其余接口仍 16 KB、各类报错码；备份之后、写入之前发生工作台重新导入、`source-ledger` 被改、租约过期时都不写入；约 24 MB 的库备份期间事件循环持续运转、已存在目录被收紧、只保留最新 5 份；另一连接持续写源库时备份仍在限定时间内完成、事件循环在转、残留的 `.partial-*` 被清掉、复制失败不留临时文件；页面同步暂停的占用与释放，含 StrictMode 的挂载、卸载、再挂载）。`deploy/test-install.sh` 加了发布包含转换脚本的检查。页面在替身后端走了一遍 1280 与 390 宽度：坏文件报错、预览摘要、取消、确认导入后提示消失并生成备份，面板打开期间没有同步请求。

币安链上折价扫描复用本账本已保存的只读连接，以签名 GET 验证 API 权限、可充值的币链及该网络的默认充值地址。报价使用链上只读模拟的收款余额增量；账本余额、充值地址和签名不进入行情 IPC、通知或展示。见[链上折价套利](chain-arb.md)。

## DEX 价差账号去重并入资产总计（v0.110.0，R2，回滚版本 v0.109.0）

将 DEX 价差模块中录入的场所账户（Lighter 主网、Lighter RH、Entropy）经跨场所去重后纳入资产总计、分交易所合计、日快照、资产变化走势与每日波动归因，不将其列入「交易所连接」待连接卡片、`/api/asset/positions` 持仓页或 `/api/asset/fills` 成交页。

- **账户来源与隔离**：`src/service/main.ts` 在连接 DEX 服务后向 `createAssetStore` 注入 `dexAccounts: () => dex.client.accounts()`，经本机 UNIX socket 只读端点 `GET /dex/v1/accounts` 获取 `DexAccountsState`（与 DEX 引擎 `accountSource()` 同源，`live-keys.json` 优先于 `keys.env` 录入）。应答仅含 `{ accounts: { lighter?, rh?, entropy? }, problem }`，不含私钥或 `apiKeyIndex`；未传 `dexAccounts`（例如未启用 DEX socket 的环境）时完全跳过，执行面仍不导入 `src/varlighter/**`。
- **账本与统计模型**：`Asset['mode']` 新增 `'dex-spread'`，`EXCHANGE_NAMES` 新增 `'dex-spread': 'DEX 价差'`，以单行聚合记录在资产明细中（`project: 'DEX 价差'`、`kind: '资产'`、`status: '只读同步 · N 个账号'`）。不修改 `Ledger['connections']`、`asset-values.ts` 的 `EXCHANGE_MODES` 与 `configuredExchanges` 签名；原表导入的 `importPlan` 通过 `syncedDex` 保留已同步的 DEX 价差行。
- **跨场所去重与估值（`src/asset/sources/lighter-account.ts`、`src/asset/dex-spread.ts`、`src/asset/sync.ts`）**：
  - **Lighter 主网（`lighter`）**：无需跨场所去重；只读请求 `https://mainnet.zklighter.elliot.ai/api/v1/account?by=index&value=<id>&active_only=true`（独立 60 秒限流冷却），只解析 `accounts[0].total_asset_value`（不回退读取实盘保证金字段 `collateral`）并按 USDC/USD 汇率折算美元。
  - **Entropy（`entropy`）**：与资产页 `hyperliquid` 连接的 `walletAddress`（或断开保留旧值时的 `dex-dedup-identities.hyperliquid.walletHash`）去重；不重复时复用 `sources.syncHyperliquid`。若已保存的 `hyperliquid` 凭据密文损坏，保守拒绝计入 Entropy 并报错。
  - **Lighter RH（`rh`）**：双重去重——第一道零请求比对本轮 `rh-lighter` 同步产出的 `rhLighterAccountIndices`（复用 `rh-lighter.ts` 30 秒快照缓存）或已保存 `indexHashes`；未命中时第二道调用 `syncRhLighterAccount`（与 `rh-lighter.ts` 共享 `rhLighterCooldown` 60 秒限流冷却），核对返回 `l1Address` 与资产页 `rh-lighter` 钱包是否同 L1 地址。未重复时以 USDG 按 1:1 计美元；若 `rh-lighter` 凭据密文损坏，保守拒绝计入 Lighter RH。
  - **原子防双算与竞态保护**：在 `sync.connect` 连接 `hyperliquid` 或 `rh-lighter` 时，于同一 SQLite `commit()` 事务内调用 `pruneDexSpreadOnConnect` 立即剔除重复的 DEX 价差子账号（若剩余 0 个则整行删除）并同步更新当日快照；`sync.refresh` 写入前二次核对 `hyperliquid` / `rh-lighter` 密文未在并发期间变动。
- **零明文持久化与故障保留**：`settings['dex-spread-accounts']` 与 `settings['dex-dedup-identities']` 仅保存带域前缀的 SHA-256 指纹（`hashAddress`、`hashRhIndex`、`hashLighterIndex`）；资产行 `details`、错误提示、接口应答与日志均不写入或回显明文钱包地址、L1 地址或账户编号。DEX 服务异常或 `problem !== null` 时整行保留旧值并记为「同步失败 · 保留旧值」（无旧行时不新建）；部分待保留账户拉取失败时，若该账户此前已有旧值则沿用旧值并记为「部分账号未更新 · 保留旧值」，若为首次同步即失败（或受 `hyperliquid` / `rh-lighter` 密文损坏保守拒绝影响）则整行估值置为 `null` 并记为「部分账号估值缺失」；待同步账户经去重或移除清零时删除 `dex-spread` 行。
- **验证与回滚**：测试见 `test/asset-sources-lighter-account.test.ts`、`test/asset-dex-spread.test.ts`、`test/dex-service.test.ts` 等；不改动 SQLite 表结构、`config.json` 与 `install.sh`，回滚至 `v0.109.0` 只需停止服务并回退版本，旧版本忽略 `settings` 中的新增键。

## 修为境界（v0.120.0，R1，回滚版本 v0.119.0）

资产总览的汇总格下方加一条「修为境界」，按《仙逆》王林的境界路线，把资产规模对应到一个境界，并显示到下一境的进度。只是展示，不改接口、库结构、配置和任何计算口径。

- **依据金额**：表内总额（实际持有资产 + 累计出金）× 当前 USD/CNY 汇率，即总览第一格里的「折合人民币」。出金是已经赚到手的修为，不因取出而跌境。估值不全时照算已知金额，并标「部分估值」。
- **境界与门槛**（人民币，达到门槛即入该境；每境约 3–5 倍）：

  | 阶段 | 境界与门槛 |
  | --- | --- |
  | 第一步 | 凝气一至十五层（0 起，十五层 8.5 万）、筑基 10 万、结丹 50 万、元婴 200 万、化神 1000 万、婴变 3000 万、问鼎 1 亿 |
  | 第二步 | 阴虚 3 亿、阳实 10 亿、窥涅 30 亿、净涅 80 亿、碎涅 150 亿 |
  | 第三步 | 空涅 300 亿、空灵 500 亿、空玄 1000 亿、空劫 2000 亿、金尊 5000 亿、天尊 1 万亿、踏天 3 万亿（顶，无下一境） |

  凝气十五层门槛：0、0.2、0.5、0.8、1.2、1.6、2、2.5、3、3.6、4.3、5、6、7、8.5 万。总额为负时显示「凡人 · 尚未入道」。原著里的「天人五衰」是渡劫而不是境界，按资产规模没有对应，不放进阶梯。
- **进度**：当前境界门槛到下一境门槛之间按线性比例，显示「距 <下一境> 还差 ¥…」。金额以万、亿为单位显示。
- **实现**：境界表与计算在不依赖 DOM 的 `web/src/asset-cultivation.ts`，测试 `test/asset-cultivation.test.ts`；页面在 `AssetPage.tsx` 的 `Overview` 汇总格之后渲染，进度条用原生 `<progress>`（CSP 不允许 `style=`），样式写在 `asset.css` 末尾《修为境界》。工作台没有对应页面。
- **回滚**：回到 v0.119.0，无需迁移。

## Variational 复用共享会话（v0.163.1，R3，回滚版本 v0.162.1）

2026-12-03 用户决定：资产账本中的 Variational（Var）直接复用全局共享的 `variationalSession`（`monitor-variational-session.json`，与原油行情监控、DEX 价差及原生跨所共用同一份本机 0600 会话，支持 `vr-ll-token` 自动续期），统一在一处填写与续期。

- **可见行为**：
  - 资产页「交易所连接」的 Variational 卡片改为展示共享会话状态，按钮为「配置共享会话 / 管理共享会话」；点击展开共享 `VariationalSessionForm`（`vr-token`、`vr-ll-token`、「立即续期」、「刷新配置」、「移除 token」）。
  - 保存、续期或移除共享 Var 会话时，资产账本的余额同步、持仓读取与监控/DEX 价差/原生跨所实时联动，并在资产页/原油监控/原生跨所任一入口变更后自动作废受影响工作区的在途及已缓存读取。
  - 原先在资产页独立连接 Variational 的入口（`POST /api/asset/connections`、`POST /api/asset/connections/delete` 传 `exchange: 'variational'`）在共享会话启用时明确拒绝（400），不再读写 `asset.sqlite` 的独立 `variational` 凭据。
- **后端与隔离（`src/asset/types.ts`、`ledger-read.ts`、`sync.ts`、`store.ts`、`positions-service.ts`、`service/main.ts`、`http.ts`）**：
  - `src/asset/types.ts` 定义纯类型结构接口 `AssetVariationalSession` / `AssetVariationalSessionView` / `AssetVariationalStatus`（由 `sync.ts` 与 `store.ts` 重导出），`src/service/main.ts` 在 `createAssetStore` 时注入由全局 `variationalSession` 适配的共享会话句柄（满足 `sync.ts -> ledger-read.ts` 单向零循环架构约束）。
  - `src/asset/ledger-read.ts` 中的 `readLedger` / `currentLedger` 在共享会话启用时忽略 `asset.sqlite` 中可能遗留的 `connections(exchange='variational')` 行，严格以共享会话磁盘状态（`tradingView()`）为准；并在 `status === 'expired' | 'rejected'` 或 `sessionRevision` 换代时准确更新报错与清理过期错误。
  - `syncSharedVariationalSource` 在有效会话下按需新建或接管 `var` 行并记录 `sessionRevision`，在 `lease.write` 提交前复核 `configured` 与 `credentialVersion`（自动续期同钱包允许写入，切钱包或移除则丢弃）；401 报错触发 `report(rev, 'rejected')` 唤醒后台自动续期，且旧 token 失败不会覆盖已更新的 `revision`。
  - `positions-service.ts` 将共享 Var 缓存键和每日快照 `generation` 绑定于 `credentialVersion + addressMasked`（不绑定单小时 `vr-token`），`vr-ll-token` 续期不打断每日持仓归因；移除或失配时立即作废缓存并返回未配置。
  - `src/http.ts` 新增登录与 `x-pa-executor` 鉴权后的 `/api/asset/variational/session`（GET/POST）、`/refresh`、`/remove` 路由，位于 `ASSET_WRITES` 错误映射之外以原样透传 `ContractError`（含 `409 session_conflict` / `409 account_busy` 等）。
- **失败路径与回滚**：
  - 保存/移除共享会话成功后的即时账本同步与断开标定为 best-effort（账本未导入、只读或锁忙时不影响会话接口返回，下一轮同步会自动对齐）。
  - **回滚**：`sudo bash install.sh --version v0.162.1`。无需迁移配置或库结构：`asset.sqlite` 表结构不变，`monitor-variational-session.json` 格式不变；回退后资产页回到按 `asset.sqlite` 的 `connections` 表独立保存 `vr-token`。
- **本次不做（登记）**：工作台导入（`src/service/import-monitor-variational.ts`）仍仅导入 `vr-token`，不导入 `vr-ll-token`；`asset.sqlite` 的 `connections` 表不再删除或迁移历史上已有的 `variational` 行，仅在共享模式下忽略。

## 实时持仓查询参数与只读令牌开放（v0.178.0，R3，回滚版本 v0.177.0）

- `GET /api/asset/positions` 新增可选查询参数 `exchange`（取值同 `POSITIONS_EXCHANGE_IDS`，只读取并刷新单个交易所，不驱逐其他已配置交易所缓存）与 `wait`（`0` 立即返回缓存、`1` 在冷缓存或过期时最多等待 12 秒待本轮刷新完成后返回二次只读快照，且响应客户端断连而不中止后台共享刷新）。网页会话默认 `wait=0` 保持原非阻塞行为；带 `portfolio` 范围的只读接口令牌默认 `wait=1`，经 `readTokenAssetPositionsView` 显式白名单投影剔除 `revision`、自定义账户名、`positions[].id` 与 `cycle.evidence` 后再统一打码。其余 `/api/asset/*` 接口仍对只读令牌返回 403。详见 [mcp.md](mcp.md) 第 9 节。

## EVM 钱包地址资产扫描（Zerion，v0.247.0，R3，回滚版本 v0.246.0）

2026-12-09 用户决定：资产账本增加 EVM 地址的资产扫描。数据源用 Zerion 免费档（Developer，需注册免费 API Key），链为 Ethereum、Base、Arbitrum、BNB Chain，支持多个地址。工作台没有对应功能。

**行为**

- 资产页「交易所连接」下新增「EVM 钱包」一节：先保存 Zerion API Key，再添加地址（最多 10 个，各自命名，可改名、删除）。全部地址汇总为资产明细里的一行（`mode: 'evm-wallet'`，项目名「EVM 钱包」），明细按「地址名 / 链 · 钱包或协议 · 类型」展开，计入资产总计、日快照、走势与每日波动。
- 读取 `GET https://api.zerion.io/v1/wallets/<地址>/positions/?currency=usd&filter[positions]=no_filter&filter[chain_ids]=ethereum,base,arbitrum,binance-smart-chain&filter[trash]=only_non_trash&sort=value`，`Authorization: Basic base64(<key>:)`。若返回 `links.next`（支持同源绝对链接、相对路径或 `{href}` 对象，空白串视作无下一页，校验时忽略地址大小写与末尾斜杠），仅跟随同源同地址路径且无鉴权信息的链接，页数上限 100 页，遇归一化后重复 URL 即中止。单页响应直接按口径解析不做跨页去重；多页响应先按四链与显示/垃圾标志过滤，再仅跨页按 `type` 和 `id` 比对解析后仓位去重。跨页重复内容冲突、多页保留记录缺身份、空页仍带下一页或原始条数超限时拒绝覆盖现有快照。[接口文档](https://developers.zerion.io/api-reference/wallets/get-wallet-fungible-positions)
- 估值口径：总额为各项 `value`（USD）之和，`position_type: 'loan'` 的借款按负数计入（Zerion 返回正值，文档要求自行扣减）。`value` 为 `null`（Zerion 没有可靠价格）的项只列数量、单价与估值记 0，不计入总额，也不把该地址标为估值缺失。`flags.displayable === false` 与四条链之外的项丢弃。垃圾代币由接口默认的 `only_non_trash` 过滤。每个地址的明细最多保留估值绝对值最大的 200 项，其余合并为一行「其余 N 项」。估值时间从本轮第一页请求开始计算。
- 每个地址成功读取后约 30 分钟再自动读取。资产每分钟同步时按到期时间从早到晚串行读取，右上角「刷新资产」沿用这个间隔。10 个地址全天正常自动读取约 480 次，手动更新、添加和失败重读另计。各套餐的实际配额以响应头和后台为准。按 [Zerion 限频说明](https://developers.zerion.io/rate-limits)，仓位明细的 `no_filter` 属于高级请求，共享套餐月配额的 25% 子额度。即使日配额尚有剩余，明细也可能返回 429。
- 手动更新（2026-12-10，R3，回滚版本 `v0.253.0`）：在「EVM 钱包」卡片右上角提供「立即更新」（刷新全部地址），每个地址卡片提供「更新」（只刷新该地址），调用 `POST /api/asset/evm-wallets/refresh`（`{generation}` 或 `{generation,id}`），跳过 30 分钟等待立即向 Zerion 读取并更新账本与当日快照，成功后重新按 30 分钟排下一次自动读取。为防连点与保护配额：单地址 10 秒内重复手动刷新返回 409 `cooldown`（全部刷新时自动跳过 10 秒内刚更新的地址，若全部地址都在 10 秒内则返回 409）；处于 429 限流退避期内拒绝手动刷新（409 `rate_limited`），更换 Zerion Key 后立即解除退避与冷却。冷却与 429 窗口独立存于 `settings['evm-wallets-cooldown']`，不改库结构与旧版 `evm-wallets` 视图字段。
- 与其他连接不去重：同一地址在 Hyperliquid、Lighter、Aster 里的资金存在各自的合约或 L1 账本里，不在这四条链的钱包余额和协议仓位里重复出现。若 Zerion 把某个已单独连接的场所识别为协议仓位，会重复计入，届时按协议名排除（登记，未实现）。

**存放**

- API Key 加密存 `connections(exchange='zerion')`，内容 `{apiKey}`；每个地址加密存 `connections(exchange='evm-wallet:<编号>')`，内容 `{walletAddress}`。密钥与算法同现有连接（`credentials.ts`）。
- `settings['evm-wallets']` 存 `{wallets:[{id,name,label,value,details,updatedAt,lastSync,nextAttemptAt,error}], key:{label,error,lastSync}}`，`label` 是地址或 Key 的末 4 位，不存完整地址和 Key。接口、日志与报错不回显完整地址和 Key；报错只用本模块内的固定文案。
- 库结构不变，不改 `config.json` 与安装脚本。

**接口**（都要登录，POST 沿用页面请求标记与严格字段校验，成功返回账本视图。下表仅列业务字段，另须附本页读取的 `generation`）

| 接口 | 输入 | 规则 |
| --- | --- | --- |
| `POST /api/asset/evm-wallets/key` | `{apiKey}`（8–256 位可见 ASCII） | 先用该 Key 请求一次 `GET /v1/chains/` 验证，401 时拒绝且不保存；保存后所有地址立即到期 |
| `POST /api/asset/evm-wallets/key/delete` | `{}` | 删除 Key，地址与旧值保留，状态记「已断开，保留旧值」 |
| `POST /api/asset/evm-wallets/add` | `{id:UUID,name:1–40,walletAddress}` | 已有 Key，地址不重复且未满 10 个。保存前实读，202/503 按 `Retry-After` 最多再试两次，仍未就绪保存为待估值并在 1 分钟后重读。401、400 或限流后仍读不到时拒绝添加。首次进入或仍在共享冷却中均返回 409 `rate_limited`，页面回读冷却时间，保留表单供稍后重提 |
| `POST /api/asset/evm-wallets/edit` | `{id,name}` | 只改名 |
| `POST /api/asset/evm-wallets/delete` | `{id}` | 删除地址及其估值；删完最后一个时删除汇总行 |
| `POST /api/asset/evm-wallets/refresh` | `{}` 或 `{id}` | 跳过 30 分钟自动间隔手动读取全部或单个地址并更新当日快照；单地址 10 秒防连点（409 `cooldown`）、429 退避期内拒绝（409 `rate_limited`）；沿用 2 秒间隔、40 秒总预算与写回密文核对 |

账本视图 `/api/asset/ledger` 增加 `evmWallets: {key:{configured,label,error}, wallets:[{id,name,label,value,updatedAt,lastSync,nextAttemptAt,error,summaryOnly?}], limit:10, intervalMinutes:30, rateLimitedUntil?}`。

**影响面**

- 新增 `src/asset/sources/zerion.ts`（读取与解析）、`src/asset/evm-wallets.ts`（状态读写、汇总、到期判断）；改 `types.ts`、`validation.ts`、`sync.ts`（接口处理与同步内的到期读取）、`store.ts`、`http.ts`、`views.ts`、`ledger-read.ts`，以及按 `'dex-spread'` 的做法补齐各处对 mode 的判断（`source-import.ts` 原表导入保留该行，`asset-format.ts` 文案）。
- 页面：`web/src/AssetConnections.tsx` 及其表单、样式。
- 汇总行不进 `Ledger['connections']`、`EXCHANGE_MODES`、持仓页与成交页，做法同 DEX 价差行。
- 新增对 `api.zerion.io` 的出站请求，地址会发给 Zerion。划转、执行、行情、其他模块不变。

**失败与并发**

- 单个地址读取失败时保留该地址旧值并记原因，汇总行标「部分地址未更新 · 保留旧值」。地址从未读到过值时汇总行估值为空并标「部分地址估值缺失」。HTTP 202 与 503 均按准备中（`preparing`）处理，按 `Retry-After` 在 10 秒至 5 分钟后重读，避免将空 202 当作有效零值或格式错。401 记到 Key 上并停止本轮其余读取，30 分钟后或换 Key 后重读。400（拒绝）与数据格式/校验异常（`invalid`，附固定中文细分原因，不含 Key/地址/上游正文）均按 30 分钟退避，防止损坏或结构异常地址每 5 分钟高频重打耗尽配额。网络错误与其他 5xx 为 5 分钟。429 处理见下文，地址间隔仍为 2 秒。
- 读取在同步锁之外的等待期间，Key 或地址可能被换掉或删除。写入时在租约事务里重新读当前的 `connections` 与 `evm-wallets`，只合并密文未变的地址，且 Key 密文须与读取时相同，否则丢弃结果（同 Aster 多账号的 `mergeAsterRefresh`）。
- 请求 15 秒超时、不跟随重定向、应答上限 8 MB；一轮同步里 EVM 读取总预算 40 秒，超出的地址留到下一轮。

**从工作台导入**：重新「从工作台导入」会整体替换账本与连接，EVM 地址与 Key 需重新添加（工作台没有这项数据）。原表导入保留该行。

**回滚**：`sudo bash install.sh --version v0.246.0`，不用改配置。旧版本忽略 `evm-wallets` 设置与新的连接行；汇总行的 `mode` 旧版本不认识，按非交易所行显示并保留最后一次估值，可在页面上手动编辑或忽略。升级回来后连接与地址照常可用。

**待实测**：Zerion 免费档的实际日配额与 25% 高级请求上限、`GET /v1/chains/` 对无效 Key 是否回 401，需用真实 Key 验证后回填到 [live-results.md](live-results.md)。

**实际做法（回填）**：与上文一致，以下是实现时补充或细化的地方。

- 添加地址先查名称、重复与 10 个上限，再实读；写入时在同一事务里重核 Key 密文、编号、名称、上限和当前 `connections` 里的重复地址，实读等待期间的竞争写入不会被迟到结果覆盖。202/503 时按 `Retry-After`（钳在 1–12 秒）最多再等两次。
- 失败后的重读时间另有两条：400（Zerion 拒绝请求）30 分钟；401 时 Key 记错误，本轮停止，失败的地址也按 30 分钟后重读，换 Key 会让全部地址立即到期。Key 密文解不开时记固定错误并把全部地址退避 30 分钟；单个地址密文解不开时只给该地址记固定错误并退避 30 分钟。两者都不回显秘密材料，也不中断其他数据源。
- 删除 Key 后 `evmWallets.key.label` 保留原尾号（`configured: false`），便于看出断开的是哪个 Key。
- 账本视图未导入时 `evmWallets` 为 `null`；已导入但还没有 Key 和地址时是空视图（`configured: false`、`wallets: []`）。
- 汇总行在资产明细里的过期提示阈值为 45 分钟（交易所行仍按原阈值），因为地址本身 30 分钟才读一次。后端日快照的完整性判断也从单一常量使用 45 分钟，每日波动因此不会把正常 30 分钟样本误判为部分数据。页面对 `/api/asset/evm-wallets/*` 的写入超时为 60 秒（添加时可能等 Zerion 准备数据）。
- `SyncContext.evm` 可注入请求间隔、总预算与等待函数，测试用它缩短时间；生产取默认的 2 秒、40 秒。自动同步在 429 退避期（`rateLimitedUntil`）内不请求任何地址，被中止的一轮剩下的地址不会继续消耗请求。
- 演示脚本 `scripts/asset-demo.ts` 带 Zerion 替身：Key 含 `fail` 时回 401；地址以 `503` 结尾时一直回 503（准备数据中）；其余地址返回一组固定仓位（含一笔借款与一个无价代币）。演示和测试都不访问 `api.zerion.io`。
- 测试：`test/asset-sources-zerion.test.ts`（解析与报错文案）、`test/asset-evm-wallets.test.ts`（接口、到期与间隔、退避、原表导入保留、HTTP 登录与校验、不回显完整地址与 Key；用受控 Promise 暂停真实读取，覆盖同地址竞争添加、换 Key、删最后一个地址、删 Key、同编号密文替换，以及 Key 和地址解密失败），`test/asset-values.test.ts` 与 `test/asset-daily-changes.test.ts` 覆盖 45 分钟时效和日报完整性，`test/asset-format.test.ts` 补了该行的文案。

### Zerion 限流时按链更新净值（2026-12-21，R2）

- 只读明细首次收到 429 时，先检查组织日、月剩余额度，以及免费组织 IP 名额。日或月剩余为零，或 IP 名额已满且 `Retry-After` 与 IP 重置时间相符时停止本轮。取对应的重置等待与 `Retry-After` 的较大值，至少等 30 分钟，日与 IP 最多 24 小时，月最多 31 天。月额度用完但缺少等待信息时先等 1 小时。只凭 429 无法断定是哪项额度用尽。
- 其余 429 仅在首轮、服务端等待不超过 30 秒且预算允许时再读一次。至少等 2 秒，未给时间时等 3 秒。每秒额度明确为零时遵守秒级重置时间并重试原明细。否则改读 [标准 Portfolio](https://developers.zerion.io/api-reference/wallets/get-wallet-portfolio) 的 `GET /v1/wallets/<地址>/portfolio?currency=usd&filter[positions]=no_filter`，仍包含 DeFi。沿用同一域名、密钥、超时、应答大小和不跟随重定向的限制。
- 标准接口返回全链数据。估值时间取发起请求时刻（L049）；接受缺失、`null` 或空数组 `errors`，非空 `errors` 拒绝。核对地址、仓位总值、全链合计与类型分布：全链合计须与 `total.positions` 误差不超过动态舍入容差（`max(0.02, min(0.50, (链数 + 类型数) * 0.005))`）；因 Zerion 的 `positions_distribution_by_type` 可能不含 `reward`/`investment` 等未归桶 DeFi 仓位，允许 `byTypeNet <= total.positions + tol`，同时强制 `borrowed` 与 `wallet` 字段存在且为有限数，存在超过 `2 * tol` 的借款时要求 `total.positions < positiveByType - tol` 且链分布非空，防止将未扣借款的总额误作净值。只计入指定四链，链净值直接记入，不再扣第二次借款。无法核对时保留旧值和原时间。成功时标记 `summaryOnly` 并以链净值替换代币明细，保留另计的 Cap YT 奖励。任一地址按链汇总时资产行记 `evmSummaryOnly`，涉及该行的每日波动只比较行总额，避免把明细切换算成代币变动。
- 进入按链汇总后同一 Key 的其余地址、手动更新和添加共用 6 小时窗口，成功读取不顺延。一般限流因等待过长、预算不足或当轮补读仍失败而未能切换时，也会为其余地址保留标准接口窗口。窗口结束后下次读取再试明细。单个地址标准汇总无效或被拒绝时不再在批次中途清空共享窗口（避免其他地址随即打回限流的明细接口触发 60 分钟乒乓循环），仅当所有已保存地址均处于标准汇总拒绝/无效状态（或首次添加且尚无已保存地址）时才退出该窗口。
- 持续 429 停止整轮，共享退避按 5、10、20、40、60 分钟递增，服务端要求更久时延长到指定时间（一般限流最多 24 小时）。后续每次只探测一次，成功后重置计数。自动、手动、添加均遵守冷却。页面停用相应按钮，展示每个地址自己与共享冷却中更晚的时间，不改库内排序。换 Key 清空窗口。
- 沿用 `evm-wallets-cooldown` 设置，增加可选 `limitedRounds` 和 `portfolioUntil`。2026-12-23 修复（R2，回滚版本 `v0.358.1`）不改库结构与前端视图字段，可无损回滚至 `v0.358.1`；旧版保留最近估值与按链明细直至重读成功。真实配额和按链净值仍需[实测](live-results.md)。

### Cap YT 累计 `$CAP` 计入 EVM 钱包（R2，回滚版本 v0.265.2）

2026-12-11 用户决定：资产里加上 Cap Pendle `YT-stcUSD` 已累计、尚未到账的 `$CAP` 奖励（Zerion 看不到这部分）。

- **口径**：每个 EVM 地址取 Cap YT 模块（[cap-yt.md](cap-yt.md)）快照里该地址的 `accruedCap`（官方整点快照 + 线性外推到当前，与 Cap YT 页同口径），乘以 Cap YT 的 `$CAP` 现价，计入该地址估值与「EVM 钱包」汇总行，明细在该地址最前面加一行「CAP · Ethereum · Cap Pendle YT · 累计 $CAP 奖励」。没有价格时沿用上次价格；从未有过价格时只列数量、估值记 0、不计入总额（同 Zerion 无价项）。累计为 0 且从未有过奖励的地址不加这一行。
- **刷新**：资产每次同步（约每分钟）读一次 Cap YT 的内存快照（`feed.view({ touch: false })`，不触发 Cap YT 活跃轮询、不发请求），数量或价格有变化、或距上次写入超过 5 分钟才写库；Zerion 30 分钟一次的重读不会覆盖它。Cap YT 未启用、**最近一次 Cap 官方接口读取失败**（此时持仓冻结，不再外推）、或某地址不在 Cap YT 的钱包列表里时，保留该地址上次的奖励值；保留超过 45 分钟（与 EVM 行时效同阈值）时，汇总行在下一次重建（最迟随 Zerion 重读）时标「部分地址未更新 · 保留旧值」并报「<地址名>：Cap YT 累计 $CAP 未更新 · 保留旧值」。「交易所连接 → EVM 钱包」卡片里的地址估值仍只是 Zerion 估值，不含 `$CAP`（登记，未改）。
- **存放**：`settings['evm-wallets']` 每个地址新增可选字段 `capReward: {quantity, price, at}`；账本视图 `evmWallets.wallets[]` 不返回该字段。库结构、`config.json`、安装脚本不变。
- **接线**：`createAssetStore({ capRewards })` → `SyncContext.capRewards` → `syncEvmCapRewards`（`sync.ts`，与其他数据源并行、在租约事务里按当前状态合并）。资产库先于 Cap YT 打开，`main.ts` 用 `capYtRef` 延迟绑定 `openCapYt(...).capRewards()`。
- **回滚**：回到 v0.265.2 即可；旧版忽略 `capReward` 字段，下一次 Zerion 读取或 EVM 写入时汇总行恢复为不含 `$CAP` 的值。
- **测试**：`test/asset-evm-wallets.test.ts`（汇总计值、无价、未估值地址、`nextEvmCapReward` 保留规则；同步多轮更新、Zerion 重读不覆盖、Cap 数据缺失时保留、日快照包含、视图不暴露字段）。

### 日报单事务快照读取 `dailyReportSnapshot()`（#210，2026-12-19，R2）

- **动机**：日报采集此前依次分别调用 `state()`、`ledger()`、`dailyChanges()`，在并发替换导入换代期间可能把两代账本混入同一份日报净值事实。
- **实现（`src/asset/store.ts`、`src/service/domain-assembly.ts`、`src/service/daily-report-wiring.ts`）**：`AssetStore` 新增 `dailyReportSnapshot()`，通过 `cachedSnapshot('dailyReport', ...)` 在单次同步 SQLite 只读事务（`BEGIN` ... `COMMIT`）内一次性读取 `{ state, ledger, dailyChanges }`，保证三份视图严格归属同一账本代际（`imported`、`generation`、`importedAt`）；任意导入、替换、同步或手动写入均按既有机制作废缓存。日报侧同步保留 `verifyAssetSnapshotIdentity` 强校验与旧三接口回退时的 3 次有界重读（详见 [daily-report.md](daily-report.md) 第 10 节）。
- **测试与回滚**：见 `test/asset-store.test.ts`、`test/daily-report-collector.test.ts`、`test/daily-report-service.test.ts`。不改动表结构与配置，可无损回滚至 `v0.326.0`（基线 `302113eb`；合并到 `v0.326.1` 后亦可直接回滚至 `v0.326.1`）。

### Lighter RH 共享读取中止防 `unhandledRejection`（2026-12-19，R2）

- **问题与修复（`src/asset/sources/rh-lighter.ts`）**：`readRhLighterSnapshot` 在启动共享 `load()` 前先检查 `signal?.aborted`（已中止则立即拒绝、不发请求），并为共享 `current.pending` 挂载 `.catch(() => {})`，确保单个调用方在途取消后若后台共享读取失败，绝不触发未捕获拒绝（`unhandledRejection`）导致进程异常退出。
- **测试与回滚**：见 `test/asset-sources-rh-lighter.test.ts`（预中止零请求与在途取消后台 503 零 `unhandledRejection` 及后续恢复回归）。无库表或配置迁移，可无损回滚至 `v0.327.0` / `v0.326.1`。

### HyperCore 热备盾统一保证金/HIP-3/逐仓追保适配与每日波动出金归因去重（2026-12-27，R2，回滚版本 `v0.392.1`）

- **HyperCore 热备盾账户抽象、HIP-3 与逐仓追保（`src/asset/spot-shield-guardian.ts`）**：`readHyperCoreSpotShield` 并发读取 `userAbstraction` 与 `perpDexs` 下各 HIP-3 永续账本（计入 `xyz:HYPE` / `io:HYPE` 等 HIP-3 HYPE 空单与强平缓冲）；`unifiedAccount` / `portfolioMargin` 共享保证金模式下全仓腿不再建议无效的 `usdClassTransfer (Spot -> Perp)` 或误发 L1 内部划转告警；`isolated` 逐仓空腿明确给出 `updateIsolatedMargin` 追加保证金提示，且 `projectedLiqBufferPct` 仅按实际分配给最紧腿的追保额计算。
- **每日波动出金台账归因不重复扣减（`src/asset/daily-changes.ts`）**：校准净值变动 `change = after.adjusted - before.adjusted` 已加回 `withdrawnChange`，`attribution.unexplained` 不再二次扣减 `withdrawnChange`；若 `cashFlows` 同时登记了同区间外部负向流出，仅扣减超出正向 `withdrawnChange` 的未覆盖部分，避免双重扣减或双重加回。
- **验证与回滚**：覆盖 `test/research-quant-audit-fixes.test.ts`、`test/asset-hyperlend-spot-shield.test.ts`、`test/asset-daily-changes.test.ts`。不改动 `asset.sqlite` 表结构与配置契约，可无损回滚至 `v0.392.1`（兼容 `v0.391.2`）。
