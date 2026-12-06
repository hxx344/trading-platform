# R3 审查记录 · Variational 全额成交回报取 `price` 作为成交均价

2026-12-07，基线 `0d36d958`（`v0.201.0`），对应 `6912066f` 逃逸缺陷修复。

## R3 变更前四项说明

1. **用户可见行为**：原生跨所套利中 Variational 委托在交易所完成全额成交（`/api/orders/v2` 返回 `cleared`/`filled`/`settled` + 匹配 `qty` + `price`，不带 `filled_qty` 与 `execution_price`/`avg_price`/`fill_price`）时，正常核对为已成交并记录成交均价，不再反复报错「Variational 有成交但没有成交均价」并在 60 秒后转人工。
2. **影响面**：仅修改 `src/live/variational.ts` 的 `parseOrderRow`（被 `place()` 即时回执与 `query()` 已知/旧原号查单共用），影响含 Variational 的原生跨所开平仓核对与重启恢复；不改 SQLite 表结构、配置格式、传输白名单或其他交易所连接器。
3. **失败路径与回滚**：
   - 失败保持 fail-closed：`row.price` 缺失、`null`、空串、非正或非法格式，以及显式 `execution_price`/`avg_price`/`fill_price` 为空串、非正或非法格式时仍抛 `ShapeError` → `read-failed`，保留原号与锁不误结案；零成交（`filled_qty: '0'`）带 `price` 返回 `averagePrice: null` 不触发矛盾，带非零显式成交均价仍拒绝；`canceled`/`expired`/`partially_filled`/`new`/`failed` 仍须提供明确累计成交量。
   - **回滚版本**：`v0.201.0`（提交 `0d36d958`）。不涉及库或配置迁移，可直接回退；回退前须停用含 Variational 的自动规则并核对在途 Variational 委托（注意回退到 `v0.201.0` 会重新触发本次逃逸缺陷）。
4. **本次不做**：
   - 不放宽 `pending`/`canceled`/`expired`/`failed` 缺少 `filled_qty` 时的 fail-closed 证据要求；
   - 不改写线上已转人工并由用户确认的旧任务 `11014421` 历史记录；
   - 不顺带重构显式多别名均价字段的逐项冲突校验（见下方已登记 P2）。

## 范围与审查方式

- **文件范围**：`src/live/variational.ts`、`test/variational-send-fence.test.ts`、`test/native-spread.test.ts`、`docs/native-spread.md`、`docs/reviews/2026-12-06-variational-account-evidence.md`、`docs/reviews/2026-12-07-variational-cleared-price.md`。
- **等级与方式**：R3 高风险；由独立只读 R3 审查子代理（按 `docs/code-review.md` 与 `.claude/agents/r3-reviewer.md` 标准，读取 L039、L054、L084、L091、L092、L093、L095、L100、L110、L212）核查。

## 审查结论与处置

- **结论**：P0 = 0，P1 = 0，P2 = 3，P3 = 1；满足 R3 合并门槛。
- **已核实内容**：
  - 因第 770–771 行要求 `cumulative ?? (status === 'filled' ? reportedQuantity : undefined)` 非空，`fillPrice ?? row.price` 仅放开全额成交（`cleared`/`filled`/`settled` 且回显匹配委托量、缺 `filled_qty`）对 `row.price` 的回退，其余分支与改动前等价；
  - 零成交仍不采纳 `row.price` 且保留显式均价矛盾检查；显式 `execution_price`/`avg_price`/`fill_price` 损坏或为空串时不会回退 `row.price`；Variational 仅发送 `/orders/new/market`，不会误认限价单价格；
  - 已核对 `place()`、`lookupKnownOrder`、`lookupLegacyOrder`、`compareTerminals` 及 Binance/Bybit/OKX/CrossEx/传输桥，无同类遗漏。
- **问题与处置**：
  1. `[P2] 审查记录与死链`：已创建本文件并补齐 R3 四项说明、回滚基线 `v0.201.0`（`0d36d958`）及实跑证据。
  2. `[P2] src/live/variational.ts:776-779 显式多别名均价字段短路校验（6912066f 既有代码）`：**登记后续收口**。当前真实 Omni `/api/orders/v2` 回报不并发下发多套显式均价别名；本次热修保持最小生产代码面，后续若观察到场所同时返回多个显式均价字段，再统一改为遍历 `['execution_price', 'avg_price', 'fill_price']` 校验一致性。
  3. `[P2] test/variational-send-fence.test.ts 价格回退边界用例缺口`：**已修复**。补齐 `price: 'bad'` / `0`、`cleared` 缺 `qty` 带 `price`、`avg_price: ''` / `fill_price: 'bad'` 不回退 `price` 及 `filled`/`settled` 仅带 `price` 断言。
  4. `[P3] docs/native-spread.md:38 口径表述`：**已修复**。明确缺省或 `null` 视为未提供、显式空串 `''` 或损坏值不回退，并如实注明正累计成交量缺省显式均价时同样可回退 `price`。

## 验证证据

- **已运行（Windows 原生，最终源码冻结后）**：
  - `pnpm check`：通过（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，exit 0）；
  - `pnpm build:web`：通过（2254 模块，built in 801ms）；
  - `node --test --test-concurrency=2 --test-reporter=dot test/variational-send-fence.test.ts test/native-spread.test.ts test/native-spread-details.test.ts test/executor.test.ts test/boundaries.test.ts`：5 份测试入口 166 项全部通过（含新增全额成交 `price` 回退正/反例与真实执行器 + 临时 SQLite 端到端回放）；
  - `git diff --check`：通过（无空白/换行问题）。
- **未运行 / 待实测**：
  - Linux 全套单测与安装测试交由 GitHub Actions Ubuntu CI 执行；
  - 真实 Variational 生产账户在升级后首次开/平仓时复核 `/api/orders/v2` `cleared` + `price` 结案（线上的两笔 TAO 历史成交均价加权值 `137.46575` 与持仓 `avg_entry_price` 一致，且任务 `11014421` 报错与本缺陷完全吻合；部分成交/取消带成交量场景的真实字段形态仍待实盘样本确认）。
