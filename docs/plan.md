# 统一交易平台：实施方案 v1.0

2026-11-12 用户决定：统一交易平台改在独立仓库建设。第一阶段只做两项核心功能并接真实账户：

1. ASTER 配对的保证金平衡划转；
2. ASTER 配对的 ADL 应急处理。

这两项连同双边错价 GTX 拆单已在 v0.244.0 整体下线（[pair-removal.md](pair-removal.md)，回退基线 v0.243.1），下面第 1–7 节里关于配对的内容只作第一阶段的记录。

其他功能（原油双腿、ANT、期权、Aero 等）以后按需在本仓库逐个验证接入，第一阶段不接线。2026-11-13 起原油双腿作为第二个模块接入（[oil.md](oil.md)），只在 `config.json` 配置了 `oil` 时启用；未配置时服务仍只服务 ASTER。同日期权 Greeks 作为第三个模块接入（[options.md](options.md)），只在配置了 `options` 时启用。各模块的页面统一按 [frontend.md](frontend.md)《页面开发规则》开发。

2026-11-13 用户决定：工作台原有的各模块都要在本仓库里具备，不在工作台上替换。行情监控按 [monitor.md](monitor.md)、资产账本按 [asset.md](asset.md) 分批接入，各自只在 `config.json` 配置了 `monitor`、`asset` 时启用；期权由另一条线接入。其余模块接入前同样先写方案文档。

2026-11-13 用户决定：新增模块的启用与数据迁移一律做进设置页「从工作台导入」面板及其命令行，不要求用户手改 `config.json`（手写配置只作备选）。原油执行账户、期权账户、行情监控、资产账本都已按此接入，做法见 [module-import.md](module-import.md)。

2026-11-15 用户决定：页面导航照工作台统一平台方案第 2 节按工作区组织（总览与资产、市场与机会、交易中心、策略与风险、期权、链上、研究室、系统），新页面登记所属工作区，做法见 [frontend.md](frontend.md)《导航按工作区组织》。

## 当前状态（v0.392.2）

