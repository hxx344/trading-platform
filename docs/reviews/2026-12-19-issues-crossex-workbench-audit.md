# 历史 Bug Issues、CrossEx 深度审查与全工作台全面审计修复（R3）

2026-12-19，R3。回滚版本为 **`v0.328.0`**（基线 `e038294b`，已核验 GitHub Release 8 项附件完整；本次改动无破坏性 SQLite DDL 或配置迁移，仅 `funding-arb` 增可空列且复用既有 `once` 表、`replay` 将无样本夏普兼容为可空，均支持直接回退至 `v0.328.0`）。

## 范围与审查

- **提交区间**：`e038294b..b614a67d`（共 18 笔功能/修复提交，外加本审查记录提交）。
- **覆盖范围**：
  1. **全部 13 个未关闭 Bug Issues 修复**：`#236`（P0 CrossEx 双 FOK 回号前无原号成交候选持久化）、`#239`（除息套利并行行情延迟重标报价时间）、`#237`（安装器仅改配置绕过部署核对）、`#235`（Cap YT 过期 OI）、`#233`/`#232`/`#234`/`#238`（资金费套利来源判龄、自选换代、幂等告警交接与单腿流动性）、`#230`（Deribit IV 365D 极值门控）、`#229`（AI 日报原油 7 日滚动盈亏）、`#210`（资产日报跨代混读）、`#240`（除息套利 KORU 跨库告警冷却先写）、`#203`（币种阶段 3 块限幅积压收敛）。
  2. **非代码 Issue 核查结论**：`#227`（指向已在 `v0.326.0` 下线归档的 `src/cex-wick/`，无需代码改动，发版后说明关闭）；`#155`（CI 性能退化已完成根因诊断，不改动工作流定义，向用户报告结论）。
  3. **CrossEx 模块专项 R3 深度审查（3 路只读深审）**：检出并全部闭环 **2 项 P0 + 13 项 P1 + 9 项 P2**（含全局急停抢占与完整在途 fail-closed、L205 `gate`/`gate-crossex` 双腿配额、非 Maker 同 UID 恢复锁、Maker/RPI 批级开仓容量与私有流非 USDT 资产误断流、前端恢复竞态与 Step-Up 取消防自锁、409 契约全覆盖、行情源时间判龄与重连首包、未终态手续费 `complete=false`、总览风控/脱敏/收益分析/日报/回退预览跨模块联动）。
  4. **全工作台全面审计（多路只读深审）**：检出并全部闭环 **13 项 P0 + 112 项 P1 + 1 项 VarLighter 保证金防御修复 + 3 项部署/测试 P2**，覆盖平台安全 Step-Up、交易所连接器（Lighter/Variational/Gate/OKX/Bybit/HL/Bitget）、双腿执行器与原油/海力士/原生跨所、VarLighter 实盘与保证金守卫、Apyx 循环贷/CoW/KyberSwap、Options 期权引擎、除息套利与部署安装器、MEV/链上套利/回放引擎、日报/资产/Cap YT/资金费/Var 筛选器/币种阶段及对应全部前端页面。
- **独立只读审查与复审流程**（10 个零重叠修复工作流，全部由隔离只读审查员逐批独立复核代码并重跑受影响测试）：
  1. `crossex-fixer`（`9c30007f`、`98da624d`）：独立审查通过，**P0=0、P1=0、P2=0**。
  2. `crossex-fe-fixer`（`997d5069`）：独立审查通过，**P0=0、P1=0、P2=0**；合入 `v0.328.0` 后补充 `b4793fe3` 对齐只读 `service.history()` 409 白名单。
  3. `report-asset-fixer`（`29bc4bdd`、`c91f5e16`）：两批均独立审查通过，**P0=0、P1=0**，登记非阻塞 P2=2。
  4. `funding-fixer`（`b781590c`、`f050402c`）：两批均独立审查通过，**P0=0、P1=0**，登记非阻塞 P2=2。
  5. `infra-misc-fixer`（`048927d8`、`9b943ad8`、`28e036d1`）：两批均独立审查通过，**P0=0、P1=0**，首轮 3 项部署/测试 P2 已在 `9b943ad8` 修复，最终登记非阻塞 P2=3。
  6. `mev-arb-replay-fixer`（`13d2cccb`）：独立审查通过，**P0=0、P1=0**，提交说明 P2 已在集成时修复，登记非阻塞 P2=2。
  7. `varlighter-fixer`（`6509e746`）：独立审查通过，**P0=0、P1=0**，提交说明 P2 已在集成时修复，登记非阻塞 P2=2。
  8. `platform-sec-fixer`（`308732a8`、`da83fcbe`）：首轮独立审查检出 **3 项 P1**（L205 CrossEx 敞口整户名义覆盖、`HubPositions.quantity` 参考价字段偏差、永续合约 401 同步过期时序）；`da83fcbe` 全部修复并经第二轮独立增量复审确认闭环，**P0=0、P1=0**，登记非阻塞 P2=1，集成时 `b4793fe3` 同步将 `ROLLBACK_KNOWN_RELEASES_THROUGH` 推进至 `v0.328.0`。
  9. `connectors-fixer`（`c47e824e`、`08e643b3`）：独立审查通过，**P0=0、P1=0**，提交说明 P2 已在集成时修复，登记非阻塞 P2=1。
  10. `apyx-opt-fixer`（`b614a67d`）：独立审查通过，**P0=0、P1=0**，提交说明单行 `更新说明：` P2 已在集成时修复，登记非阻塞 P2=1。

