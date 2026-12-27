# 链上、资产与绩效审查（2026-12-28）

此记录从初查版本开始，文件位置按当时源码标注。提交号指向本批交付历史。最终基线、回滚版本 `v0.401.0`、跨批复核和平台验收见[总记录](2026-12-28-platform-wide.md)。

基线 `018fd29b`，本次回退 `v0.401.0`。Apyx 为 R3，Cap YT、绩效和资产读取为 R2。Apyx 前两批见 `281cdeed`、`b53676d4`，首审修复见 `0e25671d`、`d70f0c11`、`e1c7fb7b`。Cap YT 见 `e07e44fc`，绩效见 `757d3c00`，资产时钟见 `0b6ded49`。执行器回退前先停止新委托，备份账本并逐笔核清现货、链上交易、STRC 在途及残仓。旧版不识别待核下限与冻结标记，有未决单时禁止回退后继续自动发单。本专项无表结构、配置或合约迁移。独立审查、版本与 CI 由平台批次统一留痕。

## 入口与证据

| 模块 | 页面、接口与后台路径 | 核对重点及结果 |
| --- | --- | --- |
| Apyx 监控 | `#/apyx` → `/api/apyx`、`history`、`alerts` → `feed.ts`、`backfill.ts`、`store.ts` | 即时 CR 参考轮次、行情时效、历史空洞与独立告警；与执行分离 |
| CoW、Kyber | 成交及持仓 → `/api/apyx/exec/*` → `exec/cow-reconcile.ts`、`kyber-engine.ts` → `exec-store.ts`、`hedger.ts`、`strc-order-evidence.ts` | 签名订单钱包与 UID、整仓成交、重组后对冲归属、GTX 中止和查无、读取故障、原号冲突，见 A1、A2、A4、A5、A7 至 A10 |
| 循环贷 | `/api/apyx/flash-loop/*` → `open-loop.ts`、`exit-keeper.ts`、`reconcile-tx.ts` → `flash-loop-store.ts`、`flash-loop/hedger.ts`、`strc-order-evidence.ts` | 抵押、借款、净售出及分摊、同账户他仓预留、校时二次发送、原号恢复，见 A1 至 A10 |
| Cap YT、主力充币 | `#/cap-yt`、`dump` → `/api/cap-yt`、`history`、`cost-basis`、`hedges/save` → `feed.ts`、`store.ts`、`model.ts`、`interest*.ts`、`dump-*.ts`、`asset/cap-history.ts` | 官方已分配、底息、现金、持仓币种与字段完整性、卖出和持有情景、告警窗口、只读汇总和日报，见 C1 至 C3 |
| 链上折价 | `ChainArbPage`、`ChainArbScan` → `/api/monitor/perpetual/chain-arb*` → `service/chain-arb-ledger.ts`、`chain-arb/estimate.ts`、`scan.ts`、`background.ts` | 同链同合约、充值最低量、转账实收、买盘深度、最小公倍步长、整笔成本与往返手续费。只读测算 |
| MEV 与远端 Worker | `#/mev` → `/api/mev/live/{start,stop}` → 本机引擎或 `service/mev-remote.ts` → `mev-worker/server.ts` | 会话变更、心跳与完整状态分离、同 nonce 预留、原哈希结清、跨日费用。MEV 对统计的影响见 M1、M2 |
| 资产、持仓、成交 | `AssetPage`、`AssetPositions` → `/api/asset/{positions,fills,period}` → `asset/positions-*.ts`、`fills-*.ts`、`history-cache.ts` | 只读权限、合约乘数、结算币、快照采样时间、历史分段与跨重启覆盖，见 S1、S2 |
| 绩效与执行质量 | `#/analytics` → `/api/analytics/{overview,attribution,execution,export}` → `service/analytics` | 统计时间、净值缺口、已结清与模拟隔离、费用缺失及过期来源 |
| 外部与链上套利统计 | `ExternalArbPanel` → `/api/analytics/external-arb`、`sync` → `external-arb/{sync,store,attribution}.ts` | 交易所历史游标、观察钱包与自动化排除、关联成本、利息与桥接多链证据 |

## 已复现与处理

编号按独立根因计数，同一流程在两套引擎出现只计一次。位置以修复前提交及函数为准。

