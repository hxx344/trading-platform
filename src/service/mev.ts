// MEV 套利模块接进执行服务（docs/mev.md）。模块总是加载：热钱包、收款地址与节点由页面录入（存数据目录的
// mev-wallet.json，执行合约由热钱包自己部署，见 src/mev/setup.ts），或沿用运维文件里的 `mev`（--set-mev 写入，
// 此时页面不能改）。模块自行保存交易库、停止补记和页面钱包，打不开库或节点不通都不影响执行服务本身；
// 引擎启动后是观察模式，实盘只能从页面开始，重启后回到观察模式。
import { join } from 'node:path';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { UUID, text } from '../contracts.ts';
import { domainRequest, openDomainRequestJournal, preflightRefusal, type DomainRequestEditor } from './domain-request-journal.ts';
import { mevStopReceipts } from './mev-stop-receipts.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import { ETH_CHAIN_ID } from '../mev/chain.ts';
import { AbiReader, addressOf, isAddress, lower, quantity, selector } from '../mev/codec.ts';
import { createMevEngine, expectedRuntimeCode, MevError, type MevEngine, type MevEngineOptions } from '../mev/engine.ts';
import { SettingsError, weiToEth } from '../mev/risk.ts';
import { createRpc, RpcError, type FetchLike, type RpcClient } from '../mev/rpc.ts';
import { cleanWalletTemps, contractAddress, DEFAULT_RPC_URL, ensureBuilderIdentityKey, parseRpcUrl, parseSetup, planDeployment, readKnown, readWallet, REDEPLOY_AFTER_MS, removeWallet, rpcHost, signDeployment, validDeploymentCheck, validDeploymentSend, validPendingDeploy, WALLET_FILE, writeKnown, writeWallet, type DeploymentCheck, type DeploymentSendEvidence, type MevWallet, type PendingDeploy } from '../mev/setup.ts';
import { MEV_FILE, openMevStore } from '../mev/store.ts';
import type { MevSetupView } from '../mev/views.ts';
import { createIpcRpc } from '../eth/node-stream.ts';
import { isRemoteMevConfig, isRemoteMevSecrets, type MevLocalConfig, type MevLocalSecrets, type MevSecrets, type MevServiceConfig } from './mev-config.ts';
import { openRemoteMev } from './mev-remote.ts';

/** 离线测试与远端 Worker 可注入传输、时钟、节点实时流和身份参数。 */
export interface MevOptions {
  fetchImpl?: FetchLike;
  openGate?: import('../shared/loss-gate-lease.ts').LossGateOpenGate;
  gateSnapshot?: () => import('../shared/loss-gate-lease.ts').LossGatePush;
  onGateChange?: (listener: (push: import('../shared/loss-gate-lease.ts').LossGatePush) => void) => void;
  now?: () => number;
  pollMs?: number;
  sign?: MevEngineOptions['sign'];
  wsUrl?: string;
  ipcPath?: string;
  mevShareSseUrl?: string;
  mevShareRelayUrl?: string;
  workerMode?: 'local' | 'remote';
  workerId?: string | null;
  instanceId?: string;
}
/** 独立 Worker 未预先指定执行合约时的内存凭据入口（私钥绝不落盘到 dataDir，仅持久化非敏感部署状态）。 */
export interface MevWorkerPendingSource {
  owner: string;
  privateKey: string;
  rpcUrl?: string;
  sendRpcUrl?: string;
  wsUrl?: string;
  ipcPath?: string;
}

/** 运维文件里的 `mev`（两处都有才算）与本服务其他用途的钱包地址（热钱包必须专用）。 */
export interface MevSource {
  config?: MevServiceConfig | undefined;
  secrets?: MevSecrets | undefined;
  workerPending?: MevWorkerPendingSource | undefined;
  others?: readonly string[] | (() => readonly string[]);
}
interface Hooks { log: (line: string) => void; notify: (key: string, text: string) => unknown }
interface LoopContext { stopped(): boolean; pause(ms: number): Promise<void> }

export interface MevViews {
  state(): unknown;
  overviewStatus?(): unknown;
  settings(body: unknown): unknown | Promise<unknown>;
  start(body: unknown, subject?: string): Promise<unknown>;
  stop(body?: unknown, subject?: string): unknown | Promise<unknown>;
  tokens(body: unknown): Promise<unknown>;
  setup(body: unknown): Promise<unknown>;
  deploy(body: unknown, subject?: string): Promise<unknown>;
  tradeRequestStatus?(operation: string, requestId: string, subject: string): TradeRequestResolution | Promise<TradeRequestResolution>;
  reset(body: unknown): unknown;
  rpc(body: unknown): unknown;
  failure(error: unknown): { status: number; body: { code: string; message: string }; internal: boolean };
}
export interface MevManager { views: MevViews; loop(context: LoopContext): Promise<void>; shutdown(): void; engine(): MevEngine | null; operatorAddress(): string | null; gateStatus?(): import('./loss-breaker.ts').LossGateLinkStatus }

/** 未就绪时多久读一次热钱包的余额与部署结果。 */
export const SETUP_POLL_MS = 3_000;
/** 链上 nonce 已越过部署交易、合约地址上却没有预期代码，连续这么多轮才判定部署没成（容忍落后的节点）。 */
export const DEPLOY_MISSING_LIMIT = 3;
/** 录入钱包后往回找多少个 nonce，看这个钱包是否已经为同一个收款地址部署过合约。 */
export const ADOPT_SCAN = 16;
/** 扫描时每批查几个地址（每个地址两个调用）：公共节点与部分服务商的批量上限很小。 */
export const ADOPT_BATCH = 4;

