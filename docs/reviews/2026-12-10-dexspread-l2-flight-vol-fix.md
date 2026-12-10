# R3 独立审查记录：DEX 价差 `xyz ↔ entropy`（`l2_band`）美股高波与高飞行延迟暴亏根治（2026-12-10）

- **任务级别**：R3（涉及 `l2_band` 自适应开仓/减仓门槛计算、`parallel_ioc` 保护滑点与启动一次性迁移、`cross_zero_flip` 禁翻仓与 5 秒短窗波幅刹车、前端公式条与回滚兼容性）
- **需求与方案**：[docs/dexspread.md](../dexspread.md) 第 79 节（回滚目标版本 `v0.255.0` / `974a7ae2`）
- **审查提交**：
  - 功能基线：`09c6b3de`（相对旧主线 `fafa430d`，变基同步至 `origin/main` `974a7ae2` / `v0.255.0` 后为 `92d4b287`）
  - 审查修复基线：`1a7ced7f`（增量核查区间 `92d4b287..1a7ced7f`）

## 一、首轮 R3 独立审查（只读，`inherit` 模型，`origin/main..09c6b3de`）

首轮共发现 **0 个 P0、1 个 P1、2 个 P2、1 个 P3**（阻塞合入直到关闭 P1/P2）：

1. **`[P1]` `src/varlighter/arb-adaptive.ts:866-875` — 惩罚冷却期减仓轨反向跳升**
   - 问题：当负收益或高滑点惩罚回落归零或单步下降超 `2.5 bps` 时，`penaltyLiftRich <= 0` 分支短路回退为正在缓慢冷却中的 `l2BandRichBps`（或仅减较小 `penaltyLiftRich`），导致 `l2UnwindBand*` 从 `3.8 bps` 瞬时跳升至最高 `15.6 bps`，在约 5 个刷新周期内锁高纯减仓门槛并临时放大 `l2ShortVolCapBps`。
   - 处理：改为直接由独立平滑的未惩罚基线定锚 `Math.min(l2Band*Bps, round1(Math.max(0.5, unpenEntryBps* - feeOneWay)))`（仅手动固定轨取 `l2Band*Bps`），并新增平滑恢复回归测试验证 `l2BandRichBps = 15.6` 时 `l2UnwindBandRichBps` 仍稳守 `3.8`（提交 `1a7ced7f`）。
2. **`[P2]` `web/src/varlighter/varlighter-arb-form.ts:391-395` — `inspectKuangeAlignment` 重复检查**
   - 问题：`l2InvFloorFrac` 与 `l2InvScaleBps` 存在新旧两套判断并向 `diffs` 推入双份差异项，虚增计数并挤占横幅展示槽位。
   - 处理：移除重复判断保留单一规范差异项，并在 `web/test/varlighter-arb-form.test.mjs` 新增标签去重与精准计数断言（提交 `1a7ced7f`）。
3. **`[P2]` 基线落后于 `origin/main`（`v0.255.0`）、测试夹具默认关闭 `l2ShortVolMult` 与 5 项边界测试缺失**
   - 问题：开发期间 `origin/main` 已推进至 `v0.255.0`（`974a7ae2`）；同时 `setupL2EngineHarness` 与 `setupNetEngineHarness` 默认将 `l2ShortVolMult` 设成 `0` 且缺少 5 项边界用例。
   - 处理：执行 `git rebase origin/main` 对齐 `974a7ae2`，同步更新 `docs/dexspread.md` 回滚版本至 `v0.255.0` 及 `docs/live-results.md` 为 `v0.255.1`；将两处测试夹具默认值恢复为生产默认 `3`（仅在 2ms 合成阶跃测试显式传 `0`），并补齐惩罚冷却、单独 `slipPenalty >= 2.0` 触发 `l2FlipBlocked`、零亏损仅 5s 波幅超限降级翻仓、`l2_parallel_ioc_slip_01` 二次启动不覆写手调 `10/25`、`setPairMode` 切出清理 `quoteHistory` 五项边界测试（提交 `1a7ced7f`）。