| 编号 | 触发、位置与影响 | 处理及复现证据 |
| --- | --- | --- |
| A1 P0 | `src/apyx/hedger.ts:1231`、`flash-loop/hedger.ts:1103` 校时、保证金或盘口等候后未重验账户与报价，20,001 ms 后两侧各向替身发出一笔旧价委托 | `currentStrcSnapshot` 在落盘发送前重验原时刻，过期阻止下发，保留未决原号。共享 STRC 测试逐侧断言零发单 |
| A2 P0 | 两侧 `verifyZeroImpactOnAccount` 在连续查无后采信发单前的旧空快照，重启误结一笔原委托 | 后置账户证据须来自最后查单之后，旧快照继续待核。替身切换至本轮新鲜完整核验后才允许原流程结清 |
| A3 P0 | `src/apyx/flash-loop-store.ts:1317` 持仓更新失败与受理单号一起回滚。重启后查无且净仓尚未更新，误判未创建 | 独立保留原账户原单号。临时 SQLite 触发器中断持仓写入，重开后按交易所原号补记 500 × 0.8 ÷ 100 = 4 STRC，重复核查不增加仓位 |
| A4 P0 | `281cdeed` 的 `hedger.ts:1453`、`flash-loop/hedger.ts:1372` 只采信撤单终态。中止时若创建应答丢失，撤单后查单未定会丢掉已受理编号，静置部分成交也会漏记 | 两侧保留非终态编号与成交下限。替身按恢复前 0 或 1、补撤 1.5、最终 2 STRC 回放，净空 8 + 4 − 2 = 10，不重发。公共连接器零量撤单复查单列于交易执行批次 |
| A5 P0 | `hedger.ts:761,1242`、`flash-loop/hedger.ts:459,1118` 只按本机接收时刻计龄。交易所已延迟 20,001 ms，或延迟 19 秒后再校时 2 秒，仍会向替身发单 | 共用 `checkedStrcBook` 和 `currentStrcBook`，读取和临发都校验本机时刻与源、本机时刻中的较早者。20 秒边界仍发送，单独账户过期也阻断 |
| A6 P0 | `flash-loop-store.ts:679` 校时重试时只检查发送中状态和仓位账户。两次 `beforeSend` 间插入原号或已入账部分成交，仍将同一委托重新发送 | 原子更新须原号为空、成交为零且无待核标记。两例发送次数由 1、3 降至 0，首个时标、原号与累计保持不变。无新证据仍按原意图校时一次 |
| A7 P0 | `hedger.ts`、`flash-loop/hedger.ts` 的普通、中止和恢复撤单及原号查询把异主视作暂时无结果。零成交撤单取得首号后再查出另一客户委托，会遗失受理证明，或自动重查。旧时标正量可能被后续零量或低累计推翻 | 查撤前绑定原账户、原仓与首号。首笔非终态、撤单回调和原号查询分别保留最高时标与最高累计。旧报的 2 只抬高待核下限，更新时标后又见更旧 3 时下限升至 3，不能按较新 2 清账。两次重启后同号 3 才计账一次。异主跨重启冻结，禁止自动查撤、判未创建和重发 |
| A8 P0 | `e1c7fb7b` 的 `strc-order-evidence.ts:106–124,145–167` 在拿到首号后又先读原行和元数据，若单次读失败，首号与冻结均可丢失。保存编号、下限也曾分别提交 | 以发单意图或查撤前的可信原单先验回报。一次短事务内重读原行与下限并同时写首号和新证据。事务失败退出后独立写冻结元数据和原行。两侧三入口分别注入 `getHedge`、`getMeta`、`setMeta` 故障，断言写元数据失败时编号也回滚，再独立保存冻结。重启后无自动查撤或重发 |
| A9 P0 | `e1c7fb7b` 的 `hedger.ts:1331,1752`、`flash-loop/hedger.ts:1237` 首次发单直接返回终态时只提前保存编号。持仓事务失败后，重启可由更旧终态或较低累计误清账 | GTX、IOC 和市价首次回报统一先留证，再在持仓事务内核对原号、时标和累计。两侧均用触发器模拟首报 4 STRC 后持仓事务失败。查无、早 1 ms 的 4、较新的 0 及 2 均保留待核。新鲜 4 只入账一次并清掉元数据。首号 507 与回报 508 冲突时冻结 507 |
| A10 P0 | `113f316d` 的 `strc-order-evidence.ts:115–157` 提前保存原号与下限。若该事务失败，`hedger.ts:1328,1943` 和 `flash-loop/hedger.ts:1136,1461` 可跳过原有 GTX 尽责撤单，留下盘口活动委托。扩围 460 项中 459 项通过，`test/apyx-l205-hedger.test.ts:1732` 失败，单独运行同样失败 | 证据读写失败立即停机告警并独立冻结。只在本次首次回报或原单查询核准活动 GTX 后，再核对同账户、同仓、同首号和同客户号，使用独立 3 秒信号尝试保护性撤单一次。原号冲突、异主、临发冻结变化均不发送。撤单回报仅更新冻结的证据下限，不结清。重启无自动查撤和重发 |
| C1 P1 | `src/cap-yt/model.ts:599` 持仓返回 CAP 币额却直接作为美元。原 OKX 样例在 0.04 美元时将 50 CAP 浮盈报为 50 美元 | 核对名义与浮盈各自币种。50 CAP 正确折算 2 美元，反向币值 25,000 CAP 折为 1,000 美元，负值保号，缺价或未知币种不填美元浮盈 |
| C2 P1 | 同文件 `buildCapYtSnapshot` 对部分已知值求和，缺手动开价仍输出其余仓的 0.06 作为整仓均价，浮盈流入日报 | 按列要求来源和明细完整，单列缺失不影响独立可核字段。保持原情景按现价估值与实际锁定利润分离 |
| C3 P1 | `9face257` 的 `src/cap-yt/model.ts:736–741,759–767,920` 和 `feed.ts:945–956` 只在余额预测时核对全网资格。同一期两户各有 1,200 万合格 YT，全网 2,000 万，旧逻辑按 120% 外推。覆盖率、只读投影、日报与历史都可误报完整，实测历史累计为 206,737.59 CAP | 合计超过全网或分母异常时不外推，逐户各保留官方 10 万 CAP。覆盖率、只读累计、日报累计和历史累计留空。`store.ts:346` 同桶撤下旧累计，不回填旧桶。1,200 万加 800 万恰为 100%，仅 RPC 失败时官方奖励可核，余额预测仍为空 |
| M1 P1 | `src/service/mev-remote.ts:318` 在失联后保留旧画面，`analytics/pnl-attribution.ts:902` 和 `execution-quality.ts:634` 仍以旧成交计算当前收益与订单数 | 两表共用快照检查。断联、不兼容、过期降级逐项验证，计入缺失来源且保留已启用标记。有效本地与在线快照仍正常参与统计 |
| M2 P1 | `src/service/analytics/pnl-attribution.ts:956` 将缺失的 Gas 和贿赂计作零。利润 10 美元、贿赂 0.002 ETH、Gas 未知时原报净利 10 美元且胜率 100% | 以每 ETH 3,000 美元核算，独立可知毛利 16 美元，净利和胜率留空。若只缺贿赂但 Gas 是 0.001 ETH，可知净利 7 美元。覆盖回滚、负额、无效字符串与明确零额 |
| S1 P1 | `src/asset/positions-service.ts:501,513,630` 和 `fills-service.ts:388,395` 只比较采样年龄上限。系统时间回拨一小时，内存持仓、每日快照与成交均被当作实时数据，刷新跟随旧时钟停滞 | 拒绝负年龄作为新鲜证据，只读快照不发请求。主动读取合并在途刷新，原服务退避仍生效。虚拟时钟先见两处错误的 `live`，修正后保留旧时刻标 `stale`，确认新空仓并验证成交失败后一分钟再恢复 |
| S2 P2 | `3cd2621d` 的 `src/asset/fills-service.ts:130,154,170–178,342` 遗漏了拒权和恢复失败缓存的退避起点。T 时失败，T 加 1 秒重启恢复后回拨一小时，刷新仍需等到原 T 加 60 秒 | 写入和恢复沿用 `updated_at`。重启后回拨到 T 加 0.5 秒仍等待，早于 T 时立即重新核权。拒权与后续离线均按当轮起点退避，复核成功前没有历史读取或旧明细泄露 |

