# DEX 价差剥头皮延时观测（Binance 行情到达延迟、下单连接往返）R2 审查记录

2026-12-04，R2（只加观测数据：Binance 领先行情的到达延迟与时钟差、Entropy 下单连接的 ping 往返；不改发单、信号判断、行情录制与鉴权）。基线 `8d4bc8b`（`v0.168.0`），回滚版本 `v0.168.0`，目标版本 `v0.169.0`。设计、影响面与回滚见 [dexspread.md](../dexspread.md) 第 55 节。

- **服务**：`src/varlighter/latency-window.ts`（新）、`src/varlighter/binance-scalp-feed.ts`、`src/varlighter/entropy-exec.ts`、`src/varlighter/engine.ts`、`src/varlighter/views.ts`
- **只读 MCP**：`tools/mcp/readonly.ts`（只改工具描述）
- **测试与文档**：`test/dex-feed-latency.test.ts`（新）、`docs/dexspread.md`、`docs/mcp.md`、`docs/live-results.md`、本记录

审查方式：每轮新开只读子代理，只给固定的差异范围、`docs/code-review.md` 与待核查重点，不给作者的结论。第 1 轮看基线之上的全部未提交差异，结论：P0 0、P1 0、P2 3、P3 3，可合入。第 2 轮看 `8d4bc8b..0a3b558`（重点是第 1 轮的修复），结论：P0 0、P1 0、P2 0、P3 4，第 1 轮三条 P2 均已关闭，可合入。第 2 轮之后只有本记录与 `dexspread.md` 的文字修订，不改运行代码与测试，没有再开一轮。

| 轮次 | 级别 | 问题 | 处理 |
| --- | --- | --- | --- |
| 1 | P2 | `dexspread.md` 55.6 链接的本记录不存在 | **已修**：本记录 |
| 1 | P2 | 时钟探测每 60 秒一次，连接早已被回收，每次都含建连；建连时间全落在请求发出之前，按「发出时刻 + 往返 ÷ 2」估出的偏差单向偏大，取往返最短的一次也消不掉（待核实，未在服务器上测量） | **已修**：每次探测先读一遍把连接建好，只给紧接着的第二遍计时；55.2 写明原因；`clock.rttMs` 与 `pingRttMs` 的量级对照登记在 [live-results.md](../live-results.md) |
| 1 | P2 | 「断线后的 `pong` 不计」的断言是空的（断线时消息回调已置空，删掉清零那一行测试照样通过）；Binance 一侧「探测在途时不并发」「断线后不探测」没有测试 | **已修**：改为断线后重连、新连接上不发 `ping` 直接来 `pong`，断言样本数与最近一次往返不变；补探测在途时再到期不并发、行情断线后不探测两组断言 |
| 1 | P3 | `ping` 与 `pong` 只按「最近一次在途」配对，`pong` 迟到超过 15 秒时会算到下一次 `ping` 上；`ping` 时刻在 `send` 之前记下 | 知悉，不改：协议里 `ping`/`pong` 不带编号，这种连接已接近 45 秒静默断线；55.3 注明 |
| 1 | P3 | 样本窗上限 4096 条，行情密时覆盖不到 5 分钟，`windowMs` 仍报 5 分钟 | **已修**（文档）：55.2 注明 `rawMs.n` 等于 4096 时的读法 |
| 1 | P3 | 采用的时钟探测最长是 10 分钟前的，本机被校时跳变后短暂失真 | 知悉，不改：只影响观测；55.2 注明 |
| 2 | P3 | 55.2、55.5 仍写每分钟一个请求，实际一次探测读两遍 | **已修**（文档） |
| 2 | P3 | 55.2 写「最长沿用 10 分钟前的探测」，探测持续失败或行情长时间断线时实际会沿用更早的估计；本记录引用的 CI 补记不存在 | **已修**（文档）：55.2 改为按 `clock.at` 判断估计有多旧；CI 结果已写入本记录 |
| 2 | P3 | 「行情断线后不探测」的测试守的是外层连接分支；同一次 `tick` 里先因长时间没有消息断开、再走到探测那一行的情形没有用例 | **登记**，不补：探测挪出连接分支时现有用例会失败，行为已守住 |
| 2 | P3 | 两遍共用 5 秒预算，第二遍被中止时 `clockError` 看不出是建连慢还是接口慢 | 知悉，不改：只影响观测文字，旧估计保留 |

审查中核实无问题的要点：`entropy-exec.ts` 只在 `tick` 发 `ping` 前记时刻、`receive` 的 `pong` 分支记往返、`drop` 清在途时刻、`status()` 多两个字段，`postAction`、在途请求断线后按结果未知处理（L039、L212）、`isReady` 与熔断不变；Binance 一侧只在原有校验通过后追加样本，`latestTops`、历史、分段与 `onTick` 的顺序和内容不变；行情回调里新增的是数值判断与定长数组赋值，时刻缺失、非数字、离谱时不计且不抛错；`偏差 = serverTime −（发出时刻 + 往返 ÷ 2）` 是 Binance 时钟减本机时钟，`adjustedMs = rawMs + 偏差`，符号与文档、MCP 描述一致；探测只在行情连接在线时触发，`clockInFlight` 防并发，发出时即更新上次探测时刻（失败也隔 60 秒），`anySignal([stopSignal], 5000)` 符合 L206，函数体全在 try/catch 里；读状态时排序最多 4096 与 512 个数，调用方是页面 2 秒轮询与按需读取，不在交易循环上；新字段全部可选，页面只读原有字段，只读白名单不变；`test/*.test.ts` 通配，新测试自动进 `pnpm test`。

已运行：

- `pnpm check`（修复前后各一次，通过）。
- Windows 本机 `node --test`：`test/dex-feed-latency.test.ts`、`test/dex-binance-scalp-feed.test.ts`、`test/dex-orders.test.ts`、`test/dex-scalp-live.test.ts`、`test/dex-scalp-stats.test.ts`、`test/mcp-readonly.test.ts`、`test/dex-order-bench.test.ts`、`test/dex-live.test.ts`，修复后 189 项全部通过。
- GitHub Actions 分支 CI：`0a3b558` 全部通过（运行 `47211788058`，检查、lint、8 个测试分片、8 个安装分片、巡检）。分支没有改到 `platform-plan` 路径表里的文件，七组 systemd 验收按规则跳过。

未运行与限制：

- 本机是 Windows，不跑 `pnpm test` 全量，全量只在 Linux CI 执行。
- 页面没有改动，没有做浏览器验证。
- 真实 Binance 与 Hyperliquid 接口没有读：`fapi/v1/time` 在服务器上是否可达、真实 `bookTicker` 是否带 `T`、连接是否如预期复用，都待服务器升级后实测（[live-results.md](../live-results.md)）。
