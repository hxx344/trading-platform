# DEX 价差 Entropy 远价 ALO 挂撤测速与预测挂单对冲腿边际护栏 独立 R3 审查记录

2026-12-09，**R3 高风险**（涉及 Hyperliquid/Entropy 真实资金通道新增 Post-Only `Alo` 挂单与 `cancelByCloid` 撤单签名及 `orderStatus` 终态核验、只读接口 `oid` 匿名脱敏、前端测速确认弹框与状态展示；同步包含 R2 预测挂单模拟盘对冲腿边际失效即时撤单与挂单期漂移诊断）。方案、影响面与回滚基线见 [docs/dexspread.md](../dexspread.md) §26.6、§66.11 与 [docs/frontend.md](../frontend.md)。

- **提交范围**：
  - 审查原始提交区间：`bfc8fdc0..2210f33f`（首轮 R3 独立审查）与 `2210f33f..8ca8bdcc`（二轮增量复审）
  - 变基至最新主线 `origin/main`（`78cfe08f`，`v0.229.1`）后对应提交：`78cfe08f..87be4187`（`3d3e4315` 功能基线，`87be4187` 审查修复提交）
- **审查方式**：首轮高深度独立只读子代理审查（`inherit` 主档模型）+ 二轮轻量独立只读子代理增量复审（`flash` 模型，仅核查增量修复区间与指定契约调用点），上下文均与作者隔离
- **回滚版本**：`v0.229.1`（`78cfe08f`，无 SQLite 表结构变更、无配置键破坏性变更、无部署脚本或执行面新导入，可直接无损回退）

## 首轮独立 R3 审查（`bfc8fdc0..2210f33f`）

结论：`P0=1、P1=2、P2=4、P3=1`。

已核实无问题的关键路径：

- `src/live/hyperliquid-signing.ts` 与 `src/varlighter/orders.ts`：`iocOrderAction` 放宽 `tif: 'Alo'` 与 `cancelByCloidAction` 签名动作字段、统一复用 `sendL1Action`、`queryOrderStatus` 严格核验 `cloid`/`coin`/`side`/`origSz`（`verifyIdentity: true`）且 `orders` 仍走现有 `dex` 服务依赖边界（不引入执行面导入）。
- `src/varlighter/order-bench.ts`：单调时钟按 `L203` 在首次发起撤单前启动且跨 429 重试不重置；`L206` 撤单信号与用户「停止测速」`runStop` 解耦（停止只缩短驻留，必先撤清当前已挂 ALO 单）；单笔 `$30` 硬上限、`100–500 bps` 远价折让、`2^46` 独立 `clientId` 与非 Entropy 场所 HTTP 400 拒绝。
- `src/varlighter/maker-signal.ts` 与 `src/varlighter/maker-paper.ts`：抽离 `effectiveOpenBasisBps`、`closeTargetPnlBps` 与 `checkHedgeEdgeCancelForOrder` 同源复用定价公式；对冲腿边际失效即时撤单绕过 `minQuoteLifeMs` 与平仓 `1.5x` 防抖并保留下单期 `order.hedgeExpectedPx` 记录挂单期漂移；平仓 0ms 冷却、开仓单侧短冷却防反复抖动。
- `web/src/varlighter/varlighter-order-bench-form.ts`、`VarLighterOrderBench.tsx`、`varlighter.css`：前端表单边界校验、非 Entropy 自动回退、确认弹框提示与严格零内联 `style=` / 零 `<script>` CSP 合规。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P0 | `src/varlighter/order-bench.ts` 在 `cancelByCloid` 返回成功后，若后续 `queryOrderStatus` 失败、返回 `absent`、身份不符、非撤单终态或因停机跳过，仍落入 `classification: 'ok'` 并清理 `pending`（Hyperliquid 部分成交后撤单同样返回 `canceled`，存在漏报残仓风险）。 | 已修：强制要求 `finalInspect?.kind === 'order' && finalInspect.terminalCanceled && finalInspect.filledQty === 0` 方可返回 `ok` 并清理 `pending`；其余一律升级 `unknown`、保留 `pending` 账本、中止本轮并触发 `liveBlock`；补齐 `test/dex-order-bench.test.ts` 用例 8 与 11。 |
| P1 | `src/read-redact.ts` 未对 `/api/varlighter/order-bench` 的 `probes[].oid` 做匿名脱敏，违反 `L215`。 | 已修：`src/read-redact.ts` 将 `/api/varlighter/order-bench` `probes[].oid` 纳入 `whole(field, name, path, true)`（保留 `null`，数字映射为 `acct-*` 且与 `entropy-cost` 稳定一致）；补齐 `test/read-token-dex.test.ts`。 |
| P1 | `web/browser/varlighter-order-bench.test.mjs` 的替身 `VenueTrader` 签名与真实契约不符（`cancelByCloid`/`queryOrderStatus` 传参及 `kind: 'found'`），导致浏览器测试静默落入 RTT 回退路径而未测通真实链上时间统计。 | 已修：按真实 `VenueTrader` 契约修正替身，并断言 `链上时间戳 1 笔`、无时钟偏移告警、精确校准参数与明细单元格。 |
| P2 | `src/varlighter/orders.ts` 的 `placeAlo` / `cancelByCloid` 在 HTTP 429 JSON 错误体或 HTTP 200 限流文本下未设置 `rateLimited: true`。 | 已修：统一引入 `RATE_LIMIT_TEXT` 并在顶层 `body.status === 'err'` 与 `statuses[0].error` 均按 `httpStatus === 429 || RATE_LIMIT_TEXT.test(...)` 标记 `rateLimited: true`；补齐 `test/dex-orders.test.ts`。 |
| P2 | `src/varlighter/order-bench.ts` 在 `placeAlo` 返回 `unknown` 时仅对 `inspect.working === true` 补撤（遗漏索引滞后 `absent` 或查单失败），且补撤复查后未刷新 `inspect` 导致 `chainStatus` 残留旧 `open`。 | 已修：凡未证实非活动终态一律发防御性 `cancelByCloid` 并复查回写 `inspect` 同步 `chainStatus`/`oid`（查到成交即时归类 `filled`）；补齐 `test/dex-order-bench.test.ts` 用例 5 与 5b。 |
| P2 | 分支基于旧主线 `v0.227.0` 切出，合入前需变基至最新 `origin/main` 并同步更新文档回滚基线版本。 | 已修：二轮增量复审通过后零冲突变基至最新 `origin/main`（`78cfe08f`，`v0.229.1`），并更新 `docs/dexspread.md` 与 `docs/frontend.md` 回滚版本为 `v0.229.1`（`78cfe08f`）。 |
| P2 | `test/dex-order-bench.test.ts` 缺少若干失败路径回归（幂等 409 冲突、P0 查单异常、撤单非 429 REST 确认 vs 3 次失败、`placeAlo unknown + absent`、dwell 停机）。 | 已修：在 `test/dex-order-bench.test.ts` 补齐用例 5b、8、9、10、11。 |
| P3 | `scripts/dev-varlighter.ts` 预览模拟 `queryOrderStatus` 硬编码 `nowMs - 560`，增大 `cancelDelayMs` 时触发假时钟偏移。 | 已修：改为按 `order.clientId` 记录 `oid`/`placeSendAt`/`cancelSendAt` 动态生成一致链上时间戳。 |

