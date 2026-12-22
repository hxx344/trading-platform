# CrossEx 暂停或停止开仓后的 ADL 手动授权

2026-12-23，R3。功能区间 `06da3cd3..2c579d9f`。自审和两路隔离上下文的独立只读首审覆盖 `06da3cd3..e2f06164`，分别核对执行与恢复、页面与确认。两轮增量复审分别由新的独立审查者核对 `e2f06164..922bff49` 和 `922bff49..2c579d9f`、直接调用方及相应用例。

范围包括 `src/crossex/{adl,service,types}.ts`、`web/src/crossex/{CrossExAccount.tsx,use-crossex.ts}`、`test/crossex-{execution,ws}.test.ts`、`web/browser/crossex.test.mjs`、[模块说明](../crossex.md)和[索引](../module-index.md)。

## 授权与交易边界

- 持仓页按服务端对账本和账户快照的预判启用按钮。提交时重新核实账户绑定、任务版本、监测时效、持仓版本、两腿身份和时间，原有空挂单、在途批次、待核、残腿、除息及交易场所限制继续生效。
- 主动暂停、停止和退出自动恢复撤销旧授权。暂停中的自动恢复任务须先退出恢复。授权成功不变更原开仓进度或停止标记，非运行任务不保留自动续跑授权。明确停止后的新授权记录可选字段 `arm.afterStop`，停止前的授权不能绕过 `stopRequested`。
- 本地按 Codex Security validation 核对固定差异及直接调用路径。新授权仍须核实授权后的 ADL，保留同 UID 锁、唯一写者、平仓归属、双读验仓、拆批市价只减与在途原号核查。短重启仅续接符合原预算的保护事件。未改接口鉴权或凭据处理。

## 首审与处理

- P1-1　通用批次读取账户时被 ADL 打断，任务可落为无人工停止标记的 `stopped`。首版误撤原授权，替身复现保护转为待核且未减仓。增量在 `adl.ts` 的 `canProtectJob` 恢复既有执行与重启判断，按人工停止标记区分。测试覆盖空腿 Maker 批前读取、零成交收尾、短重启、人工停止撤权和原号核清，不恢复开仓。
- P2-1　补充弹窗打开后新增挂单的浏览器用例。任务和持仓版本不变时，确认仍拦截、无授权写请求。挂单消除后重新确认可开启。
- P2-2　第一轮增量恢复旧判断时，无停止标记的 `review` 任务也能通过短重启状态检查。断言复现 `resume` 后，将无显式停止授权时的允许状态限定为 `paused`、`completed`、`stopped`，人工停止标记仍拦截。复跑确认待核任务返回 `disarm`。

两轮增量复审已核实上述问题闭环，无未处理的 P0、P1、P2。

## Windows 原生验证

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 和 `git diff --check` 通过。增量未改页面源码，复用页面构建。
- 首版运行 `node --test test/crossex-execution.test.ts test/crossex-auto-resume.test.ts` 通过 140 项，另补自动恢复中手动暂停撤权用例并单独通过。增量复用未受影响的结果。
- 增量运行 `node --test --test-name-pattern="ADL|跨所保证金成交并发" test/crossex-execution.test.ts test/crossex-ws.test.ts` 通过 29 项。补充零成交及待核重启分支后，最终 29 项全部重跑通过。含 Gate 普通 Maker 与 Binance 市价对冲途中暂停或停止、末批恰好达标、回执丢失及旧授权拒绝。
- `node --test --test-name-pattern="CrossEx ADL" web/browser/crossex.test.mjs` 通过 2 项。Playwright 替身页面在 1280 与 390 宽度验证暂停、停止、重新确认、挂单禁用、只减及告警，无页面异常、CSP 报错或横向溢出。
- 未连真实账户、交易所或服务器，未使用 WSL。Linux 全量测试由发布提交的主线 CI 执行。

## 回滚

确认 `v0.357.3` 正式版签名发布成功且八件附件齐全。先停用保护并核清在途原单、残腿和两腿归属，保留配置和账本，退回该版。无数据库表结构迁移。
