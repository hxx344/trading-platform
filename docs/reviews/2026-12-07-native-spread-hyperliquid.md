# R3 审查记录 · 原生跨所套利接入 Hyperliquid 场所

2026-12-07，开发与前四轮审查的基线 `8089cbc5`（`v0.203.0`）；发布前变基到 `8d2231df`（`v0.203.1`，只含 Apyx 实时理论 CR 的改动，与本批文件无交集）；因 `v0.204.0` 被同日的 Apyx 页面精简占用，再变基到 `02a28d20`（`v0.204.0`，同样只动 Apyx 文件，无冲突），发布版本 `v0.205.0`。

## R3 变更前四项说明

1. **用户可见行为**：原生跨所套利页新增「Hyperliquid 下单账户」卡片，录入交易账户地址（主账户或子账户）与专用 API 钱包私钥；保存后 Hyperliquid 成为第五个可下单场所，可与 Binance、Bybit、OKX、Variational 任意一腿配对，支持主盘 USDC 加密永续与已核对 1:1 的 HIP-3（Entropy `io:` 盘）股票 / ETF 永续。Var 标的筛选的「跨所」与「去原生跨所」跳转认 Hyperliquid 腿并按资金费有利方向预填。
2. **影响面**：
   - 资金：新增一个可下真实订单的场所；只发 IOC 限价单，不划转、不改杠杆与保证金模式。
   - 凭据：新增服务端私有文件 `hyperliquid-account.json`（600 权限，仅执行进程读写）。
   - 唯一写者：账户登记在执行器 `accounts` 表（`venue = 'hyperliquid'`），不新增表、不改库结构。
   - 共享代码：`Venue` 联合类型加一项；Hyperliquid 签名从 `src/varlighter/hyperliquid.ts` 挪到 `src/live/hyperliquid-signing.ts`，keccak256 与 secp256k1 原语从 `src/aster/eip712.ts` 挪到 `src/core/secp256k1.ts`，原文件转出，既有调用方与对拍向量不变。原有四所的下单、查单、撤单路径不改。
3. **失败路径与回滚**：
   - 发送前失败一律 `not-sent`；交易所明确拒绝记 `rejected`；超时、断线、5xx、读不懂的应答记 `uncertain`，不重发，按原 `cloid` 查单；查单只有 `unknownOid` 算查无，成交量与逐笔成交合计不一致、成交页满额或状态认不出按读取失败处理。
   - 账户有未结束任务时拒绝更换或移除；账户文件不在、无效、被换过或授权过期时停用并清空内存里的私钥。
   - **回滚版本**：`v0.204.0`（提交 `02a28d20`；更早版本同理）。旧版不认 `hyperliquid` 账户行与任务，回退前须停止含 Hyperliquid 的自动规则、结清在途单与两腿持仓、在页面移除 Hyperliquid 账户，保留数据目录。回退预览登记规则 `native-hyperliquid`。
4. **本次不做**：其他 HIP-3 盘（如 `xyz:`）、自动划转与杠杆设置、挂单与本地追价、WebSocket 下单与盘口推送、测试网、行情监控「合约价差机会」带入 Hyperliquid、真实账户实测（登记在 [live-results.md](../live-results.md)）。

## 范围与审查方式

- **文件范围**：`src/live/hyperliquid.ts`、`src/live/hyperliquid-account.ts`、`src/live/hyperliquid-market.ts`、`src/live/hyperliquid-signing.ts`、`src/core/secp256k1.ts`、`src/aster/eip712.ts`、`src/varlighter/hyperliquid.ts`、`src/contracts.ts`、`src/live/http.ts`、`src/live/native-symbols.ts`、`src/legs/executor.ts`、`src/dual-leg/pushed-books.ts`、`src/sim-venue.ts`、`src/native-spread/{details,funding,module,module-http,rules}.ts`、`src/service/{main,rollback-rules}.ts`、`web/src/{NativeHyperliquidAccount.tsx,native-hyperliquid.ts,NativeSpreadPage.tsx,native-spread-form.ts,styles.css}`、`scripts/dev-var-screener.ts`、`.claude/launch.json`、相关测试与文档。
- **等级与方式**：R3。由独立只读 `r3-reviewer` 子代理按 `docs/code-review.md` 审查，只给差异范围与待核查重点，不给作者结论；第一轮看全部差异，第二轮复核第一轮之后的修改。审查者已读 L039、L049、L054、L063、L084、L089、L091–L093、L095、L100、L110、L201–L213。

## 第一轮结论与处置

