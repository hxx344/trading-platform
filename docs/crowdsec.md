# CrowdSec 拦截统计

2026-12-12，R3。首次接入的回滚基线为 `v0.272.2`，明细版的回滚基线为 `v0.274.0`。工作台 `project_aggregation@7745181` 没有对应页面，沿用本平台「运行状态」与「日志」。这是系统组常驻的只读运维模块，像服务器状态一样没有工作台数据迁移、账户或平台配置项。

## v0.275.0 封禁与告警明细

- 行为　补充本机库内引擎及手动 IP、网段封禁和近 24 小时告警。分别按时间倒序保留最近 20 条，展示地址、国家或地区、网络归属、触发规则、事件数、时间和可关联的编号。只有关联键一致的告警与决策才一起展示。按来源汇总的流量与丢包保持独立。
- 影响面　沿用登录会话和隔离采集服务，允许经过校验的地址与必要的归属信息进入只读快照和页面。不扩展账户、令牌、MCP、系统权限或外部请求，不采集登录名、事件正文、手工备注或凭据。无解封和防火墙写入操作。
- 异常和回退　旧快照、缺表缺列或详情异常时保留原有统计，区分无记录和无法读取。缺少 `alerts.kind` 时无法区分手动记录，SSH 数与明细显示为不可用。沿用 v1 快照，旧版读者忽略新增字段。使用当前安装器切回 `v0.274.0`，下一次成功采集会恢复为纯汇总。无需更改 CrowdSec 或业务数据库。
- 文件　`src/service/crowdsec-collector.ts`、`src/service/crowdsec.ts`、`web/src/CrowdSecPage.tsx`、`web/src/CrowdSecActivity.tsx`、`web/src/styles.css`，对应后端、浏览器与 Ubuntu systemd 验收。社区及订阅名单只保留现有汇总，不推算单个 IP 的丢包数或登录结果。

