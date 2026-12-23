# Cap YT 钱包领息核验与现在卖出测算

2026-12-24，R2。固定功能基线 `016db3e6..301521a2`，增量复核 `301521a2..2caef0e7`。作者自审与隔离上下文独立只读审查。回退至 `v0.373.0`，已确认该标签的 CI、签名发布、正式版和锁定的 8 个附件。无存储、权限或配置迁移。

## 范围与核验

- `src/cap-yt/{clients,contracts,interest-history,interest,feed,model,exit}.ts` 复用当前单飞采集和已确认区块游标。获取 Pendle 本市场钱包交易，按回执和主网历史汇率核算，不采用上游美元利润。覆盖截止由独立的合约日志和主网规范块核对，最近区间增量读取。未核实的数据不推进历史进度，外部异常不回显。信任独立索引对已标记历史的完整性及主网 RPC 对规范区块的回答。超过限额或源不可用时区块回溯可能需要多轮。
- `web/src/cap-yt/{CapYtPage,CapYtExitPanel,CapYtSalePanel,CapYtSettlementPanel,cap-yt-sale,cap-yt.css}` 共用卖出损耗与未舍入数据。首位的预计锁定利润仅按配对入场金额减全部剩余净投入，未配对 CAP 没有标记价收益。原有持有到期与逐日退出是独立的计算。见[模块说明](../cap-yt.md)及[索引](../module-index.md)。
- `test/cap-yt-interest.test.ts` 使用替身，覆盖多钱包同笔多事件、重复索引、零仓、尾段补漏、新领取、组合变化，以及索引和回执异常时从首个缺口核对。另在 Node 隔离替身中使 Pendle 读取超时，同一轮退回 RPC 补全。本轮未把任何实际地址、真实交易或用户仓位写入样本。
- `web/test/cap-yt-exit.test.mjs`、`web/browser/cap-yt.test.mjs` 覆盖原始报价、部分与超额配对、过期撤值、现价或 APY 缺失、损耗修改、越界和重置。核对浏览器桌面 1280×800 与手机 390×844 布局、CSP 及回退提示。

## 独立结论

首审发现两项 P1 和一项 P2。三项均先用新增断言复现，再在 `2caef0e7` 进行首轮修复。

1. P1，官方请求刚完成但返回较早的整点分配。现在卖出、逐日曲线和退出评估共用分配时间检查，超过一小时加数据有效期时撤下卖出结果。断言覆盖边界、超出 1 毫秒和上游落后两小时。
2. P1，慢索引叠加区块头读取会用尽时间，下一轮可能反复从同一位置重新开始。按钱包组摘要保留下一轮的完整区块扫描预算。测试覆盖第一次超时、第二轮追平和切换组合立即重试。在单次 RPC 延迟 550 毫秒的替身上首轮 6003 毫秒超时，第二轮 3895 毫秒完成。
3. P2，配对金额不到半美分时按展示值判零会隐藏利润。现在按未舍入的入场金额计算，覆盖配对金额 0.00097 美元与未配对两种情形。

第一次增量复核确认两项 P1 已闭环，P2 还需覆盖配对数量舍入到零的情况。用 0.00001 CAP 复现了应有预计利润却返回空值的问题。在 `2caef0e7..33e79308` 改用原始金额判断是否配对，同步处理均价、清仓和缺配对提示。修复后真实零配对仍返回空值，微量配对保留预计利润。再次独立复核该增量确认 P2 闭环，无未结 P0、P1 或 P2。重跑检查、静态检查、网页构建、卖出和表单测试 27 项及浏览器 7 项，均通过。

发布前对齐 `05d490a3` 的 CI 更新，`git range-diff` 确认三笔补丁逐一相同。交付范围为 `05d490a3..0bf3c419`，依次对应 `61c66bb5`、`4e9fc84b`、`0bf3c419`。对齐后再跑 `pnpm check`、`pnpm lint:ts` 和下述 92 项测试通过，复用未变化的页面构建和浏览器验收。

## 检查

- Windows 原生 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 均通过。
- `node --test test/cap-yt-cash.test.ts test/cap-yt-interest.test.ts test/asset-positions-service.test.ts test/cap-yt.test.ts test/cap-yt-alerts.test.ts test/cap-yt-dump.test.ts test/asset-positions-cycle.test.ts test/read-token.test.ts test/read-view.test.ts web/test/cap-yt-form.test.mjs web/test/cap-yt-hedge-plan.test.mjs web/test/cap-yt-alerts-form.test.mjs test/web-css.test.ts web/test/cap-yt-exit.test.mjs` 通过 266 项。更换为独立模拟数据后重跑卖出测试 14 项通过。浏览器 `node --test web/browser/cap-yt.test.mjs` 通过 7 项。
- 修复后重跑 `pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`node --test test/cap-yt-interest.test.ts test/cap-yt-alerts.test.ts test/cap-yt.test.ts web/test/cap-yt-form.test.mjs web/test/cap-yt-exit.test.mjs`（92 项）、上述浏览器验收（7 项），均通过。其他未变的测试复用首轮结果。
- 仅在本地通过公开接口对一个用户指定地址核对新查询路径。Pendle 本市场的领息记录、独立合约事件、成功回执、SY 兑换率与实收一致，组内去重，尾段追至最终确认块。没有运行实盘服务或变更服务器，没有读取交易密钥。Linux 全量回归和发布签名由正式工作流执行。

## 慢网络下核验时间的增量复核

2026-12-24，R2。基线 `a214d59d..ea93d6d4`。对齐主线行情测试更新后，`git range-diff` 确认交付范围 `74e0295b..a4e40864` 补丁相同。回退到已通过主线 CI、签名核验并锁定 8 项附件的 `v0.374.0`，仍支持钱包历史和区块回退。

- 对同一个公开地址复测时，发现网络延迟增加后，有时能读到交易回执却来不及核对汇率。独立限时 3 秒会放弃该段，即使整轮还剩时间。`src/cap-yt/clients.ts` 让钱包历史、回执和历史汇率共用本轮剩余时间。单请求最多 2.5 秒，整轮 6 秒上限、外部取消、同组下轮直接补扫和进度提交条件均保留。同步更新[模块说明](../cap-yt.md)。
- `test/cap-yt-interest.test.ts` 使用模拟时钟。4.5 秒的核验原先退回区块扫描，修复后只补尾段。6.3 秒的核验中断，同组下一轮从最早未核块开始，不重复累计。修改后以公开地址实测，首轮核完历史，第二轮补齐最后 440 块，金额与前两次完整核验一致。
- Windows 原生 `pnpm check`、`pnpm lint:ts`、`git diff --check` 和上文 5 个定向测试文件（新增一项后共 93 项）通过。未改页面，复用构建和 7 项浏览器验收。未运行实盘服务或部署。独立只读审查复核限时、取消、进度和去重，未发现 P0、P1、P2。
