# 外部套利统计时段、自动回补与 RH 满页核对

2026-12-21，R2。以 `25a55e73` 为基线，功能提交 `814611c9`，增量修复 `3dba01c0` 和 `fcc2a526`。回滚到已核实正式版和八项附件的 [v0.344.1](https://github.com/hxx344/trading-platform/releases/tag/v0.344.1)，不迁移数据库或配置。旧版明细仍按总览时段显示，可能需要重新手动回补。

## 范围与验证依据

- `src/service/analytics/{http,export,types}.ts`、`external-arb/{types,attribution,sync,time-windows,ethereum-sync,hyperliquid-sync,lighter-sync,rh-history}.ts`。外部专项查询与导出单独支持 180 和 365 天，其他接口保留原参数集合。面板与总览分别读取。修复前，365 天只用于回补，查询仍默认 30 天。
- `web/src/analytics/{AnalyticsPage,ExternalArbPanel}.tsx`、同目录 `analytics-model.ts` 和 `external-arb-form.ts`、`web/test/external-arb-form.test.mjs`、`web/browser/analytics.test.mjs`、`test/analytics-{auto-sync,external-arb,rh}.test.ts` 及 [模块文档](../analytics.md)。沿用原页面，无工作台对应模块。
- 自审和本地 Codex Security 固定差异风险核对覆盖 `25a55e73..fcc2a526`，`git diff --binary --no-ext-diff` 的 SHA-256 为 `63f872ec6d36917935e5921eb9c2c8a99b7d04fd2560a7bfdfd51adc4ad5a2fd`。只读报表错算风险中等。查询和导出仍要求登录会话，扩大时段不授权访问新来源。仅使用当前 Binance 修订下的有效历史进度，原只读复核、拒权清理及自动化排除不变。续读令牌和原始编号不进入报表。未改交易、凭据、授权和库结构。

## 独立只读审查

首审 `25a55e73..814611c9` 发现三项 P1。逐项用隔离数据复现并修复。

| 问题 | 处理及失败路径 |
| --- | --- |
| P1-1 RH 末笔复核时同一编号被改到窗口外，误判已完整 | `3dba01c0` 在按窗口丢弃记录前检查已见编号，冲突时保留缺口。成交与资金费分别核对时间、旧金额和状态。 |
| P1-2 TWAP 满页提前扩大范围，旧库缺左界时遗漏较早 STRC 切片 | `3dba01c0` 保留原水位并重新核对目标内的切片。覆盖 2,000 条满页、新旧游标、停机和第 300 天的成交。 |
| P1-3 近期 Morpho 流水先于早期归属证据分类而被漏记 | `3dba01c0` 分开抓取与归因，优先保存前缀。增量复审 `814611c9..3dba01c0` 确认前两项已关闭，第三项在跨轮的 20 个重叠区块中仍可复现。`fcc2a526` 区分前缀与近期分页截断，前缀补齐后读取失败也保留重叠。合成 2,400 块的早期记录和 3,490 块的 80,000 USDC 借款均入账。 |

最后一次独立增量复审仅核对 `3dba01c0..fcc2a526`，确认 P1-3 关闭，未发现新增 P0–P3。复审者另运行三项相关用例和一次内存模拟，覆盖重叠区内截断后从安全块 3,487 续读。三轮审查均未修改文件。P0、P1 和待登记 P2 均为零。

## 实际检查

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`git diff --check` 通过。针对早期请求错误、RH 第 11 页后空读和上述三项 P1 均观察到修复前失败。
- `node --test --test-timeout=60000 test/analytics.test.ts test/analytics-external-arb.test.ts test/analytics-auto-sync.test.ts test/analytics-rh.test.ts web/test/external-arb-form.test.mjs` 通过 66 项。另有 `test/read-token.test.ts` 和 `test/architecture.test.ts` 共 51 项通过，后续仅调整采集和测试，复用该结果。
- `pnpm build:web` 通过。对生产页面包运行 `node --test --test-timeout=60000 web/browser/analytics.test.mjs`，1280×800 和 390×844 两项通过。检查截图、范围切换、旧 STRC 和 Morpho 记录、导出、手动同步、会话、CSP 与横向溢出。最后一次后端区块续读调整不改变页面或浏览器替身数据，复用结果。
- 未运行真实来源、账户、服务入口和服务器升级。截图本身不能证明 RH 的实际页尾或历史总数。无法核实完整性的来源继续标明缺口。Linux 全量及发布签名由正式提交的主线 CI 与发布工作流验收。