| 模块 | 配置键 | 首发版本 | 现状 | 文档 |
| --- | --- | --- | --- | --- |
| 原油双腿 | `oil` | v0.8.0 | 第一批（O1a–O1d）完成，实盘开仓、平仓各两笔；价差自动规则 O2（v0.18.0 观察、v0.22.0 实盘）；O3 Binance 本地追价、追价界限与分批（v0.26.0，未实盘）；O4 盈亏、资金费与平仓账本（v0.28.0，只读）；O5 OKX 执行（v0.56.0，原油与海力士，未实盘）；O6 四腿（v0.58.0，未实盘）；O7 盘口优先用行情监控推送（v0.59.0）；O8 对冲腿本地追价（v0.65.0，未实盘） | [oil.md](oil.md) |
| 海力士双腿 | `oil`（共用） | v0.49.0 | H1 同所 ADR/正股等金额与跨所同合约，与原油共用执行账户与执行器；H2（v0.52.0）两腿名义平衡读数、告警与一键单腿调平；H3（v0.53.0）分批与价差自动规则；OKX 执行随 O5（v0.56.0）；未实盘，自动调平、盈亏后置 | [hynix.md](hynix.md) |
| 金油双腿 | `oil`（共用） | v0.74.0 | G1 同所 XAU 对 CL/BZ 等金额、跨所 XAU，与原油共用执行账户与执行器，任务按全部腿判定品种；未实盘，自动规则、名义平衡、四腿、盈亏后置 | [goldoil.md](goldoil.md) |
| 原生跨所套利与交易账户 | `oil` / 页面独立账户（`#/native-accounts`） | v0.144.0（独立账户页 v0.269.0） | 支持 Binance、Bybit、OKX、Variational、Hyperliquid（主盘与 `xyz:`）、Aster、Bitget、Gate、Lighter、Lighter RH 等多所手动/自动规则、金额梯度（v0.271.0）、1:1 股票/ETF 永续、资金费开平条件（v0.292.0）与持仓归属；按价差持续等待的分时开平仓（v0.308.0）、可成交深度与价差保护（v0.337.0）、六个 DEX 自动资金费（v0.386.0）；交易账户集中管理于 `#/native-accounts`，多所真实账户首次开平仓仍待实测 | [native-spread.md](native-spread.md) |
| CrossEx 跨所双腿 | `crossExKoru`（默认开启；旧 `crossex` 已于 v0.214.0 移除） | v0.303.0 | 独立全仓模块（`#/crossex`，`crossex-koru.sqlite`）。Gate RPI 挂单与增量对冲（v0.307.0）、一键平衡（v0.314.0）、通用双腿组合（v0.329.0）、原生 ADL 监测与只减对侧（v0.352.0，重启后复核 v0.361.0）、同账户多配对与多组合并发（v0.392.0）。KORU 已实盘运行，其余核验项见 [live-results.md](live-results.md) | [crossex.md](crossex.md) |
| DEX 价差（原 Var / Lighter 价差回归） | `varLighter`（默认开启，支持 `false`；遗留 `"external"` 折算为 `false`） | v0.80.0（v0.88.0 推广两腿、v0.90.0 独立 `dex` 进程） | 覆盖 Var、Lighter 主网、Lighter RH、Entropy、XYZ 等多场所价差采集、逐笔录制（含 Binance/Arcus 参考腿）、自适应套利、预测挂单（Maker）、下单测速、单边剥头皮与返佣对账凭证；三所 ALO 双边挂单（v0.386.0，临发重验与查无归档修复 v0.392.2）。实盘总开关默认关闭，开启须用户单独授权 | [varlighter.md](varlighter.md)、[dexspread.md](dexspread.md) |
| 除息套利 | 无（页面常驻只读，实盘显式启用，`exdiv-arb.sqlite`） | v0.257.0（KORU/EWY 自动调仓 v0.302.0） | 路径 A（杠杆 ETF+正股）、路径 B（站内多空双空）、路径 C（Hyperliquid `xyz:`+Binance 1:1）机会监控、Shadow 模拟盘、双腿实盘与 KORU/EWY 仅 EWY 侧美股收盘前自动/手动单腿调仓；Bitget 跨所四腿（v0.368.0，并行开平 v0.378.0），取代原单所 OKX KORU 方案（v0.355.0） | [exdiv-arb.md](exdiv-arb.md) |
| 期权 Greeks | `options`（及 Deribit IV 监控） | v0.11.0（M50 v0.99.0、M50+BTC 永续 v0.137.0） | G1/G2a–G2c、Deribit IV 监控、AI 方案与 M50 均线择边/同开 BTC 永续已发布；G1d 与 M50 实盘待用户实测 | [options.md](options.md) |
| 资金费组合 | 无（页面开关，参数在 `fundingbook.sqlite`） | v0.105.0 | P1：多所多账户资金费套利的只读规划器与模拟盘（已结算资金费、安全距离求解与路径规划），默认不启用，不读账户、不下单；真实账户读取与执行后置 | [fundingbook.md](fundingbook.md) |
| 跨所资金费套利监控 | 无（命令行入口默认启用，`funding-arb.sqlite`） | v0.288.0（回补诊断 v0.300.0） | 全市场 12 所任意两腿稳定度、已结算优先净年化、开平仓基差、深度复核、自选跟踪、飞书 Card 2.0 告警与原生跨所一键带入；原生 4/6/8 腿求解器（v0.390.0），只求解不下单 | [funding-arb.md](funding-arb.md) |
| MEV 套利 | `mev` | v0.84.0（Base V1）；v0.209.0（以太坊主网 PBS V2） | 同链 DEX 原子套利，已扩展至以太坊主网 PBS、二期订单流与本地托管/远端节点 Worker 双平面，支持页面启用向导与 `--set-mev`；未实盘 | [mev.md](mev.md) |
| 链上折价套利 | `monitor.perpetual`（共用） | v0.96.0 | Gate、OKX、Binance 和 Bitget 使用资产账本实际充值地址模拟转账，按收款地址余额增量核算现货及永续净收益；Binance、Bitget 优先使用 WebSocket 行情 | [chain-arb.md](chain-arb.md) |
| Apyx 监控、CoW Swap 与闪电循环贷 | 无（命令行入口默认启用，`apyx.sqlite` / `apyx-exec.sqlite`） | v0.182.0（监控）、v0.185.0（CoW 实盘）、v0.198.0（闪电循环贷） | 以太坊主网 `apxUSD`/`apyUSD`、Curve/Morpho 与 24/7 理论 CR 监控，通用无特征代理金库（冷热分权/Safe 签名）、CoW 限价单 + Binance `STRCUSDT` 自动对冲及 Morpho 单块闪电循环贷；apyUSD 循环贷主网小额试单入口（v0.325.0）；主网小额闭环待实测 | [apyx.md](apyx.md) |
| Cap Pendle `YT-stcUSD` 监控 | 无（命令行入口默认启用） | v0.255.0（建议对冲；已领底息与锁定盈亏（v0.369.0）、持有临界条件（v0.380.0）压力表 v0.284.0） | 复用资产 EVM 钱包与交易所 CAP 空单，直读链上 YT 余额与官方累计 `$CAP`、测算到期稀释、对冲覆盖、资金费率与 CAP 暴涨容错建议对冲 | [cap-yt.md](cap-yt.md) |
| 行情监控（含公开资金费率排行） | `monitor` | v0.12.0（资金费率排行 v0.166.0） | 覆盖 M-1 至 M-5f（Anthropic、原油、海力士溢价、金油比 M-2f、多所对比、已结算资金费、技术指标、合约价差、质量采样、持仓跟踪、EQN 异动行情页签及 `market` 独立进程公开资金费率排行）；M-2f 与 Var 自动续期仍待实测 | [monitor.md](monitor.md)、[funding-ranking.md](funding-ranking.md) |
| EQN 快讯与异动行情 | `news`（默认开启，`"news": false` 关闭） | v0.72.0 | 服务端常驻 EQN WebSocket 接收快讯主频道（`#/news`）及四类异动频道（并入行情监控「异动行情」页签），纯只读 | [news.md](news.md) |
| Var 标的筛选 | `varScreener`（默认开启，`"varScreener": false` 关闭） | v0.149.0 | OI 与点差双低扫描、WS 实时状态与标记价、历史资金费稳定性与点差回本（`var-screener.sqlite`），支持一键带入原生跨所 | [var-screener.md](var-screener.md) |
| 币种阶段与见顶见底研判 | 无（命令行入口默认启用，`token-regime.sqlite`） | v0.267.0 | 纯只读研判与告警模块：复用 11 所永续行情与公开批量 REST 跑全市场初筛雷达，深度观察池（上限 20 币）四维采样、6 阶段可解释状态机、三联同步叠图复盘与 `monitorRobot` 飞书 Card 2.0 告警 | [token-regime.md](token-regime.md) |
| 资产账本与持仓 | `asset` | v0.12.0（EVM 扫描 v0.247.0、双线对照 v0.291.0） | A-1 至 A-6 完成（多所连接与同步、DEX 价差账户并入去重、EVM 钱包 Zerion 扫描、持仓页、成交标记、走势双线对照与每日盈亏柱图），A14 不迁移 | [asset.md](asset.md) |
| AI 每日汇报 | 无（常驻入口，`daily-report.sqlite`） | v0.211.0 | 复用无头 `agy` 运行器与独立飞书日报机器人（严禁复用告警/摘要机器人），聚合资产净值日变动、系统健康与各策略只读摘要、昨日 Delta 与飞书卡片 2.0 留档 | [daily-report.md](daily-report.md) |
| 飞书告警开关 | 无（页面开关，存在 `notify.sqlite`） | v0.154.0 | 系统工作区「飞书告警」页按类别开关无独立页面设置的飞书通知；关闭后仅写日志，重开不补发；值班治理、备用通道与重启合并（v0.309.0） | [feishu-alerts.md](feishu-alerts.md) |
| CrowdSec 拦截统计 | 无（系统组常驻只读入口） | v0.273.0（封禁与告警明细 v0.275.0） | 独立只读定时器采集本机 CrowdSec 库防火墙汇总、近 20 条活跃封禁与 24h 告警明细，执行服务按需读快照 | [crowdsec.md](crowdsec.md) |
| 只读 MCP 接入 | 无（设置页只读接口令牌） | v0.69.0 | 面向只读排查的 MCP 工具集与脱敏令牌机制（禁止写操作与外网写请求），真实服务器联调仍待实测 | [mcp.md](mcp.md) |
| 总览驾驶舱与全局急停 | 无（内建） | v0.311.0 | 跨策略敞口聚合、平台风险等级与一键急停；Gate 双池保证金（v0.326.0）。平台级当日亏损熔断（v0.401.0） | [global-risk.md](global-risk.md) |
| 共享账户占用与名义额度（L205） | `disabledModules` 可关 | v0.311.0 | 同账户、同标的的跨策略占用仲裁；名义上限未设置时不限额，目前只有接口、没有页面表单 | [l205-arbiter.md](l205-arbiter.md) |
| 绩效归因与执行质量 | `disabledModules` 可关 | v0.312.0 | 按策略归因、组合绩效与执行质量；外部与链上套利自动增量同步（v0.338.0）、跨期成本重放（v0.381.0） | [analytics.md](analytics.md) |
| 离线录制与回放 | `disabledModules` 可关 | v0.312.0 | 统一行情录制、确定性回放与多策略模拟，不下单 | [replay-sim.md](replay-sim.md) |
| 登录安全与高危二次验证 | 无（设置页启用） | v0.311.0 | 2FA、防爆破、高危写入二次验证、哈希链审计；全部生产写入口门禁（v0.383.0） | [security-audit.md](security-audit.md) |
| 自动备份与恢复演练 | 安装参数 `--enable-backup` | v0.309.0 | 定时备份、校验与恢复演练，状态与失败告警（v0.383.0）；默认不启用，由用户在服务器执行 | [backup.md](backup.md) |
| 系统在线更新与发布验签 | 无（侧栏固定按钮 + root 更新助手） | v0.51.0（发布与安装验签 v0.297.0） | 页面确认触发 `trading-platform-update.*` 执行带起始版本校验、回退预览与内置公钥签名核验的安装/回滚 | [update.md](update.md) |
| 副服务器巡检（main-watch） | `watch`（可选） | v0.47.0 | 主服务每 30 秒向副服务器推送签名心跳，副服务器断连/未就绪触发独立飞书告警 | [watch.md](watch.md) |
| 可观测性与服务器状态 | 无（内建） | v0.75.0 | 四进程崩溃兜底与 `last-crash.json` 报告、依赖巡检、`GET /api/host` 负载/事件循环延迟与读索引；时序指标、跨四服务日志检索与链路串联（v0.311.0） | [observability.md](observability.md) |
| 从工作台导入与模块开关 | `disabledModules`（模块开关） | 导入 v0.2.0/v0.3.0；开关 v0.155.0 | 设置页经 root 导入助手导入原油、期权、行情监控与资产账本，并在模块不忙时动态开关已配置模块（配对导入已于 v0.244.0 移除） | [module-import.md](module-import.md)、[module-switch.md](module-switch.md) |
| ASTER 保证金平衡、ADL 与双边拆单（已下线） | `pairs`（已下线，平滑忽略） | v0.1.0 | 已于 v0.244.0 整体下线，双边 GTX 拆单一并下线；`pairs`、`budget.adlReserve` 与三账户凭据平滑忽略，旧库表与 `aster-unwind.sqlite`/`samples.sqlite` 保留不读，回退版本 v0.243.1 | [pair-removal.md](pair-removal.md)、[archive/aster-pairs.md](archive/aster-pairs.md)、[archive/aster-unwind.md](archive/aster-unwind.md) |
| CEX 接针（已下线） | `cexWick`（已下线，平滑忽略） | v0.259.0 | 已于 v0.326.0 彻底移除（旧 `config.json`/`secrets.json`/历史库平滑忽略，路由 `#/cex-wick*` 回落总览页，回退版本 v0.325.0） | [archive/cex-wick.md](archive/cex-wick.md)、[archive/cex-wick-recording.md](archive/cex-wick-recording.md) |
| Aster 接针（已下线） | `asterWick`（已下线） | v0.180.0 | 已于 v0.259.0 下线，原替代模块 `cex-wick` 亦已于 v0.326.0 下线 | [archive/aster-wick.md](archive/aster-wick.md)、[archive/cex-wick.md](archive/cex-wick.md) |
| Ondo 挂单奖励（已移除） | `ondo`（已移除，平滑忽略） | v0.60.0 | 已于 v0.212.0 移除（旧 `config.json`/`secrets.json`/`disabledModules` 残留键平滑忽略，回退版本 v0.211.1） | 已移除 |
| XYZ–IO 迭代（已移除） | 无（已移除；遗留 `"varLighter": "external"` 折算为 `false`） | v0.276.0 | 已随独立原型机迭代彻底关停并移除，旧地址 `#/xyz-lab` 回落总览页，`/api/xyz-lab` 返回 404，安装脚本移除 `external` 待机并保留针对残留 `xyz-io-ladder.service` 的 fail-closed 防双写守卫，回退版本 v0.354.0 | [dexspread.md](dexspread.md) 第 94 节 |

