# 协作规则

本文件是 trading-platform 面向所有编码代理的入口。用户当次指令优先于本文件。

主任务默认随运行配置，子代理按下方《会话拆分与子代理分级》按任务风险分级；用户当次另有指定时按其要求执行。

## 开工前同步

新会话或新建工作树可能从落后的本地 `main` 切出。开始读代码、调研或改代码前，先执行 `git fetch origin` 并检查 `git merge-base --is-ancestor origin/main HEAD`：

- 若返回非零且工作区干净：无本分支独有提交（`git log --oneline origin/main..HEAD` 为空）时直接 `git merge --ff-only origin/main` 对齐最新主线再开工；已有本分支提交时先 `git rebase origin/main`（有冲突就停下报告，不自行取舍）。
- 若工作区已有归属不明的未提交改动，先停下核对，不要直接覆盖或变基。

## 会话拆分与子代理分级

为避免单会话滚到 300+ 轮、撞 ~500k 自动压缩及串行多轮审查拉长耗时，按以下边界执行（用户当次指令优先）：

- **单会话 ~200k 红线与阶段拆分**：R1 及改动 <5 个文件的简单 R2 可单会话直出；复杂 R2、R3 或大型改造在同一分支/工作树按落盘交付物拆成 2–3 个干净会话：
  1. **调研与定案（目标 <120k）**：摸底代码并定案，把方案与 R3 四项（行为、影响面、失败与回滚、待改文件清单）写进对应 `docs/<模块>.md` 后收束，不把几十个探索文件带进编码期。
  2. **编码与本地自测（目标 <200k）**：新开会话直接读方案文档与目标文件实施，完成批量检查、定向测试与浏览器验收后打一个功能基线 commit（`R1_SHA`）。
  3. **审查与发布**：编码结束时上下文若已逼近或超过 ~180k，先 `/compact` 或新开会话再做独立审查、修补与推送发布；上一需求完成后开始新需求或深查新问题，一律新开会话。
- **减少过程损耗**：多文件修改集中完成后统一跑一次 `pnpm check` 与受影响定向测试，不在每次小改上重复跑全量验证；同一会话内避免频繁来回切模型或反复触发双模型 Plan Mode 复核，防止缓存大规模失效。
- **子代理模型分级**：
  - **保留高深度档（主档 / `Neon High` 或 `XHigh`）**：主会话核心编码与架构决策、**R3 高风险首轮独立审查**（资金、合约、凭据鉴权、部署激活、库迁移、唯一写者边界）。
  - **优先轻量/高速档（如 `flash` / `Hydrogen`）**：只读调研、数据排查、浏览器验收、R1/R2 独立审查，以及 **R2/R3 二轮及以后的增量复审**（增量复审规范见 [docs/code-review.md](docs/code-review.md)《修复与复核》）。
- **Swarm 切片上限**：启用 Swarm 时把每个 Worker 拆成边界清晰的小切片（目标单 Worker 40–80 轮、<200k 内收口），避免单个长尾 Worker 拖住整组。

## 开发前必读

