# CrossEx 普通 Maker 只减平仓持续追价

2026-12-29，R3。按[模块说明](../crossex.md#普通-maker-只减平仓持续追价2026-12-29r3)和[审查标准](../code-review.md)先记录行为、范围、异常和回滚，再实施。采用独立工作树，未带入主工作树的除息改动。

## 范围与恢复

- `src/crossex/{pair,types,generic-exec,service,auto-resume,ledger,execution,portfolio-handoff}.ts`、`test/crossex-portfolio{,-adl}.test.ts`、`web/src/crossex/use-crossex.ts`、`web/test/crossex-portfolio.test.mjs`、`web/browser/crossex-maker.test.mjs`、模块说明与索引。表单、预览和启动或继续请求共用计划判定。
- 通用数量配比的普通 Maker + IOC 只减平仓在本次授权内可以持续追价。确认受理、撤单、原号零成交终态一致且连接有效后才重挂，每次重查持仓和盘口。只按实际成交量只减对冲。分批沿用原授权机制，单批仅在本次运行期间有效。保留重挂间隔、限频和授权期限，不增加单批自动补差和重启续跑权限。
- 升级不唤醒旧暂停任务。回退前暂停计划，逐笔核清未决委托、两腿实仓与共享仓归属，先在新版处理完冲突和失败标记，备份账本。可回退至已核实九项锁定附件的正式版 [v0.409.2](https://github.com/hxx344/trading-platform/releases/tag/v0.409.2)，恢复原追价次数限制。无需修改表字段或配置，查询索引可保留。

## 只读审查

首审按执行与恢复、授权与页面分开，分别隔离作者上下文。增量各轮由新的只读审查者核对增量、直接调用方及失败断言，交易边界使用本地 Codex Security。差异摘要按 `git diff --binary --full-index --no-ext-diff --no-color <区间>` 计算 SHA-256。

| 轮次 | 固定区间 | SHA-256 | P0 / P1 / P2 |
| --- | --- | --- | --- |
| 首审 | `95238cb8..45d460c9` | `cf85be0c6c0ae8da375cc9d037462ace347121a4c7f21cad38a5de234dd1550c` | 1 / 0 / 2 |
| 增量复审 | `98c8bfee..0eb6f3aa` | `6962c346a7352667d2b19116df417add74172c9b3ea5727a03c59a680dadae57` | 0 / 2 / 1 |
| 恢复路径复审 | `0eb6f3aa..7154fe0f` | `181409cb6d13ee583a9d4196b22c2277c0a9282e6d3ef7bee7d07f336c6fa219` | 0 / 1 / 1 |
| 重新规划后的确认与交接 | `471faa56..40329ee1` | `1ca4d49812489d202f9768a455e7f06834a163e3f39f46f94e70bd22d87dd3d1` | 0 / 0 / 0 |

1. 首审 P0。上一张核零后若又收到同号成交，旧持仓可能导致跨批多发一张。回放旧实现实际得到 27 张，预期 26 张。按绑定、组别、任务和原号查已入账记录，私有流在过滤当前未决单前检查成交与身份冲突。撤销授权、保留新单撤查和原单待核。测试覆盖核零提交后、批间、下一张在途、早于最近 20 条的客户端号和交易所号、不同合约同号、共享仓与重启。首审两个 P2 均补测，24 轮每轮更新并断言两腿盘口时间，单批明确触价拒单暂停且不自动恢复。
2. 增量复审 P1 两项。停机排空或提前请求停止会误清冲突。已改为只有核准持仓后的人工停止和两次实仓确认的外部交接才可解除。另一个风险是记录迟到成交时数据库写入失败，进程直接重启可能恢复分批授权。现按绑定、组别和任务保存独立标记，写入待核状态后才清理。临时 SQLite 以 `BEGIN IMMEDIATE` 占写锁，覆盖同进程恢复、直接重启、标记截断、持仓不符拒绝交接和双读空仓交接。两项停止时序与写库故障在修复前均失败，修复后通过。
3. 增量复审 P2。按交易所编号未命中时可能同步遍历本任务所有记录。为普通 Maker 原单添加局部索引。Node 内存 SQLite 使用源码建表语句与查询插入 172800 条同一任务记录。最早一张及未命中查询结果正确，`EXPLAIN QUERY PLAN` 采用 `idx_executions_maker_id`，单次实验中预编译查询连续 1 万次未命中约 5.8 毫秒。该测量只反映内存查询。

4. 第三轮 P1。已处理停机和提前落账的停止请求，但停止请求先发、反证先到时，旧请求仍可能清除新出现的待核。隔离回放观察到 `review` 退回 `stopped`，暂停合入，重新做独立只读规划。把停发与解除冲突的确认分开。沿用「核实归属并停止」，对核零冲突后的人工停止与单组交接验证所见账本版本，读实仓或取得锁后重验。多组沿用原交接版本和双读。验证旧请求、缺版本、过期、同号重放、补改确认内容、新版本核准和两次空仓交接。P2 已补同进程恢复的重启前断言。数据库和独立标记均不可写时只能在进程内阻断，恢复写入前须保持停发并人工核实。
5. 重新规划后独立复核上述增量和浏览器收尾，未遗留 P0、P1 或 P2。首轮在 `95238cb8` 上执行，整合 `0be8403f` 时按用户指定完整保留追价、杠杆两节并将追价放在前面。后续对齐杠杆修复版 `e4cbb3a7`，`git range-diff 0be8403f..12a4a5aa e4cbb3a7..40329ee1` 四项均等价。最终交付代码依次为 `66ca88b4`、`e17282e5`、`471faa56`、`40329ee1`，另有测试收尾 `ee7cc4c7`。

## Windows 原生验证

修改前在替身账户复现第九张核零后「连续追价已达上限，请复核」和原服务拒绝带持续追价授权的平仓。修改后单批、分批分别由两边挂单，连续 24 次核零后部成 3 单位，仅对冲 3 单位。覆盖 500 毫秒间隔、原号唯一、下一批数量、旧命令重放、撤单失败、原号不明、断线、手停、持仓变化、到期、ADL、急停及重启。

- `pnpm check`、`pnpm build:web` 和差异检查通过。最终四组定向测试分别为 345、8、6、2 项，合计 361 项通过。主线杠杆版本原有两项并发拒单测试失败，已在整合 `v0.409.2` 后验证通过。
- Playwright 使用生产页面包与本机替身。核对 1280 与 390 宽度、CSP 与溢出。模拟 POWER 已平 7820、目标 20000，继续确认显示剩余 12180，任务与进度保留。单批启动显示持续追价。6 项 Maker 与 4 项组合场景通过。补验待核确认携带的新版本、本组及整户外部交接、共享腿两组启停。曾在站点关闭后收到轮询请求，改为等待确认响应与在途路由收尾，整组通过后另连续复跑两次 POWER。仅测试收尾变化，服务和页面复用已通过的检查。
- 未接入实盘或服务器。Linux 全量测试、打包与签名交给发布提交的 CI 和发布工作流。未改安装或部署激活逻辑。

```powershell
pnpm check
pnpm build:web
node --test --test-concurrency=3 test/crossex-portfolio.test.ts test/crossex-portfolio-adl.test.ts test/crossex-portfolio-ledger.test.ts test/crossex-portfolio-account.test.ts test/crossex-auto-resume.test.ts test/crossex-r3-hardening.test.ts test/crossex-ws-portfolio.test.ts web/test/crossex-portfolio.test.mjs web/test/crossex-form.test.mjs web/test/crossex-write.test.mjs
node --test --test-name-pattern="专户 POC|REST 撤单须|signs Gate POC|匹配原号时|parseOrder/pushedOrder|P0-8|P1-3" test/crossex-client.test.ts test/crossex-exec-r3-audit.test.ts
node --test --test-name-pattern="真实账本分时开仓|只减首腿成交后杠杆|重启恢复将 .hold|review 60 秒休眠|acquireRecoveryLock|外部全平满" test/crossex-execution.test.ts
node --test --test-name-pattern="并发时同号保持未知|setLeverage 在途拒单" test/crossex-execution.test.ts
node --test --test-timeout=60000 web/browser/crossex-maker.test.mjs
node --test --test-timeout=60000 --test-name-pattern="按版本交接外部平仓|共享 Gate 的两组计划|调杠杆逐腿提示|跨组并发写入" web/browser/crossex-portfolio.test.mjs
node --test --test-timeout=40000 --test-name-pattern="POWER 只减" web/browser/crossex-maker.test.mjs
git diff --check origin/main...HEAD
```
