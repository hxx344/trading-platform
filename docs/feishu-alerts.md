# 飞书告警开关与值班治理

## 双腿执行与账户风险（第一批，回退 v0.416.1）

- 原生规则转人工及连续 60 秒异常受阻、受阻解除、疑似 ADL 启动、核单与结果分级投递。正常等待目标价差、费差或冻结窗口不报故障。通知按事件去重，投递与交易分开。CrossEx 全部组合按提交后状态分进度与异常，包含人工接管和 ADL。
- 两边的保证金开关各自独立。后台约每 15 秒巡检，原生使用执行账户本地快照，CrossEx 通过专户只读账户和持仓，不读取订单。按初始、维持占用 70% / 55% 提醒、85% / 75% 高危，分别回到 65% / 50% 解除。提示的缺口为仓位、保证金和折算保持不变时应增加的有效权益，两项取大，缺项不推算。多腿按标记价减强平参考价、空腿反向，除以标记价。距离至多 10% 提醒，至多 5% 高危，回到 12% 解除。全仓以账户风险为主。
- 无法核实或超过 45 秒的快照不恢复原风险，持续 45 秒告警。未披露的指标不作为安全证据，既往有值又缺失时提示。状态变化推送，风险持续半小时再次提醒。风险记录只在进程内维护，重启按最新读数重新告警。飞书开关和治理策略照常生效。无自动补保或强平。

2026-12-03 用户要求：海力士调平等没有任何设置的飞书通知，统一放进单独的「飞书告警」模块按类别开关。v0.154.0，定级 R2（通知；不改下单、划转、ADL 的判断与执行），回滚版本 v0.153.0。

v0.244.0 起 ASTER 配对下线（[pair-removal.md](pair-removal.md)），「ASTER 配对」组的七类（`transfer-fault`、`transfer-audit`、`margin`、`adl-fault`、`adl-done`、`unwind-fault`、`unwind-progress`）一起去掉；`notify.sqlite` 里这些类别的旧开关行保留并被忽略，回退到下线前的版本时原开关仍然生效。

v0.326.0 起 CEX 接针彻底下线并归档至 [archive/cex-wick.md](archive/cex-wick.md)，「CEX 接针」组的两类（`cex-wick-fault`、`cex-wick-progress`）一起移除；`notify.sqlite` 里的旧开关行同样保留并被忽略。

## 0 值班治理与备用通道升级（R3，回滚版本 `v0.306.0`）

> 本次改动涉及独立凭据文件（`alert-fallback.json`，`0o600` + L207 磁盘身份核验）、防 SSRF 外部投递白名单、会话专属管理接口与 `notify.sqlite` 增量建表，按 [code-review.md](code-review.md) 定级 **R3**，回滚版本 **`v0.306.0`**。

### R3 四项对齐

