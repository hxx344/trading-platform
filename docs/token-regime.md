# 币种阶段与见顶见底研判（`tokenRegime`）

## Alpha 老币二次窒息洗盘补充池与非 EVM 轻量晋级（2026-12-30，R2，回滚版本 `v0.414.1`）

- **老币二次窒息洗盘补充池（放开 180 天截断，不挤占主队列）**：
  - 保留 `ALPHA_CONTROL_MAX_TRACKED = 80` 专供 `0–180d` 核心池（`45–90d` 优先），新增独立补充池 `ALPHA_CONTROL_OLD_WASHOUT_MAX_TRACKED = 20`（`trackPool: 'core_45_90' | 'core_0_180' | 'old_washout'`），总活跃上限 100；
  - Discovery 零额外请求预筛：`ageDays > 180`、`alphaStatus === 'ACTIVE'`、无币安现货（G1）、无 Monitoring/DAXA 警示（C3）、具备价格一致的币安永续或 `>=2` 家主流永续且盘面存活（24h 量 `>= $250K` 或 OI `>= $500K`）、未触韩所现货主导红线；
  - DeepScan 非饥饿调度：`45–90d` 有待扫时补充池得 0 槽，追平后每批最多 1 槽（常规 TTL 4h；坟场/过热/非窒息冷却 24h）；补充池执行 **K 线先行短路**（`preferFullHistory: true` 优先现货源对比覆盖天数，`<=2` 次 GET），未处窒息洗盘或触 15x 坟场/180d≥10x 过热时跳过 GoPlus、OKX Web3 与 EVM RPC，仅当日线缺失且已有旧快照时保留旧周期与链上结果；
  - 规则层新增 `H7_OLD_WASHOUT_CYCLE` 闸门；`pruneAndCheckpoint` 改为 `discovered_at < ? AND updated_at < ?` 避免活跃追踪满 7 天丢失深扫历史；页头 KPI `alphaCandidate45_90Count` 严守仅计 `45–90d` 候选（副文案轻量注明另有老币洗盘候选数）；新增默认关闭开关 `alphaControlOldWashoutEnabled` 与 `alpha_control_old_washout` 告警（24h 冷却，标题匹配既有 `token-regime-progress` 路由）。
- **非 EVM 链（Sui / Solana）轻量版晋级路径（严禁伪造 EVM 拆分）**：
  - 新增穿透状态 `non_evm_light`（排在 EVM `full` 之后、`partial` 之前）与 `nonEvmManualReview: true`，严格限定 `sui` / `solana`；
  - 须同时满足：OKX Web3 Top100 拉取成功且覆盖完整（`>=80` 条或覆盖 `holderCount`，且未 clamp 前活仓总和 `<=105%`）、`top50LivePct >= 95%`、韩所 `<1%`、国际所 `<5%`、跨链桥 `<5%`、DEX LP（已扩充 Cetus/Turbos/Bluefin/Aftermath/FlowX/DeepBook/Kriya/Jupiter/Pumpfun）`<5%`、保守估算外部游离 `<=15%` 且 `<= $15M`（`estimatedExternalFloatMaxPct/Usd = 100 - unclassifiedTop50Pct`）、GoPlus 对应链 `CLEAN`（修复缺关键权限字段误判 `CLEAN` 的漏洞，缺失改标 `UNKNOWN` 且不接受 `CAUTION`）、零否决红线与隐藏韩所冷仓、主流永续存活及窒息洗盘非坟场共振；
  - `hardLockContractPct` / `controlledEoaPct` / `effectiveControlMinPct` / `trueFloatMaxUsd` 等 EVM RPC 专属字段在非 EVM 链强制保持 `null`（并拒绝注入未实证的 GoPlus `isContract` 提示）；列表、展开抽屉 Callout 与飞书卡片均显式标注「**非 EVM 需人工复核**」并提示 Sui 无内置韩所冷仓种子。
- **回滚与兼容**：不修改 `token-regime.sqlite` 表结构、`read-token.ts` 查询白名单、`write-route-policy.ts` 或 `feishu-alerts.ts`；新增字段均为可选标量/布尔，`alpha-control-types.ts` 保持零 `node:*`、零地址字面量。回滚基线 **`v0.414.1`**，旧版忽略新增 JSON 键并将未知穿透状态安全降级为 `unpenetrated`。

## Binance Alpha 45–90 天高控盘追踪（2026-12-29，R2，回滚版本 `v0.412.2`）

- **用户可见行为**：在 `#/token-regime`「区域一 · 全市场初筛雷达」与「区域二 · 深度观察池总览」之间新增「**Alpha 高控盘猎手（45–90 天新币）**」板块。默认聚焦上线 `45–90 天` 黄金洗盘窗（支持一键切换 `30–120天`/`0–45天`/`90–180天`/`全部追踪` 及自定义最小/最大天数，筛选条件经 `tp.filters.tokenAlphaControl.v1` 本地记忆），提供「高控盘候选」「观察待过考」「排雷淘汰」「全部」三栏带计数页签、永续窗口/仅 Pre-TGE/搜索过滤、8 列四桶控盘宽表与行内「明细」展开（完整支持/冲突/排雷人话证据 + Top 持有者四桶短地址 + 隐藏韩所冷仓/跨链桥假象/T2 裸 EOA 警示）。点击「`+ 核验加入观察池`」将 ETH/BSC/Base 的 Alpha 官方合约安全预填至观察池表单并跳过 DexScreener 模糊搜索（非支持链自动清空 EVM 合约字段并以纯衍生品模式预填），保留人工最终点击确认；区域四告警面板新增默认关闭的「Alpha 新币（45–90d）首次入高控盘候选提醒（24h 冷却）」开关；页头 KPI 兼容显示 `alphaCandidate45_90Count`。
- **四桶控盘穿透与确定性排雷口径**：
  - 独立双频分层调度（Discovery 15m + Deep Scan 2m 批扫 2–3 枚，有界上限 80 枚，60m TTL），不占用现有 60s/120s 永续雷达与观察池预算，全外网统一 `createKeepAlivePool` + `anySignal`（严守 L206）+ `readJsonResponse` 并受全局 `sampling.enabled` 控制；
  - 前置过滤（G0）剔除彻底下架、股票/RWA、Robinhood `chainId=4663` 映射币与稳定币/封装币，保留 `offline/offsell` 进淘汰栏透明呈现；跨所永续与韩所（Upbit/Bithumb）执行价格一致性防撞名校验；
  - 四桶地址拆解剔除黑洞销毁后按「高频通用冷托管池 → 韩所托管（桶 3A，100% 扣除）→ 跨链桥假象（绝不计入硬锁）→ 国际 CEX/Alpha 托管（桶 3B）→ DEX 池与 Top50 外尾盘（桶 4）→ 确认合约硬锁（桶 1）→ 可控裸 EOA（桶 2，含 `nonce=0` 同步整数集群识别）」确定性归桶，给出真实有效控盘区间与真实外部散户美元游离盘；无法穿透链诚实标为 `未穿透`（`effectiveControlMinPct = null`），绝不编造控盘率且不得升级候选；
  - 零黑盒打分：按 7 条一票否决红线（`G1_BN_SPOT`、`C3_EXCHANGE_RISK`、`T4_CONTRACT_BACKDOOR`、`T6_100X_GRAVEYARD`、`T3_CEX_KRW_TRAP`、`T1_NO_EXIT_OR_DEAD`、`BRIDGE_FAKE_CONTROL` 及观察池 30d 真外部解锁 `>=15%`）与 6 条硬门槛（`H1–H6` + `T2` 纯裸 EOA 降级 + 观察池 90d 真外部解锁联动）输出 `candidate`（细分 `超轻极控 <$3M` / `强控波段`）/ `watch` / `rejected`。
- **影响面与接口**：
  - 后端：`src/token-regime/alpha-control-{rules,clients,scanner}.ts`、`store.ts`（仅只加不改新增 `alpha_control_snapshots` / `alpha_control_meta` 两张独立表）、`alerts.ts`（`alphaControlCandidateEnabled` 默认 `false`、24h 同币冷却，标题命中既有 `token-regime-progress` 路由、零改 `feishu-alerts.ts`）、`feed.ts`（L089 `writeEpoch` 联动与静默零外网测试替身）、`http.ts`（`GET /api/token-regime/alpha-control` 与会话专用 `POST /api/token-regime/alpha-control/refresh`）、`read-view.ts`、`read-token.ts` 与 `read-projections.ts`（`public` 只读令牌短地址投影，0 共享别名表污染）；
  - 前端：`web/src/token-regime/{TokenRegimeAlphaControlPanel,TokenRegimePage,TokenRegimeHeader,TokenRegimeWatchlistPanel,TokenRegimeAlertsPanel}.tsx`、`token-regime-form.ts`、`token-regime.css` 与 `web/src/use-live-resource.ts`。
- **失败降级与回滚版本**：SQLite 异常降级内存只读态；全局采样暂停时中止在途请求并保留已落盘快照；单公开源 429/451/超时独立冷却且不影响现有雷达/观察池；只读令牌脱敏投影下隐藏/禁用写按钮；标签页切回 `resuming` 保留筛选与展开行静默核对，失联显示上次快照时间。回滚基线 **`v0.412.2`**，无需数据库迁移或配置清理（旧版忽略新增表与 `alert_config` 新增键）。

## 资金费率跨期（2026-12-28，R2）

复审补齐只读雷达。最新行情的已知结算时刻达到后，即使后台未再次轮询，状态、详情与派生年化费差及标签也要同时撤下过期证据。复用仍在时效内的结果，不为刷新视图额外访问上游。变更限 `src/token-regime/feed.ts`、相关内存快照和 `test/token-regime-perps.test.ts`。不改历史结算或告警发送策略。

币安、Bybit 公开回退保留已知的下次结算时间，监控快照保留倒计时更新时间。最新一根 K 线不再用过期费率补值。缺失结算时间仍走原来的时效检查，不改变已结算样本。涉及 `src/token-regime/{clients,feed,perp}.ts`。无需迁移，回退版本为 v0.401.0。

