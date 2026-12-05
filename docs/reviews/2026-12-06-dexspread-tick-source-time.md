# R3 独立代码审查记录：逐笔录制加录行情的交易所时间

- **日期**：2026-12-06
- **版本与回滚基线**：`v0.187.0`（回滚版本 `v0.186.3`，执行 `sudo bash install.sh --version v0.186.3`；`ticks.sqlite` 新增的 `src_ms` 是可空列，旧版读写显式列名，直接降级，不改库）
- **风险等级**：R3（独立录制库 `ticks.sqlite` 的 `ticks` 表加列与原位迁移，扩展只读 API / MCP 返回列；不涉及下单、凭据与部署）
- **改动范围**：`src/varlighter/tick-store.ts`、`recorder.ts`、`recording.ts`、`feeds.ts`、`binance-ticks.ts`、`engine.ts`、`views.ts`、`tools/varlighter/cache.ts`、`test/dex-ticks.test.ts`、`test/dex-binance-ticks.test.ts`、`docs/dexspread.md` 第 63 节、`docs/mcp.md`、`docs/varlighter.md`、`docs/live-results.md`

## 一、独立审查结论（只读子代理 `r3-reviewer`，范围 `c733fac6..a967d899`）

- **结论**：`P0 = 0`、`P1 = 1`、`P2 = 1`、`P3 = 3`，全部在同批修复；修复只动测试与文档，由作者经分支 CI 自验，未再开第二轮独立审查。审查者受只读约束没有运行测试与类型检查，结论来自读代码。

### 已核实的正确项

1. 迁移在 `openTickStore` 既有的 `BEGIN IMMEDIATE … COMMIT` 内，失败整体回滚；可空无默认值的列只改表定义。v0.186.3 的写入、只读、建表与列检查面对多一列的库都兼容；全仓没有 `SELECT * FROM ticks`，`scalp-worker.ts` 只读 `k, bid, ask`。
2. 新只读端对缺 `src_ms` 或缺挂单量列的库按 `NULL` 读，补齐前每次读取重查列，补齐后换语句。
3. 录制器的序号、时钟回拨、缓冲上限、丢弃计数逻辑未变；断点、每秒核对补的行与关键帧都不带来源时间；`tick` 与 `recording.onTop` 的 try/catch 仍在，不影响推送判断与下单。
4. `HyperliquidStream.topSources` 每次记点时同步设置或删除，始终对应该市场最后一个点；同价未到间隔的盘口推送不记点也不通知；换币种、断线都会清；每市场一条，内存有界。
5. `ticksPage` 在 6 列形态下 `next` 与字节上限逻辑不变；`pull.ts` 原样写行、`readonly.ts` 透传，页面与其他工具不按列数解析逐笔。
6. LESSONS L214、L063 未触碰（Var 源时间游标与只读连接打开方式没改）。

### 问题清单与处置

| 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- |
| P1 | `test/dex-ticks.test.ts` 迁移用例 | 手工搭的旧库没有 `signals` 表，`openTickReader` 预编译信号语句时报错，迁移与回退兼容的断言都没执行（分支 CI 第一轮 `test (8)` 同样报出） | 已修复：旧库补 `signals` 表 |
| P2 | `test/dex-ticks.test.ts` | 行情流与录制分开测，真实链路「推送 → onTop → topAt → topSource → 落库」没有贯通的用例 | 已修复：新增用例把真实 `HyperliquidStream` 接到 `createDexRecording` 与真实库，核对价变推送带区块时间、同价盘口推送不产生新行。迁移失败后的线程重试沿用第 30 节既有用例，未另加 |
| P3 | `docs/dexspread.md` 63.2 | 时钟回拨时行的 `t` 沿用上一行毫秒，`t − src` 偏大 | 已修复：文档写明例外 |
| P3 | `docs/live-results.md` | 迁移失败的真实日志是「线程出错」「线程退出，30 秒后重试」，不是「启动失败」 | 已修复：三种日志都列上 |
| P3 | `src/varlighter/feeds.ts` | `l2Book` 推送与确认查询应答的时间也记成来源时间，行上不区分 | 已修复：文档写明，分析时留意多峰；不改代码 |

## 二、验证汇总

### 已运行

- `pnpm check`、`pnpm build:web`（Windows 本机）通过。
- 分支 CI 第一轮（run 47557007365，提交 `a967d899`）：类型检查、lint、安装验收 8 部分、测试分片 1–7 通过；分片 8 仅上表 P1 的用例失败。修复后的分支 CI 结果见发布提交说明。

### 未运行

- 真实服务器上的迁移与录制；`time` / `T` 字段的实际取值与 `t − src` 分布。已登记在 `docs/live-results.md`「待实测：逐笔录制的交易所时间」。
- 本机 Windows 不跑 `pnpm test`。
