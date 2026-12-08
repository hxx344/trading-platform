import assert from 'node:assert/strict';
import { AbiCoder, getCreateAddress, id, Interface, recoverAddress, Transaction, Wallet } from 'ethers';
import { ABI_SELECTORS } from '../../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  COW_CONTRACTS,
  COW_MAINNET_DOMAIN_SEPARATOR_HEX,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
} from '../../src/apyx/contracts.ts';
import {
  computeCowOrderDigest,
  COW_DEFAULT_APP_DATA_HASH,
  hashCowOrderStruct,
  signCowOrder,
  signVaultCowOrder,
} from '../../src/apyx/cow-eip712.ts';
import { type CowRemoteOrder } from '../../src/apyx/cow-client.ts';
import { ApyxExecEngine } from '../../src/apyx/exec-engine.ts';
import { ApyxExecStore } from '../../src/apyx/exec-store.ts';
import { hedgeAccountKey, type ApyxKyberOrderRecord } from '../../src/apyx/exec-types.ts';
import {
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  computeVaultOrderApprovalDigest,
  decodeVaultState,
  DEFAULT_VAULT_GUARD_CONFIG,
  encodeGetStateCall,
  encodeIsValidSignatureCall,
  VAULT_BALANCE_ERC20,
  VAULT_KIND_SELL,
  type VaultGuardConfig,
} from '../../src/apyx/vault-codec.ts';
import { hexOf } from '../../src/mev/codec.ts';
import { type AccountBinding } from '../../src/contracts.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../../src/mev/rpc.ts';
import {
  cowReport,
  createExecMockRpc,
  EIP2935_HISTORY_ADDR as historyAddress,
  executeMockAggregate3,
  logsForBlock,
  makeExecFakeBinance,
  numericBlockHash,
  numericHistoryHash,
  tradeLog,
  type ExecMockRpcState,
  type SyntheticCowOrder,
} from './apyx-fixtures.ts';

export const TEST_PK = '0x1111111111111111111111111111111111111111111111111111111111111111';
export const TEST_WALLET = new Wallet(TEST_PK);
export const TEST_ADDR = TEST_WALLET.address.toLowerCase();
export const OTHER_PK = '0x2222222222222222222222222222222222222222222222222222222222222222';
export const OTHER_ADDR = new Wallet(OTHER_PK).address.toLowerCase();
export const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
export const TEST_VAULT_DOMAIN_NAME = 'VaultCore';
export const TEST_VAULT_DOMAIN_VERSION = '1';
export const TEST_VAULT_RUNTIME_CODE = '0x600160005260206000f3';

export const BINANCE_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '99887766',
  accountMode: 'standard',
  credentialVersion: 1,
};
export const TEST_BINANCE_KEY = hedgeAccountKey(BINANCE_BINDING)!;

export const fakeBlockHash = (n: number) => n === 25_000_000 ? '0x' + 'aa'.repeat(32) : numericBlockHash(n);
export const makeFakeRpc = (state: ExecMockRpcState): RpcClient =>
  createExecMockRpc(state, { mode: 'exec', receiptFrom: TEST_ADDR });

export function historicalCowOrder(owner: string, validTo: number, sellAmount: bigint, buyAmount: bigint, sellApx = false, operatorPrivateKey = '0x' + '33'.repeat(32)): SyntheticCowOrder {
  const params = { sellToken: sellApx ? APYX_CONTRACTS.apxUsd : APYX_CONTRACTS.usdc,
    buyToken: sellApx ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd, receiver: owner, sellAmount, buyAmount, validTo };
  const signed = owner === TEST_ADDR ? signCowOrder(params, TEST_PK, validTo - 180)
    : signVaultCowOrder(params, {
      vaultAddress: owner,
      operatorPrivateKey,
      orderEpoch: 1n,
      domainName: TEST_VAULT_DOMAIN_NAME,
      domainVersion: TEST_VAULT_DOMAIN_VERSION,
      nowSec: validTo - 180,
    });
  return cowReport(signed.payload, signed.orderUid);
}

export function fillCowReport(remote: CowRemoteOrder, bought = remote.buyAmount): void {
  remote.status = 'fulfilled';
  remote.executedSellAmount = remote.executedSellAmountBeforeFees = remote.sellAmount;
  remote.executedBuyAmount = bought;
}

export function recordClaimedOrder(engine: ApyxExecEngine, positionId: string, now: number, sellApx: boolean,
  sold: bigint, bought: bigint, binanceAccountKey: string | null = TEST_BINANCE_KEY): string {
  const validTo = Math.floor(now / 1000) + 180;
  const pos = engine.store.getPosition(positionId)!;
  const owner = pos.tradingAddress ?? TEST_ADDR;
  const signed = historicalCowOrder(owner, validTo, sold, bought, sellApx);
  assert.equal(engine.store.insertCowOrder({
    orderUid: signed.uid, positionId, mode: 'live', side: sellApx ? 'sell_apx' : 'buy_apx', tierIndex: sellApx ? null : 0,
    owner, walletMode: pos.walletMode, vaultAddress: pos.vaultAddress, binanceAccountKey,
    sellToken: signed.sellToken, buyToken: signed.buyToken, validTo, status: 'filled',
    sellAmountRaw: signed.sellAmount, buyAmountRaw: signed.buyAmount, executedSellRaw: sold.toString(), executedBuyRaw: bought.toString(),
    accountedApxRaw: (sellApx ? sold : bought).toString(), limitPriceUsd: 0.9, anchorCrAtCreate: 0.99, discountPct: sellApx ? null : 8,
    createdAt: now, updatedAt: now, cancelRequestedAt: null, error: null,
  }), true);
  engine.store.confirmCowArchive(engine.store.getCowOrder(signed.uid)!, 'filled', { hash: fakeBlockHash(25_000_000), anchorHash: fakeBlockHash(25_000_000) }, now);
  return signed.uid;
}

