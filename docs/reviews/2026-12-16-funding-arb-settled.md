# 跨所资金费套利的已结算历史与回本

2026-12-16，R2。基线 `dfed3cf0`（v0.288.2），功能提交 `5b1d2924`，修复提交 `3a90432b`。回退至 v0.288.2 无需迁移数据或配置。

范围包括 `src/funding-arb/{feed,settled,snapshot,types,alerts}.ts`、`web/src/FundingArbPage.tsx`、`scripts/dev-funding-arb.ts`、`test/funding-arb{,-alerts}.test.ts`、`web/browser/funding-arb.test.mjs` 和对应模块、前端及经验文档。仅涉及公开行情、历史指标、页面和监控告警，无交易执行、权限、存储结构或部署变更。

## 独立审查

首轮由独立只读子代理核查 `dfed3cf0..5b1d2924`，在 Windows 原生 Node 以离线替身复现 4 个 P1 和 1 个 P2。全部在 `3a90432b` 修复。

- **P1-1** 各组合截止时刻不同会将共用腿额外结算计入换腿提升。`types.ts` 中的 `comparableSettlements` 和 `settled.ts` 的窗口计算以所有腿的最早有效截止重算。测试覆盖两种截止先后和确有提升的组合。
- **P1-2** 失败腿旧截止截短了正常腿的累计区间。详情改为分别使用各腿有效截止并标明时间，测试核对失效侧过期和出错两种状态。
- **P1-3** 原候选实时反转退出时会被当作提升降至零。`alerts.ts` 记录目标、窗口和数据来源，恢复前重算原目标。测试覆盖候选消失、冷却结束和真实回落。
- **P1-4** 结算时刻提前、间隔不变时旧缓存到期过晚。`settled.ts` 在结算时刻平移后重建刷新计划，测试核对提前结算和常规跨周期。
- **P2-1** 单腿读取失败被误标为回补中。详情区分失败和不支持，验证不会暴露原始错误。

第二名独立只读子代理复核 `5b1d2924..3a90432b` 增量与直接调用方、失败用例，5 项均闭环，新增 P0、P1、P2 为零。旧正式版缺少目标信息的提醒保留原恢复逻辑。仅中间提交 `5b1d2924` 写过的无窗口目标信息不属于正式版升级路径。

## 验证

- Windows 原生 `pnpm check` 与 `pnpm build:web` 通过。`node --test test/funding-arb.test.ts test/funding-arb-alerts.test.ts` 通过 21 项，包含真实历史服务配离线读取器的分段回补、跨页 210 个组合、断档、时效、合约身份、400 隔离和关停。
- `node --test web/browser/funding-arb.test.mjs` 两项通过，检查 1280×800 和 390×844 下榜单、自选、详情、窗口和回本切换、方向互换、CSP 与页面溢出。基线有一次桌面告警勾选等待超时，定向重跑和修复后的两种视口均通过。
- 复用基线通过的 `node --test test/architecture.test.ts` 13 项与 `node --test web/test/funding-arb-form.test.mjs` 6 项，修复未跨层或修改表单逻辑。基线在本机以 868 个模拟标的、14,094 对、已齐备的模拟记录验证批次上限与窗口缓存，未用作线上耗时预测。
- 未访问真实交易所、账户、飞书或生产服务器。Linux 和完整回归由发布门禁的主线 CI 执行。
