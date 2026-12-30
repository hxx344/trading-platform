# trading-platform

统一交易平台。第一个模块 ASTER 配对（保证金平衡划转、ADL 应急处理，以及后来的双边错价拆单）已在 v0.244.0 下线：`config.json` 的 `pairs` 与 `secrets.json` 里配对的三个账户保留并被忽略，库里的配对与拆单记录保留不读，回退方法见 [docs/pair-removal.md](docs/pair-removal.md)。原来的说明留档在 [docs/archive/aster-pairs.md](docs/archive/aster-pairs.md) 与 [docs/archive/aster-unwind.md](docs/archive/aster-unwind.md)。

第二个模块“原油双腿”（Binance/Bybit 的 BZUSDT、CLUSDT，同所或跨所两腿）自 v0.8.0 起可用（2026-11-13、11-14 已在真实账户上开仓、平仓各两笔，见 [docs/live-results.md](docs/live-results.md)），方案与进度见 [docs/oil.md](docs/oil.md)；只在 `config.json` 有 `oil` 时启用。

第三个模块“期权 Greeks”（Bybit BTC 期权铁鹰 / 卖出宽跨：手动开平仓、周五定时开仓、收益页、组合询价）自 v0.11.0 起可用，方案与进度见 [docs/options.md](docs/options.md)；只在 `config.json` 有 `options` 时启用，启用在设置页「从工作台导入」里完成（见下文部署一节）。

第四个模块“行情监控”（工作台 Monitor 分批接入，方案与进度见 [docs/monitor.md](docs/monitor.md)）第一批是 Anthropic 价差：Binance、Hyperliquid（xyz:ANT、io:ANTH）、Lighter RH 的报价与 15 分钟 K 线，按每股口径算溢价，只读公开行情，不需要密钥。在设置页「从工作台导入」里勾选「启用行情监控」即可启用（命令行 `sudo bash install.sh --import-workbench --monitor`，见下文部署一节），写入的是 `"monitor": { "anthropic": {} }`；也可以手写这一段（可加 `"shares": { "outstanding": 13.116, "diluted": 17.68 }`，十亿股，不写用这两个默认值，须满足 1 ≤ 流通 ≤ 完全稀释 ≤ 100）。第二批起加了原油价差（Binance BZUSDT / CLUSDT 标记价与 15 分钟 K 线，布伦特 − WTI，USDT / 桶），配置写 `"oil": {}`，导入时随「启用行情监控」一起写入，已启用的配置会补上缺的市场。没有 `monitor` 时不采集、不显示页面，行为与之前相同。启用后服务器会定时访问 Binance、Hyperliquid、Lighter RH 的公开行情接口（`deploy/config.example.json` 带了这一项，安装脚本生成的配置不带）；服务器所在地区被某家交易所限制时，那一家读不到，页面显示为快照或暂无数据，其余功能不受影响。

