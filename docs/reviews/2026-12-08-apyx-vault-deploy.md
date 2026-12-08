# Apyx 页面一键部署金库与接入指南 独立 R3 审查记录

2026-12-08，**R3 高风险**（冷钱包签名的合约创建交易、Operator 冷热分权、金库部署后的绑定核验链路）。方案与边界见 [docs/apyx.md](../apyx.md) §14。

- **提交范围**：`1ec55f25..` 本分支（`ec542871` 功能基线，其后为首轮审查修复）
- **回滚版本**：`v0.217.0`（无数据或格式迁移）

## 首轮独立 R3 审查（`1ec55f25..ec542871`）

结论：P0=0、P1=0、P2=3、P3=2。

已确认无问题的部分：

- `parseVaultArtifact` 是 fail-closed 的。构造产物即使过了前端校验，上链后代码指纹不符也会判 mismatch，不会填表。
- CoW 14 参、循环贷 6 参的编码顺序与服务端 `wallet.ts` 的 `protocolMatches` / `pairMatches` / `kyberProtocolMatches` / `secondaryBaseMatches` 及 `flash-loop-codec.ts` 一致。护栏规则只比原有校验多、不比它少。
- Operator 私钥只在内存推导地址。在途记录与 profile 只含公开字段，面板不请求服务端。
- `sendBrowserTx` 拆出辅助函数后，链号、账号与冷热分权校验的顺序和报错文案不变。
- 公开仓不含任何金库字节码。

发现与处理：

| 级别 | 问题 | 处理 |
| --- | --- | --- |
| P2 | 哈希返回前没有记录；有待核对记录时仍可再次部署；记录 24 小时后静默删除。超时或刷新后重试会重复部署（L092）。 | 已修：`sendBrowserDeployTx` 增加 `onBeforeSend`，本地校验全部通过后、调用 `eth_sendTransaction` 前先落意图记录（`txHash: null`）。只有钱包明确拒签（4001）才删除，其余异常保留并提示「勿重复部署」。存在记录时按钮禁用，`handleDeploy` 也按存储重读拦截（含另一标签页）。去掉 TTL，只由用户手动清除。 |
| P2 | 交易被取消或 nonce 被占用时没有终态；nonce 猜错时回执地址被丢弃，永远核对不过（L039/L093）。 | 已修：判定抽成纯函数 `probeVaultDeploy`。地址不符时用链上交易 nonce 重算并回写记录；预测地址无代码且 `latest` nonce 已越过，隔一轮复读仍如此，判「部署没有发生」终态。读取失败一律视为等待。 |
| P2 | `rejectFrom` 只拦本次 Operator，另一个模块已绑定的 Operator 可当发送方，破坏冷热分权并争用 nonce（L207/L213）。 | 已修：面板合并本机两个模块绑定记录里的 Operator 与父组件传入的服务端 Operator，拒绝其作发送方或 Owner；Operator 与另一模块已绑定的 Operator 相同时拒绝部署。 |
| P3 | 构造函数只比对参数类型，不比对参数名，同类型参数调换顺序会静默错位。 | 不改：调换后部署出的金库会在服务端绑定时被 `operatorMatches` / Owner 分离核验拒绝，最坏只损失一笔 Gas。参数名属于私有合约特征，不写进公开仓。 |
| P3 | 回执 confirmed 分支读代码没有 catch，节点超时会显示「部署失败」。 | 已修：`probeVaultDeploy` 把读取失败当成等待。 |

证据缺口「面板状态机没有测试」已补：`test/apyx-vault-deploy.test.ts` 新增 `probeVaultDeploy` 的回执失败、替换、意图记录、nonce 修正、地址不符、nonce 被占用、读取失败用例，以及 `onBeforeSend` 调用顺序用例。

## 已运行

- 本机：`pnpm check`、`pnpm build:web`。
- 浏览器验收（`scripts/dev-apyx.ts --unconfigured` 本地预览，模拟 EIP-6963 钱包与合成产物）：
  - CoW 页签：确认弹窗内容、创建交易不带 `to`、表单自动填写、在途记录清除。
  - 循环贷页签：原哈希永远查不到回执（模拟被加速替换）时，按预测地址找回并填好 `fl-bind-*`。

## 未运行（交由 Ubuntu CI）

- `pnpm test` 全量测试，按项目约定在分支 CI 上运行。