- **结论**：P0 = 0，P1 = 0，P2 = 4，P3 = 3。
- **已核实内容**（审查者对照源码）：下单与状态分类、`cloid` 映射与 `expiresAfter`（进入动作哈希）、签名与子账户 `vaultAddress`、保护价取整方向、凭据文件的权限 / 原子写入 / 身份核对 / 吊销、新路由的会话与 CSRF 及只读令牌白名单、`Venue` 穷举、两处重构为纯搬移、页面私钥不进 React 状态、筛选跳转只放行已核对股票，均未发现问题。
- **问题与处置**：
  1. `[P2] src/live/hyperliquid-account.ts` 启动加载不按执行器已登记版本抬升凭据版本：**已修复**。启动读到的文件版本低于登记版本时抬到其上，测试断言改为精确值。
  2. `[P2] src/service/rollback-rules.ts` 回退规则只按账户文件是否存在判定：**已修复**。文件不在但原生跨所已启用（或读不到）时给「无法确认」并指向页面人工核对；补测试，`docs/native-spread.md` 与 `docs/update.md` 同步。
  3. `[P2 / 待核实] src/live/hyperliquid-market.ts` 主盘加密合约按同名认定 1:1，没有跨所身份或价格核对：**登记为已知限制**（`docs/native-spread.md`「失败与回滚」），与原有四所的同名假设相同，未找到可复现的标的。
  4. `[P2] src/live/hyperliquid.ts` 查单口径来自官方文档、未经真实交易所验证：**已登记**在 `docs/live-results.md`「v0.205.0 新增待实测」；口径不符时按读取失败停下转人工。上线先用最小数量实测再放开自动规则。
  5. `[P3] docs/native-spread.md` 称事件里不出现完整地址与实现不符：**已修复**措辞。
  6. `[P3] src/service/main.ts` 启动早期通知通道未就绪时「移除被占用」提醒发不出：**已修复**，改为退到标准错误日志。
  7. `[P3] test/live-hyperliquid.test.ts` 账户文件 3 项用例在 Windows 跳过：如实写入「未运行」，以 CI 结果为准。

## 第二轮结论

范围：第一轮之后的修改（`src/live/hyperliquid-account.ts`、`src/service/{rollback-rules,main}.ts`、两份测试与文档）。

- **结论**：P0 = 0，P1 = 1，P2 = 3，P3 = 2；第一轮第 5 项确认已修，第 1、2、6 项为部分修复。
- **问题与处置**：
  1. `[P1] src/live/hyperliquid-account.ts` 版本抬升只改内存、不写回文件：文件版本一旦低于登记版本，此后每次重启都再抬一次；重启时账户有在途任务则登记被拒，内存版本与登记版本不一致，Hyperliquid 腿不可查单、不可下单。**已修复**：启动与运行期接纳外来文件并抬版本时，把新版本按 600 权限、临时文件改名、改名前核对身份写回文件；文件、内存、登记三者一致后重启不再变化。文档写明账户正忙时不要手工替换或删除文件。
  2. `[P2] test/live-hyperliquid.test.ts` 未约束逐次上涨：**已修复**。补「写回后文件为新版本且仍是 600」「登记成功后连续两次重启版本不变」「登记被占用拒绝后再重启版本不上涨」断言（依赖 POSIX 权限位，CI 执行）。
  3. `[P2] src/service/main.ts` 启动早期「移除被占用」只留日志、不补发提醒，Variational 同类路径静默丢弃：**已修复**。两处共用 `notifyJobFault`：通道未就绪时记日志并暂存，通道就绪后补发一次。
  4. `[P2] src/service/rollback-rules.ts` `nativeConfigured` 是启动快照，不代表是否登记了 Hyperliquid 账户：**已修复**。回退预览新增只读事实 `hyperliquidRegistered`（执行器 `accounts` 表一次查询）：有行即阻断，无行且无文件即兼容，读不到时才退回按是否启用原生跨所判断；补测试。
  5. `[P3]` 读不到是否启用时证据文案仍写「已启用」：**已修复**并加断言。
  6. `[P3] docs/native-spread.md` 「外来文件取更高版本」表述只在运行期成立：**已改写**，写明启动时同地址同版本号不同私钥的文件不抬版本、写回失败的表现。

## 第三轮结论

范围：第二轮问题的修复（提交 `384d5539` 上的同一组文件）。

