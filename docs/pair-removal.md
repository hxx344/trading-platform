# ASTER 配对下线方案（R3）

用户决定（2026-12-09）：“不再需要配对功能了 额度可以释放”“整个下线”。本文是 R3 第一阶段（调研与定案）的交付物，写清行为、影响面、失败与回滚、待改文件清单和分步计划。**本文确认前不改代码。**

- 状态：**已定案**（2026-12-09 用户确认第 7 节全部按推荐项执行：拆单一起下线、历史数据保留、`pairs` 与配对账户凭据保留并忽略、余额由用户在 Aster 自行归集、默认首页改为运行状态、删除划转探测与负载测量脚本）。编码会话 A（后端、部署、测试，以及为让类型检查、构建和 CI 通过而做的最小页面删除）在分支 `claude/pair-removal-code-8e08ae` 上完成，基于 `v0.243.1`（下线版本按 `v0.244.0` 登记，见 `src/service/rollback-rules.ts` 的 `PAIRS_RETIRED_IN`，发布时核对）；页面收尾、文档和浏览器验收由编码会话 B 在分支 `claude/pair-removal-ui-c248a9`（从会话 A 头部 `4f2638a9` 切出）完成，做法见第 8 节。独立审查与发布见第 9 节，`v0.244.0` 发布，回滚版本 `v0.243.1`。
- 等级：R3（ASTER 划转与 ADL 执行循环、`config.json` / `secrets.json` 的解析兼容、主库与拆单库、`install.sh` 与从工作台导入、只读令牌白名单与 MCP、部署激活与回退验收）。
- 编码起点：Aster 接针工作线程改造已在 `v0.241.0` 发布，编码分支从它开始。（定案时的考虑：两边都要动 `src/service/main.ts`、`src/service/config.ts`（接针的配对互斥校验）、`src/live/aster-client.ts`（额度与车道）、`src/aster/trading.ts`，同时改必冲突。）
- 回滚基线：下线前最后一个发布版本 `v0.243.1`（若下线发布前 main 上又有新版本，以发布时的上一版为准，并同步 README《回退到旧版本》表）。
- 先例：Ondo 挂单奖励模块的移除（v0.212.0，[审查记录](reviews/2026-12-08-remove-ondo.md)）。配置兼容按它的做法：旧键接受并忽略、不主动删除。CrossEx 移除时用的是“拒绝旧键”，那种做法会让现有服务器升级失败，这次不用。

## 1 线上现状（只读 MCP，2026-12-09 19:44 北京时间）

| 项 | 现状 |
| --- | --- |
| 已登记配对 | 1 个：`xau`，主账户 `acct-67bc8d0f`，多侧 `acct-c6e7d32b`，空侧 `acct-fa667f83`（别名） |
| 启用 | 停用（`enabled: false`）；划转无在途（`current: null`），最近 5 笔全部 `confirmed`，最后一笔是 2026-12-01 23:21 |
| 两侧持仓 | 持仓读取循环 6 秒前读到的结果：两侧都没有持仓 |
| ADL | 没有事件（`adlIncidents` 为空），`/api/state` 的 `adl.pairs` 也为空 |
| 双边拆单 | 没有活动任务，也没有活动挂单。历史任务 12 个，最后一个结束于 2026-12-02 00:35 |
| 余额 | 停用后不再读取，最后一次是 2026-12-02 00:37：多侧可用 820.79 / 权益 8835.45 USD1，空侧可用 1227.84 / 权益 9264.73 USD1。**这是一周前的数，不能当作现值** |
| 请求额度 | `limitPerMinute` 1200，`adlReserve` 200，最近一分钟用了 259 |
| 执行循环 | 「划转循环」「ADL 循环」「持仓读取」都在跑，参与 `/api/ready` 就绪判定 |

只读 MCP 看不到的：两个子账户上是否还有非拆单的挂单（拆单视图只跟踪自己的 `unw-*` 单），以及当前余额。

## 2 行为（用户可见的变化）

下线后：

