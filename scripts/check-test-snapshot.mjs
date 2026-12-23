import { readFileSync } from 'node:fs';

// A partial retry may run just one shard. Reject any bad snapshot before a
// runner could silently replace weights using its own fallback rules.
const weights = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (!weights || typeof weights !== 'object' || Array.isArray(weights) || !Object.keys(weights).length
    || !Object.values(weights).every(ms => Number.isFinite(ms) && ms >= 0)) {
  throw new Error('分片快照必须是非空对象，权重必须为有限非负数');
}
