import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AbiCoder, Wallet } from 'ethers';
import { rollbackApyxConfigToV0205 } from '../scripts/apyx-rollback-config.ts';
import type { Hex } from '../src/mev/codec.ts';
import type { RpcClient } from '../src/mev/rpc.ts';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../src/contracts.ts';
import type { OrderReport, OrderRequest, VenueConnector } from '../src/connector.ts';
import { DEFAULT_APYX_ALERT_CONFIG } from '../src/apyx/alerts.ts';
import {
  APYX_CONTRACTS,
  APYX_EXEC_DB_FILE,
  APYX_HEDGE_SYMBOL,
  COW_CONTRACTS,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DEFAULT_FEE_UNITS,
  KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
} from '../src/apyx/contracts.ts';
import {
  APYX_EXEC_V0210_ONLY_KEYS,
  computeApyFullNavUsd,
  DEFAULT_APYX_EXEC_CONFIG,
  hedgeAccountKey,
  type ApyxExecConfig,
  type ApyxKyberOrderRecord,
  type ConservativeAnchorResult,
} from '../src/apyx/exec-types.ts';
import { ApyxExecStore } from '../src/apyx/exec-store.ts';
import { DEFAULT_FLASH_LOOP_CONFIG } from '../src/apyx/flash-loop-types.ts';
import { ApyxStrcHedger, type ApyxStrcRulesView } from '../src/apyx/hedger.ts';
import { createKyberClient, KyberApiError, type KyberClient } from '../src/apyx/kyber-client.ts';
import {
  computeKyberOrderDigest,
  encodeKyberLinearGetters,
  encodeKyberNonceCall,
  encodeKyberRemainingRawCall,
  encodeKyberStandardPredicate,
  KYBER_FEE_COLLECTED_TOPIC,
  KYBER_ORDER_CANCELED_TOPIC,
  KYBER_ORDER_FILLED_TOPIC,
  packKyberFeeConfig,
  type KyberDsloOrder,
  type RawRpcLogLike,
} from '../src/apyx/kyber-eip712.ts';
import {
  ApyxKyberChannel,
  computeKyberCommittedUsdc,
  KYBER_FILL_SCAN_CURSOR_KEY,
  serializeKyberOrder,
  splitTierAmounts,
  type KyberEngineHost,
} from '../src/apyx/kyber-engine.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { ZERO_ADDRESS } from '../src/apyx/vault-codec.ts';
import type { ApyxOnchainVaultState, ApyxOnchainWalletState, VaultOperatorTxAction } from '../src/apyx/wallet.ts';

const abiCoder = AbiCoder.defaultAbiCoder();
const HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
const OP_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
const OP_ADDR = new Wallet(OP_PK).address.toLowerCase();
const OWNER_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VAULT_ADDR = '0x5555555555555555555555555555555555555555';
const TAKER_ADDR = '0x9999999999999999999999999999999999999999';
const CODE_HASH = '0x' + 'cc'.repeat(32);

const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '99887766',
  accountMode: 'standard',
  credentialVersion: 1,
};

const STRC_RULES: ApyxStrcRulesView = {
  symbol: APYX_HEDGE_SYMBOL,
  tickSize: '0.01',
  qtyStep: '0.1',
  minQty: '0.1',
  maxQty: '100000',
  maxMarketQty: '100000',
  minNotional: '5',
  fetchedAt: 1_800_000_000_000,
};

function blockHashFor(num: number, salt = 0): Hex {
  const body = (BigInt(salt) * 1_000_000_000n + BigInt(num)).toString(16).padStart(64, '0');
  return `0x${body}` as Hex;
}

function makeFakeBinance(now = () => 1_800_000_000_000): {
  connector: VenueConnector;
  orders: OrderRequest[];
  netShortQty: () => number;
} {
  const orders: OrderRequest[] = [];
  let shortQty = 0;
  const connector: VenueConnector = {
    venue: 'binance',
    capabilities: {
      transport: 'live',
      clientOrderId: true,
      queryByClientOrderId: true,
      cancelByClientOrderId: true,
      maxClientOrderIdLength: 36,
      requestValidityMs: 10_000,
    },
    async instrument(symbol: string): Promise<Instrument> {
      return {
        venue: 'binance',
        symbol,
        kind: 'linear-perpetual',
        settleAsset: 'USDT',
        contractSize: '1',
        tickSize: '0.01',
        quantityStep: '0.1',
        minQuantity: '0.1',
        maxQuantity: '10000',
        maxMarketQuantity: '5000',
        minNotional: '5',
        catalogVersion: 'test-1',
        assetClass: 'equity',
      };
    },
    async quote(symbol: string): Promise<Quote> {
      return {
        venue: 'binance',
        symbol,
        bid: '99.95',
        ask: '100.05',
        sourceTime: now(),
        receivedAt: now(),
        connectionGeneration: 1,
        sequence: 1,
        complete: true,
      };
    },
    async account(_binding: AccountBinding, symbols: readonly string[]): Promise<AccountSnapshot> {
      const positions: AccountSnapshot['positions'] = [];
      const positionModes: AccountSnapshot['positionModes'] = {};
      for (const sym of symbols) {
        positionModes[sym] = 'one-way';
        if (shortQty > 0) positions.push({ symbol: sym, side: 'short', quantity: shortQty.toFixed(1) });
      }
      return {
        venue: 'binance',
        accountId: BINANCE_BINDING.accountId,
        positionModes,
        positions,
        openOrders: [],
        receivedAt: now(),
      };
    },
    async place(_binding: AccountBinding, req: OrderRequest, options: { beforeSend: () => void }): Promise<OrderReport> {
      options.beforeSend();
      orders.push(req);
      const qty = Number(req.quantity);
      if (req.side === 'sell') shortQty = Math.round((shortQty + qty) * 10) / 10;
      else shortQty = Math.max(0, Math.round((shortQty - qty) * 10) / 10);
      return {
        clientOrderId: req.clientOrderId,
        remoteId: `ord-${orders.length}`,
        symbol: req.symbol,
        side: req.side,
        quantity: req.quantity,
        filledQuantity: req.quantity,
        averagePrice: req.side === 'sell' ? '99.95' : '100.05',
        status: 'filled',
        terminal: true,
        updatedAt: now(),
      };
    },
    async query(): Promise<OrderReport | null> { return null; },
    async cancel(): Promise<void> { /* noop */ },
  } as unknown as VenueConnector;
  return { connector, orders, netShortQty: () => shortQty };
}

function makeFakeKyberClient(protocolNonce = 0n): {
  client: KyberClient;
  posted: Array<{ order: KyberDsloOrder; orderHash: Hex }>;
} {
  const posted: Array<{ order: KyberDsloOrder; orderHash: Hex }> = [];
  let saltSeq = 1000n;
  const client: KyberClient = {
    async requestSignMessage(req) {
      const makingAmount = BigInt(req.makingAmount);
      const takingAmount = BigInt(req.takingAmount);
      const getters = encodeKyberLinearGetters(makingAmount, takingAmount);
      const order: KyberDsloOrder = {
        salt: saltSeq++,
        makerAsset: req.makerAsset.toLowerCase(),
        takerAsset: req.takerAsset.toLowerCase(),
        maker: req.maker.toLowerCase(),
        receiver: req.maker.toLowerCase(),
        allowedSender: ZERO_ADDRESS,
        makingAmount,
        takingAmount,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, KYBER_DSLO_DEFAULT_FEE_UNITS, false),
        makerAssetData: '0x',
        takerAssetData: '0x',
        getMakerAmount: getters.getMakerAmount,
        getTakerAmount: getters.getTakerAmount,
        predicate: encodeKyberStandardPredicate(req.maker.toLowerCase(), protocolNonce, req.expiredAt),
        interaction: '0x',
      };
      return {
        order,
        orderHash: computeKyberOrderDigest(order),
        rawMessage: {},
      };
    },
    async postOrder(req, expectedOrderHash) {
      posted.push({
        order: {
          salt: BigInt(req.salt),
          makerAsset: req.makerAsset.toLowerCase(),
          takerAsset: req.takerAsset.toLowerCase(),
          maker: req.maker.toLowerCase(),
          receiver: req.receiver.toLowerCase(),
          allowedSender: ZERO_ADDRESS,
          makingAmount: BigInt(req.makingAmount),
          takingAmount: BigInt(req.takingAmount),
          feeConfig: BigInt(req.feeConfig),
          makerAssetData: req.makerAssetData as Hex,
          takerAssetData: req.takerAssetData as Hex,
          getMakerAmount: req.getMakerAmount as Hex,
          getTakerAmount: req.getTakerAmount as Hex,
          predicate: req.predicate as Hex,
          interaction: req.interaction as Hex,
        },
        orderHash: expectedOrderHash,
      });
      return { id: `kyb-id-${posted.length}`, orderHash: expectedOrderHash };
    },
    async listAccountOrders() {
      return [];
    },
  };
  return { client, posted };
}

function makeVaultState(version: 2 | 3, protocolNonce = '0'): ApyxOnchainVaultState {
  return {
    vaultAddress: VAULT_ADDR,
    expectedCodeHash: CODE_HASH,
    codeHashActual: CODE_HASH,
    codeVerified: true,
    codeHashMismatch: false,
    codeMissing: false,
    stateReadUnauthorized: false,
    owner: OWNER_ADDR,
    pendingOwner: ZERO_ADDRESS,
    operator: OP_ADDR,
    operatorMatches: true,
    ownerSeparationOk: true,
    paused: false,
    orderEpoch: '1',
    settlement: COW_CONTRACTS.settlement.toLowerCase(),
    vaultRelayer: COW_CONTRACTS.vaultRelayer.toLowerCase(),
    quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
    baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
    protocolMatches: true,
    pairMatches: true,
    domainMatches: true,
    maxBuyPriceRaw: '100000000',
    minSellPriceRaw: '90000000',
    maxOrderDuration: 900,
    allowSellOrders: true,
    vaultEthWei: '1000000000000000000',
    vaultVersion: version,
    limitOrderProtocol: version === 3 ? KYBER_DSLO_CONTRACTS.protocol.toLowerCase() : ZERO_ADDRESS,
    limitOrderDomainSeparator: version === 3 ? KYBER_DSLO_DOMAIN_SEPARATOR_HEX : null,
    protocolFeeRecipient: version === 3 ? KYBER_DSLO_CONTRACTS.feeRecipient.toLowerCase() : ZERO_ADDRESS,
    maxProtocolFeeUnits: version === 3 ? 100 : 0,
    secondaryBaseToken: version === 3 ? APYX_CONTRACTS.apyUsd.toLowerCase() : ZERO_ADDRESS,
    secondaryBaseDecimals: version === 3 ? 18 : 0,
    secondaryMaxBuyPriceRaw: version === 3 ? '125000000' : '0',
    secondaryMinSellPriceRaw: version === 3 ? '95000000' : '0',
    allowSecondarySellOrders: version === 3,
    protocolNonce: version === 3 ? protocolNonce : '0',
    kyberProtocolMatches: version === 3,
    secondaryBaseMatches: version === 3,
    checkedAt: 1_800_000_000_000,
    error: null,
  };
}

function makeWalletState(): ApyxOnchainWalletState {
  return {
    address: VAULT_ADDR,
    chainId: 1,
    blockNumber: 20_000_100,
    blockTimestamp: 1_800_000_000_000,
    nonce: 5,
    ethWei: '1000000000000000000',
    usdcBalanceRaw: (200_000n * 1_000_000n).toString(),
    apxBalanceRaw: '0',
    apyBalanceRaw: '0',
    usdcAllowanceRaw: (100_000n * 1_000_000n).toString(),
    apxAllowanceRaw: '0',
    apyAllowanceRaw: '0',
    kyberUsdcAllowanceRaw: (100_000n * 1_000_000n).toString(),
    kyberApxAllowanceRaw: '0',
    kyberApyAllowanceRaw: '0',
    checkedAt: 1_800_000_000_000,
  };
}

function makeMockSnap(apyVaultRate = 1.08): ApyxSnapshotView {
  return {
    protocol: {
      apyVaultRate,
      apxTotalSupply: 50_000_000,
      apyTotalSupply: 10_000_000,
      cappedCr: 0.99,
      cappedCrUpdatedAt: 1_800_000_000_000,
      strcOracleUsd: 100,
      strcOracleUpdatedAt: 1_800_000_000_000,
    },
  } as unknown as ApyxSnapshotView;
}

function makeOrderFilledLog(opts: {
  orderHash: Hex;
  remainingMakerAmount: bigint;
  makingAmount: bigint;
  takingAmount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
}): RawRpcLogLike {
  return {
    address: KYBER_DSLO_CONTRACTS.protocol,
    topics: [
      KYBER_ORDER_FILLED_TOPIC,
      `0x000000000000000000000000${TAKER_ADDR.slice(2)}`,
      opts.orderHash,
    ],
    data: abiCoder.encode(
      ['uint256', 'uint256', 'uint256'],
      [opts.remainingMakerAmount, opts.makingAmount, opts.takingAmount],
    ),
    transactionHash: opts.txHash,
    logIndex: `0x${opts.logIndex.toString(16)}`,
    blockNumber: `0x${opts.blockNumber.toString(16)}`,
    blockHash: opts.blockHash,
  };
}

type LogTopicFilter = Array<string | string[] | null>;

function matchesLogTopics(log: RawRpcLogLike, filter?: LogTopicFilter): boolean {
  return (filter ?? []).every((expected, i) => expected === null || (Array.isArray(expected) ? expected : [expected])
    .some(topic => topic.toLowerCase() === log.topics?.[i]?.toLowerCase()));
}

function makeFeeLog(opts: {
  amount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
}): RawRpcLogLike {
  return {
    address: KYBER_DSLO_CONTRACTS.protocol,
    topics: [
      KYBER_FEE_COLLECTED_TOPIC,
      `0x000000000000000000000000${KYBER_DSLO_CONTRACTS.feeRecipient.slice(2)}`,
      `0x000000000000000000000000${APYX_CONTRACTS.usdc.toLowerCase().slice(2)}`,
    ],
    data: abiCoder.encode(['uint256'], [opts.amount]),
    transactionHash: opts.txHash,
    logIndex: `0x${opts.logIndex.toString(16)}`,
    blockNumber: `0x${opts.blockNumber.toString(16)}`,
    blockHash: opts.blockHash,
  };
}

function makeKyberRecoveryFixture(t: TestContext, dbFile = ':memory:') {
  const store = new ApyxExecStore(dbFile);
  t.after(() => store.close());
  const chain = { latest: 5000, finalized: 4990, canonicalLogsAvailable: true,
    onRange: undefined as ((from: number, to: number) => unknown) | undefined };
  const timestamp = (height: number) => 1_800_000_000 + 12 * (height - 5000);
  const now = () => timestamp(chain.latest) * 1000;
  const logs: RawRpcLogLike[] = [];
  const receipts = new Map<string, unknown>();
  const ranges: { from: number; to: number; topics?: LogTopicFilter }[] = [];
  const remaining = new Map<string, bigint>();
  const remainingCalls: string[] = [];
  const halts: string[] = [];
  const rpc = {
    async request(method: string, params: readonly unknown[] = []) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionReceipt') return receipts.get(String(params[0])) ?? null;
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        const number = tag === 'latest' ? chain.latest : tag === 'finalized' ? chain.finalized : Number(BigInt(String(tag)));
        return { number: `0x${number.toString(16)}`, timestamp: `0x${timestamp(number).toString(16)}`,
          hash: blockHashFor(number), parentHash: blockHashFor(number - 1) };
      }
      if (method === 'eth_getLogs') {
        const filter = params[0] as { fromBlock?: string; toBlock?: string; blockHash?: string; topics?: LogTopicFilter };
        if (filter.blockHash) {
          if (!chain.canonicalLogsAvailable) throw new Error('规范块日志索引暂不可读');
          return logs.filter(log => log.blockHash === filter.blockHash && matchesLogTopics(log, filter.topics));
        }
        const from = Number(BigInt(filter.fromBlock!)), to = Number(BigInt(filter.toBlock!));
        ranges.push({ from, to, topics: filter.topics });
        const override = chain.onRange?.(from, to);
        if (override !== undefined) return override;
        return logs.filter(log => Number(log.blockNumber) >= from && Number(log.blockNumber) <= to && matchesLogTopics(log, filter.topics));
      }
      if (method === 'eth_call') {
        const call = params[0] as { to: string; data: string };
        if (call.to === HISTORY_STORAGE) return blockHashFor(Number(BigInt(call.data)));
        const hash = `0x${call.data.slice(-64)}`;
        if (call.data === encodeKyberRemainingRawCall(hash) && remaining.has(hash)) {
          remainingCalls.push(hash);
          return abiCoder.encode(['uint256'], [remaining.get(hash)!]);
        }
      }
      throw new Error(`unexpected rpc ${method}`);
    },
    async batch(this: { request(m: string, p?: readonly unknown[]): Promise<unknown> }, calls: readonly { method: string; params: readonly unknown[] }[]) {
      const out = [];
      for (const c of calls) {
        try { out.push({ ok: true as const, result: await this.request(c.method, c.params) }); }
        catch (error) { out.push({ ok: false as const, error: error instanceof Error ? error : new Error(String(error)) }); }
      }
      return out;
    },
  } as unknown as RpcClient;
  const binance = makeFakeBinance();
  const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now, sleep: async () => {}, log() {} });
  const host: KyberEngineHost = {
    store, hedger, kyber: makeFakeKyberClient().client, now, provisionalConfirmations: 2, log() {},
    getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
    getOperatorPrivateKey: () => null, getVaultDomain: () => null, getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
    getOnchainWallet: () => null, getOnchainVault: () => null, createRpc: () => rpc,
    executeVaultOperatorTx: async () => { throw new Error('unused'); },
    triggerHalt: async reason => { halts.push(reason); }, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => false,
  };
  function addOrder(id: number, createdHeight: number, remainingRaw: bigint, overrides: Partial<ApyxKyberOrderRecord> = {}) {
    const hash = blockHashFor(100_000 + id);
    const createdAt = timestamp(createdHeight) * 1000;
    store.insertKyberOrder({
      orderHash: hash, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR, binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
      baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null, owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc,
      takerAsset: APYX_CONTRACTS.apxUsd, makingAmountRaw: '1000000', takingAmountRaw: '1000000000000000000',
      filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: '0', salt: String(id),
      predicateHex: '0x', orderJson: '{}', limitPriceUsd: 1, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 0,
      expiredAt: timestamp(createdHeight) + 180, protocolNonce: '0', status: 'open', createdAt, updatedAt: createdAt,
      cancelRequestedAt: null, error: null, ...overrides,
    });
    remaining.set(hash, remainingRaw);
    return hash;
  }
  const poll = (signal = new AbortController().signal) => new ApyxKyberChannel().pollOrdersAndFills(host, {
    cfg: { ...DEFAULT_APYX_EXEC_CONFIG, kyberProvisionalHedgeEnabled: false }, effectiveHedgeRatio: 1,
    strcLivePrice: 100, strcRules: STRC_RULES, signal,
  });
  return { store, chain, logs, ranges, remaining, remainingCalls, halts, binance, timestamp, addOrder, poll, host, receipts };
}

test('Kyber 撤单失败按撤前状态、迟到的提交响应和实收数量恢复', async t => {
  const { store, addOrder, host } = makeKyberRecoveryFixture(t);
  const unknown = addOrder(301, 1000, 0n, { status: 'unknown' });
  const prepared = addOrder(302, 1000, 0n, { status: 'prepared' });
  const acknowledged = addOrder(303, 1000, 0n, { status: 'prepared' });
  const timedOut = addOrder(304, 1000, 0n, { status: 'prepared' });
  const legacy = addOrder(305, 1000, 0n, { status: 'canceling' });
  const partial = addOrder(306, 1000, 0n, { status: 'canceling', filledMakingRaw: '1' });
  host.executeVaultOperatorTx = async () => {
    store.recordKyberSubmissionResult({ orderHash: acknowledged, status: 'open', updatedAt: host.now(), error: null });
    store.recordKyberSubmissionResult({ orderHash: timedOut, status: 'unknown', updatedAt: host.now(), error: '提交结果未知' });
    assert.equal(store.getKyberOrder(acknowledged)?.status, 'canceling');
    return { tx: null, errorCode: 'vault_tx_pending' };
  };
  const hashes = [unknown, prepared, acknowledged, timedOut, legacy, partial];
  await new ApyxKyberChannel().cancelOrderBatch(host, hashes.map(hash => store.getKyberOrder(hash)!), '撤单预检', new AbortController().signal);
  assert.deepEqual(hashes.map(hash => store.getKyberOrder(hash)?.status), ['unknown', 'prepared', 'open', 'unknown', 'unknown', 'partial']);
  assert.ok(hashes.every(hash => store.getKyberOrder(hash)?.cancelRequestedAt === null));
});

test('Kyber 批量撤单只操作当前模式与实盘金库的订单', async t => {
  const { store, addOrder, host } = makeKyberRecoveryFixture(t);
  const foreign = addOrder(21, 1000, 0n, { owner: OP_ADDR, vaultAddress: OP_ADDR });
  const mismatched = addOrder(22, 1000, 0n, { owner: OP_ADDR, vaultAddress: VAULT_ADDR });
  const live = addOrder(23, 1000, 0n);
  const observe = addOrder(24, 1000, 0n, { mode: 'observe' });
  const rows = [foreign, mismatched, observe].map(hash => store.getKyberOrder(hash)!);
  const channel = new ApyxKyberChannel();
  const signal = new AbortController().signal;
  let sent = 0;
  host.executeVaultOperatorTx = async () => { sent++; return { tx: null }; };
  await channel.cancelOrderBatch(host, rows, '关闭通道', signal, { forceAdvanceNonce: true });
  assert.equal(sent, 0);
  assert.ok(rows.every(row => store.getKyberOrder(row.orderHash)?.status === 'open'));
  await channel.cancelOrderBatch({ ...host, getMode: () => 'observe' }, [rows[2]!, store.getKyberOrder(live)!], '观察模式停机', signal);
  assert.equal(store.getKyberOrder(observe)?.status, 'canceled');
  assert.equal(store.getKyberOrder(live)?.status, 'open');
  assert.equal(sent, 0);
});

