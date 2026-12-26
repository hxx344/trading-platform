# 资金费排行持久化与增量补齐审查

2026-12-26，R2。审查范围 `8fd91a38..e1575837`。作者自审，独立只读首审与三轮隔离增量复审。回滚到 [v0.387.0](https://github.com/hxx344/trading-platform/releases/tag/v0.387.0)，已核对正式版和八份锁定附件。原服务和配置可继续使用，旧页面忽略新增浏览器缓存，无数据库迁移。

## 涉及路径与风险

- `src/vendor/perpetual-funding-history.ts`、`perpetual-scanner-data.ts`、`perpetual-scanner-data-service.mjs`。仅完整且已就绪的归档投影下次刷新时间。检查双腿较早期限、结算相位改变、无计划、旧协议与历史缺口。
- `web/src/monitor-perpetual/` 的 MonitorPerpetual、PerpetualCachedRanking、PerpetualShortlist、perpetual.css、perpetual-scanner-data-feed、perpetual-scanner-store、perpetual-stability-match、perpetual-truth 及两个订阅钩子。核查首次只读快照、原时效、正反方向、稳健门槛、活跃组合、拒读、失效与切换。
- `web/src/monitor/MonitorPage.tsx`、`settings/SettingsPage.tsx`、`shared/read-cache-events.ts` 及 `shared/scanner-cache-scope.ts`。登录与监控开关原有校验在挂载前完成。预览无交易入口，展示缓存不传给交易或深度核验。仅保存公开行情与筛选结果，无凭据、账户和持仓。退出、401 和拒读撤销代次，迟到写入不能沿用旧代次。
- 覆盖 `test/perpetual/scanner-data.test.mjs`、`web/test/perpetual/scanner-data-feed.test.mjs`、`web/browser/{monitor-loading-stability,session}.test.mjs`。文档见[行情监控](../monitor.md)和[前端](../frontend.md)。

## 审查结论

- 首审 `8fd91a38..6d6d2b1b`。P1 共用合约在不同组合内先后刷新时，重开后遍历靠后的旧指标可覆盖新值。P2 切换行情流或候选撤销时，旧快照可能在下次重开重新出现。
- 增量 `6d6d2b1b..3b90b0a5`。恢复的指标同轮按原读取时间择新，网络轮次和隔离失败优先级不变。用 A-C 后新增 A-B 的例子核对成交额由 100 到 300，重开零请求保持 300，原刷新期限不变。读报告在首帧就按行情流隔离，旧快照撤销后重开不复现。复审核实 P1 关闭，补充两个 P2 场景，旧标签页关闭可能写回已撤销的快照，同流待补转零匹配可能被写入节流漏掉。
- 增量 `3b90b0a5..5b18ec03`。撤销时保留时间界限，页面关闭仅刷新同流同条件的现存记录。零匹配不受写入节流影响。双标签页切流和同流零匹配均补浏览器断言。复审核实上述时序，另发现 P2，旧页可能在撤销与写入交错时写回先前的匹配。
- 增量 `5b18ec03..e1575837`。读取和落盘前均复查撤销时间，重渲染与关闭不更新原观察时间。补测旧写者延迟提交后重新进入，磁盘仍有旧数据时页面也拒绝展示。独立复核通过，P0、P1、P2 均为零。
- 固定差异的本地边界审查按 `git diff --binary 8fd91a38..e1575837` 核对，SHA-256 为 `09f8b28faaa4f5d1df01bd18c2e685ea9f817d3d0fed9030a36ddba3943da232`。主要风险是失效或换代后仍显示先前匹配。只读首屏与实时列表分离，现有访问校验和交易执行路径保持不变。存储失败回到常规读取。

## 验收

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 通过。首轮行情、归档与监控控制 750 项，替身行情浏览器 17 项，会话浏览器与 API 13 项通过。检查桌面 1280 和手机 390 宽度，快照显示北京时间、费差与匹配数，表内无操作按钮或链接。
- 首次修复后重跑筛选与稳健 76 项、浏览器 14 项通过。第二次修复后重跑稳健与会话浏览器 13 项，12 项首轮通过，修正测试定位的按钮名称后余下 1 项通过。第三次修复后重跑类型检查、静态检查、前端构建及上述 13 项浏览器测试全部通过。未改动路径复用先前验证。
- 用生产构建和 Playwright 替身行情做离线对照。11 个场所、317 个币种，92 个币种各有 8 份合约、220 个各有 7 份、5 个各有 6 份。14,542 个方向归为 7,271 对，历史预先备好，每次 `scanner-data` 增加 50 ms 往返。从导航到全量筛选结束，`5b18ec03` 和 `e1575837` 两轮冷启动分别为 3.214 和 3.606 秒，各 32 个请求。最终提交的两次刷新分别在 0.682、0.676 秒显示快照，在 1.259、1.293 秒完成实时筛选，均为 0 个筛选请求。各轮均匹配 3,013 组，未达条件 10,195 组，历史不足或缺失 1,334 组。计数不含当前行情、质量与盘口核验。这些数据只代表本地替身环境。
- 没有运行真实交易所、生产入口、探针或服务器升级。全量 Linux 测试、构建和签名由正式发布工作流执行。