页面与地址见 [frontend.md](frontend.md)《页面一览》；回退到旧版本前要做的事见 [README](../README.md)《回退到旧版本》。下面第 1–7 节是第一阶段（ASTER）的方案与记录（第 3 节的目录树已含后续模块）；配对下线后其中关于配对的内容只作历史记录，项目形态、运行形态、导入助手与页面会话等条目仍适用于整个服务。

## 1 已定决策

“接管方式”“界面”两行描述的是配对（已在 v0.244.0 下线）；现在的默认首页是「运行状态」`#/status`。

| 事项 | 决定 |
| --- | --- |
| 项目形态 | 独立 GitHub 仓库 `trading-platform`（public），自带 `install.sh`、systemd、数据目录与正式发布；与工作台在同一台服务器并行运行，互不读写对方的库 |
| 接管方式 | 按配对手动切换：用户先在工作台停止并删除该配对，再在本项目启用；启用前的检查见第 4 节。切换后由本项目独占这三个账户的划转与减仓写入。工作台单账户普通开仓不得再使用这些子账户 |
| 界面 | 总监听 `127.0.0.1`、可另外监听本机 Tailscale IP（`config.host`）的简易网页（配对状态、两账户余额、划转与 ADL 记录、启停、ADL 人工操作），access-url 链接或登录密码登录；告警走飞书 |
| 实现基础 | 以工作台 `platform/executor`（TypeScript）为底，源提交 `62b6067`。划转与 ADL 状态机、存储、单写者租约原样带入；真实 ASTER 连接器参照工作台 Python 实盘版（`modules/aster/trading`）补写 |
| 共享写者登记 | 不使用。工作台的 `execution-control.sqlite` 只服务工作台；本项目靠“切换前停用工作台配对 + 启用检查 + 本进程单写者租约”保证唯一写者。执行器原有的登记注入点保持为空 |

