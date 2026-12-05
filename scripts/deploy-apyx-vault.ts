// ApyxCowVault 离线部署与 Owner 运维脚本（docs/apyx.md）。
// 安全红线：本脚本仅生成离线交易载荷或执行只读链上核验，绝不读取私钥、绝不签名、绝不广播任何交易。
// 用法：
//   node scripts/deploy-apyx-vault.ts --encode-deploy --owner 0x... --operator 0x... [--min-buy-discount-bps 800 ...]
//   node scripts/deploy-apyx-vault.ts --encode-owner-call --action approveRelayer --vault 0x... --token USDC --amount 10000
//   node scripts/deploy-apyx-vault.ts --inspect --vault 0x... [--rpc https://...]
import { parseArgs } from 'node:util';
import { isAddress, lower, quantity } from '../src/mev/codec.ts';
import { unwrap, type RpcClient } from '../src/mev/rpc.ts';
import { ABI_SELECTORS, decodeRoundData, decodeUint256, encodeAddress, encodeCall } from '../src/apyx/abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  COW_CONTRACTS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  resolveEthRpcUrls,
  rpcEndpointLabel,
  validEthRpcUrl,
} from '../src/apyx/contracts.ts';
import { VAULT_ABI, VAULT_RUNTIME_CODE, VAULT_SOURCE_SHA256 } from '../src/apyx/vault-artifact.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  decodeVaultState,
  encodeGetVaultStateCall,
  encodeVaultDeploymentData,
  type VaultGuardConfig,
} from '../src/apyx/vault-deploy.ts';
import { buildVaultOwnerCalldata, createEthMainnetRpc, formatRawUnits } from '../src/apyx/wallet.ts';

export const OFFLINE_ONLY_NOTICE =
  '本脚本仅生成离线交易载荷或执行只读链上核验，绝不读取私钥、绝不签名或广播交易。';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const RELAYER_LOWER = lower(COW_CONTRACTS.vaultRelayer);
const CR_ORACLE_LOWER = lower(APYX_CONTRACTS.crOracle);

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function parseBigIntOption(raw: string | undefined, fallback: bigint, label: string): bigint {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new TypeError(`${label} 须为非负整数`);
  return BigInt(trimmed);
}

