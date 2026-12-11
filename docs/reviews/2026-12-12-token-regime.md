# 审查记录：币种阶段与见顶见底研判模块（R2）

- **日期**：2026-12-12
- **风险等级**：R2（新增只读研判模块、独立 `token-regime.sqlite`、页面 `#/token-regime`、飞书 `monitorRobot` Card 2.0 告警；无实盘下单、无私钥、`config.json`/`secrets.json` 零必填新增、全接口会话鉴权）
- **回滚版本**：`v0.266.0`（`c3951a07`）
- **目标发布版本**：`v0.267.0`
- **审查提交区间**：
  - 设计方案：`8ef7b5d7`
  - 首轮功能基线：`8ef7b5d7..6e8f06c7`
  - 修复收敛提交：`6e8f06c7..2b9ccd02`（以及本提交补齐的删币竞态回归断言）

## 审查轮次与结论

### 编码验收自审（`6e8f06c7` 基线合入前）

在合入功能基线前，按 `docs/token-regime.md` 逐项核对实现并关闭 5 个验收缺陷：
1. `GET /state` 与 `GET /detail` 曾以 `emitAlerts=false` 推进防抖并写 `regime_history`，会吞掉飞书告警并破坏 2 轮防抖 → 仅 `runPoll()`（`emitAlerts=true`）推进防抖、落库历史与告警。
2. `detailView` 中 `oiCoinSameSet` 三元判断在缺所时仍返回部分加总 → 改为缺任意 `targetVenues` 即返回 `null`。
3. `buildRadarRows` 公开回退分支以 `agg.fundingRates8h.length === 0` 限制单所写入，导致 `funding_spread` 恒为空 → 改为 `agg.fundingVenues` 集合按所去重。
4. `validBlockscoutUrl` 未拦截环回与私网地址 → 补齐 `isPrivateOrLoopbackHost` SSRF 校验。
5. `scan.reorgDetected` 仅重置区块游标未清理孤立流水 → 补齐 `store.deleteOnchainTransfersFromBlock`。

### 第 1 轮：独立 R2 只读审查（`8ef7b5d7..6e8f06c7`）

- **核心安全与边界红线（全部通过，0 P0）**：
  - 鉴权边界：`/api/token-regime*` 未加入 `src/read-token.ts` `READ_TOKEN_ROUTES`，且全部路由均显式校验 `request.access === 'session'`，只读令牌一律 `403 read_only`；所有写路由校验 CSRF 与严格输入契约。
  - 零实盘与零配置侵入：不触碰交易执行器、私钥、`secrets.json` 与现有模块 SQLite；独立 `token-regime.sqlite` 落盘，模块开关与服务停机回收顺序正确。
  - 前端 CSP 与资源边界：零内联 `style=`、零 `<script>`、零外链图片，不把未落盘外部原始 JSON 直接透传到页面。
- **发现与关闭项（2 P1 + 3 P2 + 4 P3）**：
  1. **[P1 · 已闭环]** `src/token-regime/clients.ts` 中 `parseRawBigInt(log.data)` 仅接受十进制数字字符串，导致真实 EVM JSON-RPC `eth_getLogs` 返回的 `0x` 十六进制 `Transfer` 金额全部被静默丢弃 → 改为 `decodeUint256` 正确解析 `0x` 十六进制金额，并跳过 `log.removed === true` 日志。
  2. **[P1 · 已闭环]** `src/token-regime/feed.ts` 构建多所 `venueFunding` 时，对没有自身 4h 历史的交易所（如 Gate/Hyperliquid）借用了全局 `fundingPrev4hAvg8h`，可能引发跨所 `funding_collapse` 误告警 → 改为无本所历史时 `prev4hAvg8h = null`。
  3. **[P2 · 已闭环]** `runPoll` 跨异步轮询未检查 `writeEpoch !== startEpoch`，删币/改配置竞态下可能写回脏内存态或孤立告警 → 在轮询循环与写入前增加 `writeEpoch` 拦截并补齐回归单测。
  4. **[P2 · 已闭环]** 100 根历史回填改为逐交易所独立判缺，且 `detailView` 暴露 `effectiveInterval`，页面在 K 线周期降级时显式展示说明。
  5. **[P2 · 已闭环]** `store.ts` `pruneAndCheckpoint` 增加 `onchain_holder_snapshots` 30 天滚动清理；`isPrivateOrLoopbackHost` 剥离尾随点号（拦住 `https://localhost.`）。
  6. **[P3 · 已闭环]** 复用 `coins.llama.fi` 现价作为 FDV 回退价；外源 JSON 根对象空安全访问；修复 `latestOiCoin === null` 时丢弃 Binance 费率；DexScreener 搜索接入 429 冷却；前端新增 `searchSeqRef` 竞态保护、`c.name` 截断及分所 OI Tooltip；浏览器测试显式等待详情标题渲染。