test('Kyber 旧游标从订单有效期回补，中断和无效响应后继续处理历史成交', async t => {
  const { store, chain, logs, ranges, remainingCalls, halts, addOrder, poll } = makeKyberRecoveryFixture(t);
  const partial = addOrder(1, 1000, 600_001n);
  const empty = addOrder(2, 1000, 0n);
  const txHash = blockHashFor(80_000);
  logs.push(makeOrderFilledLog({ orderHash: partial, remainingMakerAmount: 600_000n, makingAmount: 400_000n,
    takingAmount: 400_000_000_000_000_000n, txHash, logIndex: 0, blockNumber: 1001, blockHash: blockHashFor(1001) }));
  logs.push(makeFeeLog({ amount: 55n, txHash, logIndex: 1, blockNumber: 1001, blockHash: blockHashFor(1001) }));
  store.setMeta(KYBER_FILL_SCAN_CURSOR_KEY, String(chain.latest - 2));
  const ac = new AbortController();
  chain.onRange = () => { if (ranges.length === 2) ac.abort(); };
  await poll(ac.signal);
  assert.equal(ranges.length, 2);
  assert.ok(ranges[0]!.from <= 1000);
  const completed = ranges[0]!.to;
  const interrupted = ranges[1]!.from;
  assert.equal(JSON.parse(store.getMeta(KYBER_FILL_SCAN_CURSOR_KEY)!).finalized, completed);
  assert.equal(store.getKyberFillEvent(txHash, 0)?.feeAmountRaw, '0');
  assert.equal(store.getKyberOrder(partial)?.status, 'partial');

  chain.onRange = () => null;
  await poll();
  assert.ok(ranges.at(-1)!.from <= interrupted && ranges.at(-1)!.to >= interrupted);
  assert.equal(JSON.parse(store.getMeta(KYBER_FILL_SCAN_CURSOR_KEY)!).finalized, completed);
  assert.equal(store.getKyberOrder(empty)?.status, 'open');
  assert.deepEqual(remainingCalls, []);

  chain.onRange = undefined;
  await poll();
  assert.equal(store.getKyberOrder(empty)?.status, 'open');
  assert.equal(store.getKyberFillEvent(txHash, 0)?.state, 'dust_accumulated');
  for (let i = 0; i < 3 && store.getKyberOrder(empty)?.status === 'open'; i++) await poll();
  assert.equal(store.getKyberFillEvent(txHash, 0)?.state, 'finalized');
  assert.equal(store.getKyberOrder(partial)?.filledMakingRaw, '400000');
  assert.equal(store.getKyberOrder(partial)?.status, 'expired');
  assert.equal(store.getKyberOrder(empty)?.status, 'expired');
  assert.ok(ranges.every(range => range.to - range.from < 100));
  assert.ok(ranges.every(range => matchesLogTopics(logs[0]!, range.topics) && !matchesLogTopics(logs[1]!, range.topics)));
  assert.deepEqual(halts, []);
});

test('Kyber 只有待核原单也补扫有效期，中断与迟到成交不能提前释放原单或跨金库入账', async t => {
  const { store, chain, logs, ranges, remainingCalls, addOrder, poll, binance, host } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 42;
  const order = addOrder(1, height, 600_001n);
  const foreign = addOrder(2, height, 0n, { owner: OP_ADDR, vaultAddress: OP_ADDR });
  for (const orderHash of [order, foreign]) {
    store.markKyberConservationMismatch({ orderHash, reason: '余量失配', updatedAt: host.now() });
  }
  for (let i = 0; i < 60; i++) addOrder(i + 3, height + 30, 0n, { status: 'expired' });
  assert.equal(store.listActiveKyberOrders().length, 0);
  assert.equal(store.listProvisionalKyberFillEvents().length, 0);
  store.setMeta(KYBER_FILL_SCAN_CURSOR_KEY, JSON.stringify({
    version: 2, sinceSec: 0, finalized: chain.finalized, observed: chain.finalized, expiryAfter: '',
  }));
  const ac = new AbortController();
  chain.onRange = () => ac.abort();
  await poll(ac.signal);
  assert.ok(ranges[0]!.from <= height, '旧全局游标没有待核原单的覆盖证据');
  assert.deepEqual(remainingCalls, []);
  assert.equal(store.getKyberOrder(order)?.status, 'attention');
  chain.onRange = undefined;
  await poll();
  assert.deepEqual(remainingCalls, [order]);
  assert.equal(store.getKyberOrder(order)?.status, 'attention', '空日志与规范余量冲突时不能归档');

  // 有效期内成交在常规重叠窗口以前，须单独补读。每次轮询重新创建通道，重启也应继续核账。
  const txHash = blockHashFor(90_001);
  for (const [i, orderHash] of [order, foreign].entries()) {
    logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 600_000n, makingAmount: 400_000n,
      takingAmount: 400_000_000_000_000_000n, txHash, logIndex: i, blockNumber: height + 1, blockHash: blockHashFor(height + 1) }));
  }
  chain.onRange = from => from <= height ? null : undefined;
  await poll();
  assert.equal(store.getKyberOrder(order)?.status, 'attention');
  assert.equal(store.getKyberFillEvent(txHash, 0), null);
  chain.onRange = undefined;
  chain.canonicalLogsAvailable = false;
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 0)?.state, 'dust_accumulated');
  assert.equal(store.getKyberOrder(order)?.status, 'attention');
  chain.canonicalLogsAvailable = true;
  await poll();
  await poll();
  assert.equal(store.getKyberOrder(order)?.status, 'expired');
  assert.equal(store.getKyberFillEvent(txHash, 0)?.state, 'finalized');
  assert.equal(store.listKyberFillEventsByOrder(order).length, 1);
  assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '400000');
  assert.equal(store.getKyberOrder(foreign)?.status, 'attention');
  assert.equal(store.getKyberFillEvent(txHash, 1), null);
  assert.equal(store.getKyberDust('apxUSD', OP_ADDR), null);
  assert.equal(binance.orders.length, 0);
});

test('Kyber 待核原单遇到迟到的全额成交仍等待规范终局，不能由 provisional 直接改为 filled', async t => {
  const { store, chain, logs, addOrder, poll, host } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 42;
  const orderHash = addOrder(1, height, 1n);
  store.markKyberConservationMismatch({ orderHash, reason: '待核全额成交', updatedAt: host.now() });
  logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
    takingAmount: 10n ** 18n, txHash: blockHashFor(90_002), logIndex: 1, blockNumber: height + 1, blockHash: blockHashFor(height + 1) }));
  chain.canonicalLogsAvailable = false;
  await poll();
  assert.equal(store.getKyberOrder(orderHash)?.status, 'attention');
  assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), true);
  chain.canonicalLogsAvailable = true;
  await poll();
  assert.equal(store.getKyberOrder(orderHash)?.status, 'filled');
  assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), false);
});

test('Kyber 待核单已有未终局碎单或成交时，仍补扫早期成交和漏掉的撤单凭据', async t => {
  for (const missing of ['fill', 'cancel'] as const) await t.test(missing, async t => {
    const { store, chain, logs, ranges, addOrder, poll, host, binance } = makeKyberRecoveryFixture(t);
    const height = chain.finalized - 42;
    const orderHash = addOrder(1, height, 1n, { makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n) });
    store.markKyberConservationMismatch({ orderHash, reason: '待核成交', updatedAt: host.now() });
    const large = makeOrderFilledLog({ orderHash, remainingMakerAmount: 1_000_000n, makingAmount: 499_000_000n,
      takingAmount: 499n * 10n ** 18n, txHash: blockHashFor(90_011), logIndex: 1, blockNumber: height + 1, blockHash: blockHashFor(height + 1) });
    const dust = makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
      takingAmount: 10n ** 18n, txHash: blockHashFor(90_012), logIndex: 2, blockNumber: height + 2, blockHash: blockHashFor(height + 2) });
    logs.push(missing === 'fill' ? dust : large);
    await poll();
    assert.equal(store.getKyberOrder(orderHash)?.status, 'attention');
    assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), true);
    assert.equal(binance.orders.length, 0);
    ranges.length = 0;
    logs.push(missing === 'fill' ? large : {
      address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_CANCELED_TOPIC, abiCoder.encode(['address'], [VAULT_ADDR])],
      data: abiCoder.encode(['bytes32', 'uint256'], [orderHash, 1_000_001n]),
      blockNumber: height + 2, blockHash: blockHashFor(height + 2), transactionHash: blockHashFor(90_013), logIndex: 2,
    });
    for (let i = 0; i < 4; i++) await poll();
    assert.ok(ranges.some(r => r.from <= height + 1 && r.to >= height + 2), '旧块已在普通重叠窗口外，须补扫该单');
    assert.equal(store.getKyberOrder(orderHash)?.status, missing === 'fill' ? 'filled' : 'canceled');
    assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, missing === 'fill' ? '500000000' : '499000000');
    assert.equal(store.listKyberFillEventsByOrder(orderHash).length, missing === 'fill' ? 2 : 1);
    assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), false);
    assert.equal(binance.orders.length, 1);
  });
});

for (const cancel of ['late', 'wrong', 'lateWrong'] as const) {
test('#279 预对冲后零尾笔重组，缺失或错量撤单的补扫跨重启收敛 ' + cancel, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-rescan-'));
  const db = join(dir, APYX_EXEC_DB_FILE);
  const first = makeKyberRecoveryFixture(t, db);
  let restored: typeof first | undefined;
  t.after(() => { first.store.close(); restored?.store.close(); rmSync(dir, { recursive: true, force: true }); });
  const height = first.chain.latest;
  const orderHash = first.addOrder(279, height - 2, 300_000_001n, {
    makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n),
  });
  const gap = `kyber_zero_remainder_gap:${orderHash}`;
  const proof = `kyber_full_rescan_done:${orderHash}`;
  const queue = (store: ApyxExecStore) => JSON.parse(store.getMeta('kyber_cancel_rescans') ?? '[]');
  const early = makeOrderFilledLog({
    orderHash, remainingMakerAmount: 300_000_000n, makingAmount: 200_000_000n, takingAmount: 200n * 10n ** 18n,
    txHash: blockHashFor(92791), logIndex: 0, blockNumber: height - 1, blockHash: blockHashFor(height - 1),
  });
  const orphan = makeOrderFilledLog({
    orderHash, remainingMakerAmount: 0n, makingAmount: 300_000_000n, takingAmount: 300n * 10n ** 18n,
    txHash: blockHashFor(92792), logIndex: 0, blockNumber: height, blockHash: blockHashFor(height, 1),
  });
  first.logs.push(early, orphan);
  await new ApyxKyberChannel().pollOrdersAndFills(first.host, {
    cfg: { ...DEFAULT_APYX_EXEC_CONFIG, kyberProvisionalHedgeEnabled: true }, effectiveHedgeRatio: 1,
    strcLivePrice: 100, strcRules: STRC_RULES, signal: new AbortController().signal,
  });
  assert.equal(first.store.getMeta(gap), `${height}:${orphan.blockHash}`);
  assert.equal(first.store.getKyberOrder(orderHash)?.filledMakingRaw, '200000000');
  const [fill] = first.store.listProvisionalKyberFillEvents();
  assert.equal(fill.state, 'provisional_hedged');
  assert.equal(first.binance.orders.length, 1);
  const hedge = first.store.getPosition(fill.positionId!)!.hedgedStrcQty;
  assert.ok(Number(hedge) > 0);

  first.logs.pop();
  const wrongCancel = {
    address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_CANCELED_TOPIC, abiCoder.encode(['address'], [VAULT_ADDR])],
    data: abiCoder.encode(['bytes32', 'uint256'], [orderHash, 200_000_001n]), blockNumber: height,
    blockHash: blockHashFor(height), transactionHash: blockHashFor(92793), logIndex: 0,
  };
  if (cancel === 'wrong') first.logs.push(wrongCancel);
  first.remaining.set(orderHash, 1n);
  first.chain.latest = height + 2;
  first.chain.finalized = height;
  await first.poll();
  const tasks = queue(first.store);
  assert.equal(tasks.length, 1);
  assert.equal(first.store.getMeta(proof), null);
  first.store.close();
  restored = makeKyberRecoveryFixture(t, db);
  const { store, chain, logs, remaining, halts, binance, poll } = restored;
  Object.assign(chain, first.chain);
  logs.push(early);
  remaining.set(orderHash, 1n);
  if (cancel === 'wrong') logs.push(wrongCancel);
  assert.deepEqual(queue(store), tasks);
  // 补扫的第一个区间读取失败，不能提前写完成证明或解除保护。
  chain.onRange = from => from === tasks[0].nextBlock ? null : undefined;
  await poll();
  chain.onRange = undefined;
  assert.deepEqual(queue(store), tasks);
  assert.equal(store.getMeta(proof), null);
  assert.equal(store.getKyberOrder(orderHash)?.status, 'partial');
  assert.equal(halts.length, 0);
  for (let i = 0; i < 5; i++) await poll();
  if (cancel !== 'late') {
    if (cancel === 'lateWrong') logs.push(wrongCancel);
    for (let i = 0; i < 6; i++) await poll();
    assert.equal(store.getKyberOrder(orderHash)?.status, 'attention');
    assert.deepEqual(queue(store), []);
    assert.equal(store.getMeta('kyber_cancel_rescan_done:' + orderHash), blockHashFor(height));
    assert.equal(store.getPosition(fill.positionId!)?.hedgedStrcQty, hedge);
    assert.equal(binance.orders.length, 0);
    assert.ok(halts.some(reason => reason.includes('撤前') || reason.includes('撤单')));
    return;
  }
  assert.deepEqual({ status: store.getKyberOrder(orderHash)?.status, queue: queue(store), proof: store.getMeta(proof) },
    { status: 'attention', queue: [], proof: `${height}:${blockHashFor(height)}` });
  assert.equal(tasks[0].forMissingCancel, true);
  assert.equal(halts.length, 1);
  assert.match(halts[0], /无规范撤单证据/);
  assert.ok(store.getMeta(gap));
  assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), true);
  assert.equal(store.getPosition(fill.positionId!)?.hedgedStrcQty, hedge);
  assert.equal(store.getPosition(fill.positionId!)?.unwoundStrcQty, '0');
  assert.equal(binance.orders.length, 0);

  logs.push({
    address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_CANCELED_TOPIC, abiCoder.encode(['address'], [VAULT_ADDR])],
    data: abiCoder.encode(['bytes32', 'uint256'], [orderHash, 300_000_001n]), blockNumber: height,
    blockHash: blockHashFor(height), transactionHash: blockHashFor(92793), logIndex: 0,
  });
  chain.latest += 30;
  chain.finalized += 30;
  for (let i = 0; i < 3; i++) await poll();
  assert.equal(store.getKyberOrder(orderHash)?.status, 'canceled');
  assert.deepEqual(store.listKyberFillEventsByOrder(orderHash).map(row => row.state), ['finalized']);
  assert.equal(store.getMeta(gap), null);
  assert.equal(store.getMeta(proof), null);
  assert.equal(store.getPosition(fill.positionId!)?.hedgedStrcQty, hedge);
  assert.equal(binance.orders.length, 0);
  assert.equal(halts.length, 1);
});
}

test('#279 零尾笔已重组，未记成交的到期单也必须完成缺撤单补扫并停止重排', async t => {
  const { store, chain, host, logs, addOrder, poll, halts, binance } = makeKyberRecoveryFixture(t);
  const height = chain.latest;
  const orderHash = addOrder(279, height - 2, 1n);
  logs.push(makeOrderFilledLog({
    orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n, takingAmount: 10n ** 18n,
    txHash: blockHashFor(92794), logIndex: 0, blockNumber: height, blockHash: blockHashFor(height, 1),
  }));
  await new ApyxKyberChannel().pollOrdersAndFills(host, {
    cfg: { ...DEFAULT_APYX_EXEC_CONFIG, kyberProvisionalHedgeEnabled: true }, effectiveHedgeRatio: 1,
    strcLivePrice: 100, strcRules: STRC_RULES, signal: new AbortController().signal,
  });
  assert.ok(store.getMeta(`kyber_zero_remainder_gap:${orderHash}`));
  assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), false);
  logs.pop();
  chain.latest += 40;
  chain.finalized += 40;
  for (let i = 0; i < 5; i++) await poll();
  assert.equal(store.getKyberOrder(orderHash)?.status, 'attention');
  assert.equal(store.getMeta('kyber_cancel_rescans'), null);
  assert.ok(store.getMeta(`kyber_full_rescan_done:${orderHash}`));
  assert.ok(store.getMeta(`kyber_zero_remainder_gap:${orderHash}`));
  assert.equal(halts.length, 1);
  assert.equal(binance.orders.length, 0);
});

test('Kyber 活动单只见零余量尾单，重启后仍停撤并补齐更早的成交', async t => {
  for (const emergency of [false, true]) await t.test(emergency
    ? '零余量尾笔重组尚未终局时限定显式强撤，单独加急 Gas 不能触发全撤'
    : '未够确认数的零余量提示先停撤，规范块证明已重组且尚有余量才恢复', async t => {
    const { store, chain, host, logs, addOrder } = makeKyberRecoveryFixture(t);
    const height = chain.latest;
    const orderHash = addOrder(1, height - 2, 499_000_001n, { makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n) });
    logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 499_000_000n, makingAmount: 1_000_000n,
      takingAmount: 10n ** 18n, txHash: blockHashFor(92_000), logIndex: 0, blockNumber: height - 1, blockHash: blockHashFor(height - 1) }));
    logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 499_000_000n,
      takingAmount: 499n * 10n ** 18n, txHash: blockHashFor(92_001), logIndex: 0, blockNumber: height, blockHash: blockHashFor(99_000) }));
    let sent = 0;
    host.executeVaultOperatorTx = async () => { sent++; return { tx: null }; };
    const channel = new ApyxKyberChannel();
    const poll = () => channel.pollOrdersAndFills(host, { cfg: { ...DEFAULT_APYX_EXEC_CONFIG, kyberProvisionalHedgeEnabled: true },
      effectiveHedgeRatio: 1, strcLivePrice: 100, strcRules: STRC_RULES, signal: new AbortController().signal });
    await poll();
    assert.equal(sent, 0);
    assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '1000000');
    logs.pop();
    if (emergency) {
      const order = store.getKyberOrder(orderHash)!;
      const attempts: string[] = [];
      host.executeVaultOperatorTx = async action => {
        attempts.push(action.kind);
        return { tx: null, broadcastOutcome: 'unknown' };
      };
      const signal = new AbortController().signal;
      await channel.cancelOrderBatch(host, [order], '自动改价', signal, { urgentGas: true });
      assert.deepEqual(attempts, []);
      await channel.cancelOrderBatch(host, [order], '紧急全撤', signal, { forceAdvanceNonce: true, urgentGas: true });
      assert.deepEqual(attempts, ['advance_kyber_nonce']);
      assert.equal(store.getKyberOrder(orderHash)?.status, 'canceling');
      assert.ok(store.getMeta(`kyber_zero_remainder_gap:${orderHash}`));
      return;
    }
    chain.latest += 2;
    chain.finalized = height;
    await poll();
    await channel.cancelOrderBatch(host, [store.getKyberOrder(orderHash)!], '规范块证明余量', new AbortController().signal);
    assert.equal(sent, 1);
  });
  for (const earlyDust of [0n, 400_000n]) await t.test(earlyDust ? '同批还有一笔碎单' : '仅剩尾单', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-terminal-'));
    const db = join(dir, APYX_EXEC_DB_FILE);
    const f = makeKyberRecoveryFixture(t, db);
    let restored: typeof f | undefined;
    t.after(() => { f.store.close(); restored?.store.close(); rmSync(dir, { recursive: true, force: true }); });
    const height = f.chain.finalized - 20;
    const initial = { makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n),
      expiredAt: f.timestamp(f.chain.latest) + 90, orderJson: '{}' };
    const orderHash = f.addOrder(1, height, 1n, initial);
    const other = f.addOrder(2, height, 0n, initial);
    const attempts: string[] = [];
    const execute: KyberEngineHost['executeVaultOperatorTx'] = async action => {
      attempts.push(action.kind);
      return { tx: null, errorCode: 'gas_too_high' };
    };
    f.host.executeVaultOperatorTx = execute;
    const fill = (step: number, makingAmount: bigint, remainingMakerAmount: bigint) => makeOrderFilledLog({
      orderHash, makingAmount, remainingMakerAmount, takingAmount: makingAmount * 10n ** 12n,
      txHash: blockHashFor(91_000 + step), logIndex: 1, blockNumber: height + step, blockHash: blockHashFor(height + step),
    });
    if (earlyDust) f.logs.push(fill(2, earlyDust, 1_000_000n));
    f.logs.push(fill(3, 1_000_000n, 0n));
    const first = await f.poll();
    assert.deepEqual(attempts, []);
    assert.equal(first.dustCancelTriggered, false);
    assert.equal(f.store.getKyberOrder(orderHash)?.filledMakingRaw, String(earlyDust + 1_000_000n));
    assert.equal(f.store.hasProvisionalKyberFillForOrder(orderHash), true);
    assert.equal(f.binance.orders.length, 0);
    f.store.close();

    restored = makeKyberRecoveryFixture(t, db);
    const { store, host, poll, logs, binance } = restored;
    restored.remaining.set(orderHash, 1n);
    restored.remaining.set(other, 0n);
    logs.push(...f.logs);
    host.executeVaultOperatorTx = execute;
    host.getOnchainWallet = () => makeWalletState();
    host.getOnchainVault = () => makeVaultState(3);
    host.getOperatorPrivateKey = () => OP_PK;
    host.getVaultDomain = () => ({ domainName: 'VaultCore', domainVersion: '1' });
    await new ApyxKyberChannel().syncBuyLadder(host, {
      anchor: { ok: true, anchorCr: 1, cappedCr: 1, liveEstimatedCr: 1, strcAdjusted: false, reason: null },
      snap: makeMockSnap(), strcLivePrice: 100, strcRules: STRC_RULES, effectiveHedgeRatio: 1, signal: new AbortController().signal,
      cfg: { ...DEFAULT_APYX_EXEC_CONFIG, kyberEnabled: true, kyberSharePct: 100, tiers: [{ discountPct: 0, amountUsdc: 500, enabled: true }] },
    });
    assert.deepEqual(attempts, []);
    logs.push(fill(1, 499_000_000n - earlyDust, 1_000_000n + earlyDust));
    for (let i = 0; i < 4; i++) await poll();
    assert.deepEqual(attempts, []);
    assert.equal(store.getKyberOrder(orderHash)?.status, 'filled');
    assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '500000000');
    assert.equal(store.hasProvisionalKyberFillForOrder(orderHash), false);
    assert.equal(binance.orders.length, 1);
    assert.equal(store.getKyberOrder(other)?.status, 'open');
  });
});

