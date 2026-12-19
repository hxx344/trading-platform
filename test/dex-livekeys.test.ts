// DEX 价差实盘的交易凭据文件（src/varlighter/livekeys.ts，docs/dexspread.md 第 13 节）：严格解析、文件权限、往返、
// 文件损坏时不改动、任何输出都不带私钥。私钥都是固定的假值，不对应任何真实账户；只读写临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addressOf } from '../src/aster/eip712.ts';
import { LIVE_KEYS_FILE, LiveKeysError, accountHashOf, createLiveKeysStore, effectiveEntropyKey, entropyKey, keyVenueOf, parseLiveKeys } from '../src/varlighter/livekeys.ts';
import { agentResponse } from './fixtures/dex-agent.ts';
import { VarLighterError, createVarLighterEngine } from '../src/varlighter/engine.ts';
import { localDexForward, varLighterViews } from '../src/dex/host.ts';
import type { LivePosition } from '../src/varlighter/live.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';

// 假值：Lighter 的 API 私钥 40 字节，Entropy 的 API 钱包私钥 32 字节。
const LIGHTER_KEY = 'ab'.repeat(40), RH_KEY = 'cd'.repeat(40), ENTROPY_KEY = '11'.repeat(32);
const ADDRESS = '0x00000000000000000000000000000000000000aB';
const SCALP_ADDRESS = '0x00000000000000000000000000000000000000cD';
const ACCOUNT = 987654, RH_ACCOUNT = 876543;
const SECRETS = [LIGHTER_KEY, RH_KEY, ENTROPY_KEY];
const lighter = (extra: Record<string, unknown> = {}) => ({ accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY, ...extra });
const entropy = (extra: Record<string, unknown> = {}) => ({ address: ADDRESS, privateKey: ENTROPY_KEY, ...extra });

function temp(t: test.TestContext, name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** 执行应当被拒的操作，返回报错文本；报错必须是 LiveKeysError 且不带任何私钥片段。 */
function refusal(work: () => unknown, label: string): string {
  try { work(); } catch (error) {
    assert.ok(error instanceof LiveKeysError, `${label}：报错类型应为 LiveKeysError，实际 ${String(error)}`);
    noSecret(error.message, label);
    return error.message;
  }
  return assert.fail(`${label}：应当被拒`);
}
function noSecret(text: string, label: string, extra: string[] = []): void {
  const lower = text.toLowerCase();
  // 整串与任意 16 位的片段都不能出现（片段取开头，假值是重复的两位十六进制）。
  for (const secret of [...SECRETS, ...extra]) assert.ok(!lower.includes(secret.toLowerCase().slice(0, 16)), `${label}：输出里带了私钥`);
}

test('旧文件、撤销、停用竞争及同一主账户的实际 agent 轮换通过正式录入和启用入口核对', async t => {
  const dir = temp(t, 'dex-bind-agent-'), store = openVarLighterStore(path.join(dir, 'varlighter.sqlite')), keys = createLiveKeysStore(dir);
  const owner = ADDRESS.toLowerCase();
  let activeAgent = addressOf('0x' + ENTROPY_KEY), enabled = true;
  let waitRole: Promise<void> | null = null;
  const checked: string[] = [];
  const engine = createVarLighterEngine({ store, liveKeys: keys, now: () => 1000, signerProblem: () => null,
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init.body ?? '{}'));
      if (req.type === 'userRole') { checked.push(req.user); if (waitRole) await waitRole; return Response.json(enabled && req.user === activeAgent ? { role: 'agent', data: { user: owner } } : { role: 'missing' }); }
      if (req.type === 'extraAgents') return Response.json([{ address: activeAgent, name: 'test', validUntil: 20_000 }]);
      throw new Error('这个测试只允许授权查询');
    }, connect: () => ({ readyState: 3, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  const host = localDexForward(varLighterViews({engine, error: null}), () => {});
  const post = (path: string, body: unknown) => host.page({ method: 'POST', path, body, query: [] });
  const on = { on: true, pairs: ['lighter:NVDA|entropy:NVDA'] };
  try {
    keys.set('entropy', entropy());
    enabled = false;
    assert.equal((await post('live/settings', on)).status, 400);
    assert.equal(engine.views.live().settings.on, false);
    assert.equal((await post('live/keys', { venue: 'entropy', ...entropy({ address: activeAgent }) })).status, 400);
    const newKey = '22'.repeat(32);
    activeAgent = addressOf('0x' + newKey); enabled = true;
    assert.equal((await post('live/keys', { venue: 'entropy', ...entropy({ privateKey: newKey }) })).status, 200);
    let release!: () => void;
    waitRole = new Promise<void>(resolve => { release = resolve; });
    const pending = post('live/settings', on);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await post('live/settings', { on: false })).status, 200);
    release(); waitRole = null;
    assert.equal((await pending).status, 409);
    assert.equal(engine.views.live().settings.on, false);
    assert.equal((await post('live/settings', on)).status, 200);
    waitRole = new Promise<void>(resolve => { release = resolve; });
    const oldSettings = post('live/settings', on);
    await new Promise(resolve => setImmediate(resolve));
    waitRole = null;
    assert.equal((await post('live/keys', { venue: 'entropy', ...entropy({ privateKey: newKey }) })).status, 200);
    release();
    assert.equal((await oldSettings).status, 409);
    assert.equal(engine.views.live().settings.on, true, '较早的核对不能撤销已通过的新凭据或关闭总开关');
    enabled = false;
    assert.equal((await post('live/settings', on)).status, 400);
    assert.equal(engine.views.live().settings.on, false);
    assert.ok(checked.includes(activeAgent));
  } finally { engine.close(); }
});