export function recordProvenBuy(engine: ApyxExecEngine, positionId: string, now: number): void {
  const pos = engine.store.getPosition(positionId)!;
  recordClaimedOrder(engine, positionId, now, false, BigInt(pos.entryUsdcRaw), BigInt(pos.apxQtyRaw), pos.binanceAccountKey);
}

export const makeFakeBinance = (state: Parameters<typeof makeExecFakeBinance>[0]) =>
  makeExecFakeBinance(state, BINANCE_BINDING.accountId);

export function heldApxPosition(id: string, now: number) {
  return {
    id, mode: 'live' as const, status: 'hedged' as const, tradingAddress: TEST_ADDR, binanceAccountKey: TEST_BINANCE_KEY,
    apxQtyRaw: (500n * 10n ** 18n).toString(), apxSoldRaw: '0', entryUsdcRaw: '450000000', exitUsdcRaw: '0',
    entryAvgPriceUsd: 0.9, exitAvgPriceUsd: null, anchorCrAtEntry: 0.99, hedgeRatio: 0.8, targetStrcQty: '3.9',
    hedgedStrcQty: '3.9', unwoundStrcQty: '0', hedgeAvgPrice: '100', unwindAvgPrice: null, hedgeFeeUsd: 0,
    realizedPnlUsd: null, openedAt: now, updatedAt: now, closedAt: null, attentionReason: null,
  };
}

// ---- 通用无特征金库（CowSignerVault）纯 TS ABI/EIP-1271 模拟世界 + SQLite 迁移 + HTTP 集成测试 ----