1. **不再有配对**：保证金平衡划转、ADL 应急减仓、配对持仓展示、配对余额走势（`samples.sqlite`）、配对子账户的 ASTER 用户推送全部停止，也不再创建。「配对组」页面、导航入口和 `#/pair/<id>` 路由都去掉。
2. **双边拆单一起下线**（定案 A）：拆单的每个入口都要求 `pairId`，账户、持仓候选、成交推送、ADL 暂停条件都来自配对。配对没了它就没有操作对象。`/api/aster/unwind/*`、`aster-gtx` 回执域、`asterUnwind` 执行模块和拆单面板都去掉。
3. **执行进程少三条循环**：`passes` 收敛为 `['jobs']`，不再有「持仓读取」循环。`/api/ready` 不再因为这三条循环卡住而判为未就绪。原油、海力士、金油、原生跨所、期权、接针不受影响。
4. **请求额度**：不再有 ADL 预留，也不再按配对数推算额度。`budget.limitPerMinute` 保留，是主进程 Aster 共享客户端的每分钟上限，默认 1200，全部按普通优先级使用。`budget.adlReserve` 仍然接受，但被忽略，`--check-config` 会提示它已经不起作用。主进程里还用这个共享客户端的只剩接针（复用原油 Binance 身份时引擎在主线程跑，以及工作线程崩溃后的撤单清理）；各方额度见第 5 节第 3 步的结论。
5. **从工作台导入**：设置页的「工作台配对 / 保证金平衡」勾选表、命令行 `--pairs` 都去掉；原油、期权、行情监控、资产账本等导入不变。首次安装写的空配置不再带 `"pairs": []`。
6. **飞书**：「ASTER 配对」告警组（`transfer-fault`、`transfer-audit`、`margin`、`adl-fault`、`adl-done`、`unwind-fault`、`unwind-progress` 七类）和定时摘要里的配对段去掉。摘要只保留原油、期权等段，没有内容时按现有规则处理。`notify.sqlite` 里这些类别的旧开关行保留不读：Ondo 移除时已核实 `openAlertSettings` 会忽略未知类别，编码时再加一条回归测试。
7. **只读接口**：`/api/state` 不再有 `transfers`、`adl`、`positions` 三个字段；只读令牌白名单去掉 `/api/transfer-pairs/*`、`/api/adl/pairs/*`、`/api/aster/unwind/state`；MCP 去掉 `aster_pair` 工具，`platform_status` 的描述相应收窄。
8. **日报**：采集器去掉 `aster`（“ASTER 配对与拆单”）一段。
9. **默认首页**：现在 `#/` 和未知地址都落到配对组，下线后要换一个默认页（定案 E：「运行状态」`#/status`，它总是存在）。
10. **资产账本不变**：它的 Aster 账户是在资产页单独连接的，不读配对配置。配对子账户如果没有在资产页单独连接，下线前后都不会计入净值（第 6 节）。

不变的：

- `config.json` 的 `pairs` 块、`secrets.json` 里配对的主、多、空三个账户凭据**原样保留、不读也不删**。`pairs` 从“没有其他模块时必填”改为“可选、接受后忽略”。保留下来的三个账户仍在“Aster 账户互斥”清单里（接针、原生跨所、MEV、Apyx 不能复用这三个地址），这是有意的：清单越保守越安全。要复用时再单独清理（定案 C：本次不做）。
- 主库 `executor-live.sqlite` 的结构不变：迁移 3、4（`transfer_pairs`、`transfers`、`adl_*` 共 6 张表）**必须保留在 `MIGRATIONS` 里**。迁移按版本和哈希校验，删掉定义会让已升级的库以 `newer_schema` 拒绝启动；另加一个删表迁移又会让旧版本因为不认识新版本号而拒绝打开，回滚就做不了。表和行留着不读不写；`trade_request_receipts.pair_identity` 表同样保留、不再写入。
- `aster-unwind.sqlite`、`samples.sqlite` 文件留在数据目录，新版本不打开。回退预览规则仍按 `aster-unwind.sqlite` 是否存在判断。
- 原生跨所、接针、MEV、Apyx 的业务逻辑不变，只改提到“配对”的文案与注释。