1. **用户可见行为变更**：
   - **补齐近期新模块告警分组与开关**：新增 `CrossEx 跨所全仓`（`crossex`）、`Cap YT 监控`（`cap-yt`）、`跨所资金费套利`（`funding-arb`）、`币种阶段研判`（`token-regime`）、`资金费组合`（`fundingbook`）、`拦截统计（CrowdSec）`（`crowdsec`）六个分组共 12 类开关，并将 `capYt`、`fundingArb`、`tokenRegime` 的通知回调接入类别开关校验。
   - **重启窗口合并与风暴折叠**：正常更新/重启时在可配置窗口（默认 45 秒）内将 `【服务启动】` 与 Apyx CoW / 循环贷、CEX 接针等自动恢复进度合并为单条重启摘要；默认开启常规停止信号（SIGTERM）独立停服抑制，并同时在分进程与单进程下只读探测 `install.sh` 的 `.restarting-executor` 与 `executor`/`current` 切版信号，实现生产重启 4→1 合并（异常停服、崩溃与自动恢复拦截等 P0/P1 告警绝不延迟或折叠吞没，长时人工停机由副服务器 `main-watch` 兜底感知）。同签名高频重复告警超过阈值（默认 60 秒 5 条）后自动折叠并周期输出折叠汇总；维护静默窗优先于重启/风暴常规摘要，静默期内不泄露 P2 重启摘要。
   - **定时摘要防限流下限与退避**：页面与服务端将定时摘要非零间隔下限收紧至 `15` 分钟（`0` 仍为关闭，避免 10 分钟高频触发飞书 `code 11233` 群限流）；旧库或 `config.json` 中低于 15 分钟的存量间隔启动时平滑按 15 分钟执行并写日志，不拒绝启动。飞书返回 HTTP 429 / 业务码 `11232` / `11233` 时，主通道与定时摘要均按指数退避冷却，且主通道在同轮多批发送间保持最小节拍间隔。
   - **P0/P1/P2 分级、维护静默窗与 Ack 闭环**：每条告警按标题与类别划分为 `P0`（资金与安全阻断）、`P1`（重要风险/异常）、`P2`（常规进度/恢复/机会）；支持一次性维护窗（如 30 分钟 / 2 小时 / 自定义截止时刻）及每日 UTC+8 免打扰时段，可配置静默期是否放行 P0；P0/P1 告警记录入 `notify.sqlite` 的 `alert_history` 表，在页面提供未确认列表、单条/批量/全部确认（Ack）及备注。
   - **备用告警通道（Telegram Bot / 自定义 HTTPS Webhook）**：凭据存入数据目录独立 `0o600` 文件 `alert-fallback.json`（遵守 L207 磁盘身份核验与符号链接拒绝）；自定义 Webhook 强制仅允许 `https://`（443 端口、禁止 IP 字面量与内网域名）、域名白名单、发送前 DNS 公网 IP 校验（拦截回环/RFC1918/Tailscale CGNAT/云元数据/IPv6 ULA）及 `redirect: 'error'`；仅在主通道连续失败/限流、未配主机器人或 P0 级告警时兜底；所有日志、错误与页面响应严格脱敏，绝不回显 Token、Webhook 完整路径或签名密钥。
2. **影响面**：
   - 后端：`src/service/feishu-alerts.ts`、`src/service/feishu.ts`、`src/service/feishu-card.ts`、`src/service/summary.ts`、新增 `src/service/alert-policy.ts` 与 `src/service/alert-fallback.ts`、`src/http-operations.ts`、`src/service/main.ts`（仅最小告警接线与重启合并钩子）。不修改主库 `executor-live.sqlite`、不修改交易执行状态机、不修改 `src/read-token.ts` 与 `src/read-redact.ts`。
   - 前端：`web/src/FeishuAlertsPage.tsx`、`web/src/feishu-alerts-form.ts`、`web/src/SettingsPage.tsx`（定时摘要下限提示与校验同步为 15 分钟）、`web/src/feishu-alerts.css`（独立懒加载，不增加首屏 `index.css` 体积）。零内联样式，严格满足既有生产 CSP。
   - 接口安全边界：`GET /api/feishu-alerts` 保持原有只读开关视图结构不变（兼容既有 `system` 范围只读令牌）；新增 `/api/feishu-alerts/console`、`/policy`、`/unacked`、`/ack`、`/fallback`、`/fallback/test`、`/fallback/remove` 全部为**登录会话专属接口**（不在 `READ_TOKEN_ROUTES` 且处理器内显式校验 `access === 'session'`，只读令牌一律 403；全部写操作由 `src/http.ts` 强制校验会话 Cookie + `x-pa-executor: 1` + `application/json`）。
3. **失败与回滚**：
   - `notify.sqlite` 仅使用 `CREATE TABLE IF NOT EXISTS` 新增 `alert_policy_config`、`alert_runtime_state`、`alert_history` 三张独立表，不修改任何旧表结构或旧行。策略库打开失败时降级放行全部告警，保存返回 503。
   - `alert-fallback.json` 损坏、权限过宽（POSIX 非 `0o600`）或为符号链接时按 fail-closed 拒绝加载并立即清空内存密钥，不影响主通道飞书发送；磁盘文件被外部删除时，下次读写或发送前立即清空内存状态且不把旧凭据写回（L207）。备用通道发送失败只记脱敏日志与状态，不阻塞主告警出站。
   - **回滚至 `v0.306.0`**：直接执行 `sudo bash install.sh --version v0.306.0`，无需任何数据迁移。旧版忽略新增的 3 张 SQLite 表与 `alert-fallback.json`（如需彻底清除备用通道密钥，回滚前可在页面点击移除或手工删除 `<dataDir>/alert-fallback.json`）。