export const MOCK_VAULT_IFACE = new Interface([
  'function invalidateOrders(bytes[] orderUids)',
  'function invalidateOrder(bytes orderUid)',
  'function bumpOrderEpoch()',
  'function emergencyPause()',
  'function advanceProtocolNonce()',
  'function pause()',
  'function unpause()',
  'function setOperator(address newOperator)',
  'function setGuardConfig((uint256,uint256,uint16,bool) newConfig)',
  'function approveRelayer(address token, uint256 expectedAllowance, uint256 amount)',
  'function revokeRelayerApprovals()',
  'function transferOwnership(address newOwner)',
  'function cancelOwnershipTransfer()',
  'function acceptOwnership()',
  'function withdrawToken(address token, address to, uint256 amount)',
  'function rescueERC20(address token, address to)',
  'function withdrawETH(address to, uint256 amount)',
  'function isValidSignature(bytes32 orderDigest, bytes signature) view returns (bytes4)',
]);
export const MOCK_SETTLEMENT_IFACE = new Interface([
  'function filledAmount(bytes orderUid) view returns (uint256)',
]);
export const MOCK_ERC20_IFACE = new Interface([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
export const MAX_UINT256 = (1n << 256n) - 1n;

export async function createVmVaultWorld(options: {
  ownerAddr: string;
  operatorAddr: string;
  guardConfig?: VaultGuardConfig;
  nowSec: number;
  cr1e8?: bigint;
  vaultUsdcRaw?: bigint;
  usdcAllowRaw?: bigint;
  apxAllowRaw?: bigint;
  operatorEthWei?: bigint;
  deferReceipts?: boolean;
  domainName?: string;
  domainVersion?: string;
  runtimeCodeHex?: string;
  vaultVersion?: 2 | 3;
  vaultApyRaw?: bigint;
  apyAllowRaw?: bigint;
  kyberUsdcAllowRaw?: bigint;
}) {
  const vaultVersion = options.vaultVersion ?? 2;
  const abiCoder = AbiCoder.defaultAbiCoder();
  const owner0 = options.ownerAddr.toLowerCase();
  let owner = owner0;
  const vaultAddress = getCreateAddress({ from: owner0, nonce: 1 }).toLowerCase();
  const domainName = options.domainName ?? TEST_VAULT_DOMAIN_NAME;
  const domainVersion = options.domainVersion ?? TEST_VAULT_DOMAIN_VERSION;
  let runtimeCodeHex = (options.runtimeCodeHex ?? TEST_VAULT_RUNTIME_CODE).toLowerCase();
  const expectedCodeHash = computeRuntimeCodeHash(runtimeCodeHex);
  let codeError: Error | null = null;
  const domainSeparator = hexOf(computeVaultDomainSeparator(vaultAddress, domainName, domainVersion)).toLowerCase();

  let pendingOwner = ZERO_ADDR;
  let operator = options.operatorAddr.toLowerCase();
  let paused = false;
  let orderEpoch = 1n;
  let protocolNonce = 0n;
  let guard: VaultGuardConfig = { ...(options.guardConfig ?? DEFAULT_VAULT_GUARD_CONFIG) };

  let blockNumber = 26_600_000n;
  let heldFinalizedHeight: bigint | null = null;
  let blockTimestamp = BigInt(options.nowSec);
  let deferReceipts = options.deferReceipts ?? false;

  const ethBalances = new Map<string, bigint>([
    [owner, 100n * 10n ** 18n],
    [operator, options.operatorEthWei ?? 10n ** 18n],
    [vaultAddress, 0n],
  ]);
  const usdcBalances = new Map<string, bigint>([[vaultAddress, options.vaultUsdcRaw ?? 20_000_000_000n]]);
  const apxBalances = new Map<string, bigint>([[vaultAddress, 0n]]);
  const apyBalances = new Map<string, bigint>([[vaultAddress, options.vaultApyRaw ?? 0n]]);
  let usdcAllow = options.usdcAllowRaw ?? 20_000_000_000n;
  let apxAllow = options.apxAllowRaw ?? 20_000n * 10n ** 18n;
  let apyAllow = options.apyAllowRaw ?? (vaultVersion === 3 ? 20_000n * 10n ** 18n : 0n);
  let kyberUsdcAllow = options.kyberUsdcAllowRaw ?? (vaultVersion === 3 ? 20_000_000_000n : 0n);
  const filledAmounts = new Map<string, bigint>();

  const nonces = new Map<string, number>();
  const pendingNonces = new Map<string, number>();
  const finalizedNonces = new Map<string, number>();
  const transactions = new Map<string, Record<string, unknown>>();
  const receipts = new Map<string, Record<string, unknown>>();
  const blocks = new Map<string, Record<string, unknown>>();
  const settlementLogs: ReturnType<typeof tradeLog>[] = [];
  const pendingTxs: { rawHex: string }[] = [];
  const broadcastVaultCalls: { fn: string; txHash: string; to: string; value: bigint }[] = [];

  const toQty = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
  const getEthBalance = (addr: string): bigint => ethBalances.get(addr.toLowerCase()) ?? 0n;
  const setEthBalance = (addr: string, wei: bigint) => { ethBalances.set(addr.toLowerCase(), wei); };

  const encodeVaultState = (): string => {
    if (vaultVersion === 3) {
      return abiCoder.encode(
        [
          'address', 'address', 'address', 'bool', 'uint256',
          'address', 'address', 'address', 'address', 'uint8', 'uint8',
          'uint256', 'uint256', 'uint16', 'bool', 'bytes32', 'bytes32',
          'address', 'bytes32', 'address', 'uint32', 'address', 'uint8',
          'uint256', 'uint256', 'bool', 'uint256', 'uint8',
        ],
        [
          owner, pendingOwner, operator, paused, orderEpoch,
          COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
          guard.maxBuyPrice, guard.minSellPrice, guard.maxOrderDuration, guard.allowSellOrders,
          domainSeparator, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
          KYBER_DSLO_CONTRACTS.protocol, KYBER_DSLO_DOMAIN_SEPARATOR_HEX, KYBER_DSLO_CONTRACTS.feeRecipient,
          100, APYX_CONTRACTS.apyUsd, 18, 125_000_000n, 90_000_000n, true, protocolNonce, 3,
        ],
      ).toLowerCase();
    }
    return abiCoder.encode(
      [
        'address', 'address', 'address', 'bool', 'uint256',
        'address', 'address', 'address', 'address', 'uint8', 'uint8',
        'uint256', 'uint256', 'uint16', 'bool', 'bytes32', 'bytes32',
      ],
      [
        owner, pendingOwner, operator, paused, orderEpoch,
        COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18,
        guard.maxBuyPrice, guard.minSellPrice, guard.maxOrderDuration, guard.allowSellOrders,
        domainSeparator, COW_MAINNET_DOMAIN_SEPARATOR_HEX,
      ],
    ).toLowerCase();
  };

  const validateErc1271 = (orderDigest: string, sigHex: string): boolean => {
    try {
      if (paused || operator === ZERO_ADDR) return false;
      const cleanDigest = orderDigest.toLowerCase();
      const [orderTuple, epochRaw, validFromRaw, opSig] = abiCoder.decode(
        ['(address,address,address,uint256,uint256,uint32,bytes32,uint256,bytes32,bool,bytes32,bytes32)', 'uint256', 'uint32', 'bytes'],
        sigHex,
      ) as unknown as [
        readonly [string, string, string, bigint, bigint, bigint, string, bigint, string, boolean, string, string],
        bigint,
        bigint,
        string,
      ];
      if (epochRaw !== orderEpoch) return false;
      const validFrom = Number(validFromRaw);
      const sellToken = orderTuple[0].toLowerCase();
      const buyToken = orderTuple[1].toLowerCase();
      const receiver = orderTuple[2].toLowerCase();
      const sellAmount = orderTuple[3];
      const buyAmount = orderTuple[4];
      const validTo = Number(orderTuple[5]);
      const appData = orderTuple[6].toLowerCase();
      const feeAmount = orderTuple[7];
      const kind = orderTuple[8].toLowerCase();
      const partiallyFillable = orderTuple[9];
      const sellTokenBalance = orderTuple[10].toLowerCase();
      const buyTokenBalance = orderTuple[11].toLowerCase();

      if (receiver !== vaultAddress) return false;
      if (feeAmount !== 0n || kind !== VAULT_KIND_SELL || partiallyFillable) return false;
      if (sellTokenBalance !== VAULT_BALANCE_ERC20 || buyTokenBalance !== VAULT_BALANCE_ERC20) return false;
      if (sellAmount <= 0n || buyAmount <= 0n) return false;

      const isBuyApx = sellToken === APYX_CONTRACTS.usdc.toLowerCase() && buyToken === APYX_CONTRACTS.apxUsd.toLowerCase();
      const isSellApx = sellToken === APYX_CONTRACTS.apxUsd.toLowerCase() && buyToken === APYX_CONTRACTS.usdc.toLowerCase();
      const isBuyApy = vaultVersion === 3 && sellToken === APYX_CONTRACTS.usdc.toLowerCase() && buyToken === APYX_CONTRACTS.apyUsd.toLowerCase();
      const isSellApy = vaultVersion === 3 && sellToken === APYX_CONTRACTS.apyUsd.toLowerCase() && buyToken === APYX_CONTRACTS.usdc.toLowerCase();
      const isBuy = isBuyApx || isBuyApy;
      const isSell = isSellApx || isSellApy;
      if (!isBuy && !isSell) return false;
      if (isSellApx && !guard.allowSellOrders) return false;
      if (BigInt(validTo) <= blockTimestamp) return false;
      if (validFrom > 0) {
        if (blockTimestamp < BigInt(validFrom) || BigInt(validTo) > BigInt(validFrom) + BigInt(guard.maxOrderDuration)) {
          return false;
        }
      } else if (BigInt(validTo) > blockTimestamp + BigInt(guard.maxOrderDuration)) {
        return false;
      }

      if (isBuy) {
        const cap = isBuyApy ? 125_000_000n : guard.maxBuyPrice;
        if (cap <= 0n || sellAmount * 10n ** 20n > buyAmount * cap) return false;
      } else {
        const floor = isSellApy ? 90_000_000n : guard.minSellPrice;
        if (floor <= 0n || buyAmount * 10n ** 20n < sellAmount * floor) return false;
      }

      const recomputed = hexOf(computeCowOrderDigest(hashCowOrderStruct({
        sellToken,
        buyToken,
        receiver,
        sellAmount,
        buyAmount,
        validTo,
        appDataHash: appData,
      }))).toLowerCase();
      if (recomputed !== cleanDigest) return false;

      const approvalDigest = hexOf(computeVaultOrderApprovalDigest(
        vaultAddress,
        cleanDigest,
        epochRaw,
        domainName,
        domainVersion,
        1n,
        validFrom,
      ));
      const recovered = recoverAddress(approvalDigest, opSig).toLowerCase();
      return recovered === operator;
    } catch {
      return false;
    }
  };

  let revertExecution: string | null = null;
  const runVaultMutation = (from: string, data: string, commit: boolean): { ok: boolean; fn: string; gasUsed: bigint } => {
    const parsed = MOCK_VAULT_IFACE.parseTransaction({ data });
    if (!parsed) return { ok: false, fn: data.slice(0, 10), gasUsed: 30_000n };
    if (commit && revertExecution === parsed.name) { revertExecution = null; return { ok: false, fn: parsed.name, gasUsed: 30_000n }; }
    const sender = from.toLowerCase();
    const isAuth = sender === owner || (operator !== ZERO_ADDR && sender === operator);
    if (parsed.name === 'invalidateOrders') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const uids = parsed.args[0] as readonly string[];
      if (commit) {
        for (const uid of uids) {
          const key = uid.toLowerCase();
          if ((filledAmounts.get(key) ?? 0n) === 0n) filledAmounts.set(key, MAX_UINT256);
        }
      }
      return { ok: true, fn: 'invalidateOrders', gasUsed: 65_000n };
    }
    if (parsed.name === 'invalidateOrder') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const key = String(parsed.args[0]).toLowerCase();
      if (commit && (filledAmounts.get(key) ?? 0n) === 0n) filledAmounts.set(key, MAX_UINT256);
      return { ok: true, fn: 'invalidateOrder', gasUsed: 55_000n };
    }
    if (parsed.name === 'bumpOrderEpoch') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) orderEpoch += 1n;
      return { ok: true, fn: 'bumpOrderEpoch', gasUsed: 45_000n };
    }
    if (parsed.name === 'emergencyPause') {
      if (!isAuth) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && !paused) { paused = true; orderEpoch += 1n; }
      return { ok: true, fn: 'emergencyPause', gasUsed: 45_000n };
    }
    if (parsed.name === 'advanceProtocolNonce') {
      if (!isAuth || vaultVersion !== 3) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) protocolNonce++;
      return { ok: true, fn: parsed.name, gasUsed: 45_000n };
    }
    if (parsed.name === 'pause') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && !paused) { paused = true; orderEpoch += 1n; }
      return { ok: true, fn: 'pause', gasUsed: 45_000n };
    }
    if (parsed.name === 'unpause') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && paused) { paused = false; orderEpoch += 1n; }
      return { ok: true, fn: 'unpause', gasUsed: 45_000n };
    }
    if (parsed.name === 'setOperator') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const next = String(parsed.args[0]).toLowerCase();
      if (next === owner || next === vaultAddress) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit && next !== operator) { operator = next; orderEpoch += 1n; }
      return { ok: true, fn: 'setOperator', gasUsed: 45_000n };
    }
    if (parsed.name === 'setGuardConfig') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const cfg = parsed.args[0] as readonly [bigint, bigint, bigint, boolean];
      if (commit) {
        const nextGuard = {
          maxBuyPrice: BigInt(cfg[0]),
          minSellPrice: BigInt(cfg[1]),
          maxOrderDuration: Number(cfg[2]),
          allowSellOrders: Boolean(cfg[3]),
        };
        const changed = nextGuard.maxBuyPrice !== guard.maxBuyPrice
          || nextGuard.minSellPrice !== guard.minSellPrice
          || nextGuard.maxOrderDuration !== guard.maxOrderDuration
          || nextGuard.allowSellOrders !== guard.allowSellOrders;
        guard = nextGuard;
        if (changed) orderEpoch += 1n;
      }
      return { ok: true, fn: 'setGuardConfig', gasUsed: 55_000n };
    }
    if (parsed.name === 'approveRelayer') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const token = String(parsed.args[0]).toLowerCase();
      const expected = BigInt(parsed.args[1]);
      const amount = BigInt(parsed.args[2]);
      if (token === APYX_CONTRACTS.usdc.toLowerCase()) {
        if (amount !== 0n && usdcAllow !== expected) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) usdcAllow = amount;
        return { ok: true, fn: 'approveRelayer', gasUsed: 55_000n };
      }
      if (token === APYX_CONTRACTS.apxUsd.toLowerCase()) {
        if (amount !== 0n && apxAllow !== expected) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) apxAllow = amount;
        return { ok: true, fn: 'approveRelayer', gasUsed: 55_000n };
      }
      return { ok: false, fn: parsed.name, gasUsed: 30_000n };
    }
    if (parsed.name === 'revokeRelayerApprovals') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) { usdcAllow = 0n; apxAllow = 0n; }
      return { ok: true, fn: 'revokeRelayerApprovals', gasUsed: 55_000n };
    }
    if (parsed.name === 'transferOwnership') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const next = String(parsed.args[0]).toLowerCase();
      if (next === ZERO_ADDR || next === vaultAddress || next === operator) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) pendingOwner = next;
      return { ok: true, fn: 'transferOwnership', gasUsed: 45_000n };
    }
    if (parsed.name === 'cancelOwnershipTransfer') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) pendingOwner = ZERO_ADDR;
      return { ok: true, fn: 'cancelOwnershipTransfer', gasUsed: 45_000n };
    }
    if (parsed.name === 'acceptOwnership') {
      if (sender !== pendingOwner || pendingOwner === ZERO_ADDR) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) { owner = pendingOwner; pendingOwner = ZERO_ADDR; }
      return { ok: true, fn: 'acceptOwnership', gasUsed: 45_000n };
    }
    if (parsed.name === 'withdrawToken') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const token = String(parsed.args[0]).toLowerCase();
      const amount = BigInt(parsed.args[2]);
      if (token === APYX_CONTRACTS.usdc.toLowerCase()) {
        const cur = usdcBalances.get(vaultAddress) ?? 0n;
        if (cur < amount) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) usdcBalances.set(vaultAddress, cur - amount);
        return { ok: true, fn: 'withdrawToken', gasUsed: 55_000n };
      }
      if (token === APYX_CONTRACTS.apxUsd.toLowerCase()) {
        const cur = apxBalances.get(vaultAddress) ?? 0n;
        if (cur < amount) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
        if (commit) apxBalances.set(vaultAddress, cur - amount);
        return { ok: true, fn: 'withdrawToken', gasUsed: 55_000n };
      }
      return { ok: true, fn: 'withdrawToken', gasUsed: 55_000n };
    }
    if (parsed.name === 'rescueERC20') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const token = String(parsed.args[0]).toLowerCase();
      if (commit) {
        if (token === APYX_CONTRACTS.usdc.toLowerCase()) usdcBalances.set(vaultAddress, 0n);
        if (token === APYX_CONTRACTS.apxUsd.toLowerCase()) apxBalances.set(vaultAddress, 0n);
      }
      return { ok: true, fn: 'rescueERC20', gasUsed: 55_000n };
    }
    if (parsed.name === 'withdrawETH') {
      if (sender !== owner) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      const amount = BigInt(parsed.args[1]);
      const cur = getEthBalance(vaultAddress);
      if (cur < amount) return { ok: false, fn: parsed.name, gasUsed: 30_000n };
      if (commit) setEthBalance(vaultAddress, cur - amount);
      return { ok: true, fn: 'withdrawETH', gasUsed: 45_000n };
    }
    return { ok: false, fn: parsed.name, gasUsed: 30_000n };
  };

  const executeSignedRawTx = async (rawHex: string) => {
    const tx = Transaction.from(rawHex);
    const from = tx.from!.toLowerCase();
    const txHash = tx.hash!.toLowerCase();
    const to = tx.to?.toLowerCase() ?? '';
    const res = to === vaultAddress
      ? runVaultMutation(from, tx.data, true)
      : { ok: false, fn: tx.data.slice(0, 10), gasUsed: 30_000n };
    blockNumber += 1n;
    const bHex = toQty(blockNumber);
    const bHash = `0x${blockNumber.toString(16).padStart(64, '0')}`;
    blocks.set(bHex, {
      number: bHex,
      hash: bHash,
      parentHash: numericBlockHash(blockNumber - 1n),
      transactions: [txHash],
      timestamp: toQty(blockTimestamp),
      baseFeePerGas: '0x3b9aca00',
    });
    receipts.set(txHash, {
      transactionHash: txHash,
      from,
      to: tx.to,
      transactionIndex: '0x0',
      blockNumber: bHex,
      blockHash: bHash,
      status: res.ok ? '0x1' : '0x0',
      gasUsed: toQty(res.gasUsed),
      effectiveGasPrice: '0x59682f00',
    });
    transactions.set(txHash, {
      hash: txHash, from, to: tx.to, nonce: toQty(tx.nonce), input: tx.data, value: toQty(tx.value), chainId: toQty(tx.chainId),
      blockNumber: bHex, blockHash: bHash, transactionIndex: '0x0',
    });
    const nextNonce = tx.nonce + 1;
    nonces.set(from, Math.max(nonces.get(from) ?? 0, nextNonce));
    pendingNonces.set(from, Math.max(pendingNonces.get(from) ?? 0, nextNonce));
    finalizedNonces.set(from, Math.max(finalizedNonces.get(from) ?? 0, nextNonce));
    broadcastVaultCalls.push({ fn: res.fn, txHash, to, value: tx.value });
    return { txHash, ok: res.ok };
  };

  const handleEthCall = (callObj: { from?: string; to: string; data: string }, blockParam?: unknown): string => {
    const to = callObj.to.toLowerCase();
    const data = callObj.data.toLowerCase();
    const sel = data.slice(0, 10);

    if (to === historyAddress) return numericHistoryHash(data, blockParam, blockNumber);
    if (to === '0x0000000000000000000000000000000000000001') {
      const [digest, v, r, s] = abiCoder.decode(['bytes32', 'uint256', 'bytes32', 'bytes32'], data);
      return abiCoder.encode(['address'], [recoverAddress(digest, { r, s, v: Number(v) })]).toLowerCase();
    }
    if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
      return executeMockAggregate3(data, {
        blockNumber,
        blockTimestamp,
        getEthBalance,
        callSub: (subTo, subData) => {
          try {
            return {
              ok: true,
              result: handleEthCall({ from: APYX_CONTRACTS.multicall3, to: subTo, data: subData }, blockParam),
            };
          } catch {
            return { ok: false, result: '0x' };
          }
        },
      });
    }
    if (to === APYX_CONTRACTS.usdc.toLowerCase()) {
      if (sel === ABI_SELECTORS.balanceOf) {
        const [holder] = MOCK_ERC20_IFACE.decodeFunctionData('balanceOf', data) as unknown as [string];
        return abiCoder.encode(['uint256'], [usdcBalances.get(holder.toLowerCase()) ?? 0n]);
      }
      if (sel === ABI_SELECTORS.allowance) {
        const [holder, spender] = MOCK_ERC20_IFACE.decodeFunctionData('allowance', data) as unknown as [string, string];
        const sp = spender.toLowerCase();
        const allow = holder.toLowerCase() !== vaultAddress
          ? 0n
          : sp === COW_CONTRACTS.vaultRelayer.toLowerCase()
            ? usdcAllow
            : sp === KYBER_DSLO_CONTRACTS.protocol.toLowerCase()
              ? kyberUsdcAllow
              : 0n;
        return abiCoder.encode(['uint256'], [allow]);
      }
    }
    if (to === APYX_CONTRACTS.apxUsd.toLowerCase()) {
      if (sel === ABI_SELECTORS.balanceOf) {
        const [holder] = MOCK_ERC20_IFACE.decodeFunctionData('balanceOf', data) as unknown as [string];
        return abiCoder.encode(['uint256'], [apxBalances.get(holder.toLowerCase()) ?? 0n]);
      }
      if (sel === ABI_SELECTORS.allowance) {
        const [holder, spender] = MOCK_ERC20_IFACE.decodeFunctionData('allowance', data) as unknown as [string, string];
        const allow = holder.toLowerCase() === vaultAddress && spender.toLowerCase() === COW_CONTRACTS.vaultRelayer.toLowerCase()
          ? apxAllow : 0n;
        return abiCoder.encode(['uint256'], [allow]);
      }
    }
    if (to === APYX_CONTRACTS.apyUsd.toLowerCase()) {
      if (sel === ABI_SELECTORS.balanceOf) {
        const [holder] = MOCK_ERC20_IFACE.decodeFunctionData('balanceOf', data) as unknown as [string];
        return abiCoder.encode(['uint256'], [apyBalances.get(holder.toLowerCase()) ?? 0n]);
      }
      if (sel === ABI_SELECTORS.allowance) {
        const [holder, spender] = MOCK_ERC20_IFACE.decodeFunctionData('allowance', data) as unknown as [string, string];
        const allow = holder.toLowerCase() === vaultAddress && spender.toLowerCase() === COW_CONTRACTS.vaultRelayer.toLowerCase()
          ? apyAllow : 0n;
        return abiCoder.encode(['uint256'], [allow]);
      }
    }
    if (to === COW_CONTRACTS.settlement.toLowerCase()) {
      const [uid] = MOCK_SETTLEMENT_IFACE.decodeFunctionData('filledAmount', data) as unknown as [string];
      return abiCoder.encode(['uint256'], [filledAmounts.get(uid.toLowerCase()) ?? 0n]);
    }
    if (to === vaultAddress) {
      if (runtimeCodeHex === '0x') return '0x';
      if (sel === encodeGetStateCall()) {
        const caller = (callObj.from ?? '').toLowerCase();
        const isAuth = caller === owner || (operator !== ZERO_ADDR && caller === operator);
        if (!isAuth) throw new RpcError(3, 'execution reverted: NotAuthorized', '0xea8e4eb5');
        return encodeVaultState();
      }
      if (sel === encodeIsValidSignatureCall('0x' + '00'.repeat(32), '0x').slice(0, 10)) {
        const [digest, sigHex] = MOCK_VAULT_IFACE.decodeFunctionData('isValidSignature', data) as unknown as [string, string];
        const magic = validateErc1271(digest, sigHex) ? '0x1626ba7e' : '0xffffffff';
        return abiCoder.encode(['bytes4'], [magic]).toLowerCase();
      }
    }
    throw new RpcError(3, `eth_call reverted: ${to} ${sel}`, undefined);
  };

  const rpc: RpcClient = {
    async request(method: string, params: readonly unknown[]) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_maxPriorityFeePerGas') return '0x59682f00';
      if (method === 'eth_getLogs') {
        return logsForBlock(settlementLogs, params[0] as Parameters<typeof logsForBlock>[1]);
      }
      if (method === 'eth_getBlockByNumber' || method === 'eth_getBlockByHash') {
        const tag = String(params[0]);
        const height = tag === 'latest' ? blockNumber : tag === 'finalized' ? heldFinalizedHeight ?? blockNumber : BigInt(tag);
        if (height > blockNumber || (method === 'eth_getBlockByHash' && numericBlockHash(height) !== tag)) return null;
        const number = toQty(height);
        const txs = (blocks.get(number)?.transactions ?? []) as string[];
        return {
          number, hash: numericBlockHash(height), parentHash: numericBlockHash(height - 1n),
          timestamp: toQty(blockTimestamp - (blockNumber - height) * 12n),
          baseFeePerGas: '0x3b9aca00',
          transactions: params[1] === true ? txs.map(hash => transactions.get(hash)) : txs,
        };
      }
      if (method === 'eth_getBalance') {
        return toQty(getEthBalance(String(params[0])));
      }
      if (method === 'eth_getTransactionCount') {
        const addr = String(params[0]).toLowerCase();
        const tag = String(params[1] ?? 'latest');
        if (tag.startsWith('0x')) {
          let count = 0;
          for (const [height, block] of blocks) {
            if (BigInt(height) > BigInt(tag)) continue;
            for (const hash of block.transactions as string[]) {
              const tx = transactions.get(hash);
              if (tx?.from === addr) count = Math.max(count, Number(tx.nonce) + 1);
            }
          }
          return toQty(count);
        }
        return toQty(
          tag === 'finalized'
            ? (finalizedNonces.get(addr) ?? 0)
            : tag === 'pending'
              ? (pendingNonces.get(addr) ?? nonces.get(addr) ?? 0)
              : (nonces.get(addr) ?? 0),
        );
      }
      if (method === 'eth_getCode') {
        if (codeError) throw codeError;
        const target = String(params[0]).toLowerCase();
        return target === vaultAddress ? runtimeCodeHex : '0x';
      }
      if (method === 'eth_call') {
        return handleEthCall(params[0] as { from?: string; to: string; data: string }, params[1]);
      }
      if (method === 'eth_estimateGas') {
        const callObj = params[0] as { from?: string; to?: string; data: string };
        const from = (callObj.from ?? owner).toLowerCase();
        if (getEthBalance(from) <= 0n) throw new Error('insufficient funds for gas');
        const to = (callObj.to ?? '').toLowerCase();
        const res = to === vaultAddress
          ? runVaultMutation(from, callObj.data, false)
          : { ok: false, fn: '', gasUsed: 0n };
        if (!res.ok) throw new RpcError(3, 'eth_estimateGas reverted', undefined);
        return toQty(res.gasUsed + 40_000n);
      }
      if (method === 'eth_getTransactionReceipt') {
        return receipts.get(String(params[0]).toLowerCase()) ?? null;
      }
      if (method === 'eth_getTransactionByHash') {
        const hashLower = String(params[0]).toLowerCase();
        if (transactions.has(hashLower)) return transactions.get(hashLower);
        if (pendingTxs.some(p => Transaction.from(p.rawHex).hash!.toLowerCase() === hashLower)) {
          return { hash: hashLower };
        }
        return null;
      }
      if (method === 'eth_sendRawTransaction') {
        const rawHex = String(params[0]);
        const tx = Transaction.from(rawHex);
        const from = tx.from!.toLowerCase();
        if (getEthBalance(from) < tx.gasLimit * (tx.maxFeePerGas ?? 0n)) {
          throw new Error('insufficient funds for gas * price + value');
        }
        const txHash = tx.hash!.toLowerCase();
        if (deferReceipts) {
          pendingNonces.set(from, Math.max(pendingNonces.get(from) ?? 0, tx.nonce + 1));
          pendingTxs.push({ rawHex });
          const parsed = MOCK_VAULT_IFACE.parseTransaction({ data: tx.data });
          broadcastVaultCalls.push({ fn: parsed?.name ?? tx.data.slice(0, 10), txHash, to: tx.to?.toLowerCase() ?? '', value: tx.value });
          return txHash;
        }
        await executeSignedRawTx(rawHex);
        return txHash;
      }
      throw new Error(`unexpected rpc method: ${method}`);
    },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      const out: RpcOutcome[] = [];
      for (const c of calls) {
        try {
          out.push({ ok: true, result: await this.request(c.method, c.params) });
        } catch (err) {
          if (err instanceof RpcError) {
            out.push({ ok: false, error: err });
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            out.push({ ok: false, error: new RpcError(-32000, msg, undefined) });
          }
        }
      }
      return out;
    },
  };

  return {
    rpc,
    vaultAddress,
    binding: {
      mode: 'vault' as const,
      expectedOwner: owner0,
      vaultAddress,
      expectedCodeHash,
      domainName,
      domainVersion,
    },
    ownerAddr: owner0,
    operatorAddr: operator,
    expectedCodeHash,
    domainName,
    domainVersion,
    broadcastVaultCalls,
    revertNextExecution(name: 'bumpOrderEpoch' | 'invalidateOrders') { revertExecution = name; },
    setDeferReceipts(v: boolean) { deferReceipts = v; },
    holdFinality(hold: boolean) { heldFinalizedHeight = hold ? blockNumber : null; },
    setMockCodeHex(hex: string) { runtimeCodeHex = hex.toLowerCase(); },
    setVaultRuntime(hex: string) { runtimeCodeHex = hex.toLowerCase(); },
    setCodeError(err: Error | null) { codeError = err; },
    setGuardConfig(next: VaultGuardConfig) { guard = { ...next }; },
    setOrderEpoch(next: bigint) { orderEpoch = next; },
    async minePending() {
      const batch = pendingTxs.splice(0, pendingTxs.length);
      // 模拟真实以太坊内存池：同一 (from, nonce) 仅最高 maxFeePerGas（同价取后者）胜出入块，落选 RBF 交易不生成回执
      const winnerByKey = new Map<string, { rawHex: string; fee: bigint; nonce: number }>();
      for (const item of batch) {
        const parsed = Transaction.from(item.rawHex);
        const key = `${parsed.from!.toLowerCase()}:${parsed.nonce}`;
        const fee = parsed.maxFeePerGas ?? 0n;
        const prev = winnerByKey.get(key);
        if (!prev || fee >= prev.fee) {
          winnerByKey.set(key, { rawHex: item.rawHex, fee, nonce: parsed.nonce });
        }
      }
      const winners = [...winnerByKey.values()].sort((a, b) => a.nonce - b.nonce);
      for (const item of winners) await executeSignedRawTx(item.rawHex);
    },
    setTimestamp(sec: number) { blockTimestamp = BigInt(sec); },
    advanceBlock() { blockNumber++; },
    async updateOracleCr(_cr1e8: bigint, sec = Number(blockTimestamp)) { blockTimestamp = BigInt(sec); },
    async setOperatorEthWei(wei: bigint) { setEthBalance(options.operatorAddr, wei); },
    async settle(order: SyntheticCowOrder, bought = order.buyAmount) {
      const digest = hexOf(computeCowOrderDigest(hashCowOrderStruct({
        sellToken: order.sellToken,
        buyToken: order.buyToken,
        receiver: order.receiver ?? vaultAddress,
        sellAmount: BigInt(order.sellAmount),
        buyAmount: BigInt(order.buyAmount),
        validTo: order.validTo,
        appDataHash: order.appDataHash ?? COW_DEFAULT_APP_DATA_HASH,
      })));
      assert.ok(validateErc1271(digest, order.signature), '离线 Vault 结算验签失败');
      const uid = order.uid.toLowerCase();
      assert.equal(filledAmounts.get(uid) ?? 0n, 0n, '订单已成交或已作废');
      const sellRaw = BigInt(order.sellAmount);
      const buyRaw = BigInt(bought);
      if (order.sellToken.toLowerCase() === APYX_CONTRACTS.usdc.toLowerCase()) {
        assert.ok((usdcBalances.get(vaultAddress) ?? 0n) >= sellRaw && usdcAllow >= sellRaw, 'USDC 余额或授权不足');
        usdcBalances.set(vaultAddress, (usdcBalances.get(vaultAddress) ?? 0n) - sellRaw);
        usdcAllow -= sellRaw;
        apxBalances.set(vaultAddress, (apxBalances.get(vaultAddress) ?? 0n) + buyRaw);
      } else {
        assert.ok((apxBalances.get(vaultAddress) ?? 0n) >= sellRaw && apxAllow >= sellRaw, 'apxUSD 余额或授权不足');
        apxBalances.set(vaultAddress, (apxBalances.get(vaultAddress) ?? 0n) - sellRaw);
        apxAllow -= sellRaw;
        usdcBalances.set(vaultAddress, (usdcBalances.get(vaultAddress) ?? 0n) + buyRaw);
      }
      filledAmounts.set(uid, sellRaw);
      fillCowReport(order, bought);
      settlementLogs.push(tradeLog(order, toQty(blockNumber), numericBlockHash(blockNumber)));
    },
    async mintApxToVault(amountRaw: bigint) {
      apxBalances.set(vaultAddress, (apxBalances.get(vaultAddress) ?? 0n) + amountRaw);
    },
    async setVaultOperator(op: string) {
      const next = op.toLowerCase();
      if (next !== operator) { operator = next; orderEpoch += 1n; }
    },
    async bumpOrderEpoch() {
      orderEpoch += 1n;
    },
    async pauseVault() {
      if (!paused) { paused = true; orderEpoch += 1n; }
    },
    async applyOwnerCall(data: string, sender = owner) {
      const result = runVaultMutation(sender, data, true);
      assert.ok(result.ok, `Owner 调用 ${result.fn} 应执行成功`);
    },
    async verifyOrderOnVault(order: {
      sellToken: string; buyToken: string; receiver: string; sellAmount: bigint; buyAmount: bigint; validTo: number; signature: string;
    }, _nowSecForUid: number): Promise<boolean> {
      const digest = hexOf(computeCowOrderDigest(hashCowOrderStruct({
        sellToken: order.sellToken,
        buyToken: order.buyToken,
        receiver: order.receiver,
        sellAmount: order.sellAmount,
        buyAmount: order.buyAmount,
        validTo: order.validTo,
        appDataHash: COW_DEFAULT_APP_DATA_HASH,
      })));
      return validateErc1271(digest, order.signature);
    },
    async getVaultStateView() {
      return decodeVaultState(encodeVaultState());
    },
  };
}

