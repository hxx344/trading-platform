# DEX 价差 Hyperliquid 同所批量下单与并发 IOC 瘸腿硬上限审查

2026-12-02，R3（实盘下单连接器 `createEntropyTrader.placeBatch` 与多子盘 `perpDexs` 缓存、`sendBatch` 同所双腿单次合批、并发 IOC 瘸腿硬上限 `parallelHedgeLimit` 与超限/无解立即平掉已成交腿）。实现基线 `649d6f2`（`v0.144.0`），合入目标基线 `5c80871`（`v0.144.1`），目标发布 `v0.145.0`，回滚版本 `v0.144.1`（无 SQLite 表结构、配置键及接口结构改动，在途持仓与未决槽位完全兼容，可直接无损回滚）。

范围：

- 修改：`src/varlighter/{orders,live}.ts`、`test/{dex-orders,dex-arb-adaptive}.test.ts`
- 文档：[dexspread.md](../dexspread.md) 第 40 节、[live-results.md](../live-results.md) `v0.145.0` 条目、本审查记录；不涉及前端页面（`web/`）及配置/数据库迁移。

两轮独立只读审查（每轮新开 `research` 子代理，上下文隔离，分别核查 L039/L054/L084/L091/L092/L093/L095/L100/L110/L206/L212 与 `docs/code-review.md` D1–D7）：

1. **第 1 轮审查**（`31e62d8a-8b4c-492b-9e68-4e58543598e4`）：核实 `indexOfDex` 多盘单飞缓存与 L206 清理、`submitOrders` 统一签名与 `notSent`/`unknown` 守卫、`sendBatch` 单事务落槽与重启按 `cloid` 续查、`parallelHedgeLimit` 四象限方向及顺序模式隔离，结论 **`0 P0 / 0 P1 / 2 P2 / 3 P3`**。
2. **第 2 轮独立复核**（`bbc9b114-3755-4e68-a2f4-958961b7488`）：逐项核对第 1 轮修复与新增文档、边界单测后，确认前 4 项已关闭（第 2 条测试缺口留存 1 项长度失配分支未补），结论 **`0 P0 / 0 P1 / 1 P2 / 3 P3`**（含第 1 轮既有 `orders.ts` 接口提示）。本轮留存的 1 项 P2 及 2 项可执行 P3 已于复核后当场补齐并通过本地复验，不再重开第 3 轮审查。

| 轮次/级别 | 问题 | 处理 |
| --- | --- | --- |
| R1 P2 | `docs/dexspread.md` 未回填第 40 节实际做法、回滚版本与审查记录 | 已修：补充第 40 节（第 2 轮后同步对齐回滚版本至 `v0.144.1`）与本审查记录 |
| R1 P2 | `test/dex-orders.test.ts` 缺 `placeBatch([])` 与 WS 就绪态拦截；`test/dex-arb-adaptive.test.ts` 缺异常双 `pending` 恢复、`closing` 半成半 `unknown` 恢复、`batchBeforeSend` 拦截、`ratio != 1` / `a_cheap+b` 及连续两拍 `prevLimit` 收紧 | 已修：已在两份测试文件补全上述全部用例（长度失配在 R2 后补齐） |
| R1 P3 | `orders.ts` `submitOrders` 在 `dexIndices` 命中缓存时仍多调一次 `signalFor()` | 已修：先读 `dexIndices.get(target)`，未命中才创建信号进 `indexOfDex` |
| R1 P3 | `live.ts` `sendBatch` 将 `placeBatch` 脱离 `batchTrader` 单独调用 | 已修：保留 `batchTrader` 接收者调用 `batchTrader.placeBatch(...)` |
| R1/R2 P3 | `orders.ts` `resolve` 在缺少 `market.coin` 时仍按默认 `dex` 拼接（既有行为） | **不改，登记**：`parseHyperliquidMarkets` 必填 `coin` 且 `live.ts` 按腿 `venue` 分别查单，当前链路不触发 |
| R2 P2 | `test/dex-arb-adaptive.test.ts:1820` 注释写了“长度不匹配留双 `pending` 重启恢复”，但代码只测了抛异常分支，未测长度不等于 `committed.length` 分支 | 已修：同块补充 `batchQueue` 2 单只回 1 条的测试，断言保留双 `pending`/`pendingB`、不记部分成交并在重启后按 `cloid` 核清 |
| R2 P3 | `live.ts` `parallelHedgeLimit` 的 `else` 分支在缺 `plan.bLimit`/`plan.limit` 时未显式 `return null` | 已修：收紧为 `!planned \|\| !Number.isFinite(planned) \|\| !(planned > 0)` 时 `return null`（fail-closed），并在 `test/dex-arb-adaptive.test.ts` 补单测覆盖 |
| R2 P3 | `test/dex-orders.test.ts` `wsDenied` 仅通过 `wsRoleMode='missing'` 在准备阶段拦截，未在 `placeBatch` 单独构造 WS 写帧边界 `validUntil` 过期 | 已修：同文件补充 `expTrader` 用例验证准备通过后在 `postAction` `beforeSend` 跨越 `validUntil` 时由 `requireAgent()` 拦截且 WS/HTTP 0 发送 |

已运行：

- 最后一次代码与测试改动后本地通过：
  - `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，`24.4s`）
  - `node --test test/dex-orders.test.ts test/dex-live.test.ts test/dex-arb-adaptive.test.ts test/dex-spread-hotpath.test.ts test/dex-hyperliquid.test.ts test/dex-order-bench.test.ts test/dex-service.test.ts`（176 个用例全部通过，`27.5s`）
  - `pnpm build:web`（`1.9s`）
- 变基至 `origin/main`（`5c80871` / `v0.144.1`）后需在合并推送前再次复跑上述检查并经 GitHub Actions `ci.yml` 全量检验。

未运行：

- 全仓 `pnpm test`、Linux `install.sh` 与真实 `systemd` 验收（交由 GitHub Actions `ci.yml` 的 Ubuntu runner 完整核验）。
- 真实 Hyperliquid 主网 / `xyz` 实盘账户上的 `placeBatch` 跨子盘原子下发与 `parallelHedgeLimit` 单腿止损实盘表现（见 [live-results.md](../live-results.md)）。
