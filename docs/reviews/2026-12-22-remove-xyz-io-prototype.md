# 彻底关停 XYZ–IO 独立原型机迭代并移除研究室模块（R3）

## 范围与回退

- **日期**：2026-12-22
- **风险等级与审查方式**：R3（触及 `deploy/install.sh` DEX 单元生命周期/停服交库与宿主机防双写守卫、`src/service/config.ts` 遗留配置兼容解析），采用高深度只读审查子代理首轮独立审查 + 轻量只读子代理增量复审。
- **提交范围**：`origin/main`（`4e305cec`）→ 功能基线 `bac677c7` → 审查修复 `4cd2da70` → 本审查记录提交。
- **主要变更文件**：
  - 删除模块与测试：`src/service/xyz-lab.ts`、`web/src/research/XyzLabPage.tsx`、`web/src/research/xyz-lab.css`、`test/xyz-lab.test.ts`、`test/fixtures/xyz-lab-v1.json`、`test/fixtures/xyz-lab-research.json`、`web/browser/xyz-lab.test.mjs`
  - 后端、配置与前端路由：`src/http-operations.ts`、`src/service/main.ts`、`src/service/config.ts`、`web/src/route-parse.ts`、`web/src/workspace-nav.ts`、`web/src/App.tsx`、`web/src/TerminalShell.tsx`、`web/src/command-palette-model.ts`、`web/src/varlighter/VarLighterPage.tsx`
  - 部署脚本与 systemd 验收：`deploy/install.sh`、`deploy/test-install.sh`、`deploy/test-platform-systemd.sh`
  - 自动化测试与文档：`scripts/test-durations.json`、`test/workspace-nav.test.ts`、`test/service.test.ts`、`test/config-retired-pairs.test.ts`、`web/browser/sidebar.test.mjs`、`web/browser/varlighter-arb-loading.test.mjs`、`docs/dexspread.md`、`docs/frontend.md`、`docs/plan.md`、`docs/observability.md`、`docs/update.md`
- **保留范围确认**：平台内置 Hyperliquid HIP-3 `xyz` 实盘交易/监控链路、研究室工作区与 `#/replay`（历史回放）、`is_unit_masked` / `dex_mode == masked`、`v0.89.0` 交库回退脚本、`README.md` 与 `src/service/rollback-rules.ts` 历史回退规则及 `docs/dexspread.md` 第 88 节标题均保持不变。
- **回滚版本**：`v0.354.0`（`4e305cec`）。正常升级后可直接回退到 `v0.354.0`；若宿主机配置仍写有历史 `"varLighter": "external"` 且需跨版本回退到 `<= v0.280.0`，回退前须按 [dexspread.md](../dexspread.md) 第 88 节与 `src/service/rollback-rules.ts` 改为 `false` 或停用独立原型机后删除该键。

## 独立审查与复审

1. **首轮独立 R3 审查（`origin/main..bac677c7`，高深度只读审查子代理）**：
   - 结论：**0 P0 / 0 P1 / 2 P2 / 1 P3**。其余核心边界（HIP-3 `xyz` 实盘路径未误删、`#/replay` 保留、遗留 `"varLighter": "external"` 折算为关闭、`/api/xyz-lab` 返回 404、`#/xyz-lab` 回退至总览驾驶舱、宿主机仍运行 `xyz-io-ladder.service` 时 fail-closed 拒绝开启平台 DEX 且不擅自停用外部服务、`masked` 保护与异常回滚降级为 `off`）均核实通过。
   - **[P2-1] `deploy/install.sh`**：`activate()` 的 `dex_mode=off/none` 分支仅在单元文件存在或被 mask 时才调用 `stop_dex_unit`，若单元文件缺失但进程仍存活于内存，可能直接进入 `copy_dex_db`。→ **已于 `4cd2da70` 修复**：交回数据库前无条件调用 `stop_dex_unit || return 1`，确保无存活主进程后再迁移数据库。
   - **[P2-2] `deploy/test-install.sh`**：原顺序先执行 `set_var_lighter off` 再执行 `set_var_lighter external`，导致 `external` 迁移断言作用在已清理状态上，未实测从活跃单元清除遗留 `Environment=TP_DEX_EXTERNAL=1`。→ **已于 `4cd2da70` 修复**：调整为在 `on` 态向单元注入 `Environment=TP_DEX_EXTERNAL=1` 后直接测试 `on -> external(off)` 迁移，再验证恢复 `on` 与 `on -> off` 清理。
   - **[P3] `deploy/install.sh`**：`stop_dex_unit` 存在不可达 `else` 分支以及未被调用方消费的 `stopped|unchanged` 输出协议。→ **已于 `4cd2da70` 修复**：精简为清晰返回码 `0/1`，去除死分支与 `>/dev/null`。

