# 2026-12-21 除息套利与 CrossEx 专户

## 范围与交付边界

R3。功能区间 `886ba72d..b9dbb41e`，对应主线 v0.350.0。模块方案、启用和回滚见 [除息套利](../exdiv-arb.md)。安装器、账户凭据、交易白名单、服务器和 CI 配置均不在本次范围。

- `src/exdiv-arb/` 的 calendar、cross-desk、cross-pricing、executor、http、koru-monitor、scheduler、store、types。`src/service/` 的 domain-assembly 和 exdiv-arb。
- `src/crossex/` 的 execution、generic-exec、ledger、market、pair-pricing、rebalance、service、types。
- `web/src/` 的 api、crossex/crossex-form 和 exdiv-arb 下的 CrossDesk、页面、交易台、机会、持仓、设置、表单、样式、共享展示和 hook。
- `test/` 的 exdiv-arb-cross、exdiv-arb-executor、exdiv-arb-koru-monitor、exdiv-arb-rebalance、audit-defi-apyx-fixes，`web/browser/exdiv-cross.test.mjs`，模块文档与索引。完整路径可用 `git diff --name-only 886ba72d..b9dbb41e` 核对。

## 审查与修复

主任务自审真实服务装配、只读和会话边界、账户归属、盘口时效、双腿计量、撤权与失败恢复。独立审查隔离作者上下文，按执行与定价分开，增量复核只覆盖上轮修复和直接调用。以下行号以本次最终功能提交为准，测试均指 `test/exdiv-arb-cross.test.ts`。

### 首轮

首审 `b24aad76..0204245b`。修复后按主线同步，第二轮审查 `ce003503..b892c761`。与 v0.348.0 在 `pair-pricing.ts` 两处相交，经用户授权同时保留共同步长和保护价内深度分批。再次对齐 v0.349.0 后对应 `22983a8a..27ce8896`，用 range-diff 和后续执行复审核对。

| 级别 | 发现与处理 | 核验 |
| --- | --- | --- |
| P0 | 多批建仓超退出上限、手动确认价量可能变化。双侧实时限额、深度和确认价量在每批重新校验 | pair-pricing、generic-exec，测试 291、308、465、516、586 |
| P0 | 部分平仓和续单覆盖归属，急停可能放行第二腿。独立保存原持仓计划，混仓拦截、二腿发单前核对 | ledger、service、generic-exec，测试 318、359、412 |
| P0 | 配平无法关闭、通用调仓覆盖净值、最坏成交额超过额度。按专户授权，校验最坏成交额与 L205 | service、rebalance，测试 328、342、597 |
| P0 | C 过早退出仍计收入、xyz 分市场错配，A 未固定指数配比，多头保护价可能超单批上限 | cross-pricing、pair-pricing，测试 258、272、448 |
| P0 | 通用手动委托借用旧规则豁免 | cross-desk 的 ruleFor，测试 379、524 |
| P1 | Bybit 对冲误需豁免、旧高精度比例导致全量失败、远期行情阻塞近端 | calendar、cross-pricing、cross-desk，测试 272、379、549 |
| P1 | 净值调仓部分成交过早标完成、机会过期仍可能重放 | rebalance、executor、store，测试 342、398、488 |
| P2 | 私有汇率旁路读取与执行证据并发 | service 仅在无工作与命令时读取，按绑定版本和时间复核，沿用 CrossEx 证据回归 |

### 增量复审

- `27ce8896..3421d41c`。P0 修复 KORU 标记纠偏改写指数股数、对冲步长变化、首批前配置覆盖及退出整数取整。generic-exec 第 780、803 行，service 第 1321 行，rebalance 第 427、456 行，pair-pricing 第 334 行。测试 328、448、465、516、586、597。独立复审另在内存枚举 1,893,197 组可行整数步长组合的本批和余批范围。
- 同轮 P2 修复交接冷却落盘失败时的原号丢失。executor 第 5363 行与 store 第 793 行，测试 398、488。交接后不重放过期文本。自动规则专属确认不会转授手动单，测试 524。
- 第三轮仍有 P0、P1，暂停后独立补充规划。已停止的退出任务被普通手动减仓覆盖，宽窗口不同截止时间仍会合组。按 [调整方案](../exdiv-arb.md#r3-复审后调整) 重新界定退出凭据和报价调度。
- `3421d41c..3d7283f7`。P0 按持仓原始开仓序号与同授权交接记录正向匹配，事务内先核后写，停止、回执不明、手动减仓和重启都不能再次消费。cross-desk 第 226、251 行，测试 359、412、465、536。P1 由 cross-pricing 第 111 行共享截止计算，cross-desk 第 267、319、333 行分事件取齐和评价，测试 379、549、575。

- `887526da..ed2638eb`。P1 多个 C 事件串行取价会用到整轮起点的旧汇率。cross-desk 第 344 行在各事件盘口齐备后复用 CrossEx 专户汇率读取与绑定校验，测试 614 先复现两事件只触发一条，再验证两条均达标、过期时不触发。
- 最后对齐 v0.350.0。上述五笔提交 `22983a8a`、`27ce8896`、`3421d41c`、`3d7283f7`、`02da05a9` 分别对应 `35cb400a`、`cd11d63c`、`11dd5804`、`887526da`、`ed2638eb`。range-diff 仅首笔上下文多出主线的 openingHistory 返回字段。

- `ed2638eb..b9dbb41e`。主线新增的开仓成交查询与本次共用拒绝提示。补两条缺失的静态映射，R1 自审，未变更请求、回执或鉴权。

最终结论为审核范围内 P0、P1 均已闭环，P2 交接号与私有读取保护已复核。冷缓存下多条 C 事件可能分别触发专户查询，行情或汇率过期时放弃当轮。未核实本期条款时只能观察。

## 验收与回滚

- Windows 原生 `pnpm check`、`pnpm lint:ts` 通过。前端稳定后 `pnpm build:web` 和 Playwright `web/browser/exdiv-cross.test.mjs` 通过，1280 和 390 宽度核对布局、确认与 CrossEx 会话请求。最后一次主线同步后已重新构建和验收。
- `3421d41c` 上 CrossEx、除息、对应 Web 单测和两组资金链路审计共 846 项通过。汇率修复后重验除息和两组审计 223 项通过，其中 30 项为新专项，不重复累加。同步 v0.350.0 后加测 CrossEx 执行、开仓补查、多组合、提示契约，336 项有一项提示缺失，修复后相关契约和表单 45 项通过。未运行 WSL，完整 Linux 验收、签名与附件核对走正式发布流程。
- 客户端只用隔离数据库、替身账户与通知回调。另用公开目录、公开盘口及发行人净值只读抽样，核对相似代码和只读市场过滤。未连接真实账户、实际下单、发飞书、启动真实服务或更新服务器。
- 回滚选 v0.349.0，已核实正式版和八个附件。先停两模块自动化，按原号核清在途、归属与余仓，退出新增组合并关闭旧直连规则。不得把启用的实盘授权带回支持原生下单的历史版本。
