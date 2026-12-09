# ASTER 配对整体下线 R3 独立审查记录

2026-12-09，**R3 高风险**（ASTER 划转与 ADL 执行循环移除、`config.json` / `secrets.json` 解析兼容、主库与拆单库保留、`install.sh` 与从工作台导入、只读令牌白名单与 MCP、回退预览规则、部署激活与回退验收）。方案与 R3 四项见 [pair-removal.md](../pair-removal.md)。

- **提交范围**：`origin/main`（`v0.243.1`，`3d7ec28e`）`..dd5aef59`
  - 方案：`8da987f4`、`517caa33`、`50291d95`
  - 会话 A（后端、部署、测试）：`568c5191`、`f8e72299`、`241c7f14`、`b09ed82d`、`36007001`、`4f2638a9`
  - 会话 B（页面、文档、浏览器验收）：`6d4e1f40`、`5d9e99a5`（功能基线 `R1_SHA`）
  - 首轮审查修复：`dd5aef59`（`FIX1_SHA`）
- **规模**：相对 main 改 231 个文件，删约 2.4 万行（整文件删除见方案第 3 节）。
- **回滚版本**：`v0.243.1`。升级不改配置、不删数据，`pairs` 与配对账户保留，主库仍是迁移 4，回退可直接打开；首次安装的空配置回退前补 `"pairs": []`（回退预览规则 `retired-pairs-accounts`、`retired-pairs-empty-config` 会提示）。

## 首轮独立审查（`r3-reviewer` 高深度档，`origin/main...5d9e99a5`，两路）

两路都是 **P0 0 / P1 0**。

**后端、部署、测试路**已核实：`pairs` 与 `budget.adlReserve` 接受后忽略并在 `--check-config` 提示，只有 `pairs` 的配置与空配置可启动；`secrets.json` 照常解析，必需账户只剩接针；保留的配对账户仍在 Aster 账户互斥清单；主库 `MIGRATIONS` 未改，`trade_request_receipts` 保留，新代码不打开 `aster-unwind.sqlite`、`samples.sqlite`；两条 `retired-pairs-*` 规则与 `PAIRS_RETIRED_IN`、已知版本列表一致；只读令牌白名单只删配对路径，MCP 去掉 `aster_pair`；`install.sh` 与安装测试第 2/4/5/7 部分保留三项失败恢复覆盖且各部分自备前置；`test-platform-systemd.sh` 回退夹具保留 `"pairs":[]`；`passes` 只剩 `jobs`，无两腿循环时历史清理每轮先取租约；接针、原生跨所额度车道（`urgent`/`normal`、`IP_CEILING` 2100、429/418 冷却同步）不受影响；`notify.sqlite` 旧类别开关行被忽略且有测试；`test-durations.json` 与测试文件一致。

**页面、文档路**已核实：`#/`、空地址、`#/pair*` 与未知地址都落到运行状态；`ServiceStatus.budget` 与 `RequestBudget.state()` 一致；`More` 移到 `HistoryMore.tsx`，`pair-settings-form` 改名 `settings-form` 后各复用处已跟改；删除的选择器只被已删组件使用；README `v0.244.0` 行与两条 `retired-pairs-*` 规则一一对应，`pair-removal.md` 第 106–107 行原句在；归档文件含拆单规则引用原句；`mcp.md`、README 就绪循环说明与代码一致；其他模块页面代码未改。

### 意见与处理

