// node scripts/measure-dex-push.ts [1|20|50] [同步延迟毫秒] [idle|blocked|held]
// node scripts/measure-dex-push.ts mixed [1|20|50] [慢录制应答毫秒]
const entry = process.argv[2] === 'mixed' ? './measure-dex-mixed.mjs' : './measure-dex-recommendations.ts';
await import(entry);
