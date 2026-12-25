# 需求改进清理与高价值收敛批次审查（2026-12-25）

最终变基起点为已正式签名发布的 `v0.382.0`（`27207f2d`，初轮集成基线为 `v0.381.1` `a376a183`），本批计划发布为 **`v0.383.0`**。本批对历史开放的 43 条需求与改进单按实盘价值、风险收益与现状逐条核验：保留并落地 8 条高价值事项（`#268`、`#242`、`#258`、`#160`、`#154`、`#153`、`#195`、`#215`），清理删除 35 条已实现、已下线或低价值冗余单。既有未关闭的 bug/CI 事项（`#155`、`#287`、`#288`）保持不动。

## 范围与方法

本批按模块边界拆分 5 路独立工作树实现，各路提交固定基线后交由上下文隔离的只读审查者按 D1–D7 审查；R3 与发现问题的批次按固定增量提交逐条复核并验证失败路径。集成阶段在 `v0.381.1` 完成全量 Linux CI `install_full=true` 预验后，随主线前进变基至 `v0.382.0`（确认 `a376a183..27207f2d` 对 `deploy/*` 零变动），同步顺延一键引导器地址至 `v0.383.0` 并复跑全部受影响检验。全过程未连接真实账户、实盘接口、飞书通道或线上服务器。

| 编号与等级 | 变基后提交（原基线 / 修复） | 核对范围与模块文档 |
| --- | --- | --- |
| **#268** R3 | `03f22956`、`8a65d3cf`（原 `810213f8` / `affaf4ff`） | `src/security/{step-up,step-up-scope,write-route-policy}.ts`、`src/dex/host.ts`、`src/monitor/http.ts`、`test/security-audit.test.ts`、[docs/security-audit.md](../security-audit.md)。生产写路由 Step-Up 全覆盖 CI 门禁与遗漏高危入口补齐。 |
| **#242** R3 | `7d2f95f5`、`b5244d70`（原 `b36594e1` / `32918dcb`）；`0fc79f52`、`66b03815`（R1） | `deploy/{bootstrap,install-watch,test-manifest-parity,test-watch-systemd}.sh`、`src/service/update-helper.ts`、`test/{manifest-parity-corpus,update,ci-workflow-guard}.test.ts`、`.github/workflows/ci.yml`、引导摘要 4 处引用（`v0.383.0`）、[docs/update.md](../update.md)。五入口验签解析对齐与 42 条共享离线语料一致性守卫；`0fc79f52` 兼容 Windows `core.autocrlf=true` 下的索引 LF 校验；`66b03815` 顺延引导器 URL 至 `v0.383.0` 并对齐回滚基线 `v0.382.0`。 |
| **#258** R3 | `d59928a8`、`c959e771`（原 `ef04023a` / `773b7828`） | `deploy/{backup,restore,install,test-backup}.sh`、`deploy/trading-platform-backup.service`、`src/service/{backup-health,health-watch,main}.ts`、`test/{backup,health-watch}.test.ts`、[docs/backup.md](../backup.md)。root 专属只读交接目录 `@APP_DIR@/backup-status` 脱敏状态文件与执行面只读告警。 |
| **#160** R2 / **#154** R1 | `eec4eed3`、`547883bf`（原 `812587b1` / `3a585a41`） | `src/options/engine.ts`、`web/src/options/{options-types,options-form,options-ai-form,OptionsPlanDialog,OptionsAi,options.css,options-ai.css}`、`test/options-{taker-boundary,form,ai-form}.test.ts`、`web/browser/options-{taker,ai-multi-group}.test.mjs`、[docs/options.md](../options.md)。期权开仓对手价风险/保证金预估与 AI 历史提案纯前端只读展开。 |
| **#153** / **#195** / **#215** R1 | `9b8a0262`（原 `c71f5627`） | `src/apyx/{exec-types,exec-store}.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/asset/{asset-format,AssetComposition,AssetTrend}.tsx`、`test/{apyx-page,read-token,apyx-flash-loop-math-invariants,asset-format}.test.ts`、[docs/apyx.md](../apyx.md)。CoW 近期订单证据展开、循环贷确定性 BigInt 不变量与资产构成/区间边界纯函数回归。 |

模块索引 [docs/module-index.md](../module-index.md) 已包含上述全部模块文档，无新增模块或独立页面路由需额外登记。

## 独立审查发现与闭环

四路独立只读审查共检出 **1 P0 / 3 P1 / 12 P2**，均已在对应修复提交中闭环并通过增量复审，合并前 **P0 = 0、P1 = 0、遗留 P2 = 0**：

