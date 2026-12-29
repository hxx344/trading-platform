# 2026-12-30 CrossEx 三栏工作台与双腿报价审查

## 范围与结论

- 本批基于 `84e4fbe7`。功能提交 `b2e55aeb`，增量修复 `92a13694`。涉及 `web/src/crossex/`、`App.tsx`、`route-parse.ts`、`styles.css`、已有详细面板的浏览器入口、相关单测和文档。默认页面和持仓展示按 R2，任务与全户控制按 R3。无后端、执行器、写入协议、持仓归属、权限或存储变更。
- 终态分组早期只读审查范围为 `a836d5e5..c7bc6e83`。工作台及分组整体由独立审查者只读审查 `2ca93346..7e820a4e`，另一名隔离审查者复审 `7e820a4e..eb8808f4`。同步资金费主线后 `git range-diff` 两项均等价，保留最新费率和账单回归。
- 已按 codex-security 在本地核查固定差异及直接相关的账户绑定、任务标识、只读、暂停、停止、条件退出和恢复确认。工作台复用原有控制与表单，不扩大授权。历史筛选不参与写入目标判定。没有未结 P0、P1 或 P2。
- 可回滚至 [v0.421.2](https://github.com/hxx344/trading-platform/releases/tag/v0.421.2)。已核实签名正式版及 9 个锁定附件。无数据迁移，升级或回退保留配置和账本，先核清在途订单和残腿。

## 审查项

| 编号 | 已核实的问题 | 处理与失败场景 |
| --- | --- | --- |
| 早期 P2 | 只验证了空仓终态收起 | `crossex-portfolio.test.mjs` 在组合收益中切到已结束仍有 EWY 残腿的组合，检查任务核对区仍可见，再检查空仓历史切换和零写入 |
| P1-1 | 名义比例可能随价格偏离 | `workbench-view.ts` 仅按已核实的精确数量配比标配平。测试覆盖名义偏离、指标未就绪、错组和数量不符 |
| P1-2 | 异标的价格之比可能误报为开仓价差 | `portfolio-form.ts` 让两个列表与行情图共同使用合约可比性检查。验证异标的、非等量、过期和 1000PEPE 折算 |
| P1-3 | 逐腿校准浮盈与账本汇总可能不同 | `workbench-view.ts` 和 `CrossExWorkbench.tsx` 统一汇总两腿，标注校准、降级或组合记录。验证校准、缺少明细、共享合约、错组和账户失效 |
| P2-1 | 恰好 15 分钟的断流未断开长图 | `spread-series.ts` 在短窗清空边界保留断点，`crossex-spread.test.mjs` 核对 900000 毫秒边界和一天窗口上限 |

## Windows 原生验收

- `pnpm check`、`pnpm build:web`、`git diff --check` 通过。最终 `node --test "web/test/crossex-*.test.mjs"` 125 项通过。导航测试 `node --test test/workspace-nav.test.ts` 5 项通过。
- 整体基线 `node --test --test-concurrency=2 --test-timeout=120000 "web/browser/crossex-*.test.mjs" web/browser/security-audit.test.mjs` 76 项通过。修复后工作台与条件退出 3 项通过。同步主线后重新构建并复跑 `crossex-portfolio`、`crossex-pairs`、`crossex-insights`、`crossex-books` 的 30 项浏览器测试，全部通过。其他无变化路径复用基线结果。
- 在替身站点检查 1680、1280 和 390 宽度。核对三线共用时轴、联动读数、异步断流、历史切换、持仓保留、折叠、搜索、CSP 和页面宽度。验证取消不写入，暂停、继续及停止保持本组任务与请求号，未发真实订单。
- 未连接真实交易所、运行真实服务或部署服务器。未使用 WSL。全量 Linux 验收、签名与正式发布由同一发布提交的 CI 及标签工作流执行。