| 改动涉及 | 先读 |
| --- | --- |
| 任何页面（新模块页面、已有页面改版） | [docs/frontend.md](docs/frontend.md)《页面开发规则》 |
| 新模块接入、范围与决策 | [docs/plan.md](docs/plan.md) |
| 执行器语义 | [docs/executor.md](docs/executor.md) |
| ASTER 配对整体下线（v0.244.0：划转、ADL、拆单、导入与配置兼容、回滚；原说明归档） | [docs/pair-removal.md](docs/pair-removal.md)，归档 [docs/archive/aster-pairs.md](docs/archive/aster-pairs.md)、[docs/archive/aster-unwind.md](docs/archive/aster-unwind.md) |
| CrossEx 跨所全仓 KORU 分时开平仓、专用账户、同 UID 锁、双 FOK、RPI 挂单与 IOC 对冲、残腿交接 | [docs/crossex.md](docs/crossex.md) |
| CEX 接针（Gate + Bitget 并行远档挂单接针 + Binance 同步对冲、L205 隔离、Day-1 真实模拟盘；原 `aster-wick` 已下线归档至 [docs/archive/aster-wick.md](docs/archive/aster-wick.md)） | [docs/cex-wick.md](docs/cex-wick.md) |
| 除息套利（路径 A 杠杆 ETF+正股、路径 B 站内多空双空、路径 C Hyperliquid `xyz:`+Binance 1:1；监控、模拟盘、双腿实盘与自动规则） | [docs/exdiv-arb.md](docs/exdiv-arb.md) |
| 原油双腿 | [docs/oil.md](docs/oil.md) |
| 海力士双腿交易 | [docs/hynix.md](docs/hynix.md) |
| 金油双腿交易（XAU 对 CL / BZ） | [docs/goldoil.md](docs/goldoil.md) |
| 合约价差原生跨所套利（手动、自动规则与持仓归属） | [docs/native-spread.md](docs/native-spread.md) |
| 期权 Greeks | [docs/options.md](docs/options.md) |
| Var / Lighter 价差回归（Lighter RH 与主网，采集、基线、回测、模拟盘、实盘准备） | [docs/varlighter.md](docs/varlighter.md) |
| 通用 DEX 价差（Var/Lighter 推广为任意两腿、Entropy 等新场所、自定义配对与乘数） | [docs/dexspread.md](docs/dexspread.md)、[docs/varlighter.md](docs/varlighter.md) |
| MEV 套利（Base 同链 DEX 原子套利：执行合约、热钱包、发送与结清、页面启用与 `--set-mev`） | [docs/mev.md](docs/mev.md) |
| 资金费组合（多所多账户资金费套利：采集、求解、路径规划、模拟盘） | [docs/fundingbook.md](docs/fundingbook.md) |
| 跨所资金费套利监控（全市场 12 所任意两腿稳定度、回本天数、开平仓基差、自选跟踪与飞书告警） | [docs/funding-arb.md](docs/funding-arb.md) |
| 行情监控（含海力士溢价监控与告警） | [docs/monitor.md](docs/monitor.md) |
| Apyx 监控与 CoW Swap 实盘执行（`apxUSD`/`apyUSD` 监控、24/7 理论 CR、以太坊主网 CoW 限价单与 Binance `STRCUSDT` 对冲） | [docs/apyx.md](docs/apyx.md) |
| Cap Pendle `YT-stcUSD` 监控（复用资产 EVM 地址、官方累计 `$CAP`、到期稀释测算、对冲覆盖与资金费率） | [docs/cap-yt.md](docs/cap-yt.md) |
| 链上折价套利（链上买入对 Gate 现货或永续） | [docs/chain-arb.md](docs/chain-arb.md) |
| EQN 快讯、行情监控「异动行情」页签 | [docs/news.md](docs/news.md) |
| Var 标的筛选（OI 与点差双低扫描、WS 实时状态与标记价） | [docs/var-screener.md](docs/var-screener.md) |
| 币种阶段与见顶见底研判（初筛雷达、四维持续追踪、6 阶段可解释状态机、三联同步叠图与飞书异动告警） | [docs/token-regime.md](docs/token-regime.md) |
| 资产账本 | [docs/asset.md](docs/asset.md) |
| 页面在线更新（系统更新）、`trading-platform-update.*` 单元、`update-helper.ts` | [docs/update.md](docs/update.md) |
| 只读 MCP 接入、只读接口令牌 | [docs/mcp.md](docs/mcp.md) |
| AI 每日汇报（复用无头 `agy`、独立飞书日报机器人、资产净值日变动与飞书卡片） | [docs/daily-report.md](docs/daily-report.md) |
| 副服务器巡检（main-watch）、心跳推送、`install-watch.sh` | [docs/watch.md](docs/watch.md) |
| 崩溃兜底、依赖巡检与运维告警、服务器状态 `/api/host`、读索引 | [docs/observability.md](docs/observability.md) |
| CrowdSec 拦截统计、只读采集单元与 `GET /api/crowdsec` | [docs/crowdsec.md](docs/crowdsec.md) |
| 真实账户上已核实与待实测的事项 | [docs/live-results.md](docs/live-results.md)、[docs/plan.md](docs/plan.md) 第 6 节 |
| 新模块的启用与数据迁移（一律做进设置页「从工作台导入」面板及其命令行，不要求用户手改 `config.json`） | [docs/module-import.md](docs/module-import.md) |
| 设置页「模块开关」（开启、关闭已配置的模块，`disabledModules`，正忙时拒绝关闭） | [docs/module-switch.md](docs/module-switch.md) |

