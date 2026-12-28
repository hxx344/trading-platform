# 合约价差与同类行情列表的筛选记忆

2026-12-29，R2。回滚到已核实有完整签名附件的 [v0.405.0](https://github.com/hxx344/trading-platform/releases/tag/v0.405.0)（`7a201158`）。只增加浏览器偏好，回滚无需迁移服务端数据。

## 范围和基线

- 交付范围为 `7a201158..68db4bb2`。基线 `bce070f4`，第一轮修复 `85815d82`，第二轮修复 `68db4bb2`。首轮独立只读审查固定于 `f4bd47c0..05e3bac6`。其间主线上线永续行情数据更新，调整三处文档插入位置后无冲突同步。用 `git diff -U0 <提交区间> -- web | git patch-id --stable` 比较原首审和同步后 `7a201158..bce070f4` 的前端差异，均为 `c775c38617d452934a00503ee99ce8db48445c9f`。同步后重新验证受影响路径。
- [覆盖列表与行为](../frontend.md#行情与机会列表的筛选记忆)包括合约价差和手动配对、跨所资金费机会榜与多腿求解、Var、初筛雷达、异动与快讯、DEX 总览和两种候选、除息日历及期权 IV。资金费率排行继续使用已有独立偏好。
- 核查 `web/src/shared/use-list-filters.ts` 的字段白名单、损坏和受限存储回落、首屏读取、各列表独立键。合约价差继续使用已有交易所、范围、稳健条件和排序解析。检查过筛选变化后旧排行预览失效、链接参数和手动条件隔离、资金费防抖前保存有效输入及锚定类别校验。
- 只在原浏览器站点保存筛选。本次不新增行情快照、交易参数或确认状态存储，不改变下单、账户、策略开关、鉴权、后端接口或数据库。

## 独立审查及处理

首审无 P0，提出 1 项 P1、2 项 P2。隔离上下文复审 `bce070f4..85815d82` 确认这三项已闭环，补充 2 项 P2。

| 等级 | 触发与影响 | 处理和回归证据 |
| --- | --- | --- |
| P1 | 从币种链接切换工作区，再离开返回，临时币种与方向仍限制行情 | `85815d82` 统一清理跳转参数和页内临时值，保留原历史项。修复前浏览器断言发现跳转后仍有 `symbol`，修复后核对三个参数、后退、返回发现机会及侧栏往返 |
| P2 | 临时改一项会切回其他币种或原视图 | `85815d82` 逐项释放链接条件，核对改价差、改搜索、刷新及重置 |
| P2 | Var 表头恢复后下拉仍显示旧排序 | `85815d82` 下拉显示当前列和方向。核对标记价实际行序、双低分反向及重新选择常规排序 |
| P2 | 链接中仅改下限会抹掉已存上限，反向亦然 | `68db4bb2` 按上下限分别保存。从 0.35 到 1.5 的筛选仅将下限改为 0.2，修复前刷新后上限为空。修复后仍为 1.5，再单改上限至 1.2 后下限仍为 0.2 |
| P2 | 链接打开空图表，后退再前进错误返回列表 | `68db4bb2` 为未选合约的图表单独记录 `perpView=new-chart`，验证后退回链接和前进恢复空图表，原有无效合约校验保留 |

最后一轮隔离上下文复审 `85815d82..68db4bb2` 确认两项 P2 已闭环，未发现本轮新增 P0–P3。共 1 项 P1、4 项 P2 均已修复，无遗留项。空图表切换至其他页面时的参数清理由静态审查核对，浏览器直接覆盖的是后退与前进。

## Windows 原生验证

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。核对本次新增的 19 个模块文档链接。
- 定向测试 347 项通过。末轮仅调整合约页面和对应浏览器用例，表单与纯函数单测复用同步后的结果。
- 替身浏览器 74 项全部通过。同步主线和第一次修复后重跑筛选与行情、资金费共 59 项。第二次修复后重跑筛选与行情 38 项，复用未变更的 21 项资金费及 15 项 DEX、除息与雷达结果。桌面 1280×800、手机 390×844 覆盖首屏、切页、刷新、即时离开、清空、链接与异常存储，核对截图、横向溢出和 CSP。
- 复现命令按以下三组运行。使用 Windows 原生 Node.js 24、Chrome 及项目内 Playwright 替身。

```powershell
node --test --test-concurrency=2 --test-timeout=90000 web/test/list-filters.test.mjs web/test/funding-arb-form.test.mjs web/test/funding-arb-multi-leg-form.test.mjs web/test/funding-ranking-form.test.mjs "web/test/perpetual/*.test.mjs" web/test/varlighter-form.test.mjs web/test/varlighter-arb-form.test.mjs web/test/varlighter-maker-form.test.mjs web/test/token-regime-form.test.mjs web/test/exdiv-arb-form.test.mjs test/news-page.test.ts test/options-iv-form.test.ts test/var-screener-page.test.ts test/funding-arb-strategies.test.ts
node --test --test-concurrency=2 --test-timeout=90000 web/browser/list-filters.test.mjs web/browser/monitor-loading-ranking.test.mjs web/browser/monitor-loading-scanner.test.mjs web/browser/monitor-loading-spread.test.mjs web/browser/monitor-loading-stability.test.mjs web/browser/monitor-loading-tabs.test.mjs
node --test --test-concurrency=2 --test-timeout=90000 web/browser/funding-arb-multi-leg.test.mjs web/browser/funding-arb.test.mjs web/browser/varlighter-arb-loading.test.mjs web/browser/varlighter-maker.test.mjs web/browser/exdiv-cross.test.mjs web/browser/token-regime.test.mjs
```

本地未运行 Linux 全量测试及真实交易服务。主线 CI 与签名发布按[发布流程](../release.md)核验，本次不部署服务器。