2. **增量 R3 复审（`bac677c7..4cd2da70`，独立只读轻量复审子代理）**：
   - 结论：**0 P0 / 0 P1 / 0 P2 / 0 P3**，达到合并门槛。确认首轮全部 3 条意见已完整闭环，无新引入状态分支或 ShellCheck 隐患。

## 验证记录

- **已运行（Windows 原生，禁止 WSL）**：
  - `pnpm check`（5/5 通过）与 `pnpm build:web`（通过，复用于 `bac677c7`；`4cd2da70` 仅修改 `deploy/` Shell 脚本）。
  - 语法检查：`bash -n deploy/install.sh deploy/test-install.sh deploy/test-platform-systemd.sh deploy/test-dex-handoff.sh`（通过，`4cd2da70` 后重跑）。
  - 定向单元测试：`test/workspace-nav.test.ts`、`test/config-retired-pairs.test.ts`、`test/rollback-preview.test.ts`、`test/ci-workflow-guard.test.ts`、`test/var-cooldown-handoff.test.ts`、`test/dependency-history.test.ts`、`test/asset-dex-spread.test.ts`、`test/architecture.test.ts`、`test/dex-rolling-inventory.test.ts`、`test/dex-reference-contract.test.ts`、`test/web-css.test.ts`、`web/test/varlighter-form.test.mjs`、`web/test/command-palette.test.mjs`、`test/service.test.ts`（DEX 遗留兼容与 `/api/xyz-lab` 404）全部通过（其中 `var-cooldown-handoff` 与 `ci-workflow-guard` 于 `4cd2da70` 后重跑通过；本机 Windows NTFS 上旧有目录 `fsyncSync` 与 `symlinkSync` POSIX 用例触发预期 `EPERM`，由 Linux CI 覆盖）。
  - 无头 Chrome 浏览器验收（1280×800 与 390×844，复用于 `bac677c7`）：`web/browser/sidebar.test.mjs`、`web/browser/varlighter-arb-loading.test.mjs`（4/4，覆盖禁用态、冷启动直达 `#/varlighter/arb` 零 404、`#/xyz-lab` 兜底与 `/api/xyz-lab` 404）、`web/browser/loading.test.mjs` 全部通过。
- **已运行（Linux Ubuntu 24.04 预验 CI，`install_full=true`）**：
  - 候选提交 `4cd2da70`（临时分支 `codex/preflight-4cd2da70`，预验完成后已删除），Run [`51075336039`](https://github.com/hxx344/trading-platform/actions/runs/51075336039)：**全部通过**（`platform-plan`、`install (all)`、`lint` 含 ShellCheck、`check`、`watch (fresh)`、`watch (upgrade)`、6 组 `test`、3 组 `web-browser`、2 组 `signal-runtime`、全部 9 组 `platform-systemd` 含 `dex-keys` 与 `dex-handoff`）。
- **未执行**：未通过 SSH 登录线上服务器关停宿主机独立服务（`xyz-io-ladder.service` / `xyz-io-lab-*`），未操作外部仓库 `hxx344/xyz-io-lab` 归档或清理本机定时任务；上述仓库外事项已明确列于 [dexspread.md](../dexspread.md) 第 94 节并在交付说明中提示用户手工处理。
