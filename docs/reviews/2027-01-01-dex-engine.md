# DEX 价差引擎第一批拆分审查

2027-01-01，R3。固定审查范围为 `b1f017c6..68db6100`，共 15 个文件。采样数据同时供实盘判断使用。本批保持交易逻辑和对外契约不变。[模块说明](../dexspread.md#引擎拆分第一批2027-01-01r3) 记录分工、失败路径和维护入口。

## 变更范围

三组基于同一提交提取，集成人串行合并 [engine.ts](../../src/varlighter/engine.ts) 和 [engine-shared.ts](../../src/varlighter/engine-shared.ts)，更新 [DEX 说明](../dexspread.md) 和 [模块索引](../module-index.md)。引擎入口从 8,692 行降至 7,240 行。下列生产文件均在 `src/varlighter/`。

| 范围 | 提取文件 | 新增回归 |
| --- | --- | --- |
| 行情采样、平仓统计 | `engine-market.ts`、`engine-closed-views.ts` | [4 项](../../test/dex-engine-market.test.ts)覆盖目录失败、深度过期、落盘失败后重采、询价途中配对变化、UTC 日界和 24 小时边界 |
| 历史、回测和分页 | `engine-history.ts`、`engine-replay.ts`、`engine-pages.ts` | [5 项](../../test/dex-engine-history.test.ts)覆盖预热和滑动窗口、并发与停服、回测失败后释放、分页截断和读库失败 |
| 剥头皮、账户和汇总 | `engine-scalp-views.ts`、`engine-account-views.ts`、`engine-summary.ts` | [3 项](../../test/dex-engine-views.test.ts)覆盖北京时间日界与滚动窗口、缓存时钟回拨、在途部分成交、账户切换和快照过期 |

## 审查结果

独立审查者按 [D1–D7](../code-review.md#4-审查维度) 只读核对固定差异与直接相关路径。原有 196 个命名函数声明中，142 个原位函数与 20 个迁出函数的函数体保持不变，其余 34 个逐项核对。确认行情时效、历史缓存失效代次、账户隔离、分页与回测、发单和落盘的先后次序、关停回收与基线一致。

Codex Security 在本地复核固定差异，核对凭据与账户指纹隔离、盘口取值时点、推送中的凭据快照与发包顺序、只读 Worker 和导出限制。语法树对照与原逻辑相符。

两路审查均未发现 P0、P1 或 P2。采纳 1 项 P3，修正模块说明中对依赖的描述，明确行情采样经 `ingest` 回调进入原引擎的入库和交易流程。仅调整文档，无代码修复。

## 验收

- Windows 原生运行 `pnpm quality:plan --risk R3`、`pnpm quality:test --risk R3`（选中 16 个单测文件）、`pnpm check`（架构 15 项、专项 3 项）、`pnpm lint:ts` 和 `pnpm build:web`，均通过。
- 通过 `node --import=./scripts/test-stdout-guard.mjs --test` 补测 `varlighter`、`dex-spread-hotpath`、`dex-service`、`dex-ticks`、`dex-scalp`、`dex-scalp-profit`、`dex-scalp-telemetry`、`dex-live`、`varlighter-dex-risk-r3-audit` 和 `trading-faults` 共 10 个测试文件，366 项通过。Windows 条件跳过 `dex-service` 的 5 项文件和进程场景，交给 Ubuntu 候选 CI。
- Playwright 验收 `dex-accounts`、`varlighter-arb-loading`、`varlighter-order-bench` 和 `varlighter-maker`，共 9 项通过。
- 同一套 TypeScript 类型检查器分别读取原版与功能提交，比对 44 项导出、24 个引擎成员和 67 个视图接口，逐项双向可赋值。另核对运行时 41 个导出的名称、常量及函数签名。
- 39 组离线回放逐项 JSON 一致，含正常开平、过期、波动暂停、报表、历史、普通与自适应回测及参数错误。3 个新增测试文件的 12 项回归在提取前后均通过。

## 未运行与回退

仅使用替身、隔离数据库和离线数据，未连接真实账户或交易所，未运行凭据桥、探针或服务器部署。合入前须对独立候选核验 Linux CI，正式发布另行验证主线和签名。

回退目标为 [v0.437.1](https://github.com/hxx344/trading-platform/releases/tag/v0.437.1)。无数据或配置迁移。若观察到偏差，先停新增并按在途原号核清挂单、实仓、未决和残腿，保留原库与配置再回退。

~~~quality
{"reviewed":"68db610007c2d6eb4a32812521499aea9dd98c61","findings":[]}
~~~
