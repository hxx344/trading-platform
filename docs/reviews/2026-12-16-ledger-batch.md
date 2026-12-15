# 资产账本重导入、历史明细和每日变化审查

2026-12-16，R3。回滚版本 v0.287.0。前后端一起回退，表结构和配置无变化。回退后重新导入须刷新所有旧标签页。

## 范围与方法

- 首审固定为 `d2e38fc9..3d69c31f`，两名独立只读子代理分别核对后端与前端，按 [审查规范](../code-review.md) D1–D7 查看差异与直接调用路径。基线 `git diff --binary --full-index` 的 SHA-256 为 `20677d57c76591008e17bab045dc56f2e7b7c2268ab775c2e045887449ca5af9`。
- 后端为 `src/asset/{import,source-import,store,views,http,sync-lock,daily-changes,cash-flows}.ts`。前端为 `web/src/{AssetPage,AssetTrend}.tsx` 与 `web/src/asset-format.ts`。测试为 `test/asset-{daily-changes,evm-wallets,format,http,source-import,store,sync,writes}.test.ts` 及 `web/browser/asset.test.mjs`。模块文档见 [asset.md](../asset.md)。
- 连接管理按 Codex Security 补丁风险维度核对。资产页请求通过登录及页面标记检查后，HTTP 层拆出版本，其余字段仍按原规则校验。版本用于比对账本身份，不授予访问权限。工作台同毫秒重导入发生在取锁前时，旧版本在取锁事务中即被拒绝。取锁后发生替换时，实际写入事务仍核对原始导入记录与租约。连接管理及本地写入均经过这两处检查。无草稿的后台同步与全局共享会话不依赖页面版本。

## 首审与处理

两路审查均未发现 P0、P1。首轮提出三项 P2 与一项 P3，修复范围为 `3d69c31f..b545028d`，该增量同口径 SHA-256 为 `7d2c6a585f6b43e4e4317e1e4b5e6a5c9ccae0646e5b27f5400086e13f6a9b31`。

| 级别 | 触发与影响 | 处理和测试 |
| --- | --- | --- |
| P2 | 取锁后换代，原表预览、同指纹重复导入、重复出金没有实际写库，可能用异代结果作确认。 | `src/asset/source-import.ts:182,194`、`src/asset/writes.ts:78` 在返回前经租约事务复核。第二连接切代的回归在 `test/asset-source-import.test.ts:194`、`test/asset-writes.test.ts:216`。 |
| P2 | 初版流水回归仅测新增，缺少两代共用相同编号与修订号的证据。 | `test/asset-writes.test.ts:229` 增补旧流水作废被拒、审计记录不变。另在 `test/asset-evm-wallets.test.ts:657` 验证过期提交不触发外部 Key 验证。 |
| P2 | 新状态先到时，旧保存或同步成功可能取消新账本读取，页面误报成功或等待下轮刷新。 | `web/src/AssetPage.tsx:94,218,257` 用状态和账本共同判断有效版本，不匹配时丢弃旧成功并重新读取。`web/browser/asset.test.mjs:320` 补状态先到、旧成功迟到的场景。 |
| P3 | 原表与 EVM 请求示例漏写版本。 | `docs/asset.md` 更正字段、版本冲突和表格说明。 |

## 增量复审

- 第一名增量审查者只读检查 `3d69c31f..b545028d`。前两项 P2 和 P3 已闭环。页面旧成功应答已不再覆盖新账本，仍会触发额外的整页读取。旧同步失败也可能让新账本显示旧错误，归入第三项 P2 继续处理。
- `b545028d..914ee9e8` 仅调整 `web/src/AssetPage.tsx` 和 `web/browser/asset.test.mjs`，同口径 SHA-256 为 `ab697aadf75c80bb9bf0b402659be7982849397b52f60211b18ff91415c467df`。普通编辑、同步在切代后忽略迟到结果与错误，401 仍走原登录处理。连接变更和原表应用会使共用缓存中的读取失效，仍安排补读。补了额外状态请求计数和旧同步 503 迟到的浏览器断言。
- 第二名增量审查者仅复核上述页面增量，确认第三项 P2 已闭环，未见新回归。两轮均为独立静态复审。无遗留 P0、P1 或 P2，页面实跑与平台验收仍待集成会话完成。

## 定向验证

使用 Windows 原生 Node v24.22.1，以下命令均以 `node --test --test-reporter=spec` 开头，使用临时库和合成数据。按用例去重，功能基线合计 92 通过、2 跳过。

- `test/asset-store.test.ts test/asset-sync-lock.test.ts test/asset-import.test.ts test/asset-http.test.ts test/asset-writes.test.ts`。首次 35 通过，两个 Linux 专属用例跳过。新增同毫秒写冲突用例直接把 HTTP JSON 与内存对象比较，序列化省略的可选字段导致断言失败。改为分别比较写前写后的 HTTP 应答和内存对象，`--test-name-pattern="同毫秒重导入" test/asset-writes.test.ts` 通过。
- `--test-name-pattern="连接与同步接口|原表导入保留 EVM|原表预览后" test/asset-sync.test.ts test/asset-evm-wallets.test.ts test/asset-source-import.test.ts`，3 通过。
- `test/asset-daily-changes.test.ts test/asset-cash-flows.test.ts`，40 通过。`test/asset-format.test.ts`，13 通过。临时副本移除 `periodDetail` 中的版本比较，`--test-name-pattern="#210"` 按预期失败，实际返回乙账本行。原代码正确拒绝该响应。
- 临时 `node --test` 合成数据与 `d2e38fc9` 对照。91 份连续日快照、4000 条流水（2400 条 USD 外部、800 条 EUR 外部含 400 条缺汇率、800 条内部），预热一次后取五轮中位数，`calculateDailyChanges` 从 276.35 ms 降至 4.73 ms。逐轮深比较报告，并核对另 100 组乱序、修订、作废、缺日样本，结果均一致。6000 次金额格式化由 124.31 ms 降至 3.34 ms，逐项一致。均为纯计算，不包括数据库读取、解析或浏览器渲染。
- 增量修复运行 `--test-name-pattern="取锁后|同毫秒重导入|出金登记|原表导入保留 EVM|refusals write nothing" test/asset-writes.test.ts test/asset-evm-wallets.test.ts test/asset-source-import.test.ts`，7 通过。未改的计算、格式与锁逻辑复用基线结果。
- `git diff --cached --check` 通过。未运行全仓类型检查、构建、浏览器、Linux 服务及属主检查、原表成功备份和 CI，交由主集成会话统一验收。已补浏览器双向乱序、切换和关闭、空状态、旧草稿拒绝及切代重建场景。未访问真实账户、服务或生产数据。
