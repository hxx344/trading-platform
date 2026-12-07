// 替身以太坊主网节点（chainId 1）：给引擎测试与页面预览（scripts/dev-mev.ts）用，不联网。
// 应答以太坊主网 RPC（无 OP Stack GasPriceOracle / l1Fee）、多协议工厂与白名单池、V2 execute 模拟与本地 eth_callBundle/eth_callMany。
import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, abiEncode, bytesOf, callData, hexOf, lower, selector, toQuantity, type Hex } from './codec.ts';
import {
  APPROVED_POOLS,
  ETH_CHAIN_ID,
  FACTORIES,
  HISTORY_RUNTIME,
  HISTORY_STORAGE,
  KIND_CURVE_CRYPTO,
  KIND_CURVE_STABLE,
  KIND_V2,
  KIND_V3,
  MULTICALL3,
  type FactoryInfo,
  type TokenInfo,
} from './chain.ts';
import { expectedRuntimeCode } from './deploy-data.ts';
import { isReservePool } from './pools.ts';
import type { FetchLike } from './rpc.ts';
import { EXECUTED_TOPIC } from './simulate.ts';

export interface FakePool {
  address: string;
  factory: FactoryInfo;
  token0: string;
  token1: string;
  tier?: bigint;
  fee: bigint;
  price: number;
  depth: number;
}
export interface FakeExecute {
  start: string;
  pools: string[];
  flashSource: number;
  amountIn: bigint;
  minProfit: bigint;
  bribeWei: bigint;
  bribeBps: number;
  deadlineBlock: bigint;
}
export interface FakeReceipt {
  status: 'success' | 'reverted';
  block: number;
  blockHash: string;
  gasUsed: bigint;
  gasPrice: bigint;
  profit: bigint;
  bribeWei?: bigint;
  contractAddress?: string | null;
}

