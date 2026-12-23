# CrossEx 双腿价差走势审查

2026-12-23 至 12-24，R2。用户在双腿盘口中查看所选组合价差。对照工作台 `7745181` 的 CrossEx 交易页，沿用本平台的 React、SvgPlot 和设计令牌。仅消费已核对的普通盘口和已有合约监控小时线。未改交易、账户、权限、配置或数据库。说明见[模块文档](../crossex.md#双腿价差走势2026-12-23r2)。

## 范围与方法

- 作者按 D1 至 D7 自审。隔离作者上下文的独立只读首审为 `64ca79ed..5bad14a8`，第一次独立增量复审为 `5bad14a8..3b6a21d7`。
- 同期主线增加 ADL 池子容量。用 `v0.364.0` 的 `f75e8cb0` 建立独立发布工作树，移入上述两笔前端改动，两份文档保留双方新增章节。两笔 `git diff -U0 -- web` 的稳定 patch-id 逐一比对相同，对应 `5e04e973` 和 `5cba8222`。第二次独立增量复审为 `5cba8222..0f89e6e3`。手机注释换行 `4acd75ed` 为 R1 自审。
- 交付代码区间为 `f75e8cb0..4acd75ed`，涉及 `web/src/crossex/` 的 `CrossExPage.tsx`、`CrossExMarket.tsx`、`CrossExSpreadChart.tsx`、`spread-series.ts`、`crossex.css` 以及 `web/test/crossex-spread.test.mjs`、`web/browser/crossex.test.mjs`。同步更新 `docs/crossex.md`、`docs/module-index.md` 及本记录。

## 发现与处理

- P1 一项。同秒内的更新未推进单腿时钟，WS 回退到较早 REST 后可能接入旧价，当前读数也可能留在首样。分别记录已见的最新源时刻，图例跟随最新有效报价，曲线按秒保留首样。第一次复审发现 B 腿规格待确认时 A 腿有效时刻仍被丢弃。第二次修复独立传入暂停状态，先推进两腿时间再停止采样。已复验同秒更新、单腿倒序、停更满 6 秒、规格待确认与恢复断线。
- P2 两项。OKX 规格暂缺时曾重置图表，改用按完整合约保留的原生代码，浏览器验证缺失与恢复期间时间窗口、单位不变。回滚版本同步到当前发布基线。
- 最终复审通过，未遗留 P0、P1、P2。核对多空反向、异标的原币单位、同名合约排除、历史对齐与身份校验、断点、过期、重试和切腿清理。正式版附件已核实的回滚版本为 `v0.364.0`。按既有流程核清在途任务后回退，图表无数据迁移。

## 验证

在 Windows 原生环境、独立工作树与离线替身运行以下检查。

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check` 通过。
- `node --test web/test/crossex-spread.test.mjs web/test/crossex-entry.test.mjs web/test/crossex-form.test.mjs test/web-css.test.ts test/perpetual/price-history.test.mjs web/test/adl-pools-form.test.mjs` 通过 81 项。
- `node --test --test-name-pattern='持仓区按腿显示 ADL 池子容量|双腿价差走势|双盘口独立推送|规格切换后|通用双腿预设栏|四所双向选择|从价差打开|导入 KORU|导入 Hyperliquid|KORU/EWY 隔离' web/browser/crossex.test.mjs` 通过 10 项。使用 1280×800 和 390×844 浏览器检查配对、图例、单位切换、键盘读数、未启用监控时的重试、断源和缺失小时，无 CSP 异常或页面横向溢出。
- R1 换行调整后重跑页面构建、CSS 测试及双腿价差走势浏览器场景，复查双视口截图，其他检查复用相同代码结果。
- 未连接真实账户或交易所，未在本地运行 Linux 全量回归，交给正式发布 CI。未部署服务器。

## 发布检查补记（2026-12-24，R1）

首个发布候选 `v0.365.0` 的[主线 CI](https://github.com/hxx344/trading-platform/actions/runs/51376073423) 在 test (2) 拦住了旧路径断言。价格校验移到 `spread-series.ts`，`web/test/audit-web-core-trade-fixes.test.ts` 仍从 `CrossExMarket.tsx` 查找。原标签保留。后续修订只改测试和记录。保留原校验断言，增加买卖两侧零价、负价、无穷、非数、非法文本和有效报价的行为测试。Windows 原生 `node --test web/test/audit-web-core-trade-fixes.test.ts web/test/crossex-spread.test.mjs` 25 项、`pnpm check`、`pnpm lint:ts` 均通过。页面、服务和构建输入未变，复用前述前端验收。
