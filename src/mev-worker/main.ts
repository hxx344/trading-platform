// 独立以太坊主网 MEV Worker 常驻服务入口（部署在未来 Reth+Lighthouse 节点机，零外部运行时依赖）。
// 用法：
//   node src/mev-worker/main.ts --config /etc/mev-worker/config.json [--secrets /etc/mev-worker/secrets.json] [--check-config]
import { parseArgs } from 'node:util';
import { addressOf } from '../mev/codec.ts';
import { sanitizeEndpointLabel } from '../eth/endpoints.ts';
import { loadWorkerFiles } from './config.ts';
import { createMevWorkerServer } from './server.ts';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: '/etc/mev-worker/config.json' },
      secrets: { type: 'string' },
      'check-config': { type: 'boolean', default: false },
    },
  });

  const { config, secrets } = loadWorkerFiles(values.config, values.secrets);
  const operator = addressOf(secrets.privateKey);
  const nodeDesc = config.ipcPath ? `IPC ${config.ipcPath}` : config.rpcUrl ? sanitizeEndpointLabel(config.rpcUrl) : '未配置';
  const summary = `ETH MEV Worker（监听 ${config.listenHost}:${config.listenPort}，热钱包 ${operator.slice(0, 6)}…${operator.slice(-4)}，收款 ${config.owner.slice(0, 6)}…${config.owner.slice(-4)}，节点 ${nodeDesc}${config.executor ? `，合约 ${config.executor.slice(0, 6)}…${config.executor.slice(-4)}` : '，待部署合约'}）`;

  if (values['check-config']) {
    process.stdout.write(`配置有效：${summary}\n`);
    return;
  }

  const worker = createMevWorkerServer({ config, secrets });
  let exiting = false;
  const shutdown = (sig: string) => {
    if (exiting) return;
    exiting = true;
    process.stderr.write(`mev-worker: 收到 ${sig}，正在安全停止...\n`);
    void worker.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  const bound = await worker.start();
  process.stderr.write(`mev-worker: 已启动 ${summary}（实际监听 ${bound.host}:${bound.port}）\n`);
}

if (import.meta.main) {
  main().catch(err => {
    process.stderr.write(`mev-worker 启动失败：${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