4. **本次不做（后续项）**：
   - 暂不支持从备用通道（如 Telegram Bot 回调）反向执行 Ack 或交易控制；暂不支持自定义非白名单自建域名 Webhook；暂不改动 CrossEx / FundingBook / CrowdSec 模块内部新增业务告警事件，仅先补齐开关分组与归类函数供后续接线复用。

## 1 范围

- 管的是经主通知器（`src/service/feishu.ts`，发件箱 `notify.sqlite`，机器人 `secrets.json` 的 `feishu`）发出、此前没有任何开关或阈值的消息，各类别见第 3 节（以 `src/service/feishu-alerts.ts` 为准）。
- 不管已有设置的消息，它们不带类别，开关对它们无效：行情阈值告警（行情监控页的告警设置）、合约机会告警、链上折价提醒（扫描设置）、期权 IV 阈值告警（期权 IV 页内设置）、Apyx 行情与砸盘阈值告警（Apyx 监控页内设置）、定时运行摘要（设置页的间隔，0 为关闭）、行情告警的连接测试、副服务器巡检 main-watch（副服务器自己的配置）。修改开关或策略时发的【飞书告警设置】/【飞书告警策略】审计通知也不带类别。Cap YT、跨所资金费套利与币种阶段研判已接入本页类别开关总控（模块内阈值与本页分类开关同时生效；被本页开关或策略主动抑制时 `monitorRobot.queue` 返回已受理，确保模块游标与冷却正常推进，不陷入重复补发循环）。
- 只做开关。各告警的持续时长、重复间隔仍是代码常量；海力士两腿失衡的阈值与后台检测总开关仍在海力士页修改（在「飞书告警」页关闭仅停发飞书、仍写日志；在海力士页关闭失衡告警则同时停止后台检测与告警日志）。

## 2 用户可见行为

- 左侧栏「系统」工作区多一页「飞书告警」（`#/feishu-alerts`，总是显示）。按模块分组，每类一行：名称、包含的消息、最近修改时间、开关。只列出本服务接入的模块：系统与服务、MEV 套利等常驻模块总是列出；Apyx 脱锚执行、双腿交易（配了原油执行账户或原生跨所）、期权、DEX 价差按是否接入。
- 默认全部开启。关闭一类后立即生效，重启保留。关闭期间这类消息不进发件箱，只在日志里留一行「告警：…（「分组 · 类别」的飞书通知已关闭，未发送）」，「日志」页的「告警与问题」里看得到。重新开启后只发之后的消息，不补发关闭期间的。
- 标着「资金与安全」的类别关闭前要确认。每次修改都会发一条【飞书告警设置】通知并写日志。
- 没配飞书机器人时页面提示所有告警只写日志，开关仍可保存。

## 3 类别

进度与恢复类单列，方便只关提示、保留异常。归类不到进度的消息（包括以后新增、标题没见过的）一律归到同模块的异常类，不会被进度开关关掉。

