# 原生跨所新增 Aster / Bitget 与 Bitget 资金费修复审查

2026-12-08，R3（新增可下真实订单的 Aster、Bitget 连接器与账户凭据文件，涉及下单、查撤单、账户隔离、回退预览与页面；Bitget 资金费下次结算时间修复为同批 R2 只读行情改动）。同步后的基线为 `80d7ba19`（`v0.206.1`），目标发布 `v0.207.0`，回滚版本 **`v0.206.1`**。回退前停止含新场所的自动规则，核清在途单与两腿持仓并移除对应账户；无 SQLite 表结构变更。

范围（当前工作区相对 `80d7ba19` 的全部差异）：

- 新连接器与账户：`src/live/{aster-signing,aster-client,aster-market,aster-account,aster}.ts`、`src/live/{bitget-signing,bitget-market,bitget-account,bitget}.ts`；`src/aster/{client,eip712}.ts` 仅改为转出。
- 共享接线：`src/contracts.ts`、`src/live/native-symbols.ts`、`src/sim-venue.ts`、`src/dual-leg/pushed-books.ts`、`src/native-spread/{rules,details,funding,module,module-http}.ts`、`src/service/main.ts`。
- 回退与行情：`src/service/{rollback-rules,rollback-preview}.ts`、`src/vendor/perpetual-exchanges.mjs`。
- 页面与替身：`web/src/{NativeSpreadPage.tsx,NativeVenueAccount.tsx,native-spread-form.ts,native-venue-account.ts}`、`scripts/dev-var-screener.ts`。
- 测试与文档：`test/live-{aster,bitget}.test.ts`、`test/native-spread-venues.test.ts`、`test/aster-wick-setup.test.ts`、`test/rollback-preview.test.ts`、账户接口与只读令牌测试、`test/perpetual/*`、`web/test/native-venue-account.test.mjs`；README、`docs/{native-spread,aster-wick,monitor,update,live-results}.md` 与本记录。

## 审查方式与结论

两路独立只读高复杂度审查分别覆盖连接器、接线/回退/页面。初审合计 **0 P0 / 4 P1 / 2 P2 / 0 P3**，全部 P1、P2 已修复；另将两个待核实的接口假设改为保守实现。随后另开独立审查者只做修复复核：**0 P0 / 0 P1 / 0 P2，没有阻断合入问题**。复核逐项确认双向地址预占、异常类型保留、股票身份、成交分页、429/状态字段与回退步骤；未重复运行作者已执行的测试。

| 级别 | 问题与触发后果 | 处理 |
| --- | --- | --- |
| P1 | Bitget 股票合约只核对静态合约名与 RWA 标记，目录 `baseCoin` 被换掉时仍可能把别的标的当作原股票下单 | **已修**：`bitgetSpecOf` 同时核对 `verifiedEquityUnderlyingOf` 与目录 `baseCoin`；持仓只在两者一致时采用静态归类，否则按实际标的展示且不可执行。补目录错配与持仓降级用例 |
| P1 | 原生 Aster 保存与接针配置在异步核验、取锁和写盘间可交错，`credentials()` 又会把冲突账户过滤成 `null`，导致双方都可能保存成功 | **已修**：原生账户从首次检查前到执行器登记结束公开活动与预占地址；接针读取未经冲突过滤的 `walletAddresses()`，并沿用自身 `pendingAddresses`。真实管理器双向交错测试证明一方以 `shared_signer` 或 `aster_account_reserved` 拒绝，且不留下两份凭据 |
| P1 | 已发布的 `v0.206.1` 不在正式回退目标表，合法回退被误判不支持 | **已修**：同步 `origin/main` 后补入版本表，新增 `v0.207.0 → v0.206.1` 预览测试 |
| P1 | 补登的 Apyx 回退规则引用 `v0.206.1` 已删除的手工改配置依据与旧步骤 | **已修**：依据改为现行 `docs/apyx.md` 的离线幂等工具；步骤改为核清在途单、停服 dry-run、正式清理和按需归档 v2 钱包；补判定与步骤测试 |
| P2 | Aster 撤单后查单把 `OrderOwnerConflict` 包成普通 `uncertain`，执行器不能立即冻结有争议编号的自动查撤 | **已修**：保留原异常类型与 `kind`，新增原交易所编号返回另一客户订单号的用例 |
| P2 | Bitget 成交明细只读一页，恰好 100 笔或更多成交永远无法自动核对 | **已修**：按 `endId` / `idLessThan` 最多读 20 页，逐页核对身份并去重；短页结束，游标不前进、后续失败或超限均读取失败。覆盖 100、101、2001 笔与第二页游标 |
| 待核实项的保守处理 | Bitget 429 不能证明写请求未执行；活动委托状态字段可能是 `state` 或 `status` | **已处理**：写请求 429 改为 `uncertain`；活动委托兼容两个字段，同时存在但不一致则拒绝，并保留失败关闭测试 |

## 已运行

终版源码与文档修改前后的实际检查如下；最后一次功能源码修改后运行了定向测试与 `pnpm check`，随后终版相关回归与页面构建也全部通过。

- `pnpm check`：通过，TypeScript 与 Web 类型检查均 0 错误。
- `pnpm build:web`：通过，Vite `built in 3.51s`。
- 终版后端相关回归（原生跨所全部相关测试、既有 Aster 模块、两个新连接器、接针、架构、回退、HTTP 与只读视图/令牌）：**481 项，472 通过、9 跳过、0 失败**。跳过为 5 项 Windows 无法验证的 POSIX 权限用例，以及 4 项未提供历史正式源码的同库接管用例。
- `node --test web/test/*.test.mjs test/perpetual/*.test.mjs`：**590/590 通过**。
- 审查修复定向集 `node --test test/live-aster.test.ts test/live-bitget.test.ts test/aster-wick-setup.test.ts test/rollback-preview.test.ts test/native-spread-venues.test.ts`：**79 项，74 通过、5 跳过、0 失败**。
- `git diff --check`：通过。
- 内嵌浏览器接替身后端 `#/native-spread/BTCUSDT/aster/bitget`：两张账户卡、未绑定提示、双腿详情与深度正常；Aster 拒绝保存与成功保存、Bitget 成功保存均只回显掩码并清空密钥输入；预览、二次确认和模拟 Aster 多 / Bitget 空开仓到 `completed`，两腿各成交 0.01，持仓与资产卡片出现；账户移除流程可用。由于桌面内嵌标签页未显示，真实鼠标点击未送达，以上通过页面内脚本触发相同控件事件完成。

## 未运行与待实测

- 未在本机运行全仓 `pnpm test`、安装测试与真实 systemd 验收；本次未改安装器。`main.ts` 真实服务启动及依赖目录 fsync 的 service/canary 用例受 Windows EPERM 限制，交由 Linux CI。推送后的 main CI 与发布门禁结果另记，不在本记录提前声称通过。
- 内嵌浏览器由桌面控制视口，CDP 不支持调整，当前报告宽度为 0；因此 **1280 与 390 宽度布局、横向溢出和真实鼠标交互未验收**。替身未挂载资金费视图导致该列显示读取失败，资金费逻辑由集成测试覆盖。
- 未访问真实 Aster、Bitget 账户，未下真实订单。签名形态、账户权限与模式、IOC/reduce-only、查无与重复码、股票合约、百笔以上分页、跨所组合及真实资金费倒计时均列入 `docs/live-results.md` 的 `v0.207.0` 待实测。
