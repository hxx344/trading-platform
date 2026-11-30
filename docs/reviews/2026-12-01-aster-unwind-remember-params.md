# ASTER 配对双边拆单：表单记住上次参数与恢复默认 R2 审查记录

2026-12-01，R2（修复双边挂单平仓表单在启动任务、刷新页面、切换配对或合约后总是重置为启发式默认参数的问题：在 `localStorage` 键 `trading-platform.aster-unwind.prefs.v1` 按「配对 + 合约」粒度持久化上次有效设置与默认选中合约，无本地记录或存在更新任务时优先回填同合约最近一次历史任务 `recentTasks` 配置；对称目标量超过当前较窄持仓时自动置空退回取较小持仓；新增 `storage` 事件与写前按配对分片合并；支持「恢复默认」并修复候选变化时的跨合约串参）。基于主线 `a994830`（`v0.135.0`），目标版本 `v0.135.1`，回滚版本 `v0.135.0`（`sudo bash install.sh --version v0.135.0`；纯前端表单偏好存储升级，不修改服务端下单与执行引擎，不修改数据库结构、`config.json` 与 `secrets.json`，可随时无损回退）。范围：

- **前端表单与持久化逻辑**：`web/src/unwind-form.ts`、`web/src/PairUnwindPanel.tsx`
- **单元测试与文档**：`web/test/unwind-form.test.mjs`、`docs/aster-unwind.md`、`docs/frontend.md`

历经**两轮独立只读审查**（每轮新派只读 `research` 子代理，与作者上下文隔离，按 `docs/code-review.md` 与 `LESSONS.md` 核查）。第一轮提出 `0` 项 P0、`1` 项阻断级 P1、`2` 项 P2 与 `2` 项 P3；全部修复后第二轮复核确认全部闭环（仅余补齐本审查记录文档路径的 P3，随本文件落盘关闭），最终结论为 **`P0 = 0, P1 = 0, P2 = 0, P3 = 0`**，满足合并与发布门槛。

| 轮次与级别 | 问题 | 处理 |
| --- | --- | --- |
| 第 1 轮 P1 | 切换目标合约把解析结果写入 `draft`，且 `draft` 在 `activeTask` 出现或 `recentTasks[0]?.id` 推进时不失效，导致实时页上的旧草稿静默覆盖新任务与持仓默认 | 已修：改为 `ScopedDraft` 绑定 `{ pairId, marker }`（含 `activeTask?.id` 与 `latestPairTaskId`），切合约下拉框仅更新 `lastSymbol` 并置空 `draft`，让所有表单值统一从状态派生并在任务代次推进/切配对时即时失效 |
| 第 1 轮 P2 | 历史/本地 `symmetric` `targetQty` 大于当前缩小后持仓时直接预填超限值，且 `submitPreviewAndStart` 在确认前先写 `localStorage` | 已修：在 `resolveUnwindDraft` 用 `comparePositiveDecimal` 精确比较，超出 `min(longQty, shortQty)` 时自动将 `targetQty` 置空保留「取较小持仓」语义与其余参数；并将 `commitPrefs` 后置至 `start` 成功返回之后 |
| 第 1 轮 P2 | 多标签页同时操作不同配对时直接以内存 `prefsRef.current` 整份覆盖 `localStorage` | 已修：监听 `window` 的 `storage` 事件同步外部变更，并在 `commitPrefs` 写盘前重读 `localStorage` 通过 `mergePairUnwindPrefs` 按 `pair.id` 分片合并 |
| 第 1 轮 P3 | `parseStoredUnwindPrefs` 未对 `pairId` `trim()`，且字典读写未防御 `__proto__`/`constructor`/`prototype` | 已修：统一对 `pairId`/`symbol` 做 `trim()`，增加 `UNSAFE_KEYS` 与 `Object.prototype.hasOwnProperty.call` 防护，并补充对应单测 |
| 第 1 轮 P3 | 无历史任务时点「恢复默认」仍持久化默认估算值、及 `docs/frontend.md` 待同步更新 | 已修：`symbolTaskId === null` 时点「恢复默认」调用 `clearSymbolUnwindPrefs` 清理缓存以保留仓位自适应；同步补齐 `docs/frontend.md` 记录 |
| 第 2 轮 P3 | `docs/frontend.md` 链接的本审查记录文件尚未写入工作区 | 已修：随本文件落盘一并提交，路径核对一致 |

已运行验证（源码、单测与页面构建定稿后实跑通过）：

- `pnpm check`（`tsc -p tsconfig.json && tsc -p web/tsconfig.json`，零错误）。
- `node --test --test-reporter=spec web/test/unwind-form.test.mjs web/test/api.test.mjs`（11/11 全部通过，含第二轮复核 `web/test/unwind-form.test.mjs` 8/8 通过）。
- `pnpm build:web`（`web/dist` 构建通过，0 报错）。
- `git diff --check`（零空白或换行问题）。
- 浏览器替身双视口验收：在本地 `127.0.0.1:4793` 与更新构建 `127.0.0.1:4794` 替身 ASTER 后端上于 `1280×800` 与 `390×844` 双视口完成全部场景复验——历史任务自动选中与参数回填、切合约预览取消不写入本地覆盖、编辑并启动结束后保留参数、整页刷新与跨标签页持久化、「恢复默认」在桌面与手机视口及刷新后正确生效与禁用、底部双按钮在 `390×844` 并排对齐无横向溢出（`scrollWidth <= innerWidth`）、`0` 控制台错误/`pageerror`/CSP 违例。

未运行与限制：

- 本机 Windows 下未运行全量 `pnpm test` 分片与 Ubuntu `platform-systemd` 验收，交由推送后的 Ubuntu GitHub Actions CI（分支预验 + 主线发布 CI）完整执行并核实。
