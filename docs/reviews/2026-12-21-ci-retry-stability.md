# CI 首轮失败与发布重跑

2026-12-21，R3。基线 `0cc06eab`，首审 `0cc06eab..6b3df115`，增量复审 `6b3df115..63f9be75`。回滚版本为已核实正式发布与八项锁定附件的 `v0.351.5`。CI 行为随仓库代码生效，撤回时用新提交还原脚本、测试及说明，不移动旧标签。无配置或数据迁移。

## 运行证据

以 [主线推送 CI](https://github.com/hxx344/trading-platform/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush) 编号 1041 至 1183 的 100 次运行为样本，按运行 ID 单列首次尝试，排除手动预验。19 次首轮失败，9 次第二轮通过，1 次第三轮通过，另 9 次该运行仍失败。按同一 SHA 关联的发布中，17 次首次发布在等待 CI 时失败，14 次读到的是 CI 第一次失败。其中 7 次 CI 第二轮通过，例如 [CI 1171](https://github.com/hxx344/trading-platform/actions/runs/50689809395) 对应的[首次发布检查](https://github.com/hxx344/trading-platform/actions/runs/50689809948/job/156414201498)。这是运行记录，不能直接当成邮件数量。

- 18 次重跑的第二轮开始时间与首次结束时间相差 5 至 13 秒。按运行列表保留原始创建时间，用首次失败、第二轮起止及结果模拟 10 秒轮询，19 个案例中 9 个放行，10 个仍拒绝。未模拟第三次尝试及额外手动补验。
- [状态页挂载](https://github.com/hxx344/trading-platform/actions/runs/50651755147/job/156294736683)与[健康指标](https://github.com/hxx344/trading-platform/actions/runs/50621522099/job/156200095239)均可能遇到虚拟时钟暂停后懒加载面板无法显示。账本用例两次在[全文查找 101](https://github.com/hxx344/trading-platform/actions/runs/50498035050/job/155814988190)失败，随机导入批次生成的摘要也可能包含这三位数字。旧日志没有响应正文，无法还原当时具体匹配的位置。
- [CrossEx 拒绝提示](https://github.com/hxx344/trading-platform/actions/runs/50783926346/job/156717233011)及[中止信号](https://github.com/hxx344/trading-platform/actions/runs/50784449562/job/156718965256)连续两次尝试都失败，所在源码已由后续版本修复。本次把相关检查和架构基线提前到本地，保留远端全部测试。未改性能阈值、重试次数和通知设置。

## 独立审查与处理

独立只读规划后由作者自审，隔离上下文首审按 D1–D7 和 Codex Security 固定补丁风险核对。新审查者只复核修复区间及直接调用方。无 P0，以下两项 P1、两项 P2 均已闭环，无未决项。

| 级别 | 触发条件和修复 | 回归依据 |
| --- | --- | --- |
| P1 | 失败记录的结束时间回退会使旧预验变成补验。`scripts/wait-ci.ts` 核对同一运行的身份、创建时间和更新时间 | `test/wait-ci.test.ts` 拒绝乱序和矛盾记录，接受合格的新补验 |
| P1 | 空原因跳过或预期失败也可发出通过事件。`scripts/check.mjs` 要求指定文件内真实通过的顶层测试 | `test/ci-workflow-guard.test.ts` 用独立进程验证正常、跳过、待办、预期失败、空套件和缺项 |
| P2 | 最后一次查询跨越总时限。`scripts/wait-ci.ts` 放行前检查单调时钟 | `test/wait-ci.test.ts` 模拟迟到成功、重跑未登记、取消及二次失败 |
| P2 | 挂载前持有主机请求可能超过 5 秒。`web/browser/fixture.mjs` 在暂停轮询时等待本地资源加载并推进 500 毫秒虚拟时间 | `web/browser/sidebar.test.mjs` 和 `observability-logs.test.mjs` 保留原断言，额外延迟状态页分块 5.5 秒两例通过 |

`test/asset-dex-spread.test.ts` 单独核对版本摘要与存储状态，继续核对账户编号、字段及地址。`.github/workflows/ci-retry.yml` 只改注释。行为说明见 [CI 与验收](../ci.md)。发布仍要求同一提交的合格证据，不改变手动补验矩阵、权限、签名或实际交易路径。

## 验收

- Windows 原生 `pnpm check` 通过，注入直接调用 `AbortSignal.any` 的临时文件时按预期失败，清理后通过。`pnpm build:web`、首轮 38 项定向测试和 12 项替身 Chrome 用例通过。修正后发布与工作流 27 项、两个状态页文件 7 项通过，未改页面代码，复用构建、账本和运行时计划结果。未使用 WSL、实盘或部署服务器。
- Ubuntu [首轮预验 1187](https://github.com/hxx344/trading-platform/actions/runs/50788560886) 与[最终预验 1188](https://github.com/hxx344/trading-platform/actions/runs/50790134973) 均首次通过。最终预验对应 `63f9be75`，21 个任务成功，包括 6 个测试分片、3 个浏览器分片共 208 项、5 组安装、2 组巡检、Node 24.15.0 和 24.22.1 的强制 GC、混合负载及报告上传。未请求逐文件耗时重测，未改部署激活，按工作流跳过完整 systemd 场景。