test('Entropy 授权限流后自动重查；较早的成功不能覆盖较新的拒绝', async t => {
  const dir = temp(t, 'dex-agent-retry-'), store = openVarLighterStore(path.join(dir, 'state.sqlite')), keys = createLiveKeysStore(dir);
  keys.set('entropy', entropy());
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  let time = 1_000, calls = 0, mode: 'limit' | 'ok' | 'slow' | 'deny' = 'limit';
  const engine = createVarLighterEngine({ store, liveKeys: keys, now: () => time, signerProblem: () => null, fetchImpl: async (_url, init) => {
    const req = JSON.parse(String(init.body));
    if (req.type === 'userRole') {
      calls++;
      if (mode === 'limit') return new Response(null, { status: 429 });
      if (mode === 'deny') return Response.json({ role: 'missing' });
      if (mode === 'slow') { entered(); await gate; }
    }
    return agentResponse(req.type, ADDRESS) ?? assert.fail('仅允许离线授权核对');
  } });
  const forward = localDexForward(varLighterViews({ engine, error: null }), () => {});
  const enable = () => forward.page({ method: 'POST', path: 'live/settings', query: [], body: { on: true, pairs: ['lighter:NVDA|entropy:NVDA'] } });
  const problem = () => engine.views.orderBench().venues.find(v => v.venue === 'entropy')?.venueProblem;
  try {
    assert.equal((await enable()).status, 400);
    assert.match(problem() ?? '', /暂时无法/);
    mode = 'ok'; time += 999;
    assert.match(problem() ?? '', /暂时无法/);
    assert.equal(calls, 1);
    time++;
    for (let i = 0; i < 8; i++) problem();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([calls, problem()], [2, null], '读数自动核实，轮询没有重复派发');
    mode = 'slow';
    const earlier = enable(); await waiting;
    mode = 'deny'; assert.equal((await enable()).status, 400);
    release(); assert.equal((await earlier).status, 409);
    assert.match(problem() ?? '', /未确认/);
    assert.equal(engine.views.live().settings.on, false);
    mode = 'ok'; time += 30_000; problem();
    assert.equal(calls, 4, '交易所明确拒绝采用较长退避');
    time += 30_000; problem();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([calls, problem()], [5, null]);
    assert.equal((await enable()).status, 200);
    mode = 'limit';
    assert.equal((await enable()).status, 400);
    assert.match(problem() ?? '', /暂时无法/);
    assert.equal(engine.views.live().settings.on, true, '刷新已开服务遭遇限流时，暂停相关场所并保留现有总开关');
    mode = 'ok'; time += 1_000; problem();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(problem(), null);
  } finally { engine.close(); }
});

test('Entropy 下单复用 60 秒内的授权核对：命中不查询、核对在途照发、拒绝与过期与移除凭据立即拦下已准备的单', async t => {
  const dir = temp(t, 'dex-agent-cache-'), store = openVarLighterStore(path.join(dir, 'state.sqlite')), keys = createLiveKeysStore(dir);
  keys.set('entropy', entropy());
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  let time = 1_000, calls = 0, mode: 'ok' | 'slow' | 'deny' = 'ok';
  const engine = createVarLighterEngine({ store, liveKeys: keys, now: () => time, signerProblem: () => null, fetchImpl: async (_url, init) => {
    const req = JSON.parse(String(init.body));
    if (req.type === 'userRole') {
      calls++;
      if (mode === 'deny') return Response.json({ role: 'missing' });
      if (mode === 'slow') { entered(); await gate; }
    }
    return agentResponse(req.type, ADDRESS) ?? assert.fail('仅允许离线授权核对');
  } });
  const forward = localDexForward(varLighterViews({ engine, error: null }), () => {});
  const enable = () => forward.page({ method: 'POST', path: 'live/settings', query: [], body: { on: true, pairs: ['lighter:NVDA|entropy:NVDA'] } });
  try {
    assert.equal((await enable()).status, 200);
    assert.equal(calls, 1);
    const prepared = await engine.entropyAgentGuard();
    time += 10_000;
    (await engine.entropyAgentGuard())();
    prepared();
    assert.equal(calls, 1, '60 秒内下单不再查询授权');
    mode = 'slow';
    const earlier = enable(); await waiting;
    prepared();
    (await engine.entropyAgentGuard())();
    assert.equal(calls, 2, '核对在途时已准备的单照发，取守卫也不等它');
    mode = 'deny';
    assert.equal((await enable()).status, 400);
    assert.throws(prepared, /失效或过期/, '较新的拒绝立即拦下已准备的单');
    release(); assert.equal((await earlier).status, 409);
    assert.throws(prepared, /失效或过期/, '被取代的较早成功不能恢复');
    await assert.rejects(engine.entropyAgentGuard());
    mode = 'ok'; time += 61_000;
    assert.equal((await enable()).status, 200);
    const fresh = await engine.entropyAgentGuard();
    fresh();
    time += 60_000;
    assert.throws(fresh, /失效或过期/, '满 60 秒的结果不再放行');
    const before = calls;
    const renewed = await engine.entropyAgentGuard();
    renewed();
    assert.equal(calls, before + 1, '过期后下单当场重新核对');
    await engine.views.liveSettings({ on: false });
    await engine.views.liveKeysRemove({ venue: 'entropy' });
    assert.equal(keys.read().keys.entropy, undefined);
    assert.throws(renewed, /失效或过期/, '移除凭据后已准备的单不发');
  } finally { engine.close(); }
});