## 雷达回拨、历史 OI 与阶段告警恢复（2026-12-25，R3）

- **用户可见行为**　#284 雷达按分钟递增，时钟回拨时舍弃落在未来的旧样本，同桶覆盖，预筛和展示使用相同的最近点。#266 单独统计每所 1h 与 4h 持仓量覆盖，缺失显示降级并有界回补。#278 确认切换后即使告警入队失败，仍能在后续采样或重启后补交原事件。
- **范围与文件**　涉及 `src/token-regime/{feed,clients,store,alerts}.ts`、`src/service/{token-regime,alerts-assembly,domain-assembly}.ts`、`TokenRegimeAlertsPanel.tsx` 和对应离线测试。阶段历史和待交付事件同事务写入，沿用监控机器人的事件键和通知库。仅向 `token-regime.sqlite` 增加兼容旧版的状态。告警面板沿用原样式区分未配置和队列不可用。
- **失败与回滚**　OI 请求失败不撤销有效价格或填零，保留冷却和请求上限。切换落库失败不推进内存阶段，队列失败不占用冷却，确认失败用原键重试。回退 **v0.381.0** 保留独立库和通知库，旧版忽略新增状态，已入队卡片照常发送，未交付事件待再次升级后恢复。
- **范围外**　不追发旧版本没有持久化交接意图的切换，不改变研判规则、采样暂停权限、交易与账户逻辑，不连接真实行情或发送真实通知。

### 恢复规则

- 雷达仅在发布时裁掉回拨后落在未来的分钟桶，未报价的币一并裁剪。按 4h 回看和 30 分钟容差保留首尾在内最多 271 个不同的分钟桶。已超过窗口的币在下一次发布时释放。大幅回拨后已经淘汰的点不会恢复。预筛和发布都在有序桶中查找，等距取较早的桶，超过各窗口容差就保留空值。
- 在数据源状态和单币覆盖栏列出近 30 天已有 K 线、尚无按币 OI 的桶数。Bybit 只核对单边列。首轮每所每周期最多 100 根，此后常规 1h 取 24 根、4h 取 12 根。仅活动桶缺值时等常规刷新。闭合桶有缺口时，1h 复用原 OI 请求，4h 尚未到期则仅向缺数的交易所补读一次 OI，不推进 4h 采样时钟。每次最多 100 根，跨桶按旧窗口末端查询，多页轮转，已确认的闭合桶价格和非空 OI 保持原值。
- 普通 K 线采样跨桶时，先以上游的收盘价和成交额更新上轮最后一个活动桶，再推进最新桶时间。比上轮末桶更早的历史不改价量。单独补读 OI 时，所有桶都只补空缺的 OI，不能推进最新桶时间。
- 历史 OI 为负时按未知处理，真实的零值保留。旧库中的负数也计入缺口，补到有效值后再恢复覆盖。
- `perp_oi_retry` 按币、交易所和粒度记回补进度。初次间隔 1 分钟，未改善时加倍至最多 4 小时，另遵守交易所的限流时间。批量或单币请求触发更长的限流时，延长该所所有已有回补记录的冷却，跨币、跨粒度生效，即使当前粒度没有缺口也保留期限。延长冷却不推进回补位置和次数。重启从实际缺口和持久化退避信息恢复。确认无合约时暂停大页请求，有新批量行情或 4 小时后可用小页复查。接口持续缺数时保留降级提示。
- 每次符合设置的切换和唯一事件键、切换价、前阶段驻留时间同写 `regime_history`。按发生顺序每币每轮最多处理 4 条，入队失败保留原事件并暂停后续交接，同一事件的失败记录每 10 分钟最多 1 条。不同目标分别交接，同目标按原切换时刻应用冷却。成功后一次事务清除待交付键并记录告警和冷却，确认写失败由通知库按原键去重，沿用同一通知库的 7 天保留期。
- 切换时未配置机器人沿用 `no_robot` 本地记录。配置了行情机器人但 `notify-monitor.sqlite` 打不开时记为入队失败，保留原事件和目标，不改投主队列。告警视图保留机器人名称并返回 `robotAvailable=false`，测试卡片接口返回 `503 outbox_unavailable`，不直接发送。已有待交付事件遇到机器人暂缺或暂停采样时保留，恢复后继续交接。显式关闭告警、取消对应目标关注或删除该币时取消相关待交付事件。

> 初版验收见第 9 节。2026-12-16 修订以本节约定为准，开发与验收核对 [frontend.md](frontend.md)《页面开发规则》、[code-review.md](code-review.md) 与 [LESSONS.md](../LESSONS.md)（L049、L089、L093、L206、L208、L213、L214）。

## 2026-12-16 采样与研判修订（#201–#207，R3）

- **用户可见行为**　Gate 按合约规格换算持仓，资金费率按结算周期归一。DEX 按所绑链和地址选池。链上连续追块，按区块时间统计完整的 1h 与 24h 窗口。在观察池和详情区分未知、追赶中和实测零值。页头可暂停或恢复全模块采样，保留观察池和历史。
- **影响面与待改文件**　仅改 `src/token-regime/{clients,feed,store,types,http,alerts,onchain,perp}.ts` 的相关部分、独立库 `token-regime.sqlite`、`web/src/TokenRegimePage.tsx` 与表单、对应 `test/`、`web/test/`、`web/browser/` 用例及本模块文档。沿用单页现有表格与一组三联时间轴，按来源时间显示，缺数留空，手机与桌面共用开关。最多 20 个观察币，窗口在库内统计，详情仍限制返回条数。
- **失败与回滚**　规格缺失或已过期时撤除对应指标。分片或落库失败不能跨越缺口，缺覆盖的流量不参与研判和充所告警。新增持久化信息须兼容旧库，不推测历史周期或覆盖。按现有流程回退 **v0.287.0**（`d2e38fc9`），保留独立库。旧版不识别采样暂停与新口径，回退后会恢复旧版采样及统计行为。
- **本次不做**　不改真实交易、平台监控源、全局模块开关、账号或部署。离线替身验证请求、失败恢复、重启、统计与页面事件，真实源可用性及在网数据不在本批验证范围内。

### 组件升级隔离（R3）

- 仅更新行情订阅、盘口和历史读取器时，执行器保持运行。将 Gate、Bybit 合约目录及共用校验从 `src/vendor/perpetual-exchanges.mjs` 提取至 `src/vendor/perpetual-contracts.mjs` 和配套声明，`src/token-regime/clients.ts` 直接读取目录。真正修改共用规格逻辑时，行情和执行器仍需一起更新。
- 保留原请求次数、超时、分页校验与缓存范围。目录失败时仍按规格缺失处理，不沿用旧值。用原组件指纹脚本及定向测试验证，不改安装、激活逻辑或验收条件。异常时按原流程回退至 **v0.287.1**，此拆分无需变更配置或迁移数据。

### 链上小跨度限幅退避与追块收敛（#203，2026-12-18）

- **问题与做法**：当公共 RPC 节点持续限制单次 `eth_getLogs` 跨度（如 3 块）且单轮市场轮询耗时较长（剩余等待不足 17s 无法触发空闲追块）时，若从已验证上限（9 块 / 30 块）向上探测失败后回落至最低档（3 块 / 10 块），每轮净推进将低于主网出块速度而导致积压发散。现于 `onchain_scan_cursors` 新增可空列 `retry_probe_wait`、`retry_probe_backoff`（由 `ensureColumns` 增量补齐）：向上探测失败后直接回到已验证上限档（9 块或 30 块）并对再次探测做指数退避（4 → 8 → 16 轮，跨重启持久化）；探测成功须实际跨过下档单片跨度才解除退避，静止链头不误升档也不反复试错；节点放宽限幅后按退避周期自动恢复至 10 块、40 块与 120 块预算。
- **失败与回滚**：维持每轮最多 3 片请求、严格连续区块与未知口径；回滚至 **v0.326.1** 时旧版忽略新增可空列，无数据迁移风险。

## 1. 定位、定级与四项对齐

### 1.1 目标与核心定位

在 `trading-platform` 新增纯只读研判与告警模块 **`#/token-regime`**（模块键 `tokenRegime`），打通「全市场初筛发现 → 重点币四维追踪 → 阶段状态机与人话证据 → 叠图复盘 → 飞书异动预警」闭环：

1. **全市场初筛雷达**：复用平台现有 11 所永续实时行情（`monitor.perpetual`）叠加公开合约批量数据，按极端资金费率、跨所费率差、短时涨跌幅（5m/15m/1h/4h/24h）与**按币计 OI 异动**自动筛选异常候选币，支持一键加入「深度观察池」。
2. **深度观察池（四维持续采样，独立 SQLite）**：对重点关注币种（如 `CAP`、`FF`、`STRN`、`ONDO`、`BTW` 等，活跃上限 20 个）持续采样并持久化落盘：
   - **a) 衍生品**：多所实时价差、8h/年化资金费率、Binance / OKX / Bybit 多粒度（`5m / 15m / 1h / 4h`）K 线与**按币计 OI** 历史；
   - **b) 链上（EVM 主网 `1` / BSC `56` / Base `8453`）**：Blockscout v2 与公共 RPC（`eth_getLogs` + Multicall3）追踪 Top 持仓集中度、CEX 热钱包净流入流出与大额转所，支持在页面给任意地址手动打标签（做市商 / 交易所归集 / 生态金库 / 锁仓等）；
   - **c) DEX 抛压**：DexScreener 多池买卖笔数比（`buys / sells`）、多周期成交量与池子深度；
   - **d) 估值与解锁台账**：DefiLlama TVL / FDV 比值 + 手动解锁日历，显式区分**「真外部抛压（空投 / 分散 VC / 公募 / 激励产出）」**与**「假内部解锁（生态 / 基金会 / 储备 / 未流通托管）」**。