新模块的页面和后端一样按文档开发：先在文档里写清范围、对照的工作台页面与回滚版本，再动手；做完把实际做法回填到对应文档。

## 检查

- 类型检查：`pnpm check`；测试：`pnpm test`；页面构建：`pnpm build:web`。
- 测试文件列表在 `scripts/test.ts`，新增测试目录改那里。常规主线 CI 首批启动 `check`、`lint`、`platform-plan`、2 组 `watch` 与 5 组 `install`，共 10 个任务。安装的 8 个独立部分按 `1+4`、`2+7`、`3+5`、`6`、`8` 分配，每部分使用自己的临时目录，同组共享准备与构建。`platform-plan` 完成后再启动 3 片 `web-browser` 与 6 片 `test`，常规峰值 18 槽，给同步发布的 `ci` 和 `build` 留出 2 槽。`platform-plan` 单次恢复主线动态缓存（`ci-test-durations-v1-*`，缺失时回退 `scripts/test-durations.json`）并冻结为本轮不可变快照产物供全部 `test` 与 `web-browser` 分片共享（避免并发更新或 `--failed` 重跑引起分片偏移漏测）。每次主线 CI 完成后由异步工作流 `ci-perf-guard.yml` 汇总分片内真实耗时并 EWMA 平滑写回缓存，同时按预算与近 10 次中位数基线自动审计、维护固定 `ci-perf` 追踪 Issue。静态表滞后时可在本地运行 `node scripts/ci-perf-audit.mjs --sync-durations` 一键同步，或手动运行 `gh workflow run ci.yml --ref <分支> -f measure_durations=true` 逐文件重测；本机负载高时测出的比例不可靠。
- CI 耗时审计在主线成功后异步运行，常规总耗时告警线为 75 秒，不影响发布门禁。首次告警或连续两次预警时创建 Issue。基线从最近 100 次主线成功推送中选当前运行之前最多 10 次未重跑的常规任务，用起跑到最后一个任务结束的时间计算中位数。可比样本不足 3 次时仅查固定预算。已有 Issue 每轮更新正文，只有常规耗时相对近期中位数升至更高退化档（超过 25% 且多于 12 秒，或超过 40% 且多于 18 秒）才追加评论。连续 3 次可比运行没有相对退化后可再次提醒，连续 3 次有效审计全部达标后自动关闭。部分重跑不计恢复。可选飞书只在创建、退化升级和关闭时通知。
- 安装测试：`bash deploy/test-install.sh`，先 `pnpm build:web`。CI 分八部分并行（参数 1 打包与页面助手启用、2 从工作台导入账户及其失败恢复、3 巡检心跳、4 目录保护、环境变量投影与 DEX 场所账户、5 升级、密钥文件接管、修复安装与 DEX 账户回滚、6 登录密码、只读令牌吊销与监听地址、7 导入行情监控与资产账本、8 MEV），每部分的脚本控制在 25 秒左右，超出就再拆。新检查放进对应的 `if part_is N` 块，不依赖别的部分留下的状态；单独运行时缺的前置由该部分自己补上。改安装脚本时，手动运行 `ci.yml` 并选 `install_full=true` 可在 Ubuntu 上按完整顺序验证心跳、密码叠加在导入后的配置。涉及组件激活时，`platform-systemd` 在一次性 runner 上用真实服务验证迁移、独立升级和回退。副服务器巡检 `watch` 按全新安装（`fresh`）与旧版工作台升级（`upgrade`）两组并行，无参 `deploy/test-watch-systemd.sh` 按完整顺序执行。
- 真实 systemd 验收按迁移与导入、DEX 密钥重载、行情与 DEX 升级、控制与执行、换端口、新旧拓扑、损坏的降级、DEX 状态库交接、部署记录修复九组并行。每组使用独立 Ubuntu runner，组内按原顺序验证；新增一组时同步改 `scripts/ci-systemd.mjs` 的场景表。主线推送可复用同仓库已通过的手动验收：手动运行在本次提交上，或在它最近 5 个第一父提交之一上且从那个提交到本次提交只改了 `package.json` 的版本号（发布提交就是这样，手动运行通常落在它的父提交上）；每组的验收步骤须在相同 Ubuntu 发行版、CPU 架构和 systemd 上游版本上通过，同一批 runner 混用的 Ubuntu 补丁修订（如 `255.4-1ubuntu8.18` 与 `8.19`）视为相同。`platform-plan` 摘要链接到原运行。缺少任一组的成功步骤就重新跑九组。分支上的手动运行按分支离开主线之后的差异判断：没改到 `platform-plan` 路径表里的文件就跳过九组，摘要写明原因；勾选 `install_full`、在主线或标签上运行、分支已被主线包含或取不到分叉提交时始终实际执行。无参数的 `deploy/test-platform-systemd.sh` 仍可在一次性 runner 上按完整顺序运行。
- 发布工作流（推送 `v*.*.*` 标签）只打包发布，`scripts/wait-ci.ts` 优先等待该提交最新的 main CI。原子推送后先给主线运行留出登记时间。主线失败时重跑失败的任务，或在失败后新建该提交的手动 CI。标签指向一次推送中较早的提交、没有对应主线运行时，执行 `gh workflow run ci.yml --ref <标签>` 补验。验收通过后可重跑发布运行里的失败任务。合并请求的结果不计入发布门禁。
- CI 偶发卡住或失败由 `ci-retry.yml` 自动处理：同仓库主线推送或手动运行的第一次尝试失败时，只重跑失败任务一次，第二次仍失败就保持失败，取消的运行不重跑；主线重跑通过后，再把同一提交上第一次失败的发布运行重跑失败任务一次，发布仍由 `wait-ci.ts` 把关。安装测试每部分限时 240 秒（平时 25–50 秒），超时即失败并打印该部分日志。代理跟 CI 时，某个任务耗时超过平时 3 倍且没有自己的限时，取消该运行后 `gh run rerun <id> --failed`；重跑仍失败或再次卡住就按代码问题排查，不反复重跑。
- 改页面时按 [docs/frontend.md](docs/frontend.md)《页面开发规则》第 7 条在浏览器里验证。

