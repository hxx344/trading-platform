# 移除 Ondo 挂单奖励模块两轮独立 R3 审查记录

2026-12-08，**R3 高风险**（涉及生产配置/密钥与 `disabledModules` 解析兼容、执行面与行情服务模块装配、只读接口白名单与脱敏边界、工作台导入助手，以及 `deploy/install.sh`、`deploy/component-digests.mjs`、`deploy/test-install.sh` 与 `deploy/test-platform-systemd.sh` 部署与回退验收脚本）。

- **提交范围**：`a975e8b1..1add80d3`（`ea5af85f` 功能基线、`1add80d3` 首轮审查修复）
- **删除文件**：`src/ondo/`（6 个文件）、`src/vendor/ondo/`（14 个文件）、`src/service/{ondo,ondo-config,import-ondo}.ts`、`web/src/ondo/`（9 个文件）、`test/ondo/`（6 个文件）、`test/ondo-{quote-form,rewards,service}.test.ts`、`scripts/dev-ondo.ts`、`docs/ondo.md`（共 43 个文件）
- **保留不变**：`src/varlighter/model.ts` 中的代币分类 `ONDO: 'crypto'`、历史审查归档 `docs/reviews/2026-11-17-ondo*.md` 等，以及 CrossEx 共用的 `src/market/venue-{feeds,protocol}.ts` 与 `src/service/remote-venue-feeds.ts`
- **回滚版本**：`v0.211.1`（历史服务器保留的 `config.json`/`secrets.json`/`disabledModules` 遗留 `ondo` 块与数据目录 `ondo-mm/` 均平滑忽略且不主动删除；注意若旧服此前通过 `disabledModules` 关闭了 `ondo` 且升级后在设置页切换了其他模块，`planModuleSwitch` 会清掉 `disabledModules` 中的 `'ondo'`，回退到 `v0.211.1` 后 Ondo 会回到观察模式而非自动实盘挂单）

## 关键设计与兼容边界

1. **生产平滑升级**：
   - `src/service/config.ts`：`exactKeys` 顶层可选键列表保留 `'ondo'`（同步满足 `test/rollback-preview.test.ts` 对 `CONFIG_KEY_SINCE` 双向对齐校验），`hasLegacyOndo` 纳入 `hasModule` 使仅配过 `ondo` 的旧配置继续允许省略 `pairs`；`parseDisabledModules` 接受并忽略 `'ondo'`（仍拒绝重复项）；`parseServiceSecrets` 接受并忽略 `secrets.json` 中的 `ondo`。
   - `src/service/import-workbench.ts`：`planImport` 对仅含遗留 `ondo` 且缺少 `pairs` 的旧配置补空数组并原样保留原 `ondo` 块与密钥。
   - `src/service/feishu-alerts.ts`：`openAlertSettings` 已对 `notify.sqlite` 中未知类别（含遗留 `ondo-risk`）静默忽略。
2. **部署与 9 组 systemd 回退验收**：
   - `deploy/install.sh` 移除 `--ondo` 开关；`deploy/component-digests.mjs` 移除 `import-ondo`；`deploy/test-install.sh` 移除第 7 部分 Ondo 导入块。
   - `deploy/test-platform-systemd.sh` 将原 Ondo 夹具迁移至 `monitor` 模块：`write_imported_config` 写入 `{"monitor":{"anthropic":{}}}` 以兼容 `v0.63.0`/`v0.64.0`/`v0.66.0`；全量模式（`scenario=all`）在 `topology` 降级至 `v0.63.0` 前清除 `page_import` 写入的 `monitor.goldoil`（独立 `topology` 下为空操作）。
3. **历史回退规则**：
   - `src/service/rollback-rules.ts` 与 `README.md` 保留 `v0.60.0`、`v0.61.0`、`v0.63.0` 历史回退规则，并将失效的 `docs/ondo.md` 引用改指向留档审查记录及 `README.md`。

## 独立只读审查记录

- **首轮独立 R3 审查（高深度模型，`origin/main..5b9f6940`）**：
  - 确认配置/密钥/导入兼容、CrossEx 行情链路、只读令牌与脱敏、MCP、每日汇报、前端清理与回退规则表引用均无回归。
  - 发现 **1 项 P1**（`deploy/test-platform-systemd.sh` 无参数全量模式 `scenario=all` 下 `migration` 的 `page_import` 写入 `monitor.goldoil`，导致后续 `topology` 降级到 `v0.63.0`/`v0.64.0`/`v0.66.0` 校验失败）、**2 项 P2**（需变基对齐已推进至 `v0.211.1` 的 `origin/main` 并校准 `docs/plan.md` 回退版本；缺少遗留 `ondo` 叠加 `disabledModules` 模块开关切换及旧 `notify.sqlite` 含 `ondo-risk` 行的回归测试）与 **2 项 P3**（`docs/mcp.md` 残留 5 处 Ondo 描述；`module-switch.ts` 切换其他模块时清理 `'ondo'` 的行为留注）。
  - 全部 P1、P2 与 P3 项已在变基后的 `1add80d3` 中修复并补充回归测试。
- **二轮增量独立只读复审（`ea5af85f..1add80d3`）**：
  - 逐项核实 `deploy/test-platform-systemd.sh:882` 位置、文件属主/权限保留、ShellCheck 规范与全量/独立模式覆盖、变基基线 `a975e8b1`、`test/module-switch.test.ts` 与 `test/feishu-alerts.test.ts` 回归测试及 `docs/mcp.md` 清理，确认 **P0=0 / P1=0 / P2=0**，通过。

## 已运行

- 本机 Windows 原生：`pnpm check`；`pnpm build:web`；`node deploy/component-digests.mjs`；受影响 27 组单测与全部 `web/test/*.test.mjs`（含新增 `test/service.test.ts`、`test/module-switch.test.ts`、`test/feishu-alerts.test.ts` 遗留兼容回归测试及 `test/ci-workflow-guard.test.ts`、`test/ci-systemd.test.ts`）。
- 浏览器验收（`scripts/dev-settings.ts` 本地预览，1280×800 与 390×844）：核实侧栏、`#/settings`（7 行模块开关与工作台导入面板）、`#/feishu-alerts` 均无 Ondo 入口或报错，`#/ondo` 干净回退至总览页。

## 未运行（交由 Ubuntu CI 验证）

- Windows 不支持的 POSIX 权限/`symlink`/`fsync`/`getuid` 单测、`deploy/test-install.sh`（8 组）与 `deploy/test-platform-systemd.sh`（9 组真实 systemd 服务验收），推送后等待 `ci.yml` 与 `release.yml` 全部通过确认。