test('Kyber 最后一笔碎单补满待核单或同批活动单不得发起全金库紧急撤单', async t => {
  for (const status of ['attention', 'open'] as const) await t.test(status, async t => {
    const { store, chain, logs, addOrder, poll, host, timestamp } = makeKyberRecoveryFixture(t);
    const height = chain.finalized - 1;
    const orderHash = addOrder(1, height, 1n, { status, orderJson: '{}', expiredAt: timestamp(chain.latest) + 90 });
    const other = addOrder(2, height, 0n);
    const attempts: string[] = [];
    host.executeVaultOperatorTx = async action => { attempts.push(action.kind); return { tx: null, errorCode: 'gas_too_high' }; };
    // 同批第一笔尚有余量，第二笔补满。撤单前不能沿用第一笔的旧状态。
    for (const index of [0, 1]) logs.push(makeOrderFilledLog({
      orderHash, remainingMakerAmount: index === 0 ? 500_000n : 0n, makingAmount: 500_000n,
      takingAmount: 500_000_000_000_000_000n, txHash: blockHashFor(90_021 + index), logIndex: index,
      blockNumber: height, blockHash: blockHashFor(height),
    }));
    const result = await poll();
    assert.deepEqual(attempts, []);
    assert.equal(result.dustCancelTriggered, false);
    assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '1000000');
    assert.equal(store.getKyberOrder(orderHash)?.status, status === 'attention' ? 'attention' : 'filled');
    assert.equal(store.getKyberOrder(other)?.status, 'open');
  });
  await t.test('指定订单预检期间已补满，禁止因高 Gas 改发全撤', async t => {
    const { store, chain, addOrder, host } = makeKyberRecoveryFixture(t);
    const orderHash = addOrder(1, chain.latest, 1n, { orderJson: JSON.stringify({
      salt: '1', makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd, maker: VAULT_ADDR,
      receiver: VAULT_ADDR, allowedSender: '0x' + '00'.repeat(20), makingAmount: '1000000',
      takingAmount: '1000000000000000000', feeConfig: '0', makerAssetData: '0x', takerAssetData: '0x',
      getMakerAmount: '0x', getTakerAmount: '0x', predicate: '0x', interaction: '0x',
    }) });
    const attempts: string[] = [];
    const original = store.getKyberOrder(orderHash)!;
    host.executeVaultOperatorTx = async action => {
      attempts.push(action.kind);
      store.accumulateKyberDustAndMaybeOpenPosition({ orderHash, txHash: blockHashFor(90_023), logIndex: 1,
        makingAmountRaw: original.makingAmountRaw, takingAmountRaw: original.takingAmountRaw, feeAmountRaw: '0',
        blockNumber: chain.latest, blockHash: blockHashFor(chain.latest), confirmations: 2, updatedAt: host.now() });
      return { tx: null, errorCode: 'gas_too_high' };
    };
    const channel = new ApyxKyberChannel();
    await channel.cancelOrderBatch(host, [original], '碎单防护', new AbortController().signal);
    assert.equal(store.getKyberOrder(orderHash)?.status, 'filled');
    await channel.cancelOrderBatch(host, [original], '旧快照重试', new AbortController().signal);
    await channel.cancelOrderBatch(host, [original], '紧急全撤', new AbortController().signal, { forceAdvanceNonce: true });
    assert.deepEqual(attempts, ['cancel_kyber_orders']);
  });
});

test('Kyber 短窗口发现旧订单的迟到成交后，补齐更早的一笔再核对总账', async t => {
  const { store, logs, ranges, remainingCalls, halts, addOrder, poll } = makeKyberRecoveryFixture(t);
  const oldOrder = addOrder(1, 4910, 400_001n, { status: 'expired' });
  addOrder(2, 4968, 0n);
  for (const [height, making, remaining] of [[4911, 400_000n, 600_000n], [4924, 200_000n, 400_000n]] as const) {
    logs.push(makeOrderFilledLog({ orderHash: oldOrder, remainingMakerAmount: remaining, makingAmount: making,
      takingAmount: making * 10n ** 12n, txHash: blockHashFor(80_000 + height), logIndex: 0,
      blockNumber: height, blockHash: blockHashFor(height) }));
  }
  await poll();
  assert.ok(ranges[0]!.from > 4911 && ranges[0]!.from <= 4924);
  assert.equal(store.getKyberOrder(oldOrder)?.filledMakingRaw, '200000');
  assert.deepEqual(remainingCalls, []);
  await poll();
  assert.equal(store.getKyberOrder(oldOrder)?.filledMakingRaw, '600000');
  assert.ok(store.listKyberFillEventsByOrder(oldOrder).every(fill => fill.state === 'finalized'));
  assert.deepEqual(halts, []);
});

test('Kyber 关闭预对冲时等待规范块证据，同单多笔成交共享一次终局余额查询', async t => {
  const { store, chain, logs, remainingCalls, halts, binance, addOrder, poll } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 30;
  const orderHash = addOrder(1, height - 2, 1n, { makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n) });
  const largeTx = blockHashFor(80_010), dustTx = blockHashFor(80_011);
  logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 1_000_000n, makingAmount: 499_000_000n,
    takingAmount: 499n * 10n ** 18n, txHash: largeTx, logIndex: 3, blockNumber: height, blockHash: blockHashFor(height) }));
  logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
    takingAmount: 10n ** 18n, txHash: dustTx, logIndex: 4, blockNumber: height, blockHash: blockHashFor(height) }));
  chain.canonicalLogsAvailable = false;
  await poll();
  assert.equal(binance.orders.length, 0);
  assert.equal(halts.length, 0);

  chain.canonicalLogsAvailable = true;
  const callsBefore = remainingCalls.length;
  await poll();
  assert.equal(remainingCalls.length - callsBefore, 1);
  assert.equal(store.getKyberFillEvent(largeTx, 3)?.state, 'finalized');
  assert.equal(store.getKyberFillEvent(dustTx, 4)?.state, 'finalized');
  assert.equal(binance.orders.length, 1);
  assert.ok(binance.netShortQty() > 0);
  await poll();
  assert.equal(binance.orders.length, 1);
  assert.deepEqual(halts, []);
});

test('Kyber 同笔成交随交易在新块确认，沿用原记录和碎单金额', async t => {
  const { store, chain, logs, receipts, halts, addOrder, poll } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 25;
  const orderHash = addOrder(1, height - 2, 1n);
  const txHash = blockHashFor(80_010);
  const qty = 1_000_000_000_000_000_000n;
  store.accumulateKyberDustAndMaybeOpenPosition({ orderHash, txHash, logIndex: 2, makingAmountRaw: '1000000',
    takingAmountRaw: String(qty), feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height, 7),
    confirmations: 2, updatedAt: 1_800_000_000_000 });
  logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
    takingAmount: qty, txHash, logIndex: 4, blockNumber: height + 1, blockHash: blockHashFor(height + 1) }));
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 2)?.state, 'dust_accumulated', '整张规范回执尚不可读时保留旧索引');
  receipts.set(txHash, { transactionHash: txHash, blockNumber: `0x${(height + 1).toString(16)}`, blockHash: blockHashFor(height + 1), status: '0x1', logs });
  const result = await poll();
  assert.equal(result.filledCount, 0);
  assert.equal(store.getKyberFillEvent(txHash, 2), null);
  assert.equal(store.getKyberFillEvent(txHash, 4)?.state, 'finalized');
  assert.equal(store.getKyberFillEvent(txHash, 4)?.blockNumber, height + 1);
  assert.equal(store.getKyberOrder(orderHash)?.status, 'filled');
  assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '1000000');
  assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '1000000');
  assert.deepEqual(halts, []);
});

test('Kyber 成交暂时离链又按相同日志索引重入，整次只记一笔', async t => {
  const { store, chain, logs, receipts, addOrder, poll, halts } = makeKyberRecoveryFixture(t);
  const height = chain.latest - 2;
  const orderHash = addOrder(1, height - 2, 1n), txHash = blockHashFor(80_012);
  store.accumulateKyberDustAndMaybeOpenPosition({ orderHash, txHash, logIndex: 2, makingAmountRaw: '1000000',
    takingAmountRaw: '1000000000000000000', feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height, 7),
    confirmations: 2, updatedAt: 1_800_000_000_000 });
  receipts.set(txHash, null);
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 2)?.state, 'dust_accumulated');
  logs.push(makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
    takingAmount: 1_000_000_000_000_000_000n, txHash, logIndex: 2, blockNumber: height + 1, blockHash: blockHashFor(height + 1) }));
  receipts.set(txHash, { transactionHash: txHash, blockNumber: `0x${(height + 1).toString(16)}`, blockHash: blockHashFor(height + 1), status: '0x1', logs });
  chain.finalized = chain.latest;
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 2)?.state, 'finalized');
  assert.equal(store.getKyberFillEvent(txHash, 2)?.blockNumber, height + 1);
  assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '1000000');
  assert.deepEqual(halts, []);
});

test('Kyber 范围索引漏掉重入交易时从回执定位规范块，再核对整单', async t => {
  const { store, chain, logs, receipts, addOrder, poll, halts } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 8;
  const orderHash = addOrder(1, height - 2, 1n), txHash = blockHashFor(80_013);
  const qty = 1_000_000_000_000_000_000n;
  store.accumulateKyberDustAndMaybeOpenPosition({ orderHash, txHash, logIndex: 2, makingAmountRaw: '1000000',
    takingAmountRaw: String(qty), feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height, 7),
    confirmations: 2, updatedAt: 1_800_000_000_000 });
  const newBlock = height + 1, blockHash = blockHashFor(newBlock);
  const fill = makeOrderFilledLog({ orderHash, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
    takingAmount: qty, txHash, logIndex: 3, blockNumber: newBlock, blockHash });
  logs.push(fill);
  receipts.set(txHash, { transactionHash: txHash, blockNumber: `0x${newBlock.toString(16)}`, blockHash, status: '0x1', logs: [fill] });
  chain.onRange = () => [];
  await poll();
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 2), null);
  assert.equal(store.getKyberFillEvent(txHash, 3)?.state, 'finalized');
  assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '1000000');
  assert.deepEqual(halts, []);
});

test('Kyber 撤前余量有差额时先定位离链成交，已有补扫队列也能从规范回执找回', async t => {
  const { store, chain, logs, receipts, addOrder, poll, halts } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 40, cancelHeight = height + 3;
  const orderHash = addOrder(1, height - 2, 1n), txHash = blockHashFor(80_016);
  const qty = 400_000_000_000_000_000n;
  store.accumulateKyberDustAndMaybeOpenPosition({ orderHash, txHash, logIndex: 2, makingAmountRaw: '400000',
    takingAmountRaw: String(qty), feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height, 7),
    confirmations: 2, updatedAt: 1_800_000_000_000 });
  const newBlock = height + 1, blockHash = blockHashFor(newBlock);
  const fill = makeOrderFilledLog({ orderHash, remainingMakerAmount: 600_000n, makingAmount: 400_000n,
    takingAmount: qty, txHash, logIndex: 3, blockNumber: newBlock, blockHash });
  logs.push(fill, { address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_CANCELED_TOPIC, `0x${VAULT_ADDR.slice(2).padStart(64, '0')}`],
    data: abiCoder.encode(['bytes32', 'uint256'], [orderHash, 600_001n]), transactionHash: blockHashFor(81_016),
    logIndex: '0x4', blockNumber: cancelHeight, blockHash: blockHashFor(cancelHeight) });
  receipts.set(txHash, { transactionHash: txHash, blockNumber: `0x${newBlock.toString(16)}`, blockHash, status: '0x1', logs: [fill] });
  store.setMeta(`kyber_cancel_block:${orderHash}`, String(cancelHeight));
  store.setMeta('kyber_cancel_rescans', JSON.stringify([{ orderHash, blockHash: blockHashFor(cancelHeight), nextBlock: height - 500, endBlock: cancelHeight }]));
  chain.onRange = () => [];
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 3)?.state, 'finalized');
  for (let i = 0; i < 6; i++) await poll();
  assert.equal(store.getKyberOrder(orderHash)?.status, 'canceled');
  assert.equal(store.getKyberOrder(orderHash)?.filledMakingRaw, '400000');
  assert.deepEqual(halts, []);
});

for (const source of ['range', 'receipt', 'both-orders-in-receipt']) {
  test(`Kyber 同一交易索引在规范链改属另一跟踪订单，保留两单证据和原对冲（${source}）`, async t => {
    const { store, chain, logs, receipts, addOrder, poll, host, halts } = makeKyberRecoveryFixture(t);
    const height = chain.finalized - 30;
    const a = addOrder(1, height - 2, source === 'both-orders-in-receipt' ? 1n : 0n), b = addOrder(2, height - 2, 1n);
    const txHash = blockHashFor(80_014), qty = 1_000_000_000_000_000_000n;
    const claimed = store.claimKyberFillAndOpenPosition({ orderHash: a, txHash, logIndex: 2, makingAmountRaw: '1000000',
      takingAmountRaw: String(qty), feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height, 7),
      confirmations: 2, provisional: true, positionId: 'protected', hedgeRatio: 1, updatedAt: 1_800_000_000_000 })!;
    store.updatePosition({ ...claimed.position, status: 'provisional_hedged', hedgedStrcQty: '1' });
    let unwinds = 0;
    host.hedger.unwindShort = async () => { unwinds++; throw new Error('unexpected unwind'); };
    const newBlock = source === 'both-orders-in-receipt' ? height : height + 1, blockHash = blockHashFor(newBlock);
    const fill = makeOrderFilledLog({ orderHash: b, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
      takingAmount: qty, txHash, logIndex: 2, blockNumber: newBlock, blockHash });
    logs.push(fill);
    if (source === 'both-orders-in-receipt') {
      logs.push(makeOrderFilledLog({ orderHash: a, remainingMakerAmount: 0n, makingAmount: 1_000_000n,
        takingAmount: qty, txHash, logIndex: 3, blockNumber: newBlock, blockHash }));
    }
    receipts.set(txHash, { transactionHash: txHash, blockNumber: `0x${newBlock.toString(16)}`, blockHash, status: '0x1', logs });
    if (source !== 'range') chain.onRange = () => [];
    await poll();
    await poll();
    await poll();
    assert.equal(store.getKyberOrder(a)?.status, 'attention');
    assert.equal(store.getKyberOrder(b)?.status, 'attention');
    assert.ok(store.getKyberOrder(b)?.error?.includes(txHash));
    assert.equal(store.getKyberFillEvent(txHash, 2)?.orderHash, a);
    assert.equal(store.getPosition('protected')?.hedgedStrcQty, '1');
    assert.equal(store.getPosition('protected')?.status, 'attention');
    assert.equal(unwinds, 0);
    assert.equal(halts.length, 1);
  });
}

for (const status of ['0x0', '0x1']) {
  test(`Kyber 旧成交重组后，重入回执 ${status} 与最终块均无本单成交才撤回`, async t => {
    const { store, chain, receipts, addOrder, poll, halts } = makeKyberRecoveryFixture(t);
    const height = chain.finalized - 25;
    const orderHash = addOrder(1, height - 2, 0n), txHash = blockHashFor(80_011);
    store.accumulateKyberDustAndMaybeOpenPosition({ orderHash, txHash, logIndex: 2, makingAmountRaw: '1000000',
      takingAmountRaw: '1000000000000000000', feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height, 7),
      confirmations: 2, updatedAt: 1_800_000_000_000 });
    const replacement = { transactionHash: txHash, blockNumber: `0x${(height + 1).toString(16)}`, blockHash: blockHashFor(height + 1), status };
    receipts.set(txHash, { ...replacement, blockHash: blockHashFor(height + 1, 5), logs: [] });
    await poll();
    await poll();
    assert.equal(store.getKyberFillEvent(txHash, 2)?.state, 'dust_accumulated');
    receipts.set(txHash, { ...replacement, logs: null });
    await poll();
    assert.deepEqual(halts, []);
    receipts.set(txHash, { ...replacement, logs: [] });
    await poll();
    assert.equal(store.getKyberFillEvent(txHash, 2)?.state, 'reorg_reverted');
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '0');
    assert.equal(halts.length, 1);
  });
}

test('Kyber 到期订单按批次核对，硬撤以最终块里的协议事件及撤前余额为准', async t => {
  const { store, chain, logs, ranges, remainingCalls, halts, binance, addOrder, poll } = makeKyberRecoveryFixture(t);
  const height = chain.finalized - 30;
  const unproven: Hex[] = [];
  for (let i = 0; i < 9; i++) unproven.push(addOrder(i, height, 1n, { status: 'canceling', cancelRequestedAt: 1_800_000_000_000 }));
  const canceled = addOrder(10, height, 1n);
  const partialUnknown = addOrder(11, height, 1n);
  const empty = addOrder(12, height, 0n);
  const recoverable = addOrder(13, height, 1n);
  for (const [index, [hash, raw]] of ([[canceled, 0n], [partialUnknown, 400_001n], [recoverable, 600_001n]] as const).entries()) {
    logs.push({ address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_CANCELED_TOPIC, `0x${VAULT_ADDR.slice(2).padStart(64, '0')}`],
      data: abiCoder.encode(['bytes32', 'uint256'], [hash, raw]),
      blockNumber: height + 1, blockHash: blockHashFor(height + 1), transactionHash: blockHashFor(80_000 + index), logIndex: index });
  }
  await poll();
  assert.equal(remainingCalls.length, 8);
  assert.equal(store.getKyberOrder(canceled)?.status, 'open');
  await poll();
  assert.equal(store.getKyberOrder(canceled)?.status, 'canceled');
  assert.equal(store.getKyberOrder(partialUnknown)?.status, 'open');
  assert.equal(store.getKyberOrder(empty)?.status, 'expired');
  // P0-5：unproven 缺规范撤单证据，首批完成有界补扫者立即转 attention 并停机告警，其余仍在补扫队列中保持 canceling
  assert.ok(unproven.every(hash => ['canceling', 'attention'].includes(store.getKyberOrder(hash)?.status ?? '')));
  assert.ok(unproven.some(hash => store.getKyberOrder(hash)?.status === 'attention'));
  assert.ok(halts.length >= 1 && halts.some((h: string) => h.includes('无规范撤单证据')));

  // 每次 poll 重新创建通道。让一单的单独补扫遇到暂缺响应，另一单找回之前遗漏的成交。
  const txHash = blockHashFor(81_000);
  logs.push(makeOrderFilledLog({ orderHash: recoverable, remainingMakerAmount: 600_000n, makingAmount: 400_000n,
    takingAmount: 400_000_000_000_000_000n, txHash, logIndex: 4, blockNumber: height, blockHash: blockHashFor(height) }));
  chain.finalized++;
  chain.latest++;
  chain.onRange = () => ranges.at(-1)?.topics?.[2] === partialUnknown ? null : undefined;
  await poll();
  assert.equal(store.getKyberFillEvent(txHash, 4)?.state, 'finalized');
  assert.equal(store.getKyberOrder(partialUnknown)?.status, 'open');
  assert.equal(JSON.parse(store.getMeta(KYBER_FILL_SCAN_CURSOR_KEY)!).finalized, chain.finalized);
  // P0-5：unproven 缺规范撤单证据，首轮完成有界全量补扫后须立即转 attention 并停机告警
  assert.ok(halts.length >= 1 && halts.some((h: string) => h.includes('无规范撤单证据')));
  assert.ok(unproven.some(hash => store.getKyberOrder(hash)?.status === 'attention'));
  chain.onRange = undefined;
  for (let i = 0; i < 4 && store.getKyberOrder(partialUnknown)?.status !== 'attention'; i++) await poll();
  assert.equal(store.getKyberOrder(recoverable)?.status, 'canceled');
  assert.equal(store.getKyberOrder(recoverable)?.filledMakingRaw, '400000');
  assert.equal(store.getKyberOrder(partialUnknown)?.status, 'attention');
  assert.match(store.getKyberOrder(partialUnknown)?.error ?? '', /补扫.*400001/);
  // P0-5：9 笔缺撤单证据的 unproven 均经有界补扫后转 attention + 停机，连同 partialUnknown 共 10 次停机，且绝不静默滞留 canceling
  assert.ok(unproven.every(hash => store.getKyberOrder(hash)?.status === 'attention'));
  const haltsBeforeHedged = halts.length;
  assert.equal(haltsBeforeHedged, 10);

  // 已有预对冲时也要先完整补扫，确认账差后保留原仓并只发出一次停机。
  const hedged = addOrder(20, height - 5, 1n, { makingAmountRaw: '1000000000', takingAmountRaw: String(1000n * 10n ** 18n) });
  const fillTx = blockHashFor(82_000), posId = 'kyber-cancel-rescan-hedge';
  const take = 400n * 10n ** 18n;
  const claimed = store.claimKyberFillAndOpenPosition({ orderHash: hedged, txHash: fillTx, logIndex: 2, makingAmountRaw: '400000000',
    takingAmountRaw: String(take), feeAmountRaw: '0', blockNumber: height, blockHash: blockHashFor(height), confirmations: 2,
    provisional: true, positionId: posId, hedgeRatio: 1, updatedAt: 1_800_000_000_000 });
  assert.ok(claimed);
  store.markKyberFillProvisionalHedged(fillTx, 2, 1_800_000_000_000);
  store.updatePosition({ ...claimed.position, status: 'provisional_hedged', hedgedStrcQty: '4' });
  logs.push(makeOrderFilledLog({ orderHash: hedged, remainingMakerAmount: 600_000_000n, makingAmount: 400_000_000n,
    takingAmount: take, txHash: fillTx, logIndex: 2, blockNumber: height, blockHash: blockHashFor(height) }));
  logs.push({ address: KYBER_DSLO_CONTRACTS.protocol, topics: [KYBER_ORDER_CANCELED_TOPIC, abiCoder.encode(['address'], [VAULT_ADDR])],
    data: abiCoder.encode(['bytes32', 'uint256'], [hedged, 500_000_001n]), blockNumber: height + 1, blockHash: blockHashFor(height + 1),
    transactionHash: blockHashFor(82_001), logIndex: 5 });
  await poll();
  assert.equal(store.getPosition(posId)?.status, 'provisional_hedged');
  assert.equal(halts.length, haltsBeforeHedged);
  await poll();
  assert.equal(store.getKyberOrder(hedged)?.status, 'attention');
  assert.equal(store.getPosition(posId)?.hedgedStrcQty, '4');
  assert.equal(binance.orders.length, 0);
  await poll();
  assert.equal(halts.length, haltsBeforeHedged + 1);
});

