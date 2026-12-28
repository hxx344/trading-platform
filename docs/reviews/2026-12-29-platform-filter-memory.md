# 全平台筛选记忆与跨条件查询隔离

2026-12-29，R2。改动限浏览器只读筛选与显示，不改服务端、交易权限、下单或数据库。回滚至已核实有完整签名附件的 [v0.406.0](https://github.com/hxx344/trading-platform/releases/tag/v0.406.0)（`9fb37829`）。旧版本会忽略新增的偏好字段，无须迁移服务端数据。

## 范围

- 功能提交 `9fb37829..745b7f41`，三次增量为 `745b7f41..79cccb4d`、`79cccb4d..19bf6dc9`、`19bf6dc9..3d113204`。核对 8 个工作区 31 个导航入口及展开、折叠、详情子面板。[逐页覆盖与边界](../frontend.md#全平台筛选记忆)中列出新增偏好，也核对了既有的合约价差、资金费率排行等入口。
- 功能与修复涉及 `web/src/` 下共享筛选、总览、绩效、持仓、资产、行情监控、价差、资金费、DEX、期权、链上和系统等 49 个源文件，`web/browser/` 17 个浏览器测试文件、`web/test/list-filters.test.mjs` 及 5 份模块与索引文档。可用 `git diff --name-only 9fb37829..3d113204` 核对文件清单。
- 自审核对首次加载、切页、刷新、重置、失效选项、临时定位及存储受限。相对时间重新计算，日志用本地时间，监控历史沿用 UTC。只读持仓账户筛选按交易所和内部标识匹配可用目录，不保存账户名、凭据、交易选腿、下单草稿或确认状态。查询从首页开始，恢复不会启动交易、手动同步或导出。

## 独立审查与处理

首审在隔离上下文只读核对 `9fb37829..745b7f41` 和直接调用路径。P0 为 0，P1 两组。下列各项在 `79cccb4d` 修复。

| 级别 | 问题及处理 | 验收证据 |
| --- | --- | --- |
| P1-1 | DEX 预测挂单遥测只接收当前配对与窗口，撤下不匹配的数据、统计，不再以主视图的全量记录兜底。自适应曲线将时长纳入查询范围，回包的配对、时长均须匹配。 | `varlighter-maker` 拦截首屏 500 和配对不符，核对空白指标、表格与重试。`varlighter-arb-loading` 挂起 6 小时请求并返回 24 小时响应，核对旧图和统计撤下、错误提示与刷新恢复。 |
| P1-2 | CoW、循环贷历史与操作审计切换条件时清除旧列表、游标及相关计数。 | `apyx-vault-binding`、`security-audit` 在旧条件有下一页时制造新条件首页 500，核对旧行和翻页入口消失，重试使用新条件且无旧游标。 |
| P2 | 补齐合约价差图手选天数、原生跨所两腿 5/10 档。 | `monitor-loading-ranking`、`monitor-loading-stability` 和 `native-spread-timed` 覆盖普通入口、链接、30 天快捷入口与两腿分别恢复。 |
| P2 | DEX 账户图分场所保存。Var 详情图与合约价差图分键，切主窗口及重置时清除详情覆盖值。CrossEx 全部成交只保存成功且绑定匹配的手动选择。 | `dex-accounts`、`list-filters`、`crossex-history` 覆盖刷新、来回切换和旧标签页翻页不回写。 |
| P2 | 校验本地日期各分量往返一致，拒绝被自动进位的 2 月 30 日和 24 点。 | `web/test/list-filters.test.mjs`、`tab-resume` 覆盖异常输入、倒置区间、清空与恢复。 |
| P3 | 更正持仓筛选仍为临时状态的旧注释。 | 核对 `AssetPositions.tsx` 及双视口目录失效用例。 |

独立增量复审只读相应修复、直接调用方和测试。第一轮复审确认以上问题均已闭环，另发现一项 P2，第二轮确认该项修复并提出一项分页 P2。

- `19bf6dc9` 将审计命中数未取得与真实零条分开。校验、导出和列表查询的失败状态分开显示。浏览器用例先复现查询失败时显示了零条，修复后验证查询失败时显示“—”、校验操作保留查询错误、重试恢复、成功空结果为零。
- `3d113204` 修复审计翻页时全量匹配数变为零却保留旧表格。核对 `src/security/audit-log.ts` 查询总数不带翻页游标。桌面与手机宽度先复现旧表格与空结果并存，再验证仅显示空结果，刷新可重新获取记录。

第三轮独立复审 `19bf6dc9..3d113204` 确认分页归零问题已修复，没有新增 P0–P3。上述两组 P1、五组 P2 和一项 P3 均已闭环。

## Windows 原生验证

`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 及 `git diff --check` 通过。核对文档新增的 23 处相对引用。以下命令按实际分组列出。定向测试 735 项通过，增量复跑其中 460 项。浏览器按用例去重后 177 项通过，相关交互覆盖 1280 和 390 宽度，部分图表入口及失败路径使用单一视口。复用未受修复影响的通过结果。

```powershell
node --test --test-concurrency=2 --test-timeout=90000 web/test/list-filters.test.mjs web/test/funding-arb-form.test.mjs web/test/funding-arb-multi-leg-form.test.mjs web/test/funding-ranking-form.test.mjs "web/test/perpetual/*.test.mjs" web/test/varlighter-form.test.mjs web/test/varlighter-arb-form.test.mjs web/test/varlighter-maker-form.test.mjs web/test/token-regime-form.test.mjs web/test/exdiv-arb-form.test.mjs test/news-page.test.ts test/options-iv-form.test.ts test/var-screener-page.test.ts test/funding-arb-strategies.test.ts web/test/apyx-exec-form.test.mjs web/test/cap-yt-exit.test.mjs web/test/cap-yt-form.test.mjs web/test/crossex-form.test.mjs web/test/crossex-insights.test.mjs web/test/crossex-portfolio.test.mjs web/test/crossex-spread.test.mjs web/test/external-arb-form.test.mjs web/test/native-pair-rates.test.mjs web/test/options-form.test.mjs web/test/varlighter-arb-viz.test.mjs test/asset-format.test.ts test/apyx-page.test.ts test/crowdsec.test.ts test/dependency-history.test.ts test/logs.test.ts test/metrics-and-logs.test.ts test/monitor-web.test.ts test/monitor-funding-history.test.ts test/monitor-goldoil.test.ts test/monitor-oil.test.ts test/monitor-hynix.test.ts test/options-performance.test.ts test/security-audit.test.ts web/test/audit-web-analytics-ops-benchmark.test.ts web/test/audit-web-analytics-ops-fixes.test.ts
node --test --test-concurrency=2 --test-timeout=90000 web/test/list-filters.test.mjs "web/test/perpetual/*.test.mjs" web/test/varlighter-form.test.mjs web/test/varlighter-arb-form.test.mjs web/test/varlighter-maker-form.test.mjs test/var-screener-page.test.ts web/test/apyx-exec-form.test.mjs web/test/crossex-form.test.mjs web/test/native-pair-rates.test.mjs web/test/varlighter-arb-viz.test.mjs test/apyx-page.test.ts test/logs.test.ts test/metrics-and-logs.test.ts test/security-audit.test.ts
node --test --test-concurrency=1 --test-timeout=90000 web/browser/overview.test.mjs web/browser/analytics.test.mjs web/browser/asset.test.mjs web/browser/observability-logs.test.mjs web/browser/security-audit.test.mjs web/browser/crowdsec.test.mjs web/browser/crossex-history.test.mjs
node --test --test-concurrency=2 --test-timeout=90000 web/browser/monitor.test.mjs web/browser/monitor-loading-tabs.test.mjs web/browser/monitor-loading-stability.test.mjs web/browser/hynix.test.mjs web/browser/native-spread-timed.test.mjs web/browser/cap-yt.test.mjs web/browser/varlighter-arb-loading.test.mjs web/browser/dex-accounts.test.mjs web/browser/varlighter-maker.test.mjs web/browser/token-regime.test.mjs web/browser/options-custom.test.mjs web/browser/options-ai-multi-group.test.mjs web/browser/crossex-insights.test.mjs web/browser/crossex-portfolio.test.mjs web/browser/crossex-books.test.mjs web/browser/funding-arb.test.mjs web/browser/funding-arb-multi-leg.test.mjs web/browser/list-filters.test.mjs
node --test --test-concurrency=2 --test-timeout=90000 web/browser/tab-resume.test.mjs
node --test --test-concurrency=2 --test-timeout=90000 web/browser/monitor.test.mjs web/browser/funding-arb.test.mjs
node --test --test-concurrency=2 --test-timeout=90000 web/browser/monitor-loading-ranking.test.mjs web/browser/native-spread-timed.test.mjs web/browser/dex-accounts.test.mjs web/browser/varlighter-arb-loading.test.mjs web/browser/list-filters.test.mjs web/test/list-filters.test.mjs
node --test --test-concurrency=1 --test-timeout=90000 web/browser/varlighter-maker.test.mjs web/browser/varlighter-arb-loading.test.mjs web/browser/native-spread-timed.test.mjs web/browser/security-audit.test.mjs web/browser/crossex-history.test.mjs web/browser/observability-logs.test.mjs web/browser/tab-resume.test.mjs web/browser/monitor-loading-stability.test.mjs
node --test --test-concurrency=1 --test-timeout=90000 --test-name-pattern="DEX 自适应切换窗口|预测挂单 M1" web/browser/varlighter-maker.test.mjs web/browser/varlighter-arb-loading.test.mjs
node --test --test-concurrency=1 --test-timeout=90000 --test-name-pattern="Var 标的筛选|CrossEx 全部成交按需|两类历史|DEX 资产页签" web/browser/list-filters.test.mjs web/browser/crossex-history.test.mjs web/browser/apyx-vault-binding.test.mjs web/browser/dex-accounts.test.mjs
node --test --test-concurrency=2 --test-timeout=90000 --test-name-pattern="安全加固 2FA 设置" web/browser/security-audit.test.mjs
```

- 初跑绩效移动端等待后台同步超时，同用例单跑和 `web/browser/analytics.test.mjs` 整组 4 项复跑通过。并行浏览器中一次资源加载失败，串行重跑通过。
- Var 来回切换窗口、日志坏日期先用新增断言复现失败，修复后通过。修正测试夹具中盘口范围、加载图标选择器和拦截响应头，重新验证遥测、示波器和分页场景。两组定向复跑分别为 2/2 和 4/4。两轮审计增量各自复跑 2/2。
- 仅用隔离浏览器、替身接口及测试数据。本地未运行完整 Linux 测试，交由主线 CI 验收。未连接真实交易服务或部署服务器。
