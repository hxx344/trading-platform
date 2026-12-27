// MEV 套利的页面启用（src/mev/setup.ts、src/service/mev.ts，docs/mev.md 第 6 节）：录入热钱包、由热钱包部署执行合约、
// 部署结果的核对、更换节点与移除；私钥与节点地址原文不出现在状态、日志、通知与报错里。节点是替身，不联网。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Transaction } from 'ethers';
import { ContractError } from '../src/contracts.ts';
import { USDC, WETH } from '../src/mev/chain.ts';
import { addressOf } from '../src/mev/codec.ts';
import { deploymentData } from '../src/mev/deploy-data.ts';
import { MevError, SEND_WINDOW_MS } from '../src/mev/engine.ts';
import { mevHttp, mevTradeRequests } from '../src/mev/http.ts';
import { createExecutorServer, sessionCookieName } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath, type TradeRequestStatus } from '../src/trade-request.ts';
import { createHarness, SESSION } from './harness.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import { contractAddress, KNOWN_FILE, parseRpcUrl, parseSetup, readKnown, readWallet, REDEPLOY_AFTER_MS, WALLET_FILE, writeWallet } from '../src/mev/setup.ts';
import type { MevSetupView, MevStateView } from '../src/mev/views.ts';
import { MEV_FILE } from '../src/mev/store.ts';
import { openMev, type MevOptions, type MevSource } from '../src/service/mev.ts';

const KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const OPERATOR = addressOf(KEY), OWNER = '0x000000000000000000000000000000000000b0b0';
const SECRET_RPC = 'https://base.example.invalid/v2/rpc-key-secret';
const LEAK = /4c0883a6|rpc-key-secret/i;
type State = { setup: MevSetupView; mode?: string; executor?: string }
  & Partial<Pick<MevStateView, 'head' | 'wallet' | 'fault' | 'haltReason' | 'liveSession'>>;

const code = async (run: () => unknown): Promise<string> => {
  try { await run(); } catch (error) { assert.ok(error instanceof MevError, String(error)); assert.ok(!LEAK.test(error.message), error.message); return error.code; }
  return '';
};

function setup(t: { after(fn: () => void): void }, source: MevSource = {}, chainNonce = 0, sign?: MevOptions['sign']) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-setup-'));
  let clock = 1_800_000_000_000;
  const chain = createFakeChain({
    executor: contractAddress(OPERATOR, chainNonce), owner: OWNER, operator: OPERATOR, now: () => clock, profit: () => null,
    tokens: [{ address: WETH, symbol: 'WETH', decimals: 18 }, { address: USDC, symbol: 'USDC', decimals: 6 }], pools: [],
  });
  chain.state.deployed = false; chain.state.nonce = chainNonce;
  const lines: string[] = [];
  let stopped = false, running: Promise<void> | null = null;
  const open = () => openMev(source, dir, { fetchImpl: chain.fetchImpl, now: () => clock, pollMs: 5, sign }, { log: line => lines.push(line), notify: (_key, text) => lines.push(text) });
  let mev = open();
  const start = () => { stopped = false; running = mev.loop({ stopped: () => stopped, pause: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))) }); };
  const stop = async () => { stopped = true; mev.shutdown(); await running; running = null; };
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const state = () => mev.views.state() as State;
  const until = async (done: (view: State) => boolean, what: string) => {
    for (let i = 0; i < 2_000; i++) { if (done(state())) return state(); await new Promise(resolve => setTimeout(resolve, 5)); }
    throw new Error(`等不到：${what}（${JSON.stringify(state().setup)}）`);
  };
  return { dir, chain, lines, state, until, start, stop, views: () => mev.views, reopen: () => { mev = open(); }, tick: (ms: number) => { clock += ms; }, file: () => join(dir, WALLET_FILE) };
}

test('合约地址：CREATE 地址与 ethers 的算法一致', async () => {
  const { getCreateAddress } = await import('ethers');
  for (const nonce of [0, 1, 127, 128, 255, 256, 70_000]) assert.equal(contractAddress(OPERATOR, nonce), getCreateAddress({ from: OPERATOR, nonce }).toLowerCase(), String(nonce));
});

test('启用表单：私钥可不带 0x；收款地址不能是热钱包自己或零地址；热钱包须专用；节点地址须合规；报错不带原文', async () => {
  assert.deepEqual(parseSetup({ privateKey: ` ${KEY.slice(2)} `, owner: OWNER.toUpperCase().replace('0X', '0x') }, []), { privateKey: KEY, owner: OWNER });
  assert.deepEqual(parseSetup({ privateKey: KEY, owner: OWNER, rpcUrl: ` ${SECRET_RPC} ` }, []), { privateKey: KEY, owner: OWNER, rpcUrl: SECRET_RPC });
  assert.deepEqual(parseSetup({ privateKey: KEY, owner: OWNER, rpcUrl: '  ' }, []), { privateKey: KEY, owner: OWNER });
  assert.equal(await code(() => parseSetup({ privateKey: KEY + 'ab', owner: OWNER }, [])), 'invalid_key');
  assert.equal(await code(() => parseSetup({ privateKey: '0x' + '0'.repeat(64), owner: OWNER }, [])), 'invalid_key');
  assert.equal(await code(() => parseSetup({ owner: OWNER }, [])), 'invalid_key');
  assert.equal(await code(() => parseSetup(null, [])), 'invalid_key');
  assert.equal(await code(() => parseSetup({ privateKey: KEY, owner: '0x12' }, [])), 'invalid_owner');
  assert.equal(await code(() => parseSetup({ privateKey: KEY, owner: '0x' + '0'.repeat(40) }, [])), 'invalid_owner');
  assert.equal(await code(() => parseSetup({ privateKey: KEY, owner: OPERATOR }, [])), 'same_wallet');
  assert.equal(await code(() => parseSetup({ privateKey: KEY, owner: OWNER }, [OPERATOR.toUpperCase().replace('0X', '0x')])), 'shared_wallet');
  for (const bad of ['http://base.example.invalid/rpc-key-secret', 'https://user:rpc-key-secret@base.example.invalid', 'wss://x.invalid/rpc-key-secret', 7])
    assert.equal(await code(() => parseSetup({ privateKey: KEY, owner: OWNER, rpcUrl: bad }, [])), 'invalid_rpc');
  assert.equal(parseRpcUrl(null), undefined);
  assert.equal(parseRpcUrl('http://127.0.0.1:8545'), 'http://127.0.0.1:8545');
});

test('钱包文件：600、原子替换不留临时文件；内容无效时报错不带内容', t => {
  const { dir, file } = setup(t);
  assert.equal(readWallet(dir), null);
  writeWallet(dir, { privateKey: KEY, owner: OWNER });
  writeWallet(dir, { privateKey: KEY, owner: OWNER, rpcUrl: SECRET_RPC });
  assert.deepEqual(readWallet(dir), { privateKey: KEY, owner: OWNER, rpcUrl: SECRET_RPC });
  assert.deepEqual(readdirSync(dir), [WALLET_FILE]);
  if (process.platform !== 'win32') assert.equal(statSync(file()).mode & 0o777, 0o600);
  for (const bad of ['{', JSON.stringify({ privateKey: KEY }), JSON.stringify({ privateKey: KEY.slice(0, 20), owner: OWNER }), JSON.stringify({ privateKey: KEY, owner: OWNER, rpcUrl: 'http://8.8.8.8/rpc-key-secret' })]) {
    writeFileSync(file(), bad);
    assert.throws(() => readWallet(dir), (error: Error) => /mev-wallet\.json/.test(error.message) && !LEAK.test(error.message));
  }
});

