# CrossEx 执行、恢复、服务与工作台分阶段重构审查

2026-12-30，R3。基线和回退版本为 [v0.430.1](https://github.com/hxx344/trading-platform/releases/tag/v0.430.1)（`33b48d99`）。[模块说明](../crossex.md#分阶段拆分执行与服务及工作台提示2026-12-30r3)列出维护入口和不变的交易边界。独立首审与增量复核已完成，页面 1 项 P1、3 项 P2 和恢复回放 1 项 P3 均已处理。本批没有遗留的 P0、P1 或 P2。

## 集成范围

各路独立提交，集成人串行合入。下表均为集成分支上的提交。后端文件在 `src/crossex/`，工作台文件在 `web/src/crossex/`。

| 固定区间 | 实际改动 |
| --- | --- |
| `33b48d99..f9b4b062` | 实施前登记范围、分工、失败处理和回退版本。 |
| `f9b4b062..6377217a` | `e6c06a57` 固定双腿、重启及同账户残腿回放。`6377217a` 固定连续修订时丢弃旧现场、同步命令释放和请求号重放。仅新增测试。 |
| `6377217a..35db2756` | `ed71f73f` 拆出原号和合约身份，接入客户端、证据、执行和账本。`0ded671e` 拆出批次归属、配平和修复预算，接入组合风险与开仓成本。`35db2756` 拆出证据归并、终态判定和 KORU 增量结算。 |
| `35db2756..673748c7` | `4b86cbeb` 拆分 `executePairBatch` 及挂撤、终态、对冲、核仓和残腿修复。`4e72113c` 统一原号和同步拒单反证，保留未绑定候选检查。`673748c7` 拆出自动恢复决策、KORU 回补和账户核验。 |
| `673748c7..ab521790` | `578bb0cb` 至 `ecf905eb` 共 9 笔服务提交，分离历史、现场、调度、命令、账户操作和预览。`88015340` 拆分表单、会话和写命令。`9dea15fd` 调整工作台刷新、挂撤和回执提示。`ab521790` 仅扩展拒绝提示契约的扫描范围。 |
| `ab521790..9ce18797` | 仅修正 [回放替身](../../test/crossex-refactor-replay.test.ts) 的收单计数并补反例。 |
| `9ce18797..6670e06a` | 合入 `e477dbee` 的前端修复，仅涉及 3 个页面源文件、2 个单测和 2 个浏览器测试文件。 |
| `6670e06a..7367a1df` | 合入 `3924e0b5` 的 4 行组合测试，单独验证与上批首腿受理号重复的情形。 |

## 独立首审与增量复核

后端四路独立只读审查，页面另核。审查者与作者上下文隔离，首审使用 Ultra，按[审查标准 D1–D7](../code-review.md#4-审查维度)和 Codex Security 核查固定差异及直接相关路径，未接入 Daybreak。下列内存对照仅用于比较行为，与仓库测试分别记录。

| 路径与区间 | 核查和结果 |
| --- | --- |
| 订单证据、KORU，`33b48d99..35db2756` | 核对原号、跨合约同号、迟到反证、部分撤单及增量结算。内存运行新增 12 项测试，以种子 `123456` 对照 2,200 组、每组 8 步，结果与写入次数一致。未发现 P0–P3。 |
| 通用批次，`33b48d99..673748c7` | 对照通用执行及修复路径的 59 个 `await`，核查发单前后顺序、占额释放、跨组反证与原号保留。未发现 P0–P2。 |
| 恢复，`33b48d99..673748c7` | 核查重启、原单核清、分片预扣、只减和续跑权限。未发现 P0–P2。替身误计 1 项 P3，已复核。 |
| 服务，`33b48d99..ab521790` | `service.ts`、15 个 `service-*.ts` 和两份测试共 18 个文件。内存回放 6 种命令、7 种历史分页、恢复时 10 次核单预算及退避和临发撤权，检查 125 条拒绝文案与 2 个动态模板路径。未发现 P0–P2。 |
| 页面，`33b48d99..ab521790` | 核查 `web/src/crossex/`、`web/test/crossex-*.test.mjs` 和 `web/browser/crossex-portfolio.test.mjs`。首审发现下列 3 项提示问题。 |

**恢复 P3 已闭环**　`test/crossex-refactor-replay.test.ts` 原先在临发检查之前登记收单，把本地拦截也计成发送。新增「首腿意图落盘后临发盘口失效，模拟交易所收单为零，重启仍能核对原号」先复现误计 1 笔。`9ce18797` 调整为检查通过后计数，断言模拟收单和交易所订单为零、查询沿用原号、重启保留意图且无成交。`ab521790..9ce18797` 已独立增量复核，单文件 9 项通过，生产代码未改。

### 页面首审与修复

以下三项均在修复前的 `194ca03c` 复现。已逐文件比对 `web/`，修复前与集成版 `9dea15fd` 一致，修复后 `e477dbee` 与 `6670e06a` 一致。`9ce18797..6670e06a` 独立增量复审确认三项均已闭环，未发现新增 P0、P1。下列测试位置以 `7367a1df` 为准。

| 等级与编号 | 触发条件和处理 | 回归断言 |
| --- | --- | --- |
| P1 `CX-NEXT-MAKER` | 上批完成或撤余的旧文案使下一批正常挂单仍报未决。`crossex-display.ts` 按原单终态、批号、方向和数量核对上一批进度，同时核对当前组合与任务。 | [组合单测](../../web/test/crossex-portfolio.test.mjs#L581)和[工作台](../../web/browser/crossex-portfolio.test.mjs#L1747)覆盖 PEPE 双向挂单。正常下一批仍占用组合并显示在途。缺回号、拒绝、未知、冲突、过期或批号矛盾仍警示。 |
| P2 `CX-LEGACY-HISTORY` | 旧 KORU 与其他合约的同号历史误报。`conflictingOrder` 按客户号、场所和合约判定。 | [组合单测](../../web/test/crossex-portfolio.test.mjs#L639)区分 KORU 和 PEPE。客户号命中、身份缺失和活动单矛盾不能忽略。 |
| P2 `CX-RECEIPT-RISK` | 一键平衡的部分未核实回执可以关闭。`use-crossex-session.ts` 和 `CrossExPage.tsx` 改按操作匹配完整成功回执。 | [表单单测](../../web/test/crossex-form.test.mjs#L46)和[平衡页](../../web/browser/crossex-balance.test.mjs#L595)检查受理号不符、持仓未能核实和未知结果。仅确认成功的回执提供关闭按钮。 |

**增量复审 P2 `CX-PRIOR-ID-TEST` 已闭环**　原反例先因活动委托号不符而拦截，未单独验证上批原号。`7367a1df` 的[正反对照](../../web/test/crossex-portfolio.test.mjs#L613)清空活动委托和整户历史，仅改变本次受理号。新号应显示在途，重复上批首腿受理号须保留警示。仅在内存移除 `lastOrders` 检查，补测前原用例仍通过，补测后第 616 行反例按预期失败。在集成版 `7367a1df` 运行 `node --test --test-reporter=spec web/test/crossex-portfolio.test.mjs`，24 项全部通过。`6670e06a..7367a1df` 独立增量复核确认旧断言保留，新断言能单独检出该缺陷，未发现新问题。

## 已运行的检查

本机使用 Windows 原生工具、隔离 SQLite、替身交易所和浏览器替身。各次计数按提交列出，重叠用例不相加。

- **旧版基线**　`33b48d99` 上运行 `test/crossex-{original-orders,portfolio-adl,generic-recovery-speed,portfolio-repair,book-r3-audit,ws-cancel,ws-hedge,ws-residual,multi-pair}.test.ts` 和 `test/trading-faults.test.ts`，10 个文件 558 项通过。未改生产代码时新增双腿回放 7 项、服务边界 2 项通过。
- **接线与恢复**　`4e72113c` 使用 `node --test --test-concurrency=2` 执行 `test/crossex-{batch-rules,refactor-replay,evidence-identity,evidence-facts,exec-r3-audit,multi-pair,generic-market-hedge}.test.ts`，74 项通过。10 个变更文件定向类型检查无诊断。`673748c7` 的恢复策略和回放 11 项通过。
- **后端集成回归**　`9dea15fd` 上运行 `node --import=./scripts/test-stdout-guard.mjs --test --test-concurrency=3 --test-reporter=spec`，逐一传入 `test/crossex-{original-orders,generic-recovery-speed,portfolio-repair,book-r3-audit,ws-cancel,ws-hedge,ws-residual,multi-pair,auto-resume,auto-conflict,exec-r3-audit,generic-market-hedge,ws-evidence,ws-settlement,rpi,portfolio,portfolio-ledger,portfolio-handoff,r3-hardening}.test.ts` 展开的 19 个文件，937 项通过，0 项跳过。
- **构建与浏览器**　`9dea15fd` 的 `pnpm build:web`、`pnpm lint:ts` 和首轮浏览器验收通过。`web/browser/crossex-{portfolio,adl,balance,history}.test.mjs` 共 44 项通过。首轮未覆盖全部页面首审反例。
- **契约**　`ab521790` 的 `pnpm check` 通过，含 14 项架构检查和 3 项源码契约。`node --test test/crossex-refusal-contract.test.ts test/crossex-service-boundaries.test.ts` 共 5 项通过。相对 `33b48d99`，服务、执行与采证文件合计 184 种静态 `conflict` 文案和 2 种模板均保留，杠杆模板改由 `service-leverage.ts` 扫描。
- **页面修复集成**　`6670e06a` 的 `pnpm check`、`pnpm lint:ts`、`pnpm build:web` 均通过。`node --test --test-concurrency=3 --test-reporter=spec 'web/test/crossex-*.test.mjs' web/test/desk-drafts.test.mjs test/crossex-refusal-contract.test.ts` 共 184 项全部通过。
- **定向检查与导出兼容**　`6670e06a` 的 `pnpm quality:test --risk R3` 选中 17 个文件，全部通过。使用 TypeScript Compiler API 对比基线，原有 117 个模块的 1,049 个导出名称及类型、值分类均保留，另新增 4 个导出。
- **页面增量验收**　`6670e06a` 在 `pnpm build:web` 后用替身核对 1280、390 两种宽度，以下命令选中 19 项，全部通过。`7367a1df` 仅改组合单测，复用页面构建与浏览器结果。

```powershell
node --test --test-reporter=spec --test-concurrency=2 --test-timeout=90000 --test-name-pattern='工作台通知|通用双腿 MAGMA 1:1 残腿|常驻持仓情况|回执|待核|杠杆|手动关闭|蓝色|跨组|部分成交|本组合约|切换工作台区域|当前组合|在途持仓|切组|自动调仓|调仓部分|单组账户换绑' web/browser/crossex-portfolio.test.mjs web/browser/crossex-balance.test.mjs
```

### 跨版本账本恢复

用 `33b48d99` 在临时目录生成 3 份独立 SQLite 账本，沿用隔离回放夹具分别由 `673748c7` 和 `9dea15fd` 恢复。两个版本均通过 3/3，重启未重复记账。

| 旧账本中断点 | 恢复结果 |
| --- | --- |
| 首腿部分成交后撤余，终态迟到 | 按原号核清后只对冲 4。 |
| 第二批对冲满成，回执丢失 | 核清原单，无重发，累计进度为 8。 |
| RPI 对冲部分成交，回执丢失 | 按已成交量仅补剩余 2。 |

## 首轮候选与浏览器替身修正

首轮候选 `2cdc5ac5` 的[运行 52767073633](https://github.com/hxx344/trading-platform/actions/runs/52767073633)失败，未合入主线。浏览器分片 1、3 分别在该版 `web/browser/crossex-books.test.mjs:400`、`web/browser/crossex-pairs.test.mjs:72` 等待「挂单在途」时超时。自动重试仍在同两处失败，Windows 原生替身也复现了两个超时。

**CX-MAKER-FIXTURES**　正常开仓场景缺少 `reduceOnly: false` 或对应组合行，页面按证据不全保留警示。`2cdc5ac5..b9d32c05` 只修改上述两个测试，按首腿意图和组合投影同步任务、持仓、开仓标志及零成交进度。保留[Gate 缺开仓标志](../../web/browser/crossex-books.test.mjs#L403)及[PEPE 缺组合行、实仓矛盾和过期](../../web/browser/crossex-pairs.test.mjs#L110)的反例。缺证时仍显示原号和警示，证据齐全时恢复在途展示。生产代码和已复核结论不变。

修复分支 `8ef6323f` 在 1280、390 两种宽度定向执行两次，每次 2/2 通过。集成版 `b9d32c05` 的 `pnpm lint:ts` 通过，`node --test --test-reporter=spec --test-concurrency=2 web/browser/crossex-books.test.mjs web/browser/crossex-pairs.test.mjs` 通过 16/16。`2cdc5ac5..b9d32c05` 独立增量复核通过，缺证、账实差异、过期和零发单断言保留，未发现新增 P0、P1 或 P2。

独立对照使用 `2cdc5ac5` 的服务与页面代码，与 `b9d32c05` 一致。隔离 SQLite 和交易所替身下，将 `service.state()` 的返回值经 JSON 序列化后再解析。PEPE 首批和完成四批后的第五次挂单、KORU 首批和批内追价均由 `routineMaker` 判为正常在途。缺少 `reduceOnly`、缺上批证据、版本错位等 6 组反例均判为需要核对。PEPE 服务回放覆盖「等待下一批」，「等待重挂」另由浏览器替身覆盖。

## 发布门禁与回退

`33b48d99..b9d32c05` 的 26 笔提交逐一核对通过，`git diff --check` 通过。后续候选 CI、正式主线 CI 和签名发布结果待按[发布流程](../release.md)分别核验。未使用 WSL，未连接实盘账户、运行交易所探针或部署服务器。

回退前停止新增，按原号逐组核清委托、杠杆、调仓、ADL 和残腿，核实实仓归属并完成必要交接。停机备份账本及配置后回退至 `v0.430.1`。未核清不得恢复发单，不得用旧快照覆盖进度或恢复已撤销授权。

~~~quality
{
  "reviewed": "b9d32c0544af3fb61d5d606b25393efba4e3e62c",
  "findings": [
    {
      "id": "CX-NEXT-MAKER",
      "severity": "P1",
      "cause": "crossex-maker-progress-display",
      "file": "web/test/crossex-portfolio.test.mjs",
      "title": "CX-NEXT-MAKER PEPE 双向挂单在上批完成或核清撤余后进入下一批，拒绝、未知、冲突和过期仍警示"
    }
  ]
}
~~~
