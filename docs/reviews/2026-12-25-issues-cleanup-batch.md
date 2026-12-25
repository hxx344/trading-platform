# 需求改进清理与高价值收敛批次审查（2026-12-25）

起点为已发布的正式版 `v0.381.1`（`a376a183`）。本批对历史开放的 43 条需求与改进单按实盘价值、风险收益与现状逐条核验：保留并落地 8 条高价值事项（`#268`、`#242`、`#258`、`#160`、`#154`、`#153`、`#195`、`#215`），清理删除 35 条已实现、已下线或低价值冗余单。既有未关闭的 bug/CI 事项（`#155`、`#287`、`#288`）保持不动。

## 范围与方法

本批按模块边界拆分 5 路独立工作树实现，各路提交固定基线后交由上下文隔离的只读审查者按 D1–D7 审查；R3 与发现问题的批次按固定增量提交逐条复核并验证失败路径。集成阶段统一变基至 `v0.381.1` 后完成合并态全量检查，未连接真实账户、实盘接口、飞书通道或线上服务器。

| 编号与等级 | 集成提交（原基线 / 修复） | 核对范围与模块文档 |
| --- | --- | --- |
| **#268** R3 | `cff4658c`、`08ca9cb5`（原 `810213f8` / `affaf4ff`） | `src/security/{step-up,step-up-scope,write-route-policy}.ts`、`src/dex/host.ts`、`src/monitor/http.ts`、`test/security-audit.test.ts`、[docs/security-audit.md](../security-audit.md)。生产写路由 Step-Up 全覆盖 CI 门禁与遗漏高危入口补齐。 |
| **#242** R3 | `90160fff`、`84313f26`（原 `b36594e1` / `32918dcb`）；`db2e9c1a`（R1） | `deploy/{bootstrap,install-watch,test-manifest-parity,test-watch-systemd}.sh`、`src/service/update-helper.ts`、`test/{manifest-parity-corpus,update,ci-workflow-guard}.test.ts`、`.github/workflows/ci.yml`、引导摘要 4 处引用、[docs/update.md](../update.md)。五入口验签解析对齐与 42 条共享离线语料一致性守卫；`db2e9c1a` 兼容 Windows `core.autocrlf=true` 下的 `ci-workflow-guard` 索引 LF 校验。 |
| **#258** R3 | `d74006b1`、`fcab08cf`（原 `ef04023a` / `773b7828`） | `deploy/{backup,restore,install,test-backup}.sh`、`deploy/trading-platform-backup.service`、`src/service/{backup-health,health-watch,main}.ts`、`test/{backup,health-watch}.test.ts`、[docs/backup.md](../backup.md)。root 专属只读交接目录 `@APP_DIR@/backup-status` 脱敏状态文件与执行面只读告警。 |
| **#160** R2 / **#154** R1 | `5b66fea6`、`9bb15be1`（原 `812587b1` / `3a585a41`） | `src/options/engine.ts`、`web/src/options/{options-types,options-form,options-ai-form,OptionsPlanDialog,OptionsAi,options.css,options-ai.css}`、`test/options-{taker-boundary,form,ai-form}.test.ts`、`web/browser/options-{taker,ai-multi-group}.test.mjs`、[docs/options.md](../options.md)。期权开仓对手价风险/保证金预估与 AI 历史提案纯前端只读展开。 |
| **#153** / **#195** / **#215** R1 | `4524c0a6`（原 `c71f5627`） | `src/apyx/{exec-types,exec-store}.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/asset/{asset-format,AssetComposition,AssetTrend}.tsx`、`test/{apyx-page,read-token,apyx-flash-loop-math-invariants,asset-format}.test.ts`、[docs/apyx.md](../apyx.md)。CoW 近期订单证据展开、循环贷确定性 BigInt 不变量与资产构成/区间边界纯函数回归。 |

模块索引 [docs/module-index.md](../module-index.md) 已包含上述全部模块文档，无新增模块或独立页面路由需额外登记。

## 独立审查发现与闭环

四路独立只读审查共检出 **1 P0 / 3 P1 / 12 P2**，均已在对应修复提交中闭环并通过增量复审，合并前 **P0 = 0、P1 = 0、遗留 P2 = 0**：

