# 合约价差入口与 CrossEx 委托页审查

2026-12-20，R3。涉及交易组合选择、草稿初始化、盘口身份与确认提示。无凭据、权限、发单、账本、配置或数据库变更。

## 范围与方法

- 初审固定区间 `bc384b64..2a4b1749`，增量复审 `2a4b1749..3806a542`。作者按 D1 至 D7 自审，首审与增量复审均隔离作者上下文，使用高深度只读审查。复审按问题、调用方、失败路径及验证结果核对增量。
- 合入前主线发布 v0.338.0，按规则同步至 `35619c8b`。`git range-diff` 确认 `2a4b1749` 与 `5b1d2f04`、`3806a542` 与 `29f48cf8` 的补丁分别相同。最后复审 `29f48cf8..cae4b5a9`，交付代码区间为 `35619c8b..cae4b5a9`。
- 涉及 web/src 的 App、route-parse、workspace-nav、monitor/MonitorPage、monitor-perpetual 的扫描表、详情、行操作、导入与样式，以及 crossex 下的页面、组合栏、盘口、持仓、历史、草稿、入口、状态和样式。原生合约排除规则由 native-spread-form 移到 src/live/native-symbols，逻辑不变。src/crossex 仅 catalog 和 types 增加 Hyperliquid 分市场标识。
- 对应测试为 test/crossex-multi-pair.test.ts、web/test/crossex-entry.test.mjs 和 web/browser 下的 crossex、monitor-loading。模块说明见 [CrossEx](../crossex.md)、[监控](../monitor.md) 与[模块索引](../module-index.md)。

## 审查结果

入口仅传两份合约代码，不传金额、账户、价格或确认信息。未启用模块时不显示。点击重核报价时效，直链按同标的、同单位、跨场所核对并验证新鲜目录，无法唯一确认时显示重试和返回。切换方向清空金额与预览。旧任务、在途和残腿处理保留，启动仍需独立预览与确认。

首审 P0 为 0，P1 三项、P2 一项。

| 编号 | 原因 | 处理与回归证据 |
| --- | --- | --- |
| P1-1 | 同名异物可绕过监控行校验 | 入口、直链、同标的价差共用合约映射。验证 Gate EDGE、Lighter AI、Aster AI/MEME、股票同名、倍率、别名拒绝，ETH、KORU 正例保留。 |
| P1-2 | KORU 切空腿保留旧组合，对冲提示与实际方式不一致 | 切换清除原 pair。分别从 Gate/OKX 与 Gate/Binance 导入并双向切换，验证 Maker 市价无保护限价、限价 IOC 和滑点文案。 |
| P1-3 | 监控无法确认 Hyperliquid 单笔上限，目录与当前行情可能属于不同分市场 | 从价差导入只提供主盘行情。验证缺限额时无委托、主盘恢复显示五档，异盘和缺规格均隐藏盘口，零写入。手动选其他组合的原有权限不变。 |
| P2-1 | 通用组合可能将 KORU 空仓摘要误读为账户总仓位 | 标注 KORU 三腿配对、盈亏及表格归属。通用加仓及继续执行确认按主腿标的显示。浏览器用非零 ETH 持仓核对摘要和数量。 |

第一次增量复审核实三项 P1 均已解决。P2-1 仍有一处资费摘要的空仓提示未标明范围，追加修复并在 ETH 持仓为 2 的浏览器用例中验证。第二次增量复审确认只改展示与断言，最终 P0、P1、P2 均为 0。导入页保留同一 Hyperliquid 主盘合约时，即使更换另一腿也保持只读。

## 验证与回滚

- Windows 原生 `pnpm check`、`pnpm build:web` 与 `git diff --check` 通过。
- `node --test web/test/crossex-entry.test.mjs web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs web/test/perpetual/monitor-link.test.mjs web/test/native-spread-form.test.mjs test/crossex-multi-pair.test.ts` 通过 80 项。
- `node --test --test-timeout=55000 web/browser/crossex.test.mjs web/browser/monitor-loading.test.mjs` 通过 31 项。隔离服务与替身账户，检查桌面和手机场景。补充模拟 ETH 盘口一档开仓价差 22.95 bp，320、360、390、768、1024、1280 宽度无页面横向溢出。
- 主线同步后重新运行 `pnpm check`、`pnpm build:web` 以及 6 项入口、预设和模块开关浏览器用例，均通过。最后资费文案修复后重跑两项构建检查、`node --test web/test/crossex-form.test.mjs`（36 项）及 `node --test --test-name-pattern="从价差打开|持仓风险温度计" --test-timeout=55000 web/browser/crossex.test.mjs`（2 项），均通过。其他未变场景复用前述结果。
- 未调用真实交易所、凭据桥或真实账户，未部署服务器。Linux 全量检查和签名由发布 SHA 的主线 CI 与发布工作流执行。
- 回滚到 [v0.338.0](https://github.com/hxx344/trading-platform/releases/tag/v0.338.0)，已核实主线 CI、签名发布成功和八件锁定附件。先停止新任务并核清在途、持仓与残腿，保留原配置及数据，再按已有安装流程切回。
