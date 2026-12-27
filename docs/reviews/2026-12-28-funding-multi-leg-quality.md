# 多腿求解的候选质量、配比和筛选

2026-12-28，R2。改动仅涉及[跨所资金费套利监控](../funding-arb.md#多腿求解的配比和达标筛选)的只读测算、接口投影和页面。可回退到已核实正式附件的 [v0.397.0](https://github.com/hxx344/trading-platform/releases/tag/v0.397.0)，前后端一起回退，无数据迁移。行情、账户权限、交易执行和服务配置保持原状。

## 范围和基线

- 功能差异 `df6628b4..6b6a42d2`，修复差异 `6b6a42d2..fac1300a`。首审在 `018fd29b..1f33f63c` 上隔离作者上下文进行。主线前进后用 `git range-diff 018fd29b..fc306fbc df6628b4..fac1300a` 核实两项补丁均相同。复审仅核查后一项增量、直接调用方和对应测试。
- 求解与接口涉及 `src/funding-arb/{multi-leg-returns,multi-leg-solver,multi-leg-types,feed}.ts` 和 `src/read-token.ts`。页面涉及 `web/src/funding-arb/{FundingArbMultiLeg.tsx,funding-arb-multi-leg-form.ts,funding-arb.css}`。
- 验收涉及 `test/funding-arb-multi-leg-{solver,http}.test.ts`、`web/test/funding-arb-multi-leg-form.test.mjs`、`web/browser/funding-arb-multi-leg.test.mjs`。同步 `docs/funding-arb.md`、`docs/frontend.md`、`docs/module-index.md`。

## 审查与复现

自审核对各标的双边等额、每所多空、共同有效采样与减震、结算截止时刻、缺成本降级、持有小时数和一次往返成本。历史优先的配比取两个情景下全组合净费差的较小值，避免把不同标的各自的低点当成同一情景。公开接口另作固定差异只读安全审查，未见权限放宽。会话与公共令牌共用测算数据，公共令牌仍逐字段投影，非法和重复筛选值都在求解前拒绝。

首轮独立审查未发现 P0，提出以下三项。新增断言在修复前复现了四腿漏选、单选六腿未截断，以及切换视图触发第三次求解和翻页耗时不一致。

| 等级 | 影响与修复 | 验证 |
| --- | --- | --- |
| P1-1 | 本金 100 U、单腿下限 160 U 时，最优点可能导致小腿不足，整组被丢弃。网格和坐标调整现在按候选权重对应的所需保证金检查所有腿，保留合规配比。 | 4、6、8 腿分别验证下限 160、130、100 U 有可行解，220 U 无解。四腿无解不会误记为减震不足。 |
| P2-1 | 单选 6、8 腿时，双所循环等待未启用的 4 腿池。三所枢纽也只在进入前检查一次。现按启用池检查保底量，切换枢纽时复核截止时间。 | 12 所 32 标的模拟进入生成阶段即超时，验证双所、三所枢纽及时截断且保留候选。 |
| P2-2 | 筛选、排序、分页重新限时求解会使同一快照计数漂移。现以 17 个求解参数和修订号缓存候选集，以 4 个展示参数生成最近一页，沿用源时效和 5 秒上限。 | 覆盖切页行序、计数、缓存调用次数、原视图不被修改、300 秒资金费边界、外部指标修订、公共令牌脱敏。 |

独立增量复审核对修复前的失败断言、修改后通过记录、默认与注入求解器、只读接口以及快照失效边界。三项均已关闭，未发现新的 P0、P1 或 P2，可合入。

## 检查与限制

Windows 原生执行以下检查。主线同步后重新执行类型检查、静态检查、网页构建、多腿求解与接口及表单 23 项、浏览器 4 项，均通过。其他未受主线变更影响的测试复用同一补丁的结果。

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-concurrency=3 'test/funding-arb*.test.ts' test/research-quant-audit-fixes.test.ts 'test/read-token*.test.ts' web/test/funding-arb-multi-leg-form.test.mjs` 通过 190 项。
- `node --test --test-timeout=60000 web/browser/funding-arb-multi-leg.test.mjs` 通过 4 项。1280×800 和 390×844 覆盖筛选、观察原因、无达标状态、展开冻结、陈旧提示和真实求解函数接入隔离数据。
- 另用 548 个标的、7 天的 673 个采样点、1 万 U 本金、72 小时、Taker、50 倍上限做合成压力对照，故意让一个缺费率场所出现极端费差。新旧各 4 轮都精算 31 组。旧版每轮 0 组成本齐全，修复后每轮 31 组齐全。该样本只用于检验缺成本挤占候选的问题，未回放用户的真实行情。限时搜索仍可能漏掉未评估组合。
- 未运行实盘、探针或服务器部署。Linux 全量和签名发布由正式发布工作流验收。
