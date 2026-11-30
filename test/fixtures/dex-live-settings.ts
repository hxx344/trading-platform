import { writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createVarLighterEngine } from '../../src/varlighter/engine.ts';
import { createLiveKeysStore } from '../../src/varlighter/livekeys.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { agentResponse } from './dex-agent.ts';

export function openSettingsEngine(file: string, log?: (line: string) => void) {
  const store = openVarLighterStore(file);
  const offline = (): never => { throw new Error('实盘设置测试不访问网络'); };
  const keys = createLiveKeysStore(dirname(file));
  const address = '0x00000000000000000000000000000000000000ab';
  if (!keys.read().keys.entropy) keys.set('entropy', { address, privateKey: '11'.repeat(32) });
  const engine = createVarLighterEngine({
    store, liveKeys: keys, leadStoreFile: ':memory:',
    now: Date.now, signerProblem: () => null, fetchImpl: async (_url, init) => agentResponse(JSON.parse(String(init.body ?? '{}')).type, address) ?? offline(), connect: offline, log,
  });
  return { engine, store };
}

// 子进程只在指定的写入边界强制退出，既不调用 close，也不给事务执行 finally 的机会。
if (import.meta.main) {
  const [file, point, body] = process.argv.slice(2);
  const { store, engine } = openSettingsEngine(file);
  const stop = () => {
    writeSync(1, point);
    process.kill(process.pid, 'SIGKILL');
  };
  const save = store.saveLiveState;
  store.saveLiveState = (key, value, at) => {
    save(key, value, at);
    if (key === point) stop();
  };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'COMMIT' && point === 'before-commit') stop();
    exec.call(this, sql);
    if (sql === 'COMMIT' && point === 'after-commit') stop();
  };
  await engine.views.liveSettings(JSON.parse(body));
  throw new Error(`没有到达预期的中断位置 ${point}`);
}
