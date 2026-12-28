# 原生跨所配对加仓与默认双向 ADL 自动平衡

2026-12-29，R3。基线 `5cd44b41`（正式版 `v0.401.1`）。只在独立工作树处理本需求。主工作树中除息套利相关的三个提交未纳入发布。

## 审查范围

- 功能基线 `5cd44b41..8d1016a6`。涵盖 `src/native-contracts.ts`、`src/dual-leg/native-portfolio.ts`、`src/native-spread/{executor-runtime,adl-guard}.ts`、`src/service/executor-capabilities.ts`、`web/src/native-spread/` 的配对表、委托表单、请求核验与样式，相关服务端、前端和浏览器测试，模块文档与索引。
- 第一轮修复 `8d1016a6..61cc9165`。另涉及 `src/legs/{executor,native-adl-claims}.ts`、`src/native-spread/execution-module.ts`、`src/service/{l205-wiring,local-l205}.ts`、账户仲裁文档及 Gate、分时规则、L205 集成测试。
- 第二轮修复 `61cc9165..9e5c116f`。统一历史 ADL 未决读取，保护原号核清后的基线，补足两所快照时序、旧库锁定和签名期间归属变化测试。
- 作者自审加隔离上下文独立只读审查，首轮分配对交易与 ADL 状态机两路。后续每轮更换审查者，限本轮增量、直接调用与测试。按 D1–D7 核实交易授权、数量与账户归属、失败和恢复、读写并发、状态展示与回退。资金与权限边界按本地固定提交评估。

## 发现与处理

首审同根问题合并记录。表中的测试均为隔离替身。

| 等级 | 复现与风险 | 修复与证据 |
| --- | --- | --- |
| P0 | 长时断档后沿用旧盈利，或把新亏损与旧价格拼成盈利 | 仅在完整持仓行消失且基线仍有效时使用前一整行，复核前后校验时效。`native-adl-recovery` 双向断档、亏损与缺字段 |
| P0 | 双向仓新增反向持仓或第三所共腿，旧配对仍可加仓 | 核仓同时验证正反向与完整账户集，读取跨越结算时失效。预览、受理、首腿发送复核。`native-spread` 和 `native-spread-dex-funding-alo` 的反向仓、刷新与共腿用例 |
| P0 | 原单已见部成，旧零成交终态仍授权按原量续发 | 同一原号保留成交量和时间下限，查不到或发生冲突不续发。`native-adl-recovery` 的部成、重启、错号与终态冲突 |
| P0 | ADL 待核时其他模块可能写入同一账户合约 | 按原 UID 和标的声明两腿占用，同时保护账户解绑与换绑。`l205-cex-exec-audit` 的同 UID 拦截、异 UID 放行、人工确认释放 |
| P0 | 两腿实际同步下降，交错读取误动原有余量 | 记录对侧原有未配对量，每档取其与手动保护量的较大值。`native-adl-recovery` 的 10/12 → 8/12 → 8/10 不下单 |
| P1 | 现场复核期间又减仓，第二次缺口被吞掉 | 只扣本次核实的成交，下一份新鲜持仓独立确认剩余变化。双向连续下降和底仓测试 |
| P1 | Gate 委托面值与原始持仓乘数直接比较 | 按基础币委托，用步长核对每张乘数。加仓、双向只减、步长漂移拒绝测试 |
| P1 | Variational 受理后丢失原号类型 | 保留原号字段和成交下限，查单按原类型核实。受理、重启、冲突转人工测试 |
| P1 | 分时开仓已有底仓但尚未成交，监控和展示归属不一致 | 按规则账户识别已有底仓。`native-spread-timed` 验证监控、只减和暂停同一规则 |
| P2 | 缺少人工确认能力投影验收 | 用真实能力投影走 HTTP，验证只读令牌拒绝、活动事件拒绝和会话确认 |

第一次增量复审仍阻断两项，另补一项测试。

- P0。旧版完成记录若仍有原单未核清，首次巡检前也必须占用原账户。统一查询覆盖此窗口，恢复写入后走未决状态索引。修复前同一用例显示已完成且未阻拦，修复后已验证本模块、跨模块、账户解绑及人工确认后释放。
- P1。10/10 首次读到 8/10，二读已为 5/10。原号确认先减 2 后若复用旧样本，下一轮只补 1。修复前双向复现。修复后等待两腿读取均起于确认后且已反映目标腿成交，再补 3，覆盖同轮、重复刷新和晚到快照。
- P2。增加签名期间才出现第三所共腿的测试，验证连接器已进入签名，发单数仍为零。

第二次增量复审通过，确认旧库两类未决状态在启动时均占用原账户，核清后才能释放。双向回放均验证只减 2 和 3。签名期间共腿实测没有发单。P0、P1、P2 均已关闭，可以合入。

## 验证记录

均在 Windows 原生环境运行。未使用 WSL。SQLite、模拟账户与连接器替身相互隔离。

- 功能基线 `pnpm check`、`pnpm build:web`、267 项定向测试和 Playwright 7 项通过。后续改动只涉及后端、测试与文档，页面仅引用持仓类型，复用前端构建。
- 第一轮修复后 `pnpm check` 及以下 412 项通过。首次新增的 L205 夹具缺少事件主键字段，补齐后验证了真实确认与释放。
- 第二轮修复后，执行器、账户仲裁和原生模块 353 项通过。补充持仓读取起点与签名期间共腿检查用例后，重跑 `pnpm check`、下列前五个测试文件 190 项以及 `node --test web/browser/native-spread-timed.test.mjs` 7 项，全部通过。各轮复用未变的检查，数字有重叠。
- 浏览器使用 1280 和 390 视口。核对入口与禁用状态、增量预览、确认后每腿由 0.05 BTC 加至 0.06 BTC，盈利多腿下降至 0.04 BTC 后仅买回 0.02 BTC 空仓，检查记录方向、布局、控制台及 CSP。确认前没有订单。
- 未验证真实交易所成交、延迟或 ADL 原因。未使用真实凭据、探针或服务器。全量 Linux 验收和签名正式发布由发布提交的远端 CI 把关。

```powershell
node --test --test-concurrency=3 test/native-adl-recovery.test.ts test/native-spread.test.ts test/native-spread-dex-funding-alo.test.ts test/l205-cex-exec-audit.test.ts test/native-spread-timed.test.ts test/native-spread-ladder.test.ts test/native-spread-venues.test.ts test/native-spread-hyperliquid.test.ts test/l205-arbiter.test.ts test/architecture.test.ts test/executor.test.ts test/executor-modules.test.ts test/trading-module-manifest.test.ts web/test/native-spread-form.test.mjs web/test/native-spread-requests.test.mjs
```

## 回退

停止新委托、自动规则与巡检，按交易所原号核清所有在途委托、已对冲量、ADL 未决及双腿实际敞口，完成必要的人工交接并备份执行库，方可回退 `v0.401.1`。无表结构迁移，旧版只支持空腿触发卖多，不能交给它继续核对或补发买空事件。恢复后重新核实账户和持仓。
