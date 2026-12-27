# CrossEx 普通 Maker 分批开仓持续追价

2026-12-28，R3。回滚至 [v0.395.0](https://github.com/hxx344/trading-platform/releases/tag/v0.395.0)。已核对正式版和锁定附件。回退前暂停计划、按原号核清在途委托与两腿实仓、确认分组归属，备份账本。旧版恢复次数限制，无表结构迁移。

## 范围与基线

- 先在 [模块文档](../crossex.md#普通-maker-分批开仓持续追价2026-12-28r3回滚版本-v03950) 记录行为、影响、失败与回退。涉及 `src/crossex/{pair,types,service,generic-exec}.ts`，页面 `CrossExPage.tsx`、`CrossExProgressPanel.tsx`、`crossex-form.ts`、`use-crossex.ts`，对应交易与页面测试和模块索引。
- 首审固定 `066fcea9..5362e7a5`。主线前进后无冲突变基，`git range-diff 066fcea9..5362e7a5 d2b2c3c9..9753ee78` 显示功能补丁等价。核对新主线的拒单证据、交易对限制、急停与页面预览改动。首轮修复范围 `d2b2c3c9..45571e51`。
- 再次同步主线时，按用户确认同时保留挂单腿建议、按合约区分的名称、持续追价说明和两项文档入口。功能提交为 `4a8b02f8` 和 `a5dae5a5`。独立复审 `4fe91ff4..a5dae5a5` 中三个冲突文件的整合差异，无新增问题。
- 仅已确认的通用普通 Maker 数量配比分批开仓适用。服务端按计划校验确认字段，沿用请求摘要与本次 24 小时期限。原号受理、撤单与零成交终态齐全且任务和连接有效，才在终态事务内免计追价次数。每次重挂仍须执行批前检查。未知结果及重启后缺收据的撤单不享受豁免。旧任务不自动增权。

## 独立审查与处理

按 D1–D7 自审。两路隔离上下文只读首审分别核查执行与重启、页面及授权边界，后者使用 Codex Security 对固定区间做交易权限风险评估。两路均无 P0/P1。两项 P2 由 `45571e51` 修复，另一路只读增量复审 `9753ee78..45571e51` 确认闭环，无新增问题。

| 项目 | 触发及影响 | 修复和验证 |
| --- | --- | --- |
| P2-1 | 已触发追价，撤单途中又断线，完整收据使异常计数被清零 | `generic-exec.ts` 在原号核清落盘时复核运行状态、原连接与连接版本。修复前两条断线断言均观察到 0，修复后分别为 1 和 9。第 9 次撤权，重启后不再调度 |
| P2-2 | 浏览器测试未直接检查旧任务的执行参数，可能漏掉已有授权的展示回归 | 增加旧版启动、展开执行参数、暂停、确认继续的浏览器测试，核对上限从 8 次切换到持续追价。另核对暂停平仓仍保留 8 次说明 |

## 验证

Windows 原生，使用隔离账户、临时 SQLite 和替身交易所。

- `pnpm check` 与 `pnpm build:web` 通过。最初的测试模拟推送漏传时间参数，已补齐并复验。
- 二次同步后，后端、对应测试和命令发送逻辑与 `45571e51` 完全一致，复用下列回归结果。再次运行 `pnpm check`、`pnpm build:web`，挂单腿建议与多组页面单测 17 项、追价和挂单腿建议浏览器场景 4 项通过。核对 1280 和 390 宽度的 FIGHT 页面及同所不同计价合约名称。
- 变基前 344 项回归中 343 项通过，旧 KORU/OKX 触价用例在并行检查时暂停。单独重跑通过。该场景走原 `executeMaker`，有 2 秒触价识别窗口，未证明首轮失败原因。没有改动该断言或放宽时间窗。
- 新基线与修复后的定向回归共 351 项通过。以下两条命令分别通过 347 项和 4 项，其中第二条覆盖上述旧触价用例。

```powershell
node --test --test-concurrency=2 --test-reporter=spec test/crossex-portfolio-adl.test.ts test/crossex-portfolio.test.ts test/crossex-auto-resume.test.ts test/crossex-r3-hardening.test.ts test/crossex-exec-r3-audit.test.ts test/crossex-ws-residual.test.ts web/test/crossex-portfolio.test.mjs web/test/crossex-form.test.mjs
node --test --test-reporter=spec test/crossex-open-auto-recovery.test.ts
```

- `test/crossex-portfolio-adl.test.ts` 连续 24 笔撤单核零后仅部分成交 3 单位，核对逐次 500 毫秒等待、额度、原号唯一、进度、单次等量 IOC 和另一组归属。异常覆盖未决、回执丢失、原因不明、断线、暂停、停止、额度否决、过期、错误授权及重启。命令测试覆盖旧请求同号重放、错误授权参数和暂停全部开仓。
- `node --test --test-reporter=spec --test-name-pattern='#281|旧版普通 Maker' web/browser/crossex-maker.test.mjs` 两项通过。查看 1280 与 390 截图，核对表单、预览、启动和继续弹窗、执行参数，无页面横向溢出与 CSP 报错。另以 Bybit 多和 Gate 空 FIGHT、总量 85000、单批 1000、准入 0 bp、滑点 20 bp 离线核对计划解析、适用条件和页面摘要。
- 未使用真实账户或交易所，未部署服务器。Linux 全量和签名附件由正式提交的主线 CI 与发布门禁验证。
