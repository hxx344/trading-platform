# DEX 价差预测挂单亏损根因修复 独立 R2 审查记录

2026-12-09，**R2 中风险**（观察模式预测挂单的信号与双时间尺度基差模型、自适应参数公式、模拟盘软/硬超时与同标的跨场所开仓互斥、候选视图展示；不涉及实盘签名下单、凭据鉴权、SQLite 表结构变更或部署脚本）。方案、影响面与回滚基线见 [docs/dexspread.md](../dexspread.md) §66.10。

- **提交范围**：`fcc191bb..22ad5765`（`c1b25c27` 功能基线，`22ad5765` 审查边界修正）
- **审查方式**：两轮独立只读子代理审查（`flash` 模型，上下文与作者隔离）
- **回滚版本**：`v0.224.1`（`fcc191bb`，无 SQLite 结构或配置键变更，可直接无损回退）

## 首轮独立 R2 审查（`fcc191bb..c1b25c27`）

结论：`P0=0、P1=0、P2=4、P3=1`。

已核实无问题的关键路径：

- `src/varlighter/maker-signal.ts`：快（60s）/ 慢（30min）双时间尺度半衰期、冷启动半衰期展开与 5 分钟线性预热逻辑；开仓 `basisEL` 买/卖双侧非对称扣减（惩罚侧 100%，补贴侧扣 `1.5 * basisElVolBps` 且封顶 `±15 bps`）；持仓成本锚定平仓公式 `breakevenExitE = vwapHedgeL + (entryE - entryL)` 与 `closePositionWithLegs` 精确一致、`hedgePending === true` 门控、三阶段衰减与减仓毒流/改挂非对称防抖。
- `src/varlighter/maker-adaptive.ts`：1-tick 盘口 `minQuoteOffsetBps = clamp(min(0.85 * tick, 0.25 * sprE), 0, 8.0)`、`minEdgeBps` 纳入 `0.75 * spreadLBps` 与高基差波动惩罚、恒正 `exitEdgeBps >= 0.2` 及不变量守卫（`0.2 <= exitEdgeBps <= minEdgeBps - 0.5`、`minQuoteOffsetBps + 5 <= maxQuoteOffsetBps`）。
- `src/varlighter/maker-paper.ts`：软/硬双阶段 `maxHoldSec`（`1x–2x` 仅在双边实时吃盘 `execGrossUsd >= 0 && execNetUsd >= 0` 时撤在途单后提前落袋，小幅浮亏留给让利 ALO 且不消耗 L084 `closeRetries`；`stop_loss` 与 `>= 2x` 硬上限走原 L084 无条件减险）；同标的跨场所互斥与 `stepPairs()` 统一预推进在途挂单。
- `src/varlighter/maker-engine.ts`：`view()` 透传 `basisElVolBps` 与 `openPosition` 成本锚字段、在 `candidates[].blocker` 透出同标的占用提示，与 MCP 只读视图及前端页面完全兼容。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P2 | `stepPairs` 排序比较器对不同标的返回 `0`，违背严格弱序；当同标的竞对在列表中被其他标的隔开时可能影响排序分组。 | 已修：`src/varlighter/maker-paper.ts` 改为先按 `entropySymbol` 字典序分组排序，并在 `test/dex-maker-paper.test.ts` 穿插无关标的回归验证。 |
| P2 | 冷启动前 4 拍（`ebCount/lbCount < 5`）`effectiveBasisElBps` 返回 `0`，`observeAdaptive` 直接传入 `rawBasisElBps` 会把配对固有结构基差计入 `basisElVolBps` 并在 180s 半衰期下持续偏高。 | 已修：`src/varlighter/maker-paper.ts` `observeAdaptive` 仅在 `basis.ebCount >= 5 && basis.lbCount >= 5` 后传递 `rawBasisElBps`。 |
| P2 | `BasisDecompositionTracker.updateEntropy`/`updateLighter` 在 `at <= last*At` 提前返回前即递增 `ebCount`/`lbCount`。 | 已修：`src/varlighter/maker-signal.ts` 仅在首次采样或 `at > last*At` 时递增样本计数。 |
| P2 | 同标的切权 `minDwellMs` 读取了原持单配对的静态 `config.pairs[ownerPairKey]` 而非自适应生效值；缺少空单（`side = 'sell'`）成本锚测试。 | 已修：`src/varlighter/maker-paper.ts` 改读 `getAdaptiveTracker(ownerPairKey).resolve(ownerRawCfg, nowMs).effective.minQuoteLifeMs`；`test/dex-maker-signal.test.ts` 补齐空单阶段 1 对称成本锚验证。 |
| P3 | `docs/dexspread.md` §66.10 阶段 1/2 目标文字表述与代码 `targetPnl + roundTripCostFloorBps` 有微差。 | 已修：同步更新 `docs/dexspread.md` §66.10 描述使其与代码完全一致。 |

## 二轮增量复审（`c1b25c27..22ad5765`）

结论：首轮 5/5 项问题全部闭环，未改动共享契约或引入大范围重构，无回归、无需升级深审。**新发现：`P0=0、P1=0、P2=0、P3=0`**（另顺记未来若同一 `entropySymbol` 扩展至 ≥3 个对冲场所时可将同标的内比较器改为直接按 `sb - sa` 排序，当前双场所无影响），满足 R2 合并门槛，同意放行。

## 已运行验证

- 类型检查：`pnpm check` 通过。
- 前端构建：`pnpm build:web` 通过。
- 单元测试（修复后最新代码运行）：
  - `node --test --test-reporter=dot test/dex-maker-signal.test.ts test/dex-maker-paper.test.ts test/mcp-readonly.test.ts test/dex-trade-commands.test.ts web/test/varlighter-maker-form.test.mjs`（70 项全部通过）。

## 未运行（交由 Ubuntu CI）

- `pnpm test` 全量 6 分片测试及 Linux 安装 / systemd CI（本机为 Windows，随原子推送至 `main` 与发布标签后由 GitHub Actions 在 Ubuntu runner 自动覆盖）。
- 未改动前端页面与样式，未执行浏览器验收。
