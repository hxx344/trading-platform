# 分层现状与分阶段重构方案（提案）

> 本文为基于 `5e7a21a`（v0.157.0）的架构梳理与重构提案，待确认后按阶段逐批实施，**当前未改动任何业务代码**。每个阶段独立定级、独立提交并作为单独版本发布；不推倒重写、不改变现有进程边界、不拆分多包仓库。`web/` 前端目录本次未评估。

## 1. 目的与结论

**业务划分本身不乱，乱的是底层分层。** 当前各条业务线（原油、海力士、金油、合约价差、ASTER、Var/Lighter、MEV、资金费组合、Ondo、期权、链上折价套利、资产账本、行情监控、CrossEx 等）基本各有独立目录和配套文档，边界清晰。

问题出在“公共能力该放哪”一直没有约定，新模块接入时往往就近放在方便的位置，久而久之形成底层反向依赖上层、通用执行器夹带具体业务、同层业务互相借代码、根目录与 `src/service/` 职责混杂的局面。继续按现在的方式叠加模块，耦合面和改造成本会持续放大。

结论是**原地分层收拢，不推倒重来**：定出从底层工具到最上层组装的单向依赖规则，按风险从低到高分阶段迁移，先加依赖守卫并归位底层工具，最后再碰执行器核心。从 v0.144.0 到 v0.157.0 的 13 个版本里，新增环路主要来自原生跨所套利（`native-spread/`）和 Var 标的筛选（`var-screener/`），印证了“不加守卫就会继续长”，因此阶段 0 应尽快落地。

## 2. 现状（基于 `5e7a21a`，v0.157.0）

### 2.1 运行组件与打包边界

程序由四个常驻服务进程组成（另有部署时的导入与更新辅助单元）：

| 组件 | 入口 | 职责摘要 |
| --- | --- | --- |
| `executor` | `src/service/main.ts` | 核心执行、划转、ADL、业务调度与对外 HTTP API |
| `control` | `src/control/main.ts` | 控制面、静态页面、鉴权转发与系统在线更新 |
| `market` | `src/market/main.ts` | 公开行情订阅、历史读取与监控采集服务 |
| `dex` | `src/dex/main.ts` | 通用 DEX 价差独立服务 |

`deploy/component-digests.mjs` 从这四个入口出发计算静态导入闭包指纹，版本升级时只有指纹发生变化的组件才会重启。该脚本同时承担了两条关键边界约束：

- 明确拒绝 `src/varlighter/` 落入 `executor` 闭包，防止仅改动 DEX 引擎时误重启 ASTER 等核心执行面。
- 通过 `localReaders`（本地直连读取替换列表）和 `helperOnly`（`src/service/` 与 `src/dex/`、`src/market/` 中不打包为常驻组件的子脚本）硬编码了一批具体文件路径。

因此，后续调整 `src/` 目录结构或移动入口文件时，必须同步更新 `deploy/component-digests.mjs`、部署脚本及 systemd 单元中的路径。

### 2.2 模块规模一览

下表统计 `src/` 各子目录中 `*.ts` 文件数量与行数（`src/vendor/` 主体为 `.mjs` 文件，此处仅计 `.ts`）：

| 目录 | `.ts` 文件数 | 行数 | 目录 | `.ts` 文件数 | 行数 |
| --- | ---: | ---: | --- | ---: | ---: |
| `varlighter` | 42 | 23530 | `vendor` | 21 | 1827 |
| `service` | 56 | 10744 | `oil` | 5 | 1770 |
| `asset` | 66 | 9222 | `fundingbook` | 8 | 1330 |
| `monitor` | 29 | 5928 | `dex` | 9 | 1143 |
| `aster` | 8 | 5050 | `market` | 10 | 928 |
| `live` | 10 | 4232 | `ondo` | 4 | 681 |
| `options` | 11 | 3738 | `hynix` | 5 | 412 |
| `chain-arb` | 26 | 2941 | `news` | 2 | 411 |
| `mev` | 15 | 2486 | `control` | 2 | 290 |
| `var-screener` | 4 | 2406 | `crossex` | 4 | 260 |
| `native-spread` | 5 | 2270 | `goldoil` | 2 | 52 |

`src/` 根目录另散落 37 个文件（其中 35 个 `.ts` 文件合计 11220 行），体积较大的有 `executor.ts`（2916 行）、`http.ts`（1344 行）、`adl.ts`（1072 行）、`transfer.ts`（814 行）与 `contracts.ts`（576 行）。

### 2.3 已核实的依赖问题与证据

扫描 `src/` 内的相对路径引用，主要存在以下六类问题：