| # | 级别 | 位置 | 问题 | 处理 |
| --- | --- | --- | --- | --- |
| 1 | P2 | `web/src/trade-request-client.ts` | 会话存储丢弃任何未知域的原号，文档只说丢 `aster`、`aster-gtx`；回退到更旧版本刷新时会静默丢掉新域的未知结果原号（L039） | 已修（`dd5aef59`）：显式集合 `RETIRED_DOMAINS`，其他未知域仍按无法读取；补负例 |
| 2 | P2 | `src/service/rollback-rules.ts` `aster-unwind-evidence`、`aster-unwind-hidden` | 步骤指向当前版本已没有的「双边拆单」页 | 已修：说明下线前已确认无任务与 `unw-*` 挂单，仍需核对时先回到 `v0.243.1` |
| 3 | P2 | 规则 `transfer-settings`、`aster-auto-transfer` 与 README `v0.7.0` 行被删（两路都提出） | `pairs` 仍在配置里，回退到 `v0.7.0` 之前旧版仍会用 `transfer` 覆盖页面参数 | 已修：恢复 `transfer-settings` 与 README 行，步骤注明先回到 `v0.243.1` 抄值；`aster-auto-transfer` 不恢复（新版本不可能有在途开关操作），理由写入方案第 9 节 |
| 4 | P2 | 同上（后端路附带） | 新版本不校验 `budget.adlReserve` 取值，旧版不接受的值回退时配置检查失败 | 登记不做：回退时安装器配置检查失败会保持当前版本，不造成破坏；线上值 200 在旧版范围内 |
| 5 | P2 | `scripts/test-stdout-guard.mjs` | 写死 v8 帧头 `0xff 0x0f`，Node 序列化版本变化时会把结果帧改写到 stderr | 已修：从 `node:v8` `Serializer` 取头 |
| 6 | P2 | `src/executor.ts`、`src/service/main.ts` | 启动时不再检查旧库里是否还有启用配对、未结划转或未结 ADL 事件，保护只靠第 0 步人工清单（L092） | 登记不做：只有一台服务器，第 0 步已核实（`xau` 停用、划转无在途、无 ADL 事件、两侧无持仓无挂单，用户在 Aster 确认）；加只读检查是新逻辑，等需要时单独做 |
| 7 | P2 | `src/service/import-workbench.ts` | 飞书事件与定时摘要机器人原来只能随配对从工作台导入，现在没有导入路径 | 登记不做：线上已配置的服务器不受影响；新服务器暂时手写 `secrets.json`，需要时把机器人导入挂到原油或期权导入上单独做 |
| 8 | P2 | `test/runtime.test.ts` | 历史清理取租约失败分支无测试 | 已修：新用例；把清理改成先清理后取租约时用例失败（本机验证） |
| 9 | P2 | 提交 `568c5191`、`f8e72299`、`36007001` | 缺「更新说明」「风险等级」「已运行」 | 已补：`dd5aef59` 的「更新说明」覆盖整次下线；各提交的检查以本记录的 CI 运行为准 |
| 10 | P2 | `docs/frontend.md`《ASTER 配对下线》 | 首屏请求列表与 `loading.test.mjs` 不一致 | 已修 |
| 11 | P2 | `docs/architecture-refactor.md` 第 128、216、241 行 | 指向已删文件的链接 | 已修：标注 v0.244.0 删除 |
| 12 | P2 | `.claude/agents/r3-reviewer.md` | 对照表仍含“划转、ADL”，缺 L212 | 已修：与 AGENTS.md 同步 |
| 13 | P3 | `src/aster/trading.ts` 注释重复；`config.ts` 正则等价改写；`install.sh` bare 判定未算 `ondo` | 注释已修；其余不改（等价或只影响提示文案） |

## 二轮增量复审（轻量档，`5d9e99a5..dd5aef59`）

新开 `r3-reviewer`（轻量档），只给增量 diff、闭环清单与共享契约变更点（`storedTradeRequests` 丢弃条件及其调用方、`ROLLBACK_RULES` 列表）。逐条核实第 1、2、3、5、8 条已闭环：未知且非已下线的域落到 `knownDomain` 校验并抛错，`createTradeRequestTracker`、`TradeRequestsPanel` 都经同一入口，`domain-trade-requests.ts` 没有另起域过滤；`transfer-settings` 放回 `v0.8.0` 与 `v0.4.0` 之间不破坏倒序，读不到配置时为未知；帧头取法正确；新租约用例走真实 `passLoop`，改成先清理后取租约时会失败。没有新逻辑分支，不需升级深审。**P0 0 / P1 0 / P2 0**。

另有 1 条 P3：恢复的 `transfer-settings` 没有专门新增用例，靠 `test/rollback-preview.test.ts` 既有的 README 行与规则双向校验、依据原句校验覆盖（本轮该文件未改）。接受，不另补。

## 已运行

- 功能基线 `5d9e99a5`：分支 CI [48327882402](https://github.com/hxx344/trading-platform/actions/runs/48327882402) 全绿（含会话 A 的提交）；`pnpm check`、`pnpm build:web`、`pnpm measure:web-capacity`（2 通过）；替身后端浏览器 1280 / 390（侧栏、`#/`、`#/pair/xau` 回落、运行状态、设置、飞书告警）。
- 修复 `dd5aef59`：本机 `pnpm check`、`pnpm build:web`；`node --test test/runtime.test.ts`（5 通过，含变异验证）、`test/rollback-preview.test.ts`（23 通过）、`web/test/trade-request-client.test.mjs`（3 通过）；分支 CI [48332192023](https://github.com/hxx344/trading-platform/actions/runs/48332192023)（`install_full=true`）全绿：`check`、`lint`、6 片 `test`、2 组 `web-browser`、`install (all)` 完整顺序、2 组 `watch`、2 个 Node 版本的 `signal-runtime`、9 组真实 systemd 验收（迁移、DEX 密钥、组件、执行、换端口、拓扑、降级、DEX 交接、部署记录修复）。

## 未运行

- 真实服务器升级与回退（由用户在「系统更新」或 `install.sh` 执行；发布后用只读 MCP 核对 `platform_status`、工具列表与接针、原生跨所、原油状态）。
- 本机 Windows 不跑 `pnpm test` 全量、安装测试与 systemd 验收，以 CI 为准。
