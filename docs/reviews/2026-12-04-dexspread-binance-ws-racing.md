# 剥头皮 Binance WS 3 路竞速、无压缩与延时拆分审查记录

- 日期：2026-12-04
- 分级：R2
- 基线提交：`a83bebc`（`v0.170.0`）
- 回滚版本：`v0.170.0`
- 目标版本：`v0.171.0`
- 设计参考：[dexspread.md](../dexspread.md)（第 56 节）

## 变更范围

- 服务端：`src/varlighter/low-latency-ws.ts`（新增）、`src/varlighter/binance-scalp-feed.ts`、`src/varlighter/engine.ts`、`src/varlighter/views.ts`
- 前端与本地预览：`web/src/varlighter/varlighter-scalp-form.ts`、`web/src/varlighter/VarLighterScalp.tsx`、`scripts/dev-varlighter.ts`
- 只读 MCP：`tools/mcp/readonly.ts`（工具描述更新）
- 测试与文档：`test/dex-low-latency-ws.test.ts`（新增）、`test/dex-binance-scalp-feed.test.ts`、`test/dex-feed-latency.test.ts`、`test/dex-scalp-live.test.ts`、`web/test/varlighter-scalp-form.test.mjs`、`docs/dexspread.md`、`docs/frontend.md`、`docs/mcp.md`、`docs/live-results.md`、本文件

## 独立审查轮次

### 第 1 轮（只读子代理，基线 `a83bebc` + 工作区差异）

- 结果：P0 `0` / P1 `0` / P2 `2` / P3 `3`，需修复 P2 后复审。
- **P2-1**：`src/varlighter/low-latency-ws.ts` 对 IP 字面量直连 TLS 时未显式传 `host: cleanHostname`，且 `test/dex-low-latency-ws.test.ts` 缺少真实 X.509 证书 `checkServerIdentity` 校验用例。
  - 状态：**已修**。补充 `host: cleanHostname` 与 `tlsSocket.authorized` 检查，并增加仅测试用可选 `ca` 选项及自签 EC P-256 X.509 IP SAN / DNS SAN 验证用例。
- **P2-2**：`test/dex-scalp-live.test.ts` 缺少“关闭总开关 `on: false` 后，只要仍有实盘持仓就继续保持 3 路 Binance WS 订阅，平仓后才降回 0 连接”的引擎集成测试。
  - 状态：**已修**。在 `test/dex-scalp-live.test.ts` 补充对应引擎集成测试。
- **P3-1**：`docs/dexspread.md` 已引用本审查记录文件，但文件尚未写入。
  - 状态：**已修**（本文件）。
- **P3-2**：`src/varlighter/low-latency-ws.ts` 的 `matchesNoProxy` 未兼容 `*.domain` 写法，且 `emitCloseOnce` 保留缓冲区引用。
  - 状态：**已修**。兼容 `*.` 前缀并在 `emitCloseOnce` 清理缓冲区引用，同时补充 `*.binance.com` 单测。
- **P3-3**：`src/varlighter/binance-scalp-feed.ts` 冷启动首连时异步 `resolveIps` 可能仍在执行，首轮建连会先以 `ip: undefined` 发起。
  - 状态：**知悉，不改**。保持启动非阻塞，解析结果缓存 5 分钟并在后续重连时生效。

### 第 2 轮（只读子代理，复核修复差异）

- 结果：**PASS**（P0 `0` / P1 `0` / P2 `0` / P3 `0`）。
- 第 1 轮全部已关闭代码问题核实通过，且复核期间 `pnpm check` 与 `test/dex-low-latency-ws.test.ts`、`test/dex-scalp-live.test.ts` 共 14 项测试全部通过；当时唯一余项为补写本审查记录文档。

## 验证记录

- 类型检查：`pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`）通过。
- 前端构建：`pnpm build:web` 通过（2184 modules，369ms）。
- 定向单测：`node --test --test-reporter=dot test/dex-low-latency-ws.test.ts test/dex-binance-scalp-feed.test.ts test/dex-feed-latency.test.ts test/dex-scalp-live.test.ts test/mcp-readonly.test.ts web/test/varlighter-scalp-form.test.mjs` 通过（47 项）。
- 浏览器双视口验证（`node scripts/dev-varlighter.ts --port 4749` + `playwright-cli`，`1280×900` 与 `390×844`）：待机态显示 `Binance WS 待机（0/5）` 与 ` · 未订阅`，启用保存后显示 `Binance WS 已连（1/5 · 3/3 路）` 与内部/网络延时拆分文案，双视口无横向溢出或 JS/CSP 异常。
- 未在 Windows 本地执行：全套 `pnpm test`（依赖 Linux CI 跑完）与生产服务器实盘对比观察（已列入 [live-results.md](../live-results.md)）。
