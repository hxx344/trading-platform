---
name: release
description: 合入 main 并按项目流程发布正式版。用户说“发布”“发版”“合入并发布”“推到 main”或输入 /release 时使用。
argument-hint: "[版本号，如 v0.82.0；或一句发布摘要]"
---

# 合入与发布

参数为 `$ARGUMENTS`，可留空，也可指定版本或摘要。用户明确只合入时按其范围执行。

1. 读 [项目规则](../../../AGENTS.md)、[审查标准第 6 节](../../../docs/code-review.md#6-流程) 和 [共用发布流程](../../../docs/release.md)，按整个待推区间选择交付方式。仅纯文档时自审后直接推主线，核实远端并同步主工作树后结束，不升版。
2. 先核对审查和验证证据。仅在 [合入前预验](../../../docs/release.md#合入前预验) 规定的场景使用独立非主线分支。用 `pnpm quality:preflight --dispatch` 分流，完成后用 `pnpm quality:preflight` 核验。禁止预推 main。版本提交登记紧急修复标记，正式发布使用 `pnpm quality:publish`。
3. 用户明确只合入时按共用流程推主线并核实后结束。正常发版按共用流程 [原子推送](../../../docs/release.md#版本与原子推送) 并 [核实交付](../../../docs/release.md#核实交付)。失败按 [CI 与验收](../../../docs/ci.md) 恢复。一路跟进到可核实的结果，不重复询问授权，不操作服务器。
