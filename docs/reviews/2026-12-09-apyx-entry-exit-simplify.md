# 代码审查记录：Apyx 入场出场参数简化

- **日期**：2026-12-09
- **风险等级**：R3（改变 CoW 与循环贷实盘开仓条件、循环贷入场配置结构；不改链上合约、SQLite 表结构与 HTTP 路由）
- **基线与回滚版本**：`v0.234.1`（`c712709b`）。开发与审查对照的是 `v0.233.0`（`c369c469`），两者的 Apyx 代码相同（`git diff v0.233.0 v0.234.1 -- src/apyx web/src` 中没有 Apyx 文件）
- **范围**：变基到 `v0.234.1` 后的 `1ca54e1a` 及其后的复审收尾提交（审查时为 `e4f4c74d`），方案与回填见 [docs/apyx.md](../apyx.md) 第 22 节
- **结论**：第 1 轮 `CHANGES_REQUESTED` → 修复后第 2 轮增量复审 **`PASS`**

## 变更范围

- 后端：`src/apyx/exec-types.ts`、`src/apyx/exec-engine.ts`、`src/apyx/kyber-engine.ts`（仅注释）、`src/apyx/flash-loop-types.ts`、`src/apyx/flash-loop-engine.ts`、`src/apyx/flash-loop-math.ts`
- 前端：`web/src/apyx-exec-form.ts`、`web/src/ApyxTradeTab.tsx`、`web/src/apyx-flash-loop-form.ts`、`web/src/ApyxFlashLoopTab.tsx`、`web/src/ApyxLoopVaultPanel.tsx`
- 测试：`test/apyx.test.ts`、`test/apyx-page.test.ts`、`test/apyx-auto-resume.test.ts`、`test/apyx-exec-cow-positions.test.ts`、`test/apyx-exec-regressions.test.ts`、`test/apyx-flash-loop-engine.test.ts`、`test/apyx-flash-loop-infra.test.ts`、`test/apyx-flash-loop-page.test.ts`、`web/browser/apyx-vault-deploy.test.mjs`

## 第 1 轮独立审查发现与处置

首轮由只读的高深度审查者审查未提交的工作区，没有单独的基线提交。

1. **`[P1]` 自动开仓的回退路径不检查借款利息与净期望收益**（`src/apyx/flash-loop-engine.ts`）
   - 取消 `maxMorphoBorrowApyPct` 门禁后，`forceExternalRateSizing` 生效或本地 Curve 池数学参数缺失时，自动开仓走 `planFlashLoopSizing`，没有任何利率约束；v0.233.0 在这条路径上有 30% 利率上限兜底。
   - **修复**：`src/apyx/flash-loop-math.ts` 把求解器的净期望收益计算搬成 `computeOpenNetEvBreakdown`，新增 `estimateFlashLoopOpenNetEv`；引擎在回退路径的规模规划之后对非手动开仓复核，低于 `FLASH_LOOP_MIN_NET_EV_USD` 就按规模规划失败处理（降档或 `sizing_rejected`）。
   - **测试**：`test/apyx-flash-loop-engine.test.ts`「自动开仓不经求解器定规模时仍按持有期借款利息复核净期望收益」；`test/apyx-flash-loop-infra.test.ts` 里与求解器结果一致、极端利率为负、池子总量缺失时保守估算三项断言。
2. **`[P2]` 旧配置开着阶梯且基础休市线或目标 LTV 高于各档时，升级后持仓线下降，可能多一次休市预降杠杆**
   - **处置**：属于第 22.2 节已确认的设计（基础三项不再参与），不改代码；在 `docs/apyx.md` 第 22.4 节写明触发条件与规避办法。没有补这一升级场景的测试。
3. **`[P2]` 测试缺口**
   - **修复**：回退路径测试见第 1 条；`test/apyx-flash-loop-infra.test.ts` 新增「v0.233.0 校验对基础三项的约束」断言，保护回滚兼容。
4. **`[P3]` 登记未处理**：`quotePreview` 仍按配置本金预览、不按金库余额缩量；`forMevShare` 选项已无调用方；`strcCooldownSec` 校验文案仍写「急跌熔断冷却」；`docs/apyx.md` 历史章节里关于 `discountLadderEnabled` 默认值与 `maxMorphoBorrowApyPct` 的旧描述未加「已被第 22 节取代」的标注。文档第 22.2、22.3、22.6 节的措辞已按实现改正。

首轮已核查且未发现问题的维度：本金缩量在规模规划、求解器、报价复核、链上参数与持仓记录之间的一致性与小数位；写出配置对 v0.233.0 校验的兼容；CoW 基本面门禁在 apyUSD 开关切换时的基线行为；STRC 熔断删除后的残留依赖与状态视图兼容；前端隐藏键原值携带与高级区报错展开。

## 第 2 轮增量复审

新开的只读审查者只看第 1 轮 P1 修复涉及的函数、直接调用方与对应测试，结论 **`PASS`**，P0、P1 为 0。审查者的子会话无法执行命令，测试结论来自读代码，并依赖作者提交前的运行结果。

已核查：两条回退触发条件与 MEV-Share 预瞄都经过新复核；实盘模式下借款利率读不到时在 `checkOpenSafetyGates` 更早处被 `morpho_apy_missing` 拒绝；复核不通过后的降档与抛错与求解器分支对称；`estimatedApyOut18` 的单位与未扣滑点的口径与求解器一致；`estimateFlashLoopOpenNetEv` 写死的持有天数、对冲往返成本、原生生息与贿赂占比与求解器在引擎调用处实际生效的默认值一致；求解器搬移前后的浮点运算顺序逐行相同；这次修复不需要升级为深度审查。

1. **`[P2]` `forceExternalRateSizing` 这条触发条件没有引擎测试**：登记未补。现有引擎用例覆盖的是本地池数据缺失这一条，两条触发条件走同一个 else 分支。
2. **`[P2]` 本地池数据缺失时，净期望收益按未含冲击的现货价估算，询价后不再复核**：登记未改，偏差只出现在 5 美元门槛附近；已写入 `docs/apyx.md` 第 22.6 节。
3. **`[P3]` 引擎用例的正则不能区分是哪条路径拒绝的**：已把断言改为匹配回退路径专有的「按交易后借款利率」。
4. **`[P3]` 求解器的文档注释落在了 `OpenNetEvParams` 上方**：已移回 `solveOptimalFlashLoopSize`。
5. **`[P3]` 观察模式下借款利率读不到时两条分支都不检查净期望收益**：基线行为，只影响模拟盘，保持现状。

## 已运行

- `pnpm check`（exit 0）
- `node --test test/apyx*.test.ts`（521 通过）
- `node scripts/test-browser.mjs web/browser/apyx-vault-deploy.test.mjs`（实际运行全部 45 个浏览器用例，全部通过）
- 首轮修复前运行、之后未改页面源码：`pnpm build:web`、`test/feishu-card.test.ts`、本机无头 Chrome 1280 与 390 宽度验收 CoW 与循环贷参数区（分区、报错自动展开、保存后隐藏键保持原值、无横向溢出、无页面错误与 CSP 报错）
- 20,005 个随机配置核对：新版校验后写出的配置没有被 v0.233.0 的校验拒绝

## 未运行

- `pnpm test` 全量（由主线 CI 覆盖）
- 真实链上交易与真实 Binance 接口
- 放开门禁后的实盘触发频率没有数据：引擎不落盘拦截原因，「主要拦利润」的判断来自代码推断
