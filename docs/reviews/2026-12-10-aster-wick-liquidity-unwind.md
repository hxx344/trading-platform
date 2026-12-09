# Aster 接针流动性底线、成本收益比平仓与影子按量撮合审查记录

- 日期：2026-12-10
- 功能基线：`841c05f591a29842ae75f1b55428e7e3c5a0d40a`（`aster-wick: add Aster liquidity floors, cost-benefit unwind and volume-capped shadow matching`，已变基到 `v0.247.0` 主线 `b3188de4`）；R3 首轮审查修复：`32c6f257affb6c0bc10612b95bdaaa3ba0e415b7`
- 范围：`v0.247.0` 主线到 `32c6f257` 的 `src/aster-wick/`（`types.ts`、`scanner.ts`、`quoter.ts`、`unwinder.ts`、`hedger.ts`、`engine.ts`）、`web/src/aster-wick-form.ts`、文档与 `test/aster-wick*.test.ts`；本文件为后续纯文档提交
- 等级：R3（接针选币资金门槛、挂单风控与预算、平仓执行状态机、实盘/影子双腿记账一致性）
- 审查方式：作者自审；独立高深度只读 R3 首轮审查；修复后新轻量只读审查者二轮增量复核
- 回滚版本：`v0.247.0`。无数据库表结构迁移（`PRAGMA user_version = 1` 不变）；`v0.247.0` 的 `normalizeWickConfig` 自动忽略新增的 3 个流动性配置键，回滚实盘前须急停全撤并结清双所在途持仓

## 结论

P0 为 0、P1 为 0、无新引入问题，达到 R3 合并门槛。二轮增量复核确认首轮 1 项 P0、3 项 P1 及全部代码 P2 已闭环，测试覆盖全部 P0/P1 修复路径。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P0 | `computeMakerUnwindPrice` 实盘积极 Maker 模式未识别本方独居 BBO，存在每 2s 自我竞价推至亏损上限的风险 | `src/aster-wick/unwinder.ts` 传入 `restingOrderPrice`/`restingOrderQty` 与 `astBidQty`/`astAskQty`，通过 `alreadyAhead` 与 `atTopAlone` 识别本方独居买一/卖一或超前滞后 BBO 时保持原价，仅首次入场或对手加入同档时前移 1 tick；`test/aster-wick-feeds.test.ts` 回归验证连续 3 拍 0 改单及对手加入后仅步进 1 档即止。复审确认闭环 |
| P1 | `executeShadowIoc` 未经 `reportQueues` 串行，与在途 `applyShadowMakerFill` 异步 `hedger.executeBinanceUnwind` 并发会导致影子 Binance 双平 | `src/aster-wick/unwinder.ts` 将 `executeShadowIoc` 撤单后结算整体包入 `enqueueReport(latestPos.id, ...)`，事务内重读仓位跳过已关仓；新增真实可控 Promise 竞态测试验证并发 `forceUnwind` 下 `wick_hedges` 仅 1 笔平仓且 `order-detail` 零缺口。复审确认闭环 |
| P1 | `maker_timeout_ioc` 容忍阈值过宽（`entrySpread - 8`）且绕过 `fundingIocExit` 成本收益比与 `<= 60s` 门禁；文档第 837 与 862 行口径不一致 | `src/aster-wick/unwinder.ts` 收紧为 `reverted && iocBookHealthy && takerExitSpreadBps <= targetExitSpreadBps + 10`；统一 `docs/aster-wick.md` 两处口径为 `max(targetExitSpreadBps, fundingCostBps * 0.8)`；新增回归测试确认 `fundingMakerExit` 满 `makerUnwindTimeoutSec` 不升级 IOC。复审确认闭环 |
| P1 | `asterWidePauseNew` 空槽/有槽币种虚占实盘保证金预算，挤出或裁撤后排健康币种 | `src/aster-wick/quoter.ts` 对 `asterWidePauseNew && !hasExisting` 跳过预算预留，对 `hasExisting` 将 `plannedMargin` 设为 `existingMargin`（`additionalMargin = 0`）；新增测试验证前排宽点差空槽不挤出后排健康币种。复审确认闭环 |
| P2 | `depthCapUsd` 收缩至低于最小下单量/名义额时未撤旧挂单 | `src/aster-wick/quoter.ts` 合并 `invalidQtyOrNotional` 检查，对在挂/在途槽位触发急撤（`below_min_notional`）或 `pendingCancel`；新增测试验证缩额后清零旧单。复审确认闭环 |
| P2 | 影子 `$5` 部分建仓与 `$15` 灰尘自动收口阈值冲突导致小额仓位半仓被静默丢弃 | `src/aster-wick/unwinder.ts` 新增 `dustCloseThresholdUsd`（实盘维持 `$15`，影子按 `min(15, openUsd * 0.1)` 封顶），统一替换全部 4 处灰尘门槛；新增 `$12` 仓位半仓测试验证不提前截断且全平后对账一致。复审确认闭环 |
| P2 | `evaluatePosition` 灰尘收口调用 `checkAndFinalizeClosed` 清空 `this.active` 后再读 `lastTriggerReason` 恒为 `undefined` | `src/aster-wick/unwinder.ts` 改为调用前先缓存 `dustReason` / `closeReason`。复审确认代码闭环（登记未设独立 `onRecordEvent` 断言，及 `asterWidePauseNew && hasExisting` 子分支未设独立断言，不阻塞合并） |
| P2 | 白名单标的 `asterVol` 为 `NaN` 时绕过降档并产出 `score = NaN` | `src/aster-wick/scanner.ts` 在白名单豁免前统一拒绝非有限或负 `asterVol`/`binVol`；新增测试验证 `NaN` 白名单标的被拦截。复审确认闭环 |

## 已运行

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- 定向单元测试：`node --test --test-reporter=dot test/aster-wick.test.ts`（66/66 通过）、`test/aster-wick-feeds.test.ts`（18/18 通过）、`test/aster-wick-orders.test.ts` 与 `test/aster-wick-recording.test.ts`（20/20 通过），合计 104/104 通过。
- 二轮独立复审实测：`pnpm check` 与 `node --test --test-reporter=dot test/aster-wick*.test.ts` 全部通过。

## 未运行与待实测

- 未做服务器部署或真实资金实盘账户观测；新流动性底线在线上全市场入选数、宽点差靠拢定价的实际 Maker 成交率与真空超时保护线上表现，须升级后观察影子观测与录制数据核对。
- Linux 完整测试与发布构建由推送 `main` 与 `v0.248.0` 标签后触发的 GitHub Actions CI 自动执行并门禁。
