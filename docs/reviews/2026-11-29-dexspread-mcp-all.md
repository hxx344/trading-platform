# DEX 价差全量只读数据开放给 MCP 与零外网硬防护审查

2026-11-29，R3（涉及 `src/read-token.ts` 白名单扩充、`src/read-redact.ts` 脱敏规则与 `src/http.ts`/`src/dex/*` 转发约束）。独立审查基于 `a898d77`（`v0.122.0`），随后变基至 `9a7fe49`（`v0.123.0`，仅改 `monitor/` 无文件重叠），发布版本 `v0.124.0`，回滚版本 `v0.123.0`。范围涵盖：`src/dex/{protocol,server,host}.ts`、`src/http.ts`、`src/read-token.ts`、`src/read-redact.ts`、`src/varlighter/{engine,lead-streams,orders,live}.ts`、`tools/mcp/readonly.ts`、对应测试（`test/{read-token,mcp-readonly,dex-accounts,dex-lead,dex-service}.test.ts`）与文档（`docs/mcp.md`、`docs/dexspread.md`）。

两轮独立只读审查与处理结论：

| 轮次 | 级别 | 问题 | 处理 |
| --- | --- | --- | --- |
| 首轮·R3 独立审查 | P0 / P1 | 无 | 已核实鉴权边界、只读参数闭合、`lead` `noFetch` 防外网透传、`accountsView`/`downsampleCurve` 边界、`read-token` 范围拒绝与组件隔离均符合要求 |
| 首轮·R3 独立审查 | P2 | `src/read-redact.ts:81` 未包含 `halt`/`blocker`/`status` 诊断清洗，且 `src/varlighter/orders.ts` `scrub()` 与 `src/varlighter/live.ts:622` 报错路径未剥离 URL/IP | 已修：`read-redact.ts:81` 扩展 `halt`/`blocker`/`status`；`orders.ts` `scrub()` 接入 `redactClientAddresses(redactDiagnostic(...))`；`live.ts:622` 改经 `scrub()` 脱敏后再进入 `halt`/`blocker` |
| 首轮·R3 独立审查 | P2 | `test/read-token.test.ts` 缺真实 `openVarLighter` 挂载下 `accounts?live=1` 与 `samples` 零外网端到端及 `status`/`halt`/`blocker` 脱敏断言；`test/dex-accounts.test.ts` 缺非空 `liveTrades` 切换及 `venues[].summary` 不变性断言 | 已修：两处测试均已补全，覆盖 `status`/`halt`/`blocker` 清洗、真实引擎下 `lead`/`accounts?live=1`/`samples` 零 `fetchCalls`、非空 `liveTrades` 与 `venues[].summary` 不变性 |
| 首轮·R3 独立审查 | P2 | `docs/dexspread.md` 引用的本审查记录尚不存在 | 已修：建立本审查记录并与实际验证保持一致 |
| 二轮·R3 增量复审 | P0 / P1 / P2 | 无 | 全部闭环（3 项 P2 验证闭合；`orders.ts` 导入 `redact-diagnostic.ts` 与 `scrub()` 顺序、`status` 纳入清洗均确认无隔离越界、无截断泄露与无枚举误伤） |
| 二轮·R3 增量复审 | P3 | `test/dex-orders.test.ts:33-41`、`test/dex-live.test.ts:748` 尚未对 `scrub()` 与 `live.ts:622` 单独直接喂入 URL/IP（已由 `read-token.test.ts` 端到端与 `redactDiagnostic` 覆盖） | 登记为 P3，不阻塞本次合并 |

- **已运行**：`pnpm check`、`pnpm build:web`、`node deploy/component-digests.mjs .`（执行面零导入 `src/varlighter/*`，已清理临时 `.control-sha256` 等文件）、定向测试（`test/dex-accounts.test.ts`、`test/dex-lead.test.ts`、`test/dex-service.test.ts`、`test/dex-orders.test.ts`、`test/dex-live.test.ts`、`test/dex-order-bench.test.ts`、`test/mcp-readonly.test.ts`、`test/varlighter.test.ts` 共 207 项全通过，其中 `test/dex-service.test.ts` 3 项 POSIX 用例按平台跳过；`test/read-token.test.ts` 19/20 非 POSIX 用例全通过，Windows NTFS 下 `test/read-token.test.ts:261` `0o600` 权限检查报错 `438 !== 384`）。
- **未运行**：Linux 全套 `pnpm test`、POSIX 权限与文件锁用例及 7 组 `systemd` 验收（交由分支与主线 GitHub Actions Ubuntu CI 执行）；真实公网交易所接口与 Tailscale 拆分拓扑实测。