## 2 业务规则

（配对已在 v0.244.0 下线，见 [pair-removal.md](pair-removal.md)。）规则以下线前执行器的实现为准（原文已归档到 [archive/aster-pairs.md](archive/aster-pairs.md)），其中 ADL 的四项是 2026-11-11 用户已定的决定，与工作台 Python 版不同：

- 完成后自动结束：两账户事件标的多空总量相等即完成；有结果未知的原单时观察 10 分钟后自动关闭（Python 是保持 hold、无期限观察）。
- 时限 1800 s 只累计减仓中（active）的时间；停止后可在页面“重新开始自动减仓”（Python 计入受阻时间、停止后无出口）。
- 减仓单为只减仓市价单，单批名义上限默认 1000 USDT。
- 残差小于最小下单量记为完成（Python 一直受阻）。
- 对冲容差（2026-11-12 用户决定）：每个标的两账户合计的多空总量之差不超过较大一侧的 0.5% 即视为对冲。ADL 事件里偏差在容差内的标的不减仓、记为残差完成；超出容差的开始减仓后一直减到两侧相等（本事件或其父事件发过减仓批次的标的不再按容差提前停；双向持仓同一账户同时有多空时按各方向数量合计，容差基数随之变大）。接管检查与持仓面板的“一致”同样按此容差判断。

划转规则与 Python 一致：同一主账户下两个子账户，只划 USD1。
- 触发与金额：两侧可用余额之差严格大于门槛（默认 10）才划转，从多的一侧划到少的一侧。金额取以下几项中的最小值：差额一半、单次上限（1000）、转出侧可提额、转出侧可用减保留额。
- 保留额与冷却：保留额 = 权益 × 保留比例（0.05），冷却 30 s，最小 1。
- 结果未知不重发：nonce 过期（最后更新 + 120 s）后读一次流水，打标签结清。