## 3 影响面

调研结论（三路只读调研汇总）：

- **只服务配对、可整文件删除**：`src/transfer.ts`、`src/adl.ts`、`src/sim-aster.ts`、`src/sim-aster-trading.ts`、`src/aster/transfer.ts`、`src/aster/execution-runtime.ts`、`src/service/takeover.ts`、`src/service/aster-page.ts`、`src/service/balance-samples.ts`、`probes/aster-transfer.ts`（及 `probes/lib/` 中只被它用的部分），页面 `PairsWorkspace`、`PairAdlPanel`、`PairSettings`、`PairPositions`、`PairHistory`（先把 `More` 组件移出去，日志页与依赖历史在用）、`BalanceChart`、`transfer-form.ts`。拆单一起下线时再加 `src/aster/unwind.ts`、`unwind-contracts.ts`、`unwind-store.ts`、`depth-stream.ts`、`src/positions.ts`、`scripts/dev-aster-unwind.ts`、`PairUnwindPanel`、`unwind-form.ts`。
- **共用文件，只删配对部分**：
  - `src/aster/trading.ts`：接针在用。删掉 ADL 方法（`account`、`rule`、`place`、`query`、`cancel`、`write`、`adlHistory`、`subscribe`、推送里的 ADL 证据）以及 `implements AdlConnector/AsterPositionsConnector`。
  - `src/live/aster-client.ts`：原生跨所和接针在用。删掉 `'adl'` 优先级和车道、`adlReserve`、`IP_CEILING_ADL`。
  - `src/adl-contracts.ts`：拆单下线后若仍有 `hedgeGap` 等引用（`feishu.ts`），只保留这部分，否则整文件删除。
  - `src/contracts.ts`、`src/connector.ts`：删掉划转段，保留 `ASTER_ADDRESS`、`PAIR_ID`（如还有引用）和 `parsePage`。
  - `src/executor.ts`、`src/legs/executor.ts`：去掉 `createAsterExecution` 账本扩展，或者传空扩展。
  - `src/legs/command-receipts.ts`：停止写 `pair_identity`，表保留。
  - `src/runtime.ts`：`passes` 默认值、「持仓读取」循环。
  - `src/simulation.ts`、`src/main.ts`（原型入口）。
- **服务装配**：
  - `src/service/main.ts`：`wireService` 里配对的连接器、接管检查、登记与停用、账户锁、用户推送、余额采样、告警与摘要、拆单、日报、`/api/status` 的 `budget` 与 `idleWeight`、启动文案“N 个配对”。
  - `src/service/config.ts`：`pairs` 解析、额度推算（`pairWeightPerMinute`、`idleWeight`、`checkIntervalBudget`、`enableBudget`）、接针与配对互斥的两条校验、必需账户。
  - `src/service/executor-capabilities.ts`、`src/service/executor-modules.ts`（`asterLedger`、`asterUnwind`）、`src/service/independent-trade-requests.ts`、`src/trade-request.ts`（`aster`、`aster-gtx` 域）、`src/http.ts`。
