# CrossEx 页面性能、图形与字号

2026-11-30，基线 `6f04edd`（v0.128.0）；开发与审查在 `879ef07`（v0.127.1）上完成，随后变基，v0.128.0 的改动（合约价差的股票与 ETF 配对）与本次改动的文件没有交集。范围与做法见 [crossex.md](../crossex.md) 开头一节与 [frontend.md](../frontend.md)《CrossEx 页》。

- 等级：R2。改动是状态读取的裁剪（`/api/crossex/state` 的 `history=0`、`live-runtime.mjs` 的 `includeHistory`）、页面重渲染的记忆、图形、状态标签、文案与字号。不涉及下单、撤单、凭据、库结构与唯一写者。
- 回滚：`sudo bash install.sh --version v0.128.0`，没有数据迁移；`history` 参数缺省时应答与原来一致，旧页面配新服务、新页面配旧服务都能用（旧服务忽略这个参数，返回完整状态）。
- 审查：作者自审后，一路独立只读审查（`/review`，审查者不带作者的对话与结论）。

## 独立审查

无 P0、P1。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P2 | `statusTone` 把 `INVALID` 归入失败一组，而 `stateIsUncertain` 与运行时都把它当作未决、会冻结写操作的状态 | 已修：归入待确认；`live-ui.test.mjs` 断言 `stateIsUncertain` 列出的状态全部落在待确认一组 |
| P2 | 预览替身的 `state()` 不看 `history` 参数，页面在精简状态下的分支没有被浏览器验证覆盖 | 已修：替身按参数省略两份记录；浏览器里核对了各子页的请求路径。切回持仓时“正在读取记录…”这一瞬间在本机没有截到，列在“未运行” |
| P3 | 对冲页同一行还有四处“Monitor”文案 | 已修：一并改为“行情监控” |
| P3 | 收益构成里很小的亏损，条的最小宽度会越过零线 | 已修：最小宽度在算宽度时生效，起点随之移动 |
| P3 | 只读令牌的查询白名单没有 `history`，MCP 侧不能用它收窄应答（既有行为） | 登记：`src/read-token.ts` 属凭据与鉴权，另行按 R3 处理 |
| P3 | 文档写 375 宽度，其他各节是 390 | 已修：写明用的是浏览器面板的手机预设 375，比 390 更窄 |
| 待核实 | 维持保证金率按 0–1、越高越危险来分档，仓库里没有真实账户的样本值 | 登记：分档只作页面提示并在悬停说明里写明；真实账户上核对取值后记入 [live-results.md](../live-results.md) |

## 已运行

- `pnpm check`、`pnpm build:web`。
- `node --test web/test/crossex/*.test.mjs` 114 项通过（纯页面逻辑，本机可跑）。
- 浏览器（`scripts/dev-crossex.ts`，真实外壳与 CSP、替身数据）：五个子页在 1280 与 375 宽度下无横向溢出、无 CSP 报错、没有小于 11 px 的文字；K 线 240 根、最新价线、开仓线与图外强平价说明；持仓详情的开仓价差说明与亏损时的构成条；订单页的状态标签与进度条；各子页的 `state` 请求路径。

## 未运行

- `pnpm test` 全量与 `test/crossex-service.test.ts` 的新断言（按约定只在 GitHub CI 上跑，尚未推分支）。
- 切回持仓子页时“正在读取记录…”的瞬时显示；触屏设备上的 K 线读数（只用鼠标指针验证过）。
- 真实 Gate 账户。

## 登记的遗留项

均为 R3，动手前另行确认影响面与回滚：

- 执行队列（`live-runtime.mjs` 的 `exclusive()`）没有长度上限，预览与刷新可以排在撤单、确认之前。
- 执行锁丢失后不恢复，只表现为账户数据不更新的提醒，没有单独告警。
- `live_trades` 缺按版本与时间的索引；`live_previews`、`live_requests`、`live_trades`、`live_account_book`、`terminal_candles` 只增不删。
- 只读令牌的查询白名单加 `history`。