test('页面启用全程：录入 → 部署 → 上链核对后引擎以观察模式启动；状态、日志与通知里没有私钥', async t => {
  const { chain, lines, state, until, start, views, file, dir } = setup(t);
  assert.deepEqual([state().setup.stage, state().setup.managed, state().setup.operator], ['none', false, null]);
  assert.equal(await code(() => views().settings({})), 'unavailable');
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'not_setup');
  start();
  const saved = await views().setup({ privateKey: KEY, owner: OWNER }) as State;
  assert.deepEqual([saved.setup.stage, saved.setup.operator, saved.setup.owner, saved.setup.rpcHost, saved.setup.defaultRpc], ['wallet', OPERATOR, OWNER, 'ethereum-rpc.publicnode.com', true]);
  assert.deepEqual(saved.setup.wallet && [saved.setup.wallet.eth, saved.setup.wallet.nonce], [0.2, 0], '保存时就读到余额');
  assert.deepEqual(readWallet(dir), { privateKey: KEY, owner: OWNER });
  assert.equal(await code(() => views().setup({ privateKey: KEY, owner: OWNER })), 'exists');
  assert.equal(await code(() => views().deploy({})), 'confirm_required');
  assert.equal(await code(() => views().deploy({ confirm: OWNER })), 'confirm_required');
  assert.equal(chain.state.sent.length, 0);

  const sent = await views().deploy({ confirm: OPERATOR }) as State;
  assert.equal(sent.setup.stage, 'deploying');
  assert.equal(chain.state.sent.length, 1);
  // 发出的是一笔由热钱包签名、to 为空、data 为部署数据的交易。
  const tx = Transaction.from(chain.state.sent[0]!.raw);
  assert.deepEqual([tx.from?.toLowerCase(), tx.to, tx.nonce, tx.value, tx.data, tx.chainId], [OPERATOR, null, 0, 0n, deploymentData(OWNER, OPERATOR), 1n]);
  assert.equal(tx.gasLimit, 2_400_000n);
  assert.deepEqual([sent.setup.deploy?.hash, sent.setup.deploy?.address, sent.setup.deploy?.nonce], [chain.state.sent[0]!.hash, contractAddress(OPERATOR, 0), 0]);
  assert.equal(readWallet(dir)?.deploy?.hash, chain.state.sent[0]!.hash, '部署记录已落盘');
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'pending');

  chain.state.deployed = true; chain.mine(chain.state.sent[0]!.hash, 'success'); chain.advance();
  const ready = await until(view => view.mode === 'observe', '引擎启动');
  assert.deepEqual([ready.setup.stage, ready.executor, ready.setup.deploy], ['ready', contractAddress(OPERATOR, 0), null]);
  assert.deepEqual(readWallet(dir), { privateKey: KEY, owner: OWNER, executor: contractAddress(OPERATOR, 0) });
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'deployed');
  assert.ok(lines.some(line => line.includes('页面录入了热钱包')) && lines.some(line => line.includes('已部署并核对')));
  assert.ok(!LEAK.test(lines.join('\n')) && !LEAK.test(JSON.stringify(state())), '日志、通知与状态里没有私钥');
  assert.ok(existsSync(file()));
});

test('更换节点与移除：实盘外才行；节点地址原文不出现；移除删掉私钥，重新录入沿用已部署的合约', async t => {
  const { chain, lines, state, until, start, views, file, dir } = setup(t, {}, 3);
  chain.state.deployed = true; chain.state.nonce = 4; // 这个钱包在 nonce 3 上部署过
  start();
  await views().setup({ privateKey: KEY, owner: OWNER, rpcUrl: SECRET_RPC });
  const adopted = await until(view => view.mode === 'observe', '沿用已部署的合约');
  assert.deepEqual([adopted.executor, adopted.setup.rpcHost, adopted.setup.defaultRpc], [contractAddress(OPERATOR, 3), 'base.example.invalid', false]);
  assert.equal(chain.state.sent.length, 0, '没有再部署一次');

  assert.equal(await code(() => views().rpc({ rpcUrl: 'http://8.8.8.8/rpc-key-secret' })), 'invalid_rpc');
  const changed = views().rpc({ rpcUrl: null }) as State;
  assert.deepEqual([changed.setup.rpcHost, changed.setup.defaultRpc], ['ethereum-rpc.publicnode.com', true]);
  await until(view => view.mode === 'observe', '换节点后引擎重新启动');

  assert.equal(await code(() => views().reset({})), 'confirm_required');
  // 实盘中不能换节点、不能移除。
  chain.advance();
  await until(view => (view as { head?: unknown }).head != null && (view as { verification?: { ok: boolean } }).verification?.ok === true, '合约核对通过');
  const view = state() as State & { fault: string | null; haltReason: string | null };
  await views().start({ confirm: OPERATOR, fault: view.fault, haltReason: view.haltReason });
  assert.equal(await code(() => views().reset({ confirm: OPERATOR })), 'live');
  assert.equal(await code(() => views().rpc({ rpcUrl: null })), 'live');
  views().stop();

  const gone = views().reset({ confirm: OPERATOR }) as State;
  assert.deepEqual([gone.setup.stage, gone.setup.operator, gone.mode], ['none', null, undefined]);
  assert.ok(!existsSync(file()), '钱包文件已删除');
  assert.ok(lines.some(line => line.includes('移除了热钱包')));
  // 移除时留下合约地址（不含私钥）：之后这个钱包又发过很多交易、超出扫描范围，重新录入仍然沿用。
  assert.deepEqual(readKnown(dir), { operator: OPERATOR, owner: OWNER, executor: contractAddress(OPERATOR, 3) });
  assert.ok(!LEAK.test(readFileSync(join(dir, KNOWN_FILE), 'utf8')));
  chain.state.nonce = 40;
  await views().setup({ privateKey: KEY, owner: OWNER });
  const again = await until(view => view.mode === 'observe', '按留下的地址沿用');
  assert.equal(again.executor, contractAddress(OPERATOR, 3));
  assert.equal(chain.state.sent.length, 0);
  assert.ok(!LEAK.test(lines.join('\n')) && !LEAK.test(JSON.stringify(state())));
});

