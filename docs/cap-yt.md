# Cap Pendle `YT-stcUSD` 仓位、奖励与对冲监控（`capYt`）

## CAP 合约计价与全仓汇总（2026-12-28，R2，回退 v0.401.0）

页面仅在快照明确确认钱包奖励完整时显示累计和对应覆盖率。配合旧版服务或本地旧快照时，即使存在数值小计，也先提示等待钱包核对。逐户核对仍可用。

- 同轮所有钱包奖励均可核对时才给出已累计覆盖率。钱包首次失败、沿用旧值、过期或跨期时保留逐户线索，页面显示等待核对。两钱包各 100 CAP，空单 100 CAP 时，完整覆盖率为 50%，少一个钱包时不计算。
- `model.ts` 按同一官方快照核对钱包合格 YT 合计。全网总量缺失或钱包合计超出全网时，保留逐户官方已分配值，停止按份额外推，累计覆盖率、只读汇总与日报累计留空。仅 RPC 不可用时仍可核对官方累计，实时余额预测另行判断。`feed.ts` 和 `store.ts` 的本地历史同样取本轮完整累计，同桶后续实际写入的样本失效时撤下旧累计，保留其他行情。整轮跳过采样时，已存历史不变。不回填既往历史。
- 为兼容现有明细计算，原始快照中两个数量小计分别带 `position.accruedCapComplete` 和 `hedge.totalHedgedCapComplete`。标记为 false 时，不得按组合总量使用。只读投影与日报直接返回空值。浏览器重估时也会撤下过期来源的覆盖率。

- `src/cap-yt/model.ts` 读取资产持仓时分别核对 `notionalCurrency` 与 `pnlCurrency`。USD、USDT、USDC 沿用等值美元口径，CAP 金额按该仓当前标记价折算。例如 50 CAP 浮盈在每枚 0.04 美元时为 2 美元。缺标记价或币种不支持时不提供美元浮盈。名义金额仍可由独立的数量、价格或合约面值估算。
- 自动持仓或手动账本不可用时撤下组合汇总、覆盖率与对冲情景盈亏。单笔字段缺失时仅撤下依赖该字段的开仓均价、浮盈或名义合计。单仓可核实的字段继续展示。情景矩阵沿用缺入场价时对应数量按现价估值的规则，实际锁定利润仍须逐单核实开仓价。
- `test/cap-yt.test.ts`、`test/cap-yt-interest.test.ts` 核对反向合约、正负浮盈和缺项。只读接口与日报同步使用修正值，无交易、存储或配置变更。

## 历史核对与增量恢复（2026-12-26，R2，回退 v0.390.1）

- 沿用「仓位与收益」的结算卡、钱包表和同一条快照轮询。先读已核实值，按来源保留原截止时间。桌面和手机均显示最近核实时间与待更新原因。旧值不能当成本轮实收或延长原有效期。
- 底息按市场、活动和钱包摘要持久化已核进度，复核区块后补差。Binance 使用资产历史窗口、原权限代次与实时持仓，先复用有效结果，再补流水缺段和近期变动。覆盖 `src/cap-yt`、`src/asset` 的 Cap YT 读取路径、原页面和对应测试。
- 保留历史完整性验证、账户隔离、权限撤销与持仓冲突时撤下计算的行为。本模块独立监控库只增表，旧版本忽略新增缓存。无资产库结构迁移、授权变更或交易操作。失败路径与性能以隔离替身验证，不以缓存命中速度承诺交易所首次响应速度。

独立监控库的 `cap_yt_interest` 只存钱包摘要、链上进度和整数实收，不存交易回执和明文地址。每个钱包分别保存最近完整金额和已完成区间的游标，最多保留 512 条。按钱包标注核验来源和剩余块数，各组独立记住本次运行中节点可接受的扫描跨度。换钱包、排序、补录后清空和重启均先复核已有游标。区块哈希或时间冲突清除对应旧账，网络异常或尚未追平时仅供查看上次已核金额和时间，不计入本轮净成本或盈亏。旧版本没有这些持久记录，首次升级可能需建一次缓存。

