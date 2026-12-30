# 开发质量与架构治理专项审查

2026-12-30，R3。以 `c92bcad1` 为集成基线。回退目标 [v0.424.2](https://github.com/hxx344/trading-platform/releases/tag/v0.424.2) 已核实为正式版，含 9 项附件。回退时撤回工具和规则增量，保留发布历史。无交易或数据迁移。

## 范围和方法

- 首审 `c92bcad1..5417301d`，固定差异由两路隔离的独立只读审查者分别核查候选与发布、架构与选测。覆盖 [开发规则](../../AGENTS.md)、[治理决策](../quality.md)、发布和审查文档、Claude 入口、package 脚本、质量周报工作流、源码契约、测试入口、故障回放和测试选择。核对 TypeScript 源码图与影响图时未发现已解析的服务端引用遗漏。
- 增量复审 `5417301d..69e549b4`，独立审查者只读检查本轮修改、直接调用方和测试。首审各项已闭环。第二次增量 `69e549b4..08f666d6` 补充 P2-5 的复查测试。独立增量复核确认二次查询和失败阻断保持有效，未遗留 P0、P1、P2。所有问题按根因去重，P0 为 0，首审 3 项 P1 和 4 项 P2。
- 候选与正式版共用仓库和引用核对。平台及敏感路径核对分流、安装参数与审查入口。共享测试同步检查原调用点及故障场景。未更改运行服务、交易写入、凭据、签名代码或主线 CI 作业。

## 首审问题和处置

| 编号 | 触发和影响 | 修复与回归 |
| --- | --- | --- |
| P1-1 | Git 多推送目标、快线读写分离或自动跟随标签，可能扩大推送范围 | `scripts/quality/preflight.ts:103–122` 核对唯一读写端，绑定提交与完整引用，禁止附带标签。候选和正式入口共用。隔离本地仓库验收见 `test/quality.test.ts:156` |
| P1-2 | 组件激活、鉴权、驼峰敏感文件和已登记的跨模块入口可能漏预验 | `scripts/quality/impact.ts:21–50` 对齐 CI 进程边界，纳入敏感目录与共享目标。预验入口核对独立审查。低风险声明和 R2/R3 反例见 `test/quality.test.ts:12` |
| P1-3 | 核验期间启动新的重跑，旧成功结论仍可能放行 | `scripts/quality/preflight.ts:63,75–81,142` 拒绝不可信轮次并在分页后复核。覆盖较新失败、缺项、跳过和仅重试失败作业，见 `test/quality.test.ts:128` |
| P2-1 | 候选夹带旧版本号 | `versionOnly` 同时核对主线、候选和目标，覆盖版本倒退 |
| P2-2 | 关联用例过多使故障组合被挤出优先集 | `select` 保留必测位置，70 个竞争文件验证首腿、执行器与 Maker |
| P2-3 | 相同片段出现在三个文件时少报一对 | `duplicates` 按文件两两去重，三文件回归通过，库内 62 对待核 |
| P2-4 | 同步登录修复后开发基线变化 | 已区分最初规划、实际基线和原始历史样本 |
| P2-5 | 二次查询条件缺少独立测试 | `verifySnapshot` 复查页后运行 ID、轮次、状态与结论，新增缺失和正常对照。`test/quality.test.ts:142–148` |

## 验收

- Windows 原生 `pnpm check` 通过 14 项架构和 3 项专项，包含 v0.420.0 只读投影反例。原热检查 6147、5865 ms，同步登录修复前同机改造后 5958、5485、5537 ms，差异分析 1818 ms。口径为直接运行 Node 脚本，热检查不含包管理器启动。样本仅用于检查明显退化。
- 功能基线 `pnpm quality:test` 所选 8 个文件通过，`pnpm lint:ts`、`pnpm build:web` 通过。用 `pnpm quality:plan --browser --base 48a5c7fe` 覆盖登录变更及关联页面，四文件、1280/390 共 26 项通过。复用不受增量影响的结果。
- 增量后 `node --test test/quality.test.ts` 10 项通过，`pnpm check`、`pnpm quality:report --json`、`git diff --check` 通过。实仓核验单改 control、DEX、跨模块共享目标走预验，CrossEx 历史展示文件走快线，执行器与 Maker 均选中交易故障。预验入口在审查记录缺失时实际拒绝。周报历史已用 GitHub Actions 实际运行核对。
- Linux 全量和浏览器分片由独立候选及正式主线 CI 验收。周报工作流加入主线后手动验证。未运行 WSL、真实交易所探针或服务器操作。

~~~quality
{
  "reviewed":"08f666d6dec8dbb5aa907b97fd1c7f2b40cc3c92",
  "findings":[
    {"id":"P1-1","severity":"P1","cause":"implicit-git-push-scope","file":"test/quality.test.ts","title":"快线和候选拒绝错仓和多个推送目标，启用 followTags 时也只发送指定引用"},
    {"id":"P1-2","severity":"P1","cause":"incomplete-impact-classification","file":"test/quality.test.ts","title":"普通单模块、跨模块、安装、共享与显式 R3 走对应路径，不能降级"},
    {"id":"P1-3","severity":"P1","cause":"stale-run-attempt","file":"test/quality.test.ts","title":"候选绑定仓库、工作流、分支、SHA、分片和实际成功步骤，不接受错参或较旧成功"}
  ]
}
~~~
