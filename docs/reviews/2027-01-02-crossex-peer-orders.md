# CrossEx 同户委托冲突与未分仓实仓参考

2027-01-02，R3。基线 `6e37eab1`，首审提交 `c2fe7698`，增量提交 `85b0e251`。范围见[模块约定](../crossex.md#同户委托冲突与全户实仓核对2027-01-02r3)。

## 复现与影响

同户 PEPE 暂停、MAGMA 有未决原单且证据冲突时，即使两组的合约完全不同、当前没有挂单，分仓仍须拒绝。旧工作台将上次核仓成功提示改成「实仓读数不可用，请刷新核对」，丢失了完整账户已返回、另一组的委托仍待核对这两个事实。修复前 `CX-PEER-VIEW` 同户用例在该场景拿不到诊断。截图不足以确定真实账户的原号和触发字段，也不能推断历次自动复查原因。

- 服务端修改 `src/crossex/{portfolio-account,portfolio-risk,service-views,types}.ts`。从实际拒绝点区分证据争议、未决数据、挂单不符与归属不明。仅已登录页面可取得同次完整且未满 6 秒的参考读数。异常信息不携带账户原文、凭据或订单标识。
- 页面修改 `web/src/crossex/` 下的 `CrossExPage`、`CrossExWorkbench`、`CrossExTaskOverview`、`CrossExProgressPanel`、`WorkbenchRecords`、`CrossExExitEstimate`、`crossex-display`、`use-crossex-session` 和 `workbench-view`。只读切组沿用原有选择动作。实仓按两份合约的计量单位分别展示，保留本组账本数和历史复查时间。
- `State.account` 仍为空，`accountError` 及杠杆阻断保留。全户参考不进入分组账户缓存、可用保证金、平仓收益或恢复计算。无行情订阅变更，无数据库、部署或授权调整。只读令牌和 MCP 不使用本次诊断。

## 回归

Windows 原生隔离账本及替身。完成 `pnpm quality:plan`、`pnpm quality:test --risk R3`（16 个文件）、`pnpm check`、`pnpm lint:ts`、`pnpm build:web` 与 `git diff --check`。定向集运行后补充一个没有证据冲突的对照用例，再次核对类型及两个受影响测试文件。

- `test/crossex-notice.test.ts`、`test/crossex-portfolio-account.test.ts` 首审前共 18 项通过。模拟 PEPE 账本与全户实仓相差 1,000 份，确认参考量来自本次读取、账本和暂停状态不变、无额外读账或派单。覆盖同号歧义、换组、缺页、时钟超前、过期、鉴权失败及普通账实差异。
- `test/crossex-generic-recovery-speed.test.ts` 与 `test/crossex-auto-resume.test.ts` 定向验证 40 次上限、退避与转人工，3 项通过。
- `web/browser/crossex-portfolio-notices.test.mjs` 在 1280 和 390 宽度核对警告、全户数量和未分仓标识、收益不可估算、继续按钮禁用、读数过期和切组零写请求。与组合确认、分组、风险和旧争议停止共 24 项通过，另验 ADL 与排名 5 项通过。两种宽度无 CSP 报错和页面横向溢出。

## 固定差异审查

首审与增量复审分别使用独立只读上下文，结合 Codex Security 核对同户交易边界。首审范围为 `6e37eab1..c2fe7698`，增量仅查 `c2fe7698..85b0e251`、直接调用与测试。

- P1 `CX-PEER-AMBIGUOUS`。原先只看已遍历的挂单、本组和在途意图。第三组历史记录同号，或先读到同文本异号的异常挂单时，可能错误指定唯一跳转目标。在 `retainOrders` 已经拒绝的分支比对本页及各参与组在途和已记委托，同时核对现场与原意图的两种编号。拒绝条件、`projectAccount`、`portfolioClient` 的交易约束不变。
- P2 原文容易让人误以为组合列表接口也会撤下 `pnlUsd`。已在[模块文档](../crossex.md#同户委托冲突与全户实仓核对2027-01-02r3)区分既有接口、只读参考与工作台展示。
- 增量用例修复前实际返回 `order`，修复后同号、同文本和两种排列均返回 `ambiguous`，无 `peerKey`，账户仍拒绝。增量执行 `pnpm check`、`pnpm lint:ts`、上述两份后端测试共 19 项、同户冲突浏览器用例均通过。复用未变的前端构建、其余桌面与手机场景和定向集。增量复审确认两项均已闭环，P0、P1、P2 未决项均为零。

## 候选预验中的测试修正

[首次候选](https://github.com/hxx344/trading-platform/actions/runs/53272931817) 的单测分片 4 在自动重试后仍报 `invalid_session`，Windows 本地按测试名复现。原生跨所账户装配按系统时间检查会话，`test/native-spread-audit-20270102.test.ts` 的 P1-1 模拟会话固定于 2027-01-02 03:00 UTC 到期，测试在检查 ADL 账户锁前就失败了。

`2aecd4ee..2e85599c` 仅把该用例的起点改为测试启动时间，保留一小时有效期和所有断言。文件内 5 项、`pnpm check`、`pnpm lint:ts` 和差异检查通过。独立只读复审确认未决事件、损坏记录和同 UID 轮换保护均保留，生产代码与会话校验未改动。此增量为 R1，P0、P1、P2 均为零，整体仍按 R3 重新预验。

## 未运行与回滚

未运行真实服务、交易所、账户、探针、WSL 和服务器操作。Linux 全量检查、安装、巡检、签名由候选和正式工作流把关，本记录不预记结果。无数据迁移。回退前停发、撤权、按原号核清在途委托和两腿，备份账本后退至已核验附件的 [v0.439.4](https://github.com/hxx344/trading-platform/releases/tag/v0.439.4)。退回后仍须人工核对原单。

~~~quality
{"reviewed":"2e85599c","findings":[{"id":"CX-PEER-AMBIGUOUS","severity":"P1","cause":"ambiguous-peer-order-attribution","file":"test/crossex-portfolio-account.test.ts","title":"CX-PEER-AMBIGUOUS 第三组历史原号或同页挂单重叠不指向单组，顺序不影响结果"}]}
~~~
