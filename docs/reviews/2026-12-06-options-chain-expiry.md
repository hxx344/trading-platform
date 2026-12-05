# 期权执行台期权链多到期日切换查看（v0.193.0）审查记录

- **日期**：2026-12-06
- **范围**：工作区相对 `origin/main`（`7d5a7c8c`，`v0.192.1`）的改动，涉及 `src/options/engine.ts`、`web/src/options-types.ts`、`web/src/options-form.ts`、`web/src/OptionsPage.tsx`、`web/src/styles.css`、`test/options-fake.ts`、`test/options-form.test.ts`、`test/options.test.ts`、`docs/options.md`、`docs/frontend.md`。
- **等级与审查方式**：**R2（中风险）** — 涉及 Bybit 期权链订阅切换（`useLiveResource` 动态 `?expiry=`）、非策略到期日下腿标记与参考行权价展示语义隔离、以及后端 `marketView` 缺失 ticker 时 `greeks` 统一补 `null` 契约对齐；不触及实盘下单、保证金计算、凭据鉴权、数据库结构、配置文件或写者边界。执行了三轮独立只读子代理审查（第一轮全量 R2 审查 + 第二轮修复增量复核 + 第三轮遗留 P2 最终增量复核）。
- **回滚版本**：`v0.192.1`（`sudo bash install.sh --version v0.192.1`，不改动配置或数据库）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（全部已修复并复核）**，满足 R2 合并门槛（三轮独立审查最终结论均为 **APPROVE**）。

### 已核实维度（D1–D7）

- **D1 交易语义与数据口径**：`marketView` 仅在输出视图层按 `expiry` 过滤并将缺失 ticker 的 `greeks` 统一补全为 `{ delta: null, gamma: null, vega: null, theta: null }`，不改变 `market.snapshot().rows` 与 `snapshot.greeks` 原对象；前端 `deltaCell` 拦截 `null`、`NaN`、`±Infinity` 显示 `--`。查看非策略到期日时，`otherExpiry` 通过独立 `activeLegs = new Map()` 结构化隔离，不在 `LEG` 列显示 `B`/`S` 也不高亮 `.selected` 行，仅在匹配同位行权价 `STRIKE` 列标注 `策略 买/卖C/P`（当前链不存在的行权价不凭空补行，在页脚列出完整策略腿参照），`StrategyPanel` 标题同步标出策略实际到期日。DTE 与后备策略到期日统一基于服务端快照时间与 UTC 日历，避免客户端时钟偏差及跨年混淆。
- **D2 状态同步与防闪烁（L089）**：`useLiveResource` 在切换 `?expiry=` 时递增代次并中止旧请求；新增 `resolveViewingExpiry` 避免非周日列首情况下切回执行台首帧闪回 `expiries[0]` 或 `--`；新增 `stickyStrategyExpiry` 在 `loading`/`paused`/`offline` 且无错时保持同 `(strategy, m50Key)` 下已确认推荐到期日，切回页签或更改数量不再引发瞬态回退与冗余请求，并在 409 / 读取报错 / 换策略 / 换信号日时立即失效；所选到期日下线时自动重置为默认跟随。
- **D3–D4 安全与下单边界**：`POST /api/options/plans`、`PlanDialog`、`createPlan`、`RfqPane`、`AiPane` 与 M50 永续对冲（`hedgeRatioPct`）均完全隔离 `selectedChainExpiry` 与 `viewingExpiry`；`marketPath` 仅发送 13 位毫秒时间戳，与 `src/service/options.ts`、`src/read-token.ts`、`tools/mcp/readonly.ts` 保持一致。
- **D5–D7 前端样式、测试与文档**：零内联 `style=` 与脚本，新增 `.options-desk .chain-panel` 样式全部使用设计令牌并放在 `web/src/styles.css` 末尾（权重高于懒加载 `web/src/options.css`，含窄屏 `empty-cell` 换行与 `.sep` 隐藏）；`docs/options.md` 与 `docs/frontend.md` 已同步回填。

### 各轮问题与处理

| 轮次 | 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- | --- |
| R1 | P2 | `web/src/OptionsPage.tsx` | 跟随模式下从子页签返回或切回铁鹰、`expiries[0]` 非周日且 `requestExpiry === null` 时加载期闪向 `expiries[0]` / `--` | 已修复并复核：抽出 `resolveViewingExpiry` 回落 `recommendedExpiry ?? defaultMarketExpiry(knownExpiries)`，补充单测 |
| R1 | P2 | `web/src/OptionsPage.tsx` | 切换有效数量或切回页签期间 `stickyRecommended` 未覆盖全部无错挂起态，引发瞬态回退与多余请求 | 经 R2 指出切回页签/重输 `'1'` 首帧 `status === 'paused'` 仍漏判；R3 已改为 `stickyStrategyExpiry` 覆盖 `loading`/`paused`/`offline` 并补充单测与复核通过 |
| R1 | P3 | `web/src/OptionsPage.tsx` | 非策略到期日仍向 `chainLines`/`legCell` 传递 `preview.legs` 符号集合 | 已修复并复核：`otherExpiry` 时显式传入空 `activeLegs` |
| R1 | P3 | `web/src/styles.css` | 窄屏 `.empty-cell` 继承 `white-space: nowrap`、折行后工具栏首位留孤立 `.sep` 竖线 | 已修复并复核：增加 `white-space:normal;overflow-wrap:anywhere` 并在 `<=580px` 隐藏 `.chain-toolbar .sep` |

## 已运行与未运行

- **已运行（本机 Windows）**：
  - `pnpm check`（通过）
  - `pnpm build:web`（通过）
  - 单元测试与集成测试：`test/options-form.test.ts`、`test/options.test.ts`、`test/options-m50.test.ts`、`test/options-hedge.test.ts`、`test/options-custom.test.ts`、`test/options-rfq.test.ts`、`test/options-performance.test.ts`、`test/options-ai-form.test.ts`、`test/options-ai-http.test.ts`、`test/options-isolation.test.ts`、`test/mcp-readonly.test.ts`、`test/read-view.test.ts`、`web/test/live-resource.test.mjs`（全部通过）
  - 替身后端浏览器验收（Playwright，1280×860 与 390×844，仅监听 `127.0.0.1:4748`，含 6 个到期日、`25DEC26` 空/缺失 `delta` 与部分行权价匹配、`26MAR27` 跨年、切页保留、`PlanDialog` 仍锁定 `15NOV26` 四腿、切回策略推荐、M50 自动跟随 `27NOV26`、改数量不跳链）：零横向溢出、`.chain-wrap` 容器内正常横向滚动、零 JS 报错、零 CSP 违例、业务接口零非预期 4xx/5xx（仅未挂载宿主路由 `/api/host`/`/api/update`/`/api/read-token`/`/favicon.ico` 404）。
- **未运行（交由 Linux CI 验证）**：
  - Windows 跳过的 Linux-only 用例（`test/options-isolation.test.ts` 服务进程用例、`test/web.test.ts` 符号链接断言、`test/read-token.test.ts` `0o600` 文件权限）与 `deploy/test-install.sh` 全套安装测试（交由主线 GitHub Actions Linux CI 覆盖）；真实 Bybit 账户线上远月合约表现以实盘行情为准。
