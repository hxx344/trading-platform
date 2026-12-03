# B3 CrossEx 筛选设置审查

2026-12-03，R3。基线为 `2b22c14`，审查差异到候选树 `b700fe8dc2e99d00e49841e9ef0aa13283193009`。范围包括共享配置、监控存储、导入助手、机会筛选服务及声明、A 批依赖守卫、关联测试和模块说明。CrossEx 在来源机会的开仓预览和提交前复查中消费筛选结果。回滚基线为正式版 `v0.159.2`，可用原数据目录和最新筛选设置。[模块说明](../crossex.md#行情监控筛选设置的依赖整理架构-b3r3) · [v0.159.2 正式版](https://github.com/hxx344/trading-platform/releases/tag/v0.159.2)

## 独立审查

两轮均由与作者隔离的只读审查者执行。首轮以 `5aae1fc` 为候选树，P0、P1、P3 各 0 项，P2 有 1 项。首轮导入测试覆盖了旧 v1 文件缺名单的情形，但替换了对现行格式非空名单的覆盖。现已分别验证两种格式。非空名单用例核对大小写、空白和重复项归一化后在预览及待载入文件中的结果，旧格式用例核对补空名单。第二轮审核了这一处增量，确认 P2 关闭，最终 P0–P3 各 0 项。[导入用例](../../test/import-perpetual-settings.test.ts)

## 本地安全审查

Codex Security 本地差异预检识别了工作树和基线。启动扫描时工具返回 `Review changes requires a non-bare Git worktree with a resolvable HEAD.`。本批按差异流程完成了固定差异及直接调用路径的只读安全核查，工作台扫描报告因启动错误缺失。

- 监控设置写入经过已有会话与 JSON 请求标记检查。共享校验延续 v1、字段检查、名单规范化与安全整数修订号。更新仍按队列先检查预期修订号，再保存和更新内存状态。失配返回 409，保存失败返回 503 且保留已确认的设置。[HTTP 入口](../../src/http.ts) · [共享设置](../../src/vendor/perpetual-crossex-config.ts) · [保存队列](../../src/vendor/perpetual-crossex-service.mjs)
- 工作台助手沿用固定路径及有界读取，监控存储继续认领、校验并原子写入导入文件。已有正式设置优先，首次接管使用本机 revision 1。交易账户配置、额度和执行状态由 CrossEx 自己的 SQLite 存储管理。[导入助手](../../src/service/import-perpetual-settings.ts) · [监控存储](../../src/monitor/perpetual-crossex-store.ts) · [交易存储](../../src/crossex/store.ts)
- 监控存储出错时机会源标记不可用。CrossEx 拒绝不可用来源，在机会预览和处理确认请求时重新核对资格，读取盘口深度后再次核对。只读审查未发现新增越过写入或开仓资格检查的路径。[机会投影](../../src/monitor/perpetual.ts) · [资格检查](../../src/vendor/crossex/market.mjs) · [确认入口](../../src/vendor/crossex/live-runtime.mjs)

## 已运行

- Windows 原生 `pnpm check`、`pnpm build:web` 和 `git diff --check` 通过。导入测试增量后重跑 `pnpm exec tsc -p tsconfig.json`，通过。
- Windows 原生 `node --test` 运行架构守卫、工作台导入、监控筛选及提醒、行情 IPC、机会 v2、CrossEx 市场和资金费机会共八个测试文件，首轮 92 项通过。复核增量后重跑 `test/import-perpetual-settings.test.ts`，4 项通过，沿用其余 89 项结果。覆盖旧 v1 文件、旧 PUT、修订号上限、并发保存、同一实例失败后重试、导入中断和异常文件隔离、两个信号版本及机会资格复核。[筛选用例](../../test/perpetual/perpetual-crossex-filter.test.mjs) · [机会集成](../../test/perpetual/opportunity-integration.test.mjs) · [修订号](../../test/perpetual/alert-integration.test.mjs) · [资格回归](../../test/crossex/live-market.test.mjs) · [资金费机会](../../test/crossex/funding-opportunities.test.mjs)
- 在独立 Git 归档中比对新旧解析器。默认值和 17 组状态输入的结果及错误一致，旧版可读回新版保存的 JSON、revision 和名单。用 `deploy/component-digests.mjs` 对比四组件，只有执行面的源码指纹变化。[组件指纹](../../deploy/component-digests.mjs)
- 额外运行 `test/crossex-service.test.ts` 涉及 SQLite 的测试。Windows 上的 9 项失败在干净的 `v0.159.2` 归档上逐项复现，其中 7 项涉及仅 Linux 启用的账户进程锁，2 项涉及 Unix 文件权限。Ubuntu 结果由主线 CI 验收。[SQLite 服务用例](../../test/crossex-service.test.ts)

## 未运行

全仓测试、Ubuntu 安装和 systemd 验收交给主线 CI。浏览器验收未运行，网页复用入口已通过类型检查和构建。全部本地交易路径使用固定样例或替身，未使用真实账户、真实订单和用户服务器。
