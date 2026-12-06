# 全仓代码与开放 Issue 核查

2026-12-06，以 `e9ab93b1`（v0.194.0）为核查起点。八个模块会话逐一读取当时开放的 63 个 Issue 及其评论，另设六个会话处理关联缺陷和独立复核。发布保留了核查期间主线 v0.194.1、v0.195.0 的改动、v0.196.0 的 Apyx 金库向导和 v0.196.1 的退出卖单定价修复。[金库向导与成交恢复合入记录](2026-12-06-apyx-vault-audit-integration.md)

## 63 个 Issue 的验收记录

模块记录给出每个 Issue 的现有实现、复现条件、已执行的检查及尚缺的证据。20 项新增需求按用户要求保留。部分需求已有相邻能力，例如资金费组合可通过只读令牌和 MCP 查询，但历史列表仍缺少跨页读取。

43 项现有问题和工程调查中，42 项已有对应的修复或验收证据。各模块表中的“待协调”记录了第一次核查时的结论。随后补齐了只读令牌的真实 HTTP 与 MCP 矩阵，以及 DEX 宿主询价的并发、超时和换证用例。账户口径 #104 仍缺 Lighter 主网和 RH 成交与账单的逐笔配对，以及 Entropy 活跃逐仓持仓的同刻权益证据。相关解析器继续保留未知金额。[只读令牌矩阵](2026-11-19-mcp-readonly.md) · [场所与账户取证](2026-12-06-venues-audit.md)

