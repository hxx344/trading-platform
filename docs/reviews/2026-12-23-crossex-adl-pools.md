# 2026-12-23 CrossEx ADL 池子容量展示审查

R2，新增各所公开接口的只读采集和持仓区展示。审查基线 `23b66f7a..2556007c`，增量复核 `2556007c..153119be`。变基到主线 `64ca79ed` 后，两笔提交对应 `bbe2b7c6`、`c592c92b`，复核后的修正为 `73e91f8f`，变基无冲突，与主线新增改动只共同涉及模块索引。没有存储、配置和凭据变更，可直接退回正式版 `v0.363.0`（`64ca79ed`）。

## 范围

- 后端：新增 `src/crossex/adl-pools.ts`，`src/crossex/{module,types}.ts` 和 `src/service/module-registry.ts` 接入 `GET /api/crossex/adl-pools`。
- 前端：新增 `web/src/crossex/CrossExAdlPools.tsx` 和 `adl-pools-form.ts`，接入 `CrossExAccount.tsx`、`CrossExPage.tsx` 和 `crossex.css`。
- 测试与文档：`test/crossex-adl-pools.test.ts`、`web/test/adl-pools-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/crossex.md`、`docs/module-index.md`。

## 审查

首轮由隔离作者上下文的审查者按 D1–D7 只读核查，P0 为 0，P1 为 0，确认不影响核仓、下单、ADL 自动只减和生命周期主流程。增量复核由另一名审查者完成，确认首轮问题已关闭。

| 问题 | 处理 |
| --- | --- |
| P2 Gate 行情字段无效的合约被丢弃，同池持仓偏低而无提示 | `153119be` 将这类合约纳入核对，不能确认属于其他池时计入无法核对数 |
| P2 持有超过 4 个合约时接口返回 400，面板一直失败 | `153119be` 当前组合优先，最多显示 4 个并注明总数 |
| P3 面板没有错误边界、缺失值带单位、停服与失败路径缺测试 | `153119be` 补齐 |
| P2（复核）历史不足 3 天的合约被当作其他池，没有提示 | `73e91f8f` 改为同池、不同池、无法判断三种结果，无法判断的计入无法核对数 |
| P3（复核）数字 0 的涨跌幅显示为缺失 | `73e91f8f` 修正并补测试 |

复核后的修正照审查建议实施，由作者自审、单测和真实接口核对，没有再做一轮独立审查。

## 验证

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。`test/crossex-adl-pools.test.ts` 和 `web/test/adl-pools-form.test.mjs` 共 17 项通过。
- 首轮提交上 `test/crossex-execution.test.ts` 132 项、`web/browser/crossex.test.mjs` 全部 34 项通过。修正后重跑池子容量用例，1280 和 390 宽度无横向溢出，无内联样式。
- 变基后重跑 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、上述 17 项和 `web/browser/crossex.test.mjs` 全部 34 项，均通过。
- 四所公开接口实测读取成功。Gate 约 1000 个合约用时约 107 至 111 秒核对完，没有失败。KORU 与 EWY 落在同一个 54 合约的池，无法核对数为 0。
- 未运行：真实账户与服务器部署。Gate 未公布分组，同池为推断，无法向官方核实。全量测试与 Linux 专项由 CI 执行。
