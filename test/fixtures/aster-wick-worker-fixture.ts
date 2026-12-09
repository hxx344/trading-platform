// Real worker thread running the production worker loop (runWickWorker) around a fake engine.
import { parentPort, workerData } from 'node:worker_threads';
import { runWickWorker } from '../../src/aster-wick/worker-main.ts';
import { fakeBuild, type FakeEngineOptions } from './wick-fake-engine.ts';

const { fake, ...data } = workerData as { fake: FakeEngineOptions } & Record<string, unknown>;
if (parentPort) {
  const port = parentPort;
  runWickWorker(port, data as never, fakeBuild(fake)).then(code => process.exit(code), () => process.exit(1));
}
