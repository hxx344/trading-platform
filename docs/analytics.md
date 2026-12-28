# 策略级归因分析、组合绩效与统一执行质量（`#/analytics`，R3，回滚版本 `v0.334.2`）

## MEV 账单与远端快照（2026-12-28，R2，回滚 v0.401.0）

- `src/service/analytics/{types,pnl-attribution,execution-quality}.ts` 共用远端状态检查。失联、协议不兼容或完整快照过期时，在归因与执行质量中保留已启用标记，将 MEV 列入缺失来源并撤下旧数字。完整快照仍有效的短暂降级不受影响。
- Gas 缺失时费用、净利和胜率留空，可独立计算的毛利仍展示。成功回执只缺贿赂金额时毛利与费用留空，已扣贿赂的链上利润仍可减去已知 Gas 计算净利。明确的零金额不要求现价。
- 仅调整只读统计与导出。交易、回执同步、Worker 协议和原账本均不变。回退后需注意失联缓存及缺费旧记录可能高估净利。

## 钱包起点回补与 Apyx 成本重算（2026-12-26，R2，回滚 v0.388.1）

- 绩效归因从钱包最早的相关历史重采 Ethereum 流水，核对 BSC 对端。统计时段只筛选入账事件。交易所的可用历史和钱包分开提示。保留现有 React 卡片、同步进度表和本地导出，1280 与 390 宽度用替身页面核对，无新增浏览器外连。
- 旧版本对每个钱包合并稳定币净收付，清偿后的转出也能继续增加利息。改按 Morpho Blue 主网 apyUSD / USDC 市场的借还事件、钱包和份额核算，未闭合或证据不足的周期不出具利息。按管理合约和 NFT 关联 LP 调整，跨链需用同钱包的 CCIP 双边交易核对，转移本身不确认利润。
- 涉及 `src/service/analytics/external-arb/` 的只读同步、隔离库、归因及类型，`export.ts`、`web/src/analytics/` 和相关测试。重采使用独立证据与进度，首次请求量增加，分页未完、限流和读源失败保留待核。旧缓存不得充当事件凭据。只对已授权的观察范围查询，不改变执行、账户授权、交易所限制、交易库或服务器配置。
- 升级后自动或手动同步都会启动。以太坊按地址从区块 0 升序读普通交易、代币及 NFT 转移，取共同安全边界，每轮最多 64 笔 LP 回执。后续从安全块续读或重放末尾 20 块。钱包首次活动以读到的最早记录为准。各来源进度见「观察地址与同步」。`wallet_events_v2`、`wallet_first_ms` 与旧库的时间窗口分开，新采集不把旧版起点 0 当作完整证据。下文按 365 天回补的旧流程对交易所仍有效。
- 续读按数据源、区块和原始流水核对出现次数。同一交易的序号与方法选择器单独记录，缺省可补，已有值互相矛盾就保留原进度。普通交易的方法由有效的 methodId 或 input 前四字节识别。补齐只作用于账本投影，不改写原始流水。仅提交区间要求同块多笔的顺序完整。未提交区间曾经看到的流水需在提交前逐笔重新核对，包括跨过多轮 LP 回执预算的记录。
- [Morpho 事件定义](https://github.com/morpho-org/morpho-blue/blob/main/src/libraries/EventsLib.sol)决定借款人字段。按区块、交易和日志序号重放 Borrow、Repay，命中清算、超额归还份额、自动化归属冲突或缺失必要证据时保留待核。页面借还卡只算 USDC 市场，展示最近 50 个结清或在途周期。整周期的利息归入结清时段。旧净收付、存取款及本金不再作为利息。未接入实时负债。
- [Apyx 合约](https://github.com/apyx-labs)与 sUSDat 使用合约地址白名单。以太坊有跨链记录时，按钱包从 [BNB Chain 地址历史](https://github.com/EverexIO/Ethplorer/wiki/Ethplorer-API#get-address-history) 找交易编号，核对 BSC 回执与 [CCIP 成功消息](https://docs.chain.link/ccip/tools/api/get-messages)。同钱包、双端交易和原始数量必须唯一匹配，兑换使用钱包实际增减。结转额逐次累计，往返各算一笔，桥接本身不产生利润。BSC 未折算 BNB Gas。多币混合、不同钱包、数量不符、第三链及非 CCIP 桥继续隔离。接口限流或不可用时自动重试。
- V3/Pancake 取管理器事件中的 NFT 编号，V4 取 PositionManager 的 ModifyLiquidity 事件 salt。能确定仓位和流动性份额的部分撤回按比例转出本金，多仓、未计价或成本不全保留待核。可按原流程退回 v0.388.1，旧程序忽略新增证据，旧版估算利息不应用于对账。

## 外部套利期现净利校准、全子号树合并、马丁挂单标注与 Variational 结算池自动发现（2026-12-25，R3，回滚版本 v0.385.0）

针对外部观察钱包归因在链上实证中暴露的会计幻觉与跨所盲区（Hyperliquid 期现单腿 `perpAllTime` MTM 虚高、80+ 子账户与 Lighter `2^48 - k` 子号分片藏雷、Lighter `staking_pnl` 质押币价波动混入交易收益与公开池 TVL 字段语义差异、`openOrders` 隐藏马丁格尔接刀梯队、以及 Variational 专属 EIP-1167 `SettlementPool` 跨所资金流漏配），实际落地做法与边界如下：

- **用户可见行为与实际落地做法**：
  1. **Hyperliquid 期现合并净利校准、全子账户树合并与 `frontendOpenOrders` 马丁风险标注（`hyperliquid-sync.ts`、`attribution.ts`）**：
     - 对观察 `0x` 地址自动遍历 `subAccounts` 全树（上限 128 子账户）+ 主/子账户 `clearinghouseState`（主盘 + `xyz`/`io`/`para` 全 HIP-3 子盘）、`spotClearinghouseState` 与 `frontendOpenOrders`（精确剔除 `reduceOnly === true` 止盈止损单，30 分钟节流，后续轮次遇 HTTP 429 或超时严格置 `calibrationIncomplete` L093 告警，与 ANT/Apyx 主归因流故障隔离）。
     - `ExternalArbReport.calibration.hyperliquid[]` 并列输出 `portfolio.allTime`（现货 + 永续合并真实净收益）与 `perpAllTime`（单边永续 MTM），自动识别 `Spot-Perp MTM Illusion`；现货估值按 `spotMetaAndAssetCtxs` 的 `ctx.coin === pair.name` 匹配 canonical USDC 交易对现价，并结合 `userAbstraction` 在 `unifiedAccount` / `portfolioMargin` 模式下剔除主站与各 HIP-3 子盘重复回显的共享现货抵押品；按 `potentialLeverage = (实仓 USD + 非 reduceOnly 挂单 USD) / 净值` 分级标注马丁挂单风险（`> 1.25x` `watch`、`> 3.0x` `critical`，展示挂单张数与倍数，对外仅输出脱敏地址）。
  2. **Lighter 全子账户树（`2^48 - k`）合并与 `trade_pnl` / `staking_pnl` 剥离（`lighter-sync.ts`）**：
     - 通过 `/api/v1/account?by=l1_address&active_only=false` 展开主号与全部 `2^48 - k` 子号合并净值与持仓，识别「主号盈利、子号藏亏」；全历史校准查询 `/api/v1/pnl` 固定 `start_timestamp=0` 以保留短窗口前已爆仓停用子号的历史亏损，并将序列拆分为 `trade_pnl` 与 `staking_pnl`；公开池（`account_type = 2/3`）按 `(trade_pnl + trade_spot_pnl) - (inflow - outflow)` 还原累计净利；硬编码剔除零地址 `0x0000000000000000000000000000000000000000`。
  3. **Variational（`Omni`）EIP-1167 `SettlementPool` 自动发现与跨所资金流闭环（`variational-pool-sync.ts`）**：
     - 读取 Arbitrum `Settlement Pool Factory`（`0x0F820B9afC270d658a9fD7D16B1Bdc45b70f074C`）的 `PoolCreated`（`topic0 = 0x0b33722e...`，兼容 5-word 与索引两种布局，有界区块窗口与单窗超 1 万条二分拆窗），严格校验非零 20 字节地址、拒绝 `removed` 日志与伪造合约，汇总专属 `SettlementPool` 与 `Core OLP Vault`（`0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd`）的 USDC 充提与结算净额，并按 `walletHash` 汇总同一地址名下全部结算池 OLP 净额后再加一次 `HL + Lighter` 输出跨所闭环净额。
     - 隔离库 `analytics-external-arb.sqlite` 仅追加 4 张表（`hl_wallet_calibrations`、`lighter_wallet_calibrations`、`variational_pools`、`variational_pool_flows`），`user_version` 不变；`ExternalArbPanel.tsx` 新增「反赌狗校准与跨所池」页签并在观察地址页签附带校准摘要。
- **影响面与实际改动文件**：
  - 后端：`src/service/analytics/external-arb/{types,store,hyperliquid-sync,lighter-sync,variational-pool-sync,ethereum-sync,attribution,sync,schedule}.ts`。
  - 前端：`web/src/analytics/{ExternalArbPanel.tsx,analytics-model.ts,analytics.css}`。
  - 测试与登记：`test/analytics-external-arb-calibration.test.ts`、`scripts/test.ts`。
  - 边界：所有 `GET /api/analytics/*` 报表读取继续保持 100% 纯本地读取隔离库 `analytics-external-arb.sqlite`（0 阻塞外网请求），严守四进程隔离与登录会话专属鉴权，不修改任何交易主库表结构。
- **失败路径与有界恢复（L093/L206/L209/L218/L220/L235）及回滚版本**：
  - **全子树与日志分页完整性守卫（L093/L235）**：Hyperliquid 80+ 子账户读取、Lighter 全子号遍历及 Arbitrum `PoolCreated` / USDC 日志区块窗口扫描均设明确请求预算、页数上限与单请求超时；任一子账户接口失败、限流或分页截断时严格标记 `partial` / `incomplete` 并透出缺口告警，**绝不把残缺子树或半截日志静默当作完整合并净值**。
  - **单飞、停服中止、撤权清理与 CSP（L206/L209/L218）**：复用同步单飞锁、数据源分级退避、停服 `anySignal` 立即中止（L206）及只读来源撤权清理（L209）；浏览器端零外部 RPC/API 直连（L218），导出保持 CSV 公式注入中和与地址脱敏。
  - **回滚版本**：**`v0.385.0`**（`19a45cbc`）。交易主库零变更，隔离库新增缓存/字段对旧版无破坏，切回 `v0.385.0` 即可无损恢复原外部套利归因口径。
- **范围外事项**：
  - 纯只读观察归因与风险标注，不接触任何私钥、不执行下单或链上写操作、不自动划转链外资金；
  - 服务器生产部署由用户自行更新。

## 策略账本与资金效率（2026-12-25，R3）

近 7、30、90 天从当前北京时间零点往前推对应天数，截止于报表生成时间，资产净值另列有快照的实际日期。外部套利的 180、365 天仍为滚动窗口。DEX 短线 IPC 在只读请求中传递同一截止时间，盈利保留 90 天、执行遥测保留 14 天，实际覆盖不全会标记。单次查看不增加交易所请求。

STRC 复用同修订且连续授权的资产零仓样本。资产仓位表增加可空授权起点，拒权后作废旧证据。正常清理失败时另存仅含作废时间的 `asset.sqlite.strc-invalidated-at`。归因隔离库增加空仓锚与作废下限、严格覆盖区间、逐笔校验标记和多空方向。旧版成功游标无法证明严格覆盖，**升级后首轮同步可能重读历史窗口并增加请求**。旧账重读不全、撤权、缺期初、混仓或缺资金费流水时净额待核。若所有可写介质都故障且恢复前发生重启，应在恢复后先重新核实授权和同步范围。

绩效页在归因表前展示两种排序。已平本金只纳入窗口内全额结清的 Apyx CoW、循环贷实盘回合。逐笔本金乘从开到平的实际时长得到本金日，平均占用按最早开仓至最晚平仓计算，累计投入允许资金重复使用，峰值按同时在仓本金计算。每万美元日收益等于净额乘 10,000 除以本金日，简单年化以 365 天折算。最大回撤按平仓时点累计净额相对历史峰值的最大跌幅计美元。对冲手续费按执行库费率估算，分母不含另行占用的对冲保证金。名义成交额排序用已平毛额除以窗口内开平成交额再乘 10,000。两榜均不纳入模拟、缺口或无法核实的金额。

双腿复用最近 5,000 个任务的原单号、确认时间、累计成交、合约乘数、均价与初始仓位，按策略、账户、原生合约和方向重放移动平均成本。跨期从窗口前的开仓重建成本。截断、释放、未核、身份错误及无法证明的期初不出具确定金额。共仓按同账户、同方向和合约核对 CL/BZ 实仓、原油和金油账面量，取不早于成交且距报表不超过 120 秒的仓位快照。账单覆盖区间不含连接器返回的右端点。页面和导出的截止时间取两个合约共同覆盖的最后一个毫秒。账单不含策略编号，期末相符也不能推断全期独占。账户已实现、费用和资金费按实际覆盖区间单列为待分配流水，不在策略净额中重复累加。可从逐腿明细追溯最近的本地任务，导出仅用报表内账户别名。旧的原油账户报表和交易填入逻辑保持原状。

涉及 `src/asset`、`src/service/analytics`、`src/crossex`、`src/oil`、`src/exdiv-arb/bitget-koru`、DEX 只读 IPC 与 `web/src/analytics`。无交易行为变更。CrossEx 成交 JSON 在原事务内附加绑定代次，执行读模型剥离该字段。无绑定的历史仅接受同一当前任务。旧库不回填猜测数据，旧程序忽略新增字段。回退 v0.380.0 前先停增仓、核清原单与残腿、备份数据并保留作废时间标记。回退后不可使用旧版的自动补齐或旧四腿交接绕过复核。

## 外部套利历史重算（R2，#270、#271、#272）

使用同一隔离库按事件时间重算，展示窗口只筛选统计事件。

- Binance STRC 每笔资金费按凭据代次、账户和标的重放此前成交。剔除纯自动持仓的资金费，混合持仓、同毫秒成交或证据不足时保留待核。CoW 或循环贷执行库启动失败、运行中读取失败时仍剔除有据可查的自动单，其余 Binance STRC 成交归属与净额待核。
- 同一 NFT 成本完整、全退只收到稳定币时，按该仓全部剩余本金确认盈亏。仓号明确的部分撤出仍冲减本仓本金。存在未计价代币流动时，该仓成本待核。追加或部分撤出缺少 NFT 编号时，只将同一钱包、同一协议当时在仓的相关成本标为待核。即使发生在展示窗口前，也不再据此确认后续退出盈亏。
- 首次整批同步还会按钱包持有已识别 NFT 的区块范围，保留同一仓位管理合约的无仓号变动，包括超出核心代币活跃期前后 3 天的记录。同一区块缺少交易顺序时，按管理合约与 NFT 编号合并整块收付。在该块持有或收付过的 NFT 均纳入当块变动核查，净转移为零则延续块前的持有状态。已入库的流水可直接重算。旧版首次同步若漏存了中间变动，需要重新采集覆盖缺口的区块才能补齐。常规增量只重读最近 20 个区块，扩大回看只向原起点之前回补，无法保证修复区间内部的缺口。
- CSV 和 JSON 导出的协议净额扣除已知 Gas，Morpho 已配对利息计入费用，汇总 Gas 不再另列，费用未知则净额留空。

范围为 src/service/analytics 的归因、历史读取、导出，src/service/apyx.ts 的归属读取状态和相关离线测试。历史导入记录无需改写，缺失的成交、成本和价格不推算。不改交易执行或同步权限。可退回 v0.358.0，旧版会恢复旧统计口径。

## 外部套利统计时段与历史回补（R2，回滚版本 `v0.344.1`）

- 面板的「统计与导出」首次跟随总览（默认近 30 天），再次进入时[恢复上次的面板时段](frontend.md#全平台筛选记忆)。在此选择近 180 天或 365 天，立即按该时段读取本地 ANT、Apyx、STRC 并导出 CSV 或 JSON。顶部切换统计时段或从策略行跳转时重新跟随总览。账户参考快照与未匹配本金沿用原口径，快照不计入区间盈亏。
- 「立即同步」标明回补天数。查看 7 天时回补 30 天，查看全部已同步记录时回补 365 天，其他时段按所选天数回补。切换时段本身不访问外部来源。升级后如曾经扩窗失败，可选 365 天再同步一次。
- 手动请求 365 天时，在访问外部接口前为已发现的以太坊、Hyperliquid、RH 钱包和当前 Binance 修订下已有有效进度的流水登记目标。复用隔离库 `history_resume`，`until_ms = 0` 表示只有目标，没有分页证据。短窗后台任务接着回补，失败时不提前扩大覆盖，重试历史前缀时优先读取近期增量。未发现的来源、新接入或重新授权的 Binance 流仍须按实际覆盖核对。
- Hyperliquid 的 TWAP 列表读满时保留原先的覆盖起止时间。下轮按成交号核实目标内的切片，旧库缺少起始时间时也重新核对。以太坊可先取近期区块，归因时先处理早期 Apyx 和 LP NFT 证据。回补未完时保留近期起点，后续重读重叠的 20 个区块，只有近期分页截断时按安全块续读。
- RH 如果在 100 条满页后空读、游标停滞，或满页缺少后续令牌，在原 44 页预算内换用 99 条重读。按相同账户和市场核对前 99 条及随后原第 100 条的编号和账本内容，再依据有效短尾页、后续分页或越过窗口起点判定覆盖。未能复核、重复或冲突时保留缺口。跨轮可重读最后满页，按原编号去重。
- 不变更交易、权限、配置或库结构。按原流程切回 `v0.344.1`，旧版统计仍跟随总览，可能需要再次手动回补。

## 外部套利同步缺口与链上流水识别（R2，回滚版本 `v0.341.0`）

- 「ANT 跨场所」和「Apyx 链上 + STRC 对冲」分别显示 `warningsByStrategy` 里的本策略提示。共享来源的提示同时显示在两个页签。「观察地址与同步」和总览计数沿用去重后的全量 `warnings`。手动同步回执只表示任务已启动，收到对应任务结束的报表后再刷新总览。任务结束时仍可能有历史缺口。
- Lighter RH 在 44 页额度用完时保留未轮到的已同步流水及核实时间。这些流水标为待增量，汇总显示部分覆盖。读取每个合约前为成交和资金费两项在现有 `history_resume` 记下需要回补的最早目标，空令牌表示须从首页开始。后续按原来的轮转顺序继续回补，短窗自动同步不会缩短已排队的目标。区分未轮到、页数用完、翻页停滞、读取错误、限流和回看不足。同步表用浏览器本地时间显示覆盖区间或倒序回补进度，仅返回进度时间，分页令牌和边界记录编号不出库。选择「全部」仍须有覆盖全历史的证据。
- CCIP 只把成功且有 apxUSD、apyUSD、sUSDat 或稳定币（USDC/USDT 合并）净变化的交易计入跨链流动笔数。新采集的跨链记录在原有附加流水 JSON 中一并保存十进制数量，旧记录按已有精度汇总。按跟踪币种显示非零净额，小额保留有效位，流入流出相抵时单独说明。协议行的交易数包含没有跟踪币种净变化的路由调用和失败调用，保留 Gas。跨链仍不计单链盈利。
- Morpho 依据 [IMorpho 接口](https://github.com/morpho-org/morpho-blue/blob/main/src/interfaces/IMorpho.sol) 识别直调存取款、抵押物存取及清算。已有缓存带目标地址和方法编号时，重新读取报表即可排除这些操作。新记录也会从交易输入提取方法编号。利息卡分列窗口内借入和归还，未配对本金按各钱包截至窗口末的已同步历史估算。未核验链上实时仓位，缺方法的旧记录、Bundler 复合操作和缺失流水仍可能影响推算。
- 本次只改隔离账本的读取、回补与页面展示。沿用原有观察地址和权限边界。无需迁移配置或数据库，按原流程切回 `v0.341.0` 即可回退。旧版不会利用空令牌保留扩窗目标，回退后可手动重新选择回看时段。

## 外部套利后台同步（调度 R2，只读撤权保护 R3，回滚版本 `v0.337.0`）

启用绩效归因后，服务启动即在后台同步 ANT 与 Apyx，此后每 10 分钟读取增量，无需打开网页。新来源首次回看 180 天。手动「立即同步」可选 30、90、180 或 365 天，选择较短时段不会删除已存流水或跳过中间的停机缺口。查询和导出仍只读本地。页面显示自动同步与重试状态。

- `module-registry.ts`、`analytics/wiring.ts` 将同步接入模块运行和停止通知。`external-arb/sync.ts` 共用手动与自动任务的单飞锁、90 秒总预算和关闭信号。手动连续点击保留 15 秒冷却。每轮重新读取启用来源，沿用只读校验、凭据修订和自动化钱包排除规则。
- 按数据源分别退避，出错后依次等待 1、2、4、8 分钟，最多 10 分钟，限流时遵守更长的冷却时间。权限拒绝仍由原校验处理。来源发现失败不当作解绑，未完成的读取保留缺口。停服取消等待和在途请求。
- Hyperliquid 与 Binance 从上次进度重叠 10 分钟，扩窗另补早期缺口。Binance 按完成的 7 天分段续读。Hyperliquid TWAP 仅有切片列表，按时间筛选并按成交号去重。账户快照按接口读取最新值。以太坊首次用 [getblocknobytime](https://docs.etherscan.io/api-reference/endpoint/getblocknobytime) 定位起始区块，扩窗回补缺失前缀，增量重叠 20 块。无法定位起点时报告错误并重试。独立库附加 `history_resume`，按同步流保存分页进度，删除游标时级联清理，不向页面和导出暴露分页令牌。
- 仅调整独立缓存的历史读取、续读记录与 `ExternalArbPanel.tsx` 提示。未改动交易、授权、配置或主库。回退至 `v0.337.0` 后恢复手动同步，旧版可忽略额外的续读表。
- Hyperliquid 每读满一页保存同毫秒边界。以太坊以当前分钟起点前一分钟的区块为本轮上限，三类流水各取最多两页，按共同安全区块继续，空钱包也向前推进。RH 保存同毫秒记录编号，优先读取等待最久的账户与流水。各来源轮换首个观察地址。查询超出已同步范围（含选择「全部」）、资产发现失败或上轮读取失败时提示缺口，不把已知金额当作完整结果。
- Binance 合约产品恢复后，成交与资金费分别从当前窗口起点开始。两者共用同一套进度计算，先排除未开通、拒权及其他修订的旧记录。只有完整读完并保存一个分段后才能扩大覆盖范围。成功、超时、限流和一般错误都保存同一份已确认进度，第一段失败时不记覆盖，后续扩大回看仍会补齐缺失的日期。

### 自动同步的只读权限边界（R3 增量设计）

- 当资产侧报告 Binance 已撤权、解绑或换钥时，旧任务停止向交易所继续查询，报表不再采用已失效的缓存。通过新的只读验证后，从所选回看窗口重新拉取被清理的流水。
- `external-arb/binance-sync.ts` 在分页请求前和落库前复核本轮只读来源，拒权清空相应的历史、页进度及成功时间。`sync.ts` 在报告读取和同步时核对资产侧的拒权时间与权限检查起点，限流期间也不复用已失效的数据。覆盖 `test/analytics-auto-sync.test.ts` 同修订恢复、旧版游标、在途换钥和撤权。
- 失败时只保留不可用或需重试提示。回退至 `v0.337.0` 之前先确认已停止同步，必要时在旧版重新手动回补。沿用资产侧的只读校验与凭据修订机制，不修改密钥管理、交易权限、下单路径或原库结构。

## 0. 外部与链上套利归因扩展（R3 前置设计声明）

### 0.1 用户可见行为

- `#/analytics` 的「策略级 PnL 归因拆解」表格新增两条策略归因行，并与原有 14 个模块共享统一符号口径、合计规则与 CSV/JSON 导出：
  - **`ant-arb`（ANT 跨场所套利）**：聚合 Hyperliquid（`io:ANTH` / `xyz:ANT`，常规成交与 TWAP 切片去重）、Binance（`ANTUSDT` / `ANTHROPICUSDT`，复用资产模块只读连接）和 Lighter RH 的合约成交与资金费。RH 数据来源见下节。
  - **`apyx-onchain-arb`（Apyx 链上+STRC 对冲）**：聚合 Ethereum 主网 `apxUSD`/`apyUSD`/`sUSDat` 生态链上交易（Uniswap V4/V3 单边与区间 LP、Pancake V3 LP、Curve `apxUSDC-v2`、Pendle Router V4 PT/YT、Morpho Blue/Bundler 循环贷净利息、CoW/Kyber/1inch/LI.FI 聚合器、Vault Unlock Receipt 赎回、Merkl 奖励、ETH Gas 消耗，并将 **Chainlink CCIP / 跨链单边净流动**独立隔离展示）与 CEX/DEX `STRC` 对冲腿（Hyperliquid `xyz:STRC` 含 TWAP 切片、Binance `STRCUSDT` 自动剔除平台自动化执行器对冲单、Lighter 主网/RH `STRC` 公开只读快照）。
- 归因表下方新增「外部与链上套利专项拆解」面板（3 个分段 Tab：`ANT 跨场所`、`Apyx 链上+对冲`、`观察地址与同步`），支持自动发现资产模块已有只读 EVM/Hyperliquid/Lighter/Binance 来源、通过 Step-Up 二次验证管理最多 20 个手动只读 `0x` 观察地址（绝不接触私钥）、后台自动同步和手动回补（含 `30/90/180/365` 天回看窗口）、集中展示截断/限流/权限拒绝/跨链未闭合/未配对库存/已剔除自动化单数等诚实告警，并支持 `kind=external-arb` CSV/JSON 专项导出。
- 原有 `GET /api/analytics/overview`、`/attribution`、`/execution`、`/export` 与新增 `GET /api/analytics/external-arb` **全部保持 100% 纯本地只读，零阻塞外网调用**。

### 0.2 影响面与待改文件

- **隔离存储**：新增独立 SQLite 账本 `analytics-external-arb.sqlite`（`WAL`、`user_version = 1`），**不修改 `executor-live.sqlite`、`asset.sqlite`、`apyx-exec.sqlite`、`apyx-flash-loop.sqlite` 任何表结构**。
- **后端新增**：`src/service/analytics/external-arb/`（`types.ts`、`store.ts`、`hyperliquid-sync.ts`、`binance-sync.ts`、`lighter-sync.ts`、`ethereum-sync.ts`、`attribution.ts`、`sync.ts`）。
- **后端接线（极窄只读扩展）**：`src/asset/store.ts`（新增进程内只读 `readExternalArbSources()`）、`src/service/apyx.ts` / `src/apyx/exec-store.ts` / `src/apyx/exec-engine.ts` / `src/apyx/flash-loop-store.ts` / `src/apyx/flash-loop-engine.ts`（新增只读排重键 `automatedArbDedupKeys()`）、`src/service/analytics/{types,pnl-attribution,export,http,wiring}.ts`、`src/service/domain-assembly.ts`、`src/service/module-registry.ts`、`src/security/step-up.ts`。
- **前端**：`web/src/analytics/{external-arb-form.ts,ExternalArbPanel.tsx,analytics-model.ts,AnalyticsPage.tsx,analytics.css}`、`web/src/api.ts`（保持 `index.css` 0 增长、0 内联 `style=`、CSP `connect-src` 0 扩张）。
- **测试**：`test/analytics-external-arb.test.ts`、`test/read-token.test.ts`、`web/test/external-arb-form.test.mjs`、`web/browser/analytics.test.mjs`。

### 0.3 失败路径与回滚版本

- **隔离库损坏或版本高于当前支持（`user_version > 1`）**：fail-soft 降级，仅外部套利模块回退为 `unavailable` 并记录脱敏错误摘要，不阻塞服务启动及原有 14 个策略模块。
- **Binance 权限拒绝（L209）**：同步前校验 `apiRestrictions` 仅读权限；任一接口返回 `PositionsPermissionError` 时立停同步、标记流状态 `permission_denied` 并清理失效凭据修订下的旧记录，不复用过期或越权凭据。
- **限流与分页截断（L093）**：遇 HTTP 429/418/-1003 或 Lighter 限流码时写入至少 60 秒冷却窗口；Hyperliquid/Binance/Ethereum 达到页数/请求预算上限时显式写 `truncated = 1` 并把归因行标为 `partial`，绝不谎称完整。
- **单飞、超时与停服中止（L206）**：全局单飞锁 + 15 秒手动触发冷却（并发返回 `409 sync_in_progress`，冷却返回 `429 sync_cooldown`）；所有外网请求经仓库 `anySignal` 绑定总预算（90s）、单请求超时（10–15s）与停服 `AbortController`，`analytics.close()` 立即中止在途请求，模块开关经 `busy()` 防止同步期间热关闭。
- **防误算与防双计**：单边存 USDC 的 Uniswap V4 LP 经 NFT `tokenId` 与池子关联全额纳入成本；CCIP / 跨链单边转出严格排除出已实现利润；未闭合 Morpho 负债绝不把借入 USDC 算成收益；卖出量超过本链成本池的部分标为「未配对卖出」不按 0 成本虚计利润；自动执行器钱包地址、链上 `txHash`、共用 Binance `STRCUSDT` 自动化 `orderId` 三层排重。
- **回滚版本**：**`v0.334.2`**。主库无结构变更，切回 `v0.334.2` 后旧版自动忽略 `analytics-external-arb.sqlite` 即可完整无损回滚。

### 0.4 范围外事项

- 不接触任何私钥、不做签名或实盘交易；
- 不在浏览器端直连外部浏览器或交易所 API（遵守 L218）；
- 不为外部/链上套利伪造执行质量遥测（不加入执行质量表）；
- 首版链上扫描覆盖 Ethereum 主网（Base/BNB 等跨链对端通过 CCIP 净流动隔离提示，不跨链抓取对端浏览器）；
- 首版 CEX 同步聚焦 Binance UM / PM-UM（库表预留 `venue` 字段自然扩展 Bybit/OKX）；
- Lighter 主网及 RH 的 STRC 只用快照对照。RH 的 ANT 另读公开逐笔流水。

### 0.5 ANT 补齐 Lighter RH（R2，回滚版本 `v0.336.0`）

资产页的 Lighter RH 连接和勾选 Lighter 的观察地址按 L1 地址去重。升级后自动同步。如需立即回补，在「绩效归因 → 观察地址与同步」选回看天数并点击「立即同步」。仅填普通 EVM 观察地址时须另选 Lighter 范围。无需添加令牌。查询页面和导出仍仅读取本地缓存。

- 后台从 `api.rh.lighter.xyz/api/v1/account` 按地址分页取全部子账户，保留零持仓合约。校验地址和编号后，对每个 `ANT`、`ANTHROPIC`、`ANTH` 市场单独读取 `trades` 和 `positionFunding`。不读现货 `ANT/USDG`，不套用 Lighter 主网编号。按原合约单位分行统计，USDG 按 1 美元折算。
- 按钱包、子账户、合约与流水编号去重。按买卖方取 [Lighter 成交已实现盈亏](https://github.com/elliottech/lighter-python/blob/main/docs/Trade.md)，开仓缺 PnL 时须有本侧前仓证明。根据本人 maker/taker 身份用成交额乘以[费率 tick](https://nautilustrader.io/docs/latest/integrations/lighter/#account-tiers) 除以一百万，含同侧集成费。资金费按带符号的 `change` 记，秒时间戳换算到毫秒。快照不进区间合计。
- 每轮 RH 历史共用 44 页预算，每页 100 条，沿 `next_cursor` 倒序读至窗口起点或末页。预算耗尽后从已落盘的下一页继续，读完后再从首页补齐期间新增的记录。正常增量重叠 10 分钟，扩大窗口时倒序查询到新的起点。限流、缺流、停页、预算耗尽及观察范围不足时提示缺口，仅显示已知贡献，缺失金额留空。高频账户可能无法一次覆盖长窗口，可缩短回看时间核对近期金额。页面只汇总已启用且仍匹配账户快照的记录。
- 未修改凭据、交易逻辑或数据库结构。回滚按原流程切回 `v0.336.0`，旧版不会继续同步 RH 历史，隔离库中已有流水仍保留。

## 1. 范围与设计边界

本模块为平台补齐纯本地只读的组合级归因分析、风险调整绩效与跨策略执行质量监控层：

- **纯本地只读（0 阻塞外网请求）与单飞短缓存**：只读本进程 SQLite 账本（`asset.sqlite` 异步 `await asset.history()`、`executor-live.sqlite`、`oil-pnl.sqlite`）、各模块本地内存/视图快照与 DEX 本地 IPC（`DexForward.page(..., { noFetch: true })`，基于仓库统一 `anySignal` 有界超时 `1,500ms`，遵守 L206）；`openAnalytics` 在实例级预编译 `executor-live.sqlite` 只读 SQL 并按 `(PRAGMA data_version, total_changes())` 缓存单份 `cachedFullLegs`、在内存按 `createdAt >= windowStartMs` 切片消除同请求二次全表 `JSON.parse`；`overview`、`attribution`、`execution` 提供按 `range` 的 `2,000ms` singleflight 合并短缓存并标记 `markImmutableView`（配合 `ReadViewCache` 204 协商）；`external-arb` 仅保留服务端 `2,000ms` singleflight 缓存且不标记 `markImmutableView`。
- **零主库表结构改动**：不修改任何现有交易主库或策略库迁移脚本，回滚无需迁移数据。
- **严守四进程隔离**：`src/service/analytics/**` 严禁导入 `src/varlighter/**`，所有 DEX 价差数据仅通过 `DexForward` IPC 读取。
- **诚实口径（不臆造、不补 0）**：任一模块账本未记录的分项（如手续费明细缺证、资金费、美元滑点、ACK 毫秒延迟）严格输出 `null`，并在 `dataQuality` 与 `notes` 中如实注明统计口径；纯模拟盘策略（`fundingbook`）显式标注 `paperOnly: true` 并排除在实盘合计之外。
- **会话专属权限**：所有 `/api/analytics/*` 路由均不在 `READ_TOKEN_ROUTES`，且处理器内部二次校验 `request.access === 'session'`，任何 scope 的只读令牌（`public` / `system` / `portfolio`）一律返回 `403`。

## 2. HTTP 接口契约

所有接口均仅支持已登录页面会话请求（拒绝只读令牌 `403`），拒绝未知或重复查询参数（`400 invalid_query`）：

| 路径 | 方法与参数 | 说明 |
| --- | --- | --- |
| `GET /api/analytics/overview` | `range=7d\|30d\|90d\|all`（默认 `30d`） | 返回组合绩效、策略级归因拆解（含 `ant-arb`/`apyx-onchain-arb`）、执行质量与外部套利摘要 |
| `GET /api/analytics/attribution` | `range=7d\|30d\|90d\|all`、`module=<模块键>`（可选） | 返回全部或指定单个策略模块的 PnL 归因与模拟/实盘偏差 |
| `GET /api/analytics/execution` | `range=7d\|30d\|90d\|all` | 返回跨策略执行质量明细与池化汇总 |
| `GET /api/analytics/external-arb` | `range=7d\|30d\|90d\|180d\|365d\|all`（默认 `30d`） | 纯本地读取 `analytics-external-arb.sqlite`，返回 ANT 跨场所与 Apyx 链上+STRC 对冲深度拆解、观察地址与同步状态（0 外网请求） |
| `POST /api/analytics/external-arb/sync` | JSON `{ scope?: 'all'\|'ant-arb'\|'apyx-onchain-arb', lookbackDays?: 30\|90\|180\|365 }` | 触发后台异步单飞拉取（返回 `202`；并发返回 `409`；15s 冷却内返回 `429`；不触发 Step-Up） |
| `POST /api/analytics/external-arb/wallets` | JSON `{ address, label, scopes }`（**需 Step-Up**） | 添加只读观察地址（仅公开 0x 地址，上限 20 个，拒绝零地址与平台自动化热钱包/金库地址 `400 automated_wallet_conflict`） |
| `POST /api/analytics/external-arb/wallets/update` | JSON `{ id, label?, scopes?, enabled? }`（**需 Step-Up**） | 修改只读观察地址备注、同步范围或启停状态 |
| `POST /api/analytics/external-arb/wallets/delete` | JSON `{ id }`（**需 Step-Up**） | 删除只读观察地址并级联清理其专属缓存（保留仍被自动发现源共享的数据） |
| `GET /api/analytics/export` | `kind=attribution\|daily\|execution\|positions\|external-arb`、`range=...`、`format=csv\|json`（默认 `csv`） | 仅 `external-arb` 额外支持 `180d` 和 `365d`。下载 CSV 或 JSON 报表，带 `Content-Disposition: attachment`、`X-Analytics-Rows`、`X-Analytics-Truncated` 响应头 |

### 导出安全与上限

- **CSV 公式注入中和（`src/service/analytics/export.ts`）**：所有字符串单元格先做脱敏（`redactDiagnostic` + `redactClientAddresses` + 绝对路径剥离），再将内嵌 `\r\n`/`\r`/`\n` 折叠为空格以防跨行伪造；凡以 `=`、`+`、`-`、`@`、`\t`、`\r` 开头（含前导空白、Unicode 空白、BOM 或换行前缀）的字符串均前置单引号 `'` 并按 RFC 4180 双引号包裹。有限 JS 数值列按安全纯十进制字面量序列化（不含公式运算符，便于表格直接汇总）。
- **双上限防护**：CSV 与 JSON 导出均强制 **最多 2,000 行** 且 **UTF-8 字节数不超过 2 MiB**，触发截断时通过响应头 `X-Analytics-Truncated: 1` 及 JSON `truncated: true` 显式告知。
- **零敏感泄露**：不输出任何凭据、私钥、完整账户 UID、钱包地址或服务器绝对路径。

## 3. 各策略模块真实字段口径与缺失项

### 3.1 PnL 归因口径（`src/service/analytics/pnl-attribution.ts`）

统一记账符号约定：`grossPnlUsd` 为扣费/扣资金费前的已实现交易毛盈亏；`feesUsd` 为成本口径（正数表示支出，负数表示净返佣）；`fundingUsd` 为资金费净收支（正收负付）；`slippageUsd` 仅在账本直接记录美元滑点时输出；`netPnlUsd = grossPnlUsd + fundingUsd - feesUsd`（或取模块权威净值字段）。底栏主合计行「实盘已启用合计（X/Y 具账本）」严格仅聚合 `netPnlUsd !== null` 的同集合实盘模块，未闭环模块（`netPnlUsd === null`）的局部毛盈亏或手续费仅在附注说明，保证主合计行 `Gross + Funding - Fees === Net` 恒等式闭合。

| 模块键 | 数据来源（真实本地结构） | 已覆盖分项 | 诚实留空（`null`）与口径说明 |
| --- | --- | --- | --- |
| `oil` / `hynix` / `goldoil` / `native-spread` | `executor-live.sqlite` 任务与原单 | 可核已平毛额、成交额、各腿账面数量和成本 | 手续费、资金费、净额待核。原油账户合计另列 |
| `crossex` | 同绑定 `executions` 和本地持仓快照 | 已平毛额、成交额、稳定币费用和扣费额，逐腿数量一致且 90 秒内可列浮盈与初始保证金 | 裁剪或缺期初时不确认成本。资金费和股息未独立归属 |
| `exdiv-bitget-koru` | 四腿独立库，最多 5,000 笔委托 | 逐笔确认数量、成交额与费用后重放 | 扣交易费后仍不等于含股息及资金费的净额 |
| `exdiv-arb` | `exdivArb.engine.stateView({ readonly: true })` (`positions` + `recentJobs`) | 实盘 `grossPnlUsd`（`pos.realizedPnlUsd` 为两腿未扣手续费毛价差）, 关联任务逐腿 `feeUsd` 齐全时的 `feesUsd` 与 `netPnlUsd = gross - fees`, `tradeCount`, 扣费净 `winRate` + `paperVsLive` (`shadow` vs `live`) | `fundingUsd`、`slippageUsd` 为 `null`；`ExDivJobLeg.filledQty` 为十进制字符串；任一实盘平仓缺少逐腿 `feeUsd` 时 `feesUsd`/`netPnlUsd`/净 `winRate` 如实留空（仅输出毛盈亏） |
| `apyx-exec` | `apyx.views.exec.stateView({ touch: false })` + `historyView()` | 实盘 `netPnlUsd` (`realizedPnlUsd`), `feesUsd` (`hedgeFeeUsd`), `grossPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`observe` vs `live`) | `feesUsd` 仅计 Binance STRC 对冲手续费（CoW/Kyber 盈余/燃气内嵌成交价）；`fundingUsd`、`slippageUsd` 为 `null` |
| `apyx-flash-loop` | `apyx.views.flashLoop.stateView()` + `historyView()` | 实盘 `netPnlUsd` (`realizedPnlUsdc`), `feesUsd` (`hedgeFeeUsdc`), `grossPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`observe` vs `live`) | USDC 按 1:1 折算 USD；链上 ETH Gas 未折算并入 `feesUsd`；`fundingUsd`、`slippageUsd` 为 `null` |
| `options` | `options.views.performance()` (`groups`) | `netPnlUsd` (`netPnl`), 开平仓/交割费完整时的 `feesUsd`/`grossPnlUsd`, `tradeCount`, `winRate` | 期权无永续资金费（`fundingUsd: null`），无滑点账本（`slippageUsd: null`），无模拟盘 |
| `fundingbook` | `fundingbook.views.state()` (`book`, `rounds[]`) | `grossPnlUsd` (`realized`), `feesUsd` (`fees`), `fundingUsd` (`funding`), `netPnlUsd`, `tradeCount` (`rounds.length`) | `paperOnly: true`（纯模拟盘自开账累计，非按窗口切片），**不计入实盘合计**；滑点与手续费合并在 `feesUsd` |
| `mev` | `mev.views.state()` (`transactions`, `opportunities`, `tokens`) | 成功交易 `tx.profitUsd` 链上已扣 `bribeEth`，按 `gross = profitUsd + bribeEth*px`、`fees = (feeEth + bribeEth)*px`、`net = profitUsd - feeEth*px` 保持 `gross - fees === net`（`reverted` 记 `gross=0, fees=feeEth*px, net=-fees`）；`paperVsLive` (`opportunities` vs `transactions`) | Gas、贿赂金额缺失或非零金额缺少 WETH 现价时，相应字段为 `null`。`fundingUsd`、`slippageUsd` 为 `null` |
| `dex-live` | DEX IPC `GET live` (`noFetch: true`) | 按 `id` 合并去重 `trades` 与 `tradedMore: LivePosition[]` 并剔除零成交 `not_filled` 记录，输出 `netPnlUsd`, `feesUsd` (`a.feesUsd + b.feesUsd`), `grossPnlUsd`, `tradeCount`, `winRate` | `fundingUsd`、`slippageUsd` 为 `null`；当 `totals.trades` 大于视图保留数（最多 50 笔有成交）时标明截断 |
| `dex-scalp` | DEX IPC `GET scalp/profit?hours=<h>&points=0` | `grossPnlUsd`, `feesUsd`（扣返佣净费）, `netPnlUsd`, `tradeCount`, `winRate` | `fundingUsd`、`slippageUsd` 为 `null`；`all` 传 `hours=0` 查全量保留窗口（最多 90 天）；`scalp/telemetry` 最多保留 14 天（336h） |
| `dex-maker` | DEX IPC `GET maker` (`trades`) | 实盘 `grossPnlUsd`, `feesUsd`, `netPnlUsd`, `tradeCount`, `winRate` + `paperVsLive` (`observe` vs `live`) | `fundingUsd`、`slippageUsd` 为 `null` |
| `ant-arb` | 隔离库 `analytics-external-arb.sqlite`（Hyperliquid、Binance 与 Lighter RH 合约成交及资金费） | `grossPnlUsd`, `feesUsd`, `fundingUsd`, `netPnlUsd`, `tradeCount`（含 TWAP 切片） | 后台自动同步或手动回补后更新，`slippageUsd`/`winRate` 为 `null`，RH 覆盖不足或分页截断时标明缺口 |
| `apyx-onchain-arb` | 隔离库 `analytics-external-arb.sqlite`（以太坊主网 `apxUSD`/`apyUSD`/`sUSDat` LP/Pendle/Morpho/CoW/Merkl/Unlock + Hyperliquid `xyz:STRC` 常规+TWAP+资金费 + Binance 只读 `STRCUSDT` + Lighter 只读快照） | 链上加权平均成本法已配对盈亏、Merkl 激励、Morpho 已平清利息、ETH Gas（按同步时 ETH 参考价折算 USD）、对冲腿 `grossPnlUsd`/`feesUsd`/`fundingUsd`/`netPnlUsd` | 严格三层防重（隔离自动化钱包、`txHash` 去重、`orderId` 去重）；CCIP 跨链进出单独隔离不计利润；无买方成本基数的卖出或 LP 撤出标未配对不按 0 成本虚增利润；Morpho 存在在途借款或无历史借款基数流出时不把本金算作收益/利息；Lighter 主网/RH 快照仅只读对照不并入合计 |

### 3.2 组合绩效口径（`src/service/analytics/portfolio-metrics.ts`）

- 数据源：`asset.sqlite` 的 `history().trend`（以 `adjusted` 表内净值口径剔除已记账出金影响），按服务端北京时间 `today` 切分 `7d` / `30d` / `90d` / `all`。存在 `missingValues > 0` 或 `partial: true` 的残缺资产快照仅在明细点保留标注，不参与期初期末、累计收益、最大回撤及日收益波动率统计（与 `#/asset` 口径一致）。
- 累计收益：需窗口内至少 2 个完整快照；起始表内净值非正时收益率百分比返回 `null`。
- 最大回撤：在完整快照序列上按历史滚动高点计算 `drawdownUsd <= 0` 与 `drawdownPct <= 0`，并记录最大回撤峰日、谷日与恢复日（未恢复为 `null`）。
- 年化夏普 / 索提诺比率：按 365 日历年（`Rf = 0`、`MAR = 0`）计算；跨多日采样间隔（`stepDays = k > 1`）按跨越天数做时间加权残差方差估计（`k = 1` 时退化为标准逐日样本公式，不把多日累计收益折成单个日均点虚增 $\sqrt{k}$ 倍）；**有效区间样本数 `< 3` 时严格返回 `null` 并在 `annualizedNote` 注明当前样本数**；样本期波动率为 0 或无负收益区间（下行波动率为 0）时同样诚实返回 `null` 而非 `Infinity`。

### 3.3 执行质量口径（`src/service/analytics/execution-quality.ts`）

- 聚合各策略真实记录的执行遥测：双腿执行库 `jobs`/`operations`（成交率、部分成交、卡单、残腿 `attention` 与对照预览盘口估算滑点；无 ACK 毫秒时间戳故延迟留空）、`apyx-exec`（Binance 对冲 `ackAt - sentAt` 延迟与成交/部分/未知状态）、`apyx-flash-loop`/`mev`/`options`/`exdiv-arb`/`crossex` 与 DEX IPC（`live`、`scalp/telemetry`、`maker`）。
- 跨策略汇总的延迟 `p50`/`p95` 与平均滑点基于各模块池化的原始样本计算；无遥测字段的模块绝不补 0 参与稀释。

## 4. 前端页面与回滚

- 路由：`#/analytics`，归属「总览与资产」工作区，名称「绩效归因」，总是显示。
- 独立懒加载：`web/src/analytics/AnalyticsPage.tsx` + `web/src/analytics/ExternalArbPanel.tsx`（经 `memo` 隔离）+ `web/src/analytics/analytics-model.ts` + `web/src/analytics/external-arb-form.ts` + `web/src/analytics/analytics.css`，复用 `SvgPlot`（`tooltip={() => null}` + 联动读数条，保证 0 内联 `style=`、零新增 npm 依赖、`index.css` 0 增长与浏览器零直连外部接口）。
- 「外部与链上套利深度拆解」面板提供三页签（`ANT 跨场所` / `Apyx 链上+STRC 对冲` / `观察地址与同步`），显示下次自动同步时间及重试状态，支持手动触发同步（自动轮询并在结束后联动刷新总览）、只读观察地址增删改与 `external-arb` CSV/JSON 导出；点击「策略级 PnL 归因拆解」中对应行可直达拆解页签。
- **回滚**：所有外部同步缓存与只读观察地址均存放在独立 `analytics-external-arb.sqlite`，不改动任何现有交易主库表结构、配置格式或 systemd 单元；直接按常规升级流程切回基线版本 `v0.334.2` 即可完整回滚。