test('Entropy 授权后台补核：只在会有 Entropy 下单时补核，失败期间与停服后不补核；被取代的拒绝也作废记住的成功', async t => {
  const dir = temp(t, 'dex-agent-refresh-'), store = openVarLighterStore(path.join(dir, 'state.sqlite')), keys = createLiveKeysStore(dir);
  keys.set('entropy', entropy());
  let time = 1_000, calls = 0, mode: 'ok' | 'deny' | 'hold' = 'ok';
  const held: Array<(deny: boolean) => void> = [];
  const engine = createVarLighterEngine({ store, liveKeys: keys, now: () => time, signerProblem: () => null,
    connect: () => ({ readyState: 3, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init.body));
      if (req.type === 'userRole') {
        calls++;
        let deny = mode === 'deny';
        if (mode === 'hold') deny = await new Promise<boolean>(resolve => held.push(resolve));
        if (deny) return Response.json({ role: 'missing' });
      }
      return agentResponse(req.type, ADDRESS) ?? assert.fail('仅允许离线授权核对');
    } });
  const forward = localDexForward(varLighterViews({ engine, error: null }), () => {});
  const settings = (body: unknown) => forward.page({ method: 'POST', path: 'live/settings', query: [], body });
  const enable = () => settings({ on: true, pairs: ['lighter:NVDA|entropy:NVDA'] });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const tick = async () => { engine.entropyAgentTick(); await settle(); };
  let open = true;
  try {
    engine.startStreams();
    assert.equal((await enable()).status, 200);
    assert.equal(calls, 1);
    time += 29_999; await tick();
    assert.equal(calls, 1, '未满 30 秒不补核');
    time += 1; await tick();
    assert.equal(calls, 2, '满 30 秒补核');
    await tick();
    assert.equal(calls, 2, '刚补核过不重复');

    const entropyProblem = () => engine.views.orderBench().venues.find(v => v.venue === 'entropy')?.venueProblem ?? null;
    // 被取代的拒绝先到：后台补核 R 在途时重新启用（S）取代它；R 先返回拒绝，记住的成功不能再用，拒绝之前发出的 S 成功也不记下。
    const prepared = await engine.entropyAgentGuard();
    time += 30_000; mode = 'hold';
    await tick();
    const later = enable(); await settle();
    assert.equal(held.length, 2);
    prepared();
    time += 1;
    held[0]!(true); await settle();
    assert.throws(prepared, /失效或过期/, '被取代的拒绝作废记住的成功');
    assert.equal(entropyProblem(), null, '被取代的拒绝不设失败状态');
    held[1]!(false);
    assert.equal((await later).status, 200);
    mode = 'ok';
    let before = calls;
    (await engine.entropyAgentGuard())();
    assert.equal(calls, before + 1, '拒绝之前发出的成功不记下，下单当场重新核对');
    // 被取代的拒绝后到：取代者 S 先成功并记下，R 的拒绝随后到达，S 的成功同样作废。
    time += 30_000; mode = 'hold'; held.length = 0;
    await tick();
    const later2 = enable(); await settle();
    assert.equal(held.length, 2);
    held[1]!(false);
    assert.equal((await later2).status, 200);
    const fromS = await engine.entropyAgentGuard();
    fromS();
    held[0]!(true); await settle();
    assert.throws(fromS, /失效或过期/, '取代者已记下的成功也被随后到达的拒绝作废');
    assert.equal(entropyProblem(), null);
    mode = 'ok'; before = calls;
    (await engine.entropyAgentGuard())();
    assert.equal(calls, before + 1);
    time -= 10_000;
    (await engine.entropyAgentGuard())();
    (await engine.entropyAgentGuard())();
    assert.equal(calls, before + 2, '拒绝之后时钟回拨：新发出的核对照常记下，下单不会每笔都核对');
    time += 10_000;

    assert.equal((await settings({ on: false })).status, 200);
    const off = calls;
    time += 31_000; await tick();
    assert.equal(calls, off, '实盘关着、没有 Entropy 持仓与测速时不补核');

    assert.equal((await enable()).status, 200);
    mode = 'deny'; time += 31_000; await tick();
    assert.match(engine.views.orderBench().venues.find(v => v.venue === 'entropy')?.venueProblem ?? '', /未确认/, '补核拿到拒绝后记下失败');
    const denied = calls;
    time += 31_000; await tick();
    assert.equal(calls, denied, '有待重试的失败时后台不补核');
    mode = 'ok'; time += 61_000;
    assert.equal((await enable()).status, 200);
    engine.close(); open = false;
    const closed = calls;
    time += 31_000; await tick();
    assert.equal(calls, closed, '停服后不补核');
  } finally { if (open) engine.close(); }
});

test('实盘凭据：Lighter 字段严格解析，API 密钥编号与账户编号的保留值被拒', t => {
  const store = createLiveKeysStore(temp(t, 'dex-livekeys-a-'));
  const bad: [string, unknown, RegExp][] = [
    ['不是对象', null, /格式无效/], ['数组', [lighter()], /格式无效/], ['字符串', LIGHTER_KEY, /格式无效/],
    ['未知字段', lighter({ note: 'x' }), /不认识的字段/], ['带场所字段', lighter({ venue: 'lighter' }), /不认识的字段/],
    ['账户编号 0', lighter({ accountIndex: 0 }), /须大于 0/], ['账户编号 "0"', lighter({ accountIndex: '0' }), /须大于 0/],
    ['账户编号为负', lighter({ accountIndex: -1 }), /账户编号/], ['账户编号为小数', lighter({ accountIndex: 1.5 }), /账户编号/],
    ['账户编号缺失', { apiKeyIndex: 5, privateKey: LIGHTER_KEY }, /账户编号/], ['账户编号十六进制', lighter({ accountIndex: '0x10' }), /账户编号/],
    ['账户编号超范围', lighter({ accountIndex: 2 ** 48 }), /账户编号/], ['账户编号前导零', lighter({ accountIndex: '0123' }), /账户编号/],
    ...[0, 1, 2, 3, 255, 256, -1, 4.5, '3', '255', 'x', '', null, undefined, true].map((index): [string, unknown, RegExp] => [`API 密钥编号 ${JSON.stringify(index)}`, lighter({ apiKeyIndex: index }), /API 密钥编号须为 4 到 254/]),
    ['私钥太短', lighter({ privateKey: LIGHTER_KEY.slice(2) }), /80 位十六进制/], ['私钥太长', lighter({ privateKey: LIGHTER_KEY + 'ab' }), /80 位十六进制/],
    ['私钥非十六进制', lighter({ privateKey: 'zz' + LIGHTER_KEY.slice(2) }), /80 位十六进制/], ['私钥是 64 位（钱包私钥）', lighter({ privateKey: ENTROPY_KEY }), /不是钱包私钥/],
    ['私钥不是字符串', lighter({ privateKey: 12345 }), /80 位十六进制/], ['私钥缺失', { accountIndex: ACCOUNT, apiKeyIndex: 5 }, /80 位十六进制/],
    ['私钥中间有空格', lighter({ privateKey: `${LIGHTER_KEY.slice(0, 40)} ${LIGHTER_KEY.slice(40)}` }), /80 位十六进制/],
  ];
  for (const [label, value, pattern] of bad) for (const venue of ['lighter', 'rh'] as const) assert.match(refusal(() => store.set(venue, value), `${venue} ${label}`), pattern, `${venue} ${label}`);
  // RH 上 157 保留，主网上可以用。
  assert.match(refusal(() => store.set('rh', lighter({ apiKeyIndex: 157 })), 'RH 157'), /Lighter RH 上 157 保留/);
  assert.match(refusal(() => store.set('rh', lighter({ apiKeyIndex: '157' })), 'RH "157"'), /157 保留/);
  assert.deepEqual(store.view(), { lighter: false, rh: false, entropy: false, xyz: false, entropy_scalp: false }, '被拒的都没有写入');
  store.set('lighter', lighter({ apiKeyIndex: 157 }));
  assert.equal(store.read().keys.lighter!.apiKeyIndex, 157);
  // 边界值与宽松写法：编号可以是数字文本，私钥可带 0x、大写、首尾空白，存下来统一成小写不带 0x。
  for (const index of [4, 254, '4', ' 254 ']) { store.set('rh', lighter({ apiKeyIndex: index })); assert.equal(store.read().keys.rh!.apiKeyIndex, Number(String(index).trim())); }
  store.set('rh', { accountIndex: ` ${RH_ACCOUNT} `, apiKeyIndex: 6, privateKey: ` 0X${RH_KEY.toUpperCase()} ` });
  assert.deepEqual(store.read().keys.rh, { accountIndex: RH_ACCOUNT, apiKeyIndex: 6, privateKey: RH_KEY });
});