## 合并前审查

定级、严重级别、审查维度、自审清单、独立审查、合并门槛、审查记录、提交信息格式与流程都在 [docs/code-review.md](docs/code-review.md)。

- 动手前按该文件第 2 节定级 R1/R2/R3；R3（资金、凭据与鉴权、部署激活、数据库结构、唯一写者边界）先写清影响面与回滚再改代码。
- 合入与发布不开合并请求：改动提交与改版本号的发布提交在本地备齐，本地检查与独立审查通过后，用 `git push --atomic origin HEAD:main v<版本>` 一次推送 main 与标签。这样 main 上只跑一次 ci，发布等的就是这一次；分开推送或走合并请求会让同样的代码多跑几次。ci 没通过时不会发布：偶发失败就重跑 ci 再重跑发布运行里失败的任务，代码有问题就在 main 上修复后用新版本号重新发布。只合入不发布时同样直接推 main。在独立工作树推完 `HEAD:main` 后，若检出本地 `main` 的主工作树工作区干净，顺手快进同步本地 `main`（`git -C <主工作树> merge --ff-only origin/main`；若主工作树有未提交改动或无法快进则跳过并提醒用户），避免后续新会话仍从旧版切出。Claude Code 里用 `/release` 按这套流程执行，定义在 `.claude/skills/release/SKILL.md`，规则改动时两处一起改。

### Claude Code 的项目配置

- 技能：`/review`（独立子代理审查）、`/release`（合入与发布）、`/new-module`（接入新模块），在 `.claude/skills/`。子代理 `r3-reviewer` 在 `.claude/agents/`。
- Hooks（`.claude/settings.json`）：运行 `probes/`、Variational 凭据桥、真实服务入口或 `ssh`/`scp` 前要用户确认，自动放行模式下改为拒绝，用户在聊天里同意后加 `TP_LIVE_CONFIRMED=1` 重跑；结束前有未提交的 TypeScript 改动时自动跑一遍与 `pnpm check` 相同的类型检查。
- 这些文件与本文件、`docs/code-review.md` 的规则冲突时，以本文件和 `docs/code-review.md` 为准，并把配置改成一致。

