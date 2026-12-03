# 只读 MCP 自适应套利视图、xyz 场所校验、实盘裁剪与诊断脱敏补全审查

2026-12-03，R3（补齐本地只读 MCP 对 DEX 自适应套利的完整只读支持并修正一处只读令牌服务端诊断脱敏缺口：在 `tools/mcp/readonly.ts` 接入 `view=arb` 与 `view=arb_history`、复用 `VENUE_IDS` 与 `upgradeKey` 放行 `xyz` 场所并统一拦截同场所/非法乘数配对键、在客户端裁剪 `view=live` 已平仓明细并优先保留被截窗外最新已成交记录至 `tradedMore` 以解决超 100 KiB 截断；同步在 `src/read-redact.ts` 将 `[a-z]*halt`、`[a-z]*reason` 及诊断数组字段 `[a-z]*reasons` 等纳入 URL/IP/客户端地址脱敏，覆盖 `ArbView.liveHalt`、`AdaptiveSnapshot.blockedReason` 与 `AdaptiveSnapshot.reasons`）。基线 `2b22c14`（`v0.159.2`），目标发布 `v0.160.0`，回滚版本 `v0.159.2`（不改 SQLite 库结构、配置格式与鉴权令牌结构，且 `tools/mcp/readonly.ts` 仍以零查询参数访问 `/api/varlighter/live` 与 `/api/varlighter/arb` 以兼容既有服务，可直接回退至 `v0.159.2`）。

## 1. R3 变更前对齐四项

- **用户可见行为**：
  - `varlighter` MCP 工具新增 `view=arb`（默认返回已选/有持仓/有发单候选并省略 `spark`，支持按 `symbol` 单看含 `spark` 或 `includeCatalog=true` 展开全量候选）与 `view=arb_history`（因果演化历史与构成拆解，`hours` `1–168`、`points` `0–360` 默认 `0`）。
  - `varlighter` 与 `varlighter_backtest` 放行 `xyz` 场所配对键（如 `xyz:SKHX|entropy:SKHX`），并复用 `upgradeKey` 拦截同场所及非法乘数键。
  - `varlighter` 的 `view=live` 新增 `trades`（`0–100` 默认 `15`），省略已平仓条目重复的 `a.market`/`b.market` 并将 `positions`、`marks`、`totals`、`outcomes`、`breakdown` 排在数组之前，不再触发 100 KiB 截断。
  - 只读令牌应答中的 `liveHalt`、`blockedReason` 与 `reasons` 等诊断文本与数组字段会对 URL、IP 及客户端地址做诊断脱敏。
- **影响面**：
  - 本地 MCP 客户端：`tools/mcp/readonly.ts`（引入 `src/varlighter/model.ts` 纯规则与 `VENUE_IDS`/`upgradeKey`，仍为 Node 24 原生直跑、零三方包依赖）。
  - 服务端脱敏层：`src/read-redact.ts`（扩展诊断字段与诊断数组字段正则，不影响 `IDENTIFIER_FIELDS`、`read-token.ts` 路由白名单及会话访问）。
  - 单测与文档：`test/mcp-readonly.test.ts`、`test/read-token.test.ts`、[mcp.md](../mcp.md) 与本审查记录。
- **失败时会怎样、怎么回滚**：
  - 若 `src/read-redact.ts` 诊断数组/字段正则命中非预期字符串，`redactDiagnostic`/`redactClientAddresses` 仅清理协议 URL、`vr-token` 与合法 IPv4/IPv6，不替换常规枚举和数字；已以 `closeReason: 'revert'` 与 `'正常统计'` 回归断言锁定。
  - 回退 `v0.159.2` 只需线上切换服务版本或本地检出旧版 `tools/mcp/readonly.ts`，无库迁移或配置文件回退成本。
- **本期不做、需要单独登记的事项**：
  - 不开放写操作（`POST /api/varlighter/arb/config`、`POST /api/varlighter/arb/backtest` 等仍被白名单拒绝 403）。
  - 不修改 `src/read-token.ts` `READ_TOKEN_ROUTES` 查询参数列表，保持对既有服务的向后兼容。

## 2. 两轮独立只读审查与处置