页面在 Binance 正在核对时每秒读现有快照，最长 45 秒，结束后恢复原频率。该轮询不直接请求交易所。已核实的收支保留真实采样时刻。账户条件和补查边界见 [资产模块](asset.md#cap-yt-的-binance-空单流水r2回滚-v03901)。离线性能对照可在两个版本运行同一份 `node scripts/benchmark-cap-yt.mjs`，使用 438 笔成交、98 笔资金费、30 天和单次 30 毫秒模拟延迟。分开记录首次核对、核对后 10 秒重建读取器和再过 60 秒新增资金费的耗时、请求数与净收支。不含登录、验权、持仓读取、交易所节流和页面轮询等待。

## Total TVL 与奖励释放（2026-12-26，R2，回退 v0.389.0）

- 按 [Pendle 活动页](https://app.pendle.finance/cap) 的 Campaign rules，本期市场 Total TVL 达到 6,500 万美元时，奖励总额从 1,500 万升到 2,500 万 CAP。已分配的奖励不变。全网合格 YT 仅作份额分母。未观测到达标时，官方已扩容的总池同样有效。回落后不缩池。
- 影响本模块的公开市场读取、快照、独立采样、到期与逐日卖出、临界规模、套保、压力测算及衰减图。沿用 React、进度条、表格和单个 SVG 趋势图，桌面与手机保持相同单位和假设，复用现有筛选、轮询与浏览器存储。无需新增订阅。
- 首次观测时间只能近似实际达标时刻。官方在同一个整点快照内只改总池时，保留达标时刻，后续新快照再按官方累计校准。读取扩容记录失败时逐轮重试，无其他达标依据时先暂停余池和预测，保留官方已分配量。TVL 缺失时不以 YT 或流动性替代，标出缺失并沿用已知池。缺少可核的累计量时不猜测剩余池。独立采集库只增表，回退可忽略新表。范围不涉及钱包归属、历史成交、手动对冲写入、实盘和权限。

## YT 持有临界条件（2026-12-25，R2，回退 v0.379.2）

在「仓位与收益」中，先看持有到期比现在卖出多得或少得多少美元。两边都用下文的逐日卖出模型，比较未舍入的到期差额 `last.delta`。当差额为零时两种选择持平。已累计 CAP 按各自退出价估值并模拟平空，与上方只计官方分配和已配对空单的锁定利润口径不同。历史投入、已领底息和空单开仓价等固定项相消，缺这些数据仍可比较。行情、资格或持仓检查失效时撤下结果，官方迟发沿用原延迟提示。

- 全网合格 YT 维持现值时给出 CAP 持平价。固定全网规模路径后，奖励和补空数量与价格无关，差额随到期 CAP 价格线性变化。用现价和半价求交，显示相对现价的涨跌幅。超额空单可能使方向反转，正价无交点或差额不随价格变化则直接说明。
- CAP 保持现价时，按当前全网规模的 5% 递增采样至 10 倍。仅变更 YT 不触发扩容。相邻点间持有优势改变时，分别二分 32 次估算临界规模，按顺序列出失去或恢复优势的位置。有限采样可能遗漏区间内的短暂反转，无交点仅指已采样范围。
- 表内价格与规模从当前值线性过渡至各档到期值。逐日计算资格份额、奖励池扩容和上限、补空及成本。列出各规模的持平价和现价、跌 20%、40%、60% 的美元差额。手机可切换价格列。展开「逐日卖出情景」查看原曲线，近期变幅和自定义终点仅影响该详情。套保与费用假设两处共用。

工作台无对应页面。仅改 `web/src/cap-yt/{cap-yt-sale.ts,CapYtSalePanel.tsx,CapYtSaleStress.tsx}`、`web/src/styles.css` 和相关测试。复用同一快照，无新增请求、持久化、后端和交易改动，回退无需迁移。

## 官方整点快照延迟（2026-12-25，R2，回退 v0.379.0）

Cap 仍正常返回上一份活动快照，且本轮各钱包与全网资格核对通过时，「现在卖出 YT」「逐日卖出 YT」和「24 小时套保覆盖率」继续按最新行情和仓位测算。标题旁显示官方快照的本地日期、时间和更新延迟。延迟从快照后一小时起算，例如 00:00 的快照到 01:26 显示延迟 26 分钟。新快照追平后提示自动消失。

现在卖出仅使用已确认分配量。逐日卖出和覆盖率仍按原规则外推快照后的累计奖励。接口失败、采集过期、资格错期、快照时间无效、早于活动开始或晚于本轮生成时间时，不能沿用。报价、持仓、链上余额、账单及到期检查保持不变。没有新增缓存或存储，回退无需迁移。

## 现在卖出 YT 与已领息核对（2026-12-24，R2，回退 v0.373.0）

「仓位与收益」首先显示卖出全部 YT 后的 CAP 净成本价、预计锁定利润、净回款和剩余净投入。下方保留第 2.3.1 节的持有至到期口径。沿用工作台无对应页面时的原有面板和两列手机布局。卖出损耗取自「YT 持有临界条件 → 套保与费用假设」，默认 0%，两处同步更新，不保存设置。

- 净回款 S = 同轮链上 YT 数量 × 未舍入 Pendle 报价 × (1 − 卖出损耗率)。剩余净投入 R = 原始投入 − 累计已领息 − 本期 Binance 空单历史净收支 − S。净成本价为 R / 官方已分配量。预计锁定利润为已配对空单入场金额 − R。允许负成本，已结算现金只计一次。
- 只取已配对部分的入场金额，扣除全部剩余净投入。不计未配对 CAP 价值、整点外推、卖出后新增奖励、未来资金费、交割成本和基差。报价仅作估算，未发单。没有官方分配量时不算单价，没有配对或缺开仓价时不显示锁定利润。结算缺项或过期撤下相应结果。官方快照不可用、YT 到期、报价失效或损耗不在 [0,100%) 时撤下卖出测算，保留独立可核的持有数据。无需 CAP 现价或 APY。
- 没有已核进度或存在大段缺口时，服务端优先请求 [Pendle 钱包交易历史](https://api-v2.pendle.finance/core/docs) 的本市场记录。仅对未补录地址查询，含零仓钱包。按主网、钱包、市场和时间核对 `redeemYtYield`。一页最多 1,000 条，最多 12 个钱包、24 个待核交易，每组并发 3 个。页数、字段、来源或数量异常直接走原有区块扫描。
- 交易历史没有覆盖截止块。使用 [Routescan](https://docs.routescan.io/) 的公开 YT 合约事件索引复核漏项，不传钱包地址。取索引高度和最终确认高度中较小值再退 96 块，核对该高度的哈希和时间。全市场事件每页 1,000 条，最多 8 页。空页、重复、达到上限仍满页或索引不一致时不用该段。按交易哈希获取成功回执，逐项核对规范块、时间、合约、钱包、日志序号和到账数量。按该块 SY 兑换率计算实收，不使用上游损益字段，不重复扣收益费。
- 只在整段复核成功后保存进度。最近区间从首个未核块直接扫到最终确认块。已用过交易索引后，离线导致缺口超过 2,400 块时可重新核对遗漏的交易。超时、回执不符、汇率缺失或节点错误时沿用原进度回退，不把两套历史相加。每轮仍限 6 秒，单请求最多 2.5 秒。钱包历史、回执、历史汇率与补扫共享本轮剩余时间。索引失败且区块扫描未追平时，同一钱包组合的下一轮跳过索引，整轮预算用于扫块。未追平不输出部分合计。钱包表格标明核验来源，支持补录累计和清空恢复自动。
- 影响 `src/cap-yt/{clients,contracts,interest-history,interest,feed,model,exit}.ts`、现有 Cap YT 页面组件与测试。未改变只读令牌投影、鉴权、数据库、Binance 采集或交易执行。无需数据迁移，回退后恢复从起点按区块扫描。

## 逐日卖出 YT（2026-12-24，R2）

在「YT 持有临界条件」下方展开逐日情景，显示从当前快照到准确到期时刻的卖出情景。每 24 小时取一点，末段不足一天也列出，日期采用浏览器本地时间。每次都比较整条曲线，包括现在、到期和亏损点。以美元分为精度，最高值相同取最早。曲线上的圆点与图外同时给出最高日，虚线给出现在卖出估值。鼠标、触摸、方向键和 Home / End 可查看分项。下方「24 小时套保覆盖率」仍只评估下一天的可覆盖奖励。

### 路径与净收益

- 隐含及底层 APY、YT 报价、CAP 价、官方合格总量、钱包和空单来自同一份通过退出时效检查的快照。持仓和价格随刷新重算，两项 APY 在一次推演内固定。用原始行情计算，所有开仓价齐全才采用空单入场名义总额。净投入已扣实收底息和已核实的本期 Binance 空单历史净收支，均只计算一次。缺实投、实收、开仓价或本期流水待核时只展示相对现在的差额，流水过期也立即撤下绝对金额。报价、资格、持仓、存储不可用或到期时撤下前瞻曲线和日期。
- 默认「近期变幅」从既有退出采样表取一至七天前最早的有效快照价格及规模，按实际采样时刻判龄。普通行情桶可能合并不同轮次，不能作为参考。当前值乘以当前值与参考值之比得到到期情景，剩余期限比观察期短时按时间比例缩小变幅。全网量最低为本组合格量。只把该段涨跌幅使用一次，不按周复利，缺参考时标注并切到平推。可选「维持现值」或自行指定到期 CAP 美元价格、全网合格 YT（百万）。分别从当前值线性过渡到各自终点。参数仅在当前页面内使用。
- 令 Q 为链上 YT，T、d 为当前剩余天数和持有天数，i 为隐含 APY 小数。`f(t) = 1 − (1 + i)^(-t/365)`，卖出净额为 `Q × 当前 YT 报价 × f(T−d)/f(T) × (1−卖出损耗率)`，到期为零。新增底息按底层 APY 复利扣 5% 收益费，cUSD 约 1 美元。参见 [Pendle 隐含 APY](https://docs.pendle.finance/pendle-v2/ProtocolMechanics/Glossary)。
- 新奖励按整组合格量和链上量的较小值除以每一时刻的全网合格量，逐段积分，按剩余池封顶。「套保与费用假设」的到期 Total TVL 留空时固定当前池，填写后让美元 TVL 从当前值线性变化至目标值，所有 YT 档与临界测算共用。仅在到期前达标时切段，先扣除已发和触发前新增，再将 2,500 万总额度内的余额按剩余时长释放。未确认加仓不提前计算。[Cap 活动说明](https://www.cap.app/blog/stcusd-launched-on-pendle-with-up-to-25m-cap-rewards)说明到活动结束领取，因此提前卖出情景中的奖励按退出日估价，不能当作已收到的现金。
- 退出净收益为卖出净额加未来净底息、累计奖励（含整点后外推及未来新增）按退出价折算的市值、全部空单的入场价减退出价盈亏，再扣空单成本和净投入。默认保持现有自动及手动空单。可模拟每天末补空未由原有空单覆盖的新增奖励，按当日价格开仓，不补历史缺口。旧空与补空盈亏均只计一次。空单年净成本按各段在手数量、段首末均价及实际时长计提，收入填负。未来费用默认零，需按个人情况修正。未计其他平台历史收支、此前未领底息、基差、清算与领取前价格风险。最高点依赖路径假设，不执行任何交易。

复用原图表、快照和页面，不另订阅历史。工作台无对应页面。涉及 `src/cap-yt/{model,feed,store,exit}.ts`、`web/src/cap-yt/` 和对应测试。退出采样表新增只读查询，快照仅附带公开参考点和当前未舍入的报价及 APY，无新表、写接口或权限变化。回滚至已签名的 v0.372.0 无需迁移。见[审查与验收](reviews/2026-12-24-cap-yt-sale.md)。

## YT 退出评估与套保覆盖率（2026-12-24，R2）

在「仓位与收益」比较现在卖出和再持有 24 小时的增量价值，临近到期缩短至剩余时间。显示实际空单能匹配的新增奖励、用户假设的额外覆盖、持平条件与历史曲线。复用 Cap YT 现有面板、SvgPlot 和行情轮询，工作台无对应功能。只做测算，不预设到期规模、不报必然最佳日期、不改变对冲建议、下单、权限或资产核算。

影响 `src/cap-yt/{exit,model,store,feed}.ts`、`web/src/cap-yt/` 的总览和退出面板、对应替身测试。独立监控库只加采样表，每桶保留一次完整有效快照的计算结果。行情、资格或持仓失效时停止当前判断，缺桶断线，旧样本不回填。回滚到 v0.370.0 无需数据迁移，旧版忽略新表。

### 如何读退出曲线

- 当前面板随快照刷新。展开「动态曲线与假设」才订阅已有 `/api/cap-yt/history?range=7d`，切页或收起后停止。可切换最近 24 小时和 7 天。独立表 `cap_yt_exit_samples` 保存时间、CAP 参考价、全网合格量、全额覆盖倍数和现有空单可匹配比例，仅在网页会话的七天历史中提供 `exitSamples`。只读投影不增加字段。点位显示本地时间，当前值替代同桶旧点。无有效数据的桶不连线，不跨缺口判断穿越。
- 每点使用该时刻的隐含 APY 与底层 APY，假设窗口内不变，按 cUSD 约 1 美元估值。剩余天数为 T，持有天数 d 取 T 和 1 中较小者。YT 衰减为链上量乘以 `(1+i)^(-(T-d)/365) - (1+i)^(-T/365)`，再扣掉同窗底息（已扣 5% 收益费）得净衰减。底息已覆盖衰减时只列差额，K 留空。官方更新延迟超过采样宽限（默认 3 分钟）时，保留面板估算，覆盖率曲线仅显示历史。该估算不写入退出历史，不参与曲线穿越判断或后续「近期变幅」参考。
- 窗口新增 CAP 取当前池日释放量乘 d，以上游剩余池为限，再乘合格份额。分子取整组官方合格总量与整组链上余额的较小值，保持组内转账前后份额一致，不提前计入净加仓。分母采用当时全网合格量。缺少官方累计释放量时暂停评估和采样。K 为可覆盖新增 CAP 乘净价除以净衰减。差额为两者相减，1× 对应持平。若全额覆盖仍低于 1×，按该情景现在卖出的估值更高。价格、规模与实际成交变化都可能改变判断。
- 以现在卖出且解除多余空单为对照，存量均价与历史浮盈不重复计入。自动和手动空单扣除已累计奖励（含官方快照至今的外推）后，余量最多匹配一个窗口的新增奖励，按当前解除空单的机会成本估值。不加空曲线只计这部分，补空情景再覆盖剩余新增的指定比例（默认 100%）。持平还需套保的数量只针对本窗口新增，不含存量缺口。此刻卖出的超额风险另按官方已分配量显示。
- 两条线均按当前输入重算，不改变历史持仓。参考价沿用市场 CAP 价，净价乘数为 1 减综合净成本率，净成本含至领取期间的资金费、交易费和基差，默认 0%，收入为负。未套保的新增按零计，未估算 YT 卖出滑点、手续费、保证金可用性或奖励领取延迟。假设卖出后保留已累计奖励，兑现资格依活动规则。曲线是条件测算，不能用来证明过去的成交收益。

## 1. 范围与定级

- **目标**：在 `trading-platform` 的「链上」工作区新增独立监控模块 **`#/cap-yt`**（`Cap YT`），实时跟踪以太坊主网 Cap Pendle `YT-stcUSD`（到期日 `2027-03-18 00:00:00 UTC`）的：
  1. **我的 YT 仓位**：自动复用「资产」模块中已配置的 EVM 钱包地址（`evm-wallets`），对比链上实时 `YT-stcUSD.balanceOf()` 与 Cap 官方每小时统计的合格 YT 余额（`eligibleYt`），结合手动录入的投入成本（USDC）计算当前市值、剩余到期天数、扣 5% Pendle 收益费后的预期到期现金息与净燃烧成本。
  2. **已累计 `$CAP` 奖励**：直读 Cap 官方公开账户接口（`GET /v1/pendle-campaign/1/accounts/{address}`）按钱包汇总已分配的 `$CAP` 数量及 `asOf` 快照时间。官方接口只给整点快照，官网按快照时持有的合格 YT 线性外推到当前（"ticking since"），本模块按整点合格份额乘以快照至今全网分段新增量。快照后加仓等下一份官方快照才计入实时累计。
  3. **预期到期总奖励与情景矩阵**：基于已累计 `$CAP`、剩余活动时长、全网当前合格 YT 规模及多档稀释情景（当前 / `25M` / `35M` / `50M` / `60M` / `65M` YT / `65M` YT 且 Total TVL 达 `$65M`）测算预期到期总 `$CAP`、按实时 `$CAP` 价格折算的 USD 收益、净盈亏、ROI 与保本 `$CAP` 价格。
  4. **已对冲部分与资金费率**：自动读取资产模块已连接交易所的 `CAP` 永续空单持仓（`asset.capYtPositions()`），并支持在本模块独立库中补充/编辑手动外部对冲单与每钱包 YT 投入成本，实时汇总总对冲 `CAP` 数量、对已累计/预期总奖励的对冲覆盖率、净未对冲敞口、加权空单均价、已锁定盈亏与多所 `CAP` 资金费率（复用平台永续行情并回退公开接口，并发补拉 8 家交易所单边未平仓量）。
  5. **全网活动与行情趋势**：展示 Cap 官方活动全网参与计算奖励的合格 YT 数量、持有人数、全网累计已发 `$CAP`、日均释放速率、Total TVL 距 `$65M` 扩容门槛进度、链上 `YT.totalSupply()`、Pendle V2 `Implied APY` / `Underlying APY` / YT 价格 / 池流动性 / 24h 成交量，以及全网合格 YT 与累计释放曲线图。曲线另有「YT 日衰减 / 日 CAP 奖励」页签：按本模块 5 分钟本地采样（官方序列不含价格）计算 `全网 YT × YT 价格 / 剩余天数`（YT 线性衰减至到期归零的每日价值）占 `采样当时日释放量 × $CAP 价格` 的百分比，缺少同轮价格或日释放量的旧样本留空，`100%` 参考线表示每日衰减恰好等于每日奖励。
  6. **Morpho Blue 借贷池与飞书监控告警（v0.260.0，R2 增量，回滚版本 `v0.259.2`）**：
     - 监控以太坊主网 `PT-stcUSD-18MAR2027` 作为抵押品的 Morpho Blue 借贷池（Morpho 官方 REST Read API `https://api.morpho.org/v0` + 链上 `CreateMarket` 事件双通道发现新池，同块 Multicall3 实时读取已知核心池 `0x58b0…8181` 存款/借款与 `AdaptiveCurveIrm.rateAtTarget` 计算实时 APY），当新池部署或任一池总存款达到阈值（默认 `$100,000`）时推送飞书 Card 2.0 通知；
     - 增量扫描链上 `PT-stcUSD` `Transfer` 日志（每次最多 3 段 × 40 块、2 块重叠，冷启动不回溯历史），按 `txHash` 聚合净变动，剔除加 LP、赎回、卖出、自转与普通转账，同时保留 Morpho Blue 作为循环贷/抵押买方，触发单笔大额买 PT（默认 `250,000 PT`）与 5 分钟滚动窗口累计买 PT（默认 `500,000 PT`）告警；
     - 监控 Pendle `Implied APY` 上下限（默认 `16% / 9.5%`）与可选 `Underlying APY` 上下限，支持冷却时间（默认 30 分钟）、恢复重武装回差（默认 `0.5%`）与恢复通知；所有飞书卡片与历史记录仅含公开市场数据及截断短十六进制（`shortHex`），零完整 42 位地址或 64 位哈希泄露。
- **风险定级**：基础模块 **R3**（在 `AssetStore` 新增服务端只读 EVM 地址解密访问器、涉及隐私与会话鉴权边界、新增独立 SQLite 库 `cap-yt.sqlite` 并跨模块读取 `asset.positions()`）；本次 Morpho/PT/APY 告警增量为 **R2**（纯只读链上/GraphQL 监控、`cap-yt.sqlite` 增量三表、飞书监控机器人通知与页面配置面板，零实盘交易与凭据改动）。
- **明确不做**：不涉及链上或交易所实盘下单、不触碰私钥、不改 `config.json` / `secrets.json` / `executor-live.sqlite` / `asset.sqlite` 表结构、不改 `install.sh` 与 systemd 单元。
- **回滚版本**：告警增量回滚至 **`v0.259.2`**（基线提交 `af9886c0`，旧版自动忽略 `cap-yt.sqlite` 内新增的三张告警表）；整模块回滚至 **`v0.254.1`**（基线提交 `fafa430d`）。

## 2. 合约、公开数据源与口径

### 2.1 以太坊主网合约（`chainId = 1`）

| 标的 | 合约地址 | 说明 |
| --- | --- | --- |
| Pendle Market (`stcUSD 18MAR2027`) | `0x0a215d6032a73c3fe9022365f10ff76a977b9dd0` | Pendle V2 市场地址 |
| `YT-stcUSD` | `0x1114c3a315c7c3fd183c4e7a11e4e46b53f32c8d` | 18 位小数，`balanceOf` / `totalSupply` |
| `PT-stcUSD` | `0x5b3f63ed08649da363a1a86bf9ac11cd2a80ad0a` | 对应本金代币 |
| `SY-stcUSD` | `0x25fc71c5db3feee24c404883b77c6a30fae93246` | 计价资产 `cUSD`（约 `$1`） |
| `$CAP` Token | `0x99991c6AAbba5a096f24f250b73580F5179b9999` | 奖励代币（总供应 `10B`） |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | 同块批量读取 `totalSupply`、各钱包 `balanceOf`、区块号/时间戳与 Morpho 核心池状态 |
| Morpho Blue | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | `market(bytes32)` 与 `CreateMarket` 新池事件扫描 |
| Morpho 核心池 (`PT-stcUSD / USDC`) | `0x58b0c70641e969cff5ff797d9d67bf0b88d7264f9f2848a66ed2f17df9f08181` | 86% LLTV 已知冒烟池（Oracle `0x113e…70f0`） |
| Pendle Router V4 / Limit Order | `0x888888888889758F76e7103c6CbF23ABbF58F946` / `0x000000000000c9b3e2c3ec88b1b4c0cd853f4321` | `PT-stcUSD` 买入路径归因与过滤 |

### 2.2 活动与收益计算口径

- **活动窗口**：`2026-11-26T09:00:00.000Z` 至 `2027-03-18T00:00:00.000Z`（约 `111.625` 天）。
- **基础与扩容奖励池**  初始按 1,500 万 CAP 除活动总时长。Total TVL 首次达到 6,500 万美元时，先按旧速率外推至触发时刻，再按 `(25,000,000 − 触发时全网累计已发) / (到期时刻 − 触发时刻)` 计算新速率。后续官方快照改用最新累计量和快照剩余时长。每段以余池为限，到期停止新增。
- **USDC 字段处理**：`api.cap.app` 返回的 `usdcTotal` / `cumulativeUsdcAllocated` 在官方页面并未展示，模块**不计入**确定收益，避免虚高预期。
- **YT 到期现金息**：计价资产 `cUSD ≈ $1`，剩余年化时长 `yf = daysLeft / 365`，扣除 Pendle 5% 收益费后：
  - `expectedYieldUsd = ytQty * 0.95 * ((1 + underlyingApy)^yf - 1)`
- **预期剩余与总 `$CAP`**：
  - 已累计奖励沿用官方 `eligibleYt`。未来份额按本组同轮链上余额计算，当前规模同步替换本组的整点资格量。刚买入尚未落入每小时快照的 YT 标注为「链上待计入」。
  - 目标合格 YT 规模 S 决定份额。当前池或明确的 TVL 达标情景决定总池，扣除全网已发（含外推）得余池。预计总量为 `accruedCap + remainingPool × myYt / S`。
- **对冲与净盈亏**：
  - 自动匹配 `asset.capYtPositions()` 中基础标的精确为 `CAP` 的永续空单（`CAP`、`CAPUSDT`、`CAPUSDC`、`CAP-USD`、`CAP_USDT`、`CAP-PERP`，严格排除 `CAPTAIN`、`ICAP` 等误匹配），与 `cap-yt.sqlite` 手动对冲记录合并；
  - 对冲覆盖率分别按「已累计 `$CAP`」与「当前规模预期总 `$CAP`」给出。到期情景的 `hedge.lockedCapValueUsd` 是全部空单按各自入场价的估值，缺入场价的部分按现价估值。当前配对锁定盈亏由 `settlement` 独立核算。

### 2.3 已领底息与当前锁定盈亏（2026-12-24，R2，回滚 v0.368.0）

- 在「仓位与收益」首段用一组可换行的数字显示已配对盈亏、已累计 CAP 单位成本和全额回本差额。沿用现有快照、轮询与表单，不增加页面请求、图表或导航。桌面和手机都能查看金额来源与未计风险。
- `src/cap-yt/{interest,clients,feed,model,store,http}.ts`、`src/service/cap-yt.ts`、`web/src/cap-yt/`、替身与测试。独立监控库仅新增按钱包编号保存累计底息覆盖值的表，不迁移旧表。旧版会忽略该表。保持会话权限、资产账本、对冲建议和交易流程不变。
- 从活动起点按 Pendle 交易和以太坊回执核对本期 YT 的 [RedeemInterest](https://github.com/pendle-finance/pendle-core-v2-public/blob/main/contracts/core/YieldContracts/PendleYieldToken.sol)。[扣费后到账 SY](https://github.com/pendle-finance/pendle-core-v2-public/blob/main/contracts/core/YieldContracts/InterestManagerYT.sol) 乘领取块 SY 兑换率，[按 1e18 缩放](https://github.com/pendle-finance/pendle-core-v2-public/blob/main/contracts/core/StandardizedYield/SYUtils.sol)，以 cUSD ≈ USD 估算。按钱包覆盖累计实收（含 0），清空恢复自动。查不全、历史汇率缺失、链头过期时不用部分合计。仅无可用进度的钱包从起点核对。
- 以下为计入 Binance 历史前的基础公式，含空单流水的现行计算见第 2.3.1 节。仅用官方快照已分配量 A，排除快照后外推、未来奖励和未领利息。净投入 C = 录入的原始投入 − 已领净底息。匹配量 M = min(A, 当前空单量)，E 为全部空单加权开仓均价。单位成本 C/A，配对锁定盈亏 M × (E − C/A)，全额回本差额 M × E − C，未配对 CAP 的剩余成本 (C − M × E)/(A − M)。无分母不算单价，超额空单不计锁定。未计资金费、交易费、历史平仓、卖出 YT 和基差，未按现价重估剩余 YT。缺原始投入不以市值代替，缺开仓价不以现价代替。仅表示当前配对状态，持有到期预测另算。

- 扫描在既有服务端轮询中并行执行，使用以太坊主网的 `eth_getLogs`、`eth_getBlockByNumber`、`eth_call`，每轮最多 6 秒，每节点最多 6 段，每段最多 1 万块。限幅时缩小区间，连续成功后逐步放大。余额和历史汇率通过 [EIP-1898](https://eips.ethereum.org/EIPS/eip-1898) 按规范区块哈希读取，节点不支持时保留普通余额读取，自动底息待核。补录期间跳过该地址，此后新领取也须更新补录或清空恢复自动。
- 余额继续读取最新块。每个候选节点核对余额块后，分别读取自己的 [最终确认块](https://ethereum.org/developers/docs/apis/json-rpc/)（`finalized`），按高度复核哈希，底息只扫到该块。对未最终确认区间，空日志不能证明没有领息，不推进游标。逐段核对起止区块哈希，异常不推进。最终确认块缺失、超前、回退或落后余额块超过 30 分钟时暂停自动合计。信任节点对最终确认历史的完整返回。所有钱包（含零仓）追平或补录后才计算锁定盈亏，自动实收标注截止时间，新领取待最终确认后计入。
- 实投与底息齐全时，到期情景与未对冲预期盈亏按已领息加未来预期息计算，ROI 仍以原投入作分母。资料不全保留原估算并标明未计已领息。空单过期或含随标记价折算的反向数量时不显示配对盈亏。已启用 Binance 汇总时，净成本价还要求账单与仓位均有效。

### 钱包资格与底息回溯修复（2026-12-24，R2）

- 全网活动与账户的缓存时长可能不同。首读并行，账户时间落后、缺失或同一时刻 `ytTotal` 冲突时，按全网快照毫秒值加 `?snapshot=` 复查一次，限时 2.5 秒。查询参数只区分缓存，复查返回的时刻与总量必须都匹配。账户已更新而全网落后时，保留较新的账户数据，等全网追平。包括零仓在内，错期未解决时保留原始快照和警示，停止整组预测。复查成功后用新的完整账户记录重算。
- 保留首次完整的普通余额，同时在原有预算内从候选节点寻找不落后且完整的规范块余额。缺少钱包余额或时间超前的响应不能替换可用余额。按哈希读取后复核失败时丢弃整份响应，切换节点，全部失败则暂停预测。只有普通余额时显示「余额区块待核」，不据此认定实收为零。
- 底息沿用现有 RPC 列表。自定义节点优先，默认从 dRPC 开始，每个日志请求最多 100 块，一段最多并发 4 个连续子区间。其他节点单段仍最多 1 万块。识别 HTTP 400 中的跨度限制并缩段，任何子区间缺失、越界或历史汇率读取失败都不提交该段。每轮仍限 6 秒，超时保留本轮已核实进度。区块扫描请求只发送公开合约、主题和区块参数，在本地匹配钱包。
- 退回按区块扫描时首次回溯可能需要多轮。表格显示距本轮最终确认块的待扫块数，无法继续时提示待核环节或超时。全部区间核实后才计入本轮链上实收，包括已核实的零值。保留手动补录与清空恢复自动的行为。未改变数据库、配置或交易流程，可回退至 `v0.371.1`。

#### 2.3.1 Binance 空单历史净收支

2026-12-24，R2，回滚 v0.371.1。

- 「仓位与收益」先展示现在卖出与当前配对，再单列持有到期预测。保留钱包编辑入口和底息、历史流水、来源时间与缺项提示。
- 资产模块仅在已有通过只读验证的 Binance USDⓈ-M 或组合保证金 USDⓈ-M 采样下，复用同一套成交和资金费读取器，从已核状态继续回放，覆盖活动起点以来 CAPUSDT 全部空单，含已清仓轮次。未核清时保留配对数量、底息和状态，禁止用空值冒充零。历史缓存沿用原账户、产品、修订与权限失效边界。只向页面返回汇总。
- 涉及 `src/asset/{positions-service,history-cache,history-records,store,cap-history}.ts`、`src/service/domain-assembly.ts`、`src/cap-yt/{cash,clients,feed,model}.ts`、现有 Cap YT 页面、替身和测试。保留规范块与最终确认检查，在余额选点时过滤过期或早于资格快照的节点，汇总区沿用钱包的底息诊断。未改变交易、资产净值、鉴权、密钥、数据库结构和告警。回退后旧版照常读取原有数据。
- 以活动开始时空仓回放并核对当前多空余额、空单均价和采样边界。完整分段先暂存在当前账户权限代次与保证金模式的内存中。超时可续读，重启重新拉取未确认段，核仓冲突则清空该模式的暂存并重查。核对整期回放与并行补齐的稳定记录（含跨周、最近十分钟的交集）、另一保证金模式的同账户历史、权限和仓位后，才把缺段写入共享缓存并合计。只归入空单份额，无法拆分的双向资金费待核。其他交易所和外部手工仓没有 Binance 流水，不能视作全组合已核清。

当前已分配部分按本节核算。净投入 C 为原始投入减已领底息，已结算净收支 F 为资金费、带符号的手续费与已实现平仓盈亏之和，收入为正、支出为负。官方已分配 A、匹配量 M、空单均价 E 沿用第 2.3 节。净成本价为 (C − F)/A，锁定净盈亏为 M × (E − C/A) + F。部分配对时 F 全额入账，不再通过调整后成本价重复扣减。全额回本差额为 M × E − C + F，剩余成本为其相反数除以 A − M。已全部平掉且有历史成交时显示已清仓净收支。对冲情景加 F 一次，未对冲情景维持原口径。

持有 YT 至到期的总量 B 为官方已分配 A 加快照至今外推和从现在到到期预计新增，与当前规模情景一致。按现有链上余额都取得资格估算未来份额。配对量 N 取 B 与固定空单量 H 的较小值。预计后续底息为 I，到期净投入 D = C − I − F。单位成本 D/B，配对净盈亏 N × (E − (C − I)/B) + F，回本差额 N × E − D，未配对剩余成本 (D − N × E)/(B − N)。按 CAP 现价 P 估值的到期净盈亏为 H × E + (B − H) × P − D。分母为零、流水、仓位、成本或行情不完整时撤下依赖项。仅底息、币价或空单失效时，继续显示可核的预计总量和新增量。预计奖励尚未锁定，不计未来费用与到期 YT 残值。

从 2026-11-26 09:00 UTC 起按周读取 [成交](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/Account-Trade-List)和[资金费](https://developers.binance.com/docs/derivatives/usds-margined-futures/account/rest-api/Get-Income-History)，到仓位采样开始时截止。单向反手按空头数量分摊手续费，只归入平空部分的已实现盈亏。USDT 按美元估算，BNB 手续费采用成交分钟 [BNBUSDT 开盘价](https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints)，明示估算。未接入其他折算币种和独立渠道的事后返佣，不计未来费用、浮盈、基差、卖出 YT。底息仍只扫至最终确认块，余额优先使用不早于本轮资格快照、返回完整余额且可按规范块哈希读取的节点，均失败时保留普通余额。回溯中显示已知的剩余区块数，缺少汇率或超时等错误按钱包提示并自动重试，不输出节点原文。

### 2.4 外部接口清单

- **Cap 官方公开接口**：
  - `GET https://api.cap.app/v1/pendle-campaign/1`
  - `GET https://api.cap.app/v1/pendle-campaign/1/accounts/{address}`
  - `GET https://api.cap.app/v1/pendle-campaign/1/timeseries/1d_1Y` 与 `1h_1W`
- **Pendle V2 公开接口**：
  - `GET https://api-v2.pendle.finance/core/v1/pnl/transactions?user={address}&chainId=1&limit=1000&market={market}`
  - `GET https://api-v2.pendle.finance/core/v1/1/markets/0x0a215d6032a73c3fe9022365f10ff76a977b9dd0`
  - `GET https://api-v2.pendle.finance/core/v2/markets/all?ids=1-0x0a215d6032a73c3fe9022365f10ff76a977b9dd0` 单独读取唯一匹配链、市场和 YT 的 `details.totalTvl`（美元），失败不影响 V1 价格。按活动记录首次有效达标时间到 `cap_yt_expansion`，同轮日释放量按五分钟桶写入 `cap_yt_emissions`。
- **历史事件核对**使用 `https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api` 的主网区块与日志接口及以太坊 RPC `eth_getTransactionReceipt`。
- **`$CAP` 价格、多所资金费率与单边未平仓量**：
  - 价格与费率优先复用平台 `monitor.perpetual.liveQuotes()`；缺失时并发回退 DefiLlama（`ethereum:0x99991c6AAbba5a096f24f250b73580F5179b9999`）、Gate（`CAP_USDT`）、Lighter（`CAP`）、Variational（`CAP`）。
  - 平台行情不含未平仓量，针对已上表的 8 家场所并发补拉公开单边未平仓量（均按 6 秒单源超时与独立失败/限流冷却，不污染价格健康状态）：
    - Binance：`GET https://fapi.binance.com/fapi/v1/openInterest?symbol=CAPUSDT`（`openInterest × markPrice`）
    - Bybit：`GET https://api.bybit.com/v5/market/tickers?category=linear&symbol=CAPUSDT`（优先 `singleOpenInterestValue` / `singleOpenInterest × markPrice`，缺失时回退双边字段 `openInterestValue / 2`）
    - OKX：`GET https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=CAP-USDT-SWAP`（优先 `oiUsd`，回退 `oiCcy × markPrice`）
    - Bitget：`GET https://api.bitget.com/api/v2/mix/market/open-interest?productType=USDT-FUTURES&symbol=CAPUSDT`（`size × markPrice`）
    - Gate：`GET https://api.gateio.ws/api/v4/futures/usdt/tickers?contract=CAP_USDT` + 1 小时缓存合约规格 `contracts/CAP_USDT`（`total_size × quanto_multiplier × markPrice`）
    - Lighter：`GET https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails`（匹配 `perp` 合约 `open_interest × markPrice`）
    - Variational：`GET https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/stats`（`long_open_interest + short_open_interest`）
    - Aster：`GET https://fapi.asterdex.com/fapi/v1/openInterest?symbol=CAPUSDT`（`openInterest × markPrice`）

## 3. 安全、隐私与鉴权边界

- **复用资产 EVM 钱包地址（零外泄）**：
  - `AssetStore.evmWalletAddresses()` 在 `asset.sqlite` 只读快照事务中读取 `evm-wallets` 设置并经本地 `vault.unseal()` 解出完整 42 位地址；
  - 完整地址只在服务端内存中处理，用于向以太坊 RPC、`api.cap.app` 和 `api-v2.pendle.finance` 发起查询。钱包历史请求拒绝重定向，公开合约索引查询不含钱包地址。
  - 所有 HTTP 响应、SQLite 持久化记录、日志与前端 DOM **严禁包含完整 42 位地址**，仅返回 `{ walletId, name, label }`（`label` 为末 4 位十六进制）；任何错误字符串经正则清洗剔除 `0x[0-9a-fA-F]{40}`。
- **写接口仅限会话，只读令牌仅开放脱敏缓存投影**：
  - 本地仓位与历史缓存读取（`GET /api/cap-yt`、`/api/cap-yt/history`）已在 `src/read-token.ts` 以 `portfolio` 范围（`touch: false` / `noFetch: true`、0 外网请求、经 `src/read-projections.ts` 脱敏投影且零完整 42 位地址）向只读令牌开放；全部写接口（`POST /api/cap-yt/*`）仍仅限已登录网页会话，只读令牌返回 `403 read_only`。
  - 所有写接口（`POST /api/cap-yt/refresh`、`/cost-basis`、`/hedges/save`、`/hedges/delete`）沿用 `x-pa-executor: 1`、JSON 与 `exactKeys` 严格校验，写成功后递增 `writeEpoch` 使在途旧轮询结果失效（L089）。

## 4. 轮询、持久化与降级

- **独立库 `cap-yt.sqlite`**：WAL 模式、`PRAGMA busy_timeout = 2000`，保存 `cap_yt_cost_basis`（按 `wallet_id`）、`cap_yt_manual_hedges`、`cap_yt_samples`（5 分钟桶本地历史）以及告警增量三表 `cap_yt_alert_config`（单行 JSON + 乐观锁 `revision`）、`cap_yt_alert_state`（规则武装/冷却与链上扫描游标/已知池基线）与 `cap_yt_alert_history`（最近 100 条触发记录）。打开失败时独立降级为只读内存模式，不阻断服务启动，写操作返回 `503`。
- **双频轮询（L049 / L206）**：页面 120 秒内有查看**或飞书告警已启用**时每 30 秒刷新，否则每 5 分钟采样；Morpho REST API 常规按 60 秒节流（手动刷新强制拉取），`eth_getLogs` 仅在对应告警启用时按增量区块扫描。全部网络请求使用 `anySignal`（`src/any-signal.mjs`）组合停机信号与单源超时；手动刷新（`POST /api/cap-yt/refresh`）单飞且带 10 秒冷却。
- **读取时实时外推（v0.259.1）**：`GET /api/cap-yt` 距上次快照超过 1 秒即按当前时刻重建快照（不请求上游），已累计 `$CAP`、全网累计已发、剩余池与剩余天数不再冻结在上次采集时刻；`history` 在官方序列末尾补一个“当前”点（仅当 Cap 源正常且整点快照不早于序列末点）；页面按 `position.liveAccrualCapPerDay`（与 `accruedCap` 同口径，只算已计入快照的 YT，到期后为 0）逐秒外推已累计 `$CAP`，上限 120 秒。全网合格 YT 与参与地址数来自官方整点快照，只能每小时更新，页面已标注。
- **局部降级**：以太坊 RPC、Cap API、Pendle API、`$CAP` 行情与资产持仓互不阻断；未导入资产账本或未添加 EVM 地址时仍可完整查看全网活动、Pendle 行情、资金费率与手动对冲，并引导前往「资产 → 交易所连接 → EVM 钱包」添加地址。
- **反哺资产账本**：`CapYtManager.capRewards()` 把各地址已累计 `$CAP` 与现价交给资产同步，计入「EVM 钱包」汇总行（见 [asset.md](asset.md)《Cap YT 累计 `$CAP` 计入 EVM 钱包》）；只读内存快照，不触发活跃轮询。

## 5. 接口与文件布局

- **HTTP 接口**：
  - `GET /api/cap-yt`（纳入 `ReadViewCache` 204/增量缓存，触发活跃轮询）
  - `GET /api/cap-yt/history?range=7d|30d|all`
  - `POST /api/cap-yt/refresh`
  - `POST /api/cap-yt/cost-basis`（`{ walletId, costUsd?, claimedYieldOverrideUsd? }`，至少传一个金额，省略保持原值，`null` 清除，`0` 有效，二者同次提交原子保存）
  - `POST /api/cap-yt/hedges/save`（`{ id?, venue, qty, entryPriceUsd, note }`）
  - `POST /api/cap-yt/hedges/delete`（`{ id }`）
  - `GET /api/cap-yt/alerts`（仅网页会话，返回配置、乐观锁 `revision`、链上扫描状态与近 100 条历史）
  - `POST /api/cap-yt/alerts/config`（`{ expectedRevision, config }`，乐观锁冲突返回 `409 stale_revision`）
  - `POST /api/cap-yt/alerts/test`（经 `monitorRobot` 发送公开市场测试 Card 2.0，60 秒冷却）
- **核心文件**：
  - 后端：`src/cap-yt/{contracts,model,alerts,clients,store,feed,http,module}.ts`、`src/service/cap-yt.ts`、`src/asset/store.ts`（只读 `evmWalletAddresses()`）、`src/shell-view.ts`、`src/read-view.ts`、`src/service/{executor-modules,main}.ts`
  - 前端：`web/src/cap-yt/{CapYtPage.tsx,CapYtHedgePlanPanel.tsx,CapYtAlertsPanel.tsx,cap-yt-form.ts,cap-yt-hedge-plan.ts,cap-yt-alerts-form.ts,cap-yt.css}`、`web/src/{workspace-nav.ts,route-parse.ts,App.tsx,api.ts}`
  - 预览与测试：`scripts/dev-cap-yt.ts`、`test/cap-yt.test.ts`、`test/cap-yt-alerts.test.ts`、`web/test/cap-yt-form.test.mjs`、`web/test/cap-yt-alerts-form.test.mjs`、`web/browser/cap-yt.test.mjs`
- **验收结果（2026-12-11）**：`pnpm check`、`pnpm build:web`、`test/cap-yt.test.ts`、`test/cap-yt-alerts.test.ts`、`web/test/cap-yt-form.test.mjs`、`web/test/cap-yt-alerts-form.test.mjs`、`test/read-view.test.ts`、`test/read-token.test.ts`、`test/executor-modules.test.ts` 与 `web/browser/cap-yt.test.mjs`（无头 Chrome `1280×800` & `390×844`，生产严格 CSP，含 Morpho 借贷池面板与飞书告警展开/保存/测试流程）全部通过。

## 钱包归属与告警窗口（2026-12-12，R2，#174、#186–188）

官方累计按资格快照计算。组内余额替换只影响预测份额。仅由本市场 Total TVL 达标或官方总池数据确认扩容。到期时停止新增奖励，各情景的剩余奖励归零。RPC 明确返回过旧、未来或早于资格快照的区块时暂停余额预测。PT 交易缺区块时间时保留五分钟的数据缺口，补齐前不报告低量恢复。同轮 Morpho 两路发现合并来源和存款信息，重试沿用合并结果。首次建立基线时，链上已发现且仍待通知的市场继续重试。

- 累计奖励只按读取成功、未过期且与全网资格同一整点的钱包快照外推。失败钱包保留官方快照原值并标注原因，不推送给资产账本。其他钱包照常更新。账户恢复后从新快照计算。
- 未来奖励用同一轮链上余额计算各钱包份额。当前规模假定其余参与者资格不变，将整点全网量减去本组整点资格，再加本组实时持仓。新仓进入测算，组内转账不改变总份额。输入缺失、过期、资格不一致或规模小于参与量时，相关预测及派生指标不可用。预设目标独立按该目标计算。
- 同一批次按市场 ID 合并链上和 GraphQL 发现，发送成功后才记为已知。五分钟 PT 窗口以区块时间为准，历史补扫仍可单笔提示。时间未知时不按接收时刻入窗。按区块复用时间，在扫描的时间预算内读取区块头。
- 影响范围为 `src/cap-yt/{model,feed,clients,alerts}.ts`、`src/service/cap-yt.ts` 和两组对应测试。不改交易、账户配置或数据库结构。回退到 v0.269.2 无需迁移，已发送的告警和历史资产快照不改写。

## 建议对冲与暴涨容错（2026-12-14，R2，回滚版本 `v0.283.0`）

对冲明细上方新增「建议对冲」面板，按「CAP 涨到现价 `k` 倍仍不爆仓、不反亏」给出空单目标量。纯页面测算，不下单，不改后端、数据库或快照结构。

- **对照页面**：工作台没有对应页面，沿用本页已有的 `capyt-kv-grid`、`capyt-form-grid`、`capyt-table-wrap` 与 `table.data`，未新增样式。
- **输入**：快照里的已累计 `$CAP`（`A`）、本组实时 YT（`q`）、全网合格 YT（`S`，取官方整点全网量减本组整点资格加本组实时持仓，与当前规模预测同口径）、全网累计已发、奖励池、美元 Total TVL 与扩容门槛、`$CAP` 现价（`P`）和当前总空单（`H`）。页面可改容错倍数（默认 `10`，范围 `1.5`–`50`）与空单保证金预算（选填），两项只存浏览器 `localStorage`（键 `tp-capyt-hedge-plan`）。
- **价格情景**：币价一步变为 `m` 倍并维持到到期。全网规模变为 `S·m^ε`，上涨 `ε = 1`，下跌 `ε = 0.3`，不低于本组持仓；Total TVL 单独从美元基数按相同弹性变化，达到 6,500 万美元或已扩容时按扩容池扣除累计已发。TVL 缺失时保留当前池。未来奖励 `f_m = 剩余池 × q / 规模`，到期后为 0。弹性来自 2026-12-08 至 12-11 的一次行情（CAP +53%、全网 YT 三天 +74%），样本只有一段。
- **未来层**取三者最小：
  - 容错上限 `(k·f_k − f_1) / (k − 1)`，由「`k` 倍处奖励估值涨幅不小于空单亏损」解出，下限 0；
  - 均衡参考取假设 TVL 刚好在门槛之下时的规模 `S × 65,000,000 / Total TVL` 计算基础余池份额。TVL 未知或为零时该部分取零，已扩容时取 `f_1` 的一半。
  - 当前规模预期 `f_1`。
- **建议空单** = `A + 未来层`。填了保证金预算时再与 `预算 / [P × (k × 1.05 − 1)]` 取小，即空单在 `k` 倍处仍高于 5% 维持保证金；保证金与触及维持保证金的倍数都按现价起算，不计现有空单的开仓均价与浮盈亏；预算生效时页面标注「受保证金预算限制」。
- **压力表**：`0.25×` 至 `10×` 中不超过 `k` 的档位加 `k` 本身，列出全网规模、未来奖励、奖励估值，以及不对冲、当前空单、建议空单三种情况下相对币价不变的净变动（奖励估值变动 + 空单盈亏，不含资金费）。另给出建议空单在 `1×` 到 `k×` 之间的最大回撤，未扩容时低点在扩容前一刻。
- **已知局限**：容错上限只保证 `k` 倍这一点不反亏，途中（尤其扩容前）仍有回撤，下跌方向的未来奖励基本不设防；情景是静态的，不含资金费、分批到位与规模迁移的时滞；奖励按到期才到手、途中不能充作保证金处理，官方若改领取规则需重算。
- **文件**：`web/src/cap-yt-hedge-plan.ts`（纯计算）、`web/src/CapYtHedgePlanPanel.tsx`、`web/src/CapYtPage.tsx`（挂载）、`web/test/cap-yt-hedge-plan.test.mjs`、`web/browser/cap-yt.test.mjs`。
- **失败与回滚**：输入缺失，或快照判定当前规模预测不可用（余额过期、资格不一致、未配置钱包）时面板显示等待数据，不影响页面其余区块；回滚到 `v0.283.0` 无需迁移，浏览器里留下的 `localStorage` 键旧版不读取。

### 时间 × 价格双维度（2026-12-15，R2，回滚版本 `v0.284.2`）

容错倍数不再是固定值，按剩余时间和币价两个维度变化；建议空单、保证金与压力表都改用「当前生效倍数」。仍是纯页面测算，只改 `web/src/cap-yt-hedge-plan.ts`、`web/src/CapYtHedgePlanPanel.tsx` 与两份测试，未新增样式（容错锚用已有的 `capyt-seg` 分段按钮）。

- **时间维度**：填的倍数 `k0` 指「90 天内涨到几倍」，剩余 `τ` 天时按波动率随时间开方收缩，`k(τ) = k0^√(τ / 90)`，不低于 2 倍（`k0` 小于 2 时取 `k0`）。`k0 = 10` 时剩 60 / 30 / 14 / 7 天约为 6.6 / 3.8 / 2.5 / 2 倍。剩余超过 90 天时略高于 `k0`（填 50、剩 117 天时约 86 倍，可超出输入范围的 50），面板标题同时列出所填倍数与当前生效值，「当前生效容错」一栏显示生效值。下限是因为 CAP 有过单日 +33%、7 日 +77%，开方缩放不含肥尾。
- **价格维度（容错锚）**：
  - 相对现价（默认）：生效倍数 = `k(τ)`，与币价无关，币价越高每枚空单要备的保证金越多。
  - 绝对价格上限：用户填锚定价（首次切换时自动填入现价，之后不跟随现价），价格上限 = 锚定价 × `k(τ)`，生效倍数 = `max(下限, 上限 / 现价)`。每枚空单保证金 = `现价 × (1.05 × 生效倍数 − 1)`，在上限 / 现价不低于下限时等于 `1.05 × 上限 − 现价`，币价越接近上限越少，同一预算能开的空单越多；上限 / 现价低于下限时按下限倍数算，保证金高于该式。现价到或超过上限时倍数退回下限，页面提示上调锚定价。
- **时间 × 价格表**：行是现在与剩 60 / 30 / 14 / 7 天（只列比现在更晚的），列是现价的 0.5 / 1 / 2 / 3 倍。每格按上述规则算该时点、该价格的生效倍数；填了保证金预算时显示预算能覆盖的已累计奖励对冲比例（封顶 100%），未填时显示全额对冲所需保证金。各行的已累计 = 现在的已累计 + 当前规模预期未来奖励 × 已过比例，不含价格变动带来的稀释。
- **已知局限**：开方缩放假设对数正态；绝对上限是一个价格观点，币价进入新区间要手动上调锚定价，否则会在高位过度加空；表里的已累计外推不随价格列变化，高倍数列的对冲比例偏保守（实际稀释后已累计更少）；未回测。
- **回滚**：回到 `v0.284.2` 无需迁移，旧版忽略 `localStorage` 里多出的 `anchor`、`anchorPrice` 字段。

### 临到期渐进全对冲与日期节奏表（2026-12-18，R2，回滚版本 `v0.317.1`）

「建议对冲」面板默认切至新的**临到期渐进全对冲**模式（`mode = 'expiry'`），同时保留原有**暴涨容错**模式（`mode = 'pump'`）可随时一键切换。仍是纯前端测算与展示，不改后端接口、数据库、快照结构、凭据或下单路径。

- **个人累计进度与目标空单**：不以活动上线日 `2026-11-26` 作为起点，而是直接按个人累计进度 $s = \text{已累计} / (\text{已累计} + \text{当前规模预期未来})$ 驱动目标空单：
  - 目标空单 = $s^{\gamma} \times \text{已累计 CAP}$（绝不超空未发放的未来奖励，上涨全程零 TVL 稀释反亏，且自动适配任意建仓日与分批加仓）；
  - 当 $s \le 0$（如刚买入尚未进整点快照）时显式返回 `0`（不触发 $0^0 = 1$）；活动到期或清仓 YT 后未来奖励为 `0`，有已累计时 $s = 1$、目标收口至 `100%` 已累计；
  - 渐进曲线档位 $\gamma$ 可在 `1`（均衡，默认）、`0.5`（偏早锁利）与 `0`（满空已累计）间切换。
- **尾盘容错底线与保证金护栏**：沿用时间开方收缩 $k(\tau) = \max(\text{下限}, k_0^{\sqrt{\tau / 90}})$ 与相对现价 / 绝对价格上限容错锚，但临到期渐进模式把容错底线从 `2×` 放宽至 `1.5×`（`CAP_YT_EXPIRY_TOLERANCE_FLOOR = 1.5`，`pump` 模式保持 `2×` 不变），避免临近到期每枚空单仍需 `1.1×` 现价保证金卡死全对冲；填了保证金预算时建议空单与预算上限取小。
- **日期对冲节奏表与面板结构**：默认模式直接展示「日期对冲节奏表」（节点为 `现在` + 晚于现在的 `75 / 60 / 45 / 30 / 21 / 14 / 7 / 3 / 1` 天 + `到期`，按 UTC `YYYY-MM-DD` 对齐 `2027-03-18`；已到期时仅显示单行 `现在 · 到期`），逐行按当前规模日增速线性外推预计已累计、进度 `s`、对已累计比 `s^γ`、占总量比、建议空单（预算受限时标 `受限` 并附目标量）、当日扛暴涨倍数（绝对锚未来节点超上限时标 `超上限`）与所需保证金（附占预期总奖励 USD 市值的倍数或目标缺口）；币价压力表收纳在默认折叠区中，切至「暴涨容错」模式后照常直接展示原「时间 × 价格双维度对冲表」与压力表。
- **草稿兼容与回滚**：浏览器 `localStorage` 键 `tp-capyt-hedge-plan` 追加 `mode` 与 `gamma` 字段；老草稿缺少这两个字段时平滑默认进入 `expiry`（`γ = 1`），并保留原有容错倍数、保证金预算与容错锚设置。回滚至 **`v0.317.1`**（`61312c25`）无需迁移，旧版自动忽略多余草稿字段。
- **文件**：`web/src/cap-yt/{cap-yt-hedge-plan.ts,CapYtHedgePlanPanel.tsx,cap-yt.css}`、`web/test/cap-yt-hedge-plan.test.mjs`、`web/browser/cap-yt.test.mjs`。
- **已知局限**：日期节奏表的未来各行按所选全网 YT 规模与现价静态线性外推，不含随时间渐进稀释路径、资金费与领币交割时间差；前期低对冲阶段若 CAP 提前大跌，后期拉满锁住的仍是低价。

### 建议对冲固定目标全网 YT 稀释情景（2026-12-20，R2，回滚版本 `v0.341.1`）

「建议对冲」面板支持按与「到期稀释与收益情景矩阵」完全同口径的**固定目标全网 YT 稀释情景**重算预期总奖励与对冲节奏，解决未计入后续 YT 稀释时进度 `s` 偏低、建议空单偏少与日期节奏表后期偏高的问题。纯前端测算与交互增强（后端 `src/cap-yt/model.ts` 仅将既有私有常量 `SCENARIO_TARGETS` 导出为 `CAP_YT_DILUTION_SCENARIOS` 复用），不改 HTTP 接口、SQLite、配置、凭据或实盘下单。

- **情景档位与统一口径**：参数栏新增「全网 YT 稀释情景」下拉选择，默认为「当前规模」，可选 `25M / 35M / 50M / 60M / 65M` YT 和单独的「65M YT 且 Total TVL 达 $65M」六档预设（复用 `CAP_YT_DILUTION_SCENARIOS`）或「自定义目标 YT」（按百万 YT 输入，允许 `0.01–1,000 M`，首次切换自动预填上一预设或当前规模）。
  - 仅调整 YT 时沿用当前池。明确选择 TVL 达标情景时按 2,500 万 CAP 总池扣除全网累计。已扩容不缩池，到期后未来奖励归零。
  - 所选目标规模同时作为「临到期渐进」「暴涨容错」以及「日期对冲节奏表」「时间 × 价格双维度表」「币价压力表」（在其上叠加币价弹性）的统一全网 YT 基准；选中稀释情景后同步联动顶部 KPI #4 徽标与对冲页签徽标。
- **边界保护与防遗忘标识**：
  - 显式稀释目标小于当前本组持仓（`targetYtTotal < myYt`）时禁止静默抬高规模：`buildCapYtHedgePlan` 返回 `null`，面板展示红字提示并撤下建议方案与顶部徽标；目标介于本组持仓与当前全网规模之间时按流出情景正常测算并显式注明。
  - 严格维持 R3 时效不变量：即便选定固定稀释档位，当实时全网规模、`$CAP` 价格、自动持仓或本地手动记录不可用/过期时，仍保持等待态并撤下所有建议与徽标。
  - 非「当前规模」时在结论条上方显示醒目提示条（标注假设全网规模、对应奖励池与实时全网规模对照，并提供一键「恢复当前规模」按钮），并在建议空单标签、进度 `s` 副行、三张子表脚注及 KPI #4 动作徽标上显式标注当前所选稀释口径。
- **草稿兼容、文件与回滚**：浏览器 `localStorage`（`tp-capyt-hedge-plan`）追加 `dilution` 与 `customYtM` 字段，旧草稿缺字段或非法值自动回落 `'current'` 与 `''`。改动 `src/cap-yt/model.ts`、`web/src/cap-yt/{cap-yt-hedge-plan.ts,CapYtHedgePlanPanel.tsx,CapYtPage.tsx,cap-yt.css}`、`web/test/cap-yt-hedge-plan.test.mjs`、`web/browser/cap-yt.test.mjs` 与本文；独立审查记录见 [2026-12-20-cap-yt-dilution-hedge.md](reviews/2026-12-20-cap-yt-dilution-hedge.md)。回滚至 **`v0.341.1`**（`b646c399`）无需迁移，旧版自动忽略新增草稿字段。

## 多所 CAP 永续单边未平仓量（2026-12-16，R2，回滚版本 `v0.287.0`）

修复「多所 CAP 永续资金费率」表格中除 Variational 外全部显示 `—` 的问题：平台 `monitor.perpetual.liveQuotes()` 不携带 `openInterestUsd`，原逻辑在平台报价完整时跳过 Gate/Lighter 公开回退，且未接 Binance、Bybit、OKX、Bitget、Aster 的公开未平仓量接口。

- **行为与口径**：保留平台实时标记价与资金费率，针对已上表的 8 家场所并发补拉公开单边未平仓量并换算为单边 USD；Bybit 显式取 V5 `singleOpenInterestValue`（避免把双边 `openInterestValue` 重复计入），Gate 必须取得有效 `quanto_multiplier` 后才换算（绝不猜 `1`），不因补拉未平仓量额外伪造未上表的交易所行。
- **页面展示**：表格副标题注明「未平仓量按单边 USD」，在有效样本大于 0 时于表尾展示「合计」行并标注覆盖所数（如 `8/8 所` 或部分失败时的 `7/8 所`）。
- **与价格时效的交集**　`src/cap-yt/clients.ts` 保留本轮单边数量或直接美元值，等全部应答、重选价格并合并公开字段后，才用同一合约的有效价格折算金额。仅补拉时同合约随附的价格可在时限内用于未平仓量，不能刷新平台价格。缺价时保留直接美元值，数量型留空。Gate 的公开数据仅用于 USDT 合约。无新增请求或持久化变动。`test/cap-yt.test.ts` 核对慢应答、候补价、直接美元口径和计价币。回退至 v0.287.1 将恢复旧的折算时机。
- **失败隔离与回滚**：每个交易所独立 6 秒超时、禁止重定向、按 HTTP 429/418（60 秒或 `Retry-After`）、HTTP 451（15 分钟）与其他异常（30 秒）冷却，单所失败仅该行显示 `—` 且不阻塞或污染其余交易所与价格状态。仅改动 `src/cap-yt/{contracts,clients}.ts`、`web/src/{CapYtPage.tsx,styles.css}`、`scripts/dev-cap-yt.ts` 与测试文档，不改配置、凭据或库结构，回滚到 **`v0.287.0`**（`d2e38fc9`）无需迁移。

## PT 跨重启窗口与建议对冲来源校验（2026-12-16，#187、#221、#222）

本批按 R3 审查，涉及持久告警状态和对冲调整量的判定。回滚版本为 `v0.287.0`（`d2e38fc9`）。

- **行为**　PT 五分钟窗口在重启后按原区块时间继续计量，缺少证据时暂停恢复和重新武装。CAP 价格、资金费、自动持仓分别校验成功时间。钱包未配置、预测不可用、价格或持仓失效时，建议对冲面板保留输入并显示等待原因，撤下目标量、调整量和压力测算。已配置且确认零余额的钱包仍能计算。
- **影响面**　仅改 `src/cap-yt/{alerts,store,clients,contracts,feed,model}.ts`、`web/src/{CapYtPage,CapYtAlertsPanel,CapYtHedgePlanPanel}.tsx`、`web/src/{cap-yt-form,cap-yt-hedge-plan}.ts`、对应后端与页面测试、本文和批次审查记录。复用现有单页 React 组件、状态文字和表格，桌面和移动端共用一份判定。沿用现有轮询与本地表单设置。
- **失败与回滚**　游标与窗口共用 `cap_yt_alert_state` 同一行，写失败不得按完整窗口判定恢复。旧游标缺少窗口时保守等待缺口过期。价格与持仓失败时保留可追溯的明细，禁止用历史值生成新建议。回退无需迁移，旧版忽略扩展字段，回退后会恢复原有重启缺口和建议限制不足的问题。
- **范围外**　不改资产与行情模块、告警外发通道、交易执行、数据库表结构或凭据。不补发历史通知，不自动操作仓位。替身浏览器验收、全仓检查与发布由主会话集成后执行。

### 实现与验收口径

- `meta:pt_scan_cursor` 同时记录扫描区块、按交易哈希去重的已知买量与区块时间、缺时间交易的最迟离窗时间、缺口截止时间和单笔已报集合。区块时间在闭区间 `[当前时间 − 300 秒, 当前时间]` 内才计量。已知交易最多保留 4,000 笔，缺时间交易逐笔保留 50 笔，溢出或扫描截断时保留缺口。重启先恢复未过期条目，增量扫描成功前仅显示已知下限或暂不可用。旧版游标从上次可靠保存时间起等待五分钟，无法确定游标时从启动时起算。
- 窗口有缺口时已知下限仍可触发，低量不能触发恢复。写入失败后按旧游标重扫，重新武装写入成功后才可发恢复通知。外部通知入队与本地 SQLite 不共用事务，入队后若去重记录写入失败并在重试成功前退出，仍可能重复提醒。
- 平台标记价、盘口、最新成交、资金费各用原字段时间。DefiLlama 使用币种时间戳，无独立时间的公开行情用该次请求开始时间。价格有效期至多 180 秒，资金费 300 秒。各所未平仓量返回后再次校验，若首选报价在等待期间过期，就按原顺序选下一条有效报价。分场所校验时间，`sources.price.at` 对应选中价格，`sources.funding.at` 对应最新有效费率。无有效报价时现价及依赖现价的估值为空。资金费缺失不影响对冲计算。
- 已配置账户的永续持仓范围均须为 `live`，以最早的 `fetchedAt` 判龄，满 90 秒失效。仓位最后变动时间、响应生成时间和页面重读均不续期。读取失败后旧报价或旧持仓缓存不能单独恢复建议。只有明确无自动持仓来源时才仅使用手动登记。资产实时持仓未覆盖的 Gate、Bitget 等场所需手动登记。自动持仓不完整、数量无法换算或本地手动记录读取失败均暂停建议。页面按服务端快照时间加本地经过时间复核，不用浏览器时间直接比较服务端时间。
- 未导入资产、已导入但没有钱包、钱包读取失败时，个人奖励预测与各规模情景不出数。仅在钱包已配置且余额与奖励均成功读取时，数值零才参与建议计算。
- 启动读取告警状态失败时暂停基线写入和规则判定，后续轮询重读成功再继续。关闭重开有未解除告警或窗口证据时从新基线起保守等待五分钟，单笔已报集合可容纳一轮最大扫描加重试。PT 链头缺失、时间在未来、超过 180 秒或高度回退时暂停恢复，待后续有效增量补扫。链头时效独立于 Cap 整点资格。
- Lighter 报价和资金费可各自失败。页面在价格过期时同步撤下依赖该价格的估值、情景盈亏和手动浮盈亏。轮询数据一经解析就登记快照时间，刷新、保存和删除应答早于此时间时丢弃，同毫秒顺序不明时补读一次。判龄沿用已观察到的服务器与本机最大时间差，迟到的应答不能让已过期的持仓重新可用。

## YT 到期倒计时进度条（2026-12-17，R1，回滚版本 `v0.295.0`）

- 页面顶部 KPI 上方新增全宽「YT 到期进度」卡片（原生 `<progress>`，零内联 `style=`），按服务端同步时钟（`sourceNow`）相对起息时间（`2026-11-26 09:00 UTC`）至到期时间（`2027-03-18 00:00 UTC`）实时展示已过/剩余百分比、已过/总天数与距到期剩余时长（天/小时/分钟），并覆盖活动未开始与已到期状态。
- 仅改动 `web/src/{cap-yt-form.ts,CapYtPage.tsx,styles.css}` 与 `web/test/cap-yt-form.test.mjs`、`web/browser/cap-yt.test.mjs`，不改后端接口、配置或数据库结构；回滚到 `v0.295.0` 无需迁移。

## 四分区子路由布局重构（2026-12-18，R2，回滚版本 `v0.319.1`）

将原单页堆叠的 11 个面板重构为「顶部持久总览 + 4 个 URL 哈希分区子路由」，减少首屏视觉干扰与按需停用离页轮询，零后端接口、数据库结构、凭据或实盘下单改动。

- **URL 子路由与外壳集成**：新增 `#/cap-yt`（仓位与收益）、`#/cap-yt/hedge`（对冲方案与空单）、`#/cap-yt/market`（全网与市场）、`#/cap-yt/alerts`（告警与配置），未知子路径回落总览驾驶舱；`web/src/route-parse.ts` 仅做 `import type { CapYtTab }` 保持首页 `index` 分块零额外体积，`TerminalShell` 与 `workspace-nav.ts` 自动按单模块去重顶部已开页签并记忆子路由。
- **顶部持久框架**：紧凑页头将 10 项数据源健康胶囊收敛为单一「数据源 X/Y 状态」折叠抽屉按钮（支持 `Escape` 关闭，`unconfigured` 自动持仓在过期或首轮同步前如实透出异常/同步中）；将「YT 到期进度」与「`$65M` 扩容门槛进度」合并为单行双原生 `<progress>` 细条（零内联 `style=`）；保留 4 张核心 KPI 卡与 4 分区导航条（仅在方案有效时于 KPI #4 与对冲页签展示建议加空/减空/已到位徽标）。
- **四分区职责与按需轮询**：
  - `仓位与收益`（`#/cap-yt`）：6 格市场速览条、稀释与 `$CAP` 价格情景矩阵、按钱包仓位与投入成本（USDC）行内编辑表；首屏不轮询 `/api/cap-yt/history` 与 `/api/cap-yt/alerts`。
  - `对冲方案与空单`（`#/cap-yt/hedge`）：建议对冲区重构为单行参数条、3 列「核心对冲结论卡」与原地分段子表切换（`日期对冲节奏表` / `时间 × 价格双维度表` ↔ `币价压力表`）；下方两栏为「已对冲空单明细」（默认折叠手动对冲表单、仅在持仓与本地库均可靠且有空单时展示 `tfoot` 合计行）与「多所 CAP 永续资金费率」。
  - `全网与市场`（`#/cap-yt/market`）：Pendle 市场参数与全网活动指标双栏卡片、切入本页签才轮询的 `SvgPlot` 历史曲线（切离即停）与 Morpho Blue 借贷池表。
  - `告警与配置`（`#/cap-yt/alerts`）：飞书监控告警面板直展（3 组分类阈值 `<fieldset>` + 触发历史），连同完整 10 源健康明细与主网合约说明；`alertsRes`（`enabled: tab === 'alerts'`）、写操作并发锁、代次序号与 L089 编辑器状态托管在父页 `CapYtPage`，切离即停 15 秒轮询、切回保留未保存草稿与在途保存锁定态，写成功后无条件 `commit` 中止在途旧 GET 且通过单调修订号防止低版本 GET 回滚。
- **R3 时效保护与样式**：`capYtDisplayAt` 补全价格过期时聚合 `hedgedUnrealizedPnlUsd`（含手动单时）与 `lockedCapValueUsd`（缺均价时）清空；价格失效、自动持仓过期、本地库降级或空钱包时，KPI #4 动作、对冲页签徽标、建议方案与空单合计行同步撤下。专属样式收敛于 `web/src/cap-yt/cap-yt.css`（全用 `tokens.css` 令牌、零 `!important`、零内联 `style=`，修复与 `aster.css` 表单/表格层叠特异性）。
- **文件与回滚**：改动 `web/src/cap-yt/{CapYtPage.tsx,CapYtHedgePlanPanel.tsx,CapYtAlertsPanel.tsx,cap-yt-form.ts,cap-yt-hedge-plan.ts,cap-yt.css}`、`web/src/{route-parse.ts,App.tsx}`、`test/{web,workspace-nav}.test.ts`、`web/test/{cap-yt-form,cap-yt-hedge-plan}.test.mjs`、`web/browser/cap-yt.test.mjs`。独立审查记录见 [2026-12-18-cap-yt-layout.md](reviews/2026-12-18-cap-yt-layout.md)。回滚至 **`v0.319.1`**（`1d876cab`）无需数据或配置迁移，旧版页面忽略子路由并正常读取现有 `cap-yt.sqlite` 与 `localStorage`。

## 快照刷新失败可见性与未平仓量独立时效（#235，2026-12-19，R2）

- **未平仓量独立时效与源时间戳（`src/cap-yt/model.ts`、`src/cap-yt/clients.ts`）**：
  - `model.ts` 导出 `CAP_YT_OI_MAX_AGE_MS = 300_000`，为 `CapYtFundingVenueView` 新增可选 `openInterestAt?: number | null`。`capYtVenueAt` 仅按 `openInterestAt` 判定 `openInterestUsd` 是否在 300 秒有效期内，不再回退到行级 `updatedAt`；价格或资金费率刷新不会为旧 OI 续期，超期即清空为 `null`，有效期内合法 `0` 保持为 `0` 不误判为缺失。
  - `clients.ts` 在每次 OI 请求前记录请求时刻，并通过 `resolveSingleOi` 将直接美元 OI 锚定到 OI 源时间、张数×标记价 OI 锚定到 `Math.min(oi.at, markAt)`，`mergePublicVenue` 与 Variational 路径同步保持 `openInterestAt` 严格来自 OI 源。
- **失败/超期后的单调恢复（`src/cap-yt/feed.ts`）**：
  - `feed.ts` 按场所维护 `oiTrackByVenue`：当 OI 采集失败或超期时清空旧 OI，之后仅接受时间戳严格更新（`openInterestAt > prev.at`）的新读数，避免上游或本地缓存重放旧值重新混入覆盖统计。
- **前端失败横幅与有效覆盖合计（`web/src/cap-yt/cap-yt-form.ts`、`web/src/cap-yt/CapYtPage.tsx`）**：
  - `cap-yt-form.ts` 新增纯函数 `summarizeCapYtFundingOi`，仅汇总未过期且有限非负的 `openInterestUsd`（保留合法 `0` 计入有效覆盖），同时计算已过期淘汰的场所数量 `expiredCount`。
  - `CapYtPage.tsx` 通过 `readFailure(snapRes)` 识别保留旧快照时的刷新失败（如 503、超时、断网），将其计入 `summarizeCapYtHealth` 并在页顶渲染带原因与「立即重试」按钮的 `<Callout tone="error">` 失败横幅；资金费率与持仓量表改用 `summarizeCapYtFundingOi`，有效覆盖家数归零时撤下合计行 `tfoot`，存在超期淘汰时显式提示已从覆盖与合计中剔除。
- **验证与回滚**：
  - 覆盖 `test/cap-yt.test.ts`、`web/test/cap-yt-form.test.mjs` 与无头 Chrome `web/browser/cap-yt.test.mjs`（验证 `200 → 503 失败横幅 → 超过 300 秒旧 OI 淘汰与覆盖/合计撤下 → 200 恢复`）。
  - 无表结构、配置或既有接口破坏性变更，可无损回滚至 `v0.326.0`（基线 `302113eb`；合并到 `v0.326.1` 后亦可直接回滚至 `v0.326.1`）。

## 审计二批 P1 轮询时效、Morpho/采样一致性与前端防重入修复（2026-12-19，R2）

- **空闲轮询周期收紧（`src/cap-yt/feed.ts`）**：`CAP_YT_IDLE_POLL_MS` 由 `300_000` 调整为 `150_000`（严格小于 `180_000` 陈旧阈值并在 `loop()` 中扣除本轮耗时），消除无人查看页面时每 5 分钟稳定 120 秒过期导致 `capRewards()` 返回 `null` 漏更资产的缺口。
- **Morpho 源健康与告警守卫（`src/cap-yt/{feed,clients,alerts,model}.ts`）**：`onchainMorphoCore` 补 `!badBlock` 门控；GraphQL 降级/冷却时在 `clients.ts` 与 `feed.ts` 保留错误文本且以 `overlayOnchainCore` 保留既有已发现多池（不以单池覆写多池）；RPC 与 GraphQL 双失败时严格置 `ok: false` 且不推进 `at`；`capYtSourcesAt` 补齐 `pendle` 与 `morpho` 过期判定；`alerts.ts` 为 `morpho_new_market` 与 `morpho_liquidity_active` 补齐源健康守卫（GraphQL 降级时仅评估链上实时核心池）。
- **采样防覆盖与 Pendle 失效清空（`src/cap-yt/{feed,store,model}.ts`、`web/src/cap-yt/cap-yt-form.ts`）**：`feed.ts` 对本轮失败的数据源向 `cap_yt_samples` 传 `null`，`store.ts` 改用 `COALESCE(excluded.*, cap_yt_samples.*)` 防止同 5 分钟桶内瞬断擦空已有有效价；`model.ts` 与 `capYtDisplayAt` 按 `sources.pendle.ok` 同步清空失效的 `ytPriceUsd`、`underlyingApy` 及依赖估值。
- **永续资金费周期与同源择优（`src/cap-yt/clients.ts`）**：Gate 合约规格拉取失败时 `intervalHours` 与年化保持 `null`（不再硬猜 `4h`）；`mergePublicVenue` 对 `(fundingRatePeriod, intervalHours, fundingAnnualizedPct, fundingAt)` 同源原子择优，禁止将平台 1h 费率与公开 8h 周期混拼导致 8× 偏差。
- **前端写操作同步防重入（`web/src/cap-yt/CapYtPage.tsx`）**：为 `handleRefresh`、`handleSaveCost`、`handleSaveHedge`、`handleDeleteHedge` 补齐同步 `useRef` 锁（含保存/删除互斥），阻止同帧双击并发新建重复手动空单。
- **验证与回滚**：覆盖 `test/cap-yt.test.ts`、`test/cap-yt-alerts.test.ts`、`web/test/cap-yt-form.test.mjs` 与无头 Chrome `web/browser/cap-yt.test.mjs`。无库表或配置迁移，可无损回滚至 `v0.327.0` / `v0.326.1`。

## Morpho REST Read API 迁移与链上核心池 IRM 补齐（2026-12-19，R2，回滚版本 `v0.328.2`）

- **背景与根因**：原 `src/cap-yt/clients.ts` 向即将于 `2027-01-31` 退役的旧 GraphQL 端点（`blue-api.morpho.org/graphql`）查询不存在的 `Market.oracleAddress` 字段导致持续 HTTP 400；`v0.328.2` 修复降级留错后在页面显露为“Morpho API 降级”。
- **实际改动**：
  - 接入共享零依赖客户端 `src/eth/morpho-rest.ts`（`GET https://api.morpho.org/v0/blue/markets`、`.../state`、`GET /v0/tokens/...` 与 `.../price`），复用 `src/apyx/abi.ts` 的 `AdaptiveCurveIrm` 离线复利公式计算借/存 APY，支持 `listed=true` 双流判定、游标防停滞、429 队列短路与 `Retry-After` 冷却、代币精度不猜测与 404 价格 5 分钟负缓存。
  - `src/cap-yt/clients.ts` 在同块 Multicall3 补入 `AdaptiveCurveIrm.rateAtTarget(coreId)`（slot `[4]`），纯链上降级时核心池仍具备实时 `borrowApy` / `supplyApy`（若该槽失败则优雅回退 `null`，不影响余额解码）。
  - 市场来源枚举与字段切换为 `'onchain' | 'rest' | 'onchain_rest'` 与 `discoveryComplete`，告警来源标签统一为 `Morpho REST`。
- **回滚版本**：**`v0.328.2`**（基线提交 `5a4372a7`），无 SQLite schema、配置或实盘执行路径变更，可无损回滚。

## Upbit 盘口与成交时间（2026-12-24，R2）

健康卡用 KRW-CAP 盘口自身的 `timestamp` 和请求开始时间中较早者，最长有效 180 秒。采样失败后须有更新的盘口与采样时间才恢复。盘口时间缺失、异常、回退、过期或接口失败分别提示，保留原有限流和冷却。采集不依赖浏览器发起外网请求。

KRW-CAP 与 KRW-USDT 两份行情按各自时间判定，取请求开始、行情时间与可用的最近成交时间（`trade_timestamp`）中较早者。成交行情陈旧时撤下相关价格、成交量及溢价，保留新鲜盘口。汇率陈旧时仍可查看韩元报价和 CAP 深度，不使用失效的美元折算和相关告警。参考价独立切换，服务端缓存和页面在相同的时效边界撤下旧值。字段口径见 Upbit [行情](https://docs.upbit.com/kr/reference/list-tickers)和[盘口](https://docs.upbit.com/kr/reference/list-orderbooks)。

无配置与数据库迁移。回滚至 v0.370.0 后成交清淡时可能再次提示等待盘口采样。[验收与审查](reviews/2026-12-24-overview-upbit.md)

## CAP 主力充币进度、待充库存与 Upbit 盘面监控（2026-12-22，R2，回滚版本 `v0.352.5`）

- **范围与入口**：在 `#/cap-yt` 新增第 5 个 URL 子路由 **`#/cap-yt/dump`**（「主力与盘面」），实时监控 `$CAP`（`0x99991c6AAbba5a096f24f250b73580F5179b9999`）主力集群向 Upbit 充币进度、链上待充库存、Bybit 滞留估算、Upbit 现货盘面微观结构（折溢价、买卖深度、24h 成交量）及 8 类（9 项阈值字段）飞书 Card 2.0 异动告警。纯只读监控与告警增量，零下单、零凭据改动、零 `cap-yt.sqlite` 表结构迁移、零 `install.sh` / systemd 改动。
- **隐私与前后端隔离**：
  - 服务端追踪注册表 `src/cap-yt/dump-registry.ts` 仅由服务端导入（前端 `web/src/**` 与构建产物 `web/dist/**` 严禁引用），全部 11 个追踪钱包（8 个核心集群仓 + Bithumb 专用通道 `0x01f9…0a43` + Upbit 热钱包 `0xbda4…cc6e` + 同期 Bybit 提币观察仓 `0x7a84…f6ee`）、8 条已知 Upbit 充值通道与 Bybit 充值地址均在服务端脱敏为短标签（`addrShort`）或不可逆哈希标签；
  - API 快照、只读令牌投影（`readTokenCapYtView`）、SQLite `cap_yt_alert_state`、飞书卡片与错误文案严禁泄露完整 42 位以太坊地址或 64 位交易哈希。
- **数据源、轮询与时效**：
  - **Upbit 现货公开行情**：`GET https://api.upbit.com/v1/ticker?markets=KRW-CAP,KRW-USDT` 与 `GET https://api.upbit.com/v1/orderbook?markets=KRW-CAP`（6 秒超时、独立限流/地域冷却），以 `KRW-USDT` 实时汇率折算 USD；`fetchedAt` 锚定请求发起时刻 `t0`，`sources.upbit.at` 取 `Math.min(fetchedAt, exchangeTimestamp)`；按 Upbit `orderbook` 前 30 档计算 `±2%` 买卖盘深度，覆盖不足 `±2%` 时标记 `bid2Complete / ask2Complete = false` 并在页面以 `≥` 提示下限；
  - **链上余额与 Gas**：复用同块 Multicall3 读取 11 个追踪钱包的 `$CAP` 余额与原生 ETH 余额（供 Gas 激活监控）；单钱包读取失败不沿用旧缓存，RPC 不可用或超过 180 秒陈旧时前后端（`expireDumpMonitorAt`）同步清空余额与待充汇总；
  - **有界增量 `$CAP` `Transfer` 扫描**：冷启动以已核验区块 `#26680988`（2026-12-21T19:55:50Z，基线已充 `9.84M CAP` / 10 笔 / 1 条通道）为锚点；每轮最多推进 3 段 × 40 块（单轮最大追赶 7,200 块，超限标记 `gap_detected` 并跳扫，历史账本标记 `ledgerComplete = false`）；暴跌放量期若 40 块返回日志超限（条数上限、HTTP 413、`response_limit` 或 JSON-RPC 跨度/体积超限），在不触发限流冷却与不误伤限流报错的前提下在总预算内有界二分缩小块跨度；
  - **两跳归因与多钱包拆分**：外部未知地址直充 8 条已知 Upbit 通道计入本轮充币与多钱包窗口；追踪钱包转至未知中转地址再归集到 Upbit 热钱包时按 FIFO 分批扣减并生成确定性子 `eventId`，追赶期首跳缺区块时间时保留 `timeKnown = false` 并退化为区块跨度匹配；60 分钟多钱包窗口完整性（`splitWindowIncompleteUntil`）与历史账本断层解耦，缺口或未知块时间 60 分钟后可正常恢复重武装。
- **持久化与飞书告警（9 项配置字段 / 8 类规则）**：
  - 复用既有 `cap_yt_alert_state` 表新增 3 个 JSON 元数据键：`meta:cap_dump_cursor`（扫描游标、账本、近 40 条异动、60 分钟拆分窗、待匹配两跳与上限 20 条的跨重启补发事件队列）、`meta:cap_dump_eth_gas`（6 个观察仓 ETH Gas 补给基线）与 `meta:cap_dump_market_window`（15 分钟买盘深度峰值与固定优先级价格滑窗）；写入失败保留脏标下轮重试；
  - 在 `cap_yt_alert_config` 新增 9 项阈值字段（默认激活规则由 6 项增至 15 项）：`dumpUpbitDepositTxMinCap`（默认 `500,000 CAP`）、`dumpUpbitRoundTotalMinCap`（默认 `15,000,000 CAP`，上调阈值时清空冷却即刻重武装）、`dumpSafeOutflowMinCap`（默认 `1,000,000 CAP`）、`dumpEthGasFundedEnabled`（默认开启）、`dumpMultiWalletSplitMin`（默认 `3` 仓）、`dumpUpbitBidWallMinUsd`（默认 `$80,000`）、`dumpUpbitBidWallDropPct`（默认 `40%`，旧峰值滑出 15 分钟窗口后自动恢复）、`dumpHighFundingAnnPct`（默认 `60%`）与 `dumpNegativePremiumPct`（默认 `1.5%`）；
  - 旧版 12 键 `cap_yt_alert_config` 升级时无损补齐 9 项默认值且不重置 `enabled`；回滚后旧版依赖 `allowUnknown: true` 静默忽略新增字段。
- **文件与审查**：
  - 新增：`src/cap-yt/{dump-model,dump-registry,dump-alerts}.ts`、`web/src/cap-yt/CapYtDumpPanel.tsx`、`test/cap-yt-dump.test.ts`；
  - 修改：`src/cap-yt/{contracts,model,clients,alerts,feed}.ts`、`src/read-projections.ts`、`web/src/route-parse.ts`、`web/src/cap-yt/{CapYtPage.tsx,CapYtAlertsPanel.tsx,cap-yt-form.ts,cap-yt-alerts-form.ts,cap-yt.css}`、`scripts/dev-cap-yt.ts`、`test/{cap-yt-alerts,web,workspace-nav}.test.ts`、`web/test/{cap-yt-form,cap-yt-alerts-form}.test.mjs`、`web/browser/cap-yt.test.mjs`；
  - 独立审查记录见 [2026-12-22-cap-yt-upbit-monitor.md](reviews/2026-12-22-cap-yt-upbit-monitor.md)。
- **回滚版本**：**`v0.352.5`**（基线提交 `77d6eeaf`，已核实正式版与 8 项签名附件完整）；回滚无需数据库或配置迁移。

## 自动空单源失效门控对冲汇总与情景净盈亏（2026-12-27，R2，回滚版本 `v0.392.1`）

- **自动空单完整性门控（`src/cap-yt/model.ts`）**：`buildCapYtSnapshot` 在 `!sources.positions.ok || input.positionsStatus === 'unavailable'` 时剔除 `source === 'asset'` 自动空单行，并将依赖自动空单完整性的 `hedge.coverageAccruedPct`、`hedge.coverageExpectedPct`、`hedge.netUnhedgedCap`、`hedge.lockedCapValueUsd` 及 `scenarios[*].hedgedNetPnlUsd` 统一置为 `null`（明确 `unconfigured` 且 `sources.positions.ok` 时仍按手动空单正常计算），保持视图字段类型完全兼容。
- **验证与回滚**：覆盖 `test/research-quant-audit-fixes.test.ts` 与 `test/cap-yt*.test.ts`。零库表或配置变更，可无损回滚至 `v0.392.1`（兼容 `v0.391.2`）。
