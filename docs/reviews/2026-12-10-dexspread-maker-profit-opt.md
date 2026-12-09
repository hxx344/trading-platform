# DEX 价差预测挂单利润放大优化审查记录

- 日期：2026-12-10
- 功能基线（R1_SHA）：变基前 `97574458`（变基到 `origin/main` `1fba3d7c` 后为 `247893a2`，`feat(varlighter): 预测挂单利润放大优化…`）；首轮修复（FIX1_SHA）：变基前 `28ec7912`（变基后 `7eb5dab3`）
- 范围：`src/varlighter/{maker-signal.ts,maker-adaptive.ts,maker-paper.ts}`、`test/{dex-maker-signal.test.ts,dex-maker-paper.test.ts}`、`docs/{dexspread.md,live-results.md}`
- 等级：R2（改动预测挂单观察模式信号评分、自适应参数边界与纸面平仓撤改逻辑，不触碰实盘下单签名、凭据、前端、部署或 SQLite 库结构）
- 审查方式：作者自审；独立只读审查子代理（`flash`）首轮审查 `origin/main..97574458`；修复后新开只读审查子代理（`flash`）增量复审 `97574458..28ec7912`
- 回滚版本：`v0.249.1`（`1fba3d7c`）。无配置键或数据库迁移，直接回退即可无损恢复

## 结论

P0、P1、P2、P3 均为 0，增量复审通过，达到 R2 合并门槛。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P2 | `docs/live-results.md` 插入预测挂单待实测小节位置偏前一行，导致原 Zerion 节末尾「估值抽样」错挂到预测挂单节末尾 | 已将「估值抽样」移回 Zerion 节末尾（`L561`），复审确认无错位 |
| P2 | `src/varlighter/maker-paper.ts` `stepPairs` 比较器使用 `Math.abs(sb - sa) > 0.05` 破平局，未来接入第 3 个对冲场所时不满足严格弱序传递性 | 新增严格全序比较器 `compareOpenVenueRank`，统一用于 `stepPairs` 排序与 `stepPair` 无活跃单 `yieldToPeer` 礼让比较（彻底避免 3+ 场所同时礼让死锁），复审确认无回归 |
| P3 | `test/dex-maker-signal.test.ts:897` 仍保留旧 `closeFloorBps` 公式注释，且缺少 `closeTargetPnlBps` 非正/非有限输入显式断言 | 更新注释为现行公式并补充 `-1/-2/NaN` 边界断言（`L995-L999`），复审确认与实现严格一致 |

## 已核实关键不变量

- 同标的跨场所开仓综合评分剥离退远虚高边际、扣除后排惩罚与对冲平仓摩擦，`stepPairs` 与 `stepPair` 严格共用 `scoreOpenSignal` 与幂等 `observeAdaptive`，原有 5s 驻留期、`1.0 bps` 切权滞回与撤清前零并发约束不变。
- `closeTargetPnlBps` 在 `[0, 0.25]`、`(0.25, 0.75)`、`[0.75, 1.0)`、`>= 1.0` 全区间连续有界；`checkHedgeEdgeCancelForOrder` 成本锚与回退双分支的正收益撤单护栏与 `evaluateMakerSignal` / `checkToxicCancelForOrder` 同源一致，平仓撤单保持 0ms 冷却，`stop_loss` / `max_hold` 减险通道独立不受阻断（L084）。
- 自适应参数 `exitEdgeBps ∈ [0.5, min(6.0, minEdgeBps - 0.5)]`、`requoteDriftBps >= 2.0`、`minQuoteLifeMs >= 2200` 与 `MAKER_PAIR_RANGES` 完全自洽。

## 已运行

- `pnpm check`（变基到 `origin/main` `1fba3d7c` 后复跑）：通过。
- `node --test --test-reporter=dot test/dex-maker-signal.test.ts test/dex-maker-paper.test.ts test/mcp-readonly.test.ts test/dex-trade-commands.test.ts`（变基后复跑）：全部通过。

## 未运行

- 本机全量 `pnpm test` 与 Ubuntu Linux CI（推主线后由 GitHub Actions CI 自动执行）。
- 生产服务器真实行情流连续 2–4 小时观察验收（已登记至 [live-results.md](../live-results.md)，发布并更新服务器后按基线指标回填）。
