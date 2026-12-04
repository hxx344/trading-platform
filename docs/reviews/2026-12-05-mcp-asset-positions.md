# 只读令牌与 MCP 开放资产账本实时持仓审查记录

- 日期：2026-12-05
- 分级：R3（扩展只读令牌路由白名单、脱敏投影边界，并允许只读令牌触发受限外部交易所只读持仓刷新与有界等待）
- 基线提交：`36e5545`（`v0.177.0`）
- 回滚版本：`v0.177.0`
- 目标版本：`v0.178.0`
- 设计参考：[mcp.md](../mcp.md)（第 9 节）、[asset.md](../asset.md)、[code-review.md](../code-review.md)

## 1. R3 变更前对齐四项

- **用户可见行为**：
  - 具备 `portfolio` 范围的只读接口令牌可访问 `GET /api/asset/positions`（支持 `schemaVersion=1`、`exchange`、`wait=0|1`，默认 `wait=1` 冷缓存/过期最多等待 12 秒）；其余所有 `/api/asset/*` GET/POST 路由一律保持 `403 read_only`。
  - 本机只读 MCP 服务端新增 `asset_positions` 工具（`scope: 'portfolio'`），支持 `exchange`、`wait`、`includeUnconfigured`、`includeCycle`，默认隐藏未配置交易所并列于 `unconfiguredExchanges`，超 90 KiB 预算时先省 `cycle` 再二分裁剪每 scope 持仓并输出完整合法 JSON。
  - 网页会话访问 `GET /api/asset/positions` 默认仍为 `wait=0` 并返回完整字段，行为零变化；设置页「只读接口令牌」文案同步更新。
- **影响面**：
  - 服务端：`src/asset/positions-catalog.ts`、`src/asset/positions-service.ts`、`src/asset/store.ts`、`src/asset/http.ts`、`src/read-token.ts`（不改 `src/control/`、`src/http.ts`、`src/read-redact.ts` 与 SQLite 库结构）。
  - 本机 MCP 与页面文案：`tools/mcp/readonly.ts`、`web/src/read-token-form.ts`、`web/src/ReadTokenSettings.tsx`。
  - 测试与文档：`test/asset-positions-service.test.ts`、`test/asset-positions-store.test.ts`、`test/read-token.test.ts`、`test/mcp-readonly.test.ts`、`docs/mcp.md`、`docs/asset.md`、本文件。
- **失败表现与回滚**：
  - 交易所延迟或挂起时最多等待 12 秒后优雅返回已完成 `live` scope 与仍在刷新的 `loading`/`stale` scope；客户端断连立即停止等待并释放令牌并发槽且不中止后台共享刷新（遵守 L206，手动定时器与事件解绑，无 `AbortSignal.any`）。
  - 权限校验与撤销复用 L209 授权世代隔离；单所过滤仍基于全量已配置账户计算驱逐保护集合，不误驱逐兄弟交易所缓存。
  - **回滚**：直接回退至 `v0.177.0`，无数据库或 `read-token.json` 迁移；旧版平台立即对 `/api/asset/positions` 恢复 `403 read_only`，本机检出旧版 `tools/mcp/readonly.ts` 即可移除 `asset_positions`。
- **本期不做（登记）**：不开放 `/api/asset/*` 其余接口；不等待耗时最长达 45 秒的 `cycle` 成交重放；不向令牌返回 `cycle.evidence`；不并入 `snapshot`；不提供绕过 TTL 的强制刷新参数。

## 2. 独立审查轮次

### 第 1 轮（两路独立只读子代理：安全与后端 + MCP/文案/文档）

