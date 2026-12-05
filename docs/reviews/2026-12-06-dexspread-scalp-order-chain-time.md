# R3 独立代码审查记录：剥头皮订单的上链时刻落库并补查没成交的订单

- **日期**：2026-12-06
- **版本与回滚基线**：`v0.192.0`（回滚版本 `v0.191.0`，直接回退，不需要改配置或数据；旧版不读不写 `scalp_order_chain`）
- **风险等级**：R3（DEX 状态库新增一张表；交易进程新增只读的 `orderStatus` 请求。发单、查单、结算路径不改）
- **改动范围**：`src/varlighter/scalp-chain.ts`（新）、`store.ts`、`engine.ts`、`scalp-telemetry.ts`、`views.ts`、`test/dex-scalp-chain.test.ts`（新）、`docs/dexspread.md` 第 65 节、`docs/live-results.md`

## 一、独立审查结论（`r3-reviewer` 只读子代理，提交 `5c3a8d7b`）

- **结论**：`P0 = 0`、`P1 = 1`、`P2 = 4`（其中 1 条待核实）、`P3 = 3`。P1 与 P2 里三条在同批修复，一条 P2 登记待实测；修复由作者经本机单测与分支 CI 自验，未再开第二轮独立审查。
- 审查者受运行约束只能读代码与 git 历史，没有运行类型检查与测试。

### 已核实的正确项

1. 不碰交易路径：`scalp-live.ts`、`orders.ts` 未改，没有任何下单判断读取上链时刻。
2. `background` 保证同名任务最多一个；停服时请求被中止、轮间检查 `stopped()`，任务在收尾的 `Promise.allSettled` 里等完。
3. SQL：四条左连接的列都带表别名；`scalpChainTodo` 的绑定顺序与占位符一致；`out_of_range` 写满次数不再进待查；清理语句只删订单已不存在的行；新表开库时 `CREATE TABLE IF NOT EXISTS`。
4. 不会串单：成交明细按账户哈希过滤，应答里的自编号必须与请求一致，再加发单前 5 秒到后 60 秒的范围检查。
5. 只取剥头皮账户的地址，请求体只有 `type`、`user`、`oid`；错误信息不含地址；视图新增的是数值与 `fill`、`status` 枚举。
6. LESSONS：L206（用 `anySignal`）、L049（有 busy 保护）、L039、L093、L212（「查无」只让遥测记空，有界且不作成交结论）遵守；L063 不适用。

### 问题清单与处置

| 级别 | 位置 | 摘要 | 处置 |
| --- | --- | --- | --- |
| P1 | 第 65 节、`live-results.md`、提交说明 | 写的是 v0.191.0、回滚 v0.190.0，而 v0.191.0 已发布给期权改动，按文档回滚会连带回退期权功能 | 已修复：改为 v0.192.0、回滚 v0.191.0；提交重写后推到新分支 |
| P2 | `engine.ts` 调度 | 请求失败后的 5 分钟退避会被新订单落库抵消，被限流时仍按订单节奏发请求；有新订单时请求量上限是每分钟 20 笔而不是文档写的 10 笔 | 已修复：调度抽成 `createScalpChainSchedule`，失败退避单独记、新订单不能提前；文档改为每分钟最多 20 笔 |
| P2 | `test/dex-scalp-chain.test.ts` | 引擎里的调度分支没有用例 | 已修复：调度函数单测（周期、无积压、新订单提前、失败退避、时钟回拨）。「有在途订单时跳过」「没有账户不跑」各一行判断，未单测，文档写明 |
| P2（待核实） | `scalp-chain.ts` | 某一笔的应答持续读不懂时不计次数且整轮停下，比它旧的订单一直查不到 | 已修复：读不懂只算这一笔、计一次（`unreadable`），继续查下一笔；只有网络或 HTTP 失败才整轮停下 |
| P2 | `store.ts` 两条同步读 | 在交易进程主线程上执行，耗时没有测量 | 登记：按 14 天约 7000 行估计毫秒级，写进第 65.2 节与 `live-results.md` 待实测 |
| P3 | `engine.ts` | 写入不避开在途订单 | 不改：非持久事务、不触发检查点，量级同现有订单遥测写入 |
| P3 | `engine.ts` | 与遥测写入失败共用日志限流；停服掐断的请求也记一行 | 已修复：单独限流，停服时不记 |
| P3 | 分组口径、账户 | 零成交含没发出去的订单，各白查 3 次；换过账户时旧订单按新地址查 | 文档第 65.2 节写明，不改代码 |

## 二、验证汇总

### 已运行

- `pnpm check`、`pnpm build:web`（Windows 本机）通过；`node --test test/dex-scalp-chain.test.ts test/dex-scalp-telemetry.test.ts`（19 通过），首轮另跑过 `dex-scalp-stats`、`dex-entropy-cost`、`mcp-readonly`。
- 分支 CI 第一轮（run 47565509686，提交 `5c3a8d7b`）全部通过；修复后的分支 CI 结果见发布提交说明。
- Hyperliquid 文档核对：`orderStatus` 的状态列表含 `iocCancelRejected`。

### 未运行

- 页面没有改动，没有做浏览器验证。
- 真实账户：被拒 IOC 订单的留存时长、`statusTimestamp` 与成交时间是否一致、没成交订单的延时分布、两条同步读在服务器库上的耗时，都登记在 `docs/live-results.md`。