- **告警、摘要、日报、监控**：`src/service/feishu.ts`、`feishu-alerts.ts`、`feishu-card.ts`、`summary.ts`、`daily-report-wiring.ts`、`src/daily-report/collector.ts`、`health-watch.ts`（用户推送断开告警）、`watch.ts`（文案）。`src/service/stream.ts` 接针在用，保留。
- **导入与回退预览**：`src/service/import-workbench.ts`、`import-helper.ts`、`import-handoff.ts`；`src/service/rollback-rules.ts` 的 `aster-auto-transfer`、`transfer-settings` 两条规则（它们引用 `docs/executor.md`、`docs/frontend.md` 的原句，`test/rollback-preview.test.ts` 双向校验，文档和规则要一起改）。
- **只读令牌与 MCP**：`src/read-token.ts`、`src/read-view.ts`、`src/read-redact.ts`（确认 `mainaccountid` 是否还有来源）、`tools/mcp/readonly.ts`。
- **页面**：`web/src/App.tsx`、`route-parse.ts`、`route.ts`、`workspace-nav.ts`、`types.ts`、`labels.ts`、`api.ts`、`trade-request-client.ts`、`domain-trade-requests.ts`、`SettingsPage.tsx`（「请求权重」面板）、`ImportPanel.tsx`、`import-form.ts`、`module-switch-form.ts`、`read-token-form.ts`、`StatusPage.tsx`、`LogsPage.tsx`、`DependencyHistory.tsx`、`aster.css`（`pair-settings-form` 被只读令牌设置与设置页复用，要保留或改名）、`src/page.ts`（兜底页）。
- **部署**：`deploy/install.sh`（`--pairs`、空配置）、`config.example.json`、`secrets.example.json`、`trading-platform.service` 与 `trading-platform-import.service` 的描述。
- **CI 与安装测试**：
  - `deploy/test-install.sh` 第 2 部分改为从工作台导入原油执行账户（`--oil`，导入到保留着已下线配对 `pair-1` 的配置旁边），保留“导入后配置检查失败时恢复”“导入后收到停止信号时恢复”“一项恢复失败时保留私有原件”的覆盖，另加“不再接受 `--pairs`”“`--import-workbench` 须指定要导入的模块”。
  - 第 1 部分的升级前置写一份下线前服务器的配置（`pair-1` 与它的三个账户、`budget.adlReserve: 200`），检查新程序接受并提示不再生效；第 5 部分检查升级后 `pairs` 原样保留。
  - 第 4 部分的无效配置从 `c.pairs="invalid"` 改为 `c.budget={ limitPerMinute: 1 }`；第 7 部分不再依赖第 2 部分的 `wb-gold`，工作台文件由第 2、7 部分各自生成。
  - `deploy/test-platform-systemd.sh:309` 的 `"pairs":[]` 保留：新版本接受并忽略，旧版本（`v0.63.0` 等回退验收目标）需要它。
  - `scripts/ci-systemd.mjs` 场景表不用改；`.github/workflows/ci.yml` 的 8 组分部不变。
  - `scripts/test-durations.json` 删掉被删测试的条目。
- **测试**：
  - 删除：`test/transfer.test.ts`、`adl.test.ts`、`positions.test.ts`、`loops.test.ts`、`aster-unwind*.test.ts`、`web/test/unwind-form.test.mjs`。
  - 大改：`summary`、`samples`、`import-workbench`、`service`、`http`、`trade-request-main`、`mcp-readonly`、`read-token`、`read-view`、`feishu-alerts`、`daily-report-collector`。
  - 夹具与局部修改约 30 个文件，以及浏览器测试 `web/browser/loading*.mjs`、`capacity.mjs`（首页按配对页计时）。
- **脚本**：`scripts/measure.ts`（整套划转与 ADL 负载测量，删掉这部分或整个脚本，同步 `package.json` 的 `measure`）、`scripts/demo-http.ts`，以及约 15 个 `dev-*.ts` 里传给 `createExecutor` 的 `transfers/adl/positions` 参数。
- **文档**：
  - `docs/executor.md` 的划转、ADL、持仓、人工处置、迁移 3/4 回滚各节移到 `docs/archive/aster-pairs.md` 留档；迁移 3/4 的说明在原文保留一段，说明表为何留着。
  - `docs/aster-unwind.md` 整篇归档。
  - 要改的：`docs/plan.md`（模块表、第 1/4/5/6 节）、`frontend.md`、`mcp.md`、`feishu-alerts.md`、`live-results.md`（标为已下线，记录保留）、`trade-requests.md`、`module-switch.md`、`module-import.md`、`observability.md`、`watch.md`、`update.md`、`architecture-refactor.md`、`native-spread.md`、`aster-wick.md`、`fundingbook.md`、`oil.md`、`asset.md`，以及 `README.md`、`AGENTS.md`（文档索引、安装测试第 2 部分说明、L 条目对照表）、`LESSONS.md`（“本仓库的应用”指向已删文件的几条改为指向归档）和 `package.json` 的描述。
  - `docs/reviews/*` 历史记录不动。