test('部署在途时可以换节点、可以移除：记录不丢；移除后重新录入，原来那笔上链后沿用，不再部署', async t => {
  const { chain, state, until, start, views, dir, file } = setup(t);
  start();
  await views().setup({ privateKey: KEY, owner: OWNER });
  await views().deploy({ confirm: OPERATOR });
  const hash = chain.state.sent[0]!.hash;
  const changed = views().rpc({ rpcUrl: SECRET_RPC }) as State;
  assert.deepEqual([changed.setup.stage, changed.setup.deploy?.hash, changed.setup.rpcHost], ['deploying', hash, 'base.example.invalid']);
  assert.equal(readWallet(dir)?.deploy?.hash, hash);

  const gone = views().reset({ confirm: OPERATOR }) as State;
  assert.equal(gone.setup.stage, 'none');
  assert.ok(!existsSync(file()));
  assert.deepEqual(readKnown(dir), { operator: OPERATOR, owner: OWNER, executor: contractAddress(OPERATOR, 0) });

  const back = await views().setup({ privateKey: KEY, owner: OWNER }) as State;
  assert.equal(back.setup.stage, 'wallet', '还没上链：不沿用');
  chain.state.deployed = true; chain.mine(hash, 'success'); chain.advance();
  const ready = await until(view => view.mode === 'observe', '原来那笔上链后沿用');
  assert.equal(ready.executor, contractAddress(OPERATOR, 0));
  assert.equal(chain.state.sent.length, 1, '没有再部署一次');
  assert.equal(state().setup.deploy, null);
});

test('沿用的条件：合约的 operator 须仍是这个热钱包；节点应答不全或 nonce 对不上时不部署', async t => {
  // 不开循环：录入时读一次，之后只由部署请求自己核对。
  const { chain, state, views } = setup(t, {}, 3);
  const other = '0x000000000000000000000000000000000000c0de';
  chain.state.deployed = true; chain.state.nonce = 4; chain.state.operator = other; // owner 用 setOperator 停用过这个合约
  const saved = await views().setup({ privateKey: KEY, owner: OWNER }) as State;
  assert.deepEqual([saved.setup.stage, saved.mode], ['wallet', undefined], 'operator 不是这个热钱包：不沿用');

  chain.state.failCode = true;
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'rpc');
  assert.equal(chain.state.sent.length, 0, '没确认是否部署过：不发');
  chain.state.failCode = false;

  // 代码相符但读不到 operator()：同样不算查完。
  chain.state.operator = OPERATOR; chain.state.failCall = true;
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'rpc');
  chain.state.failCall = false; chain.state.operator = other;
  // 扫描那一批读到的 nonce 与测算时不同（节点后端进度不一，或链上刚变）：不下「没有」的结论。
  chain.state.hook = method => { if (method === 'eth_getCode') chain.state.nonce = 5; };
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'rpc');
  chain.state.hook = null; chain.state.nonce = 4;
  assert.equal(chain.state.sent.length, 0);

  // operator 换回来以后，部署请求在签名前自己找到它并沿用。
  chain.state.operator = OPERATOR;
  const adopted = await views().deploy({ confirm: OPERATOR }) as State;
  assert.deepEqual([adopted.setup.stage, chain.state.sent.length], ['ready', 0]);
  assert.equal(state().setup.error, null);
});

test('留下的合约地址：收款地址或热钱包不同、文件损坏、地址上没有预期代码时都不采用', async t => {
  const { chain, views, dir, state } = setup(t, {}, 3);
  const known = join(dir, KNOWN_FILE), executor = contractAddress(OPERATOR, 3), other = '0x000000000000000000000000000000000000c0de';
  chain.state.deployed = true; chain.state.nonce = 40; // 超出扫描范围：只有留下的地址能找到它
  writeFileSync(known, '{"operator":');
  assert.equal(readKnown(dir), null);
  writeFileSync(known, JSON.stringify({ operator: OPERATOR, owner: other, executor }));
  assert.equal((await views().setup({ privateKey: KEY, owner: OWNER }) as State).setup.stage, 'wallet', '收款地址不同');
  views().reset({ confirm: OPERATOR });
  writeFileSync(known, JSON.stringify({ operator: other, owner: OWNER, executor }));
  assert.equal((await views().setup({ privateKey: KEY, owner: OWNER }) as State).setup.stage, 'wallet', '热钱包不同');
  views().reset({ confirm: OPERATOR });
  writeFileSync(known, JSON.stringify({ operator: OPERATOR, owner: OWNER, executor: other }));
  assert.equal((await views().setup({ privateKey: KEY, owner: OWNER }) as State).setup.stage, 'wallet', '地址上没有预期代码');
  views().reset({ confirm: OPERATOR });
  writeFileSync(known, JSON.stringify({ operator: OPERATOR, owner: OWNER, executor }));
  assert.equal((await views().setup({ privateKey: KEY, owner: OWNER }) as State).setup.stage, 'ready');
  assert.equal(state().setup.error, null);
});

test('请求途中被改动：扫描期间换节点返回 stale、不发；发送期间换节点，部署记录仍在', async t => {
  const { chain, views, dir } = setup(t, {}, 2);
  await views().setup({ privateKey: KEY, owner: OWNER });
  let once = true;
  chain.state.hook = method => { if (method === 'eth_getCode' && once) { once = false; views().rpc({ rpcUrl: SECRET_RPC }); } };
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'stale');
  assert.deepEqual([chain.state.sent.length, readWallet(dir)!.deploy], [0, undefined]);

  once = true;
  chain.state.hook = method => { if (method === 'eth_sendRawTransaction' && once) { once = false; views().rpc({ rpcUrl: null }); } };
  const after = await views().deploy({ confirm: OPERATOR }) as State;
  chain.state.hook = null;
  assert.equal(chain.state.sent.length, 1);
  assert.deepEqual([after.setup.stage, after.setup.deploy?.hash, readWallet(dir)!.deploy?.hash, after.setup.defaultRpc], ['deploying', chain.state.sent[0]!.hash, chain.state.sent[0]!.hash, true]);
});

test('并发与重发：同时两次部署只发一笔；重发被拒收保留原记录；节点 nonce 倒退或已用掉时不发；停止后不接受写入', async t => {
  const { chain, state, views, tick, dir, stop } = setup(t, {}, 2);
  await views().setup({ privateKey: KEY, owner: OWNER });
  chain.state.send = 'drop';
  const first = views().deploy({ confirm: OPERATOR });
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'busy');
  const unknown = await first as State;
  assert.equal(chain.state.sent.length, 1);
  assert.match(unknown.setup.error!, /结果不明/);
  const original = readWallet(dir)!.deploy!;
  assert.equal(original.nonce, 2);

  tick(REDEPLOY_AFTER_MS);
  chain.state.send = 'reject-definite';
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'rejected');
  assert.deepEqual([state().setup.stage, readWallet(dir)!.deploy], ['deploying', original], '重发被拒收：原来那笔的记录还在');
  assert.match(state().setup.error!, /结果不明/, '原来那笔仍是结果不明');

  chain.state.send = 'accept';
  chain.state.nonce = 1;
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'node_behind');
  chain.state.nonce = 3;
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'pending');
  assert.equal(chain.state.sent.length, 1);
  assert.deepEqual(readWallet(dir)!.deploy, original);

  await stop();
  for (const run of [() => views().deploy({ confirm: OPERATOR }), () => views().reset({ confirm: OPERATOR }), () => views().rpc({ rpcUrl: null })])
    assert.equal(await code(run), 'stopping');
  assert.deepEqual(readWallet(dir)!.deploy, original);
});

