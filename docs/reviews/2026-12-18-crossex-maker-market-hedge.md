# CrossEx 普通 Maker 与 RPI 模式 Binance 对冲腿改用市价单

2026-12-18，R3。完成三轮独立只读审查（含合入 v0.316.0 常驻 WS 后的高深度复审），未关闭的 P0、P1、P2 均为 0。回滚目标为 v0.316.0（`c697500a`）。回退前须停止所有普通 Maker 与 RPI 任务（含暂停与待核对状态），核清全部 `job.pending`、`job.ioc` 与双腿持仓/残腿，保留连接与账本即可回退。

## 受审范围

正式代码范围为 `5760e25b..a46336d1`（受审基线 `c697500a` 对应 v0.316.0，受审提交 `97d99430`、`a993e435` 在无冲突变基到无关改动 v0.316.1 `5760e25b` 后对应 `cc6119f2`、`a46336d1`，代码内容完全一致，共 27 个文件；已签发的 v0.316.0 与 v0.316.1 均可用作回滚目标）。

- 后端与契约：`src/crossex/{client,evidence,execution,guards,history,ledger,pricing,rpi,service,types}.ts`、`src/read-projections.ts`、`src/read-redact.ts`。
- 页面与表单：`web/src/crossex/{CrossExAccount.tsx,CrossExMarket.tsx,CrossExPage.tsx,crossex-form.ts,use-crossex.ts}`。
- 测试与文档：`test/crossex-{ws,rpi,client,history,pricing}.test.ts`、`test/read-token.test.ts`、`web/test/crossex-form.test.mjs`、`web/browser/crossex.test.mjs`、`docs/crossex.md`、`docs/module-index.md`。
- 独立只读审查按三阶段执行：
  1. 初版按「后端执行/协议/风控」与「前端/只读契约/历史」两路高深度审查，对齐 v0.315.0 后由全新增量复审子代理核验全部修复文件及 `readonlyState()` 全部调用方（`cockpit-wiring`、`global-risk`、`analytics`、`daily-report`、`domain-assembly`），结论通过（P0=0、P1=0、P2=0、P3=0）。
  2. 主线推进发布 v0.316.0（常驻 WS 挂撤、`maker-market.ts`、`maker-state.ts` 与 `test/crossex-ws.test.ts`）后，重新变基对齐至 `c697500a` 形成 `97d99430`，保留全部 v0.316.0 语义并将 Binance 市价对冲接入常驻 WS `place_order` / `pushedOrder` / `usedDepth` / `capacityUsed` 快速路径。
  3. 派发全新高深度独立只读 R3 审查者核查 `c697500a..97d99430` 及 `maker-state.ts`、`maker-market.ts`、`private-stream.ts` 直接关联方，结论通过（P0=0、P1=0、P2=1 测试缺口、P3=0）；随即在 `a993e435` 补齐该 P2 测试并重跑验收，全部问题清零。

## 发现与处置