- **不受影响（已核实）**：资产账本、资金费组合、DEX 价差、链上折价、MEV 和 Apyx 的业务逻辑（只把 `secrets.accounts` 当互斥清单），以及原生跨所（独立 Aster 客户端，额度 600，`adlReserve` 本来为 0）、`src/aster/client.ts`、`eip712.ts`、`socket.ts`。
- **CI 与 systemd 验收范围**：主线推送会触发全部 9 组真实 systemd 验收（改到了 `platform-plan` 路径表里的文件）。

## 4 失败与回滚

| 失败情形 | 后果 | 处置 |
| --- | --- | --- |
| 升级后 `config.json` 仍有 `pairs`、`budget.adlReserve` | 不应失败：接受并忽略，`--check-config` 提示“配对已下线，`pairs` 不再生效（保留供回退）” | 测试覆盖：带完整旧 `pairs` + `adlReserve` 的配置、只有 `pairs` 没有其他模块的配置、空配置 |
| 升级后 `secrets.json` 仍有配对账户 | 不应失败：`accounts` 照常解析（格式错仍报错），不再要求必须包含配对账户 | 测试覆盖 |
| 旧库里配对行与历史 | 新版本不读，表不动 | `executor-live.sqlite` 仍是迁移 4，回退版本可以直接打开 |
| 浏览器会话里存着 `aster` / `aster-gtx` 域的待核对回执 | 页面不认识的域要丢弃，不能报错卡住 | 编码时核对 `domain-trade-requests` 对未知域的处理并加测试 |
| 拆单库里还有未结任务 | 新版本不打开 `aster-unwind.sqlite`，残留挂单没有人撤 | 上线前清单第 2 项：确认没有活动任务、交易所没有 `unw-*` 挂单（现状已满足） |
| 下线时配对两侧有持仓或挂单 | 不再有 ADL 保护和自动划转，单边被 ADL 时两侧敞口失衡没人处理 | 上线前清单第 1、3 项。现状两侧无持仓 |
| 安装或 CI 回归 | 安装脚本按现有逻辑自动回退到上一部署 | 9 组 systemd 验收 + 8 组安装测试 |

**回滚**：`sudo bash install.sh --version <回滚基线>`。

- 前提是升级后没有手工删掉 `config.json` 的 `pairs` 或 `secrets.json` 里配对的三个账户。本方案不自动删它们，所以默认满足。回退后旧版本照旧登记配对 `xau`，状态为停用，划转、ADL、拆单的库和记录都在。
- 如果以后另行清理了 `pairs`（定案 C 本次不做），回退不受影响：有其他模块时旧版本允许省略 `pairs`，并会把库里的 `xau` 记为“配置里删掉的配对”自动停用。如果只删了 `secrets.json` 的配对账户、`pairs` 还在，旧版本启动会报“缺少账户”。为此在 `rollback-rules.ts` 加一条：目标版本早于下线版本、`config.json` 有 `pairs`、而密钥文件缺少对应账户时，判为阻断，并给出补回或删 `pairs` 的步骤。
- 首次安装的新服务器写的是不含 `pairs` 的空配置。回退到下线前的版本、又没有任何模块时，旧版本会要求 `pairs`。回退预览加一条规则，提示先补 `"pairs": []`。
- 回滚不涉及库迁移，也不需要改配置格式。

## 5 分步计划

**第 0 步：上线前的实盘清单**（用户在交易所或页面核对，本服务只读）

