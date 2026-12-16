# 清理更新面板输出、精简配置摘要与移除废弃配对提示

2026-12-17，R2。固定审查范围为 `origin/main..029c669d`（基线提交 `029c669d`），采用独立只读审查子代理（上下文与作者隔离、轻量档）审查，未发现 P0、P1、P2；1 条 P3 文档口径同步建议已在本批文档提交中一并补齐。回滚版本 `v0.296.0`（无数据库结构、配置格式或回退规则变更，可直接通过在线更新或 `install.sh --version v0.296.0` 回退）。

## 文件范围

- 后端配置摘要与废弃提示清理：`src/service/config.ts`、`src/service/main.ts`，以及移除 7 个冗余 `*Summary` 辅助函数的 `src/service/{asset,cex-wick,mev,monitor,oil,options}-config.ts`、`src/service/watch.ts`。
- 前端更新面板折叠交互：`web/src/UpdateStatus.tsx`、`web/src/update-view.ts`。
- 测试与安装校验：`deploy/test-install.sh`、`web/browser/resource.test.mjs`，以及 `test/config-retired-pairs.test.ts`、`test/update-view.test.ts` 等 17 份受影响单元测试文件。
- 文档同步：`docs/{update,frontend,asset,cex-wick,plan,monitor,module-switch}.md`。

## 独立审查结论

- **统计**：P0 0 个、P1 0 个、P2 0 个、P3 1 个。
- **P3 处理**：`docs/plan.md`、`docs/monitor.md`、`docs/module-switch.md` 仍有 5 处沿用旧 `--check-config` 详细摘要或废弃提示的描述，已同步改为精简单行摘要与静默兼容口径。
- **已核实通过的关键项**：
  1. **旧配置静默兼容与安全边界**：`parseServiceConfig` 仍接受并静默忽略 `pairs`、`budget.adlReserve`、`asterWick`、`ondo`，`parseDisabledModules` 仍接受并过滤废弃项，`parseServiceSecrets` 仍接受 `accounts`、`ondo`、`asterWickBinance`；`assertDedicatedWallet` 仍基于全量 `secrets.accounts` 校验，热钱包隔离未削弱；`src/service/rollback-rules.ts` 独立读取原始配置与密钥，未受影响。
  2. **`formatConfigSummary` 摘要正确性与脱敏**：覆盖全部 7 个模块块、停用列表、`varLighter` 状态、无模块与 IPv6 监听地址，不含任何凭据或节点 URL；全开加 IPv6 地址时长度仍远低于 `update-helper.ts` 的 300 字符截断上限，且全仓无 `*Summary`/`retiredNotes` 残留引用。
  3. **前端 `<details>` 交互**：`running`/`done` 默认折叠、`failed`/`interrupted` 自动展开；同任务同阶段下 2 秒轮询追加输出时保留用户手动展开/折叠状态，任务或阶段切换时重置为对应默认态，桌面 1280 与移动端 390 无溢出。
  4. **测试与安装脚本**：`deploy/test-install.sh` 断言与实际输出一致，单测未削弱兼容与脱敏覆盖，`test/rollback-preview.test.ts` 文档短语检查不受影响。

## 验证

- **已运行（Windows 原生）**：
  - `pnpm check` 通过；`pnpm build:web` 通过；`git diff --check` 无告警。
  - Playwright 浏览器验收 `node --test web/browser/resource.test.mjs`（3/3 通过，覆盖默认折叠、轮询保留手动展开、失败/中断自动展开、新完成任务折叠及 1280/390 视口无横向溢出）。
  - `node --test --test-reporter=dot test/architecture.test.ts` 及 18 份受影响单元测试中 Windows 可运行用例全部通过（含 `config-retired-pairs.test.ts`、`rollback-preview.test.ts`、`update-view.test.ts` 等）。
  - 独立审查子代理复跑 `node scripts/check.mjs --no-incremental` 与 12 份纯单测文件全部通过。
- **未运行（本机限制，由 Linux CI 核验）**：
  - `shellcheck deploy/*.sh`、`deploy/test-install.sh`（5 组安装测试）、9 组真实 `platform-systemd` 验收，以及 Windows 上因目录 `fsync`/`getuid`/`0o600`/`symlink` 不兼容而失败的 15 项 POSIX 单测用例，均交由分支 CI 与主线 Linux CI 核验。
