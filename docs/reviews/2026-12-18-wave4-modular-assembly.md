# Wave 4：模块化装配与 LIFO 生命周期、模块开关扩围与前端目录重组（w4-modular-assembly）

2026-12-18，R3（涉及 `src/service/main.ts` 启停生命周期、模块开关配置校验与 fail-closed 忙碌拦截、`web/src/` 全仓目录重组）。回滚基线：**`v0.312.0`**（`2686ae21`）。回退前须先在设置页将关闭的新增 7 个模块（`optionsIv`、`fundingArb`、`tokenRegime`、`capYt`、`dailyReport`、`replay`、`analytics`）全部重新开启或从 `config.json` 的 `disabledModules` 中删除；未关闭新增模块时配置与库结构 100% 无损兼容。

## 范围与提交

- **提交区间**：`2686ae21..cc1146a0`（首审基线 `bcb6d3d3` + 增量修复 `cc1146a0`，共 422 文件 / 269 项 `web/src/` 重命名）。
- **后端装配与开关**：`src/service/main.ts`（1,705 → 486 行）、新增 `src/service/{lifecycle(197),native-accounts-assembly(569),alerts-assembly(328),domain-assembly(587),module-registry(441),runtime-assembly(288)}.ts`、修改 `src/service/{config,module-config,module-switch,executor-modules}.ts` 与 `src/shell-view.ts`、新增 `test/lifecycle.test.ts` 与扩充 `test/{module-switch,service}.test.ts`。
- **前端目录与类型加固**：`web/src/` 根目录文件数 `319 → 50`（269 个非 Apyx 文件经 `git mv` 归入 22 个领域子目录），同步更新 `web/src/App.tsx`、`web/src/settings/{ModuleSwitches.tsx,module-switch-form.ts}`、`test/`、`web/test/`、`web/browser/` 路径；清零 5 文件 9 处 `as unknown as`（`scripts/lint-ts.mjs` 基线 `114 → 105`）。
- **文档**：更新 `docs/module-switch.md` 与 `docs/architecture-refactor.md` §10（R3 四项声明、生命周期图、映射表与回滚说明）。

## 审查结论与问题闭环

首轮独立零信任审查（`2686ae21..bcb6d3d3`）检出 2 项 P1 与 3 项 P2，均已在 `bcb6d3d3..cc1146a0` 完整闭环并经增量复审与实跑验证通过，最终 **P0 = 0、P1 = 0、P2 = 0**：

| 等级与编号 | 发现位置与问题 | 修复与验证（`bcb6d3d3..cc1146a0`） |
| --- | --- | --- |
| P1-1 | `src/service/domain-assembly.ts:282-406`（及 `:421-485`）：`openApyx` 延迟至 5 个后续模块之后才注册清理钩子，`openDailyReportStore` 在 `createDailyReportService` 之后才注册，导致启动中途抛错回滚时泄漏资源 | `lifecycle.ts` 新增 `parallelGroup` 即时登记机制，`apyx` 与 `exdivArb` 创建后即刻登记入 `live-drain` 并发排空组；`dailyReportStore` 增 `try/catch` 关闭兜底；`test/lifecycle.test.ts` 补齐半程回滚失败测试 |
| P1-2 | `src/service/lifecycle.ts:98-117` 与 `src/service/main.ts:475-481`：`registerParallelDrain` 吞掉成员拒绝异常未写入 `LifecycleError[]`，导致 `main.ts:475` 传空 `log` 回滚时并发排空失败彻底静默丢失 | `lifecycle.ts` 统一在 `closeAll()` 聚合并发组每条 rejected 成员到 `LifecycleError[]` 并单次打日志；`test/lifecycle.test.ts` 补齐 `shutdown` 与 `rollback`（空 `log`）两条路径错误返回断言 |
| P2-1 | `src/service/domain-assembly.ts:375`：`cexWick.drain` 误注册在默认 `close` 阶段（`notifier.flush()` 之后） | 改为 `{ phase: 'drain' }`，确保停机收尾告警赶在 `notifier.flush()` 前刷出 |
| P2-2 | `src/service/config.ts:222-233`：`activeConfig` 丢弃入参 `disabledDefaults`，二次调用非幂等 | 合并保留去重后的既有 `disabledDefaults`，`test/module-switch.test.ts` 补幂等断言 |
| P2-3 | `docs/module-switch.md:75-78` 误称 4 个告警模块检查「告警投递队列未清空」，与 `alertModuleSwitchBlockers` 实现不符 | 文档修正为与代码一致的精确 fail-closed 条件，并同步 `docs/architecture-refactor.md` §10.2 精确行数 |

## 已运行

- `pnpm check`：通过（exit 0，于 `cc1146a0`）。
- `pnpm run lint:ts -- --report`：通过（exit 0，生产 1,178 / 测试 519，0 违规，`as unknown as 105/105`，`explicit any 2/2`，于 `cc1146a0`）。
- `pnpm build:web`：通过（exit 0，`2356 modules`，`web/dist/assets` 193 份 `<= 256`，`index-D3uS2OVt.css` 44,601 B / gzip 8,676 B 0 增长，首屏总 gzip 109,510 B `<= 170 kB`，于 `bcb6d3d3`，`cc1146a0` 无前端改动）。
- 单元测试（Windows PowerShell 5.1）：
  - `test/lifecycle.test.ts` + `test/module-switch.test.ts` + `test/architecture.test.ts` + `test/any-signal.test.ts` + `test/rollback-preview.test.ts`：**63/63 通过**（于 `cc1146a0`）。
  - `test/web-css.test.ts` + `test/workspace-nav.test.ts` + `test/lint-ts.test.ts` + `test/update-view.test.ts` + `test/read-token-form.test.ts`：全部通过（于 `bcb6d3d3`）。
  - `test/executor-modules.test.ts`（`--test-isolation=none`）：**21/21 通过**（于 `cc1146a0`）。
  - `test/service.test.ts`：13 通过 / 3 跳过（Linux 进程锁）/ 3 既有 Windows 目录 `fsyncSync EPERM`（`src/data-dir.ts:36`），新增 2 项开关集成测试全过（于 `cc1146a0`）。
  - `test/web.test.ts`：13/14 通过（仅第 51 行 Windows 非提权 `symlinkSync EPERM`）。
  - 全部 55 个 `web/test/**/*.test.mjs`：**465/465 通过**（于 `bcb6d3d3`）。
- 无头 Chromium 验收（1280×800 & 390×844，0 `pageerror` / 0 CSP / 0 横向溢出 / 0 内联 `style=`，于 `bcb6d3d3`）：9 套核心/重构页面套件（`analytics`、`apyx-vault-binding`、`asset`、`daily-report`、`funding-arb`、`loading`、`overview`、`replay`、`sidebar`）**46/46 通过**；`#/settings` 14 项模块开关交互（409 忙碌拦截 + 停用切换）双视口通过。
- `git diff --check 2686ae21..cc1146a0`：通过（exit 0）。

## 未运行

- Linux 环境全量 `pnpm test`、`test/service.test.ts` Linux 目录 `fsync` 与进程锁用例、`test/web.test.ts:51` 符号链接用例、`deploy/test-install.sh` 与 9 组 `platform-systemd` 真实 systemd 验收（待统一合入分支后由 Linux CI 覆盖）。