function parseIntOption(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new TypeError(`${label} 须为非负整数`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} 超出安全整数范围`);
  return n;
}

function parseBoolOption(raw: string | undefined, fallback: boolean, label: string): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new TypeError(`${label} 须为 true 或 false`);
}

function parseGuardConfigFromCli(values: Record<string, string | boolean | undefined>): VaultGuardConfig {
  let base: Record<string, unknown> = {};
  if (typeof values['guard-config'] === 'string' && values['guard-config'].trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(values['guard-config']);
    } catch {
      throw new TypeError('--guard-config 不是有效的 JSON 对象');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError('--guard-config 须为 JSON 对象');
    }
    base = parsed as Record<string, unknown>;
  }
  const strOr = (flag: string, key: string): string | undefined => {
    const cliVal = values[flag];
    if (typeof cliVal === 'string') return cliVal;
    const jsonVal = base[key];
    if (jsonVal === undefined) return undefined;
    return String(jsonVal);
  };
  return {
    minOracleCr: parseBigIntOption(strOr('min-oracle-cr', 'minOracleCr'), DEFAULT_VAULT_GUARD_CONFIG.minOracleCr, 'minOracleCr'),
    maxOracleCr: parseBigIntOption(strOr('max-oracle-cr', 'maxOracleCr'), DEFAULT_VAULT_GUARD_CONFIG.maxOracleCr, 'maxOracleCr'),
    maxOracleStaleSec: parseIntOption(strOr('max-oracle-stale-sec', 'maxOracleStaleSec'), DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec, 'maxOracleStaleSec'),
    ownerMaxBuyPrice: parseBigIntOption(strOr('owner-max-buy-price', 'ownerMaxBuyPrice'), DEFAULT_VAULT_GUARD_CONFIG.ownerMaxBuyPrice, 'ownerMaxBuyPrice'),
    minBuyDiscountBps: parseIntOption(strOr('min-buy-discount-bps', 'minBuyDiscountBps'), DEFAULT_VAULT_GUARD_CONFIG.minBuyDiscountBps, 'minBuyDiscountBps'),
    maxOrderDuration: parseIntOption(strOr('max-order-duration', 'maxOrderDuration'), DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration, 'maxOrderDuration'),
    allowSellOrders: parseBoolOption(strOr('allow-sell-orders', 'allowSellOrders'), DEFAULT_VAULT_GUARD_CONFIG.allowSellOrders, 'allowSellOrders'),
    ownerMinSellPrice: parseBigIntOption(strOr('owner-min-sell-price', 'ownerMinSellPrice'), DEFAULT_VAULT_GUARD_CONFIG.ownerMinSellPrice, 'ownerMinSellPrice'),
    minSellCrRatioBps: parseIntOption(strOr('min-sell-cr-ratio-bps', 'minSellCrRatioBps'), DEFAULT_VAULT_GUARD_CONFIG.minSellCrRatioBps, 'minSellCrRatioBps'),
  };
}

export interface VaultDeployPayload {
  notice: string;
  chainId: number;
  to: null;
  value: '0';
  data: string;
  sourceSha256: string;
  guardConfig: VaultGuardConfig;
  abi: typeof VAULT_ABI;
}

export interface VaultOwnerCallPayload {
  notice: string;
  chainId: number;
  action: string;
  to: string | null;
  value: '0';
  data: string;
  method: string;
  description: string;
  warnings: string[];
}

export interface VaultInspectReport {
  notice: string;
  endpointLabel: string;
  chainId: number;
  blockNumber: number;
  blockTimestampSec: number;
  vaultAddress: string;
  codeVerified: boolean;
  codeHashMismatch: boolean;
  codeBytes: number;
  expectedSourceSha256: string;
  state: ReturnType<typeof decodeVaultState> | null;
  balances: {
    ethWei: string;
    eth: string;
    usdcRaw: string;
    usdc: string;
    apxUsdRaw: string;
    apxUsd: string;
  };
  relayerAllowances: {
    spender: string;
    usdcRaw: string;
    usdc: string;
    apxUsdRaw: string;
    apxUsd: string;
  };
  oracle: {
    address: string;
    crRaw: string | null;
    cr: string | null;
    updatedAtSec: number | null;
    valid: boolean;
  };
  warnings: string[];
}

export async function inspectVaultOnchain(
  rpc: RpcClient,
  vaultAddress: string,
  endpointLabel = 'rpc',
): Promise<VaultInspectReport> {
  if (!isAddress(vaultAddress) || lower(vaultAddress) === ZERO_ADDRESS) {
    throw new TypeError('--vault 须为非零 40 位十六进制以太坊地址');
  }
  const vault = lower(vaultAddress);
  const balCall = encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(vault)]);
  const allowCall = encodeCall(ABI_SELECTORS.allowance, [encodeAddress(vault), encodeAddress(RELAYER_LOWER)]);
  const stateCall = encodeGetVaultStateCall();
  const crCall = encodeCall(ABI_SELECTORS.latestRoundData);

  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getCode', params: [vault, 'latest'] },
    { method: 'eth_getBalance', params: [vault, 'latest'] },
    { method: 'eth_call', params: [{ to: USDC_LOWER, data: balCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: APX_LOWER, data: balCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: USDC_LOWER, data: allowCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: APX_LOWER, data: allowCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: vault, data: stateCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: CR_ORACLE_LOWER, data: crCall }, 'latest'] },
  ]);

  const core = unwrap(replies.slice(0, 8));
  const chainId = quantity(core[0]);
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链号为 ${chainId.toString()}，非以太坊主网（1），已拒绝采信`);
  }
  const block = core[1] as { number?: unknown; timestamp?: unknown } | null;
  if (!block || typeof block !== 'object') throw new Error('eth_getBlockByNumber 返回空区块');
  const blockNumber = Number(quantity(block.number));
  const blockTimestampSec = Number(quantity(block.timestamp));

  const codeHex = typeof core[2] === 'string' ? lower(core[2]) : '';
  if (!/^0x([0-9a-f]{2})*$/.test(codeHex)) {
    throw new Error('eth_getCode 返回格式无效');
  }
  const codeBytes = (codeHex.length - 2) / 2;
  const warnings: string[] = [];
  let codeVerified = false;
  let codeHashMismatch = false;
  if (codeBytes === 0) {
    warnings.push('目标地址上尚未部署合约代码（eth_getCode 为空）');
  } else if (codeHex !== lower(VAULT_RUNTIME_CODE)) {
    codeHashMismatch = true;
    warnings.push('链上合约运行时字节码与当前 ApyxCowVault 编译产物不一致');
  } else {
    codeVerified = true;
  }

  const ethWei = quantity(core[3]);
  const decodeUint = (val: unknown, label: string): bigint => {
    if (typeof val !== 'string' || !/^0x[0-9a-fA-F]{64,}$/.test(val)) {
      throw new Error(`${label} 返回 ABI 数据无效`);
    }
    return decodeUint256(val, 0);
  };
  const usdcRaw = decodeUint(core[4], 'USDC.balanceOf');
  const apxRaw = decodeUint(core[5], 'apxUSD.balanceOf');
  const usdcAllowRaw = decodeUint(core[6], 'USDC.allowance');
  const apxAllowRaw = decodeUint(core[7], 'apxUSD.allowance');

  let state: ReturnType<typeof decodeVaultState> | null = null;
  const stateReply = replies[8]!;
  if (stateReply.ok && typeof stateReply.result === 'string' && /^0x[0-9a-fA-F]{64,}$/.test(stateReply.result)) {
    try {
      state = decodeVaultState(stateReply.result);
    } catch (error) {
      warnings.push(`getVaultState 解码失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
  } else if (codeBytes > 0) {
    warnings.push('读取 getVaultState() 失败');
  }

  if (state) {
    if (state.paused) warnings.push('金库当前处于 paused 暂停状态');
    if (state.operator === ZERO_ADDRESS) warnings.push('金库尚未配置 operator 热钱包（operator 为零地址）');
    if (state.owner === state.operator) warnings.push('危险：owner 与 operator 地址重合');
  }

  let crRaw: string | null = null;
  let cr: string | null = null;
  let updatedAtSec: number | null = null;
  let oracleValid = false;
  const crReply = replies[9]!;
  if (crReply.ok && typeof crReply.result === 'string' && /^0x[0-9a-fA-F]{320,}$/.test(crReply.result)) {
    try {
      const rd = decodeRoundData(crReply.result);
      crRaw = rd.answer > 0n ? rd.answer.toString() : null;
      cr = rd.answer > 0n ? formatRawUnits(rd.answer, APYX_DECIMALS.oracle, 8) : null;
      updatedAtSec = rd.updatedAt > 0n ? Number(rd.updatedAt) : null;
      const roundOk = rd.roundId > 0n
        && rd.answeredInRound >= rd.roundId
        && rd.answer > 0n
        && rd.updatedAt > 0n
        && rd.updatedAt <= BigInt(blockTimestampSec);
      if (!roundOk) {
        warnings.push('Chainlink Capped CR 轮次数据无效');
      } else if (state) {
        const ageSec = BigInt(blockTimestampSec) - rd.updatedAt;
        if (ageSec > BigInt(state.maxOracleStaleSec)) {
          warnings.push(`Chainlink Capped CR 已陈旧 ${ageSec.toString()} 秒，超过合约上限 ${state.maxOracleStaleSec} 秒`);
        } else if (rd.answer < state.minOracleCr || rd.answer > state.maxOracleCr) {
          warnings.push(
            `Chainlink Capped CR（${rd.answer.toString()}）超出合约护栏区间 [${state.minOracleCr.toString()}, ${state.maxOracleCr.toString()}]`,
          );
        } else {
          oracleValid = true;
        }
      } else {
        warnings.push('未获取金库护栏配置，无法确认预言机是否满足合约阈值');
      }
    } catch {
      oracleValid = false;
      warnings.push('Chainlink Capped CR 返回解码失败');
    }
  } else {
    warnings.push('读取 Chainlink Capped CR 预言机失败');
  }

  return {
    notice: OFFLINE_ONLY_NOTICE,
    endpointLabel,
    chainId: Number(chainId),
    blockNumber,
    blockTimestampSec,
    vaultAddress: vault,
    codeVerified,
    codeHashMismatch,
    codeBytes,
    expectedSourceSha256: VAULT_SOURCE_SHA256,
    state,
    balances: {
      ethWei: ethWei.toString(),
      eth: formatRawUnits(ethWei, 18, 6),
      usdcRaw: usdcRaw.toString(),
      usdc: formatRawUnits(usdcRaw, APYX_DECIMALS.usdc, 4),
      apxUsdRaw: apxRaw.toString(),
      apxUsd: formatRawUnits(apxRaw, APYX_DECIMALS.apxUsd, 4),
    },
    relayerAllowances: {
      spender: RELAYER_LOWER,
      usdcRaw: usdcAllowRaw.toString(),
      usdc: formatRawUnits(usdcAllowRaw, APYX_DECIMALS.usdc, 4),
      apxUsdRaw: apxAllowRaw.toString(),
      apxUsd: formatRawUnits(apxAllowRaw, APYX_DECIMALS.apxUsd, 4),
    },
    oracle: {
      address: CR_ORACLE_LOWER,
      crRaw,
      cr,
      updatedAtSec,
      valid: oracleValid,
    },
    warnings,
  };
}

export async function runCli(argv: readonly string[]): Promise<string> {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'encode-deploy': { type: 'boolean' },
      'encode-owner-call': { type: 'boolean' },
      inspect: { type: 'boolean' },
      owner: { type: 'string' },
      operator: { type: 'string' },
      vault: { type: 'string' },
      action: { type: 'string' },
      token: { type: 'string' },
      amount: { type: 'string' },
      'new-operator': { type: 'string' },
      'new-owner': { type: 'string' },
      'token-address': { type: 'string' },
      to: { type: 'string' },
      'amount-raw': { type: 'string' },
      'amount-wei': { type: 'string' },
      'order-uids': { type: 'string' },
      'guard-config': { type: 'string' },
      'min-oracle-cr': { type: 'string' },
      'max-oracle-cr': { type: 'string' },
      'max-oracle-stale-sec': { type: 'string' },
      'owner-max-buy-price': { type: 'string' },
      'min-buy-discount-bps': { type: 'string' },
      'max-order-duration': { type: 'string' },
      'allow-sell-orders': { type: 'string' },
      'owner-min-sell-price': { type: 'string' },
      'min-sell-cr-ratio-bps': { type: 'string' },
      rpc: { type: 'string' },
    },
  });

  if (values.help) {
    return [
      OFFLINE_ONLY_NOTICE,
      '用法：',
      '  1) 生成离线部署交易：',
      '     node scripts/deploy-apyx-vault.ts --encode-deploy --owner 0x... --operator 0x... [--min-buy-discount-bps 800 ...]',
      '  2) 生成 Owner/Safe 管理 calldata：',
      '     node scripts/deploy-apyx-vault.ts --encode-owner-call --action <action> --vault 0x... [参数]',
      '     支持 action：deploy / approveRelayer / revokeRelayerApprovals / pause / unpause / emergencyPause /',
      '                  bumpOrderEpoch / setOperator / setGuardConfig / invalidateCowOrders /',
      '                  transferOwnership / cancelOwnershipTransfer / acceptOwnership / withdrawToken / rescueERC20 / withdrawETH',
      '  3) 只读链上核验金库字节码与状态：',
      '     node scripts/deploy-apyx-vault.ts --inspect --vault 0x... [--rpc https://...]',
    ].join('\n');
  }

  const modeCount = [values['encode-deploy'], values['encode-owner-call'], values.inspect].filter(Boolean).length;
  if (modeCount !== 1) {
    throw new TypeError('必须且只能指定一种模式：--encode-deploy / --encode-owner-call / --inspect（加 --help 查看用法）');
  }

  if (values['encode-deploy']) {
    if (!values.owner || !values.operator) {
      throw new TypeError('--encode-deploy 需要 --owner 0x... 与 --operator 0x...');
    }
    const guardConfig = parseGuardConfigFromCli(values);
    const data = encodeVaultDeploymentData(values.owner, values.operator, guardConfig);
    const payload: VaultDeployPayload = {
      notice: OFFLINE_ONLY_NOTICE,
      chainId: Number(ETH_MAINNET_CHAIN_ID),
      to: null,
      value: '0',
      data,
      sourceSha256: VAULT_SOURCE_SHA256,
      guardConfig,
      abi: VAULT_ABI,
    };
    return JSON.stringify(payload, jsonReplacer, 2);
  }

  if (values['encode-owner-call']) {
    if (!values.action) {
      throw new TypeError('--encode-owner-call 需要 --action <action>');
    }
    const action = values.action.trim();
    const hasGuardFlags = Boolean(
      values['guard-config'] ||
      values['min-oracle-cr'] ||
      values['max-oracle-cr'] ||
      values['max-oracle-stale-sec'] ||
      values['owner-max-buy-price'] ||
      values['min-buy-discount-bps'] ||
      values['max-order-duration'] ||
      values['allow-sell-orders'] ||
      values['owner-min-sell-price'] ||
      values['min-sell-cr-ratio-bps'],
    );
    const guardCfg = hasGuardFlags ? parseGuardConfigFromCli(values) : undefined;
    const orderUids = values['order-uids']
      ? values['order-uids'].split(',').map(s => s.trim()).filter(Boolean)
      : undefined;

    const reply = buildVaultOwnerCalldata({
      action,
      ...(values.vault ? { vaultAddress: values.vault } : {}),
      ...(values.owner ? { owner: values.owner } : {}),
      ...(values.operator ? { operator: values.operator } : {}),
      ...(values.token ? { token: values.token } : {}),
      ...(values.amount ? { amount: values.amount } : {}),
      ...(values['new-operator'] ? { newOperator: values['new-operator'] } : {}),
      ...(values['new-owner'] ? { newOwner: values['new-owner'] } : {}),
      ...(values['token-address'] ? { tokenAddress: values['token-address'] } : {}),
      ...(values.to ? { to: values.to } : {}),
      ...(values['amount-raw'] ? { amountRaw: values['amount-raw'] } : {}),
      ...(values['amount-wei'] ? { amountWei: values['amount-wei'] } : {}),
      ...(orderUids ? { orderUids } : {}),
      ...(guardCfg ? {
        guardConfig: {
          minOracleCrRaw: guardCfg.minOracleCr.toString(),
          maxOracleCrRaw: guardCfg.maxOracleCr.toString(),
          maxOracleStaleSec: guardCfg.maxOracleStaleSec,
          ownerMaxBuyPriceRaw: guardCfg.ownerMaxBuyPrice.toString(),
          minBuyDiscountBps: guardCfg.minBuyDiscountBps,
          maxOrderDuration: guardCfg.maxOrderDuration,
          allowSellOrders: guardCfg.allowSellOrders,
          ownerMinSellPriceRaw: guardCfg.ownerMinSellPrice.toString(),
          minSellCrRatioBps: guardCfg.minSellCrRatioBps,
        },
      } : {}),
    });

    const payload: VaultOwnerCallPayload = {
      notice: OFFLINE_ONLY_NOTICE,
      chainId: Number(ETH_MAINNET_CHAIN_ID),
      action: reply.action,
      to: reply.to,
      value: reply.value,
      data: reply.data,
      method: reply.method,
      description: reply.description,
      warnings: reply.warnings,
    };
    return JSON.stringify(payload, jsonReplacer, 2);
  }

  // --inspect（只读核验）
  if (!values.vault) {
    throw new TypeError('--inspect 需要 --vault 0x...');
  }
  const rpcCandidates: Array<{ url: string; label: string }> = [];
  if (values.rpc !== undefined) {
    if (!validEthRpcUrl(values.rpc.trim())) {
      throw new TypeError('--rpc 须为 https://（或本机/内网自建节点 http://），且不可含账号密码');
    }
    const cleanUrl = values.rpc.trim();
    rpcCandidates.push({ url: cleanUrl, label: rpcEndpointLabel(cleanUrl, true) });
  } else {
    const { urls, customUrl } = resolveEthRpcUrls();
    for (const url of urls.length ? urls : [...DEFAULT_ETH_RPC_URLS]) {
      rpcCandidates.push({ url, label: rpcEndpointLabel(url, Boolean(customUrl && url === customUrl)) });
    }
  }

  let lastError: unknown = null;
  for (const candidate of rpcCandidates) {
    try {
      const rpc = createEthMainnetRpc(candidate.url);
      const report = await inspectVaultOnchain(rpc, values.vault, candidate.label);
      return JSON.stringify(report, jsonReplacer, 2);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`只读 RPC 核验失败：${lastError instanceof Error ? lastError.message : '全部节点不可用'}`);
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then(output => {
      process.stdout.write(`${output}\n`);
    })
    .catch(error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