| 模块与逐项记录 | 现有缺陷、调查和工程验收（43 项） | 已核实现状与缺口的需求（20 项） |
| --- | --- | --- |
| [ASTER 接针、配对与拆单](2026-12-06-aster-ledger-audit.md) | [#125](https://github.com/hxx344/trading-platform/issues/125)、[#143](https://github.com/hxx344/trading-platform/issues/143)、[#144](https://github.com/hxx344/trading-platform/issues/144)、[#145](https://github.com/hxx344/trading-platform/issues/145)、[#146](https://github.com/hxx344/trading-platform/issues/146)、[#147](https://github.com/hxx344/trading-platform/issues/147) | [#126](https://github.com/hxx344/trading-platform/issues/126)、[#149](https://github.com/hxx344/trading-platform/issues/149) |
| [场所、原生跨所、CrossEx 与筛选](2026-12-06-venues-audit.md) | [#79](https://github.com/hxx344/trading-platform/issues/79)、[#84](https://github.com/hxx344/trading-platform/issues/84)、[#104](https://github.com/hxx344/trading-platform/issues/104)、[#124](https://github.com/hxx344/trading-platform/issues/124)、[#132](https://github.com/hxx344/trading-platform/issues/132)、[#136](https://github.com/hxx344/trading-platform/issues/136)、[#139](https://github.com/hxx344/trading-platform/issues/139) | [#80](https://github.com/hxx344/trading-platform/issues/80)、[#86](https://github.com/hxx344/trading-platform/issues/86)、[#133](https://github.com/hxx344/trading-platform/issues/133) |
| [DEX 剥头皮、行情录制与回测](2026-12-06-varlighter-scalp-audit.md) | [#96](https://github.com/hxx344/trading-platform/issues/96)、[#135](https://github.com/hxx344/trading-platform/issues/135)、[#137](https://github.com/hxx344/trading-platform/issues/137)、[#138](https://github.com/hxx344/trading-platform/issues/138)、[#141](https://github.com/hxx344/trading-platform/issues/141) | [#93](https://github.com/hxx344/trading-platform/issues/93)、[#111](https://github.com/hxx344/trading-platform/issues/111)、[#112](https://github.com/hxx344/trading-platform/issues/112)、[#119](https://github.com/hxx344/trading-platform/issues/119) |
| [平台服务、巡检、安装与只读接口](2026-12-06-platform-service-audit.md) | [#12](https://github.com/hxx344/trading-platform/issues/12)、[#56](https://github.com/hxx344/trading-platform/issues/56)、[#58](https://github.com/hxx344/trading-platform/issues/58)、[#64](https://github.com/hxx344/trading-platform/issues/64)、[#78](https://github.com/hxx344/trading-platform/issues/78)、[#91](https://github.com/hxx344/trading-platform/issues/91)、[#127](https://github.com/hxx344/trading-platform/issues/127) | [#15](https://github.com/hxx344/trading-platform/issues/15)、[#16](https://github.com/hxx344/trading-platform/issues/16)、[#17](https://github.com/hxx344/trading-platform/issues/17)、[#75](https://github.com/hxx344/trading-platform/issues/75)、[#92](https://github.com/hxx344/trading-platform/issues/92) |
| [行情、双腿、资金费组合](2026-12-06-markets-audit.md) | [#14](https://github.com/hxx344/trading-platform/issues/14)、[#61](https://github.com/hxx344/trading-platform/issues/61)、[#65](https://github.com/hxx344/trading-platform/issues/65)、[#72](https://github.com/hxx344/trading-platform/issues/72)、[#73](https://github.com/hxx344/trading-platform/issues/73)、[#103](https://github.com/hxx344/trading-platform/issues/103) | [#74](https://github.com/hxx344/trading-platform/issues/74)、[#105](https://github.com/hxx344/trading-platform/issues/105)、[#106](https://github.com/hxx344/trading-platform/issues/106) |
| [前端状态、导航与首屏](2026-12-06-frontend-issue-audit.md) | [#57](https://github.com/hxx344/trading-platform/issues/57)、[#62](https://github.com/hxx344/trading-platform/issues/62)、[#66](https://github.com/hxx344/trading-platform/issues/66)、[#67](https://github.com/hxx344/trading-platform/issues/67)、[#68](https://github.com/hxx344/trading-platform/issues/68)、[#85](https://github.com/hxx344/trading-platform/issues/85)、[#97](https://github.com/hxx344/trading-platform/issues/97) | [#99](https://github.com/hxx344/trading-platform/issues/99) |
| [期权执行与资产快照](2026-12-06-options-assets-audit.md) | [#13](https://github.com/hxx344/trading-platform/issues/13)、[#140](https://github.com/hxx344/trading-platform/issues/140) | [#142](https://github.com/hxx344/trading-platform/issues/142)、[#150](https://github.com/hxx344/trading-platform/issues/150) |
| [MEV、Apyx 与链上模块](2026-12-06-chain-audit.md) | [#90](https://github.com/hxx344/trading-platform/issues/90)、[#110](https://github.com/hxx344/trading-platform/issues/110)、[#148](https://github.com/hxx344/trading-platform/issues/148) | — |

## 交易、权限及可用性

修复前的 Codex Security 扫描登记了四项发现。CoW 回报中的成交与本地签名不一致可触发对冲。永续公开目录未限制响应体大小。期权分析任务把账户上下文放进了子进程参数。公开行情视图包含操作员的 CrossEx 筛选设置。相应修复改动了成交核实、目录流读取、分析器标准输入以及公开应答字段选择。[CoW 对账](2026-12-06-apyx-cow-reconciliation.md) · [永续目录](2026-12-06-perpetual-directory-limits.md) · [期权分析](../options.md) · [只读接口](../mcp.md)

固定差异的增量扫描在主工作区和独立工作树均报无法识别 Git HEAD。原生 Git 可解析两个工作区的 HEAD，增量扫描工具未产出报告。后续复核由独立会话直接对固定提交、生产调用路径与离线重放逐项落实。

资金路径的复核同时检查断线、晚到回报、旧库与重启。ASTER 按原始订单核实成交量和均价。Variational 查单须核对合约和订单身份。M50 使用已发出的数量和成交明细核对永续对冲。MEV 的在途费用按原哈希与 nonce 保留。Apyx 钱包操作需要最终区块证据。相关模块记录列出真实调用路径及使用替身的场景。[Variational 对账](2026-12-06-variational-account-evidence.md) · [Apyx 钱包终态](2026-12-06-apyx-transaction-finality.md)

| 独立回放 | 修改后的结果 |
| --- | --- |
| M50 永续实发 0.5 BTC，缺方向和成交编号的已绑定回报却达 0.6 BTC | 保存单笔证据下限，重复回报不会累加。较小的足额回报无法解除交易锁。另一个 101 页案例跨重启读到末页，坏首页修复后按累计 0.101 BTC 部分成交结算。六组恢复都没有新增 POST。[M50 对账](2026-12-06-m50-hedge-evidence.md) |
| ASTER 拆单升级时已有 602 张原单，停机时又成交 1 单位 | 第一和第二笔保护性撤单发包前的历史读取增量均为零，最终成交量 601、金额 26,444。旧均价 44 缺少可比时间时，迟到的 39 无法改写历史。[拆单历史](2026-12-06-aster-ledger-audit.md) |
| ASTER 接针在重启前收到先后互换的活动与撤单回报 | 手动强平先核实原单。原委托 4、确认成交 1 时只补 3；确认已成交 4 时补单为零。两种到达顺序及再次重启重放，均只记一次原请求。[接针与拆单](2026-12-06-aster-ledger-audit.md) |
| 只读令牌读取 Entropy 成本、测速和 OKX 冷持仓 | HTTP 和 MCP 的客户单号使用同一别名。场所订单号可独立区分，费用、数量、序号保留。一个非空 OKX 仓位冷读触发四次前台 GET 和两次后台历史 GET，热读复用缓存。[真实模块授权矩阵](2026-11-19-mcp-readonly.md) |
| DEX 录制库已有同毫秒序号 0、1，后续 997 行被磁盘保护拒绝 | 旧游标后可读到断点 2 和报价 3、4、5。重启后接收时钟回拨，断点和首价从 6、7 继续，保留盘口数量与来源时刻。[录制应答](2026-12-06-recorder-ack.md) |
| MEV 原会话停止请求遇主库写锁，或请求编号在另一会话重放 | 真实 HTTP 入口在主库写锁下 76.41 毫秒返回有编号的停止回执，无编号请求在双库忙时 3.77 毫秒返回。重放旧编号保留原停止时间，后来启动的会话继续运行。测试中签名、广播均为零。[停止与目录负载](2026-12-06-chain-audit.md) |
| MEV 原回执在孤块 1023，实际占号交易在区块 1000 | 原账户的费用缺少 L1 分项时，连续六个新区块仍刷新池状态，其他 nonce 依序记账。补齐费用后仅更正一次日报，重启账目一致。[链上结清](2026-12-06-chain-audit.md) |
| CoW 同一订单出现分叉日志或相差一个最小单位的实收 | 两种日志顺序均保留原单待核。只剩规范链上的唯一成交后，卖出 500 USDC、收到 560 apxUSD，只建一仓并对冲一次。最终区块换分支时也能保留旧单。[CoW 成交核实](2026-12-06-apyx-cow-reconciliation.md) |
| 资金费模拟仓遇到历史中间缺笔、长时间停机或场所更换合约 | 单笔迟到资金费 0.44347032 补回一次。停机 8 天和 110 天重开 SQLite，分别补齐 196 笔和 2,644 笔。Lighter 更换市场编号后，旧仓估值保留未知，恢复原市场才结息和平仓。重复投递没有增加资金费或手续费。[资金费组合验收](2026-12-06-markets-audit.md) |
| 旧 Apyx 买单有区块哈希，但缺少原币实际收付的证明 | 手动卖出和首次续对冲都等待。补齐证据后按 Binance 原账户只补平一次 2.0 STRC。换账户时发送次数为零。[原账户与对冲恢复](2026-12-06-apyx-hedge-recovery.md) |
| Variational 同一原单、同一更新时间，在不同页或查询路径上同时报成交 3 和 6 | SQLite 重启后保留已对冲的 3 和合约锁。后页不可读或只有一条路径确认 6 时都不会追加对冲。两种独立查询一致确认 6 后只补 3，两腿各成交 6 才解锁。[原单与成交争议](2026-12-06-variational-account-evidence.md) |

## 性能样本与外部证据

DEX 在同一台 Windows 主机上用 215,700 行历史同时刷新 50 个配对。两个录制应答场景下，私有成交回报的最长等待由 5,051.69、2,446.79 毫秒降至 1,126.50、959.96 毫秒，低于 1,500 毫秒预算。11 笔回报均按原编号完成。独立复核还对照了取样区间、同一交易对的最小采样间隔、缺档、金额档及旧表数据。数据反映本机热盘和替身行情下的行为。[DEX 负载与取样](2026-12-06-varlighter-scalp-audit.md)

随后将 SQLite 的空闲 WAL 检查点移至后台。11 组正常组合负载中，主事件循环最长延迟为 977.80 毫秒，私有回报最长等待 915.45 毫秒。人为加入 2,100 毫秒同步阻塞时，两个时效门槛都能检出。队列和 WAL 数值是采样时所见的最大值，线上持续到达率和外部确认时延须另有现场观测。[组合测量口径](2026-12-06-dex-mixed-load.md)

另用同一提交、同机和同一行情网格比较开启与关闭录制。两组各完成 5,050 次判断，11 单合计成交 5.5 单位。开启和关闭各测一次，进程 CPU 均为 594 毫秒，私有回报最长等待分别为 744.74 与 711.34 毫秒。开启组逐笔库在测量窗内净增 718 行，WAL 文件净增 449,080 字节，采样时积压最多 45 行。关闭组三项均为零。两组正常阶段均无丢弃。[29 条原始记录](2026-12-06-dex-mixed-load.jsonl)

两份测量的原始提交已在远端保存，可检出相同版本复跑。[DEX 录制对照代码](https://github.com/hxx344/trading-platform/commit/96767d21a7717aa7d7b482d535e4ca90ac31d60a) · [页面测量的首轮源码](https://github.com/hxx344/trading-platform/commit/6387440f128cd1a3104cad45715b3938601bf848)

金油的 1 千、1 万、10 万任务使用 SQLite 中的实际任务与操作结构，金油占 1%。独立核对了 `goldoilViews().state()`、逐任务截零的参照结果、未知成交、最近 20 项及 CI 分片发现规则。默认冷读和重启 p95 上限 5 秒，热读和三种增量上限 1 秒；热读和增量额外限制 160 条查询，可检出随全部任务线性增长的重复读取。20 次采样下，10 万任务热读 p95 为 42.26 毫秒、冷读为 1,489.24 毫秒。[金油样本与预算](2026-12-06-markets-audit.md)

XAU 合约规格取自当天 Binance、Bybit 与 OKX 的无认证公开目录，保留各所原始产品行和采集时间。账户权益、费用及真仓频次需要有来源的账户样本。所有交易执行回归使用替身、临时账户状态和 SQLite，服务器部署不在本次核查范围内。[三所 XAU 样本](../../test/fixtures/xau-public-instruments-2026-12-06.json) · [账户证据缺口](2026-12-06-venues-audit.md)

首轮 Ubuntu 集成运行覆盖完整安装、旧巡检接收端升级与回退、七组真实 systemd，以及 Node 24.15.0 和 24.22.1 的资源与中止检查。八个常规测试分片中的第六片失败。Windows 原生 Git Bash 复现了相同错误：测试单独摘录安装器函数时漏掉吊销标记的初始化。补全夹具后原失败场景通过。[首轮 CI 与分片日志](https://github.com/hxx344/trading-platform/actions/runs/47632587339)

第二轮 Ubuntu 已通过完整安装、旧巡检升级、两个 Node 版本、此前失败的第六分片和六组 systemd。第七分片发现架构检查遗漏了 DEX 后台检查点程序，端口场景发现改密故障回退在备份清单校验处停止。第一分片在 20 分钟超时，定位到本地 HTTP 测试的连接清理与下一项测试的模拟时钟交错。三处均已修正。HTTP 夹具在 Node 24.15.0 和 24.22.1 各通过全部 25 项。[第二轮 CI](https://github.com/hxx344/trading-platform/actions/runs/47636455707)

在 `ba8ca678` 的 Ubuntu 复验中，22 个作业通过，按需运行的逐文件计时任务跳过。完整安装、七组真实 systemd、八个测试分片、浏览器以及两个 Node 版本均通过。改密回退在带默认 ACL 的目录中恢复了原密码摘要和文件权限，核对了候选与回退两次启动尝试，还验证了修复环境后旧令牌返回 401。[完整安装与各分片](https://github.com/hxx344/trading-platform/actions/runs/47639304239) · [真实 systemd 回退作业](https://github.com/hxx344/trading-platform/actions/runs/47639304239/job/146049849887)