/** 改写 Multicall3.aggregate3 返回中的区块号 / USDC 余额 / USDC 授权（兼容 v0.196.3 合并钱包读取）。 */
export function patchMulticall3WalletReply(
  rawHex: string,
  patch: { blockDelta?: bigint; blockNumber?: bigint; usdcBalRaw?: bigint; usdcAllowRaw?: bigint },
): string {
  const coder = AbiCoder.defaultAbiCoder();
  const decoded = coder.decode(['tuple(bool success, bytes returnData)[]'], rawHex);
  const rows = decoded[0] as unknown as Array<{ success: boolean; returnData: string }>;
  const next = rows.map((row, idx) => {
    if (!row.success) return [row.success, row.returnData] as const;
    if (idx === 0 && (patch.blockNumber !== undefined || patch.blockDelta !== undefined)) {
      const curBlock = coder.decode(['uint256'], row.returnData)[0] as bigint;
      const patched = patch.blockNumber !== undefined
        ? patch.blockNumber
        : (curBlock + patch.blockDelta! >= 0n ? curBlock + patch.blockDelta! : 0n);
      return [true, coder.encode(['uint256'], [patched])] as const;
    }
    if (idx === 3 && patch.usdcBalRaw !== undefined) {
      return [true, coder.encode(['uint256'], [patch.usdcBalRaw])] as const;
    }
    if (idx === 5 && patch.usdcAllowRaw !== undefined) {
      return [true, coder.encode(['uint256'], [patch.usdcAllowRaw])] as const;
    }
    return [row.success, row.returnData] as const;
  });
  return coder.encode(['tuple(bool success, bytes returnData)[]'], [next]);
}