test('createKyberClient：可注入 fetchImpl 完成 sign-message / postOrder / listAccountOrders 与异常分类', async () => {
  const getters = encodeKyberLinearGetters(1_000_000_000n, 1_100_000_000_000_000_000_000n);
  const pred = encodeKyberStandardPredicate(VAULT_ADDR, 0n, 1_800_000_180);
  const orderObj: KyberDsloOrder = {
    salt: 777n,
    makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
    takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
    maker: VAULT_ADDR,
    receiver: VAULT_ADDR,
    allowedSender: ZERO_ADDRESS,
    makingAmount: 1_000_000_000n,
    takingAmount: 1_100_000_000_000_000_000_000n,
    feeConfig: packKyberFeeConfig(),
    makerAssetData: '0x',
    takerAssetData: '0x',
    getMakerAmount: getters.getMakerAmount,
    getTakerAmount: getters.getTakerAmount,
    predicate: pred,
    interaction: '0x',
  };
  const expectedHash = computeKyberOrderDigest(orderObj);

  let mode: 'ok' | 'mismatch' | '429' | '500' = 'ok';
  const client = createKyberClient({
    baseUrl: 'https://mock.kyber.local',
    fetchImpl: async (url) => {
      const u = String(url);
      if (mode === '429') return new Response(JSON.stringify({ message: 'rate limit' }), { status: 429 });
      if (mode === '500') return new Response(JSON.stringify({ message: 'internal' }), { status: 500 });
      if (u.endsWith('/write/api/v1/orders/sign-message')) {
        return new Response(JSON.stringify({
          data: {
            message: {
              salt: orderObj.salt.toString(),
              makerAsset: orderObj.makerAsset,
              takerAsset: orderObj.takerAsset,
              maker: orderObj.maker,
              receiver: orderObj.receiver,
              allowedSender: orderObj.allowedSender,
              makingAmount: orderObj.makingAmount.toString(),
              takingAmount: orderObj.takingAmount.toString(),
              feeConfig: orderObj.feeConfig.toString(),
              makerAssetData: orderObj.makerAssetData,
              takerAssetData: orderObj.takerAssetData,
              getMakerAmount: orderObj.getMakerAmount,
              getTakerAmount: orderObj.getTakerAmount,
              predicate: orderObj.predicate,
              interaction: orderObj.interaction,
            },
          },
        }), { status: 200 });
      }
      if (u.endsWith('/write/api/v1/orders')) {
        const retHash = mode === 'mismatch' ? ('0x' + 'ff'.repeat(32)) : expectedHash;
        return new Response(JSON.stringify({ data: { id: '42', orderHash: retHash } }), { status: 200 });
      }
      if (u.includes('/read-ks/api/v1/orders')) {
        return new Response(JSON.stringify({
          data: {
            orders: [{
              id: '42',
              orderHash: expectedHash,
              maker: VAULT_ADDR,
              makerAsset: orderObj.makerAsset,
              takerAsset: orderObj.takerAsset,
              makingAmount: orderObj.makingAmount.toString(),
              takingAmount: orderObj.takingAmount.toString(),
              filledMakingAmount: '0',
              filledTakingAmount: '0',
              status: 'active',
              expiredAt: 1_800_000_180,
            }],
          },
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const signRes = await client.requestSignMessage({
    chainId: '1',
    makerAsset: orderObj.makerAsset,
    takerAsset: orderObj.takerAsset,
    maker: VAULT_ADDR,
    makingAmount: orderObj.makingAmount.toString(),
    takingAmount: orderObj.takingAmount.toString(),
    expiredAt: 1_800_000_180,
  });
  assert.equal(signRes.orderHash, expectedHash);

  const postRes = await client.postOrder({
    chainId: '1',
    makerAsset: orderObj.makerAsset,
    takerAsset: orderObj.takerAsset,
    maker: orderObj.maker,
    receiver: orderObj.receiver,
    makingAmount: orderObj.makingAmount.toString(),
    takingAmount: orderObj.takingAmount.toString(),
    feeConfig: orderObj.feeConfig.toString(),
    salt: orderObj.salt.toString(),
    makerAssetData: '0x',
    takerAssetData: '0x',
    getMakerAmount: orderObj.getMakerAmount,
    getTakerAmount: orderObj.getTakerAmount,
    predicate: orderObj.predicate,
    interaction: '0x',
    expiredAt: 1_800_000_180,
    signature: '0x1234',
  }, expectedHash);
  assert.equal(postRes.id, '42');
  assert.equal(postRes.orderHash, expectedHash);

  const list = await client.listAccountOrders(VAULT_ADDR);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.orderHash, expectedHash);

  mode = 'mismatch';
  await assert.rejects(
    client.postOrder({
      chainId: '1',
      makerAsset: orderObj.makerAsset,
      takerAsset: orderObj.takerAsset,
      maker: orderObj.maker,
      receiver: orderObj.receiver,
      makingAmount: orderObj.makingAmount.toString(),
      takingAmount: orderObj.takingAmount.toString(),
      feeConfig: orderObj.feeConfig.toString(),
      salt: orderObj.salt.toString(),
      makerAssetData: '0x',
      takerAssetData: '0x',
      getMakerAmount: orderObj.getMakerAmount,
      getTakerAmount: orderObj.getTakerAmount,
      predicate: orderObj.predicate,
      interaction: '0x',
      expiredAt: 1_800_000_180,
      signature: '0x1234',
    }, expectedHash),
    (err: unknown) => err instanceof KyberApiError && err.kind === 'uncertain',
  );

  mode = '429';
  await assert.rejects(
    client.listAccountOrders(VAULT_ADDR),
    (err: unknown) => err instanceof KyberApiError && err.kind === 'rate_limited',
  );
  mode = '500';
  await assert.rejects(
    client.listAccountOrders(VAULT_ADDR),
    (err: unknown) => err instanceof KyberApiError && err.kind === 'uncertain',
  );
});

test('Kyber 共享 maxTotalUsdc 预算 + apyUSD ERC-4626 全额 NAV 定价与 vaultRate 缩放对冲 + 2确认预对冲转 finalized 终局', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-flow-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const fakeBin = makeFakeBinance();
    const fakeKyber = makeFakeKyberClient(0n);
    const nowRef = { ms: 1_800_000_000_000 };
    const hedger = new ApyxStrcHedger({
      store,
      binance: fakeBin.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => nowRef.ms,
      sleep: async () => { /* noop */ },
      log: () => { /* noop */ },
    });

    const latestBlockRef = { num: 20_000_101 };
    const finalizedBlockRef = { num: 20_000_090 };
    const canonicalHashes = new Map<number, Hex>();
    for (let b = 20_000_080; b <= 20_000_140; b++) {
      canonicalHashes.set(b, blockHashFor(b));
    }
    const logsByHeight = new Map<number, RawRpcLogLike[]>();
    const remainingByHash = new Map<string, bigint>();

    const mockRpc = {
      async request(method: string, params?: unknown[]) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = String(params?.[0] ?? '');
          const n = tag === 'latest'
            ? latestBlockRef.num
            : tag === 'finalized'
              ? finalizedBlockRef.num
              : Number(BigInt(tag));
          return {
            number: `0x${n.toString(16)}`,
            hash: canonicalHashes.get(n) ?? blockHashFor(n),
            parentHash: canonicalHashes.get(n - 1) ?? blockHashFor(n - 1),
            timestamp: `0x${Math.floor(nowRef.ms / 1000).toString(16)}`,
          };
        }
        if (method === 'eth_getBlockByHash') {
          const h = String(params?.[0] ?? '').toLowerCase();
          for (const [n, ch] of canonicalHashes.entries()) {
            if (ch.toLowerCase() === h) {
              return {
                number: `0x${n.toString(16)}`,
                hash: ch,
                parentHash: canonicalHashes.get(n - 1) ?? blockHashFor(n - 1),
                timestamp: `0x${Math.floor(nowRef.ms / 1000).toString(16)}`,
              };
            }
          }
          return null;
        }
        if (method === 'eth_getLogs') {
          const filter = (params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string; blockHash?: string; topics?: LogTopicFilter };
          let matched: RawRpcLogLike[] = [];
          if (filter.blockHash) {
            for (const [n, ch] of canonicalHashes.entries()) {
              if (ch.toLowerCase() === filter.blockHash.toLowerCase()) {
                matched = logsByHeight.get(n) ?? [];
                break;
              }
            }
          } else {
            const from = Number(BigInt(filter.fromBlock ?? '0x0'));
            const to = Number(BigInt(filter.toBlock ?? '0x0'));
            for (let b = from; b <= to; b++) {
              matched.push(...(logsByHeight.get(b) ?? []));
            }
          }
          return matched.filter(log => matchesLogTopics(log, filter.topics));
        }
        if (method === 'eth_call') {
          const call = (params?.[0] ?? {}) as { to?: string; data?: string };
          const to = String(call.to ?? '').toLowerCase();
          const data = String(call.data ?? '').toLowerCase();
          if (to === HISTORY_STORAGE) {
            const blk = Number(BigInt(data));
            return canonicalHashes.get(blk) ?? blockHashFor(blk);
          }
          if (to === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()) {
            for (const [h, rem] of remainingByHash.entries()) {
              if (data === encodeKyberRemainingRawCall(h)) {
                return abiCoder.encode(['uint256'], [rem]);
              }
            }
            if (data === encodeKyberNonceCall(VAULT_ADDR)) {
              return abiCoder.encode(['uint256'], [0n]);
            }
          }
        }
        throw new Error(`unexpected rpc ${method}`);
      },
      async batch(this: { request(m: string, p?: unknown[]): Promise<unknown> }, calls: readonly { method: string; params?: unknown[] }[]) {
        const out = [];
        for (const c of calls) {
          try { out.push({ ok: true as const, result: await this.request(c.method, c.params) }); }
          catch (error) { out.push({ ok: false as const, error: error instanceof Error ? error : new Error(String(error)) }); }
        }
        return out;
      },
    } as unknown as RpcClient;

    const txActions: VaultOperatorTxAction[] = [];
    const halts: string[] = [];
    const vaultState = makeVaultState(3, '0');
    const walletState = makeWalletState();
    const cowActiveUsdcRef = { value: 1200 }; // 已占 1200 USDC，maxTotalUsdc=3000 -> Kyber 最多再挂 1800 USDC

    const host: KyberEngineHost = {
      store,
      hedger,
      kyber: fakeKyber.client,
      now: () => nowRef.ms,
      provisionalConfirmations: 2,
      log: () => { /* noop */ },
      getMode: () => 'live',
      getVaultAddress: () => VAULT_ADDR,
      getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK,
      getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => walletState,
      getOnchainVault: () => vaultState,
      createRpc: () => mockRpc,
      executeVaultOperatorTx: async (action) => {
        txActions.push(action);
        return { tx: null, broadcastOutcome: 'sent' };
      },
      triggerHalt: async (reason) => { halts.push(reason); },
      getCowActiveBuyUsdc: () => cowActiveUsdcRef.value,
      isQuoteContextValid: () => true,
    };

    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 50,
      apyUsdEnabled: true,
      maxTotalUsdc: 3000,
      tiers: [
        { discountPct: 6, amountUsdc: 2000, enabled: true }, // Kyber 份额 = 1000 USDC
        { discountPct: 10, amountUsdc: 2000, enabled: true }, // 若全挂超 maxTotalUsdc（1200+1000+1000=3200 > 3000），应被预算闸门跳过
      ],
      apyUsdTiers: [
        { discountPct: 8, amountUsdc: 1600, enabled: true }, // Kyber 份额 = 800 USDC -> 1200+1000+800=3000 刚好达 1.0x 上限
      ],
    };

    const channel = new ApyxKyberChannel();
    const anchor: ConservativeAnchorResult = {
      ok: true,
      anchorCr: 0.99,
      cappedCr: 0.99,
      liveEstimatedCr: 0.99,
      strcAdjusted: false,
      reason: null,
    };
    const ac = new AbortController();

    await channel.syncBuyLadder(host, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });

    // 验证严格共享 1.0x maxTotalUsdc：仅应挂出 1 笔 apxUSD (1000) + 1 笔 apyUSD (800)，总计 1800 (+ CoW 1200 = 3000)
    assert.equal(fakeKyber.posted.length, 2);
    const activeOrders = store.listActiveKyberOrders('live');
    assert.equal(activeOrders.length, 2);
    const apxOrder = activeOrders.find(o => o.baseAsset === 'apxUSD')!;
    const apyOrder = activeOrders.find(o => o.baseAsset === 'apyUSD')!;
    assert.equal(apxOrder.makingAmountRaw, '1000000000');
    assert.equal(apyOrder.makingAmountRaw, '800000000');
    // apyUSD 挂单价应基于 ERC-4626 全额净值 0.99 * 1.08 = 1.0692 的 8% 折价 = 0.983664
    const expectedApyRef = computeApyFullNavUsd(0.99, 1.08);
    assert.ok(Math.abs(apyOrder.limitPriceUsd - expectedApyRef * 0.92) < 1e-4);
    assert.equal(apyOrder.entryVaultRate, 1.08);

    const committed = computeKyberCommittedUsdc(activeOrders, [], Math.floor(nowRef.ms / 1000));
    assert.equal(committed.effectiveUsdc, 1800);
    assert.deepEqual(splitTierAmounts(2000, cfg), { cowUsdc: 1000, kyberUsdc: 1000 });

    // 模拟 apyUSD 买单在块 20_000_100 发生 50% 部分成交（400 USDC -> ~406.64 apyUSD），fee = 0.4 USDC
    // 当前 latest = 20_000_101 -> confirmations = 2 >= provisionalConfirmations -> 触发 2 确认预对冲
    const fillTx = ('0x' + 'aa'.repeat(32)) as Hex;
    const fillBlock = 20_000_100;
    const fillMaking = 400_000_000n;
    const fillTaking = BigInt(apyOrder.takingAmountRaw) / 2n;
    logsByHeight.set(fillBlock, [
      makeOrderFilledLog({
        orderHash: apyOrder.orderHash as Hex,
        remainingMakerAmount: 400_000_000n,
        makingAmount: fillMaking,
        takingAmount: fillTaking,
        txHash: fillTx,
        logIndex: 4,
        blockNumber: fillBlock,
        blockHash: canonicalHashes.get(fillBlock)!,
      }),
      makeFeeLog({
        amount: 400_000n,
        txHash: fillTx,
        logIndex: 5,
        blockNumber: fillBlock,
        blockHash: canonicalHashes.get(fillBlock)!,
      }),
    ]);
    remainingByHash.set(apyOrder.orderHash, 400_000_001n);

    const poll1 = await channel.pollOrdersAndFills(host, {
      cfg,
      effectiveHedgeRatio: 0.75,
      strcLivePrice: 100,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.equal(poll1.filledCount, 1);
    assert.equal(fakeBin.orders.length, 1);
    // STRC 对冲量应按 apyUSD * entryVaultRate(1.08) * anchorCr(0.99) * hedgeRatio(0.75) / 100 计算（约 3.2 STRC，明显大于不乘 vaultRate 的 3.0）
    const hedgedQty = Number(fakeBin.orders[0]!.quantity);
    assert.ok(hedgedQty >= 3.2 && hedgedQty <= 3.4, `expected vaultRate-scaled hedge qty ~3.2-3.3, got ${hedgedQty}`);

    const positionsAfterProvisional = store.listActivePositions('live');
    assert.equal(positionsAfterProvisional.length, 1);
    assert.equal(positionsAfterProvisional[0]!.venue, 'kyber');
    assert.equal(positionsAfterProvisional[0]!.baseAsset, 'apyUSD');
    assert.equal(positionsAfterProvisional[0]!.status, 'provisional_hedged');
    assert.equal(store.getKyberFillEvent(fillTx, 4)?.feeAmountRaw, '400000');
    assert.equal(store.getKyberFillEvent(fillTx, 4)?.state, 'provisional_hedged');

    // 推进 finalized 高度到 20_000_105 -> EIP-2935 终局证明 + remainingRaw 守恒通过 -> 升级为 hedged & finalized
    finalizedBlockRef.num = 20_000_105;
    latestBlockRef.num = 20_000_115;
    await channel.pollOrdersAndFills(host, {
      cfg,
      effectiveHedgeRatio: 0.75,
      strcLivePrice: 100,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.equal(store.getKyberFillEvent(fillTx, 4)?.state, 'finalized');
    assert.equal(store.getPosition(positionsAfterProvisional[0]!.id)?.status, 'hedged');
    assert.equal(halts.length, 0);
    assert.equal(txActions.length, 0);
    remainingByHash.set(apxOrder.orderHash, 0n);
    const expiryPoll = { cfg, effectiveHedgeRatio: 0.75, strcLivePrice: 100, strcRules: STRC_RULES, signal: ac.signal };
    nowRef.ms = (apyOrder.expiredAt + 60) * 1000;
    await channel.pollOrdersAndFills(host, expiryPoll);
    assert.equal(store.getKyberOrder(apxOrder.orderHash)?.status, 'open');
    assert.equal(store.getKyberOrder(apyOrder.orderHash)?.status, 'partial');
    nowRef.ms += 1000;
    await channel.pollOrdersAndFills(host, expiryPoll);
    assert.equal(store.getKyberOrder(apxOrder.orderHash)?.status, 'expired');
    assert.equal(store.getKyberOrder(apyOrder.orderHash)?.status, 'expired');
    assert.equal(store.getKyberOrder(apyOrder.orderHash)?.filledMakingRaw, '400000000');
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('Kyber 深重组自动 reduceOnly 回滚空单并停机 + Dust Accumulator 触发链上硬撤与上限冻结', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-reorg-dust-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const nowRef = { ms: 1_800_000_000_000 };
    const fakeBin = makeFakeBinance(() => nowRef.ms);
    const fakeKyber = makeFakeKyberClient(0n);
    const hedger = new ApyxStrcHedger({
      store,
      binance: fakeBin.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => nowRef.ms,
      sleep: async () => { /* noop */ },
      log: () => { /* noop */ },
    });

    const latestBlockRef = { num: 20_000_201 };
    const finalizedBlockRef = { num: 20_000_190 };
    const canonicalHashes = new Map<number, Hex>();
    for (let b = 20_000_180; b <= 20_000_220; b++) {
      canonicalHashes.set(b, blockHashFor(b));
    }
    const logsByHeight = new Map<number, RawRpcLogLike[]>();
    const receipts = new Map<string, Record<string, unknown>>();

    const mockRpc = {
      async request(method: string, params?: unknown[]) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_getBlockByNumber') {
          const tag = String(params?.[0] ?? '');
          const n = tag === 'latest'
            ? latestBlockRef.num
            : tag === 'finalized'
              ? finalizedBlockRef.num
              : Number(BigInt(tag));
          return {
            number: `0x${n.toString(16)}`,
            hash: canonicalHashes.get(n) ?? blockHashFor(n),
            parentHash: canonicalHashes.get(n - 1) ?? blockHashFor(n - 1),
            timestamp: `0x${Math.floor(nowRef.ms / 1000).toString(16)}`,
          };
        }
        if (method === 'eth_call') {
          const call = params?.[0] as { to: string; data: string };
          if (call.to === HISTORY_STORAGE) {
            const height = Number(BigInt(call.data));
            return canonicalHashes.get(height) ?? blockHashFor(height);
          }
          return abiCoder.encode(['uint256'], [0n]);
        }
        if (method === 'eth_getTransactionReceipt') {
          return receipts.get(String(params?.[0] ?? '').toLowerCase()) ?? null;
        }
        if (method === 'eth_getLogs') {
          const filter = (params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string; topics?: LogTopicFilter };
          const from = Number(BigInt(filter.fromBlock ?? '0x0'));
          const to = Number(BigInt(filter.toBlock ?? '0x0'));
          const matched: RawRpcLogLike[] = [];
          for (let b = from; b <= to; b++) matched.push(...(logsByHeight.get(b) ?? []));
          return matched.filter(log => matchesLogTopics(log, filter.topics));
        }
        throw new Error(`unexpected rpc ${method}`);
      },
      async batch(this: { request(m: string, p?: unknown[]): Promise<unknown> }, calls: readonly { method: string; params?: unknown[] }[]) {
        const out = [];
        for (const c of calls) {
          try { out.push({ ok: true as const, result: await this.request(c.method, c.params) }); }
          catch (error) { out.push({ ok: false as const, error: error instanceof Error ? error : new Error(String(error)) }); }
        }
        return out;
      },
    } as unknown as RpcClient;

    const txActions: VaultOperatorTxAction[] = [];
    const halts: string[] = [];
    const messages: string[] = [];
    const vaultState = makeVaultState(3, '0');
    const walletState = makeWalletState();

    const host: KyberEngineHost = {
      store,
      hedger,
      kyber: fakeKyber.client,
      now: () => nowRef.ms,
      provisionalConfirmations: 2,
      log: message => { messages.push(message); },
      getMode: () => 'live',
      getVaultAddress: () => VAULT_ADDR,
      getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK,
      getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => walletState,
      getOnchainVault: () => vaultState,
      createRpc: () => mockRpc,
      executeVaultOperatorTx: async (action) => {
        txActions.push(action);
        return { tx: null, broadcastOutcome: 'sent' };
      },
      triggerHalt: async (reason) => { halts.push(reason); },
      getCowActiveBuyUsdc: () => 0,
      isQuoteContextValid: () => true,
    };

    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 100,
      maxTotalUsdc: 5000,
      maxUnhedgedDustUsd: 5, // 低阈值便于验证碎单上限冻结
      tiers: [{ discountPct: 6, amountUsdc: 1000, enabled: true }],
    };
    const anchor: ConservativeAnchorResult = {
      ok: true,
      anchorCr: 0.99,
      cappedCr: 0.99,
      liveEstimatedCr: 0.99,
      strcAdjusted: false,
      reason: null,
    };
    const channel = new ApyxKyberChannel();
    const ac = new AbortController();

    await channel.syncBuyLadder(host, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    const ord = store.listActiveKyberOrders('live')[0]!;

    // 场景 A：碎单成交（$4 USDC，低于 Binance minNotional $5 -> 进碎单桶 + 立即硬撤剩余挂单）
    const dustTx = ('0x' + 'dd'.repeat(32)) as Hex;
    logsByHeight.set(20_000_200, [
      makeOrderFilledLog({
        orderHash: ord.orderHash as Hex,
        remainingMakerAmount: 996_000_000n,
        makingAmount: 4_000_000n, // $4
        takingAmount: 4_300_000_000_000_000_000n,
        txHash: dustTx,
        logIndex: 1,
        blockNumber: 20_000_200,
        blockHash: canonicalHashes.get(20_000_200)!,
      }),
    ]);

    const dustPoll = await channel.pollOrdersAndFills(host, {
      cfg,
      effectiveHedgeRatio: 0.75,
      strcLivePrice: 100,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.equal(dustPoll.dustCancelTriggered, true);
    assert.equal(txActions.length, 1);
    assert.equal(txActions[0]!.kind, 'cancel_kyber_orders');
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '4000000');

    // 场景 B：大额成交在块 20_000_200 发生 2 确认预对冲后，块 20_000_200 发生深重组（区块哈希变更且回执消失）
    const bigTx = ('0x' + 'ee'.repeat(32)) as Hex;
    logsByHeight.get(20_000_200)!.push(
      makeOrderFilledLog({
        orderHash: ord.orderHash as Hex,
        remainingMakerAmount: 496_000_000n,
        makingAmount: 500_000_000n,
        takingAmount: 537_000_000_000_000_000_000n,
        txHash: bigTx,
        logIndex: 2,
        blockNumber: 20_000_200,
        blockHash: canonicalHashes.get(20_000_200)!,
      }),
    );
    await channel.pollOrdersAndFills(host, {
      cfg,
      effectiveHedgeRatio: 0.75,
      strcLivePrice: 100,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.ok(fakeBin.netShortQty() > 0);
    const pos = store.listActivePositions('live')[0]!;
    assert.equal(pos.status, 'provisional_hedged');

    // 模拟块 20_000_200 重组为新哈希，且原交易回执不存在
    canonicalHashes.set(20_000_200, blockHashFor(20_000_200, 999));
    logsByHeight.set(20_000_200, []);
    receipts.delete(bigTx);
    await channel.pollOrdersAndFills(host, {
      cfg,
      effectiveHedgeRatio: 0.75,
      strcLivePrice: 100,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.ok(fakeBin.netShortQty() > 0);
    assert.equal(store.getKyberFillEvent(bigTx, 2)?.state, 'provisional_hedged');
    assert.deepEqual(halts, []);
    finalizedBlockRef.num = 20_000_209;
    latestBlockRef.num = 20_000_220;
    await channel.pollOrdersAndFills(host, { cfg, effectiveHedgeRatio: 0.75, strcLivePrice: 100, strcRules: STRC_RULES, signal: ac.signal });
    assert.ok(fakeBin.netShortQty() > 0, '订单尚可再次成交时保留保护');
    nowRef.ms = (ord.expiredAt + 61) * 1000;
    await channel.pollOrdersAndFills(host, { cfg, effectiveHedgeRatio: 0.75, strcLivePrice: 100, strcRules: STRC_RULES, signal: ac.signal });
    // 必须自动 reduceOnly 平掉空单、标记 fill 为 reorg_reverted，并触发停机告警
    assert.equal(fakeBin.netShortQty(), 0, messages.slice(-3).join(' / '));
    assert.equal(fakeBin.orders.at(-1)?.reduceOnly, true);
    assert.equal(store.getKyberFillEvent(bigTx, 2)?.state, 'reorg_reverted');
    assert.equal(store.getKyberFillEvent(dustTx, 1)?.state, 'reorg_reverted');
    assert.ok(halts.length >= 1);
    assert.match(halts[0]!, /重组/);
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('锚价急跌 >=150 bps 触发链上硬撤单（>8 笔切换 O(1) advance_kyber_nonce）与 v2 金库静默兼容', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-crash-v2-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const fakeBin = makeFakeBinance();
    const fakeKyber = makeFakeKyberClient(0n);
    const nowRef = { ms: 1_800_000_000_000 };
    const hedger = new ApyxStrcHedger({
      store,
      binance: fakeBin.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => nowRef.ms,
      sleep: async () => { /* noop */ },
      log: () => { /* noop */ },
    });
    const txActions: VaultOperatorTxAction[] = [];
    let currentVault = makeVaultState(2); // 先测试 v2 金库向后兼容

    const currentWallet = makeWalletState();
    const host: KyberEngineHost = {
      store,
      hedger,
      kyber: fakeKyber.client,
      now: () => nowRef.ms,
      provisionalConfirmations: 2,
      log: () => { /* noop */ },
      getMode: () => 'live',
      getVaultAddress: () => VAULT_ADDR,
      getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK,
      getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => currentWallet,
      getOnchainVault: () => currentVault,
      createRpc: () => null,
      executeVaultOperatorTx: async (action) => {
        txActions.push(action);
        return { tx: null, broadcastOutcome: 'sent' };
      },
      triggerHalt: async () => { /* noop */ },
      getCowActiveBuyUsdc: () => 0,
      isQuoteContextValid: () => true,
    };

    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 100,
      maxTotalUsdc: 20_000,
      tiers: Array.from({ length: 9 }, (_, i) => ({
        discountPct: 5 + i,
        amountUsdc: 1000,
        enabled: true,
      })),
    };
    const channel = new ApyxKyberChannel();
    const ac = new AbortController();

    // 1) v2 金库开启 kyberEnabled 时，静默跳过 Kyber 实盘挂单（不报错、不破坏 CoW）
    await channel.syncBuyLadder(host, {
      anchor: { ok: true, anchorCr: 0.99, cappedCr: 0.99, liveEstimatedCr: 0.99, strcAdjusted: false, reason: null },
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.equal(fakeKyber.posted.length, 0);

    // 2) 切换为 v3 金库，挂满 9 笔买单（> KYBER_MAX_CANCEL_BATCH=8）
    currentVault = makeVaultState(3, '0');
    await channel.syncBuyLadder(host, {
      anchor: { ok: true, anchorCr: 0.99, cappedCr: 0.99, liveEstimatedCr: 0.99, strcAdjusted: false, reason: null },
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.equal(fakeKyber.posted.length, 9);

    // 3) 锚价瞬间下跌 162 bps（0.99 -> 0.974）-> 超过 8 笔批量上限，自动改走 O(1) advance_kyber_nonce
    await channel.syncBuyLadder(host, {
      anchor: { ok: true, anchorCr: 0.974, cappedCr: 0.974, liveEstimatedCr: 0.974, strcAdjusted: false, reason: null },
      snap: makeMockSnap(1.08),
      strcLivePrice: 98,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });
    assert.equal(txActions.length, 1);
    assert.equal(txActions[0]!.kind, 'advance_kyber_nonce');
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('放宽后的经验默认阈值 + rollbackApyxConfigToV0205 干净剥离 v0.210.0 字段与游标', () => {
  // 校验默认阈值放宽落位
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.crDropStepPct, 10);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.minCappedCr, 0.2);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.strcDrop1mPct, 6.0);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.strcDrop5mPct, 12.0);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.strcCooldownSec, 60);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.repriceThresholdBps, 80);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.hedgeSlip1Bps, 50);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.hedgeSlip2Bps, 120);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.hedgeMaxSpreadBps, 250);
  assert.equal(DEFAULT_APYX_EXEC_CONFIG.maxHoldHours, 168);
  assert.equal(DEFAULT_FLASH_LOOP_CONFIG.crDropStepPct, 10);
  assert.equal(DEFAULT_FLASH_LOOP_CONFIG.minCappedCr, 0.2);
  assert.equal(DEFAULT_FLASH_LOOP_CONFIG.hedgeMaxSpreadBps, 250);
  assert.equal(DEFAULT_FLASH_LOOP_CONFIG.maxStrcDropPct, 12);
  assert.equal(DEFAULT_APYX_ALERT_CONFIG.curveUsdcShareMinPct, 8.5);

  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-rollback-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    store.saveConfig({
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 60,
      apyUsdEnabled: true,
    }, 1, 1_800_000_000_000);
    store.setMeta(KYBER_FILL_SCAN_CURSOR_KEY, '21000000');
    store.close();

    // 1) dry-run 只读探测
    const dry = rollbackApyxConfigToV0205({ dataDir: dir, dryRun: true });
    assert.equal(dry.exec?.changed, true);
    assert.ok((dry.exec?.strippedKeys.length ?? 0) >= APYX_EXEC_V0210_ONLY_KEYS.length);
    assert.ok(dry.exec?.normalizedFields.includes(`meta:${KYBER_FILL_SCAN_CURSOR_KEY}->deleted`));

    // 2) 实际回滚清理
    const applied = rollbackApyxConfigToV0205({ dataDir: dir });
    assert.equal(applied.exec?.changed, true);
    assert.ok((applied.exec?.backupFiles.length ?? 0) >= 1);

    // 核对库内已彻底剥离 v0.210.0 新增字段与扫描游标
    const db = new DatabaseSync(join(dir, APYX_EXEC_DB_FILE));
    try {
      const row = db.prepare('SELECT config_json FROM apyx_exec_config WHERE id = 1').get() as { config_json: string };
      const parsed = JSON.parse(row.config_json) as Record<string, unknown>;
      for (const k of APYX_EXEC_V0210_ONLY_KEYS) {
        assert.equal(Object.prototype.hasOwnProperty.call(parsed, k), false, `should strip ${k}`);
      }
      const meta = db.prepare('SELECT value FROM apyx_exec_meta WHERE key = ?').get(KYBER_FILL_SCAN_CURSOR_KEY);
      assert.equal(meta, undefined);
    } finally {
      db.close();
    }

    // 3) 再次运行严格幂等
    const again = rollbackApyxConfigToV0205({ dataDir: dir });
    assert.equal(again.exec?.changed, false);

    // 4) P1-8：存在未结清实盘 Kyber 挂单或非零碎单缓冲时，拒绝静默降级
    const store2 = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    store2.insertKyberOrder({
      orderHash: '0x' + 'ab'.repeat(32),
      binanceAccountKey: 'acc-1',
      mode: 'live',
      walletMode: 'vault',
      vaultAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      baseAsset: 'apxUSD',
      side: 'buy',
      tierIndex: 0,
      positionId: null,
      owner: VAULT_ADDR,
      makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
      takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
      makingAmountRaw: '500000000',
      takingAmountRaw: '550000000000000000000',
      filledMakingRaw: '0',
      filledTakingRaw: '0',
      accountedTakingRaw: '0',
      feeBps: 10,
      feeConfig: '0',
      salt: '1',
      predicateHex: '0x',
      orderJson: '{}',
      limitPriceUsd: 0.9,
      anchorCrAtCreate: 0.99,
      entryVaultRate: null,
      discountPct: 9,
      expiredAt: 1_900_000_000,
      protocolNonce: '0',
      status: 'open',
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_000,
      cancelRequestedAt: null,
      error: null,
    });
    store2.close();
    assert.throws(
      () => rollbackApyxConfigToV0205({ dataDir: dir }),
      /拒绝回滚.*未结清实盘 KyberSwap 挂单/,
    );
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('R3 回归：碎单深重组精准扣减 apyx_kyber_dust_buffer，守恒失配仅标记 attention+halt 绝不误平空单', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-r3-store-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const orderHash = '0x' + 'cd'.repeat(32);
    store.insertKyberOrder({
      orderHash,
      binanceAccountKey: 'acc-1',
      mode: 'live',
      walletMode: 'vault',
      vaultAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      baseAsset: 'apxUSD',
      side: 'buy',
      tierIndex: 0,
      positionId: null,
      owner: VAULT_ADDR,
      makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
      takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
      makingAmountRaw: '1000000000',
      takingAmountRaw: '1100000000000000000000',
      filledMakingRaw: '0',
      filledTakingRaw: '0',
      accountedTakingRaw: '0',
      feeBps: 10,
      feeConfig: '0',
      salt: '2',
      predicateHex: '0x',
      orderJson: '{}',
      limitPriceUsd: 0.9,
      anchorCrAtCreate: 0.99,
      entryVaultRate: null,
      discountPct: 9,
      expiredAt: 1_900_000_000,
      protocolNonce: '0',
      status: 'open',
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_000,
      cancelRequestedAt: null,
      error: null,
    });

    // 1) 累入一笔碎单（40 USDC）
    const txHash = '0x' + 'ef'.repeat(32);
    const dustRes = store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash,
      txHash,
      logIndex: 3,
      makingAmountRaw: '40000000',
      takingAmountRaw: '44000000000000000000',
      feeAmountRaw: '40000',
      blockNumber: 21_500_010,
      blockHash: '0x' + '11'.repeat(32),
      confirmations: 2,
      updatedAt: 1_800_000_010_000,
    });
    assert.ok(dustRes);
    assert.equal(dustRes.position, null);
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '40000000');

    // 2) 该笔碎单遭深重组否定 -> apyx_kyber_dust_buffer 必须同步归零
    const reverted = store.revertKyberProvisionalReorg({
      txHash,
      logIndex: 3,
      reason: 'dust fill reorged',
      updatedAt: 1_800_000_020_000,
    });
    assert.equal(reverted, true);
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '0');
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedQtyRaw, '0');
    assert.equal(store.getKyberFillEvent(txHash, 3)?.state, 'reorg_reverted');

    // 3) 守恒失配 markKyberConservationMismatch：标记 order/pos attention + halt_reason，不将 fill 标 reorg_reverted
    const txHash2 = '0x' + 'ab'.repeat(32);
    const claimed = store.claimKyberFillAndOpenPosition({
      orderHash,
      txHash: txHash2,
      logIndex: 5,
      makingAmountRaw: '500000000',
      takingAmountRaw: '550000000000000000000',
      feeAmountRaw: '500000',
      blockNumber: 21_500_012,
      blockHash: '0x' + '22'.repeat(32),
      confirmations: 2,
      provisional: true,
      positionId: 'pos-r3-conservation',
      hedgeRatio: 0.75,
      updatedAt: 1_800_000_030_000,
    });
    assert.ok(claimed);
    store.markKyberConservationMismatch({
      orderHash,
      txHash: txHash2,
      logIndex: 5,
      positionId: claimed.position.id,
      reason: 'remainingRaw mismatch',
      updatedAt: 1_800_000_040_000,
    });
    assert.equal(store.getKyberOrder(orderHash)?.status, 'attention');
    assert.equal(store.getPosition(claimed.position.id)?.status, 'attention');
    assert.equal(store.getKyberFillEvent(txHash2, 5)?.state, 'provisional_hedging');
    assert.equal(store.getMeta('halt_reason'), 'remainingRaw mismatch');
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('审计 P2：Kyber 硬撤单预检失败与明确拒收统一回退原状态，unknown 保持 canceling 阻塞新单，孤儿单与碎单自动重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-cancel-rollback-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const fakeBin = makeFakeBinance();
    const fakeKyber = makeFakeKyberClient(0n);
    const nowRef = { ms: 1_800_000_000_000 };
    const hedger = new ApyxStrcHedger({
      store,
      binance: fakeBin.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => nowRef.ms,
      sleep: async () => { /* noop */ },
      log: () => { /* noop */ },
    });

    const vaultState = makeVaultState(3, '0');
    const walletState = makeWalletState();
    const alerts: Array<{ topic: string; text: string }> = [];
    const txActions: VaultOperatorTxAction[] = [];
    let txOutcome: Awaited<ReturnType<KyberEngineHost['executeVaultOperatorTx']>> = {
      tx: null,
      errorCode: 'vault_tx_pending',
      error: '已有在途金库交易',
    };
    const host: KyberEngineHost = {
      store,
      hedger,
      kyber: fakeKyber.client,
      now: () => nowRef.ms,
      provisionalConfirmations: 2,
      log: () => { /* noop */ },
      onAlert: (topic, text) => { alerts.push({ topic, text }); },
      getMode: () => 'live',
      getVaultAddress: () => VAULT_ADDR,
      getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK,
      getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => walletState,
      getOnchainVault: () => vaultState,
      createRpc: () => ({ async request() { throw new Error('unused'); }, async batch() { throw new Error('unused'); } }) as unknown as RpcClient,
      executeVaultOperatorTx: async (action) => {
        txActions.push(action);
        return txOutcome;
      },
      triggerHalt: async () => { /* noop */ },
      getCowActiveBuyUsdc: () => 0,
      isQuoteContextValid: () => true,
    };

    const channel = new ApyxKyberChannel();
    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 50,
      apyUsdEnabled: false,
      maxTotalUsdc: 5000,
      tiers: [{ discountPct: 6, amountUsdc: 2000, enabled: true }],
    };
    const anchor: ConservativeAnchorResult = {
      ok: true,
      anchorCr: 0.99,
      cappedCr: 0.99,
      liveEstimatedCr: 0.99,
      strcAdjusted: false,
      reason: null,
    };
    const ac = new AbortController();

    const syncWith = (useCfg: ApyxExecConfig) => channel.syncBuyLadder(host, {
      anchor,
      snap: makeMockSnap(),
      strcLivePrice: 100,
      cfg: useCfg,
      effectiveHedgeRatio: 0.8,
      strcRules: STRC_RULES,
      signal: ac.signal,
    });

    // 先挂出一笔正常 buy 单
    await syncWith(cfg);
    assert.equal(fakeKyber.posted.length, 1);
    const openOrder = store.listActiveKyberOrders('live')[0]!;
    assert.equal(openOrder.status, 'open');

    // 1) 预检失败（vault_tx_pending）-> 回退 open，不卡 canceling，并发出失败告警
    await channel.cancelOrderBatch(host, [openOrder], '锚价波动测试撤单', ac.signal);
    const afterPendingFail = store.getKyberOrder(openOrder.orderHash)!;
    assert.equal(afterPendingFail.status, 'open', '预检失败不得把挂单永久留在 canceling');
    assert.equal(afterPendingFail.cancelRequestedAt, null);
    assert.ok(alerts.some(a => a.text.includes('【Apyx Kyber 链上硬撤失败】')));

    // 2) 已部分成交单（filledMakingRaw > 0）遇到明确 rejected -> 应回退 partial，且 60s 内告警限频
    store.claimKyberFillAndOpenPosition({
      orderHash: openOrder.orderHash,
      txHash: '0x' + 'cd'.repeat(32),
      logIndex: 1,
      makingAmountRaw: '200000000',
      takingAmountRaw: '215000000000000000000',
      feeAmountRaw: '200000',
      blockNumber: 20_000_105,
      blockHash: blockHashFor(20_000_105),
      confirmations: 2,
      provisional: true,
      positionId: 'pos-kyber-cancel-partial',
      hedgeRatio: 0.8,
      updatedAt: nowRef.ms,
    });
    const alertCountBefore = alerts.length;
    txOutcome = {
      tx: {
        txHash: '0x' + 'fa'.repeat(32),
        vaultAddress: VAULT_ADDR,
        operatorAddress: OP_ADDR,
        kind: 'cancel_kyber_orders',
        orderUids: [openOrder.orderHash],
        nonce: 5,
        gasLimit: '120000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        worstFeeWei: '240000000000000',
        status: 'rejected',
        blockNumber: null,
        blockHash: null,
        createdAt: nowRef.ms,
        updatedAt: nowRef.ms,
        error: 'execution reverted',
      },
      broadcastOutcome: 'rejected',
      errorCode: 'rpc_rejected',
      error: 'execution reverted',
    };
    await channel.cancelOrderBatch(host, [store.getKyberOrder(openOrder.orderHash)!], '明确拒收撤单测试', ac.signal);
    const afterRejected = store.getKyberOrder(openOrder.orderHash)!;
    assert.equal(afterRejected.status, 'partial', '部分成交单明确拒收后应回退 partial');
    assert.equal(alerts.length, alertCountBefore, '60s 内应抑制重复撤单失败告警');

    // 3) 碎单污染的 partial 单（error 含碎单）：即使锚价未跌，下拍 syncBuyLadder 仍自动重试硬撤
    store.updateKyberOrder({
      orderHash: openOrder.orderHash,
      status: 'partial',
      cancelRequestedAt: null,
      error: 'Kyber 碎单累计待撤',
      updatedAt: nowRef.ms,
    });
    const txCountBeforeDust = txActions.length;
    await syncWith(cfg);
    assert.equal(txActions.length, txCountBeforeDust + 1, '碎单污染的 partial 单须在下一拍自动重试链上硬撤');
    assert.equal(store.getKyberOrder(openOrder.orderHash)?.status, 'partial');

    // 4) 孤儿未送达 canceling 单（cancelRequestedAt=null 且无在途 Vault 撤单交易）：syncBuyLadder 自动捡起重试
    store.updateKyberOrder({
      orderHash: openOrder.orderHash,
      status: 'canceling',
      cancelRequestedAt: null,
      error: '进程崩前遗留未送达撤单',
      updatedAt: nowRef.ms,
    });
    const txCountBeforeOrphan = txActions.length;
    await syncWith(cfg);
    assert.equal(txActions.length, txCountBeforeOrphan + 1, '孤儿 canceling 单须被巡检自动重试');
    assert.equal(store.getKyberOrder(openOrder.orderHash)?.status, 'partial', '重试仍明确失败时自动回退 partial');

    // 5) broadcastOutcome === 'unknown' -> 保持 canceling，发出未知告警，且阻塞新挂单
    nowRef.ms += 65_000;
    txOutcome = { tx: null, broadcastOutcome: 'unknown', error: 'rpc timeout' };
    await channel.cancelOrderBatch(host, [store.getKyberOrder(openOrder.orderHash)!], '广播超时测试', ac.signal);
    const afterUnknown = store.getKyberOrder(openOrder.orderHash)!;
    assert.equal(afterUnknown.status, 'canceling', 'unknown 广播结果绝不可回滚 canceling');
    assert.ok(alerts.some(a => a.text.includes('【Apyx Kyber 链上撤单广播结果未知】')));

    // 把原单设为 cancelRequestedAt 非空模拟已发在途撤单，再加第二个启用的 tier，确认 canceling 期间不挂新单
    store.updateKyberOrder({
      orderHash: openOrder.orderHash,
      status: 'canceling',
      cancelRequestedAt: nowRef.ms,
      error: 'waiting receipt',
      updatedAt: nowRef.ms,
    });
    const cfgTwoTiers: ApyxExecConfig = {
      ...cfg,
      tiers: [
        { discountPct: 6, amountUsdc: 2000, enabled: true },
        { discountPct: 9, amountUsdc: 2000, enabled: true },
      ],
    };
    const postedBeforeBlock = fakeKyber.posted.length;
    await syncWith(cfgTwoTiers);
    assert.equal(fakeKyber.posted.length, postedBeforeBlock, '存在在途 canceling 单时不得挂新 Kyber 买单');

    // 6) 撤单回滚恢复撤前状态后，下一拍新档位正常补挂。
    const rolledBack = store.rollbackKyberCancelingOrder({
      orderHash: openOrder.orderHash,
      updatedAt: nowRef.ms,
      error: null,
    });
    assert.equal(rolledBack, true);
    await syncWith(cfgTwoTiers);
    assert.equal(fakeKyber.posted.length, postedBeforeBlock + 1, '撤单失败回退后频道应恢复正常补挂新档位');

    // 6b) R3 回归 [A-P2-2 后半段]：advanceNonce 广播结果为 unknown 时，同金库兄弟活跃买单须一并标为 canceling
    const twoActive = store.listActiveKyberOrders('live');
    assert.ok(twoActive.length >= 2, '需要至少 2 笔同金库活跃买单验证 advanceNonce unknown 连带标记');
    const [targetAdvOrder, siblingAdvOrder] = twoActive;
    nowRef.ms += 65_000;
    txOutcome = { tx: null, broadcastOutcome: 'unknown', error: 'advanceProtocolNonce rpc timeout' };
    await channel.cancelOrderBatch(host, [targetAdvOrder!], 'advanceNonce 广播未知测试', ac.signal, { forceAdvanceNonce: true });
    assert.equal(store.getKyberOrder(targetAdvOrder!.orderHash)?.status, 'canceling');
    assert.equal(
      store.getKyberOrder(siblingAdvOrder!.orderHash)?.status,
      'canceling',
      '[A-P2-2] advanceProtocolNonce 广播 unknown 时须连带标记同金库兄弟买单为 canceling',
    );
    assert.match(store.getKyberOrder(siblingAdvOrder!.orderHash)?.error ?? '', /advanceProtocolNonce/);

    // 7) R3 回归 [A-P2-2]：存在在途 advance_kyber_nonce 交易（如 unknown 广播）时，即便原 canceling 目标单随后成交结清，syncBuyLadder 仍须阻塞新买单
    store.insertVaultTx({
      txHash: '0x' + 'ab'.repeat(32),
      vaultAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      kind: 'advance_kyber_nonce',
      orderUids: [],
      nonce: 6,
      gasLimit: '90000',
      maxFeePerGas: '2000000000',
      maxPriorityFeePerGas: '1000000000',
      worstFeeWei: '180000000000000',
      status: 'sent',
      blockNumber: null,
      blockHash: null,
      createdAt: nowRef.ms,
      updatedAt: nowRef.ms,
      error: '广播结果待核对：rpc timeout',
    });
    for (const active of store.listActiveKyberOrders('live')) {
      store.updateKyberOrder({
        orderHash: active.orderHash,
        status: 'filled',
        cancelRequestedAt: active.cancelRequestedAt,
        updatedAt: nowRef.ms,
        error: null,
      });
    }
    const postedBeforeAdvBlock = fakeKyber.posted.length;
    await syncWith(cfgTwoTiers);
    assert.equal(fakeKyber.posted.length, postedBeforeAdvBlock, '存在在途 advance_kyber_nonce 时即便无 active canceling 单也绝不可用旧 protocolNonce 挂新买单');

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('P1 回归：2 确认入桶的碎单晋升终局后整桶合仓并对冲，未全部终局时不合仓', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-dust-merge-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const baseOrder = (orderHash: string, salt: string): ApyxKyberOrderRecord => ({
      orderHash,
      binanceAccountKey: 'acc-1',
      mode: 'live',
      walletMode: 'vault',
      vaultAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      baseAsset: 'apxUSD',
      side: 'buy',
      tierIndex: 0,
      positionId: null,
      owner: VAULT_ADDR,
      makerAsset: APYX_CONTRACTS.usdc.toLowerCase(),
      takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
      makingAmountRaw: '1000000000',
      takingAmountRaw: '1100000000000000000000',
      filledMakingRaw: '0',
      filledTakingRaw: '0',
      accountedTakingRaw: '0',
      feeBps: 10,
      feeConfig: '0',
      salt,
      predicateHex: '0x',
      orderJson: '{}',
      limitPriceUsd: 0.9,
      anchorCrAtCreate: 0.99,
      entryVaultRate: null,
      discountPct: 9,
      expiredAt: 1_900_000_000,
      protocolNonce: '0',
      status: 'open',
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_000,
      cancelRequestedAt: null,
      error: null,
    });
    const orderA = '0x' + 'a1'.repeat(32);
    const orderB = '0x' + 'b2'.repeat(32);
    store.insertKyberOrder(baseOrder(orderA, '11'));
    store.insertKyberOrder(baseOrder(orderB, '12'));
    const txA = '0x' + 'a3'.repeat(32);
    const txB = '0x' + 'b4'.repeat(32);
    // 两笔碎单都在 2 确认时入桶（预对冲开启时的常态），单笔都低于对冲门槛
    for (const [orderHash, txHash, block] of [[orderA, txA, 21_600_010], [orderB, txB, 21_600_012]] as const) {
      const res = store.accumulateKyberDustAndMaybeOpenPosition({
        orderHash,
        txHash,
        logIndex: 1,
        makingAmountRaw: '4000000',
        takingAmountRaw: '4400000000000000000',
        feeAmountRaw: '4000',
        blockNumber: block,
        blockHash: '0x' + block.toString(16).padStart(64, '0'),
        confirmations: 2,
        updatedAt: 1_800_000_010_000,
      });
      assert.equal(res?.position, null);
    }
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '8000000');

    const hedged: string[] = [];
    const host = {
      store,
      hedger: {
        checkTierHedgeable: (p: { amountUsdc: number }) => ({ ok: p.amountUsdc >= 5 }),
        hedgePosition: async (positionId: string) => { hedged.push(positionId); return { ok: true }; },
      },
      now: () => 1_800_000_020_000,
      log: () => undefined,
      getVaultAddress: () => VAULT_ADDR,
      getBinanceAccountKey: () => 'acc-1',
      createRpc: () => null,
    } as unknown as KyberEngineHost;
    // 经真实调用位置 pollOrdersAndFills 触发合仓（无可用 RPC 时本拍在合仓之后返回）
    const channel = new ApyxKyberChannel();
    const countHedgedDust = () => store.listKyberFillEventsByOrder(orderA).concat(store.listKyberFillEventsByOrder(orderB))
      .filter(f => f.positionId !== null).length;
    const merge = {
      async mergeFinalizedDustBuckets(h: KyberEngineHost, p: Parameters<ApyxKyberChannel['pollOrdersAndFills']>[1]): Promise<number> {
        const before = hedged.length;
        await channel.pollOrdersAndFills(h, p);
        return hedged.length - before;
      },
    };
    const params = {
      cfg: DEFAULT_APYX_EXEC_CONFIG,
      effectiveHedgeRatio: 0.75,
      strcLivePrice: 100,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    };

    // 1) 只有一笔终局时不合仓
    assert.equal(store.promoteKyberProvisionalFill(txA, 1, 1_800_000_015_000), true);
    assert.equal(await merge.mergeFinalizedDustBuckets(host, params), 0);
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '8000000');
    assert.equal(hedged.length, 0);

    // 2) 缺少 STRC 现价时跳过，桶保持原状
    assert.equal(store.promoteKyberProvisionalFill(txB, 1, 1_800_000_016_000), true);
    assert.equal(await merge.mergeFinalizedDustBuckets(host, { ...params, strcLivePrice: null }), 0);
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '8000000');

    // 3) 全部终局后整桶合仓、清桶、按终局对冲
    assert.equal(await merge.mergeFinalizedDustBuckets(host, params), 1);
    assert.equal(hedged.length, 1);
    const pos = store.getPosition(hedged[0]!)!;
    assert.equal(pos.apxQtyRaw, '8800000000000000000');
    assert.equal(pos.entryUsdcRaw, '8000000');
    assert.equal(pos.status, 'hedged');
    assert.equal(store.positionFillState(pos), 'verified', '整仓两种资产须与关联成交一致');
    assert.equal(store.getKyberFillEvent(txA, 1)?.positionId, pos.id);
    assert.equal(store.getKyberFillEvent(txB, 1)?.positionId, pos.id);
    const dust = store.getKyberDust('apxUSD', VAULT_ADDR)!;
    assert.equal(dust.accumulatedUsdcRaw, '0');
    assert.equal(dust.accumulatedQtyRaw, '0');
    assert.equal(dust.accumulatedFeeRaw, '0');

    // 4) 已清桶后重复调用不再开仓
    assert.equal(await merge.mergeFinalizedDustBuckets(host, params), 0);
    assert.equal(countHedgedDust(), 2);

    // 5) 桶内成员来源不一致（不同 Binance 账户）时不合仓，桶保持原状
    const orderC = '0x' + 'c5'.repeat(32);
    store.insertKyberOrder({ ...baseOrder(orderC, '13'), binanceAccountKey: 'acc-2' });
    const txA2 = '0x' + 'a6'.repeat(32);
    const txC = '0x' + 'c7'.repeat(32);
    for (const [orderHash, txHash, block] of [[orderA, txA2, 21_600_020], [orderC, txC, 21_600_022]] as const) {
      store.accumulateKyberDustAndMaybeOpenPosition({
        orderHash, txHash, logIndex: 1, makingAmountRaw: '4000000', takingAmountRaw: '4400000000000000000', feeAmountRaw: '4000',
        blockNumber: block, blockHash: '0x' + block.toString(16).padStart(64, '0'), confirmations: 2, updatedAt: 1_800_000_030_000,
      });
      assert.equal(store.promoteKyberProvisionalFill(txHash, 1, 1_800_000_031_000), true);
    }
    assert.equal(await merge.mergeFinalizedDustBuckets(host, params), 0);
    assert.equal(store.getKyberDust('apxUSD', VAULT_ADDR)?.accumulatedUsdcRaw, '8000000');
    assert.equal(store.getKyberFillEvent(txC, 1)?.positionId, null);

    // 6) R3 审查回归 [A-P2-2]：其他钱包/金库的已终局达标碎单桶绝不得在当前金库运行期被跨钱包合仓为无法对冲的 hedging 持仓
    const foreignVault = '0x9999999999999999999999999999999999999999';
    const foreignOrder = '0x' + 'f8'.repeat(32);
    store.insertKyberOrder({
      ...baseOrder(foreignOrder, '21'),
      vaultAddress: foreignVault,
      owner: foreignVault,
    });
    const txForeign = '0x' + 'f9'.repeat(32);
    store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: foreignOrder,
      txHash: txForeign,
      logIndex: 1,
      makingAmountRaw: '12000000',
      takingAmountRaw: '13200000000000000000',
      feeAmountRaw: '12000',
      blockNumber: 21_600_030,
      blockHash: '0x' + (21_600_030).toString(16).padStart(64, '0'),
      confirmations: 2,
      updatedAt: 1_800_000_040_000,
    });
    assert.equal(store.promoteKyberProvisionalFill(txForeign, 1, 1_800_000_041_000), true);
    assert.equal(await merge.mergeFinalizedDustBuckets(host, params), 0, '非当前活跃金库的碎单桶必须隔离跳过');
    assert.equal(store.getKyberDust('apxUSD', foreignVault)?.accumulatedUsdcRaw, '12000000');
    assert.equal(store.listActivePositions('live').some(p => p.vaultAddress === foreignVault), false);
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('F05 + F14 回归：临期接力与到期尾巴同槽位不虚扣 1.0x maxTotalUsdc，且挂单途中 Operator 私钥变 null 立即中止签名/发单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-f05-f14-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const nowRef = { ms: 1_800_000_000_000 };
    const nowSec = Math.floor(nowRef.ms / 1000);
    const fakeBin = makeFakeBinance(() => nowRef.ms);
    const hedger = new ApyxStrcHedger({
      store,
      binance: fakeBin.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => nowRef.ms,
      sleep: async () => {},
      log: () => {},
    });
    const FOREIGN_VAULT = '0x7777777777777777777777777777777777777777';

    const mkOrder = (orderHash: string, expiredAt: number, overrides: Partial<ApyxKyberOrderRecord> = {}): ApyxKyberOrderRecord => ({
      orderHash,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING),
      mode: 'live',
      walletMode: 'vault',
      vaultAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      baseAsset: 'apxUSD',
      side: 'buy',
      tierIndex: 0,
      positionId: null,
      owner: VAULT_ADDR,
      makerAsset: APYX_CONTRACTS.usdc,
      takerAsset: APYX_CONTRACTS.apxUsd,
      makingAmountRaw: '1000000000',
      takingAmountRaw: '1100000000000000000000',
      filledMakingRaw: '0',
      filledTakingRaw: '0',
      accountedTakingRaw: '0',
      feeBps: 10,
      feeConfig: '0',
      salt: orderHash.slice(2, 10),
      predicateHex: '0x',
      orderJson: '{}',
      limitPriceUsd: 0.91,
      anchorCrAtCreate: 0.99,
      entryVaultRate: null,
      discountPct: 8,
      expiredAt,
      protocolNonce: '0',
      status: 'open',
      createdAt: nowRef.ms - 60_000,
      updatedAt: nowRef.ms - 60_000,
      cancelRequestedAt: null,
      error: null,
      ...overrides,
    });

    // 1) computeKyberCommittedUsdc：同槽位 (apxUSD, 0) 内「自然到期尾巴 + 临期旧单 + 新接力单」共享 1.0x 档位预算，并过滤异钱包碎单与挂单
    const tailOrd = mkOrder('0x' + 'a1'.repeat(32), nowSec - 25);
    const nearExpOrd = mkOrder('0x' + 'a2'.repeat(32), nowSec + 45);
    const relayOrd = mkOrder('0x' + 'a3'.repeat(32), nowSec + 280);
    const foreignOrd = mkOrder('0x' + 'f1'.repeat(32), nowSec + 280, { vaultAddress: FOREIGN_VAULT, owner: FOREIGN_VAULT });
    const committedNormal = computeKyberCommittedUsdc(
      [tailOrd, nearExpOrd, relayOrd, foreignOrd],
      [
        { baseAsset: 'apxUSD', walletAddress: FOREIGN_VAULT, accumulatedQtyRaw: '0', accumulatedUsdcRaw: '500000000', accumulatedFeeRaw: '0', updatedAt: nowRef.ms },
        { baseAsset: 'apxUSD', walletAddress: VAULT_ADDR, accumulatedQtyRaw: '0', accumulatedUsdcRaw: '0', accumulatedFeeRaw: '0', updatedAt: nowRef.ms },
      ],
      nowSec,
      { scope: { mode: 'live', walletMode: 'vault', tradingAddress: VAULT_ADDR }, refreshLeadSec: 90 },
    );
    assert.equal(committedNormal.effectiveUsdc, 1000, '同槽位自然到期尾巴+临期旧单+新接力单须共享 1000 USDC 有效预算，且过滤异钱包订单与碎单');
    assert.equal(committedNormal.liveGrossUsdc, 2000, '毛敞口须汇总当前钱包未到期的临期单与新接力单');
    assert.equal(committedNormal.slotEffectiveUsdc.get('apxUSD:0'), 1000);

    // 若同槽位异常出现 >1 笔均未进入 refreshLeadSec 且非 canceling 的存活单，保守累加不掩盖重单
    const dupFreshOrd = mkOrder('0x' + 'a4'.repeat(32), nowSec + 260);
    const committedDup = computeKyberCommittedUsdc(
      [tailOrd, nearExpOrd, relayOrd, dupFreshOrd],
      [],
      nowSec,
      { scope: { mode: 'live', walletMode: 'vault', tradingAddress: VAULT_ADDR }, refreshLeadSec: 90 },
    );
    assert.equal(committedDup.effectiveUsdc, 2000, '同槽位出现异常双非临期活单时须保守累加');

    // 2) syncBuyLadder：maxTotalUsdc 恰好等于单档 1000 USDC 时，存在同槽位自然到期尾巴 + 临期 open 单仍可正常挂出接力单
    store.insertKyberOrder(tailOrd);
    store.insertKyberOrder(nearExpOrd);
    store.insertKyberOrder(foreignOrd);
    // 写入异钱包大额碎单桶（600 USDC > maxUnhedgedDustUsd=150），验证当前金库挂单不受异钱包碎单桶误伤
    store.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: foreignOrd.orderHash,
      txHash: '0x' + 'f2'.repeat(32),
      logIndex: 0,
      makingAmountRaw: '600000000',
      takingAmountRaw: '660000000000000000000',
      feeAmountRaw: '600000',
      blockNumber: 20_000_050,
      blockHash: blockHashFor(20_000_050),
      confirmations: 2,
      updatedAt: nowRef.ms,
    });

    const fakeKyber = makeFakeKyberClient(0n);
    const vaultState = makeVaultState(3, '0');
    const walletState = makeWalletState();
    let keyGetterHook: (() => string | null) = () => OP_PK;

    const host: KyberEngineHost = {
      store,
      hedger,
      kyber: fakeKyber.client,
      now: () => nowRef.ms,
      provisionalConfirmations: 2,
      log: () => {},
      getMode: () => 'live',
      getVaultAddress: () => VAULT_ADDR,
      getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => keyGetterHook(),
      getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => walletState,
      getOnchainVault: () => vaultState,
      createRpc: () => null,
      executeVaultOperatorTx: async () => ({ tx: null, broadcastOutcome: 'sent' }),
      triggerHalt: async () => {},
      getCowActiveBuyUsdc: () => 0,
      isQuoteContextValid: () => true,
    };

    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 100,
      maxTotalUsdc: 1000,
      refreshLeadSec: 90,
      orderTtlSec: 300,
      tiers: [{ discountPct: 8, amountUsdc: 1000, enabled: true }],
    };
    const anchor: ConservativeAnchorResult = {
      ok: true,
      anchorCr: 0.99,
      cappedCr: 0.99,
      liveEstimatedCr: 0.99,
      strcAdjusted: false,
      reason: null,
    };
    const channel = new ApyxKyberChannel();
    await channel.syncBuyLadder(host, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(fakeKyber.posted.length, 1, '同槽位临期单+自然到期尾巴不得虚扣 1.0x maxTotalUsdc 阻断接力新单');

    // 3) F14：挂单 await 途中 Operator 私钥变 null 时立即中止签名或广播，不留幽灵 prepared 单、不调 postOrder
    const storeF14 = new ApyxExecStore(join(dir, 'f14-sub.sqlite'));
    let dropPhase: 'during_sign_req' | 'after_sign_before_post' = 'during_sign_req';
    let keyReadsInSlot = 0;
    const baseFakeKyber = makeFakeKyberClient(0n);
    const interceptKyber: KyberClient = {
      async requestSignMessage(req, sig) {
        const resp = await baseFakeKyber.client.requestSignMessage(req, sig);
        if (dropPhase === 'during_sign_req') {
          keyGetterHook = () => null;
        } else {
          keyReadsInSlot = 0;
          keyGetterHook = () => {
            keyReadsInSlot++;
            // 第 1 次为 signVaultKyberOrder 前读取（返回私钥完成本地签名），第 2 次为 postOrder 前二次复核（返回 null）
            return keyReadsInSlot === 1 ? OP_PK : null;
          };
        }
        return resp;
      },
      postOrder: baseFakeKyber.client.postOrder,
      listAccountOrders: baseFakeKyber.client.listAccountOrders,
    };
    const hostF14: KyberEngineHost = {
      ...host,
      store: storeF14,
      kyber: interceptKyber,
    };

    keyGetterHook = () => OP_PK;
    await channel.syncBuyLadder(hostF14, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(baseFakeKyber.posted.length, 0, 'requestSignMessage await 后私钥置空须中止签名');
    assert.equal(storeF14.listActiveKyberOrders('live').length, 0);

    dropPhase = 'after_sign_before_post';
    keyGetterHook = () => OP_PK;
    await channel.syncBuyLadder(hostF14, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(baseFakeKyber.posted.length, 0, 'signVaultKyberOrder 后 postOrder 前私钥置空须立即中止落盘与发单');
    assert.equal(storeF14.listActiveKyberOrders('live').length, 0);

    storeF14.close();
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('全工作台审计回归（Apyx P1-3）：KyberSwap DSLO 实盘买单发单前预留 L205 配额，超额跳过不冻结 API，成功与异常均在 finally 释放', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-kyber-p13-l205-'));
  try {
    const store = new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
    const nowRef = { ms: 1_800_000_000_000 };
    const fakeBin = makeFakeBinance(() => nowRef.ms);
    const hedger = new ApyxStrcHedger({
      store,
      binance: fakeBin.connector,
      binanceBinding: BINANCE_BINDING,
      now: () => nowRef.ms,
      sleep: async () => {},
      log: () => {},
    });
    const vaultState = makeVaultState(3, '0');
    const walletState = makeWalletState();
    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 100,
      maxTotalUsdc: 2000,
      refreshLeadSec: 90,
      orderTtlSec: 300,
      tiers: [{ discountPct: 8, amountUsdc: 500, enabled: true }],
    };
    const anchor: ConservativeAnchorResult = {
      ok: true,
      anchorCr: 0.99,
      cappedCr: 0.99,
      liveEstimatedCr: 0.99,
      strcAdjusted: false,
      reason: null,
    };

    // 1) L205 配额拒绝：跳过挂单、不调 postOrder、不入库且不计 API 失败
    const fakeDenied = makeFakeKyberClient(0n);
    const reserveCalls: Array<{ notionalUsd: number; reason: string }> = [];
    const hostDenied: KyberEngineHost = {
      store,
      hedger,
      kyber: fakeDenied.client,
      now: () => nowRef.ms,
      provisionalConfirmations: 2,
      log: () => {},
      getMode: () => 'live',
      getVaultAddress: () => VAULT_ADDR,
      getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK,
      getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => walletState,
      getOnchainVault: () => vaultState,
      createRpc: () => null,
      executeVaultOperatorTx: async () => ({ tx: null, broadcastOutcome: 'sent' }),
      triggerHalt: async () => {},
      getCowActiveBuyUsdc: () => 0,
      isQuoteContextValid: () => true,
      reserveOpenQuota: input => {
        reserveCalls.push(input);
        return { ok: false, reason: 'L205 跨策略单日开仓配额已达上限' };
      },
    };
    const channel = new ApyxKyberChannel();
    await channel.syncBuyLadder(hostDenied, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(reserveCalls.length, 1);
    assert.equal(reserveCalls[0]!.notionalUsd, 500);
    assert.equal(fakeDenied.posted.length, 0, '配额不足时不得调用 postOrder');
    assert.equal(store.listActiveKyberOrders('live').length, 0);
    assert.equal(channel.apiFreezeInfo(nowRef.ms).consecutiveErrors, 0, '配额拒单不得计入 Kyber API 失败');

    // 2) 配额允许且 postOrder 成功：finally 必定释放预留
    const fakeOk = makeFakeKyberClient(0n);
    let releasedOk = 0;
    const hostOk: KyberEngineHost = {
      ...hostDenied,
      kyber: fakeOk.client,
      reserveOpenQuota: () => ({ ok: true, release: () => { releasedOk++; } }),
    };
    await channel.syncBuyLadder(hostOk, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(fakeOk.posted.length, 1);
    assert.equal(releasedOk, 1, 'postOrder 成功后必须在 finally 释放 L205 预留');

    // 3) 配额允许但 postOrder 抛异常：finally 仍必定释放预留，绝不泄漏配额
    const storeErr = new ApyxExecStore(join(dir, 'err-sub.sqlite'));
    const baseErr = makeFakeKyberClient(0n);
    let releasedErr = 0;
    const hostErr: KyberEngineHost = {
      ...hostDenied,
      store: storeErr,
      kyber: {
        ...baseErr.client,
        async postOrder() {
          throw new KyberApiError('uncertain', 'bad gateway', { httpStatus: 502 });
        },
      },
      reserveOpenQuota: () => ({ ok: true, release: () => { releasedErr++; } }),
    };
    await channel.syncBuyLadder(hostErr, {
      anchor,
      snap: makeMockSnap(1.08),
      strcLivePrice: 100,
      cfg,
      effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(releasedErr, 1, 'postOrder 失败抛错时仍必须在 finally 释放 L205 预留');

    storeErr.close();
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* Windows SQLite lock release */ }
  }
});

test('全链路审计回归（P0-3 / P0-4 / P0-5 / P1-D17~D21 / P2-43~45）：Kyber 门禁、并集 RBF、rem=1n 闭环、重复哈希/碎单终局/缩水拒签与二分拆片', async t => {
  const anchor: ConservativeAnchorResult = {
    ok: true,
    anchorCr: 0.99,
    cappedCr: 0.99,
    liveEstimatedCr: 0.99,
    strcAdjusted: false,
    reason: null,
  };
  const baseCfg: ApyxExecConfig = {
    ...DEFAULT_APYX_EXEC_CONFIG,
    kyberEnabled: true,
    kyberSharePct: 100,
    maxTotalUsdc: 2000,
    tiers: [{ discountPct: 6, amountUsdc: 500, enabled: true }],
    apyUsdEnabled: false,
    apyUsdTiers: [],
  };

  // 1) P0-3：纯 Kyber 签前强制 refreshWalletOnchainState 与完整实盘门禁（vaultSigningError/gas/blockReason/unverifiedFill/gate/marginPreflight）
  {
    const store = new ApyxExecStore(':memory:');
    t.after(() => store.close());
    const binance = makeFakeBinance();
    const nowRef = { ms: 1_800_000_000_000 };
    const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now: () => nowRef.ms, sleep: async () => {}, log: () => {} });
    const fakeKyber = makeFakeKyberClient(0n);
    let signReqCount = 0;
    const origSign = fakeKyber.client.requestSignMessage.bind(fakeKyber.client);
    fakeKyber.client.requestSignMessage = async (req, sig) => { signReqCount++; return origSign(req, sig); };
    let refreshCalls = 0;
    let vaultErr: string | null = null;
    let gasErr: string | null = null;
    let blockReason: string | null = null;
    let hasUnverified = false;
    let gateOk = true;
    let marginOk = true;

    let currentWallet = makeWalletState();
    let currentVault = makeVaultState(3, '0');
    const host: KyberEngineHost = {
      store, hedger, kyber: fakeKyber.client, now: () => nowRef.ms, provisionalConfirmations: 2, log: () => {},
      getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK, getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => currentWallet, getOnchainVault: () => currentVault,
      createRpc: () => null, executeVaultOperatorTx: async () => ({ tx: null, broadcastOutcome: 'sent' }),
      triggerHalt: async () => {}, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => true,
      refreshWalletOnchainState: async () => {
        refreshCalls++;
        currentWallet = makeWalletState();
        currentVault = makeVaultState(3, '0');
        return { onchain: currentWallet, vault: currentVault };
      },
      getVaultSigningError: () => vaultErr,
      getBuyGasBlocker: () => gasErr,
      getBlockReason: () => blockReason,
      setBlockReason: r => { blockReason = r; },
      hasUnverifiedLiveBuyFills: () => hasUnverified,
      getLivePlacementGate: () => gateOk ? { ok: true, strcLivePrice: 100, snap: makeMockSnap(1.08) } : { ok: false },
      checkMarginPreflight: async () => marginOk ? { ok: true, reason: null } : { ok: false, reason: '保证金不足' },
    };
    const channel = new ApyxKyberChannel();
    const runSync = () => channel.syncBuyLadder(host, {
      anchor, snap: makeMockSnap(1.08), strcLivePrice: 100, cfg: baseCfg, effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES, signal: new AbortController().signal,
    });

    vaultErr = 'pendingOwner 非零'; await runSync(); assert.equal(signReqCount, 0); vaultErr = null;
    gasErr = 'Operator ETH 不足'; await runSync(); assert.equal(signReqCount, 0); gasErr = null; blockReason = null;
    blockReason = '日亏上限已触达'; await runSync(); assert.equal(signReqCount, 0); blockReason = null;
    hasUnverified = true; await runSync(); assert.equal(signReqCount, 0); hasUnverified = false;
    gateOk = false; await runSync(); assert.equal(signReqCount, 0); gateOk = true;
    marginOk = false; await runSync(); assert.equal(signReqCount, 0); marginOk = true; blockReason = null;
    assert.ok(refreshCalls >= 2, '实盘签前必须执行 refreshWalletOnchainState');

    // P1-D20：/sign-message 返回缩水 makingAmount 须拒签
    const origSignMsg = fakeKyber.client.requestSignMessage;
    fakeKyber.client.requestSignMessage = async (req, sig) => {
      const resp = await origSignMsg(req, sig);
      return { ...resp, order: { ...resp.order, makingAmount: resp.order.makingAmount - 1n } };
    };
    await runSync();
    assert.equal(fakeKyber.posted.length, 0, 'P1-D20：makingAmount 缩水须在签名前拒签');
    fakeKyber.client.requestSignMessage = origSignMsg;

    // P2-45：CoW 毛敞口超 2x 上限时阻塞 Kyber 新单
    host.getCowActiveBuyGrossUsdc = () => 3_800; // + 500 = 4300 > 2 * 2000
    await runSync();
    assert.equal(fakeKyber.posted.length, 0, 'P2-45：CoW 毛敞口计入 2x 限额');
    host.getCowActiveBuyGrossUsdc = () => 0;

    // 全部门禁通过 -> 成功下单并落盘 kyber_channel_used
    await runSync();
    assert.equal(fakeKyber.posted.length, 1);
    assert.equal(store.getMeta('kyber_channel_used'), '1');
  }

  // 2) P0-4：Kyber cancelOrderBatch 遇同 nonce 在途 cancel_kyber_orders 报 vault_tx_pending 时按并集覆盖
  {
    const store = new ApyxExecStore(':memory:');
    t.after(() => store.close());
    const nowRef = { ms: 1_800_000_000_000 };
    const mkOrd = (salt: bigint): KyberDsloOrder => {
      const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
      return {
        salt, makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
        maker: VAULT_ADDR, receiver: VAULT_ADDR, allowedSender: ZERO_ADDRESS,
        makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
        makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
        predicate: encodeKyberStandardPredicate(VAULT_ADDR, 0n, Math.floor(nowRef.ms / 1000) + 300), interaction: '0x',
      };
    };
    const ordA = mkOrd(701n), ordB = mkOrd(702n);
    const hashA = computeKyberOrderDigest(ordA), hashB = computeKyberOrderDigest(ordB);
    for (const [h, o, st] of [[hashA, ordA, 'canceling'], [hashB, ordB, 'open']] as const) {
      store.insertKyberOrder({
        orderHash: h, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
        owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
        makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
        filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: o.feeConfig.toString(),
        salt: o.salt.toString(), predicateHex: o.predicate, orderJson: serializeKyberOrder(o),
        limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
        expiredAt: Math.floor(nowRef.ms / 1000) + 300, protocolNonce: '0', status: st,
        createdAt: nowRef.ms, updatedAt: nowRef.ms, cancelRequestedAt: st === 'canceling' ? nowRef.ms : null, error: null,
      });
    }
    store.insertVaultTx({
      txHash: '0x' + 'aa'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      kind: 'cancel_kyber_orders', orderUids: [hashA], nonce: 0, gasLimit: '100000',
      maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
      status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
    });
    const dispatchedHashes: string[][] = [];
    const binance = makeFakeBinance();
    const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now: () => nowRef.ms, sleep: async () => {}, log: () => {} });
    const host: KyberEngineHost = {
      store, hedger, kyber: makeFakeKyberClient(0n).client, now: () => nowRef.ms, provisionalConfirmations: 2, log: () => {},
      getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK, getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => makeWalletState(), getOnchainVault: () => makeVaultState(3, '0'),
      createRpc: () => null, triggerHalt: async () => {}, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => true,
      executeVaultOperatorTx: async action => {
        if (action.kind === 'cancel_kyber_orders') {
          const hs = action.orders.map(o => computeKyberOrderDigest(o)).sort();
          dispatchedHashes.push(hs);
          if (!hs.includes(hashA)) return { tx: null, errorCode: 'vault_tx_pending', error: '同 nonce 逐单撤单未覆盖原批' };
          return {
            tx: {
              txHash: '0x' + 'bb'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
              kind: 'cancel_kyber_orders', orderUids: hs, nonce: 0, gasLimit: '120000',
              maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000', worstFeeWei: '360000000000000',
              status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
            },
            broadcastOutcome: 'sent',
          };
        }
        throw new Error(`unexpected ${action.kind}`);
      },
    };
    const channel = new ApyxKyberChannel();
    await channel.cancelOrderBatch(host, [store.getKyberOrder(hashB)!], '紧急撤单', new AbortController().signal, { urgentGas: true });
    assert.equal(dispatchedHashes.length, 2);
    assert.deepEqual(dispatchedHashes[1], [hashA, hashB].sort(), 'P0-4：第 2 次必须携带并集 [hashA, hashB] 覆盖原批');
    assert.equal(store.getKyberOrder(hashB)?.status, 'canceling');
    assert.notEqual(store.getKyberOrder(hashB)?.cancelRequestedAt, null);
  }

  // 3) P1-D17：重复 orderHash 拒插且 recordKyberSubmissionResult 严禁从 unknown 降级为 rejected
  {
    const store = new ApyxExecStore(':memory:');
    t.after(() => store.close());
    const h = blockHashFor(77_701);
    const rec: ApyxKyberOrderRecord = {
      orderHash: h, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
      owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
      makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
      filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: '0',
      salt: '1', predicateHex: '0x', orderJson: '{}', limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
      expiredAt: 1_800_000_300, protocolNonce: '0', status: 'unknown', createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
      cancelRequestedAt: null, error: 'post uncertain',
    };
    assert.equal(store.insertKyberOrder(rec), true);
    assert.equal(store.insertKyberOrder({ ...rec, status: 'prepared' }), false, '重复 orderHash 必须返回 false');
    store.recordKyberSubmissionResult({ orderHash: h, status: 'rejected', updatedAt: 1_800_000_001_000, error: 'dup' });
    assert.equal(store.getKyberOrder(h)?.status, 'unknown', '严禁将已落盘 unknown 覆写为 rejected');
  }

  // 4) P1-D19：关通道与锚价急跌纳入 unknown 与非本拍 prepared
  {
    const store = new ApyxExecStore(':memory:');
    t.after(() => store.close());
    const nowRef = { ms: 1_800_000_000_000 };
    const mkRow = (id: number, status: 'unknown' | 'prepared') => {
      const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
      const ord: KyberDsloOrder = {
        salt: BigInt(id), makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
        maker: VAULT_ADDR, receiver: VAULT_ADDR, allowedSender: ZERO_ADDRESS,
        makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
        makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
        predicate: encodeKyberStandardPredicate(VAULT_ADDR, 0n, Math.floor(nowRef.ms / 1000) + 300), interaction: '0x',
      };
      const hash = computeKyberOrderDigest(ord);
      store.insertKyberOrder({
        orderHash: hash, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
        owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
        makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
        filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: ord.feeConfig.toString(),
        salt: String(id), predicateHex: ord.predicate, orderJson: serializeKyberOrder(ord),
        limitPriceUsd: 0.9, anchorCrAtCreate: 1.0, entryVaultRate: null, discountPct: 6,
        expiredAt: Math.floor(nowRef.ms / 1000) + 300, protocolNonce: '0', status,
        createdAt: nowRef.ms - 5_000, updatedAt: nowRef.ms - 5_000, cancelRequestedAt: null, error: null,
      });
      return hash;
    };
    const hUnknown = mkRow(801, 'unknown');
    const hPrepared = mkRow(802, 'prepared');
    const canceled: string[] = [];
    const binance = makeFakeBinance();
    const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now: () => nowRef.ms, sleep: async () => {}, log: () => {} });
    const host: KyberEngineHost = {
      store, hedger, kyber: makeFakeKyberClient(0n).client, now: () => nowRef.ms, provisionalConfirmations: 2, log: () => {},
      getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK, getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => makeWalletState(), getOnchainVault: () => makeVaultState(3, '0'),
      createRpc: () => null, triggerHalt: async () => {}, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => true,
      executeVaultOperatorTx: async action => {
        if (action.kind === 'cancel_kyber_orders') {
          for (const o of action.orders) canceled.push(computeKyberOrderDigest(o));
          return {
            tx: {
              txHash: '0x' + 'cc'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
              kind: 'cancel_kyber_orders', orderUids: canceled, nonce: 0, gasLimit: '100000',
              maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
              status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
            },
            broadcastOutcome: 'sent',
          };
        }
        return { tx: null };
      },
    };
    const channel = new ApyxKyberChannel();
    await channel.syncBuyLadder(host, {
      anchor: { ...anchor, anchorCr: 0.90 }, // 相对 created 1.0 下跌 1000 bps >= 150 bps
      snap: makeMockSnap(1.08), strcLivePrice: 100, cfg: baseCfg, effectiveHedgeRatio: 0.75,
      strcRules: STRC_RULES, signal: new AbortController().signal,
    });
    assert.deepEqual(canceled.sort(), [hUnknown, hPrepared].sort(), 'P1-D19：急跌硬撤须同时涵盖 unknown 与非本拍 prepared');
  }

  // 5) P1-D18 + P1-D21 + P0-5(Step 2) + P2-43(50块/二分拆片/非主网chainId拒收) + P2-44(reorg logIndex碰撞)
  {
    const f = makeKyberRecoveryFixture(t);
    f.host.executeVaultOperatorTx = async () => ({ tx: null, errorCode: 'gas_too_high' });
    const height = f.chain.finalized - 20;
    // 5a) P1-D18：F1（终局块 height，6 USDC 碎单）+ F2（未终局块 latest-2，6 USDC 碎单）合计 12 USDC 跨过 STRC minQty=0.1(10 USD) 门槛，Step 1 绝不抢先开仓/预对冲
    // 在 finalized=4990 时刻仅 F1(6M) 已终局，链上 remainingRaw = 200M - 6M + 1 = 194_000_001n
    const ordDust = f.addOrder(901, height - 2, 194_000_001n, {
      makingAmountRaw: '200000000', takingAmountRaw: String(200n * 10n ** 18n),
      expiredAt: f.timestamp(f.chain.latest) + 600,
    });
    f.logs.push(makeOrderFilledLog({
      orderHash: ordDust, remainingMakerAmount: 194_000_000n, makingAmount: 6_000_000n, takingAmount: 6n * 10n ** 18n,
      txHash: blockHashFor(95_001), logIndex: 1, blockNumber: height, blockHash: blockHashFor(height),
    }));
    f.logs.push(makeOrderFilledLog({
      orderHash: ordDust, remainingMakerAmount: 188_000_000n, makingAmount: 6_000_000n, takingAmount: 6n * 10n ** 18n,
      txHash: blockHashFor(95_002), logIndex: 1, blockNumber: f.chain.latest - 2, blockHash: blockHashFor(f.chain.latest - 2),
    }));
    const channel = new ApyxKyberChannel();
    const pollWithProv = () => channel.pollOrdersAndFills(f.host, {
      cfg: { ...DEFAULT_APYX_EXEC_CONFIG, kyberProvisionalHedgeEnabled: true },
      effectiveHedgeRatio: 1, strcLivePrice: 100, strcRules: STRC_RULES, signal: new AbortController().signal,
    });
    const res1 = await pollWithProv();
    assert.ok(res1.liveBuyFills.length >= 2, 'P1-D21：Kyber 实盘成交须返回 liveBuyFills');
    assert.equal(f.store.listActivePositions('live').length, 0, 'P1-D18：碎单成员尚未全部 finalized，严禁 Step 1 抢先合仓/预对冲');
    assert.equal(f.binance.orders.length, 0);
    // 推进 finalized 覆盖 F2 所在块 -> Step 2 全部成员终局后整桶原子合仓并对冲一次
    f.chain.finalized = f.chain.latest;
    f.remaining.set(ordDust, 188_000_001n);
    await pollWithProv();
    assert.equal(f.store.listActivePositions('live').length, 1, 'P1-D18：全部成员终局后由 mergeFinalizedDustBuckets 原子开仓');
    assert.equal(f.binance.orders.length, 1);

    // 5b) P2-43：eth_getLogs 超过 25 块时抛区间超限错 -> 有界二分拆片恢复，且每片 <= 50 块
    const fSplit = makeKyberRecoveryFixture(t);
    const hSplit = fSplit.chain.finalized - 30;
    const ordSplit = fSplit.addOrder(902, hSplit - 1, 0n, {
      makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n),
      expiredAt: fSplit.timestamp(fSplit.chain.latest) + 600,
    });
    fSplit.logs.push(makeOrderFilledLog({
      orderHash: ordSplit, remainingMakerAmount: 0n, makingAmount: 500_000_000n, takingAmount: 500n * 10n ** 18n,
      txHash: blockHashFor(95_010), logIndex: 0, blockNumber: hSplit, blockHash: blockHashFor(hSplit),
    }));
    let sawOversizedErr = false;
    fSplit.chain.onRange = (from, to) => {
      assert.ok(to - from < 50, `P2-43：单片跨度须 <= 50 块，实为 ${to - from + 1}`);
      if (to - from >= 25) { sawOversizedErr = true; throw new Error('query returned more than 10000 results'); }
      return undefined;
    };
    await fSplit.poll();
    assert.equal(sawOversizedErr, true);
    assert.equal(fSplit.store.getKyberOrder(ordSplit)?.filledMakingRaw, '500000000', 'P2-43：二分拆片后必须完整捕获成交');

    // 5c) P0-5(Step 2)：active partial 订单在 finalized 块 remainingRaw=1 且缺 OrderCanceled 事件 -> 先入队有界补扫，补扫后仍无证据即停机转 attention
    const fStep2 = makeKyberRecoveryFixture(t);
    const h2 = fStep2.chain.finalized - 20;
    const ordStep2 = fStep2.addOrder(903, h2 - 2, 1n, {
      makingAmountRaw: '500000000', takingAmountRaw: String(500n * 10n ** 18n),
      expiredAt: fStep2.timestamp(fStep2.chain.latest) + 600,
    });
    fStep2.logs.push(makeOrderFilledLog({
      orderHash: ordStep2, remainingMakerAmount: 300_000_000n, makingAmount: 200_000_000n, takingAmount: 200n * 10n ** 18n,
      txHash: blockHashFor(95_020), logIndex: 0, blockNumber: h2, blockHash: blockHashFor(h2),
    }));
    await fStep2.poll(); // 发现成交并触发 Step 2 rem=1n 缺撤单证据 -> 入队有界补扫
    assert.equal(fStep2.store.getKyberOrder(ordStep2)?.status, 'partial');
    assert.equal(fStep2.halts.length, 0);
    await fStep2.poll(); // 执行有界补扫并在 Step 2 仍无撤单证据 -> 触发 handleConservationMismatch
    await fStep2.poll();
    assert.equal(fStep2.store.getKyberOrder(ordStep2)?.status, 'attention');
    assert.ok(fStep2.halts.some(h => h.includes('无规范撤单证据')));

    // 5d) P2-44：promoteKyberProvisionalFill 重组 log_index 偏移碰撞同单 reorg_reverted 行不抛 UNIQUE 异常
    const storeCol = new ApyxExecStore(':memory:');
    t.after(() => storeCol.close());
    const ordCol = blockHashFor(95_030);
    storeCol.insertKyberOrder({
      orderHash: ordCol, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
      owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
      makingAmountRaw: '200000000', takingAmountRaw: String(200n * 10n ** 18n),
      filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: '0',
      salt: '1', predicateHex: '0x', orderJson: '{}', limitPriceUsd: 1, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 0,
      expiredAt: 1_800_000_300, protocolNonce: '0', status: 'open', createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
      cancelRequestedAt: null, error: null,
    });
    const txCol = blockHashFor(95_031);
    storeCol.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: ordCol, txHash: txCol, logIndex: 3, makingAmountRaw: '1000000', takingAmountRaw: String(10n ** 18n),
      feeAmountRaw: '0', blockNumber: 100, blockHash: blockHashFor(100, 1), confirmations: 2, updatedAt: 1_800_000_000_000,
    });
    storeCol.revertKyberProvisionalReorg({
      txHash: txCol, logIndex: 3, reason: 'old fork', updatedAt: 1_800_000_001_000,
    });
    storeCol.accumulateKyberDustAndMaybeOpenPosition({
      orderHash: ordCol, txHash: txCol, logIndex: 5, makingAmountRaw: '1000000', takingAmountRaw: String(10n ** 18n),
      feeAmountRaw: '0', blockNumber: 101, blockHash: blockHashFor(101, 2), confirmations: 2, updatedAt: 1_800_000_002_000,
    });
    assert.equal(
      storeCol.promoteKyberProvisionalFill(txCol, 5, 1_800_000_003_000, { blockNumber: 101, blockHash: blockHashFor(101), logIndex: 3 }),
      true,
      'P2-44：同单已逆转占坑行不得引发 UNIQUE 崩溃',
    );
    assert.equal(storeCol.getKyberFillEvent(txCol, 3)?.state, 'finalized');
  }
});