- **#268（R3，1 P0 / 1 P1 / 2 P2 → 全部清零）**：
  - **P0**：`POST /api/exdiv-arb/events` 与 `POST /api/exdiv-arb/events/:id/delete` 被错误豁免，无 Step-Up 可禁用运行中除息事件阻断自动平仓，或借级联删除绕过 `auto-rules/:id/delete` 二次校验。`8a65d3cf` 将两条路由纳入 `live_start`（`standard`）并补真实 HTTP 403/200 门禁断言。
  - **P1**：`POST /api/oil/rules/:id/update` 被归入观察豁免，无 Step-Up 可改写已停用/持仓中实盘油品规则阈值与手数。`8a65d3cf` 将其纳入 `live_start`（`standard`，保留 `/i` 大小写一致）。
  - **P2（2 项）**：将 `POST /api/feishu-alerts` 与 `POST /api/feishu-alerts/policy` 收紧为 `alert_fallback`（`standard`），核验前端 `FeishuAlertsPage` 全走 `api()` 且 `/ack` 保持豁免；将 `test/security-audit.test.ts` 的 `routePage()` 提取升级为全量 AST 路径/正则/方法核对，并为 12 个模块 fallback 补齐静态源码 404 契约守卫。
- **#242（R3，0 P0 / 0 P1 / 3 P2 → 全部清零）**：
  - **P2（3 项）**：`b5244d70` 为 `deploy/test-manifest-parity.sh` 补 `cd "$sb/site" || exit 1` 防止 `set -e` 抑制；在 `deploy/test-watch-systemd.sh` 的 root 环境下补 `TP_TEST_MODE=1` 拒启失败断言；在 `test/manifest-parity-corpus.ts` 与 `test/update.test.ts` 补头行内 NUL 与 LF 头行单行 CRLF 两条边界（语料扩至 42 条），并同步 `ci.yml` 精确限时文案与 `docs/update.md` 回滚基线。
  - **集成补充（R1）**：合入主线校验时发现 Windows 系统 `core.autocrlf=true` 检出会使 `test/ci-workflow-guard.test.ts` 对磁盘直读 CR 误报，`0fc79f52` 改为全平台核验 `git show :<rel>` 索引对象纯 LF、非 Windows 及非 `autocrlf=true` 场景继续直检工作区字节；`66b03815` 顺延 4 处一键安装命令至 `v0.383.0/bootstrap.sh`（不改 `deploy/bootstrap.sh`）。
- **#258（R3，0 P0 / 2 P1 / 5 P2 → 全部清零）**：
  - **P1（2 项）**：① `backup:status` 与 `schedule.json` 异常的静态 `eventId` 在 `notify.sqlite` 7 天去重窗内会吞掉二次异常并发出假恢复，`c959e771` 引入脱敏 `stat` 指纹哈希与有界恢复世代盐并补真实 `notify.sqlite` 失败路径回归；② 未启用自动备份主机手工跑一次 `backup.sh` 后 36h/35d 会误报超期且 `--disable-backup` 不收敛，`c959e771` 区分 `scheduled` 与手工运行，并令 `install.sh --disable-backup` 检测 `status.json` 同步落盘 `enabled: false`。
  - **P2（5 项）**：`backup.sh`/`restore.sh` 去除 here-string 临时文件依赖并给状态记录加 `|| true` 保护不改退出码 `0`/`3`；停用时重置 `everSeenStatus`/`lastKnownUpdatedAt`；统一两侧排除目录重叠检查；目录权限改 `chmod 00755` 且 `localReassurance` 改判 `localState === 'ok'`；在 `deploy/test-backup.sh` 补齐 Linux 端到端断言。
- **#160 / #154（R2 / R1，0 P0 / 0 P1 / 2 P2 → 全部清零）**：
  - **P2（2 项）**：`547883bf` 在 `takerEstimate` 边界内捕获并发快照退化异常统一转 409 `ContractError` 并移除铁鹰占位字段；统一借方开仓与平仓对手价差额文案，并顺手补齐 `close-all` 部分组提示与历史表键盘滚动焦点。
- **#153 / #195 / #215（R1，首审 0 P0 / 0 P1 / 0 P2 直接通过）**：
  - 核实只读令牌 `readTokenApyxExecView` 白名单零放宽、CoW 展开面板纯只读零内联样式、循环贷不变量采用独立 BigInt 交叉乘法与双边整除不等式无自证循环、资产构成与北京左界纯函数抽离零行为偏差。合入时完整保留 `test/apyx-page.test.ts` 的 `#265` 与 `#153` 两侧用例。

## 已清理的 35 条历史需求改进单

经逐条对照源码与测试核验后，已从 `hxx344/trading-platform` 删除以下 35 条（与保留的 8 条实施项及 3 条 bug/CI 单零交集）：

