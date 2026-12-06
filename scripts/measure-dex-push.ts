// node scripts/measure-dex-push.ts [1|20|50] [同步延迟毫秒] [idle|blocked|held]
// node scripts/measure-dex-push.ts mixed [1|20|50] [慢录制应答毫秒] [同步延迟毫秒] [adaptive|split] [1s|100ms] [--recording=on|off]
// node scripts/measure-dex-push.ts limits
const modes: Record<string, string> = { mixed: './measure-dex-mixed.mjs', limits: './measure-dex-replay-limits.mjs' };
const entry = modes[process.argv[2] ?? ''] ?? './measure-dex-recommendations.ts';
await import(entry);