## 核心发现与关键处置摘要

| 模块与批次 | 关键 P0 / P1 修复摘要 | 提交 |
| --- | --- | --- |
| CrossEx 后端与核心风控 | 双 FOK 回号前无原号成交候选持久化（#236）；全局急停抢占在途命令与完整 `hasInFlight` fail-closed；L205 `gate`/`gate-crossex` 双腿单次计额；非 Maker 解除同 UID 恢复锁；Maker 私有流非 USDT 资产、子单迟到仓位、批级开仓容量扣减与挂单基线隔离 | `9c30007f`、`98da624d` |
| CrossEx 前端、行情与历史 | `use-crossex` L089 提交栅栏与 Step-Up 取消 `/seal` 防自锁；`crossex-form` 全量 409 契约对齐；`market`/`books` L049 源时间判龄与等序 WS 重连；`DomainTradeRecovery` 平衡文案；非终态手续费 `complete=false` | `997d5069`、`b4793fe3` |
| 平台安全、总览风控与监控前端 | `/api/security/totp/{setup,confirm}` 纳管 Step-Up `security_policy` 与绑定后 `revokeAll()`（P0）；补齐 7 项高危写接口路由；Gate 经典逐仓保证金/Bybit UTA >200% IMRate/CrossEx 总览风控与 L205 策略敞口隔离；原单号脱敏；收益执行负返佣与窗口隔离；共享监控/永续 401 过期时序与防竞态 | `308732a8`、`da83fcbe`、`b4793fe3` |
| 交易所连接器、双腿执行器与策略 | Lighter 64 位 ID 保真与拒单白名单（P0）；Variational 终态冲突前置 `compareTerminals`（P0）；Gate 401/403 无 label 归 `unknown` 与逐仓零值遮蔽修复（P0）；OKX/Bybit/HL/Bitget/公共盘口 13 项 P1；执行器连接器移除兜底与追价超时升级；原生跨所单调钟与 OKX 合约乘数持仓；原油事务锁与海力士对家可用性校验 | `c47e824e`、`08e643b3` |
| VarLighter 实盘与保证金守卫 | Lighter `/sendTx` 拒单白名单（P0）；保证金守卫分所隔离超时与空池/超龄 fail-closed（P0）及 `Math.max(derived, finite)` 防御；剥头皮账本脏态日损刹车与事务回滚（P0）；REST/WS 身份核验与并发确认解耦；OrderBench 4s 优雅撤单窗与前端门禁 | `6509e746` |
| Apyx 循环贷/CoW/Kyber 与 Options | Apyx 急停/暂停同步抢占在途试单（P0）与实盘等 `finalized` 结仓（P0）；RPC 变更运行态/L207 守卫；安全熔断禁清空；Kyber L205 配额；Options `setAutoOpen(true)` 写盘失败回滚（P0）与全写盘路径内存回滚、`l205Claims` 补全及前端并发锁/RFQ 单调钟倒计时 | `b614a67d` |
| 除息套利、部署安装器与币种阶段 | 除息套利精度取整、Binance 异常回报与 KORU 加多 L205 配额（3 P0）、并行报价重标（#239）、跨库冷却原子交接（#240）；安装器 `install.sh` 仅改配置防过时 `current` 静默降级（#237）与边界守卫；币种阶段 3 块限幅追块（#203）与 6 项衍生品/链上 P1 | `048927d8`、`9b943ad8`、`28e036d1` |
| 日报、资产、Cap YT、资金费与筛选器 | 资产跨代混读（#210）、AI 日报原油滚动盈亏（#229）、Deribit IV 极值门控（#230）、Cap YT 过期 OI（#235）及二批 12 项 P1；资金费套利判龄/换代/幂等告警/单腿流动性（#232/#233/#234/#238）、飞书受保护通知复核、Var 筛选器与资金费组合 9 项 P1 | `29bc4bdd`、`c91f5e16`、`b781590c`、`f050402c` |
| MEV、链上折价套利与回放引擎 | MEV 结清状态机守卫、慢轮询/非归档节点探测、Curve NG 空池、长尾白名单代次与 Worker 鉴权；链上套利限流保留与勾选校验；回放引擎年化夏普、多仓止损队列与独立序列水位 | `13d2cccb` |