### 按改动取用经验

改动前只读 [LESSONS.md](LESSONS.md) 里相关的条目，并核对当前源码。

| 改动涉及 | 条目 |
| --- | --- |
| 下单、平仓、对冲、执行状态机 | L039 L054 L084 L091 L092 L093 L095 L100 L110 L212 |
| 调度、轮询、恢复、页面读写竞争与空闲 WAL 检查点 | L049 L089 L091 L202 |
| 撤单、改挂和订单链路延时统计 | L203 |
| 行情、盘口新鲜度、价差保护、链上与交易所数量步长 | L100 L208 |
| 按金额或数量阈值分档取价（报价档、深度档） | L210 |
| 外部接口的历史读取与分页、“查无”判定 | L039 L093 L212 |
| 行情录制重启续写、来源时间与增量读取游标 | L214 |
| 从工作台导入、读别的进程的 SQLite、备份 | L063 |
| root 运行的安装脚本与助手、服务可写的交接目录 | L201 |
| 跨进程转发交易写入、更新后核对在途请求 | L204 |
| 同账户的规则持仓、手动调平与执行任务交接 | L205 |
| CrossEx 带仓调杠杆、同量换仓、持仓上限、普通 Maker 与 RPI 增量对冲、未决恢复 | L039 L205 L212 |
| Apyx CoW 与循环贷共用 STRC 账户、在途平空与零头归属 | L205 L212 |
| 中止信号组合、长驻进程的请求超时 | L206 |
| 交易所只读凭据、权限撤销后的缓存与恢复 | L209 |
| 只读令牌等靠删除文件吊销的凭据、root 脚本删除服务在写的文件 | L201 L207 |
| 只读令牌导出交易所订单、成交和流水中的私有引用 | L215 |
| 经环境变量、命令行或文件把凭据交给服务，同账户子进程的隔离 | L207 L211 |
| MEV 回执、重组、连续回滚和跨日结算 | L213 |
| Apyx 金库部署、EOA 授权与 Operator 跨操作共用 nonce | L207 L213 |
| Apyx 通用金库代码哈希核验、冷钱包与 Safe 签名、订单授权与迁移 | L216 |
| 用现价对参考价的涨跌外推更新较慢的值（Apyx 实时理论 CR、定价锚） | L217 |
| 浏览器直连外部只读源、纯 Safe 只读 RPC 与生产 CSP | L218 |
| 抵押借贷休市/预警降杠杆 LTV 求解与行情断源区分 | L219 |
| 多 RPC / 多节点故障转移广播的结果聚合与在途收敛 | L213 L220 |
| Morpho 原子循环贷单例余额、折价判档、计息后合仓额度与减仓路由精确输入 | L221 |
| 链上双轨 RBF 按 (operator, nonce) 分组、死 nonce 阻断与良性重组收敛 | L213 L222 |
| 多 RPC/WS 高水位防毒化三层同步自愈与无时间戳锚点保护 | L208 L213 L223 |
| Kyber 碎单合仓、双资产账本、整仓对冲与重组回滚 | L093 L213 L224 |
| CoW 终局盈余、Morpho 本金及撤押净售出、直接还款与链重组核账 | L213 L225 |
| 多所并行接针（Gate/Bitget -> Binance）、平台 Bitget 复用与不可原地改单 | L205 L207 L226 |
| 双腿分档开平仓、最小量拆分、按委托数量询价 | L100 L227 |
| 保证金守卫迟滞、远端心跳与快照时效、滚动告警缺口 | L228 |
| 人工强平、急停与撤单并发，未受理请求的状态与原号重试 | L229 |
| 跨所资金费已结算历史、换腿比较与告警恢复 | L228 L230 |
| 资金费规则的费率连接、结算切换与原请求重试 | L231 |
| 全市场历史资金费归档、空窗复查、旧档与近期缺口并存 | L232 |

审查中确认的缺陷值得复用时，按 LESSONS.md 的《记录规则》新增或更新条目，并登记到上表。