1. **根目录成为大杂烩，与业务双向互引**
   - 20 个目录依赖 `src/` 根目录，根目录又反过来引用其中 9 个目录（`service`、`monitor`、`asset`、`dex`、`aster`、`live`、`hynix`、`native-spread`、`vendor`），产生大量两两双向循环依赖。
   - 被多模块广泛依赖的基础设施堆在根目录：`contracts.ts`（被 13 个模块引用）、`any-signal.mjs`（13 个）、`decimal.ts`（9 个）、`connector.ts`（7 个）、`data-dir.ts`（5 个）、`crash-guard.ts`（4 个）、`component-build.ts`（4 个），和执行器、HTTP 路由混放在一起。
2. **通用执行与连接层反向依赖具体业务**
   - `src/executor.ts` 直接引入 `src/native-spread/rules.ts`、`src/native-spread/model.ts`、`src/native-spread/portfolio.ts`、`src/hynix/sizing.ts`、`src/hynix/balance.ts`。
   - `src/contracts.ts` 引入 `src/native-spread/symbols.ts` 与 `src/native-spread/model.ts`；`src/http.ts` 引用 `src/native-spread/symbols.ts` 与 `src/native-spread/portfolio.ts`；`src/sim-venue.ts` 引用 `src/native-spread/symbols.ts`。
   - `src/live/` 引用 `src/native-spread/symbols.ts` 的文件扩大到 `binance.ts`、`bybit.ts`、`instrument-ids.ts`、`okx.ts`、`variational.ts`。
   - `src/native-spread/rules.ts` 反向引用 `src/executor.ts`。
   - `src/native-spread/details.ts` 引用 `src/live/http.ts`、`src/live/variational.ts`、`src/live/values.ts`、`src/monitor/variational-session.ts`、`src/var-screener/feed.ts`、`src/var-screener/model.ts`、`src/vendor/variational-market.mjs`。
   - 由此形成 `live`↔`native-spread`、`native-spread`↔`var-screener` 两个新环路，并且 `live/`（`src/live/variational.ts`）新增依赖 `monitor/` 与 `var-screener/`。
3. **`src/service/` 身兼顶层总装与底层工具箱**
   - 作为最上层组装层，`src/service/` 向外依赖 20 个模块（新增 `var-screener`、`native-spread`），`src/http.ts` 新增引用 `src/service/var-screener.ts`；但底层和业务模块又反向依赖它：
     - `src/aster/depth-stream.ts` 引用 `src/service/stream.ts`
     - `src/monitor/control.ts` 引用 `src/service/monitor-config.ts`
     - `src/monitor/exchanges.ts`、`src/monitor/perpetual.ts` 引用 `src/service/remote-monitor.ts`
     - `src/monitor/perpetual-crossex-store.ts` 引用 `src/service/handoff-file.ts`
     - `src/mev/setup.ts` 引用 `src/service/mev-config.ts`
   - 56 个文件里同时混放着服务总装、业务视图、配置解析、工作台导入脚本（`import-*`、`workbench-source.ts`、`take-handoff.ts`）、在线更新助手（`update*.ts`）及底层文件/流工具。
4. **`src/vendor/` 依赖上层业务与服务层**
   - `src/vendor/perpetual-crossex-service.mjs` 与 `.d.mts` 引用 `src/monitor/perpetual-crossex-store.ts`（读取 CrossEx 设置校验逻辑）。
   - `src/vendor/perpetual-alert-store.mjs` 引用 `src/service/handoff-file.ts`。
   - 此外 `vendor/` 还直接引用根目录的 `candle-blocks.ts`、`candle-blocks-server.ts` 以及 `src/crossex/display-depth.ts`，另形成 `crossex`↔`vendor`、`service`↔`vendor` 互引。
5. **通用 DEX 服务仍绑死在 Var/Lighter 实现上**
   - 尽管 `dex/` 已被定位为通用 DEX 价差服务，但 `src/dex/host.ts` 直接引用了 `src/varlighter/` 下的 9 个文件（`engine.ts`、`feeds.ts`、`lead.ts`、`order-bench.ts`、`store.ts`、`strategy.ts`、`varquote.ts`、`views.ts`、`livekeys.ts`），且引用了 `src/monitor/variational-transport.ts`。
   - `src/varlighter/varquote.ts` 同时引用 `src/monitor/variational-session.ts`。