| 分组 | 类别（编号） | 包含的消息 | 资金与安全 |
| --- | --- | --- | --- |
| 系统与服务 | 服务异常 `service-fault` | 服务上次异常退出、服务异常停止、配置未生效、停止期间写入租约失效、平台当日亏损熔断 | 是 |
| 系统与服务 | 服务启动与停止 `service-lifecycle` | 服务启动、正常停止 | |
| 系统与服务 | 依赖不可用 `health-outage` | 行情服务、DEX 价差服务、页面控制面不可用，永续行情断流及“仍未恢复”（v0.244.0 之前还有 ASTER 配对的用户推送断开） | 是 |
| 系统与服务 | 依赖恢复与重启 `health-recovery` | 上述依赖恢复、行情服务与 DEX 价差服务已重启 | |
| 系统与服务 | 只读令牌到期提醒 `read-token` | 只读接口令牌即将到期 | |
| 拦截统计（CrowdSec） | CrowdSec 攻击与采集异常 `crowdsec-fault` | SSH/HTTP 暴力破解突增、封禁告警激增与采集快照断源或过期 | 是 |
| 拦截统计（CrowdSec） | CrowdSec 封禁恢复与汇总 `crowdsec-info` | 采集恢复正常、封禁概览与常规安全提示 | |
| CrossEx 跨所全仓 | CrossEx 异常与人工核对 `crossex-fault` | KORU 跨所全仓分时开平仓残腿交接、FOK 未成交/部分成交转人工、同 UID 锁冲突、保证金与风控异常 | 是 |
| CrossEx 跨所全仓 | CrossEx 建仓与平仓进度 `crossex-progress` | KORU 分时开仓、平仓任务确认、完成与常规状态通知 | |
| Apyx 脱锚执行 | Apyx 执行异常与熔断 `apyx-fault` | STRC 对冲失败、裸露敞口转人工、急跌撤单熔断、CR 骤降或下限熔断、基本面异常熔断、健康因子预警与紧急降杠杆、链上重组孤立、Morpho 外部强平、日亏熔断、CoW 连续异常与一键急停 | 是 |
| Apyx 脱锚执行 | Apyx 成交与钱包操作 `apyx-progress` | 启动运行、热钱包录入与移除、链上授权发出、CoW 接针成交并完成对冲、回归平仓收益汇总 | |
| Cap YT 监控 | Cap YT 风险与对冲告警 `cap-yt-fault` | Pendle YT-stcUSD 隐含/底层 APY 越线、大额买 PT、Morpho 池异动、到期稀释临界与对冲覆盖异常 | 是 |
| Cap YT 监控 | Cap YT 指标恢复与提示 `cap-yt-progress` | Cap YT 各项风险指标回落恢复与常规状态提醒 | |
| 除息套利 | 除息套利对冲异常与人工核对 `exdiv-arb-fault` | 双腿建仓/平仓首腿不确定、次腿对冲失败或部分成交转人工、合约锁定提醒、KORU/EWY 合成资金费飙升、自动加多护栏拦截与实仓核对异常 | 是 |
| 除息套利 | 除息套利机会与成交进度 `exdiv-arb-progress` | 除息套利高净收益机会提醒、实盘双腿建仓与平仓完成通知、KORU 实物穿透贴水起跑/止盈/份额稀释与美股收盘 EWY 调仓提醒及单腿调仓成交汇总 | |
| 双腿交易 | 任务转人工与失败 `job-fault` | 各品种任务转人工、失败或读不到详情（原生跨所的暂时性零成交结束除外，见下一行），四腿成交不等、首腿偏离、另一任务暂停，委托待人工核对，追价策略身份不一致，移除 Variational 会话时仍有未结束任务 | 是 |
| 双腿交易 | 原油 / 海力士 / 海力士调平 / 金油 / 原生跨所任务进度 `job-oil` `job-hynix` `job-hynix-rebalance` `job-goldoil` `job-native` | 该品种任务已确认、完成、已停止；`job-native` 另含「原生跨所任务零成交结束」（两腿均无成交且结束码为 `price_moved`、`lead_unfilled`、`native_price_rejected`、`native_quote`、`native_pre_send`、`native_budget`，按 P2 进度处理、不进 Ack；`native_non_ioc`、`native_not_created`、无结束码拒单或有成交仍归 `job-fault`） | |
| 双腿交易 | 海力士两腿失衡 `hynix-balance` | 建议调平、尽快处理、升级、重复提醒、恢复平衡 | 是 |
| 双腿交易 | 自动规则受阻 `rules-blocked` | 原油、海力士、金油自动规则受阻 | 是 |
| 跨所资金费套利 | 资金费套利风险与自选异动 `funding-arb-fault` | 自选/持仓组合资金费反转、基差恶化、回本天数超限与采集故障提醒 | 是 |
| 跨所资金费套利 | 资金费套利机会与汇总 `funding-arb-progress` | 全市场高稳定度跨所资金费套利机会与周期机会汇总 | |
| 币种阶段研判 | 币种阶段高危异动 `token-regime-fault` | 大额充所、OI 骤降、高位资金费率坍塌与见顶/派发等高危阶段切换 | 是 |
| 币种阶段研判 | 币种阶段常规切换 `token-regime-progress` | 非高危阶段切换播报、初筛雷达入池与状态恢复提示 | |
| 资金费组合 | 资金费组合异常与风控 `fundingbook-fault` | 组合求解或路径规划失败、模拟盘风控异常与行情采集故障 | 是 |
| 资金费组合 | 资金费组合调仓与汇总 `fundingbook-progress` | 资金费组合换仓计划、轮次收益汇总与常规运行状态 | |
| 期权 | 期权异常 `options-fault` | 未启动、订单状态未确认、任务部分成交、失败或已停止、询价未成交或回退、定时开仓未执行、M50 信号缺失 | 是 |
| 期权 | 期权进度 `options-progress` | 任务已确认、已完成（对冲单全部成交或没有对冲；对冲单部分成交、没有成交、未下单，或平仓后留有永续仓位的“已完成”归期权异常），询价开仓已成交，M50 建议，重试后已启动 | |
| DEX 价差 | DEX 价差实盘与测速 `dex-live` | 实盘与下单测速的全部告警、DEX 价差服务上次异常退出 | 是 |
| MEV 套利 | MEV 停止实盘 `mev-fault` | 已停止实盘 | 是 |
| MEV 套利 | MEV 运行信息 `mev-info` | 开始实盘、日汇总、执行合约部署、热钱包录入与移除 | |

