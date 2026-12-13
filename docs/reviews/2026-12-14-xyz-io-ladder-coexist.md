# 独立原型机（`xyz-io-ladder.service`）共存待机、误报警收敛与研究室诊断优化（R3）

## 范围与回退

- **提交范围**：`origin/main`（`82f0bd42`）→ 功能基线 `81f3cedd` → 审查修复 `b7245ba0` → 复审收口提交（含本记录与 `VarLighterPage` P3 默认值清理）。
- **主要文件**：
  - 安装与单元保护：`deploy/install.sh`、`deploy/test-install.sh`、`deploy/test-platform-systemd.sh`
  - 配置、回退与文档：`src/service/config.ts`、`src/service/rollback-rules.ts`、`README.md`、`docs/dexspread.md`、`docs/observability.md`、`docs/update.md`、`docs/frontend.md`
  - 主服务与待机收敛：`src/service/main.ts`、`src/service/dependency-history.ts`、`src/asset/store.ts`、`src/asset/sync.ts`、`web/src/App.tsx`、`web/src/varlighter/VarLighterPage.tsx`
  - `#/xyz-lab` 诊断与日志：`src/service/xyz-lab.ts`、`web/src/XyzLabPage.tsx`
  - 自动化测试：`test/service.test.ts`、`test/dependency-history.test.ts`、`test/asset-dex-spread.test.ts`、`test/xyz-lab.test.ts`、`test/rollback-preview.test.ts`、`web/browser/xyz-lab.test.mjs`
- **回滚版本**：`v0.280.0`（`82f0bd42`）。若 `config.json` 写了 `"varLighter": "external"`，回退前须改为 `false`（或停用独立原型机后删去 `varLighter`），并用当前或更新的安装器执行回退（[dexspread.md](../dexspread.md) 第 88 节、`README.md`）。

## 独立审查与复审

1. **首轮独立 R3 审查（`81f3cedd`，高深度只读审查子代理）**：
   - 核实确认 1 个 P0、1 个 P1、2 个 P2、2 个 P3，其余设计边界（`external` 待机、`mask` 保护、`dependency-history` `forgotten` 收敛、`asset` 清理与日快照保留、`xyz-lab` 日志脱敏与页面状态机）均核实通过。
   - **[P0] `deploy/install.sh`**：`dex_mode == masked` 时删除 `$APP_DIR/dex` 并保留 `.dex-db == dex`，若后续回退 `< v0.90.0`（无 `.dex-sha256`）会导致找不到 `src/dex/move-db.ts` 中止。→ **已修复**：交回数据库前依次从 `$target`、`$APP_DIR/dex`、`$APP_DIR/current`、`$previous_dir`、`$from/dex`、`$from/executor` 解析 `src/dex/move-db.ts`。
   - **[P1] `deploy/test-platform-systemd.sh`**：`dex-keys` 场景误查 `status.health.dependencies.dex`（实际位于顶层 `status.dependencies.dex`）。→ **已修复**：改查顶层 `status.dependencies.dex === undefined` 且 `incidents` 不含 `dex`。
   - **[P2-1] `web/src/varlighter/VarLighterPage.tsx`**：冷启动直达 `#/varlighter` 或子页签会在 `/api/shell` 返回前抢先轮询 `/api/varlighter/*`。→ **已修复**：参照 `OptionsPage.tsx` 对 `enabled === null` 增加 `shellPending` 拦截，期间只显示加载态，并在 `web/browser/xyz-lab.test.mjs` 增加冷启动直达 `#/varlighter/arb` 零请求验证。
   - **[P2-2] `deploy/install.sh`**：`stop_dex_standby()` 失败诊断写向 stdout 被 `$()` 吞掉。→ **已修复**：错误诊断改输出至 stderr。
   - **[P3-1] `deploy/install.sh`**：`xyz_ladder_taking_over()` `TEST_MODE=1` 分支改用 `&& return 0 || return 1` 消除 `set -e` 风险。→ **已修复**。
   - **[P3-2] `src/service/xyz-lab.ts`**：`logValidation` 命中已存在键时刷新 LRU 位置，不误逐出其他键。→ **已修复**。

2. **增量 R3 复审（`81f3cedd..b7245ba0`，独立只读 `flash` 子代理）**：
   - 结论：**0 P0 / 0 P1 / 0 P2，达到合并门槛**。
   - 附带 **[P3] `web/src/varlighter/VarLighterPage.tsx:49,53`**：去掉解构默认值 `enabled = null`，使省略 `enabled` 时默认启用（与 `OptionsPage.tsx` 对齐），已同步收口。

## 验证记录

- **已运行（Windows 原生）**：
  - `pnpm check` 与 `pnpm build:web`：通过。
  - 单元测试：`test/xyz-lab.test.ts`、`test/dependency-history.test.ts`、`test/asset-dex-spread.test.ts`、`test/rollback-preview.test.ts`、`test/ci-workflow-guard.test.ts`、`test/module-switch.test.ts`、`test/observability.test.ts`、`test/daily-report-*.test.ts`、`web/test/{rollback-preview-form,varlighter-form,live-resource,api}.test.mjs` 与 `test/service.test.ts`（「DEX 外部接管待机模式」）：全部通过。（注：本机 Windows 下未禁用目录 `fsyncSync` 与权限 `symlinkSync` 的旧有 POSIX 用例触发预期 `EPERM`，以 Linux CI 为准；本机禁止使用 WSL。）
  - 语法检查：`D:\Git\bin\bash.exe -n deploy/install.sh deploy/test-install.sh deploy/test-platform-systemd.sh`：通过。
  - 无头 Chrome 1280×800 与 390×844 浏览器验收：`web/browser/xyz-lab.test.mjs`、`varlighter-arb-loading.test.mjs`、`varlighter-maker.test.mjs`、`varlighter-order-bench.test.mjs`、`dex-accounts.test.mjs`、`sidebar.test.mjs`、`loading.test.mjs`、`session.test.mjs`、`asset.test.mjs`：全部通过（零横向溢出、零内联样式与 CSP 违例）。
- **待 Linux CI 验收**：`ci.yml` 全量单测、浏览器、ShellCheck 及 Ubuntu 24.04 `deploy/test-install.sh` / 9 组 `deploy/test-platform-systemd.sh` 实机 systemd 验收（须在分支推送后全部通过再行发布 `v0.281.0`）。
- **未执行**：未向生产服务器部署或通过 SSH 改动线上服务。
