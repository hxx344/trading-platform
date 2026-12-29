# 跨所资金费套利监控（fundingArb）

## 多腿求解的 CrossEx 对比范围（2026-12-29，R3）

实时合约目录与静态回退均可将 Hyperliquid 主盘与 Gate、Binance、OKX、Bybit 一起计入跨所资金利用率基准。实时目录要求主盘空标签和 USDC 结算，不把 xyz、para、io 作为主盘；明确为空的限价数量上限按主盘委托金额限制处理。此项是利用率估算，实际委托另核验原生规格与容量。原生多腿候选范围不变。回滚与交易主路径一致，见 [CrossEx](crossex.md#hyperliquid-主盘跨所交易2026-12-29r3)。

## 机会榜和多腿求解筛选记忆（2026-12-29，R2，回滚 v0.405.0）

机会榜在本机记住搜索词（最多 40 字符）、最低净年化、最大回本天数和筛选面板开合。多腿求解记住通过格式及类别校验的锚定标的，其他测算参数沿用已应用的值。两页继续分开保存，首次请求使用恢复后的筛选，页码从 1 开始。输入后立即离开也会保存有效条件，查询仍按原间隔防抖。机会榜切换预设保留搜索词，重置筛选时清空。多腿求解重置或恢复精选参数会清空锚定标的。详见[各页筛选记忆](frontend.md#行情与机会列表的筛选记忆)。

## 跨所套利精选默认筛选：高 FDV、低波动与双腿强流动性（2026-12-29，R2，回滚版本 v0.402.0）

针对跨所资金费套利机会榜与多腿求解默认展示大量微市值、高波动脉冲币和流动性薄弱组合的问题，在 `#/funding-arb` 两个页签（并与合约价差、资金费率排行共用 `src/vendor/perpetual-curated.ts` 统一口径）默认启用 **「精选：高FDV低波强流动」** 预设，并提供顶部一键切换 **「全市场」** 与模式感知的「重置筛选」。

- **共享默认口径（`CURATED_DEFAULTS`）**：加密标的须满足市值排名 `<= 100`（Top 100）**或**有效估值（`fdvUsd ?? marketCapUsd`）`>= $1B`（非加密 RWA/权益标的跳过 CoinGecko 加密估值门槛；基本面预热或缺失时 fail-closed 不放行）；双腿短板 24h 成交额 `>= $5M` 且短板 OI `>= $5M`；跨所年化费差标准差 `σ <= 10%`（`maxStdAnn = 0.10`）并满足 30 天/7 天稳健度与排除方向翻转；默认排除 `kraken`。
- **OI 未披露场所与 Variational 透明降级**：全部已接入永续场所（含 `lighter`、`rh-lighter`、`aster`）均已提供核实口径的单边持仓量，不再走 OI 未披露豁免；仅天然无合约持仓量的期现合成现货腿（`hl-spot`、`hl-staked`）留在 `OI_UNSUPPORTED_VENUES`，在精选默认开启 `allowUnsupportedOiByVolume = true` 时按 24h 成交额 `>= max(minVol, minOi)`（默认 `$5M`）放行并显式标注 `OI 未披露·按量核验`（支持一键关闭为严格拒放）；对无 30 天已结算 API 的 `variational`，在 30 天窗口下透明降级采用 7 天 15 分钟采样并标注 `7d采样`，仍严格要求样本覆盖充足、主导方向为正、未翻转且 `stdDiff <= 0.10`（不满足即 fail-closed）。
- **场所范围与边界说明**：当前代码库已接入场所为 `binance`、`bybit`、`okx`、`bitget`、`gate`、`hyperliquid`、`lighter`、`aster`、`rh-lighter`、`entropy` 与 `variational`（`kraken` 默认排除）；**`qfex` 与 `backpack` 尚未接入本仓库**。本批不改动 `资金费组合`（`#/fundingbook`）、下单执行、凭据、SQLite 表结构或服务器部署。
- **缓存、只读令牌与回滚**：机会榜与多腿求解沿用 `peekFundamentals` / `peekAllMetrics` / `tokenRegimeMetrics` 零网络内存快照，并将基本面就绪状态、修订号与源过期时刻纳入缓存失效（L208），多腿求解页同步暴露 `fundamentalsStatus` 预热提示；会话与公共只读令牌均经既有显式投影与参数白名单校验，拒绝未知、重复与非法参数。无存储迁移，可直接回滚至 [v0.402.0](https://github.com/hxx344/trading-platform/releases/tag/v0.402.0)（`32639b71`）。

## 多腿求解的配比和达标筛选

2026-12-28，R2，只读测算，回滚到 [v0.397.0](https://github.com/hxx344/trading-platform/releases/tag/v0.397.0)。沿用 `#/funding-arb` 的「多腿求解」页签。每个标的仍跨所等名义配平，每个参与所仍须同时有多腿和空腿并满足减震要求。没有新增行情请求、账户读取、下单、划转或数据库迁移。

- **候选怎么选**　成本齐全的方向优先保留。建池时先比较成本是否齐全、等权下所选费差与实时费差能否覆盖往返成本，再比较启发分。每个拓扑池交替精算大容量和常规组合，同组标的的换所变体稍后评估。高容量保留名额只给成本齐全的方向。相关性只在搜索用到时计算，两个方向复用同一结果，最终仍按组合共同桶重算协方差。45 ms 是软预算，包含准备时间，超时仍保留首批评估。单选腿数时，双所搜索只检查启用的腿数是否已达到保底数量。8 腿三所枢纽每换一个枢纽所就复核预算。页面标记「已限时截断」时，仅代表本轮评估到的候选，不能断言其余标的没有机会。
- **本金怎么分**　历史优先时，先将所有对的已结算费差对齐到共同截止时刻。任一对不可用时整组改用所有腿共同覆盖的 15 分钟采样，采样不足则整组回到实时。历史与成本齐全时，分别按同一组权重汇总历史、实时费差，取两者较低的净费差，结合所需保证金和最差减震选择权重。实时模式仍按实时费差分配。两种模式都保留所选口径的持有期净额。4 腿搜索逐个配比检查单腿最低名义额，6/8 腿调整权重时连同未调仓的腿一起检查。初始风险平价配比不够单腿下限时改从等权尝试，最终仍按全部所需保证金复算并逐腿校验。
- **保守净额**　单边名义 × 实时与历史组合毛费差年化的较低值 × 持有小时数 ÷ 8760，再扣一次往返成本。年化以小数代入，金额以美元计，按分显示。缺成本或缺同窗历史时 `yield.conservativeNetUsd` 为 `null`。Maker 沿用零摩擦模拟，不代表实际成交成本。费率外推不含未来基差变化或成交深度保证。
- **如何看榜**　「全部」保留观察组合。「净额为正」要求成本齐全且所选口径的持有期净额大于零。「仅达标」还要求保守净额为正、稳定度样本充足且评级中或高、未反转、ADL 估计不为高、未触发下文的 CrossEx 劣势标记。无可比基准时标明未覆盖，不据此认定优于 CrossEx。单腿 OI 不足时单独标全网 OI 或未知。综合、容量和利用率榜先遵守成本与 CrossEx 顺序，再按达标、保守净额为正且无高 ADL 与反转、其他净额为正、净额非正分层。收益、回本和稳定性专项排序保留指标顺序，缺成本始终排后。
- **统计和筛选**　`GET /api/funding-arb/multi-leg` 增加 `screen=all|positive|qualified`，默认 `all`，沿用浏览器偏好。可缓存时，同一快照、修订号和求解参数在 5 秒内复用同一轮候选，数据源提前过期则提前失效。`screen`、`sort`、`page`、`pageSize` 只决定当前页，每组候选只缓存最近一页。按腿数等条件求解完成后，先汇总候选总数、各腿数组数、正净额数和达标数，再应用 `screen` 并分页。摘要极值仅取达标组合，无达标时留空。公共令牌仍经原只读路径显式投影，新增的均为公开测算结果。

## 行情跨期失效（2026-12-28，R2）

复审时保留可选的 `fundingVenueAt`。源时领先本地且在允许的偏差内时，只在判断结算期次时采信它。重判快照、矩阵和缓存仍按未延长的普通时效。多腿求解仍使用原有快照和判龄函数，未更改收益或保证金规则。

快照、缓存和交易所矩阵在已知结算时刻剔除上一期费率。币安公开回退逐合约按上游时间判断，较新合约不会替同批旧合约续期。缺数时不进入当前求解，现货占位不参与结算判断。涉及 `src/funding-arb/{snapshot,types,venue-matrix}.ts`，不改费差公式、历史库与下单流程。回退版本为 v0.401.0。

## 多腿求解 CrossEx 资金利用率对标、抗剪枝与大容量低 ADL 五维优先排序（2026-12-26，R2，回滚版本 v0.390.5）

针对原生多腿组合中部分高波动脉冲妖币（如 `EDEN + INIT`、`INIT + JELLYJELLY + EDEN`）虽然毛费差极高，但单边有效杠杆远低于 CrossEx 同口径基准（如 `1.52× < 4.30×`）且存在高 ADL、低 FDV、高费率波动风险却排在榜首的问题，将多腿求解器升级为**同口径对比 CrossEx 资金利用率、劣势组合封顶后置、双通道高容量抗剪枝留边与五维综合评分优先排序**。

- **用户可见行为**：
  1. **CrossEx 同口径资金利用率对比与劣势后置**：列表「资金利用率」列新增与 CrossEx 同杠杆上限/保证金缓冲/安全距离参数下的单边有效杠杆直接对比（`vs CrossEx X.XX× (比值×)` / `低于 CrossEx X.XX×` / `CrossEx 未覆盖双腿`）；经 L210 防抖滞回判定单边有效杠杆低于 CrossEx 基准（`belowCrossEx = true`，要求覆盖率 `>= 50%` 且 `effSingleLev + 0.05 < crossExLev * 0.98`）时，显著标记「`低于CrossEx`」徽章，综合评分封顶 `54.9`，并在默认「综合评分（`scoreDesc`）」「大容量 / 低 ADL / 高 FDV（`capacityDesc`）」与「资金利用率（对比 CrossEx，`utilizationDesc`）」排序下严格排在非劣势组合之后（`costComplete = false` 磨损缺项组合仍封顶 `49.9` 排在最末）。
  2. **五维综合评分与大容量低 ADL 优先**：综合评分支柱升级为透明五维（权重合计 `1.0`）——**大容量与抗 ADL（`25%`）+ 资金利用率（`25%`）+ 低波与相关性（`22%`）+ 保证金净收益（`16%`）+ 低开平磨损（`12%`）**（列表紧凑摘要为 `容 · 用 · 稳 · 益 · 磨`，展开详情展示 5 卡片拆解）；排序下拉新增 `capacityDesc`（`大容量 / 低 ADL / 高 FDV`）；列表与展开详情展示 `低ADL / 中ADL / 高ADL` 徽章、短板 FDV / 短板 OI / 抗 ADL 分、费差标准差 `费差σ` 及逐对 FDV / 腿 OI / 单对 `σ` / CrossEx 基准。
- **求解与跨模块零网络快照口径**：
  1. **抗剪枝双通道留边与对数阻尼效用**：上游有向边效用对高毛费差采用 `log1p` 对数阻尼，纳入单标的 1 日波动率与 `safetySigma` 对实际有效杠杆的压缩，叠加标的容量先验、低利用率折价与单边极端费率（`|ann| > 60%`）拥挤惩罚；场所对边池（`byVenuePair`）、单所出边池（`outgoingByVenue`）、拓扑候选束（`selectBeamEdges`）、二跳环路池（`pathsByEnds`）及全部 4/6/8 腿拓扑候选池（`pushBoundedProposal`）全链路设立独立高容量保底配额（+ 锚定保底槽位），防止多所环境下 10+ 个脉冲妖币交叉组合在未填锚定标的时把 `BTC`、`ETH`、`SOL` 等稳健高容量组合挤出拓扑池。
  2. **CrossEx 基准与抗 ADL / 估值 / 短板流动性诚实降级**：对齐 `src/crossex/pair-pricing.ts` 全仓互抵与逐仓（`supportCross = false`）保证金口径及 `0.075%`（`0.00075`）预留率；无固定供应上限币种（如 `ETH`）在 `fdvUsd` 为空时自动回退采用真实流通市值 `marketCapUsd`，外部估值缺失或任一腿缺失单腿 OI / 成交额时（如仅单侧场所在批量快照中有 OI）严格将 `minFdvUsd`、`pair.minLegOiUsd`、`quality.bottleneckOiUsd` 置 `null`（绝不把已知长板腿冒充短板），真实低 FDV（`< $500M`）强制归入 `small` 层级；抗 ADL 分（`0~100`）综合惩罚单腿极端费率拥挤度、高日波动、建议名义占 OI 比与宽盘口点差。
  3. **纯内存零网络聚合与 L208 缓存失效**：`buildMultiLegView` 纯同步读取 `perpetual.peekFundamentals`（CoinGecko 内存估值）、`tokenRegime.peekMarketMetrics`（全网及单所 OI / 24h 成交额）与 `crossex.peekCatalog`（内存合约目录，未就绪或超龄回退静态保守规则；仅由后台 `sampleOnce` 在开启外部回退时以 `>= 10min` 间隔非阻塞预热）。`GET /api/funding-arb/multi-leg`（含已登录会话与 `public` 只读令牌）严格保持 **0 外部网络请求**，并将基本面/流动性/CrossEx/TokenRegime 内存修订号与真实源过期时刻纳入缓存键与 `validUntil`。
- **影响文件与回滚版本**：
  - 跨模块只读快照：`src/vendor/perpetual-fundamentals.{mjs,d.mts}`、`src/service/remote-monitor.ts`、`src/monitor/perpetual.ts`、`src/crossex/service.ts`、`src/token-regime/feed.ts`、`src/service/token-regime.ts`、`src/service/domain-assembly.ts`；
  - 多腿求解与只读令牌：`src/funding-arb/{multi-leg-types,multi-leg-solver,feed}.ts`、`src/read-token.ts`；
  - 前端与测试：`web/src/funding-arb/{funding-arb-multi-leg-form.ts,FundingArbMultiLeg.tsx,funding-arb.css}`、`test/funding-arb-multi-leg-{solver,http}.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs`、`web/browser/funding-arb-multi-leg.test.mjs`。
  - **回滚版本**：**`v0.390.5`**（`99925bc4`），零 SQLite schema 变更与配置迁移。

## 原生跨所 4/6/8 腿资金费率套利求解器（2026-12-26，R2，回滚版本 v0.389.1）

针对部分高息或权益类标的在 CrossEx 杠杆受限的场景，在 `#/funding-arb` 内新增纯只读 **「多腿求解」** 工作区与 `GET /api/funding-arb/multi-leg` 接口，跨全市场原生永续场所求解 **4 腿、6 腿或 8 腿**（2~4 个同命名空间对冲标的对、跨 2~4 家原生永续场所）组合，通过**在每一个参与交易所内部同时持有多空相关标的**抑制单所保证金波动、提升原生跨所资金利用率，并按 **资金利用率、收益、开平仓价差手续费磨损、稳定性** 四大支柱综合评分排序。

- **用户可见行为**：
  1. `#/funding-arb` 顶部工作区页签栏新增 **「多腿求解」** 页签（不增加左侧栏 30 项顶层菜单），仅在该页签激活且页面可见时轮询 `GET /api/funding-arb/multi-leg`，切走即停，离线或读取失败保留上次有效快照并标明陈旧；展开任意组合「保证金与拆解」详情期间自动暂停 8 秒后台轮询并锁定当前快照（快照龄与超时陈旧告警照常推进，主动点击「刷新求解」「重新求解」或调整筛选参数时原地刷新仍存在的展开项，收起全部详情后立即恢复自动轮询）。
  2. 支持按腿数（`all | 4 | 6 | 8`）、拓扑（全部 / 双所对冲篮子 / 3~4 所环路与平衡图）、资产类别（`all | crypto | equity`，严禁 `crypto:*` 与 `equity:*` 跨命名空间混配）、可选**锚定标的（`anchorSymbol`）**（指定锚定标的时有向场所边池与拓扑候选束保底保留锚定标的边，防止低费差相关性护盾锚定腿被其他高息标的抖动挤出）、目标本金/单边名义、最大杠杆上限、安全距离 `safetySigma`（默认 $3\sigma$）、最低单所波动减震率 `minVolReduction`（默认 `20%`）、持有期 `holdingHours`、执行方式（`taker | maker`）、费差口径（`hist | current`）与排序维度筛选求解。
  3. 顶部 4 格 KPI 展示可行多腿组合数（4/6/8 腿分布）、最高保证金净年化 ROE、最优单所波动减震率与有效杠杆、最快回本天数；排行榜每行展示拓扑徽章、各参与所多空权重、0~100 综合分与四维子分；展开行展示 **(a) 单所保证金压力与配资建议表**（逐所多空腿、建议配资额与占比、未对冲 1d 波动 → 对冲后 1d 波动及减震率、维持保证金 MM、安全距离 $\sigma$ 倍数、$3\sigma$ 压力回撤占比）与 **(b) 逐标的跨所对拆解表**（角色标签 `双向收息` vs `保证金护盾`、单对费差/基差/磨损及支持场所的一键跳转 `#/native-spread/...` 入口）。
- **4/6/8 腿单所保证金对冲求解口径与公式**：
  1. **拓扑与全局零净敞口硬约束**：
     - 每个标的跨所多头名义与空头名义严格相等（全局净敞口 = 0）；排除合成现货腿（`hl-spot` / `hl-staked`）、休市腿（`marketStatus !== 'open'`）与未对齐倍率腿（`scaled === true`）。
     - **每个参与交易所内部**必须同时包含至少 1 条多腿与 1 条空腿（杜绝单所单边裸奔），且对冲后单所波动严格小于未对冲单腿波动和（$\sigma_e < \sigma_{e,\text{raw}}$）。
  2. **对齐收益协方差与单所保证金减震**：
     - 从 `store.ts` 内存 7 天 15 分钟单腿紧凑索引（14 字节 `books` 缓冲，零拷贝只读 `legSeries`，仅采纳 `bookOffset !== 0` 的开市有效盘口，过滤 L208 过期报价、休市冻结平线及跨所中价比超出 `[0.5, 2.0]` 的异常样本）提取全部涉及标的共同有效时间点的对数收益，计算半正定日化协方差矩阵 $\Sigma$ 与相关矩阵。
     - 对参与场所 $e$ 的带符号敞口向量 $x_e$，对冲后单所 1 日波动金额 $\sigma_e = \sqrt{x_e^\top \Sigma x_e}$，未对冲单腿波动和 $\sigma_{e,\text{raw}} = \sum_{l \in e} |x_{e,l}| \sigma_l$，单所减震率 $\text{volReduction}_e = 1 - \sigma_e / \sigma_{e,\text{raw}}$，要求最差单所减震率 $\min_e \text{volReduction}_e \ge \text{minVolReduction}$。
     - 单所所需保证金：$\text{Req}_e = \max(\text{MM}_e + \text{safetySigma} \cdot \sigma_e,\; \text{IM}_e \cdot (1 + \text{bufferPct}))$，其中 $\text{IM}_e = \sum_{l \in e} |x_{e,l}| / \min(L_{\text{userCap}}, L_{\max}(e,l))$；总所需保证金 $\text{Req}_{\text{total}} = \sum_e \text{Req}_e$，据此对比未对冲双腿基线保证金输出保证金节约率 `marginSavedPct` 与有效杠杆。
  3. **四维评分支柱（0~100）**：
     - **资金利用率（`utilization`）**：有效杠杆、保证金节约率、最差单所减震率与各所安全距离；
     - **收益（`yield`）**：保证金净年化 ROE（持有期预期毛资金费扣除开平往返磨损后年化 $\div \sum_e \text{Req}_e$）、毛费差年化与持有期 `holdingHours` 预期净收益 `expectedNetUsd`（兼容双向收息与高息主腿 + 低成本相关性护盾腿；历史口径下当全组合所有对在共同截止时刻均具备已结算累计年化时统一采用 `settled`，否则统一回落本地 15m 采样均值 `sampled`，严守 L230 全腿同源原则）；
     - **开平磨损（`wear`）**：全部 4/6/8 腿加权开平点差/基差 + Taker/Maker 手续费（`totalWearBps`、`totalWearUsd`、`paybackDays`）；任一腿缺失新鲜盘口点差或公开 Taker 费率时严格置 `costComplete = false` 并附 `missingCostNote`，严禁在排序中静默当作 `0` 排到最前；
     - **稳定性（`stability`）**：统一同源由全组合全部腿共同覆盖的 15m 本地采样（`sampled`）时间桶合成加权净资金费序列（不将 `settled` 累计均值与 `sampled` 波动/翻号跨源混算，采样不足或存在超限缺口时不伪造评级），输出均值、标准差、均值标准差比、同向占比 `sameDirPct`、翻号 `flips`、双向死区反转 `directionFlipped`、评级 `grade` 与来源（`sampled` / `null`），并附所内对冲最低相关系数与共同收益样本数。
- **影响面与改动文件**：
  - 求解内核：`src/funding-arb/{multi-leg-types,multi-leg-returns,multi-leg-solver}.ts`；
  - 存储、服务与 HTTP 接线：`src/funding-arb/{store,feed,http,module}.ts`、`src/service/funding-arb.ts`、`scripts/dev-funding-arb.ts`、`src/read-token.ts`（`GET /api/funding-arb/multi-leg` 纳入 `public` 只读令牌白名单与显式字段白名单投影，`touch: false`、零外网请求、零私有自选或持仓泄露）；
  - 前端工作区：`web/src/funding-arb/{funding-arb-multi-leg-form.ts,FundingArbMultiLeg.tsx,FundingArbPage.tsx,funding-arb.css}`；
  - 测试与登记：`test/funding-arb-multi-leg-solver.test.ts`、`test/funding-arb-multi-leg-http.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs`、`web/browser/funding-arb-multi-leg.test.mjs`、`scripts/test.ts`。
- **失败降级、性能边界与回滚版本**：
  - 严格执行 L208 真实源时间判龄；行情为空、单腿历史恢复中（`503 history_warming`）、有效共同收益样本不足、休市或无满足减震门槛的组合时，安全降级返回空列表与诊断原因，不伪造零波动或零成本推荐。
  - 候选剪枝 / Beam Search 限制单次全市场搜索上界（不阻塞 Node 事件循环），`feed.ts` 按快照对象、存储/历史修订号、规范化查询键与最早过期时刻缓存只读求解结果；**零新增外部交易所请求、零额外 SQLite 写操作**。
  - **回滚版本**：**`v0.389.1`**（`c96d10c9`）。零 SQLite schema 变更与配置迁移，直接切回 `v0.389.1` 即可无损恢复。
- **范围外事项**：
  - 本功能仅提供纯只读多腿组合求解、单所保证金压力模拟与 `#/native-spread/...` 跳转辅助，**不自动发单、不自动划转资金、不自动修改交易所账户杠杆或保证金模式**，不接触任何私有交易凭据；服务器生产部署由用户自行更新。

## 详情矩阵保留暂停场所（2026-12-26，R2，回滚 v0.386.1）

单币详情保留曾有报价的场所。费率断流、过期或盘口不可用时，矩阵在原位显示灰行、合约和原因，暂停选腿和实时组合测算。收到有效行情后重新参与排序。失效时不自动替换用户指定的腿，历史数据仍可查看。

范围为 `src/funding-arb/` 的快照、详情和返回类型，以及 `web/src/funding-arb/` 的矩阵与选腿。失效行只有展示用途，不回填行情、历史、告警或草稿。行情读取失败时暂停操作，不延长源时间。无数据库与下单流程变更，可直接回退。

- `venue-matrix.ts` 在服务内按标的、场所保留合约标识、源时间和行序，最多 4096 个标的。刷新网页仍能显示，服务重启后随行情重新积累。明确下架或换约时撤下旧标识。只读接口与登录页共用公开信息。
- `legs` 继续省略无效资金费，`pausedVenues` 只返回原场所、合约、计价、位置和原因。费率仍有效但休市、缺盘口或缺所选档位时，`legs` 标记 `pauseReason`。详情选腿、互换、实时测算、换腿建议和分仓候选均只用可用腿。按原时效复核，已结算数据独立核对。网页离线、读取失败和超过有效期时不使用上次报价。

## 双边正费率、Var 0% RWA 专筛、91/9 期现合成腿与双 DEX 50/50 抗 ADL 分仓（2026-12-25，R3，回滚版本 v0.385.0）

针对跨所资金费监控在「双头同收高确定性机会筛选」、「Variational RWA 零费率单边收息测算」、「外部 RWA 休市冻结假价差过滤」、「HyperCore 原生现货/质押期现腿覆盖」及「大额空单抗 ADL 分仓规划」五方面的升级，实际落地做法与边界如下：

- **用户可见行为与实际落地做法**：
  1. **策略 2A — `dualPositive` 双边同收、`varZeroRwa` 专筛与外部 RWA 休市冻结过滤**：
     - `src/funding-arb/strategies.ts` 与前端筛选栏落地 `strategy=dualPositive` 识别与高亮：筛选空腿正费率（`ann_short > 0`）且多腿负费率（`ann_long < 0`，排除合成现货腿）的两头同时收息组合，输出 `DualPositiveBreakdown` 并按扣除往返摩擦后的净收益排序。
     - `strategy=varZeroRwa`：针对 Variational RWA `0.0%` 费率（`|ann_long| <= 0.01%`）配对 `hl-xyz` / `entropy` / `lighter` 正费率空腿（`>= +5%` APR），输出 `VarZeroRwaBreakdown`（`lossRefundSubsidyApr: 0`、`lossRefundSubsidyUsd: 0`），严格按纯资金费净收益减 RFQ 与双边摩擦测算，**绝不计入已归零的 Variational `loss_refund` 补贴**。
     - 外部 RWA 休市冻结过滤：`src/vendor/perpetual-additional-exchanges.mjs`（`isExternalMarketOpen`、`parseOstiumLatestPrices`）与 `src/funding-arb/snapshot.ts`（`isExternalQuoteClosedOrFrozen`）双重拦截 `is_market_open === false` / `marketOpen === false` / `frozen === true` / `closed`（Ostium 缺省开关默认拒绝），严防休市冻结价与 24/7 `xyz` 盘拼出 `1,000+ bps` 虚假基差污染榜单与飞书告警。
  2. **策略 5A — `91/9 (10x)` 高效期现合成腿（`hl-spot` / `hl-staked`）与双 DEX 50/50 抗 ADL 分仓推荐**：
     - 新增 `src/funding-arb/hl-spot.ts`：对已核实 1:1 现货白名单标的（`HYPE`、`UBTC->BTC`、`UETH->ETH`、`USOL->SOL`、`PURR`）有界拉取 HyperCore `spotMetaAndAssetCtxs` + `l2Book`，生成 `hl-spot`（`0%` 费率）与 `hl-staked`（`HYPE` 默认 `+2.25%` 质押收益，支持 `stakedHypeAprPct` 覆盖）合成多头腿（全链路强制仅允许作 `longVenue`，`FUNDING_ARB_CORE_VENUES` 保持 12 所回补统计不变）。
     - `computeSpotPerpCapitalRequired` 采用 `capitalRequired = notional * (1 + 1 / perpLeverage + spotUsdcBufferPct / 100)`（默认 `10x` = `90.91%` `91/9` 配比 + `12%` `Spot USDC` 热备盾；预算规划 `portfolio-allocation.ts` 同步采用 BigInt $S^3/S^3$ 精确缩放并在 `estimates=true` 下支持期现合成多腿），前后端共享 `validateFundingArbStrategyForm` 校验，测算真实净资本年化。
     - `buildDualDexAdlSplitPlan` / `detailView.adlSplitPlan` / `allocateFunding().adlSplits`：当单标的名义 `>= adlSplitMinUsd`（默认 `$50,000`）且 Hyperliquid（`hyperliquid` / `hl-xyz`）与 `lighter` 盘口、成交量、OI 及深度均达标时，输出 **HL + Lighter 50/50 双所空单分仓抗 ADL 方案** 与加权净年化。
- **影响面与实际改动文件**：
  - 后端：`src/funding-arb/{strategies,hl-spot,types,economics,snapshot,feed,http,portfolio-allocation,backfill,depth,liquidity}.ts`、`src/vendor/perpetual-additional-exchanges.mjs`、`src/read-token.ts`（只读查询白名单补充策略参数）。
  - 前端：`web/src/funding-arb/{funding-arb-form.ts,FundingArbPage.tsx,FundingArbReturns.tsx,FundingArbPortfolio.tsx,funding-arb.css}`。
  - 测试与登记：`test/funding-arb-strategies.test.ts`、`scripts/test.ts`。
  - 边界：本模块保持只读监控、模拟测算与分配规划，不直接触发交易写操作，执行器仍是唯一写者。
- **失败路径与有界恢复（L049/L089/L093/L208/L228/L230/L231/L232）及回滚版本**：
  - HL Spot 盘口或外部 RWA 行情缺失、超时、过期（L208，不用轮询间隔代替来源时效 L049）或处于休市冻结态时，fail-closed 剥离盘口成本或撤下该腿，绝不把缺失摩擦静默算作 `0` 或输出虚假正净额。
  - 页面筛选切换与参数更新使在途旧读取失效（L089）；同币换腿与 50/50 分仓比较严守同源数据口径（L230）；告警触发与恢复继续遵守确认窗口、新快照证据与迟滞保护（L228、L231），历史分页与归档缺口如实标记不伪造完整覆盖（L093、L232）。
  - **回滚版本**：**`v0.385.0`**（`19a45cbc`）。无破坏性 SQLite 表迁移，切回 `v0.385.0` 即可无损恢复原 12 所永续监控视图。
- **范围外事项**：
  - 不接触真实账户私钥与未授权实盘接口（测试全部使用本地确定性替身）；
  - 不在监控模块内自动下单或自动执行跨链桥资金划转；
  - 服务器生产部署由用户自行更新。

## 资金费汇总卡混合事件去重（#234，2026-12-25，R2）

- 资金费状态确认失败后，即使重启时新增候选、排序变化或事件在单卡和汇总卡之间移动，汇总卡也只列出尚未交接的事件。最近告警中的最高标的、腿和组数随实际汇总内容更新。沿用原有机会期次、每轮卡片上限和通知库的去重保留期。
- 配置行情机器人后，若独立通知库打不开，保持武装，等待原队列恢复后重新评估，避免改投主队列绕开去重。告警视图保留机器人名称并返回 `robotAvailable=false`，测试卡片接口返回 `503 outbox_unavailable`，不直接发送。未配置行情机器人时仍可使用主机器人。
- 涉及 `src/funding-arb/{alerts,feed}.ts`、监控机器人接线、`src/service/feishu.ts` 和 `FundingArbAlertsPanel.tsx`。告警面板沿用原样式区分未配置和队列不可用。通知库在同一事务筛选事件、按未见事件重新生成正文与卡片、写出站队列和去重记录。入队失败整批回滚，下一轮重新评估。无机器人、显式静默和规则冷却策略不变。
- 不改库结构、交易执行或收益口径。回退 **v0.381.0** 保留原库，旧版遇到混合重试仍可能重复列出旧事件。

## 资金费历史无损压缩与旧录制清理（R3，2026-12-24）

- 停服维护时可显式转换两座资金费库。保留全历史结算、缺口和回补进度，套利样本仍按 15 分钟采集、保留 8 天、内存加载 7 天。压缩前后逐字段核对，包括合约代次、观测与盘口毫秒、空值及所有费率。倍率随数据变化。正常升级不删除数据或强制迁移。
- `src/core/` 提供数值块编码，`src/funding-arb/` 处理新旧样本、启动恢复、双腿复盘与增量封存，`src/monitor/` 处理结算归档和公开缓存，`src/service/` 提供独立维护命令。覆盖离线往返、原子失败、旧库兼容、坏块、重启续写、冲突和清理白名单测试。
- 仅以数据目录属主运行。维护前停写、备份并检查空间。单库独占、事务内验证，失败回滚该库，提交后收缩失败可重试。已转换的库由新版直接读取，损坏时拒绝使用错误历史。回退到 [v0.366.0](https://github.com/hxx344/trading-platform/releases/tag/v0.366.0) 前须用新版工具停服解包，保留转换后新增记录。清理已退役录制不可撤销，只能从另存备份恢复。
- 独立删除选项仅涉及 `aster-wick-recording.sqlite` 和 `cex-wick-recording.sqlite`，核验库类型及占用后处理。不改接针交易账本、DEX 状态、执行、账户、权限、采样、部署或容量告警。无线上写入或自动部署。

### 操作与回退

先升级到含工具的版本。以下命令使用默认路径和服务账户，需使用与服务相同的 Node 24.15+。无参数预览只核对文件元数据，不打开 SQLite。先检查目录、库名和空间。

```sh
sudo -u trading-platform node /opt/trading-platform/current/src/service/sqlite-maintenance.ts /var/lib/trading-platform
```

执行写入前，按[灾备流程](backup.md)备份并验证能恢复，确认没有通过 `TP_BACKUP_EXCLUDE_DBS` 排除要保留的库。暂停交易并核清挂单与在途任务，在维护窗停止数据目录的读写服务和备份，避免更新或旧进程重新打开数据库。转换会重写文件，可能需要数分钟以上。每座库单独检查可用空间至少为原占用的三倍加 128 MiB。解包时应另按原始未压缩体积预留足够空间。

```sh
sudo -u trading-platform node /opt/trading-platform/current/src/service/sqlite-maintenance.ts /var/lib/trading-platform --delete-retired-recordings --pack
```

只清理旧录制时省略 `--pack`。只转换资金费和重压公开缓存时省略 `--delete-retired-recordings`。仅当已确认不再需要两份接针录制时才带删除参数。工具检查库名、版本、表、属主、链接与独占锁，不单独删除 WAL。两个录制库、两座资金费库、`perpetual-cache.sqlite` 逐个处理。缺库跳过，遇错停止，**此前已成功的删除与提交仍然有效**。记录每库输出，按报错处理后可用相同命令重试。已压缩的库不会重复嵌套压缩。完成后恢复原服务和定时器，核对运行指标分库统计、回补进度和复盘数据。

回退前保持停服，先用新版工具执行下列命令。必须确认两库已成功解包才切回旧程序。旧版无法直接读取压缩表。退役录制需从维护前的独立备份恢复，不能用旧快照覆盖新交易数据。

```sh
sudo -u trading-platform node /opt/trading-platform/current/src/service/sqlite-maintenance.ts /var/lib/trading-platform --unpack
```

### 存储和校验

资金费结算按合约划分 32 天块，原表的断点、缺口和主机退避继续与数据共用一个事务。套利采样按标的、场所封存，每块最多 96 行、跨度小于 24 小时。新样本先独立落库，每 2 秒检查一次，以最新桶为准，最旧单行满一天后每次合并最多 8 组。每小时裁剪时校验并推进保留起点，8 天窗口之外的前缀从查询和解包中排除，块尾也到期时整块回收。异步加载压缩块期间最早样本时间暂为未知。双腿复盘按合约代次、同一观测时间和原盘口条件读取。

压缩先按列尝试可逆定点或时间差，不能逐值还原的列保留双精度，按字节分组后使用 Zstandard。与 SQLite REAL 一样，零不区分正负。CRC 绑定块键与内容，裁剪时间单独校验。未知版本、外键、视图及非预期触发器会中止转换。解包时已是普通格式的库只校验，不重复收缩。公开缓存对解码后的原始字节重新 gzip，仅保存更小且可原样解出的结果。

离线试验运行 `node scripts/measure-sqlite-size.ts`，两座库各 500 腿 × 768 条。分开报告变化和重复序列，比较收缩后的整库字节数。生产结果还取决于数值分布、未封存样本、其余表、空闲页及 WAL。

## 读数判龄、自选换代、幂等交接与单腿流动性修复（R2，2026-12-18）

- **读取时按真实来源期限重新判龄（#232）**
  - 5 秒视图快照缓存与 `detailView` 等待 `history.detail` / `depth.inspect` 完成后（按 `settledTs`），均按各字段真实源时间戳重新判龄（非 Var 资金费 300s、非 Var 盘口/点差 60s、Var 快照 90s、Var 报价 600s、未来超前上限 +5s），保留原 `capturedAt`、绝不用读取时刻续鲜、也不为 GET 发额外外部请求。
  - 资金费过期或超前时从计算快照中撤下对应腿。自选标 `stale` 并清空 `opportunity` 和 `betterLeg`，详情撤下 `selectedPair`，矩阵保留灰行。直接测算路径撤下 `economics` 实时收益与 `current` 回本。仅盘口过期时剥离盘口买卖价、点差、基础成本、回本、收益与基差，详情暂停该腿，同时保留已结算与本地历史统计。同价新时间在下一内存刷新或采样后恢复。
- **自选编辑组合换代与阈值重置（#233）**
  - `watchlist_pairs` 新增可空 `alert_epoch`，`alert_state` 新增可空 `scope` 与 `episode`；所有自选告警规则绑定不可变组合作用域 `[assetKey, longVenue, shortVenue, longIdentity, shortIdentity, alertEpoch]`。
  - `saveWatchlist` 与 `deleteWatchlist` 在单 SQLite 事务内原子提交：更换标的、多空场所或合约身份时递增 `alert_epoch` 并清空该自选全部 5 类告警状态（确认、冷却、解除武装与更优目标均从新组合重新起算，切回旧组合不继承中间或旧代状态）；同组合仅改单条阈值时仅重置对应规则并推进 `episode`；仅改备注或告警开关时保留原去重与确认进度；保存被拒（400/404/409/503）不改动原记录与状态。
- **跨库告警幂等交接（#234）**
  - 每条触发告警按持久代次与单调 `episode` 生成确定性 `eventKeys`（合并摘要卡附全部溢出规则键），经 `monitorRobot.queue` 传入 `feishu.ts` `enqueue({ onceKeys })`；`outbox` 写入与 `once` 记录在同一事务提交，入队失败整事务回滚不占键，条件持续下轮可补交接；入队后若 `funding-arb.sqlite` 原子提交 `alert_state` + `alert_history` 失败或进程崩溃，重启重放同一事件键由 `once` 去重（不重复入队）并修复状态。
  - 无机器人（`alertNotify` 未配置）记 `no_robot` 并解除武装；分类开关关闭或策略抑制时 `enqueue` 返回 `accepted: true, suppressed: true` 并登记 `once`、解除武装，均避免无限重试且重开开关不重放旧期次。
- **Var 双所组合单非 Var 对手腿流动性（#238）**
  - `perpetual-market-metrics-service` 新增受约束的单腿批量接口 `{ legs: [{ base, key }] }`（与 `{ pairs }` 互斥，上限 30 腿，沿用整批校验、合约身份/可比性/退市检查及共享 500 腿缓存与限速）。
  - `src/funding-arb/liquidity.ts` 对无法同 `monitorBase` 配对的有效非 Var 腿（如仅 Variational + 单一非 Var 场所的双所组合）按每批至多 6 腿走 `{ legs }` 登记读取，继续遵守 80 腿上限、10 秒节流、615 秒观测判龄（含 +5s 未来超前守卫）与中止语义，并在列表、自选与详情中一致生效。
- **影响面与回滚**
  - 涉及 `src/funding-arb/{types,snapshot,economics,store,alerts,feed,liquidity,tracking,settled}.ts`、`src/service/{feishu,alerts-assembly,domain-assembly,funding-arb}.ts`、`src/vendor/perpetual-market-metrics*`、`web/src/funding-arb/{FundingArbReturns,FundingArbPage,FundingArbAlertsPanel}.tsx` 及对应回归测试。
  - SQLite 仅增可空列（`watchlist_pairs.alert_epoch`、`alert_state.scope`、`alert_state.episode`），`notify-monitor.sqlite` 复用既有 `once` 表无结构变更；精确回滚版本 `v0.326.1`，回滚无需迁移数据。
- **审计 P1 补强（R2，2026-12-19，回滚 `v0.326.1`）**
  - `settled.ts` `trend()` 近 6 小时已结算年化改用 `integrateLegBuckets` 对两腿共同截止 `tEnd` 的 `[tEnd - 6h, tEnd]` 区间做分段积分（任一腿 6 小时内无结算或存在缺口/超长段时返回 `null`），消除 4h/8h 周期与混周期配对的 6h 失真。
  - `FundingArbAlertsPanel.tsx` 改用独立 `syncedBase` 判定真脏态（未编辑时随远端新修订同步）；「刷新记录」仅刷新历史与服务端缓存不清空未保存草稿；拉取、保存与测试卡片补齐同步 ref 锁、单调请求代次与保存期输入禁用防覆盖。
  - `FundingArbPage.tsx` 筛选输入增加 250ms 防抖并在查询切换期保留上次页面壳体（不销毁输入焦点、告警/自选草稿与 `BackfillPanel` 内存 `RequestIds`），详情组件补 `key={assetKey}` 避免切币串腿与串提示。

## 读数时效、告警可靠性与流动性（R2，2026-12-17）

- **行为**
  - 机会榜和详情不再沿用最长 60 秒前的后台快照。页面读取时，快照超过 5 秒就从内存行情重取，落盘和全市场机会告警仍 60 秒一轮。
  - 全市场配对每次读取都重算（实测中位数约 16 毫秒），不做缓存。已结算状态随合约历史服务是否在线、归档内容实时变化，缓存会在同一快照内给出过时的状态；页面 6 秒一轮的轮询又总会碰上 5 秒换新的快照，缓存基本命中不了。
  - 后台采样间隔不再让页面显示「旧快照」。快照里的盘口和费率各自按原有时效规则判断，过期的腿照常剔除。回补进度的「旧快照」状态（快照超过 90 秒或时间超前 5 秒以上）在页面读取路径上只剩服务器时钟回拨时可能出现，该分支由直接调用回补统计的用例覆盖。
  - 深度结果只是超时（10 秒）时，该行退回「待核实」，不再降为最低档。每次读取最多复核当页 4 组：前两行，加上排在前面的待核行。
  - 全市场机会告警在原条件外，还要求默认情景（单腿 1000 U、持有 72 小时）的持有期扣费净收益为正，双腿合约身份已核实且同计价币。告警不核验深度，深度只在页面上复核。缺少下一结算时刻或费率尚未进入本期的腿测不出净收益，与页面「预计净额」显示为空的组合一致，不推送。
  - 自选告警改为每 5 秒评估一次，全市场机会仍 60 秒一轮。费差收窄和方向反转须持续至少 3 分钟、至少两次观测才触发，手动刷新不再算作确认轮次。开平仓基差维持单次触发。
    - 两次观测相隔超过 90 秒（停采、缺数）就从头计时。同一快照被复用或乱序到达的旧观测不算新观测，也不清零。数值回到阈值与重武装线之间时，武装中的计时清零。
    - 每次评估都要现取全市场快照。按线上规模（约 5,200 条行情）实测，一次现取快照加配对与分页中位数约 98 毫秒、最大约 151 毫秒；5 秒内复用同一快照时只重算配对，约 16 毫秒。只有开着告警的自选存在时才每 5 秒评估，约占单核 2%。
    - 旧版本写下的只有 `flipCount`、没有起点的计数不沿用，升级后从头确认。
  - 告警没能进入飞书发送队列时，不解除武装、不进入冷却，下一轮评估重发，同一规则每 10 分钟最多记一次失败。收窄和反转在失败时仍推进确认进度，重试不会因断档从头确认。未配置机器人时仍只记入页面历史。
  - 当页前 15 组、自选对和详情对通过合约价差已有的指标服务读取两腿 24h 成交量和持仓量，在榜单、自选卡和详情矩阵中展示。目标金额超过较小一腿 24h 成交量的 1% 时提示。
  - 指标服务按合约逐个请求公开接口，并与合约价差页共用最多 500 个合约的缓存，所以不做全市场成交量筛选，也不据此改变排序或告警条件。
    - 每次最多登记 80 条腿，至少间隔 10 秒，同一时间只有一个读取。按 6 对一组请求，单组被拒不影响其他组。
    - 只展示以 USDT、USDC 或 USD 计价的读数，按每项读数自己的观测时间判断是否过期（615 秒），合约换代后不沿用。Variational 仍用目录自带的数字。
    - 读数来自后台缓存，新登记的合约要到下一次页面轮询才显示，最长约 20 秒。
  - 页面在本机浏览器记住测算参数、筛选、搜索词和排序，页码不记。删除自选时一并删除其告警状态。顶部「本页最高净额」只在非「仅观察」的组合中选取，没有时显示「本页暂无已核实组合」。
- **影响面**　涉及 `src/funding-arb/{feed,economics,types,alerts,depth,store,settled}.ts`、新增 `src/funding-arb/liquidity.ts`、`web/src/FundingArb{Page,AlertsPanel}.tsx`、`web/src/funding-arb-form.ts` 和相应测试。已结算历史改按合约身份（而非快照中的对象）匹配，页面现取的快照也能命中。离线替身 `scripts/dev-funding-arb.ts` 补了指标读数，`.claude/launch.json` 增加 `funding-arb-preview`。只读公开行情与已有指标服务，不新增交易所接口或数据库表，不改交易、规则、持仓或复盘口径。
- **失败与回滚**
  - 行情进程断连或指标服务停止时，相应字段留空，告警按原有的缺数规则既不触发也不重武装。
  - 告警状态里新增的确认起点存放在原 `meta` JSON 中，旧版本只读其中的 `flipCount`。
  - 回滚到 `v0.300.0` 无需迁移数据。旧版收窄不做确认，回滚后第一轮仍低于阈值即触发。反转的计数写在 `flipCount` 里，已有一次以上倒挂观测的，回滚后下一轮仍 ≤ -2% 即触发。

## 平仓基差与收益拆分（R2，2026-12-17）

- **行为**　机会榜并列比较基差不变、回归零和回到历史均值。详情按单腿金额、持有期、杠杆和缓冲展示各自资金回报。资金费沿用双腿结算测算，价差毛收益约为单腿金额 ×（开仓中价基差 − 假设平仓中价基差）/ 10,000，基差按（空腿中价 − 多腿中价）/ 双腿平均中价 × 10,000 计 bp。合计净收益为资金费加价差毛收益减一次模拟往返成本。盘口可成交开平价差仍单列。
- **影响面**　复用后台每 15 分钟一次的单腿盘口记录，扩充内存索引。只对分页结果与详情计算，不增加外部请求、数据库结构、写者或配置。页面沿用 React 表格和移动卡片，三种假设共享窗口与参数，无需保存情景选择。榜单排序、筛选、回本、跨期指标与业务判断沿用原基准。
- **失败与回退**　仅采纳当前合约连续代次、同次观测且时间对齐的可比盘口。缺少有效样本、过期、换约或币种及乘数不可比时注明原因，不用资金费代替价差。回滚到 v0.297.0 即可，无需迁移数据。
- **文件与边界**　涉及 `src/funding-arb/{store,feed,types,basis}.ts`、`web/src/FundingArb{Returns,Page}.tsx`、`web/src/funding-arb.css` 及对应测试、文档。只做模拟，不改变预算、规则草稿、交易、告警、持仓与复盘，不回填过去未记录的盘口。

每次取所选档位的未舍入买卖价，盘口合规且两腿同计价才模拟基差变化。基差不变的价差收益固定为零，沿用 `economics.netUsd`。另两种情景把价差收益加到该净额，资金回报分母均为单腿金额 × 2 ÷ 杠杆 × (1 + 缓冲比例)。Taker 的基础成本含双腿点差和手续费，模拟往返成本再加额外滑点及已核实的往返深度滑点。Maker 为零摩擦参考。深度不足、过期或待核标明状态，缺费用不算合计。异币种无换汇证据或未对齐倍率时不算价差变化，同一非 USDT 计价按等值模拟。

`rows[].basis` 与 `selectedPair.basis` 返回开仓中价基差、三种平仓假设的收益以及历史窗口、数量、最近观测和不可用原因。按实际观测时间取闭区间内的 15 分钟桶，各桶等权。双腿须同桶同次观测、未休市、未倒挂，来源相对观测在 −60 至 +5 秒内、相差不超过 5 秒且均已到达，各自时间须前进。仅用当前连续落盘的 `legIdentity`，含计价币、倍率标记、合约身份和上市时间。每桶仅留首条，同桶内切回完全相同身份的短暂切换不生成新代次。Var 只存 1k 档。24h / 3d / 7d 分别至少 16 / 48 / 96 组且跨度达 4 / 12 / 24 小时，最新有效观测不超过 30 分钟。这是有效盘口的样本均值，不保证窗口完整覆盖。

有盘口的单腿索引每桶另存中价和两个时间偏移，共 14 字节。按请求滚动求交，避免跨窗口沿用旧均值。只处理当页至多 200 对和详情选中对，无逐对 SQL 或外部请求。

## 2026-12-17 收益、复盘、持仓和自动规则（R3）

- **行为**　机会榜按目标单腿金额和持有期估算扣费收益，对入围组合按需核验深度。区分双腿结算时刻、历史覆盖、观察与可测算组合。以当时能看到的行情留档，追踪掉榜和缺数样本。详情对齐费差、开平基差和模拟净收益。持仓核算区分实际收付和估算，比较续持、平仓与换腿。按账户预算分配资金，自动开平仓沿用原生跨所规则，必须先预览并明确启动。
- **影响面与文件**　涉及 `src/funding-arb/` 的行情、指标、独立 SQLite 记录、告警和会话接口，`src/vendor/variational-stats.ts`、`src/var-screener/` 的公开时间，`web/src/FundingArb*`、表单、图表和样式，以及原生跨所规则、资金费组合、资产账本的关联入口和对应测试。执行器仍是唯一写者，监控采集不得触发交易，私有持仓不得进入公共样本、飞书卡片或只读令牌。
- **失败与回滚**　关键数据缺失、错币、换约、过期、深度不足或结算存在缺口时，明确说明未核实，不把缺失收益算为零。新增存储与旧表兼容，历史不足等待新样本。回退至 `v0.291.0`（`c444328c`）前停止新增规则，核对在途请求和规则持仓，完成平仓或人工接管，停服备份数据目录后回退程序。旧版无法使用新规则条件，不让旧版本接管活跃新规则。
- **边界**　不改安装方式，不自动划款，不在升级时启用交易，不接管其他策略或无法证明归属的仓位。真实账户、实际成交滑点与长期收益另在运行后验证。本轮离线替身覆盖两端报价、历史缺口、重启、回撤、持仓归因、预算和自动规则失败路径，浏览器覆盖桌面和手机。

### 审查补充边界

资金费来源与盘口可能分属不同连接。为防止断线后沿用旧信号，`src/monitor/perpetual-feed.ts` 发布与已提交报价一致的在线费率源时间，`src/market/monitor-data.ts`、`src/vendor/perpetual-stream.d.mts` 与 `src/service/remote-monitor.ts` 在增量帧尾追加可选时间。滚动升级遇到旧帧缺证据时暂停费差触发，保留普通价差平仓。启动条件缺失按预览无效处理并落拒绝回执。同一请求不得在恢复后自动重放。回滚边界同上。另补核对账本缺所、复盘错时和缺深度，测试覆盖行情进程与本地两种连接。

## 1. 背景与定位

在持续追踪如 `CAP` 等小市值或高资金费率偏离标的时，全市场 12 家永续场所之间经常出现**持续多天且高年化**的跨所资金费率套利机会（例如 Binance 空腿年化 +70%–90%，对 Variational / Lighter / Bybit 多腿年化 -10%–+15%）。现有页面存在三块能力缺口：

- **行情监控 → 合约价差**：仅覆盖 11 家永续场所（不含 Variational），以价差和实时扫描为主，没有按任意两所组合统计 24h / 3d / 7d 资金费率稳定性、回本天数与自选对监控；
- **Var 标的筛选**：所有配对强制锚定 Variational 一腿，无法发现 Binance ↔ Lighter / Bybit ↔ Hyperliquid 等非 Var 稳定套利组合，也没有自选对管理与飞书告警；
- **资金费组合**：面向组合优化与自动再平衡，缺少以“单标的任意两所资费套利”为中心的筛选、历史曲线对比、实时开平仓基差估算、同币更优腿推荐与飞书异动告警。

本模块（模块键 `fundingArb`，前端路由 `#/funding-arb`）提供**覆盖全市场 12 所任意两腿组合**的跨所资金费套利监控与飞书 Card 2.0 告警能力。

## 2. 风险定级、范围与回滚

- 风险等级为 R3，涉及持仓显示、持久化和原生规则条件。回滚基线为 `v0.291.0`，按上节先核对规则归属和在途任务。
- 账户数据只进入已登录用户按需打开的持仓与分配页签。模拟与分配均不占用执行账户，只有在原生交易页明确确认后才会启动规则。
  - 不为每一个候选组合直连交易所。后台复用合约行情监控已有的按合约限速、持久化和增量回补，详情可按需核验；
  - 全部写接口及私有持仓/分配数据仅限已登录网页会话（`request.access === 'session'`，只读令牌返回 `403 read_only`）；只读公开行情与回补路由（`GET /api/funding-arb/state`、`/detail`、`/backfill`）已在 `src/read-token.ts` 以 `public` 范围开放脱敏投影（`touch: false` / `noFetch: true`、0 外网请求，非 `portfolio` 令牌隐藏自选）。

### 四个工作区的使用范围

**机会榜** 默认按保守净额分层，已核深度且正收益优先，其次为一档估算正收益、非正收益和仅观察组合。每币最优先比可用性，查看纯年化排名可用全部组合。列表和详情共用 `notional`（单腿 1–1000 万 U，默认 1000）、`holdingHours`（整数 1–168，默认 72）、`leverage`（1–20，默认 1）、`bufferPct`（0–100，默认 20）、`slippageBps`（0–1000，默认 2）。按各腿下一结算和周期计算收付次数，取当前与历史两个情景中较低的收入，扣往返手续费、点差、额外滑点和已核实的两倍入场深度冲击。假设基差不变，初始基差不直接计利润。首次回本按离散收付时点计算。双腿占用按两倍名义金额除杠杆后加缓冲。无完整历史只作观察。

深度复用行情监控的限流读接口，列表按需探测前列及待核项，详情按目标金额读取。超过 10 秒、错约或不完整时不宣称深度可用。Var 只用所选报价档，不用小额替代大额。稳定度的本地样本覆盖率按 15 分钟含两端计算，低于 80% 或连续缺失超过两小时标短样本。3d 和 7d 短样本不评级，24h 沿用预警最低样本数，冷启动时展示开头缺口，窗口中间或末端连续缺失超两小时不评级。自选和样本均绑定合约身份，旧库无身份的历史桶不参与，既有自选首次见到有效双腿时绑定。更优腿告警逐项核对切换成本与回本时间。

**详情与机会复盘** 展示 6h、24h、3d、7d、30d 已结算年化。没有足够结算事件时留空。三个图共享时间和光标，数据缺口断线。连续正费差、完整区间的寿命中位数与历史回本率依据本地采样。历史平仓估值和最差连续 24h 使用双 USDT 一档与已结算资金费，实际费率记录按单腿等名义估算，盘口盈亏和手续费用等基础币数量。

每 6 小时首次可见快照固定旧年化榜、默认金额一档净额榜各前十个标的的最优对和全部自选，记录在 `arb_cohorts`、`arb_trials`，保留 30 天。旧榜按原实时费差选腿，不套用新分层。跟踪 24、72、168 小时平仓结果，即使掉榜也保留。每组首位加测 1000 和 10000 U 深度。未成交和缺数不参与均值。退出价格宽限 5 分钟，结算有延迟时固定退出证据再等待最多 20 小时。回撤只统计 15 分钟一档路径齐全的样本，规模衰减只比较时间对齐的同组双档。复盘属于模拟，和具体账户盈亏分开。

**Bitget 统一账户预算（R3，回滚 v0.376.0）** `web/src/funding-arb/funding-arb-portfolio.ts` 对 Bitget UTA 按原生 USDT 单币可用额生成预算。缺失、过期或读取失败时不提供预算。保留经典账户、其他场所和执行流程，不用总权益推断可用资金。回退前按[原生账户规则](native-spread.md)核清并解除 UTA 绑定。

**持仓与分配** 在浏览器内核对 Binance、Bybit、OKX 资产账本双 USDT 持仓。三个场所都响应且已配置账户完整时，只有唯一匹配且数量、成交时间、现金流均可核对的周期才合计实收。实收未覆盖最近结算时不计算立即平仓净额。原生账户独立展示，不能凭掩码跨来源认领。按一档估算立即退出、当前费率续持 72 小时和换一腿后相对续持的增量，提示近强平或预期收息非正，私有提醒仅在持仓页。预算分配在当前页与自选范围内按每币一组、固定名义金额求解，按户限制占用与敞口，最多保留 256 个候选状态，截断时提示。手工账户和同所多户仅用于规划。执行入口见 [原生资金费规则](native-spread.md)。

## 3. 数据源与 12 所标准化

### 3.1 12 家支持场所

| 编号 | 名称 | 类型 | 数据来源 |
| --- | --- | --- | --- |
| `binance` | Binance | CEX | `monitor.perpetual.liveQuotes()`（未开监控时回退公开 REST） |
| `bybit` | Bybit | CEX | `monitor.perpetual.liveQuotes()`（未开监控时回退公开 REST） |
| `okx` | OKX | CEX | `monitor.perpetual.liveQuotes()` |
| `bitget` | Bitget | CEX | `monitor.perpetual.liveQuotes()` |
| `gate` | Gate | CEX | `monitor.perpetual.liveQuotes()`（未开监控时回退公开 REST） |
| `hyperliquid` | Hyperliquid | DEX | `monitor.perpetual.liveQuotes()`（未开监控时回退公开 REST） |
| `lighter` | Lighter | DEX | `monitor.perpetual.liveQuotes()` |
| `aster` | Aster | DEX | `monitor.perpetual.liveQuotes()` |
| `kraken` | Kraken | CEX | `monitor.perpetual.liveQuotes()` |
| `rh-lighter` | rh-Lighter | DEX | `monitor.perpetual.liveQuotes()` |
| `entropy` | Entropy | DEX | `monitor.perpetual.liveQuotes()` |
| `variational` | Variational | DEX | `varDirectory.allDetails()`（内存直读，零新增 IPC；缺失时回落 `readVarScreener()`） |

- **零新增 `market` IPC**：`src/service/var-screener-directory.ts` 已在执行器内存中缓存完整的 `VarListingDetail`（含 `open`/`closed` 状态与 `base`/`size1k`/`size100k` 三档实盘买卖价），仅新增只读 `allDetails()` 方法并由 `src/service/observer-modules.ts` 经 `varDirectory.allDetails` 暴露（单进程模式直读 `varBridge.local()?.directory()`）。
- **4 所公开 REST 回退**：当 `monitor.perpetual` 未启用或暂停时，复用 `src/var-screener/external-funding.ts` 的 `createExternalFundingCollector` 按需拉取 Binance / Bybit / Gate / Hyperliquid 公开永续资金费与一档盘口，保证单模块独立运行时仍有跨所覆盖。

### 3.2 标的命名空间与过滤红线

- **加密合约**：`assetKey = crypto:<BASE>`。通过 `normalizeCryptoBase(rawBase, exchange)` 统一 `1000PEPE`/`kPEPE` 等缩放前缀及 `XBT->BTC`、`LUNA->LUNA2` 等已核实 1:1 别名；
- **股票 / ETF 永续**：`assetKey = equity:<TICKER>`。仅接纳 `monitor.perpetual` 中 `base` 带 `EQUITY:` 前缀的已核实股票合约，以及 Variational 中 `category === 'equity' | 'etf'` 且 `contractType === 'perpetual'` 的合约；严禁与加密标的跨命名空间同名混配；
- **显式剔除**：`comparable === false`、`delisting === true`、Variational 的 `contractType !== 'perpetual'`（排除 `swap`/`other`）及 `category` 为 `commodity`/`index`/`other` 的标的；
- **同所多计价去重**：按 `USDT > USDC > USD > USDG > USD1`、较新观测时间、合约名字典序选出每个 `(assetKey, venue)` 唯一代表腿；
- **时效性守卫（L208）**：
  - 11 所资金费率：`0 < now - fundingAt <= 300_000` 且 `fundingAt <= now + 5_000`；一档盘口：`now - bidAskAt <= 60_000` 且 `bidAskAt <= now + 5_000`（过期仅剥离盘口价/点差，保留有效资金费率）；
  - Variational：快照 `now - fetchedAt <= 90_000`（且不超前 5s）；三档报价 `quoteUpdatedAt` 在 10 分钟内才保留买卖价与点差；`marketStatus === 'closed'` 明确标记休市，**休市时不参与新机会告警与重武装**。

## 4. 核心口径与指标公式

对同一 `assetKey` 任意有序对 `(longVenue, shortVenue)`（多 `longVenue`、空 `shortVenue`）：

1. **实时净资金费差（带符号）**：
   - 各腿年化资金费率（小数，正值表示多头付空头）：`ann = rate * (8760 / intervalHours)`（Variational 直接使用 `fundingAnnualized`）；
   - 有序对净年化收益：`netAnn = ann_short - ann_long`（正值表示“多 `longVenue` / 空 `shortVenue`”为净收资金费）；
   - 折合每 8 小时百分比：`rate8hPct = (netAnn / 1095) * 100`；折合日化基点：`dailyBps = (netAnn * 10_000) / 365`。
2. **往返摩擦成本与回本天数**：
   - `taker` 模式（默认）：
     - 非 Variational 腿：`legCostBps = spreadBps + 2 * takerFeeBps`（公开普通账户 Taker 费率复用 `resolveTakerFee`）；
     - Variational 腿：按页面选择档位（`base` / `1k` / `100k`，默认 `1k`）取 `spreadBps`，平台手续费按 `0 bp` 计；
     - 合计往返成本：`roundTripBps = cost_long + cost_short`（缺任一腿新鲜盘口点差或缺失公开 Taker 费率时，`costComplete = false` 并附 `missingCostNote`，不把缺失项静默当 `0`）；
   - `maker` 模式：双腿按挂单零滑点零手续费估算（`roundTripBps = 0`，前端显著标注“零摩擦参考”）；
   - **回本天数**按所选口径 `paybackBasis` 计算。`hist` 依次取双腿已结算净年化、充分的本地样本均值、当前 `netAnn`。`current` 始终用实时费差。有效历史为零或负值时不改用实时值。
     `paybackDays = (roundTripBps / 10_000) / (basisAnn / 365)`（仅当 `costComplete && basisAnn > 0` 计算，否则为 `null`）；在 `paybackAsc` 排序中，`costComplete === false` 永远排在完整估算之后。
3. **实时开/平仓基差（盘口级）**：
   - 仅当两腿均有新鲜正买卖价、未倒挂，盘口时差不超过 5 秒，且中间价比值 `mid_short / mid_long` 处于 `[0.5, 2.0]` 防护区间（防止 1000x / 拆股未对齐造成虚假基差）时计算：
     - 开仓基差（买 `long.ask`、卖 `short.bid`）：`openSpreadBps = ((short.bid - long.ask) / midRef) * 10_000`；
     - 平仓基差（卖 `long.bid`、买 `short.ask`）：`closeSpreadBps = ((long.bid - short.ask) / midRef) * 10_000`；
     - `midRef = (longMid + shortMid) / 2`；不同结算币（如 `USDT` 对 `USDC`）置 `crossCurrency = true` 并在界面提示。
4. **单腿 15 分钟桶历史与任意对稳定性分级**：
   - 复用与 `src/var-screener/funding-store.ts` 一致的窗口与稳定性口径，但底层改为**按单腿 `(asset_key, venue, bucket_at)` 持久化**（相比按 $C(k,2)$ 对落盘体积缩小 5–6 倍，支持事后零回填评估任意两所组合）；
   - 对任意 `(longVenue, shortVenue)` 按双指针取两腿在窗口 `[refBucketAt - windowMs, refBucketAt]` 内的交集桶，计算带符号序列 `d_i = ann_short(t_i) - ann_long(t_i)` 的均值 `meanDiff`、中位数 `medianDiff`、样本标准差 `stdDiff`、四分位距 `iqrDiff`、极值 `minDiff/maxDiff`、主方向占比 `sameDirPct`、死区翻号次数 `flips`（`FLIP_DEADBAND_ABS = 0.005`）、`directionFlipped`（历史主方向与当前净费差反向且均超死区）；
   - 本地窗口还需满足第 2 节的覆盖率和最大漏采限制。最低样本数及分级如下。
     - `24h`：至少 16 桶且跨度 ≥ 4h（高稳翻号 ≤ 1、中稳 ≤ 4）；
     - `3d`：至少 48 桶且跨度 ≥ 12h（高稳 ≤ 1、中稳 ≤ 4）；
     - `7d`：至少 96 桶且跨度 ≥ 24h（高稳 ≤ 2、中稳 ≤ 6）；
     - **高稳（`high`）**：充分、`|meanDiff| >= 5%`、同向占比 `>= 90%`、`flips <= maxHighFlips` 且 `stdDiff <= 0.6 * |meanDiff|`；
     - **中稳（`medium`）**：充分、`|meanDiff| >= 3%`、同向占比 `>= 75%`、`flips <= maxMediumFlips`；
     - **低稳（`low`）**：充分但不满足中稳；**样本不足（`insufficient`）**：未达最少桶数或跨度。
5. **同币更优腿推荐（用于自选对与详情页）**：
   - 针对某条自选对 `(assetKey, longVenue, shortVenue)`，遍历同 `assetKey` 下所有在线且未休市的替代单腿（换多腿或换空腿，或同时换双腿）：
     - 计算替换后的净年化提升 `liftAnn = altNetAnn - curNetAnn`（按历史均值或当前费差），以及单腿/双腿切换所需的往返成本回本天数 `switchPaybackDays`；
     - 页面显示正向提升和比较依据，目标对方向反转时剔除。飞书更优腿告警另要求本地稳定度和切换回本天数达标。

### 4.1 历史均值、回本与跨周期已结算稳定度（历史版本 v0.290.0）

- 改动范围为 `src/vendor/perpetual-funding-history-service.mjs`、`src/funding-arb/{feed,settled,snapshot,types,alerts}.ts`、现有监控页面、替身和测试。保留现有会话、接口和交易边界。回退到 v0.289.0 即恢复此前调度与仅本地采样稳定度逻辑，无配置或数据库迁移。
- **已结算历史均值**：取所选 24h、3d 或 7d 中空腿累计费率减多腿累计费率，再乘以 `8760 / 窗口小时数`。分别按各腿实际结算时刻累计，采用共同截止时间。仅接纳两腿身份一致、覆盖完整、无结算缺口且新鲜的对应窗口。未回补、过期、失败、行情监控停用或未支持的组合回落本地，采样不足时均值留空。回本另标实际来源。
- **工作集上限、优先级与六档防饿死调度**：
  - 后台每 5 秒最多登记 30 个配对，每组相同标的和 `monitorBase` 的合约用最少配对注册，按合约复用；后台追踪规模按实时净年化降序收敛至 `MAX_TRACKED_LEGS = 300` 条腿（为共享 500 腿缓存预留约 200 腿余量，避免全市场轮转驱逐热点缓存）。
  - 自选对与当前可见屏（按屏幕展示顺序，5 分钟 TTL）无条件插队，不受后台活跃槽上限（`MAX_BG_ACTIVE = 30`）阻断；新增/删除自选或切换页面/筛选时通过 1 秒节流的 `onWake` 立即唤醒轮询，同步视图读取仍零网络 I/O。
  - 共享历史服务 `perpetual-funding-history-service` 按单 host 分六档调度（`band 0` 首段 4 天 → `band 1` 到期刷新 → `band 2` 4d→8d 补齐 → `band 3` 8..32d 深回补 → `band 4` 缺口修复 → `band 5` 失败重试），并在连续 8 次高优档后让位 1 拍给次级健康档防止饿死。
  - 整批校验返回 400 进入每轮 1 对隔离核查期间保留未过期健康缓存，避免同批正常组合闪回回补中；仅在单对仍失败或非 400 错误时清除并标 `error`。仅详情页在缺少同基础标的辅助合约或批量接口时直接查单腿。
- **显式回补状态（`settledStatus`）与返回口径**：
  - `historyMeanAnn` 为年化小数，`historySource` 表示已结算（`settled`）、本地采样（`sampled`）或缺失（`null`），`historyAsOf` 为对应截止毫秒；`settledStatus` 显式区分 `ready`、`pending`（回补中）、`partial`（历史不足）、`stale`（历史已过期）、`error`（读取失败）、`unsupported`（暂不支持结算）与 `unavailable`（暂不可用）。回本用 `cost.paybackBasisUsed` 区分 `settled`、`hist`（本地）与 `current`（实时）。手选实时回本不影响历史栏。
- **跨周期已结算稳定度**：
  - 当双腿已结算历史在所选窗口可用时，严格截止于共同 `end`（零未来泄露），将两腿记录吸附抖动后对齐到公共步长桶 $\Delta = \max(1\text{h}, \max \text{dt}_{\text{snapped}})$，按分段常速应计积分计算每桶年化费差，并复核实际积分区间（含因较慢腿末笔早于 `end` 而左移的扩展段）不存在未修复结算缺口；桶数不少于 3 期即复用既定分档与翻号规则输出 `stability.source = 'settled'`（附 `stepHours`），不足 3 期或命中缺口时自动回落本地 15 分钟采样稳定度（`source = 'sampled'`）。
  - 榜单排序/筛选/KPI、自选卡、详情 KPI 与飞书告警同步标注稳定度来源（`已结算` / `本地采样`），样本不足时不附冗余采样来源前缀。换腿比较严守 L230 同源比较（不混比已结算与本地均值），按结算比较时对齐新旧组合所有合约的截止时刻。详情三线历史走势图仍来自本地 15 分钟采样，结算记录不写入采样桶。
- 结算时刻平移会使旧刷新计划失效，正常跨过完整周期则沿用。详情按腿显示统计截止时间。单腿过期或失败时，保留正常腿独立的最新累计，暂停显示组合已结算净年化。

### 4.2 全市场归档与回补进度（R3，2026-12-17）

- **行为**　随合约价差采集服务启停，从交易所目录发现合约，包括单所和同所多计价。优先查近 32 天或上市以来，再继续追溯公开已结算历史。结算后按各腿时间增量更新，停机后续补。机会榜、历史指标、详情和复盘读取相同归档。面板按全市场及各所显示已查、剩余、估时和 30 天可用数量，区分首次回补、历史不足、接口边界和日常增量。
- **影响与分工**　执行器内原有永续监控服务唯一写入独立的 `funding-settlements.sqlite`，按真实合约指纹、上市代次和结算时间去重。主任务负责 `src/monitor/` 归档与调度、`src/service/monitor.ts` 生命周期、`src/vendor/perpetual-funding-history-service.*` 及 `src/funding-arb/{types,backfill}.ts` 进度口径。分页涉及 `src/vendor/perpetual-funding-{reader,pages,cex}.*`、`src/service/remote-monitor.ts` 与行情读取入口。消费及优先级涉及 `src/funding-arb/{feed,settled}.ts`、`src/asset/store.ts`、`src/service/main.ts`。页面沿用 `web/src/FundingArbBackfill.tsx`、`funding-arb.css` 和现有状态请求。各部分配套离线测试与双视口验收。
- **失败与回滚**　换约、迟到响应、缺数或分页冲突不能证明覆盖。失败按合约退避，限流按主机退避。归档记录和游标同事务提交，落库失败不发布新进度。数据库不可用时显示降级。停服备份数据目录后可退回 `v0.294.0`（`d64c22db`），保留新库，旧版本继续使用原缓存。
- **边界**　仅使用公开结算记录和已有的持仓缓存提示，不新增账户请求，不修改交易、规则或授权。真实接口最早可取时间和完成耗时由升级后运行确定。交易所历史资金费无法还原当时盘口或账户实际收付。没有核实结算语义的接口单列不支持。

#### 回补诊断与单份重试（R3，2026-12-17）

- **行为**　全市场和各所按需查看失败、缺口、接口可查边界及近期已查但不足 30 天的合约，分别呈现新上市、接口受限、缺记录、过期和待核验。近期与全史按实际未受阻的工作量分别估时并标出覆盖份数。沿用机会榜的 React 进度表，一个面板一次只打开一组明细，按合约分页，手机纵向排列，切换时撤销旧请求。正常状态轮询不传合约明细。仅允许登录会话对仍匹配的失败任务请求优先重试。
- **影响及文件**　执行器仍是唯一写者。涉及 `src/monitor/{settlement-store,settlement-collector,settlement-diagnostics,perpetual}.ts`、`src/vendor/perpetual-funding-*` 和 `perpetual-kraken.mjs`、`src/funding-arb/{types,backfill,feed,http,settled,tracking}.ts`、`src/service/funding-arb.ts`、`web/src/FundingArbBackfill*.tsx`、`FundingArbReturns.tsx`、`perpetual-funding-stability.ts`、页面请求、样式和相应测试。行情进程复用原有按合约身份与上市日核对的读取协议。
- **失败及回滚**　只持久化白名单诊断，空读、末笔待发布、读失败分别记录。保留原结算和断点，对缺少依据的旧档标待核验。新增信息使用可选字段或独立附表，旧表列数不变。重试不绕过代次、在途、退避、限流和停采保护。停服备份数据库及 WAL 后可回退至 `v0.299.0`（`218ad0f9`），无需删除归档。
- **边界**　不读取私人收付记录、不变更交易、账户和自动规则权限。未知历史深度和真实耗时留给采集器实测，当前计提、预测及报价不得代替已结算记录。

#### 运行与读数

[归档审查与回滚记录](reviews/2026-12-17-funding-arb-archive.md)

服务启动且「行情监控 → 合约价差」运行时，执行器收到各所目录后自动登记所有可读取的永续合约，无需打开机会榜。先恢复已提交的断点，按相同合约指纹及上市日复用旧缓存中尚在的真实记录，继承有效的主机限流冷却。已下架的合约停止调度，已有结算行保留。连续订阅且身份相同时，行情服务沿用已核实的上市日。目录一旦确认上市代次就持久登记，重启或重新上架后若该合约缺失已知上市日，暂停使用同名的未知代次。若从未披露上市时间且身份字段也从未改变，无法仅凭公开接口判定是否同名重上。

首采和向前补近月时，Binance、Bybit、OKX、Aster 与 Gate 每次最多 32 天，Lighter、RH Lighter、Hyperliquid 与 Entropy 最多 16 天，接口仍可分多页返回。Kraken 维持整月读取，Bitget 每次一页并保留续页位置。执行端按行情进程声明的能力启用扩窗。旧进程、普通追溯、失败后的复查和缺口修复保留原步长。断连后等当前目录恢复再调度。回补遇到空窗先复查原窗，再查相邻的两个更早窗口。仍无新数据或已经查到上市日所在的空窗时，按接口受限处理，保留原断点，次日复查。Bitget 空续页复核后同样保留断点。接口受限不能证明交易所从未有更早的记录。重新接回旧档前保留旧缺口，优先修复当前范围内的缺口。新合约有明确结算条款时等到上市后首个结算时刻加 1 分钟再查。

合约价差和资金费套利共用一条历史采集链。回补中每 200 毫秒检查空位，空闲时约每秒检查一次。每主机最多 1 个在途任务，全局最多 3 个，归档同主机启动间隔至少 1 秒。Hyperliquid 与 Entropy 共用主机预算，扩窗读取间隔至少 2.5 秒。交易所限流与退避仍优先。新结算优先，同阶段参考资产账本有效持仓、自选、到期复盘、可见页和高费差标的。每 9 次给最久未调度的合约一次机会。没有授权或持仓过期时，自动撤下相应提示。提示不写入公共数据或发往交易所。机会榜从所有在市合约的近 9 天投影读取，排行、趋势、详情、复盘和行情查询共享近 32 天记录。归档提交或恢复时复用已核验的记录，按最近访问淘汰，最多保留 4,096 份合约且不超过 768,000 条结算记录。更早历史在磁盘上保留，现有复盘仍受本地实际盘口采样时间限制。

机会榜顶部的两个进度条均按当前目录支持合约数计数。支持所的目录尚未收齐、Bitget 只有一个计价产品或行情进程断连时，只列已收到的数量，暂不计算全市场比例、剩余和估时。近期按近 32 天、上市日或已核对的接口边界计算。全部历史按已追至上市日或公开可查边界计算。接口受限单列。30 天可用另要求 720 小时完整窗口、真实前置及末笔、无已识别缺口且未过期。重试、缺口、30 天不足与已查数量可以交叠。记录总数只统计当前合约代次，不含退市旧档。分页和筛选不改变以上分母。停机超过近期窗口后，从第一笔新请求发出前就撤回近期完成标志，接回旧档前不估更早历史的剩余时间。

近期与更早历史分别按最近 5 分钟内实际提交的新查询跨度和经过时间测速。至少 3 次有进展的请求、首末间隔 15 秒，90 秒无进展撤下对应估时。增量、重试重复页、接回旧档时的游标跳跃不算新速度。按场所汇总未受阻且工作量已知的合约，取各所可估时长最大值。深度估时只计近期已查、起点明确且不在接回旧档的合约。部分任务退避、限流或缺乏样本时标明估时覆盖份数，未到首笔结算及发布宽限的合约不参与估时。旧快照或存储异常暂停估时。

点击「失败重试」可查看最近结算、向前追溯、缺口修复各自的安全错误类别、连续次数与最早重试时间。一个合约多处失败只计一份。点击「优先重试」仅在本次采集生命周期内提升该次失败的优先级，重启后自动重试仍按原断点执行。成功空读另列「空窗复查」。旧断点缺少错误类别、原因或旧缺口无法从两侧真实结算还原时保留未知。

「缺口」按合约计数，展开列出 UTC 预期时刻、间隔、笔数、复查次数和下次复查时间。多笔连续缺失显示首末两笔，变周期分段，读取失败未确认的末笔保留待核验。旧档接回前暂停修复其中的缺口。超过 4 天的缺口分段轮查。缺失不会自动记为零，重复查无也不证明记录永久缺失。

空复查只更新进度与调度时间。相同的两笔真实结算之间至多保留一个推断。只有实际补入结算，或新到的相邻记录能证明周期变化时，才修订该缺口。已有条款确认的 8 小时缺口不能因复查时缺少当前条款被反推为多笔 1 小时缺口。该规则仅作用于归档事务，沿用原表和回滚方式。

「30 天不足」只包含近期已查且未满足完整 720 小时条件的支持合约。已知上市不足 30 天优先，其次是历史查询边界截短窗口、结算缺失、过期，其余待核验。每份只计一个主因。展开后的分母、分类计数和列表取自同一次读取。所有接口受限合约另列，已覆盖近月的仍可用。近期尚未查完的合约也可能已覆盖 30 天。

#### Kraken 与 Variational 公开来源核验（2026-12-17）

- Kraken 复用 [PF 合约目录](https://docs.kraken.com/api-reference/instrument-details/get-instruments)，仅接受已核实的单位乘数、线性美元永续，上市时间取 `openingDate`。跨所配对仅开放已确认加密类别。按[历史接口](https://docs.kraken.com/api-reference/historical-funding-rates/historical-funding-rates.md)和[合约说明](https://support.kraken.com/articles/4844359082772-linear-multi-collateral-derivatives-contract-specifications)，`timestamp` 是计提开始，归档取结束整点（加一小时）和 `relativeFundingRate` 小数，正值多付空。结束时间须不晚于交易所时间、本机取数时间和查询截止。绝对美元金额、当前小时和预测不写入历史。[实时行情](https://docs.kraken.com/exchange/api-reference/futures-websocket/ticker)的相对费率供当前报价使用。
- 公开请求按原生标识（如 `PF_XBTUSD`）一次返回升序历史，无时间参数或分页。应答上限 8 MiB，归档按最多 32 天切片。行情读取端只在身份、上市代次与所有已结算小时均匹配时复用一小时内的缓存，最多 256 份，每份最多两年。遇空窗、缺笔和新结算重新读取。永久归档无此保留限制。公开实查发现 XBT 和 ETH 均存在小时空缺，最早可取时间随接口变化。若首包截短，按实际首笔确定断点，后续继续向前查，只有接到上市后首个完整计提小时才视为到达上市日。固定小时制缺口不能合并解释为周期变化。整点未收到新报价时撤下上小时费率。
- 跨计价币复盘从首个可核对的双腿盘口起，按等名义累计已结算费率差（空减多，%）。盘口断档时断线，结算不全时保留未知。缺少汇率依据时不估算美元净额和回本率。
- Variational 单独使用 [Omni 公开目录](https://docs.variational.io/technical-documentation/api)。`BTC-PERP` 的 `funding.last` 与 `next` 为当前及预测，`interval_rate` 是单期费率，`next_timestamp` 为下次结算秒时间戳。与 swap 的字段语义不同。[账户导出](https://docs.variational.io/technical-documentation/trade-and-transfer-history)只覆盖个人流水，[新版 API](https://docs.variational.io/api-documentation/usage)需要密钥。未核实可公开分页回溯的全市场逐期已结算记录，保留实时监控，排除在历史分母之外。

#### v0.293.0 旧面板（R2）

机会榜顶部默认展示 12 所回补进度，可收起明细。工作台没有同名面板，沿用跨所资金费页面和现有 `/state` 轮询。服务端只读共享历史服务的活跃缓存，不新增登记、交易所请求或持久化，不改变调度、限速、复盘或交易。回退到 v0.292.0 即可。

- 范围是机会榜筛选前的有效行情快照，包含单所标的。按场所和合约代码去重，同一标的同所沿用行情的计价币优先级。Kraken、Variational 不支持已结算历史，单列且不参与汇总。未入队包括未登记、被逐出活跃缓存和身份未匹配的合约。
- 进度按队列已查询时间跨度占目标跨度计算，目标为最近 32 天或上市以来的较短区间。另列查完数与队列数，便于识别仍在深度回补的合约。已查完可能存在缺口、缺少实结记录或上市不满 30 天。已查完后刷新失败的合约仍计入查完数，在失败栏单列，不重复计入“已查完但 30 天历史不可用”。
- 30 天覆盖率为当前支持场所中有可用 720 小时历史的合约数除以这些场所的全部有效合约数，按合约加权。用完整历史按单腿截止时刻核实窗口、前置记录、周期缺口、末笔和时效。双腿复盘还需两边共同截止可用，历史资费不能还原过去的盘口。
- 队列预计剩余按各所近 5 分钟实际向前回补的跨度估算，仅计正常队列，未入队、失败重试和缺口修复不参与估时。每秒合并样本，至少 3 个有进展的采样秒且首尾相隔 15 秒，速度取首点之后新增跨度除以首点到当前的耗时。停采、限流、旧快照、连续 90 秒未推进或观测不足时不展示数字。无需保持网页开启。

## 5. 持久化与重启单调性（`funding-arb.sqlite`，L214）

独立 SQLite 文件 `funding-arb.sqlite` 位于数据目录（WAL、`synchronous=NORMAL`、`busy_timeout=2000`、`cache_size=-2048`、`journal_size_limit=8388608`）：

- `leg_funding_samples (asset_key, venue, bucket_at, ann_rate, rate, interval_h, spread_bps, spread_1k_bps, spread_100k_bps, taker_fee_bps, contract_id, observed_at, bid, ask, book_at)`：`WITHOUT ROWID`，主键 `(asset_key, venue, bucket_at)`，二级索引 `idx_leg_funding_bucket(bucket_at)`；保留 **8 天**，每小时自动清理并执行 `PRAGMA wal_checkpoint(PASSIVE)`；
- 新增 `funding_contracts` 关联单腿合约身份，`arb_cohorts` 和 `arb_trials` 分别记录入榜条件和模拟进出结果。未拿到有效深度按缺数处理，只有盘口证实容量不足才算未成交。
- `watchlist_pairs` 新增 `long_identity`、`short_identity` 与 `alert_epoch`。最多 **50** 条自选对，唯一约束 `(asset_key, long_venue, short_venue)`，支持每对自定义备注、告警总开关、费差收窄阈值、开/平仓基差提醒阈值；
- `alert_config`：单例行 `id = 1`，带乐观锁 `revision`；
- `alert_state`：按 `rule_key` 持久化迟滞武装状态 `armed`、上次触发时间 `last_triggered_at`、上次数值、元信息（确认进度 / 更优目标）、自选组合作用域 `scope` 与单调期次 `episode`，服务重启不丢冷却与迟滞状态；
- `alert_history`：保留最近 **100** 条触发与投递记录。

**L214 重启续录与内存索引**：
- 打开已有库时先查询 `bootMaxBucketAt = MAX(bucket_at)`；仅当 `bucketAt > bootMaxBucketAt`、`bucketAt >= runMaxBucketAt` 且 `bucketAt > series.lastAt()` 时才追加，SQL 使用 `INSERT OR IGNORE`，绝不覆写历史桶；
- 启动时按联合主键 `(asset_key, venue, bucket_at)` 键集分页恢复最近 7 天的单腿索引，执行器每批目标 2048 行，压缩块读到块尾，用 `setImmediate` 让出事件循环。后台首采等待历史恢复结束再取新行情，停机可中断等待。每点用两个 `Int32` 存桶号、年化费率，无法逐值还原时该腿回到双精度。含有效盘口时另保留双精度中价和两个毫秒偏移，共 14 字节。执行器在恢复期间保留概览，自选增删、手工刷新、列表和详情在修改状态前返回 `503 history_warming`，稍后重试。独立存储调用保留原同步兼容模式。各统计窗口复用已算出的双向稳定度，只为当前标的保留密集计算矩阵。恢复中途异常时清空半截内存并整体降级为只读内存模式，写接口返回 `503 storage_unavailable`。

## 6. 飞书 Card 2.0 监控告警（L228 迟滞）

仅经执行器既有监控机器人 `monitorRobot` 发送纯 `plain_text` Card JSON 2.0（严格 `<= 16 KiB`，零私有账户信息）。数据过期、缺腿、市场休市或盘口异常时**既不触发也不重武装（L228）**。

1. **全市场新稳定机会发现（`new_stable_opportunity`）**：
   - 条件：窗口（`24h`/`3d`/`7d`）内样本充分、稳定度达标（`high` 或 `medium_plus`）、带符号的 `historyMeanAnn` 与当前 `netAnn` 均 `>= oppMinGapAnnPct`（默认 `30%`）、未翻号、且（若设置了上限）回本天数 `<= oppMaxPaybackDays`（默认 `3` 天）；支持按场所与资产类别（加密/股票）过滤；
   - 迟滞重武装：历史与当前均回落至阈值的 `80%` 以下才重新武装，并遵守冷却（默认 `180` 分钟）；单轮最多直发 3 张卡片，超出自动合并为汇总卡。
2. **自选对四类持续跟踪告警**：
   - **费差收窄（`watch_gap_narrow`）**：当前净年化低于阈值（全局或单对覆盖，默认 `10%`）触发，回升至 `阈值 + 5pp` 重武装；
   - **方向反转（`watch_direction_flip`）**：净年化 `<= -2%` **连续 2 轮确认**（过滤单点毛刺）触发，回升至 `>= +2%` 重武装；
   - **同币更优腿（`watch_better_leg`）**：存在可替换腿使净年化提升 `>= +20%`、目标对稳定度 `>= medium` 且切换回本天数 `<= 2` 天，冷却默认 `240` 分钟，提升幅度回落至阈值 60% 以下重武装。新触发会记录替换目标及比较依据，目标缺失、休市或无法继续按历史比较时不据此判断已回落；
   - **开/平仓基差达标（`watch_open_spread` / `watch_close_spread`）**：仅当自选对设置了对应 bp 阈值且两腿新鲜盘口通过 `[0.5, 2.0]` 比值保护时评估，回落 5bp 重武装。

## 7. HTTP 接口契约

写入要求已登录网页会话（`request.access === 'session'`）。只读令牌的 GET 范围见 `src/read-token.ts`。所有 `POST` 写路由校验 `x-pa-executor: 1` 及 `exactKeys`：

- `GET /api/funding-arb/state`：查询全市场筛选结果（`viewMode=bestPerAsset|allPairs`、`window=24h|3d|7d`、`execMode=taker|maker`、`varTier=base|1k|100k`、`paybackBasis=hist|current`、`category=all|crypto|equity`、`venue`、`stability=all|high|medium_plus|sufficient`、`minGap`、`maxPaybackDays`、`search`、`sort=netDesc|gapDesc|histGapDesc|paybackAsc|stabilityDesc|openSpreadDesc`、`page`、`pageSize`）、12 所健康度、KPI 汇总与全部自选对实时评估（参与 `displayGets` 增量缓存）；
- `GET /api/funding-arb/multi-leg`：只读求解原生跨所 4/6/8 腿单所保证金对冲组合（支持 `legCount=all|4|6|8`、`topology=all|dual_venue|multi_venue`、`category=all|crypto|equity`、`venue`、`anchorSymbol`、`window=24h|3d|7d`、`capitalUsd`、`maxLeverage`、`safetySigma`、`bufferPct`、`minVolReductionPct`、`holdingHours`、`execMode=taker|maker`、`varTier=base|1k|100k`、`paybackBasis=hist|current`、`slippageBps`、`minLegUsd`、`screen=all|positive|qualified`、`sort=scoreDesc|capacityDesc|utilizationDesc|netRoeDesc|netUsdDesc|paybackAsc|stabilityDesc`、`page`、`pageSize`；未知或重复查询参数返回 `400 invalid_input`），复用内存行情快照、7 天单腿 15m 盘口/费率紧凑索引与已结算缓存（**0 新增外部请求、0 SQLite 写操作**，带 5s 短 TTL、快照指纹与最早到期边界缓存；同时在 `READ_TOKEN_ROUTES` 对 `public` 只读令牌开放 `touch: false` 显式白名单投影，零私有自选或持仓泄露）；
- `GET /api/funding-arb/detail` 查询 12 所单标的对比、历史曲线、换腿建议和已结算校验。11 所的已核实合约可参与。窗口不完整时保留单腿累计，组合年化置 `null`。
- `GET /api/funding-arb/backfill` 按 `venue`、`filter` 和 `page` 查询诊断，正常每页最多 10 份，每份最多 5 段。单份缺口续页传具体交易所、`filter=gaps&page=1`、`symbol` 和 `gapPage`。
- `POST /api/funding-arb/backfill/retry` 接受 `venue`、`symbol`、失败任务的随机 `token` 和 `requestId`，成功只代表已排队。合约换代、任务变化或重复排队返回 409。两个接口均仅登录网页会话可用。
- `POST /api/funding-arb/refresh`：触发一次手动即时采样刷新（single-flight + 10 秒冷却）；
- `POST /api/funding-arb/watchlist/save`：新增或更新自选套利对（上限 50 条）；
- `POST /api/funding-arb/watchlist/delete`：删除自选套利对；
- `GET /api/funding-arb/alerts`：获取告警配置、`revision`、机器人状态与最近 100 条触发历史；
- `POST /api/funding-arb/alerts/config`：带 `expectedRevision` 乐观锁保存告警配置（冲突返回 `409 stale_revision`）；
- `POST /api/funding-arb/alerts/test`：发送飞书 Card 2.0 测试卡片（60 秒冷却）。

## 8. 前端页面与架构约束

- **导航归属**：放入「策略与风险」（`strategy`）工作区，标题 **「资金费套利」**，路由 `#/funding-arb` 与详情子路由 `#/funding-arb/<crypto|equity>/<SYMBOL>`（避免增加 1280×800 侧边栏高度，保持 `navScrollHeight <= navClientHeight`）。
- **包体积与懒加载红线**：主页面 `web/src/FundingArbPage.tsx`、告警面板 `web/src/FundingArbAlertsPanel.tsx` 与专属样式 `web/src/funding-arb.css` 均按需懒加载，不向全局 `web/src/styles.css` 追加业务样式，确保首屏包体积守在 `600 KB` 解压 / `170 KB` gzip 红线以内。
- **CSP 与视觉规范**：业务 DOM 零内联 `style=`、零 `<style>`/`<script>`；所有样式限定 `.aster-desk .funding-arb-*` 作用域并仅使用设计令牌；表格包裹 `.table-wrap` 内部横向滚动，保障 1280×800 与 390×844 双视口零页面级横向溢出。
- **实盘跳转**：对支持原生跨所实盘的标的与两所（复用 `web/src/native-spread-form.ts` 规则，过滤 Kraken / 缩放 / 退市 / 未核实股票；对 `variational` 股票腿使用 `knownEquityTickerOf(ticker) === ticker` 核验、`rh-lighter` 股票腿结算币为 `USDG`，并将 `entropy` 股票腿映射为 `hyperliquid`），提供一键跳转 `#/native-spread/<BASE>USDT/<long>/<short>`。

## 9. 验证与实施记录

本轮见 [资金费收益、复盘与交易规则审查](reviews/2026-12-17-funding-arb-returns.md)。以下保留初始接入与历史版本记录。

- **审查记录**：初始接入审查见 [docs/reviews/2026-12-16-funding-arb.md](reviews/2026-12-16-funding-arb.md)，已结算历史接入审查见 [docs/reviews/2026-12-16-funding-arb-settled.md](reviews/2026-12-16-funding-arb-settled.md)，优先回补、显式回补状态与跨周期已结算稳定度审查见 [docs/reviews/2026-12-16-funding-arb-history-stability.md](reviews/2026-12-16-funding-arb-history-stability.md)。
- **本机验证（Windows）**：`pnpm check`、`pnpm build:web`、`test/funding-arb.test.ts`、`test/funding-arb-alerts.test.ts`、`web/test/funding-arb-form.test.mjs`、`web/test/api.test.mjs`、`test/web-css.test.ts`、`test/any-signal.test.ts`、`test/architecture.test.ts`、`test/executor-modules.test.ts`、`test/workspace-nav.test.ts`、`test/read-view.test.ts`、`test/read-token.test.ts`，以及真实无头浏览器套件 `web/browser/loading.test.mjs`、`web/browser/sidebar.test.mjs`、`web/browser/funding-arb.test.mjs`（9/9，含 `1280×800` 与 `390×844`、首屏包预算、28 项侧栏零滚动、CSP 与 409 冲突重载）全部通过。
- **Linux 与全套 CI**：Windows 上跳过的 Linux/安装/systemd 项交由 GitHub Actions 分支 CI 与主线 CI 完整覆验。

## 10. 期现槽位本金拆分与多腿单对样本标准差统一（2026-12-27，R2，回滚版本 `v0.392.1`）

- **期现组合单账户槽位本金拆分（`src/funding-arb/portfolio-allocation.ts`）**：导出纯函数 `fundingSlotRole(venue, pairedVenueOrSpot)` 与 `accountSlotCapitalUsd(venue, params, pairedVenueOrSpot)`。合成现货户（`hl-spot` / `hl-staked`）单槽占用 `notional * (1 + spotUsdcBufferPct / 100)`，配对永续空头户单槽占用 `notional / (perpLeverage ?? leverage)`，普通永续双腿单户占用 `notional / leverage * (1 + bufferPct / 100)`，使期现双户本金之和精确等于 `computeSpotPerpCapitalRequired`、消除永续保证金双计，并在 `allocateFunding` 返回逐户实际职责占用 `capitalUsed`。
- **多腿单对费差无偏样本标准差（`src/funding-arb/multi-leg-solver.ts`）**：`pairStdAnn` 改为两遍中心化 $n-1$ 无偏样本标准差，与组合 `stdNetAnn`（`types.ts` `stdDiff`）统计口径严格一致并避免单遍平方和大均值浮点抵消。
- **验证与回滚**：覆盖 `test/research-quant-audit-fixes.test.ts`、`test/funding-arb-strategies.test.ts`、`test/funding-arb-multi-leg-solver.test.ts`、`test/funding-arb-multi-leg-http.test.ts`。零库表或配置契约变更，可无损回滚至 `v0.392.1`（兼容 `v0.391.2`）。