test('部署：余额不足不发；节点拒收撤掉记录可重试；结果不明保留记录，5 分钟后同 nonce 加价重发；重启后继续核对', async t => {
  const { chain, state, until, start, stop, views, reopen, tick, dir } = setup(t);
  start();
  await views().setup({ privateKey: KEY, owner: OWNER });
  chain.state.balance = 10n ** 13n;
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'low_balance');
  chain.state.balance = 5n * 10n ** 16n;
  chain.state.send = 'reject-definite';
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'rejected');
  assert.deepEqual([state().setup.stage, readWallet(dir)?.deploy], ['wallet', undefined]);

  chain.state.send = 'drop';
  const unknown = await views().deploy({ confirm: OPERATOR }) as State;
  assert.equal(unknown.setup.stage, 'deploying', '发送结果不明：记录保留');
  const first = Transaction.from(chain.state.sent[0]!.raw);
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'pending');
  tick(REDEPLOY_AFTER_MS);
  chain.state.send = 'accept';
  await views().deploy({ confirm: OPERATOR });
  const second = Transaction.from(chain.state.sent[1]!.raw);
  assert.equal(second.nonce, first.nonce, '同一个 nonce');
  assert.ok(second.maxFeePerGas! * 4n >= first.maxFeePerGas! * 5n && second.maxPriorityFeePerGas! * 4n >= first.maxPriorityFeePerGas! * 5n, '两项费用各加 25% 以上');
  assert.equal(state().setup.deploy?.hash, chain.state.sent[1]!.hash);

  // 重启：部署记录在文件里，接着核对；先上链的是第一笔，合约地址一样。
  await stop(); reopen();
  assert.equal(state().setup.stage, 'deploying');
  chain.state.deployed = true; chain.mine(chain.state.sent[0]!.hash, 'success'); chain.advance();
  start();
  const ready = await until(view => view.mode === 'observe', '重启后核对到部署');
  assert.equal(ready.executor, contractAddress(OPERATOR, 0));
});

test('无编号部署遇到 nonce too low 保留本地交易，重启继续核对并禁止立即重发', async t => {
  const { chain, views, stop, reopen, dir } = setup(t);
  await views().setup({ privateKey: KEY, owner: OWNER });
  chain.state.send = 'reject';
  const pending = await views().deploy({ confirm: OPERATOR }) as State;
  assert.match(pending.setup.error ?? '', /结果不明/);
  const tx = readWallet(dir)!.deploy!;
  await stop(); reopen();
  assert.deepEqual(readWallet(dir)!.deploy, tx);
  assert.equal(await code(() => views().deploy({ confirm: OPERATOR })), 'pending');
  assert.equal(chain.state.calls.filter(method => method === 'eth_sendRawTransaction').length, 1);
});

test('部署回显与原签名哈希不符时，旧客户端和编号请求均保留原笔核对', async t => {
  for (const numbered of [false, true]) {
    const s = setup(t);
    await s.stop();
    const wrapped = s.chain.fetchImpl;
    s.chain.fetchImpl = async (url, init) => {
      const body = JSON.parse(String(init.body));
      const reply = await wrapped(url, init);
      return body.method === 'eth_sendRawTransaction'
        ? Response.json({ jsonrpc: '2.0', id: body.id, result: '0x' + '22'.repeat(32) }) : reply;
    };
    s.reopen();
    await s.views().setup({ privateKey: KEY, owner: OWNER });
    const state = await s.views().deploy({ confirm: OPERATOR, ...(numbered ? { requestId: randomUUID() } : {}) }) as State;
    assert.equal(state.setup.stage, 'deploying');
    assert.match(state.setup.error ?? '', /回显不符/);
    assert.equal(readWallet(s.dir)!.deploy!.hash, s.chain.state.sent[0]!.hash);
    assert.equal(await code(() => s.views().deploy({ confirm: OPERATOR })), 'pending');
    assert.equal(s.chain.state.sent.length, 1);
  }
});

test('统一查询用部署原号恢复丢失的节点答复，重放与换会话均不签发第二笔', async t => {
  const f = setup(t);
  const subject = 'original-session', another = 'another-session';
  const request = { requestId: randomUUID(), confirm: OPERATOR };
  f.start();
  await f.views().setup({ privateKey: KEY, owner: OWNER });
  f.chain.state.send = 'drop';
  await f.views().deploy(request, subject);
  const hash = readWallet(f.dir)?.deploy?.hash;
  assert.ok(hash);
  const original = await f.views().tradeRequestStatus!('deploy', request.requestId, subject);
  assert.equal(original.state, 'accepted');
  assert.equal(original.state === 'accepted' && original.receipt.reference.id, hash);
  assert.ok(!LEAK.test(JSON.stringify(original)));

  await f.stop();
  f.reopen();
  assert.deepEqual(await f.views().tradeRequestStatus!('deploy', request.requestId, subject), original);
  assert.deepEqual(await f.views().tradeRequestStatus!('deploy', request.requestId, another), { state: 'unknown' });
  f.tick(REDEPLOY_AFTER_MS);
  await f.views().deploy(request, subject);
  await assert.rejects(f.views().deploy(request, another), { code: 'request_reused' });
  assert.equal(f.chain.state.sent.length, 1);

  f.chain.state.send = 'accept';
  const replacement = { ...request, requestId: randomUUID() };
  await f.views().deploy(replacement, subject);
  const replacementHash = f.chain.state.sent[1]!.hash;
  assert.notEqual(replacementHash, hash);
  const db = new DatabaseSync(join(f.dir, MEV_FILE));
  try {
    db.exec("CREATE TRIGGER lose_final_deploy_receipt BEFORE UPDATE ON domain_trade_requests WHEN json_extract(NEW.accepted, '$.value.contractStatus')='ready' BEGIN SELECT RAISE(ABORT, 'final receipt write failed'); END");
    f.chain.state.deployed = true;
    const address = contractAddress(OPERATOR, 0);
    f.chain.mine(hash, 'success', { contractAddress: address });
    f.chain.advance();
    f.start();
    await f.until(view => view.mode === 'observe', '原哈希已上链，模块可观察');
    const proof = async (id: string) => {
      const status = await f.views().tradeRequestStatus!('deploy', id, subject);
      assert.equal(status.state, 'accepted');
      assert.ok(status.state === 'accepted' && status.result.state === 'available');
      return status.result.value as { hash: string; contractStatus: string; transactionStatus: string };
    };
    const p1 = await proof(request.requestId), p2 = await proof(replacement.requestId);
    assert.deepEqual([p1.hash, p1.contractStatus, p1.transactionStatus], [hash, 'ready', 'mined-success']);
    assert.deepEqual([p2.hash, p2.contractStatus, p2.transactionStatus], [replacementHash, 'ready', 'unknown']);
    assert.equal(readWallet(f.dir)?.deploy, undefined);
    assert.ok(readWallet(f.dir)?.deploymentChecks?.length);
    await f.stop();
    db.exec('DROP TRIGGER lose_final_deploy_receipt');
    f.reopen();
    assert.equal(readWallet(f.dir)?.deploymentChecks, undefined);
    assert.equal((await proof(request.requestId)).transactionStatus, 'mined-success');
    assert.equal((await proof(replacement.requestId)).transactionStatus, 'unknown');
    assert.equal(f.chain.state.sent.length, 2);
  } finally { db.close(); }
});

