# 页面前端：实施方案

2026-11-12 定稿。当时的页面是 `src/page.ts` 里手写的单个 HTML 字符串，功能少、难扩展（它现在只在发布包缺少页面构建产物时兜底显示）。改为 React + Vite：在 CI 里预构建成静态文件，随发布包分发，服务器运行时仍然不需要任何依赖。

## 2027-01-02 跨所套利双通道校时、在途写入保护与拒绝提示收口（R3，回滚 v0.439.3）

- **在途写入保护与预览取消隔离**：跨所套利统一工作台（`web/src/arbitrage/{ArbitrageDesk,Overview}.tsx`、`web/src/native-spread/{NativeSpreadPage,NativeSingleOrder}.tsx`）在任一通道存在在途编号写入或状态核查时暂时禁用顶部通道切换、对比与总览「查看组合」跳转以防重挂载丢失追踪；纯只读预览保持可取消，切换通道或卸载时经 `AbortController` 立即中止在途预览并忽略旧回包。
- **服务端时钟校准、带入门禁与 409 白名单**：原生跨所预览倒计时（结合 `state.portfolio.now` 与预览回包双腿 `quote.receivedAt` 单调校准）、二次验证重放、历史分位与当前资费（拦截 `paused`/`resuming`/`offline`/`error` 未复核态并保留已结算资费读取）统一按服务端时间单调推进；合约价差排行与 Variational 对比带入入口统一拒绝生效中的 `reduceOnly` 与 `identityVerified === false` 合约，CrossEx 目录查询接入 `useCrossCatalogGuard` 与前台唤醒重查；CrossEx 与原生跨所补齐跨层 409 拒绝白名单提示，经原请求状态核实后仅展示本地固定中文说明，无生硬错误码或未核响应反射。回滚至 `v0.439.3` 无需迁移数据（详见 [原生跨所](native-spread.md#账户接管未决隔离读途凭据吊销与工作台校时门禁2027-01-02r3)、[CrossEx](crossex.md#跨所执行多配对保证金与调仓风控收口2027-01-02r3) 与 [审查与验收](reviews/2027-01-02-crossex-native-audit.md)）。

## 2026-12-31 资产账本 Bitget 总资产估值同步与跨所一键复用（R3，回滚 v0.435.0）

- 资产页交易所连接（`#/asset/connections`，`web/src/asset/AssetConnections.tsx`、`AssetPage.tsx`、`asset-format.ts`、`asset.css`）的 Bitget 卡片现统一展示账户模式与总资产同步状态；当未配置独立连接、复用配置正常且原生跨所 Bitget 可用时，卡片直接展示来源模式/脱敏 UID 与「一键复用原生跨所账户」按钮（点击弹出 Bitget 专属只读二次确认弹窗，经 `/api/credential-reuse` 触发 Step-Up/2FA 防护并同步失效资产与总览视图缓存）。
- 设置页「跨模块兼容 API 复用」（`#/settings`，`CredentialReusePanel.tsx`、`credential-reuse-form.ts`）纳入 `native-spread:bitget` 来源与 `asset:bitget` 消费端，动态按本次启用的 Gate / Bitget 目标展示对应只读二次确认文案；`web/browser/credential-reuse.test.mjs` 在 1280×800 与 390×844 双视口下完成一键复用与资产明细入账验收（0 横向溢出、0 内联样式、0 CSP 报错）。详见 [docs/asset.md](asset.md#bitget-总资产估值同步与原生跨所账户只读复用2026-12-31r3回滚版本-v04350) 与 [审查与验收](reviews/2026-12-31-asset-bitget-reuse.md)。

## 跨所套利统一工作台（R3）

交易中心、速搜和已打开页面共用「跨所套利」入口，保留原生跨所、CrossEx 及其带参地址。只开启一个通道时导航直达该通道。两个通道都可用时，新的侧栏入口先进入原生跨所，速搜 CrossEx 可直达专户。站内页签保留最近一次访问的通道和已解析地址。CrossEx 页内改选组合后，从普通页签返回会恢复最后实际选组，并在账户与会话核对通过后恢复开仓输入。显式带参入口和通道切换只采用所指定的双腿。资金费和合约价差直达仍按各自来源带入。原生交易账户和 CrossEx 设置、模块开关分别保留。

桌面按本站 `6895d400` 的 CrossEx 布局排组合、盘口与图表、委托与任务风险区。手机在总览、委托、任务和风险间切换。复用 `crossex/workbench.css`、订单簿样式与已有 SVG 图表。原生按本页实时样本或小时收盘绘制，CrossEx 按所选成交窗口绘制。两种采样分别标明。共用外壳在 `web/src/arbitrage/`，同一时间只挂一个交易页。双通道数据按需读取，离开即取消订阅。Vite 将共用界面、合约入口、盘口与估算分别合包，两个交易页与只读工具继续懒加载，保持 256 个资源的加载上限。

- 顶部切换按实际多空匹配，先核对原生合约与 CrossEx 在售目录，失败时保留原通道并说明。用户可另选不带组合进入。对比用同一基础币数量逐档估算普通盘，注明价格单位、手续费和杠杆依据、时间与可开量限制。询价、非等量或无法核对的组合不强行比较。
- 「持仓与任务」按来源筛选。历史覆盖原生近期结束的规则和任务、CrossEx 各组合保留的已结束任务。完整成交、账单和恢复操作在原通道。原号、授权、预览和确认始终隔离。站内恢复只使用内存中的本通道草稿，关闭页签、账户或会话失效后清除。
- 实现与回滚见[原生跨所](native-spread.md#跨所套利统一工作台r3)和 [CrossEx](crossex.md#跨所套利统一工作台r3)。浏览器替身见[统一工作台](../web/browser/arbitrage-desk.test.mjs)。回退版本为 `v0.436.0`。

## 全平台说明精简（2026-12-31，R2）

先写用户要核对的结果、限制和下一步。同一处风险只提示一次。公式、采样方法和操作原理按主题展开。金额与单位、时间范围、缺数和过期状态随数据展示。沿用原字号和提示组件，不统一截断文本，不折叠阻断错误。

- 总览、绩效、资产和日报保留清算池、账本来源及估值限制。资产逐日变化区可展开持仓影响的计算方法。
- 行情、合约价差、快讯、Var 和币种研判缩短常用说明。排行区分预估和实收，报价、深度、费率、结算与资本回报率按主题查看。
- [CrossEx](crossex.md#实盘委托预览) 合并重复提示。原油、金油与海力士共用分批说明，保留市价对冲、追价超时和同账户限制。原生跨所、DEX 价差和除息保留交易条件与停用后果。
- 资金费组合和期权收益常显估算范围，展开查看配对和统计方法。资金费套利、链上折价、Cap YT、离线回放、拦截统计和设置缩短操作说明。导入前仍提示停用实盘规则、清理期权任务、账本替换和服务重启。

本次只改前端展示和替身用例，不改变行情、估值、下单、权限、导入或任务恢复。可回退到 [v0.430.6](https://github.com/hxx344/trading-platform/releases/tag/v0.430.6)，无需数据迁移。

## 2026-12-30 顶栏交易模式状态与弹窗偏好记忆（R3，回滚 v0.429.2）

- 顶栏（`web/src/TerminalShell.tsx`、`web/src/shared/TradingModeTopbar.tsx`、`web/src/shell.css`）在启用二次校验且 `/api/shell` 声明 `security: true` 时展示当前交易模式状态：开启态显示剩余时长并支持一键退出锁定（1280 桌面与 390 移动均无横向溢出、零内联样式）；未开启态在桌面端显示低干扰锁定入口、移动端隐藏。
- 状态同步仅使用 `useLiveResource('/api/security/status', { intervalMs: 300_000 })` 低频共享订阅加本页事件和 `localStorage` 无语义版本号（`tp:trading-mode-sync:v1`）跨标签复核；校验方式偏好仅存非敏感页签键 `tp:stepup-method:v1`（`'totp' | 'password'`），绝不写入任何凭据、令牌或浏览器证明，且严格服从服务端 `methods` 限制。详见 [安全加固](security-audit.md#24-小时持久交易模式覆盖调杠杆与策略参数及顶栏锁定2026-12-30r3)。

## 2026-12-29 永续监控 6 项数据完备性补齐与文案同步（R2，回滚 v0.404.1）

三板块同步适配全永续场所单边 OI 接入（`lighter`、`rh-lighter`、`aster` 不再标示 `OI 未披露·按量核验`，仅保留现货合成腿 `hl-spot`、`hl-staked` 兜底与参数兼容）、`AUTO_DEPTH_VERIFY_EXCHANGES` 纳入 `lighter` / `rh-lighter`、主流加密对类型列正确渲染 `C`、Binance `USD1` 与 Bybit TradFi 股票/ETF 显示含费净价差/ROC/回本、`rh-Lighter` 与 `Entropy` 显示整点倒计时、Lighter 部署展示一档挂单量。详见 [docs/monitor.md](monitor.md#永续监控数据完备性与防限流补齐2026-12-29r2回滚版本-v04041)。

## 2026-12-29 跨所套利三板块精选预设与全市场切换（R2，回滚 v0.402.0）

`#/funding-arb`（机会榜与多腿求解）、`#/monitor?monitor=perpetual`（合约价差）与 `#/monitor?monitor=perpetual&perpView=funding-ranking`（资金费率排行）默认激活「精选：高FDV低波强流动」（排行页为「精选：高FDV强流动」），顶部均提供一键切换「全市场」分段开关与条件摘要条，按需展示市值排名 `#Rank`、FDV、年化费差标准差 `σ`、`OI 未披露·按量核验` 与 Variational `7d采样` 徽章。三板块均在替身后端通过 1280×800 桌面与 390×844 手机无横向溢出、零 CSP 违规浏览器验收，详见 [docs/funding-arb.md](funding-arb.md) 与 [docs/monitor.md](monitor.md)。

## 2026-12-28 总览、资金费、CAP 和日志

总览标出缺失来源和部分估值，维持率与占用率分开，过期水位退出当前排序。资金费组合同时使用名义方向与费率符号，CAP 整仓累计须有明确完整标记，情景估算单独注明。日志输入草稿与已应用查询分开，区间无效或草稿未应用时禁用导出，主服务失败与控制面可用分别提示。移动端保留急停、筛选与明细。见[复现与浏览器验收](reviews/2026-12-28-platform-wide.md)。

## 页面开发规则（所有模块）

2026-11-13 起，所有模块的页面（ASTER、原油，以及以后接入的 ANT、期权、Aero 等）都按本节开发。下面 F1–F3 和《原油页样式》是按这些规则做的实例，新模块照着做。

1. **框架**：React + Vite，源码在 `web/src`，`pnpm build:web` 预构建，随发布包分发。不在服务端拼 HTML 字符串，也不另起一个前端工程。
2. **先找工作台的同功能页面**：动手前在工作台（project-aggregation）找到这个功能原来的页面组件和样式（`src/*.tsx`、`src/*.css`、`modules/<模块>/`），页面结构、区块顺序、文案、确认提示都照它排。工作台没有对应页面时，按已有页面（运行状态、设置、原油页等）的组件和样式拼，不自己设计新样式。
3. **样式直接复制**：需要的工作台 CSS 规则原样复制到 `web/src/` 下的 CSS 文件，只保留用到的规则，规则内容不改，文件头注明来源路径和提交号（例：`trading.css` 来自工作台 `src/trading.css` 提交 `a12e583`）。本服务另需的样式只写在 `styles.css` 末尾《本服务》之后，每个模块一小节。颜色、间距、圆角一律用设计令牌（`--surface-*`、`--text-*`、`--radius-*` 等），不写死数值。
4. **共用组件不重写**：状态与空数据用 `StateViews.tsx`；读取用 `use-live-resource.ts`（页面隐藏时暂停，个别读取可用 `background` 要求隐藏时照常轮询；失败保留上次结果并标明陈旧、401 提示重新登录）；走势图用 `svg-plot.tsx`。需要工作台别的组件时同样复制并注明来源提交，请求层统一走 `api.ts`。
5. **写操作**：带 `x-pa-executor` 头和请求编号，用 `request-ids.ts`：应答到达前重试沿用同一编号，结果未知时不换编号、不提示“已过期”，只有服务端明确拒绝才换编号。实盘下单、划转等资金操作先预览再确认，确认文案沿用工作台。
6. **CSP、路由与导航**：页面 CSP 不放行内联脚本和样式，不写 `<style>`、`<script>` 和 `style=` 属性，样式都放进 CSS 文件。新页面用地址 `#/<页面>` 路由，并在 `web/src/workspace-nav.ts` 登记所属工作区（按工作台统一平台方案第 2 节，见《导航按工作区组织》），左侧栏按工作区分组显示；没配置的模块不显示入口（同原油页）。
7. **验证**：浏览器在替身后端上把新页面走一遍，截 1280 和 390 两种宽度与工作台同页面对比，不能比工作台难看；确认无 CSP 报错、手机宽度无横向溢出（表格在自己的框内横向滚动）。表单到请求的转换放在不依赖 DOM 的 `*-form.ts` 里写单元测试。
8. **文档**：新模块在本文件末尾加一节，写清对照的工作台页面与提交、复制了哪些样式、回滚版本。

## 登录过期后打开首页

独立平台沿用服务端登录卡片和同源表单。工作台 `7745181` 的 `src/App.tsx` 在 React 中登录，独立平台则需要在脚本未加载时也能登录。浏览器过期后重新打开网址或刷新，直接呈现密码表单。没有设置密码时按原提示使用登录链接。

首页已通过检查但入口资源失权时，`web/index.html` 在 `#root` 内提供指向 `/login` 的普通链接，禁用脚本或样式也可操作。正常启动后由 React 替换。已打开的交易页照常提示会话失效，不自动跳走。见[登录响应与回滚](security-audit.md#到期后重新打开登录页2026-12-30r3)。

## 全平台筛选记忆

2026-12-29，R2，回滚 [v0.406.0](https://github.com/hxx344/trading-platform/releases/tag/v0.406.0)。按 `web/src/workspace-nav.ts` 的 8 个工作区、31 个导航入口及其子面板核对。以下是上一批[行情与机会列表](#行情与机会列表的筛选记忆)之外补齐的选择。

| 工作区 | 保存的条件 |
| --- | --- |
| 总览与资产 | [总览](global-risk.md)仅看异常。[绩效归因](analytics.md)总览与外部统计窗口、外部页签、策略与执行质量各自的显示范围和排序、资金效率两种口径的独立排序。[资产与持仓](asset.md)走势区间、维护方式、只读持仓列表的交易所、账户筛选、币种搜索和仅看有仓位 |
| 市场与机会 | [行情监控](monitor.md)分市场记住图表指标、区间、比较腿和资金费统计区间。[Var](var-screener.md)显示全部、展开后的外所与曲线窗口。[币种阶段研判](token-regime.md)详情区间、粒度、OI 口径、叠加开关与 Alpha 高控盘追踪窗口/三栏/辅助筛选（`tokenAlphaControl`） |
| 交易中心 | 合约价差图手选的稳定度窗口、Var 详情曲线。[原油](oil.md)盈亏区间。[原生跨所](native-spread.md)已实现费率区间、两腿各自的订单簿档数。[CrossEx](crossex.md)组合状态、图表窗口和单位、盘口档数、资金费天数、记录页签及全部成交的视图、场所与每页条数。[DEX](dexspread.md)走势区间、分场所的账户图表、候选范围、预测挂单遥测窗口与配对、Entropy 成本分类和时段 |
| 策略与风险 | [资金费套利](funding-arb.md)复盘持有时长与成交口径、可用的回补不足原因、详情时间窗及只读测算口径。机会榜明确带入的参数在当次优先，详情里的手动选择分别保存 |
| 期权 | [期权链与收益统计](options.md)盘口精简或完整、收益结算币种 |
| 链上 | [Apyx](apyx.md)曲线与窗口，CoW、循环贷的历史记录模式分开记忆。[Cap YT](cap-yt.md)图表和退出曲线窗口。[链上折价监控](onchain-discount.md)搜索、归因、类别、链、流动性、稳定币开关与排序（`tp.filters.onchainDiscount.v1`） |
| 系统 | [运行状态与日志](observability.md)依赖和性能窗口、内存与 GC 指标、数据库排序、日志来源、级别、关键词、Trace 和时间条件。[拦截统计](crowdsec.md)防火墙、趋势、封禁或告警和搜索。[操作审计](security-audit.md)已应用的关键词、操作、结果及时间窗口 |

首次打开保留各页默认值。同一浏览器、同一站点刷新或重新进入时恢复选择，清空与重置也生效。相对时间按当前时刻或最新数据滚动，日志自定义区间用本机时间，资金费历史用 UTC。无效时间及未提交搜索草稿不替换已应用条件。分页从首页开始。CrossEx 全部成交只在手动改变条件且查询成功、账户绑定版本一致时保存，自动读取、刷新和翻页不回写。

合约价差图的显式链接与 30 天快捷入口优先于手选窗口，仅在当次生效。合约价差与 Var 标的筛选各自保存曲线窗口，切换主窗口后详情跟随。DEX 遥测与自适应曲线按配对和区间核对结果，读取失败时不会以其他条件的记录填补。CoW、循环贷历史和操作审计切换筛选时撤下旧记录与翻页位置，首屏失败可从新条件的第一页重试。

持仓页只在本机保存用来过滤列表的交易所与内部账户标识，按当前可见目录匹配，失效时回到全部。跳转异常账户或资产构成的「全部明细」仅临时展开。筛选不保存账户名称、连接配置、凭据、交易草稿、执行模式或确认状态。不会因恢复筛选自动发起交易、导出或手动同步。

研究室的回放参数、全局命令搜索、添加品种或观察对象时的输入、配置表单与实盘选腿均为操作输入。其余导航入口沿用已有偏好或没有独立的列表筛选。回滚无需迁移或清理服务器数据。

## 行情与机会列表的筛选记忆

2026-12-29，R2，回滚版本 `v0.405.0`。离开再进或刷新后，同一浏览器、同一站点会恢复上次筛选。第一次打开仍使用各页原有默认值。清空、重置和取消勾选也会保存。新进列表从第一页读取当前数据。

| 列表 | 恢复的选择 |
| --- | --- |
| [合约价差](monitor.md) | 三种行情视图、筛选面板展开状态、交易所、资产类别、搜索、自选、范围、稳健门槛和排序。手动配对的搜索单独保存，资金费率排行仍独立记忆 |
| [跨所资金费](funding-arb.md) | 机会榜搜索和筛选、已应用的测算条件、多腿求解的有效锚定标的和各自面板展开状态 |
| [Var 标的筛选](var-screener.md)、[初筛雷达](token-regime.md) | 搜索、筛选和排序，含 Var 表头方向与标记价、雷达标签和交易所 |
| [异动行情与快讯](news.md) | 各自的搜索词和异动频道 |
| [DEX 价差](dexspread.md)、[除息日历](exdiv-arb.md)、[期权 IV](options.md) | DEX 总览和两个候选列表各自的条件、除息日历路径与排序、IV 币种与窗口及候选过滤 |

新增的简单筛选用 `web/src/shared/use-list-filters.ts` 按列表声明可保存字段，存入 `tp.filters.<列表>.v1`。既有合约价差、资金费与 Var 查询继续使用原键和校验。动态选项暂时缺失时，雷达交易所与异动频道显示全部。坏值按字段回落，浏览器限制存储时当页仍能操作。只保存筛选偏好，不包含行情、暂停快照、交易配置、执行账户、预览或确认状态。回滚无需迁移服务端数据。

## 浏览器标签页恢复（2026-12-21，R3，回滚 v0.351.2）

- 浏览器切回原标签时，相同读取范围保留最近一次内容、筛选、展开项和草稿，在原处更新。初次加载、手动刷新、实际过期、离线和错误仍有提示。桌面和手机沿用原有 React 组件、表格和 SVG，每个地址共用一次读取，不另存表单、账户或行情。
- 核对 App 全部入口、共享读取、专用轮询及流订阅。涉及 `web/src/live-resource.ts`、`App.tsx`、总览、运维、资产、绩效归因、监控、资金费套利、链上折价、原生跨所、Cap YT、期权 AI、代币研判和 CrossEx 展示及相应测试。恢复期间不能把数据标为就绪。CrossEx 同组合保留有效盘口，断线、撤盘、切腿和超时仍失效。短暂切走不清有效预览，核对期间禁止确认，身份、任务、版本变化及失效仍执行原保护。
- `resuming` 仅标记同一订阅从成功读取进入后台暂停、再回到前台复核的阶段。总览显示上次快照的日期和时间。Cap YT 保留来源仍有效的测算表，核对后才恢复加减空提示。读取失败且还没有快照时保留原错误与重试入口。[审查与验证](reviews/2026-12-21-tab-resume.md)
- 离线或失败保留允许展示的历史并明确标旧。失权、会话失效、模块关闭或来源改变仍撤下相应数据。未决按原号核验，不自动执行或重发。没有配置和存储迁移，停止新任务并核清在途后可按原流程回滚。
- 范围外包括站内切页、浏览器丢弃标签后重新导航、主动刷新页面、交易执行器、服务器采集和凭据保存策略。

## 原生跨所与合约价差双腿对照（2026-12-21，R2，回滚 v0.347.0）

用户指定沿用已发布的 CrossEx 双腿对照版。工作台 `7745181` 的 `modules/monitor/app/perpetual-panel.tsx` 为合约价差参考，工作台没有独立原生跨所交易页。两页保留原入口和行为，共用 `SpreadDesk.tsx` 和 `spread-desk.css` 的标题图形、交易所标识与页内定位。仅复用 CrossEx 的场所图形，未引入交易逻辑或整页样式。

[原生跨所](native-spread.md) 的 `native-desk.css` 负责账户概览、价差、两腿详情与委托区，保留桌面双栏和预览全宽。[合约价差](monitor.md) 的 `spread-monitor.css` 负责工作区导航、筛选、优先核对、实时排名及快速查看。沿用原图表与费用口径。视口验收覆盖桌面与窄屏、键盘焦点、草稿保留、盘口缺档、换标的、暂停与恢复。

## CrossEx 双腿对照（2026-12-21，R2，回滚 v0.345.2）

采用用户选定的双腿对照方案，对照工作台 `7745181` 的 `TradingTerminal.tsx`、`PositionsPanel.tsx`。在原交易终端内使用平台深色令牌，局部导航直接定位任务、盘口与委托、持仓和记录，不拆路由、不卸载草稿。宽屏按 A、B 并排，手机上下对照。保留账户记录按需读取和只读组合权限。盘口切换 1、3、5 档只改变已有深度的展示，卖一紧邻买一，缺档显示「—」，不会改变试算和下单数据。提示分级和任务数值口径见 [CrossEx](crossex.md)。

## 交易终端布局（R2，回滚版本 v0.277.0）

本次按用户选定的 A 版石墨雾蓝配色和 C 版分屏布局重排独立平台。该范围内的布局和视觉以用户选定的方案为准，替代上面第 2、3 条沿用工作台原样式的约定。工作台对照为 project_aggregation 的 `src/App.tsx`（7745181）和各模块已登记的来源。保留八个工作区、27 个页面入口、模块可用性和原地址，默认仍进运行状态。

- `TerminalShell.tsx` 与 `workspace-nav.ts` 管理导航，`shell.css`、`tokens.css` 与 `topbar-status.css` 提供共享布局和配色。桌面默认显示 76px 工作区栏，左上角按钮展开 264px 两列导航，继续读取已有展开偏好。加号打开全量入口，页面路径与服务器状态放到底栏。手机使用抽屉和底部快捷导航，短屏收起快捷栏。旧章节中图标栏、面包屑及手机入口的描述保留作历史记录。
- 标签只在本次页面会话中按模块保存解析过的路由。关闭当前标签时先转到右邻，没有右邻则回左邻。不会把查询串、表单或账户数据写入标签。只挂载当前页面，切页后原页面订阅随组件释放，原有共享缓存策略不变。[原生跨所委托草稿](native-spread.md#站内标签切换保留委托草稿2026-12-28r2回滚-v03981)由当前网页单独保留，关闭对应标签时丢弃。
- 资产总览可切换 7、30、90 天和全部区间。走势与区间变化同步，年化沿用完整历史。构成图按账本正估值汇总，不重复累加项目下的账户明细，不计出金，负值、缺价及旧值单独提示。
- 合约行情默认跟随当前页首行。选中组合时暂停列表，复用质量接口的同币种 1 小时盘口毛价差，按分钟绘制，缺口处断线。快速查看与原有行内详情、点击行查看 K 线分开。DEX 总览仅查询当前配对的历史，图表用中间价差和历史基线，开仓条件单列可成交或估算偏离，过期时不展示过线进度。
- 运行状态复用服务器负载和依赖故障记录。后台循环表分别显示巡检时间和在途任务数，缺少计数显示未知。离线、读失败或切回前台等待复核时，后台循环标注上次检查的绝对时间，隐藏旧在途数和相对时间。故障色带按所选区间分 60 格，当前连线另列。色带按[依赖故障时间线](observability.md)首页汇总展示历次运行，明细翻页不影响色带。采样空档、记录不全的格子显示斜纹，同格有故障时显示黄色斜纹。移动端优先显示图表，宽表只在本表内滚动。
- 账本和历史并行读取。历史响应从同一快照补充来源类型 `dataKind`，只有两份响应的导入时间和来源都一致才显示变化率和曲线。行情快看在其他窗口修改成本时恢复列表，分别检查外所参考价和换汇时间。标记价只显示标记价差，保留独立的资金费排序。主机重新读取时标出上次结果。旧服务未提供汇总时，更早的故障页未追上首页仍标为未知。
- 范围限于页面、对应样式、资产历史只读响应、测试及文档。保留现有请求、确认、登录和权限边界，不修改配置、存储、执行器或实盘规则。切页失败沿用分块重试与陈旧提示。版本回退按原升级流程切回 v0.277.0，无需迁移数据。

## 首次打开与切页（v0.73.0，R2）

离线浏览器验收使用生产页面包和临时 HTTP 服务。先运行 `pnpm build:web`，再运行 `pnpm test:web-browser`。使用本机 Chrome，或用 `CHROME_PATH` 指定可执行文件。CI 独立的 `web-browser` 任务分 5 片、每片 4 并发按最长优先运行这些用例，输出每个交互场景和名为 `web-loading-baseline` 的首屏 JSON。单独在本地保存同样的报告可设置 `TP_WEB_BASELINE_REPORT` 为输出文件路径。

**浏览器验收调度（2026-12-16，R2，回滚版本 v0.287.0）**

[CI 耗时追踪 #155](https://github.com/hxx344/trading-platform/issues/155) 的[基线运行](https://github.com/hxx344/trading-platform/actions/runs/49508937752)耗时 98 秒，三片各用 68、81、85 秒，其中 Node 测试分别为 34.11、36.19、42.56 秒。Node、依赖、签名器缓存均命中，Vite 约 0.6 秒。单独读取浏览器版本花了 3.28 至 5.91 秒。第三片的 Apyx 金库部署和 XYZ 分别耗时 16.42、18.34 秒。

- 版本检查与检出、依赖准备并行，测试前核对退出码。每片共用一个 Chrome 服务和临时 Node 编译缓存。单个测试文件进程内按构建目录复用已核验和压缩的只读页面资源，各用例仍独立创建服务、账户替身、登录会话和浏览器上下文。
- `platform-plan` 继续冻结所有分片共用的耗时快照。浏览器静态回退表来自上述运行的快照。按六个可用进程预计空闲时间依次分配文件，每片取两个进程的任务。[Node 24.15 的命令行入口会将文件重新排序](https://github.com/nodejs/node/blob/v24.15.0/lib/internal/test_runner/runner.js#L131-L148)，默认改用 `node:test` 的 `run({ files })` 保留顺序。仍隔离文件进程、输出场景结果和成功文件耗时，传入额外本地参数时保留命令行入口。
- 回放该快照时 Apyx 部署与 XYZ 分开，分配随以后实测变化。Apyx 部署替身场景在首次退避提示及外部绑定后用页面时钟推进重试和轮询。保留全部验收、原超时和预算。75 秒目标须在后续常规主线上验证，专项 systemd 运行另计。回退无需修改应用或数据。

`pnpm measure:web-capacity` 另外测量 Var/Lighter 空库和 210 配对满 14 天、600 标的 Var 筛选与原生详情往返。SQLite 和会话放在临时目录，测试结束后删除。该命令计入离页后 120 秒的真实休眠等待。各轮的分块字节、前端提交次数、服务视图耗时和请求见命令输出。预算与测量口径见[前端核查记录](reviews/2026-12-06-frontend-issue-audit.md)。

外壳和默认页「运行状态」随首页载入（v0.244.0 起；之前是配对组），其他页面及其专用样式在首次进入时载入。页面分块读取失败时，导航仍可使用，当前区域提供刷新按钮。静态文件保留原有登录检查与一年私有缓存。控制面和单进程服务在装载版本时为 JS、CSS 生成 gzip，按浏览器接受的编码回复原文或压缩内容，控制面切换页面版本后仍可提供上一版哈希文件。

登录后的 `GET /api/shell` 每 2 秒返回服务连接状态、已接入模块和行情开关代次。各页面只订阅自己的业务数据（v0.244.0 之前配对组另读 `/api/state?jobs=0`）。进入监控页才读取监控配置。导航摘要发现市场关闭或重新开启时撤销该市场的旧行情；页面核对当前市场的开关和代次后才展示报价。其他市场切换开关时，正在编辑的告警配置保留。快讯与异动行情的可用性共用摘要。令牌到期提示和在线更新沿用各自的读取周期，更新进行中继续在后台跟进。回退可使用 v0.72.1，加载优化无需迁移数据或配置。

**入口脚本、样式与更新弹窗瘦身（2026-12-17，R2，回滚版本 v0.302.0）**

- 将路由与导航依赖的请求编号校验、`VENUES` 与 `isNativeSymbol` 规则下沉至轻量共享模块（`src/trade-request.ts`、`src/core/venues.ts`、`src/live/native-symbol-rules.ts`、`web/src/native-pair-route.ts`），从首屏 `index` 剥离 `native-spread-form`、`contracts` 与 `perpetual-equities` 静态表（最终 `index.js` 解压 `179,423 B -> 108,944 B`）。
- 按模块把 `web/src/styles.css` 中的专用样式拆入对应页面/组件样式表，仅保留布局壳、设计令牌、`table.data`、`.visually-hidden` 与跨模块共用的系统页规则（最终入口 CSS 解压 `192,601 B -> 51,214 B`，gzip `28,971 B -> 9,912 B`）；多所共有或带局部覆盖关系的样式按原有层叠顺序在组件末端或父级之后导入。
- 系统更新弹窗正文（`UpdateDialog.tsx` 与 `updates-dialog.css`）改在点击打开时经 `Suspense` + `LazyBoundary` 懒加载，导航栏仅保留轮询与状态摘要。
- 生产构建入口总字节由 `583,535 B`（gzip `154,951 B`）降至 `371,669 B`（gzip `113,402 B`），且不增加额外首屏 HTTP 分块；回退仅需按原升级流程切回 v0.302.0，无需迁移配置或数据。

**渲染隔离与按需挂载（2026-12-17，R2，回滚版本 v0.302.0）**

- 首页外壳的 `available` 与令牌提示、`TerminalShell` 的工作区分组、侧栏导航与已开标签栏均按稳定字段 `useMemo` 与 `memo` 隔离，不再跟随 2 秒 `/api/shell` 状态轮询整树重渲染。
- `ExDivArbPage` 1 秒预览倒计时下沉到独立的 `ExDivOpenPreviewBox`/`ExDivClosePreviewBox`/`ExDivRebalancePreviewBox` 子组件并用可见性感知 `useCoarseNow(1_000)` 驱动（保留本地时差修正 `localExpiresAt`）；`MonitorExchanges`、`FourLegMetrics`、`OptionsPage` 确认弹窗与 `OptionsRfq` 报价弹窗的自定义 `setInterval` 统一改用 `startCoarseClock` / `useCoarseNow`，标签页隐藏即停并同步校验截至时间。
- 重算路径（`OptionsPage` 盘口曲线/收益图/任务卡片、`AssetPage` 资产筛选与 `originalById` 映射、`AssetComposition` 分块图、`MonitorRelated` 与 `ChainArbScan` 派生计算、`FundingArbPage` / `FundingArbReturns` 排行行与 `NewsList`）加上 `useMemo` / `memo` 与模块级 `Intl` 格式化器缓存；`NativeSpreadPage` 账户持仓明细、`trading-shared` 历史任务列表（均受控 `open` 同步）与 `CexWickPage` 已排除合约列表（展开后默认限前 100 条可一键切换全部）改为 `<details>` 展开后再挂载内部大表，不改变各交易页原有的倒计时、陈旧标记与提交前过期检查。

**交互安全、键稳定性、无障碍与精度修复（2026-12-17，R2，回滚版本 v0.302.0）**

- 列表稳定键：为 `NativeLadder` 梯度、`FundingBookPage` 账户网格与 `ApyxTradeTab` 规则列表引入内部 `clientKey`，仅用于列表行调和，在表单纯函数（`native-spread-form.ts`、`fundingbook-form.ts`、`apyx-exec-form.ts`）校验与提交前统一剥离并核对脏状态等价性。
- 同步防重入与请求号持久化：`ExDivArbPage`（含 KORU/EWY 调仓与按实仓同步恢复）、`TokenRegimePage`、`SettingsPage`、`OilRules` 对异步提交补充同步 `useRef` 锁与按钮禁用态；`PerpetualExit` 改为 `newRequestId`（未知结果保留原编号，确认完成或 4xx 拒绝后清理）；补充 `NativeSpreadPage`、`FundingArbPortfolio`、`AssetConnections` 按钮显式 `type`。
- 键盘可访问性与窄屏表格：`VarLighterMaker`、`VarLighterOrderBench` 与 `MonitorPerpetual` 为可点击表格行补充按钮交互与 `closest` 防误触（`MonitorPerpetual` 并显式区分负差/期内标注）；`VarLighterMaker`、`CexWickPage` 补全控件标签关联；`VarScreenerPage` 与 `TerminalShell` 状态指示圆点补充 `role="img"` 与 `aria-label`；`FundingArbReturns`（`.funding-arb-comparison`）、`AssetComposition`（`.allocation-list`）与 `NativeLadderSummary`（`.ns-ladder-summary`）套入 `.table-wrap` 容器。
- 十进制半入（half-up）精度：`apyx-exec-form.ts` 修复 `0.5` 单位正数半入舍入（如 `1.005 -> 1.01`）并新增 `web/test/apyx-exec-form.test.mjs`。

**样式令牌收敛与移动端表格治理（2026-12-17，R1，回滚版本 v0.302.0）**

- 清理 `styles.css`（收口至 154 行）、`shell.css`、`topbar-status.css`、`funding-arb.css`、`native-spread.css`、`options-iv.css`、`var-screener.css`，按第 3 条一并登记沿用工作台样式文件的改动：`asset.css`（对照 `modules/asset/app/globals.css`）、`aster.css`（对照 `modules/aster/dashboard/app/globals.css`）、`monitor.css`（对照 `modules/monitor/app/{design-tokens,globals,variational-session}.css`）、`options.css`（对照 `modules/greeks/app/static/style.css`）、`perpetual.css`（对照 `modules/monitor/app/{perpetual,perpetual-scanner}.css`）、`trading.css`（对照 `src/{trading,trading-execution}.css`）、`updates.css`（对照 `src/updates.css`）。
- 统一收敛硬编码颜色至语义令牌（69 处→41 处）、清理除 `[hidden]` 与 `prefers-reduced-motion` 之外的全部 `!important`（39 处→7 处，分布于 `monitor.css`、`options.css`、`perpetual.css`）、消除跨文件重复选择器，并在 `asset.css`（`.allocation-list` `min-width: 400px`）、`funding-arb.css` 与 `native-spread.css`（`min-width: 420px`）补充移动端 `.table-wrap` 最小宽度约束。

**大型页面模块化拆分与公用逻辑去重（2026-12-17，R2，回滚版本 v0.302.0）**

- 公用去重与死代码清理（随 批次 3 提交同步落盘）：移除 `StateViews.tsx` 未使用 `LoadingFallback` 与 `number-format.ts` 未使用 `formatPercent`，收敛仅内部使用符号的导出；合并 `trade-request-client.ts` 与 `domain-trade-requests.ts` 的 `readTradeRequest` 共用逻辑（保留 12 秒领域超时）；`PerpetualChart.tsx` 缓存模块级 `Intl.NumberFormat`；`VarLighterPage.tsx` 复用 `labels.ts` `clock`。
- 五大交易页拆分：`CexWickPage.tsx`（收口至 229 行）拆出 `web/src/cex-wick/` 共享块与 `OverviewTab`/`UniverseTab`/`SettingsTab`/`HistoryTab` 4 个 `lazy()` 路由页签分块（首屏状态返回前预取当前路由页签分块）；`TokenRegimePage.tsx`（508 行）、`ExDivArbPage.tsx`（含 KORU/EWY 调仓工作流）、`OptionsPage.tsx`（713 行）与 `MonitorPerpetual.tsx`（759 行）分别拆为 `web/src/{token-regime,exdiv-arb,options,monitor-perpetual}/` 静态子模块，保持原有 `lazy()` / 动态引用隔离与 `OptionsRfq` 非 `memo` 约定，最终产物共 172 份（低于 192 上限）。
- 延后项（R3）：Apyx 循环贷与代理金库重构（`ApyxLoopVaultPanel.tsx`、`ApyxFlashLoopTab.tsx`、`apyx-flash-loop-form.ts` 拆分与 `ApyxVaultOwnerPanel.tsx` 只读核验竞态保护）按 R3 边界与会话拆分约定延后至独立高风险会话处理，本次未改动。

## 监控数据的页面切换

三个市场的主报价、原油和海力士的公开交易所对比、已结算资金费及单所结算历史可以在当前页面会话内复用。复用只到原轮询期限，报价还要满足采集器或交易所的有效期，单所结算记录按两条腿各自的采集时间判断。切回后显示上次报价或结算快照的来源时间。历史到期后先显示快照，同时重新读取。切走即停轮询和在途读取，最多保留 32 份展示数据，超过 30 分钟的历史重新加载。手动刷新立即联系服务端。

关闭市场、切换采集代次或登录失效会撤销旧展示。Variational 每次进页都核实当前 token 对应的来源，认证价格失去确认后从对比表和关联配对移除。持仓、关联交易和入出场记录每次重新订阅都先经服务端核验当前会话、账户和权限，允许后才显示。执行盘口、预览、订单和 K 线沿用各自的读取规则。

资产同步或其他同范围写入与展示读取重叠时，页面丢弃写入前开始的应答，在这次读取的原时限内向服务端再核对一次。若补读仍遇到写入，页面显示读取失败，后续轮询继续。更换账户、导入、撤销权限或会话失效会终止对应旧读取。

## 页面一览

左侧栏按工作区分组（《导航按工作区组织》），工作区与页面顺序与 `web/src/workspace-nav.ts` 保持完全一致，共 **8 个工作区、32 个页面入口**（当前服务没有可用入口的工作区不显示）。

| 工作区 | 页面 | 地址 | 何时显示 | 本文小节 |
| --- | --- | --- | --- | --- |
| 总览与资产 | 总览驾驶舱 | `#/overview` | 总是显示（默认首页） | [全平台总览驾驶舱](global-risk.md) |
| 总览与资产 | 绩效归因 | `#/analytics` | 总是显示 | 《策略级绩效归因与执行质量页（`#/analytics`，R2，回滚版本 `v0.311.0`）》，口径见 [analytics.md](analytics.md) |
| 总览与资产 | 资产 | `#/asset` | 已配置资产账本（`modules.asset`），账本读取失败时也显示 | 《资产页》《资产页写入》《资产页同步与交易所连接》《资产页：Variational 复用共享会话表单（v0.163.1，R3，回滚版本 v0.162.1）》 |
| 总览与资产 | 持仓 | `#/positions` | 同资产（`modules.asset`） | 《持仓页与成交标记（Asset A-5）》 |
| 总览与资产 | AI 每日汇报 | `#/daily-report` | 总是显示 | 《AI 每日汇报页（`#/daily-report`，R3，回滚版本 v0.210.0）》，做法见 [daily-report.md](daily-report.md) |
| 市场与机会 | 行情监控 | `#/monitor` | 服务已接入非永续行情监控（Anthropic / 原油 / 金油比 / 海力士）或启用快讯「异动行情」（`state.monitor !== null` 且有可用项） | 《行情监控页》及其后 M-2a 至 M-3c 各节、《持仓页与成交标记（Asset A-5）》；「异动行情」页签见《EQN 快讯与异动行情》 |
| 市场与机会 | 合约价差 | `#/perpetual`（兼容旧链 `?monitor=perpetual...#/monitor` 无痕重定向） | 服务已接入永续行情监控（`state.monitor?.perpetual` 存在，开关关闭时仍显示入口便于开启） | 《合约价差独立入口（`#/perpetual`，R2，回滚版本 `v0.417.1`）》，详见 [monitor.md](monitor.md) |
| 市场与机会 | 快讯 | `#/news` | 已启用快讯（`modules.news`，默认开启，`"news": false` 关闭），后台启动期间也显示 | 《EQN 快讯与异动行情》，做法见 [news.md](news.md) |
| 市场与机会 | Var 标的筛选 | `#/var-screener` | 已启用 Var 标的筛选（`modules.varScreener`，默认开启，`"varScreener": false` 关闭） | 《Var 标的筛选页》，做法见 [var-screener.md](var-screener.md) |
| 市场与机会 | 币种阶段研判 | `#/token-regime`（单币详情 `#/token-regime/<id>`） | 命令行入口默认启用（`modules.tokenRegime` 为真时显示） | 《币种阶段与见顶见底研判页（`#/token-regime`，R2，回滚版本 v0.266.0）》，做法见 [token-regime.md](token-regime.md) |
| 交易中心 | 原油 | `#/oil` | 服务已接入原油执行（`modules.oil`） | 《原油页样式》《原油自动规则区块》《原油盈亏与资金费》，页面内容见 [oil.md](oil.md) 第 3 节 |
| 交易中心 | 海力士 | `#/hynix` | 同原油（`modules.oil`），两者共用执行账户 | 《海力士页》，页面内容见 [hynix.md](hynix.md) 第 3 节 |
| 交易中心 | 金油 | `#/goldoil` | 同原油（`modules.oil`），三者共用执行账户 | 《金油页（G1，v0.74.0）》，页面内容见 [goldoil.md](goldoil.md) 第 3 节 |
| 交易中心 | 跨所套利 | `#/native-spread`、`#/native-spread/<SYMBOL>/<long>/<short>`、`#/crossex`、`#/crossex/<longContract>/<shortContract>` | 原生跨所、原油、Var 标的筛选、合约价差监控任一可用，或已启用 CrossEx（`modules.crossExKoru`） | [跨所套利统一工作台](#跨所套利统一工作台r3) |
| 交易中心 | 交易账户 | `#/native-accounts`（聚焦单所 `#/native-accounts/<venue>`） | 总是显示 | 《交易账户独立模块与原生跨所页精简（`#/native-accounts`，v0.269.0，R3，回滚版本 v0.268.0）》 |
| 交易中心 | DEX 价差 | `#/varlighter`，子页 `#/varlighter/ready`（实盘）、`#/varlighter/settings`（设置）、`#/varlighter/arb`（自适应套利）、`#/varlighter/maker`（预测挂单）、`#/varlighter/order-bench`（下单测速）、`#/varlighter/accounts`（资产，v0.249.0）；v0.237.0 起其余旧子页地址回到总览 | 服务开启该模块（`modules.varlighter`，默认开启，`"varLighter": false` 关闭，遗留 `"external"` 折算为 `false`） | 《DEX 价差页》（以最上面三条「v0.249.0 资产」「v0.238.0 恢复」「v0.237.0 精简」为准，下面各条是历史做法），内容见 [varlighter.md](varlighter.md) 第 10 节、[dexspread.md](dexspread.md) 第 10–49 节 |
| 交易中心 | 除息套利 | `#/exdiv-arb`，子页 `#/exdiv-arb/desk`、`#/exdiv-arb/positions`、`#/exdiv-arb/settings`、`#/exdiv-arb/bitget-koru` | 启用除息套利（`modules.exdivArb`，默认开启；常驻只读监控，实盘需显式切换并录入/复用账户） | 《除息套利页（`#/exdiv-arb`，R3，回滚版本 v0.256.0）》《除息套利 Bitget 50× 跨所四腿 + 海力士保证金护盾页签（`#/exdiv-arb/bitget-koru`，R3，回滚版本 `v0.367.0`）》，内容见 [exdiv-arb.md](exdiv-arb.md) |
| 策略与风险 | 资金费组合 | `#/fundingbook`，子页 `#/fundingbook/plan`、`#/fundingbook/paper`、`#/fundingbook/settings` | 启用资金费组合（`modules.fundingbook`，默认显示入口但策略关闭，在本页设置里打开） | 《资金费组合页》，内容见 [fundingbook.md](fundingbook.md) |
| 策略与风险 | 资金费套利 | `#/funding-arb`（单币详情 `#/funding-arb/<crypto\|equity>/<SYMBOL>`） | 命令行入口默认启用（`modules.fundingArb` 为真时显示） | 《跨所资金费套利监控页（`#/funding-arb`，R2，回滚版本 v0.287.1）》，做法见 [funding-arb.md](funding-arb.md) |
| 期权 | 期权 | `#/options`，子页 `#/options/positions`、`#/options/orders`、`#/options/performance`、`#/options/rfq`、`#/options/ai`、`#/options/iv` | 已配置期权（`modules.options`，后台重试期间也显示）或启用 Deribit IV 监控（`modules.optionsIv`） | 《期权页》，做法见 [options.md](options.md) |
| 链上 | MEV 套利 | `#/mev`，子页 `#/mev/opportunities`、`#/mev/transactions`、`#/mev/pools`、`#/mev/settings`、`#/mev/deploy` | 启用 MEV 入口（`modules.mev`，v0.86.0 起默认显示；未启用时是启用向导） | 《MEV 套利页》《MEV 套利页：以太坊主网 PBS、二期订单流与远端节点 Worker 双平面》，做法见 [mev.md](mev.md) |
| 链上 | 链上折价套利 | `#/chain-arb` | 总是显示（未配置时可进入设置，监控关闭时可进入合约价差开关） | 《链上折价套利》，测算见 [chain-arb.md](chain-arb.md) |
| 链上 | 链上折价监控 | `#/onchain-discount`（单币取证 `#/onchain-discount/<id>`） | 命令行入口默认启用（`modules.onchainDiscount` 为真时显示，可在模块开关停用） | 《Top 100 链上折价与「砸盘 vs 超发」归因监控页（`#/onchain-discount`，2026-12-31，R2，回滚版本 `v0.430.8`）》，做法见 [onchain-discount.md](onchain-discount.md) |
| 链上 | Apyx 监控 | `#/apyx`，子页 `#/apyx/trade`、`#/apyx/wallet`、`#/apyx/history`、`#/apyx/flash-loop` | 命令行入口默认启用（`modules.apyx` 为真时显示） | 《Apyx 独立监控与 CoW Swap 实盘执行页》《Apyx apyUSD 单块循环贷页签》，做法见 [apyx.md](apyx.md) |
| 链上 | Cap YT | `#/cap-yt`，子页 `#/cap-yt/hedge`（对冲方案与空单）、`#/cap-yt/market`（全网与市场）、`#/cap-yt/alerts`（告警与配置） | 命令行入口默认启用（`modules.capYt` 为真时显示） | 《Cap Pendle YT-stcUSD 监控页（`#/cap-yt`，R3，回滚版本 v0.254.1）》，做法见 [cap-yt.md](cap-yt.md) |
| 研究室 | 历史回放 | `#/replay` | 总是显示（Wave 3 离线回放与多策略模拟，独立懒加载 `ReplayPage.tsx` + `replay-model.ts` + `replay.css`） | 做法见 [replay-sim.md](replay-sim.md)（R2，回滚 `v0.311.0`） |
| 系统 | 运行状态 | `#/status`（默认页：`#/`、空地址与未知地址，含已下线的 `#/pair/<配对>`、`#/aster-wick`，均落于此） | 总是显示 | F2、《日志页与定时摘要状态》、《ASTER 配对下线（v0.244.0）》 |
| 系统 | 日志 | `#/logs` | 总是显示 | 《日志页与定时摘要状态》 |
| 系统 | 拦截统计 | `#/crowdsec` | 总是显示 | [CrowdSec 拦截统计](crowdsec.md)（v0.273.0），常驻只读入口；v0.275.0 增加可筛选的封禁快照与告警，回滚至 v0.274.0 |
| 系统 | 操作审计 | `#/audit` | 总是显示 | [安全加固与操作审计](security-audit.md) |
| 系统 | 飞书告警 | `#/feishu-alerts` | 总是显示 | 《飞书告警页》，做法见 [feishu-alerts.md](feishu-alerts.md) |
| 系统 | 设置 | `#/settings` | 总是显示 | F3、《定时摘要间隔在设置页修改》、《导入面板：行情监控与资产账本》、《设置页：模块开关》 |

> **非页面固定入口**：左侧栏顶部另设「系统更新」按钮（点击懒加载弹窗，非路由页面；`GET /api/update` 返回非 404 时显示，见《系统更新（v0.51.0）》与 [update.md](update.md)）。

下面各节按接入批次记录当时的做法；后一批改掉前一批的地方以后一批为准（例如 F4 把总览与配对详情合并成配对组，A-2 去掉了 A-1 的只读提示，v0.244.0 把配对组整个去掉）。

## 范围与批次

| 批次 | 内容 | 风险 |
| --- | --- | --- |
| F1 | 页面骨架；ASTER 服务页按原有功能逐项迁移；页面的 CSP 不再放行内联脚本和样式 | R2 |
| F2 | 只读扩展：配对详情（余额走势、划转历史分页、结算依据）、ADL 事件与持仓、告警与运行状态（飞书发件箱、推送连接、请求权重、服务健康）；余额采样表（独立库文件，见 F2） | R2 |
| F3 | 划转参数入库（`config.json` 只作初值，同 `adl`）、设置页、导入入口并入设置 | R3，两路审查 |

步骤 5 实盘切换不等前端。

## F1

> ASTER 配对（含双边拆单）已在 v0.244.0 下线，本节是当时的记录；现状见文末《ASTER 配对下线（v0.244.0）》。

**页面**

- 源码在 `web/`，`pnpm build:web` 构建到 `web/dist/`（不进 git）。发布包带上 `web/dist/`，服务从安装目录的 `web/dist/` 读取。
- 只迁移 ASTER 服务页，即旧的 `ASTER_PAGE`：状态行、从工作台导入、保证金平衡配对与启停、最近划转、账户持仓、ADL 设置与事件、重新开始。文案、确认提示、请求编号沿用规则（应答到达前重试沿用同一编号）都照旧。
- 原油双腿原型（`src/main.ts`）的 `PAGE` / `LIVE_PAGE` 不属于本产品，保持原样。
- 从工作台复制 `StateViews.tsx`、`live-resource.ts`、`use-live-resource.ts`，以及设计令牌、面板、提示条、空状态等样式，文件头注明来源提交 `056e9c3`。请求层按本服务的接口约定（`x-pa-executor` 头、错误字段 `message`）重写。
- 读取改为共享读取层：页面隐藏或离线时暂停，恢复后立即重读；刷新失败时保留上次结果并标明不是当前数据；401 提示重新登录。间隔仍为 2 秒。

**服务**

- `GET /` 返回构建出的 `index.html`；`GET /assets/<文件>` 返回构建产物（须登录；文件名带内容哈希，缓存一年，`private`）。
- 页面 CSP：`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`。登录页仍是服务端生成的内联页面，头部不变。
- 启动和 `--check-config` 都会加载页面文件。缺少 `index.html`、带内联脚本或样式、出现非普通文件，都算失败：安装时配置检查不通过，保持原版本。
- 打包前必须先构建：`package.sh` 找不到 `web/dist/index.html` 就报错。CI 和发布流程在打包前运行 `pnpm build:web`。

**验证**

- 单元测试：页面文件的加载与拒绝条件、`/` 与 `/assets/` 的鉴权、响应头和 404；请求编号沿用规则。
- 安装测试：发布包带上页面文件，配置检查会加载它们。
- 浏览器：在替身 ASTER 上逐块走一遍（配对启停、ADL 保存与非法值提示、刷新中断时的陈旧提示；导入预览与重新开始依赖导入助手与停止的事件，由单元测试与代码对照覆盖），确认没有 CSP 报错，手机宽度下表格可横向滚动。

**回滚**：在服务器上执行 `sudo bash install.sh --version v0.4.4`。本批不改数据库，也不改配置格式。

## F2

> ASTER 配对（含双边拆单）已在 v0.244.0 下线，本节是当时的记录；现状见文末《ASTER 配对下线（v0.244.0）》。

只读扩展，不新增任何写操作，也不改划转与 ADL 的判断逻辑。

**余额采样**

- 单独的库文件 `samples.sqlite`（数据目录内，和告警发件箱 `notify.sqlite` 一样自带表结构），不给主库 `executor-live.sqlite` 加迁移：旧版本遇到更高的结构版本会拒绝打开，主库一迁移，回退到 v0.5.0 和安装脚本的自动回退都会起不来。删掉这个文件只丢走势历史。
- 服务层每 30 秒读一次各配对上划转检查存下的最新余额（只有启用的配对会被检查），两侧最早的接收时刻比该配对上一条样本晚 60 秒以上才记一条：多侧与空侧的可用余额和权益，以及当时是否晚于最近一笔划转的结算。划转核心不改。
- 保留 30 天，每小时清理一次。按每分钟一条算，一个配对 30 天约 4.3 万条。

**接口**（只读；除 `/api/ready` 外都要登录）

- `GET /api/transfer-pairs/<配对>/balances?range=6h|24h|7d|30d`：时间范围内每段取最后一条，最多约 720 个点。
- `GET /api/transfer-pairs/<配对>/history?before=<游标>&limit=<1–50>`：该配对的划转，新的在前，按 `(创建时刻, 编号)` 翻页，带结算依据（判定依据、回执流水号、结算说明、核对到的候选流水数、发送前快照覆盖的侧、余额刷新时刻、是否接管恢复）。
- `GET /api/adl/pairs/<配对>/incidents?before=<游标>&limit=<1–20>`：该配对的 ADL 事件，含证据、各合约进度和批次。
- `GET /api/ready`（v0.46.0 起，**唯一不用登录的 `/api/` 接口**，给外部巡检用）：就绪 200 `{"ready":true}`，否则 503 `{"ready":false}`，不带其他内容。只支持 GET。就绪 = 没在停止、持有写入租约、下面 `health.loops` 里每个循环最近 3 分钟内完成过一轮（按单调时钟算）；判定在 `src/runtime.ts` 的 `ready` 与 `loopsReady`。交易所读取失败不会让它变成 503。说明见 README《部署》与 [reviews/2026-11-16-ready-endpoint.md](reviews/2026-11-16-ready-endpoint.md)。
- `GET /api/status`：服务健康（启动时刻、库结构版本、WAL 大小、写事务统计、各循环最近一次成功与连续失败）、请求权重（本进程一分钟内用量、上限与 ADL 保留、交易所报告的出口 IP 本分钟用量、冷却）、推送连接（每个子账户是否连着、连上的时刻、最近一条消息、断开次数与最近原因）、飞书发件箱（是否配置、待发与失败重试条数、最近发送成功时刻、最近错误、最近 20 条）。配了巡检心跳时多一项 `watch`（v0.47.0 起）：推送地址、最近送达时刻与当时上报的就绪与否、连续失败次数、最近错误；不含令牌。「运行状态」页据此多一栏「副服务器巡检心跳」，有连续失败时标红。见 [watch.md](watch.md)。

**页面**

- 顶部分三页：总览（F1 原样）、配对详情、运行状态，用地址里的 `#/pair/<配对>`、`#/status` 区分，刷新和返回都停在原页。
- 配对详情：当前余额与设置、余额走势（多侧、空侧可用余额两条线，悬停看权益与差额；相邻样本间隔超过 3 分钟（长范围取每段时长的两倍）的时段断线）、划转历史（逐页加载，可展开结算依据）、该配对持仓、ADL 事件历史（逐页加载，可展开批次）。
- 运行状态：上面四块；推送断开、权重冷却、发件箱有失败重试时标红。
- 走势图从工作台复制 `modules/monitor/app/svg-plot.tsx` 与 `lib/svg-plot.ts`（提交 `8bc3bee`），去掉 Next.js 标记。
- 刷新：总览仍 2 秒；详情第一页与运行状态 5 秒；走势 60 秒。翻出来的旧页不自动刷新，同一编号以最新一页为准。

**验证**

- 单元测试：采样的节流、去重与保留期；走势分段取点；两个历史接口的翻页游标与上限、非法参数；`/api/status` 各块的内容与鉴权；发件箱与推送连接状态。
- 浏览器：替身 ASTER 上三页各走一遍，走势有数据与空数据、翻页、展开结算依据，确认没有 CSP 报错，手机宽度不横向溢出。

**回滚**：`sudo bash install.sh --version v0.5.0`。主库不变；`samples.sqlite` 留在数据目录里，旧版本不读它。

## F3

> ASTER 配对（含双边拆单）已在 v0.244.0 下线，本节是当时的记录；现状见文末《ASTER 配对下线（v0.244.0）》。

划转参数改由页面维护，加一个设置页，把导入入口并进去。涉及资金参数的写入（R3），两路独立审查。

**划转参数入库**

- 主库不迁移：划转参数本来就存在 `transfer_pairs` 每行的记录里，划转评估在发送前的写事务里会重读配对，参数在评估途中变了就放弃本轮、下一轮按新参数规划（已有逻辑）。
- 启动登记改为：配对第一次登记时用 `config.json` 里的 `transfer` 作初始值；已登记的配对保留库里的参数，配置文件里的值与库里不同时只写日志提示“以页面为准”，与 `adl` 相同。换了账户的配对照旧重新登记为停用，参数仍沿用库里的。配置里删掉又加回的配对沿用库里上次的参数。
- 新接口 `POST /api/transfer-pairs/<配对>/config`（须登录，`x-pa-executor` 头，带 `requestId`）：字段同 `transfer`（门槛、最小与单次上限、保留比例、两侧固定保留额、冷却、检查间隔），按 `parseTransferConfig` 的严格模式校验（字段须齐全，`null`、对象、列表、布尔都拒绝，不补默认值）；另须带 `expected`（草稿开始时的完整参数），与库里当前值不一致时返回 409 `config_changed`；同一请求编号重放返回当前结果，编号用于别的内容时拒绝；写入后立即生效，记事件 `transfer-pair-config`（带改前与改后）。
- 检查间隔会改变请求权重：写入前按改后的间隔重算全部配对的空闲用量，超过本进程的每分钟上限减 ADL 预留就拒绝并说明能用的最小间隔。启动时若库里的间隔让用量超过上限，只记日志与页面提示，不拒绝启动（限速器照常拒绝超额请求）。
- 配对启用中也可以修改；有未结清的划转时照样写入（已发出的划转不受影响）。

**设置页**

- 新增第四页 `#/settings`：每个配对一块，显示当前划转参数并可修改（数值输入、默认值提示、提交前确认改动项）、ADL 自动减仓与单批上限（从总览移来，总览只保留只读显示），以及“从工作台导入配对”（从总览移来）。
- 表单在服务端返回错误时保留输入并显示原因；保存成功后以服务端返回的值为准。刷新时不覆盖正在编辑的输入。
- 保存时带上草稿开始时的参数（`expected`），期间被其他页面改过就拒绝（`config_changed`），输入保留，可点“载入最新值”放弃草稿；页面数据陈旧时两个保存按钮都禁用。改参数发一条飞书通知，只列改动字段。

**验证**

- 单元测试：首次登记用配置初值、已登记保留库值并提示；接口校验、请求编号重放与复用、权重超限拒绝、评估途中改参数放弃本轮；鉴权与写请求头。
- 浏览器：替身 ASTER 上改一项参数并看到下一轮按新值规划；非法值与权重超限的提示；导入入口在设置页可用；手机宽度不溢出。

**回滚**：`sudo bash install.sh --version v0.6.0`。主库不变；旧版本启动时会用 `config.json` 的 `transfer` 覆盖页面改过的参数，回退前把页面上的值抄回 `config.json`。安装脚本自动回退到 v0.7.0 之前的版本同样会用 `config.json` 的 `transfer` 覆盖页面改过的参数，配对保持启用；建议页面改完后同步写回 `config.json`。

## 原油页样式（v0.8.1）

原油页（`web/src/OilPage.tsx`）按旧工作台原油交易页（`OilTradingPage` / `TradingSpread` / `TradingExecution`）的结构排版：价差与持仓并排，下面是任务和下单表单（v0.50.0 起没有额度条），确认前在表单上方显示预览卡片。样式从工作台复制到 `web/src/trading.css`，来源是 `src/trading.css`（提交 `a12e583`）和 `src/trading-execution.css`（提交 `1d06abd`），只保留原油页用到的规则，规则内容不改。本服务另需的样式写在 `styles.css` 末尾的原油页一节。数据读取、请求编号和确认逻辑都没改。

**回滚**：`sudo bash install.sh --version v0.8.0`。只改页面，不改接口、数据库和配置。

## ASTER 页面按工作台重排（F4）

> ASTER 配对（含双边拆单）已在 v0.244.0 下线，本节是当时的记录；现状见文末《ASTER 配对下线（v0.244.0）》。

2026-11-13 按《页面开发规则》第 2 条返工：F1–F3 的 ASTER 页面是照本仓库旧的手写页迁移的，没有照工作台 ASTER 模块排版。只改页面，不改接口、执行逻辑、数据库和配置。

**对照的工作台页面**：`modules/aster/dashboard`（提交 `b2fae14`）的 `app/page.tsx`（顶栏、页头、功能标签）、`components/pairs-workspace.tsx`（配对组）、`pair-adl-panel.tsx`、`pair-account-positions.tsx`、`account-positions-table.tsx`。

**页面结构**

- 外壳照工作台 ASTER 页：顶栏品牌、页头（标题、连接状态、写者代次与更新时刻）、下划线式功能标签：配对组、运行状态、设置，配了原油时加“原油”。实盘提示条当时保留，v0.29.2 去掉（见文末）。
- 配对组（`#/`、`#/pair/<配对>`，原“总览”和“配对详情”合并）：标题行带配对选择；配对状态面板（运行指示、启用 / 停用、A/B 两侧权益与可用四格、当前划转与说明）；下面左右两栏——左栏 A、B 账户持仓（工作台持仓表的列，本服务没有的杠杆、占用保证金、强平价不显示）、两侧多空核对、余额走势，以及折叠的划转记录、ADL 事件记录、配对设置（划转参数与 ADL 设置，从设置页移来）；右栏 ADL 应急处理（已保存配置、单批上限、最近补查、当前事件与“重新开始自动减仓”）和保证金平衡（说明、最后划转、最近检查、触发差额与单次范围、转出侧保留）。
- 设置页只剩“从工作台导入”与请求权重说明；运行状态页内容不变，改用同一套面板样式。

**样式**

- `web/src/aster.css` 复制自工作台 `modules/aster/dashboard/app/globals.css`（提交 `b2fae14`）：只取上述页面用到的规则，规则内容不改；每条选择器前加 `.aster-desk ` 限定范围（工作台的 `.panel`、`.muted` 等类名与 `styles.css` 同名，不限定会改到原油页）；调色板从 `:root` 移到 `.aster-desk`；`body` 规则作用在 `.aster-desk`，标题、表格、表单元素（`h2`、`table`、`label` 等）的基础规则只作用在包住 ASTER 页内容的 `.aster-module` 内，原油页在它外面。
- 工作台 ASTER 页的按钮、下拉、表格单元格来自 shadcn（Tailwind）。本服务不引入 Tailwind：按钮沿用已复制的工作台主界面 `.button`，标签页照工作台标签的 `data-slot`/`data-active` 写法套用复制来的 `.workspace-navigation` 规则，表格单元格、输入框、开关、下拉按 `components/ui/table.tsx`、`input.tsx`、`switch.tsx`、`select.tsx` 的类名换算成普通 CSS 写在 `aster.css` 末尾并注明（开关是带 `role="switch"` 的复选框，下拉用原生 `select`）。
- 划转记录、ADL 事件记录只在展开时挂载，折叠时不轮询；配对设置第一次展开后保持挂载，点“ADL 设置”会展开它并聚焦单批上限。

**验证**：替身 ASTER 上配对组、运行状态、设置三页与原油页各走一遍；1280 与 390 宽度和工作台同页面截图对比；无 CSP 报错、手机宽度无横向溢出；启用 / 停用、保存划转参数与 ADL 设置、导入入口照常可用。

**回滚**：`sudo bash install.sh --version v0.8.1`。只改页面。

## 日志页与定时摘要状态（v0.10.0）

**对照的工作台页面**：工作台没有日志页，按《页面开发规则》第 2 条用本服务运行状态页的部件拼：`panel` + `section-head`、按钮组（同余额走势的时间范围按钮，`aria-pressed`）、`table.data`、分页历史（`paged-history.ts`，与划转记录同一套“最新一页 5 秒刷新、更早的按需读取”）、`StateViews.tsx` 的加载与错误状态。

**页面**

- 新标签「日志」（`#/logs`，在 `.aster-module` 内，与运行状态同级）：时间、级别（告警 / 问题 / 信息）、内容三列，新到旧；按钮切换“全部”和“告警与问题”（分别读 `/api/logs`、`/api/logs/problems`）；底部“加载更早的记录”。级别由服务端按行首“告警：”与失败、出错、断开等关键词判断。
- 运行状态页在飞书发件箱下加「飞书定时运行摘要」：间隔与发往哪个机器人（定时机器人或告警机器人）、下次发送、最近成功、最近错误。

**样式**：只在 `styles.css` 加两条 `table.data.log-table` 规则：内容列换行显示（等宽字体），手机宽度表格不设最小宽度，避免日志表横向滚动。

**回滚**：`sudo bash install.sh --version v0.9.0`（先按 README 删掉 `config.json` 的 `summary` 与 `secrets.json` 的 `feishuScheduled`；页面导入配对时会自动写入 `feishuScheduled`，自己没写过也要检查）。

### 定时摘要带原油、期权段（v0.200.0，R2，回滚版本 v0.199.1）

- 卡片在配对之后为已配置且未关闭的原油、期权各加一段（`src/service/summary-modules.ts`），只列模块状态、最后成功读取时间、未结束任务数与待人工核对任务数，不列金额、不跨币种相加。关闭的模块不在 `activeConfig` 里，没有这一段。
- 数据来源都是页面已有的只读状态，不向交易所发请求，不触发交易、恢复或自动处理：原油取各执行账户最后一次成功的持仓快照（取最旧的一个）与执行器任务表（原油、海力士、金油与原生跨所共用，四腿按组计；待人工核对为未确认的 `attention` 任务，它们是已结束任务，不计入未结束）；期权取引擎状态视图里最后一次无错误的对账时间、进行中的任务数和 `recovery_needed` 任务数，未启动时写原因，读取时间与任务数写“未知”。
- 超过 3 轮账户读取（原油持仓 15 秒一轮、期权对账 15 秒一轮，即 45 秒）没有成功读取就标“数据过期”与最后成功读取的时间；最近一次读取失败另起一行写原因；某段读取抛错时该段写“读取失败”，其他段与 ASTER 部分照常发送。
- 没有配对但有原油或期权段时照常发送，标题为「运行摘要」，不显示 ASTER 的合计浮盈亏、推送与请求权重；三者都没有时仍跳过本期。有配对时 ASTER 部分与排程不变。各段只有几行且整段保留，计入卡片大小上限，放不下时照旧少展开配对。日志写“定时运行摘要已发送（1 个配对、原油、期权，定时机器人）”或“（原油，定时机器人）”。
- 运行状态页摘要面板的说明文字补了一句模块段。回滚：`sudo bash install.sh --version v0.199.1`，没有数据或配置变化；回滚后只有原油、期权时又不发。

## 定时摘要间隔在设置页修改（v0.10.1）

**对照的工作台页面**：工作台的定时通知间隔只在环境变量里改；表单照本服务「配对设置」的写法（`pair-settings-form form-stack` + `settings-form-grid`、字段下方 `small` 提示、错误在按钮上方、成功在按钮旁），外层用 `execution-live-state` 留边距。

**页面**

- 设置页在「从工作台导入」下加「飞书定时运行摘要」：间隔（分钟，0 关闭）、「保存间隔」（没改不可点）、「立即发送一张」（未配置机器人或已关闭时不可点）、「撤销修改」。右上角写发往定时机器人还是告警机器人。
- 保存后页面的值优先于 `config.json` 的 `summary.intervalMinutes`，重启后保留；下一张在一个间隔之后。立即发送在几秒内发出（服务刚启动约 2 分钟内会等持仓与余额读到），之后按间隔继续。
- 运行状态页的摘要面板写出间隔来自页面还是 `config.json`，「最近成功」后写发到了哪个机器人。

**接口**：`POST /api/summary/interval`（`{"intervalMinutes": n}`，0–1440 整数）、`POST /api/summary/send`（`{}`），都要登录与页面请求标记，返回摘要状态。

**回滚**：`sudo bash install.sh --version v0.10.0`。页面设置的间隔存在 `notify.sqlite` 新加的列里，v0.10.0 不读，回滚后按 `config.json` 的间隔发送。

## 期权页（v0.11.0）

**对照的工作台页面**：工作台期权模块 `modules/greeks/app/static/index.html`、`app.js`、`style.css`（提交 `2f0593d`）。页面 `web/src/OptionsPage.tsx`，表单与计算在不依赖 DOM 的 `web/src/options-form.ts`（有单元测试）。顶部「期权」标签只在 `GET /api/options/state` 有应答时出现。

**页面**：执行台（指标行、期权链、策略腿与到期收益图、Greeks 汇总、执行控制、账户保证金健康度）、持仓（持仓、近期成交）、组合执行（进行中 / 历史任务卡片）。开平仓先生成计划，再在确认对话框核对腿、金额与净价限制并勾选后提交；请求编号沿用 `RequestIds`。RFQ 与收益统计不在本批（G2）。

**样式**

- 工作台样式复制到 `web/src/options.css`，每条规则加 `.options-desk ` 前缀，文件头写明来源与提交号；只保留本页用到的规则，规则内容不改。
- 在 `main.tsx` 里排在 `styles.css`、`aster.css` 之后引入。外壳根元素是 `.aster-desk`，`aster.css` 里 `.aster-desk .muted / .panel / .button / .count` 的规则会盖过期权页样式，所以 `styles.css` 末尾的期权页一节用 `.aster-desk .options-desk` 前缀把行高、溢出、按钮换行和计数边距恢复成工作台的样子。
- CSP 不允许行内样式：到期收益图与进度条用 SVG 画，不用 canvas 和 `style` 宽度；策略腿表在窄屏横向滚动（`.strategy-body .legs`）。
- 确认对话框的计划倒计时按收到计划时的本机时间加上计划有效期计算，不用服务器时间戳相减，避免本机与服务器时钟偏差；到期后取消勾选并禁用提交。

**导入面板**：预览列出工作台期权账户（打码 UID、能否导入及原因），勾选「导入期权账户」后随导入一起写入（默认不勾选）。

**回滚**：`sudo bash install.sh --version v0.10.1`（先按 [options.md](options.md) 第 4 节删掉 `options` 与 `bybitOptions`）。

**G2a（v0.13.0）**：执行控制底部“计划开仓”一行改为定时开仓状态（下次时间 / 窗口中 / 已关闭）和“打开定时 / 关闭定时”按钮，打开前 `confirm()` 列出时间、策略、数量、上限与 IOC 设置（文字在 `options-form.ts` 的 `autoOpenConfirm`）；提示条与“LIMIT / BBO”标记随 IOC 设置变化；委托明细执行列区分 BBO / IOC；定时任务卡片标题前加“定时”标签。工作台的定时开仓开关在环境文件里，这里是页面新增的。

**G2b 收益（v0.14.0）**：对照工作台 `modules/greeks/app/static/index.html` 的 `pane-perf`、`performance.js` 与 `style.css` 的 `performance-*` 规则（提交 0c5a219）。第四个标签“收益”（`#/options/performance`）：标题“策略实盘收益 · 按每次组合开仓累计”，工具条（同步状态、结算币种选择、刷新），四个统计数（到期组合综合净收益、纳入统计的到期组合、胜率、采样最大回撤），综合曲线，“每次开仓收益详情”与覆盖说明，每组一个可展开的 `<details>`（金额六项、说明、待核对原因、该组持仓盈亏采样曲线、逐笔成交），页脚口径说明。差异：曲线用本服务的 `SvgPlot`（工作台手画 SVG 三次曲线），断开位置由接口的 `gapBefore` 给出（抽稀后的点距不能再用来判断缺口）；每组采样曲线只在展开时画；曲线上的圆点约每 ⌈n/80⌉ 个点画一个（另加最后一点与结束点，结束点放大），采样数显示接口抽稀前的真实采样数。读取每 30 s 一次，只在本标签打开时读；读失败保留上次结果并在状态行说明。还没有数据时币种显示 USDC；所选币种与展开的组合由期权页保存，切换标签再回来不丢。样式按原规则复制到 `options.css`，加 `.options-desk ` 前缀；曲线容器的高度（280px，窄屏 240px）是本服务自己的规则 `.performance-plot`（SvgPlot 需要容器给高度）。回滚：`sudo bash install.sh --version v0.13.0`。

**G2c 组合询价（v0.17.0）**：对照工作台 `modules/greeks/app/static/index.html` 的 `pane-rfq`（第 153–176 行）、`app.js` 的 `renderRfq` / `quoteLegComparison` 与 `style.css` 的 `rfq-*` 规则（提交 2f0593d）。第五个标签“组合询价”（`#/options/rfq`，组件 `web/src/OptionsRfq.tsx`）：标题与状态标签，说明行加“创建 RFQ ↗”“取消询价”，询价 ID / 类型 / 有效期 / 报价数，每家报价一张卡（做市商与覆盖腿数、到期与剩余秒数、报价净额、链净额差、预估手续费、执行按钮、不能执行的原因，逐腿对比），执行确认对话框沿用 `trade-dialog`（腿与价格、三项金额、风险说明、勾选后提交）。差异：创建用执行台当前的策略与数量，发起前 `confirm()`；报价是否可执行、净额与手续费由服务算好，页面不自己算；确认绑定报价内容指纹（`quoteFingerprint`），报价更新后取消勾选并提示，报价消失或已提交时自动关闭；剩余秒数按服务时钟换算。读取在询价未结束时每 2 s、否则每 5 s，切走本标签即停。创建沿用 RequestIds，应答丢失时再点用同一请求编号核对。纯函数在 `options-form.ts`（`rfqCreateBody`、`rfqExecuteBody`、`rfqCreateProblem`、`rfqOpen`、`quoteFingerprint`、`quoteSecondsLeft`）。样式按原规则复制到 `options.css`，多选择器规则只取 rfq 部分，加 `.options-desk ` 前缀。回滚：先确认没有未结束的询价，再 `sudo bash install.sh --version v0.16.0`。

**M50 同时开 BTC 永续（v0.137.0）**：工作台没有对应页面，是本服务新增的，范围与行为见 [options.md](options.md)「M50 同时开 BTC 永续」。执行台在结构选 M50 时多一栏（沿用 `.field` 与 `.quantity-row`：下拉「不开 / 25% / 50% / 75% / 100% / 自定义」加百分比输入，默认不开、不持久化），比例无效时开仓按钮禁用，改比例会取消风险勾选；确认框的 `.plan-legs` 里多一行永续（沿用 `.plan-leg`，不下单时方向标记不着色），风险说明与勾选文字各加一句；「组合执行」任务卡片多一行永续（沿用 `.execution-leg`）。全部沿用已有样式，没有新增 CSS。纯函数在 `options-form.ts`（`parseHedgeRatio`、`hedgePlanLines`、`hedgeTaskLine`，`planBody` 多一个参数）。回滚：`sudo bash install.sh --version v0.136.0`（先看 options.md 该节的回滚说明）。

**Deribit IV 监控（v0.181.0）**：工作台没有对应页面，为本服务新增，范围与口径见 [options.md](options.md)「Deribit IV 监控」。期权页新增第 6 个页签「IV 监控」（`#/options/iv`，组件 `web/src/OptionsIv.tsx`，无 DOM 纯函数 `web/src/options-iv-form.ts` 与类型 `web/src/options-iv-types.ts`）：顶部 BTC / ETH 双币切换卡、状态信号条、6 格核心指标（DVOL、365D 分位/Rank、15D RV 与溢价、近远月 ATM IV、期限坡度、远期 25Δ 偏度）、DVOL/RV 历史曲线与期限结构曲线（均复用 `SvgPlot`，零内联样式）、60–210D 远期平值跨式参考表、带方向/档位/排序/双边报价筛选的远期低波候选合约表，以及可折叠飞书阈值告警面板（含 `expectedRevision` 乐观锁与未保存草稿保护）。未配置 Bybit 期权时，`OptionsPage` 在 `#/options` 直接展示「IV 监控」且不轮询 `/api/options/state`。样式全部使用设计令牌写在 `web/src/styles.css` 末尾的 `.options-desk .iv-*` 小节。验证：`scripts/dev-options-iv.ts`（`--with-desk` 六页签与默认无 Bybit 独立模式）在 1280px 与 390px 宽度通过交互、横向滚动、零溢出与零 CSP 报错验收。回滚：`sudo bash install.sh --version v0.180.0`。

**AI 提案与跨到期日组合手动确认（v0.191.0，R3）**：工作台没有对应页面，为本服务新增，范围、安全边界与回滚见 [options.md](options.md)「AI 提案与跨到期日组合（agy -p，手动确认）」。仅在已配置 Bybit 期权（`deskEnabled`）时新增懒加载子页签「AI 提案」（`#/options/ai`，组件 `web/src/OptionsAi.tsx`，无 DOM 纯函数 `web/src/options-ai-form.ts` 与类型 `web/src/options-ai-types.ts`）：状态摘要栏（Bybit 账户持仓/跟踪态、上次运行与下次定时分析、手动触发「立即分析」及带 `runId` 核对的「中止分析」）、`agy` 凭据过期横幅与 `agy acp --login` 恢复指引、最新提案主卡（服务端按实时 Bybit 链重算的 4 项 KPI、逐腿合约/到期日/买卖/数量/实时盘口表、单到期日基于 `payoffCurve`/`payoffAt` 绘制 SVG 到期盈亏图 / 跨到期日展示路径风险文字说明、市场判断/策略逻辑/止盈/失效/风险提示、风控拦截与阻塞列表、「带入确认框开仓 / 平仓」与「忽略」按钮）、可折叠的设置面板（`baseRevision` 乐观锁、未保存草稿保护与主动载入最新设置）及提案记忆/历史/运行日志面板。点击确认后复用共用 `PlanDialog`（仅传 `proposalId`，显示每条腿独立到期日、保守最大亏损、净支出/净收入提示与跨到期日/裸卖确认提示，经现有 `submitDomainTrade` 与 `RequestIds` 提交），`TaskCard` 为 `ai_custom` 任务显示「AI 提案」标识。样式全部使用设计令牌写在 `web/src/styles.css` 末尾的 `.options-desk .ai-*` 小节，零内联样式。验证：`scripts/dev-options-ai.ts` 离线替身在 1280px 与 390px 宽度走通跨期对角开仓确认并跳转 `#/options/orders` 成交展示、持仓态拦截、单期 SVG 到期盈亏图、忽略操作、风控拦截禁用、凭据过期横幅、设置保存，确认零横向溢出（表格在 `.ai-table-wrap` 内滚动）、零 JS 报错与零 CSP 违例。回滚：`sudo bash install.sh --version v0.190.0`（不改 `config.json` 与 `secrets.json`）。

**期权链多到期日切换查看（R2）**：工作台只展示策略默认到期日，本服务在执行台 `ChainPanel` 新增 Bybit 全部可用到期日下拉切换（`#optionsChainExpiry`，含 UTC 日期/星期/服务快照基准 DTE 与「策略推荐」标记）：默认跟随当前策略推荐到期日（铁鹰/宽跨最近周日、M50 约 14 天，编辑数量或切至子页签再返回不闪烁、不重跳），切换开仓结构自动恢复跟随；手动查看其他到期日时展示「仅查看 … · 非下单腿」提示、工具栏策略实际到期日摘要与「切回策略推荐」按钮，不在 `LEG` 列误标 `B`/`S`，仅在同位行权价 `STRIKE` 列标注 `策略 买/卖C/P`（当前到期日不存在的行权价不凭空补行，在页脚列出完整策略腿参照），且不影响 `POST /api/options/plans` 与 `PlanDialog` 下单边界。`deltaCell` 对空或缺失 ticker 返回的 `delta: null` 渲染 `--`，`ChainPanel` 在切链加载/失败时渲染 `.empty-cell` 提示。新增样式放在 `web/src/styles.css` 末尾（权重高于懒加载的 `options.css`），零内联样式。回滚：`sudo bash install.sh --version v0.192.1`。

**自定义多腿策略导入与同步 BTC 永续对冲（v0.256.0，R3）**：工作台没有对应页面，为本服务新增，范围、安全边界与回滚见 [options.md](options.md)「自定义多腿策略导入与同步 BTC 永续对冲」。`#/options` 执行台 `#optionsStrategy` 下拉新增「自定义组合」（`manual_custom`）：支持标准策略 JSON 一键粘贴导入（清晰中文校验报错）、1–4 腿手动编排（到期日/行权价/Call|Put/买卖/数量，并在切至未缓存到期日后自动同步匹配合约代码）及从 `ChainPanel` 行内快捷点击「买 / 卖」增删腿，可选设置固定目标数量的同步 `BTCUSDT` 永续（仅页面会话有效、不落盘配置）。草稿经 `POST /api/options/custom-preview` 实时向服务端核对盘口、Greeks、保守保证金、保守最大亏损与裸卖风险（单到期复用 `PayoffChart` SVG，跨到期日展示 `.custom-cross-note` 路径风险说明；在 `OptionsRfq.tsx` 显式标明不走组合询价），沿用共享 `PlanDialog`（含裸卖警告、可选对手价 IOC、固定永续明细与比例缩放说明）确认后提交实盘并在成功受理后清空当前草稿，支持多组不重叠并发与在 `#/options` / `#/options/positions` 按组平仓。纯函数在 `web/src/options-form.ts`（`web/test/options-form.test.mjs`），新增样式写入 `web/src/styles.css` 末尾（`.options-desk .chain-quick-*`、`.options-desk .custom-*`），零内联样式；替身后端 Playwright 验收 `web/browser/options-custom.test.mjs` 覆盖 1280px 与 390px 宽度及零 CSP 违例。回滚：`sudo bash install.sh --version v0.255.1`（`v0.255.0` 亦适用）。

**AI 提案内容与页面精简（v0.287.0，R2）**：重构 `#/options/ai`（`web/src/OptionsAi.tsx`、`web/src/options-ai-form.ts`、`web/src/options-ai-notice.ts`、`web/src/options-ai.css`）为决策优先卡片，范围与后端约束见 [options.md](options.md)「AI 提案内容与页面精简」。顶部精简为单行控制栏与 3 枚状态胶囊；最新提案提升至跟踪持仓组之前，按 `open` / `close` / `hold` / `wait` 分态展示，隐藏「无/不适用/无额外风险」等占位框与空表；`open` 改为 4 格 KPI + 5 列合约腿表（方向 / 合约与用途含 DTE / 数量 / 参考价与买一卖一 / Δ 与 IV）+ 紧凑止盈/失效/风险条；`close` 直列匹配目标组及腿胶囊；历史超长提案正文与市场研判默认折叠至 `<details class="ai-subfold">` 按需展开；底部设置与运行/记忆/历史面板保持折叠并显示精简摘要。导航提醒抽离至无依赖的 `web/src/options-ai-notice.ts`，AI 专属样式全部复用 `tokens.css` 令牌并迁至随 `OptionsAi.tsx` 懒加载的 `web/src/options-ai.css`（零内联样式，严守 600KB 首屏入口预算）。验证：`web/browser/options-ai-multi-group.test.mjs` 与 `web/browser/loading.test.mjs` 在 1280px 与 390px 宽度覆盖全分态展示、懒加载样式优先级、首屏分块预算、零横向溢出与零 CSP 违例。回滚：`sudo bash install.sh --version v0.286.0`。

## 行情监控页（Monitor M-1）

**对照的工作台页面**：`modules/monitor/app/anthropic-panel.tsx`（提交 `35ebb94`）与 `spread-chart.tsx`（`4be9aa4`），按它在工作台 Hub 里嵌入显示的样子（不显示工作台顶栏）。数据规则复制自 `lib/anthropic-history.ts`（`35ebb94`）、`lib/market.ts` 与 `lib/chart-ranges.ts`（`8470785`）、`lib/chart-sampling.ts`（`7581e78`），放在 `web/src/monitor-history.ts`；走势图用已复制的 `svg-plot.tsx`。

**页面**：新标签「行情监控」（`#/monitor`，只在 `/api/monitor/state` 有应答时显示，与原油页一样在 `.aster-module` 外）：工具栏（对比合约 xyz:ANT / io:ANTH / Lighter RH、刷新）、状态行、股数说明、各类错误与快照提示、四格读数、走势图（溢价率 / 每股价差 / 每股价格，1 周 / 1 月 / 全部）、近期观察、如何比较、数据来源与覆盖范围。文案沿用工作台，股数说明改为“服务配置股数”。没做成交标记、技术指标、股数同步。

**样式**：`web/src/monitor.css`，来源是工作台 `modules/monitor/app/design-tokens.css`（`9ca6f68`，令牌放在 `.monitor-desk` 上）与 `globals.css`（`77f3cf2`，本页用到的规则，顺序与数值不改，选择器加 `.monitor-desk ` 前缀）；另有 preflight 的几条与 ASTER 外壳泄漏规则的复位，取法见 [docs/monitor.md](monitor.md) 的 M-1 实施记录。不引入 Tailwind，无内联样式（图表提示框位置沿用 `svg-plot.tsx` 的 CSSOM 写法）。

**验证**：`scripts/dev-monitor.ts` 替身行情下在浏览器里切换对比合约、图表标签、时间范围、展开来源、悬停提示；DOM 内只有 `svg-plot` 提示框的 CSSOM 定位。

**回滚**：`sudo bash install.sh --version v0.11.0`（先删掉 `config.json` 的 `monitor`）。

## 资产页（Asset A-1）

**对照的工作台页面**：`modules/asset/app`（提交 `0014655`）的 `dashboard.tsx`（页头、标签、六格汇总、资产明细表与交易所分项、分交易所合计、历史记录与出金记录）、`asset-trend.tsx`（资产变化走势、年化与上月指标、每月表现）、`daily-changes.tsx`（每日波动）、`withdrawals-panel.tsx`、`cash-flows-panel.tsx`。方案与接口见 [asset.md](asset.md)。

**页面**

- 标签“资产”（`#/asset`），只在 `/api/asset/state` 有应答（服务配置了 `asset`）时显示。页面放在 `.aster-module` 之外，外层是 `.asset-desk`；三个子页“资产总览 / 历史记录 / 出金记录”照工作台的标签排。
- 只读：工作台的同步、添加资产、改汇率、记出金、登记资金流、连接交易所等入口都不显示；顶部固定提示数据停留在导入时刻。没导入时显示空状态：指向设置页「从工作台导入」（带跳转按钮），手工导入命令作为备选。
- 与工作台不同：历史记录的“查看明细”在表格上方原位展开面板（工作台是弹窗，本页没有复制弹窗组件）；每日波动展开时才读取 `/api/asset/daily-changes`；资金流面板只有记录列表、审计历史和作废记录，没有登记表单。
- 文案与格式化（金额、过期标签、汇率状态、历史来源、交易所分项说明、每日波动排序、资金流行）照工作台写在不依赖 DOM 的 `web/src/asset-format.ts`，由 `test/asset-format.test.ts` 覆盖；合计与指标由服务端用复制来的工作台函数算好（`src/asset/views.ts`），页面不重算。
- 读取用 `use-live-resource.ts`：状态、账本与历史每 60 秒重读（总览的走势也用历史），出金记录只在出金子页读取；资金流随总览读一次、每日波动展开时读一次，都不定时重读（导入后数据只在重新导入时变）。走势图用 `svg-plot.tsx`。

**样式**

- `web/src/asset.css` 复制自工作台 `modules/asset/app/globals.css`（提交 `0014655`），只取上述页面用到的规则，规则内容不改；每条选择器前加 `.asset-desk ` 限定范围；`:root` 调色板与字体移到 `.asset-desk`（工作台的 `--card`、`--primary`、`--border` 等与 `styles.css`、`aster.css` 同名，在资产页内按工作台取值）；工作台内嵌模式（`.hub-embedded`）下的页头与页面留白规则直接作为本页规则。`main.tsx` 里排在 `aster.css` 之后。
- 工作台这些页面的表格与标签来自 shadcn（`components/ui/table.tsx`、`tabs.tsx`）。本服务不引入 Tailwind，按其类名换算成普通 CSS 写在 `asset.css` 末尾并注明；本页另需的少量规则（原位明细面板、导入命令、资金流列表、走势浮层边框）写在最后一节。与 `aster.css` 一样放在模块自己的 CSS 文件末尾，而不是 `styles.css`，因为它们都限定在 `.asset-desk` 内。

**验证**：`node scripts/asset-demo.ts` 的假数据上，无头浏览器 1440 与 390 宽度走过总览（明细展开、每日波动展开）、历史记录（查看明细）、出金记录；无页面错误，390 宽度三页都没有横向溢出。未与工作台同页面并排截图对比（本机没有运行中的工作台资产页）。

**回滚**：`sudo bash install.sh --version v0.11.0`，回退前先删掉 `config.json` 里的 `asset`。

## 资产页写入（Asset A-2，v0.16.0）

**对照的工作台页面**：`modules/asset/app`（提交 `0014655`）`dashboard.tsx` 的编辑弹窗与汇率弹窗、KPI 里的 `kpi-edit` 按钮、资产表的编辑按钮，`withdrawals-panel.tsx` 的登记 / 修改 / 删除，`cash-flows-panel.tsx` 的登记与修改 / 作废表单。行为与接口见 [asset.md](asset.md) 的 A-2。

- 弹窗改为原位面板（`.edit-panel`），字段、文案、按钮与工作台相同。差异：汇率说明（自动更新未接入）与只读文案的删改（见 asset.md）；编辑与汇率面板保存时按钮显示“正在保存”、取消按钮禁用；汇率输入加 `max=1000`、资金流日期加 `max`（今天），与服务端校验一致；资金流表单打开时隐藏“登记资金流”按钮；工作台弹窗是模态的，本页几个面板可同时展开，所以报错只显示在发起写入的那个面板里。
- 样式：`.form-grid`（含 `.checkbox-label`）、`.form-actions`、`.row-actions`、`.kpi-edit`、`.button.primary` 与两条宽度媒体查询复制自工作台 `globals.css`（`0014655`），加 `.asset-desk ` 前缀，放在 `asset.css` 写入表单一节；原位面板、表单里的 `select` 与勾选框里的输入框、资金流面板里的缩小字号、“已保存”提示写在文件末尾的本服务规则。
- 验证：`scripts/asset-demo.ts` 假数据上无头浏览器 1280 与 390 宽度走过全部写入；390 宽度无横向溢出（出金表在表格容器内横向滚动，同工作台）；无页面错误。本机无头浏览器没有中文字体，截图只用来看版式。

## 资产页同步与交易所连接（Asset A-3/A-4，v0.19.0）

**对照的工作台页面**：`modules/asset/app`（提交 `0014655`）`dashboard.tsx` 的“刷新资产”按钮与 `startRefreshLoop`（`lib/refresh-loop.ts`）、侧栏“数据连接”、“交易所连接”视图与连接弹窗，`aster-accounts-panel.tsx` 的 Aster 多账号。行为与接口见 [asset.md](asset.md) 的 A-3。

- 同步：页面打开、可见且联网时每 60 秒 `POST /api/asset/sync`，回到前台、重新联网时立即同步一次（`web/src/asset-refresh-loop.ts` 原样复制工作台 `refresh-loop.ts`）。同步占用页面唯一的写入名额：期间表单按钮禁用；自动同步遇到写入进行中直接跳过，页面隐藏时中止；自动同步的 409（账本正被另一次同步或导入占用）等下一分钟，不提示。手动“刷新资产”成功后提示“已完成刷新，更新状态见资产明细”，失败在提醒条显示“同步失败”。超时：同步 80 秒，连接与 Aster 账号 60 秒，其它写入 20 秒（同工作台）。
- 连接视图：新增“交易所连接”标签（未连接数显示为“N 待连接”），卡片、说明、按钮文案与工作台相同。连接弹窗改为视图顶部整行展开的面板（`.connect-panel`），字段按交易所区分：Var 填 vr-token，Hyperliquid、Lighter RH 填地址，其余 API Key + Secret，OKX 加 Passphrase，Bybit 加账户地区（原生 `select`）。Aster 新增 / 更新 / 移除确认改为账号卡片内的原位面板。差异：Var 的“测试访问”诊断未移植；面板多一个“取消”按钮；Aster 新账号 id 用 `newRequestId()`（页面走 http 时没有 `crypto.randomUUID`）。
- 总览：侧栏由 A-1 的“分交易所合计”恢复为工作台的“数据连接”（每行点开对应连接，Aster 跳到连接视图），交易所资产 KPI 显示“N 个账户待连接 / 账户已连接”，汇率面板文案恢复工作台原文，页脚加各视图说明。
- 样式：`.connections-grid`、`.connection-card*`、`.aster-*`、`.loading-spin`、`.section-note`、`.exchange-mark.virtual` 复制自工作台 `globals.css`（`0014655`，行号见 `asset.css` 注释），规则与先后次序不改，加 `.asset-desk ` 前缀；连接面板整行展开与 Aster 卡片内面板的规则写在 `asset.css` 末尾。
- EVM 钱包（v0.247.0，工作台没有对应页面，行为见 [asset.md](asset.md)《EVM 钱包地址资产扫描》）：连接视图在交易所卡片之后加「EVM 钱包」一节（`AssetConnections.tsx` 的 `EvmWallets`），先是 Zerion Key 卡片（密码输入框、`autoComplete="off"`，只显示末 4 位），再是地址卡片（名称、末 4 位、估值、更新时间、下次读取时间与报错），新增、改名、删除用卡片内原位面板，做法同 Aster 账号；2026-12-10 新增整组「立即更新」与单地址「更新」按钮（`POST /api/asset/evm-wallets/refresh`，无 Key 或无地址时禁用，防连点或限流报错原位提示）；说明写明数据来自 Zerion、约 30 分钟更新一次且可手动立即更新、最多 10 个地址、四条链、借款记为负数、地址会发给 `api.zerion.io`。该行不进连接表单的交易所列表（`asset-connection-form.ts`）。写入超时 60 秒。样式 `.exchange-mark.evm-wallet` 与面板按钮写在 `asset.css` 末尾。
- EVM 钱包限流（2026-12-21，R2，回滚版本 `v0.344.4`）。成功改用标准接口后标「已同步 · 按链汇总」。共享冷却时显示结束时间，暂停整组更新、单地址更新与添加地址，仍可改名、删除和更换 Key。桌面与手机浏览器用替身覆盖这两种状态，见 [资产同步说明](asset.md)。
- EVM 浏览器验收（2026-12-10）：`web/browser/asset.test.mjs` 用真实账本与替身 Zerion 在 1280×800、390×844 各跑一遍完整流程，覆盖无效 Key 拒绝、有效 Key 保存、地址添加与改名、单地址与整组手动更新及 10 秒防连点报错、总览展开借款负值和无价代币、删除 Key 后按钮禁用并保留估值、删除最后地址移除汇总行；两例均断言无横向溢出、密码框已清空、DOM 不含 Key 或完整地址，页面异常与 CSP 监听为空。

## 持仓页与成交标记（Asset A-5）

**持仓页**（`web/src/AssetPositions.tsx`，`#/positions`，侧栏「总览与资产 · 持仓」）：

- 对照工作台交易中心的 `src/TradingPositions.tsx`（提交 `7745181`）。
- 版式与工作台相同：工具栏（刷新）、提示、概览、数据源卡片、交易所 / 账户筛选、按交易所 → 账户 → 产品范围的持仓表、页脚说明。
- 数据读 `GET /api/asset/positions`，每 5 秒一次，读取超时 15 秒；范围超过 90 秒未更新算旧值；404 显示「本服务没有配置资产账本」。
- 与工作台的差别：
  - 只有本服务一个来源，所以去掉来源筛选，数据源卡片只有一张，并链接到 `#/asset`；
  - 筛选放在页面状态里，不进地址；
  - 读取用 `use-live-resource.ts`。
- 样式：`web/src/positions.css` 复制工作台 `src/trading-center.css`（`7745181`）第 5–6、17–106、107–137 行，去掉 `.trading-sections`；格式化函数 `web/src/positions-format.ts` 复制自 `src/trading-format.ts`。

**行情监控**：原油、海力士详情的成交标记、套利成交面板，以及 Anthropic、原油、海力士详情右侧栏的关联交易（v0.57.0），见 [monitor.md](monitor.md)《M14：成交标记与关联交易》。样式复制在 `web/src/monitor.css` 末尾，文件里注明了行号。

**验证**：

- 临时替身后端：资产账本示例数据，Binance 的持仓、cycle 与成交读取换成假数据，加上替身行情。
- 无头浏览器 1280 与 390 宽度看了：持仓页、原油与海力士详情（标记、点选明细、关联交易）。两个宽度都没有横向溢出。
- 本机没有中文字体，截图里的中文显示为方框。

### 资产每日波动的持仓影响（v0.62.1）

「每日波动与来源」沿用工作台 `modules/asset/app/daily-changes.tsx`（`0014655`）的行内分组。每个日期都显示原油套利、海力士套利、ANT 套利、币安期权及其他持仓的 USD 贡献。缺少可比快照时显示 `—`，已知贡献不完整时显示「部分」。数据口径和回滚版本见 [每日套利仓位归因](asset.md#每日套利仓位归因)与[每日波动识别币安期权](asset.md#每日波动识别币安期权)。

### 资产变化图下的每日盈亏柱形图

「资产变化」折线图下方加一张逐日柱形图（工作台没有对应页面，用 `svg-plot.tsx` 的 `overlay` 画柱，不改复制来的组件），两张图共用悬停时点。样式写在 `asset.css`《本服务自己的规则》里。口径与回滚见 [asset.md](asset.md)《资产变化图下的每日盈亏柱形图》。

验证：`node scripts/asset-demo.ts` 的假数据上，1280 与 390 宽度打开总览，柱只画在相邻两天的快照上（示例里较早的原表期次不画），盈亏颜色正确，在任一张图上悬停另一张同步显示同一天；无 CSP 报错，390 宽度无横向溢出。

### 资产走势双线对照（R2，回滚 v0.290.0）

按用户确认的第一版预览调整 `AssetTrend.tsx` 和 `asset.css`。沿用资产总览与持仓构成并排的布局，窄屏将日期和取样粒度移到金额下方。上下两张 `SvgPlot` 共用完整快照、选中时间和右侧刻度留白。选择日期时更新图上方的金额和下方的每日变化，保留部分估值、旧值与原表合计差异提示。

后续按「完整日变化」预览分开两条日期轴（R2，回滚 v0.298.0）。折线展示完整区间，柱形图仅裁去两端无法计算的日期，缺口和真实零值分别用斜纹与短线表示。指针和键盘定位按北京时间联动，区间外的快照不高亮边缘柱。详见 [资产账本](asset.md) 的每日变化说明。

`svg-plot-geometry.ts` 的单调插值只按图层显式启用，实线与渐变共用上沿，双线按累计出金同步处理拐点。其他图表维持原来的直线、阶梯线和默认日期轴。口径见 [资产账本](asset.md#资产走势双线对照r2回滚-v02900)，验收见 [审查记录](reviews/2026-12-17-asset-trend.md)。

## 导入面板：行情监控与资产账本

设置页「从工作台导入」预览多两块：行情监控（本项目是否已启用、工作台有无 Monitor、股数取默认值的说明）与资产账本（本项目是否已启用与上次导入、工作台账本路径、每个用户的条数与能否导入，多个用户时单选）；勾选「启用行情监控」「导入资产账本」后随导入一起写入，默认不勾选，只勾这两项也可以。只重新导入资产账本时按钮为「导入所选」（不重启服务）。请求体、按钮文案与确认文案在不依赖 DOM 的 `web/src/import-form.ts`，由 `test/import-form.test.ts` 覆盖。方案见 [module-import.md](module-import.md)。

**回滚**：见 [module-import.md](module-import.md) 第 8 节（配置格式与库结构都没变，回退后改用备选方式）。

## 原油自动规则区块（O2a）

原油页下单表单下方新增「自动开平仓」区块（`web/src/OilRules.tsx`），结构与文案照工作台 `src/TradingAutoRules.tsx`，样式从工作台 `src/trading-execution.css` 第 287–311 行（提交 `1d06abd`）原样复制到 `trading.css` 末尾。差异：只有观察模式，表单没有“保存后立即启用实盘”与实盘确认；卡片的“每日最多开仓”注明转实盘后生效。读取每 3 秒一次（`/api/oil/rules`），读失败或数据超过 16 秒未更新时停用写按钮；写请求返回后直接用应答里的新视图，应答不确定或修订号冲突（409）时重新读取。表单到请求体的换算与校验在不依赖 DOM 的 `web/src/oil-rules-form.ts`，由 `test/oil-rules-form.test.ts` 覆盖。规则语义见 [oil.md](oil.md) 第 7 节。

**验证**：替身 Binance / Bybit 上新建只观察规则，晃动 BZ 盘口后按连续次数记录信号；1280 与 390 宽度无横向溢出、无 CSP 报错。

**回滚**：`sudo bash install.sh --version v0.17.0`。不用改配置；`oil-rules.sqlite` 留在数据目录，旧版本不读。

## 行情监控页：原油价差（Monitor M-2a，v0.20.0）

**对照的工作台页面**：`modules/monitor/app/oil-panel.tsx`（提交 `9c652bc`）按它在 Hub 里嵌入显示的样子（不显示顶栏），走势图同 M-1 的 `spread-chart.tsx`（`4be9aa4`）；数据规则复制自 `lib/oil-history.ts` 与 `lib/oil-chart-config.ts`（`89f26e5`），放在 `web/src/monitor-oil.ts`；市场标签照 `app/monitor-hub.tsx`（`77f3cf2`）的 `hub-market-nav`。

**页面**：「行情监控」页配了两个以上市场时顶部显示市场标签（Anthropic / 原油），选中的记在浏览器里。原油面板（`web/src/MonitorOil.tsx`）：工具栏、状态行、错误与快照提示、缺口提示、四格读数（当前价差、布伦特、WTI、区间平均价差）、走势图（价差 / 价格对比，1 周 / 1 月 / 全部）、近期观察、如何比较、数据来源与覆盖范围，文案沿用工作台，来源说明按本服务的采集方式改写。走势图从 `MonitorPage.tsx` 移到共用的 `web/src/MonitorChart.tsx`，标签由各市场图表配置的 `modes` 给出。没做：多空资金费图（M-2d）、指标（M-2e）、成交标记、Hub 概览卡片。

**样式**：市场标签的规则取自工作台 `globals.css`（`77f3cf2`），追加在 `web/src/monitor.css` 末尾（去掉 shadcn 的 `[data-slot]`，标签行在 `.monitor-main` 内，左右外边距为 0）；原油面板与 Anthropic 用同一组规则。无内联样式。

**验证**：`scripts/dev-monitor.ts` 替身行情下 1280 与 390 宽度切换市场、图表标签、时间范围，悬停提示，刷新后记住所选市场；无横向溢出、无 CSP 报错（控制台只有未配置模块的入口探测 404）。

**回滚**：`sudo bash install.sh --version v0.19.0`（先删掉 `config.json` 的 `monitor.oil`）。

## 行情监控页：海力士溢价（Monitor M-2b，v0.21.0）

**对照的工作台页面**：`modules/monitor/app/dashboard.tsx`（提交 `9c652bc`）按它在 Hub 里嵌入显示的样子（不显示顶栏），走势图同 M-1 的 `spread-chart.tsx`（`4be9aa4`，`HYNIX_SPREAD_CHART` 去掉指标周期、填充与成交标记）；历史提示复制自 `lib/market-service.ts` 的 `describeMarket`（`8470785`），放在 `web/src/monitor-hynix.ts`。

**页面**：市场标签多一个“海力士”。海力士面板（`web/src/MonitorHynix.tsx`）：工具栏、状态行、错误与快照提示、缺口与过时提示、四格读数（当前 ADR 溢价率、ADR、正股 ÷ 10、区间平均溢价率）、走势图（溢价率 / 美元价差 / 价格对比，1 周 / 1 月 / 全部，默认全部）、近期观察、如何比较、数据来源与覆盖范围，文案沿用工作台，来源说明按本服务的采集方式改写。没做：多空资金费图（M-2d）、指标（M-2e）、成交标记、Hub 概览卡片。

**样式**：与 Anthropic、原油面板用同一组规则，没有新增。无内联样式。

**验证**：`scripts/dev-monitor.ts` 替身行情下 1280 与 390 宽度切换到海力士、三个图表标签，刷新后记住所选市场；无横向溢出（390 宽度近期观察表在表格容器内横向滚动，同原油），控制台只有未配置模块的入口探测 404。

**回滚**：`sudo bash install.sh --version v0.20.0`（先删掉 `config.json` 的 `monitor.hynix`）。

## 行情监控页：多交易所对比（Monitor M-2c，v0.23.0）

**对照的工作台页面**：`modules/monitor/app/exchange-comparison.tsx`（提交 `568a20d`）与 `hooks/use-exchange-quotes.ts`（`8470785`），放在原油、海力士详情的图表组之后、近期观察之前（同工作台 `app/oil-panel.tsx` 的 `children` 位置）。样式复制自 `app/globals.css`（`77f3cf2`）的交易所对比规则与“旧”标签，全部加 `.monitor-desk` 前缀，追加在 `web/src/monitor.css` 末尾，去掉了资金费面板与 Hub 卡片的规则。

**页面**：`web/src/MonitorExchanges.tsx`：标题与刷新按钮、对比表（交易所 / 报价口径、两腿价格、价差、海力士多一列 ADR 溢价率、做空 / 做多价差年化）、说明、可展开的资金费周期与计算口径。每个交易所一行，各自用 `useLiveResource` 每 15 秒读一次（超时 20 秒，Lighter 冷启动要先读目录再取快照），某一家失败只影响那一行（保留上次数据并标“保留数据 · 待更新”与“旧”）。时间按 UTC 显示。年化当时不可点（M-2d-3 起可点开结算历史）；Variational 一行固定“未接入”。（M-3d-1 起 Var 行正常读取，见《行情监控页：Var 行与 token 表单》。）

**验证**：`scripts/dev-monitor.ts` 替身行情下 1280 与 390 宽度，原油 7 行、海力士 6 行齐全，展开说明、点刷新正常，无横向溢出（390 宽度按工作台改为卡片式行）；控制台只有未配置模块的入口探测 404。

**回滚**：`sudo bash install.sh --version v0.22.0`，不用改配置。

## 行情监控页：多空价差资金费（Monitor M-2d，v0.24.0）

**对照的工作台页面**：`modules/monitor/app/settled-funding-panel.tsx`（提交 `8bc3bee`），配置照 `app/oil-funding-panel.tsx` 与 `app/hynix-funding-panel.tsx`，放在原油、海力士详情的交易所对比表之后。样式复制自 `app/globals.css`（`77f3cf2`）的资金费面板规则（第 90–93、210–211、247、308–315、473 行），全部加 `.monitor-desk` 前缀，追加在 `web/src/monitor.css` 末尾。

**页面**：`web/src/MonitorFunding.tsx`（`OilFundingPanel`、`HynixFundingPanel`）与 `web/src/monitor-funding.ts`（接口校验、区间终点）：区间累计年化与累计资金费读数、小时费率 / 累计资金费 / 累计年化曲线（`SvgPlot`，悬停显示该结算时点的费率、累计与年化）、覆盖说明、状态与刷新按钮、可展开的计算口径与数据来源。时间范围与上方价差图共用同一组按钮的值。`useLiveResource` 每 5 分钟读一次（超时 30 秒），503 `not_ready` 当作载入中，503 `funding_unavailable` 显示服务给的原因；接口标 `complete: false`（分段回补中）时状态行写“正在分段回补，已到 …”，区间终点取已有的最后一次结算；“全部”的起点不早于服务的 400 天保留期。原油面板多“当前预估”（等数量 / 等名义，选择存 `localStorage` 的 `monitor:oil:basis:v1`，读写包在 try/catch 里）。

**验证**：`scripts/dev-monitor.ts` 替身行情下 1280 与 390 宽度，原油、海力士面板读数、覆盖说明、区间切换（1 周 / 1 月）、曲线切换、等名义口径、悬停提示与展开说明正常，海力士分段回补中（已到 09-08）的状态行与可点的刷新按钮正常，无横向溢出，控制台只有未配置模块的入口探测 404。

**回滚**：`sudo bash install.sh --version v0.23.0`，不用改配置。

## 行情监控页：技术指标（Monitor M-2e，v0.25.0）

**对照的工作台页面**：`modules/monitor/app/spread-chart.tsx`（提交 `4be9aa4`）的指标部分，计算复制自 `lib/indicators.ts`（`8bc3bee`，在 `src/vendor/indicators.mjs`）。样式复制自 `app/globals.css`（`77f3cf2`）第 31、33–34、196–197、247、286–290 行的指标规则，全部加 `.monitor-desk` 前缀，追加在 `web/src/monitor.css` 末尾。

**页面**：共用的 `web/src/MonitorChart.tsx` 在溢价率 / 价差标签下加技术指标开关（7 日均线、布林带 · 20 日、Z-score · 20 日）、最新读数与 Z-score 状态、主图的布林带与均线图层、悬停提示里的指标值、Z-score 小图（与主图同步悬停）和可展开的“指标怎么看”；价格标签不显示。指标先在读到的全部 K 线（所选范围加 21 天）上计算再截取范围。开关存 `localStorage` 的 `monitor:chart:<anthropic|oil|hynix>:v1`（读写包在 try/catch 里，读不到按默认全开），图表标签仍是页面状态。原油与海力士的缺口提示改为只数所选范围内的 K 线（`rangeGaps`）。

**验证**：见 [docs/reviews/2026-11-14-monitor-m2e.md](reviews/2026-11-14-monitor-m2e.md) 的浏览器验收一节。

**回滚**：`sudo bash install.sh --version v0.24.0`，不用改配置。

## 行情监控页：对比表结算历史（Monitor M-2d-3，v0.27.0）

**对照的工作台页面**：`modules/monitor/app/exchange-funding-history.tsx`（提交 `7896143`）与 `app/exchange-comparison.tsx` 的年化按钮，规则复制自 `lib/exchange-funding-*.ts`（在 `src/vendor/exchange-funding-history.mjs`）。样式复制自 `app/globals.css`（`77f3cf2`）第 7–10 行，全部加 `.monitor-desk` 前缀，追加在 `web/src/monitor.css` 末尾；累计读数用等宽数字。

**页面**：`web/src/MonitorExchanges.tsx` 的做空 / 做多年化改为按钮（`aria-expanded` / `aria-controls`，带展开箭头），同一时间只展开一家一个方向；表说明多一句“点击年化可查看最近实际结算。”。面板 `web/src/MonitorFundingHistory.tsx`：标题与刷新、收起按钮、说明、状态行（已更新 / 部分记录待更新 / 保留历史 · 待更新与采集时间、服务给的原因）、快捷区间与自定义 UTC 区间（`datetime-local`，校验无效时间与 60 天上限）、两腿各自的累计读数、覆盖说明、结算明细表与翻页。`useLiveResource` 每 5 分钟读一次，超时 75 秒（首次回补 60 天可能要十几秒），没有数据且出错时每 30 秒重试；收起时焦点回到点开它的按钮。时间全部按 UTC（工作台是北京时间）。

**验证**：见 [docs/reviews/2026-11-14-monitor-m2d3.md](reviews/2026-11-14-monitor-m2d3.md) 的浏览器验收一节。

**回滚**：`sudo bash install.sh --version v0.26.0`，不用改配置。

## 原油盈亏与资金费（O4，v0.28.0）

**对照的工作台页面**：`src/OilTradingPage.tsx` 的盈亏标签（原油四腿总盈亏、区间资金费、资金费流水）与 `src/TradingPnlChart.tsx`（提交 `a12e583`）。

**页面**：原油页自动开平仓区块下方新增 `web/src/OilPnl.tsx`，三个区块照工作台排：总盈亏（区间按钮近 1 / 7 / 30 / 90 天、五项读数、曲线与采样滑块，曲线组件照 `TradingPnlChart` 复制）、区间账单与各腿（资金费 / 平仓盈亏 / 手续费汇总、各账户持仓读取与账单同步状态、各账户各合约明细表）、账单流水（每页 50 条、上下翻页）。工作台只有资金费汇总与流水，这里汇总与流水同时列出三类账单。读取每 30 秒一次（`/api/oil/pnl`）；切换区间或翻页时保留上一次结果并提示正在读取。样式从工作台 `src/trading.css`（`a12e583`）第 77–130、187、191、211–229 行及对应手机宽度规则原样追加到 `web/src/trading.css` 末尾。口径见 [oil.md](oil.md) 第 9 节。

**验证**：模拟交易所预览（两天采样、注入资金费与一次部分平仓）上 1280 与 390 宽度无横向溢出、区间切换正常。

**回滚**：`sudo bash install.sh --version v0.27.0`，不用改配置。

## 去掉常驻的红色实盘提示条（v0.29.2）

2026-11-15 用户反馈：页面顶部常驻的红色“实盘：……”提示条看起来像出了错误。常驻说明不再用报错的红色。

- 外壳（`App.tsx`）：去掉每个页面顶部都显示的 ASTER 实盘提示条。其中“启用前请先在工作台停用并删除同一配对”在配对状态面板的说明里本来就有；划转与 ADL 的行为见 [executor.md](executor.md)（v0.244.0 起移到 [archive/aster-pairs.md](archive/aster-pairs.md)）。“会话已失效”的提示条不变。
- 原油页（`OilPage.tsx`）：去掉顶部的实盘提示条。“同一账户请勿同时在工作台下原油单或开启原油自动规则”移到下单预览的灰色说明末尾（确认按钮上方）；实盘下单仍在预览后由“确认并实盘开仓 / 平仓”按钮确认，上限说明原本就在该段里。
- 其余红色、黄色文字都只在真实的失败或陈旧状态下出现，未改。样式只删掉 `styles.css` 里不再用到的 `.oil-page>.callout`。
- 回滚：`sudo bash install.sh --version v0.29.1`，不改接口、配置与数据。

## 行情监控页：监控开关（Monitor M-3c，v0.31.0）

**对照的工作台页面**：`modules/monitor/app/monitor-hub.tsx` 的「运行监控」开关与关闭提示。样式复制自 `app/globals.css`（`77f3cf2`）第 175–182 行（`.hub-monitor-controls`）与第 186 行（`.hub-control-notice`），加 `.monitor-desk` 前缀追加在 `web/src/monitor.css` 末尾。工作台把开关放在 Hub 侧栏卡片里，这里放在市场标签行右侧，所以在 `styles.css`《本服务》里去掉卡片的外边距与上边线，错误提示与页面左边对齐。

**页面**：`web/src/MonitorPage.tsx` 读 `/api/monitor/state` 的 `controls`，开关与关闭提示的文字、请求体与失败文字在 `web/src/monitor-control.ts`（无 DOM，单元测试在 `test/monitor-control.test.ts`）。写入走 `api()`（POST 带页面请求标记），401 转到会话失效。

**验证**：`scripts/dev-monitor.ts` 替身行情下 1280 与 390 宽度：开关在标签行右侧、无横向溢出；关闭后面板换成提示、报价接口 423、其他市场不受影响、刷新后保持关闭；另一页面先改过时提示并重新读取；重新开启后面板恢复。

**回滚**：`sudo bash install.sh --version v0.30.0`，不用改配置。

## 导航按工作区组织（N-1，v0.32.0）

**依据**：工作台《统一交易与资产平台方案》v0.9 第 2 节的工作区划分，以及第 7.1 节前端并行线第 1 批“按工作区组织菜单与路由”（工作台 `docs/unified-platform-plan.md`，提交 `2f1fc93`）。工作台已按此改了主导航（PR #380，提交 `4f65366`，`src/workspace-nav.ts`）。本仓库 2026-11-12 建仓时第一阶段只有 ASTER，[plan.md](plan.md) 没有接这层结构，之后各模块接入时都在顶部加平级标签；本批补上。

**对照的工作台页面**：工作台主界面外壳 `src/App.tsx`（提交 `31242e0`）的侧栏（品牌、`nav-group` / `nav-label` / `nav-item`、手机宽度下的抽屉与遮罩、Esc 关闭与焦点循环）和顶栏面包屑（工作区 › 页面）。

**页面**

- 原来的顶部品牌栏与横向标签去掉，改为左侧栏。分组与顺序：总览与资产（资产）、市场与机会（行情监控）、交易中心（原油、海力士）、策略与风险（配对组）、期权（期权）、链上、研究室、系统（运行状态、日志、设置）。没有入口的工作区不显示（同工作台）；各模块入口的显示条件不变。
- 地址不变（同工作台 #380）：`#/`、`#/pair/<配对>`、`#/status` 等照旧，书签和飞书消息里的链接不受影响，因此不需要旧地址跳转。默认页仍是配对组（v0.244.0 起改为运行状态，`#/pair/<配对>` 回落到运行状态）。
- 顶栏放面包屑（所在工作区 › 页面名）。手机宽度（≤760px）侧栏收起，顶栏左侧“打开导航”按钮拉出抽屉，点遮罩、按 Esc 或选中页面后收起，收起后焦点回到按钮。工作台手机宽度的底部快捷栏不做（入口少，抽屉够用）。
- 页面内容不变：页头（交易服务、连接状态、写者代次、刷新）和各页内容照旧放在右侧内容区。
- 工作区归属、入口名称与地址在不依赖 DOM 的 `web/src/workspace-nav.ts`，由 `test/workspace-nav.test.ts` 覆盖；新页面在这里登记所属工作区。

**样式**

- 侧栏、顶栏、面包屑与抽屉的规则复制自工作台 `src/styles.css`（提交 `31242e0`）第 98–99、108–113、140–153、166–170、209–210 行与 760px 媒体查询里的对应几条，放在 `web/src/shell.css`。改动：选择器加 `.app-shell` 限定（`.workspace`、`.topbar` 与 `aster.css` 同名，`.icon-button` 与 `asset.css` 同名，外壳一层用子选择器，不会改到页面里的同名元素）；手机宽度的 `.workspace` 去掉给底部快捷栏留的 `padding-bottom`。令牌（`--sidebar-width`、`--topbar-height` 等）已在 `styles.css`。
- `aster.css` 删掉不再用到的原外壳规则：`.topbar`、`.brand*`、`.workspace-tabs`、`.workspace-navigation`。
- 本服务另需的几条写在 `styles.css` 末尾《本服务》的导航一节：内容区撑满高度；侧栏入口是 `<a>`；手机宽度下抽屉与遮罩的层级高于期权页右下角的固定提示框（`.options-desk .notice` 也是 `z-index:20`，在 DOM 里靠后，会盖住抽屉；用带元素名的选择器压过后加载的 `shell.css`）；行情监控页的断点按整窗宽度算，侧栏占去 212px 后，详情工具栏右侧的刷新区在 761–912px 要收进同一行剩下的宽度、内部折行（监控页在 700px 以下的做法），否则超出右边；工具栏本身不折行。

**本批不做（登记）**

- 原油页里的「自动开平仓」按方案属于策略与风险，资产页的「交易所连接」属于系统的账户连接；行情阈值告警在行情监控页、飞书发件箱在运行状态页。把区块拆到对应工作区要改页面结构，留到下一批。
- 行情监控页其余按整窗宽度写的断点（780px 交易所对比改卡片、1100px 读数两列等）在侧栏常驻时晚 212px 触发；800–1280 宽度三个子页都无横向溢出，只影响观感，改成按内容区宽度留到下一批。
- 方案 7.1 第 1 批里“统一加载、过期、错误与空状态”，本仓库已由 `StateViews.tsx`、`use-live-resource.ts` 统一，不另做。

**验证**：`scripts/asset-demo.ts`（资产示例）与 `scripts/dev-monitor.ts`（替身行情）上无头浏览器 1280 与 390 宽度：配对组、运行状态、日志、设置、资产、行情监控各页的侧栏分组、当前项高亮与面包屑正确，无横向溢出，无 CSP 报错；390 宽度下抽屉打开后焦点进入侧栏，Esc、点遮罩、选中页面都会收起（Esc 后焦点回到按钮），窗口加宽超过 760px 时抽屉收起，抽屉层级 22 / 21 高于期权提示框。800 与 1024 宽度（侧栏常驻、内容区最窄）配对组、运行状态、日志、设置、资产、行情监控无横向溢出，行情监控的 Anthropic、原油、海力士三个子页另在 761、800、912、913、1024 宽度逐个查过。原油、期权入口用拦截的状态应答核对了分组位置；原油页、期权页的内容区没有替身后端，未在浏览器里走。

**回滚**：`sudo bash install.sh --version v0.31.0`。只改页面，不改接口、数据库和配置。

## 行情监控页：Var 行与 token 表单（Monitor M-3d-1，v0.33.0）

**对照的工作台页面**：`modules/monitor/app/exchange-comparison.tsx` 的 Variational 行与「更新 Var token」按钮、`app/variational-session.tsx` 表单（`8470785`）。表单样式复制自 `app/variational-session.css`（`8470785`）全部规则，次序与取值不改，加 `.monitor-desk` 前缀追加在 `web/src/monitor.css` 末尾。

**页面**：Var 行与其它交易所同用 `ExchangeRow`，身份格多一个「更新 Var token」按钮（`aria-expanded` / `aria-controls`），表单在下一行展开，收起后焦点回到按钮；Var 的年化是纯文本，不能点开结算历史（无可核实的结算记录），说明区注明。表单的状态文字、应答核对与保存失败处理在 `web/src/monitor-variational.ts`（无 DOM，测试在 `test/monitor-variational.test.ts`）。与工作台的差别：时间用 UTC；读写走 `api()`（保存是 POST 带页面请求标记），401 转到会话失效；token 只在密码框里，不进 React 状态、浏览器存储与地址，保存后、移除后与手动收起/卸载时清空；自 v0.151.1 起不再随页面切后台（`visibilitychange`）自动收起，方便切去 Variational 标签页分次复制 `vr-token` 与 `vr-ll-token`，离页（`pagehide`）时仍清空两个密码框。同工作台：输入框是 `type=password`，浏览器可能提示保存密码，存不存由用户决定。

**验证**：`scripts/dev-monitor.ts` 替身行情下无头浏览器 1280 与 390 宽度：Var 行有价格、价差与年化，年化不可点（其它行可点）；展开表单、保存 token 后显示成功、输入框清空、页面 DOM 不含 token，下一次读取改用认证报价（带行情时间）；两次保存间隔不足 3 秒时显示限频提示；收起后焦点回到按钮；说明区 Var 条目正确；无横向溢出，控制台只有未配置模块的入口探测 404。本机无头浏览器没有中文字体，截图只用来看版式；未与运行中的工作台并排截图（本机没有运行中的工作台）。

**回滚**：`sudo bash install.sh --version v0.32.0`，不用改配置。

## 行情监控页：合约价差（Monitor M-4b，v0.37.0）

**对照的工作台页面**：`modules/monitor/app/perpetual-panel.tsx` 的「发现机会」工作区（提交 `c84ba27`），零件取自 `app/perpetual-scanner-parts.tsx`，读取 hook 改写自 `hooks/use-perpetual-feed.ts`；`lib/perpetual-{feed,display,scanner}.ts` 复制到 `web/src/`，文件头写明来源与提交；`lib/perpetual-{types,spreads,fees,fx}.ts` 只保留 `src/vendor/` 一份，页面直接从那里导入（见 [monitor.md](monitor.md) 的「单份来源」）。

**页面**：`web/src/MonitorPerpetual.tsx`。行情页加「合约价差」标签（排在海力士之后，同工作台 `lib/monitors.ts` 的名称）；面板照工作台排版：标题“合约价差套利”与刷新按钮；工具栏（价格套利 / 资金费套利 / 全部报价、交易所多选、币种搜索、RWA / 加密 / 类别）；状态行；排名表（类型、组合、资金费率、资金费差、年化、报价、开仓价差、报价时间）与分页（每页 30 条）；全部报价表（含下架提示）；“监控工具与设置 → 更多筛选与排序设置”里的价差排序、报价口径、平台组合与重置。表格在自己的框内横向滚动，390 宽度的全部报价表按工作台改为卡片。

**与工作台的差别**：
- 不搬（留给 M-5）：成交额、持仓量、资本与 ROC、已结算资金费历史、质量列、组合展开详情、图表与持仓跟踪工作区、自选与屏蔽、范围筛选、列选择与表头排序、跨计价币（汇率）、报价健康、提醒、手动组合。存储里即使有自选、屏蔽或跨计价币的设置，本页也按关闭处理，写回时原样保留这些字段。
- 读取走 `api()`（401 转到会话失效，其它错误显示服务给的原因），地址 `/api/monitor/perpetual/stream|quote`；页面隐藏时轮询放慢到 30 秒。
- 服务回答采集器未运行（`status: unavailable`，例如刚打开“运行监控”开关的那一秒）时，每 3 秒重连一次并立即显示新快照，不等工作台的 20 / 30 秒重试；开关重新打开后约 6–8 秒出数据（原样照搬时约 35 秒）。
- 数据说明一行只写本页有的列：资金费差折算 / 8h、年化外推、净价差的算法（毛价差 − 四次公开 taker 费 − 0.10% 滑点预算）。

**样式**：`web/src/perpetual.css`，由工作台 `app/perpetual.css` 与 `app/perpetual-scanner.css`（`c84ba27`）按原顺序过滤而来：选择器里的每个类都被本页用到才保留，声明不改，只重排空白（720 行 → 约 350 行）。设计令牌（`--card`、`--muted-foreground` 等）沿用 `monitor.css` 已有的。

**验证**：`scripts/dev-monitor.ts` 加了替身合约行情（`test/perpetual-fake.ts`：5 家交易所、约 40 个币种，含 RWA 与一个即将下架的合约，Bybit / OKX / Lighter 带公开费率元数据）。无头浏览器 1280 与 390 宽度：三个视图、交易所多选、搜索、翻页、净价差排序、标记价口径、平台组合、刷新后记住筛选、重置全部筛选、关闭再打开运行开关；无横向溢出，控制台只有未配置模块的入口探测 404。本机无头浏览器没有中文字体，截图只用来看版式；未与运行中的工作台并排截图（本机没有运行中的工作台）。

**回滚**：`sudo bash install.sh --version v0.36.0`，不用改配置。

### M-5a 补充（v0.38.0）：组合展开详情、跨计价币、手动配对

**对照的工作台页面**：`app/perpetual-panel.tsx` 的行展开（`inspect`、`perp-detail-row`、页签与 `perp-inspection-bar`）、`app/perpetual-execution.tsx`、`app/perpetual-exit.tsx`（`ExitCheck` 与输入字段）、`app/perpetual-manual-pairs.tsx`、`hooks/use-perpetual-fx.ts` 与三份组件 css（提交 `c84ba27`）。

**页面**：排名行末的展开按钮打开详情行：顶部“行情已暂停”条与「收起并恢复」，下架提示，页签「成交与持有」（按金额校验盘口）、「平仓与跟踪」（平仓收益测算）、「各平台报价」。展开期间行情连接停掉，排名、页码与报价冻结在展开时，状态行显示“查看详情 · 行情刷新已暂停”，刷新按钮变为「收起并恢复」。「更多筛选与排序设置」加「计价币范围」；选跨计价币时状态行下方显示汇率提示与可展开的汇率详情。「监控工具与设置」里加手动配对。

**与工作台的差别**：
- 不搬：质量依据页签、持有情景与价差趋势、价差图表按钮、提醒与屏蔽按钮、平仓页签的登记方式切换与登记按钮（属 M-5b–M-5e）。
- 请求走 `api()`；汇率 hook 只看是否需要（跨计价币或手动配对有跨币组合），不再接宿主的读取活动。
- 详情限宽：工作台按 `100vw` 限宽（模块在 iframe 里），本服务按表格容器宽度（`perpetual.css` 末尾的补充段）。

**样式**：`perpetual-execution.css`、`perpetual-exit.css`、`perpetual-manual-pairs.css` 原样复制；`perpetual.css` 用同样的过滤方式重新生成（约 420 行），并在 `MonitorPerpetual.tsx` 里先于组件引入，使组件 css 在后，层叠顺序同工作台（那里组件是懒加载块）。

**验证**：替身后端（`test/perpetual-fake.ts` 加替身盘口与现货汇率，Lighter 的 WebSocket 盘口直接拒绝），无头浏览器 1280 与 390 宽度：展开第一行（避开 Lighter）、校验盘口、平仓测算、各平台报价、收起恢复后恢复自动刷新、跨计价币排名与汇率详情、手动配对添加与删除并写入 `localStorage`；无横向溢出，控制台只有未配置模块的入口探测 404。

**回滚**：`sudo bash install.sh --version v0.37.0`，不用改配置。

### M-5b1 补充（v0.39.0）：成交额与持仓量、所需资本与 ROC、列选择、表头排序

**对照的工作台页面**：`app/perpetual-panel.tsx` 的列菜单、表头排序与指标单元格，`app/perpetual-scanner-parts.tsx` 的 `ScannerMarketMetric`（来源浮层）、`hooks/use-perpetual-market-metrics.ts`、`lib/read-activity.ts` 与 `perpetual.css`、`perpetual-scanner.css`（提交 `c84ba27`）。

**页面**：排名表加成交额、持仓量（多空两腿，点开看来源与更新时间，过期标灰，失败显示“更新失败”）、所需资本、ROC 四列；工具栏「显示列」菜单（勾选已实现的 12 列）与「恢复默认列」；资金费差、年化、报价、价差、所需资本、ROC 六列表头可点排序（降序与升序切换，改「排序依据」回到默认排序），排序状态行显示当前排序；「更多筛选与排序设置」加 ROC 的杠杆、保证金缓冲与持有小时；展开详情显示资本与 ROC 的说明。

**与工作台的差别**：
- 不搬：资金费历史三列、范围筛选面板、成交额与持仓量与历史列的排序（M-5b2，要汇总接口）、质量列（M-5d）。
- 列偏好与排序沿用工作台的存储键；存储里没实现的列保留不显示，没开放的排序列按默认排序显示、不改存储。
- 指标请求走 `api()`；读取活动用独立页版本（只看页面可见与在线），不接宿主。

**样式**：`perpetual.css` 按新增的类（排序表头、指标单元格与浮层、排序状态行、390 宽度下的浮层）重新过滤，约 450 行，过滤方式同 M-4b。

**验证**：替身后端（替身指标接口：三家给数值，OKX 与 Lighter 失败），无头浏览器 1280 与 390 宽度：指标单元格与来源浮层（Escape 关闭）、列切换与恢复默认、ROC 升降序与刷新后保持、改持有小时后表头情景与存储、改「排序依据」清除表头排序、详情资本说明；无横向溢出，控制台只有未配置模块的入口探测 404。

**回滚**：`sudo bash install.sh --version v0.38.0`，不用改配置。

### M-5b2 补充（v0.40.0）：资金费历史、范围筛选与全量排序

**对照的工作台页面**：`app/perpetual-panel.tsx` 的筛选按钮、范围面板、筛选与排序状态行、三个历史列与展开详情的 `FundingHistory`，`app/perpetual-scanner-filters.tsx`（`ScannerRangeFilters`）、`app/perpetual-scanner-parts.tsx` 的 `ScannerHistory`、`hooks/use-perpetual-{funding-history,scanner-data}.ts` 与 `perpetual.css`、`perpetual-scanner.css`（提交 `c84ba27`）。

**页面**：工具栏「筛选」按钮（有生效条件时显示条数）与范围面板（多空成交额、多空持仓量、开仓价差、资金费差、年化、24h / 7天 / 30天实际资金费，金额支持 K / M / B，无效输入就地提示，「全部清除」「收起」后焦点回到按钮）；筛选状态行（候选数、匹配数、待采集、缺失或过期）与排序状态行的“排序数据待采集”；排名表加 24h / 7天 / 30天实际资金费三列（列菜单 15 列，只差质量列）；成交额、持仓量（分多空腿）与三个历史列开放表头排序；展开详情加过去 1 / 3 / 7 / 30 天已结算资金费净累计与双腿明细。

**与工作台的差别**：
- 不搬：质量列（M-5d）、价差图表与资金费稳定度（M-5c）、自选与屏蔽（M-5f）。
- 范围存储同步读取，没有工作台挂载后的 ready 标志；含已到下架时间的腿的组合不请求汇总数据，需要时计为缺失，三个历史列退回逐页读取的已结算记录（见 monitor.md M-5b2 实施记录）。
- `monitor.css` 的 `td small` 两条规则改用 `:where(.monitor-desk)`，恢复工作台的特异度（同上）。

**样式**：`perpetual.css` 加上 `PerpetualScannerFilters.tsx`，按筛选按钮、范围面板、筛选进度、历史列与详情的资金费历史重新过滤，约 520 行，过滤方式同 M-4b（模板表达式里的类 `is-selected` 等手工补入）。

**验证**：替身后端（替身资金费历史：Binance、Bybit、Hyperliquid 给结算，OKX 与 Lighter 失败），无头浏览器 1280 与 390 宽度：默认范围迁移与存储、无效金额提示、成交额与 24h 历史范围的待采集到匹配、全部清除与收起后焦点、7 天历史与空腿成交额的全量排序、详情的四个窗口与双腿明细；无横向溢出，控制台只有未配置模块的入口探测 404。

**回滚**：`sudo bash install.sh --version v0.39.0`，不用改配置。

### M-5c 补充（v0.41.0）：价差图表工作区

**对照的工作台页面**：`app/perpetual-chart.tsx`、`perpetual-chart.css`，`app/perpetual-panel.tsx` 的工作区导航、组合单元格按钮、整行点击、详情的「创建价差图表 · 资金费稳定度」按钮与图表 URL 状态，`hooks/use-perpetual-price-history.ts`（提交 `c84ba27`）。

**页面**：合约价差标题下「发现机会 / 创建价差图表」两个工作区；组合单元格（按钮）、整行（按钮、链接、输入框除外）与展开详情的按钮打开图表，窗口沿用上次选择（默认 7 天）；图表组件 `PerpetualChart.tsx` 按需加载（单独分块），含交换多空、复制链接、返回机会、3 / 7 / 30 天窗口；图表工作区时标题右侧的刷新按钮隐藏，机会列表的读取暂停。

**与工作台的差别**：
- 地址：图表状态用工作台同名查询参数，放在 hash 路由 `#/monitor` 之前；`MonitorPage.tsx` 先认 `?monitor=perpetual`，前进后退时按它切回市场；切到别的市场时用 `replaceState`、离开图表时用 `pushState` 连同 `monitor` 一起去掉图表参数（工作台离开图表保留 `?monitor=perpetual`）。
- 图表分块外加 `LazyBoundary`（`web/src/LazyBoundary.tsx`），加载失败就地提示刷新，不整页卸载。
- 两个 hook 走 `api()`，图表组件多一个 `onExpired` 属性（401 转登录）。
- 不搬：持仓跟踪工作区（M-5e）、价差趋势（M-5d）。

**样式**：`perpetual-chart.css` 原样复制（规则只供图表组件用）；`perpetual.css` 按工作区导航、组合单元格按钮与可点击行重新过滤（约 540 行）。

**验证**：替身后端（替身 K 线：Binance、Bybit、Hyperliquid；Lighter 等不支持），无头浏览器 1280 与 390 宽度：组合单元格开图（焦点落到图表标题）、交换多空、30 天窗口、复制链接、刷新后恢复、后退回上一窗口、返回机会、导航回到上次的图表、无效链接的空态、整行点击开图；两腿都有 K 线的组合画出价差、两腿成交价、累计与日净资金费；两种宽度无横向溢出。未与运行中的工作台并排截图。

**回滚**：`sudo bash install.sh --version v0.40.0`，不用改配置。

### M-5d1 补充（v0.42.0）：手续费与滑点设置、持有期情景

**对照的工作台页面**：`app/perpetual-fee-settings.tsx`、`app/perpetual-holding.tsx`，`app/perpetual-panel.tsx` 的预算存储、执行页签与详情证据段的未来 24h 情景、排名表下方的设置面板（提交 `c84ba27`）。

**页面**：排名表与手动配对下方「手续费与滑点」面板（按交易所 taker 覆盖、滑点、恢复）；展开详情「执行」页签在成交校验下方加持有期情景（按需加载）；资金费排序时证据段加未来 24h 资金费与扣费后结果。

**与工作台的差别**：
- 预算存储渲染前同步读取，没有挂载后的跳变；只在与已存值不同时写回；其它标签页改预算时收起展开的行（同范围筛选的跨标签页同步）；持有情景分块外加 `LazyBoundary`。
- 不搬：质量列、质量依据、价差趋势（M-5d2），机会提醒。

**样式**：`perpetual.css` 加上 `PerpetualFeeSettings.tsx`、`PerpetualHolding.tsx` 重新过滤（新增约 70 行：预算面板、taker 设置、持有情景、`is-positive`），没有删除规则。

**验证**：替身后端，无头浏览器 1280 与 390 宽度：持有情景显示并切到 24 小时后结果更新；资金费模式下证据段出现未来 24h 一行、持有情景出现说明；把 Bybit taker 改为 0.5%、滑点改为 0.3% 后写入存储，刷新保留，「恢复」复原；无横向溢出，控制台只有未配置模块的入口探测 404。未与运行中的工作台并排截图。

**回滚**：`sudo bash install.sh --version v0.41.0`，不用改配置。

### M-5d2 补充（v0.43.0）：质量列、质量依据与价差趋势

**对照的工作台页面**：`app/perpetual-panel.tsx`（`QualityCell`、`PositioningOverviewCard`、`QualityEvidence`、质量列、「质量依据」页签、`perp-quality-caption`）、`app/perpetual-trend.tsx`、`hooks/use-perpetual-quality.ts`（提交 `c84ba27`）。

**页面**：列选择加「质量」列（强 / 观察 / 弱 / 样本不足与理由）；展开详情第二个页签「质量依据」（质量判断、多空比概览、基本面、价差与资金费稳定度、报价收敛统计）；「执行」页签成交校验下方加价差趋势（按需加载）；价差单元格提示带较 1h 均值的偏离；排名表下方加质量资料的读取说明与错误提示。展开按钮文案改为「质量依据与各平台报价」。

**与工作台的差别**：
- 质量单元格点击直接打开该行「质量依据」页签；读取走 `api()`（401 转登录、失败带服务原因）；价差趋势外套 `LazyBoundary`。
- `monitor.css` 的元素重置改为 `:where(.monitor-desk) *`：原 `.monitor-desk *` 在合约价差样式之后加载、特异度相同，M-4b 起压掉了合约价差各样式文件里单类规则的内边距与边框（质量依据各卡片最明显）。改后合约价差整页对齐工作台：面板左右内边距、按钮与搜索框边框、导航下边线、展开详情提示条、成交校验 / 平仓测算 / 手动配对卡片、范围筛选分隔线、全部报价表外框、合约行小字缩进（逐项见 monitor.md M-5d2 实施记录）；Anthropic、原油、海力士三页只有 `td small` 的 9px 左缩进恢复生效。

**样式**：`perpetual.css` 加上 `PerpetualQuality.tsx`、`PerpetualTrend.tsx` 重新过滤（手工保留 `is-stale`、`strong`、`watch`、`weak`、`insufficient`、`reference`、`positive`、`negative`、`mixed` 等动态类名），新增约 170 行；工作台把几条规则合并成选择器列表（如 `.perp-holding,.perp-trend`），没有丢规则。

**验证**：替身后端，无头浏览器 1280 与 390 宽度：质量列显示等级与理由，点击打开「质量依据」页签，各区块内边距与边框与工作台一致；价差趋势渲染；读取说明正常；无横向溢出，控制台只有未配置模块的入口探测 404。只换重置规则一行、前后各构建一次，对比 Anthropic、原油、海力士三页，以及合约价差页排名、展开后四个页签、工具面板、范围筛选、全部报价（1280 与 390）的计算样式，变化都是工作台同名规则重新生效。未与运行中的工作台并排截图。

**回滚**：`sudo bash install.sh --version v0.42.0`，不用改配置。


### M-5e1 补充（v0.44.0）：持仓跟踪与登记

**对照的工作台页面**：`app/perpetual-paper.tsx`、`app/perpetual-paper.css`、`app/perpetual-exit.tsx`（登记方式切换与登记按钮）、`app/perpetual-panel.tsx`（「持仓跟踪」工作区、`perpView=positions`、登记后切到持仓跟踪）、`lib/polling.ts`（提交 `c84ba27`）。

**页面**：工作区导航加「持仓跟踪」；展开详情「平仓与跟踪」页签恢复「模拟仓位 / 手工登记已有持仓」、目标净收益、最长持有时间、开仓时间与登记按钮；持仓跟踪工作区照搬（活动卡片、核验平仓盘口、更新资金费与参数、登记平仓、停止跟踪、已结束记录与分页、删除、版本冲突时保留输入并载入最新版本）。

**与工作台的差别**：请求走 `api()`（401 转登录、失败带服务原因）；去掉 `hubChanged()`；盘口测算懒加载外套 `LazyBoundary`；工作区地址按本页链接规则带 `?monitor=perpetual`（`perpetualWorkspaceLink`），进入空的图表工作区时去掉。

**样式**：`perpetual-paper.css` 原样复制；`perpetual.css` 加上 `PerpetualPaper.tsx` 重新过滤，补回两条工作台规则的选择器（`.perp-paper` 的卡片背景、`.perp-exit-mode button[aria-pressed=true]` 的选中态）。面板的 `perp-scanner` 类改为按工作区条件加上（持仓跟踪时去掉，同工作台），过滤脚本认不出条件表达式里的类名，手工列入。

**验证**：替身后端，无头浏览器 1280：登记模拟持仓后切到持仓跟踪、焦点落在导航按钮；手工登记（切换后清空开仓价格）；一分钟内出现有效估算；另一页面改参数后本页提示冲突，载入最新版本保留输入再保存；登记平仓、核验平仓盘口、停止跟踪、删除已结束记录；导航地址 `perpView=positions`、刷新后恢复、回到发现机会去掉参数；接口只有 200，无页面错误。390：平仓页签手工登记表单与持仓跟踪（含已结束记录与分页）无横向溢出。未与运行中的工作台并排截图。

**回滚**：`sudo bash install.sh --version v0.43.0`，不用改配置。

## 海力士页（H1，v0.49.0）

**对照的工作台页面**：交易中心的海力士市场（`src/TradingSpread.tsx` 的 `SPREAD_MARKETS.hynix`、`src/TradingExecution.tsx` 的 `MARKET_PRESETS.hynix`，`origin/main` `7745181`），排版照本仓库原油页。

**页面**：`web/src/HynixPage.tsx`：海力士实时溢价（每所一行：ADR、正股买一 / 卖一，溢价率、卖出溢价、买入溢价，单位 %；跨所价差折叠）、海力士持仓、执行面板（任务、预览确认、下单表单）。下单表单：同所溢价 / 跨所同合约，等金额（每腿 USDT）或按数量（两腿各填，平仓可按当前持仓填入），首腿市价、Bybit 追价策略或 Binance 本地追价，不显示分批。持仓表、任务卡片、同步行和确认的请求编号逻辑从 `OilPage.tsx` 导出复用，任务卡片按 `market` 显示合约数量或桶数。表单换算在 `web/src/hynix-form.ts`，由 `test/hynix.test.ts` 覆盖。

**样式**：没有新增规则，全部沿用 `trading.css` 已从工作台复制的规则。

**验证**：模拟 Binance / Bybit 上的临时预览服务，无头浏览器 1280 与 390 宽度，见 [hynix.md](hynix.md) 第 5 节。

**回滚**：见 README 回退表 v0.49.0 一行（先确认没有未结束的海力士任务）。

## 取消名义金额上限后的页面（v0.50.0）

2026-11-16 用户决定取消服务的单笔与 24 小时开仓名义金额上限（后端做法见 [oil.md](oil.md) 第 2 节）。页面随之去掉三处显示，不新增样式：

- 页头状态行不再显示「名义金额上限 单笔 … / 24 小时开仓 …」（`web/src/App.tsx`）。
- 原油页、海力士页执行面板顶部的额度条（单笔上限、24 小时已用、最早释放、平仓说明）删除，`Limits` 组件与 `.oil-limits` 样式一并删除；面板从同步行直接接任务列表。
- 预览卡片说明里的「单笔上限 … 24 小时开仓已用 …」一句删除；自动规则说明、启用确认与导入确认里提到名义金额上限的文字相应改掉。

回滚版本：v0.49.2。

## 系统更新（v0.51.0）

**确认前预览（2026-12-29，R3，回滚 v0.406.0）**　沿用工作台 `src/UpdateStatus.tsx`（`7745181`）的确认区与本平台更新标签。点「查看更新」后，`web/src/operations/UpdateDialog.tsx` 暂时收起回退表单，`UpdateImpact.tsx` 在确认按钮上方列出四项服务动作、可能暂停的模块、未决任务和待人工处理项。读取中禁用确认，版本变化须返回重看，读取失败明确显示未知。点击返回或关闭即取消订阅。服务判断和限制见[在线更新](update.md)。

**对照的工作台页面**：侧栏「系统更新」按钮与对话框（project-aggregation `src/UpdateStatus.tsx` 提交 `c03c83f`，样式 `src/updates.css` 提交 `9222ed6`）。

**页面**：`web/src/UpdateStatus.tsx` 固定放在左侧栏顶部品牌区下方（v0.252.2 从「系统」组末尾移至左上角），按钮下方小字是状态；对话框照工作台的顺序：摘要、警告（待启用、断线、检查失败、请求没被取走）、本次更新进度与安装脚本输出（更新进行中与完成后默认折叠，仅在失败或中断时自动展开，手动切换在同任务同阶段轮询间保持）、版本（当前 → 最新正式版、更新内容）、确认区、底部「检查更新 / 查看更新」或「返回 / 确认更新到 vX」。文字与按钮能否点的规则在 `web/src/update-view.ts`，单元测试 `test/update-view.test.ts`。没做工作台的 Token、更新方式、事件流、下载进度条、新版本弹窗与阶段耗时（[update.md](update.md)《本次不做》）。

**样式**：`web/src/updates.css` 文件头写明从工作台复制的行段；`.icon-button`、`.text-button` 取自工作台 `src/styles.css` 提交 `3e1d69b` 第 98–100 行并限定在对话框内；本仓库新增的只有 `.update-job-step` 与 `.update-output`（安装脚本输出框）。

**验证**：临时替身后端（模拟执行器加可切换的更新状态）上，无头浏览器 1280 与 390 宽度看了可更新、确认区、运行中、失败、待启用五种状态，对话框和页面都无横向溢出，控制台没有 CSP 报错（只有未配置模块的入口探测 404）。

**回滚**：见 [update.md](update.md)《失败时与回滚》。

## 海力士页：两腿名义平衡（H2）

方案与口径见 [hynix.md](hynix.md) 第 7 节。

**对照的页面**：工作台没有这个功能的页面，所以照本仓库海力士页已有的部件排：表格沿用溢价表（`execution-progress-table spread-table`，390 宽度下转为卡片式行），调平预览沿用下单预览卡片（`execution-review`），阈值表单沿用执行参数的折叠区（`execution-advanced` 加 `execution-settings`），状态徽标沿用持仓表的 `trading-status`（正常绿、建议调平黄、尽快处理红，不可用灰）。

**页面**：`web/src/HynixBalance.tsx`，放在海力士持仓之后、执行面板之前；`GET /api/hynix/state` 没有 `balance`（旧服务）时不显示。

- 每个交易所一行：多头腿、空头腿（合约、数量、名义金额）、净敞口（USDT，净多 / 净空）、占比（占较大一腿）、状态、两个建议与「减仓调平」「加仓调平」按钮。不成对显示原因与各腿，不给按钮；不可用只写原因；没有持仓写“没有海力士持仓”。标题下一句写明名义金额与占比的口径，建议数量向下取整，实际以预览为准。
- 失衡告警开关（v0.195.0，R2，回滚版本 `v0.194.1`）：面板标题栏右侧放「关闭失衡告警 / 开启失衡告警」按钮（`.button.secondary`），关闭前弹确认框，重开一键生效；关闭后表格上方展示琥珀色提醒条（`.execution-message.warning`），折叠区摘要同步显示开启/关闭态。按钮请求只提交 `{ alertEnabled }`，不覆盖阈值草稿；切换成功后用 `effectiveAlertEnabled` 保护至保存后的新读数到达（L089），迟到旧轮询不会把状态翻回。
- 阈值设置：调平线、硬上限、最小差额，本地先按服务的规则校验再 `POST /api/hynix/balance/settings`（只提交三阈值，不覆盖开关状态），成功后刷新状态；设置库不可用时显示原因并禁用保存。表单只在没有未保存修改时跟随服务端值；保存后只认保存之后取得的读数，迟到的旧轮询不会把值盖回去（L089）。
- 一键调平：按钮只在该方向建议可用时可点（状态正常也可以），点后发 `{ market: 'hynix', preset: 'rebalance', venue, method, timeoutMs: 60000 }` 预览（不带合约、方向、数量，不带价格保护，用执行器默认值）。预览卡片列交易所与账户、调平腿（买卖与只减仓、数量、价格保护界限、盘口）、调平前两腿名义与净敞口、调平后估算净敞口、说明与过期提示；「确认并实盘调平」先 `confirm()`，请求编号沿用 `RequestIds` 与 `confirmRefused`，结果未知时提示沿用同一编号重试。受理后交给执行面板的任务追踪并刷新状态。预览进行或待确认时，面板内其他调平按钮禁用；与下单表单的预览互不影响。预览字段缺失时显示“—”。
- 任务卡片（`OilPage.tsx`）：`preset === 'rebalance'` 时标题为“<交易所> 调平 · 减仓 / 加仓”，腿标为“调平腿”，追踪状态、人工处理与合约锁的说明不提首腿、对冲腿与两腿。原油与海力士双腿任务的显示不变。
- 格式化、读数容错、建议与确认文案、表单校验、请求体在不依赖 DOM 的 `web/src/hynix-balance.ts`，由 `test/hynix-balance-page.test.ts` 覆盖。金额与占比两位小数，按十进制字符串四舍五入（与飞书告警的 `fixed2` 相同），不经浮点。

**样式**：没有新增规则。

**本地预览**：`pnpm build:web; node scripts/dev-hynix.ts [--port 4732]`，在模拟 Binance / Bybit 上起执行器、原油与海力士行情，启动时造出 Binance 不等名义的两腿（空 10 ADR、多 0.9 正股）与 Bybit 单腿 ADR 多头，临时数据目录退出时删除。

**验证**：在上面的预览服务上用无头浏览器：1280 宽度看读数（Binance 净空 52.02 USDT、12.62%、尽快处理；Bybit 不成对），改阈值为 3 / 20 / 60.5 保存后重新进入页面仍是新值，Binance 状态按最小差额变为正常；硬上限填 2 时本地提示“调平线须低于硬上限”。减仓调平预览（平 ADR 空头 1.26，只减仓，调平后估算 0.08 USDT）→ 确认 → 任务完成，下一轮持仓读取后 Binance 净敞口 0.08 USDT、正常，两个建议显示不足最小下单量；390 宽度加仓调平（加正股多头 0.129）预览、确认、任务卡片显示“Binance 调平 · 加仓”。v0.195.0 失衡告警开关在同一预览服务上经 1280×900 与 390×844 验收：关闭弹窗取消与确认、提醒条与摘要切换、刷新持久化、编辑阈值草稿期间切换开关不丢失草稿、保存阈值不覆盖关闭态、一键重开、零内联样式与零控制台/CSP 报错。两种宽度都没有横向溢出，页面没有报错。本机无头浏览器的截图只用来看版式；未与工作台并排对比（工作台没有对应页面）。

## 海力士自动开平仓与分批（H3）

**对照的工作台页面**：交易中心的自动规则 `src/TradingAutoRules.tsx`（海力士溢价规则）与下单表单的分批（`src/TradingExecution.tsx`），`origin/main` `7745181`；排版照本仓库原油页的同名区块。

**页面**：海力士页执行面板下方加「自动开平仓」区块，复用 `web/src/OilRules.tsx`（`market="hynix"`）：只列海力士规则，阈值单位 %，规模为每腿名义金额（USDT），方向写「做空溢价：卖 ADR / 买 正股」，持有写「ADR 空 x · 正股 多 y」，信号记录写 ADR / 正股盘口时间。原油与海力士规则表单都多「分批 · 批数」「批次间隔 · 秒」，卡片显示「每腿 … ，分 N 批、间隔 S 秒」，实盘确认框写明分批。海力士下单表单「执行参数」多批数与间隔（首腿市价或本地追价时显示），预览卡片多「分批」一行。表单换算与校验在 `web/src/oil-rules-form.ts`、`web/src/hynix-form.ts`，由 `test/oil-rules-form.test.ts`、`test/hynix.test.ts` 覆盖。没有新样式，全部沿用 `trading.css` 里已从工作台复制的规则。

**验证**：见 [hynix.md](hynix.md) 第 8.7 节（替身后端，1280 与 390 宽度，无横向溢出）。

**回滚**：`sudo bash install.sh --version v0.52.1`；回退前先停用并处理全部海力士规则与分批规则（[hynix.md](hynix.md) 第 8.3 节）。

## 金油页（G1，v0.74.0）

**对照的页面**：本仓库 `web/src/HynixPage.tsx`（v0.73.0）。工作台没有金油执行页面，版式照海力士页，不做两腿名义平衡、四腿与自动规则（[goldoil.md](goldoil.md) 第 7 节）。

**页面**：`web/src/GoldOilPage.tsx`，侧栏交易中心组排在海力士之后。自上而下：
- 金油比实时行情：每所每个油品一行，列为 XAU 买一 / 卖一、油买一 / 卖一、金油比（中间价）、卖出比值（XAU 买一 ÷ 油卖一）、买入比值（XAU 卖一 ÷ 油买一），保留 3 位小数；跨所 XAU 价差折叠。
- 金油持仓：XAU、CL、BZ 三个合约。油腿是账户该合约的全部持仓，含原油页的仓位。
- 执行面板：任务列表只列金油任务，下单表单有同所金油比（选油品与首腿）和跨所 XAU 两个预设，开仓按每腿等金额，平仓可按数量或按持仓填入，可分批。

持仓表、任务卡片、同步行和确认的请求编号逻辑从 `OilPage.tsx` 导出复用；任务卡片按 `market` 显示合约数量。表单换算在 `web/src/goldoil-form.ts`，由 `test/goldoil.test.ts` 覆盖。

**样式**：没有新增规则，沿用 `trading.css`。

**验证**：`scripts/dev-hynix.ts` 模拟 Binance / Bybit 上的临时预览服务，无头浏览器 1280 与 390 宽度，见 [goldoil.md](goldoil.md) 第 5 节。

**回滚**：见 README 回退表 v0.74.0 一行（先确认没有未结束的金油任务）。

## DEX 价差页

**v0.249.0 新增「资产」页签（R2，回滚版本 `v0.248.0`）**：用户要求在 DEX 价差模块里看各交易所的资产与盈亏曲线，按用户选择做成精简的第 7 个页签 `#/varlighter/accounts`（v0.237.0 去掉的旧地址重新直达），覆盖已有的 5 个实盘账户（Lighter 主网、Lighter RH、Entropy、XYZ、Entropy 剥头皮），不恢复旧「账户资产」页的成交、资金费、持仓与策略实盘明细表。后端、接口与库都不改：页面读既有的 `GET /api/varlighter/accounts?trades=0&funding=0&live=0`（只要资产与曲线，曲线默认 300 点，15 秒一次），刷新按钮仍走 `POST accounts/refresh`（10 秒冷却）。页面自上而下：说明与「管理凭据」（指向设置页）/「刷新账户」工具条；四张读数卡（账户总权益、可用余额、未实现盈亏、近 30 天已实现与资金费）；合计账户权益走势（各账户同一轮快照相加，共用保证金只算一次，附快照覆盖与缺测说明）；每个已配置账户一张卡片（权益、可用、未实现、近 30 天已实现、已用保证金与持仓、更新时间），卡片下方「权益 / 盈亏」切换：权益为 5 分钟快照曲线，缺测处断开；盈亏在 Hyperliquid 系是近 30 天成交与资金费累计的净盈亏，在 Lighter 系是交易所 `/pnl` 按日的 `trade_pnl`，只录只读账户编号或读取失败时写明原因。未配置的账户只在底部列出名字。在这个页签时页头 `state` 与预测挂单、下单测速一样改为 30 秒读一次。代码：新增 `VarLighterAccounts.tsx`；`parts.tsx` 加 `AccountLineChart`（基于 `svg-plot.tsx`，按币种格式化纵轴）；`varlighter-form.ts` 加回 `formatCurrencyAmount`、`signedCurrencyAmount`、`accountHealthBadge`，新增 `ACCOUNTS_VIEW_PATH`、`parseAccountsView`、`equityChartPoints`、`venuePnlChart`、`venueEquityEmpty`、`duplicateAccountNote`、`summaryCoverage`（近 30 天已实现与资金费没有全部账户计入时在页脚写「仅含…」）；`varlighter.css` 复用原「账户资产」小节，只加卡片内小标题一条规则。验证：`pnpm check`、`web/test/varlighter-form.test.mjs` 本机通过（新增资产页签用例，路由用例把 `accounts` 移出“回总览”的旧地址）；`pnpm build:web` 后预览替身 1280 与 375 宽度走查，五张卡片权益曲线、Lighter / Entropy 盈亏切换、RH 只读账户提示、XYZ 共用保证金提示与刷新按钮正常，375 宽 `scrollWidth === innerWidth`，控制台只有替身未挂载接口的 404。详见 [dexspread.md](dexspread.md) 第 75 节。

**v0.238.0 恢复预测挂单与下单测速（R2，回滚版本 `v0.237.0`）**：用户要求把这两个页签加回来，其余精简保持不变。页签为总览、实盘、设置、自适应套利、预测挂单（`#/varlighter/maker`，旧地址 `#/varlighter?tab=maker` 同样直达）、下单测速（`#/varlighter/order-bench`）六个。两页的组件、表单模块、单测与浏览器测试按 `v0.236.1` 原样恢复（`VarLighterMaker.tsx`、`varlighter-maker-form.ts`、`VarLighterOrderBench.tsx`、`varlighter-order-bench-form.ts`，`web/test/varlighter-{maker,order-bench}-form.test.mjs`，`web/browser/varlighter-{maker,order-bench}.test.mjs`），连同它们用到、上一版删掉的 `stampMsText`、`parseRangeTuple`、`entropyAccountModeBadge` 与 `varlighter.css`「预测型 Entropy ALO」小节。两页自己读数据，在这两个页签时页头状态改为 30 秒读一次 `state`；下单测速里「管理实盘凭据」改指向设置页。预测挂单观察盘重新有页面开关。剥头皮、领先测速、标的详情与账户资产仍不提供页面。验证：`pnpm check`、`pnpm build:web`、受影响的 web 单测本机通过；预览替身在 1280 与 390 宽度走查两个页签和总览，`scrollWidth === 390`，控制台只有替身未挂载接口的 404。

**v0.237.0 精简（R2，回滚版本 `v0.236.1`）**：用户认为页面过于复杂，按用户选择只保留自适应套利，其余子功能只删页面、后端与数据不动。本条以下各条里与此冲突的内容都只适用于 v0.236.1 及以前。

- 页签 9 个减为 4 个：总览（`#/varlighter`）、实盘（`#/varlighter/ready`）、设置（`#/varlighter/settings`）、自适应套利（`#/varlighter/arb`）。删掉单边剥头皮、预测挂单、标的详情、账户资产、领先测速与下单测速六个页签及其前端文件、表单模块、单测与浏览器测试（`varlighter-maker`、`varlighter-order-bench`、`dex-accounts`）。旧地址（含 `#/varlighter/detail/<配对键>`、`?tab=maker`）一律回到总览。删除时线上剥头皮总开关关着、没有持仓；预测挂单的观察盘（只模拟、不下真单）仍按原配置在后台运行，页面上不再有它的开关，要停需回滚到 `v0.236.1` 关闭后再升级。
- 页头只有一枚数据状态：全部正常写「数据正常」，否则写「N 项异常」，悬停列出各项（Var 报价、各场所行情流、目录、盘口、策略暂停），明细在设置页「采集状态」。去掉页头说明段落。
- 总览：四张读数卡换成一行小标签（实盘开关、今日净盈亏、持仓笔数、开仓机会）；失联标的面板保留；去掉逐笔录制面板（移到设置页）、场所组合筛选、简洁 / 完整视图切换与「这些数字怎么看」。表格只剩 4 列：标的（下面小字写两腿场所，规格不同或待确认才有标记）、策略（关 / 自适应 / 普通，含 Var 腿的是关 / 仅采集，下面一行写持仓、尚未纳入实盘、自适应未就绪或样本不足）、价差（小字写平时水平或数据过期）、距开仓（进度条；偏离为正且样本未过期时写卖哪边买哪边；为什么没开仓的一行保留）。模式切换的确认与提交逻辑原样保留。
- 实盘：原「实盘准备」的实盘开关面板逻辑不变（打开实盘仍按表单里的限额与执行参数提交、二次核对），只把限额、资金与杠杆、高级执行参数和保存按钮收进折叠区「限额与执行参数（单笔、同时、日亏上限）」，有格式错误时自动展开，有未保存修改时在标题上注明；保存与开关结果提示移到折叠区外。持仓、成交、事件照旧；执行质量、盈亏分组、Entropy 成本核对与返佣对账收进「更多统计」，展开后才挂载、才请求 `entropy-cost` 与 `rebate-ledger`。
- 设置：下单凭据（`VarLighterLive part="keys"`，30 秒读一次；剥头皮独立账户只在仍已录入时显示，以便移除）、基线与成本参数、自动配对、手动配对、规格核对、逐笔录制、采集状态、上线前核对清单。
- 代码：`VarLighterPage.tsx` 重写；`varlighter-form.ts`、`parts.tsx`、`form-shared.ts` 里只被已删页签用到的 58 个导出一并删除，单测同步删去对应用例，路由用例改为四个页签与旧地址回总览。
- 验证：`pnpm check`、`web/test` 全部单测本机通过；`pnpm build:web` 后用 `node scripts/dev-varlighter.ts --port 4746` 替身在 1280 宽度走查四个页签：总览把 RH↔主网 ETH 切到「普通」回 200 并显示结果提示；实盘页展开两个折叠区，统计接口只在展开后请求；旧地址 `#/varlighter/scalp` 落到总览。390 宽度四个页签 `documentElement.scrollWidth === 390`，表格在面板内滚动。控制台只有预览替身未挂载的 `/api/update`、`/api/host`、`/api/read-token` 404。总览正文字数由约 4800 降到约 1800，实盘页面板由 21 个降到 5 个、正文由约 10500 字降到约 1700 字。

总览在失联标的提示与配对表之间显示「逐笔录制」（v0.158.0 新增总开关与分场所开关、各 DEX 场所跟踪腿数及 Var 按分钟轮询写入说明，见 [dexspread.md](dexspread.md) 第 46 节，回滚版本 `v0.157.0`；v0.161.0 新增 `Arcus 参考腿` 开关与独立状态行，见第 48 节，回滚版本 `v0.160.2`；更早仅含基础状态的面板回滚至 `v0.139.1`）。控制区包含 `逐笔录制总开关` 与 `Var` / `Lighter 主网` / `Lighter RH` / `Entropy` / `XYZ` / `Binance 参考腿` / `Arcus 参考腿` 七枚勾选框，提交走 `POST /api/varlighter/recording`（通过 `useWrite` 串行锁定并在快照未更新或 `available === false` 时禁用）。状态徽章按开关与工作线程状态细分「已关闭 / 正在停写 / 已启用 · 仅录参考腿 / 已启用 · 全部场所已关」，Binance 与 Arcus 参考腿在总开关或各自场所开关关闭时显示「已关闭」，「这些数字怎么看」同步说明 Var 仅采集配对与总开关停写行为。配对双腿与信号列出当前积压、服务本次启动后的丢弃和确认写入、最近成功写入确认时的主循环采样时刻。共享库一行显示最近成功维护的时刻、在用容量、可用磁盘空间、保留期和停写阈值。Binance 参考腿与 Arcus 参考腿各自按工作线程统计连接、核价、写入与丢弃，显示自己的报告与一档时刻。页面复用五秒一次的 `state`，维护与两路参考腿各自按来源时刻判断过期。刷新失败时显示上次快照，旧版批次读数注明来源，缺少的字段显示未提供。沿用总览面板与账户页指标样式（全页面无内联样式，符合 strict CSP）。见 [dexspread.md](dexspread.md) 第 30、36、46、48 节。

v0.164.0 起分场所开关下方新增「录制币种」（[dexspread.md](dexspread.md) 第 50 节，回滚版本 `v0.163.1`）：录哪些币种只由这份名单决定，与配对是否启用无关。名单里的币种逐个列出，勾选框后面是各上架场所的录制方式徽章（`逐笔` / `全市场行情（滞后数秒）` / `60 秒轮询` / `行情未连接` / `场所已关`，没有场所上架时显示「没有场所上架或目录未取到」），取消勾选即移出名单；输入框按代码加入（格式与 200 个上限在 `recordSymbolInput` 里先校验）；折叠区「配对表里还没录的币种」列出总览配对表里其余代码供勾选。请求仍是 `POST /api/varlighter/recording`（`{ symbols: { "<代码>": true|false } }`），与总开关、分场所开关共用同一个 `useWrite` 串行锁。状态徽章新增「已启用 · 未选币种」「已启用 · 名单币种暂无可录场所」，指标行标题改为「币种各腿与信号」。样式只在 `styles.css`《本服务：DEX 总览的逐笔录制状态》小节加 `.vl-record-symbols*`、`.vl-record-symbol-list`、`.vl-record-modes`、`.vl-record-add`、`.vl-record-candidate*`，名单与候选各自限高并在框内滚动。工作台没有对应页面，按本页已有的勾选框、徽章与 `button secondary` 拼。浏览器验收（`node scripts/dev-varlighter.ts --port 4746` 替身，`1280×800` 与 `390×844`）：升级迁移出的 5 个币种（含目录里没有的 `DELISTED`，显示「没有场所上架或目录未取到」）与各场所徽章正常；从折叠区勾选 `SOL`、取消勾选 `BTC`、输入框回车加入 `TSLA` 均回 200 并即时更新名单、腿数与候选；输入 `a b` 在本地提示格式错误、不发请求；`390` 宽度下 `documentElement.scrollWidth === 390`、面板内无元素越出视口；无 CSP 报错（独立预览未挂载的 `/api/update` 等仍回 404）。

账户权益与交易所盈亏按时间分桶保留首尾、高低点。总权益只画各配置场所在三分钟内都有快照的轮次。单场所或全部场所同时漏采时，在有效快照之间断线，图旁列出实际覆盖时间、有效时点及最近的缺测时段。切换单场所后沿用该场所的结算币种。已有两个有效时点仍可画出分段曲线。

开仓机会、总览方向、进度和距开仓排序取配对生效的开仓方向。旧版应答从同一份状态中的配对设置读取方向，未配置的配对沿用双向默认值。过期样本保留上次读数，退出当前机会的排序与高亮。断线或刷新失败时，机会数显示「—」，下一次成功读取行情后恢复。此项可回滚至 v0.116.0。

v0.88.0 起页面标题与左侧栏入口从「Var/Lighter 价差」改为「DEX 价差」，场所加上 Entropy，配对推广为任意两腿（[dexspread.md](dexspread.md) 第 10 节）；对照页面就是 v0.87.0 的 Var/Lighter 价差页，回退版本 v0.87.0。

**对照的工作台页面**：工作台没有这个页面，骨架照本仓库的 Ondo 页（`wb-heading`、`panel`、`callout`、表格样式同 `ondo.css` 的 `.om-table`）；最初的回退版本 v0.79.1。代码在 `web/src/varlighter/`，内容见 [varlighter.md](varlighter.md) 第 9、10 节；`config.json` 写 `"varLighter": false` 时左侧栏没有入口。

- 左侧栏入口在「交易中心」组原生跨所套利之后。五个页签都在地址里：`#/varlighter`、`#/varlighter/detail/<配对键>`（如 `var:AAPL|rh:AAPL`、`lighter:SOL|rh:ETH@0.05`，冒号、竖线与 @ 不转义；v0.88.0 以前的 `rh:AAPL` 升级为 `var:AAPL|rh:AAPL`，只有代码的旧地址回到默认配对）、`#/varlighter/paper`、`#/varlighter/accounts`、`#/varlighter/ready`。
- 页头右侧每个来源一枚状态：Var 报价时效（没有组合或手动配对用到 Var 时不显示）、每个采集中的行情流场所（Lighter RH、Lighter 主网、Entropy：行情流、配对数、盘口快照新鲜度，悬停看错误）、模拟盘暂停。
- 价差总览：四个读数卡（配对数按组合分列、手动配对另计）、筛选（代码或名称、场所组合与「手动」、只看已启用或有持仓）、可排序表格；同一代码在几个组合里是几行，带「Var↔RH」这类组合标签（手动配对用警示色）。表头写「卖 A / 买 A」，A 是配对键里的第一条腿；信号列与持仓写 A 一侧的方向简写（悬停看两腿全称），资金费列写两腿场所。有失联配对（下架、规格改判或 30 分钟无样本）时表格上方多一个「失联的标的」面板，写明原因，可停用或按最后样本平仓；处理完最后一行后结果提示留在原处。已启用且在冷却中的配对在模拟盘列写冷却截止时刻。
- 标的详情：下拉按「代码 · 两腿场所（手动） · 名称」选配对；手动配对多一条说明（两腿合约、乘数、备注）；读数里「两腿合约」写两腿代码、乘数、手续费与行情流腿的市场编号；走势图（中间价基差、卖 A 与买 A 的可成交价差、基线与入场带、开平仓点）、按时段统计、参数与回测（方向按两腿场所写全称）、下单预演（每条行情流腿各一段下单字段）、该配对的成交。「与已保存参数一致」按规整后的参数比较（v0.88.0 修复刚打开就显示“有未保存的修改”）。
- 模拟盘：汇总卡、持仓（开仓价写 A / B 两腿，B 腿按乘数折算，可手动平仓）、累计净盈亏、按日汇总、成交、事件、清空（输入 RESET）。权益图刻度间隔小于 1 美元时带小数。
- 实盘准备：核对清单（多「两腿手续费」一项）、全局参数与风控（手续费按四个场所各一个，留空按目录费率）、「自动配对」（六个场所组合的开关与各自配对数；场所的停采 / 开采按钮已去掉，场所由组合与手动配对决定）、「手动配对」（A、B 两腿的场所与代码，代码框带该场所目录的候选与标记价，乘数旁实时算两腿价格差；类别、备注；已添加的列表可删，启用中或有持仓的不能删，删除前确认）、规格核对（按配对确认，手动配对注明）、采集状态（Var、行情流配对的节拍（v0.93.0 起启用后 5 秒、未启用 20 秒）、每个场所的行情流、流量折算、目录、盘口快照）。
- 组合筛选按钮多时整按钮换行，不在按钮内折行。窄屏（390 px）时表格在面板内横向滚动，不撑宽页面。本地预览：`pnpm build:web` 后 `node scripts/dev-varlighter.ts`（替身行情：Var、Lighter RH、主网与 Entropy，一个 RH↔主网手动配对和一个失联持仓）。
- 验证（v0.88.0）：内置浏览器 1280 与 375 宽度走查四个页签，见 [dexspread.md](dexspread.md) 第 10.9 节。
- 实盘（v0.102.0，R3，回退版本 v0.101.0）：实盘准备页最上面加「实盘」一组面板（`VarLighterLive.tsx`）：总开关与实盘配对、限额、下单凭据（密码框，只写不读，提交后清空）、实盘持仓（平仓、已人工处理）、实盘成交与事件。工作台没有对应页面。范围、凭据处理与验证见 [dexspread.md](dexspread.md) 第 13 节。
- 价差总览的简洁视图（v0.92.0，R2，回退版本 v0.91.0）：表格默认是「简洁」视图，工具栏右侧可切到「完整」（原来的 11 列，内容不变），选择存在本浏览器（`localStorage`，读不到时用简洁）。简洁视图 6 列：标的（名称与类别并在小字里，「已确认」标记不显示）、当前价差（小字写「平时」的基线中位数，样本超过 5 分钟写数据时间）、距开仓（「还差 x」或「已到开仓线」，加一条 SVG 进度条和「偏离 / 开仓线」）、操作方向（卖、买两个场所标签）、交易成本（按一档估算的写「估算」）、模拟盘。到开仓线的行用绿色底与左边线；样本超过 5 分钟的行不高亮、不计入「开仓机会」（两种视图都是），偏离不为正的行不显示操作方向。切回简洁时，排序列不在简洁表头里的（偏离 σ、样本、类别）改回按距开仓排。读数卡改为：开仓机会（有机会时整卡绿色）、监控中的配对、模拟盘累计盈亏、模拟持仓；采集起点移到面板标题右侧。表格下方的长段说明收进「这些数字怎么看」折叠区，简洁视图下逐项用白话解释，完整视图保留原说明。页头说明改成白话。进度与买卖场所的换算在 `varlighter-form.ts`（`entryProgress`、`directionSides`、`readOverviewMode`），由 `web/test/varlighter-form.test.mjs` 覆盖。只改页面，不改接口与参数。验证：`dev-varlighter.ts` 替身后端，无头浏览器 1280 与 390 宽度看了简洁与完整两种视图、切换后存储与排序回退、把一个配对的入场偏离调低后出现高亮行与绿色读数卡；390 宽度页面无横向溢出（表格在面板内滚动），无页面报错。
- 总览勾选启用与自动配置（v0.93.0，R2，回退版本 v0.92.1）：「模拟盘」列从表格最后挪到标的后面（简洁与完整两种视图都是），内容是一个复选框加状态：勾选即启用并交给自动配置，取消勾选只停用；启用后写「已启用」，用自动配置的带「自动」标记（还没有推荐值时为警示色并写「样本不足，暂不开仓」），有持仓的带「持仓」标记与浮动盈亏，冷却中写截止时刻。规格待确认或不同、且还没启用的配对复选框禁用并写原因；写入进行中全部禁用。结果提示显示在表格上方。距开仓与信号列的开仓线是当前生效的值。详情页「参数与回测」顶部加自动配置块（`.vl-auto`）：开关、状态标记、四项推荐值、依据说明与「填入表单」；开着时四个输入框下方的说明换成「自动配置中，当前用 x；这里是关闭自动配置后的值」，走势图的入场带与读数卡的入场、出场按生效值。请求体在 `varlighter-form.ts`（`quickEnableBody`、`autoBody`、`autoFormPatch`），由 `web/test/varlighter-form.test.mjs` 覆盖。新样式 `.vl-check`、`.vl-auto` 只用设计令牌。总览每 5 秒读一次状态。验证：`dev-varlighter.ts` 替身后端，无头浏览器 1280 宽度在总览勾选 TSLA Var↔RH，行内变为「已启用 · 自动」、开仓线由 15 变为推荐的 12，详情页自动配置块显示四项推荐值与依据；390 宽度总览表格在面板内横向滚动，页面无横向溢出。
- 去掉模拟盘（v0.112.0，R3，回退版本 v0.111.2，[dexspread.md](dexspread.md) 第 18 节）：没有「模拟盘」页签，`#/varlighter/paper` 回到总览；总览勾选列改名「策略」，持仓标记与浮盈来自实盘持仓（写阶段：开仓中、持有、平仓中、待处理）；读数卡换成「实盘今日净盈亏」「实盘持仓」；失联面板的平仓按钮对实盘持仓发手动平仓。详情页走势图的开平仓标记与成交表用这个配对已结束的实盘持仓。平仓原因统一用 `reasonLabel` 显示中文名。上面几条里的模拟盘内容只适用于 v0.111.2 及以前。
- 行情流配对按推送判断（v0.94.0，R2，回退版本 v0.93.0）：页面只改文字。实盘准备页「采集状态」的「行情流配对」一行多一条小字「按推送判断（启动以来）：x 次，成交 y 次，最近被挡：…」（读 `sources.push`，旧服务端没有时不显示），采集说明与总览的口径说明各加一句「一档一有变化就判断开平仓」。
- 账户资产页签（v0.108.0，R2，回退版本 v0.107.0）：新增第五个页签「账户资产」（`#/varlighter/accounts`，`VarLighterAccounts.tsx`），并在「实盘准备」页实盘面板标题增加跳转链接。页面顶部提供场所筛选（全部 / Lighter 主网 / Lighter RH / Entropy）与带 10 秒冷却的「刷新账户」按钮（不阻塞 POST 超时，触发后每 2 秒自动跟进直到后台拉完）；四张汇总指标卡（总权益、可用余额与保证金占用、未实现盈亏、近 30 天资金费与已实现盈亏/策略实盘对照），三张场所卡片分别展示 Lighter（USDC）、RH（USDG，仅只读账户时提示录入 API 凭据）与 Entropy（HIP-3 `io` 盘 USDC）并列出非零现货资产；下方展示 `EquityLineChart` 组合权益快照曲线（单选场所时可切交易所盈亏曲线）与近 30 天汇总对照、活跃持仓表（含估算标记价标识）以及「成交记录 / 资金费记录 / 策略实盘成交」三页签与截断提示。接口（`GET /api/varlighter/accounts`、`POST /api/varlighter/accounts/refresh`）仅限浏览器会话，不进入只读令牌范围，所有返回与报错均不包含账户编号、钱包地址、私钥与鉴权令牌；表单与展示换算提取在 `varlighter-form.ts`，由 `web/test/varlighter-form.test.mjs` 覆盖。新样式 `.vl-acc-*` 只使用设计令牌，窄屏（390 px）单列堆叠并在面板内横向滚动表格。本地预览与浏览器走查见 [dexspread.md](dexspread.md) 第 14 节。
- 成本列分列买卖价差与手续费（v0.112.1，R1，回退版本 v0.112.0）：总览两种视图的成本列，大字仍是合计（`totalCost`，手续费未知或旧服务没给时只有买卖价差），小字改为分列两项，如「买卖价差 6.0 + 手续费 0.4」；按一档估算的在买卖价差后写「（估算）」，手续费为 0 也写出，缺项写「缺盘口」「手续费未知」（警示色）。表头提示与「这些数字怎么看」写明两项各指什么。详情页分时段统计的「往返成本」列改名「往返买卖价差」（数值不变，本来就不含手续费），标题旁写出两腿往返手续费另计的数；自动配置说明与「最低预期净利」提示里的「往返成本」同样改为「往返买卖价差」。文字在 `varlighter-form.ts` 的 `costBreakdown`，由 `web/test/varlighter-form.test.mjs` 覆盖。只改页面文字，接口与策略口径不变。
- Entropy 默认成本与实际返佣核对（v0.111.0，R3，回退版本 v0.110.1）：无对应工作台页面。总览（`VarLighterPage.tsx`）简洁视图与完整视图成本列改用含双腿往返手续费的 `totalCost`，副行标注 `含费 x` 与 `估算`（缺失盘口标 `缺盘口` / 缺失目录费率标 `手续费未知`）；详情页（`VarLighterDetail.tsx`）在「两腿合约」副行补充往返手续费合计，并写明分时段统计不含手续费；实盘准备页（`VarLighterLive.tsx`）参数区更新默认 `0.2 bps` 提示并在「实盘成交」下方新增「Entropy 实际成本与返佣核对」面板（`14 天 / 30 天 / 全部` 切换、立即同步、JSON 导出、实扣费率与策略假设缺口汇总、下次实领 `HYPE` 单价/折算反推计算器与 `io:*` 成交明细表，隐藏钱包地址）。预览服务（`127.0.0.1:4733`）已通过内置浏览器桌面与 `390x844` 宽度走查，见 [dexspread.md](dexspread.md) 第 17 节。
- 「为什么没开仓」与实盘页读数（v0.114.0，R3，回退版本 v0.113.0，[dexspread.md](dexspread.md) 第 20 节；`v0.159.0` 估值与出场线升级见第 47 节）：无对应工作台页面，沿用本页已有的表格、读数卡与折叠样式。总览「距开仓」列下，已启用且没有持仓的配对多一行小字「未开仓：原因」（`GateLine`，最多三行，全文在悬停提示里，悬停还写最近一次到线被挡的时刻与原因）；原因要人处理（`gate.attention`，如凭据、余额、账户读数、规格、实盘已停止）时用警示色，价差已到开仓线却被这类原因挡住的行改用警示色底与左边线，读数卡写「到线被挡 N 个」；策略本来就会等的（冷却、时段、净利不足）与用户自己的设置（总开关没开、没勾选）用灰字，不计入「到线被挡」；样本超过 5 分钟的行不算到线。基线还在后台预热的写「基线预热中」。实盘页：持仓表列改为 标的·方向、状态（说明折在状态下）、浮盈（基点，小字是扣掉手续费后的净额——`v0.159.0` 起实盘估值净额不再扣全局模拟滑点）、入场价差（实际成交的，小字是信号里的，以及按持仓方向换算的「比信号好 / 差多少」；不在持有中的不估值）、偏离 / 出场线（`v0.159.0` 起展示随自适应单向收紧与持有时间衰减的当前有效出场线，悬停对照开仓出场线）、距止损、持有 / 最长持有、A 腿、B 腿、操作；操作列横向滚动时贴右（650 px 以下不贴）。成交表只逐行列有成交的持仓（最近 50 笔，列为 标的·方向、净盈亏、结束、原因、A 开 / 平、B 开 / 平），表头上方写今天（UTC）与累计的结果计数（有成交、第一腿未成交、其他未成交、单腿），没成交的明细收在「最近未成交」折叠里。新增「执行质量」面板（第一腿未成交率、单腿次数；按订单角色的笔数、成交率、逆向滑点均值与 P50 / P90、发单到确认的 P50 / P90、信号到发单的 P50、确认来源占比，取有成交的最近 50 笔持仓的逐单遥测）。第一腿未成交率只算第一腿发出去的（有成交的加发出去没成交的），发单前就放弃的另外写笔数、不进分母；逐单遥测只有有成交的持仓，开仓 A 腿在里面必然成交，它的成交率改用结果计数算（1 − 第一腿未成交率）；滑点只计有真实成交均价的单，按限价估的不计；开仓 B 腿的「信号到发单」从 A 腿确认成交算起与「盈亏分组」面板（按配对、按 UTC 日、按平仓原因）。实盘开关、限额与执行参数表单有未保存的修改时不被轮询回来的值覆盖（L089），提供「放弃修改」；限额与执行参数在页面上按后端相同的范围校验，不合范围不发请求。「已人工处理」由手输 DISMISS 改为危险确认弹层，确认后才发请求，弹层返回后再核对一次该持仓仍是「需要人工处理」。换算与统计在 `varlighter-form.ts`（`gateNote`、`positionMarkCells`、`tradedPositions`、`untradedPositions`、`liveOutcomes`、`orderTelemetryStats`、`breakdownRows`、`rangeFieldErrors` 等），由 `web/test/varlighter-form.test.mjs` 覆盖，范围常量与 `src/varlighter/live.ts` 直接比对。新样式 `.vl-gate-note`、`.vl-blocked`、`.vl-stick`、`.vl-live-note`、`.vl-live-outcomes`、`.vl-live-breakdown` 只用设计令牌。旧服务没有这些字段时相应读数不显示，其余不变。

## MEV 套利页（v0.84.0，启用向导 v0.86.0）

**对照的工作台页面**：工作台没有这个页面，骨架与样式沿用本仓库的 Var/Lighter 价差页（`varlighter.css`，`parts.tsx` 的 `Badge`、`Metric`、`useWrite`），`mev.css` 只放本页特有的少量排版；回退版本 v0.83.0。代码在 `web/src/mev/`，内容与接口见 [mev.md](mev.md)；v0.85.0 起左侧栏入口总是显示，还没启用时是启用向导。

- 左侧栏入口在「链上」组（期权之后、系统之前），这个工作区第一次有页面。五个页签都在地址里：`#/mev`（概览）、`#/mev/opportunities`、`#/mev/transactions`、`#/mev/pools`、`#/mev/settings`；不认识的子地址不落在本页。
- 页头右侧是模式（观察 / 实盘）、合约核对、节点状态三枚状态。概览页有开始 / 停止按钮；不能开始时按钮禁用并写明原因（合约核对未过、未读到链上状态、节点落后、余额不足），服务端再核对一遍。
- 「开始实盘」先弹确认，内容由 `mev-form.ts` 的 `startConfirmText` 生成：热钱包地址与余额、执行合约、利润收款地址、每日 gas 预算、最低净利、熔断笔数，以及上次的故障记录或停止原因。请求带上热钱包地址和页面所见的故障记录、停止原因作确认；服务端的已变化时返回 409，页面提示刷新后重新确认。
- 设置页的比例类参数按百分数显示与填写，保存时换回小数；只做格式检查，范围由服务端校验并原样显示服务端的说明。
- 启用向导（v0.86.0，`MevSetup.tsx`，历史回滚见 [mev.md](mev.md) 第 5 节；回退版本 v0.85.0）：引擎没在运行时不显示页签，整页按阶段显示「录入热钱包 → 转入 gas 并部署执行合约 → 等待部署上链」。工作台没有对应页面，用本页已有的 `panel`、`vl-fields`、`vl-actions`、`mev-facts`、`Callout` 拼成，没有新增样式。私钥与节点地址的输入框是密码框、不自动填充，提交成功后立刻从组件状态里清掉；格式由 `mev-form.ts` 的 `setupRequest` 先查，报错不带私钥。页面经明文 http 且不是本机或 Tailscale 地址打开时表单上方有警告，更换节点的输入框下也有。部署与移除先弹确认（`deployConfirmText`、`resetConfirmText`），部署的确认里再显示一遍收款地址；没读到余额或余额为零时部署按钮禁用并写明原因。第 2、3 步下方有「移除热钱包，重新录入」与更换节点（部署在途时也可用，移除的确认里写明那笔交易仍可能上链）；发送结果不明时页面上方显示服务端的说明。
- 「设置」页签末尾是「热钱包与节点」卡片：地址、节点主机名、更换节点、移除热钱包；实盘中两个按钮禁用，由配置文件管理时只读并说明。
- 页面读到的状态里没有私钥与节点地址原文（只有主机名）。交易哈希与地址链到 basescan。
- 读取用共享读取层（`useLiveResource`），间隔 3 秒；窄屏（390 px）时表格在面板内横向滚动。本地预览：`pnpm build:web` 后 `node scripts/dev-mev.ts`（替身节点，不联网），加 `--setup` 看启用向导。
- v0.86.0 的验证：`dev-mev.ts --setup` 上用内置浏览器在 1280 与 390 宽度走了一遍：录入后显示热钱包地址与余额、第 2 步里更换节点与移除（移除后回到第 1 步）、重新录入、确认后部署、上链后自动进入观察模式、设置页签的卡片；格式不对的私钥被表单拦下（800 宽度下验证过）；工作台没有对应页面，未做并排对比；无横向溢出，控制台没有本页的报错。

## 只读接口令牌（v0.69.0）

**对照的工作台页面**：工作台没有对应功能，面板用本仓库设置页已有的部件拼成（`panel`、`section-head`、`execution-review-settings` 字段表、`settings-form-grid`、`Callout`）。范围与安全约束见 [mcp.md](mcp.md)。

**页面**：设置页在「飞书定时运行摘要」之后加「只读接口令牌」面板（`web/src/ReadTokenSettings.tsx`）：状态与编号、生成与到期时间、最近使用与近 24 小时请求数；「生成令牌 / 重新生成」「吊销」需要确认，新令牌只在本次显示，附复制按钮和在客户端电脑上执行的三条设置命令；下方「别名查询」把 `acct-`、`addr-`、`tx-` 别名查回原值。到期前 7 天起面板显示提醒，侧栏「设置」入口下显示一行小字。文案、别名校验与设置命令在 `web/src/read-token-form.ts`，单元测试 `test/read-token-form.test.ts`。

**样式**：`styles.css` 末尾新增 `.nav-notice`（侧栏小字）、`.read-token-commands`（命令框）、`.read-token-original`（查询结果）。

**验证**：临时替身执行进程（回环地址）上，无头浏览器 1280 与 390 宽度看了未生成、刚生成、即将到期三种状态；页面上生成令牌、用令牌读接口得到别名、在面板查回原地址、吊销后令牌读接口得到 401，全程无横向溢出、无 CSP 报错（只有未配置模块的入口探测 404）。

**回滚**：回退到 v0.68.1，面板与侧栏提示随之消失；`read-token.json` 留在数据目录不影响旧版本。

**多个令牌（v0.85.0）**：面板改为令牌列表（`table-wrap` 里的 `data` 表格：名称与编号、范围、状态、生成与到期、最近使用与近 24 小时，每行一个「吊销」按钮，吊销前确认）。下方「生成令牌」表单填名称（1–40 个字）并勾选范围（`public` 公开行情、`system` 系统状态（不含日志与飞书消息原文）、`portfolio` 账户与策略（含日志），默认全选），满 8 个时按钮停用并说明。新令牌只显示一次，写明是哪个名称的。到期提醒与侧栏提示逐个写名称，多个到期时侧栏写个数。校验与文案在 `read-token-form.ts` 的 `generateBody`、`expiryNotice`、`navNotice`。样式只新增 `.read-token-scopes`（范围复选框竖排，说明文字换行）。回滚到 v0.84.0 时面板回到单令牌，令牌文件按 [mcp.md](mcp.md) 第 8.4 节处理。

**验证（v0.85.0）**：`scripts/dev-varlighter.ts` 加上令牌（临时副本，未提交）在回环地址启动，内置浏览器 1280 与 390 宽度：页面上生成全选范围与只选「系统状态」的两个令牌，列表两行；只选系统的令牌读 `self` 200、`/api/status` 200、`/api/varlighter/state` 403 `token_scope`；吊销它后读 `self` 401，列表剩一行，刚生成的令牌框随之收起。两种宽度页面都没有横向溢出，390 宽时表格在 `table-wrap` 内横向滚动。验证时发现复选框按基线对齐偏上，改为居中。

## EQN 快讯与异动行情（v0.72.0）

**对照的工作台页面**：工作台没有快讯页面。快讯页按日志页的 `panel` + `section-head` + 筛选框拼，连接状态用运行状态页的 `.connection`（`mint` / `amber`）；异动行情页签用行情监控页已有的 `table-panel`、`section-heading`、`segmented`。

**页面**：侧栏「市场与机会」行情监控之后新增「快讯」（`#/news`，在 `.aster-module` 内）；行情监控页签最后新增「异动行情」，没有运行开关。两处共用 `web/src/NewsList.tsx`，数据校验与文案在 `web/src/news.ts`。内容与刷新间隔见 [news.md](news.md) 第 4 节。

**样式**：`styles.css` 末尾的快讯一节，只用 `--foreground`、`--muted-foreground`、`--border`、`--primary` 和间距、圆角令牌，两处页面各取所在页的配色。行情监控页的 `.monitor-desk button` 给按钮 40px 最小高度并重设字体，币种标签用 `.news-list .news-coin` 还原成标签尺寸（只是筛选捷径，搜索框仍可用）。手机宽度时间放到标题上方。

**验证**：`scripts/dev-monitor.ts` 预览接上替身 EQN（`test/news-fake.ts`），无头浏览器 1280 与 390 宽度：两处页面、频道与币种筛选、推送到达后经 REST 核对去掉“推送”标记，无横向滚动、无 CSP 报错。

**回滚**：回退到 v0.71.0，入口与页签随之消失；`config.json` 写过 `"news"` 的先删掉。

## 行情监控页：金油比（Monitor M-2f，v0.74.0）

**对照的工作台页面**：`modules/monitor/app/gold-oil-panel.tsx`（`584ebc8`）与 `app/gold-oil-svg-chart.tsx`（`8470785`）。回滚版本 v0.73.0（回退前先删 `monitor.goldoil`，见 [monitor.md](monitor.md) 的 M-2f）。

**页面**：行情监控页签「原油」之后新增「金油比」（`web/src/MonitorGoldOil.tsx`，数据整理在不依赖 React 的 `web/src/monitor-goldoil.ts`）。自上而下：标题与刷新、原油合约 CL / BZ 切换、状态行、四个读数、走势图（时间范围 1 天 / 1 周 / 1 月 / 全部，「金油比」与「标记价格」两个视图，价格视图上下两张图共用悬停）、告警面板（`<AlertSettings market="goldoil">`）、区间速览表与「如何计算」、数据来源。图表沿用原油页的 `SvgPlot`、`createHoverStore`、`niceAxis`、`sampleChartPoints`；缺口处插入空行断线，不插值。

**样式**：`monitor.css` 末尾 `goldoil-*` 一节，只用已有颜色与间距令牌，无内联样式。700px 以下图表标题区换行，范围按钮不折字。

**验证**：`scripts/dev-monitor.ts` 替身后端，headless Chromium 在 1280 与 390 宽度走 CL / BZ、两个视图、四个范围，添加并保存告警档位（POST 200）；两种宽度都没有横向溢出，没有 CSP 报错（只有预览环境本来就没有的 `/api/update`、`/api/read-token`、`/api/asset/positions` 返回 404）。截图环境缺中文字体，中文显示为方框，只核对了版式。

## 顶栏服务器负载与连线（v0.75.0）

- 对照工作台顶栏右侧的 `HostStatusBadge` 与 `ConnectionStatus`（project-aggregation `src/HostStatusBadge.tsx`、`src/ConnectionStatus.tsx`、`src/server-status-types.ts`，提交 `52337a9`），本服务对应 `web/src/HostStatusBadge.tsx`、`web/src/ConnectionStatus.tsx`、`web/src/host-status.ts`，挂在 `App.tsx` 顶栏面包屑右侧，顺序同工作台：先负载，后连线。
- 两个徽章共用一个 `/api/host` 订阅（`use-live-resource.ts`，每 3 秒，页面隐藏时暂停），这次读取的往返耗时就是“本机 → 服务器”延迟，分级同工作台（≤150 ms 良好、≤500 ms 一般、更慢为较慢；读取失败为无法连接，浏览器离线为本机离线）。负载 ≥75% 黄、≥90% 红；手机宽度只显示三项里最高的一个。
- 与工作台不同：负载详情加交易服务进程的内存与事件循环延迟，「查看详情」改为打开运行状态页；连线详情加“服务连线”列表（行情服务、控制面、ASTER 用户推送、永续行情、副服务器心跳），有断开时摘要上显示红色提示点，有异常时黄色。后端见 [observability.md](observability.md) 第 3 节。
- 样式：`web/src/topbar-status.css` 复制自工作台 `src/styles.css`（提交 `52337a9`）第 171–195、409、421–425 行，选择器加 `.app-shell > .workspace > .topbar > .topbar-right` 限定，手机断点用外壳的 760px；服务连线列表与提示点写在 `styles.css` 末尾《本服务》。
- 设置页加「登录会话」：显示本浏览器的登录时间与失效时间、会话总数，「退出登录」「注销全部设备」（后者先确认），完成后回到登录页。
- 验证：替身后端上 1280 与 390 宽度截图，展开两个详情，无横向溢出、无 CSP 报错。回滚版本 v0.74.0。

## 轮询开销与监控面板分块（v0.82.2）

不改页面外观与交互，只减少重复工作。没有对照的工作台页面。

- `/api/state?jobs=0`（v0.244.0 起页面不再读取，配对组已下线）：配对组与配对详情每 2 秒读一次执行器视图，页面不显示其中的近期任务与名义上限，带 `jobs=0` 时服务端不再查询这两项。不带参数的应答不变（旧版回退页 `src/page.ts`、只读 MCP 的 `platform_status` 照旧拿完整视图）；只读令牌的路由表不接受查询参数，令牌读取不受影响。
- 展示读取的首个请求带 `x-pa-read-cache: 1`，后续携带已有版本。服务端对同一份已标记的不可变快照复用序列化结果、版本及 gzip 回填函数。回填只绑定原版本，每个请求独立生成响应头。服务端与浏览器端的版本缓存连续命中同一项时省去重复移位，仍通过缓存表查找，删除与清空同时释放最近项引用。版本相同返回 204，增量响应不复用完整正文的压缩数据。用 `node scripts/bench-audit-100x.mjs --read-view-only --batches 30` 分别测量全量回复、同版本轮询（单键和八键交替）及已有 gzip 的命中耗时，包含结果检查，不含 HTTP 传输或压缩过程。
- 快讯（每 2 秒）与异动行情（每 5 秒）的读取加入展示读取的版本协商（`src/read-view.ts` 的 `displayGets`）：列表没变时服务端回 204，页面沿用上一份数据并照常更新“停留在”时刻。服务端仍每次鉴权并生成当前视图，异动“90 秒内有人读才轮询”的判断不受影响。
- 行情监控页的原油、金油比、海力士、合约价差、异动行情面板改为打开对应页签时才加载（`LazyBoundary` + `Suspense`，加载失败显示可重试的提示）。`MonitorPage` 分块由约 368 kB 降到约 112 kB（gzip 111 kB → 37 kB）。合约价差的四个样式文件仍在 `MonitorPage.tsx` 里、排在 `monitor.css` 之前引入：两边有同权重的规则（焦点轮廓等），顺序变了结果会变；构建出的 `MonitorPage` 样式文件与改动前逐字节相同。
- `App` 每 2 秒因 `/api/shell` 重渲染两次。只有不在渲染时取当前时间的组件加了 `memo`：快讯页、日志页、合约价差面板、异动行情面板。其余页面（期权任务耗时、RFQ 剩余秒数、原油、金油、海力士预览与报价时效、运行状态页的“多久前”、资产数据时效）靠这次重渲染更新时间文字，没有自己的定时器，不能直接加 `memo`；要加先给这些文字各自的定时器。
- 飞书出站队列的过期清理（保留 7 天）由每次发送都执行改为启动后第一次发送时执行、之后每小时一次，`once` 去重键因此最多多留 1 小时。
- 评估过、这次不做的：`connector.account()` 的读取合并（R3，读取顺序是有意的，需要在真实账户上核对限频）；合约价差扫描每秒重算（照工作台移植的行为，先在浏览器里量再动）；JSON 应答压缩与 brotli（静态资源已缓存一年，压缩 JSON 会占执行器线程）。
- 验证：`scripts/dev-monitor.ts` 预览，无头浏览器 1280 与 390 宽度依次打开各监控页签、快讯、日志、运行状态与总览，无横向溢出、无 CSP 与控制台报错，各面板分块按页签加载。回滚版本 v0.82.1，无数据或配置迁移。

## 链上折价套利（v0.96.0）

`#/chain-arb` 登记在「链上」，与已配置的合约价差监控共用开关。「KyberSwap 链上买入」展示同一预算的买入量和均价，下方分别给出现货充币卖出与开空永续的测算。工作台 7745181 的 `modules/monitor/app/perpetual-panel.tsx` 展示过充提证据，未包含链上买入。本页沿用平台的表单、结果面板、错误状态和数据读取组件，未复制新的工作台样式。手机上按现货、永续顺序展示。交易口径见 [chain-arb.md](chain-arb.md)，回退到 v0.95.0 无需迁移数据。

自动扫描是 v0.97.0 的默认视图。页面沿用现有表单、状态面板与监控表格样式，每两秒读取进度和收益排名。表内分行显示同币现货及永续路线，手机可在表格内横向滚动。点击「单币复核」会自动带入地址、金额和费率，使用新报价的 Gas 重算。回滚至 v0.96.0 可继续使用单币测算。

v0.98.0 起，此视图显示持久后台任务的配置、各交易所扫描进度和合并排名。启停、买入预算、通知阈值和场所费率由用户保存，切页和关页不改变服务的状态。单币复核沿用该行交易所与生效费率。后台投递口径见 [链上折价套利](chain-arb.md)。

v0.100.0 将「链上折价套利」固定在「链上」工作区。未配置合约价差时，页面指向设置里的「从工作台导入」。运行开关关闭时，页面直接链接至行情监控的「合约价差」页签。自动扫描和单币测算均可选 OKX；选中后显示资产账本的只读连接入口，尚未启用账本时引导到设置。OKX 默认未选中，可单独配置现货和永续费率。回退到 v0.99.0 前，先取消 OKX 的独立费率，再取消勾选 OKX 并保存。

v0.101.1 的单币页并列显示路由预计买入量、同一区块的整笔模拟实收量与普通转账实收量。机会表按整笔预算的预计净收益率排序，同时列出价格冲击和转账扣量。单币页在充值暂停或状态未知时撤下两条路线的收益，榜单与最近采样均过滤缺少模拟证据的旧报价。测算条件与回滚见 [chain-arb.md](chain-arb.md)。

选中 Gate 时，扫描和单币页均提示使用账本只读连接核对网络充值资格和最低充值额，未核实时不列机会。与 OKX 一起勾选时共用一个资产账本入口；尚未启用账本则链接到设置。Gate 的充值地址查询可能生成该币种的充值地址。[Gate 充值地址接口](https://www.gate.com/docs/developers/apiv4/en/wallet/#get-a-currency-deposit-address)

v0.101.2 的单币页和排名使用所选 Gate 或 OKX 账户当前充值地址的链上模拟实收量，显示币数和转账扣量。页面隐藏缺少对应交易所实际地址模拟的收益与历史。币安、Bitget 的已存配置仍可编辑，页面显示这两个场所暂缺充值地址核验。模拟实收与交易所最终入账在界面中分别说明；页面和通知只显示代币合约地址。回退到 v0.101.1 前须关闭后台提醒。

币安恢复现货和永续扫描后，后台设置沿用原先勾选的场所和逐所费率。后台排名及单币复核页使用 Binance 账户充值地址的模拟实收量，实时盘口使用 WebSocket。回滚到 v0.103.0 后币安机会自动停用。

## 合约价差工作台工具

**2026-12-21 筛选和表格金额（R2，回滚 v0.344.2）**　价格和资金费共用原 React 排名。筛选状态按多空方向分别统计匹配、未达条件、待采集和缺失或过期。读取失败提示另按去重的登记对数展示，缩小范围、修改所需字段或取消筛选后只保留当前所需的告警。已匹配方向继续进入优先核对。排序规则、ROC、历史窗口及计价币口径不变。

全量筛选或排序已经读取金额时，表格复用其结果，不再另发当前页金额请求。单独展示金额时，按行情流、指标身份、历史身份和上市时间逐腿撤销旧值、旧失败退避及在途响应。现有浏览器偏好和布局保持不变。批量请求约束见[监控说明](monitor.md#m-5b2资金费历史汇总接口与范围筛选)。

**2026-12-26 切回复用与重开（R2，回滚 v0.387.0）**　行情监控内已启用合约价差时，空闲时提前加载面板代码。只在显示该页时连接行情。每次进入先读当前行情基线，再按服务端流标识、目录指纹和上市时间复用筛选数据，首次绘制匹配列表前恢复有效结果。服务端的[预热](monitor.md#m-5b1市场指标所需资本与-roc列选择与表头排序)独立于浏览器。

切走后取消页面请求与定时器。常规资金费套利排行在本地保留最近一次匹配统计和前 20 个币种或 30 个组合，最多展示 24 小时内的只读快照。快照不含账户、持仓和交易入口，混合 Variational 行情不复用快照。后台恢复[已核对的汇总窗口和历史条件](monitor.md#资金费排行重开与增量读取2026-12-26r2)，按需更新缺项。筛选指标 30 秒，普通历史 5 分钟，完整归档按较早一腿的下一次刷新时间，汇率 60 秒。重开不延长来源时效。切换行情流或会话失效后不复用先前筛选数据。

**2026-12-20 补充（R2，回滚 v0.339.0）**　对照工作台 `7745181` 的 `modules/monitor/app/perpetual-panel.tsx`。沿用现有 React 排名、深色主题、等宽数字和公开盘口校验。新 `PerpetualShortlist.tsx` 与样式在 `web/src/monitor-perpetual/`，每页一个候选区。桌面按列比较，手机把净值与多空方向放在同一行，明细带本地标签。收拢关联交易、筛选、排序与每股口径提示。筛选按有向组合计数，排序只统计已匹配结果中所选列和方向缺的输入。ROC 不再显示其他筛选的待采集数。

- 在全部已匹配方向中，每个币种取费后值最高的一对，再取前三。仅纳入同计价币、未提示下架、双边盘口新鲜且两腿时差不超过 5 秒、费用完整的组合。标记价、断线报错、保留快照、过期或暂停时不展示。待补、缺失和未知值不按零处理。点击候选只在暂停期间把它放到首行，展开原有按金额校验，收起恢复当前页与手动排序。无新路由、持久偏好或交易动作。
- 价格视图按价差收敛至零的净价差排序，未计资金费。资金费视图按单腿名义金额估算 24h，沿用持有期详情的结算时刻和周期，退出价差等于入场价差。两种模式都扣双腿往返 taker 费与滑点预算。资金费候选另需当前 8h 费差为正，且估算净值高于按当前空腿卖一 / 多腿买一计算的退出价差减入场价差。此条件仅用于入选，不重复扣减成本。未检验指定金额深度。
- 资金费前三项共享既有历史缓存，按需读取 24h 已结算费差，与当前费用和滑点预算比较。历史不参与前瞻排序，缺口、过期或读取失败明确标注。采集与展示节奏见[资金费历史与范围筛选](monitor.md#m-5b2资金费历史汇总接口与范围筛选)。

「行情监控 → 合约价差」沿用工作台 `7745181` 的 `modules/monitor/app/perpetual-panel.tsx`、买卖方向、分组与筛选口径。展示按币种分组的价格和资金费机会、费差 24h、回本时间与本金收益估算，支持星标组合、屏蔽组合、查看关联持仓、报价健康和提醒，并提供跳转原生跨所套利的入口。使用同源的平台接口和现有账户会话。样式来自同版本的 perpetual、scanner、health、alerts 和 related-strip 规则。回退版本为 v0.102.0。

Bitget 在「资产 → 交易所连接」提供充值核验入口，可选择经典或统一账户。连接卡片显示核验状态。扫描页在「扫描交易所」中勾选 Bitget 后，可单独设置两条路线的费率；现货和永续与其他交易所一同按整笔预算的预计净收益率排序。「单币复核」沿用对应交易所、链、完整合约、预算和费率。回滚与测算口径见[链上折价套利](chain-arb.md)。

### 排名表列宽收紧（回滚版本 v0.126.1，R1）

默认 16 列的排名表原先要约 1947px，内容区又限宽 1600px（表格容器约 1518px），1920 及更宽的屏幕也要左右滑动。只改样式（`perpetual.css` 末尾的补充段），与工作台不同之处：

- 单元格左右内边距 11px 改 5px；币种列最小宽度 150px 改 118px（手机宽度仍是 155px）、类型列 46px 改 32px；组合列去掉 215px 最小宽度，合约代码最多 72px 后省略（悬停看全称）；排序箭头与资金费倒计时的留白缩小。
- 表头说明与 ROC 的次要文字在列宽不够时按词折成两行（`word-break: keep-all` 加最小宽度），不在中文词内断开。
- 合约价差面板在场时内容区不限宽（`.app-content-inner:has(.perp-scanner)`），宽屏把多出的宽度给表格；其他行情页签仍限宽 1600px，超过 1920 的屏幕上切到合约价差时页签行会左移。
- 末列表头的读屏文字是贴在右缘外的 1px 绝对定位块，系统缩放 125% 时表格放得下也会多出横向滚动条，改为贴左缘。

**验证**：`scripts/dev-monitor.ts` 替身行情，内置浏览器（设备像素比 1.25）。默认 16 列：1920 宽度表格 1614px 等于容器宽度、没有横向滚动条（改前 1947px）；1440 与 1280 宽度容器 1134px / 974px，表格最小约 1531px，仍在自己的框内横向滚动；390 宽度同样在框内滚动，页面无横向溢出。行高由约 72px 降到 64px，无 CSP 报错。未与运行中的工作台并排截图。

### 交易入口列对齐（R1）

交易入口单元格沿用了数值列的右对齐，按钮按内容定宽时会在行与行之间左右错位；宽屏上表格的富余宽度还会摊进这一列，错位更明显。只改样式（`perpetual.css` 末尾的补充段）：交易入口放进 104px 固定轨道并靠左排，富余宽度留给数据列。禁用原因的文案与读屏关联不变，展开详情里的入口不受影响。

**验证**：`scripts/dev-monitor.ts` 替身行情，内置浏览器。资金费套利视图 1280 与 1920 宽度下各行两个按钮的左缘一致（改前带与不带原因的行相差 51px），列宽 225px；18 列时表格由 1686px 降到 1631px。390 宽度表格仍在自己的框内横向滚动，页面无横向溢出；控制台只有未配置模块的入口探测 404。未与运行中的工作台并排截图。

## 资金费组合页（v0.105.0）

已有持仓缺少风险数据时，页面暂停显示本轮建议，仍可查看历史规划与当前持仓。参数或账本损坏时，页面标明哪份记录需要恢复。「设置」里确认保存整份恢复参数，「模拟盘」里确认重置原始账本。两处确认可独立操作。（v0.116.1）

**对照的工作台页面**：工作台没有这个页面，骨架与样式沿用本仓库的 Var/Lighter 价差页（`varlighter.css`，`parts.tsx` 的 `Badge`、`Metric`、`useWrite`），`fundingbook.css` 只放本页特有的少量排版；回退版本 v0.104.0。代码在 `web/src/fundingbook/`，内容与接口见 [fundingbook.md](fundingbook.md)。

- 左侧栏入口在「策略与风险」组、配对组之后，总是显示。四个页签都在地址里：`#/fundingbook`（总览）、`#/fundingbook/plan`（路径规划）、`#/fundingbook/paper`（模拟盘）、`#/fundingbook/settings`；不认识的子地址不落在本页。
- 总览：模拟盘权益、预期年化（调整均值与短窗口两个口径）、持仓名义、所需资金、累计资金费、上一轮与下一轮时间；账户表（目标权益、1 日波动金额、维持保证金、安全距离、目标仓位与各腿收付的年化）；各标的的作用（自身资金费收入、往返成本、边际贡献、去掉它之后各账户波动金额与安全距离的变化，对冲仓有标记）；各腿资金费与采集状态；波动率与相关性矩阵。未启用、合约价差监控没在运行、规划失败各有一条提示。
- 路径规划：这一轮的步骤按执行顺序列出（减仓、划转、加仓），可在规划记录里点选历史轮次；「立即规划」排入下一遍采集之后。页面写明只是规划、不向任何交易所发单。
- 模拟盘：权益、累计盈亏、资金费、手续费与滑点；各账户的现金与持仓。「重置模拟盘」先弹确认，写明会清掉的内容。
- 设置：整份参数一起保存，`fundingbook-form.ts` 只查数字格式（不是数字时不发请求、在表单下方给出原因），范围、整数、数量上限与启用前提由服务端 `parseSettings` 校验，拒绝的原因显示在页面顶部；保存成功后表单直接换成刚保存的值；账户行可增删，场所切换时带出该场所的默认费率、保证金率与杠杆。
- 读取用共享读取层（`useLiveResource`），间隔 5 秒；窄屏（390 px）时表格在面板内横向滚动。
- 总览底部「真实持仓对照」（#105，R2，回滚版本 v0.202.0）：读 `/api/fundingbook/holdings`，每 15 秒一次；真实账户只读快照、规划目标（模拟）、模拟盘（模拟）分列并各标来源，读取不完整或对不上时数量显示「未知」，权益与保证金未接入也显示「未知」。只沿用 `vl-*` 部件，`fundingbook.css` 加了 `.fb-sources`、`.fb-cell` 两条。见 [fundingbook.md](fundingbook.md) 第 12 节。本地预览：`pnpm build:web` 后 `node scripts/dev-fundingbook.ts`（替身行情，不联网），加 `--fresh` 从未启用开始。
- v0.105.0 的验证：内置浏览器窗格在本机不可用，改用无界面 Chrome 在 1280 与 390 宽度走了一遍四个页签、保存参数（安全距离填 0 被服务端拒绝并在页面顶部给出原因，改 6 后保存成功）、立即规划（第 2 轮 0 个步骤）、重置模拟盘、`--fresh` 的未启用状态；工作台没有对应页面，未做并排对比；无横向溢出，控制台没有报错。

## 图表、轮询与参数草稿（回退版本 v0.106.0）

DEX 价差详情在采集缺口处断开价差、基线和入场带。图形限制在坐标轴内，超出纵轴的开平仓标记在边界以虚线圈提示。累计净盈亏按平仓时刻阶梯变化。原油总盈亏使用共用 SVG 图表，鼠标、键盘和滑块定位到有读数的采样，离开后恢复最新读数。行情监控的成交、关联持仓与历史行情统一显示 UTC；分批成交仍按北京时间的业务日汇总。

全局风控保留正在编辑的字段。设置版本变化时页面说明哪些值来自草稿，其余字段取最新值。使用者可继续保存，也可放弃草稿。例行轮询期间继续展示最近的成功结果，失去连接、读取失败和重新进入页面时仍按原有规则显示状态。合约价差的秒数在报价行内更新，扫描排名随新快照或五秒时钟更新。

工作台对照为 `7745181` 的 `TradingPnlChart.tsx`、`modules/monitor/app/svg-plot.tsx`、`spread-chart.tsx` 与 `perpetual-panel.tsx`。Chrome 在 1280 和 390 像素宽度下检查了模拟盘、风控、原油监控、原油盈亏、合约价差和持仓页。原油盈亏断点与持仓的慢响应使用浏览器替身数据。回退页面不需要转换配置或数据。

## 全站视觉统一与交互升级

在严格保留主页面 CSP（`style-src 'self'; script-src 'self'`）与既有业务文案、请求编号规则的前提下，收敛全站跨模块视觉与交互差异（允许模块样式统一遵循本仓库共享设计令牌，不再要求与旧工作台逐像素一致）：

- **统一根令牌与深色质感**（`web/src/tokens.css`）：抽出全局表面层级（`--surface-0` 至 `--surface-6` 拉开暗色背景、侧栏、卡片与悬停对比度）、面板顶部高光（`--panel-highlight`）、补全 `--font-mono` 中文字体回退，并加入全局深色细滚动条。修复 `button:disabled` 默认禁用光标为 `not-allowed`（仅 `[aria-busy="true"]` / `[data-busy]` 显示 `wait`），统一表头粘性定位、行悬停反馈与图表面板渐变填充。
- **消除双页头与桌面端可折叠侧栏**（`web/src/App.tsx`、`shell.css`、`topbar-status.css`、`updates.css`）：移除原本占据首屏的全局 `<h1>交易服务</h1>` 区块，将连接状态、写者代次、同步时刻和快捷刷新按钮整合进顶栏 `topbar-right` 胶囊；异常与陈旧提示改为顶部按需显示 `Callout`。为各子页补齐紧凑单行 `<h1>` 与统一版心留白（`--content-max-width: 1600px`），去除非 ASTER 页面外层的 `.aster-desk` 包裹依赖。新增桌面端侧栏一键收起/展开（56px 图标栏与 212px 完整栏，状态记入浏览器本地存储）。
- **暗色登录页**（`src/http.ts`）：`loginForm` 与 `LOGIN_REQUIRED` 改用与主站一致的深色居中卡片、四格品牌标记与主色按钮，保留原有表单字段、提交路径与安全响应头。
- **暗色模态确认框与加载骨架屏**（`web/src/AppDialog.tsx`、`app-dialog-queue.ts`、`StateViews.tsx`）：将全站原生 `alert()` / `confirm()` 替换为基于 `<dialog>` 的暗色排队对话框与生命周期防重入守卫 `useDialogGuard()`；加载态 `StatePanel` / `LoadingFallback` 增加纯 CSS 骨架占位条。
- **回滚**：回退到 `v0.106.2`（本批不改接口、数据库或配置格式）。

## 资产页：DEX 价差展示（v0.110.0，回滚版本 v0.109.0）

- **对照的工作台页面**：工作台无此聚合展示，沿用现有资产总览表格、明细展开行、资产走势与每日波动视图。`web/src/asset-connection-form.ts` 显式将 `dex-spread` 排除出 `CONNECTION_NAMES`，使「交易所连接」卡片与待连接数量保持只包含直连交易所。
- **格式与样式**：`web/src/asset-format.ts` 为 `dex-spread` 提供数量栏「账户总值」、钱包展示名、明细副标题及去重与计价说明 `DETAIL_NOTES['dex-spread']`；`web/src/asset.css` 新增 `.asset-desk .exchange-mark.dex-spread` 蓝色标识（`#14262b` 背景与 `#38bdf8` 前景字母 `D`）。单元测试见 `test/asset-format.test.ts` 与 `web/test/asset-connection-form.test.mjs`。
- **浏览器验收**：`pnpm build:web` 后启动 `node scripts/asset-demo.ts --data-dir <临时空目录> --port <端口> --with-dex-spread`，内置浏览器在 `v0.107.0+` 新版暗色壳层下于 1280×800 与 390×844 宽度核查登录与 `#/asset`：点击「刷新资产」后表格新增「DEX 价差」行（`6,700.00`，`只读同步 · 3 个账号`），表内总额（`$30,500.01`）与交易所资产（`$26,500.00`）均相应增加 `6,700.00`，展开明细显示 4 项账号资产与自动去重说明，「每日波动与来源」计入 `DEX 价差 · 资产 +6,700.00`，「交易所连接」仍为 9 项且不含 `DEX 价差`；全页可见文本未出现 `0x` 或 `101` / `202`（剔除年份）等明文标识。390 与 1280 宽度下 `html` / `body` / `main` 均未超出视口（表格在 `[data-slot="table-container"]` 容器内横向滚动），无控制台报错、未捕获异常与 CSP 报错（仅见 demo 未挂载宿主路由 `/api/host`、`/api/update`、`/api/read-token` 的预期 404）。

## DEX 价差：Binance 领先测速（v0.115.0，回滚版本 v0.114.0）

- **入口与参照**：`web/src/route-parse.ts` 扩展 `#/varlighter/lead`，`VARLIGHTER_TABS` 新增「领先测速」（`web/src/varlighter/varlighter-form.ts`）。页面工作台无同功能参照，按本仓《DEX 价差页》的卡片、指标网格（`vl-metrics`）、`SvgPlot`（200px 高，`.vl-chart.small`）及 `StateViews.tsx` / `useDialogGuard()` / `useWrite()` 风格实现（`VarLighterLead.tsx` 与 `varlighter-lead-form.ts`、`varlighter.css` 的 `.vl-lead-*` 纯设计令牌样式，无内联 `style=` / `<style>` / `<script>`）。不依赖 DOM 的校验、延迟格式化、颜色分级及图数据转换单测见 `web/test/varlighter-form.test.mjs`。
- **浏览器验收**：在本地替身后端 `node scripts/dev-varlighter.ts --port 4745`（仅 `127.0.0.1`，模拟 Binance 周期脉冲与三场所滞后 140/220/420 ms）下由浏览器子代理核查 `1280×900` 与 `390×844` 宽度：候选填充（`NVDAUSDT`）、4 条实时流连线、指标卡与场所汇总延迟梯次（Entropy P50 `+106 ms` < 主网 `+214 ms` < RH `+428 ms`，互相关峰值 `+100 / +200 / +400 ms`）、两张 SVG 曲线、停表入史及「清空历史」模态对话框取消与确定交互均正常；两宽度均 `0` console error / pageerror / CSP 报错，无整页横向溢出（统计与事件表在各自外层容器中横向滚动；仅见 demo 未挂宿主路由 `/api/host`、`/api/update`、`/api/read-token` 的预期 404）。（注：浏览器验收后依据二轮审查小幅调整 `initialized` 冷启动锁、目录报错红条、0ms 竖线裁剪守卫与 `height={200}` 对齐，并重过 `pnpm check`、`pnpm build:web` 与表单单测。）

### DEX 价差：多源常驻与离线分析升级（v0.117.0，回滚版本 v0.116.1）

- **常驻面板与候选配对**：`VarLighterLead.tsx` 与 `varlighter-lead-form.ts` 扩展为最多 `3` 个常驻标的卡片（显示 `N / 3`、各参考源与 DEX 实时流连接态/tick 速率/盘口价差、近 30m 滑窗摘要，及暂停/恢复/移除与 `lead.sqlite` 7 天容量/写库状态提示）；候选芯片支持一次自动填充最多 `7` 个参考领先源与 `3` 个 DEX 目标代码。
- **离线分析区与接口口径**：与 `2s` 实时轮询解耦，选择标的、时间窗（`近 1/6/24 小时`、`近 3/7 天`）或主基准源切换 pill 时向 `POST /api/varlighter/lead/analyze` 派发只读 Worker（该接口已同步加入 `web/src/api.ts` `query` 白名单，避免超时被误报未知写入）。结果区渲染**多参考源对比排行榜**（含对 DEX 综合 P50 及 `相对 BN 合约` 领先毫秒差）、**主参考源三 DEX 分位详情表**、三张 `200 px` 高 `SvgPlot`（分时段中位延迟趋势、`500 ms` 收益率互相关及近 6 小时截断提示、多源相对涨跌幅基点走势）与最近 100 条跃动事件表；清空历史弹框支持按所选标的或全库清除。纯计算与格式化单测见 `web/test/varlighter-form.test.mjs` 与 `web/test/api.test.mjs`。
- **浏览器验收与审查后微调**：`pnpm build:web` 后在 `node scripts/dev-varlighter.ts --port 4746`（预写 `NVDA` 12 小时样本与 7 源替身行情流）下，由浏览器子代理于 `1280×900` 与 `390×844` 双视口实测：首屏正常显示 `NVDA (1/3)`、6 路实时流在线、`Binance 股票`（`相对 BN 合约 +100 ms, r=0.99`）领先于 `HL xyz` 与 `Binance 合约`、三张 `SvgPlot` 与事件明细表均正常渲染；切换 `近 24 小时` 显示 6 小时互相关截断提示，切换主基准源、快速加 `BTC`（`1/3 -> 2/3`）、暂停/恢复/移除（回到 `1/3`）及清空确认弹窗取消交互全部通过；两视口 `0` console error / pageerror / CSP 报错，`/lead*` 接口 `0` 失败，页面无整页横向溢出（`scrollWidth <= clientWidth`，宽表在各自外层滚动容器中横向滚动）。审查后补充了冷启动 `addWatcher` 在途期间 `useEffect` 防并发 429 守卫与移除无历史标的时 `selectedSymbol` 自动回落，并重跑 `pnpm check`、`pnpm build:web` 与 `web/test/varlighter-form.test.mjs`、`web/test/api.test.mjs` 验证通过。

## 资产页：修为境界（v0.120.0，回滚版本 v0.119.0）

- 资产总览汇总格下方一条横栏：境界名（所属「第一步 / 第二步 / 第三步」）、依据金额（表内总额折人民币）、到下一境的 `<progress>` 进度条与差额。口径与境界表见 [asset.md](asset.md)《修为境界》。
- 工作台没有对应页面，沿用本页 `.panel` 卡片与设计令牌，样式在 `asset.css` 末尾《修为境界》一节；进度条用原生 `<progress>`，不写 `style=`。
- 计算与文案在 `web/src/asset-cultivation.ts`，由 `test/asset-cultivation.test.ts` 覆盖。

## DEX 价差：下单测速（v0.122.0，回滚版本 v0.121.0）

- **入口与参照**：`web/src/route-parse.ts` 扩展 `#/varlighter/order-bench`，`VARLIGHTER_TABS` 在「领先测速」后新增「下单测速」（`web/src/varlighter/varlighter-form.ts`）。工作台无同功能页面，沿用本仓库《DEX 价差页》的 `panel` / `callout` / `vl-metrics` / `vl-table` / `useLiveResource`（运行中 1s、空闲 5s 轮询）/ `useDialogGuard()` / `useWrite()` 模式实现（`VarLighterOrderBench.tsx`、`varlighter-order-bench-form.ts` 与 `varlighter.css` 末尾纯令牌规则，无内联样式与脚本）。
- **结构与安全边界**：顶部安全说明与三场所就绪徽章（凭据、签名器、Entropy 账户模式、可用市场数）→ 测速表单（场所、标的、探针数 1–10、间隔 ms、偏离买一 bps、备注）与单笔预演（买一价、限价、数量、估算名义额与 `$30` 超限提醒）、二次确认弹窗启动与按 `runId` 绑定的立即停止 → 选中运行的延迟指标卡（REST 基线、HTTP P50/P90、确认 P50/P90、冷首单/热中位、账户模式、分类计数）、异常醒目提示条与逐笔明细表 → 最近 30 次历史测速对比表与清空历史确认弹窗。回滚版本 `v0.121.0`。
- **浏览器验收**：已在对应页面代码上通过 `node scripts/dev-varlighter.ts --port 4761` 在 `1280×900` 与 `390×844` 复验 `#/varlighter/order-bench` 与 `#/varlighter/accounts`（0 控制台/CSP/`/api/varlighter/*` 错误，根容器宽度 `1269.6px / 380px` 无横向溢出，详情标题徽章与 390px KPI 模式短标签折行正常，历史行点击切换、确认启动 3 笔探针完成与精度展示正常）；全过程审查记录见 [2026-11-29-dexspread-mcp-lead-and-order-bench.md](reviews/2026-11-29-dexspread-mcp-lead-and-order-bench.md)。

## ASTER 配对：双边挂单平仓（错价 GTX，v0.131.0，回滚版本 v0.130.0）

> ASTER 配对（含双边拆单）已在 v0.244.0 下线，本节是当时的记录；现状见文末《ASTER 配对下线（v0.244.0）》。

- **位置与参照**：挂在配对组（`#/`、`#/pair/<配对>`）左侧「两侧多空核对」面板下方（`web/src/PairUnwindPanel.tsx`、`web/src/unwind-form.ts`）。工作台无对应功能，复用本仓库 `aster.css` 的 `.panel` / `.section-head` / `.pair-settings-form` / `.settings-form-grid` / `.pair-adl-summary` / `.table-scroll`、`useLiveResource`（运行中 2s、空闲 5s 轮询）、`useDialogGuard()` 与 `RequestIds`，另在 `web/src/styles.css` 末尾追加 `.pair-unwind-panel` 纯设计令牌样式，无内联样式与脚本。`/api/aster/unwind/preview` 已加入 `web/src/api.ts` 只读查询白名单。
- **表单与展示**：空闲态选择两侧持有相反方向的候选合约，配置模式（双边全平含初始差额 / 对称减仓）、目标量、单笔挂单量、最大净敞口、内缩与追平跳动点、最小防自成交间距和轮询间隔，点击「预览并启动拆单」先获取实时盘口并在模态确认框核对首批拟挂价后提交；运行/暂停态展示去己方外部 BBO 点差、当前净偏差、双腿已平（含动态 A/B 侧标识）/均价、已匹配平仓价差与在途/历史委托表，所有操作（暂停撤单、继续、结束任务）绑定具体任务编号。表单校验与格式化单测见 `web/test/unwind-form.test.mjs`。
- **浏览器验收**：在本地 `127.0.0.1:4739` 替身 ASTER（同时含正向 `XAGUSD1` `A 多 13147 / B 空 13463.57` 与反向 `XAUUSD1` `B 多 12 / A 空 12.5`）上由浏览器子代理于 `1280×800` 与 `390×844` 双视口实测：两视口页面宽度分别为 `1269.6px`、`380px`，均无整页横向溢出；`XAGUSD1` 预览确认弹窗、启动双边 GTX 挂单（`A 平多卖出 44.1 × 283.43`、`B 平空买入 44.05 × 300`，严格保持 `卖 > 买`）、暂停撤单、恢复运行、结束归档至「历史拆单记录」全部通过；`390×844` 下展开历史表可在 `.table-scroll` 内横向滚动（表宽 `553.26px` / 容器 `354.4px`），切换反向 `XAUUSD1` 预览确认弹窗正确标出 `B 多侧 / A 空侧`；全程 `0` console error / pageerror / CSP 报错，`/api/aster/unwind/*` 接口全 `200`。

### ASTER 配对：挂单方式（GTX / HIDDEN）与 WS 盘口来源展示（v0.132.0，回滚版本 v0.131.0）

- **表单与状态更新**：`PairUnwindPanel.tsx` 与 `unwind-form.ts` 新增「挂单方式」下拉选择（默认 `GTX` 仅挂单，可切换 `HIDDEN` 隐藏单）；选 `HIDDEN` 时表单提示语与模态确认框均明确提示「盘口不可见、不做己方深度扣除、与 GTX 互斥且无 Post-Only 保护，在途跳穿可能直接吃单成交」；运行中卡片展示当前任务挂单方式（`GTX` / `HIDDEN`）、外部盘口标题按可见性区分「去己方」与「隐藏单不扣己方」、并显示当前盘口来源（`WS 实时` / `REST 兜底`）；历史表模式列补充 `GTX` / `HIDDEN` 标记。
- **浏览器验收**：在本地 `127.0.0.1:62292` 替身服务（含 `xagusd1@depth10@500ms` 模拟实时推流与 `exchangeInfo.timeInForce = ['GTC', 'IOC', 'GTX', 'HIDDEN']`）完成 `1280×800` 与 `390×844` 双视口验收：切换 `HIDDEN` 提示实时更新、预览确认弹窗含风险提示、启动后卡片显示 `XAGUSD1 · HIDDEN · 挂单平仓中`、`外部盘口（隐藏单不扣己方）` 与 `WS 实时`、暂停并结束后历史记录显示 `全平 · HIDDEN`；`390×844` 下 `html/body` 宽度 `380px`（`0` 横向溢出），历史表 `606.05px` 在 `354.4px` `.table-scroll` 内正常滚动；全程 `0` console error / pageerror / CSP 报错，相关业务接口全 `200`（仅替身未挂载宿主辅助路由 `/api/host`、`/api/update`、`/api/read-token` 与 `/balances` 返回 404）。（另：验收后依 P3 审查意见把 `UNWIND_ORDER_STATE_LABELS.expired` 调整为 `'未入簿/已过期'`，并重过 `pnpm build:web`、`pnpm check` 与 `web/test/unwind-form.test.mjs`。）

### ASTER 配对：100ms 盘口联动、标记价防毒流与快速追平展示（v0.135.0，回滚版本 v0.134.1）

- **表单与状态更新**：`PairUnwindPanel.tsx` 与 `unwind-form.ts` 新增「标记价防毒流（`markGuard`）」下拉选择（默认开启，可切关闭），同步更新副标题及「落后侧追平档数」提示文案；预览确认弹框列明 `标记价防毒流` 开关及当前 `标记价`；运行中摘要卡在外部盘口副文案显示实时 `标记价`，并在净偏差副文案显示 `标记价保护` 标记。表单单测同步更新于 `web/test/unwind-form.test.mjs`。
- **浏览器验收**：在本地 `127.0.0.1:4792` 替身 ASTER（模拟 `xagusd1@depth10@100ms` + `xagusd1@markPrice@1s` 合并流，`XAGUSD1` `A 多 1314.7 / B 空 1346.35`，盘口 `44.02 / 44.10`、标记价 `44.05`）上由浏览器子代理于 `1280×800` 与 `390×844` 双视口实测：表单开关切换、确认弹框显示 `标记价防毒流：开启（按标记价防毒流）` 与 `标记价 44.05`、启动挂单（`44.1` 卖 / `44.04` 买）、运行卡展示 `标记价 44.05 · WS 实时` 与 `标记价保护`、暂停撤单与结束归档全流程通过；两视口均 `0` console / pageerror / CSP 报错，`390×844` 下 `html/body/main` 宽度 `380px` 无整页横向溢出，委托表（`406.2px`）在 `354.4px` `.table-scroll` 内横向滚动，表单 10 项控件纵向排列无溢出，`/api/aster/unwind/*` 全返回 `HTTP 200`（仅替身未挂载宿主辅助路由 `/api/update`、`/api/host`、`/api/read-token` 与 `/balances` 返回 404）。

### ASTER 配对：拆单表单参数记忆与恢复默认（v0.135.1，回滚版本 v0.135.0）

- **表单记忆与隔离**：`unwind-form.ts` 与 `PairUnwindPanel.tsx` 在浏览器 `localStorage`（键 `trading-platform.aster-unwind.prefs.v1`）按「配对 + 合约」粒度保存上次有效拆单参数与默认选中合约（并监听 `storage` 事件、写入前按配对分片合并，支持只读/禁用存储降级）；若同合约存在更新的服务端历史任务则优先自动回填最近任务配置，历史/本地 `symmetric` 目标量超过当前较窄持仓时自动留空退回「取较小持仓」，切换合约或候选消失时严格隔离、不跨合约串参；活动/历史任务代次推进时自动失效内存草稿；并在提交按钮旁增加「恢复默认」次级按钮（无历史任务时清除该合约缓存以随仓位自适应，有历史任务时按当前任务代次锚定默认参数）。
- **浏览器验收**：在 `1280×800` 与 `390×844` 替身后端复验历史任务回填、编辑后刷新持久化、切合约 `XAUUSD1 ↔ XAGUSD1` 防串参、预览启动与结束任务后保留参数、「恢复默认」与刷新不回退、手机端底部双按钮并排无横向溢出及 `0` 控制台/CSP 报错，审查记录见 [2026-12-01-aster-unwind-remember-params.md](reviews/2026-12-01-aster-unwind-remember-params.md)。

## DEX 价差：XYZ 接入与自适应套利（v0.141.0，回滚版本 v0.140.0）

- **自适应套利子页（`#/varlighter/arb`）**：新增 `VarLighterArb.tsx`、`varlighter-arb-form.ts` 与响应式样式（零内联 `style`，全走 `tokens.css` 与 `varlighter.css`）。提供 14 项数值参数、`openMode`（`parallel_ioc` / `sequential`）与 `requireGrowthMode` 表单及 `ARB_MAX_PAIRS = 50` 校验；保存通过 `followServerArbForm` 与 POST 返回值即时同步 `base`/`text`，同时按 L089 保留保存到手前的新编辑；候选表支持「全部 / 已入选 / 含 XYZ」筛选、关键词搜索及成本底线/倾斜/阻塞明细展示；因果步进回测请求显式设置 `timeoutMs: 125_000` 并纳入 `web/src/api.ts` 只读白名单，避免误触发写超时与缓存驱逐。
- **既有子页与降级兼容**：`VarLighterReady.tsx` 与 `varlighter-form.ts` 在旧后端（`v0.140.0`）缺失 `xyzFeeBps` 时自动隐藏且不在保存载荷中提交该字段；`VarLighterAccounts.tsx` 支持 `XYZ` 筛选、显示 `unifiedAccount` 共享保证金/权益去重提示及「`XYZ 累计交易净盈亏（含资金费与手续费）」曲线；`VarLighterLive.tsx` 与 `VarLighterPage.tsx` 补充 `Entropy / XYZ` 共用凭据提示、`并发 IOC`、`自适应` 与多切片 `×N` 徽标。
- **浏览器验收**：变基整合到 `v0.140.0` 后于本地 `127.0.0.1:4733`（`node scripts/dev-varlighter.ts --port 4733`）完成 `1280×800` 与 `390×844` 复验：`#/varlighter` 下「逐笔录制 已启用」（`RecordingPanel`）、「自适应套利」页签与 `21 / 21` 行「价差总览」共存正常；`#/varlighter/arb` 筛选（`全部（5）`/`已入选（1）`/`含 XYZ` 3 行）与配置保存（`POST /api/varlighter/arb/config` `200`，`310 ms`/`399 ms` 内同步回「参数已同步」）及还原正常；`xyz:NVDA|entropy:NVDA` 168 小时回测返回 `200`（`4,059 ms`，`144` 笔、胜率 `100%`、净盈亏 `+$108.43`、`EquityChart` SVG 正常）；`390×844` 下两页 `html/body/main` 实测宽 `380px`（`0` 横向溢出）；全程 0 console/pageerror/CSP 错误（独立预览未挂载 `/api/update`、`/api/host`、`/api/read-token` 返回 404）；`#/varlighter/accounts` 与 `#/varlighter/ready` 前期亦已验证 `XYZ 累计交易净盈亏` 与 `XYZ 手续费` 展示。

## DEX 价差：实盘准备与自适应套利去冗余收口（v0.142.0，回滚版本 v0.141.0）

- **实盘准备与基线收口（`VarLighterReady.tsx` / `VarLighterLive.tsx` / `varlighter-form.ts`）**：`GlobalPanel` 收口为「基线与成本参数」，移除与实盘重复的 3 项全局风险限额和常规暂停按钮（仅 `global.paused === true` 时展示紧急恢复提示，保存保留隐藏值兼容 `v0.141.0` 回滚）；非阻塞的「上线前核对清单」折叠至页底 `<details>`；`VarLighterLive.tsx` 保留 4 项限额及「资金与杠杆（`maxLeverage` / `autoSizeByBalance`）」主区可见，其余 18 项高级执行与刹车参数默认折叠并在存在校验错误时自动展开，同时标明 `firstLeg` 与 `openLegASlippageBps` 仅顺序模式生效。
- **自适应套利联动与界面降噪（`VarLighterArb.tsx` / `varlighter-arb-form.ts`）**：顶部 4 项指标卡片标明纯自适应口径，显式披露 `clipUsd > livePerTradeUsd`、`maxClipsPerPair > liveMaxOpen` 与 `maxIocSlippageBps > liveSlippageBps` 三类实盘限额冲突并附加字段行内提示；表单默认保留核心参数，将 7 项长周期微调参数折叠至 `<details>`（校验出错自动展开）；`openMode === 'sequential'` 时隐藏 IOC 滑点输入项并在候选表展示「顺序（实盘配置）」；保存区默认勾选「保存时同步到实盘白名单」（`data.liveMaxOpen !== undefined` 门控兼容旧后端），实盘总开关已开且新增配对时经 `useDialogGuard()` 弹窗确认。总览、详情页及实盘候选表统一呈现 `自适应` 徽标与详情提示条。
- **浏览器验收**：在本地 `127.0.0.1:4735`（`node scripts/dev-varlighter.ts --port 4735`）完成 `1280×800` 与 `390×844` 双视口验收：`#/varlighter/arb` 展示 4 项纯自适应指标、实盘限额冲突 Callout 与行内截断提示（`500 > 100`、`3 > 1`、`35 > 30`）、7 项高级边界默认折叠/可展开，切换 `sequential` 时 FORM 隐藏两项 IOC 滑点输入，保存 `sequential` 后候选表 5 行均展示「顺序（实盘配置）」、切回 `parallel_ioc` 保存（`HTTP 200`，`455 ms`）恢复数值，勾选「保存时同步到实盘白名单」保存（`HTTP 200`，`491 ms`）同步成功；`#/varlighter/ready` 的「基线与成本参数」移除旧 3 项限额与常规暂停按钮，「高级执行与开仓刹车（18 项）」与页底「上线前核对清单」均默认折叠/可展开，同步后的 `xyz:NVDA|entropy:NVDA` 展示「自适应」徽标；`#/varlighter` 与详情页 `#/varlighter/detail/xyz:NVDA|entropy:NVDA` 均正常显示「自适应」徽标与接管提示。`390×844` 下两页 `html/body/main` 实测宽 `380px`（横向位移 `deltaX = 0`，`0` 整页溢出，宽表在 `.vl-table` 内滚动）；全程 `0` console error / pageerror / CSP 报错，业务 `/api/varlighter/*` 全 `200`（预览未挂载 `/api/host` `/api/update` `/api/read-token` 返回 `404`）。

## DEX 价差：自适应套利每配对参数演化示波器（v0.143.0，回滚版本 v0.142.0）

- **结构与交互（`ArbAdaptivePanel.tsx` / `VarLighterArb.tsx` / `varlighter-arb-viz.ts` / `svg-plot.tsx`）**：
  - 在 `#/varlighter/arb` 顶部指标下方集成「自适应参数量化示波器」，支持通过顶部星轨标签页或配对表每行「演化」按钮一键切换配对及 `6 小时 / 24 小时 / 72 小时 / 7 天` 窗口；候选表「自适应入场 · 出场」列内嵌实时双线火花线与成本底线比例条（`<ArbMiniSpark>`）。
  - 顶部配备 4 联 220° 发光弧形 HUD 仪表（卖 A 入场、买 A 入场、过冲出场与止损、动态切片与保护滑点），中间配纯 SVG 合成公式能量拆解条、双向资金费倾斜条与多行合成说明列表（`.vl-arb-reasons`）；下方采用扩展自 `SvgPlot`（新增图层发光 `filter` 与裁剪区 `underlay`）且共享 `HoverStore` 的 3 轨 4 图示波器（轨 1 阈值通道/成本底线/过冲出场/偏离脉冲/时段与受阻底纹，轨 2 统计与惩罚/资金费倾斜，轨 3A 滑点与 1k 盘口冲击，轨 3B 动态切片与最小下单底线），鼠标悬停十字准星时 HUD 严格切换为对应单历史点快照，并同步在 `.vl-arb-reasons` 还原该时刻的合成说明（桌面端固定最小高度避免实时与悬停行数增减导致下方图表上下跳动），绝不将历史参数与实时时间或跨点拆解拼接。
  - 页底「因果步进自适应回测」运行完成后，通过共用子组件 `ArbBacktestTraceChart` 同步渲染回测期 3 轨参数演化轨迹。全模块零内联 `style=`，颜色与微光效果 100% 使用 `web/src/tokens.css` 变量与 SVG `<filter>`/`<pattern>`，移动端 `<=650px` 仪表自适应 2×2 布局且 `390×844` 下零横向溢出。
- **预览增强（`scripts/dev-varlighter.ts`）**：注入波动盘口 1k 冲击波、正负反转资金费及自适应单腿/止损/回归已平仓遥测样本，使预览界面完整呈现非对称倾斜、冲击缩量与受阻状态。
- **浏览器验收**：在本地 `127.0.0.1:4752` 与修订后 `127.0.0.1:4753`（`node scripts/dev-varlighter.ts`）完成 `1280×900` 与 `390×844` 双视口验收：`#/varlighter/arb` 初始加载即展示「自适应参数量化示波器」（5 个配对星轨标签、4 联 220° 弧形 HUD 仪表、3 条公式/倾斜能量条、3 轨 4 图 `SvgPlot` 示波器）；闲置等待 3 秒无重复请求（`GET /api/varlighter/arb/history` 仅发 1 次 `200 OK`）；切换 `6 小时 / 24 小时 / 72 小时 / 7 天`（最多 245 点、样本 5,775 条）及切换 `xyz:NVDA|entropy:NVDA` / `xyz:AAPL|entropy:AAPL` / 受阻 `xyz:GOLD|entropy:GOLD`（全仪表显示 `—`、告警条明示 10× 费率拦截）均正常刷新；悬停 `轨 1` 时 3 轨十字准星联动、顶部切换「历史回放」单点快照并在移开后恢复「实时快照」；候选表内嵌 4 个 `.vl-arb-spark-cell` 迷你曲线/底线条，点击「演化」按钮高亮并切换配对；点击 `xyz:NVDA|entropy:NVDA` 72 小时「运行自适应回测」返回 `200 OK`，同步展示 `EquityChart` 与 240 次重算的 `ArbBacktestTraceChart`。`1280×900` 下页面宽 `1269.6px`（无整页溢出），`390×844` 下 `html/body/main` 实测宽 `380px`（0 整页横向溢出，2×2 仪表与三轨垂直堆叠清晰，第三块弧形仪表 `-1.5` 与 `bps (卖A)` 无压线，宽表在 `.vl-arb-cand-table` 内滑动）；DOM 内除 `.svg-plot-tooltip` 动态 `left` 外 `0` 个内联 `style`，全程 `0` console error / pageerror / CSP violation（预览未挂载宿主 `/api/host` `/api/update` `/api/read-token` 返回 `404`）。审查详情见 [2026-12-01-dexspread-arb-visualization.md](reviews/2026-12-01-dexspread-arb-visualization.md)。
- **悬停拆解说明修复复验（v0.144.1，回滚版本 v0.144.0）**：在 `127.0.0.1:4756` 与 `127.0.0.1:4757`（`node scripts/dev-varlighter.ts`）复验 `1280×900` 与 `390×844`：悬停「轨 1」两个不同就绪历史点时 `.vl-arb-formula .vl-arb-reasons` 保持可见并随历史点同步更新至 6 条完整拆解说明（`.vl-arb-reasons` 高度在 3 条与 6 条态均稳定在 `136px`，画布仅因卡片头部微调产生 `+3.2px` 偏移），移出图表立即恢复实时快照；受阻配对 `xyz:GOLD|entropy:GOLD` 无论实时或悬停均只展示告警栏与红字提示、不重复渲染 `.vl-arb-reasons`；`390×844` 下 `html/body/main` 宽 `380px` 无整页横向溢出且折行正常；除 `.svg-plot-tooltip` 外 `0` 内联 `style`，`0` console error，`/api/varlighter/*` 全 `200`。审查详情见 [2026-12-02-dexspread-arb-hover-reasons.md](reviews/2026-12-02-dexspread-arb-hover-reasons.md)。

## DEX 价差：三页重复配对列表精简与单入口策略模式切换（v0.146.0，回滚版本 v0.145.0）

- **统一控制点与单入口联动（`VarLighterPage.tsx` / `VarLighterArb.tsx` / `ArbAdaptivePanel.tsx` / `VarLighterLive.tsx` / `VarLighterDetail.tsx` / `varlighter-form.ts` / `varlighter-arb-form.ts` / `varlighter.css`）**：
  - **价差总览（`#/varlighter`）作为主入口**：操作列替换为紧凑策略模式分段开关（`.vl-mode-seg`），双实时行情流配对支持「`关 | 自适应 | 普通`」，含 Var 腿配对支持「`关 | 仅采集`」；待确认规格或实盘总开关开启时的切换经 `useDialogGuard()` 一步弹窗确认并原子提交 `POST /api/varlighter/pair-mode`，自动同步 `liveSettings.pairs`。「只看已启用或有持仓」筛选覆盖 `row.arb === true`，且行情进度与入场线同步采用 `arbReady` / `entryBpsRich` / `entryBpsCheap`（`arbReady === false` 时明确抑制误导性信号）。
  - **自适应套利（`#/varlighter/arb`）专注调参与分析**：移除「启用自适应套利模块」开关、「保存时同步配对到实盘白名单」复选框、候选表「入选」复选框列及重复配对保存按钮；表格默认筛选收口为「`已启用自适应`」，每行保留快捷「启用自适应 / 停用」操作；上方示波器快捷条默认仅显示已启用自适应配对并提供「`全部候选 (N)` / `只看已启用 (M)`」切换（`.vl-arb-rail-toggle`）；保存区间仅绑定参数调优（按 L089 与模式切换解耦）；若检测到未启用模块下的历史休眠配对则提供明确清理提示。
  - **实盘准备（`#/varlighter/ready`）与标的详情（`#/varlighter/detail/<key>`）去重**：实盘页移除整张重复的「实盘配对」勾选清单与 `LiveSwitchForm.pairs`，改为只读摘要「当前实盘配对（N 个）」+「停用」按钮（实盘开启时若从旧未联动提示点「纳入实盘」亦先经 `danger` 确认）+「去价差总览调整 →」，保存按钮收口为「保存限额与执行参数」，同时对升级遗留的未联动双流配对与无效白名单保留过渡处理入口。详情页将统一策略模式切换区移至「参数与回测」顶部并移除底部第 4 处启用复选框（同步支持 `legacyUnlinked`「纳入实盘」），保存策略参数不再覆盖当前模式。所有新增样式 100% 走 `tokens.css` 与 `varlighter.css`，零内联 `style=`。
- **浏览器验收**：在本地 `127.0.0.1:4756`（`node scripts/dev-varlighter.ts --port 4756`）完成 `1280×800` 与 `390×844` 双视口验收：`#/varlighter` 正确区分 5 组三态开关与 15 组两态开关，「只看已启用或有持仓」保留 `自适应` 态的 `xyz:NVDA|entropy:NVDA`，取消筛选将未确认规格的 `xyz:AAPL|entropy:AAPL` 切至 `自适应` 弹出规格确认框并成功 `200`；切入 `#/varlighter/arb` 验证旧模块开关/同步勾选/入选列已移除、默认处于「已启用自适应（2）」且示波器快捷条可切换「全部候选 (5)」，保存调参返回 `200`；切入 `#/varlighter/ready` 验证重复勾选清单已移除、「当前实盘配对（3 个）」点 AAPL「停用」返回 `200` 并跨 `#/varlighter/arb` 与 `#/varlighter` 同步停用，保存「限额与执行参数」返回 `200`；`#/varlighter/detail/xyz:NVDA|entropy:NVDA` 顶部展示三态策略模式且底部无第 4 处复选框。`390×844` 正常加载下四页布局实测宽 `380px`（`0` 整页横向溢出），分段按钮与详情模式区完整不重叠不截断；全部改动控件内联 `style=` 数为 `0`，全程 `0` console error / pageerror / CSP 报错，业务 `/api/varlighter/*` 全 `200`（预览未挂载 `/api/host` `/api/update` `/api/read-token` 返回 `404`）。R1 修订后复验 `1280×800` 补充确认：`#/varlighter/ready`「规格核对」对运行中的自适应配对（`NVDA`、`AAPL`、`ETH`）禁用「撤销确认」并在停用后恢复可撤销、「手动配对」展示 `自适应` 徽标并禁用删除；`#/varlighter/detail/xyz:NVDA|entropy:NVDA` 修改冷却并保存返回 `200` 后仍保持 `自适应`；跨三页开启/保存/停用联动全部返回 `200`（`0` console error / pageerror / 内联 `style`）。审查详情见 [2026-12-02-dexspread-unified-pair-mode.md](reviews/2026-12-02-dexspread-unified-pair-mode.md)。

## 原生跨所套利金额梯度（v0.271.0，R3，回滚版本 v0.269.2）

「原生跨所套利 → 自动开平仓 → 仓位管理」默认选固定数量。选择金额梯度后，逐档填写开仓价差、减仓价差和每腿累计金额。预览表给出每档对应的基础币数量和减仓目标，确认框列出完整条件。第一档试算不代表每次实际下单量。持续循环须单独勾选，启动后或切换标的、方向、模式后恢复有限轮数。运行中的规则表提供「只平不开」和「停止规则」两个入口，前者按原减仓条件等到清零，后者将余仓交给人工。计算、占用、在途处理及回退见 [原生跨所套利](native-spread.md)。

## 合约价差原生跨所套利（v0.150.0，回滚版本 v0.149.1）

机会表（`td[data-column="tradeEntry"]`）及展开详情（`.perp-detail-actions`）中，「原生套利」（`NativeSpreadImportButton`）在 `.scanner-trade-entries` 内展示，点击前通过 `readNow()` 实时复核可用性、盘口新鲜度与规则校验（`prepareNativeSpreadImport`，不可用时禁用并展示简明原因、阻止触发整行点击打开图表弹窗），跳转时剥离 `?monitor=perpetual` 并带入精确的 `#/native-spread/<SYMBOL>/<long>/<short>`。「监控工具与设置」提供「原生三所」筛选预设（`.scanner-venue-presets`），顶部工作区入口链接改用 `.perp-workspace-nav a` / `.perp-workspace-link` 统一样式。表格入口列通过 `.scanner-trade-entries` 与 `104px` 固定槽宽约束列宽，避免多行说明文本溢出到邻近列。「交易中心 → 原生跨所套利」（`NativeSpreadPage.tsx`）将固定下拉框改为带 12 币种 `<datalist id="native-spread-symbols">` 的可编辑文本输入框并校验 `isNativeSymbol`，支持直接预览与下单动态 USDT 永续合约。运行语义与回退步骤见 [原生跨所套利](native-spread.md)。

浏览器验收（`scripts/dev-monitor.ts --port 4739`，模拟环境）：首轮全流程验证涵盖登录、非三所/RWA/下架禁用按钮点击不跳转、「原生三所」筛选显示 `交易所（3 / 5）`、展开 `ARB` 详情见「原生套利」入口、点击 `ARB`（`Bybit↔Binance`）跳转 `#/native-spread/ARBUSDT/bybit/binance`、数量 `10` 预览并提交模拟成交（`POST /api/confirm` 200，任务 `631d252c` 完成）；修复表格 `inline-grid` 溢出后复测，1280×800 下交易入口列 `.scanner-trade-entries` 不溢出单元格且与「类型」、「组合」零重叠，顶部导航对齐（`y=3.2, h=36`）；390×844 下页面主体宽 `380px` 零横向溢出，`.scanner-table-wrap` 宽 `322.4px`、横向滚动 `scrollLeft=0` 与 `+130px` 时列内留白 `5.8px` 且零截断、零控制台/页面错误及零 CSP 违规（仅未挂载接口预期 404 及页面切换主动取消请求）。

## Var 标的筛选页（回滚版本 v0.148.0；历史资金费与回本增补回滚版本 v0.172.1）

- **入口与参照**：`web/src/route-parse.ts` 登记 `#/var-screener`，`web/src/workspace-nav.ts` 在「市场与机会 → 快讯」之后新增「Var 标的筛选」（`GET /api/shell` 返回 `modules.varScreener: true` 时显示）。工作台没有同功能页面，沿用 `.aster-module` 面板（`.panel` / `.section-head` / `.connection` / `.table-wrap` / `table.data` / `StatePanel` / `TableEmpty`、`useLiveResource` 3s 轮询与 60s 历史统计轮询、`svg-plot.tsx` 与 `api.ts`）；纯筛选、评分、他所资金费率对比、点差回本与稳定性逻辑抽离至无 DOM 的 `web/src/var-screener.ts`，展开历史面板落在 `web/src/VarScreenerHistoryPanel.tsx`，样式写在 `web/src/styles.css` 末尾《Var 标的筛选》节（全用 `tokens.css` 根变量，零内联样式与脚本）。`POST /api/var-screener/watch` 同步副作用按 `watchKey` 依赖防 3s 轮询打断并纳入 `web/src/api.ts` 只读查询白名单；陈旧判定优先使用服务端 `rest.at` 与 `quoteStale`。
- **页面结构**：页头 5 状态胶囊（REST 统计更新时间、常驻 WS `/market_status` 开休市计数、按需 WS `/prices` 实时价订阅进度、他所资金费来源与可用所数、历史资金费落盘/降级状态）→ 4 格 KPI 摘要（含已匹配他所数量、最大跨所费差、最快点差回本与较稳以上标的数量）→ 筛选区（搜索、Base/1k/100k 点差档位、当前/24h 中位口径、资产类别、合约类型、他所资金费筛选、多列排序含跨所费差/点差回本/资费稳定度/历史均值费差、历史资金费窗口 `24h`/`3d`/`7d`、回本收益口径与外所成本方式切换、稳定度筛选与回本上限及快捷预设、总 OI 上下限与点差上限及快捷预设、最低 24h 成交额、三条质量开关）→ 12 列双低与跨所费差表（新增「资费稳定」与「点差回本」两列，含 `已反转` 红色警示与缺项 `≥` 标注；展开行内由 `VarScreenerHistoryPanel.tsx` 展示外所点差/费率明细卡与 `SvgPlot` 历史资金费三线图，固定高度 `200px`，>30m 断线）。首次接入回滚版本 `v0.148.0`，历史资金费与点差回本增补回滚版本 `v0.172.1`，详情见 [var-screener.md](var-screener.md)。
- **浏览器验收**：在本地 `http://127.0.0.1:4735/#/var-screener`（`node scripts/dev-var-screener.ts --port 4735` 替身服务）完成 `1280×800` 与 `390×844` 双视口实测：两视口全程 `0` console error / pageerror / CSP 错误、`0` 个非图表内联 `[style]` 属性（仅 `SvgPlot` 悬停提示框动态设 `left`，除替身未挂载宿主路由 `/api/update`、`/api/host`、`/api/read-token` 404 外业务请求均 `200`）；1280 宽下 `ALT1`（高稳/完整回本）、`BTC`（高稳+已反转）、`MCD`（样本不足）与展开卡（Binance/Bybit/OKX/Hyperliquid 含 `≥` 缺项标注与 `SvgPlot` 7d 曲线切换）全部核验通过；390 宽下 `html/body` 宽度 `380px`（`0` 整页横向溢出）、KPI 呈 2×2 网格、`.table-wrap` 独立横向滚动且展开历史面板贴屏适配。首次接入审查记录见 [2026-12-02-var-screener.md](reviews/2026-12-02-var-screener.md)，历史资金费与点差回本增补 R3 审查记录见 [2026-12-04-var-screener-funding-history.md](reviews/2026-12-04-var-screener-funding-history.md)。

- **加载与交互提速（v0.183.1，R2，回滚版本 v0.183.0）**：`src/http.ts` 对浏览器会话 `GET` 及展示读 `POST` 的 `>= 4 KiB` 200 JSON 应答启用 libuv 线程池异步 gzip（跳过写操作、204 与 `CONTROL_HEADER === '1'`，并发上限 8，晚到拒绝清理 `ReadViewCache`）；`web/src/var-screener.ts` 为主视图与历史统计接入 `useLiveResource` `retain`（`App.tsx` 在 `modules.varScreener` 关闭或鉴权失效时调用 `invalidateVarScreenerDisplay` 作废缓存，超期切回立现旧快照并显示后台同步提示）；`App.tsx` 以 `memo()` 包裹 `VarScreenerPage`，表格拆出 `memo` 行组件，`VarScreenerHistoryPanel` 改为 `lazy()` + `LazyBoundary` + `Suspense` 展开行按需加载（首屏 `VarScreenerPage` 分块不含历史面板）。在 `node scripts/dev-var-screener.ts --port 4735` 上通过 `1280×800` 与 `390×844` 双视口复验：`/api/var-screener` 与 `/api/var-screener/funding-stats` 均返回 `content-encoding: gzip`；展开前未请求 `VarScreenerHistoryPanel-*.js`，展开 `ALT1` 后按需加载并正常渲染 5 所卡片与 `SvgPlot`；切至 `#/status`（约 1s）及 `#/settings`（约 4.5s）再切回均零白屏骨架屏；两视口均 `0` console/pageerror/CSP 报错、`0` 非图表 `[style]` 属性、`0` 整页横向溢出。详情见 [var-screener.md](var-screener.md) 与 [2026-12-06-var-screener-perf.md](reviews/2026-12-06-var-screener-perf.md)。

- **页面精简（v0.184.1，R2，回滚版本 v0.184.0）**：页头五枚状态胶囊折叠为一枚汇总胶囊（点击展开），KPI 四格各留一个关键数字，筛选区只常显常用条件、其余收进「更多筛选」并显示已设项数，表格由 12 列减为 10 列（次要信息改为悬停提示或进展开明细），口径说明改为可折叠。汇总文案与已设项数由 `web/src/var-screener.ts` 的 `summarizeScreenerHealth`、`advancedFilterCount` 计算并有单测。在 `node scripts/dev-var-screener.ts --port 4735` 上用 `1280×800` 与 `390×844` 复验：1280 宽下 10 列表格不出现横向滚动（表宽 `1008px` 等于容器宽），390 宽下整页宽 `380px` 无横向溢出、表格在自身框内滚动、KPI 为 2×2；展开健康明细、更多筛选与 `ALT1` 历史面板（5 所卡片与曲线）、切换点差档位与回本上限后按钮显示「已设 2 项」、恢复默认均正常；两视口 `0` 个内联 `[style]`、`0` 页面错误。详情见 [var-screener.md](var-screener.md) 第 5 节与 [2026-12-06-var-screener-simplify.md](reviews/2026-12-06-var-screener-simplify.md)。

- **更新后冷启动提速（v0.185.1，R2，回滚版本 v0.185.0）**：`VarScreenerPage.tsx` 通过 `needsFundingStatsImmediately()` 在冷启动尚无主表数据且当前筛选/排序不依赖历史统计时先由 `/api/var-screener` 独占带宽出表，主表到位后再补拉 `/api/var-screener/funding-stats`（依赖历史统计的排序/筛选仍并发拉取）；`web/src/read-view-client.ts` 在无 `crypto.subtle` 的纯 HTTP 环境下发起展示读即并行预加载并缓存 `ethers/crypto` 分块，消除收完首包再串行等 1 次 RTT 的等待。在 `node scripts/dev-var-screener.ts --port 4736`（原始 12 列）与 `--port 4737`（合入 `v0.184.1` 10 列精简版后）上均完成 `1280×800` 与 `390×844` 双视口复验：默认态冷启动确认 `/api/var-screener` 先发、随后 `/api/var-screener/funding-stats` 补全 `ALT1`（`高稳` / `2.2 天`）与 `BTC`（`高稳 / 已反转`），切至 `stabilityDesc` 整页刷新正常加载并排第一；两视口均 `0` 控制台/CSP 报错、`0` 非图表 `[style]`、`0` 整页横向溢出。详情见 [var-screener.md](var-screener.md) 与 [2026-12-06-var-screener-cold-start.md](reviews/2026-12-06-var-screener-cold-start.md)。

## 原生跨所套利：Variational 接入、Var 筛选跳转与双边详情（v0.151.0 → v0.153.0，v0.153.0 回滚基线 v0.152.1）

- **Var 筛选联动与会话接入（`VarScreenerPage.tsx` / `NativeSpreadPage.tsx` / `MonitorVariationalSession.tsx` / `monitor-variational.ts` / `App.tsx`）**：
  - `#/var-screener` 在 `hasVarScreener` / `modules.nativeSpread` 均开启时，对匹配的 1:1 加密永续（不限资金费结算周期）及存在已核对 1:1 CEX 匹配外所费率的股票/ETF 永续提供行内「跨所」入口与展开卡「去原生跨所」跳转链接（`#/native-spread/<SYMBOL>/<longVenue>/<shortVenue>`，按资金费套利方向预填多空场所），`nativeSpread` 未启用、非 1:1 股票别名、未核对股票、商品/指数、`swap` 或无 CEX 配对标的自动隐藏。
  - `#/native-spread`（`v0.153.0`）：表单支持已核对 1:1 股票/ETF 永续（`1:1 原生永续合约`，示例 `如 BTCUSDT / INTC`），监控页 `nativeOpportunity` / `prepareNativeSpreadImport` 兼容 `EQUITY:<TICKER>` 前缀并强制双腿同资产类别，「相关套利仓位」对同资产类别双腿均 `tradableNative` 的 1:1 股票/ETF 配对解锁「带入平仓」，双边详情在 CEX 合约核验未通过时明确暴露原因提示。`v0.153.0` 浏览器双视口（`1280×800` 与 `390×844`）在 `scripts/dev-var-screener.ts --port 4735` 实测 `#/var-screener` 与 `#/native-spread/INTCUSDT/variational/binance`（含 `20 INTC` 下单及持仓「带入平仓」解锁）零横向溢出、零非图表内联样式、零 JS/CSP 错误（仅 dev 未挂载 `/api/update` `/api/host` `/api/read-token` `/favicon.ico` 404）。
  - `#/native-spread` 交易所下拉支持 `variational`（Var），并在上方嵌入共享 `MonitorVariationalSession`（`NATIVE_VAR_SESSION_ENDPOINTS`）；通过记忆化 `closeVarSession`、收口 `callbacks` ref 使 effect 仅依赖 `[run]`，修复 3 秒轮询重置表单输入；`saveFailure` 仅对 `code === 'session_conflict'` 置 `reload: true`（保留 `account_busy` 等 `409` 原文错误）；当选中 Variational 对 USDT CEX 时显示 `跨币结算` 提示；`setFormSynced` 锁定用户已选多空交易所防首次 `desk.data` 覆盖。
- **双边标的详情面板（`NativeSpreadDetails.tsx` / `styles.css`）**：
  - 使用 350ms 标的防抖与 400ms 数量防抖按 5 秒自动刷新（`lastTrigger` ref 响应手动刷新），对比开仓/平仓/中价/按目标数量滑点价差、两腿资金费率（周期/8h/年化/下次结算及净资金费差方向）、L2 前 5/10 档（无边框 `.text-button` 展开收起）与 `$1k`/`$10k`/`$100k`/目标数量吃单 VWAP（前 20 档不足时显示 `*` 及图例说明）、明确标注 **「OLP 询价分档（非 CLOB 订单簿）」** 的 Var 三档分档报价 + 认证实时询价（`indicative`） + `qty_limits` + Var OI/24h 成交量与合约规格持仓；`formatPriceText` 按量级规整小数位数。全部新增样式仅使用 `tokens.css` 变量（`--primary-foreground`、`--info-border` 等）与 `styles.css`，零非图表内联 `style=`。
- **增量浏览器验收（`scripts/dev-var-screener.ts --port 4735`，`1280×800` 与 `390×844`）**：实测 `pageErrors: []`、`cspErrors: []`、`otherConsoleErrors: []`、`unexpectedHttpErrors: []`（仅 dev 预览未挂载全局 `/api/host` 路由 4 次预期 404）；`BTC`/`ETH` 展示跳转且 `BTC` 展开三所点击进入 `#/native-spread/BTCUSDT/binance/variational`；详情展示 Var 年化 `+10.95%`（真实 `predicted_funding_rate`）、`.text-button` `0px`/`none` 无边框展开（`5 -> 10` 档）、`0.5 BTC` 目标冲击行、`200 BTC` 显示 `* 表示当前前 20 档深度不足以完全成交该规模`；Var token 在 3.2s 轮询保持未清空、保存后展示脱敏地址与认证 `0.5 BTC` 实时询价及 `qty_limits`、二次确认弹窗可移除；`binance/bybit` `0.05 BTC` 模拟开仓完成预览 → 确认发送并在 `执行任务` 达成双腿 `0.05 / 0.05` `已完成` 终态；`1280×800` 与 `390×844` 两页 `badStyles: 0`、`overflowX: 0`。审查与完整验证记录见 [2026-12-02-native-spread-var-details.md](reviews/2026-12-02-native-spread-var-details.md)。
- **切后台不再自动收起修复复验（v0.151.1，回滚版本 `v0.151.0`）**：移除 `web/src/MonitorVariationalSession.tsx` 在 `document` `visibilitychange` 触发 `document.hidden === true` 时自动调用 `onClose()` 的监听，改为仅监听 `window` `pagehide` 并在离页、卸载、手动收起、保存或移除成功时清空密码框（`vr-token` / `vr-ll-token`）与 `hasToken`。在 `scripts/dev-var-screener.ts --port 4736`（`#/native-spread`）与 `scripts/dev-monitor.ts --port 4737`（`#/monitor` 原油页签）上通过无头 Chrome（`1280×800` 与 `390×844`）双入口验收：切换到新标签页并派发 `visibilitychange`（`document.hidden = true`，跨过 3.5s / 2.5s 轮询周期）后再切回，表单保持展开且两个密码框值不丢失；派发 `pagehide` 后密码框自动清空且保存按钮禁用；保存成功清空并同步状态；监控页手动收起后焦点回到 `.variational-session-trigger`；两页双视口实测 `htmlOverflow: 0`、`bodyOverflow: 0`、`inlineStyleEls: 0`，零 `pageerror` / CSP / 业务 HTTP 错误（排除 dev 预览未挂载的 `/api/host` `/api/update` `/api/read-token` `/api/asset/positions` `/api/asset/fills` 404）。

## 原生跨所套利：执行账户资产与相关套利仓位（v0.152.0，回滚版本 v0.151.2）

- **布局与交互（`NativeSpreadPage.tsx` / `native-spread-form.ts` / `api.ts` / `styles.css`）**：在 `#/native-spread` 顶部工具条增加「刷新持仓与资产」（调用 `POST /api/native-spread/refresh`，纳入 `web/src/api.ts` 只读查询 POST 白名单），展示「执行账户资产」（按 `USDT`、`USD 联合估值`、`USDC` 分列且附分所状态徽章 `实时 / 已过期 / 读取中 / 读取失败`，按服务端同源时钟 `portfolio.now` 判定新鲜度）、「相关套利仓位」（配对持仓含 `跨币结算` / `自动规则` / `两腿不等量` 标签与一键「带入平仓」、未配平单腿敞口表、可展开的 `<details>` 各账户原始持仓明细）；OKX 保证金模式错配、规则占用或数据陈旧/表单锁定时禁用「带入平仓」并悬停提示原因；无内联 `style=`，全部样式使用 `tokens.css` 与 `styles.css`（含 761px 以上 `.trading-position-table.native-table-wide` 紧凑单元格留白）。
- **浏览器验收（`node scripts/dev-monitor.ts --seed-native --port 4749`）**：覆盖 `1280×800` 与 `390×844` 双视口、Binance（`USDT`）/ Bybit（`USD`）/ Variational（`USDC`）资产与持仓、`BTCUSDT` 同币配对、动态跨币结算 `KAITOUSDT`（`跨币结算` 标签不合并总额）、未配平 `ETHUSDT`、展开 5 条原始腿、点击「刷新持仓与资产」（HTTP `200`）、`BTCUSDT` 点击「带入平仓」→「预览双腿委托」（`200`）→「确定发送」（`200`，成交并自动刷新清除 `BTCUSDT`）；`[style]` 属性数为 `0`，两视口页面 `scrollWidth <= innerWidth` 均无整页溢出（并在验收后收紧桌面表格内边距消除 `1280px` 下操作列右缘约 `36px` 表格内滑）。

## 原生跨所套利：页面重排为交易工作区（v0.183.0，R2，回滚版本 v0.182.0）

只改 `#/native-spread` 的区块顺序与样式，不改接口、表单到请求的转换、确认与请求编号逻辑。工作台没有同功能页面，沿用本页已有部件。

- **区块顺序（`NativeSpreadPage.tsx`）**：页头 → Variational 会话条 → 概览条（`OverviewStrip`，原「执行账户资产」面板里的四格汇总，没有绑定账户时不显示）→ 交易工作区（`.ns-workspace`：「双边标的详情」与「双腿委托」）→ 「相关套利仓位」→ 「执行账户资产」（账户明细表与口径说明）→ 自动规则 → 执行任务。重排前委托表单排在两块持仓面板之后，1280 宽度下要滚过约 1400px 才能下单。
- **交易工作区**：`.ns-workspace-box` 是容器查询的容器，宽度不小于 960px 时详情在左、委托在右（右栏 340px，`position:sticky`），更窄时委托在上、详情在下（文档顺序即委托在前，手机上先看到表单）。出现委托预览（`.ns-plan-review`）时用 `:has()` 让委托面板占满整行，预览表不需要横向滚动，「返回修改」后恢复并排。
- **委托表单**：合约输入、常用标的、多空交易所与数量等字段改放进两列网格 `.ns-form-grid`（最宽 560px）；多空交易所一行三格，中间的互换按钮改为图标按钮，保留 `title` 并加 `aria-label`「互换多空交易所方向」；预览按钮与表单同宽。
- **双边标的详情**：`.ns-details-panel` 自身作为容器，四格指标、两腿卡片与深度表按面板宽度换列（860px 以下指标两列，760px 以下两腿与深度各一列，520px 以下指标与键值一列），取代原先按视口宽度的规则，因为面板现在既可能占满整行也可能与委托并排。
- **相关套利仓位**：各账户读取状态由每个账户一行改为同一行内换行排列（`.native-coverage`，手机上仍每个账户一行）；「各账户持仓明细」默认收起。
- **浏览器验收**：无头 Chrome，`node scripts/dev-monitor.ts --seed-native --port 4749`（带持仓）与 `node scripts/dev-var-screener.ts --port 4735`（带双边详情），`1280×800` 与 `390×844`。1280 下工作区两列 `656px 340px`，整页高度由 2745px 降到 2267px（同一份持仓种子）；`BTCUSDT` 点「带入平仓」后表单切到手动平仓、数量 `0.05` 并聚焦数量框，预览后工作区变为单列 `1010px`、预览表 `scrollWidth = clientWidth = 942`，「返回修改」后恢复两列；390 下工作区单列 `356px`。两个宽度整页 `scrollWidth <= innerWidth`（`1270 / 380`），表格框以外没有元素越出视口，`.oil-page [style]` 为 `0`，没有控制台与 CSP 报错。审查记录见 [reviews/2026-12-05-native-spread-layout.md](reviews/2026-12-06-native-spread-layout.md)。

## 原生跨所套利：配对持仓显示资金费差、合约候选下拉（v0.184.0，R2，回滚版本 v0.183.1）

改 `#/native-spread` 的「相关套利仓位」与委托表单的合约输入，并新增一个只读接口；不改下单、预览、确认与请求编号逻辑。工作台没有同功能页面，沿用本页已有部件。

- **资金费差（新增）**：「跨所配对持仓」每行显示资金费差，口径与「双边标的详情」一致：空腿费率 − 多腿费率，各自先折算为 8 小时，正值为净收取（绿色），负值为净支付（红色）；下面两行小字是年化和两腿各自的 8 小时费率。数据来自 `GET /api/native-spread/funding?pairs=合约:做多交易所:做空交易所,…`（`src/native-spread/funding.ts`），页面按当前配对拼出查询（去重、排序，最多 40 组，纯函数 `nativeFundingPath` 在 `web/src/native-spread-form.ts`），每 30 秒读一次。未通过 1:1 核对的配对（`tradableNative` 为否）不查询，显示「—」；读取中与读取失败有文字说明，读取失败但还有上次结果时在小节标题旁注明，不影响表格其余列。接口说明见 [native-spread.md](native-spread.md)。
- **配对表重排**：列改为「合约 / 配对数量、多腿、空腿、毛价差、资金费差、浮盈亏 / 配对名义、操作」。两腿列左对齐成块（方向徽标、交易所、数量一行，均价与标记价一行，结算币种、保证金模式、杠杆与强平价一行），数值列右对齐，行间加分隔线；浮盈亏合计加粗并放在名义之前，跨币结算的配对仍按两腿各自的结算币种分列，不相加。净敞口只在两腿不等量时显示。重排前 1280 宽度下表格需要横向滚动才能看到「带入平仓」，现在不需要。
- **价格位数**：均价、标记价与强平价改用 `formatNativePrice`（不小于 1000 保留 2 位小数，不小于 1 保留 4 位，小于 1 保留 6 位有效数字），不再显示交易所返回的十几位小数；数量仍按原值显示。未配平单腿与各账户明细两张表同样处理。
- **合约候选下拉**：合约输入由浏览器原生 `datalist`（白底弹层）改为自绘组合框 `web/src/NativeSymbolInput.tsx`（`role="combobox"` 配 `listbox`，`aria-activedescendant`）。仍可自由输入任意代码；点击输入框、点右侧箭头、按上下方向键或开始输入时展开；已有内容时展开列出全部候选并标出当前合约，开始输入后才按输入过滤（前缀匹配在前，包含匹配在后，纯函数 `matchNativeSymbols`）；最多列 50 项，超出时提示继续输入。方向键移动高亮后回车选中；没有高亮时回车照旧提交表单并收起列表；`Esc` 或失焦收起，失焦时沿用原有的代码规范化。列表用设计令牌（`--surface-3`、`--surface-6`、`--shadow-md`、`--accent`），最高 220px，绝对定位在输入框下方。
- **本地预览**：`scripts/dev-monitor.ts --seed-native` 给资金费接口接了固定费率的替身，持仓表可以离线看到资金费差。
- **浏览器验收**：无头 Chrome，`node scripts/dev-monitor.ts --seed-native --port 4749`，`1280×900` 与 `390×844`。两组种子配对的资金费差分别显示 `-0.0060%`（年化 `-6.57%`，多 `+0.0100%` · 空 `+0.0040%`）与 `+0.0480%`（年化 `+52.56%`）；1280 下配对表 `scrollWidth = clientWidth`，390 下按卡片排列、两腿并排且交易所名不在词中断行。候选下拉：输入 `so` 只剩 `SOLUSDT`，方向键高亮后回车选中且没有触发预览；再按方向键展开时列出全部并从当前合约起移动；`Esc` 收起且焦点留在输入框；输入无匹配内容显示「没有匹配的候选合约，仍可直接输入代码」，`Tab` 离开后收起并规范化；箭头按钮展开、点击 `ETHUSDT` 选中后「ETH」快捷按钮同步高亮；390 下列表底边（353px）在委托面板内（379px）。两个宽度整页 `scrollWidth <= innerWidth`，`.oil-page [style]` 为 `0`，页面里没有 `datalist`，没有控制台与 CSP 报错。审查记录见 [reviews/2026-12-06-native-spread-positions-funding.md](reviews/2026-12-06-native-spread-positions-funding.md)。

## 飞书告警页（v0.154.0，R2，回滚版本 v0.153.0）

- 范围：系统工作区新页面「飞书告警」（`#/feishu-alerts`，日志与设置之间，总是显示），集中放此前没有任何页面设置的飞书告警的开关。工作台没有对应页面，版式由本项目已有部件拼成：设置页的面板（`section.panel`）、运行状态页的数据表（`table.data`）与状态徽标，新增样式只有 `table.data.feishu-alert-table` 的几条规则（名称列换行、说明文字、开关、窄屏列）。做法、类别表与关闭后的行为见 [feishu-alerts.md](feishu-alerts.md)。
- 页面：顶部一行说明，有类别关闭时提示「当前关闭了 N 类通知」；每个分组一个面板，标题旁写已开启的类数（只列服务已接入模块的分组，系统与服务、CEX 接针（原 Aster 接针于 v0.259.0 替换）、MEV 总显示；v0.244.0 之前是系统与服务、ASTER 配对、MEV），表格三列：告警与包含的消息（名称，资金与安全类带标记，下面一行说明）、最近修改（宽度不超过 720px 时不显示）、飞书通知（`role="switch"` 的复选框）。点开关立即保存一项（`POST /api/feishu-alerts`，`{category, enabled}`），返回的整页视图直接替换当前内容；关闭带「资金与安全」徽标的类别前弹确认框。未配置告警机器人、设置库打不开时在顶部写明原因，后者禁用全部开关。
- 纯逻辑在 `web/src/feishu-alerts-form.ts`（分组小计、已关闭数、确认文案、请求体），单测在 `test/feishu-alerts.test.ts`；页面组件 `web/src/FeishuAlertsPage.tsx`；路由登记在 `route-parse.ts`、`workspace-nav.ts`、`App.tsx`。
- 本地预览：`pnpm build:web; node scripts/dev-monitor.ts`，登录后打开 `#/feishu-alerts`（预览里列出全部分组，改动只打印到终端）。
## 设置页：模块开关（v0.155.0，R3，回滚版本 v0.152.1）

**对照的工作台页面**：工作台没有对应页面（模块在工作台靠环境变量与部署决定）。面板沿用设置页已有的 `panel` / `section-head` / `table.data` 与 `AppDialog` 确认框。

- 设置页在「从工作台导入」下加「模块开关」面板（`web/src/ModuleSwitches.tsx`），只在服务有导入助手时显示（`/api/status` 的 `modules`）。每行：模块名与关闭后的影响、状态（已开启 / 已关闭 / 未配置）、「关闭」或「开启」按钮；未配置的写「先导入」。范围、请求、拦截规则与回滚见 [module-switch.md](module-switch.md)。
- 请求与轮询从导入面板抽到 `web/src/import-request.ts`，两个面板共用；请求体与确认文案在 `web/src/module-switch-form.ts`，由 `test/module-switch.test.ts` 覆盖。
- 样式：`styles.css` 的 `table.data.module-switch-table`。影响说明放在模块名下的小字里换行，状态与按钮两列不折行，取消 `table.data` 在窄屏的 640px 最小宽度，390 宽度不需要横向滚动。
- 本地预览：`pnpm build:web; node scripts/dev-settings.ts [--port 4736]`（替身助手，配置保存在内存中演示模块启停）。

**验证**：无头浏览器 1280 与 390 宽度，见 [module-switch.md](module-switch.md) 第 6 节。

## DEX 价差：Entropy 单边剥头皮实盘页签（v0.157.0，R3，回滚版本 v0.156.0）

- **布局与交互（`VarLighterScalp.tsx` / `varlighter-scalp-form.ts` / `VarLighterDetail.tsx` / `varlighter-form.ts` / `varlighter.css` / `route-parse.ts`）**：
  - 在 DEX 价差子导航新增「单边剥头皮」（`#/varlighter/scalp`，仅在存在双实时流 Entropy 配对或剥头皮历史数据时展示；同时在 `VarLighterDetail.tsx` 提供 5 套预设参数一键带入及回测联动）。
  - 页签包含顶部汇总 `.vl-metrics` 栅格（实盘开关/暂停态、当日净盈亏与累计汇总、在途持仓数与保证金占额、全链路发单平均预检/提交延时）、全局开关与风控限额栏、5 套调优预设卡片（「应用到选中标的」）、左侧可搜索配对列表（含孤儿异常配对移除入口与「自定义」徽标）+ 右侧独立参数编辑器（同 Entropy 合约并发启用即时警告，已修改草稿同步后台新增候选配对但不覆盖手改字段）、在途/卡住持仓处置区（手动「平仓」、需输入 `DISMISS` 的人工结清、`halt` 状态恢复确认）、按配对收益排行、去重后的成交及全链路延时遥测表，以及 2 子元素事件日志 `.vl-events li`。
  - 统一定位 `VARLIGHTER_AGENT_CHECK_TIMEOUT_MS = 30_000`（高过后端 20s 代理校验与 IPC 25s 超时），并应用于 `VarLighterScalp.tsx`、`VarLighterLive.tsx`、`VarLighterDetail.tsx`、`VarLighterPage.tsx` 与 `VarLighterArb.tsx` 的全部 5 个代理核验写接口；无内联 `style=`，遵循严格 CSP，`.vl-page .vl-toolbar .vl-search` 在桌面端保持 `min-width: 210px` 并在窄屏 `<=650px` 回落 `min-width: 0`。
- **浏览器与构建验收**：在本地预览后端（`node scripts/dev-varlighter.ts --port 4742/4743/4744`）于 `1280×900` 与 `390×844` 双视口完成三轮实测（最终 `cf4eba5` 截图见 `289543f8`）：验证 `.vl-metrics` 桌面 4 列/移动 2×2 栅格、`.vl-events li` 单行左右排版、去重遥测 `"共 3 笔"`（`16.3 / 16.3`）、预设应用与自定义徽标切换、键盘焦点可见性、零内联 `style=`、零 console/pageerror/CSP 错误与两宽度零整页横向溢出；在补充 5 处 `30s` 超时常量、`.vl-search` 选择器权重与变基合入 `origin/main`（`39baa12`）后，已重新通过 `pnpm check` 与 `pnpm build:web`（`2170 modules`，`674ms`），未为纯超时与选择器权重小改重拍浏览器截图。

## DEX 价差：独立剥头皮账户、Binance 美股永续领先源与多账户成本面板（v0.162.0，R3，回滚版本 v0.161.4）

- **布局与交互（`VarLighterLive.tsx` / `VarLighterScalp.tsx` / `VarLighterAccounts.tsx` / `VarLighterDetail.tsx` / `varlighter-scalp-form.ts` / `varlighter-form.ts` / `varlighter.css`）**：
  - `VarLighterLive.tsx`（`#/varlighter/ready`）：凭据区改为 2×2 网格（`.vl-live-keys` `repeat(2, minmax(0, 1fr))`）纳入「Entropy 剥头皮（独立账户）」；「Entropy 实际成本与返佣核对」面板支持 `all | entropy | entropy_scalp` 账户筛选、并列渲染 `byAccount` 分账户汇总表、`flip` 显示为「反手」、组合 React `key` 与按筛选账户命名的 JSON 导出，不泄露内部地址原文。
  - `VarLighterScalp.tsx`（`#/varlighter/scalp`）：顶部展示 `entropy_scalp` 独立余额、非统一模式徽标及与主 `entropy` 重址/非标准模式阻断提示；显示 `Binance 美股永续领先流` 连接与订阅计数；候选配对收口为 `binance:<SYM>|entropy:<IO>`（附报价资产 `USDT`/`USDC`、Binance 实时价与价差基点），并将参数编辑区前往回测的无效详情链接改为 `overview`。
  - `VarLighterAccounts.tsx`（`#/varlighter/accounts`）：场所筛选新增 `entropy_scalp`（「Entropy 剥头皮」），支持 `entropy_scalp` 与非统一 `xyz` 的模式徽标展示，区分地址重复去重提示与 `xyz` 统一保证金共用提示。
  - `VarLighterDetail.tsx`（`#/varlighter/detail/<配对>`）：当存在对应 Binance 美股永续与 Entropy IO 配对时，经 `data.scalpBacktestKey` 直接挂载并提交 `binance:<SYM>|entropy:<IO>` 单边剥头皮回测。
- **浏览器验收**：在本地替身服务 `node scripts/dev-varlighter.ts --port 4733` 于 `1280×900` 与 `390×844` 双视口实测 `#/varlighter/ready`、`#/varlighter/scalp`、`#/varlighter/accounts`、`#/varlighter/detail/lighter:NVDA|entropy:NVDA` 与 `#/varlighter/order-bench`：4 张凭据卡片 2×2 排布正常、`entropy-cost` 账户筛选（8→5→3→8 行）及 `byAccount` 汇总无误、`#/varlighter/scalp` 展示 `手动分账（disabled）` 与 `Binance WS 已连（5/5）`、候选仅含 5 个 Binance 美股永续配对（含预览用 `GOLD` 演示非 growth 10× 费率）且预设联动正常、`#/varlighter/accounts` `Entropy 剥头皮` 筛选曲线与卡片正常、`#/varlighter/detail` 触发 `binance:NVDAUSDT|entropy:NVDA` 回测正常返回；全程 `0` 控制台/页面报错、`0` 业务接口报错（仅 dev 未挂载 `/api/host` `/api/read-token` `/api/update` 预期 404）、`0` 页面横向溢出。详情与审查记录见 [dexspread.md](dexspread.md) 第 49 节与 [2026-12-03-dexspread-binance-scalp-account.md](reviews/2026-12-03-dexspread-binance-scalp-account.md)。

## DEX 价差：剥头皮凭据支持子账户（v0.165.0，R3，回滚版本 v0.164.0）

- 实盘准备页「下单凭据」的「Entropy 剥头皮」表单（`VarLighterLive.tsx` 的 `KEY_FIELDS`）新增可选输入「所属主账户地址（仅子账户）」：字段带 `optional` 标记，不参与「必填项填完才能保存」的判断，留空时请求体里是空串，后端当作没填。沿用 `vl-field` 样式，不加新样式。内容见 [dexspread.md](dexspread.md) 第 51 节。

## DEX 价差：剥头皮页显示链路延时（v0.170.0，R1，回滚版本 v0.169.1）

- `VarLighterScalp.tsx` 的「全链路下单延时与滑点遥测」面板在表格上方加一行 `vl-note`：Binance 行情到达本机的延迟与 Hyperliquid 下单连接往返的中位、P90 和样本数。文字由 `varlighter-scalp-form.ts` 的 `scalpLinkLatency` 拼装，旧版服务没有字段时不显示。不加新样式。内容与浏览器验收见 [dexspread.md](dexspread.md) 55.7。

## 资产页：Variational 复用共享会话表单（v0.163.1，R3，回滚版本 v0.162.1）

- **连接页集成（`AssetConnections.tsx` / `AssetPage.tsx` / `monitor-variational.ts` / `MonitorVariationalSession.tsx` / `read-view-client.ts` / `styles.css`）**：
  - 资产页「交易所连接」中的 Variational 卡片改为展示与原油监控、DEX 价差及原生跨所共用的共享会话状态，点击「配置共享会话 / 管理共享会话」后在顶部面板原位展开复用的 `VariationalSessionForm`（`endpoints={ASSET_VAR_SESSION_ENDPOINTS}`、`allowRemove={true}`），支持粘贴 `vr-token` 与可选 `vr-ll-token`、立即续期与移除。
  - `read-view-client.ts` 的 `invalidateMutationReads` 监听监控、原生跨所与资产页三组共享 Var 会话写入路径，任一处更新或移除时同步失效 `/api/asset/`、`/api/monitor/oil/` 与 `/api/native-spread/` 缓存与在途读取。
  - `styles.css` 末尾新增 `.asset-desk .variational-session*` 规则，全部使用 `asset.css` 令牌且零内联样式，`<=600px` 自适应堆叠无横向溢出。
- **浏览器验收**：在本地替身服务（`node scripts/asset-demo.ts --data-dir <独立空目录> --port 4738`）走完「配置共享会话 → 填入 `vr-token` 与 `vr-ll-token` 保存（HTTP 200）→ 立即续期（HTTP 200）→ 资产总览 `var` 行更新至 `$ 640.00` → 移除 token（HTTP 200）→ 资产总览保留 `$ 640.00` 并显示已断开」；`1280×800` 下全页无横向溢出（`1269.6px`），`390×844` 下「交易所连接」与展开表单无整页横向溢出（`380px`，最右子元素 `368px <= 390px`），按钮与输入框无重叠截断（注：既有「资产总览」明细表宽 `678.1px` 在 `390px` 存在既有的整页横向滚动，本次未修改既有总览样式），全程 0 console error / pageerror / CSP 报错，`.asset-desk [style]` 为 `0`。另外，资产页复用 `VariationalSessionForm` 时通过新增的 `writeTimeoutMs={80_000}` 将写超时对齐至资产页同步上限，避免保存并联动拉取余额/汇率耗时超过默认 `20_000` 毫秒时前端误报未确认并滞留输入。

## 行情监控页 · 公开资金费率排行

「行情监控 → 合约价差 → 资金费率排行」沿用工作台 `7745181` 的 `modules/monitor/app/perpetual-panel.tsx` 工作区和本页资金费表格、配色及刷新组件。窄屏导航在 `styles.css` 换行，排名表框可横向滚动。回退版本为 `v0.164.0`。[排行口径与行为](funding-ranking.md)

## DEX 价差：剥头皮页显示链路拆解、多路状态与待机状态（v0.171.0，R2，回滚版本 v0.170.0）

- `varlighter-scalp-form.ts` 新增 `scalpLeadFeedFoot` 并在 `scalpLinkLatency` 补充「币安内部（`E−T`）」「网络与本机（`本机−E`）」拆分显示（旧版服务缺字段时退回原显示，不加新样式）。`VarLighterScalp.tsx` 指标卡支持「Binance WS 待机（0/N）」及「Binance WS 已连（M/N · 3/3 路 · 无压缩）」，候选表在未订阅实盘标的行显示「未订阅」而不误报「行情旧」。
- 浏览器验收：`node scripts/dev-varlighter.ts --port 4749`，无头 Chromium（`playwright-cli`）在 `1280×900` 与 `390×844` 双视口实测：初始未开启显示 `Binance WS 待机（0/5）` 与候选 `未订阅`；勾选开启并确认保存后显示 `Binance WS 已连（1/5 · 3/3 路）`、`SNDK` 实时价与 `P50 24ms / P90 24ms（币安内部 P50 8.0ms / P90 8.0ms · 网络与本机 P50 16ms / P90 16ms）`；全程零 `pageerror`、零 JS/CSP 报错（仅 dev 预览缺失的 `/api/update`、`/api/host`、`/api/read-token`、`/favicon.ico` 返回 404）、面板内联 `style=` 为 `0`、两宽度整页零横向溢出。

## DEX 价差：剥头皮全链路下单与链路延时按时间范围选择（v0.172.0，R3，回滚版本 v0.171.1）

- **布局与交互（`VarLighterScalp.tsx` / `varlighter-scalp-form.ts`）**：
  - 「全链路下单延时与滑点遥测」面板接入独立 15 秒轮询资源 `GET /api/varlighter/scalp/telemetry?hours=<1|6|24|72|168|336>&limit=40`（保持 `GET /api/varlighter/scalp` 2 秒轮询与向后兼容），工具栏新增 `.vl-seg` 6 档时间范围按钮（`1 小时 / 6 小时 / 1 天 / 3 天 / 7 天 / 14 天`，默认 `1 天`，`aria-pressed` 语义），切换时按 `path` 自动中止在途旧请求并核对 `telemetry.data.hours === telemetryHours` 防止迟到响应覆盖；当 2 秒 `live.data` 的订单活跃指纹变化（非同帧切档）时主动触发一次刷新。
  - 面板头部汇总、链路延时说明行（Binance 到达含 `E−T` 与 `本机−E` 拆解 + Hyperliquid ping 往返）、明细表（最新 40 笔，含零成交开仓单）与顶部「累计绩效与下单延时」指标卡脚注均随所选窗口联动；所选窗口起点早于 `telemetrySince` 超过 5 分钟时，工具栏明示「记录始于 … / 全量记录始于 …」，顶部指标卡同步标「（部分覆盖）」。
  - 仅在旧版服务端返回 404 时立即派生旧服模式并停止新端点轮询，无缝回退既有 `summarizeOrderLatency(data)` + `scalpLinkLatency(data)`（无 1 帧告警闪烁）；非 404 故障保留上次数据并给出告警条，顶卡不静默跳回不同口径的内存统计。完全复用现有 `varlighter.css` 类，零新增 CSS 与零内联 `style=`。
- **浏览器验收**：在本地预览服务 `node scripts/dev-varlighter.ts --port 4759`（预置跨 10 天 9 笔订单与 6 段双分辨率链路直方图）完成 `1280×900` 与 `390×844` 双视口实测：默认 `1 天` 展示 `共 6 笔 · 成交 5 笔 · P50 710ms / P90 810ms · 均滑点 1.40 bps`、顶卡 `近 1 天 P50 710ms` 及 `150 条 / 12 次` 链路分布；依次切换 `1 小时 → 6 小时 → 1 天 → 3 天 → 7 天 → 14 天` 均返回 HTTP `200`，笔数 `4 → 5 → 6 → 7 → 8 → 9`、链路样本 `40 → 90 → 150 → 220 → 300 → 390 条` 与 `4 → 8 → 12 → 16 → 20 → 24 次` 同步更新，`14 天` 正常呈现诚实覆盖提示 `记录始于 11/24 18:09`；`1280×900` 与 `390×844` 均零整页横向溢出（`390×844` 下 6 枚 `.vl-seg` 按钮宽 `281.2px` 单行完整显示、`.vl-table` 独立横向滚动）、面板 `[style]` 为 `0`、全程零 `console.error` / `pageerror` / CSP 报错（排除 dev 预览未挂载的 `/api/host` `/api/update` `/api/read-token` 404）。详情见 [dexspread.md](dexspread.md) 第 57 节与 [2026-12-04-dexspread-scalp-telemetry-range.md](reviews/2026-12-04-dexspread-scalp-telemetry-range.md)。

## DEX 价差：剥头皮 `trail` 领先峰值追踪退出与 6 套预设布局（v0.174.0，R3，回滚版本 v0.173.0）

- **回测表单与结果（`VarLighterDetail.tsx` / `varlighter-form.ts`）**：`SCALP_EXIT_OPTIONS` 新增 `trail`（「领先峰值回撤止盈/止损（trail）」），`SCALP_HOW_LABELS` 新增 `trail: '峰值回撤'`，`SCALP_FIELDS` 新增 `trailBps`（「回撤止盈阈值」，`[0.5, 200]` 基点，默认 `'6'`）。`scalpBody` 与 `parseScalpConfigForm` 均先按当前 `exit` 跳过不可用隐藏字段校验（非 `trail` 跳过 `trailBps` 并省略输出；`hold`/`trail` 跳过 `exitBps`，回测由服务端默认同步 `triggerBps`，实盘以 `triggerBps` 兜底）；同时 `VarLighterDetail.tsx` 与 `VarLighterScalp.tsx` 切换 `exit` 时同步复位切出或失效的隐藏字段，保证隐藏输入永不阻塞提交/保存。
- **实盘页、脏状态与预设网格（`VarLighterScalp.tsx` / `varlighter-scalp-form.ts` / `varlighter.css`）**：前端预设与范围 1:1 同步后端第 6 套预设 `nvda_trail`（「领先峰值追踪」）、`trailBps` 范围、`SCALP_EXIT_SHORT.trail`（「峰值追踪」）与 `SCALP_LIVE_REASON_LABELS.trail`；`detectMatchingPresetId` 与 `sameScalpConfigForm` 归一化忽略当前模式下不生效的隐藏字段（防止切换后误报未保存）；`.vl-scalp-presets` 桌面端调整为 `repeat(3,minmax(0,1fr))` 3×2 网格；在途持仓表在 `trail` 持仓且有 `bestLeadMid` 时展示 `峰值 <价格> · 回撤 ≥ <N>bp 平`。
- **浏览器验收**：在变基至 `origin/main`（`dc66f87`）并重新执行 `pnpm build:web` 后，于本地预览服务 `node scripts/dev-varlighter.ts --port 4749`（`binance:NVDAUSDT` 含 `bidQty`/`askQty` 种子数据）上通过 `playwright-cli` 完成 `1280×900` 与 `390×844` 双视口实测：`#/varlighter/scalp` 正确呈现 6 张预设卡，选中 `binance:NVDAUSDT|entropy:NVDA` 验证 `trail` 写入非法 `trailBps=0.2` 禁用保存、切回 `reverse` 立即清除阻塞且不误报未保存、`reverse` 清空 `exitBps` 切入 `trail` 并应用「领先峰值追踪」保存 HTTP 200；`#/varlighter/detail/lighter:NVDA|entropy:NVDA` 验证 `trail` 非法 `0.1` 禁用回测、切 `flip` 立即解除、`exitBps` 置空切「领先峰值追踪」回测返回 HTTP 200 并渲染结果；两视口整页零横向溢出（`1280×900` `scrollWidth=1280`、`390×844` `scrollWidth=390`）、面板内联 `[style]` 为 `0`、全程零 pageerror/CSP 报错（仅 dev 预览预期缺失的 `/api/host`、`/api/update`、`/api/read-token`、`/favicon.ico` 404）。详情见 [dexspread.md](dexspread.md) 第 58 节。

## DEX 价差：剥头皮实盘 T3 返佣拆账与成本面板展示（v0.175.0，R3，回滚版本 v0.174.0）

- **布局与交互（`VarLighterScalp.tsx` / `VarLighterLive.tsx` / `varlighter-scalp-form.ts`）**：
  - `varlighter-scalp-form.ts` 新增纯函数 `formatScalpFeeBps`、`formatScalpCandidateFee`、`formatScalpFeeModelNote`、`formatScalpTodayFoot`，无新 CSS 与零内联 `style=`，不增加表格列数。
  - `VarLighterScalp.tsx`（`#/varlighter/scalp`）：顶部「当日剥头皮净盈亏（含 T3 返佣）」指标卡脚注在有返佣时展开「返前 / T3 返」；风控限额面板下方展示一行 `.vl-note` 说明当前 T3 返佣口径（`0.864 − 0.6912 = 0.1728 bps`，往返 `0.3456 bps` 及快照/目录来源）；候选配对展示 `T3 净 0.1728 bps（实扣 0.864）`（非 growth 10× 显示 `T3 净 1.728 bps（实扣 8.64）`）；`byPair` 与 `trades` 在原有手续费/净盈亏单元格副行展示实扣、返佣与返前净额，缺失返佣字段的旧记录与旧服务自动回退既有单行展示，无 `NaN`/`undefined`。
  - `VarLighterLive.tsx`（`#/varlighter/ready`）：「Entropy 实际成本与返佣核对」面板在「策略假设费率」指标卡脚注补充 T3 净费率与往返净费率，在「待返佣缺口」脚注补充 T3 预期返佣与净成本，并在分账户汇总表「实扣费率」单元格副行展示 `T3 净 ... bps`。
- **浏览器验收**：在本地预览服务 `node scripts/dev-varlighter.ts --port 4743` 上于 `1280×800` 与 `390×844` 双视口实测 `#/varlighter/scalp` 与 `#/varlighter/ready`：`#/varlighter/scalp` 正确呈现顶卡 `+$0.54`（`返前 +$0.47 · T3 返 +$0.07`）、`.vl-note` T3 口径说明（`0.864 / 0.6912 / 0.1728 / 0.3456 bps` + `HL 费率快照`）、4 个 growthMode 候选 `0.1728 bps` 与 `GOLD` `1.728 bps`、`byPair` 拆账以及 `trades` 中 T3 新行（`+$0.97` 附 `返前 +$0.90 · 返 +$0.069`）与旧行（`-$0.43` 仅显示 `-8.6 bps`）并存；`#/varlighter/ready` 正确呈现两张指标卡 T3 脚注、分账户表 `T3 净` 副行，点击「Entropy 剥头皮」筛选切换（HTTP 200）更新汇总与 3 条剥头皮成交；两页面两视口均零整页横向溢出、零内联 `style=`、零 `console.error` / `pageerror` / CSP 报错（排除 dev 预览未挂载的 `/api/host` `/api/update` `/api/read-token` 404）。详情见 [dexspread.md](dexspread.md) 第 59 节与 [2026-12-04-dexspread-scalp-live-fixes.md](reviews/2026-12-04-dexspread-scalp-live-fixes.md)。

## DEX 价差：Entropy 130% 返佣与负净费率展示（v0.176.0，R3，回滚版本 v0.175.0）

- **布局与交互（`VarLighterScalp.tsx` / `VarLighterLive.tsx` / `VarLighterDetail.tsx` / `varlighter-scalp-form.ts` / `varlighter-form.ts`）**：
  - 零新增 CSS 与零内联 `style=`、不增表格列，完全兼容 `v0.175.0` 旧版服务应答（缺失 `selfRebateBps` / `referrerRebateBps` / `expectedSelfRebateUsd` / `expectedReferrerRebateUsd` / `scalpFeeBps` 时平滑降级）。
  - `VarLighterScalp.tsx`（`#/varlighter/scalp`）：顶卡标题改为按 `feeModel.rebateRate` 动态展示 `当日剥头皮净盈亏（含 130% 返佣）`，脚注展示 `返前 / 预期返`；风控面板 `.vl-note` 展开 `返佣 1.1232 bps（自返 0.6912 + 推荐全返 0.432）= 单边净 -0.2592 bps（往返 -0.5184 bps）`；候选行显示 `返后净 -0.2592 bps（实扣 0.864）`（非 growth 10× 为 `-2.592`）；`byPair` 与 `trades` 正常呈现负净手续费（如 `−$0.01`）与返佣拆项。
  - `VarLighterLive.tsx`（`#/varlighter/ready`）：「Entropy 实际成本与返佣核对」面板指标卡与分账户表更新为 `返后净`、T3 80% + 推荐 50% 拆项与负净费率/负净成本；核对输入提示明确可对照双周自领 80% 或叠加推荐全返 130%。
  - `VarLighterDetail.tsx`（`#/varlighter/detail/<配对>`）：「单边剥头皮回测」优先取 `SymbolView.scalpFeeBps` 并通过 `formatScalpFeeInput` 去除浮点尾零（如 `-0.2592`），`SCALP_FIELDS.feeBps` 放宽至 `[-50, 50]` 且输入框按 `field.min < 0 ? 'text' : 'decimal'` 适配移动端负号键盘；负费率回测结果脚注展示 `每边净返佣 0.2592 基点已计`。
- **浏览器验收**：在本地预览服务 `node scripts/dev-varlighter.ts --port 4745` 上于 `1280×800` 与 `390×844` 双视口实测三页：`#/varlighter/scalp` 正确呈现顶卡 `当日剥头皮净盈亏（含 130% 返佣）`（`+$0.58`，`返前 +$0.47 · 预期返 +$0.11`）、`.vl-note` 自返+推荐全返拆项（`-0.2592 / -0.5184 bps`）、Growth 与 `GOLD` 候选行、`byPair` 负净手续费 `−$0.01` 及 `trades` 新旧行并存；`#/varlighter/ready` 正确呈现两张指标卡 130% 拆项与负净成本、分账户表 `返后净` 副行，切换「Entropy 剥头皮」筛选（HTTP 200）更新至 3 笔剥头皮明细；`#/varlighter/detail/lighter:NVDA|entropy:NVDA` 预填 `-0.2592`（无浮点长尾），提交回测（HTTP 200）并显示 `每边净返佣 0.2592 基点已计`。三页两视口均零整页横向溢出、零内联 `style=`、零 `console.error` / `pageerror` / CSP 报错（排除 dev 预览未挂载的 `/api/host` `/api/update` `/api/read-token` 404）。详情见 [dexspread.md](dexspread.md) 第 60 节与 [2026-12-04-dexspread-entropy-130-rebate.md](reviews/2026-12-04-dexspread-entropy-130-rebate.md)。

## DEX 价差：剥头皮盈利曲线与同步水中回撤面板（v0.177.0，R3，回滚版本 v0.176.0）

- **布局与交互（`ScalpProfitPanel.tsx` / `VarLighterScalp.tsx` / `varlighter-scalp-form.ts` / `svg-plot.tsx` / `svg-plot-geometry.ts` / `varlighter.css`）**：
  - 在 `#/varlighter/scalp` 顶部 4 张汇总卡下方、全局开关面板上方挂载独立组件 `ScalpProfitPanel`，以 15 秒轮询读取 `GET /api/varlighter/scalp/profit`（2 秒 `live.data.totals.trades` 变化且非同帧切档时即时触发刷新）。
  - 扩展 `svg-plot-geometry.ts` 的 `bandPath` 支持可选 `step = true` 正交阶梯闭合面积（不改变既有 `step = false` 调用方），由两张共享 `HoverStore` 的 `SvgPlot` 组成双轨联动图：主图（桌面 `240px` / 窄屏 `200px`）绘制含返佣净盈亏实线+渐变面积、返佣前现金净盈亏虚线及可选叠加毛盈亏点划线；副图（桌面 `110px` / 窄屏 `96px`）绘制向下填充的含返佣水中回撤面积并叠加返前现金回撤虚线；单笔成交自动补 `$0` 起点锚点。
  - 工具栏提供 6 档时间范围（`1 天 / 3 天 / 7 天 / 14 天 / 30 天 / 全部`，默认 `7 天`）、剥头皮配对筛选下拉（`mergeScalpProfitPairs` 自动过滤非 `binance:*|entropy:*` 旧键防 400）、「叠加毛盈亏」复选框及覆盖/降采样提示；下方配 4 张 `.vl-metrics.inset` 区间指标卡（区间净盈亏含返/返前/返佣/毛、区间最大回撤含返/返前与持有中位、胜率与盈亏比/均笔、去 Top5 或单笔最佳与实扣费）。
  - 切换窗口或标的期间通过独立 `cachedView` 保留上一份完整视图并标「切换中…」，不卸载闪跳且新窗口报错时不伪装旧窗口曲线（L089）；旧版服务 404 时立即停止轮询并走 `buildLegacyScalpProfitView` 基于内存最近 50 笔成交降级绘制。全部样式仅使用 `tokens.css` 变量写在 `varlighter.css` 末尾，零内联 `style=`。
- **浏览器验收**：在本地预览服务 `node scripts/dev-varlighter.ts --port 4758`（跨 18 天 18 笔双标的、0%/80%/130% 返佣、阶段回撤与同毫秒合并种子）上完成 `1280×900` 与 `390×844` 双视口实测：默认 `7 天` 展示 14 笔 `+$6.70` / 回撤 `$2.07` / 胜率 `71.4%`（盈亏比 `3.24`）/ 去 Top5 `+$0.45`，双图悬停同步呈现十字线与单点明细；切换 `1 天 / 14 天 / 30 天 / 全部` 全部 HTTP 200，`14 天 / 30 天 / 全部` 呈现「全量逐笔记录始于 …（更早仅含升级前保留样本）」；切换 `SNDK` / `NVDA` 单标的与勾选「叠加毛盈亏」（主图路径 3 → 4 条、图例新增「毛盈亏」）正常；两视口 `scrollWidth <= clientWidth`（`1280px` 宽 `1269.6px`、`390px` 宽 `380px`，KPI 2×2 网格与工具栏 3 行排布清晰）、非 `.svg-plot-tooltip` 内联 `[style]` 数为 `0`、全程 `0` console/pageerror/CSP 报错。详情见 [dexspread.md](dexspread.md) 第 61 节与 [2026-12-05-dexspread-scalp-profit-curve.md](reviews/2026-12-05-dexspread-scalp-profit-curve.md)。

## Aster 接针页（`#/aster-wick`，v0.180.0 / v0.186.0 页面启用，R3，已于 v0.259.0 下线归档）

> `v0.259.0` 起已由下方《CEX 接针页》全面替换，原文档归档至 [docs/archive/aster-wick.md](archive/aster-wick.md)，旧 `#/aster-wick*` 路由回落至默认运行状态页；以下为历史记录。

- **对照与定位**：工作台无同功能页面；沿用本仓库既有 `.vl-page`、`.vl-tabs`、`.vl-sources`、`.panel`、`StateViews.tsx`、`use-live-resource.ts`、`DomainTradeRecovery.tsx`、`EquityChart`（`SvgPlot`）与设计令牌，专属样式写在 `web/src/styles.css` 末尾（`.aw-*`），零内联 `style=` 与 `<script>`。归属左侧「交易中心」工作区，总是显示；未配置账户时展示账户配置向导（`web/src/AsterWickSetup.tsx`），不显示 4 个引擎页签，配置后即时热激活。
- **页面凭据管理与纯函数表单**：向导支持录入专用 Aster 账户（账户地址、API 私钥、可选 signer 核对；账户地址可以是独立钱包，也可以是主钱包名下新开的子账号的地址，v0.186.2 起栏名由「主钱包地址」改为「账户地址」并在提示里写明）及选择「复用现有执行账户（`oil`）」或「独立 Binance 账户」，非 HTTPS 且非本机/Tailscale 访问时显示明文提醒，提交成功后立即清空前端密钥状态；就绪后在「参数与风控」底部展示「账户与凭据管理」卡片（支持空闲态热更换与移除，运行中禁用并给出原因，`config.json` 托管时只读）。地址栏支持 `#/aster-wick`（运行总览）、`#/aster-wick/universe`（选币与挂单网）、`#/aster-wick/settings`（参数与风控）与 `#/aster-wick/history`（流水与收益）；表单校验与确认文案全部抽离在无 DOM 的 `web/src/aster-wick-form.ts`，由 `test/aster-wick.test.ts` 与 `test/aster-wick-setup.test.ts` 覆盖。业务写操作经 `/api/trade-requests/v1/write/aster-wick/*` 发送并带 `requestId` 幂等回执；凭据录入与移除走 `POST /api/aster-wick/setup` / `setup/reset`（不落 `wick_commands`）。
- **本地替身预览与浏览器验收**：`pnpm build:web; node scripts/dev-aster-wick.ts [--port 4739] [--setup]`，不连外网、不用真实密钥。v0.186.0 已在 `--setup --port 4740` 上完成 `1280×900` 与 `390×844` 双视口实测：向导校验不回显私钥、oil/独立切换、提交热激活切入 4 页签、影子运行锁定凭据管理按钮、停止后移除回退向导，两视口零 `[style]`、零横向溢出、全程零 console/pageerror/CSP 报错。详见 [aster-wick.md](aster-wick.md)。

## Apyx 独立监控页（v0.182.0，R2，回滚版本 v0.181.0）

- **对照页面与样式**：工作台无同功能页面；沿用 `.aster-desk` / `.aster-module` 面板体系、`StateViews.tsx`、`use-live-resource.ts` 与 `svg-plot.tsx`，模块样式全部使用 `tokens.css` 变量写在 `web/src/styles.css` 末尾（`.aster-desk .apyx-*`），零内联 `style=` 与 `<script>`（满足页面 CSP）。侧栏登记于「链上」工作区「链上折价套利」之后（`#/apyx`）。
- **页面结构（`web/src/ApyxPage.tsx` / `web/src/ApyxCharts.tsx` / `web/src/apyx-form.ts`）**：
  - 顶部页头、5 枚数据源健康胶囊（`ETH RPC`、`预言机`、`Morpho`、`STRC`、`历史库`）与带 10 秒单飞冷却的「立即刷新」按钮（`POST /api/apyx/refresh`，纳入 `web/src/api.ts` 只读查询白名单，组件卸载自动中止在途请求）；
  - 4 张核心 KPI 卡（`apxUSD / Capped CR` 脱锚比与区间标签、`apxUSD 现货 / 链上 CR`、`apyUSD / 金库净值` 与隐含价、Morpho 0% 闪电贷上限与峰值利用率）；
  - 3 视角 × 5 区间（`24h / 7天 / 30天 / 90天 / 全部`）`SvgPlot` 历史趋势图（核心比率含参考线与折价警示带、Chainlink Capped CR 阶梯线与价格对照、Morpho 利用率与借款年化）；按窗口跨度动态计算采样断线阈值（避免长窗口 720 点抽稀误断线），固定窗口左边界钳制至 `history.from`；
  - 协议发行/预言机与脱锚比率矩阵双栏、Curve 两池余额与 `10k / 100k / 500k` 买卖滑点分档表（明确标明买投 `quote`、卖换 `quote`，单档 revert 降级展示「不可用」）、Morpho Blue 借贷池表（>90% 利用率红标、GraphQL 故障展示「链上兜底」）、STRC 多所永续对照表与折叠主网合约清单。
- **浏览器验收**：在本地离线替身预览 `node scripts/dev-apyx.ts --port 4739` 完成 `1280×800` 与 `390×844` 双视口实测，核验全部 7 个区块、三组图表与五档区间切换、悬停 tooltip、Curve `500.0k` 不可用标识、Morpho `99.09%` 利用率、双击刷新冷却与折叠合约清单；两视口均零横向溢出、非 tooltip 内联 `[style]` 为 `0`、零 console/pageerror/CSP 报错。详情见 [apyx.md](apyx.md) 与 [2026-12-05-apyx.md](reviews/2026-12-05-apyx.md)。

## Apyx CoW Swap 实盘执行页（`#/apyx/trade`、`/wallet`、`/history`，v0.185.0，R3，回滚版本 v0.184.1）

- **四页签工作台**：在原 `#/apyx` 页头下新增四枚导航页签（`行情监控`、`CoW 执行与对冲`、`热钱包与授权`、`成交记录`），沿用 `.aster-desk .apyx-*` 样式体系与 `tokens.css` 变量（含 `.apyx-panel .vl-note`），零内联样式与脚本；顶部挂接 `DomainTradeRecovery`（`domain='apyx'`）呈现中断或待核对的编号写操作。
- **监控页增强**：主 KPI 与协议卡常驻展示 24/7「实时理论 CR」（$\beta=0.80$）、`apxUSD / 实时理论 CR` 折价与 STRC 相对预言机涨跌幅；当 `cappedCrAtCap` 为真时提示官方 CR 已受 1.00 封顶约束；STRC 源支持显示 `Hyperliquid 公开` 回落标签。
- **执行、钱包与历史页签（`web/src/ApyxTradeTab.tsx` / `ApyxWalletTab.tsx` / `ApyxHistoryTab.tsx` / `apyx-exec-form.ts`）**：
  - 表单转换、参数硬边界校验（折价 `>= 8%`、跨字段取整对齐后端）、实盘启动阻断项与二次确认文案全部抽离至无 DOM 的 `apyx-exec-form.ts`；
  - 全部写操作经 `submitDomainTrade('apyx', ...)` 与 `useDialogGuard` 保护，支持确认弹窗后全字段复核、保存参数并发编辑保护（L089）、`paused` 态「停止会话」、`stop` 态直读服务端最新状态校验以及 `ApyxHistoryTab` 切换筛选 `AbortController` 取消旧请求。
  - 本地离线替身预览：`pnpm build:web; node scripts/dev-apyx.ts --port 4739`（内置虚拟主网 RPC、CoW 与 Binance 替身，不连外网、不用真实密钥）。

## 全站页面提速与后端只读热路径优化（v0.186.1，R2，回滚版本 v0.186.0）

承接 `v0.183.1` / `v0.185.1` Var 标的筛选优化经验，由 4 条无文件冲突并行战线统一合入，全面降低全站首屏/切页脚本体积、接口往返载荷与后端重复 SQLite/聚合开销；不改动实盘下单执行、风控状态机、凭据鉴权与数据库表列定义。

- **DEX 价差全链路提速（`#/varlighter`）**：`VarLighterPage` 主分块由 `368.98 kB` 降至 `48.30 kB`（gzip `16.98 kB`，降幅 `86.9%`），7 个子页签按需懒加载、4 个独立页签去瀑布并行挂载且后台 `/state` 降至 30s；领先测速消除 1s 刷盘击穿 30s 存储摘要并以 `?compact=1` + `catalogVersion` 复用合约目录（常规载荷缩减 `54.6%`）；服务端为平仓统计、Entropy 成交切片与事件索引增加版本化只读缓存。详见 [dexspread.md](dexspread.md) 与 [2026-12-06-perf-varlighter.md](reviews/2026-12-06-perf-varlighter.md)。
- **多页前端拆包、图标合包与资源上限扩容**：抽离 `web/src/trading-shared.tsx` 切断海力士/金油/原生跨所对原油页的静态耦合，`OilPage` 主块降至 `27.73 kB`；为原油、海力士、原生跨所、期权（隔离 `OptionsRfq` + `crypto`）、合约监控（14 个折叠工具/图表子块）及资产页（连接/导入）补齐按需懒加载；`web/vite.config.ts` 新增 `vendor-icons`（`17.09 kB`）合并零碎 `lucide-react` 图标块，`src/web-assets.ts` 将 `MAX_ASSETS` 由 `96` 扩至 `192`（四路合入终版共 `104` 个资产文件，预留 88 个余量）。详见 [2026-12-06-perf-web-bundles.md](reviews/2026-12-06-perf-web-bundles.md)。
- **后端只读缓存与 SQLite 热路径**：修复 `/api/apyx/history` 时间戳漂移导致 `ReadViewCache` 204 失效的问题并缓存 5 档区间查询；严守红线（排除实盘持仓、盘口、下单预览、Apyx CoW 执行、Aster 接针凭据配置及飞书机器人状态）扩充 `displayGets` 的 204 / `READ_BASE` 增量协商覆盖；为 `MevStore`/`MevEngine` 与 `WickStore` 补齐 SQLite 语句预编译与写版本号缓存，`AsterWickPage` 仅在就绪且位于概览页签（`state !== null && tab === 'overview'`）订阅 `/telemetry?hours=24`。详见 [apyx.md](apyx.md)、[mev.md](mev.md)、[aster-wick.md](aster-wick.md) 与 [2026-12-06-perf-backend-cache.md](reviews/2026-12-06-perf-backend-cache.md)。
- **公开/纸面页 `retain` 切页复用与 `memo` 隔离 2s 重绘**：为 `ApyxPage`（监控与历史）、`OptionsIv`、`NewsPage`、`MonitorMoves` 与 `FundingBookPage` 5 处公开/纸面读路径启用 `useLiveResource` `retain` 复用（含模块停用、`generation` 换代、401/403/404/423、写后一致及防时钟回拨失效守卫，严禁触碰 `execLive`/实盘持仓/盘口）；引入页面隐藏停表的 `useCoarseNow` 修复 `AssetPositions` `memo` 击穿，并对 7 处非交易台展示组件补齐 `memo` 隔离 `App` 每 2s `/api/shell` 心跳重绘。详见 [2026-12-06-perf-web-retain-memo.md](reviews/2026-12-06-perf-web-retain-memo.md)。
- **回滚**：`sudo bash install.sh --version v0.186.0`（无配置与数据库表结构迁移，新增只读索引完全向后兼容）。

## Apyx 飞书监控面板（`#/apyx`，v0.188.0，R2，回滚版本 v0.187.0）

- **布局与交互（`web/src/ApyxAlertsPanel.tsx` / `web/src/apyx-alerts-form.ts` / `web/src/ApyxPage.tsx` / `web/src/styles.css`）**：
  - 在 `#/apyx` 页头状态胶囊条新增「飞书监控」（未开启 / 已开启 / 扫描异常），并在「行情监控」页签顶部挂载折叠面板 `<details className="apyx-details apyx-alerts-panel">`（未展开不轮询）；沿用 `.apyx-form-grid`、`.apyx-field`、`.apyx-pill` 与 `tokens.css` 变量，零内联 `style=`。
  - 表单转换与边界校验全部抽离至无 DOM 的 `apyx-alerts-form.ts`（直接复用后端 `APYX_ALERT_BOUNDS`）；草稿严格绑定 `baseRevision` 乐观锁（L089），后台 15 秒轮询不覆盖未保存编辑，保存后 `alerts.commit(updated)` 立即淘汰旧读取并刷新页头胶囊，409 冲突展示「载入最新设置」按钮；支持「发送测试飞书」、Curve 砸盘扫描状态胶囊条及最近 20 条（库内 100 条）触发历史表。
- **浏览器验收**：在本地离线替身预览 `node scripts/dev-apyx.ts --port 4749` 上完成 `1280×800` 与 `390×844` 双视口实测：核验初始未开启胶囊、展开面板 3 开关 + 12 参数 + 2 条预置历史、非法阈值（5m < 单笔）拦截与撤销、启用保存后胶囊切为「已开启」且自动评估入队 4 条实时预警、测试飞书发送成功以及 390px 宽单列表单与历史表容器内横向滚动；两视口均零整页横向溢出、零内联 `[style]`、零 console/pageerror/CSP 报错。详情见 [apyx.md](apyx.md) 第 7 节。

## Apyx ERC-1271 代理金库（冷热分权）前端接入（接续 `## Apyx CoW Swap 实盘执行页`，R3，回滚版本 v0.193.0）

- **改动范围与对照体系**：基于既有 Apyx 四页签工作台（`web/src/ApyxPage.tsx`、`ApyxWalletTab.tsx`、`ApyxTradeTab.tsx`、`ApyxHistoryTab.tsx`、`apyx-exec-form.ts`、`DomainTradeRecovery.tsx`），延续 `.aster-desk .apyx-*` 样式体系与 `tokens.css` 设计令牌（`web/src/styles.css` 末尾追加 `.apyx-code-block`、`.apyx-vault-emg-grid`、`.apyx-danger-zone` 等类），零内联 `style=` 与 `<script>`；`DomainTradeRecovery.tsx` 补齐 `'vault-emergency-pause'` 与 `'vault-invalidate'` 中文回执名称映射，`ApyxHistoryTab.tsx` 修正复合游标 `.` 分隔符并区分显示 `Vault` / `EOA` 模式标签。
- **冷热分权页面与 Calldata 生成器（`ApyxWalletTab.tsx` / `apyx-exec-form.ts`）**：
  - 未配置时默认推荐「ERC-1271 代理金库（冷热分权）」，支持切换至「传统 EOA 热钱包（兼容模式）」，录入 `vaultAddress`、`operatorPrivateKey`（password 不回显）、可选 `expectedOwner` 与自定义主网 RPC，明确提示服务器仅存储 Operator 私钥、不接触冷钱包 Owner 私钥；
  - 已配置 Vault 模式区分展示 `Vault 金库地址`、`冷钱包 Owner`（含非零 `pendingOwner` 提示）、链上/本地 `Operator` 一致性、`paused`、`orderEpoch`、`ApyxCowVault` 链上护栏参数（`GuardConfig` 完整保留 8 位小数，开启卖单时强制校验 `ownerMinSellPrice > ownerMaxBuyPrice` 及 `minSellCrRatioBps > 10000 - minBuyDiscountBps`）、**Vault 金库持有资产/Relayer 授权**与 **Operator ETH Gas/Nonce** 维度，并完全禁用热钱包 `approve` 按钮（改为「Vault 模式下授权由冷钱包 Owner 独占管理」提示）；
  - 内置纯只读「冷钱包 Owner / Safe 操作 Calldata 生成器」（调 `POST /api/apyx/exec/vault/owner-calldata`，覆盖 `deploy`、`approveRelayer`、`revokeRelayerApprovals`、`setGuardConfig`、`setOperator`、`pause`、`unpause`、`bumpOrderEpoch`、`withdrawToken`、`rescueERC20`、`transferOwnership`、`acceptOwnership`、`cancelOwnershipTransfer`、`withdrawETH`），生成 `{ to, value, data, summary }` 与一键复制；下方展示 Operator 链上风控交易回执表 `recentVaultTxs`（按规范块哈希核实，L213）。
- **执行台、二次确认与紧急处置（`ApyxTradeTab.tsx` / `apyx-exec-form.ts`）**：
  - `validateConfigDraft` 与输入标签同步允许 `minEthGas = 0`（零 Gas 纯短有效期模式）；档位预演表增加 `vaultAllowed` / `vaultBlockReason` 链上拦截展示；
  - `liveStartBlocker` 核验 Vault 字节码、Operator 一致、`!paused`、`v.oracleValid === true`、Vault USDC 余额与 Relayer 授权、至少 1 个启用档位满足护栏及 `minEthGas > 0` 时 Operator ETH；二次确认弹窗完整列出 `Vault 金库地址`、`冷钱包 Owner`、`代理 Operator`、Binance 账户与链上护栏摘要，并在确认返回后防漂移复核；
  - 紧急处置区新增经 `submitDomainTrade` + `useDialogGuard` 保护、确认后复核 `orderEpoch`/`activeVaultUids` 且按新 txHash/新 Epoch 收敛 `accepts` 的「链上作废活动挂单（严格过滤 `mode === 'live'` 且 `<= 50` 笔）/ 递增 Epoch」与「链上锁定金库 (`emergencyPause`)」（含 Owner 调 `unpause()` 不可逆警示）。
- **离线替身与浏览器双视口验收**：升级 `scripts/dev-apyx.ts` 支持模拟 ERC-1271 Vault 字节码、`getVaultState()`、档位护栏拦截、链上 `invalidateCowOrders`/`bumpOrderEpoch`/`emergencyPause` 与历史明细；在 `node scripts/dev-apyx.ts --port 4748` 与 `--port 4749 --unconfigured` 上完成 `1280×800` 与 `390×844` 双视口实测（含未配置切换录入、Owner Calldata 生成与跨边拦截、实盘启动确认、链上作废/递增 Epoch/锁定金库回执、历史展开），两视口零横向溢出、零非图表有效内联 `style`、零 CSP/pageerror 报错；无 DOM 表单测试见 `test/apyx-page.test.ts`（9/9 全过，`pnpm check`、`pnpm build:web` 及 6 个 Apyx 测试套件 57/57 全过）。
- **回滚版本**：**`v0.193.0`**（当前分支基线提交 `bc5c2c55`，`sudo bash install.sh --version v0.193.0`；回退前先停机并由冷钱包/Operator 结清在途 CoW 挂单与 Binance 仓位，详情见 [apyx.md](apyx.md)）。

## 私钥录入页识别 Tailscale 加密链路（v0.194.1，R2，回滚版本 v0.194.0）

- **统一判定（`web/src/page-transport.ts`）**：把 `ApyxWalletTab.tsx`、`mev-form.ts` 与 `aster-wick-form.ts` 各自维护的明文 HTTP 提醒判定合并到无 DOM 纯函数 `insecurePage`（由 `apyx-exec-form.ts`、`mev-form.ts`、`aster-wick-form.ts` 复用重导出）。除 `https:` 与本机回环（`localhost`、`127.0.0.0/8`、`[::1]`）外，同步识别 Tailscale WireGuard 加密地址（IPv4 `100.64.0.0/10`、IPv6 `fd7a:115c:a1e0::/48`、MagicDNS `*.ts.net`），不再在通过 Tailscale 打开页面时误弹明文 HTTP 警告；普通局域网明文地址（如 `10.0.0.5`、`192.168.x.x`）、网段外公网 IP 与畸形/伪造主机名继续保留提醒。本次范围聚焦收敛此前已有动态明文警告的 3 处页面（Apyx 钱包录入、MEV 启用/换节点、Aster 接针凭据录入）；其余原无动态明文告警的凭据表单（`VarLighterLive.tsx`、`AssetConnections.tsx`、`MonitorVariationalSession.tsx` 及 Apyx 更换主网 RPC 框）保持原样，不纳入本批变更。
- **验证与回滚**：单元测试见 `web/test/page-transport.test.mjs`、`web/test/mev-form.test.mjs`、`test/apyx-page.test.ts`、`test/aster-wick-setup.test.ts`；本地替身 `scripts/dev-apyx.ts --port 4749 --unconfigured` 已在 1280×800 与 390×844 双视口核验；仅改前端判定，不改后端、配置与数据格式，回滚版本 `v0.194.0`。

## Apyx 代理金库一键部署向导与极简冷钱包操作台（`#/apyx/wallet`，v0.196.0，R3，回滚版本 v0.195.0）

- **改动范围与设计目标**：针对原有 `#/apyx/wallet` 14 项原始 Calldata 下拉框与 9 项底层护栏输入门槛过高的问题，拆分为 `web/src/ApyxVaultDeployWizard.tsx`（3 步极简一键部署向导）、`web/src/ApyxVaultOwnerPanel.tsx`（极简冷钱包 Owner 操作台）与零依赖浏览器钱包适配器 `web/src/eth-browser-wallet.ts`，同步精简重构 `web/src/ApyxWalletTab.tsx`，更新 `web/src/apyx-exec-form.ts`、`web/src/ApyxPage.tsx`（页头 `Vault 待部署 / 部署中` 胶囊）、`web/src/DomainTradeRecovery.tsx`（`'vault-deploy': '一键部署金库'`）、`web/src/styles.css` 与 `scripts/dev-apyx.ts`（支持动态 `CREATE` 部署模拟）。全部复用 `tokens.css` 与 `.aster-desk .apyx-*` 令牌，零内联 `style=`、零 `<script>`、零 `<img>`（严守站内 `img-src 'self'` CSP，不渲染 EIP-6963 `info.icon`），同步复用 `insecurePage` 识别 Tailscale 加密链路。
- **3 步极简一键部署向导（`ApyxVaultDeployWizard.tsx`）**：
  - 未配置默认进入「一键部署新金库（推荐）」（保留「绑定已有金库」与「传统 EOA 热钱包」页签兼容）：第 1 步仅填冷钱包 Owner 地址（支持从已连浏览器钱包一键读取）与 Operator 代理热私钥（支持 WebCrypto `getRandomValues` + `secp256k1` 域校验一键本地生成并在提交后清空），9 项安全默认护栏与自定义 RPC 折叠进高级区；
  - 第 2/3 步展示 Operator 地址复制、ETH 余额与预估部署上限、护栏摘要及 5 秒自动核验进度：支持「一键部署 ApyxCowVault」（`submitDomainTrade('apyx', 'vault-deploy')` + `useDialogGuard` 全字段防漂移复核 + 5 分钟同 Nonce 加价 25% 重发）与备选「用浏览器钱包直接部署」（`to: null` 广播 → 持久化 `contractAddress` → 5×3s 退避重试 `/vault/stage/adopt`，切页后可一键「核验并接入合约 / 重查回执并接入」），多钱包自动展示 `.apyx-wallet-select` 下拉选择器。
- **极简冷钱包 Owner 操作台（`ApyxVaultOwnerPanel.tsx` / `eth-browser-wallet.ts`）**：
  - 顶部展示「开跑前 3 步检查清单」（合约就绪 → 转入 USDC → 授权 CoW，全部完成后收拢为「前往执行台开跑」绿条）；若合约处于 `paused = true` 态则在顶部弹出醒目一键 `unpause` 解锁卡片；
  - 集成 EIP-6963 + `window.ethereum` 浏览器钱包连接条（自动校验以太坊主网 `0x1` 与 Owner 匹配，一键切主网）与 **Safe Transaction Builder v1.0 JSON** 一键下载/复制双通道；
  - 高频操作提炼为 3 张人类可读卡片（授权 CoW Relayer 支持 USDC / apxUSD 完整精度余额预设与一键撤销全部、向金库转入 USDC、提取金库 USDC / apxUSD / 滞留 ETH 支持一键提取全部或人类可读小数）；
  - 原有完整 14 项底层管理与 Calldata 生成器收进底部 `<details>` 折叠区，按 `advDraftSeqRef` 严控改参清空旧载荷与防异步旧响应覆写，并在未读到 Owner、空 `pendingOwner` 接管或高级部署冷热地址冲突时按失败默认拒绝禁用直签；回执跟踪条按 `vaultAddress` 作用域隔离且支持「立即查回执」与即时中止轮询的「关闭跟踪」。
- **验收与回滚**：无 DOM 表单与 `eth-browser-wallet.ts` 单元测试见 `test/apyx-page.test.ts`；在本地离线替身 `scripts/dev-apyx.ts`（`4749 --unconfigured` 与 `4748`）完成 `1280×800` 与 `390×844` 双视口真实 Chromium 验收（涵盖生成私钥 → 暂存 → 一键部署 → 自动转正、EIP-6963 切主网 + 3 笔直签 + Safe JSON + P0 改参清载荷 + P1 `acceptOwnership` 保护 + `emergencyPause` 后醒目 `unpause` 解锁条），零报错、零 CSP 违规、零内联样式、零横向溢出；回滚版本 **`v0.195.0`**（`d109ffd9`，`sudo bash install.sh --version v0.195.0`）。

## Apyx CoW 买单临期重叠接力展示与校验（`#/apyx/trade`，v0.197.0，R3，回滚版本 v0.196.3）

- **改动范围（`web/src/ApyxTradeTab.tsx`、`web/src/apyx-exec-form.ts`）**：同步后端买单临期重叠接力（方案 B，详见 [apyx.md](apyx.md) 第 8.10 节），将「到期前接力提前量」输入标签与无 DOM 校验 `validateConfigDraft` 放宽至 `10–120s`（仍要求 `< orderTtlSec - 30`）；在 KPI 卡片小字区分展示常态「临期重叠接力 0 空档 · 改价撤单等待最终链核验」与重叠/待最终化期「临期接力/待最终化 N 笔（毛名义 $X）」；梯队预演表头同步为「提前 Xs 接力（0 空档）」，「当前 CoW 挂单」列按 `(validTo DESC, createdAt DESC)` 展示最新主力单并以既有 `.apyx-cell-sub` 展示「接力旧单 · 状态 UID」，零新增 CSS 与内联样式。
- **验收与回滚**：无 DOM 前后端边界一致性测试见 `test/apyx-page.test.ts`；本地离线替身 `scripts/dev-apyx.ts` 完成 `1280×800` 与 `390×844` 双视口验收（核验默认值 `30`、`9` 拦截、`15` 保存生效并即时刷新表头、零溢出、零 `[style]`、零 console/CSP 报错）；回滚版本 **`v0.196.3`**（`4edfa654`；若已保存 `refreshLeadSec < 20`，降级前先改回 `20–120`）。

## Apyx 金库的冷钱包确认与 Safe 导出

冷钱包操作台从用户本机导入或确认的金库身份记录（`VaultBinding` 6 元组）取得金库、Owner、Operator、运行代码哈希与自定义 EIP-712 域。本机仅保存公开身份参数，不含任何私钥。用户更换浏览器或清除记录后，可通过粘贴/上传私有仓导出的 `profile.json` 或手工核对恢复本机绑定。页面按本机核对的公开地址、通用金库固定 ABI 与用户输入构造调用数据，交易确认框列出角色、静态护栏和收款目标，服务端返回的目标、`value` 和 `calldata` 均须与本机结果逐字节一致。

直接签名和 Safe 导出共用本机交易。浏览器发现钱包节点时以 `{ from: pin.owner }` 独立读取主网运行代码哈希、协议域、交易对、自定义 EIP-712 域、角色、暂停状态及当前授权额度。非零调额使用三参 `approveRelayer(token, expectedAllowance, amount)` 并展示旧额度和新额度。资金增加操作需要完整的当前金库身份；Operator 已被冷钱包撤权（`stateReadUnauthorized`）但运行代码哈希仍核验通过时，页面继续开放撤权、停机与提资等恢复操作，交由冷钱包在浏览器独立复核后签名。

## Apyx apyUSD 单块循环贷页签（`#/apyx/flash-loop`，v0.198.0，R3，回滚版本 v0.197.1）

- **改动范围与样式体系**：在既有 Apyx 四页签工作台新增第 5 页签「apyUSD 循环贷」（`web/src/ApyxFlashLoopTab.tsx` 懒加载、`web/src/apyx-flash-loop-form.ts` 无 DOM 纯校验、`web/src/ApyxPage.tsx`、`web/src/apyx-exec-form.ts`、`web/src/route-parse.ts`、`web/src/DomainTradeRecovery.tsx` 补齐 10 项 `fl-*` 中文回执、`web/src/eth-browser-wallet.ts` 扩展可选 `namespace` 隔离两套金库部署与回执跟踪、`web/src/styles.css` 末尾追加 `.aster-desk .apyx-fl-*` 令牌样式、`scripts/dev-apyx.ts` 接入离线替身模拟）。全部沿用 `tokens.css` 变量与 `.aster-desk .apyx-*` 体系，零内联 `style=`、零 `<script>`、零 `<img>`，浏览器包零字节码/Node 模块泄漏，原有四页签零回归。
- **核心交互与安全边界**：
  - **4 格实况 KPI + 连接胶囊**：展示 Morpho 抵押/负债/实时 LTV 与健康因子、官方/理论 CR 与周末钳制后真实安全 LTV 上限、WS `newHeads` 块监听状态、多 Builder 扇出与 Binance `STRCUSDT` L205 隔离状态；
  - **未配置向导 & 冷钱包操作台**：支持一键部署 `ApyxFlashLoopVault`（WebCrypto 生成热私钥、EIP-6963 浏览器钱包直签部署、5 分钟同 Nonce 加价重发与 `stage/adopt` 恢复、复用 `insecurePage` 识别 Tailscale）与绑定已有金库；已配置态提供受控展开的冷钱包操作台（6 张高频直签+Safe JSON 卡覆盖转入 USDC、提取代币/ETH、ParaSwap/Pendle 路由开关、危机逃生 `ownerDeLoop`、`ownerStartUnlock` 3–20 天费率说明与 `ownerClaimUnlock` + 18 项折叠高级工具），其中 `ownerDeLoop` 明确标示 `0 = 零还债仅撤押` 并在有负债或未读到链上借债份额（`ps === null`）时 fail-closed 硬拦截，所有快捷卡改参即时清空过期 `exportedCall`；HTTP/WS RPC 局部更新仅提交变动项、清除需显式勾选才发 `null`；
  - **三路比价与执行控制**：实时并行比价 ParaSwap V6.2 / Pendle V4 / Direct Curve（展示净产出与胜出路线）；全部写操作走 `submitDomainTrade('apyx', 'fl-*')` + `useDialogGuard` 确认后重拉 `/state` 防漂移复核与权威 `cur` 基线 `accepts`；`handleManualDeLoop` 与后端 `hasLiveToClose` 1:1 同步并在观察模式未读到链上仓位时 fail-closed、观察语义严格固定传 `confirmWallet: 'observe'`；配置表单移除 `wsRpcUrl` 仅保留纯净源站 `builderEndpoints`、L089 乐观锁防旧 GET 倒灌，并内置「重置连续回滚熔断」（`fl-reset-reverts`）与 `UnlockReceipt` 凭证追踪表。
- **双视口浏览器验收与回滚**：无 DOM 单测见 `test/apyx-flash-loop-page.test.ts`；在本地离线替身 `scripts/dev-apyx.ts`（`4758` 已配置与 `4759 --unconfigured`）完成真实 Chromium `1280×800` 与 `390×844` 双视口实测，核验 5 页签切换、开仓 ParaSwap 胜出与平仓 Pendle 胜出、真实 `3/3 Builder 受理` 与 `2/3 Builder 受理（1 传输未知）` 徽标、`ownerDeLoop` 零还债提示与 Safe JSON 导出、`UnlockReceipt` `#42/#43` 追踪、既有监控/CoW 页签零回归及未配置生成私钥暂存进第 2 步待部署；两服务两视口均零整页横向溢出、零 `[style]`、零 `<img>`、零 console/pageerror/CSP 报错。**回滚版本**：**`v0.197.1`**（`dc2e2884`，`sudo bash install.sh --version v0.197.1`）。

## Apyx 通用无特征金库与 `profile.json` 导入（`#/apyx/wallet`，v0.199.0，R3，回滚版本 v0.198.1）

- **改动范围与设计目标**：彻底移除公开仓内置的 `ApyxVaultDeployWizard.tsx` 一键部署向导与 `ApyxCowVault` 合约字节码（首页延迟分包 `apyx-vault-intent` 降至零字节码、严禁包含 `ApyxCowVault` 字样），保留「绑定通用金库」与「传统 EOA 热钱包」双模式，复用既有 `tokens.css` 与 `.aster-desk .apyx-*` 样式体系，零内联 `style=`、零外部图片与脚本。
- **`profile.json` 安全导入与本机 6 元组固定（`web/src/ApyxWalletTab.tsx`、`web/src/apyx-vault-binding.ts`、`web/src/apyx-exec-form.ts`）**：
  - 未配置页与已配置页本地确认卡片均支持粘贴或选择私有仓离线工具导出的 `profile.json` 自动回填 `vaultAddress`、`expectedOwner`、`expectedCodeHash`、`domainName`、`domainVersion`；解析器内置 64 KB 体积上限、最大 16 层嵌套限制及 10 项私钥/助记词敏感键拒收（防误传密钥文件），切档导入时同步清空或覆写 `expectedOwner` 防串用旧地址。
  - 绑定成功自动写入 `tp:apyx:vault-binding:v2` 6 元组；仅恢复模式留空 Operator 保存后仍保留核对卡片并提示补填 Operator（完整固定后提供「重设本机核对」入口）；移除未核验的金库地址裸复制按钮（入金地址统一经 `copyFundingAddress` 复核后复制）；清空/解绑钱包同步清除本机固定记录。
- **冷钱包操作台与执行台对齐（`web/src/ApyxVaultOwnerPanel.tsx`、`web/src/ApyxTradeTab.tsx`）**：
  - Owner 操作台缩减为 13 项通用无特征动作（无 `deploy`）与 4 项静态护栏（`maxBuyPriceRaw`、`minSellPriceRaw`、`maxOrderDuration`、`allowSellOrders`），`stateReadUnauthorized` 下支持由钱包节点核实 `onchainPendingOwner` 后直签 `acceptOwnership`；Safe JSON 批次名统一中性化为 `Vault · ...`，交易页标签中性化为 `Vault.invalidateOrders` / `Vault.emergencyPause` / `Vault.bumpOrderEpoch`，并完整保留 `v0.197.0` 买单 `refreshLeadSec`（10–120s）临期重叠接力展示。
- **验收与回滚**：无 DOM 表单、6 元组固定与浏览器节点复核单测见 `test/apyx-page.test.ts`，首页分包与零 `ApyxCowVault` 产物断言见 `web/browser/loading.test.mjs`；实机 Chromium 验收已于 `scripts/dev-apyx.ts --port 4748` 完成 `1280×800` 与 `390×844` 双视口实测（核验未固定拦截、粘贴示例 `profile.json` 回填 6 元组并解锁跨页持久固定、三参 `approveRelayer(address,uint256,uint256)` 本机/服务端逐字节一致与中性 `Vault · approveRelayer` Safe JSON、高级区 13 动作/无 `deploy`/4 项静态护栏、`#/apyx/trade` 接力提前量与中性紧急标签，两视口零横向溢出、零内联 `[style]`、零 console/pageerror/CSP 报错）；回滚版本 **`v0.198.1`**（`049b837e`）。

## Apyx 双引擎重启自动恢复状态提示（`#/apyx/trade` 与 `#/apyx/flash-loop`，v0.202.0，R3，回滚版本 v0.201.1）

- **改动范围（`web/src/ApyxPage.tsx`、`web/src/ApyxTradeTab.tsx`、`web/src/ApyxFlashLoopTab.tsx`）**：在 Apyx 顶栏健康条为处于 `autoResume.state === 'pending'` 的执行面展示 `.apyx-pill.warn` 胶囊（「恢复核验中」/「循环贷恢复核验中」），在「CoW 执行与对冲」与「apyUSD 循环贷」页签顶部告警区复用既有 `<Callout>` 展示 `pending`（带「取消自动恢复」按钮调用 `POST /api/apyx/{exec,flash-loop}/cancel-auto-resume`，遇到 `409 already_resumed` 立即刷新同步真实运行态）、`resumed` 与 `blocked`（支持按时间戳 `dismissedAutoResumeAt` 关闭）提示；`ApyxTradeTab` 接入 `onCommit={execLive.commit}` 与独立 `cancelingAutoResume` 状态防 L089 倒灌与按钮文案串扰，零新增 CSS、零内联 `style=`。**回滚版本**：**`v0.201.1`**（`3f45dc7b`）。

## Apyx 循环贷通用无特征金库与 `profile.json` 导入（`#/apyx/flash-loop`，v0.202.0，R3，回滚版本 v0.201.1）

- **改动范围与设计目标**：对齐 `#/apyx/wallet` 的方案 A 隐私拆分，从 `#/apyx/flash-loop` 移除一键部署向导、旧 `ApyxFlashLoopVault` 合约名与字节码（新增独立模块 `web/src/ApyxLoopVaultPanel.tsx`、`web/src/apyx-flash-loop-binding.ts` 与动态懒加载分包 `web/src/apyx-flash-loop-intent.ts`，精简 `web/src/ApyxFlashLoopTab.tsx` 与 `web/src/apyx-flash-loop-form.ts`，同步清理 `web/src/ApyxPage.tsx` 的 `wallet.setup` 胶囊与 `web/src/DomainTradeRecovery.tsx` 的 `'fl-vault-deploy'`）。构建产物经 `web/browser/loading.test.mjs` 门禁校验：首页绝不加载 `apyx-flash-loop-intent` 分包，且全部 `web/dist/*.js` 零旧合约标识泄漏；零内联 `style=`、零 `<script>`、零 `<img>`。
- **`profile.json` 安全导入与本机 5 元组固定**：未配置绑定表单与已配置冷钱包操作台均支持上传或粘贴私有仓离线工具导出的 `profile.json` 自动回填 `vaultAddress`、`expectedOwner`、`expectedCodeHash`、`marketId`（内置 64 KB 上限、深度 ≤ 16 与 10 项私钥/助记词键拒收，且强校验 `marketId` 匹配 `apyUSD/USDC` 池）；绑定后写入 `tp:apyx:flash-loop-binding:v2` 本机 5 元组，入金地址复制统一经 `copyFundingAddress` 校验本机固定且非暂停/已验指纹。
- **冷钱包操作台、比价路由与 `UnlockReceipt` 对齐**：高频卡片收敛为 5 张核心操作（转入 USDC、单路由白名单开关 `setRouter`、提取代币/ETH、`ownerDeLoop` 危机逃生带最新报价一键回填、`ownerWithdrawCollateral` 配合外部解锁说明），底部 `<details>` 提供完整 17 项通用动作与 7 项静态护栏编辑；每次浏览器直签与 Safe JSON 导出（中性化为 `Vault · <action>` / `vault-<slug>-safe.json`）均通过懒加载的 `verifyFlashLoopVaultIntent` 逐字节核对本地编码结果，并以 `{ from: pin.owner }` 独立直连钱包节点核验代码指纹与角色；三路实时比价中 `Direct` 标为「只读参考」，路由偏好仅可选自动双路 / ParaSwap V6.2 / Pendle V4；`UnlockReceipt` 区域保留只读追踪与外部解锁指引。
- **验收与回滚**：实机 Chromium 验收已于 `scripts/dev-apyx.ts --port 4768`（已配置）与 `--port 4769 --unconfigured`（未配置）完成 `1280×800` 与 `390×844` 双视口实测（核验 `#/apyx/flash-loop` 与 `#/apyx/trade` 零 console/pageerror/CSP 报错、零非图表 `[style]`、零 `ApyxFlashLoopVault` 与一键部署残余、Direct 只读参考口径、未固定门禁 → 粘贴示例 `profile.json` 固定 5 元组与「重设本机核对」、卡片 3 `setRouter` 逐字节核对与中性 `Vault · setRouter` Safe JSON、卡片 4 `ownerDeLoop` 带入最新平仓报价、卡片 5 `ownerWithdrawCollateral`、高级抽屉完整 17 项动作与未配置模式 `profile.json` 解析回填，双视口均无横向溢出）；**回滚版本**：**`v0.201.1`**（`3f45dc7b`）。

## DEX 价差：返佣对账凭证面板（`#/varlighter/ready`，#142，R3，回滚版本 v0.202.0）

- 实盘准备页「Entropy 实际成本与返佣核对」下方新增「返佣对账凭证」面板（`web/src/varlighter/VarLighterRebateLedger.tsx`），表单转换、查询串与导出放在无 DOM 的 `web/src/varlighter/varlighter-rebate-form.ts`，由 `web/test/varlighter-rebate-form.test.mjs` 覆盖；样式在 `varlighter.css` 末尾的 `.vl-rebate-*`，只用设计令牌，1100px 以下两来源改单列，650px 以下表单单列。
- 页面只提交录入原文，金额、换算、差额与状态全部取自后端（[varlighter.md](varlighter.md) 第 14 节）。原面板的「实领 HYPE / 领币时单价」保留为不保存的临时试算。
- 导出 JSON 是单期详情：原文金额、原始币种、领币价与价格时刻、交易时 HYPE 价、全部修订历史。
- 写入应答里的视图直接用于页面（同一路径用 `resource.commit`，切到新期次时先显示应答视图、再由新路径的首次读取接上），不再写后额外刷新。写请求发出时锁定账户与代次，应答回来时页面已切到别的账户或代次就只提示、不切换（`rebateWriteOutcome`，有单元测试）。
- 期次列表每页 60 期，更早的用「更早的结算期」翻页、「回到最新」返回。
- 稳定选择器：面板根 `section[aria-label="返佣对账凭证"]`；账户切换 `[role=group][aria-label="对账账户"] button`；代次 `select[aria-label="账户代次"]`（多于一个代次时出现）；`input[aria-label="结算期开始"]`、`input[aria-label="结算期结束"]`、`button[aria-label="保存结算期"]`；列表行 `button[aria-label^="查看结算期"]`；来源卡 `section[aria-label="自返"]`、`section[aria-label="推荐返还"]`；`button[aria-label="录入收款"]`；编辑器 `section.vl-rebate-editor` 内 `select[aria-label="来源"]`、`input[aria-label="实收金额"|"币种"|"收款时间"|"凭证引用"|"领币时单价"|"价格时刻"|"价格来源"|"备注"|"更正原因"|"作废原因"]`，提交 `button[aria-label="保存收款"|"保存更正"|"确认作废"]`；记录上的 `button[aria-label="更正"]`、`button[aria-label="作废"]`（在来源卡内定位）；按钮文字「导出本期 JSON」。
- 浏览器验收场景（由集成阶段执行）：两来源状态独立显示；缺价格或覆盖不完整时显示「不可核对」与原因；更正后修订历史可展开；重复凭证给出 409 文案；切换账户与期次不串数据；1280 与 390 宽度无横向溢出。替身后端用 `node scripts/dev-varlighter.ts --port <端口>`（见第 7 条）：替身预置了主账户两天前的两笔 USDC 成交、覆盖起点 4 天前、游标 1 分钟前，所以「now−3 天 → now−1 小时」的期次是「成交已采全」，期初早于 4 天前的期次是「期初覆盖未知」。

## Apyx 页面精简与停用 EOA 接入入口（`#/apyx` 全部页签，v0.204.0，R3，回滚版本 v0.203.1）

- **范围**：`web/src/ApyxPage.tsx`（页头、行情监控页签）重排，`ApyxWalletTab.tsx` 去掉「传统 EOA 热钱包」接入页签，其余 `Apyx*.tsx` 缩短文案，并去掉少量显示项（清单见 [apyx.md](apyx.md) 第 10 节）。没有新增 CSS、组件或内联 `style=`，全部复用既有 `.aster-desk .apyx-*` 规则；折叠区复用 `.apyx-details`。工作台没有对应页面，沿用本页已有结构。
- **行情监控**：四张指标卡各一个主数字（apxUSD 市场价、理论值、apyUSD 金库折价、Morpho 闪电贷上限）；页头数据源胶囊只显示不正常的项，全部正常时显示「数据源正常」；「供给与预言机」「全部比率」收进默认折叠的「更多指标」。本节之前各小节里提到的页头副标题、「Vault 冷热分权」胶囊、常驻的比率矩阵与「传统 EOA 热钱包」页签以本节为准。
- **热钱包与授权**：未配置时只有绑定通用金库；已有 EOA 配置时显示停用提示，只保留撤销授权、更换 RPC 与移除。后端与接口的做法见 [apyx.md](apyx.md) 第 10 节。
- **验收**：`scripts/dev-apyx.ts --port 4783`（已配置）与 `--port 4782 --unconfigured` 上用 Chrome 在 `1280×800` 与 `390×844` 看过五个页签与展开后的「更多指标」，整页横向溢出为 0，行情监控与成交记录页签 `[style]` 为 0（其余页签的数量与改动前相同），控制台只有替身缺失接口的 404（改动前相同）。已有 EOA 配置的状态没有替身场景，未在浏览器里验证。回滚版本 **`v0.203.1`**（`8d2231df`）。

## Apyx Phase 0–2 冷钱包安全加固、生产 CSP 白名单与多市场对齐（`#/apyx/*`，R3，回滚版本 v0.205.0）

- **改动范围与构建卫生**：覆盖 `src/http-public.ts`、`web/src/eth-browser-wallet.ts`、`web/src/apyx-vault-{binding,intent}.ts`、`web/src/ApyxVaultOwnerPanel.tsx`、`web/src/ApyxWalletTab.tsx`、`web/src/apyx-flash-loop-{binding,form,intent}.ts`、`web/src/ApyxLoopVaultPanel.tsx`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxTradeTab.tsx`、`web/src/ApyxAlertsPanel.tsx`、`web/src/apyx-alerts-form.ts` 与 `web/src/ApyxPage.tsx`（完整保留 `v0.204.0` 的精简页面布局与停用传统 EOA 接入入口）。严守第 6 条规则，零内联 `style=`、零 `<script>`、零 `<img>`；构建产物 `web/dist/assets/*.js` 零旧合约名与零字节码残留，`apyx-vault-intent` 与 `apyx-flash-loop-intent` 继续保持独立动态懒加载未进入主包 `index-*.js`。
- **冷钱包防盲签与异常隔离（P0-1 / P1-3）**：
  - 彻底移除 `ownerDeLoop` 的 `minUsdcOut = '0'` 陷阱；`inspectOwnerDeLoopRouterData` 本地白名单强解 ParaSwap V6.2（仅保留 4 个显式代币/收款人函数，移出不透明 `swapExactAmountInOnBalancerV2`）、Pendle V4（强制主网官方 `PENDLE_OFFICIAL_SWAP_ADDRESSES`、`swapType === 0` 且 `extRouter === 0x0`/`extCalldata === '0x'`、`swapTokensToTokens` 强限单笔 `swaps.length === 1 && netSwaps[0] > 0n`，`hopDetail` 附带 `SY=0x…` 摘要）、Curve Router NG（`0xc872a3c5`）与已固定 `PoolSwapAdapter`（`0xca644cbb`/`0x096deee6`，含 `sIn !== sOut` 与 ERC-4626 `i === 0 && j === 0` 校验），并由 `assertCanonicalReencode` 拦截尾随脏字节与非规范编码；钱包确认弹窗与 Safe 导出卡片完整展示 6 项核心参数、本地解码摘要、`keccak256`、`getPositionState()` 与 `eth_call(ownerDeLoop)` 预演，且 `verifyFlashLoopWalletVault` 同步核验区块新鲜度与 `deadlineBlock > height`。
  - 消除后台轮询静默回填 `GuardConfig` 草稿，完整对齐 `MorphoLoopVault` v2 的 11 字段静态护栏（含 `emergencyLtvBps`）与 20 项高级动作；新增显式 `VaultIntentMismatchError` / `FlashLoopIntentMismatchError`，两套 Owner 面板仅对 `api()` 的网络 `TypeError` 或 `ApiError(status >= 500)` 做恢复通道本地编码降级，绝不吞掉载荷篡改、4xx 拒收或独立节点核验异常；补齐离线应急模式 `acceptOwnership`、双面板 `handleQuickWithdraw` 的 `busyRef` 并发锁，以及服务端返回 `!configured` 但本机存在绑定时一键「打开纯本机应急恢复台」入口。
- **18 位多市场精度全链路对齐（`apyUSD / apxUSD`）**：
  - `web/src/apyx-flash-loop-form.ts` 新增纯函数 `resolveActiveFlashLoopMarket(state, binding)`（按本机固定 `binding.marketId` 优先，观察模式回退 `state.morpho.marketKey ?? state.config.marketKey`）与 `rawLoanToNumber(raw, loanDecimals)`（基于 BigInt 安全换算）；
  - 贯通 `ApyxFlashLoopTab.tsx`（杠杆预演条 `curDebt`、顶部 KPI 仓位负债/金库余额、实时比价输入与候选产出）、`ApyxLoopVaultPanel.tsx`（卡 1 18d 市场直走 `depositApxUsd`、卡 4/高级工具 `ownerDeLoop`/`setGuardConfig`/`setMarket`/`ownerRepay`/预算与护栏回填）及 `apyx-flash-loop-intent.ts`，杜绝 18 位借出币市场下的 `10^12` 精度错配。
- **`PoolSwapAdapter` 本机成对指纹固定（L216）**：
  - `FlashLoopVaultBinding`（`tp:apyx:flash-loop-binding:v2`）与 `profile.json` 解析器支持可选成对字段 `adapterAddress` + `adapterCodeHash`（`hasPinnedPoolSwapAdapter` 拒绝单边、畸形或与金库/Owner/Operator 碰撞）；`verifyFlashLoopWalletVault` 与 `readFlashLoopIndependentSnapshot` 强制经独立节点执行 `eth_getCode` 核验 `keccak256(code) === pin.adapterCodeHash`；`ApyxLoopVaultPanel.tsx` 拒信未固定的服务端 `onchain.adapterAddress`（发现不一致时展示高危警示并隐藏启用开关）。
- **纯 Safe 4 源站独立只读 RPC 与生产 CSP 精确白名单（P1-4 / L218）**：
  - `src/http-public.ts` 的 `APP_HEADERS['content-security-policy']` 在 `connect-src` 中精确放行 `'self'` 与 4 个主网只读公开 RPC 源站（`https://ethereum-rpc.publicnode.com`、`https://eth.llamarpc.com`、`https://1rpc.io`、`https://eth.drpc.org`），不放开通配 `https:`，`PAGE_HEADERS` 保持 `connect-src 'self'`；
  - `web/src/eth-browser-wallet.ts` 导出 `READONLY_MAINNET_RPC_ALLOWLIST_ORIGINS` 与之 1:1 同步，限制只读 RPC 方法并拒收非白名单外域；双 Owner 面板由自由 URL 输入改为 4 项预设 `<select>` + 快捷按钮，并提示自定义节点须通过浏览器钱包插件（EIP-1193）。
- **6 类新告警与执行状态展示**：
  - `#/apyx` 飞书监控面板补齐 6 类前兆告警配置项（`STRC / Morpho 子数据源断源 >= 5 分钟`、`Morpho 借款年化上限`、`Morpho 预言机相对现货偏离`、`STRC 极端负资金费年化`、`apyUSD 金库净值回撤 bps`、`apxUSD 总供应量异常增发 %`）；
  - `#/apyx/trade` 为 2 确认预对冲态仓位渲染「`2确认预对冲中`」徽章；`#/apyx/flash-loop` 补齐 `marketKey`、`maxDiscountPct`、`offHoursMaxSafeLtvPct`、`exitMaxBorrowApyPct`、`mevShareEnabled` 等新配置控件与 `Curve NG` / 已固定 `Adapter` 状态摘要。
- **1280 / 390 双视口浏览器验收与回滚**：
  - 变基整合 `v0.204.0`/`v0.205.0` 后基于最新 `web/dist`（144 个产物 0 旧合约特征串）在 `scripts/dev-apyx.ts --port 4749` 上完成真实无头 Chrome `1280×800` 与 `390×844` 双视口独立复验：覆盖 `#/apyx`、`#/apyx/trade`、`#/apyx/wallet`、`#/apyx/history`、`#/apyx/flash-loop` 五页签、未配置 `#/apyx/wallet`（确认无 EOA 接入页签）、注入 `provisional_hedging`（「`2确认预对冲中`」）与展开「更多指标」/6 类告警/Owner 操作台，**0 `pageerror`、0 CSP 违例、0 JS/应用 `console.error`、`390×844` 全路由及展开态 `overflowPx = 0`**，`/` 响应头精确含 4 源站 `connect-src`；
  - **回滚版本**：**`v0.205.0`**（`c0980e5b`，`sudo bash install.sh --version v0.205.0`）。详细功能与审查闭环见 [apyx.md](apyx.md) 第 11 节与 [2026-12-07-apyx-phase0-2-security-perf-v2.md](reviews/2026-12-07-apyx-phase0-2-security-perf-v2.md)。

## MEV 套利页：以太坊主网 PBS、二期订单流与远端节点 Worker 双平面（`#/mev/*`，R3，回滚版本 v0.208.0）

- **改动范围**：`web/src/mev/MevPage.tsx`、`web/src/mev/MevSetup.tsx`、`web/src/mev/MevDeployGuide.tsx`、`web/src/mev/mev-deploy-guide.ts`、`web/src/mev/mev-form.ts`、`web/src/mev/mev.css`、`web/src/route-parse.ts`、`web/test/mev-form.test.mjs`、`web/browser/mev.test.mjs` 与 `scripts/dev-mev.ts`（新增 `--remote` / `--offline` 预览模式）。工作台没有对应页面，沿用本页与 Var/Lighter 价差页的 `.vl-*` / `.panel` 设计令牌，零内联 `style=`、零 `<script>`、零外部依赖。
- **以太坊主网与 PBS 视图**：区块浏览器链接改指 `etherscan.io`；概览卡拆分展示「今日归 owner 净利」「今日 Builder 贿赂（`block.coinbase` 条件支付）」「今日 Gas 支出」与「PBS Builder 健康状态」表（接受/明确拒收/结果不明/平均延时/最近错误）；机会与交易表补充来源（区块价差 / MEV-Share 反跑 / Mempool 反跑）、提交通道（PBS 私有 Bundle / 私有交易 / 公开 RPC）、`bundleHash` 与贿赂列；池子表按唯一 `pool.id` 渲染（支持 Uniswap v4 Singleton 共享地址与长尾新池徽章）。
- **远端节点 Worker 双平面与设置页**：顶栏胶囊与概览面板展示本机/远端执行平面、节点传输方式（IPC/WS/HTTP）及二期 MEV-Share / Mempool / 长尾发现实时计数；远端模式下隐藏私钥录入框与换节点/移除按钮（主平台零私钥），远端离线/陈旧或协议不兼容时展示告警横幅、禁用「开始实盘」与参数保存并保留「停止实盘」可重试。设置页新增提交通道、Builder 端点编辑与可选 Builder 预设勾选（含 Quasar / Eureka / Builder+）、二期功能开关及主控失联停机阈值（死手开关）。
- **内置节点与独立 Worker 部署指南（`#/mev/deploy` 与向导内嵌，v0.210.0）**：在 MEV 模块内新增第 6 个页签「部署指南」（`#/mev/deploy`）并在未启用向导页与远端等待连通页内嵌同款 `MevDeployGuide` 组件（无 DOM 命令生成逻辑在 `mev-deploy-guide.ts`）：提供硬件/节点选型基线卡、仅含非敏感参数（节点接入方式 `Reth IPC / HTTPS RPC`、Tailscale IP、端口、`workerId`、`owner`、可选 `executor`、`ipcPath`、`rethGroup`）的实时命令生成器与一键复制、Reth minimal + Lighthouse 参考启动命令、5 步部署清单及日常增量升级/令牌轮换/排障/卸载速查；零密码框，严格保持远端模式主平台零私钥边界。
- **验收与回滚**：`web/test/mev-form.test.mjs` 及真实无头 Chrome 验收 `web/browser/mev.test.mjs` 覆盖 `1280×800` 与 `390×844` 双视口全部六页签（含 `#/mev/deploy` 动态参数联动）、远端在线/离线与本地启用向导，核验零 `pageerror`、零 CSP 违例、零内联 `[style]`、零横向溢出、远端模式零 `input[type="password"]`。纯前端与文档变更无配置或数据库迁移，可无损回退至 **`v0.209.2`**；跨主网 V2 回退至 Base V1 基线仍按 **`v0.208.0`** 步骤执行（见 [mev.md](mev.md)）。

## AI 每日汇报页（`#/daily-report`，R3，回滚版本 v0.210.0）

- **对照与定位**：工作台没有对应页面，沿用本服务 `.aster-desk .aster-module` 面板与期权 AI 页签交互范式，在左侧栏「总览与资产」工作区新增常驻入口「AI 每日汇报」（`#/daily-report`，懒加载 `web/src/DailyReportPage.tsx`，无 DOM 纯函数 `web/src/daily-report-form.ts`，类型 `web/src/daily-report-types.ts`），设计见 [daily-report.md](daily-report.md)。
- **页面结构**：顶部状态栏（「立即生成」「中止生成」「刷新」、定时/机器人/`agy` 凭据徽章、凭据过期与未配机器人横幅）→ 日报主卡（服务端精确净值 KPI 四格卡、带待办状态或 `✓ 今日无需操作` 徽章的一句话结论、按需显示的盈亏归因/Delta、前置待办、异常系统与重点策略变动、按需显示的「交易机会」/「强相关快讯」、旧版 v1 历史存档自动折叠正常模块与系统健康、采集源明细折叠表、「重发到飞书」与历史切换）→ 独立飞书日报机器人折叠配置面板（支持脱敏展示、保留原 Webhook/密钥、发送测试卡片与 `AppDialog` 移除确认）→ 定时计划与模型设置折叠面板（默认 12:00 UTC+8、`baseRevision` 乐观锁防 L089 覆盖）→ 历史归档、结构化多日基线与追踪记忆及运行日志折叠面板。
- **样式与 CSP**：新增规则全部使用设计令牌放在按需懒加载的独立样式表 `web/src/daily-report.css`（不增加首页入口体积，960px 两列、640px 单列，宽表包裹于 `.dr-table-wrap`），零内联 `style=`、零 `<script>`。
- **验收与回滚**：除离线预览 `scripts/dev-daily-report.ts` 外，已新增真实无头 Chrome 双视口自动化验收 `web/browser/daily-report.test.mjs`（`1280×800` 与 `390×844`，覆盖旧版 v1 正常模块折叠、v2 事件日、v2 静默平稳日空区块省略、多日基线与追踪记忆、`agy` 凭据过期横幅与历史归档切换，两视口零横向溢出、零 `[style]`、零 JS/CSP 错误）；**极简增量改版回滚版本**：**`v0.285.0`**（`sudo bash install.sh --version v0.285.0`，零配置/数据库迁移；初版上线回滚版本 `v0.210.0`）。

## DEX 价差：预测型 Entropy ALO 挂单页签（`#/varlighter/maker` & `#/varlighter?tab=maker`，M1，R2，回滚版本 v0.215.0）

- **定位与路由**：作为 DEX 价差页（[VarLighterPage.tsx](file:///web/src/varlighter/VarLighterPage.tsx)）的独立懒加载页签接入 `VARLIGHTER_TABS`（`预测挂单`），`route-parse.ts` 同时解析 `#/varlighter/maker` 与 `#/varlighter?tab=maker`；表单、校验与诊断格式化抽离进无 DOM 模块 `web/src/varlighter/varlighter-maker-form.ts`（由 `web/test/varlighter-maker-form.test.mjs` 断言与后端 `src/varlighter/maker-types.ts` 范围常量 1:1 一致）。
- **观察模式与防误操作护栏**：
  - M1 阶段「实盘模式（M2 开放）」切换按钮强制禁用且前后端均拒绝 `mode: 'live'`，无任何私钥或实盘发单路径；
  - 顶部 KPI 与配置区展示会话编号（`sessionId`）、返佣前后净盈亏、T3 Maker 返佣模型（`userAddRate` / 目录折算）、ALO 挂单漏斗与撤单逃逸率（`canceled / (canceled + filledDuringCancel)`）、Binance / Lighter `+1s/+3s/+10s` 毒流 Markout 与 Lighter `250+320ms` 延迟对冲滑点分位（avg / p50 / p90）；
  - 「立即停机撤单」强制核对当前 `sessionId + mode` 发 `maker-stop`（L202）；参数草稿使用 `mergeMakerServerIntoDraft` 防止后台轮询覆盖未保存编辑；SQLite 写失败与日亏上限触发显式告警横幅。
- **样式、CSP 与验收**：样式追加在 `web/src/varlighter/varlighter.css` 末尾（`.vl-maker-*`，纯设计令牌，1100px 两列、650px 单列，首页入口 zero bloat），零内联 `style=`、零 `<script>`、零 `<img>`。在 `scripts/dev-varlighter.ts` 替身后端与 `web/browser/varlighter-maker.test.mjs` 完成真实无头 Chromium `1280×800` 与 `390×844` 双视口验收（含 L202 确认框期间会话漂移拦截），全流程及总览/剥头皮零回归。**回滚版本**：**`v0.215.0`**（`4ad2ddf5`，纯新增 KV/遥测表，旧版本不读不写）。

## Apyx 闪电循环贷：动态折价阶梯入场与金库护栏联动（`#/apyx/flash-loop`，R3，回滚版本 v0.225.0）

- **改动范围与构建卫生**：覆盖 `web/src/apyx-flash-loop-form.ts`、`web/src/apyx-flash-loop-binding.ts`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`、`web/src/styles.css`（新增 `.apyx-fl-ladder-*` 与 760px 下两列栅格断点，零内联 `style=`、零 CSP 违例）及 `web/browser/apyx-vault-deploy.test.mjs`。
- **阶梯编辑与 1:1 校验**：策略参数区新增「启用动态折价阶梯入场」开关、「一键填入推荐 3 档」预设同步与 `+ 新增档位` / `移除`（最多 5 档）；`validateFlashLoopConfigDraft` 镜像后端 `1–5` 档单调性、市场折价下限与 `emergencyDeLoopLtvPct >= max + 3` 约束并展示实时状态 `Callout`；切换市场或点击推荐时同步预设阶梯（遵循 L089 `mutateDraft` 递增 `editSeqRef`）。
- **实时预演与护栏钳制联动**：`previewFlashLoopLeverage` 同步展示当前命中档位徽章与累计负债比例上限（未绑定金库时按 `lltvBps - 400 = 8200` 与 `hasOnchainVaultState: false` 对齐后端，不误标合约钳制）；当链上 `vs.maxLtvBps` 低于策略最高目标 LTV 时，在预演条、策略 `Callout`（区分未保存草稿先保存再推荐）、实盘启动确认弹窗及 Owner 操作台显式告警；Owner 操作台点击「按当前净值推荐护栏」联动推高 `maxLtvBps`（最高 75% → `7600 bps`），并在关闭紧急低卖价保护时严守 `emergencyLtvBps = '0'` 与 `emergencyMinSellPrice === minSellPrice`。
- **验收与回滚**：`test/apyx-flash-loop-page.test.ts` 与 `web/browser/apyx-vault-deploy.test.mjs` 在真实无头 Chrome `1280×800` 与 `390×844` 双视口实测通过（9/9，含关闭态回归、推荐 3 档、增删错填校验、保存重载持久化、6800 钳制警示与推荐护栏、零 `pageerror`/CSP 违例/内联 `style=`/横向溢出）；**回滚版本**：**`v0.225.0`**（`7a207467`，Apyx 逻辑同 `v0.224.1` `fcc191bb`，详细机制与审查闭环见 [apyx.md](apyx.md) §19 与 [2026-12-09-apyx-discount-ladder.md](reviews/2026-12-09-apyx-discount-ladder.md)）。

## 合约价差「资金费套利」可选并入 Variational 与资费稳定性（`#/monitor`，R2，回滚版本 v0.226.0）

- **范围与架构**：纯前端按需合成，不改任何后端接口或配置；新增无 DOM 纯逻辑模块 `web/src/perpetual-variational.ts`、按需懒加载详情组件 `web/src/PerpetualVarDetail.tsx`（约 4.4 kB），抽离复用 `VarPairFundingHistoryChart`（`VarScreenerHistoryPanel.tsx`）与纯折线构造 `buildVarFundingPlotSeries`（`var-screener.ts`），并在 `native-spread-form.ts` 新增 `prepareVarNativeSpreadImport` 保留行内做多/做空方向。详细口径见 [monitor.md](monitor.md) 与 [审查记录](reviews/2026-12-09-perpetual-var-funding.md)。
- **样式与 CSP**：新增样式统一收敛在 `web/src/perpetual.css` 末尾 `.perp-scanner` 作用域下（含 `.perp-var-detail` 复用的 `.var-hist-*` 曲线与图例样式，全用设计令牌），零内联 `style=`、零 `<script>`。
- **验收与回滚**：离线预览 `node scripts/dev-monitor.ts --with-var-screener --port 4736` 在 `1280×800` 与 `390×844` 双视口走通价格模式隔离、资金费模式开启「含 Variational」、`24h`/`3d`/`7d` 切换、稳定度筛选与列排序、展开 15 分钟桶历史曲线与报价卡、方向保留的「原生套利」跳转及切回价格模式收起；核验零 `console.error` / `pageerror` / CSP 违例、零 `[style]`、零 `/api/monitor/perpetual/*` HTTP 400 与 `variational:` 泄漏、移动端零横向溢出。**回滚版本**：**`v0.226.0`**（`151d4b4f`）。

## DEX 价差：下单测速 Entropy 远价 ALO 挂撤模式（`#/varlighter/order-bench`，R3，回滚版本 v0.229.1）

- **入口与范围**：沿用 `#/varlighter/order-bench` 页面与 `web/src/varlighter/varlighter-order-bench-form.ts`、`VarLighterOrderBench.tsx`、`varlighter.css`（零新增路由、零内联 `style=`、零 `<script>`）。
- **交互与展示**：仅当场所选中 `Entropy` 时开放「测速方式」（`远价 IOC` / `远价 ALO 挂撤`）切换与「撤单前驻留（毫秒，`100..3000`，默认 `300`）」输入项；切换至 Lighter / RH 自动重置回 `far_ioc` 并隐藏驻留字段；二次确认弹窗显式提示会真实挂入簿再撤单；详情区按 `run.method === 'far_alo_cancel'` 展示挂单/撤单受理与链上时间指标卡、模拟盘 4 项延迟参数校准建议卡及逐笔挂撤耗时列，旧版 `far_ioc` 历史记录展示保持不变。
- **验收与回滚**：`web/test/varlighter-order-bench-form.test.mjs`、`web/test/varlighter-form.test.mjs` 与 `web/browser/varlighter-order-bench.test.mjs` 在真实无头 Chrome `1280×800` 与 `390×844` 双视口通过（涵盖 Entropy 远价 ALO 挂撤模式切换、非 Entropy 场所自动回退并隐藏驻留框、确认弹框校验、真实启动与完成后的 ALO KPI / 4 项模拟盘延时参数建议卡 / 逐笔链上拆解列、点击旧版 `far_ioc` 历史行无回归切换，以及零横向溢出、零 `[style]` 内联样式、零 CSP 与非 404 控制台报错、零 `/api/varlighter/*` 失败响应），且 `web/browser/varlighter-maker.test.mjs` 回归通过。**回滚版本**：**`v0.229.1`**（`78cfe08f`）。

## ASTER 配对下线（v0.244.0，R3，回滚版本 v0.243.1）

用户决定整体下线 ASTER 配对与双边拆单，方案、配置兼容与回滚见 [pair-removal.md](pair-removal.md)。页面上的变化：

- **删除的页面与组件**：配对组（`PairsWorkspace`、`PairAdlPanel`、`PairSettings`、`PairPositions`、`PairHistory`、`BalanceChart`）、双边拆单面板（`PairUnwindPanel`）和它们的表单逻辑（`transfer-form.ts`、`unwind-form.ts`）。日志页与依赖故障时间线共用的「加载更早的记录」按钮从 `PairHistory.tsx` 移到 `HistoryMore.tsx`。`aster.css` 里只有这些组件用到的规则一并删掉；`pair-settings-form` 改名 `settings-form`（设置页的定时摘要与只读令牌表单在用），导入面板的勾选行 `pair-pick` 改名 `import-pick`。
- **导航与默认页**：侧栏「策略与风险」组只剩资金费组合；`#/`、空地址和未知地址（含书签与旧飞书消息里的 `#/pair/<配对>`）都打开「运行状态」，地址栏保持原样、侧栏高亮运行状态。运行状态页改为随首页同步载入（不再是懒加载分块），首屏读取外壳的 `/api/shell`、`/api/host`、`/api/read-token`、`/api/update`，加上运行状态页的 `/api/status` 与依赖故障时间线（`/api/dependencies/history`），不再读 `/api/state`（以 `web/browser/loading.test.mjs` 的首屏请求列表为准）。
- **运行状态页**：去掉「账户推送连接」表和空闲用量估算；「ASTER 请求权重」只显示主进程共享 Aster 客户端（`budget.limitPerMinute`）的近一分钟用量、出口 IP 本分钟用量（达到 `ipCeiling` 时暂停这个客户端的请求）与冷却，并写明接针工作线程与原生跨所各用独立额度。服务没有这个客户端（本地预览）时整块不显示。
- **设置页**：「请求权重」面板只说明 `budget.limitPerMinute` 在哪里改、现在给谁用；`/api/status` 读到了但没有 `budget` 时整块不显示（以前读取前后都显示“读取中…”）。导入面板去掉「工作台配对 / 保证金平衡」勾选表和导入结果的配对表，说明文字改为原油、期权、行情监控与资产账本。
- **飞书告警页**：内容来自服务端，「ASTER 配对」组随类别表一起去掉，页面代码不变。
- **回执与会话存储**：浏览器会话里 `aster`、`aster-gtx` 域的待核对回执作为“本页面已没有的领域”丢弃，不报错、不卡住（`trade-request-client.ts`、`domain-trade-requests.ts`）。
- **浏览器测试**：`loading-fixture.mjs` 的 `homeViews` 给默认页（运行状态）提供 `/api/status`，首屏计时标记从 `pairs-content` 改为 `home-content`；`loading.test.mjs` 断言回到默认页不读 `/api/state`；`capacity.mjs` 与 `monitor-loading.test.mjs` 跟着改。
- **本地预览**：`pnpm build:web; node scripts/dev-settings.ts [--port 4736]`（`.claude/launch.json` 的 `settings-preview`）：模块开关替身助手、真实的飞书告警开关库（全部分组、无机器人）和一份共享客户端额度，覆盖运行状态、设置、飞书告警三页与 `#/pair/<配对>` 回落。
- **浏览器验收**（2026-12-09，上面的预览）：1280 与 390 宽度走了侧栏（390 为抽屉）、`#/`、`#/pair/xau` 回落、运行状态（有、无共享客户端额度两种）、设置、飞书告警；无 CSP 报错（控制台只有预览没有提供的接口的 404），各页 `scrollWidth` 等于视口宽度、无横向溢出。
- **回滚**：`sudo bash install.sh --version v0.243.1`，页面随版本切回配对组；条件见 README《回退到旧版本》v0.244.0 行。

## Cap Pendle YT-stcUSD 监控页（`#/cap-yt`，R3，回滚版本 v0.254.1）

- **定位与样式**：工作台无同功能页面；挂载在「链上」工作区「Apyx 监控」之后（`#/cap-yt`，`shell.modules.capYt` 为真时显示），沿用 `.aster-desk` / `.aster-module` 面板体系、`StateViews.tsx`、`use-live-resource.ts`、`svg-plot.tsx` 与 `tokens.css` 令牌，专属样式写在 `web/src/styles.css` 末尾（`.aster-desk .capyt-*`），零内联 `style=` 与 `<script>`（严格遵守页面 CSP）。
- **隐私与数据复用**：后端复用「资产」模块加密保存的 EVM 钱包地址（`AssetStore.evmWalletAddresses()`）和 Binance USDⓈ-M 的 `CAP` 永续空单（`asset.capYtPositions()`）。数据源、持仓卡和对冲明细标明 Binance 自动持仓与手动登记的范围。页面只显示钱包名称与末 4 位标签。快照和历史允许 `portfolio` 只读令牌获取脱敏投影，告警与写操作仅限已登录网页会话。
- **页面区块与样式（`web/src/cap-yt/{CapYtPage.tsx,CapYtHedgePlanPanel.tsx,CapYtAlertsPanel.tsx,cap-yt-form.ts,cap-yt-hedge-plan.ts,cap-yt-alerts-form.ts,cap-yt.css}`）**：2026-12-18（R2，回滚版本 **`v0.319.1`** / `1d876cab`）重构为「顶部持久总览（紧凑页头 + 10 源折叠健康抽屉 + 单行双原生 `<progress>` 进度条 + 4 KPI + 4 分区导航）+ 4 个 URL 子页签（`#/cap-yt` 仓位与收益、`#/cap-yt/hedge` 对冲方案与空单、`#/cap-yt/market` 全网与市场、`#/cap-yt/alerts` 告警与配置）」；专属样式独立收敛至 `web/src/cap-yt/cap-yt.css`（全用 `tokens.css` 令牌、零 `!important`、零内联 `style=`），`histRes` 与 `alertsRes` 均按所在页签 `enabled` 按需轮询（L089 告警草稿与在途保存锁由父页托管、单调版本防旧 GET 回滚），入口 `route-parse.ts` 仅 `import type { CapYtTab }` 保持首屏零额外体积。
- **本地预览与验收**：`pnpm build:web; node scripts/dev-cap-yt.ts [--port 4742]`。`web/browser/cap-yt.test.mjs`、`web/browser/loading.test.mjs` 与 `web/browser/sidebar.test.mjs` 已在真实无头 Chrome `1280×800` 与 `390×844` 双视口及生产严格 CSP 下实测通过（覆盖 4 分区路由与未知子路径回落、单模块顶部页签去重、健康抽屉、双进度条、成本编辑、建议对冲原地子表切换与手动对冲折叠抽屉/合计行、告警跨页签 L089 在途保存锁/单调防回滚/409 冲突恢复、价格与持仓失效 R3 同步隐藏建议、空地址引导态、四页签 390px 异步就绪零横向溢出、零非 tooltip 内联 `[style]` 与零 42 位用户 EVM 地址回显）。详细口径、安全边界与审查记录见 [cap-yt.md](cap-yt.md) 与 [2026-12-18-cap-yt-layout.md](reviews/2026-12-18-cap-yt-layout.md)。

## 除息套利页（`#/exdiv-arb`，R3，回滚版本 v0.256.0）

- **入口与范围**：工作台没有对应页面，为本服务新增独立常驻模块（详细设计与 R3 边界见 [exdiv-arb.md](exdiv-arb.md)）。侧栏「交易中心 · 除息套利」（`#/exdiv-arb`），含四个子页签：机会榜与日历（`#/exdiv-arb`）、双腿预览与自动规则（`#/exdiv-arb/desk`）、持仓/任务与异常核对（`#/exdiv-arb/positions`）、账户与风控设置（`#/exdiv-arb/settings`）。
- **页面与表单**：组件 `web/src/ExDivArbPage.tsx`、无 DOM 纯函数 `web/src/exdiv-arb-form.ts`（单测 `web/test/exdiv-arb-form.test.mjs`）。支持路径 A/B/C 筛选、发行方除息事件新增/编辑/删除、20 秒有效双腿预览、豁免未核实标的显式勾选确认、编号幂等提交（`submitDomainTrade` / `writeTradeRequest`，`domain='exdiv-arb'`）、事件级定时/条件自动规则、异常态查单核对与二次确认人工解除锁定，以及 Binance 复用 `oil` / 独立子账号与 Hyperliquid `xyz:` API 钱包录入。
- **样式与 CSP**：所有新增样式收敛在 `web/src/styles.css` 末尾 `/* exdiv-arb 除息套利工作区 */` 小节，全用 `tokens.css` 设计令牌，零内联 `style=`、零 `<script>`。
- **本地预览**：`pnpm build:web; node scripts/dev-exdiv-arb.ts [--port 4742]`（零外网离线替身，预置路径 A/B/C 实时行情与 Shadow 模拟盘）。
- **浏览器验收**（2026-12-10，离线替身 `scripts/dev-exdiv-arb.ts`）：`1280×800` 与 `390×844` 双视口覆盖 4 个页签（路径筛选、自定义事件新增入榜、Shadow 20 秒双腿开仓预览与建仓、自动规则保存、持仓平仓预览与平仓结清、账户来源与风控设置保存修订号递增），核验 0 控制台/CSP/`pageerror` 报错、0 内联 `[style]`、无横向溢出且首轮发现的 `a.button.primary` 文字对比度问题已修复复核通过。
- **回滚**：`sudo bash install.sh --version v0.256.0`（不修改 `config.json`、`secrets.json` 与 `executor-live.sqlite`；独立库 `exdiv-arb.sqlite` 与 600 凭据文件留存磁盘且旧版不读）。
- **KORU 实物穿透监控与 EWY 实盘单腿调仓（R3，回滚版本 v0.301.0）**：在「机会榜与日历」页签顶部的「KORU 实物穿透监控（2026-12-29）」卡片中展示 4 格响应式指标（`1040px` 转 2 列、`640px` 转 1 列，样式收敛在 `exdiv-arb.css` `.exdiv-koru-*`，零内联 `style=`）与自动调仓状态条（开/关、今日结果、实仓交叉核对摘要）；提供「预览 EWY 调仓」（仅实盘模式单笔持仓可用，20 秒本地倒计时确认框展示双腿指数价、本地/币安实仓、可用保证金、拆单计划与护栏截断/警示，预览 30s / 提交 60s 独立超时并在设置、配置或持仓修订变化及失败时自动作废）与折叠式「自动调仓设置」（含 L089 `commit` 单调修订防倒灌、保存期编辑保护与 `expectedRevision` 冲突重载）；「双腿预览与自动规则」页签补充「分批冷却（秒）」字段；「持仓、任务与核对」页签执行流水标题为「最近执行流水」且合并全部在途/异常任务，区分「EWY 调仓」，并为无未决异常任务的实盘待核对持仓提供「按币安实仓同步并恢复」操作。离线替身 `scripts/dev-exdiv-arb.ts` 预置 `KORU.csv`、币安实仓/余额替身与 live KORU/EWY 样例持仓。详见 [exdiv-arb.md](exdiv-arb.md)。

## CEX 接针页（`#/cex-wick`，v0.259.0，R3，已于 v0.326.0 下线归档）

> `v0.326.0` 起已彻底下线并归档至 [docs/archive/cex-wick.md](archive/cex-wick.md)，旧 `#/cex-wick*` 路由回落至默认总览驾驶舱页；以下为历史记录。

- **对照与定位**：工作台无同功能页面；替代原 `#/aster-wick` 页面，沿用 `.vl-page`、`.vl-tabs`、`.panel`、`StateViews.tsx`、`use-live-resource.ts`、`DomainTradeRecovery.tsx`、`EquityChart`（`SvgPlot`）与设计令牌，专属样式位于 `web/src/styles.css` 中的 `.cw-*` 小节（1080px 与 640px 响应式断点，宽表 `.table-wrap` 内部横向滚动），零内联 `style=` 与 `<script>`。归属左侧栏「交易中心」工作区，总是显示；未配置账户时渲染多所接入向导（`web/src/CexWickSetup.tsx`），激活后即时切换 4 页签控制台。
- **多所向导与页面结构（`web/src/CexWickPage.tsx` / `web/src/CexWickSetup.tsx` / `web/src/cex-wick-form.ts`）**：
  - 向导支持同时或单独启用 **Gate**（独立 APIv4 密钥）与 **Bitget**（可选复用平台 `bitget-account.json` 或独立 V2 密钥）作为接针腿，以及复用 `oil` 或独立子账户的 **Binance** 作为共享对冲腿，替换与移除由非隐私 SHA-256 摘要 `confirmToken` 守卫；
  - 4 个子页签：`#/cex-wick`（总览：独立 Gate / Bitget 场馆健康卡片与一键启停开关、实盘/模拟净盈亏 KPI、`75ms` 延时校准提示、`legacyAsterNotice` 旧库非阻塞提醒、待核对仓位与在途持仓/远档挂单网）、`#/cex-wick/universe`（双所选币池按场馆筛选、L205 隔离清单、自适应杠杆降档与预算状态）、`#/cex-wick/settings`（分场馆 Gate / Bitget 阈值与三档梯度、VIP0 费率百分比编辑、共享风控与 Day-1 模拟校准参数，带 L089 脏草稿保护及账户凭据管理卡）、`#/cex-wick/history`（按所/模式/时间窗筛选的多所 P50/P90 往返延时、逆向漂移 `avgAdverseSelectionBps`、累计净盈亏走势、平仓流水、逐仓单腿订单证据抽屉与模拟盘录制样本查询）。
- **表单单测、预览与浏览器验收**：无 DOM 表单校验与往返逻辑位于 `web/src/cex-wick-form.ts`（`web/test/cex-wick-form.test.mjs`）；离线双所替身预览 `pnpm build:web; node scripts/dev-cex-wick.ts [--port 4739] [--setup]`（`--setup` 预览免 API 观察模式）。`web/browser/cex-wick.test.mjs` 已在真实无头 Chrome `1280×800` 与 `390×844` 双视口与生产严格 CSP 下实测通过（3/3：覆盖双所实盘总览、免 API 观察模式直进与热升级实盘、异常凭据向导恢复、选币筛选与 L205 隔离、参数保存、历史延时与逐笔订单证据抽屉及已下线 `#/aster-wick` 回落运行状态，零 `pageerror`/CSP 违例/非 tooltip 内联 `[style]`/横向溢出）。详细架构与回滚见 [cex-wick.md](archive/cex-wick.md)。

## 左侧导航栏两列排布（R2，回滚版本 v0.263.0）

- **改动范围**：纯前端样式与浏览器测试，不改路由、接口、后端或配置；涉及 `web/src/tokens.css`、`web/src/shell.css`、`web/src/styles.css`、`web/src/monitor.css` 与新增浏览器验收 `web/browser/sidebar.test.mjs`。
- **布局与断点**：保留工作区分组顺序与通栏标题（`.nav-label` 跨两列），组内 `.nav-item` 改为等宽两列栅格（`repeat(2, minmax(0, 1fr))`），桌面展开宽度 `--sidebar-width` 由 `212px` 调至 `264px`（全量 23 项含最长 6 字入口均无截断，1280×800 首屏无需滚动）；展开态当前项激活条改为内侧左缘 `left: 0`（避免右列侵入左列），桌面折叠态（`56px`）恢复单列图标栏与 `left: -8px`；移动端抽屉宽度设为 `min(var(--sidebar-width), calc(100vw - 48px))`，同步支持两列排布；只读令牌到期提示 `.nav-notice` 允许换行显示。受侧栏宽度影响的监控页工具栏（`styles.css` `912px -> 964px`）与详情两栏断点（`monitor.css` `1239px -> 1291px`、`1240–1399px -> 1292–1451px`）同步平移 `+52px`。
- **验证与回滚**：`pnpm check`、`pnpm build:web`、`test/workspace-nav.test.ts` 与真实无头 Chrome 浏览器验收 `web/browser/sidebar.test.mjs`、`web/browser/loading.test.mjs`、`web/browser/monitor.test.mjs`、`web/browser/asset.test.mjs` 全部通过（覆盖 `1280×800`、`800×600`、`390×844` 零横向溢出、零文字截断、零内联 `style=`、零 CSP 违例、折叠/展开往返与移动抽屉 Esc 关闭）。**回滚**：`sudo bash install.sh --version v0.263.0`。

## 币种阶段与见顶见底研判页（`#/token-regime`，R2，回滚版本 v0.266.0）

- **对照与定位**：工作台无同功能页面；挂载在侧栏「市场与机会」工作区末尾 `Var 标的筛选` 之后（`#/token-regime` 与 `#/token-regime/<id>`，`shell.modules.tokenRegime` 为真时显示），沿用 `.aster-desk` / `.aster-module` 面板体系、`StateViews.tsx`、`use-live-resource.ts`、`svg-plot.tsx`（`SvgPlot` + `createHoverStore()`）与 `tokens.css` 设计令牌，专属样式写在 `web/src/styles.css` 末尾（`.aster-desk .token-regime-*`），零内联 `style=`、零 `<script>`、零外域 `<img>`。
- **页面区块（`web/src/TokenRegimePage.tsx` / `web/src/TokenRegimeAlertsPanel.tsx` / `web/src/token-regime-form.ts`）**：
  - 页头（数据源健康胶囊展开面板、10s 冷却单飞「立即刷新」）与 4 格 KPI 卡；
  - **区域一（全市场初筛雷达）**：按极端正负费率、跨所费差、OI 异动与短时剧变筛选排序，支持「+ 加入观察池」弹出表单并按需检索 DexScreener 候选合约与 DefiLlama 协议（严格由人工点击确认，绝不按同名自动盲绑）；
  - **区域二（深度观察池总览）**：上限 20 币，展示当前 6 阶段彩色徽章、核心人话证据、同集合按币 OI 24h、24h CEX 净流入、DEX 卖笔占比与 TVL/FDV；
  - **区域三（单币四维详情与三联同步叠图复盘）**：顶部 6 阶段结论与支持/冲突/中性人话证据列表 + 阶段切换时间线；三联同步 `SvgPlot`（共享 `HoverStore`：上层价格+阶段背景色带+大额充所/提币锚点、中层同集合或分所按币 OI、下层多所 8h 资金费率+0% 虚线）；2×2 四维明细卡片含地址手动打标签（写后即时重算 CEX 净流入并剔除内部归集）与真/假解锁日历区分；
  - **区域四（飞书监控告警折叠面板）**：4 类告警开关与门槛、关注目标阶段多选、`expectedRevision` 乐观锁（409 冲突载入最新）、测试卡片直发（60s 冷却）与近 100 条触发历史。
- **本地预览、验证与回滚**：离线替身 `pnpm build:web; node scripts/dev-token-regime.ts [--port 4743]`；无 DOM 表单与叠图投影单测在 `web/test/token-regime-form.test.mjs`，真实无头 Chrome 双视口验收在 `web/browser/token-regime.test.mjs`（覆盖 `1280×800` 与 `390×844`）。**回滚**：`sudo bash install.sh --version v0.266.0`（独立库 `token-regime.sqlite` 留存磁盘无害）。
- **Binance Alpha 45–90 天高控盘追踪（2026-12-29，R2，回滚版本 `v0.412.2`）**：
  - 静态新增子组件 `web/src/token-regime/TokenRegimeAlphaControlPanel.tsx`（不新增 lazy chunk），挂载于「区域一 · 全市场初筛雷达」与「区域二 · 深度观察池总览」之间，原有 4 大区块标题与雷达 `+ 加入观察池` 交互保持不变；样式收敛在 `web/src/token-regime/token-regime.css` 末尾 `.token-regime-alpha-*`（全用 `tokens.css` 设计令牌、零内联 `style=`、零 `<script>`、零外域 `<img>`，主表与展开持有者表均套 `.table-wrap` 内部横向滚动，满足 `1280×800` 与 `390×844` 零横向溢出）；
  - 独立 `useLiveResource` 轮询 `GET /api/token-regime/alpha-control`（纳入 `isTokenRegimeKey` 统一失效），遵循标签页恢复 `resuming` 静默核对（保留筛选与展开明细）及离线/失联 `Callout`（标注上次快照 `MM-DD HH:mm`）；筛选状态通过 `useListFilters('tokenAlphaControl', ...)` 本地记忆（默认 `45–90天` 与 `高控盘候选` 页签，候选为空提供一键切至「观察待过考」）；手动刷新与单币重扫走 `RequestIds` + `x-pa-executor: 1`；兼容只读令牌短地址投影（`contractAddress` 缺失时安全展示 `contractShort` 并隐藏/禁用写按钮）；
  - `+ 核验加入观察池` 经无 DOM 纯函数 `alphaRowToWatchlistDraft` 将 ETH/BSC/Base 官方合约安全预填到观察池表单并展示绿色已核验提示条（跳过 DexScreener 模糊搜索、保留人工最终点击确认），非支持链清空 EVM 合约字段并明示纯衍生品模式入池；页头 KPI 兼容展示 `alphaCandidate45_90Count`；区域四告警面板新增默认关闭的 `alphaControlCandidateEnabled` 勾选框并复用乐观锁与脏检查。详见 [token-regime.md](token-regime.md#binance-alpha-4590-天高控盘追踪2026-12-29r2回滚版本-v04122)。

## 交易账户独立模块与原生跨所页精简（`#/native-accounts`，v0.269.0，R3，回滚版本 v0.268.0）

- **对照与定位**：工作台无同功能页面；在左侧栏「交易中心」工作区「原生跨所套利」之后新增独立入口「交易账户」（`#/native-accounts`，支持 `#/native-accounts/<venue>` 自动定位并展开对应场所卡片），始终显示。沿用 `.trading-page`、`.trading-panel`、`.ns-var-panel`、`NativeAccountCard`、`VariationalSessionForm`、`HyperliquidAccountForm` 与 `tokens.css` 设计令牌，补充样式收敛在 `web/src/styles.css` 末尾，零内联 `style=`、零 `<script>`。
- **页面结构（`web/src/NativeAccountsPage.tsx` / `web/src/NativeVenueAccount.tsx` / `web/src/native-venue-account.ts`）**：
  - 顶部概览与刷新按钮，按「CEX 执行账户（Binance、Bybit、OKX）」与「外部永续与链上场所（Variational、Hyperliquid、Aster、Bitget、Gate、Lighter、Lighter RH、Hyperliquid XYZ）」两组收纳全部 11 个场所；
  - `NativeAccountCard` 扩展支持 `select` 下拉字段（用于 OKX 保证金模式 `cross` 全仓 / `isolated` 逐仓）以及静态托管只读态（OKX 已被 `config.oil` 托管时禁用录入与移除并展示掩码 UID 与模式）；Binance 与 Bybit 展示当前工作台导入托管状态与直达 `#/settings` 入口；
  - `web/src/NativeSpreadPage.tsx` 顶部移除 8 张配置卡片与 8 路 10 秒轮询，改为精简的已绑定场所概览条 + 「管理交易账户」按钮；下单面板选中未绑定场所时直达 `#/native-accounts/<venue>`。
- **本地预览与回滚**：离线替身 `pnpm build:web; node scripts/dev-var-screener.ts [--port 4735]`（覆盖 `#/native-accounts`、OKX 保存/移除/托管只读态与 `#/native-spread` 跳转）。**回滚**：`sudo bash install.sh --version v0.268.0`（若页面配置过 OKX 账户，先停止相关规则、结清持仓并在页面移除 OKX 账户）。

> 注：以下四节记录的「XYZ–IO 迭代」研究室页面（`#/xyz-lab`）已随独立原型机迭代彻底关停一并移除（访问 `#/xyz-lab` 回落总览页，`/api/xyz-lab` 返回 `404`，`#/varlighter` 未开启态不再引导前往 `#/xyz-lab`），内容仅作历史留档，详见 [dexspread.md](dexspread.md) 第 94 节。

## XYZ–IO r23 执行质量指标与 24/7 影子模拟对照（研究室 `#/xyz-lab`，R2，回滚版本 v0.281.1；结算待核与冻结遥测修正见 v0.284.2，回滚 v0.284.0）

- **范围与协议**：仅修改平台侧，保持既有 `127.0.0.1:18744/v1/progress`、`127.0.0.1:18745/v1/ladder` 与 `/api/xyz-lab` 仅登录会话鉴权（拒绝全部只读令牌与查询参数）不变。`src/service/xyz-lab.ts` 四路并发只读新增两个可选回环接口：`127.0.0.1:18745/v1/metrics`（`8 KiB` 上限，精确 15 键、零 `0x`、零凭据）与 `127.0.0.1:18744/v1/shadow`（`32 KiB` 上限，与原型 `compactView` 1:1 精确白名单）。面对 pre-r23 原型返回的 `403`/`404` 或未监听静默返回 `null`（零告警日志）；仅在 5xx、畸形或白名单失败时输出节流脱敏路径日志且绝不降级 `progress` 或 `ladder`。
- **页面与样式（`web/src/XyzLabPage.tsx` / `web/src/styles.css`）**：
  - 顶部「实盘执行器」面板接入可选 `ladderMetrics`（仅在主快照无 `ownIssue` 且指标自身未超过 5 秒过期时挂载，防止新旧快照混显）：显示 `carry-v3.5 · rN` 徽标、事件账本落盘健康（正常 / 落盘丢弃 / `WAL 待提交` 徽标与告警 `Callout`）、未实现 MTM、当期止损净现金、执行质量（成交/零成交/部分/追平）、逆向滑点、准备耗时 P50/P95（含决策/签名/WAL 拆解）与交易所往返 RTT、近 5 分钟主要门控拦截与拒单原因中文标签（`Object.hasOwn` 隔离原型键）；识别 `modeFlags.upgrading`（「升级核账中（只读冻结）」，不掩盖危急态或 `authorization` 等排查指引）与 `modeFlags.flatten`（复用 `flatVerified`/`posKnown` 区分「安全平仓中」「安全平仓（待核实）」「安全平仓已归零」，未知或残留净数量绝不误标已归零）；修正 `carry-v3.5` 预热态 `maxLayers` 默认 3 档、隐藏失效的 `settleCushionBp`/`holdingForFunding` 并补充 `circuit`/`liqguard`/`loss` 排查指引与新 `circuit` 文案。
  - **平仓待结清、持仓徽章守卫与冻结遥测标注（v0.284.2，R2，回滚 v0.284.0）**：`holding` 仅在 `reason` 为 `ready`/`holding_for_funding` 时使用绿色 `xyz-badge-ok`，`settlement`/`unknown`/`external` 等补齐告警排查 `Callout` 与 `xyz-badge-warn`（`checking` 回落中性徽章）。当 `state === 'holding' && reason === 'settlement'` 且 `layers === 0 && xyzQty === 0 && ioQty === 0` 时，显式区分「平仓待结清 · 损益待核」、「待核实（回传已归零 · 损益待结清）」（绝不推定为空仓）、「上轮 <方向>（待结清）」及 `SETTLEMENT_PENDING` 排查 `Callout`；核账行在 `settlement` 下追加「（损益未结清）」并以告警色突出未知现金/返还。当决策循环因平仓待结清、升级冻结、事件账本超过 6 分钟未更新，或 `minsToSettle < 60` 与 `snapshot.at` 实际整点距离偏差超过 2 分钟而冻结时，将 `minsToSettle` 改标「上次决策距整点 …（决策未更新）」（排除 `hold()` 占位 `60` 分钟避免误报）；`topGateBlocks` 则在前三项条件（平仓待结清、升级冻结或事件账本超 6 分钟未更新）下改标「上次活跃门控拦截（决策未更新）」。
  - 纯只读「影子策略对照」面板（`.panel.xyz-shadow`，`shadow !== null` 时挂载）标注「模拟 · 非实盘」，展示保守（`150ms`）与理想（`0ms`）四格汇总及最多 11 个标的的明细表。无操作按钮、内联样式和图表依赖，401 会话失效同步清空全部缓存。
  - #223（回滚 `v0.287.0`）在首列按各行 `sourceAt` 标明盘口年龄、超过 45 秒或时间未知。任一持仓缺少新鲜盘口时，该行和双账本合计 MTM 保留原值并提示历史估值。仅更新 `shadow.at` 或其他标的盘口不能恢复该行。回报过期或页面刷新失败时整份快照降级。最新盘口只用于提示全体断流，全部无源时间时仍按启动时间提示等待超时。
- **验收与回滚**：覆盖 `test/xyz-lab.test.ts`、`test/web-css.test.ts` 与无头 Chrome `web/browser/xyz-lab.test.mjs`（`1280×800` 与 `390×844` 双视口零横向溢出、零 `[style]`、零 CSP/报错）。**回滚**：`sudo bash install.sh --version v0.281.1`（零配置、零库结构与零 systemd 变更）。

## XYZ–IO 实盘执行器只读面板（研究室 `#/xyz-lab`，R2，回滚 v0.278.0）

- **范围与协议**：仅修改平台侧，不改动独立原型仓库 `xyz-io-lab`。`src/service/xyz-lab.ts` 并发只读本机回环 `127.0.0.1:18744/v1/progress` 与 `127.0.0.1:18745/v1/ladder`（`agent: false`、`maxHeaderSize: 4096`、`1500ms` 超时、`16 KiB` 上限、携带 `X-XYZ-Lab: 1`，固定回环不跟重定向）。兼容三代执行器协议（`r11` 固定加点、`percentile-v1` 动态分位、`carry-v2` 11 标的 5 档自适应及全部可空遥测字段），严格白名单校验并保留单飞合并与双路独立故障隔离。`/api/xyz-lab` 鉴权不变，仅允许已登录网页会话无参数 GET，拒绝全部只读令牌。
- **页面展示与降级**：`web/src/XyzLabPage.tsx` 顶部新增只读「实盘执行器」面板（零写入按钮、零内联 `style=`，样式位于 `web/src/styles.css` `.xyz-ladder*`），支持 2 秒刷新、5 秒回报过期、2 秒实时报价时效、单路离线/异常各自保留上次快照并隐藏过期价差、`checking`/`attention` 与 `LADDER_UNCERTAIN_REASONS`（含 `halted + uncertain/partial` 0 档）均标为待核实不推定为空仓、`halted`/`attention`/`blocked`/`authorization`/`network` 且 `sourceAt === null` 时明确提示停新/受阻未启用盘口订阅、为 `blocked`/`uncertain`/`partial`/`authorization`/`network` 提供排查指引 `Callout`、研究进度超过 30 分钟未更新明确标注不影响上方实盘与实时采集、`expectedRebateUsdc` 单独展示且明确标注实收返还暂未回传、401 会话失效同步清空双路缓存。`web/src/varlighter/VarLighterPage.tsx` 在内建 DEX 未开启或待机接管（`modules.varlighter === false`）时跳过 `/api/varlighter/*` 轮询并引导跳转 `#/xyz-lab`。
- **验收与回滚**：覆盖 `test/xyz-lab.test.ts` 与 `web/browser/xyz-lab.test.mjs`（无头 Chrome `1280×800` 与 `390×844` 双宽度，零横向溢出、零 CSP/内联样式违例）。**回滚**：`sudo bash install.sh --version v0.280.0`（若 `config.json` 写了 `"varLighter": "external"`，先按第 88 节与 `README.md` 回退说明改为 `false` 或移除）。

## XYZ–IO 迭代进展与内容（研究室，R2，回滚 v0.276.2）

工作台 `7745181` 没有对应模块，入口仍是平台研究室 `#/xyz-lab`。沿用 React、状态组件和现有样式令牌，不引入图表包。页面只创建一份订阅，可见时每两秒读取一次，隐藏时暂停。后端向原来的本机回环摘要发出 `X-XYZ-Research: 1`。旧版原型仍返回原 v1，新版可附带单独校验的研究进度。旧版平台不请求扩展，原有接口、轮次计数和服务器采集不依赖此页面。

先看当前研究任务与本任已核实轮数，再看最近发现、依据、下一步和此前的研究记录。轮数在服务器回读及明细核实后计入，交班按任区分。进度条只表示本任完成轮次。最多六条研究短句独立于八个历史验证窗口，仅按版本、起止时刻和样本数对应。采集、研究、回放和单次测时分别标明来源及时间。不得用本机性能、历史回放、无成交或工具发布代替真实交易。界面没有实盘写入、授权、账户字段、原始日志或执行地址。

独立摘要无效或老版本缺失时保留采集与回放；失联或过期时保留可核实的上次读数并提示时间。手机先读当前课题和结论，点击或用键盘查看证据。无新链接参数、浏览器持久化或额外轮询。验收使用 1280 和 390 宽度替身，覆盖在途、交接、过期、异常、窗口分离、无数据、键盘焦点、页面宽度和 CSP。

## XYZ–IO 迭代（研究室，R3，回滚 v0.275.0）

工作台 `7745181` 无对应页面。沿用平台拦截统计页、状态组件和表格，不复制工作台样式。研究室 `#/xyz-lab` 独立懒加载，用 `useLiveResource` 只订阅一份小型摘要。React 直接显示带单位的七标的统计表、一份最新进度和最多八次可展开的历史，无新增图表包和逐帧刷新。最新采集、研究进度与回放时段分开标时，延迟或重连时保留可核实的旧值，未知项不补零。手机优先显示状态和结论，详细表格在自身容器内滚动，提供键盘可操作的刷新与详情。不新增过滤器、浏览器持久化、导出或资金操作。用替身在 1280 和 390 宽验收导航、状态变化、CSP 和页宽。
八组导航全部可见且桌面高度不超过 840 时，展开态侧栏菜单最小高度调整为 26px。全量 27 项导航在 1280×800 下保留两列，无需纵向滚动。历史按窗口键保持已展开状态，新记录到达不会折叠在读的记录。

## 跨所资金费套利监控页（`#/funding-arb`，R2，回滚版本 v0.287.1）

- **已结算优先（R2，回滚 v0.288.2）**。榜单、自选与详情标明历史净年化的来源、回本实际依据及本地采样稳定度。进入详情沿用所选窗口和成本设置。结算历史按合约在后台分批回补，前端复用原轮询。曲线和同向、翻转统计只用本地样本。详见 [统计口径](funding-arb.md#41-历史均值与回本优先采用已结算费率r2回滚-v02882)。

- **对照与定位**：工作台无同功能页面；挂载在侧栏「策略与风险」工作区 `资金费组合` 之后（`#/funding-arb` 与 `#/funding-arb/<crypto|equity>/<SYMBOL>`，两列同排零增高，`shell.modules.fundingArb` 为真时显示）。组件（`web/src/FundingArbPage.tsx`、`web/src/FundingArbAlertsPanel.tsx`、`web/src/funding-arb-form.ts`）与专属样式（`web/src/funding-arb.css`）全量懒加载，不改动首屏 `styles.css`，零内联 `style=`、零 `<script>`、复用已有 `Scale` 图标，满足 600 KB 首屏预算与严格 CSP。
- **页面区块**：页头（12 所在线健康胶囊与展开状态面板、折叠式飞书 Card 2.0 告警配置面板、单飞 10s 冷却「立即刷新」）、4 格核心 KPI、自选套利对（上限 50 组，含实时净年化、历史稳定度、实盘开/平盘口价差、同币种更优腿推荐横幅、内联新增/编辑与二次确认移除）、全市场机会榜（`每币最优`/`全部组合`、`24h`/`3d`/`7d`、`Taker`/`Maker`、Var `base`/`1k`/`100k`、历史/实时回本口径、分类/场所/稳定度/排序/搜索筛选、分页与合资格原生跨所套利一键跳转）；单币详情页提供双腿选择器与方向互换、3 线同步 `SvgPlot` 历史走势（>30 分钟断线 + 0% 基线）、按需真实已结算资金费率核验卡（Kraken 按已完成小时统计，Variational 标注不支持）与 12 所横向对比矩阵。
- **本地预览、验证与回滚**：离线零外网替身 `pnpm build:web; node scripts/dev-funding-arb.ts [--port 4745]`；无 DOM 纯函数单测 `web/test/funding-arb-form.test.mjs`，真实无头 Chrome `1280×800`（全量 28 项侧栏零纵向滚动）与 `390×844` 验收 `web/browser/funding-arb.test.mjs`。**回滚**：`sudo bash install.sh --version v0.287.1`（独立库 `funding-arb.sqlite` 留存磁盘无害，无配置/主库/systemd 变更）。

- **回补诊断（R3，回滚 v0.299.0）**　沿用机会榜的进度表与模块样式。点击全市场或场所的任务数量展开一个明细区，15 秒刷新，切换范围或停采取消旧请求。手机逐项排列，缺口和重试时间以 UTC 显示，汇总时间沿用本地时间。跨计价币复盘显示空减多的已结算费率差（%），没有汇率依据时不展示模拟净额。

- **多腿配比和筛选（2026-12-28，R2，回滚 v0.397.0）**　沿用延迟加载的 `FundingArbMultiLeg` 和本页样式。标的旁列出观察原因、持有期净额和保守净额。摘要只给达标组合的极值。筛选记在现有偏好中，切换时回到第一页。手机主表分两列排列，展开后的两张明细表仍可分别横滑。计算和筛选规则见[多腿求解的配比和达标筛选](funding-arb.md#多腿求解的配比和达标筛选)。

- **原生跨所 4/6/8 腿单所保证金对冲求解器（2026-12-26，R2，回滚 v0.389.1）**　工作台无同功能页面；挂载在 `#/funding-arb` 页内顶部 `section` 页签栏（「多腿求解」），不改动 `web/src/workspace-nav.ts` 全站 30 个顶层导航项与首屏包体积预算。组件 `web/src/funding-arb/FundingArbMultiLeg.tsx`、无 DOM 纯函数 `web/src/funding-arb/funding-arb-multi-leg-form.ts` 与 `.aster-desk .funding-arb-*` 作用域样式随本页按需懒加载，零内联 `style=`、零 `<style>`/`<script>`，宽表包裹 `.table-wrap` 内部横向滚动；使用 `useLiveResource` 仅在「多腿求解」页签激活时轮询 `GET /api/funding-arb/multi-leg`，切走即停，离线或失败保留上次快照并标明陈旧。提供 4/6/8 腿与双所/多所环路筛选、锚定标的 `anchorSymbol` 定向护盾求解、4 格 KPI、四维评分（资金利用率 / 收益 / 开平磨损 / 稳定性）排行榜及可展开的「单所保证金压力与配资建议表 + 逐标的跨所对拆解与 `#/native-spread/...` 跳转」。详见 [原生跨所 4/6/8 腿资金费率套利求解器](funding-arb.md#原生跨所-468-腿资金费率套利求解器2026-12-26r2回滚版本-v03891)。

## CrossEx KORU / EWY 名义组合（2026-12-21，R3，回滚 v0.343.0）

在对应交易页显示标记与指数缺口、基差、持仓净浮盈和预估资金费。展开后读取除息监控并展示常规时段日内指数收益回归，约每 10 秒取样，12 至 89 组，超过 30 秒断流或跨日重算，估算值仅供观察。委托区可比较挂单腿，填选开仓条件、风险额度和退出条件。平仓比例只填表，修复须预览确认。调仓区明确独立金额触发及可选限额。见 [CrossEx 实现及核验口径](crossex.md#实现及核验口径)。

## CrossEx 分时等股对冲（R3，回滚 v0.302.1）

双盘口增补（回滚 v0.304.1）沿用原页面表格与主题。桌面与手机都按普通 Gate、含 RPI Gate、所选空腿三列同时显示本批对照。仅盘口组件接收同源 SSE，后端按需订阅交易所公共 WS，页面隐藏、切腿、切页断开旧流。状态与账户保留两秒轮询，实盘参数、预览与确认均不读推送。来源、回退和时效见 [CrossEx 双盘口](crossex.md)。

对照工作台 project_aggregation@7745181 的 modules/crossex/src/TradingTerminal.tsx 和 PositionsPanel.tsx。工作台没有 KORU 分时页面，未复制旧执行面或样式。交易中心的 #/crossex 使用平台的交易面板与主题令牌，独立懒加载 CrossExPage.tsx 和 crossex.css。桌面并排展示双腿报价、保证金、分时委托与任务，手机按单列阅读。按批量比较开平深度均价，按总量估算 IM/MM，旧行情有时间提示并禁用预览。use-live-resource 负责两秒轮询，表单转换在 crossex-form.ts，确认编号和断线回执走平台交易请求。构建后用 node --test "web/browser/crossex-*.test.mjs" 验收 1280 与 390。配置、单写者边界与回滚详见 [CrossEx](crossex.md)。

## 策略级绩效归因与执行质量页（`#/analytics`，R2，回滚版本 `v0.311.0`）

- **对照与定位**：工作台无同功能页面；挂载在左侧栏「总览与资产」工作区「总览驾驶舱」之后（`#/analytics`，名称「绩效归因」，总是显示）。组件（`web/src/AnalyticsPage.tsx` 经 `memo` 包裹、`web/src/analytics-model.ts`）与独立样式（`web/src/analytics.css`）全量懒加载，不改动 `index.css`，零新增依赖、零内联 `style=`、零 CSP 违例。
- **页面区块**：时间窗口切换（`7d` / `30d` / `90d` / `all`）、4 格组合绩效 KPI（累计收益与策略已实现对照、最大回撤及峰谷恢复日、年化夏普/索提诺及样本数校验、跨策略执行质量概览）、基于 `SvgPlot` 的联动净值曲线与动态回撤曲线（`tooltip={() => null}` + 联动读数栏）、策略级 PnL 归因拆解表（含模拟 vs 实盘偏差、纯模拟盘排除标注与数据口径说明）、跨策略执行质量总览表，以及归因/日频/执行三类 CSV/JSON 直链下载导出。
- **验收与回滚**：覆盖 `test/analytics.test.ts` 与无头 Chrome `web/browser/analytics.test.mjs`（`1280×800` 与 `390×844` 双视口零横向溢出、零 `[style]`、零 CSP/console 报错及下载导出验证）。回滚直接切回 `v0.311.0`，零库结构与配置迁移。

## 工作台底部行情滚动条（R2，基础版回滚 `v0.321.1` / 设置与持仓导入回滚 `v0.322.2`）

- **对照与定位**：工作台无同功能组件；作为全局外壳底栏挂载在 `TerminalShell.tsx` 底部（桌面贴合视口底边，现有 `.topbar-right` 状态栏自动上移 `--ticker-height: 30px` 与其错层不遮挡，左侧栏保持全高；移动端 `<= 760px` 贴在 `.mobile-quick` 快捷导航上方，高 `28px` 且隐藏交易所名与状态文字；短屏 `<= 760px && <= 460px` 自动隐藏并清零底部占位）。基础样式收敛在 `web/src/ticker-tape.css`，设置弹窗与样式（`web/src/TickerTapeSettingsDialog.tsx`、`web/src/ticker-tape-settings.css`、`web/src/ticker-tape-form.ts`）通过 `React.lazy` 与 `createPortal` 按需分包加载，不增大首页首屏包体与首轮请求数；全部使用 `tokens.css` 令牌，零内联 `style=`、零 `<script>`、零新第三方依赖。
- **数据来源、设置持久化与隐私边界**：
  - `GET /api/ticker-tape`（仅页面登录会话访问，只读令牌 `403 read_only`，拒绝查询参数 `400 invalid_query`，支持 `ReadViewCache` `204` 协商与增量补丁；`/api/shell` 在装配时声明 `tickerTape: true`）返回实时聚合行情及当前速度档位 `speed`、配置版本 `configRevision` 与持仓关注标志 `fromPosition`。
  - `GET/PUT /api/ticker-tape/config`（同样仅页面登录会话访问；`PUT` 受 `x-pa-executor: 1` CSRF、严格键白名单 `exactKeys` 与乐观锁 `expectedRevision` 保护，冲突返回 `409 config_changed` 及最新 `current` 视图）由 `src/service/ticker-tape-config.ts` 独立持久化至 `<dataDir>/ticker-tape-config.json`（`lstatSync` 拒绝符号链接/非常规文件、16 KiB 上限、临时文件 `fsync` + `0o600` + `renameSync` 原子落盘，坏文件自动回退默认并上报 `storageError`，零 SQLite 与 `config.json` 迁移）。
  - 持仓自动导入（`src/service/ticker-tape-positions.ts` 与 `AssetStore.cachedHeldPositions()` / `positionsService.peekHeld()`）仅同步读取进程内已有实盘持仓快照（资产中心缓存、原生跨所组合、CrossEx、除息套利、Bybit 期权、原油/海力士/金油双腿及 Apyx 脱锚/循环贷），跳过模拟/观察/已平/零仓/过期（`>30 分钟`）及已吊销凭据；经 `verifiedEquityTicker`、期权合约剥离与 `normalizeCryptoBase` 归一后过滤稳定币，**严格只输出公开标的代码与可选 `fromPosition` 布尔标记**，绝不暴露数量、方向、名义金额、盈亏、账户名、UID 或钱包地址。
  - 聚合器（`src/service/ticker-tape.ts`）遵循「板块总开关优先于持仓导入」与「专项卡片去重优先于同名永续」（`CL`/`BZ`→原油、`XAU`→黄金/金油比、`SKH`/`SKHY`→海力士、`ANT`→Anthropic），默认开启自动导入持仓、持仓置顶与「持」徽章标注（无持仓时与 `v0.322.0` 完全一致），上限约束为自选 24 个、额外持仓 16 个、总条目 36 条，候选目录按需仅在打开设置弹窗时计算（最多 300 条）。
- **交互、隔离与新鲜度**：`web/src/TickerTape.tsx` 经 `memo` 与独立 `useLiveResource`（5 秒轮询）隔离，避免触发 `App` 或主内容区重渲染；支持离散 `data-speed`（`xs`–`xl`）× `data-pace`（`slow`/`normal`/`fast`）无缝 CSS 循环滚动、悬停/聚焦/页面隐藏/打开设置弹窗/手动暂停（`tp:ticker-tape-paused:v1`）、`prefers-reduced-motion: reduce` 降级为单组横向可滚静态带、收起与底栏恢复（`tp:ticker-tape-collapsed:v1`，收起时停止轮询）；设置弹窗支持板块开关、自选品种搜索/手动输入/上下排序/移除/恢复默认品种、自动导入持仓开关与预览（含跳过无公开行情计数与手动刷新）、三档滚动速度、保存即时失效并重拉 `/api/ticker-tape`，以及 `409 config_changed` 下保留未保存草稿并提供「载入最新配置」（L089）；所有板块关闭后仍保留底栏设置按钮供随时重新开启，关闭弹窗自动归还焦点。条目点击按会话可用入口跳转，前端经 `parseTickerTapeView` / `parseTickerTapeConfigView` 强校验载荷并通过本地时钟二次复核新鲜度（L049）。
- **验收与回滚**：覆盖 `test/ticker-tape.test.ts`、`web/test/ticker-tape.test.mjs`、`test/asset-positions-service.test.ts`、`test/read-view.test.ts`、`test/architecture.test.ts`、`test/web-css.test.ts`、`web/browser/ticker-tape.test.mjs`、`web/browser/loading.test.mjs`（首屏预算、零新增首轮 API、设置分块按需懒加载）与外壳回归测试；基础版审查见 [2026-12-18-ticker-tape.md](reviews/2026-12-18-ticker-tape.md)，设置面板与持仓导入审查见 [2026-12-18-ticker-tape-settings.md](reviews/2026-12-18-ticker-tape-settings.md)。回滚至 `v0.322.2`（`e2c0dab4`）完全无损（残留的 `ticker-tape-config.json` 会被旧版安全忽略）。

## 总览 Gate 双池保证金与跨模块 API 复用（`#/overview`、`#/settings`、`#/asset`，R3，回滚版本 `v0.325.0`）

- **对照与定位**：工作台无同功能面板；复用总览驾驶舱（`web/src/overview/`）、设置页（`web/src/settings/`）与资产连接页（`web/src/asset/AssetConnections.tsx`）既有设计令牌，新增独立懒加载样式 `web/src/settings/credential-reuse.css`、纯表单模块 `web/src/settings/credential-reuse-form.ts` 与面板组件 `web/src/settings/CredentialReusePanel.tsx`，零内联 `style=`、零 `<script>`、不改动 `styles.css` 与首屏分块。
- **页面行为**：
  - `#/overview`「跨所保证金水位与维持保证金率」同时展示 Gate 常规账户（统一多币种/组合/单币种或经典永续）与 `gate-crossex` 独立清算池两行，附账户模式徽章、复用来源徽章、脱敏 UID、陈旧与权限诊断提示及倒数口径换算说明，直达 `#/settings` 调整复用。
  - `#/settings`「跨模块兼容 API 复用」面板通过 `GET/POST /api/credential-reuse`（仅登录会话 + Step-Up 二次验证，拒绝只读令牌）展示可用来源状态与 4 个白名单消费端下拉绑定；启用「资产账本复用交易 API 只读」时经 `useDialogGuard().confirm` 显式二次确认并携带 `confirmTradeKeyRead: true`，另折叠展示系统内置共享链路与策略写密钥隔离边界。
  - `#/asset` 连接卡片在 Gate / Hyperliquid 走跨模块只读复用时显示「已互通」状态、来源提示与 `#/settings` 入口，操作按钮显示「配置独立连接」，未存独立连接时不展示断开按钮。
- **验收与回滚**：纯表单单测 `web/test/credential-reuse-form.test.mjs`，后端单测 `test/credential-reuse.test.ts`、`test/gate-margin-cache.test.ts` 与 `test/global-risk.test.ts`、`test/asset-sync.test.ts`、`test/asset-positions-service.test.ts`、`test/read-token.test.ts`、`test/security-audit.test.ts`，无头 Chrome 验收 `web/browser/overview.test.mjs` 与 `web/browser/credential-reuse.test.mjs`（`1280×800` 与 `390×844`）。**回滚**：`sudo bash install.sh --version v0.325.0`（`credential-reuse.json` 留存数据目录无害，零 SQLite schema 变更）。

## v0.345.2 页面回归修复（R3）

web/src 的 eth-browser-wallet 保持异步发现前后的钱包选择，apyx-vault-shared 只在提供者变化时重新订阅，不改签名授权。svg-plot-geometry 保留 Apyx 阶梯跳点、缺口和真实时间，连续曲线保留按像素抽样。CrossEx 双入口按场所和计价币展示，全部成交按实际流列出筛选场所，非 USDT 计价说明不折算合计成本，chain-arb 在报价失效时撤下旧收益，asset 返回实际刷新任务，金额格式化保留精度。复用现有 React 与 SVG、轮询和交互，异常不替换已选钱包、不编造数值。桌面与手机用离线替身验证。无数据和路由变动，核清未决后可回退 v0.345.1。

## 除息套利 Bitget 50× 跨所四腿 + 海力士保证金护盾页签（`#/exdiv-arb/bitget-koru`，R3，回滚版本 `v0.367.0`）

### 分批、只减调仓与单户交接修复（R3，回退版本 `v0.369.1`）

- 开仓使用已保存的对手所、KORU 单边单批上限、海力士比例和拆分方式。OKX 可指定一个对手账户或让池选择。平仓的金额与单批上限按 KORU 单边名义填写。一键全平会同步切换退出方式，保留单户筛选。预览列出各腿计划合计、预计批数与每批上限，确认弹窗重列账户和批次。执行时按已核清成交调整护盾，停止续批后继续核对原单。空闲停止明确提示当前没有可停止的任务。
- 调仓只减各合约跨所净敞口的多余量，可限制允许减仓的账户。空仓或已配平时不能提交。需要加仓补腿时另做修复预览。原号核单覆盖全部账户。交接选择 `sync_remote` 时须选择单户并勾选核实，切换账户和模式后重新勾选。仅下修本模块账本数量，保留已有外仓，不认领新增仓位。
- 每次保留一份预览。交易参数、账户、归属仓位、任务或配置版本改变时撤下旧预览，并丢弃变更前发出的迟到响应。确认后再次检查有效期和当前状态。快照到期后须重填、保存并核实下一期条款，仍可只减。轮询中断或标签恢复核对期间暂停确认。
- 总览用已保存的单批金额。试算器草稿经独立的只读 `POST /preview/plan` 算出逐腿深度成本、结算时点、双边压力及约束上限。修改草稿不改变委托。实际数量、间隔和账户以开平仓预览为准，须人工确认。分时任务显示已核清批数与下次等待截止时间。
- `BitgetDecision.tsx` 复用 SvgPlot。入场价差单位为 bp，权益减维持保证金为 USDT，保留最新 180 个采样，间隔超过 15 秒断线。资金费支出为正、账户流水收入为正，均按 UTC+8 展示。额度缺少维持保证金时不推算，持仓账与账户流水分开。
- 复用现有页面样式。表单和浏览器用例见 `web/test/bitget-koru-form.test.mjs`、`web/browser/exdiv-bitget-koru.test.mjs`。回退前先核清在途、挂单和残腿，按[四腿复核修复](exdiv-arb.md)保留独立账本及配置，旧版禁止恢复四腿实盘。

### 首版记录

- **对照与定位**：完整替换旧单所 `#/exdiv-arb/okx-koru` 子页签（旧 `#/exdiv-arb/okx-koru` 访问回退总览，不留死路由或别名）；挂载于 `#/exdiv-arb` 下第 5 子页签 **「Bitget 50× 四腿」**。组件位于 `web/src/exdiv-arb/{ExDivBitgetKoruTab.tsx,BitgetKoruAccountsPanel.tsx,BitgetKoruPreviews.tsx,use-bitget-koru.ts,bitget-koru-form.ts}`，样式位于 `web/src/exdiv-arb/exdiv-arb.css`（`.exdiv-bg-*`），全量使用设计令牌、零内联 `style=`、零 `<script>`，兼容严格 CSP。
- **核心交互与防误操作**：
  - 固定禁止反向徽标（Bitget 仅允许多 `KORUUSDT` + 空海力士）。
  - **两步派息条款强门禁**：字段与 `src/exdiv-arb/bitget-koru/types.ts` 1:1 对齐，只减窗口状态读 `risk.reduceOnlyWindowActive`；编辑任一条款字段自动清零 `confirmed` 与勾选框，须先点击「保存条款」（`confirmed: false`），无未保存改动后再携带 `expectedRevision` 与 `dividendTerms.expectedTermsHash`（纯 JS FIPS 180-4 SHA-256，与后端逐位一致）二次确认。
  - **预览→执行防漂移**：开仓表单明示 `defaultSliceUsd`/`hynixRatio`/`hynixSplitMode` 为已保存配置只读值；执行请求原样携带 `previewId`、`requestDigest`、`expectedTermsRevision`、`expectedTermsHash` 与完整原参数；修改表单或进入 `configDirty` 即清旧预览；行内「只减」「修复」显示当前单户筛选条并支持一键清除。
  - **安全与权限**：14 条写/凭据路由均带 `requestId` 幂等与 Step-Up 分级（`open`/`close`/`stop`/`rebalance` 归 `trade` 档），20 条 `/api/exdiv-arb/bitget-koru/*` 路由对只读令牌全部 403；明文密钥仅存组件内存并于保存、切页、卸载及 `window.pagehide` 清零；`stop` 急停使用独立 `stoppingRef` 不被 `busyRef` 锁死；`REFUSAL_HINTS` 由单测动态扫描 `src/exdiv-arb/bitget-koru/` 全部 `BitgetKoruError` 错误码确保零漏项。
- **验收记录**：`web/test/bitget-koru-form.test.mjs`（9/9）、`web/test/api.test.mjs`（20 条路由分类）与无头 Chrome `web/browser/exdiv-bitget-koru.test.mjs`（1280×800 与 390×844 双视口零 CSP 违规、零内联 `style=`、零横向溢出，覆盖两步条款确认、OKX `source`/`Override`、409 `preview_stale`/503 降级提示、`busy` 急停、凭据清零与旧 `#/exdiv-arb/okx-koru` 回退）全部通过。

## 除息套利 OKX 原生 1:3 Maker-Taker 页签（历史已替换，保留记录；`#/exdiv-arb/okx-koru`，R3，回滚版本 `v0.354.0`）

- **对照与定位**：工作台无同功能页面；挂载在 `#/exdiv-arb` 既有交易中心入口下的第 5 子页签 `#/exdiv-arb/okx-koru`（「OKX 原生 1:3」），不新增顶层导航项，零改动 `workspace-nav.ts` 与 `App.tsx`。切入 `okx-koru` 页签时自动隐藏 `CrossDesk` 与原 4 个子页签，避免与 CrossEx 专户实盘混淆；沿用 `web/src/exdiv-arb/exdiv-arb.css`、`StateViews.tsx`、`use-live-resource.ts`、`domain-trade-requests.ts`、`DomainTradeRecovery.tsx` 与 `tokens.css` 语义令牌，新增 `web/src/exdiv-arb/{ExDivOkxKoruTab.tsx,use-okx-koru.ts,okx-koru-form.ts}`，零内联 `style=`、零 `<script>`、满足生产严格 CSP。
- **交互边界与权限安全**：
  - **轮询隔离**：仅在 `#/exdiv-arb/okx-koru` 页签激活且页面可见时以 4 秒间隔轮询 `GET /api/exdiv-arb/okx-koru/state`，切离页签立即停止轮询；写操作与刷新后触发状态缓存失效（L089）。
  - **账户与凭据清零**：支持 3 选 1 OKX 原生全仓来源（`dedicated` 专户 `exdiv-okx-account.json` / `native` 交易账户 / `oil` 托管全仓），页面明示「资产总账 OKX Key 为只读用途，永不参与本策略下单」；专户录入表单的 `apiSecret` 与 `passphrase` 仅存组件局部内存态，保存成功、切离页签或卸载时立即清零，永不落入浏览器存储、URL 或控制台日志。
  - **编号交易与只读令牌隔离**：全部 8 类写操作（`okx-config`/`okx-open`/`okx-close`/`okx-stop`/`okx-rebalance`/`okx-reconcile`/`okx-repair`/`okx-handoff`）统一走 `submitDomainTrade('exdiv-arb', ...)` + `request-ids.ts` 编号幂等与 `DomainTradeRecovery` 恢复；全部 10 条写/凭据路由均受 Step-Up 二次校验保护；全部 16 条 `/api/exdiv-arb/okx-koru/*` 路由拒绝只读令牌（返回 403），且 `GET /api/exdiv-arb/state` 的只读投影不泄露任何 OKX 字段。
- **页面区块**：顶部状态/故障横幅（降级、`ledgerBlocked`、`attention`、L205 占仓提示与编号交易恢复条）→ OKX 原生全仓账户与来源面板 → 双腿盘口/新鲜指数价/`groupId=4` 费率试算与 `2026-12-29 09:00 UTC+8` 切价及美股收盘（含 12/24 13:00 ET 半日市）倒计时 → 3× EWY Maker + 1× KORU Taker 分批预演确认开仓与停发续批 → 归属持仓与 `reduceOnly` 按比例/股数/一键全平 → 美股收盘前 EWY 单腿调仓（手动预演确认与自动调仓护栏配置）→ `attention` 残腿与未决修复控制台（原号核单 `reconcile`、限价补齐 `hedge_fill` / 只减清理 `reduce_residual`、L233 双读人工交接 `flat_confirm` / `sync_remote`）→ 横向可滚最近任务与订单审计明细表（`.exdiv-table-wrap`）。
- **验收与回滚**：无 DOM 纯表单单测位于 `web/test/okx-koru-form.test.mjs`，无头 Chrome 离线双视口验收位于 `web/browser/exdiv-okx-koru.test.mjs`（覆盖 `1280×800` 与 `390×844` 零报错、零 CSP 违规、零横向溢出、切页清零凭据与完整开/调/平/恢复交互，支持 `OKX_KORU_SCREENSHOT_DIR` 输出验收截图）。**回滚**：先关闭 OKX 自动调仓、停止在途任务并核清 `attention` 与 OKX 持仓/挂单，随后执行 `sudo bash install.sh --version v0.354.0`；独立库 `exdiv-okx-koru.sqlite` 与专户凭据 `exdiv-okx-account.json` 留存磁盘无害，主库、`exdiv-arb.sqlite` 与 `config.json` 零迁移无损回退。
- **二期多账户 40× 甜点档凭据池与全局单令牌轮转（R3，回滚版本 `v0.358.2`）**：
  - **组件拆分与零内联样式**：新增 `web/src/exdiv-arb/OkxKoruPoolPanel.tsx`（保留 `data-testid="okx-account-panel"` 与 `okx-dedicated-form`，`!state.pool` 兼容回退一期单户卡片）与 `web/src/exdiv-arb/OkxKoruPreviews.tsx`（4 类预演分摊表），`exdiv-arb.css` 全量使用语义设计令牌与原生 `<progress className="exdiv-okx-cap-bar">` 进度条，零内联 `style=`、零 `<style>`/`<script>`，严格满足生产 CSP。
  - **多账户总览与预演交互**：4 格池级 KPI 总览（全池仓位/名义/40× 余量、全池 IM/MM 与综合有效杠杆/最低缓冲率、独立 `useCoarseNow` 单令牌持有人/轮转进度/批间冷却倒计时、故障隔离策略 `pause_all` [默认] 与 `isolate_faulty` [二次弹窗确认] 及同主号 SMP 提示）、池级默认硬帽条（默认 `935` 股 EWY / `50,000` 股 KORU 与 950 股跨档硬顶开关）、`.exdiv-table-wrap` 包裹的 7 列多账户表（含单号行内编辑/凭据轮换/启停/单号只减/残腿直达修复/安全移除及一键接入 `native`/`oil` 全仓账户）；开仓/平仓/调仓预演逐行展示各账户分摊与杠杆档位，收盘调仓支持 `tierCrossBlocked` 硬顶拦截与 `tierCrossRequiresConfirm` 950 股显式确认复选框；审计表支持按账户筛选。
  - **安全与权限边界**：新增 4 条池路由（`/accounts/{add,credentials,update,remove}`）全部纳入 `wallet_credential` Step-Up（共 14 条写/凭据路由，含 `/api/trade-requests/v1/write/*` 规范路径）并拒绝只读令牌（全模块 20 条路由均返回 403）；`/accounts/update` 与 `/accounts/remove` 走 `okx-account-update` / `okx-account-remove` 编号交易幂等，凭据录入/轮换走普通 `api()` 且在提交成功、取消/清零、SPA 切页组件卸载及 `window.pagehide` 4 处自动清零内存密钥（不因切换窗口或密码管理器复制粘贴触发清零），报错文本经 `redactCredentialError` 脱敏。
  - **双视口验收记录**：`web/test/okx-koru-form.test.mjs`（18/18 通过）与无头 Chrome `web/browser/exdiv-okx-koru.test.mjs`（4/4 通过，一期单账户回归 + 二期 3 账户多账户池全流程 + 二期 R3 凭据轮换/预演修订对齐/L089/孤儿行与满帽错误交互专项），在 `1280×800` 与 `390×844` 双视口实测零 `console.error`、零 `pageerror`、零 CSP 违规、零非空内联 `[style]`、页面主体零横向溢出，`.exdiv-okx-pool-table` / `.exdiv-okx-alloc-table` / `.exdiv-okx-audit-table` 在 `.exdiv-table-wrap` 内独立横向滚动，390px 下表单字号、`.exdiv-okx-scope-bar .exdiv-field` 高度与按钮可达性验收通过。

## 全局壳层、设计令牌一致性、零内联图表与 17 页体验及前端性能升级（R2，回滚版本 `v0.392.2`，兼容 `v0.392.1` / `v0.391.2`）

- **全局设计令牌、按钮与表格规范**：
  - `tokens.css` 补充 `--backdrop-bg` 遮罩令牌（统一 `styles.css` 与 `updates-dialog.css` 弹窗背板），`crowdsec.css` 修正 `--font-mono` 引用。
  - `styles.css` 用零特异性 `:where(.button)` 提供等同 `.secondary` 的默认底色与边框，并全局定义 `.button.ghost`；`LazyBoundary.tsx` 接入 `<StatePanel kind="error">` + `.button.primary`（区分分块加载失败与组件渲染异常）；`TokenRegime*`、`DailyReportPage`、`SecuritySettingsPanel`、`AssetPage`、`AssetConnections` 补齐 `.secondary` / `.danger` / `.ghost` 语义类与禁用按钮原因 `title`。
  - `styles.css` 将 `table.data td` 默认文字色降为 `:where(table.data td)`，使 `.ok` / `.err` / `.an-up` / `.an-down` 涨绿跌红语义色在单元格上直接生效，并统一 `table.data :is(th, td).num { text-align: right; }` 与等宽 `tabular-nums`。
- **零内联样式 `<SvgPlot>` 与实时轮询悬停保持**：
  - `svg-plot.tsx` 移除运行时 `node.style.left` 写入，改为按光标处于绘图区左/右半幅切换 `[data-dock="left"|"right"]` 纯 CSS 停靠配合 SVG `<line>` 精确准星，悬停态全页保持 `0` 内联 `[style]`；实时轮询推进 `xDomain` 右边界时保留仍落在有效区间内的悬停时间点。
- **壳层与 17 个非交易台页面体验升级**：
  - **壳层（`TerminalShell` / `App` / `shell.css` / `ticker-tape.css`）**：31 模块展开侧栏紧凑间距阈值上调至 `max-height: 940px`（消除 `1280×900` 纵向裁切），`.open-pages` 补左分隔线与中键关闭标签，移动端顶栏消除 `6px` 透明漏缝并在横屏矮视口保留紧凑 `急停` 按钮；`chain-arb` 纳入 `aster` 容器包装；已关闭模块统一渲染带 `#/settings` 引导的空态面板。
  - **总览 / 归因 / 资产 / 日报 / 机会 / 回放 / 运维与设置**：`OverviewPage` 统一两位小数 USD 金额并将双列断点调至 `1040px`；`AnalyticsPage` 开启悬停激活点与列头双向排序，底栏合计将完整闭环模块与局部记账模块分列展示以保持 `毛利 + 资金费 − 手续费 = 净收益` 恒等；`AssetPage` 固定页头与子页签栏、支持 `#/asset/<tab>` 路由并将后台同步与用户写锁解耦，`AssetPositions` 增加组合 KPI、搜索/非空筛选、窄屏首列 `sticky` 与失败账户快速定位；`DailyReportPage` 补折叠箭头、历史查看回顶与盈亏着色；`MonitorPerpetual` 合并重复类别控件并在分栏模式右缘固定 `交易入口` 列；`NewsPage` 与 `MonitorMoves` 补手动刷新与 `useCoarseNow` 相对时间推进；`VarScreenerPage` 补全列双向排序 + `aria-sort`；`TokenRegimeTriplePlot` 收敛为真实采集的 `1h / 4h` 粒度；`ReplayPage` `xTick` 统一本地时区并默认收拢低频高级参数；`LogsPage` / `AuditLogPage` 切换筛选时自动提交未回车草稿，`StatusPage` 顶栏刷新联动全页子面板，`SettingsPage` / `FeishuAlertsPage` 顶部补充页面内快速跳转条。
- **前端包体、只读缓存与隐藏页零轮询（`perf(web)`）**：
  - `MonitorPage.tsx` 剥离顶层 `../monitor-perpetual/perpetual*.css` 静态导入，仅随 `MonitorPerpetual` 懒加载按需拉取；`use-live-resource.ts` `isFundingArbKey` 纳入 `/api/funding-arb/multi-leg`；`read-view-client.ts` 缓存已解析只读快照引用，在 `HTTP 204` 版本未变时零 `JSON.parse` 原引用返回；`App.tsx` 在 `/api/shell` 结构未变时复用原引用并隔离 `TerminalShell` 重绘；`use-perpetual-depth-verify.ts` 与 `use-perpetual-feed.ts` 在 `document.hidden` 时暂停后台深度校验与超时 SSE，切回可见立即恢复。

## 合约价差独立入口（`#/perpetual`，2026-12-30，R2，回滚版本 `v0.418.0`）

- **导航与路由**：在「市场与机会」（`market`）工作区将「合约价差」从「行情监控」（`#/monitor`）子页签拆为独立一级入口 `#/perpetual`（紧随「行情监控」，图标复用 `TrendingUp`，不增加首屏包体与入口分块）。「行情监控」仅承载 Anthropic、原油、金油比、海力士与异动行情，且仅在至少有一项可用时显示侧栏入口；服务只启 `perpetual` 时隐藏「行情监控」，直访 `#/monitor` 显示空态引导链接至 `#/perpetual`（旧 `localStorage['monitor:market:v1'] === 'perpetual'` 自动回退至首市场）。移动端底栏快捷入口在仅启 `perpetual` 时由「行情」自动回退为「价差」。
- **共享开关状态与懒加载隔离**：抽离 `web/src/monitor/monitor-state.ts` 供 `MonitorPage.tsx` 与独立懒加载页 `web/src/monitor-perpetual/PerpetualPage.tsx` 复用同一 `/api/monitor/state` 读取与「运行监控」开关状态机（代次核对、`control_conflict`/未知结果自动重读、关闭态卸载面板、401 登出与防双击锁）。`PerpetualPage.tsx` 静态导入 `monitor.css` 再懒加载 `MonitorPerpetual.tsx`，保持原有样式层叠顺序且开关开启时与状态请求并行预取分块。
- **旧深链与站内链接兼容**：`web/src/route-parse.ts` 提供 `legacyPerpetualRedirect`，由 `route.ts` 在组件挂载前同步将 `?monitor=perpetual...#/monitor` 与 `#/monitor?monitor=perpetual...` 无痕规范化至 `#/perpetual` 并保留全部 `perpView`、`chart*`、`symbol`/`longExchange`/`shortExchange` 与无关查询参数。`#/perpetual` 内的图表/持仓/资金费排行链接不再写入 `monitor=perpetual`，避免切回 `#/monitor` 被弹回。同步更新 `ChainArbPage`、`CrossExPage`、`NativeSpreadPage`、`fundingbook-form.ts`、行情滚动条永续项跳转（`src/ticker-tape.ts`）与总览驾驶舱永续监控卡片链接（`src/service/global-risk.ts`）。不改动后端 HTTP 接口、配置与存储结构，回退至 `v0.418.0` 无需迁移。
