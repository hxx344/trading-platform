# 2026-12-11 原油四腿支持 Variational 交易所执行（R3）

- 方案与回滚：[docs/oil.md 第 14.2 节](../oil.md#142-var-四腿下单方案r3-方案定案与实施记录)，回滚版本 `v0.264.0`（`f7d28f1a`）。
- 范围：`src/contracts.ts`、`src/connector.ts`、`src/native-spread/details.ts`、`src/live/binance.ts`、`src/live/bybit.ts`、`src/live/okx.ts`、`src/live/variational.ts`、`src/oil/execution-policy.ts`、`src/service/feishu.ts`、`src/service/main.ts`、`src/sim-venue.ts`、`web/src/dual-leg-form-shared.ts`、`web/src/oil-form.ts`、`web/src/trading-shared.tsx`、`web/src/OilPage.tsx`、`scripts/dev-hynix.ts`、`test/variational-oil.test.ts`、`test/four-leg.test.ts`、`test/oil-form.test.ts`、`test/oil-rules.test.ts`。

## 首轮独立审查（`r3_reviewer`，高深度档）

范围：首个功能基线提交（变基前 `0c5608fa`，变基对齐 `f7d28f1a` 后对应 `77267fda`）。

| 级别 | 发现 | 处理 |
| --- | --- | --- |
| P2 | 初始基线基于 `v0.263.0`，`origin/main` 已前移至 `f7d28f1a`（`v0.264.0`），且 `docs/oil.md` 登记回滚版本仍为 `v0.263.0` | 已修：`git rebase origin/main` 对齐 `f7d28f1a`，`docs/oil.md` 回滚版本更正为 `v0.264.0` |
| P2 | `test/variational-oil.test.ts` 缺 `connector.quote(..., { quantity })`、`oilPairPolicy.quoteQuantity` 实证与 `expectedAssetClass` 冲突/目录错误品类用例；`test/four-leg.test.ts` 缺 Var `acknowledged` 不可撤转人工与 `not-sent`/`rejected` 用例；缺变基后动态移除 Var 账户降级与 1280/390 浏览器验收记录 | 已修：分别在 `test/variational-oil.test.ts` 与 `test/four-leg.test.ts` 补齐失败与询价传参用例；变基后实跑 `pnpm build:web`、`web/browser/hynix.test.mjs` 与 `scripts/dev-hynix.ts` Playwright（1280/390 含动态剥离 Var 账户回落）并记录 |
| P3 | `src/service/main.ts` `notifyVarRemovalBlocked` 告警前缀仍写 `【原生跨所】` | 已修：改为中性前缀 `【执行账户】` |

## 增量复审（`r3_reviewer`，轻量档 `flash`）

范围：增量修复提交 `77267fda..152bf47d`（4 个文件，+155/-3）。结论：原两项 P2 与一项 P3 均已逐条闭环，未改动函数签名/状态机/数据库/锁键/鉴权分支，无需升级深审，无新增 P0/P1/P2/P3，满足合并门槛。

## 已运行与未运行

- **已运行（通过）**：`pnpm check`、`pnpm build:web`、`node --import=./scripts/test-stdout-guard.mjs --test --test-reporter=dot` 覆盖 `test/variational-oil.test.ts`、`test/four-leg.test.ts`、`test/oil-form.test.ts`、`test/oil-rules.test.ts`、`test/oil-rules-form.test.ts`、`test/four-leg-metrics.test.ts`、`test/four-leg-order-ack.test.ts`、`test/contract.test.ts`、`test/variational-send-fence.test.ts`、`test/native-spread.test.ts`、`test/native-spread-details.test.ts`、`test/executor.test.ts`、`test/feishu-alerts.test.ts`、`test/feishu-card.test.ts`、`web/test/order-confirm.test.mjs`、`web/test/page-transport.test.mjs`、`web/test/api.test.mjs`、`web/browser/hynix.test.mjs`（7/7），以及 `scripts/dev-hynix.ts` Playwright 1280x800 / 390x844（含动态账户降级与 `FourLegMetrics` 验证，控制台与资产错误为 0，水平溢出为 0）。
- **未运行**：真实账户 Variational `BZ`/`CL` 接口询价、下单、活动委托与持仓读取（真钱未实测）；`test/oil.test.ts`（Windows 目录 `fsyncSync` 报 `EPERM`，以 Linux CI 为准）。

## 结论

P0、P1 为 0；P2、P3 已全部修复并经增量复审闭环，满足合并与发布门槛。
