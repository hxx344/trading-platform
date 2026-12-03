# 架构样板 · 公开资金费率排行

日期 2026-12-03。开发基线为 `5fbd19b`（`v0.164.0`），中央正式回退目标为 `9b61871`（`v0.165.0`）。**R3，市场独立复核与 Ubuntu 候选验收均已完成。** 风险来自 market 状态目录的引入、服务启动时的目录归属及相邻包交接。业务语义与回退见 [公开资金费率排行](../funding-ranking.md)。

本次范围为 `5fbd19b..codex/arch-v164-market`。排行和检查点在 `src/funding-ranking/`，IPC 入口与装配在 `src/market/`，沿用的采集器和费率函数位于 `src/monitor/perpetual-feed.ts`、`src/vendor/perpetual-spreads.ts`。接入合约价差工作区的文件在 `web/src/`。部署变动集中于 market 单元、独占状态目录的安装校验和该组件的 systemd 验收。中央另行核对 HTTP 会话鉴权、执行面装配与发布门禁。

| 自审范围 | 核对结果 |
| --- | --- |
| 口径与时效 | 复用 8 小时归一化和 5 分钟有效期。测试覆盖结算周期、真实零值、负值、缺周期、并列排序、下架与过期。盘口或迟到数据不能推进资金费时刻。 |
| 连接与回退 | 独立操作沿用既有 IPC 代次和取消。Windows 替身覆盖旧协议 404、新读入口的 503、旧流继续工作、共享同一盘口连接、market 失联和重启后恢复原时间。 |
| 状态与权限 | 文件由 market 的公开排行写入，0700 目录、0600 文件且原子替换。检查点损坏或超过 24 小时会重新采集。目录与其他服务目录重合时安装提前拒绝。新装、目录读取边界、重复安装、重启与失败回退已接入现有系统级用例。 |
| 页面 | 用共用状态组件展示加载、部分覆盖、失联和上次快照。修复作者验收中发现的窄屏工作区导航溢出。验证了 390 宽度的整页无横向溢出，排行表在自己的表框内滚动。 |

## 已运行

- Windows Node 24.22.1 上 `pnpm check` 与 `pnpm build:web` 通过。
- 最终行情源码运行 `node --test test/market-funding-ranking.test.ts test/market-monitor.test.ts test/market-continuity.test.ts`，14 项通过。同批前置检查还通过了架构依赖 8 项、通用 market IPC 2 项和工作区链接 4 项，后续改动未影响这些检查的入口。
- Git for Windows 的 Bash 对 `deploy/install.sh`、`deploy/test-platform-systemd.sh` 运行 `-n`，语法检查通过。
- Playwright 和 Edge 在替身后端以 1280 与 390 宽度验证。用排行函数生成应答，核对排名、费率周期、来源与采集时间、缺数与过期计数、503 后保留陈旧结果、上次快照、恢复、前进后退。未发现 CSP 或页面脚本错误。

## Ubuntu 候选验收