- **结论**：P0 = 0，P1 = 1，P2 = 3（1 条待核实），P3 = 6；第二轮第 2–5 项确认已修，第 1、6 项为部分修复。
- **问题与处置**：
  1. `[P1] src/live/hyperliquid-account.ts` 运行期文件被换成「内容相同、版本号更低」的一份时不写回，下次重启仍会抬版本：**已修复**。改为统一规则——只要内存版本与文件版本不一致就写回，不看内容是否相同；补「旧备份覆盖后文件被写回且不重新登记」断言。
  2. `[P2]` 写回失败只记日志：**已修复**。失败时页面视图提示「凭据版本尚未写回文件」，至多每 5 秒重试一次；补目录不可写与恢复后自动写回的用例。
  3. `[P2] test/live-hyperliquid.test.ts` 运行期写回没有断言：**已修复**。两处接纳外来文件后读文件核对版本、600 权限与无残留临时文件。
  4. `[P2 / 待核实]` 启动写回早于取得写入租约：本轮只改了一半（构造时不写，但 `view()` / `credentials()` 仍可能在租约前触发写回），第四轮指出后修完，见下。
  5. `[P3]` 临时文件内容里的换行写法、补发通知不在 `try` 内、回退规则在读不到数据目录但库里有账户行时未直接阻断、读库失败且未启用原生跨所时仍报兼容：**已修复**（后两项补测试）。
  6. `[P3]` 改名后未同步目录：**登记不改**，与页面保存用的 `writeFile` 及仓库里其他凭据文件一致；掉电后旧文件复现时等同写回失败，重启会再抬一次版本并写回。
  7. `[P3]` 文档「内容不同」表述不准、审查记录未记本轮：**已修复**。

## 第四轮结论

范围：提交 `07159ee9`（相对 `384d5539`）。

- **结论**：P0 = 0，P1 = 0，P2 = 1，P3 = 4；第三轮第 1、2、3、5 项确认已修，第 6 项登记可接受，第 4、7 项为部分修复。
- **已核实内容**：写回状态机在构造、文件未变、被删或无效、内容相同版本更低、内容不同、需重试、页面保存与移除期间各分支的行为；写回内容总来自当前身份的文件，没有把另一把私钥写回的路径；`credentials()` 热路径在无待写回时没有新增开销；符合 L201、L207、L211；回退规则各组合结论合理且偏保守。
- **问题与处置**：
  1. `[P2]` 启动写回仍可能早于写入租约（`main.ts` 在组装参数时调用 `view()`，而写回挂在 `refresh()` 上）：**已修复**。新增只在 `syncTradingAccount` 置位的开关，置位前任何入口都不写文件；补「租约前读视图与凭据不改文件」断言；文档同步。
  2. `[P3]` 回退规则的文档、注释与证据文案未跟上：**已修复**。
  3. `[P3]` 写回失败的日志标志只在成功时复位：**已修复**，清除待写回状态的地方一并复位。
  4. `[P3]` 目录不可写用例没有 root 保护：**已修复**，root 下跳过（CI 以 runner 用户运行，照常执行）。
  5. `[P3 / 登记]` 写回的身份核对与改名之间有时间窗：**登记不改**，L207 已记为已知；手工吊销建议先停服务再删文件，或在页面移除。
  6. 范围外观察：运行期文件被换成内容相同、版本号更高的一份时只抬内存版本、不重新登记：**已修复**，改为重新登记。
- 本轮的修复按审查者给出的做法落实，没有再送第五轮；由作者自审，并以该提交的分支 CI（含 Linux 上的账户文件用例）为证据。

## 验证证据

- **已运行（Windows 本机）**：
  - `pnpm check`：通过；`pnpm build:web`：通过。
  - 定向 `node --test`：`test/live-hyperliquid.test.ts`（17 项，其中 3 项账户文件用例在 Windows 跳过）、`test/native-spread-hyperliquid.test.ts`、`test/rollback-preview.test.ts`、`test/architecture.test.ts`、`test/contract.test.ts`、`test/dex-hyperliquid.test.ts`、`test/aster.test.ts`、`test/http.test.ts`、`test/read-token.test.ts`、`test/read-view.test.ts`、`test/trading-module-manifest.test.ts`、`web/test/native-hyperliquid.test.mjs`、`web/test/native-spread-form.test.mjs` 通过。
  - 浏览器（替身后端 `scripts/dev-var-screener.ts`，1280 与 390 宽度）：账户卡片展开、格式不合与授权被拒提示、保存成功后场所可选且已绑定账户数加一、到期前提醒、移除确认与恢复未配置；`#/native-spread/BTCUSDT/binance/hyperliquid`、`#/native-spread/ETHUSDT/hyperliquid/variational` 直开带入两腿；整页无横向溢出；控制台仅替身未提供的 `/api/update`、`/api/host`、`/api/read-token` 404。
- **未运行 / 待实测**：
  - Linux 全套单测、安装测试与账户文件 3 项用例由 GitHub Actions 执行。
  - 替身筛选数据没有 Hyperliquid 外所费率行，筛选页到 Hyperliquid 的跳转只有单元测试覆盖。
  - 真实 Hyperliquid 账户上的全部行为未验证，见 [live-results.md](../live-results.md)「v0.205.0 新增待实测」。
