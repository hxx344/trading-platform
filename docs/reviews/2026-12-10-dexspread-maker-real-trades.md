# DEX 价差预测挂单按真实成交量撮合审查记录

- 日期：2026-12-10
- 功能基线（R1_SHA）：变基前 `04624aab`（变基到 `origin/main` `580d2b1b` 后为 `d125e795`，`feat(varlighter): 预测挂单观察盘改按 Entropy 真实逐笔成交量撮合与部分成交`）；首轮修复（FIX1_SHA）：变基前 `9336ce70`（变基后 `92ffd6b7`）；二轮 P2 补丁与审查记录同批落库
- 范围：`src/varlighter/{feeds.ts,maker-types.ts,maker-paper.ts,maker-engine.ts,engine.ts}`、`web/src/varlighter/VarLighterMaker.tsx`、`test/dex-maker-paper.test.ts`、`docs/dexspread.md`
- 等级：R2（仅涉及公开只读行情流 `trades` 订阅、预测挂单观察模式纸面撮合及前端活跃挂单展示，零实盘下单与凭据路径变更、零 SQLite 表结构迁移）
- 审查方式：作者自审；独立只读审查子代理（`flash`）首轮审查 `origin/main..04624aab`；修复后新开只读审查子代理（`flash`）增量复审 `04624aab..9336ce70`
- 回滚版本：`v0.251.0`（`580d2b1b`）。无配置键或数据库迁移，直接回退即可无损恢复

## 结论

首轮审出 P1=3、P2=2、P3=1，全部修复并补齐回归测试；二轮增量复审确认 6/6 首轮问题闭环（P0=0、P1=0），新发现 1 项低概率 P2 边界并已同批顺手修补。达到 R2 合并门槛。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P1 | `maker-paper.ts` 静默盘口回退确认上架时 `restingExchangeMs` 直接采用旧 `snap.src`，会导致挂单前历史成交触发幽灵成交；且 `onEntropyTrades` 若先结束到期撤单会丢弃撤单窗口内滞后成交 | 外推静默盘口时间戳至 `Math.max(snap.src + Math.max(0, restingAt - snap.at), fallbackExchangeMs)`；`onEntropyTrades` 传入 `{ deferCancelFinish: true }` 先吃 `tr.time <= cancelExchangeMs` 成交再收敛撤单，并补回归测试（二轮复审闭环） |
| P1 | 部分平仓分片 `tradeId` 若仅按内存自增序号拼接，进程重启后会在 SQLite `maker_trades` 发生 `ON CONFLICT(id)` 主键覆盖 | 改为 `${pos.id}-p${closedAt.toString(36)}-${randomUUID().slice(0, 4)}-${(++tradeSeq).toString(36)}`，并在真实 `VarLighterStore` 上补充跨实例重启测试（二轮复审闭环） |
| P1 | 同 `pairKey` 双向开仓单若反侧在 `pending_cancel` 期间穿单，`applyOrderFill` 若按 `open` 混入现有持仓会污染 `entryPriceL`/`hedgedQty`/费用 | 严格校验 `entryOrderId && side` 才累加已有仓位；反侧在途穿单拆分为 `offsetQty`（`role: 'close'`、`opposite_open_fill`）与 `overflowQty`（`opposite_open_overflow`），同步守卫 `settlePendingHedge`，补回归测试（二轮复审闭环） |
| P2 | `pending_cancel` 撤单落地或持仓清零后若不主动回调 `onConfigOrStateChanged()`，外层 `engine.updateDepth()` 不会及时释放订阅槽位 | `maker-engine.ts` 新增 `depthTargetSignature()` + `syncDepthTargetsIfChanged()`，在 `tick()` / `onEntropyTrades()` 及二轮补充的 `onBinanceTick()` / `onVenueDepth()` 推进后同步通知外层并补测试 |
| P2 | `ordersById` 淘汰逻辑误用 `pendingHedges.has(oldest)`（key 已改为 `${orderId}#${seq}`） | 改用 `!isOrderActive(id) && !pendingMarkouts.has(id) && !hasPendingHedgeForOrder(id)` 迭代跳过受保护键（二轮复审闭环） |
| P3 | `HyperliquidStream` `trades` 测试未在同一实例真实触发 `onclose` 重连验证跨重连 `seenTids` 去重 | 改用 `t.mock.timers` 在同一实例触发 `onclose` -> 重建第 2 条 socket -> 重订并断言仅放行新 `tid`（二轮复审闭环） |

## 二轮增量发现与顺手修补

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P2 | `maker-engine.ts` 的 `onBinanceTick` / `onVenueDepth` 在 `stepActiveEntries` 后未调用 `syncDepthTargetsIfChanged()`，若策略停用后在盘口回调内直接平清最后一笔持仓，`ensureTimer` 因 `hasWork=false` 跳过 `tick()` 导致槽位延迟释放 | 在 `onBinanceTick`、`onVenueDepth` 的 `stepActiveEntries(...)` 后补充调用 `syncDepthTargetsIfChanged()` |

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- `node --test --test-reporter=dot test/dex-maker-paper.test.ts test/dex-maker-signal.test.ts web/test/varlighter-maker-form.test.mjs test/dex-ticks.test.ts test/dex-fast-pipeline.test.ts`：全部通过。
- `node --test --test-reporter=dot web/browser/varlighter-maker.test.mjs`：全部通过。

## 未运行

- 本机全量 `pnpm test` 与 Ubuntu Linux CI（由分支 CI 及主线发布流程在 GitHub Actions 上执行）。
- 线上真实 Entropy `trades` WebSocket 流长时观察对照（发布并更新服务器后对照活跃挂单进度与成交率验收）。
