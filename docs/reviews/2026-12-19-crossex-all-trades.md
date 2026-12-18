# CrossEx 账户记录「全部成交」与多页翻页

2026-12-19，R3。回滚版本为 **`v0.327.0`**（基线 `1ac4d095`，无 SQLite DDL 或配置迁移，直接回退即可）。

## 范围与审查

- **提交区间与文件**：
  - 实际代码区间：`1ac4d095..78f66a71`，其中功能基线 `1ac4d095..267d37a5`（16 个文件），首审修复 `267d37a5..30fbd3a3`（5 个文件），复审 P2 修复 `30fbd3a3..78f66a71`（3 个文件），外加本审查记录提交。
  - 涉及文件：`docs/crossex.md`、`src/crossex/{types,client,history,service,module}.ts`、`web/src/crossex/{CrossExAllTrades.tsx,CrossExAccount.tsx,CrossExPage.tsx,crossex-form.ts,crossex.css}`、`test/crossex-{client,history,execution}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs` 与本审查记录。
- **方案边界**：在 `#/crossex`「账户记录 · KORU」新增第 4 个按需加载标签「全部成交」（不接入 2 秒状态轮询），经受锁 `client()` 的 `historyPage`（不传 `watch`）按 Gate / Binance / OKX × 委托 / 成交共 6 条流有界分页拉取；新增仅限登录会话的 `GET /api/crossex/history`（未加入 `src/read-token.ts`）；原有「当前挂单」「近期委托」「近期成交」行为不变。
- **独立只读审查与复审**：
  1. **首轮 R3 独立只读审查**（隔离作者上下文，审查 `origin/main..267d37a5`）：结论 **暂不可合入**，**0 P0、2 P1、5 P2、3 P3**（另列 1 组实盘待核实项）。问题在 `30fbd3a3` 集中修复（P3-9 中整页丢弃策略按设计登记保留）。
  2. **第二轮独立只读增量复审**（新开隔离只读子代理，仅审查 `267d37a5..30fbd3a3` 与闭环清单）：确认首审 10 项全部闭环、**0 P0、0 P1**、无须升级深审；同时发现 1 个新 **P2**（`loadMore` 零请求命中终态上限误抛 502）与 2 个低风险 **P3** 备注（P3-A/P3-B）。该 P2 已在 `78f66a71` 用单行条件收紧并补回归测试，作者完成轻量核对。

## 发现与处置

