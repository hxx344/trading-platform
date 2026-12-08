# Apyx 执行默认参数放宽、双所资金费率门禁与循环贷平仓精简 独立 R3 审查记录

2026-12-09，**R3 高风险**（CoW/Kyber 与 Morpho 闪电循环贷策略默认风控参数放宽、Hardcoded 门禁去重、Hyperliquid/Binance 双所 STRC 年化资金费率较小绝对值开仓门禁、`$0.10` 低 CR 退出与冷钱包护栏对齐、`scripts/apyx-rollback-config.ts --target v0.231.0` 离线回滚收敛，以及精简闪电循环贷平仓约束并移除借款利率高低对平仓的干预）。方案、影响面与回滚前置步骤见 [docs/apyx.md](../apyx.md) §21。

- **提交范围**：`588b7665..cef91116`（`588b7665` `v0.231.0` 为 `origin/main` 基线，`175c3ba0` 为变基对齐后的 R3 功能基线，`cef91116` 为首轮审查闭环修复）
- **回滚版本**：`v0.231.0`（`588b7665`，回退前停服执行 `node scripts/apyx-rollback-config.ts --data-dir /var/lib/trading-platform --target v0.231.0` 离线将 `< 0.5` 的 `minCappedCr` 夹回 `0.5`、`> 300` 的 `hedgeMaxSpreadBps` 夹回 `300`）

## 首轮独立 R3 审查（`origin/main..2c566a6a`）

结论：`P0=2、P1=1、P2=3、P3=1`（由上下文隔离的 `R3 Independent Reviewer` 依据 `511fa7a5..2c566a6a` 与最新 `origin/main` 对照完成）。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P0 | 原提交 `2c566a6a` 基于旧基线 `v0.230.0`（`511fa7a5`）未对齐 `origin/main`（`588b7665` `v0.231.0`，含 `018feb6d` `v0.230.1` Apyx P1-1~P1-3），直接合并会回退 P1-2/P1-3 与 `v0.231.0` 并引发 `exitMaxBorrowApyPct` 冲突。 | 已修：变基对齐 `origin/main`（`588b7665`），形成重整基线 `175c3ba0`；完整保留 `018feb6d` 的 P1-2（`reduceRiskBlockingTxs` / `txHasSeenReceipt`）与 P1-3（`exec-store.ts` / `kyber-engine.ts` 碎单桶合仓）及对应测试；明确移除依赖已取消键 `exitMaxBorrowApyPct` 的 P1-1（`resolvePostOpenUtilizationCap` / `post_open_borrow_apy_exceeded` 等）；同步修正 `docs/apyx.md` §21 节号与 `v0.231.0` 回滚基线。 |
| P0 | `minCappedCr = 0.20`（校验下限 `0.10`）与循环贷 `hedgeMaxSpreadBps`（最高 `500`）超出 `v0.231.0` 启动校验（`minCappedCr ∈ [0.50, 0.99]`、`hedgeMaxSpreadBps ∈ [10, 300]`），且文档原声称“回滚后在设置页回调重保即可”与构造函数同步 `invalid_config` 导致 `/api/apyx/*/config` 503 拒启不符。 | 已修：`scripts/apyx-rollback-config.ts` 新增 `--target v0.231.0`（`rollbackApyxConfigForTarget`，`v0.205.0` 亦同步夹回越界字段），按 L063 只读预检 `-journal`/`-shm` 并 `0600` 独占冷备后将 `apyx-exec.sqlite`/`apyx-flash-loop.sqlite` 越界配置夹回旧版范围，完整保留 Kyber/`apyusd-apxusd`/钱包/游标；`docs/apyx.md` §21.3 删除错误表述并改写为停服离线收敛三步；在 `test/apyx.test.ts` 补齐 CLI、dry-run、幂等与保留状态单测。 |
| P1 | 循环贷冷钱包护栏 `FLASH_LOOP_GUARD_UI_BOUNDS` 与 `ApyxLoopVaultPanel.tsx` 仍以 `$0.20` 截断，CoW v3 `recommendCowVaultGuardDraft` 对 `apyUSD` 仍用 `fullNav >= 0.20`，低 CR（`< 0.20`）场景推荐回退默认值或校验被拦。 | 已修：将 `maxBuyPriceMinRaw` / `minSellPriceMinRaw` 与面板提示调至 `$0.10`（`10_000_000n`），`recommendCowVaultGuardDraft` 第 636 行放宽至 `fullNav >= 0.11`；更新并补充 `test/apyx-flash-loop-page.test.ts` 与 `test/apyx-vault-deploy.test.ts` 低净值用例。 |
| P2 | 当 Binance 缺失资金费率周期导致 `snap.strc.fundingAnnualized === null`、而 Hyperliquid 有效负资费通过 `evaluateStrcFundingGate` 时，`executeOpenLoop` 第 6446 行向 Net EV 求解器静默传入 `0%`。 | 已修：`src/apyx/flash-loop-engine.ts` 在主资费无效/`null` 时调用 `evaluateStrcFundingGate` 读取有效所资金费率传入 `solveOptimalFlashLoopSize`（主资费非 `null` 时保持原主口径）；在 `test/apyx-flash-loop-engine.test.ts` 补齐 `hlFunding=0` 开仓与 `-195%` 拒单对比用例。 |
| P2 | `submitExitSellOrderForPosition` 在 `computeExitSellPricing` 夹回 `0.10` 后叠加 CoW 报价与 `exitDiscountBps` / `0.985` 未再次夹回 `0.10`，CR `$0.10` 边界紧急退出算出 `0.09985` 被 Vault `minSellPrice = $0.10` 护栏拒绝。 | 已修：`src/apyx/exec-engine.ts` 在 `computeSellOrderAmounts` 前增加 `Math.max(0.1, finalSellLimitPrice)`；在 `test/apyx-exec-vault.test.ts` 用 VM Vault 补齐 `$0.10` 边界紧急退出用例。 |
| P2 | `evaluateStrcFundingGate` 在 `venues` 分支中，当条目同时缺少 `fundingUpdatedAt` 与 `updatedAt` 且 `fundingAtMs` 为空时，传 `nowMs` 仍被 `isFreshFundingTs` 判为新鲜。 | 已修：`isFreshFundingTs` 增加 `requireTs` 参数并在 `venues` 分支显式传 `true`（缺时间戳拒收并 fail-closed），保留旧标量分支无 `fundingAtMs` 单测兼容；在 `test/apyx.test.ts` 补齐单测。 |
| P3 | `flash-loop-types.ts:140`、`hedger.ts:1617`、`flash-loop-engine.ts:274,2101` 注释与 `docs/apyx.md` §21.1 未说明 `hedgeMaxSpreadBps=250` 联动平空常规上限 `500 bps` 与终轮应急 `1000 bps` 硬顶的放大变化。 | 已修：同步更新 4 处源码注释并在 `docs/apyx.md` §21.1 明确披露常规 `500 bps` / 终轮 `1000 bps` 口径。 |