## 遗留非阻塞 P2 登记

本次全部代码提交单行 `更新说明：` 规范问题已在集成阶段统一修复，余下经独立审查确认不影响正确性与资金安全的非阻塞 P2 登记如下：

1. **VarLighter（2 项）**：`src/varlighter/margin-guardian.ts:278,630-633` 仅启用 `entropy` 时 `unified -> separate` 恢复保守写入未激活 `xyz` 键（属 fail-closed，回落后自动清理）；`web/src/varlighter/VarLighterOrderBench.tsx:163-164` 保留渲染期 `writeBusyRef` 回写（内部已由 `write.busyRef` 同步加锁）。
2. **Apyx（1 项）**：`src/apyx/flash-loop/open-loop.ts:258` 排队入口保留 `!manual &&` 条件（L912/L1117 签名前严格拦截，零实盘广播风险，仅被抢占的手动试单可能多跑一次询价）。
3. **平台安全与监控前端（1 项）**：`web/test/live-resource.test.mjs:947-956` 对 `AuditLogPage`/`PerpetualAlerts` 使用源码正则辅助断言（源码逻辑与浏览器验收已覆盖，后续可补行为级快切回归）。
4. **执行器测试命名（1 项）**：`test/executor.test.ts:1046` 用例标题前半句表述可与重启 `holdNewSends=true` 转 `attention` 行为进一步对齐（行为与断言正确）。
5. **其余模块非阻塞 P2（9 项）**：`report-asset-fixer`（2 项）、`funding-fixer`（2 项）、`infra-misc-fixer`（3 项）、`mev-arb-replay-fixer`（2 项），均已由对应独立审查员核定为非阻塞优化项（样式、文案或低概率边界），留待后续常规迭代处理。

## 验收结果与未验证项

环境：Windows 原生 Node v24 / pnpm 11.25.0（全程禁止 WSL，禁止实盘下单与服务器部署）。

### 1. 已运行本地验收

- **全仓静态与构建（最终集成树 `b614a67d`）**：
  - `pnpm check`：exit 0
  - `pnpm lint:ts`：exit 0（生产文件 1180 个、测试文件 519 个，0 违规）
  - `pnpm build:web`：exit 0（972ms）
  - `git diff --check origin/main..HEAD`：0 错；全部变更文件 LF 核验：0 个 CRLF
- **各批次独立审查复跑汇总**：10 个独立审查批次累计通过后端/前端单测 3,000+ 用例与全部受影响无头浏览器验收（含 CrossEx 13/13、Overview & Security-Audit 9/9、Daily-Report & Cap-YT 6/6、Funding-Arb & Var-Screener 12/12、Token-Regime 4/4、MEV & Chain-Arb & Replay 11/11、VarLighter 8/8、Native-Spread & Hynix 12/12、Apyx & Options 28/28）。
- **最终集成树跨模块复测（`b614a67d`）**：
  - `test/crossex-{client,execution,history,books,ws,refusal-contract}.test.ts`、`test/l205-arbiter.test.ts`、`test/global-risk.test.ts`、`test/rollback-preview.test.ts`、`test/architecture.test.ts`、`test/boundaries.test.ts`、`test/security-audit.test.ts`、`test/daily-report.test.ts`、`test/daily-report-collectors.test.ts`、`test/install-keep-installed.test.ts`、`web/test/crossex-{form,write}.test.mjs`：全部通过。
  - `web/browser/{crossex,overview,security-audit}.test.mjs`：24/24 全部通过。

### 2. 未验证项与门禁安排

- **Linux 全量回归与 `install.sh` 真实 systemd 验收**：因本次修改了 `deploy/install.sh`（`#237` 与二批部署加固）且 Windows 上跳过 POSIX 文件权限、`flock` 进程锁（含 `test/live-okx.test.ts:561`）、`fsync` 目录（`test/mev-config.test.ts`、`test/fundingbook-http.test.ts`）、`symlinkSync`（`test/import-options.test.ts`）与 `deploy/test-platform-systemd.sh`，按 `docs/release.md` 强制推送候选 SHA 至独立预验分支 `codex/preflight-<sha>` 并运行 `gh workflow run ci.yml --ref codex/preflight-<sha> -f install_full=true`，待 Linux 全量分片测试与 9 组真实 systemd 安装验收全部通过后再执行原子发版。
- **实盘外部接口未实测**：全部交易所私有接口、链上主网广播与飞书推送均使用隔离数据与替身客户端验收；其中 VarLighter Lighter `account.positions[].allocated_margin` 真实字段语义与 CrossEx 线上真实账户行为留待发版后于受控环境观察。
- **服务器部署**：按协作规则仅完成 GitHub 正式发版与附件核验，不操作线上服务器。