export function isMulticall3WalletCall(call: RpcCall): boolean {
  if (call.method !== 'eth_call') return false;
  const req = call.params[0] as { to?: string } | undefined;
  return req?.to?.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase();
}

export function seedExecKyberOrder(store: ApyxExecStore, vault: string, n: number, now: number, overrides: Partial<ApyxKyberOrderRecord> = {}) {
  const orderHash = numericBlockHash(n);
  store.insertKyberOrder({
    orderHash, mode: 'live', walletMode: 'vault', vaultAddress: vault, operatorAddress: TEST_ADDR,
    baseAsset: 'apxUSD', side: 'buy', tierIndex: 0, positionId: null, owner: vault, binanceAccountKey: TEST_BINANCE_KEY,
    makerAsset: APYX_CONTRACTS.usdc, takerAsset: APYX_CONTRACTS.apxUsd, makingAmountRaw: '100', takingAmountRaw: '110',
    filledMakingRaw: '0', filledTakingRaw: '0', accountedTakingRaw: '0', feeBps: 0, feeConfig: '0', salt: String(n),
    predicateHex: '0x', orderJson: '{}', limitPriceUsd: 0.9, anchorCrAtCreate: 1, entryVaultRate: null, discountPct: 10,
    expiredAt: Math.floor(now / 1000) + 300, protocolNonce: '0', status: 'open', createdAt: now, updatedAt: now,
    cancelRequestedAt: null, error: null, ...overrides,
  });
  return orderHash;
}