两轮均由隔离上下文的只读 `research` 子代理对照 [code-review.md](../code-review.md) 与 [LESSONS.md](../../LESSONS.md) 执行；第 2 轮确认第 1 轮全部 `0 P0 / 1 P1 / 2 P2 / 2 P3` 已闭环，得出 **`0 P0 / 0 P1 / 0 P2 / 2 P3`** 并通过合并门槛；第 2 轮附带的 2 项局部可读性 `P3` 亦已一并采纳优化并重跑验证。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P1 | `tools/mcp/readonly.ts` `projectLiveView` 裁剪 `rawTrades` 后仅从 `rawMore` 补足 `tradedMore`，导致位于 `rawTrades.slice(tradesLimit)` 中被截出的最新已成交记录静默丢失或无 `rawMore` 时 `tradedMore` 为空 | **已修**：先提取 `overflowFilled = tradesLimit === 0 ? [] : rawTrades.slice(tradesLimit).filter(isFilledLiveTrade)` 按时间新旧拼接在 `rawMore` 之前再按 `moreBudget` 裁剪，`includeMore` 兼顾 `hasMore \|\| overflowFilled.length > 0`；在 `test/mcp-readonly.test.ts` 增补精确 ID（`t-20..t-34`）与 `tradedMore: undefined`/`[]` 用例锁定 |
| R1 P2-1 | `src/read-redact.ts` 未覆盖诊断数组字段（如 `AdaptiveSnapshot.reasons`）的 URL/IP 诊断脱敏 | **已修**：新增诊断数组正则（`[a-z]*reasons`、`[a-z]*errors`、`[a-z]*problems`、`messages`、`notes`、`blockers`）对字符串元素做 `cleanDiagnostic`，并在 `test/read-token.test.ts` 的 `createRedactor` 与 `/api/varlighter/arb` 用例补充断言 |
| R1 P2-2 | `test/mcp-readonly.test.ts` 与 `test/read-token.test.ts` 缺少 `projectArbView` 部分边界及真实 `openVarLighter` 引擎端到端验证 | **已修**：补充 `openClips > 0`、`filledCount > 0`、`candidates: []`、旧写法 `rh:AAPL` 规范化过滤、`openVarLighter` 下 `xyz:NVDA\|entropy:NVDA` 的 `arb`/`arb_history`/`live`/非双实时流 `400` 端到端测试及 `read-token.test.ts` 零外网断言 |
| R1 P3 (2 项) | `PAIR_KEY` 与 `VARLIGHTER_SYMBOL_PATTERN` 正则体重复且未按 `upgradeKey` 拒绝同场所/非法乘数；`isActiveArbCandidate` 未兼顾 `filledCount`/`trades`；`order_bench` 描述需标明三场所 | **已修**：抽取 `PAIR_KEY_BODY` 共用常量与 `isValidPairKey` 校验、`isActiveArbCandidate` 补齐 `filledCount`/`trades` 判定、同步修正工具描述与 [mcp.md](../mcp.md) |
| R2 P3 (2 项) | `cleanDiagnostic` 箭头函数位于对象键循环体内；`arb_history` 缺少/非法 `symbol` 提示语沿用了含 `var:` 腿的示例 | **已采纳**：将 `cleanDiagnostic` 与诊断正则提升至 `src/read-redact.ts` 模块顶层；为 `view === 'arb_history'` 单独给出双实时流示例提示，修改后已重跑全部检查 |

## 3. 核查确认无误的核心边界

- **只读令牌脱敏边界**：`DIAGNOSTIC_FIELD` 与 `DIAGNOSTIC_LIST_FIELD` 仅对明确诊断名称做 URL/`vr-token`/IP 脱敏且与 `IDENTIFIER_FIELDS` 无交集；嵌套对象元素照常经 `walk` 递归；常规枚举（`closeReason: 'revert'`、`status: 'ok'`）与配对键不受影响。
- **向后兼容与模块边界**：`/api/varlighter/live` 与 `/api/varlighter/arb` 均无查询参数发出，兼容 `v0.159.2` 白名单；`tools/mcp/readonly.ts` 仅在顶层引入零外部依赖的 `src/varlighter/model.ts`，满足 Node 24 直接加载与 `test/architecture.test.ts` 检查。

## 4. 已运行与未运行

### 已运行（最终代码定稿后）
- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）：通过（0 错误）。
- `pnpm build:web`：通过。
- `node -e "import('./tools/mcp/readonly.ts').then(m => console.log('TOOLS:', m.TOOLS.length))"`：通过（`TOOLS: 13`）。
- `node --test --test-reporter=dot test/mcp-readonly.test.ts test/architecture.test.ts test/varlighter-local.test.ts`：全部通过（共 36/36：19 + 5 + 12）。
- `node --test --test-reporter=dot test/read-token.test.ts`：21/22 通过（仅第 271 行 Windows NTFS 下既有 POSIX `0o600` 权限断言 `438 !== 384` 按平台预期失败）。
- GitHub Actions 分支 CI（`ci.yml` on `mcp_adaptive_arbitrage`）：推送分支后等待全量通过，用于验证 Ubuntu 环境下包含 `0o600` 权限检查在内的完整套件。

### 未运行
- 本机完整 `pnpm test`、Linux `install.sh` / `systemd` 服务迁移验收（转由 GitHub Actions Ubuntu CI 验证）。
- 线上真实平台使用只读令牌经 MCP 客户端端到端调用新版 `view=arb` 与 `view=arb_history`（待发布与客户端重载后实测）。
