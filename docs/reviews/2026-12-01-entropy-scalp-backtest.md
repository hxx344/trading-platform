# Entropy 单边剥头皮回测 R2 审查记录

2026-12-01，R2（只读回测：读逐笔录制库、在工作线程里回放，不下单，不改库结构、设置、执行面与录制）。基于 `97ad1e7`（`v0.137.1`，变基前基于 `9faa08c`），目标版本 `v0.138.0`，回滚版本 `v0.137.1`（直接回退，没有数据迁移）。设计与影响面见 [docs/dexspread.md](../dexspread.md) 第 35 节。第 34 节是同期另一条分支（Entropy 授权改为缓存核对，v0.137.1）。范围：

- **后端**：`src/varlighter/scalp.ts`、`src/varlighter/scalp-worker.ts`（都是新增）、`src/varlighter/engine.ts`、`src/varlighter/views.ts`、`src/dex/host.ts`
- **页面**：`web/src/varlighter/VarLighterDetail.tsx`、`web/src/varlighter/varlighter-form.ts`
- **测试、预览与文档**：`test/dex-scalp.test.ts`（新增）、`web/test/varlighter-form.test.mjs`、`scripts/dev-varlighter.ts`、`.claude/launch.json`、`docs/dexspread.md`

审查方式：一轮独立只读审查。新开一个子代理执行 `/review`，只给它差异范围和定级，不给作者的结论。结果是 0 项 P0、0 项 P1、1 项 P2、6 项 P3，结论为可以合并。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P2 | `readLeg` 按 `count(*)` 分配类型数组，行数没有上限。工作线程和实盘在同一个 DEX 进程里，类型数组又不受 V8 堆限制。文档把领先腿写成每行 16 字节，实际是 24 字节。 | 已修。工作线程先数两条腿的行数，合计超过 1000 万行（约 240 MB）就答 400 `range_too_large`；文档改正为 24 字节。有单测。 |
| P3 | 期末取价按 Entropy 最后一行，不走 `scalpTop` 的规则；最后一行早于开仓时会被误记为没能平掉。 | 已修。改为按终点时刻用 `scalpTop` 取价。有单测。 |
| P3 | 先算默认手续费、后校验配对：非 Entropy 配对不带手续费时，报的是「手续费未知」。 | 已修。新增 `scalpPair`，在取费率之前先校验配对。有单测。 |
| P3 | 页面问题有三处：首屏手续费到得晚时一直空着；回测进行中切换配对，旧结果会显示在新配对下；明细时间只到分钟。 | 已修。手续费到了、而表单还空着时补上；只显示 `symbol` 与当前配对一致的结果；明细时间改用 `stampMsText`（精确到毫秒）。 |
| P3 | 终点前 `latencyMs` 内，开仓被跳过，平仓与反手却没有，会按最后一条已知价撮合。 | 已修。终点前 `latencyMs` 内的领先腿逐笔一律不处理，持仓留到期末平。文档 35.2 节已写明。有单测。 |
| P3 | 文档缺回滚版本号和审查记录链接，也没说明为什么跳过第 34 节。 | 已修。标题写明回滚版本（变基到 v0.137.1 后改为 v0.137.1）；35.5 节链接本记录；第 34 节已随 v0.137.1 合入。 |
| P3 | 库文件已在、表还没建时，接口按普通失败返回；`ticks_unavailable` 和工作线程出错的分支没有测试。 | 已修。`no such table` 转成 503 `ticks_unavailable`；补了没建表的库这个用例。 |

已运行：

- `pnpm check`，修复后重跑。
- 本机 `node --test test/dex-scalp.test.ts` 和 `web/test/varlighter-form.test.mjs`，修复后全部通过。
- 与离线脚本对照：同一份 28 小时、三个标的的数据，修复前后结果一致（700 ms 下 ≥8 反手 196 笔 $261）。
- 预览页 1280 与 375 宽度：面板、指标、曲线与明细正常，没有横向溢出，也没有 CSP 报错。
- 分支 CI 见发布记录。

未运行与限制：

- 本机 Windows 没有跑完整的 `pnpm test`，交给 GitHub CI。
- 没有在真实服务器的录制库上测耗时和内存。1000 万行上限是按每行 24 字节估算的。