4. **`[P3]` `src/varlighter/engine.ts:6073-6083` — `setPairMode` 后同步刹车历史缓存**
   - 问题：`setPairMode` 将 `l2_band` 配对切至 `'normal'` 时未立即调用 `liveTrader?.syncBrakes?.()`，需等待 LRU 或下次配置保存才回收冗余 `quoteHistory`。
   - 处理：在 `setPairMode` 提交平面 `stagedLive?.apply()` 后补充 `if (fresh.arbChanged || stagedLive) liveTrader?.syncBrakes?.()`，确保新旧状态切换对称清理（提交 `1a7ced7f`）。

### 首轮已核实通过的关键不变量

- `L084` 减仓/救险豁免：`rolling_unwind`、`cross_unwind`、`revert`、`stop`、`timeout`、`manual`、`MarginGuardian`、失衡 `flatten` 与第二腿对冲均不被遥测惩罚、`l2FlipBlocked` 或 5s 短窗波幅门禁拦截。
- `l2FlipBlocked` 在 `arb-adaptive.ts`、`engine.ts`（`evaluateSampleSteps` / `gateOf` / `strategyProblem`）与 `backtest.ts` 全链路一致生效，覆盖手动固定上下轨。
- `l2_band + parallel_ioc` 保护滑点公式受控、低成交率不再追价加宽，启动迁移 `l2_parallel_ioc_slip_01` 单事务幂等执行且 `persistableArbConfig` 保持 `v0.255.0` 无损反序列化兼容。
- `5s` 短窗波幅观测自动过滤未来时间戳与超龄报价，冷启动 `< 2` 点不误杀，越过窗口自动解除不锁 300s；前端严格零内联样式与公式口径一致。

## 二、二轮 R3 增量复审（只读，`flash` 模型，`92d4b287..1a7ced7f`）

- **复审结论**：**通过合并门槛（0 P0、0 P1、0 P2、0 P3）**。
- 逐项核验关闭：`l2UnwindBand*` 在惩罚冷却期保持 `3.8` 零跳升且下游调用均一致；`inspectKuangeAlignment` 无重复标签；分支已准确变基 `974a7ae2`（`v0.255.0`），测试默认 `l2ShortVolMult = 3` 与 5 项新境界测试有效闭合；`setPairMode` 后 `syncBrakes()` 时序完整且已由定向集成测试覆盖。

## 三、已验证检查（基于 `1a7ced7f`；纯文档后续补录无源码改动）

- 类型检查：`pnpm check` 通过。
- 后端定向单测与集成测试：`node --test --test-reporter=dot test/dex-arb-adaptive.test.ts test/dex-l2-arb.test.ts`、`node --test --test-reporter=dot test/dex-l2-net-flip.test.ts`、`node --test --test-reporter=dot test/dex-live.test.ts test/dex-live-net-close.test.ts test/dex-margin-guardian.test.ts test/dex-spread-hotpath.test.ts test/varlighter.test.ts test/dex-hyperliquid.test.ts test/dex-maker-paper.test.ts` 全部通过。
- 前端单测与构建：`node --test --test-reporter=dot web/test/varlighter-arb-form.test.mjs web/test/varlighter-arb-viz.test.mjs`、`pnpm build:web` 通过。
- 双视口无头浏览器验收：`node --test --test-reporter=dot web/browser/varlighter-arb-loading.test.mjs`（`1280×800` 与 `390×844`）通过（0 控制台 error、0 CSP 违规、0 API 失败、0 横向溢出、0 内联 `style=`）。

## 四、未覆盖范围与后续跟进

- 全量测试分片、ShellCheck 与 Linux systemd 验收由 GitHub Actions 分支及主线 CI 执行覆盖。
- 真实线上服务器 700–1050 ms Hyperliquid `placeBatch` 往返下 `NVDA`/`SNDK` 分化抬轨、`4–10 bps` 收敛与 5 秒波幅门禁的实盘成交质量将在发版上线后按 [docs/live-results.md](../live-results.md) `v0.255.1` 栏位实盘核实。