## 二轮增量复审（`2210f33f..8ca8bdcc`）

结论：**通过**，首轮全部 P0 / P1 / P2 / P3 问题均已闭环（P2 #3 变基与回滚版本回填按约定于复审后完成），核查了 `read-redact.ts` `whole()` 跨接口映射与 `null` 保留、`order-bench.ts` `pending` 销账守卫闭环、`orders.ts` 限流正则无误伤，**新发现：`P0=0、P1=0、P2=0、P3=0`**，无需升级高深度模型复审，满足 R3 合并门槛。

## 已运行验证（变基后全套复验）

- 类型检查：`pnpm check` 通过。
- 前端构建：`pnpm build:web` 通过。
- 执行面边界核验：`node deploy/component-digests.mjs .` 通过（临时 `.*-sha256` 文件已清理）。
- 定向单元测试：`node --test --test-reporter=dot test/dex-hyperliquid.test.ts test/dex-orders.test.ts test/dex-order-bench.test.ts test/read-token-dex.test.ts test/mcp-readonly.test.ts test/dex-maker-signal.test.ts test/dex-maker-paper.test.ts web/test/varlighter-form.test.mjs web/test/varlighter-order-bench-form.test.mjs` 全部通过。
- 真实无头 Chrome 浏览器验收（`1280×800` + `390×844`）：`web/browser/varlighter-order-bench.test.mjs` 与 `web/browser/varlighter-maker.test.mjs` 全部通过。

## 未运行（交由 Ubuntu CI 与上线实测）

- 本机为 Windows，未执行 Linux 专属安装与 systemd 验收（`deploy/test-install.sh`、`deploy/test-platform-systemd.sh`）及全量 6 分片测试，随原子推送至 `main` 与发布标签后由 GitHub Actions 在 Ubuntu runner 自动覆盖。
- 真实 Entropy 主网账户 `far_alo_cancel` 挂撤测速与线上预测挂单模拟盘改善观察未在本机执行，已登记至 [docs/live-results.md](../live-results.md)。
