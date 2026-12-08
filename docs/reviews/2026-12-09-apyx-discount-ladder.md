# Apyx 闪电循环贷动态折价阶梯入场 独立 R3 审查记录

2026-12-09，**R3 高风险**（Apyx Morpho 闪电循环贷 1–5 档动态折价阶梯入场、渐进累计负债解锁、休市开仓/持仓 LTV 双口径、0ms 与外部路由大单滑点降档、合约 `vaultMaxLtvBps` 硬钳制、以及前端阶梯编辑与金库静态护栏推荐联动）。方案、影响面与回滚路径见 [docs/apyx.md](../apyx.md) §19。

- **提交范围**：固定审查提交 `0369ef0f`（功能基线，对照 `fcc191bb`）与 `b8d9dd92`（首轮审查修复）；合入 `v0.225.1`（`a80b6c0d`）后无冲突变基至主线对应提交 `f08e0d4c` 与 `7ae3da0e`（非文档文件树哈希完全一致）
- **回滚版本**：`v0.225.1`（`a80b6c0d`，Apyx 代码与 `v0.224.1` `fcc191bb` 一致，含完整 `allowUnknown: true` 持久化兼容解析；回退时自动忽略 `discountLadderEnabled` 与 `discountLadder`，无需迁移数据库或重部署合约，未向 `FLASH_LOOP_V0206_ONLY_KEYS` 新增键）

## 首轮独立 R3 审查（`fcc191bb..0369ef0f`）

结论：`P0=0、P1=2、P2=4`。

已核实无问题的关键路径：

- 前后端配置校验与边界：`src/apyx/flash-loop-types.ts` 与 `web/src/apyx-flash-loop-form.ts` 保持 1:1 镜像校验（1–5 档、非空即校验、`minDiscountPct` 按市场 3%/4% 起递增且 `< maxDiscountPct`、`targetExitCrRatioPct > 100 - rung[0].minDiscountPct`、`maxDebtSharePct ∈ [5, 100]` 递增、LTV 非递减且休市 LTV `<=` 本档目标 LTV、`emergencyDeLoopLtvPct >= max + 3`、`maxTotalDebtUsdc = 0` 安全拦截）。
- 阶梯累计负债上限与金库护栏联动：`checkOpenSafetyGates`、`solveOptimalFlashLoopSize` 与 `planFlashLoopSizing` 均严守 `rungMaxTotalDebtRaw <= min(cfg.maxTotalDebtUsdc, vs.maxTotalDebt)` 及单笔增量债、本金与池流动性护栏；`recommendFlashLoopGuardDraft` 在关闭紧急低卖价保护时严守 `emergencyLtvBps = '0'` 且 `emergencyMinSellPrice === minSellPrice`。
- 回滚与兼容性：`FLASH_LOOP_V0206_ONLY_KEYS` 保持 10 项不变，持久化读库兼容 `allowUnknown: true`，前端遵循零内联 `style=` 与 L089 `mutateDraft` 乐观锁规范。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P1 | `executeOpenLoop` 的 `planFlashLoopSizing` 路径在 `vaultMaxLtvBps` 钳制前提前扣减 `maxSlippageBps`，当金库 `maxLtvBps`（如 6800）低于命中档位 LTV（70%/75%）时滑点裕度被钳制吞没，导致 `verifyQuotePostLtvAndDiscount` 抛 `409 post_quote_ltv_exceeded`。 | 已修：在 `src/apyx/flash-loop-types.ts` 为 `planFlashLoopSizing` 新增 `slippageMarginBps` 参数，确保先完成 `computeRealAnchorLtvCapBps`（含 CR 折算与 `vaultMaxLtvBps` 硬钳制）再扣减滑点并用于逐 wei 校对；在 `test/apyx-flash-loop-infra.test.ts` 与 `test/apyx-flash-loop-engine.test.ts` 补齐 6800 钳制及 CR 不重算回归。 |
| P1 | 存在 Curve 本地池数学且外部路由滑出高档触发降档时，`forceExternalRateSizing` 被误重置为 `false` 且 `hasWorseQuotedPrice` 比较基准错位，导致后续档位回跳使用乐观本地池 Sizing 并跳过同档自愈直接拒单。 | 已修：在 `src/apyx/flash-loop-engine.ts` 改用本轮 `attemptSizing` 隐含成交价作比较基准，外部劣价触发降档时保持 `forceExternalRateSizing = true` 改以外部价格经 `planFlashLoopSizing` 缩量重算；补充 2.5:1 深池 `localPools` 滑落至 Rung 1 与二次微滑点收敛回归。 |
| P2 | 休市期间从高档滑点降档到低档时，`executeOpenLoop` 循环体内未复核低档 `offHoursOpenMaxSafeLtvPct` 限制。 | 已修：在 `while` 循环头部补齐非 `manual` 休市投影 LTV 对目标档位 `offHoursOpenMaxSafeLtvPct` 的阻断校验，并在 `test/apyx-flash-loop-engine.test.ts` 补齐 `64% >= 63%` 拒单回归。 |
| P2 | `ApyxFlashLoopTab.tsx` 无链上 `vaultState`（观察模式）向 `previewFlashLoopLeverage` 传默认 `6800` 而非 `lltvBps - 400 = 8200`，与后端口径不一且误标 `cappedBy: 'vault_ltv'`。 | 已修：`previewFlashLoopLeverage` 新增 `hasOnchainVaultState` 并默认回退 `MORPHO_APY_USDC_LLTV_BPS - 400`，页面显式传入 `vs ? vs.maxLtvBps : (activeMarket.lltvBps - 400)` 与 `Boolean(vs)`，并补测 `test/apyx-flash-loop-page.test.ts`。 |
| P2 | 策略草稿有未保存改动（`draftState.dirty`）时，策略区 `maxLtvBps` 钳制 `Callout` 直接跳转 Owner 操作台，但操作台读取的是已落盘 `state.config`。 | 已修：在 `web/src/ApyxFlashLoopTab.tsx` 按 `draftState.dirty` 提示先点「保存参数」落盘后再点「按当前净值推荐护栏」，并在 `web/browser/apyx-vault-deploy.test.mjs` 实测文案切换。 |
| P2 | `docs/apyx.md` §19.2 将未改动的 `test/apyx-flash-loop-codec.test.ts` 列为修改文件。 | 已修：已同步清理 `docs/apyx.md` §19.1/§19.2/§19.4 清单并回填 [docs/frontend.md](../frontend.md)。 |

