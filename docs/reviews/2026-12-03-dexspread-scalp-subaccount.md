# DEX 价差剥头皮账户支持 Hyperliquid 子账户 R3 审查记录

2026-12-03，R3（改动 Hyperliquid 下单请求与签名、API 钱包授权核对、实盘凭据文件格式）。基线 `5fbd19b`（`v0.164.0`），回滚版本 `v0.164.0`，目标版本 `v0.165.0`。设计、影响面与回滚见 [dexspread.md](../dexspread.md) 第 51 节。

- **服务**：`src/varlighter/hyperliquid.ts`、`src/varlighter/orders.ts`、`src/varlighter/livekeys.ts`、`src/varlighter/engine.ts`、`src/varlighter/scalp-live.ts`
- **页面**：`web/src/varlighter/VarLighterLive.tsx`、`VarLighterScalp.tsx`、`VarLighterAccounts.tsx`（后两者只改文案）
- **测试与文档**：`test/dex-hyperliquid.test.ts`、`test/dex-orders.test.ts`、`test/dex-livekeys.test.ts`、`docs/dexspread.md`、`docs/frontend.md`、`docs/live-results.md`、本记录

审查方式：一轮，新开只读子代理（`r3-reviewer`），只给固定的差异范围（`5fbd19b..329efbc`）、`docs/code-review.md` 与待核查重点，不给作者的结论。无 P0、P1。修复后的差异（nonce 计数器、补测试、文案）由分支 CI 验证，**未再做第二轮独立审查**。

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| 待核实 | 不带金库的对拍向量断言 `v === 27`，审查者记忆中 SDK 的值是 28 | 已核实：该值由本实现实际签名得出，分支 CI 运行 `47104518212` 里这条用例通过；带金库的主网与测试网两组向量与 SDK 一致 |
| P2 | 回滚到 `v0.164.0` 前须先移除带 `master` 的剥头皮凭据，否则旧版判整份 `live-keys.json` 无效，所有场所凭据不可用（fail-closed，不会错发单） | **登记**：写在 [dexspread.md](../dexspread.md) 第 51.3 节与提交信息的「待确认」；页面保存时的一次性提示不做 |
| P2 | 新增测试只覆盖连接器层的 HTTP 通道，引擎层新分支没有测试 | 已补：经正式录入入口核对子账户归属、只改所属主账户也重新核对（引擎级）；WS 帧带 `vaultAddress` 与对应签名；子账户归属查询失败时不发单。**登记**：发送前 `master` 变化拦下在途单（`scalp-live.ts` 的 `beforeSend`）与共用 API 钱包时共用 nonce 计数器没有单独的自动化测试，后者改为按签名者建计数器后不再有分支 |
| P2 | 提交信息缺少规定段落，没有审查记录 | 已修：分支压成一个符合格式的提交；本记录 |
| P3 | nonce 计数器按槽位建、共用私钥时动态选槽，换凭据的瞬间理论上可能重复 | 已修：计数器改为按 API 钱包私钥建 |
| P3 | 测试注释节号写错；两处文案与注释仍只写「独立主钱包」；不带 `master` 时授权查询的地址由原样改为小写 | 前两项已改；第三项不改：凭据经解析器已是小写，线上请求字节不变 |

审查中核实无问题的要点：金库标记与官方 `action_hash` 一致，不带金库时字节与改动前相同；授权核对有 `master` 时归属与有效期按主账户查并另查子账户归属，明确不符与读不懂都在签名前返回；`vaultAddress` 与签名取自同一变量，HTTP 与 WS 发同一份请求体；只改 `master` 时交易器缓存、授权核对缓存与换密钥绑定检查都正确失效；按地址使用的位置（订单查询、账户读数、成交与费用、账户指纹、同址护栏、资产账本去重）在地址是子账户时语义正确，`master` 等于主 Entropy 主账户不会被误拦；主 `entropy` 拒绝 `master`；`master` 不进入视图、日志或报错文本。

已运行：

- `pnpm check`（零错误，修复后重跑）；`pnpm build:web`（成功）。
- 浏览器：`node scripts/dev-varlighter.ts --port 4746` 替身，1280 与 390 宽度查看实盘准备页凭据表单；390 宽度下页面的横向溢出来自顶栏连接状态徽章（替身后端显示「读取失败 / 无法连接」时），与本次表单无关，未处理。
- GitHub Actions 分支 CI：首个提交 `329efbc` 全部通过（运行 `47104518212`）；修复后的分支头 `d534cb4` 全部通过（运行 `47105848862`）。合入前两个提交压成一个，并回填版本号（只改文档）。

未运行与限制：

- 本机是 Windows，不跑 `pnpm test`，测试只在 Linux CI 执行。
- 真实子账户未实测（创建子账户需主账户累计成交额 10 万美元）：`userRole` 对子账户的应答形状、带 `vaultAddress` 的 HTTP 与 WS 下单是否被受理、子账户的账户模式与读数、与主 Entropy 共用 API 钱包时的 nonce，登记在 [live-results.md](../live-results.md)。
