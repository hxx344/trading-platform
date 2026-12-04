# 只读 MCP 全量数据扩容与访问提速轻量化审查记录

- 日期：2026-12-05
- 分级：R3（扩展只读令牌路由白名单、补充打码字段、调整限流与并发上限、新增弱 `ETag`/`304` 条件请求与控制面请求头转发）
- 基线提交：`76d678a`（`v0.178.0`）
- 回滚版本：`v0.178.0`
- 目标版本：`v0.179.0`
- 设计参考：[mcp.md](../mcp.md)（第 10 节）、[var-screener.md](../var-screener.md)、[code-review.md](../code-review.md)

## 1. R3 变更前对齐四项

- **用户可见行为**：
  - 本机只读 MCP 新增 `var_screener`（覆盖 Var 标的筛选 5 个视图：概览、全量服务端筛选排序与回本、单标全 11 外所+三档原始报价详查、历史资费稳定度、15m 桶曲线）与 `perpetual_monitor`（覆盖合约价差监控 9 个非 SSE 视图与链上折价后台榜单）。
  - 扩展 `platform_status`（`shell`/`feishu_alerts`/`job`/`all`/`compact`）、`aster_pair`（`balances`/`unwind`）、`oil_hynix`（`market`）、`market_quotes`（`funding`/`candles`）、`module_state`（新增 `native_spread`/`fundingbook`/`mev`，补齐 `options` 的 `rfq`/`market`、`ondo` 的 `rewards`、`crossex` 的 `history=0`）、`news`（`limit`）、`varlighter`（`state` 的 `activeOnly`）、`snapshot`（新增 `market.var_screener`/`market.perpetual` 组与 `compact` 模式）。
  - 平台只读令牌接口支持弱 `ETag`/`304`（0 字节、跳过 gzip）、4 KiB gzip 阈值、单令牌 120 次/分与 4 并发（全局 8 并发），`/api/read-token/self` 新增 `limits`；MCP 侧内置自适应并发、在途 Promise 去重、有界 LRU `ETag` 缓存、`tools/list` 描述瘦身（16 工具总计 14,131 B，全量补齐只读 `annotations`）。
  - 设置页「只读接口令牌」范围说明文案同步更新；未生成令牌时平台行为与 `v0.178.0` 一致，不改动 `read-token.json` 格式（仍为 `version: 2`）与 `OBSERVER_PROTOCOL = 1`。
- **影响面**：
  - 平台后端：`src/var-screener/{analytics,model,view}.ts`、`src/service/{observer-http,observer-modules}.ts`、`src/monitor/http.ts`、`src/read-view.ts`、`src/read-redact.ts`、`src/read-token.ts`、`src/http.ts`、`src/control/main.ts`。
  - 前端：`web/src/var-screener.ts`（改为复用共享 `analytics.ts`）、`web/src/read-token-form.ts`。
  - 本机 MCP（不进发布包）：`tools/mcp/{readonly,snapshot,var-screener}.ts`。
  - 测试与文档：`test/read-token.test.ts`、`test/control-transport.test.ts`、`test/var-screener.test.ts`、`test/mcp-readonly.test.ts`、`docs/mcp.md`、`docs/var-screener.md`、本文件。
- **失败表现与回滚**：
  - 所有新增白名单路由均经核实为纯本地内存/SQLite 读取且在测试中锁死 0 外网请求与敏感字段打码；拆分模式旧更新内部交接（`CONTROL_HEADER=1`）显式跳过压缩与 `ETag`/`304`。
  - 新版 MCP 连旧版服务端时：`/api/read-token/self` 缺 `limits` 自动维持 2 并发，`var_screener` 遇旧服 403/404 自动降级到 `/api/var-screener?compact=1`，`platform_status(view='all')` 对旧服缺少的 `/api/shell`、`/api/feishu-alerts` 降级为 `{ unavailable }`。
  - **回滚**：执行 `sudo bash install.sh --version v0.178.0` 直接回退至 **`v0.178.0`**，无需数据库或 `read-token.json` 迁移，已有 v2 令牌照常可用。
- **本期不做（登记）**：除第 9 节已开放的 `GET /api/asset/positions` 外，其余 `/api/asset/*` 继续拒绝 403；一切 POST/PUT、SSE 及触发外部交易所/RPC 查询的 GET（`observe`、`native-spread/details`、`crossex/{instruments,market}`、`crossex/state?funding=1`、`ondo/rewards/book`、`monitor/*/exchanges/*`、`perpetual/{fx,chain-arb,chain-arb-scan}`、会话与凭据路由）继续拒绝 403。

## 2. 独立审查轮次

### 第 1 轮（独立只读 R3 审查子代理）

- 结果：P0 `0` / P1 `4` / P2 `4` / P3 `1`。
- **P1-1**：`tools/mcp/readonly.ts` 的 `aster_pair(view='unwind')` 未要求必传 `pairId`，导致请求后端 `/api/aster/unwind/state` 始终报参数错误。
  - **状态：已修**。校验并附带 `?pairId=`，补齐单测。
- **P1-2**：`projectVarLighterState` 误按 `raw.pairs` 筛选活跃项，真实后端字段为 `raw.rows`。
  - **状态：已修**。改为筛选 `raw.rows`（保留 `enabled`/`arb`/`position` 项）并标注 `rowsTotal`/`rowsOmitted`。
