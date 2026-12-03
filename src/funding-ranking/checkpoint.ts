import { constants } from 'node:fs';
import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFundingRankingSnapshot, type FundingRankingSnapshot } from './snapshot.ts';

const MAX_CHECKPOINT_BYTES = 128 * 1024;

export function fundingRankingCheckpoint(directory: string, log: (line: string) => void) {
  const file = join(directory, 'funding-ranking.json');
  const temporary = file + '.tmp';
  return {
    async load(): Promise<FundingRankingSnapshot | null> {
      try {
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size > MAX_CHECKPOINT_BYTES) throw new Error('无效文件');
          const snapshot = parseFundingRankingSnapshot(JSON.parse(await handle.readFile('utf8')));
          if (snapshot.status !== 'live' && snapshot.status !== 'partial') throw new Error('无效快照');
          return snapshot;
        } finally { await handle.close(); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('资金费率排行检查点读取失败，将重新采集。');
        return null;
      }
    },
    async save(snapshot: FundingRankingSnapshot): Promise<void> {
      try {
        // The market unit is the only writer. A crash may leave the previous attempt's temporary file.
        await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
        await writeFile(temporary, JSON.stringify(snapshot) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(temporary, file);
      } catch {
        log('资金费率排行检查点写入失败，继续使用实时行情。');
      }
    },
  };
}
