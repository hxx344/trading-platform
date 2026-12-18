# Wave 4：Apyx 执行引擎与循环贷金库操作台结构拆分（w4-split-apyx）

2026-12-18，R3（纯结构拆分，零交易语义变更）。回滚基线：**`v0.312.0`**（`2686ae21`）。本批仅拆分 `src/apyx/flash-loop-engine.ts`、`src/apyx/exec-engine.ts` 与 `web/src/ApyxLoopVaultPanel.tsx`，同步消除 `verifyWsMainnetChainId` 中 1 处遗留 `as unknown as` 并补充静态守护测试；未触碰 `src/service/**`、`scripts/lint-ts.mjs`、非 Apyx `web/src/**`、`package.json`、CSS 样式、SQLite 表结构（`APYX_EXEC_SCHEMA_VERSION = 2`、`FLASH_LOOP_SCHEMA_VERSION = 1`）、合约字节码或安装脚本。回退至 `v0.312.0` 零数据迁移、完全无损。详见 [docs/apyx.md](../apyx.md) 第 28 节。

## 范围与方法

- 独立只读审查：由 `w4-verifier-apyx` 按 [docs/code-review.md](../code-review.md) D1–D7、[docs/apyx.md](../apyx.md)、[docs/frontend.md](../frontend.md) 及 [LESSONS.md](../../LESSONS.md)（L205、L206、L207、L212、L213、L216、L217、L218、L219、L220、L221、L222、L223、L224、L225）对研发工作树 `swarm-w4-split-apyx-2d88e91d` 执行两轮零信任审查：
  - 首轮深审（`2686ae21..94af445f`，`R1_SHA = 94af445f`）：通过 TypeScript AST/Token 逐方法对比、TS TypeChecker 全量导出签名核对、模块依赖 DAG 校验、打包产物核查及全量单测 + 无头 Chromium 实跑，检出 **P0 = 0、P1 = 0、P2 = 2**（#129）。
  - 增量复审（`94af445f..ce87b250`，`FIX1_SHA = ce87b250`）：核对两项 P2 闭环及守护测试，确认 **P0 = 0、P1 = 0、P2 = 0** 放行。