test('全链路审计回归（P1-D22 client）：createKyberClient listAccountOrders 缺 orders 数组或含畸形元素时严格 fail-closed', async () => {
  const clientMissing = createKyberClient({
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }),
  });
  await assert.rejects(
    () => clientMissing.listAccountOrders(VAULT_ADDR, { page: 1, pageSize: 10 }),
    (err: unknown) => err instanceof KyberApiError && err.kind === 'uncertain',
  );

  const clientCorrupt = createKyberClient({
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: { orders: [{ id: 'bad-no-orderHash' }] } }), { status: 200 }),
  });
  await assert.rejects(
    () => clientCorrupt.listAccountOrders(VAULT_ADDR, { page: 1, pageSize: 10 }),
    (err: unknown) => err instanceof KyberApiError && err.kind === 'uncertain',
  );
});

test('R3 #90 P0-1 & P2-1(Kyber): 超 8 单溢出与缺 orderJson 孤儿单保持 cancelRequestedAt=null；RBF 仅聚合当前 operator 最高 nonce', async t => {
  const store = new ApyxExecStore(':memory:');
  t.after(() => store.close());
  const nowRef = { ms: 1_800_000_000_000 };
  const mkOrd = (salt: bigint): KyberDsloOrder => {
    const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
    return {
      salt, makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
      maker: VAULT_ADDR, receiver: VAULT_ADDR, allowedSender: ZERO_ADDRESS,
      makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
      feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
      makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
      predicate: encodeKyberStandardPredicate(VAULT_ADDR, 0n, Math.floor(nowRef.ms / 1000) + 300), interaction: '0x',
    };
  };
  const insertValid = (salt: bigint, status: 'open' | 'canceling' = 'open', cancelRequestedAt: number | null = null) => {
    const ord = mkOrd(salt);
    const hash = computeKyberOrderDigest(ord);
    store.insertKyberOrder({
      orderHash: hash, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
      owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
      makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
      filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: ord.feeConfig.toString(),
      salt: salt.toString(), predicateHex: ord.predicate, orderJson: serializeKyberOrder(ord),
      limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
      expiredAt: Math.floor(nowRef.ms / 1000) + 300, protocolNonce: '0', status,
      createdAt: nowRef.ms, updatedAt: nowRef.ms, cancelRequestedAt, error: null,
    });
    return { hash, ord };
  };

  // 1) P0-1: 10 笔有效买单 + 1 笔缺 orderJson 孤儿单，在 allowAdvanceNonceFallback=false 下仅前 8 笔入链上交易
  const valid10 = Array.from({ length: 10 }, (_, i) => insertValid(BigInt(9100 + i)));
  const orphanHash = blockHashFor(99_101);
  store.insertKyberOrder({
    orderHash: orphanHash, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
    binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
    owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
    makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
    filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: '0',
    salt: '9999', predicateHex: '0x', orderJson: '{}',
    limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
    expiredAt: Math.floor(nowRef.ms / 1000) + 300, protocolNonce: '0', status: 'open',
    createdAt: nowRef.ms, updatedAt: nowRef.ms, cancelRequestedAt: null, error: null,
  });

  const sentBatches: string[][] = [];
  const binance = makeFakeBinance();
  const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now: () => nowRef.ms, sleep: async () => {}, log: () => {} });
  const walletState = makeWalletState();
  const vaultState = makeVaultState(3, '0');
  const host: KyberEngineHost = {
    store, hedger, kyber: makeFakeKyberClient(0n).client, now: () => nowRef.ms, provisionalConfirmations: 2, log: () => {},
    getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
    getOperatorPrivateKey: () => OP_PK, getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
    getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
    getOnchainWallet: () => walletState, getOnchainVault: () => vaultState,
    createRpc: () => null, triggerHalt: async () => {}, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => true,
    executeVaultOperatorTx: async action => {
      if (action.kind === 'cancel_kyber_orders') {
        const hs = action.orders.map(o => computeKyberOrderDigest(o).toLowerCase());
        sentBatches.push(hs);
        return {
          tx: {
            txHash: '0x' + 'd1'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
            kind: 'cancel_kyber_orders', orderUids: hs, nonce: 10, gasLimit: '200000',
            maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '400000000000000',
            status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
          },
          broadcastOutcome: 'sent',
        };
      }
      throw new Error(`allowAdvanceNonceFallback=false 不得升级为 ${action.kind}`);
    },
  };

  const channel = new ApyxKyberChannel();
  const targetList = [
    ...valid10.map(v => store.getKyberOrder(v.hash)!),
    store.getKyberOrder(orphanHash)!,
  ];
  await channel.cancelOrderBatch(host, targetList, '多账户隔离分批硬撤', new AbortController().signal, {
    urgentGas: true,
    forceAdvanceNonce: false,
    allowAdvanceNonceFallback: false,
    keepCancelingOnFailure: true,
  });

  assert.equal(sentBatches.length, 1);
  assert.equal(sentBatches[0]!.length, 8, '首批应精确发送 8 单');
  const sentSet = new Set(sentBatches[0]!);
  for (let i = 0; i < 8; i++) {
    const rec = store.getKyberOrder(valid10[i]!.hash)!;
    assert.ok(sentSet.has(rec.orderHash.toLowerCase()));
    assert.equal(rec.status, 'canceling');
    assert.notEqual(rec.cancelRequestedAt, null, `已送入链上的第 ${i + 1} 单须写 cancelRequestedAt`);
  }
  for (let i = 8; i < 10; i++) {
    const rec = store.getKyberOrder(valid10[i]!.hash)!;
    assert.equal(rec.status, 'canceling');
    assert.equal(rec.cancelRequestedAt, null, `超 8 单溢出的第 ${i + 1} 单未入交易，必须保持 cancelRequestedAt=null 待续批补撤`);
  }
  const orphanRec = store.getKyberOrder(orphanHash)!;
  assert.equal(orphanRec.status, 'canceling');
  assert.equal(orphanRec.cancelRequestedAt, null, '缺失 orderJson 的孤儿单未入交易，必须保持 cancelRequestedAt=null');

  // 2) P2-1(Kyber): RBF 并集仅聚合当前 operator 最高 nonce 的在途 cancel_kyber_orders，忽略低 nonce 与旧 operator
  const oldNonceItem = insertValid(9201n, 'canceling', nowRef.ms);
  const oldOpItem = insertValid(9202n, 'canceling', nowRef.ms);
  const curMaxNonceItem = insertValid(9203n, 'canceling', nowRef.ms);
  const newTarget = insertValid(9204n, 'open', null);
  const OLD_OP = '0x9999999999999999999999999999999999999999';
  store.insertVaultTx({
    txHash: '0x' + 'a1'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
    kind: 'cancel_kyber_orders', orderUids: [oldNonceItem.hash], nonce: 1, gasLimit: '100000',
    maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
    status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
  });
  store.insertVaultTx({
    txHash: '0x' + 'a2'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OLD_OP,
    kind: 'cancel_kyber_orders', orderUids: [oldOpItem.hash], nonce: 99, gasLimit: '100000',
    maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
    status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
  });
  store.insertVaultTx({
    txHash: '0x' + 'a3'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
    kind: 'cancel_kyber_orders', orderUids: [curMaxNonceItem.hash], nonce: 2, gasLimit: '100000',
    maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', worstFeeWei: '200000000000000',
    status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
  });
  const rbfSent: string[][] = [];
  host.executeVaultOperatorTx = async action => {
    if (action.kind === 'cancel_kyber_orders') {
      const hs = action.orders.map(o => computeKyberOrderDigest(o).toLowerCase()).sort();
      rbfSent.push(hs);
      if (rbfSent.length === 1) return { tx: null, errorCode: 'vault_tx_pending', error: '同 nonce 逐单撤单未覆盖原批' };
      return {
        tx: {
          txHash: '0x' + 'a4'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
          kind: 'cancel_kyber_orders', orderUids: hs, nonce: 2, gasLimit: '120000',
          maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000', worstFeeWei: '360000000000000',
          status: 'sent', blockNumber: null, blockHash: null, createdAt: nowRef.ms, updatedAt: nowRef.ms, error: null,
        },
        broadcastOutcome: 'sent',
      };
    }
    throw new Error(`不应升级 ${action.kind}`);
  };
  await channel.cancelOrderBatch(host, [store.getKyberOrder(newTarget.hash)!], 'RBF 精准聚合', new AbortController().signal, { urgentGas: true });
  assert.equal(rbfSent.length, 2);
  assert.deepEqual(
    rbfSent[1],
    [curMaxNonceItem.hash.toLowerCase(), newTarget.hash.toLowerCase()].sort(),
    'RBF 并集只能聚合当前 operator 最高 nonce(2) 的在途撤单，绝不混入低 nonce(1) 或旧 operator(99)',
  );
});