- **#268（R3，1 P0 / 1 P1 / 2 P2 → 全部清零）**：
  - **P0**：`POST /api/exdiv-arb/events` 与 `POST /api/exdiv-arb/events/:id/delete` 被错误豁免，无 Step-Up 可禁用运行中除息事件阻断自动平仓，或借级联删除绕过 `auto-rules/:id/delete` 二次校验。`08ca9cb5` 将两条路由纳入 `live_start`（`standard`）并补真实 HTTP 403/200 门禁断言。
  - **P1**：`POST /api/oil/rules/:id/update` 被归入观察豁免，无 Step-Up 可改写已停用/持仓中实盘油品规则阈值与手数。`08ca9cb5` 将其纳入 `live_start`（`standard`，保留 `/i` 大小写一致）。
  - **P2（2 项）**：将 `POST /api/feishu-alerts` 与 `POST /api/feishu-alerts/policy` 收紧为 `alert_fallback`（`standard`），核验前端 `FeishuAlertsPage` 全走 `api()` 且 `/ack` 保持豁免；将 `test/security-audit.test.ts` 的 `routePage()` 提取升级为全量 AST 路径/正则/方法核对，并为 12 个模块 fallback 补齐静态源码 404 契约守卫。
- **#242（R3，0 P0 / 0 P1 / 3 P2 → 全部清零）**：
  - **P2（3 项）**：`84313f26` 为 `deploy/test-manifest-parity.sh` 补 `cd "$sb/site" || exit 1` 防止 `set -e` 抑制；在 `deploy/test-watch-systemd.sh` 的 root 环境下补 `TP_TEST_MODE=1` 拒启失败断言；在 `test/manifest-parity-corpus.ts` 与 `test/update.test.ts` 补头行内 NUL 与 LF 头行单行 CRLF 两条边界（语料扩至 42 条），并同步 `ci.yml` 精确限时文案与 `docs/update.md` 回滚基线。
  - **集成补充（R1）**：合入主线校验时发现 Windows 系统 `core.autocrlf=true` 检出会使 `test/ci-workflow-guard.test.ts` 对磁盘直读 CR 误报，`db2e9c1a` 改为全平台核验 `git show :<rel>` 索引对象纯 LF、非 Windows 及非 `autocrlf=true` 场景继续直检工作区字节。
- **#258（R3，0 P0 / 2 P1 / 5 P2 → 全部清零）**：
  - **P1（2 项）**：① `backup:status` 与 `schedule.json` 异常的静态 `eventId` 在 `notify.sqlite` 7 天去重窗内会吞掉二次异常并发出假恢复，`fcab08cf` 引入脱敏 `stat` 指纹哈希与有界恢复世代盐并补真实 `notify.sqlite` 失败路径回归；② 未启用自动备份主机手工跑一次 `backup.sh` 后 36h/35d 会误报超期且 `--disable-backup` 不收敛，`fcab08cf` 区分 `scheduled` 与手工运行，并令 `install.sh --disable-backup` 检测 `status.json` 同步落盘 `enabled: false`。
  - **P2（5 项）**：`backup.sh`/`restore.sh` 去除 here-string 临时文件依赖并给状态记录加 `|| true` 保护不改退出码 `0`/`3`；停用时重置 `everSeenStatus`/`lastKnownUpdatedAt`；统一两侧排除目录重叠检查；目录权限改 `chmod 00755` 且 `localReassurance` 改判 `localState === 'ok'`；在 `deploy/test-backup.sh` 补齐 Linux 端到端断言。
- **#160 / #154（R2 / R1，0 P0 / 0 P1 / 2 P2 → 全部清零）**：
  - **P2（2 项）**：`9bb15be1` 在 `takerEstimate` 边界内捕获并发快照退化异常统一转 409 `ContractError` 并移除铁鹰占位字段；统一借方开仓与平仓对手价差额文案，并顺手补齐 `close-all` 部分组提示与历史表键盘滚动焦点。
- **#153 / #195 / #215（R1，首审 0 P0 / 0 P1 / 0 P2 直接通过）**：
  - 核实只读令牌 `readTokenApyxExecView` 白名单零放宽、CoW 展开面板纯只读零内联样式、循环贷不变量采用独立 BigInt 交叉乘法与双边整除不等式无自证循环、资产构成与北京左界纯函数抽离零行为偏差。合入 `v0.381.1` 时解决 `test/apyx-page.test.ts` 文件尾冲突，完整保留 `#265` 与 `#153` 两侧用例。

固定功能代码差异 `git diff --binary a376a183..08ca9cb5` 的 SHA-256 为 `ff79fe6c2dc992d2fb7abd648ff097875baa966fbb909f7bea1cb5cf6cf42ef8`。

## 已清理的 35 条历史需求改进单