海力士调平相关的通知对应两类：`job-hynix-rebalance`（调平任务已确认、完成、已停止）和 `hynix-balance`（两腿失衡告警与恢复）。调平任务失败或转人工属于 `job-fault`。

## 4 做法

- 类别表、归类函数与设置库在 `src/service/feishu-alerts.ts`。
- 统一卡片格式（v0.208.0，R2，回滚版本 `v0.207.0`）：所有经 `src/service/feishu.ts` 出站队列（`notify.sqlite` / `notify-monitor.sqlite`）及 `src/service/main.ts` 直发/测试钩子发出的飞书通知统一渲染为飞书 Card JSON 2.0（`src/service/feishu-card.ts`，零 `node:*` 依赖）：按严重红、告警橙、机会青、恢复绿、通知/测试蓝自动着色，标题与时间戳上移至卡片页眉，行情阈值/链上折价/永续机会/期权 IV/保证金等消息结构化分块并弱化底栏；`outbox` 新增可空列 `card_json` 供定制卡片（如 Apyx 监控）单独发卡，同时始终保留脱敏可读的 `outbox.text` 供日志、「运行状态」页与回滚到 `v0.207.0` 时无损降级发送；畸形或超 16 KB 卡片载荷自动回落通用卡片格式不阻塞出站。
- 通知器的 `notify(text, category?, opts?)`、`notifyCard(text, card, category?, opts?)`、`enqueue(text, opts?)`、`notifyOnce(key, text, category?)` 支持类别与治理策略选项（`bypassPolicy` 跳过静默/风暴/重启抑制但对 P0 仍保留 Ack 与备用通道兜底；`internalNotice` 仅用于设置/策略审计通知，不进 Ack 与备用通道）；事件日志转出的消息由 `describeEvent` 给出类别（`EVENT_CATEGORIES`，任务按品种与状态另判；已下线配对的划转与 ADL 事件类型不再登记，旧日志行不再生成消息）。入队前（`insert`）判断开关与治理策略：被开关、静默窗、风暴折叠或重启合并主动抑制时写日志并推进去重/事件游标，且 `enqueue(...).accepted` 返回 `true`（仅未配置机器人时为 `false`），确保 `capYt`、`fundingArb`、`tokenRegime` 等监控模块的游标、历史与冷却正常推进，不因主动关闭而循环重试。
- 各模块的发送回调在 `src/service/main.ts` 接线时带上类别。期权、依赖巡检、MEV 各自只有一个回调，接线处按消息标题归类（`optionsCategory` 等），不改模块内部。
- 设置存在数据目录 `notify.sqlite` 的新表 `alert_switches(category, enabled, updated_at)`，用单独的连接；只有改过的类别有行。旧版本不读这张表；新版本留下的未知类别行保留并忽略。
- 值班治理引擎（`src/service/alert-policy.ts`）：在 `notify.sqlite` 中采用只加不改的 `CREATE TABLE IF NOT EXISTS` 新增 `alert_policy_config`、`alert_runtime_state`、`alert_history` 三张表；`feishu.ts` 在 `txWithSideEffects` 事务提交后统一落盘告警历史与触发备用通道，避免跨连接写锁冲突。`summary.ts` 将非零定时摘要下限收紧为 `MIN_SUMMARY_MINUTES = 15`，兼容旧库/旧配置低于 15 分钟时平滑按 15 分钟运行，遇到 HTTP 429 或飞书 `code 11232 / 11233` 按 5→10→20→30 分钟指数退避。
- 备用告警通道（`src/service/alert-fallback.ts`）：凭据保存在 `<dataDir>/alert-fallback.json`（`0o600` 原子写入），所有读/写/测试/移除/兜底发送入口统一执行 L207 磁盘身份、符号链接与权限核验；自定义 Webhook 强制 HTTPS 443 + 域名白名单（`ALLOWED_WEBHOOK_HOSTS`）+ 发送前 DNS 公网 IP 防 SSRF 校验 + `redirect: 'error'`；所有响应与错误日志严格脱敏，绝不回显原始 Token、完整路径或签名密钥。
- 接口（须登录；写入另须页面请求标记 `x-pa-executor: 1`）：
  - `GET /api/feishu-alerts`（兼容 `system` 范围只读令牌）：仅返回分类开关视图 `{ available, error, robot, groups }`，不含任何备用通道或历史文本。
  - `POST /api/feishu-alerts`：修改单个分类开关。
  - 以下全部为**页面登录会话专属接口**（不在 `READ_TOKEN_ROUTES`，且处理器内强制 `access === 'session'`，只读令牌一律 403）：
    - `GET /api/feishu-alerts/console`：聚合策略、待确认告警、最近历史与脱敏备用通道视图。
    - `GET / POST /api/feishu-alerts/policy`：读写维护静默窗、风暴折叠与重启合并策略。
    - `GET /api/feishu-alerts/unacked`、`POST /api/feishu-alerts/ack`：查询待确认告警并按单条/批量/全部确认（会话 ID 经 SHA-256 截断后入库）。
    - `GET / POST /api/feishu-alerts/fallback`、`POST /api/feishu-alerts/fallback/test`、`POST /api/feishu-alerts/fallback/remove`：配置、测试（10 秒冷却）与移除备用通道。
