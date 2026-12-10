// Real worker thread running runWickWorker around the fake engine for cex-wick thread tests.
import { parentPort, workerData } from 'node:worker_threads';
import { runWickWorker } from '../../src/cex-wick/worker-main.ts';
import { fakeBuild, type FakeEngineOptions } from './cex-wick-fake-engine.ts';

const { fake, ...data } = workerData as { fake: FakeEngineOptions } & Record<string, unknown>;
if (parentPort) {
  const port = parentPort;
  runWickWorker(port, data as never, fakeBuild(fake)).then(code => process.exit(code), () => process.exit(1));
}