test('R3 #90 P2-2: 普通 attention 补扫不写 fullRescanProofKey，后续硬撤漏扫日志可补扫收敛而不误熔断', async t => {
  const f = makeKyberRecoveryFixture(t);
  const startBlock = f.chain.finalized - 40;
  const ordHash = f.addOrder(9601, startBlock, 400_000_001n, {
    makingAmountRaw: '500000000',
    takingAmountRaw: String(500n * 10n ** 18n),
    expiredAt: f.timestamp(f.chain.latest) + 600,
  });
  // 1) 先因 zeroRemainderGapKey 触发一次普通 attention:true 补扫（并非 remainingRaw===1n 缺撤单证据），在当前 finalized 完成补扫
  const gapBlock = f.chain.finalized - 10;
  f.store.setMeta(`kyber_zero_remainder_gap:${ordHash}`, `${gapBlock}:${blockHashFor(gapBlock)}`);
  await f.poll(); // 入队普通 attention 补扫（forMissingCancel 未置位）
  await f.poll(); // 推进并完成该补扫
  assert.equal(
    f.store.getMeta(`kyber_full_rescan_done:${ordHash.toLowerCase()}`),
    null,
    '普通 zeroRemainderGap/attention 补扫完成时绝不能写入 kyber_full_rescan_done 终局证明',
  );
  assert.equal(f.halts.length, 0);

  // 2) 稍后该单在更高块被硬撤（remainingRaw 变为 1n，且假定主窗口扫描漏过了撤单块），到期后进入 Step 3 rem===1n 缺撤单证据分支：
  //    因无旧块 fullRescanProofKey 污染，应发起新的 forMissingCancel 补扫找回 OrderCanceled 日志并干净归档 canceled（零误停机）
  f.store.setMeta(`kyber_zero_remainder_gap:${ordHash}`, null);
  const cancelBlock = f.chain.finalized + 5;
  f.chain.finalized += 30;
  f.chain.latest += 30;
  // 把订单改为已到期，并设置 finalized 块 remainingRaw = 1n
  f.store.db.prepare('UPDATE apyx_kyber_orders SET expired_at = ? WHERE order_hash = ?').run(
    f.timestamp(f.chain.finalized) - 120,
    ordHash,
  );
  f.remaining.set(ordHash, 1n);
  // 让主扫描先跳过 cancelBlock（游标提前推进至 finalized），模拟正常硬撤日志漏扫，再把真实撤单日志放入历史块供补扫拾取
  f.store.setMeta(KYBER_FILL_SCAN_CURSOR_KEY, JSON.stringify({
    version: 2,
    sinceSec: f.timestamp(startBlock) - 60,
    finalized: f.chain.finalized,
    observed: f.chain.latest,
    expiryAfter: '',
    attention: [],
  }));
  f.logs.push({
    address: KYBER_DSLO_CONTRACTS.protocol,
    topics: [KYBER_ORDER_CANCELED_TOPIC, abiCoder.encode(['address'], [VAULT_ADDR])],
    data: abiCoder.encode(['bytes32', 'uint256'], [ordHash, 0n]),
    blockNumber: cancelBlock,
    blockHash: blockHashFor(cancelBlock),
    transactionHash: blockHashFor(96_010),
    logIndex: 0,
  });
  await f.poll(); // Step 3 观察到 rem=1n 无撤单证据 -> 未被旧证明误熔断，正常入队 forMissingCancel 补扫
  assert.equal(f.halts.length, 0, '不得因先前普通补扫被直接误熔断');
  for (let i = 0; i < 4; i++) await f.poll(); // 执行补扫并拾取 cancelBlock 日志后核清为 canceled
  assert.equal(f.halts.length, 0, '补扫找回真实撤单日志后应零停机');
  assert.equal(f.store.getKyberOrder(ordHash)?.status, 'canceled', '补扫找回撤单日志后应干净归档 canceled');
});