export interface FakeChainOptions {
  executor: string;
  owner: string;
  operator: string;
  tokens: readonly TokenInfo[];
  pools: readonly FakePool[];
  now?: () => number;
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
    const data = factory.kind === KIND_V3
      ? callData('getPool(address,address,uint24)', ['address', 'address', 'uint'], [...pair, pool.tier ?? 0n])
      : factory.kind === KIND_V2
        ? callData('getPair(address,address)', ['address', 'address'], [...pair])
        : callData('find_pool_for_coins(address,address,uint256)', ['address', 'address', 'uint'], [...pair, 0n]);
    lookups.set(`${factory.address}:${data}`, lower(pool.address));
  }

  const state = {
    chainId: ETH_CHAIN_ID,
    block: 22_000_000,
    timestamp: Math.floor(now() / 1000),
    baseFee: 500_000_000n, // 0.5 gwei
    nonce: 0,
    balance: 2n * 10n ** 17n, // 0.2 ETH
    finalized: null as number | null,
    finalizedNonce: null as number | null,
    blockHashes: new Map<number, string>(),
    blockTimestamps: new Map<number, number>(),
    historyStorage: true,
    operator,
    deployed: true,
    failCode: false,
    factoryFees: new Map<string, bigint>(),
    failPoolState: false,
    poolReply: null as ((address: string, method: Hex) => Hex | null | undefined) | null,
    failCall: false,
    hook: null as ((method: string) => void) | null,
    down: false,
    send: 'accept' as 'accept' | 'reject' | 'reject-definite' | 'drop',
    sent: [] as { raw: string; hash: string }[],
    transactions: new Map<string, { hash: string; from: string; nonce: string; blockNumber: string; blockHash: string }>(),
    receipts: new Map<string, FakeReceipt>(),
    calls: [] as string[],
    profit: options.profit ?? (() => null),
  };

  state.blockTimestamps.set(state.block, state.timestamp);
  function advance(blocks = 1): void {
    state.block += blocks;
    state.timestamp = Math.floor(now() / 1000);
    state.blockTimestamps.set(state.block, state.timestamp);
  }
  const hashAt = (block: number): string => state.blockHashes.get(block) ?? '0x' + block.toString(16).padStart(64, '0');
  const timeAt = (block: number): number => state.blockTimestamps.get(block) ?? Math.max(0, state.timestamp - (state.block - block) * 12);
  function mine(hash: string, status: 'success' | 'reverted', detail: Partial<Omit<FakeReceipt, 'status' | 'block'>> = {}): void {
    const bh = detail.blockHash ?? hashAt(state.block);
    state.blockTimestamps.set(state.block, state.timestamp);
    state.transactions.set(hash, { hash, from: operator, nonce: toQuantity(state.nonce), blockNumber: toQuantity(state.block), blockHash: bh });
    state.receipts.set(hash, {
      status, block: state.block, blockHash: bh,
      gasUsed: 260_000n, gasPrice: state.baseFee, profit: 0n, bribeWei: 0n, ...detail,
    });
    state.nonce++;
  }

  function decodeExecute(data: string): FakeExecute {
    // execute(Hop[] hops, ExecParams p)
    // word 0 = offset to hops (0x0100 or similar); words 1..6 = ExecParams tuple (6 static 32-byte words)
    const reader = new AbiReader('0x' + data.slice(10));
    const hopsOff = reader.index(0);
    const count = reader.index(hopsOff);
    // 每个 Hop 5 个 word = 160 字节
    const start = reader.address(hopsOff + 32 + 64);
    const poolList = Array.from({ length: count }, (_, idx) => reader.address(hopsOff + 32 + idx * 160));
    return {
      start,
      pools: poolList,
      flashSource: Number(reader.uint(32)),
      amountIn: reader.uint(64),
      minProfit: reader.uint(96),
      bribeWei: reader.uint(128),
      bribeBps: Number(reader.uint(160)),
      deadlineBlock: reader.uint(192),
    };
  }

  function subcall(target: string, data: string): Hex | null {
    const name = data.slice(0, 10), token = tokens.get(target), pool = pools.get(target);
    if (token) {
      if (name === selector('decimals()')) return word(BigInt(token.decimals));
      if (name === selector('balanceOf(address)')) return '0x' + data.slice(10, 74);
      if (name === selector('symbol()')) return abiEncode(['bytes'], [hexOf(new TextEncoder().encode(token.symbol))]);
      return null;
    }
    const reply = state.poolReply?.(target, name);
    if (reply !== undefined) return reply;
    if (pool) {
      if (state.failPoolState && (name === selector('slot0()') || name === selector('getReserves()') || name === selector('balances(uint256)'))) return null;
      if (name === selector('token0()')) return word(BigInt(pool.token0));
      if (name === selector('token1()')) return word(BigInt(pool.token1));
      if (isReservePool(pool.factory.kind)) {
        return name === selector('getReserves()')
          ? abiEncode(['uint', 'uint', 'uint'], [BigInt(Math.floor(pool.depth)), BigInt(Math.floor(pool.depth * pool.price)), BigInt(state.timestamp)])
          : null;
      }
      if (pool.factory.kind === KIND_CURVE_STABLE || pool.factory.kind === KIND_CURVE_CRYPTO) {
        if (name === selector('coins(uint256)')) {
          const i = Number(new AbiReader('0x' + data.slice(10)).uint(0));
          return i === 0 ? word(BigInt(pool.token0)) : i === 1 ? word(BigInt(pool.token1)) : null;
        }
        if (name === selector('balances(uint256)')) {
          const i = Number(new AbiReader('0x' + data.slice(10)).uint(0));
          return i === 0 ? word(BigInt(Math.floor(pool.depth))) : i === 1 ? word(BigInt(Math.floor(pool.depth * pool.price))) : null;
        }
        if (name === selector('fee()')) return word(pool.fee);
        return null;
      }
      if (name === selector('fee()')) return word(pool.fee);
      if (name === selector('slot0()')) return abiEncode(['uint', 'int', 'uint'], [sqrtX96(pool.price), 0n, 0n]);
      if (name === selector('liquidity()')) return word(BigInt(Math.floor(pool.depth)));
      return null;
    }
    const factory = FACTORIES.find(entry => entry.address === target);
    if (factory) {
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
          hashAt(root) !== anchor.blockHash || height >= root || root - height > 8191) {
        return { error: { code: -32000, message: 'history unavailable' } };
      }
      return { result: hashAt(height) };
    }
    if (target !== executor) return { result: '0x' };
    if (name === selector('owner()')) return { result: word(BigInt(owner)) };
    if (name === selector('operator()')) return state.failCall ? { error: { code: -32005, message: 'limit exceeded' } } : { result: word(BigInt(state.operator)) };
    if (name === selector('factoryKind(address)') || name === selector('factoryFee(address)')) {
      const factory = FACTORIES.find(entry => entry.address === new AbiReader('0x' + data.slice(10)).address(0));
      if (name === selector('factoryFee(address)') && factory && state.factoryFees.has(factory.address)) return { result: word(state.factoryFees.get(factory.address)!) };
      return { result: word(BigInt(name === selector('factoryKind(address)') ? factory?.kind ?? 0 : factory?.feeBps ?? 0)) };
    }
    if (name === selector('approvedPool(address)')) {
      const addr = new AbiReader('0x' + data.slice(10)).address(0);
      const found = APPROVED_POOLS.find(p => p.address === addr);
      return { result: word(BigInt(found?.kind ?? 0)) };
    }
    const exec = decodeExecute(data);
    const profit = state.profit(exec);
    return profit === null || profit <= 0n ? { error: reverted } : { result: abiEncode(['uint', 'uint'], [profit, exec.bribeWei]) };
  }

  function receipt(hash: string): unknown {
    const entry = state.receipts.get(hash);
    if (!entry) return null;
    return {
      transactionHash: hash, from: operator, to: entry.contractAddress === undefined ? executor : null,
      ...(entry.contractAddress === undefined ? {} : { contractAddress: entry.contractAddress }),
      status: entry.status === 'success' ? '0x1' : '0x0',
      blockNumber: toQuantity(entry.block), blockHash: entry.blockHash,
      gasUsed: toQuantity(entry.gasUsed), effectiveGasPrice: toQuantity(entry.gasPrice),
      logs: entry.status === 'success'
        ? [{ address: executor, topics: [EXECUTED_TOPIC, word(0n)], data: abiEncode(['uint', 'uint', 'uint'], [0n, entry.profit, entry.bribeWei ?? 0n]) }]
        : [],
    };
  }

  function handle(method: string, params: readonly unknown[]): { result: unknown } | { error: unknown } {
    state.calls.push(method);
    state.hook?.(method);
    switch (method) {
      case 'eth_chainId': return { result: toQuantity(state.chainId) };
      case 'eth_blockNumber': return { result: toQuantity(state.block) };
      case 'eth_getBlockByNumber': {
        const tag = params[0] as string;
        const height = tag === 'latest' ? state.block : tag === 'finalized' ? (state.finalized ?? state.block) : Number(BigInt(tag));
        if (height > state.block) return { result: null };
        const blockHash = hashAt(height);
        const txs = [...state.transactions.values()].filter(tx => Number(BigInt(tx.blockNumber)) === height && tx.blockHash === blockHash);
        const includeFull = params[1] === true;
        return {
          result: {
            number: toQuantity(height),
            hash: blockHash,
            parentHash: height > 0 ? hashAt(height - 1) : '0x' + '0'.repeat(64),
            timestamp: toQuantity(timeAt(height)),
            baseFeePerGas: toQuantity(state.baseFee),
            transactions: includeFull ? txs : txs.map(tx => tx.hash),
          },
        };
      }
      case 'eth_getTransactionCount': {
        const tag = params[1] as string;
        if (tag === 'latest') return { result: toQuantity(state.nonce) };
        const height = Number(BigInt(tag));
        if (state.finalizedNonce !== null && height <= (state.finalized ?? state.block)) return { result: toQuantity(state.finalizedNonce) };
        if (height >= state.block) return { result: toQuantity(state.nonce) };
        const count = [...state.transactions.values()].filter(tx => Number(BigInt(tx.blockNumber)) <= height).length;
        return { result: toQuantity(Math.min(state.nonce, count)) };
      }
      case 'eth_getBalance': return { result: toQuantity(state.balance) };
      case 'eth_getCode': {
        if (state.failCode) return { error: { code: -32005, message: 'limit exceeded' } };
        const addr = lower(params[0] as string);
        if (addr === HISTORY_STORAGE) return { result: state.historyStorage ? HISTORY_RUNTIME : '0x' };
        return { result: addr === executor && state.deployed ? expectedRuntimeCode(owner) : '0x' };
      }
      case 'eth_call': return call(params);
      case 'eth_estimateGas': {
        const arg = params[0] as { to?: unknown } | undefined;
        return { result: toQuantity(arg?.to ? 280_000n : 2_000_000n) };
      }
      case 'eth_getTransactionReceipt': return { result: receipt(lower(params[0] as string)) };
      case 'eth_getTransactionByHash': return { result: state.transactions.get(lower(params[0] as string)) ?? null };
      case 'eth_sendRawTransaction': {
        if (state.send === 'reject') return { error: { code: -32000, message: 'replacement transaction underpriced' } };
        if (state.send === 'reject-definite') return { error: { code: -32000, message: 'insufficient funds for gas * price + value' } };
        const raw = lower(params[0] as string), hash = hashOf(raw);
        state.sent.push({ raw, hash });
        if (state.send === 'drop') throw new Error('network error');
        return { result: hash };
      }
      case 'eth_callBundle': {
        const arg = params[0] as { txs?: string[] };
        const list = arg?.txs ?? [];
        return {
          result: {
            totalGasUsed: 320_000,
            coinbaseDiff: '0x0',
            results: list.map(() => ({ gasUsed: 160_000, value: abiEncode(['uint', 'uint'], [10n ** 16n, 0n]) })),
          },
        };
      }
      case 'eth_callMany': {
        const bundles = params[0] as { transactions?: { to?: string; data?: string }[] }[];
        const txs = bundles?.[0]?.transactions ?? [];
        return {
          result: [txs.map(tx => {
            if (tx.to && lower(tx.to) === executor && tx.data) {
              const r = call([{ to: tx.to, data: tx.data }]);
              if ('result' in r) return { gasUsed: toQuantity(240_000n), value: r.result };
              return { error: 'execution reverted' };
            }
            return { gasUsed: toQuantity(140_000n), value: '0x' };
          })],
        };
      }
      default: return { error: { code: -32601, message: `unknown method ${method}` } };
    }
  }

  const fetchImpl: FetchLike = async (_url, init) => {
    if (state.down) return new Response('service unavailable', { status: 503 });
    const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const answer = (req: { id: number; method: string; params: unknown[] }) => ({ jsonrpc: '2.0', id: req.id, ...handle(req.method, req.params) });
    const payload = Array.isArray(body) ? body.map(answer) : answer(body);
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  return { state, fetchImpl, advance, mine, hashAt };
}