| 级别与编号 | 触发与风险 | 修复与验证 |
| --- | --- | --- |
| 首审 P1-1 | `allowUnparsed: true` 扩到全部 GET，反向代理返回 HTTP 200 非 JSON 时 `detail()` 误判为 `OrderEvidence` 并永久写库，阻断人工 `archive-missing` 且影响在途 Maker 挂单兜底 | `30fbd3a3` 在 `src/crossex/client.ts` 将 `allowUnparsed` 收窄为默认 `false` 的可选参数，仅 `historyPage` 传 `true`。`test/crossex-client.test.ts` 补 HTTP 200 非 JSON `lookup()`/`proveMissing()` 抛 `ReadFailure` 而非 `OrderEvidence` 回归测试（48/48 通过） |
| 首审 P1-2 | `loadMore=1` 在 `baseCache` 存在时绕过全失败校验并把整份缓存 `loadedAt` 覆写为 `now()`，丢失 `stale: true` 过期提示 | `30fbd3a3` 在 `src/crossex/service.ts` 新增 `history_load_more_failed` 并在 `loadMore` 保留 `baseCache.loadedAt`（用 `checkedAt` 计算 `openOrdersIncluded`/`lastAccessAt`）。`test/crossex-execution.test.ts` 补 >60s 全失败与部分续拉断言（通过） |
| 首审 P2-3 | 迟到的旧代次 `authError` 在校验 `historyEpoch` 前清空新绑定缓存 | `30fbd3a3` 将 `stopping/stopped/epoch/bindingVersion` 校验移至 `if (authError)` 之前；`test/crossex-execution.test.ts` 补换绑后旧代次 `authError` 不清缓存测试（通过） |
| 首审 P2-4 | 空闲驱逐后 `loadMore` 置 `resetFromStart: true` 但仍按旧页码切片 | `30fbd3a3` 传 `resetFromStart ? 1 : page`（前端 `CrossExAllTrades.tsx:74` 同步 `setPage(result.page)`）；`test/crossex-execution.test.ts` 补 `page: 5` 驱逐后 `reset.page === 1`（通过） |
| 首审 P2-5 | 6 流任务固定 `orders` 先于 `trades`，慢网下主视图 `trades` 可能连续饥饿 | `30fbd3a3` 将 `tradeStreams` 排在 `orderStreams` 之前；`test/crossex-execution.test.ts` 验证 `time-budget` 下 `trades` 仍有进展（通过） |
| 首审 P2-6 | `historyInflight` 未区分 `refresh=1` 与 `loadMore=1`，导致复用或误传 `history_refresh_failed` | `30fbd3a3` 在 `historyInflight` 记录 `mode` 并用 `while` 等待异模式结束；`test/crossex-execution.test.ts` 补并发 `refresh` 502 不污染 `loadMore` 测试（通过） |
| 首审 P2-7 | 隔离测试存在恒真断言，缺少 `auth-err` 清缓存、`beginStop()` 取消在途及多类 `pagination-mismatch` 断言 | `30fbd3a3` 改为真实挂单未决期间调 `service.history()` 并断言 `pendingId`/`pendingFill`/`pendingPositive`/`pendingConflict` 未变，补齐 6 种 `pagination-mismatch`、`auth-err` 清缓存、`beginStop()` 取消在途测试（通过） |
| 首审 P3-8 | 非 200 非 JSON 响应在 `dataOf()` 中误报「CrossEx 读取超时或连接异常」 | `30fbd3a3` 区分 `status === 200 && data === undefined`；`test/crossex-client.test.ts` 覆盖 502 非 JSON 报错文案（通过） |
| 首审 P3-9 | 触达单类 10,000 条上限时丢弃整页；驱逐回退 `result` 后仍更新 detached `lastAccessAt` | 整页丢弃策略保持整页语义**登记不修**；`30fbd3a3` 将 `lastAccessAt` 改为仅在 `activeCache === historyCache` 时更新 |
| 首审 P3-10 | `CrossExAccount.tsx` 4 个标签按钮未显式声明 `type="button"` | `30fbd3a3` 已补 `type="button"` |
| 复审 P2-R2 | 两流满 10,000 条（`hasMore: false`）且第三流先前 `error`（`hasMore: true`）时，`loadMore` 零请求命中 `memory-cap`/`page-limit` 后仍触发 `history_load_more_failed`（502），导致 `canLoadMore` 永久卡死 | `78f66a71` 在 `src/crossex/service.ts:1494` 收紧条件为 `(firstNonAuthError !== null \|\| tasks.every(s => s.hasMore))`，并在 `test/crossex-execution.test.ts` 补两流满 10,000 + 第三流先前 `error` 后零请求 `loadMore` 收敛至 `memory-cap` 与 `canLoadMore: false` 回归测试（通过）；顺手修正 `test/crossex-client.test.ts:1432` 注释 `500` → `502` |
| 复审 P3-A / P3-B | **P3-A**：同 `bindingVersion` 下并发 `refresh` 触发 `authError` 清缓存后，等待中的 `loadMore`/`initial` 会多发一轮失败请求；`loadMore` 期间切页/视图会等本批完成。**P3-B**：隔离测试为 `await f.tick()` 后顺序调 `service.history()`；短页 `rawCount > 0 && total > expectedOffset + rawCount` 分支未单列断言 | 均为低风险非阻塞项，**登记观察** |

## 验收结果与未验证项

环境：Windows 原生 Node v24.22.1 / pnpm 11.25.0（未启用 WSL）。

### 1. 已运行检查

- `pnpm check`：`267d37a5`、`30fbd3a3`、`78f66a71` 均通过（`78f66a71` 耗时 22.6s）。
- `pnpm build:web`：`267d37a5` 与 `30fbd3a3`（生产 `web/` 文件最后改动后）均通过；`78f66a71` 未修改 `web/`，复用前次构建结果。
- `node --test --test-timeout=15000 --test-reporter=dot --test-name-pattern="api/crossex/history|多页编排" test/crossex-execution.test.ts`：`78f66a71` 通过（2/2）。
- `node --test --test-timeout=15000 --test-reporter=dot test/crossex-client.test.ts`：`78f66a71` 通过（48/48）。
- `node --test test/crossex-history.test.ts web/test/crossex-form.test.mjs`：`267d37a5` 通过（此后对应源码未变更，复用结果）。
- `node --test --test-reporter=dot --test-name-pattern="全部成交" web/browser/crossex.test.mjs`：`30fbd3a3` 通过（1/1，`1280` / `390` 双视口）；`267d37a5` 另跑 `全部成交|手续费|差价` 确认兼容。`78f66a71` 未改 `web/`，复用结果。
- `git diff --check`：各阶段均通过。

### 2. 未验证项与边界说明

- **未实盘验证**：本机仅使用隔离 SQLite 与替身客户端验收，未调用真实 Gate CrossEx 线上接口。真实账户下 `history_orders?symbol=...&page=2&limit=100` 的 `symbol` 过滤生效情况、排序方向（若升序返回，`truncatedTailByVenue` 取 `minAt` 将落在最早成交而非截断边界）、分页响应头、最长留存周期与跨所裸 `order.id`/`trade.id` 唯一性，均留待发版后在实盘环境核对。
- **Linux 全量回归**：Windows 本地未运行全仓 `pnpm test` 及 POSIX / Linux 专项测试，交由发布 SHA 的 GitHub Actions 主线 CI（`ci.yml`）与签名发布工作流（`release.yml`）把关。
- **服务器部署**：按规则仅完成 GitHub 正式发版，不部署或改动线上服务器。