1. 配对 `xau` 保持停用（已满足）；页面上没有未结清的划转（`current` 为空、最近记录都已结清，已满足）。
2. 拆单没有活动任务（已满足）；在 Aster 网页确认多侧、空侧两个子账户没有任何挂单（含 `unw-*`、`adl_*` 和手工单）。**2026-12-09 用户已在 Aster 确认两个子账户没有挂单。**
3. 两侧没有持仓（6 秒前已读到为空）。发布当天再看一眼配对页的持仓。
4. 余额去向（定案 D）：两个子账户里的 USD1 留在原处，本服务从未把钱划出配对两侧以外。要归集到主账户或另作他用，由用户在 Aster 手动操作。
5. 资产账本：在「资产」页确认两个子账户（和主账户）是否已作为 Aster 账号单独连接。没连的话，它们的余额本来就不在净值里；需要计入就先补连。

**第 1 步：编码会话 A（后端、部署、测试）**，接针工作线程发布后从最新 `origin/main` 开新分支：

- 核心：删除第 3 节的整文件；改共用文件；`runtime` 只留 `jobs`；迁移 3/4 原样保留。
- 服务：`main.ts` 装配、`config.ts` 兼容解析（`pairs`、`adlReserve` 接受后忽略，“至少一个模块”的要求去掉，允许空配置）、额度推算简化、互斥校验与文案、告警、摘要、日报、导入、回退规则。
- 只读令牌与 MCP。
- 部署：`install.sh`、配置样例、单元描述、`test-install.sh` 第 2、4、5、7 部分。
- 测试与脚本：删除、改写、新增兼容测试，同步 `test-durations.json`。
- 本机只跑 `pnpm check` 和构建；测试推分支后用 `gh workflow run ci.yml --ref <分支>` 在 CI 上跑。

**第 2 步：编码会话 B（页面、文档）**，同一分支接着做：

- 页面：删除配对与拆单组件；改导航、默认首页、设置页、运行状态页和导入面板；处理浏览器测试。
- 按 [frontend.md](frontend.md)《页面开发规则》第 7 条做浏览器验收：1280 宽和 390 宽，检查侧栏、`#/`、`#/pair/xau` 回落、设置页、运行状态页、飞书告警页。
- 文档：归档、改写、索引。全部完成后打一个功能基线 commit（`R1_SHA`）。

**第 3 步：额度归属**（并入第 1 步，取决于接针发布后的实际装配）。如果接针工作线程已经用自己的客户端，主进程的共享 `AsterClient` 就没有使用者了，`budget` 改为接针额度配置或标为遗留键。如果接针仍用主进程客户端，就保持“`limitPerMinute` 全部普通优先级”。两种情况都要核对：同一出口 IP 上，接针、原生跨所（600）、资产账本读取加起来，不超过 Aster 单 IP 上限。

结论（编码会话 A，按 `v0.241.0` 的实际装配）：

- 主进程共享 `AsterClient` 仍有使用者，不是遗留键：接针复用原油 Binance 身份（`binanceSource: 'oil'`）时引擎在主线程运行，用的就是这个客户端；专用 Binance 身份时引擎在工作线程，主线程只在工作线程崩溃后用它撤单清理。所以 `budget.limitPerMinute` 保留原含义，是这个客户端的每分钟上限，默认 1200，全部普通优先级（车道只剩 `urgent` 与 `normal`）；不再按配对数推算，`adlReserve` 接受后忽略，`--check-config` 提示。
- 各客户端的额度：接针工作线程自带 `RequestBudget`（`WICK_WORKER_BUDGET` 1800/分钟）；主进程共享客户端 1200；原生跨所自带 600；资产账本的 Aster 读取走自己的请求，不进任何预算，只在同步时读 `accountWithJoinMargin`、`positionRisk` 等少量权重。
- 同一出口 IP：两种接针模式同一时刻只有一种在跑，常态是 1800 + 600（专用）或 1200 + 600（复用原油），再加资产账本的零星读取。配置值相加可以超过 Aster 单 IP 的 2400，但每个客户端都按交易所回报的本 IP 本分钟用量（`X-MBX-USED-WEIGHT-1M`，含工作台与其他客户端）在 `IP_CEILING` 2100 处拒绝新请求，留出约 300 给不进预算的读取；429/418 的冷却在主线程与接针工作线程之间互相同步。所以合计不会越过单 IP 上限，不需要再调整各自的额度。
- 原有配置里的 `limitPerMinute`（线上 1200）继续有效，不需要用户改配置。

