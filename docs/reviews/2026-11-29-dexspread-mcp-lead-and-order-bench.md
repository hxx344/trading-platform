# 只读 MCP 领先测速接口与 DEX 价差下单测速审查

2026-11-29，R3（真实下单探针、实盘共用签名队列与双向开仓风控、只读 MCP 边界）。基线 `a2010e7`（`v0.121.0`），回滚版本 `v0.121.0`。范围：

- 后端与接口：`src/varlighter/{order-bench,orders,accounts,views,lead-streams,live,engine}.ts`、`src/dex/host.ts`、`src/read-token.ts`、`tools/mcp/readonly.ts`
- 页面与预览：`web/src/route-parse.ts`、`web/src/varlighter/{varlighter-form.ts,VarLighterPage.tsx,VarLighterAccounts.tsx,varlighter-order-bench-form.ts,VarLighterOrderBench.tsx,varlighter.css}`、`scripts/dev-varlighter.ts`
- 测试与文档：`test/{dex-order-bench,dex-orders,dex-lead,read-token,mcp-readonly}.test.ts`、`web/test/varlighter-form.test.mjs`、`docs/{dexspread,mcp,frontend,live-results}.md`

设计与回滚细节见 [dexspread.md](../dexspread.md) 第 26 节、[mcp.md](../mcp.md) §8.3、[frontend.md](../frontend.md)，待实测项在 [live-results.md](../live-results.md)。

三轮独立只读审查，审查者与作者上下文隔离。第一轮分后端与页面测试两路：后端 0 个 P0、2 个 P1、3 个 P2；页面与测试 0 个 P0、0 个 P1、5 个 P2。修复后重新构建前端并完成双视口浏览器复验，第二轮独立 R3 复审确认第一轮全部 P1/P2 已关闭（P0=0、P1=0），新发现 1 个 P2（用户停止中断在途 `trader.place` 误判 `unknown`）和 1 个 P3（`indexOfDex` 循环 `break`）。修复并在第 3 轮增量只读复核中确认 P2 与 P3 闭环，结论为 `P0 = 0, P1 = 0, P2 = 0, P3 = 1`（未补 3 并发冷启动重试去重用例，已登记）。随后因主线合入 `v0.120.0` 与 `v0.121.0`，代码无冲突自动变基至 `a2010e7`，并在变基后重跑类型检查、相关前后端测试、前端构建与组件摘要核验全部通过。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| 后端 P1 | 测速仅单向检查实盘在途持仓；测速运行中或出现意外成交/结果未知时，`live.ts` 开仓检查不会反向阻塞对应场所或标的，且更换实盘密钥未被互斥保护 | 已修：`live.ts` 新增 `externalBlock` 在 `checkOpen()` 检查两腿；`order-bench.ts` 提供 `liveBlock()` 并在运行中拦整个场所、异常后持久锁定 `(venue, symbol)` 直至清空历史；`engine.ts` `setLiveKeys`/`removeLiveKeys` 在测速中返回 409 |
| 后端 P1 | `src/service/dex.ts` 仅取 `status.alerts.slice(0, 20)`，实盘满 20 条旧告警时会挤丢测速 `unexpectedFill`/`unknownOutcome` 紧急告警 | 已修：`engine.ts` `liveAlerts()` 将倒序的 `orderBencher.alerts()` 排在 `liveTrader.alerts()` 之前，确保高危告警总在前 20 条内送达飞书，且不改动执行器 |
| 后端 P2 | `orders.ts` 并发冷启动时可能重复请求 Entropy `perpDexs` | 已修：新增 `dexIndexInFlight` 单飞去重并在失败时清理，监听调用方 `AbortSignal` |
| 后端 P2 | `ORDER_BENCH_RUNTIME_KEY`/`ORDER_BENCH_HISTORY_KEY` 状态 JSON 损坏会阻断实例化；`privateWsSubscribed` 仅起始读取一次 | 已修：`loadHistory` 与 `lastClientId` 恢复均容错降级；在 `syncPrivateStreams()` 与每笔探针后动态刷新 `privateWsSubscribed` |
| 页面/预览 P2 | 详情标题徽章换行挤压、390px 卡片账户模式文本换行、下拉框与 `qty` 精度细节、`tr` 整行点击切换、确认弹窗前表单被改导致参数错配、`dev-varlighter.ts` 预览 `baseClientId` 重叠及缺 `perpDexs` 替身 | 已修：补充 `.vl-badge` `white-space: nowrap` 与 `.vl-bench-detail-title` 折行、新增 `entropyAccountModeShort`、确认后校验关键参数一致、`tr` 整行可选、补全替身 `baseClientId` 偏移与 `perpDexs` |
| 第 2 轮 P2 | 用户点击停止测速时触发 `runStop.signal`，若已有 `trader.place` HTTP 请求在途会被强行中止并误报 `unknownOutcome` 与实盘锁死 | 已修：拆出仅在 `stopSignal` / `idle()` 中止的 `shutdownStop` 给 `trader.place`，用户 `stop()` 仅中止等待间隔与后续探针并收尾为 `stopped`；新增停止与停服对比单测并闭环 |
| 第 2 轮 P3 | `indexOfDex` 等待循环 `break` 在 3 个以上并发冷启动且首个中止时退出去重 | 已修：绑定 `pending` 仅在 `dexIndexInFlight === pending` 时 `break`；第 3 轮复核关闭 |
| 第 3 轮 P3 | 第 2 轮修复的 3 并发冷启动重试去重分支暂无专项单测覆盖 | 登记不阻塞：现有 2 并发去重单测已通过，后续按需在 `dex-order-bench.test.ts` 补充 |