## 检查边界

Windows 原生 Node.js 24.22.1，均使用隔离 SQLite、虚拟时钟与本地替身，并发上限 2。未接入真实交易账户、主网 RPC、付费接口、真实 Worker 或服务器，未运行探针、凭据桥、服务入口或 WSL。页面路径为代码追踪，本专项未执行浏览器验收。测试通过不证明真实场所成交、资金划转、重组或生产限频行为。

- A1 至 A3 在修复前 5 例均失败，`node --test --test-concurrency=2 test/apyx-shared-strc.test.ts test/apyx-l205-hedger.test.ts test/apyx-flash-loop-engine.test.ts test/apyx-exec*.test.ts` 修复后 352 项通过。
- A4 增量在修复前 4 例均失败，修复后 `node --test --test-concurrency=2 test/apyx-shared-strc.test.ts test/apyx-l205-hedger.test.ts test/apyx-flash-loop-engine.test.ts test/apyx-exec*.test.ts test/apyx-kyber-engine.test.ts test/apyx-kyber-ledger.test.ts` 414 项通过。与 A1 至 A3 回归有重合，不累加。
- A5 延迟盘口的 4 条失败断言、2 条精确边界对照及 2 条原有等待过期回归通过，另补两侧仅账户过期而盘口仍新的独立断言。A6 校时重试修前 2 条失败，修后连同无新证据对照 3 条通过。
- A7 首批 12 条失败断言修正后通过，扩展 2 条 IOC 旧报和 2 条异主现场读失败回归。扩大检查揭示 3 处测试替身错报原号，另 1 处故障场景跳过原单落盘。按真实顺序修正替身，保留原断言，针对性检查 41 项通过，`e1c7fb7b` 复跑 A4 命令 439 项通过。
- A8、A9 在 `e1c7fb7b` 的 22 项场景均失败。`113f316d` 修复后 `node --test --test-concurrency=2 --test-name-pattern='首个终态成交事务回滚|取得首号后|首次终态与已知' test/apyx-shared-strc.test.ts` 22 项通过。单次故障不代表存储介质整体不可用。若两条冻结写入都失败，只能依靠当前进程的冻结与告警，人工核对前不得重启自动交易。
- A10 保留 `test/apyx-l205-hedger.test.ts:1732` 原断言。新增两侧 14 个场景，修前 12 项失败，2 项异主对照通过。`e557651b` 修复后，先单独运行 `node --test --test-concurrency=1 --test-name-pattern='对冲核查路径.*reconcileUnknownHedge' test/apyx-l205-hedger.test.ts` 通过，再运行 `node --test --test-concurrency=2 test/apyx-shared-strc.test.ts test/apyx-l205-hedger.test.ts`，96 项全部通过。活动单原报累计 1，撤单零量时标加 2 ms，复查累计 2 早 1 ms。最终冻结保留加 2 ms 和累计 2，账本入账量仍为 0。此次未重复执行扩围组。
- C1、C2 两条基线断言失败，修复后 `node --test --test-concurrency=2 test/cap-yt*.test.ts test/research-quant-audit-fixes.test.ts` 117 项通过。
- M1、M2 两条基线断言失败，修复后 `node --test --test-concurrency=2 test/analytics*.test.ts test/mev-engine.test.ts test/mev-worker-remote.test.ts test/mev-stop-receipts.test.ts test/mev-backrun.test.ts` 278 项通过，包含外部套利历史回补与权限切换。
- S1 两条基线断言失败，修复后 `node --test --test-concurrency=2 test/asset-positions*.test.ts test/asset-fills.test.ts test/asset-performance-metrics.test.ts test/asset-withdrawals.test.ts test/asset-daily-changes.test.ts test/asset-cash-flows.test.ts` 269 项通过，覆盖历史成交去重、权限撤销、持仓回放、月度收益与现金流。
- 二审增量 C3 的 4 项、S2 的重启与拒权 2 项均先复现失败，未重启对照通过。修复后 `node --test --test-concurrency=2 test/cap-yt*.test.ts test/research-quant-audit-fixes.test.ts test/asset-fills.test.ts test/asset-positions-service.test.ts` 235 项全部通过。时钟回拨使用注入时钟，重启为重建服务并复用隔离 SQLite，未调整系统时间。
- 补充核对链上报价、账户充值证明、扫描预算与行情失效、预言机回补、Kyber 链上最终性和循环贷数学边界。执行 `node --test --test-concurrency=2 test/chain-arb*.test.ts test/apyx-backfill-budget.test.ts test/apyx-kyber-finality.test.ts test/apyx-flash-loop-math-invariants.test.ts` 141 项通过。