- **安全与后端路**：P0 `0` / P1 `1` / P2 `2` / P3 `0`。
  - **P1**：`src/asset/positions-service.ts` 的 `readSnapshot` 与 `inactiveScopes` 仅对 Binance 期权与 `restoredUnder` 核查授权世代，同轮拒权（L209）后已完成的合约范围（Binance `um`/`pm-um`/`cm`/`pm-cm`、Bybit、OKX）在 `wait=1` 二次只读快照中仍返回 `status: 'live'`，并可能误判模式健康而隐藏对侧模式。
    - **状态：已修**。`inactiveScopes` 增加 `entry.positionGeneration?.permissionCurrent() !== false`；`readSnapshot` 的 `checkedViews` 覆盖全部带 `entry.positionGeneration` 的范围，期权与 `restoredUnder` 继续清空持仓，其余合约范围失权后将 `live`/`stale` 降级为 `status: 'error'` + `error: POSITIONS_FAILED` 并保留上次完整快照；补充正/反向顺序（`pm-um` 先落槽 `live` 后 `um` 触发 `-2015 -> apiRestrictions` 拒权）单测断言。
  - **P2-1**：`src/asset/http.ts` 未在路由层拒绝未知查询参数，会话端拼错参数会静默忽略。
    - **状态：已修**。增加 `POSITIONS_QUERY_KEYS` 白名单校验，未知查询参数返回 `400 { code: 'invalid_query', message: '不支持的仓位查询参数' }`，并在 `test/asset-positions-store.test.ts` 补齐会话端断言。
  - **P2-2**：`test/read-token.test.ts` 以固定 `setTimeout(30)` 等 `cycle` 存在空过风险，且缺少真实 HTTP 断连释放并发槽、令牌异常参数以及 `wait=1` 等待期凭据轮换/断开/切库测试。
    - **状态：已修**。改为确定性 `cycleDone` + 轮询并正向断言 `cycle.status === 'complete'`、`net === '118'`、`note` 脱敏及会话端保留 `evidence`；补齐令牌 HTTP 403/400 参数用例、真实 HTTP 双槽占满 429 后断连释放并发槽并记 `连接中断` 用例，以及 `test/asset-positions-service.test.ts` 等待期凭据轮换/断开/切库重导用例。
- **MCP/文案/文档路**：P0 `0` / P1 `0` / P2 `3` / P3 `1`。
  - **P2-1**：`tools/mcp/readonly.ts` `projectAssetPositionsView` 超 90 KiB 时未确认存在 `cycle` 即无条件标 `cycleOmittedForSize: true`，且该标记位于 `exchanges` 数组之后。
    - **状态：已修**。将 `cycleOmittedForSize` 移入 `buildAssetPositionsPayload` 置于 `exchanges` 之前，仅在 `opts.includeCycle && hasAnyCycle` 时输出。
  - **P2-2**：`test/mcp-readonly.test.ts` 缺少装配真实 `createAssetStore` 的端到端链路、HTTP 403/401/429/413 与 503/423 状态码透传及多档裁剪边界测试。
    - **状态：已修**。全部补齐；同步让 `optional` 同时按 `error.status`（`404 | 423 | 503`）与原正则判定。
  - **P2-3**：`docs/mcp.md` 第 4 节工具总览、第 6 节第 2 条与第 8.4 节 `portfolio` 范围漏注 `v0.178.0` 例外。
    - **状态：已修**。全部同步更新。
  - **P3-1**：`buildAssetPositionsPayload` 顺手剔除 `account.name` 做纵深防御，工具描述空仓判定补充「且无 `positionsTotal`」。
    - **状态：已修**。

### 第 2 轮（新开独立只读子代理，复核全部修复差异与文档）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `0` / P3 `0`）。
- 逐项确认第 1 轮全部 1 项 P1、5 项 P2、1 项 P3 均已闭环，L206/L207/L209 边界、路由与投影白名单、`optional` 副作用范围、测试真实性与文档一致性均满足 R3 合并门槛。

## 3. 验证记录

### 已运行（最终代码定稿后，Windows 本机）
- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过。
- 定向单测：`node --test --test-reporter=dot test/asset-positions-service.test.ts test/asset-positions-store.test.ts test/mcp-readonly.test.ts test/read-token-form.test.ts test/control-transport.test.ts test/architecture.test.ts` 全部通过。
- 只读令牌单测：`node --test --test-reporter=dot test/read-token.test.ts` 23/24 通过（含全部新增资产持仓脱敏投影、参数校验与 HTTP 断连用例；仅第 306 行既有 POSIX `0o600` 文件权限断言因 Windows 不支持权限位未通过，以 Linux CI 为准）。
- 静态门禁：确认 `src/` 新增代码零 `AbortSignal.any` 字面量，`git diff --check` 无空白或换行告警。

### 未在本机运行（交由 CI 或发布后实测）
- 全套 `pnpm test`、Linux 下的 `test/read-token.test.ts` POSIX `0o600` 权限用例及 `test/any-signal.test.ts`（交由分支与主线 GitHub Actions Ubuntu CI 完整验证）。
- 线上真实平台升级至 `v0.178.0` 后，经 Tailscale 从本机 MCP 客户端实测读取真实 Binance / 多交易所持仓（待正式发布与服务器更新后验证）。