封禁快照读取 [decisions](https://github.com/crowdsecurity/crowdsec/blob/v1.8.3/pkg/database/ent/schema/decision.go) 中采样时尚未到期、非模拟、来源为 `crowdsec` 或 `cscli` 的 `ban` 记录，不限 24 小时。告警列表读取 [alerts](https://github.com/crowdsecurity/crowdsec/blob/v1.8.3/pkg/database/ent/schema/alert.go) 中近 24 小时非模拟的 `crowdsecurity/*` IP 和网段告警，只包括 `crowdsec`、`waf`、`bot-detection` 生成的记录，排除手动填写的理由。按 `alert_decisions` 和目标匹配，告警取关联决策中最晚的到期时间。无关联记录不代表该地址从未被封禁，事件数也无法证明登录成功。地区与网络归属来自告警已有的元数据，不额外查询外部服务。

在两张列表内按地址、国家或地区、AS 或规则筛选，每页 5 条，存在更多记录时显示截断提示。展开查看关联编号与事件起止。剩余时间以服务端时间为基准，到期时单独刷新，断源或快照过期停止显示剩余时间。明细不随防火墙切换，快照仍限 64 KiB，超限时保留汇总。读取权限和更新流程不变。

## 变更前对齐

- 行为与口径　登录后通过「系统 → 拦截统计」查看所选防火墙已上报的丢弃包、字节、处理量、按来源分布、封禁条目和 SSH 告警。按上报时间取最近 24 小时，窗口可能不完整。区分统计采样、规则拉取和页面读取时间。未上报、断源和过期有明确状态，缺项不作零。没有解封、改规则或执行命令的入口。
- 影响面　安装器在有本机默认 CrowdSec SQLite 的服务器上注册独立定时器。隔离的一次性进程仅以只读方式读取固定路径的表，限时、禁联网、无 Linux capabilities，只能在 root 管理的运行目录原子写入汇总快照。执行账户只读快照，无法调用采集、取得原库权限或控制防火墙。GET 只对登录会话开放，令牌、MCP、首页轮询和交易流程不变。
- 失败与回退　安装、采集失败不阻塞交易，出错不写假零，旧快照明确标注。旧版无配置迁移，使用本版安装器 `sudo bash install.sh --version v0.272.2` 撤下采集单元。未安装 CrowdSec 的机器不安装软件，不重启防火墙。
- 边界　只支持本机默认库，不采集 SSH 原文、机器名、API key、规则正文和交易日志，不读取在线 API 凭据，不开放端口。非默认库和远程 PostgreSQL/MySQL 不在本期范围。

## 来源与实现

参考 [CrowdSec v1.8.3 统计](https://github.com/crowdsecurity/crowdsec/blob/v1.8.3/cmd/crowdsec-cli/climetrics/statbouncer.go)、[防火墙 v0.0.38](https://github.com/crowdsecurity/cs-firewall-bouncer/blob/v0.0.38/pkg/metrics/metrics.go) 和 [默认上报周期](https://github.com/crowdsecurity/go-cs-bouncer/blob/v0.0.21/metrics.go)。常用的 6060 不是防火墙计数端点，防火墙单独的 Prometheus 监听默认关闭。使用与 cscli 相同的 RC 数据，限定上报类型，按当前注册时间过滤接收与采样记录，防止同名重建沿用旧数据。按组件、采样秒、指标、单位、来源、IP 类型去重，增量求和，封禁条目取最新快照，跨来源不去重。按小时归入上报所在桶，不从丢包推算攻击次数。

## 接入与运行

从 v0.273.0 起，`deploy/package.sh` 随包提供 `trading-platform-crowdsec.service` 和 `.timer`。`deploy/install.sh` 在服务正常激活后检测 `/var/lib/crowdsec/data/crowdsec.db`，有默认库就配置采集，重复安装会跳过正在运行且无变化的定时器。如已有其他组件占用相同目录或同名单元，保留现场并跳过采集。检测到原运行目录改作他用时，安装器会停止已确认归属的采集定时器。已有采集目录受保护，不能改作更新交接或业务数据目录。后装 CrowdSec 时重新执行平台安装命令即可。安装器不安装 CrowdSec，也不改动已有安全配置。停用采集或回退时请用本版或更新的安装器，它会在库或采集程序缺失时撤下单元并只清理本服务拥有的快照，保留其他文件。

`src/service/crowdsec-collector.ts` 在独立的 systemd 单元里每分钟读一次本机库。要求库、父目录、WAL 等由 root 管理，不接受链接。只读事务同时读取未吊销的防火墙组件、上报和非模拟的 `crowdsecurity/ssh-*` 告警，最多支持 16 个组件，每个组件最多检查 2,048 条候选上报。无网络权限，单次采集超时 12 秒。文件 `/run/trading-platform-crowdsec/stats.json` 属于 `root:trading-platform`，模式 `0640`。首次读取失败写无敏感信息的错误标记，之后失败保留已有快照。可在服务器上用 `journalctl -u trading-platform-crowdsec.service -n 20` 检查。

`src/service/crowdsec.ts` 校验文件和字段，`src/http-operations.ts` 通过 `src/service/main.ts` 绑定的只读视图响应 `GET /api/crowdsec`。接口不返回原始上报。前端 `web/src/CrowdSecPage.tsx` 在 `#/crowdsec` 按需加载，可选防火墙，首次默认展示最近拉取规则的组件，刷新后沿用选中编号，组件移除时提示重新选择。页面可见时每 30 秒刷新，图表可在数据包和流量间切换，按北京时间标注起止时刻。与原有运行状态页一样，不依赖业务模块开关。

上报通常每 15 分钟一次。近 24 小时的合计只包含仍在本机库中的已上报数据，灰柱表示该小时缺少对应指标。快照或规则拉取超过 3 分钟、防火墙上报超过 35 分钟时页面提示。SSH 告警统计此数据库内所有主机的非模拟告警，与防火墙选择无关。没有注册防火墙时仍能查看。

## 验证

`test/crowdsec.test.ts` 覆盖临时 SQLite、未合并的 WAL、异常样本、组件隔离和鉴权。浏览器测试覆盖桌面和手机、图表切换与断源。Ubuntu 的 `deploy/test-platform-systemd.sh` 在一次性环境中检查定时器自动启动、带 WAL 的只读采集、权限、同名冲突、拒绝链接、故障恢复和回退清理，无需连接实际交易服务器。
