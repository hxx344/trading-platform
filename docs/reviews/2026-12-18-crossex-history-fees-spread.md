# CrossEx KORU 成交历史手续费与差价损失

2026-12-18，R3。回滚 v0.305.0，无配置或数据迁移。操作前按[模块说明](../crossex.md)核清在途订单与未决事项。

## 范围与方法

- 首轮 `a5c25ff2..5ac62db1` 按 D1–D7 分后端与前端两路高深度独立只读审查。修复 `5ac62db1..a6af9b02` 由新的独立审查者增量复核。
- 范围为 `src/crossex/{types,client,service,history}.ts`、`web/src/{CrossExAccount.tsx,crossex-form.ts,crossex.css}`、`test/crossex-{client,history,execution}.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/{crossex,frontend}.md` 及相连的 `evidence.ts`、`execution.ts`、`ledger.ts`、`module.ts` 与 `LESSONS.md`（L039、L093、L205、L212、L215）。
- 安全与资金边界逐轮核对：`parseOrder` 在 `filled === '0'` 时维持原有 `EXECUTION_FIELDS` 强拦截，已成交委托与逐笔成交的新增展示字段走永不抛错的容错解析，不阻断 `lookup`/`matchOrder` 实盘结清，也不令 `proveMissing`/`excludeTrades` 误抛 `OrderEvidence`；历史查询维持登录会话独占不向只读令牌暴露；终态委托仅增加可选展示键，无 SQLite 表结构或配置变更，可平滑回退 `v0.305.0`；前端零内联 `style=`、零 `<style>`/`<script>`、零 `!important`。

## 发现与处置

| 等级 | 触发与影响 | 处理与验证 |
| --- | --- | --- |
| P1 | 无 `orderId` 的匿名或重名 `text` 逐笔与已成交委托并存时重复进入孤立组，造成批数、差价损失与手续费双倍计数；零成交委托与同 `text` 无 `orderId` 逐笔矛盾漏判 `inconsistent`；孤立 `oid:` 带场所前缀致跨所冲突失效、`txt:` 缺方向且跨时段误合并 | a6af9b02 建立全量 `(venue, side, text)` 索引并分两阶段归属，存在未归属已成委托时匿名/歧义 `text` 逐笔不再生成孤立腿，零成交冲突标 `inconsistent`，`oid:` 去场所前缀，`txt:` 按方向与 60 秒间隔拆分。单测覆盖全部反例 |
| P1 | 0 逐笔仅有未配对已成委托时，`hasTradeView` 遗漏 `analysis?.unmatched.length`，导致「近期成交」误显「暂无成交记录」并隐藏单腿手续费与告警 | a6af9b02 纳入 `analysis?.unmatched.length` 并修正无逐笔说明。浏览器验收覆盖 0 逐笔未配对委托回退 |
| P2 | 同已知非 USDT 币种手续费与返佣正负抵消归零（如 `+0.02 GT` 与 `-0.02 GT`）时，`hasNonUsdt` 误保持粘性，界面显示 0 费却提示「含非 USDT 手续费」 | a6af9b02 保持 `hasUnknownCoin` 粘性，`hasNonUsdt` 按净额 `byCoin` 判定。单测覆盖单对与跨对净额归零 |
| P2 | 活动挂单 `openOrders`（`PARTIALLY_FILLED`）的逐笔成交落入孤立组绕过 `non-terminal` 守卫 | a6af9b02 新增 `opts.openOrders` 并由 `CrossExAccount` 透传，命中活动挂单的孤立逐笔标 `non-terminal` 禁自动配对。单测与浏览器覆盖 |
| P2 | `.cx-metric strong` 与 `table.data td` 默认色覆盖 `.cx-up`/`.cx-down`/`.cx-warn`，新增红绿语义配色失效 | a6af9b02 零 `!important` 提高选择器优先级，浏览器通过 `getComputedStyle` 核实红绿计算颜色生效 |
| P2 | `formatDecimal` 将 `< 5e-11` 非零极小额折叠为 `'0'`，与未知币种/非 USDT 降级及红绿配色冲突 | a6af9b02 按有效位数扩展小数（超 18 位改科学计数），非零值永不折叠为 `0`；规范币种与多币种负返佣拼接。单测覆盖 `1e-12`、`1e-25` 与空白币种 |
| P2 | 报错且保留旧行时可能落入「暂无成交记录」；「近期委托」及过滤后 0 行 KORU 窗口缺失 100 条截断提示 | a6af9b02 允许报错旧行继续分析，并在委托页与空筛选窗口展示截断提示。浏览器覆盖空筛选截断场景 |
| P2 | 并发 `revision` 失效重试、外层异常、客户端零成交科学计数 `fee` 与浏览器缺费/未知币种降级缺少测试覆盖 | a6af9b02 补齐全部客户端、服务、计算、表单及 1280/390 浏览器场景断言 |

增量复审完成，未遗留 P0、P1、P2 或 P3。

## 验证

- Windows 原生 `pnpm check`、`pnpm build:web`、`git diff --check` 通过。首轮通过 `node --test` 覆盖 CrossEx 客户端、历史计算、执行服务、定价、盘口、回滚预览、前端表单与 6 项浏览器场景；修复后重跑受影响的全部客户端、历史计算、执行服务（含并发合并、修订重试与二次失效、外层异常）、前端表单测试及增强版 1280/390 成交历史浏览器验收（含计算样式颜色、缺费/未知币种/非 USDT 降级、0 逐笔回退与空筛选截断），无横向溢出或 CSP 异常。
- 仅使用本机 Windows 原生工具与替身数据；Linux 平台行为与全套回归交由主线 CI 验收。未使用真实账户、凭据或实盘委托，真实 Gate CrossEx 账户的实盘手续费符号、返佣、点卡非 USDT 扣费及落账时延待实盘核验，未部署服务器。
