# CrossEx 单腿平衡未实现盈亏校准

2026-12-22，R2。已发布基线 `d74ac016`（`v0.353.1`），功能区间 `d74ac016..3726ae09`（首审基线 `80db537c`，增量修复 `3726ae09`）。新增纯只读校准模块 `src/crossex/pnl-calibration.ts`，更新 `src/crossex/{ledger,service,types}.ts`、`web/src/crossex/{crossex-form.ts,CrossExAccount.tsx}`，新增 `test/crossex-pnl-calibration.test.ts`，补充 `web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`，同步[模块说明](../crossex.md#crossex-单腿平衡未实现盈亏校准2026-12-22r2)与[模块索引](../module-index.md)。

## 现场与范围

实盘截图显示 `KORU` 分批开仓（Gate 多 + Binance 空 `5,684.9` 股）发生一笔单腿买入（Gate 200 股 @ `6.286`）后执行一键平衡只减（Gate 卖 200 股 @ `6.274`），再续开一笔配对 200 股后，页面显示总未实现盈亏 `+61.8614 USDT`，而实际配对浮盈约为 `-15.78 USDT`。根因为交易所移动加权均价（MWA）在低价单腿加仓时拉低全仓成本价，而只减平仓不恢复原成本价，使约 `-80.04 USDT` 的账面差额转入已实现盈亏并向余仓注入约 `+77.64 USDT` 虚浮盈。

本次严格限定为只读展示校准：不改动下单、平仓、对冲、保证金/风控校验、`Account` / `PositionDetail` / `latestAccountCache`、`koreaView`、SQLite 表结构及写入路径。对四类平衡场景（开仓单腿+同腿 `br`、开仓单腿+对侧 `bh`、平仓单腿+对侧 `br`、平仓单腿+同腿 `bh`）对称建模，支持全量正向重演（Mode A）与存量部分历史逆向还原（Mode B），任一完整性前提不满足时严格 fail-closed 降级回交易所原值。

## 独立审查与闭环记录

首轮由隔离上下文的独立只读审查者按 `docs/code-review.md` R2 与 D1–D7 维度核查 `d74ac016..80db537c`；增量复审由新开的独立只读审查者仅核查 `80db537c..3726ae09` 及直接调用方与测试。

| 独立审查区间 | 实测问题 | 处理及对应测试 |
| --- | --- | --- |
| `d74ac016..80db537c` | P0：0。P1（4 条）：`executionsTruncated` 未消费；`resolveEqualQtyPartner` 对 `LEGACY_SYM_SET` 短路绕过 `koreaPair`/除息/非 1:1 组合校验；对侧空仓或短窗口遗漏历史 Case 2 `bh` 导致错配；单槽 `rebalance.lastResult` 被后续 `skipped`/`capped`/`failed` 覆写漏检。P2（3 条）：`createdMs=null` 未验 `order.at` 有限性及文档口径；缺 `markPrice` 跳过线性公式校验；前端混合态与 `extraSymbols` 隔离缺单测。P3（1 条）：平衡单前缀与 `isOpen`/`side` 一致性断言。 | `3726ae09` 逐条修复：截断即降级；先校验显式 `pair`（`ratioMode==='qty'`、`ratio===1`、排除 `navQtyRatio`/`indexQtyRatio`/`koreaPair`/同向）并禁止非 legacy 活跃持仓混入 legacy 推导；校验 `rowid >= symWindow[0].rowid` 区间无遗漏对侧成交；窗口内 `lastAutoAt` 或任意 `lastResult.at` 一律降级；全路径校验 `order.at` 有限性与 `markPrice > 0`；补充 `balKind`/`isOpen`/`side` 防御校验；在 `test/crossex-pnl-calibration.test.ts` 补 7 组失败路径断言、在 `web/test/crossex-form.test.mjs` 补混合态与 `extraSymbols` 隔离用例并同步 `docs/crossex.md`。 |
| `80db537c..3726ae09` | 独立增量复审逐条核验 8 项闭环、失败路径断言及 `service.ts` 直接调用方。 | 8 项全部闭环，剩余 P0: 0、P1: 0、P2: 0、P3: 0，无新引入回归，无需升级深审，满足 R2 合入门槛。 |

## 已核实关键路径

| 维度 | 核验结论 |
| --- | --- |
| MWA 数学与跨腿匹配 | 全量正向重演（0.05% 原均价交叉校验）、存量逆向还原（`backAmp <= 50` 误差放大上限）、多空统一 `deltaU = Q_now * (E_now - E_adj)`、`repairRealizedPnl` 财富守恒、`koru-i`/`koru-m` 乱序落库与部分对冲、实盘 `5,684.9` 股场景及全部 19 组 fail-closed 失败路径均核验通过。 |
| 缓存与隔离边界 | `service.ts` `recentExecsCache` 以 `book.revision` 为键（所有写入与 `pruneExecs` 经 `commit()` 原子递增），`history=0/1` 零额外请求且口径一致；`Account` / `PositionDetail` / `latestAccountCache` / `koreaView` 保持原值；`makerBase` 仅读取 `create_time`，`position_id` 零读取、零外泄。 |
| 前端展示与窄屏适配 | 顶部总浮盈卡片、`VENUES` 表格与 `extraSymbols` 表格主值/原值对照/悬停提示/混合降级告警一致；1280 与 390 宽度零横向溢出、零内联样式。 |

## 验收与回滚

- Windows 原生运行通过：`pnpm check`（5/5 契约与类型检查）、`pnpm lint:ts`（0 违规）、`pnpm build:web`（`80db537c` 通过，后续 `3726ae09` 未改动 `web/src`，复用该产物）、`node --test test/crossex-pnl-calibration.test.ts`（9/9）、`node --test web/test/crossex-form.test.mjs`（43/43）、`node --test test/crossex-execution.test.ts test/crossex-setup.test.ts`（含修复空执行记录后 `pruneCmds` 定向复验）、Playwright 浏览器验收 `web/browser/crossex.test.mjs`（`单腿后一键平衡未实现盈亏精准校准` 与既有的 `常驻持仓情况`、`持仓风险温度计`，1280 / 390 全通过）。
- 未在本地运行：全量 `pnpm test`、Linux 平台专项与 WSL（禁止使用 WSL），完整回归及签名发布由主线 CI 与发布工作流执行；未在真实实盘账户或交易所直接操作。
- 回滚目标：已核实附件完整的正式版 [v0.353.1](https://github.com/hxx344/trading-platform/releases/tag/v0.353.1)。本次为纯只读展示校准且零表结构迁移，回退无需数据清理，保留配置与账本直接退回即可。