6. **同层业务之间互相借代码，形成耦合与环路**
   - 双腿交易：`src/hynix/market.ts` 与 `src/goldoil/market.ts` 直接复用 `src/oil/market.ts` 的行情读取；`src/goldoil/market.ts` 还引用 `src/hynix/sizing.ts`。
   - 资产与链上：`src/asset/` 引用了 `src/chain-arb/` 下的多交易所充值证明与网络文件（`binance-deposit-proof.ts`、`bitget-deposit-proof.ts`、`gate-deposit-proof.ts`、`networks.ts`、`model.ts`、`okx-network.ts`、`bitget-network.ts`、`gate.ts`）；反过来 `src/chain-arb/` 又引用 `src/asset/sources/shared-reads.ts` 形成环路。此外 `src/chain-arb/background.ts` 引用 `src/monitor/` 的 `alerts.ts`、`control.ts`、`store.ts`、`anthropic.ts`。
   - 期权与行情：`src/options/client.ts` 引用 `src/market/ipc.ts` 与 `src/market/options-data.ts`，而 `src/market/options-data.ts` 又引用 `src/options/listing.ts` 和 `src/options/client.ts`。

## 3. 目标分层

只设定一条核心依赖规则：**只许上层依赖下层；同层业务之间禁止互相引用，共用能力必须下沉一层。** 对短期确实无法消除的跨层或同层依赖，统一登记在测试的例外清单中并写明原因，只允许逐批缩减、不允许新增。

| 层级 | 定位 | 归属模块与目录 |
| --- | --- | --- |
| **L0 基础工具** | 无业务语义的纯工具、通用运行时与 I/O 原语 | 新增 `src/core/`：收纳 `decimal.ts`、`any-signal.*`、`data-dir.ts`、`crash-guard.ts`、`redact-diagnostic.ts`、`component-build.ts`、`candle-blocks*.ts`、原 `service/handoff-file.ts`、原 `service/stream.ts` 等 |
| **L1 交易所与行情接入** | 交易所契约、连接器、原生合约映射、只读数据源、跨进程 IPC 协议与充值网络原语 | `connector.ts`、`contracts.ts`、`live/`、`vendor/`，以及下沉后的原生合约符号、公共充值网络与证明（新增 `src/deposit/`）、跨进程 IPC 协议定义 |
| **L2 通用交易能力** | 执行引擎、划转、ADL、持仓、会话与双腿通用行情/仓位计算 | 执行器（拆分前的 `executor.ts`）、`transfer.ts`、`adl.ts`、`adl-contracts.ts`、`positions.ts`、`sessions.ts`、双腿公共能力（新增 `src/legs/`） |
| **L3 业务模块** | 各自独立的策略、套利、风控与资产业务线 | `oil/`、`hynix/`、`goldoil/`、`native-spread/`、`aster/`、`varlighter/`、`var-screener/`、`dex/`、`mev/`、`fundingbook/`、`ondo/`、`options/`、`chain-arb/`、`asset/`、`monitor/`、`news/`、`crossex/` |
| **L4 组装与入口** | 配置装填、四个进程入口、HTTP 路由、页面与部署/导入/更新助手 | `service/`、`control/`、`market/main.ts`、`dex/main.ts`、`http.ts`、`http-public.ts`、`page.ts` |

**边界不变**：上述逻辑分层不改变现有四进程物理边界，也不会把 `varlighter/` 放进 `executor` 的运行闭包；`deploy/component-digests.mjs` 中的隔离守卫继续保留。

## 4. 分阶段推进计划

按“先立守卫、再动低风险工具与公共逻辑、最后拆高风险核心”的顺序推进。改动分级遵循 [code-review.md](code-review.md) 第 2 节。

### 阶段 0：建立依赖方向检查（R1）

- **内容**：新增 `test/layers.test.ts`，在测试阶段扫描 `src/` 下相对路径引用是否符合 L0–L4 方向约束，并附带一份现有违例的白名单（允许减少、禁止新增任何新违例）。文件落在 `test/*.test.ts` 下，会被 `scripts/test.ts` 自动收录。
- **涉及文件**：仅新增 `test/layers.test.ts`。
- **指纹与重启**：不涉及 `src/`，四个常驻组件指纹均不变，不触发服务重启。
- **验证与回滚**：运行 `pnpm test` 确认通过。回滚仅需移除该测试文件或恢复上一版本。

### 阶段 1：底层工具与配置归位（R2）

