# KORU 分批开仓委托与私有推送复查

2026-12-22，R3。首审 `5b7b050b..f573ec19`，增量 `f573ec19..3acd626c`、`3acd626c..3cef4bde`。涉及 `src/crossex/{client,maker-state,rpi,types}.ts`、`web/src/crossex/CrossExProgressPanel.tsx`、`test/crossex-ws.test.ts`、`web/browser/crossex.test.mjs`、[模块说明](../crossex.md)和索引。停止新增，核清在途原单、成交、对冲与双腿归属，保留账本和配置，可回退至附件已核实的正式版 `v0.351.9`。无数据库或配置迁移。

## 隔离回放

实际服务、签名客户端、私有推送解析与独立 SQLite，真实网络由进程内替身替代。截图只证明当时的提示与页面数据，无法还原现场回报顺序。

- 起仓 1,000 股，计划 9,000 股，单批 200 股。间隔 1 秒、最低价差 1 bp 时，配对 1,800 股后模拟撤单终态和同号早 1 毫秒的零成交挂单推送乱序。原版本暂停，新版按原号复查后配对 2,000 股。推送复查原因在下批和重启后可查。
- 间隔 5 秒、最低价差 0 bp 时，配对 2,000 股后模拟撤单查单临时断网。核实终态、对冲与账户后配对 2,200 股。另测临时查无、503、满成、鉴权失败、错误原号、持续查询失败和急停。读取失败不得作为未成交的凭据。
- 部成 40 股只对冲 40 股，再按 160 股余量重挂。持续乱序到达两次独立复查上限后停止追加。人工暂停、身份冲突、交易所风险收紧和未确认撤单均不能自动续挂。

## 独立只读审查与修复

只读规划后由作者自审。固定提交后分执行与记录两路独立审查，按增量复核。下列为发布前替身回放发现的问题。

| 等级 | 触发及后果 | 修复与断言 |
| --- | --- | --- |
| P0-1 | 挂单滞留或部分读取失败时，重读可能覆盖同期仓位换号、数量与风险反证 | 核对同轮快照，复查期间的残缺读取不补读放行。覆盖 `lag-*`、`mixed-read`、`partial-risk` |
| P0-2 | 已提前撤单却晚到，后一次查单可能掩盖首次终态 | 保留本地首次撤单时间与 WS、GET、挂单列表所见撤单时间，覆盖 `early-terminal`、`early-push`、`early-ws`、`early-get` |
| P0-3 | 挂单已结清但最后一笔对冲尚在途，此时推送超出原单已确认量的仓位 | 收紧结清后可解释范围，`partial-ahead` 保留已核实对冲且不追加 |
| P0-4 | 协议错误、模式冲突或未来时间戳未在后续查单、重复帧和滞留行保留 | 对实际解析的行保留本地校验结果，覆盖 `dual`、`label`、`error`、`future`、`ws-error`、`late-error` 及滞留行 |
| P0-5 | 过滤前后行数相同但分页头明确不完整 | 完整性标记同时核查分页，覆盖 `pagination`、`partial-page` 及 `partial-list` |
| P0-6 | 临时查单失败后的旧活单触发重复撤单 | 撤单终态独立保留，`earlier-open`、`same-open` 各只撤一次，`newer-open` 禁止续挂 |
| P0-7 | 诊断写入失败中断原单查撤 | 非恢复性日志延至撤核后写入，复查日志失败只否决续挂。用 `log-failed` 的 SQLite 触发器拒绝写入，断言原单已撤 |
| P2 | 重启或后续异常覆盖初始原因，逐笔冲突、鉴权异常未正确分类 | 复查前写未完成记录，`again`、`during-read`、`trade-conflict`、`auth` 核对记录和脱敏 |

Codex Security 工作台无法识别 Windows Git 工作树，未生成工作台报告。用插件本地固定差异工具逐轮列出 8、7、4 个文件，按原号、成交证据、专户归属、重试权限、失败写入与诊断内容做本地审查。未使用 Daybreak。

两路第二次增量复审均通过。执行复审额外回放 22 个场景及对照。记录复审确认写入失败时仍有两次原号查询、一次撤单，并验证 401 和 403 的归类。无未决 P0、P1、P2。

## 验证

- Windows 原生 Node 24.22.1，`pnpm check`、`pnpm lint:ts`、`pnpm build:web`、`git diff --check` 通过。
- `node --test --test-concurrency=2 test/crossex-ws.test.ts test/crossex-rpi.test.ts test/crossex-execution.test.ts test/crossex-r3-hardening.test.ts test/crossex-client.test.ts test/crossex-refusal-contract.test.ts` 最终 612 项通过。中间回归发现撤单查无叠加查询超时的提示丢失，保留撤单复查原因后重验通过。
- `node --test --test-name-pattern="CrossEx 开仓挂单在途时" web/browser/crossex.test.mjs` 通过。使用替身页面展开任务记录，检查 1280 与 390 宽度、原因与结果、手机滚动位置和横向溢出。最后增量只改服务端和服务端测试，复用网页验证结果。
- 未使用 WSL，未运行实盘、真实服务或服务器部署。Linux 全量测试交由发布提交的主线 CI。
