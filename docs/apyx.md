# Apyx 监控（`apyx`）

## STRC 冻结原单人工复核（R3，回滚版本 v0.438.3）

- CoW 和循环贷页面列出各自的冻结原单。操作者按客户号和原仓位确认复核后，服务只读查询原账户，核实交易所编号、终态、已见时标和成交下限及两份账本归属。核清后仅将新增成交记回原仓并保留审计，不恢复自动会话。
- 涉及 `src/apyx/` 的原单证据、共享账户协调、两套对冲器和执行库、引擎、状态与 HTTP 入口，`web/src/` 的 Apyx 交易和循环贷页、`test/apyx-shared-strc.test.ts` 和浏览器替身。沿用原账户串行队列、命令回执和本地事务。
- 证据缺损、归属冲突、回报低于下限、仍有活动委托或写入失败时保留冻结并说明原因。回退前停止新增，备份两库并按原号核清未决单，保留已入账成交及审计。旧版无此复核入口。
- 不改下单、撤单、额度或账户授权，不按共享净仓猜测成交，不允许手填数量或强制清账，不替代链上仓位的独立复核。
- 在「CoW 交易」或「循环贷」页面先停止本引擎并取消自动恢复。在「STRC 冻结原单」核对客户号、交易所编号、数量和已见下限，点击「复核 STRC 原单」。服务端使用当前登录的编号回执和原账户串行队列，两次读取间隔 500 毫秒，最后重新取回持仓和挂单。复核结果里的「已受理」只说明完成了核对请求，是否核清以 `settled` 和页面结果为准。
- 两引擎同时有冻结时，先逐单复核，再回到首笔复核。每次只补记所选原单，另一笔已核对的增量仅用于校验账户合计。原仓保留人工处理状态，剩余空单须另行核实。若原编号、身份或成交有明确冲突，请保留交易所原始委托和逐笔记录对照两库，不会自动放行。旧版已人工归档的 CoW 仓位还须核实补记后净余额为零，原归档和既有审计保留。
- `src/apyx/strc-review.ts` 复用原库元数据、持仓事务和命令表。两页的 `review-strc` 入口沿用强确认权限。新增下限独立留证，成功时原单、持仓、审计与回执同事务提交。CoW 的强制归档与离线结案同样拦截冻结单。`test/apyx-shared-strc.test.ts`、`test/apyx-flash-loop-engine.test.ts` 与 `web/browser/apyx-vault-binding.test.mjs` 用隔离替身覆盖读写失败、历史仅原行、重启、异主、双账本、只读权限、取消和复核。
- 首审增量（P0-STRC-EVIDENCE）每次查原号前先保存读取标记，失败则不查询。常规留证连续失败时，单独在标记中保存本次成交下限或归属反证，停止本轮。重启后仍按更强证据复核。若中断前连备用证据也未落盘，两份账本都不能再用该单的旧读数结案。保留原号、请求编号和已知下限，转交人工核对交易所原始委托、逐笔及本地审计。影响仅限复核和对应替身测试，沿用本节回滚约束。
- 复审增量（P1-STRC-INTERRUPT）上次读取中断、明细缺失或客户号冲突时，可在上述两页选择「登记人工接管」，确认原仓、原号和冻结原因。服务在原账户队列内核对停止状态和所见证据版本，按版本保留接管时间、操作者、原委托和留证快照。仅登记，不读交易所、不查撤或重发、不补账，继续冻结并阻断共享账户核销。请保留交易所原始委托、逐笔及两份账本交人工核对。证据变化后保留原请求，新证据需再次确认。改动限上述复核入口、状态、两页组件和相应替身。回退前保留两库和接管记录，旧版不能显示接管状态。

## STRC 活动 GTX 留证失败时的保护性撤单（2026-12-28，R3 增量）

- `61cbc3c2` 将首号和成交下限的事务提前到持仓入账前。若该事务拒绝写入，已确认在盘口的 GTX 会直接冻结，跳过原有的数据库告警与尽责撤单。`test/apyx-l205-hedger.test.ts:1732` 在恢复时复现此问题。
- CoW、Kyber 与循环贷首次收到或查到活动 GTX 后，如证据读写故障，保留独立冻结和停机告警。只有当次回报和重新核实的原委托一致时，允许这一轮使用独立 3 秒信号按交易所原号尽责撤单一次。临发仍要核实本次冻结和账户、委托、仓位、合约、方向、数量及原号。归属冲突、无法复核、既有冻结、终态、非 GTX 和已进入撤单的路径都不触发这次保护。
- 撤单回执和复查只可提高证据下限，不能据此入账、清除冻结或重发。重启继续阻止自动查撤。影响 `src/apyx/{strc-order-evidence,hedger,flash-loop/hedger}.ts`、`test/apyx-shared-strc.test.ts`，保留上述旧断言，补两侧故障和异号异主对照。无需迁移表、修改连接器或放宽发送权限。回退至 `v0.401.0` 前停止新单，备份两库并人工核清原单。

## STRC 首次终态与读写故障的保护（2026-12-28，R3 二审增量）

- 无论首次发单拿到活动单还是终态，CoW、Kyber 与循环贷在更新持仓前先保存可核实的交易所编号、回报时标及累计成交下限。首号与下限使用同一短事务，避免中途退出只记录编号。持仓事务失败后保留证据，重启只接受同一原单上同时满足两项下限的回报。
- 发单前意图、查撤前读取的原单及证据始终保留到本次核对完成。收到可信回报后再次读取原单或元数据失败，或保存证据的短事务回滚，单独写入冻结标记和原行。除上文同轮活动 GTX 的一次保护外，阻止自动查询、撤单、查无结案或重发。写库全面不可用时停机告警，人工核对前不得恢复自动运行。
- 影响 `src/apyx/{strc-order-evidence,hedger,flash-loop/hedger}.ts`、两套执行库原有事务与 `test/apyx-shared-strc.test.ts`。离线注入单次读写故障、异主和持仓事务异常，验证重启后旧时标、低累计和零成交不能核销原单。账户授权、额度、合约、表结构和网络超时不变。回退至 `v0.401.0` 之前须停止新单，保留两套执行库并人工核清在途或冻结订单。

## STRC 撤单复查冲突与跨轮证据（2026-12-28，R3 增量）

- 覆盖 CoW、Kyber 和循环贷的正常撤单、发单中断、写库失败尽责撤单、定时或重启核对。以原账户和首个交易所编号为准，零成交撤单应答后，在发起后续查询前同步保存原号与时标。即使当次查单无结果，也不允许按未创建清除或重新下单。
- 若同一原号对应另一客户委托，在原始记录保留首号并冻结。冻结跨重启持续，禁止继续自动查单、撤单、按查无结清或重发。必须人工核对交易所及本地账本后处理，恢复运行不会清空冻结。普通读失败则沿用有界核查和人工交接。
- 两套库沿用各自元数据表，`strc_evidence:<clientOrderId>` 随原单保存最高交易所时标和最高累计量。旧时间的正量只抬高待核下限，不入账。仅受理应答、过旧回报、低累计或零量均不得覆盖更强证据，取得同时达到两项下限的同号回报才允许按增量入账，终态和持仓同一事务核清后清理元数据。证据写入异常转人工，另行保留首号、已知下限及冻结原因。
- 影响 `src/apyx/{strc-order-evidence,hedger,flash-loop/hedger,exec-store,flash-loop-store}.ts` 与 `test/apyx-{shared-strc,exec-vault,flash-loop-engine}.test.ts`，复用连接器撤单证据回调。IOC 和 GTX 首次非终态同样保留来源时标。旧测试按原交易所编号回报，写库失败样例在故障前先插入原未决行。覆盖等候期间异主、写证据失败、核销时出现旧副本、连续重启和成交流水不重记。
- 不改 API、下单额度、执行权限、账户锁或现有表结构。回退 `v0.401.0` 前停止新单，备份两套执行库并核清所有未决与冻结单。旧版不识别上述证据，不得带未决单回退后继续自动执行。若整库已不可写，进程内维持冻结并告警，重启前必须人工核对交易所和未决委托。

## STRC 校时重试的账户和受理证据（2026-12-28，R3 增量）

- Binance 指令遇时钟校正重新进入发送前检查时，只有原仓位、原账户下仍为发送中、无交易所编号、零成交且没有待核证据的同一意图能更新发送时间。此间若另一引擎核对到原单或已记录成交，拒绝第二次发送，保留首个发送时间、原号和原累计，继续按原单核对。
- 涉及 `src/apyx/{exec-store,flash-loop-store}.ts` 与 `test/apyx-shared-strc.test.ts`。离线模拟两次发送前回调间插入受理号、部分成交和无新证据对照。沿用账户串行锁、请求有效期与现有表。无权限、额度或撮合策略变化。恢复到 `v0.401.0` 前须停新单并核清原单，保留两份执行库。

## STRC 来源时钟和临发时效（2026-12-28，R3 增量）

- STRC 盘口到达本机时已过期，或在账户核对、校时期间跨过有效期，CoW、Kyber 与循环贷都停止本轮发单。以交易所来源时刻与本机接收时刻的较早者计龄，缺少来源时刻时使用本机时刻。保留此前的来源超前容忍、本机时间校验和各自时效上限。缓存盘口同样按较早时刻计龄。
- 变更 `src/apyx/{hedger,flash-loop/hedger,l205-coordinator}.ts` 与 `test/apyx-shared-strc.test.ts`。验证源已过期、等待时跨期、正好达上限与正常成交。发单前失败时不新增在途记录，原有订单仍按原号核实。无额度、合约、配置与库结构变化。回退至 `v0.401.0` 前停止新委托并核清所有未决订单。

## STRC 挂单撤回后的非终态证据（2026-12-28，R3）

- Binance 撤单应答为零成交，随后原号查询仍无终态时，CoW、Kyber 和循环贷保留原交易所编号及已知累计成交。即使发单应答丢失并且执行器中止，重启后仍按该原号继续核对，不能据此结清或再发。
- 变更 `src/apyx/{hedger,flash-loop/hedger,l205-coordinator}.ts` 的正常、停止与重启撤单回执处理及 `test/apyx-shared-strc.test.ts`。沿用连接器的 `OrderReport.terminal` 语义、已核对单号、独立撤单超时和成交单调入账。未决记录继续参与同账户隔离。
- 在途未知且撤单失败时保留原记录。落盘失败停机告警。离线验证中止后查无、在途部分成交、重启后终态补齐及不重复平空。回退前停止新委托、核清两套账本的未知交易并保留执行库，兼容 `v0.401.0`。不修改额度、开平仓策略、链上交易、账户权限或库结构。

## 共享 STRC 原单证据与临发时效（2026-12-28，R3）

- CoW、Kyber 和循环贷在 Binance 落盘持仓失败时仍按已知交易所单号核对。按原号查无时，过期或早于本轮核对的账户快照不能证明委托未创建。发单等待期间盘口或账户证据失效时停止本次发送并保留原仓与待核记录。
- 影响 `src/apyx/{hedger,flash-loop/hedger,flash-loop-store,l205-coordinator}.ts` 与 `test/apyx-shared-strc.test.ts`。沿用 CoW 的 STRC 陈旧上限、循环贷已有 20 秒时效、同账户队列、请求有效期和原号恢复机制。监控、链上策略、撮合参数、交易额度和凭据格式不变。
- 在持仓增量事务外只保留原账户未决委托的受理单号。事务失败仍停机告警，禁止因随后查无改判未创建。如果用于保存单号的 SQLite 写入本身也失败，保留发送前在途记录并人工核对交易所，不能据此重发。验收覆盖故障回滚、重启、原号迟到、异步等候超过窗口、后置快照过期及当前快照正常成交。
- 无库表或配置迁移。回退前停止新委托并逐仓核实两套账本、所有在途订单及持仓，保留执行库，可回退至 `v0.401.0`。旧版缺少上述检查，有未决委托时不得直接恢复自动发送。

独立只读监控以太坊主网 Apyx 2.0 协议的 **`apxUSD`**、**`apyUSD`**（ERC-4626 生息金库）、**Curve 双核心池深度与滑点**、**Morpho Blue 借贷池与 0% 费率闪电贷上限**、**Chainlink 官方封顶抵押净值（Capped CR）** 及 **STRC 永续合约对照**，实时计算脱锚/折溢价比率并记录独立历史曲线。

## 1 范围、定级与回滚

历史回填为 R2。监控库按 phase 保存已扫描的区间和其中待补的轮次，可接续旧库已证实的连续区间。回退时旧版仍可读取已落盘的轮次。

广播与回执核对另按 R3 处理，涉及 EOA 授权与 Vault 运维交易。广播回显不符、nonce 已用但原哈希仍可见时保留原交易并继续核对。故障时停止新提交，按本地原哈希核对在途交易；回退版本为 v0.194.0，交易记录、钱包与配置格式兼容。生产节点对回执、交易池和最终区块的索引延迟仍待实测。

EOA 授权与 Vault 链上风控交易的最终确认修复为 R3，回退点为 `v0.194.1`。链尖回执只更新在途提示。原哈希、发送者、回执状态、区块高度和规范哈希均核实，且高度已到达以太坊主网 `finalized` 时，才能记录已确认或已回滚。替换记录会保留同一发送者、同一 nonce 的实际交易哈希及其最终区块。

单笔回执索引缺失时，后台按历史账户 nonce 分批定位区块，每笔每轮最多读取 16 个计数与一个候选区块的完整交易。找到原交易后可按区块核对其回执。节点缺少历史状态、区块内容或回执时，记录保留在途并显示原因。可暂停实盘，在钱包设置更换支持上述读取的以太坊主网 RPC，后台会继续核对原哈希。对于确实仍可使用的 nonce，交易池查无和经过时间都无法证明原交易今后不会入块，需等原交易或同 nonce 的另一笔交易最终入块才能结清。数据库和钱包格式兼容回退，恢复旧版实盘前应核对在途交易的最终规范区块。

最终性核对以具体 `finalized` 块哈希为锚。邻块须与其父哈希相符；较远区块优先从锚定哈希按 EIP-1898 调用以太坊主网 EIP-2935 历史哈希合约，每段最多 8,000 块，每轮最多四段。节点或历史区段不支持时，每轮沿父哈希校验一批最多 16 个连续块头，原锚点与进度可跨重启恢复。仅按高度查询得到的同一分叉回执和块体可能同时过时。

原哈希的索引回执、旧记录的区块线索和历史 nonce 定位出的区块共用上述单轮限额。相同高度复用当轮的祖先证明，不同高度分别保存查证进度并轮流推进。升级会接续旧库中已保存的单条路径。替换结论还需在最终规范区块的完整交易中找到同一发送者、同一 nonce 的另一笔哈希。

旧版 `confirmed`、`reverted`、`replaced` 记录在核实前显示“历史结果待核实”。后台按当前钱包及 Vault/Operator 逐轮各取一笔初查和一笔到期重试，按原号、发送者、nonce、旧块线索核对；订正记录保存原 UID，成交与作废由 CoW 按 UID 单独核算。现有签名账户可能继续使用的旧 nonce 会阻止新链上签名。早已最终消耗的历史 nonce 可继续后台核实。

新版本先记录交易，再持久写入开始广播标记。进程在两步之间退出时，后台可明确标记原记录“未提交”。广播边界已越过或旧版缺少这个标记时，仍保留原哈希。需立即暂停 Vault 时，在钱包页的冷钱包操作中生成 `pause()`，由冷 Owner 对正确 Vault 独立提交，并核对最终回执。Operator 的在途交易继续跟踪。

在服务器的当前版本目录运行以下本机读取命令可查看历史交易。它按完整哈希打开只读库，列出发送者、nonce、授权参数或 Vault 地址与原 UID，已更换钱包也可查看。路径使用实际数据目录。

```sh
node src/apyx/inspect-wallet-tx.ts --data-dir <数据目录> --hash <原交易哈希>
```

可从自己的主网节点或归档服务核对原回执，或在最终规范块中核实占用同一发送者、同一 nonce 的交易。旧 UID 缺失时可核对原交易输入和保留的数据库备份。若决定继续原操作，使用相同命令追加 `--confirm-sender <原发送者地址> --signed-file <新的本机文件>` 可在本机恢复原始签名字节。只接受当前同一钱包、主网白名单参数和逐字相符的原哈希，作废列表里的 UID 仍须有效。该命令不接触 RPC。签名文件可由持有人广播，应当按签名材料保管。若原参数缺失，仅凭旧状态无法重建原字节，继续以最终回执或已入块的同 nonce 交易核实。需要放弃原交易时，钱包控制者可自主选择在外部钱包中明确替换同一 nonce，等待最终链证据后平台才结清。

签名导出仅适用于 `sent`（包括已登记的广播结果不确定）和旧终态待核的 `unverified`。所有 `prepared` 均可查看公开字段。此时服务可能在开始广播前终止，或正在等待节点接收或拒收，所以检查工具不会交付可广播的字节。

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
| Morpho Blue 单例 | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | `market(bytes32)` 直读核心两池（`apyUSD/USDC`、`apyUSD/apxUSD`）链上供/借/可用流动性与利用率（外部 API 故障时无缝主供数） |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | `aggregate3` 同区块原子聚合读取（遵循 L100，避免跨块口径错位） |

- **公开 RPC 故障转移**：内置公开以太坊 RPC 列表（`ethereum-rpc.publicnode.com`、`eth.llamarpc.com`、`1rpc.io/eth`、`eth.drpc.org`），支持通过环境变量 `APYX_ETH_RPC_URL`（仅允许 `https://`）指定首选节点；错误文案脱敏不暴露自定义 URL。单节点超时 8 秒，429/5xx 进入冷却并顺延切换。
- **Morpho Blue 官方 REST Read API（`https://api.morpho.org/v0`）**：通过共享客户端 `src/eth/morpho-rest.ts` 按抵押品（`collateral_tokens`）和借贷资产（`loan_token=1:<addr>`）双向游标分页发现主网 `apxUSD`/`apyUSD` 市场，并补充 `listed=true` 列表、`GET /v0/blue/markets/1:<id>/state` 与代币元数据/美元报价（离线用 `AdaptiveCurveIrm` 算 APY）；已由链上同块 Multicall3 + IRM 完整读取的核心两池跳过 REST `/state`，非核心空未收录池 5 分钟跳过 `/state` 缓存（手动刷新或 `listed` 变更立即穿透）。普通轮询在途时，获准的手动刷新会等到穿透空池缓存的补充轮询完成才返回。默认 10 秒冷却期内再次请求会返回 `refreshed: false` 和剩余时间。缺页、游标停滞、坏记录或达上限时保留已读市场并标 `discoveryComplete: false`（页面提示“市场不全”）；链上核心池的余额、利率与预言机价仍独立供数且不阻断实盘。非核心扩展池因 REST `/state` 不含预言机喂价，`oraclePrice` 与 `oracleVsSpotPct` 保持 `null`（核心两池由链上 Multicall3 `Oracle.price()` 直读）。
- **STRC 永续合约对照**：优先复用本服务已运行的 `monitor.perpetual` 中 `STRC` 实时报价（核对盘口 60 秒、资金费 5 分钟新鲜度）；未配置行情监控时先公开读取 Binance `STRCUSDT`（`premiumIndex` + 10 分钟缓存 `fundingInfo`，缺失时拒绝猜测 8h 周期；418/429 冷却、451 地域受限优雅降级），Binance 不可用或 451 时只读回落至 Hyperliquid 公开 `POST https://api.hyperliquid.xyz/info`（`{"type":"metaAndAssetCtxs","dex":"xyz"}`）读取 `xyz:STRC` `markPx`/`midPx` 与 1h `funding`。**实盘自动对冲严格只采信 `oil` Binance 执行连接器自身新鲜盘口**，绝不用 Hyperliquid 公开回落替代实盘对冲盘口。

### 2.2 核心比率与口径说明

- **`apxUSD / 链上 CR`**（核心脱锚比率）：`apxUSD 现货中间价 / Capped CR`（`apxUsdc.spotMidPrice / cappedCr`）。
  - 历史参考带（2026-07-30 至 12-05，128 天实证）：平稳期中位数 **`0.9896`**、全期中位数 **`0.9865`**、压力期中位数 **`0.9775`**、P5 极端线 **`0.9432`**；`≤ 0.94` 标为高关注接针区。
- **`apxUSD / 实时理论 CR（β=0.80）`**：只要存在有效 Chainlink `Capped CR`、该 CR 轮次更新时刻的 STRC 基准价 `STRC_ref`（取法见 §6.6）与新鲜 STRC 永续现价，即**全天候 24/7** 按 `clamp(CR × (1 + 0.80 × (STRC_perp / STRC_ref − 1)), 0, 1.0)` 实时折算理论赎回净值（`β = 0.80` 对应 Apyx 官网约 78.53% STRC / 21.31% 现金储备结构），并单独展示 `apxUSD / 实时理论 CR` 脱锚折价与 STRC 相对预言机涨跌幅，**绝不覆盖**官方链上 `Capped CR`；当 `Capped CR ≥ 0.9999`（`cappedCrAtCap`）时提示官方 CR 已受 1.00 封顶约束，向下折算属保守估计。
- **`apyUSD 市场汇率 / 金库净值`**：`Curve(apyUSD/apxUSD) / convertToAssets(1e18)`，反映因 20 天解锁冷却期导致的二级市场折溢价。
- **`apyUSD 隐含美元价 / 官方 NAV`**：`(Curve_apyUSD_in_apx × Curve_apxUSD_in_USDC) / (CR × convertToAssets(1e18))`，反映 `apyUSD` 相对底层官方净值的综合折价。
- **`apxUSD / (STRC / 100)`**：对照指标，仅用于观察现金缓冲阻尼与 STRC 对冲基差。
- **Morpho 预言机偏离**：用 `BigInt` 按 `10^(36 + loanDecimals − collateralDecimals)` 换算链上预言机价，并对照现货市场价给出偏离百分比。

## 3 历史存储与轮询节流

- **独立库 `apyx.sqlite`**（`src/apyx/store.ts`）：存放于执行服务数据目录，WAL 模式 + `synchronous=NORMAL` + `busy_timeout=2000`：
  - `oracle_rounds` 按 `round_id` 不可变追加。`oracle_scan` 记录每个 phase 已扫描的两端和下一类工作，首次可沿用旧 `oracle_coverage` 的连续区间。部分回包后，未入库轮号进入 `oracle_retry`，空洞与扫描进度一同提交。新 head、待重试轮号和更早历史轮流读取，重启后续做。扫描遇到本轮已经请求过的空洞时推进区间，留待下轮重试。第一轮至当前 head 都已扫描且区间内没有待补轮号时显示完成。
  - 旧库按主键核实，每段最多检查 4,096 轮，每片最多 256 轮，连续检查 4 ms 后主动让出事件循环。一次采集的所有分段共享最多 25 批 RPC，每批最多 50 轮，批间等待 200 ms。同次采集已失败的轮号留到下次轮询，避免耗尽更早历史的配额。采集与主动刷新可在历史请求等待期间继续。[离线基线与恢复证据](reviews/2026-12-06-chain-audit.md)
  - `apyx_samples`：按 **5 分钟桶**落盘核心比率、`apxUSD`/`apyUSD`/CR/STRC 价格、Curve 池 USDC 余额与 Morpho 核心池利用率/借款 APY，磁盘保留 **90 天**并每小时清理 + `PASSIVE` checkpoint。
  - 遵守 L214：启动记录 `bootMaxBucketAt`，不覆写已落盘历史桶、拒绝时钟回拨；任何建库或读写异常自动降级为内存缓冲并标明 `storage.degraded`；预编译常用 SQLite 语句，并在读路径缓存 `status()` 与按 `(range, to)` 键控的 `history()` 结果（去重内部 `readStatus()` 调用；采样写入、预言机落盘、清理、降级或关闭时立即失效）。
- **双节奏调度（遵循 L049）**：页面活跃查看期间（`touch: true`，120 秒窗口）每 **30 秒**轮询（扣除请求耗时）；无人查看时降为每 **5 分钟**低频采样维持历史曲线连续性。所有定时与网络请求使用 `src/any-signal.mjs` 的 `anySignal`（L206）。

## 4 服务端接口与页面

- **HTTP 接口（`src/apyx/http.ts`，须登录，接入 `ReadViewCache` 204 缓存）**：
  - `GET /api/apyx`：返回完整实时快照（含协议与预言机、Curve 双池与深度滑点、Morpho 市场与闪电贷余额、STRC 永续对照、核心比率与各源健康状态）；会话访问 `touch: true`，只读令牌 `public` 范围以 `touch: false` 纯内存读取。
  - `GET /api/apyx/history?range=24h|7d|30d|90d|all`：返回下采样后（最多 720 点）的 5 分钟采样序列与链上 CR 历史轮次序列（纯读本地库/内存，只读令牌 `public` 范围放行）；`to`/`generatedAt` 锚定到最新采样 / 预言机 / 轮询时间戳（冷启动空库锁存首读时刻），消除轮询间隙每毫秒变化导致的 204/304 失效。
  - `POST /api/apyx/refresh`：须登录会话与 `x-pa-executor: 1`（只读令牌 403），单飞触发受 10 秒冷却约束的即时采集并返回最新快照。
- **页面（`web/src/ApyxPage.tsx`，`#/apyx`）**：
  - 顶部状态胶囊 + 4 格核心 KPI + 3 视图 `SvgPlot` 历史走势（核心比率 / 链上 CR 全历史与价格对照 / Morpho 利用率与借款 APY）+ 协议预言机与比率对照双栏 + Curve 双池滑点梯队表 + Morpho 借贷池与闪电贷上限 + STRC 多所永续对照 + 折叠合约与口径说明。
  - 本地离线替身预览：`pnpm build:web; node scripts/dev-apyx.ts --port 4739`。

## 5 只读监控验证记录（v0.182.0）

- **本机验证（Windows）**：TypeScript 全量检查、Vite 生产构建、`deploy/component-digests.mjs` 指纹隔离（仅 `executor`）、`test/apyx-abi.test.ts`、`test/apyx.test.ts`、`test/apyx-page.test.ts`、边界回归及 1280×800 / 390×844 双视口浏览器验收通过；独立审查见 [2026-12-05-apyx.md](reviews/2026-12-05-apyx.md)。

## 6 以太坊主网 CoW Swap 动态限价单 + Binance STRCUSDT 自动对冲（R3）

### 6.1 R3 变更前对齐

- **风险定级**：**R3（高风险）** — 新增以太坊主网专用热钱包私钥存储与 EIP-1559 链上 ERC-20 `approve` 交易发送、CoW Protocol 链下 EIP-712 限价单签名与撤单、复用 `oil` Binance 永续账户自动开平 `STRCUSDT` 空单、独立执行状态库 `apyx-exec.sqlite` 与交易回执域 `'apyx'`。
- **用户可见变化**：
  - 「Apyx 监控」（`#/apyx`）升级为四页签工作台：**行情监控**（`#/apyx`，原有只读面板完整保留，并常驻显示 24/7 实时理论 CR 与 `cappedCrAtCap` 提示）、**CoW 执行与对冲**（`#/apyx/trade`）、**热钱包与授权**（`#/apyx/wallet`）、**成交记录**（`#/apyx/history`）。
  - 交易标的固定为以太坊主网 **`apxUSD / USDC`**；默认支持**观察模式**与**实盘模式**，冷启动始终 `stopped`，实盘须通过全套预检与二次确认方可启动。
  - 页面内录入专用主网热钱包（`apyx-wallet.json`，`0o600` 原子替换），支持有界 ERC-20 授权/撤销（仅允许授权官方 `GPv2VaultRelayer`），拒绝与 ASTER / MEV 共用私钥。
  - CoW 买单成交后，按实际成交 `apxUSD` 增量自动在复用的 `oil` Binance 账户做空 `STRCUSDT` 对冲（默认对冲比率 `0.80`，反映约 20% 现金缓冲阻尼，可调 `0.50–1.00`）；价格回归目标区间、超时或手动强平时，挂出 CoW `apxUSD → USDC` 卖单，成交后自动 `reduceOnly` 平清对应 Binance 空单。
  - 新增飞书告警分组「Apyx 脱锚执行」（`apyx-fault` / `apyx-progress`）与统一交易回执域 `'apyx'`（`/api/trade-requests/v1/*`）。
- **影响面**：
  - 新增后端模块：`src/apyx/cow-eip712.ts`、`src/apyx/cow-client.ts`、`src/apyx/wallet.ts`、`src/apyx/exec-types.ts`、`src/apyx/exec-store.ts`、`src/apyx/hedger.ts`、`src/apyx/exec-engine.ts`。
  - 扩展既有文件：`src/apyx/contracts.ts`、`src/apyx/abi.ts`、`src/apyx/model.ts`、`src/apyx/strc.ts`、`src/apyx/feed.ts`、`src/apyx/http.ts`、`src/service/apyx.ts`、`src/service/mev.ts`、`src/service/feishu-alerts.ts`、`src/service/independent-trade-requests.ts`、`src/trade-request.ts`、`src/service/main.ts`、`web/src/ApyxPage.tsx`、`web/src/route-parse.ts`、`web/src/App.tsx`、`web/src/domain-trade-requests.ts`、`web/src/DomainTradeRecovery.tsx`、`web/src/styles.css`、`scripts/dev-apyx.ts`。
  - 新增前端文件：`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/ApyxWalletTab.tsx`、`web/src/ApyxHistoryTab.tsx`。
  - **明确不改**：主库 `executor-live.sqlite`、只读库 `apyx.sqlite` 结构、`config.json` / `secrets.json` 格式、`deploy/install.sh` 与 systemd 单元、`src/market/*`、`src/dex/*`、`src/control/*`、`package.json` 运行时零依赖；只读令牌 `public` 白名单仅保持 `/api/apyx` 与 `/api/apyx/history`，`/api/apyx/exec/*` 一律 403 拒绝只读令牌。
- **失败处置与回滚基线**：
  - **fail-closed 原则**：以太坊主网 RPC 过期、Chainlink CR 过期/单轮骤降/低于下限、美股休市时 STRC 报价过期、STRC 短时急跌、CoW API 连续失败、Binance L205 冲突或 `apyx-exec.sqlite` 异常，均立即冻结开新买单并按级别撤销活动开仓单、进入 `halted` 并推送飞书告警；暂停/停机期间持续核对未到期 CoW 挂单防止撤单竞态晚成交遗漏对冲。
  - **回滚版本**：**`v0.184.1`**（`sudo bash install.sh --version v0.184.1`）。回滚前在 `#/apyx/trade` 点击「急停全撤」并等待在途 CoW 挂单过期结清、平清 `apxUSD` 与 `STRCUSDT` 持仓；回退后旧版本自动忽略 `apyx-exec.sqlite` 与 `apyx-wallet.json`，`apyx.sqlite` 零变更。
- **本次不做（一期 R3 基线；ERC-1271 代理金库扩展见第 8 节）**：
  - 不交易 `apyUSD`，不做 Morpho 闪电贷套利；
  - EOA（`eip712`）模式不做链上 `GPv2Settlement.invalidateOrder`（常规撤单零 Gas 走链下 `DELETE /api/v1/orders` + 短 `validTo`）；后续第 8 节接入的 `ApyxCowVault`（`eip1271`）因 CoW API 禁止合约单走离链 `DELETE`，改为常规临期/上行零 Gas + 下行/风控/急停走链上 `invalidateCowOrders` / `bumpOrderEpoch` + `emergencyPause`；
  - 不接入只读 MCP 暴露热钱包或持仓接口；
  - 不支持任意第三方通用 Safe 合约钱包直连签单（后续第 8 节扩展支持本系统专用、由硬件钱包或 Safe 多签掌控 `owner` 的冷热分权合约金库 `ApyxCowVault`）。

### 6.2 定价锚、档位与 CoW Swap 协议边界

- **主网核心合约（硬编码白名单，不可通过配置改写）**：
  - `GPv2Settlement`：`0x9008D19f58AAbD9eD0D60971565AA8510560ab41`（EIP-712 Domain：`Gnosis Protocol` / `v2` / `chainId: 1`）
  - `GPv2VaultRelayer`：`0xC92E8bdf79f0507f65a392b0ab4667716BFE0110`（唯一允许 ERC-20 `approve` 的 spender）
  - CoW 主网 OrderBook API：`https://api.cow.fi/mainnet`（`POST /api/v1/orders`、`DELETE /api/v1/orders`、`GET /api/v1/orders/{uid}`、`GET /api/v1/account/{owner}/orders`）
- **保守实时定价锚**：
  - 官方 Chainlink `Capped CR` 为上限；当同时存在新鲜 STRC 永续现价与该 CR 轮次更新时刻的 STRC 基准价 `STRC_ref`（§6.6）时，折算 `liveEstimatedCr = clamp(cappedCr × (1 + β × (STRC_perp / STRC_ref - 1)), 0, 1.0)`（$\beta = 0.80$），**实盘挂单定价锚取 `min(cappedCr, liveEstimatedCr)`**——盘中或休市 STRC 下跌时立即下调挂单买价防被逆向成交，且绝不高于官方 `Capped CR`、绝不跟随 Curve 盘口追高。
  - 美股休市（`cappedCrOffHours === true`，链上 CR 超 2 小时未更新）且 STRC 永续报价缺失或过期时，拒绝挂新买单、撤销活动开仓单并按 fail-closed 暂停挂出非紧急自动退出卖单（详见 §8.7）。
- **三档梯度买单与短有效期滚动重挂**：
  - 默认三档脱锚折价：**`-8.0%` / `-10.0%` / `-12.0%`**（所有买单折价下限硬约束 `>= 8.0%` 相对实时锚），默认单档保守起步 **`500 / 1,000 / 1,500 USDC`**、总在途+持仓硬上限 **`3,000 USDC`**（均可在页面调大或调整档位）。
  - 所有订单强制 `kind = 'sell'`、`feeAmount = '0'`、`partiallyFillable = false`（Fill-or-Kill）、`sellTokenBalance = 'erc20'`、`buyTokenBalance = 'erc20'`、`receiver` 为交易主体（EOA 热钱包或 Vault），`validTo` 默认 **180 秒**（可配 120–300 秒），距到期剩 `refreshLeadSec`（默认 **30 秒**，可配 **10–120 秒**）时采用**临期重叠接力实现 0 空档**（Vault 零 Gas 先挂新单、旧单自然到期；EOA 先挂新单确认 `open` 后一次批量免费撤旧单，详见 §8.10）；实时锚偏移超过 `repriceThresholdBps`（默认 80 bps）或改档时仍按原撤单最终链核验路径处理，直到最终链证实作废、成交或到期零成交；Vault 作废策略见第 8 节。
  - `BigInt` 精确计算（L208）：买单 `sellAmount` 为整数 USDC（6 位精度），`buyAmount` 按 `(sellAmount × 10^12) / limitPrice` **向上取整**，保证实际成交均价严格不高于目标限价；卖单 `buyAmount` 同理向上取整。

### 6.3 钱包安全硬约束与 Binance L205 四道隔离

- **钱包签名白名单硬锁（`src/apyx/cow-eip712.ts` + `src/apyx/wallet.ts`）**：
  - 仅签发 `chainId === 1`、`verifyingContract === GPv2Settlement`、交易对严格属于 `(USDC → apxUSD)` 或 `(apxUSD → USDC)`、`receiver === operator`、`feeAmount === 0n`、`partiallyFillable === false`、`validTo` 在 `[now + 60s, now + 600s]` 范围内的 EIP-712 订单。
  - 链上 EIP-1559 交易仅允许 `value === 0n`、`to ∈ {USDC, apxUSD}`、`data` 为 `approve(GPv2VaultRelayer, boundedAmount)`（上限不超过硬顶或手动指定额度，且支持一键 `approve(..., 0)` 撤销）。
  - 热钱包 `apyx-wallet.json` 以 `0o600` 原子写入临时文件并 `fsync` + `rename`，启动与移除自动清理残留 `.tmp`；与 ASTER 账户/签名器及 MEV 热钱包双向动态互斥；私钥与自定义 RPC URL 绝不进入日志、HTTP 响应、SQLite 或飞书告警。
- **Binance `STRCUSDT` 自动对冲与 L205 隔离**：
  - 复用 `oil` 配置的 Binance 永续连接器（共享 `exchangeInfo` 缓存与进程锁），**绝不调用** `pnlPositions`/`ledger`（仅原油/海力士/金油白名单）。
  - 对冲目标空单量按实际 `apxUSD` 成交增量（按订单 UID 与仓位同事务认领，含 CoW 正盈余）计算：`floorToStep(filledApxQty × effectiveAnchorCr × hedgeRatio / strcRefPrice, qtyStep)`；挂出 CoW 买单前预检每档折算 STRC 名义额满足 Binance `minNotional × 1.25` 与 `minQuantity`。
  - 3 档渐进 `LIMIT_IOC`（默认 25 bps / 60 bps 滑点）→ 盘口点差达标时的 `MARKET` 兜底；减险 `reduceOnly` 平仓拥有独立 5 轮通道（L084）；未知结果严格按 L039/L091/L092/L093（满 `requestValidityMs` + `!sawWorkingOrder` + 连续 2 次干净 `null` + 后置 `account(['STRCUSDT'])` 校验，兼容 `one-way`/`hedge`）核验，失败转 `attention` + `halted` + 飞书加急告警。
  - L205 双向防撞：Apyx 开挂单前核查 Binance 外部 `STRCUSDT` 持仓/挂单（包含远端空仓被 ADL/强平/外部平清归零时的漂移核对）及本地 `locks`/`native_spread_rules`；`native-spread`、`aster-wick` 与设置页关闭 `oil` 模块（`oilSwitchBlockers`）均实时拦截 Apyx 活跃/未结或建库失败（fail-closed）期间的 `STRCUSDT` 操作。
  - **崩溃恢复与停机排空**：CoW 成交认领与建仓/卖单退出记录、Binance 对冲结果与仓位累计均采用单事务原子落库；冷启动 `recoverOnBoot` 单飞执行，核查未结 `approve`、未结 Binance 委托、中断中的 `hedging`/`unwinding` 持仓与远端孤儿 CoW 单（有钱包但 CoW API 不可达时保持阻断实盘启动）；到期未报成交订单须满 `validTo + 60s` 后查链上 `GPv2Settlement.filledAmount`，若发现晚成交立即落盘 `attention` 持仓并停机阻断重启；服务优雅停机时先排空在途对冲并撤清全部未终态买单，再刷新飞书告警并关闭 `apyx-exec.sqlite`。

### 6.4 实盘 CoW 成交核验与恢复（R3）

EOA 以热钱包、Vault 以金库作为订单所有者和收款人。单笔查单、冷启动账户历史、Vault 作废回执按同一套条件核对 UID、签名方式、有效期、代币、卖量与最低买量。两种交易方向均使用 CoW 的 `sell` 型 FOK。只有状态为 `fulfilled`、卖量等于签名全量、实收买量达到签名下限且结算合约的 `filledAmount(uid)` 与卖量相符，才在同一笔 SQLite 事务中认领订单和仓位，再按实际敞口开空或平空 STRC。重复回报和迟到的撤单应答保留首次认领结果。

签名字段 `feeAmount` 与累计签名手续费 `executedFeeAmount` 均为零，所以 `executedSellAmountBeforeFees` 等于 `executedSellAmount`。协议另外报告的动态 `executedFee` 可为正，实际收付已经反映这笔费用。买入数量取订单簿的 `executedBuyAmount`，包含价格改善。按签名层最长有效期 600 秒回溯至多 51 个主网时隙的区块，每次最多查 32 块。自动记账要求在最终链上找到与 UID、所有者、两种代币、实际收付和签名手续费相符的 GPv2 `Trade` 日志。[CoW OrderBook 字段](https://github.com/cowprotocol/services/blob/main/crates/orderbook/openapi.yml) · [GPv2 结算合约](https://github.com/cowprotocol/contracts/blob/main/src/contracts/GPv2Settlement.sol)

**最终性与失败恢复。** 实盘按以太坊主网 `finalized` 头读取 `filledAmount(uid)`，每次 `eth_call` 都使用规范区块哈希和 `requireCanonical: true`。最终头时间尚在有效期内时，零值只表示截至该块尚未成交。最终头时间严格越过 `validTo` 后，在其高度以内定位最后一个仍可成交的区块（最多 32 次查块），以免读到 GPv2 清理后的零值。本地超过 `validTo + 60s` 且最终链证实到期零成交后才能释放档位。EOA 的链下撤单应答和 Vault 作废交易回执均需经过订单核验。[按规范区块哈希读取状态（EIP-1898）](https://eips.ethereum.org/EIPS/eip-1898)

**历史块祖先证明（R3）。** 二分只定位可能的到期边界。执行器先证明首个过期块是主网最终头的祖先，再用它的父哈希核对最后有效块，按该块哈希读取结算状态。成交日志所在块须属于同一条父链。执行器按日志块哈希重新查询 GPv2 `Trade`，核对原 UID、所有者、币对与两侧实际数量。节点暂时查不到该 UID 的日志时保留订单并重试。最终日志若与订单簿数量冲突，在有效期及宽限结束后转人工核对。

历史哈希合约按 EIP-1898 固定锚点调用 EIP-2935。对旧区块或不支持该合约的节点，每次沿连续父哈希最多核对 16 块。到期与成交阶段按 UID 分别保存起始锚、目标高度和进度。重启后从检查点继续，最终头向前推进时可分批证明旧锚与后续最终头的关系。与最终锚冲突的区块仍须重查。归档与成交认领原子保存最终锚和状态块哈希，并清理本单游标。仅有旧状态块哈希的在途仓位和旧归档按本节规则补核。

最终头滞后、节点不支持最终头或暂缺历史状态时，订单保留原因并继续占用档位，重启后继续核对。可暂停实盘、更换支持最终头、规范哈希查询及历史状态的主网 RPC。切换后重新恢复，旧节点在途结果失效。Vault 合约只把零成交订单写为作废；EOA 若自行在链上作废，须人工排查先成交后作废。已最终确认的卖量、实际收付日志与一致的订单簿明细到齐后，每笔订单只记账和对冲一次。过了上述宽限且最终链已覆盖到期，仍只有卖量、缺实际买量或证据互相冲突时，保留原账并转「待人工核对」。已核实成交的孤儿单也转人工。人工按 UID 核对成交、钱包收付与 Binance 净空仓，处置敞口后从持仓页归档。

还原旧备份时，先按模块 appData、签名条款和 UID 划定范围。未落盘的孤儿单在撤销前须通过规范块上的 EOA 签名恢复，Vault 另核对证书中的订单、签名 Operator 和 epoch。历史状态和累计数为零的孤儿单只有在最终链证实到期零成交后才结束恢复。EOA 撤单尚未送达时保留恢复阻断。Vault 自动撤单按明确的 UID 每批最多 50 笔，其余单继续跟踪。相同条款和同秒有效期会产生同一 UID；买单留到下一拍，手动退出返回可重试的 `order_uid_exists`。订单簿报告 `DuplicatedOrder` 时跟踪原 UID。

**孤儿单和日志分页恢复（R3）。** 完整读取账户历史后，本模块候选单按交易地址、钱包模式和 UID 写入恢复队列。在队 UID 也占用原订单身份。每轮最多核对 64 笔，待查项在调用 RPC 前移到队尾。单笔失败原因随 UID 保留，重启从原队列继续。已知 UID 从账户页消失时，按原 UID 单查。存在待核项时保持实盘启动阻断，已证实的其他订单照常处理。

跨轮续证须连接本轮取得的实际最终头。两页共最多覆盖 51 块，已证明来自旧分支的候选日志会被跳过。按规范区块哈希重读后，同一事件的重复投递只计一次。相同 UID 的规范收付互斥、出现在多个规范块或证据尚未读齐时，保留待核状态并重试。原来只存锚哈希的归档单和活动仓位分批重核。新证明版本、区块哈希、成交认领在同一事务保存。

本地每轮复核最多 8 笔旧归档，覆盖实盘 `canceled`、`expired`、旧版按 `DuplicatedOrder` 拒绝或与账户记录冲突的订单，以及活动仓位关联的成交。仍在有效期或宽限内的旧撤单恢复跟踪，保留原档与归档来源；若后来证实成交，交由人工核对既有对冲。已过期的旧单可直接按 UID 查最终有效块，即使订单簿查无也能核清。已核清的归档保存规范区块哈希。旧买入仓只有在原 UID、仓位、FOK 全额卖量和 `Trade` 实际买量均吻合后才自动续开 STRC 对冲，缺少原单或账面冲突时保留人工记录。备份和账户历史均缺少 UID 的订单只能按钱包收付人工追溯。

**回滚。** 基线为 `v0.194.0`（`e9ab93b1`），执行库 v2 增加四个可空字段，记录状态块哈希、最终锚哈希、证明版本及旧归档来源，并增加孤儿单恢复队列表。旧版可读取同一版本的库。先停用实盘，核清在途与人工待核订单，结清对应的 apxUSD 和 STRC 敞口。停服备份执行库及钱包配置。如果需要退回旧版，停服期间将 `apyx-wallet.json` 安全移出数据目录，再按 `sudo bash install.sh --version v0.194.0` 回退并保持实盘关闭，避免旧版按原规则重新处理同一批历史回报。

### 6.5 STRC 平空与账户归属恢复（R3）

部分仓位卖出后，立即平空和重启补平使用同一份累计成交账。按已核实卖出的 apxUSD 原生数量占比计算累计应平 STRC，扣除已平数量及在途平空单尚可成交的数量后，按 Binance 当前数量步长向下取整一次。卖出至少 99.5% 时继续沿用清尾仓规则。

实盘 CoW 买单在提交前记录 Binance 的交易所、环境、账户身份和账户模式。仓位继承原买单的绑定，Binance 委托在发送前记录同一绑定。更换同一账户的凭据可以继续核对。账户不符、旧委托缺少原账户证据、旧仓位无法从唯一原买单确定钱包时，保留原账和在途请求，转人工核对。旧的页面快照仅展示读取当时的账户，不能证明历史委托的归属。

实盘卖币和新发 STRC 委托均须核实本仓唯一原买单的最终收付。自动平空还会核对仓位累计卖出量和实收 USDC。冷启动期间也逐仓检查。暂缺最终 Trade 时可以认领已经证实的卖单，待原买单补证后按累计缺口平空。已转人工的仓位仍可补证，补证成功保留人工状态。点击「仅平清 STRC 空单」会先向原账户复查本仓尚在途的委托，核清后按最新敞口减仓。

发送 STRC 委托前按原 UID 核对实际空仓与该账户全部未平仓位的净空总量。停机期间发生 ADL、外部平仓或出现无法归属的挂单时，保留原仓待核。无需补平时，精确缺口为零可直接结束，小于实际步长时只需合约规则。

**旧在途单的人工结案。** 从原 Binance 账户历史取得含客户端单号、交易所单号、方向、原量、累计成交量、均价及终态的记录，并从同一账户的原始材料确认 UID、环境和账户模式。核清 CoW 收付以及两侧实际敞口，在持仓页执行「人工核实归档」。未结委托继续占用 `STRCUSDT`，直至逐笔结案。只有查无、只有当前配置或缺少成交证据时，保留未知。

停服并备份 `apyx-exec.sqlite` 及 WAL，保留原始凭据。把已核实的账户和终态订单字段整理为下列 JSON 结构，UID、订单号和数量使用十进制字符串，`time` 和 `updateTime` 分别取交易所的创建与更新时间（毫秒）。一份文件只处理一笔委托。示例值须换成原始凭据记载的值。

```json
{
  "environment": "mainnet", "accountMode": "standard", "uid": "123456",
  "order": {
    "clientOrderId": "apx-h1-example", "orderId": "24680", "symbol": "STRCUSDT",
    "side": "SELL", "positionSide": "BOTH", "reduceOnly": false, "type": "LIMIT", "timeInForce": "IOC", "price": "100",
    "origQty": "3.9", "executedQty": "1", "avgPrice": "100", "cumQuote": "100", "status": "CANCELED",
    "time": 1799999990000, "updateTime": 1800000000000
  }
}
```

在该版本的代码目录执行 `node src/apyx/settle-archived-hedge.ts <执行库路径> <已核实回执.json>`。工具核对已归档仓位、原单条款、时间和成交量。累计成交额取原账户的 `cumQuote`，零成交时均价与成交额均须为零。旧单已记部分成交时，在文件顶层附上 `previousFill`，例如 `{"executedQty":"0.5","cumQuote":"50"}`。取同一原单在已记数量处的原始累计价款，或汇总对应逐笔成交。已记成交和本次新增成交的价款分别核对原买卖限价。缺少依据时原单仍待核。

结案按各委托累计成交账重建该方向的仓位均价，手续费沿用 0.045% 估算。原委托、原仓位、回执摘要及文件 SHA-256 与结案结果在同一事务保存。重复输入同一文件只结案一次。逐笔核清后重启，正常启动检查仍会核对原账户实际仓位和挂单。

风险涉及真实钱包卖币、Binance 开平空与跨进程重启。回滚基线为 `v0.195.0`。回退前停止实盘，按订单 UID 和 Binance 客户端单号核清两腿并结清敞口。停服备份执行库、WAL 与钱包配置后再回退。仍有未知单时保持停服并保留较新账本。

### 6.6 实时理论 CR 的 STRC 基准价对齐到 CR 轮次更新时刻（v0.203.1，R3，回滚版本 v0.203.0）

**问题。** 官方 `Capped CR` 在美股盘前和夜盘也会更新，Chainlink `STRC / USD` 只在常规交易时段更新。旧公式用永续现价除以 Chainlink `STRC / USD` 最新值，等于把 CR 已经反映的 STRC 涨跌再算一遍。2026-12-07 08:22 UTC 的实况：CR 在 06:50 更新为 `0.927728`，Chainlink STRC 仍停在上周五收盘的 `87.10`，永续 `91.66`，旧公式得出 `0.968`，正确值在 `0.925` 到 `0.929` 之间。

**用户可见变化。**

- 行情监控的「实时理论 CR」和 `apxUSD / 理论 CR` 折价改按同一时间基准计算，标签由「STRC vs 预言机」改为「STRC 较 CR 更新时」，协议栏显示所用基准价。
- 「低于 / 高于实时 CR 超阈」飞书告警按新口径评估，文案同步改为「较 CR 更新时」。
- CoW 买单、退出卖单与循环贷的保守定价锚 `min(cappedCr, liveEstimatedCr)` 使用同一基准。旧口径有两个方向的偏差。CR 已随 STRC 下调、Chainlink STRC 仍是更高的旧值时，锚被压得过低：买单偏保守，非紧急退出的触发比率和底线偏低。CR 已随 STRC 上调、Chainlink STRC 仍是更低的旧值时，旧口径算出的实时 CR 偏高（上面的实况约高 4%），永续随后回落也压不低锚，买价失去这段下跌保护；新口径下永续低于 CR 更新时刻的价格就会压低锚。

**做法。**

- 基准价 `strcRefUsd` 取 `cappedCrUpdatedAt` 所在分钟的 STRC 永续 1 分钟 K 线：前半分钟用开盘价，后半分钟用收盘价。来源依次为 Binance `GET /fapi/v1/markPriceKlines`（标记价）与 Hyperliquid `candleSnapshot`（`xyz:STRC`，成交价），先读 Binance。返回的 K 线开盘时间与请求分钟不一致时拒收。
- 两处都取不到时，只有 Chainlink `STRC / USD` 的更新时间与 CR 轮次相差不超过 5 分钟才用它作基准，否则 `strcRefUsd` 为空。
- 基准价按 `轮次号:更新时间` 缓存在内存，取到 Binance 基准后该轮次不再读取，保留最近 4 个轮次。失败后 60 秒内不重试。新轮次的基准价先于链上快照切换写入，轮次之间不沿用旧基准。
- 快照 `protocol` 增加 `strcRefUsd`、`strcRefAt`、`strcRefSource`、`strcVsRefPct`。`strc.perpVsOraclePct` 保留原义（永续对 Chainlink STRC），只用于「STRC 永续合约对照」栏。
- `computeConservativeAnchor` 的入参 `strcOracleUsd` 改名 `strcRefUsd`，公式和 β 不变。七处调用经 `anchorStrcRef` 取基准：引擎现价来自 Binance 执行连接器的盘口，基准来源是 Hyperliquid K 线时两者不是同一场所，两所价差会按 β 进入锚，这种组合下基准按缺失处理。Binance K 线和时刻对齐的 Chainlink 基准照常使用。
- 循环贷引擎用钱包自读的 `cappedCr` 定价，只有钱包读到的喂价更新时间与采集快照的 `cappedCrUpdatedAt` 相同（同一轮次）时才用快照里的基准，否则按缺失处理；钱包没读到 CR、改用快照 CR 时直接用快照的基准。不比较 CR 数值：钱包对 CR 截断到 6 位小数，采集快照四舍五入，同一轮次的数值也可能差 `0.000001`。
- 采集每轮先读 Binance K 线。只取到 Hyperliquid 基准时照常缓存并用于页面和告警，之后至少间隔 60 秒再试一次 Binance，取到就覆盖。
- 基准价读取有 5 秒总时限，采集健康时间戳取链上与行情两路读取完成的时刻，不被基准价读取的耗时放宽。同一轮次取不到基准时写一条日志，之后至少间隔 60 秒重试，不重复写。

**缺基准时的行为。** `estimatedLiveCr` 为空，页面只显示官方 CR，实时 CR 告警不评估。休市（CR 超过两小时未更新）时按原规则拒绝挂新买单并暂停非紧急退出卖单。CR 两小时内更新过时，定价锚退回 `cappedCr`，此时锚不再随 STRC 永续下跌而降低，最长持续到基准取到或 CR 满两小时未更新为止。缺基准没有单独的飞书告警和健康状态，只有上面那条日志。

**已知局限。** 页面的实时理论 CR、告警和观察模式用行情监控的主参考场所现价，基准可能来自另一场所的 K 线，两所价差会按 β 带入显示值，不影响实盘定价。循环贷在观察模式或未配置对冲账户时，现价取自行情监控，Hyperliquid 基准仍会被丢弃，方向偏保守。CR 更新时刻落在尚未收盘的那一分钟后半段时，基准取读取那一刻的价格，偏差不超过一分钟内的波动。

**影响面。** `src/apyx/model.ts`、`strc.ts`、`feed.ts`、`exec-types.ts`、`exec-engine.ts`、`flash-loop-engine.ts`、`alerts.ts`、`web/src/ApyxPage.tsx`、`scripts/dev-apyx.ts` 及对应测试。不改数据库、配置、钱包文件、合约和部署脚本。

**回滚。** `sudo bash install.sh --version v0.203.0`，无数据迁移，直接回退即可。

**本次不做。** 不改 β、对冲比率和档位参数；不把基准价落库（重启后按当前轮次重新读取 K 线）；按 `apxUSD / (STRC/100)` 简化开仓条件的方案另行决定。

**未在真实环境验证。** 本机访问不了 Binance，`markPriceKlines` 只用替身应答测过；Hyperliquid `candleSnapshot` 用真实接口读过 2026-12-07 06:50 的 K 线（`92.099`）。未在实盘上观察定价锚变化。CR 轮次的 `updatedAt` 与协议内部取 STRC 价的时刻之间的差值未核实，差值内的 STRC 波动仍会带入实时 CR。

## 7 Apyx 飞书行情与砸盘监控（v0.188.0，R2）

- **风险定级与回滚**：**R2（中风险）** — 仅增只读链上 `eth_getLogs` 扫描、飞书监控规则评估、`apyx.sqlite` 三张新增表（只加不改）、仅限登录会话的 `/api/apyx/alerts*` 路由及前端配置面板；不触碰 CoW 实盘执行逻辑、`apyx-exec.sqlite`、热钱包、`config.json`、`secrets.json`、只读令牌白名单或 `install.sh` / systemd。**回滚版本**：**`v0.187.0`**（`sudo bash install.sh --version v0.187.0`；旧版本只读 `oracle_rounds` 与 `apyx_samples`，自动忽略新增三表）。
- **机器人通道与开关边界**：复用平台既有 `secrets.json` 飞书机器人——优先 `feishuMonitor`（`notify-monitor.sqlite`，当仅启用 `apyx` 或 `optionsIv` 且配置 `feishuMonitor` 时也会自动开启），未配置时回落主告警机器人 `feishu`（`notify.sqlite`）；不新增自定义 Webhook 输入。总开关默认 `enabled: false`（升级重启不自动刷屏），在 `#/apyx`「行情监控」页内展开「飞书行情与砸盘监控」面板开启并可直发测试消息（60 秒限频）；不纳入 `#/feishu-alerts`（该页仅管无参数执行开关 `apyx-fault`/`apyx-progress`）。
- **覆盖规则与口径（`src/apyx/alerts.ts`）**：
  - **`apx_dump_tx`（apxUSD 单笔大额砸盘，默认 `≥ 100,000 apxUSD`）**：通过 `createApyxRpcClient().fetchCurveApxUsdcSwaps` 调用 `eth_getLogs` 监听 Curve `apxUSD/USDC` 池 `TokenExchange`（`sold_id=0 → bought_id=1`，要求 `coinsVerified=true`，按 `<= 40` 块分片、单轮最多 3 片 `120` 块、正常增量固定保留 2 块回看重叠覆盖备节点 1–2 块同步滞后与链顶 1 块重组、忽略 `removed: true`，且使用独立 `logCooldownUntil` 冷却表避免影响主 `eth_call` 快照）；同 `txHash` 拆单合并，按 `txHash` 持久化去重（冷启动或重新启用时以当前区块建立 `minScanBlock` 基线、不补报历史砸盘，配置停用/重置通过代次淘汰在途异步扫描），单轮超 3 笔尾部自动汇总防刷屏。
  - **`apx_dump_window`（5 分钟累计砸盘，默认 `≥ 300,000 apxUSD`）**：基于 12 秒/块估算链上时间的 5 分钟滑动窗口累计，触发后按 `cooldownMinutes` 冷却、回落至半阈以下静默重武装。
  - **`live_cr_discount` / `live_cr_premium`（偏离实时理论 CR，默认折价 `≥ 4.0%` / 溢价 `≥ 2.0%`）**：双独立阈值（避免常态折价导致对称阈值误报），要求 ETH RPC 与 STRC 均新鲜且 `coinsVerified=true`。
  - **`capped_cr_discount`（相对官方 Capped CR 脱锚，默认 `≥ 6.0%`）**：不依赖 STRC，STRC 不可用时仍保底。
  - **`cr_floor`（官方 Capped CR 跌破下限，默认 `≤ 0.90`）与 `cr_round_drop`（官方 Capped CR 单轮骤降，默认 `≥ 1.0%`）**：`cr_floor` 回差重武装线封顶 `0.9999` 防触顶锁死；`cr_round_drop` 按新到的 `cappedCrRoundId` 天然去重。
  - **`apy_vault_discount`（apyUSD 金库折价，默认 `≥ 3.0%`）、`curve_usdc_low`（Curve 池 USDC 占比，默认 `≤ 15.0%`）、`morpho_util_high`（Morpho 两核心池利用率，默认 `≥ 95.0%`，按 `marketId` 独立追踪）、`source_stale`（ETH RPC 连续异常/过期 `≥ 5 分钟`）**。
  - 统一 `cooldownMinutes`（默认 30 分钟，1–1440）、`hysteresisPct`（默认 0.5 百分点，0–20）与 `notifyRecovery`（默认开启，状态规则越过回差带回归后推送恢复通知）；所有数值阈值均可留空关闭。
- **高频轮询联动与存储**：开启飞书监控（`enabled === true`）后 `createApyxFeed` 自动维持 **30 秒**活跃轮询，防止无人看页时退回 5 分钟漏掉短时砸盘与脱锚。配置（含乐观锁 `revision`）、规则状态（含砸盘块游标与最近 200 条已报 `txHash`）与最近 100 条触发历史落盘至 `apyx.sqlite` 新增三表（`apyx_alert_config`、`apyx_alert_state`、`apyx_alert_history`），库损坏时保存答 503 且不影响主快照。
- **飞书卡片样式与同轮合并（v0.208.0，R2，回滚版本 `v0.207.0`）**：告警、恢复与测试消息统一改为飞书 Card JSON 2.0（`msg_type: 'interactive'`，经 `src/service/feishu-card.ts` 与 `outbox.card_json` 发送）：按严重级别着色（`critical` 红、`warning` 橙、`info` / 测试蓝、`recovery` 绿），每项告警仅展示 2 栏核心 KPI 与简短元信息，去除正文冗余前缀与时间戳；同一轮轮询内砸盘扫描与快照规则同步合批（`beginPollBatch`/`flushPollBatch`），多项告警合并为单张卡片、告警与恢复严格分卡，且底部 `apxUSD / CR / Curve USDC` 共享行情条整卡只出现一次；`apyx_alert_history.message` 同步精简为单行核心摘要，批量入队失败时同批所有状态规则保持 `armed = true` 并退避重试。
- **接口（`src/apyx/http.ts`，仅登录会话，只读令牌 403，不入 `ReadViewCache`）**：`GET /api/apyx/alerts`、`POST /api/apyx/alerts`（带 `expectedRevision`）、`POST /api/apyx/alerts/test`；`GET /api/apyx` 快照附轻量只读摘要 `alertsSummary`。

## 8 ERC-1271 代理金库（ApyxCowVault）冷热分权扩展（R3）

在保留第 6 节 EOA（`eip712`）兼容路径的前提下，新增专用冷热分权合约金库 `contracts/ApyxCowVault.sol`（`eip1271`）：资金与资产权限留存冷钱包/Safe 多签掌控的 `owner`，服务器仅保留零提币/零授权权限的 `operator` 热私钥用于链下签单及紧急链上风控作废，且严禁两模式静默降级或互换。

### 8.1 合约与冷热分权边界（`contracts/ApyxCowVault.sol`）

- **回滚基线**：**`v0.193.0`**（当前分支已变基对齐主干提交 `bc5c2c55`，回滚命令 `sudo bash install.sh --version v0.193.0`；另见 §8.4 关于 `v0.193.0` 及之前 `v1` SQLite 与 `v0.184.1` 引入 `apyx-exec.sqlite` 前基线的停机清理步骤）。

- **主网硬编码协议地址**：无升级代理、不可自毁，外围关键资金/状态变更函数均受重入锁（`_status`）保护；`receive()` 一律 `revert EthRejected()`，仅保留 `withdrawETH` 应对强制注币救援。
  - `MAINNET_CHAIN_ID = 1`
  - `USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`、`APX_USD = 0x98A878b1Cd98131B271883B390f68D2c90674665`
  - `SETTLEMENT = 0x9008D19f58AAbD9eD0D60971565AA8510560ab41`（`GPv2Settlement`，`COW_DOMAIN_SEPARATOR = 0xc078f884a2676e1345748b1feace7b0abee5d00ecadb6e574dcdd109a63e8943`）
  - `VAULT_RELAYER = 0xC92E8bdf79f0507f65a392b0ab4667716BFE0110`（`GPv2VaultRelayer`）
  - `CR_ORACLE = 0x2037a5Eb67aa9B2FBF50042B724D8c4dB80F23b4`（Chainlink Capped CR，8 位小数 `1e8`）
- **冷钱包 `owner`（`Ownable2Step`）**：通过 `transferOwnership` + `acceptOwnership` / `cancelOwnershipTransfer` 两步交接，永久禁用 `renounceOwnership()`（回滚 `RenounceOwnershipDisabled()`）；构造与设参强约束 `owner != operator` 且非零 `pendingOwner != operator`。`owner` 独占：
  - 存取与救援：`withdrawToken`、`rescueERC20`、`withdrawETH`；
  - 有界授权：`approveRelayer`（硬上限 `MAX_USDC_APPROVAL = 10_000_000 * 1e6`、`MAX_APX_APPROVAL = 10_000_000 * 1e18`，兼容先归零非零授权的 USDT 式代币及无返回值 ERC-20）、`revokeRelayerApprovals`；
  - 护栏、任免与解停：`setGuardConfig`、`setOperator`、`pause`、`unpause`（以及与 `operator` 共享紧急作废/急停权）。
- **热钱包 `operator`**：链上**零提币、零转账、零授权、零改护栏、零 `unpause` 权限**；仅能链下签名 `VaultOrderApproval(bytes32 orderDigest,uint256 epoch)`，以及在链上触发 `emergencyPause()`（锁定后须由 `owner` 调用 `unpause()` 恢复）、`bumpOrderEpoch()` 与 `invalidateCowOrder` / `invalidateCowOrders`（单批上限 `MAX_INVALIDATE_BATCH = 50`）。
- **Owner 有界授权风控要求**：合约层不设单笔/单 Epoch 累计买入总额封顶或链上 `STRC` 辅助校验；若美股休市期间 `CR_ORACLE` 在 `maxOracleStaleSec`（默认 `7` 天）内合理未更新且恰逢市场暴跌叠加 `operator` 私钥泄露，被盗签名单的最大成交敞口受限于当前 `VAULT_RELAYER` 的 `USDC` 授权额度。**`owner` 必须仅按实际风险预算分批设置 `approveRelayer` 上限，切勿直接满额授权 `10,000,000` 硬顶。**

### 8.2 `isValidSignature` 8 位护栏、跨边隔离与 CoW `eip1271` 撤单

- **签名与域绑定**：`isValidSignature(bytes32 orderDigest, bytes calldata signature)` 严格 `view`（返回 `0x1626ba7e` / `0xffffffff`，并配套 `inspectOrder` 返回原因码 `0..20`）。校验 `block.chainid == 1`、`!paused`、`!invalidatedDigests[orderDigest]`、`operator != address(0)`；解码 `signature`（`>= 576` 字节；不足返回 `0xffffffff`，若 ABI 偏移指针非法则在 `abi.decode` 回滚而不放行），校验证书域 `ApyxCowVault` v1 与 `epoch == orderEpoch`、ECDSA 长度 `65` 字节 + EIP-2 低 `s`（`<= SECP256K1N_HALF`）+ `v ∈ {27, 28}` + `ecrecover == operator`，并在链上重算 `GPv2Settlement` 订单摘要严格等于 `orderDigest`。
- **订单字段锁定**：`receiver == address(this)`、交易对仅限 `USDC <-> apxUSD`、`feeAmount == 0`、`kind == keccak256("sell")`（FOK）、`partiallyFillable == false`、`sellTokenBalance == BALANCE_ERC20`、`buyTokenBalance == BALANCE_ERC20`、非零数量、`block.timestamp < validTo <= block.timestamp + maxOrderDuration`（`[60, 600]` 秒，默认 `600` 秒）。
- **预言机与 8 位整数交叉相乘护栏**：
  - 读取 `CR_ORACLE.latestRoundData()`，要求 `answer > 0 && roundId > 0 && answeredInRound >= roundId && updatedAt > 0 && updatedAt <= block.timestamp`、`block.timestamp - updatedAt <= maxOracleStaleSec`（`[3_600, 1_209_600]` 秒，默认 `604_800` 秒覆盖周末与长假）及 `minOracleCr <= answer <= maxOracleCr`（配置范围 `[0.10e8, 1.05e8]`，默认 `[0.80e8, 1.00e8]`）。
  - 买单（`USDC -> apxUSD`）：`effectiveMaxBuy = min(ownerMaxBuyPrice, floor(cr * (10_000 - minBuyDiscountBps) / 10_000))`，校验 `sellAmount * 1e20 <= buyAmount * effectiveMaxBuy`（`CROSS_MUL_SCALE = 1e20`，零 1-wei 舍入绕过）。
  - 卖单（`apxUSD -> USDC`）：受 `allowSellOrders` 控制；`effectiveMinSell = max(ownerMinSellPrice, minSellCrRatioBps == 0 ? 0 : ceil(cr * minSellCrRatioBps / 10_000))`，校验 `buyAmount * 1e20 >= sellAmount * effectiveMinSell`。
  - **跨边隔离不变量**：`_setGuardConfig` 与 `src/apyx/vault-deploy.ts:validateGuardConfig` 在 `allowSellOrders == true` 时强制校验 `ownerMinSellPrice > ownerMaxBuyPrice` 且 `(minSellCrRatioBps == 0 || minSellCrRatioBps > 10_000 - minBuyDiscountBps)`；`DEFAULT_VAULT_GUARD_CONFIG` 默认 `ownerMaxBuyPrice = 92_000_000n`（`$0.92`）、`minBuyDiscountBps = 800`（`8%`）、`allowSellOrders = false`、`ownerMinSellPrice = 94_000_000n`（`$0.94`）、`minSellCrRatioBps = 9_500`（`95%`），保证任意有效 CR 下均有 `effectiveMaxBuy < effectiveMinSell`。
- **CoW `eip1271` 撤单与同块成交竞态保护**：CoW Orderbook API 对非 ECDSA 订单拒绝离链 `DELETE /api/v1/orders` 与 `replacedOrder`（HTTP 400 `OnChainOrder`）。常规临期与锚价上行靠短 `validTo` 零 Gas 过期；需要主动废单时经 `invalidateCowOrders` 或 `bumpOrderEpoch`（`>50` 笔）或紧急 `emergencyPause()` 处置。`_invalidateCowOrder` 先查询 `GPv2Settlement.filledAmount(orderUid)`，仅当 `filled == 0` 时调用 `invalidateOrder(orderUid)`，防止同块 Solver 先成交后被误标 `2^256 - 1`。

### 8.3 编译产物、离线部署脚本与打包边界

- **本批核心变更清单**：
  - 合约与构建产物：`contracts/ApyxCowVault.sol`、`contracts/test/ApyxMocks.sol`、`scripts/apyx-compile.ts`、`src/apyx/vault-artifact.ts`、`src/apyx/vault-deploy.ts`、`scripts/deploy-apyx-vault.ts`；
  - 后端与服务接线：`src/apyx/cow-eip712.ts`、`src/apyx/cow-client.ts`、`src/apyx/wallet.ts`、`src/apyx/exec-types.ts`、`src/apyx/exec-store.ts`、`src/apyx/exec-engine.ts`、`src/apyx/http.ts`、`src/service/apyx.ts`、`src/service/main.ts`；
  - 前端与预览/测试/文档：`web/src/{ApyxHistoryTab,ApyxPage,ApyxTradeTab,ApyxWalletTab,DomainTradeRecovery}.tsx`、`web/src/apyx-exec-form.ts`、`web/src/styles.css`、`scripts/dev-apyx.ts`、`test/apyx-vault-contract.test.ts`、`test/apyx-{cow-eip712,exec,page}.test.ts`、`docs/apyx.md`、`docs/frontend.md`。
- `scripts/apyx-compile.ts`（`solc 0.8.30`，无 immutable，输出 `src/apyx/vault-artifact.ts`）与 `src/apyx/vault-deploy.ts`（零联网纯 calldata 编码、`VaultOrderApproval` 签名与状态解码）。
- `scripts/deploy-apyx-vault.ts` 提供 `--encode-deploy`、`--encode-owner-call` 与只读 `--inspect`（`inspectVaultOnchain` 按合约 `maxOracleStaleSec` 与 `[minOracleCr, maxOracleCr]` 计算 `oracle.valid: boolean`，异常/陈旧/越界/缺状态统一 `false`）；严禁读取私钥或广播交易。
- `deploy/package.sh` 与 `deploy/component-digests.mjs`：`contracts/`、`scripts/apyx-compile.ts`、`scripts/deploy-apyx-vault.ts`、`scripts/dev-apyx.ts`、`test/` 均不入发布压缩包；`src/apyx/vault-artifact.ts` 与 `src/apyx/vault-deploy.ts` 仅归属 `executor` 组件，`control` / `market` / `dex` 摘要零变化。

### 8.4 后端接线、`apyx-exec.sqlite` v2 迁移与回滚边界

- **CoW 签名、撤单与服务接线（`src/apyx/cow-eip712.ts`、`src/apyx/cow-client.ts`、`src/apyx/exec-engine.ts`、`src/service/apyx.ts`、`src/service/main.ts`、`scripts/dev-apyx.ts`）**：
  - `src/apyx/cow-eip712.ts` 新增 `signVaultCowOrder`（`signingScheme: 'eip1271'`，`from` / `receiver` / `orderUid.owner` 为金库地址，`operator` 仅签署 `VaultOrderApproval(orderDigest, epoch)`）；`src/apyx/cow-client.ts` 在 `cancelOrders` 运行时拒绝非 `'eip712'` 载荷走离链 `DELETE /api/v1/orders`。
  - `src/apyx/exec-engine.ts` 支持 `eoa` / `vault` 双模式执行、Vault 挂单链上 `invalidateCowOrders` / `bumpOrderEpoch` 作废、按仓位串行互斥退出、`oracleValid !== true` / 缺 Gas fail-closed 阻断及冷启动孤儿单对账；`src/service/apyx.ts` 暴露 `tradingAddress()`，`src/service/main.ts` 将 `walletAddress()` 与 `tradingAddress()` 同时纳入 MEV / Aster-Wick 跨模块钱包互斥检查；`scripts/dev-apyx.ts` 同步升级本地离线预览替身以覆盖 ERC-1271 Vault 流程。

- **热钱包配置与持续核验（`src/apyx/wallet.ts`、`src/apyx/exec-types.ts`、`src/apyx/http.ts`）**：
  - `apyx-wallet.json` 扩展支持 `mode: 'vault'`（字段 `operatorPrivateKey`、`vaultAddress`、可选 `expectedOwner`、`rpcUrl`），拒绝 `expectedOwner`、`operator` 与 `vaultAddress` 任意两两重合；保留 `mode: 'eoa'` 兼容路径。
  - 传入 `expectedOwner` 时强制当场核验链上 `codeVerified && vault.owner === expectedOwner`（失败或 RPC 异常直接回滚删除钱包文件拒绝录入），并在运行时巡检、实盘前阻断与退出卖单前持续校验。
  - `validateApyxExecConfig` 允许 `minEthGas` 配置低至 `0`（默认仍为 `0.008` ETH，Vault 纯短有效期无 Gas 模式）；`POST /api/apyx/exec/wallet/approve` 在 Vault 模式下返回 `403`（拒绝热钱包代为授权）。
  - 新增金库只读/应急接口（仅登录会话，只读令牌 403）：`POST /api/apyx/exec/vault/owner-calldata`（只读生成 Owner/Safe calldata）、`POST /api/apyx/exec/vault/emergency-pause`（`requestId` + `confirmWallet` 核对 `tradingAddress`）、`POST /api/apyx/exec/vault/invalidate-orders`（支持 `mode: 'orders' | 'bump_epoch'` 与 `orderUids`）。
- **SQLite v1 -> v2 无损迁移（`src/apyx/exec-store.ts`）**：
  - `APYX_EXEC_SCHEMA_VERSION = 2`：`ApyxExecStore.migrate()` 对既有 v1 `apyx-exec.sqlite` 幂等执行 `ensureColumn`，向 `apyx_cow_orders` 补齐 `wallet_mode`（默认 `'eoa'`）、`vault_address`、`signing_scheme`（默认 `'eip712'`）、`operator_address`、`vault_epoch` 并在 `(owner, status, valid_to)` 建索引；向 `apyx_positions` 补齐 `wallet_mode`（默认 `'eoa'`）、`vault_address`、`trading_address`；新建 `apyx_vault_txs` 记录链上 `emergencyPause` / `bumpOrderEpoch` / `invalidateCowOrders` 的 Gas、交易哈希与 L213 块哈希回执，并将 `PRAGMA user_version` 升至 `2`。
  - **高版本防降级保护与回滚说明**：
    - `ApyxExecStore.migrate()` 强校验 `if (version > APYX_EXEC_SCHEMA_VERSION)` 直接抛错拒启。
    - **回滚至 `v0.193.0`（`sudo bash install.sh --version v0.193.0`，含早期 R3 `APYX_EXEC_SCHEMA_VERSION = 1` 构建）与 R3 之前基线（`v0.184.1`）**：
      - 先在界面或金库上完成停机作废（`invalidateCowOrders` / `bumpOrderEpoch` / `emergencyPause`）并等待在途挂单结清、平清 `apxUSD` 与 `STRCUSDT` 持仓、`revokeRelayerApprovals` 收回授权。
      - 若回滚至包含 `APYX_EXEC_SCHEMA_VERSION = 1` 的旧版（如 `v0.193.0` 或更早含 `v1` 库的 R3 构建）：因 `PRAGMA user_version = 2 > 1`，旧版 `v1` `ApyxExecStore` 会拒绝打开已升至 `v2` 的 `apyx-exec.sqlite`；须在确认无活动挂单与持仓后停机，备份归档并移出 `apyx-exec.sqlite*` 与 `apyx-wallet.json` 再启动旧版并按需重新绑定 EOA 热钱包。
      - 若回滚至 R3 一期引入前的 `v0.184.1`（无 `apyx-exec.sqlite`）：`v0.184.1` 不会打开 `apyx-exec.sqlite` 与 `apyx-wallet.json`，`apyx.sqlite` 保持零变更。

### 8.5 前端接入与验收记录

- **前端页签与冷热分权交互**：详见 [frontend.md](frontend.md)《Apyx ERC-1271 代理金库（冷热分权）前端接入》（`web/src/apyx-exec-form.ts` 同步合约与后端护栏规则、`guardDraftFromVaultState` 保留 8 位小数、`liveStartBlocker` 强校验 `oracleValid === true`、主动筛选当前 Vault `live` 活动挂单并在超 50 笔时引导切至 `bump_epoch`，弹窗二次确认后执行状态防漂移复核）。
- **本地检查与测试（变基 `origin/main` 后全部代码修改完毕实跑）**：
  - `pnpm check`：退出码 `0`（前后端 TypeScript 严格检查通过）；
  - `pnpm build:web`：退出码 `0`（`✓ 2210 modules transformed`）；
  - `node --test test/apyx-vault-contract.test.ts`：**10/10 通过**（0 失败 0 跳过，覆盖编译产物一致性、Ownable2Step 冷热分权、USDT/无返回值有界授权、ETH 拒收与重入防护、`MockGPv2Settlement` 端到端买卖结算、同块成交竞态、跨边隔离 PoC、500 轮 Fuzz 与 `effMax < effMin` 不变量、状态机守恒及 `deploy-apyx-vault.ts` 预言机校验）；
  - `node --test test/apyx-abi.test.ts test/apyx-cow-eip712.test.ts test/apyx-exec.test.ts test/apyx.test.ts test/apyx-vault-contract.test.ts test/apyx-page.test.ts`：**57/57 通过**（0 失败 0 跳过）；
  - `node --test --test-isolation=none test/executor-modules.test.ts`：**21/21 通过**（0 失败 0 跳过）。

### 8.6 一键部署 `ApyxCowVault` 状态机与极简冷钱包操作台（v0.196.0，R3，回滚版本 v0.195.0）

- **冷热分权零特权部署原理**：`contracts/ApyxCowVault.sol` 构造函数 `(owner_, operator_, config_)` 不引用 `msg.sender`，由服务器 Operator 热钱包代付主网 Gas 发起 `CREATE` 部署零合约特权，资金提取、Relayer 授权、改护栏与 `unpause()` 严格锁死在用户冷钱包 `expectedOwner`。
- **暂存文件隔离与无损回滚边界（`src/apyx/contracts.ts`、`src/apyx/wallet.ts`、`src/apyx/exec-engine.ts`）**：
  - 未完成部署前单独落盘 `apyx-vault-setup.json`（`0o600` 原子替换），绝不修改既有 `apyx-wallet.json` 白名单键集合与 `apyx-exec.sqlite` v2 表结构；同步维护零私钥线索文件 `apyx-vault-known.json`（记录 `(operator, owner, vaultAddress)`）供重录时零 Gas 自动沿用历史金库。
  - `ApyxExecEngine.walletAddress()` 返回 `operatorAddress() ?? stagedOperatorAddress()`，暂存态即刻纳入 `src/service/main.ts` 跨模块钱包互斥，而 `configured` 保持 `false`。
  - 部署前执行 fail-closed 历史合约扫描（`findExistingVaultContract`，覆盖已知线索与最近 16 个 CREATE Nonce；读不全、非十六进制 `eth_getCode` 或二次核验失败一律抛 `502 rpc_incomplete` 中止，绝不滑落发新部署）；`signVaultDeployment` 独立反序列化 `setup.guardConfig` 做二次白名单硬锁（`chainId=1`、`to=null`、`value=0`、`gasLimit <= 5_500_000n`、`0 <= maxPriorityFeePerGas <= maxFeePerGas`、最坏费用 `<= 0.25 ETH`）。
  - L095/L204/L093/L207 全闭环：广播前原子落盘含 `requestId/subject/payloadHash` 的部署记录并在重启/转正/清理前经 `syncStagedDeployCommands`（跳过在途 `inFlightCommands`）补录 `apyx_commands` 保证幂等；满 5 分钟未确认支持同 Nonce 加价 `>=25%` 替换重发；后台每 5 秒轮询核对字节码与所有权通过后原子转正为标准 `apyx-wallet.json` 并删除暂存文件，同批 Nonce 前进且连续 3 轮明确缺码（排除不完整读取及整批 RPC 异常重置计数）才收敛允许重发；各读写与异步写盘出口均先执行 `ensureStagedSetupOnDisk` 核验磁盘删密吊销。
- **新增接口与人类可读 Owner Calldata（`src/apyx/http.ts`、`src/apyx/abi.ts`、`src/apyx/wallet.ts`）**：
  - 新增 5 个仅登录会话路由（只读令牌返回 `403`，严格 `exactKeys`）：`POST /api/apyx/exec/vault/stage`、`POST /api/apyx/exec/vault/deploy`（纳入 `apyxTradeRequests` 编号写恢复）、`POST /api/apyx/exec/vault/stage/adopt`（浏览器钱包直采强核验转正）、`POST /api/apyx/exec/vault/stage/rpc`、`POST /api/apyx/exec/vault/stage/reset`。
  - `buildVaultOwnerCalldata` 扩展 `depositUsdc`（`USDC.transfer(vault, amountRaw)`，`ABI_SELECTORS.transfer = 0xa9059cbb`）、`withdrawToken(amount)`（支持 USDC 6 位 / apxUSD 18 位纯整数换算）与 `withdrawETH(amountEth)`（18 位纯整数换算），对未知 `guardConfig` 键与非字符串互斥金额字段严格 400 拦截。
- **前端向导、浏览器钱包直签与 Safe JSON 导出**：详见 [frontend.md](frontend.md)《Apyx 代理金库一键部署向导与极简冷钱包操作台》及三轮独立审查记录 [2026-12-06-apyx-vault-one-click-deploy.md](reviews/2026-12-06-apyx-vault-one-click-deploy.md)。
- **回滚**：`sudo bash install.sh --version v0.195.0`（零数据库/配置迁移，既有 `apyx-wallet.json` 完全兼容，`apyx-vault-setup.json` 与 `apyx-vault-known.json` 会被旧版安全忽略）。

### 8.7 自动退出卖单保守定价锚口径修复（R3，回滚版本 v0.196.0）

- **风险定级**：**R3（高风险）** — 涉及以太坊主网 CoW Swap 自动退出卖单底线定价与非紧急/紧急退场发送条件。
- **用户可见变化**：
  - 非紧急自动退出卖单（`urgent=false`，含首次触达回归目标与 `unwinding` 续挂）的价格底线 `floorTarget = anchor.anchorCr × exitTargetRatio × (1 − exitDiscountBps / 10_000)` 与记录的 `anchorCrAtCreate`（观察与实盘模式一致）统一采用与触发判定（`evaluateExitPositions`）100% 同源的保守实时锚 `anchor.anchorCr = min(cappedCr, liveEstimatedCr)`：美股休市或 Chainlink 滞后且 STRC 下跌时可按同口径挂出可成交卖单，不再按过高的链上 `cappedCr` 陷入 180 秒重挂死循环；STRC 盘外上涨时保守锚仍封顶于链上 `cappedCr`。
  - 紧急退场（`urgent=true`，含 `maxHoldHours` 超时强平与手动平仓）保持跳过目标底线与 `Math.max(exitDiscountBps, 60)` 让利语义不变；`anchorCrAtCreate` 记录当前保守锚或实时保守估值（缺值时回退链上 `cappedCr` / 建仓锚）。
  - Vault（`eip1271`）合约模式保持零合约变更：实时锚低于链上 `cappedCr` 时，只要退出卖价仍高于合约 `effectiveMinSell` 即可正常挂单并通过 `isValidSignature`，低于合约保护线时继续返回 `vault_min_sell_blocked`。
- **影响面**：
  - 修改后端与测试文档：`src/apyx/exec-types.ts`（新增纯函数 `computeExitSellPricing`）、`src/apyx/exec-engine.ts`（新增 `readFreshStrcBook`/`resolveFreshStrcPrice`，在 `evaluateExitPositions` 与 `submitExitSellOrderForPosition` 的 `enqueuePositionWork` 串行互斥块内并行刷新链上状态与 Binance STRC 盘口，按 L091/L100 同时间窗核验主网快照与 STRC 盘口，实盘严格仅采信 Binance 连接器盘口，且 `urgent=true` 绑定 2s `anySignal` 短超时防阻塞减险并在超时/失败时仅回落经新鲜度校验的 `lastBook()` 供审计记录）、`test/apyx-exec.test.ts`、`docs/apyx.md`。
  - **明确不改**：`DEFAULT_APYX_EXEC_CONFIG.hedgeRatio` 默认值、`contracts/ApyxCowVault.sol`、`apyx-exec.sqlite` 表结构与版本、`apyx-wallet.json`、`config.json`、前端代码与部署脚本。
- **失败处置与回滚**：
  - **fail-closed 原则**：非紧急退出（`urgent=false`，含已处于 `unwinding` 的持仓）须同时满足两个条件，缺一即拒绝挂出非紧急卖单（既不无底线贱卖，也不按过期 `cappedCr` 循环挂单），保留持仓状态待恢复后自动续做：
    1. 实盘模式（`pos.mode === 'live'`）无论美股盘中或休市（与 `cappedCrOffHours` 解耦）均强制要求 Binance `STRCUSDT` 连接器盘口新鲜（`strcLive.fresh === true`，严禁回落 Hyperliquid），与开仓买单门禁口径一致，避免对冲端故障期盲卖遗留裸空或盘中预言机滞后退回高 `cappedCr`；
    2. 观察与实盘均要求保守锚有效（`anchor.ok && anchor.anchorCr !== null`，拦截休市缺/过期 STRC、链上 `cappedCr` 缺失及 `cappedCr`/`liveEstimatedCr` 跌破 `minCappedCr`）。
    此外，异步刷新钱包与 STRC 盘口后若 `hedged` 持仓实时比率已回落至 `exitTargetRatio` 以下亦中止本次触发（L091/L100）。超时强平与手动平仓（`urgent=true`）严格遵守 L084 不受上述非紧急门禁阻断，并受 2s 短超时保护防 Binance 黑洞拖慢减险。
  - **回滚版本**：**`v0.196.0`**（`sudo bash install.sh --version v0.196.0`）。本次零数据库、配置与合约变更，直接回退即可无损恢复 `v0.196.0`。
- **本次不做**：
  - 不修改 `hedgeRatio` 默认值（维持 `0.80`）；
  - 不修改 `ApyxCowVault.sol` 链上 `effectiveMinSell` 护栏口径；
  - 不新增数据库列、配置项或前端页面改动。

### 8.8 向导取消、加价与同一 Operator 的交易恢复（v0.196.2）

服务器在广播前将 Operator、nonce、本地交易哈希、部署参数指纹和签发时间写入执行库。取消向导或删除暂存文件会移除暂存私钥，未结交易继续占用该账户的 nonce。重新录入、切换冷 Owner、改用 EOA 授权或操作另一个金库时，执行器会查同一发送者的记录。最终规范区块的账户 nonce 前进后可继续签发，切换到滞后节点也会保留已核实的进度。

保留原部署暂存时，满五分钟可用新请求编号按同一 nonce 加价至少 25%。执行器用原费用核对部署哈希，并核实 Owner、Operator 和护栏。原请求编号只查询已有回执。节点明确拒绝加价时，原候选继续有效。广播结果不明时，以本地签名哈希跟踪。

升级从 v0.196.0 的暂存和旧部署回执恢复占号。完整旧快照可恢复 Operator 和 nonce，原部署参数须与签名哈希吻合后才能用于加价。若广播期间删掉暂存，旧回执可能只剩原哈希。每次签名前会按原哈希查询，核对签名交易、主网部署参数、Operator 和 nonce。原请求摘要能确认账户归属时，仅该 Operator 需要等待。发送者仍未知时，相关签发继续暂停；切换到可读取原交易的节点并重试后会自动核对。[合入与回滚记录](reviews/2026-12-06-apyx-vault-audit-integration.md)

### 8.9 以太坊主网 RPC 降耗优化（Multicall3 合并与状态感知轮询，R3，回滚版本 `v0.196.2`）

- **风险定级与回滚**：**R3（高风险）** — 调整实盘执行前的链上钱包/金库状态读取封装、轮询节奏与 Vault `validTo` 块时间外推；不改任何数据库结构、配置文件、钱包文件格式、合约字节码、`web/` 页面或安装脚本，仅归属 `executor` 组件。**回滚版本**：**`v0.196.2`**（`sudo bash install.sh --version v0.196.2`，零迁移无损回退）。
- **用户可见变化**：不改变页面交互与发单/撤单/对冲速度（CoW 查单与挂单同步仍保持 5 秒活跃节拍，退出卖单前仍即时强刷），将 24×7 实盘 Vault 模式的 Alchemy 主网 RPC 月消耗从约 132.7M CU 降至约 8.6M CU（降幅 >93%），停机待机与观察模式降至约 0.57M CU/月，适配 44.4M CU/月等中小额度节点。
- **核心做法**：
  - **Multicall3 同块原子合并（`src/apyx/abi.ts`、`src/apyx/wallet.ts`）**：新增 `ABI_SELECTORS.getEthBalance`（`0x4d2301cc`）；`readOnchainWalletState` 合并为 3 条 JSON-RPC batch（`eth_chainId`、`eth_getTransactionCount`、Multicall3 `aggregate3` 7 项核心读取，46 CU）；`readOnchainVaultWalletState` 合并为 4 条 JSON-RPC batch（上述 3 条 + 保留每次 `eth_getCode` 字节码强校验，66 CU），其中 `getVaultState`、`vault.getEthBalance`、`CR_ORACLE.latestRoundData` 设 `allowFailure: true` 隔离容错，且先核验 `chainId === 1` 再解包 Multicall 结果。
  - **状态感知轮询与事件驱动强刷（`src/apyx/exec-engine.ts`、`src/apyx/http.ts`、`src/service/apyx.ts`）**：
    - 钱包/金库轮询间隔：首帧未就绪 / 缺 Gas 冻结恢复 / 在途链上交易 **15 秒**；实盘运行或存在实盘未结单/持仓 **20 秒**；页面查看活跃（`GET /api/apyx/exec/state` 传 `{ touch: true }`，120 秒 TTL）**30 秒**；无人看页待机与观察模式 **5 分钟**。
    - 暂存未部署金库：`isHighFreqNeeded()` 仅在 `setup.deploy` 已广播时返回 `true`；`staged` 按 30 秒/5 分钟节流，`deploying` 跳过 `eth_estimateGas` 仅调用单次 `readOnchainVaultWalletState` 按 12 秒核验并同步更新 `vaultSetupStatus`；`ensureStagedSetupOnDisk`（L207）保留在节流门控前每拍执行；仅 `codeReadOk` 为真时清空 `vaultSetupRpcError`。
    - 强刷事件与单飞隔离：保留启动/录入/切 RPC/交易确认/退出卖单前强刷；实盘启动（`start('live')`）强制校验最新链上读取成功无报错（fail-closed）；退出卖单继续按 `refreshWalletOnchainState` 返回的本次链上快照签发并在账户复核后校验 `onchainWallet` 未被更新快照替换；`reconcileTrackingCowOrders` 与 `runRecoverOnBoot` 在整轮对冲/平空循环结束后统一尾随 1 次强刷（不阻塞多档并发成交的 Binance 紧急对冲）；Vault CoW 拒单且 `inspectOrder` 判无效后（5 秒冷却）立即强刷并中断本轮后续档位循环（防绕过 `checkRiskAndMaybeHalt` 与 `BigInt(null)`）；`exec.refreshOnchainNow` 内置按 `walletEpoch` 隔离的 10 秒冷却、单飞复用（底层仅绑定 `ioStopCtrl.signal`，对 HTTP 调用方按 `untilAborted` 脱钩取消）并与 `POST /api/apyx/refresh` 联动；钱包与暂存金库轮询分别维护已落地高水位 `walletPollAppliedSeq` 与单调 `vaultSetupPollSeq`（部署广播与拒收退回时主动失效旧单飞）丢弃迟到旧响应且不误弃先发先回的最新响应（L049/L089），手动强制刷新不重复累计 `vaultSetupMissingCount`（L093）。
  - **块时间外推与陈旧钱包门禁**：`computeValidToSec` 按采样偏差 `checkedSec - blockSec` 与有界 `elapsedSec <= 120s` 外推当前链上块时间并守住 `COW_MIN_TTL_SEC`（60 秒）底线；`checkRiskAndMaybeHalt` 新增轮询间隙 `maxOracleStaleSec` 内存实时复核与自定义执行 RPC 持续失败+缓存超期（`max(maxRpcStaleSec, 60s)`）fail-closed 拦单。
- **本次不做**：不缓存跳过 `eth_getCode`（优先保障每次读取的字节码强校验）、不改动 `ApyxFeed` 行情快照与 `eth_getLogs` 砸盘扫描节奏、不改前端页面与 SQLite 结构。

### 8.10 CoW 买单临期重叠接力（0 空档，v0.197.0，R3，回滚版本 v0.196.3）

- **风险定级与变更边界**：**R3（高风险）** — 改造 `src/apyx/exec-types.ts`、`src/apyx/exec-store.ts`、`src/apyx/exec-engine.ts` 与前端（`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`），在完整保留第 6.4 / 8.8 节主网 `finalized` 规范链核验与第 8.9 节 Multicall3 状态感知轮询降耗的前提下，实现 Vault（`eip1271`）与 EOA（`eip712`）买单梯队常规临期 **0 秒空档**零 Gas 接力；**不改** `contracts/ApyxCowVault.sol`、**不升** `APYX_EXEC_SCHEMA_VERSION`（维持 `2`，通过幂等 `ensureColumn` 追加可空列 `rollover_state`）、**不改**退出卖单 `sell_apx`（严禁重叠以防双卖同一笔 `apxUSD`）。
- **持久化接力状态与主网 `finalized` 队列协同**：
  - `refreshLeadSec` 校验范围放宽至 **`10–120s`**（仍要求 `< orderTtlSec - 30`，默认调为 **`30s`** 缩短重叠暴露并兼容旧版下限 `20s`）。
  - **Vault（`eip1271`）模式**：进入 `validTo - nowSec <= refreshLeadSec` 时 **0 Gas** 先挂出同档接力新单；旧单到期时经原子条件更新（仅 `side = 'buy_apx' AND status = 'open' AND cancel_requested_at IS NULL`）标记 `rollover_state = 'natural_expired'`，继续由 `reconcileCowWithoutDetails` 等待主网 `finalized` 规范块覆盖有效期后归档为 `expired`，期间不阻塞后续代次无缝接力；同时容忍本机墙钟略慢于 CoW 服务端/主网块时间导致 `nowSec < validTo` 前提前收到 `expired` 的状态衔接，不误触发双计回撤。
  - **EOA（`eip712`）与观察模式**：临期改为**先挂新单、确认 `open` 后一次批量免费撤销旧单**（原子落盘 `status = 'canceling'` + `rollover_state = 'eoa_rollover_canceled'`），新单拒收或超时失败则保留旧单护航；撤单后的旧单仍完整走主网 `finalized` 规范链归档，且锚价偏移、改档、风控、暂停与急停绝不写入 `rollover_state`，继续严格阻断重挂直至最终链核清。
  - **5 道反叠单与 fail-closed 硬锁**：（1）待最终化常规尾巴队列硬顶每档 `<= 12` 笔且最旧距 `validTo <= 1800s`（30 分钟），超出即 fail-closed 停挂防 RPC/finality 停滞无界堆积；过宽限的待最终化尾巴降频至每 `30s` 轮询（带时钟回拨保护）且排在活跃单之后以防 CoW API 429 限流；（2）未过期/非尾巴订单每档硬上限 `<= 1`（仅单张临期 `open` 可触发接力，`prepared`/发单超时 `unknown`/404 `unknown`/风控改价 `canceling` 全部阻断且绝不漂白；单次 `getOrder` 503/429 抖动不将已确认 `open` 降级为 `unknown` 且当拍跳过受影响档位新挂）；（3）新单 `validTo` 须 `>= now + 60s`、无条件大于 `now + refreshLeadSec`（空档首单亦禁止出生即临期）且严格大于同档所有在途单 `validTo`；（4）`applyRemoteCowOrderState` 对 `remote.status === 'open'` 同时校验 `local.status === 'canceling' || local.cancelRequestedAt !== null || orphan` 防已撤单被静默解撤；（5）`syncBuyLadder` 在本拍或此前拍次存在任何未送达撤单、触发 `blockReason` / `lastVaultCancelFailEthWei` fail-closed 冻结，或存在未核验买单成交/链上钱包读取错误时立即终止本拍新挂单。
- **槽位 `max` 预算核算、L054 跨拍余额证明与重叠期风险说明**：
  - `computeBuyLadderBudget` 统一服务于 `syncBuyLadder` 与 `stateView()`：孤儿单、异钱包单、风控/改价撤单与发单未知单在 Step 3 新挂门禁与状态视图中全额累加；合法临期接力对与已过 `validTo` 的常规待最终化队列按槽位 `max` 计占（允许 `sum(tiers) == maxTotalUsdc == walletUsdcBal` 满额无缝接力），Step 2 主动回撤对 `[临期 open 护航旧单, 503->404 unknown 接力尝试]` 解耦按槽位 `max` 判定以防无辜档位被误撤或触发 0-ETH Vault 冻结（若真实超限则按 `刚成交档位(0) < 孤儿单(1) < 含未知/异常查单档位(2) < 健康档位(3)` 排序回撤），并在 `stateView()` 公开 `activeBuyNotionalUsdc`（槽位有效占用）、`grossBuyNotionalUsdc`（毛名义）、`rolloverOrderCount` 及按 `(validTo DESC, createdAt DESC)` 排序的主次挂单。
  - 凡经启动恢复、Vault 回执（`reconcilePendingVaultTxs`）或查单认领的实盘买单成交，均按 `walletEpoch` 持久化进入 `unverifiedLiveBuyFills` 跨拍留存队列（与第 8.9 节尾随强刷合并单次 RPC，不增加常态节流期 RPC 消耗），仅在成功刷新到 `onchain.blockNumber >= fillBlock` 后裁剪（刷新失败时仅裁剪 `onchain.blockNumber > fillBlock` 消除主网 `finalized` 延迟下二次扣减误撤）；持续滞后或 `stopped/paused` 切启动期间持续保守扣减未覆盖成交额并禁止新挂单，同拍合并单次 `cancelOrderBatch` 优先回撤刚成交档位配对新单，且回撤计算排除已 `canceling` 与待最终化尾巴以防连锁误撤。
  - **实盘运维与风险边界**：（a）当 `walletUsdcBal > maxTotalUsdc` 且 `walletUsdcAllow > maxTotalUsdc` 时，临期重叠窗内极端同块双成的瞬时最大毛敞口可达 `min(grossBuyNotionalUsdc, walletUsdcBal, walletUsdcAllow)`（两笔均会独立建仓并触发 Binance STRC 对冲）；（b）Vault `minEthGas = 0` 且 `operatorEthWei = 0` 零 Gas 模式下，若重叠期成交触发超限回撤（或锚价下行触发撤单），链上作废会因缺 Gas 失败并进入 fail-closed 冻结直至补充 Operator ETH，如需重叠期自动回撤建议在 Operator 保留少量 ETH。
- **回滚基线**：**`v0.196.3`**（`4edfa654`，`sudo bash install.sh --version v0.196.3`）。零 schema 版本升级（`APYX_EXEC_SCHEMA_VERSION` 维持 `2`，新增可空列 `rollover_state` 会被 `v0.196.3` 安全忽略）；若已在页面将 `refreshLeadSec` 调至 `10–19s`（低于旧版下限 `20s`），回滚前须先在页面将其改回 `20–120s` 并保存，并按例停止会话待在途买单结清后降级。

### 8.11 金库安全修复与旧金库迁移（R3）

新金库绑定到以太坊主网已最终确认的创建交易。服务端核对交易、成功回执、规范区块中的交易位置、部署者和 nonce 推导的地址，以及完整创建字节码和十一项构造参数。新建时 Owner、Operator 及九项初始护栏必须与用户选择一致。浏览器钱包可以代付部署 Gas。Operator 代付与加价重发均须匹配页面本地确认的创建数据摘要。浏览器部署的付款人、nonce 和构造数据在钱包受理前确定。发生断连时按原身份恢复，钱包加速后可补录替换哈希。主线持久化的旧版部署占号按原签名与原字节码恢复。新版本另建时须等原 nonce 已最终消耗。服务端为每次暂存分配独立标识。Operator 代付、加价与取消向导都要核对该标识和确认时已登记的部署哈希；较早打开的页面不能签发或删除后来重建的暂存。

沿用历史金库时，已确认的创建交易证明其来源，最新链上状态决定当前身份和护栏。已知创建哈希、同一 nonce 的替换交易及未决部署线索用于重启恢复。向导逐项比对现任 Owner、Operator、待接任人和九项当前护栏。发现配置冲突时保留向导，显示差异，用户可以调整选择、提供自己的历史创建记录或明确选择另建。RPC 缺数、节点停滞及创建交易尚未最终确认时继续等待。 核验节点给出的最终块必须通过父哈希或主网历史区块哈希合约连到创建块。若同一 nonce 有多笔加价交易，只有实际在该祖先块交易列表中的哈希可成为正式金库的创建记录。

冷钱包页面按本机核对的公开地址、固定 ABI 和用户输入生成调用与说明。钱包直签、Safe 文件、剪贴板和高级面板使用相同的目标、金额和调用数据。服务端回复与本地交易不一致时终止。手工绑定新版须填写 expectedOwner、金库地址和创建交易哈希。入金、非零授权和实盘签名前核实来源与当前角色，待接任 Owner 必须为零。暂停时关闭入金和非零授权。 每档实盘金库买单在签名前单独强刷，并以该档读取的 Operator ETH 余额核对 Gas 下限及撤单失败后的冻结门槛。单次读取仍为四条 RPC，先用 Multicall3 取得同块资金、角色、护栏及区块高度，再按这个高度读取 nonce 和运行代码。 空闲轮询节奏沿用上一版本，实际签发的每一档另产生一次这四条读取。

新版合约在进入暂停、解除暂停及实际更换 Operator 时递增 orderEpoch。同一状态上的重复操作保持原代次。如果 Operator 私钥可能已泄露，应先更换为新密钥，再解除暂停。非零授权调用 `approveRelayer(token, expectedAllowance, amount)`，旧额度变化时整笔回滚。撤权可随时将 Relayer 的授权额度归零。离线脚本的 `--inspect` 支持 `--creation-tx-hash`。生成增加风险的管理调用时还须给出 `--owner` 和 `--operator`，非零授权另需 `--expected-allowance-raw`。`setGuardConfig` 全量写入九项护栏，未指定的项使用本版默认值，签名前请逐项核对 CLI 输出中的 `guardConfig`。

**已有金库。** 链上合约不可原地升级。升级平台后，旧版金库保留冷钱包暂停、作废、撤权和提取等迁移操作。迁移时先停实盘、暂停旧库并作废旧代次，核清未结订单和对冲仓位，撤销两种代币的 Relayer 授权，将资产提至冷钱包。部署并核实新库后再入金和授权。使用 CLI 对旧库作单币归零时加 `--legacy`。

旧版浏览器部署留下的哈希可在钱包页查看、单独核验或归档。原交易已被加速时，可另行核对钱包活动中的候选哈希，原哈希会保留。已最终回滚的交易会显示失败。若向导已有暂存，请先核清该暂存的在途交易并从原向导取消，再从历史记录进入旧库受限接入。

**软件回滚。** 回滚基线为 `v0.197.0`。该版读取金库配置时使用严格的字段白名单，并且仅能管理旧合约。按以下顺序处理。

1. 保留本次发行包、钱包端原始与替换交易哈希及浏览器部署记录。用本版暂停实盘，等已发部署取得最终结果，核清未结订单和对冲。未发交易的向导可以直接确认取消。已部署的新库先按上段完成撤权、提资和解绑。
2. 停止执行服务 `trading-platform.service` 后，私密归档数据目录中的 `apyx-wallet.json`、`apyx-vault-setup.json`、`apyx-vault-known.json` 及 `apyx-exec.sqlite` 和同名 `-wal`、`-shm` 文件（如存在）。钱包与暂存含热私钥，归档保留原属主和访问权限。旧程序恢复已核清的旧库环境或以空的 Apyx 钱包启动。
3. 其他功能必须立即回退而 Apyx 仍有在途交易时，在服务停止后将整组 Apyx 执行数据移出活动目录并保留本版发行包，回退期间让旧版的 Apyx 保持无钱包、无实盘。恢复跟踪时先停止旧执行器，用保留的本版及整组原始数据启动唯一执行器，再按原哈希、地址及 nonce 续查。处理完在途和资金后再恢复旧版 Apyx。

### 8.12 通用无特征金库方案 A：去公开合约与字节码、静态护栏与私有合约仓拆分（v0.199.0，R3，回滚版本 v0.198.1）

- **风险定级与变更边界**：**R3（高风险）** — 将 Apyx CoW 链上金库从公开主仓彻底拆出至私有仓库 `hxx344/vault-contracts`（仅含 `CowSignerVault.sol` 与 `MorphoLoopVault.sol`，编译去除 CBOR 元数据、合约内仅存通用无特征接口与自定义 EIP-712 域），主仓 `trading-platform` 保持公开且彻底移除全部 16 个旧 `ApyxCowVault` 源码、字节码、部署向导与创建交易证明文件（`contracts/ApyxCowVault.sol`、`contracts/test/ApyxMocks.sol`、`scripts/apyx-compile.ts`、`scripts/deploy-apyx-vault.ts`、`src/apyx/vault-artifact.ts`、`src/apyx/vault-deploy.ts`、`src/apyx/legacy-deploy.ts`、`src/apyx/legacy-vault-deploy.ts`、`src/apyx/vault-proof.ts`、`web/src/ApyxVaultDeployWizard.tsx`、4 个旧合约/部署单测及 2 个旧字节码 fixture）；同时**完整保留** `v0.197.0` 买单 0 空档临期重叠接力、`v0.197.1` 每档签名前链上重验/浏览器本地构造交易逐字节核对/首页分包/三参 `approveRelayer` CAS 检查，以及 `v0.198.0`/`v0.198.1` 循环贷模块；不升 `APYX_EXEC_SCHEMA_VERSION`（维持 `2`）。
- **零字节码绑定与 6 元组本地身份固定（`src/apyx/vault-codec.ts`、`src/apyx/wallet.ts`、`web/src/apyx-vault-binding.ts`、`web/src/apyx-vault-intent.ts`）**：
  - 公开仓库不再内嵌 `CowSignerVault` 合约字节码，仅保留与 `CowSignerVault` 对齐的通用无特征 ABI 编解码与自定义 EIP-712 域计算（`domainName`、`domainVersion`）。
  - 钱包录入（`POST /api/apyx/exec/wallet/setup`）强制要求提供 `vaultAddress`、`expectedOwner`、`expectedCodeHash`（非空/非零 32 字节 `keccak256(runtimeCode)`）、`domainName` 与 `domainVersion`；前端支持直接粘贴或上传私有仓离线工具导出的无敏感键 `profile.json`（严格拒绝含私钥/助记词字段、超 64 KB 或嵌套超 16 层的 JSON），切档时同步重置 `expectedOwner` 防止串用旧冷钱包地址。
  - 浏览器 `localStorage`（`tp:apyx:vault-binding:v2`）固化 6 元组 `VaultBinding`（`vaultAddress`、`owner`、`operator`、`expectedCodeHash`、`domainName`、`domainVersion`）；仅恢复模式留空 Operator 保存后仍保留核对卡片供后续补填；移除未核验的金库地址裸复制按钮（入金地址复制统一走经钱包节点复核的 `copyFundingAddress`）；冷钱包签名前，浏览器 `verifyWalletVault` 独立向钱包节点读取 `eth_getCode` 核对 `keccak256(code) === pin.expectedCodeHash`，并以 **`{ from: pin.owner }`** 调用 `getState()` 校验 `COW_MAINNET_DOMAIN_SEPARATOR_HEX`、`USDC(6)/apxUSD(18)`、自定义 EIP-712 域哈希、角色与 `approveRelayer` 当前授权额度，并逐字节校验服务端返回的 `{ to, value, data }`。
- **两批 5 RPC 同块锁定读取与权限隐私门控（`src/apyx/wallet.ts`、`src/apyx/exec-engine.ts`）**：
  - `CowSignerVault.getState()` 与 `isOrderInvalidated(bytes32)` 仅允许 `owner` 或 `operator` 调用（`onlyOwnerOrOperator`，对外链上查询全部 revert）。
  - 服务端 `readOnchainVaultWalletState` 拆为两批同块锁定调用（共 5 条 RPC）：第 1 批读 `eth_chainId` 与 Multicall3 8 项公开余额/授权/最新块号，锁定十六进制 `blockTag` 后，第 2 批在同块读 `eth_getTransactionCount(operator, blockTag)`、`eth_getCode(vault, blockTag)` 与 `{ from: operator } getState()`。
  - `isDeterministicCallRevert` 同时识别节点 `code === 3`、`message` 与 `data` 中的确定性 revert；当 `codeMissing`、`codeHashMismatch` 或 `stateReadUnauthorized`（Operator 已被冷钱包撤权）触发时，先于低 Gas 检查立即 fail-closed 停机并阻断签单。冷钱包端在 `codeVerified === true && stateReadUnauthorized === true` 场景下仍开放撤权/停机/提资/接收所有权（`acceptOwnership` 由钱包节点以 `{ from: pin.owner }` 核实 `onchainPendingOwner` 后直签）等恢复通道；Operator 轮换后的历史已成交孤儿单恢复在 `getState()` 返回确定性 `NotAuthorized` 时自动以冷钱包 `expectedOwner` 回退读取同一规范历史块。
- **四项静态护栏、代次自动递增、升级库兼容与全路径 L207 磁盘吊销**：
  - 合约彻底移除链上 Chainlink/APYX 预言机依赖，改由 4 项冷钱包可调静态护栏约束：`maxBuyPriceRaw`（最高买价，1e8）、`minSellPriceRaw`（最低卖价，1e8）、`maxOrderDuration`（最大订单有效期）与 `allowSellOrders`（是否允许卖出）；`pause`、`unpause`、`emergencyPause` 与有效 `setOperator` 均自动递增 `orderEpoch`，`approveRelayer(token, expectedAllowance, amount)` 在非零调额时强制 CAS 核对旧额度（支持链外超 10M 旧额度缩减）。
  - 执行引擎全部 6 处签名入口统一前置 `requireActiveWalletOnDisk()` 与 `purgeRevokedWalletMemory()`（L207），并修复 `!this.wallet` 停机先于 STRC 冷却、`executeVaultOperatorTx`（含 `insertVaultTx` 落盘）严格遵守 `options.throwOnError`（不中断停机/急停路径）、历史升级库 `apyx_unlocated_deploys` 经 `eth_getTransactionByHash` 无字节码核实解封，以及存在未平 STRC 对冲持仓时拒绝 `resetWallet`。
- **旧金库退场与回滚基线**：
  - **旧 `ApyxCowVault` 退场**：已部署的旧版公开金库请在升级前（使用 `v0.198.1`）或直接通过冷钱包/Safe 完成停单、撤权与提资，再从私有仓 `hxx344/vault-contracts` 离线部署新的 `CowSignerVault` 并导入 `profile.json` 绑定；本版不再识别旧版 `ApyxCowVault` 字节码或暂存向导文件。
  - **软件回滚基线**：**`v0.198.1`**（`049b837e`，`sudo bash install.sh --version v0.198.1`）。本版未升 SQLite schema 版本；若需回退，先停止实盘并核清在途单与对冲仓位，停服务后归档新格式的 `apyx-wallet.json`（含 `expectedCodeHash`/`domainName`/`domainVersion` 字段，旧版严格白名单会拒绝解析），再切回 `v0.198.1` 恢复原有旧库文件或空钱包启动。审查与跨仓实链字节码对拍记录见 [通用无特征金库拆分审查](reviews/2026-12-07-apyx-generic-vault-privacy.md)。

## 9 apyUSD 单块原子循环贷接针（ApyxFlashLoopVault，v0.198.0，R3，回滚版本 v0.197.1）

在完整保留第 6、8 节既有 `apxUSD` CoW Swap 接针（EOA / `ApyxCowVault`、`apyx-exec.sqlite`、`apyx-wallet.json` 零破坏）的基础上，新增独立的 **`apyUSD` 单块原子循环贷接针**能力：基于以太坊主网冷热分权金库合约 `contracts/ApyxFlashLoopVault.sol`、**ParaSwap V6.2 + Pendle Router V4 + 合约内置 Curve/`apyUSD.deposit()` 零 API 兜底**三路比价路由、WebSocket `newHeads` 低延迟块 `N+1` 触发、多 Builder 私有 Bundle 扇出（Titan / Beaverbuild / Flashbots Relay）与复用的 `oil` Binance `STRCUSDT` 自动对冲。

### 9.1 风险定级、范围与回滚边界

- **风险定级**：**R3（高风险）** — 新增以太坊主网闪贷循环金库合约、独立热私钥与 `X-Flashbots-Signature` 身份私钥存储（`0o600`）、多 Builder 私有交易广播、Morpho Blue 杠杆借贷与零闪电贷平仓、共享 Binance `STRCUSDT` 对冲与 L205 双向防撞、独立 SQLite 状态库 `apyx-flash-loop.sqlite` 与 Apyx 第 5 页签 `#/apyx/flash-loop`。
- **明确不改**：既有 `contracts/ApyxCowVault.sol`、`apyx-exec.sqlite`（v2）、`apyx-wallet.json`、`apyx.sqlite`、`config.json`、`secrets.json`、`executor-live.sqlite`、`deploy/install.sh`、systemd 单元、`package.json` 运行时零依赖；只读令牌白名单仍仅放行 `/api/apyx` 与 `/api/apyx/history`，全部 `/api/apyx/flash-loop/*` 严格返回 `403`。
- **回滚基线**：**`v0.197.1`**（`dc2e2884`，`sudo bash install.sh --version v0.197.1`）。回滚前在 `#/apyx/flash-loop` 停机并结清 Morpho `apyUSD/USDC` 仓位与对应 Binance `STRCUSDT` 空单；回退后旧版自动忽略 `apyx-flash-loop.sqlite` 与 `apyx-flash-loop-{wallet,setup,known}.json`，既有只读监控与 CoW `apxUSD` 实盘零影响。
- **本次不做**：不做公开 Mempool pending-tx 同块 `N` 抢跑、不把循环贷塞进高 Gas/FOK 易流单的 CoW `FlashLoanRouter`、不扩展 `PT-apyUSD` 杠杆仓位（仅 `apyUSD/USDC` 核心池）、未在真实主网资金或真实 Binance 实盘账户发单。

### 9.2 `contracts/ApyxFlashLoopVault.sol` 主网常量与六道零信任护栏

- **编译与字节码约束**：`scripts/apyx-flash-loop-compile.ts`（`solc 0.8.30 / optimizer 200 / cancun / metadata none`，`0` immutables，runtime `22,555 B < 24,576 B`）生成 `src/apyx/flash-loop-artifact.ts`，部署后可逐字节核对字节码与所有权。
- **硬编码主网核心地址（块 `26572143` 实证，严禁动态 `setRouter(address)` 与 `delegatecall`）**：
  - `USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`、`APX_USD = 0x98A878b1Cd98131B271883B390f68D2c90674665`、`APY_USD = 0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A`、`UNLOCK_RECEIPT = 0x9bf51f33955ec70f87c4b5c49441815589043237`；
  - `CR_ORACLE = 0x2037a5Eb67aa9B2FBF50042B724D8c4dB80F23b4`、`MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`、`MORPHO_ORACLE = 0xff1487BDa8049a536F912e41E27B82a8A3845862`、`MORPHO_IRM = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC`、`MORPHO_LLTV = 0.86e18`、`MORPHO_MARKET_ID = 0x9c28c8fa039a8df548a7f27adf062d751b0f2e9b9131931810535543adb23291`（构造函数 `assert` 校验）；
  - `CURVE_APX_USDC = 0x6F63deEDc9870D6c16FC644C6654748352cdc87c`、`CURVE_APY_APX = 0xe41be7B340f7c2EDA4DA1e99b42Ee1b228b526b7`；
  - `PARASWAP_V62 = 0x6A000F20005980200259B80c5102003040001068`（不可升级 Augustus V6.2，直接 `transferFrom`）、`PENDLE_V4 = 0x888888888889758F76e7103c6CbF23ABbF58F946`（Diamond Proxy，直接 `transferFrom`，支持 `owner` 独立熔断开关 `setRouterEnabled`）。
- **零信任聚合器护栏与冷热分权**：
  - `Ownable2Step` 禁 `renounceOwnership`、`owner != operator != vault`、`receive()/fallback()` 拒收 ETH、全写入口 `nonReentrant`；单次回调锁 `_expectedCallback` 在 `onMorphoFlashLoan` / `onMorphoRepay` 首行即校验 `msg.sender == MORPHO` 并清零。
  - **开仓 `executeFlashLoop`**：支持 `ROUTER_DIRECT_AUTO (0)`（链上自动比较 `apyUSD.previewDeposit` 与 Curve `apyUSD/apxUSD` 择优）、`ROUTER_PARASWAP (1)`、`ROUTER_PENDLE (2)`；每次调用白名单路由器前先归零旧授权 → 精确授权 `amountIn` → `call{value: 0}` → 立刻归零并断言残余授权 `0`；退出后基于 Morpho `SharesMathLib.toAssetsUp`（`+1 / +1e6` 虚拟偏移）做全量余额与仓位守恒校验、512 位防溢出交叉相乘买价上限（`Chainlink Capped CR × convertToAssets`）以及**边际 LTV + 全仓 LTV + `ownerMaxTotalDebtUsdc` 三重硬顶**，杜绝借用存量抵押 LTV 套刷 USDC。
  - **零闪电贷平仓 `executeDeLoop` / `ownerDeLoop`**：采用 Morpho 原生 `onMorphoRepay` 回调，即便 Morpho 利用率 100%（可用 USDC 为 0）亦可单块平仓；`executeDeLoop` 强制跨边隔离 `effectiveMaxBuyApx < effectiveMinSellApx` 防高买低卖对敲洗空；`ownerDeLoop` 允许冷钱包绕过 `paused` 与预言机下限紧急逃生。
  - **`UnlockReceipt` 托管**：`ownerStartUnlock` 置位 `_expectingUnlockReceipt` 调用 `apyUSD.redeemForReceipt`（`onERC721Received` 仅此时放行 `UNLOCK_RECEIPT` 的 `_safeMint`），到期（3 天硬锁，Day 3 `2.60%` 降至 Day 20 `0.10%`）后由 `ownerClaimUnlock(tokenId, receiver)` 领取 `apxUSD`。

### 9.3 低延迟块 `N+1` 基础设施、执行引擎与安全隔离

- **三路路由与多 Builder 扇出（`src/apyx/flash-loop-{types,router,builder,watcher,wallet}.ts`）**：
  - `quoteBestFlashLoopRoute` 并行询价 ParaSwap V6.2、Pendle V4（`POST /core/v3/sdk/1/convert`）与 Direct Curve/Vault（`anySignal` 单路 4s 超时隔离），并结合 `ethPriceUsd` 比较扣 Gas 净产出；
  - `submitFlashLoopTransaction` 使用独立 `flashbotsIdentityKey` 签发 `X-Flashbots-Signature` 并发扇出 Titan / Beaverbuild / Flashbots Relay 私有 `eth_sendBundle`（绝不滑落公开内存池），按保守白名单区分确定性拒收与传输不确定（`-32603`/超时/5xx/`already known` 保留 `inflight`）；
  - `createBlockHeadWatcher` 用 Node 24 原生 `WebSocket` 订阅 `newHeads` 并支持断线指数退避重连与 HTTP 兜底；自定义 `wsRpcUrl` 与私有凭据严格隔离在 `0o600` 的 `apyx-flash-loop-{wallet,setup}.json`，`FlashLoopConfig` 仅接受纯净源站 `https://<host>` `builderEndpoints`，杜绝凭据进入 SQLite 或 HTTP 响应。
- **执行状态机与 L205/L091/L095/L212/L213（`src/apyx/flash-loop-{store,engine}.ts`、`src/apyx/http.ts`、`src/service/{apyx,independent-trade-requests,main}.ts`）**：
  - 独立库 `apyx-flash-loop.sqlite`（WAL + `SCHEMA_VERSION = 1` + 高版本拒启 + `fl_config`/`fl_positions`/`fl_txs`/`fl_hedges`/`fl_unlocks`/`fl_commands`/`fl_meta`），与 `apyx-exec.sqlite` 彻底隔离；`openApyx` 独立初始化并在故障时仅 fail-closed 降级循环贷子面，同时与 CoW `ApyxExecEngine`、`oil`、`native-spread`、`aster-wick`、`mev` 实现双向 `STRCUSDT` L205 与钱包地址互斥。
  - 开仓先按 `computeRealAnchorLtvCapBps` 防周末陈旧 CR 爆仓、按 `planFlashLoopSizing` 随 Morpho 可用流动性动态缩量；发单前落 `inflight`、发单后经 `recordSubmitOutcome` 事务重查防 L089 并发覆写；确认后优先解析 Morpho `Borrow` 事件精确份额并校验 `blockNumber >= receipt.blockNumber`（L054）；`closeAll` 按纯 `BigInt` 比例守恒分摊多仓并无条件平清既有 Binance 空单；`manualDeLoop` 强制先刷最新链上仓位、对未知态 fail-closed 并在 `enqueueTxWork` 临界区内硬锁 `allowedMode` 绝不允许 `'observe'` 升级为实盘；提供按 `(wallet, operator)` 隔离的 `revert_reset_nonce` 与 `POST /api/apyx/flash-loop/reset-reverts` 解除连败熔断。
- **前端工作台与四轮 R3 审查**：详见 [frontend.md](frontend.md)《Apyx apyUSD 单块循环贷页签》与 [2026-12-07-apyx-flash-loop.md](reviews/2026-12-07-apyx-flash-loop.md)。

### 9.4 双引擎（`apxUSD` CoW + `apyUSD` 循环贷）更新/重启安全自动恢复（v0.202.0，R3，回滚版本 v0.201.1）

- **风险定级与零迁移边界**：**R3（高风险）** — 为 `ApyxExecEngine`（`apxUSD` CoW）与 `ApyxFlashLoopEngine`（`apyUSD` 循环贷）新增服务更新或进程重启后的持久化运行意图与安全自动恢复能力；**不升库结构版本**（`apyx-exec.sqlite` 维持 `v2`、`apyx-flash-loop.sqlite` 维持 `v1`），运行意图以 JSON（`version: 1`）写入既有 `apyx_exec_meta` / `fl_meta` 的 `runtime_intent` 键，降级至 **`v0.201.1`**（`3f45dc7b`）时旧版自动忽略该键并无损回退。
- **持久化意图与身份绑定**：
  - `start()` / `pause()` 落盘 `desiredStatus`（`running` / `paused`）、`mode`、`configRevision`、实盘钱包指纹（`apxUSD` 绑定 `mode`/`tradingAddress`/`operatorAddress`/`vaultAddress`/`expectedOwner`/`expectedCodeHash`/`domainName`/`domainVersion`；`apyUSD` 绑定 `vaultAddress`/`operatorAddress`/`expectedOwner`/`expectedCodeHash`/`marketId`）与 `hedgeAccountKey`（同一 Binance 账户轮换 `credentialVersion` 照常恢复，跨账户立即阻断）；
  - `stop()`、`emergencyCancel()`、`vaultEmergencyPause()`、`triggerHalt()`（同一 `store.tx()` 原子落 `halt_reason` 并删 `runtime_intent`）与非运行态 `resetConsecutiveReverts()` 清除意图；`drain()` / `shutdown()` 绝不清除意图；
  - `saveConfig()` 在运行/暂停态同步更新 `configRevision`（但 `apyUSD` 实盘从关闭对冲改为开启对冲时不会自动补写 `binanceAccountKey`，防止绕过二次确认）；在 `pendingAutoResume` 期间改参立即确定性阻断恢复并释放 L205 锁。
- **安全门禁、瞬态容错与资金边界**：
  - 恢复全流程串行经 `enqueueLifecycle` 并受 `(controlEpoch, walletEpoch)` 保护（L091），且在全部网络 `await` 前后均同步复核 L207 磁盘钱包（同步补齐 `apxUSD` `start('live')` 的 L207 磁盘复核）；
  - `apxUSD` 严格按 `intent.mode` 检查当日已实现亏损上限（防误读重启默认 `observe` 账本），且当拍 `tryAutoResume` 切入新状态/模式后立刻返回，交由下一高频拍按 `live` 模式重新采样 `snap`/`cfg`/Binance 盘口（杜绝恢复前 `observe` 公开价渗漏）；
  - 确定性安全异常（`haltReason`、磁盘钱包吊销/变更或旧版 3 元组文件、身份/字节码指纹/域/市场不符、Binance 账户变更/未确认、`attention` 持仓、金库 `paused`/角色撤权/白名单或护栏越界、L205 冲突、日亏/连败熔断、损坏 JSON）立即清空 `runtime_intent`、置 `autoResume.state = 'blocked'` 并发 1 条 `apyx-fault` 告警；
  - 瞬态异常（`bootRecovered` 未完成、RPC/`eth_getCode`/Binance API/L205 读取超时、无持仓时 CR 预言机或 Morpho 流动性/利率短时波动）保留 `pendingAutoResume` 按 `[5s, 10s, 15s, 30s]` 退避重试（上限 30 次 / 10 分钟，超限自动放弃并告警），期间 `isHighFreqNeeded()` 保持高频，且 `live` 待恢复态计入 `busy()` / `busySymbols()` 防止兄弟模块或关停 `oil` 抢占 `STRCUSDT`；
  - **活跃实盘持仓保护**：存在活跃实盘持仓（如满仓低 USDC 余额、或高利用率/高利率行情）时，只要身份/权限/风控硬门禁通过，允许恢复 `running`/`paused` 以持续保障自动退出与紧急 LTV 减仓（新开仓仍由运行时风控拦截）；
  - **Vault 零 ETH `drain()` 保护**：`apxUSD` Vault 在 `minEthGas === 0` 且 Operator 无足够 Gas（`< 0.0001 ETH` 或处于 `lastVaultCancelFailEthWei` 冻结水位）时，停机跳过实盘买单链上作废（不改写为 `canceling`、不触发假冻结，仍正常撤清观察单），重启后完整走 `recoverOnBoot` / L054 续查并自动恢复；EOA 与有 ETH Vault 照常停机撤单。
- **取消接口与只读隔离**：新增 `POST /api/apyx/exec/cancel-auto-resume` 与 `POST /api/apyx/flash-loop/cancel-auto-resume`（仅登录会话可调、`exactKeys(..., [])`、只读令牌返回 `403`）；若恢复已落定为 `running`/`paused` 则返回 `409 already_resumed` 绝不静默误删运行中会话意图。

### 9.5 通用无特征循环贷金库方案 A：`MorphoLoopVault` 拆分与私有合约仓接入（v0.202.0，R3，回滚版本 v0.201.1）

- **风险定级与去公开合约边界**：**R3（高风险）** — 对齐第 8.12 节 CoW 通用无特征金库拆分方案，彻底删除公开仓中 6 个旧循环贷合约/Mock/编译/字节码/部署文件（`contracts/ApyxFlashLoopVault.sol`、`contracts/test/ApyxFlashLoopMocks.sol`、`scripts/apyx-flash-loop-compile.ts`、`src/apyx/flash-loop-artifact.ts`、`src/apyx/flash-loop-deploy.ts`、`test/apyx-flash-loop-contract.test.ts`）以及一键部署向导 HTTP/UI 入口，改由私有合约仓 `hxx344/vault-contracts`（提交 `e54a6d3`）的通用无特征 `MorphoLoopVault.sol` 离线部署并提供无敏感键 `profile.json`。公开代码、`scripts/` 与 `web/dist/*.js` 零旧合约名与零字节码残留（由 `web/browser/loading.test.mjs` 与 `test/apyx-flash-loop-page.test.ts` 门禁强校验）。
- **零字节码 ABI 编解码与两批同块隐私读取（`src/apyx/flash-loop-codec.ts`、`src/apyx/flash-loop-wallet.ts`、`src/apyx/flash-loop-engine.ts`）**：
  - `src/apyx/flash-loop-codec.ts` 仅含通用 ABI 编解码与护栏范围校验（7 项静态护栏：`maxBuyPrice`、`minSellPrice`（1e8）、`maxLtvBps ∈ [1000, 9999]` 且严格 `< marketLltv`、`maxTotalDebt`、`maxEquityPerTx`、`maxEquityTopUpPerTx`、`allowOperatorDeLoop`；`allowOperatorDeLoop = true` 时强制 `minSellPrice > maxBuyPrice`），支持解码 18 字段 `getState()`、9 字段 `getPositionState()`、5 字段 `getMarketParams()`、`isRouterAllowed(address)` 与统一 `PositionAdjusted(caller, actionType, router, amount0, amount1)` 日志；
  - `MorphoLoopVault` 全部只读视图启用 `onlyOwnerOrOperator` 隐私门禁（外部匿名调用 revert `NotAuthorized()`），绝不塞入 Multicall3；服务端 `readFlashLoopOnchainState` 两批同块锁高（Batch 1 查主网 `chainId` 与最新块号锁 `blockTag`；Batch 2 同块读取 Operator nonce、`eth_getCode(vault)` 核验 `keccak256(code) === expectedCodeHash`、`{ from: operator }` 隐私视图及白名单路由状态，并经公开 Multicall3 读取余额、`apyUSD.convertToAssets` 与 CR 预言机）；
  - 钱包绑定（`POST /api/apyx/flash-loop/wallet/setup`）强制录入 5 元组（`vaultAddress`、`operatorPrivateKey`、`expectedOwner`、`expectedCodeHash`、`marketId`）并当场完成链上指纹、市场参数、角色分离核验；历史 3 元组 `apyx-flash-loop-wallet.json` 启动时 fail-closed 提示重新导入 `profile.json` 但**绝不删除磁盘原文件**，完整保留回退 `v0.201.1` 能力。
- **路由边界与 `UnlockReceipt` 只读追踪（`src/apyx/flash-loop-router.ts`、`src/apyx/flash-loop-store.ts`、`src/apyx/http.ts`）**：
  - `MorphoLoopVault` 仅通过冷钱包逐个授权的白名单外部路由器（`ParaSwap V6.2`、`Pendle V4`）执行换币，不再内置 Curve/ERC4626 硬编码路由；`Direct` 保留在 `flash-loop-router.ts` 仅作只读基准参考（`executable: false`, `routerAddress: null`），`quoteBestFlashLoopRoute` 仅在可执行且白名单放行的候选路由中择优；配置与接口 `routerPreference` 收敛为 `'auto' | 'paraswap' | 'pendle'`（接口拒收 `'direct'` 返回 `400`，旧库中已存 `'direct'` 在 `loadConfig()` 内存平滑折算为 `'auto'` 而不改写 SQLite，保障无损回滚）；同步移除 ParaSwap 请求中的 `partner=apyx` 特征参数；
  - 移除合约侧 `ownerStartUnlock` / `ownerClaimUnlock` 托管入口，冷钱包如需赎回可通过 `ownerWithdrawCollateral` / `withdrawToken` 提至冷钱包外部解锁；保留 `fl_unlocks` 表（`FLASH_LOOP_SCHEMA_VERSION = 1` 不升版）与 `/unlocks/track` 追踪，`ownerOf(tokenId)` 同时接受 `expectedOwner` 与 `vaultAddress`。
- **浏览器 5 元组本地固定与逐字节校验（`web/src/apyx-flash-loop-{binding,intent,form}.ts`、`web/src/ApyxLoopVaultPanel.tsx`、`web/src/ApyxFlashLoopTab.tsx`）**：
  - 拆分无 DOM 纯绑定模块 `apyx-flash-loop-binding.ts`（`tp:apyx:flash-loop-binding:v2` 5 元组与 `flBoundFundingBlocker`）、动态按需分包 `apyx-flash-loop-intent.ts`（17 项冷钱包操作本地编码、`verifyFlashLoopVaultIntent` 逐字节核对、`verifyFlashLoopWalletVault` 以 `{ from: pin.owner }` 独立直查钱包节点代码指纹与角色）与中性化 Safe JSON 导出（`Vault · <action>` / `vault-<slug>-safe.json`）；
  - 服务端 `ownerCalldata` 区分正向通道与恢复通道：当 `stateReadUnauthorized`（Operator 撤权）或 `pendingOwner != 0` 时拦截正向配置/转入，同时保持 `pause`、`setOperator(0)`、`withdrawToken`、`ownerWithdrawCollateral`、`cancelOwnershipTransfer`、`acceptOwnership` 等应急逃生通道可用。
- **旧金库退场、审查与回滚基线**：
  - **旧 `ApyxFlashLoopVault` 退场**：升级前先停机并结清旧金库 Morpho 仓位与 Binance `STRCUSDT` 对冲单，再通过私有仓 `hxx344/vault-contracts` 离线部署新的 `MorphoLoopVault` 并导入 `profile.json`；
  - **软件回滚基线**：**`v0.201.1`**（`3f45dc7b`，`sudo bash install.sh --version v0.201.1`）。两套 SQLite 库均未升版；若回退，先停止双引擎实盘并归档新 5 元组 `apyx-flash-loop-wallet.json`（保留旧版备份或空钱包重启）。完整 R3 审查与跨仓 `@ethereumjs/vm` 真实合约对拍记录见 [2026-12-07-apyx-auto-resume-and-flash-loop-privacy.md](reviews/2026-12-07-apyx-auto-resume-and-flash-loop-privacy.md)。

## 10 页面精简与停用传统 EOA 热钱包接入（v0.204.0，R3，回滚版本 v0.203.1）

**用户可见变化**

- 行情监控页签的四张指标卡改为各显示一个数：`apxUSD 市场价`（下方给出比理论值、比官方 CR 的折溢价）、`理论值（实时理论 CR）`（下方给出官方 CR、更新时间与折算比例）、`apyUSD 金库折价`、`Morpho 闪电贷上限`。原来的 `0.96752 / 0.9350` 双数字写法不再使用。市场价取 `curves.apxUsdc.spotMidPrice`，与后端计算各比率用的 `apxSpotMid` 是同一个值。
- 页头去掉长副标题。数据源胶囊只在不正常时出现，全部正常时合并为「数据源正常」；执行与循环贷状态照常显示，「Vault 冷热分权」胶囊去掉，金库锁定时仍显示「Vault 已锁定」。
- 「供给与预言机」「全部比率」两张卡收进默认折叠的「更多指标」，Curve、Morpho、STRC 三张卡的标题与胶囊缩短。
- 其余页签（CoW 执行与对冲、热钱包与授权、成交记录、apyUSD 循环贷、飞书监控面板、走势图、两个 Owner 操作台）缩短标题与说明文字，去掉前端文字里的内部经验编号与重复说明。危险操作警告的后果、二次确认对话框、取值范围与错误信息不变。后端返回的文本没有改，其中仍可能带 `L205` 等编号（如循环贷的持仓冲突提示）。
- 随文字一起去掉的显示项：行情监控页头的 STRC 行情来源名称（改为只在不正常时显示「STRC 异常 / 未接入」）、Morpho 卡的「0% 闪电贷池」「apyUSD」胶囊、STRC 卡的「标记价」「vs Chainlink STRC」胶囊；循环贷页签的「Vault 兑换率」「Builder 主机」；成交记录对冲明细里的订单类型；已有 EOA 钱包卡片的「最新区块 / Nonce」。飞书监控未开启时页头仍显示灰色「飞书监控未开启」。循环贷 Owner 操作台的代码指纹与 Flashbots ID 保留。
- 首屏「apxUSD 市场价」卡右上角的区间徽标仍按「市场价 ÷ 官方 CR」划分，小字里注明。
- 「热钱包与授权」不再提供「传统 EOA 热钱包」接入页签，未配置时只有绑定通用金库。

**停用 EOA 接入的影响面**

- 页面：`web/src/ApyxWalletTab.tsx` 去掉接入方式切换、EOA 私钥表单与新增授权；`web/src/apyx-exec-form.ts` 的 `validateWalletSetupDraft` 只产出 `mode: 'vault'`。
- 接口：`POST /api/apyx/exec/wallet/setup` 在 `src/apyx/http.ts` 拒绝 `mode` 不是 `vault` 的请求（含不带 `mode` 的旧写法），返回 400 `eoa_setup_removed`，不进入引擎、不改动已有钱包文件。
- 不变：引擎、钱包文件格式、执行库、签名与撤单路径都没有改。磁盘上已有的 EOA 钱包文件照常加载并继续按原逻辑运行；页面对它只保留余额与授权展示、撤销 USDC / apxUSD 授权、更换 RPC 和移除热钱包，并提示改绑金库。观察单与历史记录里的 `EOA` 标签照常显示。
- 失败与回滚：页面或接口出问题时回退到 v0.203.1（`sudo bash install.sh --version v0.203.1`），无数据或配置迁移，回退后 EOA 接入入口恢复。
- 本次不做：从引擎、钱包文件与执行库里彻底删除 EOA 路径。那会让已部署的 EOA 钱包文件在升级后被拒绝，需要单独的升级前置步骤与回退规则，另行登记。引擎的 `parseApyxWalletSetup` 在不带 `mode` 时仍按 EOA 解析，目前只有测试直接调用引擎时能走到；彻底删除时一并去掉。已有 EOA 钱包时，`POST /api/apyx/exec/wallet/approve` 仍接受非零额度（页面只发撤销），也留到那时一并收紧。

**验证**

- `test/apyx-page.test.ts` 覆盖表单只产出金库载荷。`test/apyx-exec-vault.test.ts` 新增一条用例：未绑定钱包时，`mode: 'eoa'`、不带 `mode`、`mode: 'VAULT'`、`mode` 为数组、请求体为数组 / `null` / 字符串都返回 400 `eoa_setup_removed`，钱包保持未配置且不写钱包文件；金库载荷混带 `privateKey` 返回 400 `unknown_field`；正常金库载荷经 HTTP 绑定成功，Operator 取自 `operatorPrivateKey`。另在已绑定金库的用例里断言被拒绝的 EOA 请求不改动金库。
- 已运行：`pnpm check` 通过；`node --test` 跑 12 个 `test/apyx-*.test.ts`，186 项全部通过；`pnpm build:web` 通过；`web/browser/loading.test.mjs` 通过（在审查修复之前跑的）。审查记录见 [reviews/2026-12-07-apyx-simplify-eoa.md](reviews/2026-12-07-apyx-simplify-eoa.md)。
- 替身后端 `scripts/dev-apyx.ts`（已配置与 `--unconfigured`）上用 Chrome 在 1280 与 390 宽度看过五个页签：无整页横向溢出，控制台只有替身缺失接口的 404（改动前同样存在）。
- 未运行：全量 `pnpm test`（只跑了 Apyx 相关测试，其余由 CI 覆盖）；已有 EOA 钱包文件的页面状态（替身没有这个场景，只过了类型检查）；真实主网与真实账户。

## 11 Phase 0–2 安全清零、提效降耗与 Vault v2 对齐（R3，回滚版本 v0.205.0）

### 11.1 风险定级、回滚基线与 Vault v2 迁移方式

- **风险定级**：**R3（高风险）** — 同时覆盖以太坊主网 `apxUSD` CoW 与 `apyUSD` 单块循环贷双执行引擎的安全清零、L213 两阶段终局与外部强平对账、冷钱包防盲签与生产 CSP 源站精确白名单、共享 Binance `STRCUSDT` L205 协同、零 API 链上本地路由与 MEV-Share 同块 Backrun，以及私有合约仓 `hxx344/vault-contracts` Vault v2 全接口对齐。
- **回滚基线与数据库兼容性**：
  - 公开仓软件回滚基线：**`v0.205.0`**（`c0980e5b`，`sudo bash install.sh --version v0.205.0`）；私有合约仓已推送提交：**`033ee96`**（基线 **`e54a6d3`**，`hxx344/vault-contracts`）。
  - 两套执行 SQLite 均**不升 schema 版本**（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`），均已启用 **`PRAGMA synchronous = FULL`**，并通过幂等 `ensureColumn` 仅追加可空新列（`apyx-exec.sqlite` 追加 `provisional_state`、`provisional_block_number`、`provisional_block_hash`、`provisional_sell_raw`、`provisional_buy_raw`、`binance_account_key`；`apyx-flash-loop.sqlite` 追加 `binance_account_key`、`market_key`、`market_id`、`finality_state`、`finalized_block_hash`、`replacement_tx_hash`），旧版 `v0.205.0` 打开新库不会因 `PRAGMA user_version` 拒启。
  - **前向兼容持久化配置读取与回退步骤**：
    - 持久化配置读取器（`src/apyx/flash-loop-types.ts` `parsePersistedFlashLoopConfig`、`src/apyx/alerts.ts` `parsePersistedApyxAlertConfig`，分别接入 `flash-loop-store.ts` 与 `store.ts`）读取 SQLite 时对未知配置键忽略并打告警日志，完整保留其余已知字段（含飞书告警开关与阈值）；HTTP API 写接口（`POST /api/apyx/alerts`、`POST /api/apyx/flash-loop/config`）仍保持 `allowUnknown = false` 严格拒收未知键。
    - **回退步骤**：(1) 先在页面停止双引擎实盘，待全部在途 CoW 买单/2 确认预对冲单、循环贷链上交易及 Binance `STRCUSDT` 对冲空单全部核清并归零持仓；(2) 停止 `trading-platform` 服务，运行离线幂等回滚清理工具 `scripts/apyx-rollback-config.ts`（已随发布包打入 `<app-dir>/current/scripts/apyx-rollback-config.ts`）：先只读预览 `node scripts/apyx-rollback-config.ts --data-dir /var/lib/trading-platform --dry-run`（复制到临时目录核查，不向数据目录写入任何文件），确认后执行 `node scripts/apyx-rollback-config.ts --data-dir /var/lib/trading-platform [--backup-dir <目录>] [--allow-active-shm]`（写前在 `<data-dir>/apyx-rollback-backups` 创建 `0600` 冷备份，存在 `-journal` 或未加 `--allow-active-shm` 时存在 `-shm` 则拒绝改库；剥离 `fl_config` 10 项 v0.206.0 新增键 `maxDiscountPct`/`crDropStepPct`/`minCappedCr`/`offHoursMaxSafeLtvPct`/`exitMaxBorrowApyPct`/`marketKey`/`dynamicPriorityFee`/`maxBribeEth`/`mevShareEnabled`/`rpcUrls`，将 `routerPreference` 中的 `curve_ng`/`adapter` 归一化为 `auto`、将 `builderEndpoints` 截断至最多 8 项，剥离 `apyx_alert_config` 6 项 v0.206.0 新增键 `subSourceStaleEnabled`/`morphoBorrowApyMaxPct`/`morphoOracleDevMaxPct`/`strcNegFundingMaxPct`/`apyVaultRateDrawdownBps`/`apxSupplySpikePct` 并保留原 15 键及飞书开关，最后执行 `PRAGMA wal_checkpoint(TRUNCATE)`）；(3) 若已绑定 v2 11 字段金库，备份归档新版钱包文件（`apyx-wallet.json` / `apyx-flash-loop-wallet.json`）后再降级至 `v0.205.0`，按需恢复旧版 v1 绑定或以空钱包启动。
- **旧金库退场与 Vault v2 + `PoolSwapAdapter` 部署绑定**：
  - 链上合约不可原地升级。旧版 v1 `CowSignerVault` / `MorphoLoopVault` 请先停止实盘、作废挂单或平清 Morpho 杠杆仓与 Binance `STRCUSDT` 空单、撤销授权并将金库资产提至冷钱包。
  - 在私有合约仓 `hxx344/vault-contracts` 离线编译部署新的 `CowSignerVault` v2、`MorphoLoopVault` v2 与可选无状态 `PoolSwapAdapter`（`scripts/deploy-tool.ts` 新增 `--emergency-ltv-bps` 与 `adapter` 部署模式），导出无敏感键 `profile.json` 后在页面重新绑定：
    - `MorphoLoopVault` v2 部署后累计本金预算 `remainingEquityBudget` 初始为 `0`，须由冷钱包调用 `addEquityBudget` / `setRemainingEquityBudget` 充入额度并经 `setRouter` 放行路由后方可自动开仓；
    - 如需在冷钱包页面启用无状态 `PoolSwapAdapter`，须在浏览器本机固定 `tp:apyx:flash-loop-binding:v2` 中成对固化 `adapterAddress` 与 `adapterCodeHash`，由独立节点 `eth_getCode` 核验代码指纹后才开放一键 `setRouter(adapter, true)` 与 `ownerDeLoop` 本地白名单解码。

### 11.2 安全修复（P0-1 ~ P0-5、P1-1 ~ P1-13 与高优 P2/P3）

- **P0-1（冷钱包与自动路由 calldata 核验边界、独立预言机底线与面板加固，`web/src/apyx-flash-loop-{intent,form,binding}.ts`、`web/src/ApyxLoopVaultPanel.tsx`、`src/apyx/flash-loop-router.ts`）**：
  - 彻底清除 `ownerDeLoop` 的 `minUsdcOut = '0'` 零滑点默认值；冷钱包 `inspectOwnerDeLoopRouterData` 与自动路径 `verifyFlashLoopRouterCalldata`（覆盖 `curve_ng`/`adapter`/`paraswap`/`pendle` 全部 4 条可执行路由）统一按白名单解码并如实区分「已证」与「未证」边界：
    - **Curve Router NG（`0xc872a3c5`）与本机固定指纹的 `PoolSwapAdapter`（`0xca644cbb`/`0x096deee6`）**：全跳完整解码核验（`hopVerified: true`、`hasOpaqueAggregatorPayload: false`），强制全部中间池与底池命中白名单 `OWNER_DELOOP_KNOWN_POOLS`（Curve `apyUSD/apxUSD`、Curve `apxUSD/USDC`、`apyUSD` ERC-4626），校验币种索引/方向/池类型、无未知底池、`amountIn`、`minOut`、`receiver === vault` 及规范 ABI 编码（拦截尾随脏字节与高位污染）；冷钱包摘要如实标明「全跳白名单池、无路由器/外部分账（仅池原生费率）」；
    - **ParaSwap V6.2**（仅放行 4 个显式白名单选择器，拒绝 `swapExactAmountInOnBalancerV2` 及未知选择器）：核验 `srcToken`/`destToken`/`fromAmount`/`toAmount >= minOut`/`beneficiary === vault`/`partnerAndFee === 0`/`permit === '0x'` 与规范布局（`swapExactAmountInOnCurveV2` 同步校验池白名单）；而含不透明中间跳字节的路径（`swapExactAmountIn` `executorData`、`UniswapV3` `pools`、`CurveV1`）如实标记 `hopVerified: false`、`hasOpaqueAggregatorPayload: true`，由金库链上 `minColOut`/`minLoanOut` 与静态价格护栏兜底；
    - **Pendle V4**：自动执行路径（`flash-loop-router.ts`）仅放行 **3** 个白名单选择器（`swapTokensToTokens` `0xa373cf1a`、`swapTokenToToken` `0xafb99d95`、`swapTokenToTokenViaSy` `0xcc0355d2`），无条件校验非空 `tokenIn` 与 `amountInRaw` 并明确排除 `redeemSyToToken`（`0x339a5572`）；双路径均核验主网官方 `PENDLE_OFFICIAL_SWAP_ADDRESSES`、`receiver === vault`、`tokenOut`/`minOut`、单笔 `swapTokensToTokens` 与规范布局；冷钱包 `ownerDeLoop` 另保留 `redeemSyToToken` 人工解码并将非白名单 `SY` 记入 `unknownPools`，且强制 `swapType === 0`（`extRouter === 0x0`、`extCalldata === '0x'`）；自动路径中 `swapType === 0` 标 `hopVerified: true`，开启聚合器的 `swapType > 0` 如实标 `hopVerified: false`、`hasOpaqueAggregatorPayload: true`、`partnerFeeZero: false` 并由金库链上护栏兜底；
    - 冷钱包 UI 对非白名单/不透明执行器或 Pendle `SY` 写入 `unknownPools`，彻底移除笼统的「分账/费率=0」宣称并拆分为「已证：」与「未证：」提示（未证路径升级为警告提示）。
  - **冷钱包独立预言机底线、护栏量纲校验与 L089/L054 快照失效**：`evaluateOwnerDeLoopOracleFloor` 以独立节点 `oraclePrice` 核验 `minLoanOut`（`oraclePrice <= 0n` 严格 fail-closed，低于 90% 安全线 `OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS = 9_000` 时默认拦截并展示折价比例、一键「按 90% 底线填入」与显式风险确认项）；浏览器弹窗与 Safe JSON 导出展示 6 项核心参数、本地解码摘要、`keccak256` 哈希、独立节点 `getPositionState()` 与 `eth_call(ownerDeLoop)` 预演，且 `verifyFlashLoopWalletVault` 强校区块新鲜度与 `deadlineBlock > height`；`FLASH_LOOP_GUARD_UI_BOUNDS` 将 `setGuardConfig` 价格输入约束在合理 `loan/apyUSD` 小数区间（`maxBuyPrice`/`minSellPrice` `0.20–5.00`、`emergencyMinSellPrice` `0.10–5.00`）并结合预言机参考价做量纲校验，拦截误填 `1e8` 整数或 bps；`createIndependentSnapshotController` 实施单调代次 L089 失效与交易确认后带 `minBlockNumber`（L054）的独立节点刷新。
- **P0-2（Flash-Loop L213 两阶段终局、EIP-2935 祖先证明与外部强平对账，`src/apyx/flash-loop-{engine,store,builder}.ts`）**：
  - `fl_txs` 实施 `pending -> tip_confirmed -> finalized | reorged` 两阶段终局追踪与 EIP-2935 规范链祖先证明，`reconcileTipConfirmedFinality` 与 `reconcilePendingTxs` 全部经 `reconcileQueue` 串行收编消除与 `handleConfirmedTx` 并发竞态；
  - 获 `finalized` 证明前绝不终态判 `reverted`/`reorged`；仅当 `deadlineBlock !== null && latestNum > deadlineBlock + 2 && eth_getTransactionByHash === null`（或过期 `0x0` 回滚）时经按 `tx.id` 去重的 `triggerEarlyReorgProtection` 立即 `security` 熔断并平清孤儿 Binance `STRCUSDT` 空单，同时保持 `finalityState = 'tip_confirmed'` 继续追至 `finalized`；
  - `handleReorgedTx` 在单个 `store.tx(...)` 事务内原子完成 `fl_txs` 重组标记、`fl_positions` 账本回滚、meta 清理与停机落盘：对 `open` 置齐 `closedCollateralApyRaw = collateralApyRaw` 与 `borrowSharesRaw = '0'` 防止后续守恒对账误报；对 `deloop`/`operator_repay` 依据 `handleConfirmedTx` 同事务落盘的前置快照（`deloop_applied:${tx.id}` / `repay_applied:${tx.id}`）精确回滚本地抵押/借债/已平账本并拉回 `attention`，且 `finally` 强制刷新链上仓位；
  - **多节点故障转移广播保留逐节点结果（L220，`src/apyx/wallet.ts`、`flash-loop-wallet.ts`、`flash-loop-builder.ts`、`exec-engine.ts`、`flash-loop-engine.ts`）**：`broadcastRawTransaction` 与 `FailoverBroadcastError` 记录每个已尝试节点的处置（`accepted`/`rejected`/`unknown`），仅当**全部**已尝试节点均明确确定性拒收且零节点出现超时/5xx/429/`nonce too low`/`replacement underpriced`/回显哈希不符时才判 `rejected`；只要任一节点结果不明（如节点 A 超时 + 节点 B 确定性拒收），整体保留 `outcome: 'unknown'` 与 `(txHash, nonce)`，使交易维持 `sent`/`inflight` 走链上回执与规范 nonce 收敛；5 块私有 bundle 记录 `bundleEndBlock` 至少等 `latestBlockNum > bundleExpireBlock + 2` 才判 `dropped`，无 `deadlineBlock` 的 `private_tx`/`public_rpc` 绝不提前判 `dropped`；
  - `maintenanceTick` 内置 `reconcileOnchainPositionConservation` 链上-本地抵押守恒对账器（覆盖 `hedged`、`unwinding` 及仍有剩余抵押的 `attention` 仓位以防二次级联强平，并分离在途账务——通过 `listConfirmedOpenTxsAfterBlock` 排除区块高度晚于当前链上快照 `oc.blockNumber < tx.blockNumber` 的已确认开仓单（含 `tip_confirmed` 与 `finalized`，遵循 L054 防落后块 `B-1` 误判强平），仅排除链尖孤儿开仓单、扣减在途 `deloop` `withdrawApyRaw` 与待平空量，在规范 `tip_confirmed` 开仓与未结对冲期间仍可检出外部强平），发现 Morpho 外部强平立即 `security` 熔断并自动平清对应裸空并发告警。
- **P0-3（周末与休市投影 LTV 真实降杠杆，`src/apyx/flash-loop-{math,engine}.ts`、`src/apyx/feed.ts`）**：
  - `evaluateActivePositionExits` 增算 `projectedLtvPct`（即使极端休市跌破 `minCappedCr` 仍保留 `liveEstimatedCr` 防评估盲区），越过 `offHoursMaxSafeLtvPct` 时调用纯 `BigInt` `planDeLeverageToTargetLtv` 与 `computeSafeRepaySharesFromMinOut` 执行**真实降 LTV**（遵循 L219）：先消耗金库闲置 `loanToken` 余额走零滑点 `operatorRepay`，余额不足时在 `executeDeLoop` 中按 `(D - ΔD) / ((C - ΔC) * P_proj) <= targetLtv` 解算并依据实际路由 `minOutRaw` 计算还债份额，并在报价后经 `verifyDeLoopPostLtvInvariant` 强校链上 `strictlyReducedDebtAndLtv`（同时校验份额不等式与向上取整资产不等式，对应 `MorphoLoopVault.sol:951, 1084`）：紧急二分缩量在宽滑点下调用 `computeEmergencyStrictRepayShares` 精确求解同时满足两项不等式的最小份额 `minStrictSharesRaw` 并仅叠加适度降杠杆余量（封顶于不含补足的净产出，把剩余换币余量与 `topUpBudgetRaw = min(loanBalance, maxEquityTopUpPerTx)` 留作链上真实滑点缓冲；仅当单靠 `expectedLoanOutRaw` 无法跨过 `minStrictSharesRaw` 时才动用最小必要份量的 `topUpBudgetRaw`，仍不可行则拒绝发单 `deloop_ltv_not_reduced`）；休市场景仅当 `errorCode === 'deloop_ltv_not_reduced'` 且 `configRevision`/`controlEpoch`/`sessionId` 均未变化（绝不将 `config_changed`、`block_advanced` 或 `builder_rejected` 升级为全平）时，才按实盘路由成交价重解 `planDeLeverageToTargetLtv` 并在部分减仓仍无法达标时升级 `closeAll`，绝不发出抬高 LTV 或触发 `TotalLtvExceeded` 回滚的交易，确保 `repayRatio > withdrawRatio` 在 1 步内将 LTV 严格压至 `offHoursMaxSafeLtvPct` 以下，整库按 `positionId: null` 比例分摊至全部活跃仓位与对应 STRC 平空；
  - 休市期间同步将开仓 LTV 上限收紧至 `offHoursMaxSafeLtvPct`，当 `projectedLtvPct >= offHoursMaxSafeLtvPct` 时拦截新开仓（`off_hours_ltv_exceeded`）；
  - 休市分类严格门控于新鲜行情采样（`src/apyx/feed.ts` 仅在 `rpcHealth.ok && !stale` 且 `cappedCrSampleAt - cappedCrUpdatedAt > 2h` 时置 `cappedCrOffHours = true`、`cappedCrState = 'off_hours'`；RPC 断连或陈旧时置 `cappedCrOffHours = false`、`cappedCrSampleFresh = false`、`cappedCrState = 'stale_feed'`，叠加钱包新鲜 `oc.checkedAt` 校验），确保 >2h RPC 故障绝不会误判为休市并触发休市降杠杆。
- **P0-4（二分缩量、`operatorRepay`、应急 Gas 与红线 #4 分级独立健康因子 Keeper，`src/apyx/flash-loop-{engine,wallet}.ts`）**：
  - `executeEmergencyDeLeverage` 优先消耗金库闲置 `loanToken` 零滑点调用 v2 `operatorRepay`（仅当 `ps.loanBalance >= ceil(ps.debt * 1002 / 1000)` 留足计息缓冲时用 `repayShares` 全清，否则用 `repayAssets`），余额不足或失败时回落至整库二分缩量（`100% -> 50% -> 25% -> 12.5%`，统一传 `positionId: null` 比例分摊多仓并按 `computeSafeRepaySharesFromMinOut` 保证降 LTV）配合 L084 滑点阶梯；应急 `executeDeLoop`、`operatorRepay` 与 `vaultEmergencyPause` 启用 `urgentGas: true`（`DEFAULT_EMERGENCY_MAX_GAS_GWEI = 1_500`、`MAX_FLASH_LOOP_EMERGENCY_DELOOP_FEE_WEI = 1.0 ETH`、`MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI = 2.0 ETH`，当 `baseFee + priorityFee` 可负担时自动钳制 `2× baseFee` 余量防止高 Gas 尖峰误拒；开仓 `execute_flash_loop` 始终硬顶 `maxGasGwei` 与 `0.15 ETH`）；
  - `maintenanceTick` 独立「只减不开」健康因子 Keeper 由 `checkKeeperSigningAllowed(expectedWalletEpoch?, { requireDeLoop? })` 同步守卫并在每次异步 `await` 后签名前复验：
    - **`allowOperatorDeLoop` 与 `_paused` 权限边界（与 `MorphoLoopVault.sol:587-601` 及 §11.4 严格一致）**：冷钱包关闭 `allowOperatorDeLoop = false` 仅阻止 `executeDeLoop`（`requireDeLoop = true`），纯还债 `operatorRepay`（`requireDeLoop = false`）在 `!vault.paused` 时仍允许执行；而金库 `_paused == true` 为合约设计权衡，会同时阻断 Operator 的 `operatorRepay` 与 `executeDeLoop`，此时必须由冷钱包执行 `ownerDeLoop` 或 `unpause`；
    - **重启保留 Keeper 资格**：持久化 `halt_mode` 与 `halt_reason`/`halt_kind` 至 `fl_meta`，实盘触发 `ops` 级熔断（如普通 Binance 对冲失败）后进程重启可恢复 `status = 'halted'` + `mode = 'live'` 保持 Keeper 减险资格；而人工 `stopped`、`observe` 模式熔断、`security` 级熔断、磁盘钱包 L207 吊销、`codeHashMismatch`、`operatorMatches = false`、`ownerSeparationOk = false`、`pendingOwner != 0` 或 `vault.paused` 时一律严禁自动签名仅发加急告警。
- **P0-5（废除 `num >= den` 与防接飞刀/基本面/预言机错位熔断，`src/apyx/flash-loop-{types,math,engine}.ts`、`src/apyx/exec-{types,engine}.ts`）**：
  - `planFlashLoopSizing` 彻底废除 `num >= den` 满债梭哈分支并硬限 `equity * maxLeverage`；
  - 新增 `maxDiscountPct` 防接飞刀折价上限、`crDropStepPct` 单轮骤降熔断步长、`minCappedCr` 下限、`cappedCrUpdatedAt` 7 天绝对陈旧上限与 `strcOracleUpdatedAt` 5 分钟异步错位保护，并与 §6.6（`v0.203.1`）`strcRefUsd`/`strcRefSource` 深度协同：当 `strcRefSource` 为 `binance_kline`/`hyperliquid_kline`（经 `anchorStrcRef` 同场所核验后）时已精确对齐到 CR 更新时刻直接采用 `strcRefUsd` 保持完整 β 保护；`computeAnchorForSnapshot` 严格按 `sameCrRound`（`lastSeenCrRoundId === cappedCrRoundId`）隔离历史 `lastCrStrcPrice` 杜绝跨轮泄漏；`checkRiskAndMaybeHalt` 仅采信 `binance_kline`、双向对齐（`|strcTs - crTs| <= 5m`）的 Chainlink 基准或 CR 更新 5m 内且 STRC 未超前的新鲜 `binance_connector` 盘口，其余（含盘前 `strcTs < crTs - 5m` 或盘中 `strcTs > crTs + 5m` 且缺 K 线）一律清空基线确保 `computeConservativeAnchor` 严格 fail-closed；
  - 新增协议基本面守卫 `evaluateProtocolFundamentals`：`apyVaultRate` 相对峰值回撤 >1 bps 与 `apxTotalSupply` 相对基线异常增发 **>10%**（CoW `APYX_MAX_SUPPLY_SPIKE_PCT = 10`、Flash-Loop `APX_SUPPLY_SPIKE_PCT = 10` 与 Alerts `apxSupplySpikePct = 10` 全链路统一为 10%）立即安全熔断；CoW 持久化供应量基线引入 24h TTL（`APYX_SUPPLY_BASELINE_TTL_MS = 24h`），超过 24h 或缺失时在校验前自动刷新（优先采用 `< 24h` 的新鲜滚动 `apxSupplyBaseline`，否则按当前总供应重设）防止长时间停机后启动死锁；`src/apyx/feed.ts` 对 `apyVaultRatePeak` 增设合理上界（`<= 100`）与连续采样防毛刺确认（`<= +5%` 需连续 2 拍取较小值，`> +5%` 需连续 3 拍确认），且 CoW 与 Flash-Loop 双引擎**仅**从 `feed.ts` 已确认且 `<= 100` 的 `snap.protocol.apyVaultRatePeak` 推进本地/持久化峰值（绝不采信单拍原始 `apyVaultRate` 毛刺）；提供登录会话 + CSRF 保护（只读令牌返回 `403`）的人工重置接口 `POST /api/apyx/exec/reset-supply-baseline` 与 `POST /api/apyx/reset-vault-rate-peak`（持久化 `resetAt` 防重启后旧采样复活，并显式将经清洗的 `feedRes.peak` 透传同步至 CoW 与 Flash-Loop 两引擎）以及 `web/src/ApyxTradeTab.tsx` 折叠区「基本面守卫基线重置」二次确认入口；`APY_TO_VAULT_MIN_RATIO = 0.92` 仅作用于需 STRC 对冲的 `apyusd-usdc` 市场（`apyusd-apxusd` 由 `maxDiscountPct` 控制上限）；Flash-Loop `onMevShareHint` 命中 `gate.halt` 时立即调用 `triggerHalt`，且 `checkFundamentalAnomalies` 先校验 `crDropStepPct` 并在未熔断时才更新持久化 CR 基线（`fl_meta` `getLastKnownCappedCr`/`setLastKnownCappedCr`）；联动极端负资金费率开仓拦截。
- **P1-1 ~ P1-13 与高优 P2/P3 收口**：
  - **生产 CSP 精确 4 源站只读 RPC 白名单与前端抗篡改（`src/http-public.ts`、`web/src/eth-browser-wallet.ts`、`web/src/apyx-*-intent.ts`）**：`APP_HEADERS` 的 `connect-src` 精确放行 `'self'` 与 4 个主网只读 RPC 源站（`https://ethereum-rpc.publicnode.com`、`https://eth.llamarpc.com`、`https://1rpc.io`、`https://eth.drpc.org`），无通配 `https:`，`PAGE_HEADERS` 保持 `connect-src 'self'`；前端 `READONLY_MAINNET_RPC_ALLOWLIST_ORIGINS` 与之精确同步并拒收非白名单外域；显式定义 `VaultIntentMismatchError` / `FlashLoopIntentMismatchError`，双 Owner 面板仅对 `api()` 的网络 `TypeError` 或 `ApiError(status >= 500)` 做恢复通道降级，绝不吞掉载荷篡改、4xx 拒收或独立节点核验异常（详见 [LESSONS.md](../LESSONS.md) `L218`）。
  - **L205 共享账户的启用与平空**。两套引擎通过 `beginActivation`、`commitActivation`、`releaseActivation` 协调启用，按 Binance 子账户读取彼此的 SQLite 账本。每次追加平空委托时，按最新远端空仓扣除其他仓位归属，再预留本仓在途委托。遇到外部空仓只能在本仓额度内减险。存在无法归属的挂单或条件单，且其他仓位仍有空仓时，等候原单核清。ADL 后可平量低于最小下单量时转入人工核对。详见第 17 节的 STRC 对冲说明。
  - **Binance 对冲、保证金预检、终轮点差护栏与离线归档结算（`src/apyx/hedger.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/settle-archived-hedge.ts`、`src/apyx/exec-engine.ts`）**：CoW 与 Flash-Loop 双引擎对冲器均在开空前执行 `checkOpenMarginPreflight`（可用保证金 `>= 25%` 名义金额、维持保证金率 `MMR < 70%`、`STRCUSDT` 空仓强平距离 `>= 15%`，且 `accountBalance`/`nativePositions` 账户不匹配 fail-closed，绝不阻塞减险 `unwindShort`），并在 `fundingAnnualized`、STRC 采样或实时锚缺失/陈旧时对开仓严格 fail-closed；CoW 与 Flash-Loop 双引擎减险终轮平空点差护栏统一收紧为默认 `500` bps（`APYX_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS` / `FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS`）/ 硬顶 `1000` bps（`APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS` / `FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS`），放宽时发 `'apyx-fault'` 告警、超上限则拒单并升级 `attention`/停机；`unwindAfterSellFill` 见 `adlDetected` 即时转 `attention`；全链路优先检查 `signal.aborted` 不误标停机；大额（`>$10k`）按深度拆 3–5 切片采用外层切片 + 内层单片 `1..maxAttempts` 重试（非尾片残余不足 `minNotional` 自动滚入后续切片）；非紧急平空优先 2.5s BBO `LIMIT_GTX` Maker，CoW 与 Flash-Loop 遇中止均使用独立 3s `AbortController` 尽责撤单且 `reconcileUnknownHedge` 自动撤清滞留挂单；Flash-Loop 链上开仓确认后遇 Binance 只读瞬态故障按有界内联重试 + 下一拍 `retryPendingHedgingPositions` 恢复；离线结算工具 `src/apyx/settle-archived-hedge.ts` 同步支持 `LIMIT_GTX`（`LIMIT` + `GTX` + 限价核对），人工 `dismissPosition` 串行校验在途对冲/残余空仓/跟踪买单/未结对冲（审计强制归档须传 `force: true` 与非空 `note` 并写告警）。
  - **高 Gas 应急通道、链尖回执应急放行、到期 CoW 有界重试与 `vaultEmergencyPause`（`src/apyx/wallet.ts`、`src/apyx/exec-engine.ts`、`src/apyx/exec-store.ts`、`src/apyx/flash-loop-engine.ts`）**：CoW Vault 链上风控交易接入 L084 独立紧急预算（`MAX_VAULT_URGENT_SIMPLE_FEE_WEI = 0.25 ETH`、`MAX_VAULT_URGENT_OP_FEE_WEI = 0.50 ETH`）与 `eth_feeHistory` p75 动态 tip；`inspectPendingVaultTxsForEmergencyBypass` 在全部在途 Vault 交易均已获规范链尖回执且链上 `latest` nonce 严格前进时，允许紧急 `cancelAllActiveBuyOrders`/`urgentGas` 撤单与手动 `vaultEmergencyPause` 不阻塞于 `finalized`，若确实受阻则经 `reportEmergencyVaultTxBlocked` 记日志并发 `'apyx-fault'` 告警（绝不静默返回）；批量作废 `>8` 笔或遇 `fee_too_high`/`gas_too_high` 自动回退 O(1) `bumpOrderEpoch()`（存在活动卖单时走高 Gas 通道防误伤卖单），成功后清除冻结标志并将同金库全部旧 epoch 活动买单标记 `canceling`；到期 CoW API 查单失败引入有界重试（`MAX_EXPIRED_COW_LOOKUP_RETRIES = 3`）避免首次瞬态错误即升级人工，已预对冲单在无详情时可凭持久化 `(provisionalSellRaw, provisionalBuyRaw)` + `finalized` `filledAmount`/`Trade` 日志完成晋升，且 `positionFillState` 仅统计跟踪态并由 `saveCowAccounting`/`confirmCowArchive` 清理 `provisional_state` 防止 `forceCloseShortOnly` 永久卡死在 `409 position_fill_pending`；循环贷 `vaultEmergencyPause` 先升 `controlEpoch` 零延迟熔断再入 `txExecQueue`，兜底 `public_rpc` 前原子更新 `submit_mode` 并按链上实况区分 `pause_pending_confirmation`/`paused`/`none`。
  - **多 RPC 故障转移、WS/SSE 看门狗与去 Morpho GraphQL 退场单点（`src/apyx/rpc.ts`、`src/apyx/wallet.ts`、`src/apyx/flash-loop-{wallet,watcher,engine}.ts`、`src/apyx/mev-share.ts`、`src/apyx/morpho.ts`）**：CoW 与 Flash-Loop 均支持 `rpcUrls[]` 自动冷却故障转移（Flash-Loop 跨全部引擎调用持久化复用单一 `FailoverFlashLoopRpc` 实例保留节点冷却状态），双边强校验链尖高度与块时间戳（拒绝滞后 >120s 或超前 >30s、跨节点落后 >2 块与回退 >10 块，全节点陈旧时 fail-closed）；WS `newHeads` 独立追踪真实新块接收时间（`DEFAULT_WS_HEAD_STALE_MS = 45s`），检出订阅静默假死时切换 HTTP 兜底并强制重连重订；MEV-Share SSE 连接超时仅作用于建连响应头阶段并配套 60s 空闲看门狗（任意帧/心跳重置，零 `AbortSignal.any`）；核心两池改由链上 Multicall3 + `AdaptiveCurveIrm` 主供数（`source: 'onchain_irm'`），GraphQL 降级为可选增强且任何异常均返 `ok: true` 绝不阻断实盘。
  - **6 类前兆告警、瞬态库容错与停机隔离（`src/apyx/alerts.ts`、`src/apyx/rpc.ts`、`src/apyx/store.ts`、`src/service/{apyx,main}.ts`）**：在完整保留原有 11 项规则及旧版 15 键 `apyx.sqlite` 配置无损兼容基础上，新增 `sub_source_stale`（STRC/Morpho 子数据源断源 >= 5 分钟）、`morpho_borrow_apy_high`、`morpho_oracle_deviation`、`strc_funding_extreme`、`apy_vault_rate_drawdown`（critical）与 `apx_supply_spike`（10% 阈值，含 `meta:apx_supply_baseline` 滚动持久化）；Curve 砸盘日志扫描截断 >120 块时记录告警并触发 `apyx-fault`/`source_stale` 通知；飞书入队失败（抛错或返 `false`）保持规则 `armed: true` 并按有界退避重试；`store.ts` 区分 `SQLITE_BUSY`/`LOCKED`/`PROTOCOL`/`IOERR` 瞬态错误，连续 `>= 3` 次或致命错才降级并指数退避自动重连；停机清理经 `runIsolatedShutdownSteps` 隔离各模块异常，防止单个模块抛错跳过后续清理与锁释放。
  - **高优 P2/P3 收口**：全入口 L207 磁盘吊销/损坏/更换触发 `purgeRevokedWalletMemory()` 清空内存私钥；复合键 `Map` 替代 `WeakMap` 保证更换 RPC 不丢防回滚高度水位；移除 `COW_DEFAULT_APP_DATA` 中 `"trading-platform-apyx"` / `"appCode"` 恒定指纹（保留 `COW_LEGACY_APP_DATA_HASH` 兼容历史单）；`runtime_intent` 补齐 `drainedAt` 30 分钟 TTL、60 秒心跳与持久化崩溃重启上限（5 次/30 分钟）；严禁 `flashbotsIdentityKey` 复用 `operatorPrivateKey`；服务 `close()`/`drain()` 统一调用 `closeSharedKeepAlivePool()`；全链路零 `AbortSignal.any`（L206）；两套执行 SQLite 均启用 `PRAGMA synchronous = FULL`。

### 11.3 提效降耗与增利（S1 ~ S5）

- **S1 毫秒级信号与同块内联采集（`src/apyx/flash-loop-watcher.ts`、`src/apyx/rpc.ts`、`src/apyx/flash-loop-wallet.ts`）**：WS `newHeads` 透传完整区块头消除冗余 `eth_blockNumber` 并支持同高异哈希 1 块重组重评；新增 WS `logs` 监听 Curve `apxUSD/USDC` 与 `apyUSD/apxUSD` `TokenExchange` 毫秒信号（过滤 `removed` 并在不支持节点自动降级）；单批同块 Multicall3 内联读取 Curve `A`/`fee`/`offpeg_fee_multiplier`/余额与 Morpho `market`+`AdaptiveCurveIrm`（优先 `borrowRateView`，历史块不支持时无缝回退同块 `rateAtTarget` 精确公式）。
- **S2 零 API 本地路由与 Soft-Deadline 竞速（`src/apyx/flash-loop-router.ts`、`src/apyx/flash-loop-codec.ts`、`src/apyx/flash-loop-math.ts`）**：默认将不可执行 `Direct` 移出实盘 `Promise.all`；新增两条零 API 本地编码器——主网 **Curve Router NG v1.1**（`0x16C6521Dff6baB339122a0FE25a9116693265353`，`exchange` `0xc872a3c5`）与无状态 **`PoolSwapAdapter`**（`0xca644cbb`/`0x096deee6`）；配合纯 `BigInt` 0ms Curve StableSwap-NG 数学预筛、300ms Soft-Deadline 竞速及含 `baseFee + priorityFeeWei` 净产出选优。
- **S3 Net EV 最优求解器与 `apyUSD` 全净值口径（`src/apyx/flash-loop-math.ts`、`src/apyx/flash-loop-engine.ts`）**：纯 `BigInt` Net EV 三分搜索联合求解最优 `(E*, F*)`，Net EV 与回退路径统一硬限本金不超过 `min(equityPerTradeUsdc, loanBalance, maxEquityPerTx, remainingEquityBudget)` 并预留滑点余量；内置 Morpho IRM 90% 拐点与借后利用率硬护栏 `u_post <= 92%`（`DEFAULT_MAX_POST_UTILIZATION_BPS = 9200`）；报价后执行 LTV/折价二次校核；统一 `apyUSD` 全净值口径 `apyExecPriceUsd / (effectiveAnchorCr * vaultRate)` 防二级折价误卖，并支持 `exitMaxBorrowApyPct` 高息有序退出。
- **S4 延迟压缩与私有通道扩展（`src/apyx/flash-loop-wallet.ts`、`src/apyx/flash-loop-builder.ts`、`src/apyx/http-pool.ts`、`src/service/main.ts`）**：
  - 严守红线 #3：删除模拟批冗余 `eth_call`，保留 `eth_estimateGas`（1.25x 缓冲；启用 `dynamicFee` 贿赂时在估算前锁定 `msg.value` 一并带入模拟）与同批 `eth_getCode`（L216 代码指纹）；
  - `src/service/main.ts` 注入实时 `ETHUSDT` 报价替代静态估值；实现盈利驱动动态 PriorityFee（含 `maxGasWeiCap - safeBase` 钳制）与可选条件贿赂；
  - 新建零外部依赖 `src/apyx/http-pool.ts` 复用 Node 24 undici 60s Keep-Alive 连接池；默认私有 Builder 扩至 5 家（Titan / Beaverbuild / Flashbots Relay / rsync / BuilderNet），支持同块单次签名复用扇出、`replacementUuid` 与 `cancelFlashLoopBundle`。
- **S5 CoW 2 确认快轨预对冲、分级接力、双引擎协同与多市场/MEV-Share**：
  - **CoW 2 确认快轨预对冲（严守红线 #1 与红线 #2 四项硬前提，`src/apyx/exec-engine.ts`、`src/apyx/exec-store.ts`、`src/apyx/wallet.ts`）**：
    1. 发 Binance 空单前单事务落盘 `provisional_hedging`（L212）；
    2. **严禁提前释放买单槽位**：`isActiveProvisionalFill`（`provisional_hedging | provisional_hedged`）拦截 `isFinalizingRolloverTail` 与 `isNearExpiryOpenTail`，`syncBuyLadder` Step 3 全程计占预算槽位直至主网 `finalized` + EIP-2935 祖先证明（同时通过 `computeProvisionalBudgetOverlap` 对活动预对冲买单与已建仓持仓去重，消除 `fitsTotalBudget`/链上 USDC 需求/`remainingBudgetUsdc` 的双重计数，避免误撤邻档；且 EOA 实盘与观察模式同样在每档下单前复核 RPC/STRC 新鲜度与锚稳定性）；
    3. `finalized` 到达时按 `orderUid` 精确去重晋升并核验成交量，绝不双倍开空或平空（`claimSellFillAndRecordExit` 允许在 `attention` 持仓上落账已终局卖单成交同时保留 `attention` 态、不自动平空）；
    4. `>2` 块深重组时在 `checkProvisionalOrderReorg` 中用同一 `{ blockHash, requireCanonical: true }` 锁块配对读取规范链连续性与 `GPv2Settlement.filledAmount(orderUid)`，区分兄弟块重入（`updateProvisionalOrderBlock` 刷新块高/哈希并保留对冲）与真实否定（买单自动 `reduceOnly` 平清预对冲空单、标 `reorg_reverted`、停机告警且开放 UI `forceCloseShortOnly` 兜底平清；卖单经 `enqueuePositionWork` 将持仓标为 `attention` 并停机告警防裸多；重启恢复 `provisional_hedging` 前先验规范链防盲开裸空；未过期 `reorg_reverted` 买单统一由 `canCancelProvisionalState` 纳入撤单批次防止在剩余 `validTo` 内被重撮合）。
  - **分级改价接力与动态对冲退出**：Vault 买单 35–80 bps 偏移走短 `validTo = 120s` 0-Gas 自然到期接力，`>= 80 bps` 才链上作废；退出卖单接入 CoW `POST /api/v1/quote` 与 `computeNetCarryDailyBps`（仅负 carry `netCarryDailyBps > 0` 付资费失血时平滑下调退出目标）；`computeEffectiveHedgeRatio` 在 `cappedCrAtCap` 区间动态降低负 Gamma 对冲比；CoW 连续 3 次 5xx 仅冻结新买单，不阻退出卖单与残余空单平清。
  - **解除双引擎 L205 粗粒度互锁（`src/apyx/l205-coordinator.ts`、`src/service/apyx.ts`）**：引入 Apyx 共享 `STRCUSDT` 子账本协调器（`cow` + `flash_loop` 合并净空校验 `remoteShort === sum(ownNetShort)`、按 `accountKey` 串行对冲队列 `enqueueHedge`、`busy_inflight` 零容忍 `external_long` 且不清既有 `l205BlockedReason`、降级 fail-closed），同时兼容严格互斥与独立子账户模式。
  - **多市场零 STRC 风险池与 Flashbots MEV-Share 同块 Backrun（`src/apyx/flash-loop-types.ts`、`src/apyx/mev-share.ts`）**：新增 `apyusd-apxusd` 零 STRC 风险池（18 位 `apxUSD` 借出币，`marketId = 0xe23380494e365453f72f736f2d941959ae945773eb67a06cf4f538c7c4201264`、`oracle = 0x770661EE520Ff9F7D8FaCAdC4EFF885739Bd8872`、`LLTV = 86%`）；新建 `src/apyx/mev-share.ts` 订阅 Flashbots MEV-Share SSE 流并发出同块 `N` `mev_sendBundle` Backrun（严守 `maxDiscountPct` 并按纯 `BigInt` 上取整将链上 `minColOut` 抬高至满足 `minDiscountPct` 底线，`canRevert = false` 零 Gas）。

### 11.4 Vault v2 私有仓接口对齐（`hxx344/vault-contracts`）

三份合约均通过 `solc 0.8.30`（`viaIR + runs=200 + cancun + appendCBOR:false`）编译断言：**0 immutable、0 CBOR、0 业务特征词/硬编码地址**，字节码体积均远低于 EIP-170 `24,576 B` 上限：

- **`MorphoLoopVault` v2**（runtime `20,045 B`，`runtimeCodeHash = 0x821f24d89fd384f4de659915faf3787ca73fdd0d4d8f42f0bf4f67c4ccbd2be9`）：
  - **11 字段 `GuardConfig`**（Slot 1 零额外槽位打包新增 `uint16 emergencyLtvBps`；当 `emergencyMinSellPrice < minSellPrice` 时强制 `emergencyLtvBps >= maxLtvBps + 200` 且 `emergencyLtvBps * 1e14 < lltv`，彻底封堵正常上限 LTV 计息微超触发贱卖漏洞；选择器 `setGuardConfig = 0x1f118080`、`setMarket = 0xa67f2a50`）；
  - **`getState()`（`0x1865c57d`，`onlyOwnerOrOperator`）升至 23 固定字（736 字节）**，`getPositionState()` 维持 9 固定字（288 字节）；
  - 新增累计本金预算 `remainingEquityBudget`（冷钱包 CAS `setRemainingEquityBudget` + 单调 `addEquityBudget`，`setMarket` 自动清零；`maxEquityPerTx == 0 || remainingEquityBudget == 0` 禁全部开仓含 `equityLoan == 0`）、单笔借债上限 `maxDebtIncreasePerTx`、零风险直还 `operatorRepay`（`0x8cc8624b`，受 `!paused` 与 `maxAssetsIn` 约束、不受 `allowOperatorDeLoop` 限制，零债带 `msg.value > 0` 直接 `revert ZeroAmount()`；注：`_paused == true` 时同时阻断 `operatorRepay` 与 `executeDeLoop`，属合约安全权衡，须由冷钱包介入）；全量减仓/还债/提押支持链上实时仓位截断与 `type(uint256).max`；
  - 红线 #5 条件贿赂：`executeFlashLoop`/`executeDeLoop`/`operatorRepay` 接收 Operator 自带 `msg.value <= maxBribeWei`（默认 `0` 关闭），仅在全部不变量通过后付给 `block.coinbase` 并触发 `BribePaid`，不动金库资产；`receive()`/`fallback()` 仍回滚 `EthNotAccepted()`；`PositionAdjusted` 扩展 `actionType = 5`（`operatorRepay`）。
- **`CowSignerVault` v2**（runtime `8,795 B`，`runtimeCodeHash = 0x9997ce5e67687d5889f048f3bcc4564e974fbe1d07ed942247929f973c72d0fe`）：
  - `GuardConfig`（4 字段）与 `getState()`（17 固定字 = 544 字节）保持 v1 兼容；`setGuardConfig` 任意变动自动 `_bumpOrderEpoch()`；构造强验 `settlement.domainSeparator()`；`setPairConfig` 严格 CEI；`revokeRelayerApprovals` 跳过零额度代币；`isValidSignature` 对任意畸形 ABI 载荷恒返 `0xffffffff` 不 revert；
  - 升级 ERC-1271 证书为 **608 字节**（EIP-712 `VaultOrderApproval(bytes32 orderDigest,uint256 epoch,uint32 validFrom)`，`validFrom > 0` 封堵远期超长窗口预签，公开仓保留 v1 576B 解码兼容历史孤儿单）。
- **无状态通用 `PoolSwapAdapter`**（runtime `3,735 B`，`runtimeCodeHash = 0x2c73be4fe03d8e9aa7a009e82ceb34898e861f503b1a67857ce79b865973976d`，0 `SLOAD`/0 `SSTORE`）：
  - 零存储、零留权、零手续费、无 `recipient` 参数（最终输出与多跳未消耗入口/中间代币均硬锁退回 `msg.sender`），每跳精确授权并归零断言 `ResidualAllowance`，支持原子多跳 `swap`（`0xca644cbb`）与并行拆单 `swapSplit`（`0x096deee6`），覆盖 Curve `exchange(int128/uint256)` 与 ERC-4626 `deposit`/`redeem`。

### 11.5 明确不做与审查记录

- **明确不做**：
  - 不提前释放 CoW 买单槽位（2 确认预对冲态全程计占预算直至主网 `finalized`）；
  - 不把金库或热钱包闲置 USDC 自动停泊至 MetaMorpho 或其他外部生息协议；
  - 不在公开仓存放任何私有合约源码、字节码、部署脚本或业务特征串；
  - 本批尚未在真实以太坊主网资金、真实 CoW/ParaSwap/Pendle/Curve Router NG/Builder/MEV-Share 或真实 Binance 实盘账户发单。
- **审查与验证记录**：四路独立 R3 审查、跨仓 `@ethereumjs/vm` 真实合约字节对拍与双视口浏览器验收详见 [2026-12-07-apyx-phase0-2-security-perf-v2.md](reviews/2026-12-07-apyx-phase0-2-security-perf-v2.md)；`v0.206.0` 双路独立 R3 审查整改记录见 [2026-12-08-apyx-v0206-r3-remediation.md](reviews/2026-12-08-apyx-v0206-r3-remediation.md)。

## 12 全栈跨仓安全审计整改（v0.209.2，R3，回滚版本 v0.209.1）

### 12.1 范围、定级与双仓兼容性

- **风险定级**：**R3（高风险）** — 对公开仓 Apyx 全栈（CoW 引擎、Flash-Loop 引擎、行情/告警/存储/HTTP/服务接线、前端冷钱包面板与离线应急恢复）与私有合约仓 `hxx344/vault-contracts`（`033ee96`，3 份合约 45 选择器 ABI 对拍与 `@ethereumjs/vm` 验证）做全量安全审计后，修复全部确认的 5 条 P0、22 条 P1 与 27 条 P2 缺陷。
- **双仓兼容性与回滚**：
  - 私有合约仓**零字节码改动**：三份已部署 Vault v2 合约 `runtimeCodeHash` 100% 保持不变；仅在 `hxx344/vault-contracts` 同步更新 `docs/morpho-loop-integration.md`，明确记录 Morpho 单例内 `flashLoan` + `borrow` 须满足 2 倍余额上限、`executeDeLoop`/`ownerDeLoop` 的 `withdrawCollateral` 须与路由编码输入精确一致（仅 `repayShares` 与 `ownerWithdrawCollateral` 支持 `type(uint256).max`）以及 `getPositionState()` 不含上次计息后未结利息。
  - 公开仓软件回滚基线为 **`v0.209.1`**（`532d2c52`，`sudo bash install.sh --version v0.209.1`）；两套执行 SQLite 均**不升 schema 版本**（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`），无损回退 `v0.205.0` 的 `scripts/apyx-rollback-config.ts` 已同步加固 `writeJsonAtomic0600` 异常路径的 fd 关闭与临时文件清理。

### 12.2 核心整改摘要

- **CoW 执行、钱包、对冲与终局（`src/apyx/{exec-engine,exec-store,wallet,hedger,cow-finality,l205-coordinator}.ts`）**：
  - **紧急撤单与双轨 RBF 终局加固**：紧急全撤排除过期滚仓尾单、禁止空批次发单并把未过期 `reorg_reverted` 纳入撤单；`inspectPendingVaultTxsForEmergencyBypass` 按 nonce 分组并记录 `hasAnyTipReceipt`/`hasCandidateReceipt`/`hasError`，同 nonce 组恰好 1 笔 `>=2` 确认且 `latestNonce > nonce` 时才放行；`executeVaultOperatorTx` 与 `wallet.ts:estimateEip1559Plan` 严禁向已消费或有候选回执的死 nonce 发起 RBF（`overrideNonce < chainNonce` 抛 `409 nonce_too_low`），同时在多 nonce 场景且全部低 nonce 组已通过 bypass 时放开对最高卡顿 nonce 的高 Gas RBF；`reconcilePendingVaultTxs` 两阶段收敛在第二阶段命中仍在 `pending` 的己方伴生 RBF 时暂缓结清，不误报 `apyx-fault`、保留覆盖单的 `cancelRequestedAt`。
  - **对冲记账精度、窗口锚定与原子冲销**：`saveHedgeAndAccruePosition` 将 `dec` 下限锁定为 `>= 4` 并按半 ULP 容差拦截去尾零整数价放宽至 `$1.00` 的漏洞；`archiveFinalizedProvisionalNegation` 与 `listProvisionalReorgRecoveryOrders` 实现单事务归档冲销与重启崩溃恢复；`computeOrderWindowSec` 在有链上估算时间时锚定 `estBlockSec` 不推高 `validFrom`，窗口无效对买单跳过、对卖单抛 `409 order_window_invalid`；新增 `resetSupplyBaseline(overrideSupply?)`、`resetFailoverHeadState` 与 `coordinator.hasPendingActivation()`。
- **循环贷引擎、数学约束、路由与终局（`src/apyx/{flash-loop-engine,flash-loop-store,flash-loop-wallet,flash-loop-math,flash-loop-types,flash-loop-router,flash-loop-watcher,mev-share}.ts`）**：
  - **跨仓 Morpho 2× 单例余额约束与精算修正**：`flash-loop-math.ts` 与 `flash-loop-engine.ts` 在开仓 Net EV/规模求解中计入 Morpho 单例 `loanToken` 同笔 `flashLoan` + `borrow` 2 倍可用余额上限（避免 `apyusd-apxusd` 池链上回滚），并考虑未结利息与 `withdrawCollateral` 精确量匹配；HTTP 入参补齐 `uint256` 上界校验；同步支持 `ApyxFlashLoopEngine.resetSupplyBaseline(overrideSupply?)`。
  - **良性重组终局闭环、高 nonce 冲突与后置 Gas 门禁**：`runReconcileTipConfirmedFinality` 在 `tip_confirmed` 交易经良性重组换块后直达 `finalized` 时先拉取规范完整回执并执行 `syncBenignReorgReceipt`（拉取失败留 `tip_confirmed` 不删快照）；`syncBenignReorgReceipt` 以 `appliedSwapUsdcRaw`/`appliedRepaidUsdcRaw` 增量修正闭仓 PnL，并通过 `listConfirmedTxsAfterNonce` 按 `(mode, wallet, operator)` 检出含 `tip_confirmed` 与 `finalized` 在内的更高 nonce 冲突；`handleReorgedTx` 区分 `isSelfCancel` 及己方未回滚同 nonce `emergency_pause` RBF 替换；`planFlashLoopOperatorTx`/`planFlashLoopSelfCancelTx` 在全部上限裁剪后强校验 RBF 最低费率（超限抛 `409 gas_too_high`，不耗配额不写幽灵行）。
- **行情、告警、存储、HTTP 与运维脚本（`src/apyx/{feed,alerts,store,backfill,morpho,abi,rpc,strc,http}.ts`、`src/eth/http-pool.ts`、`src/service/{apyx,aster-wick,main}.ts`、`scripts/{apyx-rollback-config,dev-apyx}.ts`）**：
  - 收口基线重置同步（`POST /api/apyx/exec/reset-supply-baseline` 同步刷新 CoW 与 Flash-Loop 两引擎并返回 `flashLoop` 状态）、多源/回填预算/告警/SQLite 瞬态恢复、HTTP 连接池与路由边界、以及 `scripts/apyx-rollback-config.ts` `writeJsonAtomic0600` 异常清理。
- **前端冷钱包与纯本机应急恢复隔离（`web/src/{apyx-vault-binding,apyx-vault-intent,ApyxVaultOwnerPanel,apyx-flash-loop-binding,apyx-flash-loop-intent,apyx-flash-loop-form,ApyxLoopVaultPanel,ApyxWalletTab,ApyxTradeTab,ApyxFlashLoopTab,apyx-exec-form,eth-browser-wallet}.*`）**：
  - 将 `forceOfflineConsole` 上提至 `ApyxFlashLoopTab` 跨 `binding` key 保持应急恢复态；提供常驻「切换至/退出纯本机应急恢复模式」入口与 `4xx`/`*IntentMismatchError`/`TimeoutError` 降级引导；离线/冲突态彻底清空不可信后端 `vault`/`onchain`/`lastBlockNumber`/`latestQuote`/`morpho` 与已填入的 `deadlineBlock`，且已通过独立节点核实 `onchainOperator` 时彻底屏蔽后端 `operatorAddress`；`acceptOwnership` 支持纯独立节点路径并对 `indepPendingOwner` 在全部写/回执/切钱包/刷新快照边界实施 L089 失效同步；`noteConfirmedBlock` 重置 `loading` 并作废旧块快照；`verifyRouterAmountAndMinOut` 无条件拒绝 `minOut <= 0n`。
- **审查与验证记录**：三轮上下文隔离独立双轨 R3 审查与验证明细见 [2026-12-08-apyx-full-audit-remediation.md](reviews/2026-12-08-apyx-full-audit-remediation.md)。

## 13 KyberSwap DSLO 并行接针通道与 apyUSD/USDC 双标的扩展（v0.213.0，R3，回滚版本 v0.212.1）

### 13.1 背景、范围与定级

- **风险定级**：**R3（高风险）** — 涉及私有金库合约升级（`CowSignerVault` v3 双协议 ERC-1271 验签、多 Spender 授权与链上硬撤单）、共享 `maxTotalUsdc` 执行状态机、SQLite 持久化表结构、`STRCUSDT` 并发对冲与 L205 子账本协调，以及前端冷钱包 Owner/Wallet/Trade/History 页面。
- **用户可见行为**：
  1. **保留 CoW Swap 执行引擎，并行新增 KyberSwap DSLO 限价单通道**：接入以太坊主网 `DSLOProtocol`（`0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c`），不替换 CoW、不接 1inch；实测 0.10% Maker 费（`feePercent = 100 / 100_000`，以 `makerAsset` 付至 `0x1111115af63bfbcc151e5753e2ea1a29c79d2f01`）按纯 `BigInt` 含费口径校验（L208）。
  2. **同步覆盖 `apxUSD/USDC` 与 `apyUSD/USDC`**：金库 v3 原生支持主标的（`baseToken`，如 `apxUSD`）与可选副标的（`secondaryBaseToken`，如 `apyUSD`）两套独立静态价格上下界及卖出开关；公开仓执行引擎以 `apyFullNavUsd = effectiveAnchorCr * apyVaultRate` 计算 `apyUSD/USDC` 买卖挂单限价，并按 `filledApyRaw * apyVaultRate * anchorCr * hedgeRatio / strcPrice` 换算 Binance `STRCUSDT` 对冲量。
  3. **单金库共享资金池与防超买**：同一金库内 CoW + Kyber（含 `apxUSD` 与 `apyUSD`）共用 `maxTotalUsdc` 上限，硬约束 `CoW 活跃买单 + Kyber 活跃买单 + 未终局/预对冲买单 + 现有持仓 <= 1.0x maxTotalUsdc`。部分成交采用 **Chunk-per-Fill + Dust Accumulator**：单笔成交满足 Binance `minQty` 与 `1.25 * minNotional` 时直接建独立 `apyx_positions` 持仓行并走共享 `ApyxStrcHedger`/`ApyxL205Coordinator` 对冲；碎单并入 `apyx_kyber_dust_buffer` 累计对冲，同时立刻触发剩余挂单撤单防连续碎单扫单。
  4. **短 TTL 零 Gas 轮转 + 紧急链上硬撤单**：常规价格微调使用短过期窗口（`120–180s`）自然到期接力（零 Gas）；STRC 急跌 / 价格向下漂移 `>= 80 bps` / 紧急停机 / 碎单保护触发 L084 高 Gas 链上硬撤单（`cancelProtocolOrders` 或 O(1) `advanceProtocolNonce` 推进 `DSLO.nonce`，均允许在 `_paused == true` 时调用，封堵 `DSLOProtocol` 首笔成交后缓存 `isValidSignature` 导致 `pause()`/`bumpOrderEpoch()` 无法拦截续笔成交的协议特性）。Vault v3 ERC-1271 明确不开放链下 `CancelOrder` 签名。
  5. **2 确认快轨预对冲与 EIP-2935 终局核验**：Kyber 通道同步启用 2 确认 `provisional_hedging` 预对冲（含深重组 `reduceOnly` 自动回滚），终局阶段经 EIP-2935 祖先证明复核规范块内本单的 `OrderFilled` 日志并逐笔计算 maker 费用，并核对 `finalized` 块上 `DSLO.remainingRaw(orderHash)` 守恒（不一致即 fail-closed 停机告警）。
  6. **风控与告警默认阈值按主网实证放宽**：CoW 与 Flash-Loop 的 `crDropStepPct` 默认值调整为 `5.0%`（原 `1.5%`/`3.0%`），`minCappedCr` 默认值调整为 `0.80`（原 `0.85`/`0.88`）；行情告警 `curveUsdcShareMinPct` 默认值调整为 `8.5%`（原 `15%`）。

### 13.2 影响面与待改文件清单

- **私有合约仓（`hxx344/vault-contracts`，与公开仓零源码/零字节码隔离）**：
  - `contracts/CowSignerVault.sol`（升级为 v3：支持 CoW + Kyber DSLO 双协议 ERC-1271、主/副双标的独立价格守卫、`approveSpender`/`revokeAllSpenderApprovals`、`cancelProtocolOrders`/`advanceProtocolNonce`、`getState()` 扩展定长视图，仍保持 0 硬编码地址、0 immutable、0 CBOR、`<= 24,576 B`）
  - `contracts/test/VaultMocks.sol`（新增 `MockDSLOProtocol` 模拟首笔 ERC-1271 缓存、部分成交、nonce 谓词、费率扣除与批量撤单）
  - `scripts/deploy-tool.ts`、`test/cow-signer-vault.test.ts`、`docs/`
- **公开仓后端（`d:\trading-platform/src/apyx/` 与 `scripts/`）**：
  - 新增：`src/apyx/kyber-eip712.ts`、`src/apyx/kyber-client.ts`、`src/apyx/kyber-finality.ts`、`src/apyx/kyber-engine.ts`
  - 修改：`src/apyx/contracts.ts`、`src/apyx/vault-codec.ts`、`src/apyx/wallet.ts`、`src/apyx/exec-types.ts`、`src/apyx/exec-store.ts`、`src/apyx/exec-engine.ts`、`src/apyx/cow-client.ts`、`src/apyx/hedger.ts`、`src/apyx/http.ts`、`src/apyx/alerts.ts`、`src/apyx/flash-loop-types.ts`、`scripts/apyx-rollback-config.ts`、`scripts/dev-apyx.ts`
- **公开仓前端（`d:\trading-platform/web/src/`）**：
  - `apyx-vault-binding.ts`、`apyx-vault-intent.ts`、`apyx-vault-shared.tsx`、`ApyxVaultOwnerPanel.tsx`、`apyx-exec-form.ts`、`ApyxPage.tsx`、`ApyxWalletTab.tsx`、`ApyxTradeTab.tsx`、`ApyxHistoryTab.tsx`（兼容 v2 仅 CoW 与 v3 双协议双标的）
- **测试（`d:\trading-platform/test/`）**：
  - 新增 `test/apyx-kyber-eip712.test.ts`、`test/apyx-kyber-finality.test.ts`、`test/apyx-kyber-engine.test.ts`；适配 `test/apyx-exec.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-engine.test.ts`、`test/apyx-wallet-finality.test.ts`

### 13.3 失败边界、兼容性与回滚方案

- **向后兼容（v2 金库与历史数据）**：
  - 公开仓同时兼容已部署的 v2 金库（`getState()` 17 字 / 544 B，仅跑 CoW `apxUSD/USDC`）与新部署的 v3 金库（扩展定长视图，自动识别是否配置 `dsloProtocol` 与 `secondaryBaseToken`）；v2 金库下启用 Kyber 或 `apyUSD` 会明确 fail-closed 拦截并提示升级金库。
  - `apyx-exec.sqlite` **维持 `APYX_EXEC_SCHEMA_VERSION = 2` 不升版本**：新表（`apyx_kyber_orders`、`apyx_kyber_fill_events`、`apyx_kyber_dust_buffer`）与可空增量列（`apyx_positions`、`apyx_vault_txs`）幂等追加，旧版代码可无损读取既有 CoW 持仓与订单。
  - 配置项默认 `kyberEnabled = false`、`apyUsdEnabled = false`，升级后不经人工开启不会改变既有实盘行为。
- **失败边界与兜底**：
  - Kyber API 连续错误仅冻结 Kyber 新买单，不影响 CoW 通道、退出卖单与残余空单平清；
  - 本机 Windows 直连 `limit-order.kyberswap.com` 存在网络超时，客户端保持可注入 `fetchImpl` 与全链路本地 mock 验收，真实 API 连通性以生产 Linux 服务器实测为准。
- **回滚方案**：
  - 软件回滚基线为 **`v0.212.1`**（`99f68f20`，`sudo bash install.sh --version v0.212.1`）；降级前可运行 `node scripts/apyx-rollback-config.ts` 清理新增的 Kyber/`apyUSD` 配置键与游标元数据；
  - 链上若发现异常，冷钱包或 Operator 可直接调用 `emergencyPause()` + `advanceProtocolNonce()`（或冷钱包 `revokeAllSpenderApprovals()`）零延迟切断 CoW 与 Kyber 全部剩余成交。

### 13.4 明确不做与待实测项

- **明确不做**：不接入 1inch；不替换或削弱现有 CoW 通道；不在 Vault v3 ERC-1271 开放 Kyber 链下 `CancelOrder` 签名；不在公开仓写入任何 Solidity 源码、字节码或私有合约特征串。
- **待生产实测**：真实以太坊主网 Vault v3 部署、真实 KyberSwap DSLO API（`/write/api/v1/orders/sign-message`、`/write/api/v1/orders`、`/read-ks/api/v1/orders`）在生产 Linux 服务器上的连通性与实盘挂单成交。
- **R3 审查记录**：[2026-12-08-apyx-kyber-dslo.md](reviews/2026-12-08-apyx-kyber-dslo.md)（私仓 `5df714c` + 主仓变基合入提交 `2acf1893`，由原审查基线 `5e056f20` / `2a483738` 变基至 `v0.212.1`；两轮独立只读 R3 审查通过，P0/P1/P2 清零）。


## 14 页面一键部署金库与接入指南（R3，回滚版本 v0.217.0）

### 14.1 背景与结论

- 自 `v0.199.0`（§8.12、§9.5）起公开仓不再携带任何金库字节码，部署只能在私有合约仓 `hxx344/vault-contracts` 用命令行离线拼 calldata、再自行找工具广播，最后导出 `profile.json` 回到页面绑定，步骤多且易错。
- **两个金库保持独立部署，不合并**：两份合约运行码合计约 36 KB，超出 EIP-170 单合约 24,576 B 上限，合并只能走 `delegatecall` / 代理，违背金库禁用委托调用的安全设计；CoW 金库常驻协议授权、循环贷金库持有 Morpho 杠杆仓位，合并后任一路径缺陷或 Operator 泄露会同时波及两池资金；两引擎各自发链上交易，共用 Operator 会争抢 nonce（L207、L213、L222），平台已强制两者使用不同 Operator（`flash-loop-wallet.ts` `wallet_shared`）。
- 本节只合并**部署代码与指南**：同一个浏览器部署模块服务「热钱包与授权」页签（`CowSignerVault`）和「循环贷」页签的绑定区（`MorphoLoopVault`）。

### 14.2 用户可见行为

1. 两处「绑定金库」卡片新增可折叠的「一键部署新金库」面板与「部署与绑定指南」：
   - **选择编译产物**：用户在页面选择私有仓 `artifacts/<合约>.json`。文件只在浏览器内存解析，不上传服务器、不写本地存储、不进公开仓。
   - **产物校验（fail-closed）**：`name` 与当前页签一致；`creation`、`runtime` 为合法十六进制；`immutables` 为空；`keccak256(runtime) === runtimeCodeHash`；`creation` 内含完整 `runtime`（无 immutable 时运行码逐字节嵌在创建码里）；构造函数参数类型与平台期望一致（CoW v3 为 14 参、循环贷为 6 参，含内层元组类型）；文件上限 512 KB。
   - **连接冷钱包**：Owner 默认取当前连接的冷钱包地址，可改为 Safe 等其他地址；Operator 填地址，或在下方绑定表单已填 Operator 私钥时自动推导；Owner 与 Operator 不得相同，Operator 不得为零地址，冷钱包不得等于 Operator。另外，本机两个模块绑定记录里的 Operator 与服务端状态里的 Operator 一律不得作发送方或 Owner；Operator 不得与另一个模块已绑定的 Operator 相同（L207）。
   - **参数**：
     - CoW 金库：报价币 USDC、主标的 apxUSD、协议地址（CoW Settlement、Relayer、域分隔符）全部取平台常量，不可编辑；「启用 Kyber DSLO 通道」与「启用 apyUSD 副标的」默认开启（平台 v3 核验要求的取值）；EIP-712 `domainName` 与 `domainVersion` 可编辑，默认 `Vault` 与 `1`；静态护栏复用 `validateVaultGuardDraft` 的 v3 规则，默认值同 `DEFAULT_VAULT_V3_GUARD_DRAFT`。
     - 循环贷金库：Morpho 市场从平台白名单 `FLASH_LOOP_MARKETS` 二选一（apyUSD/USDC 或 apyUSD/apxUSD）；初始路由默认勾选 ParaSwap V6.2 与 Pendle V4，CurveRouterNg 可选；11 项护栏复用 `validateFlashLoopGuardDraft`，默认值同 `DEFAULT_FLASH_LOOP_GUARD_DRAFT`。
     - 此外沿用私有仓 `deploy-tool.ts` 的地址互斥规则：协议地址、代币、Owner 与 Operator 互不重合。
   - **发送创建交易**：用产物 ABI `encodeDeploy` 拼参数后，经浏览器钱包发 `eth_sendTransaction`，交易不带 `to` 字段、`value = 0`。发送前实时重读 `eth_chainId === 0x1` 与当前账号；冷钱包付 Gas。服务端全程不参与，也不接触冷钱包。
   - **在途记录与恢复**：发送前先读 `eth_getTransactionCount(from, 'pending')` 得到 nonce，预测地址 `getCreateAddress(from, nonce)`。本地校验全部通过、调用 `eth_sendTransaction` **之前**先把意图记录 `{kind, txHash: null, from, nonce, predictedAddress, expectedCodeHash, 公开部署参数}` 存入 `localStorage`（不含私钥）。拿到哈希后补全 `txHash`，再按链上交易的 nonce 修正预测地址。钱包明确拒签（4001）时只删除本标签页写入的那条记录；其余异常（超时、断连、刷新）一律保留记录，提示「结果未知，勿重复部署」（L092）。记录存在期间不能再次部署（含另一标签页；写入后读回比对可缩小两个标签页同时点击的窗口，但 localStorage 无原子操作，不能完全排除），记录只由用户手动清除，不按时间静默删除。刷新页面、钱包加速替换交易或只有意图记录时，都按预测地址查 `eth_getCode` 找回结果。
   - **上链核验**（`probeVaultDeploy`，纯判定、可测）：回执 `status = 1` 时，`contractAddress` 须等于预测地址；不等时用 `eth_getTransactionByHash` 读回链上 nonce 重算，仍不等才判地址不一致。再经钱包节点读 `eth_getCode`，核对 `keccak256(code) === runtimeCodeHash`。任一不符都不填表，并给出明确提示。无回执时先用 `eth_getTransactionByHash` 的链上 nonce 修正预测地址。回执已成功时，代码为空只当节点滞后、继续等待。无回执、预测地址无代码且 `eth_getTransactionCount(from, 'latest')` 已越过记录的 nonce，隔一轮复读仍如此：nonce 经链上交易核实过的，判「这笔部署没有上链」；只有预估 nonce 的（含意图记录），提示「无法确认，请到 Etherscan 核对」。两种都不自动清除记录。任何读取失败都只当「仍在等待」，不当成「没有」（L093）。
   - **完成**：自动把金库地址、Owner、代码指纹（CoW 另含域名与版本、循环贷另含 marketId）填入下方原有绑定表单，并提供 `profile.json` 下载。该文件与私有仓 `buildCowProfile` / `buildMorphoProfile` 输出同构，可被 `parseVaultProfileJson` / `parseFlashLoopProfileJson` 解析。用户随后填 Operator 私钥，点原有「核验链上状态并绑定金库」完成绑定，服务端照旧做全部链上核验。
2. **指南**写成同一份内容：一个冷钱包当 Owner，两把独立的 Operator 热钱包；先部署 CoW 金库再部署循环贷金库（顺序无关）；各自绑定；绑定后在 Owner 操作台授权或入金；最后为 Operator 准备 Gas。

### 14.3 影响面与待改文件

- **新增**：
  - `web/src/apyx-vault-deploy.ts`：纯逻辑，不含 DOM，负责产物校验、参数校验与编码、预测地址、在途记录、`profile` 构造、上链核验。
  - `web/src/ApyxVaultDeployPanel.tsx`：两处共用的部署面板与指南组件，经 `React.lazy` 动态加载，不进首屏包。
  - `test/apyx-vault-deploy.test.ts`：用合成的假产物测试，不含任何真实合约字节码。
- **修改**：
  - `web/src/eth-browser-wallet.ts`：新增 `sendBrowserDeployTx`（不带 `to`），复用链号、账号与冷热分权校验。
  - `web/src/ApyxWalletTab.tsx`：在「绑定金库」卡片的态 A 插入部署面板与指南，并替换原先「先在私有合约仓离线部署」的提示文字。
  - `web/src/ApyxLoopVaultPanel.tsx`（`FlashLoopBindSection`）：插入部署面板与指南。
  - `docs/apyx.md`：本节。
- **不改**：服务端、HTTP 接口、SQLite、钱包文件格式、绑定校验逻辑、私有合约仓。

### 14.4 失败边界与回滚

- 产物被篡改或版本不符时，在发送前拒绝。即使绕过前端，上链后的代码指纹核对与服务端绑定核验（`protocolMatches`、`pairMatches`、`kyberProtocolMatches`、`secondaryBaseMatches`、市场参数）仍会拒绝绑定。部署失败最坏只损失一笔冷钱包 Gas，不影响已绑定的金库与引擎。
- 钱包拒签：删除意图记录，可直接重试。断网、超时、刷新：在途或意图记录保留，部署按钮锁定，页面重开后点「核对部署结果」，确认未发生后才可手动清除。交易被加速替换时按预测地址找回；被取消（同 nonce 被其他交易占用）时给出「部署没有发生」终态。
- 公开仓零字节码边界不变：页面与发布包不嵌入任何创建码或运行码，产物由用户在本机选取，只在内存中使用。
- 回滚：前端改动加一条服务端阻断项提示文字（`flash-loop-engine.ts`），没有任何数据或格式迁移，直接 `sudo bash install.sh --version v0.217.0` 即可。已部署的金库照常可用 `profile.json` 或手填方式绑定。浏览器里残留的 `tp:apyx:vault-deploy:v1:*` 记录旧版不读取，无害。
- 审查记录：[docs/reviews/2026-12-08-apyx-vault-deploy.md](reviews/2026-12-08-apyx-vault-deploy.md)。

### 14.5 明确不做

- 不在一个面板里连续部署两个金库：绑定都在各自页签完成，分开更不容易混用 Operator。
- 不部署 `PoolSwapAdapter`：循环贷绑定时它是可选项，仍按原方式在 `profile.json` 中补填。
- 不经服务端或服务器热钱包代发：部署交易只由冷钱包签名。

### 14.6 一键部署极简化、自动生成热钱包与部署后自动绑定（R3，回滚版本 v0.219.6）

- **用户可见行为**：
  1. 两处未配置金库卡片（「热钱包与授权」态 A 与「apyUSD 循环贷」绑定区）改为顶部模式切换：默认直接展示**「一键部署新金库」**，次页签为**「绑定已有金库」**（完整保留原有 `profile.json` 导入、手工表单与纯本机应急恢复入口）。若本机存在未决的在途部署记录，默认停留在「一键部署新金库」并展示核对恢复栏。
  2. 一键部署面板收敛为默认展开的 **3 步极简流程**：
     - **第 1 步（选编译产物）**：选择本机 `CowSignerVault.json` 或 `MorphoLoopVault.json`（只在浏览器内存解析，公开仓仍零字节码）。
     - **第 2 步（冷钱包与自动热钱包）**：连接冷钱包（Owner 默认取冷钱包地址）；页面自动在浏览器内存通过 `crypto.getRandomValues` 生成专用 Operator 热钱包（自动避开冷钱包、已知另一模块 Operator 与平台合约常量），直接展示地址并提供「换一把」、可选查看/复制私钥备份与「改用已有私钥」入口。自动生成的私钥绝不写入 `localStorage` / `sessionStorage` / `PendingVaultDeploy` / `profile.json`。
     - **第 3 步（核对摘要并部署绑定）**：主视图只展示默认摘要（循环贷保留 Morpho 市场二选一），自定义 Owner（如 Safe）、仅填外部 Operator 地址、EIP-712 域、Kyber/apyUSD 开关、初始路由、全部风控护栏与可选自定义 RPC 收进默认折叠的「高级参数」。
  3. **部署核验通过后自动绑定**：链上 `probeVaultDeploy` 核验合约地址与 `expectedCodeHash` 通过后，若当前标签页内存热私钥推导出的地址与已部署 Operator 一致，父页面自动调用既有 `/wallet/setup` 完成绑定与本机身份锁定；遇服务端 RPC 刚出块尚未同步（`vault_code_missing` / `rpc_unavailable` / `rpc_incomplete`）自动有界退避重试（最多 3 次，间隔 2.5s / 4s / 6s）。重试后仍失败时保留内存私钥、已填字段与「重试绑定」按钮；若期间刷新页面导致内存私钥丢失，严禁用新生成的私钥自动绑定，改填公开字段并提示补填原私钥或下载 `profile.json`。自动绑定成功进入就绪态后，顶部成功提示仍保留一次性「下载 `profile.json`」按钮。
- **影响面与待改文件**：
  - `web/src/apyx-vault-deploy.ts`：新增无 DOM 纯逻辑 `generateUniqueOperatorKey`、`operatorAddressFromPrivateKey`、`isTransientBindRpcError`、`runWithTransientBindRetry`、`formatDeployedProfileFile`。
  - `web/src/ApyxVaultDeployPanel.tsx`：3 步极简展开视图、自动热钱包展示/换一把/可选备份/改用已有私钥、折叠「高级参数」、待核对记录与内存私钥匹配提示、绑定重试展示（保持零 `api`/`fetch` 与零私钥持久化边界）。
  - `web/src/ApyxPage.tsx`、`web/src/ApyxWalletTab.tsx`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`：模式切换、双模块互相透传 `otherModuleOperators`（含另一模块金库地址）、`ApyxPage` 托管的纯浏览器内存部署会话（不含服务端数据，401 会话失效触发子面板卸载时渲染独立纯本地备份卡保留私钥备份、`profile.json` 下载与重连入口，绝不因卸树失钥）、部署后有界重试自动绑定（CoW 绑定后即时 `onCommit`）与就绪态 `profile.json` 下载入口。
  - `web/src/styles.css`：如有需要仅增补 `.aster-desk .apyx-*` 局部样式（零内联样式）。
  - `test/apyx-vault-deploy.test.ts`、`web/browser/apyx-vault-deploy.test.mjs`：补充自动热钱包冲突避让、瞬态 RPC 重试判定、profile 构造、私钥不落盘静态门禁与无头 Chrome 双端验收测试。
  - **不改**：后端接口、引擎校验、SQLite、钱包磁盘格式与私有合约仓。
- **失败边界与回滚**：
  - 自动生成热钱包撞址（含切换冷钱包撞址）在生成与发送前双重拦截，后端 `wallet_shared` 仍为最终兜底。
  - 自动绑定仅对后端明确返回未落盘错误码（`vault_code_missing` / `rpc_unavailable` / `rpc_incomplete`）做有限重试；对裸 `502`、`401`、`400`、`operator_mismatch`、`wallet_shared`、`vault_code_mismatch` 与客户端超时绝不盲目重试。遇到 `401` 会话失效时立即切入失败态释放「备份私钥」「下载 `profile.json`」与「重试绑定」，避免刷新页面丢失内存私钥。
  - 页面刷新导致内存私钥丢失时，不丢失在途部署记录；上链后用户可凭备份私钥绑定，或先下载 `profile.json` 并由冷钱包在 Owner 操作台更换 Operator。
  - 回滚：纯前端改动，无配置或数据迁移，回退到 `v0.219.6`（`sudo bash install.sh --version v0.219.6`）即可。
- **本次不做**：不把自动生成的 Operator 私钥写入浏览器持久存储；不在服务端生成私钥；不合并两个金库。
- **R3 独立审查记录**：[2026-12-08-apyx-deploy-hot-wallet.md](reviews/2026-12-08-apyx-deploy-hot-wallet.md)（基线 `8d9eb826` + 首轮修复 `1b65a770` + 二轮修复 `cd6ae777`，三轮独立只读 R3 审查通过，P0/P1/P2/P3 清零）。

## 15 安全审计整改与高水位防毒化加固（v0.219.2，R3，回滚版本 v0.219.1）

### 15.1 背景、范围与定级

- **风险定级**：**R3（高风险）** — 基于对 `v0.213.0`（`702b22b6`）及私仓 `hxx344/vault-contracts`（`5df714c`，三份合约 0 漏洞，不改动合约）的全面只读审计报告，一次性修复公开仓后端与页面确认的 7 项安全/可用性缺陷及同类兄弟路径，完成三轮独立只读 R3 审查收口后变基至 `v0.219.1`（`dfe1729a`）。
- **核心改动**：
  1. **CoW 白名单支持 `apyUSD` 与单档签名异常隔离（[P1]）**：`src/apyx/cow-eip712.ts` 白名单放行 `USDC <-> apxUSD` 与 `USDC <-> apyUSD`（维持主网链 ID、receiver 与方向防篡改约束）；`src/apyx/exec-engine.ts` 为 CoW 买单单档签名补齐 `try/catch`、1-based 档位号日志与 60s 限频告警，单档失败不再中断其余档位或后续 Kyber 同步，同时补齐 v3 金库 `apyUSD` 退出卖单端到端覆盖。
  2. **循环贷 WS 链 ID 校验、块高上界、截止块边界与自愈（[P2]）**：`src/apyx/flash-loop-watcher.ts` 建连首帧强制 `eth_chainId` 校验（非 `0x1` 断开并降级 HTTP）、以已校验 HTTP 锚点限制 WS 块高上界，并新增 `resetHighWatermark(newHeight, observedAtMs)` 支持运行态无损自愈；`src/apyx/flash-loop-engine.ts` 在 `setupWallet` / `updateWalletRpc` 强校 `wsRpcUrl` 主网链 ID、先停旧 WS 再清 `lastBlockNumber`/`pendingBlockNumber`/`onchainStatus`，`saveConfig` 变更 `rpcUrls` 同步重置并重启 watcher；`planFlashLoopOperatorTx`（`src/apyx/flash-loop-wallet.ts`）提前执行 `eth_chainId` 与 `deadlineBlock` 上下界校验（防止过期截止块误判 `simulation_reverted` 触发熔断），并在开/平仓遇 `deadline_block_too_far` 时清缓存、联动复位 watcher，且休市/急迫/人工与紧急降杠杆自动按实时 HTTP 块重算重试一次；对在途远截止块交易补充告警并随 `clearBundleNullCounter` 清理。
  3. **多 RPC 高水位防虚高毒化与三层同步自愈（[P3]）**：`src/apyx/contracts.ts`（`MAX_RPC_HEAD_JUMP_BLOCKS = 64`，`vaultHeadIsCurrent` 增加 `maxHeight` 上界）、`src/apyx/wallet.ts` 与 `src/apyx/flash-loop-wallet.ts` 补齐 3+ 节点冷启动 `maybeProbePeerHeads` 后 `postProbeCeiling` 复核、跳变重建 `corroborated`、2 节点共识与单节点双拍自愈回调 `onWatermarkHealed`；`exec-engine.ts`（`vaultReadHistory`、`readBoundVault` 区分 `headBoundsValid` 与 `headCurrent` 保留 `#14 P2-6` 与待机节流）与 `flash-loop-engine.ts`（`syncHealedWatermark` 联动下调 `lastVerifiedHttpBlock`/`vaultSeenHeight`/`lastBlockNumber`/`onchainStatus`/`watcher`；`readLatestBlock`、`readFreshLatestBlockNumber`、`reconcilePendingTxs` 严拒缺失或 `0x0` 区块时间戳且禁止 `eth_blockNumber` 回退续期 `lastVerifiedHttpBlock`）实现节点层、引擎层与运行态 watcher 三层同步防毒化（见 `LESSONS.md` L223）。
  4. **Kyber 硬撤单失败统一回退与通道互斥保护（[P2]）**：`src/apyx/exec-store.ts` 新增显式 `rollbackKyberCancelingOrder`；`src/apyx/kyber-engine.ts` 在预检失败或节点明确 `rejected` 时统一回退 `open`/`partial`（仅 `broadcastOutcome === 'unknown'` 保持 `canceling` 等待回执对账，且 `forceAdvanceNonce` + `unknown` 连带标记同金库兄弟活跃买单），`syncBuyLadder` 覆盖孤儿 `canceling` 与碎单污染 `partial` 自动重试，并在存在在途 `advance_kyber_nonce` / `emergency_pause` 时阻塞新买单；`exec-engine.ts` 的 `reconcilePendingVaultTxs` 在 `reverted`、`ownConfirmed` 替换（含替换 `emergency_pause`）与外部替换全路径补齐 `!hasPendingVaultCancelFor` / `!hasPendingVaultKyberCancelFor` 守卫。
  5. **对冲核查与落库失败即时停机 + 静置 GTX 尽责撤单（[P3]）**：`src/apyx/hedger.ts`（`ApyxStrcHedger`）与 `src/apyx/flash-loop-engine.ts`（兄弟类 `FlashLoopStrcHedger`）将 `reconcileUnknownHedge`、`runLeg`（含 `updatePosition(targetStrcQty/targetHedgeQty)`）、`recoverUnsettledHedges` 及 `escalateAttention` 的 SQLite 写操作拆入独立 `try/catch`，写失败即刻停机并发送数据库写失败告警；静置/非终态 `LIMIT_GTX` 挂单遇写库失败时额外使用独立 3s `AbortController` 尽责撤单，防止盘口孤儿裸挂。
  6. **Morpho Blue `Repay` 日志精准解码（[P3]）**：`src/apyx/flash-loop-engine.ts` 修正 `parseReceiptMorphoRepayEvent`（`onBehalf` 取 `topics[3]`，`assets`/`shares` 按 `data` 前 2 字解码），并统一 3 个 Morpho 事件解析器的 `marketIdLower.toLowerCase()` 归一化。
  7. **金库页面本机绑定地址优先展示与失配告警（[P3]）**：`web/src/ApyxLoopVaultPanel.tsx` 与兄弟页 `web/src/ApyxWalletTab.tsx` 的展示地址与 Etherscan 外链优先使用本机锁定绑定地址，任一本机绑定字段与服务端回报失配时在就绪横幅与地址行显式高亮告警。

### 15.2 兼容性、回滚与审查记录

- **数据库与配置兼容**：未变更 SQLite schema 版本，未新增必填配置项，无私有合约改动。
- **回滚方案**：软件回滚基线为 **`v0.219.1`**（`dfe1729a`，`sudo bash install.sh --version v0.219.1`）。
- **R3 独立审查记录**：[2026-12-08-apyx-audit-fixes.md](reviews/2026-12-08-apyx-audit-fixes.md)（原审查基线 `b71dfce0` + 二轮修复 `80c940e3` + 三轮收口 `cff196bf`，变基至 `v0.219.1` 对应 `69d4b4d4` / `5ac0fdf2` / `6ec5519d`；三轮独立只读 R3 审查通过，P0/P1/P2/P3 清零）。

## 16 平台与私库联合审计（R3，软件回滚版本 v0.219.5）

本轮从平台 `10f05e94` 和私库 `5df714c` 核对资金路径。Kyber 对账需要区分日志读取失败、成交仍待证明、订单自然到期及硬撤已生效。扫描中断后从已核实的高度续读，订单到期使用链上秒时间戳。只有规范链上的完整证据才能改变成交和对冲的终态。

影响范围包括 Kyber 扫描与终局核验、持仓和碎单账本、资金执行器的金库回执处理、Morpho 市场采集及相应用例。核对旧金库时需区分本机记录的撤单请求、金库暂停和协议已确认的失效状态。执行器在回执所属的规范块读取一次协议 nonce，再按钱包和订单判断失效范围。私库适配器按收款人余额增量核对每条路径及整单的兑换下限。编译产物随私库 `v1.0.1` 发布。

扫描游标升级后会补读最早未结订单的有效期。每次分片用一次日志读取取得成交和撤单，费用按协议对每笔成交独立向上取整。终局复核只取本单的成交日志，同一批内同单、同一最终块的证明只做一次。[DSLO 已公开验证的合约源码](https://sourcify.dev/server/v2/contract/1/0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c?fields=sources)

旧库合仓的两种资产数量与其来源明细均须相符。成交暂时离链时保留对冲，允许原交易以新的区块或日志索引回到账本。原区块已被替换、最终块已越过订单有效期且规范成交总量能对上时，再核实回执并处理已消失的成交。范围查询缺失的重入高度可从回执找回。如果同一交易与日志位置在规范链改属另一笔已跟踪订单，系统会保存新旧归属、金额和区块哈希，将两单转入人工核账并保留原对冲。多笔碎单合仓后仅有一笔被回滚时，保留整仓对冲待核。关闭预对冲时，只有规范成交及整仓归属均已核实才发起对冲。

已找到规范撤单、撤前余量却与账本冲突时，会按该单有效期独立补扫，完整补扫后仍不符则停机并保留对冲。撤单前的订单状态记入 SQLite 可空列；旧记录缺少提交证明且零成交时恢复为提交结果未知。节点暂时不能证明结果时保留订单、对冲与已有进度。开发期间同步到 `v0.219.5`，其 Apyx 基线与 `v0.219.2` 一致。软件可回退 `v0.219.5`，回退前暂停新挂单并核对未结订单，旧版重建其整数扫描游标。合约源码更新只适用于后续部署，已部署地址、持仓和授权由冷钱包持有人管理。验证范围为本地源码、离线替身和 CI。

[本轮独立审查和验证记录](reviews/2026-12-08-apyx-vault-ledger-audit.md)

## 17 CoW 与 Morpho 两座金库的开平仓和恢复（R3）

### 共用 Binance 账户的 STRC 对冲

本轮以平台 `v0.223.1`（`d4271f29`）为基线。CoW 与循环贷可以在同一 Binance 账户运行，STRC 下单在该账户内排队。各仓分别记录累计成交、成交均价和费用。一个引擎在已核实账户的快照中看到另一引擎的委托时，交易所单号写入原账本。部分成交、重启或暂时查无时继续按原单号核实。两笔反向成交即使在账户上相抵，也各自需要成交证据。

一边已有确定的现货成交或循环贷仓位，另一边的已知 STRC 委托还在等终态时，平台保留原仓的对冲任务。原单结清后重新核对账户、仓位、剩余应对冲量及下单条件，在可执行时续办。已成交的现货卖出或已证实售出抵押，也会保留该仓的平空任务。

平空使用当前仓位的累计目标，每次下单前核对交易所剩余空仓，扣除其他仓位的已确认份额和本仓在途单仍可能成交的部分。例如 CoW 账面 10、循环贷账面 5、远端实有 12，CoW 尚有 4 个可能成交的平空单时，最多只能新发 3 个。账户中出现无法归属的普通挂单或条件单，且仍需给其他仓位保留数量时，等待原单核清。低于最小下单量的正余额继续归原仓，升级也会重新列出有旧自动结仓记录的实盘差额。

人工仅平空会保留链上仓位与尚在核对的成交。CoW 继续追踪该仓已有的卖单，循环贷保留未还债务与剩余抵押。循环贷存在多个可选仓时需要指定仓位，同一请求重试仍对应首次选定的仓位和数量。

循环贷因 ADL 或外部操作出现账面差额时，人工核实归档需要原 Binance 账户的新鲜现场。该仓须已撤完抵押并还清债务，相关在途交易已核清，账户内 STRC 多头、空头、普通单和条件单均为零。归档会保存账户、差额与操作备注，外部成交价留待核对。同账户仍有空仓时，系统保留两个仓位各自的记录，等待能够区分归属的证据。

如需回退，先停新单，核对在途 STRC 委托和两套账本，备份执行库后再回到本次发布前的正式版 `v0.224.0`。离线验证场景和复核范围见[此次审查记录](reviews/2026-12-09-apyx-shared-strc.md)。

### 金库开平仓与链上结算

基线为平台 `v0.220.0`（`f3ab8e32`）和私库 `v1.0.1`（`4e37ef2`）。两座金库独立持有资产。CoW 的开仓与退出需把签名订单的接收方、UID、链上实际收付和 STRC 对冲归到同一持仓。Morpho 的开仓、减仓和直接还款需按交易本身的权益支出、抵押物与还款份额入账。两条通道在使用同一 Binance 账户时还需核对已有净空归属。

审阅入口为平台 `cow-eip712.ts`、`cow-client.ts`、`cow-finality.ts`、`wallet.ts`、执行器和账本，以及 `flash-loop-{engine,codec,wallet,store,math}.ts`。对照私库 `CowSignerVault` 的签名、作废与两侧限价，以及 `MorphoLoopVault` 的开仓、撤押、还款和事件。以实际存在的差异确定修改文件。私库新产物与金库实现保留在私库，平台兼容旧部署。

失败路径核对下单响应未知、撤单期间成交、暂时缺少回执、重入后实际金额变化、零权益支出和零债务还款。证据不足的操作保留待核和原有保护。回退软件前停用新开仓，核对未结订单、待补撤记录与对冲，并备份执行库。已部署合约继续按其绑定的地址与指纹工作。验收使用两仓离线测试及发布 CI，生产部署和实盘结算由账户管理者执行。

冷钱包轮换 Operator 后，已入账的同一金库持仓仍归原金库。为已停止实盘、交易与对冲已终局的持仓提供原址换钥入口，复核原地址、冷钱包、运行码、市场或签名域和新操作员。签名材料只在已鉴权的管理入口传递，沿用既有私钥文件的原子写入和磁盘吊销规则。换钥过程保留订单、持仓、成交和对冲账本，恢复交易前重新核账。涉及两套钱包入口、管理页面及离线回归。存在在途写入时仍由原恢复流程或冷钱包先完成核对。

在线移除钱包使用页面的管理入口，与绑定、换钥进入同一操作队列。按 L207 从服务器文件系统手工吊销凭据时，先停服务，再删除钱包文件，避免与服务端正在写入的操作交错。

CoW 退出从报价返回到签名前重新核对可用余额、授权、金库 epoch、策略版本、退出目标和当前资金费率。原 UID 在新规范块成交时，按签名卖量、最低收量和最终 `Trade` 的双边数量入账。买入数量改变且已在 Binance 对冲时，保留原空单和实际到账，停开新单，持久记录同账户 CoW 买单的撤单进度；卖出只改变 USDC 收入时按实结清。同一最终回执可在重启后重复核对。

逐单作废按已登记的 UID 分批发送。订单簿查询长期挂起时，平台仍按订单剩余有效期独立唤醒补撤。发送结果未知时核对原交易哈希，规范链证明回滚后才重新认领。账本同时保留其他账户与 Kyber 订单。

Morpho 开仓以实际预算变化计本金，减仓分别记录撤押量与实际售出量，直接还款按实际支付和烧毁的份额分摊。整笔抵押已撤、债务份额仍在的持仓保留到实际还债。路由退回抵押品时，平台保留原 STRC 对冲及核账依据。累计本金预算为零时仍可监控、减仓和偿还债务，下一笔开仓在发单前检查额度。

旧版已归档的持仓也可能留有借款份额。直接还款时，平台核对金库、市场和交易前总份额，把实际支付与销毁份额分到仍欠债的各仓。无法归属的还款会保留规范回执和原账供核对。临时缺少开仓回执时会暂停该仓自动对冲。证据补齐后，抵押量和对冲量都相符且没有未结委托时，才恢复原对冲状态。期间人工平空、抵押量发生变化或已有其他人工待核事项时，保留实际敞口与核对原因。

私库 `v1.0.2` 的 Morpho 金库会明确记录零本金支出、零债务还款及抵押品净售出量。已部署旧金库沿用原地址，平台根据同一笔回执的旧事件和代币流水恢复。CoW 金库沿用原运行码。两座金库的发布产物仅在私库提供。[私库正式版](https://github.com/hxx344/vault-contracts/releases/tag/v1.0.2)

本次发布前的主线正式版为 `v0.222.0`，该版本的 Apyx 与本轮审计基线一致。回退前完成上述待核事项，再通过系统更新或 `install.sh --version v0.222.0` 恢复平台。

[跨仓验证与独立审查记录](reviews/2026-12-08-apyx-cow-morpho-recovery.md)

## 18 历史插针回测参数适配与实时净值护栏推荐（R3）

基于 2026-07-30 至 2026-12-08 以太坊主网（Chainlink 839 轮 Capped CR、Curve `apxUSD/USDC` 与 `apyUSD/apxUSD` 全量成交、Morpho 两池小时流动性与利率）及 Binance `STRCUSDT` 1 分钟 K 线与资金费率回测，在严守全部既有风控门禁（跨边隔离 `minSellPrice > maxBuyPrice`、冷钱包卖单显式授权、LTV/急跌/流动性/高息拦截）的前提下，校准以下默认参数与前端护栏推荐：

- **Morpho 循环贷 `apyUSD/USDC`**：保持 `minDiscountPct = 8.0%`（4% 硬下界不变）、`minMorphoAvailableUsdc = 100,000`、`maxMorphoBorrowApyPct = 30%` 与休市 LTV 钳制不变；默认回归退出线 `targetExitCrRatioPct` 由 `96.5%` 上调至 `97.5%`。
- **Morpho 循环贷 `apyUSD/apxUSD`（零 STRC 池）**：新增按市场区分的策略预设（`FLASH_LOOP_MARKET_DEFAULTS`）与下界（`apyusd-apxusd` 允许 `minDiscountPct` 下探至 `3.0%`，预设 `3.5% / 98.5% / enableBinanceHedge=false`；`apyusd-usdc` 仍严守 `4.0%` 下界）。页面切换市场时仅同步未自定义的默认值，并提供「应用当前市场推荐」一键按钮。
- **链上静态护栏默认值与实时净值推荐**：将 `DEFAULT_FLASH_LOOP_GUARD_CONFIG` / `DEFAULT_FLASH_LOOP_GUARD_DRAFT` 从过时的 `$1.02 / $1.05 / $0.80` 更新为贴合当前主网净值（`vaultRate ≈ 1.4713`、`CR ≈ 0.9112`）的 `$1.26 / $1.28 / $1.00`（`apyusd-apxusd` 对应 `1.43 / 1.44 / 1.15` apxUSD）；将 CoW v3 默认副标的护栏从 `$1.20 / $1.22` 更新为 `$1.26 / $1.28`（仍保持 `allowSellOrders=false`、`allowSecondarySellOrders=false` 冷钱包显式开启）。部署台与 Owner 操作台均新增「按当前净值推荐护栏」/「按当前 CR/净值推荐护栏」，始终满足跨边隔离且不静默覆盖用户已填护栏。
- **影响面与回滚**：不改数据库表结构，不新增配置键，不影响已持久化的 SQLite 配置与已部署合约状态（已部署金库须由冷钱包 Owner 在操作台签署 `setGuardConfig` 生效）。回滚版本为 `v0.223.1`。**回滚前置步骤**：若升级后曾在页面为 `apyusd-apxusd` 保存过 `minDiscountPct < 4`（例如市场推荐 `3.5%`），回退至 `v0.223.1` 前须先把 `minDiscountPct` 调回 `≥ 4%` 并保存（或在离线回滚前同步调整 `apyx-flash-loop.sqlite` 表 `fl_config.config_json` 中的 `minDiscountPct`），否则旧版启动校验（全市场强制 `minDiscountPct >= 4`）会拒绝加载该持久化配置。

[独立 R3 审查记录](reviews/2026-12-09-apyx-spike-params-and-guards.md)

## 19 闪电循环贷动态折价阶梯入场（R3，实施定案）

基于 2026-07-30 至 2026-12-08 真实主网插针深度分布与回测结果，为 Morpho 闪电循环贷新增**可选的动态折价阶梯入场（Discount Ladder Entry）**：折价越深，按档位逐步解锁累计负债上限并递进抬高目标 LTV，在峰值估算 LTV 不升高的前提下提升深针盈利效率。**不修改任何链上合约**，不改 SQLite 表结构（`FLASH_LOOP_SCHEMA_VERSION = 1`），不新增 HTTP 路由与只读令牌例外。

### 19.1 行为与核心不变量

- **配置结构与向后兼容**（`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-store.ts`）：
  - `FlashLoopConfig` 新增 `discountLadderEnabled: boolean`（默认 `false`）与 `discountLadder: FlashLoopDiscountLadderRung[]`（默认 `[]`，最多 5 档）；缺省或关闭时 100% 沿用既有单一 `minDiscountPct` / `targetSafeLtvPct` / `offHoursMaxSafeLtvPct` 行为。
  - 单档结构 `{ minDiscountPct, maxDebtSharePct, targetSafeLtvPct, offHoursMaxSafeLtvPct }`。
  - 一键推荐预设 `FLASH_LOOP_DISCOUNT_LADDER_PRESETS`（仅用户点击填入，不自动覆盖已有配置）：
    - `apyusd-usdc`：`8% → 累计债 50% / LTV 65%（休市 58%）`、`10% → 80% / LTV 70%（休市 63%）`、`12% → 100% / LTV 75%（休市 68%）`。
    - `apyusd-apxusd`：`3.5% → 50% / LTV 65%（休市 65%）`、`5.0% → 80% / LTV 70%（休市 70%）`、`6.5% → 100% / LTV 75%（休市 75%）`。
  - **强校验（前后端 1:1 镜像）**：启用时须 1..5 档；非空即逐档校验 `minDiscountPct ∈ [getFlashLoopMinDiscountMin(marketKey), 40]` 严格递增、最高档 `< maxDiscountPct`、`targetExitCrRatioPct > 100 - rung[0].minDiscountPct`；`maxDebtSharePct ∈ [5, 100]` 严格递增；`targetSafeLtvPct ∈ [10, 78]` 非递减；`offHoursMaxSafeLtvPct ∈ [10, 78]` 非递减且 `<= 本档 targetSafeLtvPct`；启用时强制 `emergencyDeLoopLtvPct >= max(cfg.targetSafeLtvPct, ...rungs.targetSafeLtvPct) + 3`。
- **预算上限锚定链上实时负债（零状态漂移）**：
  - 有效总债硬顶 `baseMaxDebt = vs ? min(cfgMaxDebtRaw, vs.maxTotalDebt) : cfgMaxDebtRaw`，命中档位的累计负债上限为 `rungMaxTotalDebtRaw = (baseMaxDebt * BigInt(Math.round(rung.maxDebtSharePct * 100))) / 10_000n`，实时已用取 `vaultCurrentDebtRaw`（实盘读链上 `ps.debt`，观察模式取 `sumObserveDebt6()`），天然不超过金库 `maxTotalDebt` / `maxEquityPerTx` / `maxDebtIncreasePerTx`。
  - `checkOpenSafetyGates` 前置判定：启用阶梯且 `vaultCurrentDebt >= rungMaxTotalDebtRaw` 时静默拦截 `{ ok: false, code: 'ladder_rung_cap_reached', silent: true }`，避免每块重复请求路由器或污染故障计数。
- **休市降杠杆防开平死循环（双口径不变量）**：
  - 由纯函数 `resolveFlashLoopEntryPolicy(cfg, discountPct, options)` 统一产出：
    1. 开仓休市上限 `offHoursOpenMaxSafeLtvPct` = 命中档位 `matchedRung.offHoursMaxSafeLtvPct`（用于 `checkOpenSafetyGates`、`deriveMarketContext`、`executeOpenLoop`、`quotePreview`）。
    2. 持仓休市降杠杆线 `offHoursHoldMaxSafeLtvPct` = 启用阶梯时取 `max(cfg.offHoursMaxSafeLtvPct, ...rungs.offHoursMaxSafeLtvPct)`（用于 `evaluateActivePositionExits` 与 `runHealthFactorKeeper`），确保任意档位休市开仓恒满足 `openOffHoursCap(r) <= offHoursHoldMaxSafeLtvPct <= emergencyDeLoopLtvPct - 3%`，杜绝开仓后下一块被休市降杠杆误砍。
- **大单滑点降档与金库 `maxLtvBps` 硬钳制**：
  - `executeOpenLoop` 内 `solveOptimalFlashLoopSize` 使用 `activeRung.minDiscountPct`；若高档因大单滑点无解（无论 0ms `solveOptimalFlashLoopSize` 未过还是外部路由实际折价跌出当前档位且 `>= entryMinDiscountPct`）且 `matchedRungIndex > 0`，自动顺延试算低一档（同步回落该档 `maxDebtSharePct`、`targetSafeLtvPct` 与休市开仓 `offHoursOpenMaxSafeLtvPct` 复核；若由外部劣于本地的报价触发降档，锁定后续档位改用外部实际成交价经 `planFlashLoopSizing` 重算），`verifyQuotePostLtvAndDiscount` 严格校验最终所选档位 `minDiscountPct`，杜绝以高档 LTV 吃低档折价。若同档因外部路由滑点大于 `maxSlippageBps` 而导致 `ltvOkAtMinOut` 超限且 `equityPerTradeUsdc` 已顶格，同档按真实报价重算规模并至多再报一次以防误拒；`planFlashLoopSizing` 通过 `slippageMarginBps` 在完成 CR 折算与 `vaultMaxLtvBps` 钳制后再扣减滑点裕度，保证低于高档 LTV 的 `maxLtvBps` 护栏下仍可顺畅成单。
  - 所有 sizing 与 `postCheck` 始终强制 `min(rungTargetLtvBps, vaultMaxLtvBps)`，绝不因策略高于合约护栏触发链上 revert；前端通过 `stateView().anchor.vaultMaxLtvClamped` 在策略区、预演条、实盘启动确认弹窗与 Owner 操作台显式告警引导先保存参数后由 Safe 调整 `maxLtvBps`（未绑定金库时按 `lltvBps - 400 = 8200` 对齐后端，不误报钳制）。
  - `MEV-Share Backrun` 预筛改用 `entryMinDiscountPct - 2`（预瞄区按 Rung 0 规划，链上 `effectiveMinColOut` 仍锁 `>= Rung 0`）；`manualTrigger` 沿用命中档位或未达首档时平滑回退基础配置。
  - 护栏推荐联动（`web/src/apyx-flash-loop-form.ts` `recommendFlashLoopGuardDraft` 扩展可选参数 `strategyConfig`）：当配置最高目标 LTV 超过 68% 时，联动推荐 `maxLtvBps = min(lltvBps - 300, max(6800, round(maxTargetLtvPct * 100) + 100))`（如 75% → `7600 bps`），并在 `emergencyFloorAllowed` 为真时同步推荐 `emergencyLtvBps >= maxLtvBps + 200`（关闭紧急低卖价时仍严守 `emergencyLtvBps = 0` 且 `emergencyMinSellPrice = minSellPrice`）。

### 19.2 受影响文件清单

- **后端**：`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-store.ts`、`src/apyx/flash-loop-engine.ts`
- **前端**：`web/src/apyx-flash-loop-form.ts`、`web/src/apyx-flash-loop-binding.ts`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`、`web/src/styles.css`
- **测试**：`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-engine.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx.test.ts`、`web/browser/apyx-vault-deploy.test.mjs`
- **文档**：`docs/apyx.md`、`docs/frontend.md`、`docs/reviews/2026-12-09-apyx-discount-ladder.md`

### 19.3 失败模式与回滚方案

- **回滚基线**：`v0.225.1`（`a80b6c0d`，Apyx 逻辑与 `v0.224.1` `fcc191bb` 完全一致）。
- **兼容性保护**：不得向 `scripts/apyx-rollback-config.ts` 的 `FLASH_LOOP_V0206_ONLY_KEYS` 追加新键（`test/apyx.test.ts` 精确断言其 10 项剥离集合）；`v0.225.1`（含 `v0.224.1`）的 `parsePersistedFlashLoopConfig` 已开启 `allowUnknown: true`，回滚时会自动忽略 `discountLadderEnabled` 与 `discountLadder` 并回退至基础 `minDiscountPct` / `targetSafeLtvPct` / `offHoursMaxSafeLtvPct`，无需迁移数据库或重部署合约；若曾通过 Safe 调高金库 `maxLtvBps`，按需由冷钱包回调即可。

### 19.4 最小必要验证清单

- 类型与构建：`pnpm check`、`pnpm build:web`。
- 定向单测：`test/apyx-flash-loop-codec.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-engine.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx.test.ts`。
- 浏览器验收（`#/apyx/flash-loop`，1280 与 390 宽度，无 CSP 报错、无横向溢出）：关闭态无回归；开启阶梯 + 一键填入推荐三档 + 增删编辑与合法/非法提示 + 保存回显；金库 `maxLtvBps` 低于阶梯最高 LTV 时钳制告警与 Owner 操作台「按当前净值推荐护栏」联动（含关闭紧急低卖价保护）。
- 独立 R3 审查与推送发布：已完成首轮与二轮增量复审闭环（[独立 R3 审查记录](reviews/2026-12-09-apyx-discount-ladder.md)），P0=0 / P1=0 / P2=0 后变基至最新主线并发布 `v0.226.0`。

## 20 全量审计三项 P1 修复（R3，软件回滚版本 v0.230.0）

本轮对平台 `v0.227.1`（`15687974`）的 Apyx 代码和私库 `v1.0.2`（`f7bc059`）做了全量只读审计。私库合约没有 P0 或 P1，平台有三项 P1，本节记录修复。三项都不改数据库结构、配置键和合约。

### 20.1 开仓后借款利率不得逼近高息退出线

开仓门禁原先只看开仓前的 Morpho 借款利率。本笔闪电贷借款会推高利用率，越过 90% 拐点后利率按 4 倍曲线上升。例如利用率从 88% 推到 92%，开仓前 29% 的利率开仓后约为 47%，超过默认 45% 的高息退出线，下一块即被平仓，冷却后再开，形成循环。

现在开仓后的估算利率须低于 `exitMaxBorrowApyPct × 0.9`：

- `borrowApy` 是按秒复利的 APY，IRM 曲线倍数作用于利率，所以先换算成连续复利利率再缩放，避免线性缩放低估开仓后利率。
- 引擎把这条利率上限按 IRM 曲线反解成交易后利用率上限（`maxPostUtilizationBpsForBorrowApyCap`），与默认 92% 取小，传给开仓路径的 `solveOptimalFlashLoopSize` 与 `planFlashLoopSizing`，求解器自动缩量。页面开仓预览的规模估算保持原样，不计利用率上限。
- 当前利率已达上限时，`checkOpenSafetyGates` 以 `post_open_borrow_apy_exceeded` 拦截新开仓，状态页阻塞项同步提示。
- 签名前按最终闪电贷金额以复利口径再估算一次开仓后利率，超过上限即拒绝。
- 缺少利率或池子总额时不额外收紧；实盘缺少利率仍按原规则拦截开仓。

### 20.2 截止块已过的在途交易不再锁住减险

紧急降杠杆、健康度守护、自动退出和人工减仓原先只要有在途交易就停下。带截止块的交易要等最新块超过截止块 25 块、且 finalized 块越过截止块才判为丢弃，约 13 分钟。私有通道发出的减险交易没被打包时，这段时间内 LTV 越线也不会再发减险交易，且守护进程没有告警。

现在守护进程、人工减仓、直接还款和自动退出改用 `reduceRiskBlockingTxs`：

- 非开仓交易只有同时满足以下条件才不再阻塞新的减险交易：已核实的同一份链上快照区块超过截止块 2 块；快照里的 operator nonce 仍等于该交易的 nonce；该交易没有已见回执、待补日志证据的记录。合约对过期交易必然以 `DeadlineExpired` 回滚。
- nonce 已推进时旧交易可能已在截止块内上链、只是回执尚未核实，此时仍然阻塞，避免两笔都执行。
- 新交易按链上 `latest` nonce 签名。旧交易未上链时两笔同 nonce，只会有一笔上链，旧记录由既有对账收敛为 `dropped` 或 `replaced`。
- 旧交易随后被判丢弃时，仍在途或已在链尖确认的其他 deloop 指向的仓位保持 `unwinding`，不会被改回 `hedged`。
- 同 nonce 的多笔在途 deloop 在外部强平检测里按 nonce 只计撤押量最大的一笔。
- 自动退出只处理 `hedged` 仓位，旧交易指向的仓位停在 `unwinding`，由守护进程的紧急降杠杆接手。
- 守护进程被未过期的在途交易阻塞时发出限流告警，提示可用冷钱包执行 `ownerRepay` 或 `ownerDeLoop`。
- 开仓门禁仍要求没有任何在途交易。不带截止块的 `operator_repay` 与 `emergency_pause` 仍走原有的 120 秒同 nonce 替换。

公共内存池模式下，旧交易若仍在节点内存池，同 nonce 新交易需要更高费用才能替换；被节点以费用不足拒收时，守护进程在下一拍重试，最长不超过原有的丢弃判定时间。

### 20.3 Kyber 碎单桶在成员全部终局后合仓对冲

预对冲开启时（默认），碎单在 2 确认时就入桶，此时只有本笔已终局才会判断合仓，所以合仓判断恒为否；之后到了终局区间不会再判断，晋升终局时也只改状态。碎单桶因此一直没有对冲，累计到 `maxUnhedgedDustUsd` 后 Kyber 新买单被冻结，换 Operator 和移除热钱包也被拦住，没有自动出口。

现在每次轮询先检查碎单桶：

- 桶内成员全部终局、来源一致、两种资产汇总与桶余额相符，且汇总达到 Binance 对冲门槛时，在同一事务内整桶开仓、关联全部成员并清桶，随后按终局对冲。
- 缺少 STRC 规则或现价、成员尚未全部终局或来源不一致时，桶保持原状，等待下一拍。
- 仓位以最近一笔成员的订单为来源，成交证据按关联成员的两种资产合计核对。

### 20.4 改动文件与验证

- 后端：`src/apyx/flash-loop-math.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/exec-store.ts`、`src/apyx/kyber-engine.ts`。
- 测试：`test/apyx-flash-loop-infra.test.ts`（利率上限复利口径反解）、`test/apyx-flash-loop-engine.test.ts`（阻塞项提示，守护进程阻塞告警、nonce 已推进时不接手、截止块过后同 nonce 接手、旧交易丢弃不改回仓位）、`test/apyx-kyber-engine.test.ts`（经轮询入口：碎单桶部分终局不合仓、缺现价跳过、全部终局合仓对冲并清桶、来源不一致不合仓）。
- [独立审查记录](reviews/2026-12-09-apyx-audit-p1-fixes.md)
- 本地只做类型检查，测试在分支 CI 上运行。

### 20.5 回滚

回滚到 `v0.230.0`（`511fa7a5`，`sudo bash install.sh --version v0.230.0`）不需要迁移数据库或改配置。回滚前若碎单桶已合仓，仓位和对冲按普通 Kyber 仓位继续由旧版管理；若有同 nonce 的两笔在途减险交易，先等对账收敛后再回滚。回滚后三项 P1 恢复原状。

## 21 执行默认参数放宽、双所资金费率门禁与循环贷平仓精简（R3，回滚版本 v0.231.0）

### 21.1 背景、范围与定级

- **风险定级**：**R3（高风险）** — 修改 CoW/Kyber 与 Flash-Loop 策略默认风控参数、资金费率开仓门禁、退出定价下限、`STRC` 双所采集合并及 Flash-Loop 自动/人工平仓与对冲约束，涉及实盘开平仓触发条件与链上/对冲保护边界。注：第 20.1 节「开仓后利率不得逼近高息退出线（`exitMaxBorrowApyPct × 0.9`）」因本版彻底取消高息退出 `exitMaxBorrowApyPct` 而随同退场；第 20.2 节（截止块已过在途让位减险）与第 20.3 节（Kyber 碎单桶终局合仓）完整保留。
- **核心变更**：
  1. **CoW / Kyber 与 Flash-Loop 执行默认值及硬编码门禁统一放宽与去重（`src/apyx/exec-types.ts`、`src/apyx/exec-engine.ts`、`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-engine.ts`）**：
     - `minCappedCr`：CoW 与 Flash-Loop 默认值由 `0.80`（及引擎硬编码 `0.88`）统一调至 **`0.20`**，后端与前端表单校验下限同步放宽至 **`0.10`**（`[0.10, 0.99]`）；同步将 CoW 退出卖单限价夹逼下限与报价校验下限（`computeExitSellPricing`、`submitExitSellOrderForPosition`，含 `exitDiscountBps` 折后夹逼）由 `$0.50` 降至 **`$0.10`**（对齐金库 `VAULT_MIN_PRICE_BOUND = 0.10`），避免 CR 跌破 `0.50` 后无法挂单退出；冷钱包护栏（`FLASH_LOOP_GUARD_UI_BOUNDS` 与 CoW v3 `recommendCowVaultGuardDraft`）同步放宽至 **`$0.10`** / `fullNav >= 0.11`；
     - `crDropStepPct`：CoW 与 Flash-Loop 默认值统一由 `5.0%`（及引擎内 `2.0%` 残留常数值）放宽至 **`10.0%`**；
     - STRC 急跌与重挂/滑点默认参数：CoW `strcDrop1mPct / strcDrop5mPct / strcCooldownSec` 调整为 **`6.0% / 12.0% / 60s`**（原 `2.5% / 5.0% / 180s`），Flash-Loop `maxStrcDropPct` 同步由 `5%` 调至 **`12%`**（`cooldownSec` 维持 `60s`）；`repriceThresholdBps` / `APYX_VAULT_URGENT_REPRICE_BPS` 由 `35 / 80 bps` 调至 **`80 / 150 bps`**；CoW `hedgeSlip1Bps / hedgeSlip2Bps / hedgeMaxSpreadBps` 由 `25 / 60 / 120 bps` 调至 **`50 / 120 / 250 bps`**，Flash-Loop `hedgeMaxSpreadBps` 默认值同步升至 **`250`** bps（校验上限由 `300` 扩至 **`500`**），且 `FlashLoopStrcHedger.runLeg` 取消硬编码 `25/60/120` 并对齐 **`50/120/250`** bps 滑点阶梯；对应双引擎自动平空 `normalUnwindSpreadLimit = max(hedgeMaxSpreadBps * 2, 250)` 默认放宽至 **`500 bps`**、终轮应急点差上限 `finalUnwindSpreadLimit = min(1000, max(normal * 2, 500))` 默认到达硬顶 **`1000 bps`**（10%，CoW 终轮维持无限价市价单受 1000 bps 硬顶保护）；`maxHoldHours` 由 `72h` 放宽至 **`168h`**（覆盖周末休市）；
     - 协议基本面守卫：`APYX_MAX_SUPPLY_SPIKE_PCT` 由 `10.0%` 放宽至 **`25.0%`**，Flash-Loop `checkFundamentalAnomalies` 复用该常量并统一使用 `>= 25.0%` 比较（`alerts.ts` `apxSupplySpikePct = 10` 仅作预警，保持不变）；`APYX_MIN_APY_TO_VAULT_RATIO`（及 Flash-Loop 复用常量）由 `0.92` 下调至 **`0.75`**，消除 `-8%` 挂单档误拦。
  2. **双所 STRC 资金费率采集与开仓门禁（`src/apyx/strc.ts`、`src/apyx/exec-types.ts`、`src/apyx/hedger.ts`、`src/apyx/exec-engine.ts`、`src/apyx/flash-loop-engine.ts`）**：
     - `createApyxStrcClient.fetchComparison` 改为在监控报价缺少 `binance` 或 `hyperliquid`（含 `xyz:STRC`）或缺失有效年化资费周期时，并发补采缺失交易所公开接口并按 `binance > hyperliquid > ...` 优先级合并写入 `comparison.venues`（保持 Carry 核算以 Binance 为主）；
     - 新增共享纯函数 `evaluateStrcFundingGate`（CoW `ApyxStrcHedger.checkFundingGate` 与 Flash-Loop `checkOpenSafetyGates` 共同调用）：取 Hyperliquid 与 Binance STRC 年化资金费率绝对值较小值，`min(|f_binance|, |f_hyperliquid|) <= 200%`（`2.0`）即放行；单所缺失/无效/陈旧（`> 300s`，`venues` 分支缺少有限时间戳亦按陈旧 fail-closed）时退化为仅检验剩余有效所；双所皆缺失/无效/陈旧时保持严格 fail-closed（永不阻塞减险/平仓）；循环贷 Net EV 求解器在主资费为 `null` 时同步读取 `evaluateStrcFundingGate` 放行所的有效资金费率，禁止静默回退 `0`。
  3. **Flash-Loop 平仓限制精简（`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-engine.ts`、`web/src/apyx-flash-loop-form.ts`、`web/src/ApyxFlashLoopTab.tsx`）**：
     - 移除 `exitMaxBorrowApyPct`、`exitByHighBorrowApy`、依赖它的 `post_open_borrow_apy_exceeded` 及前端对应输入框与交叉校验：借款利率（`borrowApy` / `maxMorphoBorrowApyPct`）仅约束新开仓，不再触发或干扰存量仓位平仓（`evaluateActivePositionExits` 与 `manualDeLoop` 均忽略借款利息高低）；保留 `FLASH_LOOP_V0206_ONLY_KEYS` 既有 10 项回滚清单并在 `validateFlashLoopConfig(..., { allowUnknown: true })` 读取历史 SQLite `fl_config` 时静默兼容忽略遗留 `exitMaxBorrowApyPct` 字段；
     - 为 `manualDeLoop` 显式透传 `manual: true`，使人工单块平仓复用紧急高 Gas 预算上限（`Math.max(cfg.maxGasGwei, DEFAULT_EMERGENCY_MAX_GAS_GWEI)`）与 4 块最低截止偏移，避免常规 `80 gwei` 阻塞人工退出；同时完整保留链上 `verifyDeLoopPostLtvInvariant`、休市投影 LTV 降杠杆、健康因子 Keeper、`allowOperatorDeLoop`/`paused`/L207/L216/L091 与 L205 共享账本安全底线。
- **前提条件说明**：当开启低 CR（`< 0.50`）或高 `hedgeMaxSpreadBps`（`301–500`）策略前，需通过金库 Owner 操作台确认冷钱包护栏与最小下单参数与之匹配。

### 21.2 受影响文件清单

- **后端与脚本**：`src/apyx/strc.ts`、`src/apyx/exec-types.ts`、`src/apyx/hedger.ts`、`src/apyx/exec-engine.ts`、`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-math.ts`、`src/apyx/flash-loop-engine.ts`、`scripts/apyx-rollback-config.ts`
- **前端**：`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/apyx-flash-loop-form.ts`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`
- **测试**：`test/apyx.test.ts`、`test/apyx-exec.test.ts`、`test/apyx-exec-vault.test.ts`、`test/apyx-exec-regressions.test.ts`、`test/apyx-exec-cow-positions.test.ts`、`test/apyx-l205-hedger.test.ts`、`test/apyx-kyber-eip712.test.ts`、`test/apyx-kyber-engine.test.ts`、`test/apyx-cow-eip712.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-vault-deploy.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx-flash-loop-engine.test.ts`
- **文档与审查**：`docs/apyx.md`、`docs/reviews/2026-12-09-apyx-defaults-funding-deloop.md`

### 21.3 失败模式与回滚方案

- **回滚基线**：`v0.231.0`（`588b7665`，`sudo bash install.sh --version v0.231.0`）。
- **兼容性与强制离线清理**：零合约改动、零 SQLite schema 版本变更（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`）。旧库若已保存历史 `exitMaxBorrowApyPct` 可被新版静默加载、被旧版直接识别；但本版默认 `minCappedCr = 0.20`（校验下限 `0.10`）与循环贷允许 `hedgeMaxSpreadBps` 最高 `500` 超出 `v0.231.0` 严格启动校验（`minCappedCr ∈ [0.50, 0.99]`、`hedgeMaxSpreadBps ∈ [10, 300]`），若库中已写入 `< 0.50` 的 `minCappedCr` 或 `> 300` 的 `hedgeMaxSpreadBps` 而直接回退代码，旧版启动会 `invalid_config` 拒启 Execution/Flash-Loop。因此**回退至 `v0.231.0` 前必须**：(1) 先停盘核清在途单并停止 `trading-platform` 服务；(2) 执行 `node scripts/apyx-rollback-config.ts --data-dir /var/lib/trading-platform --target v0.231.0 --dry-run` 预检，再去掉 `--dry-run` 正式收敛（`0600` 冷备后将 `apyx-exec.sqlite` / `apyx-flash-loop.sqlite` 中越界 `minCappedCr < 0.50` 夹回 `0.50`、`hedgeMaxSpreadBps > 300` 夹回 `300`，保留全部 Kyber/v2/v0.206+ 配置与钱包文件）；(3) 再运行 `sudo bash install.sh --version v0.231.0` 完成回退。

## 22 入场出场参数简化：只用折价阶梯、放开主要拦利润的门禁、机制参数收折（R3，回滚版本 v0.234.1）

### 22.1 背景、范围与定级

- **风险定级**：**R3**。改变 CoW 与循环贷的实盘开仓条件（放开六项门禁）和循环贷入场配置结构。不改任何链上合约，不改 SQLite 表结构（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`），不新增 HTTP 路由。
- **调研结论**：CoW 的 28 个配置键全部被引擎读取；循环贷 35 个键里 `enabled` 从未被引擎读取。两个引擎都不落盘拦截原因，下面「主要拦利润」的判断来自代码逻辑推断，没有线上触发次数验证。第 18 节的回测只校准过循环贷与金库护栏，CoW 的阈值没有回测依据。
- **分类**：
  - 拦风险且基本不损失利润（保留）：数据陈旧门禁、`minCappedCr`、`crDropStepPct`、`maxDailyLossUsd`、对冲点差上限、Kyber 碎单上限、紧急减仓 LTV、休市 LTV、连续回滚熔断、Gas 余额、循环贷 `maxStrcDropPct`（只暂停开仓）、防接飞刀上限 `maxDiscountPct`（apyUSD/apxUSD 市场唯一的二级脱锚门）。
  - 利润与风险的取舍（页面主区）：买入档位、总仓位上限、对冲比率、退出目标、最长持仓；折价阶梯、平仓目标比率、单笔本金、总负债上限。
  - 主要拦利润（本版放开，见 22.2）。
  - 机制参数（收进「高级参数」折叠区，配置键不变）。

### 22.2 行为

**放开的六项门禁**

1. **CoW 两条 apyUSD 基本面门禁只在 `apyUsdEnabled = true` 时生效**：apyUSD 相对金库折价低于 `APYX_MIN_APY_TO_VAULT_RATIO`（冻结买单）与 apyUSD 金库汇率回撤超过 `APYX_MAX_VAULT_RATE_DRAWDOWN_BPS`（停机）。未开启 apyUSD 交易时不再影响 apxUSD 买单。`apxTotalSupply` 增发停机不变。
2. **CoW 取消 STRC 急跌熔断**：1 分钟与 5 分钟跌幅不再撤掉全部买单，也不再进入冷却。STRC 下跌由定价锚（`min(cappedCr, liveEstimatedCr)`，β = 0.80）与改价作废（`APYX_VAULT_URGENT_REPRICE_BPS`）处理；数据陈旧、资金费率、保证金预检与对冲点差门禁不变。`strcDrop1mPct`、`strcDrop5mPct`、`strcCooldownSec` 仍接受并持久化（旧版本必填），引擎不再读取，页面不再显示。升级时遗留的急跌冷却状态直接失效。
3. **循环贷取消 Morpho 最低可借流动性门槛**：`minMorphoAvailableUsdc` 不再拦截开仓，也不再参与求解器与规模规划。规模仍受可借流动性缓冲、交易后利用率、单例余额、杠杆、总负债与链上 `maxDebtIncreasePerTx` 约束，池子太小时规模自然归零并拒绝。
4. **循环贷取消借款利率上限门禁**：`maxMorphoBorrowApyPct` 不再拦截开仓。自动开仓按交易后利率扣除 3 天持有期利息，净期望收益低于 5 美元就不开：走求解器时由 `solveOptimalFlashLoopSize` 判断，不走求解器时（报价后改用外部成交价重算规模，或本地 Curve 池数学参数缺失）由 `estimateFlashLoopOpenNetEv` 用同一口径复核。手动开仓不做这项复核。实盘模式下借款利率读不到时仍拒绝开仓（`morpho_apy_missing`）。
5. **循环贷本金不足时缩量开仓**：实际本金取 `min(equityPerTradeUsdc, 金库可用余额, 剩余本金预算, 链上 maxEquityPerTx)`；只有缩量后低于 `FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min` 才拒绝。启动前检查与自动恢复的本金条件同步放宽到这个下限。
6. **循环贷两次开仓之间的冷却固定为 12 秒（一个区块）**：不再按 `cooldownSec` 冷却。`cooldownSec` 只继续用于 STRC 急跌后的暂停开仓。

`minMorphoAvailableUsdc`、`maxMorphoBorrowApyPct` 仍接受并持久化，引擎不再读取，页面不再显示。

**循环贷只用折价阶梯**

- `discountLadder` 是唯一的入场配置，须 1 至 5 档；单一触发线等同于只有一档、`maxDebtSharePct = 100` 的阶梯。默认配置为一档：`apyusd-usdc` 取 `8% / 100% / LTV 65% / 休市 58%`，`apyusd-apxusd` 取 `3.5% / 100% / LTV 65% / 休市 58%`，与此前默认行为一致。多档推荐预设 `FLASH_LOOP_DISCOUNT_LADDER_PRESETS` 仍只在用户点击时填入。
- **读取旧配置**：`discountLadderEnabled` 不为 `true` 或阶梯为空时，按基础三项合成一档 `{ minDiscountPct, maxDebtSharePct: 100, targetSafeLtvPct, offHoursMaxSafeLtvPct }`，实盘行为不变；已配置但未开启的阶梯被这一档取代。`discountLadderEnabled = true` 且阶梯非空时直接采用阶梯，基础三项不再参与：策略最高 LTV、紧急线下界与休市持仓线只在各档之间取最大值。
- **写入时的兼容镜像**：校验后的配置始终带 `discountLadderEnabled = true`，`minDiscountPct`、`targetSafeLtvPct`、`offHoursMaxSafeLtvPct` 被首档覆盖，`enabled` 原样保留。这些键在旧版本里是必填项，继续写入才能直接回滚。提交里阶梯已开启且非空时，基础三项无论填什么都被首档覆盖，不要求与首档一致。
- **校验**：沿用第 19.1 节的逐档规则；`maxDiscountPct` 须高于最高档，`targetExitCrRatioPct > 100 - 首档折价`，`emergencyDeLoopLtvPct >= 各档目标 LTV 最大值 + 3`。
- **手动开仓与未到首档**：折价未到首档时，手动开仓按首档的目标 LTV、休市上限与累计负债上限执行；自动开仓仍以首档折价为触发线。
- **`enabled`**：引擎本来就不读取，页面去掉「允许自动开仓」开关。不让引擎开始执行它，否则已保存为关闭的实例会在升级后停止自动开仓。

**页面**

- CoW「参数设置」主区：买入档位（apxUSD 与 apyUSD）、总仓位上限、对冲比率、退出目标比率、最长持仓时长、单日亏损熔断、Kyber 与 apyUSD 开关。其余收进默认折叠的「高级参数」：挂单有效期、提前接力、改价阈值、两轮对冲滑点、市价兜底与点差上限、退出卖单让利、CR 单轮下移与绝对下限、数据陈旧上限、Gas 下限、Kyber 配额、预对冲与碎单上限。
- 循环贷「策略参数」主区：市场、折价阶梯、防接飞刀上限、平仓目标比率、单笔本金、总负债上限、紧急减仓 LTV、对冲开关与比率。其余收进「高级参数」：CR 门禁、流动性缓冲、STRC 急跌阈值与暂停时长、连续回滚次数、对冲点差、路由、滑点、提交通道、Gas 与小费、截止块、Builder 与 RPC 列表、MEV-Share。
- 高级区里有校验错误时自动展开，避免保存失败却看不到原因。

### 22.3 影响面与改动文件

- **后端**：`src/apyx/exec-types.ts`、`src/apyx/exec-engine.ts`、`src/apyx/kyber-engine.ts`（仅注释）、`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/flash-loop-math.ts`
- **前端**：`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/apyx-flash-loop-form.ts`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`
- **测试**：`test/apyx-exec*.test.ts`、`test/apyx-kyber-engine.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-flash-loop-*.test.ts`、`test/apyx.test.ts`、`web/browser/apyx-vault-deploy.test.mjs`
- **不改**：`scripts/apyx-rollback-config.ts` 的 `FLASH_LOOP_V0206_ONLY_KEYS`（`test/apyx.test.ts` 精确断言 10 项）、金库合约与链上护栏、飞书监控告警阈值（`src/apyx/alerts.ts`）。
- **放开后仍然生效的保护**：定价锚与 7 天陈旧上限、预言机错位保护、CR 下限与单轮下移停机、增发停机、资金费率门禁、数据陈旧门禁、保证金预检、单日亏损熔断、金库链上护栏（`maxBuyPrice`、`maxLtvBps`、`maxTotalDebt`、`maxEquityPerTx`、`maxDebtIncreasePerTx`）、紧急减仓与休市降杠杆、健康因子 Keeper、L205 共享账户隔离。

### 22.4 失败模式与回滚

- **放开门禁带来的新风险**：
  - STRC 急跌时 CoW 买单继续挂着，成交后对冲可能遇到更宽的点差；对冲失败仍会转为待人工核对并停机。
  - 未开启 apyUSD 交易时，apyUSD 金库汇率回撤不再让 CoW 停机。
  - 循环贷可在高借款利率下开仓；高息平仓已在第 21 节移除，持仓期利息没有上限，只靠求解器的开仓前估算。
  - 循环贷可在小池子里开仓，规模由流动性缓冲与利用率上限限制。
  - 循环贷连续区块可重复开仓，累计规模由阶梯负债上限、总负债上限与链上护栏限制。
- **回滚**：`sudo bash install.sh --version v0.234.1`，无需处理数据（开发时的对照基线是 v0.233.0，v0.234.1 的 Apyx 代码与它相同）。新版本写入的配置包含旧版本需要的全部必填键；旧版本按 `discountLadderEnabled = true` 与同一阶梯运行，并恢复被放开的六项门禁（门槛取库里保存的值）。
- **升级后需要留意**：此前在页面保存过「阶梯已配置但未开启」的实例，升级后那份未开启的阶梯被基础三项合成的一档取代，需要多档时在页面重新填写或点击推荐预设。
- **升级后可能多一次休市降杠杆**：旧配置已开启阶梯、且基础 `offHoursMaxSafeLtvPct` 或 `targetSafeLtvPct` 高于所有档位时，旧版本的休市持仓线取基础值与各档的最大值，新版本只取各档最大值，持仓线因此下降。此前按基础值开出的仓位，升级后第一次进入休市时若投影 LTV 落在两条线之间，会被预降杠杆一次（降风险方向，有一次卖出滑点）。不想降就在升级前把最高档的休市上限调到不低于基础值。

### 22.5 明确不做

- 不新增拦截原因的落盘统计。
- 不删除任何持久化配置键，不改回滚脚本。
- 不调整 `maxDiscountPct`、`minCappedCr`、`crDropStepPct` 等保留门禁的默认值。

### 22.6 实施回填

- **CoW 页面**：三个 STRC 急跌输入框已移除，草稿仍带这三个键的现值提交。保存确认文案不再列出 STRC 1 分钟与 5 分钟跌幅。校验错误落在 `APYX_EXEC_ADVANCED_DRAFT_FIELDS` 列出的字段上时（`ApyxConfigDraftError` 携带字段名），「高级参数」自动展开。运行状态里的 `cooldownUntil`、`cooldownReason` 字段保留，恒为 `null`。
- **循环贷页面**：「高级参数」是否有错由 `flashLoopAdvancedDraftError` 判定：把主区字段替换成当前市场的默认值后再校验，仍然报错就说明错误在高级区，此时展开折叠区并在区内显示错误。Morpho 指标卡原先显示最低可借流动性，现在显示「流动性缓冲 x%」。启动前清单第 2 步的本金条件放宽为金库余额不低于 100 USDC（`FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min`）。
- **不经过求解器的开仓路径**：自动开仓在外部报价重算规模（`forceExternalRateSizing`）或本地池数据缺失时走 `planFlashLoopSizing`，随后由 `estimateFlashLoopOpenNetEv` 按与求解器相同的口径复核净期望收益（首轮审查 P1-1 的修复）。本地池数据缺失时这次复核用现货价估算产出，不含大单冲击，询价后不再复核，净期望收益接近 5 美元门槛时结果偏乐观。手动开仓与 `quotePreview` 不复核净期望收益，取消借款利率上限后这两处没有利率方面的拦截；`quotePreview` 仍按配置本金预览，不按金库余额缩量，预览规模可能大于实际开仓。
- **回滚兼容核对**：用 20,005 个随机配置核对，新版本校验后写出的配置没有一个被 v0.233.0 的校验拒绝。
- **浏览器用例**：`web/browser/apyx-vault-deploy.test.mjs` 里定位部署面板折叠区的选择器收窄为「高级参数（自定义 Owner」，避免与策略参数区新增的「高级参数」重名。

## 23 全栈与合约私库联合审计修复（R3，回滚版本 v0.249.0）

### 23.1 行为变化

本轮覆盖 Apyx 全栈与私有合约仓联合审计整改项（F01–F18）：

1. **循环贷执行、多仓减险与市场隔离（F01–F03）**：外部报价重算规模或未经过本地求解器的自动开仓路径在取得真实路由报价后统一复核净期望收益（`estimateFlashLoopOpenNetEv`，扣除 3 天预计借贷利息后净 EV 低于 `$5` 即拒绝开仓）；多仓回归平仓按各仓实时 LTV 由高到低优先排序，且当部分减仓后剩余仓位投影越出安全 LTV 边界或无法严格降低 LTV 时自动升级为整仓 `closeAll`；实盘与观察模式市场状态及自动平仓/紧急减仓严格隔离，链上金库 `marketId` 与当前配置 `marketKey` 失配时直接阻断实盘启动、运行中改配与自动/手动开仓。
2. **Kyber DSLO 异常单占位、接力预算去重与自动恢复（F04–F06）**：尚无对应本地持仓的 Kyber 异常成交或待核单立即建立受保护占位仓位以锁定对冲与异常账本，待订单确认到期且链上规范终局核清零残余成交后安全归档并释放槽位；Kyber 提前接力（rollover）挂新单时对同槽位在途旧单与新单做名义买单预算同槽去重，避免双倍扣减可用预算误拒接力；启动自动恢复（`tryAutoResume`）统一对齐 CoW VaultRelayer 与 Kyber DSLO Router 双通道链上余额及授权门禁（启用 Kyber 或 `apyUSD` 副标的时同步覆盖对应授权检查）。
3. **多 RPC 核心合约校验、跳变上限与多节点共识自愈（F07–F09）**：多节点 RPC 池初始化与切主时核验核心协议合约非空字节码以拦截错链或残缺分叉节点；单次块高推进受 `MAX_RPC_HEAD_JUMP_BLOCKS` 跳变上限约束，高水位疑似被异常虚高节点毒化时经多独立节点共识自愈回落，且所有块高水位续期均强制携带经核验的区块时间戳（严禁无时间戳块号刷新新鲜度锚点，L223）。
4. **冷钱包操作台、前端部署护栏与 RPC 校验收敛（F10, F15, F16）**：后端 `buildFlashLoopOwnerCalldata` 对冷钱包 `ownerDeLoop` 强制调用 `verifyFlashLoopRouterCalldata` 核验兑换方向、`receiver === vaultAddress`、精确输入量与最低滑点产出；`ApyxLoopVaultPanel` 预览与签名广播前复核对所有冷钱包操作无条件启用 `requireCurrentHead: true`；CoW 与循环贷一键部署面板、`validateWalletSetupDraft` 及 `ApyxWalletTab` 节点更新入口统一使用 `validEthRpcUrl` 拦截非法/SSRF RPC URL；循环贷一键部署在所选市场与当前监控快照市场一致时，默认护栏自动联动实时 Morpho 预言机参考价并在提交时校验参考价偏离，`buildLoopDeployPlan` 补齐 `1..1e18` 单价上界与 `emgSell === minSell` 下非零 `emergencyLtvBps`（`maxLtvBps <= emergencyLtvBps < LLTV`）合约构造边界。
5. **跨场所行情隔离、错误脱敏、Aster 降级态 L205 门禁与跨代回滚脚本（F11–F14, F17–F18）**：跨场所 STRC K 线与急跌基准按数据源场所独立隔离，防止 Binance 与 Hyperliquid 价差跳变伪造跌幅；对外 HTTP 错误响应与诊断字段统一脱敏剥离内联 URL 凭据、查询令牌与十六进制密钥片段；Aster 接针处于降级或未知持仓对账态时，共用 Binance `STRCUSDT` 账户按 L205 fail-closed 门禁阻断冲突下单与平空；`scripts/apyx-rollback-config.ts` 补齐 `--target v0.205.0`（含 `v0.231.0`）对 `discountLadder` / `discountLadderEnabled` 剥离与 `minDiscountPct >= 4` 归一化。

### 23.2 影响面与涉及文件

- **后端与脚本**：`src/apyx/*`、`src/service/main.ts`、`scripts/apyx-rollback-config.ts`。
- **前端**：`web/src/*`（`ApyxVaultDeployPanel.tsx`、`apyx-vault-deploy.ts`、`apyx-exec-form.ts`、`ApyxWalletTab.tsx`、`ApyxLoopVaultPanel.tsx`）。
- **测试与文档**：`test/apyx-*.test.ts`、`docs/apyx.md`。
- **架构与协议边界**：**零 SQLite schema 版本号变更**（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`）、**零合约字节码变更**、**零新增 HTTP 路由**。

### 23.3 失败恢复与回滚

- **直接回滚基线**：**`v0.249.0`**（`sudo bash install.sh --version v0.249.0`）。数据表结构、持久化配置键与钱包文件完全兼容，停盘核清在途单后可直接回退，无需执行数据库迁移或配置转换。
- **跨代回退（`v0.231.0` / `v0.205.0`）**：若需跨代回退至 `v0.231.0` 或 `v0.205.0`，须先停盘核清在途单并停止 `trading-platform` 服务，执行已补齐 `discountLadder*` 剥离与 `minDiscountPct >= 4` 归一化的回滚脚本：
  `node scripts/apyx-rollback-config.ts --data-dir <DATA_DIR> --target <v0.231.0|v0.205.0> --apply`（可先用 `--dry-run` 预检），再按目标历史版本重装回退。

### 23.4 私库联动（`vault-contracts` `v1.0.3`）

- 私有合约仓 `vault-contracts` 同步发布 **`v1.0.3`**：`scripts/deploy-tool.ts` 改为按合约源码 SHA-256 命中编译缓存并补齐前置部署参数边界校验，同步更新 `CowSignerVault` v3 对接文档。
- `CowSignerVault`、`MorphoLoopVault`、`PoolSwapAdapter` 三份合约字节码与链上 `runtimeCodeHash` 保持与 `v1.0.2` **完全一致**，已部署金库与本机已锁定的 `expectedCodeHash` 无需重部署或迁移。

## 24 金库与平台金额复核（R3，回滚版本 v0.265.0）

平台基线为 `f7d28f1a`，私有合约仓基线为 `v1.0.3`。本轮核对两种借出币的最小单位、报价与持仓的 LTV、利率变化对预计利息的影响、STRC 费率来源及金库配置导出。三份合约的 ABI 与运行码保持不变。

- **行为**　循环贷按金库顺序先把抵押品折为借出币整数，再计算可借额和健康因子。规划、最坏成交量复核与计息后健康度采用相同的舍入方向。交易后借款利率按复利口径估算，仍沿用原持有天数、费用假设及自动开仓净收益门槛。Curve 本地求解按池快照复用不变量。监控补采资金费率时把年化值、周期和采样时间作为同一条记录。
- **范围**　涉及 `src/apyx/flash-loop-{types,math,engine}.ts`、`src/apyx/strc.ts` 及 `test/apyx-flash-loop-{infra,engine}.test.ts`、`test/apyx.test.ts`。折价边界在整数域处理。自动开仓估算对冲成本时核实主场所费率是否仍新鲜，主场所失效时仅用仍有效的另一所。私库单独维护离线导出工具及内存 EVM 对照样本。私库代码、字节码和构建产物仅留在私库。
- **失败与回滚**　规模无法收敛到金库上限内时不返回成功方案。对冲开启且没有可用费率时停止自动开仓。无需转换 SQLite、配置或已有金库。回退前暂停新开仓，核清在途操作后恢复 `v0.265.0`，已成交订单仍按真实回执核账。私库工具可独立回退至 `v1.0.3`。
- **未涉及**　不调整策略阈值、手动与自动开仓的分工、历史账本、签名及广播流程。验收限于离线替身、内存 EVM 与构建检查，不发起真实交易、链上迁移或服务器部署。

首轮复核补充了三个开仓边界。用借出币和抵押品原始数量与未截断的金库汇率比较折价档位。实盘按含应计利息的存量负债估算档位余额，成交前同时核算新增抵押和合仓抵押的可借额。规模超限时先收缩，无法满足时停止本次开仓。改动限于上列循环贷代码与测试，沿用本节的回滚方式。仅用于对账的原始债务和观察模式的模拟负债不受影响。

实盘估算开仓额度时计入最近一分钟的利息，并为份额换算预留两个借出币最小单位。预览也按滑点后的到账量、池利用率和单笔负债上限估算。开仓预算沿用交易后 APY 乘持有天数再除以 365 的保守估算，以保留高利率时的拒单条件。存量债务的应计利息另按每秒借款利率估算，最终以链上结算为准。

增量复核将同一组文件的实盘借款预算延伸到可打包窗口。按每块 12 秒、配置的截止块偏移和一块询价余量估息，报价与预模拟后复核剩余额度，超出时让下一次评估重算。估算无法预知未来的利率变化或漏块，实际成交仍由金库核验。对于存量抵押率已超上限的仓位，额外覆盖只能小额新增借款才能使合仓恢复到上限内的情形。

第三轮复核后重新确定实盘报价有效范围。开仓时记录仓位与开仓额度的原始值。在排队结束、询价后和签名前，若仓位、可用本金或金库开仓限额已经变化，废弃旧报价，在下次评估中重新定档与估算。仅更新块高或刷新出相同数值不影响开仓。预言机与利息继续按最新可用数据复算。此项仅涉及 `flash-loop-engine.ts` 和对应测试，不改变回滚方式。

私库工具 `v1.0.4` 已完成离线联验，三份合约产物与上一版相同，已部署金库无需迁移。详见[金额、报价与金库联验记录](reviews/2026-12-11-apyx-vault-math.md)。

## 25 Kyber 异常原单归档与自动循环贷签名前复核（R3，回滚版本 v0.271.0）

- **行为**　实盘 Kyber 异常原单即使没有其他活动单也继续核对。仅本机时钟超过有效期不能归档，须等连续扫描覆盖到期、在规范最终块核清成交及协议余量，或已有核清撤前余量的终局撤单证明。缺证据时连同异常仓保留。循环贷普通自动单把命中档位的最低折价换算成向上取整的抵押品数量下限，与路由滑点下限取较高值。自动实盘在最后一次等待之后、签名之前按当前费率和实际规模重新检查净收益。
- **影响面**　涉及 `src/apyx/{exec-engine,exec-store,kyber-engine,flash-loop-engine,flash-loop-math}.ts` 和 `test/apyx-{exec-regressions,kyber-engine,flash-loop-engine,flash-loop-infra}.test.ts`。沿用既有 SQLite 结构、路由、金库 ABI、档位、费用门槛和对冲归属规则。
- **失败与回滚**　终局或数量无法核实时保留原单和现场供下一轮核对。费率失效、净收益不足或最坏成交不保档时不签名。回退前暂停新单，核清在途交易并保留异常账本，恢复 `v0.271.0`，无需数据库迁移。旧版没有这些限制，遗留异常单需独立核对。
- **本次不做**　不增设强制跳过终局的离线通道，不更改手动开仓、减险阈值、金库代码或已归档历史。验证仅使用本地替身，不连接真实账户或主网。

跨场所回归另核实了 STRC 行情失效时的冷却行为。循环贷只在本轮取得新鲜报价时判断同一场所 5 分钟跌幅，断源期间不重放旧跌幅或延长暂停。行情有效性仍独立限制开仓。CoW 沿用现行规则，仅展示同一场所 1 分钟与 5 分钟跌幅。此项涉及 `flash-loop-engine.ts` 与两引擎回归测试，沿用本节回滚方式。

同 nonce 减险接手时，旧单部分撤押并在链尖完成对冲，仍在途的接手单会让仓位保留 `unwinding`。终局确认后核对售出分摊和目标平空量，排除待核、在途及人工处理状态，再将剩余仓位恢复为 `hedged`，不重复平空。无法核对时保留原状。调整限于 `flash-loop-engine.ts` 及其测试，沿用本节回滚方式。回归还覆盖同 nonce 在途撤押去重，以及旧版配置与已有仓位升级后按休市持仓线降债、重启对账。

首审补充了四处边界，限于 `flash-loop-engine.ts`、`kyber-engine.ts` 及对应测试。签名前以最新可用的 CR 锚与金库汇率核对已编码的最少实收量、已选档位及净收益，缺少有效锚或不再满足档位时放弃本次报价。部分撤押的目标平空量只允许保留按交易所步长取整后不足最小量的正零头。Kyber 待核原单如已有未终局成交或碎单，守恒失败或缺少撤单证明也需补扫整个有效期。碎单只触发仍有未成交余量的活动单撤单，发出前重读原单，避免已满额或待核订单触发全金库推进 nonce。失败处理和回滚沿用本节规则。

二轮复核确认，Kyber 成交事件显示余量为零、本地累计却未满时，必须按原单持久化待补扫状态，保留预算占用，并禁止因这笔缺口撤单。后续轮询和重启沿用同一限制，按有效期找回漏记成交并核清终局。循环贷自动开仓预检后如 CR、有效锚、金库汇率、休市状态、入场档位或对应的 LTV 限制改变，即使旧报价仍满足折价也要放弃，下一轮按新条件重新询价并核对保证金。此项仍限上述两引擎及其测试，沿用相同回滚方式。

三轮重新定案。孤块中的零余量提示无法证明撤单已生效。人工急停或全局熔断明确要求全撤时，`kyber-engine.ts` 仍允许当前实盘金库中尚有账面余量的活动单触发强制推进 nonce，保留提示供终局对账。普通改价、碎单防护和仅加急 Gas 继续受提示限制。广播结果未知时保留撤销中状态，按原流程核对回执。执行器和 Kyber 回归覆盖上述重组窗口。回退前先暂停并逐单核实成交和撤销凭据，必要时使用已有的手动推进 nonce 入口。

## 26 健康因子 Keeper 签名前按重读结果重算触发条件（全量审查 P1，R3，回滚版本 v0.281.0）

**行为**

- Keeper 原先用进入时缓存的链上仓位判定越线（LTV、计息修正后的 HF、投影 LTV），签名前强制重读链上后只检查安全完整性、负债是否为零与在途阻塞，不再核对是否仍然越线。重读前后冷钱包手动还款或减仓、或者自己的上一笔减险刚确认，都会让 Keeper 对已回到安全区的仓位再卖一次押。
- 现在首次判定与重读后的复核用同一个函数（`runHealthFactorKeeper` 里的 `assess`）。重读后不再满足「LTV 达到紧急线、HF 低于 1.08 或投影 LTV 达到紧急线」任一条时，本轮不规划、不签名，只写一行日志（含重读前后的指标）。仍然越线时照常减险，减险原因里写重读后的指标。

**影响面**

- 只影响实盘 Keeper 的自动减险决定；预警、观察模式隔离、安全级熔断只告警不签名、L207 钱包复验、在途 nonce 阻塞等判断顺序与内容不变。
- 手动减仓、策略平仓与开仓路径不变。

**失败与回滚**

- 重读失败或安全复核不通过：与原来相同，只发加急告警，不签名。
- 重读后放弃减险属于正常收敛，不告警；下一轮维护节拍按新的缓存重新判定。
- 回滚到 v0.281.0 即恢复原行为，无库结构、合约与配置变更。

**不做**：不改紧急线与 1.08 的阈值，不改减险金额的求解，不处理 `refreshWalletOnchainState` 其他调用点丢弃返回值的写法。

**测试**：`test/apyx-flash-loop-engine.test.ts`「Health Factor Keeper：签名前强制重读链上后按新仓位重算…」。

## 27 循环贷开仓签名前复核 STRC 行情（#200，R3，回滚版本 v0.287.0）

- **行为**　USDC 市场自动与手动实盘开仓在保证金读取和链上预模拟等等待结束后，签名前按当前时间同步核对 STRC 现价来源、20 秒时效及同轮可用的实时理论 CR。配置了 Binance 执行账户时只认其盘口，未配置时按准入规则复核监控现价。日盘保守锚恰好等于官方 CR 时仍须通过。相同价格的新鲜更新可以继续。
- **手动开仓**　同源的新鲜报价也可能改变可借额度。签名前用最新锚、汇率、预言机价、档位和 LTV 上限核对原预检依据，任一变化或投影 LTV 达到休市开仓上限就放弃原交易，须重新规划。手动仍可在低于首档折价时按首档执行，沿用原有净期望收益豁免。
- **影响面与文件**　`src/apyx/flash-loop-engine.ts`、`test/apyx-flash-loop-engine.test.ts` 及本文。保留原有净值、折价、额度、配置与收益门槛及手动触发豁免。无需 STRC 的 apyUSD/apxUSD 市场、平仓与减险沿用原规则，不改金库、数据库和行情采集。
- **失败与回滚**　报价过期、断源或基准不适配时放弃本轮，不签名、不新增在途记录、不广播，下一轮重新评估。回退前暂停自动开仓，核清在途交易及对冲，保留账本后恢复 `v0.287.0`。旧版在日盘可能只靠官方 CR 继续开仓。

## 28 Wave 4 结构拆分：循环贷引擎、CoW/Kyber 执行引擎与金库操作台（R3，零交易语义变更，回滚版本 `v0.312.0`）

### 28.1 R3 四项声明

- **行为不变性（100% 零交易语义变更）**：本轮为纯结构拆分重构，不改变任何交易决策、风控门禁、定价锚、状态机流转、nonce/RBF/重组恢复（L213/L222/L223/L225）、Morpho 折价/计息/合仓（L221）、Kyber/CoW 终局盈余与对冲（L224/L225）、L205 共用账户隔离、SQLite 表结构（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`）、错误码、HTTP 路由、钱包文件格式、合约字节码或页面交互/样式。三个入口文件（`src/apyx/flash-loop-engine.ts`、`src/apyx/exec-engine.ts`、`web/src/ApyxLoopVaultPanel.tsx`）100% 保留原有全部外部导出符号与类型签名；顺手消除 `verifyWsMainnetChainId` 中 1 处遗留 `as unknown as`（改为 `isWebSocketConstructor(Reflect.get(globalThis, 'WebSocket'))` 运行时函数守卫）。
- **影响面**：仅限 `src/apyx/flash-loop-engine.ts`、`src/apyx/flash-loop/*.ts`、`src/apyx/exec-engine.ts`、`src/apyx/exec/*.ts`、`web/src/ApyxLoopVaultPanel.tsx`、`web/src/apyx-loop/*.{ts,tsx}`、`test/apyx-{flash-loop-infra,flash-loop-page,vault-deploy}.test.ts` 与本文。**严格不触碰** `src/service/**`、`scripts/lint-ts.mjs`、`web/src/styles.css`、非 Apyx 前端文件、数据库结构、合约及安装脚本；`web/src/ApyxLoopVaultPanel.tsx` 保持静态导入 `web/src/apyx-loop/*`，维持原 `lazy()` 分块边界，`index.css` 0 增长，`web/dist/assets` 总数不变（193 <= 256）。
- **失败与回滚**：若拆分引入意外编译、导入或运行时异常，因为零数据库迁移、零配置键变化、零合约变更，停盘核清在途单后直接按 `sudo bash install.sh --version v0.312.0`（基线提交 `2686ae21`）原样回退，无需数据转换。
- **本次不做**：不修改策略参数与交易逻辑，不调整 `scripts/lint-ts.mjs` 基线表（后续由专项收敛收紧 `src/apyx/flash-loop-engine.ts` 基线 `1 -> 0`），不触碰其他模块。

### 28.2 结构拆分映射表（严格三层无环 DAG）

所有后端子模块遵守严格无环依赖层级：**底层纯常量/类型/解析（`types.ts`、`receipt-events.ts`）→ 宿主契约纯类型（`context.ts`，仅 `import type`）与各高内聚业务子模块 → 顶层编排门面（`flash-loop-engine.ts`、`exec-engine.ts`）**；子模块互不形成运行时循环依赖。

| 拆分对象 | 拆分前 | 拆分后入口 | 拆分后子模块与职责（精确换行行数） |
| --- | ---: | ---: | --- |
| `src/apyx/flash-loop-engine.ts` | 13,583 行 | 874 行 | `src/apyx/flash-loop/types.ts`（906 行，常量/类型/纯工具与 `isWebSocketConstructor`）、`receipt-events.ts`（244 行，Morpho 回执事件解码与结算纯函数）、`hedger.ts`（1,680 行，`FlashLoopStrcHedger`）、`context.ts`（410 行，`FlashLoopEngineHost` 纯类型契约）、`wallet-rpc.ts`（1,395 行，热钱包/金库 RPC/WS 链校验/区块监听/MEV-Share/L205/解锁凭证）、`pricing-gates.ts`（985 行，STRC 采样/实时锚/基本面/开仓门禁/预演）、`open-loop.ts`（1,294 行，块头/Swap 日志/MEV-Share 触发与原子开仓）、`exit-keeper.ts`（1,724 行，退出评估/紧急降杠杆/健康因子 Keeper/减仓与直还执行）、`reconcile-tx.ts`（2,024 行，在途对账/无截止块 RBF/最终性推进/良性与恶性重组处理）、`settlement.ts`（1,152 行，链上守恒核对/回执入账/卖押平空追踪/启动恢复）、`lifecycle.ts`（1,324 行，生命周期/幂等指令/人工操作/主循环）、`views-resume.ts`（758 行，重启安全自动恢复/阻塞检查/状态与历史视图） |
| `src/apyx/exec-engine.ts` | 9,649 行 | 740 行 | `src/apyx/exec/types.ts`（665 行，常量/类型/买单档位预算纯函数）、`context.ts`（321 行，`ExecEngineHost` 纯类型契约）、`wallet-ops.ts`（822 行，热钱包管理/RPC 池/链上读取/授权）、`vault-tx.ts`（1,372 行，代理金库 Operator 链上交易/Kyber 适配/应急放行/回执对账）、`recovery-risk.ts`（1,453 行，冷启动恢复/孤儿与归档复核/STRC 采样/风控熔断/L205）、`cow-reconcile.ts`（1,085 行，CoW 跟踪/预对冲与重组回滚/终局证明/对冲协调）、`cow-orders.ts`（1,905 行，买单阶梯同步/退出卖单构建/批量撤单）、`lifecycle.ts`（1,110 行，生命周期/幂等指令/人工控制/主轮询循环）、`views-resume.ts`（1,041 行，重启自动恢复/实盘阻塞检查/状态与历史视图） |
| `web/src/ApyxLoopVaultPanel.tsx` | 3,976 行 | 103 行 | `web/src/apyx-loop/shared.tsx`（188 行，共享类型/预演格式化/预言机底线计算/`DeLoopSimulationNotice`/`GuardFieldsGrid`）、`FlashLoopBindSection.tsx`（631 行，未配置态一键部署与 `profile.json`/手工 5 元组绑定）、`useFlashLoopConsole.ts`（1,897 行，Owner 操作台状态/独立只读 RPC 核验/防盲签与交易编排 Hook）、`PinIdentitySection.tsx`（85 行，本机 5 元组身份核对与应急恢复绑定卡片）、`QuickOpsSection.tsx`（555 行，6 张高频冷钱包快捷操作卡与离线 Safe 导出抽屉）、`AdvancedOwnerSection.tsx`（497 行，20 项高级 Owner 工具/静态护栏编辑器/RPC 更新与解绑）、`FlashLoopOwnerConsole.tsx`（414 行，已配置态主容器与金库身份网格） |

## 29 apyUSD 循环贷主网小额实盘试单：开仓与平仓闭环（R3，回滚版本 `v0.323.0`）

### 29.1 R3 变更前对齐

- **风险定级**：**R3（高风险）** — 涉及以太坊主网 `MorphoLoopVault` v2 实盘单块开仓（`executeFlashLoop`）、实盘单块平仓（`executeDeLoop`，含全平、单仓平仓、按比例/自定义部分平仓与路由选优）与 Binance `STRCUSDT` 实盘开空/平空闭环、L205 跨模块隔离锁、HTTP 鉴权边界及高风险二次确认流程。
- **用户可见行为**：
  1. **主网小额实盘开仓试单（`POST /api/apyx/flash-loop/live-test/open`，幂等操作码 `'fl-live-test-open'`）**：
     - 在已绑定主网 `MorphoLoopVault` 且不启动自动接针的 `stopped` / `paused` 态（含冷启动默认 `mode === 'observe'` 停止态）或 `running + live` 态下，允许以 `5–1,000`（`USDC` / `apxUSD`，`FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS`）小额自有本金独立发起 1 笔真实主网单块原子循环贷开仓；`running + observe` 态下拒绝（`409 observe_running`），`halted` / `pendingAutoResume !== null` / `draining` 下拒绝。
     - **严禁改变自动会话状态**：不修改 `status` / `mode` / `sessionId` / `confirmedBinanceAccountKey`，不写 `runtime_intent`，不启动区块监听或 MEV-Share 流，也不会因平时无折价在下一块自动触发策略退出；后台维护节拍仍自动以高频追踪回执终局、完成 Binance `STRCUSDT` 对冲并执行外部强平守恒对账。
     - 完整走 `forMode = 'live'` 实盘安全门禁、冷启动恢复（`bootRecovered`）、L207 磁盘钱包复验、L205 临时占号锁、跨金库遗留账本检查、单次 `confirmWallet` 与（开启对冲时）`confirmBinanceAccount` 二次确认、真实白名单路由比价（支持 `auto / paraswap / pendle / curve_ng / adapter`）、`maxBuyPrice` 链上静态买价护栏前置校验（超限时返 `409 price_exceeds_vault_max_buy` 且不污染连续回滚计数）、`eth_estimateGas` 模拟与多 Builder/私有通道投递。
  2. **主网实盘平仓试单（复用并加固 `POST /api/apyx/flash-loop/deloop`，幂等操作码 `'fl-deloop'`）**：
     - 在全部运行态（`stopped / paused / running / halted` × `observe / live`）下均支持对已有实盘仓位或金库链上抵押发起真实主网平仓测试：`confirmWallet` 硬锁为金库地址（`allowedMode = 'live'`），支持全部平仓（`closeAll`）、指定单仓平仓（`positionId`）、按比例或自定义数量部分平仓（`withdrawApyRaw` / `withdrawApy` + `repayShares`）、指定白名单路由（`auto / paraswap / pendle / curve_ng / adapter`）与仅平 Binance 空单（`forceCloseShortOnly`）。
     - 实盘平仓前补齐冷启动 `bootRecovered` 核对；手动平仓拦截正在 `hedging` 或有未结 `hedge` 开空委托的目标仓位（`409 hedging_in_progress` / `unsettled_hedges`，绝不阻塞 Keeper 紧急减仓）；校验 `withdrawApy` / `repayShares` 链上越界、路由最坏卖价 vs `vault.minSellPrice`（`409 price_below_vault_min_sell`）、金库余款补足额度（`409 deloop_topup_insufficient`）以及部分平仓后 LTV 不超过 `vault.maxLtvBps` 且超线时严格降 LTV（`409 deloop_post_ltv_exceeded` / `409 deloop_ltv_not_reduced`）；广播后立即唤醒维护轮询，确认后按比例自动平清 Binance `STRCUSDT` 空单（部分平仓后剩余仓位按既有逻辑回切 `hedged` 可继续补平）。
  3. **一体化只读预检与报价（`POST /api/apyx/flash-loop/live-test/preview`）**：
     - 零签名、零下单、零状态变更，支持 `direction: 'open' | 'close'`：
       - 开仓预检返回当前市场/本金/预算/负债余量、最优路由与预计杠杆/HF、最坏买价 vs `maxBuyPrice` 判定、开启 Binance 对冲时的预计 `STRCUSDT` 空单量与按实时规则/杠杆反推的动态最低本金 `minRequiredEquityUsdc`、保证金与 L205 状态，以及明确阻塞项与警告。
       - 平仓预检支持 `closeAll` / `positionId` / `closeRatioPct` / 自定义 `withdrawApy`+`repayShares` / `forceCloseShortOnly`，自动计算满足部分平仓安全 LTV 约束的 `resolvedWithdrawApyRaw` 与 `resolvedRepayShares`，返回最优平仓路由产出、最坏卖价 vs `minSellPrice` 判定、`allowOperatorDeLoop`/`paused` 状态、是否需要金库余款补足、平后投影 LTV 与 `STRCUSDT` 预计平空量（含小额部分平仓低于 `minQty` 的零头留待全平提示）。
  4. **前端「主网实盘试单（开仓 / 平仓闭环）」工作台（`#/apyx/flash-loop`）**：
     - 绑定主网金库后可直接展开并切换「开仓试单」与「平仓试单」，支持实时只读预检、快捷小额/比例选择、白名单路由切换与高风险二次确认弹窗（显式提示 `stopped` 态 Keeper 仅告警不自动减仓、无折价测试仓未平时切勿启动自动实盘、以及平仓确认后二次拉取 `/state` 防漂移核对）；持仓与历史表对 `< 100` 的小额本金/负债保留 2 位小数展示。
- **影响面与待改文件**：
  - 后端与安全：`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop/{types,context,wallet-rpc,pricing-gates,open-loop,exit-keeper,reconcile-tx,lifecycle}.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/http.ts`、`src/security/step-up.ts`、`src/service/cockpit-wiring.ts`。
  - 前端与离线替身：`web/src/DomainTradeRecovery.tsx`、`web/src/apyx-flash-loop-form.ts`、`web/src/ApyxFlashLoopTab.tsx`（复用现有 `.apyx-*` 样式，零内联 `style` 与严格 CSP）、`scripts/dev-apyx.ts`。
  - 测试与文档：`test/apyx-flash-loop-engine.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/security-audit.test.ts`、`test/global-risk.test.ts`、`docs/apyx.md`。
  - **保持不变**：`MorphoLoopVault` v2 链上合约字节码零变更；`FLASH_LOOP_SCHEMA_VERSION = 1` 与全部 SQLite 表结构零变更；常规自动策略 `FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc`（`[100, 1_000_000]`）、`POST /start`、`POST /trigger` 与只读令牌 403 边界零变更。
- **失败路径与回滚**：
  - 任一前置门禁（未绑定/L207 吊销/代码指纹/暂停/路由未入白名单/冷启动未恢复/本金或份额越界/`maxBuyPrice` 或 `minSellPrice` 护栏冲突/部分平仓推高 LTV/对冲低于最小量或保证金不足/L205 冲突/正在 `hedging`/参数修订漂移）均在签名前 fail-closed 拦截返回明确 `400/409/502`，不签名、不落盘在途交易、不污染 `simConsecutiveReverts`（护栏前置拦截场景）。
  - 广播结果未知或超时走既有 `fl-live-test-open` / `fl-deloop` 幂等原号查证与两阶段链上终局收敛；在 `stopped + observe` 下若实盘试单或外部强平触发熔断，`triggerHalt` 将 `halt_mode` 准确落盘为 `'live'`。
  - **回滚版本**：**`v0.323.0`**（基线提交 `cf78fd9f`，`sudo bash install.sh --version v0.323.0`）。因零合约与零数据库 schema 变更，且 `fl_commands.operation` 为开放文本列，旧版可直接接管已开出的活跃实盘试单仓位并继续追踪、平仓与平空，无需数据迁移；回滚前先等待在途链上交易与对冲单收敛。
- **本次不做（范围外）**：
  - 不修改任何链上合约或自动放宽金库 `maxBuyPrice` / `minSellPrice`（由冷钱包 Owner 自主控制）；
  - 不在 `stopped` 或 `observe` 态放宽健康因子 Keeper 自动签名红线 #4；
  - 不连接真实以太坊主网、真实私有 Builder 或真实 Binance 账户执行发单，所有开发验收均基于离线替身与单元测试完成。

### 29.2 实际落地要点

- **安全与权限边界**：`POST /api/apyx/flash-loop/live-test/open` 已纳入 `src/security/step-up.ts` 的 `EXACT_LIVE_START`（同步覆盖 `/api/trade-requests/v1/write/apyx/flash-loop/live-test/open`），`POST /api/apyx/flash-loop/live-test/preview` 维持非高风险只读预检但同样受登录态、`x-pa-executor: 1`、`exactKeys` 与只读令牌 `403` 拦截。全局紧急停止（Kill-Switch `apyx-flash-loop`）与引擎 `stop()` 会同步抢占签名前在途的 `liveTestOpen`（推进 `controlEpoch` 并触发独立 `AbortController`），若已有实盘交易/对冲落盘未决则 fail-closed 返回 `unknown`。前端开仓试单受 L216 浏览器本机 5 元组绑定门禁（`flBrowserLiveStartBlocker`）、高风险二次确认与同步并发锁保护，且开/平仓弹窗前均先刷新最新 `/state` 对齐预检快照，再在确认后复核余额、护栏与持仓防漂移。
- **引擎语义边界**：`liveTestPreview` 全链路纯只读（使用只读链上快照、只读 L205 检查与只读 STRC 采样，不改写 `latestQuote` / `onchainStatus` / `onchainError` / `l205BlockedReason` / SQLite）；`open-loop.ts` 的本地 `maxBuyPrice` 护栏前置校验限定在 `standaloneLiveTest`（含 `maxBuyPrice <= 0n` 闭环拦截），返回 `409 price_exceeds_vault_max_buy` 且不累加 `simConsecutiveReverts`；`manualDeLoop` 禁止 `closeAll` 与自定义参数混用、禁止满额撤押但未还清 `borrowShares`、且在实时刷新链上状态失败时 fail-closed 返回 `502 rpc_unavailable`；`forceCloseShortOnly` 冷启动复核在 `!bootRecovered && (bootRecoveryError || bootRecoveryPromise)` 时阻断；离线联调替身 `scripts/dev-apyx.ts` 已补齐完整 Morpho `SupplyCollateral` / `Borrow` / `WithdrawCollateral` / `Repay` 与 Vault `EquityBudgetUpdated` / `CollateralSaleSettled` / `PositionAdjusted` 回执日志，可端到端跑通开仓、对账、STRC 对冲与平仓闭环。

## 30 全工作台审计 P0/P1 加固（R3，回滚版本 `v0.326.1`）

### 30.1 R3 变更前对齐

- **风险定级**：**R3（高风险）** — 涉及循环贷急停/停机/暂停并发抢占、主网交易终局结仓与删钥/忙态门禁、热钱包 RPC/Adapter 运行态与 L207 复核、安全熔断保护、KyberSwap DSLO L205 并发配额预留以及冷钱包只读核验竞态保护。
- **用户可见行为**：
  1. **急停/停机/暂停同步抢占开仓队列**：`vaultEmergencyPause`（金库确认预检通过且为新请求时）、`pause()`（会话匹配且为新请求时）在入队 `lifecycleQueue` 前同步调用 `preemptInFlightLiveTestOpens` 并递增 `controlEpoch`；`triggerHalt` 同步中止抢占集合；`manualTrigger` 在入口同步捕获 `entryEpoch` 并登记抢占中止控制器，每次异步 `await` 后与签名前均复核代次与中止信号，阻止在途开仓绕过急停或停机。
  2. **实盘终局结仓与删钥/忙态/跨金库门禁统一**：实盘 `tryFinalizePosition` 等待关联链上交易（含 `open`/`deloop`/`operator_repay`）全部到达 `finalized` 后再将仓位转为 `closed`，并在 `runReconcileTipConfirmedFinality` 交易晋升 `finalized` 时自动触发结仓收口；`syncBenignReorgReceipt` 对未终局 `unwinding` 且原债务份额归零的仓位遭遇良性重组债务重开同样升级 `attention`；`resetWallet`、`findForeignLiveState` 与 `busy()` 统一纳入 `listTipConfirmedTxs('live')`、`listPendingTxs('live')` 与 `hedger.activeInFlightCount() > 0` 门禁。
  3. **热钱包 RPC/Adapter 运行态与 L207 复核**：`flash-loop/wallet-rpc.ts` 的 `updateWalletRpc` 禁止在实盘运行/暂停/待自动恢复/试单在途期间修改 RPC 或 `adapterAddress`（返 `409 live_running`），并在异步 HTTP/WS 链 ID 校验完成、写盘前同步复核 `!closed && !draining && wallet && walletEpoch 未变 && ensureWalletOnDisk(liveWallet)`，防止校验期已吊销热私钥被复活回写；CoW `exec/wallet-ops.ts` `updateWalletRpc` 同步拦阻实盘运行与待自动恢复态更换 RPC（保留暂停态故障切换能力）。
  4. **安全级熔断禁由连续回滚重置抹除**：`resetConsecutiveReverts` 遇 `haltKind === 'security'`（或未知熔断类型的 `halted` 态）返 `409 security_halt_active`，仅允许清理运维级 `ops` 熔断或非熔断回滚计数。
  5. **KyberSwap DSLO 实盘买单接入 L205 配额预留**：`KyberEngineHost` 暴露 `reserveOpenQuota`，由 `exec/vault-tx.ts` 接入 `l205Coordinator.reserveOpenQuota`，每笔实盘 `postOrder` 落盘前原子预留、`finally` 释放。
  6. **冷钱包 Owner 操作台只读核验单调代次**：`web/src/ApyxVaultOwnerPanel.tsx` 为 `handleVerifyReadOnlyRpc` 与 `handleLoadOnchainGuard` 维护单调递增请求代次 ref，在 RPC URL、钱包、金库绑定、离线模式切换及广播/结清时作废旧请求，并在 `try`/`catch` 均校验代次、`dialog.isAlive()`、绑定与离线态。
- **影响面与待改文件**：
  - 后端：`src/apyx/flash-loop/{lifecycle,open-loop,settlement,reconcile-tx,wallet-rpc}.ts`、`src/apyx/exec/{vault-tx,wallet-ops}.ts`、`src/apyx/kyber-engine.ts`。
  - 前端：`web/src/ApyxVaultOwnerPanel.tsx`。
  - 测试与文档：`test/apyx-flash-loop-engine.test.ts`、`test/apyx-kyber-engine.test.ts`、`docs/apyx.md`。
  - **保持不变**：零 SQLite schema 变更、零合约字节码变更、零 HTTP 路由或配置格式变更、不触碰 `src/security/*` 与 `src/service/*`。
- **失败路径与回滚**：
  - 抢占中止返回 `409 session_changed` 且不签名、不落盘 `inflight`；未终局实盘平仓保持 `unwinding` 并阻断删钥与换库，遇链重组仍按既定流程回滚至 `attention`；L207 吊销或实盘运行态改 RPC 返 `409` 不回写文件；安全熔断调用 `reset-reverts` 返 `409` 保留原熔断现场；Kyber L205 配额超限跳过该档不记 API 故障、异常必在 `finally` 释放预留。
  - **回滚版本**：**`v0.326.1`**（基线提交 `3729d78e`，`sudo bash install.sh --version v0.326.1`）。停盘并等待在途及未终局交易收敛后可直接回退，无需迁移数据或改配置。
- **范围外事项**：不修改 `src/security/step-up.ts` 白名单、不修改 `src/service/*`、不连接真实主网或实盘账户。

## 31 Morpho REST Read API 迁移（2026-12-19，R2，回滚版本 `v0.328.2`）

- **背景与范围**：Morpho 官方将于 `2027-01-31` 退役 `blue-api.morpho.org/graphql`。本批将 `apyx` 与 `cap-yt` 的外部 Morpho 市场发现统一迁移至官方 REST Read API（`https://api.morpho.org/v0`），共享零依赖客户端 `src/eth/morpho-rest.ts`。
- **实际落地**：
  - `src/apyx/morpho.ts` 委托 `createMorphoRestClient`，对已具备新鲜 `onchain_irm` 的核心两池通过 `skipStateMarketIds` 跳过冗余 `/state`；开启 `skipEmptyUnlistedCache` 对非核心空未收录池做 5 分钟缓存（`feed.ts` 手动刷新 `refreshNow` 透传 `bypassEmptyCache: true`）。
  - 市场来源枚举与字段更新为 `source: 'onchain_irm' | 'rest' | 'onchain_fallback'`、`borrowApySource: 'onchain_irm' | 'rest' | null` 与 `discoveryComplete` / `discoveryError`；前端 `web/src/ApyxPage.tsx` 扩展池标签由 `GraphQL` 更新为 `Morpho API`，告警文案更新为 `Morpho REST`。
  - **保持不变**：`src/apyx/exec/*`、`src/apyx/flash-loop/*`、链上核心两池 `Multicall3 + AdaptiveCurveIrm + Oracle.price()` 主供数与实盘路径、SQLite schema、配置及 `install.sh` 均零改动。
- **回滚版本**：**`v0.328.2`**（基线提交 `5a4372a7`），无数据或配置迁移，可无损回滚。

## 32 循环贷平仓试单预检与 Morpho 估值时效（#247、#264，R3）

- 平仓试单在申请预检前记录金库、市场、钱包、对冲账户、配置版本、会话、模式、实盘持仓及链上抵押和借债份额。读取缓存、获取新预检、同步状态和确认后复查时均须匹配。25% 和 50% 按整库抵押或指定仓剩余抵押与整库抵押的较小值，用链上整数单位核对撤押量。状态变化、同步失败或切页时丢弃旧结果，重新预检前不提交。
- Morpho API 缺价时，apxUSD 和 apyUSD 只允许用本轮有效的 RPC 价格估值，沿用其独立采样时间。RPC 失败或过期时撤下依赖该报价的美元值，保留 REST 数量、利率及其独立有效的美元估值。保留 RPC 错误提示和告警保护。
- 涉及 `web/src/ApyxFlashLoopTab.tsx`、平仓预检纯函数、`web/src/ApyxPage.tsx`、`src/apyx/{feed,morpho,model}.ts` 及对应页面、采集和浏览器替身测试。沿用现有页面、确认弹窗和编号请求。范围外包括执行器、自动开平仓、合约、共享 Morpho 客户端、凭据及数据库结构。
- 回滚前停止新试单，核清在途链上交易和 STRC 委托，按原流程切回 `v0.358.0`（`e77e1a26`），无需迁移配置和数据。旧版仍有上述风险，回退后避免使用比例试单及 RPC 异常时的美元估值。

## 33 Kyber 零余量尾笔重组后的撤单核验（#279，R3）

- 挂单已有未终局的部分成交，未够确认数的零余量尾笔随后重组消失。若最终块协议余量 `remainingRaw=1`、规范成交不足且缺少撤单证据，按原单补扫完整有效期。完整补扫仍缺证据时停机转入待核，保留未决成交、零余量提示及已有对冲。
- 范围限于 `src/apyx/kyber-engine.ts` 与 `test/apyx-kyber-engine.test.ts`。以 SQLite 文件和链上日志替身核验重启续扫、读取失败、迟到规范撤单和对冲次数。已存在规范撤单但撤前余量冲突时，先按撤单所在块执行有界补扫。仍有冲突则保留对冲并转为待核，禁止普通补扫循环抢占。普通补扫不得充当缺撤单证明，不改变合约、账户、下单、撤单、对冲规则或库结构。
- 失败时保留原单并等待核实，不能凭孤块或超时结清。回滚前停发新单，按原号核对链上成交、撤销和 STRC 对冲，保留未决账本，按原流程回到 `v0.358.0`（`e77e1a26`）。回退后需人工跟踪该类缺证据订单。
- 离线复现中，原逻辑在块 4999 部成并已对冲、块 5000 零尾笔重组后，重启再轮询五次仍为 `partial`。修复后优先排 `forMissingCancel`，中断续扫未完成时保留原进度。补扫完成仍缺证据仅停机一次，迟到规范撤单核清后原单结清，原有对冲不重复执行。没有未终局成交的孤块尾笔到期后也交给撤单核验，待核订单复用同一补扫证明。

## 34 比例试单的后端快照复核（#247 增量，R3）

- 页面确认后读取的 `/state` 可能仍是引擎缓存。比例预检返回与会话、配置、钱包、对冲账户、链上抵押与借债份额、持仓、比例、路由及解算数量绑定的摘要。页面按原编号携带比例和摘要。后端强制刷新后核对，交易规划结束、签名前再读链上现场复核。
- 涉及 `src/apyx/http.ts`、`flash-loop-engine.ts`、`flash-loop/{types,context,pricing-gates,lifecycle,exit-keeper}.ts` 与快照校验、`web/src/ApyxFlashLoop*` 及对应引擎、页面、浏览器测试。摘要用于识别过期预检，不作为身份或资金授权凭据。固定数量平仓、全平、仅平空、自动执行、合约和存储保持兼容。
- 预检摘要缺失、快照或数量变化、重读失败均中止比例操作，既不签名也不广播，等待用户重新预检。回滚至 `v0.358.0` 前先停发，按原号核清在途与对冲，保留现有账本和配置，回退后暂避比例试单。
- 实际通过 `flash-loop/close-preview.ts` 生成 `closeSnapshot`，比例平仓写入带 `closeRatioPct` 和 `expectedCloseSnapshot`。离线 HTTP 回放中，抵押由 100 增到 200、页面缓存仍为 100 时，原 25% 请求返回 `409 close_preview_changed`，没有广播或在途交易。模拟阶段借债份额改变及 RPC 失败同样中止，同源 50% 预检按原号重放未重复提交。

## 35 CoW 近期订单最终性证据展开与循环贷确定性金额不变量回归（#153、#195，R1）

- **CoW 近期订单只读证据展开（#153）**：不新增 HTTP 路由、不改库表结构、不放宽只读令牌白名单（`readTokenApyxExecView` 仍仅投影 `activeOrders` 白名单且不暴露 `recentOrders` 或最终性证明字段）。仅在 `ApyxCowOrderRecord`（`src/apyx/exec-types.ts`）补齐 3 个已落盘可选只读字段（`finalizedProofVersion`、`finalizedBlockHash`、`finalizedAnchorHash`），由 `src/apyx/exec-store.ts` `mapCowOrder` 读出；在 `web/src/ApyxTradeTab.tsx`「最近 CoW 订单」表复用 `ApyxHistoryTab.tsx` 的行内展开模式，纯只读展示 `validTo`、`rolloverState`、`provisionalState/BlockNumber/BlockHash/SellRaw/BuyRaw`、最终证明版本与状态块/规范锚哈希、`accountedApxRaw` 与待认领差额、关联 `positionId`（未落盘字段明确标「未留存」，严禁凭现状推造证明或提供放行/重试按钮）。
- **循环贷确定性金额不变量回归（#195）**：新增纯离线回归 `test/apyx-flash-loop-math-invariants.test.ts`（内置固定版本与 mulberry32 种子生成器，另建独立样本集、不冒充历史未归档探针），CI 默认对 6d USDC 与 18d apxUSD 各跑 500 组确定性样本（支持 `APYX_MATH_INVARIANT_SAMPLES=5000` 扩展至各 5,000 组），以独立 BigInt 不等式校验 `planFlashLoopSizing`、`solveOptimalFlashLoopSize`、`verifyQuotePostLtvAndDiscount`、`computeBuyPrice1e8` 与相邻 1 wei / 报价重算 / 存量超线小额修复边界，失败时输出可重放最小 JSON 向量。

## 36 MEV-Share 确定性拒收归类、循环贷多 RPC 主网准入与 WAL 上限加固（R3，回滚版本 `v0.392.1`）

### 36.1 R3 变更前对齐

- **用户可见行为**：
  1. **MEV-Share 应用层确定性拒收不再误挂在途或误发故障告警**：开启 MEV-Share 同块反跑提交私有 `mev_sendBundle`（`canRevert: false`）时，若 Flashbots Relay 返回 HTTP 200 JSON-RPC 应用层确定性拒绝（如 `-32000` `"simulation failed: execution reverted"` / `"bundle reverted"` / `"Target block is in the past"` / `"invalid bundle"`），统一复用 `isDeterministicBuilderRpcReject` 归类为 `'rejected'`，不再误判 `'unknown'` 导致从未进入公开内存池的私有 Bundle 阻塞热钱包 Nonce 或误报 `apyx-fault`；含 `"already known"` / `"nonce too low"` 等不确定措辞的响应严格保持 `'unknown'` 走链上原号对账。
  2. **循环贷多 RPC 故障转移补齐 L223 第一层主网端点准入与防毒化**：`createFailoverFlashLoopRpc` 对未准入端点同批校验 `eth_chainId === 0x1` 与以太坊主网核心合约非空代码，且凡批内包含 `eth_chainId` 时须先确认链编号等于 `0x1` 后才允许更新 `highWatermark`。网关或代理错配返回他链（如 Base `0x2105` / Arbitrum `0xa4b1`）或无主网核心合约的节点立即进入 `cooldown` 并自动切换至健康主网备用节点，外链高块号绝不毒化高水位或锁死健康因子 Keeper。
  3. **SQLite WAL 日志尺寸上限**：`apyx.sqlite`、`apyx-exec.sqlite`、`apyx-flash-loop.sqlite` 打开连接时统一设置 `PRAGMA journal_size_limit = 67108864`（64 MiB），限制检查点后 WAL 文件膨胀。
- **影响面与待改文件**：
  - 代码：`src/eth/mev-share.ts`、`src/apyx/flash-loop-wallet.ts`、`src/apyx/{store,exec-store,flash-loop-store}.ts`（后三者仅补 `PRAGMA journal_size_limit = 67108864`）。
  - 测试与文档：`test/chain-quant-audit-fixes.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`docs/apyx.md`。
  - **保持不变**：零 SQLite 表结构或版本号变更、零合约字节码变更、零 `config.json` / `secrets.json` / 钱包文件契约变更。
- **失败路径与回滚版本**：
  - 全部配置节点均非以太坊主网、缺少主网核心合约或不可达时 fail-closed 抛出 `RpcTransportError` 拒绝读取/签名；Relay 返回超时、5xx/429 或不确定措辞时继续保持 `'unknown'` 保留在途对账。
  - **回滚版本**：**`v0.392.1`**（同时 100% 无损兼容 `v0.391.2`）。因零库表与配置契约变更，停盘并核清在途链上交易与对冲委托后可直接回退，无需任何数据迁移。
- **范围外事项**：不修改链上合约、`src/apyx/wallet.ts`、前端页面 `web/src/**`、全局风控或真实主网/交易所连接（全程离线替身验收）。

### 36.2 实际落地要点

- **MEV-Share 确定性拒收对齐（`src/eth/mev-share.ts`）**：`submitMevShareBackrunBundle` 的 `rpc_error` 分支改为 `isDeterministicBuilderRpcReject(resp.code, resp.message) && !UNCERTAIN_MEV_SHARE_ERR_RE.test(resp.message)`，使 `-32000` `"simulation failed: execution reverted"` / `"bundle reverted"` / `"Target block is in the past"` / `"invalid bundle"` 在 Apyx 循环贷与 MEV 反跑两侧均统一返回 `disposition: 'rejected'`，而 `"already known"` / `"nonce too low"` / `"replacement transaction underpriced"` 及 `-32603` 保持 `'unknown'`。
- **循环贷多 RPC 第一层主网准入与防毒化（`src/apyx/flash-loop-wallet.ts`）**：`createFailoverFlashLoopRpc` 为每个端点维护 `mainnetAdmitted` 状态（在重置水位或任一冷却切换时清零重验）；首次请求/批量调用及 3+ 节点冷启动同伴探测均同批核验 `eth_chainId === 0x1` 与主网核心合约（`apyUSD`、`MorphoBlue`）非空代码，且批内显式 `eth_chainId` 先于块头检查与 `recordHighWatermark` 执行，杜绝外链块高毒化 `highWatermark`。
- **WAL 尺寸限制**：`src/apyx/{store,exec-store,flash-loop-store}.ts` 均已在建连初始化 SQL 中加入 `PRAGMA journal_size_limit = 67108864`。