test('实盘凭据：Entropy 字段严格解析，填主钱包私钥时拒绝', t => {
  const store = createLiveKeysStore(temp(t, 'dex-livekeys-b-'));
  const owner = addressOf('0x' + ENTROPY_KEY);
  const bad: [string, unknown, RegExp][] = [
    ['不是对象', 'x', /格式无效/], ['数组', [], /格式无效/], ['未知字段', entropy({ accountIndex: 1 }), /不认识的字段/],
    ['地址太短', entropy({ address: '0x1234' }), /Entropy 账户地址/], ['地址不带 0x', entropy({ address: ADDRESS.slice(2) }), /Entropy 账户地址/],
    ['地址缺失', { privateKey: ENTROPY_KEY }, /Entropy 账户地址/], ['地址非十六进制', entropy({ address: '0x' + 'g'.repeat(40) }), /Entropy 账户地址/],
    ['私钥太短', entropy({ privateKey: ENTROPY_KEY.slice(2) }), /64 位十六进制/], ['私钥太长', entropy({ privateKey: ENTROPY_KEY + '11' }), /64 位十六进制/],
    ['私钥非十六进制', entropy({ privateKey: 'zz' + ENTROPY_KEY.slice(2) }), /64 位十六进制/], ['私钥是 80 位（Lighter 的）', entropy({ privateKey: LIGHTER_KEY }), /64 位十六进制/],
    ['私钥不是字符串', entropy({ privateKey: 7 }), /64 位十六进制/], ['私钥缺失', { address: ADDRESS }, /64 位十六进制/],
    ['私钥为 0（不是有效的 secp256k1 私钥）', entropy({ privateKey: '00'.repeat(32) }), /私钥无效/],
    // 主钱包私钥能提币：私钥对应的地址就是填的主账户地址时拒绝，地址大小写与私钥写法不影响判断。
    ['主钱包私钥', entropy({ address: owner }), /就是主账户的钱包私钥/], ['主钱包私钥（地址大写）', entropy({ address: '0x' + owner.slice(2).toUpperCase() }), /就是主账户的钱包私钥/],
    ['主钱包私钥（私钥带 0x 大写）', entropy({ address: owner.toLowerCase(), privateKey: '0X' + ENTROPY_KEY.toUpperCase() }), /就是主账户的钱包私钥/],
  ];
  for (const [label, value, pattern] of bad) assert.match(refusal(() => store.set('entropy', value), label), pattern, label);
  assert.deepEqual(store.view(), { lighter: false, rh: false, entropy: false, xyz: false, entropy_scalp: false });
  store.set('entropy', { address: ` ${ADDRESS} `, privateKey: ` ${ENTROPY_KEY.toUpperCase()} ` });
  assert.deepEqual(store.read().keys.entropy, { address: ADDRESS.toLowerCase(), privateKey: '0x' + ENTROPY_KEY }, '地址统一小写，私钥统一成 0x 加小写');
  store.set('entropy', entropy({ privateKey: '0x' + ENTROPY_KEY }));
  assert.equal(store.read().keys.entropy!.privateKey, '0x' + ENTROPY_KEY);
});

test('实盘凭据：剥头皮可填子账户所属主账户，主 Entropy 不接受', t => {
  const store = createLiveKeysStore(temp(t, 'dex-livekeys-sub-'));
  const MASTER = '0x' + 'Cd'.repeat(20), agent = addressOf('0x' + ENTROPY_KEY);
  assert.match(refusal(() => store.set('entropy', entropy({ master: MASTER })), '主 Entropy 带 master'), /不认识的字段/);
  const bad: [string, unknown, RegExp][] = [
    ['主账户地址太短', entropy({ master: '0x1234' }), /所属主账户/],
    ['主账户与子账户相同', entropy({ master: ADDRESS.toUpperCase().replace('0X', '0x') }), /不能与所属主账户相同/],
    ['私钥就是所属主账户的钱包私钥', entropy({ master: agent }), /就是主账户的钱包私钥/],
  ];
  for (const [label, value, pattern] of bad) assert.match(refusal(() => store.set('entropy_scalp', value), label), pattern, label);
  assert.equal(store.view().entropy_scalp, false);
  store.set('entropy_scalp', entropy({ master: ` ${MASTER} ` }));
  assert.deepEqual(store.read().keys.entropy_scalp, { address: ADDRESS.toLowerCase(), privateKey: '0x' + ENTROPY_KEY, master: MASTER.toLowerCase() });
  assert.deepEqual(store.accounts().entropy_scalp, { address: ADDRESS.toLowerCase() }, '只读账户仍是交易账户（子账户）地址');
  for (const empty of ['', '  ', null, undefined]) {
    store.set('entropy_scalp', entropy({ master: empty }));
    assert.deepEqual(store.read().keys.entropy_scalp, { address: ADDRESS.toLowerCase(), privateKey: '0x' + ENTROPY_KEY }, '留空即独立主钱包');
  }
});