test('R3 #90 P2-3: syncBuyLadder 跨 checkMarginPreflight 与 requestSignMessage await 后复核金库/钱包引用与 getVaultSigningError', async t => {
  const runCase = async (scenario: 'vault-paused-preflight' | 'signing-err-preflight' | 'vault-epoch-sign' | 'wallet-replaced-sign' | 'signing-err-sign') => {
    const store = new ApyxExecStore(':memory:');
    t.after(() => store.close());
    const nowRef = { ms: 1_800_000_000_000 };
    const fakeKyber = makeFakeKyberClient(0n);
    const binance = makeFakeBinance();
    const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now: () => nowRef.ms, sleep: async () => {}, log: () => {} });
    let currentWallet = makeWalletState();
    let currentVault = makeVaultState(3, '0');
    let signingErr: string | null = null;
    let signMsgCalls = 0;

    const origSignMsg = fakeKyber.client.requestSignMessage;
    fakeKyber.client.requestSignMessage = async (req, sig) => {
      signMsgCalls += 1;
      const resp = await origSignMsg(req, sig);
      if (scenario === 'vault-epoch-sign') {
        currentVault = { ...currentVault, orderEpoch: '2', paused: true };
      } else if (scenario === 'wallet-replaced-sign') {
        currentWallet = { ...currentWallet, blockNumber: currentWallet.blockNumber + 1 };
      } else if (scenario === 'signing-err-sign') {
        signingErr = '区块时间戳已过期';
      }
      return resp;
    };

    const host: KyberEngineHost = {
      store, hedger, kyber: fakeKyber.client, now: () => nowRef.ms, provisionalConfirmations: 2, log: () => {},
      getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK, getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => currentWallet, getOnchainVault: () => currentVault,
      createRpc: () => null, executeVaultOperatorTx: async () => ({ tx: null, broadcastOutcome: 'sent' }),
      triggerHalt: async () => {}, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => true,
      refreshWalletOnchainState: async () => {
        currentWallet = makeWalletState();
        currentVault = makeVaultState(3, '0');
        return { onchain: currentWallet, vault: currentVault };
      },
      getVaultSigningError: () => signingErr,
      getLivePlacementGate: () => ({ ok: true, strcLivePrice: 100, snap: makeMockSnap(1.08) }),
      checkMarginPreflight: async () => {
        if (scenario === 'vault-paused-preflight') {
          currentVault = { ...currentVault, paused: true };
        } else if (scenario === 'signing-err-preflight') {
          signingErr = '金库快照已陈旧';
        }
        return { ok: true, reason: null };
      },
    };
    const cfg: ApyxExecConfig = {
      ...DEFAULT_APYX_EXEC_CONFIG,
      kyberEnabled: true,
      kyberSharePct: 100,
      maxTotalUsdc: 2000,
      tiers: [{ discountPct: 6, amountUsdc: 500, enabled: true }],
    };
    const channel = new ApyxKyberChannel();
    await channel.syncBuyLadder(host, {
      anchor: { ok: true, anchorCr: 1.0, cappedCr: 1.0, liveEstimatedCr: 1.0, strcAdjusted: false, reason: null },
      snap: makeMockSnap(1.08), strcLivePrice: 100, cfg, effectiveHedgeRatio: 0.75, strcRules: STRC_RULES,
      signal: new AbortController().signal,
    });
    assert.equal(fakeKyber.posted.length, 0, `${scenario}: 异步窗口金库/钱包变化或签发门禁失效后绝不可签发并提交订单`);
    assert.equal(store.listActiveKyberOrders('live').length, 0, `${scenario}: 绝不可落盘 prepared/open 订单`);
    if (scenario === 'vault-paused-preflight' || scenario === 'signing-err-preflight') {
      assert.equal(signMsgCalls, 0, `${scenario}: preflight 后即应中止，不继续请求 /sign-message`);
    } else {
      assert.equal(signMsgCalls, 1, `${scenario}: 应在 requestSignMessage 返回后、signVaultKyberOrder 前中止`);
    }
  };

  await runCase('vault-paused-preflight');
  await runCase('signing-err-preflight');
  await runCase('vault-epoch-sign');
  await runCase('wallet-replaced-sign');
  await runCase('signing-err-sign');
});

