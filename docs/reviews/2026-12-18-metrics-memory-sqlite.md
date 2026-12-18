# 运行指标的内存对照与 SQLite 分库统计

2026-12-18，R2。回滚版本 `v0.318.2` 已核对正式附件。功能范围 `e1c48094..11e32cf1`，修复范围 `11e32cf1..c8eb2eab`。见[可观测性文档第 7.1 节](../observability.md)。

## 范围与审查

- 后端涉及 `src/service/{metrics-history,metrics-sqlite,obs-wiring}.ts`。在原登录会话接口内按原始分钟采样判断主机余量与 RSS，按查询首尾统计各库增减。只调整独立指标库和读数，交易、凭据、权限、服务参数与部署流程不变。
- 页面涉及 `web/src/operations/{MetricsTrendPanel.tsx,metrics-trend-model.ts,metrics-trend.css}`。沿用现有四张 SVG 与轮询层。工作台 `src/ServerStatusPage.tsx` 仅有实时资源卡，趋势图延续本平台现有交互。
- 用例在 `test/metrics-and-logs.test.ts` 和 `web/browser/observability-logs.test.mjs`，同步 `docs/observability.md`。
- 作者自审 D1–D7。独立只读首审固定在 `11e32cf1`，发现 P1 一项、P2 两项。修复均在 `c8eb2eab`。增量复审由另一位审查者仅核对本轮差异、直接调用方和测试。三项均已闭环，未决 P0、P1、P2 均为 0，可以合入。

| 编号 | 触发场景 | 处理与复验 |
| --- | --- | --- |
| P1-1 | 离线、恢复等待或跨两个采样周期时，旧数据仍可能显示绿色提示 | `SampleStatus` 按读取状态和服务端年龄加本地经过时间判断。浏览器先推进时钟，再模拟隐藏、离线、恢复请求挂起与成功，断言绿色提示只在新鲜且就绪时出现。 |
| P2-1 | 旧版读取七天时会把每条采样里的全部清单加载进内存 | 主列保持前五名，其他文件在同一事务写入附表，覆盖和裁剪时清除关联记录。验证 512 个长文件名、附表写入失败整笔回滚、同时间戳改写和过期裁剪。 |
| P2-2 | 缺口间只有一个点时 SVG 单独的移动指令不可见 | 几何模型保留孤立点，在曲线上独立绘制圆点。验证断线、多段、连续点和浏览器中堆与 RSS 的单点。 |

## 验证

Windows 原生、生产页面构建和隔离数据通过以下检查。

- `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check`。首次构建的 JSX 语法问题已修复并重新通过。
- `node --test test/metrics-and-logs.test.ts` 18/18。覆盖 1h 与 7d 同窗判压、可用内存缺失、失败及过期探测、总量与增长独立或同时触发、旧快照缺项、WAL/SHM 归并、净减少和失败恢复。截图数值 2800.4 MiB、净增 84.1 MiB 只触发总量项。
- `node --test --test-timeout=45000 web/browser/observability-logs.test.mjs` 3/3。Chrome 1280 和 390 宽度目视截图，进程与区间切换、键盘、触摸读数、排序、旧响应、离线恢复、CSP 和横向溢出均已核对。`node --test --test-name-pattern '#68' web/browser/loading.test.mjs` 3/3，首屏预算通过。
- 另在临时目录按 60 秒间隔写入 10081 个样本，每次 42 个库，第 42 个库每分钟增 100 字节。7 天查询返回 240 点、42 个库，净增 1008000 字节。用 `git show v0.318.2:src/service/metrics-history.ts` 取出的旧版读七天并改写同一时间戳，再由新版读取，缺失明细正确标为未知。

未运行生产服务、真实账户、线上数据库或 WSL。Linux 全量测试由发布提交的主线 CI 完成。回滚至 `v0.318.2` 无需改配置或迁移数据，旧版恢复为每次采样只保存前五名。