已运行（全部在变基至 `a2010e7` 后的当前代码上复跑并通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误）。
- `node --test --test-reporter=dot test/dex-order-bench.test.ts test/dex-orders.test.ts test/dex-live.test.ts test/dex-lead.test.ts test/varlighter.test.ts`（172 通过，含 `dex-order-bench.test.ts` 7 项）。
- `node --test --test-reporter=dot test/dex-keys.test.ts test/dex-accounts.test.ts test/dex-service.test.ts test/mcp-readonly.test.ts`（44 通过）。
- `node --test --test-reporter=dot web/test/varlighter-form.test.mjs web/test/api.test.mjs web/test/app-dialog.test.mjs`（30 通过）。
- `node --test --test-reporter=dot --test-name-pattern="打码覆盖 problem 与 note" test/read-token.test.ts`（1 通过）。
- `pnpm build:web`（2141 modules，2.31 s）与 `node deploy/component-digests.mjs .`（`EXECUTOR_HAS_VARLIGHTER=false`，已清理 `.xxx-sha256` 临时文件）。
- 浏览器复验（对应 `web/src/varlighter/*` 代码在变基前后完全一致）：在 `node scripts/dev-varlighter.ts --port 4761` 上于 `1280×900` 与 `390×844` 检验 `#/varlighter/order-bench` 与 `#/varlighter/accounts`，根容器无横向溢出（`1269.6 <= 1280`、`380 <= 390`），0 控制台/CSP/业务接口错误，完成二次确认发起 3 笔 Entropy 探针并展示明细、徽章折行与历史行点击切换；验证后已停止预览进程。

未运行与限制：

- 真实交易所与真实账户下的 `far_ioc` 零成交延迟实测、Unified Account vs 手动分账模式切换延迟对比以及 `$30` 上限实盘边界未在本地运行，已登记在 [live-results.md](../live-results.md)。
- Windows 本机未运行全套 `pnpm test`（因 `test/any-signal.test.ts` 路径反斜杠与 `test/read-token.test.ts` NTFS `0o600` 权限检查为 POSIX 语义）与 `deploy/test-install.sh` / systemd 验收，交由推送后的 Ubuntu CI 执行并核实。