3. **6 阶段状态机、叠图复盘与飞书告警**：
   - 输出明确可读的 6 阶段状态（**阴跌寻底**、**筑底/轧空温床**、**控盘主升**、**高位洗盘**、**高位派发预警**、**脉冲反抽**）及逐条人话证据（支持证据 + 冲突保留证据），**不做黑盒打分**；
   - 单币详情支持 **价格 + 按币 OI + 资金费率 + 链上大额充所** 同步时间轴叠图复盘；
   - 复用现有飞书监控机器人（`monitorRobot`），在确认阶段切换、大额充所、按币 OI 骤降或资金费率坍塌时发送结构化 Card 2.0 告警。

### 1.2 初版风险定级（R2）与边界约束

- **风险定级**：**R2（中风险）**。依据 [code-review.md](code-review.md) 第 2 节：本模块为纯只读行情/链上/DEX/估值采集、独立状态库 `token-regime.sqlite`、页面新增视图与 `monitorRobot` 通知，**不涉及**实盘交易下单、私钥或交易所 API 凭据、资产模块个人钱包地址解密、`config.json` / `secrets.json` 必填字段、`executor-live.sqlite` / `asset.sqlite` 表结构、root 导入助手、`install.sh` 或 systemd 单元。
- **用户可见行为**：侧栏新增「币种阶段研判」入口（CLI 入口默认开启，同 `capYt` / `apyx` / `exdivArb`，无需修改 `config.json`）；默认打开「初筛雷达 + 深度观察池总览」，点击任意观察币进入「单币四维详情与叠图复盘」；页面内置地址标签管理、解锁日历维护与飞书告警设置。
- **影响面**：仅运行在 `executor` 进程（`src/service/main.ts`、`src/service/executor-modules.ts`、`src/shell-view.ts`、`src/read-view.ts`），新增 `src/token-regime/*`、`src/service/token-regime.ts` 与前端懒加载页面 `web/src/TokenRegimePage.tsx` 等；不改动 `market` / `dex` / `control` 跨进程 IPC 协议，不改变 `oil` / `native-spread` / `cex-wick` 执行状态机。
- **失败与回滚边界**：
  - 独立 SQLite `token-regime.sqlite` 打开失败时自动降级为内存只读态并禁用写操作（写接口返回 `503`），绝不阻断 `executor` 与交易模块启动；任一外部数据源限流或地域封锁只降级该维度/单所，保留上次有效快照并标明状态；
  - **回滚基线**：当前最新主线版本 **`v0.266.0`**（提交 `c3951a07`）；编码合入并发布后，回滚目标为紧邻前序正式版（`sudo bash install.sh --version <前序版本>`）。旧版本完全不读写 `token-regime.sqlite`，遗留文件无害；经 `monitorRobot` 发入 `notify-monitor.sqlite` / `notify.sqlite` 的卡片仍沿用既有 `outbox` 结构，旧版本可无损发完或按 7 天保留期自动清理。
- **明确不做（本期范围边界）**：
  1. 不接实盘/模拟盘自动下单，不读写执行锁（L205）；
  2. 不新增 `config.json` / `secrets.json` 必填配置，不进设置页「从工作台导入」或「模块开关」（可通过页面内「后台采样/告警开关」停用采集与通知）；
  3. 写接口与需外网查询的 `/api/token-regime/search` 仅限已登录网页会话（只读令牌返回 `403 read_only`）；本地缓存快照与详情（`GET /api/token-regime/state`、`/detail`）已在 `src/read-token.ts` 以 `public` 范围（`touch: false`、0 外网请求、脱敏投影）向只读令牌开放；
  4. 链上追踪本期仅覆盖 **EVM 主网 (`1`)、BSC (`56`)、Base (`8453`)**，暂不含 Solana、Arbitrum 等其他链；
  5. 不引入黑盒评分模型、LLM 调用或付费 API（DefiLlama Pro / Nansen / Arkham）；观察池活跃币种上限 **20 个**。

---

## 2. 进程接线与现有能力复用

| 依赖能力 | 本仓库现有实现 | 本模块复用方式与降级处理 |
| --- | --- | --- |
| 11 所永续实时行情 | `monitor?.perpetual?.liveQuotes()`（`src/monitor/perpetual.ts`、`src/vendor/perpetual-venues.mjs` 6 CEX + 5 DEX） | 在 `executor` 内直接调用内存快照（拆进程模式下已由 `src/service/remote-monitor.ts` 同步到 `executor`，**零额外 WS 连接**）；若 `monitor.perpetual` 未配置或被 `monitor_state` 暂停，初筛雷达与衍生品维度自动切入 Binance/OKX/Bybit/Gate/Hyperliquid 公开批量 REST 兜底并在页头标注 |
| HTTP 连接池与中止信号 | `src/eth/http-pool.ts`（`createKeepAliveFetch`）、`src/any-signal.mjs`（`anySignal`）、`src/vendor/response.mjs`（`readJsonResponse`） | 全部外部 HTTP/RPC 请求统一使用 `anySignal`（严守 L206 防 Node 24.15 内存泄漏）与 `readJsonResponse` 字节上限校验 |
| EVM 多节点 RPC 与 ABI | `src/apyx/contracts.ts`（`DEFAULT_ETH_RPC_URLS`、`rpcEndpointLabel`）、`src/apyx/abi.ts`（`encodeAggregate3`、`decodeAggregate3`、`parseRawBigInt`、`scaleBigInt`）、`src/cap-yt/clients.ts`（`eth_getLogs` 分片模板） | 复用以太坊默认 RPC 池与 Multicall3 (`0xcA11bde05977b3631167028862bE2a173976CA11`) 编解码；补充 BSC (`56`) 与 Base (`8453`) 公开 RPC 池及独立节点冷却态 |
| 飞书监控机器人与 Card 2.0 | `src/service/main.ts`（`monitorRobot`）、`src/service/feishu-card.ts`（`buildFeishuCard`、`cardColumns`、`cardMetric`、`cardDivider`、`formatFeishuStamp`） | `shouldOpenMonitorOutbox` 同步纳入 `hasTokenRegime`；复用 `monitorRobotName` / `monitorNotify` / `monitorSendTest`，告警不受 `feishu-alerts.ts` 类别开关干涉，由本模块独立告警面板控制 |
| 前端组件与图表栈 | `web/src/StateViews.tsx`、`web/src/use-live-resource.ts`、`web/src/svg-plot.tsx`（`SvgPlot`、`createHoverStore`）、`web/src/api.ts` | 沿用 `.aster-module` + `.panel` + `.table-wrap` 设计令牌；使用 `createHoverStore()` 驱动三层同步时间轴叠图，零内联 `style=`、零 `<script>` |

---

## 3. 初筛雷达与四维采样口径

### 3.1 全市场初筛雷达

**数据来源与解决缺口**：
- 经核实，`PerpetualQuote` / `liveQuotes()` 提供 11 所的 `bid`、`ask`、`mark`、`last`、`fundingRate`、`fundingIntervalHours`、`nextFundingAt`、`comparable`、`delisting`、`assetClass`，**但不包含** `openInterest`、`volume24h` 与短时涨跌幅。
- 若对 200+ 个全市场永续逐币查历史 OI 会立即触发交易所 IP 限流，因此雷达采用**「11 所资金费率/价格内存读 + 4–5 条全市场批量 REST」**：
  1. **11 所实时费率与价差**：读取 `liveQuotes()`，剔除 `comparable === false`、`delisting === true` 与非加密标的（`assetClass` 为 `equity`/`etf`/`commodity`/`index` 默认过滤，提供开关可选）；校验 `|fundingRate| < 1`、`0 < fundingIntervalHours <= 168`、`fundingAt` 在 5 分钟内新鲜（不猜缺失周期），折算统一 `8h 费率 = fundingRate × (8 / intervalHours)` 与 `年化费率 = fundingRate × (8760 / intervalHours)`。
  2. **全市场批量按币 OI 与 24h 成交额**：每 60s（页面活跃查看时）或 120s（后台空闲）拉取全市场批量快照（共 4–5 个请求）：
     - **OKX**：`GET /api/v5/public/open-interest?instType=SWAP`（单次返回全市场 `oiCcy` **按币计 OI** 与 `oiUsd`）+ `GET /api/v5/market/tickers?instType=SWAP`；
     - **Bybit**：`GET /v5/market/tickers?category=linear`（单次返回全市场 `openInterest` **按币计**、`openInterestValue`、`price24hPcnt`、`turnover24h`）；
     - **Gate**：`GET /api/v4/futures/usdt/tickers` 的 `total_size` 为张数，乘同名有效 `/contracts` 规格的 `quanto_multiplier` 得到基础币数量，再乘价格得 USD。乘数无效时只保留张数，主所按已知持仓 USD 排名，OI/成交额只取两侧均已知的交易所。
     - **Hyperliquid**：`POST /info` `metaAndAssetCtxs`（`openInterest` 为按币计，`dayNtlVlm`）；
     - **Binance**：`GET /fapi/v1/ticker/24hr`（全市场 24h 涨跌幅与成交额，权重 40）；对筛出的 **Top 20 候选币**再按节流队列补查 `GET /fapi/v1/openInterest?symbol=<SYM>`（权重 1，字段 `openInterest` 为按币计）。
  3. **短时涨跌幅与 OI 异动基线**：
     - `radar-history.ts` 按时间、价格和各交易所持仓量分列存储双精度数值，每币保留最近 270 分钟内的分钟桶（含边界）。持仓量缺报不填零，同桶重报按最新的交易所集合覆盖，直接由每分钟报价快照与批量按币 OI 算出 `5m / 15m / 1h / 4h` 涨跌幅及 `ΔOI_15m% / ΔOI_1h% / ΔOI_4h%`；24h 涨跌幅和成交额来自批量行情，冷启动首轮即可使用。