在「行情监控 → 合约价差」可以收藏或屏蔽组合、设置持续净价差提醒，并从机会表或展开详情带入「原生跨所套利」。旧工作台的提醒规则从设置页导入，自选等浏览器偏好从合约价差页的「监控工具与设置」迁移。见[合约价差导入说明](docs/module-import.md#合约价差规则与筛选)。

第五个模块“资产账本”（工作台 Asset）分批接入：第一批（v0.12.0）是从工作台导入的账本、资产走势、日变化归因、出金与资金流的只读展示，第二批（v0.16.0）可在页面编辑手动资产、修改汇率、登记出金与资金流，第三批（v0.19.0）连接交易所并在页面打开时每 60 秒同步余额、行情与人民币汇率（凭据加密保存在数据目录）。方案与进度见 [docs/asset.md](docs/asset.md)；只在 `config.json` 有 `asset` 时启用，启用与导入账本都在设置页「从工作台导入」里完成（见下文部署一节）。

独立 [CrossEx](docs/crossex.md) 位于「交易中心 → CrossEx」，默认提供 KORU 公开行情和保证金试算。用「连接账户」新建 Gate CrossEx 专用连接，逐腿核实杠杆，在预览确认后按等股单次或分时开仓、只减平仓。设置页可开关，不导入旧版凭据或交易任务。

新增模块的启用与数据迁移一律做进「从工作台导入」面板及其命令行，不要求手改 `config.json`，见 [docs/module-import.md](docs/module-import.md)。

方案、决策与进度见 [docs/plan.md](docs/plan.md)；执行器的状态机语义、回滚与已知限制见 [docs/executor.md](docs/executor.md)。

「链上 → 链上折价套利」使用 Gate、OKX、Binance 和 Bitget 的资产账本只读连接。服务端按整笔预算模拟买入，再向所选币链的账户充值地址模拟转账，按余额增量核对最低充值量、盘口和费用。现货与永续按净收益率排名；价格冲击超过 5%、充值资格或地址无法核实时跳过。关闭页面后仍会扫描，达到提醒条件时通过飞书推送。Binance 和 Bitget 的现货及 USDT 永续优先使用公开 WebSocket 行情。[启用方式与费用口径](docs/chain-arb.md)

## 开发

需要 Node 24.15+ 与 pnpm。

```bash
pnpm install
pnpm check       # 类型、架构与源码契约
pnpm quality:test  # 按 Git 差异选择关联测试，页面可加 --browser
pnpm build:web   # 构建服务页面到 web/dist（发布包与服务启动都需要）
pnpm test        # 全部离线测试，不连任何交易所
```

页面开发：服务照常运行（默认 http://127.0.0.1:4720），另开 `pnpm dev:web`，打开 http://127.0.0.1:5173 先登录，`/api` 由开发服务器转发（目标用 `TP_DEV_TARGET` 改）。页面源码在 `web/src`，所有模块的页面都按 [docs/frontend.md](docs/frontend.md)《页面开发规则》开发（照工作台同功能页面排版、复制工作台样式）。

本地模拟运行（只用模拟交易所）：`node src/main.ts --data-dir ./.data --port 4711`，浏览器打开 `http://127.0.0.1:4711`。

本地看资产页（假数据，不读真实账本）：`pnpm build:web` 后执行 `node scripts/asset-demo.ts --data-dir <空目录的绝对路径> --port 4730`，用数据目录 `access-url` 里的链接登录，打开 `http://127.0.0.1:4730/#/asset`。

## 部署（Linux 服务器，root）

首次安装或从 v0.296.1 及更早版本迁移，建议在自己的目录执行下方整条命令。命令固定的是引导器及其摘要，安装目标仍是最新正式版。引导器先验签再调用 sudo，并在当前目录保存已核验的安装脚本供后续配置使用。升级到 v0.297.0 后，页面确认更新也会先验签。

```bash
b=$(curl -qfsSL --proto '=https' --max-time 60 https://github.com/hxx344/trading-platform/releases/download/v0.383.0/bootstrap.sh) && [ "$(printf '%s\n' "$b" | sha256sum)" = '7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac  -' ] && bash -c "$b" -- install.sh
```

- **首次执行即启动服务**（空配置，还没有任何模块），然后在页面上导入：打开本机页面（见下），在「设置」页的「从工作台导入」里点「读取工作台」，页面列出原油执行账户、期权账户、行情监控与资产账本能否导入及原因；勾选后点「导入所选并重启服务」。导入由安装脚本装好的 root 导入助手（`trading-platform-import.path` / `.service`）完成：只读工作台数据，写好 `config.json`、`secrets.json`，以服务账户校验后重启服务，启动失败时恢复导入前的配置。
- 命令行方式仍可用：`sudo bash install.sh --import-workbench` 加下面至少一个模块选项（`--oil`、`--options`、`--monitor`、`--asset` 等）。只读工作台数据，不改动工作台；工作台数据目录不在 `/var/lib/project-aggregation` 时加 `--workbench-data <目录>`。ASTER 配对已下线，不再导入，`--pairs` 也已去掉。飞书告警机器人不再随导入带过来，需要时在 `secrets.json` 手写 `feishu`（格式见 `secrets.example.json`）。
- 原油执行账户（Binance/Bybit，见 [docs/oil.md](docs/oil.md)）：页面「从工作台导入」的预览同时列出工作台的原油执行账户（交易所、账户模式、打码账户、能否导入及原因），勾选「导入原油执行账户」后随导入一起写入；命令行为 `sudo bash install.sh --import-workbench --oil`。工作台里有实盘启用的原油自动规则、执行中或待核对的原油规则，或该交易所还有未结束的执行任务时，拒绝导入该交易所账户，须先在工作台停用规则并让任务完成或停止；已配置的交易所不覆盖。原油与海力士下单不设名义金额上限（v0.50.0 起），导入不写 `oil.notionalLimits`，已有的这一项不再生效。导入后页面出现「原油」标签。
- 行情监控与资产账本（见 [docs/module-import.md](docs/module-import.md)）：
  - 页面「从工作台导入」的预览同时列出行情监控（本项目是否已启用、股数取默认值）与资产账本（工作台 `<工作台数据目录>/modules/asset/ledger.sqlite` 里每个用户的资产与快照条数、能否导入及原因，以及本项目上次导入），勾选「启用行情监控」「导入资产账本」（多个用户时选一个）后随导入一起写入，只勾这两项也可以。
  - 命令行为 `sudo bash install.sh --import-workbench --monitor --asset [--asset-owner <用户>]`（两项可分开用，也可与 `--oil`、`--options` 同用；账本有多个用户时须加 `--asset-owner`）。
  - 行情监控写入默认股数（流通 13.116、完全稀释 17.68 十亿股；工作台的股数设置只存在浏览器里，带不过来），已启用时保留现有设置。
  - 资产账本先写入数据目录的 `asset.sqlite`（以服务账户身份写入，600），再写配置并重启；账本写入失败时什么都不改；配置检查或启动失败时恢复导入前的配置，已写入的账本保留，重新勾选导入即可。
  - 已启用 `asset` 时再导入只整体替换账本、不重启服务，页面下次读取就是新数据。
  - 账本行不带凭据、钱包地址与密钥尾号；工作台保存的交易所连接（v0.19.0 起）由以工作台库属主身份运行的子进程用工作台资产模块 `config.json` 的 `credentialKey` 解开，经管道直接交给写入子进程，用本服务的密钥（数据目录 `asset-credential.key`）重新加密，与账本在同一事务写入；预览与结果只列连接名，工作台密钥缺失或解不开时只导入账本并写明原因（规则见 [docs/asset.md](docs/asset.md) A-3/A-4）。重新导入会整体替换账本与已保存的连接，页面上做过的修改一并被覆盖。
  - 备选：手写 `config.json` 的 `monitor` / `asset` 段后执行 `sudo bash install.sh`，账本用 `sudo -u trading-platform node /opt/trading-platform/current/src/asset/import.ts --from <工作台数据目录>/modules/asset/ledger.sqlite --owner <工作台用户名> --data-dir /var/lib/trading-platform` 单独导入（`trading-platform` 账户须能读到工作台的库）。
- 期权账户（工作台期权模块 Greeks 的 Bybit 密钥与风险上限，见 [docs/options.md](docs/options.md)）：页面「从工作台导入」的预览同时列出工作台期权账户（打码 UID、能否导入及原因），勾选「导入期权账户」后随导入一起写入；命令行为 `sudo bash install.sh --import-workbench --options`（可与 `--oil` 同用）。工作台开着自动开仓（`AUTO_OPEN`）、不是实盘主网、还有未结束的订单 / 执行任务 / RFQ，或还在跟踪一组策略时拒绝导入；导入时用密钥读一次 Bybit 账户 UID 并检查权限、绑定 IP 与统一账户。已配置 `options` 时不覆盖。导入后页面出现「期权」标签，导入写入的配置里定时开仓为关闭（要用时在期权页打开；数据目录里留有以前的 `options.sqlite`、且当时在页面打开过定时开仓时，沿用页面上的开关，导入后先在期权页确认），工作台期权模块此后不能再用这个账户下期权单。
- 首次执行放好程序（`/opt/trading-platform`）、系统账号 `trading-platform`、数据目录 `/var/lib/trading-platform`、导入交接目录 `/var/lib/trading-platform-import`、示例配置和空配置，并启动 systemd 服务 `trading-platform`。也可以按 `/etc/trading-platform/config.example.json` 与 `secrets.example.json` 手写配置后再执行一次。
- 每次执行都是增量升级。v0.64.0 起，`trading-platform.service` 运行交易和行情采集（v0.244.0 之前还有 ASTER 配对的划转与 ADL），`trading-platform-control.service` 提供浏览器入口和在线更新。首次从单进程升级会有一次有序重启。此后只更新页面资源时刷新即可载入新版，控制面代码升级或单独执行 `sudo systemctl restart trading-platform-control` 时，浏览器可能短暂断开，后台交易继续运行。执行器代码、单元或生效配置变化时，安装器会有序重启执行器并验证启动。配置校验或启动失败的处理见 [docs/update.md](docs/update.md)。
- v0.67.0 起，`trading-platform-market.service` 单独运行公开盘口订阅、期权链和行情历史读取。它使用独立账户和本机套接字。单独重启或升级行情服务时，执行器继续订阅账户推送、核对原委托和处理已成交风险。需要盘口的新委托在发送前检查交易所时间、原始接收时间和行情连接代次。恢复后使用新连接取得的新鲜盘口。历史数据仍使用原 SQLite 文件，日志可用 `journalctl -u trading-platform-market` 查看。
- 修改启动配置后，再运行一次安装命令使它生效。
- 页面在线更新（v0.51.0 起）：侧栏「系统」组的「系统更新」查看最新正式版，确认后由服务器上的 root 助手执行 `install.sh --version <新版本>`，按组件激活并显示结果。旧助手无法验证首次迁移时下载的脚本。指定旧版本回退使用命令行。
- 指定或回退版本可用 `sudo bash install.sh --version v0.296.1`。离线安装需保留已验证的安装器，把同一签名版本的 `trading-platform.tar.gz`、`SHA256SUMS` 和 `SHA256SUMS.sig` 放到同一目录，再执行 `sudo bash install.sh --package <目录>`。回退前先看下文《回退到旧版本》。
- 打开页面：
  - **Tailscale（推荐）**：在 `/etc/trading-platform/config.json` 加一行 `"host": "<服务器的 Tailscale IP>"`（`tailscale ip -4` 查看，只能填本机的具体 IP，不能填 `0.0.0.0`），再执行一次 `sudo bash install.sh`，之后直接打开 `http://<Tailscale IP>:4720/`。该地址绑不上时（开机 Tailscale 还没连上、节点已登出）服务照常运行，持续重试，间隔最长 30 秒；配置检查会提示地址不在本机网卡上。
  - **SSH 隧道**：服务总在 `127.0.0.1:4720` 监听，写不写 `host` 都能用。在自己电脑上执行 `ssh -N -L 4720:127.0.0.1:4720 <服务器>` 后打开 `http://127.0.0.1:4720/`。
  - **登录**：`sudo bash install.sh --set-password` 设置登录密码（输入两次、不回显，只保存 scrypt 摘要到 `/etc/trading-platform/login-password`；沿用当前已装版本，不联网升级；脚本化时加 `--password-stdin` 从标准输入读一行；更换密码同样执行，已登录的浏览器须重新登录，只读接口令牌全部吊销），之后页面输入密码即可。连续输错 5 次后锁定 30 秒，每再错一次锁定时间加倍，最长 15 分钟；一小时没有输错就重新计数。`sudo cat /var/lib/trading-platform/access-url` 里的登录链接始终可用（也会解除锁定）；删除 `login-password` 再执行一次安装脚本即取消密码。登录状态保留 30 天，服务重启（升级、页面导入）后不用重新登录。
  - 页面固定有这几页，按配置另有模块页：
    - 「运行状态」（默认首页；后台循环、数据库、主进程共享 Aster 客户端的请求权重、飞书发件箱与定时摘要；开了副服务器巡检心跳时多一栏送达情况）
    - 「日志」（服务日志，与 `journalctl -u trading-platform` 相同，可只看告警与问题；数据目录 `logs.sqlite` 保留 14 天、最多 5 万行，删掉只丢页面上的日志）
    - 「拦截统计」查看近 24 小时的防火墙丢包、流量和告警。可以按 IP、地区、AS 或规则筛选，展开查看封禁原因、关联事件和到期时间。安装器检测到本机 `/var/lib/crowdsec/data/crowdsec.db` 时自动启用只读采集。后装 CrowdSec 时重新执行平台安装命令即可。详见 [CrowdSec 拦截统计](docs/crowdsec.md)。
    - 「飞书告警」（按类别开关此前没有页面设置的飞书告警：服务故障、执行任务、海力士调平、期权、DEX、MEV 等；关闭后只写日志，重新开启不补发，见 [docs/feishu-alerts.md](docs/feishu-alerts.md)）
    - 「设置」（从工作台导入、模块开关、飞书定时摘要、只读令牌、登录会话、请求权重说明）
    - 配置了原油执行账户时还多一个「海力士」页（SK 海力士 ADR 与正股的溢价与盘口、持仓、下单预览与实盘确认、任务；同所两腿名义平衡：净敞口读数、可在页面修改的调平线 / 硬上限 / 最小差额、飞书告警与一键单腿调平，阈值存在数据目录的 `hynix.sqlite`；与原油共用执行账户和执行器，见 [docs/hynix.md](docs/hynix.md)）
    - 配置了原油执行账户时多一个「原油」页（价差与盘口、持仓、下单预览与实盘确认、任务与人工处理、自动开平仓，以及原油总盈亏：每分钟记录持仓浮盈亏、每 5 分钟同步资金费 / 平仓盈亏 / 手续费账单，存在数据目录的 `oil-pnl.sqlite`，这个文件打不开时只是不显示盈亏，其余照常）
    - 配置了 `options` 时多一个「期权」页（执行台、持仓、组合执行、收益、组合询价，见 [docs/options.md](docs/options.md)）
    - 配置了 `monitor` 时多一个「行情监控」页（Anthropic 价差：对比合约切换、当前溢价与两边每股价、溢价率 / 每股价差 / 每股价格走势、近期观察、换算说明；配置了原油时多一个「原油」标签：当前价差与两腿标记价、价差 / 价格对比走势、近期观察；原油与海力士的图表下方有交易所实时对比表，列出各交易所同所两腿的价差与资金费年化，只在页面打开时按需读取各交易所公开行情，结果 5 秒内共用；对比表下方是多空价差资金费：原油 Binance 4 小时、海力士 Hyperliquid 每小时的已结算资金费，后台每 5 分钟回补一次，存进 `monitor.sqlite`，按区间显示累计资金费与累计年化；点对比表某一家的年化可展开这一家两腿最近 60 天的实际结算（按需读取交易所公开历史，5 分钟内共用，不入库）；三个市场的价差走势图都有 7 日均线、20 日布林带与 Z-score，可按市场开关）。行情由服务后台采集（报价每 10 秒、K 线每 60 秒），K 线历史在数据目录的 `monitor.sqlite`（最多保留 400 天；删掉只丢历史，重启后从交易所回补最近约 50 天），这个文件打不开时只是不显示行情监控页，其余功能照常。
    - 配置了 `asset` 时多一个「资产」页（资产总览、历史记录、出金记录；交易所连接；可编辑手动资产、修改汇率、登记出金与资金流；页面打开时每 60 秒同步交易所余额、行情与汇率，服务端不定时同步）。
- 需要代理时写 `/etc/trading-platform/environment`，例如 `NODE_USE_ENV_PROXY=1` 与 `HTTPS_PROXY=…`。
- 合约价差的质量依据可选用 CoinGecko 演示键 `COINGECKO_DEMO_API_KEY=…` 和币种映射 `PERPETUAL_COIN_IDS={"XXX":"coin-id"}`。两项也写在这个文件里，未设置时使用公开限额与自动匹配。修改后用当前版本的安装脚本执行 `sudo bash install.sh --version "$(cut -d' ' -f1 /opt/trading-platform/current/VERSION)"`，安装器会重新生成 `market.env`，仅重启行情服务。
- 只校验配置、不启动（`node` 用 `systemctl cat trading-platform` 里 ExecStart 的那个）：`sudo -u trading-platform node /opt/trading-platform/current/src/service/main.ts --config /etc/trading-platform/config.json --check-config`。
- 执行日志可在页面「日志」或 `journalctl -u trading-platform -f` 查看。页面监听和资源切换记录在 `journalctl -u trading-platform-control`。
- 外部巡检（v0.46.0 起）：`GET /api/ready` 不用登录，服务就绪时返回 200 `{"ready":true}`，否则返回 503 `{"ready":false}`，不带其他内容。
  - 就绪的条件：服务没在停止、持有写入租约，并且「运行状态」页列出的每个循环最近 3 分钟内都完成过一轮。这个循环是历史清理（配了原油执行账户或原生跨所时换成两腿任务循环）。v0.244.0 起不再有划转、ADL、持仓读取三条循环。刚启动、还有循环没完成第一轮时是 503。原油规则、期权、行情监控、资产、飞书发件等其他后台循环不参与判定。
  - 它判断的是进程在运行、持有租约、这些循环没卡住，**发现不了交易所连不上**：交易所报错记在各模块自己的状态与事件里，由服务自己的飞书告警和页面提示处理。例外是配了原油、有未结束的两腿任务且交易所持续超时的时候，两腿任务循环一轮可能超过 3 分钟，接口会暂时变成 503。
  - 只支持 GET（HEAD、OPTIONS 等方法照旧要登录，返回 401）。接口只在服务监听的地址上可达（`127.0.0.1` 与 `config.json` 的 `host`），Host 头检查照旧（须是本机回环地址或 `config.json` 的 `host`），不需要也不应该为它对公网开放端口。
  - 副服务器能直连本机（例如同在一个 Tailscale 网络）时，可以让副服务器的巡检直接探测 `http://<本机 Tailscale IP>:4720/api/ready`（`install-watch.sh --main <本机 Tailscale IP>:4720`）。连不到时用下一条的心跳。
- EQN 快讯与异动行情（v0.72.0 起，见 [docs/news.md](docs/news.md)）：侧栏「快讯」页与行情监控「异动行情」页签，只读展示 eqn.news 的公开快讯。默认开启，服务器需能出站访问 `api.eqn.news:443`；不需要时在 `config.json` 写 `"news": false` 再执行一次 `sudo bash install.sh`。
- 副服务器巡检心跳（v0.47.0 起，见 [docs/watch.md](docs/watch.md)）：本服务每 30 秒向副服务器推送一次签名心跳，带上是否就绪；副服务器 90 秒收不到或收到“未就绪”算一次失败，连续 3 次（约 3～5 分钟）发飞书告警。主服务器只有出站连接，不用开端口，也不用另装程序。
  - 副服务器：`b=$(curl -qfsSL --proto '=https' --max-time 60 https://github.com/hxx344/trading-platform/releases/download/v0.383.0/bootstrap.sh) && [ "$(printf '%s\n' "$b" | sha256sum)" = '7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac  -' ] && bash -c "$b" -- install-watch.sh --heartbeat-listen 0.0.0.0:8792 --webhook-stdin --name 统一交易平台 < /path/to/webhook`，安全组放行 TCP 8792、来源只填本机公网 IP。已部署过（含工作台版本的 main-watch）时不带参数执行即升级，配置保留。
  - 本机：执行副服务器脚本结束时打印的命令 `sudo bash install.sh --watch-url http://<副服务器 IP>:8792/heartbeat --watch-token-stdin < /path/to/heartbeat-token`。本机装过工作台推送端的，用 `sudo bash install.sh --watch-import` 直接沿用它的地址与令牌，并停用它（之后副服务器只收到本服务的就绪情况，工作台不再上报）。关闭用 `sudo bash install.sh --watch-off`。这几个开关沿用当前已装版本，不联网升级。
  - 核对：页面「运行状态」→「副服务器巡检心跳」；副服务器上 `sudo main-watch probe`。
- 飞书定时运行摘要（照工作台的「ASTER 运行摘要」卡片）：默认每 60 分钟一张，服务首次启动约 2 分钟后发第一张；重启沿用下次发送时间，停机错过的周期只补发一张（启动约 2 分钟后，等各模块读到状态再发），不逐期补发。发往 `secrets.json` 的 `feishuScheduled` 机器人（格式同 `feishu`：`{"webhook": "…", "secret": "…"}`，手写在 `secrets.json`），没有时发往告警机器人 `feishu`。间隔在页面「设置」→「飞书定时运行摘要」修改（1–1440 分钟，0 关闭，保存后以页面为准、重启保留），那里也能「立即发送一张」；没在页面改过时用 `config.json` 的 `"summary": {"intervalMinutes": 30}`（改完执行一次 `sudo bash install.sh`）。换了机器人（例如补上 `feishuScheduled`）后，重启约 2 分钟会先发一张到新机器人。已配置且未关闭的原油、期权各在卡片里加一段（模块状态、最后成功读取时间、未结束与待人工核对任务数，过期或读取失败会写明）；原油、期权都没有时不发。

## 回退到旧版本

`sudo bash install.sh --version <版本>`。新版安装器只接受已签名版本，另保留显式在线回退到 v0.296.1 的固定摘要。更早的历史记录仅供兼容性参考。回退前按下表处理：目标版本早于表中某一行的版本时，那一行就要做；跨过多个版本时，涉及的每一行都要做。旧版本不认识的配置字段会让配置检查失败，安装脚本因此也不会自动回退。

登录后的「系统更新」对话框可按目标版本做只读回退兼容性预览，一次列出跨过的约束、人工步骤与依据；读不到的业务状态会标为「未知」，不会改配置或切换版本。详见 [docs/update.md](docs/update.md)《目标版本回退兼容性只读预览》。

| 回退到早于 | 回退前要做的事 | 说明 | 详见 |
| --- | --- | --- | --- |
| v0.367.0 | 用过历史压缩的，停服备份并用新版 `sudo -u trading-platform node /opt/trading-platform/current/src/service/sqlite-maintenance.ts /var/lib/trading-platform --unpack` 成功解包后再回退 | 旧版无法直接读取压缩的资金费历史。解包不恢复已删除的接针录制 | [docs/funding-arb.md](docs/funding-arb.md#操作与回退) |
| v0.303.0 | 停止 CrossEx 分时计划，核对委托并结清 KORU 双腿或人工交接，移除专用连接；如有配置键 `crossExKoru` 则先移除该键 | 旧版不识别新开关，也不会管理 CrossEx 任务及仓位 | [docs/crossex.md](docs/crossex.md) |
| v0.281.0 | `config.json` 写了 `"varLighter": "external"` 的：改为 `false`（如不再由外部原型机接管则删掉 `varLighter`）后再回退；曾屏蔽 `trading-platform-dex.service` 的机器用当前或更新的安装器执行回退 | `v0.280.0` 及更早版本只认 `boolean` 类型的 `varLighter`，不认 `"external"`，旧版安装脚本遇到 `mask` 单元会阻断或失败回滚 | [docs/dexspread.md](docs/dexspread.md) 第 88 节 |
| v0.271.0 | 停止原生跨所金额梯度规则，核实并结清在途委托与两腿余仓 | 旧版无法继续梯度调仓，固定数量规则可沿用 | [docs/native-spread.md](docs/native-spread.md)《按金额分档开平仓》 |
| v0.269.0 | 在「交易账户」页配置过 OKX 账户的（非工作台导入/原油托管）：先停止所有含 OKX 的原生自动规则，在任务进度与 OKX 上核实并结清在途单和两腿持仓，再在「交易账户」页移除页面配置的 OKX 账户，然后回退 | v0.268.0 及更早版本不读 `okx-account.json`，未在 `config.json` `oil` 中配置 OKX 时不会挂载 OKX 连接器；通过工作台导入/原油配置托管的 OKX 账户不受影响，无需移除 | [docs/native-spread.md](docs/native-spread.md)《独立「交易账户」模块与 OKX 页面账户配置》 |
| v0.268.0 | 在「原生跨所套利」页配置过 Gate、Lighter、Lighter RH 或 Hyperliquid XYZ 账户的：先停止所有含这四个场所的自动规则，在任务进度与交易所上核实并结清在途单和两腿持仓，再在页面移除对应账户，然后回退 | v0.267.1 及更早版本不认 `gate`、`lighter`、`rh-lighter`、`hl-xyz` 场所，库里留着该场所的账户或任务时旧版读到会报错；`gate-account.json`、`lighter-account.json`、`rh-lighter-account.json`、`hl-xyz-account.json` 旧版本不读，可留可删 | [docs/native-spread.md](docs/native-spread.md)《Gate / Lighter / Lighter RH / Hyperliquid XYZ 场所与机会表扩展》 |
| v0.259.0 | 配置了 `config.json` `cexWick`、在页面接入过「CEX 接针」或写过密钥 `cexWickGate` / `cexWickBitget` / `cexWickBinance` 的：先在「CEX 接针」页点击「急停全撤」并结清 Gate / Bitget / Binance 全部实盘挂单与持仓，再移除页面账户凭据并删去上述配置与密钥块后回退 | 旧版本不认识 `cexWick` / `cexWickGate` / `cexWickBitget` / `cexWickBinance`，配置检查会失败；`cex-wick-credentials.json` 与 `cex-wick*.sqlite` 旧版本不读，留着即可；已下线的 `aster-wick*.sqlite` 原样保留 | [docs/archive/cex-wick.md](docs/archive/cex-wick.md) |
| v0.244.0 | 升级后保留的 `config.json` 的 `pairs` 与 `secrets.json` 里配对的三个账户不要删，就不用做什么。删过其中账户的：先把账户补回，或从 `config.json` 删掉 `pairs`。v0.244.0 起首次安装、还没有任何模块的空配置：先加 `"pairs": []` | 下线前的版本按 `pairs` 登记 ASTER 配对：缺少引用的账户时拒绝启动，没有任何模块时要求写 `pairs`。库里的配对（停用）、划转与 ADL 记录和 `aster-unwind.sqlite` 都还在，回退后配对仍为停用 | [docs/pair-removal.md](docs/pair-removal.md) 第 4 节 |
| v0.209.0 | 开过以太坊主网 MEV 套利（本机托管、页面启用或 `--set-mev-remote` 远端节点）的：先在「MEV 套利」页停止实盘并等待在途交易结清；在主平台执行 `sudo bash install.sh --unset-mev`（页面启用过的同步在设置页签移除 `mev-wallet.json`），远端节点机执行 `sudo bash install-mev-worker.sh --uninstall`，然后回退 | `v0.208.0` 及更早版本按 Base 主网读 MEV 配置且不认 `mode: "remote"` / `controlToken`，主网 `mev.sqlite`（`chainId = 1`）也不兼容旧版 Base 引擎；关闭 MEV 时数据目录里的 `mev.sqlite` 旧版本不读，若回退后需重开 Base MEV 须先移走或归档该库 | [docs/mev.md](docs/mev.md) 1.4 |
| v0.207.0 | 在「原生跨所套利」页配置过 Aster 或 Bitget 账户的：先停止所有含这两个场所的自动规则，在任务进度与交易所上核实并结清在途单和两腿持仓，再在页面移除对应账户，然后回退 | v0.206.0 及更早版本不认 `aster`、`bitget` 场所，库里留着该场所的账户或任务时旧版读到会报错；`aster-account.json`、`bitget-account.json` 旧版本不读，可留可删 | [docs/native-spread.md](docs/native-spread.md)《Aster 与 Bitget 场所》 |
| v0.205.0 | 在「原生跨所套利」页配置过 Hyperliquid 账户的：先停止所有含 Hyperliquid 的自动规则，在任务进度与 Hyperliquid 上核实并结清在途单和两腿持仓，再在页面移除 Hyperliquid 账户，然后回退 | v0.204.0 及更早版本不认 `hyperliquid` 场所，库里留着该场所的账户或任务时旧版读到会报错；`hyperliquid-account.json` 旧版本不读，可留可删 | [docs/native-spread.md](docs/native-spread.md)《Hyperliquid 场所》 |
| v0.186.0 | 在页面启用过「Aster 接针」的：先在「Aster 接针」页停止策略并结清实盘持仓；不想让专用私钥留在服务器上，就在「参数与风控 → 账户与凭据管理」移除账户凭据，然后回退 | v0.185.1 及更早版本不读数据目录里的 `aster-wick-credentials.json` 与 `aster-wick-account.json`，回退后未写 `config.json` `asterWick` 时入口隐藏、引擎不再运行；文件与 `aster-wick.sqlite` 留着不影响旧版本。用 `config.json` 托管的不受影响（注：从 v0.180.0–v0.185.1 升级到 v0.186.0 前，若 `config.json` 的 `disabledModules` 含 `asterWick`，须先移除该项） | [docs/archive/aster-wick.md](docs/archive/aster-wick.md) 第 9 节 |
| v0.180.0 | 配置了 `config.json` `asterWick` 或 `secrets.json` `asterWickBinance` 的：先在「Aster 接针」页急停全撤并结清全部实盘持仓，再删去这两项配置块后回退 | 旧版本不认识 `asterWick` / `asterWickBinance`，配置检查会失败；`aster-wick.sqlite` 旧版本不读，留着即可 | [docs/archive/aster-wick.md](docs/archive/aster-wick.md) 第 2.3 节 |
| v0.155.0 | 在「设置」页的「模块开关」里把已关闭的模块全部开启（或手工删掉 `config.json` 的 `disabledModules`），然后回退 | 旧版本不认识 `disabledModules`，配置检查失败；`"news": false`、`"varScreener": false` 旧版本认识，不用处理。回退后要停用模块只能手工删改配置块 | [docs/module-switch.md](docs/module-switch.md) |
| v0.90.0 | 用 v0.90.0 或更新的安装器指定旧版（不要直接运行旧版本自带的 install.sh） | 安装器停用 DEX 价差服务，把 `varlighter.sqlite` 复制回执行面数据目录，旧执行进程接着采集；用旧安装器回退时 DEX 服务继续运行，旧执行进程读不到拆分后的样本 | [docs/dexspread.md](docs/dexspread.md) 11.6 |
| v0.86.0 | 在页面启用过 MEV 套利的：先在「MEV 套利」页停止实盘；不想让热钱包私钥留在服务器上，就在「设置」页签移除热钱包，然后回退 | v0.85.0 不读数据目录里的 `mev-wallet.json`，回退后「MEV 套利」页消失、引擎不再运行；文件与 `mev.sqlite` 留着不影响旧版本，重新升级接着用。用 `--set-mev` 启用的不受影响 | [docs/mev.md](docs/mev.md) 第 5 节 |
| v0.84.0 | 开过 MEV 套利的：先在「MEV 套利」页停止实盘，再执行 `sudo bash install.sh --unset-mev`（在当前版本下执行），然后回退 | 旧版本不认识 `config.json` 与密钥文件里的 `mev`，配置检查失败；`mev.sqlite` 旧版本不读，留着即可；链上合约与热钱包不受影响 | [docs/mev.md](docs/mev.md) 1.4 |
| v0.74.0 | 从 `config.json` 删掉 `monitor.goldoil`（只配了金油比时删去整个 `monitor`）；先在「金油」页确认没有未结束或待人工处理的金油任务 | 旧版本不认识 `monitor.goldoil`，配置检查失败；也不认识 `XAUUSDT` 与金油任务，无法推进、核对或释放这些任务。`monitor.sqlite` 多出的 `goldoil_candles` 表与 `goldoil.*` 状态记录旧版本不读；执行库结构未变 | [docs/goldoil.md](docs/goldoil.md) 第 0、4 节、[docs/monitor.md](docs/monitor.md)「M-2f」 |
| v0.72.0 | 从 `config.json` 删掉 `news`（只在写过时） | 旧版本不认识 `news`，配置检查失败；快讯与异动行情不落库，没有数据要处理 | [docs/news.md](docs/news.md) 第 6 节 |
| v0.67.0 | 用支持独立行情服务的安装器指定旧版 | 回到 v0.66.0 等双进程版本会停用行情单元，由旧执行进程接回采集，沿用原数据目录 | [docs/update.md](docs/update.md) |
| v0.64.0 | 用 v0.64.0 或更新的安装器指定旧版本 | 安装器停止控制面、释放页面端口并恢复单进程。返回 v0.63.0 可直接沿用配置和业务库 | [docs/update.md](docs/update.md) |
| v0.61.0 | 不用改配置 | 旧版本的 Ondo 奖励市场盘口改回每分钟向交易所读一次（REST），重启后平均值与波动重新累积 | （Ondo 模块与文档已移除） |
| v0.60.0 | 从 `config.json` 删掉 `ondo`、从 `secrets.json` 删掉 `ondo`；在实盘挂单的先在页面停止并确认撤单完成 | 旧版本不认识 `ondo`，配置检查失败、整个服务不启动；数据目录的 `ondo-mm/` 旧版本不读，留着即可 | （Ondo 模块与文档已移除） |
| v0.59.0 | 不用改配置 | 旧版本的原油、海力士盘口与自动开平仓全部向交易所读取（每 3 秒），合约价差页不再有 Binance 的 RWA 合约 | [docs/oil.md](docs/oil.md) 12.4 |
| v0.58.0 | 先把四腿任务都处理到结束（待人工处理的先人工确认），再回退 | 旧版本把一组四腿当作两个独立的同所两腿任务：页面不成组，不再联动停止，停止只作用于被点的那个任务，不发四腿成交不等告警；未消费的四腿预览在旧版本确认时报错、不下单。每所剩下的持仓是同所两腿，旧版本可照常平仓 | [docs/oil.md](docs/oil.md) 11.5 |
| v0.57.0 | 不用改配置 | 旧版本的关联交易在原油、海力士图表下方，Anthropic 没有关联交易 | [docs/monitor.md](docs/monitor.md)《M14》的「详情页右侧栏」 |
| v0.56.0 | 先在原油页、海力士页把 OKX 腿的任务都处理到结束（待人工处理的先人工确认）、停用 OKX 规则；OKX 上的持仓先平掉；再从 `config.json` 的 `oil.accounts` 和密钥文件删掉 `okx` 项 | 旧版本见到 `okx`（配置或密钥文件）启动失败，整个服务不运行。删掉后：已结束的 OKX 任务不影响启动，主页与原油页照常读出；未结束的 OKX 任务不会让旧版本起不来，但旧版本没有 OKX 连接器，不撤 OKX 上的挂单、不核对成交与持仓，约 75 秒后转待人工处理，人工确认后才释放两腿合约的锁。没平的 OKX 持仓旧版本不再管理，须到 OKX 手工处理；跨所组合另一腿在 Binance / Bybit 的只剩单腿敞口：规则不会把它当成自己的，平仓预览按账户持仓算可平数量，海力士单腿会触发两腿不成对告警（实测与核对见详见一栏） | [docs/oil.md](docs/oil.md) 第 10.5 节 |
| v0.55.0 | 不用改配置 | 旧版本没有资产页「导入原表数据」；导入后的账本旧版本照常读取，数据目录的 `asset-backups/` 旧版本不读，留着即可 | [docs/asset.md](docs/asset.md) A-6 节 |
| v0.54.0 | 不用改配置 | 旧版本没有持仓页与行情监控的成交、关联交易面板；`asset.sqlite` 里新增的 `fill_cache` 只是缓存，旧版本不读，留着即可 | [docs/asset.md](docs/asset.md) A-5 节 |
| v0.53.0 | 不用改配置。先停用全部海力士规则与分批的原油规则，并处理掉它们的持仓与未结束任务 | 旧版本读不了海力士规则与分批规则（显示“规则参数无法读取”，不判断、不下单）；不分批的原油规则照常运行，但不再带阈值界限，只受基点价格保护界限约束 | [docs/hynix.md](docs/hynix.md) 第 8.3 节 |
| v0.52.1 | 不用改配置 | 旧版本每 30 分钟检查一次新版本，没有每分钟的发布页探测 | [docs/update.md](docs/update.md) 第 3 节 |
| v0.52.0 | 不用改配置。先在「海力士」页确认没有未结束或待人工处理的调平任务（待人工处理的要先人工确认），否则旧版本起不来。只有没做过调平任务时才能干净回退；做过之后建议升到修复版本而不是回退 | 旧版本按双腿读取任务，读到单腿的调平任务（含已完成的）会出错：有未结束或待人工处理的调平任务时旧版本启动失败，整个服务（含 ASTER 划转与 ADL）不运行；已结束的只要还在最近 20 个任务里，主页与海力士页的状态就读不出，直到被 20 个更新的任务挤出去。数据目录的 `hynix.sqlite`（平衡阈值）旧版本不读，留着即可 | [docs/hynix.md](docs/hynix.md) 第 7.5 节 |
| v0.51.0 | 不用改配置 | 旧版本没有页面在线更新；已装的 `trading-platform-update.path` 与 `.service` 留着无害（没人写更新请求就不会触发），要清掉见详见一栏 | [docs/update.md](docs/update.md) |
| v0.50.0 | `config.json` 的 `oil` 里没有 `notionalLimits` 的（v0.50.0 之后才首次导入原油账户），先补上 `"notionalLimits": { "perJob": "200", "openPer24h": "1000" }`；原来就有的不用改 | 旧版本要求这一项并恢复单笔与 24 小时开仓名义金额上限；回退后 24 小时内，之前确认的开仓也计入额度 | [docs/oil.md](docs/oil.md) 第 2 节 |
| v0.49.0 | 不用改配置。先在「海力士」页确认没有未结束或待人工处理的海力士任务 | 旧版本不认识海力士合约，无法推进、核对或释放这些任务；库结构未变 | [docs/hynix.md](docs/hynix.md) 第 4 节 |
| v0.48.0 | 不用改配置 | 旧版本里期权启动检查失败（Bybit 不通、密钥被拒、账户被占用、状态无法恢复）会让整个服务拒绝启动，ASTER 划转与 ADL 一起停；新版本只停期权并每 60 秒重试 | [docs/options.md](docs/options.md) 第 3 节 |
| v0.47.0 | 开了巡检心跳的先执行 `sudo bash install.sh --watch-off` | 旧版本不认识 `config.json` 与 `secrets.json` 的 `watch`，配置检查会失败；关闭后副服务器收不到心跳会告警，改用直连探测或卸载副服务器巡检 | [docs/watch.md](docs/watch.md) |
| v0.46.0 | 不用改配置。副服务器巡检（main-watch）指向了 `/api/ready` 的，先改回 `tcp://<地址>:4720`（设了登录密码时也可以用 `http://<地址>:4720/login`，没设密码时它返回 401） | 旧版本没有 `/api/ready`，不登录访问返回 401，巡检会持续告警 | 《部署》的外部巡检一条 |
| v0.36.0 | 从 `config.json` 删掉 `monitor.perpetual`（只配了合约价差时删掉整个 `monitor`） | 旧版本不认识 `perpetual`；`monitor.sqlite` 里的 `control.perpetual` 旧版本忽略 | [docs/monitor.md](docs/monitor.md) M-4a |
| v0.30.0 | 从 `secrets.json` 删掉 `feishuMonitor` | 旧版本按白名单读密钥；`monitor.sqlite` 里待应用的导入与“已导入”记录旧版本忽略；`notify-monitor.sqlite` 留在数据目录，其中未送达的行情告警不再发送 | [docs/monitor.md](docs/monitor.md) M-3b |
| v0.21.0 | 从 `config.json` 删掉 `monitor.hynix`（只配了海力士时删掉整个 `monitor`） | 旧版本不认识 `hynix` 市场；`monitor.sqlite` 里的海力士 K 线旧版本不读，再升级回来照常续用 | [docs/monitor.md](docs/monitor.md) M-2b |
| v0.20.0 | 从 `config.json` 删掉 `monitor.oil`（只配了原油时删掉整个 `monitor`） | 旧版本不认识 `oil` 市场；`monitor.sqlite` 里的原油 K 线旧版本不读，再升级回来照常续用 | [docs/monitor.md](docs/monitor.md) M-2a |
| v0.19.0 | 不用改配置 | `asset.sqlite` 新增的 `connections` 表与数据目录的 `asset-credential.key` 旧版本不读；回退期间资产页不同步，交易所行停在最后一次同步的值，再升级回来连接照常可用 | [docs/asset.md](docs/asset.md) A-3/A-4 |
| v0.28.0 | 不用改配置 | 原油盈亏库 `oil-pnl.sqlite` 旧版本不读，文件留在数据目录；再升级回来时账单从截止点续同步，停用期间的浮盈亏采样缺失、曲线在该段断线 | [docs/oil.md](docs/oil.md) 第 9 节 |
| v0.18.0 | 不用改配置 | 原油自动规则存在单独的 `oil-rules.sqlite`，旧版本不读；观察规则不下单，回退后不再记录信号，再升级回来时规则还在，原来在观察的继续观察（连续次数从零开始） | [docs/oil.md](docs/oil.md) 第 7 节 |
| v0.17.0 | 不用改配置。先在期权页「组合询价」确认没有未结束的询价（标签上不显示「进行中」；已成交但还没转成跟踪的也算未结束） | 旧版本不读询价记录，也不会因它拦下交易；询价成交的开仓组合照常跟踪与平仓，收益页该组在旧版本显示待核对 | [docs/options.md](docs/options.md) 第 4 节 |
| v0.16.0 | 不用改配置 | `asset.sqlite` 新增的 `sync_locks` 表旧版本不读；资产页回到只读，显示的是页面写入后的数据，不会回到导入时刻 | [docs/asset.md](docs/asset.md) A-2 |
| v0.15.0 | 不用改配置 | 配置与 `asset.sqlite` 照常可用，只是导入面板没有行情监控与资产账本两项，改用手写配置与单独的账本导入命令 | [docs/module-import.md](docs/module-import.md) 第 8 节 |
| v0.14.0 | 不用改配置 | `options.sqlite` 里新增的成交台账与收益采样表旧版本不读，再升级回来时继续使用；回退期间没有收益采样，曲线在这段断开 | [docs/options.md](docs/options.md) 第 4 节 |
| v0.13.0 | 先在期权页关闭定时开仓、确认没有进行中的期权任务，再从 `config.json` 的 `options` 删掉 `autoOpen`、`openHourUtc`、`openMinuteUtc`、`openWindowSeconds`、`marketFallback` | 旧版本按白名单读期权字段，多出字段会拒绝启动；`options.sqlite` 里多出的定时开仓记录旧版本会忽略 | [docs/options.md](docs/options.md) 第 4 节 |
| v0.12.0 | 从 `config.json` 删掉 `monitor` 与 `asset` | 旧版本不认识这两个字段；数据目录里的 `monitor.sqlite` 与 `asset.sqlite` 可以留着，旧版本不读它们 | [docs/monitor.md](docs/monitor.md)、[docs/asset.md](docs/asset.md) |
| v0.11.0 | 先在期权页确认没有进行中的期权任务和未结束订单，再从 `config.json` 删掉 `options`、从 `secrets.json` 删掉 `bybitOptions` | 旧版本不认识这些字段；`options.sqlite` 留在数据目录，旧版本不读 | [docs/options.md](docs/options.md) 第 4 节 |
| v0.10.0 | 从 `config.json` 删掉 `summary`、从 `secrets.json` 删掉 `feishuScheduled` | 旧版本不认识这些字段；页面导入配对时会自动写入 `feishuScheduled`，自己没写过也要检查 | [docs/frontend.md](docs/frontend.md)《日志页与定时摘要状态》 |
| v0.8.0 | 先在原油页确认没有未结束的原油任务，再从 `config.json` 删掉 `oil`、从 `secrets.json` 删掉 `binance`/`bybit` | 旧版本不认识这些字段 | [docs/oil.md](docs/oil.md) 第 4 节 |
| v0.7.0 | 把页面「设置」里改过的划转参数抄回 `config.json` 的 `transfer`（v0.244.0 起页面已没有划转设置，先回到 v0.243.1 抄出；配对停用时可不处理） | 旧版本每次启动都用配置文件里的值覆盖。安装脚本自动回退到 v0.7.0 之前的版本同样会覆盖，配对保持启用；建议页面改完后同步写回 `config.json` | [docs/frontend.md](docs/frontend.md) F3 |
| v0.4.0 | 从 `config.json` 删掉 `host` | 旧版本不认识这个字段 | |

回退到早于 v0.3.0 的版本、或回退到 v0.1.0 的注意事项见 [docs/plan.md](docs/plan.md) 第 7 节。升级后启动失败时，安装脚本会先用上一版本校验当前配置，不通过就不自动回退并说明原因。

## 来源

执行器代码迁自 project-aggregation `platform/executor`（提交 `62b6067`），ASTER 签名与划转探测迁自其 `server/contract-probes`，资产账本的计算口径与页面样式复制自其 `modules/asset`（提交 `0014655`），副服务器巡检程序与安装脚本复制自其 `tools/main-watch` 与 `deploy/install-main-watch.sh`（提交 `7745181`）。工作台只作历史参考，本仓库不回写工作台数据。
