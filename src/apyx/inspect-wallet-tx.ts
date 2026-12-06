// 本机离线恢复入口。只读打开交易库；输出签名时要求明确选择原哈希与发送者，且仅创建新文件。
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { APYX_EXEC_DB_FILE } from './contracts.ts';
import { ApyxExecStore } from './exec-store.ts';
import { readApyxWallet, recoverOriginalWalletTx } from './wallet.ts';

export function inspectWalletTx(args: string[]) {
  const { values } = parseArgs({ args, options: {
    'data-dir': { type: 'string' }, hash: { type: 'string' }, 'signed-file': { type: 'string' }, 'confirm-sender': { type: 'string' },
  } });
  const dir = values['data-dir'], hash = values.hash?.toLowerCase();
  if (!dir || !hash || !/^0x[0-9a-f]{64}$/.test(hash)) throw new Error('须提供 --data-dir 和完整原交易 --hash');
  const db = new DatabaseSync(join(dir, APYX_EXEC_DB_FILE), { readOnly: true });
  try {
    const row = ApyxExecStore.walletTxByHash(db, hash);
    const sender = 'owner' in row ? row.owner : row.operatorAddress;
    if (values['signed-file']) {
      if (values['confirm-sender']?.toLowerCase() !== sender.toLowerCase()) throw new Error('须以 --confirm-sender 明确确认原发送者');
      const wallet = readApyxWallet(dir);
      if (!wallet) throw new Error('当前数据目录没有可核对原始签名的钱包');
      const raw = recoverOriginalWalletTx(row, wallet);
      writeFileSync(values['signed-file'], raw + '\n', { flag: 'wx', mode: 0o600 });
    }
    return { chainId: 1, sender, transaction: row, signedFile: values['signed-file'] ?? null };
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(inspectWalletTx(process.argv.slice(2)), null, 2) + '\n'); }
  catch (error) { process.stderr.write((error instanceof Error ? error.message : '读取失败') + '\n'); process.exitCode = 1; }
}