- **候选自动打标与筛出条件**（满足任一即可入候选榜并按异动强度排序）：
  - **极负费率 / 轧空候选**：主流所 `rate8h <= -0.05%`（年化 `<= -54.75%`）；
  - **极正费率 / 过热候选**：主流所 `rate8h >= +0.05%`（年化 `>= +54.75%`）；
  - **跨所费率差**：同币 ≥ 2 所有效所 `max(rateAnn) - min(rateAnn) >= 40%`（约 `0.0365% / 8h`）；
  - **按币 OI 异动**：同覆盖所 `ΔOI_15m >= +8%` 或 `ΔOI_1h >= +15%`（急升），或 `ΔOI_1h <= -12%`（骤降）；
  - **短时剧烈波动**：`15m` 涨跌幅 `|ΔP| >= 5%` 或 `1h` `|ΔP| >= 10%`。
- **一键加入深度观察池**：
  - 点击雷达行的「+ 加入观察池」弹出轻量配置框：自动预填 `symbol`（如 `ONDO`），可选立即触发 DexScreener `/latest/dex/search?q=<SYMBOL>` 列出候选合约（展示链名、合约地址、DEX 流动性 USD）供用户**人工核验确认**后绑定链地址，也可**先仅以衍生品模式入池**后续再补填合约地址，严禁按同名代码自动盲绑未知合约（防同名假币）。

### 3.2 深度观察池：四维持续采样与口径

#### a) 衍生品维度（`Binance`、`OKX`、`Bybit` + 11 所实时）

| 交易所 | K 线接口（`5m / 15m / 1h / 4h`） | 按币计 OI 历史接口与字段 | 说明与边界 |
| --- | --- | --- | --- |
| **Binance** | `GET /fapi/v1/klines` | `GET /futures/data/openInterestHist`（`sumOpenInterest` 为**按币计**，`sumOpenInterestValue` 为 USD 计）；实时补充 `/fapi/v1/openInterest`（`openInterest`） | `openInterestHist` 上游仅保留最近 **30 天**；支持 `USDT`/`USDC` 永续（优先 `USDT`） |
| **OKX** | `GET /api/v5/market/candles` / `history-candles` | `GET /api/v5/rubik/stat/contracts/open-interest-history`（数组 `[ts, oiCont, oiCcy, oiUsd]` 中 `oiCcy` 为**按币计**）；实时 `/api/v5/public/open-interest`（`oiCcy`） | 单次最多 100 条、上限近 1440 点；限频 **10 req / 2s**（`code: 50011`） |
| **Bybit** | `GET /v5/market/kline?category=linear` | `GET /v5/market/open-interest?category=linear`（字段 `openInterest` 为合约/币计，单页上限 200 条） | 结合 `X-Bapi-Limit-Status` 限频保护与 `retCode: 10006` 冷却 |

- **防缺腿假骤降铁律**：各观察币在每家交易所独立探测合约是否存在、是否下架或遇地域封锁（`451`）。`token-regime.sqlite` 按 `(token_id, exchange, interval, bucket_ts)` **分所存储** `close_price` 与 `oi_coin`。计算整体 `ΔOI%` 时，**仅对前后两个比较时刻均成功且有效的相同交易所子集求并比对**（例如上一轮 `{binance, okx, bybit}`，本轮 `bybit` 超时，则本轮环比只能用 `{binance, okx}` 同集合比较），绝不允许因某家暂时断源导致总和少一块而触发假「OI 骤降」告警。
- **L214 续录保护**：重启恢复各币 `(exchange, interval)` 最大 `bucket_ts`，已确认的闭合历史桶不覆写，当前未闭合活动桶仅允许原位更新当前值或前进，不接收来源时间倒退。

#### b) 链上维度（EVM 主网 `1` / BSC `56` / Base `8453`）

每个观察币可绑定 1 条或多条 EVM 链的 ERC-20 合约 `(chainId, tokenAddress, decimals)`：

1. **双轨数据源设计（Blockscout v2 + 公共 RPC 兜底）**：
   - **Blockscout v2**：支持统一网关或实例路径（`GET /api/v2/tokens/{addr}/holders`、`GET /api/v2/tokens/{addr}/transfers`、`GET /api/v2/addresses/{addr}`）。注意当前 Blockscout 官方网关 `api.blockscout.com` 已要求 API Key，且 **BSC (`56`) 无官方免费 Blockscout 托管实例**；因此设计为：
     - 支持可选环境变量 `TOKEN_REGIME_BLOCKSCOUT_API_KEY` 与观察币/设置可选自定义 Blockscout URL；
     - 无 key 时 ETH/Base 若公开端点返回 `401 / 403 / 429` 或超时，立即进入 15–30 分钟冷却；BSC 默认直接走公共 RPC（除非用户配置了自建 BSC Blockscout）。
   - **公共 EVM RPC + Multicall3 兜底（全天候可用主保障）**：
     - 链 RPC 池：ETH（复用 `DEFAULT_ETH_RPC_URLS`）、BSC（`bsc-rpc.publicnode.com`、`bsc-dataseed.bnbchain.org`、`bsc.drpc.org`、`1rpc.io/bnb`）、Base（`base-rpc.publicnode.com`、`mainnet.base.org`、`base.drpc.org`、`1rpc.io/base`）。
     - **转账与 CEX 净流入扫描**　通过 `eth_getLogs` 监听 ERC-20 `Transfer`。每个链合约每轮最多 3 片，每片 40 块，轮次间重叠 2 块。冷启动先固定最近 300 块的起点，仅限制本轮终点。复核游标块哈希，轻重组时重扫最近 12 块，删除孤块、插入日志与推进游标同事务完成。按事件所在块时间归窗，用 `BigInt` 和 `decimals` 缩放后按采集时价格估算 USD。
     - **Top 持仓集中度**：Blockscout `/holders` 可用时取全网 Top 50 持有者并标明 `全网 Top 持仓（Blockscout v2）`；不可用（如 BSC 或无 key 冷却）时，用三链同址的 **Multicall3**（`0xcA11bde05977b3631167028862bE2a173976CA11`）批量读取 `totalSupply()` 及「已打标签地址 + 近期大额活跃地址 Top 100」的 `balanceOf()`，页面显式标明 **`已知/活跃地址快照（RPC Multicall3 降级，非全网完整榜）`**。

2. **地址标签库与 CEX 内部归集剔除**：
   - 内置常见 CEX 公开热钱包种子库（只读预置，标记 `内置 CEX 种子`，含 Binance/OKX/Bybit/Gate/Bitget 常见公开热地址）；
   - 页面支持对持仓榜、转账流中的任意地址**手动打标签**（支持「全局跨币生效」或「仅当前币种生效」）：
     - `cex_hot`（交易所热钱包/充币归集）
     - `cex_cold`（交易所冷钱包）
     - `market_maker`（做市商）
     - `treasury`（生态金库 / 基金会 / 项目团队解锁）
     - `dex_pool`（DEX 池子 / 路由合约）
     - `burn_lock`（黑洞 / 锁仓 / 质押合约）
     - `whale`（重点观察大户）
   - **CEX 净流入流出归因规则**：
     - `from ∈ 非 CEX` 且 `to ∈ {cex_hot, cex_cold}` → **充所流入（Inflow）**；若 `from ∈ market_maker` 额外标记 **`做市商充所`**，若 `from ∈ treasury` 额外标记 **`金库转所`**；
     - `from ∈ {cex_hot, cex_cold}` 且 `to ∈ 非 CEX` → **提币流出（Outflow）**；
     - **`from ∈ CEX` 且 `to ∈ CEX`（尤其同一交易所热/归集/冷钱包互转）** → 单独记为 `internal_cex_rebalance`（交易所内部归集），**严禁计入净充所量或触发大额充所砸盘告警**。

#### c) DEX 抛压维度（DexScreener）

- 接口：`GET https://api.dexscreener.com/latest/dex/tokens/{tokenAddresses}`（单次最多合并 30 个合约地址，20 个观察币仅需 **1–2 次请求/分钟**，远低于 300 req/min 限制）。
- 解析与过滤：筛选 `chainId + baseToken.address` 匹配绑定、且流动性 `liquidity.usd >= 1,000` 的池。按链与池地址去重，在已绑定集合共同选流动性最高的 5 个池，详情、合计及 FDV 候选共用这一组，按 5 分钟桶落盘：
  - `poolLiquidityUsd`（池总 USD 深度）、`volumeM5 / H1 / H6 / H24`；
  - `buysM5 / sellsM5`、`buysH1 / sellsH1`、`buysH24 / sellsH24`；
  - 衍生计算：`sellShareH1 = sellsH1 / (buysH1 + sellsH1)`、`buySellRatioH1`、`turnoverToLiqH1 = volumeH1 / poolLiquidityUsd`。

#### d) 估值与解锁台账（DefiLlama + 手动解锁日历）

- **DefiLlama TVL / FDV**：
  - 缓存 `GET https://api.llama.fi/protocols`（6 小时 TTL）辅助在添加币种时检索推荐 `protocolSlug`（仍须用户确认）；
  - 对绑定 `llamaProtocolSlug` 的观察币，每 15 分钟~1 小时拉取 `GET https://api.llama.fi/protocol/{slug}`，取 `currentChainTvls` 合计实时 TVL、历史 TVL 序列、协议 `fdv` 与 `mcap`；辅助价格取 `https://coins.llama.fi/prices/current/{chain}:{addr}`；
  - 若协议接口缺 `fdv`，按优先顺序交叉计算：`totalSupply(链上或手工录入) × 实时价格` → DexScreener `pair.fdv`，并标注来源口径；未绑定 DeFi 协议的纯功能/Meme 币标为 `不适用 TVL`（`tvlFdvRatio = null`），不显示误导性 `0`。