第一阶段要补齐的差异：

- 绝对现金保留额（Python 的 `long_reserve`/`short_reserve`，默认 0 即关闭）：转出侧保留额取 max(权益 × 比例, 该侧固定保留额)，配置项 `longReserve`/`shortReserve`（已完成）。
- 余额与流水用各子账户自己的凭据读取；主账户只读子账户列表、发划转（与 Python 一致；“主账户直接读子账户余额”未经实测，不依赖）。
- 双向持仓模式下减仓单不带 `reduceOnly`、按 `positionSide` 减仓；单向（BOTH）才带 `reduceOnly`（与 Python 一致）。

## 3 架构

现有运行单元与目录见下文。新增策略和模块的目标边界、实施顺序与回退条件见[平台架构重构方案](architecture-refactor.md)。

[拦截统计](crowdsec.md)随系统组提供。独立定时器在存在 CrowdSec 本机默认库时采集防火墙汇总，交易执行服务仅按需读取快照。

```
trading-platform/
  src/            执行器核心（来自 platform/executor）：存储、租约、两腿任务、HTTP；
                  原型入口 main.ts 与模拟场所（划转、ADL、持仓展示已随配对下线）
  src/aster/      真实 ASTER：签名（EIP-712）、REST 客户端与推送连接、
                  交易连接器（接针在用）
  src/live/       Binance / Bybit 真实下单连接器、启动检查、金丝雀
  src/oil/        原油行情读取（两腿任务本身在执行器核心里）
  src/hynix/      海力士名义金额折算、溢价与行情读取、两腿名义平衡（计算、设置库、告警；与原油共用执行器）
  src/goldoil/    金油比计算与行情、持仓读取（与原油共用执行器）
  src/options/    期权 Greeks：客户端、期权链、策略、下单、引擎、收益、询价、状态库
  src/monitor/    行情监控：采集与存储
  src/asset/      资产账本：导入、读取、写入与锁、计算口径
  src/vendor/     复制自工作台的行情与传输文件（改动处在文件头注明）
  src/service/    服务入口：配置与密钥文件、启用检查、各模块接线、从工作台导入、
                  飞书发件箱与定时摘要、页面日志
  web/            页面（React + Vite），构建到 web/dist
  probes/lib/     探测脚本共用的签名与读取代码（ASTER 划转探测已随配对下线）
  scripts/        本地预览脚本
  deploy/         install.sh、systemd 单元、示例配置
  test/           离线测试
```

运行形态：一个 Node 24 进程（systemd 服务 `trading-platform`，系统账号同名），数据在 `/var/lib/trading-platform`，配置在 `/etc/trading-platform`，程序在 `/opt/trading-platform`。拆分部署后另有控制面（`trading-platform-control`）、公开行情（`trading-platform-market`，v0.67.0）与 DEX 价差（`trading-platform-dex`，v0.90.0，[dexspread.md](dexspread.md) 第 11 节）三个独立账户的服务。

- 配置 `config.json`：密钥文件的绝对路径 `secretsFile`、本机端口（默认 4720）、请求预算与各模块的配置块，不配置任何模块也能启动。v0.244.0 前的配对列表 `pairs` 静默接受并忽略，保留供回退。
- 密钥 `secrets.json`：每个 ASTER 账户的 `user`、`signer`、`privateKey`，以及飞书机器人 `webhook` 与签名密钥；两个凭据名不能指向同一个钱包。文件属服务账号，权限 600，最大 64 KiB；启动时校验私钥能推出 signer。
- 请求预算：ASTER 按出口 IP 计请求权重，工作台 ASTER 模块共用同一 IP 并自限每分钟 1800。`budget.limitPerMinute` 是主进程共享 ASTER 客户端的每分钟上限，默认 1200，全部按普通优先级使用，仍受出口 IP 2100 硬上限保护；用它的只剩接针（复用原油 Binance 身份时，以及接针工作线程崩溃后的撤单清理）。`budget.adlReserve` 随配对下线不再起作用，静默接受并忽略。
- 飞书：发件箱落在独立的 `notify.sqlite`，首次启动从当前事件开始（不补发历史）；单次超时 10 s、失败指数退避（最长 5 分钟）、保留 7 天，同一持续问题 30 分钟内只发一次；发送失败不影响交易。告警项：服务启动与停止（含租约丢失、处理循环连续失败）与各模块自己的告警（[feishu-alerts.md](feishu-alerts.md)）；v0.244.0 前另有 ASTER 配对的划转、保证金异常与 ADL 告警，已随配对去掉。未配置机器人时只写日志。
- 用户推送（配对下线后不再为配对子账户建立）：每个子账户一条 ASTER 用户推送（listenKey，30 分钟续期、23 小时 50 分计划重连、0.5–30 s 退避），只用来更快发现 ADL；断开时按 60 s 一次的强平历史扫描兜底。ASTER 会断开客户端长时间不发数据的连接（只回应服务端 ping 不够），所以每 30 s 发一次 `LIST_SUBSCRIPTIONS` 保活；收到过应答后 95 s 没有任何消息就判定连接已死并重连。断开日志带关闭码、错误文本与连接时长（v0.10.0）。
- 飞书定时运行摘要（v0.10.0，`src/service/summary.ts`）：照工作台 `hourly_summary.py` 的卡片，默认每 60 分钟一张，发往 `feishuScheduled`（没有时发往告警机器人）；排程存在 `notify.sqlite`，重启沿用，停机错过的周期只在启动约 2 分钟后补发一张，间隔可在设置页修改（v0.10.1，页面值优先于 config.json），也可立即发送一张，换机器人后先发一张，发送失败隔 1 分钟重试、3 次后放弃本期。
- 页面日志（v0.10.0，`src/service/service-log.ts`）：服务写到 stdout / stderr 的每一行另存一份到 `logs.sqlite`（保留 14 天，普通、问题和告警日志分别限每分钟 1200、240、120 行，清理后合计最多 5 万行），「日志」页分页读取 `/api/logs`；journal 仍是完整记录。
- （已下线）ADL 只处理已启用的配对（以及停用前仍有未结束事件的配对），历史扫描从配对启用时开始，不回看启用前。

