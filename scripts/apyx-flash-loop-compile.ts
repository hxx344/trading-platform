// 用开发依赖 solc 编译 contracts/ApyxFlashLoopVault.sol（solc 0.8.30，optimizer 200，cancun，metadata none）。
// `node scripts/apyx-flash-loop-compile.ts` 重新生成 src/apyx/flash-loop-artifact.ts；
// test/apyx-flash-loop-contract.test.ts 用同一个函数核对入库产物与源码一致。运行时不依赖 solc。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const FLASH_LOOP_SOURCE = 'contracts/ApyxFlashLoopVault.sol';
export const FLASH_LOOP_MOCKS_SOURCE = 'contracts/test/ApyxFlashLoopMocks.sol';
export const FLASH_LOOP_ARTIFACT_FILE = 'src/apyx/flash-loop-artifact.ts';

export interface ImmutableRange {
  start: number;
  length: number;
}

export interface CompiledFlashLoopContract {
  abi: readonly Record<string, unknown>[];
  creation: string;
  runtime: string;
  immutables: number[];
  immutableReferences: Record<string, ImmutableRange[]>;
}

/** 换行统一成 LF 再编译与取摘要，Windows 检出（CRLF）与 CI 得到同样的字节码。 */
export const readSource = (file: string): string => readFileSync(root + file, 'utf8').replace(/\r\n/g, '\n');
export const sourceHash = (text: string): string => createHash('sha256').update(text).digest('hex');

export function compile(files: readonly string[]): Map<string, CompiledFlashLoopContract> {
  const solc = createRequire(import.meta.url)('solc') as { compile(input: string): string };
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(files.map(file => [file, { content: readSource(file) }])),
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
      metadata: { bytecodeHash: 'none', appendCBOR: false },
      outputSelection: {
        '*': {
          '*': [
            'abi',
            'evm.bytecode.object',
            'evm.deployedBytecode.object',
            'evm.deployedBytecode.immutableReferences',
          ],
        },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: { severity: string; formattedMessage: string }[];
    contracts?: Record<
      string,
      Record<
        string,
        {
          abi?: Record<string, unknown>[];
          evm: {
            bytecode: { object: string };
            deployedBytecode: {
              object: string;
              immutableReferences?: Record<string, ImmutableRange[]>;
            };
          };
        }
      >
    >;
  };
  const problems = (output.errors ?? []).filter(entry => entry.severity === 'error' || entry.severity === 'warning');
  if (problems.length) throw new Error(problems.map(entry => entry.formattedMessage).join('\n'));
  const compiled = new Map<string, CompiledFlashLoopContract>();
  for (const contracts of Object.values(output.contracts ?? {})) {
    for (const [name, contract] of Object.entries(contracts)) {
      if (!contract.evm.bytecode.object) continue;
      const immutableReferences = contract.evm.deployedBytecode.immutableReferences ?? {};
      const immutables = Object.values(immutableReferences)
        .flat()
        .map(entry => entry.start)
        .sort((a, b) => a - b);
      compiled.set(name, {
        abi: contract.abi ?? [],
        creation: '0x' + contract.evm.bytecode.object,
        runtime: '0x' + contract.evm.deployedBytecode.object,
        immutables,
        immutableReferences,
      });
    }
  }
  return compiled;
}

export function renderArtifact(): string {
  const vault = compile([FLASH_LOOP_SOURCE]).get('ApyxFlashLoopVault');
  if (!vault) throw new Error('编译结果里没有 ApyxFlashLoopVault');
  return `// 由 scripts/apyx-flash-loop-compile.ts 从 ${FLASH_LOOP_SOURCE} 生成（solc 0.8.30，optimizer 200，cancun，不带元数据），不要手改。
// test/apyx-flash-loop-contract.test.ts 核对它与源码一致。所有主网核心地址均为合约常量，runtime 无 immutable 偏移。
export const FLASH_LOOP_SOURCE_SHA256 = '${sourceHash(readSource(FLASH_LOOP_SOURCE))}';
export const FLASH_LOOP_CREATION_CODE = '${vault.creation}';
export const FLASH_LOOP_RUNTIME_CODE = '${vault.runtime}';
export const FLASH_LOOP_IMMUTABLE_OFFSETS: readonly number[] = ${JSON.stringify(vault.immutables)};
export const FLASH_LOOP_IMMUTABLE_REFERENCES = ${JSON.stringify(vault.immutableReferences)} as const;
export const FLASH_LOOP_ABI = ${JSON.stringify(vault.abi, null, 2)} as const;
`;
}

if (import.meta.main) {
  writeFileSync(root + FLASH_LOOP_ARTIFACT_FILE, renderArtifact());
  process.stdout.write(`已写入 ${FLASH_LOOP_ARTIFACT_FILE}\n`);
}