- **手动解锁日历（真假抛压分离）**：
  - 维护于 `token-regime.sqlite`（`token_unlock_events` 表），支持页面增删改：解锁时刻 `unlockAt`、数量 `amountTokens`、占流通比例 `pctCirculating`、类别 `category`、可选接收/监控地址 `sourceAddress`、备注 `note`。
  - **显式分类映射**：
    - **`external_real`（真外部抛压）**：`airdrop`（空投/积分兑付）、`vc_investor`（分散 VC / 早期私募）、`public_sale`（公募/打新解锁）、`mining_incentive`（流动性挖矿即时领卖）；
    - **`internal_nominal`（假内部解锁）**：`ecosystem`（生态基金）、`foundation`（基金会）、`reserve`（国库储备）、`team_locked`（多签锁仓/内部留存）。
  - 系统分别统计未来 **7 天 / 30 天** 的「真外部抛压（枚 / USD / 占流通%）」与「假内部解锁」；**状态机仅采信真外部抛压作为供给冲击证据**，假内部解锁仅在面板展示并配合关联地址监控（若某生态金库地址实际发生向 CEX/MM 转出，才由链上充所维度接管触发预警）。

---

## 4. 6 阶段状态机、人话证据与飞书告警

### 4.1 状态定义与确定性决策规则（无黑盒打分）

状态机输入为某观察币当前四维最新快照与近期窗口特征（全部纯函数实现在 `src/token-regime/types.ts` 对应引擎函数，可独立单测回放）：

| 阶段枚举 | 中文名称 | 核心价格位置与触发特征（须满足结构条件 + 人话实测证据） | 典型冲突保留观察 |
| --- | --- | --- | --- |
| `distribution_warning` | **高位派发预警** | **风控最高优先级**。前提：`14d/30d` 价格处于高位区间（分位 `>= 65%` 或距低点翻倍后高位放量）。满足 **≥ 2 条**派发证据（或极强链上充所 + OI 骤降）：① 近 24h 出现大额净充所或做市商充所；② 价格滞涨/跌破短期均线同时同集合按币 OI `4h/24h` 骤降（`<= -12%`）或放量不涨；③ 极正费率高位坍塌（回落至 `<= 0`）或 DEX 卖笔占比 `>= 60%` 且池深度下降；④ 未来 7d 存在大额「真外部抛压」解锁且链上出现转出备抛 | 若链上仍呈 CEX 净流出且仅单所费率转平，标注为保留证据 |
| `high_washout` | **高位洗盘** | 前提：处于阶段高位（`14d` 分位 `>= 60%`）且近期出现回撤（距高点回撤 `8%–25%`），或高位（`>= 65%`）短线震荡整固但尚未构成派发预警。未出现费率坍塌与 DEX 极端卖压 | 若回撤/震荡期间出现单维度大额充所（未达派发预警），留在高位洗盘并以 `[链上·冲突保留]` 显式警示，绝不误标阴跌寻底 |
| `controlled_markup` | **控盘主升** | 价格处于强势多头/突破上行结构（站稳短均线、`14d` 分位 `>= 45%` 且 `24h >= +6%` 或 `7d >= +12%`，且同集合按币 OI 同步增仓或温和抬升未出现空头回补式缩减），或高位（`>= 65%`、回撤 `< 8%`）强势横盘整理 | 若拉升期出现单维度大额充所（未达派发预警）或正费率极值过热，留在控盘主升并以 `[链上/衍生品·冲突保留]` 显式提示；负费率拉升标明轧空延续燃料 |
| `accumulation_squeeze` | **筑底/轧空温床** | 价格处于阶段低位/下跌后窄幅横盘（`14d/30d` 分位 `<= 40%`，近期不再创新低），且满足 ≥ 2 条：① 资金费率持续深度为负（`8h <= -0.04%`）或跨所负费差显著（空头拥挤）；② 价格横盘/止跌同时按币 OI 逆势上升（底部空头加仓提供燃料）；③ 链上出现 CEX 净流出提币或无大额充所，DEX 卖压衰减 | 若临近 7d 真外部抛压大额解锁，提示「解锁前谨防空头押注兑现」 |
| `dead_cat_bounce` | **脉冲反抽** | 短时（`1h >= +5%` 或 `24h >= +8%`）快速拉升但内部结构空虚：① 拉涨期间同集合按币 OI **明显下降**（`<= -5%`，空头平仓主导的脉冲拉升）；或② 中低位（`<= 65%`、距高点回撤 `>= 15%`）反抽同时伴随 CEX 净流入/DEX 卖压/临近真外部解锁且 OI 未同步增仓 | 若按币 OI 停止下降转升且未见充所，提示「观察能否升级为主升」 |
| `downtrend_bottoming` | **阴跌寻底** | 仅用于中低位（`< 65%`）下降趋势或无共振钝化状态，不满足「主升」「筑底/轧空」与「脉冲反抽」特征；处于高位区间（`>= 65%`）或强势急拉时绝不落入本阶段 | 若费率转入深度负值区间且价格企稳，提示「接近轧空温床观察区」 |
| `insufficient_data` | **样本积累中** | 冷启动尚不足以计算 14d 位置与按币 OI 趋势（如刚入池未完成历史回补或上游全断） | 明确列出缺失的维度与预计补齐条件 |

**逐条人话证据输出格式**：
- 每条证据结构：`{ id, dimension: 'perp' | 'onchain' | 'dex' | 'valuation', stance: 'supporting' | 'conflicting' | 'neutral', summary: string, measuredAt: number }`
- 示例：`"[衍生品·支持] Binance+OKX 按币 OI 近 24h 增仓 +19.4%（同集合对比），8h 资金费率仍为 -0.062%（年化 -67.9%），空头对抗形成轧空燃料。"`
- 示例：`"[链上·支持] 过去 6h 监测到标签地址「做市商 A」向 Binance 热钱包转入 1,850,000 枚（约 $412k，已剔除 2 笔 CEX 内部归集）。"`
- 示例：`"[解锁·中性] 未来 7 日存在 1,200 万枚生态基金解锁（归类：假内部解锁），未见链上向 CEX 转出前不计入外部抛压。"`

**防抖与迁移保护**：
- 常规切换需**连续 2 轮（默认 5 分钟/轮 = 10 分钟）**命中同一新阶段才正式变更状态并记录 `regime_history`；
- 高危例外：切入 `distribution_warning` 若同时存在「链上大额充所」+「同集合按币 OI 骤降」，**立即确认迁移**（0 延迟防错过风险预警）。

### 4.2 飞书监控告警规则（复用 `monitorRobot`）

复用 `src/service/main.ts` 的 `monitorRobot`（优先 `secrets.feishuMonitor` + `notify-monitor.sqlite`，回落 `secrets.feishu` + `notify.sqlite`），全部使用 `src/service/feishu-card.ts` 构建 Card JSON 2.0（红=派发/大额充所/OI 骤降，橙=费率坍塌/阶段警示，青=轧空温床/控盘主升切换，蓝=测试卡片），所有哈希仅含 `shortHex`，不含任何敏感凭据：

1. **阶段切换告警**：每次确认阶段迁移后触发（可勾选关注哪些目标阶段，默认全开或重点关注 `distribution_warning`、`accumulation_squeeze`、`controlled_markup`），冷却默认 30 分钟；正文附旧阶段 → 新阶段、驻留时长与前 3 条人话证据。
2. **大额充所告警**：仅流向 `cex_hot` / `cex_cold` 且 `from` 非同交易所地址时触发；按 `(chainId, txHash, logIndex)` 幂等去重；支持单笔 USD 门槛（默认 `$50,000`）与 1 小时滚动净充所 USD 门槛（默认 `$150,000`），若发送方带 `market_maker` 或 `treasury` 标签标题显著加注。
3. **按币 OI 骤降告警**：**强制同一固定可用交易所集合**比较 1h（默认 `<= -15%`）或 4h（默认 `<= -22%`）按币 OI 跌幅，且要求至少 1 家主流所单独确认下跌 `>= 10%`，配合冷却（默认 30 分钟）防连发。
4. **资金费率坍塌告警**：至少 2 所（或该币主所）最新 8h 资金费率从前 4h 均值高位（默认 `>= +0.04% / 8h`）骤降 `>= 0.05% / 8h` 至 `<= +0.005%` 或转负时触发，过滤单所瞬间毛刺。

---

## 5. 数据源限流与降级策略