- **已实现或已下线（5 条）**：`#15`（日志筛选/导出已落地）、`#74`（`v0.381.0` 已落地原油/金油共仓持仓与盈亏归属）、`#106`（`fundingbook` 只读令牌与 MCP 整链已落地）、`#196`（除息行情至定价预览离线回归已覆盖）、`#208`（XYZ–IO 模块已下线移除）。
- **低价值快照导出、手抓实盘契约夹具或过度设计（30 条）**：`#80`、`#86`、`#92`、`#93`、`#99`、`#104`、`#111`、`#112`、`#133`、`#150`、`#151`、`#152`、`#158`、`#159`、`#166`、`#167`、`#168`、`#172`、`#173`、`#180`、`#194`、`#197`、`#214`、`#216`、`#228`、`#231`、`#241`、`#243`、`#244`、`#257`。

## Linux CI 全量预验与合并态验收

- **Linux CI 全量预验（`install_full=true`）已通过**：[运行 51771738718](https://github.com/hxx344/trading-platform/actions/runs/51771738718)（候选 `60b88df0`，耗时 5m39s，**26 success / 1 skipped / 0 failure**，临时预验分支已清理）：
  - `check`、`platform-plan`、`signal-runtime (24.15.0 / 24.22.1)` 全部通过；
  - `test (1..5)`（5/5，含 `test/update.test.ts` 全部 POSIX 用例与全量 Linux 回归）与 `web-browser (1..5)`（5/5）全部通过；
  - `install (all)` 通过（`bash deploy/test-install.sh` 285s、`deploy/test-backup.sh` 34s、五入口验签一致性 `deploy/test-manifest-parity.sh` 7s）；
  - `watch (fresh)` 与 `watch (upgrade)` 均通过（含 root 下 `deploy/test-watch-systemd.sh fresh` 20s 与 `ShellCheck` 12s）；
  - `platform-systemd` **9/9 真实 systemd 场景全通过**（`port`/`dex-handoff`/`execution`/`migration`/`reconcile`/`topology`/`components`/`dex-keys`/`downgrade`）。
  - 核实 `v0.381.1..v0.382.0`（`a376a183..27207f2d`）对 `deploy/` 零修改，且变基后 `66b03815` 未改动任何 `deploy/*.sh` 或 `.service`，按 `docs/release.md` 复用上述完整预验结果，并由 `v0.383.0` 原子推送后的主线 CI 与签名发布工作流最终把关。
- **变基至 `v0.382.0`（`66b03815`）后 Windows 原生实跑（禁止 WSL）**：
  - `pnpm check` 通过（TS + 5/5 架构/契约守卫）；`npm run lint:ts` 通过（生产 1328 + 测试 612 文件，0 违规；`as unknown as` 15/15，遗留 `any` 1/1）；`pnpm build:web` 通过（2439 modules）；`git diff --check 27207f2d..66b03815` 通过。
  - 变基后受影响单测 `node --test test/security-audit.test.ts test/read-token.test.ts test/ci-workflow-guard.test.ts test/backup.test.ts test/health-watch.test.ts web/test/mev-form.test.mjs` **120/120 通过，0 失败**（确认 `v0.382.0` 新增只读路由 `GET /api/metrics/runtime` 未造成写路由门禁漂移，且 `read-token` 两侧用例兼容）。
  - 变基后浏览器双视口（1280/390）`node --test web/browser/mev.test.mjs web/browser/security-audit.test.mjs` **9/9 通过，0 失败**（另初轮合并态已跑通 11 份单测 201/201 与 7 份浏览器测试 54/54）。
  - 核验 git 索引与对象库全部 23 份 `deploy/*.sh` 与 `deploy/*.service` 均为纯 LF（`i/lf`，0 含 CR）；`deploy/bootstrap.sh` LF SHA-256 为 `7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac`，与 `README.md`（×2）、`docs/watch.md`（×1）、`docs/mev.md`（×3）、`web/src/mev/mev-deploy-guide.ts`（×1）共 7 条 `v0.383.0/bootstrap.sh` 命令完全一致。
- **未运行项**：真实账户、真实交易、外部飞书通知与线上服务器部署（发布后由用户自行安排服务器升级）；`v0.383.0` 最终提交的主线 CI 与不可变签名发布由原子推送触发核验。

## 回滚版本与步骤

回滚目标为已正式签名发布的 **`v0.382.0`**（`27207f2d`）。本批无数据库表结构迁移、无配置文件格式破坏性变更、无旧版不兼容的状态落盘。核清在途任务后直接执行 `sudo bash /opt/trading-platform/current/deploy/install.sh --version v0.382.0` 即可无损回滚：旧版自动恢复 `trading-platform-backup.service` 并忽略 `@APP_DIR@/backup-status/` 目录与新增审计记录，原有备份归档、凭据与策略账本完整保留；历史 `v0.297.0` 引导器继续按原固定摘要工作。正式发布后由用户自行安排服务器升级。