- 实际改动文件（`git diff --name-only 2686ae21..ce87b250`，共 35 个）：
  - 修改（7 个）：`src/apyx/flash-loop-engine.ts`（13,583 → 874 行）、`src/apyx/exec-engine.ts`（9,649 → 740 行）、`web/src/ApyxLoopVaultPanel.tsx`（3,976 → 103 行）、`docs/apyx.md`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx-vault-deploy.test.ts`。
  - 新增（28 个）：`src/apyx/flash-loop/{types,receipt-events,hedger,context,wallet-rpc,pricing-gates,open-loop,exit-keeper,reconcile-tx,settlement,lifecycle,views-resume}.ts`（12 个）、`src/apyx/exec/{types,context,wallet-ops,vault-tx,recovery-risk,cow-reconcile,cow-orders,lifecycle,views-resume}.ts`（9 个）、`web/src/apyx-loop/{shared.tsx,FlashLoopBindSection.tsx,useFlashLoopConsole.ts,PinIdentitySection.tsx,QuickOpsSection.tsx,AdvancedOwnerSection.tsx,FlashLoopOwnerConsole.tsx}`（7 个）。

## 审查结论与 P2 闭环

- **语义与导出等价**：
  - `src/apyx/flash-loop-engine.ts`：23 个导出符号（7 运行时 + 16 类型）与 `ApyxFlashLoopEngine`（36 公有成员）/`FlashLoopStrcHedger`（19 公有成员）签名 100% 一致；151 个方法仅 `verifyWsMainnetChainId` 存在 1 处有意类型守卫替换（`isWebSocketConstructor(Reflect.get(globalThis, 'WebSocket'))` 消除原 `as unknown as`），其余 0 语义差异；`buildHost()` 105 getter / 66 setter / 127 方法委托与原实例状态实时同步。
  - `src/apyx/exec-engine.ts`：18 个导出符号（10 运行时 + 8 类型）与 `ApyxExecEngine`（40 公有成员）签名 100% 一致；84 项顶层声明与 151 个方法 0 语义差异；`buildHost()` 实时绑定无遗漏。
  - `web/src/ApyxLoopVaultPanel.tsx`：原路径唯一导出不变，静态导入 `web/src/apyx-loop/*` 保持既有 `lazy()` 分块边界（`apyx-flash-loop-intent` 与 `ApyxVaultDeployPanel` 维持独立懒加载），全部 Hook 语句与 JSX 0 语义差异，0 内联 `style=`、0 CSP 违规、0 旧合约标识残留。
  - 依赖层级：严格三层无环 DAG，0 顶层可变 `let` 共享状态，0 `AbortSignal.any(`。

| 等级与编号 | 发现位置与问题 | 修复与验证（`94af445f..ce87b250`） |
| --- | --- | --- |
| P2-1 | `src/apyx/flash-loop/context.ts:6` 使用值导入 `import { estimateAccruedMorphoDebt } from '../flash-loop-math.ts'`，与文件头零运行时依赖声明及 `docs/apyx.md`「仅 `import type`」契约不符 | 改为 `import type { estimateAccruedMorphoDebt }`，并在 `test/apyx-flash-loop-infra.test.ts` 新增 `readDependencies` 静态守护断言两份 `context.ts` 零运行时与动态导入 |
| P2-2 | `docs/apyx.md` §28.2 映射表 30 个文件行数滞后（如 `reconcile-tx.ts` 记为 1,999 行，实为 2,024 行） | 按最终提交精确换行行数全量同步 §28.2 映射表，不引入额外 R3 代码扰动 |

## 已运行

- `pnpm check`：通过（exit 0，于 `ce87b250` 复验）。
- `pnpm run lint:ts --report`：通过（exit 0，扫描生产 1,200 / 测试 518，0 违规，`as unknown as 113/114`，确认 `src/apyx/flash-loop-engine.ts 1 -> 0` 可收紧，遗留 `explicit any 2/2`，于 `ce87b250` 复验）。
- `pnpm build:web`：通过（exit 0，`2363 modules`，`web/dist/assets` 193 份 `<= 256`，`index-D3uS2OVt.css` 44,601 B / gzip 8,676 B 0 增长，首屏入口 gzip 108,928 B `<= 170 kB`，于 `94af445f` 实跑，`ce87b250` 未改动前端文件）。
- 后端与前端单元测试（Windows PowerShell 5.1）：
  - `node --test test/apyx-flash-loop-engine.test.ts test/apyx-exec-regressions.test.ts test/apyx-exec.test.ts test/apyx-exec-vault.test.ts test/apyx-exec-cow-positions.test.ts`：**286/286 通过**（于 `94af445f`）。
  - 其余 18 个 `test/apyx*.test.ts` + `test/architecture.test.ts` + `test/any-signal.test.ts` + `test/web-css.test.ts` + `test/web.test.ts`：**325/326 通过**（仅 `test/web.test.ts:51` 在 Windows 非提权环境触发 `symlinkSync EPERM`，其余 12/13 及全部 23 个 Apyx/架构/L206/CSS 测试全过，于 `94af445f`）。
  - `node --test test/architecture.test.ts test/apyx-flash-loop-infra.test.ts`：**58/58 通过**（于 `ce87b250` 复验）。
- 无头 Chromium 浏览器验收：`node --test web/browser/apyx-vault-binding.test.mjs web/browser/apyx-vault-deploy.test.mjs web/browser/loading.test.mjs`：**10/10 通过**（1280×800 与 390×844 双视口 0 控制台/CSP 错、0 横向溢出，于 `94af445f`）。
- `git diff --check 2686ae21..ce87b250`：通过（exit 0）。

## 未运行

- Linux 环境全量 `pnpm test`、`test/web.test.ts:51` 符号链接用例、`deploy/test-install.sh` / `platform-systemd` 验收、真实以太坊主网 RPC 与真实 Binance 实盘账户接口（待统一合入分支后由 Linux CI 覆盖）。