| 数据源 | 调用路径 | 已知限流 / 约束 | 节流、缓存与冷却设计 | 局部降级策略 |
| --- | --- | --- | --- | --- |
| 平台 `monitor.perpetual` | `liveQuotes()` | 本机内存读取；`staleAfterMs = 30s` | 雷达 60s / 观察池 30s 直接内存读取，不额外建 WS | 未配置或暂停时，自动回落 Binance/OKX/Bybit/Gate/Hyperliquid 公开批量 REST 兜底，页头显式标示 |
| Binance Futures | `ticker/24hr`、`klines`、`openInterestHist`、`openInterest`、`premiumIndex` | IP 权重 2400/min；`openInterestHist` 仅存 30 天；部分服务器 `451` 地域拦截；`429/418` 封 IP | 全市场 `ticker/24hr`（权重 40）60s 共享缓存；观察池历史增量间隔 `>=300ms`；`429/418` 遵循 `Retry-After`（60–900s）冷却 | `451`/`429`/超时仅降级 Binance 腿，OKX/Bybit 及链上/DEX 照常运行；旧库数据保留并标陈旧 |
| OKX v5 | `public/open-interest`、`market/tickers`、`market/candles`、`open-interest-history` | `open-interest-history` 限 **10 req / 2s**（`50011`），单页 100 条 / 近 1440 点 | 全市场 `open-interest` 60s 共享缓存；观察池历史请求串行间隔 `>=350ms`；遇 `50011/429` 冷却 60s | 单腿失败不影响 Binance/Bybit；同集合 OI 对比自动剔除缺腿防止误判 |
| Bybit v5 | `market/tickers?category=linear`、`market/kline`、`market/open-interest` | `X-Bapi-Limit-Status`；`retCode: 10006` 限流；部分地区受限 | 全市场 `tickers` 60s 共享缓存；单币串行间隔 `>=250ms`；触发 `10006/429` 冷却 60s | 单腿降级，不阻塞其余交易所与状态机 |
| Blockscout v2 | `/tokens/{addr}/holders`、`/transfers`、`/addresses/{addr}` | 统一网关 `api.blockscout.com` 需免费 Key（5 RPS / 10万 credits/天）；无 Key 易遇 401/403/429；**BSC 无官方免费公共实例** | 可选环境变量 `TOKEN_REGIME_BLOCKSCOUT_API_KEY` 与自定义 URL；持仓榜慢轮询（10 分钟/手动刷新）；遇 401/403/429 立即冷却 15–30 分钟 | **无条件降级至公共 EVM RPC**：`eth_getLogs` 维持 CEX 转账追踪，Multicall3 读已知+活跃大户维持持仓集中度并标明局部口径 |
| 公共 EVM RPC (ETH/BSC/Base) | `eth_blockNumber`、`eth_getLogs`、`eth_call` (`Multicall3`) | `eth_getLogs` 公共节点限制单次 40–100 块跨度，QPS 低 | `createKeepAliveFetch` + `anySignal`（单节点 7s / 总预算 16s）；严格 **40 块/片、2 块重叠、单轮每链最多 3 片**；独立 `rpcCooldownUntil` & `logCooldownUntil` 45s | 按节点池自动轮转；全部节点失败时保留旧游标与旧快照，页面显示链上冷却状态，不阻塞衍生品/DEX |
| DexScreener | `/latest/dex/tokens/{addrs}`、`/latest/dex/search` | 免 Key；Pairs/Tokens/Search 限 **300 req/min** | **批量合包**：最多 30 个合约地址合并 1 次请求，每 60s 拉取（20 观察币仅 ~1–2 req/min）；搜索仅交互按需触发；429 冷却 60s | 保留上次 DEX 快照并标陈旧，状态机跳过依赖 DEX 的辅助条件 |
| DefiLlama | `api.llama.fi/protocols`、`protocol/{slug}`、`coins.llama.fi/prices` | 免费端点无公开数字，高频会遇 `429` | `/protocols` 目录缓存 6 小时；单币 `/protocol/{slug}` 15–60 分钟刷新；429 冷却 5 分钟 | TVL 缺失不填假 0；FDV 回退 `totalSupply × price` 或 DexScreener，比值置 `null` |

---

## 6. 独立数据库（`token-regime.sqlite`）表设计

沿用 `src/cap-yt/store.ts` 规范：`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000;`，打开失败自动降级为内存只读态，绝不触碰 `executor-live.sqlite` 或 `asset.sqlite`：

| 表名 | 用途与保留策略 |
| --- | --- |
| `watched_tokens` | 观察池币种清单（`id`, `symbol`, `display_name`, `llama_slug`, `total_supply`, `notes`, `enabled`, `created_at`, `updated_at`；上限 20 条） |
| `token_chains` | 观察币绑定的 EVM 链合约（`token_id`, `chain_id` ∈ `{1,56,8453}`, `token_address`, `decimals`, `blockscout_base_url`） |
| `address_tags` | 地址标签簿（`chain_id`, `address`, `token_id` 可空表全局, `tag_type`, `label`, `exchange_name`, `source` `builtin/manual`, `updated_at`） |
| `token_unlock_events` | 手动解锁日历（`id`, `token_id`, `unlock_at`, `amount_tokens`, `pct_circulating`, `category`, `pressure_class` `external_real/internal_nominal`, `recipient_address`, `note`） |
| `perp_bar_samples` | 分所 K 线与按币 OI 历史（主键 `(token_id, exchange, interval, bucket_ts)`；`5m` 留 14 天、`15m` 留 30 天、`1h/4h` 留 180 天；保存 `bootMaxBucketAt` 防倒灌） |
| `onchain_scan_cursors` | 每链每合约扫描进度（`chain_id`, `token_address`, `last_block`, `last_block_hash`, `last_scan_at`, `last_error`） |
| `onchain_transfers` | 按 `(chain_id, tx_hash, log_index)` 唯一。大额与标签相关流水保留 30 天，未标记的小额普通转账保留 24h 加 5 分钟，支持补标签重算 |
| `sampling_settings` | 独立的全局后台采样开关，旧库默认开启，存储不可用时保持停采 |
| `onchain_holder_snapshots` | Top 持仓集中度快照（`token_id`, `chain_id`, `captured_at`, `source_mode`, `top10_pct`, `top20_pct`, `holders_json`） |
| `dex_samples` | DexScreener 5 分钟桶样本（`token_id`, `bucket_at`, `liquidity_usd`, `volume_h1`, `buys_h1`, `sells_h1`, `pools_json`；保留 30 天） |
| `valuation_samples` | DefiLlama TVL / FDV / MCap 采样（`token_id`, `bucket_at`, `tvl_usd`, `fdv_usd`, `mcap_usd`, `source`；保留 90 天） |
| `regime_history` | 确认后的 6 阶段切换日志（`id`, `token_id`, `from_regime`, `to_regime`, `switched_at`, `evidences_json`） |
| `alert_config` / `alert_state` / `alert_history` | 飞书告警单行 JSON 配置（带乐观锁 `revision`）、规则冷却/武装状态（重启保留防重复）与近 200 条触发历史 |

每小时执行一次过期数据清理与 `PRAGMA wal_checkpoint(PASSIVE)`。

---

## 7. 页面布局、交互与 HTTP 接口