test('剥头皮子账户凭据经正式录入入口核对归属；只改所属主账户也要重新核对，不沿用已通过的结果', async t => {
  const dir = temp(t, 'dex-sub-agent-'), store = openVarLighterStore(path.join(dir, 'varlighter.sqlite')), keys = createLiveKeysStore(dir);
  const agent = addressOf('0x' + ENTROPY_KEY), sub = SCALP_ADDRESS.toLowerCase(), master = ADDRESS.toLowerCase(), other = '0x' + 'ee'.repeat(20);
  let subMaster: string | null = master, subFails = false;
  const roleAsked: string[] = [];
  const engine = createVarLighterEngine({ store, liveKeys: keys, now: () => 1000, signerProblem: () => null,
    fetchImpl: async (_url, init) => {
      const req = JSON.parse(String(init.body ?? '{}'));
      if (req.type === 'userRole') {
        roleAsked.push(req.user);
        if (req.user === agent) return Response.json({ role: 'agent', data: { user: master } });
        if (req.user === sub) { if (subFails) throw new Error('offline'); return Response.json(subMaster ? { role: 'subAccount', data: { master: subMaster } } : { role: 'user' }); }
        return Response.json({ role: 'missing' });
      }
      if (req.type === 'extraAgents') return Response.json(req.user === master ? [{ address: agent, name: 'test', validUntil: 20_000 }] : []);
      return new Response('{}', { status: 500 });
    }, connect: () => ({ readyState: 3, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
  });
  const host = localDexForward(varLighterViews({engine, error: null}), () => {});
  const post = (path: string, body: unknown) => host.page({ method: 'POST', path, body, query: [] });
  const scalp = (extra: Record<string, unknown> = {}) => ({ venue: 'entropy_scalp', address: SCALP_ADDRESS, privateKey: ENTROPY_KEY, master: ADDRESS, ...extra });
  try {
    subMaster = other;
    assert.equal((await post('live/keys', scalp())).status, 400, '子账户挂在别的主账户下');
    subMaster = null;
    assert.equal((await post('live/keys', scalp())).status, 400, '所填地址不是子账户');
    subMaster = master; subFails = true;
    assert.equal((await post('live/keys', scalp())).status, 400, '子账户归属查不到时不录入');
    assert.equal(keys.view().entropy_scalp, false);
    subFails = false;
    assert.equal((await post('live/keys', scalp())).status, 200);
    assert.deepEqual(keys.read().keys.entropy_scalp, { address: sub, privateKey: '0x' + ENTROPY_KEY, master });
    // 只改所属主账户：API 钱包不属于新填的主账户，必须重新核对并被拒，原凭据保留。
    const before = roleAsked.length;
    assert.equal((await post('live/keys', scalp({ master: other }))).status, 400);
    assert.ok(roleAsked.length > before, '重新向交易所核对，不沿用同地址同私钥已通过的结果');
    assert.equal(keys.read().keys.entropy_scalp!.master, master);
    // 漏填所属主账户：子账户地址被当成主账户，API 钱包归属对不上。
    assert.equal((await post('live/keys', scalp({ master: '' }))).status, 400);
    assert.equal(keys.read().keys.entropy_scalp!.master, master);
    // 主 Entropy 可以就是所属主账户，并共用同一把 API 钱包；子账户地址仍不能与主 Entropy 相同。
    assert.equal((await post('live/keys', { venue: 'entropy', address: ADDRESS, privateKey: ENTROPY_KEY })).status, 200);
    assert.equal((await post('live/keys', { venue: 'entropy', address: ADDRESS, privateKey: ENTROPY_KEY, master: other })).status, 400, '主 Entropy 不接受所属主账户');
  } finally { engine.close(); }
});

test('实盘凭据文件：整体解析拒绝未知版本、未知场所与坏掉的场所', () => {
  assert.deepEqual(parseLiveKeys({ version: 1 }), {});
  assert.deepEqual(parseLiveKeys({ version: 1, lighter: lighter(), rh: lighter({ accountIndex: RH_ACCOUNT, privateKey: RH_KEY }), entropy: entropy() }),
    { lighter: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY }, rh: { accountIndex: RH_ACCOUNT, apiKeyIndex: 5, privateKey: RH_KEY }, entropy: { address: ADDRESS.toLowerCase(), privateKey: '0x' + ENTROPY_KEY } });
  for (const bad of [null, [], 'x', {}, { version: 2 }, { version: '1' }, { version: 1, var: lighter() }, { version: 1, extra: 1 }, { version: 1, lighter: null }, { version: 1, lighter: entropy() },
    { version: 1, entropy: lighter() }, { version: 1, rh: lighter({ apiKeyIndex: 157 }) }, { version: 1, lighter: lighter(), entropy: entropy({ privateKey: 'x' }) }]) refusal(() => parseLiveKeys(bad), JSON.stringify(bad)?.slice(0, 30) ?? 'null');
});

test('实盘凭据：录入与移除往返，文件 600，页面只看到布尔值，账户标识里没有私钥', t => {
  const dir = temp(t, 'dex-livekeys-c-'), file = path.join(dir, LIVE_KEYS_FILE);
  const store = createLiveKeysStore(dir);
  assert.deepEqual([store.read(), store.view(), store.accounts(), existsSync(file)], [{ keys: {}, problem: null }, { lighter: false, rh: false, entropy: false, xyz: false, entropy_scalp: false }, {}, false]);
  store.remove('lighter');
  assert.equal(existsSync(file), false, '本来就没有时移除不建文件');

  store.set('lighter', lighter());
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), [LIVE_KEYS_FILE], '不留临时文件');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, lighter: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY } });
  store.set('entropy', entropy());
  store.set('rh', lighter({ accountIndex: RH_ACCOUNT, apiKeyIndex: 9, privateKey: RH_KEY }));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, '覆盖后仍是 600');
  assert.deepEqual(readdirSync(dir), [LIVE_KEYS_FILE]);
  assert.deepEqual(store.view(), { lighter: true, rh: true, entropy: true, xyz: false, entropy_scalp: false });
  assert.ok(Object.values(store.view()).every(value => typeof value === 'boolean'), '页面只看到布尔值');
  assert.deepEqual(store.accounts(), { lighter: { accountIndex: ACCOUNT }, rh: { accountIndex: RH_ACCOUNT }, entropy: { address: ADDRESS.toLowerCase() } });
  noSecret(JSON.stringify(store.view()), 'view');
  noSecret(JSON.stringify(store.accounts()), 'accounts');
  assert.ok(!JSON.stringify(store.view()).includes(String(ACCOUNT)) && !JSON.stringify(store.view()).includes(ADDRESS.toLowerCase().slice(2)), 'view 不带账户编号与地址');
  assert.deepEqual(store.read().keys, { lighter: { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY }, rh: { accountIndex: RH_ACCOUNT, apiKeyIndex: 9, privateKey: RH_KEY }, entropy: { address: ADDRESS.toLowerCase(), privateKey: '0x' + ENTROPY_KEY } });

  // 另一个实例（进程重启）读到同样的内容。
  assert.deepEqual(createLiveKeysStore(dir).read(), store.read());
  // 替换一个场所不动其余的；被拒的替换不改文件。
  store.set('lighter', lighter({ apiKeyIndex: 7 }));
  assert.deepEqual([store.read().keys.lighter!.apiKeyIndex, store.read().keys.rh!.apiKeyIndex, !!store.read().keys.entropy], [7, 9, true]);
  const before = readFileSync(file, 'utf8');
  refusal(() => store.set('lighter', lighter({ apiKeyIndex: 2 })), '替换被拒');
  assert.equal(readFileSync(file, 'utf8'), before);

  store.remove('rh');
  assert.deepEqual(store.view(), { lighter: true, rh: false, entropy: true, xyz: false, entropy_scalp: false });
  assert.ok(!readFileSync(file, 'utf8').includes(RH_KEY), '移除后文件里不再有这把私钥');
  store.remove('rh');
  assert.deepEqual(store.view(), { lighter: true, rh: false, entropy: true, xyz: false, entropy_scalp: false }, '重复移除无害');
  store.remove('lighter');
  store.remove('entropy');
  assert.deepEqual([existsSync(file), readdirSync(dir), store.read()], [false, [], { keys: {}, problem: null }], '全部移除时删除文件');
  // 剥头皮专用 Entropy 账户与主交易 Entropy 账户各自独立计算 accountHash，互不影响。
  store.set('entropy', entropy());
  store.set('entropy_scalp', { address: SCALP_ADDRESS, privateKey: ENTROPY_KEY });
  assert.deepEqual(store.view(), { lighter: false, rh: false, entropy: true, xyz: false, entropy_scalp: true });
  assert.deepEqual(store.accounts(), { entropy: { address: ADDRESS.toLowerCase() }, entropy_scalp: { address: SCALP_ADDRESS.toLowerCase() } });
  assert.notEqual(accountHashOf('entropy', store.accounts()), accountHashOf('entropy_scalp', store.accounts()));
  assert.notEqual(accountHashOf('entropy', { entropy: { address: ADDRESS.toLowerCase() } }), accountHashOf('entropy_scalp', { entropy_scalp: { address: ADDRESS.toLowerCase() } }), '同地址不同用途的指纹前缀不同');
  store.remove('entropy_scalp');
  store.remove('entropy');
  assert.equal(existsSync(file), false);
});