### 第 2 轮：二轮增量复审（`6e8f06c7..2b9ccd02`）

- **结论**：**通过**（0 P0 / 0 P1）。
- **唯一补充项（已闭环）**：指出 `test/token-regime.test.ts` 中“删币竞态中止”仅在标题提及、尚未在用例体内断言 → 已在 `test/token-regime.test.ts` 补齐 `deleteWatchedToken` 轮询中删币竞态用例（断言列表为空、无脏 K 线/历史落库、零告警），并重新通过验证。

## 验证记录

- `pnpm check`：通过。
- `pnpm build:web`：通过。
- 定向单测：`node --test test/token-regime.test.ts test/token-regime-alerts.test.ts web/test/token-regime-form.test.mjs test/workspace-nav.test.ts test/read-view.test.ts test/read-token.test.ts test/executor-modules.test.ts`：全部通过（补齐删币竞态断言后已复跑 `pnpm check` 与 `node --test test/token-regime.test.ts` 9/9 通过）。
- 无头浏览器验收：`node --test web/browser/token-regime.test.mjs web/browser/loading.test.mjs`（`1280×800` 与 `390×844`，生产严格 CSP）：5/5 通过。
- 平台与外部数据源限制说明：本机 Windows 普通用户环境不覆盖 Linux 安装与 `platform-systemd` 验收，由主线 GitHub Actions CI 完整验证；真实外部公开接口（Binance/OKX/Bybit/Blockscout/DexScreener/DefiLlama）限流与实网表现留待线上运行核实。

## 线上实盘补丁审查（`v0.267.1`）

- **触发问题**：实盘观察池中 BTW（24h `+81.8%`、OI `+4.4%`、CEX 净流出）与 CAP（24h `+29.9%`、OI `+5.8%`、单维度充所 `+$127.4k`）均因状态机死区落入无条件兜底 `downtrend_bottoming`，且首轮仅拉 100 根 `1h` K 线（4.1 天）导致 `14d` 分位与 `7d` 涨跌失真。
- **独立复审与闭环（`15082572..b667fcf5` -> 补丁提交，4 P1 + 3 P2 全部闭环）**：
  1. **[P1 · 已闭环]** `web/src/styles.css` 总览冲突警示色从不存在的 `--amber` 修正为 `--warning`。
  2. **[P1 · 已闭环]** `high_washout` 排除 1h 急拉与 `oiContracting`/`oiSharpDrop`，避免截胡 `dead_cat_bounce` 或输出“OI 未见坍塌”的矛盾文案。
  3. **[P1 · 已闭环]** 补齐 `-5%..0%` OI 微降拉升与 `pct < 45%` 急拉死区，确保任何高位区间（`>= 65%`）或短时急拉均不再落入 `downtrend_bottoming`。
  4. **[P1 & P2 · 已闭环]** `feed.ts` 按交易所记录已确认无合约的回补尝试，修复部分交易所未上线时绕过 4h 节流每轮重复拉 100 根历史的问题；全所临时失败时不推进 `lastPerp4hSyncAt`，并为 `4h` 末桶合入实时资金费率。
  5. **[P2 · 已闭环]** 收紧 `highZoneStrongHold` 口径（排除 `heavyCexInflow` 与弱阴跌）并补齐 BTW/CAP、高位不变量与 4h 节流单测（17/17 通过，浏览器 2/2 通过）。