**第 4 步：审查与发布**，新开会话：

- `r3-reviewer` 首轮独立审查，后端与页面分两路，重点看配置兼容、回退、只读白名单、安装测试和 systemd 回退验收；修复后用轻量档做增量复审。
- 审查记录写到 `docs/reviews/<日期>-remove-aster-pairs.md`，并在本文回填实际做法与回滚版本。
- 用 `/release` 原子推送 main 和标签。

**第 5 步：发布后核对**（只读 MCP）：`platform_status` 没有 `transfers`、`adl`、`positions`，循环只剩两腿任务；`aster_pair` 工具已不存在；`/api/ready` 就绪；接针、原生跨所、原油照常；`budget` 显示新口径。

## 6 本次不做、单独登记的事项

- 删除数据：不删 `executor-live.sqlite` 里的配对表与行，也不删 `aster-unwind.sqlite`、`samples.sqlite`（定案 B）。
- 不清理 `config.json` 的 `pairs` 与 `secrets.json` 里配对的三个账户（定案 C：本次不做）。要让接针或原生跨所复用这三个地址时，另做一个“清除已下线配对配置”的设置页操作或命令行（R3，root 助手写配置）。
- 不改资产账本。
- `docs/reviews/*` 历史审查记录、`LESSONS.md` 的经验正文保留不删，只改指向。

## 7 已定事项（2026-12-09 用户确认：按推荐定案）

下表“推荐”一列即为定案结果，“备选”一列不做。

| 编号 | 问题 | 推荐 | 备选 |
| --- | --- | --- | --- |
| A | 双边拆单是否一起下线 | **一起下线**：它只服务配对两侧反向持仓的平仓，所有入口都要 `pairId` | 改造成“任选两个 Aster 账户”：要重写账户登记、持仓候选、推送、账户锁、库表语义和页面入口，相当于新模块 |
| B | 配对与拆单的历史数据 | **保留不删**：表和文件原样留着，新版本不读，回退可直接用 | 下线一段时间后另做清理（删表要新迁移，会切断回退） |
| C | `config.json` 的 `pairs` 与 `secrets.json` 的配对账户 | **保留、忽略**：零改动升级，回退无条件可用，三个地址继续留在互斥清单 | 升级时自动删除：回退前要先补回，且三个地址立刻可被接针等复用 |
| D | 两个子账户里的余额 | 留在原处，由用户在 Aster 自行归集 | 无（本服务不新增划出资金的功能） |
| E | 默认首页 | **运行状态**（`#/status`，总是存在） | 资产（模块关闭时不存在）、第一个启用的交易页 |
| F | `probes/aster-transfer.ts`、`scripts/measure.ts` | **删除**（只测划转与 ADL） | 保留探测脚本留作参考 |

## 8 编码会话 B 的实际做法（页面、文档、浏览器验收）

