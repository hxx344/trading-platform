# 2026-12-26 跨所资金费矩阵暂停与 Lighter 公共行情重订阅

R2，公开行情采集和只读展示。合入基准为 `da4aa8a7`，功能范围为 `da4aa8a7..5260b87d`。可回退至已核对附件的 [v0.386.1](https://github.com/hxx344/trading-platform/releases/tag/v0.386.1)。无配置、数据库、账户、下单或权限变更。

## 范围与边界

- `src/funding-arb/{feed,types,venue-matrix}.ts` 按标的和场所记住合约、时间和行序。暂停行不复制旧价格或费率到实时快照。详情等待期间复核行情版本、时效及合约身份。实时组合、换腿建议和分仓计划排除失效腿。已结算记录与实时组合分开处理。明确下架时移除旧行，服务重启后重新积累。
- `web/src/funding-arb/{FundingArbPage.tsx,funding-arb-form.ts,funding-arb.css}` 展示原因、置灰和禁选。网页离线、读失败或恢复首包未到时，旧行不能触发测算。Lighter 与 rh-Lighter 分开处理。
- `src/monitor/{perpetual-feed,perpetual}.ts`、`src/vendor/perpetual-exchanges.{mjs,d.mts}` 改用 Lighter 只读行情，收到有效订阅快照后才安排下轮确认。心跳、空帧和普通增量不能代替确认。只有该订阅计划启用独立快照超时。连接代次、退避、断流撤销及源时间限制仍生效。
- `src/read-projections.ts` 增加暂停场所的只读投影。本地核对只包含场所、合约、计价、位置、原因，未透传原始行情报文、服务异常或私有扩展字段。诊断只新增数字握手状态和关闭码。
- 验收位于 `test/{funding-arb,monitor-perpetual,read-token}.test.ts` 与 `web/browser/funding-arb.test.mjs`。同步 [资金费](../funding-arb.md)、[行情](../monitor.md)、[模块索引](../module-index.md) 与 [L231](../../LESSONS.md#l231)。

## 独立只读审查

作者自审后，三个隔离上下文按固定差异分别首审及增量复核。同步主线前依次为 `583d4347..22fc482e`、`22fc482e..74706baa`、`74706baa..b33f6160`。最终对应 `da4aa8a7..13ff458b`、`13ff458b..67863b04`、`67863b04..5260b87d`。将 Lighter 说明归入 M-4a 采集器小节，补充独立超时。用 `git range-diff 583d4347..b33f6160 da4aa8a7..5260b87d -- src test web` 核对三组源码及测试变更均等价。

| 轮次与等级 | 问题 | 处理与证据 |
| --- | --- | --- |
| 首审 P1 | 只有活跃合约增量时可能永久等不到全量快照 | 每轮单独计时。模拟持续增量仍超过确认时限，断开并报告全量快照超时 |
| 首审 P1 | 网页恢复时旧行过早可选 | 只在读取就绪后开放。浏览器拦住首个响应，确认四行灰显、无可点按钮和实时测算，放行后恢复 |
| 首审 P2 | 空行情帧提前触发退订 | 仅有市场编号或空费率不能确认快照，显式空值仍清除旧费率 |
| 首审 P2 | 盘口已失效的行随费率移动 | 失效行按旧位插回，零费率恢复后正常排序 |
| 首审 P2 | 详情关闭期间漏掉下架信号 | 每次采样检查下架与身份变化，覆盖一次下架后下一轮消失 |
| 首审 P2 | 只读令牌缺少暂停行 | 增加公开字段白名单，HTTP 路由与投影测试核对返回和私有字段清除 |
| 二审 P2 | 新场所加入挤动暂停行 | 先保留已有位置，新增场所加入可用行排序。另复现并修复自选换腿仍能推荐失效盘口，覆盖原腿和候选腿 |

二审确认原六项闭环。三审通过，P0、P1、P2 均为 0。

## 验收

Windows 原生在最终功能提交上完成以下检查。

- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-concurrency=3 --test-reporter=spec test/read-token.test.ts test/monitor-perpetual.test.ts test/market-monitor.test.ts test/funding-arb*.test.ts web/test/funding-arb*.test.mjs` 通过 210 项。涵盖断流、超时、恢复、身份变化、异步读取中撤销、整表失效、只读投影。
- `node --test --test-reporter=spec web/browser/funding-arb.test.mjs` 通过 14 项。使用本机 Chrome 与替身数据验证 1280 和 390 宽度下断线、保位、刷新、禁选、恢复不重复和布局。首轮另查看桌面和移动端暂停截图。
- 经用户授权，仅在本机测试 Lighter 公开行情。普通连接握手返回 HTTP 400，错误码 20558，正文提示地域限制。同一出口只读连接可用。两轮各 150 秒，快照确认分别为 38、41 次，ETH 有效采样分别为 146、145 次，未观察到缺行或重连。第二轮最大 ETH 报文间隔 2.502 秒。后续改动只涉及行序与自选换腿，复用此结果。旧逻辑在订阅后 800 毫秒即可发起退订，即使尚未收到首包，已用慢首包替身覆盖。
- 未访问账户、生产服务或服务器日志。无法确定截图那次短暂缺行对应的网络事件。没有运行 WSL，Linux 全量回归、签名及发布由最终主线和标签工作流验证。
