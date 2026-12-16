# 2026-12-17 跨所资金费全市场回补进度

R2，只读统计与页面展示。作者自审后，由独立审查者核对 `cff61e10..fda153e3`，另一位审查者复核增量 `fda153e3..bcaaebf9`。回滚到 `v0.292.0` 即可，无新增配置、数据迁移或交易路径。

## 范围

- [资金费套利第 4.2 节](../funding-arb.md) 的统计口径和限制。
- `src/vendor/perpetual-funding-history-service.{mjs,d.mts}`、`src/monitor/perpetual.ts` 记录回补推进量并提供进程内只读缓存视图。
- `src/funding-arb/{backfill,feed,settled,types}.ts` 核对快照、历史窗口和队列，沿用原有状态读取接口。
- `web/src/{FundingArbBackfill.tsx,FundingArbPage.tsx,funding-arb.css}` 以及 `test/funding-arb-backfill.test.ts`、`test/perpetual/funding-history.test.mjs`、`web/browser/funding-arb.test.mjs`。

## 核查与修复

已核对缓存读取不登记、不刷新访问时间或触发采集，交易所身份和上市时间匹配，30 天窗口完整性、时效和全市场分母独立于筛选。估时只统计近期新增的回补跨度，重复页与仅刷新尾端不计。限流、暂停、旧快照和无进展时撤下估时。

- P0、P1 均为 0。
- P2 一项。已查完后刷新失败的合约计入失败栏，原“已查完但 30 天历史不可用”未注明排除读取失败。`bcaaebf9` 补充页面和文档说明。浏览器用例同时模拟 Bybit 查完后刷新失败和 Binance 上市不足 30 天，确认只在历史不足清单列出 Binance。独立增量复审确认已解决，未引入新逻辑。

## 验证

Windows 原生 `pnpm check`、`pnpm build:web` 和 `git diff --check` 通过。资金费历史服务 35 项、回补汇总 4 项、跨所资金费与前端表单、扫描器数据和 CSS 等 80 项定向测试通过。Playwright 替身服务验收桌面 1280×800、手机 390×844，覆盖筛选、折叠、旧数据、严格 CSP、溢出及原有工作区。增量后重跑类型检查、页面构建与受影响的 3 项浏览器验收，复用未变的服务端测试。

未运行真实交易所采集或服务器部署，生产回补速度取决于各所响应、限流和当前队列。
