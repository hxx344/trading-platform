# Cap YT 已领底息与当前锁定盈亏

2026-12-24，R2。独立只读监控库加表，未改交易、凭据、资产账本与安装流程。流程为作者自审、独立只读首审、两次增量复审和重新规划后的独立复审。回退至 `v0.368.0`（`1f06e7e8`），已核对正式版签名工作流与 8 个附件。旧版忽略新增补录表，无需数据迁移。

## 差异和口径

- 主线区间 `1f06e7e8..dc7aa5a3`。首审固定在 `9a7b8016..0365ccd3`，主线前进后变基为 `1f06e7e8..0bacd888`，`git range-diff` 显示补丁相同。
- `src/cap-yt/{clients,interest,feed,http,model,store}.ts`、`src/service/cap-yt.ts` 和 `src/read-projections.ts` 负责回溯、核算、按钱包补录与只读输出。`web/src/cap-yt/{CapYtPage.tsx,CapYtSettlementPanel.tsx,cap-yt-form.ts,cap-yt.css}` 展示配对盈亏、单位成本及全额回本差额。替身在 `scripts/dev-cap-yt.ts`，文档见 [Cap YT](../cap-yt.md) 第 2.3 节与[模块索引](../module-index.md)。
- 不将空单浮盈再加到锁价收入，不对已领底息再扣费。只配官方已分配量，当前成本不受 CAP 市价或预计未来收益影响。用真实投入扣除实收后均摊，负成本保留。超额空单单列，反向名义数量不参与固定锁价。

## 审查闭环

1. **P1-1** 首审复现零仓钱包尚未核清历史却被排除。修复 `09115c2f`，`model.ts` 对所有钱包检查已领息，`test/cap-yt-interest.test.ts` 覆盖零仓查到有息、零息、失败和未完成。第一次增量复审核实。
2. **P1-2** 首审复现同高同时不同分支的余额和底息混用。`09115c2f` 核对同高度查询前后与扫描端的哈希。第一次增量复审（`0bacd888..09115c2f`）仍复现负载均衡轮转时中间余额读取和同高游标复用错配。`7d7b3c36` 改为按规范块哈希查询余额和历史汇率，缓存与返回值均核对目标哈希，不支持时普通余额可读，自动底息待核。`test/cap-yt-alerts.test.ts` 和 `test/cap-yt-interest.test.ts` 覆盖同高换块、轮转、节点不支持、同高缓存与重组。
3. **P2-1** 限幅后查询跨度无法恢复。`09115c2f` 在完整区间连续成功后放大跨度，换钱包组重置。替身复现临时每次只能读取一块、空闲轮询每次新增 12 块，核对最终追平。第一次增量复审核实。

## 最终确认边界

第二次增量复审（`09115c2f..7d7b3c36`）核实余额、汇率与同高游标的修复。P1-2 仍有未确认分支返回空日志的情形，空结果缺少可比对的事件块哈希，可能把另一个分支上的领取永久漏掉。按第 6 节停止旧方案，独立只读重新规划，将自动底息上界与实时仓位分开。

- `dc7aa5a3` 按每个 RPC 自己的 `finalized` 截止并核对区块，未最终确认的尾部既不取日志，也不推进游标。信任 RPC 能完整返回其最终确认的历史。截止日期显示在配对区，余额和收益预测仍读最新仓位。
- `test/cap-yt-interest.test.ts` 复现未确认分支返回空数组，核对未提前请求该范围，确认后只补一次，并覆盖最终确认块缺失、哈希冲突、过旧、回退和超前。浏览器核对截至时间、人工覆盖与清空。

重新规划后独立复审 `7d7b3c36..dc7aa5a3` 通过。上轮 P1-2 的分叉空日志路径已闭环。P0、P1、P2 均为 0。

## 验收

- 在 Windows 原生执行 `pnpm check`、`pnpm lint:ts` 和 `pnpm build:web`，均通过。调整最终确认边界后重新执行全部定向检查与浏览器验收。
- `node --test test/cap-yt-interest.test.ts test/cap-yt.test.ts test/cap-yt-alerts.test.ts test/cap-yt-dump.test.ts test/read-token.test.ts test/read-view.test.ts web/test/cap-yt-form.test.mjs web/test/cap-yt-hedge-plan.test.mjs web/test/cap-yt-alerts-form.test.mjs test/web-css.test.ts`，179 项通过。涵盖区间不完整、日志去重、历史汇率缺失、重组、限幅恢复、部分与超额锁价、零分母、地址脱敏、原子回滚、补录清除和持仓过期。
- `node --test web/browser/cap-yt.test.mjs`，5 项通过。使用离线替身，1280 × 800 和 390 × 844 核对自动底息、覆盖、清空、缺现价与持仓失效时的显示，检查截图、横向溢出和内联样式。
- 未用 WSL、真实账户、主网 RPC、实盘服务或服务器。Linux 全量回归与签名由正式推送的 CI 和发布工作流验证。