test('R3 复审 #104 P1-2：cancelOrderBatch 子集紧急 RBF 按并集提 Gas（覆盖 allowAdvanceFallback=false/true），同集受阻不重复/不误升，超批限才升级', async t => {
  const mkFixture = (subName: string) => {
    const store = new ApyxExecStore(':memory:');
    t.after(() => store.close());
    const nowRef = { ms: 1_800_500_000_000 };
    const binance = makeFakeBinance();
    const hedger = new ApyxStrcHedger({ store, binance: binance.connector, binanceBinding: BINANCE_BINDING, now: () => nowRef.ms, sleep: async () => {}, log: () => {} });
    const walletState = makeWalletState();
    const vaultState = makeVaultState(3, '0');
    const insertOrd = (salt: bigint, status: 'open' | 'canceling' = 'open', cancelRequestedAt: number | null = null) => {
      const g = encodeKyberLinearGetters(500_000_000n, 550n * 10n ** 18n);
      const ord: KyberDsloOrder = {
        salt, makerAsset: APYX_CONTRACTS.usdc.toLowerCase(), takerAsset: APYX_CONTRACTS.apxUsd.toLowerCase(),
        maker: VAULT_ADDR.toLowerCase(), receiver: VAULT_ADDR.toLowerCase(), allowedSender: ZERO_ADDRESS,
        makingAmount: 500_000_000n, takingAmount: 550n * 10n ** 18n,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, 0, false),
        makerAssetData: '0x', takerAssetData: '0x', getMakerAmount: g.getMakerAmount, getTakerAmount: g.getTakerAmount,
        predicate: encodeKyberStandardPredicate(VAULT_ADDR.toLowerCase(), 0n, Math.floor(nowRef.ms / 1000) + 300),
        interaction: '0x',
      };
      const hash = computeKyberOrderDigest(ord).toLowerCase();
      store.insertKyberOrder({
        orderHash: hash, mode: 'live', walletMode: 'vault', vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
        binanceAccountKey: hedgeAccountKey(BINANCE_BINDING), baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null,
        owner: VAULT_ADDR, makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd,
        makingAmountRaw: '500000000', takingAmountRaw: String(550n * 10n ** 18n),
        filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: ord.feeConfig.toString(),
        salt: salt.toString(), predicateHex: ord.predicate, orderJson: serializeKyberOrder(ord),
        limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
        expiredAt: Math.floor(nowRef.ms / 1000) + 300, protocolNonce: '0', status,
        createdAt: nowRef.ms, updatedAt: nowRef.ms, cancelRequestedAt, error: null,
      });
      return { hash, ord };
    };
    const calls: Array<{ kind: string; hashes?: string[]; subName: string }> = [];
    const host: KyberEngineHost = {
      store, hedger, kyber: makeFakeKyberClient(0n).client, now: () => nowRef.ms, provisionalConfirmations: 2, log: () => {},
      getMode: () => 'live', getVaultAddress: () => VAULT_ADDR, getOperatorAddress: () => OP_ADDR,
      getOperatorPrivateKey: () => OP_PK, getVaultDomain: () => ({ domainName: 'VaultCore', domainVersion: '1' }),
      getBinanceAccountKey: () => hedgeAccountKey(BINANCE_BINDING),
      getOnchainWallet: () => walletState, getOnchainVault: () => vaultState,
      createRpc: () => null, triggerHalt: async () => {}, getCowActiveBuyUsdc: () => 0, isQuoteContextValid: () => true,
      executeVaultOperatorTx: async () => ({ tx: null, errorCode: 'vault_tx_pending', error: 'stub' }),
    };
    return { store, host, nowRef, insertOrd, calls, channel: new ApyxKyberChannel() };
  };

  // 1) 子集紧急 RBF：在途 pending={H1, H2}，现仅对子集 target=[H1] 紧急硬撤 -> allowAdvanceFallback=false 与 true 都应发送并集 [H1, H2] 且绝不升级 advance_kyber_nonce
  for (const allowAdvanceNonceFallback of [false, true]) {
    const f = mkFixture(`subset-allowAdvance-${allowAdvanceNonceFallback}`);
    const h1 = f.insertOrd(9701n, 'canceling', f.nowRef.ms - 5_000);
    const h2 = f.insertOrd(9702n, 'canceling', f.nowRef.ms - 5_000);
    f.store.insertVaultTx({
      txHash: '0x' + 'a1'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      kind: 'cancel_kyber_orders', orderUids: [h1.hash, h2.hash], nonce: 5, gasLimit: '150000',
      maxFeePerGas: '1000000000', maxPriorityFeePerGas: '500000000', worstFeeWei: '150000000000000',
      status: 'sent', blockNumber: null, blockHash: null, createdAt: f.nowRef.ms - 5_000, updatedAt: f.nowRef.ms - 5_000, error: null,
    });
    f.host.executeVaultOperatorTx = async action => {
      const hashes = action.kind === 'cancel_kyber_orders'
        ? action.orders.map(o => computeKyberOrderDigest(o).toLowerCase()).sort()
        : undefined;
      f.calls.push({ kind: action.kind, hashes, subName: String(allowAdvanceNonceFallback) });
      if (action.kind === 'cancel_kyber_orders' && hashes && (!hashes.includes(h1.hash) || !hashes.includes(h2.hash))) {
        return { tx: null, errorCode: 'vault_tx_pending', error: '未覆盖同 nonce 全部在途撤单' };
      }
      return {
        tx: {
          txHash: '0x' + 'a2'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
          kind: action.kind, orderUids: hashes ?? [], nonce: 5, gasLimit: '180000',
          maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000', worstFeeWei: '540000000000000',
          status: 'sent', blockNumber: null, blockHash: null, createdAt: f.nowRef.ms, updatedAt: f.nowRef.ms, error: null,
        },
        broadcastOutcome: 'sent',
      };
    };
    await f.channel.cancelOrderBatch(f.host, [f.store.getKyberOrder(h1.hash)!], '子集紧急 RBF', new AbortController().signal, {
      urgentGas: true,
      forceAdvanceNonce: false,
      allowAdvanceNonceFallback,
    });
    assert.equal(f.calls.length, 2, `allowAdvance=${allowAdvanceNonceFallback}: 首笔 [H1] 被拒后应发起并集 RBF`);
    assert.deepEqual(f.calls[0], { kind: 'cancel_kyber_orders', hashes: [h1.hash], subName: String(allowAdvanceNonceFallback) });
    assert.deepEqual(
      f.calls[1],
      { kind: 'cancel_kyber_orders', hashes: [h1.hash, h2.hash].sort(), subName: String(allowAdvanceNonceFallback) },
      `allowAdvance=${allowAdvanceNonceFallback}: 必须用并集 [H1, H2] 做同 nonce 提 Gas RBF，不得跳过或误升 advance_kyber_nonce`,
    );
  }

  // 2) 完全相同集合 [H1, H2] 因 1 确认/RBF 次数上限被 vault_tx_pending 拒绝 -> 不得重复发送同集，也不得在并集 <= 8 时误升 advance_kyber_nonce
  {
    const f = mkFixture('same-set-rejected');
    const h1 = f.insertOrd(9711n, 'canceling', f.nowRef.ms - 5_000);
    const h2 = f.insertOrd(9712n, 'canceling', f.nowRef.ms - 5_000);
    f.store.insertVaultTx({
      txHash: '0x' + 'a3'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      kind: 'cancel_kyber_orders', orderUids: [h1.hash, h2.hash], nonce: 6, gasLimit: '150000',
      maxFeePerGas: '1000000000', maxPriorityFeePerGas: '500000000', worstFeeWei: '150000000000000',
      status: 'sent', blockNumber: null, blockHash: null, createdAt: f.nowRef.ms - 5_000, updatedAt: f.nowRef.ms - 5_000, error: null,
    });
    f.host.executeVaultOperatorTx = async action => {
      const hashes = action.kind === 'cancel_kyber_orders'
        ? action.orders.map(o => computeKyberOrderDigest(o).toLowerCase()).sort()
        : undefined;
      f.calls.push({ kind: action.kind, hashes, subName: 'same-set' });
      return { tx: null, errorCode: 'vault_tx_pending', error: 'RBF 已达上限或已 1 确认' };
    };
    await f.channel.cancelOrderBatch(f.host, [f.store.getKyberOrder(h1.hash)!, f.store.getKyberOrder(h2.hash)!], '同集受阻', new AbortController().signal, {
      urgentGas: true,
      forceAdvanceNonce: false,
      allowAdvanceNonceFallback: true,
    });
    assert.equal(f.calls.length, 1, '同集被拒不得无谓重试相同载荷，也不得误升 advance_kyber_nonce');
    assert.equal(f.calls[0]!.kind, 'cancel_kyber_orders');
  }

  // 3) 8 单在途 + 1 笔新单（并集 9 > KYBER_MAX_CANCEL_BATCH）：allowAdvanceFallback=true 升级 advance_kyber_nonce，false 则不重复发旧 8 单也不升级
  for (const allowAdvanceNonceFallback of [true, false]) {
    const f = mkFixture(`overflow-allowAdvance-${allowAdvanceNonceFallback}`);
    const p8 = Array.from({ length: 8 }, (_, i) => f.insertOrd(BigInt(9720 + i), 'canceling', f.nowRef.ms - 5_000));
    const extra = f.insertOrd(9730n, 'open', null);
    f.store.insertVaultTx({
      txHash: '0x' + 'a4'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
      kind: 'cancel_kyber_orders', orderUids: p8.map(x => x.hash), nonce: 7, gasLimit: '220000',
      maxFeePerGas: '1000000000', maxPriorityFeePerGas: '500000000', worstFeeWei: '220000000000000',
      status: 'sent', blockNumber: null, blockHash: null, createdAt: f.nowRef.ms - 5_000, updatedAt: f.nowRef.ms - 5_000, error: null,
    });
    f.host.executeVaultOperatorTx = async action => {
      const hashes = action.kind === 'cancel_kyber_orders'
        ? action.orders.map(o => computeKyberOrderDigest(o).toLowerCase()).sort()
        : undefined;
      f.calls.push({ kind: action.kind, hashes, subName: String(allowAdvanceNonceFallback) });
      if (action.kind === 'cancel_kyber_orders') {
        return { tx: null, errorCode: 'vault_tx_pending', error: '在途已满 8 单' };
      }
      return {
        tx: {
          txHash: '0x' + 'a5'.repeat(32), vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR,
          kind: 'advance_kyber_nonce', orderUids: [], nonce: 7, gasLimit: '100000',
          maxFeePerGas: '3000000000', maxPriorityFeePerGas: '2000000000', worstFeeWei: '300000000000000',
          status: 'sent', blockNumber: null, blockHash: null, createdAt: f.nowRef.ms, updatedAt: f.nowRef.ms, error: null,
        },
        broadcastOutcome: 'sent',
      };
    };
    await f.channel.cancelOrderBatch(f.host, [f.store.getKyberOrder(extra.hash)!], '满 8 单再撤第 9 单', new AbortController().signal, {
      urgentGas: true,
      forceAdvanceNonce: false,
      allowAdvanceNonceFallback,
    });
    if (allowAdvanceNonceFallback) {
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls[1]!.kind, 'advance_kyber_nonce', '并集超过 8 单且允许回退时应升级 advance_kyber_nonce');
    } else {
      assert.equal(f.calls.length, 1, '满 8 单且不允许 advance 回退时，union 未覆盖目标单不得无效重发旧 8 单');
    }
  }
});
