# Wave 1：TS 静态质量门禁与文档/实测账本治理

2026-12-18，R2。最终发布回滚基线：`v0.308.0`（变基对齐最新 `origin/main` `bbd38340`；首次集成基线为 `v0.307.1` / `c0fd899f`，原研发分叉基线为 `v0.306.0` / `4541b008`）。不涉及线上配置、数据库结构或发布包兼容风险，回滚仅需还原对应提交（移除 `.github/workflows/ci.yml` 的 `lint:ts` 步骤、`package.json` 脚本及新增脚本/测试/文档改动）。

## 范围与方法

- 独立只读审查：由 `verifier-ops` 按 `docs/code-review.md` D1–D7 对研发分支 `swarm-docs-lint-34bf835c` 差异区间 `4541b008..fd1df5e5` 做完整只读审查并实跑核验。
- 主工作树合入：先快进对齐 `origin/main`（`c0fd899f`，`v0.307.1`），再无冲突 cherry-pick 至 `516c331a`（合并区间 `c0fd899f..516c331a`），随后在主工作树完成联合复验。
- 改动文件（共 9 个，零触碰 `src/`、`web/src/`、`deploy/`、`tools/`）：
  - `.github/workflows/ci.yml`、`package.json`
  - `scripts/lint-ts.mjs`、`scripts/lint-ts.d.mts`、`scripts/test-durations.json`
  - `test/lint-ts.test.ts`
  - `docs/plan.md`、`docs/frontend.md`、`docs/live-results.md`

## 已核实项（D1–D7）

- **静态质量门禁与 CI 接线**：`scripts/lint-ts.mjs` 直接复用已安装的 TypeScript 5.9.3 Compiler API（零新增依赖），强拦截 `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`（覆盖块注释/JSX/EOF）、`as any`/`<any>`、新增显式 `any`、`debugger`、`.only(`/`{ only: true }`（含子测试 `t.test`）及生产 `console.log`/`debug`/`?.log`。
- **精确棘轮基线与安全边界**：`as unknown as`（63 文件 / 114 处）与遗留 `any`（2/2）均实行分文件 + 全局上限守卫，禁止跨文件偷渡且仅允许收紧不允许反弹；跳过符号链接，空目录与非法参数按 fail-closed 退出码 2；支持 `--report` 输出超大文件健康报告。CI 在 `check` 任务新增 `npm run lint:ts` 步骤，不增加并发槽位且兼容缓存跳过 `pnpm` 路径。
- **测试覆盖**：`test/lint-ts.test.ts` 覆盖拦截命中、字符串/注释放行、基线持平/下降/反弹/跨文件偷渡、CLI 退出码 0/1/2 及全仓扫描与配置契约，无空断言或 `.only`；`scripts/test-durations.json` 已登记。
- **文档与实测账本核验**：
  - `docs/plan.md`：现状表同步且 60/60 链接有效。
  - `docs/frontend.md`：23/23 链接有效，8 工作区 29 页与 `web/src/workspace-nav.ts` 及 `web/src/App.tsx` 模块开关 1:1 一致。
  - `docs/live-results.md`：4/4 链接与 103/103 提及的测试/脚本路径均存在；顶部新增《活跃待实测分级总览表》（54 项：P0 24 / P1 12 / P2 18）与《已下线归档待实测项（9 项）》，合计 63 项与下文标题一致且原始历史记录零删除。

## 发现与处置

- **P0 / P1 / P2**：均 0 项。
- **P3（非阻塞观察，已登记不改代码）**：
  1. `as (unknown)` 带括号类型包装未拆包。
  2. `prodDirs` 仅按 POSIX `/` 分隔符统计目录前缀。

## 已运行

- **独立审查复验（`swarm-docs-lint-34bf835c` / `fd1df5e5`）**：
  - `pnpm check`：0 报错。
  - `pnpm run lint:ts`：通过（生产文件 1109 个、测试文件 499 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 3.88s）；`--report --top 10` 退出 0。
  - `node --test --test-reporter=dot test/lint-ts.test.ts test/ci-workflow-guard.test.ts test/workspace-nav.test.ts`：19/19 通过。
- **主工作树合入后复验（`c0fd899f..516c331a`，含最新主线新增的 CrossEx RPI 与 CI 守卫测试）**：
  - `pnpm check`：0 报错（退出码 0）。
  - `pnpm run lint:ts`：通过（生产文件 1111 个、测试文件 500 个，0 违规，`as unknown as` 114/114，遗留 `any` 2/2，耗时 5934 ms）。
  - `node --test --test-reporter=dot test/lint-ts.test.ts test/ci-workflow-guard.test.ts test/workspace-nav.test.ts`：20/20 通过（退出码 0）。

## 未运行

- Linux GitHub Actions 完整 CI（本地 Windows PowerShell 5.1 环境，待主线推送后由 CI 自动执行）。