- **页面**：会话 A 已删掉配对与拆单组件、导入面板配对项并把默认页改为 `#/status`。会话 B 核对导航、默认页、设置页、运行状态页、导入面板与飞书告警页，没有再找到残留的配对内容；补的改动是删掉只被已删持仓面板用的 `.aster-desk .stale-tag` 规则，以及设置页在 `/api/status` 没有 `budget` 时不再一直显示“读取中…”（整块不显示，同运行状态页）。页面现状见 [frontend.md](frontend.md)《ASTER 配对下线（v0.244.0）》。
- **本地预览**：`scripts/dev-settings.ts` 去掉示例配置里的 `"pairs": []`，接上真实的飞书告警开关库与一份共享客户端额度，`.claude/launch.json` 加 `settings-preview`。
- **浏览器验收**：1280 与 390 宽度检查侧栏、`#/`、`#/pair/xau` 回落、运行状态、设置、飞书告警，无 CSP 报错、无横向溢出（截图存于会话共享笔记目录 `pair-removal-ui-screens/`）。
- **文档**：`docs/aster-unwind.md` 整篇移到 [archive/aster-unwind.md](archive/aster-unwind.md)（加归档说明，相对链接改为 `../`），回退规则 `aster-unwind-hidden`、`aster-unwind-evidence` 的依据路径跟着改；`executor.md` 的配对各节移到 [archive/aster-pairs.md](archive/aster-pairs.md)；`frontend.md`、`feishu-alerts.md`、`plan.md`、`mcp.md`、`live-results.md` 等改成下线后的现状，历史小节保留并标注；README 改写模块介绍、部署导入、页面列表与 `/api/ready` 循环说明；`AGENTS.md`「开发前必读」合并为一行指向本文与两份归档，LESSONS 对照表去掉“划转、ADL”；LESSONS 里“本仓库的应用”指向已删文件的 L049、L054、L084、L092 与 L203 的拆单回放改为注明删除版本并指向归档。
- **README 回退表**：加 `v0.244.0` 一行（保留的 `pairs` 与配对账户不要删；删过账户的先补回或删 `pairs`；首次安装的空配置先加 `"pairs": []`）。`retired-pairs-accounts`、`retired-pairs-empty-config` 两条规则加上 `readme(PAIRS_RETIRED_IN)` 依据，测试要求 README 行与规则一一对应。**下线版本号若在发布时改变，`PAIRS_RETIRED_IN`、`ROLLBACK_KNOWN_RELEASES(_THROUGH)`、`test/rollback-preview.test.ts` 与 README 这一行的版本号要一起改。**
- **第 106–107 行未改**，所以两条回退规则引用的原句不变。


## 9 审查与发布（第 4 步的实际做法）

- **首轮独立审查**：`r3-reviewer` 高深度档按后端/部署与页面/文档两路，范围 `origin/main...5d9e99a5`（`R1_SHA`）。两路都是 P0 0、P1 0，共 13 条 P2，处理见审查记录 [reviews/2026-12-09-remove-aster-pairs.md](reviews/2026-12-09-remove-aster-pairs.md)。
- **据审查修改**：
  - 页面会话存储只丢弃 `aster`、`aster-gtx` 两个已下线域的待核对原号；其他不认识的域（例如更新版本加的域、回退后刷新）仍按“无法读取”挡住新请求，不静默丢掉。
  - 回退规则 `aster-unwind-evidence`、`aster-unwind-hidden` 的步骤与提示改为：当前版本已没有「双边拆单」页，下线前已确认无活动任务与 `unw-*` 挂单，仍需核对时先回到 `v0.243.1` 在该页查看。依据原句不变。
  - 恢复回退规则 `transfer-settings`（回退到 `v0.7.0` 之前时旧版会用 `config.json` 的 `transfer` 覆盖页面改过的划转参数）与 README 回退表的 `v0.7.0` 行：`pairs` 仍保留在配置里，这条提醒仍然成立；步骤注明要先回到 `v0.243.1` 才能看到页面上的值。`aster-auto-transfer`（`v0.134.1`，等在途开关操作结束、签名队列排空）不恢复：`v0.244.0` 起没有划转与签名队列，回退前不可能有在途操作。
  - 测试结果管道守卫 `scripts/test-stdout-guard.mjs` 从当前 Node 的 v8 序列化器取帧头，不再写死 `0xff 0x0f`。
  - 补测试：没有两腿任务循环时，历史清理取不到租约的那一轮不清理、服务按失去租约停止。
- **登记不做**（P2，理由见审查记录）：启动时只读检查旧库里是否还有启用的配对、未结划转或未结 ADL 事件并告警；回退预览检查 `budget.adlReserve` 是否落在旧版允许的范围；从工作台导入飞书事件与定时摘要机器人（原来只能随配对导入）。
- **回滚版本**：`v0.243.1`（`sudo bash install.sh --version v0.243.1`），前提与步骤见第 4 节。
