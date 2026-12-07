// 以太坊主网 MEV 执行合约 V2 的部署数据（docs/mev.md）：只做编码，不联网、不接触任何私钥。
// 冷钱包离线部署：
//   node src/mev/deploy-data.ts --owner <利润收款地址，冷钱包> --operator <热钱包地址>
// 输出的 data 作为一笔 to 为空、value 为 0 的交易发到以太坊主网（链号 1），例如：
//   cast send --rpc-url <主网节点> --ledger --create <data>
import { parseArgs } from 'node:util';
import {
  APPROVED_POOLS,
  BALANCER_V2_VAULT,
  ETH_CHAIN_ID,
  FACTORIES,
  MORPHO_BLUE,
  UNISWAP_V4_POOL_MANAGER,
  WETH,
} from './chain.ts';
import { abiEncode, isAddress, lower, type Hex } from './codec.ts';
import { EXECUTOR_CREATION_CODE, EXECUTOR_IMMUTABLE_OFFSETS, EXECUTOR_RUNTIME_CODE, EXECUTOR_SOURCE_SHA256 } from './executor-artifact.ts';

export interface DeployOverrides {
  weth?: string;
  morpho?: string;
  balancerVault?: string;
  poolManager?: string;
}

/** 部署后的预期运行时字节码：在五个不可变量偏移处填入实际地址。 */
export function expectedRuntimeCode(owner: string, overrides: DeployOverrides = {}): string {
  const values: Record<'owner' | 'weth' | 'morpho' | 'balancerVault' | 'poolManager', string> = {
    owner: lower(owner),
    weth: lower(overrides.weth ?? WETH),
    morpho: lower(overrides.morpho ?? MORPHO_BLUE),
    balancerVault: lower(overrides.balancerVault ?? BALANCER_V2_VAULT),
    poolManager: lower(overrides.poolManager ?? UNISWAP_V4_POOL_MANAGER),
  };
  let code = EXECUTOR_RUNTIME_CODE.slice(2);
  for (const [key, addr] of Object.entries(values) as [keyof typeof values, string][]) {
    const padded = addr.slice(2).padStart(64, '0');
    for (const offset of EXECUTOR_IMMUTABLE_OFFSETS[key]) {
      code = code.slice(0, offset * 2) + padded + code.slice(offset * 2 + 64);
    }
  }
  return '0x' + code;
}

/** 构造参数：(owner, operator, weth, morpho, balancerVault, poolManager, factories, kinds, fees, approvedPools, approvedKinds)。 */
export function deploymentData(owner: string, operator: string, overrides: DeployOverrides = {}): Hex {
  if (!isAddress(owner) || !isAddress(operator)) throw new TypeError('owner 与 operator 须为 0x 开头的 40 位十六进制地址');
  if (lower(owner) === lower(operator)) throw new TypeError('owner 与 operator 不能是同一个地址：owner 用冷钱包，operator 是专用热钱包');
  if (/^0x0{40}$/.test(owner)) throw new TypeError('owner 不能是零地址');
  const weth = lower(overrides.weth ?? WETH);
  const morpho = lower(overrides.morpho ?? MORPHO_BLUE);
  const balancerVault = lower(overrides.balancerVault ?? BALANCER_V2_VAULT);
  const poolManager = lower(overrides.poolManager ?? UNISWAP_V4_POOL_MANAGER);
  const args = abiEncode(
    [
      'address', 'address', 'address', 'address', 'address', 'address',
      { array: 'address' }, { array: 'uint' }, { array: 'uint' },
      { array: 'address' }, { array: 'uint' },
    ],
    [
      lower(owner),
      lower(operator),
      weth,
      morpho,
      balancerVault,
      poolManager,
      FACTORIES.map(f => f.address),
      FACTORIES.map(f => BigInt(f.kind)),
      FACTORIES.map(f => BigInt(f.feeBps)),
      APPROVED_POOLS.map(p => p.address),
      APPROVED_POOLS.map(p => BigInt(p.kind)),
    ],
  );
  return EXECUTOR_CREATION_CODE + args.slice(2);
}

function main(): void {
  const { values } = parseArgs({ options: { owner: { type: 'string' }, operator: { type: 'string' } } });
  if (values.owner === undefined || values.operator === undefined) {
    throw new TypeError('用法：node src/mev/deploy-data.ts --owner <冷钱包地址> --operator <热钱包地址>');
  }
  const data = deploymentData(values.owner, values.operator);
  process.stderr.write([
    `链：以太坊主网（链号 ${ETH_CHAIN_ID}）；to 留空，value 为 0`,
    `owner（利润收款，冷钱包）：${lower(values.owner)}`,
    `operator（热钱包，仅可调用 execute）：${lower(values.operator)}`,
    `登记工厂：${FACTORIES.length} 个（${FACTORIES.map(f => f.label).join('、')}）+ Uni v4 + Balancer v2 + ${APPROVED_POOLS.length} 个经典白名单池；源码 sha256 ${EXECUTOR_SOURCE_SHA256}`,
    '下面一行是部署交易的 data：', '',
  ].join('\n'));
  process.stdout.write(`${data}\n`);
}

if (import.meta.main) {
  try { main(); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