- **内容**：
  - 新建 `src/core/`，迁入 `src/service/handoff-file.ts`、`src/service/stream.ts` 及根目录的基础设施文件（`decimal.ts`、`any-signal.*`、`data-dir.ts`、`crash-guard.ts`、`redact-diagnostic.ts`、`component-build.ts`、`candle-blocks*.ts`、`login-password.ts`、`web-assets.ts` 等），切断反向依赖。
  - 将 `MonitorMarket`、`RemoteComparison`、`RemotePerpetual` 等监控类型移回 `src/monitor/` 自己定义，改由 `src/service/` 反向引用。
  - 将 `src/service/mev-config.ts` 迁入 `src/mev/`。
  - 将 CrossEx 设置校验及状态结构（`initialCrossExSettings`、`validateCrossExConfig`、`SavedCrossExSettings`）从 `src/monitor/perpetual-crossex-store.ts` 下沉至 `src/crossex/`（或 `vendor/` 独立契约），消除 `vendor/` 对 `monitor/` 的反向依赖。
- **涉及文件**：`src/core/`、上述搬移涉及的 `src/` 各目录引用点，以及 `deploy/`（`install.sh`、`test-install.sh`、`component-digests.mjs`、各 systemd 单元）和 `scripts/` 中按旧路径直接导入或检测的脚本（实施前先全文搜索 `src/<文件名>` 核对）。
- **指纹与重启**：`src/core/` 被四进程共用，本批发布会导致 `executor`、`control`、`market`、`dex` **四个组件指纹全部变化，升级时所有服务都会重启一次**，须在发布说明中写明。
- **验证与回滚**：`pnpm check`、`pnpm test`、`pnpm build:web` 及 `bash deploy/test-install.sh`（涉及 `deploy/` 路径调整时）；纯文件搬移与引用修正，不改配置或库格式，回滚直接装回上一版本即可。

### 阶段 2：双腿公共能力下沉（2a 为 R2，2b 为 R3）

分两小批推进，隔离执行器风险：

- **阶段 2a — 通用行情读取下沉（R2）**
  - **内容**：将 `src/oil/market.ts` 中通用的盘口与持仓轮询器（`createMarketReader`、`bounded`、`BookSlot` 及读取超时常量）抽到 `src/legs/`；`oil/`、`hynix/`、`goldoil/` 统一从 `src/legs/` 引用，消除三者之间对行情代码的互借。
  - **指纹与重启**：仅 `executor`（及若涉及的本地读者）指纹变化；`control`、`market`、`dex` 视引用情况不变或仅 `executor` 重启。
  - **验证与回滚**：`pnpm check`、相关市场/双腿测试通过；不改数据结构，直接回退版本。
- **阶段 2b — 双腿仓位计算与原生符号下沉（R3）**
  - **内容**：将 `src/hynix/sizing.ts`、`src/hynix/balance.ts` 中被执行器和金油共用的双腿仓位换算与调平计算移入 `src/legs/`；将 `src/native-spread/symbols.ts` 下沉至 L1，切断 `contracts.ts`、`http.ts`、`sim-venue.ts` 与 `live/`（`binance.ts`、`bybit.ts`、`instrument-ids.ts`、`okx.ts`、`variational.ts`）对业务目录 `native-spread/` 的引用。
  - **定级说明**：涉及执行器调平路径与真实连接器符号映射，按 R3 执行“纯搬移、逻辑零改动”，并在改前按 [code-review.md](code-review.md) 写清影响面与回滚方案。
  - **指纹与重启**：影响 `executor`（及可能引用 `contracts.ts` 的 `market`）。
  - **验证与回滚**：`pnpm check` 与全量 `pnpm test`（确保执行器与双腿调平/合约测试全部通过）+ R3 独立审查；配置与 SQLite 结构不变，回滚为装回上一版本。

### 阶段 3：同层业务与跨进程协议解耦（R2）

- **内容**：
  - 新建 `src/deposit/`（L1），迁入 `src/chain-arb/` 中的公共充值网络定义与 Binance / Bitget / Gate 充值到账证明，以及 `src/asset/sources/shared-reads.ts` 中的公共读取逻辑，消除 `asset/` 与 `chain-arb/` 的双向互引。
  - 将 `src/market/ipc.ts`、`src/dex/ipc.ts` 中的跨进程请求/响应协议定义下沉到 L1 协议目录，使 `options/client.ts` 与 `http.ts` 不再直接引用业务服务的私有模块；解除 `market/options-data.ts` 与 `options/` 的循环。
  - 单独评估 `src/chain-arb/background.ts` 对 `src/monitor/`（`alerts.ts`、`control.ts`、`store.ts`、`anthropic.ts`）的复用：按改动成本选择抽出公共告警/控制接口，或在 `test/layers.test.ts` 中保留记录在案的受控例外。
  - 将 `src/native-spread/details.ts` 对 `live/`、`var-screener/`、`monitor/` 的直接引用一并解耦，消除 `live`↔`native-spread` 与 `native-spread`↔`var-screener` 环路。