- **P1-3**：`projectCandles` 未将 `data` 置于候选数组字段首位，漏掉 `oil`/`goldoil`/`anthropic` K 线降采样。
  - **状态：已修**。优先匹配 `data` 与 `rows` 并补充油/海力士双契约单测。
- **P1-4**：`module_state(module='options', view='market')` 未将 `expiry` 限制为 13 位毫秒时间戳且裁剪 `raw.options` 而非真实字段 `raw.rows`。
  - **状态：已修**。收紧为 `/^\d{13}$/` 并按 90 KiB 预算裁剪 `raw.rows`。
- **P2-1**：`src/http.ts` 对拆分模式旧更新交接（`CONTROL_HEADER=1`）执行 gzip 与 `ETag`/`304`，导致控制面 `readLegacyJob` 无法解析。
  - **状态：已修**。命中 `CONTROL_HEADER=1` 时跳过 gzip 与 `ETag`/`304`，并补齐单测。
- **P2-2**：`src/service/observer-http.ts` 与 `src/var-screener/view.ts` 对 `symbol` 未先规范化（如 `BTC-PERP`），导致漏附 `listingDetail` 三档报价且忽略组合筛选。
  - **状态：已修**。统一 `normalizeSymbol` 并保留组合过滤。
- **P2-3**：`projectFundingBookState` 与 `projectChainArb` 预算裁剪未完整处理双数组及 `*Returned` 计数。
  - **状态：已修**。补齐 `rows`+`history` 双维预算裁剪与真实返回计数。
- **P2-4**：`docs/mcp.md` 内部表述不一致、`src/read-token.ts` 注释路径错误、`tools/mcp/var-screener.ts` 的 `limit.minimum` 约束误差。
  - **状态：已修**。全部同步修正。
- **P3-1**：`perpetual_monitor(view='funding_ranking')` 细节与前置校验清理，已在第 2 轮一并闭环。

### 第 2 轮（新开独立只读 R3 复审子代理）

- 结果：P0 `0` / P1 `1` / P2 `1` / P3 `0`。
- **P1**：`projectFundingBookState` 裁剪 `rounds` 时未先从 `rest` 剥离大体积 `legs`，导致 `legs` 超 90 KiB 时把 `rounds` 误裁为空数组，丢失 `roundId` 钻取入口。
  - **状态：已修**。先解构 `{ rounds, legs, ...rest }`，按配额保留 `rounds` 摘要再裁剪 `legs`，补充针对性单测。
- **P2**：`platform_status(view='all')` 连接旧版平台时 `/api/shell` 与 `/api/feishu-alerts` 返回 `403 read_only` 导致整次失败；`perpetual_monitor(view='funding_ranking')` 的 `limit` 校验滞后于 HTTP 请求。
  - **状态：已修**。`optionalMeta` 兼容 `403 read_only` 降级为 `{ unavailable }`，`limit` 校验前置到发请求前，均补单测。

### 第 3 轮（新开独立只读 R3 终审子代理）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `0` / P3 `0`）。
- 逐项核对第 1、2 轮全部缺陷闭环、白名单 0 外网边界、`read-redact.ts` 字段表不误伤告警 `operator`、`ETag`/`304` 位于打码与 413 之后及拆分模式交接豁免、全部单测与文档一致，满足 R3 合并门槛。

### 变基对齐 `v0.178.0`（`76d678a`）

- 无损合并第 9 节 `GET /api/asset/positions` 与 `asset_positions` MCP 工具；为 `asset_positions` 补齐 `annotations: READONLY_ANNOTATIONS` 并按统一规范压缩工具描述（完整保留交易所范围、`exchange`/`wait`、空仓 `status=live` 判定与不开放其余资产接口说明）；将 `v0.178.0` 断连并发槽测试改为引用 `READ_TOKEN_CONCURRENT`（4）。

## 3. 验证记录

### 已运行（变基定稿后，Windows 本机）
- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过。
- 关联单测：`test/asset-positions-service.test.ts`、`test/asset-positions-store.test.ts`、`test/control-transport.test.ts`、`test/var-screener.test.ts`、`test/var-screener-page.test.ts`、`test/mcp-readonly.test.ts`、`test/read-token-form.test.ts`、`test/read-view.test.ts`、`test/monitor-perpetual.test.ts`、`test/monitor-shared-reads.test.ts`、`test/architecture.test.ts`、`web/test/api.test.mjs` 全部通过。
- 只读令牌单测：`test/read-token.test.ts` 27/28 通过（仅既有 POSIX `0o600` 文件权限断言因 Windows 不支持权限位未通过，以 Linux CI 为准）。
- 静态与指标检查：`git diff --check origin/main..HEAD` 无告警；`tools/list` 16 工具总计 `14,131 B`；`node deploy/component-digests.mjs .` 通过（临时 `.sha256` 已清理）。

### 未在本机运行（交由 CI 或发布后实测）
- 全套 `pnpm test`、Linux 下 `test/read-token.test.ts` 的 POSIX `0o600` 权限用例、安装与真实 systemd 验收（交由分支与主线 GitHub Actions Ubuntu CI 完整验证）。
- 线上平台升级至 `v0.179.0` 后，经 Tailscale 从本机 MCP 客户端实测 `var_screener`、`perpetual_monitor` 与 `ETag`/`304`（待正式发布与服务器更新后验证）。
