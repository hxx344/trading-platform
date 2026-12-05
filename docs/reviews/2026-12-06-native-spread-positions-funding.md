# 原生跨所套利：配对持仓资金费差与合约候选下拉（v0.184.0）审查记录

- **日期**：2026-12-06
- **范围**：工作树分支 `droid/optimize-native-cross` 相对 `origin/main`（变基后为 `9398571c`，`v0.183.1`）的改动：`src/native-spread/funding.ts`（新增）、`src/native-spread/{details,module,module-http}.ts`、`src/native-contracts.ts`、`src/service/main.ts`、`scripts/dev-monitor.ts`、`web/src/NativeSymbolInput.tsx`（新增）、`web/src/{NativeSpreadPage.tsx,native-spread-form.ts,styles.css}`、`test/native-spread-funding.test.ts`（新增）、`test/trading-module-http.test.ts`、`web/test/native-spread-form.test.mjs`、`docs/{frontend,native-spread,mcp}.md`。
- **等级与审查方式**：**R2**。新增一个需登录的只读接口 `GET /api/native-spread/funding`（只读公开资金费，不读账户、不下单、不写库），并改 `#/native-spread` 的持仓表与合约输入；不改下单、预览、确认与请求编号逻辑。作者自审加一路独立只读子代理审查，修复后由作者复跑检查并在浏览器复验。
- **回滚版本**：`v0.183.1`（`sudo bash install.sh --version v0.183.1`，不涉及配置与数据）。

## 审查结论

最终状态：**P0 = 0，P1 = 0，P2 = 0（1 条已修复）**，满足 R2 合并门槛。

### 已核实

- 净值口径为空腿减多腿，`direction` 阈值与 `details.ts` 的 `pair.funding` 一致；Binance、Bybit、OKX、Variational 的解析、周期推断与行情监控优先的条件同 `details.ts` 等价。
- 参数校验覆盖长度、40 组上限、三段格式、合约代码、交易所、两腿相同与重复项，校验失败时没有对外请求；未启用返回 404，未接线 503，重复参数 400，未登录 401，只读令牌 403（`read-token.ts` 为白名单）。
- Variational 公开资金费读取不带会话凭据（L207），测试断言请求头没有 `cookie`；`anySignal([signal], timeoutMs)` 的用法与 `details.ts` 一致（L206）。
- `web/src` 对 `funding.ts` 只有 `import type`，常量取自 `native-contracts.ts`，服务端代码不进网页包。
- 跨币结算配对的浮盈亏与名义仍按两腿结算币种分列；「带入平仓」的禁用条件、提示与各标签没有变化；窄屏卡片布局的列数与 `data-label` 对得上。
- 合约输入：选项与箭头按钮的 `mousedown` 阻止失焦，失焦时的规范化读到的是最新值，输入框与按钮受 `fieldset disabled` 控制，`Esc` 只在列表展开时处理；没有内联 `style=`，样式用设计令牌。

### 问题与处理

| 级别 | 位置 | 问题摘要 | 处理 |
| --- | --- | --- | --- |
| P2 | `src/native-spread/funding.ts`（Variational 回退） | `/funding/v2` 失败时回退的统计快照不检查时间，也不核对永续与 1:1 股票/ETF，旧费率会被当作当前值显示 | 已修复：快照超过 10 分钟不采用；非永续、非加密且未通过 1:1 核对的不读；统计回退的结果不进缓存；补了过期快照的测试 |
| P3 | `funding.ts`（Binance） | 冷启动时每条 Binance 腿各自下载 `fundingInfo`，失败后每腿重试 | 已修复：同一时刻共用一次下载，失败后 30 秒内不重试并沿用旧表；测试断言 12 条 Binance 腿只下载 1 次；文档改为「同时读取的腿不超过 6 条」 |
| P3 | `funding.ts`、`module-http.ts` | 一家交易所不应答时整次查询触及 20 秒路由时限，全部结果作废；缓存 20 秒短于页面 30 秒轮询 | 已修复：整次查询 15 秒到点后未读完的腿留空返回；成功结果缓存 45 秒 |
| P3 | `web/src/native-spread-form.ts` | 页面只按代码格式决定是否查询，没有用 `tradableNative`，与文档不符 | 已修复：`nativeFundingKey` 对 `tradableNative` 为否的配对返回空，文档同步 |
| P3 | `web/src/NativeSpreadPage.tsx` | 读取失败时仍显示上次数值且没有提示 | 已修复：有上次结果且本次失败时在小节标题旁注明 |
| P3 | `web/src/NativeSymbolInput.tsx` | 列表展开且没有高亮时回车提交表单，列表不收起；输入框被禁用后选项仍可点 | 已修复：回车时收起列表；输入框禁用时点选项不改表单。浏览器复验回车后列表收起 |
| P3 | `NativeSpreadPage.tsx`、`NativeSymbolInput.tsx` | 「未配平单腿敞口」片段前多出空白文本；列表收起时 `aria-controls` 指向不存在的元素 | 已修复 |
| P3 | `funding.ts`（继承自 `details.ts`） | 股票配对在 Bybit 上按 `<代码>USDT` 查询，真实合约名可能不同，读不到时该腿留空 | 不改：与「双边标的详情」现有行为一致，读不到显示「—」，不会显示错误合约以外的数值来源；登记为后续事项 |

## 已运行

- `pnpm check`、`pnpm build:web`（修复后重跑，通过）。
- 定向测试 `web/test/native-spread-form.test.mjs`、`test/native-spread-funding.test.ts`、`test/native-spread.test.ts`、`test/native-spread-details.test.ts`、`test/trading-module-http.test.ts`、`test/architecture.test.ts`、`test/workspace-nav.test.ts`、`test/http.test.ts`：142 项，140 通过，2 跳过，0 失败（修复后重跑）。
- 浏览器（无头 Chrome，`scripts/dev-monitor.ts --seed-native --port 4749`，`1280×900` 与 `390×844`）：结果见 [frontend.md](../frontend.md)《原生跨所套利：配对持仓显示资金费差、合约候选下拉》；修复后在 1280 下复验资金费差两行数值不变、回车后列表收起、没有控制台报错。

## 未运行

- 完整 `pnpm test`、安装测试与 systemd 验收（由 CI 运行）。本机 `test/read-token.test.ts` 有一项文件权限断言在 Windows 上失败（`438 !== 384`），与本次改动无关。
- 真实交易所的资金费读取：本机只用替身响应验证解析与口径，真实服务上的数值需发布后在页面上与「双边标的详情」对照。
- 修复后的 390 宽度截图（修复只涉及回车收起、提示文字与无障碍属性，没有改布局）。
