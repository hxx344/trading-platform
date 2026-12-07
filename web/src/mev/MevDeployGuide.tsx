// MEV 以太坊主网节点与独立 Worker 部署指南（#/mev/deploy 及启用向导内嵌，docs/mev.md 第 3 节）。
// 仅含非敏感拓扑参数与一键复制命令，严禁收集或显示热钱包私钥与控制令牌。
import { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, Copy, RotateCcw } from 'lucide-react';
import type { MevSetupView, MevWorkerView } from '../../../src/mev/views.ts';
import {
  DEFAULT_GUIDE_PARAMS, DEFAULT_PUBLIC_RPC_PLACEHOLDER, NODE_HARDWARE_BASELINE,
  initialGuideParams, mainLinkCommand, opsCommands, rethStartCommand, workerInstallCommand,
  type DeployGuideParams, type DeployGuideTransport,
} from './mev-deploy-guide.ts';

interface CopyBlockProps {
  id: string;
  title: string;
  note?: string;
  code: string;
  copiedId: string | null;
  onCopy: (id: string, code: string) => void;
}

function CopyBlock({ id, title, note, code, copiedId, onCopy }: CopyBlockProps) {
  const done = copiedId === id;
  return <div className="mev-cmd">
    <div className="mev-cmd-head">
      <span className="mev-cmd-title">{title}</span>
      <button type="button" className="button secondary mev-copy-btn" onClick={() => onCopy(id, code)}>
        {done ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        {done ? '已复制' : '复制'}
      </button>
    </div>
    <pre className="mev-code-block">{code}</pre>
    {note ? <p className="vl-note">{note}</p> : null}
  </div>;
}

export interface MevDeployGuideProps {
  setup: MevSetupView;
  worker?: MevWorkerView | null;
  variant: 'page' | 'setup' | 'remote-offline';
  mode?: 'local' | 'remote';
}

export function MevDeployGuide({ setup, worker, variant, mode }: MevDeployGuideProps) {
  const [params, setParams] = useState<DeployGuideParams>(() => initialGuideParams(setup, worker));
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyWarning, setCopyWarning] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const setField = <K extends keyof DeployGuideParams>(key: K, value: DeployGuideParams[K]) => {
    setParams(current => ({ ...current, [key]: value }));
  };
  const switchTransport = (transport: DeployGuideTransport) => {
    setParams(current => ({
      ...current,
      transport,
      rpcUrl: transport === 'ipc'
        ? (current.rpcUrl === '' || current.rpcUrl.startsWith('https://') ? DEFAULT_GUIDE_PARAMS.rpcUrl : current.rpcUrl)
        : (current.rpcUrl === DEFAULT_GUIDE_PARAMS.rpcUrl ? '' : current.rpcUrl),
      wsUrl: transport === 'ipc'
        ? (current.wsUrl || DEFAULT_GUIDE_PARAMS.wsUrl)
        : (current.wsUrl === DEFAULT_GUIDE_PARAMS.wsUrl ? '' : current.wsUrl),
    }));
  };
  const copy = (id: string, text: string) => {
    setCopyWarning(null);
    const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
    if (!write) {
      setCopyWarning('当前浏览器环境不支持自动写入剪贴板，请直接选中命令复制。');
      return;
    }
    void write.call(navigator.clipboard, text).then(() => {
      setCopiedId(id);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedId(null), 2000);
    }, () => {
      setCopyWarning('无法写入剪贴板，请手动选中命令复制。');
    });
  };

  const rethCmd = rethStartCommand(params);
  const workerCmd = workerInstallCommand(params);
  const linkCmd = mainLinkCommand(params);
  const ops = opsCommands(params);
  const isRemote = mode === 'remote' || setup.remote;

  const content = <>
    <div className="mev-guide-grid" aria-label="节点架构与硬件基线">
      {NODE_HARDWARE_BASELINE.map(card => <div className="mev-guide-card" key={card.id}>
        <span>{card.title}</span>
        <strong>{card.value}</strong>
        <small>{card.detail}</small>
      </div>)}
    </div>

    <div className="mev-group">命令参数生成器（仅填非敏感参数，下面命令实时更新；绝不在此输入私钥或控制令牌）</div>
    <div className="vl-fields">
      <label className="vl-field">节点接入方式
        <select className="mev-select" aria-label="节点接入方式" value={params.transport} onChange={e => switchTransport(e.target.value as DeployGuideTransport)}>
          <option value="ipc">自建 Reth / Geth 本地 IPC（推荐，支持二期 Mempool 反跑）</option>
          <option value="rpc">外部专用 HTTPS 主网 RPC（节点同步前的过渡方案）</option>
        </select>
        <small>未来切到自建 Reth 节点时，补传 <code>--ipc-path</code> 重跑安装脚本即可无缝切换。</small>
      </label>
      <label className="vl-field">节点机 Tailscale IP 或域名
        <input type="text" autoComplete="off" spellCheck={false} value={params.workerHost} onChange={e => setField('workerHost', e.target.value)} placeholder="100.x.y.z" />
        <small>内网/Tailscale 地址自动生成 <code>http://</code>，公网域名自动生成 <code>https://</code>。</small>
      </label>
      <label className="vl-field">Worker 控制端口
        <input type="text" inputMode="numeric" autoComplete="off" spellCheck={false} value={params.workerPort} onChange={e => setField('workerPort', e.target.value)} placeholder="4735" />
        <small>默认 <code>4735</code>，只在 Tailscale/私网监听，不暴露公网。</small>
      </label>
      <label className="vl-field">节点标识（workerId，可选）
        <input type="text" autoComplete="off" spellCheck={false} value={params.workerId} onChange={e => setField('workerId', e.target.value)} placeholder="eth-node-01" />
        <small>显示在主平台顶栏与告警通知里，便于区分节点机。</small>
      </label>
      <label className="vl-field">利润收款冷钱包（owner）
        <input type="text" autoComplete="off" spellCheck={false} value={params.owner} onChange={e => setField('owner', e.target.value)} placeholder="0x…" />
        <small>套利净利直转这里，也是执行合约不可变 owner。</small>
      </label>
      <label className="vl-field">已有执行合约（executor，首次可留空）
        <input type="text" autoComplete="off" spellCheck={false} value={params.executor} onChange={e => setField('executor', e.target.value)} placeholder="留空则接入后在本页一键部署 V2 合约" />
        <small>首次部署主网 V2 合约留空即可，接入主平台后由节点机本地签名部署。</small>
      </label>
      {params.transport === 'ipc' ? <>
        <label className="vl-field">Reth / Geth IPC 路径
          <input type="text" autoComplete="off" spellCheck={false} value={params.ipcPath} onChange={e => setField('ipcPath', e.target.value)} placeholder="/var/lib/reth/reth.ipc" />
          <small>与 Reth 启动参数 <code>--ipcpath</code> 保持一致。</small>
        </label>
        <label className="vl-field">Reth 套接字所属系统组（可选）
          <input type="text" autoComplete="off" spellCheck={false} value={params.rethGroup} onChange={e => setField('rethGroup', e.target.value)} placeholder="reth" />
          <small>将 <code>mev-worker</code> 加入该组（<code>SupplementaryGroups</code>）以便读写 <code>reth.ipc</code>。</small>
        </label>
      </> : null}
      <label className="vl-field">{params.transport === 'ipc' ? '本机 HTTP RPC 备用地址' : '以太坊主网 HTTPS RPC 地址'}
        <input type="text" autoComplete="off" spellCheck={false} value={params.rpcUrl} onChange={e => setField('rpcUrl', e.target.value)} placeholder={params.transport === 'ipc' ? 'http://127.0.0.1:8545' : DEFAULT_PUBLIC_RPC_PLACEHOLDER} />
        <small>{params.transport === 'ipc' ? '用于健康核对与回退调用，默认本机 8545。' : '公共节点仅够观察，实盘需专用 HTTPS RPC 或自建 Reth。'}</small>
      </label>
      <label className="vl-field">可选 WebSocket 地址（实时订阅）
        <input type="text" autoComplete="off" spellCheck={false} value={params.wsUrl} onChange={e => setField('wsUrl', e.target.value)} placeholder={params.transport === 'ipc' ? 'ws://127.0.0.1:8546' : 'wss://<可选WSS地址>'} />
        <small>留空时按 IPC 或 HTTP 轮询工作。</small>
      </label>
    </div>
    <div className="vl-actions">
      <button type="button" className="button secondary" onClick={() => setParams(initialGuideParams(setup, worker))}><RotateCcw size={13} aria-hidden="true" />恢复默认参数</button>
      {copyWarning ? <span className="vl-note err" role="status">{copyWarning}</span> : null}
    </div>

    <ol className="mev-steps" aria-label="独立节点部署步骤">
      <li className="mev-step">
        <h3>准备两把钱包与 Tailscale 私网</h3>
        <p className="vl-note">新建一把专用热钱包（仅转入 <strong>0.05–0.2 ETH</strong> 以太坊主网 Gas，不放其他资产）；再准备一把冷钱包地址作不可变 <code>owner</code> 接收套利净利。将未来以太坊节点机与主平台加入同一 Tailscale 网络，确保主平台可访问节点机的 <code>{params.workerPort || '4735'}</code> 端口。</p>
      </li>

      <li className="mev-step">
        <h3>在节点机准备 Reth（minimal）+ Lighthouse（暂用外部 RPC 可跳过）</h3>
        <p className="vl-note">使用 Reth 2.5+ <code>--minimal</code> 模式配合 Lighthouse Checkpoint 同步，1TB NVMe 即可承接主网状态并开放 <code>eth,net,web3,debug,txpool</code>（二期本地 Mempool 反跑与 <code>eth_callBundle</code> 模拟依赖它们）。确保 <code>reth.ipc</code> 所在组对 <code>mev-worker</code> 可读写。</p>
        <details className="mev-guide-sub">
          <summary>展开 Reth minimal + Lighthouse 参考启动命令</summary>
          <CopyBlock id="reth" title="节点机：Reth minimal + Lighthouse 启动参考" code={rethCmd} copiedId={copiedId} onCopy={copy} />
        </details>
      </li>

      <li className="mev-step">
        <h3>在节点机一键安装并启动 MEV Worker</h3>
        <p className="vl-note">在节点机终端直接运行下面命令。脚本会交互提示输入热钱包私钥（不回显）与控制令牌（<strong>留空自动生成 64 位随机令牌并仅显示一次</strong>），写入 <code>/etc/mev-worker/secrets.json</code>（<code>root:root 0600</code>），由 systemd <code>LoadCredential</code> 注入内存；若未安装 Node.js 24.15+ 会自动下载校验，启动后自动探活 <code>/healthz</code>。</p>
        <CopyBlock id="worker" title="节点机：安装并启动 trading-platform-mev-worker" code={workerCmd} copiedId={copiedId} onCopy={copy}
          note="自动化部署也支持加 --key-stdin 从标准输入传两行（第 1 行私钥，第 2 行控制令牌或空行）。" />
      </li>

      <li className="mev-step">
        <h3>在主平台绑定远端节点（主平台零私钥）</h3>
        <p className="vl-note">复制第 3 步生成的控制令牌，在主平台服务器执行下面命令并按提示粘贴令牌（不回显）。主平台只在密钥文件保存控制令牌，绝不落盘任何热钱包私钥；执行后会自动做配置检查并重启服务。</p>
        <CopyBlock id="link" title="主平台：绑定远端 MEV Worker" code={linkCmd} copiedId={copiedId} onCopy={copy}
          note="若之前曾在本页录入过本机热钱包，建议先在「设置」移除本地热钱包再切远端模式。" />
      </li>

      <li className="mev-step">
        <h3>在本页部署 V2 合约、核对观察模式并开启实盘</h3>
        <p className="vl-note">刷新「MEV 套利」页确认顶栏显示「远端 · 在线」：若第 3 步未传 <code>--executor</code>，确认热钱包 Gas 到账后直接点「部署执行合约」（由远端 Worker 在节点机本地签名广播）；上链自动进入观察模式后，在「概览」核对合约 5 项不可变量通过、主网区块无滞后与 PBS Builder 健康状态，按需在「设置」开启 MEV-Share / Mempool 反跑与长尾发现，再确认开启实盘。</p>
      </li>
    </ol>

    <details className="mev-guide-sub mev-guide-ops">
      <summary>日常运维速查：增量升级、轮换控制令牌、日志排障、主网合约校对与卸载</summary>
      <div className="mev-guide-ops-body">
        <CopyBlock id="upgrade" title="节点机：增量幂等升级（与主平台无关版本更新自动跳过）" code={ops.upgrade} copiedId={copiedId} onCopy={copy} />
        <CopyBlock id="rotate" title="双端：轮换控制令牌（不动节点机热钱包私钥）" code={ops.rotateToken} copiedId={copiedId} onCopy={copy} />
        <CopyBlock id="status" title="节点机：服务状态、最近日志与健康探活" code={ops.status} copiedId={copiedId} onCopy={copy} />
        <CopyBlock id="fork-check" title="节点机：主网 18 个核心 DEX / Curve NG 地址只读核验" code={ops.forkCheck} copiedId={copiedId} onCopy={copy} />
        <CopyBlock id="uninstall" title="解绑远端节点、卸载 Worker 与紧急停用合约" code={ops.unbindAndUninstall} copiedId={copiedId} onCopy={copy}
          note="如已部署主网执行合约需要彻底停用热钱包权限，由冷钱包 owner 在链上调用 setOperator(address(0))。" />
      </div>
    </details>
  </>;

  if (variant === 'setup') {
    return <section className="panel" aria-label="远端以太坊节点接入推荐">
      <div className="panel-heading">
        <h2>推荐生产架构：独立节点 Worker（主平台零私钥）</h2>
        <span className="muted">未来接入自建 Reth + Lighthouse 节点</span>
      </div>
      <p className="vl-note">生产环境建议在以太坊全节点机上独立安装 <code>install-mev-worker.sh</code> 保管热钱包私钥并本地走 <code>reth.ipc</code>，再在主平台执行 <code>sudo bash install.sh --set-mev-remote</code> 接入，本页即可自动切换为纯观察与策略调度台。</p>
      <details className="mev-guide-disclosure">
        <summary><BookOpen size={14} aria-hidden="true" />展开完整节点与 Worker 部署指南（含 Reth + Lighthouse 参考配置与一键复制命令）</summary>
        <div className="mev-guide-body">{content}</div>
      </details>
    </section>;
  }

  if (variant === 'remote-offline') {
    return <details className="panel mev-guide-disclosure" open>
      <summary><BookOpen size={14} aria-hidden="true" />远端节点 Worker 部署与排查指南（已预填当前节点参数）</summary>
      <div className="mev-guide-body">{content}</div>
    </details>;
  }

  return <section className="panel" aria-label="以太坊主网节点与 Worker 部署指南">
    <div className="panel-heading">
      <h2>以太坊主网节点与独立 Worker 部署指南</h2>
      <span className="muted">{isRemote ? `当前已接入远端节点（${setup.workerId ?? setup.rpcHost ?? 'remote'}）` : '当前为本机单机模式 · 随时可迁移至独立 Reth 节点机'}</span>
    </div>
    <p className="vl-note">
      {isRemote
        ? '当前主平台已处于远端观察与策略调度模式（零私钥）。下方可直接生成节点机增量升级、切换本地 Reth IPC、轮换控制令牌与排障卸载命令。'
        : '本机模式适合先观察联调；未来自建 Reth + Lighthouse 独服就绪后，按下方 5 步在节点机安装 Worker 并在主平台执行 --set-mev-remote，即可把私钥、模拟与发单全部迁往节点机。'}
    </p>
    {content}
  </section>;
}
