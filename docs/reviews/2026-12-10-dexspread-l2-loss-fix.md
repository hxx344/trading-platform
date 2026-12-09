# DEX 价差 `xyz ↔ entropy` 自适应套利（`l2_band`）亏损根因修复审查记录

- 日期：2026-12-10
- 功能基线（R1_SHA）：`457fa789`（变基前 `bcdecb4f`，`fix(varlighter): 修复 xyz ↔ entropy L2 穿档自适应套利持续亏损（共享 WS 锁步、并发 IOC 保护与 72h 长周期中轴）`）；首轮修复（FIX1_SHA）：`5d475e4b`（变基前 `ff56387a`，`fix(varlighter): 收敛首轮 R3 审查发现的单切片减仓跨排队保护、时钟偏置上界与平滑减仓轨不变量`）
- 范围：`src/varlighter/{feeds.ts,l2-arb.ts,stats.ts,arb-adaptive.ts,live-send.ts,live.ts,engine.ts,arb-history.ts,history-worker.ts,backtest.ts,replay-worker.ts}`、`web/src/varlighter/{varlighter-arb-form.ts,VarLighterArb.tsx}`、`scripts/dev-varlighter.ts`、`test/dex-l2-arb.test.ts`、`web/test/varlighter-arb-form.test.mjs`、`docs/{dexspread.md,live-results.md}`
- 等级：R3（改动 Hyperliquid 公共行情连接复用、L2 穿档发包前延迟门禁、同钱包实盘批次签名归一、单切片滚动减仓滑点保护状态流转与 72h 基线中轴周期；零 SQLite DDL 改动、无新增必填配置）
- 审查方式：作者自审；独立只读审查子代理（主模型 `inherit`）首轮审查 `3c70404b..bcdecb4f`；因首轮修复在 `live.ts` 新增瞬态字段 `rollingUnwindBounds`，按《防漏三道护栏》升级为高深度档独立只读审查子代理（主模型 `inherit`）对 `bcdecb4f..ff56387a` 执行二轮增量复审；变基至最新主线 `v0.252.0`（`23e960f4`）后同步补齐 `v0.251.0` 一键平净仓 `rollingUnwindBounds` 清理与 `v0.252.0` `trades` 逐笔频道转发验证
- 回滚版本：`v0.252.0`（`23e960f4`）。等待在途 IOC 单结算完成后执行 `sudo bash install.sh --version v0.252.0` 原地回退，零数据库与配置迁移

## 结论

二轮增量独立复审通过：**P0 = 0、P1 = 0、P2 = 0、P3 = 0**，达到 R3 合并门槛。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P0 | `src/varlighter/live.ts` 单切片 `l2_band` `rolling_unwind` 仅在 `requestClose` 入口一次性校验盘口，跨 `siblingPending` 排队后在 `advance()` 发包瞬间重新读取实时 `bid`/`ask` 且对 `closing` 使用 `wide`（50–300 bps）滑点，排队期间盘口回撤或变滞后仍会宽滑点强平（违反 L100） | `engine.ts` 在 `partialTarget` 透传 `aExpected: aWorstPx`、`bExpected: bWorstPx`、`iocSlippageBps`，`live.ts` 持久化瞬态 `rollingUnwindBounds`（含 `aLimit`/`bLimit`），并在 `advance()` 实际发包前二次强制校验 `l2QuoteLagProblem` 与保护限价；盘口恶化或滞后立即退回 `open` 并触发 `onOpportunityCloseMiss` 冷却，非对称残仓或升级为 `stop`/`timeout`/`manual` 时自动解除保护按宽滑点收尾（遵守 L084），复审与跨排队回归用例确认已关闭 |
| P1 | `src/varlighter/feeds.ts` 时钟偏置校准未限制正偏置幅度且混入首帧缓存 `bbo`、`pendingSubscribes` 未按订阅键匹配，重连恰遇上游行情积压时可能将积压误校准为本机快钟；`engine.ts` `quoteForL2` 仅读一档 `deliveryLagMs` 未覆盖深度帧滞后 | 限制正时钟偏置上界为 `±4500 ms`、仅允许实时 `l2Book` 参与正校准（排除初始缓存 `bbo`）、`pendingSubscribes` 改为按 `controlSubscriptionKey` 精确配对、跨重连保留 30 分钟 `historicalMinRawLag`（含 `+100 ppm` 晶振漂移余量）；`quoteForL2` 改为取一档与深度 `deliveryLagMs` 较大有限值，复审与重连积压回归用例确认已关闭 |
| P1 | `src/varlighter/feeds.ts` 慢流重连未跳过建连前 5 秒订阅突发期、`noteControlRtt` 未将高 `pong` RTT 计入慢流判定与 `recentSourceLagMs`，且孤立单帧毛刺未超时衰减 | 增加 5 秒建连宽限期；将有效 `pong` RTT（`<= 45 s`）写入 `lagSamples` 与慢流检测，超过 25 秒无连续慢样本自动清零计数，复审与慢 `pong` / 孤立毛刺回归用例确认已关闭 |
| P1 | `src/varlighter/arb-adaptive.ts` `l2BandRichBps`/`CheapBps` 经过 `smoothStep` 逐步爬坡，而 `l2UnwindBandRichBps`/`CheapBps` 直接取未平滑基线，在爬坡期可能出现 `l2UnwindBand > l2Band` 倒挂 | 将未惩罚基线按相同 `stepCap` 与惩罚基线同步 `smoothStep` 并收紧 `Math.min(l2Band*, Math.max(0.5, rawUnwind*))`，保证任意时刻 `0.5 <= l2UnwindBand <= l2Band`，复审与 `smoothStep` 爬坡期不变量用例确认已关闭 |
| P2 | `src/varlighter/backtest.ts` `runBacktest` 在 `l2_band` 模式下将对侧减仓与反手新开/跨零翻仓共用同一阈值，未与实盘「纯减仓用 `l2UnwindBand`、新开与跨零翻仓用完整惩罚 `l2Band`」对齐 | `runBacktest` 拆分为 `unwindTriggerBps` 与 `openTriggerBps`，纯减仓达到未惩罚减仓轨即可平仓，未达完整惩罚轨时不误跨零反手新开，复审与回测回归用例确认已关闭 |
| P3 | `src/varlighter/live.ts` 单切片受保护 `rolling_unwind` 首批 IOC 双腿等量部分成交（残仓仍平衡）时清除保护继续按宽滑点平剩余尾仓 | 改为只要首批等量部分成交后双腿残仓仍平衡（`< step * 0.99` 差值），立即清除 `partialClose` / `rollingUnwindBounds` 退回 `open` 并进入防抖冷却，仅单腿不对称成交时才转宽滑点补平（遵守 L084），复审与等量部分成交回归用例确认已关闭 |

