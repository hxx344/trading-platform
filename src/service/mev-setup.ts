// 开启、修改或关闭 MEV 套利模块（docs/mev.md），由 install.sh（--set-mev / --set-mev-remote / --unset-mev）以 root 运行。
// 支持：
// 1) --remote --worker-url <url> [--worker-id <id>]：标准输入 1 行 controlToken（空行沿用已保存值），主平台零私钥；
// 2) --executor <地址> --owner <地址>：标准输入 3 行 rpcUrl / sendRpcUrl / privateKey（本机托管模式）；
// 3) --off：移除 config.json 与 secrets.json 里的 mev。
import { parseArgs } from 'node:util';
import { addressOf } from '../mev/codec.ts';
import { loadServiceSecrets, parseServiceConfig } from './config.ts';
import { fileText, readExisting, writeBoth } from './import-workbench.ts';
import { parseMevConfig, parseMevSecrets, isRemoteMevConfig, isRemoteMevSecrets } from './mev-config.ts';

type Json = Record<string, unknown>;
export type MevChange =
  | { mode: 'remote'; url: string; workerId?: string; controlToken: string | null }
  | { mode?: 'local'; executor: string; owner: string; rpcUrl: string | null; sendRpcUrl: string | null | 'none'; privateKey: string | null }
  | 'off';
export interface MevPlan { config: Json; secrets: Json; changed: boolean; summary: string }

const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const hostOf = (url: string): string => new URL(url).host;

export function planMev(existing: { config: Json; secrets: Json }, change: MevChange): MevPlan {
  const config = { ...existing.config }, secrets = { ...existing.secrets };
  if (change === 'off') {
    delete config.mev; delete secrets.mev;
    return { config, secrets, changed: Object.hasOwn(existing.config, 'mev') || Object.hasOwn(existing.secrets, 'mev'), summary: 'MEV 套利已关闭' };
  }

  const stored = isRecord(existing.secrets.mev) ? existing.secrets.mev : {};
  if (change.mode === 'remote') {
    const token = change.controlToken ?? (typeof stored.controlToken === 'string' ? stored.controlToken : undefined);
    if (!token) throw new Error('还没有保存过控制令牌：第一次接入远端节点须通过标准输入提供 controlToken');
    const mev = parseMevConfig({ mode: 'remote', url: change.url, ...(change.workerId ? { workerId: change.workerId } : {}) });
    const parsed = parseMevSecrets({ mev: { controlToken: token } })!;
    config.mev = mev;
    secrets.mev = parsed;
    loadServiceSecrets(parseServiceConfig(config), () => fileText(secrets));
    const tag = isRemoteMevConfig(mev) && mev.workerId ? `（${mev.workerId}）` : '';
    return {
      config, secrets,
      changed: !same(existing.config.mev, config.mev) || !same(existing.secrets.mev, secrets.mev),
      summary: `MEV 套利（以太坊主网远端节点${tag}）：控制地址 ${hostOf(change.url)}（主平台零私钥）`,
    };
  }

  const rpcUrl = change.rpcUrl ?? stored.rpcUrl, privateKey = change.privateKey ?? stored.privateKey;
  const sendRpcUrl = change.sendRpcUrl === 'none' ? undefined : change.sendRpcUrl ?? stored.sendRpcUrl;
  if (rpcUrl === undefined) throw new Error('还没有保存过节点地址：第一次开启须给出以太坊主网节点的 https 地址');
  if (privateKey === undefined) throw new Error('还没有保存过热钱包私钥：第一次开启须给出专用热钱包的私钥');
  const mev = parseMevConfig({ executor: change.executor, owner: change.owner });
  const parsed = parseMevSecrets({ mev: { rpcUrl, privateKey, ...(sendRpcUrl === undefined ? {} : { sendRpcUrl }) } })!;
  config.mev = mev;
  secrets.mev = parsed;
  loadServiceSecrets(parseServiceConfig(config), () => fileText(secrets));
  if (isRemoteMevConfig(mev) || isRemoteMevSecrets(parsed)) throw new Error('内部状态不一致');
  const send = parsed.sendRpcUrl ? `，发送走 ${hostOf(parsed.sendRpcUrl)}` : '';
  return {
    config, secrets,
    changed: !same(existing.config.mev, config.mev) || !same(existing.secrets.mev, secrets.mev),
    summary: `MEV 套利（以太坊主网）：执行合约 ${mev.executor}，利润收款 ${mev.owner}，热钱包 ${addressOf(parsed.privateKey)}，节点 ${hostOf(parsed.rpcUrl)}${send}`,
  };
}

export function parseSetupInput(text: string): { rpcUrl: string | null; sendRpcUrl: string | null | 'none'; privateKey: string | null } {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).map(line => line.trim());
  if (lines.length > 3) throw new Error('标准输入须为三行：节点地址、发送用节点地址、热钱包私钥');
  const [rpcUrl = '', sendRpcUrl = '', privateKey = ''] = lines;
  return {
    rpcUrl: rpcUrl || null,
    sendRpcUrl: sendRpcUrl === '-' ? 'none' : sendRpcUrl || null,
    privateKey: privateKey ? (privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`) : null,
  };
}

export function parseRemoteTokenInput(text: string): string | null {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).map(line => line.trim());
  if (lines.length > 1) throw new Error('远端模式标准输入只接受一行 controlToken');
  return lines[0] ? lines[0] : null;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      remote: { type: 'boolean' },
      'worker-url': { type: 'string' },
      'worker-id': { type: 'string' },
      executor: { type: 'string' },
      owner: { type: 'string' },
      off: { type: 'boolean' },
    },
  });
  const { configFile, secretsFile, existing } = readExisting(values.config ?? '');
  if (!existing) throw new Error('尚无 config.json，先执行一次 sudo bash install.sh 完成安装');
  let change: MevChange;
  if (values.off) {
    if (values.executor !== undefined || values.owner !== undefined || values.remote || values['worker-url'] !== undefined) {
      throw new Error('--off 不与其他选项同用');
    }
    change = 'off';
  } else if (values.remote) {
    if (!values['worker-url']) throw new Error('--remote 需要指定 --worker-url');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    change = {
      mode: 'remote',
      url: values['worker-url'],
      ...(values['worker-id'] ? { workerId: values['worker-id'] } : {}),
      controlToken: parseRemoteTokenInput(Buffer.concat(chunks).toString('utf8')),
    };
  } else {
    if (values.executor === undefined || values.owner === undefined) throw new Error('需要 --executor 与 --owner，或 --remote --worker-url，或 --off');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    change = { executor: values.executor, owner: values.owner, ...parseSetupInput(Buffer.concat(chunks).toString('utf8')) };
  }
  const plan = planMev(existing, change);
  if (!plan.changed) {
    process.stdout.write(change === 'off' ? 'MEV 套利本来就没有开启，配置未改动\n' : `${plan.summary}；与现有配置相同，未改动\n`);
    return;
  }
  writeBoth(secretsFile, fileText(plan.secrets), configFile, fileText(plan.config));
  process.stdout.write(`${plan.summary}\n`);
  if (change !== 'off') process.stdout.write('模块启动后是观察模式；核对页面「MEV 套利」里的合约核对结果与热钱包余额后，在页面上开始实盘。\n');
}

if (import.meta.main) main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