test('MEV 同一交易哈希的两次部署保留各自的节点答复和原会话', async t => {
  const f = setup(t);
  const first = { confirm: OPERATOR, requestId: randomUUID() }, second = { ...first, requestId: randomUUID() };
  await f.views().setup({ privateKey: KEY, owner: OWNER });
  f.chain.state.send = 'reject-definite';
  await assert.rejects(f.views().deploy(first, 'alice'), { code: 'rejected' });
  assert.equal(readWallet(f.dir)?.deploy, undefined);
  f.chain.state.send = 'accept';
  await f.views().deploy(second, 'bob');
  const proof = async (requestId: string, subject: string) => {
    const status = await f.views().tradeRequestStatus!('deploy', requestId, subject);
    assert.ok(status.state === 'accepted' && status.result.state === 'available');
    return status.result.value as { sendStatus: string; hash: string };
  };
  const verify = async () => {
    const p1 = await proof(first.requestId, 'alice'), p2 = await proof(second.requestId, 'bob');
    assert.equal(p1.hash, p2.hash);
    assert.equal(p2.hash, f.chain.state.sent[0]?.hash);
    assert.equal(p1.sendStatus, 'rejected');
    assert.equal(p2.sendStatus, 'acknowledged');
    assert.deepEqual(await f.views().tradeRequestStatus!('deploy', first.requestId, 'bob'), { state: 'unknown' });
  };
  await verify();
  await f.stop();
  f.reopen();
  await verify();
  assert.equal(f.chain.state.calls.filter(call => call === 'eth_sendRawTransaction').length, 2);
});

for (const failedStore of ['receipt', 'wallet'] as const) {
  test(`MEV 节点拒收遇到 ${failedStore} 写故障仍保留原号并可在重启恢复`, async t => {
    const f = setup(t);
    const request = { requestId: randomUUID(), confirm: OPERATOR }, subject = 'owner';
    await f.views().setup({ privateKey: KEY, owner: OWNER });
    f.chain.state.send = 'reject-definite';
    const stateProof = async () => {
      const status = await f.views().tradeRequestStatus!('deploy', request.requestId, subject);
      assert.ok(status.state === 'accepted' && status.result.state === 'available');
      return status.result.value as { sendStatus: string; contractStatus: string };
    };
    const rename = fs.renameSync;
    let failures = 0;
    const db = new DatabaseSync(join(f.dir, MEV_FILE));
    try {
      // Initialize the receipt schema before injecting a late write failure.
      await assert.rejects(f.views().deploy({ requestId: randomUUID(), confirm: OWNER }, subject), { code: 'confirm_required' });
      if (failedStore === 'receipt') {
        db.exec("CREATE TRIGGER fail_send_receipt BEFORE UPDATE ON domain_trade_requests WHEN json_extract(NEW.accepted, '$.value.sendStatus')='rejected' BEGIN SELECT RAISE(ABORT, 'send receipt failed'); END");
        await assert.rejects(f.views().deploy(request, subject), { code: 'rejected' });
        assert.equal(readWallet(f.dir)?.deploy, undefined);
        assert.equal(readWallet(f.dir)?.deploymentSend?.requestId, request.requestId);
        db.exec('DROP TRIGGER fail_send_receipt');
      } else {
        const replacement = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
          if (to === f.file()) {
            const next = JSON.parse(fs.readFileSync(from, 'utf8'));
            if (!next.deploy && !next.stagedDeploy) {
              failures++;
              throw Object.assign(new Error('restore wallet failed'), { code: 'EIO' });
            }
          }
          return rename(from, to);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(f.views().deploy(request, subject), { code: 'storage' });
          assert.equal(failures, 1);
          assert.equal(readWallet(f.dir)?.deploy?.requestId, request.requestId);
        } finally { replacement.mock.restore(); syncBuiltinESMExports(); }
      }
      const sp1 = await stateProof();
      assert.deepEqual([sp1.sendStatus, sp1.contractStatus], ['rejected', 'not-started']);
      assert.equal(f.chain.state.sent.length, 0);
      await f.stop();
      f.reopen();
      assert.equal(f.state().setup.stage, 'wallet');
      assert.equal(readWallet(f.dir)?.deploymentSend, undefined);
      const sp2 = await stateProof();
      assert.deepEqual([sp2.sendStatus, sp2.contractStatus], ['rejected', 'not-started']);
      await f.views().deploy(request, subject);
      assert.equal(f.chain.state.calls.filter(call => call === 'eth_sendRawTransaction').length, 1);
    } finally { db.close(); }
  });
}

test('MEV 初始回执写入失败时没有发包，重开也没有伪造的在途部署', async t => {
  const f = setup(t);
  const subject = 'owner', request = { confirm: OPERATOR, requestId: randomUUID() };
  f.start();
  await f.views().setup({ privateKey: KEY, owner: OWNER });
  // One numbered failure creates the journal and proves a refused preflight by its own number.
  f.chain.state.balance = 1n;
  await f.views().rpc({ rpcUrl: SECRET_RPC });
  const denied = { ...request, requestId: randomUUID() };
  await assert.rejects(f.views().deploy(denied, subject), { code: 'low_balance' });
  assert.deepEqual(await f.views().tradeRequestStatus!('deploy', denied.requestId, subject), { state: 'rejected', code: 'precondition_failed' });
  await assert.rejects(f.views().deploy(denied, subject), { code: 'low_balance' });
  f.chain.state.balance = 10n ** 16n;

  const db = new DatabaseSync(join(f.dir, MEV_FILE));
  try {
    db.exec("CREATE TRIGGER lose_initial_deploy_receipt BEFORE UPDATE ON domain_trade_requests WHEN NEW.operation='deploy' BEGIN SELECT RAISE(ABORT, 'initial receipt write failed'); END");
    await assert.rejects(f.views().deploy(request, subject), /initial receipt write failed/);
    assert.equal(f.chain.state.sent.length, 0);
    assert.equal(readWallet(f.dir)?.deploy, undefined);
    assert.equal(readWallet(f.dir)?.stagedDeploy, undefined);
    await f.stop();
    f.reopen();
    assert.equal(f.state().setup.stage, 'wallet');
    assert.deepEqual(await f.views().tradeRequestStatus!('deploy', request.requestId, subject), { state: 'unknown' });
  } finally { db.close(); }
});