test('实盘凭据：文件被删除或在服务器上被换掉后，下一次取用就按新的现状（L207）', t => {
  const dir = temp(t, 'dex-livekeys-d-'), file = path.join(dir, LIVE_KEYS_FILE);
  const store = createLiveKeysStore(dir);
  store.set('lighter', lighter());
  store.set('entropy', entropy());
  assert.equal(store.read().keys.lighter!.privateKey, LIGHTER_KEY);
  rmSync(file);
  assert.deepEqual([store.read(), store.view(), store.accounts()], [{ keys: {}, problem: null }, { lighter: false, rh: false, entropy: false, xyz: false, entropy_scalp: false }, {}], '删除文件即吊销，不用缓存');
  // 换成只有 RH 的文件（内容长度不同）：读到新的，不沿用旧缓存。
  writeFileSync(file, JSON.stringify({ version: 1, rh: lighter({ accountIndex: RH_ACCOUNT, privateKey: RH_KEY }) }) + '\n');
  assert.deepEqual([store.view(), store.read().keys.rh?.privateKey, store.read().keys.lighter], [{ lighter: false, rh: true, entropy: false, xyz: false, entropy_scalp: false }, RH_KEY, undefined]);
});

test('实盘凭据：文件读不懂时不使用、说明原因，录入与移除都拒绝且不动文件；报错不带私钥', t => {
  const dir = temp(t, 'dex-livekeys-e-'), file = path.join(dir, LIVE_KEYS_FILE);
  const store = createLiveKeysStore(dir);
  store.set('lighter', lighter());
  const good = readFileSync(file, 'utf8');
  const broken: [string, string, RegExp][] = [
    ['不是 JSON', '坏了', /不是有效的 JSON/],
    // 截断的文件里仍有私钥片段：原因里不能把 JSON 解析器引用的原文带出来。
    ['截断', good.slice(0, good.length - 20), /不是有效的 JSON/],
    ['空文件', '', /不是有效的 JSON/],
    ['版本不认识', JSON.stringify({ version: 2, lighter: lighter() }), /格式无效/],
    ['未知字段', JSON.stringify({ version: 1, lighter: lighter(), other: RH_KEY }), /不认识的字段/],
    ['其中一个场所坏了', JSON.stringify({ version: 1, lighter: lighter(), entropy: entropy({ privateKey: ENTROPY_KEY.slice(4) }) }), /64 位十六进制/],
    ['保留的 API 密钥编号', JSON.stringify({ version: 1, lighter: lighter({ apiKeyIndex: 3 }) }), /API 密钥编号/],
  ];
  for (const [label, content, pattern] of broken) {
    writeFileSync(file, content);
    const read = store.read();
    assert.deepEqual(read.keys, {}, `${label}：整份不用，不挑能读的场所`);
    assert.match(read.problem!, /^实盘凭据文件读不懂，未使用：/, label);
    assert.match(read.problem!, pattern, label);
    noSecret(read.problem!, `${label} 的原因`);
    assert.deepEqual([store.view(), store.accounts()], [{ lighter: false, rh: false, entropy: false, xyz: false, entropy_scalp: false }, {}], label);
    assert.match(refusal(() => store.set('rh', lighter({ privateKey: RH_KEY })), `${label} 时录入`), /请先在服务器上删除 live-keys\.json 再重新录入/);
    assert.match(refusal(() => store.remove('lighter'), `${label} 时移除`), /请先在服务器上删除 live-keys\.json/);
    assert.equal(readFileSync(file, 'utf8'), content, `${label}：被拒的改动不动文件`);
    assert.deepEqual(readdirSync(dir), [LIVE_KEYS_FILE], `${label}：不留临时文件`);
  }
  // 删掉坏文件后可以重新录入。
  rmSync(file);
  assert.deepEqual(store.read(), { keys: {}, problem: null });
  store.set('rh', lighter({ privateKey: RH_KEY }));
  assert.deepEqual(store.view(), { lighter: false, rh: true, entropy: false, xyz: false, entropy_scalp: false });
  // 路径是目录（不是普通文件）时当作没有。
  rmSync(file);
  const odd = temp(t, 'dex-livekeys-f-');
  writeFileSync(path.join(odd, 'x'), '');
  assert.deepEqual(createLiveKeysStore(path.join(odd, 'x')).read(), { keys: {}, problem: null }, '数据目录不可用时读不到凭据，不抛错');
});

