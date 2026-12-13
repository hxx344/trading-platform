# 独立原型机（`xyz-io-ladder.service`）共存待机、误报警收敛与研究室诊断优化（R3）

## 范围与回退

- **提交范围**：`origin/main`（`82f0bd42`）→ 功能基线 `81f3cedd` → 审查修复 `b7245ba0` → 复审收口 `dc169f59` → Linux CI 兼容性修复 `0ac21a64` → 本记录更新。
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

3. **第二轮增量 R3 复审（`dc169f59..0ac21a64`，独立只读 `flash` 子代理）**：
   - 修复 Linux Ubuntu CI 首轮运行暴露的 3 类兼容性问题：`deploy/install.sh` 中将 `dex_mode` 延迟到 `ctl`/`market` 之后读取（消除 `test/var-cooldown-handoff.test.ts` 切片 `DEX: unbound variable`），`arm_path()` 对已屏蔽但仍在运行的 `.path` 补停用；`deploy/test-platform-systemd.sh` 修复 L656/L659 ShellCheck `SC2251` 并将已有单元的 `systemctl mask` 补全 `--force`。
   - 复审结论：**0 P0 / 0 P1 / 0 P2**（亦无 P3）。

## 验证记录

- **已运行（Windows 原生）**：
  - `pnpm check` 与 `pnpm build:web`：通过（`pnpm build:web` 复用于 `dc169f59`，本次仅改 `deploy/` Shell 脚本；`pnpm exec tsc --noEmit` 于 `0ac21a64` 后重跑通过）。
  - 单元测试：`test/var-cooldown-handoff.test.ts`、`test/ci-workflow-guard.test.ts`、`test/xyz-lab.test.ts`、`test/dependency-history.test.ts`、`test/asset-dex-spread.test.ts`、`test/rollback-preview.test.ts`（76 条全部通过）与 `test/service.test.ts`（「DEX 外部接管待机模式」，1/1 通过）；其余 `test/{module-switch,observability,daily-report-*}.test.ts` 与 `web/test/*.test.mjs` 通过记录复用于 `dc169f59`。（注：本机 Windows 下未禁用目录 `fsyncSync` 与权限 `symlinkSync` 的旧有 POSIX 用例触发预期 `EPERM`，以 Linux CI 为准；本机禁止使用 WSL。）
  - 语法检查：`D:\Git\bin\bash.exe -n deploy/install.sh deploy/test-install.sh deploy/test-platform-systemd.sh`：通过。
  - 无头 Chrome 1280×800 与 390×844 浏览器验收（于 `dc169f59` 运行）：`web/browser/xyz-lab.test.mjs`、`varlighter-arb-loading.test.mjs`、`varlighter-maker.test.mjs`、`varlighter-order-bench.test.mjs`、`dex-accounts.test.mjs`、`sidebar.test.mjs`、`loading.test.mjs`、`session.test.mjs`、`asset.test.mjs`：41/41 全部通过（零横向溢出、零内联样式与 CSP 违例）。
- **待 Linux CI 验收**：将于包含本记录的提交推送后运行全套 Ubuntu 24.04 CI（含 `install_full=true`、9 组 `platform-systemd`、ShellCheck、全量单测与浏览器验收），全部通过后再原子发布 `v0.281.0`。
- **未执行**：未向生产服务器部署或通过 SSH 改动线上服务。
