# DEX 价差「资产」页签审查记录

- 日期：2026-12-10
- 功能基线（R1_SHA）：`34f3580a`（`feat(varlighter): DEX 价差新增「资产」页签…`，已变基到主线，发布前再变基到 v0.248.0）；首轮修复（FIX1）：`312136ac`；措辞修复与本记录为随后的提交（以上为变基前的提交号，内容随变基原样带到 v0.248.0 之上）
- 范围：`web/src/route-parse.ts`、`web/src/varlighter/{VarLighterAccounts.tsx,VarLighterPage.tsx,parts.tsx,varlighter-form.ts,varlighter.css}`、`web/test/varlighter-form.test.mjs`、`web/browser/dex-accounts.test.mjs`、`docs/dexspread.md` 第 75 节、`docs/frontend.md`
- 等级：R2（只改页面与路由，读取既有只读接口 `GET /api/varlighter/accounts`，后端、库、凭据与部署不变）
- 审查方式：作者自审；`/review` 独立子代理首轮审查（`origin/main...34f3580a`）；修复后新开轻量审查者只看 `34f3580a..312136ac` 增量复审
- 回滚版本：v0.248.0。无数据或配置迁移，回滚后 `#/varlighter/accounts` 回到总览

## 结论

P0、P1、P2 为 0，P3 已修复，达到 R2 合并门槛。

## 首轮问题与处理

| 级别 | 问题 | 处理与证据 |
| --- | --- | --- |
| P1 | 汇总卡「近 30 天已实现 / 资金费」后端只加历史完整的账户（`totals.realizedVenues`、`fundingVenues`），页面没写覆盖范围，部分账户之和会被当成全部 | `summaryCoverage` 按后端口径（已配置账户去掉同址剥头皮）写「仅含…（n / m）」；单测覆盖全部计入、部分计入、全部未读到与同址剥头皮不计分母；浏览器用例断言主账户成交截断时的说明。复审核实分母与 `engine.ts` 的 `activeSummaryViews` 一一对应 |
| P2 | 主线已发布 v0.247.0，文档写成 v0.247.0 / 回滚 v0.246.0 | 变基到最新主线并改版本号；发布前主线又发布了 v0.248.0（Aster 接针），最终为 v0.249.0 / 回滚 v0.248.0 |
| P3 | 已录凭据但盈亏接口鉴权失败时误提示「去录私钥」；未读取时误写「至少 2 个点」；剥头皮与 XYZ 同址文案写成主账户；同址剥头皮卡片的盈亏与主账户重复未注明；路由注释过时；浏览器用例「不展示明细」断言恒真；Lighter `trade_pnl` 口径待实测未在文档注明 | `venuePnlChart` 按 有曲线 → 没录凭据 → 鉴权失败 → 其他原因 → 未读取 → 点数不足 排序；新增 `duplicateAccountNote`；改注释；用例改为断言应答 `trades`、`funding`、`liveTrades` 为空；第 75 节引用 live-results 待实测项 |
| 复审 nit | 全部账户都没读到完整历史时说明没有主语 | 改为「均未读到完整历史（0 / N）」，单测同步 |

## 已运行

- `pnpm check`：通过。
- `node --test web/test/varlighter-form.test.mjs`：21 通过（含资产页签用例）。
- `pnpm build:web`；`scripts/dev-varlighter.ts` 替身 1280 与 375 宽度走查：合计与五个账户的权益曲线、Lighter / Entropy 盈亏切换、RH 只读账户提示、XYZ 共用保证金提示、刷新按钮、汇总页脚覆盖说明；375 宽 `scrollWidth === innerWidth`；控制台只有替身未挂载的 `/api/update`、`/api/host` 等 404。
- 分支 CI：功能基线 [48366616634](https://github.com/hxx344/trading-platform/actions/runs/48366616634) 全部通过（含两片 web-browser 与新增 `dex-accounts.test.mjs`）；修复提交 [48368633112](https://github.com/hxx344/trading-platform/actions/runs/48368633112)。

## 未运行

- 本机全量 `pnpm test` 与浏览器测试（按约定在 GitHub CI 运行）。
- 真实账户上的页面：Lighter `/pnl` 的 `trade_pnl` 是当日值还是累计值仍按 [live-results.md](../live-results.md) 待实测。