## 二轮增量复审（`175c3ba0..cef91116`）

结论：由上下文隔离的 `R3 Incremental Reviewer Round 2` 完成增量复审，首轮 7/7 项问题全部闭环，`git merge-base` 与 `exec-store.ts`/`kyber-engine.ts`/P1-2/P1-3 保留、`018feb6d` P1-1 清理、`$0.10` 前后端闭环及离线回滚夹回均核对无误；**新发现：`P0=0、P1=0、P2=0、P3=0`**，满足 R3 合并门槛。

## 已运行验证（基于源码终版 `cef91116`）

- 类型检查：`pnpm check` 通过。
- 前端构建：`pnpm build:web` 通过（502ms，零 CSP/内联样式告警）。
- 测试套件（源码与测试文件在运行后未再修改）：
  - `node --test --test-reporter=dot test/apyx-flash-loop-engine.test.ts` — 通过；
  - `node --test --test-reporter=dot test/apyx-exec-regressions.test.ts` — 通过；
  - `node --test --test-reporter=dot test/apyx-exec-cow-positions.test.ts` — 通过；
  - `node --test --test-reporter=dot test/apyx-exec-vault.test.ts` — 通过（34 项全部通过）；
  - `node --test --test-reporter=dot test/apyx.test.ts test/apyx-exec.test.ts test/apyx-backfill.test.ts test/apyx-asset-nav.test.ts test/apyx-cow-eip712.test.ts test/apyx-kyber-eip712.test.ts test/apyx-kyber-engine.test.ts test/apyx-vault-deploy.test.ts` — 全部通过；
  - `node --test --test-reporter=dot test/apyx-flash-loop-codec.test.ts test/apyx-flash-loop-infra.test.ts test/apyx-flash-loop-page.test.ts test/apyx-l205-hedger.test.ts test/apyx-morpho-vault.test.ts test/apyx-vault-guard.test.ts test/apyx-wallet-finality.test.ts test/apyx-auto-resume.test.ts` — 全部通过；
  - `node --test --test-reporter=dot test/apyx-alerts.test.ts test/apyx-flash-loop-alerts.test.ts test/rollback-preview.test.ts` — 全部通过；
  - `node scripts/apyx-rollback-config.ts --help` — 通过。
- 真实无头 Chrome 浏览器验收（1280×800 与 390×844，零横向溢出、零 CSP 报错、零 `/assets/` 与 `/api/apyx/` 404）：
  - `node --test --test-reporter=dot web/browser/apyx-vault-binding.test.mjs web/browser/apyx-vault-deploy.test.mjs` — 通过；
  - 替身后端 `scripts/dev-apyx.ts`（`--port 4749`）访问 `#/apyx`、`#/apyx/trade`（`minCappedCr=0.15` 保存 200）、`#/apyx/flash-loop`（`minCappedCr=0.15` & `hedgeMaxSpreadBps=450` 保存 200）全部通过。

## 未运行（交由 Ubuntu CI / 实盘自行核对）

- 真实主网以太坊交易与 Binance / Hyperliquid 账户实盘发单；
- `pnpm test` 全量 6 分片测试及 Linux 安装 / systemd 验收（随 `git push --atomic origin HEAD:main v0.232.0` 自动在 Ubuntu CI 运行并作为发布门禁）。