test('MEV 编号停止经执行服务 HTTP 分发，在 SQLite 写锁内应答、去重，解锁后保存原会话', async t => {
  let signs = 0;
  const f = setup(t, { config: { executor: contractAddress(OPERATOR, 0), owner: OWNER }, secrets: { rpcUrl: SECRET_RPC, privateKey: KEY } },
    0, () => { signs++; throw new Error('停止测试意外进入签名'); });
  f.chain.state.deployed = true;
  f.start();
  await f.until(view => view.mode === 'observe' && !!view.head && !!view.wallet, '引擎就绪');
  const harness = createHarness();
  t.after(() => harness.dispose());
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'offline-mev-stop', session: SESSION,
    moduleHttp: registerModuleHttp([mevHttp(f.views())]), tradeRequests: { mev: mevTradeRequests(f.views()) } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
  const headers = { cookie: `${sessionCookieName(port)}=${SESSION}`, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const post = async (path: `/api/${string}`, body: unknown) => fetch(base + tradeRequestWritePath(path), { method: 'POST', headers, body: JSON.stringify(body) });
  const startId = randomUUID(), stopId = randomUUID();
  const lookup = async () => (await (await fetch(base + TRADE_REQUEST_STATUS_PATH + '?' + new URLSearchParams({
    domain: 'mev', operation: 'live-stop', requestId: stopId,
  }), { headers })).json()) as TradeRequestStatus;
  assert.equal((await post('/api/mev/live/start', { requestId: startId, confirm: OPERATOR })).status, 200);
  const liveSession = f.state().liveSession;
  assert.ok(liveSession);
  const command = { requestId: stopId, liveSession };
  const blocker = new DatabaseSync(join(f.dir, MEV_FILE));
  try {
    blocker.exec('BEGIN IMMEDIATE');
    assert.equal(((await (await post('/api/mev/live/stop', { requestId: startId, liveSession })).json()) as { code: string }).code, 'request_reused');
    const at = performance.now();
    const reply = await post('/api/mev/live/stop', command);
    const ms = performance.now() - at;
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { mode: 'observe' });
    assert.ok(ms < SEND_WINDOW_MS, `持锁 HTTP 停止耗时 ${ms} ms`);
    t.diagnostic(`持锁 v1 HTTP 停止 ${ms.toFixed(2)} ms`);
    const immediate = await lookup();
    assert.equal(immediate.state, 'accepted');
    assert.deepEqual(immediate.receipt.reference, { kind: 'mev-live-session', id: liveSession });
    assert.equal(blocker.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId), undefined);
    assert.deepEqual(await (await post('/api/mev/live/stop', command)).json(), { mode: 'observe' });
    for (const path of ['/api/mev/live/start', '/api/mev/setup/deploy'] as const) {
      assert.equal(((await (await post(path, { requestId: stopId, confirm: OPERATOR })).json()) as { code: string }).code, 'request_reused');
    }
    assert.equal(((await (await post('/api/mev/live/stop', { ...command, liveSession: randomUUID() })).json()) as { code: string }).code, 'request_reused');
  } finally { blocker.close(); }
  const verifyDb = new DatabaseSync(join(f.dir, MEV_FILE));
  try {
    for (let i = 0; i < 150 && !verifyDb.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId)?.accepted; i++) {
      await pause(20);
    }
    assert.ok(verifyDb.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId)?.accepted, '主库解锁后异步补刷回执落盘');
  } finally { verifyDb.close(); }
  const proof = await lookup();
  assert.equal(proof.state, 'accepted');
  assert.deepEqual(proof.receipt.reference, { kind: 'mev-live-session', id: liveSession });
  assert.deepEqual([signs, f.chain.state.sent.length], [0, 0]);
});

for (const retryLocked of [false, true]) test(`MEV 停止补写前重启仍能恢复，原号不会停止新会话（补记库${retryLocked ? '先被占用' : '可写'}）`, async t => {
  const f = setup(t, { config: { executor: contractAddress(OPERATOR, 0), owner: OWNER }, secrets: { rpcUrl: SECRET_RPC, privateKey: KEY } });
  f.chain.state.deployed = true;
  f.start();
  await f.until(view => view.mode === 'observe' && !!view.head && !!view.wallet, '引擎就绪');
  const subject = 'owner', startId = randomUUID(), id = randomUUID();
  await f.views().start({ confirm: OPERATOR, requestId: startId }, subject);
  const start = await f.views().tradeRequestStatus!('live-start', startId, subject);
  assert.equal(start.state, 'accepted');
  const session = f.state().liveSession!;
  const command = { requestId: id, liveSession: session };
  const read = () => Promise.resolve(f.views().tradeRequestStatus!('live-stop', id, subject));
  const lock = new DatabaseSync(join(f.dir, MEV_FILE));
  const side = retryLocked ? new DatabaseSync(join(f.dir, 'mev-stop-retries.sqlite')) : undefined;
  try {
    lock.exec('BEGIN IMMEDIATE');
    side?.exec('BEGIN IMMEDIATE');
    await f.views().stop(command, subject);
    assert.equal((await read()).state, 'accepted');
    assert.equal(lock.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(id), undefined);
    if (side) {
      side.exec('ROLLBACK');
      await f.until(() => !!side.prepare("SELECT 1 FROM sqlite_schema WHERE name='stops'").get()
        && !!side.prepare('SELECT 1 FROM stops WHERE id=?').get(id), '主库仍锁住时重试保存去重标记');
      assert.equal((await read()).state, 'accepted');
    }
    await f.stop();
  } finally { side?.close(); lock.close(); }
  f.tick(5_000);
  f.reopen(); f.start();
  await f.until(view => view.mode === 'observe' && !!view.head && !!view.wallet, '重启观察');
  await f.views().start({ confirm: OPERATOR });
  await assert.rejects(Promise.resolve(f.views().stop(command, 'different-owner')), { code: 'request_reused' });
  assert.deepEqual(await f.views().stop(command, subject), { mode: 'observe' });
  assert.equal(f.state().mode, 'live');
  let proof = await read();
  for (let i = 0; i < 200 && proof.state !== 'accepted'; i++) { await pause(20); proof = await read(); }
  assert.equal(proof.state, 'accepted');
  assert.equal(proof.receipt.reference.id, session);
  assert.equal(proof.receipt.acceptedAt, start.receipt.acceptedAt, '沿用原停止时的夹具时钟，补记时已经前进 5 秒');
  assert.equal((await f.views().tradeRequestStatus!('live-stop', id, 'different-owner')).state, 'unknown');
  assert.deepEqual(await f.views().stop(command, subject), { mode: 'observe' });
  assert.equal(f.state().mode, 'live');
});