## 4 切换与回退

（配对已在 v0.244.0 下线，见 [pair-removal.md](pair-removal.md)；导入不再提供配对，本节只作历史记录。回退到 v0.243.1 后旧版本照旧登记停用的配对。）

切换一个配对：

1. 在页面「设置」→「从工作台导入配对」里读取工作台、勾选并导入（等价的命令行是 `sudo bash install.sh --import-workbench`）：从本机工作台导入配对设置（保证金平衡各项、ADL 自动减仓与单批上限）、三个账户凭据和飞书机器人，登记后默认停用，服务自动重启。只读工作台数据。也可以手写 `config.json` 后执行 `sudo bash install.sh`。配置里的 `transfer` 与 `adl` 只在配对首次登记时作为初始值，之后以页面「设置」为准。
2. 在工作台暂停并删除该配对，确认工作台“账户写入”里这三个账户没有未结清的划转。
3. 页面点“启用”。启用前检查以下各项，任一不满足就拒绝并说明原因：
   - 凭据：三个账户凭据有效，主账户能列出两个子账户，且子账户未冻结。
   - 外部划转：两个子账户最近 10 分钟的流水里没有不属于本项目的 `SUBUSER_ASSET_TRANSFER`。这是检测工作台配对是否仍在运行的旁证。
   - 外部减仓单：两个子账户没有客户订单号以 `adl_` 开头的挂单。这类挂单是工作台 ADL 遗留的。
   - 两侧对冲：两个子账户合计每个标的多空总量之差不超过较大一侧的 0.5%。ADL 只从启用时开始扫描，停用工作台到启用之间发生的 ADL 由这一项拦下，须人工处理到两侧一致再启用。

   配置里删掉的配对在服务启动时自动停用；改了账户的配对重新登记为停用。
4. 启用后先观察一轮划转。

回退：在本项目停用该配对。停用前须确认没有未结清的划转与未结束的 ADL 批次，页面会提示。之后在工作台重建配对。本项目的库不回写工作台。

## 5 实施步骤

| 步 | 内容 | 验证 |
| --- | --- | --- |
| 0 | 建仓：执行器与探测脚本迁入，去掉工作台路径依赖，原有测试全绿 | `pnpm check`、`pnpm test` |
| 1 | 真实 ASTER 连接器：签名、请求预算、`TransferConnector`、`AdlConnector`、持仓（已完成：`src/aster/`） | 替身 ASTER 服务器上的契约测试；签名与 Python `eth_account` 交叉向量；与 Python 结果分类逐项对照 |
| 2 | 服务入口：配置与密钥、启用检查、绝对保留额、飞书发件箱、用户推送、页面启停（已完成：`src/service/`，入口 `pnpm service -- --config … --data-dir …`） | 端到端：替身 ASTER 上跑完划转、未知结清、ADL 发现到完成、重启接管 |
| 3 | 部署：`deploy/install.sh`（root 运行、幂等、无变化快速结束、保留配置和数据、先校验配置再切换、启动失败自动回退）、systemd 单元、CI、发布流程（tag → GitHub Release 包）（已完成：`deploy/`、`.github/workflows/release.yml`） | CI 绿；本机以非 root 跑安装器的检查路径 |
| 4 | 独立审查（R3），修完 P0/P1 后发布 v0.1.0（审查与修复完成：`docs/reviews/2026-11-12-step4-r3.md`） | 审查记录在 `docs/reviews/` |
| 4a | 从工作台导入：`install.sh --import-workbench`（v0.2）；页面导入经 root 导入助手（`trading-platform-import.path`），首次安装即以空配置启动（v0.3，审查：`docs/reviews/2026-11-12-page-import.md`） | 助手端到端测试（预览、导入、检查失败与启动失败逐字节恢复）；安装测试；浏览器走完预览 → 导入 → 重启 |
| 5 | 实盘：用户授权后切换第一个配对，先用最小门槛观察（已完成：2026-11-13 配对 `xau` 实盘运行，见 [live-results.md](live-results.md)） | 用户当次授权；结果回填本文件 |

上表的划转、ADL 与配对实盘已在 v0.244.0 随配对下线（[pair-removal.md](pair-removal.md)）。

## 6 尚待实测（接真实账户时确认）

**CrossEx KORU**　[专用跨所全仓模块](crossex.md)在「交易中心」独立接入，KORU 已在专用账户实盘运行。尚未按清单逐项核对的内容（真实 ADL 自动只减、一键平衡、多组合并发、市价对冲回报等）登记在 [live-results.md](live-results.md) 总览表。

