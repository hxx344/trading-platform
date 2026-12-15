# CEX 接针录制查询独立审查

2026-12-16 · R3 · 回滚版本 `v0.287.0`。行为、资源上限、故障处理及回退步骤见 [录制查询与样本](../cex-wick-recording.md)。

## 范围与方式

首轮固定在 `d2e38fc9..5539fc5b`。两名独立只读审查者按 [审查标准](../code-review.md) 分别检查后端和页面，检查直接调用方与失败分支。审查期间远端主线前进到 `9cbc2381`，没有改动本批文件。按并行开发约定保留原基线。

- 后端覆盖 `src/cex-wick/` 中的 `recording-reader.ts`、`recording-reader-worker.ts`、`recording-store.ts`、`http.ts`、`engine.ts`、`worker-main.ts`、`worker-protocol.ts` 和 `src/service/cex-wick.ts` 的录制入口。测试涉及 `test/cex-wick-recording.test.ts`、`test/fixtures/cex-wick-fake-engine.ts` 和 `test/architecture.test.ts`。
- 页面覆盖 `web/src/CexWickPage.tsx`、`web/src/cex-wick-form.ts`、`web/test/cex-wick-form.test.mjs` 与 `web/browser/cex-wick.test.mjs`。模块文档为 `docs/cex-wick-recording.md`。

## 首审发现与处理

两路首审合计 P0 为 0，P1 为 1，P2 为 3。前后端重复指出的混合库问题合并记录。修复提交为 `d3c32e70`，另含 `src/cex-wick/types.ts` 的录制响应标记。

1. **P1，倒序页漏掉旧表较新的行情**。当最新一块恰好填满一页且还有更早分块时，正序分页上界把旧表较新的键挡住。补入回滚后写入的盘口和逐笔，修前首键为 `900000019`，预期 `900000020`。`recording-store.ts` 的 `legacyCeiling` 仅在正序限制归并上界。定向用例「最新盘口和逐笔」复查首键、两表倒序页和正序连续游标。
2. **P2，缺失块仍计入汇总**。删除完整块只留下索引时，修前导出失败、摘要仍成功。`queryWickRecordingSummary` 汇总时核实引用的块存在，缺失则明确失败。沿用混合库夹具补齐异常断言。
3. **P2，手动读取提示自动重试**。`RecordingReadStatus` 对一次性样本的超时与解析失败提示重新查询。保留定时统计与会话的自动重试说明。浏览器替身新增空响应场景。
4. **P2，回滚后新页面可能误认正序样本**。旧版会忽略 `latest=1`，短页还可能没有游标。最近样本显式携带 `latest: true`，`parseRecordingSample` 校验该标记与空游标，拒绝旧版响应。正序导出未增加标记。补充短页解析单测与旧版替身场景，未进行真实混版部署。

## 增量复审结论

新开的独立只读审查者只复核 `5539fc5b..d3c32e70`、相关函数、直接调用方和对应测试。上述四项均已闭环，无新增 P0–P2。首审已核对交易线程协议、只读快照、会话权限、排队与超时、跨块和筛选语义、页面折叠及迟到响应隔离。增量复审确认倒序和正序时间范围仍生效、四类样本与空结果统一携带标记，核对了失败断言与开发侧验证结果。审查者未另行执行测试。

## Windows 原生验证

- `node --test test/cex-wick-recording.test.ts` 首轮通过 8 项。收紧分块预算与缓存时效后，`node --test --test-name-pattern '录制统计|最新盘口|合成 30 万|只读线程|大扫描|WickShadowRecorder' test/cex-wick-recording.test.ts` 通过 6 项，复用未受影响的编解码和事件/扫描筛选结果。
- 增量修复后，`node --test --test-name-pattern '录制统计|最新盘口|事件和扫描|合成 30 万|只读线程|大扫描|WickShadowRecorder' test/cex-wick-recording.test.ts` 通过 7 项。`node --test --test-name-pattern '录制样本' web/test/cex-wick-form.test.mjs` 通过 1 项。
- 增量复验向临时 SQLite 写入 300,000 条合成事件，经登录态录制路由发起统计，在替身交易 worker 上并发调用管理器紧急撤单。撤单在 2.4 ms 返回，统计在 441.2 ms 完成。测试断言两者先后顺序及返回内容，毫秒值只代表本次离线运行。
- `node --test --test-name-pattern '录制' web/test/cex-wick-form.test.mjs` 通过 2 项。录制表单与浏览器场景由页面开发子代理补齐。
- `node --test --test-name-pattern "发布基线：Worker" test/architecture.test.ts` 通过 1 项。`git diff --cached --check` 通过。

## 未运行

全仓类型检查、页面构建、浏览器验收与 CI 由主任务集成后统一执行。未访问真实服务、生产数据或账户，未运行实盘、部署或服务器负载测试。