for (const [write, refusal] of [['INSERT', "ABORT, 'receipt store full'"], ['UPDATE', "ABORT, 'receipt store full'"], ['UPDATE', 'IGNORE']]) test(`MEV 回执库拒绝 ${write} (${refusal}) 时仍停发，原库恢复后补记`, async t => {
  const executor = contractAddress(OPERATOR, 0);
  const f = setup(t, { config: { executor, owner: OWNER }, secrets: { rpcUrl: SECRET_RPC, privateKey: KEY } });
  f.chain.state.deployed = true;
  f.start();
  const ready = await f.until(view => view.mode === 'observe' && !!view.head && !!view.wallet, '引擎已读到链上状态');
  const subject = 'owner', startId = randomUUID();
  await f.views().start({ confirm: OPERATOR, fault: ready.fault, haltReason: ready.haltReason, requestId: startId }, subject);
  const liveSession = f.state().liveSession;
  assert.ok(liveSession);
  const db = new DatabaseSync(join(f.dir, MEV_FILE));
  try {
    db.exec(`CREATE TRIGGER fail_live_stop BEFORE ${write} ON domain_trade_requests WHEN NEW.operation='live-stop' BEGIN SELECT RAISE(${refusal}); END`);
    await assert.rejects(Promise.resolve(f.views().stop({ requestId: startId, liveSession }, subject)), { code: 'request_reused' });
    await assert.rejects(Promise.resolve(f.views().stop({ requestId: randomUUID(), liveSession: randomUUID() }, subject)), { code: 'stale' });
    assert.equal(f.state().mode, 'live');
    const stopId = randomUUID();
    assert.deepEqual(await f.views().stop({ requestId: stopId, liveSession }, subject), { mode: 'observe' });
    const pendingRead = await f.views().tradeRequestStatus!('live-stop', stopId, subject);
    assert.equal(pendingRead.state, 'accepted');
    assert.equal(db.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId)?.accepted, write === 'INSERT' ? undefined : null);
    await f.stop();
    f.reopen();
    f.start();
    await f.until(view => view.mode === 'observe', '重启保持观察');
    assert.equal((await f.views().tradeRequestStatus!('live-stop', stopId, subject)).state, 'accepted');
    assert.equal(db.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId)?.accepted, write === 'INSERT' ? undefined : null);
    db.exec('DROP TRIGGER fail_live_stop');
    for (let i = 0; i < 200 && !db.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId)?.accepted; i++) {
      await pause(20);
    }
    assert.ok(db.prepare('SELECT accepted FROM domain_trade_requests WHERE id=?').get(stopId)?.accepted, '原库恢复后补记停止至主库');
    const recovered = await f.views().tradeRequestStatus!('live-stop', stopId, subject);
    assert.equal(recovered.state, 'accepted', '原库恢复后补记停止');
    assert.equal(f.chain.state.sent.length, 0);
  } finally { db.close(); }
});

test('部署没成：nonce 被用掉而地址上没有预期代码，连续几轮后清掉记录并说明，可以重新部署', async t => {
  const { chain, state, until, start, views } = setup(t);
  start();
  await views().setup({ privateKey: KEY, owner: OWNER });
  await views().deploy({ confirm: OPERATOR });
  // 读不到代码的轮次不算「没有代码」：节点应答不全时一直等。
  chain.state.failCode = true;
  chain.mine(chain.state.sent[0]!.hash, 'reverted'); // nonce 前进，合约不存在
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(state().setup.stage, 'deploying');
  chain.state.failCode = false;
  const failed = await until(view => view.setup.stage === 'wallet' && view.setup.error !== null, '判定部署没成');
  assert.match(failed.setup.error!, /部署交易没有成功/);
  assert.equal(state().setup.deploy, null);
});

test('由配置文件管理时：页面不能录入、部署、换节点或移除；数据目录里的钱包文件不被采用', async t => {
  const executor = '0x00000000000000000000000000000000004d4556';
  const { dir, state, views, lines } = setup(t, { config: { executor, owner: OWNER }, secrets: { rpcUrl: SECRET_RPC, privateKey: KEY } });
  assert.deepEqual([state().setup.stage, state().setup.managed, state().setup.operator, state().setup.rpcHost], ['ready', true, OPERATOR, 'base.example.invalid']);
  for (const run of [() => views().setup({ privateKey: KEY, owner: OWNER }), () => views().deploy({ confirm: OPERATOR }), () => views().reset({ confirm: OPERATOR }), () => views().rpc({ rpcUrl: null })])
    assert.equal(await code(run), 'managed');
  assert.equal(readWallet(dir), null);
  assert.ok(!LEAK.test(JSON.stringify(state())) && !LEAK.test(lines.join('\n')));
});

test('启动时：清掉写钱包文件留下的临时文件；热钱包与平台账户相同时不采用', t => {
  const { dir, file } = setup(t);
  writeWallet(dir, { privateKey: KEY, owner: OWNER });
  writeFileSync(`${file()}.abc123.tmp`, JSON.stringify({ privateKey: KEY, owner: OWNER }));
  const lines: string[] = [];
  const mev = openMev({ others: [OPERATOR.toUpperCase().replace('0X', '0x')] }, dir, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }, { log: line => lines.push(line), notify: () => undefined });
  const view = mev.views.state() as State;
  assert.deepEqual(readdirSync(dir), [WALLET_FILE]);
  assert.deepEqual([view.setup.stage, view.setup.operator], ['none', null]);
  assert.match(view.setup.error!, /专用/);
  assert.ok(!LEAK.test(lines.join('\n')));
  mev.shutdown();
});

test('钱包文件损坏：模块回到未录入并说明原因，重新录入会覆盖它', async t => {
  const { dir, file } = setup(t);
  writeFileSync(file(), '{"privateKey":"4c0883a6');
  const lines: string[] = [];
  const mev = openMev({}, dir, { fetchImpl: async () => { throw new TypeError('fetch failed'); } }, { log: line => lines.push(line), notify: () => undefined });
  const view = mev.views.state() as State;
  assert.equal(view.setup.stage, 'none');
  assert.match(view.setup.error!, /mev-wallet\.json/);
  assert.ok(!LEAK.test(JSON.stringify(view)) && !LEAK.test(lines.join('\n')));
  const saved = await mev.views.setup({ privateKey: KEY, owner: OWNER }) as State;
  assert.deepEqual([saved.setup.stage, saved.setup.error, saved.setup.wallet], ['wallet', null, null]);
  assert.match(saved.setup.rpcError!, /./);
  assert.deepEqual(readWallet(dir), { privateKey: KEY, owner: OWNER });
  assert.equal(JSON.parse(readFileSync(file(), 'utf8')).owner, OWNER);
  mev.shutdown();
});

test('P1-8 无 requestId 停止实盘仍校验并透传 liveSession，旧会话号返回 stale 且不误停新实盘', async t => {
  const executor = contractAddress(OPERATOR, 0);
  const f = setup(t, { config: { executor, owner: OWNER }, secrets: { rpcUrl: SECRET_RPC, privateKey: KEY } });
  f.chain.state.deployed = true;
  f.start();
  await f.until(view => view.mode === 'observe' && view.head !== null && view.wallet !== null, '引擎就绪');

  // 开启实盘会话 S1 -> 停止 -> 开启实盘会话 S2
  await f.views().start({ confirm: OPERATOR });
  assert.equal(f.state().mode, 'live');
  const session1 = f.state().liveSession!;
  assert.ok(session1);
  await f.views().stop({ liveSession: session1 });
  assert.equal(f.state().mode, 'observe');

  await f.views().start({ confirm: OPERATOR, haltReason: f.state().haltReason });
  assert.equal(f.state().mode, 'live');
  const session2 = f.state().liveSession!;
  assert.notEqual(session2, session1);

  // 不带 requestId 传旧会话 S1：必须返回 409 stale，且 S2 继续处于 live
  assert.equal(await code(() => f.views().stop({ liveSession: session1 })), 'stale');
  assert.equal(f.state().mode, 'live');
  assert.equal(f.state().liveSession, session2);

  // 非法格式 liveSession 返回 400 ContractError，不误停
  let badErr: unknown = null;
  try { await f.views().stop({ liveSession: 'not-a-uuid' }); } catch (err) { badErr = err; }
  assert.ok(badErr instanceof ContractError && badErr.status === 400, `非法 liveSession 须抛 400 ContractError，实得 ${String(badErr)}`);
  assert.equal(f.state().mode, 'live');

  // 传入当前会话 S2 正常停止；省略 liveSession 仍作为紧急停止无条件生效
  await f.views().stop({ liveSession: session2 });
  assert.equal(f.state().mode, 'observe');
  await f.views().start({ confirm: OPERATOR, haltReason: f.state().haltReason });
  assert.equal(f.state().mode, 'live');
  await f.views().stop({});
  assert.equal(f.state().mode, 'observe');
});