## 二轮独立增量复审（`0369ef0f..b8d9dd92`）

结论：首轮 2 项 P1 与 4 项 P2 全部真实闭环且失败路径测试断言有效；共享契约调用方（`planFlashLoopSizing` 与 `previewFlashLoopLeverage`）核验无回归、无需升级深审。**剩余问题：`P0=0、P1=0、P2=0`**，满足合入与发布门槛。

## 已运行验证（基于最终源码 `b8d9dd92`）

- 类型检查：`pnpm check` 通过。
- 前端构建：`pnpm build:web` 通过（✓ built in 946ms）。
- 单元测试（Windows 原生，`node --test --test-reporter=dot`）：
  - `test/apyx-flash-loop-codec.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`test/apyx.test.ts` 全部通过（含阶梯边界、`slippageMarginBps` 钳制后滑点留白、1:1 表单校验与 `hasOnchainVaultState` 回归）；
  - `test/apyx-flash-loop-engine.test.ts` 全部通过（含渐进负债解锁、休市双口径防震荡、0ms 本地与外部路由降档、6800 硬钳制下自动/manual 开仓与二次滑点自愈）。
- 真实无头 Chrome 浏览器验收（1280×800 与 390×844，零 `pageerror`、零 CSP 报错、零非必要控制台错误、零内联 `style=`、零横向溢出）：
  - `node --test --test-reporter=dot web/browser/apyx-vault-deploy.test.mjs web/browser/apyx-vault-binding.test.mjs`（9/9 通过）。

## 未运行（交由 Ubuntu CI）

- `pnpm test` 全量 6 分片测试及 Linux 安装 / systemd 验收，随原子推送至 `main` 与标签 `v0.226.0` 在 GitHub CI 自动运行；未使用真实资金或连接主网实盘。