test('实盘接口：场所有实盘持仓时只能给同一个账户换密钥，换账户与移除都 409 且不改文件；只读令牌能读的视图不含实盘事件', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-livekeys-e-'));
  const keys = createLiveKeysStore(dir), store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  keys.set('lighter', lighter());
  keys.set('entropy', entropy());
  // 库里已有一笔 Lighter 对 Entropy 的实盘持仓。
  const leg = (venue: 'lighter' | 'entropy', side: 'buy' | 'sell') => ({ venue, accountHash: accountHashOf(venue, keys.read().keys)!, symbol: venue === 'entropy' ? 'io:NVDA' : 'NVDA', side, qty: 1, entryQuote: 100, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false });
  const held: LivePosition = { id: 'l-1', symbol: 'lighter:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'open', step: 'settle', openedAt: 1, updatedAt: 1, closedAt: null,
    a: leg('lighter', 'sell'), b: leg('entropy', 'buy'), plan: { qty: 1, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '' };
  store.saveLive(held);
  store.event(1, 'live', null, '实盘开仓：测试');
  const silent = (): SocketLike => { const s: SocketLike = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } }; return s; };
  const engine = createVarLighterEngine({ store, connect: silent, now: () => 10_000, liveKeys: keys, signerProblem: () => null,
    fetchImpl: async (_url, init) => agentResponse(JSON.parse(String(init.body ?? '{}')).type, ADDRESS) ?? new Response('{}', { status: 500 }), traders: () => { throw new Error('不该下单'); } });
  const status = (work: () => unknown): number | null => { try { work(); } catch (error) { assert.ok(error instanceof VarLighterError, String(error)); noSecret(error.message, 'error'); return error.status; } return null; };
  const file = path.join(dir, LIVE_KEYS_FILE), before = readFileSync(file, 'utf8');
  assert.equal(status(() => engine.views.liveKeys({ venue: 'lighter', ...lighter({ accountIndex: ACCOUNT + 1, apiKeyIndex: 8 }) })), 409, '换成别的账户');
  assert.equal(status(() => engine.views.liveKeys({ venue: 'entropy', ...entropy({ address: '0x00000000000000000000000000000000000000cd' }) })), 409, '换成别的地址');
  assert.equal(status(() => engine.views.liveKeysRemove({ venue: 'lighter' })), 409, '有持仓时移除');
  assert.equal(readFileSync(file, 'utf8'), before, '被拒时文件不动');
  // 同一个账户换一把新的 API 密钥：允许（地址大小写不同也算同一个）。
  assert.equal(status(() => engine.views.liveKeys({ venue: 'lighter', ...lighter({ apiKeyIndex: 9 }) })), null);
  await engine.views.liveKeys({ venue: 'entropy', ...entropy({ address: ADDRESS.toUpperCase().replace('0X', '0x') }) });
  assert.equal(keys.read().keys.lighter!.apiKeyIndex, 9);
  // 没有持仓的场所随便换。
  assert.equal(status(() => engine.views.liveKeys({ venue: 'rh', ...lighter({ accountIndex: RH_ACCOUNT, privateKey: RH_KEY }) })), null);
  assert.equal(status(() => engine.views.liveKeys({ venue: 'rh', ...lighter({ accountIndex: RH_ACCOUNT + 1, privateKey: RH_KEY }) })), null);
  // 只读令牌能读的总览里有持仓摘要、没有实盘事件；实盘视图里有。
  const overview = JSON.stringify(engine.views.state());
  assert.ok(!overview.includes('实盘开仓：测试'), '总览不带实盘事件');
  assert.equal(engine.views.state().trading.open, 1);
  assert.ok(engine.views.live().events.some(item => item.message === '实盘开仓：测试'));
  noSecret(JSON.stringify(engine.views.live()), 'live view');
});