test('P2-19：mev-worker-deploy.json 严格结构校验、原子写落盘且启动清理遗留 .tmp.*', async t => {
  const { dir, chain } = setup(t);
  const workerPending = { owner: OWNER, privateKey: KEY, rpcUrl: SECRET_RPC };
  const deployFile = join(dir, 'mev-worker-deploy.json');
  const staleTmp1 = join(dir, 'mev-worker-deploy.json.tmp.stale-uuid');
  const staleTmp2 = join(dir, 'mev-worker-deploy.json.deadbeef.tmp');
  writeFileSync(staleTmp1, '{"partial":true}');
  writeFileSync(staleTmp2, '{"partial":true}');

  // 1) 启动自动清理遗留 .tmp.* 文件
  const cleanMev = openMev({ workerPending }, dir, { fetchImpl: chain.fetchImpl }, { log: () => undefined, notify: () => undefined });
  assert.equal(existsSync(staleTmp1), false, '启动必须清理 mev-worker-deploy.json.tmp.* 遗留临时文件');
  assert.equal(existsSync(staleTmp2), false, '启动必须清理 mev-worker-deploy.json.*.tmp 遗留临时文件');
  cleanMev.shutdown();

  // 2) 非法结构（坏 executor、坏 deploy、坏 deploymentSend、坏 deploymentChecks、非法 JSON）全部拒绝采信并记录错误
  const badPayloads = [
    '{broken-json',
    '[]',
    JSON.stringify({ operator: 'not-an-address', owner: OWNER }),
    JSON.stringify({ operator: OPERATOR, owner: OWNER, executor: 'not-an-address' }),
    JSON.stringify({ operator: OPERATOR, owner: OWNER, deploy: { nonce: -1, hash: '0x12', maxFeePerGas: 'abc', maxPriorityFeePerGas: '1', at: 1 } }),
    JSON.stringify({ operator: OPERATOR, owner: OWNER, deploymentSend: { requestId: 'bad', hash: '0x12', sendStatus: 'acknowledged' } }),
    JSON.stringify({ operator: OPERATOR, owner: OWNER, deploymentChecks: [{ nonce: 0, owner: 'bad', contractStatus: 'ready', outcomes: {} }] }),
  ];
  for (const payload of badPayloads) {
    writeFileSync(deployFile, payload);
    const logs: string[] = [];
    const mev = openMev({ workerPending }, dir, { fetchImpl: chain.fetchImpl }, { log: line => logs.push(line), notify: () => undefined });
    const view = mev.views.state() as State;
    assert.equal(view.setup.stage, 'wallet', `损坏的 mev-worker-deploy.json 不得被采信：${payload}`);
    assert.match(view.setup.error ?? '', /mev-worker-deploy\.json/);
    assert.ok(logs.some(l => l.includes('读取 Worker 部署状态失败')));
    mev.shutdown();
  }

  // 3) 正常部署写入 mev-worker-deploy.json（openSync+writeSync+fsyncSync+renameSync），重启可完整恢复且无残留 .tmp
  rmSync(deployFile, { force: true });
  const mev1 = openMev({ workerPending }, dir, { fetchImpl: chain.fetchImpl }, { log: () => undefined, notify: () => undefined });
  await mev1.views.deploy({ confirm: OPERATOR });
  const deployedHash = (mev1.views.state() as State).setup.deploy?.hash;
  assert.ok(deployedHash && /^0x[0-9a-f]{64}$/i.test(deployedHash));
  mev1.shutdown();

  assert.equal(existsSync(deployFile), true);
  const persisted = JSON.parse(readFileSync(deployFile, 'utf8')) as { operator: string; owner: string; deploy?: { hash: string } };
  assert.equal(persisted.operator, OPERATOR);
  assert.equal(persisted.owner, OWNER);
  assert.equal(persisted.deploy?.hash, deployedHash);

  const mev2 = openMev({ workerPending }, dir, { fetchImpl: chain.fetchImpl }, { log: () => undefined, notify: () => undefined });
  const recovered = mev2.views.state() as State;
  assert.equal(recovered.setup.stage, 'deploying');
  assert.equal(recovered.setup.deploy?.hash, deployedHash);
  assert.equal(recovered.setup.error, null);
  mev2.shutdown();
});

test('R3 #90 / #277: install-mev-worker.sh 首次失败先停止并禁用再删 unit 与 daemon-reload，restore_atomic 保留 rm 退出码', () => {
  const scriptPath = join(process.cwd(), 'deploy', 'install-mev-worker.sh');
  const script = readFileSync(scriptPath, 'utf8').replace(/\r\n/g, '\n');

  // 1) restore_atomic 必须透传 rm 真实退出码，不得以 return 0 掩盖删除失败
  assert.match(script, /if \[\[ ! -f "\$src" \]\]; then rm -f -- "\$dst"; return \$\?; fi/);
  assert.doesNotMatch(script, /if \[\[ ! -f "\$src" \]\]; then rm -f -- "\$dst"; return 0; fi/);

  // 脚本安装失败后仍在 EXIT 处理器中回读，not-found 明确区分正常缺失和查询报错。
  const readState = script.match(/read_worker_state\(\)\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  assert.match(readState, /\[\[ \$rc == 0 \|\| \$rc == 4 \]\] \|\| return 1[\s\S]*service_enabled=not-found\s+return 0/);

  // 2) 首次安装没有持久链接。停服和移除候选链接都必须早于删除 unit，不能在删除后再 disable。
  //    deploy/test-install.sh 第 8 部分另外核对首次安装、六种原状态的重启与健康检查故障。
  const fnMatch = script.match(/rollback_worker\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '未找到 rollback_worker() 函数定义');
  const body = fnMatch[0];
  const preStopIdx = body.indexOf('steady "$worker_ctl" stop "$SERVICE"');
  const preDisableIdx = body.indexOf('steady "$worker_ctl" disable "$SERVICE"');
  const restoreUnitIdx = body.indexOf('restore_atomic "$backup_dir/unit.service" "$UNIT_FILE"');
  const daemonReloadIdx = body.indexOf('steady "$worker_ctl" daemon-reload');
  assert.ok(preStopIdx > 0 && preDisableIdx > preStopIdx && restoreUnitIdx > preDisableIdx, '首次安装回滚必须在删除 $UNIT_FILE 前先停止再禁用');
  assert.ok(daemonReloadIdx > restoreUnitIdx, 'daemon-reload 必须在恢复/删除 $UNIT_FILE 之后执行');
  assert.doesNotMatch(body.slice(restoreUnitIdx), /\bdisable\b/);
  assert.match(body.slice(daemonReloadIdx), /enabled-runtime[\s\S]*enable --runtime[\s\S]*if \(\(was_active\)\); then\s+steady "\$worker_ctl" restart/);
});
