# 代码审查记录：`dexspread` `l2_band` 协调单跨精度不可交易粉尘容忍与多片分摊护栏（R3）

- **日期**：2026-12-09
- **范围**：
  - 提交区间：`07b9af31..6f6d358f`（变基到 `v0.236.0` `07b9af31` 后的 `5239fb59`、`6f6d358f`，对应审查时的 `91d82a2b..b8119809` 即 `a7544e07`、`b8119809`；另含本审查文档提交）
  - 涉及文件：`src/varlighter/live.ts`、`test/dex-l2-net-flip.test.ts`、`docs/dexspread.md`、`docs/reviews/2026-12-09-dexspread-l2-dust-mismatch.md`
- **风险等级与审查方式**：R3（高风险，涉及实盘协调单 `step === 'settle'` 净持仓修平边界、`settleL2NetExec` 多片分摊与 `open` 态单边残余判定）；首轮高深度独立只读审查（`pro` 档，审 `91d82a2b..a7544e07`）+ 二轮轻量独立增量复审（`flash` 档，审 `a7544e07..b8119809`）。
- **回滚版本**：`v0.236.0`（`07b9af31`，零 SQLite 表结构与配置键变更，回滚无需数据迁移）。

## 审查结论

### 首轮独立审查（高深度 `pro` 档）
- **统计**：P0 = 1，P1 = 1，P2 = 2，P3 = 2。
- **问题与修复处置（全部已在 `b8119809` / 变基后 `6f6d358f` 修复闭环）**：
  1. **[P0] `src/varlighter/live.ts` 多片非跨零让渡只检查汇总 `tailCapA`/`tailCapB`，未校验下游切片健康**：
     - 风险：旧片已自带粉尘（如两片 `1.858/1.8583` 对称减仓 `1.858/1.858`）或尾片很小（如三片 `2.000/2.000` + `0.001/0.001` + `0.001/0.001` 或紧容量 `1.999/2.000` + `0.001/0.0003`）时，仅单腿让渡 `stepA` 会把下游切片推入超 `tolB` 或单边残余。
     - 修复：抽取共享纯规划器 `planL2NetAllocations`，在 `step === 'settle'`（门控 `withinCoarseDust`）与 `settleL2NetExec` 共用；非跨零多片分摊遇首个不健康切片时，成对搜索 `(dA, dB)` 候选并对剩余全部尾片完整模拟 `runGreedy`，仅当所有切片均健康（双零或双腿非零且 `|leftA * ratio - leftB| <= coarseB * 1.05`）且零未分摊余量时返回 `allHealthy: true`，否则 fail-closed 拒绝豁免并走 `reduceOnly` 修平/转 `stuck`。
  2. **[P1] `src/varlighter/live.ts` `step === 'settle'` 仅在 `mismatchExec` 为真时计算 `netA`/`netB`**：
     - 风险：多片各带粉尘累计超 `tolB`（如两片 `1.858/1.8587` 合计差 `0.0014 > 0.00105`）后经对称成交（`5.000/5.000`）翻仓时，因 `mismatchExec === false` 跳过修平，静默晋升失衡新仓。
     - 修复：始终优先从实时锁定目标切片 `active.get(spec.id)` 汇总 `liveOldA`/`liveOldB`（无目标切片时回退 `meta.oldTotalA`/`B`）计算 `netA`/`netB`/`deltaA`/`deltaB`，只要 `hasExec && (mismatchExec || mismatchNet)` 即进入修平判断。
  3. **[P2-1] `test/dex-l2-net-flip.test.ts` 回归覆盖缺口**：更新用例 2 断言，新增用例 `4a`–`4d`（携带粉尘对称减仓、三片小尾片、紧容量尾片、`ratio = 10` B 腿清零让渡）与 `5a`–`5b`（累计粉尘对称翻仓、`expectedPrice = 0` 拒绝豁免）。
  4. **[P2-2] `docs/dexspread.md` §73 文档缺口与过时行号**：补齐 `netA * netB < 0`、`mismatchNet`、`planL2NetAllocations` 全尾模拟、`expectedPrice <= 0` fail-closed 与 `open` 态 `step / 2` 修正，移除硬编码行号。
  5. **[P3-1] `belowExchangeMin` 缺少 `expectedPrice` 有效性保护**：增加 `validPrice = Number.isFinite(expectedPrice) && expectedPrice > 0`，无效报价时 `belowExchangeMin` 恒为 `false`（fail-closed）。
  6. **[P3-2] 移除未使用的局部变量 `repairQuotes`**：已清理。

### 二轮独立增量复审（轻量 `flash` 档）
- **统计**：首轮 6 项问题全部验证闭环（**6/6 Passed**）；**P0 = 0，P1 = 0，P2 = 0，P3 = 0**（**满足合入与发布门槛**）。

## 已核实内容
1. 线上 `xyz:SNDK`（3 位小数）⇄ `io:SNDK`（4 位小数）跨零翻仓产生 `0.0003 SNDK`（约 `$0.026 < $10`）跨精度不可交易粉尘时，协调单跳过必败 `reduceOnly` 修平直接正常晋升新仓，后续 `open` 态续推与 `reconcile()` 零误差。
2. 四条安全红线均严格守住：整腿全平单边残仓（`isFullCloseLeg` / `netA * netB >= 0`）、超过粗腿 1 步长失衡（含多片累计超 `tolB`）、高价可交易缺口（`>= minQuote` 且 `>= minBase`）、异常报价（`expectedPrice <= 0`）及无全尾健康分摊方案均不会豁免，照常发 `reduceOnly` 修平或有界转 `stuck`。
3. `open` 态单边残余阈值改为 `stepA / 2` / `stepB / 2`，消除 IEEE-754 `2.0 - 1.999 < 0.001` 浮点误判，与 `closing` 态容差一致且无死循环。

## 已运行验证（变基到 `07b9af31` 后）
- `pnpm check`：通过（0 TS 错误）。
- `node --test --test-reporter=tap test/dex-l2-net-flip.test.ts test/dex-l2-arb.test.ts test/dex-live.test.ts test/dex-rolling-inventory.test.ts test/dex-margin-guardian.test.ts test/dex-orders.test.ts test/dex-fast-pipeline.test.ts test/dex-service.test.ts`：8 组共 `182` 项（`178` 通过、`0` 失败、`4` 项 Windows 平台跳过）。

## 未运行
- 真实账户 `Hyperliquid io ⇄ xyz` 实盘撮合，以及本机 Windows 跳过的 POSIX 测试与 Linux systemd / 安装脚本 / 全仓 CI（交由主线 GitHub Actions 运行）。
