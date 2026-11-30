# 期权 M50 同时开 BTC 永续 R3 审查记录

2026-12-01，R3（资金：期权模块新增 Bybit `BTCUSDT` 永续下单；状态文档的任务里多一个 `hedge` 字段）。M50 开仓时可选按期权成交数量的 1–100% 同时开 BTC 永续：卖 Call 开多、卖 Put 开空；已有同向持仓只补差额，已满足或持仓反向不下单；期权腿结束后发一张对手价 IOC 限价单，只发一次；永续只开不平。基于 `38e53fa`（`v0.136.0`），目标版本 `v0.137.0`，回滚版本 `v0.136.0`（先确认「组合执行」里没有进行中或需人工核对的任务，再 `sudo bash install.sh --version v0.136.0`；不改 `config.json`、`secrets.json` 与数据库结构，旧版本忽略任务里的 `hedge`，已开的永续须手动平）。影响面与回滚详见 [docs/options.md](../options.md)「M50 同时开 BTC 永续」。范围：

- **后端**：`src/options/hedge.ts`（新增）、`src/options/client.ts`、`src/options/engine.ts`、`src/service/options.ts`
- **页面**：`web/src/OptionsPage.tsx`、`web/src/options-form.ts`、`web/src/options-types.ts`
- **测试与文档**：`test/options-hedge.test.ts`（新增）、`test/options-fake.ts`、`test/options-form.test.ts`、`docs/options.md`、`docs/frontend.md`、`docs/live-results.md`

经两轮独立只读审查（每轮新开只读审查子代理，按 `.claude/agents/r3-reviewer.md` 的约定，只给差异范围、`docs/code-review.md` 与核查重点，不给作者结论）。第一轮后端、页面各一路：后端 0 项 P0、0 项 P1、1 项 P2、5 项 P3，页面 0 项 P0、P1、P2 与 4 项 P3。第二轮复核修复：0 项 P0、P1、P2，没有新问题，结论可以合并。两轮都没有发现永续单会被发送超过一次的路径。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮后端 P2 | 「应答丢失」用例没过接收时限就对账，没有走到「查不到委托但有成交记录」的分支，却断言了这句话；把已成交的单误判为未下单的出口实际没有测试保护 | 已修：用例改用 400 ms 的接收时限，过后再对账，断言状态仍未知、说明含「有成交记录」、没有重发；第 2 轮复核确认改坏该分支时用例会失败 |
| 第 1 轮后端 P3 | 委托读回为终态后，任务卡片和飞书仍带着「状态未知，已禁止自动重试」的说明，且「只补差额」被覆盖 | 已修：`Hedge` 多一个可选字段 `note` 存数量说明，终态时说明还原为它；用例断言结算后不再带未确认时的文字 |
| 第 1 轮后端 P3 | 文档的不下单情形漏了执行时永续读取失败、没有对手价；单测只用 `PartiallyFilledCanceled`，没有覆盖永续 IOC 部分成交真实返回的 `Cancelled` 且有成交 | 已修：文档补上；单测两种状态都断言为部分成交 |
| 第 1 轮后端 P3 | `perpOrder` 不单独落库「见过订单」的证据 | 未采纳：读到订单即把订单号写进状态，而按未下单结算要求订单号为空；身份不一致抛错时本轮不结算，下一轮仍要成交列表为空。第 2 轮复核认为理由成立 |
| 第 1 轮后端 P3 | 有成交但查不到委托时一直停在需人工核对，没有自动出口 | 未采纳：与期权成交台账的做法一致，委托能读到后自动按终态结算。第 2 轮复核认为理由成立 |
| 第 1 轮后端 P3 | 按未下单结算没有再用持仓变化作独立证据 | 未采纳：按关联号读成交列表到末页已覆盖，用户手动交易会让持仓比对误拦。第 2 轮复核认为理由成立 |
| 第 1 轮页面 P3 | 任务卡片上 `sending` 与 `unknown` 共用红色「状态待核对」，正常下单时会闪一下，真正未确认时又没有说要去交易所核对 | 已修：`sending` 显示「正在下单」（灰色），`unknown` 显示「状态未确认，请到交易所核对」 |
| 第 1 轮页面 P3 | 确认框里永续行不下单时仍按买卖方向着色 | 已修：不下单时不加 `buy` / `sell` |
| 第 1 轮页面 P3 | `parseHedgeRatio` 的前导零、全角数字、带符号、科学计数法没有测试 | 已修：补进用例 |
| 第 1 轮页面 P3 | `skipped` 一律灰色「未下单」，其中须手动处理的情形只靠下面的警示行提示 | 未采纳：警示行已写明原因与须手动处理，按文字内容再分色容易出错 |

已运行：

- `pnpm check`、`pnpm build:web`（零错误，修复后重跑）。
- `node --test` 跑期权相关测试文件（`options`、`options-m50`、`options-hedge`、`options-form`、`options-isolation`、`market-options`、`options-rfq`、`options-performance`），修复后全部通过。
- 浏览器验收（替身 Bybit、无头 Chrome，1280 与 390 宽度）：M50 下的永续栏、比例无效时的提示与按钮禁用、改比例后取消风险勾选、确认框永续行（补差额、反向持仓不下单两种）、提交后任务卡片的永续行；均无横向溢出、无页面报错。
- 分支 CI 见发布记录。

未运行与限制：

- 本机 Windows 未跑 `pnpm test`，交给 GitHub CI。
- 没有在真实 Bybit 账户上下过永续单；`/v5/user/query-api` 的 `ContractTrade` 取值、`/v5/position/list` 与 `/v5/order/create`（linear）的真实应答形状只按文档与替身核对，判断错误时只会拒绝生成方案，不会放行。待实测项登记在 [docs/live-results.md](../live-results.md)。