| 级别 | 复现路径 | 修复与验证 |
| --- | --- | --- |
| 基线 | 期间主线先后发布 v0.315.0（撤单采证、`observeAccount`、`fokRepair`）与 v0.316.0（常驻 WS 挂撤、`maker-market`、`maker-state`） | 依次变基至 `c697500a` 生成 `97d99430`，完整保留撤单采证、WS `place_order`/`cancel_order`、同帧 `usedDepth`、累计 `capacityUsed` 与 6 秒来源时效限制，同步回滚版本为 v0.316.0 |
| P1 | 普通 Maker / RPI 仅发生纯 FOK 延迟补对冲（`fokRepair: 'full'`、无 `MARKET` 成交）时，历史行误标为「+ 市价」 | `97d99430` 抽出 `historyModeLabel()`，区分「+ FOK 补对冲」「+ 市价 · 含 FOK 补对冲」「+ 市价」「+ IOC」，补齐后端、表单与浏览器用例 |
| P2 | `marketHedgeSize` 用未按步长向下取整的 `left` 与 `maxSingle` 比较，子步长尾数（如 `left=5.3, maxMarket=5, step=1`）可能误触发防残腿缩片 | `97d99430` 先计算 `hedgeable = down(left, step)` 与 `maxSingle = min(hedgeable, down(maxMarket, step))`，仅 `hedgeable > maxSingle` 才触发缩片，补齐 `5.3 -> 5`、`6.3 -> 4` 单测 |
| P2 | 只读投影与脱敏契约缺漏 `plan.mode`、`tif`、`job.ioc` 及本地快照 `iocId`/`iocFill`/`iocPositive`/`iocConflict`，且 `iocId` 未入 L215 订单引用脱敏表 | `97d99430` 在 `service.ts`、`read-projections.ts`、`read-redact.ts`（`ORDER_REF_FIELDS` 新增 `'iocid'`）补齐并核查全部调用方，补齐 `test/read-token.test.ts` 断言 |
| P2 | `reconcile` / `recoverMaker` 新增 6 条 409 中文核对提示未登记前端 `refusalHints` 白名单 | `97d99430` 在 `web/src/crossex/crossex-form.ts` 补齐 6 条提示并补单测 |
| P2 | 非 WS 场景测试缺口（`MARKET` 不利成交价与超额冲突、`maxSlices = 8` 截断、切腿清预览、`slice > maxMarket` 拦截、`computeRemainingMargin` 双侧缓冲） | `97d99430` 在 `crossex-client`、`crossex-rpi`、`crossex-form` 与 `web/browser/crossex.test.mjs` 全部补齐 |
| P2 | 常驻 WS 快速路径缺少动态 `maxMarket` 缩小触发的多片市价拆单（同帧 `usedDepth` 扣减 + `fast.waitAccount` 串联）端到端回归测试 | `a993e435` 在 `test/crossex-ws.test.ts` 补充 `depth=10`（同帧 6+4 两片 WS 市价完成，0 次 `POST` REST）与 `depth=8`（同帧余量耗尽零单拦截留 4 股待核）双对照用例并通过 |
| P3 | 进度条「滑点 X bp」易误解为 Binance 市价单带保护价；市场页 `Risk` 备注未注明市价腿估算价口径 | `97d99430` 在 `CrossExAccount.tsx` 改为「挂单前滑点 X bp」，在 `CrossExMarket.tsx` 明确按 `max(标记价, 买一价, 吃单末档)` 估算 `orderIM`，并补浏览器断言 |

## 验证

- Windows 原生通过 `pnpm check`、`pnpm lint:ts`（1208 生产 / 520 测试文件，0 违规）、`pnpm build:web` 与 `git diff --check`（未使用 WSL；`a993e435` 仅增测试，复跑 `pnpm check`、`pnpm lint:ts` 与整组 `test/crossex-ws.test.ts` 全部通过，其余复用 `97d99430` 已验证结果）。
- 定向单元与常驻 WS 集成测试全部通过：`node --test --test-reporter=dot test/crossex-ws.test.ts`、`test/crossex-rpi.test.ts`、`test/crossex-client.test.ts`、`test/crossex-pricing.test.ts`、`test/crossex-history.test.ts`、`test/crossex-execution.test.ts`、`test/crossex-setup.test.ts`、`test/crossex-books.test.ts`、`test/read-token.test.ts`、`web/test/crossex-form.test.mjs`。
- 浏览器验收通过：`node --test --test-reporter=dot web/browser/crossex.test.mjs` 11/11 全过（1280 与 390 双视口，覆盖 Binance↔OKX 切腿清预览、`slice > maxMarket` 拦截、「挂单前滑点 10 bp」、纯 FOK 补对冲与混合 `MARKET + FOK` 历史展示）。
- 未运行与待实测：未连接真实 Gate CrossEx 专户下单，未实盘核验 `BINANCE_FUTURE_KORU_USDT` 经 WS `place_order` 与 REST `POST /orders` 提交 `{ type: 'MARKET', time_in_force: 'IOC' }`（省略 `price`）的线上受理、回报字段（`price` / `attribute` / `time_in_force` 回显）、真实网络延迟与撮合滑点；全量 `pnpm test` 与 Linux 专项交由正式发布主线 CI 把关；未部署服务器。
