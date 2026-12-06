// 替身 Base 节点：给引擎测试与页面预览（scripts/dev-mev.ts）用，不联网。它按 JSON-RPC 应答引擎会发的请求：
// 链号、合约代码与只读方法、Multicall3（代币、工厂、池子状态）、execute 的模拟与 gas 估算、区块、账户、回执、发送。
// 池子只有现货状态，没有曲线：一条环路模拟出多少利润由调用方的 `profit` 决定。
import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, abiEncode, bytesOf, callData, hexOf, lower, selector, toQuantity, type Hex } from './codec.ts';
import { FACTORIES, GAS_PRICE_ORACLE, HISTORY_RUNTIME, HISTORY_STORAGE, KIND_SLIPSTREAM, KIND_V2, KIND_V3, MULTICALL3, type FactoryInfo, type TokenInfo } from './chain.ts';
import { expectedRuntimeCode } from './engine.ts';
import { isReservePool } from './pools.ts';
import type { FetchLike } from './rpc.ts';
import { EXECUTED_TOPIC } from './simulate.ts';

export interface FakePool {
  address: string; factory: FactoryInfo; token0: string; token1: string;
  /** v3 的费率档或 Slipstream 的 tickSpacing；v2 不用。 */
  tier?: bigint;
  /** fee()（百万分比）或 Aerodrome v2 工厂 getFee（万分比）的返回值；v2 类不读。 */
  fee: bigint;
  /** token1 对 token0 的现货价（最小单位之比）。 */
  price: number;
  /** 恒定乘积池子：token0 的储备（最小单位）；v3 式 / Slipstream：liquidity。 */
  depth: number;
}
export interface FakeExecute { /** 第一跳的输入代币，即环路的起始代币。 */ start: string; pools: string[]; amountIn: bigint; minProfit: bigint; deadlineBlock: bigint }
export interface FakeReceipt { status: 'success' | 'reverted'; block: number; blockHash: string; gasUsed: bigint; gasPrice: bigint; l1Fee?: bigint | null; profit: bigint; contractAddress?: string | null }

export interface FakeChainOptions {
  executor: string; owner: string; operator: string;
  tokens: readonly TokenInfo[];
  pools: readonly FakePool[];
  now?: () => number;
  /** 一次 execute 模拟的净增量；null 表示回滚。默认全部回滚（没有机会）。 */
  profit?: (call: FakeExecute) => bigint | null;
}

const word = (value: bigint): Hex => '0x' + value.toString(16).padStart(64, '0');
const hashOf = (raw: string): string => hexOf(keccak256(bytesOf(raw)));
const sqrtX96 = (price: number): bigint => BigInt(Math.floor(Math.sqrt(price) * 2 ** 48)) << 48n;

