# CrossEx 下期杠杆年化

2026-12-30，R2。自审及独立只读审查的固定范围为 `eb9e4090..f107a1bb`。只涉及 `web/src/crossex/desk-insights.ts`、`web/src/crossex/CrossExInsights.tsx`、`web/{test,browser}/crossex-insights.test.mjs`、[组合收益说明](../crossex.md#下期杠杆年化2026-12-30r2) 和模块索引。已核实 [v0.426.0](https://github.com/hxx344/trading-platform/releases/tag/v0.426.0) 正式版及九项锁定附件，可直接回退，无配置或数据迁移。

## 审查结论

- 逐腿按带符号实仓名义和费率算下期收付，按各自有效周期折为每小时 USD 收付，合计乘 8,760。下期净年化仍除以主腿名义绝对值。杠杆年化直接除以本组两腿按账户汇率折算的在仓初始保证金之和，未使用已舍入的年化、整户保证金、任务预留或目标杠杆。
- 已核对持仓明细、共享持仓投影、组合归属和未决标记。共享腿、空仓、残腿、保证金不全或非正、配对冲突、账户和行情过期时不显示杠杆年化。原空仓配比试算保留。无新请求、持久化或交易变更。
- 独立审查未发现 P0、P1、P2 或 P3 问题，无待修项。

## 验证

- Windows 原生 `git diff --check`、`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。`pnpm quality:plan` 判定为单模块，`pnpm quality:test` 所选 10 个单测文件通过。独立审查复跑收益单测 11 项通过，另核对四种多空方向、过期、账户错误和空仓。
- `node --test web/browser/crossex-insights.test.mjs` 两项通过。使用生产构建和替身后端，在 Chrome 的 1280 和 390 宽度核对工作台、组合收益和配对资金费。主腿名义 100 USD、两腿初始保证金 4 和 5 USD，分别显示 +32.85% 和 +365%。换绑缺一腿保证金时撤下杠杆年化。无页面异常、CSP 违规或横向溢出，读取场景无新增写请求和下单。
- 追加替身检查主腿名义 100 USD、保证金合计 20 USD 的例子，两项分别为 +9.13% 和 +45.66%。切换至共享腿及空仓，杠杆年化均为「—」。
- 未连接实盘、真实交易所或服务器。Linux 全量回归及签名交由正式发布工作流。

~~~quality
{"reviewed":"f107a1bbb15ee9eead202738894cadb6d8577483","findings":[]}
~~~