配对已在 v0.244.0 下线：本节与划转、ADL、子账户推送、`--pairs` 有关的条目不再需要实测，保留作记录；原油 O7、行情监控 M-5a 两条仍有效。

- 子账户列表行是否带钱包地址（2.6b 实测能核实归属，但未记录字段）；不带时按各子账户自己的 `accountId` 对应。
- `positionRisk` 的零仓位行是否带 `updateTime`（缺失时按 0 处理，执行器视为未证明已反映）。

2026-11-13 第一次实盘（[live-results.md](live-results.md)）已核实：划转回执都不带交易编号，93 笔全部按回执结清，没有出现结果未知；连续约 16 小时没有限流（429/403）或权重超限；ADL 历史扫描按正常窗口连续运行无错误。新发现：用户推送约每 6 分钟断开一次（日志只有“连接出错”），不影响划转，ADL 退回定时读取；原因已查明并在 v0.10.0 修复（见 live-results.md《用户推送断开的原因》），修复后的效果待服务器上确认。以下仍未实测：

- nonce 有效窗口按 120 s 计（ASTER 文档 ±60 s，未实测；第一次实盘没有结果未知的划转）。
- ADL 减仓单回报的 `updateTime` 是否不晚于持仓 `updateTime`（若晚于，每批多等 120 s）。
- `forceOrders` 查询跨度上限（重新启用时扫描从启用时刻开始，正常运行窗口约 2 分钟，不依赖长跨度）。
- 网关拒绝（HTML 429/403）与 `X-MBX-USED-WEIGHT-1M` 响应头的真实表现（替身已覆盖）。
- 本服务为同一子账户申请 listenKey 是否会让工作台已有的推送失效（工作台停用该配对后已不依赖，但同账户其他用途需留意）。
- 高负载下流水入账延迟（2.6b 实测 50–206 ms，仅 2 个样本）。
- 原油 O7（v0.59.0）：Binance 全市场 `!bookTicker` 是否推送 `TRADIFI_PERPETUAL` 合约（BZ、CL、SKHY、SKHYNIX）。部署后在原油页、海力士页把鼠标停在 Binance 盘口上，提示为“行情监控推送”即已带上；始终为“交易所接口读取”说明不带，该腿照旧 REST（行为同 v0.58.0）。前提是配置了 `monitor.perpetual` 且合约价差监控开启。
- 行情监控 M-5a：Lighter、RH Lighter、Kraken 的盘口经 WebSocket 按需读取，只在替身上验证过；部署后在合约价差展开详情里对这三家各做一次「校验盘口」，确认返回快照而不是「盘口快照连接超时」。
- 用 `--pairs` 分批迁移时，工作台与本服务同时用同一个主账户 API 钱包签名（工作台尚未迁移的配对仍在划转）：ASTER 的 nonce 规则是否允许两个进程交错使用同一签名钱包未实测；第一批切换后观察两边划转是否出现 nonce 拒绝。

## 7 已知限制

前三条与“页面只导入工作台已开启保证金平衡的配对”描述的是配对（已在 v0.244.0 下线，导入不再提供配对与 `--pairs`），只作记录。

- 请求额度：每个配对空闲时每分钟约 260 权重（两侧余额每 5 s、持仓显示每 15 s、ADL 历史每分钟）；未配置 `budget` 时按配对数自动取值，最多约 6 个默认配对，再多需调大 `checkIntervalMs`。
- 停用配对即停止该配对新的 ADL 检测；停用期间发生的 ADL 不处理，重新启用前接管检查要求两侧每个标的多空总量偏差不超过 0.5%。
- 从工作台导入后、在工作台删除配对之前，两边同时运行：本服务已为停用的配对建立子账户推送并读取余额与持仓（计入同一出口 IP 的请求权重），但不划转、不检测 ADL。两边都不注销 listenKey，推送互不影响；配对多时两边合计权重是否逼近 IP 上限待实测，建议导入后尽快逐个切换，或用 `--pairs` 只导入马上要切换的配对。
- `--import-workbench` 在导入后的配置检查或启动失败、或安装被信号中断时恢复导入前的 `config.json` 与密钥文件（含属主与权限）；服务启动与健康检查期间收到的停止信号推迟到检查结束（其中的 systemctl、等待与日志读取不受 Ctrl-C 影响，终端断开也不中断）；回退到 v0.1.0 前须先移除配置里的 `adl` 字段，旧版本不认识它。
- 页面导入经 root 导入助手完成：服务把请求写进 `/var/lib/trading-platform-import`（root 所有、服务组可写，770），`trading-platform-import.path` 启动一次性的 root 单元处理。
  - 助手只接受服务账户所有、单一硬链接、不超过 4 KiB 的普通请求文件，读后删除；结果写为服务账户所有的 600 文件并原子替换。
  - 助手持安装锁（最多等 100 秒），与 `install.sh` 不会同时改配置；等待超过 2 分钟的请求作废不执行。
  - 页面只导入工作台已开启保证金平衡的配对（服务账户由此拿不到别的配对的密钥；命令行导入不受此限）。
  - 写入前把两个文件的原文、本次写入内容的摘要、请求编号和开机编号记入配置目录的 `.import-undo.json`（root 600），导入后以服务账户运行 `--check-config`，通过才重启；重启后 90 秒内没有正常监听（与安装脚本同一判据）就逐字节恢复导入前的两个文件并再次重启。
  - 助手中途被终止（单元 12 分钟上限）时，`ExecStopPost` 或下次启动按撤销记录处理：两个文件仍是导入前或导入写入的内容才恢复；之后被改过（`install.sh`、手动）则保留现状；服务器重启过或记录已超过 15 分钟、两个文件都是导入写入的内容且检查通过则保留（服务可能已在上面运行），只写了一半则恢复；记录无效时移到 `.import-undo.json.invalid`，不动配置。