test('阶段 2：xyz 可选独立/子账户凭据回退复用、同址拒绝 400 与持仓占用保护 409', async t => {
  const dir = temp(t, 'dex-livekeys-xyz-');
  const store = createLiveKeysStore(dir);
  const MAIN_ADDR = '0x00000000000000000000000000000000000000ab';
  const XYZ_ADDR = '0x00000000000000000000000000000000000000ef';
  const MASTER_ADDR = '0x0000000000000000000000000000000000000099';
  const PK1 = '0x' + '11'.repeat(32);
  const PK2 = '0x' + '33'.repeat(32);
  store.set('entropy', { address: MAIN_ADDR, privateKey: PK1 });

  // 未配置 xyz 时回退复用主 entropy（保留 xyz 用途前缀隔离账户指纹）
  assert.equal(keyVenueOf('xyz', store.read().keys), 'entropy');
  assert.equal(effectiveEntropyKey('xyz', store.read().keys)?.address, MAIN_ADDR);
  const fallbackXyzHash = accountHashOf('xyz', store.accounts());
  assert.ok(fallbackXyzHash);
  assert.notEqual(fallbackXyzHash, accountHashOf('entropy', store.accounts()));

  // 可单独解析并持久化可选 xyz（含 master 子账户）
  const subKey = entropyKey({ address: XYZ_ADDR, privateKey: PK2, master: ` ${MASTER_ADDR} ` }, 'xyz');
  assert.deepEqual(subKey, { address: XYZ_ADDR, privateKey: PK2, master: MASTER_ADDR });
  store.set('xyz', subKey);
  assert.equal(keyVenueOf('xyz', store.read().keys), 'xyz');
  assert.equal(effectiveEntropyKey('xyz', store.read().keys)?.address, XYZ_ADDR);
  assert.notEqual(accountHashOf('xyz', store.accounts()), fallbackXyzHash);
  assert.notEqual(accountHashOf('xyz', store.accounts()), accountHashOf('entropy', store.accounts()));
  assert.equal(store.view().xyz, true);

  // 引擎层校验：同址返回 400；xyz 有活跃持仓时变更/移除返回 409 且不修改凭据文件
  const db = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  db.saveLive({
    id: 'xyz-active-1', symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: 1000, updatedAt: 1000, closedAt: null,
    a: { venue: 'xyz', accountHash: accountHashOf('xyz', store.accounts())!, symbol: 'xyz:NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
    b: { venue: 'entropy', accountHash: accountHashOf('entropy', store.accounts())!, symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false },
    plan: { qty: 1, limit: 180 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
  });
  const engine = createVarLighterEngine({
    store: db, liveKeys: store, now: () => 20_000, signerProblem: () => null,
    connect: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; user?: string };
      if (body.type === 'userRole' && body.user === XYZ_ADDR) return new Response(JSON.stringify({ role: 'subAccount', data: { master: MASTER_ADDR } }));
      if (body.type === 'userRole') return new Response(JSON.stringify({ role: 'agent', data: { user: MASTER_ADDR } }));
      if (body.type === 'extraAgents') return new Response(JSON.stringify([{ address: addressOf(PK2), name: 'offline', validUntil: 4_102_444_800_000 }]));
      return agentResponse(body.type, MAIN_ADDR) ?? new Response('{}', { status: 200 });
    },
    traders: () => { throw new Error('不该下单'); },
  });
  try {
    const file = path.join(dir, LIVE_KEYS_FILE), before = readFileSync(file, 'utf8');
    const expectErrStatus = async (fn: () => unknown, want: number) => {
      try { await fn(); assert.fail(`期望抛错 status=${want}`); } catch (err) {
        assert.ok(err instanceof VarLighterError);
        assert.equal(err.status, want);
      }
    };
    await expectErrStatus(() => engine.views.liveKeys({ venue: 'xyz', address: MAIN_ADDR.toUpperCase().replace('0X', '0x'), privateKey: PK2 }), 400);
    await expectErrStatus(() => engine.views.liveKeys({ venue: 'entropy', address: XYZ_ADDR, privateKey: PK1 }), 400);
    await expectErrStatus(() => engine.views.liveKeys({ venue: 'xyz', address: '0x00000000000000000000000000000000000000cd', privateKey: PK2 }), 409);
    await expectErrStatus(() => engine.views.liveKeysRemove({ venue: 'xyz' }), 409);
    assert.equal(readFileSync(file, 'utf8'), before, '被拒操作不改写 live-keys.json');
  } finally {
    engine.close();
  }
});

test('R3 P2-16：markOf 遇非 ENOENT 错误或符号链接拒绝静默视为空文件，防止 set() 覆盖擦除他所凭据', t => {
  const dir = temp(t, 'dex-livekeys-p216-');
  const realStore = createLiveKeysStore(dir);
  realStore.set('lighter', lighter());
  const file = path.join(dir, LIVE_KEYS_FILE);
  const snapshot = readFileSync(file, 'utf8');

  // 1) lstat 返回 EACCES/EIO：read() 必须报告 problem，且 set()/remove() 抛 LiveKeysError 且不改写原文件
  const ioErrStore = createLiveKeysStore(dir, {
    lstat: (() => {
      const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
      throw err;
    }) as typeof statSync,
  });
  const ioRead = ioErrStore.read();
  assert.deepEqual(ioRead.keys, {});
  assert.match(ioRead.problem ?? '', /EACCES/);
  refusal(() => ioErrStore.set('entropy', entropy()), 'EACCES 下 set() 必须拒绝，防止擦除已有 lighter 凭据');
  refusal(() => ioErrStore.remove('lighter'), 'EACCES 下 remove() 必须拒绝');
  assert.equal(readFileSync(file, 'utf8'), snapshot, '非 ENOENT 故障期间原凭据文件必须完好无损');

  // 2) lstat 发现路径为符号链接：read() 报告拒绝，set() 拒绝覆盖
  const symStore = createLiveKeysStore(dir, {
    lstat: (() => ({
      ino: 1, size: 10, mtimeMs: 1, ctimeMs: 1,
      isSymbolicLink: () => true,
      isFile: () => false,
    })) as unknown as typeof statSync,
  });
  const symRead = symStore.read();
  assert.deepEqual(symRead.keys, {});
  assert.match(symRead.problem ?? '', /符号链接/);
  refusal(() => symStore.set('entropy', entropy()), '符号链接路径下 set() 必须拒绝');
  assert.equal(readFileSync(file, 'utf8'), snapshot);

  // 3) 数据目录路径本身为非目录文件时，Linux 下 lstat 返回 ENOTDIR，须与 ENOENT 一致视为缺失而不报误故障
  const notDirStore = createLiveKeysStore(dir, {
    lstat: (() => {
      throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    }) as typeof statSync,
  });
  assert.deepEqual(notDirStore.read(), { keys: {}, problem: null });
});
