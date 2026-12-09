# R3 独立审查记录：Aster 接针单档精简、保证金预算铺网与杠杆自适应降档

- **日期**：2026-12-09
- **风险等级**：R3（移除 T2/T3 多档挂单并保留旧三档配置与历史只读委托兼容、新增按评分保证金预算铺网与迟滞防抖动收缩、新增目标杠杆自适应降档、前端开放 `minAsterFreeMarginRatio` 配置与可观测性；零 SQLite Schema 迁移）
- **回滚基线**：`v0.244.0`（`3e18316f`；原分支分叉基线 `v0.243.1` / `3d7ec28e`，变基对齐 `origin/main` 零冲突并重跑全部本地验证通过）
- **审查提交**：
  - 首轮基线：`6e032568`（变基后 `d450e8db`，12 files）
  - 首轮修复：`532fcd90`（变基后 `907e9e45`，4 files）

## 1. 首轮高深度独立审查（`3d7ec28e..6e032568`）

- **结论**：`CHANGES_REQUESTED`（P0: 0，P1: 4，P2: 3，P3: 4）
- **核心边界核验**：零库迁移（`aster-wick.sqlite` 与 `aster-wick-recording.sqlite` 保持 `PRAGMA user_version = 1`），未改动对冲/平仓状态机、工作线程协议、安装脚本及 systemd 单元；`normalizeWickConfig` 兼容旧三档 JSON 与旧库缺省禁用 C 档，`restoreCatchSlot` 对旧多档（`tier !== 1`）复活 fail-closed 停机，`order-detail.ts` 保留历史 T2/T3 只读明细；前端表单与后端范围校验一致且无内联样式/脚本（CSP 合规）。
- **发现与处置**：
  1. **`[P1-1]` `engine.ts` `ensureLeverages` 配置变更与停机/凭据并发竞态可能使交易所实际杠杆偏离本地缓存**：已修复，`leverageInFlight` 改为按 `symbol` 单维防重，外层与候选阶梯循环及落缓存前统一检查 `shouldStop()`（`signal.aborted`/`dbClosed`/`stopping`/`status !== 'running'`/`mode !== 'live'`/`config.leverage !== targetLev`/`!isCredentialsValid()`），`refreshUniverse` 同样剔除 `activePosSymbols`，`start('live')` 清空旧杠杆缓存与退避状态。
  2. **`[P1-2]` `engine.ts` 单边挂单期间 `quoteMarginFactor` 可能将 `2x` 误回退为 `1x` 且与在途挂撤竞态**：已修复，引入 `quoter.hasUnsettledLiveSlots()` 与 `quoter.getLastQuoteMutationAt()`，仅在无在途/未终结槽位且 `lastQuoteMutationAt < reqStartedAt` 的干净余额快照上校准；同步计算 `localTwoSided`，`1 -> 2` 要求 `localTwoSided >= 1.4 * localSingleSided` 且 `ratioIm >= 1.5`，`2 -> 1` 要求 `localTwoSided >= 1.6 * localSingleSided`、`localTwoSided - localSingleSided >= 50` 且 `ratioIm <= 1.2`。
  3. **`[P1-3]` `quoter.ts` / `engine.ts` `allOpenOrders` / `pendingCancel` 异步收缩与快速余额刷新竞态可能二次压低 `snapRetainCapUsd`**：已修复，新增 `pendingTrimSlotKeys` 与 `trimBatchInProgress` 追踪收缩槽位终态，异步收缩仅在全部受影响槽位终结后经 `onBudgetTrimSettled` 记下 `lastBudgetTrimAt` 并触发快速余额刷新；`skipRetainRatchet` 收紧为 `(lastBudgetTrimAt > 0 && reqStartedAt <= lastBudgetTrimAt) || unsettledSlots`，防止未终结或同刻/收缩前余额快照连锁误撤高分币。
  4. **`[P1-4]` `engine.ts` `!marginGuarded` 时未扣除未受控保证金占用可能导致越线与 30s 震荡**：已修复，在干净余额快照上锁存 `otherMarginDragUsd = Math.max(0, (equity - avail) - posMarginAtSnap - occupiedAtSnap)`，从 `baseEnter` 与 `baseRetain` 中扣除，并在切换影子模式时归零。
  5. **`[P2-5]` `quoter.ts` 高分已有币因 `totalLiveOccupiedMarginUsd` 无法补齐时低分小币可抢跑**：已修复，`enterFits` 为 `false` 且 `additionalMargin > 0` 时无条件置 `enterExhausted = true`。
  6. **`[P2-6]` `engine.ts` `saveConfig` 调整 `minAsterFreeMarginRatio` 未带防二次压低保护与主动余额刷新**：已修复，按 `lastBudgetTrimAt` 与在途槽位计算 `skipRetainRatchet` 后重评，并在实盘运行态触发快速余额刷新。
  7. **`[P2-7]` 回归测试覆盖缺口**：已修复，在 `test/aster-wick.test.ts` 新增整组 R3 首轮回归测试，覆盖 120s 冻结 / 300s 失联熔断、`allOpenOrders` 异步收缩与旧余额迟到竞态、`-2027` / `-1130`（含与不含杠杆语义）及交易所截断回显杠杆、单边防误回退 `quoteMarginFactor`、`otherMarginDragUsd`、`ensureLeverages` 停机中断与 P2-5 防抢跑。
  8. **`[P3-8..11]` 前端空值守卫、留存/过期提示、影子误显警告与遥测残留 `T1` 文案**：已全部修复（`AsterWickPage.tsx` 改用 `u.effectiveLeverage != null`、`marginGuarded || balanceStale` 展示留存上限与余额过期、警告横幅限定 `state.mode === 'live' && state.marginGuarded`；`quoter.ts` 遥测备注去除 `T${slot.tier}`）。

## 2. 二轮独立增量复审（`6e032568..532fcd90`）

- **结论**：`PASS`（P0: 0，P1: 0，P2: 0，P3: 0；达到合并门槛）。
- **核验结果**：首轮全部 11 项问题逐条核销关闭，未引入新缺陷或回归。

## 3. 验证与未实测项

- **已运行（Windows 原生环境，未使用 WSL）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - `node deploy/component-digests.mjs .`（组件依赖边界通过，OK）
  - `node --test --test-reporter=dot test/aster-wick.test.ts test/aster-wick-feeds.test.ts test/aster-wick-orders.test.ts test/aster-wick-recording.test.ts test/aster-wick-setup.test.ts test/aster-wick-thread.test.ts test/aster.test.ts test/live-aster.test.ts test/architecture.test.ts`（9 组 176 项全部通过）
  - 替身后端浏览器双视口验收（`1280×800` 与 `390×844`，覆盖总览 KPI 与单档挂单表、选币池有效杠杆与预算状态、历史委托明细、设置页单档表单与 `minAsterFreeMarginRatio` 越界拦截/推荐预设/保存升级至 `#2`，0 控制台/CSP 报错、0 横向溢出）
- **尚未在线上实测**：
  - 生产环境 Aster `/fapi/v3/accountWithJoinMargin` 的 `totalOpenOrderInitialMargin` 实际冻结口径（单侧 vs 双边）、真实账户 `otherMarginDragUsd` 表现、小币 `POST /fapi/v3/leverage` 超限实际错误码与自适应降档表现（已登记至 [docs/live-results.md](../live-results.md)）。
  - 完整 Linux CI 与安装/systemd 套件（主线原子推送后由 GitHub Actions 执行）。