`42f06b6` 的真实 systemd 组件场景通过，核对初装、独占状态目录权限、检查点读取、重复安装与 market 失败测试包回退。场景使用候选源码构建的 `v99.1.x` 测试包。Windows 排行验证使用本机工具和替身。真实交易账户与服务器未参与验收。[行情与 DEX 场景](https://github.com/hxx344/trading-platform/actions/runs/47127242316/job/144327049542)

`test/market-funding-ranking.test.ts` 由 `scripts/test.ts` 当前的 `test/*.test.ts` 自动收录。

## 中央联合验收

中央依次摘入 `26de845`、`1c682fd`、`7747f45`。在 `7747f45` 上，Windows Node 24.22.1 运行以下定向检查，69 项通过，零失败、零跳过。覆盖 Bybit 完整目录 `8→1→空值→4`、晚到旧 WS、共享行情合并、启动装配和 HTTP 会话鉴权。执行面替身验证了关闭或未配置返回 404 且无排行 IPC、运行时暂停返回 423 并作废迟到应答、旧 market 返回 503、恢复后返回 200。[排行采集测试](../../test/market-funding-ranking.test.ts) · [装配测试](../../test/executor-modules.test.ts)

```powershell
node --test test/market-funding-ranking.test.ts test/market-continuity.test.ts test/market-monitor.test.ts test/executor-modules.test.ts test/architecture.test.ts test/perpetual/equity-units.test.mjs test/perpetual/perpetual-opportunities.test.mjs web/test/perpetual/monitor-link.test.mjs
```

`pnpm build:web` 通过。排行视图、切页入口、链接和样式与市场工作包的已验收版本一致，复用其 1280 与 390 宽度及延迟应答的浏览器结果。按发布打包的脚本计算四组件源码指纹，`7747f45` 分别对照 `v0.165.0` 与市场三笔修复前的 `a3d3a31`，两组均只有 executor、market 的指纹变化。[组件指纹脚本](../../deploy/component-digests.mjs)

## 独立审查后的修复

增量从固定提交 `7c42be8` 开始，按 R2 审查。 范围是公开资金费合并、排行显示和 systemd 验收的路径筛选。现有行情订阅与排行共用本轮修复的采集逻辑。模块回退版本为 `v0.165.0`，按 [排行模块回退流程](../funding-ranking.md) 执行。

| 级别与位置 | 复现与处理 |
| --- | --- |
| P1 · `src/vendor/perpetual-exchanges.mjs` 的 Bybit ticker | 目录周期为 8 小时，WS 快照给出 1 小时后，缺周期的增量曾把 1 小时改回 8 小时。WS 与 REST 共用目录回填规则，已确认周期仅由明确的周期字段更新。替身验证费率 0.0002 折为 8 小时 0.0016，并覆盖显式变更与初次缺周期。 [Bybit ticker 文档](https://bybit-exchange.github.io/docs/v5/websocket/public/ticker) |
| P1 · `src/vendor/perpetual-exchanges.mjs` 的 Gate ticker | 旧 ticker 行搭配新封包时曾参与实时排名。优先使用行时间 `t` 或同一时刻的微秒字段 `t_us`。旧消息无有效行时间时使用封包时刻，两者均缺才使用接收时间并标记来源未提供。 [Gate ticker 文档](https://www.gate.com/docs/developers/futures/ws/en/#tickers-notification) |
| P1 · `src/vendor/perpetual-stream.mjs` 的稀疏合并 | 源时领先 3000 毫秒后收到只领先 2000 毫秒的帧，旧帧曾替换资金费及其来源。以原始源时比较费率、周期和下次结算字段。沿用 5 秒容差和按接收时刻夹取的时效口径。同一收包毫秒内的新源时可更新资金费证据，同源同值重放保留原采集时间。 |
| P1 · `web/src/FundingRanking.tsx` | 断网恢复或切回前台时，待刷新中的旧表曾恢复「实时」标记。离线保留旧表并标陈旧，暂停和等候更新均标为快照时的数据。当前应答就绪且快照实时才亮绿。 |
| P2 · `.github/workflows/ci.yml` | 将 `src/funding-ranking` 加入 `platform-systemd` 路径筛选，独立修改排行检查点的分支也执行 Ubuntu 服务验收。 |

排行给共享归一化函数传入完整采集报价。`src/vendor/perpetual-spreads.ts` 的签名与 `v0.164.0` 一致，移除了原改动中仅由该签名造成的 executor 指纹差异。

本轮在 Windows 上通过 `pnpm check`、`pnpm build:web`、行情与旧 IPC 的 40 项相关检查，以及 CI 复用逻辑和页面读资源的 12 项检查。三条采集回归在修复前均失败。Edge 以延迟应答分别复验网络恢复和切回前台，确认旧行保持快照标记，新应答到达后显示新行并恢复实时，未见 CSP 或页面脚本错误。Ubuntu 实际 systemd 验收留给中央集成 CI。

## 增量复核后的修复

增量以 `4f9688d` 为父提交，按 R2 审查。 范围为共享报价的周期来源与 CI 路径筛选，模块回退仍使用 `v0.165.0`。

- P1 · `src/vendor/perpetual-stream.mjs`。Bybit 目录从 8 小时刷新为 1 小时，保留的旧报价仍以 8 小时处理新连接里未带周期的费率。报价内部保留周期来源。新目录周期可以随新接纳的费率更新目录兜底，ticker 明确确认过的周期继续由 ticker 更新。旧连接、迟到帧和同源同值重放均不能把旧费率配上新周期。
- P2 · `.github/workflows/ci.yml`。将 `src/vendor/perpetual-stream.mjs` 纳入 `platform-systemd` 路径筛选。Windows 按仓库打包脚本对比父提交与本次运行时代码，market 和 executor 摘要变化，control 与 dex 摘要一致。

真实采集器替身触发目录换代和 WS 重建。费率均为 0.0002 时，目录来源的合约折为 8 小时 0.0016，ticker 已明确 8 小时周期的合约仍为 0.0002。新增用例在父提交复现，修复后通过。Windows 上 `pnpm check` 和行情、旧 IPC、共享保序的 39 项测试通过。实际 systemd 验收待中央集成 CI。

## 第三轮 P1 后重新对齐

增量以 `5865d38` 为父提交，按 R2 审查。 Bybit 完整目录的有效值可为新费率提供兜底，明确空值撤回兜底。ticker 省略字段时保留已明确的周期。费率与 ticker 周期各自按原始源时判断新旧，换周期时需有配对的费率。目录换代仅保留同一合约已经接纳的资金费证据，旧连接归属和待发布盘口随旧代退出。

改动影响行情监控和排行共用的 Bybit 报价。按 `v0.165.0` 的原安装包回退，配置和数据库无需迁移。本轮沿用已通过复核的 CI 路径筛选。

- P1 · 真实 Bybit 目录解析与采集换代替身覆盖 `8→1→空值→4`。A 在 1 小时目录下把 `0.0002` 折为 `0.0016`，空值到达后计入缺数，目录恢复后等新费率才入榜。B 的 8 小时只来自 ticker，换代后保留。C 始终缺周期。用未广播的批次验证保留同一合约的资金费水位、清除旧连接与待发布盘口、拒绝迟到及同源重放。
- P1 · REST 的 `t+1200` 费率先到，WS 的 `t+1000` 明确周期随后到达。旧费率不换用 1 小时重算，等同源的周期与费率同包确认才恢复。补测比明确周期水位更早的 WS 字段无法覆盖它。

两条新增替身用例在父代码上失败。Windows `pnpm check` 和 56 项行情、旧 IPC、重启保护及保序测试通过。打包摘要对照确认 market、executor 变化，control、dex 一致。没有页面改动，Ubuntu 实际 systemd 验收待中央集成 CI。

## 明确周期的同源冲突

增量以 `b6b1b8c` 为父提交，按 R2 审查。 更换已明确的 Bybit 周期需要严格更新的交易所源时。同源同值可确认费率配对。同源冲突的周期和费率均不能组成新配对。覆盖公开排行与原行情 JSON 订阅。正式回退版本仍为 `v0.165.0`。

P1 在 `src/vendor/perpetual-stream.mjs` 复现。WS 明确 1 小时周期，下一帧费率 `0.0002` 折为 `0.0016`。随后迟到的 REST 在周期源时相同的情况下报告 8 小时，旧代码曾覆盖周期并清除已接纳的费率。修复后，同样的迟到响应保留原配对。后续无周期的 `0.0003` 继续按 1 小时折为 `0.0024`。替身也验证了同源冲突无法补全配对，以及同源同值可以恢复配对。

新增用例在父代码上失败，修复后通过。Windows `pnpm check` 和排行、旧 IPC、保序的 24 项相关测试通过。Ubuntu 实际 systemd 验收由中央 CI 执行。

中央将 `6bbb482` 摘为 `b1551f1`。Windows 定向复测 53 项通过，零失败、零跳过，覆盖新增的迟到 REST 等源时冲突、等时同值确认配对、目录换代、共享合并、行情连续性及架构检查。替身核对排行与现有行情订阅的值一致。Web 文件与 `7747f45` 一致，沿用该版本的构建及页面证据。四组件源码指纹对照 `v0.165.0` 与等时修复前的 `57f3a35`，两组均只有 executor、market 变化。[采集器测试](../../test/market-funding-ranking.test.ts)

```powershell
node --test test/market-funding-ranking.test.ts test/market-continuity.test.ts test/market-monitor.test.ts test/architecture.test.ts test/perpetual/equity-units.test.mjs test/perpetual/perpetual-opportunities.test.mjs
```

### 最终独立复核

`b6b1b8c..6bbb482` 的独立复核结果为 P0、P1、P2 均为 0。两项定向回归和两段生产采集器替身通过。实测相同源时的 8 小时 REST 周期抵达后，公开排行与原行情订阅均继续使用 WS 的 1 小时周期和已配对费率，后续 `0.0003` 在两处都折为 `0.0024`。同源、同周期、同费率的重复消息保留原确认时间。市场的 P1 问题全部关闭，页面与 CI 路径筛选沿用此前核验结果。