- **指纹与重启**：影响 `executor`、`market`（如修改 `dex/ipc.ts` 则含 `dex`）。
- **验证与回滚**：`pnpm check`、`pnpm test`（重点覆盖资产、链上套利、期权与 IPC 通信测试）+ R2 独立审查；不涉及配置和库格式变化，回滚直接装回上一版本。

### 阶段 4：DEX 服务与 Var/Lighter 引擎解耦（R2，涉及 `livekeys` 按 R3）

- **内容**：梳理并参照 [dexspread.md](dexspread.md) 与 [varlighter.md](varlighter.md)，在 `src/dex/` 定义通用的场所与价差引擎接口，让 `src/varlighter/` 作为其中一种引擎实现进行注册，去除 `src/dex/host.ts` 对 `varlighter/` 9 个内部文件的硬编码直连；同时整理 `dex/host.ts`、`varlighter/varquote.ts` 对 `monitor/` Variational 传输与会话模块的直接依赖。
- **定级说明**：一般接口解耦为 R2；若拆分触及 `varlighter/livekeys.ts` 等实盘密钥管理路径，对应部分按 R3 处理。
- **指纹与重启**：主要影响 `dex`（若抽取公共传输影响 `market` 则同时重启 `market`）；须在测试中保持 `executor` 不导入 DEX 引擎的守卫不破。
- **验证与回滚**：`pnpm check`、`pnpm test`、`bash deploy/test-install.sh`（核对指纹隔离检查项）；回滚装回上一版本。

### 阶段 5：拆分 `src/service/`（R3，可选）

- **内容**：将 `src/service/` 中只服务于安装、迁移与系统更新的脚本（`import-*`、`workbench-source.ts`、`take-handoff.ts`、`update*.ts`、`watch-config.ts`）从运行总装目录迁至专门子目录，理清“常驻执行服务”和“一次性部署/导入助手”的边界。收益属于目录整洁度，收益中等，可按需排期。
- **涉及范围与定级**：涉及 systemd 单元、`deploy/install.sh`、`deploy/component-digests.mjs` 中的 `helperOnly` 与激活/升级流程，属于 R3。
- **指纹与重启**：影响 `control`（含 `update.ts`）与 `executor`，且必须通过 Linux CI 的安装与 `platform-systemd` 验收。

### 阶段 6：执行器去业务化与大文件拆分（R3）

- **内容**：
  - 将 `src/executor.ts`（2916 行）中的业务判断抽为注册表/策略接口，由 `native-spread/` 与 `hynix/` 在装配阶段自行注册规则和意图解析，消除 `executor.ts` 对 `native-spread/`（`rules.ts`、`model.ts`、`portfolio.ts`）及 `hynix/` 的静态依赖，同时解除 `src/native-spread/rules.ts` 对 `src/executor.ts` 的反向引用。
  - 按关注点将 `executor.ts` 拆分为多文件目录，将 `http.ts`（1344 行）按业务模块拆分路由，同时清理 `src/` 根目录残留。
- **定级说明**：涉及核心下单、任务状态机与调平边界，属于最高风险等级 R3。动手前须先在 [executor.md](executor.md) 或审查前置记录中写清影响面、失败表现与回滚步骤，实施后同步更新 [executor.md](executor.md)，补齐注册缺失或异常失败场景测试并走完整 R3 独立审查与复核。
- **指纹与重启**：影响 `executor` 重启。

## 5. 发布与回滚原则

1. **一阶段一版本**：每个阶段（或 2a / 2b 子阶段）单独成批发布，不把跨阶段改动打在一个版本里。
2. **纯搬移零改语义**：阶段 1–3 以调整路径和依赖方向为主，不夹带功能修改，不改 `config.json` 字段与 SQLite 表结构。
3. **写明组件重启范围**：每次发布说明中明确列出本次会触发指纹变化并重启的服务组件（特别是阶段 1 会导致全部四个组件重启）。
4. **回滚策略**：不改变落盘格式的前提下，任何阶段出现异常均可直接按现有升级/回滚流程安装上一个稳定版本恢复。

## 6. 本方案明确不做的事

- **不推倒重写**：保留现有经过实盘和回归验证的业务模块代码，只调整组织和引用关系。
- **不改进程边界**：维持 `executor`、`control`、`market`、`dex` 四个常驻进程的拆分及隔离守卫。
- **不拆分为多包仓库（monorepo）**：继续在当前单仓库与 `src/` 下通过目录分层和测试约束治理依赖。
- **不改动 `web/` 前端**：页面代码组织本次不纳入范围。
- **不修改配置与数据库格式**：不改变用户现有的配置文件结构与各 SQLite 数据库表结构。