- 页面 `web/src/FeishuAlertsPage.tsx`（配套独立懒加载样式 `web/src/feishu-alerts.css`，不增加首屏 `index.css` 体积），纯逻辑在无 DOM 依赖的 `web/src/feishu-alerts-form.ts`。见 [frontend.md](frontend.md)《飞书告警页》。

## 5 失败与回滚

- 设置库打不开（文件或表损坏）：所有类别照常发送，页面显示原因，保存答 503，其余功能不受影响。写库失败答 503，开关不变。修改通知入队失败只写日志，不撤销已保存的开关。
- 回滚：`sudo bash install.sh --version v0.153.0`。旧版本不读 `alert_switches`，所有告警恢复发送；再升级回来时原开关仍在。

## 6 验证

- `test/feishu-alerts.test.ts`：类别表与事件表的一致性（`eventMessage` 里每个事件都登记了类别）、全部 14 个模块分组与新模块标题归类、任务的归类、设置库的保存/重开/同值/非法请求/未知行/降级、通知器开关过滤、页面纯逻辑（含静默/策略/Ack/备用通道前端防 SSRF 校验）。
- `test/alert-governance.test.ts`：P0/P1/P2 分级、临时与每日跨午夜静默窗（P0 穿透/拦截）、在线更新重启 4→1 合并与崩溃/自动恢复拦截零延迟、风暴折叠与汇总、飞书 `code 11233` 限流退避与备用通道兜底去重、备用通道 L207 磁盘身份核验/外部删档清空/符号链接拒绝/防 SSRF 白名单与 DNS 私网拦截/全链路脱敏、`notify.sqlite` 回滚 `v0.306.0` 表结构兼容、真实 HTTP 会话专属 401/403/200 鉴权矩阵。
- `test/summary.test.ts`：定时摘要 15 分钟安全下限拒绝与旧配置平滑钳制、飞书 `code 11233` / HTTP 429 指数退避。
- `web/browser/feishu-alerts.test.mjs`：生产构建包 + 真实 HTTP 替身后端无头 Chromium `1280×800` 与 `390×844` 验收（零控制台/页面/CSP 报错、零内联 `style=`、零横向溢出、全部新模块分组渲染、静默窗开关、Ack 确认、备用通道保存清密/脱敏/测试闭环）。
- `test/service.test.ts`：接口的登录与页面请求标记、非法请求、保存后读回、只列出已接入模块的分组。`test/workspace-nav.test.ts`：新页面的地址与分组。
- 审查记录：[reviews/2026-12-03-feishu-alerts.md](reviews/2026-12-03-feishu-alerts.md)。

## 7 未做

- 各告警的延迟、重复间隔改成可调；按账户或交易所细分开关。
- 真实飞书机器人上的关闭与恢复没有实测，见 [live-results.md](live-results.md) 的口径：须用户当次授权。