初筛雷达[在本机记住](frontend.md#行情与机会列表的筛选记忆)标签、交易所、资产口径、排序和搜索词。当前雷达没有所选交易所时显示全部所。

### 7.1 页面位置与布局规范（`#/token-regime`）

- **导航归属**：登记在 `web/src/workspace-nav.ts`，建议置于 **`market`（市场与机会）**工作区末尾（位于 `var-screener` 之后，文案「币种阶段研判」，对应侧栏所有市场雷达工具聚合在一起；注：`workspace-nav.ts` 中已预留但暂空的 `research`「研究室」工作区若后续确认需专门启用，仅需将该条目 `workspace` 从 `'market'` 改为 `'research'` 一行即可切换）。
- **样式与 CSP**：对照本仓库 `CapYtPage.tsx` 与 `VarScreenerPage.tsx` 复用 `.aster-module`、`.panel`、`.section-head`、`.table-wrap`、`.status-pill` 与 `tokens.css` 变量；新增专用样式写入 `web/src/styles.css` 末尾 `.token-regime-*` 小节，**零内联 `style=`、零 `<script>`、零外域 `<img>`**；支持 `1280×800` 与 `390×844` 双视口无横向溢出（宽表包裹在 `.table-wrap` 内独立滚动）。
- **页面四大区块结构**：
  1. **页头与状态总览**：标题「币种阶段与见顶见底研判」、「立即刷新」按钮（10s 冷却）、汇总健康胶囊（`数据源正常` 或 `部分降级：…`，点击展开 11 所永续 / 3 所 OI 历史 / Blockscout & RPC / DexScreener / DefiLlama / SQLite 状态）、4 格 KPI 卡（雷达候选数 / 观察池币数 / 高危派发或轧空币数 / 近 24h 告警）。
  2. **区域一：全市场初筛雷达（可折叠切换）**：
     - 筛选栏：异动标签（全部 / 极负费率 / 极正费率 / 跨所费差 / OI 异动 / 短时剧变）、交易所多选、搜索框、资产口径（仅加密 / 全部）；
     - 雷达表：币种、当前价、短时涨跌（15m/1h/24h）、主流所 8h 费率 & 最大跨所费差、按币 OI（标注主源所）& 1h 异动%、触发标签、操作（「+ 加入观察池」或「查看详情」）。
  3. **区域二：深度观察池总览 & 添加表单**：
     - 观察池总览表：币种（含已绑定链徽标）、当前阶段徽章（6 阶段彩色胶囊）、核心人话证据一句话摘要、24h 涨跌、8h 费率、同集合按币 OI 24h 变化、24h CEX 净流入 USD、DEX 买卖比、TVL/FDV、操作（「复盘详情」「移出」）；
     - 「+ 添加观察币」折叠表单：输入符号 → 可选调用 DexScreener 搜索推荐主网/BSC/Base 合约列表 → 人工确认 `chainId + tokenAddress + decimals`（或先纯衍生品入池）+ 可选 DefiLlama slug 与总供应量。
  4. **区域三：单币四维详情与同步叠图复盘（选中观察币时展开/进入 `#/token-regime/<id>`）**：
     - **顶部研判结论卡**：大号 6 阶段徽章 + 驻留时长 + 逐条人话证据列表（支持证据绿/橙标识 + 冲突保留证据灰标识）+ 阶段切换历史时间线；
     - **三联同步时间轴叠图复盘（复用 `SvgPlot` + `createHoverStore()`）**：
       - 控制条：时间窗（`24h / 3d / 7d / 30d`）、粒度（`5m / 15m / 1h / 4h`）、按币 OI 显示方式（`同集合合计` / `分所对比`）、可选开关「主图叠加 OI 归一化曲线」；
       - **上层主图（价格 + 阶段背景色带 + 链上大额充所锚点）**：`underlay` 绘制历史阶段区间底色，主折线绘制价格（可选叠归一化 OI 虚线），`overlay` 绘制大额充所（红向下标记，做市商充所高亮）/ 大额提币（绿向上标记）并绑定悬停详情；
       - **中层副图（按币计 OI 曲线）**：多所或同集合 `oiCoin` 折线 + `overlay` 对齐绘制大额充所竖线；
       - **下层副图（资金费率曲线）**：多所 8h 折算资金费率折线 + `0%` 虚线参考线 + 大额充所竖线对齐；
       - 三层共享同一个 `HoverStore`，指针或方向键移动时联动高亮同一时刻的「价格 + 按币 OI + 资金费率 + 附近充所事件 + 所属阶段」。
     - **四维明细 2×2 卡片**（手机端 `< 900px` 折单列）：
       - 衍生品卡：11 所实时资金费率/价差明细 + Binance/OKX/Bybit 按币 OI 与覆盖可用性；
       - 链上大户与充所卡：Top 持仓集中度表（显示口径标签 + 每行「打标签」按钮）+ 近期大额转账流（标注普通充所 / 做市商充所 / CEX 内部归集已剔除）+ 地址标签簿编辑；
       - DEX 抛压卡：主力池深度、5m/1h/24h 成交量、买/卖笔数与买卖比；
       - 估值与解锁卡：DefiLlama TVL / FDV / MCap + 未来解锁日历表（显式红标签「真外部抛压」vs 灰标签「假内部解锁」+ 新增/编辑/删除按钮）。
  5. **区域四：飞书监控告警折叠面板**（参考 `CapYtAlertsPanel.tsx`）：机器人状态、4 类告警开关与门槛、冷却分钟数、乐观锁保存、发送测试卡片、近 100 条触发记录。

### 7.2 HTTP 接口清单（全部要求 `request.access === 'session'`）

| 方法与路径 | 说明与校验边界 |
| --- | --- |
| `GET /api/token-regime/state` | 接入 `ReadViewCache`（204/增量）；返回页头健康胶囊、KPI、全市场初筛雷达快照与深度观察池总览列表 |
| `GET /api/token-regime/detail?id=<id>&range=7d&interval=1h` | 接入 `ReadViewCache`；返回单币当前 6 阶段结论、全部证据、阶段切换历史、四维明细与叠图对齐序列 |
| `GET /api/token-regime/search?q=<sym>` | 按需查询 DexScreener 合约候选与本地缓存的 DefiLlama slug 候选（带限频与超时保护） |
| `POST /api/token-regime/refresh` | 单飞手动强制刷新全市场雷达或指定观察币（10s 冷却，`x-pa-executor: 1`） |
| `POST /api/token-regime/sampling` | 仅会话，提交 `{ enabled, tokenId?, requestId? }`。省略 `tokenId` 切换全局，否则只设置观察币。返回最新状态 |
| `POST /api/token-regime/watchlist/save` / `delete` | 新增/编辑/移除观察币及链合约绑定（严格校验地址 `0x[0-9a-fA-F]{40}`、上限 20 个、写后递增 `writeEpoch` L089） |
| `POST /api/token-regime/tags/save` / `delete` | 增删改地址手动标签（枚举校验 `tag_type`、长度上限，写后重算链上 CEX 流入与集中度口径） |
| `POST /api/token-regime/unlocks/save` / `delete` | 增删改手动解锁事件（按类别映射 `external_real` / `internal_nominal`） |
| `GET /api/token-regime/alerts` | 返回飞书告警配置（带乐观锁 `revision`）、当前扫描状态与历史记录 |
| `POST /api/token-regime/alerts/config` / `test` | 保存告警配置（`expectedRevision` 冲突返回 `409 stale_revision`）或经 `monitorRobot` 直发公开测试 Card 2.0（60s 冷却） |

---

## 8. 待改与新增文件清单及最小验证计划

### 8.1 待改与新增文件清单

- **后端新增**：
  - `src/token-regime/contracts.ts`：三链（ETH/BSC/Base）RPC 池、Multicall3 常量、内置 CEX 热钱包种子、校验与错误脱敏工具；
  - `src/token-regime/types.ts`：类型定义、6 阶段状态机纯函数、人话证据生成器与按币 OI 同集合比较纯函数（零 `node:*` 依赖）；
  - `src/token-regime/clients.ts`：Binance/OKX/Bybit 批量与历史 K 线/OI、Blockscout v2、多链 EVM RPC（`eth_getLogs` + Multicall3）、DexScreener 与 DefiLlama 客户端（统一 `anySignal`、`createKeepAliveFetch`、`readJsonResponse`）；
  - `src/token-regime/store.ts`：独立 `token-regime.sqlite` 持久层与内存降级；
  - `src/token-regime/alerts.ts`：4 类告警评估、防误报约束与飞书 Card 2.0 构造；
  - `src/token-regime/feed.ts`：初筛雷达循环 + 观察池四维调度器、单飞刷新与停机排空；
  - `src/token-regime/http.ts` & `src/token-regime/module.ts`：会话级 HTTP 路由与 `ExecutorModule`；
  - `src/service/token-regime.ts`：服务层管理器封装（对齐 `src/service/cap-yt.ts`）。
- **后端改动**：
  - `src/shell-view.ts`：`ShellView['modules']` 增加 `tokenRegime?: boolean`；
  - `src/service/executor-modules.ts`：`SERVICE_MODULE_KEYS` 与 `shellKeys` 增加 `'tokenRegime'`；
  - `src/service/main.ts`：`shouldOpenMonitorOutbox` 纳入 `hasTokenRegime`；初始化 `openTokenRegime`（注入 `monitor?.perpetual?.liveQuotes()` 与 `monitorRobot`）、登记 `moduleManifest` 与停机清理、CLI 默认传 `tokenRegime: {}`；
  - `src/read-view.ts`：`displayGets` 注册 `/api/token-regime/(?:state|detail)` 以支持 204/增量缓存协商。
- **前端新增**：
  - `web/src/token-regime-form.ts`（无 DOM 纯函数：筛选/排序/表单校验/请求构造/三联叠图序列投影与格式化）；
  - `web/src/TokenRegimePage.tsx`（总览雷达+观察池+单币四维详情与叠图复盘，懒加载）；
  - `web/src/TokenRegimeAlertsPanel.tsx`（飞书告警配置与历史面板）。
- **前端与文档改动**：
  - `web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`（懒加载切片、`ICONS`、`RETAINED_MODULES`）、`web/src/styles.css`（末尾追加 `.token-regime-*` 令牌样式）；
  - `docs/frontend.md`、`docs/plan.md`（实现与验收完成后回填页面对照与状态表）。
- **预览与测试新增**：
  - `scripts/dev-token-regime.ts`（离线替身服务，预置多阶段合成样本与假数据源，零外网）；
  - `test/token-regime.test.ts`（6 阶段状态机与防抖、同集合按币 OI 防缺腿误报、CEX 内部互转剔除、L214 续录、Blockscout 401/429 降级 RPC、SQLite 损坏降级、会话鉴权与只读令牌 403）；
  - `test/token-regime-alerts.test.ts`（4 类告警触发、去重、冷却、`409 stale_revision`）；
  - `web/test/token-regime-form.test.mjs`（表单校验、前后端边界一致性、叠图数据投影）；
  - `web/browser/token-regime.test.mjs`（`1280×800` & `390×844` 双视口 Chromium 验收）。

### 8.2 最小必要验证计划（编码实施阶段执行）

1. 类型检查与构建：`pnpm check`、`pnpm build:web`；
2. 架构与导航回归：`node --test test/architecture.test.ts test/executor-modules.test.ts test/workspace-nav.test.ts test/read-view.test.ts test/read-token.test.ts`；
3. 本模块单测：`node --test test/token-regime.test.ts test/token-regime-alerts.test.ts web/test/token-regime-form.test.mjs`；
4. 离线浏览器验收：`node scripts/dev-token-regime.ts` 替身服务 + `web/browser/token-regime.test.mjs` 实测 `1280×800` 与 `390×844` 双视口，核验初筛雷达一键入池、单币三联同步叠图悬停、地址手动打标签、真假解锁日历区分、告警配置保存与测试卡片发送，确认零横向溢出、零内联 `[style]`、零 CSP/控制台报错；
5. 独立审查：编码完成后按 [code-review.md](code-review.md) R2 规范由独立只读子代理审查，关闭全部 P0/P1 并留存 `docs/reviews/` 审查记录后合入发布；真实外网接口（Binance/OKX/Bybit `451`/限流及 Blockscout/BSC RPC 实测延迟）于上线后按 [live-results.md](live-results.md) 观察补充。

---

## 9. 实现回填与接口口径说明

### 2026-12-27 修订（量化审计 P1-13..15 & P2-28 后端，回滚版本 `v0.392.1`）

- **P1-13 历史 OI 缺口排除未闭合活动桶**：`store.perpOiGaps` 按 `1h`（`< floor(now / 3_600_000) * 3_600_000`）与 `4h`（`< floor(now / 14_400_000) * 14_400_000`）分别收紧上界，仅统计近 30 天已闭合 K 线桶的按币 OI 缺口，消除新周期开启后因活动桶 `oi_coin IS NULL` 造成的 `history_oi` 假降级、单币 `perpVenueCoverage.available` 误置 `false` 及提前写入 `perp_oi_retry` 退避计数。
- **P1-14 同集合按币 OI 回退链与叠图集合对齐**：`feed.ts` 的 `oiSharedVenues` 回退顺序补齐 `cmp24h -> cmp4h -> cmp1h`（再回退实时所集合），`detailView` 将 `summary.oiSharedVenues` 与历史 K 线实际含 OI 的交易所集合 `oiVenues` 求交集（非空取交集，为空回退 `oiVenues`），避免冷启动 `< 4h` 时混入无历史表的 `gate` / `hyperliquid` 导致叠图 `oiCoinSameSet` 全序列置空。
- **P1-15 按币 OI 全缺失门控与可空指标证据文案**：`evaluateTokenRegime` 在 `oiSharedVenues` 为空且 `oiChange1hPct / oiChange4hPct / oiChange24hPct` 全为 `null` 时返回 `insufficient_data`（运行期已确认阶段仍由 `applyRegimeDebounce` 断流保护保留，不误发切换告警）；清除证据文案中的全部 `?? 0`，对未知涨跌幅、回撤与 OI 变化显式标注未知或省略，杜绝伪造 `+0.0%` 与假「OI 平稳」。
- **P2-28 客户端时钟、批量负 OI 过滤与单补错误透传**：`clients.ts` 的 `parseRetryAfterMs` 对齐注入 `now()` 并对 HTTP-date 同样施加 `5_000ms` 下限；OKX 与 Hyperliquid 批量行情统一复用 `parseOi` 过滤负值并保留实测零值；`oiOnly` 单补历史 OI 失败时透传子请求真实错误文案，不再覆写为「无合约数据」。零表结构与配置变更，可无损回滚 `v0.392.1`（兼容 `v0.391.2`）。

### 2026-12-19 修订（二批审计 P1-17..22，回滚版本 `v0.327.0`）

- **P1-17 Bybit 单边 OI 口径归一与升级/回滚隔离**：Bybit V5 `/v5/market/tickers` 与 `/v5/market/open-interest` 优先读取 `singleOpenInterest` / `singleOpenInterestValue`，缺省将双边 `openInterest` / `openInterestValue` 折半对齐 Binance/OKX/Gate 单边口径；`perp_bar_samples` 通过 `ensureColumns` 新增独立列 `oi_coin_v2` / `oi_usd_v2` 隔离升级前 Bybit 双边历史桶（消除升级瞬间 `-50%` 误报），同时在旧列继续回填双边值以保证回滚至 `v0.327.0` 零跳变。
- **P1-18 防抖断流保护**：`applyRegimeDebounce` 在 `evaluated.candidate === 'insufficient_data'` 且 `prev.confirmed !== 'insufficient_data'` 时保留上一有效阶段与 `confirmedSince` 并清零 `pendingCandidate/pendingCount`，避免短暂断源抹掉确认阶段并导致恢复后丢失迁移历史与飞书告警。
- **P1-19 OI 历史限流传播与空洞单向回补**：Binance `openInterestHist`、OKX `open-interest-history`、Bybit `open-interest` 不再静默吞掉 `429/418/451/50011/10006` 错误，统一触发对应场所冷却；`store.upsertPerpBars` 在严守 L214（绝不覆写任何非空已确认历史值）前提下，对已闭合但 `oi_coin`/`oi_usd`（Bybit 为 `oi_coin_v2`/`oi_usd_v2`）仍为 `NULL` 的历史桶开放单向 `COALESCE` 补齐。
- **P1-20 业务错误码严格校验与结构化 `notListed`**：OKX 批量/历史与 Bybit 历史严格校验 `code === '0'` / `retCode === 0`，非零未知业务码按临时错误处理（仅已知无合约码如 OKX `51001`、Bybit `10001` 或正常空表返回 `notListed: true`）；`feed.ts` 改用 `vr.ok || vr.notListed === true` 判定 100 根历史回补是否结案，移除 `error.includes('无')` 文本启发。
- **P1-21 重定向与自定义 Blockscout 隔离**：`fetchJson` 强制 `redirect: 'error'` 封堵经 302 重定向绕过 SSRF 校验的路径；`fetchHolders` 仅在命中链默认内置 Blockscout 域名时附带 `TOKEN_REGIME_BLOCKSCOUT_API_KEY`，自定义 `customBlockscoutUrl` 零凭据外泄并使用独立冷却键 `blockscout:<chainId>:<base>` 避免污染全链默认冷却。
- **P1-22 持仓快照合约归属与换绑即时失效**：`onchain_holder_snapshots` 通过 `ensureColumns` 新增 `token_address` 列，`getLatestHolderSnapshots` 与 `token_chains` 按 `(token_id, chain_id, token_address)` 联表过滤；`saveWatchedToken` 删改链合约时同步清理过期快照并在 `feed.ts` 重置 `rt.lastHolderAt = 0` 使新合约立即刷新。

### 2026-12-16 修订

- **#201、#202**　`perp.ts` 共用每期原值、小时周期、来源与时间校验。Bybit 取 ticker 小时或合约目录分钟，Gate 取合约目录秒，Binance 只采纳 `fundingInfo` 明示周期，Hyperliquid 按 1h。资金费率最长有效 5 分钟，标准 8h 为原值乘 `8 / 周期小时`，年化百分数再乘 `1095 × 100`。历史只向来源时间所属活动桶写入，比较使用同合约的前 4 个小时桶内可用值。旧列无原始周期，保留但不回推，新读写使用 `funding_rate_8h_v2` 与 `funding_at_v2`。Gate OI 只在本轮及内存雷达使用。雷达按参与字段最早的来源时间过期，详情只用当前小时的 OI 桶兜底。坍塌比较剔除前一小时和同合约倒序到达的当前费率。观察币 ID 固定对应同一符号。Binance 单币 OI 核对合约和时间，合并同合约费率时优先最新有效来源，发布雷达时为观察池中各合约记录有效费率的最新来源时间，包含仅在雷达更新的币种。持久化之前也检查该时间，预筛及页面读取不推进此时间。
- **#203**　落后链头时保留 `truncated`。常规市场轮询之间，每隔 15 秒仅给有积压或 BSC 的绑定安排独立 RPC 轮次，常规刷新优先。分片、区块头时间、规范哈希或事务失败保留上次进度。每轮以规范块时间记录 `covered_from`、`covered_to`，旧游标仍可续扫，缺覆盖证明的旧流水只在库中保留，明细和汇总均核对当前绑定、精度和区块范围。取日志前后复核原游标与本轮终点，轻重组处理范围限回看的 12 块。连续失败时，下一轮依次缩至 40、10、3 块，并在游标中记录重试范围。重试成功但仍有积压时，对 3 块和 10 块两档都先从 1 片逐步增加至 3 片，再尝试更大跨度，最终恢复 120 块上限。每轮都受 16 秒和最多 3 片限制。若实际吞吐持续低于链上出块速度，窗口维持补扫状态。若分轮回放重组区间，先移除孤块余段，避免前移的同一笔交易被误去重。换绑或换精度重扫时逐段替换旧流水。
- **#204**　地址相同可合并 HTTP 请求。SQLite 保留 `binding_key` 与 `sampled_at`，无绑定证明的旧样本、换绑前的样本和过期样本不参与当前研判。DEX 时效 5 分钟，估值 20 分钟，DEX 回退的 FDV 按最新有效池选取并显示链、池来源。深度、成交量或交易笔数缺失和非法时整批降级，保留旧样本原始时间。估值健康度按已启用协议的实际请求结果与时间计算，跳过采样时不刷新成功状态。
- **#205、#206**　按最晚的覆盖起点与最早的已扫区块时刻取多链交集，1h、24h 分别按闭区间求和。任一绑定失败、补扫未完、块头超过 5 分钟、窗口太短、充提缺价或查询失败，受影响窗口标为未知，不充当零流量证据。只有完整 1h 才评估单笔及净充所告警，按链、交易哈希、日志索引保留最近 65 分钟去重记录。统计使用全窗口 SQL，详情返回所选时段最近 150 笔关键流水，表格显示 12 笔，图中最多 40 个锚点。标签变更和按行号分批重算流水在同一事务，任一步失败均回滚。
- **#207**　全局暂停后中止在途请求，丢弃未提交结果，保留已提交样本、游标、标签、历史和告警设置。不发起雷达、单币采样、手动刷新、候选检索或自动告警。手动测试卡片分别显示告警配置和采样状态。单币暂停停止该币深度采集与自动告警，切换会中断当轮采样，保留无关候选检索。重启保留两级设置，普通保存不改变开关，恢复后下一轮或手动刷新续采。编辑或超时中断时不显示刷新成功。手动刷新仅复用能覆盖目标和请求内容的任务，单币刷新只有覆盖全部启用的链合约时才能解除 DEX 降级。全量超时提示保留至下一次全量完成。轮询先执行到期清理，超时后优先补采未完成的币种。总览和详情分别标明失联及快照时间，重读成功后才恢复当前状态。
- **验证范围**　Windows 原生 `node --test test/token-regime*.test.ts web/test/token-regime-form.test.mjs` 使用临时库和离线替身。补充 `web/browser/token-regime.test.mjs` 的启停、刷新和请求计数场景。类型、构建、浏览器及 CI 由集成会话验收。

### 初版实现记录

- **模块边界与会话安全**：全部 `/api/token-regime/*` 路由均显式执行 `request.access === 'session'` 校验（只读令牌返回 `403 read_only`），未加入 `src/read-token.ts`；仅 `GET /api/token-regime/state` 与 `GET /api/token-regime/detail` 注册入 `src/read-view.ts` `displayGets` 参与 204/增量视图缓存。
- **防误报与降级实装**：
  - 同集合按币 OI 比较纯函数 `compareSameVenueOi`（`src/token-regime/types.ts`）同时服务于初筛雷达、观察池 6 阶段状态机与 OI 骤降告警，单所断源缺腿自动从交集剔除；
  - CEX 内部归集 `internal_cex_rebalance` 由 `classifyTransferFlow` 统一归因并在页面新增/删除手动地址标签后即时重算 `onchain_transfers`，绝不计入净充所量、三联叠图锚点或大额充所告警；
  - Blockscout v2 仅对存在默认实例或自定义 URL 的链（ETH/Base）尝试，遇 `401/403/429` 进入 20 分钟冷却并无条件降级至公共 EVM RPC Multicall3（BSC 默认直走公共 RPC），页面明确展示数据源口径徽章；
  - `shouldOpenMonitorOutbox` 纳入可选参数 `hasTokenRegime` 以兼容已有调用并确保独立行情告警出站队列 `notify-monitor.sqlite` 在仅有本模块时也可开启。
- **离线预览与本地验收**：
  - 离线替身：`pnpm build:web; node scripts/dev-token-regime.ts [--port 4743]`（预置 `ONDO` 高位派发预警与 `CAP` 轧空温床多阶段样本、做市商充所与 CEX 内部归集流水、真外部抛压 vs 假内部解锁日历）；
  - 单测与回归：`test/token-regime.test.ts`、`test/token-regime-alerts.test.ts`、`web/test/token-regime-form.test.mjs` 与全仓架构/导航/read-view/read-token/any-signal 回归测试全绿；
  - 浏览器验收：`web/browser/token-regime.test.mjs` 在 `1280×800` 与 `390×844` 双视口与生产严格 CSP 下实测通过，三联同步 `SvgPlot` 悬停联动、初筛雷达一键入池（人工核验合约）、地址手动打标签、飞书告警保存与测试卡片发送全绿，零横向溢出、零内联 `[style]`、零 CSP/控制台错误。