export function createFakeChain(options: FakeChainOptions) {
  const now = options.now ?? Date.now;
  const executor = lower(options.executor), owner = lower(options.owner), operator = lower(options.operator);
  const tokens = new Map(options.tokens.map(token => [lower(token.address), token]));
  const pools = new Map(options.pools.map(pool => [lower(pool.address), pool]));
  const lookups = new Map<string, string>();
  for (const pool of options.pools) {
    const { factory } = pool, pair = [lower(pool.token0), lower(pool.token1)] as const;
    const data = factory.kind === KIND_V3 ? callData('getPool(address,address,uint24)', ['address', 'address', 'uint'], [...pair, pool.tier ?? 0n])
      : factory.kind === KIND_SLIPSTREAM ? callData('getPool(address,address,int24)', ['address', 'address', 'int'], [...pair, pool.tier ?? 0n])
        : factory.kind === KIND_V2 ? callData('getPair(address,address)', ['address', 'address'], [...pair])
          : callData('getPool(address,address,bool)', ['address', 'address', 'bool'], [...pair, false]);
    lookups.set(`${factory.address}:${data}`, lower(pool.address));
  }
  const state = {
    chainId: 8453n, block: 1_000, timestamp: Math.floor(now() / 1000), baseFee: 5_000_000n, nonce: 0, balance: 10n ** 16n,
    finalized: null as number | null, finalizedNonce: null as number | null, blockHashes: new Map<number, string>(), historyStorage: true,
    /** 链上的 operator；测试里改成别的地址模拟配置不符。 */
    operator,
    /** 执行合约是否已在链上；测试页面启用时先置 false，部署「上链」后置 true。 */
    deployed: true,
    /** 置 true 时 eth_getCode 报错（模拟节点应答不全）。 */
    failCode: false,
    /** 执行合约 factoryFee(工厂) 的返回值改成这里的（测试登记费率与本版本不一致）。 */
    factoryFees: new Map<string, bigint>(),
    /** 置 true 时池子的 slot0() / getReserves() 子调用失败（Multicall 外层仍成功，模拟读取不完整）。 */
    failPoolState: false,
    /** 指定池子或工厂的子调用应答：undefined 走正常读取，null 表示失败，也可返回截短的数据。 */
    poolReply: null as ((address: string, method: Hex) => Hex | null | undefined) | null,
    /** 置 true 时对执行合约的 operator() 调用报错。 */
    failCall: false,
    /** 每个请求处理前调用（测试用它在请求途中改动状态）。 */
    hook: null as ((method: string) => void) | null,
    /** 置为文本时所有请求以 HTTP 503 失败。 */
    down: false,
    /** 发送的处理方式：accept 收下；reject 报 nonce 错误；reject-definite 明确拒收；drop 传输失败。 */
    send: 'accept' as 'accept' | 'reject' | 'reject-definite' | 'drop',
    sent: [] as { raw: string; hash: string }[],
    transactions: new Map<string, { hash: string; from: string; nonce: string; blockNumber: string; blockHash: string }>(),
    receipts: new Map<string, FakeReceipt>(),
    calls: [] as string[],
    profit: options.profit ?? (() => null),
  };

  /** 出一个新区块（时间戳跟随时钟）。 */
  function advance(blocks = 1): void { state.block += blocks; state.timestamp = Math.floor(now() / 1000); }
  const hashAt = (block: number): string => state.blockHashes.get(block) ?? '0x' + block.toString(16).padStart(64, '0');
  /** 让一笔已发送的交易在当前区块上链，占用它的 nonce。 */
  function mine(hash: string, status: 'success' | 'reverted', detail: Partial<Omit<FakeReceipt, 'status' | 'block'>> = {}): void {
    state.transactions.set(hash, { hash, from: operator, nonce: toQuantity(state.nonce), blockNumber: toQuantity(state.block), blockHash: hashAt(state.block) });
    state.receipts.set(hash, { status, block: state.block, blockHash: hashAt(state.block), gasUsed: 400_000n, gasPrice: state.baseFee + 1_000_000n, l1Fee: 2_000_000_000n, profit: 0n, ...detail });
    state.nonce++;
  }

  function decodeExecute(data: string): FakeExecute {
    const reader = new AbiReader('0x' + data.slice(10)), start = reader.index(0), count = reader.index(start);
    return {
      start: reader.address(start + 32 + 64),
      pools: Array.from({ length: count }, (_, index) => reader.address(start + 32 + index * 128)),
      amountIn: reader.uint(32), minProfit: reader.uint(64), deadlineBlock: reader.uint(96),
    };
  }

  function subcall(target: string, data: string): Hex | null {
    const name = data.slice(0, 10), token = tokens.get(target), pool = pools.get(target);
    if (token) {
      if (name === selector('decimals()')) return word(BigInt(token.decimals));
      // balanceOf(x) 回显 x：测试 Multicall 的结果对齐时每个子调用的应答都不同。
      if (name === selector('balanceOf(address)')) return '0x' + data.slice(10, 74);
      if (name === selector('symbol()')) return abiEncode(['bytes'], [hexOf(new TextEncoder().encode(token.symbol))]);
      return null;
    }
    const reply = state.poolReply?.(target, name);
    if (reply !== undefined) return reply;
    if (pool) {
      if (state.failPoolState && (name === selector('slot0()') || name === selector('getReserves()'))) return null;
      if (name === selector('token0()')) return word(BigInt(pool.token0));
      if (name === selector('token1()')) return word(BigInt(pool.token1));
      if (isReservePool(pool.factory.kind)) return name === selector('getReserves()') ? abiEncode(['uint', 'uint', 'uint'], [BigInt(Math.floor(pool.depth)), BigInt(Math.floor(pool.depth * pool.price)), BigInt(state.timestamp)]) : null;
      if (name === selector('fee()')) return word(pool.fee);
      if (name === selector('slot0()')) return abiEncode(['uint', 'int', 'uint'], [sqrtX96(pool.price), 0n, 0n]);
      if (name === selector('liquidity()')) return word(BigInt(Math.floor(pool.depth)));
      return null;
    }
    const factory = FACTORIES.find(entry => entry.address === target);
    if (factory) {
      if (name === selector('getFee(address,bool)')) { const found = pools.get(new AbiReader('0x' + data.slice(10)).address(0)); return found ? word(found.fee) : null; }
      return word(BigInt(lookups.get(`${target}:${data}`) ?? '0x0'));
    }
    return null;
  }

  function aggregate(data: string): Hex {
    const reader = new AbiReader('0x' + data.slice(10)), start = reader.index(0), count = reader.index(start), base = start + 32;
    const results = Array.from({ length: count }, (_, index) => {
      const item = base + reader.index(base + index * 32);
      const answer = subcall(reader.address(item), reader.bytesAt(item + reader.index(item + 64)));
      return [answer !== null, answer ?? '0x'];
    });
    return abiEncode([{ array: { tuple: ['bool', 'bytes'] } }], [results]);
  }

  const reverted = { code: 3, message: 'execution reverted', data: selector('TransferFailed()') };
  function call(params: readonly unknown[]): { result: unknown } | { error: unknown } {
    const { to, data } = params[0] as { to: string; data: string }, target = lower(to), name = data.slice(0, 10);
    if (target === MULTICALL3) return { result: aggregate(data) };
    if (target === HISTORY_STORAGE) {
      const anchor = params[1] as { blockHash: string; requireCanonical: boolean };
      const root = [...state.blockHashes].find(([, hash]) => hash === anchor?.blockHash)?.[0] ?? Number(BigInt(anchor?.blockHash ?? -1));
      const height = Number(BigInt(data));
      if (!state.historyStorage || !anchor.requireCanonical || !Number.isSafeInteger(root) || root < 0 || root > state.block ||
          hashAt(root) !== anchor.blockHash || height >= root || root - height > 8191) return { error: { code: -32000, message: 'history unavailable' } };
      return { result: hashAt(height) };
    }
    if (target === GAS_PRICE_ORACLE) return { result: word(2_000_000_000n) };
    if (target !== executor) return { result: '0x' };
    if (name === selector('owner()')) return { result: word(BigInt(owner)) };
    if (name === selector('operator()')) return state.failCall ? { error: { code: -32005, message: 'limit exceeded' } } : { result: word(BigInt(state.operator)) };
    if (name === selector('factoryKind(address)') || name === selector('factoryFee(address)')) {
      const factory = FACTORIES.find(entry => entry.address === new AbiReader('0x' + data.slice(10)).address(0));
      if (name === selector('factoryFee(address)') && factory && state.factoryFees.has(factory.address)) return { result: word(state.factoryFees.get(factory.address)!) };
      return { result: word(BigInt(name === selector('factoryKind(address)') ? factory?.kind ?? 0 : factory?.feeBps ?? 0)) };
    }
    const profit = state.profit(decodeExecute(data));
    return profit === null || profit <= 0n ? { error: reverted } : { result: word(profit) };
  }

  function receipt(hash: string): unknown {
    const entry = state.receipts.get(hash);
    if (!entry) return null;
    return {
      transactionHash: hash, from: operator, to: entry.contractAddress === undefined ? executor : null,
      ...(entry.contractAddress === undefined ? {} : { contractAddress: entry.contractAddress }), status: entry.status === 'success' ? '0x1' : '0x0', blockNumber: toQuantity(entry.block), blockHash: entry.blockHash, gasUsed: toQuantity(entry.gasUsed), effectiveGasPrice: toQuantity(entry.gasPrice),
      ...(entry.l1Fee === undefined ? {} : { l1Fee: entry.l1Fee === null ? null : toQuantity(entry.l1Fee) }),
      logs: entry.status === 'success' ? [{ address: executor, topics: [EXECUTED_TOPIC, word(0n)], data: abiEncode(['uint', 'uint'], [0n, entry.profit]) }] : [],
    };
  }

  function handle(method: string, params: readonly unknown[]): { result: unknown } | { error: unknown } {
    state.calls.push(method);
    state.hook?.(method);
    switch (method) {
      case 'eth_chainId': return { result: toQuantity(state.chainId) };
      case 'eth_getCode':
        if (state.failCode) return { error: { code: -32005, message: 'limit exceeded' } };
        if (params[0] === HISTORY_STORAGE) return { result: state.historyStorage ? HISTORY_RUNTIME : '0x' };
        return { result: state.deployed && lower(String(params[0])) === executor ? expectedRuntimeCode(owner) : '0x' };
      case 'eth_blockNumber': return { result: toQuantity(state.block) };
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        const block = tag === 'finalized' ? state.finalized ?? state.block : tag === 'latest' ? state.block : Number(BigInt(String(tag)));
        const transactions = [...state.transactions.values()].filter(tx => tx.blockHash === hashAt(block));
        return { result: block > state.block ? null : { number: toQuantity(block), hash: hashAt(block), parentHash: hashAt(Math.max(0, block - 1)), timestamp: toQuantity(state.timestamp - (state.block - block) * 2),
          baseFeePerGas: toQuantity(state.baseFee), transactions: params[1] ? transactions : transactions.map(tx => tx.hash) } };
      }
      case 'eth_getTransactionCount': {
        if (params[1] === 'latest') return { result: toQuantity(state.nonce) };
        const block = Number(BigInt(String(params[1])));
        if (block === (state.finalized ?? state.block)) return { result: toQuantity(state.finalizedNonce ?? state.nonce) };
        let count = 0;
        for (const tx of state.transactions.values()) {
          const height = Number(BigInt(tx.blockNumber));
          if (height <= block && tx.blockHash === hashAt(height)) count = Math.max(count, Number(BigInt(tx.nonce)) + 1);
        }
        return { result: toQuantity(count) };
      }
      case 'eth_getTransactionByHash': return { result: state.transactions.get(String(params[0])) ?? null };
      case 'eth_getBalance': return { result: toQuantity(state.balance) };
      case 'eth_getTransactionReceipt': return { result: receipt(String(params[0])) };
      case 'eth_call': return call(params);
      case 'eth_estimateGas': { if ((params[0] as { to?: unknown }).to === undefined) return { result: toQuantity(2_000_000) }; const answer = call(params); return 'error' in answer ? answer : { result: toQuantity(380_000) }; }
      case 'eth_sendRawTransaction': {
        const raw = String(params[0]), hash = hashOf(raw);
        if (state.send === 'reject') return { error: { code: -32000, message: 'nonce too low' } };
        if (state.send === 'reject-definite') return { error: { code: -32602, message: 'mock definite refusal' } };
        state.sent.push({ raw, hash });
        return { result: hash };
      }
      default: return { error: { code: -32601, message: 'method not found' } };
    }
  }

  const fetchImpl: FetchLike = async (_url, init) => {
    if (state.down) return new Response('unavailable', { status: 503 });
    const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const answer = (entry: { id: number; method: string; params: unknown[] }) => ({ jsonrpc: '2.0', id: entry.id, ...handle(entry.method, entry.params) });
    if (!Array.isArray(body) && body.method === 'eth_sendRawTransaction' && state.send === 'drop') { state.sent.push({ raw: String(body.params[0]), hash: hashOf(String(body.params[0])) }); throw new TypeError('fetch failed'); }
    return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
  };

  return { fetchImpl, state, advance, mine };
}