经逐条对照源码与测试核验后，已从 `hxx344/trading-platform` 删除以下 35 条（与保留的 8 条实施项及 3 条 bug/CI 单零交集）：

- **已实现或已下线（5 条）**：`#15`（日志筛选/导出已落地）、`#74`（`v0.381.0` 已落地原油/金油共仓持仓与盈亏归属）、`#106`（`fundingbook` 只读令牌与 MCP 整链已落地）、`#196`（除息行情至定价预览离线回归已覆盖）、`#208`（XYZ–IO 模块已下线移除）。
- **低价值快照导出、手抓实盘契约夹具或过度设计（30 条）**：`#80`、`#86`、`#92`、`#93`、`#99`、`#104`、`#111`、`#112`、`#133`、`#150`、`#151`、`#152`、`#158`、`#159`、`#166`、`#167`、`#168`、`#172`、`#173`、`#180`、`#194`、`#197`、`#214`、`#216`、`#228`、`#231`、`#241`、`#243`、`#244`、`#257`。

## 合并态验收与未运行项

以下均在合并态 `08ca9cb5` 上于 Windows PowerShell 5.1 原生实跑（未使用 WSL）：

- **静态与构建**：`pnpm check` 通过（TS 与 5/5 架构/契约守卫）；`npm run lint:ts` 通过（生产文件 1325 个、测试文件 612 个，0 违规；`as unknown as` 15/15，遗留 `any` 1/1）；`pnpm build:web` 通过（2438 modules）；`git diff --check a376a183..08ca9cb5` 通过。
- **脚本换行与引导摘要**：核验 git 索引与对象库全部 23 份 `deploy/*.sh` 与 `deploy/*.service` 均为纯 LF（`i/lf`，0 含 CR）；`deploy/bootstrap.sh` LF SHA-256 为 `7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac`，与 `README.md`（×2）、`docs/watch.md`（×1）、`docs/mev.md`（×3）、`web/src/mev/mev-deploy-guide.ts`（×1）共 7 条 `v0.382.0/bootstrap.sh` 命令完全一致。
- **合并态受影响单测**：`node --test test/security-audit.test.ts test/ci-workflow-guard.test.ts test/backup.test.ts test/health-watch.test.ts test/options-taker-boundary.test.ts test/options-form.test.ts test/options-ai-form.test.ts test/apyx-page.test.ts test/read-token.test.ts test/apyx-flash-loop-math-invariants.test.ts test/asset-format.test.ts` **201/201 通过，0 失败**（确认合并全部 8 项与 `v0.381.1` 后写路由门禁零未分类漂移）。
- **在线更新单测**：`node --test test/update.test.ts` **20/24 通过**（含 `#242` 新增 42 条共享离线语料矩阵测试）；4 项失败均为 Windows 平台无 POSIX `chmod 0600`、`process.getuid` 及非提权符号链接的既有环境限制。
- **合并态浏览器双视口验收（1280 / 390）**：`node --test web/browser/options-taker.test.mjs web/browser/options-ai-multi-group.test.mjs web/browser/security-audit.test.mjs web/browser/feishu-alerts.test.mjs web/browser/mev.test.mjs web/browser/asset.test.mjs web/browser/apyx-vault-binding.test.mjs` **54/54 通过，0 失败**，无横向溢出与 CSP 违例。
- **未运行项（待 Linux CI 预验与主线发布门禁确认）**：`shellcheck deploy/*.sh`、`deploy/test-manifest-parity.sh` 完整五入口验收（`install (5)` 与 `all`）、`deploy/test-backup.sh`、`deploy/test-install.sh`、`deploy/test-watch-systemd.sh`（含 root 下 `TP_TEST_MODE=1` 拒启断言）、`deploy/test-platform-systemd.sh`（九组真实 systemd 与跨 UID 只读实测）、`test/update.test.ts` 其余 4 项 POSIX 用例及 Ubuntu 全量单测；本批均未接触真实账户、真实交易或线上服务器。

## 回滚版本与步骤

回滚目标为已正式签名发布的 **`v0.381.1`**。本批无数据库表结构迁移、无配置文件格式破坏性变更、无旧版不兼容的状态落盘。核清在途任务后直接执行 `sudo bash /opt/trading-platform/current/deploy/install.sh --version v0.381.1` 即可无损回滚：旧版自动恢复 `trading-platform-backup.service` 并忽略 `@APP_DIR@/backup-status/` 目录与新增审计记录，原有备份归档、凭据与策略账本完整保留；历史 `v0.297.0` 引导器继续按原固定摘要工作。正式发布后由用户自行安排服务器升级。