- 页面导入尚未处理：请求恰在助手最后一次取件后、退出前写入时，`PathChanged` 不再触发，页面约 2 分钟后提示没有响应，重新操作即可；导入改了配置，下次执行 `install.sh` 会因配置变化再重启一次服务；助手不接收 `--workbench-data`，工作台数据目录须写在其环境文件的 `DATA_DIR` 或用默认位置；助手单元未启用 `ProtectSystem=strict`（读库子进程可能需要在工作台数据目录建 `-wal`/`-shm`）。回退到 v0.3.0 之前的版本时导入单元保留，页面不再提供导入，可 `systemctl disable --now trading-platform-import.path`。
- 首次安装（没有 `config.json`、密钥文件和运行记录）写入空配置并启动服务；数据目录已有 `executor*.sqlite` 而配置丢失时不生成空配置，以免丢失配置的服务器被当作新装（配对下线前这会停用全部已知配对）。
- 页面会话（v0.75.0 起，`src/sessions.ts`）：每次登录（access-url 链接或密码）各自一个会话、各自一个 cookie；同一浏览器再次登录时替换它原来的会话。会话登录满 30 天或 7 天没有请求即失效，每个请求都检查；最多保留 32 个，超出时去掉最久未用的。会话保存在数据目录 `http-session`（600），只存 cookie 值的摘要，重启后沿用。设置页「登录会话」可退出本浏览器（`POST /api/session/logout`）或注销全部设备（`POST /api/session/logout-all`）。文件绑定登录密码的摘要，`install.sh --set-password` 换密码后旧会话全部作废（安装脚本照旧删除该文件）。v0.74 及更早的单值文件在升级时接管为一个会话，执行器记录的会话号不变；回退到 v0.74.0 时旧版认不出新格式会换新，只是需要重新登录。拿到某个 cookie 的人在它失效前都能操作页面，与读取 `access-url` 的权限相同。退出、注销全部或会话到期时，会话文件依次尝试换新文件、删除文件、原地改写；三者都失败时（数据目录与文件都不可写）注销只在当前进程生效，服务重启后会恢复，所以退出接口返回 500（`session_not_persisted`）而不是成功，页面弹窗说明并提示修复写权限后重新登录或在重启前手动删除 `http-session`；之后任何一次会话写入（新登录、再次退出、或 1 分钟后的下一个请求）都会补写（v0.82.1 起）。启动时丢弃的会话（换了密码、文件格式坏、已过期）每次装载都会再次丢弃，那时写不进文件不算未落盘。回滚版本 v0.82.0，会话文件格式不变。
- 页面走 HTTP：设置 `host` 为 Tailscale IP 时，链路加密靠 Tailscale（WireGuard），cookie 不带 `Secure`；不要把 `host` 设成公网地址。登录密码的错误次数按来源地址分别计数（同一地址连错 5 次后锁 30 秒、逐次加倍、最长 15 分钟），别处的猜测锁不住本人；IPv6 来源按 /64 计数。全部来源合计连错 50 次后，已有密码错误记录的来源需等 5 秒、最长 1 分钟；没有错误记录的来源仍可登录，此时每次验密至少间隔半秒。密码登录成功后清除该来源和全局失败计数。经控制面转发时来源地址取控制面转交的客户端地址。access-url 链接登录会解除全部锁定；一小时无错误或服务重启会清零计数。
- cookie 不区分端口：设置 `host` 后，同一台机器同一地址上其它端口的 HTTP 服务（例如工作台），只要浏览器经该地址访问过，也会收到本服务的会话 cookie。走 HTTP 用不了 `__Host-` 前缀；这类服务须是自己信任的。
- 导入器读取工作台数据库：以 root 运行时，在子进程里以数据库属主的身份只读打开（不带附加组；数据库是符号链接或非普通文件时拒绝），正常加锁，读到工作台尚未写回主文件的记录；SQLite 读取时可能新建的 `-wal`/`-shm` 归工作台账户，不影响工作台写库。（配对下线前：超出请求预算、超过 20 个配对或主账户与别的配对子账户共用 API 钱包的配对逐个跳过并说明原因，其余照常导入。）现有密钥文件或配置本身未通过检查时整次不导入。建议通过 `install.sh --import-workbench` 运行；单独以 root 运行导入器时，写出的文件沿用被替换文件（或所在目录）的属主。

- EIP-712 签名（`src/aster/eip712.ts`）是本仓库的零依赖实现，已与 ethers 及 Python `eth_account` 逐字节对照，并在 2.6b 真实划转中用过；它不是常量时间实现（私钥只在本机签名，远端观察不到时序）。以后如引入运行时依赖，换成经过审计的库（如 `@noble/curves`）。