const short = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
const record = (body: unknown): Record<string, unknown> => body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
const deploymentIndex = (operator: string, nonce: number): string => `mev-deployment:${operator}:${nonce}`;
const HASH = /^0x[0-9a-f]{64}$/i;
const explicitlyRejected = (error: RpcError): boolean => error.code === -32601 || error.code === -32602
  || /^(?:insufficient funds|intrinsic gas too low|invalid sender|max fee per gas less than block base fee)\b/i.test(error.message);

const WORKER_DEPLOY_FILE = 'mev-worker-deploy.json';

interface WorkerDeployState {
  operator: string;
  owner: string;
  executor?: string;
  deploy?: PendingDeploy;
  stagedDeploy?: PendingDeploy;
  deploymentSend?: DeploymentSendEvidence;
  deploymentChecks?: DeploymentCheck[];
}

function cleanWorkerDeployTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name.startsWith(`${WORKER_DEPLOY_FILE}.tmp.`) || (name.startsWith(`${WORKER_DEPLOY_FILE}.`) && name.endsWith('.tmp'))) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

function readWorkerDeployState(dir: string, operator: string, owner: string): Partial<WorkerDeployState> {
  const file = join(dir, WORKER_DEPLOY_FILE);
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`${WORKER_DEPLOY_FILE} 不是有效的 JSON`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${WORKER_DEPLOY_FILE} 的内容无效`);
  const raw = parsed as Record<string, unknown>;
  if (!isAddress(raw.operator) || !isAddress(raw.owner)) throw new Error(`${WORKER_DEPLOY_FILE} 的账户字段无效`);
  if (lower(raw.operator) !== lower(operator) || lower(raw.owner) !== lower(owner)) return {};
  if (raw.executor !== undefined && !isAddress(raw.executor)) throw new Error(`${WORKER_DEPLOY_FILE} 的 executor 字段无效`);
  if (raw.deploy !== undefined && !validPendingDeploy(raw.deploy)) throw new Error(`${WORKER_DEPLOY_FILE} 的 deploy 字段无效`);
  if (raw.stagedDeploy !== undefined && !validPendingDeploy(raw.stagedDeploy)) throw new Error(`${WORKER_DEPLOY_FILE} 的 stagedDeploy 字段无效`);
  if (raw.deploymentSend !== undefined && !validDeploymentSend(raw.deploymentSend)) throw new Error(`${WORKER_DEPLOY_FILE} 的 deploymentSend 字段无效`);
  if (raw.deploymentChecks !== undefined && (!Array.isArray(raw.deploymentChecks) || !raw.deploymentChecks.every(validDeploymentCheck))) {
    throw new Error(`${WORKER_DEPLOY_FILE} 的 deploymentChecks 字段无效`);
  }
  return {
    ...(raw.executor !== undefined ? { executor: lower(raw.executor) } : {}),
    ...(raw.deploy !== undefined ? { deploy: raw.deploy } : {}),
    ...(raw.stagedDeploy !== undefined ? { stagedDeploy: raw.stagedDeploy } : {}),
    ...(raw.deploymentSend !== undefined ? { deploymentSend: raw.deploymentSend } : {}),
    ...(raw.deploymentChecks !== undefined ? { deploymentChecks: raw.deploymentChecks } : {}),
  };
}

function writeWorkerDeployState(dir: string, wallet: MevWallet): void {
  const file = join(dir, WORKER_DEPLOY_FILE);
  const tmp = `${file}.tmp.${randomUUID()}`;
  const state: WorkerDeployState = {
    operator: addressOf(wallet.privateKey),
    owner: wallet.owner,
    ...(wallet.executor ? { executor: wallet.executor } : {}),
    ...(wallet.deploy ? { deploy: wallet.deploy } : {}),
    ...(wallet.stagedDeploy ? { stagedDeploy: wallet.stagedDeploy } : {}),
    ...(wallet.deploymentSend ? { deploymentSend: wallet.deploymentSend } : {}),
    ...(wallet.deploymentChecks?.length ? { deploymentChecks: wallet.deploymentChecks } : {}),
  };
  const content = `${JSON.stringify(state, null, 2)}\n`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function openMev(source: MevSource, dir: string, options: MevOptions, hooks: Hooks): MevManager {
  // 目标生产形态：主平台只做观察与策略调度，全部链上模拟/签名/发单委托给远端节点机上的 mev-worker（主平台零私钥）
  if (isRemoteMevConfig(source.config) && isRemoteMevSecrets(source.secrets)) {
    return openRemoteMev({
      config: source.config,
      secrets: source.secrets,
      fetchImpl: options.fetchImpl,
      now: options.now,
      pollMs: options.pollMs,
      gateSnapshot: options.gateSnapshot,
      onGateChange: options.onGateChange,
      log: hooks.log,
      notify: hooks.notify,
    });
  }

  const now = options.now ?? Date.now;
  const resolveOthers = (): readonly string[] => (typeof source.others === 'function' ? source.others() : (source.others ?? []));
  const managed: { config: MevLocalConfig; secrets: MevLocalSecrets } | null =
    source.config && source.secrets && !isRemoteMevConfig(source.config) && !isRemoteMevSecrets(source.secrets)
      ? { config: source.config, secrets: source.secrets }
      : null;
  const workerPending = !managed ? (source.workerPending ?? null) : null;
  const say = (key: string, text: string) => { try { hooks.notify(key, text); } catch { /* 通知失败不影响模块 */ } };

  let wallet: MevWallet | null = null, error: string | null = null;
  cleanWalletTemps(dir);
  cleanWorkerDeployTemps(dir);
  if (workerPending) {
    // L211：独立 Worker 私钥仅由 LoadCredential 内存持有，绝不写入 dataDir/mev-wallet.json；
    // 节点配置（rpcUrl/sendRpcUrl/wsUrl/ipcPath）每次重启均以 /etc/mev-worker/config.json 为准。
    let persisted: Partial<WorkerDeployState> = {};
    try { persisted = readWorkerDeployState(dir, addressOf(workerPending.privateKey), workerPending.owner); }
    catch (cause) { error = `读取 Worker 部署状态失败：${errorText(cause)}`; hooks.log(`mev: ${error}`); }
    wallet = {
      privateKey: workerPending.privateKey,
      owner: workerPending.owner,
      ...(workerPending.rpcUrl ? { rpcUrl: workerPending.rpcUrl } : {}),
      ...(workerPending.wsUrl ? { wsUrl: workerPending.wsUrl } : {}),
      ...(workerPending.ipcPath ? { ipcPath: workerPending.ipcPath } : {}),
      ...persisted,
    };
  } else if (!managed) {
    try { wallet = readWallet(dir); } catch (cause) { error = errorText(cause); hooks.log(`mev: ${error}，模块等待在页面重新录入`); }
  }
  // 专用钱包的检查在录入时做过；之后新增的账户若与热钱包相同，这里不再采用它。
  if (wallet && resolveOthers().some(address => address.toLowerCase() === addressOf(wallet!.privateKey))) {
    wallet = null; error = '已录入的热钱包与本平台的某个账户共用同一个钱包，未采用；请录入一个专用的热钱包';
    hooks.log(`mev: ${error}`);
  }

  // 每换一次钱包或节点就是新的一代：旧一代的节点请求被中止，引擎循环在下一轮退出并关库。
  let generation = 0, abort = new AbortController(), rpc: RpcClient | null = null, sendRpc: RpcClient | null = null;
  let engine: MevEngine | null = null, shut = false, busy = false;
  let chain: { eth: number; nonce: number; checkedAt: number } | null = null, rpcError: string | null = null;
  // scannedAt：上一次完整扫描「这个钱包是否已部署过」时的链上 nonce；nonce 变了就重扫。
  let missing = 0, scannedAt: number | null = null;

  const requestFile = join(dir, MEV_FILE);
  let requestDb: DatabaseSync | undefined, deploymentRequests: ReturnType<typeof openDomainRequestJournal> | undefined;
  let requestsUnavailable = false;
  function requestStore() {
    if (shut) throw new MevError(503, 'stopping', '服务正在停止');
    if (deploymentRequests) return deploymentRequests;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(requestFile);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE;');
      deploymentRequests = openDomainRequestJournal(db);
      requestDb = db;
      requestsUnavailable = false;
      return deploymentRequests;
    } catch (cause) {
      requestsUnavailable = true;
      db?.close();
      throw cause;
    }
  }
  if (existsSync(requestFile)) {
    try { requestStore(); }
    catch { /* requestStore records the unavailable authority. */ }
  }

  function projectDeployment(proof: Record<string, unknown>, current: MevWallet, check: DeploymentCheck) {
    if (proof.nonce !== check.nonce || proof.address !== contractAddress(addressOf(current.privateKey), check.nonce)) return undefined;
    const hash = String(proof.hash);
    return {
      ...proof,
      contractStatus: proof.owner === check.owner ? check.contractStatus : 'nonce-spent',
      transactionStatus: check.outcomes[hash] ?? 'unknown',
    };
  }

  function saveDeploymentCheck(current: MevWallet, check: DeploymentCheck): boolean {
    if (!deploymentRequests) return !requestsUnavailable;
    try {
      deploymentRequests.revise(deploymentIndex(addressOf(current.privateKey), check.nonce), (operation, value) =>
        operation === 'deploy' ? projectDeployment(record(value), current, check) : undefined);
      return true;
    } catch (cause) { hooks.log(`mev: 部署回执未能更新：${errorText(cause)}`); return false; }
  }

  async function reconcileDeployments(client: RpcClient, current: MevWallet, target: string,
    contractStatus: DeploymentCheck['contractStatus']): Promise<DeploymentCheck> {
    const nonce = current.deploy!.nonce, operator = addressOf(current.privateKey);
    const index = deploymentIndex(operator, nonce), outcomes: DeploymentCheck['outcomes'] = {};
    try {
      const hashes = [...new Set((deploymentRequests?.values(index) ?? []).map(value => record(value).hash)
        .filter((hash): hash is string => typeof hash === 'string' && HASH.test(hash)))].slice(-ADOPT_SCAN);
      if (hashes.length) {
        try {
          const replies = await client.batch(hashes.map(hash => ({ method: 'eth_getTransactionReceipt', params: [hash] })));
          const receipts = replies.flatMap<{ hash: string; value: Record<string, unknown>; status: DeploymentCheck['outcomes'][string] }>((reply, i) => {
            if (!reply.ok) return [];
            const value = record(reply.result), hash = hashes[i]!;
            if (String(value.transactionHash).toLowerCase() !== hash || String(value.from).toLowerCase() !== operator || value.to !== null
              || typeof value.blockNumber !== 'string' || !/^0x[0-9a-f]+$/i.test(value.blockNumber) || !HASH.test(String(value.blockHash))) return [];
            if (value.status === '0x1' && String(value.contractAddress).toLowerCase() === target) return [{ hash, value, status: 'mined-success' as const }];
            if (value.status === '0x0' && value.contractAddress === null) return [{ hash, value, status: 'mined-reverted' as const }];
            return [];
          });
          const canonical = await client.batch(receipts.map(({ value }) => ({ method: 'eth_getBlockByNumber', params: [value.blockNumber, false] })));
          for (const [i, receipt] of receipts.entries()) {
            const block = canonical[i]!;
            if (block.ok && record(block.result).hash === receipt.value.blockHash) outcomes[receipt.hash] = receipt.status;
          }
        } catch (cause) { hooks.log(`mev: 原部署哈希暂无法核对：${errorText(cause)}`); }
      }
    } catch (cause) { hooks.log(`mev: 部署原号暂无法读取：${errorText(cause)}`); }
    return { nonce, owner: current.owner, contractStatus, outcomes };
  }

  function preserveDeploymentCheck(current: MevWallet, check: DeploymentCheck): MevWallet {
    if (saveDeploymentCheck(current, check)) return current;
    const previous = current.deploymentChecks?.filter(old => old.nonce !== check.nonce) ?? [];
    return { ...current, deploymentChecks: [...previous, check] };
  }

  const transport = () => ({ ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), signal: abort.signal });
  function connect(): void {
    abort.abort(); abort = new AbortController(); generation += 1;
    engine?.quiesce(); engine = null;
    chain = null; rpcError = null; missing = 0; scannedAt = null;
    if (managed) {
      const ipc = options.ipcPath ?? managed.config.ipcPath;
      rpc = ipc ? createIpcRpc({ ipcPath: ipc, signal: abort.signal }) : createRpc({ url: managed.secrets.rpcUrl, ...transport() });
      sendRpc = managed.secrets.sendRpcUrl ? createRpc({ url: managed.secrets.sendRpcUrl, ...transport() }) : rpc;
    } else if (workerPending && wallet) {
      const ipc = options.ipcPath ?? workerPending.ipcPath;
      rpc = ipc ? createIpcRpc({ ipcPath: ipc, signal: abort.signal }) : createRpc({ url: workerPending.rpcUrl ?? DEFAULT_RPC_URL, ...transport() });
      sendRpc = workerPending.sendRpcUrl ? createRpc({ url: workerPending.sendRpcUrl, ...transport() }) : rpc;
    } else if (wallet) {
      const ipc = options.ipcPath ?? wallet.ipcPath;
      rpc = sendRpc = ipc ? createIpcRpc({ ipcPath: ipc, signal: abort.signal }) : createRpc({ url: wallet.rpcUrl ?? DEFAULT_RPC_URL, ...transport() });
    }
    else rpc = sendRpc = null;
  }
  connect();

  const identity = (): { executor: string; owner: string; privateKey: string } | null =>
    managed ? { executor: managed.config.executor, owner: managed.config.owner, privateKey: managed.secrets.privateKey }
      : wallet?.executor ? { executor: wallet.executor, owner: wallet.owner, privateKey: wallet.privateKey } : null;
  const operator = (): string | null => managed ? addressOf(managed.secrets.privateKey) : wallet ? addressOf(wallet.privateKey) : null;

  function setupView(): MevSetupView {
    const url = managed ? managed.secrets.rpcUrl : workerPending ? workerPending.rpcUrl ?? null : wallet ? wallet.rpcUrl ?? DEFAULT_RPC_URL : null;
    const address = operator();
    const deploy = !managed && wallet?.deploy && address ? { hash: wallet.deploy.hash, nonce: wallet.deploy.nonce, at: wallet.deploy.at, address: contractAddress(address, wallet.deploy.nonce) } : null;
    return {
      stage: identity() ? 'ready' : !wallet ? 'none' : deploy ? 'deploying' : 'wallet',
      managed: Boolean(managed || workerPending), operator: address, owner: managed ? managed.config.owner : wallet?.owner ?? null,
      rpcHost: url ? rpcHost(url) : (workerPending?.ipcPath ? 'local-ipc' : null),
      defaultRpc: !managed && !workerPending && !!wallet && wallet.rpcUrl === undefined,
      wallet: chain, rpcError, deploy, error, checkedAt: now(),
    };
  }

  const pageWallet = (): MevWallet => {
    if (managed) throw new MevError(409, 'managed', '热钱包与节点由服务器上的配置文件管理（install.sh --set-mev），不能在页面修改');
    if (!wallet) throw new MevError(409, 'not_setup', '还没有录入热钱包');
    return wallet;
  };
  const notLive = (): void => { if (engine?.isLive()) throw new MevError(409, 'live', '实盘进行中，先停止实盘'); };
  const save = (next: MevWallet | null): void => {
    if (workerPending) {
      if (!next) throw new MevError(409, 'managed', '独立 Worker 热钱包由节点机 LoadCredential 托管，不可移除');
      try { writeWorkerDeployState(dir, next); } catch (cause) { throw new MevError(500, 'storage', errorText(cause)); }
      wallet = next;
      return;
    }
    try { if (next) writeWallet(dir, next); else removeWallet(dir); } catch (cause) { throw new MevError(500, 'storage', errorText(cause)); }
    wallet = next;
  };
  const confirmed = (body: unknown, current: MevWallet): void => {
    if (record(body).confirm !== addressOf(current.privateKey)) throw new MevError(400, 'confirm_required', '须带上热钱包地址确认');
  };

  function adopt(current: MevWallet, executor: string, how: string): void {
    const address = addressOf(current.privateKey);
    const { deploy: _finished, ...rest } = current;
    save({ ...rest, executor });
    error = null;
    hooks.log(`mev: ${how} ${executor}`);
    say(`mev:deployed:${executor}`, `【MEV 套利】执行合约${how} ${executor}，热钱包 ${address}，利润收款地址 ${current.owner}。现在是观察模式，实盘须在页面开始`);
    connect();
  }

  /**
   * 找这个热钱包为同一个收款地址部署过、operator 仍是它的合约：移除时留下的地址，加上最近 ADOPT_SCAN 个 nonce 的
   * CREATE 地址。返回 null 是确实没有，undefined 是没读全（不能当作没有）。
   */
  async function findDeployed(client: RpcClient, current: MevWallet, nonce: number): Promise<string | null | undefined> {
    const address = addressOf(current.privateKey), code = expectedRuntimeCode(current.owner), known = readKnown(dir);
    const candidates = [...new Set([
      ...(known && known.operator === address && known.owner === current.owner ? [known.executor] : []),
      ...Array.from({ length: Math.min(nonce, ADOPT_SCAN) }, (_, index) => contractAddress(address, nonce - 1 - index)),
    ])];
    let complete = true;
    for (let start = 0; start < candidates.length; start += ADOPT_BATCH) {
      const part = candidates.slice(start, start + ADOPT_BATCH);
      // 每批带上 nonce：与调用方读到的不同，说明这一批出自另一个进度的节点后端（或链上刚变），不能据此说「没有」。
      const answers = await client.batch([
        ...part.flatMap(target => [
          { method: 'eth_getCode', params: [target, 'latest'] },
          { method: 'eth_call', params: [{ to: target, data: selector('operator()') }, 'latest'] },
        ]),
        { method: 'eth_getTransactionCount', params: [address, 'latest'] },
      ]);
      const seen = answers[part.length * 2]!;
      if (!seen.ok || Number(quantity(seen.result)) !== nonce) return undefined;
      for (const [index, target] of part.entries()) {
        const found = answers[index * 2]!, role = answers[index * 2 + 1]!;
        if (!found.ok) { complete = false; continue; }
        if (String(found.result).toLowerCase() !== code) continue;
        // owner 换掉过 operator 的旧合约（停用方式就是 setOperator）不能沿用：引擎的核对永远过不了。
        if (!role.ok) { complete = false; continue; }
        try { if (new AbiReader(String(role.result)).address(0) === address) return target; } catch { complete = false; }
      }
    }
    return complete ? null : undefined;
  }

  /** 未就绪时读热钱包余额与 nonce，并看部署是否已经上链。读不到只记在 rpcError 里。 */
  async function poll(): Promise<void> {
    const current = wallet, client = rpc, at = generation;
    if (managed || !current || current.executor || !client) return;
    const address = addressOf(current.privateKey), code = expectedRuntimeCode(current.owner);
    try {
      const target = current.deploy ? contractAddress(address, current.deploy.nonce) : null;
      const answers = await client.batch([
        { method: 'eth_getBalance', params: [address, 'latest'] },
        { method: 'eth_getTransactionCount', params: [address, 'latest'] },
        ...(target ? [{ method: 'eth_getCode', params: [target, 'latest'] }] : []),
      ]);
      if (at !== generation || wallet !== current) return;
      if (!answers[0]!.ok || !answers[1]!.ok) throw new Error('节点没有返回余额或 nonce');
      const nonce = Number(quantity(answers[1]!.result));
      chain = { eth: weiToEth(quantity(answers[0]!.result)), nonce, checkedAt: now() }; rpcError = null;
      if (target && current.deploy) {
        const found = answers[2]!;
        if (found.ok && String(found.result).toLowerCase() === code) {
          const check = await reconcileDeployments(client, current, target, 'ready');
          if (at !== generation || wallet !== current) return;
          return adopt(preserveDeploymentCheck(current, check), target, '已部署并核对，地址');
        }
        if (found.ok && nonce > current.deploy.nonce) {
          if (++missing >= DEPLOY_MISSING_LIMIT) {
            missing = 0; scannedAt = null;
            const check = await reconcileDeployments(client, current, target, 'nonce-spent');
            if (at !== generation || wallet !== current) return;
            const { deploy: _finished, ...rest } = preserveDeploymentCheck(current, check);
            save(rest);
            error = '部署交易没有成功：这个 nonce 已被用掉，合约地址上却没有预期的代码（部署回滚，或热钱包另发了交易）。可以重新部署';
            hooks.log(`mev: 部署没有成功（nonce ${current.deploy.nonce}）`);
          }
        } else missing = 0;
        return;
      }
      // 这个钱包以前为同一个收款地址部署过（例如移除后重新录入）：直接沿用，不再花一次部署的 gas。
      if (scannedAt !== nonce) {
        const found = await findDeployed(client, current, nonce);
        if (at !== generation || wallet !== current) return;
        if (found) return adopt(current, found, '沿用这个热钱包已部署的合约，地址');
        if (found === null) scannedAt = nonce;
      }
    } catch (cause) {
      if (at === generation) rpcError = errorText(cause);
    }
  }

  function startEngine(): MevEngine | null {
    const current = identity();
    if (!current || !rpc || !sendRpc) return null;
    try {
      const store = openMevStore(join(dir, MEV_FILE));
      try {
        const opAddr = addressOf(current.privateKey);
        const identityPrivateKey = ensureBuilderIdentityKey(dir, opAddr);
        const created = createMevEngine({
          store, rpc, sendRpc, chainId: ETH_CHAIN_ID, ...current, identityPrivateKey,
          openGate: options.openGate,
          ipcPath: options.ipcPath ?? managed?.config.ipcPath ?? wallet?.ipcPath,
          wsUrl: options.wsUrl ?? managed?.config.wsUrl ?? wallet?.wsUrl,
          mevShareSseUrl: options.mevShareSseUrl,
          mevShareRelayUrl: options.mevShareRelayUrl,
          fetchImpl: options.fetchImpl,
          workerMode: options.workerMode ?? 'local',
          workerId: options.workerId ?? null,
          instanceId: options.instanceId,
          log: hooks.log, notify: hooks.notify,
          ...(options.now ? { now: options.now } : {}), ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
          sign: options.sign,
        });
        error = null;
        return created;
      } catch (cause) { store.close(); throw cause; }
    } catch (cause) {
      const message = `打不开 ${MEV_FILE}：${errorText(cause)}`;
      if (error !== message) hooks.log(`mev: ${message}，模块停用`);
      error = message;
      return null;
    }
  }

  const current = (): MevEngine => engine ?? (() => { throw new MevError(503, 'unavailable', identity() ? `MEV 套利模块不可用：${error ?? '正在启动'}` : '还没有完成启用：先在页面录入热钱包并部署执行合约'); })();
  const state = (): unknown => engine ? { ...engine.views.state(), setup: setupView() } : { setup: setupView() };
  const setupOverview = () => ({
    stage: identity() ? 'ready' as const : !wallet ? 'none' as const : (!managed && wallet.deploy ? 'deploying' as const : 'wallet' as const),
    error,
  });
  const overviewStatus = (): unknown => engine ? { ...engine.views.overviewStatus(), setup: setupOverview() } : { setup: setupOverview() };

  function deploymentSendResult(proof: Record<string, unknown>, hash: string, sendStatus: DeploymentSendEvidence['sendStatus'] | 'not-sent') {
    if (proof.hash !== hash) return undefined;
    const contractStatus = sendStatus !== 'acknowledged' && proof.contractStatus === 'pending' ? 'not-started' : proof.contractStatus;
    return { ...proof, sendStatus, contractStatus };
  }

  function saveDeploymentSend(evidence: DeploymentSendEvidence): boolean {
    try {
      return requestStore().reviseRequest('deploy', evidence.requestId, value =>
        deploymentSendResult(record(value), evidence.hash, evidence.sendStatus));
    } catch (cause) {
      hooks.log(`mev: 部署发送回执未能更新：${errorText(cause)}`);
      return false;
    }
  }

  function withoutRejectedDeploy(current: MevWallet): MevWallet {
    const { deploy, ...rest } = current;
    return deploy?.previous ? { ...rest, deploy: deploy.previous } : rest;
  }

  async function deploy(body: unknown, editor?: DomainRequestEditor, requestId?: string) {
    if (!busy && !recoverWalletEvidence()) throw new MevError(503, 'storage', '上次部署的记录尚未核对');
    const before = pageWallet();
    confirmed(body, before);
    if (shut) throw new MevError(503, 'stopping', '服务正在停止');
    if (before.executor) throw new MevError(409, 'deployed', '执行合约已经部署');
    if (before.deploy && now() - before.deploy.at < REDEPLOY_AFTER_MS) throw new MevError(409, 'pending', '部署交易已发出，还在等待上链');
    if (busy || !rpc || !sendRpc) throw new MevError(409, 'busy', '上一次部署请求还没有结束');
    busy = true;
    const at = generation, client = sendRpc;
    try {
      let plan;
      try { plan = await planDeployment(rpc, before, ETH_CHAIN_ID, before.deploy); } catch (cause) {
        if (cause instanceof MevError) throw cause;
        if (at !== generation) throw new MevError(409, 'stale', '热钱包或节点刚被修改，刷新后重试');
        throw new MevError(502, 'rpc', `读取链上状态失败：${errorText(cause)}`);
      }
      if (at !== generation || wallet !== before) throw new MevError(409, 'stale', '热钱包或节点刚被修改，刷新后重试');
      if (before.deploy && plan.nonce > before.deploy.nonce) throw new MevError(409, 'pending', '之前那笔部署交易的 nonce 已经用掉，正在核对结果');
      if (before.deploy && plan.nonce < before.deploy.nonce) throw new MevError(409, 'node_behind', '节点读到的 nonce 比已发出的部署交易还小（节点落后或没同步完），稍后重试');
      if (!before.deploy) {
        // 签名前按当前 nonce 再找一遍已部署的合约：有就沿用，读不全就不发（「没读到」不等于没有）。
        let found;
        try { found = await findDeployed(rpc, before, plan.nonce); } catch (cause) { if (at !== generation) throw new MevError(409, 'stale', '热钱包或节点刚被修改，刷新后重试'); throw new MevError(502, 'rpc', `读取链上状态失败：${errorText(cause)}`); }
        if (at !== generation || wallet !== before) throw new MevError(409, 'stale', '热钱包或节点刚被修改，刷新后重试');
        if (found === undefined) throw new MevError(502, 'rpc', '没能确认这个热钱包是否已经部署过合约（节点应答不全），稍后重试');
        if (found) {
          adopt(before, found, '沿用这个热钱包已部署的合约，地址');
          editor?.record({ kind: 'mev-contract', id: found }, { contractStatus: 'ready', sendStatus: 'not-needed' }, now());
          return state();
        }
      }
      if (plan.balance < plan.costWei) throw new MevError(409, 'low_balance', `热钱包余额 ${weiToEth(plan.balance).toFixed(6)} ETH 不够部署：按费用上限需要约 ${weiToEth(plan.costWei).toFixed(6)} ETH。给热钱包转入 ETH（以太坊主网）后重试`);
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      const signed = signDeployment(plan, before.privateKey), priorError = error;
      // 先落盘再发送：发送结果不明时，重启后仍知道该去哪个地址核对。同一个 nonce 上不论哪一笔上链，合约地址都一样。
      const pending: PendingDeploy = { nonce: plan.nonce, hash: signed.hash, maxFeePerGas: plan.tx.maxFeePerGas.toString(), maxPriorityFeePerGas: plan.tx.maxPriorityFeePerGas.toString(), at: now() };
      if (requestId) {
        pending.requestId = requestId;
        if (before.deploy) {
          const { previous: _previousRestore, ...previous } = before.deploy;
          pending.previous = previous;
        }
      }
      const { stagedDeploy: _staged, ...walletData } = before;
      const next: MevWallet = { ...walletData, deploy: pending };
      const reference = { kind: 'mev-deployment', id: signed.hash }, address = addressOf(before.privateKey);
      const index = deploymentIndex(address, plan.nonce);
      const proof = { hash: signed.hash, nonce: plan.nonce, owner: before.owner, address: contractAddress(address, plan.nonce),
        sendStatus: 'unknown', contractStatus: 'pending', transactionStatus: 'unknown' };
      const markSend = (sendStatus: DeploymentSendEvidence['sendStatus']): boolean => {
        if (!requestId) return true;
        const evidence = { requestId, hash: signed.hash, sendStatus };
        if (saveDeploymentSend(evidence)) return true;
        const current = wallet;
        if (current?.privateKey === before.privateKey && current.owner === before.owner) {
          try { save({ ...current, deploymentSend: evidence }); return true; }
          catch (cause) { hooks.log(`mev: 发送答复暂无法保存到钱包：${errorText(cause)}`); }
        }
        return false;
      };
      if (editor) {
        try {
          save({ ...walletData, stagedDeploy: pending });
          editor.record(reference, proof, pending.at, index);
          save(next);
        } catch (cause) {
          recoverWalletEvidence();
          throw cause;
        }
      } else save(next);
      missing = 0; error = null;
      let echoed: unknown;
      try { echoed = await client.request('eth_sendRawTransaction', [signed.raw]); } catch (cause) {
        // 节点明确拒收（不是超时或断连）：这一笔没有进交易池。恢复发送前的记录（首次发送即撤掉，可以马上重试；
        // 重发则保留原来那笔的哈希与时间），把拒收原因交给页面。链上 nonce 变化后会重新扫描已部署的合约。
        if (cause instanceof RpcError && explicitlyRejected(cause)) {
          const evidenceSaved = markSend('rejected');
          if (evidenceSaved && (wallet === next || requestId && wallet?.deploy === pending)) {
            save(requestId ? withoutRejectedDeploy(wallet!) : before);
            scannedAt = null; error = before.deploy ? priorError : null;
          }
          hooks.log(`mev: 节点拒收部署交易 ${signed.hash}：${errorText(cause)}`);
          throw new MevError(502, 'rejected', `节点拒收部署交易：${errorText(cause)}`);
        }
        hooks.log(`mev: 部署交易 ${signed.hash} 发送结果不明：${errorText(cause)}`);
        if (wallet === next) error = '部署交易的发送结果不明（超时或断连），正在按合约地址核对；5 分钟后仍没有上链可以加价重发';
        return state();
      }
      if (typeof echoed !== 'string' || echoed.toLowerCase() !== signed.hash) {
        if (wallet === next) error = '部署交易的节点回显不符，正在按原交易核对';
        hooks.log(`mev: 部署交易 ${signed.hash} 的节点回显不符，按原哈希核对`);
        return state();
      }
      markSend('acknowledged');
      hooks.log(`mev: 已发出部署交易 ${signed.hash}（nonce ${plan.nonce}）`);
      return state();
    } finally { busy = false; }
  }

  function recoverWalletEvidence(): boolean {
    const current = wallet;
    if (!current) return true;
    const { stagedDeploy, deploymentChecks, deploymentSend, ...rest } = current;
    try {
      if (stagedDeploy?.requestId && requestsUnavailable && !deploymentRequests) return false;
      if (stagedDeploy?.requestId && deploymentRequests) {
        deploymentRequests.reviseRequest('deploy', stagedDeploy.requestId, value => deploymentSendResult(record(value), stagedDeploy.hash, 'not-sent'));
      }
      const pendingChecks = deploymentChecks?.filter(check => !saveDeploymentCheck(current, check)) ?? [];
      const pendingSend = deploymentSend && !saveDeploymentSend(deploymentSend) ? deploymentSend : undefined;
      const deploy = current.deploy;
      let rejected = false;
      if (deploy?.requestId) {
        const send = deploymentSend?.requestId === deploy.requestId ? deploymentSend : record(deploymentRequests?.acceptedValue('deploy', deploy.requestId));
        rejected = send.hash === deploy.hash && send.sendStatus === 'rejected';
      }
      if (stagedDeploy || rejected || pendingSend !== deploymentSend || pendingChecks.length !== (deploymentChecks?.length ?? 0)) {
        save({ ...(rejected ? withoutRejectedDeploy(rest) : rest),
          ...(pendingChecks.length ? { deploymentChecks: pendingChecks } : {}), ...(pendingSend ? { deploymentSend: pendingSend } : {}) });
        if (rejected) scannedAt = null;
      }
      return !pendingSend;
    } catch (cause) {
      hooks.log(`mev: 保留钱包里的原部署证据等待恢复：${errorText(cause)}`);
      return false;
    }
  }
  recoverWalletEvidence();

  const refusal = (error: unknown) => error instanceof MevError ? preflightRefusal(error.status, error.code, error.message) : undefined;
  const receiptFailure = (cause: unknown) => hooks.log(`mev: 停止实盘回执未能保存：${errorText(cause)}`);
  const stopReceipts = mevStopReceipts(requestFile, now, receiptFailure);
  const views: MevViews = {
    state,
    overviewStatus,
    settings: body => current().views.settings(body),
    start(body, subject) {
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      const running = current(), seen = record(body), request = domainRequest(seen.requestId, subject);
      if (!request) return running.views.start(body);
      stopReceipts.assertNotDeferredStop(request);
      return running.requests.run(request, 'live-start', [seen.confirm, seen.fault ?? null, seen.haltReason ?? null], editor =>
        running.views.start(body, (id, at) => editor!.record({ kind: 'mev-live-session', id }, { mode: 'live' }, at)), { refusal });
    },
    stop(body, subject) {
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      const running = current(), seen = record(body), request = domainRequest(seen.requestId, subject);
      if (!request) {
        const expected = seen.liveSession === undefined ? undefined : text(seen.liveSession, '实盘会话编号', UUID);
        return running.views.stop(expected);
      }
      const id = text(seen.liveSession, '实盘会话编号', UUID);
      return stopReceipts.stop(request, id, () => running.views.stop(id), refusal);
    },
    tradeRequestStatus(operation, requestId, subject) {
      const requests = engine?.requests ?? deploymentRequests;
      if (shut || (!requests && requestsUnavailable)) return { state: 'unavailable' };
      let result: TradeRequestResolution;
      try {
        result = requests?.status(operation, requestId, subject) ?? { state: 'unknown' };
      } catch {
        result = { state: 'unavailable' };
      }
      if (operation === 'live-stop' && (result.state === 'unknown' || result.state === 'unavailable')) {
        const fallback = stopReceipts.pendingStatus(requestId, subject);
        if (fallback.state === 'accepted' || result.state === 'unknown') result = fallback;
      }
      if (result.state !== 'accepted') return result;
      if (result.receipt.reference.kind === 'mev-deployment' && result.result.state === 'available' && wallet) {
        let proof = record(result.result.value);
        if (wallet.stagedDeploy?.requestId === requestId) proof = deploymentSendResult(proof, wallet.stagedDeploy.hash, 'not-sent') ?? proof;
        if (wallet.deploymentSend?.requestId === requestId) {
          proof = deploymentSendResult(proof, wallet.deploymentSend.hash, wallet.deploymentSend.sendStatus) ?? proof;
        }
        const check = wallet.deploymentChecks?.find(item => item.nonce === proof.nonce);
        const observed = check && projectDeployment(proof, wallet, check);
        return { ...result, result: { state: 'available', value: observed ?? proof } };
      }
      if (result.receipt.reference.kind !== 'mev-live-session') return result;
      const currentSession = engine?.currentLiveSession();
      return { ...result, result: { state: 'available', value: {
        ...record(result.result.state === 'available' ? result.result.value : null),
        current: currentSession === result.receipt.reference.id ? 'live' : 'inactive',
      } } };
    },
    tokens: body => current().views.tokens(body),
    async setup(body) {
      if (managed || workerPending) throw new MevError(409, 'managed', '热钱包与节点由服务器配置文件或节点机 LoadCredential 托管，不能在页面录入');
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      if (wallet) throw new MevError(409, 'exists', '已经录入过热钱包；要更换先在页面移除');
      const input = parseSetup(body, resolveOthers());
      save(input);
      error = null;
      const address = addressOf(input.privateKey);
      hooks.log(`mev: 页面录入了热钱包 ${short(address)}，收款地址 ${short(input.owner)}`);
      say(`mev:setup:${address}:${now()}`, `【MEV 套利】页面录入了热钱包 ${address}，利润收款地址 ${input.owner}`);
      connect();
      await poll();
      return state();
    },
    deploy(body, subject) {
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      const seen = record(body), request = domainRequest(seen.requestId, subject);
      if (!request) return deploy(body);
      stopReceipts.assertNotDeferredStop(request);
      return requestStore().run(request, 'deploy', [seen.confirm], editor => deploy(body, editor, request.requestId), { replay: state, refusal });
    },
    reset(body) {
      if (workerPending) throw new MevError(409, 'managed', '独立 Worker 热钱包由节点机 LoadCredential 托管，不可在页面移除');
      const before = pageWallet();
      confirmed(body, before);
      notLive();
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      const address = addressOf(before.privateKey);
      // 留下合约地址（在途的部署留它将落在的地址）：同一把私钥与收款地址重新录入时沿用，不再部署一次。
      const executor = before.executor ?? (before.deploy ? contractAddress(address, before.deploy.nonce) : null);
      if (executor) writeKnown(dir, { operator: address, owner: before.owner, executor });
      save(null);
      error = null;
      hooks.log(`mev: 页面移除了热钱包 ${short(address)}`);
      say(`mev:reset:${address}:${now()}`, `【MEV 套利】页面移除了热钱包 ${address}。私钥已从服务器删除；链上的执行合约与钱包余额不受影响`);
      connect();
      return state();
    },
    rpc(body) {
      if (workerPending) throw new MevError(409, 'managed', '独立 Worker 节点配置由节点机配置文件管理，请用 install-mev-worker.sh 修改');
      const before = pageWallet();
      notLive();
      if (shut) throw new MevError(503, 'stopping', '服务正在停止');
      const rpcUrl = parseRpcUrl(record(body).rpcUrl);
      const { rpcUrl: _old, ...rest } = before;
      save({ ...rest, ...(rpcUrl ? { rpcUrl } : {}) });
      hooks.log(`mev: 页面把节点改为 ${rpcHost(rpcUrl ?? DEFAULT_RPC_URL)}`);
      connect();
      return state();
    },
    failure(cause) {
      if (cause instanceof MevError) return { status: cause.status, body: { code: cause.code, message: cause.message }, internal: false };
      if (cause instanceof SettingsError) return { status: 400, body: { code: 'invalid_settings', message: cause.message }, internal: false };
      return { status: 500, body: { code: 'internal', message: 'MEV 套利模块内部错误' }, internal: true };
    },
  };

  return {
    views,
    engine: () => engine,
    gateStatus: () => options.openGate && identity() ? 'controlled' : 'disabled',
    operatorAddress: () => {
      if (managed) return addressOf(managed.secrets.privateKey);
      return wallet ? addressOf(wallet.privateKey) : null;
    },
    /** 停服：不再签名与发送，中止在途的节点请求。已发出的交易留在库里，下次启动按回执、nonce 与区块号核对。 */
    shutdown(): void { shut = true; engine?.quiesce(); abort.abort(); stopReceipts.close(); requestDb?.close(); requestDb = undefined; deploymentRequests = undefined; },
    async loop(context: LoopContext): Promise<void> {
      try {
        while (!context.stopped() && !shut) {
          const at = generation;
          if (!busy) recoverWalletEvidence();
          const started = identity() ? startEngine() : null;
          if (started) {
            if (at !== generation) { started.close(); continue; }
            engine = started;
            try { await started.loop({ stopped: () => context.stopped() || shut || generation !== at, pause: ms => context.pause(ms) }); }
            finally { if (engine === started) engine = null; started.close(); }
            continue;
          }
          if (!identity()) await poll();
          if (at === generation) await context.pause(identity() ? 5_000 : options.pollMs ?? SETUP_POLL_MS);
        }
      } finally { shut = true; engine?.quiesce(); engine = null; abort.abort(); stopReceipts.close(); if (!error) error = '服务正在停止'; }
    },
  };
}

export { WALLET_FILE };