## 已核实关键不变量

- **行情同连与上游频道兼容**：`HyperliquidHub` 将同 URL 的 `entropy`（`io:*`）与 `xyz`（`xyz:*`）合并到单条物理 WS 连接，按频道与币种前缀精确分发 `bbo`、`activeAssetCtx`、`l2Book`、`trades`（`v0.252.0` 新增，`trades.time` 不喂入 `noteSourceTime` 避免历史成交时间戳污染延迟校准）及映射隔离的 `wirePostId` 回执；单侧 `close()` 仅退订该侧币种，不断开兄弟流。
- **静默盘口零误杀与紧急出口豁免（L084 / L100）**：`deliveryLagMs` 采用帧到达时刻减源区块时刻（扣除经配对验证的时钟偏置），盘口静止不变价时不随 `now` 老化误杀；紧急平仓（`stop` / `timeout` / `manual` 一键平净仓 / `MarginGuardian` / `single_leg`）全部豁免 `l2QuoteLagProblem` 与 `rollingUnwindBounds`，所有状态转换（含手动批量平净仓 `close()` 与孤儿 `closingBy` 恢复）均清理 `rollingUnwindBounds`。
- **同钱包批量签名与 72h 中轴连续性**：`startCommittedOrders` 按归一化有效 Hyperliquid 签名器 `(privateKey, address, master)` + `accountHash` 聚合单次 `placeBatch`；`BaselineTracker.valueForL2` 采用 `Math.max(windowHours, 72)` 小时全天候窗口与 `12h` 指数半衰期（`720` 活跃分钟样本），消除 1h 短周期追单漂移与美股 `regime` 切换跳变。

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- `node --test --test-reporter=dot test/dex-l2-arb.test.ts test/dex-l2-net-flip.test.ts test/dex-live-net-close.test.ts test/dex-maker-paper.test.ts test/dex-arb-adaptive.test.ts test/dex-hyperliquid.test.ts test/dex-live.test.ts test/dex-orders.test.ts test/dex-spread-hotpath.test.ts test/varlighter.test.ts test/dex-ticks.test.ts web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs web/test/varlighter-form.test.mjs`：14 组前后端测试全部通过。
- 无头 Chromium 双视口验收（`scripts/dev-varlighter.ts`，`1280×800` 与 `390×844`，`#/varlighter/arb` 与 `#/varlighter/ready`）：通过（0 报错、0 CSP 违规、0 横向溢出）。

## 未运行

- Ubuntu Linux CI 全量分片与 `install` / `watch` / `web-browser`（接下来推送分支与主线由 GitHub Actions 执行）。
- 生产服务器真实 Hyperliquid 账户长时实盘观察（已登记至 [docs/live-results.md](../live-results.md) `v0.252.1 新增待实测`）。
